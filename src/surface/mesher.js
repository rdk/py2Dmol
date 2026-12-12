// ============================================================================
// src/surface/mesher.js
// ---------------------
// AI Context: GAUSSIAN MOLECULAR SURFACE MESHER, ENCLOSURE AO & IDW PROJECTION
// - Self-contained pure-JS factory _py2dmolInitSurfaceMesher() with zero external
//   closure dependencies so worker_pool.js can serialize it into Blob Workers
//   while main-thread CSP fallbacks call window.py2dmolSurfaceMesher directly.
// - Gaussian Surface Nets mesher & 3-scale enclosure AO adapted from molart
//   (https://github.com/martin-steinegger/molart, src/geometry/surface.ts,
//   MIT License) by Martin Steinegger.
// ============================================================================
function _py2dmolInitSurfaceMesher() {
    const D_AA = new Set([
        'DAL', 'DAR', 'DSG', 'DAS', 'DCY', 'DGN', 'DGL', 'DHI', 'DIL', 'DLE',
        'DLY', 'MED', 'DPN', 'DPR', 'DSN', 'DTH', 'DTR', 'DTY', 'DVA',
    ]);
    const STD_PEPTIDE_LIG = new Set([
        'ALA', 'ARG', 'ASN', 'ASP', 'CYS', 'GLN', 'GLU', 'GLY', 'HIS', 'ILE',
        'LEU', 'LYS', 'MET', 'MSE', 'PHE', 'PRO', 'HYP', 'SER', 'THR', 'TRP',
        'TYR', 'VAL', 'SEC', 'PYL', 'UNK',
    ]);

    function _norm3(x, y, z) {
        const l = Math.hypot(x, y, z);
        return l > 1e-8 ? [x / l, y / l, z / l] : null;
    }

    function _xyzAt(coords, i, tmp) {
        const c = coords[i];
        if (!c) return false;
        if (Array.isArray(c)) {
            tmp[0] = c[0]; tmp[1] = c[1]; tmp[2] = c[2];
        } else {
            tmp[0] = c.x; tmp[1] = c.y; tmp[2] = c.z;
        }
        return Number.isFinite(tmp[0]) && Number.isFinite(tmp[1]) && Number.isFinite(tmp[2]);
    }

    function _scLocalFrame(coords, n, i, out, stepMin, stepMax) {
        if (i < 1 || i > n - 3) return false;
        const p0 = coords[i - 1], p1 = coords[i], p2 = coords[i + 1];
        if (!p0 || !p1 || !p2) return false;
        const x0 = Array.isArray(p0) ? p0[0] : p0.x, y0 = Array.isArray(p0) ? p0[1] : p0.y, z0 = Array.isArray(p0) ? p0[2] : p0.z;
        const x1 = Array.isArray(p1) ? p1[0] : p1.x, y1 = Array.isArray(p1) ? p1[1] : p1.y, z1 = Array.isArray(p1) ? p1[2] : p1.z;
        const x2 = Array.isArray(p2) ? p2[0] : p2.x, y2 = Array.isArray(p2) ? p2[1] : p2.y, z2 = Array.isArray(p2) ? p2[2] : p2.z;
        let ux = x2 - x1, uy = y2 - y1, uz = z2 - z1;
        const ul = Math.hypot(ux, uy, uz);
        if (ul < stepMin || ul > stepMax) return false;
        ux /= ul; uy /= ul; uz /= ul;
        const bx = x0 - x1, by = y0 - y1, bz = z0 - z1;
        let wx = uy * bz - uz * by;
        let wy = uz * bx - ux * bz;
        let wz = ux * by - uy * bx;
        const wl = Math.hypot(wx, wy, wz);
        if (wl < 1e-6) return false;
        wx /= wl; wy /= wl; wz /= wl;
        out[0] = ux; out[1] = uy; out[2] = uz;
        out[3] = wy * uz - wz * uy; out[4] = wz * ux - wx * uz; out[5] = wx * uy - wy * ux;
        out[6] = wx; out[7] = wy; out[8] = wz;
        return true;
    }

    /**
     * Mode A (zero-burden) heavy-atom builder from canonical transformed frame.coords,
     * local-frame sidechains, analytical peptide N/C/O (supporting cis-Pro, D-AAs,
     * termini/breaks, PRO/HYP onBackbone N dedupe), and nucleic sugar-phosphate synthesis.
     */
    function collectModeAAtoms(frame, opts) {
        if (!frame || !frame.coords || !frame.coords.length) return null;
        const o = opts || {};
        const coords = frame.coords;
        const n = coords.length;
        const chains = frame.chains || null;
        const types = frame.position_types || null;
        const names = frame.position_names || null;
        const excludeLigands = o.excludeLigands === undefined ? true : o.excludeLigands;
        const includeShortPeptides = !!o.includeShortPeptides;
        const chainFilter = (o.chains && o.chains.length) ? new Set(o.chains.map(String)) : null;

        const outCoords = [];
        const outOwners = [];
        const outChains = [];
        const chainDict = [];
        const chainMap = new Map();
        const chainIdOf = (ch) => {
            const key = ch != null ? String(ch) : 'A';
            let id = chainMap.get(key);
            if (id === undefined) { id = chainDict.length; chainDict.push(key); chainMap.set(key, id); }
            return id;
        };
        const pushAtom = (x, y, z, owner, chId) => {
            if (!Number.isFinite(x) || !Number.isFinite(y) || !Number.isFinite(z)) return;
            outCoords.push(x, y, z);
            outOwners.push(owner);
            outChains.push(chId);
        };

        const sc = frame.sidechains || null;
        const scCoveredPos = new Set();
        const scHasBackboneN = new Set();
        const retainedOwners = new Set();

        const tmp = [0, 0, 0];
        const tmpPrev = [0, 0, 0];
        const tmpNext = [0, 0, 0];

        // Identify short peptides vs organic ligands among 'L' positions
        const shortPepFlags = new Uint8Array(n);
        if (types && names) {
            for (let i = 0; i < n; i++) {
                if (types[i] === 'L' && STD_PEPTIDE_LIG.has(names[i])) {
                    shortPepFlags[i] = 1;
                }
            }
        }

        let nonGlyPolymer = 0;
        if (sc && sc.pos && sc.pos.length) {
            for (let k = 0; k < sc.pos.length; k++) {
                const p = sc.pos[k];
                if (p >= 0 && p < n) scCoveredPos.add(p);
                if (sc.onBackbone && sc.onBackbone[k] === 1 && (!sc.names || sc.names[k] === 'N')) {
                    scHasBackboneN.add(p);
                }
            }
        }

        // 1. Reconstruct sidechain atoms in world coordinates
        if (sc && sc.pos && sc.pos.length && sc.frameOf && sc.coef) {
            const m = sc.pos.length;
            const anchorFr = new Float64Array(9);
            const anchorOrigin = [0, 0, 0];
            let lastAnchor = -2;
            let lastValid = false;
            for (let k = 0; k < m; k++) {
                const owner = sc.pos[k];
                if (owner < 0 || owner >= n) continue;
                const chName = chains ? String(chains[owner] || 'A') : 'A';
                if (chainFilter && !chainFilter.has(chName)) continue;
                const tOwner = types ? types[owner] : 'P';
                if (tOwner === 'L') {
                    if (excludeLigands === 'all') continue;
                    if (excludeLigands === true && !(includeShortPeptides && shortPepFlags[owner])) continue;
                }
                const chId = chainIdOf(chName);
                const c0 = k * 3;
                const cx = sc.coef[c0], cy = sc.coef[c0 + 1], cz = sc.coef[c0 + 2];
                const fo = sc.frameOf[k];
                if (fo < 0) {
                    if (_xyzAt(coords, owner, tmp)) {
                        pushAtom(tmp[0] + cx, tmp[1] + cy, tmp[2] + cz, owner, chId);
                        retainedOwners.add(owner);
                    }
                    continue;
                }
                if (fo !== lastAnchor) {
                    lastAnchor = fo;
                    const t = types ? types[fo] : 'P';
                    const isNuc = t === 'R' || t === 'D';
                    lastValid = _xyzAt(coords, fo, anchorOrigin)
                        && _scLocalFrame(coords, n, fo, anchorFr, isNuc ? 4.5 : 2.9, isNuc ? 7.5 : 4.5);
                }
                if (lastValid) {
                    pushAtom(
                        anchorOrigin[0] + anchorFr[0] * cx + anchorFr[3] * cy + anchorFr[6] * cz,
                        anchorOrigin[1] + anchorFr[1] * cx + anchorFr[4] * cy + anchorFr[7] * cz,
                        anchorOrigin[2] + anchorFr[2] * cx + anchorFr[5] * cy + anchorFr[8] * cz,
                        owner, chId
                    );
                    retainedOwners.add(owner);
                }
            }
        }

        // 2. Emit trace atoms + analytical peptide/nucleic backbone + ligands
        let scCoveredPoly = 0;
        for (let i = 0; i < n; i++) {
            const t = types ? types[i] : 'P';
            const chName = (chains && chains[i] != null) ? String(chains[i]) : 'A';
            if (chainFilter && !chainFilter.has(chName)) continue;
            if (!_xyzAt(coords, i, tmp)) continue;
            const chId = chainIdOf(chName);

            if (t === 'L') {
                if (excludeLigands === 'all') continue;
                if (excludeLigands === true && !(includeShortPeptides && shortPepFlags[i])) continue;
                pushAtom(tmp[0], tmp[1], tmp[2], i, chId);
                retainedOwners.add(i);
                continue;
            }

            retainedOwners.add(i);
            // Polymer base atom (CA for protein, C4' for nucleic)
            pushAtom(tmp[0], tmp[1], tmp[2], i, chId);

            if (t === 'R' || t === 'D') {
                nonGlyPolymer++;
                if (scCoveredPos.has(i)) scCoveredPoly++;
                // Synthesize sugar-phosphate trace atoms along consecutive C4' steps
                if (i + 1 < n && (!chains || chains[i + 1] === chains[i])
                    && types && (types[i + 1] === 'R' || types[i + 1] === 'D')
                    && _xyzAt(coords, i + 1, tmpNext)) {
                    const dx = tmpNext[0] - tmp[0], dy = tmpNext[1] - tmp[1], dz = tmpNext[2] - tmp[2];
                    const d = Math.hypot(dx, dy, dz);
                    if (d >= 2.5 && d <= 8.5) {
                        const ux = dx / d, uy = dy / d, uz = dz / d;
                        pushAtom(tmp[0] + ux * 1.45, tmp[1] + uy * 1.45, tmp[2] + uz * 1.45, i, chId);
                        pushAtom(tmp[0] + dx * 0.50, tmp[1] + dy * 0.50, tmp[2] + dz * 0.50, i + 1, chId);
                        pushAtom(tmp[0] + dx * 0.72, tmp[1] + dy * 0.72, tmp[2] + dz * 0.72, i + 1, chId);
                        pushAtom(tmp[0] + dx * 0.86, tmp[1] + dy * 0.86, tmp[2] + dz * 0.86, i + 1, chId);
                    }
                }
                continue;
            }

            // Protein residue ('P')
            const rn = names ? names[i] : '';
            if (rn !== 'GLY') {
                nonGlyPolymer++;
                if (scCoveredPos.has(i)) scCoveredPoly++;
            }

            const samePrev = i > 0 && (!chains || chains[i - 1] === chains[i])
                && (!types || types[i - 1] === 'P') && _xyzAt(coords, i - 1, tmpPrev);
            const sameNext = i + 1 < n && (!chains || chains[i + 1] === chains[i])
                && (!types || types[i + 1] === 'P') && _xyzAt(coords, i + 1, tmpNext);
            const dPrev = samePrev ? Math.hypot(tmp[0] - tmpPrev[0], tmp[1] - tmpPrev[1], tmp[2] - tmpPrev[2]) : 0;
            const dNext = sameNext ? Math.hypot(tmpNext[0] - tmp[0], tmpNext[1] - tmp[1], tmpNext[2] - tmp[2]) : 0;
            const linkPrev = dPrev >= 2.75 && dPrev <= 4.2;
            const linkNext = dNext >= 2.75 && dNext <= 4.2;
            const mirrorSign = (rn && D_AA.has(rn)) ? -1 : 1;

            if (linkNext) {
                const dx = tmpNext[0] - tmp[0], dy = tmpNext[1] - tmp[1], dz = tmpNext[2] - tmp[2];
                const ux = dx / dNext, uy = dy / dNext, uz = dz / dNext;
                let nx = 0, ny = 0, nz = 0;
                if (linkPrev) {
                    const bx = tmpPrev[0] - tmp[0], by = tmpPrev[1] - tmp[1], bz = tmpPrev[2] - tmp[2];
                    nx = uy * bz - uz * by; ny = uz * bx - ux * bz; nz = ux * by - uy * bx;
                }
                if (Math.hypot(nx, ny, nz) < 1e-4) {
                    const sx = Math.abs(ux) < 0.8 ? 1 : 0, sy = Math.abs(ux) < 0.8 ? 0 : 1;
                    nx = uy * 0 - uz * sy; ny = uz * sx - ux * 0; nz = ux * sy - uy * sx;
                }
                const nl = Math.hypot(nx, ny, nz) || 1;
                nx /= nl; ny /= nl; nz /= nl;
                const bx = (ny * uz - nz * uy) * mirrorSign;
                const by = (nz * ux - nx * uz) * mirrorSign;
                const bz = (nx * uy - ny * ux) * mirrorSign;
                // C(i), O(i), and N(i+1) unless PRO/HYP already supplied N on sidechain
                const cx = tmp[0] + ux * (dNext * 0.39) - bx * 0.56;
                const cy = tmp[1] + uy * (dNext * 0.39) - by * 0.56;
                const cz = tmp[2] + uz * (dNext * 0.39) - bz * 0.56;
                pushAtom(cx, cy, cz, i, chId);
                pushAtom(cx - bx * 1.23, cy - by * 1.23, cz - bz * 1.23, i, chId);
                if (!scHasBackboneN.has(i + 1)) {
                    pushAtom(tmp[0] + ux * (dNext * 0.65) + bx * 0.50,
                        tmp[1] + uy * (dNext * 0.65) + by * 0.50,
                        tmp[2] + uz * (dNext * 0.65) + bz * 0.50, i + 1, chId);
                }
                // N-terminal N extrapolation for start/after break
                if (!linkPrev && !scHasBackboneN.has(i)) {
                    pushAtom(tmp[0] - ux * 1.35 + bx * 0.45, tmp[1] - uy * 1.35 + by * 0.45, tmp[2] - uz * 1.35 + bz * 0.45, i, chId);
                }
            } else if (linkPrev) {
                // C-terminal C and O extrapolation
                const ux = (tmp[0] - tmpPrev[0]) / dPrev;
                const uy = (tmp[1] - tmpPrev[1]) / dPrev;
                const uz = (tmp[2] - tmpPrev[2]) / dPrev;
                const sx = Math.abs(ux) < 0.8 ? 1 : 0, sy = Math.abs(ux) < 0.8 ? 0 : 1;
                let nx = uy * 0 - uz * sy, ny = uz * sx - ux * 0, nz = ux * sy - uy * sx;
                const nl = Math.hypot(nx, ny, nz) || 1;
                nx /= nl; ny /= nl; nz /= nl;
                const bx = (ny * uz - nz * uy) * mirrorSign;
                const by = (nz * ux - nx * uz) * mirrorSign;
                const bz = (nx * uy - ny * ux) * mirrorSign;
                const cx = tmp[0] + ux * 1.42 - bx * 0.48;
                const cy = tmp[1] + uy * 1.42 - by * 0.48;
                const cz = tmp[2] + uz * 1.42 - bz * 0.48;
                pushAtom(cx, cy, cz, i, chId);
                pushAtom(cx - bx * 1.23, cy - by * 1.23, cz - bz * 1.23, i, chId);
            }
        }

        const caOnly = nonGlyPolymer > 0 && (scCoveredPoly / nonGlyPolymer) < 0.10;
        const ChainArr = chainDict.length > 65535 ? Uint32Array : Uint16Array;
        return {
            coords: new Float32Array(outCoords),
            owners: new Int32Array(outOwners),
            chains: new ChainArr(outChains),
            chainNames: chainDict,
            caOnly,
            nResidues: retainedOwners.size || n,
        };
    }

    function filterHeavyAtoms(heavy, frame, opts) {
        if (!heavy || !heavy.owners || !heavy.owners.length || !heavy.coords) return null;
        const st = opts || {};
        const chainFilter = st.chains && st.chains.length ? new Set(st.chains.map(String)) : null;
        const exLig = st.excludeLigands === undefined ? true : st.excludeLigands;
        const types = frame ? frame.position_types : null;
        const names = frame ? frame.position_names : null;
        const defaultNRes = (heavy.nResidues > 0) ? heavy.nResidues : (frame && frame.coords ? frame.coords.length : 100);
        if (!chainFilter) {
            let dropAny = false;
            if (exLig && types && types.length) {
                for (let r = 0; r < types.length; r++) {
                    if (types[r] === 'L') {
                        if (exLig === 'all') { dropAny = true; break; }
                        if (exLig === true && !(st.includeShortPeptides && names && STD_PEPTIDE_LIG.has(names[r]))) {
                            dropAny = true;
                            break;
                        }
                    }
                }
            }
            if (!dropAny) {
                return {
                    coords: heavy.coords,
                    owners: heavy.owners,
                    chains: heavy.chains,
                    chainNames: heavy.chainNames || [],
                    caOnly: !!heavy.caOnly,
                    nResidues: defaultNRes,
                };
            }
        }
        const m = heavy.owners.length;
        const srcCoords = heavy.coords;
        const srcOwners = heavy.owners;
        const srcChains = heavy.chains;
        const srcNames = heavy.chainNames || [];
        const coords = new Float32Array(m * 3);
        const owners = new Int32Array(m);
        const ChainArr = srcNames.length > 65535 ? Uint32Array : Uint16Array;
        const chains = new ChainArr(m);
        const chDict = [];
        const chMap = new Map();
        const retainedOwners = new Set();
        let outN = 0;
        for (let k = 0; k < m; k++) {
            const own = srcOwners[k];
            const chName = srcNames[srcChains ? srcChains[k] : 0] || 'A';
            if (chainFilter && !chainFilter.has(chName)) continue;
            if (types && own >= 0 && own < types.length && types[own] === 'L') {
                if (exLig === 'all') continue;
                if (exLig === true && !(st.includeShortPeptides && names && STD_PEPTIDE_LIG.has(names[own]))) continue;
            }
            let cid = chMap.get(chName);
            if (cid === undefined) { cid = chDict.length; chDict.push(chName); chMap.set(chName, cid); }
            const k3 = k * 3;
            const o3 = outN * 3;
            coords[o3] = srcCoords[k3];
            coords[o3 + 1] = srcCoords[k3 + 1];
            coords[o3 + 2] = srcCoords[k3 + 2];
            owners[outN] = own;
            chains[outN] = cid;
            outN++;
            if (own >= 0) retainedOwners.add(own);
        }
        if (!outN) return null;
        return {
            coords: outN === m ? coords : coords.subarray(0, outN * 3),
            owners: outN === m ? owners : owners.subarray(0, outN),
            chains: outN === m ? chains : chains.subarray(0, outN),
            chainNames: chDict,
            caOnly: !!heavy.caOnly,
            nResidues: retainedOwners.size || defaultNRes,
        };
    }

    function normalizeGaussianOptions(options, atomData) {
        const raw = options || {};
        if (raw.maxPoints !== undefined && !(Number(raw.maxPoints) > 0)) {
            return { valid: false, sigma: 1.9, iso: 1.0, spacing: 1.1, maxPoints: 0, adaptSmall: true, softProbe: false, caOnly: false };
        }
        const sigma = Math.max(0.4, (raw.sigma !== undefined && Number.isFinite(Number(raw.sigma))) ? Number(raw.sigma) : 1.9);
        const iso = Math.max(0.05, (raw.iso !== undefined && Number.isFinite(Number(raw.iso))) ? Number(raw.iso) : 1.0);
        const spacing = Math.max(0.25, (raw.spacing !== undefined && Number.isFinite(Number(raw.spacing))) ? Number(raw.spacing) : 1.1);
        const mpNum = raw.maxPoints !== undefined ? Number(raw.maxPoints) : 800000;
        const maxPoints = Number.isFinite(mpNum) ? Math.min(20000000, Math.max(4096, Math.floor(mpNum))) : 800000;
        const adaptSmall = raw.adaptSmall !== undefined ? !!raw.adaptSmall : true;
        const softProbe = !!raw.softProbe;
        const caOnly = !!(raw.caOnly || (atomData && atomData.caOnly));
        return { valid: true, sigma, iso, spacing, maxPoints, adaptSmall, softProbe, caOnly };
    }

    function extractGaussianInput(frame, opts) {
        const o = opts || {};
        const atomSource = typeof o.atomSource === 'string' ? o.atomSource : 'auto';
        let atomData = null;
        if (atomSource === 'explicit' && o.explicitAtoms) {
            atomData = filterHeavyAtoms(o.explicitAtoms, frame, {
                chains: o.chains || null,
                excludeLigands: false,
                includeShortPeptides: true,
            });
        } else if (frame && frame.coords && frame.coords.length) {
            if ((atomSource === 'auto' || atomSource === 'heavyAtoms')
                && frame.heavyAtoms && frame.heavyAtoms.owners && frame.heavyAtoms.owners.length) {
                atomData = filterHeavyAtoms(frame.heavyAtoms, frame, {
                    chains: o.chains || null,
                    excludeLigands: o.excludeLigands === undefined ? true : o.excludeLigands,
                    includeShortPeptides: !!o.includeShortPeptides,
                });
            } else {
                atomData = collectModeAAtoms(frame, {
                    excludeLigands: o.excludeLigands === undefined ? true : o.excludeLigands,
                    includeShortPeptides: !!o.includeShortPeptides,
                    chains: o.chains || null,
                });
            }
        }
        if (!atomData || !atomData.coords || !atomData.coords.length) return null;
        const buildOpts = normalizeGaussianOptions(o, atomData);
        if (!buildOpts.valid) return null;
        return { kind: 'gaussian', atomData, options: buildOpts };
    }

    function normalizeTransform(raw) {
        if (!raw) return null;
        const t = [0, 0, 0];
        const u = [1, 0, 0, 0, 1, 0, 0, 0, 1];
        const isList = (v) => Array.isArray(v) || ArrayBuffer.isView(v);
        if (typeof raw === 'object' && !isList(raw)) {
            if (isList(raw.t) && raw.t.length >= 3) {
                for (let i = 0; i < 3; i++) {
                    const n = Number(raw.t[i]);
                    t[i] = Number.isFinite(n) ? n : 0;
                }
            }
            if (isList(raw.u) && raw.u.length >= 9) {
                for (let i = 0; i < 9; i++) {
                    const n = Number(raw.u[i]);
                    u[i] = Number.isFinite(n) ? n : u[i];
                }
            } else if (Array.isArray(raw.R) && raw.R.length >= 3 && isList(raw.R[0])) {
                for (let r = 0; r < 3; r++) {
                    for (let c = 0; c < 3; c++) {
                        const n = Number(raw.R[r][c]);
                        u[r * 3 + c] = Number.isFinite(n) ? n : u[r * 3 + c];
                    }
                }
            }
        } else if (Array.isArray(raw) && raw.length >= 3 && isList(raw[0])) {
            for (let r = 0; r < 3; r++) {
                for (let c = 0; c < 3; c++) {
                    const n = Number(raw[r][c]);
                    u[r * 3 + c] = Number.isFinite(n) ? n : u[r * 3 + c];
                }
                if (raw[r].length >= 4) {
                    const tn = Number(raw[r][3]);
                    t[r] = Number.isFinite(tn) ? tn : 0;
                }
            }
        } else if (isList(raw)) {
            if (raw.length >= 16) {
                const idx = [0, 1, 2, 4, 5, 6, 8, 9, 10];
                for (let i = 0; i < 9; i++) {
                    const n = Number(raw[idx[i]]);
                    u[i] = Number.isFinite(n) ? n : u[i];
                }
                const tIdx = [3, 7, 11];
                for (let i = 0; i < 3; i++) {
                    const n = Number(raw[tIdx[i]]);
                    t[i] = Number.isFinite(n) ? n : 0;
                }
            } else if (raw.length >= 9) {
                for (let i = 0; i < 9; i++) {
                    const n = Number(raw[i]);
                    u[i] = Number.isFinite(n) ? n : u[i];
                }
            } else {
                return null;
            }
        } else {
            return null;
        }
        const isIdentity = t[0] === 0 && t[1] === 0 && t[2] === 0
            && u[0] === 1 && u[1] === 0 && u[2] === 0
            && u[3] === 0 && u[4] === 1 && u[5] === 0
            && u[6] === 0 && u[7] === 0 && u[8] === 1;
        return isIdentity ? null : { t, u };
    }

    function _normPointsF32(rawPts) {
        if (!rawPts) return null;
        if (rawPts instanceof Float32Array) return rawPts;
        if (ArrayBuffer.isView(rawPts)) return Float32Array.from(rawPts);
        if (Array.isArray(rawPts) && rawPts.length && typeof rawPts[0] === 'number') return Float32Array.from(rawPts);
        if (Array.isArray(rawPts)) {
            const pts = new Float32Array(rawPts.length * 3);
            for (let i = 0; i < rawPts.length; i++) {
                const p = rawPts[i];
                if (!p) {
                    pts[i * 3] = NaN; pts[i * 3 + 1] = NaN; pts[i * 3 + 2] = NaN;
                    continue;
                }
                pts[i * 3] = Array.isArray(p) ? Number(p[0]) : Number(p.x);
                pts[i * 3 + 1] = Array.isArray(p) ? Number(p[1]) : Number(p.y);
                pts[i * 3 + 2] = Array.isArray(p) ? Number(p[2]) : Number(p.z);
            }
            return pts;
        }
        return null;
    }

    function extractIsosurfaceInput(fieldSpec, options) {
        if (!fieldSpec || !fieldSpec.values) return null;
        const o = options || {};
        const isoRaw = Number(fieldSpec.iso !== undefined ? fieldSpec.iso : (o.iso !== undefined ? o.iso : 0.25));
        if (!Number.isFinite(isoRaw)) return null;
        const mpRaw = Number(fieldSpec.maxPoints !== undefined ? fieldSpec.maxPoints : (o.maxPoints !== undefined ? o.maxPoints : 1400000));
        if (Number.isFinite(mpRaw) && mpRaw <= 0) return null;
        const maxPoints = Number.isFinite(mpRaw) ? Math.min(20000000, Math.max(4096, Math.floor(mpRaw))) : 1400000;
        const signMode = String(fieldSpec.sign || o.sign || (isoRaw < 0 ? 'negative' : 'positive')).toLowerCase();
        const posOwner = (typeof (fieldSpec.posOwner ?? o.posOwner) === 'number') ? ((fieldSpec.posOwner ?? o.posOwner) | 0) : 1;
        const negOwner = (typeof (fieldSpec.negOwner ?? o.negOwner) === 'number') ? ((fieldSpec.negOwner ?? o.negOwner) | 0) : 2;
        const transform = normalizeTransform(fieldSpec.transform || o.transform);
        const rawVals = fieldSpec.values;
        const values = rawVals instanceof Float32Array ? rawVals : Float32Array.from(rawVals, (v) => Number(v));
        const isArrOrView = (x) => Array.isArray(x) || ArrayBuffer.isView(x);
        const finitePos = (v, fb) => {
            const n = Number(v);
            return (Number.isFinite(n) && n > 0) ? Math.max(0.1, n) : fb;
        };

        if (fieldSpec.dims && isArrOrView(fieldSpec.dims) && fieldSpec.dims.length >= 3) {
            const gnx = Math.floor(Number(fieldSpec.dims[0]));
            const gny = Math.floor(Number(fieldSpec.dims[1]));
            const gnz = Math.floor(Number(fieldSpec.dims[2]));
            if (!Number.isFinite(gnx) || !Number.isFinite(gny) || !Number.isFinite(gnz)
                || gnx < 2 || gny < 2 || gnz < 2 || values.length < gnx * gny * gnz) {
                return null;
            }
            const sp = fieldSpec.spacing ?? o.spacing ?? 1.0;
            let hx, hy, hz;
            if (isArrOrView(sp)) {
                hx = finitePos(sp[0], 1.0);
                hy = finitePos(sp[1], hx);
                hz = finitePos(sp[2], hx);
            } else {
                hx = hy = hz = finitePos(sp, 1.0);
            }
            const gOrg = (isArrOrView(fieldSpec.origin) && fieldSpec.origin.length >= 3) ? fieldSpec.origin : [0, 0, 0];
            const ox = Number.isFinite(Number(gOrg[0])) ? Number(gOrg[0]) : 0;
            const oy = Number.isFinite(Number(gOrg[1])) ? Number(gOrg[1]) : 0;
            const oz = Number.isFinite(Number(gOrg[2])) ? Number(gOrg[2]) : 0;
            const smoothPasses = fieldSpec.smoothPasses !== undefined
                ? (fieldSpec.smoothPasses | 0)
                : ((o.smoothPasses !== null && o.smoothPasses !== undefined) ? (o.smoothPasses | 0) : 0);
            return {
                kind: 'isosurface',
                mode: 'grid',
                dims: [gnx, gny, gnz],
                origin: [ox, oy, oz],
                spacing: [hx, hy, hz],
                transform,
                points: null,
                values,
                iso: isoRaw,
                sign: signMode,
                smoothPasses: Math.max(0, Math.min(4, smoothPasses)),
                splatRadius: null,
                posOwner,
                negOwner,
                maxPoints,
            };
        }
        if (fieldSpec.points) {
            const points = _normPointsF32(fieldSpec.points);
            if (!points || !points.length) return null;
            const spRaw = fieldSpec.spacing ?? o.spacing;
            const spacing = (typeof spRaw === 'number' && Number.isFinite(spRaw) && spRaw > 0.1)
                ? Math.max(0.3, Math.min(4.0, spRaw))
                : null;
            const srRaw = fieldSpec.splatRadius ?? o.splatRadius;
            const splatRadius = (typeof srRaw === 'number' && Number.isFinite(srRaw) && srRaw > 0.1) ? srRaw : null;
            const smoothPasses = fieldSpec.smoothPasses !== undefined
                ? (fieldSpec.smoothPasses | 0)
                : ((o.smoothPasses !== null && o.smoothPasses !== undefined) ? (o.smoothPasses | 0) : 1);
            return {
                kind: 'isosurface',
                mode: 'points',
                dims: null,
                origin: null,
                spacing,
                transform,
                points,
                values,
                iso: isoRaw,
                sign: signMode,
                smoothPasses: Math.max(0, Math.min(4, smoothPasses)),
                splatRadius,
                posOwner,
                negOwner,
                maxPoints,
            };
        }
        return null;
    }

    const _snCorner = [[0, 0, 0], [1, 0, 0], [0, 1, 0], [1, 1, 0], [0, 0, 1], [1, 0, 1], [0, 1, 1], [1, 1, 1]];
    const _snEdges = [[0, 1], [2, 3], [4, 5], [6, 7], [0, 2], [1, 3], [4, 6], [5, 7], [0, 4], [1, 5], [2, 6], [3, 7]];
    const _snVal = new Float64Array(8);
    const _snQ = new Int32Array(8);
    const _aoScratch = new Float64Array(3);

    function _fillGaussianAxis1D(expOut, d2Out, coord, org, h, inv2s2, idx0, idx1) {
        let len = 0;
        for (let k = idx0; k <= idx1; k++, len++) {
            const d = org + k * h - coord;
            const d2 = d * d;
            if (d2Out) d2Out[len] = d2;
            expOut[len] = Math.exp(-d2 * inv2s2);
        }
    }

    function _splatGaussianGrid(spec) {
        const {
            V, W, O, vals, coords, owners, indices, count,
            orgX, orgY, orgZ, h, nx, ny, nz, padBound, sigma, cut, scratch,
        } = spec;
        const cut2 = cut * cut;
        const invH = 1 / h;
        const inv2s2 = 1 / (2 * sigma * sigma);
        const rc = Math.ceil(cut * invH);
        const need = rc * 2 + 3;
        if (scratch.cap < need) {
            let cap = scratch.cap || 32;
            while (cap < need) cap *= 2;
            scratch.cap = cap;
            scratch.ex = new Float32Array(cap);
            scratch.ey = new Float32Array(cap);
            scratch.ez = new Float32Array(cap);
            scratch.dy2 = new Float32Array(cap);
            scratch.dz2 = new Float32Array(cap);
        }
        const { ex: exBuf, ey: eyBuf, ez: ezBuf, dy2: dy2Buf, dz2: dz2Buf } = scratch;
        const nxy = nx * ny;
        const iMax = nx - 1 - padBound, jMax = ny - 1 - padBound, kMax = nz - 1 - padBound;
        const mode = (O && W) ? 1 : ((W && vals) ? 2 : 0);

        for (let a = 0; a < count; a++) {
            const srcIdx = indices ? indices[a] : a;
            let val = 0;
            if (mode === 2) {
                val = Number(vals[srcIdx]);
                if (!Number.isFinite(val)) continue;
                val = Math.max(-1e30, Math.min(1e30, val));
            }
            const p3 = srcIdx * 3;
            const x = coords[p3], y = coords[p3 + 1], z = coords[p3 + 2];
            if (!Number.isFinite(x) || !Number.isFinite(y) || !Number.isFinite(z)) continue;
            const own = (mode === 1 && owners) ? owners[srcIdx] : -1;
            const ci = Math.round((x - orgX) * invH);
            const cj = Math.round((y - orgY) * invH);
            const ck = Math.round((z - orgZ) * invH);
            const k0 = Math.max(padBound, ck - rc), k1 = Math.min(kMax, ck + rc);
            const j0 = Math.max(padBound, cj - rc), j1 = Math.min(jMax, cj + rc);
            const i0 = Math.max(padBound, ci - rc), i1 = Math.min(iMax, ci + rc);
            _fillGaussianAxis1D(ezBuf, dz2Buf, z, orgZ, h, inv2s2, k0, k1);
            _fillGaussianAxis1D(eyBuf, dy2Buf, y, orgY, h, inv2s2, j0, j1);
            _fillGaussianAxis1D(exBuf, null, x, orgX, h, inv2s2, i0, i1);
            for (let k = k0; k <= k1; k++) {
                const dz2 = dz2Buf[k - k0];
                if (dz2 >= cut2) continue;
                const ez = ezBuf[k - k0];
                const kOff = k * nxy;
                for (let j = j0; j <= j1; j++) {
                    const dyz2 = dy2Buf[j - j0] + dz2;
                    if (dyz2 >= cut2) continue;
                    const eyz = ez * eyBuf[j - j0];
                    const rx = Math.sqrt(cut2 - dyz2);
                    let iStart = Math.max(i0, Math.floor((x - rx - orgX) * invH));
                    let iEnd = Math.min(i1, Math.ceil((x + rx - orgX) * invH));
                    while (iStart <= iEnd) {
                        const dx = orgX + iStart * h - x;
                        if (dx * dx + dyz2 < cut2) break;
                        iStart++;
                    }
                    while (iEnd >= iStart) {
                        const dx = orgX + iEnd * h - x;
                        if (dx * dx + dyz2 < cut2) break;
                        iEnd--;
                    }
                    let q = iStart + nx * j + kOff;
                    let eIdx = iStart - i0;
                    if (mode === 1) {
                        for (let i = iStart; i <= iEnd; i++, q++, eIdx++) {
                            const w = exBuf[eIdx] * eyz;
                            V[q] += w;
                            if (w > W[q]) { W[q] = w; O[q] = own; }
                        }
                    } else if (mode === 2) {
                        for (let i = iStart; i <= iEnd; i++, q++, eIdx++) {
                            const w = exBuf[eIdx] * eyz;
                            V[q] += w * val;
                            W[q] += w;
                        }
                    } else {
                        for (let i = iStart; i <= iEnd; i++, q++, eIdx++) {
                            V[q] += exBuf[eIdx] * eyz;
                        }
                    }
                }
            }
        }
    }

    function _trilinearSample(arr, nx, nxy, maxX, maxY, maxZ, orgX, orgY, orgZ, invHx, invHy, invHz, x, y, z) {
        let fx = (x - orgX) * invHx; if (fx < 0) fx = 0; else if (fx > maxX) fx = maxX;
        let fy = (y - orgY) * invHy; if (fy < 0) fy = 0; else if (fy > maxY) fy = maxY;
        let fz = (z - orgZ) * invHz; if (fz < 0) fz = 0; else if (fz > maxZ) fz = maxZ;
        const ii = fx | 0, jj = fy | 0, kk = fz | 0;
        const u = fx - ii, v = fy - jj, w = fz - kk;
        const q = ii + nx * jj + kk * nxy;
        const qn = q + nx, qz = q + nxy, qzn = qz + nx;
        const v00 = arr[q], v10 = arr[qn], v01 = arr[qz], v11 = arr[qzn];
        const c00 = v00 + (arr[q + 1] - v00) * u;
        const c10 = v10 + (arr[qn + 1] - v10) * u;
        const c01 = v01 + (arr[qz + 1] - v01) * u;
        const c11 = v11 + (arr[qzn + 1] - v11) * u;
        const c0 = c00 + (c10 - c00) * v;
        return c0 + (c01 + (c11 - c01) * v - c0) * w;
    }

    function _finalizeIdwVertex(vi, kFound, maxK, topIdx, topD2, eps, power, cloudValues, nbrIdx, nbrW) {
        let wSum = 0, valSum = 0;
        const base = vi * maxK;
        for (let k = 0; k < kFound; k++) {
            const idx = topIdx[k];
            const denom = topD2[k] + eps;
            const w = power === 2 ? (1 / denom) : Math.pow(denom, -0.5 * power);
            if (nbrIdx) { nbrIdx[base + k] = idx; nbrW[base + k] = w; }
            const v = cloudValues[idx];
            if (!Number.isFinite(v)) continue;
            wSum += w;
            valSum += w * v;
        }
        return wSum > 0 ? (valSum / wSum) : NaN;
    }

    function _makeConeSpec(dist, tilt, nPts, rot) {
        const cc = Math.cos(tilt);
        const sn = Math.sin(tilt);
        const dirs = new Float64Array(nPts * 2);
        for (let q = 0; q < nPts; q++) {
            const a = rot + (q * 2 * Math.PI) / nPts;
            dirs[q * 2] = Math.cos(a) * sn;
            dirs[q * 2 + 1] = Math.sin(a) * sn;
        }
        return { dist, cc, nPts, invDen: 1 / (nPts + 1), dirs };
    }
    const _SOFT_NEAR_CONES = [
        _makeConeSpec(1.2, 0.5, 5, 0),
        _makeConeSpec(1.8, 0.7, 5, 0.6),
    ];
    const _SOFT_FAR_CONES = [
        _makeConeSpec(2.6, 0.45, 5, 0.3),
        _makeConeSpec(3.6, 0.6, 6, 0.9),
        _makeConeSpec(4.8, 0.5, 6, 0.1),
    ];

    function _makeOutBuffers(initVCap) {
        const vC = Math.max(256, initVCap | 0);
        const b = {
            vCap: vC,
            vCount: 0,
            pBuf: new Float32Array(vC * 3),
            nBuf: new Float32Array(vC * 3),
            encBuf: new Uint8Array(vC * 4),
            resBuf: new Float32Array(vC),
            iCap: vC * 6,
            iCount: 0,
            idxBuf: new Uint32Array(vC * 6),
        };
        b.ensureV = (need) => {
            if (b.vCount + need <= b.vCap) return;
            while (b.vCount + need > b.vCap) b.vCap *= 2;
            const p2 = new Float32Array(b.vCap * 3); p2.set(b.pBuf); b.pBuf = p2;
            const n2 = new Float32Array(b.vCap * 3); n2.set(b.nBuf); b.nBuf = n2;
            const e2 = new Uint8Array(b.vCap * 4); e2.set(b.encBuf); b.encBuf = e2;
            const r2 = new Float32Array(b.vCap); r2.set(b.resBuf); b.resBuf = r2;
        };
        b.ensureI = (need) => {
            if (b.iCount + need <= b.iCap) return;
            while (b.iCount + need > b.iCap) b.iCap *= 2;
            const i2 = new Uint32Array(b.iCap); i2.set(b.idxBuf); b.idxBuf = i2;
        };
        return b;
    }

    /**
     * Run one Surface Nets extraction pass over scalar field V and append vertices/triangles
     * into shared growable buffers `ob`. signMul=+1 extracts V > iso; signMul=-1 extracts V < iso.
     */
    function _extractSurfaceNetsPass(V, nx, ny, nz, orgX, orgY, orgZ, hx, hy, hz, iso, signMul, passOpts, ob) {
        if (nx < 3 || ny < 3 || nz < 3) return;
        const nxy = nx * ny;
        const W = passOpts.W || null;
        const O = passOpts.O || null;
        const fixedOwner = passOpts.fixedOwner !== undefined ? passOpts.fixedOwner : -1;
        const gradEx = passOpts.gradEx !== undefined ? passOpts.gradEx : hx * 0.75;
        const gradEy = passOpts.gradEy !== undefined ? passOpts.gradEy : hy * 0.75;
        const gradEz = passOpts.gradEz !== undefined ? passOpts.gradEz : hz * 0.75;
        const sampleAo = passOpts.sampleAo || null;
        const invHx = 1 / hx, invHy = 1 / hy, invHz = 1 / hz;

        const maxX = nx - 1.001, maxY = ny - 1.001, maxZ = nz - 1.001;
        const sampleScalar = (x, y, z) => _trilinearSample(V, nx, nxy, maxX, maxY, maxZ, orgX, orgY, orgZ, invHx, invHy, invHz, x, y, z);

        const cellVert = new Int32Array((nx - 1) * (ny - 1) * (nz - 1));
        cellVert.fill(-1);
        const cnx1 = nx - 1, cny1 = ny - 1;
        const cnxy1 = cnx1 * cny1;
        const passBase = ob.vCount;
        let actCap = Math.max(256, (nx * ny + ny * nz + nx * nz));
        let actN = 0;
        let actI = new Int32Array(actCap);
        let actJ = new Int32Array(actCap);
        let actK = new Int32Array(actCap);
        let actC = new Int32Array(actCap);
        let actQ = new Int32Array(actCap);
        const posSign = signMul > 0;

        for (let k = 0; k < nz - 1; k++) {
            const kOff = k * nxy;
            const ckOff = k * cnxy1;
            for (let j = 0; j < ny - 1; j++) {
                const rowOff = j * nx + kOff;
                const cjOff = j * cnx1 + ckOff;
                for (let i = 0; i < nx - 1; i++) {
                    const q0 = i + rowOff;
                    const q1 = q0 + 1;
                    const q2 = q0 + nx;
                    const q3 = q2 + 1;
                    const q4 = q0 + nxy;
                    const q5 = q4 + 1;
                    const q6 = q4 + nx;
                    const q7 = q6 + 1;
                    const s0 = V[q0], s1 = V[q1], s2 = V[q2], s3 = V[q3];
                    const s4 = V[q4], s5 = V[q5], s6 = V[q6], s7 = V[q7];
                    let mask;
                    if (posSign) {
                        mask = (s0 > iso ? 1 : 0) | (s1 > iso ? 2 : 0) | (s2 > iso ? 4 : 0) | (s3 > iso ? 8 : 0)
                             | (s4 > iso ? 16 : 0) | (s5 > iso ? 32 : 0) | (s6 > iso ? 64 : 0) | (s7 > iso ? 128 : 0);
                    } else {
                        mask = (s0 < iso ? 1 : 0) | (s1 < iso ? 2 : 0) | (s2 < iso ? 4 : 0) | (s3 < iso ? 8 : 0)
                             | (s4 < iso ? 16 : 0) | (s5 < iso ? 32 : 0) | (s6 < iso ? 64 : 0) | (s7 < iso ? 128 : 0);
                    }
                    if (mask === 0 || mask === 255) continue;

                    _snVal[0] = (s0 - iso) * signMul; _snVal[1] = (s1 - iso) * signMul;
                    _snVal[2] = (s2 - iso) * signMul; _snVal[3] = (s3 - iso) * signMul;
                    _snVal[4] = (s4 - iso) * signMul; _snVal[5] = (s5 - iso) * signMul;
                    _snVal[6] = (s6 - iso) * signMul; _snVal[7] = (s7 - iso) * signMul;

                    let bestRes = fixedOwner;
                    if (O && W) {
                        _snQ[0] = q0; _snQ[1] = q1; _snQ[2] = q2; _snQ[3] = q3;
                        _snQ[4] = q4; _snQ[5] = q5; _snQ[6] = q6; _snQ[7] = q7;
                        let bestW = -1;
                        for (let c = 0; c < 8; c++) {
                            const qc = _snQ[c];
                            const oc = O[qc];
                            if (oc >= 0) {
                                const wq = W[qc];
                                if (wq > bestW) { bestW = wq; bestRes = oc; }
                            }
                        }
                    }

                    let sx = 0, sy = 0, sz = 0, en = 0;
                    for (let ei = 0; ei < 12; ei++) {
                        const ed = _snEdges[ei];
                        const ea = ed[0], eb = ed[1];
                        const va = _snVal[ea], vb = _snVal[eb];
                        if ((va > 0) === (vb > 0)) continue;
                        const t = va / (va - vb);
                        const ca = _snCorner[ea], cb = _snCorner[eb];
                        sx += ca[0] + (cb[0] - ca[0]) * t;
                        sy += ca[1] + (cb[1] - ca[1]) * t;
                        sz += ca[2] + (cb[2] - ca[2]) * t;
                        en++;
                    }
                    if (!en) continue;
                    const invEn = 1 / en;
                    const vx = orgX + (i + sx * invEn) * hx;
                    const vy = orgY + (j + sy * invEn) * hy;
                    const vz = orgZ + (k + sz * invEn) * hz;

                    let gx = (sampleScalar(vx - gradEx, vy, vz) - sampleScalar(vx + gradEx, vy, vz)) * signMul;
                    let gy = (sampleScalar(vx, vy - gradEy, vz) - sampleScalar(vx, vy + gradEy, vz)) * signMul;
                    let gz = (sampleScalar(vx, vy, vz - gradEz) - sampleScalar(vx, vy, vz + gradEz)) * signMul;
                    const gl = Math.hypot(gx, gy, gz) || 1;
                    const invGl = 1 / gl;
                    gx *= invGl; gy *= invGl; gz *= invGl;

                    let near = 0.30, far = 0.25, wide = 0.0;
                    if (sampleAo) {
                        sampleAo(vx, vy, vz, gx, gy, gz, sampleScalar, _aoScratch);
                        near = _aoScratch[0]; far = _aoScratch[1]; wide = _aoScratch[2];
                    }

                    ob.ensureV(1);
                    const vi = ob.vCount++;
                    const cIdx = i + cjOff;
                    cellVert[cIdx] = vi - passBase;
                    if (actN >= actCap) {
                        actCap *= 2;
                        const aI = new Int32Array(actCap); aI.set(actI); actI = aI;
                        const aJ = new Int32Array(actCap); aJ.set(actJ); actJ = aJ;
                        const aK = new Int32Array(actCap); aK.set(actK); actK = aK;
                        const aC = new Int32Array(actCap); aC.set(actC); actC = aC;
                        const aQ = new Int32Array(actCap); aQ.set(actQ); actQ = aQ;
                    }
                    actI[actN] = i; actJ[actN] = j; actK[actN] = k; actC[actN] = cIdx; actQ[actN] = q0;
                    actN++;

                    const p3 = vi * 3;
                    ob.pBuf[p3] = vx; ob.pBuf[p3 + 1] = vy; ob.pBuf[p3 + 2] = vz;
                    ob.nBuf[p3] = gx; ob.nBuf[p3 + 1] = gy; ob.nBuf[p3 + 2] = gz;
                    ob.resBuf[vi] = bestRes;
                    const e4 = vi * 4;
                    ob.encBuf[e4] = Math.min(255, Math.max(0, Math.round(Math.min(2, near) * 127.5)));
                    ob.encBuf[e4 + 1] = Math.min(255, Math.max(0, Math.round(Math.min(2, far) * 127.5)));
                    ob.encBuf[e4 + 2] = Math.min(255, Math.max(0, Math.round(Math.min(1, wide) * 255)));
                    ob.encBuf[e4 + 3] = bestRes >= 0 ? 255 : 0;
                }
            }
        }

        const emitQuad = (a, b, c, d, flip) => {
            if (a < 0 || b < 0 || c < 0 || d < 0) return;
            a += passBase; b += passBase; c += passBase; d += passBase;
            ob.ensureI(6);
            if (flip) {
                ob.idxBuf[ob.iCount++] = a; ob.idxBuf[ob.iCount++] = c; ob.idxBuf[ob.iCount++] = b;
                ob.idxBuf[ob.iCount++] = a; ob.idxBuf[ob.iCount++] = d; ob.idxBuf[ob.iCount++] = c;
            } else {
                ob.idxBuf[ob.iCount++] = a; ob.idxBuf[ob.iCount++] = b; ob.idxBuf[ob.iCount++] = c;
                ob.idxBuf[ob.iCount++] = a; ob.idxBuf[ob.iCount++] = c; ob.idxBuf[ob.iCount++] = d;
            }
        };
        for (let ai = 0; ai < actN; ai++) {
            const i = actI[ai], j = actJ[ai], k = actK[ai];
            const q0 = actQ[ai];
            const c0 = actC[ai];
            const v0 = posSign ? (V[q0] > iso) : (V[q0] < iso);
            const vX = posSign ? (V[q0 + 1] > iso) : (V[q0 + 1] < iso);
            const vY = posSign ? (V[q0 + nx] > iso) : (V[q0 + nx] < iso);
            const vZ = posSign ? (V[q0 + nxy] > iso) : (V[q0 + nxy] < iso);
            const vSelf = cellVert[c0];
            if (j > 0 && k > 0 && v0 !== vX) {
                emitQuad(cellVert[c0 - cnx1 - cnxy1], cellVert[c0 - cnxy1], vSelf, cellVert[c0 - cnx1], !v0);
            }
            if (i > 0 && k > 0 && v0 !== vY) {
                emitQuad(cellVert[c0 - 1 - cnxy1], cellVert[c0 - cnxy1], vSelf, cellVert[c0 - 1], v0);
            }
            if (i > 0 && j > 0 && v0 !== vZ) {
                emitQuad(cellVert[c0 - 1 - cnx1], cellVert[c0 - cnx1], vSelf, cellVert[c0 - 1], !v0);
            }
        }
    }

    /** Recenter positions, octahedron-encode normals, and pack Uint16/32 indices. */
    function _finalizeSurfaceNetsMesh(ob, caOnly, extra) {
        const vCount = ob.vCount;
        const iCount = ob.iCount;
        if (!vCount || !iCount) return null;
        const pBuf = ob.pBuf, nBuf = ob.nBuf, idxBuf = ob.idxBuf;
        let minX = Infinity, minY = Infinity, minZ = Infinity;
        let maxX = -Infinity, maxY = -Infinity, maxZ = -Infinity;
        for (let i = 0; i < vCount; i++) {
            const o3 = i * 3;
            const x = pBuf[o3], y = pBuf[o3 + 1], z = pBuf[o3 + 2];
            if (x < minX) minX = x; if (x > maxX) maxX = x;
            if (y < minY) minY = y; if (y > maxY) maxY = y;
            if (z < minZ) minZ = z; if (z > maxZ) maxZ = z;
        }
        const cx = 0.5 * (minX + maxX), cy = 0.5 * (minY + maxY), cz = 0.5 * (minZ + maxZ);
        let maxR2 = 0;
        const positions = new Float32Array(vCount * 3);
        const normalsOct = new Int16Array(vCount * 2);
        for (let i = 0; i < vCount; i++) {
            const o3 = i * 3, o2 = i * 2;
            const x = pBuf[o3] - cx, y = pBuf[o3 + 1] - cy, z = pBuf[o3 + 2] - cz;
            positions[o3] = x; positions[o3 + 1] = y; positions[o3 + 2] = z;
            const d2 = x * x + y * y + z * z;
            if (d2 > maxR2) maxR2 = d2;
            const nx = nBuf[o3], ny = nBuf[o3 + 1], nz = nBuf[o3 + 2];
            const invL1 = 1 / (Math.abs(nx) + Math.abs(ny) + Math.abs(nz) || 1);
            let ox = nx * invL1, oy = ny * invL1;
            if (nz < 0) {
                const ax = ox, ay = oy;
                ox = (1 - Math.abs(ay)) * (ax >= 0 ? 1 : -1);
                oy = (1 - Math.abs(ax)) * (ay >= 0 ? 1 : -1);
            }
            normalsOct[o2] = Math.round(Math.max(-1, Math.min(1, ox)) * 32767);
            normalsOct[o2 + 1] = Math.round(Math.max(-1, Math.min(1, oy)) * 32767);
        }

        // _extractSurfaceNetsPass already emits consistent outward CCW manifold quads.

        // WebGL2 reserves 0xFFFF for mandatory primitive restart on UNSIGNED_SHORT
        const indices = (vCount < 65535)
            ? new Uint16Array(idxBuf.subarray(0, iCount))
            : new Uint32Array(idxBuf.subarray(0, iCount));

        const out = {
            positions,
            normalsOct,
            enclosure: ob.encBuf.slice(0, vCount * 4),
            resIds: ob.resBuf.slice(0, vCount),
            indices,
            indexBits: vCount < 65535 ? 16 : 32,
            vertexCount: vCount,
            triCount: (iCount / 3) | 0,
            centre: [cx, cy, cz],
            radius: Math.sqrt(maxR2),
            caOnly: !!caOnly,
        };
        if (extra) Object.assign(out, extra);
        return out;
    }

    /**
     * Build Gaussian density Surface Nets mesh + 3-scale enclosure AO.
     * Adapted from molart/src/geometry/surface.ts (MIT License).
     */
    function buildGaussianSurface(atomData, options) {
        if (!atomData || !atomData.coords || !atomData.coords.length) return null;
        if (options && options.maxPoints !== undefined && !(Number(options.maxPoints) > 0)) return null;
        const o = Object.assign({
            sigma: 1.9,
            iso: 1.0,
            spacing: 1.1,
            maxPoints: 800000,
            adaptSmall: true,
            softProbe: false,
            caOnly: false,
        }, options || {});
        o.sigma = Math.max(0.4, Number.isFinite(Number(o.sigma)) ? Number(o.sigma) : 1.9);
        o.iso = Math.max(0.05, Number.isFinite(Number(o.iso)) ? Number(o.iso) : 1.0);
        o.spacing = Math.max(0.25, Number.isFinite(Number(o.spacing)) ? Number(o.spacing) : 1.1);
        const mpNum = Number(o.maxPoints);
        o.maxPoints = Number.isFinite(mpNum) ? Math.min(20000000, Math.max(4096, Math.floor(mpNum))) : 800000;

        const rawCoords = atomData.coords;
        const rawOwners = atomData.owners;
        const rawChains = atomData.chains;
        const totalAtoms = (rawCoords.length / 3) | 0;
        if (!totalAtoms) return null;

        const caOnly = !!(o.caOnly || atomData.caOnly);
        let nRes = atomData.nResidues;
        if (!(nRes > 0)) {
            if (rawOwners && rawOwners.length) {
                const uniqOwners = new Set();
                for (let i = 0; i < rawOwners.length; i++) {
                    if (rawOwners[i] >= 0) uniqOwners.add(rawOwners[i]);
                }
                nRes = uniqOwners.size || Math.max(1, Math.round(totalAtoms / 8));
            } else {
                nRes = 100;
            }
        }
        const small = (o.adaptSmall && !caOnly) ? Math.max(0, Math.min(1, (300 - nRes) / 200)) : 0;
        const shrink = 1 - 0.36 * small;
        const baseSigma = caOnly ? Math.max(o.sigma, 3.3) : o.sigma * shrink;
        const iso = o.iso * Math.pow(shrink, 2.2);

        // Group atoms by chain ID
        const byChain = new Map();
        for (let a = 0; a < totalAtoms; a++) {
            const x = rawCoords[a * 3], y = rawCoords[a * 3 + 1], z = rawCoords[a * 3 + 2];
            if (!Number.isFinite(x) || !Number.isFinite(y) || !Number.isFinite(z)) continue;
            const cid = rawChains ? rawChains[a] : 0;
            let list = byChain.get(cid);
            if (!list) { list = []; byChain.set(cid, list); }
            list.push(a);
        }
        if (byChain.size === 0) return null;

        const ob = _makeOutBuffers(Math.max(4096, Math.min(262144, totalAtoms * 4)));
        const splatScratch = { cap: 0, ex: null, ey: null, ez: null, dy2: null, dz2: null };

        for (const atomIndices of byChain.values()) {
            const nAtoms = atomIndices.length;
            if (!nAtoms) continue;
            let loX = Infinity, loY = Infinity, loZ = Infinity;
            let hiX = -Infinity, hiY = -Infinity, hiZ = -Infinity;
            for (let a = 0; a < nAtoms; a++) {
                const idx = atomIndices[a] * 3;
                const x = rawCoords[idx], y = rawCoords[idx + 1], z = rawCoords[idx + 2];
                if (x < loX) loX = x; if (x > hiX) hiX = x;
                if (y < loY) loY = y; if (y > hiY) hiY = y;
                if (z < loZ) loZ = z; if (z > hiZ) hiZ = z;
            }

            let sigma = baseSigma;
            let cut = 3.5 * sigma;
            let h = o.spacing;
            const countPts = (hh, c) =>
                (Math.ceil((hiX - loX + 2 * (c + 2 * hh)) / hh) + 1)
                * (Math.ceil((hiY - loY + 2 * (c + 2 * hh)) / hh) + 1)
                * (Math.ceil((hiZ - loZ + 2 * (c + 2 * hh)) / hh) + 1);
            for (let iter = 0; iter < 64 && countPts(h, cut) > o.maxPoints; iter++) h *= 1.15;

            // Large single-chain inflation guard (e.g. 28S rRNA / viral capsid)
            if (h > 0.95 * sigma) {
                sigma = Math.max(sigma, h * 1.08);
                cut = 3.5 * sigma;
                for (let iter = 0; iter < 64 && countPts(h, cut) > o.maxPoints; iter++) {
                    h *= 1.15;
                    sigma = Math.max(baseSigma, h * 1.08);
                    cut = 3.5 * sigma;
                }
            }
            if (countPts(h, cut) > o.maxPoints) continue;

            const nx = Math.ceil((hiX - loX + 2 * (cut + 2 * h)) / h) + 1;
            const ny = Math.ceil((hiY - loY + 2 * (cut + 2 * h)) / h) + 1;
            const nz = Math.ceil((hiZ - loZ + 2 * (cut + 2 * h)) / h) + 1;
            const orgX = loX - cut - 2 * h, orgY = loY - cut - 2 * h, orgZ = loZ - cut - 2 * h;
            const totalGrid = nx * ny * nz;
            const V = new Float32Array(totalGrid);
            const W = new Float32Array(totalGrid);
            const O = new Int32Array(totalGrid);
            O.fill(-1);

            _splatGaussianGrid({
                V, W, O,
                coords: rawCoords,
                owners: rawOwners,
                indices: atomIndices,
                count: nAtoms,
                orgX, orgY, orgZ, h, nx, ny, nz, padBound: 0,
                sigma, cut, scratch: splatScratch,
            });

            // Coarse 4 A Gaussian field on 3 A grid for wide cleft AO (capped for outliers)
            let ch = 3, cs = 4, ccut = 2.5 * cs;
            const coarseCap = Math.min(o.maxPoints, 500000);
            const coarsePts = (cStep, cPad) =>
                (Math.ceil((hiX - loX + 2 * (cPad + cStep)) / cStep) + 2)
                * (Math.ceil((hiY - loY + 2 * (cPad + cStep)) / cStep) + 2)
                * (Math.ceil((hiZ - loZ + 2 * (cPad + cStep)) / cStep) + 2);
            for (let iter = 0; iter < 64 && coarsePts(ch, ccut) > coarseCap; iter++) {
                ch *= 1.25;
                cs = Math.max(4, ch * 1.2);
                ccut = 2.5 * cs;
            }
            const cnx = Math.ceil((hiX - loX + 2 * (ccut + ch)) / ch) + 2;
            const cny = Math.ceil((hiY - loY + 2 * (ccut + ch)) / ch) + 2;
            const cnz = Math.ceil((hiZ - loZ + 2 * (ccut + ch)) / ch) + 2;
            const corgX = loX - ccut - ch, corgY = loY - ccut - ch, corgZ = loZ - ccut - ch;
            const C = (cnx * cny * cnz <= coarseCap) ? new Float32Array(cnx * cny * cnz) : null;
            const invCh = 1 / ch;
            if (C) {
                _splatGaussianGrid({
                    V: C,
                    coords: rawCoords,
                    indices: atomIndices,
                    count: nAtoms,
                    orgX: corgX, orgY: corgY, orgZ: corgZ, h: ch,
                    nx: cnx, ny: cny, nz: cnz, padBound: 0,
                    sigma: cs, cut: ccut, scratch: splatScratch,
                });
            }
            const cFull = 0.09 * Math.pow(2 * Math.PI * cs * cs, 1.5);
            const invCFull = 1 / cFull;
            const cMaxX = cnx - 1.001, cMaxY = cny - 1.001, cMaxZ = cnz - 1.001;
            const cnxy = cnx * cny;
            const sampleCoarse = (x, y, z) => (C ? _trilinearSample(C, cnx, cnxy, cMaxX, cMaxY, cMaxZ, corgX, corgY, corgZ, invCh, invCh, invCh, x, y, z) : 0);
            const gradE = Math.min(h * 0.75, sigma * 0.65);
            const d1 = Math.max(1.3, 1.257 * sigma), d2 = Math.max(3.0, 2.571 * sigma);
            const invIso = 1 / iso;
            const evalCone = (cone, vx, vy, vz, gx, gy, gz, ux, uy, uz, wx, wy, wz, sampleScalar) => {
                const d = cone.dist, cc = cone.cc, dirs = cone.dirs, nPts = cone.nPts;
                let acc = sampleScalar(vx + gx * d, vy + gy * d, vz + gz * d) * invIso;
                if (acc > 1) acc = 1;
                const gxC = gx * cc, gyC = gy * cc, gzC = gz * cc;
                for (let q = 0; q < nPts; q++) {
                    const ca = dirs[q * 2], sa = dirs[q * 2 + 1];
                    const dx = gxC + ux * ca + wx * sa;
                    const dy = gyC + uy * ca + wy * sa;
                    const dz = gzC + uz * ca + wz * sa;
                    let s = sampleScalar(vx + dx * d, vy + dy * d, vz + dz * d) * invIso;
                    if (s > 1) s = 1;
                    acc += s;
                }
                return acc * cone.invDen;
            };
            const sampleAo = (vx, vy, vz, gx, gy, gz, sampleScalar, outAo) => {
                let near, far;
                if (o.softProbe) {
                    let ux = gy, uy = -gx, uz = 0;
                    if (Math.abs(gz) > 0.9) { ux = 0; uy = gz; uz = -gy; }
                    const ul = Math.hypot(ux, uy, uz) || 1;
                    const invUl = 1 / ul;
                    ux *= invUl; uy *= invUl; uz *= invUl;
                    const wx = gy * uz - gz * uy, wy = gz * ux - gx * uz, wz = gx * uy - gy * ux;
                    near = 0.5 * (
                        evalCone(_SOFT_NEAR_CONES[0], vx, vy, vz, gx, gy, gz, ux, uy, uz, wx, wy, wz, sampleScalar)
                        + evalCone(_SOFT_NEAR_CONES[1], vx, vy, vz, gx, gy, gz, ux, uy, uz, wx, wy, wz, sampleScalar)
                    );
                    far = (
                        evalCone(_SOFT_FAR_CONES[0], vx, vy, vz, gx, gy, gz, ux, uy, uz, wx, wy, wz, sampleScalar)
                        + evalCone(_SOFT_FAR_CONES[1], vx, vy, vz, gx, gy, gz, ux, uy, uz, wx, wy, wz, sampleScalar)
                        + evalCone(_SOFT_FAR_CONES[2], vx, vy, vz, gx, gy, gz, ux, uy, uz, wx, wy, wz, sampleScalar)
                    ) * (1 / 3);
                } else {
                    near = sampleScalar(vx + gx * d1, vy + gy * d1, vz + gz * d1) * invIso;
                    far = sampleScalar(vx + gx * d2, vy + gy * d2, vz + gz * d2) * invIso;
                }
                const wide = C ? Math.min(1, sampleCoarse(vx + gx * 5, vy + gy * 5, vz + gz * 5) * invCFull) : 0;
                outAo[0] = near;
                outAo[1] = far;
                outAo[2] = wide;
            };

            _extractSurfaceNetsPass(V, nx, ny, nz, orgX, orgY, orgZ, h, h, h, iso, 1, {
                W, O, gradEx: gradE, gradEy: gradE, gradEz: gradE, sampleAo,
            }, ob);
        }

        return _finalizeSurfaceNetsMesh(ob, caOnly, { closed: true });
    }

    function _estimatePointLatticeSpacing(pts, nPts) {
        const sample = Math.min(nPts, 600);
        const step = Math.max(1, Math.floor(nPts / sample));
        const hist = new Map();
        let prevX = NaN, prevY = NaN, prevZ = NaN;
        for (let i = 0; i < nPts; i += step) {
            const p = i * 3;
            const x = pts[p], y = pts[p + 1], z = pts[p + 2];
            if (!Number.isFinite(x) || !Number.isFinite(y) || !Number.isFinite(z)) continue;
            if (Number.isFinite(prevX)) {
                const diffs = [Math.abs(x - prevX), Math.abs(y - prevY), Math.abs(z - prevZ)];
                for (let k = 0; k < 3; k++) {
                    const d = diffs[k];
                    if (d >= 0.3 && d <= 3.5) {
                        const q = Math.round(d * 20) / 20;
                        hist.set(q, (hist.get(q) || 0) + 1);
                    }
                }
            }
            prevX = x; prevY = y; prevZ = z;
        }
        let bestQ = 1.2, bestC = 0;
        for (const [q, c] of hist) {
            if (c > bestC) { bestC = c; bestQ = q; }
        }
        return bestQ;
    }

    function _smoothField3D(src, nx, ny, nz, passes) {
        let a = src;
        let b = new Float32Array(src.length);
        const nxy = nx * ny;
        for (let p = 0; p < passes; p++) {
            b.set(a);
            for (let k = 1; k < nz - 1; k++) {
                const kOff = k * nxy;
                for (let j = 1; j < ny - 1; j++) {
                    const jOff = j * nx + kOff;
                    for (let i = 1; i < nx - 1; i++) {
                        const q = i + jOff;
                        const s = a[q] * 6 + a[q - 1] + a[q + 1] + a[q - nx] + a[q + nx] + a[q - nxy] + a[q + nxy];
                        b[q] = s * (1 / 12);
                    }
                }
            }
            const tmp = a; a = b; b = tmp;
        }
        return a;
    }

    /**
     * Extract watertight scalar-field isosurface contours via Surface Nets from either:
     * 1) Regular 3D grid `{ values, dims:[nx,ny,nz], origin?, spacing? }`, or
     * 2) Scattered lattice points `{ points, values, spacing?, splatRadius?, smoothPasses? }`.
     * Supports `sign: 'positive' | 'negative' | 'both'`, encoding positive (1) / negative (2)
     * lobe ids into vertex `resIds` for multi-lobe coloring and interactive toggling.
     */
    function _applyTransformToOutBuffers(ob, xf) {
        if (!xf || !ob || !ob.vCount) return;
        const t = xf.t;
        const u = xf.u;
        const pBuf = ob.pBuf;
        const nBuf = ob.nBuf;
        const vCount = ob.vCount;
        const m0 = u[4] * u[8] - u[5] * u[7];
        const m1 = u[5] * u[6] - u[3] * u[8];
        const m2 = u[3] * u[7] - u[4] * u[6];
        const m3 = u[2] * u[7] - u[1] * u[8];
        const m4 = u[0] * u[8] - u[2] * u[6];
        const m5 = u[1] * u[6] - u[0] * u[7];
        const m6 = u[1] * u[5] - u[2] * u[4];
        const m7 = u[2] * u[3] - u[0] * u[5];
        const m8 = u[0] * u[4] - u[1] * u[3];
        const det = u[0] * m0 + u[1] * m1 + u[2] * m2;
        const nSign = det < 0 ? -1 : 1;
        for (let i = 0; i < vCount; i++) {
            const o3 = i * 3;
            const x = pBuf[o3], y = pBuf[o3 + 1], z = pBuf[o3 + 2];
            pBuf[o3] = t[0] + u[0] * x + u[1] * y + u[2] * z;
            pBuf[o3 + 1] = t[1] + u[3] * x + u[4] * y + u[5] * z;
            pBuf[o3 + 2] = t[2] + u[6] * x + u[7] * y + u[8] * z;
            const nx = nBuf[o3], ny = nBuf[o3 + 1], nz = nBuf[o3 + 2];
            const rx = (m0 * nx + m1 * ny + m2 * nz) * nSign;
            const ry = (m3 * nx + m4 * ny + m5 * nz) * nSign;
            const rz = (m6 * nx + m7 * ny + m8 * nz) * nSign;
            const rl = Math.hypot(rx, ry, rz) || 1;
            nBuf[o3] = rx / rl;
            nBuf[o3 + 1] = ry / rl;
            nBuf[o3 + 2] = rz / rl;
        }
        if (det < 0) {
            const idxBuf = ob.idxBuf;
            for (let t0 = 0; t0 + 2 < ob.iCount; t0 += 3) {
                const tmp = idxBuf[t0 + 1];
                idxBuf[t0 + 1] = idxBuf[t0 + 2];
                idxBuf[t0 + 2] = tmp;
            }
        }
    }

    function buildScalarFieldIsosurface(fieldSpec, options) {
        if (!fieldSpec) return null;
        const o = Object.assign({
            iso: 0.25,
            sign: null,
            spacing: null,
            smoothPasses: null,
            splatRadius: null,
            maxPoints: 1400000,
            posOwner: 1,
            negOwner: 2,
        }, options || {});
        const isoRaw = Number(fieldSpec.iso !== undefined ? fieldSpec.iso : o.iso);
        if (!Number.isFinite(isoRaw)) return null;
        const mpRaw = Number(fieldSpec.maxPoints !== undefined ? fieldSpec.maxPoints : o.maxPoints);
        if (Number.isFinite(mpRaw) && mpRaw <= 0) return null;
        const maxPoints = Number.isFinite(mpRaw) ? Math.min(20000000, Math.max(4096, Math.floor(mpRaw))) : 1400000;

        let V = null;
        let nx = 0, ny = 0, nz = 0;
        let orgX = 0, orgY = 0, orgZ = 0;
        let hx = 1, hy = 1, hz = 1;
        const isArrOrView = (x) => Array.isArray(x) || ArrayBuffer.isView(x);
        const finitePos = (v, fb) => {
            const n = Number(v);
            return (Number.isFinite(n) && n > 0) ? Math.max(0.1, n) : fb;
        };

        if (fieldSpec.dims && isArrOrView(fieldSpec.dims) && fieldSpec.dims.length >= 3 && fieldSpec.values) {
            const gnx = Math.floor(Number(fieldSpec.dims[0])), gny = Math.floor(Number(fieldSpec.dims[1])), gnz = Math.floor(Number(fieldSpec.dims[2]));
            if (!Number.isFinite(gnx) || !Number.isFinite(gny) || !Number.isFinite(gnz)
                || gnx < 2 || gny < 2 || gnz < 2 || fieldSpec.values.length < gnx * gny * gnz) {
                return null;
            }
            const sp = fieldSpec.spacing ?? o.spacing ?? 1.0;
            if (isArrOrView(sp)) {
                hx = finitePos(sp[0], 1.0);
                hy = finitePos(sp[1], hx);
                hz = finitePos(sp[2], hx);
            } else {
                hx = hy = hz = finitePos(sp, 1.0);
            }
            const gOrg = (isArrOrView(fieldSpec.origin) && fieldSpec.origin.length >= 3) ? fieldSpec.origin : [0, 0, 0];
            // Pad by 1 zero shell on all 6 sides so lobes touching grid faces stay closed/watertight
            nx = gnx + 2; ny = gny + 2; nz = gnz + 2;
            if (nx * ny * nz > maxPoints) return null;
            const o0 = Number(gOrg[0]), o1 = Number(gOrg[1]), o2 = Number(gOrg[2]);
            orgX = (Number.isFinite(o0) ? o0 : 0) - hx;
            orgY = (Number.isFinite(o1) ? o1 : 0) - hy;
            orgZ = (Number.isFinite(o2) ? o2 : 0) - hz;
            V = new Float32Array(nx * ny * nz);
            const src = fieldSpec.values;
            for (let k = 0; k < gnz; k++) {
                for (let j = 0; j < gny; j++) {
                    const sBase = j * gnx + k * gnx * gny;
                    const dBase = 1 + (j + 1) * nx + (k + 1) * nx * ny;
                    for (let i = 0; i < gnx; i++) {
                        const vv = Number(src[sBase + i]);
                        if (Number.isFinite(vv)) V[dBase + i] = Math.max(-1e30, Math.min(1e30, vv));
                    }
                }
            }
            const sm = fieldSpec.smoothPasses !== undefined ? (fieldSpec.smoothPasses | 0)
                : (o.smoothPasses !== null ? (o.smoothPasses | 0) : 0);
            if (sm > 0) V = _smoothField3D(V, nx, ny, nz, Math.min(4, sm));
        } else if (fieldSpec.points && fieldSpec.values) {
            const pts = _normPointsF32(fieldSpec.points);
            if (!pts) return null;
            const rawVals = fieldSpec.values;
            const nPts = Math.min((pts.length / 3) | 0, rawVals.length | 0);
            if (!nPts) return null;

            let loX = Infinity, loY = Infinity, loZ = Infinity;
            let hiX = -Infinity, hiY = -Infinity, hiZ = -Infinity;
            let finiteN = 0;
            for (let i = 0; i < nPts; i++) {
                const v = Number(rawVals[i]);
                const p3 = i * 3;
                const x = pts[p3], y = pts[p3 + 1], z = pts[p3 + 2];
                if (!Number.isFinite(v) || !Number.isFinite(x) || !Number.isFinite(y) || !Number.isFinite(z)) continue;
                finiteN++;
                if (x < loX) loX = x; if (x > hiX) hiX = x;
                if (y < loY) loY = y; if (y > hiY) hiY = y;
                if (z < loZ) loZ = z; if (z > hiZ) hiZ = z;
            }
            if (!finiteN) return null;

            const spRaw = fieldSpec.spacing ?? o.spacing;
            let h = (typeof spRaw === 'number' && spRaw > 0.1) ? spRaw : _estimatePointLatticeSpacing(pts, nPts);
            h = Math.max(0.3, Math.min(4.0, h));
            let sigma = (typeof (fieldSpec.splatRadius ?? o.splatRadius) === 'number' && (fieldSpec.splatRadius ?? o.splatRadius) > 0.1)
                ? Number(fieldSpec.splatRadius ?? o.splatRadius)
                : Math.max(0.55, 0.88 * h);
            let cut = 2.4 * sigma;
            const countPts = (hh, pad) =>
                (Math.ceil((hiX - loX + 2 * (pad + 2 * hh)) / hh) + 2)
                * (Math.ceil((hiY - loY + 2 * (pad + 2 * hh)) / hh) + 2)
                * (Math.ceil((hiZ - loZ + 2 * (pad + 2 * hh)) / hh) + 2);
            for (let iter = 0; iter < 64 && countPts(h, cut) > maxPoints; iter++) {
                h *= 1.15;
                sigma = Math.max(sigma, 0.88 * h);
                cut = 2.4 * sigma;
            }
            if (countPts(h, cut) > maxPoints) return null;
            hx = hy = hz = h;
            orgX = loX - cut - 2 * h;
            orgY = loY - cut - 2 * h;
            orgZ = loZ - cut - 2 * h;
            nx = Math.ceil((hiX - loX + 2 * (cut + 2 * h)) / h) + 2;
            ny = Math.ceil((hiY - loY + 2 * (cut + 2 * h)) / h) + 2;
            nz = Math.ceil((hiZ - loZ + 2 * (cut + 2 * h)) / h) + 2;

            const nxy = nx * ny;
            const total = nxy * nz;
            V = new Float32Array(total);
            const W = new Float32Array(total);
            _splatGaussianGrid({
                V, W,
                vals: rawVals,
                coords: pts,
                count: nPts,
                orgX, orgY, orgZ, h, nx, ny, nz, padBound: 1,
                sigma, cut,
                scratch: { cap: 0, ex: null, ey: null, ez: null, dy2: null, dz2: null },
            });
            for (let q = 0; q < total; q++) {
                const w = W[q];
                if (w > 1e-4) {
                    const env = w < 0.45 ? (w / 0.45) : 1.0;
                    V[q] = (V[q] / w) * env;
                }
            }
            const sm = fieldSpec.smoothPasses !== undefined ? (fieldSpec.smoothPasses | 0)
                : (o.smoothPasses !== null ? (o.smoothPasses | 0) : 1);
            if (sm > 0) V = _smoothField3D(V, nx, ny, nz, Math.min(4, sm));
        } else {
            return null;
        }

        const signMode = String(fieldSpec.sign || o.sign || (isoRaw < 0 ? 'negative' : 'positive')).toLowerCase();
        const ob = _makeOutBuffers(8192);
        const absIso = Math.abs(isoRaw) > 0 ? Math.abs(isoRaw) : 1e-5;
        if (signMode === 'both') {
            _extractSurfaceNetsPass(V, nx, ny, nz, orgX, orgY, orgZ, hx, hy, hz, absIso, 1, { fixedOwner: o.posOwner }, ob);
            _extractSurfaceNetsPass(V, nx, ny, nz, orgX, orgY, orgZ, hx, hy, hz, -absIso, -1, { fixedOwner: o.negOwner }, ob);
        } else if (signMode === 'negative') {
            const negIso = isoRaw < 0 ? isoRaw : -absIso;
            _extractSurfaceNetsPass(V, nx, ny, nz, orgX, orgY, orgZ, hx, hy, hz, negIso, -1, { fixedOwner: o.negOwner }, ob);
        } else {
            const posIso = isoRaw > 0 ? isoRaw : absIso;
            _extractSurfaceNetsPass(V, nx, ny, nz, orgX, orgY, orgZ, hx, hy, hz, posIso, 1, { fixedOwner: o.posOwner }, ob);
        }
        const xf = normalizeTransform(fieldSpec.transform || o.transform);
        if (xf) _applyTransformToOutBuffers(ob, xf);
        return _finalizeSurfaceNetsMesh(ob, false, {
            isIsosurface: true,
            closed: !!(fieldSpec.points || fieldSpec.dims),
        });
    }

    function _spatialCellKey(ix, iy, iz) {
        if (ix >= -65536 && ix < 65536 && iy >= -65536 && iy < 65536 && iz >= -65536 && iz < 65536) {
            return ((ix + 65536) * 131072 + (iy + 65536)) * 131072 + (iz + 65536);
        }
        return `${ix},${iy},${iz}`;
    }

    /** Build a uniform spatial grid index (default 4 A cells) over valid finite 3D points. */
    function buildSpatialHash(positions, cellSize) {
        const h = (cellSize > 0) ? cellSize : 4.0;
        const inv = 1 / h;
        const n = (positions.length / 3) | 0;
        const cells = new Map();
        for (let i = 0; i < n; i++) {
            const o = i * 3;
            const x = positions[o], y = positions[o + 1], z = positions[o + 2];
            if (!Number.isFinite(x) || !Number.isFinite(y) || !Number.isFinite(z)) continue;
            const k = _spatialCellKey(Math.floor(x * inv), Math.floor(y * inv), Math.floor(z * inv));
            let arr = cells.get(k);
            if (!arr) { arr = []; cells.set(k, arr); }
            arr.push(i);
        }
        return { cellSize: h, invCell: inv, cells, count: n, keyOf: _spatialCellKey };
    }

    function _buildFlatPointGrid(positions, cellSize) {
        const h = (cellSize > 0) ? cellSize : 4.0;
        const inv = 1 / h;
        const n = (positions.length / 3) | 0;
        let minX = Infinity, minY = Infinity, minZ = Infinity;
        let maxX = -Infinity, maxY = -Infinity, maxZ = -Infinity;
        let validCount = 0;
        for (let i = 0; i < n; i++) {
            const o = i * 3;
            const x = positions[o], y = positions[o + 1], z = positions[o + 2];
            if (!Number.isFinite(x) || !Number.isFinite(y) || !Number.isFinite(z)) continue;
            validCount++;
            if (x < minX) minX = x; if (x > maxX) maxX = x;
            if (y < minY) minY = y; if (y > maxY) maxY = y;
            if (z < minZ) minZ = z; if (z > maxZ) maxZ = z;
        }
        if (!validCount) return null;
        const ox = Math.floor(minX * inv) * h;
        const oy = Math.floor(minY * inv) * h;
        const oz = Math.floor(minZ * inv) * h;
        const gx = Math.floor((maxX - ox) * inv) + 1;
        const gy = Math.floor((maxY - oy) * inv) + 1;
        const gz = Math.floor((maxZ - oz) * inv) + 1;
        const gridN = gx * gy * gz;
        if (!(gridN > 0 && gridN <= 500000)) return null;

        const counts = new Int32Array(gridN);
        const ptCell = new Int32Array(n);
        const gxy = gx * gy;
        for (let i = 0; i < n; i++) {
            const o = i * 3;
            const x = positions[o], y = positions[o + 1], z = positions[o + 2];
            if (!Number.isFinite(x) || !Number.isFinite(y) || !Number.isFinite(z)) {
                ptCell[i] = -1;
                continue;
            }
            let ix = Math.floor((x - ox) * inv); if (ix < 0) ix = 0; else if (ix >= gx) ix = gx - 1;
            let iy = Math.floor((y - oy) * inv); if (iy < 0) iy = 0; else if (iy >= gy) iy = gy - 1;
            let iz = Math.floor((z - oz) * inv); if (iz < 0) iz = 0; else if (iz >= gz) iz = gz - 1;
            const c = ix + gx * iy + iz * gxy;
            ptCell[i] = c;
            counts[c]++;
        }
        const cellStart = new Int32Array(gridN + 1);
        let acc = 0;
        for (let c = 0; c < gridN; c++) {
            const k = counts[c];
            cellStart[c] = acc;
            counts[c] = acc;
            acc += k;
        }
        cellStart[gridN] = acc;
        const cellPts = new Int32Array(validCount);
        const cellPos = new Float32Array(validCount * 3);
        for (let i = 0; i < n; i++) {
            const c = ptCell[i];
            if (c < 0) continue;
            const slot = counts[c]++;
            cellPts[slot] = i;
            const o3 = i * 3, s3 = slot * 3;
            cellPos[s3] = positions[o3];
            cellPos[s3 + 1] = positions[o3 + 1];
            cellPos[s3 + 2] = positions[o3 + 2];
        }
        return { h, inv, ox, oy, oz, gx, gy, gz, gxy, minX, minY, minZ, maxX, maxY, maxZ, cellStart, cellPts, cellPos };
    }

    function _buildShellOffsets(rc, cellH) {
        const side = 2 * rc + 1;
        const arr = [];
        const h2 = cellH * cellH;
        for (let dz = -rc; dz <= rc; dz++) {
            const mz = dz === 0 ? 0 : (Math.abs(dz) - 1);
            for (let dy = -rc; dy <= rc; dy++) {
                const my = dy === 0 ? 0 : (Math.abs(dy) - 1);
                for (let dx = -rc; dx <= rc; dx++) {
                    const mx = dx === 0 ? 0 : (Math.abs(dx) - 1);
                    const minD2 = (mx * mx + my * my + mz * mz) * h2;
                    const ctrD2 = dx * dx + dy * dy + dz * dz;
                    arr.push({ dx, dy, dz, minD2, ctrD2 });
                }
            }
        }
        arr.sort((a, b) => (a.minD2 - b.minD2) || (a.ctrD2 - b.ctrD2));
        const len = side * side * side;
        const dx = new Int16Array(len);
        const dy = new Int16Array(len);
        const dz = new Int16Array(len);
        const minD2 = new Float64Array(len);
        for (let i = 0; i < len; i++) {
            dx[i] = arr[i].dx;
            dy[i] = arr[i].dy;
            dz[i] = arr[i].dz;
            minD2[i] = arr[i].minD2;
        }
        return { len, dx, dy, dz, minD2 };
    }

    /**
     * Softened IDW projection of point-cloud channel values onto surface vertices.
     * Supports reusing precomputed sparse neighbor weights across multiple channels.
     */
    function projectPointsToSurface(surfPositions, surfCentre, cloudPositions, cloudValues, opts) {
        const o = opts || {};
        const vCount = (surfPositions.length / 3) | 0;
        if (!vCount || !cloudValues) return null;
        const cutoff = (o.cutoff > 0) ? o.cutoff : 6.5;
        const eps = (o.eps > 0) ? o.eps : 0.25;
        const power = (o.power > 0) ? o.power : 2;
        const rawMaxK = o.maxNeighbors !== undefined ? o.maxNeighbors : o.maxK;
        const maxK = (rawMaxK > 0) ? (rawMaxK | 0) : 12;
        const cell = (o.cellSize > 0) ? o.cellSize : 4.0;

        // Reuse precomputed sparse weight table only when caller does not specify mismatched IDW parameters
        const w0 = o.weights;
        if (w0 && w0.vCount === vCount && (w0.maxK > 0)
            && ((o.maxNeighbors === undefined && o.maxK === undefined) || w0.maxK === maxK)
            && (o.cutoff === undefined || w0.cutoff === undefined || Math.abs(w0.cutoff - cutoff) < 1e-9)
            && (o.eps === undefined || w0.eps === undefined || Math.abs(w0.eps - eps) < 1e-9)
            && (o.power === undefined || w0.power === undefined || Math.abs(w0.power - power) < 1e-9)
            && (o.cellSize === undefined || w0.cellSize === undefined || Math.abs(w0.cellSize - cell) < 1e-9)) {
            const { nbrIdx, nbrW } = w0;
            const wMaxK = w0.maxK;
            const values = new Float32Array(vCount);
            for (let vi = 0; vi < vCount; vi++) {
                const base = vi * wMaxK;
                let wSum = 0, valSum = 0;
                for (let k = 0; k < wMaxK; k++) {
                    const idx = nbrIdx[base + k];
                    if (idx < 0) break;
                    const v = cloudValues[idx];
                    if (!Number.isFinite(v)) continue;
                    const w = nbrW[base + k];
                    wSum += w;
                    valSum += w * v;
                }
                values[vi] = wSum > 0 ? (valSum / wSum) : NaN;
            }
            return { values, weights: w0 };
        }

        if (!cloudPositions || !cloudPositions.length) return null;
        const sc = surfCentre || [0, 0, 0];
        const nbrIdx = o.returnWeights ? new Int32Array(vCount * maxK) : null;
        if (nbrIdx) nbrIdx.fill(-1);
        const nbrW = o.returnWeights ? new Float32Array(vCount * maxK) : null;
        const values = new Float32Array(vCount);
        const maxSearchR = cutoff * 2;
        const scx = sc[0], scy = sc[1], scz = sc[2];
        const topIdx = new Int32Array(maxK);
        const topD2 = new Float64Array(maxK);

        const flat = !o.grid ? _buildFlatPointGrid(cloudPositions, cell) : null;
        if (flat) {
            const { h, inv, ox, oy, oz, gx, gy, gz, gxy, minX, minY, minZ, maxX, maxY, maxZ, cellStart, cellPts, cellPos } = flat;
            const rc1 = Math.ceil(cutoff * inv);
            const rc2 = Math.ceil(maxSearchR * inv);
            const sh1 = _buildShellOffsets(rc1, h);
            const sh2 = (rc2 === rc1) ? sh1 : _buildShellOffsets(rc2, h);

            const queryFlat = (vx, vy, vz, rad, sh) => {
                let curRad2 = rad * rad;
                const ci = Math.floor((vx - ox) * inv);
                const cj = Math.floor((vy - oy) * inv);
                const ck = Math.floor((vz - oz) * inv);
                const sLen = sh.len, sdx = sh.dx, sdy = sh.dy, sdz = sh.dz, sMin = sh.minD2;
                let kFound = 0;
                let worstD2 = -1, worstSlot = 0;
                for (let m = 0; m < sLen; m++) {
                    if (kFound === maxK && sMin[m] > curRad2 + 1e-7) break;
                    const ix = ci + sdx[m];
                    if (ix < 0 || ix >= gx) continue;
                    const iy = cj + sdy[m];
                    if (iy < 0 || iy >= gy) continue;
                    const iz = ck + sdz[m];
                    if (iz < 0 || iz >= gz) continue;
                    const c = ix + gx * iy + iz * gxy;
                    const start = cellStart[c];
                    const end = cellStart[c + 1];
                    if (start === end) continue;
                    const bx0 = ox + ix * h, by0 = oy + iy * h, bz0 = oz + iz * h;
                    const ex = vx < bx0 ? (bx0 - vx) : (vx > bx0 + h ? (vx - bx0 - h) : 0);
                    const ey = vy < by0 ? (by0 - vy) : (vy > by0 + h ? (vy - by0 - h) : 0);
                    const ez = vz < bz0 ? (bz0 - vz) : (vz > bz0 + h ? (vz - bz0 - h) : 0);
                    if (ex * ex + ey * ey + ez * ez > curRad2 + 1e-7) continue;

                    for (let p = start; p < end; p++) {
                        const p3 = p * 3;
                        const rx = cellPos[p3] - vx;
                        const ry = cellPos[p3 + 1] - vy;
                        const rz = cellPos[p3 + 2] - vz;
                        const d2 = rx * rx + ry * ry + rz * rz;
                        if (d2 > curRad2) continue;
                        const origIdx = cellPts[p];
                        if (kFound < maxK) {
                            topIdx[kFound] = origIdx;
                            topD2[kFound] = d2;
                            if (d2 > worstD2) { worstD2 = d2; worstSlot = kFound; }
                            kFound++;
                            if (kFound === maxK) curRad2 = worstD2;
                        } else if (d2 < worstD2) {
                            topIdx[worstSlot] = origIdx;
                            topD2[worstSlot] = d2;
                            worstD2 = topD2[0]; worstSlot = 0;
                            for (let q = 1; q < maxK; q++) {
                                if (topD2[q] > worstD2) { worstD2 = topD2[q]; worstSlot = q; }
                            }
                            curRad2 = worstD2;
                        }
                    }
                }
                return kFound;
            };

            const aabbLoX = minX - maxSearchR, aabbHiX = maxX + maxSearchR;
            const aabbLoY = minY - maxSearchR, aabbHiY = maxY + maxSearchR;
            const aabbLoZ = minZ - maxSearchR, aabbHiZ = maxZ + maxSearchR;
            for (let vi = 0; vi < vCount; vi++) {
                const v3 = vi * 3;
                const vx = surfPositions[v3] + scx;
                const vy = surfPositions[v3 + 1] + scy;
                const vz = surfPositions[v3 + 2] + scz;
                if (!Number.isFinite(vx) || !Number.isFinite(vy) || !Number.isFinite(vz)
                    || vx < aabbLoX || vx > aabbHiX || vy < aabbLoY || vy > aabbHiY || vz < aabbLoZ || vz > aabbHiZ) {
                    values[vi] = NaN;
                    continue;
                }
                let kFound = queryFlat(vx, vy, vz, cutoff, sh1);
                if (kFound === 0) kFound = queryFlat(vx, vy, vz, maxSearchR, sh2);
                if (kFound === 0) {
                    values[vi] = NaN;
                    continue;
                }
                values[vi] = _finalizeIdwVertex(vi, kFound, maxK, topIdx, topD2, eps, power, cloudValues, nbrIdx, nbrW);
            }
            return {
                values,
                weights: nbrIdx ? { vCount, maxK, cutoff, eps, power, cellSize: cell, nbrIdx, nbrW } : null,
            };
        }

        const grid = o.grid || buildSpatialHash(cloudPositions, cell);
        const inv = grid.invCell;
        const cells = grid.cells;
        const keyOf = grid.keyOf || _spatialCellKey;

        const coarseH = Math.max(maxSearchR, cell * 2);
        const coarseInv = 1 / coarseH;
        const coarseCells = new Set();
        let cMinX = Infinity, cMinY = Infinity, cMinZ = Infinity;
        let cMaxX = -Infinity, cMaxY = -Infinity, cMaxZ = -Infinity;
        for (let pi = 0; pi + 2 < cloudPositions.length; pi += 3) {
            const x = cloudPositions[pi], y = cloudPositions[pi + 1], z = cloudPositions[pi + 2];
            if (!Number.isFinite(x) || !Number.isFinite(y) || !Number.isFinite(z)) continue;
            if (x < cMinX) cMinX = x; if (x > cMaxX) cMaxX = x;
            if (y < cMinY) cMinY = y; if (y > cMaxY) cMaxY = y;
            if (z < cMinZ) cMinZ = z; if (z > cMaxZ) cMaxZ = z;
            coarseCells.add(_spatialCellKey(Math.floor(x * coarseInv), Math.floor(y * coarseInv), Math.floor(z * coarseInv)));
        }
        const hasCoarse = (cMinX <= cMaxX);
        const hasAnyNearbyCoarse = (vx, vy, vz) => {
            if (!hasCoarse) return false;
            if (vx < cMinX - maxSearchR || vx > cMaxX + maxSearchR
                || vy < cMinY - maxSearchR || vy > cMaxY + maxSearchR
                || vz < cMinZ - maxSearchR || vz > cMaxZ + maxSearchR) return false;
            const xi = Math.floor(vx * coarseInv), yj = Math.floor(vy * coarseInv), zk = Math.floor(vz * coarseInv);
            for (let dz = -1; dz <= 1; dz++) {
                for (let dy = -1; dy <= 1; dy++) {
                    for (let dx = -1; dx <= 1; dx++) {
                        if (coarseCells.has(_spatialCellKey(xi + dx, yj + dy, zk + dz))) return true;
                    }
                }
            }
            return false;
        };

        const queryRadius = (vx, vy, vz, rad) => {
            const rad2 = rad * rad;
            const rc = Math.ceil(rad * inv);
            const ci = Math.floor(vx * inv), cj = Math.floor(vy * inv), ck = Math.floor(vz * inv);
            let kFound = 0;
            let worstD2 = -1, worstSlot = 0;
            for (let dz = -rc; dz <= rc; dz++) {
                for (let dy = -rc; dy <= rc; dy++) {
                    for (let dx = -rc; dx <= rc; dx++) {
                        const list = cells.get(keyOf(ci + dx, cj + dy, ck + dz));
                        if (!list) continue;
                        for (let m = 0; m < list.length; m++) {
                            const pi = list[m];
                            const po = pi * 3;
                            const rx = cloudPositions[po] - vx;
                            const ry = cloudPositions[po + 1] - vy;
                            const rz = cloudPositions[po + 2] - vz;
                            const d2 = rx * rx + ry * ry + rz * rz;
                            if (d2 > rad2) continue;
                            if (kFound < maxK) {
                                topIdx[kFound] = pi; topD2[kFound] = d2;
                                if (d2 > worstD2) { worstD2 = d2; worstSlot = kFound; }
                                kFound++;
                            } else if (d2 < worstD2) {
                                topIdx[worstSlot] = pi; topD2[worstSlot] = d2;
                                worstD2 = topD2[0]; worstSlot = 0;
                                for (let q = 1; q < maxK; q++) {
                                    if (topD2[q] > worstD2) { worstD2 = topD2[q]; worstSlot = q; }
                                }
                            }
                        }
                    }
                }
            }
            return kFound;
        };

        for (let vi = 0; vi < vCount; vi++) {
            const v3 = vi * 3;
            const vx = surfPositions[v3] + scx;
            const vy = surfPositions[v3 + 1] + scy;
            const vz = surfPositions[v3 + 2] + scz;
            if (!hasAnyNearbyCoarse(vx, vy, vz)) {
                values[vi] = NaN;
                continue;
            }
            let kFound = queryRadius(vx, vy, vz, cutoff);
            if (kFound === 0) kFound = queryRadius(vx, vy, vz, maxSearchR);
            if (kFound === 0) {
                values[vi] = NaN;
                continue;
            }
            values[vi] = _finalizeIdwVertex(vi, kFound, maxK, topIdx, topD2, eps, power, cloudValues, nbrIdx, nbrW);
        }

        return {
            values,
            weights: nbrIdx ? { vCount, maxK, cutoff, eps, power, cellSize: cell, nbrIdx, nbrW } : null,
        };
    }

    return {
        collectModeAAtoms,
        filterHeavyAtoms,
        normalizeGaussianOptions,
        extractGaussianInput,
        normalizeTransform,
        extractIsosurfaceInput,
        buildGaussianSurface,
        buildScalarFieldIsosurface,
        buildSpatialHash,
        projectPointsToSurface,
    };
}

if (typeof window !== 'undefined') {
    window.py2dmolSurfaceMesher = _py2dmolInitSurfaceMesher();
}
