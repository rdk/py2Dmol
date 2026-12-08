"""Headless WebGL2 browser verification for py2Dmol Gaussian Surface,
Fresnel/Beer-Lambert translucency, P2Rank Point Clouds, Mode A/B, MSAA/FBO pool & Camera JSON.

Run:
    python3 tests/layers_browser.py
"""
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


class QuietHandler(http.server.SimpleHTTPRequestHandler):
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


def main():
    httpd, http_port = start_server()
    cdp_port = free_port()
    profile = tempfile.mkdtemp(prefix="py2dmol_layers_")
    proc = None
    ws = None
    url = f"http://127.0.0.1:{http_port}/dev_layers_p2rank.html"
    try:
        proc, ws = cdp.launch(
            cdp_port,
            profile,
            extra_args=[
                "--no-sandbox",
                "--use-gl=angle",
                "--use-angle=swiftshader",
                "--enable-webgl",
                "--ignore-gpu-blocklist",
            ],
        )
        ws.call("Page.enable")
        ws.call("Runtime.enable")
        ws.call(
            "Page.addScriptToEvaluateOnNewDocument",
            source="""
                window.__testErrors = [];
                window.addEventListener('error', (e) => {
                    window.__testErrors.push('pageerror: ' + (e.message || e.error || 'unknown'));
                });
                window.addEventListener('unhandledrejection', (e) => {
                    window.__testErrors.push('rejection: ' + (e.reason && e.reason.message ? e.reason.message : String(e.reason)));
                });
                const origErr = console.error;
                const origWarn = console.warn;
                console.error = function () {
                    window.__testErrors.push('console.error: ' + Array.from(arguments).join(' '));
                    return origErr.apply(this, arguments);
                };
                console.warn = function () {
                    const txt = Array.from(arguments).join(' ');
                    if (!txt.includes('GPU stall due to ReadPixels')) {
                        window.__testErrors.push('console.warn: ' + txt);
                    }
                    return origWarn.apply(this, arguments);
                };
            """,
        )
        ws.call(
            "Emulation.setDeviceMetricsOverride",
            width=980,
            height=620,
            deviceScaleFactor=1,
            mobile=False,
        )
        ws.call("Page.navigate", url=url)
        cdp.wait_for(
            ws,
            "!!window.__demoViewer && !!window.py2dmolCartoonGPU && !!window.py2dmolLayers",
            timeout=45,
            what="layers demo ready",
        )
        time.sleep(0.2)

        res = cdp.evaluate(
            ws,
            """(async () => {
                const v = window.__demoViewer;
                const GPU = window.py2dmolCartoonGPU;
                const L = window.py2dmolLayers;
                const raf = () => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
                const snapHash = (rv, samplePixel) => {
                    const inst = rv || window.__demoViewer;
                    if (inst && typeof inst.render === 'function') inst.render('snap');
                    const glNow = GPU._layersBridge.getGL();
                    let bgRgb = [255, 255, 255];
                    const bgStr = String(inst.backgroundColor || '').trim().toLowerCase();
                    if (bgStr === '#000000' || bgStr === '#000' || bgStr === 'black') bgRgb = [0, 0, 0];
                    else {
                        const hm = bgStr.match(/^#([0-9a-f]{6})$/i);
                        if (hm) {
                            const n = parseInt(hm[1], 16);
                            bgRgb = [(n >> 16) & 255, (n >> 8) & 255, n & 255];
                        }
                    }
                    let d = null, w = 0, h = 0;
                    if (glNow && glNow.drawingBufferWidth > 0 && glNow.drawingBufferHeight > 0 && inst.gpuDrewLastFrame) {
                        w = glNow.drawingBufferWidth;
                        h = glNow.drawingBufferHeight;
                        d = new Uint8Array(w * h * 4);
                        glNow.readPixels(0, 0, w, h, glNow.RGBA, glNow.UNSIGNED_BYTE, d);
                    } else {
                        const cv = inst.canvas || document.querySelector('#viewerWrap canvas');
                        w = cv.width; h = cv.height;
                        d = cv.getContext('2d').getImageData(0, 0, w, h).data;
                    }
                    let hVal = 2166136261 >>> 0;
                    let nonBg = 0;
                    for (let i = 0; i < d.length; i += 16) {
                        const r = d[i], g = d[i + 1], b = d[i + 2];
                        if (Math.abs(r - bgRgb[0]) > 8 || Math.abs(g - bgRgb[1]) > 8 || Math.abs(b - bgRgb[2]) > 8) nonBg++;
                        hVal = Math.imul(hVal ^ r ^ (g << 8) ^ (b << 16), 16777619) >>> 0;
                    }
                    let corner = null;
                    if (samplePixel && w > 8 && h > 8) {
                        const ci = (2 * w + 2) * 4;
                        corner = [d[ci], d[ci + 1], d[ci + 2]];
                    }
                    return { hash: hVal, nonBg, corner };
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

                // 4c. H1 orientToPocket moves camera to Pocket 1 & picks Pocket 1
                const cam0 = vA.getCamera();
                const orientOk = vA.orientToPocket('p2rank', 1, { animate: false, padding: 1.25 });
                await raf();
                const rect = vA.canvas.getBoundingClientRect();
                const hitPocket1 = vA.pickPointCloud(rect.width * 0.5, rect.height * 0.5, { minPickPx: 18 });
                const camAfterOrient = vA.getCamera();

                // 4d. H3 off-centre pick under zoom != 1.0 + H4 cloud replacement
                vA.setCamera({ v: 1, rotation: [[1, 0, 0], [0, 1, 0], [0, 0, 1]], center: [0, 0, 0], extent: 30, aspect: [1, 1], zoom: 1.7 }, { animate: false });
                vA.setPointCloud('offc', { positions: [[10, 5, 0]], radius: 0.75, solidColor: '#ff0000' });
                await raf();
                const scOff = vA._viewportScale(rect.width, rect.height);
                const hitOff = vA.pickPointCloud(rect.width * 0.5 + 10 * scOff, rect.height * 0.5 - 5 * scOff, { cloudId: 'offc', minPickPx: 4 });
                const offSnap1 = snapHash(vA);
                vA.setPointCloud('offc', { positions: [[-10, -5, 0]], radius: 1.4, solidColor: '#00ff00' });
                await raf();
                const offSnap2 = snapHash(vA);
                vA.removePointCloud('offc');
                vA.setCamera(cam0, { animate: false });
                await raf();

                // 5. H2 + L1: standalone hideCartoon with custom dark background & zoom scaling
                const prevBg = vA.backgroundColor;
                vA.backgroundColor = '#102030';
                vA.updateSurfaceStyle({ hideCartoon: true });
                vA.setCamera({ v: 1, rotation: [[1, 0, 0], [0, 1, 0], [0, 0, 1]], zoom: 1.0 }, { animate: false });
                await raf();
                const hideCartZ1 = snapHash(vA, true);
                const scaleZ1 = vA._viewScale;
                vA.setCamera({ v: 1, rotation: [[1, 0, 0], [0, 1, 0], [0, 0, 1]], zoom: 2.0 }, { animate: false });
                await raf();
                const hideCartZ2 = snapHash(vA, true);
                const scaleZ2 = vA._viewScale;
                vA.backgroundColor = prevBg;
                vA.updateSurfaceStyle({ hideCartoon: false });
                vA.setCamera(cam0, { animate: false });
                await raf();

                // 6. Camera JSON roundtrip (focused preserves focalLength; whole-scene omits unless includeFocalLength: true)
                const exported = vA.exportCameraJSON(true);
                const parsed = JSON.parse(exported);
                const imported = vA.importCameraJSON(exported, { animate: false });
                vA.setCamera({ v: 1, rotation: [[1, 0, 0], [0, 1, 0], [0, 0, 1]], center: null, extent: null, zoom: 1.0 }, { animate: false });
                const parsedWhole = JSON.parse(vA.exportCameraJSON(false));
                const parsedWholeOptIn = JSON.parse(vA.exportCameraJSON(false, { includeFocalLength: true }));
                vA.setCamera(cam0, { animate: false });

                // 7. M8 + M10: second viewer size bucket + dispose releases GPU FBOs, meshes, clouds & configs
                const wrap2 = document.createElement('div');
                wrap2.id = 'viewerWrap2';
                wrap2.style.cssText = 'width:320px;height:240px;';
                document.body.appendChild(wrap2);
                const v2 = py2Dmol.show(wrap2, window.__makeHelixCIF(), { width: 320, height: 240, dark: true });
                await v2.setSurface({ opacity: 0.7, style: 'fresnel', sync: true });
                await raf();
                const statsWithTwo = L.stats();
                // Re-mounting onto wrap2 must dispose old v2 cleanly
                const v2Re = py2Dmol.show(wrap2, window.__makeHelixCIF(), { width: 320, height: 240, dark: true });
                await v2Re.setSurface({ opacity: 0.7, style: 'fresnel', sync: true });
                await raf();
                const v2DisposedPrev = !!v2._disposed;

                const gl = GPU._layersBridge.getGL();
                const glErr = gl ? gl.getError() : -1;

                // Cleanly dispose both viewers and inspect released state
                const idA = vA.viewerId;
                const idB = v2Re.viewerId;
                vA.dispose();
                v2Re.dispose();
                wrap2.remove();
                const statsAfterDispose = L.stats();
                const cfgRemainingA = !!(window.py2dmol_configs && window.py2dmol_configs[idA]);
                const cfgRemainingB = !!(window.py2dmol_configs && window.py2dmol_configs[idB]);

                return {
                    errors: window.__testErrors || [],
                    occ0,
                    occRecolour,
                    occAfterOpaque,
                    occAfterGlass,
                    l0,
                    idle,
                    rainbowSnap,
                    opaqueSnap,
                    glassSnap,
                    cloudSnap,
                    projSnap,
                    tubeSnap,
                    hideCartZ1,
                    hideCartZ2,
                    scaleRatio: (scaleZ1 > 0) ? (scaleZ2 / scaleZ1) : 0,
                    meshAVerts: meshA ? meshA.vertexCount : 0,
                    meshBVerts: meshB ? meshB.vertexCount : 0,
                    heavyCount,
                    cloudCount: cSum ? cSum.count : 0,
                    projLen: proj ? proj.values.length : 0,
                    camV: parsed.v,
                    hasFocalLengthFocused: Number.isFinite(parsed.focalLength),
                    hasFocalLengthWholeDefault: 'focalLength' in parsedWhole,
                    hasFocalLengthWholeOptIn: Number.isFinite(parsedWholeOptIn.focalLength),
                    imported,
                    orientOk: orientOk === vA,
                    orientCenterDiff: Math.hypot(camAfterOrient.center[0], camAfterOrient.center[1], camAfterOrient.center[2]),
                    pocket1Id: hitPocket1 && hitPocket1.categories && hitPocket1.categories.pocket ? hitPocket1.categories.pocket.id : null,
                    offHitCloud: hitOff ? hitOff.cloudId : null,
                    offHitIdx: hitOff ? hitOff.index : -1,
                    offChanged: offSnap1.hash !== offSnap2.hash,
                    statsWithTwo,
                    v2DisposedPrev,
                    statsAfterDispose,
                    cfgRemainingA,
                    cfgRemainingB,
                    glErr,
                };
            })()""",
        )
    finally:
        if ws and ws.s:
            try:
                ws.s.close()
            except Exception:
                pass
        if proc:
            try:
                proc.kill()
                proc.wait(timeout=5)
            except Exception:
                pass
        shutil.rmtree(profile, ignore_errors=True)
        httpd.shutdown()
        httpd.server_close()

    assert not res["errors"], f"Browser/console errors: {res['errors']}"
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
    assert res["orientOk"] and res["orientCenterDiff"] > 5.0 and res["pocket1Id"] == 1, (
        f"H1 orientToPocket / pocket pick failed: ok={res['orientOk']} diff={res['orientCenterDiff']} pocketId={res['pocket1Id']}"
    )
    assert res["offHitCloud"] == "offc" and res["offHitIdx"] == 0, f"H3 off-centre pick failed: {res['offHitCloud']}#{res['offHitIdx']}"
    assert res["offChanged"], "H4 cloud replacement did not alter rendered pixels"
    assert res["hideCartZ1"]["nonBg"] > 50 and res["hideCartZ2"]["nonBg"] > res["hideCartZ1"]["nonBg"] * 1.4 and abs(res["scaleRatio"] - 2.0) < 1e-4, (
        f"H2 standalone zoom scaling failed: ratio={res['scaleRatio']} z1={res['hideCartZ1']} z2={res['hideCartZ2']}"
    )
    c = res["hideCartZ1"]["corner"]
    assert c and abs(c[0] - 16) <= 3 and abs(c[1] - 32) <= 3 and abs(c[2] - 48) <= 3, f"L1 custom background color lost: {c}"
    assert res["imported"] and res["camV"] == 1 and res["hasFocalLengthFocused"] and not res["hasFocalLengthWholeDefault"] and res["hasFocalLengthWholeOptIn"], (
        f"Camera JSON round-trip failed: {res['camV']} focused={res['hasFocalLengthFocused']} wholeDef={res['hasFocalLengthWholeDefault']} wholeOpt={res['hasFocalLengthWholeOptIn']}"
    )
    assert 2 <= res["statsWithTwo"]["fboCount"] <= 4, f"M8 size-bucketed FBO pool unexpected count: {res['statsWithTwo']}"
    assert res["v2DisposedPrev"], "M10 remount did not dispose previous viewer"
    assert res["statsAfterDispose"]["cloudCount"] == 0 and res["statsAfterDispose"]["meshLruCount"] == 0 and not res["statsAfterDispose"]["hasFbo"], (
        f"M10 GPU resources leaked after dispose: {res['statsAfterDispose']}"
    )
    assert not res["cfgRemainingA"] and not res["cfgRemainingB"], "M10 py2dmol_configs entry not cleaned on dispose"
    assert res["glErr"] == 0, f"Expected WebGL gl.getError() === 0, got {res['glErr']}"
    print("PASS WebGL2 idle zero-burden, H1/H2/H3/H4, M8 MSAA/FBO pool, M10 dispose & L1 bg")
    print("layers_browser: ok")


if __name__ == "__main__":
    main()
