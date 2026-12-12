// ============================================================================
// src/io/bonds.js
// -------------------------------
// AI Context: WHAT IS BONDED TO WHAT, BY ELEMENT
// - One table, read by the parser and by the renderer's distance fallback.
// ============================================================================

// ============================================================================
// TWO PARSERS, ONE QUESTION - and this is the question.
//
// A ligand's bonds are DERIVED, because most files do not say: mmCIF's
// _struct_conn carries the exceptions (covale, disulf) and not the ordinary
// bonds inside a residue. src/io/parse.js derived them with the table below;
// core/mol.js, which is what runs when a file carried no bonds at all - the
// whole NOTEBOOK path, since viewer.py only forwards bonds a caller supplied
// by hand - used ONE number, 2.0 A, for every pair of elements.
//
// Measured across every ligand in the fixtures (3PTB, 4HHB, 1HVR, 1EHZ, 2R8S:
// 243 ligand atoms) the two rules AGREE EXACTLY. That is not luck: a covalent
// bond between C, N, O, P or S is 1.2-1.8 A and the nearest non-bonded contact
// - the 1-3 distance across a tetrahedral or aromatic centre - is 2.2 A or
// more, so a line at 2.0 sits in the gap. What the flat number gets wrong is
// everything outside that band:
//
//   S-S   2.05 A   a disulfide inside a ligand, drawn as two loose spheres
//   C-I   2.14 A   an iodinated ligand, ditto
//   C-Br  1.94     inside 2.0 by 0.06, which is not a margin
//   O-O   1.48     a 1.9 A O...O contact drawn as a bond it is not
//
// So the reason to share the table is not that today's pictures are wrong. It
// is that ONE question had TWO answers, and which one you got depended on
// whether the file carried bonds - that is, on whether you were on the website
// or in a notebook. This codebase has paid for that split three times: the SAM
// cofactor drawn as one sphere, the side-chain table, and the selection mark
// reading `bonds` where the sticks read the segments.
// ============================================================================

/**
 * The longest a bond between these two elements may be, in Angstrom.
 *
 * Element names are case-insensitive and the pair is unordered. Anything not
 * named takes `fallback`, which is the caller's own flat cutoff - so a table
 * miss is exactly the behaviour there was before the table.
 */
function _py2dmolInitBonds() {
function bondMaxFor(elem1, elem2, fallback) {
    const e1 = (elem1 || '').toUpperCase();
    const e2 = (elem2 || '').toUpperCase();
    if (!e1 || !e2) return fallback;
    const pair = e1 < e2 ? (e1 + '-' + e2) : (e2 + '-' + e1);
    const v = BOND_MAX_BY_PAIR[pair];
    return (v === undefined) ? fallback : v;
}

// Typical covalent bond lengths plus about 15%. The comment on each row is the
// single-bond length it is derived from; shorter orders are covered by it.
const BOND_MAX_BY_PAIR = {
    'C-C': 1.8,   // Single: 1.54, Double: 1.34, Triple: 1.20
    'C-N': 1.7,   // Single: 1.47, Double: 1.27, Triple: 1.16
    'C-O': 1.65,  // Single: 1.43, Double: 1.20
    'C-S': 2.1,   // Single: 1.82
    'C-P': 2.1,   // Single: 1.84
    'N-N': 1.7,   // Single: 1.45, Double: 1.25
    'N-O': 1.6,   // Single: 1.40
    'N-S': 2.0,   // Single: 1.68
    'O-O': 1.7,   // Single: 1.48
    'O-S': 2.0,   // Single: 1.70
    'O-P': 1.9,   // Single: 1.63
    'S-S': 2.4,   // Single: 2.05 (disulfide bonds!)
    'P-P': 2.5,   // Single: 2.21
    // ...AND THE HALOGENS AND SELENIUM, which are the elements a flat 2.0 A
    // gets wrong on an ordinary drug-like ligand: C-I at 2.14 is outside it
    // altogether and C-Br at 1.94 is inside it by 0.06.
    'C-F': 1.6,   // Single: 1.35
    'C-CL': 2.0,  // Single: 1.77
    'BR-C': 2.2,  // Single: 1.94
    'C-I': 2.4,   // Single: 2.14
    'C-SE': 2.2,  // Single: 1.95
    'SE-SE': 2.6, // Single: 2.33
    'O-SE': 2.1,  // Single: 1.80
    // Metal-ligand bonds (typically longer). NOT the same thing as
    // coordination, which is deliberately not drawn - see _struct_conn's
    // `metalc` in CLAUDE.md; these are for a metal genuinely bonded inside a
    // ligand group. Keys must stay sorted (a <= b) because bondMaxFor sorts
    // the pair before lookup.
    'C-FE': 2.5, 'C-ZN': 2.5, 'C-MG': 2.5, 'C-CA': 2.8,
    'FE-N': 2.5, 'N-ZN': 2.5, 'MG-N': 2.5, 'CA-N': 2.8,
    'FE-O': 2.5, 'O-ZN': 2.5, 'MG-O': 2.5, 'CA-O': 2.8,
    'FE-S': 2.8, 'S-ZN': 2.8, 'MG-S': 2.8, 'CA-S': 3.0,
};

/** The largest entry, for a caller that needs one prefilter distance. */
const BOND_MAX_ANY = Object.keys(BOND_MAX_BY_PAIR)
    .reduce((m, k) => Math.max(m, BOND_MAX_BY_PAIR[k]), 0);

// ============================================================================
// THE LIGAND BONDS THE RENDERER FILLS IN, as functions the renderer and the
// tests both call.
//
// core/mol.js draws every bond a frame lists, and then, inside each ligand the
// list does not fully describe, a bond between any two atoms closer than their
// pair's limit above. So a frame's `bonds` need not be complete, and two
// loaders that hand over different lists can still draw the same ligand. The
// only way to tell whether they do is to ask the rule the renderer asks.
// It lived inside setCoords, where nothing outside a browser could reach it;
// tests/loaders.js compares the two loaders' frames in Node through these.
//
// DISTANCE BONDING IS A GUESS, AND ONLY FILLS IN WHERE THE FILE SAID NOTHING.
// A structure that carries its own connectivity - CONECT records, or a
// chemical component definition - has already been believed; re-deriving the
// same ligand from a cutoff can only agree with it or contradict it, and where
// it contradicts, the file is right. A cutoff has no way to know a bond is
// dative, or that two atoms sit close without being bonded. Measured on
// 4HHB's haem: dropping the guess loses O1A-O2A (1.54 A) and O1D-O2D (1.94 A),
// the paired oxygens of a carboxylate, never bonded to each other, and gains
// the four Fe-N coordinations (2.15-2.23 A, past the cutoff) plus two
// stretched propionate C-C. Better both ways. On BEN (3PTB) and G3A (9FOG) the
// two sets are identical.
//
// The test is per LIGAND, not per structure: a file may name the bonds of one
// ligand and say nothing about the next, and that next one still needs them
// derived. And "described" means the whole ligand, not one atom of it.
// _struct_conn records INTER-residue links - a metal coordination, a covalent
// tether to the protein - so a haem whose file mentions only the Fe-His bond
// would pass a does-any-atom-have-a-bond test and lose all 50 of its real
// ones. So only bonds with BOTH ends inside the ligand count, and every atom
// must have at least one. Partial connectivity falls through and is
// supplemented by distance; the caller's dedupe keeps that from restating
// what the list already said.
// ============================================================================

/**
 * The distance rule for two atoms of one ligand.
 *
 * `elements` is the per-position element list (or null) and `cutoffs` the
 * viewer's `config.cutoffs`. Returns `{cutoffSq, bonded(a, b, d2)}`: a pair is
 * a candidate when its squared distance is under `cutoffSq`, and a bond when
 * `bonded` agrees as well.
 *
 * `cutoffs.ligand_bond` set by a caller means that number for every pair and
 * nothing else, which is what it has always meant. Unset, the pair's own row
 * of the table above decides, and 2.0 A covers a pair it does not name.
 */
function ligandBondRule(elements, cutoffs) {
    const c = cutoffs || {};
    const flat = c.ligand_bond ?? 2.0;
    const fixed = c.ligand_bond !== undefined && c.ligand_bond !== null;
    const elems = (!fixed && elements) ? elements : null;
    // The prefilter has to be the LARGEST threshold in play or a long bond is
    // dropped before its own rule is asked.
    const cutoff = elems ? Math.max(flat, BOND_MAX_ANY) : flat;
    // ...and the pair's own answer, for a candidate that passed it.
    const bonded = elems
        ? ((a, b, d2) => d2 < Math.pow(bondMaxFor(elems[a], elems[b], flat), 2))
        : ((a, b, d2) => d2 < flat * flat);
    return { cutoffSq: cutoff * cutoff, bonded };
}

/**
 * Whether the bond list already describes a ligand, as a function of it.
 *
 * Returns `fileKnowsIt(indices, groupKey)`: true when every atom in `indices`
 * is one end of a listed bond whose other end is in `indices` too.
 *
 * ASKED OF THE BOND LIST ONCE, not once per ligand. Walking every bond to
 * answer for one ligand is fine for a structure with a haem in it and
 * quadratic for one with thousands: 7Y7A has ~8,800 ligand groups and 223,276
 * bonds, which is two billion comparisons inside setCoords. Instead every bond
 * is looked at once and charged to the group both its ends sit in, which is
 * the same question read from the other side. A position in two groups at
 * once would be charged to only one of them, so that case, and a call with no
 * group key, keep the walk.
 */
function ligandBondCover(groups, bonds) {
    let touchedByGroup = null;
    if (groups && groups.size > 0) {
        const groupOf = new Map();
        let shared = false;
        for (const [key, idxs] of groups.entries()) {
            for (const i of idxs) {
                if (groupOf.has(i)) { shared = true; break; }
                groupOf.set(i, key);
            }
            if (shared) break;
        }
        if (!shared) {
            touchedByGroup = new Map();
            for (const [b1, b2] of (bonds || [])) {
                const g = groupOf.get(b1);
                if (g === undefined || g !== groupOf.get(b2)) continue;
                let s = touchedByGroup.get(g);
                if (!s) { s = new Set(); touchedByGroup.set(g, s); }
                s.add(b1); s.add(b2);
            }
        }
    }
    return (indices, groupKey) => {
        if (!indices || indices.length < 2) return false;
        if (touchedByGroup && groupKey !== undefined) {
            const s = touchedByGroup.get(groupKey);
            return !!s && s.size === new Set(indices).size;
        }
        const inGroup = new Set(indices);
        const touched = new Set();
        for (const [b1, b2] of (bonds || [])) {
            if (inGroup.has(b1) && inGroup.has(b2)) {
                touched.add(b1);
                touched.add(b2);
            }
        }
        return touched.size === inGroup.size;
    };
}

/**
 * Every bond the distance rule fills in, handed to `emit(a, b, d2)`.
 *
 * `groups` is the ligand grouping (`mergedLigandGroups()` in the renderer: a
 * Map from a key to position indices, or null). Without one, `byChain` - the
 * ligand positions of each chain - stands in, which is what a bundle without
 * src/io/parse.js has to group by. `bonds` is the frame's list, `n` the
 * number of positions, `dist2(a, b)` the squared distance between two of
 * them, and `rule` what ligandBondRule returned.
 *
 * Pairs come out in the order setCoords has always drawn them: group by
 * group, then i before j by place in the group. A pair the list already holds
 * may come out again; deduplicating is the caller's.
 */
function fillLigandBonds(groups, byChain, bonds, n, dist2, rule, emit) {
    const fileKnowsIt = ligandBondCover(groups, bonds);
    const fill = (indices) => {
        for (let i = 0; i < indices.length; i++) {
            for (let j = i + 1; j < indices.length; j++) {
                const a = indices[i];
                const b = indices[j];
                if (a < 0 || a >= n || b < 0 || b >= n) continue;
                const d2 = dist2(a, b);
                if (d2 < rule.cutoffSq && rule.bonded(a, b, d2)) emit(a, b, d2);
            }
        }
    };
    if (groups && groups.size > 0) {
        for (const [key, indices] of groups.entries()) {
            if (!fileKnowsIt(indices, key)) fill(indices);
        }
    } else if (byChain) {
        for (const indices of byChain.values()) {
            if (!fileKnowsIt(indices)) fill(indices);
        }
    }
}

return {
    bondMaxFor,
    BOND_MAX_BY_PAIR,
    BOND_MAX_ANY,
    ligandBondRule,
    ligandBondCover,
    fillLigandBonds,
};
}

const _py2dmolBondsApi = _py2dmolInitBonds();
const {
    bondMaxFor,
    BOND_MAX_BY_PAIR,
    BOND_MAX_ANY,
    ligandBondRule,
    ligandBondCover,
    fillLigandBonds,
} = _py2dmolBondsApi;
