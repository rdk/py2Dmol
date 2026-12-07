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
const EMBED_MIN = path.join(ROOT, 'py2Dmol/resources/bundles/py2Dmol.embed.min.js');

function loadEmbedBundle() {
    const code = fs.readFileSync(EMBED_MIN, 'utf8');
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
    vm.runInNewContext(code, ctxObj, { filename: 'py2Dmol.embed.min.js' });
    assert(ctxObj.py2Dmol && typeof ctxObj.py2Dmol.frameFromText === 'function', 'embed bundle failed to expose py2Dmol');
    assert(ctxObj.bcifLite && typeof ctxObj.bcifLite.parseBcif === 'function', 'embed bundle failed to expose bcifLite');
    return ctxObj;
}

async function runTests() {
    const ctx = loadEmbedBundle();
    const { py2Dmol } = ctx;

    // 1. 1CBS exact frame parity: BinaryCIF vs mmCIF text
    const cifText = fs.readFileSync(path.join(BCIF_FIXTURES, '1cbs_updated.cif'), 'utf8');
    const bcifBytes = new Uint8Array(fs.readFileSync(path.join(BCIF_FIXTURES, '1cbs_full.bcif')));

    const cifFrame = py2Dmol.frameFromText(cifText);
    const bcifFrame = py2Dmol.frameFromText(bcifBytes);
    const bcifFrameAlias = py2Dmol.frameFromBinary(bcifBytes.buffer.slice(0));

    assert.strictEqual(bcifFrame.coords.length, cifFrame.coords.length, '1CBS coords.length mismatch');
    assert.deepStrictEqual(Array.from(bcifFrame.chains), Array.from(cifFrame.chains), '1CBS chains mismatch');
    assert.deepStrictEqual(Array.from(bcifFrame.residue_numbers), Array.from(cifFrame.residue_numbers), '1CBS residue_numbers mismatch');
    assert.deepStrictEqual(Array.from(bcifFrame.position_names), Array.from(cifFrame.position_names), '1CBS position_names mismatch');
    assert.deepStrictEqual(Array.from(bcifFrame.position_types), Array.from(cifFrame.position_types), '1CBS position_types mismatch');
    assert.strictEqual(bcifFrame.bonds.length, cifFrame.bonds.length, '1CBS bonds count mismatch');
    assert.deepStrictEqual(Array.from(bcifFrameAlias.residue_numbers), Array.from(bcifFrame.residue_numbers));

    let maxCoordErr = 0;
    let maxPlddtErr = 0;
    for (let i = 0; i < cifFrame.coords.length; i++) {
        for (let k = 0; k < 3; k++) {
            const d = Math.abs(bcifFrame.coords[i][k] - cifFrame.coords[i][k]);
            if (d > maxCoordErr) maxCoordErr = d;
            assert(d < 1e-3, `1CBS coord[${i}][${k}] diff ${d} >= 1e-3`);
        }
        const dp = Math.abs((bcifFrame.plddts[i] || 0) - (cifFrame.plddts[i] || 0));
        if (dp > maxPlddtErr) maxPlddtErr = dp;
        assert(dp < 1e-2, `1CBS plddt[${i}] diff ${dp} >= 1e-2`);
    }

    if (cifFrame.sidechains && bcifFrame.sidechains) {
        assert.strictEqual(bcifFrame.sidechains.pos.length, cifFrame.sidechains.pos.length, '1CBS sidechain count mismatch');
    }

    // 2. AFDB v6 BinaryCIF structure (TP53 / P04637) + timing
    const afBytes = new Uint8Array(fs.readFileSync(path.join(BCIF_FIXTURES, 'AF-P04637-F1-model_v6.bcif')));
    for (let w = 0; w < 3; w++) py2Dmol.frameFromText(afBytes);
    const t0 = performance.now();
    const afFrame = py2Dmol.frameFromBinary(afBytes);
    const parseMs = performance.now() - t0;
    assert.strictEqual(afFrame.coords.length, 393, 'TP53 residue count expected 393');
    for (let i = 0; i < afFrame.coords.length; i++) {
        assert(Number.isFinite(afFrame.coords[i][0]) && Number.isFinite(afFrame.coords[i][1]) && Number.isFinite(afFrame.coords[i][2]));
        assert(afFrame.plddts[i] >= 0 && afFrame.plddts[i] <= 100);
    }

    // 3. Gzipped .bcif.gz via framesFromTextAsync (DecompressionStream('gzip') fallback cleanly if Worker blocked in VM)
    const gzBytes = new Uint8Array(zlib.gzipSync(bcifBytes));
    assert.throws(() => py2Dmol.frameFromText(gzBytes), /requires async parsing/);
    const gzFrames = await py2Dmol.framesFromTextAsync(gzBytes);
    assert.strictEqual(gzFrames.length, 1);
    assert.strictEqual(gzFrames[0].coords.length, cifFrame.coords.length);

    // 4. Optional multi-op biounit structure (21nr.bcif in sibling molstar examples)
    const biounitPath = path.join(MOLSTAR_EXAMPLES, '21nr.bcif');
    let biounitNote = 'skipped';
    if (fs.existsSync(biounitPath)) {
        const buBytes = new Uint8Array(fs.readFileSync(biounitPath));
        const asuFrames = py2Dmol.framesFromBinary(buBytes, { biounit: false });
        const bioFrames = py2Dmol.framesFromBinary(buBytes, { biounit: true });
        assert(asuFrames[0].coords.length > 500, '21nr ASU must parse');
        assert(bioFrames[0].coords.length >= asuFrames[0].coords.length, '21nr biounit >= ASU');
        biounitNote = `asu=${asuFrames[0].coords.length} -> bio=${bioFrames[0].coords.length}`;
    }

    console.log(
        `OK: py2Dmol BCIF parity passed (1CBS ${cifFrame.coords.length} pos, maxCoordErr=${maxCoordErr.toExponential(2)}, maxB=${maxPlddtErr.toExponential(2)}, AF-P04637=${parseMs.toFixed(2)}ms, gz=ok, 21nr:${biounitNote})`,
    );
}

runTests().catch((err) => {
    console.error(err);
    process.exit(1);
});
