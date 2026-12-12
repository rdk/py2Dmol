// ============================================================================
// src/io/parse_bcif.js
// --------------------
// AI Context: BINARYCIF TO FRAME / MODEL ADAPTER
// - Bridges vendored bcif-lite columnar BinaryCIF tables directly into
//   parseCIF / parseCIFFramesDirect structures with zero text expansion.
// ============================================================================

function _py2dmolInitBcifReader(bcifApi, stagesApi, biounitApi) {
const BCIF_CATS_NO_BIO = [
    'atom_site',
    'struct_conn',
    'chem_comp',
    'chem_comp_bond',
    'entity_poly_seq',
];

const BCIF_CATS_BIO = [
    'atom_site',
    'struct_conn',
    'chem_comp',
    'chem_comp_bond',
    'entity_poly_seq',
    'pdbx_struct_assembly_gen',
    'pdbx_struct_oper_list',
];

const _BCIF_STD_AA = new Set([
    'ALA', 'ARG', 'ASN', 'ASP', 'CYS', 'GLU', 'GLN', 'GLY', 'HIS', 'ILE',
    'LEU', 'LYS', 'MET', 'PHE', 'PRO', 'SER', 'THR', 'TRP', 'TYR', 'VAL',
]);

function isBinaryCifInput(input) {
    if (!input || typeof input === 'string') return false;
    return input instanceof Uint8Array
        || input instanceof ArrayBuffer
        || (typeof ArrayBuffer !== 'undefined' && ArrayBuffer.isView(input));
}

function _toBcifUint8(input) {
    if (input instanceof Uint8Array) {
        return input.constructor === Uint8Array
            ? input
            : new Uint8Array(input.buffer, input.byteOffset, input.byteLength);
    }
    if (input instanceof ArrayBuffer) return new Uint8Array(input);
    if (typeof ArrayBuffer !== 'undefined' && ArrayBuffer.isView(input)) {
        return new Uint8Array(input.buffer, input.byteOffset, input.byteLength);
    }
    throw new TypeError('py2Dmol: expected BinaryCIF Uint8Array, ArrayBuffer, or ArrayBufferView');
}

function isGzipBinaryInput(input) {
    if (!isBinaryCifInput(input)) return false;
    const b = _toBcifUint8(input);
    return b.byteLength >= 2 && b[0] === 0x1f && b[1] === 0x8b;
}

async function decompressGzipBinaryAsync(input, opts = null) {
    const bytes = _toBcifUint8(input);
    if (!isGzipBinaryInput(bytes)) return bytes;
    if (typeof DecompressionStream !== 'function') {
        throw new Error('py2Dmol: gzip DecompressionStream is unavailable in this environment');
    }
    const maxBytes = (opts && Number.isFinite(opts.maxGzipBytes) && opts.maxGzipBytes > 0)
        ? opts.maxGzipBytes
        : (256 * 1024 * 1024);
    const copy = new Uint8Array(bytes.byteLength);
    copy.set(bytes);
    const stream = new Blob([copy]).stream().pipeThrough(new DecompressionStream('gzip'));
    const reader = stream.getReader();
    const chunks = [];
    let total = 0;
    try {
        while (true) {
            const { done, value } = await reader.read();
            if (done) break;
            if (value && value.byteLength) {
                total += value.byteLength;
                if (total > maxBytes) {
                    try { await reader.cancel(); } catch (_) {}
                    throw new Error(`py2Dmol: decompressed BinaryCIF exceeds ${maxBytes} bytes`);
                }
                chunks.push(value);
            }
        }
    } finally {
        try { reader.releaseLock(); } catch (_) {}
    }
    const out = new Uint8Array(total);
    let off = 0;
    for (let i = 0; i < chunks.length; i++) {
        out.set(chunks[i], off);
        off += chunks[i].byteLength;
    }
    return out;
}

function _selectBcifBlock(file) {
    const blocks = file && file.blocks;
    if (!blocks || !blocks.length) return null;
    let firstWithCat = null;
    for (let i = 0; i < blocks.length; i++) {
        const blk = blocks[i];
        if (!blk || typeof blk.getCategory !== 'function') continue;
        const as = blk.getCategory('atom_site');
        if (as) {
            if (as.rowCount > 0) return blk;
            if (!firstWithCat) firstWithCat = blk;
        }
    }
    return firstWithCat || blocks[0];
}

function _bcifColReader(col) {
    if (!col) return null;
    const dict = typeof col.toStringDictionary === 'function' ? col.toStringDictionary() : null;
    if (dict) {
        const idx = dict.indices;
        const vals = dict.values;
        return { dict, idx, vals, get(i) { return vals[idx[i]]; } };
    }
    return { dict: null, idx: null, vals: null, get(i) { return col.str(i); } };
}

function _bcifCategoryToLoop(cat, prefix) {
    if (!cat || !cat.rowCount || !cat.columnNames.length) return null;
    const names = cat.columnNames;
    const cols = new Array(names.length);
    const readers = new Array(names.length);
    const colObjs = new Array(names.length);
    for (let c = 0; c < names.length; c++) {
        cols[c] = prefix + names[c];
        const col = cat.getColumn(names[c]);
        colObjs[c] = col;
        readers[c] = _bcifColReader(col);
    }
    const rows = new Array(cat.rowCount);
    for (let r = 0; r < cat.rowCount; r++) {
        const row = new Array(names.length);
        for (let c = 0; c < names.length; c++) {
            const col = colObjs[c];
            if (col && col.valueKind(r) !== 0) {
                row[c] = '';
            } else {
                row[c] = readers[c] ? readers[c].get(r) : '';
            }
        }
        rows[r] = row;
    }
    return [cols, rows];
}

function _extractBcifMeta(block, wantBio) {
    const structConn = [];
    const chemCompBondMap = new Map();
    const chemCompMap = new Map();
    const smallEntities = new Set();
    const bioLoops = wantBio ? [] : null;

    if (!block) {
        return { structConn, chemCompBondMap, chemCompMap, smallEntities, bioLoops };
    }

    const scCat = block.getCategory('struct_conn');
    if (scCat && scCat.rowCount > 0) {
        const cType = scCat.getColumn('conn_type_id');
        const cP1LA = scCat.getColumn('ptnr1_label_asym_id');
        const cP1AA = scCat.getColumn('ptnr1_auth_asym_id');
        const cP1LS = scCat.getColumn('ptnr1_label_seq_id');
        const cP1AS = scCat.getColumn('ptnr1_auth_seq_id');
        const cP1AT = scCat.getColumn('ptnr1_label_atom_id');
        const cP2LA = scCat.getColumn('ptnr2_label_asym_id');
        const cP2AA = scCat.getColumn('ptnr2_auth_asym_id');
        const cP2LS = scCat.getColumn('ptnr2_label_seq_id');
        const cP2AS = scCat.getColumn('ptnr2_auth_seq_id');
        const cP2AT = scCat.getColumn('ptnr2_label_atom_id');

        const pickStr = (row, colA, colB) => {
            if (colA && colA.valueKind(row) === 0) {
                const v = colA.str(row);
                if (v) return v;
            }
            if (colB && colB.valueKind(row) === 0) {
                const v = colB.str(row);
                if (v) return v;
            }
            return null;
        };
        const pickSeq = (row, colA, colB) => {
            if (colA && colA.valueKind(row) === 0) return colA.int(row);
            if (colB && colB.valueKind(row) === 0) return colB.int(row);
            return NaN;
        };

        for (let r = 0; r < scCat.rowCount; r++) {
            const tp = cType ? cType.str(r) : 'covale';
            if (tp !== 'covale' && tp !== 'disulf') continue;
            const chain1 = pickStr(r, cP1LA, cP1AA);
            const chain2 = pickStr(r, cP2LA, cP2AA);
            const seq1 = pickSeq(r, cP1LS, cP1AS);
            const seq2 = pickSeq(r, cP2LS, cP2AS);
            const atom1 = cP1AT ? cP1AT.str(r) : '';
            const atom2 = cP2AT ? cP2AT.str(r) : '';
            if (chain1 && atom1 && chain2 && atom2) {
                structConn.push({ chain1, seq1, atom1, chain2, seq2, atom2, type: tp });
            }
        }
    }

    const ccbCat = block.getCategory('chem_comp_bond');
    if (ccbCat && ccbCat.rowCount > 0) {
        const cComp = ccbCat.getColumn('comp_id');
        const cA1 = ccbCat.getColumn('atom_id_1');
        const cA2 = ccbCat.getColumn('atom_id_2');
        const cVo = ccbCat.getColumn('value_order');
        const cPvo = ccbCat.getColumn('pdbx_value_order');
        if (cComp && cA1 && cA2) {
            const compR = _bcifColReader(cComp);
            const a1R = _bcifColReader(cA1);
            const a2R = _bcifColReader(cA2);
            const voR = _bcifColReader(cVo);
            const pvoR = _bcifColReader(cPvo);
            for (let r = 0; r < ccbCat.rowCount; r++) {
                const compId = compR.get(r);
                const atom1 = a1R.get(r);
                const atom2 = a2R.get(r);
                if (!compId || !atom1 || !atom2) continue;
                let orderStr = '';
                if (cPvo && cPvo.valueKind(r) === 0) orderStr = pvoR.get(r);
                if (!orderStr && cVo && cVo.valueKind(r) === 0) orderStr = voR.get(r);
                if (!orderStr) orderStr = 'SING';
                let arr = chemCompBondMap.get(compId);
                if (!arr) { arr = []; chemCompBondMap.set(compId, arr); }
                let order = 1;
                const up = String(orderStr).toUpperCase();
                if (up.includes('DOUB')) order = 2;
                else if (up.includes('TRIP')) order = 3;
                arr.push({ atom1, atom2, order });
            }
        }
    }

    const ccCat = block.getCategory('chem_comp');
    if (ccCat && ccCat.rowCount > 0) {
        const cId = ccCat.getColumn('id');
        const cType = ccCat.getColumn('type');
        const cMon = ccCat.getColumn('mon_nstd_flag');
        if (cId && cType) {
            for (let r = 0; r < ccCat.rowCount; r++) {
                const resName = cId.str(r).trim();
                const type = cType.str(r).trim();
                const monNstd = cMon && cMon.valueKind(r) === 0 ? cMon.str(r).trim() : null;
                if (!resName || !type) continue;
                let mappedType = null;
                if (type.includes('RNA linking')) mappedType = 'R';
                else if (type.includes('DNA linking')) mappedType = 'D';
                else if (type.includes('peptide linking') || type.includes('L-peptide linking')) mappedType = 'P';
                const isModified = monNstd === 'n' || monNstd === 'y' || monNstd === 'Y';
                chemCompMap.set(resName, { type: mappedType, isModified, originalType: type });
            }
        }
    }

    const epsCat = block.getCategory('entity_poly_seq');
    if (epsCat && epsCat.rowCount > 0) {
        const cEnt = epsCat.getColumn('entity_id');
        if (cEnt) {
            const counts = new Map();
            const entR = _bcifColReader(cEnt);
            for (let r = 0; r < epsCat.rowCount; r++) {
                const id = entR.get(r);
                if (id !== '') counts.set(id, (counts.get(id) || 0) + 1);
            }
            for (const [id, n] of counts) {
                if (n <= 8) smallEntities.add(id);
            }
        }
    }

    if (wantBio && bioLoops) {
        const asmCat = block.getCategory('pdbx_struct_assembly_gen');
        const opCat = block.getCategory('pdbx_struct_oper_list');
        const asmL = _bcifCategoryToLoop(asmCat, '_pdbx_struct_assembly_gen.');
        const opL = _bcifCategoryToLoop(opCat, '_pdbx_struct_oper_list.');
        if (asmL) bioLoops.push(asmL);
        if (opL) bioLoops.push(opL);
    }

    return { structConn, chemCompBondMap, chemCompMap, smallEntities, bioLoops };
}

function _prepareAtomSiteAccess(atomSite, smallEntities, wantHeavy = false) {
    const rowCount = atomSite.rowCount | 0;
    const cRec = atomSite.getColumn('group_PDB');
    const cAtom = atomSite.getColumn('label_atom_id');
    const cRes = atomSite.getColumn('label_comp_id');
    const cChain = atomSite.getColumn('label_asym_id') || atomSite.getColumn('auth_asym_id');
    const cSeq = atomSite.getColumn('label_seq_id') || atomSite.getColumn('auth_seq_id');
    const cAuthSeq = atomSite.getColumn('auth_seq_id');
    const cX = atomSite.getColumn('Cartn_x');
    const cY = atomSite.getColumn('Cartn_y');
    const cZ = atomSite.getColumn('Cartn_z');
    const cB = atomSite.getColumn('B_iso_or_equiv');
    const cEl = atomSite.getColumn('type_symbol');
    const cModel = atomSite.getColumn('pdbx_PDB_model_num') || atomSite.getColumn('model_no');
    const cEntity = smallEntities.size > 0 ? atomSite.getColumn('label_entity_id') : null;
    const cAlt = wantHeavy ? atomSite.getColumn('label_alt_id') : null;

    const rRec = _bcifColReader(cRec);
    const rAtom = _bcifColReader(cAtom);
    const rRes = _bcifColReader(cRes);
    const rChain = _bcifColReader(cChain);
    const rEl = _bcifColReader(cEl);
    const rEntity = _bcifColReader(cEntity);
    const rAlt = _bcifColReader(cAlt);

    let atomTags = null;
    if (rAtom && rAtom.dict) {
        const vals = rAtom.vals;
        atomTags = new Uint8Array(vals.length);
        for (let i = 0; i < vals.length; i++) {
            const v = vals[i];
            if (v === 'CA') atomTags[i] = 3;
            else if (v === "C4'" || v === 'C4*') atomTags[i] = 4;
            else if (v === 'N') atomTags[i] = 1;
            else if (v === 'C' || v === 'O' || v === 'OXT') atomTags[i] = 2;
        }
    }

    let resTags = null;
    if (rRes && rRes.dict) {
        const vals = rRes.vals;
        resTags = new Uint8Array(vals.length);
        for (let i = 0; i < vals.length; i++) {
            const v = vals[i];
            if (v === 'HOH') resTags[i] = 1;
            else if (v === 'PRO') resTags[i] = 2;
            else if (_BCIF_STD_AA.has(v)) resTags[i] = 3;
        }
    }

    let smallEntTags = null;
    if (rEntity && rEntity.dict) {
        const vals = rEntity.vals;
        smallEntTags = new Uint8Array(vals.length);
        for (let i = 0; i < vals.length; i++) {
            if (smallEntities.has(vals[i])) smallEntTags[i] = 1;
        }
    }

    if (!cX || !cY || !cZ) {
        throw new Error('py2Dmol: BinaryCIF atom_site is missing required Cartn_x/y/z coordinate column');
    }
    const xArr = cX.toFloat32Array(true);
    const yArr = cY.toFloat32Array(true);
    const zArr = cZ.toFloat32Array(true);
    const bArr = cB ? cB.toFloat32Array(true) : null;
    const seqArr = cSeq ? cSeq.toInt32Array() : null;
    const authSeqArr = (cAuthSeq && cAuthSeq !== cSeq) ? cAuthSeq.toInt32Array() : null;
    const modelArr = cModel ? cModel.toInt32Array() : null;
    const reqCols = [
        ['Cartn_x', xArr], ['Cartn_y', yArr], ['Cartn_z', zArr],
        ['B_iso_or_equiv', bArr], ['seq_id', seqArr],
        ['auth_seq_id', authSeqArr], ['model_num', modelArr],
    ];
    for (let ci = 0; ci < reqCols.length; ci++) {
        const arr = reqCols[ci][1];
        if (arr && arr.length !== rowCount) {
            throw new Error(`py2Dmol: BinaryCIF column atom_site.${reqCols[ci][0]} length (${arr.length}) !== rowCount (${rowCount})`);
        }
    }
    return {
        rowCount,
        xArr,
        yArr,
        zArr,
        xMask: (cX && cX.hasMask) ? cX.mask() : null,
        yMask: (cY && cY.hasMask) ? cY.mask() : null,
        zMask: (cZ && cZ.hasMask) ? cZ.mask() : null,
        bArr,
        bMask: (cB && cB.hasMask) ? cB.mask() : null,
        seqArr,
        seqMask: (cSeq && cSeq.hasMask) ? cSeq.mask() : null,
        authSeqArr,
        authSeqMask: (cAuthSeq && cAuthSeq !== cSeq && cAuthSeq.hasMask) ? cAuthSeq.mask() : null,
        modelArr,
        modelMask: (cModel && cModel.hasMask) ? cModel.mask() : null,
        rRec, rAtom, rRes, rChain, rEl, rEntity, rAlt,
        atomTags, resTags, smallEntTags,
    };
}

function _bcifShouldDropRow(a, row, smallEntities, wantHeavy = false) {
    let rTag = 0;
    let resName = '';
    if (a.resTags) {
        rTag = a.resTags[a.rRes.idx[row]];
        if (rTag === 1) return true;
    } else if (a.rRes) {
        resName = a.rRes.get(row);
        if (resName === 'HOH') return true;
        if (wantHeavy) return false;
        if (resName === 'PRO') rTag = 2;
        else if (_BCIF_STD_AA.has(resName)) rTag = 3;
    }
    if (wantHeavy) return false;

    if (rTag >= 2 && a.rAtom) {
        let aTag = 0;
        if (a.atomTags) {
            aTag = a.atomTags[a.rAtom.idx[row]];
        } else {
            const an = a.rAtom.get(row);
            if (an === 'N') aTag = 1;
            else if (an === 'C' || an === 'O' || an === 'OXT') aTag = 2;
        }
        if ((aTag === 1 && rTag !== 2) || aTag === 2) {
            if (!a.rEntity || smallEntities.size === 0) return true;
            if (a.smallEntTags) {
                if (!a.smallEntTags[a.rEntity.idx[row]]) return true;
            } else if (!smallEntities.has(a.rEntity.get(row))) {
                return true;
            }
        }
    }
    return false;
}

function _bcifReadSeq(a, row) {
    if (a.seqArr) {
        if (!a.seqMask || a.seqMask[row] === 0) return a.seqArr[row] | 0;
        if (a.authSeqArr && (!a.authSeqMask || a.authSeqMask[row] === 0)) {
            return a.authSeqArr[row] | 0;
        }
    }
    return 0;
}

function _getBcifDecoder() {
    if (bcifApi && typeof bcifApi.parseBcif === 'function') return bcifApi;
    if (typeof globalThis !== 'undefined' && globalThis.bcifLite && typeof globalThis.bcifLite.parseBcif === 'function') {
        return globalThis.bcifLite;
    }
    throw new Error('py2Dmol: bcif-lite decoder is not loaded');
}

/**
 * Parse a BinaryCIF buffer into `{ models, loops, modresMap, chemCompMap, conectMap, structConn, chemCompBondMap }`,
 * matching `parseCIF()` output for general / multi-op biounit callers.
 */
function parseBcif(input, wantBio = true, opts = null) {
    const bcif = _getBcifDecoder();
    const wantHeavy = !!(opts && (opts.keepHeavyAtoms || opts.keepBackbone));
    const bytes = _toBcifUint8(input);
    const file = bcif.parseBcif(bytes, {
        categories: wantBio ? BCIF_CATS_BIO : BCIF_CATS_NO_BIO,
    });
    const block = _selectBcifBlock(file);
    const meta = _extractBcifMeta(block, wantBio);
    const modelMap = new Map();
    const atomSite = block ? block.getCategory('atom_site') : null;

    if (atomSite && atomSite.rowCount > 0) {
        const a = _prepareAtomSiteAccess(atomSite, meta.smallEntities, wantHeavy);
        const {
            rowCount, xArr, yArr, zArr, xMask, yMask, zMask, bArr, bMask,
            modelArr, modelMask, rRec, rAtom, rRes, rChain, rEl, rAlt,
        } = a;
        let modelID = 1;
        let curArr = [];
        modelMap.set(1, curArr);

        for (let i = 0; i < rowCount; i++) {
            if ((xMask && xMask[i] !== 0) || (yMask && yMask[i] !== 0) || (zMask && zMask[i] !== 0)) continue;
            const xv = xArr ? xArr[i] : 0;
            const yv = yArr ? yArr[i] : 0;
            const zv = zArr ? zArr[i] : 0;
            if (!Number.isFinite(xv) || !Number.isFinite(yv) || !Number.isFinite(zv)) continue;
            if (_bcifShouldDropRow(a, i, meta.smallEntities, wantHeavy)) continue;
            if (modelArr && (!modelMask || modelMask[i] === 0)) {
                const mv = modelArr[i] | 0;
                if (mv !== 0 && mv !== modelID) {
                    modelID = mv;
                    curArr = modelMap.get(modelID);
                    if (!curArr) { curArr = []; modelMap.set(modelID, curArr); }
                }
            }
            const resNameVal = rRes ? rRes.get(i) : '';
            const resSeqVal = _bcifReadSeq(a, i);
            const bVal = bArr ? ((!bMask || bMask[i] === 0) ? (Number.isFinite(bArr[i]) ? bArr[i] : 0) : 0) : 0;
            const atomObj = {
                record: rRec ? (rRec.get(i) || 'ATOM') : 'ATOM',
                atomName: rAtom ? rAtom.get(i) : '',
                resName: resNameVal,
                chain: rChain ? rChain.get(i) : '',
                resSeq: resSeqVal,
                x: xv,
                y: yv,
                z: zv,
                b: bVal,
                element: rEl ? rEl.get(i) : '',
                res_name: resNameVal,
                res_seq: resSeqVal,
            };
            if (rAlt) {
                const alt = rAlt.get(i);
                if (alt && alt !== '.' && alt !== '?') atomObj.altLoc = alt;
            }
            curArr.push(atomObj);
        }
    }

    const models = Array.from(modelMap.keys())
        .sort((x, y) => x - y)
        .map((id) => modelMap.get(id))
        .filter((m) => m && m.length > 0);

    return {
        models,
        loops: meta.bioLoops || [],
        modresMap: new Map(),
        chemCompMap: meta.chemCompMap,
        conectMap: new Map(),
        structConn: meta.structConn,
        chemCompBondMap: meta.chemCompBondMap,
    };
}

/**
 * Fused BinaryCIF parse + residue grouping + shared converter -> FrameData[] (or packed worker frames).
 */
function parseBcifFramesDirect(input, wantBio = true, opts = null) {
    const bcif = _getBcifDecoder();
    const wantHeavy = !!(opts && (opts.keepHeavyAtoms || opts.keepBackbone));
    const bytes = _toBcifUint8(input);
    const file = bcif.parseBcif(bytes, {
        categories: wantBio ? BCIF_CATS_BIO : BCIF_CATS_NO_BIO,
    });
    const block = _selectBcifBlock(file);
    if (!block) return [];

    const meta = _extractBcifMeta(block, wantBio);
    let ops = null;
    let allowedChains = null;
    if (wantBio && meta.bioLoops && meta.bioLoops.length > 0 && biounitApi && typeof biounitApi.extractCIFBiounitOperations === 'function') {
        ops = biounitApi.extractCIFBiounitOperations('', meta.bioLoops);
        if (ops && ops.length === 1) {
            const op0 = ops[0], R0 = op0.R, t0v = op0.t;
            if (op0.id === '1'
                && R0[0] === 1 && R0[1] === 0 && R0[2] === 0
                && R0[3] === 0 && R0[4] === 1 && R0[5] === 0
                && R0[6] === 0 && R0[7] === 0 && R0[8] === 1
                && t0v[0] === 0 && t0v[1] === 0 && t0v[2] === 0) {
                if (op0.chains && op0.chains.length > 0) {
                    allowedChains = new Set(op0.chains);
                }
            }
        }
    }

    const atomSite = block.getCategory('atom_site');
    if (!atomSite || !atomSite.rowCount) return [];

    const a = _prepareAtomSiteAccess(atomSite, meta.smallEntities, wantHeavy);
    const {
        rowCount, xArr, yArr, zArr, xMask, yMask, zMask, bArr, bMask,
        modelArr, modelMask, rRec, rAtom, rRes, rChain, rEl, rAlt,
    } = a;

    let chainAllowedTags = null;
    if (allowedChains && rChain && rChain.dict) {
        const vals = rChain.vals;
        chainAllowedTags = new Uint8Array(vals.length);
        let anyAllowed = false;
        for (let i = 0; i < vals.length; i++) {
            if (allowedChains.has(vals[i])) {
                chainAllowedTags[i] = 1;
                anyAllowed = true;
            }
        }
        if (!anyAllowed) {
            allowedChains = null;
            chainAllowedTags = null;
        }
    }

    const modelResMap = new Map();
    let curM = null;
    let curResidueMap = null;
    let curResidues = null;
    let runChain = null;
    let runSeq = null;
    let runName = null;
    let runResidue = null;
    let lastCheckChain = null;
    let lastChainAllowed = true;
    let modelID = 1;
    let atomCount = 0;
    let preFilterAtoms = 0;

    for (let i = 0; i < rowCount; i++) {
        if ((xMask && xMask[i] !== 0) || (yMask && yMask[i] !== 0) || (zMask && zMask[i] !== 0)) continue;
        const xv = xArr ? xArr[i] : 0;
        const yv = yArr ? yArr[i] : 0;
        const zv = zArr ? zArr[i] : 0;
        if (!Number.isFinite(xv) || !Number.isFinite(yv) || !Number.isFinite(zv)) continue;
        if (_bcifShouldDropRow(a, i, meta.smallEntities, wantHeavy)) continue;

        let chainVal = '';
        if (chainAllowedTags !== null) {
            preFilterAtoms++;
            const ci = rChain.idx[i];
            if (!chainAllowedTags[ci]) continue;
            chainVal = rChain.vals[ci];
        } else if (allowedChains !== null) {
            preFilterAtoms++;
            chainVal = rChain ? rChain.get(i) : '';
            if (chainVal !== lastCheckChain) {
                lastCheckChain = chainVal;
                lastChainAllowed = allowedChains.has(chainVal);
            }
            if (!lastChainAllowed) continue;
        } else {
            chainVal = rChain ? rChain.get(i) : '';
        }

        const resNameVal = rRes ? rRes.get(i) : '';
        if (resNameVal === 'HOH') continue;

        if (modelArr && (!modelMask || modelMask[i] === 0)) {
            const mv = modelArr[i] | 0;
            const newModelID = mv || modelID;
            if (newModelID !== modelID || curM === null) {
                if (curM !== null) {
                    curM.runChain = runChain; curM.runSeq = runSeq;
                    curM.runName = runName; curM.runResidue = runResidue;
                }
                modelID = newModelID;
                curM = modelResMap.get(modelID);
                if (!curM) {
                    curM = { residueMap: new Map(), residues: [], runChain: null, runSeq: null, runName: null, runResidue: null };
                    modelResMap.set(modelID, curM);
                }
                curResidueMap = curM.residueMap;
                curResidues = curM.residues;
                runChain = curM.runChain; runSeq = curM.runSeq;
                runName = curM.runName; runResidue = curM.runResidue;
            }
        } else if (curM === null) {
            curM = modelResMap.get(modelID);
            if (!curM) {
                curM = { residueMap: new Map(), residues: [], runChain: null, runSeq: null, runName: null, runResidue: null };
                modelResMap.set(modelID, curM);
            }
            curResidueMap = curM.residueMap;
            curResidues = curM.residues;
            runChain = null; runSeq = null; runName = null; runResidue = null;
        }

        const resSeqVal = _bcifReadSeq(a, i);

        let residue;
        if (runResidue !== null && chainVal === runChain && resSeqVal === runSeq && resNameVal === runName) {
            residue = runResidue;
        } else {
            const resKey = chainVal + ':' + resSeqVal + ':' + resNameVal;
            residue = curResidueMap.get(resKey);
            if (!residue) {
                residue = {
                    atoms: [],
                    resName: resNameVal,
                    chain: chainVal,
                    record: rRec ? (rRec.get(i) || 'ATOM') : 'ATOM',
                    resSeq: resSeqVal,
                    caAtom: null,
                    c4Atom: null,
                };
                curResidueMap.set(resKey, residue);
                curResidues.push(residue);
            }
            runChain = chainVal;
            runSeq = resSeqVal;
            runName = resNameVal;
            runResidue = residue;
        }

        const atomNameVal = rAtom ? rAtom.get(i) : '';
        const bVal = bArr ? ((!bMask || bMask[i] === 0) ? (Number.isFinite(bArr[i]) ? bArr[i] : 0) : 0) : 0;
        const atom = {
            atomName: atomNameVal,
            x: xv,
            y: yv,
            z: zv,
            b: bVal,
            element: rEl ? rEl.get(i) : '',
        };
        if (rAlt) {
            const alt = rAlt.get(i);
            if (alt && alt !== '.' && alt !== '?') atom.altLoc = alt;
        }
        residue.atoms.push(atom);
        if (!residue.caAtom && atomNameVal === 'CA') residue.caAtom = atom;
        else if (!residue.c4Atom && (atomNameVal === "C4'" || atomNameVal === 'C4*')) residue.c4Atom = atom;
        atomCount++;
    }

    if (allowedChains && atomCount === 0 && preFilterAtoms > 0) return null;
    if (atomCount === 0 || modelResMap.size === 0) return [];

    const { chemCompMap, structConn, chemCompBondMap } = meta;
    const packed = !!(opts && opts.packed);
    const modelIds = Array.from(modelResMap.keys()).sort((p, q) => p - q);
    const frames = new Array(modelIds.length);
    for (let mi = 0; mi < modelIds.length; mi++) {
        const allResidues = modelResMap.get(modelIds[mi]).residues;
        frames[mi] = stagesApi.convertModelResiduesToFrame(allResidues, {
            chemCompMap,
            structConn,
            chemCompBondMap,
            ops: wantBio ? ops : null,
            opts,
            packed,
        });
    }
    return frames;
}

return {
    BCIF_CATS_NO_BIO,
    BCIF_CATS_BIO,
    _toBcifUint8,
    isBinaryCifInput,
    isGzipBinaryInput,
    decompressGzipBinaryAsync,
    parseBcif,
    parseBcifFramesDirect,
};
}

const _py2dmolBcifReaderApi = _py2dmolInitBcifReader(
    typeof bcifLite !== 'undefined' ? bcifLite : null,
    typeof _py2dmolStructureStagesApi !== 'undefined'
        ? _py2dmolStructureStagesApi
        : {
            convertModelResiduesToFrame: typeof convertModelResiduesToFrame === 'function' ? convertModelResiduesToFrame : null,
        },
    typeof _py2dmolBiounitApi !== 'undefined'
        ? _py2dmolBiounitApi
        : {
            extractCIFBiounitOperations: typeof extractCIFBiounitOperations === 'function' ? extractCIFBiounitOperations : null,
        }
);
const {
    BCIF_CATS_NO_BIO,
    BCIF_CATS_BIO,
} = _py2dmolBcifReaderApi;
function _toBcifUint8(input) { return _py2dmolBcifReaderApi._toBcifUint8(input); }
function isBinaryCifInput(input) { return _py2dmolBcifReaderApi.isBinaryCifInput(input); }
function isGzipBinaryInput(input) { return _py2dmolBcifReaderApi.isGzipBinaryInput(input); }
function decompressGzipBinaryAsync(input, opts) { return _py2dmolBcifReaderApi.decompressGzipBinaryAsync(input, opts); }
function parseBcif(input, wantBio = true, opts = null) { return _py2dmolBcifReaderApi.parseBcif(input, wantBio, opts); }
function parseBcifFramesDirect(input, wantBio = true, opts = null) { return _py2dmolBcifReaderApi.parseBcifFramesDirect(input, wantBio, opts); }
