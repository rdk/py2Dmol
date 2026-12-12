// Self-contained Blob-URL Web Worker Pool for off-main-thread CIF/PDB parsing,
// biounit resolution, sidechain table assembly, and Transferable ArrayBuffer handoff.
// Compatible with raw concatenation, minified embed/web/full bundles, and strict CSP fallback.

function _py2dmolWorkerMain() {
    'use strict';

    const POW10 = [1, 10, 100, 1000, 10000, 100000, 1000000, 10000000, 100000000, 1000000000];
    const ASCII1 = Array.from({ length: 128 }, (_, i) => String.fromCharCode(i));
    const INTERN2 = new Map();
    const INTERN3 = new Map();
    const PRE_S = new Int32Array(32);
    const PRE_E = new Int32Array(32);

    const STD_AA = new Set([
        'ALA', 'ARG', 'ASN', 'ASP', 'CYS', 'GLU', 'GLN', 'GLY', 'HIS', 'ILE',
        'LEU', 'LYS', 'MET', 'PHE', 'PRO', 'SER', 'THR', 'TRP', 'TYR', 'VAL',
    ]);
    const STD_AA_3CODE = new Set(Array.from(STD_AA).map((s) =>
        (s.charCodeAt(0) << 16) | (s.charCodeAt(1) << 8) | s.charCodeAt(2)
    ));
    const CODE_PRO = (80 << 16) | (82 << 8) | 79;
    const CODE_HOH = (72 << 16) | (79 << 8) | 72;

    const RNA_SET = new Set(['A', 'U', 'G', 'C', 'I', 'RA', 'RU', 'RG', 'RC', 'ADE', 'URA', 'GUA', 'CYT', 'INO', 'PSU', 'N']);
    const DNA_SET = new Set(['DA', 'DT', 'DG', 'DC', 'DI', 'DU', 'T', 'DN']);
    const NUC_SET = new Set([...RNA_SET, ...DNA_SET]);
    const RIBOSE_2OH = new Set(["O2'", 'O2*', "HO2'", 'HO2*', "2HO'", '2HO*']);
    const DEOXY_2H = new Set(["H2''", "H2'*", 'H2**', "2H2'", '2H2*']);
    const BACKBONE_P = new Set(['N', 'CA', 'C', 'O', 'OXT']);
    const BACKBONE_N = new Set([
        'P', 'OP1', 'OP2', 'OP3', 'O1P', 'O2P', 'O3P',
        "O5'", "C5'", "C4'", "C3'", "O3'", "C2'", "O2'",
        'O5*', 'C5*', 'C4*', 'C3*', 'O3*', 'C2*', 'O2*',
    ]);
    const KEEP_BB = { PRO: 'N', HYP: 'N' };
    const METALS = new Set([
        'FE', 'ZN', 'MG', 'CA', 'MN', 'CU', 'NI', 'CO', 'MO', 'W', 'V',
        'NA', 'K', 'LI', 'CS', 'RB', 'SR', 'BA', 'CD', 'HG', 'PT', 'AU',
        'AG', 'PB', 'SN', 'CR', 'TI', 'RU', 'RH', 'PD', 'OS', 'IR',
    ]);
    const WATER_RES = new Set(['HOH', 'WAT', 'H2O', 'DOD', 'OH', 'TIP', 'TIP3', 'TIP4', 'SPC', 'SOL']);
    const MOD_MAP = {
        MSE: 'P:MET', PTR: 'P:TYR', SEP: 'P:SER', TPO: 'P:THR', FME: 'P:MET',
        HYP: 'P:PRO', PCA: 'P:GLU', ALY: 'P:LYS',
        DAL: 'P:ALA', DAR: 'P:ARG', DSG: 'P:ASN', DAS: 'P:ASP', DCY: 'P:CYS',
        DGN: 'P:GLN', DGL: 'P:GLU', DHI: 'P:HIS', DIL: 'P:ILE', DLE: 'P:LEU',
        DLY: 'P:LYS', MED: 'P:MET', DPN: 'P:PHE', DPR: 'P:PRO', DSN: 'P:SER',
        DTH: 'P:THR', DTR: 'P:TRP', DTY: 'P:TYR', DVA: 'P:VAL',
        '5MDA': 'D:DA', '5MDC': 'D:DC', '5MDG': 'D:DG',
        M6A: 'R:A', M5C: 'R:C', M7G: 'R:G', PSU: 'R:U',
    };
    const BOND_PAIRS = {
        'C-C': 1.8, 'C-N': 1.7, 'C-O': 1.65, 'C-S': 2.1, 'C-P': 2.1,
        'N-N': 1.7, 'N-O': 1.6, 'N-S': 2.0, 'O-O': 1.7, 'O-S': 2.0,
        'O-P': 1.9, 'S-S': 2.4, 'P-P': 2.5, 'C-F': 1.6, 'C-CL': 2.0,
        'C-BR': 2.2, 'C-I': 2.4, 'C-SE': 2.2, 'SE-SE': 2.6, 'O-SE': 2.1,
    };

    // Compact sidechain connectivity specs matching src/io/sidechains.js identically.
    const PROT_SC = {
        ALA: [['CA', 'CB']],
        ARG: [['CA', 'CB'], ['CB', 'CG'], ['CG', 'CD'], ['CD', 'NE'], ['NE', 'CZ'], ['CZ', 'NH1'], ['CZ', 'NH2']],
        ASN: [['CA', 'CB'], ['CB', 'CG'], ['CG', 'OD1'], ['CG', 'ND2']],
        ASP: [['CA', 'CB'], ['CB', 'CG'], ['CG', 'OD1'], ['CG', 'OD2']],
        CYS: [['CA', 'CB'], ['CB', 'SG']],
        GLN: [['CA', 'CB'], ['CB', 'CG'], ['CG', 'CD'], ['CD', 'OE1'], ['CD', 'NE2']],
        GLU: [['CA', 'CB'], ['CB', 'CG'], ['CG', 'CD'], ['CD', 'OE1'], ['CD', 'OE2']],
        GLY: [],
        HIS: [['CA', 'CB'], ['CB', 'CG'], ['CG', 'ND1'], ['CG', 'CD2'], ['ND1', 'CE1'], ['CD2', 'NE2'], ['CE1', 'NE2']],
        ILE: [['CA', 'CB'], ['CB', 'CG1'], ['CB', 'CG2'], ['CG1', 'CD1']],
        LEU: [['CA', 'CB'], ['CB', 'CG'], ['CG', 'CD1'], ['CG', 'CD2']],
        LYS: [['CA', 'CB'], ['CB', 'CG'], ['CG', 'CD'], ['CD', 'CE'], ['CE', 'NZ']],
        MET: [['CA', 'CB'], ['CB', 'CG'], ['CG', 'SD'], ['SD', 'CE']],
        MSE: [['CA', 'CB'], ['CB', 'CG'], ['CG', 'SE'], ['SE', 'CE']],
        PHE: [['CA', 'CB'], ['CB', 'CG'], ['CG', 'CD1'], ['CG', 'CD2'], ['CD1', 'CE1'], ['CD2', 'CE2'], ['CE1', 'CZ'], ['CE2', 'CZ']],
        PRO: [['CA', 'CB'], ['CB', 'CG'], ['CG', 'CD'], ['CD', 'N'], ['N', 'CA']],
        HYP: [['CA', 'CB'], ['CB', 'CG'], ['CG', 'CD'], ['CD', 'N'], ['N', 'CA'], ['CG', 'OD1']],
        SER: [['CA', 'CB'], ['CB', 'OG']],
        THR: [['CA', 'CB'], ['CB', 'OG1'], ['CB', 'CG2']],
        TRP: [['CA', 'CB'], ['CB', 'CG'], ['CG', 'CD1'], ['CG', 'CD2'], ['CD1', 'NE1'], ['NE1', 'CE2'], ['CD2', 'CE2'], ['CD2', 'CE3'], ['CE2', 'CZ2'], ['CE3', 'CZ3'], ['CZ2', 'CH2'], ['CZ3', 'CH2']],
        TYR: [['CA', 'CB'], ['CB', 'CG'], ['CG', 'CD1'], ['CG', 'CD2'], ['CD1', 'CE1'], ['CD2', 'CE2'], ['CE1', 'CZ'], ['CE2', 'CZ'], ['CZ', 'OH']],
        VAL: [['CA', 'CB'], ['CB', 'CG1'], ['CB', 'CG2']],
    };
    const PURINE_A = [["C4'", "O4'"], ["O4'", "C1'"], ["C1'", 'N9'], ['N9', 'C8'], ['C8', 'N7'], ['N7', 'C5'], ['C5', 'C4'], ['C4', 'N9'], ['C4', 'N3'], ['N3', 'C2'], ['C2', 'N1'], ['N1', 'C6'], ['C6', 'C5'], ['C6', 'N6']];
    const PURINE_G = [["C4'", "O4'"], ["O4'", "C1'"], ["C1'", 'N9'], ['N9', 'C8'], ['C8', 'N7'], ['N7', 'C5'], ['C5', 'C4'], ['C4', 'N9'], ['C4', 'N3'], ['N3', 'C2'], ['C2', 'N1'], ['N1', 'C6'], ['C6', 'C5'], ['C6', 'O6'], ['C2', 'N2']];
    const PYRIM_C = [["C4'", "O4'"], ["O4'", "C1'"], ["C1'", 'N1'], ['N1', 'C2'], ['C2', 'N3'], ['N3', 'C4'], ['C4', 'C5'], ['C5', 'C6'], ['C6', 'N1'], ['C2', 'O2'], ['C4', 'N4']];
    const PYRIM_T = [["C4'", "O4'"], ["O4'", "C1'"], ["C1'", 'N1'], ['N1', 'C2'], ['C2', 'N3'], ['N3', 'C4'], ['C4', 'C5'], ['C5', 'C6'], ['C6', 'N1'], ['C2', 'O2'], ['C4', 'O4'], ['C5', 'C7']];
    const PYRIM_U = [["C4'", "O4'"], ["O4'", "C1'"], ["C1'", 'N1'], ['N1', 'C2'], ['C2', 'N3'], ['N3', 'C4'], ['C4', 'C5'], ['C5', 'C6'], ['C6', 'N1'], ['C2', 'O2'], ['C4', 'O4']];
    const NUC_SC = {
        A: PURINE_A, DA: PURINE_A, ADE: PURINE_A, RA: PURINE_A,
        G: PURINE_G, DG: PURINE_G, GUA: PURINE_G, RG: PURINE_G,
        C: PYRIM_C, DC: PYRIM_C, CYT: PYRIM_C, RC: PYRIM_C,
        T: PYRIM_T, DT: PYRIM_T, THY: PYRIM_T, RT: PYRIM_T,
        U: PYRIM_U, DU: PYRIM_U, URA: PYRIM_U, RU: PYRIM_U,
    };
    const SC_ALIASES = { ILE: { CD: 'CD1' }, MSE: { SED: 'SE' } };

    function parseNumSpan(s, a, b) {
        let i = a;
        if (i >= b) return NaN;
        let c = s.charCodeAt(i);
        if (b - a === 1 && (c === 46 || c === 63)) return NaN;
        let neg = false;
        if (c === 45) { neg = true; i++; }
        else if (c === 43) { i++; }
        let intPart = 0, digits = 0;
        while (i < b) {
            c = s.charCodeAt(i);
            if (c >= 48 && c <= 57) { intPart = intPart * 10 + (c - 48); digits++; i++; }
            else break;
        }
        if (i >= b) return digits ? (neg ? -intPart : intPart) : (+s.slice(a, b));
        if (s.charCodeAt(i) !== 46) return +s.slice(a, b);
        i++;
        let frac = 0, fracLen = 0;
        while (i < b) {
            c = s.charCodeAt(i);
            if (c >= 48 && c <= 57) {
                if (fracLen < 9) { frac = frac * 10 + (c - 48); fracLen++; }
                else return +s.slice(a, b);
                digits++; i++;
            } else return +s.slice(a, b);
        }
        if (!digits) return NaN;
        const p = POW10[fracLen];
        const val = (intPart * p + frac) / p;
        return neg ? -val : val;
    }

    function readStrTok(s, a, b, isQuoted, col, idxRecord) {
        const len = b - a;
        if (len <= 0) return '';
        const c0 = s.charCodeAt(a);
        if (len === 1) {
            if (!isQuoted && (c0 === 46 || c0 === 63)) return '';
            return c0 < 128 ? ASCII1[c0] : s.slice(a, b);
        }
        if (col === idxRecord) {
            if (len === 4 && c0 === 65 && s.charCodeAt(a + 1) === 84 && s.charCodeAt(a + 2) === 79 && s.charCodeAt(a + 3) === 77) return 'ATOM';
            if (len === 6 && c0 === 72 && s.charCodeAt(a + 1) === 69 && s.charCodeAt(a + 2) === 84 && s.charCodeAt(a + 3) === 65 && s.charCodeAt(a + 4) === 84 && s.charCodeAt(a + 5) === 77) return 'HETATM';
        }
        if (len === 2) {
            const c1 = s.charCodeAt(a + 1);
            if (c0 < 128 && c1 < 128) {
                const k2 = (c0 << 8) | c1;
                let st = INTERN2.get(k2);
                if (st === undefined) {
                    st = s.slice(a, b);
                    if (INTERN2.size < 512) INTERN2.set(k2, st);
                }
                return st;
            }
        } else if (len === 3) {
            const c1 = s.charCodeAt(a + 1), c2 = s.charCodeAt(a + 2);
            if (c0 < 128 && c1 < 128 && c2 < 128) {
                const k3 = (c0 << 16) | (c1 << 8) | c2;
                let st = INTERN3.get(k3);
                if (st === undefined) {
                    st = s.slice(a, b);
                    if (INTERN3.size < 1024) INTERN3.set(k3, st);
                }
                return st;
            }
        }
        return s.slice(a, b);
    }

    function readCIFAtomFast(s, from, n, wantMask, out, numOut, dropAfter, idxRecord, idxAtomName, idxResName, idxEntity, smallEntities) {
        const maxCol = wantMask.length;
        let i = from, col = 0, deferSlices = dropAfter >= 0 && dropAfter <= 32, dropMask = 0, resCode3 = 0;
        const flushDeferred = () => {
            for (let k = 0; k < col; k++) {
                const wm = wantMask[k];
                if (wm === 0) continue;
                const a = PRE_S[k], eb = PRE_E[k], q = eb < 0, b = q ? (-eb - 1) : eb;
                if (wm === 1) out[k] = readStrTok(s, a, b, q, k, idxRecord);
                else if (wm === 2) numOut[k] = parseNumSpan(s, a, b);
            }
        };
        const shouldDrop = () => {
            if (resCode3 === CODE_HOH) return true;
            if (dropMask !== 0 && resCode3 !== 0 && STD_AA_3CODE.has(resCode3)) {
                if (!(dropMask === 1 && resCode3 === CODE_PRO)) {
                    if (idxEntity < 0) return true;
                    const eb = PRE_E[idxEntity], q = eb < 0;
                    const ent = readStrTok(s, PRE_S[idxEntity], q ? (-eb - 1) : eb, q, idxEntity, idxRecord);
                    if (!smallEntities.has(ent)) return true;
                }
            }
            return false;
        };
        while (i < n && col < maxCol) {
            if (deferSlices && col === dropAfter) {
                if (shouldDrop()) return -1;
                flushDeferred();
                deferSlices = false;
            }
            let c = 0;
            while (i < n && ((c = s.charCodeAt(i)) === 32 || c === 9)) i++;
            if (i >= n) break;
            if (c === 39 || c === 34) {
                let j = ++i;
                while (j < n && s.charCodeAt(j) !== c) j++;
                if (deferSlices) {
                    if (col === idxAtomName) {
                        const al = j - i;
                        if (al === 1) { const ac = s.charCodeAt(i); if (ac === 78) dropMask = 1; else if (ac === 67 || ac === 79) dropMask = 2; }
                        else if (al === 3 && s.charCodeAt(i) === 79 && s.charCodeAt(i + 1) === 88 && s.charCodeAt(i + 2) === 84) dropMask = 2;
                    } else if (col === idxResName && j - i === 3) {
                        resCode3 = (s.charCodeAt(i) << 16) | (s.charCodeAt(i + 1) << 8) | s.charCodeAt(i + 2);
                    }
                    PRE_S[col] = i; PRE_E[col] = -j - 1;
                } else {
                    const wm = wantMask[col];
                    if (wm === 1) out[col] = readStrTok(s, i, j, true, col, idxRecord);
                    else if (wm === 2) numOut[col] = parseNumSpan(s, i, j);
                }
                i = j < n ? j + 1 : n;
            } else {
                let j = i, d = 0;
                while (j < n && (d = s.charCodeAt(j)) !== 32 && d !== 9) j++;
                if (deferSlices) {
                    if (col === idxAtomName) {
                        const al = j - i;
                        if (al === 1) { const ac = s.charCodeAt(i); if (ac === 78) dropMask = 1; else if (ac === 67 || ac === 79) dropMask = 2; }
                        else if (al === 3 && s.charCodeAt(i) === 79 && s.charCodeAt(i + 1) === 88 && s.charCodeAt(i + 2) === 84) dropMask = 2;
                    } else if (col === idxResName && j - i === 3) {
                        resCode3 = (s.charCodeAt(i) << 16) | (s.charCodeAt(i + 1) << 8) | s.charCodeAt(i + 2);
                    }
                    PRE_S[col] = i; PRE_E[col] = j;
                } else {
                    const wm = wantMask[col];
                    if (wm === 1) out[col] = readStrTok(s, i, j, false, col, idxRecord);
                    else if (wm === 2) numOut[col] = parseNumSpan(s, i, j);
                }
                i = j;
            }
            col++;
        }
        if (deferSlices) {
            if (col === dropAfter && shouldDrop()) return -1;
            flushDeferred();
        }
        return col;
    }

    function tokenizeRange(s, from, n) {
        const toks = [];
        let i = from;
        while (i < n) {
            let c = 0;
            while (i < n && ((c = s.charCodeAt(i)) === 32 || c === 9 || c === 13 || c === 10)) i++;
            if (i >= n) break;
            if (c === 39 || c === 34) {
                let j = ++i;
                while (j < n && s.charCodeAt(j) !== c) j++;
                toks.push(s.slice(i, j));
                i = j < n ? j + 1 : n;
            } else {
                let j = i;
                while (j < n && (c = s.charCodeAt(j)) !== 32 && c !== 9 && c !== 13 && c !== 10) j++;
                const t = s.slice(i, j);
                toks.push((t === '.' || t === '?') ? '' : t);
                i = j;
            }
        }
        return toks;
    }

    function parseLoopsLight(text, prefixes, maxScanPos) {
        const n = text.length;
        const limit = (maxScanPos !== undefined && maxScanPos < n) ? maxScanPos : n;
        const loops = [];
        const seenHdrs = new Set();
        for (const pref of prefixes) {
            let p = 0;
            while (p < limit) {
                let hit = text.indexOf(pref, p);
                if (hit < 0 || hit >= limit) break;
                if (hit > 0 && text.charCodeAt(hit - 1) !== 10) {
                    hit = text.indexOf('\n' + pref, p);
                    if (hit < 0 || hit + 1 >= limit) break;
                    hit++;
                }
                let blkStart = hit;
                while (blkStart > 0) {
                    const prevEol = text.lastIndexOf('\n', blkStart - 2);
                    const ls = prevEol < 0 ? 0 : prevEol + 1;
                    let le = text.indexOf('\n', ls); if (le < 0) le = n;
                    let end = (le > ls && text.charCodeAt(le - 1) === 13) ? le - 1 : le;
                    let q = ls;
                    while (q < end && (text.charCodeAt(q) === 32 || text.charCodeAt(q) === 9)) q++;
                    if (q < end && text.charCodeAt(q) === 95) { blkStart = ls; continue; }
                    break;
                }
                const prevEol = text.lastIndexOf('\n', blkStart - 2);
                const loopLs = prevEol < 0 ? 0 : prevEol + 1;
                if (!text.startsWith('loop_', loopLs) && !/^\s*loop_\s*$/.test(text.slice(loopLs, blkStart))) {
                    const nl = text.indexOf('\n', hit);
                    p = nl < 0 ? limit : nl + 1;
                    continue;
                }
                if (seenHdrs.has(blkStart)) {
                    const nl = text.indexOf('\n', hit);
                    p = nl < 0 ? limit : nl + 1;
                    continue;
                }
                seenHdrs.add(blkStart);
                const cols = [];
                let cur = blkStart;
                while (cur < n) {
                    let eol = text.indexOf('\n', cur); if (eol < 0) eol = n;
                    let end = (eol > cur && text.charCodeAt(eol - 1) === 13) ? eol - 1 : eol;
                    let q = cur;
                    while (q < end && (text.charCodeAt(q) === 32 || text.charCodeAt(q) === 9)) q++;
                    if (q < end && text.charCodeAt(q) === 95) {
                        while (end > q && text.charCodeAt(end - 1) <= 32) end--;
                        cols.push(text.slice(q, end));
                        cur = eol + 1;
                    } else break;
                }
                if (!cols.length || !prefixes.some((px) => cols[0].startsWith(px))) { p = cur; continue; }
                const rows = [];
                let row = [];
                while (cur < n) {
                    let eol = text.indexOf('\n', cur); if (eol < 0) eol = n;
                    let end = (eol > cur && text.charCodeAt(eol - 1) === 13) ? eol - 1 : eol;
                    const first = cur < end ? text.charCodeAt(cur) : 0;
                    if (first === 59) {
                        const parts = [text.slice(cur + 1, end)];
                        cur = eol + 1;
                        while (cur < n) {
                            let e2 = text.indexOf('\n', cur); if (e2 < 0) e2 = n;
                            const end2 = (e2 > cur && text.charCodeAt(e2 - 1) === 13) ? e2 - 1 : e2;
                            if (cur < end2 && text.charCodeAt(cur) === 59) { cur = e2 + 1; break; }
                            parts.push(text.slice(cur, end2));
                            cur = e2 + 1;
                        }
                        row.push(parts.join('\n').trim());
                        if (row.length >= cols.length) { rows.push(row); row = []; }
                        continue;
                    }
                    let q = cur;
                    while (q < end && (text.charCodeAt(q) === 32 || text.charCodeAt(q) === 9)) q++;
                    if (q === end) { cur = eol + 1; continue; }
                    const qc = text.charCodeAt(q);
                    if (qc === 35 || qc === 95 || text.startsWith('loop_', q) || text.startsWith('data_', q)) {
                        if (qc === 35) { cur = eol + 1; break; }
                        break;
                    }
                    const vals = tokenizeRange(text, q, end);
                    for (let k = 0; k < vals.length; k++) {
                        row.push(vals[k]);
                        if (row.length >= cols.length) { rows.push(row); row = []; }
                    }
                    cur = eol + 1;
                }
                if (row.length > 0 && row.length < cols.length) rows.push(row);
                loops.push([cols, rows]);
                p = cur;
            }
        }
        return loops;
    }

    function expandOperExpr(expr) {
        const groups = [];
        let rest = String(expr || '').trim();
        if (!rest) return [];
        const reG = /\(([^()]+)\)|([^()\s]+)/g;
        let m;
        while ((m = reG.exec(rest)) !== null) {
            const inner = m[1] || m[2];
            const ids = [];
            for (const part of inner.split(',')) {
                const p = part.trim();
                const rg = /^(\d+)-(\d+)$/.exec(p);
                if (rg) {
                    const a = parseInt(rg[1], 10), b = parseInt(rg[2], 10);
                    for (let v = a; v <= b; v++) ids.push(String(v));
                } else if (p) ids.push(p);
            }
            if (ids.length) groups.push(ids);
        }
        if (!groups.length) return [];
        let acc = groups[0].map((x) => [x]);
        for (let i = 1; i < groups.length; i++) {
            const next = [];
            for (const prev of acc) for (const g of groups[i]) next.push(prev.concat(g));
            acc = next;
        }
        return acc;
    }

    function extractBiounit(text, loops) {
        if (text && (text.indexOf('_pdbx_struct_assembly_gen.') < 0 || text.indexOf('_pdbx_struct_oper_list.') < 0)) return null;
        if (!text && (!loops || !loops.length)) return null;
        const asmL = loops.find(([cols]) => cols.includes('_pdbx_struct_assembly_gen.assembly_id'));
        const operL = loops.find(([cols]) => cols.includes('_pdbx_struct_oper_list.id'));
        let asmRows = asmL ? asmL[1] : null;
        let asmCols = asmL ? asmL[0] : null;
        if (!asmL) {
            const item = (tag) => {
                const re = new RegExp('^\\s*' + tag.replace(/[.[\]]/g, '\\$&') + "\\s+('[^']*'|\"[^\"]*\"|\\S+)", 'm');
                const m = re.exec(text);
                return m ? m[1].replace(/^['"]|['"]$/g, '') : null;
            };
            const oper = item('_pdbx_struct_assembly_gen.oper_expression');
            if (!oper) return null;
            asmCols = ['_pdbx_struct_assembly_gen.assembly_id', '_pdbx_struct_assembly_gen.oper_expression', '_pdbx_struct_assembly_gen.asym_id_list'];
            asmRows = [[item('_pdbx_struct_assembly_gen.assembly_id') || '1', oper, item('_pdbx_struct_assembly_gen.asym_id_list') || '']];
        }
        const opMap = new Map();
        if (operL) {
            const oc = operL[0], rows = operL[1];
            const idx = (n) => oc.indexOf(n);
            const iId = idx('_pdbx_struct_oper_list.id');
            const gN = (r, k) => parseFloat(r[idx(k)] || '0') || 0;
            for (const r of rows) {
                const id = String(r[iId] || '').trim();
                if (!id) continue;
                opMap.set(id, {
                    R: [
                        gN(r, '_pdbx_struct_oper_list.matrix[1][1]'), gN(r, '_pdbx_struct_oper_list.matrix[1][2]'), gN(r, '_pdbx_struct_oper_list.matrix[1][3]'),
                        gN(r, '_pdbx_struct_oper_list.matrix[2][1]'), gN(r, '_pdbx_struct_oper_list.matrix[2][2]'), gN(r, '_pdbx_struct_oper_list.matrix[2][3]'),
                        gN(r, '_pdbx_struct_oper_list.matrix[3][1]'), gN(r, '_pdbx_struct_oper_list.matrix[3][2]'), gN(r, '_pdbx_struct_oper_list.matrix[3][3]'),
                    ],
                    t: [gN(r, '_pdbx_struct_oper_list.vector[1]'), gN(r, '_pdbx_struct_oper_list.vector[2]'), gN(r, '_pdbx_struct_oper_list.vector[3]')],
                });
            }
        }
        if (opMap.size === 0) opMap.set('1', { R: [1, 0, 0, 0, 1, 0, 0, 0, 1], t: [0, 0, 0] });
        const ai = (n) => asmCols.indexOf(n);
        let cands = asmRows.filter((r) => (r[ai('_pdbx_struct_assembly_gen.assembly_id')] || '') === '1');
        if (!cands.length && asmRows.length) cands = [asmRows[0]];
        if (!cands.length) return null;
        const ops = [];
        const seen = new Set();
        for (const r of cands) {
            const asym = String(r[ai('_pdbx_struct_assembly_gen.asym_id_list')] || r[ai('_pdbx_struct_assembly_gen.oper_asym_id_list')] || '');
            const chains = asym.split(',').map((s) => s.trim()).filter(Boolean);
            const expr = String(r[ai('_pdbx_struct_assembly_gen.oper_expression')] || '');
            const seqs = expr ? expandOperExpr(expr) : [['1']];
            for (const seq of seqs) {
                let R = [1, 0, 0, 0, 1, 0, 0, 0, 1], t = [0, 0, 0];
                for (let s = seq.length - 1; s >= 0; s--) {
                    const op = opMap.get(seq[s]);
                    if (!op) continue;
                    const oR = op.R, ot = op.t;
                    const nR = [
                        oR[0] * R[0] + oR[1] * R[3] + oR[2] * R[6], oR[0] * R[1] + oR[1] * R[4] + oR[2] * R[7], oR[0] * R[2] + oR[1] * R[5] + oR[2] * R[8],
                        oR[3] * R[0] + oR[4] * R[3] + oR[5] * R[6], oR[3] * R[1] + oR[4] * R[4] + oR[5] * R[7], oR[3] * R[2] + oR[4] * R[5] + oR[5] * R[8],
                        oR[6] * R[0] + oR[7] * R[3] + oR[8] * R[6], oR[6] * R[1] + oR[7] * R[4] + oR[8] * R[7], oR[6] * R[2] + oR[7] * R[5] + oR[8] * R[8],
                    ];
                    const nt = [
                        oR[0] * t[0] + oR[1] * t[1] + oR[2] * t[2] + ot[0],
                        oR[3] * t[0] + oR[4] * t[1] + oR[5] * t[2] + ot[1],
                        oR[6] * t[0] + oR[7] * t[1] + oR[8] * t[2] + ot[2],
                    ];
                    R = nR; t = nt;
                }
                const key = R.map((v) => v.toFixed(6)).join(',') + '|' + t.map((v) => v.toFixed(6)).join(',');
                if (!seen.has(key)) {
                    seen.add(key);
                    // The FILE'S operator id, as the main thread names it: a copy
                    // called A|2 has to mean operator 2 on both threads, and a
                    // running count names a different operator wherever the
                    // list is not 1..N in order, or a duplicate was dropped.
                    ops.push({ id: seq.join('*') || '1', R, t, chains: chains.slice() });
                }
            }
        }
        return ops.length ? ops : null;
    }

    function applyBiounit(atoms, ops) {
        if (!ops || !ops.length) return atoms;
        if (ops.length === 1) {
            const op = ops[0], R = op.R, t = op.t;
            const isId = op.id === '1' && Math.abs(R[0] - 1) < 1e-6 && Math.abs(R[4] - 1) < 1e-6 && Math.abs(R[8] - 1) < 1e-6
                && Math.abs(R[1]) < 1e-6 && Math.abs(R[2]) < 1e-6 && Math.abs(R[3]) < 1e-6
                && Math.abs(R[5]) < 1e-6 && Math.abs(R[6]) < 1e-6 && Math.abs(R[7]) < 1e-6
                && Math.abs(t[0]) < 1e-6 && Math.abs(t[1]) < 1e-6 && Math.abs(t[2]) < 1e-6;
            if (isId) {
                if (!op.chains || !op.chains.length) return atoms;
                const set = new Set(op.chains);
                let allIn = true;
                for (let i = 0; i < atoms.length; i++) if (!set.has(atoms[i].chain)) { allIn = false; break; }
                return allIn ? atoms : atoms.filter((a) => set.has(a.chain));
            }
        }
        const out = [];
        for (let oi = 0; oi < ops.length; oi++) {
            const op = ops[oi], R = op.R, t = op.t;
            const set = op.chains && op.chains.length ? new Set(op.chains) : null;
            // A|2, the main thread's name for chain A under operator 2, and
            // the plain name under operator 1 alone. This used `_` and kept
            // the plain name for whichever copy came first, so a chain could
            // be called A_2 by showAsync and A|2 by show().
            const suf = op.id === '1' ? '' : '|' + op.id;
            for (let i = 0; i < atoms.length; i++) {
                const a = atoms[i];
                if (set && !set.has(a.chain)) continue;
                const x = R[0] * a.x + R[1] * a.y + R[2] * a.z + t[0];
                const y = R[3] * a.x + R[4] * a.y + R[5] * a.z + t[1];
                const z = R[6] * a.x + R[7] * a.y + R[8] * a.z + t[2];
                const copy = {
                    record: a.record, atomName: a.atomName, resName: a.resName,
                    chain: suf ? (a.chain + suf) : a.chain, resSeq: a.resSeq,
                    x, y, z, b: a.b, element: a.element, res_name: a.resName, res_seq: a.resSeq,
                };
                if (a.altLoc) copy.altLoc = a.altLoc;
                out.push(copy);
            }
        }
        return out;
    }

    function primed(nm) { return nm && nm.indexOf('*') >= 0 ? nm.replace(/\*/g, "'") : nm; }

    function buildSidechainsPacked(coordsFlat, nPos, entries) {
        if (!entries || !entries.length || nPos < 3) return null;
        const atX = (i) => coordsFlat[i * 3], atY = (i) => coordsFlat[i * 3 + 1], atZ = (i) => coordsFlat[i * 3 + 2];
        const kindAt = new Uint8Array(nPos);
        for (let i = 0; i < entries.length; i++) kindAt[entries[i].pos] = entries[i].nucleic ? 2 : 1;
        const frScratch = new Float64Array(nPos * 9);
        const frameMask = new Uint8Array(nPos);
        const computeFrame = (i) => {
            const k = kindAt[i];
            if (!k || i < 1 || i > nPos - 3) return false;
            if (frameMask[i] === 1) return true;
            if (frameMask[i] === 2) return false;
            frameMask[i] = 2;
            const p0 = i - 1, p1 = i, p2 = i + 1;
            let ux = atX(p2) - atX(p1), uy = atY(p2) - atY(p1), uz = atZ(p2) - atZ(p1);
            const ul = Math.sqrt(ux * ux + uy * uy + uz * uz);
            const loStep = (k === 2) ? 4.5 : 3.0;
            const hiStep = (k === 2) ? 7.5 : 4.2;
            if (ul < loStep || ul > hiStep) return false;
            ux /= ul; uy /= ul; uz /= ul;
            const bx = atX(p0) - atX(p1), by = atY(p0) - atY(p1), bz = atZ(p0) - atZ(p1);
            let wx = uy * bz - uz * by, wy = uz * bx - ux * bz, wz = ux * by - uy * bx;
            const wl = Math.sqrt(wx * wx + wy * wy + wz * wz);
            if (wl < 1e-6) return false;
            wx /= wl; wy /= wl; wz /= wl;
            const o = i * 9;
            frScratch[o] = ux; frScratch[o + 1] = uy; frScratch[o + 2] = uz;
            frScratch[o + 3] = wy * uz - wz * uy; frScratch[o + 4] = wz * ux - wx * uz; frScratch[o + 5] = wx * uy - wy * ux;
            frScratch[o + 6] = wx; frScratch[o + 7] = wy; frScratch[o + 8] = wz;
            frameMask[i] = 1;
            return true;
        };
        const framedNear = (pos) => {
            if (computeFrame(pos)) return pos;
            for (let d = 1; d <= 3; d++) {
                if (pos - d >= 0 && computeFrame(pos - d)) return pos - d;
                if (pos + d < nPos && computeFrame(pos + d)) return pos + d;
            }
            return -1;
        };

        let rowCap = Math.max(64, entries.length * 4), rowN = 0;
        let pos = new Int32Array(rowCap), frameOf = new Int32Array(rowCap), coef = new Float32Array(rowCap * 3), onBackbone = new Uint8Array(rowCap);
        const names = [], elements = [];
        let bondCap = Math.max(64, entries.length * 4), bondN = 0, bonds = new Int32Array(bondCap);
        let backCap = Math.max(32, entries.length), backN = 0, toBackbone = new Int32Array(backCap);

        const growRows = () => {
            rowCap *= 2;
            const p2 = new Int32Array(rowCap); p2.set(pos); pos = p2;
            const f2 = new Int32Array(rowCap); f2.set(frameOf); frameOf = f2;
            const c2 = new Float32Array(rowCap * 3); c2.set(coef); coef = c2;
            const ob2 = new Uint8Array(rowCap); ob2.set(onBackbone); onBackbone = ob2;
        };
        let cap = 32;
        let group = new Array(cap), gname = new Array(cap), rowName = new Array(cap);
        let adjN = new Int16Array(cap), adj = new Int16Array(cap * cap), reach = new Uint8Array(cap), stack = new Int16Array(cap), rowOf = new Int32Array(cap);
        let linkCap = 64, link = new Int16Array(linkCap), linkN = 0;
        const growScratch = (need) => {
            while (cap < need) cap *= 2;
            group = new Array(cap); gname = new Array(cap); rowName = new Array(cap);
            adjN = new Int16Array(cap); adj = new Int16Array(cap * cap);
            reach = new Uint8Array(cap); stack = new Int16Array(cap); rowOf = new Int32Array(cap);
        };
        let gn = 0, reachN = 0;
        const join = (i, j) => {
            if (linkN + 2 > linkCap) { linkCap *= 2; const l2 = new Int16Array(linkCap); l2.set(link); link = l2; }
            link[linkN++] = i; link[linkN++] = j;
            adj[i * cap + adjN[i]++] = j;
            adj[j * cap + adjN[j]++] = i;
        };
        const rowIdx = (nm) => { for (let i = gn - 1; i >= 0; i--) if (rowName[i] === nm) return i; return undefined; };
        const grow = (from) => {
            let sp = 0; stack[sp++] = from;
            while (sp) {
                const at0 = stack[--sp], deg = adjN[at0], row = at0 * cap;
                for (let k = 0; k < deg; k++) {
                    const nb = adj[row + k];
                    if (reach[nb]) continue;
                    reach[nb] = 1; reachN++; stack[sp++] = nb;
                }
            }
        };

        for (let ei = 0; ei < entries.length; ei++) {
            const e = entries[ei];
            const anchorName = e.nucleic ? "C4'" : 'CA';
            const backboneOf = e.nucleic ? BACKBONE_N : BACKBONE_P;
            const anchor = framedNear(e.pos);
            if (anchor < 0) continue;
            const ox = atX(anchor), oy = atY(anchor), oz = atZ(anchor);
            const fOff = anchor * 9;
            const fr0 = frScratch[fOff], fr1 = frScratch[fOff + 1], fr2 = frScratch[fOff + 2];
            const fr3 = frScratch[fOff + 3], fr4 = frScratch[fOff + 4], fr5 = frScratch[fOff + 5];
            const fr6 = frScratch[fOff + 6], fr7 = frScratch[fOff + 7], fr8 = frScratch[fOff + 8];
            const atoms = e.residue.atoms;
            if (atoms.length > cap) growScratch(atoms.length);
            const keepBB = KEEP_BB[e.residue.resName];
            gn = 0;
            for (let ai = 0; ai < atoms.length; ai++) {
                const a = atoms[ai];
                const isH = a.element ? (a.element === 'H' || a.element === 'D') : /^[0-9]?[HD]/.test(a.atomName || '');
                if (isH) continue;
                const nm0 = primed(a.atomName);
                if (nm0 !== anchorName && nm0 !== keepBB && backboneOf.has(a.atomName)) continue;
                let dup = false;
                for (let k = 0; k < gn; k++) if (group[k].atomName === a.atomName) { dup = true; break; }
                if (dup) continue;
                gname[gn] = nm0; group[gn++] = a;
            }
            for (let k = 1; k < gn; k++) {
                if (gname[k] !== anchorName) continue;
                const ca0 = group[k], cn0 = gname[k];
                for (let m = k; m > 0; m--) { group[m] = group[m - 1]; gname[m] = gname[m - 1]; }
                group[0] = ca0; gname[0] = cn0; break;
            }
            if (gn < 2) continue;
            const base = rowN;
            linkN = 0;
            for (let k = 0; k < gn; k++) adjN[k] = 0;
            const known = e.nucleic ? NUC_SC[(e.residue.resName || '').trim().toUpperCase()] : PROT_SC[e.residue.resName];
            if (known) {
                const alias = e.nucleic ? { C5M: 'C7' } : SC_ALIASES[e.residue.resName];
                for (let i = 0; i < gn; i++) {
                    const n0 = e.nucleic ? gname[i] : group[i].atomName;
                    rowName[i] = (alias && alias[n0]) || n0;
                }
                for (const [n1, n2] of known) {
                    const i = rowIdx(n1), j = rowIdx(n2);
                    if (i !== undefined && j !== undefined) join(i, j);
                }
            } else {
                for (let i = 0; i < gn; i++) {
                    for (let j = i + 1; j < gn; j++) {
                        const a = group[i], b = group[j];
                        const dx = a.x - b.x, dy = a.y - b.y, dz = a.z - b.z;
                        if (dx * dx + dy * dy + dz * dz < 3.61) join(i, j);
                    }
                }
            }
            for (let k = 0; k < gn; k++) reach[k] = 0;
            reach[0] = 1; reachN = 1; grow(0);
            while (!known) {
                let bd = 4.41, bi = -1, bj = -1;
                for (let i = 0; i < gn; i++) {
                    if (!reach[i]) continue;
                    for (let j = 0; j < gn; j++) {
                        if (reach[j]) continue;
                        const a = group[i], b = group[j];
                        const dx = a.x - b.x, dy = a.y - b.y, dz = a.z - b.z;
                        const d2 = dx * dx + dy * dy + dz * dz;
                        if (d2 < bd) { bd = d2; bi = i; bj = j; }
                    }
                }
                if (bi < 0) break;
                join(bi, bj); reach[bj] = 1; reachN++; grow(bj);
            }
            if (reachN < 2) continue;
            let emitN = 0;
            for (let i = 1; i < gn; i++) if (reach[i]) rowOf[i] = base + emitN++;
            for (let i = 1; i < gn; i++) {
                if (!reach[i]) continue;
                const a = group[i], dx = a.x - ox, dy = a.y - oy, dz = a.z - oz;
                if (rowN >= rowCap) growRows();
                const c0 = rowN * 3;
                pos[rowN] = e.pos; frameOf[rowN] = anchor;
                coef[c0] = dx * fr0 + dy * fr1 + dz * fr2;
                coef[c0 + 1] = dx * fr3 + dy * fr4 + dz * fr5;
                coef[c0 + 2] = dx * fr6 + dy * fr7 + dz * fr8;
                onBackbone[rowN] = (keepBB !== undefined && gname[i] === keepBB) ? 1 : 0;
                rowN++;
                names.push(a.atomName); elements.push(a.element || '');
            }
            for (let k = 0; k + 1 < linkN; k += 2) {
                const p1 = link[k], p2 = link[k + 1];
                if (p1 === 0 || p2 === 0) {
                    const o = p1 === 0 ? p2 : p1;
                    if (o !== 0 && reach[o]) {
                        if (backN >= backCap) { backCap *= 2; const b2 = new Int32Array(backCap); b2.set(toBackbone); toBackbone = b2; }
                        toBackbone[backN++] = rowOf[o];
                    }
                    continue;
                }
                if (reach[p1] && reach[p2]) {
                    if (bondN + 2 > bondCap) { bondCap *= 2; const b2 = new Int32Array(bondCap); b2.set(bonds); bonds = b2; }
                    bonds[bondN++] = rowOf[p1]; bonds[bondN++] = rowOf[p2];
                }
            }
        }
        if (!rowN) return null;
        return {
            pos: pos.slice(0, rowN),
            frameOf: frameOf.slice(0, rowN),
            coef: coef.slice(0, rowN * 3),
            bonds: bonds.slice(0, bondN),
            toBackbone: toBackbone.slice(0, backN),
            names,
            elements,
            onBackbone: onBackbone.slice(0, rowN),
        };
    }

    function parseAndConvertCIF(text, opts) {
        const textLen = text.length;
        const headers = [], headerMap = {};
        let modelIDKey = null;
        const firstAtomMatch = text.startsWith('_atom_site.') ? 0 : text.indexOf('\n_atom_site.');
        const atomHdrStart = firstAtomMatch >= 0 ? (firstAtomMatch === 0 ? 0 : firstAtomMatch + 1) : -1;
        let atomDataStart = 0;
        if (atomHdrStart >= 0) {
            let hp = atomHdrStart;
            while (hp < textLen) {
                let eol = text.indexOf('\n', hp); if (eol < 0) eol = textLen;
                let end = (eol > hp && text.charCodeAt(eol - 1) === 13) ? eol - 1 : eol;
                if (text.startsWith('_atom_site.', hp)) {
                    while (end > hp && text.charCodeAt(end - 1) <= 32) end--;
                    const hdr = text.slice(hp, end);
                    headerMap[hdr] = headers.length; headers.push(hdr);
                    if (hdr.includes('model_no') || hdr.includes('pdbx_PDB_model_num')) modelIDKey = hdr;
                    hp = eol + 1;
                } else {
                    let p = hp;
                    while (p < end && (text.charCodeAt(p) === 32 || text.charCodeAt(p) === 9)) p++;
                    if (p === end) { hp = eol + 1; continue; }
                    break;
                }
            }
            atomDataStart = hp;
        }
        const LOOPS_READ = ['_struct_conn.', '_chem_comp.', '_chem_comp_bond.', '_entity_poly_seq.', '_pdbx_struct_assembly_gen.', '_pdbx_struct_oper_list.'];
        const partialScan = atomHdrStart >= 0 && textLen >= 262144;
        const loops = partialScan ? parseLoopsLight(text, LOOPS_READ, atomHdrStart) : parseLoopsLight(text, LOOPS_READ);
        if (partialScan && !loops.some(([cols]) => cols.includes('_entity_poly_seq.entity_id'))) {
            const epsPos = text.indexOf('\n_entity_poly_seq.', atomDataStart);
            if (epsPos >= 0) {
                const extra = parseLoopsLight(text.slice(Math.max(atomDataStart, epsPos - 64)), ['_entity_poly_seq.']);
                for (const lp of extra) loops.push(lp);
            }
        }

        const structConn = [], chemCompBondMap = new Map(), chemCompMap = new Map(), smallEntities = new Set();
        const extractMeta = (lps) => {
            for (const [cols, rows] of lps) {
                if (!cols.length || !rows.length) continue;
                const c0 = cols[0];
                if (c0.startsWith('_struct_conn.')) {
                    const g = (n) => cols.indexOf(n);
                    const iTp = g('_struct_conn.conn_type_id'), iC1 = g('_struct_conn.ptnr1_label_asym_id'), iC1A = g('_struct_conn.ptnr1_auth_asym_id');
                    const iS1 = g('_struct_conn.ptnr1_label_seq_id'), iS1A = g('_struct_conn.ptnr1_auth_seq_id'), iA1 = g('_struct_conn.ptnr1_label_atom_id');
                    const iC2 = g('_struct_conn.ptnr2_label_asym_id'), iC2A = g('_struct_conn.ptnr2_auth_asym_id');
                    const iS2 = g('_struct_conn.ptnr2_label_seq_id'), iS2A = g('_struct_conn.ptnr2_auth_seq_id'), iA2 = g('_struct_conn.ptnr2_label_atom_id');
                    // A '.' or '?' is CIF for "no value", not a value: a row
                    // naming a ligand has '.' as its label_seq_id, and reading
                    // that dot as the number dropped every such row (1BBH's
                    // four haem thioethers, 1A09's inhibitor). Label first,
                    // then auth, as the main thread's reader does.
                    for (const r of rows) {
                        const tp = (r[iTp] || '').toLowerCase();
                        if (tp !== 'covale' && tp !== 'disulf') continue;
                        const v = (k) => { const x = k >= 0 ? r[k] : ''; return (x && x !== '.' && x !== '?') ? x : ''; };
                        const ch1 = v(iC1) || v(iC1A);
                        const s1 = parseInt(v(iS1) || v(iS1A), 10);
                        const ch2 = v(iC2) || v(iC2A);
                        const s2 = parseInt(v(iS2) || v(iS2A), 10);
                        const a1 = iA1 >= 0 ? r[iA1] : '', a2 = iA2 >= 0 ? r[iA2] : '';
                        if (ch1 && ch2 && !isNaN(s1) && !isNaN(s2)) structConn.push({ type: tp, ch1, seq1: s1, atom1: a1, ch2, seq2: s2, atom2: a2 });
                    }
                } else if (c0.startsWith('_chem_comp_bond.')) {
                    const g = (n) => cols.indexOf(n);
                    const iC = g('_chem_comp_bond.comp_id'), iA = g('_chem_comp_bond.atom_id_1'), iB = g('_chem_comp_bond.atom_id_2');
                    if (iC >= 0 && iA >= 0 && iB >= 0) {
                        for (const r of rows) {
                            const cid = r[iC], a1 = r[iA], a2 = r[iB];
                            if (!cid || !a1 || !a2) continue;
                            let arr = chemCompBondMap.get(cid);
                            if (!arr) { arr = []; chemCompBondMap.set(cid, arr); }
                            arr.push([a1, a2]);
                        }
                    }
                } else if (c0.startsWith('_chem_comp.')) {
                    const g = (n) => cols.indexOf(n);
                    const iId = g('_chem_comp.id'), iTp = g('_chem_comp.type'), iPar = g('_chem_comp.mon_nstd_parent_comp_id');
                    if (iId >= 0) {
                        for (const r of rows) {
                            const id = r[iId], tp = (r[iTp] || '').toUpperCase(), par = iPar >= 0 ? r[iPar] : '';
                            if (!id) continue;
                            let resType = null;
                            if (tp.includes('PEPTIDE')) resType = 'P';
                            else if (tp.includes('DNA')) resType = 'D';
                            else if (tp.includes('RNA')) resType = 'R';
                            if (resType || par) chemCompMap.set(id, { type: resType, stdResName: par || null, parent: par || null });
                        }
                    }
                } else if (c0.startsWith('_entity_poly_seq.')) {
                    const iE = cols.indexOf('_entity_poly_seq.entity_id');
                    if (iE >= 0) {
                        const counts = new Map();
                        for (const r of rows) { const e = r[iE]; if (e) counts.set(e, (counts.get(e) || 0) + 1); }
                        for (const [e, cnt] of counts) if (cnt <= 8) smallEntities.add(e);
                    }
                }
            }
        };
        extractMeta(loops);

        const wantHeavy = !!(opts && (opts.keepHeavyAtoms || opts.keepBackbone));
        const idxRecord = headerMap['_atom_site.group_PDB'] >= 0 ? headerMap['_atom_site.group_PDB'] : -1;
        const idxAtomName = headerMap['_atom_site.label_atom_id'] >= 0 ? headerMap['_atom_site.label_atom_id'] : -1;
        const idxResName = headerMap['_atom_site.label_comp_id'] >= 0 ? headerMap['_atom_site.label_comp_id'] : -1;
        const idxChain = headerMap['_atom_site.label_asym_id'] >= 0 ? headerMap['_atom_site.label_asym_id']
            : (headerMap['_atom_site.auth_asym_id'] >= 0 ? headerMap['_atom_site.auth_asym_id'] : -1);
        const idxResSeq = headerMap['_atom_site.label_seq_id'] >= 0 ? headerMap['_atom_site.label_seq_id']
            : (headerMap['_atom_site.auth_seq_id'] >= 0 ? headerMap['_atom_site.auth_seq_id'] : -1);
        const idxAuthSeq = headerMap['_atom_site.auth_seq_id'] >= 0 ? headerMap['_atom_site.auth_seq_id'] : -1;
        const idxX = headerMap['_atom_site.Cartn_x'] >= 0 ? headerMap['_atom_site.Cartn_x'] : -1;
        const idxY = headerMap['_atom_site.Cartn_y'] >= 0 ? headerMap['_atom_site.Cartn_y'] : -1;
        const idxZ = headerMap['_atom_site.Cartn_z'] >= 0 ? headerMap['_atom_site.Cartn_z'] : -1;
        const idxB = headerMap['_atom_site.B_iso_or_equiv'] >= 0 ? headerMap['_atom_site.B_iso_or_equiv'] : -1;
        const idxElement = headerMap['_atom_site.type_symbol'] >= 0 ? headerMap['_atom_site.type_symbol'] : -1;
        const idxAltId = (wantHeavy && headerMap['_atom_site.label_alt_id'] >= 0) ? headerMap['_atom_site.label_alt_id'] : -1;
        const idxModelID = modelIDKey && headerMap[modelIDKey] >= 0 ? headerMap[modelIDKey] : -1;
        const idxEntity = smallEntities.size && headerMap['_atom_site.label_entity_id'] >= 0 ? headerMap['_atom_site.label_entity_id'] : -1;

        const minReqLen = Math.max(idxX, idxY, idxZ, idxChain, idxResSeq, idxResName, idxAtomName) + 1;
        const strIdx = idxAltId >= 0
            ? [idxRecord, idxAtomName, idxResName, idxChain, idxElement, idxEntity, idxAltId]
            : [idxRecord, idxAtomName, idxResName, idxChain, idxElement, idxEntity];
        const numIdx = [idxResSeq, idxAuthSeq, idxX, idxY, idxZ, idxB, idxModelID];
        let maxWanted = -1;
        for (const w of strIdx) if (w >= 0 && w > maxWanted) maxWanted = w;
        for (const w of numIdx) if (w >= 0 && w > maxWanted) maxWanted = w;
        const dropAfter = (!wantHeavy && idxAtomName >= 0 && idxResName >= 0) ? (Math.max(idxAtomName, idxResName, idxEntity) + 1) : -1;
        const wantMask = new Uint8Array(Math.max(0, maxWanted + 1));
        for (const w of strIdx) if (w >= 0) wantMask[w] = 1;
        for (const w of numIdx) if (w >= 0) wantMask[w] = 2;

        const values = new Array(Math.max(0, maxWanted + 1));
        const numValues = new Float64Array(Math.max(0, maxWanted + 1));
        const modelMap = new Map();
        let atomSiteLoop = false, modelID = 1, curArr = null, checkedTail = !partialScan;
        let pos = atomHdrStart >= 0 ? atomHdrStart : 0;
        while (pos < textLen) {
            let eol = text.indexOf('\n', pos); if (eol < 0) eol = textLen;
            const end = (eol > pos && text.charCodeAt(eol - 1) === 13) ? eol - 1 : eol;
            const lineLen = end - pos, lineStart = pos; pos = eol + 1;
            if (lineLen >= 11 && text.charCodeAt(lineStart) === 95 && text.startsWith('_atom_site.', lineStart)) { atomSiteLoop = true; continue; }
            if (!atomSiteLoop) continue;
            if (lineLen > 0 && text.charCodeAt(lineStart) === 35) {
                atomSiteLoop = false;
                if (!checkedTail && textLen - pos > 16 && text.indexOf('\n_atom_site.', pos) < 0) {
                    checkedTail = true;
                    const tailLoops = parseLoopsLight(text.slice(pos), LOOPS_READ);
                    if (tailLoops.length) { for (const lp of tailLoops) loops.push(lp); extractMeta(tailLoops); }
                    break;
                }
                continue;
            }
            if (lineLen > 0 && text.charCodeAt(lineStart) === 59) continue;
            const nCols = readCIFAtomFast(text, lineStart, end, wantMask, values, numValues, dropAfter, idxRecord, idxAtomName, idxResName, idxEntity, smallEntities);
            if (nCols === -1 || nCols < minReqLen) continue;
            const rn = (idxResName >= 0 && idxResName < nCols) ? values[idxResName] : '';
            if (dropAfter < 0 && WATER_RES.has(rn)) continue;
            if (idxModelID >= 0 && idxModelID < nCols) {
                const mv = numValues[idxModelID];
                const nm = (mv === mv && mv) ? mv : modelID;
                if (nm !== modelID) { modelID = nm; curArr = modelMap.get(modelID) || null; }
            }
            if (!curArr) {
                curArr = modelMap.get(modelID);
                if (!curArr) { curArr = []; modelMap.set(modelID, curArr); }
            }
            let rs = 0;
            if (idxResSeq >= 0 && idxResSeq < nCols) {
                const v = numValues[idxResSeq];
                if (v === v) rs = v || 0;
                else if (idxAuthSeq >= 0 && idxAuthSeq < nCols) { const va = numValues[idxAuthSeq]; rs = (va === va) ? (va || 0) : 0; }
            }
            const atomObj = {
                record: (idxRecord >= 0 && idxRecord < nCols) ? values[idxRecord] : 'ATOM',
                atomName: (idxAtomName >= 0 && idxAtomName < nCols) ? values[idxAtomName] : '',
                resName: rn,
                chain: (idxChain >= 0 && idxChain < nCols) ? values[idxChain] : '',
                resSeq: rs,
                x: (idxX >= 0 && idxX < nCols) ? (numValues[idxX] || 0) : 0,
                y: (idxY >= 0 && idxY < nCols) ? (numValues[idxY] || 0) : 0,
                z: (idxZ >= 0 && idxZ < nCols) ? (numValues[idxZ] || 0) : 0,
                b: (idxB >= 0 && idxB < nCols) ? (numValues[idxB] || 0) : 0,
                element: (idxElement >= 0 && idxElement < nCols) ? values[idxElement] : '',
                res_name: rn, res_seq: rs,
            };
            if (idxAltId >= 0 && idxAltId < nCols) {
                const av = values[idxAltId];
                if (av && av !== '.' && av !== '?') atomObj.altLoc = av;
            }
            curArr.push(atomObj);
        }
        let models = Array.from(modelMap.keys()).sort((a, b) => a - b).map((id) => modelMap.get(id));
        return _convertWorkerModels(models, text, loops, structConn, chemCompBondMap, chemCompMap, opts);
    }

    function parseAndConvertBCIF(bytes, opts) {
        if (typeof bcifLite === 'undefined' || !bcifLite || typeof bcifLite.parseBcif !== 'function') {
            return { needMainThread: true, reason: 'no-bcif-lite' };
        }
        const wantBio = !opts || opts.biounit !== false;
        const cats = wantBio
            ? ['atom_site', 'struct_conn', 'chem_comp', 'chem_comp_bond', 'entity_poly_seq', 'pdbx_struct_assembly_gen', 'pdbx_struct_oper_list']
            : ['atom_site', 'struct_conn', 'chem_comp', 'chem_comp_bond', 'entity_poly_seq'];
        const file = bcifLite.parseBcif(bytes, { categories: cats });
        const blocks = file && file.blocks;
        let block = null;
        if (blocks && blocks.length) {
            let firstWithCat = null;
            for (let i = 0; i < blocks.length; i++) {
                const blk = blocks[i];
                if (!blk || typeof blk.getCategory !== 'function') continue;
                const as = blk.getCategory('atom_site');
                if (as) {
                    if (as.rowCount > 0) { block = blk; break; }
                    if (!firstWithCat) firstWithCat = blk;
                }
            }
            block = block || firstWithCat || blocks[0];
        }
        if (!block) return { error: 'empty' };

        const structConn = [], chemCompBondMap = new Map(), chemCompMap = new Map(), smallEntities = new Set(), loops = [];
        const scCat = block.getCategory('struct_conn');
        if (scCat && scCat.rowCount > 0) {
            const cTp = scCat.getColumn('conn_type_id');
            const cC1 = scCat.getColumn('ptnr1_label_asym_id'), cC1A = scCat.getColumn('ptnr1_auth_asym_id');
            const cS1 = scCat.getColumn('ptnr1_label_seq_id'), cS1A = scCat.getColumn('ptnr1_auth_seq_id');
            const cA1 = scCat.getColumn('ptnr1_label_atom_id');
            const cC2 = scCat.getColumn('ptnr2_label_asym_id'), cC2A = scCat.getColumn('ptnr2_auth_asym_id');
            const cS2 = scCat.getColumn('ptnr2_label_seq_id'), cS2A = scCat.getColumn('ptnr2_auth_seq_id');
            const cA2 = scCat.getColumn('ptnr2_label_atom_id');
            const pickS = (r, a, b) => (a && a.valueKind(r) === 0 && a.str(r)) || (b && b.valueKind(r) === 0 && b.str(r)) || '';
            const pickN = (r, a, b) => (a && a.valueKind(r) === 0) ? a.int(r) : ((b && b.valueKind(r) === 0) ? b.int(r) : NaN);
            for (let r = 0; r < scCat.rowCount; r++) {
                const tp = (cTp ? cTp.str(r) : '').toLowerCase();
                if (tp !== 'covale' && tp !== 'disulf') continue;
                const ch1 = pickS(r, cC1, cC1A), ch2 = pickS(r, cC2, cC2A);
                const seq1 = pickN(r, cS1, cS1A), seq2 = pickN(r, cS2, cS2A);
                const atom1 = cA1 ? cA1.str(r) : '', atom2 = cA2 ? cA2.str(r) : '';
                if (ch1 && ch2 && !isNaN(seq1) && !isNaN(seq2)) {
                    structConn.push({ type: tp, ch1, seq1, atom1, ch2, seq2, atom2 });
                }
            }
        }
        const ccbCat = block.getCategory('chem_comp_bond');
        if (ccbCat && ccbCat.rowCount > 0) {
            const cC = ccbCat.getColumn('comp_id'), cA = ccbCat.getColumn('atom_id_1'), cB = ccbCat.getColumn('atom_id_2');
            if (cC && cA && cB) {
                for (let r = 0; r < ccbCat.rowCount; r++) {
                    const cid = cC.str(r), a1 = cA.str(r), a2 = cB.str(r);
                    if (!cid || !a1 || !a2) continue;
                    let arr = chemCompBondMap.get(cid);
                    if (!arr) { arr = []; chemCompBondMap.set(cid, arr); }
                    arr.push([a1, a2]);
                }
            }
        }
        const ccCat = block.getCategory('chem_comp');
        if (ccCat && ccCat.rowCount > 0) {
            const cId = ccCat.getColumn('id'), cTp = ccCat.getColumn('type'), cPar = ccCat.getColumn('mon_nstd_parent_comp_id');
            if (cId) {
                for (let r = 0; r < ccCat.rowCount; r++) {
                    const id = cId.str(r), tp = (cTp ? cTp.str(r) : '').toUpperCase();
                    const par = (cPar && cPar.valueKind(r) === 0) ? cPar.str(r) : '';
                    if (!id) continue;
                    let resType = null;
                    if (tp.includes('PEPTIDE')) resType = 'P';
                    else if (tp.includes('DNA')) resType = 'D';
                    else if (tp.includes('RNA')) resType = 'R';
                    if (resType || par) chemCompMap.set(id, { type: resType, stdResName: par || null, parent: par || null });
                }
            }
        }
        const epsCat = block.getCategory('entity_poly_seq');
        if (epsCat && epsCat.rowCount > 0) {
            const cE = epsCat.getColumn('entity_id');
            if (cE) {
                const counts = new Map();
                for (let r = 0; r < epsCat.rowCount; r++) {
                    const e = cE.str(r);
                    if (e) counts.set(e, (counts.get(e) || 0) + 1);
                }
                for (const [e, cnt] of counts) if (cnt <= 8) smallEntities.add(e);
            }
        }
        if (wantBio) {
            const addBio = (cat, prefix) => {
                if (!cat || !cat.rowCount || !cat.columnNames.length) return;
                const names = cat.columnNames;
                const cols = names.map((nm) => prefix + nm);
                const colObjs = names.map((nm) => cat.getColumn(nm));
                const rows = new Array(cat.rowCount);
                for (let r = 0; r < cat.rowCount; r++) {
                    const row = new Array(names.length);
                    for (let c = 0; c < names.length; c++) {
                        const co = colObjs[c];
                        row[c] = (co && co.valueKind(r) === 0) ? co.str(r) : '';
                    }
                    rows[r] = row;
                }
                loops.push([cols, rows]);
            };
            addBio(block.getCategory('pdbx_struct_assembly_gen'), '_pdbx_struct_assembly_gen.');
            addBio(block.getCategory('pdbx_struct_oper_list'), '_pdbx_struct_oper_list.');
        }

        const atomSite = block.getCategory('atom_site');
        if (!atomSite || !atomSite.rowCount) return { error: 'empty' };
        const wantHeavy = !!(opts && (opts.keepHeavyAtoms || opts.keepBackbone));
        const rowCount = atomSite.rowCount;
        const cRec = atomSite.getColumn('group_PDB'), cAtom = atomSite.getColumn('label_atom_id');
        const cRes = atomSite.getColumn('label_comp_id');
        const cCh = atomSite.getColumn('label_asym_id') || atomSite.getColumn('auth_asym_id');
        const cSeq = atomSite.getColumn('label_seq_id') || atomSite.getColumn('auth_seq_id');
        const cAuthSeq = atomSite.getColumn('auth_seq_id');
        const cX = atomSite.getColumn('Cartn_x'), cY = atomSite.getColumn('Cartn_y'), cZ = atomSite.getColumn('Cartn_z');
        const cB = atomSite.getColumn('B_iso_or_equiv'), cEl = atomSite.getColumn('type_symbol');
        const cAlt = wantHeavy ? atomSite.getColumn('label_alt_id') : null;
        const cMod = atomSite.getColumn('pdbx_PDB_model_num') || atomSite.getColumn('model_no');
        const cEnt = smallEntities.size ? atomSite.getColumn('label_entity_id') : null;

        if (!cX || !cY || !cZ) {
            return { error: 'BinaryCIF atom_site is missing required Cartn_x/y/z coordinate column' };
        }
        const getDict = (col) => (col && typeof col.toStringDictionary === 'function') ? col.toStringDictionary() : null;
        const dRec = getDict(cRec), dAtom = getDict(cAtom), dRes = getDict(cRes);
        const dCh = getDict(cCh), dEl = getDict(cEl), dAlt = getDict(cAlt), dEnt = getDict(cEnt);
        const xArr = cX.toFloat32Array(true), yArr = cY.toFloat32Array(true), zArr = cZ.toFloat32Array(true);
        const xMask = cX.hasMask ? cX.mask() : null;
        const yMask = cY.hasMask ? cY.mask() : null;
        const zMask = cZ.hasMask ? cZ.mask() : null;
        const bArr = cB ? cB.toFloat32Array(true) : null, bMask = (cB && cB.hasMask) ? cB.mask() : null;
        const seqArr = cSeq ? cSeq.toInt32Array() : null, seqMask = (cSeq && cSeq.hasMask) ? cSeq.mask() : null;
        const authSeqArr = (cAuthSeq && cAuthSeq !== cSeq) ? cAuthSeq.toInt32Array() : null;
        const authSeqMask = (cAuthSeq && cAuthSeq !== cSeq && cAuthSeq.hasMask) ? cAuthSeq.mask() : null;
        const modArr = cMod ? cMod.toInt32Array() : null, modMask = (cMod && cMod.hasMask) ? cMod.mask() : null;

        let atomTags = null, resTags = null, entTags = null;
        if (dAtom) {
            atomTags = new Uint8Array(dAtom.values.length);
            for (let i = 0; i < dAtom.values.length; i++) {
                const v = dAtom.values[i];
                if (v === 'N') atomTags[i] = 1;
                else if (v === 'C' || v === 'O' || v === 'OXT') atomTags[i] = 2;
            }
        }
        if (dRes) {
            resTags = new Uint8Array(dRes.values.length);
            for (let i = 0; i < dRes.values.length; i++) {
                const v = dRes.values[i];
                if (v === 'HOH') resTags[i] = 1;
                else if (v === 'PRO') resTags[i] = 2;
                else if (STD_AA.has(v)) resTags[i] = 3;
            }
        }
        if (dEnt) {
            entTags = new Uint8Array(dEnt.values.length);
            for (let i = 0; i < dEnt.values.length; i++) if (smallEntities.has(dEnt.values[i])) entTags[i] = 1;
        }

        const modelMap = new Map();
        let modelID = 1, curArr = null;
        for (let i = 0; i < rowCount; i++) {
            if ((xMask && xMask[i] !== 0) || (yMask && yMask[i] !== 0) || (zMask && zMask[i] !== 0)) continue;
            const xv = xArr[i], yv = yArr[i], zv = zArr[i];
            if (!Number.isFinite(xv) || !Number.isFinite(yv) || !Number.isFinite(zv)) continue;
            const rTag = resTags ? resTags[dRes.indices[i]] : 0;
            const rnFallback = rTag ? '' : (dRes ? dRes.values[dRes.indices[i]] : (cRes ? cRes.str(i) : ''));
            if (rTag === 1 || rnFallback === 'HOH') continue;
            const rStdTag = rTag || (rnFallback === 'PRO' ? 2 : (STD_AA.has(rnFallback) ? 3 : 0));
            if (!wantHeavy && rStdTag >= 2 && cAtom) {
                const aTag = atomTags ? atomTags[dAtom.indices[i]] : (() => {
                    const an = cAtom.str(i);
                    return an === 'N' ? 1 : ((an === 'C' || an === 'O' || an === 'OXT') ? 2 : 0);
                })();
                if ((aTag === 1 && rStdTag !== 2) || aTag === 2) {
                    const keepSmall = cEnt && smallEntities.size > 0 && (entTags ? entTags[dEnt.indices[i]] : smallEntities.has(cEnt.str(i)));
                    if (!keepSmall) continue;
                }
            }
            if (modArr && (!modMask || modMask[i] === 0)) {
                const nm = modArr[i] | 0;
                if (nm !== 0 && nm !== modelID) { modelID = nm; curArr = modelMap.get(modelID) || null; }
            }
            if (!curArr) {
                curArr = modelMap.get(modelID);
                if (!curArr) { curArr = []; modelMap.set(modelID, curArr); }
            }
            const rn = rTag ? dRes.values[dRes.indices[i]] : rnFallback;
            let rs = 0;
            if (seqArr) {
                if (!seqMask || seqMask[i] === 0) rs = seqArr[i] | 0;
                else if (authSeqArr && (!authSeqMask || authSeqMask[i] === 0)) rs = authSeqArr[i] | 0;
            }
            const rec = dRec ? (dRec.values[dRec.indices[i]] || 'ATOM') : (cRec ? (cRec.str(i) || 'ATOM') : 'ATOM');
            const an = dAtom ? dAtom.values[dAtom.indices[i]] : (cAtom ? cAtom.str(i) : '');
            const ch = dCh ? dCh.values[dCh.indices[i]] : (cCh ? cCh.str(i) : '');
            const el = dEl ? dEl.values[dEl.indices[i]] : (cEl ? cEl.str(i) : '');
            const bv = bArr ? ((!bMask || bMask[i] === 0) ? (Number.isFinite(bArr[i]) ? bArr[i] : 0) : 0) : 0;
            const atomObj = {
                record: rec, atomName: an, resName: rn, chain: ch, resSeq: rs,
                x: xv, y: yv, z: zv,
                b: bv, element: el, res_name: rn, res_seq: rs,
            };
            if (cAlt) {
                const av = dAlt ? dAlt.values[dAlt.indices[i]] : cAlt.str(i);
                if (av && av !== '.' && av !== '?') atomObj.altLoc = av;
            }
            curArr.push(atomObj);
        }
        const models = Array.from(modelMap.keys()).sort((a, b) => a - b).map((id) => modelMap.get(id));
        return _convertWorkerModels(models, '', loops, structConn, chemCompBondMap, chemCompMap, opts);
    }

    function _convertWorkerModels(models, text, loops, structConn, chemCompBondMap, chemCompMap, opts) {
        if (!models.length) return { error: 'empty' };
        if (!opts || opts.biounit !== false) {
            const ops = extractBiounit(text, loops);
            if (ops && ops.length) models = models.map((m) => applyBiounit(m, ops));
        }

        const wantHeavy = !!(opts && (opts.keepHeavyAtoms || opts.keepBackbone));
        const isHeavyAtom = (a) => {
            const el = (a.element || '').trim().toUpperCase();
            if (el) return el !== 'H' && el !== 'D';
            const nm = a.atomName || '';
            return !(/^H\d*$|^H[A-Z0-9]+$/.test(nm) || /^[0-9]+[HD]/.test(nm));
        };
        const primaryAltOf = (atoms) => {
            let best = null;
            for (let i = 0; i < atoms.length; i++) {
                const alt = atoms[i].altLoc;
                if (alt && alt !== '.' && alt !== '?' && alt !== ' ') {
                    if (best === null || alt < best) best = alt;
                }
            }
            return best;
        };

        const packedFrames = [];
        const transferSet = new Set();
        const addTransfer = (ta) => { if (ta && ta.buffer && ta.byteLength > 0) transferSet.add(ta.buffer); };

        for (let mi = 0; mi < models.length; mi++) {
            const atoms = models[mi];
            const resMap = new Map();
            for (let i = 0; i < atoms.length; i++) {
                const a = atoms[i];
                if (WATER_RES.has(a.resName)) continue;
                const key = a.chain + ':' + a.resSeq + ':' + a.resName;
                let res = resMap.get(key);
                if (!res) {
                    res = {
                        key, chain: a.chain, resSeq: a.resSeq, resName: a.resName,
                        record: a.record, atoms: [], hasCA: false, caAtom: null,
                        hasC4: false, c4Atom: null, isLigand: false,
                    };
                    resMap.set(key, res);
                }
                res.atoms.push(a);
                if (a.atomName === 'CA' && !res.hasCA) { res.hasCA = true; res.caAtom = a; }
                const pName = a.atomName.includes('*') ? a.atomName.replace(/\*/g, "'") : a.atomName;
                if (pName === "C4'" && !res.hasC4) { res.hasC4 = true; res.c4Atom = a; }
            }
            const firstAt = new Map();
            const allResRaw = Array.from(resMap.values());
            for (let i = 0; i < allResRaw.length; i++) if (!firstAt.has(allResRaw[i].chain)) firstAt.set(allResRaw[i].chain, i);
            const allResidues = allResRaw.sort((a, b) => {
                if (a.chain !== b.chain) return firstAt.get(a.chain) - firstAt.get(b.chain);
                return a.resSeq - b.resSeq;
            });
            // Chain nucleic sugar vote matching resolveChainNucleicTypes / nucleicSugarVote
            const resChainSeqIdx = new Map();
            for (const r of allResidues) {
                const k = r.chain + '\u0000' + r.resSeq;
                let lst = resChainSeqIdx.get(k); if (!lst) { lst = []; resChainSeqIdx.set(k, lst); }
                lst.push(r);
            }
            const nucSugarVote = (rn, r) => {
                if (rn === 'T' || rn === 'DI' || rn.startsWith('D')) return 'D';
                if (rn === 'U' || rn.startsWith('R')) return 'R';
                for (let i = 0; i < r.atoms.length; i++) {
                    const an = r.atoms[i].atomName;
                    if (RIBOSE_2OH.has(an)) return 'R';
                    if (DEOXY_2H.has(an)) return 'D';
                }
                return null;
            };
            const chainSugar = new Map();
            for (const r of allResidues) {
                if (!NUC_SET.has(r.resName)) continue;
                const vote = nucSugarVote(r.resName, r);
                if (!vote) continue;
                let s = chainSugar.get(r.chain);
                if (!s) { s = { D: 0, R: 0 }; chainSugar.set(r.chain, s); }
                s[vote]++;
            }
            const resolvedChainNuc = new Map();
            for (const [ch, s] of chainSugar) resolvedChainNuc.set(ch, s.D > s.R ? 'D' : 'R');

            const isResConn = (r, type) => {
                const cutoffSq = (type === 'P') ? 25.0 : 56.25;
                const bb = (type === 'P')
                    ? (r.caAtom || r.atoms.find((a) => a.atomName === 'CA'))
                    : (r.c4Atom || r.atoms.find((a) => a.atomName === "C4'" || a.atomName === 'C4*'));
                if (!bb) return false;
                const rSeq = r.resSeq, ch = r.chain;
                let cands;
                if (Number.isInteger(rSeq)) {
                    cands = [];
                    for (const d of [-2, -1, 1, 2]) {
                        const lst = resChainSeqIdx.get(ch + '\u0000' + (rSeq + d));
                        if (lst) for (const nr of lst) cands.push(nr);
                    }
                } else cands = allResidues;
                for (const nb of cands) {
                    if (!nb || nb.chain !== ch) continue;
                    const diff = Math.abs(nb.resSeq - rSeq);
                    if (diff > 2 || diff === 0) continue;
                    const nbb = (type === 'P')
                        ? (nb.caAtom || nb.atoms.find((a) => a.atomName === 'CA'))
                        : (nb.c4Atom || nb.atoms.find((a) => a.atomName === "C4'" || a.atomName === 'C4*'));
                    if (!nbb) continue;
                    const dx = nbb.x - bb.x, dy = nbb.y - bb.y, dz = nbb.z - bb.z;
                    if (dx * dx + dy * dy + dz * dz < cutoffSq) return true;
                }
                return false;
            };
            const hasAtomAny = (r, a1, a2) => {
                for (let i = 0; i < r.atoms.length; i++) {
                    const an = r.atoms[i].atomName;
                    if (an === a1 || (a2 && an === a2)) return true;
                }
                return false;
            };
            const isRealAA = (r) => {
                if (STD_AA.has(r.resName)) return true;
                const mod = MOD_MAP[r.resName];
                if (mod && mod[0] === 'P') return isResConn(r, 'P');
                const cc = chemCompMap.get(r.resName);
                if (cc && cc.type === 'P' && cc.parent && STD_AA.has(cc.parent)) return isResConn(r, 'P');
                if (hasAtomAny(r, 'N') && hasAtomAny(r, 'CA') && hasAtomAny(r, 'C')) return isResConn(r, 'P');
                return false;
            };
            const isNuc = (r) => {
                if (NUC_SET.has(r.resName)) {
                    const vote = nucSugarVote(r.resName, r);
                    if (vote) return vote;
                    return resolvedChainNuc.get(r.chain) || 'R';
                }
                const mod = MOD_MAP[r.resName];
                if (mod && (mod[0] === 'D' || mod[0] === 'R')) return isResConn(r, mod[0]) ? mod[0] : null;
                const cc = chemCompMap.get(r.resName);
                if (cc && (cc.type === 'D' || cc.type === 'R') && cc.parent && NUC_SET.has(cc.parent)) {
                    return isResConn(r, cc.type) ? cc.type : null;
                }
                if (hasAtomAny(r, "C4'", 'C4*') && hasAtomAny(r, "O4'", 'O4*') && hasAtomAny(r, "C1'", 'C1*')) {
                    const nt = hasAtomAny(r, "O2'", 'O2*') ? 'R' : 'D';
                    return isResConn(r, nt) ? nt : null;
                }
                return null;
            };
            const isProt = new Uint8Array(allResidues.length);
            const protPerChain = new Map();
            for (let idx = 0; idx < allResidues.length; idx++) {
                const r = allResidues[idx];
                const yes = isRealAA(r);
                isProt[idx] = yes ? 1 : 0;
                if (yes) protPerChain.set(r.chain, (protPerChain.get(r.chain) || 0) + 1);
            }
            const shortPeptideChains = new Set();
            for (const [ch, cnt] of protPerChain) if (cnt <= 2) shortPeptideChains.add(ch);

            const coordsTmp = [], chainsTmp = [], typesTmp = [], namesTmp = [], resNumsTmp = [], elemsTmp = [], plddtTmp = [];
            const ligandIdx = [], ligChainAtoms = new Map(), scEntries = [];
            const heavyOut = wantHeavy ? { coords: [], owners: [], chains: [], chainNames: [], chainMap: new Map() } : null;
            const appendSingleHeavy = (a, ownerPos, fbChain, primAlt) => {
                if (!heavyOut || !isHeavyAtom(a)) return;
                const alt = a.altLoc;
                if (alt && alt !== '.' && alt !== '?' && alt !== ' ' && primAlt && alt !== primAlt) return;
                if (!Number.isFinite(a.x) || !Number.isFinite(a.y) || !Number.isFinite(a.z)) return;
                const ch = (a.chain !== undefined && a.chain !== '') ? String(a.chain) : String(fbChain || 'A');
                let cid = heavyOut.chainMap.get(ch);
                if (cid === undefined) { cid = heavyOut.chainNames.length; heavyOut.chainNames.push(ch); heavyOut.chainMap.set(ch, cid); }
                heavyOut.coords.push(a.x, a.y, a.z);
                heavyOut.owners.push(ownerPos);
                heavyOut.chains.push(cid);
            };
            const appendResHeavy = (atomsList, ownerPos, fbChain) => {
                if (!heavyOut || !atomsList || !atomsList.length) return;
                const pAlt = primaryAltOf(atomsList);
                for (let ai = 0; ai < atomsList.length; ai++) appendSingleHeavy(atomsList[ai], ownerPos, fbChain, pAlt);
            };
            const wantPolyIds = structConn.length > 0;
            const atomIdToIdx = new Map(), chainSeqToIndices = new Map();
            let validBCount = 0;
            const addB = (b) => { plddtTmp.push(b); if (b > 0) validBCount++; };

            for (let rIdx = 0; rIdx < allResidues.length; rIdx++) {
                const r = allResidues[rIdx];
                const isProtFlag = !!isProt[rIdx];
                const aa = isProtFlag && !(shortPeptideChains.has(r.chain)
                    && hasAtomAny(r, 'N') && hasAtomAny(r, 'C') && hasAtomAny(r, 'O'));
                const nt = isProtFlag ? null : isNuc(r);
                if (aa) {
                    const ca = r.caAtom || r.atoms.find((a) => a.atomName === 'CA');
                    if (ca) {
                        const idx = resNumsTmp.length;
                        coordsTmp.push(ca.x, ca.y, ca.z);
                        chainsTmp.push(ca.chain); typesTmp.push(0);
                        namesTmp.push(ca.resName); resNumsTmp.push(ca.resSeq);
                        elemsTmp.push(''); addB(ca.b);
                        if (wantPolyIds) {
                            atomIdToIdx.set(ca.chain + ':' + ca.resSeq + ':' + ca.atomName, idx);
                            // ...and by residue, because a link names a SIDE-CHAIN
                            // atom (SG, NZ) and the residue's one position is its
                            // CA: the main thread resolves such an end through CA
                            // and keeps the atom name, and so does this now.
                            const csk = ca.chain + ':' + ca.resSeq;
                            let cs = chainSeqToIndices.get(csk); if (!cs) { cs = []; chainSeqToIndices.set(csk, cs); }
                            cs.push(idx);
                        }
                        scEntries.push({ pos: idx, residue: r, nucleic: false });
                        if (heavyOut) appendResHeavy(r.atoms, idx, ca.chain);
                    }
                    continue;
                } else if (nt) {
                    const c4 = r.c4Atom || r.atoms.find((a) => a.atomName === "C4'" || a.atomName === 'C4*');
                    if (c4) {
                        const idx = resNumsTmp.length;
                        coordsTmp.push(c4.x, c4.y, c4.z);
                        chainsTmp.push(c4.chain); typesTmp.push(nt === 'D' ? 1 : 2);
                        namesTmp.push(c4.resName); resNumsTmp.push(c4.resSeq);
                        elemsTmp.push(''); addB(c4.b);
                        if (wantPolyIds) atomIdToIdx.set(c4.chain + ':' + c4.resSeq + ':' + primed(c4.atomName), idx);
                        scEntries.push({ pos: idx, residue: r, nucleic: true });
                        if (heavyOut) appendResHeavy(r.atoms, idx, c4.chain);
                    }
                    continue;
                }
                const list = [];
                const ligAlt = heavyOut ? primaryAltOf(r.atoms) : null;
                for (let ai = 0; ai < r.atoms.length; ai++) {
                    const a = r.atoms[ai];
                    const el = (a.element || '').toUpperCase();
                    const isH = el ? (el === 'H' || el === 'D') : (/^H\d*$|^H[A-Z0-9]+$/.test(a.atomName || '') || /^[0-9]+[HD]/.test(a.atomName || ''));
                    if (isH) continue;
                    const idx = resNumsTmp.length;
                    coordsTmp.push(a.x, a.y, a.z);
                    chainsTmp.push(a.chain); typesTmp.push(3);
                    namesTmp.push(a.resName); resNumsTmp.push(a.resSeq);
                    elemsTmp.push(a.element || ''); addB(a.b);
                    if (heavyOut) appendSingleHeavy(a, idx, a.chain, ligAlt);
                    ligandIdx.push(idx);
                    atomIdToIdx.set(a.chain + ':' + a.resSeq + ':' + a.atomName, idx);
                    const csk = a.chain + ':' + a.resSeq;
                    let cs = chainSeqToIndices.get(csk); if (!cs) { cs = []; chainSeqToIndices.set(csk, cs); }
                    cs.push(idx);
                    list.push({ atom: a, index: idx });
                }
                if (list.length) {
                    const ck = r.chain + ':' + r.resSeq;
                    let arr = ligChainAtoms.get(ck); if (!arr) { arr = []; ligChainAtoms.set(ck, arr); }
                    for (const it of list) arr.push(it);
                }
            }

            // Build ligand bonds
            const bondsList = [];
            const bondSet = new Set();
            const pushBond = (i1, i2) => {
                const a = i1 < i2 ? i1 : i2, b = i1 < i2 ? i2 : i1;
                const k = a + ':' + b;
                if (!bondSet.has(k)) { bondSet.add(k); bondsList.push(a, b); }
            };
            const ligSet = new Set(ligandIdx);
            const ligByRes = new Map();
            for (const idx of ligandIdx) {
                const rk = chainsTmp[idx] + ':' + resNumsTmp[idx] + ':' + namesTmp[idx];
                let arr = ligByRes.get(rk); if (!arr) { arr = []; ligByRes.set(rk, arr); }
                arr.push(idx);
            }
            for (const indices of ligByRes.values()) {
                // NOT FOR A COMPONENT THE DICTIONARY DESCRIBES. Its bonds come
                // from _chem_comp_bond below, and the renderer fills by distance
                // only a ligand that list leaves partly undescribed - which is
                // all the main thread's frame carries too. Guessing here as well
                // added bonds the dictionary does not have: 4HHB's carboxylate
                // O1A-O2A at 1.54 A.
                if (chemCompBondMap.has(namesTmp[indices[0]])) continue;
                for (let a = 0; a < indices.length; a++) {
                    const ia = indices[a], ax = coordsTmp[ia * 3], ay = coordsTmp[ia * 3 + 1], az = coordsTmp[ia * 3 + 2];
                    const ea = (elemsTmp[ia] || '').toUpperCase();
                    for (let b = a + 1; b < indices.length; b++) {
                        const ib = indices[b], eb = (elemsTmp[ib] || '').toUpperCase();
                        if (METALS.has(ea) || METALS.has(eb)) continue;
                        const pair = ea && eb ? (ea < eb ? ea + '-' + eb : eb + '-' + ea) : '';
                        const lim = (pair && BOND_PAIRS[pair]) || 2.0;
                        const dx = ax - coordsTmp[ib * 3], dy = ay - coordsTmp[ib * 3 + 1], dz = az - coordsTmp[ib * 3 + 2];
                        if (dx * dx + dy * dy + dz * dz < lim * lim) pushBond(ia, ib);
                    }
                }
            }
            if (chemCompBondMap.size > 0) {
                for (const [ck, items] of ligChainAtoms) {
                    const rName = items[0].atom.resName;
                    const cBonds = chemCompBondMap.get(rName);
                    if (!cBonds) continue;
                    const byAtom = new Map();
                    for (const it of items) {
                        const n = it.atom.atomName;
                        if (!byAtom.has(n)) byAtom.set(n, it.index);
                    }
                    // EVERY BOND THE DICTIONARY NAMES, metals included: a haem's
                    // Fe-N bonds are part of the component, and the main thread
                    // keeps them. Skipping them left the haem only partly
                    // described, so the renderer filled it by distance instead -
                    // no Fe-N (2.0-2.2 A, past the pair limit) and a carboxylate
                    // O-O at 1.54 A that is no bond at all. Coordination between
                    // RESIDUES is `metalc`, which neither thread reads.
                    for (const [n1, n2] of cBonds) {
                        const i1 = byAtom.get(n1), i2 = byAtom.get(n2);
                        if (i1 !== undefined && i2 !== undefined) pushBond(i1, i2);
                    }
                }
            }
            // Inter-residue peptide-like covalent links along short non-poly chains
            for (let i = 0; i < ligandIdx.length; i++) {
                const ia = ligandIdx[i], ea = (elemsTmp[ia] || '').toUpperCase();
                if (METALS.has(ea)) continue;
                const ca = chainsTmp[ia], ra = resNumsTmp[ia];
                const ax = coordsTmp[ia * 3], ay = coordsTmp[ia * 3 + 1], az = coordsTmp[ia * 3 + 2];
                for (let j = i + 1; j < ligandIdx.length; j++) {
                    const ib = ligandIdx[j];
                    if (chainsTmp[ib] !== ca || resNumsTmp[ib] === ra || Math.abs(resNumsTmp[ib] - ra) > 2) continue;
                    const eb = (elemsTmp[ib] || '').toUpperCase();
                    if (METALS.has(eb)) continue;
                    const dx = ax - coordsTmp[ib * 3], dy = ay - coordsTmp[ib * 3 + 1], dz = az - coordsTmp[ib * 3 + 2];
                    const pair = ea && eb ? (ea < eb ? ea + '-' + eb : eb + '-' + ea) : '';
                    const lim = (pair && BOND_PAIRS[pair]) || 1.9;
                    if (dx * dx + dy * dy + dz * dz < lim * lim) pushBond(ia, ib);
                }
            }

            const covalentLinks = [];
            if (structConn.length) {
                for (const sc of structConn) {
                    if (sc.type === 'disulf') continue; // a residue pair, drawn by the disulfide rule, as on the main thread
                    const k1 = sc.atom1 ? (sc.ch1 + ':' + sc.seq1 + ':' + sc.atom1) : null;
                    const k2 = sc.atom2 ? (sc.ch2 + ':' + sc.seq2 + ':' + sc.atom2) : null;
                    let idx1 = k1 ? atomIdToIdx.get(k1) : undefined;
                    let idx2 = k2 ? atomIdToIdx.get(k2) : undefined;
                    if (idx1 === undefined) { const l1 = chainSeqToIndices.get(sc.ch1 + ':' + sc.seq1); if (l1 && l1.length === 1) idx1 = l1[0]; }
                    if (idx2 === undefined) { const l2 = chainSeqToIndices.get(sc.ch2 + ':' + sc.seq2); if (l2 && l2.length === 1) idx2 = l2[0]; }
                    if (idx1 !== undefined && idx2 !== undefined && idx1 !== idx2) {
                        const l1 = ligSet.has(idx1), l2 = ligSet.has(idx2);
                        if (l1 && l2) {
                            const e1 = (elemsTmp[idx1] || '').toUpperCase(), e2 = (elemsTmp[idx2] || '').toUpperCase();
                            if (!METALS.has(e1) && !METALS.has(e2)) pushBond(idx1, idx2);
                        } else if (!l1 || !l2) {
                            let pa = idx1, pb = idx2, na = l1 ? null : (sc.atom1 || null), nb = l2 ? null : (sc.atom2 || null);
                            if (pa > pb) { const tp = pa; pa = pb; pb = tp; const tn = na; na = nb; nb = tn; }
                            covalentLinks.push([pa, pb, na, nb]);
                        }
                    }
                }
            }

            const n = resNumsTmp.length;
            const coordsFlat = new Float64Array(coordsTmp);
            const resNums = new Int32Array(resNumsTmp);
            const typeCodes = new Uint8Array(typesTmp);
            const plddts = validBCount > 0 ? new Float32Array(plddtTmp) : null;
            const packDict = (arr) => {
                const map = new Map(), dict = [];
                const idx = new Uint32Array(arr.length);
                for (let i = 0; i < arr.length; i++) {
                    const s = arr[i];
                    let id = map.get(s);
                    if (id === undefined) { id = dict.length; dict.push(s); map.set(s, id); }
                    idx[i] = id;
                }
                const outIdx = dict.length <= 65535 ? new Uint16Array(idx) : idx;
                return { idx: outIdx, dict };
            };
            const chP = packDict(chainsTmp), nmP = packDict(namesTmp), elP = packDict(elemsTmp);
            const bondsFlat = bondsList.length ? new Int32Array(bondsList) : null;
            const sidechains = buildSidechainsPacked(coordsFlat, n, scEntries);
            let keptCov = null;
            if (covalentLinks.length) {
                const qPos = new Set();
                for (let li = 0; li < covalentLinks.length; li++) {
                    const lk = covalentLinks[li];
                    if (lk[2]) qPos.add(lk[0]); if (lk[3]) qPos.add(lk[1]);
                }
                const known = new Set();
                if (sidechains && qPos.size > 0) {
                    for (let k = 0; k < sidechains.pos.length; k++) {
                        const p = sidechains.pos[k];
                        if (qPos.has(p)) known.add(p + ':' + sidechains.names[k]);
                    }
                }
                keptCov = covalentLinks.filter(([a, b, na, nb]) => (!na || known.has(a + ':' + na)) && (!nb || known.has(b + ':' + nb)));
            }

            let heavyAtoms = null;
            if (heavyOut && heavyOut.owners.length > 0) {
                const HeavyChainArr = (heavyOut.chainNames && heavyOut.chainNames.length > 65535)
                    ? Uint32Array : Uint16Array;
                heavyAtoms = {
                    coords: new Float32Array(heavyOut.coords),
                    owners: new Int32Array(heavyOut.owners),
                    chains: new HeavyChainArr(heavyOut.chains),
                    chainNames: heavyOut.chainNames,
                };
            }

            addTransfer(coordsFlat); addTransfer(resNums); addTransfer(typeCodes);
            addTransfer(plddts); addTransfer(chP.idx); addTransfer(nmP.idx); addTransfer(elP.idx);
            addTransfer(bondsFlat);
            if (sidechains) {
                addTransfer(sidechains.pos); addTransfer(sidechains.frameOf); addTransfer(sidechains.coef);
                addTransfer(sidechains.bonds); addTransfer(sidechains.toBackbone); addTransfer(sidechains.onBackbone);
            }
            if (heavyAtoms) {
                addTransfer(heavyAtoms.coords); addTransfer(heavyAtoms.owners); addTransfer(heavyAtoms.chains);
            }
            packedFrames.push({
                n, coordsFlat, resNums, typeCodes, plddts,
                chainIdx: chP.idx, chainDict: chP.dict,
                nameIdx: nmP.idx, nameDict: nmP.dict,
                elemIdx: elP.idx, elemDict: elP.dict,
                bondsFlat, sidechains, heavyAtoms, covalentLinks: keptCov && keptCov.length ? keptCov : null,
            });
        }
        return { frames: packedFrames, transfers: Array.from(transferSet) };
    }

    function computeGeometryBatch(coordsF32, n) {
        const frames = new Float32Array(n * 9);
        const cx = new Float32Array(4);
        let sx = 0, sy = 0, sz = 0;
        for (let i = 0; i < n; i++) {
            const o = i * 3;
            sx += coordsF32[o]; sy += coordsF32[o + 1]; sz += coordsF32[o + 2];
        }
        const invN = n > 0 ? 1 / n : 1;
        const mx = sx * invN, my = sy * invN, mz = sz * invN;
        let maxR2 = 0;
        for (let i = 0; i < n; i++) {
            const o = i * 3;
            const dx = coordsF32[o] - mx, dy = coordsF32[o + 1] - my, dz = coordsF32[o + 2] - mz;
            const d2 = dx * dx + dy * dy + dz * dz;
            if (d2 > maxR2) maxR2 = d2;
            const tx = (i + 1 < n ? coordsF32[o + 3] : coordsF32[o]) - (i > 0 ? coordsF32[o - 3] : coordsF32[o]);
            const ty = (i + 1 < n ? coordsF32[o + 4] : coordsF32[o + 1]) - (i > 0 ? coordsF32[o - 2] : coordsF32[o + 1]);
            const tz = (i + 1 < n ? coordsF32[o + 5] : coordsF32[o + 2]) - (i > 0 ? coordsF32[o - 1] : coordsF32[o + 2]);
            const tl = Math.hypot(tx, ty, tz) || 1;
            const ux = tx / tl, uy = ty / tl, uz = tz / tl;
            let nx = -uy, ny = ux, nz = 0;
            const nl = Math.hypot(nx, ny, nz);
            if (nl < 1e-5) { nx = 0; ny = 1; nz = 0; } else { nx /= nl; ny /= nl; }
            const f = i * 9;
            frames[f] = ux; frames[f + 1] = uy; frames[f + 2] = uz;
            frames[f + 3] = nx; frames[f + 4] = ny; frames[f + 5] = nz;
            frames[f + 6] = uy * nz - uz * ny; frames[f + 7] = uz * nx - ux * nz; frames[f + 8] = ux * ny - uy * nx;
        }
        cx[0] = mx; cx[1] = my; cx[2] = mz; cx[3] = Math.sqrt(maxR2);
        return { n, frames, summary: cx, transfers: [coordsF32.buffer, frames.buffer, cx.buffer] };
    }

    const WEIGHT_CACHE = new Map();
    const MAX_WEIGHT_CACHE = 4;
    function cacheWeights(key, val) {
        if (WEIGHT_CACHE.has(key)) WEIGHT_CACHE.delete(key);
        WEIGHT_CACHE.set(key, val);
        while (WEIGHT_CACHE.size > MAX_WEIGHT_CACHE) {
            WEIGHT_CACHE.delete(WEIGHT_CACHE.keys().next().value);
        }
    }

    self.onmessage = function (ev) {
        const msg = ev.data || {};
        const id = msg.id;
        try {
            if (msg.cmd === 'ping') {
                self.postMessage({ id, ok: true });
                return;
            }
            if (msg.cmd === 'buildSurface') {
                if (typeof surfaceMesher === 'undefined' || !surfaceMesher || typeof surfaceMesher.buildGaussianSurface !== 'function') {
                    self.postMessage({ id, ok: true, needMainThread: true, reason: 'no-surface-mesher' });
                    return;
                }
                const mesh = surfaceMesher.buildGaussianSurface(msg.atomData, msg.opts);
                if (!mesh) {
                    self.postMessage({ id, ok: true, mesh: null, transferBytes: 0 });
                    return;
                }
                const tfs = [mesh.positions.buffer, mesh.normalsOct.buffer, mesh.enclosure.buffer, mesh.resIds.buffer, mesh.indices.buffer];
                let transferBytes = 0;
                for (let i = 0; i < tfs.length; i++) transferBytes += tfs[i].byteLength;
                self.postMessage({ id, ok: true, mesh, transferBytes }, tfs);
                return;
            }
            if (msg.cmd === 'buildIsosurface') {
                if (typeof surfaceMesher === 'undefined' || !surfaceMesher || typeof surfaceMesher.buildScalarFieldIsosurface !== 'function') {
                    self.postMessage({ id, ok: true, needMainThread: true, reason: 'no-surface-mesher' });
                    return;
                }
                const mesh = surfaceMesher.buildScalarFieldIsosurface(msg.fieldSpec, msg.opts);
                if (!mesh) {
                    self.postMessage({ id, ok: true, mesh: null, transferBytes: 0 });
                    return;
                }
                const tfs = [mesh.positions.buffer, mesh.normalsOct.buffer, mesh.enclosure.buffer, mesh.resIds.buffer, mesh.indices.buffer];
                let transferBytes = 0;
                for (let i = 0; i < tfs.length; i++) transferBytes += tfs[i].byteLength;
                self.postMessage({ id, ok: true, mesh, transferBytes }, tfs);
                return;
            }
            if (msg.cmd === 'projectToSurface') {
                if (typeof surfaceMesher === 'undefined' || !surfaceMesher || typeof surfaceMesher.projectPointsToSurface !== 'function') {
                    self.postMessage({ id, ok: true, needMainThread: true, reason: 'no-surface-mesher' });
                    return;
                }
                const cacheKey = msg.cacheKey ? String(msg.cacheKey) : '';
                const cachedW = cacheKey ? WEIGHT_CACHE.get(cacheKey) : null;
                if (cacheKey && !cachedW && (!msg.surfPositions || !msg.cloudPositions)) {
                    self.postMessage({ id, ok: true, cacheMiss: true });
                    return;
                }
                const projOpts = Object.assign({}, msg.opts || {});
                if (cachedW) {
                    cacheWeights(cacheKey, cachedW);
                    projOpts.weights = cachedW;
                } else if (cacheKey) {
                    projOpts.returnWeights = true;
                }
                const out = surfaceMesher.projectPointsToSurface(
                    msg.surfPositions || new Float32Array((cachedW ? cachedW.vCount : 0) * 3),
                    msg.surfCentre,
                    msg.cloudPositions,
                    msg.cloudValues,
                    projOpts
                );
                if (!out || !out.values) {
                    if (cachedW && (!msg.surfPositions || !msg.cloudPositions)) {
                        self.postMessage({ id, ok: true, cacheMiss: true });
                        return;
                    }
                    self.postMessage({ id, ok: true, values: null, transferBytes: 0 });
                    return;
                }
                if (cacheKey && out.weights && !cachedW) cacheWeights(cacheKey, out.weights);
                const tfs = [out.values.buffer];
                self.postMessage({ id, ok: true, values: out.values, transferBytes: out.values.byteLength }, tfs);
                return;
            }
            if (msg.cmd === 'parseAndConvert') {
                let out;
                if (msg.bcifBytes) {
                    out = parseAndConvertBCIF(msg.bcifBytes, msg.opts);
                } else {
                    const text = msg.text || '';
                    const isCIF = /^\s*(#.*\n)*\s*data_/i.test(text.slice(0, 4096));
                    if (!isCIF) {
                        self.postMessage({ id, ok: true, needMainThread: true, reason: 'pdb' });
                        return;
                    }
                    out = parseAndConvertCIF(text, msg.opts);
                }
                if (out.needMainThread) {
                    self.postMessage({ id, ok: true, needMainThread: true, reason: out.reason || 'main-thread' });
                    return;
                }
                if (out.error) {
                    self.postMessage({ id, ok: false, error: out.error });
                    return;
                }
                let transferBytes = 0;
                for (let i = 0; i < out.transfers.length; i++) transferBytes += out.transfers[i].byteLength;
                const probe = out.transfers.length > 0 ? out.transfers[0] : null;
                self.postMessage({ id, ok: true, frames: out.frames, transferBytes }, out.transfers);
                if (probe && msg.verifyTransfer) {
                    // Emits post-transfer byteLength check (must be 0 for true Transferable handoff).
                    self.postMessage({ id: id + ':probe', zeroCopyVerified: probe.byteLength === 0, probeAfterBytes: probe.byteLength });
                }
                return;
            }
            if (msg.cmd === 'computeGeometryBatch') {
                const out = computeGeometryBatch(msg.coordsF32, msg.n | 0);
                let transferBytes = 0;
                for (let i = 0; i < out.transfers.length; i++) transferBytes += out.transfers[i].byteLength;
                const probe = out.transfers[0];
                self.postMessage({ id, ok: true, n: out.n, frames: out.frames, summary: out.summary, transferBytes }, out.transfers);
                if (probe && msg.verifyTransfer) {
                    self.postMessage({ id: id + ':probe', zeroCopyVerified: probe.byteLength === 0, probeAfterBytes: probe.byteLength });
                }
                return;
            }
            self.postMessage({ id, ok: false, error: 'unknown cmd: ' + msg.cmd });
        } catch (err) {
            const errMsg = err && err.message ? err.message : String(err);
            if (msg.cmd === 'buildSurface' || msg.cmd === 'buildIsosurface' || msg.cmd === 'projectToSurface' || (msg.cmd === 'parseAndConvert' && msg.bcifBytes)) {
                self.postMessage({ id, ok: false, error: errMsg });
            } else {
                self.postMessage({ id, ok: true, needMainThread: true, reason: 'worker-err:' + errMsg });
            }
        }
    };
}

function _createPy2dmolWorkerPool() {
    const TYPE_LETTERS = ['P', 'D', 'R', 'L'];
    let blobUrl = null;
    let workerBlocked = false;
    let blockedReason = '';
    let everCompleted = false;
    const workers = [];
    const taskQueue = [];
    let seq = 0;
    const stats = {
        supported: false,
        workerBlocked: false,
        blockedReason: '',
        workersCreated: 0,
        peakActiveWorkers: 0,
        activeWorkers: 0,
        dispatched: 0,
        completed: 0,
        fallbackCount: 0,
        transferredBytes: 0,
        lastZeroCopyVerified: null,
    };

    function updateSupported() {
        stats.supported = !workerBlocked
            && typeof Worker === 'function'
            && typeof Blob === 'function'
            && typeof URL === 'function'
            && typeof URL.createObjectURL === 'function';
        return stats.supported;
    }

    function ensureBlobUrl() {
        if (blobUrl) return blobUrl;
        const bcifInit = (typeof _py2dmolInitBcifLite === 'function')
            ? 'var bcifLite = (' + _py2dmolInitBcifLite.toString() + ')();\n'
            : '';
        const mesherInit = (typeof _py2dmolInitSurfaceMesher === 'function')
            ? 'var surfaceMesher = (' + _py2dmolInitSurfaceMesher.toString() + ')();\n'
            : '';
        const src = bcifInit + mesherInit + '(' + _py2dmolWorkerMain.toString() + ')();';
        const blob = new Blob([src], { type: 'application/javascript' });
        blobUrl = URL.createObjectURL(blob);
        return blobUrl;
    }

    function maxPoolSize() {
        const hc = (typeof navigator !== 'undefined' && navigator.hardwareConcurrency) ? navigator.hardwareConcurrency : 4;
        return Math.max(2, Math.min(8, hc));
    }

    function _makeAbortError(signal) {
        const reason = signal && signal.reason;
        const message = (typeof reason === 'string' && reason)
            ? reason
            : (reason && reason.message ? reason.message : 'The operation was aborted.');
        if (typeof DOMException === 'function') {
            return new DOMException(message, 'AbortError');
        }
        const err = new Error(message);
        err.name = 'AbortError';
        return err;
    }

    function _cleanupEntry(entry) {
        if (entry.timer) { clearTimeout(entry.timer); entry.timer = null; }
        if (entry.cleanupSignal) {
            const fn = entry.cleanupSignal;
            entry.cleanupSignal = null;
            fn();
        }
    }

    function _rejectPendingMap(slot, errMsg, markUnavailable) {
        for (const entry of slot.pending.values()) {
            entry.settled = true;
            entry.slot = null;
            _cleanupEntry(entry);
            const err = new Error(errMsg);
            if (markUnavailable) err._workerUnavailable = true;
            entry.reject(err);
        }
        slot.pending.clear();
        stats.activeWorkers = Math.max(0, stats.activeWorkers - slot.active);
        slot.active = 0;
    }

    function _evictSlot(slot, errMsg, markUnavailable) {
        const idx = workers.indexOf(slot);
        if (idx >= 0) workers.splice(idx, 1);
        for (const [k, s] of knownProjectionWorker) {
            if (s === slot) knownProjectionWorker.delete(k);
        }
        try { slot.worker.terminate(); } catch (_) {}
        _rejectPendingMap(slot, errMsg, markUnavailable);
    }

    function _rejectQueuedAll(errMsg, markUnavailable) {
        while (taskQueue.length) {
            const entry = taskQueue.shift();
            entry.settled = true;
            _cleanupEntry(entry);
            const err = new Error(errMsg);
            if (markUnavailable) err._workerUnavailable = true;
            entry.reject(err);
        }
    }

    function markBlocked(reason, err) {
        workerBlocked = true;
        blockedReason = reason || (err && err.message) || 'csp-or-unavailable';
        stats.workerBlocked = true;
        stats.blockedReason = blockedReason;
        stats.supported = false;
        while (workers.length) {
            const slot = workers.pop();
            try { slot.worker.terminate(); } catch (_) {}
            _rejectPendingMap(slot, blockedReason, true);
        }
        _rejectQueuedAll(blockedReason, true);
        stats.activeWorkers = 0;
    }

    function spawnWorkerSlot() {
        if (!updateSupported()) return null;
        try {
            const url = ensureBlobUrl();
            const w = new Worker(url);
            const slot = { worker: w, pending: new Map(), active: 0 };
            w.onmessage = (ev) => {
                const msg = ev.data || {};
                const id = String(msg.id || '');
                if (id.endsWith(':probe')) {
                    stats.lastZeroCopyVerified = !!msg.zeroCopyVerified;
                    return;
                }
                const entry = slot.pending.get(id);
                if (!entry) return;
                entry.settled = true;
                entry.slot = null;
                _cleanupEntry(entry);
                slot.pending.delete(id);
                slot.active = Math.max(0, slot.active - 1);
                stats.activeWorkers = Math.max(0, stats.activeWorkers - 1);
                if (msg.ok) {
                    everCompleted = true;
                    stats.completed++;
                    if (msg.transferBytes) stats.transferredBytes += msg.transferBytes;
                    if (entry.onSlot) entry.onSlot(slot);
                    entry.resolve(msg);
                } else {
                    entry.reject(new Error(msg.error || 'worker task failed'));
                }
                drainQueue();
            };
            w.onerror = (ev) => {
                const errMsg = (ev && ev.message) || 'worker-error';
                if (!everCompleted) {
                    markBlocked(errMsg);
                } else {
                    _evictSlot(slot, errMsg, false);
                    drainQueue();
                }
            };
            workers.push(slot);
            stats.workersCreated++;
            return slot;
        } catch (err) {
            markBlocked('worker-spawn-threw', err);
            return null;
        }
    }

    function pickIdleSlot(preferredSlot) {
        if (!updateSupported()) return null;
        if (preferredSlot && workers.indexOf(preferredSlot) >= 0 && preferredSlot.active === 0) {
            return preferredSlot;
        }
        const limit = maxPoolSize();
        for (let i = 0; i < workers.length; i++) {
            if (workers[i].active === 0) return workers[i];
        }
        if (workers.length < limit) {
            return spawnWorkerSlot();
        }
        return null;
    }

    function dispatchEntry(slot, entry) {
        slot.active++;
        stats.activeWorkers++;
        if (stats.activeWorkers > stats.peakActiveWorkers) stats.peakActiveWorkers = stats.activeWorkers;
        entry.slot = slot;
        if (entry.timeoutMs > 0) {
            const tid = entry.id;
            entry.timer = setTimeout(() => {
                entry.timer = null;
                if (slot.pending.has(tid)) {
                    _evictSlot(slot, 'worker-timeout', false);
                    drainQueue();
                }
            }, entry.timeoutMs);
        }
        slot.pending.set(entry.id, entry);
        try {
            if (entry.transferList && entry.transferList.length) {
                slot.worker.postMessage(Object.assign({ id: entry.id, cmd: entry.cmd }, entry.payload), entry.transferList);
            } else {
                slot.worker.postMessage(Object.assign({ id: entry.id, cmd: entry.cmd }, entry.payload));
            }
        } catch (err) {
            entry.settled = true;
            entry.slot = null;
            _cleanupEntry(entry);
            slot.pending.delete(entry.id);
            slot.active = Math.max(0, slot.active - 1);
            stats.activeWorkers = Math.max(0, stats.activeWorkers - 1);
            entry.reject(err);
            drainQueue();
        }
    }

    function drainQueue() {
        while (taskQueue.length > 0 && updateSupported()) {
            const slot = pickIdleSlot(taskQueue[0].preferredSlot);
            if (!slot) break;
            const entry = taskQueue.shift();
            dispatchEntry(slot, entry);
        }
    }

    function prewarm(count) {
        if (!updateSupported()) return 0;
        const want = Math.min(maxPoolSize(), Math.max(1, count || maxPoolSize()));
        while (workers.length < want) {
            if (!spawnWorkerSlot()) break;
        }
        drainQueue();
        return workers.length;
    }

    function runTask(cmd, payload, transferList, timeoutMs, cancelKey, taskOpts) {
        const signal = taskOpts && taskOpts.signal;
        if (signal && signal.aborted) {
            return Promise.reject(_makeAbortError(signal));
        }
        if (!updateSupported()) {
            const uErr = new Error(blockedReason || 'worker-unavailable');
            uErr._workerUnavailable = true;
            return Promise.reject(uErr);
        }
        if (workers.length === 0 && !spawnWorkerSlot()) {
            const uErr = new Error(blockedReason || 'worker-unavailable');
            uErr._workerUnavailable = true;
            return Promise.reject(uErr);
        }
        if (cancelKey) {
            const ck = String(cancelKey);
            for (let i = taskQueue.length - 1; i >= 0; i--) {
                if (taskQueue[i].cancelKey === ck) {
                    const dropped = taskQueue.splice(i, 1)[0];
                    dropped.settled = true;
                    _cleanupEntry(dropped);
                    const cErr = new Error('worker-task-superseded');
                    cErr._workerCancelled = true;
                    dropped.reject(cErr);
                }
            }
        }
        const id = 'w' + (++seq);
        const ms = timeoutMs === 0 || timeoutMs === false || timeoutMs === null
            ? 0
            : (Number.isFinite(timeoutMs) && timeoutMs > 0 ? timeoutMs : 60000);
        stats.dispatched++;
        return new Promise((resolve, reject) => {
            const entry = {
                id,
                cmd,
                payload,
                transferList,
                timeoutMs: ms,
                cancelKey: cancelKey ? String(cancelKey) : null,
                preferredSlot: (taskOpts && taskOpts.preferredSlot) || null,
                onSlot: (taskOpts && typeof taskOpts.onSlot === 'function') ? taskOpts.onSlot : null,
                resolve,
                reject,
                timer: null,
                slot: null,
                settled: false,
                cleanupSignal: null,
            };
            if (signal && typeof signal.addEventListener === 'function') {
                const onAbort = () => {
                    if (entry.settled) return;
                    entry.settled = true;
                    _cleanupEntry(entry);
                    const qIdx = taskQueue.indexOf(entry);
                    if (qIdx >= 0) {
                        taskQueue.splice(qIdx, 1);
                    } else {
                        const slot = entry.slot;
                        if (slot && slot.pending.has(entry.id)) {
                            slot.pending.delete(entry.id);
                            slot.active = Math.max(0, slot.active - 1);
                            stats.activeWorkers = Math.max(0, stats.activeWorkers - 1);
                            entry.slot = null;
                            // PF18: terminate and replace the worker running this cancelled
                            // parse so a slow parse does not block subsequent requests.
                            _evictSlot(slot, 'worker-aborted', false);
                            if (updateSupported() && workers.length < maxPoolSize()) {
                                spawnWorkerSlot();
                            }
                            drainQueue();
                        }
                    }
                    reject(_makeAbortError(signal));
                };
                entry.cleanupSignal = () => {
                    if (typeof signal.removeEventListener === 'function') {
                        signal.removeEventListener('abort', onAbort);
                    }
                };
                signal.addEventListener('abort', onAbort, { once: true });
            }
            taskQueue.push(entry);
            drainQueue();
        });
    }

    function unpackWorkerFrame(wf) {
        const n = wf.n;
        const cf = wf.coordsFlat;
        const chains = new Array(n);
        const posNames = new Array(n);
        const posElems = new Array(n);
        const posTypes = new Array(n);
        const resNums = new Array(n);
        const chIdx = wf.chainIdx, chDict = wf.chainDict;
        const nmIdx = wf.nameIdx, nmDict = wf.nameDict;
        const elIdx = wf.elemIdx, elDict = wf.elemDict;
        const tc = wf.typeCodes, rn = wf.resNums;
        for (let i = 0; i < n; i++) {
            chains[i] = chDict[chIdx[i]];
            posNames[i] = nmDict[nmIdx[i]];
            posElems[i] = elDict[elIdx[i]];
            posTypes[i] = TYPE_LETTERS[tc[i]];
            resNums[i] = rn[i];
        }
        let bonds = null;
        if (wf.bondsFlat && wf.bondsFlat.length) {
            const bf = wf.bondsFlat;
            bonds = new Array((bf.length / 2) | 0);
            for (let i = 0, k = 0; i < bf.length; i += 2, k++) bonds[k] = [bf[i], bf[i + 1]];
        }
        let plddts = null;
        if (wf.plddts && wf.plddts.length) {
            const pf = wf.plddts;
            plddts = new Array(pf.length);
            for (let i = 0; i < pf.length; i++) plddts[i] = pf[i];
        }
        let sidechains = null;
        if (wf.sidechains) {
            const s = wf.sidechains;
            sidechains = {
                pos: s.pos, frameOf: s.frameOf, coef: s.coef,
                bonds: s.bonds, toBackbone: s.toBackbone,
                names: s.names, elements: s.elements, onBackbone: s.onBackbone,
            };
        }
        let heavyAtoms = null;
        if (wf.heavyAtoms && wf.heavyAtoms.owners && wf.heavyAtoms.owners.length > 0) {
            const h = wf.heavyAtoms;
            heavyAtoms = {
                coords: h.coords,
                owners: h.owners,
                chains: h.chains,
                chainNames: h.chainNames || [],
            };
        }
        const frame = {
            coordsFlat: cf,
            chains, position_types: posTypes, position_names: posNames,
            residue_numbers: resNums, position_elements: posElems,
            plddts, pae: null, bonds, sidechains,
        };
        if (heavyAtoms) frame.heavyAtoms = heavyAtoms;
        if (wf.covalentLinks) frame.covalentLinks = wf.covalentLinks;
        // Materialize legacy nested [x, y, z] array lazily only when a consumer accesses .coords.
        Object.defineProperty(frame, 'coords', {
            enumerable: true,
            configurable: true,
            get() {
                const arr = new Array(n);
                for (let i = 0; i < n; i++) {
                    const o = i * 3;
                    arr[i] = [cf[o], cf[o + 1], cf[o + 2]];
                }
                Object.defineProperty(frame, 'coords', { value: arr, enumerable: true, configurable: true, writable: true });
                return arr;
            },
        });
        return frame;
    }

    const knownProjectionKeys = new Set();
    const knownProjectionWorker = new Map();

    async function parseTextAsync(text, opts, mainFallbackFn) {
        const signal = opts && opts.signal;
        if (signal && signal.aborted) {
            throw _makeAbortError(signal);
        }
        const isBin = typeof isBinaryCifInput === 'function' && isBinaryCifInput(text);
        const useWorker = !(opts && opts.noWorker) && updateSupported();
        const workerOpts = opts ? {
            biounit: opts.biounit !== false,
            keepHeavyAtoms: !!(opts.keepHeavyAtoms || opts.keepBackbone),
        } : {};
        const timeoutMs = (opts && opts.workerTimeoutMs !== undefined) ? opts.workerTimeoutMs : 0;
        const taskOpts = signal ? { signal } : undefined;
        if (useWorker) {
            try {
                let res;
                if (isBin) {
                    const srcView = _toBcifUint8(text);
                    const copy = new Uint8Array(srcView.byteLength);
                    copy.set(srcView);
                    res = await runTask('parseAndConvert', {
                        bcifBytes: copy,
                        opts: workerOpts,
                        verifyTransfer: !!(opts && opts.verifyTransfer),
                    }, [copy.buffer], timeoutMs, null, taskOpts);
                } else {
                    res = await runTask('parseAndConvert', {
                        text,
                        opts: workerOpts,
                        verifyTransfer: !!(opts && opts.verifyTransfer),
                    }, undefined, timeoutMs, null, taskOpts);
                }
                if (signal && signal.aborted) {
                    throw _makeAbortError(signal);
                }
                if (!res.needMainThread && Array.isArray(res.frames)) {
                    return res.frames.map(unpackWorkerFrame);
                }
            } catch (err) {
                if (signal && signal.aborted) throw _makeAbortError(signal);
                if (!_isWorkerUnavailableError(err)) throw err;
                // Fall through cleanly to main-thread parser when workers are unavailable / CSP-blocked.
            }
        }
        if (signal && signal.aborted) {
            throw _makeAbortError(signal);
        }
        stats.fallbackCount++;
        if (typeof mainFallbackFn === 'function') return mainFallbackFn(text, opts);
        if (typeof framesFromText === 'function') return framesFromText(text, opts);
        throw new Error('py2Dmol worker fallback unavailable');
    }

    async function computeGeometryAsync(coordsF32, n, verifyTransfer) {
        if (!updateSupported()) {
            stats.fallbackCount++;
            return null;
        }
        try {
            const copy = coordsF32 instanceof Float32Array ? coordsF32 : new Float32Array(coordsF32);
            return await runTask('computeGeometryBatch', { coordsF32: copy, n, verifyTransfer: !!verifyTransfer }, [copy.buffer]);
        } catch (_) {
            stats.fallbackCount++;
            return null;
        }
    }

    function _isWorkerUnavailableError(err) {
        return workerBlocked || !!(err && err._workerUnavailable);
    }

    async function buildSurfaceAsync(atomData, opts) {
        if (!atomData || !atomData.coords || !atomData.coords.length) return null;
        const mesher = (typeof window !== 'undefined') ? window.py2dmolSurfaceMesher : null;
        const timeoutMs = (opts && opts.workerTimeoutMs !== undefined) ? opts.workerTimeoutMs : 60000;
        const cancelKey = (opts && opts.cancelKey) ? String(opts.cancelKey) : null;
        if (!(opts && opts.noWorker) && updateSupported()) {
            try {
                const cCopy = new Float32Array(atomData.coords);
                const oCopy = new Int32Array(atomData.owners || []);
                const chArr = atomData.chains || [];
                const chCopy = (chArr instanceof Uint32Array || chArr instanceof Int32Array
                    || (atomData.chainNames && atomData.chainNames.length > 65535))
                    ? new Uint32Array(chArr)
                    : new Uint16Array(chArr);
                const tfs = [cCopy.buffer, oCopy.buffer, chCopy.buffer].filter((b) => b.byteLength > 0);
                const res = await runTask('buildSurface', {
                    atomData: {
                        coords: cCopy,
                        owners: oCopy,
                        chains: chCopy,
                        chainNames: atomData.chainNames || [],
                        caOnly: !!atomData.caOnly,
                        nResidues: atomData.nResidues | 0,
                    },
                    opts: opts || {},
                }, tfs, timeoutMs, cancelKey);
                if (!res.needMainThread) return res.mesh || null;
            } catch (err) {
                if (err && err._workerCancelled) return null;
                if (!_isWorkerUnavailableError(err)) throw err;
                // Fall through to synchronous main-thread mesher when workers are unavailable / blocked.
            }
        }
        stats.fallbackCount++;
        return mesher ? mesher.buildGaussianSurface(atomData, opts) : null;
    }

    function _cloneFieldSpecForTransfer(fieldSpec) {
        if (!fieldSpec) return { spec: null, transfers: [] };
        const copy = Object.assign({}, fieldSpec);
        const transfers = [];
        if (fieldSpec.values) {
            const vc = new Float32Array(fieldSpec.values);
            copy.values = vc;
            if (vc.buffer.byteLength > 0) transfers.push(vc.buffer);
        }
        if (fieldSpec.points) {
            const raw = fieldSpec.points;
            let pc;
            if (raw instanceof Float32Array || ArrayBuffer.isView(raw) || (Array.isArray(raw) && typeof raw[0] === 'number')) {
                pc = new Float32Array(raw);
            } else if (Array.isArray(raw)) {
                pc = new Float32Array(raw.length * 3);
                for (let i = 0; i < raw.length; i++) {
                    const p = raw[i];
                    if (!p) {
                        pc[i * 3] = NaN; pc[i * 3 + 1] = NaN; pc[i * 3 + 2] = NaN;
                        continue;
                    }
                    pc[i * 3] = Array.isArray(p) ? Number(p[0]) : Number(p.x);
                    pc[i * 3 + 1] = Array.isArray(p) ? Number(p[1]) : Number(p.y);
                    pc[i * 3 + 2] = Array.isArray(p) ? Number(p[2]) : Number(p.z);
                }
            }
            if (pc) {
                copy.points = pc;
                if (pc.buffer.byteLength > 0) transfers.push(pc.buffer);
            }
        }
        return { spec: copy, transfers };
    }

    function _sanitizeIsoOptsForWorker(opts) {
        if (!opts || typeof opts !== 'object') return {};
        const clean = {};
        for (const k of Object.keys(opts)) {
            if (k === 'points' || k === 'values' || k === 'dims' || k === 'origin' || k === 'field' || k === 'grid') continue;
            clean[k] = opts[k];
        }
        return clean;
    }

    async function buildIsosurfaceAsync(fieldSpec, opts) {
        if (!fieldSpec || !fieldSpec.values) return null;
        const mesher = (typeof window !== 'undefined') ? window.py2dmolSurfaceMesher : null;
        const timeoutMs = (opts && opts.workerTimeoutMs !== undefined) ? opts.workerTimeoutMs : 60000;
        const cancelKey = (opts && opts.cancelKey) ? String(opts.cancelKey) : null;
        if (!(opts && opts.noWorker) && updateSupported()) {
            try {
                const { spec, transfers } = _cloneFieldSpecForTransfer(fieldSpec);
                const cleanOpts = _sanitizeIsoOptsForWorker(opts);
                const res = await runTask('buildIsosurface', { fieldSpec: spec, opts: cleanOpts }, transfers, timeoutMs, cancelKey);
                if (!res.needMainThread) return res.mesh || null;
            } catch (err) {
                if (err && err._workerCancelled) return null;
                if (!_isWorkerUnavailableError(err)) throw err;
            }
        }
        stats.fallbackCount++;
        return mesher && typeof mesher.buildScalarFieldIsosurface === 'function'
            ? mesher.buildScalarFieldIsosurface(fieldSpec, opts) : null;
    }

    async function projectToSurfaceAsync(spec, opts) {
        if (!spec || !spec.cloudValues) return null;
        const mesher = (typeof window !== 'undefined') ? window.py2dmolSurfaceMesher : null;
        const cacheKey = spec.cacheKey ? String(spec.cacheKey) : '';
        const cv = spec.cloudValues instanceof Float32Array ? spec.cloudValues : new Float32Array(spec.cloudValues);
        const timeoutMs = (opts && opts.workerTimeoutMs !== undefined) ? opts.workerTimeoutMs : 60000;
        const cancelKey = (opts && opts.cancelKey) ? String(opts.cancelKey) : null;
        if (!(opts && opts.noWorker) && updateSupported()) {
            try {
                if (cacheKey && knownProjectionKeys.has(cacheKey)) {
                    const valCopy = new Float32Array(cv);
                    const fastRes = await runTask('projectToSurface', {
                        cacheKey,
                        surfCentre: spec.surfCentre || [0, 0, 0],
                        cloudValues: valCopy,
                        opts: opts || {},
                    }, valCopy.buffer.byteLength > 0 ? [valCopy.buffer] : [], timeoutMs, cancelKey, {
                        preferredSlot: knownProjectionWorker.get(cacheKey) || null,
                    });
                    if (!fastRes.needMainThread && !fastRes.cacheMiss) {
                        return fastRes.values || null;
                    }
                    if (fastRes.cacheMiss) {
                        knownProjectionKeys.delete(cacheKey);
                        knownProjectionWorker.delete(cacheKey);
                    }
                }
                if (spec.surfPositions && spec.cloudPositions) {
                    const spCopy = new Float32Array(spec.surfPositions);
                    const cpCopy = new Float32Array(spec.cloudPositions);
                    const valCopy = new Float32Array(cv);
                    const tfs = [spCopy.buffer, cpCopy.buffer, valCopy.buffer].filter((b) => b.byteLength > 0);
                    const res = await runTask('projectToSurface', {
                        cacheKey,
                        surfPositions: spCopy,
                        surfCentre: spec.surfCentre || [0, 0, 0],
                        cloudPositions: cpCopy,
                        cloudValues: valCopy,
                        opts: opts || {},
                    }, tfs, timeoutMs, cancelKey, {
                        preferredSlot: knownProjectionWorker.get(cacheKey) || null,
                        onSlot: (s) => {
                            if (cacheKey) {
                                if (knownProjectionWorker.size > 16) knownProjectionWorker.clear();
                                knownProjectionWorker.set(cacheKey, s);
                            }
                        },
                    });
                    if (!res.needMainThread) {
                        if (cacheKey) {
                            if (knownProjectionKeys.size > 12) knownProjectionKeys.clear();
                            knownProjectionKeys.add(cacheKey);
                        }
                        return res.values || null;
                    }
                }
            } catch (err) {
                if (err && err._workerCancelled) return null;
                if (!_isWorkerUnavailableError(err)) throw err;
                // Fall through cleanly to main-thread IDW projection when workers are unavailable / blocked.
            }
        }
        stats.fallbackCount++;
        if (!mesher || !spec.surfPositions || !spec.cloudPositions) return null;
        const out = mesher.projectPointsToSurface(spec.surfPositions, spec.surfCentre, spec.cloudPositions, cv, opts);
        return out ? out.values : null;
    }

    function terminate() {
        _rejectQueuedAll('worker-terminated', false);
        while (workers.length) {
            const slot = workers.pop();
            try { slot.worker.terminate(); } catch (_) {}
            _rejectPendingMap(slot, 'worker-terminated', false);
        }
        stats.activeWorkers = 0;
        knownProjectionKeys.clear();
        knownProjectionWorker.clear();
        if (blobUrl) {
            try { URL.revokeObjectURL(blobUrl); } catch (_) {}
            blobUrl = null;
        }
    }

    updateSupported();
    return {
        isSupported: updateSupported,
        prewarm,
        runTask,
        parseTextAsync,
        computeGeometryAsync,
        buildSurfaceAsync,
        buildIsosurfaceAsync,
        projectToSurfaceAsync,
        terminate,
        getStats: () => Object.assign({}, stats, { poolSize: workers.length }),
        resetStats: () => {
            stats.dispatched = 0; stats.completed = 0; stats.fallbackCount = 0;
            stats.transferredBytes = 0; stats.peakActiveWorkers = workers.length ? stats.activeWorkers : 0;
            stats.lastZeroCopyVerified = null;
        },
    };
}

const py2dmolWorkers = _createPy2dmolWorkerPool();
if (typeof window !== 'undefined') window.py2dmolWorkers = py2dmolWorkers;
