// CPU micro-benchmark and geometric/AO/IDW parity harness for py2Dmol Surface Mesher.
//
// Run baseline or current timings:
//   node tests/surface_bench.js
// Save reference geometry/AO/IDW snapshot:
//   node tests/surface_bench.js --save-ref /tmp/py2dmol_surf_ref/cpu_ref.json
// Verify speedup + strict quality parity against saved reference:
//   node tests/surface_bench.js --check-ref /tmp/py2dmol_surf_ref/cpu_ref.json
// Machine-readable JSON output:
//   node tests/surface_bench.js --json
'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const zlib = require('zlib');
const { performance } = require('perf_hooks');

const ROOT = path.dirname(__dirname);

function collectHostMeta() {
    const cpus = os.cpus() || [];
    const cpuModel = cpus[0] && cpus[0].model ? String(cpus[0].model).trim() : os.arch();
    const cpuCount = cpus.length || (typeof os.availableParallelism === 'function' ? os.availableParallelism() : 0);
    return {
        hostname: os.hostname(),
        platform: os.platform(),
        arch: os.arch(),
        cpuModel,
        cpuCount,
        nodeVersion: process.version,
    };
}

function _nodeMajor(ver) {
    const m = /^v?(\d+)/.exec(String(ver || '').trim());
    return m ? m[1] : '';
}

function parseArgs(argv) {
    const out = { saveRef: null, saveSummary: null, checkRef: null, json: false, iters: 5, maxRegressionPct: null, strictHost: false };
    for (let i = 2; i < argv.length; i++) {
        const a = argv[i];
        if (a === '--save-ref' && i + 1 < argv.length) out.saveRef = argv[++i];
        else if (a === '--save-summary' && i + 1 < argv.length) out.saveSummary = argv[++i];
        else if (a === '--check-ref' && i + 1 < argv.length) out.checkRef = argv[++i];
        else if (a === '--max-regression-pct' && i + 1 < argv.length) out.maxRegressionPct = parseFloat(argv[++i]);
        else if (a === '--strict-host') out.strictHost = true;
        else if (a === '--json') out.json = true;
        else if (a === '--iters' && i + 1 < argv.length) out.iters = Math.max(1, parseInt(argv[++i], 10) || 5);
    }
    return out;
}

function loadMesher() {
    const src = fs.readFileSync(path.join(ROOT, 'src/surface/mesher.js'), 'utf8');
    // Execute inside the current V8 realm so TypedArray accesses avoid cross-realm deopts
    const fakeWindow = {};
    const factory = new Function('window', `${src}\nreturn window.py2dmolSurfaceMesher;`);
    return factory(fakeWindow);
}

function load1FblHeavyAtoms() {
    const cifPath = path.join(ROOT, 'examples/data/p2rank-1fbl/1fbl.cif.gz');
    const cifText = zlib.gunzipSync(fs.readFileSync(cifPath)).toString('utf8');
    const lines = cifText.split('\n');
    const coords = [];
    const owners = [];
    const chains = [];
    let resIdx = -1;
    let lastKey = '';
    for (let i = 0; i < lines.length; i++) {
        const line = lines[i];
        if (!line.startsWith('ATOM ')) continue;
        const p = line.trim().split(/\s+/);
        const x = parseFloat(p[10]);
        const y = parseFloat(p[11]);
        const z = parseFloat(p[12]);
        if (!Number.isFinite(x) || !Number.isFinite(y) || !Number.isFinite(z)) continue;
        const key = `${p[6]}:${p[8]}`;
        if (key !== lastKey) {
            lastKey = key;
            resIdx++;
        }
        coords.push(x, y, z);
        owners.push(resIdx);
        chains.push(0);
    }
    return {
        coords: new Float32Array(coords),
        owners: new Int32Array(owners),
        chains: new Uint16Array(chains),
        chainNames: ['A'],
        caOnly: false,
        nResidues: resIdx + 1,
    };
}

function makeComplex4x(mono, multiChain) {
    const n1 = mono.owners.length;
    const shifts = [[0, 0, 0], [36, 0, 0], [0, 36, 0], [36, 36, 0]];
    const coords = new Float32Array(n1 * 12);
    const owners = new Int32Array(n1 * 4);
    const chains = new Uint16Array(n1 * 4);
    for (let s = 0; s < 4; s++) {
        const [sx, sy, sz] = shifts[s];
        const off = s * n1;
        const rOff = s * mono.nResidues;
        for (let i = 0; i < n1; i++) {
            coords[(off + i) * 3] = mono.coords[i * 3] + sx;
            coords[(off + i) * 3 + 1] = mono.coords[i * 3 + 1] + sy;
            coords[(off + i) * 3 + 2] = mono.coords[i * 3 + 2] + sz;
            owners[off + i] = mono.owners[i] + rOff;
            chains[off + i] = multiChain ? s : 0;
        }
    }
    return {
        coords,
        owners,
        chains,
        chainNames: multiChain ? ['A', 'B', 'C', 'D'] : ['A'],
        caOnly: false,
        nResidues: mono.nResidues * 4,
    };
}

function load1FblSasPoints() {
    const csvPath = path.join(ROOT, 'examples/data/p2rank-1fbl/layers/core.csv.gz');
    const lines = zlib.gunzipSync(fs.readFileSync(csvPath)).toString('utf8').trim().split('\n');
    const n = lines.length - 1;
    const positions = new Float32Array(n * 3);
    const scores = new Float32Array(n);
    for (let i = 1; i < lines.length; i++) {
        const c = lines[i].split(',');
        const k = i - 1;
        positions[k * 3] = parseFloat(c[0]);
        positions[k * 3 + 1] = parseFloat(c[1]);
        positions[k * 3 + 2] = parseFloat(c[2]);
        scores[k] = parseFloat(c[3]);
    }
    return { positions, scores, count: n };
}

function decodeOct(ox, oy) {
    let nx = ox / 32767;
    let ny = oy / 32767;
    let nz = 1 - Math.abs(nx) - Math.abs(ny);
    if (nz < 0) {
        const ax = nx, ay = ny;
        nx = (1 - Math.abs(ay)) * (ax >= 0 ? 1 : -1);
        ny = (1 - Math.abs(ax)) * (ay >= 0 ? 1 : -1);
    }
    const l = Math.hypot(nx, ny, nz) || 1;
    return [nx / l, ny / l, nz / l];
}

function summarizeMesh(mesh) {
    const vc = mesh.vertexCount;
    const tc = mesh.triCount;
    const pos = mesh.positions;
    const enc = mesh.enclosure;
    const rid = mesh.resIds;
    const idx = mesh.indices;
    const nOct = mesh.normalsOct;

    let minX = Infinity, minY = Infinity, minZ = Infinity;
    let maxX = -Infinity, maxY = -Infinity, maxZ = -Infinity;
    let sumR = 0, sumG = 0, sumB = 0;
    let sumR2 = 0, sumG2 = 0, sumB2 = 0;
    let validRes = 0;
    for (let i = 0; i < vc; i++) {
        const p3 = i * 3;
        const x = pos[p3] + mesh.centre[0];
        const y = pos[p3 + 1] + mesh.centre[1];
        const z = pos[p3 + 2] + mesh.centre[2];
        if (x < minX) minX = x; if (x > maxX) maxX = x;
        if (y < minY) minY = y; if (y > maxY) maxY = y;
        if (z < minZ) minZ = z; if (z > maxZ) maxZ = z;
        const e4 = i * 4;
        const r = enc[e4], g = enc[e4 + 1], b = enc[e4 + 2];
        sumR += r; sumG += g; sumB += b;
        sumR2 += r * r; sumG2 += g * g; sumB2 += b * b;
        if (rid[i] >= 0) validRes++;
    }
    const meanR = sumR / vc, meanG = sumG / vc, meanB = sumB / vc;
    const stdR = Math.sqrt(Math.max(0, sumR2 / vc - meanR * meanR));
    const stdG = Math.sqrt(Math.max(0, sumG2 / vc - meanG * meanG));
    const stdB = Math.sqrt(Math.max(0, sumB2 / vc - meanB * meanB));

    const mul = vc + 1;
    const halfEdges = new Set();
    let ccwOk = 0;
    let vol6 = 0;
    for (let t = 0; t < tc; t++) {
        const a = idx[t * 3], b = idx[t * 3 + 1], c = idx[t * 3 + 2];
        halfEdges.add(a * mul + b);
        halfEdges.add(b * mul + c);
        halfEdges.add(c * mul + a);
        const a3 = a * 3, b3 = b * 3, c3 = c * 3;
        const ax = pos[a3], ay = pos[a3 + 1], az = pos[a3 + 2];
        const bx = pos[b3], by = pos[b3 + 1], bz = pos[b3 + 2];
        const cx = pos[c3], cy = pos[c3 + 1], cz = pos[c3 + 2];
        vol6 += ax * (by * cz - bz * cy)
              + ay * (bz * cx - bx * cz)
              + az * (bx * cy - by * cx);
        const ux = bx - ax, uy = by - ay, uz = bz - az;
        const vx = cx - ax, vy = cy - ay, vz = cz - az;
        const fx = uy * vz - uz * vy, fy = uz * vx - ux * vz, fz = ux * vy - uy * vx;
        const na = decodeOct(nOct[a * 2], nOct[a * 2 + 1]);
        const nb = decodeOct(nOct[b * 2], nOct[b * 2 + 1]);
        const nc = decodeOct(nOct[c * 2], nOct[c * 2 + 1]);
        const nx = na[0] + nb[0] + nc[0], ny = na[1] + nb[1] + nc[1], nz = na[2] + nb[2] + nc[2];
        if (fx * nx + fy * ny + fz * nz >= -1e-5) ccwOk++;
    }
    let openEdges = 0;
    for (let t = 0; t < tc; t++) {
        const a = idx[t * 3], b = idx[t * 3 + 1], c = idx[t * 3 + 2];
        if (!halfEdges.has(b * mul + a)) openEdges++;
        if (!halfEdges.has(c * mul + b)) openEdges++;
        if (!halfEdges.has(a * mul + c)) openEdges++;
    }

    // Deterministic vertex stride sample for fast geometric/normal/AO parity comparison
    const sampleStep = Math.max(1, Math.floor(vc / 600));
    const samples = [];
    for (let i = 0; i < vc; i += sampleStep) {
        const p3 = i * 3, e4 = i * 4, o2 = i * 2;
        const n = decodeOct(nOct[o2], nOct[o2 + 1]);
        samples.push([
            +(pos[p3] + mesh.centre[0]).toFixed(5),
            +(pos[p3 + 1] + mesh.centre[1]).toFixed(5),
            +(pos[p3 + 2] + mesh.centre[2]).toFixed(5),
            +n[0].toFixed(4), +n[1].toFixed(4), +n[2].toFixed(4),
            enc[e4], enc[e4 + 1], enc[e4 + 2], rid[i],
        ]);
    }

    return {
        vertexCount: vc,
        triCount: tc,
        centre: mesh.centre.map((v) => +v.toFixed(6)),
        radius: +mesh.radius.toFixed(6),
        bbox: [+minX.toFixed(4), +minY.toFixed(4), +minZ.toFixed(4), +maxX.toFixed(4), +maxY.toFixed(4), +maxZ.toFixed(4)],
        aoMean: [+meanR.toFixed(3), +meanG.toFixed(3), +meanB.toFixed(3)],
        aoStd: [+stdR.toFixed(3), +stdG.toFixed(3), +stdB.toFixed(3)],
        validResPct: +((100 * validRes) / vc).toFixed(2),
        openEdges,
        signedVolume: +(vol6 / 6).toFixed(1),
        ccwPct: +((100 * ccwOk) / tc).toFixed(3),
        samplePosB64: Buffer.from(pos.buffer, pos.byteOffset, pos.byteLength).toString('base64'),
        samples,
    };
}

function measureMeshSurfaceDistance(curMesh, refMeshSum) {
    // Compare bidirectional sample-to-reference-vertex distance using simple cell hash over ref positions
    const refBuf = Buffer.from(refMeshSum.samplePosB64, 'base64');
    const refPos = new Float32Array(refBuf.buffer, refBuf.byteOffset, refBuf.byteLength / 4);
    const refN = (refPos.length / 3) | 0;
    const cell = 2.0;
    const inv = 1 / cell;
    const grid = new Map();
    const rcx = refMeshSum.centre[0], rcy = refMeshSum.centre[1], rcz = refMeshSum.centre[2];
    const kOf = (ix, iy, iz) => ((ix + 4096) * 8192 + (iy + 4096)) * 8192 + (iz + 4096);
    for (let i = 0; i < refN; i++) {
        const o = i * 3;
        const x = refPos[o] + rcx, y = refPos[o + 1] + rcy, z = refPos[o + 2] + rcz;
        const k = kOf(Math.floor(x * inv), Math.floor(y * inv), Math.floor(z * inv));
        let a = grid.get(k);
        if (!a) { a = []; grid.set(k, a); }
        a.push(i);
    }
    const curPos = curMesh.positions;
    const vc = curMesh.vertexCount;
    const ccx = curMesh.centre[0], ccy = curMesh.centre[1], ccz = curMesh.centre[2];
    const step = Math.max(1, Math.floor(vc / 1500));
    let sumD = 0, maxD = 0, cnt = 0;
    for (let i = 0; i < vc; i += step) {
        const o = i * 3;
        const x = curPos[o] + ccx, y = curPos[o + 1] + ccy, z = curPos[o + 2] + ccz;
        const ci = Math.floor(x * inv), cj = Math.floor(y * inv), ck = Math.floor(z * inv);
        let best2 = Infinity;
        for (let dz = -1; dz <= 1; dz++) {
            for (let dy = -1; dy <= 1; dy++) {
                for (let dx = -1; dx <= 1; dx++) {
                    const arr = grid.get(kOf(ci + dx, cj + dy, ck + dz));
                    if (!arr) continue;
                    for (let m = 0; m < arr.length; m++) {
                        const r3 = arr[m] * 3;
                        const px = refPos[r3] + rcx - x;
                        const py = refPos[r3 + 1] + rcy - y;
                        const pz = refPos[r3 + 2] + rcz - z;
                        const d2 = px * px + py * py + pz * pz;
                        if (d2 < best2) best2 = d2;
                    }
                }
            }
        }
        const d = Math.sqrt(best2);
        sumD += d;
        if (d > maxD) maxD = d;
        cnt++;
    }
    return { meanDistA: cnt ? sumD / cnt : 0, maxDistA: maxD };
}

function summarizeIdw(values) {
    let finite = 0, nanCount = 0;
    let sum = 0, sum2 = 0, min = Infinity, max = -Infinity;
    for (let i = 0; i < values.length; i++) {
        const v = values[i];
        if (Number.isFinite(v)) {
            finite++;
            sum += v;
            sum2 += v * v;
            if (v < min) min = v;
            if (v > max) max = v;
        } else {
            nanCount++;
        }
    }
    const mean = finite ? sum / finite : 0;
    const variance = finite ? Math.max(0, sum2 / finite - mean * mean) : 0;
    const std = Math.sqrt(variance);
    return {
        length: values.length,
        finiteCount: finite,
        nanCount,
        mean: +mean.toFixed(7),
        std: +std.toFixed(7),
        min: finite ? +min.toFixed(7) : 0,
        max: finite ? +max.toFixed(7) : 0,
        valuesB64: Buffer.from(values.buffer, values.byteOffset, values.byteLength).toString('base64'),
    };
}

function compareIdw(curValues, refSum) {
    if (!refSum.valuesB64) {
        const curSum = summarizeIdw(curValues);
        const meanDiff = Math.abs(curSum.mean - (refSum.mean || 0));
        const maxDiff = Math.max(
            meanDiff,
            Math.abs(curSum.std - (refSum.std || 0)),
            Math.abs(curSum.min - (refSum.min || 0)),
            Math.abs(curSum.max - (refSum.max || 0))
        );
        return {
            lenDiff: Math.abs(curValues.length - (refSum.length || 0)),
            nanMismatch: Math.abs(curSum.nanCount - (refSum.nanCount || 0)),
            maxDiff,
            meanDiff,
        };
    }
    const buf = Buffer.from(refSum.valuesB64, 'base64');
    const refVals = new Float32Array(buf.buffer, buf.byteOffset, buf.byteLength / 4);
    const n = Math.min(curValues.length, refVals.length);
    let maxDiff = 0, sumDiff = 0, compared = 0, mismatches = 0;
    for (let i = 0; i < n; i++) {
        const a = curValues[i], b = refVals[i];
        const af = Number.isFinite(a), bf = Number.isFinite(b);
        if (af !== bf) {
            mismatches++;
            continue;
        }
        if (!af) continue;
        const d = Math.abs(a - b);
        if (d > maxDiff) maxDiff = d;
        sumDiff += d;
        compared++;
    }
    return {
        lenDiff: Math.abs(curValues.length - refVals.length),
        nanMismatch: mismatches,
        maxDiff,
        meanDiff: compared ? sumDiff / compared : 0,
    };
}

function benchCase(fn, iters) {
    fn(); // warmup
    const times = [];
    let lastRes = null;
    for (let i = 0; i < iters; i++) {
        const t0 = performance.now();
        lastRes = fn();
        times.push(performance.now() - t0);
    }
    times.sort((a, b) => a - b);
    const med = times[Math.floor(times.length / 2)];
    const mean = times.reduce((a, b) => a + b, 0) / times.length;
    return {
        medianMs: +med.toFixed(2),
        minMs: +times[0].toFixed(2),
        meanMs: +mean.toFixed(2),
        result: lastRes,
    };
}

function main() {
    const args = parseArgs(process.argv);
    const curHost = collectHostMeta();
    const mesher = loadMesher();
    const mono = load1FblHeavyAtoms();
    const large1 = makeComplex4x(mono, false);
    const large4 = makeComplex4x(mono, true);
    const sas = load1FblSasPoints();

    let refData = null;
    if (args.checkRef) {
        refData = JSON.parse(fs.readFileSync(args.checkRef, 'utf8'));
    }

    const cases = {};
    const refOut = { version: 1, host: curHost, cases: {}, idw: {} };

    const meshWorkloads = [
        ['1fbl_coarse', () => mesher.buildGaussianSurface(mono, { sigma: 2.3, iso: 0.9, spacing: 1.45 })],
        ['1fbl_standard', () => mesher.buildGaussianSurface(mono, { sigma: 1.9, iso: 1.0, spacing: 1.1 })],
        ['1fbl_detailed', () => mesher.buildGaussianSurface(mono, { sigma: 1.55, iso: 1.05, spacing: 0.85 })],
        ['1fbl_sas_softprobe', () => mesher.buildGaussianSurface(mono, { sigma: 2.05, iso: 0.72, spacing: 1.0, softProbe: true })],
        ['large12k_1chain_std', () => mesher.buildGaussianSurface(large1, { sigma: 1.9, iso: 1.0, spacing: 1.1 })],
        ['large12k_4chain_std', () => mesher.buildGaussianSurface(large4, { sigma: 1.9, iso: 1.0, spacing: 1.1 })],
        ['isosurface_1fbl_sas', () => mesher.buildScalarFieldIsosurface({ points: sas.positions, values: sas.scores, iso: 0.25, spacing: 1.1 })],
    ];

    let stdMesh = null;
    for (const [name, fn] of meshWorkloads) {
        const b = benchCase(fn, name.startsWith('large') ? Math.max(3, Math.min(args.iters, 4)) : args.iters);
        const mesh = b.result;
        if (name === '1fbl_standard') stdMesh = mesh;
        const summary = summarizeMesh(mesh);
        const entry = {
            medianMs: b.medianMs,
            minMs: b.minMs,
            meanMs: b.meanMs,
            vertexCount: summary.vertexCount,
            triCount: summary.triCount,
            openEdges: summary.openEdges,
            signedVolume: summary.signedVolume,
            ccwPct: summary.ccwPct,
            aoMean: summary.aoMean,
        };
        if (refData && refData.cases && refData.cases[name]) {
            const ref = refData.cases[name];
            const dist = ref.samplePosB64 ? measureMeshSurfaceDistance(mesh, ref) : { meanDistA: 0, maxDistA: 0 };
            const vDriftPct = (100 * Math.abs(summary.vertexCount - ref.vertexCount)) / Math.max(1, ref.vertexCount);
            const tDriftPct = (100 * Math.abs(summary.triCount - ref.triCount)) / Math.max(1, ref.triCount);
            const ctrDrift = Math.hypot(
                summary.centre[0] - ref.centre[0],
                summary.centre[1] - ref.centre[1],
                summary.centre[2] - ref.centre[2]
            );
            const radDrift = Math.abs(summary.radius - ref.radius);
            const aoDrift = Math.max(
                Math.abs(summary.aoMean[0] - ref.aoMean[0]),
                Math.abs(summary.aoMean[1] - ref.aoMean[1]),
                Math.abs(summary.aoMean[2] - ref.aoMean[2])
            );
            const speedup = +(ref.medianMs / Math.max(0.01, b.medianMs)).toFixed(2);
            entry.parity = {
                speedupX: speedup,
                refMedianMs: ref.medianMs,
                vDriftPct: +vDriftPct.toFixed(4),
                tDriftPct: +tDriftPct.toFixed(4),
                centreDrift: +ctrDrift.toFixed(5),
                radiusDrift: +radDrift.toFixed(5),
                aoMeanMaxDrift: +aoDrift.toFixed(3),
                meanSurfDistA: +dist.meanDistA.toFixed(5),
                maxSurfDistA: +dist.maxDistA.toFixed(5),
            };
        }
        cases[name] = entry;
        if (args.saveRef || args.saveSummary) {
            refOut.cases[name] = Object.assign({ medianMs: b.medianMs }, summary);
        }
    }

    // IDW Cold & Warm benchmarks on fixed reference stdMesh (when checking parity) or freshly built stdMesh
    let idwPos = stdMesh.positions;
    let idwCentre = stdMesh.centre;
    if (refData && refData.cases && refData.cases['1fbl_standard'] && refData.cases['1fbl_standard'].samplePosB64) {
        const refBuf = Buffer.from(refData.cases['1fbl_standard'].samplePosB64, 'base64');
        idwPos = new Float32Array(refBuf.length / 4);
        new Uint8Array(idwPos.buffer).set(refBuf);
        idwCentre = refData.cases['1fbl_standard'].centre;
    }
    let coldProj = null;
    const bCold = benchCase(() => {
        coldProj = mesher.projectPointsToSurface(idwPos, idwCentre, sas.positions, sas.scores, { returnWeights: true });
        return coldProj;
    }, args.iters);
    const cachedW = coldProj.weights;
    let warmProj = null;
    const bWarm = benchCase(() => {
        warmProj = mesher.projectPointsToSurface(idwPos, idwCentre, null, sas.scores, { weights: cachedW });
        return warmProj;
    }, Math.max(args.iters, 10));

    const coldSum = summarizeIdw(coldProj.values);
    const warmSum = summarizeIdw(warmProj.values);
    let maxCW = 0;
    for (let i = 0; i < coldProj.values.length; i++) {
        const a = coldProj.values[i], b = warmProj.values[i];
        if (Number.isFinite(a) && Number.isFinite(b)) {
            const d = Math.abs(a - b);
            if (d > maxCW) maxCW = d;
        }
    }

    const idwColdEntry = {
        medianMs: bCold.medianMs,
        minMs: bCold.minMs,
        finiteCount: coldSum.finiteCount,
        nanCount: coldSum.nanCount,
        coldWarmMaxDiff: +maxCW.toExponential(2),
    };
    const idwWarmEntry = {
        medianMs: bWarm.medianMs,
        minMs: bWarm.minMs,
        finiteCount: warmSum.finiteCount,
        nanCount: warmSum.nanCount,
    };

    if (refData && refData.idw) {
        if (refData.idw.cold) {
            const cmp = compareIdw(coldProj.values, refData.idw.cold);
            idwColdEntry.parity = Object.assign({
                refMedianMs: refData.idw.cold.medianMs,
                speedupX: +(refData.idw.cold.medianMs / Math.max(0.01, bCold.medianMs)).toFixed(2),
            }, cmp);
        }
        if (refData.idw.warm) {
            const cmp = compareIdw(warmProj.values, refData.idw.warm);
            idwWarmEntry.parity = Object.assign({
                refMedianMs: refData.idw.warm.medianMs,
                speedupX: +(refData.idw.warm.medianMs / Math.max(0.01, bWarm.medianMs)).toFixed(2),
            }, cmp);
        }
    }
    cases.idw_cold_1fbl = idwColdEntry;
    cases.idw_warm_1fbl = idwWarmEntry;

    if (args.saveRef) {
        refOut.idw.cold = Object.assign({ medianMs: bCold.medianMs }, coldSum);
        refOut.idw.warm = Object.assign({ medianMs: bWarm.medianMs }, warmSum);
        fs.mkdirSync(path.dirname(args.saveRef), { recursive: true });
        fs.writeFileSync(args.saveRef, JSON.stringify(refOut));
    }
    if (args.saveSummary) {
        const stripMesh = (m) => {
            const copy = Object.assign({}, m);
            delete copy.samplePosB64;
            delete copy.samples;
            return copy;
        };
        const stripIdw = (x) => {
            const copy = Object.assign({}, x);
            delete copy.valuesB64;
            return copy;
        };
        const sumOut = {
            version: 1,
            kind: 'summary',
            host: curHost,
            cases: Object.fromEntries(Object.entries(refOut.cases).map(([k, v]) => [k, stripMesh(v)])),
            idw: {
                cold: stripIdw(Object.assign({ medianMs: bCold.medianMs }, coldSum)),
                warm: stripIdw(Object.assign({ medianMs: bWarm.medianMs }, warmSum)),
            },
        };
        fs.mkdirSync(path.dirname(args.saveSummary), { recursive: true });
        fs.writeFileSync(args.saveSummary, JSON.stringify(sumOut, null, 2) + '\n');
    }

    let hostMismatch = false;
    let nodeMajorMismatch = false;
    const warnings = [];
    if (refData && refData.host) {
        if (refData.host.cpuModel && curHost.cpuModel && refData.host.cpuModel !== curHost.cpuModel) {
            hostMismatch = true;
        }
        const curMaj = _nodeMajor(curHost.nodeVersion);
        const refMaj = _nodeMajor(refData.host.nodeVersion);
        if (curMaj && refMaj && curMaj !== refMaj) {
            nodeMajorMismatch = true;
        }
        if (hostMismatch && !args.strictHost) {
            warnings.push(
                `Cross-host CPU baseline mismatch: current '${curHost.cpuModel}' vs baseline '${refData.host.cpuModel}' - skipping timing guard (geometry/IDW parity still enforced; pass --strict-host to force)`
            );
        } else if (!hostMismatch && nodeMajorMismatch) {
            warnings.push(
                `Node.js major version mismatch against CPU baseline: current '${curHost.nodeVersion}' vs baseline '${refData.host.nodeVersion}' (timing guard still active)`
            );
        } else if (hostMismatch && args.strictHost) {
            warnings.push(
                `Cross-host CPU baseline mismatch: current '${curHost.cpuModel}' vs baseline '${refData.host.cpuModel}' (--strict-host active)`
            );
        }
    }

    const enforceTiming = !(hostMismatch && !args.strictHost);

    let parityFailed = false;
    const failures = [];
    for (const [name, c] of Object.entries(cases)) {
        if (c.openEdges !== undefined && c.openEdges > 0) {
            parityFailed = true;
            failures.push(`${name}: openEdges=${c.openEdges} > 0`);
        }
        if (c.signedVolume !== undefined && !(c.signedVolume > 0)) {
            parityFailed = true;
            failures.push(`${name}: signedVolume=${c.signedVolume} <= 0`);
        }
        if (c.ccwPct !== undefined && c.ccwPct < 99.5) {
            parityFailed = true;
            failures.push(`${name}: ccwPct=${c.ccwPct} < 99.5`);
        }
        if (!c.parity) continue;
        const p = c.parity;
        if (enforceTiming && args.maxRegressionPct !== null && Number.isFinite(args.maxRegressionPct) && p.refMedianMs > 0) {
            const limit = p.refMedianMs * (1 + args.maxRegressionPct / 100);
            if (c.medianMs > limit && (c.medianMs - p.refMedianMs) > 0.5) {
                parityFailed = true;
                failures.push(`${name}: timing regression ${c.medianMs}ms > ${p.refMedianMs}ms (+${args.maxRegressionPct}%)`);
            }
        }
        if (p.vDriftPct !== undefined) {
            if (p.vDriftPct > 0.5) { parityFailed = true; failures.push(`${name}: vDriftPct=${p.vDriftPct}% > 0.5%`); }
            if (p.centreDrift > 2e-3) { parityFailed = true; failures.push(`${name}: centreDrift=${p.centreDrift} > 2e-3`); }
            if (p.radiusDrift > 2e-3) { parityFailed = true; failures.push(`${name}: radiusDrift=${p.radiusDrift} > 2e-3`); }
            if (p.aoMeanMaxDrift > 1.0) { parityFailed = true; failures.push(`${name}: aoMeanMaxDrift=${p.aoMeanMaxDrift} > 1.0`); }
            if (p.meanSurfDistA > 2e-3) { parityFailed = true; failures.push(`${name}: meanSurfDistA=${p.meanSurfDistA} > 2e-3`); }
        } else {
            if (p.lenDiff > 0 || p.nanMismatch > 0 || p.maxDiff > 1e-5 || p.meanDiff > 1e-6) {
                parityFailed = true;
                failures.push(`${name}: IDW diff failed (${JSON.stringify(p)})`);
            }
        }
    }

    if (args.json) {
        console.log(JSON.stringify({ host: curHost, hostMismatch, warnings, cases, parityFailed, failures }, null, 2));
    } else {
        console.log(`1FBL heavy atoms: ${mono.owners.length} (${mono.nResidues} res), SAS points: ${sas.count}`);
        for (const [name, c] of Object.entries(cases)) {
            const p = c.parity;
            const speedStr = p ? `  (ref=${p.refMedianMs}ms, ${p.speedupX}x)` : '';
            const extra = c.vertexCount !== undefined
                ? `V=${c.vertexCount} T=${c.triCount} open=${c.openEdges} CCW=${c.ccwPct}%`
                : `finite=${c.finiteCount}`;
            console.log(`${name.padEnd(24)} med=${String(c.medianMs).padStart(7)}ms  min=${String(c.minMs).padStart(7)}ms  ${extra}${speedStr}`);
            if (p && p.vDriftPct !== undefined) {
                console.log(`   parity: vDrift=${p.vDriftPct}% ctr=${p.centreDrift} ao=${p.aoMeanMaxDrift}/255 surfDist=${p.meanSurfDistA}A`);
            } else if (p) {
                console.log(`   parity: maxDiff=${p.maxDiff.toExponential(2)} meanDiff=${p.meanDiff.toExponential(2)} nanMismatch=${p.nanMismatch}`);
            }
        }
        for (const w of warnings) console.log(`WARNING: ${w}`);
        if (args.saveRef) console.log(`Saved reference snapshot to ${args.saveRef}`);
        if (args.saveSummary) console.log(`Saved summary baseline to ${args.saveSummary}`);
        if (args.checkRef) console.log(parityFailed ? `PARITY FAILED:\n  ${failures.join('\n  ')}` : 'PARITY OK');
    }

    if (parityFailed) process.exit(1);
}

main();
