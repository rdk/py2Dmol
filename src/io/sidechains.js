// ============================================================================
// src/io/sidechains.js
// -----------------------------
// AI Context: SIDE CHAINS, AS COEFFICIENTS (no DOM, no dependencies)
// - buildSidechainTable and the chemistry it needs: which atoms are backbone,
//   which bonds a residue has, and how near two atoms must be to be bonded.
// - The table stores each atom in ITS RESIDUE'S OWN BACKBONE FRAME, which is
//   what makes side chains follow the backbone wherever it goes - through a
//   trajectory, through an alignment, through a re-centring.
// - CUT OUT OF src/io/parse.js so the NOTEBOOK can have it. The notebook
//   parses in Python and ships no parser at all, so a Python payload could
//   carry raw side-chain atoms and have nothing to turn them into a table.
//   Taking the whole 36 KB parser for 15 KB of chemistry was the alternative.
//   The cut was clean: tools/free_vars.js reports the range closing over
//   NOTHING, which is why it moved verbatim.
// - It needs localFrame from cartoon/geom.js, read off window at call time,
//   so it has no load-order requirement of its own beyond preceding parse.js.
// ============================================================================
// Backbone. Everything else heavy is side chain - "CB and up". OXT is the
// Terminal carboxylate oxygen, backbone by any reading.
function _py2dmolInitSidechains() {
const PROTEIN_BACKBONE_ATOMS = new Set(['N', 'CA', 'C', 'O', 'OXT']);
// The backbone atoms of a STANDARD residue that no consumer reads - the same
// set without CA. See the filter in parseCIF for why the qualifier matters.
const DROPPABLE_BACKBONE = new Set(['N', 'C', 'O', 'OXT']);
// WHAT IS ACTUALLY BONDED TO WHAT, per residue type.
//
// A side chain's connectivity is a property of the amino acid, not of the
// coordinates, so it does not have to be guessed from distances at all. The
// distance rule below is kept as a FALLBACK for residues not in this table -
// modified and non-standard ones - but wherever the residue is recognised its
// real bonds are used, and then a bond is right however stretched the geometry
// is. That is what the distance rule could not do: 4HHB has real bonds out at
// 2.2 A while non-bonded pairs in the same residue start at 2.41 A, so no
// single threshold separates them.
//
// Backbone bonds are omitted - only CA outwards is drawn. PRO's CD-N ring
// closure is a backbone bond and so is left out; the ring reads as open at the
// N, which is where the drawn side chain genuinely stops.
const PROTEIN_SIDECHAIN_BONDS = {
    ALA: [['CA', 'CB']],
    ARG: [['CA', 'CB'], ['CB', 'CG'], ['CG', 'CD'], ['CD', 'NE'], ['NE', 'CZ'],
        ['CZ', 'NH1'], ['CZ', 'NH2']],
    ASN: [['CA', 'CB'], ['CB', 'CG'], ['CG', 'OD1'], ['CG', 'ND2']],
    ASP: [['CA', 'CB'], ['CB', 'CG'], ['CG', 'OD1'], ['CG', 'OD2']],
    CYS: [['CA', 'CB'], ['CB', 'SG']],
    GLN: [['CA', 'CB'], ['CB', 'CG'], ['CG', 'CD'], ['CD', 'OE1'], ['CD', 'NE2']],
    GLU: [['CA', 'CB'], ['CB', 'CG'], ['CG', 'CD'], ['CD', 'OE1'], ['CD', 'OE2']],
    GLY: [],
    HIS: [['CA', 'CB'], ['CB', 'CG'], ['CG', 'ND1'], ['CG', 'CD2'],
        ['ND1', 'CE1'], ['CD2', 'NE2'], ['CE1', 'NE2']],
    ILE: [['CA', 'CB'], ['CB', 'CG1'], ['CB', 'CG2'], ['CG1', 'CD1']],
    LEU: [['CA', 'CB'], ['CB', 'CG'], ['CG', 'CD1'], ['CG', 'CD2']],
    LYS: [['CA', 'CB'], ['CB', 'CG'], ['CG', 'CD'], ['CD', 'CE'], ['CE', 'NZ']],
    MET: [['CA', 'CB'], ['CB', 'CG'], ['CG', 'SD'], ['SD', 'CE']],
    MSE: [['CA', 'CB'], ['CB', 'CG'], ['CG', 'SE'], ['SE', 'CE']],
    PHE: [['CA', 'CB'], ['CB', 'CG'], ['CG', 'CD1'], ['CG', 'CD2'],
        ['CD1', 'CE1'], ['CD2', 'CE2'], ['CE1', 'CZ'], ['CE2', 'CZ']],
    // PROLINE IS A RING, and the atom that closes it is a BACKBONE nitrogen.
    // Dropped with the rest of the backbone the side chain draws as an open
    // three-atom arm hanging off the CA, which is not what a proline looks
    // like anywhere else. N is kept for this residue only (see
    // SIDECHAIN_KEEP_BACKBONE) and the two bonds that make the pyrrolidine -
    // CD-N and N-CA - come with it. N-CA touches the anchor, so it is recorded
    // as a bond to the OWNING POSITION rather than between two table rows.
    PRO: [['CA', 'CB'], ['CB', 'CG'], ['CG', 'CD'], ['CD', 'N'], ['N', 'CA']],
    HYP: [['CA', 'CB'], ['CB', 'CG'], ['CG', 'CD'], ['CD', 'N'], ['N', 'CA'],
        ['CG', 'OD1']],
    SER: [['CA', 'CB'], ['CB', 'OG']],
    THR: [['CA', 'CB'], ['CB', 'OG1'], ['CB', 'CG2']],
    TRP: [['CA', 'CB'], ['CB', 'CG'], ['CG', 'CD1'], ['CG', 'CD2'],
        ['CD1', 'NE1'], ['NE1', 'CE2'], ['CD2', 'CE2'], ['CD2', 'CE3'],
        ['CE2', 'CZ2'], ['CE3', 'CZ3'], ['CZ2', 'CH2'], ['CZ3', 'CH2']],
    TYR: [['CA', 'CB'], ['CB', 'CG'], ['CG', 'CD1'], ['CG', 'CD2'],
        ['CD1', 'CE1'], ['CD2', 'CE2'], ['CE1', 'CZ'], ['CE2', 'CZ'],
        ['CZ', 'OH']],
    VAL: [['CA', 'CB'], ['CB', 'CG1'], ['CB', 'CG2']],
};

// NAMES THAT MEAN THE SAME ATOM. The table is written in PDB v3 names, and
// older files use v2 for a handful of heavy atoms - isoleucine's terminal
// carbon is CD1 in v3 and CD in v2, and selenomethionine's selenium is written
// both SE and SED. Without this an ILE from a v2 file loses its CD1 bond and
// the tip comes away. Symmetric pairs that merely swap between files - ASP's
// OD1/OD2, PHE's CD1/CD2 - need nothing here: both bond to the same parent, so
// which is which does not change the connectivity.
// ...AND THE SAME FOR A BASE, from the chemistry rather than from distances.
//
// The anchor is C4' (the trace atom the position was taken from), and the two
// sugar atoms that carry the base come with it: C4'-O4'-C1' are real bonds and
// they are what puts the ring where it belongs. Everything after C1' is the
// base itself.
//
// Written out for the same reason the protein table is: a distance rule has to
// be tuned between the shortest bond and the shortest non-bond, and it gets
// both wrong on refined-but-scattered geometry - a ring that misses one bond
// draws as an open chain, and a base with an unmodelled atom draws a bond
// across the hole. Purines and pyrimidines here, DNA and RNA both; anything
// else (a modified base) still falls to the distance rule.
const NUCLEIC_SIDECHAIN_BONDS = (() => {
    const sugar = [["C4'", "O4'"], ["O4'", "C1'"]];
    const purine = (n9) => [...sugar, ["C1'", n9]];
    const A = [...purine('N9'), ['N9', 'C8'], ['C8', 'N7'], ['N7', 'C5'],
        ['C5', 'C4'], ['C4', 'N9'], ['C4', 'N3'], ['N3', 'C2'], ['C2', 'N1'],
        ['N1', 'C6'], ['C6', 'C5'], ['C6', 'N6']];
    const G = [...purine('N9'), ['N9', 'C8'], ['C8', 'N7'], ['N7', 'C5'],
        ['C5', 'C4'], ['C4', 'N9'], ['C4', 'N3'], ['N3', 'C2'], ['C2', 'N1'],
        ['N1', 'C6'], ['C6', 'C5'], ['C6', 'O6'], ['C2', 'N2']];
    const C = [...sugar, ["C1'", 'N1'], ['N1', 'C2'], ['C2', 'N3'], ['N3', 'C4'],
        ['C4', 'C5'], ['C5', 'C6'], ['C6', 'N1'], ['C2', 'O2'], ['C4', 'N4']];
    const T = [...sugar, ["C1'", 'N1'], ['N1', 'C2'], ['C2', 'N3'], ['N3', 'C4'],
        ['C4', 'C5'], ['C5', 'C6'], ['C6', 'N1'], ['C2', 'O2'], ['C4', 'O4'],
        ['C5', 'C7']];
    const U = [...sugar, ["C1'", 'N1'], ['N1', 'C2'], ['C2', 'N3'], ['N3', 'C4'],
        ['C4', 'C5'], ['C5', 'C6'], ['C6', 'N1'], ['C2', 'O2'], ['C4', 'O4']];
    const out = {};
    // every spelling a file might use for the same residue
    for (const [names, bonds] of [[['A', 'DA', 'ADE', 'RA'], A],
        [['G', 'DG', 'GUA', 'RG'], G], [['C', 'DC', 'CYT', 'RC'], C],
        [['T', 'DT', 'THY', 'RT'], T], [['U', 'DU', 'URA', 'RU'], U]]) {
        for (const nm of names) out[nm] = bonds;
    }
    return out;
})();
// THY's methyl is C7 in the modern dictionary and C5M in older files.
const NUCLEIC_ATOM_ALIASES = { C5M: 'C7' };

// WHICH BACKBONE ATOMS A RESIDUE KEEPS. Only proline and its hydroxylated
// form, and only their N: the side chain closes a ring through it, and without
// it the ring is an arm.
const SIDECHAIN_KEEP_BACKBONE = { PRO: 'N', HYP: 'N' };

const SIDECHAIN_ATOM_ALIASES = {
    ILE: { CD: 'CD1' },
    MSE: { SED: 'SE' },
};

// WHERE A BOND STOPS BEING A BOND.
//
// Ideal side-chain bonds run 1.43 (C-O) to 1.81 (C-S), so a 1.9 cutoff looks
// generous - and is not. Refined geometry scatters, and older structures
// scatter further: on 4HHB, 69 atoms came out with no bond at all, their
// nearest neighbour sitting at 1.90-1.94 A. CA-CB, CD-CE, CE-NZ - real bonds,
// just long. Each drew as an isolated sphere beside a gap.
//
// The ceiling is the shortest NON-bonded distance in a residue: two atoms one
// bond apart from a common neighbour. Tetrahedral that is 2*1.53*sin(54.75) =
// 2.50 A, aromatic 2*1.39*sin(60) = 2.41 A. Measured over 25,946 side-chain
// atoms, atoms with an impossible number of neighbours stay flat to 2.10 and
// then break sharply - 3 at 1.90, 6 at 2.10, 109 at 2.20, 3004 at 2.40 - so a
// single threshold cannot both catch a 2.2 A bond and avoid inventing them.
//
// So there are TWO numbers. The threshold below is deliberately tight, tight
// enough that it never bonds a 1,3 pair; what it misses is repaired afterwards
// by joining each detached fragment to the rest through its single SHORTEST
// link (see the reachability pass). One shortest link per fragment cannot
// over-coordinate anything, which is what lets the repair reach further than
// the threshold safely.
//
// The repair also makes this threshold uncritical: 1.9, 2.0 and 2.1 all give
// the identical table on 4HHB, because whatever the threshold misses the
// repair puts back. It is the repair's reach below that decides the answer,
// which is where the tests are pointed.
// A NUCLEOTIDE'S BACKBONE, for the same job: everything the table must NOT
// carry. What is left is the base ring plus the two sugar atoms that hold it -
// O4' and C1' - so the drawn chain runs C4'(the trace position) - O4' - C1' -
// N9/N1 - ring, and every stick in it is a real bond. Dropping O4' as well
// would leave the base to be anchored straight to C4', which is 3.9 A of
// nothing through the middle of the sugar.
//
// Both spellings: PDB v2 wrote the primes as asterisks (C1*, O4*) and plenty
// of files still do.
const NUCLEIC_BACKBONE_ATOMS = new Set([
    'P', 'OP1', 'OP2', 'OP3', 'O1P', 'O2P', 'O3P',
    "O5'", "C5'", "C4'", "C3'", "O3'", "C2'", "O2'",
    'O5*', 'C5*', 'C4*', 'C3*', 'O3*', 'C2*', 'O2*',
]);
// The primes normalised, so one name answers for either spelling.
//
// 🔴 THE TEST BEFORE THE REPLACE, and it is worth 651 ms on a capsid. This is
// called several times per ATOM while the side-chain table is built, and
// String.replace with a regex allocates and scans whether or not there is
// anything to replace - while the asterisk spelling is a PDB v2 relic that
// almost no atom in almost any file uses. indexOf is a scan with no allocation
// and it answers "nothing to do" for essentially every name.
const primed = (nm) => ((nm && nm.indexOf('*') >= 0) ? nm.replace(/\*/g, "'") : nm);

const SIDECHAIN_BOND_MAX = 2.0;
const SIDECHAIN_BOND_MAX_SQ = SIDECHAIN_BOND_MAX * SIDECHAIN_BOND_MAX;
// The repair's reach. Below the 2.41 A aromatic 1,3 distance, so a fragment
// separated by a genuinely UNMODELLED atom - a residue whose CG was never
// built while its CD was - stays detached and is dropped rather than joined by
// a bond that does not exist.
const SIDECHAIN_LINK_MAX_SQ = 2.35 * 2.35;

/**
 * Side chains, stored so they FOLLOW THE BACKBONE WHEREVER IT GOES.
 *
 * py2Dmol keeps one position per residue, and the cartoon renderer then moves
 * that position: it is re-centred at load, rotated to face the viewer, and -
 * in the richardson preset - projected onto its sheet plane and flattened
 * (see sheetProject / sheetFlat in cartoon/geom.js). A side chain held as a
 * world coordinate would be right only in the raw file's frame and would tear
 * away from its own CA everywhere else.
 *
 * So nothing here is stored in world space. Each atom is three coefficients in
 * its residue's own backbone frame - the frame built from the CA trace by
 * localFrame() - which is invariant under translation and rotation alike. At
 * draw time the renderer rebuilds the same frame from the FINAL positions and
 * reads the coefficients back out, so the side chain arrives wherever the CA
 * ended up, at the right orientation, with no transform to keep in step.
 *
 * That frame is deliberately the renderer's own function rather than a copy of
 * it: capture and reconstruction have to agree exactly, and two
 * implementations of the same 20 lines is how they stop agreeing.
 *
 * Terminal residues have no frame of their own (localFrame needs a neighbour
 * on each side), so they borrow the nearest one that does and are stored in
 * that. It is a rigid frame either way; all it costs is that a terminus
 * follows its neighbour's flattening rather than its own, and flattening does
 * not move chain ends.
 *
 * THE CA IS NOT IN THE TABLE. It is already a drawn position - the backbone
 * runs through it - so carrying a copy would put two coincident positions on
 * top of each other, a fifth of the table (534 of 2618 atoms on 4HHB) spent
 * duplicating something the renderer had already placed, with the CA-CB bond
 * drawn to the copy rather than to the backbone. Instead the atoms that bond
 * to it are listed in `toBackbone`, and the renderer joins them to the owning
 * position itself, so the side chain hangs off the backbone that is really
 * there. The CA still takes part in the graph while the table is being built,
 * as the root everything must reach; it is simply not emitted.
 *
 * @param {Array<Array<number>>} coords - final position coordinates
 * @param {Array<object>} entries - {pos, residue} per emitted protein position
 * @returns {object|null} - the side-chain table, or null if there is nothing
 */
// Direct array-coordinate local frame avoiding per-residue {x, y, z} object allocations.
function _scLocalFrame(coords, n, i, out, stepMin, stepMax) {
    if (i < 1 || i > n - 3) return false;
    const p0 = coords[i - 1], p1 = coords[i], p2 = coords[i + 1];
    let ux = p2[0] - p1[0], uy = p2[1] - p1[1], uz = p2[2] - p1[2];
    const ul = Math.sqrt(ux * ux + uy * uy + uz * uz);
    if (ul < stepMin || ul > stepMax) return false;
    ux /= ul; uy /= ul; uz /= ul;
    const bx = p0[0] - p1[0], by = p0[1] - p1[1], bz = p0[2] - p1[2];
    let wx = uy * bz - uz * by;
    let wy = uz * bx - ux * bz;
    let wz = ux * by - uy * bx;
    const wl = Math.sqrt(wx * wx + wy * wy + wz * wz);
    if (wl < 1e-6) return false;
    wx /= wl; wy /= wl; wz /= wl;
    out[0] = ux; out[1] = uy; out[2] = uz;
    out[3] = wy * uz - wz * uy; out[4] = wz * ux - wx * uz; out[5] = wx * uy - wy * ux;
    out[6] = wx; out[7] = wy; out[8] = wz;
    return true;
}

function _scLocalFrameFlat(coords, n, i, out, stepMin, stepMax) {
    if (i < 1 || i > n - 3) return false;
    const i0 = (i - 1) * 3, i1 = i * 3, i2 = (i + 1) * 3;
    const x1 = coords[i1], y1 = coords[i1 + 1], z1 = coords[i1 + 2];
    let ux = coords[i2] - x1, uy = coords[i2 + 1] - y1, uz = coords[i2 + 2] - z1;
    const ul = Math.sqrt(ux * ux + uy * uy + uz * uz);
    if (ul < stepMin || ul > stepMax) return false;
    ux /= ul; uy /= ul; uz /= ul;
    const bx = coords[i0] - x1, by = coords[i0 + 1] - y1, bz = coords[i0 + 2] - z1;
    let wx = uy * bz - uz * by;
    let wy = uz * bx - ux * bz;
    let wz = ux * by - uy * bx;
    const wl = Math.sqrt(wx * wx + wy * wy + wz * wz);
    if (wl < 1e-6) return false;
    wx /= wl; wy /= wl; wz /= wl;
    out[0] = ux; out[1] = uy; out[2] = uz;
    out[3] = wy * uz - wz * uy; out[4] = wz * ux - wx * uz; out[5] = wx * uy - wy * ux;
    out[6] = wx; out[7] = wy; out[8] = wz;
    return true;
}

function _scIsHydrogen(a) {
    return a.element
        ? (a.element === 'H' || a.element === 'D')
        : /^[0-9]?[HD]/.test(a.atomName || '');
}

function _scFramedNear(coords, kindAt, n, p, fr, protMin, protMax, stepMin, stepMax, isFlat) {
    const lf = isFlat ? _scLocalFrameFlat : _scLocalFrame;
    let k = kindAt[p];
    if (k && lf(coords, n, p, fr, k === 2 ? stepMin : protMin, k === 2 ? stepMax : protMax)) {
        return p;
    }
    for (let d = 1; d <= 3; d++) {
        const pm = p - d;
        if (pm >= 0) {
            k = kindAt[pm];
            if (k && lf(coords, n, pm, fr, k === 2 ? stepMin : protMin, k === 2 ? stepMax : protMax)) {
                return pm;
            }
        }
        const pp = p + d;
        if (pp < n) {
            k = kindAt[pp];
            if (k && lf(coords, n, pp, fr, k === 2 ? stepMin : protMin, k === 2 ? stepMax : protMax)) {
                return pp;
            }
        }
    }
    return -1;
}

function _scRowIdx(rowName, gn, nm) {
    for (let i = gn - 1; i >= 0; i--) if (rowName[i] === nm) return i;
    return -1;
}

function _scGrowReach(from, adjN, adj, cap, reach, stack) {
    let sp = 0;
    let added = 0;
    stack[sp++] = from;
    while (sp) {
        const at0 = stack[--sp];
        const deg = adjN[at0];
        const row = at0 * cap;
        for (let k = 0; k < deg; k++) {
            const nb = adj[row + k];
            if (reach[nb]) continue;
            reach[nb] = 1;
            added++;
            stack[sp++] = nb;
        }
    }
    return added;
}

const _scPool = {
    cap: 32,
    group: new Array(32),
    gname: new Array(32),
    gOrigName: new Array(32),
    rowName: new Array(32),
    adjN: new Uint8Array(32),
    adj: new Int16Array(32 * 32),
    reach: new Uint8Array(32),
    stack: new Int16Array(32),
    rowOf: new Int32Array(32),
    linkCap: 64,
    link: new Int32Array(64),
    kindAt: new Uint8Array(0),
    fr: new Float64Array(9),
    sPos: new Int32Array(0),
    sFrameOf: new Int32Array(0),
    sCoef: new Float32Array(0),
    sOnBackbone: new Uint8Array(0),
    sBonds: new Int32Array(0),
    sToBackbone: new Int32Array(0),
};

function _scEnsureScratch(need) {
    let cap = _scPool.cap;
    while (cap < need) cap *= 2;
    _scPool.cap = cap;
    _scPool.group = new Array(cap);
    _scPool.gname = new Array(cap);
    _scPool.gOrigName = new Array(cap);
    _scPool.rowName = new Array(cap);
    _scPool.adjN = new Uint8Array(cap);
    _scPool.adj = new Int16Array(cap * cap);
    _scPool.reach = new Uint8Array(cap);
    _scPool.stack = new Int16Array(cap);
    _scPool.rowOf = new Int32Array(cap);
}

function _scGrowLinkPool() {
    const nc = _scPool.linkCap * 2;
    const l2 = new Int32Array(nc);
    l2.set(_scPool.link);
    _scPool.linkCap = nc;
    _scPool.link = l2;
    return l2;
}

function _scFilterAndSortGroup(atoms, anchorName, keepBB, backboneOf, pool) {
    const aLen = atoms.length;
    if (aLen > pool.cap) _scEnsureScratch(aLen);
    const gname = pool.gname, gOrigName = pool.gOrigName, group = pool.group;
    let gn = 0;
    for (let ai = 0; ai < aLen; ai++) {
        const a = atoms[ai];
        const el = a.element;
        if (el ? (el === 'H' || el === 'D') : _scIsHydrogen(a)) continue;
        const rawNm = a.atomName;
        const nm0 = (rawNm && rawNm.indexOf('*') >= 0) ? primed(rawNm) : rawNm;
        if (nm0 !== anchorName && nm0 !== keepBB && backboneOf.has(rawNm)) continue;
        let dup = false;
        for (let k = 0; k < gn; k++) {
            if (gOrigName[k] === rawNm) { dup = true; break; }
        }
        if (dup) continue;
        gname[gn] = nm0;
        gOrigName[gn] = rawNm;
        group[gn++] = a;
    }
    if (gn > 1 && gname[0] !== anchorName) {
        for (let k = 1; k < gn; k++) {
            if (gname[k] !== anchorName) continue;
            const ca0 = group[k], cn0 = gname[k], co0 = gOrigName[k];
            for (let m = k; m > 0; m--) {
                group[m] = group[m - 1];
                gname[m] = gname[m - 1];
                gOrigName[m] = gOrigName[m - 1];
            }
            group[0] = ca0; gname[0] = cn0; gOrigName[0] = co0;
            break;
        }
    }
    return gn;
}

function _scConnectAndReach(gn, rn, isNucleic, pool) {
    const { cap, group, gname, gOrigName, rowName, adjN, adj, reach, stack } = pool;
    let link = pool.link, linkCap = pool.linkCap;
    let linkN = 0;
    for (let k = 0; k < gn; k++) adjN[k] = 0;
    const known = isNucleic
        ? (NUCLEIC_SIDECHAIN_BONDS[rn] || NUCLEIC_SIDECHAIN_BONDS[(rn || '').trim().toUpperCase()])
        : PROTEIN_SIDECHAIN_BONDS[rn];
    if (known) {
        const alias = isNucleic ? NUCLEIC_ATOM_ALIASES : SIDECHAIN_ATOM_ALIASES[rn];
        let lookupNames = gOrigName;
        if (isNucleic || alias) {
            for (let i = 0; i < gn; i++) {
                const n0 = isNucleic ? gname[i] : gOrigName[i];
                rowName[i] = (alias && alias[n0]) || n0;
            }
            lookupNames = rowName;
        }
        for (let bi = 0; bi < known.length; bi++) {
            const bp = known[bi];
            const i = _scRowIdx(lookupNames, gn, bp[0]);
            if (i < 0) continue;
            const j = _scRowIdx(lookupNames, gn, bp[1]);
            if (j >= 0) {
                if (linkN + 2 > linkCap) { link = _scGrowLinkPool(); linkCap = pool.linkCap; }
                link[linkN++] = i; link[linkN++] = j;
                adj[i * cap + adjN[i]++] = j;
                adj[j * cap + adjN[j]++] = i;
            }
        }
    } else {
        for (let i = 0; i < gn; i++) {
            const a = group[i];
            const ax = a.x, ay = a.y, az = a.z;
            for (let j = i + 1; j < gn; j++) {
                const b = group[j];
                const dx = ax - b.x, dy = ay - b.y, dz = az - b.z;
                if (dx * dx + dy * dy + dz * dz < SIDECHAIN_BOND_MAX_SQ) {
                    if (linkN + 2 > linkCap) { link = _scGrowLinkPool(); linkCap = pool.linkCap; }
                    link[linkN++] = i; link[linkN++] = j;
                    adj[i * cap + adjN[i]++] = j;
                    adj[j * cap + adjN[j]++] = i;
                }
            }
        }
    }
    for (let k = 0; k < gn; k++) reach[k] = 0;
    reach[0] = 1;
    let reachN = 1 + _scGrowReach(0, adjN, adj, cap, reach, stack);
    while (!known) {
        let bd = SIDECHAIN_LINK_MAX_SQ; let bi = -1; let bj = -1;
        for (let i = 0; i < gn; i++) {
            if (!reach[i]) continue;
            const a = group[i];
            const ax = a.x, ay = a.y, az = a.z;
            for (let j = 0; j < gn; j++) {
                if (reach[j]) continue;
                const b = group[j];
                const dx = ax - b.x, dy = ay - b.y, dz = az - b.z;
                const d2 = dx * dx + dy * dy + dz * dz;
                if (d2 < bd) { bd = d2; bi = i; bj = j; }
            }
        }
        if (bi < 0) break;
        if (linkN + 2 > linkCap) { link = _scGrowLinkPool(); linkCap = pool.linkCap; }
        link[linkN++] = bi; link[linkN++] = bj;
        adj[bi * cap + adjN[bi]++] = bj;
        adj[bj * cap + adjN[bj]++] = bi;
        reach[bj] = 1; reachN++;
        reachN += _scGrowReach(bj, adjN, adj, cap, reach, stack);
    }
    pool.lastReachN = reachN;
    return linkN;
}

const _SC_EMPTY_TPL = { emitN: 0 };

function buildSidechainTable(coords, entries, useTemplateCache) {
    if (!entries || !entries.length) return null;
    const C = (typeof window !== 'undefined') ? window.py2dmolCartoon : null;
    const stepMin = (C && C.NUCLEIC_STEP_MIN !== undefined) ? C.NUCLEIC_STEP_MIN : 4.5;
    const stepMax = (C && C.NUCLEIC_STEP_MAX !== undefined) ? C.NUCLEIC_STEP_MAX : 7.5;
    const protMin = (C && C.CO_BOND_MIN !== undefined) ? C.CO_BOND_MIN : 3.0;
    const protMax = (C && C.CO_BOND_MAX !== undefined) ? C.CO_BOND_MAX : 4.2;

    const isFlat = ArrayBuffer.isView(coords);
    const n = isFlat ? ((coords.length / 3) | 0) : coords.length;
    const lf = isFlat ? _scLocalFrameFlat : _scLocalFrame;
    let kindAt = _scPool.kindAt;
    if (kindAt.length < n) {
        kindAt = new Uint8Array(n);
        _scPool.kindAt = kindAt;
    } else {
        kindAt.fill(0, 0, n);
    }
    const eLen = entries.length;
    for (let ei = 0; ei < eLen; ei++) {
        const e = entries[ei];
        kindAt[e.pos] = e.nucleic ? 2 : 1;
    }

    const fr = _scPool.fr;

    // Reuse _scPool scratch typed arrays up to 32k rows; slice copies exact bounds on return.
    let rowCap = Math.max(1024, eLen * 6);
    let bondCap = Math.max(1024, eLen * 10);
    let backCap = Math.max(1024, eLen * 2);
    let pos, frameOf, coef, onBackbone, bonds, toBackbone;
    if (_scPool.sPos.length >= rowCap) {
        pos = _scPool.sPos; frameOf = _scPool.sFrameOf; coef = _scPool.sCoef; onBackbone = _scPool.sOnBackbone;
        rowCap = pos.length;
    } else {
        pos = new Int32Array(rowCap);
        frameOf = new Int32Array(rowCap);
        coef = new Float32Array(rowCap * 3);
        onBackbone = new Uint8Array(rowCap);
        if (rowCap <= 32768) {
            _scPool.sPos = pos; _scPool.sFrameOf = frameOf; _scPool.sCoef = coef; _scPool.sOnBackbone = onBackbone;
        }
    }
    if (_scPool.sBonds.length >= bondCap) {
        bonds = _scPool.sBonds; bondCap = bonds.length;
    } else {
        bonds = new Int32Array(bondCap);
        if (bondCap <= 65536) _scPool.sBonds = bonds;
    }
    if (_scPool.sToBackbone.length >= backCap) {
        toBackbone = _scPool.sToBackbone; backCap = toBackbone.length;
    } else {
        toBackbone = new Int32Array(backCap);
        if (backCap <= 16384) _scPool.sToBackbone = toBackbone;
    }
    let rowN = 0; let bondN = 0; let backN = 0;
    const names = []; const elements = [];
    const protTpl = useTemplateCache ? new Map() : null;
    const nucTpl = useTemplateCache ? new Map() : null;

    for (let ei = 0; ei < eLen; ei++) {
        const e = entries[ei];
        const res = e.residue;
        const isNuc = !!e.nucleic;
        const ca = isNuc
            ? (res.c4Atom || res.atoms.find((a) => primed(a.atomName) === "C4'"))
            : res.caAtom;
        if (!ca) continue;
        const tplMap = useTemplateCache ? (isNuc ? nucTpl : protTpl) : null;
        let tpl = tplMap ? tplMap.get(res) : undefined;
        if (tpl === _SC_EMPTY_TPL) continue;

        const ePos = e.pos;
        const ek = kindAt[ePos];
        const anchor = (ek && lf(coords, n, ePos, fr, ek === 2 ? stepMin : protMin, ek === 2 ? stepMax : protMax))
            ? ePos
            : _scFramedNear(coords, kindAt, n, ePos, fr, protMin, protMax, stepMin, stepMax, isFlat);
        if (anchor < 0) continue;

        let ox, oy, oz;
        if (isFlat) {
            const a3 = anchor * 3;
            ox = coords[a3]; oy = coords[a3 + 1]; oz = coords[a3 + 2];
        } else {
            const oArr = coords[anchor];
            ox = oArr[0]; oy = oArr[1]; oz = oArr[2];
        }
        const fr0 = fr[0], fr1 = fr[1], fr2 = fr[2];
        const fr3 = fr[3], fr4 = fr[4], fr5 = fr[5];
        const fr6 = fr[6], fr7 = fr[7], fr8 = fr[8];
        const opR = e.opR || null;
        const opT = e.opT || null;

        if (tplMap) {
            if (tpl === undefined) {
                const anchorName = isNuc ? "C4'" : 'CA';
                const backboneOf = isNuc ? NUCLEIC_BACKBONE_ATOMS : PROTEIN_BACKBONE_ATOMS;
                const rn = res.resName;
                const keepBB = SIDECHAIN_KEEP_BACKBONE[rn];
                const gn = _scFilterAndSortGroup(res.atoms, anchorName, keepBB, backboneOf, _scPool);
                if (gn < 2) { tplMap.set(res, _SC_EMPTY_TPL); continue; }
                const linkN = _scConnectAndReach(gn, rn, isNuc, _scPool);
                if (_scPool.lastReachN < 2) { tplMap.set(res, _SC_EMPTY_TPL); continue; }
                const reach = _scPool.reach, rowOf = _scPool.rowOf;
                const group = _scPool.group, gname = _scPool.gname, link = _scPool.link;
                let emitN = 0;
                for (let i = 1; i < gn; i++) if (reach[i]) rowOf[i] = emitN++;
                const tAtoms = new Array(emitN);
                const tNames = new Array(emitN);
                const tElems = new Array(emitN);
                const tOnBB = new Uint8Array(emitN);
                for (let i = 1; i < gn; i++) {
                    if (!reach[i]) continue;
                    const idx = rowOf[i];
                    const a = group[i];
                    tAtoms[idx] = a;
                    tNames[idx] = a.atomName;
                    tElems[idx] = a.element || '';
                    tOnBB[idx] = (keepBB !== undefined && gname[i] === keepBB) ? 1 : 0;
                }
                const tBack = [];
                const tBonds = [];
                for (let k = 0; k + 1 < linkN; k += 2) {
                    const p1 = link[k]; const p2 = link[k + 1];
                    if (p1 === 0 || p2 === 0) {
                        const o = p1 === 0 ? p2 : p1;
                        if (o !== 0 && reach[o]) tBack.push(rowOf[o]);
                        continue;
                    }
                    if (reach[p1] && reach[p2]) {
                        tBonds.push(rowOf[p1], rowOf[p2]);
                    }
                }
                tpl = {
                    emitN,
                    atoms: tAtoms,
                    names: tNames,
                    elems: tElems,
                    onBB: tOnBB,
                    back: new Int32Array(tBack),
                    bonds: new Int32Array(tBonds),
                };
                tplMap.set(res, tpl);
            }
            const emitN = tpl.emitN;
            const base = rowN;
            while (rowN + emitN > rowCap) {
                rowCap *= 2;
                const p2 = new Int32Array(rowCap); p2.set(pos); pos = p2;
                const f2 = new Int32Array(rowCap); f2.set(frameOf); frameOf = f2;
                const c2 = new Float32Array(rowCap * 3); c2.set(coef); coef = c2;
                const b2 = new Uint8Array(rowCap); b2.set(onBackbone); onBackbone = b2;
            }
            const tAtoms = tpl.atoms, tNames = tpl.names, tElems = tpl.elems, tOnBB = tpl.onBB;
            if (opR) {
                const r0 = opR[0], r1 = opR[1], r2 = opR[2];
                const r3 = opR[3], r4 = opR[4], r5 = opR[5];
                const r6 = opR[6], r7 = opR[7], r8 = opR[8];
                const t0 = opT[0], t1 = opT[1], t2 = opT[2];
                for (let i = 0; i < emitN; i++) {
                    const a = tAtoms[i];
                    const x = a.x, y = a.y, z = a.z;
                    const dx = (r0 * x + r1 * y + r2 * z + t0) - ox;
                    const dy = (r3 * x + r4 * y + r5 * z + t1) - oy;
                    const dz = (r6 * x + r7 * y + r8 * z + t2) - oz;
                    const c0 = rowN * 3;
                    pos[rowN] = ePos;
                    frameOf[rowN] = anchor;
                    coef[c0] = dx * fr0 + dy * fr1 + dz * fr2;
                    coef[c0 + 1] = dx * fr3 + dy * fr4 + dz * fr5;
                    coef[c0 + 2] = dx * fr6 + dy * fr7 + dz * fr8;
                    onBackbone[rowN] = tOnBB[i];
                    rowN += 1;
                    names.push(tNames[i]);
                    elements.push(tElems[i]);
                }
            } else {
                for (let i = 0; i < emitN; i++) {
                    const a = tAtoms[i];
                    const dx = a.x - ox, dy = a.y - oy, dz = a.z - oz;
                    const c0 = rowN * 3;
                    pos[rowN] = ePos;
                    frameOf[rowN] = anchor;
                    coef[c0] = dx * fr0 + dy * fr1 + dz * fr2;
                    coef[c0 + 1] = dx * fr3 + dy * fr4 + dz * fr5;
                    coef[c0 + 2] = dx * fr6 + dy * fr7 + dz * fr8;
                    onBackbone[rowN] = tOnBB[i];
                    rowN += 1;
                    names.push(tNames[i]);
                    elements.push(tElems[i]);
                }
            }
            const tBack = tpl.back;
            while (backN + tBack.length > backCap) {
                backCap *= 2;
                const bk2 = new Int32Array(backCap); bk2.set(toBackbone); toBackbone = bk2;
            }
            for (let k = 0; k < tBack.length; k++) toBackbone[backN++] = base + tBack[k];
            const tBonds = tpl.bonds;
            while (bondN + tBonds.length > bondCap) {
                bondCap *= 2;
                const bd2 = new Int32Array(bondCap); bd2.set(bonds); bonds = bd2;
            }
            for (let k = 0; k < tBonds.length; k++) bonds[bondN++] = base + tBonds[k];
            continue;
        }

        const anchorName = isNuc ? "C4'" : 'CA';
        const backboneOf = isNuc ? NUCLEIC_BACKBONE_ATOMS : PROTEIN_BACKBONE_ATOMS;
        const rn = res.resName;
        const keepBB = SIDECHAIN_KEEP_BACKBONE[rn];
        const gn = _scFilterAndSortGroup(res.atoms, anchorName, keepBB, backboneOf, _scPool);
        if (gn < 2) continue;

        const base = rowN;
        const linkN = _scConnectAndReach(gn, rn, isNuc, _scPool);
        if (_scPool.lastReachN < 2) continue;

        const reach = _scPool.reach, rowOf = _scPool.rowOf;
        const group = _scPool.group, gname = _scPool.gname, link = _scPool.link;
        let emitN = 0;
        for (let i = 1; i < gn; i++) if (reach[i]) rowOf[i] = base + emitN++;
        if (opR) {
            const r0 = opR[0], r1 = opR[1], r2 = opR[2];
            const r3 = opR[3], r4 = opR[4], r5 = opR[5];
            const r6 = opR[6], r7 = opR[7], r8 = opR[8];
            const t0 = opT[0], t1 = opT[1], t2 = opT[2];
            for (let i = 1; i < gn; i++) {
                if (!reach[i]) continue;
                const a = group[i];
                const x = a.x, y = a.y, z = a.z;
                const dx = (r0 * x + r1 * y + r2 * z + t0) - ox;
                const dy = (r3 * x + r4 * y + r5 * z + t1) - oy;
                const dz = (r6 * x + r7 * y + r8 * z + t2) - oz;
                if (rowN >= rowCap) {
                    rowCap *= 2;
                    const p2 = new Int32Array(rowCap); p2.set(pos); pos = p2;
                    const f2 = new Int32Array(rowCap); f2.set(frameOf); frameOf = f2;
                    const c2 = new Float32Array(rowCap * 3); c2.set(coef); coef = c2;
                    const b2 = new Uint8Array(rowCap); b2.set(onBackbone); onBackbone = b2;
                }
                const c0 = rowN * 3;
                pos[rowN] = ePos;
                frameOf[rowN] = anchor;
                coef[c0] = dx * fr0 + dy * fr1 + dz * fr2;
                coef[c0 + 1] = dx * fr3 + dy * fr4 + dz * fr5;
                coef[c0 + 2] = dx * fr6 + dy * fr7 + dz * fr8;
                onBackbone[rowN] = (keepBB !== undefined && gname[i] === keepBB) ? 1 : 0;
                rowN += 1;
                names.push(a.atomName);
                elements.push(a.element || '');
            }
        } else {
            for (let i = 1; i < gn; i++) {
                if (!reach[i]) continue;
                const a = group[i];
                const dx = a.x - ox, dy = a.y - oy, dz = a.z - oz;
                if (rowN >= rowCap) {
                    rowCap *= 2;
                    const p2 = new Int32Array(rowCap); p2.set(pos); pos = p2;
                    const f2 = new Int32Array(rowCap); f2.set(frameOf); frameOf = f2;
                    const c2 = new Float32Array(rowCap * 3); c2.set(coef); coef = c2;
                    const b2 = new Uint8Array(rowCap); b2.set(onBackbone); onBackbone = b2;
                }
                const c0 = rowN * 3;
                pos[rowN] = ePos;
                frameOf[rowN] = anchor;
                coef[c0] = dx * fr0 + dy * fr1 + dz * fr2;
                coef[c0 + 1] = dx * fr3 + dy * fr4 + dz * fr5;
                coef[c0 + 2] = dx * fr6 + dy * fr7 + dz * fr8;
                onBackbone[rowN] = (keepBB !== undefined && gname[i] === keepBB) ? 1 : 0;
                rowN += 1;
                names.push(a.atomName);
                elements.push(a.element || '');
            }
        }
        for (let k = 0; k + 1 < linkN; k += 2) {
            const p1 = link[k]; const p2 = link[k + 1];
            if (p1 === 0 || p2 === 0) {
                const o = p1 === 0 ? p2 : p1;
                if (o !== 0 && reach[o]) {
                    if (backN >= backCap) {
                        backCap *= 2;
                        const bk2 = new Int32Array(backCap); bk2.set(toBackbone); toBackbone = bk2;
                    }
                    toBackbone[backN++] = rowOf[o];
                }
                continue;
            }
            if (reach[p1] && reach[p2]) {
                if (bondN + 2 > bondCap) {
                    bondCap *= 2;
                    const bd2 = new Int32Array(bondCap); bd2.set(bonds); bonds = bd2;
                }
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

return {
    PROTEIN_BACKBONE_ATOMS,
    DROPPABLE_BACKBONE,
    PROTEIN_SIDECHAIN_BONDS,
    NUCLEIC_SIDECHAIN_BONDS,
    NUCLEIC_ATOM_ALIASES,
    SIDECHAIN_KEEP_BACKBONE,
    SIDECHAIN_ATOM_ALIASES,
    NUCLEIC_BACKBONE_ATOMS,
    primed,
    SIDECHAIN_BOND_MAX,
    SIDECHAIN_BOND_MAX_SQ,
    SIDECHAIN_LINK_MAX_SQ,
    buildSidechainTable,
};
}

const _py2dmolSidechainsApi = _py2dmolInitSidechains();
const {
    PROTEIN_BACKBONE_ATOMS,
    DROPPABLE_BACKBONE,
    PROTEIN_SIDECHAIN_BONDS,
    NUCLEIC_SIDECHAIN_BONDS,
    NUCLEIC_ATOM_ALIASES,
    SIDECHAIN_KEEP_BACKBONE,
    SIDECHAIN_ATOM_ALIASES,
    NUCLEIC_BACKBONE_ATOMS,
    primed,
    SIDECHAIN_BOND_MAX,
    SIDECHAIN_BOND_MAX_SQ,
    SIDECHAIN_LINK_MAX_SQ,
    buildSidechainTable,
} = _py2dmolSidechainsApi;
