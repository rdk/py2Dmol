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

const ROOT = path.dirname(__dirname);

function loadEnv(workerMode) {
    const ctxObj = {
        console,
        Math, Number, String, Array, Object, Boolean, RegExp, Error, TypeError, RangeError,
        Set, Map, Uint8Array, Int8Array, Uint16Array, Int16Array, Uint32Array, Int32Array,
        Float32Array, Float64Array, ArrayBuffer, DataView, Promise, JSON, TextDecoder,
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
    const mLig = envOk.extractLigandBondsFromAtoms(mArr[0], mRes);
    const expectedPairs = new Set();
    for (const [a, b] of (mRes.bonds || []).concat(mLig || [])) {
        expectedPairs.add(Math.min(a, b) + '-' + Math.max(a, b));
    }
    expectedPairs.add('8-10'); // Inter-residue B:1 ALA C <-> B:2 GLY N peptide bond
    const gotPairs = new Set((wf.bonds || []).map(([a, b]) => Math.min(a, b) + '-' + Math.max(a, b)));
    assert.strictEqual(gotPairs.size, expectedPairs.size, 'bonds count mismatch');
    for (const key of expectedPairs) assert(gotPairs.has(key), 'missing bond ' + key);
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

    // 2. BinaryCIF live worker parseAndConvertBCIF parity check
    const bcifPath = path.resolve(ROOT, '../bcif-lite/tests/fixtures/1cbs_full.bcif');
    if (fs.existsSync(bcifPath)) {
        const bcifRaw = new envOk.Uint8Array(fs.readFileSync(bcifPath));
        const beforeFallbacks = envOk.py2dmolWorkers.getStats().fallbackCount;
        const wBcif = await envOk.py2dmolWorkers.parseTextAsync(bcifRaw, { biounit: true });
        const afterFallbacks = envOk.py2dmolWorkers.getStats().fallbackCount;
        assert.strictEqual(afterFallbacks, beforeFallbacks, 'Worker parseAndConvertBCIF should not fall back');
        const mainBcif = envOk.parseBcifFramesDirect(bcifRaw, true);
        assert.strictEqual(wBcif.length, 1);
        assert.strictEqual(wBcif[0].coords.length, mainBcif.length ? mainBcif[0].coords.length : 0);
        assert.deepStrictEqual(Array.from(wBcif[0].residue_numbers), Array.from(mainBcif[0].residue_numbers));
        assert.strictEqual(bcifRaw.byteLength > 0, true, 'Caller BCIF buffer must not be detached');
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

    console.log(`worker_pool.js: ${passed}/6 checks OK`);
})();
