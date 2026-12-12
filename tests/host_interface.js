// Verify package.json types, downstream TS compilation against types/py2dmol.embed.d.ts, and staged embed exports.
//
//   node tests/host_interface.js
'use strict';

const assert = require('assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const { execFileSync } = require('child_process');

const ROOT = path.dirname(__dirname);
const REAL_ROOT = process.env.PY2DMOL_STAGE_OF || ROOT;

function findTsc() {
    if (process.env.TSC_BIN && fs.existsSync(process.env.TSC_BIN)) {
        return process.env.TSC_BIN;
    }
    const whichCmd = process.platform === 'win32' ? 'where' : 'which';
    try {
        const hit = execFileSync(whichCmd, ['tsc'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] })
            .split(/\r?\n/)[0].trim();
        if (hit && fs.existsSync(hit)) return hit;
    } catch (_) {}

    const localBin = path.join(ROOT, 'node_modules', '.bin', 'tsc');
    if (fs.existsSync(localBin)) return localBin;

    let cur = path.resolve(REAL_ROOT);
    for (let i = 0; i < 6; i++) {
        const sib = path.join(cur, 'uniweave-web', 'frontend', 'node_modules', '.bin', 'tsc');
        if (fs.existsSync(sib)) return sib;
        const parent = path.dirname(cur);
        if (parent === cur) break;
        cur = parent;
    }
    return null;
}

// 1. Verify package.json wires "types": "types/py2dmol.embed.d.ts" and file exists
const pkgPath = path.join(ROOT, 'package.json');
const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8'));
assert.strictEqual(pkg.types, 'types/py2dmol.embed.d.ts', 'package.json must declare "types": "types/py2dmol.embed.d.ts"');

const dtsPath = path.join(ROOT, pkg.types);
assert(fs.existsSync(dtsPath), `missing declaration file: ${pkg.types}`);
const dtsText = fs.readFileSync(dtsPath, 'utf8');
for (const sym of [
    'show', 'showAsync', 'mountGridAsync', 'syncCameras',
    'setClipSlab', 'setClipFade', 'getCamera', 'setCamera',
    'exportCameraJSON', 'importCameraJSON', 'batch', 'dispose',
    'signal?: AbortSignal', '[number | null, number | null, number]',
]) {
    assert(dtsText.includes(sym), `${pkg.types} missing required declaration: ${sym}`);
}
assert(!dtsText.includes('\u2014'), `${pkg.types} must not contain U+2014 em-dash`);

// 2. Compile downstream TS fixture strictly against types/py2dmol.embed.d.ts
const fixturePath = path.join(ROOT, 'tests', 'fixtures', 'host_interface_check.ts');
assert(fs.existsSync(fixturePath), 'missing tests/fixtures/host_interface_check.ts');

const tscBin = findTsc();
if (tscBin) {
    execFileSync(tscBin, [
        '--noEmit',
        '--strict',
        '--target', 'ES2022',
        '--module', 'ESNext',
        '--moduleResolution', 'bundler',
        '--lib', 'ES2022,DOM',
        '--skipLibCheck',
        fixturePath,
    ], { cwd: ROOT, stdio: 'inherit' });
    console.log(`PASS tsc strict compile (${tscBin})`);
} else {
    if (process.env.PY2DMOL_REQUIRE_TSC === '1') {
        throw new Error('tsc binary not found (set TSC_BIN or install typescript)');
    }
    console.log('SKIP tsc compile: tsc binary not installed in this environment');
}

// 3. Verify staged embed bundle exposes the declared global & prototype host APIs
const bundlePath = path.join(ROOT, 'py2Dmol', 'resources', 'bundles', 'py2Dmol.embed.min.js');
assert(fs.existsSync(bundlePath), `missing staged bundle: ${bundlePath}`);

const sb = {
    window: { addEventListener() {}, dispatchEvent() {}, removeEventListener() {} },
    console: { log() {}, warn() {}, error() {} },
    performance: { now: () => 0 },
    navigator: {},
    Event: function () {},
    TextDecoder,
    document: {
        createElement: () => ({ getContext: () => null, style: {}, appendChild() {}, setAttribute() {} }),
        addEventListener() {},
        removeEventListener() {},
        dispatchEvent() {},
        querySelector: () => null,
        getElementById: () => null,
        body: { appendChild() {} },
        currentScript: { src: '' },
    },
};
sb.window.window = sb.window;
sb.window.document = sb.document;
sb.self = sb.window;
sb.globalThis = sb;
vm.createContext(sb);
vm.runInContext(fs.readFileSync(bundlePath, 'utf8'), sb, { filename: 'py2Dmol.embed.min.js' });

for (const fnName of ['show', 'showAsync', 'mountGridAsync', 'syncCameras']) {
    assert.strictEqual(typeof sb.window.py2Dmol[fnName], 'function', `py2Dmol.${fnName} missing in embed bundle`);
    assert.strictEqual(sb.window.py2DmolUW[fnName], sb.window.py2Dmol[fnName], `py2DmolUW.${fnName} mismatch`);
}

const parts = sb.window.py2dmolMolParts || [];
const clipPart = parts.find((p) => p && p.name === 'clip');
const camPart = parts.find((p) => p && p.name === 'camera');
assert(clipPart && clipPart.proto, 'clip part missing in staged embed bundle');
assert(camPart && camPart.proto, 'camera part missing in staged embed bundle');
for (const m of ['setClipSlab', 'setClipFade', 'clipSlabOn']) {
    assert.strictEqual(typeof clipPart.proto[m], 'function', `clipPart.proto.${m} missing`);
}
for (const m of ['getCamera', 'setCamera', 'exportCameraJSON', 'importCameraJSON', 'validCamera']) {
    assert.strictEqual(typeof camPart.proto[m], 'function', `camPart.proto.${m} missing`);
}

// Verify runtime camera clip tuple [near, far, fade] | null and object-form rejection on staged bundle
const fakeRenderer = {
    viewerState: {
        rotation: [[1, 0, 0], [0, 1, 0], [0, 0, 1]],
        zoom: 1.0,
        ortho: 0.5,
        focalLength: 200.0,
        center: null,
        extent: null,
        extentAspect: null,
    },
    clipNear: null,
    clipFar: null,
    clipFade: 0.1,
    clipAuto: null,
    objectsData: { s: { maxExtent: 25, stdDev: 14, center: [0, 0, 0], viewerState: {} } },
    currentObjectName: 's',
    renders: [],
    _batchDepth: 0,
    _batchPendingReason: null,
    batch(fn) {
        this._batchDepth++;
        try { return fn(this); } finally {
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
        this.renders.push(reason);
    },
};
Object.defineProperties(fakeRenderer, Object.getOwnPropertyDescriptors(clipPart.proto));
Object.defineProperties(fakeRenderer, Object.getOwnPropertyDescriptors(camPart.proto));

assert.strictEqual(
    fakeRenderer.setCamera({ v: 1, rotation: [[1, 0, 0], [0, 1, 0], [0, 0, 1]], zoom: 1.5, ortho: 0.5, clip: [12, -12, 0.3] }),
    true
);
const exported = fakeRenderer.exportCameraJSON(false);
assert.deepStrictEqual(JSON.parse(exported).clip, [12, -12, 0.3]);
fakeRenderer.setClipSlab(null, null);
assert.strictEqual(fakeRenderer.getCamera().clip, null);
assert.strictEqual(fakeRenderer.importCameraJSON(exported), true);
assert.deepStrictEqual(Array.from(fakeRenderer.getCamera().clip), [12, -12, 0.3]);
assert.strictEqual(
    fakeRenderer.setCamera({ v: 1, rotation: [[1, 0, 0], [0, 1, 0], [0, 0, 1]], zoom: 2.0, clip: { near: 10, far: -10, fade: 0.1 } }),
    false,
    'object-form clip must be rejected'
);

console.log('host_interface: ok');
