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

                // 6b. Pixel-exact Z-depth & multi-cloud compositing tests (Z1-Z5)
                const readCenterPx = (inst) => {
                    inst.render('z-depth-test');
                    const glNow = GPU._layersBridge.getGL();
                    const w = glNow.drawingBufferWidth, h = glNow.drawingBufferHeight;
                    const p = new Uint8Array(4);
                    glNow.readPixels(Math.floor(w * 0.5), Math.floor(h * 0.5), 1, 1, glNow.RGBA, glNow.UNSIGNED_BYTE, p);
                    return [p[0], p[1], p[2], p[3]];
                };
                const R_ID = [[1, 0, 0], [0, 1, 0], [0, 0, 1]];
                const R_Y180 = [[-1, 0, 0], [0, 1, 0], [0, 0, -1]];
                const R_SIDE_FRONT = [[0, 0, -1], [0, 1, 0], [1, 0, 0]];
                const R_SIDE_BACK = [[0, 0, 1], [0, 1, 0], [-1, 0, 0]];
                const setViewZ = (rot, ext) => vA.setCamera({
                    v: 1, rotation: rot, center: [0, 0, 0], extent: ext || 12, aspect: [1, 1], zoom: 1.0, ortho: 1.0,
                }, { animate: false });

                vA.removePointCloud('p2rank');
                vA.clearSurface();
                vA.backgroundColor = '#ffffff';
                vA.setOpacity({ range: [0, vA.coords.length] }, 0);

                // Z1: Intra-cloud translucent depth sorting (red at +4, blue at -4, opacity 0.94)
                vA.setPointCloud('z1', {
                    positions: [[0, 0, 4], [0, 0, -4]],
                    colors: [[255, 0, 0, 255], [0, 0, 255, 255]],
                    colorMode: 'colors',
                    shape: 'sphere',
                    radius: 3.0,
                    opacity: 0.94,
                });
                setViewZ(R_ID, 12);
                const z1Front = readCenterPx(vA);
                setViewZ(R_Y180, 12);
                const z1Back = readCenterPx(vA);
                vA.removePointCloud('z1');

                // Z2: Inter-cloud interleaved sorting (translucent surfel registered BEFORE grid spheres)
                vA.setPointCloud('z2-sas', {
                    positions: [[0, 0, 6]],
                    radius: 4.0,
                    solidColor: '#00cc00',
                    colorMode: 'solid',
                    shape: 'surfel',
                    opacity: 0.45,
                });
                vA.setPointCloud('z2-grid', {
                    positions: [[0, 0, 0]],
                    radius: 3.0,
                    solidColor: '#ff0000',
                    colorMode: 'solid',
                    shape: 'sphere',
                    opacity: 0.94,
                });
                setViewZ(R_ID, 12);
                const z2OneFront = readCenterPx(vA);
                setViewZ(R_Y180, 12);
                const z2OneBack = readCenterPx(vA);

                // Z2 symmetric shells at +6 and -6 around red sphere at 0: front surfel must always win on top
                vA.setPointCloud('z2-sas', {
                    positions: [[0, 0, 6], [0, 0, -6]],
                    radius: 4.0,
                    solidColor: '#00cc00',
                    colorMode: 'solid',
                    shape: 'surfel',
                    opacity: 0.45,
                });
                setViewZ(R_ID, 12);
                const z2BothFront = readCenterPx(vA);
                setViewZ(R_Y180, 12);
                const z2BothBack = readCenterPx(vA);
                vA.removePointCloud('z2-sas');
                vA.removePointCloud('z2-grid');

                // Z3: Translucent surfel registered BEFORE opaque sphere (opaque Stage 1 writes depth before Stage 3)
                vA.setPointCloud('z3-sas', {
                    positions: [[0, 0, 6]],
                    radius: 4.0,
                    solidColor: '#00cc00',
                    colorMode: 'solid',
                    shape: 'surfel',
                    opacity: 0.45,
                });
                vA.setPointCloud('z3-grid', {
                    positions: [[0, 0, 0]],
                    radius: 3.0,
                    solidColor: '#ff0000',
                    colorMode: 'solid',
                    shape: 'sphere',
                    opacity: 1.0,
                });
                setViewZ(R_ID, 12);
                const z3Front = readCenterPx(vA);
                setViewZ(R_Y180, 12);
                const z3Back = readCenterPx(vA);
                vA.removePointCloud('z3-sas');
                vA.removePointCloud('z3-grid');

                // Z4: Opaque surface (Stage 2) vs translucent point cloud (Stage 3)
                vA.setOpacity({ range: [0, vA.coords.length] }, 1);
                await vA.setSurface({ style: 'shaded', opacity: 1.0, colorMode: 'solid', solidColor: '#d0d4dc', hideCartoon: true, sync: true });
                vA.setPointCloud('z4-cloud', {
                    positions: [[40, 0, 0]],
                    radius: 3.5,
                    solidColor: '#ff0000',
                    colorMode: 'solid',
                    shape: 'sphere',
                    opacity: 0.78,
                });
                setViewZ(R_SIDE_FRONT, 24);
                const z4Front = readCenterPx(vA);
                setViewZ(R_SIDE_BACK, 24);
                const z4Back = readCenterPx(vA);
                vA.removePointCloud('z4-cloud');
                vA.clearSurface();

                // Z5: depthMode: 'front' back-to-front Z-sorting
                vA.setOpacity({ range: [0, vA.coords.length] }, 0);
                vA.setPointCloud('z5-front', {
                    positions: [[0, 0, 4], [0, 0, -4]],
                    colors: [[255, 0, 0, 255], [0, 0, 255, 255]],
                    colorMode: 'colors',
                    shape: 'sphere',
                    radius: 3.0,
                    opacity: 0.90,
                    depthMode: 'front',
                });
                setViewZ(R_ID, 12);
                const z5Front = readCenterPx(vA);
                setViewZ(R_Y180, 12);
                const z5Back = readCenterPx(vA);
                vA.removePointCloud('z5-front');

                // P1: Explicit grid-cluster palette coloring, zero-remesh palette update & tightness vs blobbiness footprint
                const readHalvesStats = (inst) => {
                    inst.render('palette-blob-test');
                    const glNow = GPU._layersBridge.getGL();
                    const w = glNow.drawingBufferWidth, h = glNow.drawingBufferHeight;
                    const buf = new Uint8Array(w * h * 4);
                    glNow.readPixels(0, 0, w, h, glNow.RGBA, glNow.UNSIGNED_BYTE, buf);
                    let lR = 0, lG = 0, lB = 0, lN = 0;
                    let rR = 0, rG = 0, rB = 0, rN = 0;
                    const mid = Math.floor(w * 0.5);
                    for (let y = 0; y < h; y++) {
                        for (let x = 0; x < w; x++) {
                            const o = (y * w + x) * 4;
                            const rr = buf[o], gg = buf[o + 1], bb = buf[o + 2];
                            if (Math.abs(rr - 255) > 12 || Math.abs(gg - 255) > 12 || Math.abs(bb - 255) > 12) {
                                if (x < mid) { lR += rr; lG += gg; lB += bb; lN++; }
                                else { rR += rr; rG += gg; rB += bb; rN++; }
                            }
                        }
                    }
                    return {
                        total: lN + rN,
                        lN, rN,
                        leftMean: lN ? [Math.round(lR / lN), Math.round(lG / lN), Math.round(lB / lN)] : [255, 255, 255],
                        rightMean: rN ? [Math.round(rR / rN), Math.round(rG / rN), Math.round(rB / rN)] : [255, 255, 255],
                    };
                };
                const mkCube = (cx) => {
                    const out = [];
                    for (const dx of [-0.6, 0.6]) for (const dy of [-0.6, 0.6]) for (const dz of [-0.6, 0.6]) {
                        out.push(cx + dx, dy, dz);
                    }
                    return out;
                };
                const p1Coords = new Float32Array(mkCube(-10).concat(mkCube(10)));
                const p1Owners = new Int32Array([1, 1, 1, 1, 1, 1, 1, 1, 2, 2, 2, 2, 2, 2, 2, 2]);
                const p1Chains = ['P1', 'P1', 'P1', 'P1', 'P1', 'P1', 'P1', 'P1', 'P2', 'P2', 'P2', 'P2', 'P2', 'P2', 'P2', 'P2'];
                setViewZ(R_ID, 20);
                const meshP1Tight = await vA.setSurface({
                    atomSource: 'explicit',
                    atoms: p1Coords,
                    owners: p1Owners,
                    chains: p1Chains,
                    colorMode: 'palette',
                    palette: { 1: '#e03030', 2: '#2060e8' },
                    sigma: 0.68,
                    iso: 0.80,
                    spacing: 0.38,
                    adaptSmall: false,
                    style: 'shaded',
                    opacity: 1.0,
                    hideCartoon: true,
                    sync: true,
                });
                const p1TightStats = readHalvesStats(vA);
                vA.updateSurfaceStyle({ palette: { 1: '#20a848', 2: '#e03030' } });
                const p1RecolorSameMesh = vA._surfaceLayer && vA._surfaceLayer.mesh === meshP1Tight;
                const p1RecolorStats = readHalvesStats(vA);
                await vA.setSurface({
                    atomSource: 'explicit',
                    atoms: p1Coords,
                    owners: p1Owners,
                    chains: p1Chains,
                    colorMode: 'palette',
                    palette: { 1: '#20a848', 2: '#e03030' },
                    sigma: 2.2,
                    iso: 0.55,
                    spacing: 0.72,
                    adaptSmall: false,
                    style: 'shaded',
                    opacity: 1.0,
                    hideCartoon: true,
                    sync: true,
                });
                const p1BlobbyStats = readHalvesStats(vA);
                vA.clearSurface();

                // F1..F5 & F7: Multi-surface, category toggle, custom colormap + reverse + scalarOpacity,
                // scalar-field isosurface + wireframe/mesh, 3D vectors/dashed/ellipsoids, model-space planar clip cap, 3D labels
                setViewZ(R_ID, 20);
                await vA.setSurface('blobs', {
                    atomSource: 'explicit', atoms: p1Coords, owners: p1Owners, chains: p1Chains,
                    colorMode: 'palette', palette: { 1: '#e03030', 2: '#2060e8' },
                    sigma: 0.72, iso: 0.80, spacing: 0.42, adaptSmall: false, style: 'shaded', opacity: 1.0, order: 1, hideCartoon: true, sync: true,
                });
                const blobMeshRef = vA.getSurface('blobs').mesh;
                await vA.setSurface('shell', {
                    atomSource: 'explicit', atoms: new Float32Array(mkCube(0)), owners: new Int32Array(8).fill(0), chains: Array(8).fill('S'),
                    style: 'fresnel', colorMode: 'solid', solidColor: '#cbd5e1', opacity: 0.40, order: 2,
                    sigma: 1.8, iso: 0.45, spacing: 0.6, adaptSmall: false, hideCartoon: true, sync: true,
                });
                await raf();
                const multiSurfNames = Object.keys(vA.getSurfaces());
                const multiSnap = snapHash(vA);
                vA.setSurfaceCategoryState('blobs', { visible: { 1: false } });
                await raf();
                const catHideSameMesh = vA.getSurface('blobs').mesh === blobMeshRef;
                const catHideShellStats = readHalvesStats(vA);
                vA.removeSurface('shell');
                await raf();
                const catHideStats = readHalvesStats(vA);
                vA.clearSurface();

                // Custom colormap + reverse + scalarOpacity
                py2Dmol.registerColormap('f3Warm', ['#1d4ed8', '#f8fafc', '#dc2626']);
                await vA.setSurface('scFade', {
                    atomSource: 'explicit', atoms: new Float32Array(mkCube(0)), owners: new Int32Array(8).fill(0), chains: Array(8).fill('S'),
                    style: 'fresnel', opacity: 0.9, hideCartoon: true, sigma: 1.4, iso: 0.5, spacing: 0.48, adaptSmall: false, sync: true,
                });
                const scCloud = vA.setPointCloud('scPts', {
                    positions: [[-1.5, 0, 0], [1.5, 0, 0]],
                    channels: { s: [0.0, 1.0] },
                    radius: 0.6,
                });
                await vA.projectPointCloudToSurface('scPts', 's', { surfaceId: 'scFade', colormap: 'f3Warm', reverse: false, sync: true });
                await raf();
                const scNormSnap = snapHash(vA);
                vA.updateSurfaceStyle('scFade', { reverse: true, scalarOpacity: { min: 0.1, max: 1.0, discardBelow: 0.1 } });
                await raf();
                const scRevSnap = snapHash(vA);
                vA.removePointCloud('scPts');
                vA.clearSurface();

                // Isosurface + wireframe
                const isoPts = [];
                const isoVals = [];
                for (const dx of [-1.2, 0, 1.2]) for (const dy of [-1.2, 0, 1.2]) for (const dz of [-1.2, 0, 1.2]) {
                    isoPts.push(dx - 5, dy, dz); isoVals.push(+0.65);
                    isoPts.push(dx + 5, dy, dz); isoVals.push(-0.65);
                }
                await vA.setIsosurface('isoTest', {
                    points: new Float32Array(isoPts), values: new Float32Array(isoVals),
                    iso: 0.25, sign: 'both', style: 'wireframe', opacity: 0.95, hideCartoon: true, sync: true,
                });
                await raf();
                const isoWireSnap = snapHash(vA);
                vA.clearSurface();

                // Shapes (arrows + dashed + wireframe ellipsoid)
                vA.setVectors('vecTest', {
                    origins: [[-6, 0, 0], [6, 0, 0]],
                    directions: [[0, 6, 0], [0, -6, 0]],
                    color: '#ea580c',
                    radius: 0.45,
                });
                vA.setShapes('shTest', {
                    dashed: [{ start: [-6, 0, 0], end: [6, 0, 0], radius: 0.25, color: '#0284c7' }],
                    ellipsoids: [{ center: [0, 0, 0], radii: [4, 2, 2], style: 'wireframe', color: '#16a34a' }],
                });
                await raf();
                const shapesSnap = snapHash(vA);
                vA.clearShapes();

                // Model-space slicing plane with planar cutaway cap on closed centered sphere
                setViewZ(R_ID, 20);
                await vA.setSurface('cutSphere', {
                    atomSource: 'explicit', atoms: new Float32Array(mkCube(0)), owners: new Int32Array(8).fill(0), chains: Array(8).fill('C'),
                    style: 'shaded', colorMode: 'solid', solidColor: '#cbd5e1', opacity: 1.0,
                    sigma: 2.2, iso: 0.35, spacing: 0.45, adaptSmall: false, clipCap: 'planar', clipCapColor: '#ef4444', hideCartoon: true, sync: true,
                });
                vA.setClipPlane({ normal: [0, 0, -1], point: [0, 0, 0.5], cap: 'planar', capColor: '#ef4444' });
                await raf();
                const glCap = GPU._layersBridge.getGL();
                const wC = glCap.drawingBufferWidth, hC = glCap.drawingBufferHeight;
                const capPx = new Uint8Array(4);
                glCap.readPixels(Math.floor(wC * 0.5), Math.floor(hC * 0.5), 1, 1, glCap.RGBA, glCap.UNSIGNED_BYTE, capPx);
                vA.clearClipPlanes();
                vA.clearSurface();

                // worldToScreen & 3D labels on overlay canvas
                vA.setLabels('lblTest', [{ position: [0, 0, 0], text: 'P1', subtext: '0.94', color: '#dc2626', offset: [0, 8] }]);
                await raf();
                const lblProj = vA.worldToScreen([0, 0, 0]);
                const lblSummary = vA.getLabels('lblTest');
                const cv2d = vA.canvas.getContext('2d');
                const img2d = cv2d.getImageData(0, 0, vA.canvas.width, vA.canvas.height).data;
                let lblOpaquePx = 0;
                for (let k = 3; k < img2d.length; k += 16) if (img2d[k] > 20) lblOpaquePx++;

                // S1: setSurfaceCategoryState visibility works on both 'solid' and 'scalar' surfaces with zero remesh
                setViewZ(R_ID, 20);
                await vA.setSurface('solidCat', {
                    atomSource: 'explicit', atoms: p1Coords, owners: p1Owners, chains: p1Chains,
                    style: 'shaded', colorMode: 'solid', solidColor: '#e11d48',
                    sigma: 0.72, iso: 0.80, spacing: 0.42, adaptSmall: false, hideCartoon: true, sync: true,
                });
                const solidMeshRef = vA.getSurface('solidCat').mesh;
                await raf();
                const solidBefore = readHalvesStats(vA);
                vA.setSurfaceCategoryState('solidCat', { visible: { 1: false } });
                await raf();
                const solidSameMesh = vA.getSurface('solidCat').mesh === solidMeshRef;
                const solidAfter = readHalvesStats(vA);
                vA.clearSurface();

                await vA.setSurface('scalarCat', {
                    atomSource: 'explicit', atoms: p1Coords, owners: p1Owners, chains: p1Chains,
                    style: 'shaded', colorMode: 'scalar', colormap: 'reds',
                    sigma: 0.72, iso: 0.80, spacing: 0.42, adaptSmall: false, hideCartoon: true, sync: true,
                });
                const scSurfPts = vA.setPointCloud('scSurfPts', { positions: [[-4, 0, 0], [4, 0, 0]], channels: { v: [0.2, 0.9] }, visible: false });
                await vA.projectPointCloudToSurface('scSurfPts', 'v', { surfaceId: 'scalarCat', colormap: 'reds', vmin: 0, vmax: 1, sync: true });
                const scalarMeshRef = vA.getSurface('scalarCat').mesh;
                vA.setSurfaceCategoryState('scalarCat', { visible: { 1: false } });
                await raf();
                const scalarSameMesh = vA.getSurface('scalarCat').mesh === scalarMeshRef;
                const scalarAfter = readHalvesStats(vA);
                vA.removePointCloud('scSurfPts');
                vA.clearSurface();

                // S2: Point cloud scalarOpacity discardBelow filters visually AND skips discarded points in pickPointCloud
                setViewZ(R_ID, 20);
                vA.setPointCloud('pcDiscard', {
                    positions: [[-3, 0, 0], [3, 0, 0]],
                    channels: { s: [0.1, 0.9] },
                    activeChannel: 's',
                    colorMode: 'scalar',
                    colormap: 'reds',
                    vmin: 0,
                    vmax: 1,
                    scalarOpacity: { min: 0.3, max: 1.0, discardBelow: 0.5 },
                    shape: 'sphere',
                    radius: 1.4,
                    opacity: 1.0,
                });
                await raf();
                const pcDiscStats = readHalvesStats(vA);
                const scrLeft = vA.worldToScreen([-3, 0, 0]);
                const scrRight = vA.worldToScreen([3, 0, 0]);
                const pickDiscLeft = vA.pickPointCloud(scrLeft.x, scrLeft.y, { cloudId: 'pcDiscard', minPickPx: 24 });
                const pickDiscRight = vA.pickPointCloud(scrRight.x, scrRight.y, { cloudId: 'pcDiscard', minPickPx: 24 });
                vA.removePointCloud('pcDiscard');

                // S3: updateShapesStyle shaded <-> wireframe toggle alters rendered pixels cleanly
                vA.setShapes('shToggle', {
                    ellipsoids: [{ center: [0, 0, 0], radii: [3.2, 1.8, 1.8], style: 'shaded', color: '#2563eb' }],
                });
                await raf();
                const shTogShaded = snapHash(vA);
                vA.updateShapesStyle('shToggle', { style: 'wireframe' });
                await raf();
                const shTogWire = snapHash(vA);

                // S4: PNG export restores _exportPxScale so hover stays functional
                const expPng = await vA.toImage({ format: 'png', dpi: 192 });
                const exportPxScaleAfter = vA._exportPxScale === undefined ? null : vA._exportPxScale;
                vA.clearShapes();
                vA.clearLabels();

                vA.setOpacity({ range: [0, vA.coords.length] }, 1);
                vA.backgroundColor = prevBg;
                vA.setCamera(cam0, { animate: false });
                await vA.setSurface({ opacity: 0.65, style: 'fresnel', colorMode: 'residue', hideCartoon: false, sync: true });
                await raf();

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

                // S6: Refactored invariants (syncResPaletteTex stable on null colors, updateSurfaceStyle extensions, label small-dot boxW, releaseSurface evicts mesh)
                await vA.setSurface('s6', { atomSource: 'explicit', atoms: [[-9, 0, 0], [9, 0, 0]], owners: [1, 2], chains: ['A', 'A'], style: 'shaded', colorMode: 'residue', sigma: 0.9, iso: 0.80, spacing: 0.55, adaptSmall: false, sync: true });
                vA.setPointCloud('s6pc', { positions: [[0, 0, 0]], visible: false });
                await raf();
                const palBuildsBefore = window.py2dmolLayerAux.getResPalBuildCount();
                vA.render('idle-pal-1');
                await raf();
                vA.render('idle-pal-2');
                await raf();
                const palBuildsAfter = window.py2dmolLayerAux.getResPalBuildCount();
                vA.updateSurfaceStyle('s6', { wireframeAlpha: 0.35, categoryVisible: { 1: false }, categoryOpacity: { 2: 0.6 } });
                const s6Mid = vA.getSurface('s6');
                vA.updateSurfaceStyle('s6', { wireframeAlpha: null });
                const s6Reset = vA.getSurface('s6');
                const lruBeforeRel = L.stats().meshLruCount;
                vA.removeSurface('s6');
                await raf();
                const lruAfterRel = L.stats().meshLruCount;
                vA.removePointCloud('s6pc');

                vA.setLabels('smallDot', [{ position: [0, 0, 0], text: 'P1', dot: true, dotRadius: 1.0 }]);
                const lblRects = [];
                const lblTexts = [];
                const spyCtx = {
                    canvas: { width: 420, height: 320 },
                    font: '', fillStyle: '', strokeStyle: '', lineWidth: 1, globalAlpha: 1, textAlign: '', textBaseline: '',
                    save() {}, restore() {}, beginPath() {}, moveTo() {}, lineTo() {}, closePath() {}, stroke() {},
                    arcTo(x1, y1, x2, y2) { lblRects.push(x1, x2); },
                    fill() {}, arc() {},
                    measureText: (s) => ({ width: String(s).length * 7 }),
                    fillText(t, x) { lblTexts.push({ t, x, w: String(t).length * 7 }); },
                };
                vA._paintLabels(spyCtx, 1);
                const pillRightMax = lblRects.length ? Math.max(...lblRects) : 0;
                const textRightMax = lblTexts.length ? Math.max(...lblTexts.map((r) => r.x + r.w)) : 9999;
                vA.clearLabels();

                // S7: 3D label overlap/anchor/bounds placement regression tests on 320x210 mini card
                const prevCamS7 = vA.getCamera();
                const captureLabelGeometry = (viewer, w, h) => {
                    const anchors = [];
                    const pills = [];
                    let curArcs = [];
                    let curPts = [];
                    let sawRect = false;
                    const capCtx = {
                        canvas: { width: w, height: h },
                        font: '', fillStyle: '', strokeStyle: '', lineWidth: 1, globalAlpha: 1, textAlign: '', textBaseline: '',
                        save() {}, restore() {},
                        beginPath() { curPts = []; curArcs = []; },
                        moveTo(x, y) { curPts.push([x, y]); },
                        lineTo(x, y) { curPts.push([x, y]); },
                        arcTo(x1, y1, x2, y2) { curPts.push([x1, y1], [x2, y2]); },
                        closePath() {
                            if (curPts.length >= 4) {
                                sawRect = true;
                                const xs = curPts.map((pt) => pt[0]);
                                const ys = curPts.map((pt) => pt[1]);
                                pills.push({
                                    x: Math.min(...xs),
                                    y: Math.min(...ys),
                                    w: Math.max(...xs) - Math.min(...xs),
                                    h: Math.max(...ys) - Math.min(...ys),
                                });
                            }
                        },
                        arc(x, y, r) { curArcs.push({ x, y, r }); },
                        fill() { if (!sawRect && curArcs.length === 1) anchors.push(curArcs[0]); },
                        stroke() {},
                        measureText: (s) => ({ width: String(s).length * 6.5 }),
                        fillText() {},
                    };
                    const prevDW = viewer.displayWidth;
                    const prevDH = viewer.displayHeight;
                    viewer.displayWidth = w;
                    viewer.displayHeight = h;
                    viewer._paintLabels(capCtx, 1);
                    viewer.displayWidth = prevDW;
                    viewer.displayHeight = prevDH;
                    let pillOverlaps = 0;
                    for (let i = 0; i < pills.length; i++) {
                        for (let j = i + 1; j < pills.length; j++) {
                            const a = pills[i], b = pills[j];
                            if (!(a.x + a.w <= b.x || b.x + b.w <= a.x || a.y + a.h <= b.y || b.y + b.h <= a.y)) {
                                pillOverlaps++;
                            }
                        }
                    }
                    let anchorHits = 0;
                    for (let i = 0; i < pills.length; i++) {
                        const b = pills[i];
                        for (let j = 0; j < anchors.length; j++) {
                            const a = anchors[j];
                            const cx = Math.max(b.x, Math.min(a.x, b.x + b.w));
                            const cy = Math.max(b.y, Math.min(a.y, b.y + b.h));
                            if (Math.hypot(a.x - cx, a.y - cy) < Math.max(1.5, a.r - 0.5)) {
                                anchorHits++;
                            }
                        }
                    }
                    let outOfBounds = 0;
                    for (let i = 0; i < pills.length; i++) {
                        const b = pills[i];
                        if (b.x < -0.5 || b.y < -0.5 || b.x + b.w > w + 0.5 || b.y + b.h > h + 0.5) {
                            outOfBounds++;
                        }
                    }
                    return { count: pills.length, anchorCount: anchors.length, pillOverlaps, anchorHits, outOfBounds, pills, anchors };
                };

                vA.setCamera({
                    v: 1,
                    rotation: [[1, 0, 0], [0, 1, 0], [0, 0, 1]],
                    center: [0, 0, 0],
                    extent: 38,
                    aspect: [1, 1],
                    zoom: 1.0,
                    ortho: 1.0,
                }, { animate: false });
                vA.setLabels('s7Cluster', {
                    fontSize: 9.5,
                    paddingX: 5,
                    paddingY: 2.2,
                    borderRadius: 5,
                    dotRadius: 2.5,
                    offset: [0, -10],
                    items: [
                        { position: [-18.75, -5.21, 2.19], text: 'P1' },
                        { position: [-32.60, 1.24, -1.95], text: 'P2' },
                        { position: [21.03, 14.59, 10.16], text: 'P3' },
                        { position: [10.03, 3.25, 14.26], text: 'P4' },
                        { position: [21.18, -14.60, 8.42], text: 'P5' },
                        { position: [21.28, -1.51, 15.39], text: 'P6' },
                        { position: [35.71, 1.21, 6.03], text: 'P7' },
                    ],
                });
                const s7Cluster = captureLabelGeometry(vA, 320, 210);

                vA.setLabels('s7Cluster', {
                    items: [{ position: [0, 0, 0], text: 'ESP +/-', subtext: 'iso=0.22', offset: [0, 14] }],
                });
                const s7PosOffset = captureLabelGeometry(vA, 480, 420);

                vA.setLabels('s7Cluster', {
                    items: [
                        { position: [0, 0, 0], text: 'P1 Dipole', subtext: '16.1 D' },
                        { position: [0.5, 0.3, 0], text: 'Catalytic ZN', subtext: '5 bonds' },
                    ],
                });
                const s7TightPair = captureLabelGeometry(vA, 320, 210);
                vA.clearLabels('s7Cluster');
                vA.setCamera(prevCamS7, { animate: false });

                // S5: clearAllObjects wipes surfaces, shapes, labels, and clip planes
                vA.setShapes('clrSh', { dashed: [{ start: [-2, 0, 0], end: [2, 0, 0], color: '#2563eb' }] });
                vA.setLabels('clrLbl', [{ position: [0, 0, 0], text: 'Clr' }]);
                vA.setClipPlane({ normal: [1, 0, 0], point: [0, 0, 0] });
                vA.clearAllObjects();
                await raf();
                const clearedSummary = {
                    surfaces: Object.keys(vA.getSurfaces()).length,
                    shapes: Object.keys(vA.getShapes()).length,
                    labels: Object.keys(vA.getLabels()).length,
                    clipOn: vA.clipPlanesOn(),
                };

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
                    z1Front,
                    z1Back,
                    z2OneFront,
                    z2OneBack,
                    z2BothFront,
                    z2BothBack,
                    z3Front,
                    z3Back,
                    z4Front,
                    z4Back,
                    z5Front,
                    z5Back,
                    p1TightStats,
                    p1RecolorSameMesh,
                    p1RecolorStats,
                    p1BlobbyStats,
                    multiSurfNames,
                    multiSnap,
                    catHideSameMesh,
                    catHideShellStats,
                    catHideStats,
                    scNormSnap,
                    scRevSnap,
                    isoWireSnap,
                    shapesSnap,
                    capCenterPx: [capPx[0], capPx[1], capPx[2], capPx[3]],
                    lblProj,
                    lblCount: lblSummary ? lblSummary.count : 0,
                    lblOpaquePx,
                    solidBefore,
                    solidSameMesh,
                    solidAfter,
                    scalarSameMesh,
                    scalarAfter,
                    pcDiscStats,
                    pickDiscLeftIdx: pickDiscLeft ? pickDiscLeft.index : -1,
                    pickDiscRightIdx: pickDiscRight ? pickDiscRight.index : -1,
                    shTogShaded,
                    shTogWire,
                    expPngW: expPng ? expPng.width : 0,
                    exportPxScaleAfter,
                    clearedSummary,
                    palBuildsBefore,
                    palBuildsAfter,
                    s6WireMid: s6Mid ? s6Mid.wireframeAlpha : null,
                    s6CatVisMid: s6Mid ? s6Mid.categoryVisible : null,
                    s6CatOpMid: s6Mid ? s6Mid.categoryOpacity : null,
                    s6WireReset: s6Reset ? s6Reset.wireframeAlpha : -1,
                    lruBeforeRel,
                    lruAfterRel,
                    pillFitsSmallDot: textRightMax <= pillRightMax + 0.5,
                    s7Cluster,
                    s7PosOffset,
                    s7TightPair,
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

    # Z1: Intra-cloud translucent Z-depth sorting
    z1f, z1b = res["z1Front"], res["z1Back"]
    assert z1f[0] > 150 and z1f[0] > z1f[2] + 80, f"Z1 front view must be RED-dominant, got {z1f}"
    assert z1b[2] > 150 and z1b[2] > z1b[0] + 80, f"Z1 180-deg view must flip to BLUE-dominant, got {z1b}"

    # Z2: Inter-cloud interleaved translucent sorting (outer SAS registered BEFORE inner grid)
    z2of, z2ob = res["z2OneFront"], res["z2OneBack"]
    assert z2of[1] > 60 and z2of[0] > 60, f"Z2 front surfel must blend over inner grid sphere, got {z2of}"
    assert z2ob[0] > 150 and z2ob[1] < 35, f"Z2 180-deg rear surfel must be occluded by front grid sphere, got {z2ob}"
    z2bf, z2bb = res["z2BothFront"], res["z2BothBack"]
    assert z2bf[1] > 60 and z2bf[0] > 60 and z2bb[1] > 60 and z2bb[0] > 60, (
        f"Z2 symmetric front/back surfels must blend green on top at both 0 and 180 deg, got {z2bf} / {z2bb}"
    )

    # Z3: Translucent surfel registered BEFORE opaque sphere
    z3f, z3b = res["z3Front"], res["z3Back"]
    assert z3f[1] > 60 and z3f[0] > 60, f"Z3 front surfel must blend over opaque sphere, got {z3f}"
    assert z3b[0] > 150 and z3b[1] < 15, f"Z3 rear surfel must be depth-culled by opaque sphere, got {z3b}"

    # Z4: Opaque surface vs translucent point cloud
    z4f, z4b = res["z4Front"], res["z4Back"]
    assert z4f[0] > z4f[1] + 60 and z4f[0] > z4f[2] + 60, f"Z4 front translucent sphere must render over opaque surface, got {z4f}"
    assert abs(z4b[0] - z4b[1]) < 25 and abs(z4b[0] - z4b[2]) < 25, f"Z4 rear translucent sphere must be occluded by opaque surface, got {z4b}"

    # Z5: depthMode='front' back-to-front sorting
    z5f, z5b = res["z5Front"], res["z5Back"]
    assert z5f[0] > 150 and z5f[0] > z5f[2] + 80, f"Z5 front view must be RED-dominant, got {z5f}"
    assert z5b[2] > 150 and z5b[2] > z5b[0] + 80, f"Z5 180-deg view must flip to BLUE-dominant, got {z5b}"

    # P1: Multi-pocket palette coloring, zero-remesh recolor & tightness vs blobbiness pixel span
    pt, pr, pb = res["p1TightStats"], res["p1RecolorStats"], res["p1BlobbyStats"]
    assert pt["lN"] > 30 and pt["rN"] > 30, f"P1 both left/right clusters must render visible pixels, got {pt}"
    assert pt["leftMean"][0] > pt["leftMean"][2] + 60, f"P1 left cluster must be red, got {pt}"
    assert pt["rightMean"][2] > pt["rightMean"][0] + 60, f"P1 right cluster must be blue, got {pt}"
    assert res["p1RecolorSameMesh"], "P1 updateSurfaceStyle({ palette }) must reuse existing mesh without remeshing"
    assert pr["leftMean"][1] > pr["leftMean"][0] + 30 and pr["leftMean"][1] > pr["leftMean"][2] + 30, f"P1 recolored left must be green, got {pr}"
    assert pr["rightMean"][0] > pr["rightMean"][2] + 60, f"P1 recolored right must be red, got {pr}"
    assert pb["total"] > pt["total"] * 1.35, f"P1 blobby surface must cover >1.35x pixel area vs tight ({pt['total']} -> {pb['total']})"

    # F1..F5 & F7 assertions
    assert set(res["multiSurfNames"]) == {"blobs", "shell"}, f"Expected 2 named surfaces, got {res['multiSurfNames']}"
    assert res["multiSnap"]["nonBg"] > 100 and res["catHideSameMesh"], "Category hide must keep same mesh instance"
    assert res["catHideShellStats"]["leftMean"][0] <= res["catHideShellStats"]["leftMean"][2] and res["catHideShellStats"]["rightMean"][2] > res["catHideShellStats"]["rightMean"][0] + 20, f"Hidden pocket 1 under shell must lose red left while keeping blue right, got {res['catHideShellStats']}"
    assert res["catHideStats"]["lN"] == 0 and res["catHideStats"]["rN"] > 30, f"Hidden pocket 1 (left red) must vanish while right stays, got {res['catHideStats']}"
    assert res["scNormSnap"]["hash"] != res["scRevSnap"]["hash"] and res["scRevSnap"]["nonBg"] > 20, "Reversed custom colormap + scalarOpacity must render distinct pixels"
    assert res["isoWireSnap"]["nonBg"] > 50, f"Isosurface wireframe must draw visible lines, got {res['isoWireSnap']}"
    assert res["shapesSnap"]["nonBg"] > 50, f"3D vectors/dashed/ellipsoids must render visible pixels, got {res['shapesSnap']}"
    cPx = res["capCenterPx"]
    assert cPx[0] > cPx[2] + 40 and cPx[0] > 90, f"Planar clip cap on red-capped slice must shade red center pixel, got {cPx}"
    assert res["lblProj"] and res["lblProj"]["visible"] and res["lblCount"] == 1 and res["lblOpaquePx"] > 10, (
        f"worldToScreen / setLabels failed: proj={res['lblProj']} count={res['lblCount']} px={res['lblOpaquePx']}"
    )

    # S1..S5 assertions
    assert res["solidSameMesh"] and res["solidBefore"]["lN"] > 30 and res["solidAfter"]["lN"] == 0 and res["solidAfter"]["rN"] > 30, (
        f"S1 solid setSurfaceCategoryState failed: {res['solidSameMesh']} before={res['solidBefore']} after={res['solidAfter']}"
    )
    assert res["scalarSameMesh"] and res["scalarAfter"]["lN"] == 0 and res["scalarAfter"]["rN"] > 30, (
        f"S1 scalar setSurfaceCategoryState failed: {res['scalarSameMesh']} after={res['scalarAfter']}"
    )
    assert res["pcDiscStats"]["lN"] == 0 and res["pcDiscStats"]["rN"] > 20, (
        f"S2 scalarOpacity discardBelow visual check failed: {res['pcDiscStats']}"
    )
    assert res["pickDiscLeftIdx"] == -1 and res["pickDiscRightIdx"] == 1, (
        f"S2 scalarOpacity discardBelow picking failed: left={res['pickDiscLeftIdx']} right={res['pickDiscRightIdx']}"
    )
    assert res["shTogShaded"]["hash"] != res["shTogWire"]["hash"] and res["shTogWire"]["nonBg"] > 20, (
        f"S3 updateShapesStyle shaded->wireframe toggle failed: shaded={res['shTogShaded']} wire={res['shTogWire']}"
    )
    assert res["expPngW"] >= 600 and res["exportPxScaleAfter"] is None, (
        f"S4 PNG export scale/restore failed: w={res['expPngW']} scale={res['exportPxScaleAfter']}"
    )
    assert res["clearedSummary"] == {"surfaces": 0, "shapes": 0, "labels": 0, "clipOn": False}, (
        f"S5 clearAllObjects failed: {res['clearedSummary']}"
    )
    assert res["palBuildsAfter"] == res["palBuildsBefore"], (
        f"S6 syncResPaletteTex rebuilt on idle frames with null colors: {res['palBuildsBefore']} -> {res['palBuildsAfter']}"
    )
    assert abs((res["s6WireMid"] or 0) - 0.35) < 1e-6 and res["s6WireReset"] is None, f"S6 wireframeAlpha update/reset failed: {res['s6WireMid']} -> {res['s6WireReset']}"
    assert res["s6CatVisMid"].get("1") is False and abs(res["s6CatOpMid"].get("2", 0) - 0.6) < 1e-6, "S6 categoryVisible/categoryOpacity failed in updateSurfaceStyle"
    assert res["lruAfterRel"] < res["lruBeforeRel"], f"S6 releaseSurface did not drop meshLruCount: {res['lruBeforeRel']} -> {res['lruAfterRel']}"
    assert res["pillFitsSmallDot"], "S6 small-dot label text overflowed pill width"

    c7 = res["s7Cluster"]
    assert c7["count"] == 7 and c7["anchorCount"] == 7, f"S7 expected 7 clustered labels/anchors, got {c7}"
    assert c7["pillOverlaps"] == 0, f"S7 clustered mini-card pills overlapped: {c7}"
    assert c7["anchorHits"] == 0, f"S7 clustered mini-card pill covered an anchor dot: {c7}"
    assert c7["outOfBounds"] == 0, f"S7 clustered mini-card pill clipped out of bounds: {c7}"

    po = res["s7PosOffset"]
    assert po["count"] == 1 and po["anchorCount"] == 1, f"S7 positive offset expected 1 label/anchor, got {po}"
    assert po["pills"][0]["y"] >= po["anchors"][0]["y"] + 10, f"S7 offset [0,14] pill covered anchor: {po}"

    tp = res["s7TightPair"]
    assert tp["count"] == 2 and tp["anchorCount"] == 2, f"S7 tight pair expected 2 labels/anchors, got {tp}"
    assert tp["pillOverlaps"] == 0 and tp["anchorHits"] == 0, f"S7 tight pair overlap/anchor hit: {tp}"

    print("PASS WebGL2 idle zero-burden, H1/H2/H3/H4, Z1-Z5, P1, S1-S7 & new multi-surface/isosurface/shapes/cap/labels")
    print("layers_browser: ok")


if __name__ == "__main__":
    main()
