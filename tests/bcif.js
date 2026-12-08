'use strict';

const fs = require('fs');
const path = require('path');
const vm = require('vm');
const assert = require('assert');
const zlib = require('zlib');
const { performance } = require('perf_hooks');

const ROOT = path.dirname(__dirname);
const BCIF_FIXTURES = path.resolve(ROOT, '../bcif-lite/tests/fixtures');
const MOLSTAR_EXAMPLES = path.resolve(ROOT, '../_OTHERS/molstar/data/examples');

function loadSourceModules() {
    const noopEl = () => ({
        id: '',
        className: '',
        style: {},
        dataset: {},
        children: [],
        addEventListener() {},
        removeEventListener() {},
        setAttribute() {},
        appendChild() {},
        querySelector() { return null; },
        querySelectorAll() { return []; },
        getBoundingClientRect() { return { left: 0, top: 0, width: 300, height: 300 }; },
    });
    const ctxObj = {
        console,
        Math, Number, String, Array, Object, Boolean, RegExp, Error, TypeError, RangeError,
        Set, Map, WeakSet, WeakMap,
        Uint8Array, Int8Array, Uint16Array, Int16Array, Uint32Array, Int32Array,
        Float32Array, Float64Array, ArrayBuffer, DataView, Promise, JSON,
        TextDecoder, TextEncoder, Blob, Response, URL,
        DecompressionStream: globalThis.DecompressionStream,
        setTimeout, clearTimeout,
        performance,
        navigator: { hardwareConcurrency: 4 },
        document: {
            head: noopEl(),
            body: noopEl(),
            createElement: noopEl,
            createDocumentFragment: noopEl,
            getElementById: () => null,
            querySelector: () => null,
        },
        Event: function Event() {},
        CustomEvent: function CustomEvent() {},
        addEventListener() {},
        removeEventListener() {},
        dispatchEvent() {},
    };
    ctxObj.window = ctxObj;
    ctxObj.self = ctxObj;
    ctxObj.globalThis = ctxObj;
    vm.createContext(ctxObj);
    for (const rel of [
        'src/io/math.js',
        'src/io/sidechains.js',
        'src/io/bonds.js',
        'src/io/bcif.js',
        'src/io/parse.js',
        'src/io/parse_bcif.js',
        'src/parts/embed.js',
    ]) {
        vm.runInContext(fs.readFileSync(path.join(ROOT, rel), 'utf8'), ctxObj, { filename: rel });
    }
    assert(ctxObj.py2Dmol && typeof ctxObj.py2Dmol.frameFromText === 'function', 'source modules failed to expose py2Dmol');
    assert(ctxObj.bcifLite && typeof ctxObj.bcifLite.parseBcif === 'function', 'source modules failed to expose bcifLite');
    return ctxObj;
}

// Minimal deterministic MsgPack encoder for self-contained BinaryCIF fixtures (zero external deps)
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
                else {
                    out.push(0xd2);
                    pushU32(v >>> 0);
                }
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

function int32Col(name, vals, IntDataType) {
    const arr = new Int32Array(vals);
    return {
        name,
        data: {
            data: new Uint8Array(arr.buffer, arr.byteOffset, arr.byteLength),
            encoding: [{ kind: 'ByteArray', type: IntDataType.Int32 }],
        },
    };
}

function fixedFloatCol(name, vals, factor, bcifLite, maskArr) {
    const scaled = new Int32Array(vals.map((v) => Number.isFinite(v) ? Math.round(v * factor) : 0));
    const col = {
        name,
        data: {
            data: new Uint8Array(scaled.buffer, scaled.byteOffset, scaled.byteLength),
            encoding: [
                { kind: 'FixedPoint', factor, srcType: bcifLite.FloatDataType.Float32 },
                { kind: 'ByteArray', type: bcifLite.IntDataType.Int32 },
            ],
        },
    };
    if (maskArr) {
        const m = new Uint8Array(maskArr);
        col.mask = {
            data: m,
            encoding: [{ kind: 'ByteArray', type: bcifLite.IntDataType.Uint8 }],
        };
    }
    return col;
}

function stringCol(name, strs, IntDataType) {
    const uniq = [];
    const idxMap = new Map();
    const indices = new Int32Array(strs.length);
    for (let i = 0; i < strs.length; i++) {
        const s = strs[i];
        if (s === '.' || s === '?' || s === '') {
            indices[i] = -1;
            continue;
        }
        let ui = idxMap.get(s);
        if (ui === undefined) {
            ui = uniq.length;
            uniq.push(s);
            idxMap.set(s, ui);
        }
        indices[i] = ui;
    }
    const offsets = new Int32Array(uniq.length + 1);
    let pos = 0;
    for (let i = 0; i < uniq.length; i++) {
        offsets[i] = pos;
        pos += uniq[i].length;
    }
    offsets[uniq.length] = pos;
    return {
        name,
        data: {
            data: new Uint8Array(indices.buffer, indices.byteOffset, indices.byteLength),
            encoding: [{
                kind: 'StringArray',
                dataEncoding: [{ kind: 'ByteArray', type: IntDataType.Int32 }],
                stringData: uniq.join(''),
                offsetEncoding: [{ kind: 'ByteArray', type: IntDataType.Int32 }],
                offsets: new Uint8Array(offsets.buffer, offsets.byteOffset, offsets.byteLength),
            }],
        },
    };
}

function buildSyntheticTestFiles(bcifLite) {
    // 2 protein residues (ALA: 0,0,0 -> x=0 preserved!) + GLY
    const atoms = [
        { grp: 'ATOM', id: 1, el: 'N', atom: 'N', comp: 'ALA', ch: 'A', seq: 1, x: -1.4, y: 0.0, z: 0.0, b: 91.5 },
        { grp: 'ATOM', id: 2, el: 'C', atom: 'CA', comp: 'ALA', ch: 'A', seq: 1, x: 0.0, y: 0.0, z: 0.0, b: 92.0 },
        { grp: 'ATOM', id: 3, el: 'C', atom: 'C', comp: 'ALA', ch: 'A', seq: 1, x: 1.5, y: 0.2, z: 0.0, b: 91.0 },
        { grp: 'ATOM', id: 4, el: 'O', atom: 'O', comp: 'ALA', ch: 'A', seq: 1, x: 2.0, y: 1.3, z: 0.0, b: 90.0 },
        { grp: 'ATOM', id: 5, el: 'C', atom: 'CB', comp: 'ALA', ch: 'A', seq: 1, x: 0.3, y: -1.4, z: 0.4, b: 88.0 },
        { grp: 'ATOM', id: 6, el: 'N', atom: 'N', comp: 'GLY', ch: 'A', seq: 2, x: 2.4, y: -0.9, z: 0.1, b: 85.0 },
        { grp: 'ATOM', id: 7, el: 'C', atom: 'CA', comp: 'GLY', ch: 'A', seq: 2, x: 3.8, y: -0.7, z: 0.2, b: 86.0 },
        { grp: 'ATOM', id: 8, el: 'C', atom: 'C', comp: 'GLY', ch: 'A', seq: 2, x: 4.5, y: 0.6, z: 0.1, b: 84.0 },
        { grp: 'ATOM', id: 9, el: 'O', atom: 'O', comp: 'GLY', ch: 'A', seq: 2, x: 5.7, y: 0.8, z: 0.2, b: 83.0 },
    ];
    const rowCount = atoms.length;
    const cifLines = [
        'data_SYNTH',
        'loop_',
        '_atom_site.group_PDB',
        '_atom_site.id',
        '_atom_site.type_symbol',
        '_atom_site.label_atom_id',
        '_atom_site.label_comp_id',
        '_atom_site.label_asym_id',
        '_atom_site.label_seq_id',
        '_atom_site.Cartn_x',
        '_atom_site.Cartn_y',
        '_atom_site.Cartn_z',
        '_atom_site.B_iso_or_equiv',
        '_atom_site.pdbx_PDB_model_num',
        ...atoms.map((a) => `${a.grp} ${a.id} ${a.el} ${a.atom} ${a.comp} ${a.ch} ${a.seq} ${a.x.toFixed(3)} ${a.y.toFixed(3)} ${a.z.toFixed(3)} ${a.b.toFixed(2)} 1`),
    ].join('\n') + '\n';

    const I = bcifLite.IntDataType;
    const msg = {
        encoder: 'py2dmol-test',
        version: '0.3',
        dataBlocks: [
            // Block 0 intentionally omits atom_site to verify multi-block atom_site selection
            {
                header: 'META_ONLY',
                categories: [{ name: '_audit', rowCount: 1, columns: [stringCol('note', ['header'], I)] }],
            },
            {
                header: 'SYNTH',
                categories: [{
                    name: '_atom_site',
                    rowCount,
                    columns: [
                        stringCol('group_PDB', atoms.map((a) => a.grp), I),
                        int32Col('id', atoms.map((a) => a.id), I),
                        stringCol('type_symbol', atoms.map((a) => a.el), I),
                        stringCol('label_atom_id', atoms.map((a) => a.atom), I),
                        stringCol('label_comp_id', atoms.map((a) => a.comp), I),
                        stringCol('label_asym_id', atoms.map((a) => a.ch), I),
                        int32Col('label_seq_id', atoms.map((a) => a.seq), I),
                        fixedFloatCol('Cartn_x', atoms.map((a) => a.x), 1000, bcifLite),
                        fixedFloatCol('Cartn_y', atoms.map((a) => a.y), 1000, bcifLite),
                        fixedFloatCol('Cartn_z', atoms.map((a) => a.z), 1000, bcifLite),
                        fixedFloatCol('B_iso_or_equiv', atoms.map((a) => a.b), 100, bcifLite),
                        int32Col('pdbx_PDB_model_num', atoms.map(() => 1), I),
                    ],
                }],
            },
        ],
    };
    return { cifLines, bcifBytes: encodeMsgPack(msg) };
}

async function runTests() {
    const ctx = loadSourceModules();
    const { py2Dmol, bcifLite } = ctx;

    // 1. Self-contained synthetic BinaryCIF parity + multi-block atom_site selection + x:0 preservation
    const { cifLines, bcifBytes } = buildSyntheticTestFiles(bcifLite);
    const cifSynth = py2Dmol.frameFromText(cifLines);
    const bcifSynth = py2Dmol.frameFromBinary(bcifBytes);
    assert.strictEqual(bcifSynth.coords.length, cifSynth.coords.length, 'Synthetic BCIF residue count parity');
    assert.strictEqual(bcifSynth.coords[0][0], 0, 'x === 0 coordinate preserved faithfully');
    assert.deepStrictEqual(Array.from(bcifSynth.chains), Array.from(cifSynth.chains));
    assert.deepStrictEqual(Array.from(bcifSynth.position_names), Array.from(cifSynth.position_names));

    const gzSynth = new Uint8Array(zlib.gzipSync(bcifBytes));
    assert.throws(() => py2Dmol.frameFromText(gzSynth), /requires async parsing/);
    const gzFrames = await py2Dmol.framesFromTextAsync(gzSynth);
    assert.strictEqual(gzFrames.length, 1);
    assert.strictEqual(gzFrames[0].coords.length, 2);

    // 2. M3 BinaryCIF hardening tests (bounds, zero factor, column length mismatch, masked coords)
    const rleBad = encodeMsgPack({
        encoder: 'bad',
        version: '0.3',
        dataBlocks: [{
            header: 'BAD_RLE',
            categories: [{
                name: '_atom_site',
                rowCount: 1,
                columns: [{
                    name: 'id',
                    data: {
                        data: new Uint8Array(new Int32Array([1, 50000000]).buffer),
                        encoding: [
                            { kind: 'RunLength', srcSize: 50000000, srcType: bcifLite.IntDataType.Int32 },
                            { kind: 'ByteArray', type: bcifLite.IntDataType.Int32 },
                        ],
                    },
                }],
            }],
        }],
    });
    assert.throws(() => bcifLite.parseBcif(rleBad).blocks[0].getCategory('atom_site').getColumn('id').toInt32Array(), /exceeds safe limit/);

    const fpZeroBad = encodeMsgPack({
        encoder: 'bad',
        version: '0.3',
        dataBlocks: [{
            header: 'BAD_FP',
            categories: [{
                name: '_atom_site',
                rowCount: 1,
                columns: [fixedFloatCol('Cartn_x', [1.0], 0, bcifLite)],
            }],
        }],
    });
    assert.throws(() => bcifLite.parseBcif(fpZeroBad).blocks[0].getCategory('atom_site').getColumn('Cartn_x').toFloat32Array(), /FixedPoint factor/);

    const mismatchCol = encodeMsgPack({
        encoder: 'bad',
        version: '0.3',
        dataBlocks: [{
            header: 'MISMATCH',
            categories: [{
                name: '_atom_site',
                rowCount: 2,
                columns: [
                    int32Col('id', [1, 2], bcifLite.IntDataType.Int32),
                    fixedFloatCol('Cartn_x', [1.0], 1000, bcifLite),
                    fixedFloatCol('Cartn_y', [0.0, 0.0], 1000, bcifLite),
                    fixedFloatCol('Cartn_z', [0.0, 0.0], 1000, bcifLite),
                ],
            }],
        }],
    });
    assert.throws(() => py2Dmol.frameFromBinary(mismatchCol), /rowCount/);

    // Masked row skipped while unmasked x:0 row preserved
    const maskedBytes = encodeMsgPack({
        encoder: 'mask-test',
        version: '0.3',
        dataBlocks: [{
            header: 'MASK',
            categories: [{
                name: '_atom_site',
                rowCount: 2,
                columns: [
                    stringCol('group_PDB', ['ATOM', 'ATOM'], bcifLite.IntDataType),
                    stringCol('type_symbol', ['C', 'C'], bcifLite.IntDataType),
                    stringCol('label_atom_id', ['CA', 'CA'], bcifLite.IntDataType),
                    stringCol('label_comp_id', ['ALA', 'GLY'], bcifLite.IntDataType),
                    stringCol('label_asym_id', ['A', 'A'], bcifLite.IntDataType),
                    int32Col('label_seq_id', [1, 2], bcifLite.IntDataType),
                    fixedFloatCol('Cartn_x', [0.0, 5.0], 1000, bcifLite, [0, 1]),
                    fixedFloatCol('Cartn_y', [1.0, 6.0], 1000, bcifLite, [0, 0]),
                    fixedFloatCol('Cartn_z', [2.0, 7.0], 1000, bcifLite, [0, 0]),
                    fixedFloatCol('B_iso_or_equiv', [80.0, 90.0], 100, bcifLite),
                    int32Col('pdbx_PDB_model_num', [1, 1], bcifLite.IntDataType),
                ],
            }],
        }],
    });
    const maskedFrames = py2Dmol.framesFromBinary(maskedBytes);
    assert.strictEqual(maskedFrames[0].coords.length, 1, 'Masked NotPresent coordinate atom skipped');
    assert.deepStrictEqual(Array.from(maskedFrames[0].coords[0]), [0, 1, 2], 'Valid x=0 coordinate preserved');

    // 3. Optional real external fixtures when sibling repos are present on disk
    let extNote = 'synthetic-only';
    const cif1cbs = path.join(BCIF_FIXTURES, '1cbs_updated.cif');
    const bcif1cbs = path.join(BCIF_FIXTURES, '1cbs_full.bcif');
    const afPath = path.join(BCIF_FIXTURES, 'AF-P04637-F1-model_v6.bcif');
    if (fs.existsSync(cif1cbs) && fs.existsSync(bcif1cbs) && fs.existsSync(afPath)) {
        const cifText = fs.readFileSync(cif1cbs, 'utf8');
        const bcifBytesReal = new Uint8Array(fs.readFileSync(bcif1cbs));
        const cifFrame = py2Dmol.frameFromText(cifText);
        const bcifFrame = py2Dmol.frameFromBinary(bcifBytesReal);
        assert.strictEqual(bcifFrame.coords.length, cifFrame.coords.length);
        for (let i = 0; i < cifFrame.coords.length; i++) {
            for (let k = 0; k < 3; k++) {
                assert(Math.abs(bcifFrame.coords[i][k] - cifFrame.coords[i][k]) < 1e-3);
            }
        }
        const afBytes = new Uint8Array(fs.readFileSync(afPath));
        const t0 = performance.now();
        const afFrame = py2Dmol.frameFromBinary(afBytes);
        const parseMs = performance.now() - t0;
        assert.strictEqual(afFrame.coords.length, 393);
        extNote = `1CBS=${cifFrame.coords.length}, AF-P04637=${parseMs.toFixed(2)}ms`;
        const biounitPath = path.join(MOLSTAR_EXAMPLES, '21nr.bcif');
        if (fs.existsSync(biounitPath)) {
            const buBytes = new Uint8Array(fs.readFileSync(biounitPath));
            const bioFrames = py2Dmol.framesFromBinary(buBytes, { biounit: true });
            assert(bioFrames[0].coords.length > 500);
            extNote += `, 21nr=${bioFrames[0].coords.length}`;
        }
    }

    console.log(`OK: py2Dmol BCIF self-contained + M3 hardening passed (${extNote})`);
}

runTests().catch((err) => {
    console.error(err);
    process.exit(1);
});
