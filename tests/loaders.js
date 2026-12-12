'use strict';
// ============================================================================
// tests/loaders.js
// -------------------------------
// THE TWO LOADERS, FIELD BY FIELD.
//
// py2Dmol parses a structure in two places. framesFromText, behind show(),
// parses on the main thread: upstream's CIF converter with the fork's
// BinaryCIF reader in front of it. framesFromTextAsync, behind showAsync(),
// hands the file to the worker pool, and the worker is a complete second
// parser - its own CIF reader, assembly code, link resolution and side-chain
// builder - shipped as a string, so it shares no code with the first. Nothing
// but a comparison keeps the two answers the same, and a host that picks the
// loader by payload size shows a different structure on either side of its
// threshold whenever they are not.
//
// So this runs both loaders from a BUILT bundle on the same input, in a Node
// vm realm whose Worker runs the pool's blob in a realm of its own (the mock
// tests/worker_pool.js uses), and compares every field of every frame. The
// worker must not fall back to the main thread, or the comparison would be of
// the main thread with itself.
//
//   node tests/loaders.js               every fixture, both option sets
//   node tests/loaders.js --fast        1FBL and 1BBH only: the fast gate's share
//   node tests/loaders.js --only 4HHB   one fixture (may be repeated)
//   node tests/loaders.js --bundle F    another bundle (default: the committed
//                                       py2Dmol.embed.min.js)
//   node tests/loaders.js --sources     the loose sources instead of a bundle
//   node tests/loaders.js --verbose     every check, not only the failures
//   node tests/loaders.js --workers N   processes to run in (default: cores - 2)
//
// WHAT MAY DIFFER is representation, and only this:
//   - the worker's packed coordinates (`coordsFlat`, and `coords` materialised
//     from them), which must hold the same numbers;
//   - `atomIdToIndex` on the main thread only;
//   - `pae` and `bonds` as null in the worker where the main thread has none;
//   - an all-blank element list in the worker where the main thread has none;
//   - a `bonds` list the renderer completes to the same drawn set, because the
//     renderer fills in ligand bonds by distance wherever the list does not
//     describe a ligand, and that is decided by fillLigandBonds in
//     src/io/bonds.js, which this calls exactly as core/mol.js does;
//   - pLDDT values that agree to 0.001;
//   - an empty string against null for a ligand atom's name in a link.
// Everything else must match, or carry a row in EXPECTED_FAILURES naming the
// packet that fixes it. A marked check that passes fails the run, so a fix
// cannot leave its marker behind; the fixing packet deletes the row.
//
// THE FIXTURES are tests/fixtures/loaders/*.gz, checked against SHA256SUMS
// (the digests are of the uncompressed files) before anything runs. 1fbl.cif
// is examples/data/p2rank-1fbl/1fbl.cif.gz uncompressed; the other CIFs are
// files.rcsb.org/download/<ID>.cif and the BinaryCIFs models.rcsb.org/<id>.bcif,
// fetched on 2026-12-11. All but 4hhb.bcif match the digests recorded with the
// loader comparison of 2026-12-10.
// ============================================================================

const fs = require('fs');
const os = require('os');
const path = require('path');
const vm = require('vm');
const zlib = require('zlib');
const crypto = require('crypto');
const { spawn } = require('child_process');

const ROOT = path.dirname(__dirname);
const FIXTURE_DIR = path.join(__dirname, 'fixtures', 'loaders');
const DEFAULT_BUNDLE = path.join(ROOT, 'py2Dmol', 'resources', 'bundles', 'py2Dmol.embed.min.js');
const CASE_TIMEOUT_MS = 120000;

// The loose sources the loaders and the ligand rule live in, for --sources.
const SOURCES = [
    'src/io/math.js', 'src/io/sidechains.js', 'src/io/bonds.js', 'src/io/bcif.js',
    'src/io/parse.js', 'src/io/parse_bcif.js', 'src/surface/mesher.js',
    'src/core/objstate.js', 'src/cartoon/geom.js', 'src/io/worker_pool.js',
    'src/parts/embed.js',
];

const FIXTURES = {
    '1FBL': { file: '1fbl', formats: ['cif', 'bcif'] },
    '1BBH': { file: '1bbh', formats: ['cif', 'bcif'] },
    '4HHB': { file: '4hhb', formats: ['cif', 'bcif'] },
    '4INS': { file: '4ins', formats: ['cif', 'bcif'] },
    '1A09': { file: '1a09', formats: ['cif'] },
    '3PTB': { file: '3ptb', formats: ['cif'] },
};
// Between them these two cover four of the six rows the loaders disagree on
// (the assembly, copy names, links and ligand bonds, plus both disulfide
// rows), which is what the fast gate can afford.
const FAST = ['1FBL', '1BBH'];

const OPTION_SETS = { default: {}, asym: { biounit: false } };

// WHAT THE MAIN THREAD'S FRAME HOLDS, the reference the worker is compared
// with (Q3: the main thread's ligand bonds, `A|2` copy names, no `metalc`).
// `positions` must hold on BOTH threads; the rest are read off the main
// thread's frame and the worker must then agree with it.
//   copyNames   chain names the assembly's copies must carry
//   links       covalentLinks rows (a covalent bond to a non-polymer partner)
//   drawn       bonds the renderer draws: the list plus what it fills in
//   disulfides  declared disulfide pairs (0: no declaration, so distance)
const EXPECTED = {
    '1FBL': {
        default: { positions: 800, copyNames: ['A|2'], links: 0, drawn: 54, disulfides: 2 },
        asym: { positions: 400, copyNames: [], links: 0, drawn: 27, disulfides: 1 },
    },
    '1BBH': { '*': { positions: 348, copyNames: [], links: 4, drawn: 100, disulfides: 0 } },
    '4HHB': { '*': { positions: 748, copyNames: [], links: 0, drawn: 200, disulfides: 0 } },
    '4INS': {
        // The assembly keeps one of the two dimers, so some disulfide records
        // lose their partner and the converter drops the whole declaration.
        default: { positions: 52, copyNames: [], links: 0, drawn: 0, disulfides: 0 },
        asym: { positions: 104, copyNames: [], links: 0, drawn: 0, disulfides: 6 },
    },
    '1A09': { '*': { positions: 290, copyNames: [], links: 2, drawn: 82, disulfides: 0 } },
    '3PTB': { '*': { positions: 233, copyNames: [], links: 0, drawn: 9, disulfides: 6 } },
};

// Every fixture and option set must match with zero expected failures.
const EXPECTED_FAILURES = [];

// ---------------------------------------------------------------------------
// The realm: a bundle (or the sources) over a stub page, with a Worker that
// runs the pool's blob in a vm realm of its own and passes messages the way
// tests/worker_pool.js's mock does - typed arrays copied on the way in, the
// transferred buffers neutered.
// ---------------------------------------------------------------------------
function makeRealm(bundlePath, useSources) {
    const logs = [];
    const replies = [];
    const ctx = {
        console: {
            log() {},
            info() {},
            debug() {},
            warn: (...a) => logs.push('warn: ' + a.join(' ')),
            error: (...a) => logs.push('error: ' + a.join(' ')),
        },
        Math, Number, String, Array, Object, Boolean, RegExp, Error, TypeError, RangeError,
        Set, Map, WeakMap, WeakSet, Symbol, Date,
        Uint8Array, Int8Array, Uint16Array, Int16Array, Uint32Array, Int32Array,
        Float32Array, Float64Array, Uint8ClampedArray, ArrayBuffer, DataView, Promise, JSON,
        TextDecoder, TextEncoder,
        setTimeout, clearTimeout, setInterval, clearInterval, queueMicrotask,
        performance: { now: () => Number(process.hrtime.bigint()) / 1e6 },
        navigator: { hardwareConcurrency: 4, userAgent: 'node' },
        document: {
            createElement: () => ({
                getContext: () => null, style: {}, appendChild() {}, setAttribute() {},
                width: 0, height: 0,
            }),
            addEventListener() {}, removeEventListener() {}, dispatchEvent() {},
            querySelector: () => null, querySelectorAll: () => [], getElementById: () => null,
            body: { appendChild() {} }, head: { appendChild() {} },
            currentScript: { src: '' },
        },
        Blob: function Blob(parts, opts) { this.parts = parts; this.type = opts && opts.type; },
        URL: Object.assign(function URL() {}, {
            _n: 0,
            createObjectURL(blob) { this._last = blob; return 'blob:mock/' + (++this._n); },
            revokeObjectURL() {},
        }),
        Event: function Event() {},
        CustomEvent: function CustomEvent() {},
        addEventListener() {}, removeEventListener() {}, dispatchEvent() {},
        requestAnimationFrame: (f) => setTimeout(f, 0),
    };
    ctx.window = ctx;
    ctx.self = ctx;
    ctx.globalThis = ctx;
    ctx.Worker = function MockWorker() {
        const wSelf = this;
        const blob = ctx.URL._last;
        const src = (blob && blob.parts) ? blob.parts.join('') : '';
        wSelf.onmessage = null;
        wSelf.onerror = null;
        wSelf.terminate = () => { wSelf._dead = true; };
        const realm = {
            Math, Number, String, Array, Object, Boolean, RegExp, Error, TypeError, RangeError,
            Set, Map, Uint8Array, Int8Array, Uint16Array, Int16Array, Uint32Array, Int32Array,
            Float32Array, Float64Array, ArrayBuffer, DataView, JSON, TextDecoder,
            postMessage(msg, transferList) {
                if (wSelf._dead) return;
                if (Array.isArray(transferList)) {
                    for (const ab of transferList) {
                        if (ab && typeof ab.byteLength === 'number') {
                            try { Object.defineProperty(ab, 'byteLength', { value: 0 }); } catch (_) { /* frozen */ }
                        }
                    }
                }
                replies.push({
                    ok: !!(msg && msg.ok),
                    needMainThread: !!(msg && msg.needMainThread),
                    reason: (msg && msg.reason) || null,
                });
                if (wSelf.onmessage) wSelf.onmessage({ data: msg });
            },
        };
        realm.self = realm;
        vm.runInNewContext(src, realm, { filename: 'worker-blob.js' });
        wSelf.postMessage = (msg, transferList) => {
            if (wSelf._dead) return;
            const transferred = Array.isArray(transferList) ? transferList.slice() : [];
            const clone = (v) => {
                if (ArrayBuffer.isView(v)) {
                    const copy = new v.constructor(v.length);
                    copy.set(v);
                    if (transferred.includes(v.buffer)) {
                        try { Object.defineProperty(v.buffer, 'byteLength', { value: 0 }); } catch (_) { /* frozen */ }
                    }
                    return copy;
                }
                if (v && typeof v === 'object' && !Array.isArray(v)) {
                    const o = {};
                    for (const k of Object.keys(v)) o[k] = clone(v[k]);
                    return o;
                }
                return v;
            };
            const data = clone(msg);
            setTimeout(() => {
                if (!wSelf._dead && typeof realm.onmessage === 'function') realm.onmessage({ data });
            }, 0);
        };
    };
    vm.createContext(ctx);
    if (useSources) {
        for (const rel of SOURCES) {
            vm.runInContext(fs.readFileSync(path.join(ROOT, rel), 'utf8'), ctx, { filename: rel });
        }
    } else {
        vm.runInContext(fs.readFileSync(bundlePath, 'utf8'), ctx, { filename: path.basename(bundlePath) });
    }
    return { ctx, logs, replies };
}

// The renderer's ligand rule, from the realm under test. A bundle built before
// the rule moved into src/io/bonds.js does not carry these, and then they are
// taken from that file in a realm of their own, which is the same rule
// (core/mol.js calls nothing else) and is said so in the report.
function ligandRuleFrom(ctx) {
    const get = (name) => vm.runInContext('typeof ' + name + ' === "function" ? ' + name + ' : null', ctx);
    const groups = get('ligandGroupsForFrame');
    if (!groups) throw new Error('the realm has no ligandGroupsForFrame (src/core/objstate.js)');
    let fill = get('fillLigandBonds');
    let rule = get('ligandBondRule');
    let source = 'the realm under test';
    if (!fill || !rule) {
        const side = {};
        vm.createContext(side);
        vm.runInContext(fs.readFileSync(path.join(ROOT, 'src/io/bonds.js'), 'utf8'), side,
            { filename: 'src/io/bonds.js' });
        fill = vm.runInContext('fillLigandBonds', side);
        rule = vm.runInContext('ligandBondRule', side);
        source = 'src/io/bonds.js (the bundle predates the shared rule)';
    }
    return { groups, fill, rule, source };
}

// ---------------------------------------------------------------------------
// Comparison helpers. Frames come out of other realms, so nothing here asks
// `instanceof`: Array.isArray, ArrayBuffer.isView and typeof work across them.
// ---------------------------------------------------------------------------
const isMap = (v) => !!v && typeof v === 'object' && typeof v.get === 'function'
    && typeof v.size === 'number';
const isList = (v) => Array.isArray(v) || ArrayBuffer.isView(v);
const describe = (v) => {
    if (v === undefined) return 'absent';
    if (v === null) return 'null';
    if (ArrayBuffer.isView(v)) return v.constructor.name + '(' + v.length + ')';
    if (Array.isArray(v)) return 'Array(' + v.length + ')';
    if (isMap(v)) return 'Map(' + v.size + ')';
    if (typeof v === 'object') return '{' + Object.keys(v).join(',') + '}';
    return JSON.stringify(v);
};
const show = (v) => {
    const s = JSON.stringify(isList(v) ? Array.from(v) : v);
    return (s === undefined) ? String(v) : (s.length > 80 ? s.slice(0, 77) + '...' : s);
};

// The first difference between two values, as a sentence, or null.
function difference(a, b, tol, where) {
    const at = where || '';
    if (typeof a === 'number' && typeof b === 'number') {
        if (a === b || (Number.isNaN(a) && Number.isNaN(b))) return null;
        if (tol > 0 && Math.abs(a - b) <= tol) return null;
        return at + ': ' + a + ' against ' + b;
    }
    if (isList(a) && isList(b)) {
        if (a.length !== b.length) return at + ': length ' + a.length + ' against ' + b.length;
        let first = null;
        let count = 0;
        for (let i = 0; i < a.length; i++) {
            const d = difference(a[i], b[i], tol, at + '[' + i + ']');
            if (d) { count++; if (!first) first = d; }
        }
        return first ? (count + ' of ' + a.length + ' differ, first ' + first) : null;
    }
    if (isMap(a) || isMap(b)) return (isMap(a) && isMap(b)) ? null : at + ': ' + describe(a) + ' against ' + describe(b);
    if (a && b && typeof a === 'object' && typeof b === 'object') {
        const ka = Object.keys(a).sort();
        const kb = Object.keys(b).sort();
        if (ka.join() !== kb.join()) return at + ': keys {' + ka + '} against {' + kb + '}';
        for (const k of ka) {
            const d = difference(a[k], b[k], tol, at + '.' + k);
            if (d) return d;
        }
        return null;
    }
    return (a === b) ? null : at + ': ' + show(a) + ' against ' + show(b);
}

const pairKey = (i, j) => (i < j ? i + '-' + j : j + '-' + i);
const pairSet = (pairs) => new Set(Array.from(pairs || [], (p) => pairKey(p[0], p[1])));

function positionCount(f) {
    if (f.coordsFlat && f.coordsFlat.length) return (f.coordsFlat.length / 3) | 0;
    return f.coords ? f.coords.length : 0;
}

function dist2Of(f) {
    const flat = (f.coordsFlat && f.coordsFlat.length) ? f.coordsFlat : null;
    if (flat) {
        return (a, b) => {
            const dx = flat[3 * a] - flat[3 * b];
            const dy = flat[3 * a + 1] - flat[3 * b + 1];
            const dz = flat[3 * a + 2] - flat[3 * b + 2];
            return dx * dx + dy * dy + dz * dz;
        };
    }
    const c = f.coords;
    return (a, b) => {
        const dx = c[a][0] - c[b][0];
        const dy = c[a][1] - c[b][1];
        const dz = c[a][2] - c[b][2];
        return dx * dx + dy * dy + dz * dz;
    };
}

// The bonds the renderer draws for frame `f` of an object whose first frame
// is `first`: setCoords draws every listed pair that is in range, then asks
// fillLigandBonds for the rest, with the object's ligand groups
// (mergedLigandGroups(): the first frame's, or null when there are none), the
// per-chain ligand positions as the fallback, and the element list the
// renderer takes (the frame's when its length is right, blanks otherwise).
// The default cutoffs are the viewer's: `ligand_bond` unset.
function drawnBonds(rule, first, f) {
    const n = positionCount(f);
    const out = new Set();
    for (const p of Array.from(f.bonds || [])) {
        const i = p[0];
        const j = p[1];
        if (i < 0 || i >= n || j < 0 || j >= n) continue;
        out.add(pairKey(i, j));
    }
    const g = rule.groups(first);
    const groups = (g && g.size) ? g : null;
    const byChain = new Map();
    const types = f.position_types || [];
    const chains = f.chains || [];
    for (let i = 0; i < n; i++) {
        if (types[i] !== 'L') continue;
        const c = chains[i] || 'A';
        if (!byChain.has(c)) byChain.set(c, []);
        byChain.get(c).push(i);
    }
    const elems = (f.position_elements && f.position_elements.length === n)
        ? f.position_elements : new Array(n).fill('');
    rule.fill(groups, byChain, f.bonds || null, n, dist2Of(f), rule.rule(elems, {}),
        (a, b) => out.add(pairKey(a, b)));
    return out;
}

// "FE-N x8: HEC C132 FE~N 2.04 A, ..." for a set of pair keys of frame `f`.
function nameBonds(f, keys) {
    if (!keys.length) return '';
    const el = f.position_elements || [];
    const d2 = dist2Of(f);
    const hist = {};
    const examples = [];
    for (const k of keys) {
        const [i, j] = k.split('-').map(Number);
        const pair = [el[i] || '?', el[j] || '?'].map((e) => String(e).toUpperCase()).sort().join('-');
        hist[pair] = (hist[pair] || 0) + 1;
        if (examples.length < 2) {
            examples.push((f.position_names || [])[i] + ' ' + (f.chains || [])[i]
                + (f.residue_numbers || [])[i] + ' ' + (el[i] || '?') + '~' + (el[j] || '?')
                + ' ' + Math.sqrt(d2(i, j)).toFixed(2) + ' A');
        }
    }
    return Object.keys(hist).sort().map((p) => p + ' x' + hist[p]).join(', ')
        + ' (' + examples.join('; ') + ')';
}

const linkKey = (l) => Array.from(l, (v) => (v === null || v === undefined) ? '' : String(v)).join('|');

// ---------------------------------------------------------------------------
// One case: one fixture, one format, one option set.
// ---------------------------------------------------------------------------
function compareCase(rule, expect, A, B, stats) {
    const checks = [];
    const add = (check, ok, detail) => checks.push({ check, ok: !!ok, detail: detail || '' });

    // The worker must have parsed it, or there is nothing to compare.
    const fellBack = stats.after.fallbackCount - stats.before.fallbackCount;
    const completed = stats.after.completed - stats.before.completed;
    const refused = stats.replies.filter((r) => !r.ok || r.needMainThread);
    add('worker', fellBack === 0 && completed === 1 && !refused.length,
        'fell back ' + fellBack + ', completed ' + completed
        + (refused.length ? ', refused: ' + refused.map((r) => r.reason).join('; ') : ''));

    add('frames', A.length > 0 && A.length === B.length,
        'main ' + A.length + ', worker ' + B.length);
    const nA = A.map(positionCount);
    const nB = B.map(positionCount);
    const positionsOk = A.length === B.length && A.length > 0
        && nA.every((n, k) => n === nB[k] && n === expect.positions);
    add('positions', positionsOk,
        'main ' + nA.join('/') + ', worker ' + nB.join('/') + ', expected ' + expect.positions);
    if (!positionsOk || A.length !== B.length) {
        return { checks, blocked: 'positions' };
    }

    // Every field, frame by frame. Fields with a check of their own are
    // compared below; the rest by value, so a field nobody listed is still
    // compared.
    const special = new Set(['coords', 'coordsFlat', 'atomIdToIndex', 'bonds', 'covalentLinks',
        'disulfideResidues', 'sidechains', 'plddts', 'pae', 'position_elements', 'chains']);
    // ...and a field that is there on one side only is judged by that check
    // too: an absent `covalentLinks` is no links, an absent declaration is
    // what the disulfide checks compare, and an absent `bonds` is a list the
    // renderer completes, which is the drawn set's question.
    const ownPresence = new Set(['bonds', 'covalentLinks', 'disulfideResidues', 'sidechains']);
    const fieldNotes = [];
    const byField = new Map();
    const fieldFail = (k, frame, d) => {
        if (!byField.has(k)) byField.set(k, []);
        byField.get(k).push((A.length > 1 ? 'frame ' + frame + ' ' : '') + d);
    };
    const coordNotes = [];
    for (let fi = 0; fi < A.length; fi++) {
        const a = A[fi];
        const b = B[fi];
        const n = nA[fi];
        const keys = new Set([...Object.keys(a), ...Object.keys(b)]);
        for (const k of keys) {
            const va = a[k];
            const vb = b[k];
            if ((va === undefined) === (vb === undefined)) continue;
            if (ownPresence.has(k)) continue;
            // the allowed asymmetries
            if (k === 'atomIdToIndex' && vb === undefined) continue;
            if (k === 'coordsFlat' && va === undefined) continue;
            if ((k === 'pae' || k === 'bonds') && va === undefined && vb === null) continue;
            if (k === 'position_elements' && va === undefined && isList(vb)
                && Array.from(vb).every((e) => !e)) continue;
            fieldNotes.push((A.length > 1 ? 'frame ' + fi + ' ' : '') + k + ' is '
                + describe(va) + ' on the main thread and ' + describe(vb) + ' in the worker');
        }
        // coordinates: the main thread's against what the renderer reads from
        // the worker's frame (coordsFlat first) and against its materialised
        // coords
        const mainFlat = new Float64Array(3 * n);
        for (let i = 0; i < n; i++) {
            const c = a.coords[i];
            mainFlat[3 * i] = c[0]; mainFlat[3 * i + 1] = c[1]; mainFlat[3 * i + 2] = c[2];
        }
        if (b.coordsFlat) {
            const d = difference(mainFlat, b.coordsFlat, 0, 'coordsFlat');
            if (d) coordNotes.push(d);
        }
        if (b.coords) {
            const wFlat = new Float64Array(3 * n);
            for (let i = 0; i < n; i++) {
                const c = b.coords[i];
                wFlat[3 * i] = c[0]; wFlat[3 * i + 1] = c[1]; wFlat[3 * i + 2] = c[2];
            }
            const d = difference(mainFlat, wFlat, 0, 'coords');
            if (d) coordNotes.push(d);
        }
        // the plain per-position and per-frame fields
        for (const k of keys) {
            if (special.has(k)) continue;
            if (a[k] === undefined || b[k] === undefined) continue;
            const d = difference(a[k], b[k], 0, k);
            if (d) fieldFail(k, fi, d);
        }
        const dp = difference(a.plddts, b.plddts, 1e-3, 'plddts');
        if (dp) fieldFail('plddts', fi, dp);
        if (a.pae != null || b.pae != null) {
            const d = difference(a.pae, b.pae, 0, 'pae');
            if (d) fieldFail('pae', fi, d);
        }
        if (a.position_elements !== undefined && b.position_elements !== undefined) {
            const d = difference(a.position_elements, b.position_elements, 0, 'position_elements');
            if (d) fieldFail('position_elements', fi, d);
        }
    }
    add('fields', !fieldNotes.length, fieldNotes.join('; '));
    add('coordinates', !coordNotes.length, coordNotes.join('; '));
    for (const k of Array.from(new Set([...Object.keys(A[0]), ...Object.keys(B[0])])).sort()) {
        if (special.has(k)) continue;
        add(k, !byField.has(k), (byField.get(k) || []).join('; '));
    }
    add('plddts', !byField.has('plddts'), byField.has('plddts')
        ? byField.get('plddts').join('; ') : 'agree to 0.001');
    add('position_elements', !byField.has('position_elements'), byField.has('position_elements')
        ? byField.get('position_elements').join('; ')
        : (A[0].position_elements === undefined ? 'none on the main thread' : ''));
    add('pae', !byField.has('pae'), byField.has('pae') ? byField.get('pae').join('; ')
        : ((A[0].pae == null && B[0].pae == null) ? 'neither has one' : ''));

    // chains (L4): the same names, and the copies named as the main thread
    // names them
    {
        const notes = [];
        for (let fi = 0; fi < A.length; fi++) {
            const d = difference(A[fi].chains, B[fi].chains, 0, 'chains');
            if (d) notes.push(d);
        }
        const names = new Set(Array.from(A[0].chains || []));
        const missing = expect.copyNames.filter((c) => !names.has(c));
        if (missing.length) notes.push('the main thread has no chain ' + missing.join(', '));
        add('chains', !notes.length, notes.join('; '));
    }

    // the side-chain table (L7)
    {
        const notes = [];
        for (let fi = 0; fi < A.length; fi++) {
            const sa = A[fi].sidechains;
            const sb = B[fi].sidechains;
            if (sa == null && sb == null) continue;
            if (sa == null || sb == null) {
                notes.push('main ' + describe(sa) + ', worker ' + describe(sb));
                continue;
            }
            for (const k of Array.from(new Set([...Object.keys(sa), ...Object.keys(sb)])).sort()) {
                const d = difference(sa[k], sb[k], 0, 'sidechains.' + k);
                if (d) notes.push(d);
            }
        }
        add('side-chain table', !notes.length, notes.join('; '));
    }

    // covalent links (L2), with '' and null the same for a ligand atom's name
    {
        const notes = [];
        for (let fi = 0; fi < A.length; fi++) {
            const la = Array.from(A[fi].covalentLinks || [], linkKey);
            const lb = Array.from(B[fi].covalentLinks || [], linkKey);
            const sb = new Set(lb);
            const sa = new Set(la);
            const onlyA = la.filter((x) => !sb.has(x));
            const onlyB = lb.filter((x) => !sa.has(x));
            if (onlyA.length || onlyB.length || la.length !== lb.length) {
                notes.push('main ' + la.length + ', worker ' + lb.length
                    + (onlyA.length ? '; only main: ' + onlyA.slice(0, 3).join(' ') : '')
                    + (onlyB.length ? '; only worker: ' + onlyB.slice(0, 3).join(' ') : ''));
            }
        }
        const nLinks = Array.from(A[0].covalentLinks || []).length;
        if (nLinks !== expect.links) notes.push('main thread has ' + nLinks + ', expected ' + expect.links);
        add('covalent links', !notes.length, notes.join('; '));
    }

    // the bonds the renderer draws (L3)
    {
        const notes = [];
        for (let fi = 0; fi < A.length; fi++) {
            const da = drawnBonds(rule, A[0], A[fi]);
            const db = drawnBonds(rule, B[0], B[fi]);
            const onlyA = [...da].filter((x) => !db.has(x));
            const onlyB = [...db].filter((x) => !da.has(x));
            if (fi === 0 && da.size !== expect.drawn) {
                notes.push('main thread draws ' + da.size + ', expected ' + expect.drawn);
            }
            if (onlyA.length || onlyB.length) {
                notes.push((A.length > 1 ? 'frame ' + fi + ': ' : '') + 'main draws ' + da.size
                    + ', worker ' + db.size
                    + (onlyA.length ? '; only main ' + onlyA.length + ': ' + nameBonds(A[fi], onlyA) : '')
                    + (onlyB.length ? '; only worker ' + onlyB.length + ': ' + nameBonds(A[fi], onlyB) : ''));
            }
        }
        add('drawn bonds', !notes.length, notes.join('; '));
    }

    // disulfides: what the main thread declares (L5), and whether the worker
    // declares the same (L6)
    {
        const declared = A[0].disulfideResidues;
        const nDecl = declared ? Array.from(declared).length : 0;
        add('declared disulfides', nDecl === expect.disulfides,
            'main thread declares ' + (declared ? nDecl + ' ' + show(declared) : 'none')
            + ' on ' + nA[0] + ' positions, expected ' + expect.disulfides);
        const notes = [];
        for (let fi = 0; fi < A.length; fi++) {
            const da = A[fi].disulfideResidues;
            const db = B[fi].disulfideResidues;
            if (da == null && db == null) continue;
            const sa = pairSet(da);
            const sb = pairSet(db);
            const same = da != null && db != null && sa.size === sb.size && [...sa].every((x) => sb.has(x));
            if (!same) notes.push('main ' + (da == null ? 'none' : show(da)) + ', worker ' + (db == null ? 'none' : show(db)));
        }
        add('disulfide parity', !notes.length, notes.join('; '));
    }
    return { checks, blocked: null };
}

// ---------------------------------------------------------------------------
// A child: one fixture in one format, both option sets, one realm.
// ---------------------------------------------------------------------------
async function runChild(fixture, format, bundlePath, useSources) {
    const fx = FIXTURES[fixture];
    const raw = zlib.gunzipSync(fs.readFileSync(path.join(FIXTURE_DIR, fx.file + '.' + format + '.gz')));
    const t0 = process.hrtime.bigint();
    const { ctx, logs, replies } = makeRealm(bundlePath, useSources);
    const tLoad = Number(process.hrtime.bigint() - t0) / 1e6;
    const api = ctx.py2Dmol;
    if (!api || typeof api.framesFromText !== 'function' || typeof api.framesFromTextAsync !== 'function') {
        throw new Error('the realm exposes no py2Dmol.framesFromText / framesFromTextAsync');
    }
    const W = ctx.py2dmolWorkers;
    if (!W || typeof W.getStats !== 'function') throw new Error('the realm has no worker pool');
    const rule = ligandRuleFrom(ctx);
    const cases = [];
    for (const [optName, opts] of Object.entries(OPTION_SETS)) {
        const input = () => (format === 'bcif' ? new ctx.Uint8Array(raw) : raw.toString('utf8'));
        const expect = EXPECTED[fixture][optName] || EXPECTED[fixture]['*'];
        const t1 = process.hrtime.bigint();
        const A = api.framesFromText(input(), Object.assign({}, opts));
        const t2 = process.hrtime.bigint();
        const before = W.getStats();
        replies.length = 0;
        const B = await api.framesFromTextAsync(input(), Object.assign({}, opts));
        const t3 = process.hrtime.bigint();
        const after = W.getStats();
        const res = compareCase(rule, expect, Array.from(A), Array.from(B),
            { before, after, replies: replies.slice() });
        cases.push({
            fixture, format, options: optName,
            checks: res.checks, blocked: res.blocked,
            ms: { main: Number(t2 - t1) / 1e6, worker: Number(t3 - t2) / 1e6 },
        });
    }
    if (W.terminate) W.terminate();
    return { fixture, format, loadMs: tLoad, ruleSource: rule.source, logs: logs.slice(0, 5), cases };
}

// ---------------------------------------------------------------------------
// The parent: check the fixtures, run the children, judge.
// ---------------------------------------------------------------------------
function parseArgs(argv) {
    const o = { only: [], fast: false, bundle: DEFAULT_BUNDLE, sources: false, verbose: false,
        workers: Math.max(1, os.cpus().length - 2), child: null };
    for (let i = 0; i < argv.length; i++) {
        const a = argv[i];
        if (a === '--fast') o.fast = true;
        else if (a === '--only') o.only.push(String(argv[++i] || '').toUpperCase());
        else if (a === '--bundle') o.bundle = path.resolve(argv[++i] || '');
        else if (a === '--sources') o.sources = true;
        else if (a === '--verbose') o.verbose = true;
        else if (a === '--workers') o.workers = Math.max(1, parseInt(argv[++i], 10) || 1);
        else if (a === '--child') o.child = { fixture: argv[++i], format: argv[++i] };
        else throw new Error('unknown argument ' + a);
    }
    return o;
}

function checkFixtures(names) {
    const sums = new Map();
    for (const line of fs.readFileSync(path.join(FIXTURE_DIR, 'SHA256SUMS'), 'utf8').split('\n')) {
        const m = line.match(/^([0-9a-f]{64})\s+(\S+)$/);
        if (m) sums.set(m[2], m[1]);
    }
    for (const name of names) {
        const fx = FIXTURES[name];
        for (const format of fx.formats) {
            const file = fx.file + '.' + format;
            const want = sums.get(file);
            if (!want) throw new Error('tests/fixtures/loaders/SHA256SUMS has no line for ' + file);
            const got = crypto.createHash('sha256')
                .update(zlib.gunzipSync(fs.readFileSync(path.join(FIXTURE_DIR, file + '.gz')))).digest('hex');
            if (got !== want) throw new Error(file + '.gz does not hold the file SHA256SUMS names (' + got + ')');
        }
    }
}

const matches = (pat, v) => pat === '*' || pat === v;
function markerFor(c, check) {
    return EXPECTED_FAILURES.find((m) => matches(m.fixture, c.fixture) && matches(m.format, c.format)
        && matches(m.options, c.options) && m.check === check) || null;
}

function runJobs(jobs, o) {
    return new Promise((resolve) => {
        const results = [];
        let next = 0;
        let running = 0;
        const launch = () => {
            while (running < o.workers && next < jobs.length) {
                const job = jobs[next++];
                running++;
                const args = [__filename, '--child', job.fixture, job.format];
                if (o.sources) args.push('--sources');
                else args.push('--bundle', o.bundle);
                const child = spawn(process.execPath, args, { stdio: ['ignore', 'pipe', 'pipe'] });
                let out = '';
                let err = '';
                child.stdout.on('data', (d) => { out += d; });
                child.stderr.on('data', (d) => { err += d; });
                const timer = setTimeout(() => child.kill('SIGKILL'), CASE_TIMEOUT_MS);
                child.on('close', (code) => {
                    clearTimeout(timer);
                    let parsed = null;
                    try { parsed = JSON.parse(out.trim().split('\n').pop()); } catch (_) { parsed = null; }
                    results.push(parsed && code === 0 ? parsed
                        : { fixture: job.fixture, format: job.format, error: (err || out || ('exit ' + code)).trim() });
                    running--;
                    if (next < jobs.length) launch();
                    else if (running === 0) resolve(results);
                });
            }
        };
        if (!jobs.length) resolve(results);
        else launch();
    });
}

// ---------------------------------------------------------------------------
// A1 checks: L8 multi-row assembly generators, L9 operator products and unknown
// operator skipping, and L10 bond-length table key ordering + distance ligand.
// ---------------------------------------------------------------------------
async function runA1Checks(bundlePath, useSources) {
    const base = zlib.gunzipSync(fs.readFileSync(path.join(FIXTURE_DIR, '1fbl.cif.gz'))).toString('utf8');
    const genItems = /_pdbx_struct_assembly_gen\.assembly_id\s+1\s*\n_pdbx_struct_assembly_gen\.oper_expression\s+1,2\s*\n_pdbx_struct_assembly_gen\.asym_id_list\s+A,B,C,D,E,F,G,H,I\s*\n/;
    const opTwoEnd = /(161\.1400000000 0\.0000000000 0\.0000000000 1\.0000000000 0\.0000000000 \n)#/;
    if (!genItems.test(base) || !opTwoEnd.test(base)) {
        throw new Error('1fbl.cif.gz does not match expected assembly template');
    }
    const genLoop = (rows) => 'loop_\n_pdbx_struct_assembly_gen.assembly_id\n_pdbx_struct_assembly_gen.oper_expression\n'
        + '_pdbx_struct_assembly_gen.asym_id_list\n' + rows.map((r) => '1 ' + r[0] + ' ' + r[1]).join('\n') + '\n';
    const withRows = (rows) => base.replace(genItems, genLoop(rows));
    const withProduct = (expr) => withRows([[expr, 'A']]).replace(opTwoEnd,
        "$13 'translation' . . 1 0 0 100.0 0 1 0 0.0 0 0 1 0.0\n#");
    const uniqueCopies = (f) => [...new Set(Array.from(f.chains || []))];
    const centroidOf = (f) => {
        const n = positionCount(f);
        let sx = 0, sy = 0, sz = 0;
        for (let i = 0; i < n; i++) {
            const p = (f.coordsFlat && f.coordsFlat.length)
                ? [f.coordsFlat[3 * i], f.coordsFlat[3 * i + 1], f.coordsFlat[3 * i + 2]]
                : f.coords[i];
            sx += p[0]; sy += p[1]; sz += p[2];
        }
        return [sx / n, sy / n, sz / n];
    };

    const { ctx, replies } = makeRealm(bundlePath, useSources);
    const api = ctx.py2Dmol;
    const W = ctx.py2dmolWorkers;
    const rule = ligandRuleFrom(ctx);
    const failures = [];
    let checks = 0;

    const runParity = async (label, input, expect, extraCheck) => {
        const A = Array.from(api.framesFromText(input, {}));
        const before = W.getStats();
        replies.length = 0;
        const B = Array.from(await api.framesFromTextAsync(input, {}));
        const after = W.getStats();
        const res = compareCase(rule, expect, A, B, { before, after, replies: replies.slice() });
        for (const ch of res.checks) {
            checks++;
            if (!ch.ok) failures.push(label + ': ' + ch.check + ': ' + ch.detail);
        }
        if (extraCheck) {
            const msg = extraCheck(A[0], B[0]);
            checks++;
            if (msg) failures.push(label + ': ' + msg);
        }
    };

    // L8 rows_a: op 1 on A-I; op 2 on B,C -> 402 positions, adding B|2 and C|2
    await runParity(
        'L8 rows_a',
        withRows([['1', 'A,B,C,D,E,F,G,H,I'], ['2', 'B,C']]),
        { positions: 402, copyNames: ['B|2', 'C|2'], links: 0, drawn: 27, disulfides: 0 },
        (fm, fw) => {
            const want = 'A B C D E F G H B|2 C|2';
            const gm = uniqueCopies(fm).join(' ');
            const gw = uniqueCopies(fw).join(' ');
            if (gm !== want || gw !== want) return 'copies main=' + gm + ', worker=' + gw + ', expected=' + want;
            return null;
        }
    );

    // L8 rows_b: op 1 on A; ops 1,2 on B-I -> 433 positions (A once, B..H twice)
    await runParity(
        'L8 rows_b',
        withRows([['1', 'A'], ['1,2', 'B,C,D,E,F,G,H,I']]),
        { positions: 433, copyNames: ['B|2', 'C|2', 'D|2', 'E|2', 'F|2', 'G|2', 'H|2'], links: 0, drawn: 54, disulfides: 0 },
        (fm, fw) => {
            const want = 'A B C D E F G H B|2 C|2 D|2 E|2 F|2 G|2 H|2';
            const gm = uniqueCopies(fm).join(' ');
            const gw = uniqueCopies(fw).join(' ');
            if (gm !== want || gw !== want) return 'copies main=' + gm + ', worker=' + gw + ', expected=' + want;
            return null;
        }
    );

    // L9 product: (2)(3) on A -> applies 3 first then 2, named A|2*3 on both threads
    const asym = api.framesFromText(base, { biounit: false })[0];
    let ax = 0, ay = 0, az = 0, an = 0;
    for (let i = 0; i < asym.coords.length; i++) {
        if (asym.chains[i] === 'A') {
            ax += asym.coords[i][0]; ay += asym.coords[i][1]; az += asym.coords[i][2]; an++;
        }
    }
    const cAx = ax / an, cAy = ay / an, cAz = az / an;
    const pdbxCentroid = [-cAx - 100 + 161.14, -cAy + 161.14, cAz];
    await runParity(
        'L9 product (2)(3)',
        withProduct('(2)(3)'),
        { positions: 367, copyNames: ['A|2*3'], links: 0, drawn: 0, disulfides: 0 },
        (fm, fw) => {
            const cm = uniqueCopies(fm).join(' ');
            const cw = uniqueCopies(fw).join(' ');
            if (cm !== 'A|2*3' || cw !== 'A|2*3') return 'copy names main=' + cm + ', worker=' + cw + ', expected=A|2*3';
            for (const [who, f] of [['main', fm], ['worker', fw]]) {
                const c = centroidOf(f);
                const d = Math.hypot(c[0] - pdbxCentroid[0], c[1] - pdbxCentroid[1], c[2] - pdbxCentroid[2]);
                if (d >= 0.5) return who + ' centroid mismatch (' + c.map((v) => v.toFixed(2)).join(',') + '), dist=' + d.toFixed(3);
            }
            return null;
        }
    );

    // L9 unknown operator IDs missing from _pdbx_struct_oper_list are skipped on both threads
    await runParity(
        'L9 unknown op 2,99',
        withRows([['2,99', 'A,B,C,D,E,F,G,H,I']]),
        { positions: 400, copyNames: ['A|2'], links: 0, drawn: 27, disulfides: 0 },
        (fm, fw) => {
            const want = 'A|2 B|2 C|2 D|2 E|2 F|2 G|2 H|2';
            const cm = uniqueCopies(fm).join(' ');
            const cw = uniqueCopies(fw).join(' ');
            if (cm !== want || cw !== want) return 'copies main=' + cm + ', worker=' + cw + ', expected=' + want;
            return null;
        }
    );
    await runParity(
        'L9 unknown op 1,99',
        withRows([['1,99', 'A,B,C,D,E,F,G,H,I']]),
        { positions: 400, copyNames: [], links: 0, drawn: 27, disulfides: 1 }
    );
    await runParity(
        'L9 unknown op in product 1,(2)(99)',
        withRows([['1,(2)(99)', 'A,B,C,D,E,F,G,H,I']]),
        { positions: 400, copyNames: [], links: 0, drawn: 27, disulfides: 1 }
    );
    await runParity(
        'L9 all-unknown op 99',
        withRows([['99', 'A,B,C,D,E,F,G,H,I']]),
        { positions: 400, copyNames: [], links: 0, drawn: 27, disulfides: 1 }
    );

    // L10: every key a-b in BOND_MAX_BY_PAIR has a <= b, and distance bonding uses sorted keys
    {
        const table = vm.runInContext('typeof BOND_MAX_BY_PAIR !== "undefined" ? BOND_MAX_BY_PAIR : null', ctx);
        let pairTable = table;
        if (!pairTable) {
            const side = {};
            vm.createContext(side);
            vm.runInContext(fs.readFileSync(path.join(ROOT, 'src/io/bonds.js'), 'utf8'), side, { filename: 'src/io/bonds.js' });
            pairTable = vm.runInContext('BOND_MAX_BY_PAIR', side);
        }
        const keys = Object.keys(pairTable || {});
        checks++;
        if (!keys.length) {
            failures.push('L10 table: BOND_MAX_BY_PAIR is empty or missing');
        } else {
            const unsorted = keys.filter((k) => {
                const parts = k.split('-');
                return parts.length !== 2 || parts[0] > parts[1];
            });
            if (unsorted.length) {
                failures.push('L10 table: unsorted keys unreachable in bondMaxFor: ' + unsorted.join(', '));
            }
        }

        // Synthetic ligand-by-distance fixture requiring BR-C (2.2), FE-N (2.5), MG-O (2.5), CA-S (3.0)
        // at distances strictly above the 2.0 A flat cutoff and below each pair's table cutoff.
        const l10Cif = [
            'data_L10_DIST', '#', 'loop_',
            '_atom_site.group_PDB', '_atom_site.id', '_atom_site.type_symbol', '_atom_site.label_atom_id',
            '_atom_site.label_comp_id', '_atom_site.label_asym_id', '_atom_site.label_seq_id',
            '_atom_site.Cartn_x', '_atom_site.Cartn_y', '_atom_site.Cartn_z',
            '_atom_site.B_iso_or_equiv', '_atom_site.pdbx_PDB_model_num',
            'HETATM 1 C C1 L10 A 1 0.000 0.000 0.000 50.0 1',
            'HETATM 2 BR BR1 L10 A 1 2.100 0.000 0.000 50.0 1',
            'HETATM 3 N N1 L10 A 1 0.000 10.000 0.000 50.0 1',
            'HETATM 4 FE FE1 L10 A 1 2.300 10.000 0.000 50.0 1',
            'HETATM 5 O O1 L10 A 1 0.000 20.000 0.000 50.0 1',
            'HETATM 6 MG MG1 L10 A 1 2.300 20.000 0.000 50.0 1',
            'HETATM 7 S S1 L10 A 1 0.000 30.000 0.000 50.0 1',
            'HETATM 8 CA CA1 L10 A 1 2.700 30.000 0.000 50.0 1',
            '#',
        ].join('\n') + '\n';
        await runParity(
            'L10 ligand-by-distance',
            l10Cif,
            { positions: 8, copyNames: [], links: 0, drawn: 4, disulfides: 0 },
            (fm, fw) => {
                for (const [who, f] of [['main', fm], ['worker', fw]]) {
                    const drawn = drawnBonds(rule, f, f);
                    for (const pair of ['0-1', '2-3', '4-5', '6-7']) {
                        if (!drawn.has(pair)) return who + ' missing L10 ligand bond ' + pair + ' (got ' + [...drawn].join(',') + ')';
                    }
                }
                return null;
            }
        );
    }

    if (W.terminate) W.terminate();
    return { checks, failures };
}

async function main() {
    const o = parseArgs(process.argv.slice(2));
    if (o.child) {
        const res = await runChild(o.child.fixture, o.child.format, o.bundle, o.sources);
        process.stdout.write(JSON.stringify(res) + '\n');
        process.exit(0);
    }
    const t0 = Date.now();
    let names = Object.keys(FIXTURES);
    if (o.fast) names = FAST.slice();
    if (o.only.length) {
        for (const n of o.only) if (!FIXTURES[n]) throw new Error('no fixture ' + n);
        names = o.only;
    }
    const full = !o.fast && !o.only.length;
    if (!o.sources && !fs.existsSync(o.bundle)) throw new Error('no bundle at ' + o.bundle);
    checkFixtures(names);
    const jobs = [];
    for (const n of names) for (const f of FIXTURES[n].formats) jobs.push({ fixture: n, format: f });
    o.workers = Math.min(o.workers, jobs.length);
    const results = await runJobs(jobs, o);
    const order = (r) => names.indexOf(r.fixture) * 2 + (r.format === 'bcif' ? 1 : 0);
    results.sort((a, b) => order(a) - order(b));

    const rel = path.relative(ROOT, o.bundle);
    const subject = o.sources ? 'the loose sources'
        : (rel.startsWith('..') ? o.bundle : rel) + ' (sha256 ' + crypto.createHash('sha256')
            .update(fs.readFileSync(o.bundle)).digest('hex').slice(0, 12) + ')';
    console.log('loaders.js: ' + subject + ', ' + jobs.length + ' files x 2 option sets, '
        + o.workers + ' processes');
    const sources = new Set(results.filter((r) => r.ruleSource).map((r) => r.ruleSource));
    for (const s of sources) console.log('  ligand rule from ' + s);

    let pass = 0;
    let expected = 0;
    let blocked = 0;
    const failures = [];
    const xpass = [];
    const byPacket = {};
    const used = new Set();
    for (const r of results) {
        if (r.error) {
            failures.push(r.fixture + ' ' + r.format + ': the case did not run: '
                + r.error.split('\n').slice(0, 6).join(' | '));
            continue;
        }
        for (const c of r.cases) {
            const tag = c.fixture + ' ' + c.format + ' ' + c.options;
            const lines = [];
            for (const ch of c.checks) {
                const m = markerFor(c, ch.check);
                if (m) used.add(m);
                if (ch.ok && !m) { pass++; if (o.verbose) lines.push('    ok    ' + ch.check + (ch.detail ? ': ' + ch.detail : '')); }
                else if (ch.ok && m) {
                    xpass.push(tag + ': ' + ch.check + ' passes but is marked for ' + m.packet
                        + ' (' + m.finding + '): remove the marker');
                    lines.push('    XPASS ' + ch.check + ' (marked ' + m.packet + ' ' + m.finding + ')');
                } else if (!ch.ok && m) {
                    expected++;
                    byPacket[m.packet] = (byPacket[m.packet] || 0) + 1;
                    lines.push('    xfail ' + ch.check + ' [' + m.packet + ' ' + m.finding + ']: ' + ch.detail);
                } else {
                    failures.push(tag + ': ' + ch.check + ': ' + ch.detail);
                    lines.push('    FAIL  ' + ch.check + ': ' + ch.detail);
                }
            }
            if (c.blocked) {
                blocked++;
                // a marker on a check this case never reached is not stale
                for (const m of EXPECTED_FAILURES) {
                    if (matches(m.fixture, c.fixture) && matches(m.format, c.format)
                        && matches(m.options, c.options)) used.add(m);
                }
                lines.push('    (every other check waits on ' + c.blocked + ')');
            }
            const timing = 'main ' + c.ms.main.toFixed(0) + ' ms, worker ' + c.ms.worker.toFixed(0) + ' ms';
            if (lines.length) console.log('  ' + tag + ' (' + timing + ')\n' + lines.join('\n'));
            else if (o.verbose) console.log('  ' + tag + ' (' + timing + '): every check agrees');
        }
    }
    if (!o.only.length) {
        const a1 = await runA1Checks(o.bundle, o.sources);
        pass += (a1.checks - a1.failures.length);
        for (const f of a1.failures) failures.push(f);
    }
    if (full) {
        for (const m of EXPECTED_FAILURES) {
            if (!used.has(m)) {
                failures.push('marker ' + JSON.stringify(m) + ' matches no check: a typo, or a fixture that went');
            }
        }
    }
    const packets = Object.keys(byPacket).sort().map((p) => p + ' ' + byPacket[p]).join(', ');
    console.log('loaders.js: ' + pass + ' agree, ' + expected + ' expected failures'
        + (packets ? ' (' + packets + ')' : '') + (blocked ? ', ' + blocked + ' cases stopped at positions' : '')
        + ', ' + failures.length + ' unexpected, ' + xpass.length + ' marked but passing, '
        + ((Date.now() - t0) / 1000).toFixed(1) + ' s');
    if (failures.length || xpass.length) {
        for (const f of failures) console.log('FAIL ' + f);
        for (const x of xpass) console.log('FAIL ' + x);
        process.exit(1);
    }
    console.log('loaders.js: OK');
}

main().catch((e) => {
    console.log('loaders.js: ERROR ' + (e && e.stack || e));
    process.exit(1);
});
