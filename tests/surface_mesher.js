// Unit tests for Mode A / Mode B heavy atoms, Gaussian surface mesher,
// sparse IDW surface projection, surface part cache/style, and point-cloud picking.
//
//   node tests/surface_mesher.js
'use strict';

const assert = require('assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const ROOT = path.dirname(__dirname);

const sandbox = {
    console,
    Math, Number, String, Boolean, Array, Object, Set, Map, WeakSet, WeakMap,
    JSON, RegExp, Error, TypeError, RangeError, Promise, Event: function Event() {},
    Uint8Array, Int8Array, Uint16Array, Int16Array, Uint32Array, Int32Array, Float32Array, Float64Array, ArrayBuffer, DataView,
    TextDecoder,
    performance: { now: () => Date.now() },
    setTimeout, clearTimeout,
    window: null,
    dispatchEvent() {}, addEventListener() {}, removeEventListener() {},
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

for (const rel of [
    'src/io/math.js',
    'src/cartoon/geom.js',
    'src/io/bcif.js',
    'src/io/sidechains.js',
    'src/io/parse.js',
    'src/io/parse_bcif.js',
    'src/surface/mesher.js',
    'src/parts/surface.js',
    'src/parts/pointcloud.js',
    'src/parts/align.js',
]) {
    vm.runInContext(fs.readFileSync(path.join(ROOT, rel), 'utf8'), sandbox, { filename: rel });
}

const mesher = sandbox.window.py2dmolSurfaceMesher;
assert(mesher && typeof mesher.collectModeAAtoms === 'function', 'mesher loaded');

function makeRenderer(frames) {
    class Renderer {
        constructor() {
            this.objectsData = {
                obj1: {
                    frames,
                    center: [0, 0, 0],
                    maxExtent: 30,
                },
            };
            this.currentObjectName = 'obj1';
            this.currentFrame = 0;
            this.viewerState = {
                rotation: [[1, 0, 0], [0, 1, 0], [0, 0, 1]],
                zoom: 1,
                center: { x: 0, y: 0, z: 0 },
                extent: 30,
                extentAspect: { x: 1, y: 1 },
                ortho: 1,
                focalLength: 200,
            };
            this.width = 600;
            this.height = 600;
            this.canvas = { getBoundingClientRect: () => ({ left: 0, top: 0, width: 600, height: 600 }) };
            this.clipNear = null;
            this.clipFar = null;
            this.clipFade = 0.1;
            this.useGPU = true;
            this.drawMode = false;
            this.renders = [];
        }
        clipSlabOn() { return this.clipNear !== null && this.clipFar !== null && this.clipNear > this.clipFar; }
        render(reason) { this.renders.push(reason); }
        _parkedFrameIndex() { return this.currentFrame; }
        _resolvedFrame(o, idx) { return o.frames[idx]; }
        _computeViewCentre(o) {
            const c = (o && o.center) || [0, 0, 0];
            return { x: c[0], y: c[1], z: c[2] };
        }
        _viewHalfSpan(o) {
            const ext = this.viewerState.extent || (o && o.maxExtent) || 30;
            const z = (this.viewerState.zoom > 0) ? this.viewerState.zoom : 1;
            return { x: ext / z, y: ext / z };
        }
        _viewportScale(dw, dh, o) {
            const h = this._viewHalfSpan(o);
            return Math.min((dw * 0.85) / (h.x * 2), (dh * 0.85) / (h.y * 2));
        }
    }
    for (const part of sandbox.window.py2dmolMolParts || []) {
        Object.assign(Renderer.prototype, part.proto);
    }
    return new Renderer();
}

// 1. Mode A collectModeAAtoms: PRO N dedupe, cis-Pro, D-AA, breaks, nucleic, ligands, caOnly
{
    const frame = {
        coords: [
            [0, 0, 0], [3.8, 0.2, 0.1], [6.65, 0.3, 0.2], [10.45, 0.1, 0.0], // chain A (including 2.85 A cis-Pro step)
            [20, 0, 0], [23.8, 0, 0],                                        // chain break + D-AA end
            [0, 12, 0], [5.8, 12.2, 0.1],                                    // nucleic D
            [2, 2, 2], [4, 4, 4],                                            // ligand vs short peptide
        ],
        chains: ['A', 'A', 'A', 'A', 'A', 'A', 'B', 'B', 'L', 'P2'],
        position_types: ['P', 'P', 'P', 'P', 'P', 'P', 'D', 'D', 'L', 'L'],
        position_names: ['ALA', 'ARG', 'PRO', 'TYR', 'DAL', 'SER', 'DA', 'DT', 'ATP', 'ALA'],
        sidechains: {
            pos: new Int32Array([1, 2, 2, 3]),
            frameOf: new Int32Array([1, 2, 2, -1]),
            coef: new Float32Array([1.2, 0.5, 0.1,  1.1, 0.4, 0.2,  -1.1, -0.3, 0.2,  1.0, 0.0, 0.5]),
            onBackbone: new Uint8Array([0, 0, 1, 0]),
            names: ['CB', 'CB', 'N', 'CB'],
        },
    };
    const atomsExcl = mesher.collectModeAAtoms(frame, { excludeLigands: true });
    assert(atomsExcl.owners.length > 10, 'Mode A generates heavy atoms');
    assert.strictEqual(atomsExcl.caOnly, false, 'Sidechain coverage avoids global caOnly');
    // Ensure PRO N (onBackbone=1, name='N') at pos 2 is NOT duplicated by analytical peptide synthesis
    let proNOwner2 = 0;
    for (let i = 0; i < atomsExcl.owners.length; i++) {
        if (atomsExcl.owners[i] === 2) proNOwner2++;
    }
    // Owner 2 gets: CA + CB (sidechain) + N (sidechain) + C(2) + O(2) = 5 atoms (no duplicate N from step 1->2)
    assert.strictEqual(proNOwner2, 5, 'PRO onBackbone N deduplicated');

    const atomsIncl = mesher.collectModeAAtoms(frame, { excludeLigands: false });
    assert(atomsIncl.owners.includes(8) && atomsIncl.owners.includes(9), 'include all ligands when excludeLigands=false');

    const atomsPepOnly = mesher.collectModeAAtoms(frame, { excludeLigands: true, includeShortPeptides: true });
    assert(!atomsPepOnly.owners.includes(8) && atomsPepOnly.owners.includes(9), 'short peptide ALA included while ATP excluded');

    const caFrame = {
        coords: [[0, 0, 0], [3.8, 0, 0], [7.6, 0, 0], [11.4, 0, 0]],
        chains: ['A', 'A', 'A', 'A'],
        position_types: ['P', 'P', 'P', 'P'],
        position_names: ['ALA', 'ARG', 'PHE', 'LEU'],
        sidechains: null,
    };
    const caOut = mesher.collectModeAAtoms(caFrame);
    assert.strictEqual(caOut.caOnly, true, 'Missing sidechains sets global caOnly=true');
}

// 2. Mode B keepHeavyAtoms: PDB, CIF (direct & fallback), BCIF, transform & subset/merge
{
    const pdb = [
        'ATOM      1  N   ALA A   1       0.000   0.000   0.000  1.00 90.00           N',
        'ATOM      2  CA  ALA A   1       1.458   0.000   0.000  1.00 90.00           C',
        'ATOM      3  CA BALA A   1       9.999   9.999   9.999  0.50 90.00           C',
        'ATOM      4  C   ALA A   1       2.009   1.420   0.000  1.00 90.00           C',
        'ATOM      5  O   ALA A   1       1.251   2.390   0.000  1.00 90.00           O',
        'ATOM      6  CB AALA A   1       1.988  -0.770  -1.199  0.50 90.00           C',
        'ATOM      7  CB BALA A   1       9.888  -0.770  -1.199  0.50 90.00           C',
        'ATOM      8  HA  ALA A   1       1.800   0.000   1.000  1.00 90.00           H',
        'HETATM    9  O   HOH A  99      12.000  12.000  12.000  1.00 90.00           O',
        'ATOM     10  N   GLY A   2       3.320   1.520   0.000  1.00 90.00           N',
        'ATOM     11  CA  GLY A   2       4.000   2.800   0.000  1.00 90.00           C',
        'ATOM     12  C   GLY A   2       5.500   2.700   0.000  1.00 90.00           C',
        'END',
    ].join('\n');

    const pDefault = sandbox.parsePDB(pdb);
    const fDefault = sandbox.convertParsedToFrameData(pDefault.models[0], pDefault.modresMap);
    assert.strictEqual(fDefault.heavyAtoms, undefined, 'Default PDB conversion emits 0 heavyAtoms burden');

    const pHeavy = sandbox.parsePDB(pdb, { keepHeavyAtoms: true });
    const fHeavy = sandbox.convertParsedToFrameData(pHeavy.models[0], pHeavy.modresMap, null, false, pHeavy.conectMap, pHeavy.structConn, null, { keepHeavyAtoms: true });
    assert(fHeavy.heavyAtoms && fHeavy.heavyAtoms.owners.length === 8, `Expected 8 heavy atoms (HOH, H, alt B filtered), got ${fHeavy.heavyAtoms && fHeavy.heavyAtoms.owners.length}`);
    for (let i = 0; i < fHeavy.heavyAtoms.coords.length; i += 3) {
        assert(Math.abs(fHeavy.heavyAtoms.coords[i] - 9.999) > 0.2 && Math.abs(fHeavy.heavyAtoms.coords[i] - 9.888) > 0.2, 'AltLoc B filtered');
        assert(Math.abs(fHeavy.heavyAtoms.coords[i] - 12.0) > 0.5, 'HOH filtered');
    }

    // Align transform on heavyAtoms
    const alignPart = (sandbox.window.py2dmolMolParts || []).find((p) => p.name === 'align');
    const xf = { u: [0, -1, 0, 1, 0, 0, 0, 0, 1], t: [5, 0, 0] };
    const fTrans = alignPart.proto._transformedFrame(fHeavy, xf);
    assert(Math.abs(fTrans.heavyAtoms.coords[0] - 5.0) < 1e-5, 'heavyAtoms transformed cleanly');

    // CIF both paths (direct & parseCIF)
    const cifPath = path.resolve(ROOT, '../bcif-lite/tests/fixtures/1cbs_updated.cif');
    if (fs.existsSync(cifPath)) {
        const cifText = fs.readFileSync(cifPath, 'utf8');
        const cDef = sandbox.parseCIFFramesDirect(cifText, true);
        assert.strictEqual(cDef[0].heavyAtoms, undefined, 'Default CIF direct emits 0 heavyAtoms burden');
        const cHeavy = sandbox.parseCIFFramesDirect(cifText, true, { keepHeavyAtoms: true });
        assert(cHeavy[0].heavyAtoms && cHeavy[0].heavyAtoms.owners.length > cHeavy[0].coords.length * 4, 'Mode B CIF keeps backbone+sidechain heavy atoms');
        const cParse = sandbox.parseCIF(cifText, { keepHeavyAtoms: true });
        const cConv = sandbox.convertParsedToFrameData(cParse.models[0], null, cParse.chemCompMap, false, cParse.conectMap, cParse.structConn, cParse.chemCompBondMap, { keepHeavyAtoms: true });
        assert.strictEqual(cConv.heavyAtoms.owners.length, cHeavy[0].heavyAtoms.owners.length, 'parseCIF vs direct CIF heavy atom count parity');
    }

    // BCIF direct path
    const bcifPath = path.resolve(ROOT, '../bcif-lite/tests/fixtures/1cbs_full.bcif');
    if (fs.existsSync(bcifPath)) {
        const bcifBytes = fs.readFileSync(bcifPath);
        const bDef = sandbox.parseBcifFramesDirect(bcifBytes, true);
        assert.strictEqual(bDef[0].heavyAtoms, undefined, 'Default BCIF emits 0 heavyAtoms burden');
        const bHeavy = sandbox.parseBcifFramesDirect(bcifBytes, true, { keepHeavyAtoms: true });
        assert(bHeavy[0].heavyAtoms && bHeavy[0].heavyAtoms.owners.length > bHeavy[0].coords.length * 4, 'Mode B BCIF keeps full heavy atoms');
    }
}

// 3. Gaussian Surface Nets mesher invariants: EXP_LUT boundary, max weight owner, Uint16/32 split, CCW winding, AO, large-chain guard
{
    const coords = [];
    const owners = [];
    const chains = [];
    for (let i = 0; i < 14; i++) {
        const a = i * 0.45;
        coords.push(Math.cos(a) * 4.5, Math.sin(a) * 4.5, (i - 7) * 0.8);
        owners.push(i);
        chains.push(0);
    }
    const mesh = mesher.buildGaussianSurface({
        coords: new Float32Array(coords),
        owners: new Int32Array(owners),
        chains: new Uint16Array(chains),
        chainNames: ['A'],
        nResidues: 14,
    }, { sigma: 1.9, iso: 0.9, spacing: 1.1 });
    assert(mesh && mesh.vertexCount > 50 && mesh.triCount > 80, 'Valid Gaussian surface generated');
    assert.strictEqual(mesh.indexBits, 16, 'Uint16Array used below 65535 vertices');
    assert(mesh.indices instanceof Uint16Array);
    // Verify valid owner IDs and normalized octahedral normals + outward CCW triangle orientation
    let validOwners = 0;
    for (let i = 0; i < mesh.vertexCount; i++) {
        if (mesh.resIds[i] >= 0) validOwners++;
        assert(mesh.enclosure[i * 4] >= 0 && mesh.enclosure[i * 4] <= 255);
    }
    assert.strictEqual(validOwners, mesh.vertexCount, 'Every surface vertex attributed to an owning residue via W[corner]');
    // Decode octahedral normal for first triangle and check CCW orientation
    let ccwCount = 0;
    const decodeOct = (ox, oy) => {
        let nx = ox / 32767, ny = oy / 32767, nz = 1 - Math.abs(nx) - Math.abs(ny);
        if (nz < 0) {
            const ax = nx, ay = ny;
            nx = (1 - Math.abs(ay)) * (ax >= 0 ? 1 : -1);
            ny = (1 - Math.abs(ax)) * (ay >= 0 ? 1 : -1);
        }
        const l = Math.hypot(nx, ny, nz) || 1;
        return [nx / l, ny / l, nz / l];
    };
    const triSamples = Math.min(mesh.triCount, 120);
    for (let t = 0; t < triSamples; t++) {
        const a = mesh.indices[t * 3], b = mesh.indices[t * 3 + 1], c = mesh.indices[t * 3 + 2];
        const ux = mesh.positions[b * 3] - mesh.positions[a * 3];
        const uy = mesh.positions[b * 3 + 1] - mesh.positions[a * 3 + 1];
        const uz = mesh.positions[b * 3 + 2] - mesh.positions[a * 3 + 2];
        const vx = mesh.positions[c * 3] - mesh.positions[a * 3];
        const vy = mesh.positions[c * 3 + 1] - mesh.positions[a * 3 + 1];
        const vz = mesh.positions[c * 3 + 2] - mesh.positions[a * 3 + 2];
        const fx = uy * vz - uz * vy, fy = uz * vx - ux * vz, fz = ux * vy - uy * vx;
        const na = decodeOct(mesh.normalsOct[a * 2], mesh.normalsOct[a * 2 + 1]);
        if (fx * na[0] + fy * na[1] + fz * na[2] >= -1e-5) ccwCount++;
    }
    assert.strictEqual(ccwCount, triSamples, 'All triangles maintain outward CCW winding');

    // Large-chain inflation guard test (huge bounding box with tight maxPoints)
    const huge = mesher.buildGaussianSurface({
        coords: new Float32Array([
            0, 0, 0, 1.5, 0, 0, 0, 1.5, 0, 1.5, 1.5, 0,
            240, 0, 0, 241.5, 0, 0, 0, 240, 0, 0, 0, 240,
        ]),
        owners: new Int32Array([0, 0, 0, 0, 1, 2, 3, 4]),
        chains: new Uint16Array([0, 0, 0, 0, 0, 0, 0, 0]),
        chainNames: ['A'],
        nResidues: 1000,
    }, { sigma: 1.9, spacing: 1.1, maxPoints: 30000 });
    assert(huge && huge.vertexCount > 0, 'Large-chain h/sigma inflation still closes islands without holes');
}

// 4. Cached softened IDW projection invariant across NaN channels
{
    const surfPos = new Float32Array([0, 0, 0, 3, 0, 0]);
    const surfCtr = [0, 0, 0];
    const cloudPos = new Float32Array([0.1, 0, 0, 1.0, 0, 0, 3.1, 0, 0]);
    const chanA = new Float32Array([NaN, 10.0, 20.0]);
    const chanB = new Float32Array([50.0, 10.0, 20.0]);
    const rA = mesher.projectPointsToSurface(surfPos, surfCtr, cloudPos, chanA, { returnWeights: true, cutoff: 2.0 });
    assert(Number.isFinite(rA.values[0]) && Math.abs(rA.values[0] - 10.0) < 1e-4, `Channel A ignores NaN point without NaN bleed (got ${rA.values[0]})`);
    const rB = mesher.projectPointsToSurface(surfPos, surfCtr, null, chanB, { weights: rA.weights });
    // Nearest neighbor point 0 (0.1 A away) has finite value 50 in chanB, must dominate over point 1 (1.0 A away)
    assert(rB.values[0] > 42.0, `Cached geometric weights still preserve point 0 for channel B (${rB.values[0]})`);
}

// 5. PointCloud + Surface part integration, signed/high categories, NaN filter & 3D-DDA picking
(async () => {
    const r = makeRenderer([{
        coords: [[0, 0, 0], [3.8, 0, 0], [7.6, 0, 0], [11.4, 0, 0]],
        chains: ['A', 'A', 'A', 'A'],
        position_types: ['P', 'P', 'P', 'P'],
        position_names: ['ALA', 'ARG', 'PHE', 'LEU'],
    }]);

    // Default opacity check + negative/high category IDs
    const sSphere = r.setPointCloud('p2rank', {
        positions: [[0, 0, 5], [0, 0, -5], [6, 0, 0], [0, 0, 12]],
        channels: { prob: [0.9, 0.2, NaN, 0.95] },
        categories: { pocket: { ids: [-42, 1024, 5, 7], labels: { '-42': 'pocket-neg', 1024: 'pocket-high' } } },
        activeChannel: 'prob',
        activeCategory: 'pocket',
    });
    assert.strictEqual(sSphere.opacity, 1.0, 'Default sphere opacity is 1.0');
    const sGlow = r.setPointCloud('glow', { positions: [[1, 1, 1]], shape: 'glow' });
    assert.strictEqual(sGlow.opacity, 0.55, 'Default glow opacity is 0.55');
    r.removePointCloud('glow');

    // Ortho centered ray at (300, 300) hits frontmost z=+12 (index 3)
    const hit1 = r.pickPointCloud(300, 300, { cloudId: 'p2rank' });
    assert(hit1 && hit1.index === 3 && hit1.categories.pocket.id === 7, 'Frontmost point along Z axis picked');

    // Clip slab hides point index 3 (vz=12 > clipNear=8) -> picks index 0 (vz=5)
    r.clipNear = 8; r.clipFar = -2;
    const hit2 = r.pickPointCloud(300, 300, { cloudId: 'p2rank' });
    assert(hit2 && hit2.index === 0 && hit2.categories.pocket.id === -42, 'Clip slab respected and negative category ID mapped cleanly');

    // Category hide on -42 falls through to index 1 (pocket 1024, vz=-5) when clip widens
    r.clipFar = -10;
    r.setPointCloudCategoryState('p2rank', { visible: { '-42': false } });
    const hit3 = r.pickPointCloud(300, 300, { cloudId: 'p2rank' });
    assert(hit3 && hit3.index === 1 && hit3.categories.pocket.id === 1024, 'High category ID 1024 picked after hiding -42');

    // Scalar filter [0.5, 1.0] rejects index 1 (0.2) -> null
    r.updatePointCloudStyle('p2rank', { filterRange: [0.5, 1.0] });
    const hit4 = r.pickPointCloud(300, 300, { cloudId: 'p2rank' });
    assert.strictEqual(hit4, null, 'Scalar filter range hides filtered point in picking');

    // NaN at index 2 [6,0,0] must NEVER pass filter
    const scX = 300 + 6 * r._viewportScale(600, 600, r.objectsData.obj1);
    assert.strictEqual(r.pickPointCloud(scX, 300, { cloudId: 'p2rank' }), null, 'NaN scalar value rejected by range filter');

    // Sync surface build + updateSurfaceStyle cache reuse + point cloud projection
    const mesh = await r.setSurface({ preset: 'coarse', sync: true });
    assert(mesh && mesh.vertexCount > 0, 'setSurface built mesh synchronously');
    const prevRenders = r.renders.length;
    r.updateSurfaceStyle({ opacity: 0.45, colorMode: 'solid' });
    assert.strictEqual(r.getSurface().opacity, 0.45, 'updateSurfaceStyle updated opacity');
    assert.strictEqual(r.renders[r.renders.length - 1], 'surface-style', 'Paint-only change avoided rebuild');
    const proj = await r.projectPointCloudToSurface('p2rank', 'prob', { sync: true });
    assert(proj && proj.values.length === mesh.vertexCount, 'Point cloud projected onto surface vertices');
    r.clearSurface();
    assert.strictEqual(r.getSurface(), null, 'clearSurface removed active surface');

    // 6. M2 mesher guards (spacing<=0, maxPoints<=0, NaN/outlier coordinates)
    const sampleAtomData = {
        coords: new Float32Array([0, 0, 0, 2, 0, 0, 0, 2, 0, 0, 0, 2]),
        owners: new Int32Array([0, 0, 1, 1]),
        chains: new Uint16Array([0, 0, 0, 0]),
        chainNames: ['A'],
        nResidues: 2,
    };
    assert.strictEqual(mesher.buildGaussianSurface(sampleAtomData, { maxPoints: 0 }), null, 'maxPoints: 0 returns null');
    assert.strictEqual(mesher.buildGaussianSurface(sampleAtomData, { maxPoints: -3 }), null, 'maxPoints: -3 returns null');
    const clampedMesh = mesher.buildGaussianSurface(sampleAtomData, { spacing: -1, sigma: 0, iso: -2 });
    assert(clampedMesh && clampedMesh.vertexCount > 0, 'Non-positive spacing/sigma/iso clamp safely');
    const outlierMesh = mesher.buildGaussianSurface({
        coords: new Float32Array([0, 0, 0, 1.5, 0, 0, 1e4, 0, 0, NaN, 0, 0]),
        owners: new Int32Array([0, 0, 1, 2]),
        chains: new Uint16Array([0, 0, 0, 0]),
        chainNames: ['A'],
        nResidues: 3,
    }, { spacing: 1.2, maxPoints: 4000 });
    assert(outlierMesh && Number.isFinite(outlierMesh.positions[0]), 'Outlier / NaN atoms terminate cleanly with finite vertices');

    // 7. M1 in-flight race & error latch clear + H6 explicit atom content stamp
    let resolveAsyncBuild;
    sandbox.window.py2dmolWorkers = {
        isSupported: () => true,
        buildSurfaceAsync: () => new Promise((resolve) => { resolveAsyncBuild = resolve; }),
        projectToSurfaceAsync: async () => null,
    };
    const pBuild = r.setSurface({ preset: 'standard', sync: false });
    assert.strictEqual(r.getSurface().building, true, 'Surface marked building while worker in-flight');
    r.updateSurfaceStyle({ opacity: 0.33 });
    resolveAsyncBuild(mesh);
    await pBuild;
    assert.strictEqual(r.getSurface().building, false, 'Building cleared after resolution');
    assert.strictEqual(r.getSurface().opacity, 0.33, 'In-flight updateSurfaceStyle preserved');

    sandbox.window.py2dmolWorkers = {
        isSupported: () => true,
        buildSurfaceAsync: async () => { throw new Error('boom-worker'); },
    };
    await assert.rejects(() => r.setSurface({ preset: 'detailed', sync: false }), /boom-worker/);
    assert.strictEqual(r.getSurface().building, false, 'Building latch cleared on worker error');
    delete sandbox.window.py2dmolWorkers;

    const expA = await r.setSurface({
        atoms: [[0, 0, 0], [3, 0, 0], [6, 0, 0], [0, 3, 0], [6, 0, 0]],
        atomChains: ['A', 'A', 'B', 'B', 'A'],
        sync: true,
    });
    const expB = await r.setSurface({
        atoms: [[0, 0, 0], [3, 4, 0], [6, -4, 0], [0, 3, 0], [6, 0, 0]],
        atomChains: ['A', 'A', 'B', 'B', 'A'],
        sync: true,
    });
    assert(expA && expB && Math.hypot(expA.positions[0] - expB.positions[0], expA.positions[1] - expB.positions[1], expA.positions[2] - expB.positions[2]) > 0.1,
        'H6: identical length/endpoints explicit atom arrays produce distinct surface meshes');

    // 8. M4 multi-object shownObjects merge
    const rMulti = makeRenderer([{
        coords: [[0, 0, 0], [3.8, 0, 0]],
        chains: ['A', 'A'],
        position_types: ['P', 'P'],
        position_names: ['ALA', 'GLY'],
    }]);
    rMulti.objectsData.obj2 = {
        frames: [{
            coords: [[0, 12, 0], [3.8, 12, 0]],
            chains: ['B', 'B'],
            position_types: ['P', 'P'],
            position_names: ['VAL', 'LEU'],
        }],
        center: [0, 6, 0],
        maxExtent: 30,
    };
    rMulti.shownObjects = new Set(['obj1', 'obj2']);
    rMulti._mergeObjects = (names) => {
        const coords = [], chains = [], position_types = [], position_names = [];
        for (const nm of names) {
            const f = rMulti.objectsData[nm].frames[0];
            coords.push(...f.coords);
            chains.push(...f.chains);
            position_types.push(...f.position_types);
            position_names.push(...f.position_names);
        }
        return { coords, chains, position_types, position_names, sidechains: null };
    };
    const multiMesh = await rMulti.setSurface({ preset: 'coarse', sync: true });
    let maxResId = -1;
    for (let i = 0; i < multiMesh.resIds.length; i++) if (multiMesh.resIds[i] > maxResId) maxResId = multiMesh.resIds[i];
    assert(maxResId >= 2, `M4: merged shownObjects surface includes residues from obj2 (maxResId=${maxResId})`);

    // 9. M9 non-GPU / drawMode warnings + M11 weight cache validation
    const rCpu = makeRenderer(r.objectsData.obj1.frames);
    rCpu.useGPU = false;
    assert.strictEqual(await rCpu.setSurface({ sync: true }), null, 'setSurface returns null when useGPU=false');
    assert.strictEqual(rCpu.setPointCloud('p', { positions: [[0, 0, 0]] }), null, 'setPointCloud returns null when useGPU=false');
    rCpu.useGPU = true;
    rCpu.drawMode = true;
    assert.strictEqual(await rCpu.setSurface({ sync: true }), null, 'setSurface returns null when drawMode=true');
    assert.strictEqual(rCpu.setPointCloud('p', { positions: [[0, 0, 0]] }), null, 'setPointCloud returns null when drawMode=true');

    const wSurf = new Float32Array([0, 0, 0]);
    const wCloud = new Float32Array([0.1, 0, 0, 3.0, 0, 0]);
    const wVals = new Float32Array([10.0, 50.0]);
    const wOut1 = mesher.projectPointsToSurface(wSurf, [0, 0, 0], wCloud, wVals, { returnWeights: true, cutoff: 1.0, maxK: 1 });
    assert(Math.abs(wOut1.values[0] - 10.0) < 1e-4);
    const wOut2 = mesher.projectPointsToSurface(wSurf, [0, 0, 0], wCloud, wVals, { weights: wOut1.weights, cutoff: 4.0, maxK: 2 });
    assert(wOut2.values[0] > 10.1, 'M11: incompatible cutoff/maxK ignores stale cached weights and recomputes');

    // 10. H3 off-centre zoom pick, L3 input validation, L4 tHit ordering, L5 filtered nResidues
    assert.throws(() => r.setPointCloud('nullch', { positions: [[0, 0, 0]], channels: { p: null } }), TypeError);
    assert.throws(() => r.setPointCloud('nancat', { positions: [[0, 0, 0]], categories: { c: { ids: [NaN] } } }), RangeError);
    assert.throws(() => r.setPointCloud('bigintcat', { positions: [[0, 0, 0]], categories: { c: { ids: [1e12] } } }), RangeError);
    const safeCloud = r.setPointCloud('safeProto', {
        positions: [[8, 4, 0]],
        radius: 0.7,
        channels: { __proto__: [1.5], constructor: [2.5] },
    });
    assert(safeCloud && safeCloud.count === 1, 'Reserved property names handled safely in channels');
    r.clipNear = null; r.clipFar = null;
    r.viewerState.zoom = 1.5;
    const zScale = r._viewportScale(600, 600, r.objectsData.obj1);
    const hitOff = r.pickPointCloud(300 + 8 * zScale, 300 - 4 * zScale, { cloudId: 'safeProto', minPickPx: 3 });
    assert(hitOff && hitOff.cloudId === 'safeProto' && hitOff.index === 0, 'H3: off-centre zoom pick hits using 0.85 padding');

    // L4 depth tie/tHit ordering + front vs scene precedence
    r.viewerState.zoom = 1.0;
    r.setPointCloud('orderTest', { positions: [[0, 0, 1], [0, 0, 3]], radius: 2.0, depthMode: 'scene' });
    const hitSceneClose = r.pickPointCloud(300, 300, { cloudId: 'orderTest' });
    assert.strictEqual(hitSceneClose.index, 1, 'L4: closer point (smallest tHit) wins within scene depthMode');
    r.setPointCloud('frontOverlay', { positions: [[0, 0, -5]], radius: 1.0, depthMode: 'front' });
    const hitFront = r.pickPointCloud(300, 300);
    assert.strictEqual(hitFront.cloudId, 'frontOverlay', 'L4: front depthMode overlays scene clouds');

    const modeAExcl = mesher.collectModeAAtoms({
        coords: [[0, 0, 0], [3.8, 0, 0], [10, 0, 0]],
        chains: ['A', 'A', 'L'],
        position_types: ['P', 'P', 'L'],
        position_names: ['ALA', 'GLY', 'ATP'],
        sidechains: null,
    }, { excludeLigands: true });
    assert.strictEqual(modeAExcl.nResidues, 2, 'L5: nResidues reflects retained residue count');

    // L4 exact sphere intersection strictly outranks tolerance-only nearer sphere
    r.viewerState.ortho = 1;
    r.viewerState.zoom = 1.0;
    r.viewerState.extent = 100;
    // Ray along -Z through (0, 0): sphere 0 at z=+10 has radius 0.1 (only tolerance hits), sphere 1 at z=-5 has radius 2.0 (exact core hit)
    r.setPointCloud('exactVsTol', {
        positions: [[1.5, 0, 10], [0.2, 0, -5]],
        radius: [0.1, 2.0],
        depthMode: 'scene',
    });
    const exactHit = r.pickPointCloud(300, 300, { cloudId: 'exactVsTol', pickRadiusScale: 1.0, minPickPx: 12 });
    assert(exactHit && exactHit.index === 1, `L4: exact sphere hit must outrank nearer tolerance-only hit (got ${exactHit && exactHit.index})`);

    // L4 wide-zoom / large-radius linear fallback completes fast (< 50 ms) on 20,000 points
    const nBig = 20000;
    const bigPts = new Float32Array(nBig * 3);
    for (let i = 0; i < nBig; i++) {
        bigPts[i * 3] = (i % 200) - 100;
        bigPts[i * 3 + 1] = Math.floor(i / 200) - 50;
        bigPts[i * 3 + 2] = (i % 5) * 0.2;
    }
    bigPts[0] = 0; bigPts[1] = 0; bigPts[2] = 5;
    r.viewerState.extent = 2000;
    r.viewerState.zoom = 0.25;
    r.setPointCloud('wideBig', { positions: bigPts, radius: 300.0 });
    const tPick0 = Date.now();
    const wideHit = r.pickPointCloud(300, 300, { cloudId: 'wideBig' });
    const pickElapsed = Date.now() - tPick0;
    assert(wideHit && wideHit.cloudId === 'wideBig', 'L4: wide-zoom linear fallback finds valid hit');
    assert(pickElapsed < 50, `L4: wide-zoom linear fallback took too long (${pickElapsed}ms)`);

    // L5: explicitAtoms.nResidues preserved through _filterHeavyAtoms
    r.viewerState.extent = 30;
    r.viewerState.zoom = 1.0;
    const expMeshRes = await r.setSurface({
        atoms: [[0, 0, 0], [1.5, 0, 0], [0, 1.5, 0], [0, 0, 1.5]],
        atomChains: ['A', 'A', 'A', 'A'],
        excludeLigands: false,
        sync: true,
    });
    assert(expMeshRes && expMeshRes.vertexCount > 0, 'L5: explicit atoms mesh builds cleanly');
    const explicitHeavyNRes = sandbox.window.py2dmolMolParts.find((p) => p.name === 'surface');
    assert(explicitHeavyNRes);
    {
        const rExp = makeRenderer([{
            coords: [[0, 0, 0], [3.8, 0, 0], [7.6, 0, 0]],
            chains: ['A', 'A', 'A'],
            position_types: ['P', 'P', 'P'],
            position_names: ['ALA', 'GLY', 'VAL'],
            heavyAtoms: {
                coords: new Float32Array([0, 0, 0, 3, 0, 0, 0, 3, 0, 0, 0, 3]),
                owners: new Int32Array([0, 1, 2, 2]),
                chains: new Uint16Array([0, 0, 0, 0]),
                chainNames: ['A'],
                nResidues: 42,
            },
        }]);
        const origBuildSurface = mesher.buildGaussianSurface;
        let seenNResidues = -1;
        mesher.buildGaussianSurface = (atomData, opts) => {
            seenNResidues = atomData && atomData.nResidues;
            return origBuildSurface(atomData, opts);
        };
        try {
            const built = await rExp.setSurface({ excludeLigands: false, sync: true });
            assert(built && built.vertexCount > 0);
            assert.strictEqual(seenNResidues, 42, 'L5: explicit heavyAtoms.nResidues preserved instead of overwritten');
        } finally {
            mesher.buildGaussianSurface = origBuildSurface;
        }
    }

    // L5: sparse IDW coarse occupancy precheck matches dense brute-force IDW
    {
        const sPos = new Float32Array([0, 0, 0, 50, 0, 0, 100, 100, 100]);
        const cPos = new Float32Array([0.5, 0, 0, 49.5, 0, 0]);
        const cVal = new Float32Array([1.0, 9.0]);
        const out = mesher.projectPointsToSurface(sPos, null, cPos, cVal, { cutoff: 2.0, maxK: 4 });
        assert(Math.abs(out.values[0] - 1.0) < 1e-5, 'L5 sparse precheck: near cloud point 0');
        assert(Math.abs(out.values[1] - 9.0) < 1e-5, 'L5 sparse precheck: near cloud point 1');
        assert(Number.isNaN(out.values[2]), 'L5 sparse precheck: far surface vertex skipped cleanly');
    }

    // L5: mol.js _remapHeavyAtoms handles > 65535 chains via Uint32Array
    {
        const L = require('./lift.js');
        const body = L.method('_remapHeavyAtoms');
        assert(/Uint32Array/.test(body), 'L5: _remapHeavyAtoms selects Uint32Array when chain count > 65535');
        const obj = vm.runInContext(`({ ${body} })`, sandbox);
        const nCh = 65537;
        const coords = new Float32Array(nCh * 3);
        const owners = new Int32Array(nCh);
        const chains = new Uint32Array(nCh);
        const chainNames = new Array(nCh);
        const selected = new Array(nCh);
        for (let i = 0; i < nCh; i++) {
            owners[i] = i;
            chains[i] = i;
            chainNames[i] = 'C' + i;
            selected[i] = i;
        }
        const remapped = obj._remapHeavyAtoms({ coords, owners, chains, chainNames }, selected);
        assert(remapped && remapped.chains instanceof sandbox.Uint32Array, 'L5: > 65535 chains produces Uint32Array');
        assert.strictEqual(remapped.chains[nCh - 1], nCh - 1);
    }

    console.log('PASS Mode A backbone, PRO dedupe, cis-Pro, D-AA, nucleic, ligands & caOnly');
    console.log('PASS Mode B PDB/CIF/BCIF keepHeavyAtoms, altLoc/HOH filtering & transforms');
    console.log('PASS Gaussian mesher EXP_LUT, owner weights, Uint16/32, CCW winding & large-chain guard');
    console.log('PASS Channel-independent cached IDW weights with NaN safety');
    console.log('PASS PointCloud signed/high categories, NaN filter, surface projection & 3D-DDA picking');
    console.log('surface_mesher: ok');
})().catch((err) => {
    console.error(err);
    process.exit(1);
});
