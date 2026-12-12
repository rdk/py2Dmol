// ============================================================================
// src/io/parse.js
// ------------
// AI Context: TEXT TO A FRAME (parsePDB, parseCIF, convertParsedToFrameData)
// - PDB and mmCIF parsing, the residue and bond tables, side-chain capture,
//   ligand grouping, PAE extraction, and biological-assembly expansion.
// - No DOM and no dependencies: this is the half an embedded viewer needs, and
//   it calls nothing in src/io/math.js.
// ============================================================================
// ============================================================================
// PDB/CIF PARSING UTILITIES
// ============================================================================

// Metal elements, for telling a LINK that is coordination from one that is a
// covalent bond. A PDB atom name says its element by ALIGNMENT: a two-letter
// element starts in column 13 (`CA  ` is calcium, `FE  ` iron), a one-letter
// one in column 14 (` CA ` is an alpha carbon). So the 4-character field is
// read as written, never trimmed.
const LINK_METALS_2 = new Set([
    'LI', 'NA', 'MG', 'AL', 'CA', 'SC', 'TI', 'CR', 'MN', 'FE', 'CO', 'NI',
    'CU', 'ZN', 'GA', 'RB', 'SR', 'MO', 'RU', 'RH', 'PD', 'AG', 'CD', 'IN',
    'CS', 'BA', 'LA', 'GD', 'TB', 'YB', 'LU', 'HF', 'RE', 'OS', 'IR', 'PT',
    'AU', 'HG', 'TL', 'PB', 'SB', 'BI', 'SM', 'EU', 'CE', 'PR', 'ND', 'HO', 'ER',
]);
const LINK_METALS_1 = new Set(['K', 'V', 'W', 'U', 'Y']);
function linkAtomIsMetal(field) {
    const f = String(field || '').toUpperCase().padEnd(4, ' ');
    if (f[0] !== ' ') {
        // Two-letter element at column 13, then a space or a cluster index
        // (`ZN  `, `FE1 `). A letter there is an organic name pushed left
        // (`CAB `), and `HG` + digits is a hydrogen (`HG21`), not mercury.
        return LINK_METALS_2.has(f.substring(0, 2)) && /[ 0-9]/.test(f[2])
            && !/^HG\d/.test(f);
    }
    return LINK_METALS_1.has(f[1]) && !/[A-Z]/.test(f[2]);
}

/**
 * Parse PDB file into models and MODRES records
 * @param {string} text - PDB file content
 * @returns {object} - {models: Array<Array<object>>, modresMap: Map<string, string>}
 */
function parsePDB(text, opts = null) {
    const wantHeavy = !!(opts && (opts.keepHeavyAtoms || opts.keepBackbone));
    const models = [];
    let currentModelAtoms = [];
    const lines = text.split('\n');

    // Parse MODRES records: MODRES resName chainID resSeq stdResName comment
    // Columns: 12-15 (resName), 17 (chainID), 19-22 (resSeq), 25-27 (stdResName)
    const modresMap = new Map(); // resName -> stdResName

    // Parse CONECT records for explicit bonds
    const conectMap = new Map(); // atom serial -> [bonded atom serials]

    // 🔴 SSBOND, WHICH IS THE PDB'S _struct_conn disulf. Shaped exactly like a
    // CIF struct_conn row so both formats reach convertParsedToFrameData by one
    // path and resolve by one rule - see the disulf branch there.
    //
    // A PDB has no label/auth split: its residue number IS what atomIdToIndex
    // is keyed by, so these need no id gymnastics. That is the whole reason
    // this is worth having beyond parity - a multi-model PDB is what every
    // trajectory in tests/ is, and without SSBOND none of them can declare a
    // disulfide at all, so the renderer falls back to a 2.5 A distance and the
    // count moves frame to frame. Measured on _traj_3ptb.pdb before this: four
    // distinct values in six frames.
    //
    // Columns are the format's, 1-based and inclusive: chainID1 16, seqNum1
    // 18-21, chainID2 30, seqNum2 32-35.
    const structConn = [];

    let atomCount = 0;
    let modresCount = 0;

    for (const line of lines) {
        if (line.startsWith('MODRES')) {
            // MODRES format: columns 12-15 (resName), 17 (chainID), 19-22 (resSeq), 25-27 (stdResName)
            const resName = line.substring(11, 15).trim();
            const stdResName = line.substring(24, 27).trim();
            if (resName && stdResName) {
                // Store mapping: modified residue name -> standard residue name
                modresMap.set(resName, stdResName);
                modresCount++;
            }
        }

        if (line.startsWith('SSBOND')) {
            const chain1 = line.substring(15, 16).trim();
            const seq1 = parseInt(line.substring(17, 21).trim(), 10);
            const chain2 = line.substring(29, 30).trim();
            const seq2 = parseInt(line.substring(31, 35).trim(), 10);
            if (chain1 && chain2 && Number.isFinite(seq1) && Number.isFinite(seq2)) {
                structConn.push({
                    chain1, seq1, atom1: 'SG',
                    chain2, seq2, atom2: 'SG',
                    type: 'disulf',
                });
            }
        }

        // ...and LINK, which is the PDB's _struct_conn covale: a covalent bond
        // between two residues - a crosslinker to the lysines it joined, a
        // covalent inhibitor to its cysteine. CONECT cannot say it, because a
        // protein residue's side chain is not a position until it is shown;
        // this reaches the same covale branch the CIF rows do, which keeps it
        // by residue and atom name. Columns: name1 13-16, chainID1 22, seqNum1
        // 23-26, name2 43-46, chainID2 52, seqNum2 53-56.
        // A LINK naming a METAL is skipped: the record covers coordination
        // as well as covalent bonds (`ZN ZN A 301 NE2 HIS`, a heme FE to its
        // histidine), and coordination is mmCIF's `metalc`, which is left out
        // for the reason CLAUDE.md gives - drawn as sticks it closes rings
        // that are not there.
        if (line.startsWith('LINK  ')
            && !linkAtomIsMetal(line.substring(12, 16))
            && !linkAtomIsMetal(line.substring(42, 46))) {
            const atom1 = line.substring(12, 16).trim();
            const chain1 = line.substring(21, 22).trim();
            const seq1 = parseInt(line.substring(22, 26).trim(), 10);
            const atom2 = line.substring(42, 46).trim();
            const chain2 = line.substring(51, 52).trim();
            const seq2 = parseInt(line.substring(52, 56).trim(), 10);
            if (atom1 && atom2 && chain1 && chain2
                && Number.isFinite(seq1) && Number.isFinite(seq2)) {
                structConn.push({ chain1, seq1, atom1, chain2, seq2, atom2, type: 'covale' });
            }
        }

        if (line.startsWith('CONECT')) {
            // CONECT is fixed-width: the record name in columns 1-6, this
            // atom's serial in 7-11, and up to FOUR partners in 12-16, 17-21,
            // 22-26 and 27-31. Zero-based that is 6..11, then 11..16 and every
            // five after it.
            //
            // 🔴 THE PARTNERS STARTED AT 12, ONE COLUMN LATE, and `trim()` hid
            // it for nine thousand nine hundred and ninety-nine atoms. A field
            // is RIGHT-justified, so a serial of four digits or fewer sits at
            // 12..16 with a space in front and reading 12..17 gives the same
            // number with a space after it. At five digits there is no padding
            // left: `12346` written at 11..16 is read as `23461` - the leading
            // digit of the serial dropped and the first digit of the NEXT
            // partner picked up. What comes back is a bond to an atom that is
            // usually not there (dropped in silence) and occasionally is
            // (drawn between the wrong two atoms). Every structure past 9,999
            // atoms, which is most of the ones that carry CONECT at all.
            const serial = parseInt(line.substring(6, 11).trim());
            const bonded = [];
            for (let i = 0; i < 4; i++) {
                const startCol = 11 + (i * 5);
                const bondedSerial = parseInt(line.substring(startCol, startCol + 5).trim());
                if (!isNaN(bondedSerial)) {
                    bonded.push(bondedSerial);
                }
            }
            if (bonded.length > 0) {
                if (!conectMap.has(serial)) {
                    conectMap.set(serial, []);
                }
                conectMap.get(serial).push(...bonded);
            }
        }

        if (line.startsWith('MODEL')) {
            if (currentModelAtoms.length > 0) {
                models.push(currentModelAtoms);
            }
            currentModelAtoms = [];
        }

        if (line.startsWith('ATOM') || line.startsWith('HETATM')) {
            const serial = parseInt(line.substring(6, 11).trim());
            const atomObj = {
                record: line.substring(0, 6).trim(),
                serial: serial,
                atomName: line.substring(12, 16).trim(),
                resName: line.substring(17, 20).trim(),
                chain: line.substring(21, 22).trim(),
                resSeq: parseInt(line.substring(22, 26)),
                x: parseFloat(line.substring(30, 38)),
                y: parseFloat(line.substring(38, 46)),
                z: parseFloat(line.substring(46, 54)),
                b: parseFloat(line.substring(60, 66)),
                element: line.substring(76, 78).trim(),
                res_name: line.substring(17, 20).trim(),
                res_seq: parseInt(line.substring(22, 26))
            };
            if (wantHeavy && line.length > 16) {
                const alt = line[16];
                if (alt && alt !== ' ') atomObj.altLoc = alt;
            }
            currentModelAtoms.push(atomObj);
            atomCount++;
        }

        if (line.startsWith('ENDMDL')) {
            if (currentModelAtoms.length > 0) {
                models.push(currentModelAtoms);
                currentModelAtoms = [];
            }
        }
    }

    if (currentModelAtoms.length > 0) {
        models.push(currentModelAtoms);
    }

    if (models.length === 0 && currentModelAtoms.length > 0) {
        models.push(currentModelAtoms);
    }

    return { models, modresMap, conectMap, structConn };
}

/**
 * Parse CIF (mmCIF) file into models
 * @param {string} text - CIF file content
 * @returns {Array<Array<object>>} - Array of models, each containing atoms
 */
// The only loops any consumer of parseCIF's `loops` looks at. Adding a reader
// for another one means naming it here; the symptom of forgetting is that loop
// arriving with no rows rather than absent, which is what `skipped` marks.
const CIF_LOOPS_READ = [
    '_struct_conn.',
    '_chem_comp.',
    '_chem_comp_bond.',
    // ONE ROW PER MONOMER OF EACH POLYMER ENTITY, which is the cheapest exact
    // count of how long a polymer is - and the atom scanner needs that BEFORE
    // it reads a row, to know whether it may throw the row away. See
    // smallEntities below.
    '_entity_poly_seq.',
    '_pdbx_struct_assembly_gen.',
    '_pdbx_struct_oper_list.',
];

// PARSING, IN SLICES YOU CAN STOP BETWEEN.
//
// The body below is a generator so the same code can be drained two ways: all
// at once by parseCIF, which is what the tests and any synchronous caller
// want, or a slice at a time by parseCIFAsync, which hands control back to the
// browser between slices so the tab stays alive and the progress line can move
// on something real - the cursor's position in the file, not a timer.
//
// It yields a number in [0,1]: how much of the text the atom walk has passed.
// A slice is a fixed number of BYTES rather than of rows, since that is what
// the fraction is measured in and what makes each slice take about the same
// time.
// HOW OFTEN THE BAR CAN MOVE, which is the same question as how much the
// smoothness costs. Every yield lets the browser produce a frame, and a frame
// on this page is not free. Measured end to end on a 242 MB capsid through the
// real fetch button, counting the DISTINCT values the bar actually showed at
// frame time:
//
//   3 MB slices, timer yield    47 steps   3,650 ms
//   12 MB slices, timer yield   34 steps   3,225 ms
//   8 MB slices, scheduler.yield 17 steps  3,125 ms
//
// 12 MB is a step roughly every 90 ms - plainly moving - for about 100 ms over
// the cheapest option that still yields at all.
const PARSE_SLICE_BYTES = 12 << 20;

const _CODE_PRO = (80 << 16) | (82 << 8) | 79;
const _CODE_HOH = (72 << 16) | (79 << 8) | 72;
const _STD_AA_3CODE = new Set([
    'ALA', 'ARG', 'ASN', 'ASP', 'CYS', 'GLU', 'GLN', 'GLY', 'HIS', 'ILE',
    'LEU', 'LYS', 'MET', 'PHE', 'PRO', 'SER', 'THR', 'TRP', 'TYR', 'VAL'
].map((s) => (s.charCodeAt(0) << 16) | (s.charCodeAt(1) << 8) | s.charCodeAt(2)));

const _PRE_S = new Int32Array(32);
const _PRE_E = new Int32Array(32);
const _POW10 = [1, 10, 100, 1000, 10000, 100000, 1000000, 10000000, 100000000, 1000000000];
const _ASCII1 = Array.from({ length: 128 }, (_, i) => String.fromCharCode(i));
const _I2 = new Array(9216);
const _I3_K = new Int32Array(4096);
const _I3_V = new Array(4096);

function _parseNumSpan(s, a, b) {
    let i = a;
    if (i >= b) return NaN;
    let c = s.charCodeAt(i);
    if (b - a === 1 && (c === 46 || c === 63)) return NaN;
    let neg = false;
    if (c === 45) { neg = true; i++; }
    else if (c === 43) { i++; }
    const d0 = i;
    let intPart = 0;
    while (i < b) {
        const ch = s.charCodeAt(i);
        if (ch >= 48 && ch <= 57) { intPart = intPart * 10 + (ch - 48); i++; }
        else { c = ch; break; }
    }
    if (i >= b) return i > d0 ? (neg ? -intPart : intPart) : (+s.slice(a, b));
    if (c !== 46) return +s.slice(a, b);
    i++;
    const f0 = i;
    const fracLen = b - f0;
    if (fracLen > 9) return +s.slice(a, b);
    let frac = 0;
    while (i < b) {
        const ch = s.charCodeAt(i);
        if (ch >= 48 && ch <= 57) { frac = frac * 10 + (ch - 48); i++; }
        else return +s.slice(a, b);
    }
    if (i === d0 + 1 && fracLen === 0) return NaN;
    const p = _POW10[fracLen];
    const val = (intPart * p + frac) / p;
    return neg ? -val : val;
}

function _readStrTok(s, a, b, isQuoted, col, idxRecord) {
    const len = b - a;
    if (len <= 0) return '';
    const c0 = s.charCodeAt(a);
    if (len === 1) {
        if (!isQuoted && (c0 === 46 || c0 === 63)) return '';
        return c0 < 128 ? _ASCII1[c0] : s.slice(a, b);
    }
    if (len === 2) {
        const c1 = s.charCodeAt(a + 1);
        if (c0 >= 32 && c0 < 128 && c1 >= 32 && c1 < 128) {
            const idx2 = (c0 - 32) * 96 + (c1 - 32);
            let st = _I2[idx2];
            if (st === undefined) {
                st = s.slice(a, b);
                _I2[idx2] = st;
            }
            return st;
        }
    } else if (len === 3) {
        const c1 = s.charCodeAt(a + 1), c2 = s.charCodeAt(a + 2);
        if (c0 < 128 && c1 < 128 && c2 < 128) {
            const k3 = (c0 << 16) | (c1 << 8) | c2;
            if (k3 > 0) {
                const slot = Math.imul(k3, 2654435761) >>> 20;
                if (_I3_K[slot] === k3) return _I3_V[slot];
                const st = s.slice(a, b);
                if (_I3_K[slot] === 0) {
                    _I3_K[slot] = k3;
                    _I3_V[slot] = st;
                }
                return st;
            }
        }
    } else if (col === idxRecord) {
        if (len === 4 && c0 === 65 && s.charCodeAt(a + 1) === 84 && s.charCodeAt(a + 2) === 79 && s.charCodeAt(a + 3) === 77) return 'ATOM';
        if (len === 6 && c0 === 72 && s.charCodeAt(a + 1) === 69 && s.charCodeAt(a + 2) === 84 && s.charCodeAt(a + 3) === 65 && s.charCodeAt(a + 4) === 84 && s.charCodeAt(a + 5) === 77) return 'HETATM';
    }
    return s.slice(a, b);
}

// Phase-split _atom_site row parser: Phase 1 filters water/backbone N/C/O up to dropAfter; Phase 2 extracts remaining wanted columns directly without deferSlices bookkeeping.
function _readCIFAtomFast(
    s, from, n, wantMask, out, numOut,
    dropAfter, idxRecord, idxAtomName, idxResName, idxEntity, smallEntities, st
) {
    const maxCol = wantMask.length;
    const hasSmall = !!(smallEntities && smallEntities.size > 0);
    const dropLimit = (dropAfter >= 0 && dropAfter <= 32) ? (dropAfter < maxCol ? dropAfter : maxCol) : 0;
    let i = from;
    let col = 0;
    let dropMask = 0;
    let resCode3 = 0;
    st._authA = 0;
    st._authB = 0;

    while (i < n && col < dropLimit) {
        while (i < n && s.charCodeAt(i) <= 32) i++;
        if (i >= n) break;
        const c = s.charCodeAt(i);
        let tokS, tokE, nextI;
        if (c === 39 || c === 34) {
            tokS = ++i;
            while (i < n && s.charCodeAt(i) !== c) i++;
            tokE = -i - 1;
            nextI = i < n ? i + 1 : n;
        } else {
            tokS = i;
            while (i < n && s.charCodeAt(i) > 32) i++;
            tokE = i;
            nextI = i;
        }
        if (col === idxAtomName) {
            const al = i - tokS;
            if (al === 1) {
                const ac = s.charCodeAt(tokS);
                if (ac === 78) dropMask = 1;
                else if (ac === 67 || ac === 79) dropMask = 2;
            } else if (al === 3 && s.charCodeAt(tokS) === 79 && s.charCodeAt(tokS + 1) === 88 && s.charCodeAt(tokS + 2) === 84) {
                dropMask = 2;
            }
        } else if (col === idxResName && i - tokS === 3) {
            resCode3 = (s.charCodeAt(tokS) << 16) | (s.charCodeAt(tokS + 1) << 8) | s.charCodeAt(tokS + 2);
            if (resCode3 === _CODE_HOH) return -1;
        }
        _PRE_S[col] = tokS;
        _PRE_E[col] = tokE;
        i = nextI;
        col++;
    }

    if (dropLimit > 0) {
        if (col === dropAfter) {
            if (resCode3 === _CODE_HOH) return -1;
            if (dropMask !== 0 && resCode3 !== 0 && _STD_AA_3CODE.has(resCode3) && !(dropMask === 1 && resCode3 === _CODE_PRO)) {
                if (idxEntity < 0 || !hasSmall) return -1;
                const eb = _PRE_E[idxEntity];
                const q = eb < 0;
                const ent = _readStrTok(s, _PRE_S[idxEntity], q ? (-eb - 1) : eb, q, idxEntity, idxRecord);
                if (!smallEntities.has(ent)) return -1;
            }
        }
        for (let k = 0; k < col; k++) {
            const wm = wantMask[k];
            if (wm === 0) continue;
            const a = _PRE_S[k], eb = _PRE_E[k];
            const q = eb < 0;
            const b = q ? (-eb - 1) : eb;
            if (wm === 1) out[k] = _readStrTok(s, a, b, q, k, idxRecord);
            else if (wm === 2) numOut[k] = _parseNumSpan(s, a, b);
            else { st._authA = a; st._authB = b; }
        }
    }

    while (i < n && col < maxCol) {
        while (i < n && s.charCodeAt(i) <= 32) i++;
        if (i >= n) break;
        const c = s.charCodeAt(i);
        const wm = wantMask[col];
        let tokS, tokE, isQ = false;
        if (c === 39 || c === 34) {
            isQ = true;
            tokS = ++i;
            while (i < n && s.charCodeAt(i) !== c) i++;
            tokE = i;
            if (i < n) i++;
        } else {
            tokS = i;
            while (i < n && s.charCodeAt(i) > 32) i++;
            tokE = i;
        }
        if (wm !== 0) {
            if (wm === 2) numOut[col] = _parseNumSpan(s, tokS, tokE);
            else if (wm === 1) out[col] = _readStrTok(s, tokS, tokE, isQ, col, idxRecord);
            else { st._authA = tokS; st._authB = tokE; }
        }
        col++;
    }
    return col;
}

function _extractCifLoopMetadata(loops, structConn, chemCompBondMap, chemCompMap, smallEntities) {
    const getLoop = (name) => loops.find(([cols]) => cols.includes(name));

    const structConnL = getLoop('_struct_conn.id');
    if (structConnL) {
        const scCols = structConnL[0], scRows = structConnL[1];
        const ccol_ptnr1_label_asym_id = scCols.indexOf('_struct_conn.ptnr1_label_asym_id');
        const ccol_ptnr1_auth_asym_id = scCols.indexOf('_struct_conn.ptnr1_auth_asym_id');
        const ccol_ptnr1_label_seq_id = scCols.indexOf('_struct_conn.ptnr1_label_seq_id');
        const ccol_ptnr1_auth_seq_id = scCols.indexOf('_struct_conn.ptnr1_auth_seq_id');
        const ccol_ptnr1_label_atom_id = scCols.indexOf('_struct_conn.ptnr1_label_atom_id');

        const ccol_ptnr2_label_asym_id = scCols.indexOf('_struct_conn.ptnr2_label_asym_id');
        const ccol_ptnr2_auth_asym_id = scCols.indexOf('_struct_conn.ptnr2_auth_asym_id');
        const ccol_ptnr2_label_seq_id = scCols.indexOf('_struct_conn.ptnr2_label_seq_id');
        const ccol_ptnr2_auth_seq_id = scCols.indexOf('_struct_conn.ptnr2_auth_seq_id');
        const ccol_ptnr2_label_atom_id = scCols.indexOf('_struct_conn.ptnr2_label_atom_id');

        const ccol_conn_type_id = scCols.indexOf('_struct_conn.conn_type_id');

        const getCol = (row, labelIdx, authIdx) => {
            if (labelIdx >= 0 && row[labelIdx] && row[labelIdx] !== '?' && row[labelIdx] !== '.') return row[labelIdx];
            if (authIdx >= 0 && row[authIdx] && row[authIdx] !== '?' && row[authIdx] !== '.') return row[authIdx];
            return null;
        };

        for (const row of scRows) {
            const type = ccol_conn_type_id >= 0 ? row[ccol_conn_type_id] : 'covale';
            if (type && (type === 'covale' || type === 'disulf')) {
                const chain1 = getCol(row, ccol_ptnr1_label_asym_id, ccol_ptnr1_auth_asym_id);
                const seq1 = getCol(row, ccol_ptnr1_label_seq_id, ccol_ptnr1_auth_seq_id);
                const atom1 = row[ccol_ptnr1_label_atom_id];

                const chain2 = getCol(row, ccol_ptnr2_label_asym_id, ccol_ptnr2_auth_asym_id);
                const seq2 = getCol(row, ccol_ptnr2_label_seq_id, ccol_ptnr2_auth_seq_id);
                const atom2 = row[ccol_ptnr2_label_atom_id];

                if (chain1 && atom1 && chain2 && atom2) {
                    structConn.push({
                        chain1, seq1: parseInt(seq1), atom1,
                        chain2, seq2: parseInt(seq2), atom2,
                        type
                    });
                }
            }
        }
    }

    const chemCompBondL = getLoop('_chem_comp_bond.comp_id');
    if (chemCompBondL) {
        const ccbCols = chemCompBondL[0], ccbRows = chemCompBondL[1];
        const ccol_comp_id = ccbCols.indexOf('_chem_comp_bond.comp_id');
        const ccol_atom_id_1 = ccbCols.indexOf('_chem_comp_bond.atom_id_1');
        const ccol_atom_id_2 = ccbCols.indexOf('_chem_comp_bond.atom_id_2');
        const ccol_value_order = ccbCols.indexOf('_chem_comp_bond.value_order');
        const ccol_pdbx_value_order = ccbCols.indexOf('_chem_comp_bond.pdbx_value_order');

        for (const row of ccbRows) {
            const compId = row[ccol_comp_id];
            const atom1 = row[ccol_atom_id_1];
            const atom2 = row[ccol_atom_id_2];

            const orderStr = (ccol_pdbx_value_order >= 0 && row[ccol_pdbx_value_order] && row[ccol_pdbx_value_order] !== '?')
                ? row[ccol_pdbx_value_order]
                : (ccol_value_order >= 0 ? row[ccol_value_order] : 'SING');

            if (compId && atom1 && atom2) {
                if (!chemCompBondMap.has(compId)) {
                    chemCompBondMap.set(compId, []);
                }
                let order = 1;
                const orderUpper = String(orderStr).toUpperCase();
                if (orderUpper.includes('DOUB')) order = 2;
                else if (orderUpper.includes('TRIP')) order = 3;
                else if (orderUpper.includes('AROM')) order = 1;

                chemCompBondMap.get(compId).push({
                    atom1,
                    atom2,
                    order
                });
            }
        }
    }

    const chemCompL = getLoop('_chem_comp.id');
    if (chemCompL) {
        const chemCompCols = chemCompL[0], chemCompRows = chemCompL[1];
        const ccol_id = chemCompCols.indexOf('_chem_comp.id');
        const ccol_type = chemCompCols.indexOf('_chem_comp.type');
        const ccol_mon_nstd = chemCompCols.indexOf('_chem_comp.mon_nstd_flag');

        if (ccol_id >= 0 && ccol_type >= 0) {
            for (const row of chemCompRows) {
                const resName = row[ccol_id]?.trim();
                const type = row[ccol_type]?.trim();
                const mon_nstd = ccol_mon_nstd >= 0 ? row[ccol_mon_nstd]?.trim() : null;

                if (resName && type) {
                    let mappedType = null;
                    if (type.includes('RNA linking')) {
                        mappedType = 'R';
                    } else if (type.includes('DNA linking')) {
                        mappedType = 'D';
                    } else if (type.includes('peptide linking') || type.includes('L-peptide linking')) {
                        mappedType = 'P';
                    }

                    const isModified = mon_nstd === 'n' || mon_nstd === 'y' || mon_nstd === 'Y';
                    chemCompMap.set(resName, { type: mappedType, isModified, originalType: type });
                }
            }
        }
    }

    const SMALL_ENTITY_MONOMERS = 8;
    const epsL = getLoop('_entity_poly_seq.entity_id');
    if (epsL) {
        const c = epsL[0], rows = epsL[1];
        const ei = c.indexOf('_entity_poly_seq.entity_id');
        const per = new Map();
        if (ei >= 0) {
            for (const r of rows) {
                const id = r[ei];
                if (id !== undefined) per.set(id, (per.get(id) || 0) + 1);
            }
        }
        for (const [id, n] of per) if (n <= SMALL_ENTITY_MONOMERS) smallEntities.add(id);
    }
}

let _CIF_TOK_S = new Int32Array(64);
let _CIF_TOK_E = new Int32Array(64);
let _CIF_TOK_Q = new Uint8Array(64);

function _scanLineNthTokIsOtherConn(s, from, n, targetIdx) {
    let i = from;
    let count = 0;
    while (i < n) {
        let c = s.charCodeAt(i);
        while (i < n && (c === 32 || c === 9 || c === 13 || c === 10)) c = s.charCodeAt(++i);
        if (i >= n) break;
        let tokS, tokE, quoted = false;
        if (c === 39 || c === 34) {
            tokS = ++i;
            while (i < n && s.charCodeAt(i) !== c) i++;
            tokE = i;
            if (i < n) i++;
            quoted = true;
        } else {
            tokS = i;
            while (i < n) {
                const d = s.charCodeAt(i);
                if (d === 32 || d === 9 || d === 13 || d === 10) break;
                i++;
            }
            tokE = i;
        }
        if (count === targetIdx) {
            return !quoted && _tokIsCovaleOrDisulf(s, tokS, tokE) === 0;
        }
        count++;
    }
    return false;
}

function _scanLineTokSpans(s, from, n) {
    let i = from;
    let count = 0;
    while (i < n) {
        let c = s.charCodeAt(i);
        while (i < n && (c === 32 || c === 9 || c === 13 || c === 10)) c = s.charCodeAt(++i);
        if (i >= n) break;
        if (count >= _CIF_TOK_S.length) {
            const cap = _CIF_TOK_S.length * 2;
            const ns = new Int32Array(cap); ns.set(_CIF_TOK_S); _CIF_TOK_S = ns;
            const ne = new Int32Array(cap); ne.set(_CIF_TOK_E); _CIF_TOK_E = ne;
            const nq = new Uint8Array(cap); nq.set(_CIF_TOK_Q); _CIF_TOK_Q = nq;
        }
        if (c === 39 || c === 34) {
            let j = ++i;
            while (j < n && s.charCodeAt(j) !== c) j++;
            _CIF_TOK_S[count] = i;
            _CIF_TOK_E[count] = j;
            _CIF_TOK_Q[count] = 1;
            count++;
            i = j < n ? j + 1 : n;
        } else {
            let j = i;
            for (;;) {
                if (j >= n) break;
                const d = s.charCodeAt(j);
                if (d === 32 || d === 9 || d === 13 || d === 10) break;
                j++;
            }
            _CIF_TOK_S[count] = i;
            _CIF_TOK_E[count] = j;
            _CIF_TOK_Q[count] = 0;
            count++;
            i = j;
        }
    }
    return count;
}

function _tokSpanStr(s, idx) {
    const a = _CIF_TOK_S[idx], b = _CIF_TOK_E[idx];
    if (_CIF_TOK_Q[idx] === 0 && b - a === 1) {
        const c0 = s.charCodeAt(a);
        if (c0 === 46 || c0 === 63) return '';
    }
    return _readStrTok(s, a, b, _CIF_TOK_Q[idx] !== 0, 0, -1);
}

function _tokIsCovaleOrDisulf(s, a, b) {
    if (b - a !== 6) return 0;
    const c0 = s.charCodeAt(a);
    if (c0 === 99 && s.charCodeAt(a + 1) === 111 && s.charCodeAt(a + 2) === 118
        && s.charCodeAt(a + 3) === 97 && s.charCodeAt(a + 4) === 108 && s.charCodeAt(a + 5) === 101) return 1;
    if (c0 === 100 && s.charCodeAt(a + 1) === 105 && s.charCodeAt(a + 2) === 115
        && s.charCodeAt(a + 3) === 117 && s.charCodeAt(a + 4) === 108 && s.charCodeAt(a + 5) === 102) return 2;
    return 0;
}

function _tokSpanVal(s, idx) {
    if (idx < 0) return null;
    const v = _tokSpanStr(s, idx);
    return v || null;
}

function _scanMetaHeader(text, hit, startPos) {
    const n = text.length;
    let bs = hit;
    for (;;) {
        if (bs <= startPos) break;
        const nl = text.lastIndexOf('\n', bs - 2);
        const above = nl < 0 ? 0 : nl + 1;
        if (above < startPos) break;
        let e = text.indexOf('\n', above);
        if (e < 0) e = n;
        if (e > above && text.charCodeAt(e - 1) === CC_CR) e--;
        let p = above;
        while (p < e && (text.charCodeAt(p) === CC_SPACE || text.charCodeAt(p) === CC_TAB)) p++;
        if (p >= e || text.charCodeAt(p) !== CC_UNDERSCORE) break;
        bs = above;
    }
    return bs;
}

function _scanLineFirstCh(text, ls, le) {
    let p = ls;
    while (p < le) {
        const c = text.charCodeAt(p);
        if (c !== CC_SPACE && c !== CC_TAB) return p;
        p++;
    }
    return -1;
}

function _startsWordCIS(text, p, le, word) {
    if (p < 0 || p + word.length > le) return false;
    for (let k = 0; k < word.length; k++) {
        if ((text.charCodeAt(p + k) | 32) !== (word.charCodeAt(k) | 32)) return false;
    }
    return true;
}

function _readMetaMultiRow(text, n, nCols, i, ls, le, next) {
    const readChunk = () => {
        if (le > ls && text.charCodeAt(ls) === CC_SEMI) {
            const parts = [text.slice(ls + 1, le)];
            i = next;
            while (i < n) {
                const cLs = i;
                let e = text.indexOf('\n', i);
                if (e < 0) e = n;
                next = e + 1;
                if (e > cLs && text.charCodeAt(e - 1) === CC_CR) e--;
                ls = cLs; le = e;
                i = next;
                if (le > ls && text.charCodeAt(ls) === CC_SEMI) break;
                parts.push(text.slice(ls, le));
            }
            return [parts.join('\n').trim()];
        }
        i = next;
        return _tokenizeCIFRange(text, ls, le);
    };
    let vals = readChunk();
    while (vals.length < nCols && i < n) {
        ls = i;
        let e = text.indexOf('\n', i);
        if (e < 0) e = n;
        next = e + 1;
        if (e > ls && text.charCodeAt(e - 1) === CC_CR) e--;
        le = e;
        vals = vals.concat(readChunk());
    }
    return { vals, nextPos: i };
}

function _emitStructConnRow(row, structConn, c_ct, c_p1la, c_p1aa, c_p1ls, c_p1as, c_p1at, c_p2la, c_p2aa, c_p2ls, c_p2as, c_p2at) {
    const type = c_ct >= 0 ? row[c_ct] : 'covale';
    if (type !== 'covale' && type !== 'disulf') return;
    const ch1 = (c_p1la >= 0 && row[c_p1la] && row[c_p1la] !== '?' && row[c_p1la] !== '.') ? row[c_p1la]
        : ((c_p1aa >= 0 && row[c_p1aa] && row[c_p1aa] !== '?' && row[c_p1aa] !== '.') ? row[c_p1aa] : null);
    const at1 = row[c_p1at];
    const ch2 = (c_p2la >= 0 && row[c_p2la] && row[c_p2la] !== '?' && row[c_p2la] !== '.') ? row[c_p2la]
        : ((c_p2aa >= 0 && row[c_p2aa] && row[c_p2aa] !== '?' && row[c_p2aa] !== '.') ? row[c_p2aa] : null);
    const at2 = row[c_p2at];
    if (!ch1 || !at1 || !ch2 || !at2) return;
    const sq1 = (c_p1ls >= 0 && row[c_p1ls] && row[c_p1ls] !== '?' && row[c_p1ls] !== '.') ? row[c_p1ls]
        : ((c_p1as >= 0 && row[c_p1as] && row[c_p1as] !== '?' && row[c_p1as] !== '.') ? row[c_p1as] : null);
    const sq2 = (c_p2ls >= 0 && row[c_p2ls] && row[c_p2ls] !== '?' && row[c_p2ls] !== '.') ? row[c_p2ls]
        : ((c_p2as >= 0 && row[c_p2as] && row[c_p2as] !== '?' && row[c_p2as] !== '.') ? row[c_p2as] : null);
    structConn.push({ chain1: ch1, seq1: parseInt(sq1), atom1: at1, chain2: ch2, seq2: parseInt(sq2), atom2: at2, type });
}

// Fast direct metadata scanner for framesFromText: zero per-loop closures and zero row arrays for _entity_poly_seq or skipped _struct_conn rows.
function _scanCifMetaRange(text, startPos, endPos, prefixes, metaOut) {
    const n = text.length;
    const scanLimit = endPos < n ? endPos : n;
    const { structConn, chemCompBondMap, chemCompMap, smallEntities, checkBio, bioLoops } = metaOut;
    const searchSlice = (startPos === 0 && scanLimit < n) ? text.slice(0, scanLimit) : text;
    const hits = [];
    for (let pi = 0; pi < prefixes.length; pi++) {
        const pfx = prefixes[pi];
        let q = searchSlice.indexOf(pfx, startPos);
        if (q >= 0 && checkBio && (pfx === '_pdbx_struct_assembly_gen.' || pfx === '_pdbx_struct_oper_list.')) {
            metaOut.sawBioTag = true;
        }
        while (q >= 0 && q + pfx.length <= scanLimit) {
            let k = q - 1;
            let ls = 0;
            while (k >= 0) {
                const c = text.charCodeAt(k);
                if (c === CC_LF) { ls = k + 1; break; }
                if (c !== CC_SPACE && c !== CC_TAB) { ls = -1; break; }
                k--;
            }
            if (ls >= startPos) hits.push(ls);
            q = searchSlice.indexOf(pfx, q + 1);
        }
    }
    hits.sort((a, b) => a - b);

    const done = new Set();
    for (let hi = 0; hi < hits.length; hi++) {
        const bs = _scanMetaHeader(text, hits[hi], startPos);
        if (done.has(bs)) continue;
        done.add(bs);

        if (bs <= startPos) continue;
        const lnl = text.lastIndexOf('\n', bs - 2);
        const lp = lnl < 0 ? 0 : lnl + 1;
        if (lp < startPos) continue;
        let lpe = text.indexOf('\n', lp);
        if (lpe < 0) lpe = n;
        if (lpe > lp && text.charCodeAt(lpe - 1) === CC_CR) lpe--;
        const lf = _scanLineFirstCh(text, lp, lpe);
        if (lf < 0 || !_startsWordCIS(text, lf, lpe, 'loop_')) continue;

        let i = bs;
        const cols = [];
        while (i < n) {
            const ls = i;
            let e = text.indexOf('\n', i);
            if (e < 0) e = n;
            const next = e + 1;
            if (e > ls && text.charCodeAt(e - 1) === CC_CR) e--;
            const h = _scanLineFirstCh(text, ls, e);
            if (h < 0 || text.charCodeAt(h) !== CC_UNDERSCORE) break;
            cols.push(text.slice(h, e).trim());
            i = next;
        }
        const c0tag = cols[0];
        if (!prefixes.some((p) => c0tag && c0tag.startsWith(p))) continue;

        if (checkBio && (c0tag.startsWith('_pdbx_struct_assembly_gen.') || c0tag.startsWith('_pdbx_struct_oper_list.'))) {
            const bioRows = [];
            while (i < n) {
                const ls = i;
                let e = text.indexOf('\n', i);
                if (e < 0) e = n;
                const next = e + 1;
                if (e > ls && text.charCodeAt(e - 1) === CC_CR) e--;
                const r = _scanLineFirstCh(text, ls, e);
                if (r < 0) break;
                const c0 = text.charCodeAt(r), lc0 = c0 | 32;
                if (c0 === CC_HASH || c0 === CC_UNDERSCORE
                        || (lc0 === 108 && _startsWordCIS(text, r, e, 'loop_'))
                        || (lc0 === 100 && _startsWordCIS(text, r, e, 'data_'))) break;
                const mr = _readMetaMultiRow(text, n, cols.length, i, ls, e, next);
                i = mr.nextPos;
                if (mr.vals.length === cols.length) bioRows.push(mr.vals);
                else if (mr.vals.length > cols.length) bioRows.push(mr.vals.slice(0, cols.length));
            }
            if (bioLoops) bioLoops.push([cols, bioRows]);
            continue;
        }

        const nCols = cols.length;
        let cat = 0;
        if (c0tag.startsWith('_entity_poly_seq.')) cat = 4;
        else if (c0tag.startsWith('_struct_conn.')) cat = 1;
        else if (c0tag.startsWith('_chem_comp_bond.')) cat = 2;
        else if (c0tag.startsWith('_chem_comp.')) cat = 3;
        if (cat === 0) continue;

        let ei = -1, per = null;
        let c_p1la = -1, c_p1aa = -1, c_p1ls = -1, c_p1as = -1, c_p1at = -1;
        let c_p2la = -1, c_p2aa = -1, c_p2ls = -1, c_p2as = -1, c_p2at = -1, c_ct = -1;
        let c_bcomp = -1, c_ba1 = -1, c_ba2 = -1, c_bvo = -1, c_bpvo = -1;
        let c_ccid = -1, c_cctype = -1, c_ccmon = -1;
        if (cat === 4) {
            ei = cols.indexOf('_entity_poly_seq.entity_id');
            if (ei < 0) continue;
            metaOut.hasEntityPolySeq = true;
            per = new Map();
        } else if (cat === 1) {
            c_p1la = cols.indexOf('_struct_conn.ptnr1_label_asym_id');
            c_p1aa = cols.indexOf('_struct_conn.ptnr1_auth_asym_id');
            c_p1ls = cols.indexOf('_struct_conn.ptnr1_label_seq_id');
            c_p1as = cols.indexOf('_struct_conn.ptnr1_auth_seq_id');
            c_p1at = cols.indexOf('_struct_conn.ptnr1_label_atom_id');
            c_p2la = cols.indexOf('_struct_conn.ptnr2_label_asym_id');
            c_p2aa = cols.indexOf('_struct_conn.ptnr2_auth_asym_id');
            c_p2ls = cols.indexOf('_struct_conn.ptnr2_label_seq_id');
            c_p2as = cols.indexOf('_struct_conn.ptnr2_auth_seq_id');
            c_p2at = cols.indexOf('_struct_conn.ptnr2_label_atom_id');
            c_ct = cols.indexOf('_struct_conn.conn_type_id');
        } else if (cat === 2) {
            c_bcomp = cols.indexOf('_chem_comp_bond.comp_id');
            c_ba1 = cols.indexOf('_chem_comp_bond.atom_id_1');
            c_ba2 = cols.indexOf('_chem_comp_bond.atom_id_2');
            c_bvo = cols.indexOf('_chem_comp_bond.value_order');
            c_bpvo = cols.indexOf('_chem_comp_bond.pdbx_value_order');
        } else if (cat === 3) {
            c_ccid = cols.indexOf('_chem_comp.id');
            c_cctype = cols.indexOf('_chem_comp.type');
            c_ccmon = cols.indexOf('_chem_comp.mon_nstd_flag');
            if (c_ccid < 0 || c_cctype < 0) continue;
        }

        while (i < n) {
            const ls = i;
            let le = text.indexOf('\n', i);
            if (le < 0) le = n;
            const next = le + 1;
            if (le > ls && text.charCodeAt(le - 1) === CC_CR) le--;
            const r = _scanLineFirstCh(text, ls, le);
            if (r < 0) break;
            const c0 = text.charCodeAt(r), lc0 = c0 | 32;
            if (c0 === CC_HASH || c0 === CC_UNDERSCORE
                    || (lc0 === 108 && _startsWordCIS(text, r, le, 'loop_'))
                    || (lc0 === 100 && _startsWordCIS(text, r, le, 'data_'))) break;

            if (!(le > ls && text.charCodeAt(ls) === CC_SEMI)) {
                if (cat === 1 && c_ct >= 0 && _scanLineNthTokIsOtherConn(text, r, le, c_ct)) {
                    i = next;
                    continue;
                }
                if (cat === 4 && ei === 0) {
                    const qc = text.charCodeAt(r);
                    if (qc !== 39 && qc !== 34) {
                        let e0 = r;
                        while (e0 < le && text.charCodeAt(e0) > 32) e0++;
                        if (e0 > r) {
                            const id = (e0 - r === 1 && (qc === 46 || qc === 63)) ? '' : _readStrTok(text, r, e0, false, 0, -1);
                            if (id !== undefined) per.set(id, (per.get(id) || 0) + 1);
                            i = next;
                            continue;
                        }
                    }
                }
                const tokN = _scanLineTokSpans(text, r, le);
                if (tokN >= nCols) {
                    i = next;
                    if (cat === 4) {
                        const id = _tokSpanStr(text, ei);
                        if (id !== undefined) per.set(id, (per.get(id) || 0) + 1);
                    } else if (cat === 1) {
                        let type = null;
                        if (c_ct >= 0) {
                            const kind = _CIF_TOK_Q[c_ct] === 0 ? _tokIsCovaleOrDisulf(text, _CIF_TOK_S[c_ct], _CIF_TOK_E[c_ct]) : 0;
                            if (kind === 1) type = 'covale';
                            else if (kind === 2) type = 'disulf';
                            else if (_CIF_TOK_Q[c_ct] !== 0) {
                                const ts = _tokSpanStr(text, c_ct);
                                if (ts === 'covale' || ts === 'disulf') type = ts;
                            }
                        } else {
                            type = 'covale';
                        }
                        if (type) {
                            const ch1 = _tokSpanVal(text, c_p1la) || _tokSpanVal(text, c_p1aa);
                            const at1 = c_p1at >= 0 ? _tokSpanStr(text, c_p1at) : undefined;
                            const ch2 = _tokSpanVal(text, c_p2la) || _tokSpanVal(text, c_p2aa);
                            const at2 = c_p2at >= 0 ? _tokSpanStr(text, c_p2at) : undefined;
                            if (ch1 && at1 && ch2 && at2) {
                                const sq1 = _tokSpanVal(text, c_p1ls) || _tokSpanVal(text, c_p1as);
                                const sq2 = _tokSpanVal(text, c_p2ls) || _tokSpanVal(text, c_p2as);
                                structConn.push({ chain1: ch1, seq1: parseInt(sq1), atom1: at1, chain2: ch2, seq2: parseInt(sq2), atom2: at2, type });
                            }
                        }
                    } else if (cat === 2) {
                        const compId = c_bcomp >= 0 ? _tokSpanStr(text, c_bcomp) : undefined;
                        const atom1 = c_ba1 >= 0 ? _tokSpanStr(text, c_ba1) : undefined;
                        const atom2 = c_ba2 >= 0 ? _tokSpanStr(text, c_ba2) : undefined;
                        if (compId && atom1 && atom2) {
                            let orderStr = 'SING';
                            if (c_bpvo >= 0) {
                                const v = _tokSpanStr(text, c_bpvo);
                                if (v) orderStr = v;
                                else if (c_bvo >= 0) orderStr = _tokSpanStr(text, c_bvo);
                            } else if (c_bvo >= 0) {
                                orderStr = _tokSpanStr(text, c_bvo);
                            }
                            let list = chemCompBondMap.get(compId);
                            if (!list) { list = []; chemCompBondMap.set(compId, list); }
                            let order = 1;
                            const ou = String(orderStr).toUpperCase();
                            if (ou.includes('DOUB')) order = 2;
                            else if (ou.includes('TRIP')) order = 3;
                            list.push({ atom1, atom2, order });
                        }
                    } else if (cat === 3) {
                        const resName = _tokSpanStr(text, c_ccid)?.trim();
                        const type = _tokSpanStr(text, c_cctype)?.trim();
                        if (resName && type) {
                            const mon = c_ccmon >= 0 ? _tokSpanStr(text, c_ccmon)?.trim() : null;
                            let mt = null;
                            if (type.includes('RNA linking')) mt = 'R';
                            else if (type.includes('DNA linking')) mt = 'D';
                            else if (type.includes('peptide linking') || type.includes('L-peptide linking')) mt = 'P';
                            chemCompMap.set(resName, { type: mt, isModified: mon === 'n' || mon === 'y' || mon === 'Y', originalType: type });
                        }
                    }
                    continue;
                }
            }

            const mr = _readMetaMultiRow(text, n, nCols, i, ls, le, next);
            i = mr.nextPos;
            const row = mr.vals;
            if (row.length < nCols) continue;
            if (cat === 4) {
                const id = row[ei];
                if (id !== undefined) per.set(id, (per.get(id) || 0) + 1);
            } else if (cat === 1) {
                _emitStructConnRow(row, structConn, c_ct, c_p1la, c_p1aa, c_p1ls, c_p1as, c_p1at, c_p2la, c_p2aa, c_p2ls, c_p2as, c_p2at);
            } else if (cat === 2) {
                const compId = row[c_bcomp], atom1 = row[c_ba1], atom2 = row[c_ba2];
                const orderStr = (c_bpvo >= 0 && row[c_bpvo] && row[c_bpvo] !== '?') ? row[c_bpvo] : (c_bvo >= 0 ? row[c_bvo] : 'SING');
                if (compId && atom1 && atom2) {
                    let list = chemCompBondMap.get(compId);
                    if (!list) { list = []; chemCompBondMap.set(compId, list); }
                    let order = 1;
                    const ou = String(orderStr).toUpperCase();
                    if (ou.includes('DOUB')) order = 2;
                    else if (ou.includes('TRIP')) order = 3;
                    list.push({ atom1, atom2, order });
                }
            } else if (cat === 3) {
                const resName = row[c_ccid]?.trim();
                const type = row[c_cctype]?.trim();
                const mon = c_ccmon >= 0 ? row[c_ccmon]?.trim() : null;
                if (resName && type) {
                    let mt = null;
                    if (type.includes('RNA linking')) mt = 'R';
                    else if (type.includes('DNA linking')) mt = 'D';
                    else if (type.includes('peptide linking') || type.includes('L-peptide linking')) mt = 'P';
                    chemCompMap.set(resName, { type: mt, isModified: mon === 'n' || mon === 'y' || mon === 'Y', originalType: type });
                }
            }
        }

        if (per) {
            for (const [id, cnt] of per) if (cnt <= 8) smallEntities.add(id);
        }
    }
    return false;
}

function _setupCIFAtomState(text, wantRawLoops, wantBio, opts = null) {
    const wantHeavy = !!(opts && (opts.keepHeavyAtoms || opts.keepBackbone));
    const textLen = text.length;
    const headers = [];
    const headerMap = {};
    let modelIDKey = null;

    // Locate the first column-0 _atom_site. header block via cursor (no text.split('\n')).
    const firstAtomMatch = text.startsWith('_atom_site.') ? 0 : text.indexOf('\n_atom_site.');
    const atomHdrStart = firstAtomMatch >= 0 ? (firstAtomMatch === 0 ? 0 : firstAtomMatch + 1) : -1;
    let atomDataStart = 0;
    if (atomHdrStart >= 0) {
        let hp = atomHdrStart;
        while (hp < textLen) {
            let eol = text.indexOf('\n', hp);
            if (eol < 0) eol = textLen;
            let end = (eol > hp && text.charCodeAt(eol - 1) === 13) ? eol - 1 : eol;
            if (text.startsWith('_atom_site.', hp)) {
                while (end > hp && text.charCodeAt(end - 1) <= 32) end--;
                const header = text.slice(hp, end);
                headerMap[header] = headers.length;
                headers.push(header);
                if (header.includes('model_no') || header.includes('pdbx_PDB_model_num')) {
                    modelIDKey = header;
                }
                hp = eol + 1;
            } else {
                let p = hp;
                while (p < end && (text.charCodeAt(p) === 32 || text.charCodeAt(p) === 9)) p++;
                if (p === end) {
                    hp = eol + 1;
                    continue;
                }
                break;
            }
        }
        atomDataStart = hp;
    }

    // Parse metadata loops before _atom_site. for large files to avoid scanning 20+ MB of ATOM rows 6 times.
    // Small files (<256 KB) or files lacking _atom_site. are scanned in full; large files also check any non-empty tail after _atom_site.
    const partialLoopScan = atomHdrStart >= 0 && textLen >= 262144;
    const structConn = [];
    const chemCompBondMap = new Map();
    const chemCompMap = new Map();
    const smallEntities = new Set();
    let loops = null;
    let hasBiounit = false;
    let allowedChains = null;
    let bioLoops = null;
    let sawBioTag = false;
    let biounitOps = null;

    if (wantRawLoops) {
        loops = partialLoopScan
            ? parseMinimalCIF_light(text, CIF_LOOPS_READ, atomHdrStart)
            : parseMinimalCIF_light(text, CIF_LOOPS_READ);
        if (partialLoopScan && !loops.some(([cols]) => cols.includes('_entity_poly_seq.entity_id'))) {
            const epsPos = text.indexOf('\n_entity_poly_seq.', atomDataStart);
            if (epsPos >= 0) {
                const lookBack = Math.max(atomDataStart, epsPos - 64);
                const extra = parseMinimalCIF_light(text.slice(lookBack), ['_entity_poly_seq.']);
                for (const lp of extra) loops.push(lp);
            }
        }
        _extractCifLoopMetadata(loops, structConn, chemCompBondMap, chemCompMap, smallEntities);
    } else {
        const prefixes = wantBio
            ? CIF_LOOPS_READ
            : ['_struct_conn.', '_chem_comp.', '_chem_comp_bond.', '_entity_poly_seq.'];
        bioLoops = wantBio ? [] : null;
        const metaOut = { structConn, chemCompBondMap, chemCompMap, smallEntities, checkBio: wantBio, bioLoops, sawBioTag: false, hasEntityPolySeq: false };
        _scanCifMetaRange(text, 0, partialLoopScan ? atomHdrStart : textLen, prefixes, metaOut);
        if (partialLoopScan && !metaOut.hasEntityPolySeq) {
            const epsPos = text.indexOf('\n_entity_poly_seq.', atomDataStart);
            if (epsPos >= 0) {
                const lookBack = Math.max(atomDataStart, epsPos - 64);
                _scanCifMetaRange(text, lookBack, textLen, ['_entity_poly_seq.'], metaOut);
            }
        }
        sawBioTag = metaOut.sawBioTag;
        if (wantBio && (bioLoops.length > 0 || sawBioTag)) {
            const hasOperPre = !partialLoopScan || bioLoops.some(([cols]) => cols.includes('_pdbx_struct_oper_list.id'));
            if (hasOperPre) {
                const ops = extractCIFBiounitOperations(text, bioLoops);
                if (ops && ops.length > 0) {
                    biounitOps = ops;
                    if (ops.length === 1) {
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
            }
        }
    }

    const idxRecord = headerMap['_atom_site.group_PDB'];
    const idxAtomName = headerMap['_atom_site.label_atom_id'];
    const idxResName = headerMap['_atom_site.label_comp_id'];
    const idxChain = headerMap['_atom_site.label_asym_id'] >= 0
        ? headerMap['_atom_site.label_asym_id']
        : headerMap['_atom_site.auth_asym_id'];
    const idxResSeq = (headerMap['_atom_site.label_seq_id'] >= 0)
        ? headerMap['_atom_site.label_seq_id']
        : headerMap['_atom_site.auth_seq_id'];
    const idxAuthSeq = headerMap['_atom_site.auth_seq_id'];
    const idxX = headerMap['_atom_site.Cartn_x'];
    const idxY = headerMap['_atom_site.Cartn_y'];
    const idxZ = headerMap['_atom_site.Cartn_z'];
    const idxB = headerMap['_atom_site.B_iso_or_equiv'];
    const idxElement = headerMap['_atom_site.type_symbol'];
    const idxModelID = modelIDKey ? headerMap[modelIDKey] : -1;
    const idxEntity = smallEntities.size
        ? (headerMap['_atom_site.label_entity_id'] !== undefined
            ? headerMap['_atom_site.label_entity_id'] : -1) : -1;
    const idxAltId = (wantHeavy && headerMap['_atom_site.label_alt_id'] !== undefined)
        ? headerMap['_atom_site.label_alt_id'] : -1;

    const minReqLen = Math.max(idxX, idxY, idxZ, idxChain, idxResSeq, idxResName, idxAtomName) + 1;
    const lazyAuthIdx = (idxResSeq >= 0 && idxAuthSeq >= 0 && idxAuthSeq !== idxResSeq) ? idxAuthSeq : -1;
    const strIdx = idxAltId >= 0
        ? [idxRecord, idxAtomName, idxResName, idxChain, idxElement, idxEntity, idxAltId]
        : [idxRecord, idxAtomName, idxResName, idxChain, idxElement, idxEntity];
    const numIdx = [idxResSeq, lazyAuthIdx >= 0 ? -1 : idxAuthSeq, idxX, idxY, idxZ, idxB, idxModelID];
    let maxWanted = lazyAuthIdx;
    for (const w of strIdx) if (w >= 0 && w > maxWanted) maxWanted = w;
    for (const w of numIdx) if (w >= 0 && w > maxWanted) maxWanted = w;
    const canDrop = !wantHeavy && (idxAtomName >= 0 && idxResName >= 0);
    const dropAfter = canDrop ? (Math.max(idxAtomName, idxResName, idxEntity) + 1) : -1;
    const wantMask = new Uint8Array(maxWanted + 1);
    for (const w of strIdx) if (w >= 0) wantMask[w] = 1;
    for (const w of numIdx) if (w >= 0) wantMask[w] = 2;
    if (lazyAuthIdx >= 0) wantMask[lazyAuthIdx] = 3;

    return {
        text, textLen, loops, chemCompMap, structConn, chemCompBondMap, smallEntities,
        hasBiounit, allowedChains, bioLoops, biounitOps,
        modelMap: new Map(), atomSiteLoop: false, modelID: 1, atomCount: 0,
        idxRecord: idxRecord >= 0 ? idxRecord : -1,
        idxAtomName: idxAtomName >= 0 ? idxAtomName : -1,
        idxResName: idxResName >= 0 ? idxResName : -1,
        idxChain: idxChain >= 0 ? idxChain : -1,
        idxResSeq: idxResSeq >= 0 ? idxResSeq : -1,
        idxAuthSeq: idxAuthSeq >= 0 ? idxAuthSeq : -1,
        lazyAuthIdx, _authA: 0, _authB: 0,
        idxX: idxX >= 0 ? idxX : -1,
        idxY: idxY >= 0 ? idxY : -1,
        idxZ: idxZ >= 0 ? idxZ : -1,
        idxB: idxB >= 0 ? idxB : -1,
        idxElement: idxElement >= 0 ? idxElement : -1,
        idxAltId,
        idxModelID, idxEntity, minReqLen, dropAfter, wantMask,
        values: new Array(maxWanted + 1),
        numValues: new Float64Array(maxWanted + 1),
        currentModelArray: null,
        checkedTail: !partialLoopScan,
        pos: atomHdrStart >= 0 ? atomHdrStart : 0,
    };
}

function _initCIFParserState(text, opts = null) {
    return _setupCIFAtomState(text, true, false, opts);
}

function _stepCIFParser(st, limitPos) {
    const {
        text, textLen, loops, chemCompMap, structConn, chemCompBondMap, smallEntities,
        modelMap, idxRecord, idxAtomName, idxResName, idxChain, idxResSeq, idxAuthSeq, lazyAuthIdx,
        idxX, idxY, idxZ, idxB, idxElement, idxAltId, idxModelID, idxEntity,
        minReqLen, dropAfter, wantMask, values, numValues,
    } = st;
    const hasRecord = idxRecord >= 0;
    const hasAtomName = idxAtomName >= 0;
    const hasResName = idxResName >= 0;
    const hasChain = idxChain >= 0;
    const hasResSeq = idxResSeq >= 0;
    const hasAuthSeq = idxAuthSeq >= 0;
    const hasX = idxX >= 0;
    const hasY = idxY >= 0;
    const hasZ = idxZ >= 0;
    const hasB = idxB >= 0;
    const hasElement = idxElement >= 0;
    const hasAltId = idxAltId >= 0;
    const hasModelID = idxModelID >= 0;

    let { pos, atomSiteLoop, modelID, currentModelArray, checkedTail, atomCount } = st;
    const stop = limitPos < textLen ? limitPos : textLen;
    while (pos < stop) {
        let eol = text.indexOf('\n', pos);
        if (eol < 0) eol = textLen;
        const end = (eol > pos && text.charCodeAt(eol - 1) === 13) ? eol - 1 : eol;
        const lineLen = end - pos;
        const lineStart = pos;
        pos = eol + 1;

        if (lineLen >= 11 && text.charCodeAt(lineStart) === 95 && text.startsWith('_atom_site.', lineStart)) {
            atomSiteLoop = true;
            continue;
        }
        if (!atomSiteLoop) continue;
        if (lineLen > 0 && text.charCodeAt(lineStart) === 35 /* # */) {
            atomSiteLoop = false;
            if (!checkedTail && textLen - pos > 16 && text.indexOf('\n_atom_site.', pos) < 0) {
                checkedTail = true;
                const tailLoops = parseMinimalCIF_light(text.slice(pos), CIF_LOOPS_READ);
                if (tailLoops.length) {
                    for (const lp of tailLoops) loops.push(lp);
                    _extractCifLoopMetadata(tailLoops, structConn, chemCompBondMap, chemCompMap, smallEntities);
                }
                break;
            }
            continue;
        }
        if (lineLen > 0 && text.charCodeAt(lineStart) === 59 /* ; */) continue;

        const nCols = _readCIFAtomFast(
            text, lineStart, end, wantMask, values, numValues,
            dropAfter, idxRecord, idxAtomName, idxResName, idxEntity, smallEntities, st
        );
        if (nCols === -1) continue;
        if (nCols < minReqLen) continue;

        if (hasModelID && idxModelID < nCols) {
            const mVal = numValues[idxModelID];
            const newModelID = (mVal === mVal && mVal) ? mVal : modelID;
            if (newModelID !== modelID) {
                modelID = newModelID;
                currentModelArray = modelMap.get(modelID);
                if (!currentModelArray) {
                    currentModelArray = [];
                    modelMap.set(modelID, currentModelArray);
                }
            }
        }
        if (!currentModelArray) {
            currentModelArray = modelMap.get(modelID);
            if (!currentModelArray) {
                currentModelArray = [];
                modelMap.set(modelID, currentModelArray);
            }
        }

        const resNameVal = (hasResName && idxResName < nCols) ? values[idxResName] : '';
        if (dropAfter < 0 && resNameVal === 'HOH') continue;
        let resSeqVal = 0;
        if (hasResSeq && idxResSeq < nCols) {
            const v = numValues[idxResSeq];
            if (v === v) {
                resSeqVal = v || 0;
            } else if (lazyAuthIdx >= 0 && lazyAuthIdx < nCols && st._authB > st._authA) {
                const va = _parseNumSpan(text, st._authA, st._authB);
                resSeqVal = (va === va) ? (va || 0) : 0;
            } else if (hasAuthSeq && idxAuthSeq < nCols && lazyAuthIdx < 0) {
                const va = numValues[idxAuthSeq];
                resSeqVal = (va === va) ? (va || 0) : 0;
            }
        }

        const cifAtom = {
            record: (hasRecord && idxRecord < nCols) ? values[idxRecord] : 'ATOM',
            atomName: (hasAtomName && idxAtomName < nCols) ? values[idxAtomName] : '',
            resName: resNameVal,
            chain: (hasChain && idxChain < nCols) ? values[idxChain] : '',
            resSeq: resSeqVal,
            x: (hasX && idxX < nCols) ? (numValues[idxX] || 0) : 0,
            y: (hasY && idxY < nCols) ? (numValues[idxY] || 0) : 0,
            z: (hasZ && idxZ < nCols) ? (numValues[idxZ] || 0) : 0,
            b: (hasB && idxB < nCols) ? (numValues[idxB] || 0) : 0,
            element: (hasElement && idxElement < nCols) ? values[idxElement] : '',
            res_name: resNameVal,
            res_seq: resSeqVal
        };
        if (hasAltId && idxAltId < nCols) {
            const av = values[idxAltId];
            if (av && av !== '.' && av !== '?') cifAtom.altLoc = av;
        }
        currentModelArray.push(cifAtom);
        atomCount++;
    }
    st.pos = pos;
    st.atomSiteLoop = atomSiteLoop;
    st.modelID = modelID;
    st.currentModelArray = currentModelArray;
    st.checkedTail = checkedTail;
    st.atomCount = atomCount;
}

function _finishCIFParser(st) {
    const models = Array.from(st.modelMap.keys())
        .sort((a, b) => a - b)
        .map(id => st.modelMap.get(id));
    return { models, loops: st.loops, chemCompMap: st.chemCompMap, structConn: st.structConn, chemCompBondMap: st.chemCompBondMap };
}

function* parseCIFSteps(text, opts = null) {
    const st = _initCIFParserState(text, opts);
    const sliceBytes = PARSE_SLICE_BYTES;
    while (st.pos < st.textLen) {
        const nextLimit = Math.min(st.textLen, st.pos + sliceBytes);
        _stepCIFParser(st, nextLimit);
        if (st.pos < st.textLen) yield st.pos / st.textLen;
    }
    return _finishCIFParser(st);
}

// Synchronous non-generator entry for cold mount; zero generator frame overhead.
function parseCIF(text, opts = null) {
    const st = _initCIFParserState(text, opts);
    _stepCIFParser(st, st.textLen);
    return _finishCIFParser(st);
}

// Focused direct _atom_site walker kept compact for fast V8 Tier-up on both AFDB and mega-CIFs.
function _stepCIFParserDirect(st, wantBio, modelResMap) {
    const {
        text, textLen, chemCompMap, structConn, chemCompBondMap, smallEntities, allowedChains,
        idxRecord, idxAtomName, idxResName, idxChain, idxResSeq, idxAuthSeq, lazyAuthIdx,
        idxX, idxY, idxZ, idxB, idxElement, idxAltId, idxModelID, idxEntity,
        minReqLen, dropAfter, wantMask, values, numValues,
    } = st;
    const hasRecord = idxRecord >= 0;
    const hasAtomName = idxAtomName >= 0;
    const hasResName = idxResName >= 0;
    const hasChain = idxChain >= 0;
    const hasResSeq = idxResSeq >= 0;
    const hasAuthSeq = idxAuthSeq >= 0;
    const hasX = idxX >= 0;
    const hasY = idxY >= 0;
    const hasZ = idxZ >= 0;
    const hasB = idxB >= 0;
    const hasElement = idxElement >= 0;
    const hasAltId = idxAltId >= 0;
    const hasModelID = idxModelID >= 0;

    let curM = null;
    let curResidueMap = null;
    let curResidues = null;
    let runChain = null;
    let runSeq = null;
    let runName = null;
    let runResidue = null;
    let lastCheckChain = null;
    let lastChainAllowed = true;
    let pos = st.pos;
    let atomSiteLoop = false;
    let modelID = 1;
    let checkedTail = st.checkedTail;
    let atomCount = 0;
    let preFilterAtoms = 0;

    while (pos < textLen) {
        let eol = text.indexOf('\n', pos);
        if (eol < 0) eol = textLen;
        const end = (eol > pos && text.charCodeAt(eol - 1) === 13) ? eol - 1 : eol;
        const lineLen = end - pos;
        const lineStart = pos;
        pos = eol + 1;

        if (lineLen >= 11 && text.charCodeAt(lineStart) === 95 && text.startsWith('_atom_site.', lineStart)) {
            atomSiteLoop = true;
            continue;
        }
        if (!atomSiteLoop) continue;
        if (lineLen > 0 && text.charCodeAt(lineStart) === 35 /* # */) {
            atomSiteLoop = false;
            if (!checkedTail && textLen - pos > 16 && text.indexOf('\n_atom_site.', pos) < 0) {
                checkedTail = true;
                const prefixes = wantBio
                    ? CIF_LOOPS_READ
                    : ['_struct_conn.', '_chem_comp.', '_chem_comp_bond.', '_entity_poly_seq.'];
                const tailBioLoops = wantBio ? [] : null;
                const metaOut = { structConn, chemCompBondMap, chemCompMap, smallEntities, checkBio: wantBio, bioLoops: tailBioLoops, sawBioTag: false, hasEntityPolySeq: true };
                _scanCifMetaRange(text, pos, textLen, prefixes, metaOut);
                if (wantBio && (tailBioLoops.length > 0 || metaOut.sawBioTag || (st.bioLoops && st.bioLoops.length > 0))) {
                    const allBio = st.bioLoops ? st.bioLoops.concat(tailBioLoops) : tailBioLoops;
                    const ops = extractCIFBiounitOperations(text, allBio);
                    if (ops && ops.length > 0) {
                        if (allowedChains !== null && preFilterAtoms > atomCount) {
                            if (ops.length > 1 || ops[0].id !== '1') return -1;
                            const oc = ops[0].chains;
                            if (!oc || oc.length === 0 || oc.some((c) => !allowedChains.has(c))) return -1;
                        }
                        st.biounitOps = ops;
                    }
                }
                break;
            }
            continue;
        }
        if (lineLen > 0 && text.charCodeAt(lineStart) === 59 /* ; */) continue;

        const nCols = _readCIFAtomFast(
            text, lineStart, end, wantMask, values, numValues,
            dropAfter, idxRecord, idxAtomName, idxResName, idxEntity, smallEntities, st
        );
        if (nCols === -1 || nCols < minReqLen) continue;

        const chainVal = (hasChain && idxChain < nCols) ? values[idxChain] : '';
        if (allowedChains !== null) {
            preFilterAtoms++;
            if (chainVal !== lastCheckChain) {
                lastCheckChain = chainVal;
                lastChainAllowed = allowedChains.has(chainVal);
            }
            if (!lastChainAllowed) continue;
        }

        const resNameVal = (hasResName && idxResName < nCols) ? values[idxResName] : '';
        if (resNameVal === 'HOH') continue;

        if (hasModelID && idxModelID < nCols) {
            const mVal = numValues[idxModelID];
            const newModelID = (mVal === mVal && mVal) ? mVal : modelID;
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

        let resSeqVal = 0;
        if (hasResSeq && idxResSeq < nCols) {
            const v = numValues[idxResSeq];
            if (v === v) {
                resSeqVal = v || 0;
            } else if (lazyAuthIdx >= 0 && lazyAuthIdx < nCols && st._authB > st._authA) {
                const va = _parseNumSpan(text, st._authA, st._authB);
                resSeqVal = (va === va) ? (va || 0) : 0;
            } else if (hasAuthSeq && idxAuthSeq < nCols && lazyAuthIdx < 0) {
                const va = numValues[idxAuthSeq];
                resSeqVal = (va === va) ? (va || 0) : 0;
            }
        }

        let residue;
        if (runResidue !== null && chainVal === runChain
            && resSeqVal === runSeq && resNameVal === runName) {
            residue = runResidue;
        } else {
            const resKey = chainVal + ':' + resSeqVal + ':' + resNameVal;
            residue = curResidueMap.get(resKey);
            if (!residue) {
                residue = {
                    atoms: [],
                    resName: resNameVal,
                    chain: chainVal,
                    record: (hasRecord && idxRecord < nCols) ? values[idxRecord] : 'ATOM',
                    resSeq: resSeqVal,
                    caAtom: null,
                    c4Atom: null
                };
                curResidueMap.set(resKey, residue);
                curResidues.push(residue);
            }
            runChain = chainVal;
            runSeq = resSeqVal;
            runName = resNameVal;
            runResidue = residue;
        }

        const atomNameVal = (hasAtomName && idxAtomName < nCols) ? values[idxAtomName] : '';
        const atom = {
            atomName: atomNameVal,
            x: (hasX && idxX < nCols) ? (numValues[idxX] || 0) : 0,
            y: (hasY && idxY < nCols) ? (numValues[idxY] || 0) : 0,
            z: (hasZ && idxZ < nCols) ? (numValues[idxZ] || 0) : 0,
            b: (hasB && idxB < nCols) ? (numValues[idxB] || 0) : 0,
            element: (hasElement && idxElement < nCols) ? values[idxElement] : '',
        };
        if (hasAltId && idxAltId < nCols) {
            const av = values[idxAltId];
            if (av && av !== '.' && av !== '?') atom.altLoc = av;
        }
        residue.atoms.push(atom);
        if (!residue.caAtom && atomNameVal === 'CA') residue.caAtom = atom;
        else if (!residue.c4Atom && (atomNameVal === "C4'" || atomNameVal === 'C4*')) residue.c4Atom = atom;
        atomCount++;
    }
    if (allowedChains && atomCount === 0 && preFilterAtoms > 0) return -1;
    return atomCount;
}

// Fused CIF parse + residue grouping -> FrameData[] without allocating intermediate 12-field atom objects.
function parseCIFFramesDirect(text, wantBio = true, opts = null) {
    const st = _setupCIFAtomState(text, false, wantBio, opts);
    if (st.hasBiounit) return null;

    const modelResMap = new Map();
    const atomCount = _stepCIFParserDirect(st, wantBio, modelResMap);
    if (atomCount < 0) return null;
    if (atomCount === 0 || modelResMap.size === 0) return [];
    const { chemCompMap, structConn, chemCompBondMap } = st;
    const ops = wantBio ? (st.biounitOps || null) : null;
    const packed = !!(opts && opts.packed);
    const modelIds = Array.from(modelResMap.keys()).sort((a, b) => a - b);
    const frames = new Array(modelIds.length);
    for (let mi = 0; mi < modelIds.length; mi++) {
        const allResidues = modelResMap.get(modelIds[mi]).residues;
        frames[mi] = convertModelResiduesToFrame(allResidues, {
            chemCompMap, structConn, chemCompBondMap, ops, opts, packed
        });
    }
    return frames;
}

// Hand the browser a turn, so the bar it was just told about can actually be
// painted before the next slice of work begins.
//
// A PLAIN TIMER, and the two cleverer options were both tried and rejected.
// Measured on a capsid, sampling the bar inside requestAnimationFrame - which
// is what the screen actually got, rather than what style.width was set to:
//
//   MessageChannel   the usual trick for dodging the ~4 ms timer clamp. A
//                    stream of postMessage tasks gets serviced ahead of both
//                    timers and rendering, so the load yields and the frame
//                    still never comes: the last 700 ms painted nothing and
//                    the bar's final visible value was 81%.
//   scheduler.yield  continues at high priority, which throttles rendering to
//                    about 18 fps however fine the slices are - 17 visible
//                    steps over the load.
//   setTimeout       36 fps, 37 visible steps. Costs the 4 ms clamp per yield,
//                    which is why the slices above are megabytes and not
//                    kilobytes: at 8 MB that is 30 yields, ~120 ms.
//
// The bar exists to be watched. The one that lets the browser draw wins.
function yieldToBrowser() {
    return new Promise((s) => setTimeout(s, 0));
}

// HOW OFTEN A LOAD LETS THE BROWSER IN. A yield is a setTimeout, which the
// browser clamps to about 4 ms whatever you ask for, so yielding is only free
// next to work that takes longer than that.
//
// It was yielded UNCONDITIONALLY: once per parse slice, once per convert slice,
// and twice per model in the loader. That is right for one huge structure,
// where a slice is 100 ms of work, and ruinous for a simulation, where a model
// is 0.1 ms: a 275-model trajectory paid about 30 ms of clamped timers PER
// MODEL and took 8.3 seconds to load 39 positions.
//
// So the rule is time, not steps: hand the frame back only when this load has
// been holding the thread for longer than a frame's worth. A capsid still
// yields on every slice; the trajectory yields a handful of times in total.
const YIELD_EVERY_MS = 25;
let _lastYieldAt = 0;
function yieldIfBusy() {
    const now = (typeof performance !== 'undefined' && performance.now)
        ? performance.now() : Date.now();
    if (now - _lastYieldAt < YIELD_EVERY_MS) return Promise.resolve();
    _lastYieldAt = now;
    return yieldToBrowser().then(() => {
        // ...measured from when the browser gave the thread BACK, or the time
        // spent waiting counts as time spent working
        _lastYieldAt = (typeof performance !== 'undefined' && performance.now)
            ? performance.now() : Date.now();
    });
}

// Drained a slice at a time, giving the browser a turn in between - see
// yieldIfBusy for how often that actually is. The steps used to carry the
// fraction of the file they had reached, for a percentage that no longer
// exists; the loader names the STEP it is on instead, so nothing reads them.
async function parseCIFAsync(text) {
    const it = parseCIFSteps(text);
    for (;;) {
        const r = it.next();
        if (r.done) return r.value;
        await yieldIfBusy();
    }
}

/**
 * Shared post-tokeniser structure stages: residue classification,
 * frame construction, connectivity, disulfide/covalent links, sidechains.
 */
function _py2dmolInitStructureStages(sidechainsApi, biounitApi) {
const STANDARD_AMINO_ACIDS = new Set([
    "ALA", "ARG", "ASN", "ASP", "CYS", "GLU", "GLN", "GLY", "HIS", "ILE",
    "LEU", "LYS", "MET", "PHE", "PRO", "SER", "THR", "TRP", "TYR", "VAL"
]);

/**
 * Standard nucleic acid codes
 * Includes standard RNA (A, C, G, U) and DNA (DA, DC, DG, DT, T) codes
 * Also includes alternative notation (RA, RC, RG, RU for RNA)
 */
const STANDARD_NUCLEIC_ACIDS = new Set([
    // RNA codes
    "A", "C", "G", "U",
    "RA", "RC", "RG", "RU",  // Alternative RNA notation
    // DNA codes
    "DA", "DC", "DG", "DT", "T",  // T is DNA-specific (thymine)
    // Additional common codes
    "I",   // Inosine (can be RNA or DNA, but more common in RNA)
    "DI",  // Deoxyinosine (DNA)
    // 🔴 THE DICTIONARY'S UNKNOWN NUCLEOTIDES: DN (any DNA nucleotide) and N (any). AlphaFold 3
    // writes an unknown base this way, and a sketch of a strand still to be designed is nothing
    // else - one C4' a residue, with no ring for the structural fallback below to find. Unnamed
    // here, such a strand was not a polymer at all. DN votes DNA by its D; a bare N asks the sugar.
    "DN", "N"
]);

// NUCLEOTIDE_LIGANDS set removed - no longer needed with simplified classification
// Ligands are now identified by not being connected to chains, not by name exclusion

/**
 * Check if a residue is connected to neighboring residues in the same chain
 * Uses the same distance cutoffs as core/mol.js for consistency
 * @param {object} residue - Residue object with resName, record, atoms, chain, resSeq
 * @param {Array} allResidues - Array of all residue objects (for finding neighbors)
 * @param {string} type - 'P' for protein, 'D' for DNA, 'R' for RNA
 * @returns {boolean} - True if residue is connected to at least one neighbor
 */
// WHERE THE NEIGHBOURS ARE, so nobody has to look through everything to find
// four of them.
//
// isResidueConnected wants the residues in the same chain whose number is
// within two of its own - at most four candidates - and used to find them by
// walking the whole residue list. That is fine when a handful of residues ask.
// 7Y7A asks 8,830 times of a list 309,602 long, twice over, which is billions
// of comparisons and a browser that never comes back. 3J3Q never showed it
// because a capsid is standard residues nearly all the way down, and standard
// residues answer without asking.
//
// The index is cached on the array itself. Both callers build the list, sort
// it and then only read it, so it cannot go stale underneath us; the length
// check catches the case where someone starts.
// ====================================================================
// RESIDUES GROUPED BY CHAIN, THE CHAINS IN THE ORDER THE FILE GIVES THEM
//
// 🔴 THIS LIST IS THE FRAME'S POSITION ORDER, NOT ONLY A NEIGHBOUR LIST. It
// used to sort chains by `localeCompare`, for the neighbour checks - and the
// loop that builds the frame walks the same array, so a file written B then A
// was drawn A then B. A page that counts positions in its own file's order and
// colours by them then lands on the wrong chain. The neighbour checks need
// nothing from the order (residuesByChainSeq looks neighbours up by chain and
// number), so the chains keep the file's order: each at its first appearance.
// Within a chain residues stay sorted by number, as they always were.
function inFileChainOrder(residues) {
    const first = new Map();
    residues.forEach((r, at) => { if (!first.has(r.chain)) first.set(r.chain, at); });
    return residues.sort((a, b) => a.chain !== b.chain
        ? first.get(a.chain) - first.get(b.chain) : a.resSeq - b.resSeq);
}

function residuesByChainSeq(allResidues) {
    const cached = allResidues.__neighborIndex;
    if (cached && cached.n === allResidues.length) return cached.map;
    const map = new Map();
    for (const r of allResidues) {
        if (!r) continue;
        const key = r.chain + '\u0000' + r.resSeq;
        const at = map.get(key);
        if (at) at.push(r); else map.set(key, [r]);
    }
    try {
        Object.defineProperty(allResidues, '__neighborIndex',
            { value: { n: allResidues.length, map }, configurable: true, writable: true });
    } catch (e) { /* frozen array: just pay for the rebuild */ }
    return map;
}

function isResidueConnected(residue, allResidues, type) {
    if (!residue || !residue.atoms || !allResidues) {
        return false;
    }

    // Distance cutoffs (from core/mol.js)
    const PROTEIN_CHAINBREAK = 5.0;  // CA-CA distance
    const NUCLEIC_CHAINBREAK = 7.5;  // C4'-C4' distance
    const cutoff = (type === 'P') ? PROTEIN_CHAINBREAK : NUCLEIC_CHAINBREAK;
    const cutoffSq = cutoff * cutoff;

    // Get backbone atom for distance calculation
    let backboneAtom = null;
    if (type === 'P') {
        backboneAtom = residue.atoms.find(a => a.atomName === 'CA');
    } else {
        backboneAtom = residue.atoms.find(a => a.atomName === "C4'" || a.atomName === "C4*");
    }

    if (!backboneAtom) {
        return false;  // No backbone atom found
    }

    const backbonePos = [backboneAtom.x, backboneAtom.y, backboneAtom.z];
    const residueNum = residue.resSeq;  // Use residue number directly
    const chain = residue.chain;

    // Neighbours in the same chain within +/-2 of this residue's number. Looked
    // up rather than searched for - see residuesByChainSeq. A number that is
    // not a whole one cannot be reached by stepping, so that case keeps the
    // original walk and the original answer.
    let candidates;
    if (Number.isInteger(residueNum)) {
        const index = residuesByChainSeq(allResidues);
        candidates = [];
        for (const d of [-2, -1, 1, 2]) {
            const at = index.get(chain + '\u0000' + (residueNum + d));
            if (at) for (const r of at) candidates.push(r);
        }
    } else {
        candidates = allResidues;
    }

    for (const neighbor of candidates) {
        if (!neighbor || neighbor.chain !== chain) continue;

        // Check if neighbor is within ±2 residue numbers
        const resSeqDiff = Math.abs(neighbor.resSeq - residueNum);
        if (resSeqDiff > 2 || resSeqDiff === 0) continue;  // Skip if too far or same residue

        // Get neighbor's backbone atom
        let neighborBackboneAtom = null;
        if (type === 'P') {
            neighborBackboneAtom = neighbor.atoms.find(a => a.atomName === 'CA');
        } else {
            neighborBackboneAtom = neighbor.atoms.find(a => a.atomName === "C4'" || a.atomName === "C4*");
        }

        if (!neighborBackboneAtom) continue;

        // Calculate squared distance
        const dx = neighborBackboneAtom.x - backbonePos[0];
        const dy = neighborBackboneAtom.y - backbonePos[1];
        const dz = neighborBackboneAtom.z - backbonePos[2];
        const distSq = dx * dx + dy * dy + dz * dz;

        if (distSq < cutoffSq) {
            return true;  // Found a connected neighbor
        }
    }

    return false;  // No connected neighbors found
}

/**
 * Check if a residue is a real amino acid (standard or modified)
 * Simplified: only canonical amino acids + common modifications (MSE, etc.) + MODRES/CIF-defined if connected
 * @param {object} residue - Residue object with resName, record, atoms
 * @param {Map} modresMap - MODRES mapping (from PDB)
 * @param {Map} chemCompMap - Chemical component map (from CIF)
 * @param {Array} allResidues - Array of all residue objects (for connectivity check)
 * @returns {boolean} - True if residue is a real amino acid
 */
function isRealAminoAcid(residue, modresMap = null, chemCompMap = null, allResidues = null) {
    const resName = residue.resName;

    // 1. Check if it's a standard amino acid (always allowed, no connectivity check needed)
    if (STANDARD_AMINO_ACIDS.has(resName)) {
        return true;
    }

    // 2. Check common modifications dictionary (e.g., MSE->MET)
    const modifiedType = getModifiedResidueType(resName);
    if (modifiedType && modifiedType.type === 'P') {
        // Common modifications require connectivity check
        if (allResidues) {
            return isResidueConnected(residue, allResidues, 'P');
        }
        // If no allResidues provided, allow it (backward compatibility, but less strict)
        return true;
    }

    // 3. Check MODRES map (from PDB) - requires connectivity
    if (modresMap && modresMap.has(resName)) {
        const stdResName = modresMap.get(resName);
        if (STANDARD_AMINO_ACIDS.has(stdResName)) {
            // MODRES-defined modifications require connectivity check
            if (allResidues) {
                return isResidueConnected(residue, allResidues, 'P');
            }
            // If no allResidues provided, allow it (backward compatibility)
            return true;
        }
    }

    // 4. Check CIF chemical component map - requires connectivity
    if (chemCompMap && chemCompMap.has(resName)) {
        const compInfo = chemCompMap.get(resName);
        if (compInfo.type === 'P') {
            // Check if it maps to a standard amino acid
            const stdResName = compInfo.stdResName || compInfo.parent;
            if (stdResName && STANDARD_AMINO_ACIDS.has(stdResName)) {
                // CIF-defined modifications require connectivity check
                if (allResidues) {
                    return isResidueConnected(residue, allResidues, 'P');
                }
                // If no allResidues provided, allow it (backward compatibility)
                return true;
            }
        }
    }

    // 5. STRUCTURAL fallback: a residue carrying an N-CA-C backbone is an amino
    // acid whatever it is called, mirroring the ribose test in
    // isRealNucleicAcid. The dictionary above cannot list every non-standard
    // residue, and anything it misses does not merely render wrong - it is
    // dropped from the chain, so the backbone breaks and the gap reads as an
    // over-length bond rather than the missing residue it is. This also matches
    // the Python path, where gemmi's is_amino_acid() already accepts them.
    // Connectivity is still required, so free amino-acid ligands are not swept
    // in - it takes a CA within 5 A of an adjacent residue number in the chain.
    if (residue.atoms
        && residue.atoms.some(a => a.atomName === 'N')
        && residue.atoms.some(a => a.atomName === 'CA')
        && residue.atoms.some(a => a.atomName === 'C')) {
        if (allResidues) {
            return isResidueConnected(residue, allResidues, 'P');
        }
        return true;
    }

    // No other cases - return false (removed all "last resort" checks)
    return false;
}

// The 2' position, which is the only thing that tells DNA from RNA. Ribose
// carries a hydroxyl there (O2', plus its proton HO2'); deoxyribose carries a
// second hydrogen instead (H2''). Old files spell the prime as * and put the
// count first, so both conventions are listed.
const RIBOSE_2OH_ATOMS = new Set(["O2'", 'O2*', "HO2'", 'HO2*', "2HO'", '2HO*']);
const DEOXY_2H_ATOMS = new Set(["H2''", "H2'*", 'H2**', "2H2'", '2H2*']);

/**
 * DNA or RNA for one STANDARD nucleotide, or null when the file does not say.
 *
 * The base name alone cannot answer this. "A", "C", "G" and "I" are used for
 * both sugars - fibre models and older files write a whole B-DNA duplex as
 * "A C G T" - and taking the name at face value split one duplex into RNA
 * (A/C/G) plus DNA (T), so the renderer fed the A-form prediction to three
 * quarters of a B-form helix and the B-form one to its thymines.
 *
 * Only POSITIVE evidence counts. Concluding deoxy from a missing O2' looks
 * equivalent and is not: 1P79 models the 2'-hydroxyl's proton but omits the
 * oxygen itself, and that one absence turned a G in the middle of an RNA
 * chain into DNA. An unmodelled atom means the file is quiet, not that the
 * atom is absent - hence null, which the caller resolves per chain.
 *
 * T and U are decided by the base: thymine is DNA and uracil is RNA whatever
 * the sugar looks like, and a D or R prefix is the author saying so outright.
 */
function nucleicSugarVote(resName, residue) {
    if (resName === 'T' || resName === 'DI' || resName.startsWith('D')) return 'D';
    if (resName === 'U' || resName.startsWith('R')) return 'R';
    // bare A, C, G, I - ask the sugar
    const atoms = residue && residue.atoms;
    if (!atoms) return null;
    for (const a of atoms) {
        if (RIBOSE_2OH_ATOMS.has(a.atomName)) return 'R';
        if (DEOXY_2H_ATOMS.has(a.atomName)) return 'D';
    }
    return null;
}

/**
 * Same, but always answering. Used where there is no chain to consult; the
 * fallback is the historical one, so a bare name with no sugar reads as RNA.
 */
function standardNucleicType(resName, residue) {
    return nucleicSugarVote(resName, residue) || 'R';
}

/**
 * ONE SUGAR PER CHAIN. A duplex is one molecule and must get one answer: the
 * renderer picks its base-direction prediction and its helix geometry from
 * this letter, so a chain split between D and R is drawn as two different
 * kinds of helix interleaved. Residues that voted decide it for the residues
 * that could not.
 *
 * @param {Array<object>} allResidues - residues, each with .chain and .atoms
 * @returns {Map<string,string>} chain -> 'D' | 'R', only for chains that voted
 */
function resolveChainNucleicTypes(allResidues) {
    const tally = new Map();
    for (const residue of allResidues) {
        if (!STANDARD_NUCLEIC_ACIDS.has(residue.resName)) continue;
        const vote = nucleicSugarVote(residue.resName, residue);
        if (!vote) continue;
        let t = tally.get(residue.chain);
        if (!t) { t = { D: 0, R: 0 }; tally.set(residue.chain, t); }
        t[vote]++;
    }
    const out = new Map();
    for (const [chain, t] of tally) out.set(chain, t.D > t.R ? 'D' : 'R');
    return out;
}

/**
 * Check if a residue is a real nucleic acid (standard or modified)
 * Simplified: only canonical DNA/RNA + common modifications + MODRES/CIF-defined if connected
 * @param {object} residue - Residue object with resName, record, atoms
 * @param {Map} modresMap - MODRES mapping (from PDB)
 * @param {Map} chemCompMap - Chemical component map (from CIF)
 * @param {Array} allResidues - Array of all residue objects (for connectivity check)
 * @returns {string|null} - 'D' for DNA, 'R' for RNA, or null if not a real nucleic acid
 */
function isRealNucleicAcid(residue, modresMap = null, chemCompMap = null, allResidues = null) {
    const resName = residue.resName;

    // 1. Check if it's a standard nucleic acid (always allowed, no connectivity check needed)
    if (STANDARD_NUCLEIC_ACIDS.has(resName)) {
        return standardNucleicType(resName, residue);
    }

    // 2. Check common modifications dictionary - requires connectivity
    const modifiedType = getModifiedResidueType(resName);
    if (modifiedType && (modifiedType.type === 'D' || modifiedType.type === 'R')) {
        // Common modifications require connectivity check
        if (allResidues) {
            if (isResidueConnected(residue, allResidues, modifiedType.type)) {
                return modifiedType.type;
            }
            return null;  // Not connected
        }
        // If no allResidues provided, allow it (backward compatibility, but less strict)
        return modifiedType.type;
    }

    // 3. Check MODRES map (from PDB) - requires connectivity
    if (modresMap && modresMap.has(resName)) {
        const stdResName = modresMap.get(resName);
        if (STANDARD_NUCLEIC_ACIDS.has(stdResName)) {
            // the modified residue carries its own sugar, so read it there
            const nucleicType = standardNucleicType(stdResName, residue);
            // MODRES-defined modifications require connectivity check
            if (allResidues) {
                if (isResidueConnected(residue, allResidues, nucleicType)) {
                    return nucleicType;
                }
                return null;  // Not connected
            }
            // If no allResidues provided, allow it (backward compatibility)
            return nucleicType;
        }
    }

    // 4. Check CIF chemical component map - requires connectivity
    if (chemCompMap && chemCompMap.has(resName)) {
        const compInfo = chemCompMap.get(resName);
        if (compInfo.type === 'D' || compInfo.type === 'R') {
            // Check if it maps to a standard nucleic acid
            const stdResName = compInfo.stdResName || compInfo.parent;
            if (stdResName && STANDARD_NUCLEIC_ACIDS.has(stdResName)) {
                // CIF-defined modifications require connectivity check
                if (allResidues) {
                    if (isResidueConnected(residue, allResidues, compInfo.type)) {
                        return compInfo.type;
                    }
                    return null;  // Not connected
                }
                // If no allResidues provided, allow it (backward compatibility)
                return compInfo.type;
            }
        }
    }

    // 5. STRUCTURAL fallback: a residue carrying a ribose/deoxyribose ring is a
    // nucleotide whatever it is called. The dictionary above only lists PSU, so
    // tRNA modifications (YYG, 5MC, 1MA, 2MG, 7MG, OMC, OMG, 4SU, H2U ...) fell
    // through and were dropped from the chain - 1EHZ lost 3 residues and the
    // backbone broke at each one, which then looked like an over-length bond
    // rather than the missing residue it was. Mirrors the same fix in
    // viewer.py. Connectivity is still required, so free nucleotide ligands
    // (ATP, GTP) are not swept in.
    const atomNamed = (...names) => residue.atoms
        && residue.atoms.some(a => names.indexOf(a.atomName) !== -1);
    if (atomNamed("C4'", "C4*") && atomNamed("O4'", "O4*") && atomNamed("C1'", "C1*")) {
        // the 2'-OH is what separates ribose from deoxyribose, and it survives
        // any modification of the base itself
        const nucleicType = atomNamed("O2'", "O2*") ? 'R' : 'D';
        if (allResidues) {
            if (isResidueConnected(residue, allResidues, nucleicType)) {
                return nucleicType;
            }
            return null;
        }
        return nucleicType;
    }

    // No other cases - return null (removed all "last resort" checks and NUCLEOTIDE_LIGANDS exclusion)
    return null;
}

/**
 * Map modified residue codes to their parent types
 * Returns 'P' for protein, 'D' for DNA, 'R' for RNA, or null if not a modified standard residue
 */
const _MODIFIED_RESIDUE_MAP = {
    'MSE': { type: 'P', parent: 'MET' },
    'PTR': { type: 'P', parent: 'TYR' },
    'SEP': { type: 'P', parent: 'SER' },
    'TPO': { type: 'P', parent: 'THR' },
    'FME': { type: 'P', parent: 'MET' },
    'HYP': { type: 'P', parent: 'PRO' },
    'PCA': { type: 'P', parent: 'GLU' },
    'ALY': { type: 'P', parent: 'LYS' },
    'DAL': { type: 'P', parent: 'ALA' },
    'DAR': { type: 'P', parent: 'ARG' },
    'DSG': { type: 'P', parent: 'ASN' },
    'DAS': { type: 'P', parent: 'ASP' },
    'DCY': { type: 'P', parent: 'CYS' },
    'DGN': { type: 'P', parent: 'GLN' },
    'DGL': { type: 'P', parent: 'GLU' },
    'DHI': { type: 'P', parent: 'HIS' },
    'DIL': { type: 'P', parent: 'ILE' },
    'DLE': { type: 'P', parent: 'LEU' },
    'DLY': { type: 'P', parent: 'LYS' },
    'MED': { type: 'P', parent: 'MET' },
    'DPN': { type: 'P', parent: 'PHE' },
    'DPR': { type: 'P', parent: 'PRO' },
    'DSN': { type: 'P', parent: 'SER' },
    'DTH': { type: 'P', parent: 'THR' },
    'DTR': { type: 'P', parent: 'TRP' },
    'DTY': { type: 'P', parent: 'TYR' },
    'DVA': { type: 'P', parent: 'VAL' },
    '5MDA': { type: 'D', parent: 'DA' },
    '5MDC': { type: 'D', parent: 'DC' },
    '5MDG': { type: 'D', parent: 'DG' },
    'M6A': { type: 'R', parent: 'A' },
    'M5C': { type: 'R', parent: 'C' },
    'M7G': { type: 'R', parent: 'G' },
    'PSU': { type: 'R', parent: 'U' },
};

function getModifiedResidueType(resName) {
    return _MODIFIED_RESIDUE_MAP[resName] || null;
}

/**
 * Get the standard (unmodified) residue name for a given residue
 * Maps modified residues (e.g., MSE) to their standard equivalents (e.g., MET)
 * @param {string} resName - Residue name (may be modified)
 * @returns {string} - Standard residue name, or original if not a known modification
 */
function getStandardResidueName(resName) {
    if (!resName) return resName;

    // Check if it's a standard residue (no modification needed)
    if (STANDARD_AMINO_ACIDS.has(resName) || STANDARD_NUCLEIC_ACIDS.has(resName)) {
        return resName;
    }

    // Check if it's a known modification
    const modifiedType = getModifiedResidueType(resName);
    if (modifiedType && modifiedType.parent) {
        return modifiedType.parent;
    }

    // Check MODRES map (from PDB)
    if (typeof window !== 'undefined' && window._lastModresMap) {
        const modresMap = window._lastModresMap;
        if (modresMap.has(resName)) {
            const stdResName = modresMap.get(resName);
            if (STANDARD_AMINO_ACIDS.has(stdResName) || STANDARD_NUCLEIC_ACIDS.has(stdResName)) {
                return stdResName;
            }
        }
    }

    // Check CIF chemical component map
    if (typeof window !== 'undefined' && window._lastChemCompMap) {
        const chemCompMap = window._lastChemCompMap;
        if (chemCompMap.has(resName)) {
            const compInfo = chemCompMap.get(resName);
            const stdResName = compInfo.stdResName || compInfo.parent;
            if (stdResName && (STANDARD_AMINO_ACIDS.has(stdResName) || STANDARD_NUCLEIC_ACIDS.has(stdResName))) {
                return stdResName;
            }
        }
    }

    // Not a known modification, return original
    return resName;
}

function normalizePlddt(value) {
    // If plddt is in 0-1 range, multiply by 100 to get 0-100 range
    if (typeof value === 'number' && !isNaN(value) && value >= 0 && value <= 1) {
        return value * 100;
    }
    return value;
}

/**
 * The element symbol for one parsed atom.
 *
 * THE COLUMN FIRST, ALWAYS. A PDB file names it in columns 77-78 and an mmCIF
 * in type_symbol, and that is the only place the two-letter elements can be
 * read reliably: a ligand atom called CL is chlorine in one file and a carbon
 * in another (haem names its four nitrogens NA, NB, NC, ND), and no rule over
 * names alone tells them apart.
 *
 * So when the column is silent - old PDB files leave it blank - this takes the
 * FIRST LETTER and stops. That reads chlorine as carbon, which is exactly what
 * the drawing did before any of this existed, and never invents a sodium out
 * of a nitrogen. The colour table only names N, O, S and SE, so a first-letter
 * guess is either right or uncoloured; a two-letter guess could be wrong AND
 * coloured.
 *
 * @param {object} atom - a parsed atom, with .element and .atomName
 * @returns {string} an uppercase symbol, or '' if there is nothing to go on
 */
function elementOfAtom(atom) {
    const col = (atom.element || '').trim().toUpperCase();
    if (col) return col;
    const m = /[A-Za-z]/.exec(atom.atomName || '');
    return m ? m[0].toUpperCase() : '';
}

// CONVERSION, ALSO IN SLICES. Same reason as parseCIFSteps: this is half a
// second on a capsid, made of five passes of 20-200 ms each, and run as one
// block it is half a second in which the browser produces no frames and the
// progress line is a still picture. Yielding a fraction between the passes -
// and inside the long one - is what lets it keep moving.
function _residueHasBackbone(residue) {
    let n = false, c = false;
    const atoms = residue.atoms;
    for (let i = 0; i < atoms.length; i++) {
        const nm = atoms[i].atomName;
        if (nm === 'N') n = true;
        else if (nm === 'C') c = true;
        if (n && c) return true;
    }
    return false;
}

function* convertParsedToFrameDataSteps(atoms, modresMap = null, chemCompMap = null, includeAllResidues = false, conectMap = null, structConn = null, chemCompBondMap = null, opts = null) {
    const allResidues = _cvStep1Group(atoms);
    yield 0.25;
    inFileChainOrder(allResidues);
    yield 0.4;
    const st = _cvStep2Init(allResidues, modresMap, chemCompMap, includeAllResidues, structConn, opts);
    yield 0.45;
    const CONVERT_SLICE_RESIDUES = 60000;
    for (let start = 0; start < allResidues.length; start += CONVERT_SLICE_RESIDUES) {
        if (start > 0) {
            yield 0.45 + 0.30 * (start / allResidues.length);
        }
        const end = start + CONVERT_SLICE_RESIDUES;
        _cvStep3EmitRange(st, start, end < allResidues.length ? end : allResidues.length, modresMap, chemCompMap, includeAllResidues);
    }
    _cvStep4ResolveBonds(st, conectMap, structConn, chemCompBondMap);
    yield 0.75;
    return _cvStep5AttachSidechains(st);
}

function _cvStep1Group(atoms) {
    const residueMap = new Map();
    let runChain = null, runSeq = null, runName = null, runResidue = null;
    for (let ai = 0; ai < atoms.length; ai++) {
        const atom = atoms[ai];
        if (atom.resName === 'HOH') continue;
        let residue;
        if (runResidue !== null && atom.chain === runChain
            && atom.resSeq === runSeq && atom.resName === runName) {
            residue = runResidue;
        } else {
            const resKey = atom.chain + ':' + atom.resSeq + ':' + atom.resName;
            residue = residueMap.get(resKey);
            if (!residue) {
                residue = {
                    atoms: [],
                    resName: atom.resName,
                    chain: atom.chain,
                    record: atom.record,
                    resSeq: atom.resSeq,
                    caAtom: null,
                    c4Atom: null
                };
                residueMap.set(resKey, residue);
            }
            runChain = atom.chain; runSeq = atom.resSeq; runName = atom.resName;
            runResidue = residue;
        }
        residue.atoms.push(atom);
        if (!residue.caAtom && atom.atomName === 'CA') {
            residue.caAtom = atom;
        }
        if (!residue.c4Atom && (atom.atomName === "C4'" || atom.atomName === "C4*")) {
            residue.c4Atom = atom;
        }
    }
    return Array.from(residueMap.values());
}

function _isHeavySurfaceAtom(atom) {
    if (!atom) return false;
    const el = atom.element ? String(atom.element).trim().toUpperCase() : '';
    if (el) return el !== 'H' && el !== 'D';
    const nm = atom.atomName || '';
    return !(/^H\d*$|^H[A-Z0-9]+$/.test(nm) || /^[0-9]+[HD]/.test(nm));
}

function _residuePrimaryAlt(rAtoms) {
    let best = null;
    for (let i = 0; i < rAtoms.length; i++) {
        const alt = rAtoms[i].altLoc;
        if (alt && alt !== '.' && alt !== '?' && alt !== ' ') {
            if (best === null || alt < best) best = alt;
        }
    }
    return best;
}

function _appendSingleHeavyAtom(atom, ownerPos, fallbackChain, heavyOut, primaryAlt, opR = null, opT = null, useFallbackChain = false) {
    if (!_isHeavySurfaceAtom(atom)) return;
    const alt = atom.altLoc;
    if (alt && alt !== '.' && alt !== '?' && alt !== ' ' && primaryAlt && alt !== primaryAlt) return;
    let x = atom.x, y = atom.y, z = atom.z;
    if (!Number.isFinite(x) || !Number.isFinite(y) || !Number.isFinite(z)) return;
    if (opR && opT) {
        const nx = opR[0] * x + opR[1] * y + opR[2] * z + opT[0];
        const ny = opR[3] * x + opR[4] * y + opR[5] * z + opT[1];
        const nz = opR[6] * x + opR[7] * y + opR[8] * z + opT[2];
        x = nx; y = ny; z = nz;
    }
    const ch = (!useFallbackChain && atom.chain !== undefined && atom.chain !== '')
        ? String(atom.chain)
        : String(fallbackChain || 'A');
    let cid = heavyOut.chainMap.get(ch);
    if (cid === undefined) {
        cid = heavyOut.chainNames.length;
        heavyOut.chainNames.push(ch);
        heavyOut.chainMap.set(ch, cid);
    }
    heavyOut.coords.push(x, y, z);
    heavyOut.owners.push(ownerPos);
    heavyOut.chains.push(cid);
}

function _appendResidueHeavyAtoms(rAtoms, ownerPos, fallbackChain, heavyOut, opR = null, opT = null, useFallbackChain = false) {
    if (!heavyOut || !rAtoms || !rAtoms.length) return;
    const primaryAlt = _residuePrimaryAlt(rAtoms);
    for (let ai = 0; ai < rAtoms.length; ai++) {
        _appendSingleHeavyAtom(rAtoms[ai], ownerPos, fallbackChain, heavyOut, primaryAlt, opR, opT, useFallbackChain);
    }
}

function _cvStep2Init(allResidues, modresMap, chemCompMap, includeAllResidues, structConn, opts = null, packed = false) {
    const wantPolymerIds = !!(structConn && structConn.length > 0);
    const wantHeavy = !!(opts && (opts.keepHeavyAtoms || opts.keepBackbone));
    const chainNucleic = resolveChainNucleicTypes(allResidues);
    const SHORT_PEPTIDE_MAX = 2;
    const isProt = new Uint8Array(allResidues.length);
    const shortPeptideChains = new Set();
    const protPerChain = new Map();
    for (let idx = 0; idx < allResidues.length; idx++) {
        const r = allResidues[idx];
        const yes = includeAllResidues
            ? isRealAminoAcid(r, modresMap, chemCompMap, null, -1)
            : isRealAminoAcid(r, modresMap, chemCompMap, allResidues, idx);
        isProt[idx] = yes ? 1 : 0;
        if (yes) protPerChain.set(r.chain, (protPerChain.get(r.chain) || 0) + 1);
    }
    if (!includeAllResidues) {
        for (const [chain, n] of protPerChain) {
            if (n <= SHORT_PEPTIDE_MAX) shortPeptideChains.add(chain);
        }
    }
    const coordsCap = packed ? Math.max(256, allResidues.length + 64) : 0;
    return {
        allResidues, chainNucleic, isProt, shortPeptideChains, wantPolymerIds,
        packed: !!packed,
        posCount: 0,
        coordsCap,
        coordsFlat: packed ? new Float64Array(coordsCap * 3) : null,
        coords: packed ? null : [],
        plddts: [], position_chains: [], position_types: [],
        residues: [], residue_numbers: [], position_elements: [],
        atomSerialToIndex: new Map(), atomIdToIndex: new Map(),
        multiAtomResidues: [], sidechainEntries: [],
        heavyOut: wantHeavy ? { coords: [], owners: [], chains: [], chainNames: [], chainMap: new Map() } : null,
        bonds: null, disulfideResidues: null, disulfUnresolved: 0, covalentLinks: null, result: null
    };
}

function _cvPushCoord(st, x, y, z) {
    if (st.packed) {
        const idx = st.posCount++;
        if (idx >= st.coordsCap) {
            st.coordsCap *= 2;
            const next = new Float64Array(st.coordsCap * 3);
            next.set(st.coordsFlat);
            st.coordsFlat = next;
        }
        const o = idx * 3;
        st.coordsFlat[o] = x;
        st.coordsFlat[o + 1] = y;
        st.coordsFlat[o + 2] = z;
        return idx;
    }
    const idx = st.coords.length;
    st.coords.push([x, y, z]);
    return idx;
}

function _cvStep3EmitRange(st, startIdx, endIdx, modresMap, chemCompMap, includeAllResidues) {
    const { allResidues, chainNucleic, isProt, shortPeptideChains, wantPolymerIds,
        plddts, position_chains, position_types, residues, residue_numbers,
        position_elements, atomSerialToIndex, atomIdToIndex, multiAtomResidues, sidechainEntries, heavyOut } = st;
    for (let idx = startIdx; idx < endIdx; idx++) {
        const residue = allResidues[idx];
        const is_protein = !!isProt[idx];
        const shortPeptide = is_protein && shortPeptideChains.has(residue.chain)
            && _residueHasBackbone(residue);
        let nucleicType = null;
        if (!is_protein) {
            nucleicType = includeAllResidues
                ? isRealNucleicAcid(residue, modresMap, chemCompMap, null, -1)
                : isRealNucleicAcid(residue, modresMap, chemCompMap, allResidues, idx);
        }
        if (nucleicType && !nucleicSugarVote(residue.resName, residue)
            && chainNucleic.has(residue.chain)) {
            nucleicType = chainNucleic.get(residue.chain);
        }

        if (is_protein && !shortPeptide) {
            const ca = residue.caAtom || residue.atoms.find(a => a.atomName === 'CA');
            if (ca) {
                const newIndex = _cvPushCoord(st, ca.x, ca.y, ca.z);
                const ch = ca.chain !== undefined ? ca.chain : residue.chain;
                const rseq = ca.resSeq !== undefined ? ca.resSeq : residue.resSeq;
                plddts.push(normalizePlddt(ca.b));
                position_chains.push(ch);
                position_types.push('P');
                residues.push(ca.res_name || ca.resName || residue.resName);
                residue_numbers.push(ca.res_seq || ca.resSeq || residue.resSeq);
                sidechainEntries.push({ pos: newIndex, residue });
                if (heavyOut) _appendResidueHeavyAtoms(residue.atoms, newIndex, ch, heavyOut);
                if (ca.serial !== undefined) atomSerialToIndex.set(ca.serial, newIndex);
                if (wantPolymerIds) {
                    atomIdToIndex.set(`${ch}:${rseq}:${ca.atomName}`,
                        newIndex);
                }
            }
        } else if (nucleicType) {
            const c4_atom = residue.c4Atom || residue.atoms.find(a => a.atomName === "C4'" || a.atomName === "C4*");
            if (c4_atom) {
                const newIndex = _cvPushCoord(st, c4_atom.x, c4_atom.y, c4_atom.z);
                const ch = c4_atom.chain !== undefined ? c4_atom.chain : residue.chain;
                const rseq = c4_atom.resSeq !== undefined ? c4_atom.resSeq : residue.resSeq;
                plddts.push(normalizePlddt(c4_atom.b));
                position_chains.push(ch);
                position_types.push(nucleicType);
                residues.push(c4_atom.res_name || c4_atom.resName || residue.resName);
                residue_numbers.push(c4_atom.res_seq || c4_atom.resSeq || residue.resSeq);
                sidechainEntries.push({ pos: newIndex, residue, nucleic: true });
                if (heavyOut) _appendResidueHeavyAtoms(residue.atoms, newIndex, ch, heavyOut);
                if (c4_atom.serial !== undefined) atomSerialToIndex.set(c4_atom.serial, newIndex);
                if (wantPolymerIds) {
                    atomIdToIndex.set(
                        `${ch}:${rseq}:${c4_atom.atomName}`,
                        newIndex);
                }
            }
        } else if (shortPeptide || includeAllResidues || residue.record === 'HETATM') {
            multiAtomResidues.push(residue);
            const rAtoms = residue.atoms;
            const ligAlt = heavyOut ? _residuePrimaryAlt(rAtoms) : null;
            for (let ai = 0; ai < rAtoms.length; ai++) {
                const atom = rAtoms[ai];
                if (atom.element !== 'H' && atom.element !== 'D') {
                    const newIndex = _cvPushCoord(st, atom.x, atom.y, atom.z);
                    const ch = atom.chain !== undefined ? atom.chain : residue.chain;
                    const rseq = atom.resSeq !== undefined ? atom.resSeq : residue.resSeq;
                    plddts.push(normalizePlddt(atom.b));
                    position_chains.push(ch);
                    position_types.push('L');
                    position_elements[newIndex] = elementOfAtom(atom);
                    residues.push(atom.res_name || atom.resName || residue.resName);
                    residue_numbers.push(atom.res_seq || atom.resSeq || residue.resSeq);
                    if (heavyOut) _appendSingleHeavyAtom(atom, newIndex, ch, heavyOut, ligAlt);
                    if (atom.serial !== undefined) atomSerialToIndex.set(atom.serial, newIndex);
                    const idKey = `${ch}:${rseq}:${atom.atomName}`;
                    atomIdToIndex.set(idKey, newIndex);
                }
            }
        }
    }
}

function _cvStep4ResolveBonds(st, conectMap, structConn, chemCompBondMap) {
    const { plddts, position_chains, position_types, residues, residue_numbers,
        position_elements, atomSerialToIndex, atomIdToIndex, multiAtomResidues } = st;
    const posLen = st.packed ? st.posCount : st.coords.length;
    if (st.packed && st.coordsFlat.length !== posLen * 3) {
        st.coordsFlat = st.coordsFlat.slice(0, posLen * 3);
    }
    const coords = st.packed ? st.coordsFlat : st.coords;

    const bonds = [];

    // 1. Process PDB CONECT records
    if (conectMap && conectMap.size > 0) {
        const processedBonds = new Set();

        for (const [serial1, bondedSerials] of conectMap.entries()) {
            const idx1 = atomSerialToIndex.get(serial1);
            if (idx1 === undefined) continue;

            for (const serial2 of bondedSerials) {
                const idx2 = atomSerialToIndex.get(serial2);
                if (idx2 === undefined) continue;

                const minIdx = Math.min(idx1, idx2);
                const maxIdx = Math.max(idx1, idx2);
                const bondKey = `${minIdx}-${maxIdx}`;

                if (!processedBonds.has(bondKey)) {
                    bonds.push([minIdx, maxIdx]);
                    processedBonds.add(bondKey);
                }
            }
        }
    }

    // 2. Process CIF _struct_conn records
    const disulfideResidues = [];
    let disulfUnresolved = 0;
    const disulfRecords = [];
    const covalentLinks = [];
    if (structConn && structConn.length > 0) {
        const processedBonds = new Set();

        for (const conn of structConn) {
            const key1 = `${conn.chain1}:${conn.seq1}:${conn.atom1}`;
            const key2 = `${conn.chain2}:${conn.seq2}:${conn.atom2}`;

            if (conn.type === 'disulf') {
                const r1 = atomIdToIndex.get(`${conn.chain1}:${conn.seq1}:CA`);
                const r2 = atomIdToIndex.get(`${conn.chain2}:${conn.seq2}:CA`);
                const cys = (i) => residues[i] === 'CYS';
                if (r1 !== undefined && r2 !== undefined && r1 !== r2
                    && cys(r1) && cys(r2)) {
                    disulfideResidues.push(r1 < r2 ? [r1, r2] : [r2, r1]);
                    disulfRecords.push(conn);
                } else {
                    disulfUnresolved += 1;
                }
            }

            const idx1 = atomIdToIndex.get(key1);
            const idx2 = atomIdToIndex.get(key2);

            if (idx1 !== undefined && idx2 !== undefined) {
                const minIdx = Math.min(idx1, idx2);
                const maxIdx = Math.max(idx1, idx2);
                const bondKey = `${minIdx}-${maxIdx}`;
                if (!processedBonds.has(bondKey)) {
                    bonds.push([minIdx, maxIdx]);
                    processedBonds.add(bondKey);
                }
                continue;
            }

            const endOf = (chain, seq, atom, idx) => {
                if (idx !== undefined) return [idx, ''];
                const ca = atomIdToIndex.get(`${chain}:${seq}:CA`);
                return ca === undefined ? null : [ca, atom];
            };
            if (conn.type !== 'covale') continue;
            const e1 = endOf(conn.chain1, conn.seq1, conn.atom1, idx1);
            const e2 = endOf(conn.chain2, conn.seq2, conn.atom2, idx2);
            if (e1 && e2 && e1[0] !== e2[0]) {
                covalentLinks.push([e1[0], e2[0], e1[1], e2[1]]);
            }
        }
    }

    // 3. Process explicit bonds from _chem_comp_bond (CIF component bonds)
    if (chemCompBondMap && chemCompBondMap.size > 0) {
        const processedBonds = new Set();

        for (const residue of multiAtomResidues) {
            const resName = residue.resName;
            if (chemCompBondMap.has(resName)) {
                const bondsInComp = chemCompBondMap.get(resName);
                for (const bondDef of bondsInComp) {
                    const atomName1 = bondDef.atom1;
                    const atomName2 = bondDef.atom2;

                    const idKey1 = `${residue.chain}:${residue.resSeq}:${atomName1}`;
                    const idKey2 = `${residue.chain}:${residue.resSeq}:${atomName2}`;

                    const idx1 = atomIdToIndex.get(idKey1);
                    const idx2 = atomIdToIndex.get(idKey2);

                    if (idx1 !== undefined && idx2 !== undefined) {
                        const minIdx = Math.min(idx1, idx2);
                        const maxIdx = Math.max(idx1, idx2);
                        const bondKey = `${minIdx}-${maxIdx}`;

                        if (!processedBonds.has(bondKey)) {
                            bonds.push([minIdx, maxIdx]);
                            processedBonds.add(bondKey);
                        }
                    }
                }
            }
        }
    }
    let anyElements = false;
    for (let i = 0; i < posLen; i++) {
        if (position_elements[i]) anyElements = true; else position_elements[i] = '';
    }

    const result = { coords, atomIdToIndex };
    if (anyElements) {
        result.position_elements = position_elements;
    }

    if (bonds.length > 0) {
        result.bonds = bonds;
    }
    if (disulfRecords.length > 0 && disulfUnresolved === 0) {
        for (const sfx of biounitApi.assemblyCopySuffixes(position_chains)) {
            for (const conn of disulfRecords) {
                const r1 = atomIdToIndex.get(`${conn.chain1}${sfx}:${conn.seq1}:CA`);
                const r2 = atomIdToIndex.get(`${conn.chain2}${sfx}:${conn.seq2}:CA`);
                if (r1 !== undefined && r2 !== undefined && r1 !== r2
                    && residues[r1] === 'CYS' && residues[r2] === 'CYS') {
                    disulfideResidues.push(r1 < r2 ? [r1, r2] : [r2, r1]);
                } else {
                    disulfUnresolved += 1;
                }
            }
        }
    }
    if (disulfideResidues.length > 0 && disulfUnresolved === 0) {
        result.disulfideResidues = disulfideResidues;
    }

    if (position_types.length > 0) {
        result.position_types = position_types;
    }
    let anyPlddt = false;
    for (let i = 0; i < plddts.length; i++) {
        if (!Number.isNaN(plddts[i])) { anyPlddt = true; break; }
    }
    if (anyPlddt) {
        result.plddts = plddts;
    } else if (!st.packed && plddts.length > 0) {
        console.warn('All pLDDT values are NaN - B-factor column may be empty in PDB file');
    }

    if (position_chains.length > 0) {
        result.chains = position_chains;
    }
    let anyResName = false;
    for (let i = 0; i < residues.length; i++) {
        const r = residues[i];
        if (r && r.trim()) { anyResName = true; break; }
    }
    if (anyResName) {
        result.position_names = residues;
    }
    let anyResNum = false;
    for (let i = 0; i < residue_numbers.length; i++) {
        if (!Number.isNaN(residue_numbers[i])) { anyResNum = true; break; }
    }
    if (anyResNum) {
        result.residue_numbers = residue_numbers;
    }
    st.covalentLinks = covalentLinks;
    st.result = result;
}

function _packWorkerResult(result, st) {
    const n = st.posCount;
    const typeCodes = new Uint8Array(n);
    const pt = result.position_types || st.position_types;
    for (let i = 0; i < n; i++) {
        const c = pt[i];
        typeCodes[i] = c === 'P' ? 0 : (c === 'D' ? 1 : (c === 'R' ? 2 : 3));
    }
    const rnSrc = result.residue_numbers || st.residue_numbers;
    const resNums = new Int32Array(n);
    for (let i = 0; i < n; i++) resNums[i] = rnSrc[i];

    const packDict = (arr) => {
        const map = new Map();
        const dict = [];
        let idx = new Uint16Array(n);
        let wide = false;
        for (let i = 0; i < n; i++) {
            const s = arr[i] || '';
            let id = map.get(s);
            if (id === undefined) {
                id = dict.length;
                if (id === 65536 && !wide) {
                    const next = new Uint32Array(n);
                    next.set(idx);
                    idx = next;
                    wide = true;
                }
                dict.push(s);
                map.set(s, id);
            }
            idx[i] = id;
        }
        return { idx, dict };
    };

    const chP = packDict(result.chains || st.position_chains);
    const nmP = packDict(result.position_names || st.residues);
    const elArr = result.position_elements;
    const elP = elArr ? packDict(elArr) : { idx: null, dict: null };
    const plddts = result.plddts ? new Float32Array(result.plddts) : null;

    let bondsFlat = null;
    if (result.bonds && result.bonds.length > 0) {
        const b = result.bonds;
        bondsFlat = new Int32Array(b.length * 2);
        for (let i = 0; i < b.length; i++) {
            bondsFlat[i * 2] = b[i][0];
            bondsFlat[i * 2 + 1] = b[i][1];
        }
    }
    let disulfideFlat = null;
    if (result.disulfideResidues && result.disulfideResidues.length > 0) {
        const dr = result.disulfideResidues;
        disulfideFlat = new Int32Array(dr.length * 2);
        for (let i = 0; i < dr.length; i++) {
            disulfideFlat[i * 2] = dr[i][0];
            disulfideFlat[i * 2 + 1] = dr[i][1];
        }
    }

    const out = {
        n,
        coordsFlat: st.coordsFlat,
        resNums,
        typeCodes,
        plddts,
        chainIdx: chP.idx,
        chainDict: chP.dict,
        nameIdx: nmP.idx,
        nameDict: nmP.dict,
        elemIdx: elP.idx,
        elemDict: elP.dict,
        bondsFlat,
        sidechains: result.sidechains || null,
        heavyAtoms: result.heavyAtoms || null,
        covalentLinks: (result.covalentLinks && result.covalentLinks.length) ? result.covalentLinks : null,
    };
    if (disulfideFlat) out.disulfideFlat = disulfideFlat;
    return out;
}

function _cvStep5AttachSidechains(st, useTemplateCache = false) {
    const { sidechainEntries, covalentLinks, result, heavyOut } = st;
    const coordSrc = st.packed ? st.coordsFlat : st.coords;
    const __scT0 = (typeof performance !== 'undefined') ? performance.now() : 0;
    const sidechains = sidechainsApi && sidechainsApi.buildSidechainTable
        ? sidechainsApi.buildSidechainTable(coordSrc, sidechainEntries, useTemplateCache)
        : null;
    if (typeof window !== 'undefined' && typeof performance !== 'undefined') {
        window.__sidechainMs = (window.__sidechainMs || 0) + (performance.now() - __scT0);
    }
    if (sidechains) {
        result.sidechains = sidechains;
    }
    if (heavyOut && heavyOut.owners.length > 0) {
        const ChainArr = heavyOut.chainNames && heavyOut.chainNames.length > 65535 ? Uint32Array : Uint16Array;
        result.heavyAtoms = {
            coords: new Float32Array(heavyOut.coords),
            owners: new Int32Array(heavyOut.owners),
            chains: new ChainArr(heavyOut.chains),
            chainNames: heavyOut.chainNames,
        };
    }
    if (covalentLinks.length > 0) {
        const qPos = new Set();
        for (let li = 0; li < covalentLinks.length; li++) {
            const lk = covalentLinks[li];
            if (lk[2]) qPos.add(lk[0]);
            if (lk[3]) qPos.add(lk[1]);
        }
        const known = new Set();
        if (sidechains && qPos.size > 0) {
            const scPos = sidechains.pos;
            const scNames = sidechains.names;
            for (let k = 0; k < scPos.length; k++) {
                const p = scPos[k];
                if (qPos.has(p)) known.add(p + ':' + scNames[k]);
            }
        }
        const kept = covalentLinks.filter(([a, b, na, nb]) =>
            (!na || known.has(a + ':' + na)) && (!nb || known.has(b + ':' + nb)));
        if (kept.length) result.covalentLinks = kept;
    }
    return st.packed ? _packWorkerResult(result, st) : result;
}

function _opIsIdentity(op) {
    const R = op.R, t = op.t;
    return R[0] === 1 && R[1] === 0 && R[2] === 0
        && R[3] === 0 && R[4] === 1 && R[5] === 0
        && R[6] === 0 && R[7] === 0 && R[8] === 1
        && t[0] === 0 && t[1] === 0 && t[2] === 0;
}

function _classifyDepositedModel(allResidues, depInit, modresMap, chemCompMap, includeAllResidues, wantHeavy) {
    const { chainNucleic, isProt, shortPeptideChains } = depInit;
    const chainRuns = [];
    let curChain = null;
    let curRun = null;
    let depPosTotal = 0;
    for (let idx = 0; idx < allResidues.length; idx++) {
        const residue = allResidues[idx];
        if (residue.chain !== curChain || !curRun) {
            curChain = residue.chain;
            curRun = { chain: curChain, items: [], posCount: 0 };
            chainRuns.push(curRun);
        }
        const is_protein = !!isProt[idx];
        const shortPeptide = is_protein && shortPeptideChains.has(residue.chain)
            && _residueHasBackbone(residue);
        let nucleicType = null;
        if (!is_protein) {
            nucleicType = includeAllResidues
                ? isRealNucleicAcid(residue, modresMap, chemCompMap, null, -1)
                : isRealNucleicAcid(residue, modresMap, chemCompMap, allResidues, idx);
        }
        if (nucleicType && !nucleicSugarVote(residue.resName, residue)
            && chainNucleic.has(residue.chain)) {
            nucleicType = chainNucleic.get(residue.chain);
        }
        if (is_protein && !shortPeptide) {
            const ca = residue.caAtom || residue.atoms.find(a => a.atomName === 'CA');
            if (ca) {
                curRun.items.push({ kind: 1, residue, atom: ca });
                curRun.posCount++;
                depPosTotal++;
            }
        } else if (nucleicType) {
            const c4 = residue.c4Atom || residue.atoms.find(a => a.atomName === "C4'" || a.atomName === "C4*");
            if (c4) {
                curRun.items.push({ kind: 2, residue, atom: c4, nucType: nucleicType });
                curRun.posCount++;
                depPosTotal++;
            }
        } else if (shortPeptide || includeAllResidues || residue.record === 'HETATM') {
            const rAtoms = residue.atoms;
            const ligAtoms = [];
            for (let ai = 0; ai < rAtoms.length; ai++) {
                const atom = rAtoms[ai];
                if (atom.element !== 'H' && atom.element !== 'D') ligAtoms.push(atom);
            }
            if (ligAtoms.length > 0) {
                curRun.items.push({
                    kind: 3,
                    residue,
                    atoms: ligAtoms,
                    ligAlt: wantHeavy ? _residuePrimaryAlt(rAtoms) : null,
                });
                curRun.posCount += ligAtoms.length;
                depPosTotal += ligAtoms.length;
            }
        }
    }
    return { chainRuns, depPosTotal };
}

function convertModelResiduesToFrame(allResidues, cfg = null) {
    const modresMap = (cfg && cfg.modresMap) || null;
    const chemCompMap = (cfg && cfg.chemCompMap) || null;
    const includeAllResidues = !!(cfg && cfg.includeAllResidues);
    const conectMap = (cfg && cfg.conectMap) || null;
    const structConn = (cfg && cfg.structConn) || null;
    const chemCompBondMap = (cfg && cfg.chemCompBondMap) || null;
    const ops = (cfg && cfg.ops) || null;
    const opts = (cfg && cfg.opts) || null;
    const packed = !!(cfg && cfg.packed);

    inFileChainOrder(allResidues);

    let workResidues = allResidues;
    let expOps = null;
    if (ops && ops.length === 1 && ops[0].id === '1' && _opIsIdentity(ops[0])) {
        const ch = ops[0].chains;
        if (ch && ch.length > 0) {
            const allow = new Set(ch);
            const filtered = allResidues.filter((r) => allow.has(r.chain));
            if (filtered.length > 0) workResidues = filtered;
        }
    } else if (ops && ops.length > 0) {
        expOps = ops;
    }

    if (!expOps) {
        const st = _cvStep2Init(workResidues, modresMap, chemCompMap, includeAllResidues, structConn, opts, packed);
        _cvStep3EmitRange(st, 0, workResidues.length, modresMap, chemCompMap, includeAllResidues);
        _cvStep4ResolveBonds(st, conectMap, structConn, chemCompBondMap);
        return _cvStep5AttachSidechains(st, false);
    }

    const wantHeavy = !!(opts && (opts.keepHeavyAtoms || opts.keepBackbone));
    const depInit = _cvStep2Init(allResidues, modresMap, chemCompMap, includeAllResidues, structConn, opts, false);
    const { chainRuns, depPosTotal } = _classifyDepositedModel(
        allResidues, depInit, modresMap, chemCompMap, includeAllResidues, wantHeavy
    );

    const plan = [];
    let totalPos = 0;
    for (let oi = 0; oi < expOps.length; oi++) {
        const op = expOps[oi];
        const opChains = op.chains;
        if (opChains && opChains.length > 0) {
            const want = new Set(opChains);
            for (let ci = 0; ci < chainRuns.length; ci++) {
                const run = chainRuns[ci];
                if (want.has(run.chain)) {
                    plan.push({ op, run });
                    totalPos += run.posCount;
                }
            }
        } else {
            for (let ci = 0; ci < chainRuns.length; ci++) {
                const run = chainRuns[ci];
                plan.push({ op, run });
                totalPos += run.posCount;
            }
        }
    }

    if (totalPos === 0 && depPosTotal > 0) {
        const stFallback = _cvStep2Init(allResidues, modresMap, chemCompMap, includeAllResidues, structConn, opts, packed);
        _cvStep3EmitRange(stFallback, 0, allResidues.length, modresMap, chemCompMap, includeAllResidues);
        _cvStep4ResolveBonds(stFallback, conectMap, structConn, chemCompBondMap);
        return _cvStep5AttachSidechains(stFallback, false);
    }

    const coordsFlat = packed ? new Float64Array(totalPos * 3) : null;
    const coords = packed ? null : new Array(totalPos);
    const plddts = new Array(totalPos);
    const position_chains = new Array(totalPos);
    const position_types = new Array(totalPos);
    const residues = new Array(totalPos);
    const residue_numbers = new Array(totalPos);
    const position_elements = new Array(totalPos);
    const atomSerialToIndex = new Map();
    const atomIdToIndex = new Map();
    const multiAtomResidues = [];
    const sidechainEntries = [];
    const heavyOut = wantHeavy ? { coords: [], owners: [], chains: [], chainNames: [], chainMap: new Map() } : null;
    const wantPolymerIds = depInit.wantPolymerIds;

    let writePos = 0;
    const chainNameCache = new Map();
    for (let pi = 0; pi < plan.length; pi++) {
        const entry = plan[pi];
        const op = entry.op;
        const run = entry.run;
        let ch;
        if (op.id === '1') {
            ch = run.chain;
        } else {
            const ck = run.chain + '\u0000' + op.id;
            ch = chainNameCache.get(ck);
            if (ch === undefined) {
                ch = String(run.chain || '') + '|' + op.id;
                chainNameCache.set(ck, ch);
            }
        }
        const isIdent = _opIsIdentity(op);
        const opR = isIdent ? null : op.R;
        const opT = isIdent ? null : op.t;
        const r0 = opR ? opR[0] : 1, r1 = opR ? opR[1] : 0, r2 = opR ? opR[2] : 0;
        const r3 = opR ? opR[3] : 0, r4 = opR ? opR[4] : 1, r5 = opR ? opR[5] : 0;
        const r6 = opR ? opR[6] : 0, r7 = opR ? opR[7] : 0, r8 = opR ? opR[8] : 1;
        const t0 = opT ? opT[0] : 0, t1 = opT ? opT[1] : 0, t2 = opT ? opT[2] : 0;

        const items = run.items;
        for (let ii = 0; ii < items.length; ii++) {
            const it = items[ii];
            const res = it.residue;
            if (it.kind === 1 || it.kind === 2) {
                const atom = it.atom;
                const rseq = atom.resSeq !== undefined ? atom.resSeq : res.resSeq;
                const ax = atom.x, ay = atom.y, az = atom.z;
                const wx = opR ? (r0 * ax + r1 * ay + r2 * az + t0) : ax;
                const wy = opR ? (r3 * ax + r4 * ay + r5 * az + t1) : ay;
                const wz = opR ? (r6 * ax + r7 * ay + r8 * az + t2) : az;
                const idx = writePos++;
                if (packed) {
                    const c0 = idx * 3;
                    coordsFlat[c0] = wx; coordsFlat[c0 + 1] = wy; coordsFlat[c0 + 2] = wz;
                } else {
                    coords[idx] = [wx, wy, wz];
                }
                plddts[idx] = normalizePlddt(atom.b);
                position_chains[idx] = ch;
                position_types[idx] = it.kind === 1 ? 'P' : it.nucType;
                residues[idx] = atom.res_name || atom.resName || res.resName;
                residue_numbers[idx] = atom.res_seq || atom.resSeq || res.resSeq;
                sidechainEntries.push({
                    pos: idx,
                    residue: res,
                    nucleic: it.kind === 2,
                    opR,
                    opT,
                });
                if (heavyOut) _appendResidueHeavyAtoms(res.atoms, idx, ch, heavyOut, opR, opT, true);
                if (atom.serial !== undefined) atomSerialToIndex.set(atom.serial, idx);
                if (wantPolymerIds) atomIdToIndex.set(`${ch}:${rseq}:${atom.atomName}`, idx);
            } else {
                multiAtomResidues.push({ resName: res.resName, chain: ch, resSeq: res.resSeq });
                const rAtoms = it.atoms;
                for (let ai = 0; ai < rAtoms.length; ai++) {
                    const atom = rAtoms[ai];
                    const rseq = atom.resSeq !== undefined ? atom.resSeq : res.resSeq;
                    const ax = atom.x, ay = atom.y, az = atom.z;
                    const wx = opR ? (r0 * ax + r1 * ay + r2 * az + t0) : ax;
                    const wy = opR ? (r3 * ax + r4 * ay + r5 * az + t1) : ay;
                    const wz = opR ? (r6 * ax + r7 * ay + r8 * az + t2) : az;
                    const idx = writePos++;
                    if (packed) {
                        const c0 = idx * 3;
                        coordsFlat[c0] = wx; coordsFlat[c0 + 1] = wy; coordsFlat[c0 + 2] = wz;
                    } else {
                        coords[idx] = [wx, wy, wz];
                    }
                    plddts[idx] = normalizePlddt(atom.b);
                    position_chains[idx] = ch;
                    position_types[idx] = 'L';
                    position_elements[idx] = elementOfAtom(atom);
                    residues[idx] = atom.res_name || atom.resName || res.resName;
                    residue_numbers[idx] = atom.res_seq || atom.resSeq || res.resSeq;
                    if (heavyOut) _appendSingleHeavyAtom(atom, idx, ch, heavyOut, it.ligAlt, opR, opT, true);
                    if (atom.serial !== undefined) atomSerialToIndex.set(atom.serial, idx);
                    atomIdToIndex.set(`${ch}:${rseq}:${atom.atomName}`, idx);
                }
            }
        }
    }

    const stExp = {
        allResidues,
        wantPolymerIds,
        packed,
        posCount: totalPos,
        coordsCap: totalPos,
        coordsFlat,
        coords,
        plddts,
        position_chains,
        position_types,
        residues,
        residue_numbers,
        position_elements,
        atomSerialToIndex,
        atomIdToIndex,
        multiAtomResidues,
        sidechainEntries,
        heavyOut,
        bonds: null,
        disulfideResidues: null,
        disulfUnresolved: 0,
        covalentLinks: null,
        result: null,
    };
    _cvStep4ResolveBonds(stExp, conectMap, structConn, chemCompBondMap);
    return _cvStep5AttachSidechains(stExp, expOps.length > 1);
}

// Synchronous non-generator path avoiding JS Generator allocation on cold start.
function convertParsedToFrameData(atoms, modresMap = null, chemCompMap = null, includeAllResidues = false, conectMap = null, structConn = null, chemCompBondMap = null, opts = null) {
    const allResidues = _cvStep1Group(atoms);
    return convertModelResiduesToFrame(allResidues, {
        modresMap,
        chemCompMap,
        includeAllResidues,
        conectMap,
        structConn,
        chemCompBondMap,
        opts,
    });
}

return {
    STANDARD_AMINO_ACIDS,
    STANDARD_NUCLEIC_ACIDS,
    inFileChainOrder,
    residuesByChainSeq,
    isResidueConnected,
    isRealAminoAcid,
    RIBOSE_2OH_ATOMS,
    DEOXY_2H_ATOMS,
    nucleicSugarVote,
    standardNucleicType,
    resolveChainNucleicTypes,
    isRealNucleicAcid,
    _MODIFIED_RESIDUE_MAP,
    getModifiedResidueType,
    getStandardResidueName,
    normalizePlddt,
    elementOfAtom,
    _residueHasBackbone,
    _cvStep1Group,
    _cvStep2Init,
    _cvStep3EmitRange,
    _cvStep4ResolveBonds,
    _cvStep5AttachSidechains,
    convertModelResiduesToFrame,
    convertParsedToFrameData,
    convertParsedToFrameDataSteps,
};
}

// Drained a slice at a time, reporting how far through it is.
async function convertParsedToFrameDataAsync(...args) {
    const it = convertParsedToFrameDataSteps(...args);
    for (;;) {
        const __cvT0 = (typeof performance !== 'undefined') ? performance.now() : 0;
        const r = it.next();
        if (typeof window !== 'undefined' && typeof performance !== 'undefined') {
            window.__convertMs = (window.__convertMs || 0) + (performance.now() - __cvT0);
        }
        if (r.done) return r.value;
        await yieldIfBusy();
    }
}

function trimSidechainTable(sc) {
    if (!sc || !sc.pos || !sc.pos.length) return null;
    const coef = new Array(sc.coef.length);
    for (let i = 0; i < sc.coef.length; i++) {
        coef[i] = Math.round(sc.coef[i] * 100) / 100;
    }
    return {
        pos: Array.from(sc.pos),
        frameOf: Array.from(sc.frameOf),
        coef,
        bonds: Array.from(sc.bonds),
        toBackbone: Array.from(sc.toBackbone || []),
        elements: Array.from(sc.elements || []).join(','),
        onBackbone: Array.from(sc.onBackbone || []),
    };
}

function reviveSidechainTable(raw) {
    if (!raw || !raw.pos || !raw.pos.length) return null;
    return {
        pos: new Int32Array(raw.pos),
        frameOf: new Int32Array(raw.frameOf),
        coef: new Float32Array(raw.coef),
        bonds: new Int32Array(raw.bonds || []),
        toBackbone: new Int32Array(raw.toBackbone || []),
        names: raw.names || [],
        elements: typeof raw.elements === 'string'
            ? (raw.elements.length ? raw.elements.split(',') : [])
            : (raw.elements || []),
        onBackbone: new Uint8Array(raw.onBackbone || []),
    };
}

function createLigandGroupKey(chain, resSeq, resName, atomIndex) {
    if (resName) {
        return `${chain}:${resSeq}:${resName}`;
    } else if (resSeq !== undefined && resSeq !== null) {
        return `${chain}:${resSeq}`;
    } else {
        return `${chain}:${atomIndex}`;
    }
}

function groupLigandAtoms(chains, positionTypes, residueNumbers, positionNames) {
    const ligandGroups = new Map();
    if (!chains || !positionTypes || chains.length !== positionTypes.length) {
        return ligandGroups;
    }
    const hasResidueNumbers = residueNumbers && residueNumbers.length === chains.length;
    const hasPositionNames = positionNames && positionNames.length === chains.length;
    let isDefaultSequential = false;
    if (hasResidueNumbers) {
        isDefaultSequential = residueNumbers.every((val, idx) => val === idx + 1);
    }
    const useFallbackGrouping = !hasResidueNumbers ||
        (isDefaultSequential && (!hasPositionNames || positionNames.every(r => !r || r === 'UNK')));
    if (useFallbackGrouping) {
        const chainLigandGroups = new Map();
        for (let i = 0; i < positionTypes.length; i++) {
            if (positionTypes[i] === 'L') {
                const chain = chains[i];
                if (!chainLigandGroups.has(chain)) {
                    chainLigandGroups.set(chain, []);
                }
                chainLigandGroups.get(chain).push(i);
            }
        }
        for (const [chain, positionIndices] of chainLigandGroups) {
            if (positionIndices.length > 0) {
                const groupKey = createLigandGroupKey(chain, null, null, positionIndices[0]);
                ligandGroups.set(groupKey, positionIndices);
            }
        }
    } else {
        for (let i = 0; i < positionTypes.length; i++) {
            if (positionTypes[i] === 'L') {
                const chain = chains[i];
                const residueNum = hasResidueNumbers ? residueNumbers[i] : null;
                const positionName = hasPositionNames ? positionNames[i] : null;
                let groupKey;
                if (positionName && positionName !== 'UNK') {
                    groupKey = createLigandGroupKey(chain, residueNum, positionName, i);
                } else if (residueNum !== undefined && residueNum !== null) {
                    groupKey = createLigandGroupKey(chain, residueNum, null, i);
                } else {
                    groupKey = createLigandGroupKey(chain, null, null, i);
                }
                if (!ligandGroups.has(groupKey)) {
                    ligandGroups.set(groupKey, []);
                }
                ligandGroups.get(groupKey).push(i);
            }
        }
    }
    return ligandGroups;
}

function expandLigandSelection(positionIndices, ligandGroups) {
    const expandedPositions = new Set(positionIndices);
    if (!ligandGroups || ligandGroups.size === 0) {
        return expandedPositions;
    }
    const positionToGroup = new Map();
    for (const [groupKey, positionIndicesInGroup] of ligandGroups) {
        for (const positionIdx of positionIndicesInGroup) {
            positionToGroup.set(positionIdx, groupKey);
        }
    }
    const selectedGroups = new Set();
    for (const positionIdx of positionIndices) {
        if (positionToGroup.has(positionIdx)) {
            selectedGroups.add(positionToGroup.get(positionIdx));
        }
    }
    for (const groupKey of selectedGroups) {
        const positionsInGroup = ligandGroups.get(groupKey);
        if (positionsInGroup) {
            for (const positionIdx of positionsInGroup) {
                expandedPositions.add(positionIdx);
            }
        }
    }
    return expandedPositions;
}

/**
 * Filter PAE matrix to remove ligand positions
 * @param {Array<Array<number>>} paeData - Original PAE matrix
 * @param {Array<boolean>} isLigandPosition - Boolean array indicating ligand positions
 * @returns {Array<Array<number>>} - Filtered PAE matrix
 */
function filterPAEForLigands(paeData, isLigandPosition) {
    if (!paeData || !isLigandPosition || isLigandPosition.length === 0) {
        // If TypedArray, return copy
        if (paeData && paeData.slice) return paeData.slice();
        return paeData ? paeData.map(row => [...row]) : null;
    }

    // Handle TypedArray (flat)
    if (paeData.buffer) {
        const n = Math.sqrt(paeData.length);
        // Calculate new size
        let newN = 0;
        for (let i = 0; i < isLigandPosition.length; i++) {
            if (!isLigandPosition[i]) newN++;
        }

        // If no ligands to filter, return copy
        if (newN === n) return paeData.slice();

        const filtered = new paeData.constructor(newN * newN);
        let r = 0;
        for (let i = 0; i < n; i++) {
            if (!isLigandPosition[i]) {
                let c = 0;
                for (let j = 0; j < n; j++) {
                    if (!isLigandPosition[j]) {
                        filtered[r * newN + c] = paeData[i * n + j];
                        c++;
                    }
                }
                r++;
            }
        }
        return filtered;
    }

    // Handle Array of Arrays (legacy)
    const filteredPae = [];
    for (let rowIdx = 0; rowIdx < paeData.length; rowIdx++) {
        if (!isLigandPosition[rowIdx]) {
            const filteredRow = [];
            for (let colIdx = 0; colIdx < paeData[rowIdx].length; colIdx++) {
                if (!isLigandPosition[colIdx]) {
                    filteredRow.push(paeData[rowIdx][colIdx]);
                }
            }
            filteredPae.push(filteredRow);
        }
    }
    return filteredPae;
}

/**
 * Fast extraction of PAE data from JSON text without full parsing.
 * Looks for "predicted_aligned_error": [[...]] pattern.
 * @param {string} text - JSON text
 * @returns {Uint8Array|null} - Flattened PAE matrix as Uint8Array or null
 */
function fastExtractPaeFromText(text) {
    if (!text) return null;

    // Find start of predicted_aligned_error
    // We look for "predicted_aligned_error" followed by optional whitespace and colon and [[
    const match = /"predicted_aligned_error"\s*:\s*\[\s*\[/.exec(text);
    if (!match) return null;

    const startIdx = match.index + match[0].length - 1; // Point to the first [ of [[

    // We need to parse the array of arrays.
    // Since we want to avoid full JSON parse, we can try to extract just this section.
    // However, counting brackets is safer.

    let bracketCount = 0;
    let endIdx = -1;
    let inString = false;
    let escape = false;

    for (let i = startIdx; i < text.length; i++) {
        const char = text[i];

        if (escape) {
            escape = false;
            continue;
        }

        if (char === '\\') {
            escape = true;
            continue;
        }

        if (char === '"') {
            inString = !inString;
            continue;
        }

        if (!inString) {
            if (char === '[') {
                bracketCount++;
            } else if (char === ']') {
                bracketCount--;
                if (bracketCount === 0) {
                    endIdx = i + 1;
                    break;
                }
            }
        }
    }

    if (endIdx === -1) return null;

    const paeJson = text.substring(startIdx, endIdx);

    try {
        // Parse just the matrix part
        const paeMatrix = JSON.parse(paeJson);
        return flattenPaeToArray(paeMatrix);
    } catch (e) {
        console.warn("Fast PAE parse failed, falling back", e);
        return null;
    }
}

/**
 * Helper to flatten and scale PAE matrix to Uint8Array
 */
function flattenPaeToArray(paeMatrix) {
    if (!Array.isArray(paeMatrix) || paeMatrix.length === 0) return null;

    const n = paeMatrix.length;
    const totalSize = n * n;
    const flattened = new Uint8Array(totalSize);

    for (let i = 0; i < n; i++) {
        const row = paeMatrix[i];
        if (!Array.isArray(row)) return null; // Should be square matrix

        const rowLen = row.length;
        const len = Math.min(n, rowLen);

        for (let j = 0; j < len; j++) {
            // Scale: val * 8 (max 31.75 * 8 = 254)
            // Clamp to 0-255
            let val = Math.round(row[j] * 8);
            if (val > 255) val = 255;
            if (val < 0) val = 0;
            flattened[i * n + j] = val;
        }
    }
    return flattened;
}

/**
 * Extract PAE matrix from JSON object and flatten it to Uint8Array
 * @param {object} json - PAE JSON data
 * @returns {Uint8Array|null} - Flattened PAE matrix or null
 */
function extractPaeFromJSON(json) {
    try {
        // 1. Check for pre-extracted format (our optimization)
        if (json.is_pae_extracted && json.data) {
            if (json.data instanceof Uint8Array) {
                return json.data;
            }
            return new Uint8Array(json.data);
        }

        let paeMatrix = null;

        // 2. Standard AlphaFold format: [{ "predicted_aligned_error": [[...]] }]
        if (Array.isArray(json) && json.length > 0 && json[0].predicted_aligned_error) {
            paeMatrix = json[0].predicted_aligned_error;
        }
        // 3. Object format: { "predicted_aligned_error": [[...]] }
        else if (json.predicted_aligned_error) {
            paeMatrix = json.predicted_aligned_error;
        }
        // 4. "pae" key format (some variations)
        else if (json.pae) {
            paeMatrix = json.pae;
        }

        if (!paeMatrix) {
            // It might be that 'json' IS the matrix (array of arrays)
            if (Array.isArray(json) && json.length > 0 && Array.isArray(json[0])) {
                // Heuristic: check if it looks like a square matrix of numbers
                if (json.length === json[0].length && typeof json[0][0] === 'number') {
                    paeMatrix = json;
                }
            }
        }

        if (!paeMatrix) {
            // console.warn("Could not find PAE matrix in JSON.");
            return null;
        }

        return flattenPaeToArray(paeMatrix);

    } catch (e) {
        console.error("Error extracting PAE matrix:", e);
        return null;
    }
}
/**
 * Clean object name by removing file extensions
 * @param {string} name - Original name
 * @returns {string} - Cleaned name
 */
function cleanObjectName(name) {
    return name.replace(/\.(cif|pdb|ent|zip)$/i, '');
}

/**
 * Extract ligand bonds using distance-based method
 * Uses atomic coordinates to determine which atoms are bonded
 * @param {Array<object>} atoms - Parsed atoms (filtered, matching frameData)
 * @param {object} frameData - Frame data with position_types, coords
 * @returns {Array<Array>} - Array of bonds [[idx1, idx2], ...]
 */
function extractLigandBondsFromAtoms(atoms, frameData) {
    const bonds = [];

    if (!frameData || !frameData.position_types || !frameData.coords || atoms.length === 0) {
        return bonds;
    }

    const { position_types, coords, atomIdToIndex } = frameData;

    // Build a map: residue -> list of (atom, posIndex) for atoms in that residue
    const residueMap = new Map();

    // If we don't have atomIdToIndex, we can't reliably map atoms to frame data
    if (!atomIdToIndex) {
        return bonds;
    }


    for (const atom of atoms) {
        if (atom.resName === 'HOH') continue;

        // Find the index of this atom in the frame data
        const idKey = `${atom.chain}:${atom.resSeq}:${atom.atomName}`;
        const posIndex = atomIdToIndex.get(idKey);

        if (posIndex === undefined) {
            // Atom was filtered out (e.g. protein sidechain atom not in CA-only model)
            continue;
        }


        const resKey = atom.chain + ':' + atom.resSeq + ':' + atom.resName;
        if (!residueMap.has(resKey)) {
            residueMap.set(resKey, []);
        }
        residueMap.get(resKey).push({ atom, posIndex: posIndex });
    }


    // Extract bonds for each residue using distance-based method
    const processedBonds = new Set(); // Prevent duplicates


    // ...AGAINST src/io/bonds.js, WHICH THE RENDERER READS TOO. This table
    // used to live here, which meant the notebook - where core/mol.js derives
    // the bonds instead, from one flat 2.0 A - answered the same question a
    // different way. See the banner in that file.
    const getBondDistanceThreshold = (elem1, elem2) =>
        bondMaxFor(elem1, elem2, 2.0);

    for (const [resKey, atomsInResidue] of residueMap) {
        // Only process ligand atoms
        const ligandAtoms = atomsInResidue.filter(a =>
            position_types[a.posIndex] === 'L' &&
            a.atom.element !== 'H' && a.atom.element !== 'D'
        );

        if (ligandAtoms.length > 1) {
            for (let i = 0; i < ligandAtoms.length; i++) {
                for (let j = i + 1; j < ligandAtoms.length; j++) {
                    const atom1 = ligandAtoms[i].atom;
                    const atom2 = ligandAtoms[j].atom;
                    const idx1 = ligandAtoms[i].posIndex;
                    const idx2 = ligandAtoms[j].posIndex;

                    // Calculate distance between atoms
                    const dx = atom1.x - atom2.x;
                    const dy = atom1.y - atom2.y;
                    const dz = atom1.z - atom2.z;
                    const dist = Math.sqrt(dx * dx + dy * dy + dz * dz);

                    // Get element-specific bond distance threshold
                    const threshold = getBondDistanceThreshold(atom1.element, atom2.element);

                    // Check if distance is within bonding range (min 0.9 Å to avoid overlapping atoms)
                    if (0.9 < dist && dist < threshold) {
                        const minIdx = Math.min(idx1, idx2);
                        const maxIdx = Math.max(idx1, idx2);
                        const bondKey = minIdx + ',' + maxIdx;

                        if (!processedBonds.has(bondKey)) {
                            bonds.push([minIdx, maxIdx]);
                            processedBonds.add(bondKey);
                        }
                    }
                }
            }
        }
    }
    return bonds;
}

// ============================================================================
// BIOLOGICAL ASSEMBLY PARSING
// ============================================================================

// Lightweight CIF range tokenizer (zero intermediate line slice, native s.slice)
function _tokenizeCIFRange(s, from, n) {
    const out = [];
    let i = from;
    while (i < n) {
        let c = s.charCodeAt(i);
        while (i < n && (c === 32 || c === 9 || c === 13 || c === 10)) c = s.charCodeAt(++i);
        if (i >= n) break;
        if (c === 39 || c === 34) {
            let j = ++i;
            while (j < n && s.charCodeAt(j) !== c) j++;
            out.push(s.slice(i, j));
            i = j < n ? j + 1 : n;
        } else {
            let j = i;
            for (;;) {
                if (j >= n) break;
                const d = s.charCodeAt(j);
                if (d === 32 || d === 9 || d === 13 || d === 10) break;
                j++;
            }
            if (j - i === 1 && (s.charCodeAt(i) === 46 || s.charCodeAt(i) === 63)) {
                out.push('');
            } else {
                out.push(s.slice(i, j));
            }
            i = j;
        }
    }
    return out;
}

function tokenizeCIFLine_light(s) {
    return _tokenizeCIFRange(s, 0, s.length);
}

/* Every loop_ in the file, as [columns, rows].
 *
 * `keepPrefixes`, when given, names the only loops whose ROWS the caller will
 * read. Every other loop is still found, and still delimits correctly - only
 * its contents are not tokenised or kept.
 *
 * A PDB-issued mmCIF has around 40 loops and parseCIF reads five of them. The
 * rest are metadata nobody here asks for - and one of them, _atom_site, IS the
 * structure: on 4UG0 that is 218,776 rows of 21 columns, 4.6 million
 * substrings, each row copied again with slice(), all retained, and then
 * dropped, because parseCIF has its own atom reader a few lines later.
 *
 * Measured cold on 4UG0: walking every loop was 2,698 ms of a 5,342 ms parse.
 * Naming only the loops that are read takes it to a fraction of that.
 *
 * parseCIF is now the only caller, and it always names its loops. Omitting the
 * list still means "every loop", which is what the biounit reader that used to
 * call it that way needed.
 */
/* tokenizeCIFLine_light, but it only KEEPS the columns asked for.
 *
 * Same rules - single and double quotes (nucleic atom names arrive as "O5'"),
 * and an unquoted . or ? means absent. The difference is that an unwanted
 * column is walked past rather than sliced out, which is the whole point: the
 * atom table is the one loop where the unwanted columns outnumber the wanted
 * ones and there are hundreds of thousands of rows.
 *
 * Writes into `out` and returns HOW MANY columns the row had - the caller needs
 * that, not out.length, because ragged rows are legal and are relied on (see
 * minReqLen).
 */
const CC_SPACE = 32;
const CC_TAB = 9;
const CC_LF = 10;
const CC_CR = 13;
const CC_HASH = 35;        // #
const CC_UNDERSCORE = 95;  // _
const CC_QUOTE = 39;      // '
const CC_DQUOTE = 34;     // "
const CC_DOT = 46;        // .
const CC_QMARK = 63;      // ?
const CC_SEMI = 59;       // ; - in column zero, a text field

function readCIFCols(s, from, n, wantMask, out, dropAfter, dropTest) {
    const maxCol = wantMask.length;
    let i = from;
    let col = 0;
    while (i < n) {
        // ABORT AS SOON AS THE ROW IS KNOWN TO BE UNWANTED.
        //
        // The atom loop drops a standard residue's N, C and O, and decides that
        // from two columns - the atom name and the residue name - that sit near
        // the front of the row. Deciding it after the scan means reading all 21
        // columns of _atom_site to throw the row away; deciding it here means
        // reading six. That is 38.6% of the rows in a capsid.
        //
        // -1 says "dropped", which no honest column count can be.
        if (col === dropAfter && dropTest(out)) return -1;
        // Char codes rather than s[i]. NOT because single-character strings
        // are expensive - V8 caches them, and measured on sliced line strings
        // the two were within 2% of each other. It is because this now scans a
        // RANGE of the parent text, where charCodeAt is the natural read and
        // s[i] would be comparing against a one-character string for every
        // character of a 24 MB file.
        let c = s.charCodeAt(i);
        while (i < n && (c === CC_SPACE || c === CC_TAB || c === CC_CR || c === CC_LF)) {
            c = s.charCodeAt(++i);
        }
        if (i >= n) break;
        const want = col < maxCol && wantMask[col] === 1;
        if (c === CC_QUOTE || c === CC_DQUOTE) {
            let j = ++i;
            while (j < n && s.charCodeAt(j) !== c) j++;
            if (want) out[col] = s.slice(i, j);
            i = j < n ? j + 1 : n;
        } else {
            let j = i;
            for (;;) {
                if (j >= n) break;
                const d = s.charCodeAt(j);
                if (d === CC_SPACE || d === CC_TAB || d === CC_CR || d === CC_LF) break;
                j++;
            }
            if (want) {
                // an unquoted single . or ? is CIF for "no value"
                out[col] = (j - i === 1 && (s.charCodeAt(i) === CC_DOT || s.charCodeAt(i) === CC_QMARK))
                    ? '' : s.slice(i, j);
            }
            i = j;
        }
        col++;
    }
    return col;
}


function parseMinimalCIF_light(text, keepPrefixes, maxScanPos = text.length) {
    // SOUGHT, NOT WALKED.
    //
    // This is the pre-scan that finds the small metadata loops - struct_conn,
    // chem_comp, chem_comp_bond, the assembly operators. It used to read the
    // file from front to back, and on a capsid essentially all of that was
    // spent on the one loop it does not want: 2.4 million _atom_site rows,
    // each one tokenised just to learn how many tokens it had, so the walk
    // would still be in step when the loop ended.
    //
    // It does not need to be in step with a loop it is not reading. The tags
    // it wants can be found directly, and String.indexOf over the flat text is
    // a different order of thing from a per-line walk: 242 MB in 30-70 ms per
    // tag. So each wanted category is sought, the header block around the hit
    // is recovered by walking BACKWARDS over the tag lines above it, and only
    // the rows of loops actually being read are ever tokenised. The 2.4 M rows
    // are not visited at all.
    //
    // Consequence worth stating: the returned list now holds ONLY the loops
    // asked for. It used to carry a header-only entry for every other loop in
    // the file too, and nothing ever read them - `skipped` marked those and
    // had no consumer either.
    const n = text.length;
    const loops = [];
    if (!keepPrefixes || !keepPrefixes.length) return loops;
    const unread = (col) => !keepPrefixes.some((p) => col && col.startsWith(p));

    let i = 0;                       // cursor, always at the start of a line
    // A line's extent, and where the next one starts. The \r of a CRLF pair is
    // excluded so a range behaves exactly as split(/\r?\n/) did.
    let ls = 0, le = 0, next = 0;
    const takeLine = () => {
        ls = i;
        let e = text.indexOf('\n', i);
        if (e < 0) e = n;
        next = e + 1;
        if (e > ls && text.charCodeAt(e - 1) === CC_CR) e--;
        le = e;
    };
    // the first non-blank character of the current line, or -1
    const firstCh = () => {
        let p = ls;
        while (p < le) {
            const c = text.charCodeAt(p);
            if (c !== CC_SPACE && c !== CC_TAB) return p;
            p++;
        }
        return -1;
    };
    const startsWordAt = (p, word) => {
        if (p < 0 || p + word.length > le) return false;
        for (let k = 0; k < word.length; k++) {
            // BOTH SIDES FOLDED. Folding only the text breaks on '_': 95 | 32
            // is 127, so "loop_" never matched and every loop in the file was
            // missed. Folding both leaves non-letters equal to each other,
            // which is all this needs.
            if ((text.charCodeAt(p + k) | 32) !== (word.charCodeAt(k) | 32)) return false;
        }
        return true;
    };
    // start of the line above the one beginning at `p`, or -1 if there is none
    const lineAbove = (p) => {
        if (p <= 0) return -1;
        const nl = text.lastIndexOf('\n', p - 2);
        return nl < 0 ? 0 : nl + 1;
    };

    // Every line that opens a wanted category, in file order. A category is
    // written once, but seeking each prefix separately and merging keeps this
    // independent of how many times it appears.
    // The old walk asked whether a line's first NON-BLANK character began the
    // tag, so seeking "\n_struct_conn." instead would quietly stop matching an
    // indented header. Seeking the bare tag and then checking backwards that
    // only spaces and tabs separate it from the line start is the same
    // predicate, and it also throws out the tag appearing mid-line inside a
    // value.
    const hits = [];
    const atLineStart = (p) => {
        let k = p - 1;
        while (k >= 0) {
            const c = text.charCodeAt(k);
            if (c === CC_LF) return k + 1;
            if (c !== CC_SPACE && c !== CC_TAB) return -1;
            k--;
        }
        return 0;
    };
    const scanLimit = maxScanPos < n ? maxScanPos : n;
    const searchText = scanLimit < n ? text.slice(0, scanLimit) : text;
    for (const pfx of keepPrefixes) {
        let q = searchText.indexOf(pfx);
        while (q >= 0) {
            const s = atLineStart(q);
            if (s >= 0) hits.push(s);
            q = searchText.indexOf(pfx, q + 1);
        }
    }
    hits.sort((a, b) => a - b);

    const done = new Set();
    for (const hit of hits) {
        // Back up over the tag lines above the hit to the head of the block -
        // the wanted tag is rarely the first column of its own loop.
        let bs = hit;
        for (;;) {
            const above = lineAbove(bs);
            if (above < 0) break;
            i = above; takeLine();
            const f = firstCh();
            if (f < 0 || text.charCodeAt(f) !== CC_UNDERSCORE) break;
            bs = above;
        }
        if (done.has(bs)) continue;
        done.add(bs);

        // A block not introduced by `loop_` is a set of key-value items, which
        // this function never returned and no caller has ever asked for.
        const lp = lineAbove(bs);
        if (lp < 0) continue;
        i = lp; takeLine();
        const lf = firstCh();
        if (lf < 0 || !startsWordAt(lf, 'loop_')) continue;

        i = bs;
        const cols = [];
        while (i < n) {
            takeLine();
            const h = firstCh();
            if (h < 0 || text.charCodeAt(h) !== CC_UNDERSCORE) break;
            cols.push(text.slice(h, le).trim());
            i = next;
        }
        // the old rule, kept: a loop is read on the strength of its FIRST column
        if (unread(cols[0])) continue;

        // 🔴 A LINE STARTING WITH `;` IN COLUMN ZERO OPENS A TEXT FIELD, and
        // the field is ONE value running to the next line that starts with
        // `;`. Tokenised as words instead, the opening `;` stuck to the first
        // word and the closing `;` became a value of the next row. A long
        // _pdbx_struct_assembly_gen.asym_id_list is written exactly this way,
        // so the assembly's first chain came out as ";A" and matched nothing:
        // 4YBB's biological assembly lost chain A, the 16S rRNA - reported as
        // some of the ribosome's RNA missing.
        // Reads the current line (ls/le), leaves `i` at the line after it.
        const lineVals = () => {
            if (le > ls && text.charCodeAt(ls) === CC_SEMI) {
                const parts = [text.slice(ls + 1, le)];
                i = next;
                while (i < n) {
                    takeLine();
                    i = next;
                    if (le > ls && text.charCodeAt(ls) === CC_SEMI) break;
                    parts.push(text.slice(ls, le));
                }
                return [parts.join('\n').trim()];
            }
            i = next;
            return _tokenizeCIFRange(text, ls, le);
        };
        const rows = [];
        // i is already at the first row: takeLine above left ls/le on it
        for (;;) {
            if (i >= n) break;
            takeLine();
            const r = firstCh();
            if (r < 0) break;
            const c0 = text.charCodeAt(r);
            const lc0 = c0 | 32;
            if (c0 === CC_HASH || c0 === CC_UNDERSCORE
                    || (lc0 === 108 && startsWordAt(r, 'loop_'))
                    || (lc0 === 100 && startsWordAt(r, 'data_'))) break;

            let vals = lineVals();
            // a row shorter than its header continues onto the next line
            while (vals.length < cols.length && i < n) {
                takeLine();
                vals = vals.concat(lineVals());
            }

            if (vals.length === cols.length) {
                rows.push(vals);
            } else if (vals.length > cols.length) {
                rows.push(vals.slice(0, cols.length));
            }
        }
        loops.push([cols, rows]);
    }
    return loops;
}

function _py2dmolInitBiounitOps(parseMinimalCifFn) {
function expandOperExpr_light(expr) {
    if (!expr) return [];
    expr = expr.replace(/\s+/g, '');

    function splitTop(s, sep) {
        const out = [];
        let depth = 0;
        let last = 0;
        for (let i = 0; i < s.length; i++) {
            const c = s[i];
            if (c === '(') depth++;
            else if (c === ')') depth--;
            else if (depth === 0 && c === sep) {
                out.push(s.slice(last, i));
                last = i + 1;
            }
        }
        out.push(s.slice(last));
        return out.filter(Boolean);
    }

    // ADJACENT SETS, WRITTEN WITH NO SEPARATOR AT ALL.
    //
    // "(1-60)(61-88)" is a product of two operator sets - 1,680 operators -
    // and it is how large icosahedral assemblies are written; "(X0)(1-60)" is
    // the other common shape. Splitting a part on the letter x, as this did,
    // finds no separator in either, so the whole expression came back as one
    // operator id of "1-60)(61-88", which matches nothing in oper_list. The
    // assembly then silently collapses to the asymmetric unit: 1M4X loaded
    // 1,239 positions of its 2.08 million and said nothing.
    //
    // So groups are taken by bracket structure. A lone x or * between two of
    // them is still accepted, since some writers use one.
    const splitProduct = (p) => {
        const groups = [];
        let k = 0;
        while (k < p.length) {
            if (p[k] === '(') {
                const s = k;
                let depth = 0;
                for (; k < p.length; k++) {
                    if (p[k] === '(') depth++;
                    else if (p[k] === ')') { depth--; if (depth === 0) { k++; break; } }
                }
                groups.push(p.slice(s, k));
            } else {
                const s = k;
                while (k < p.length && p[k] !== '(') k++;
                let term = p.slice(s, k);
                if (term === 'x' || term === '*') continue;
                // a separator hanging off the end of a bare term, as in 1x(2-3)
                if ((term.endsWith('x') || term.endsWith('*')) && k < p.length) {
                    term = term.slice(0, -1);
                }
                if (term) groups.push(term);
            }
        }
        return groups;
    };

    const parts = splitTop(expr, ',');
    const seqs = [];

    for (const p of parts) {
        const groups = splitProduct(p);
        let expanded = groups.map(term => {
            if (term.startsWith('(') && term.endsWith(')')) {
                term = term.slice(1, -1);
            }
            const m = term.match(/^(\d+)-(\d+)$/);
            if (/^\d+$/.test(term)) return [term];
            if (m) {
                const a = +m[1], b = +m[2];
                const out = [];
                const step = a <= b ? 1 : -1;
                for (let k = a; step > 0 ? k <= b : k >= b; k += step) {
                    out.push(String(k));
                }
                return out;
            }
            return term.split(',').filter(Boolean);
        });

        let acc = expanded[0].map(x => [x]);
        for (let i = 1; i < expanded.length; i++) {
            const next = [];
            for (const a of acc) {
                for (const x of expanded[i]) {
                    next.push(a.concat([x]));
                }
            }
            acc = next;
        }
        for (const seq of acc) seqs.push(seq);
    }
    return seqs;
}

/**
 * Parse first biological assembly from PDB/CIF text
 * @param {string} text - Structure file content
 * @returns {object} - {atoms, meta}
 */
// ============================================================================
// UNIFIED BIOUNIT OPERATION EXTRACTION
// ============================================================================

/**
 * Extract biounit operations from PDB REMARK 350
 * @param {string} text - PDB file text
 * @returns {Array<object>|null} - Array of {id, R, t, chains} operations or null
 */
function extractPDBBiounitOperations(text) {
    // Fast-negative: no REMARK 350? no biounit.
    if (!/REMARK 350/.test(text)) return null;
    const lines = text.split(/\r?\n/);

    let inTargetBio = false;
    const targetBioId = 1;
    const chains = new Set();
    const opRows = {};

    for (const L of lines) {
        if (!L.startsWith('REMARK 350')) continue;

        if (/REMARK 350\s+BIOMOLECULE:\s*(\d+)/.test(L)) {
            const id = parseInt(L.match(/REMARK 350\s+BIOMOLECULE:\s*(\d+)/)[1], 10);
            inTargetBio = (id === targetBioId);
            continue;
        }

        if (!inTargetBio) continue;

        if (/:/.test(L) && /(APPLY THE FOLLOWING TO|AND|ALSO)\s+CHAIN[S]?:/i.test(L)) {
            const after = L.split(':')[1] || '';
            after.split(/[, ]+/)
                .map(s => s.replace(/[^A-Za-z0-9]/g, '').trim())
                .filter(Boolean)
                .forEach(c => chains.add(c));
            continue;
        }

        if (/REMARK 350\s+BIOMT[123]/.test(L)) {
            const rowChar = L.substring(18, 19);
            const rowNum = parseInt(rowChar, 10);
            const opIdx = parseInt(L.substring(19, 24), 10);
            if (!(rowNum >= 1 && rowNum <= 3) || isNaN(opIdx)) continue;

            const a1 = parseFloat(L.substring(23, 33));
            const a2 = parseFloat(L.substring(33, 43));
            const a3 = parseFloat(L.substring(43, 53));
            const t = parseFloat(L.substring(53, 68));
            if ([a1, a2, a3, t].some(v => Number.isNaN(v))) continue;

            const row = [a1, a2, a3, t];
            opRows[opIdx] = opRows[opIdx] || [null, null, null];
            opRows[opIdx][rowNum - 1] = row;
        }
    }

    const ops = [];
    Object.keys(opRows).forEach(k => {
        const r = opRows[k];
        if (r[0] && r[1] && r[2]) {
            const R = [
                r[0][0], r[0][1], r[0][2],
                r[1][0], r[1][1], r[1][2],
                r[2][0], r[2][1], r[2][2]
            ];
            const t = [r[0][3], r[1][3], r[2][3]];
            ops.push({ id: String(k), R, t, chains: [...chains] });
        }
    });

    return ops.length > 0 ? ops : null;
}

/**
 * Multiply two rotation matrices: Rb * Ra
 * @param {Array<number>} Rb - 9-element rotation matrix
 * @param {Array<number>} Ra - 9-element rotation matrix
 * @returns {Array<number>} - 9-element rotation matrix
 */
function multiplyRotationMatrices(Rb, Ra) {
    return [
        Rb[0] * Ra[0] + Rb[1] * Ra[3] + Rb[2] * Ra[6],
        Rb[0] * Ra[1] + Rb[1] * Ra[4] + Rb[2] * Ra[7],
        Rb[0] * Ra[2] + Rb[1] * Ra[5] + Rb[2] * Ra[8],
        Rb[3] * Ra[0] + Rb[4] * Ra[3] + Rb[5] * Ra[6],
        Rb[3] * Ra[1] + Rb[4] * Ra[4] + Rb[5] * Ra[7],
        Rb[3] * Ra[2] + Rb[4] * Ra[5] + Rb[5] * Ra[8],
        Rb[6] * Ra[0] + Rb[7] * Ra[3] + Rb[8] * Ra[6],
        Rb[6] * Ra[1] + Rb[7] * Ra[4] + Rb[8] * Ra[7],
        Rb[6] * Ra[2] + Rb[7] * Ra[5] + Rb[8] * Ra[8],
    ];
}

/**
 * Multiply rotation matrix by translation vector: R * t
 * @param {Array<number>} R - 9-element rotation matrix
 * @param {Array<number>} t - 3-element translation vector
 * @returns {Array<number>} - 3-element translation vector
 */
function multiplyRotationByTranslation(R, t) {
    return [
        R[0] * t[0] + R[1] * t[1] + R[2] * t[2],
        R[3] * t[0] + R[4] * t[1] + R[5] * t[2],
        R[6] * t[0] + R[7] * t[1] + R[8] * t[2],
    ];
}

/**
 * Compose a sequence of biounit operations
 * @param {Array<string>} seq - Sequence of operator IDs
 * @param {Map} opMap - Map of operator ID to {R, t}
 * @returns {object} - Composed {R, t}
 */
function composeBiounitOperations(seq, opMap) {
    // Apply rightmost operator first: (2)(3) means op 3 first, then op 2.
    let R = [1, 0, 0, 0, 1, 0, 0, 0, 1];
    let t = [0, 0, 0];
    for (let s = seq.length - 1; s >= 0; s--) {
        const op = opMap.get(seq[s]);
        if (!op) return null;
        const Rb = op.R, tb = op.t;
        // new = Rb * (R*x + t) + tb = (Rb*R) x + (Rb*t + tb)
        const R_new = multiplyRotationMatrices(Rb, R);
        const Rt = multiplyRotationByTranslation(Rb, t);
        const t_new = [Rt[0] + tb[0], Rt[1] + tb[1], Rt[2] + tb[2]];
        R = R_new;
        t = t_new;
    }
    return { R, t };
}

/**
 * Extract biounit operations from CIF file
 * @param {string} text - CIF file text
 * @returns {Array<object>|null} - Array of {id, R, t, chains} operations or null
 */
function extractCIFBiounitOperations(text, cachedLoops = null) {
    const has = text
        ? (re) => re.test(text)
        : (re) => !!cachedLoops && cachedLoops.some(([cols]) => cols.some((c) => re.test(c)));
    if (!has(/_pdbx_struct_assembly_gen\./) || !has(/_pdbx_struct_oper_list\./)) {
        return null;
    }

    let loops;
    if (cachedLoops) {
        loops = cachedLoops;
    } else {
        loops = parseMinimalCifFn
            ? parseMinimalCifFn(text, ['_pdbx_struct_assembly_gen.', '_pdbx_struct_oper_list.'])
            : [];
    }

    const getLoop = (name) => loops.find(([cols]) => cols.includes(name));

    const asmL = getLoop('_pdbx_struct_assembly_gen.assembly_id');
    const operL = getLoop('_pdbx_struct_oper_list.id');

    let asmRows = asmL ? asmL[1] : null;
    let asmCols = asmL ? asmL[0] : null;
    if (!asmL) {
        const item = (tag) => {
            const m = new RegExp('^\\s*' + tag.replace(/[.[\]]/g, '\\$&')
                + '\\s+(\'[^\']*\'|"[^"]*"|\\S+)', 'm').exec(text);
            return m ? m[1].replace(/^['"]|['"]$/g, '') : null;
        };
        const oper = item('_pdbx_struct_assembly_gen.oper_expression');
        if (!oper) return null;
        asmCols = ['_pdbx_struct_assembly_gen.assembly_id',
            '_pdbx_struct_assembly_gen.oper_expression',
            '_pdbx_struct_assembly_gen.asym_id_list'];
        asmRows = [[item('_pdbx_struct_assembly_gen.assembly_id') || '1', oper,
            item('_pdbx_struct_assembly_gen.asym_id_list') || '']];
    }

    const opMap = new Map();
    if (operL) {
        const opCols = operL[0];
        const opRows = operL[1];
        const o = (n) => opCols.indexOf(n);
        for (const r of opRows) {
            const id = (r[o('_pdbx_struct_oper_list.id')] || '').toString();
            const R = [
                parseFloat(r[o('_pdbx_struct_oper_list.matrix[1][1]')]),
                parseFloat(r[o('_pdbx_struct_oper_list.matrix[1][2]')]),
                parseFloat(r[o('_pdbx_struct_oper_list.matrix[1][3]')]),
                parseFloat(r[o('_pdbx_struct_oper_list.matrix[2][1]')]),
                parseFloat(r[o('_pdbx_struct_oper_list.matrix[2][2]')]),
                parseFloat(r[o('_pdbx_struct_oper_list.matrix[2][3]')]),
                parseFloat(r[o('_pdbx_struct_oper_list.matrix[3][1]')]),
                parseFloat(r[o('_pdbx_struct_oper_list.matrix[3][2]')]),
                parseFloat(r[o('_pdbx_struct_oper_list.matrix[3][3]')])
            ];
            const t = [
                parseFloat(r[o('_pdbx_struct_oper_list.vector[1]')]),
                parseFloat(r[o('_pdbx_struct_oper_list.vector[2]')]),
                parseFloat(r[o('_pdbx_struct_oper_list.vector[3]')])
            ];
            if (Number.isFinite(R[0])) opMap.set(id, { R, t });
        }
    }
    if ((!operL || operL[1].length === 0) && opMap.size === 0) {
        opMap.set('1', { R: [1, 0, 0, 0, 1, 0, 0, 0, 1], t: [0, 0, 0] });
    }

    const a = (n) => asmCols.indexOf(n);
    let candidates = asmRows.filter(r => (r[a('_pdbx_struct_assembly_gen.assembly_id')] || '') === '1');
    if (candidates.length === 0 && asmRows.length > 0) candidates = [asmRows[0]];
    if (candidates.length === 0) return null;

    const operations = [];

    for (const r of candidates) {
        const asymList = (r[a('_pdbx_struct_assembly_gen.asym_id_list')] ||
            r[a('_pdbx_struct_assembly_gen.oper_asym_id_list')] || '').toString();
        const asymIds = asymList.split(',').map(s => String(s).trim()).filter(Boolean);

        const operExpr = (r[a('_pdbx_struct_assembly_gen.oper_expression')] || '').toString();
        const seqs = operExpr ? expandOperExpr_light(operExpr) : [['1']];

        // Deduplicate identical matrices within one generator row only (L8).
        const seenRT = new Set();
        for (const seq of seqs) {
            const composed = composeBiounitOperations(seq, opMap);
            if (!composed) continue;
            const { R, t } = composed;
            const key = R.map(v => Number.isFinite(v) ? v.toFixed(6) : 'nan').join(',') + '|' +
                t.map(v => Number.isFinite(v) ? v.toFixed(6) : 'nan').join(',');
            if (!seenRT.has(key)) {
                seenRT.add(key);
                operations.push({ id: seq.join('*') || '1', R, t, chains: asymIds });
            }
        }
    }

    return operations.length > 0 ? operations : null;
}

/**
 * Convenience wrapper to extract biounit operations from PDB or CIF
 * @param {string} text - File text
 * @param {boolean} isCIF - Whether file is CIF format
 * @returns {Array<object>|null} - Array of operations or null
 */
function extractBiounitOperations(text, isCIF, cachedLoops = null) {
    if (isCIF) {
        return extractCIFBiounitOperations(text, cachedLoops);
    } else {
        return extractPDBBiounitOperations(text);
    }
}

/**
 * The suffixes of an assembly's copies, in order of first appearance: `|2`
 * for chain `A|2`, as applyBiounitOperationsToAtoms names them. Operator 1's
 * copy keeps the plain names and is not listed.
 * @param {Array<string>} chains - per-position chain names
 * @returns {Array<string>}
 */
function assemblyCopySuffixes(chains) {
    const seen = new Set();
    const out = [];
    let last = null;
    for (const c of chains) {
        if (c === last) continue;
        last = c;
        const k = typeof c === 'string' ? c.indexOf('|') : -1;
        if (k < 0) continue;
        const sfx = c.slice(k);
        if (!seen.has(sfx)) { seen.add(sfx); out.push(sfx); }
    }
    return out;
}

/**
 * Apply biounit operations to an array of atoms
 * @param {Array<object>} atoms - Array of atom objects
 * @param {Array<object>} operations - Array of {id, R, t, chains} operations
 * @returns {Array<object>} - Transformed atoms
 */
function applyBiounitOperationsToAtoms(atoms, operations) {
    if (!operations || operations.length === 0) return atoms;
    const __buT0 = (typeof performance !== 'undefined') ? performance.now() : 0;
    try {

    if (operations.length === 1) {
        const op0 = operations[0];
        const R0 = op0.R, t0v = op0.t;
        if (op0.id === '1'
            && R0[0] === 1 && R0[1] === 0 && R0[2] === 0
            && R0[3] === 0 && R0[4] === 1 && R0[5] === 0
            && R0[6] === 0 && R0[7] === 0 && R0[8] === 1
            && t0v[0] === 0 && t0v[1] === 0 && t0v[2] === 0) {
            if (op0.chains && op0.chains.length > 0) {
                const want = new Set(op0.chains);
                const taken = atoms.filter((a) => want.has(a.chain));
                return taken.length > 0 ? taken : atoms;
            }
            return atoms;
        }
    }

    const out = [];
    for (const op of operations) {
        const R = op.R, t = op.t;
        const r0 = R[0], r1 = R[1], r2 = R[2];
        const r3 = R[3], r4 = R[4], r5 = R[5];
        const r6 = R[6], r7 = R[7], r8 = R[8];
        const t0 = t[0], t1 = t[1], t2 = t[2];
        const opSet = (op.chains && op.chains.length > 0) ? new Set(op.chains) : null;
        const plain = op.id === '1';
        const named = new Map();
        let lastChain = null;
        let lastTake = true;
        for (let ai = 0; ai < atoms.length; ai++) {
            const atom = atoms[ai];
            const c0 = atom.chain;
            if (opSet !== null) {
                if (c0 !== lastChain) {
                    lastChain = c0;
                    lastTake = opSet.has(c0);
                }
                if (!lastTake) continue;
            }
            let chain = named.get(c0);
            if (chain === undefined) {
                const base = String(c0 || '');
                chain = plain ? base : (base + '|' + op.id);
                named.set(c0, chain);
            }
            const x = atom.x, y = atom.y, z = atom.z;
            const copy = {
                record: atom.record,
                atomName: atom.atomName,
                resName: atom.resName,
                chain,
                resSeq: atom.resSeq,
                x: r0 * x + r1 * y + r2 * z + t0,
                y: r3 * x + r4 * y + r5 * z + t1,
                z: r6 * x + r7 * y + r8 * z + t2,
                b: atom.b,
                element: atom.element,
                res_name: atom.res_name,
                res_seq: atom.res_seq,
            };
            if (atom.altLoc) copy.altLoc = atom.altLoc;
            if (atom.serial !== undefined) copy.serial = atom.serial;
            out.push(copy);
        }
    }

    return out.length > 0 ? out : atoms;
    } finally {
        if (typeof window !== 'undefined' && typeof performance !== 'undefined') {
            window.__biounitMs = (window.__biounitMs || 0) + (performance.now() - __buT0);
        }
    }
}

return {
    expandOperExpr_light,
    extractPDBBiounitOperations,
    multiplyRotationMatrices,
    multiplyRotationByTranslation,
    composeBiounitOperations,
    extractCIFBiounitOperations,
    extractBiounitOperations,
    assemblyCopySuffixes,
    applyBiounitOperationsToAtoms,
};
}

const _py2dmolBiounitApi = _py2dmolInitBiounitOps(
    typeof parseMinimalCIF_light === 'function' ? parseMinimalCIF_light : null
);
const _py2dmolStructureStagesApi = _py2dmolInitStructureStages(
    typeof _py2dmolSidechainsApi !== 'undefined'
        ? _py2dmolSidechainsApi
        : {
            buildSidechainTable: typeof buildSidechainTable === 'function' ? buildSidechainTable : null,
            primed: typeof primed === 'function' ? primed : ((nm) => nm),
        },
    _py2dmolBiounitApi
);

const {
    STANDARD_AMINO_ACIDS,
    STANDARD_NUCLEIC_ACIDS,
    RIBOSE_2OH_ATOMS,
    DEOXY_2H_ATOMS,
    _MODIFIED_RESIDUE_MAP,
} = _py2dmolStructureStagesApi;

function inFileChainOrder(residues) { return _py2dmolStructureStagesApi.inFileChainOrder(residues); }
function residuesByChainSeq(allResidues) { return _py2dmolStructureStagesApi.residuesByChainSeq(allResidues); }
function isResidueConnected(residue, allResidues, type) { return _py2dmolStructureStagesApi.isResidueConnected(residue, allResidues, type); }
function isRealAminoAcid(...args) { return _py2dmolStructureStagesApi.isRealAminoAcid(...args); }
function nucleicSugarVote(resName, residue) { return _py2dmolStructureStagesApi.nucleicSugarVote(resName, residue); }
function standardNucleicType(resName, residue) { return _py2dmolStructureStagesApi.standardNucleicType(resName, residue); }
function resolveChainNucleicTypes(allResidues) { return _py2dmolStructureStagesApi.resolveChainNucleicTypes(allResidues); }
function isRealNucleicAcid(...args) { return _py2dmolStructureStagesApi.isRealNucleicAcid(...args); }
function getModifiedResidueType(resName) { return _py2dmolStructureStagesApi.getModifiedResidueType(resName); }
function getStandardResidueName(resName) { return _py2dmolStructureStagesApi.getStandardResidueName(resName); }
function normalizePlddt(value) { return _py2dmolStructureStagesApi.normalizePlddt(value); }
function elementOfAtom(atom) { return _py2dmolStructureStagesApi.elementOfAtom(atom); }
function _residueHasBackbone(residue) { return _py2dmolStructureStagesApi._residueHasBackbone(residue); }
function _cvStep1Group(atoms) { return _py2dmolStructureStagesApi._cvStep1Group(atoms); }
function _cvStep2Init(...args) { return _py2dmolStructureStagesApi._cvStep2Init(...args); }
function _cvStep3EmitRange(...args) { return _py2dmolStructureStagesApi._cvStep3EmitRange(...args); }
function _cvStep4ResolveBonds(...args) { return _py2dmolStructureStagesApi._cvStep4ResolveBonds(...args); }
function _cvStep5AttachSidechains(...args) { return _py2dmolStructureStagesApi._cvStep5AttachSidechains(...args); }
function convertModelResiduesToFrame(allResidues, cfg) { return _py2dmolStructureStagesApi.convertModelResiduesToFrame(allResidues, cfg); }
function convertParsedToFrameData(...args) { return _py2dmolStructureStagesApi.convertParsedToFrameData(...args); }
function convertParsedToFrameDataSteps(...args) { return _py2dmolStructureStagesApi.convertParsedToFrameDataSteps(...args); }

function expandOperExpr_light(expr) { return _py2dmolBiounitApi.expandOperExpr_light(expr); }
function extractPDBBiounitOperations(text) { return _py2dmolBiounitApi.extractPDBBiounitOperations(text); }
function multiplyRotationMatrices(Rb, Ra) { return _py2dmolBiounitApi.multiplyRotationMatrices(Rb, Ra); }
function multiplyRotationByTranslation(R, t) { return _py2dmolBiounitApi.multiplyRotationByTranslation(R, t); }
function composeBiounitOperations(seq, opMap) { return _py2dmolBiounitApi.composeBiounitOperations(seq, opMap); }
function extractCIFBiounitOperations(text, cachedLoops) { return _py2dmolBiounitApi.extractCIFBiounitOperations(text, cachedLoops); }
function extractBiounitOperations(text, isCIF, cachedLoops) { return _py2dmolBiounitApi.extractBiounitOperations(text, isCIF, cachedLoops); }
function assemblyCopySuffixes(chains) { return _py2dmolBiounitApi.assemblyCopySuffixes(chains); }
function applyBiounitOperationsToAtoms(atoms, operations) { return _py2dmolBiounitApi.applyBiounitOperationsToAtoms(atoms, operations); }
// ============================================================================
// RESIDUE MAPPING UTILITIES
// ============================================================================

/**
 * Residue name to single-letter amino acid code mapping
 */
const RESIDUE_TO_AA = {
    ALA: 'A', ARG: 'R', ASN: 'N', ASP: 'D', CYS: 'C', GLU: 'E', GLN: 'Q', GLY: 'G',
    HIS: 'H', ILE: 'I', LEU: 'L', LYS: 'K', MET: 'M', PHE: 'F', PRO: 'P', SER: 'S',
    THR: 'T', TRP: 'W', TYR: 'Y', VAL: 'V', SEC: 'U', PYL: 'O',
    // common modified residues → canonical letters
    MSE: 'M', HSD: 'H', HSE: 'H', HID: 'H', HIE: 'H', HIP: 'H',
    // D-amino acids → the letter of their L counterpart, as PyMOL and gemmi do
    DAL: 'A', DAR: 'R', DSG: 'N', DAS: 'D', DCY: 'C', DGN: 'Q', DGL: 'E',
    DHI: 'H', DIL: 'I', DLE: 'L', DLY: 'K', MED: 'M', DPN: 'F', DPR: 'P',
    DSN: 'S', DTH: 'T', DTR: 'W', DTY: 'Y', DVA: 'V'
};

// CRYSTALLISATION ADDITIVES: what a structure carries because of how it was
// GROWN rather than because of what it does.
//
// Buffers, cryoprotectants, precipitants and the salts that come with them.
// They are real atoms in the file and they are not what anyone opened the
// structure to look at: a hen lysozyme comes with a dozen sulfates, and drawn
// beside the one inhibitor that matters they are noise with the same weight.
//
// A LIST OF CODES, WHICH IS A JUDGEMENT AND NOT A FACT. Everything here is
// something these files are grown in, but a few of them are occasionally the
// point - a sulfate IS the ligand in a sulfate transporter. So this is a
// default and not a rule: the Filter Additives switch turns it off and every
// atom comes back. What is DELIBERATELY ABSENT matters as much as what is
// here, and the borderline cases are left visible on purpose:
//
//   PO4  phosphate is a buffer AND half of biochemistry (4HHB carries one)
//   BCT  bicarbonate is a standard additive AND a photosystem II cofactor
//   SPM  spermine is a DNA crystallisation additive AND biologically real
//   C8E  a detergent, which in a porin sits where the membrane lipid would
//   metals - a zinc or a magnesium is structural far more often than not,
//         and they are drawn at their own size and colour precisely so they
//         can be read. Only the alkali/halide counter-ions below go.
//
// Hiding a real cofactor is a worse failure than showing a sulfate, so where
// it is a toss-up the atom stays.
const CRYSTAL_ADDITIVES = new Set([
    // precipitants and cryoprotectants
    'SO4', 'GOL', 'EDO', 'PEG', 'PG4', 'PGE', 'P6G', '1PE', '2PE', 'PE4',
    'MPD', 'MRD', 'BU3', 'IPA', 'DIO', 'DOD', 'TRT', 'P33', 'XPE',
    // buffers
    'TRS', 'MES', 'EPE', 'BTB', 'CIT', 'FLC', 'TLA', 'MLA', 'MLI', 'SIN',
    'CAC', 'BIS', 'PIN', 'HEZ', 'IMD', 'TAR', 'MOH',
    // small anions and organics from the drop
    'ACT', 'ACY', 'FMT', 'OXL', 'NO3', 'AZI', 'CN', 'SCN', 'THJ',
    'DMS', 'DMF', 'ACN', 'EOH', 'MEO', 'URE', 'GAI',
    // reducing agents and thiols
    'BME', 'DTT', 'DTU', 'TCE', 'MTN',
    // counter-ions: the alkali metals and halides that come with the buffer.
    // The transition metals are NOT here - see the note above.
    'NA', 'K', 'CS', 'RB', 'LI', 'CL', 'BR', 'IOD', 'F',
]);

// ...AND A METAL IS FILTERED BY HOW MANY OF IT THERE ARE, not by what it is.
//
// The list above keeps every transition metal, because one zinc in a zinc
// finger or one magnesium in an active site is the thing you came to see. A
// RIBOSOME IS NOT THAT: 4UG0 carries 239 magnesiums against 6 zincs, and they
// are structural in the sense that mortar is structural - real, load-bearing,
// and not what anyone is looking at. Two hundred of them are scenery.
//
// So the same code is kept or dropped depending on the structure, which is the
// honest answer: 9FOG's 4 magnesiums and 1AOI's 6 manganeses are sites and
// stay, 4UG0's 239 go. Counted per RESIDUE and only for single-atom ones - a
// photosystem's 60 chlorophylls are many and are the subject, and they have 65
// atoms each.
const CROWD_ION_COUNT = 20;

// Expose globally
if (typeof window !== 'undefined') {
    window.RESIDUE_TO_AA = RESIDUE_TO_AA;
    window.CRYSTAL_ADDITIVES = CRYSTAL_ADDITIVES;
    window.CROWD_ION_COUNT = CROWD_ION_COUNT;
}
