// Camera state, SO(3) SLERP/Rodrigues, orient null-endpoint flight & pocket framing tests.
//
//   node tests/camera_state.js
'use strict';

const assert = require('assert');
const fs = require('fs');
const vm = require('vm');
const L = require('./lift.js');

const rafQueue = [];
let nextRafId = 1;
let nowMs = 100;
const storageMap = new Map();

const sandbox = {
    console,
    Math, Number, Array, Object, Set, Map, JSON, Float32Array, Int32Array, Uint16Array, Uint8Array, ArrayBuffer,
    Error, TypeError, Event: function Event() {},
    setTimeout, clearTimeout,
    requestAnimationFrame(fn) {
        const id = ++nextRafId;
        fn.__rafId = id;
        rafQueue.push(fn);
        return id;
    },
    cancelAnimationFrame(id) {
        const idx = rafQueue.findIndex((fn) => fn && fn.__rafId === id);
        if (idx >= 0) rafQueue.splice(idx, 1);
    },
    performance: { now: () => nowMs },
    localStorage: {
        getItem: (k) => (storageMap.has(k) ? storageMap.get(k) : null),
        setItem: (k, v) => storageMap.set(k, String(v)),
        removeItem: (k) => storageMap.delete(k),
    },
    window: null,
    document: {
        createElement: () => ({ getContext: () => null, style: {}, appendChild() {}, setAttribute() {} }),
        addEventListener() {}, removeEventListener() {}, dispatchEvent() {},
        querySelector: () => null, getElementById: () => null, body: { appendChild() {} },
    },
    SELECTOR_KEYS: ['object', 'chain', 'residues', 'range', 'type'],
    positionsFor: () => [],
};
sandbox.window = sandbox;
sandbox.globalThis = sandbox;
vm.createContext(sandbox);

// Evaluate math.js + lifted halfSpanOf/setViewSpan/focalLengthFor + orient.js + camera.js + embed helpers
vm.runInContext(fs.readFileSync('src/io/math.js', 'utf8'), sandbox);
vm.runInContext([
    L.constLine('PERSPECTIVE_MIN_MULT'),
    L.constLine('PERSPECTIVE_MAX_MULT'),
    L.constLine('PERSPECTIVE_STD_DEV_MULT'),
    L.constLine('PERSPECTIVE_DEFAULT_SIZE'),
    L.topFunction('focalLengthFor'),
    L.topFunction('halfSpanOf'),
    L.topFunction('setViewSpan'),
].join('\n'), sandbox);
vm.runInContext(fs.readFileSync('src/parts/colormaps.js', 'utf8'), sandbox);
vm.runInContext(fs.readFileSync('src/parts/pointcloud.js', 'utf8'), sandbox);
vm.runInContext(fs.readFileSync('src/parts/clip.js', 'utf8'), sandbox);
vm.runInContext(fs.readFileSync('src/parts/orient.js', 'utf8'), sandbox);
vm.runInContext(fs.readFileSync('src/parts/camera.js', 'utf8'), sandbox);
vm.runInContext(fs.readFileSync('src/parts/labels.js', 'utf8'), sandbox);
vm.runInContext(fs.readFileSync('src/parts/embed.js', 'utf8'), sandbox);

function makeMockRenderer() {
    const camPart = sandbox.window.py2dmolMolParts.find((p) => p.name === 'camera');
    const pcPart = sandbox.window.py2dmolMolParts.find((p) => p.name === 'pointcloud');
    const clipPart = sandbox.window.py2dmolMolParts.find((p) => p.name === 'clip');
    const labelsPart = sandbox.window.py2dmolMolParts.find((p) => p.name === 'labels');
    const r = {
        viewerState: {
            rotation: [[1, 0, 0], [0, 1, 0], [0, 0, 1]],
            zoom: 1.0,
            ortho: 0.5,
            focalLength: 200.0,
            center: null,
            extent: null,
            extentAspect: null,
            currentFrame: 0,
        },
        clipNear: null, clipFar: null, clipFade: 0.1, clipAuto: null,
        orthoSlider: { value: '0.5' },
        currentObjectName: 'prot',
        currentFrame: 0,
        canvas: (() => {
            const listeners = new Map();
            return {
                width: 400, height: 300, style: { width: '400px', height: '300px' },
                addEventListener(t, fn) {
                    if (!listeners.has(t)) listeners.set(t, new Set());
                    listeners.get(t).add(fn);
                },
                removeEventListener(t, fn) {
                    const s = listeners.get(t);
                    if (s) s.delete(fn);
                },
                dispatchEvent(ev) {
                    const t = typeof ev === 'string' ? ev : (ev && ev.type);
                    const s = listeners.get(t);
                    if (s) for (const fn of Array.from(s)) fn(ev);
                },
            };
        })(),
        displayWidth: 400, displayHeight: 300,
        motionCalls: [],
        noteMotion(ms) {
            this.motionCalls.push(ms);
            this._motionCoarseUntil = nowMs + ms;
        },
        coords: [[0, 0, 0], [10, 0, 0], [0, 10, 0], [-10, -10, 0]],
        objectsData: {
            prot: {
                maxExtent: 25.0,
                stdDev: 14.0,
                center: [0, 0, 0],
                totalPositions: 4,
                globalCenterSum: { x: 0, y: 0, z: 0 },
                viewerState: {},
                frames: [{ coords: [[0, 0, 0], [10, 0, 0], [0, 10, 0], [-10, -10, 0]] }],
            },
        },
        renders: [],
        _batchDepth: 0,
        _batchPendingReason: null,
        extSyncCalls: 0,
        _onExternalCameraSync() { this.extSyncCalls++; },
        _syncClipButtonCalled: 0,
        _syncClipButton() { this._syncClipButtonCalled++; },
        drawnStats() { return this.objectsData.prot; },
        _computeViewCentre(obj) { return (obj && obj.center) ? { x: obj.center[0], y: obj.center[1], z: obj.center[2] } : { x: 0, y: 0, z: 0 }; },
        _viewHalfSpan(obj) {
            const e = this.viewerState.extent || (obj ? obj.maxExtent : 30);
            return sandbox.halfSpanOf(e, this.viewerState.extentAspect, this.viewerState.zoom);
        },
        clipSlabOn() { return typeof this.clipNear === 'number' && typeof this.clipFar === 'number'; },
        batch(fn) {
            this._batchDepth++;
            try { return fn(this); }
            finally {
                this._batchDepth--;
                if (this._batchDepth === 0 && this._batchPendingReason != null) {
                    const p = this._batchPendingReason;
                    this._batchPendingReason = null;
                    this.render(p);
                }
            }
        },
        render(reason) {
            if (this._batchDepth > 0) { this._batchPendingReason = reason; return; }
            this.renders.push({
                reason,
                center: this.viewerState.center ? Object.assign({}, this.viewerState.center) : null,
                extent: this.viewerState.extent,
                ortho: this.viewerState.ortho,
                zoom: this.viewerState.zoom,
            });
            if (typeof this._onCameraRendered === 'function') this._onCameraRendered(reason);
        },
    };
    Object.defineProperties(r, Object.getOwnPropertyDescriptors(pcPart.proto));
    Object.defineProperties(r, Object.getOwnPropertyDescriptors(clipPart.proto));
    Object.defineProperties(r, Object.getOwnPropertyDescriptors(camPart.proto));
    Object.defineProperties(r, Object.getOwnPropertyDescriptors(labelsPart.proto));
    return r;
}

// 1. 180-degree antipodal lerpRotationMatrix (zero NaN, det === +1 at every t)
{
    const I = [[1, 0, 0], [0, 1, 0], [0, 0, 1]];
    const R180 = [[1, 0, 0], [0, -1, 0], [0, 0, -1]];
    for (const t of [0, 0.25, 0.5, 0.75, 1.0]) {
        const M = sandbox.lerpRotationMatrix(I, R180, t);
        for (let i = 0; i < 3; i++) for (let j = 0; j < 3; j++) assert(Number.isFinite(M[i][j]), 'NaN at t=' + t);
        const d = sandbox.mat3Det(M);
        assert(Math.abs(d - 1) < 1e-6, 'det != +1 at t=' + t + ': ' + d);
    }
    const mid = sandbox.lerpRotationMatrix(I, R180, 0.5);
    assert(Math.abs(sandbox.rotationAngleBetweenMatrices(I, mid) - Math.PI / 2) < 1e-6);
    console.log('PASS 180-deg antipodal SLERP/Rodrigues');
}

// 2. Camera validation: det=-1 rejection, unclamped positive zoom, ortho <-> focalLength, clip
{
    const r = makeMockRenderer();
    const okSet = r.setCamera({
        v: 1,
        rotation: [[0, -1, 0], [1, 0, 0], [0, 0, 1]],
        center: [3, -2, 5],
        extent: 18.5,
        aspect: [0.8, 1.0],
        zoom: 12.0,
        ortho: 0.25,
        clip: [10, -10, 0.2],
    }, { animate: false });
    assert.strictEqual(okSet, true);
    const snap = r.getCamera();
    assert.strictEqual(snap.zoom, 12.0, 'zoom must not be clamped to 5.0');
    assert.strictEqual(snap.ortho, 0.25);
    assert.strictEqual(r.orthoSlider.value, '0.25');
    assert(Math.abs(snap.focalLength - sandbox.focalLengthFor(r.drawnStats(), 0.25)) < 1e-9);
    assert.strictEqual(JSON.stringify(snap.clip), JSON.stringify([10, -10, 0.2]));
    assert.strictEqual(JSON.stringify(snap.center), JSON.stringify([3, -2, 5]));
    assert(r.renders.length === 1, 'setCamera must emit exactly 1 batched render');

    // Improper reflection det = -1 must be rejected and preserve/recover lastGoodCamera
    const badMirror = r.setCamera({
        v: 1,
        rotation: [[1, 0, 0], [0, 1, 0], [0, 0, -1]],
        zoom: 2.0,
    });
    assert.strictEqual(badMirror, false, 'reflection matrix must be rejected');
    assert.strictEqual(r.getCamera().zoom, 12.0, 'lastGoodCamera must remain intact after invalid import');
    assert.strictEqual(r.validCamera({ v: 1, rotation: [[NaN, 0, 0], [0, 1, 0], [0, 0, 1]], zoom: 1 }), false);
    assert.strictEqual(r.importCameraJSON('{bad json'), false);

    // JSON round-trip with very small positive zoom
    r.setCamera({ v: 1, rotation: [[1, 0, 0], [0, 1, 0], [0, 0, 1]], zoom: 0.04, ortho: 0.8, clip: null });
    const json = r.exportCameraJSON(true);
    r.setCamera({ v: 1, rotation: [[1, 0, 0], [0, 1, 0], [0, 0, 1]], zoom: 1.0, ortho: 1.0 });
    assert.strictEqual(r.importCameraJSON(json), true);
    assert.strictEqual(r.getCamera().zoom, 0.04);
    assert.strictEqual(r.getCamera().clip, null);
    console.log('PASS camera schema validation, reflection guard, unclamped zoom, JSON round-trip');
}

// 3. Flight interpolation with null endpoints & durationMs: 0
{
    const r = makeMockRenderer();
    r.viewerState.center = { x: 10, y: 0, z: 0 };
    r.viewerState.extent = 12;
    r.viewerState.zoom = 2.0;

    // durationMs <= 0 -> immediate finish, no NaN
    r.setCamera({ v: 1, rotation: [[0, 0, 1], [0, 1, 0], [-1, 0, 0]], center: null, extent: null, zoom: 1.0 },
        { animate: true, durationMs: 0 });
    assert.strictEqual(r.isOrientAnimating, false);
    assert.strictEqual(r.viewerState.center, null);
    assert.strictEqual(r.viewerState.extent, null);
    assert(Number.isFinite(r.viewerState.rotation[0][0]));

    // Animated flight back to center:null must stay concrete during 0 < t < 1 and only become null at t = 1
    r.setCamera({ v: 1, rotation: [[1, 0, 0], [0, 1, 0], [0, 0, 1]], center: [10, 0, 0], extent: 10, zoom: 1.0 },
        { animate: false });
    rafQueue.length = 0;
    nowMs = 1000;
    r.setCamera({ v: 1, rotation: [[0, -1, 0], [1, 0, 0], [0, 0, 1]], center: null, extent: null, zoom: 1.0 },
        { animate: true, durationMs: 400 });
    assert.strictEqual(r.isOrientAnimating, true);
    assert(r.extSyncCalls > 0);
    nowMs = 1200; // halfway (t = 0.5)
    assert(rafQueue.length > 0);
    rafQueue.shift()();
    assert(r.viewerState.center !== null && r.viewerState.center.x > 0 && r.viewerState.center.x < 10,
        'mid-flight center must smoothly interpolate instead of snapping to null');
    assert(r.viewerState.extent !== null && r.viewerState.extent > 10 && r.viewerState.extent < 25,
        'mid-flight extent must smoothly interpolate before restoring null');
    nowMs = 1500; // complete (t = 1.0)
    rafQueue.shift()();
    assert.strictEqual(r.isOrientAnimating, false);
    assert.strictEqual(r.viewerState.center, null, 'final center restores null upon arrival');
    assert.strictEqual(r.viewerState.extent, null, 'final extent restores null upon arrival');
    console.log('PASS animated null center/extent interpolation & durationMs=0');
}

// 4. orientToPoints & orientToPocket outward mouth orientation (real pointcloud.js + empty frames!)
{
    const r = makeMockRenderer();
    r.objectsData = {}; // no object frames needed for orientToPoints!
    const pocketPts = [[20, 0, 0], [22, 3, 0], [22, -3, 0], [21, 0, 4], [21, 0, -4]];
    const pocketNorms = [[1, 0, 0], [1, 0, 0], [1, 0, 0], [1, 0, 0], [1, 0, 0]];
    r.setPointCloud('p2rank', {
        positions: pocketPts,
        normals: pocketNorms,
        categories: { pocket: { ids: [1, 1, 1, 1, 1] } },
        activeCategory: 'pocket',
    });
    const orientOk = r.orientToPocket('p2rank', 1, { animate: false });
    assert.strictEqual(orientOk, r, 'orientToPocket works with real pointcloud.js rec without stub');
    const R = r.viewerState.rotation;
    // R[2] should align along +X outward normal [1, 0, 0]
    assert(R[2][0] > 0.99 && Math.abs(sandbox.mat3Det(R) - 1) < 1e-6, 'orientToPocket faces outward normal +X');
    assert.strictEqual(r.viewerState._wholeSceneSpan, false);
    assert(Math.abs(r.viewerState.center.x - 21.2) < 1e-6);
    console.log('PASS orientToPoints & orientToPocket outward mouth + empty-frames');
}

// 5. superposeFrame & transformFrame preserve sidechains (frameOf === -1) & heavyAtoms and clear coordsFlat
{
    const mCoords = [[0, 0, 0], [4, 0, 0], [4, 3, 0], [0, 3, 0]];
    const rCoords = [[10, 20, 0], [10, 24, 0], [7, 24, 0], [7, 20, 0]]; // +90 deg about Z + translate(10,20,0)
    const mobileFrame = {
        coords: mCoords,
        coordsFlat: new Float32Array([0, 0, 0, 4, 0, 0, 4, 3, 0, 0, 3, 0]),
        sidechains: {
            pos: new Int32Array([0]),
            frameOf: new Int32Array([-1]),
            coef: new Float32Array([1, 0, 0]),
            onBackbone: new Uint8Array([0]),
        },
        heavyAtoms: {
            coords: new Float32Array([0, 0, 0, 4, 3, 0]),
            owners: new Int32Array([0, 2]),
            chains: new Uint16Array([0, 0]),
        },
    };
    const out = sandbox.window.py2Dmol.superposeFrame(mobileFrame, { coords: rCoords });
    assert.strictEqual(out.coordsFlat, null, 'H5: superposeFrame invalidates stale coordsFlat');
    assert(out.sidechains && out.sidechains.coef instanceof Float32Array);
    // [1, 0, 0] rotated +90 deg around Z -> [0, 1, 0]
    assert(Math.abs(out.sidechains.coef[0]) < 1e-5 && Math.abs(out.sidechains.coef[1] - 1) < 1e-5);
    assert(out.heavyAtoms && Math.abs(out.heavyAtoms.coords[0] - 10) < 1e-5 && Math.abs(out.heavyAtoms.coords[1] - 20) < 1e-5);
    assert(Math.abs(out.heavyAtoms.coords[3] - 7) < 1e-5 && Math.abs(out.heavyAtoms.coords[4] - 24) < 1e-5);
    console.log('PASS superposeFrame preserves & transforms sidechains + heavyAtoms');
}

// 6. resetAll() clears clipNear/clipFar & layers (lifted check on real mol.js)
{
    const resetBody = L.method('resetAll');
    assert(/this\.clipNear\s*=\s*null/.test(resetBody), 'resetAll clears clipNear');
    assert(/this\.clipFar\s*=\s*null/.test(resetBody), 'resetAll clears clipFar');
    assert(/py2dmolLayers/.test(resetBody), 'resetAll releases auxiliary layers');
    console.log('PASS resetAll clip & layer cleanup');
}

// 7. onCameraChange sync suppression, M6 hardening & L6 structure ID checks
(async () => {
    const r = makeMockRenderer();
    let calls = 0;
    const unsub = r.onCameraChange(() => { calls++; }, { debounceMs: 0 });
    r.setCamera({ v: 1, rotation: [[1, 0, 0], [0, 1, 0], [0, 0, 1]], zoom: 2.0 }, { animate: false, silent: true });
    assert.strictEqual(calls, 0, 'silent setCamera suppresses onCameraChange');
    r.setCamera({ v: 1, rotation: [[1, 0, 0], [0, 1, 0], [0, 0, 1]], zoom: 2.5 }, { animate: false });
    assert.strictEqual(calls, 1, 'non-silent setCamera emits onCameraChange');
    r.batch(() => {
        r.setCamera({ v: 1, rotation: [[1, 0, 0], [0, 1, 0], [0, 0, 1]], zoom: 3.0 }, { animate: false, silent: true });
    });
    assert.strictEqual(calls, 1, 'M6: silent setCamera inside batch preserves suppression');
    unsub();

    // M6 bounds, partial patch & ortho fallback
    assert.strictEqual(r.validCamera({ v: 1, rotation: [[1, 0, 0], [0, 1, 0], [0, 0, 1]], zoom: 1e8 }), false);
    assert.strictEqual(r.validCamera({ v: 1, rotation: [[1, 0, 0], [0, 1, 0], [0, 0, 1]], zoom: 1, extent: 0 }), false);
    assert.strictEqual(r.validCamera({ v: 1, rotation: [[1, 0, 0], [0, 1, 0], [0, 0, 1]], zoom: 1, focalLength: 0 }), false);
    assert.strictEqual(r.validCamera({ v: 1, rotation: [[1, 0, 0], [0, 1, 0], [0, 0, 1]], zoom: 1, ortho: -0.2 }), false);

    r.setCamera({ v: 1, rotation: [[1, 0, 0], [0, 1, 0], [0, 0, 1]], zoom: 2.0, ortho: 0.3, clip: [8, -8, 0.25] }, { animate: false });
    r.setCamera({ rotation: [[0, -1, 0], [1, 0, 0], [0, 0, 1]], zoom: 4.0 }, { animate: false });
    const afterPartial = r.getCamera();
    assert.strictEqual(afterPartial.ortho, 0.3, 'M6: partial setCamera preserves ortho');
    assert.strictEqual(JSON.stringify(afterPartial.clip), '[8,-8,0.25]', 'M6: partial setCamera preserves clip');

    r.orthoSlider = null;
    r.viewerState.ortho = NaN;
    assert.strictEqual(r.getCamera().ortho, 0.5, 'M6: getCamera ortho fallback is 0.5');

    // Invalid setCamera must return false WITHOUT rolling back valid current state to older _lastGoodCamera
    r.viewerState.ortho = 0.7;
    assert.strictEqual(r.setCamera({ v: 1, rotation: [[1, 0, 0], [0, 1, 0], [0, 0, 1]], zoom: -5 }), false);
    assert.strictEqual(r.viewerState.zoom, 4.0, 'M6: failed setCamera preserves live state without reverting');

    // L6 structure ID rejection and RCSB 4-char / extended PDB_ routing
    await assert.rejects(() => sandbox.window.py2Dmol.fetch('../etc/passwd'), /invalid structure id/);
    await assert.rejects(() => sandbox.window.py2Dmol.fetch('1UBQ?x=1'), /invalid structure id/);
    await assert.rejects(() => sandbox.window.py2Dmol.fetchBinary('ab'), /invalid structure id/);
    {
        const seenUrls = [];
        const prevFetch = sandbox.fetch;
        sandbox.fetch = async (url) => {
            seenUrls.push(url);
            return {
                ok: true,
                status: 200,
                statusText: 'OK',
                async text() { return 'data_TEST\n'; },
                async arrayBuffer() { return new Uint8Array([1, 2, 3]).buffer; },
            };
        };
        try {
            const cifTxt = await sandbox.window.py2Dmol.fetch('pdb_00001ubq');
            const bcifBuf = await sandbox.window.py2Dmol.fetchBinary('PDB_00001UBQ');
            assert.strictEqual(cifTxt, 'data_TEST\n');
            assert.strictEqual(bcifBuf.length, 3);
            assert.strictEqual(seenUrls[0], 'https://files.rcsb.org/download/PDB_00001UBQ.cif', 'L6: extended PDB_ id routes to files.rcsb.org');
            assert.strictEqual(seenUrls[1], 'https://models.rcsb.org/PDB_00001UBQ.bcif', 'L6: extended PDB_ id binary routes to models.rcsb.org');
        } finally {
            sandbox.fetch = prevFetch;
        }
    }

    // M6: whole-scene getCamera/exportCameraJSON omits focalLength unless includeFocalLength is requested,
    // cross-structure whole-scene import recomputes focalLength, ortho change recomputes copied focalLength,
    // validCamera enforces focalLength >= 1.0, and _cameraKey detects focalLength edits
    {
        const rM6 = makeMockRenderer();
        rM6.viewerState.ortho = 0.0;
        rM6.viewerState.center = null;
        rM6.viewerState.extent = null;
        rM6.viewerState.focalLength = sandbox.focalLengthFor(14.0, 25.0, 0.0);

        const defaultWholeCam = rM6.getCamera();
        assert.strictEqual('focalLength' in defaultWholeCam, false, 'M6: default getCamera omits focalLength on whole-scene views');
        const defaultWholeJson = JSON.parse(rM6.exportCameraJSON(false));
        assert.strictEqual('focalLength' in defaultWholeJson, false, 'M6: default exportCameraJSON omits focalLength on whole-scene views');

        const optInWholeJson = JSON.parse(rM6.exportCameraJSON(false, { includeFocalLength: true }));
        assert(Number.isFinite(optInWholeJson.focalLength) && optInWholeJson.focalLength > 1.0, 'M6: includeFocalLength preserves focalLength');

        // Import whole-scene camera (without focalLength) into a larger protein -> recomputed focalLength differs from small-protein 129
        const rBig = makeMockRenderer();
        rBig.objectsData.prot.maxExtent = 120.0;
        rBig.objectsData.prot.stdDev = 70.0;
        assert.strictEqual(rBig.importCameraJSON(rM6.exportCameraJSON(), { animate: false }), true);
        assert(rBig.viewerState.focalLength > 150, `M6: cross-structure whole-scene import recomputes focalLength (got ${rBig.viewerState.focalLength})`);

        // Passing full getCamera() spread with altered ortho must recompute focalLength instead of keeping stale whole-scene fl
        rBig.viewerState.center = null;
        rBig.viewerState.extent = null;
        rBig.viewerState.ortho = 0.0;
        rBig.viewerState.focalLength = sandbox.focalLengthFor(70.0, 120.0, 0.0);
        const snapWithFl = rBig.getCamera({ includeFocalLength: true });
        const flBeforeOrtho = rBig.viewerState.focalLength;
        assert.strictEqual(rBig.setCamera(Object.assign({}, snapWithFl, { ortho: 0.4 }), { animate: false }), true);
        assert(rBig.viewerState.focalLength > flBeforeOrtho, 'M6: whole-scene ortho change recomputes focalLength even when spread from getCamera');

        // validCamera tightens lower bound to >= 1.0
        assert.strictEqual(rBig.validCamera({ v: 1, rotation: [[1, 0, 0], [0, 1, 0], [0, 0, 1]], zoom: 1, focalLength: 0.5 }), false);
        assert.strictEqual(rBig.validCamera({ v: 1, rotation: [[1, 0, 0], [0, 1, 0], [0, 0, 1]], zoom: 1, focalLength: 1.0 }), true);

        // Focused view (center !== null) preserves focalLength in default export and _cameraKey detects focalLength changes
        let camChanges = 0;
        const rFocus = makeMockRenderer();
        const unsubFocus = rFocus.onCameraChange(() => { camChanges++; }, { debounceMs: 0 });
        rFocus.setCamera({ v: 1, rotation: [[1, 0, 0], [0, 1, 0], [0, 0, 1]], center: [1, 2, 3], extent: 12, zoom: 2.0, ortho: 0.2, focalLength: 85 }, { animate: false });
        assert.strictEqual(camChanges, 1);
        assert.strictEqual(rFocus.getCamera().focalLength, 85, 'M6: focused view exposes focalLength');
        rFocus.setCamera({ v: 1, rotation: [[1, 0, 0], [0, 1, 0], [0, 0, 1]], center: [1, 2, 3], extent: 12, zoom: 2.0, ortho: 0.2, focalLength: 140 }, { animate: false });
        assert.strictEqual(camChanges, 2, 'M6: _cameraKey fires onCameraChange when focalLength changes');
        unsubFocus();
    }

    // Opt-in storage persistence (does not touch storage until enabled)
    assert.strictEqual(storageMap.size, 0);
    const r2 = makeMockRenderer();
    const unsubP = r2.enableCameraPersistence('test-cam-key');
    r2.setCamera({ v: 1, rotation: [[1, 0, 0], [0, 1, 0], [0, 0, 1]], zoom: 3.5 }, { animate: false });
    await new Promise((res) => setTimeout(res, 350));
    assert(storageMap.has('test-cam-key'));
    const r3 = makeMockRenderer();
    assert.strictEqual(r3.restoreStoredCamera('test-cam-key'), true);
    assert.strictEqual(r3.getCamera().zoom, 3.5);
    unsubP();

    // worldToScreen & setLabels 3D anchor projection tests (Item 2)
    {
        const rW = makeMockRenderer();
        rW.setCamera({ v: 1, rotation: [[1, 0, 0], [0, 1, 0], [0, 0, 1]], center: [0, 0, 0], extent: 20, ortho: 1.0, zoom: 1.0 }, { animate: false });
        const pCtr = rW.worldToScreen([0, 0, 0]);
        assert(Math.abs(pCtr.x - 200) < 1e-6 && Math.abs(pCtr.y - 150) < 1e-6 && pCtr.visible, 'worldToScreen maps center to canvas center');
        const pRight = rW.worldToScreen([5, 0, 0]);
        assert(pRight.x > 200 && Math.abs(pRight.y - 150) < 1e-6, 'worldToScreen +X goes right on identity view');
        // 90 deg Z rotation: R*p = [-y, x, z] => [5, 0, 0] -> view [0, 5, 0] (screen UP => smaller y)
        rW.setCamera({ v: 1, rotation: [[0, -1, 0], [1, 0, 0], [0, 0, 1]], center: [0, 0, 0], extent: 20, ortho: 1.0, zoom: 1.0 }, { animate: false });
        const pRot = rW.worldToScreen([5, 0, 0]);
        assert(Math.abs(pRot.x - 200) < 1e-6 && pRot.y < 150, 'worldToScreen respects rotation matrix');

        // Perspective behind camera check & model-space clip plane check
        rW.setCamera({ v: 1, rotation: [[1, 0, 0], [0, 1, 0], [0, 0, 1]], center: [0, 0, 0], extent: 20, ortho: 0.0, focalLength: 50, zoom: 1.0 }, { animate: false });
        const pBehind = rW.worldToScreen([0, 0, 60]);
        assert.strictEqual(pBehind.behindCamera, true);
        assert.strictEqual(pBehind.visible, false);

        rW.setClipPlane({ normal: [1, 0, 0], point: [2, 0, 0] });
        const pCut = rW.worldToScreen([1, 0, 0]);
        const pUnclip = rW.worldToScreen([1, 0, 0], { respectClip: false });
        assert.strictEqual(pCut.clipped, true);
        assert.strictEqual(pCut.visible, false);
        assert.strictEqual(pUnclip.clipped, false);
        rW.clearClipPlanes();

        const lbl = rW.setLabels('sites', [{ position: [5, 0, 0], text: 'P1', subtext: '0.92', color: '#dc2626' }]);
        assert(lbl && lbl.count === 1 && lbl.items[0].screen && lbl.items[0].screen.visible);
        rW.clearLabels();
        assert.strictEqual(Object.keys(rW.getLabels()).length, 0);
    }

    // Colormap case-insensitivity/reverse, parseRgba255 NaN guard, clip validation, persistence dedupe & label export DPR/SVG safety
    {
        const cm = sandbox.window.py2dmolColormaps;
        const rLower = cm.resolveColormap('rdbu', false);
        const rMixed = cm.resolveColormap('RdBu', false);
        assert.strictEqual(rMixed.name, rLower.name, 'resolveColormap case-insensitive base lookup');
        assert.strictEqual(cm.resolveColormap('RdBu_r', false).reversed, true, 'resolveColormap handles _r suffix case-insensitively');
        const gFwd = cm.getColormap('rdbu');
        const gRev = cm.getColormap('rdbu_r');
        assert.strictEqual(gRev.reversed, true, 'getColormap reports reversed metadata while reversing LUT bytes');
        assert(Math.abs(gRev.lut[0] - gFwd.lut[255 * 4]) <= 1 && Math.abs(gRev.lut[2] - gFwd.lut[255 * 4 + 2]) <= 1,
            'getColormap(_r) produces physically reversed LUT endpoints');

        const safeRgba = cm.parseRgba255({ r: NaN, g: 128, b: Infinity, a: NaN });
        for (let i = 0; i < 4; i++) assert(Number.isInteger(safeRgba[i]) && safeRgba[i] >= 0 && safeRgba[i] <= 255, 'parseRgba255 NaN/Inf safe');

        const mergedSo = cm.normScalarOpacity({ min: 0.25, discardBelow: 0.4 }, { min: 0.1, max: 0.9, vmin: 0, vmax: 2, reverse: true });
        assert.strictEqual(mergedSo.min, 0.25);
        assert.strictEqual(mergedSo.max, 0.9);
        assert.strictEqual(mergedSo.reverse, true);
        assert.strictEqual(mergedSo.discardBelow, 0.4);

        // Invalid clip normal rejected without wiping active planes; d + invert flips signed half-space
        const rClip = makeMockRenderer();
        const planes1 = rClip.setClipPlane({ normal: [1, 0, 0], d: -2, invert: true });
        assert(Array.isArray(planes1) && planes1.length === 1 && planes1[0].d === 2);
        assert.strictEqual(rClip.clipPlanesAccept(1.5, 0, 0), true, 'd + invert keeps negative side');
        assert.strictEqual(rClip.clipPlanesAccept(2.5, 0, 0), false, 'd + invert clips positive side');
        assert.strictEqual(rClip._normalizeClipPlaneSpec({ normal: 'not-valid-axis', point: [0, 0, 0] }), null, 'invalid normal returns null spec');
        const afterBad = rClip.setClipPlane({ normal: 'not-valid-axis', point: [0, 0, 0] });
        assert.strictEqual(afterBad.length, 1);
        assert.strictEqual(afterBad[0].d, 2, 'rejected invalid plane leaves active clip plane intact');
        assert.strictEqual(rClip.clipPlanesOn(), true);
        rClip.clearClipPlanes();

        // Duplicate enableCameraPersistence dedupes storage listener
        let setCount = 0;
        const origSetItem = sandbox.localStorage.setItem;
        sandbox.localStorage.setItem = (k, v) => { if (k === 'dup-key') setCount++; origSetItem(k, v); };
        const rDup = makeMockRenderer();
        const u1 = rDup.enableCameraPersistence('dup-key');
        const u2 = rDup.enableCameraPersistence('dup-key');
        rDup.setCamera({ v: 1, rotation: [[1, 0, 0], [0, 1, 0], [0, 0, 1]], zoom: 2.25 }, { animate: false });
        await new Promise((res) => setTimeout(res, 350));
        assert.strictEqual(setCount, 1, `duplicate enableCameraPersistence writes once (got ${setCount})`);
        u1();
        u2();
        sandbox.localStorage.setItem = origSetItem;

        // High-DPI _paintLabels projects into export ctx.canvas dimensions without double-scaling, and SVG ctx is safe no-op
        const rLbl = makeMockRenderer();
        rLbl.setCamera({ v: 1, rotation: [[1, 0, 0], [0, 1, 0], [0, 0, 1]], center: [0, 0, 0], extent: 20, ortho: 1.0, zoom: 1.0 }, { animate: false });
        rLbl.setLabels('hi', [{ position: [5, 0, 0], text: 'P1', dot: false, offset: [0, 0] }]);
        const textDraws = [];
        const ctxHi = {
            canvas: { width: 800, height: 600 },
            font: '', fillStyle: '', strokeStyle: '', lineWidth: 1, globalAlpha: 1, textAlign: '', textBaseline: '',
            save() {}, restore() {}, beginPath() {}, moveTo() {}, lineTo() {}, arcTo() {}, closePath() {}, stroke() {},
            roundRect() {}, rect() {}, fill() {}, arc() {},
            measureText: (s) => ({ width: String(s).length * 8 }),
            fillText(t, x, y) { textDraws.push({ t, x, y }); },
        };
        rLbl._exportPxScale = 2;
        rLbl._paintLabels(ctxHi, 2);
        delete rLbl._exportPxScale;
        const expectedAx = rLbl.worldToScreen([5, 0, 0], { width: 800, height: 600 }).x;
        assert.strictEqual(textDraws.length, 1);
        assert(Math.abs(textDraws[0].x - expectedAx) < 40 && textDraws[0].x < 800,
            `high-DPI label projects into export canvas coords near ${expectedAx.toFixed(1)} (got ${textDraws[0].x})`);
        rLbl._paintLabels({ getSerializedSvg: () => '<svg/>' }, 1);
        rLbl.clearLabels();

        // validCamera fallback rejects reflections & NaNs when orthonormalizeSO3 is absent
        const origOrtho = sandbox.orthonormalizeSO3;
        sandbox.orthonormalizeSO3 = undefined;
        try {
            assert.strictEqual(rLbl.validCamera({ v: 1, rotation: [[-1, 0, 0], [0, 1, 0], [0, 0, 1]] }), false, 'fallback rejects reflection det=-1');
            assert.strictEqual(rLbl.validCamera({ v: 1, rotation: [[1, 0, NaN], [0, 1, 0], [0, 0, 1]] }), false, 'fallback rejects NaN rotation');
            assert.strictEqual(rLbl.validCamera({ v: 1, rotation: [[1, 0, 0], [0, 1, 0], [0, 0, 1]] }), true, 'fallback accepts valid identity rotation');
        } finally {
            sandbox.orthonormalizeSO3 = origOrtho;
        }

        // _packColorsRGBA full-array scan (>48 elements) & pickPointCloud pickRadiusScale / clipAccepts
        const nColPts = 20;
        const pos60 = new Float32Array(nColPts * 3);
        const cols60 = new Float32Array(nColPts * 3);
        for (let i = 0; i < 19; i++) {
            pos60[i * 3] = 20 + i;
            cols60[i * 3] = 1; cols60[i * 3 + 1] = 0; cols60[i * 3 + 2] = 0;
        }
        pos60[19 * 3] = 0;
        cols60[19 * 3] = 255; cols60[19 * 3 + 1] = 128; cols60[19 * 3 + 2] = 0;
        rLbl.setPointCloud('pcPack', { positions: pos60, colors: cols60, colorMode: 'colors', radius: 1.0 });
        const cloudRec = rLbl._pointLayers.get('pcPack');
        assert.strictEqual(cloudRec.colors[19 * 4 + 1], 128, `>48 color scan must preserve 255-scale green=128 (got ${cloudRec.colors[19 * 4 + 1]})`);
        rLbl.setCamera({ v: 1, rotation: [[1, 0, 0], [0, 1, 0], [0, 0, 1]], center: [0, 0, 0], extent: 20, ortho: 1.0, zoom: 1.0 }, { animate: false });
        const ctr = rLbl.worldToScreen([2.5, 0, 0]);
        assert.strictEqual(rLbl.pickPointCloud(ctr.x, ctr.y, { cloudId: 'pcPack', minPickPx: 0, pickRadiusScale: 0.5 }), null, 'pickRadiusScale=0.5 misses 2.5A offset');
        const hitScaled = rLbl.pickPointCloud(ctr.x, ctr.y, { cloudId: 'pcPack', minPickPx: 0, pickRadiusScale: 3.0 });
        assert(hitScaled && hitScaled.index === 19, 'pickRadiusScale=3.0 hits point #19 at 2.5A offset');
        rLbl.clipNear = -1; rLbl.clipFar = -5;
        assert.strictEqual(rLbl.pickPointCloud(ctr.x, ctr.y, { cloudId: 'pcPack', minPickPx: 0, pickRadiusScale: 3.0 }), null, 'clipAccepts excludes z=0 outside slab');
        rLbl.clipNear = null; rLbl.clipFar = null;
        rLbl.removePointCloud('pcPack');
    }

    // py2Dmol.syncCameras: leading-edge rAF coalescing, peer noteMotion, momentum handoff & cleanup
    {
        assert.strictEqual(typeof sandbox.window.py2Dmol.syncCameras, 'function', 'py2Dmol.syncCameras exposed');
        assert.strictEqual(sandbox.window.py2DmolUW.syncCameras, sandbox.window.py2Dmol.syncCameras, 'py2DmolUW inherits syncCameras');

        const sA = makeMockRenderer();
        const sB = makeMockRenderer();
        const sC = makeMockRenderer();

        // Direct setCamera with motion: true triggers noteMotion on renderer
        sB.setCamera({ v: 1, rotation: [[1, 0, 0], [0, 1, 0], [0, 0, 1]], zoom: 1.5 }, { animate: false, motion: true, motionMs: 140 });
        assert.deepStrictEqual(sB.motionCalls, [140], 'setCamera({ motion: true }) invokes noteMotion(motionMs)');
        sB.motionCalls.length = 0;
        sB.renders.length = 0;

        rafQueue.length = 0;
        let enabled = true;
        const syncEvents = [];
        const stopSync = sandbox.window.py2Dmol.syncCameras([sA, sB, sC], {
            isEnabled: () => enabled,
            motionMs: 160,
            statusThrottleMs: 0,
            onSync: (info) => syncEvents.push(info),
        });

        // Leading-edge broadcast from sA pushes immediately to sB & sC with motion + silent reason
        sA.setCamera({ v: 1, rotation: [[0, -1, 0], [1, 0, 0], [0, 0, 1]], zoom: 2.2 }, { animate: false });
        assert.strictEqual(syncEvents.length, 1, 'leading-edge broadcast fires onSync once without echo');
        assert.strictEqual(syncEvents[0].reason, 'camera-set', 'syncCameras forwards string render reason from onCameraChange');
        assert(Math.abs(sB.getCamera().zoom - 2.2) < 1e-6 && Math.abs(sC.getCamera().zoom - 2.2) < 1e-6);
        assert.deepStrictEqual(sB.motionCalls, [160], 'peer B receives noteMotion(160)');
        assert.deepStrictEqual(sC.motionCalls, [160], 'peer C receives noteMotion(160)');
        assert.strictEqual(sA.motionCalls.length, 0, 'source A does not receive synced noteMotion');
        assert.strictEqual(sB.renders[sB.renders.length - 1].reason, 'camera-sync');
        assert.strictEqual(rafQueue.length, 1, 'cooldown rAF armed after leading broadcast');

        // Burst of 3 camera updates before vsync coalesces into 1 trailing broadcast on rAF flush
        sA.setCamera({ v: 1, rotation: [[0, -1, 0], [1, 0, 0], [0, 0, 1]], zoom: 2.4 }, { animate: false });
        sA.setCamera({ v: 1, rotation: [[0, -1, 0], [1, 0, 0], [0, 0, 1]], zoom: 2.6 }, { animate: false });
        sA.setCamera({ v: 1, rotation: [[0, -1, 0], [1, 0, 0], [0, 0, 1]], zoom: 2.8 }, { animate: false });
        assert.strictEqual(syncEvents.length, 1, 'burst within same frame coalesces cleanly');
        rafQueue.shift()(); // flushes 2.8 + arms trailing cooldown rAF
        assert.strictEqual(syncEvents.length, 2, 'coalesced trailing update broadcasts once on rAF');
        assert(Math.abs(sB.getCamera().zoom - 2.8) < 1e-6 && Math.abs(sC.getCamera().zoom - 2.8) < 1e-6);

        // Pointer interaction on sB stops peer spin/orient momentum on sA & sC
        sA.spinVelocityX = 1.5; sA.spinVelocityY = -0.8; sA.isOrientAnimating = true; sA._orientAnim = { active: true };
        sC.spinVelocityX = 2.0; sC.isOrientAnimating = true;
        sB.canvas.dispatchEvent('mousedown');
        assert.strictEqual(sA.spinVelocityX, 0);
        assert.strictEqual(sA.isOrientAnimating, false);
        assert.strictEqual(sA._orientAnim.active, false);
        assert.strictEqual(sC.spinVelocityX, 0);

        // Paused sync ignores changes
        enabled = false;
        while (rafQueue.length) rafQueue.shift()();
        const beforePause = syncEvents.length;
        sA.setCamera({ v: 1, rotation: [[1, 0, 0], [0, 1, 0], [0, 0, 1]], zoom: 3.1 }, { animate: false });
        assert.strictEqual(syncEvents.length, beforePause, 'paused sync does not broadcast');
        assert(Math.abs(sB.getCamera().zoom - 2.8) < 1e-6, 'peer unchanged while sync paused');

        // Dispose unsubscribes & cancels queued rAF
        enabled = true;
        stopSync.dispose();
        assert.strictEqual(rafQueue.length, 0, 'dispose cancels pending rAF');
        sA.setCamera({ v: 1, rotation: [[1, 0, 0], [0, 1, 0], [0, 0, 1]], zoom: 3.4 }, { animate: false });
        assert.strictEqual(syncEvents.length, beforePause, 'disposed sync does not broadcast');
    }

    // A4: clip setter normalization + early return, [near, far, fade] | null camera validation
    {
        const rc = makeMockRenderer();
        rc.renders.length = 0;

        // Default clip is off (null/null) and fade is 0.1 -> repeating those draws 0 times
        rc.setClipSlab(null, null);
        rc.setClipFade(0.1);
        assert.strictEqual(rc.renders.length, 0, 'unchanged null slab and default fade must skip render');

        // Applying an unchanged snapshot (setClipSlab + setClipFade + render) renders once
        const snap0 = { clipNear: rc.clipNear, clipFar: rc.clipFar, clipFade: rc.clipFade };
        rc.setClipSlab(snap0.clipNear, snap0.clipFar);
        rc.setClipFade(snap0.clipFade);
        rc.render('camera-sync');
        assert.strictEqual(rc.renders.length, 1, 'unchanged clip apply draws once');

        // Setting slab + fade inside batch collapses to 1 draw, and repeating exact/crossed/clamped values draws 0
        rc.renders.length = 0;
        rc.batch(() => {
            rc.setClipSlab(12, -12);
            rc.setClipFade(0.25);
            rc.render('camera-sync');
        });
        assert.strictEqual(rc.renders.length, 1, 'batched clip update + render draws once');
        assert.deepStrictEqual(Array.from(rc.getCamera().clip), [12, -12, 0.25]);

        rc.renders.length = 0;
        rc.setClipSlab(12, -12);
        rc.setClipFade(0.25);
        assert.strictEqual(rc.renders.length, 0, 'repeating same slab/fade skips render');

        // Crossed inputs normalize to [50.5, 50]; second crossed call sees identical normalized state and skips render
        rc.setClipSlab(-100, 50);
        assert.strictEqual(rc.renders.length, 1);
        assert.strictEqual(rc.clipNear, 50.5);
        assert.strictEqual(rc.clipFar, 50);
        rc.setClipSlab(-100, 50);
        assert.strictEqual(rc.renders.length, 1, 'normalized crossed slab repeat must skip render');

        // Clamped fade normalization: 4 -> 1 draws once, 1 -> 1 draws 0
        rc.renders.length = 0;
        rc.setClipFade(4);
        assert.strictEqual(rc.clipFade, 1);
        assert.strictEqual(rc.renders.length, 1);
        rc.setClipFade(1);
        assert.strictEqual(rc.renders.length, 1, 'clamped fade repeat must skip render');

        // Non-finite / invalid inputs must not mutate or render
        rc.renders.length = 0;
        rc.setClipSlab(NaN, 0);
        rc.setClipSlab(undefined, undefined);
        rc.setClipFade(null);
        rc.setClipFade(NaN);
        assert.strictEqual(rc.clipNear, 50.5);
        assert.strictEqual(rc.clipFade, 1);
        assert.strictEqual(rc.renders.length, 0);

        // Camera JSON & validation for [near, far, fade] | null and [null, null, fade]
        assert.strictEqual(rc.validCamera({
            v: 1,
            rotation: [[1, 0, 0], [0, 1, 0], [0, 0, 1]],
            clip: { near: 10, far: -10, fade: 0.2 },
        }), false, 'object-form clip must be rejected');
        assert.strictEqual(rc.validCamera({
            v: 1,
            rotation: [[1, 0, 0], [0, 1, 0], [0, 0, 1]],
            clip: [10, null, 0.2],
        }), true, '[number, null, fade] clears slab cleanly instead of coercing null to 0');
        assert.strictEqual(rc.validCamera({
            v: 1,
            rotation: [[1, 0, 0], [0, 1, 0], [0, 0, 1]],
            clip: [null, null, 0.35],
        }), true, '[null, null, fade] is valid');
        assert.strictEqual(rc.validCamera({
            v: 1,
            rotation: [[1, 0, 0], [0, 1, 0], [0, 0, 1]],
            clip: ['bad', null, 0.2],
        }), false, 'non-numeric entry beside null must be rejected');

        assert.strictEqual(rc.setCamera({
            v: 1,
            rotation: [[1, 0, 0], [0, 1, 0], [0, 0, 1]],
            zoom: 1.5,
            ortho: 0.5,
            clip: [null, null, 0.35],
        }, { animate: false }), true);
        assert.strictEqual(rc.clipNear, null);
        assert.strictEqual(rc.clipFar, null);
        assert.strictEqual(rc.clipFade, 0.35);
        assert.strictEqual(rc.getCamera().clip, null);
    }

    console.log('PASS onCameraChange silent suppression, M6/H5/L6 checks, worldToScreen & opt-in persistence');
    console.log('camera_state: ok');
})();
