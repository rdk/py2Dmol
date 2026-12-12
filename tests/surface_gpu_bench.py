"""Headless WebGL2 micro-benchmark and pixel-parity harness for py2Dmol surfaces.

Measures synchronized per-frame WebGL2 surface rendering across opaque,
translucent shaded, Fresnel glass, silhouette, flat, wireframe, mesh,
detailed (~106k tris), multi-surface, projected scalar, planar clip-cap,
and point-cloud + surface workloads on SwiftShader (DPR=1) and hardware
EGL GPU (DPR=2, when available), plus cold load on
examples/p2rank-visualization-examples.html.

Run:
    python3 tests/surface_gpu_bench.py
    python3 tests/surface_gpu_bench.py --save-ref /tmp/py2dmol_surf_ref/gpu_ref
    python3 tests/surface_gpu_bench.py --check-ref /tmp/py2dmol_surf_ref/gpu_ref
"""
import argparse
import functools
import gzip
import http.server
import json
import os
import shutil
import socket
import socketserver
import subprocess
import sys
import tempfile
import threading
import time
from playwright.sync_api import sync_playwright

HERE = os.path.dirname(os.path.abspath(__file__))
ROOT = os.path.dirname(HERE)


def _chromium_args(base_args, disable_shader_cache=False):
    args = [
        "--password-store=basic",
        "--disable-background-networking",
        "--disable-component-update",
    ]
    if sys.platform.startswith("linux"):
        args.append("--no-sandbox")
    if disable_shader_cache:
        args.append("--disable-gpu-shader-disk-cache")
    args.extend(base_args)
    return args


def _launch_env(disable_shader_cache=False):
    if not disable_shader_cache:
        return None
    env = dict(os.environ)
    env["__GL_SHADER_DISK_CACHE"] = "0"
    return env


def _resolve_embed_override():
    """Under Q2, ensure direct runs serve a freshly built embed bundle from source."""
    if os.environ.get("PY2DMOL_STAGE_OF"):
        return None
    bundle_tool = os.path.join(ROOT, "tools", "bundle.py")
    if not os.path.isfile(bundle_tool):
        return None
    chk = subprocess.run([sys.executable, bundle_tool, "verify", "--fast"], cwd=ROOT, capture_output=True)
    if chk.returncode == 0:
        return None
    tmp = tempfile.mkdtemp(prefix="py2dmol_sgpu_bundle_")
    try:
        subprocess.check_call(
            [sys.executable, bundle_tool, "build", "--out", tmp, "embed"],
            cwd=ROOT,
            stdout=subprocess.DEVNULL,
        )
        with open(os.path.join(tmp, "py2Dmol.embed.min.js"), "rb") as f:
            return f.read()
    finally:
        shutil.rmtree(tmp, ignore_errors=True)


class QuietHandler(http.server.SimpleHTTPRequestHandler):
    embed_override = None

    def log_message(self, format, *args):
        pass

    def do_GET(self):
        path = self.path.split("?", 1)[0]
        if self.embed_override is not None and path == "/py2Dmol/resources/bundles/py2Dmol.embed.min.js":
            body = self.embed_override
            self.send_response(200)
            self.send_header("Content-Type", "application/javascript; charset=utf-8")
            self.send_header("Content-Length", str(len(body)))
            self.end_headers()
            self.wfile.write(body)
            return
        super().do_GET()


class ThreadedHTTPServer(socketserver.ThreadingMixIn, http.server.HTTPServer):
    daemon_threads = True
    allow_reuse_address = True


def start_server():
    embed_bytes = _resolve_embed_override()

    class Handler(QuietHandler):
        embed_override = embed_bytes

    handler = functools.partial(Handler, directory=ROOT)
    httpd = ThreadedHTTPServer(("127.0.0.1", 0), handler)
    port = httpd.server_address[1]
    t = threading.Thread(target=httpd.serve_forever, daemon=True)
    t.start()
    return httpd, port


def compare_rgba(cur_bytes, ref_bytes, width, height):
    n_px = width * height
    if len(cur_bytes) != len(ref_bytes):
        return {
            "meanAbsDiff": 255.0,
            "pctDiffGt0": 100.0,
            "pctDiffGt2": 100.0,
            "pctDiffGt12": 100.0,
            "diffGt0": max(1, n_px),
            "maxDiff": 255,
        }
    try:
        import numpy as np
    except ImportError:
        np = None
    if np is not None and n_px > 0 and len(cur_bytes) >= 4:
        cur_arr = np.frombuffer(cur_bytes, dtype=np.uint8).reshape(-1, 4).astype(np.int16)
        ref_arr = np.frombuffer(ref_bytes, dtype=np.uint8).reshape(-1, 4).astype(np.int16)
        diff = np.abs(cur_arr - ref_arr)
        sum_abs = int(diff[:, :3].sum())
        mx = diff.max(axis=1)
        max_diff = int(mx.max())
        diff_gt0 = int((mx > 0).sum())
        diff_gt2 = int((mx > 2).sum())
        diff_gt12 = int((mx > 12).sum())
    else:
        sum_abs = 0
        diff_gt0 = 0
        diff_gt2 = 0
        diff_gt12 = 0
        max_diff = 0
        for i in range(0, min(len(cur_bytes), len(ref_bytes)), 4):
            dr = abs(cur_bytes[i] - ref_bytes[i])
            dg = abs(cur_bytes[i + 1] - ref_bytes[i + 1])
            db = abs(cur_bytes[i + 2] - ref_bytes[i + 2])
            da = abs(cur_bytes[i + 3] - ref_bytes[i + 3])
            mx = max(dr, dg, db, da)
            sum_abs += dr + dg + db
            if mx > max_diff:
                max_diff = mx
            if mx > 0:
                diff_gt0 += 1
            if mx > 2:
                diff_gt2 += 1
            if mx > 12:
                diff_gt12 += 1
    mean_abs = sum_abs / max(1, n_px * 3)
    pct_gt0 = (100.0 * diff_gt0) / max(1, n_px)
    pct_gt2 = (100.0 * diff_gt2) / max(1, n_px)
    pct_gt12 = (100.0 * diff_gt12) / max(1, n_px)
    return {
        "meanAbsDiff": round(mean_abs, 4),
        "pctDiffGt0": round(pct_gt0, 4),
        "pctDiffGt2": round(pct_gt2, 4),
        "pctDiffGt12": round(pct_gt12, 4),
        "diffGt0": int(diff_gt0),
        "maxDiff": int(max_diff),
    }


def _measure_p2rank_page(browser, base_url, dpr):
    p2_ctx = browser.new_context(viewport={"width": 1100, "height": 820}, device_scale_factor=dpr)
    p2_page = p2_ctx.new_page()
    p2_errors = []
    p2_page.on("pageerror", lambda err: p2_errors.append(f"pageerror: {err}"))
    p2_page.on(
        "requestfailed",
        lambda req: p2_errors.append(f"requestfailed: {req.url} ({req.failure})"),
    )
    t_p2_0 = time.perf_counter()
    p2_page.goto(f"{base_url}/examples/p2rank-visualization-examples.html", wait_until="domcontentloaded")
    try:
        p2_page.wait_for_function(
            "() => window.py2dmolLayers && window.py2dmolLayers.stats().ownerCount >= 17 && window.py2dmolWorkers && window.py2dmolWorkers.getStats().activeWorkers === 0",
            timeout=90000,
        )
    except Exception as wait_exc:
        diag = None
        try:
            diag = p2_page.evaluate("""() => ({
                readyState: document.readyState,
                showcaseReady: !!window.__p2rankShowcaseReady,
                layers: window.py2dmolLayers ? window.py2dmolLayers.stats() : null,
                workers: window.py2dmolWorkers ? window.py2dmolWorkers.getStats() : null,
                canvases: document.querySelectorAll('canvas').length,
            })""")
        except Exception as diag_exc:
            diag = {"diag_error": str(diag_exc)}
        raise RuntimeError(
            f"p2rank showcase wait_for_function failed ({wait_exc}); diag={diag}; errors={p2_errors[:5]}"
        ) from wait_exc
    p2_load_ms = (time.perf_counter() - t_p2_0) * 1000.0
    p2_stats = p2_page.evaluate("""() => ({
        workers: window.py2dmolWorkers ? window.py2dmolWorkers.getStats() : null,
        layers: window.py2dmolLayers ? window.py2dmolLayers.stats() : null,
    })""")
    p2_page.close()
    p2_ctx.close()
    return round(p2_load_ms, 1), p2_stats


def bench_backend(base_url, label, browser_args, dpr, n_frames, snap_dir=None, check_dir=None, is_hw=False, disable_shader_cache=False, p2rank_isolated=False):
    launch_args = _chromium_args(browser_args, disable_shader_cache=disable_shader_cache)
    launch_env = _launch_env(disable_shader_cache=disable_shader_cache)
    with sync_playwright() as p:
        launch_kw = {"headless": True, "args": launch_args}
        if launch_env is not None:
            launch_kw["env"] = launch_env
        browser = p.chromium.launch(**launch_kw)
        ctx = browser.new_context(viewport={"width": 1100, "height": 820}, device_scale_factor=dpr)
        page = ctx.new_page()
        page.add_init_script("""(() => {
            let s = 0x12345678;
            Math.random = function () {
                s = (s + 0x6D2B79F5) | 0;
                let t = Math.imul(s ^ (s >>> 15), 1 | s);
                t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
                return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
            };
        })();""")
        page.goto(f"{base_url}/dev_layers_p2rank.html", wait_until="networkidle")
        page.wait_for_function("() => !!window.__demoViewer && !!window.py2dmolLayers")

        prep = page.evaluate("""async () => {
            const raf = () => new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)));
            const [cifResp, csvResp] = await Promise.all([
                fetch("/examples/data/p2rank-1fbl/1fbl.cif.gz"),
                fetch("/examples/data/p2rank-1fbl/layers/core.csv.gz"),
            ]);
            const cifBuf = await cifResp.arrayBuffer();
            const csvBuf = await csvResp.arrayBuffer();
            const decompressText = async (buf) => {
                const ds = new DecompressionStream("gzip");
                return await new Response(new Blob([buf]).stream().pipeThrough(ds)).text();
            };
            const [cif, csvText] = await Promise.all([decompressText(cifBuf), decompressText(csvBuf)]);
            const csvLines = csvText.trim().split("\\n");
            const nPts = csvLines.length - 1;
            const cloudPos = new Float32Array(nPts * 3);
            const cloudScore = new Float32Array(nPts);
            for (let i = 1; i < csvLines.length; i++) {
                const c = csvLines[i].split(",");
                const k = i - 1;
                cloudPos[k * 3] = +c[0];
                cloudPos[k * 3 + 1] = +c[1];
                cloudPos[k * 3 + 2] = +c[2];
                cloudScore[k] = +c[3];
            }
            window.__benchCloudPos = cloudPos;
            window.__benchCloudScore = cloudScore;

            const wrap = document.getElementById("viewerWrap");
            wrap.style.width = "800px";
            wrap.style.height = "600px";
            const r = window.py2Dmol.show(wrap, cif, {
                width: 800, height: 600, dark: true, keepHeavyAtoms: true, style: "cartoon",
            });
            window.__benchViewer = r;
            await raf();
            r.render("init");
            await raf();
            const g0 = window.py2dmolCartoonGPU._layersBridge.getGL();
            const dbg = g0 ? g0.getExtension("WEBGL_debug_renderer_info") : null;
            return {
                unmasked: dbg ? g0.getParameter(dbg.UNMASKED_RENDERER_WEBGL) : null,
                dpr: window.devicePixelRatio,
                canvasW: r.canvas.width,
                canvasH: r.canvas.height,
                coordsLen: r.coords.length,
            };
        }""")
        if is_hw:
            unmasked = str(prep.get("unmasked") or "")
            if not unmasked or any(tok in unmasked.lower() for tok in ("swiftshader", "llvmpipe", "softpipe", "software")):
                browser.close()
                raise RuntimeError(f"Hardware GL unavailable (got {unmasked!r})")

        res = page.evaluate("""async (cfg) => {
            const r = window.__benchViewer;
            const nFrames = cfg.nFrames;
            const wantSnap = cfg.wantSnap;
            const px = new Uint8Array(4);
            const getGl = () => window.py2dmolCartoonGPU._layersBridge.getGL();
            const syncGpu = () => {
                const g = getGl();
                if (g) { g.finish(); g.readPixels(0, 0, 1, 1, g.RGBA, g.UNSIGNED_BYTE, px); }
            };

            const REF_ROT = [
                [0.8660254, 0.1294095, 0.4829629],
                [-0.25, 0.9330127, 0.2588190],
                [-0.4330127, -0.3365064, 0.8365163],
            ];
            let angle = 0;
            function stepRot() {
                angle += 0.09;
                const c = Math.cos(angle), s = Math.sin(angle);
                const c2 = Math.cos(angle * 0.35), s2 = Math.sin(angle * 0.35);
                r.viewerState.rotation = [
                    [c, 0, s],
                    [s2 * s, c2, -s2 * c],
                    [-c2 * s, s2, c2 * c],
                ];
            }

            const waitSettled = async () => {
                const raf2 = () => new Promise(res => requestAnimationFrame(() => requestAnimationFrame(res)));
                const tLimit = performance.now() + 2000;
                while (performance.now() < tLimit) {
                    const busy = !!(r._aoSettleTimer || r._needsAOSettle || r._pendingSoon || (r._isInMotion && r._isInMotion()));
                    if (!busy) break;
                    await new Promise(res => setTimeout(res, 15));
                }
                await raf2();
                syncGpu();
            };

            async function runCase(name) {
                stepRot();
                r.render("warmup");
                syncGpu();

                const g = getGl();
                const counts = {
                    drawElements: 0, drawArrays: 0, drawArraysInstanced: 0,
                    blitFramebuffer: 0, bindFramebuffer: 0, clear: 0,
                    useProgram: 0, getUniformLocation: 0, tris: 0,
                };
                const orig = {};
                const tracked = [
                    "drawElements", "drawArrays", "drawArraysInstanced",
                    "blitFramebuffer", "bindFramebuffer", "clear",
                    "useProgram", "getUniformLocation",
                ];
                if (g) {
                    for (const k of tracked) {
                        orig[k] = g[k].bind(g);
                        g[k] = function (...a) {
                            counts[k]++;
                            if (k === "drawElements" && a[0] === g.TRIANGLES) counts.tris += a[1] / 3;
                            if (k === "drawElementsInstanced" && a[0] === g.TRIANGLES) counts.tris += (a[1] / 3) * (a[3] || 0);
                            return orig[k](...a);
                        };
                    }
                }

                // Clear pending error flags before measuring this case
                if (g) { while (g.getError() !== 0) {} }

                const frameTimes = [];
                const tAll0 = performance.now();
                for (let i = 0; i < nFrames; i++) {
                    stepRot();
                    const t0 = performance.now();
                    r.render("bench");
                    syncGpu();
                    frameTimes.push(performance.now() - t0);
                }
                const wallMs = performance.now() - tAll0;
                const glErr = g ? g.getError() : -1;

                if (g) {
                    for (const k of tracked) g[k] = orig[k];
                }

                frameTimes.sort((a, b) => a - b);
                const medMs = frameTimes[Math.floor(frameTimes.length / 2)];
                const p90Ms = frameTimes[Math.floor(frameTimes.length * 0.9)];
                const meanMs = wallMs / nFrames;
                const perFrame = {};
                for (const [k, v] of Object.entries(counts)) perFrame[k] = +(v / nFrames).toFixed(1);

                let snapB64 = null;
                let snapW = 0, snapH = 0;
                if (wantSnap && g) {
                    await waitSettled();
                    r.viewerState.rotation = REF_ROT.map(row => row.slice());
                    r.render("snap");
                    await waitSettled();
                    g.finish();
                    snapW = g.drawingBufferWidth;
                    snapH = g.drawingBufferHeight;
                    const buf = new Uint8Array(snapW * snapH * 4);
                    g.readPixels(0, 0, snapW, snapH, g.RGBA, g.UNSIGNED_BYTE, buf);
                    let bin = "";
                    const chunk = 16384;
                    for (let o = 0; o < buf.length; o += chunk) {
                        bin += String.fromCharCode.apply(null, buf.subarray(o, Math.min(o + chunk, buf.length)));
                    }
                    snapB64 = btoa(bin);
                }

                return {
                    medMs: +medMs.toFixed(2),
                    p90Ms: +p90Ms.toFixed(2),
                    meanMs: +meanMs.toFixed(2),
                    fps: +(1000 / Math.max(0.01, meanMs)).toFixed(1),
                    glErr,
                    perFrame,
                    snapW, snapH, snapB64,
                };
            }

            const cases = {};
            cases["0_cartoon_only"] = await runCase("0_cartoon_only");

            await r.setSurface({ preset: "standard", style: "shaded", opacity: 1.0, hideCartoon: false, sync: true });
            cases["1_surf_shaded_opaque_std"] = await runCase("1_surf_shaded_opaque_std");

            r.updateSurfaceStyle({ style: "shaded", opacity: 0.65 });
            cases["2_surf_shaded_trans_std"] = await runCase("2_surf_shaded_trans_std");

            r.updateSurfaceStyle({ style: "fresnel", opacity: 0.65 });
            cases["3_surf_fresnel_trans_std"] = await runCase("3_surf_fresnel_trans_std");

            r.updateSurfaceStyle({ style: "silhouette", opacity: 0.65 });
            cases["4_surf_silhouette_trans_std"] = await runCase("4_surf_silhouette_trans_std");

            r.updateSurfaceStyle({ style: "flat", opacity: 0.65 });
            cases["5_surf_flat_trans_std"] = await runCase("5_surf_flat_trans_std");

            r.updateSurfaceStyle({ style: "wireframe", opacity: 0.65 });
            cases["6_surf_wireframe_std"] = await runCase("6_surf_wireframe_std");

            r.updateSurfaceStyle({ style: "mesh", opacity: 0.65 });
            cases["7_surf_mesh_std"] = await runCase("7_surf_mesh_std");

            r.updateSurfaceStyle({ style: "shaded", opacity: 1.0, hideCartoon: true });
            cases["8_surf_only_opaque_std"] = await runCase("8_surf_only_opaque_std");

            r.updateSurfaceStyle({ style: "fresnel", opacity: 0.65, hideCartoon: true });
            cases["9_surf_only_fresnel_std"] = await runCase("9_surf_only_fresnel_std");

            await r.setSurface({ preset: "detailed", style: "shaded", opacity: 0.65, hideCartoon: false, sync: true });
            cases["10_surf_shaded_trans_det"] = await runCase("10_surf_shaded_trans_det");

            r.updateSurfaceStyle({ style: "fresnel", opacity: 0.65 });
            cases["11_surf_fresnel_trans_det"] = await runCase("11_surf_fresnel_trans_det");

            await r.setSurface("protein", { preset: "standard", style: "fresnel", opacity: 0.40, sync: true });
            await r.setSurface("pocket", { preset: "coarse", style: "shaded", opacity: 0.78, sync: true });
            r.removeSurface("default");
            cases["12_multi_2surf_fresnel_shaded"] = await runCase("12_multi_2surf_fresnel_shaded");

            r.removeSurface("protein");
            r.removeSurface("pocket");
            await r.setSurface({ preset: "standard", style: "shaded", opacity: 0.85, colorMode: "solid", sync: true });
            r.setPointCloud("sas", {
                positions: window.__benchCloudPos,
                channels: { score: window.__benchCloudScore },
                activeChannel: "score",
                shape: "glow",
                radius: 0.7,
                opacity: 0.65,
                visible: false,
            });
            await r.projectPointCloudToSurface("sas", "score", {
                colormap: "reds",
                vmin: 0.05,
                vmax: 0.5,
                scalarOpacity: { min: 0.15, max: 1.0, discardBelow: 0.05 },
                sync: true,
            });
            cases["13_surf_scalar_projected"] = await runCase("13_surf_scalar_projected");

            r.removePointCloud("sas");
            await r.setSurface({ preset: "standard", style: "shaded", opacity: 1.0, colorMode: "residue", clipCap: "planar", clipCapColor: "#ef4444", sync: true });
            r.setClipPlane({ normal: [0, 0, -1], point: [0, 0, 1.0], cap: "planar", capColor: "#ef4444" });
            cases["14_surf_planar_clip_cap"] = await runCase("14_surf_planar_clip_cap");
            r.clearClipPlanes();

            r.setPointCloud("sas_vis", {
                positions: window.__benchCloudPos,
                channels: { score: window.__benchCloudScore },
                activeChannel: "score",
                shape: "sphere",
                radius: 0.35,
                opacity: 0.88,
                visible: true,
            });
            await r.setSurface({ preset: "detailed", style: "fresnel", opacity: 0.45, colorMode: "solid", sync: true });
            cases["15_stress_det_fresnel_cloud19k"] = await runCase("15_stress_det_fresnel_cloud19k");

            return {
                cases,
                layerStats: window.py2dmolLayers.stats(),
            };
        }""", {"nFrames": n_frames, "wantSnap": bool(snap_dir or check_dir)})

        # Handle snapshots if requested (SwiftShader)
        import base64
        parity_results = {}
        if snap_dir:
            os.makedirs(snap_dir, exist_ok=True)
            meta = {"cases": {}}
            for name, c in res["cases"].items():
                meta["cases"][name] = {"medMs": c["medMs"], "meanMs": c["meanMs"], "glErr": c["glErr"]}
                if c.get("snapB64"):
                    raw = base64.b64decode(c.pop("snapB64"))
                    with gzip.open(os.path.join(snap_dir, f"{name}.rgba.gz"), "wb") as f:
                        f.write(raw)
                    meta["cases"][name]["snapW"] = c["snapW"]
                    meta["cases"][name]["snapH"] = c["snapH"]
            with open(os.path.join(snap_dir, "meta.json"), "w") as f:
                json.dump(meta, f, indent=2)
        elif check_dir:
            meta_path = os.path.join(check_dir, "meta.json")
            ref_meta = json.load(open(meta_path)) if os.path.exists(meta_path) else {"cases": {}}
            for name, c in res["cases"].items():
                raw_b64 = c.pop("snapB64", None)
                ref_case = ref_meta["cases"].get(name)
                if raw_b64 and ref_case:
                    cur_raw = base64.b64decode(raw_b64)
                    ref_gz = os.path.join(check_dir, f"{name}.rgba.gz")
                    if os.path.exists(ref_gz):
                        ref_raw = gzip.open(ref_gz, "rb").read()
                        cmp_res = compare_rgba(cur_raw, ref_raw, c["snapW"], c["snapH"])
                        cmp_res["refMedMs"] = ref_case["medMs"]
                        cmp_res["speedupX"] = round(ref_case["medMs"] / max(0.01, c["medMs"]), 2)
                        parity_results[name] = cmp_res
        else:
            for c in res["cases"].values():
                c.pop("snapB64", None)

        # Close the heavy micro-benchmark tab and context before cold-loading the 17-viewer showcase
        page.close()
        ctx.close()

        # Measure cold load of examples/p2rank-visualization-examples.html in a fresh context
        p2_load_ms, p2_stats = _measure_p2rank_page(browser, base_url, dpr)
        browser.close()

    p2_isolated_ms = None
    p2_isolated_stats = None
    if p2rank_isolated:
        with sync_playwright() as p_iso:
            iso_kw = {"headless": True, "args": launch_args}
            if launch_env is not None:
                iso_kw["env"] = launch_env
            iso_browser = p_iso.chromium.launch(**iso_kw)
            p2_isolated_ms, p2_isolated_stats = _measure_p2rank_page(iso_browser, base_url, dpr)
            iso_browser.close()

    return {
        "label": label,
        "isHw": is_hw,
        "prep": prep,
        "cases": res["cases"],
        "layerStats": res["layerStats"],
        "parity": parity_results,
        "p2rankLoadMs": p2_load_ms,
        "p2rankStats": p2_stats,
        "p2rankIsolatedColdMs": p2_isolated_ms,
        "p2rankIsolatedStats": p2_isolated_stats,
    }


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--save-ref", default=None)
    ap.add_argument("--check-ref", default=None)
    ap.add_argument("--save-hw-ref", default=None)
    ap.add_argument("--check-hw-ref", default=None)
    ap.add_argument("--strict-pixels", action="store_true", help="Require exact 0-pixel-diff (maxDiff == 0) on SwiftShader check-ref.")
    ap.add_argument("--hw-max-diff", type=int, default=None, help="Allowed maxDiff on hardware --check-hw-ref (default: from ref metadata or 2).")
    ap.add_argument("--hw-max-mean-diff", type=float, default=None, help="Allowed meanAbsDiff on hardware --check-hw-ref (default: 0.5).")
    ap.add_argument("--disable-shader-cache", action="store_true", help="Disable Chromium + NVIDIA GL shader disk cache.")
    ap.add_argument("--p2rank-isolated", action="store_true", help="Also time P2Rank showcase in a separate fresh browser process.")
    ap.add_argument("--max-regression-pct", type=float, default=None)
    ap.add_argument("--no-hw", action="store_true")
    ap.add_argument("--no-sw", action="store_true")
    ap.add_argument("--json", action="store_true")
    args = ap.parse_args()

    if args.no_sw and args.no_hw:
        print("ERROR: --no-sw and --no-hw cannot both be set", file=sys.stderr)
        raise SystemExit(2)

    httpd, port = start_server()
    base_url = f"http://127.0.0.1:{port}"
    sw = None
    hw = None
    try:
        if not args.no_sw:
            sw = bench_backend(
                base_url,
                "SwiftShader (DPR=1)",
                ["--use-gl=angle", "--use-angle=swiftshader", "--enable-webgl", "--ignore-gpu-blocklist"],
                dpr=1,
                n_frames=8,
                snap_dir=args.save_ref,
                check_dir=args.check_ref,
                is_hw=False,
                disable_shader_cache=args.disable_shader_cache,
                p2rank_isolated=args.p2rank_isolated,
            )
        if not args.no_hw:
            hw_label = "Hardware Metal GPU (DPR=2)" if sys.platform == "darwin" else "Hardware EGL GPU (DPR=2)"
            hw_args = (
                ["--enable-webgl", "--ignore-gpu-blocklist", "--use-gl=angle", "--use-angle=metal"]
                if sys.platform == "darwin"
                else ["--enable-webgl", "--ignore-gpu-blocklist", "--use-gl=angle", "--use-angle=gl-egl"]
            )
            try:
                hw = bench_backend(
                    base_url,
                    hw_label,
                    hw_args,
                    dpr=2,
                    n_frames=30,
                    snap_dir=args.save_hw_ref,
                    check_dir=args.check_hw_ref,
                    is_hw=True,
                    disable_shader_cache=args.disable_shader_cache,
                    p2rank_isolated=args.p2rank_isolated,
                )
            except Exception as e:
                hw = {"error": str(e)}
    finally:
        httpd.shutdown()

    gl_errors = []
    if isinstance(sw, dict) and isinstance(sw.get("cases"), dict):
        for name, c in sw["cases"].items():
            if c["glErr"] != 0:
                gl_errors.append(f"{name}: glErr={c['glErr']}")
    if isinstance(hw, dict) and isinstance(hw.get("cases"), dict):
        for name, c in hw["cases"].items():
            if c["glErr"] != 0:
                gl_errors.append(f"hw.{name}: glErr={c['glErr']}")

    pixel_failures = []
    regression_failures = []
    if args.check_ref and isinstance(sw, dict):
        for name, p in (sw.get("parity") or {}).items():
            if args.strict_pixels:
                if p.get("maxDiff", 1) > 0 or p.get("diffGt0", 1) > 0:
                    pixel_failures.append(f"{name}: strict {p}")
            elif p["meanAbsDiff"] > 2.5 or p["pctDiffGt12"] > 1.5:
                pixel_failures.append(f"{name}: {p}")
            if args.max_regression_pct is not None:
                cur_med = float(sw["cases"][name]["medMs"])
                ref_med = float(p.get("refMedMs") or 0.0)
                if ref_med > 0 and cur_med > ref_med * (1.0 + args.max_regression_pct / 100.0) and (cur_med - ref_med) > 1.0:
                    regression_failures.append(
                        f"{name}: timing regression {cur_med:.2f}ms > {ref_med:.2f}ms (+{args.max_regression_pct:g}%)"
                    )

    if args.check_hw_ref and isinstance(hw, dict) and "cases" in hw:
        hw_max_diff = 2 if args.hw_max_diff is None else int(args.hw_max_diff)
        hw_max_mean = 0.5 if args.hw_max_mean_diff is None else float(args.hw_max_mean_diff)
        for name, p in (hw.get("parity") or {}).items():
            if p["maxDiff"] > hw_max_diff or p["meanAbsDiff"] > hw_max_mean:
                pixel_failures.append(f"hw.{name}: {p} (tol maxDiff<={hw_max_diff}, mean<={hw_max_mean})")

    if args.json:
        print(json.dumps({"swiftshader": sw, "hw": hw, "gl_errors": gl_errors, "pixel_failures": pixel_failures, "regression_failures": regression_failures}, indent=2))
    else:
        for b in [sw, hw]:
            if not b:
                continue
            if "error" in b:
                print(f"\n[HW GPU unavailable: {b['error']}]")
                continue
            print(f"\n=== {b['label']} ({b['prep']['unmasked']}, {b['prep']['canvasW']}x{b['prep']['canvasH']}) ===")
            for name, c in b["cases"].items():
                pf = c["perFrame"]
                p_str = ""
                if b["parity"] and name in b["parity"]:
                    pr = b["parity"][name]
                    p_str = (
                        f"  ref={pr['refMedMs']}ms ({pr['speedupX']}x)"
                        f"  maxDiff={pr['maxDiff']} diffGt0={pr.get('diffGt0', '?')} diffMean={pr['meanAbsDiff']}"
                    )
                err_str = f" glErr={c['glErr']}" if c["glErr"] != 0 else ""
                print(
                    f"  {name.ljust(30)} med={c['medMs']:6.2f}ms mean={c['meanMs']:6.2f}ms ({c['fps']:6.1f}fps) "
                    f"draws={pf['drawElements']}+{pf.get('drawElementsInstanced', 0)}i blits={pf['blitFramebuffer']} tris={pf['tris']:.0f}{err_str}{p_str}"
                )
            w = b["p2rankStats"]["workers"]
            l = b["p2rankStats"]["layers"]
            iso_s = f"  p2rank-isolated-cold: {b['p2rankIsolatedColdMs']}ms" if b.get("p2rankIsolatedColdMs") is not None else ""
            print(f"  p2rank-examples cold load: {b['p2rankLoadMs']}ms{iso_s}  workers.dispatched={w['dispatched']} meshLru={l['meshLruCount']} owners={l['ownerCount']}")
        if args.save_ref:
            print(f"\nSaved SwiftShader GPU reference snapshots to {args.save_ref}")
        if args.save_hw_ref:
            print(f"Saved Hardware GPU reference snapshots to {args.save_hw_ref}")
        if args.check_ref or args.check_hw_ref:
            if gl_errors or pixel_failures or regression_failures:
                print("\nGPU PARITY / REGRESSION CHECK FAILED:")
                for x in gl_errors + pixel_failures + regression_failures:
                    print(" ", x)
                raise SystemExit(1)
            else:
                print("\nGPU PARITY & GL ERROR CHECK OK (all glErr == 0)")
        if args.no_sw and (not isinstance(hw, dict) or "error" in hw or gl_errors):
            if gl_errors and not args.check_ref:
                print("\nHW GL ERRORS:", file=sys.stderr)
                for x in gl_errors:
                    print(" ", x, file=sys.stderr)
            raise SystemExit(1)


if __name__ == "__main__":
    main()
