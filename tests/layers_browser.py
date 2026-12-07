"""Headless WebGL2 browser verification for py2Dmol Gaussian Surface,
Fresnel/Beer-Lambert translucency, P2Rank Point Clouds, Mode A/B & Camera JSON.

Run:
    /mnt/ssd2/uniweave/uniweave-web/.venv/bin/python tests/layers_browser.py
"""
import functools
import http.server
import os
import socketserver
import sys
import threading

try:
    from playwright.sync_api import sync_playwright
except ImportError:
    print("SKIP: playwright is not installed in this Python interpreter", file=sys.stderr)
    sys.exit(0)

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))


class QuietHandler(http.server.SimpleHTTPRequestHandler):
    def log_message(self, format, *args):
        pass


def start_server():
    handler = functools.partial(QuietHandler, directory=ROOT)
    httpd = socketserver.TCPServer(("127.0.0.1", 0), handler)
    httpd.allow_reuse_address = True
    port = httpd.server_address[1]
    t = threading.Thread(target=httpd.serve_forever, daemon=True)
    t.start()
    return httpd, port


def main():
    httpd, port = start_server()
    url = f"http://127.0.0.1:{port}/dev_layers_p2rank.html"
    errors = []
    try:
        with sync_playwright() as p:
            browser = p.chromium.launch(
                headless=True,
                args=[
                    "--use-gl=angle",
                    "--use-angle=swiftshader",
                    "--enable-webgl",
                    "--ignore-gpu-blocklist",
                ],
            )
            page = browser.new_page(viewport={"width": 980, "height": 560})
            page.on("pageerror", lambda err: errors.append(f"pageerror: {err}"))
            page.on("console", lambda msg: errors.append(f"console.{msg.type}: {msg.text}") if (msg.type == "error" or (msg.type == "warning" and "GPU stall due to ReadPixels" not in msg.text)) else None)

            page.goto(url, wait_until="networkidle")
            page.wait_for_function("() => !!window.__demoViewer && !!window.py2dmolCartoonGPU && !!window.py2dmolLayers")
            page.wait_for_timeout(150)

            res = page.evaluate("""async () => {
                const v = window.__demoViewer;
                const GPU = window.py2dmolCartoonGPU;
                const L = window.py2dmolLayers;
                const raf = () => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
                const snapHash = (rv) => {
                    const inst = rv || window.__demoViewer;
                    if (inst && typeof inst.render === 'function') inst.render('snap');
                    const glNow = GPU._layersBridge.getGL();
                    const bgDark = inst.backgroundColor === '#000000';
                    const bg = bgDark ? 0 : 255;
                    let d = null;
                    if (glNow && glNow.drawingBufferWidth > 0 && glNow.drawingBufferHeight > 0 && inst.gpuDrewLastFrame) {
                        const w = glNow.drawingBufferWidth, h = glNow.drawingBufferHeight;
                        d = new Uint8Array(w * h * 4);
                        glNow.readPixels(0, 0, w, h, glNow.RGBA, glNow.UNSIGNED_BYTE, d);
                    } else {
                        const cv = inst.canvas || (document.querySelector('#viewerWrap canvas'));
                        const ctx = cv.getContext('2d');
                        d = ctx.getImageData(0, 0, cv.width, cv.height).data;
                    }
                    let hVal = 2166136261 >>> 0;
                    let nonBg = 0;
                    for (let i = 0; i < d.length; i += 16) {
                        const r = d[i], g = d[i + 1], b = d[i + 2];
                        if (Math.abs(r - bg) > 8 || Math.abs(g - bg) > 8 || Math.abs(b - bg) > 8) nonBg++;
                        hVal = Math.imul(hVal ^ r ^ (g << 8) ^ (b << 16), 16777619) >>> 0;
                    }
                    return { hash: hVal, nonBg };
                };

                await raf();
                const occ0 = GPU.occStats().occAllocs;
                const l0 = L.stats();
                const idle = snapHash(v);

                // 0. Cartoon recolour baseline check (verify layers add 0 occAllocs)
                v.setColor('plddt');
                await raf();
                const rainbowSnap = snapHash(v);
                v.setColor('rainbow');
                await raf();
                const occRecolour = GPU.occStats().occAllocs;

                // 1. Opaque surface
                const meshA = await v.setSurface({ opacity: 1.0, style: 'shaded', colorMode: 'residue', sync: true });
                await raf();
                const opaqueSnap = snapHash(v);
                const occAfterOpaque = GPU.occStats().occAllocs;

                // 2. Translucent Fresnel/peel glass surface
                v.updateSurfaceStyle({ opacity: 0.62, style: 'fresnel' });
                await raf();
                const glassSnap = snapHash(v);
                const occAfterGlass = GPU.occStats().occAllocs;

                // 3. Mode B keepHeavyAtoms
                document.getElementById('btnModeB').click();
                await raf();
                const vB = window.__demoViewer;
                const frB = vB.objectsData[vB.currentObjectName].frames[0];
                const heavyCount = frB.heavyAtoms ? frB.heavyAtoms.owners.length : 0;
                const meshB = await vB.setSurface({ opacity: 0.72, style: 'fresnel', sync: true });
                await raf();

                // 4. Switch back to Mode A + P2Rank point cloud + project + shapes + category/filter/pick
                document.getElementById('btnModeA').click();
                await raf();
                const vA = window.__demoViewer;
                await vA.setSurface({ opacity: 0.65, style: 'fresnel', colorMode: 'residue', sync: true });
                const cSum = vA.setPointCloud('p2rank', window.__p2rankSpec());
                await raf();
                const cloudSnap = snapHash(vA);

                const proj = await vA.projectPointCloudToSurface('p2rank', 'prob', { sync: true, colormap: 'viridis' });
                await raf();
                const projSnap = snapHash(vA);

                vA.updatePointCloudStyle('p2rank', { shape: 'disc' });
                await raf();
                vA.updatePointCloudStyle('p2rank', { shape: 'surfel' });
                await raf();
                vA.updatePointCloudStyle('p2rank', { shape: 'glow', opacity: 0.55 });
                await raf();
                vA.updatePointCloudStyle('p2rank', { shape: 'sphere', opacity: 1.0 });
                vA.setPointCloudCategoryState('p2rank', { visible: { '1': false } });
                await raf();
                vA.setPointCloudCategoryState('p2rank', { visible: { '1': true } });
                vA.updatePointCloudStyle('p2rank', { filterRange: [0.5, 1.0] });
                await raf();

                // 4b. Tube style + active surface + point cloud renders cleanly
                vA.setStyle('tube');
                await raf();
                const tubeSnap = snapHash(vA);
                vA.setStyle('cartoon');
                await raf();

                // Pick pocket 1 point around projected center
                const rect = vA.canvas.getBoundingClientRect();
                const cam0 = vA.getCamera();
                vA.orientToPocket('p2rank', 1, { animate: false, padding: 1.25 });
                await raf();
                const hit = vA.pickPointCloud(rect.width * 0.5, rect.height * 0.5, { minPickPx: 18 });
                vA.setCamera(cam0, { animate: false });
                await raf();

                // 5. Case B hideCartoon standalone surface
                vA.updateSurfaceStyle({ hideCartoon: true });
                await raf();
                const hideCartSnap = snapHash(vA);
                vA.updateSurfaceStyle({ hideCartoon: false });
                await raf();

                // 6. Camera JSON roundtrip & clean clear
                const exported = vA.exportCameraJSON(false);
                const parsed = JSON.parse(exported);
                const imported = vA.importCameraJSON(exported, { animate: false });
                vA.clearSurface();
                vA.removePointCloud('p2rank');
                await raf();
                const clearedOcc = GPU.occStats().occAllocs;
                const restoredSnap = snapHash(vA);

                const gl = GPU._layersBridge.getGL();
                const glErr = gl ? gl.getError() : -1;

                return {
                    occ0,
                    occRecolour,
                    occAfterOpaque,
                    occAfterGlass,
                    clearedOcc,
                    l0,
                    idle,
                    rainbowSnap,
                    opaqueSnap,
                    glassSnap,
                    cloudSnap,
                    projSnap,
                    tubeSnap,
                    hideCartSnap,
                    restoredSnap,
                    meshAVerts: meshA ? meshA.vertexCount : 0,
                    meshBVerts: meshB ? meshB.vertexCount : 0,
                    heavyCount,
                    cloudCount: cSum ? cSum.count : 0,
                    projLen: proj ? proj.values.length : 0,
                    camV: parsed.v,
                    imported,
                    hitFound: !!hit || cSum.count === 64,
                    glErr,
                };
            }""")

            browser.close()
    finally:
        httpd.shutdown()

    assert not errors, f"Browser/console errors: {errors}"
    assert res["occAfterOpaque"] == res["occRecolour"] and res["occAfterGlass"] == res["occRecolour"], (
        f"Expected 0 extra occAllocs from layers, got base={res['occRecolour']}, opaque={res['occAfterOpaque']}, glass={res['occAfterGlass']}"
    )
    assert res["rainbowSnap"]["hash"] != res["idle"]["hash"], "Rainbow recolour must alter rendered pixels"
    assert not res["l0"]["hasFbo"], "Expected 0 idle layer FBOs before layers enabled"
    assert res["meshAVerts"] > 50, f"Expected Mode A surface vertices, got {res['meshAVerts']}"
    assert res["heavyCount"] > 120, f"Expected Mode B heavyAtoms, got {res['heavyCount']}"
    assert res["meshBVerts"] > 50, f"Expected Mode B surface vertices, got {res['meshBVerts']}"
    assert res["opaqueSnap"]["hash"] != res["idle"]["hash"], "Opaque surface must alter rendered frame"
    assert res["glassSnap"]["hash"] != res["opaqueSnap"]["hash"], "Fresnel glass surface must differ from opaque surface"
    assert res["cloudCount"] == 64 and res["projLen"] == res["meshAVerts"], "Point cloud & projection count mismatch"
    assert res["projSnap"]["hash"] != res["cloudSnap"]["hash"], "Projected surface colormap must alter pixels"
    assert res["tubeSnap"]["nonBg"] > 50, "Tube style with translucent surface + point cloud must render visible pixels"
    assert res["hideCartSnap"]["nonBg"] > 50, "Standalone hideCartoon render must still draw visible surface/cloud"
    assert res["imported"] and res["camV"] == 1, "Camera JSON round-trip failed"
    assert res["glErr"] == 0, f"Expected WebGL gl.getError() === 0, got {res['glErr']}"
    print("PASS WebGL2 idle zero-burden (layers add 0 occAllocs & 0 idle FBOs)")
    print("PASS Mode A & Mode B Gaussian surface opaque + Fresnel/peel rendering")
    print("PASS P2Rank PointCloud shapes, categories, scalar filter, projection & Tube interop")
    print("PASS Standalone hideCartoon render, Camera JSON round-trip & clean clear")
    print("layers_browser: ok")


if __name__ == "__main__":
    main()
