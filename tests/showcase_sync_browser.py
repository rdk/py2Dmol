"""Headless WebGL2 browser verification for showcase HTML examples & 125Hz synced drags.

Checks both examples/p2rank-visualization-examples.html (6 preloaded feature packs
including propensity, Section 5 3-up gpuDirectGroup, py2Dmol.syncCameras 125Hz drag
coalescing + peer motion-tier rendering, dynamic feature switch, and scratch-mode
coexistence on Section 1) and examples/surface-pointcloud-camera.html (Section 3
dual gpuDirectGroup + py2Dmol.syncCameras drag), with zero third-party deps via cdp.py.

Run:
    python3 tests/showcase_sync_browser.py
    python3 tests/showcase_sync_browser.py --hw
"""
import argparse
import functools
import http.server
import os
import shutil
import socket
import socketserver
import sys
import tempfile
import threading
import time

HERE = os.path.dirname(os.path.abspath(__file__))
ROOT = os.path.dirname(HERE)
sys.path.insert(0, HERE)
import cdp  # noqa: E402


SNIPPET_RUNNER_HTML = b"""<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<title>py2Dmol Snippet Runner</title>
<script src="../py2Dmol/resources/bundles/py2Dmol.embed.min.js"></script>
</head>
<body>
<div id="stage"></div>
</body>
</html>
"""


class QuietHandler(http.server.SimpleHTTPRequestHandler):
    def do_GET(self):
        if self.path.split("?", 1)[0] == "/examples/__snippet_runner.html":
            self.send_response(200)
            self.send_header("Content-Type", "text/html; charset=utf-8")
            self.send_header("Content-Length", str(len(SNIPPET_RUNNER_HTML)))
            self.end_headers()
            self.wfile.write(SNIPPET_RUNNER_HTML)
            return
        return super().do_GET()

    def log_message(self, format, *args):
        pass


class ThreadedHTTPServer(socketserver.ThreadingMixIn, http.server.HTTPServer):
    daemon_threads = True
    allow_reuse_address = True


def free_port():
    with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as s:
        s.bind(("127.0.0.1", 0))
        return s.getsockname()[1]


def start_server():
    handler = functools.partial(QuietHandler, directory=ROOT)
    httpd = ThreadedHTTPServer(("127.0.0.1", 0), handler)
    port = httpd.server_address[1]
    t = threading.Thread(target=httpd.serve_forever, daemon=True)
    t.start()
    return httpd, port


ERROR_TRAP_JS = """
window.__testErrors = [];
window.addEventListener('error', (e) => {
    window.__testErrors.push('pageerror: ' + (e.message || e.error || 'unknown'));
});
window.addEventListener('unhandledrejection', (e) => {
    window.__testErrors.push('rejection: ' + (e.reason && e.reason.message ? e.reason.message : String(e.reason)));
});
const origErr = console.error;
console.error = function () {
    window.__testErrors.push('console.error: ' + Array.from(arguments).join(' '));
    return origErr.apply(this, arguments);
};
"""


def main():
    ap = argparse.ArgumentParser(description=__doc__)
    ap.add_argument("--hw", action="store_true", help="Use hardware GPU at DPR=2 (metal on macOS, egl on Linux) instead of SwiftShader.")
    ap.add_argument("--gpu", choices=["auto", "metal", "egl", "vulkan", "swiftshader"], default=None, help="Explicit ANGLE GPU backend (default: auto -> metal on macOS / egl on Linux when --hw, else swiftshader).")
    args = ap.parse_args()

    if args.gpu is not None:
        backend = ("metal" if sys.platform == "darwin" else "egl") if args.gpu == "auto" else args.gpu
    elif args.hw:
        backend = "metal" if sys.platform == "darwin" else "egl"
    else:
        backend = "swiftshader"

    backend_args = {
        "metal": ["--no-sandbox", "--use-gl=angle", "--use-angle=metal", "--enable-webgl", "--ignore-gpu-blocklist"],
        "egl": ["--no-sandbox", "--use-gl=angle", "--use-angle=gl-egl", "--enable-webgl", "--ignore-gpu-blocklist"],
        "vulkan": ["--no-sandbox", "--use-gl=angle", "--use-angle=vulkan", "--enable-features=Vulkan", "--enable-webgl", "--ignore-gpu-blocklist"],
        "swiftshader": ["--no-sandbox", "--use-gl=angle", "--use-angle=swiftshader", "--enable-webgl", "--ignore-gpu-blocklist"],
    }
    extra_args = backend_args[backend]
    dpr = 1 if backend == "swiftshader" else 2

    httpd, http_port = start_server()
    cdp_port = free_port()
    profile = tempfile.mkdtemp(prefix="py2dmol_showcase_")
    proc = None
    ws = None
    try:
        proc, ws = cdp.launch(cdp_port, profile, extra_args=extra_args)
        ws.call("Page.enable")
        ws.call("Runtime.enable")
        ws.call("Page.addScriptToEvaluateOnNewDocument", source=ERROR_TRAP_JS)
        ws.call(
            "Emulation.setDeviceMetricsOverride",
            width=1440,
            height=960,
            deviceScaleFactor=dpr,
            mobile=False,
        )

        # 1. Verify P2Rank 1FBL showcase: preloaded packs, 3-up gpuDirectGroup, 125Hz sync & dark/scratch pixels
        url_p2 = f"http://127.0.0.1:{http_port}/examples/p2rank-visualization-examples.html"
        ws.call("Page.navigate", url=url_p2)
        cdp.wait_for(
            ws,
            "!!(window.__p2rankShowcase && window.__p2rankShowcase.viewers"
            " && window.__p2rankShowcase.viewers.pockets"
            " && window.__p2rankShowcase.viewers.cmpA"
            " && window.__p2rankShowcase.viewers.cmpB"
            " && window.__p2rankShowcase.viewers.cmpC)",
            timeout=90,
            what="p2rank showcase ready",
        )
        time.sleep(0.25)

        p2_res = cdp.evaluate(
            ws,
            """(async () => {
                const raf = () => new Promise((r) => requestAnimationFrame(r));
                const countInk = (cv, sx = 0, sy = 0, sw = cv.width, sh = cv.height) => {
                    const out = document.createElement('canvas');
                    out.width = sw;
                    out.height = sh;
                    const ctx = out.getContext('2d');
                    ctx.drawImage(cv, sx, sy, sw, sh, 0, 0, sw, sh);
                    const d = ctx.getImageData(0, 0, sw, sh).data;
                    let ink = 0;
                    for (let i = 0; i < d.length; i += 4) {
                        const a = d[i + 3];
                        if (a === 0) continue;
                        const r = d[i], g = d[i + 1], b = d[i + 2];
                        const isBlack = r < 12 && g < 12 && b < 12;
                        const isWhite = r > 244 && g > 244 && b > 244;
                        if (!isBlack && !isWhite) ink++;
                    }
                    return ink;
                };

                const sh = window.__p2rankShowcase;
                const expectedPacks = ['core', 'hydrophobicity', 'electrostatics', 'volsite', 'geometry', 'propensity'];
                const packLoaded = {};
                for (const p of expectedPacks) {
                    const st = sh.state.packState.get(p);
                    packLoaded[p] = !!(st && st.loaded);
                }
                const fetchButtons = Array.from(document.querySelectorAll('button'))
                    .filter((b) => b.textContent.includes('Fetch ('))
                    .map((b) => b.textContent.trim());
                const initCmpStatus = document.getElementById('s-compare').textContent.trim();

                document.getElementById('sec-compare').scrollIntoView({ block: 'center' });
                await raf();
                await raf();
                await new Promise((r) => setTimeout(r, 250));

                const directBeforeDrag = window.py2dmolCartoonGPU && window.py2dmolCartoonGPU.directPresent
                    ? window.py2dmolCartoonGPU.directPresent() : null;
                const triEl = document.querySelector('#sec-compare .tri-viewers');
                const groupCvBefore = triEl ? triEl.querySelector('[data-py2dmol-group-layer] canvas') : null;

                // 32-step 125Hz mousemove drag on Pane A (#v-cmp-a)
                const vs = sh.viewers;
                const targets = { A: vs.cmpA, B: vs.cmpB, C: vs.cmpC };
                const origRender = {};
                const during = { A: 0, B: 0, C: 0 };
                const motion = { A: 0, B: 0, C: 0 };
                let draggingNow = true;
                for (const [k, v] of Object.entries(targets)) {
                    origRender[k] = v.render;
                    v.render = function (...a) {
                        if (this._batchDepth === 0 && draggingNow) {
                            during[k]++;
                            if (this.isDragging || performance.now() < (this._motionCoarseUntil || 0)) {
                                motion[k]++;
                            }
                        }
                        return origRender[k].apply(this, a);
                    };
                }
                const rect = vs.cmpA.canvas.getBoundingClientRect();
                const x0 = rect.left + rect.width * 0.5;
                const y0 = rect.top + rect.height * 0.5;
                vs.cmpA.canvas.dispatchEvent(new MouseEvent('mousedown', {
                    bubbles: true, cancelable: true, clientX: x0, clientY: y0, button: 0,
                }));
                const moves = 32;
                for (let i = 0; i < moves; i += 2) {
                    await new Promise((r) => setTimeout(r, 6));
                    window.dispatchEvent(new MouseEvent('mousemove', {
                        bubbles: true, cancelable: true,
                        clientX: x0 + (i + 1) * 2.5,
                        clientY: y0 + Math.sin(i * 0.25) * 6,
                    }));
                    window.dispatchEvent(new MouseEvent('mousemove', {
                        bubbles: true, cancelable: true,
                        clientX: x0 + (i + 2) * 2.5,
                        clientY: y0 + Math.sin((i + 1) * 0.25) * 6,
                    }));
                }
                draggingNow = false;
                window.dispatchEvent(new MouseEvent('mouseup', {
                    bubbles: true, cancelable: true, clientX: x0 + moves * 2.5, clientY: y0,
                }));
                vs.cmpA.spinVelocityX = 0;
                vs.cmpA.spinVelocityY = 0;
                await new Promise((r) => setTimeout(r, 320));
                await raf();
                await raf();
                for (const [k, v] of Object.entries(targets)) v.render = origRender[k];

                const camA = vs.cmpA.getCamera();
                const camB = vs.cmpB.getCamera();
                const camC = vs.cmpC.getCamera();
                const rotDiff = (m1, m2) => {
                    let mx = 0;
                    for (let r = 0; r < 3; r++) for (let c = 0; c < 3; c++) {
                        mx = Math.max(mx, Math.abs(m1[r][c] - m2[r][c]));
                    }
                    return mx;
                };
                const rotDiffAB = camA && camB ? rotDiff(camA.rotation, camB.rotation) : 999;
                const rotDiffAC = camA && camC ? rotDiff(camA.rotation, camC.rotation) : 999;

                // Switch Pane B immediately to propensity (must work offline without network wait)
                const selB = document.getElementById('cmpSelectB');
                selB.value = 'atom_table.apRawValids';
                selB.dispatchEvent(new Event('change', { bubbles: true }));
                await new Promise((r) => setTimeout(r, 220));
                const propStatus = document.getElementById('s-compare').textContent.trim();

                // Toggle Dark theme and check pixels in both directGroup panes (A/B/C) and Section 1 scratch viewer
                document.getElementById('btnThemeToggle').click();
                await new Promise((r) => setTimeout(r, 220));
                document.getElementById('sec-compare').scrollIntoView({ block: 'center' });
                await raf();
                vs.cmpA.render('verify-group-a');
                vs.cmpB.render('verify-group-b');
                vs.cmpC.render('verify-group-c');
                const groupCvAfter = triEl ? triEl.querySelector('[data-py2dmol-group-layer] canvas') : null;
                const gRect = triEl.getBoundingClientRect();
                const groupInk = {};
                for (const [k, v] of [['A', vs.cmpA], ['B', vs.cmpB], ['C', vs.cmpC]]) {
                    const cv = v.canvas;
                    const cr = cv.getBoundingClientRect();
                    const dprX = cr.width > 0 ? cv.width / cr.width : 1;
                    const dprY = cr.height > 0 ? cv.height / cr.height : 1;
                    const sx = Math.max(0, Math.round((cr.left + cv.clientLeft - gRect.left - triEl.clientLeft) * dprX));
                    const sy = Math.max(0, Math.round((cr.top + cv.clientTop - gRect.top - triEl.clientTop) * dprY));
                    groupInk[k] = groupCvAfter ? countInk(groupCvAfter, sx, sy, cv.width, cv.height) : 0;
                }

                document.getElementById('v-pockets').scrollIntoView({ block: 'center' });
                await raf();
                vs.pockets.render('verify-scratch');
                const pockInk = countInk(vs.pockets.canvas);

                return {
                    errors: window.__testErrors.slice(),
                    packLoaded,
                    fetchButtons,
                    initCmpStatus,
                    cmpScratchMinH: vs.cmpA?.config?.rendering?.scratchMinH || 0,
                    directBeforeDrag,
                    hasGroupCanvas: !!groupCvBefore,
                    moves,
                    during,
                    motion,
                    rotDiffAB,
                    rotDiffAC,
                    propStatus,
                    groupInk,
                    pockInk,
                };
            })()""",
        )

        assert not p2_res["errors"], f"p2rank uncaught errors: {p2_res['errors']}"
        assert p2_res["cmpScratchMinH"] > 0, f"Expected cmpA.config.rendering.scratchMinH > 0, got {p2_res['cmpScratchMinH']}"
        assert all(p2_res["packLoaded"].values()), f"Not all 6 feature packs preloaded: {p2_res['packLoaded']}"
        assert p2_res["fetchButtons"] == [], f"Unexpected unloaded Fetch buttons: {p2_res['fetchButtons']}"
        assert "Pane B=chem.hydrophatyIndex" in p2_res["initCmpStatus"] and "Pane C=protrusion.protrusion" in p2_res["initCmpStatus"], (
            f"Unexpected initial Section 5 compare status: {p2_res['initCmpStatus']}"
        )
        assert "pending pack" not in p2_res["initCmpStatus"], f"Section 5 started pending: {p2_res['initCmpStatus']}"
        dp = p2_res["directBeforeDrag"]
        assert dp and dp.get("groupShown") is True and dp.get("viewportOverlayShown") is False, (
            f"Expected directGroup active without viewportOverlay in Section 5, got {dp}"
        )
        assert p2_res["hasGroupCanvas"], "Missing [data-py2dmol-group-layer] canvas inside #sec-compare .tri-viewers"
        dur = p2_res["during"]
        mot = p2_res["motion"]
        assert dur["A"] > 0 and dur["B"] > 0 and dur["C"] > 0, f"Zero renders during synced drag: {dur}"
        assert dur["A"] < p2_res["moves"], f"Expected 125Hz rAF drag coalescing (< {p2_res['moves']}), got {dur['A']}"
        assert mot == dur, f"Expected all drag renders to use motion tier, got motion={mot} vs during={dur}"
        assert p2_res["rotDiffAB"] < 1e-5 and p2_res["rotDiffAC"] < 1e-5, (
            f"Synced rotations diverged: AB={p2_res['rotDiffAB']} AC={p2_res['rotDiffAC']}"
        )
        assert "Pane B=atom_table.apRawValids" in p2_res["propStatus"], (
            f"Propensity feature switch failed: {p2_res['propStatus']}"
        )
        for pane, ink in p2_res["groupInk"].items():
            assert ink > 500, f"Blank directGroup pane {pane} after dark theme toggle: ink={ink}"
        assert p2_res["pockInk"] > 500, f"Blank scratch viewer #v-pockets after Section 5 drag: ink={p2_res['pockInk']}"
        print(
            f"PASS p2rank-visualization-examples (6/6 preloaded, directGroup, 32-move 125Hz -> "
            f"A={dur['A']} B={dur['B']} C={dur['C']} motion-locked, scratch pockInk={p2_res['pockInk']}, "
            f"scratchMinH={p2_res['cmpScratchMinH']})"
        )

        # Harvest P2Rank self-contained snippets across all 10 sections + interactive state branches
        p2_snippets = cdp.evaluate(
            ws,
            """(async () => {
                const waitForCode = async (id, substr, timeoutMs = 6000) => {
                    const t0 = performance.now();
                    while (performance.now() - t0 < timeoutMs) {
                        const raw = document.getElementById(id)?.dataset?.rawCode || '';
                        if (raw.includes(substr)) return raw;
                        await new Promise((r) => setTimeout(r, 40));
                    }
                    throw new Error(`Timed out waiting for #${id} to include ${substr}`);
                };
                const harvested = [];
                const defaultIds = [
                    'code-pockets', 'code-sas', 'code-features', 'code-surf-lab', 'code-compare',
                    'code-micro', 'code-grid', 'code-desc', 'code-blobs', 'code-adv',
                ];
                for (const id of defaultIds) {
                    harvested.push({ name: id, id, code: document.getElementById(id)?.dataset?.rawCode || '' });
                }

                // Interactive branch 1: Section 1 'projected' (sas-hidden-proj without loads.pred)
                document.querySelector('#pockRecipes button[data-recipe="projected"]').click();
                harvested.push({
                    name: 'code-pockets:projected',
                    id: 'code-pockets',
                    code: await waitForCode('code-pockets', 'Porcelain Ligandability'),
                });

                // Interactive branch 2: Section 1 'cutaway' with HTA unchecked (hideHta + orientToPocket)
                document.querySelector('#pockRecipes button[data-recipe="cutaway"]').click();
                await waitForCode('code-pockets', 'Cutaway');
                const htaChk = document.getElementById('pockShowHta');
                if (htaChk.checked) htaChk.click();
                harvested.push({
                    name: 'code-pockets:cutaway-no-hta',
                    id: 'code-pockets',
                    code: await waitForCode('code-pockets', 'viewer.hide({ positions: htaPos })'),
                });

                // Interactive branch 3: Section 2 'surfel' shape (needNormals + heavyAtoms)
                document.querySelector('#sasShapeSeg button[data-val="surfel"]').click();
                harvested.push({
                    name: 'code-sas:surfel',
                    id: 'code-sas',
                    code: await waitForCode('code-sas', 'sasNormals'),
                });

                // Interactive branch 4: Section 9 pocket toggle chip (categoryVisible)
                document.querySelector('#blobPocketLegend button[data-pocket-id]').click();
                harvested.push({
                    name: 'code-blobs:pocket-hidden',
                    id: 'code-blobs',
                    code: await waitForCode('code-blobs', 'categoryVisible'),
                });

                // Interactive branch 5: Section 10 'glass-pocket-stack' with Active Slice checked
                document.querySelector('#advRecipes button[data-recipe="glass-pocket-stack"]').click();
                await waitForCode('code-adv', 'Multi-Surface Stack');
                const advClip = document.getElementById('advClipOn');
                if (!advClip.checked) advClip.click();
                const stackRaw = await waitForCode('code-adv', 'viewer.setClipPlane(');
                harvested.push({
                    name: 'code-adv:glass-pocket-stack-clip',
                    id: 'code-adv',
                    code: stackRaw,
                });
                return { errors: window.__testErrors.slice(), harvested, stackHasClip: stackRaw.includes('setClipPlane') };
            })()""",
        )
        assert not p2_snippets["errors"], f"p2rank snippet harvest errors: {p2_snippets['errors']}"

        # 2. Verify surface-pointcloud-camera.html dual Section 3 sync
        url_cam = f"http://127.0.0.1:{http_port}/examples/surface-pointcloud-camera.html"
        ws.call("Page.navigate", url=url_cam)
        cdp.wait_for(
            ws,
            "document.querySelectorAll('#v-cam-a canvas, #v-cam-b canvas').length === 2"
            " && (document.getElementById('s-cam')?.textContent || '').includes('validCamera=true')",
            timeout=90,
            what="surface-pointcloud-camera ready",
        )
        time.sleep(0.25)

        cam_res = cdp.evaluate(
            ws,
            """(async () => {
                const raf = () => new Promise((r) => requestAnimationFrame(r));
                document.getElementById('sec-cam').scrollIntoView({ block: 'center' });
                await raf();
                await raf();
                await new Promise((r) => setTimeout(r, 250));

                const dp = window.py2dmolCartoonGPU && window.py2dmolCartoonGPU.directPresent
                    ? window.py2dmolCartoonGPU.directPresent() : null;
                const dualEl = document.querySelector('#sec-cam .dual-viewers');
                const hasGroupCanvas = !!(dualEl && dualEl.querySelector('[data-py2dmol-group-layer] canvas'));
                const cvA = document.querySelector('#v-cam-a canvas');
                const camBox = document.getElementById('camJsonBox');
                const camBefore = camBox.value;
                const rect = cvA.getBoundingClientRect();
                const x0 = rect.left + rect.width * 0.5;
                const y0 = rect.top + rect.height * 0.5;
                cvA.dispatchEvent(new MouseEvent('mousedown', {
                    bubbles: true, cancelable: true, clientX: x0, clientY: y0, button: 0,
                }));
                for (let i = 0; i < 20; i++) {
                    await new Promise((r) => setTimeout(r, 8));
                    window.dispatchEvent(new MouseEvent('mousemove', {
                        bubbles: true, cancelable: true, clientX: x0 + (i + 1) * 3, clientY: y0 + i * 1.2,
                    }));
                }
                window.dispatchEvent(new MouseEvent('mouseup', {
                    bubbles: true, cancelable: true, clientX: x0 + 60, clientY: y0 + 24,
                }));
                await new Promise((r) => setTimeout(r, 260));
                return {
                    errors: window.__testErrors.slice(),
                    directPresent: dp,
                    hasGroupCanvas,
                    cameraChanged: camBox.value !== camBefore && camBox.value.includes('"rotation"'),
                };
            })()""",
        )
        assert not cam_res["errors"], f"surface-pointcloud-camera errors: {cam_res['errors']}"
        dp2 = cam_res["directPresent"]
        assert dp2 and dp2.get("groupShown") is True and dp2.get("viewportOverlayShown") is False, (
            f"Expected directGroup active without viewportOverlay in #sec-cam, got {dp2}"
        )
        assert cam_res["hasGroupCanvas"], "Missing [data-py2dmol-group-layer] canvas inside #sec-cam .dual-viewers"
        assert cam_res["cameraChanged"], "Dual camera drag did not update #camJsonBox"
        print("PASS surface-pointcloud-camera (dual gpuDirectGroup + py2Dmol.syncCameras 125Hz drag)")

        # Harvest surface-pointcloud-camera snippets + offline 3PTB CIF
        cam_snippets = cdp.evaluate(
            ws,
            """(() => {
                const harvested = [];
                for (const id of ['code-surf', 'code-cloud', 'code-cam', 'code-align']) {
                    harvested.push({ name: id, id, code: document.getElementById(id)?.dataset?.rawCode || '' });
                }
                const surfChk = document.getElementById('alignSurface');
                if (surfChk && !surfChk.checked) surfChk.click();
                harvested.push({
                    name: 'code-align:surf',
                    id: 'code-align',
                    code: document.getElementById('code-align')?.dataset?.rawCode || '',
                });
                const tubeBtn = document.querySelector('#alignStyleSeg button[data-val="tube"]');
                if (tubeBtn) tubeBtn.click();
                harvested.push({
                    name: 'code-align:tube',
                    id: 'code-align',
                    code: document.getElementById('code-align')?.dataset?.rawCode || '',
                    expectedStyle: 'tube',
                });
                return {
                    errors: window.__testErrors.slice(),
                    demoCif: window.__showcaseDemoCif || '',
                    harvested,
                };
            })()""",
        )
        assert not cam_snippets["errors"], f"surface-pointcloud-camera snippet harvest errors: {cam_snippets['errors']}"
        assert len(cam_snippets["demoCif"]) > 1000, "Missing window.__showcaseDemoCif"

        # 3. Execute every harvested showcase snippet verbatim inside isolated __snippet_runner.html
        url_runner = f"http://127.0.0.1:{http_port}/examples/__snippet_runner.html"
        ws.call("Page.navigate", url=url_runner)
        cdp.wait_for(
            ws,
            "Boolean(window.py2Dmol && typeof window.py2Dmol.show === 'function' && document.getElementById('stage'))",
            timeout=30,
            what="__snippet_runner ready",
        )

        import json as _json
        p2_expect = {
            "code-pockets": (1, True, False, False),
            "code-sas": (1, False, True, False),
            "code-features": (1, True, True, False),
            "code-surf-lab": (1, True, True, False),
            "code-compare": (3, True, True, False),
            "code-micro": (1, True, False, False),
            "code-grid": (1, False, True, False),
            "code-desc": (1, False, False, True),
            "code-blobs": (1, True, False, False),
            "code-adv": (1, True, False, False),
            "code-pockets:projected": (1, True, True, False),
            "code-pockets:cutaway-no-hta": (1, True, True, False),
            "code-sas:surfel": (1, False, True, False),
            "code-blobs:pocket-hidden": (1, True, False, False),
            "code-adv:glass-pocket-stack-clip": (1, True, False, False),
        }
        cam_expect = {
            "code-surf": (1, True, False, False, 1),
            "code-cloud": (1, True, True, False, 1),
            "code-cam": (2, True, True, False, 1),
            "code-align": (1, False, False, False, 2),
            "code-align:surf": (1, True, False, False, 2),
            "code-align:tube": (1, True, False, False, 2),
        }

        all_runs = [
            (item, False, p2_expect[item["name"]]) for item in p2_snippets["harvested"]
        ] + [
            (item, True, cam_expect[item["name"]]) for item in cam_snippets["harvested"]
        ]

        for item, use_demo_fetch, expect in all_runs:
            name = item["name"]
            snip_id = item["id"]
            code = item["code"]
            assert code.strip(), f"Empty snippet code for {name}"
            for bad_tok in ("frame.residue_names", "obj.color", "colorsNeedUpdate", "background:", "'#v-", '"#v-'):
                assert bad_tok not in code, f"Disallowed token {bad_tok!r} in snippet {name}"

            run_res = cdp.evaluate(
                ws,
                f"""(async () => {{
                    const item = {_json.dumps(item)};
                    const demoCif = {_json.dumps(cam_snippets["demoCif"] if use_demo_fetch else "")};
                    const useDemoFetch = {"true" if use_demo_fetch else "false"};
                    window.__testErrors = [];
                    const stage = document.getElementById('stage');
                    for (const fn of (window.__snippetSyncStops || [])) {{ try {{ fn(); }} catch {{}} }}
                    for (const v of (window.__snippetViewers || [])) {{ try {{ v.dispose && v.dispose(); }} catch {{}} }}
                    window.__snippetSyncStops = [];
                    window.__snippetViewers = [];
                    stage.innerHTML = '';

                    if (!window.__origPyShow) {{
                        window.__origPyShow = py2Dmol.show;
                        window.__origSyncCameras = py2Dmol.syncCameras;
                        window.__origFetch = py2Dmol.fetch;
                        py2Dmol.show = function (...args) {{
                            const v = window.__origPyShow.apply(this, args);
                            window.__snippetViewers.push(v);
                            return v;
                        }};
                        py2Dmol.syncCameras = function (...args) {{
                            const stop = window.__origSyncCameras.apply(this, args);
                            if (typeof stop === 'function') window.__snippetSyncStops.push(stop);
                            return stop;
                        }};
                    }}
                    py2Dmol.fetch = useDemoFetch ? (async () => demoCif) : window.__origFetch;

                    if (item.id === 'code-compare') {{
                        stage.innerHTML = '<div class="tri-viewers" style="width:1180px;display:flex;gap:8px;">'
                            + '<div id="v-cmp-a" style="width:380px;height:420px;"></div>'
                            + '<div id="v-cmp-b" style="width:380px;height:420px;"></div>'
                            + '<div id="v-cmp-c" style="width:380px;height:420px;"></div></div>';
                    }} else if (item.id === 'code-cam') {{
                        stage.innerHTML = '<div class="dual-viewers" style="width:940px;display:flex;gap:8px;">'
                            + '<div id="v-cam-a" style="width:460px;height:320px;"></div>'
                            + '<div id="v-cam-b" style="width:460px;height:320px;"></div></div>';
                    }} else if (item.id === 'code-surf') {{
                        stage.innerHTML = '<div id="v-surf" style="width:480px;height:430px;"></div>';
                    }} else if (item.id === 'code-cloud') {{
                        stage.innerHTML = '<div id="v-cloud" style="width:480px;height:430px;"></div>';
                    }} else if (item.id === 'code-align') {{
                        stage.innerHTML = '<div id="v-align" style="width:460px;height:320px;"></div>';
                    }} else {{
                        stage.innerHTML = '<div id="viewer" style="width:520px;height:460px;"></div>';
                    }}

                    let err = null;
                    try {{
                        const AsyncFunction = Object.getPrototypeOf(async function () {{}}).constructor;
                        const fn = new AsyncFunction(item.code);
                        await fn();
                    }} catch (e) {{
                        err = e && e.stack ? e.stack : String(e);
                    }}
                    const summary = window.__snippetViewers.map((v) => ({{
                        style: v.style,
                        stylePreset: v.stylePreset,
                        objects: v.objectsData ? Object.keys(v.objectsData).length : 0,
                        surfaces: v.getSurfaces ? Object.keys(v.getSurfaces() || {{}}).length : 0,
                        pointClouds: v.getPointCloudSummary ? Object.keys(v.getPointCloudSummary() || {{}}).length : 0,
                        shapes: v.getShapes ? Object.keys(v.getShapes() || {{}}).length : 0,
                    }}));
                    for (const fn of window.__snippetSyncStops) {{ try {{ fn(); }} catch {{}} }}
                    for (const v of window.__snippetViewers) {{ try {{ v.dispose && v.dispose(); }} catch {{}} }}
                    window.__snippetSyncStops = [];
                    window.__snippetViewers = [];
                    stage.innerHTML = '';
                    return {{ errors: window.__testErrors.slice(), err, viewers: summary }};
                }})()""",
            )
            assert run_res["err"] is None, f"Snippet {name} threw: {run_res['err']}"
            assert not run_res["errors"], f"Snippet {name} runtime/console errors: {run_res['errors']}"
            exp_n = expect[0]
            exp_surf = expect[1]
            exp_pc = expect[2]
            exp_shapes = expect[3]
            exp_objs = expect[4] if len(expect) > 4 else 1
            exp_style = "tube" if item.get("expectedStyle") == "tube" else "cartoon"
            assert len(run_res["viewers"]) == exp_n, f"Snippet {name} viewer count {len(run_res['viewers'])} != {exp_n}"
            for v in run_res["viewers"]:
                assert v["style"] == exp_style, f"Snippet {name} expected style {exp_style}, got {v}"
                if exp_style == "cartoon":
                    assert v["stylePreset"] == "richardson", f"Snippet {name} expected richardson preset, got {v}"
                assert v["objects"] >= exp_objs, f"Snippet {name} expected >= {exp_objs} objects, got {v}"
            if exp_surf:
                assert any(v["surfaces"] > 0 for v in run_res["viewers"]), f"Snippet {name} created 0 surfaces: {run_res['viewers']}"
            if exp_pc:
                assert any(v["pointClouds"] > 0 for v in run_res["viewers"]), f"Snippet {name} created 0 point clouds: {run_res['viewers']}"
            if exp_shapes:
                assert any(v["shapes"] > 0 for v in run_res["viewers"]), f"Snippet {name} created 0 shapes: {run_res['viewers']}"
            if name == "code-pockets:projected":
                assert "POCKET_COLORS" in code and "pockets" in code, f"Snippet {name} missing expected POCKET_COLORS"

        print(f"PASS verbatim showcase snippets ({len(all_runs)}/{len(all_runs)} executed clean)")
        print("showcase_sync_browser: ok")
    finally:
        if proc:
            try:
                proc.kill()
            except Exception:
                pass
        shutil.rmtree(profile, ignore_errors=True)
        httpd.shutdown()


if __name__ == "__main__":
    main()
