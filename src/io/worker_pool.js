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

    const STD_AA_3CODE = new Set([
        'ALA', 'ARG', 'ASN', 'ASP', 'CYS', 'GLU', 'GLN', 'GLY', 'HIS', 'ILE',
        'LEU', 'LYS', 'MET', 'PHE', 'PRO', 'SER', 'THR', 'TRP', 'TYR', 'VAL',
    ].map((s) => (s.charCodeAt(0) << 16) | (s.charCodeAt(1) << 8) | s.charCodeAt(2)));
    const CODE_PRO = (80 << 16) | (82 << 8) | 79;
    const CODE_HOH = (72 << 16) | (79 << 8) | 72;

    const _bondsApi = (typeof _py2dmolInitBonds === 'function') ? _py2dmolInitBonds() : null;
    const _sidechainsApi = (typeof _py2dmolInitSidechains === 'function') ? _py2dmolInitSidechains() : null;
    const _biounitApi = (typeof _py2dmolInitBiounitOps === 'function') ? _py2dmolInitBiounitOps(null) : null;
    const _stagesApi = (typeof _py2dmolInitStructureStages === 'function')
        ? _py2dmolInitStructureStages(_sidechainsApi, _biounitApi)
        : null;
    const _bcifReaderApi = (typeof _py2dmolInitBcifReader === 'function' && typeof bcifLite !== 'undefined')
        ? _py2dmolInitBcifReader(bcifLite, _stagesApi, _biounitApi)
        : null;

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

    function collectPackedTransfers(frames) {
        const transferSet = new Set();
        const addT = (a) => {
            if (a && a.buffer && a.buffer.byteLength > 0) transferSet.add(a.buffer);
        };
        for (let fi = 0; fi < frames.length; fi++) {
            const pf = frames[fi];
            addT(pf.coordsFlat);
            addT(pf.resNums);
            addT(pf.typeCodes);
            addT(pf.plddts);
            addT(pf.chainIdx);
            addT(pf.nameIdx);
            addT(pf.elemIdx);
            addT(pf.bondsFlat);
            addT(pf.disulfideFlat);
            if (pf.sidechains) {
                const s = pf.sidechains;
                addT(s.pos); addT(s.frameOf); addT(s.coef);
                addT(s.bonds); addT(s.toBackbone); addT(s.onBackbone);
            }
            if (pf.heavyAtoms) {
                const h = pf.heavyAtoms;
                addT(h.coords); addT(h.owners); addT(h.chains);
            }
        }
        return Array.from(transferSet);
    }

    function parseAndConvertCIF(text, opts) {
        if (!_stagesApi) return { needMainThread: true, reason: 'no-shared-stages' };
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
                    for (const r of rows) {
                        const tp = iTp >= 0 ? r[iTp] : 'covale';
                        if (tp !== 'covale' && tp !== 'disulf') continue;
                        const v = (k) => { const x = k >= 0 ? r[k] : ''; return (x && x !== '.' && x !== '?') ? x : ''; };
                        const ch1 = v(iC1) || v(iC1A);
                        const a1 = iA1 >= 0 ? r[iA1] : '';
                        const ch2 = v(iC2) || v(iC2A);
                        const a2 = iA2 >= 0 ? r[iA2] : '';
                        if (!ch1 || !a1 || !ch2 || !a2) continue;
                        const s1 = parseInt(v(iS1) || v(iS1A), 10);
                        const s2 = parseInt(v(iS2) || v(iS2A), 10);
                        structConn.push({ chain1: ch1, seq1: s1, atom1: a1, chain2: ch2, seq2: s2, atom2: a2, type: tp });
                    }
                } else if (c0.startsWith('_chem_comp_bond.')) {
                    const g = (n) => cols.indexOf(n);
                    const iC = g('_chem_comp_bond.comp_id'), iA = g('_chem_comp_bond.atom_id_1'), iB = g('_chem_comp_bond.atom_id_2');
                    const iVo = g('_chem_comp_bond.value_order'), iPvo = g('_chem_comp_bond.pdbx_value_order');
                    if (iC >= 0 && iA >= 0 && iB >= 0) {
                        for (const r of rows) {
                            const cid = r[iC], a1 = r[iA], a2 = r[iB];
                            if (!cid || !a1 || !a2) continue;
                            const ordStr = (iPvo >= 0 && r[iPvo] && r[iPvo] !== '?') ? r[iPvo] : (iVo >= 0 ? r[iVo] : 'SING');
                            let order = 1;
                            const up = String(ordStr).toUpperCase();
                            if (up.includes('DOUB')) order = 2;
                            else if (up.includes('TRIP')) order = 3;
                            let arr = chemCompBondMap.get(cid);
                            if (!arr) { arr = []; chemCompBondMap.set(cid, arr); }
                            arr.push({ atom1: a1, atom2: a2, order });
                        }
                    }
                } else if (c0.startsWith('_chem_comp.')) {
                    const g = (n) => cols.indexOf(n);
                    const iId = g('_chem_comp.id'), iTp = g('_chem_comp.type'), iMon = g('_chem_comp.mon_nstd_flag');
                    if (iId >= 0 && iTp >= 0) {
                        for (const r of rows) {
                            const id = (r[iId] || '').trim();
                            const tp = (r[iTp] || '').trim();
                            const monNstd = iMon >= 0 && r[iMon] ? r[iMon].trim() : null;
                            if (!id || !tp) continue;
                            let resType = null;
                            if (tp.includes('RNA linking')) resType = 'R';
                            else if (tp.includes('DNA linking')) resType = 'D';
                            else if (tp.includes('peptide linking') || tp.includes('L-peptide linking')) resType = 'P';
                            const isModified = monNstd === 'n' || monNstd === 'y' || monNstd === 'Y';
                            chemCompMap.set(id, { type: resType, isModified, originalType: tp });
                        }
                    }
                } else if (c0.startsWith('_entity_poly_seq.')) {
                    const iE = cols.indexOf('_entity_poly_seq.entity_id');
                    if (iE >= 0) {
                        const counts = new Map();
                        for (const r of rows) { const e = r[iE]; if (e !== undefined) counts.set(e, (counts.get(e) || 0) + 1); }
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
        const modelResMap = new Map();
        let atomSiteLoop = false, modelID = 1, curM = null;
        let curResidueMap = null, curResidues = null;
        let runChain = null, runSeq = null, runName = null, runResidue = null;
        let checkedTail = !partialScan;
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
            if (rn === 'HOH') continue;
            if (idxModelID >= 0 && idxModelID < nCols) {
                const mv = numValues[idxModelID];
                const nm = (mv === mv && mv) ? mv : modelID;
                if (nm !== modelID || curM === null) {
                    if (curM !== null) {
                        curM.runChain = runChain; curM.runSeq = runSeq;
                        curM.runName = runName; curM.runResidue = runResidue;
                    }
                    modelID = nm;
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
            let rs = 0;
            if (idxResSeq >= 0 && idxResSeq < nCols) {
                const v = numValues[idxResSeq];
                if (v === v) rs = v || 0;
                else if (idxAuthSeq >= 0 && idxAuthSeq < nCols) { const va = numValues[idxAuthSeq]; rs = (va === va) ? (va || 0) : 0; }
            }
            const chVal = (idxChain >= 0 && idxChain < nCols) ? values[idxChain] : '';
            let residue;
            if (runResidue !== null && chVal === runChain && rs === runSeq && rn === runName) {
                residue = runResidue;
            } else {
                const resKey = chVal + ':' + rs + ':' + rn;
                residue = curResidueMap.get(resKey);
                if (!residue) {
                    residue = {
                        atoms: [],
                        resName: rn,
                        chain: chVal,
                        record: (idxRecord >= 0 && idxRecord < nCols) ? (values[idxRecord] || 'ATOM') : 'ATOM',
                        resSeq: rs,
                        caAtom: null,
                        c4Atom: null,
                    };
                    curResidueMap.set(resKey, residue);
                    curResidues.push(residue);
                }
                runChain = chVal;
                runSeq = rs;
                runName = rn;
                runResidue = residue;
            }
            const atomNameVal = (idxAtomName >= 0 && idxAtomName < nCols) ? values[idxAtomName] : '';
            const atom = {
                atomName: atomNameVal,
                x: (idxX >= 0 && idxX < nCols) ? (numValues[idxX] || 0) : 0,
                y: (idxY >= 0 && idxY < nCols) ? (numValues[idxY] || 0) : 0,
                z: (idxZ >= 0 && idxZ < nCols) ? (numValues[idxZ] || 0) : 0,
                b: (idxB >= 0 && idxB < nCols) ? (numValues[idxB] || 0) : 0,
                element: (idxElement >= 0 && idxElement < nCols) ? values[idxElement] : '',
            };
            if (idxAltId >= 0 && idxAltId < nCols) {
                const av = values[idxAltId];
                if (av && av !== '.' && av !== '?') atom.altLoc = av;
            }
            residue.atoms.push(atom);
            if (!residue.caAtom && atomNameVal === 'CA') residue.caAtom = atom;
            else if (!residue.c4Atom && (atomNameVal === "C4'" || atomNameVal === 'C4*')) residue.c4Atom = atom;
        }
        if (modelResMap.size === 0) return { error: 'empty' };
        const wantBio = !opts || opts.biounit !== false;
        const ops = wantBio && _biounitApi ? _biounitApi.extractCIFBiounitOperations(text, loops) : null;
        const modelIds = Array.from(modelResMap.keys()).sort((a, b) => a - b);
        const packedFrames = new Array(modelIds.length);
        for (let mi = 0; mi < modelIds.length; mi++) {
            const allResidues = modelResMap.get(modelIds[mi]).residues;
            packedFrames[mi] = _stagesApi.convertModelResiduesToFrame(allResidues, {
                chemCompMap,
                structConn,
                chemCompBondMap,
                ops,
                opts,
                packed: true,
            });
        }
        return { frames: packedFrames, transfers: collectPackedTransfers(packedFrames) };
    }

    function parseAndConvertBCIF(bytes, opts) {
        if (!_bcifReaderApi || !_stagesApi) {
            return { needMainThread: true, reason: 'no-bcif-lite' };
        }
        const wantBio = !opts || opts.biounit !== false;
        const callOpts = Object.assign({}, opts || {}, { packed: true });
        const frames = _bcifReaderApi.parseBcifFramesDirect(bytes, wantBio, callOpts);
        if (!frames) return { needMainThread: true, reason: 'bcif-fallback' };
        if (!frames.length) return { error: 'empty' };
        return { frames, transfers: collectPackedTransfers(frames) };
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
        const initParts = [
            (typeof _py2dmolInitBcifLite === 'function')
                ? 'var bcifLite = (' + _py2dmolInitBcifLite.toString() + ')();\n' : '',
            (typeof _py2dmolInitSurfaceMesher === 'function')
                ? 'var surfaceMesher = (' + _py2dmolInitSurfaceMesher.toString() + ')();\n' : '',
            (typeof _py2dmolInitBonds === 'function')
                ? _py2dmolInitBonds.toString() + '\n' : '',
            (typeof _py2dmolInitSidechains === 'function')
                ? _py2dmolInitSidechains.toString() + '\n' : '',
            (typeof _py2dmolInitBiounitOps === 'function')
                ? _py2dmolInitBiounitOps.toString() + '\n' : '',
            (typeof _py2dmolInitStructureStages === 'function')
                ? _py2dmolInitStructureStages.toString() + '\n' : '',
            (typeof _py2dmolInitBcifReader === 'function')
                ? _py2dmolInitBcifReader.toString() + '\n' : '',
        ];
        const src = initParts.join('') + '(' + _py2dmolWorkerMain.toString() + ')();';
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
        const elIdx = wf.elemIdx, elDict = wf.elemDict;
        const hasElems = !!(elIdx && elDict);
        const posElems = hasElems ? new Array(n) : undefined;
        const posTypes = new Array(n);
        const resNums = new Array(n);
        const chIdx = wf.chainIdx, chDict = wf.chainDict;
        const nmIdx = wf.nameIdx, nmDict = wf.nameDict;
        const tc = wf.typeCodes, rn = wf.resNums;
        for (let i = 0; i < n; i++) {
            chains[i] = chDict[chIdx[i]];
            posNames[i] = nmDict[nmIdx[i]];
            if (hasElems) posElems[i] = elDict[elIdx[i]];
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
            residue_numbers: resNums,
            plddts, pae: null, bonds, sidechains,
        };
        if (hasElems) frame.position_elements = posElems;
        if (wf.disulfideFlat && wf.disulfideFlat.length) {
            const df = wf.disulfideFlat;
            const dr = new Array((df.length / 2) | 0);
            for (let i = 0, k = 0; i < df.length; i += 2, k++) dr[k] = [df[i], df[i + 1]];
            frame.disulfideResidues = dr;
        }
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
