// Node test suite for src/io/worker_pool.js:
// 1. Self-contained _py2dmolWorkerMain executes inside an isolated vm sandbox (no page globals leaked)
// 2. Worker parseAndConvert + Transferable unpack matches main-thread parseCIF + convertParsedToFrameData
// 3. computeGeometryAsync handles Float32Array Transferables + verifies byteLength neutering
// 4. Synchronous CSP SecurityError and asynchronous worker onerror cleanly trip workerBlocked & fallback
'use strict';

const fs = require('fs');
const path = require('path');
const vm = require('vm');
const assert = require('assert');
const zlib = require('zlib');
const crypto = require('crypto');

const ROOT = path.dirname(__dirname);

// EVERY CHECK RUNS, OR THE RUN FAILS. The BinaryCIF parity check used to read
// its input from a sibling checkout of bcif-lite and was skipped without one,
// and the run still passed, printing "8/9 checks OK" - which is how CI and
// every fresh clone ran it. The input is committed now (tests/fixtures/bcif/,
// provenance in SOURCES.txt), a missing or altered file fails by name, and a
// count short of EXPECTED_CHECKS fails the run.
const EXPECTED_CHECKS = 10;
const BCIF_FIXTURES = path.join(__dirname, 'fixtures', 'bcif');

function readBcifFixture(name) {
    const rel = 'tests/fixtures/bcif/' + name + '.gz';
    const gz = path.join(BCIF_FIXTURES, name + '.gz');
    if (!fs.existsSync(gz)) throw new Error('missing fixture ' + rel + ' (see tests/fixtures/bcif/SOURCES.txt)');
    let want = null;
    for (const line of fs.readFileSync(path.join(BCIF_FIXTURES, 'SHA256SUMS'), 'utf8').split('\n')) {
        const m = line.match(/^([0-9a-f]{64})\s+(\S+)$/);
        if (m && m[2] === name) want = m[1];
    }
    if (!want) throw new Error('tests/fixtures/bcif/SHA256SUMS has no line for ' + name);
    const raw = zlib.gunzipSync(fs.readFileSync(gz));
    const got = crypto.createHash('sha256').update(raw).digest('hex');
    if (got !== want) throw new Error(rel + ' does not hold the file SHA256SUMS names (sha256 ' + got + ')');
    return raw;
}

function loadEnv(workerMode) {
    const ctxObj = {
        console,
        Math, Number, String, Array, Object, Boolean, RegExp, Error, TypeError, RangeError,
        Set, Map, Uint8Array, Int8Array, Uint16Array, Int16Array, Uint32Array, Int32Array,
        Float32Array, Float64Array, ArrayBuffer, DataView, Promise, JSON, TextDecoder,
        AbortController, DOMException,
        setTimeout, clearTimeout,
        performance: { now: () => Date.now() },
        navigator: { hardwareConcurrency: 4 },
        document: { createElement: () => ({ getContext: () => null, width: 0, height: 0 }) },
        Blob: function Blob(parts, opts) { this.parts = parts; this.type = opts && opts.type; },
        URL: Object.assign(function URL() {}, {
            _n: 0,
            createObjectURL(blob) { this._last = blob; return 'blob:mock/' + (++this._n); },
            revokeObjectURL() {},
        }),
        Event: function Event() {},
        CustomEvent: function CustomEvent() {},
        addEventListener() {},
        removeEventListener() {},
        dispatchEvent() {},
    };
    ctxObj.window = ctxObj;
    ctxObj.self = ctxObj;

    // Minimal Worker harness backing onto an isolated vm context running _py2dmolWorkerMain
    ctxObj.Worker = function MockWorker(url) {
        if (workerMode === 'csp-sync') {
            const err = new Error('Refused to create a worker from "' + url + '"');
            err.name = 'SecurityError';
            throw err;
        }
        const wSelf = this;
        const blob = ctxObj.URL._last;
        const scriptSrc = (blob && blob.parts) ? blob.parts.join('') : '';
        wSelf.onmessage = null;
        wSelf.onerror = null;
        wSelf.terminate = () => { wSelf._dead = true; };

        if (workerMode === 'csp-async') {
            wSelf.postMessage = () => {};
            setTimeout(() => {
                if (!wSelf._dead && wSelf.onerror) wSelf.onerror(new Error('CSP blocked async'));
            }, 5);
            return;
        }

        // Spin up isolated VM realm for worker code so any accidental outer-scope capture fails loudly
        const wRealm = {
            Math, Number, String, Array, Object, Boolean, RegExp, Error, TypeError, RangeError,
            Set, Map, Uint8Array, Int8Array, Uint16Array, Int16Array, Uint32Array, Int32Array,
            Float32Array, Float64Array, ArrayBuffer, DataView, JSON, TextDecoder,
            postMessage(msg, transferList) {
                if (wSelf._dead) return;
                if (Array.isArray(transferList)) {
                    for (const ab of transferList) {
                        if (ab && typeof ab.byteLength === 'number') {
                            try { Object.defineProperty(ab, 'byteLength', { value: 0 }); } catch (_) {}
                        }
                    }
                }
                if (wSelf.onmessage) wSelf.onmessage({ data: msg });
            },
        };
        wRealm.self = wRealm;
        vm.runInNewContext(scriptSrc, wRealm, { filename: 'worker-blob.js' });

        wSelf.postMessage = (msg, transferList) => {
            if (wSelf._dead) return;
            // Verify zero-copy transferList contains valid ArrayBuffers and clone views for worker realm
            const transferred = [];
            if (Array.isArray(transferList)) {
                for (const ab of transferList) {
                    assert(ab instanceof ArrayBuffer, 'Transferable must be an ArrayBuffer');
                    transferred.push(ab);
                }
            }
            const clonePayload = (v) => {
                if (ArrayBuffer.isView(v)) {
                    const Ctor = v.constructor;
                    const copy = new Ctor(v.length);
                    copy.set(v);
                    if (transferred.includes(v.buffer)) {
                        try { Object.defineProperty(v.buffer, 'byteLength', { value: 0 }); } catch (_) {}
                    }
                    return copy;
                }
                if (v && typeof v === 'object' && !Array.isArray(v)) {
                    const o = {};
                    for (const k of Object.keys(v)) o[k] = clonePayload(v[k]);
                    return o;
                }
                return v;
            };
            const cloned = clonePayload(msg);
            setTimeout(() => {
                if (!wSelf._dead && typeof wRealm.onmessage === 'function') {
                    wRealm.onmessage({ data: cloned });
                }
            }, 0);
        };
    };

    vm.createContext(ctxObj);
    for (const rel of ['src/io/math.js', 'src/io/sidechains.js', 'src/io/bonds.js', 'src/io/bcif.js', 'src/io/parse.js', 'src/io/parse_bcif.js', 'src/surface/mesher.js', 'src/cartoon/geom.js', 'src/io/worker_pool.js']) {
        vm.runInContext(fs.readFileSync(path.join(ROOT, rel), 'utf8'), ctxObj, { filename: rel });
    }
    return ctxObj;
}

function buildTestCif() {
    // Two-chain protein + 2-residue short peptide + ligand + _struct_conn disulf + _chem_comp_bond
    const hdr = [
        'data_WORKER_TEST', '#',
        'loop_', '_entity_poly_seq.entity_id', '_entity_poly_seq.num', '_entity_poly_seq.mon_id',
        '1 1 ALA', '1 2 CYS', '1 3 GLU', '1 4 GLY', '1 5 VAL', '1 6 LEU',
        '2 1 ALA', '2 2 GLY', '#',
        'loop_',
        '_atom_site.group_PDB', '_atom_site.id', '_atom_site.type_symbol', '_atom_site.label_atom_id',
        '_atom_site.label_alt_id', '_atom_site.label_comp_id', '_atom_site.label_asym_id',
        '_atom_site.label_entity_id', '_atom_site.label_seq_id', '_atom_site.pdbx_PDB_ins_code',
        '_atom_site.Cartn_x', '_atom_site.Cartn_y', '_atom_site.Cartn_z',
        '_atom_site.occupancy', '_atom_site.B_iso_or_equiv', '_atom_site.auth_seq_id',
        '_atom_site.auth_comp_id', '_atom_site.auth_asym_id', '_atom_site.auth_atom_id',
        '_atom_site.pdbx_PDB_model_num',
    ];
    const rows = [];
    let serial = 1;
    const addAtom = (grp, el, nm, comp, ch, ent, seq, x, y, z, bf = 82.5) => {
        rows.push(`${grp} ${serial++} ${el} ${nm} . ${comp} ${ch} ${ent} ${seq} ? ${x.toFixed(3)} ${y.toFixed(3)} ${z.toFixed(3)} 1.00 ${bf.toFixed(2)} ${seq} ${comp} ${ch} ${nm} 1`);
    };
    const resList = ['ALA', 'CYS', 'GLU', 'GLY', 'VAL', 'LEU'];
    for (let i = 0; i < resList.length; i++) {
        const comp = resList[i], seq = i + 1, x = i * 3.8, y = (i % 2) * 1.4, z = (i % 3) * 0.8;
        addAtom('ATOM', 'N', 'N', comp, 'A', '1', seq, x - 1.2, y, z);
        addAtom('ATOM', 'C', 'CA', comp, 'A', '1', seq, x, y, z);
        addAtom('ATOM', 'C', 'C', comp, 'A', '1', seq, x + 1.2, y + 0.5, z);
        addAtom('ATOM', 'O', 'O', comp, 'A', '1', seq, x + 1.2, y + 1.7, z);
        if (comp === 'CYS') {
            addAtom('ATOM', 'C', 'CB', comp, 'A', '1', seq, x, y + 0.2, z + 1.5);
            addAtom('ATOM', 'S', 'SG', comp, 'A', '1', seq, x + 0.5, y + 0.4, z + 3.1);
        } else if (comp === 'ALA') {
            addAtom('ATOM', 'C', 'CB', comp, 'A', '1', seq, x, y + 0.1, z + 1.5);
        }
    }
    // 2-residue peptide kept in full atomic detail
    for (let i = 0; i < 2; i++) {
        const comp = i === 0 ? 'ALA' : 'GLY', seq = i + 1, x = 25 + i * 3.8;
        addAtom('ATOM', 'N', 'N', comp, 'B', '2', seq, x - 1.2, 0, 0);
        addAtom('ATOM', 'C', 'CA', comp, 'B', '2', seq, x, 0, 0);
        addAtom('ATOM', 'C', 'C', comp, 'B', '2', seq, x + 1.2, 0.5, 0);
        addAtom('ATOM', 'O', 'O', comp, 'B', '2', seq, x + 1.2, 1.7, 0);
    }
    // Ligand with bond definition
    addAtom('HETATM', 'C', 'C1', 'LIG', 'C', '3', '.', 10.0, 6.0, 2.0, 50.0);
    addAtom('HETATM', 'N', 'N1', 'LIG', 'C', '3', '.', 11.4, 6.0, 2.0, 50.0);

    hdr.push(...rows, '#',
        'loop_', '_struct_conn.id', '_struct_conn.conn_type_id',
        '_struct_conn.ptnr1_auth_asym_id', '_struct_conn.ptnr1_auth_seq_id', '_struct_conn.ptnr1_label_atom_id',
        '_struct_conn.ptnr2_auth_asym_id', '_struct_conn.ptnr2_auth_seq_id', '_struct_conn.ptnr2_label_atom_id',
        'cov1 covale A 2 SG C . N1', '#',
        'loop_', '_chem_comp_bond.comp_id', '_chem_comp_bond.atom_id_1', '_chem_comp_bond.atom_id_2', '_chem_comp_bond.value_order',
        'LIG C1 N1 SING', '#'
    );
    return hdr.join('\n') + '\n';
}

function encodeMsgPack(val) {
    const out = [];
    const te = new TextEncoder();
    const pushU16 = (v) => { out.push((v >> 8) & 255, v & 255); };
    const pushU32 = (v) => { out.push((v >>> 24) & 255, (v >>> 16) & 255, (v >>> 8) & 255, v & 255); };
    const write = (v) => {
        if (v === null || v === undefined) { out.push(0xc0); return; }
        if (typeof v === 'boolean') { out.push(v ? 0xc3 : 0xc2); return; }
        if (typeof v === 'number') {
            if (Number.isInteger(v) && v >= -2147483648 && v <= 2147483647) {
                if (v >= 0 && v <= 127) out.push(v);
                else if (v >= -32 && v < 0) out.push(v & 255);
                else { out.push(0xd2); pushU32(v >>> 0); }
            } else {
                const buf = new ArrayBuffer(8);
                new DataView(buf).setFloat64(0, v, false);
                out.push(0xcb);
                const bytes = new Uint8Array(buf);
                for (let i = 0; i < 8; i++) out.push(bytes[i]);
            }
            return;
        }
        if (typeof v === 'string') {
            const b = te.encode(v);
            if (b.length < 32) out.push(0xa0 | b.length);
            else if (b.length < 256) { out.push(0xd9, b.length); }
            else { out.push(0xda); pushU16(b.length); }
            for (let i = 0; i < b.length; i++) out.push(b[i]);
            return;
        }
        if (v instanceof Uint8Array) {
            if (v.length < 256) { out.push(0xc4, v.length); }
            else { out.push(0xc5); pushU16(v.length); }
            for (let i = 0; i < v.length; i++) out.push(v[i]);
            return;
        }
        if (Array.isArray(v)) {
            if (v.length < 16) out.push(0x90 | v.length);
            else { out.push(0xdc); pushU16(v.length); }
            for (let i = 0; i < v.length; i++) write(v[i]);
            return;
        }
        const keys = Object.keys(v);
        if (keys.length < 16) out.push(0x80 | keys.length);
        else { out.push(0xde); pushU16(keys.length); }
        for (const k of keys) { write(k); write(v[k]); }
    };
    write(val);
    return new Uint8Array(out);
}

function bcifIntCol(name, vals, IntDataType) {
    const arr = new Int32Array(vals);
    return { name, data: { data: new Uint8Array(arr.buffer), encoding: [{ kind: 'ByteArray', type: IntDataType.Int32 }] } };
}

function bcifFixedCol(name, vals, factor, bcifLite, maskArr) {
    const scaled = new Int32Array(vals.map((v) => Number.isFinite(v) ? Math.round(v * factor) : 0));
    const col = {
        name,
        data: {
            data: new Uint8Array(scaled.buffer),
            encoding: [
                { kind: 'FixedPoint', factor, srcType: bcifLite.FloatDataType.Float32 },
                { kind: 'ByteArray', type: bcifLite.IntDataType.Int32 },
            ],
        },
    };
    if (maskArr) col.mask = { data: new Uint8Array(maskArr), encoding: [{ kind: 'ByteArray', type: bcifLite.IntDataType.Uint8 }] };
    return col;
}

function bcifStrCol(name, strs, IntDataType, literalQuestionMark) {
    const uniq = [], idxMap = new Map(), indices = new Int32Array(strs.length);
    for (let i = 0; i < strs.length; i++) {
        const s = strs[i];
        if (!literalQuestionMark && (s === '.' || s === '?' || s === '')) { indices[i] = -1; continue; }
        let ui = idxMap.get(s);
        if (ui === undefined) { ui = uniq.length; uniq.push(s); idxMap.set(s, ui); }
        indices[i] = ui;
    }
    const offsets = new Int32Array(uniq.length + 1);
    let pos = 0;
    for (let i = 0; i < uniq.length; i++) { offsets[i] = pos; pos += uniq[i].length; }
    offsets[uniq.length] = pos;
    return {
        name,
        data: {
            data: new Uint8Array(indices.buffer),
            encoding: [{
                kind: 'StringArray',
                dataEncoding: [{ kind: 'ByteArray', type: IntDataType.Int32 }],
                stringData: uniq.join(''),
                offsetEncoding: [{ kind: 'ByteArray', type: IntDataType.Int32 }],
                offsets: new Uint8Array(offsets.buffer),
            }],
        },
    };
}

(async () => {
    let passed = 0;
    const cifText = buildTestCif();

    // 1. Live worker execution + field-for-field parity + Transferable neutering check
    const envOk = loadEnv('ok');
    assert.strictEqual(envOk.py2dmolWorkers.isSupported(), true, 'Worker pool should report supported');
    envOk.py2dmolWorkers.prewarm(2);
    const wRes = await envOk.py2dmolWorkers.parseTextAsync(cifText, { format: 'cif', useBiounit: false, fast: true });
    assert(Array.isArray(wRes) && wRes.length === 1, 'Expected 1 unpacked worker frame');
    const parsedMain = envOk.parseCIF(cifText);
    const mArr = parsedMain.models || parsedMain.frames;
    const mRes = envOk.convertParsedToFrameData(mArr[0], null, parsedMain.chemCompMap, false, null, parsedMain.structConn, parsedMain.chemCompBondMap);

    const wf = wRes[0];
    assert.strictEqual(wf.coords.length, mRes.coords.length, 'Residue/position count mismatch');
    for (let i = 0; i < wf.coords.length; i++) {
        assert(Math.abs(wf.coords[i][0] - mRes.coords[i][0]) < 1e-9, 'coord x mismatch at ' + i);
        assert(Math.abs(wf.coords[i][1] - mRes.coords[i][1]) < 1e-9, 'coord y mismatch at ' + i);
        assert(Math.abs(wf.coords[i][2] - mRes.coords[i][2]) < 1e-9, 'coord z mismatch at ' + i);
        assert.strictEqual(wf.position_types[i], mRes.position_types[i], 'positionType mismatch at ' + i);
        assert.strictEqual(wf.chains[i], mRes.chains[i], 'chain mismatch at ' + i);
        assert.strictEqual(wf.residue_numbers[i], mRes.residue_numbers[i], 'resNum mismatch at ' + i);
        assert.strictEqual(wf.position_elements[i], mRes.position_elements[i], 'atom element mismatch at ' + i);
    }
    const expectedPairs = new Set();
    for (const [a, b] of (mRes.bonds || [])) {
        expectedPairs.add(Math.min(a, b) + '-' + Math.max(a, b));
    }
    const gotPairs = new Set((wf.bonds || []).map(([a, b]) => Math.min(a, b) + '-' + Math.max(a, b)));
    assert.strictEqual(gotPairs.size, expectedPairs.size, 'bonds count mismatch');
    for (const key of expectedPairs) assert(gotPairs.has(key), 'missing bond ' + key);
    assert.deepStrictEqual(wf.covalentLinks || [], mRes.covalentLinks || [], 'covalentLinks mismatch');
    assert.strictEqual(!!wf.sidechains, !!mRes.sidechains, 'sidechains presence mismatch');
    if (wf.sidechains && mRes.sidechains) {
        assert.strictEqual(wf.sidechains.pos.length, mRes.sidechains.pos.length, 'sidechains pos count mismatch');
        for (let k = 0; k < wf.sidechains.coef.length; k++) {
            assert(Math.abs(wf.sidechains.coef[k] - mRes.sidechains.coef[k]) < 1e-6, 'sidechain coef mismatch');
        }
    }
    console.log('PASS worker parseAndConvert parity matches main thread field-for-field');
    passed++;

    const statsAfterParse = envOk.py2dmolWorkers.getStats();
    assert(statsAfterParse.completed >= 1 && statsAfterParse.fallbackCount === 0, 'Expected completed worker task with zero fallbacks');
    assert(statsAfterParse.transferredBytes > 0, 'Expected positive transferredBytes');

    // 2. BinaryCIF live worker parseAndConvertBCIF parity check (including 1FBL assembly + disulfides)
    {
        const bcifRaw = new envOk.Uint8Array(readBcifFixture('1cbs_full.bcif'));
        const beforeFallbacks = envOk.py2dmolWorkers.getStats().fallbackCount;
        const wBcif = await envOk.py2dmolWorkers.parseTextAsync(bcifRaw, { biounit: true });
        const afterFallbacks = envOk.py2dmolWorkers.getStats().fallbackCount;
        assert.strictEqual(afterFallbacks, beforeFallbacks, 'Worker parseAndConvertBCIF should not fall back');
        const mainBcif = envOk.parseBcifFramesDirect(bcifRaw, true);
        assert.strictEqual(wBcif.length, 1);
        assert.strictEqual(wBcif[0].coords.length, mainBcif.length ? mainBcif[0].coords.length : 0);
        assert.deepStrictEqual(Array.from(wBcif[0].residue_numbers), Array.from(mainBcif[0].residue_numbers));
        assert.strictEqual(bcifRaw.byteLength > 0, true, 'Caller BCIF buffer must not be detached');

        // A1/PF11/L6: multi-op BinaryCIF assembly (1fbl.bcif.gz) runs on direct path + worker with disulfide parity
        const fblGz = path.join(__dirname, 'fixtures', 'loaders', '1fbl.bcif.gz');
        const fblRaw = new envOk.Uint8Array(zlib.gunzipSync(fs.readFileSync(fblGz)));
        const mainFbl = envOk.parseBcifFramesDirect(fblRaw, true);
        assert(Array.isArray(mainFbl) && mainFbl.length === 1, 'PF11: parseBcifFramesDirect handles 1FBL assembly directly without returning null');
        const beforeFblFb = envOk.py2dmolWorkers.getStats().fallbackCount;
        const wFbl = await envOk.py2dmolWorkers.parseTextAsync(fblRaw, { biounit: true, verifyTransfer: true });
        assert.strictEqual(envOk.py2dmolWorkers.getStats().fallbackCount, beforeFblFb, 'Worker parseAndConvertBCIF 1FBL must not fall back');
        assert.strictEqual(wFbl.length, 1);
        assert.strictEqual(mainFbl[0].coords.length, 800, '1FBL main BCIF positions');
        assert.strictEqual(wFbl[0].coordsFlat.length, 2400, '1FBL worker packed coordsFlat');
        assert(wFbl[0].coordsFlat instanceof envOk.Float64Array, 'Worker packed coordsFlat preserves Float64Array');
        assert.deepStrictEqual(Array.from(wFbl[0].chains), Array.from(mainFbl[0].chains), '1FBL chain copy names match');
        const normPairs = (xs) => Array.from(xs || [], (p) => [p[0], p[1]]);
        assert.deepStrictEqual(normPairs(wFbl[0].disulfideResidues), normPairs(mainFbl[0].disulfideResidues), 'L6/U5: 1FBL disulfideResidues match across copies');
        assert.deepStrictEqual(normPairs(wFbl[0].disulfideResidues), [[178, 366], [578, 766]], 'L6/U5: 1FBL declares both assembly copy disulfides');
        assert.strictEqual(envOk.py2dmolWorkers.getStats().lastZeroCopyVerified, true, 'Worker parseAndConvertBCIF Transferable handoff verified');

        console.log('PASS worker parseAndConvertBCIF matches main thread');
        passed++;
    }

    // 3. computeGeometryAsync Transferable check
    const geomIn = new envOk.Float32Array([1, 2, 3, 4, 5, 6, 7, 8, 9]);
    const geomOut = await envOk.py2dmolWorkers.computeGeometryAsync(geomIn, 3, true);
    assert(geomOut && geomOut.ok && geomOut.frames && geomOut.frames.length === 27 && geomOut.summary && geomOut.summary[3] > 0, 'Expected valid computeGeometryAsync frames/summary');
    assert.strictEqual(envOk.py2dmolWorkers.getStats().lastZeroCopyVerified, true, 'Expected Transferable input ArrayBuffer to become neutered (byteLength === 0)');
    console.log('PASS computeGeometryAsync Transferable zero-copy verification');
    passed++;
    envOk.py2dmolWorkers.terminate();

    // 4. CSP SecurityError synchronous block fallback
    const envSyncCsp = loadEnv('csp-sync');
    let syncFbCalled = 0;
    const syncFb = await envSyncCsp.py2dmolWorkers.parseTextAsync(cifText, { format: 'cif' }, () => {
        syncFbCalled++;
        return [{ fromFallback: 'csp-sync' }];
    });
    assert(syncFbCalled === 1 && Array.isArray(syncFb) && syncFb[0].fromFallback === 'csp-sync', 'Blocked worker should invoke syncFallback cleanly');
    const sCsp = envSyncCsp.py2dmolWorkers.getStats();
    assert.strictEqual(sCsp.workerBlocked, true, 'CSP SecurityError should set workerBlocked=true');
    assert(sCsp.fallbackCount >= 1, 'CSP SecurityError should increment fallbackCount');
    console.log('PASS CSP synchronous SecurityError trips workerBlocked cleanly');
    passed++;

    // 5. CSP async worker.onerror fallback before any task completes
    const envAsyncCsp = loadEnv('csp-async');
    let asyncFbCalled = 0;
    const asyncFb = await envAsyncCsp.py2dmolWorkers.parseTextAsync(cifText, { format: 'cif' }, () => {
        asyncFbCalled++;
        return [{ fromFallback: 'csp-async' }];
    });
    assert(asyncFbCalled === 1 && Array.isArray(asyncFb) && asyncFb[0].fromFallback === 'csp-async', 'Async worker error should fall back cleanly');
    const aCsp = envAsyncCsp.py2dmolWorkers.getStats();
    assert.strictEqual(aCsp.workerBlocked, true, 'Async onerror before first completion should set workerBlocked=true');
    assert(aCsp.fallbackCount >= 1, 'Async onerror should increment fallbackCount');
    console.log('PASS CSP asynchronous onerror fallback and cleanup');
    passed++;

    // 6. M5 lifecycle hardening: terminate() rejects pending, resetStats() keeps everCompleted, deterministic error rethrows, timeout evicts slot
    {
        const envHang = loadEnv('ok');
        const hangSlot = envHang.py2dmolWorkers.prewarm(1);
        assert.strictEqual(hangSlot, 1);
        // Replace worker postMessage after first ping completes so everCompleted = true
        await envHang.py2dmolWorkers.runTask('ping', {});
        envHang.py2dmolWorkers.resetStats();

        // Dispatch a task whose response never arrives, then terminate()
        const pend = envHang.py2dmolWorkers.runTask('ping', {}, [], 5000);
        // Make MockWorker drop responses by stubbing onmessage via evaluate in worker realm? Wait: test timeout cleanly using hang worker
        // First wait a tick? No: terminate() immediately while pend is still in flight
        envHang.py2dmolWorkers.terminate();
        await assert.rejects(() => pend, /worker-terminated/);

        // Spawn fresh worker on envHang after resetStats(), simulate crash via runTask + error
        let hung = false;
        const origWorker = envHang.Worker;
        envHang.Worker = function HangingWorker(url) {
            const w = new origWorker(url);
            const origPost = w.postMessage;
            w.postMessage = (m, t) => {
                if (hung && m && m.cmd === 'buildSurface') {
                    // hang silently
                    return;
                }
                if (m && m.cmd === 'buildSurface') {
                    // Simulate deterministic error response
                    setTimeout(() => {
                        if (w.onmessage) w.onmessage({ data: { id: m.id, ok: false, error: 'deterministic-boom' } });
                    }, 0);
                    return;
                }
                origPost.call(w, m, t);
            };
            w._triggerCrash = () => {
                if (w.onerror) w.onerror({ message: 'later-crash' });
            };
            return w;
        };
        await assert.rejects(() => envHang.py2dmolWorkers.buildSurfaceAsync({
            coords: new Float32Array([0, 0, 0, 1, 0, 0, 0, 1, 0, 0, 0, 1]),
            owners: new Int32Array([0, 0, 0, 0]),
            chains: new Uint16Array([0, 0, 0, 0]),
            chainNames: ['A'],
        }, {}), /deterministic-boom/);
        assert.strictEqual(envHang.py2dmolWorkers.getStats().fallbackCount, 0, 'M5: deterministic error must NOT fall back to main thread');

        // Timeout test
        hung = true;
        await assert.rejects(() => envHang.py2dmolWorkers.buildSurfaceAsync({
            coords: new Float32Array([0, 0, 0, 1, 0, 0, 0, 1, 0, 0, 0, 1]),
            owners: new Int32Array([0, 0, 0, 0]),
            chains: new Uint16Array([0, 0, 0, 0]),
            chainNames: ['A'],
        }, { workerTimeoutMs: 40 }), /worker-timeout/);
        assert.strictEqual(envHang.py2dmolWorkers.getStats().workerBlocked, false, 'M5: resetStats + post-completion crash/timeout preserves supported status');
        envHang.py2dmolWorkers.terminate();
        console.log('PASS M5 terminate rejection, resetStats/everCompleted guard, deterministic error & timeout');
        passed++;
    }

    // 7. M3 worker BCIF hardening, L5 >65535 chains Uint32Array, and M5 queue/eviction/cancelKey/timeout semantics
    {
        const envQ = loadEnv('ok');
        const bcifLite = envQ.bcifLite;
        const I = bcifLite.IntDataType;

        // 7a. Block 0 empty atom_site + block 1 atom_site with masked & '?' coord rows
        const workerBcifOk = encodeMsgPack({
            encoder: 'worker-m3',
            version: '0.3',
            dataBlocks: [
                {
                    header: 'EMPTY0',
                    categories: [{ name: '_atom_site', rowCount: 0, columns: [bcifIntCol('id', [], I)] }],
                },
                {
                    header: 'FULL1',
                    categories: [{
                        name: '_atom_site',
                        rowCount: 3,
                        columns: [
                            bcifStrCol('group_PDB', ['ATOM', 'ATOM', 'ATOM'], I),
                            bcifStrCol('type_symbol', ['C', 'C', 'C'], I),
                            bcifStrCol('label_atom_id', ['CA', 'CA', 'CA'], I),
                            bcifStrCol('label_comp_id', ['ALA', 'GLY', 'VAL'], I),
                            bcifStrCol('label_asym_id', ['A', 'A', 'A'], I),
                            bcifIntCol('label_seq_id', [1, 2, 3], I),
                            bcifStrCol('Cartn_x', ['?', '1.0', '5.5'], I, true),
                            bcifFixedCol('Cartn_y', [2.0, 2.0, 6.5], 1000, bcifLite, [0, 1, 0]),
                            bcifFixedCol('Cartn_z', [3.0, 3.0, 7.5], 1000, bcifLite),
                            bcifFixedCol('B_iso_or_equiv', [80.0, 80.0, 90.0], 100, bcifLite),
                            bcifIntCol('pdbx_PDB_model_num', [1, 1, 1], I),
                        ],
                    }],
                },
            ],
        });
        const wMultiFrames = await envQ.py2dmolWorkers.parseTextAsync(workerBcifOk, {});
        assert.strictEqual(wMultiFrames.length, 1);
        assert.strictEqual(wMultiFrames[0].coords.length, 1, 'Worker BCIF skips empty block 0, string ?, and masked rows');
        assert(Math.abs(wMultiFrames[0].coords[0][0] - 5.5) < 1e-4);
        assert.strictEqual(envQ.py2dmolWorkers.getStats().fallbackCount, 0);

        // 7b. Worker BCIF rejects short column and missing Cartn_z loudly (zero main-thread fallback)
        const workerShortCol = encodeMsgPack({
            encoder: 'w-short',
            version: '0.3',
            dataBlocks: [{
                header: 'SHORT',
                categories: [{
                    name: '_atom_site',
                    rowCount: 2,
                    columns: [
                        bcifFixedCol('Cartn_x', [1.0], 1000, bcifLite),
                        bcifFixedCol('Cartn_y', [2.0, 2.0], 1000, bcifLite),
                        bcifFixedCol('Cartn_z', [3.0, 3.0], 1000, bcifLite),
                    ],
                }],
            }],
        });
        const workerNoZ = encodeMsgPack({
            encoder: 'w-noz',
            version: '0.3',
            dataBlocks: [{
                header: 'NOZ',
                categories: [{
                    name: '_atom_site',
                    rowCount: 1,
                    columns: [bcifFixedCol('Cartn_x', [1.0], 1000, bcifLite), bcifFixedCol('Cartn_y', [2.0], 1000, bcifLite)],
                }],
            }],
        });
        let badFb = 0;
        await assert.rejects(() => envQ.py2dmolWorkers.parseTextAsync(workerShortCol, {}, () => { badFb++; }), /rowCount|length/);
        await assert.rejects(() => envQ.py2dmolWorkers.parseTextAsync(workerNoZ, {}, () => { badFb++; }), /missing required Cartn_x\/y\/z/);
        assert.strictEqual(badFb, 0, 'Worker deterministic BCIF errors must not fall back to main thread');

        // 7c. >65535 chains in worker parseTextAsync produces Uint32Array for heavyAtoms.chains
        {
            const nCh = 65540;
            const lines = [
                'data_BIGCH', '#', 'loop_',
                '_atom_site.group_PDB', '_atom_site.id', '_atom_site.type_symbol', '_atom_site.label_atom_id',
                '_atom_site.label_comp_id', '_atom_site.label_asym_id', '_atom_site.label_seq_id',
                '_atom_site.Cartn_x', '_atom_site.Cartn_y', '_atom_site.Cartn_z', '_atom_site.pdbx_PDB_model_num',
            ];
            for (let i = 0; i < nCh; i++) {
                lines.push(`ATOM ${i + 1} C CA ALA C${i} 1 ${(i % 50).toFixed(1)} 0.0 0.0 1`);
            }
            const bigCif = lines.join('\n') + '\n';
            const bigFrames = await envQ.py2dmolWorkers.parseTextAsync(bigCif, { format: 'cif', keepHeavyAtoms: true });
            assert.strictEqual(bigFrames.length, 1);
            assert(bigFrames[0].heavyAtoms && bigFrames[0].heavyAtoms.chains.constructor.name === 'Uint32Array',
                'L5: worker _convertWorkerModels selects Uint32Array for >65535 chains');
            assert.strictEqual(bigFrames[0].heavyAtoms.chains[nCh - 1], nCh - 1);
        }
        envQ.py2dmolWorkers.terminate();

        // 7d. Queue watchdog starts on dispatchEntry, _evictSlot isolates failing slot, cancelKey drops superseded queued tasks, parseTextAsync rethrows timeout
        const envPool = loadEnv('ok');
        const OrigW = envPool.Worker;
        let slotCounter = 0;
        envPool.Worker = function TimedWorker(url) {
            const w = new OrigW(url);
            const sid = slotCounter++;
            const origPost = w.postMessage;
            w.postMessage = (m, t) => {
                if (m && m.cmd === 'buildSurface' && m.opts && m.opts._mode) {
                    const mode = m.opts._mode;
                    if (mode === 'hang') return;
                    const delay = mode === 'slow' ? 110 : 5;
                    setTimeout(() => {
                        if (!w._dead && w.onmessage) {
                            w.onmessage({
                                data: {
                                    id: m.id,
                                    ok: true,
                                    mesh: { mode, sid, positions: new Float32Array(0), normals: new Float32Array(0), resIds: new Int32Array(0), indices: new Uint32Array(0) },
                                },
                            });
                        }
                    }, delay);
                    return;
                }
                origPost.call(w, m, t);
            };
            return w;
        };
        envPool.py2dmolWorkers.prewarm(4);
        const dummyAtoms = {
            coords: new Float32Array([0, 0, 0, 1, 0, 0, 0, 1, 0, 0, 0, 1]),
            owners: new Int32Array([0, 0, 0, 0]),
            chains: new Uint16Array([0, 0, 0, 0]),
            chainNames: ['A'],
        };
        // Saturate all 4 slots with 110ms tasks, then queue fast task with 70ms timeout
        // If timeout started at enqueue time it would fail (< 110ms); starting at dispatch makes it pass.
        const slow4 = [0, 1, 2, 3].map(() => envPool.py2dmolWorkers.buildSurfaceAsync(dummyAtoms, { _mode: 'slow', workerTimeoutMs: 500 }));
        const queuedFast = envPool.py2dmolWorkers.buildSurfaceAsync(dummyAtoms, { _mode: 'fast', workerTimeoutMs: 70 });
        const [, queuedFastRes] = await Promise.all([Promise.all(slow4), queuedFast]);
        assert.strictEqual(queuedFastRes.mode, 'fast', 'M5: queued task watchdog starts on dispatch, not enqueue');

        // Saturate 1 hang slot (times out at 40ms -> evicted) + 3 slow slots (110ms), queue task A (superseded -> null) & B
        const hangP = envPool.py2dmolWorkers.buildSurfaceAsync(dummyAtoms, { _mode: 'hang', workerTimeoutMs: 40 });
        const busy3 = [0, 1, 2].map(() => envPool.py2dmolWorkers.buildSurfaceAsync(dummyAtoms, { _mode: 'slow', workerTimeoutMs: 500 }));
        const supA = envPool.py2dmolWorkers.buildSurfaceAsync(dummyAtoms, { _mode: 'fast', cancelKey: 'surf:v1', workerTimeoutMs: 500 });
        const supB = envPool.py2dmolWorkers.buildSurfaceAsync(dummyAtoms, { _mode: 'fast', cancelKey: 'surf:v1', workerTimeoutMs: 500 });
        await assert.rejects(() => hangP, /worker-timeout/);
        assert.strictEqual(await supA, null, 'M5: superseded buildSurfaceAsync resolves to null');
        const [, supBRes] = await Promise.all([Promise.all(busy3), supB]);
        assert.strictEqual(supBRes.mode, 'fast', 'M5: _evictSlot preserves queued tasks and cancelKey delivers latest task');

        // Also check raw runTask cancelKey rejection while pool is saturated
        const busy4Raw = [0, 1, 2, 3].map(() => envPool.py2dmolWorkers.buildSurfaceAsync(dummyAtoms, { _mode: 'slow', workerTimeoutMs: 500 }));
        const rawA = envPool.py2dmolWorkers.runTask('buildSurface', { opts: { _mode: 'fast' } }, [], 500, 'raw:v1');
        const rawB = envPool.py2dmolWorkers.runTask('buildSurface', { opts: { _mode: 'fast' } }, [], 500, 'raw:v1');
        await assert.rejects(() => rawA, /worker-task-superseded/);
        const [, rawBRes] = await Promise.all([Promise.all(busy4Raw), rawB]);
        assert.strictEqual(rawBRes.ok, true, 'M5: raw runTask cancelKey supersedes older queued entry');

        // parseTextAsync rethrows worker-timeout rather than invoking main-thread fallback
        envPool.py2dmolWorkers.terminate();
        const envPtTimeout = loadEnv('ok');
        const OrigW2 = envPtTimeout.Worker;
        envPtTimeout.Worker = function HangParseWorker(url) {
            const w = new OrigW2(url);
            const origPost = w.postMessage;
            w.postMessage = (m, t) => {
                if (m && m.cmd === 'parseAndConvert') return;
                origPost.call(w, m, t);
            };
            return w;
        };
        let ptFallbackCalled = 0;
        await assert.rejects(
            () => envPtTimeout.py2dmolWorkers.parseTextAsync(cifText, { format: 'cif', workerTimeoutMs: 35 }, () => { ptFallbackCalled++; }),
            /worker-timeout/
        );
        assert.strictEqual(ptFallbackCalled, 0, 'M5: parseTextAsync rethrows timeout instead of silently rerunning on main thread');
        envPool.py2dmolWorkers.terminate();
        envPtTimeout.py2dmolWorkers.terminate();

        console.log('PASS M3/L5 worker checks and M5 queue/eviction/cancelKey/parseTextAsync timeout');
        passed++;
    }

    // 8. IDW projection cache-miss fallback on changed options & Int32Array >65535 chains in buildSurfaceAsync
    {
        const envP = loadEnv('ok');
        const surfPositions = new Float32Array([0, 0, 0, 10, 0, 0]);
        const cloudPositions = new Float32Array([0, 0, 0, 11, 0, 0]);
        const cloudValues = new Float32Array([0.2, 0.9]);
        // First projection warms worker cache for cacheKey='idw-k1' with cutoff=20
        const vWide = await envP.py2dmolWorkers.projectToSurfaceAsync({
            cacheKey: 'idw-k1',
            surfPositions,
            surfCentre: [0, 0, 0],
            cloudPositions,
            cloudValues,
        }, { cutoff: 20.0, power: 1.0, maxNeighbors: 4 });
        assert(vWide && vWide.length === 2 && vWide[0] > 0.21, `wide IDW incorporates far neighbor (got ${vWide && vWide[0]})`);

        // Second call changes IDW options AND omits surfPositions/cloudPositions -> must NOT return stale cached weights
        const vMissNoGeom = await envP.py2dmolWorkers.projectToSurfaceAsync({
            cacheKey: 'idw-k1',
            surfCentre: [0, 0, 0],
            cloudValues,
        }, { cutoff: 2.0, power: 2.0, maxNeighbors: 4 });
        assert.strictEqual(vMissNoGeom, null, 'changed IDW options without geometry returns null via cacheMiss instead of stale weights');

        // Calling again with full geometry & changed IDW options recomputes accurately
        const vTight = await envP.py2dmolWorkers.projectToSurfaceAsync({
            cacheKey: 'idw-k1',
            surfPositions,
            surfCentre: [0, 0, 0],
            cloudPositions,
            cloudValues,
        }, { cutoff: 2.0, power: 2.0, maxNeighbors: 4 });
        assert(vTight && vTight.length === 2 && Math.abs(vTight[0] - 0.2) < 1e-4,
            `changed IDW options with geometry recomputes tight cutoff accurately (got ${vTight && vTight[0]})`);

        // buildSurfaceAsync preserves >65535 Int32Array chain IDs in worker copy without 16-bit truncation
        const bigCoords = [];
        for (const x of [-1, 1]) for (const y of [-1, 1]) for (const z of [-1, 1]) bigCoords.push(x, y, z);
        const chains32 = new Int32Array([0, 70000, 70001, 70002, 0, 70000, 70001, 70002]);
        const chainNames = new Array(70003).fill('A');
        chainNames[70000] = 'BIG';
        const bigMesh = await envP.py2dmolWorkers.buildSurfaceAsync({
            coords: new Float32Array(bigCoords),
            owners: chains32,
            chains: chains32,
            chainNames,
        }, { sigma: 1.0, iso: 0.7, spacing: 0.55, adaptSmall: false });
        assert(bigMesh && bigMesh.vertexCount > 10, 'buildSurfaceAsync handles Int32Array chain IDs > 65535 cleanly');
        envP.py2dmolWorkers.terminate();
        console.log('PASS IDW cache-miss fallback on changed options & Int32Array >65535 chains');
        passed++;
    }

    // 9. Empty valid CIF returns [] without main fallback, and cacheMiss deletes knownProjectionKeys
    {
        const envEmpty = loadEnv('ok');
        const OrigWE = envEmpty.Worker;
        let cacheOnlyQueries = 0;
        envEmpty.Worker = function EmptyCifWorker(url) {
            const w = new OrigWE(url);
            const origPost = w.postMessage;
            w.postMessage = (m, t) => {
                if (m && m.cmd === 'parseAndConvert') {
                    setTimeout(() => {
                        if (w.onmessage) w.onmessage({ data: { id: m.id, ok: true, frames: [], needMainThread: false } });
                    }, 0);
                    return;
                }
                if (m && m.cmd === 'projectToSurface' && !m.surfPositions) {
                    cacheOnlyQueries++;
                }
                origPost.call(w, m, t);
            };
            return w;
        };
        let emptyFallbackCalled = 0;
        const emptyRes = await envEmpty.py2dmolWorkers.parseTextAsync('data_empty\n', { format: 'cif' }, () => { emptyFallbackCalled++; return ['fallback']; });
        assert.strictEqual(Array.from(emptyRes).length, 0, 'empty valid CIF returns [] cleanly');
        assert.strictEqual(emptyFallbackCalled, 0, 'empty valid CIF does not trigger main-thread fallback');

        const sp = new Float32Array([0, 0, 0]);
        const cp = new Float32Array([0, 0, 0, 5, 0, 0]);
        const cv = new Float32Array([0.1, 0.9]);
        await envEmpty.py2dmolWorkers.projectToSurfaceAsync({ cacheKey: 'k-miss', surfPositions: sp, surfCentre: [0, 0, 0], cloudPositions: cp, cloudValues: cv }, { cutoff: 10 });
        const miss1 = await envEmpty.py2dmolWorkers.projectToSurfaceAsync({ cacheKey: 'k-miss', surfCentre: [0, 0, 0], cloudValues: cv }, { cutoff: 2 });
        assert.strictEqual(miss1, null);
        const beforeSecondNoGeom = cacheOnlyQueries;
        const miss2 = await envEmpty.py2dmolWorkers.projectToSurfaceAsync({ cacheKey: 'k-miss', surfCentre: [0, 0, 0], cloudValues: cv }, { cutoff: 2 });
        assert.strictEqual(miss2, null);
        assert.strictEqual(cacheOnlyQueries, beforeSecondNoGeom, 'cacheMiss clears knownProjectionKeys so geometryless retry skips worker round-trip');
        envEmpty.py2dmolWorkers.terminate();
        console.log('PASS empty CIF fast-path & cacheMiss knownProjectionKeys cleanup');
        passed++;
    }

    // 10. AbortSignal cancellation: pre-aborted, mid-parse worker terminate+replace (PF18), queued cancel, and listener cleanup
    {
        const envAbort = loadEnv('ok');
        envAbort.navigator.hardwareConcurrency = 2; // maxPoolSize() = 2
        const createdWorkers = [];
        const OrigWA = envAbort.Worker;
        envAbort.Worker = function TrackedAbortWorker(url) {
            const w = new OrigWA(url);
            createdWorkers.push(w);
            const origPost = w.postMessage;
            w.postMessage = (m, t) => {
                if (m && m.cmd === 'parseAndConvert' && typeof m.text === 'string' && m.text.includes('data_SLOW_PARSE')) {
                    // Simulate a slow CPU-bound worker parse (~800ms) unless terminated
                    w._slowTimer = setTimeout(() => {
                        if (!w._dead) origPost.call(w, m, t);
                    }, 800);
                    return;
                }
                origPost.call(w, m, t);
            };
            const origTerm = w.terminate;
            w.terminate = () => {
                if (w._slowTimer) { clearTimeout(w._slowTimer); w._slowTimer = null; }
                origTerm();
            };
            return w;
        };

        // Spy AbortSignal helper counting addEventListener/removeEventListener pairs
        function trackedSignal(controller) {
            const sig = controller.signal;
            let adds = 0, removes = 0;
            const origAdd = sig.addEventListener.bind(sig);
            const origRem = sig.removeEventListener.bind(sig);
            const wrapped = {
                get aborted() { return sig.aborted; },
                get reason() { return sig.reason; },
                addEventListener(type, fn, opts) { adds++; return origAdd(type, fn, opts); },
                removeEventListener(type, fn, opts) { removes++; return origRem(type, fn, opts); },
                counts: () => ({ adds, removes }),
            };
            return wrapped;
        }

        // 10a. Already-aborted signal rejects with AbortError before creating workers or invoking fallback
        const acPre = new AbortController();
        acPre.abort();
        let preFbCalled = 0;
        await assert.rejects(
            () => envAbort.py2dmolWorkers.parseTextAsync(cifText, { format: 'cif', signal: acPre.signal }, () => { preFbCalled++; }),
            (e) => e && e.name === 'AbortError'
        );
        assert.strictEqual(preFbCalled, 0, 'Pre-aborted signal must not invoke main-thread fallback');
        assert.strictEqual(envAbort.py2dmolWorkers.getStats().workersCreated, 0, 'Pre-aborted signal must not spawn workers');
        assert.strictEqual(envAbort.py2dmolWorkers.getStats().dispatched, 0, 'Pre-aborted signal must not increment dispatched');

        // Also check pre-aborted signal when workerBlocked (CSP fallback path)
        const envBlockedPre = loadEnv('csp-sync');
        let blockedPreFb = 0;
        await assert.rejects(
            () => envBlockedPre.py2dmolWorkers.parseTextAsync(cifText, { format: 'cif', signal: acPre.signal }, () => { blockedPreFb++; }),
            (e) => e && e.name === 'AbortError'
        );
        assert.strictEqual(blockedPreFb, 0, 'Pre-aborted signal must reject before CSP main-thread fallback');

        // 10b. Saturate all 2 workers with slow parses, cancel worker 1 mid-parse + queued task 3, verify immediate unblocked load
        const slowCif = cifText.replace('data_WORKER_TEST', 'data_SLOW_PARSE');
        const ac1 = new AbortController();
        const sig1 = trackedSignal(ac1);
        const ac2 = new AbortController();
        const sig2 = trackedSignal(ac2);
        const acQueued = new AbortController();
        const sigQueued = trackedSignal(acQueued);

        let fbOnAbort = 0;
        const pSlow1 = envAbort.py2dmolWorkers.parseTextAsync(slowCif, { format: 'cif', signal: sig1 }, () => { fbOnAbort++; });
        const pSlow2 = envAbort.py2dmolWorkers.parseTextAsync(slowCif, { format: 'cif', signal: sig2 }, () => { fbOnAbort++; });
        const pQueued = envAbort.py2dmolWorkers.parseTextAsync(cifText, { format: 'cif', signal: sigQueued }, () => { fbOnAbort++; });

        // Wait one tick so pSlow1 & pSlow2 are dispatched on the 2 workers and pQueued is in taskQueue
        await new Promise((r) => setTimeout(r, 10));
        assert.strictEqual(envAbort.py2dmolWorkers.getStats().activeWorkers, 2);
        const workersBeforeAbort = createdWorkers.length;

        // Cancel queued task: must reject with AbortError without terminating running workers
        acQueued.abort();
        await assert.rejects(() => pQueued, (e) => e && e.name === 'AbortError');
        assert.strictEqual(createdWorkers.filter((w) => w._dead).length, 0, 'Cancelling queued task must not kill active workers');
        assert.strictEqual(sigQueued.counts().adds, 1);
        assert.strictEqual(sigQueued.counts().removes, 1);

        // Cancel active slow task 1: must terminate its worker, replace it, and allow an immediate fast parse (< 250ms, not 800ms)
        const tCancel0 = Date.now();
        ac1.abort();
        await assert.rejects(() => pSlow1, (e) => e && e.name === 'AbortError');
        assert.strictEqual(fbOnAbort, 0, 'Aborted worker parse must not fall back to main thread');
        assert(createdWorkers.some((w) => w._dead), 'Cancelling active worker parse must terminate the busy worker (PF18)');
        assert(envAbort.py2dmolWorkers.getStats().workersCreated >= workersBeforeAbort, 'Worker slot freed/replaced');
        assert.strictEqual(sig1.counts().adds, 1);
        assert.strictEqual(sig1.counts().removes, 1);

        // Immediately run a fast parse while pSlow2 is still hanging on worker 2
        const acFast = new AbortController();
        const sigFast = trackedSignal(acFast);
        const fastRes = await envAbort.py2dmolWorkers.parseTextAsync(cifText, { format: 'cif', signal: sigFast });
        const fastElapsedMs = Date.now() - tCancel0;
        assert(Array.isArray(fastRes) && fastRes.length === 1, 'Subsequent fast parse succeeds while sibling slow worker is still busy');
        assert(fastElapsedMs < 350, `Subsequent load should not be blocked behind cancelled 800ms parse (took ${fastElapsedMs}ms)`);
        assert.strictEqual(sigFast.counts().adds, 1);
        assert.strictEqual(sigFast.counts().removes, 1);

        // Clean up pSlow2 via abort
        ac2.abort();
        await assert.rejects(() => pSlow2, (e) => e && e.name === 'AbortError');
        assert.strictEqual(envAbort.py2dmolWorkers.getStats().activeWorkers, 0);
        assert.strictEqual(sig2.counts().adds, 1);
        assert.strictEqual(sig2.counts().removes, 1);

        envAbort.py2dmolWorkers.terminate();
        console.log('PASS AbortSignal pre-abort, mid-parse worker cancel/replace (PF18), queued cancel, and listener cleanup');
        passed++;
    }

    if (passed !== EXPECTED_CHECKS) {
        console.error(`worker_pool.js: FAIL: ${passed} checks ran, expected ${EXPECTED_CHECKS} - a pass must mean every check ran (update EXPECTED_CHECKS when adding one)`);
        process.exit(1);
    }
    console.log(`worker_pool.js: ${passed}/${EXPECTED_CHECKS} checks OK`);
})();
