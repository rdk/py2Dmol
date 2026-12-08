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
            const chName = chains ? String(chains[i] || 'A') : 'A';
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
        o.maxPoints = Math.max(4096, Number.isFinite(Number(o.maxPoints)) ? (Number(o.maxPoints) | 0) : 800000);

        const rawCoords = atomData.coords;
        const rawOwners = atomData.owners;
        const rawChains = atomData.chains;
        const totalAtoms = (rawCoords.length / 3) | 0;
        if (!totalAtoms) return null;

        const caOnly = !!(o.caOnly || atomData.caOnly);
        const nRes = atomData.nResidues || (rawOwners ? rawOwners.length : 100);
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

        // Growable output buffers (TypedArrays avoid huge GC'd number[])
        let vCap = Math.max(4096, Math.min(262144, totalAtoms * 4));
        let vCount = 0;
        let pBuf = new Float32Array(vCap * 3);
        let nBuf = new Float32Array(vCap * 3);
        let encBuf = new Uint8Array(vCap * 4);
        let resBuf = new Float32Array(vCap);

        let iCap = vCap * 6;
        let iCount = 0;
        let idxBuf = new Uint32Array(iCap);

        const ensureV = (need) => {
            if (vCount + need <= vCap) return;
            while (vCount + need > vCap) vCap *= 2;
            const p2 = new Float32Array(vCap * 3); p2.set(pBuf); pBuf = p2;
            const n2 = new Float32Array(vCap * 3); n2.set(nBuf); nBuf = n2;
            const e2 = new Uint8Array(vCap * 4); e2.set(encBuf); encBuf = e2;
            const r2 = new Float32Array(vCap); r2.set(resBuf); resBuf = r2;
        };
        const ensureI = (need) => {
            if (iCount + need <= iCap) return;
            while (iCount + need > iCap) iCap *= 2;
            const i2 = new Uint32Array(iCap); i2.set(idxBuf); idxBuf = i2;
        };

        // Shared 1025-entry EXP_LUT cached across sigma values
        const LUT_N = 1024;
        const EXP_LUT = new Float32Array(LUT_N + 1);
        let lutSigma = -1;
        let lutInvCut2 = 1;
        const prepLut = (sig) => {
            if (lutSigma === sig) return;
            lutSigma = sig;
            const cut = 3.5 * sig;
            const cut2 = cut * cut;
            const inv = 1 / (2 * sig * sig);
            lutInvCut2 = 1 / cut2;
            for (let k = 0; k <= LUT_N; k++) {
                const d2 = (k / LUT_N) * cut2;
                EXP_LUT[k] = Math.exp(-d2 * inv);
            }
        };

        const corner = [[0, 0, 0], [1, 0, 0], [0, 1, 0], [1, 1, 0], [0, 0, 1], [1, 0, 1], [0, 1, 1], [1, 1, 1]];
        const edges = [[0, 1], [2, 3], [4, 5], [6, 7], [0, 2], [1, 3], [4, 6], [5, 7], [0, 4], [1, 5], [2, 6], [3, 7]];
        const val = new Float64Array(8);
        const cornerW = new Float32Array(8);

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
            prepLut(sigma);

            const nx = Math.ceil((hiX - loX + 2 * (cut + 2 * h)) / h) + 1;
            const ny = Math.ceil((hiY - loY + 2 * (cut + 2 * h)) / h) + 1;
            const nz = Math.ceil((hiZ - loZ + 2 * (cut + 2 * h)) / h) + 1;
            const orgX = loX - cut - 2 * h, orgY = loY - cut - 2 * h, orgZ = loZ - cut - 2 * h;
            const totalGrid = nx * ny * nz;
            const V = new Float32Array(totalGrid);
            const W = new Float32Array(totalGrid);
            const O = new Int32Array(totalGrid);
            O.fill(-1);

            const cut2 = cut * cut;
            const rc = Math.ceil(cut / h);
            const nxy = nx * ny;
            for (let a = 0; a < nAtoms; a++) {
                const srcAtom = atomIndices[a];
                const ao = srcAtom * 3;
                const x = rawCoords[ao], y = rawCoords[ao + 1], z = rawCoords[ao + 2];
                const own = rawOwners ? rawOwners[srcAtom] : -1;
                const ci = Math.round((x - orgX) / h);
                const cj = Math.round((y - orgY) / h);
                const ck = Math.round((z - orgZ) / h);
                const k0 = Math.max(0, ck - rc), k1 = Math.min(nz - 1, ck + rc);
                const j0 = Math.max(0, cj - rc), j1 = Math.min(ny - 1, cj + rc);
                const i0 = Math.max(0, ci - rc), i1 = Math.min(nx - 1, ci + rc);
                for (let k = k0; k <= k1; k++) {
                    const dz = orgZ + k * h - z;
                    const dz2 = dz * dz;
                    const kOff = k * nxy;
                    for (let j = j0; j <= j1; j++) {
                        const dy = orgY + j * h - y;
                        const dyz2 = dy * dy + dz2;
                        if (dyz2 >= cut2) continue;
                        let q = i0 + nx * j + kOff;
                        for (let i = i0; i <= i1; i++, q++) {
                            const dx = orgX + i * h - x;
                            const d2 = dx * dx + dyz2;
                            if (d2 >= cut2) continue;
                            const tf = d2 * lutInvCut2 * LUT_N;
                            const li = tf < (LUT_N - 1) ? (tf | 0) : (LUT_N - 1);
                            const frac = tf - li;
                            const w = EXP_LUT[li] + (EXP_LUT[li + 1] - EXP_LUT[li]) * frac;
                            V[q] += w;
                            if (w > W[q]) { W[q] = w; O[q] = own; }
                        }
                    }
                }
            }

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
            const ccut2 = ccut * ccut;
            const cnx = Math.ceil((hiX - loX + 2 * (ccut + ch)) / ch) + 2;
            const cny = Math.ceil((hiY - loY + 2 * (ccut + ch)) / ch) + 2;
            const cnz = Math.ceil((hiZ - loZ + 2 * (ccut + ch)) / ch) + 2;
            const corgX = loX - ccut - ch, corgY = loY - ccut - ch, corgZ = loZ - ccut - ch;
            const C = (cnx * cny * cnz <= coarseCap) ? new Float32Array(cnx * cny * cnz) : null;
            const crc = Math.ceil(ccut / ch), cinv = 1 / (2 * cs * cs);
            if (C) {
                for (let a = 0; a < nAtoms; a++) {
                    const ao = atomIndices[a] * 3;
                    const x = rawCoords[ao], y = rawCoords[ao + 1], z = rawCoords[ao + 2];
                    const ci = Math.round((x - corgX) / ch), cj = Math.round((y - corgY) / ch), ck = Math.round((z - corgZ) / ch);
                    const k0 = Math.max(0, ck - crc), k1 = Math.min(cnz - 1, ck + crc);
                    const j0 = Math.max(0, cj - crc), j1 = Math.min(cny - 1, cj + crc);
                    const i0 = Math.max(0, ci - crc), i1 = Math.min(cnx - 1, ci + crc);
                    for (let k = k0; k <= k1; k++) {
                        const dz = corgZ + k * ch - z;
                        for (let j = j0; j <= j1; j++) {
                            const dy = corgY + j * ch - y;
                            let cq = i0 + cnx * (j + cny * k);
                            for (let i = i0; i <= i1; i++, cq++) {
                                const dx = corgX + i * ch - x;
                                const d2 = dx * dx + dy * dy + dz * dz;
                                if (d2 < ccut2) C[cq] += Math.exp(-d2 * cinv);
                            }
                        }
                    }
                }
            }
            const cFull = 0.09 * Math.pow(2 * Math.PI * cs * cs, 1.5);
            const sampleCoarse = (x, y, z) => {
                if (!C) return 0;
                const fx = Math.min(cnx - 1.001, Math.max(0, (x - corgX) / ch));
                const fy = Math.min(cny - 1.001, Math.max(0, (y - corgY) / ch));
                const fz = Math.min(cnz - 1.001, Math.max(0, (z - corgZ) / ch));
                const ii = fx | 0, jj = fy | 0, kk = fz | 0;
                const u = fx - ii, v = fy - jj, w = fz - kk;
                const q = ii + cnx * (jj + cny * kk), sx = 1, sy = cnx, sz = cnx * cny;
                const c00 = C[q] * (1 - u) + C[q + sx] * u, c10 = C[q + sy] * (1 - u) + C[q + sy + sx] * u;
                const c01 = C[q + sz] * (1 - u) + C[q + sz + sx] * u, c11 = C[q + sz + sy] * (1 - u) + C[q + sz + sy + sx] * u;
                return (c00 * (1 - v) + c10 * v) * (1 - w) + (c01 * (1 - v) + c11 * v) * w;
            };
            const sampleV = (x, y, z) => {
                const fx = Math.min(nx - 1.001, Math.max(0, (x - orgX) / h));
                const fy = Math.min(ny - 1.001, Math.max(0, (y - orgY) / h));
                const fz = Math.min(nz - 1.001, Math.max(0, (z - orgZ) / h));
                const ii = fx | 0, jj = fy | 0, kk = fz | 0;
                const u = fx - ii, v = fy - jj, w = fz - kk;
                const q = ii + nx * jj + kk * nxy;
                const c00 = V[q] * (1 - u) + V[q + 1] * u, c10 = V[q + nx] * (1 - u) + V[q + nx + 1] * u;
                const c01 = V[q + nxy] * (1 - u) + V[q + nxy + 1] * u, c11 = V[q + nxy + nx] * (1 - u) + V[q + nxy + nx + 1] * u;
                return (c00 * (1 - v) + c10 * v) * (1 - w) + (c01 * (1 - v) + c11 * v) * w;
            };

            const cellVert = new Int32Array((nx - 1) * (ny - 1) * (nz - 1));
            cellVert.fill(-1);
            const cnx1 = nx - 1, cny1 = ny - 1;
            const cat = (i, j, k) => i + cnx1 * (j + cny1 * k);
            const chainBase = vCount;
            const gradE = Math.min(h * 0.75, sigma * 0.65);
            const d1 = Math.max(1.3, 1.257 * sigma), d2 = Math.max(3.0, 2.571 * sigma);

            for (let k = 0; k < nz - 1; k++) {
                const kOff = k * nxy;
                for (let j = 0; j < ny - 1; j++) {
                    const rowOff = j * nx + kOff;
                    for (let i = 0; i < nx - 1; i++) {
                        const q0 = i + rowOff;
                        let inside = 0;
                        let bestW = -1, bestRes = -1;
                        for (let c = 0; c < 8; c++) {
                            const cc = corner[c];
                            const qc = q0 + cc[0] + cc[1] * nx + cc[2] * nxy;
                            const vv = V[qc] - iso;
                            val[c] = vv;
                            if (vv > 0) inside++;
                            const wq = W[qc];
                            if (O[qc] >= 0 && wq > bestW) {
                                bestW = wq;
                                bestRes = O[qc];
                            }
                            cornerW[c] = wq;
                        }
                        if (inside === 0 || inside === 8) continue;

                        let sx = 0, sy = 0, sz = 0, en = 0;
                        for (let ei = 0; ei < 12; ei++) {
                            const ed = edges[ei];
                            const ea = ed[0], eb = ed[1];
                            const va = val[ea], vb = val[eb];
                            if ((va > 0) === (vb > 0)) continue;
                            const t = va / (va - vb);
                            const ca = corner[ea], cb = corner[eb];
                            sx += ca[0] + (cb[0] - ca[0]) * t;
                            sy += ca[1] + (cb[1] - ca[1]) * t;
                            sz += ca[2] + (cb[2] - ca[2]) * t;
                            en++;
                        }
                        const vx = orgX + (i + sx / en) * h;
                        const vy = orgY + (j + sy / en) * h;
                        const vz = orgZ + (k + sz / en) * h;

                        let gx = sampleV(vx - gradE, vy, vz) - sampleV(vx + gradE, vy, vz);
                        let gy = sampleV(vx, vy - gradE, vz) - sampleV(vx, vy + gradE, vz);
                        let gz = sampleV(vx, vy, vz - gradE) - sampleV(vx, vy, vz + gradE);
                        const gl = Math.hypot(gx, gy, gz) || 1;
                        gx /= gl; gy /= gl; gz /= gl;

                        let near = sampleV(vx + gx * d1, vy + gy * d1, vz + gz * d1) / iso;
                        let far = sampleV(vx + gx * d2, vy + gy * d2, vz + gz * d2) / iso;
                        if (o.softProbe) {
                            let ux = gy, uy = -gx, uz = 0;
                            if (Math.abs(gz) > 0.9) { ux = 0; uy = gz; uz = -gy; }
                            const ul = Math.hypot(ux, uy, uz) || 1;
                            ux /= ul; uy /= ul; uz /= ul;
                            const wx = gy * uz - gz * uy, wy = gz * ux - gx * uz, wz = gx * uy - gy * ux;
                            const cone = (dist, tilt, nPts, rot) => {
                                let acc = Math.min(1, sampleV(vx + gx * dist, vy + gy * dist, vz + gz * dist) / iso);
                                const cc = Math.cos(tilt), sn = Math.sin(tilt);
                                for (let q = 0; q < nPts; q++) {
                                    const a = rot + (q * 2 * Math.PI) / nPts;
                                    const ca = Math.cos(a) * sn, sa = Math.sin(a) * sn;
                                    const dx = gx * cc + ux * ca + wx * sa;
                                    const dy = gy * cc + uy * ca + wy * sa;
                                    const dz = gz * cc + uz * ca + wz * sa;
                                    acc += Math.min(1, sampleV(vx + dx * dist, vy + dy * dist, vz + dz * dist) / iso);
                                }
                                return acc / (nPts + 1);
                            };
                            near = 0.5 * (cone(1.2, 0.5, 5, 0) + cone(1.8, 0.7, 5, 0.6));
                            far = (cone(2.6, 0.45, 5, 0.3) + cone(3.6, 0.6, 6, 0.9) + cone(4.8, 0.5, 6, 0.1)) / 3;
                        }
                        const wide = Math.min(1, sampleCoarse(vx + gx * 5, vy + gy * 5, vz + gz * 5) / cFull);

                        ensureV(1);
                        const vi = vCount++;
                        cellVert[cat(i, j, k)] = vi - chainBase;
                        const p3 = vi * 3;
                        pBuf[p3] = vx; pBuf[p3 + 1] = vy; pBuf[p3 + 2] = vz;
                        nBuf[p3] = gx; nBuf[p3 + 1] = gy; nBuf[p3 + 2] = gz;
                        resBuf[vi] = bestRes;
                        const e4 = vi * 4;
                        encBuf[e4] = Math.min(255, Math.max(0, Math.round(Math.min(2, near) * 127.5)));
                        encBuf[e4 + 1] = Math.min(255, Math.max(0, Math.round(Math.min(2, far) * 127.5)));
                        encBuf[e4 + 2] = Math.min(255, Math.max(0, Math.round(Math.min(1, wide) * 255)));
                        encBuf[e4 + 3] = bestRes >= 0 ? 255 : 0;
                    }
                }
            }

            const emitQuad = (a, b, c, d, flip) => {
                if (a < 0 || b < 0 || c < 0 || d < 0) return;
                a += chainBase; b += chainBase; c += chainBase; d += chainBase;
                ensureI(6);
                if (flip) {
                    idxBuf[iCount++] = a; idxBuf[iCount++] = c; idxBuf[iCount++] = b;
                    idxBuf[iCount++] = a; idxBuf[iCount++] = d; idxBuf[iCount++] = c;
                } else {
                    idxBuf[iCount++] = a; idxBuf[iCount++] = b; idxBuf[iCount++] = c;
                    idxBuf[iCount++] = a; idxBuf[iCount++] = c; idxBuf[iCount++] = d;
                }
            };
            for (let k = 1; k < nz - 1; k++) {
                for (let j = 1; j < ny - 1; j++) {
                    for (let i = 1; i < nx - 1; i++) {
                        const q0 = i + nx * j + k * nxy;
                        const v0 = V[q0] > iso;
                        if (v0 !== (V[q0 + 1] > iso)) {
                            emitQuad(cellVert[cat(i, j - 1, k - 1)], cellVert[cat(i, j, k - 1)], cellVert[cat(i, j, k)], cellVert[cat(i, j - 1, k)], !v0);
                        }
                        if (v0 !== (V[q0 + nx] > iso)) {
                            emitQuad(cellVert[cat(i - 1, j, k - 1)], cellVert[cat(i, j, k - 1)], cellVert[cat(i, j, k)], cellVert[cat(i - 1, j, k)], v0);
                        }
                        if (v0 !== (V[q0 + nxy] > iso)) {
                            emitQuad(cellVert[cat(i - 1, j - 1, k)], cellVert[cat(i, j - 1, k)], cellVert[cat(i, j, k)], cellVert[cat(i - 1, j, k)], !v0);
                        }
                    }
                }
            }
        }

        if (!vCount || !iCount) return null;

        // Recenter positions around bounding center & verify CCW triangle winding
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

        // Verify CCW triangle winding against outward gradient normals
        for (let t = 0; t < iCount; t += 3) {
            const a = idxBuf[t], b = idxBuf[t + 1], c = idxBuf[t + 2];
            const a3 = a * 3, b3 = b * 3, c3 = c * 3;
            const ux = positions[b3] - positions[a3], uy = positions[b3 + 1] - positions[a3 + 1], uz = positions[b3 + 2] - positions[a3 + 2];
            const vx = positions[c3] - positions[a3], vy = positions[c3 + 1] - positions[a3 + 1], vz = positions[c3 + 2] - positions[a3 + 2];
            const fx = uy * vz - uz * vy, fy = uz * vx - ux * vz, fz = ux * vy - uy * vx;
            const nx = nBuf[a3] + nBuf[b3] + nBuf[c3];
            const ny = nBuf[a3 + 1] + nBuf[b3 + 1] + nBuf[c3 + 1];
            const nz = nBuf[a3 + 2] + nBuf[b3 + 2] + nBuf[c3 + 2];
            if (fx * nx + fy * ny + fz * nz < 0) {
                idxBuf[t + 1] = c;
                idxBuf[t + 2] = b;
            }
        }

        // WebGL2 reserves 0xFFFF for mandatory primitive restart on UNSIGNED_SHORT
        const indices = (vCount < 65535)
            ? new Uint16Array(idxBuf.subarray(0, iCount))
            : new Uint32Array(idxBuf.subarray(0, iCount));

        return {
            positions,
            normalsOct,
            enclosure: encBuf.slice(0, vCount * 4),
            resIds: resBuf.slice(0, vCount),
            indices,
            indexBits: vCount < 65535 ? 16 : 32,
            vertexCount: vCount,
            triCount: (iCount / 3) | 0,
            centre: [cx, cy, cz],
            radius: Math.sqrt(maxR2),
            caOnly,
        };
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
        const maxK = (o.maxNeighbors > 0) ? (o.maxNeighbors | 0) : 12;
        const cell = (o.cellSize > 0) ? o.cellSize : 4.0;

        // Reuse precomputed sparse weight table only when caller does not specify mismatched IDW parameters
        const w0 = o.weights;
        if (w0 && w0.vCount === vCount && (w0.maxK > 0)
            && (o.maxNeighbors === undefined || w0.maxK === maxK)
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
        const grid = o.grid || buildSpatialHash(cloudPositions, cell);
        const inv = grid.invCell;
        const cells = grid.cells;
        const keyOf = grid.keyOf || _spatialCellKey;

        const nbrIdx = o.returnWeights ? new Int32Array(vCount * maxK) : null;
        if (nbrIdx) nbrIdx.fill(-1);
        const nbrW = o.returnWeights ? new Float32Array(vCount * maxK) : null;
        const values = new Float32Array(vCount);

        const maxSearchR = cutoff * 2;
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

        const topIdx = new Int32Array(maxK);
        const topW = new Float64Array(maxK);

        const queryRadius = (vx, vy, vz, rad) => {
            const rad2 = rad * rad;
            const rc = Math.ceil(rad * inv);
            const ci = Math.floor(vx * inv), cj = Math.floor(vy * inv), ck = Math.floor(vz * inv);
            let kFound = 0;
            let minTopW = Infinity, minSlot = 0;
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
                            const denom = d2 + eps;
                            const w = power === 2 ? (1 / denom) : Math.pow(denom, -0.5 * power);
                            if (kFound < maxK) {
                                topIdx[kFound] = pi; topW[kFound] = w;
                                if (w < minTopW) { minTopW = w; minSlot = kFound; }
                                kFound++;
                            } else if (w > minTopW) {
                                topIdx[minSlot] = pi; topW[minSlot] = w;
                                minTopW = topW[0]; minSlot = 0;
                                for (let q = 1; q < maxK; q++) {
                                    if (topW[q] < minTopW) { minTopW = topW[q]; minSlot = q; }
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
            const vx = surfPositions[v3] + sc[0];
            const vy = surfPositions[v3 + 1] + sc[1];
            const vz = surfPositions[v3 + 2] + sc[2];
            if (!hasAnyNearbyCoarse(vx, vy, vz)) {
                values[vi] = NaN;
                continue;
            }
            let kFound = queryRadius(vx, vy, vz, cutoff);
            if (kFound === 0 && cutoff * 2 > cutoff) {
                kFound = queryRadius(vx, vy, vz, cutoff * 2);
            }
            if (kFound === 0) {
                values[vi] = NaN;
                continue;
            }
            let wSum = 0, valSum = 0;
            const base = vi * maxK;
            for (let k = 0; k < kFound; k++) {
                const idx = topIdx[k], w = topW[k];
                if (nbrIdx) { nbrIdx[base + k] = idx; nbrW[base + k] = w; }
                const v = cloudValues[idx];
                if (!Number.isFinite(v)) continue;
                wSum += w;
                valSum += w * v;
            }
            values[vi] = wSum > 0 ? (valSum / wSum) : NaN;
        }

        return {
            values,
            weights: nbrIdx ? { vCount, maxK, cutoff, eps, power, cellSize: cell, nbrIdx, nbrW } : null,
        };
    }

    return { collectModeAAtoms, buildGaussianSurface, buildSpatialHash, projectPointsToSurface };
}

if (typeof window !== 'undefined') {
    window.py2dmolSurfaceMesher = _py2dmolInitSurfaceMesher();
}
