/* WebGL2 cartoon renderer - the same drawing as cartoon/geom.js, resident on
 * the GPU so that turning the model costs one draw call instead of one full
 * repaint.
 *
 * WHAT THIS IS NOT: a second cartoon renderer. It does not decide where a
 * ribbon goes, how wide it is, which way a helix faces or what colour anything
 * takes. It asks cartoon/geom.js for its primitives ONCE, lifts them back
 * into model space, and re-paints them from any angle. Every shading rule in
 * here is a port of a rule in that file, arrived at by measuring one against
 * the other - see tests/GPU3D_NOTES.md for what each is and why. A second
 * implementation of any of them would drift silently.
 *
 * THE CONTRACT WITH THE 2D RENDERER is three opt-in hooks, all default off:
 *   _frameProbe   emit each station's frame in MODEL space. A projected
 *                 drawing gives a frame's direction but not its SIGN.
 *   _noViewCull   keep primitives outside the viewport. Dropping them is right
 *                 for painting a frame and wrong for harvesting geometry.
 *   _probeOnly    return once the prims exist; the rest is a frame nobody sees.
 *
 * PARAMETERS ARRIVE AS AN OBJECT, never read from a document. The measurement
 * harness in tests/ builds that object from its own controls; the app builds it
 * from the renderer's own properties. One producer each, and the module has no
 * opinion about where a page keeps its state.
 */
(function () {
'use strict';

// LENGTH OF A VECTOR, WHICH IS NOT WHAT `Math.hypot` IS FOR. That builtin
// exists to survive arguments whose squares overflow or underflow a double,
// and it pays for that with a compensated summation. Nothing here is ever
// near 1e154: these are Angstroms and unit normals, and their squares live
// around 1e4. Measured over two million random triples in a 200A box the two
// answers differ 37.5% of the time, by at most 4.4e-16 relative - and ZERO of
// those differences survive `Math.fround`, which is the precision every one
// of these numbers is stored and drawn at.
const len3 = (x, y, z) => Math.sqrt(x * x + y * y + z * z);

// ---- what the consumer tells us about itself -------------------------------
// A residue map (how many backbone positions, and which generic index each
// side-chain segment belongs to), the capture canvas size, where colours come
// from, and a fallback parameter producer. All of it used to be read off the
// harness's own globals; naming it here is the whole difference between a test
// page and a module.
let resMap = { nBase: 0, sidechainMap: null };
let capW = 600;
let capH = 600;
let paletteSource = null;
let orthoVal = 1;                       // 1 = orthographic, 0 = full perspective
// DEVICE PIXELS PER DISPLAY PIXEL. The 2D renderer works in DISPLAY pixels -
// the app scales its context by the ratio and hands it CSS sizes - so the
// captured geometry and `_viewScale` are both in that space, while the WebGL
// drawing buffer is the full device size. One number reconciles them, and
// getting it wrong draws the whole structure at 1/ratio in the middle of a
// retina canvas. The harness renders 1:1 and leaves it at 1.
let pixelRatio = 1;
function setPixelRatio(k) { pixelRatio = (typeof k === 'number' && k > 0) ? k : 1; }
function setOrtho(v) { orthoVal = Math.max(0, Math.min(1, v === undefined ? 1 : v)); }
let defaultParams = () => ({});
function setResidueMap(m) { resMap = m || { nBase: 0, sidechainMap: null }; }
function setSize(w, h) { capW = w; capH = h; }
function setPaletteSource(fn) { paletteSource = fn; }
function setDefaultParams(fn) { defaultParams = fn; }
function recolour() { if (paletteSource) setPalette(paletteSource()); }

// THE PAGE BEHIND THE CANVAS. The depth blend goes toward it and the base INK
// is its opposite - a black outline vanishes on a black page, so dark mode inks
// in white. Both are the renderer's, set per frame; the harness leaves them at
// the off-white it measured against.
let PAPER = [252, 252, 250];
let INK_BASE = 0;
function setPaper(rgb, inkBase) {
    if (rgb) PAPER = rgb;
    INK_BASE = inkBase || 0;
}
function toneOf(q, c, zMin, zMax, real) {
    if (real) return [real.r, real.g, real.b];   // the renderer's own answer
    // face normal in screen space; z grows toward the eye
    const ux = q[1][0] - q[0][0], uy = q[1][1] - q[0][1], uz = q[1][2] - q[0][2];
    const vx = q[3][0] - q[0][0], vy = q[3][1] - q[0][1], vz = q[3][2] - q[0][2];
    let nx = uy * vz - uz * vy, ny = uz * vx - ux * vz, nz = ux * vy - uy * vx;
    const nl = len3(nx, ny, nz) || 1;
    nz = Math.abs(nz / nl);                       // 1 = facing the eye
    const lum = 0.72 + 0.28 * nz;
    const zc = (q[0][2] + q[1][2] + q[2][2] + q[3][2]) / 4;
    const near = zMax > zMin ? (zc - zMin) / (zMax - zMin) : 1;
    const fade = 0.55 + 0.45 * near;              // far things sink toward paper
    return [0, 1, 2].map((i) => {
        const base = [c.r, c.g, c.b][i] * lum;
        return Math.round(base * fade + PAPER[i] * (1 - fade));
    });
}

// Every filled face the cartoon emits as a quad, with its own corner depths.
// Which residue a primitive belongs to. `gs0` is an ATOM index on a stick and a
// backbone position on a ribbon, so a side-chain atom has to be mapped back to
// the residue that owns it - which is exactly what sidechainMap records.
function residueOf(p) {
    // AN EXPLICIT RESIDUE WINS. gs0 is a position with a sub-station offset on
    // top - `res + s / nseg` for a base plate - and rounding that lands on the
    // NEXT residue for every slice past the midpoint. On the last residue it
    // lands one past the end, and the visibility lookup below is a texelFetch:
    // out of range returns 0 in WebGL2, which reads as "hidden", so half of the
    // terminal base pair was culled in every nucleic structure. The 2D pass has
    // no visibility texture, which is why it was GPU-only.
    if (p.resId !== undefined) return p.resId;
    const g = p.gs0;
    if (g === undefined) return 0;
    if (!resMap || g < resMap.nBase) return Math.round(g);
    const sc = resMap.sidechainMap && resMap.sidechainMap.get(Math.round(g));
    return sc ? sc.owner : Math.round(g);
}

/**
 * @param consume  drop each prim as it is read. The prim list is the largest
 *   thing the capture allocates - 37,637 prims and 89 MB on 4UG0, 288,611 and
 *   541 MB on a capsid - and it is alive through the whole of this function on
 *   top of the faces it is being turned into. Emptying the array afterwards,
 *   which is what the caller used to do, frees it one pass too late to matter.
 *   OPT-IN, because emptying a caller's array is a surprising thing for a
 *   function to do and the lab harnesses read their prims back.
 */
let _foThinAt = new Uint8Array(64);
function _foMean(a) {
    let t = 0;
    for (let i = 0; i < a.length; i++) t += a[i];
    return t / a.length;
}

function facesOf(prims, prm, consume) {
    const P0 = prm || defaultParams();
    const skipKinds = {};
    const lines = [];
    let palComplete = true;
    const faces = [];
    let skipped = 0;
    let pieces = 0;
    const WHITE_EDGE_COL = { r: 244, g: 246, b: 240 };
    const DEF_RIB_COL = { r: 140, g: 160, b: 200 };
    const rich = P0.rich;
    for (let pi = 0; pi < prims.length; pi++) {
        const p = prims[pi];
        if (consume) prims[pi] = null;
        if (p.kind === 'rib' && p.Lp) {
            const ns = p.Lp.length;
            let kAvg = 0;
            if (p.oK) { for (let i = 0; i < p.oK.length; i++) kAvg += p.oK[i]; kAvg /= p.oK.length; }
            const bAvg = p.oB ? _foMean(p.oB) : 0;
            const lbAvg = p.oLb ? _foMean(p.oLb) : 0;
            const tAvg = p.oT ? _foMean(p.oT) : 0;
            const nAvg = p.oN ? _foMean(p.oN) : 0;
            const lnAvg = p.oLn ? _foMean(p.oLn) : nAvg;
            if (_foThinAt.length < ns) _foThinAt = new Uint8Array(ns * 2);
            const thinAt = _foThinAt;
            const pLp = p.Lp, pLm = p.Lm, pRp = p.Rp, pRm = p.Rm;
            for (let k = 0; k < ns; k++) {
                const a = pLp[k], b = pLm[k];
                const dx = a[0] - b[0];
                const dy = a[1] - b[1];
                const dz = a[2] - b[2];
                thinAt[k] = (dx * dx + dy * dy + dz * dz <= 0.0004) ? 1 : 0;
            }
            const pRes = residueOf(p);
            const pSS = p.ss;
            const capC = (rich && (pSS === 'E' || p.naRung))
                ? WHITE_EDGE_COL : (p.c || DEF_RIB_COL);
            const capSlot = p.ci !== undefined && p.ciPalette ? p.ci * 3 : -1;
            const capMode = capSlot < 0 ? 0
                : ((rich && (pSS === 'E' || p.naRung)) ? 2 : 0);
            if (p.capStart) {
                faces.push({ res: pRes, q: [pLp[0], pLm[0], pRm[0], pRp[0]], c: capC, cap: 1,
                    pal: capSlot,
                    colMode: capMode,
                    noInk: p.seam0 ? 1 : 0,
                    top: 1, kAvg: 0, iMul: 1, nl: -(p.oT ? p.oT[0] : 0) });
            }
            if (p.capEnd) {
                const e = ns - 1;
                faces.push({ res: pRes, q: [pLp[e], pLm[e], pRm[e], pRp[e]], c: capC, cap: 1,
                    pal: capSlot,
                    colMode: capMode,
                    noInk: p.seam1 ? 1 : 0,
                    top: 1, kAvg: 0, iMul: 1, nl: (p.oT ? p.oT[e] : 0) });
            }
            const pieceId = pieces++;
            const seamAbs = p.seamA === undefined ? -1 : p.seamA;
            const stBase = p.st0 || 0;
            const base = p.c || DEF_RIB_COL;
            const hasPalSlot = (p.ci !== undefined && p.ciPalette);
            const slot = hasPalSlot ? p.ci * 3 + (p.ciHalf || 0) : -1;
            const palInk = hasPalSlot ? p.ci * 3 : -1;
            const twoCand = rich && pSS === 'H' && !p.co;
            const sideEdgeWhite = !!(rich && (pSS === 'E' || p.naRung));
            const fullOut = (rich && pSS === 'E') ? 1 : 0;
            const outOnly = (p.squareLoop || !rich || p.naRung) ? 1 : 0;
            const isPlate = p.naRung ? 1 : 0;
            const bColMode = twoCand ? 3 : 0;
            const sColMode = slot < 0 ? 0 : (sideEdgeWhite ? 2 : 0);
            const sCol = sideEdgeWhite ? WHITE_EDGE_COL : base;
            const pUb = p.ub, pWa = p.wa, pTv = p.tv;
            if (!hasPalSlot && ns > 1) palComplete = false;
            for (let k = 0; k + 1 < ns; k++) {
                const gA = (seamAbs >= 0 && (stBase + k === seamAbs || stBase + k === seamAbs + 1)) ? 1 : 0;
                const gB = (seamAbs >= 0 && (stBase + k + 1 === seamAbs || stBase + k + 1 === seamAbs + 1)) ? 1 : 0;
                const thA = thinAt[k] ? 1 : 0;
                const thB = thinAt[k + 1] ? 1 : 0;
                const ubA = pUb && pUb[k], ubB = pUb && pUb[k + 1];
                const waA = pWa && pWa[k], waB = pWa && pWa[k + 1];
                const tvA = pTv && pTv[k], tvB = pTv && pTv[k + 1];
                for (let si = 0; si < 4; si++) {
                    const A = (si === 0 || si === 2) ? pLp : (si === 1 ? pLm : pRp);
                    const B = (si === 0) ? pRp : (si === 1 ? pRm : (si === 2 ? pLm : pRm));
                    const top = (si === 0 || si === 2) ? 1 : 0;
                    const isSide = si >= 2;
                    const qA0 = A[k], qB0 = B[k], qB1 = B[k + 1], qA1 = A[k + 1];
                    faces.push({ res: pRes,
                        q: [qA0, qB0, qB1, qA1],
                        c: isSide ? sCol : base,
                        sheetA: isSide ? 0 : thA,
                        sheetB: isSide ? 0 : thB,
                        iMul: 1,
                        side: isSide ? 1 : 0,
                        plate: isPlate,
                        fullOutline: fullOut,
                        outerOnly: outOnly,
                        gA, gB,
                        top, kAvg, oT: tAvg, pieceId, surf: si, st: k,
                        pal: slot,
                        palInk,
                        colMode: isSide ? sColMode : bColMode,
                        ubA, ubB, waA, waB, tvA, tvB,
                        oB: isSide ? (si === 2 ? nAvg : -nAvg) : bAvg,
                        oLb: isSide ? (si === 2 ? lnAvg : -lnAvg) : lbAvg,
                        tan: [
                            (qA1[0] + qB1[0] - qA0[0] - qB0[0]) / 2,
                            (qA1[1] + qB1[1] - qA0[1] - qB0[1]) / 2,
                            (qA1[2] + qB1[2] - qA0[2] - qB0[2]) / 2,
                        ],
                    });
                }
            }
        } else if (p.kind === 'stickFace' && p.q) {
            // KEEP THE FACES THE RENDERER CULLED. `draw` is false for a face
            // that pointed away AT THE CAPTURE VIEW, and dropping those bakes
            // one camera into the mesh: rotate the resident model and the back
            // of every stick is missing, because it was never uploaded. A
            // resident mesh has to carry the whole solid and cull per frame,
            // which is what the shader does below.
            //
            // Buried faces come along too and cost nothing: they are inside a
            // closed box, so the depth buffer hides them without being asked.
            // THE PRIM'S OWN nl (face normal . LIGHT) IS CARRIED so the
            // normal can be oriented. A quad's winding does not say which way
            // its face points, and for a stick that is fatal rather than
            // cosmetic: the wrong sign makes max(0, n.L) clamp to zero, the
            // knee is never crossed, and the side chain gets no highlight at
            // all - which is exactly how they looked.
            faces.push({ res: residueOf(p), sc: p.sc ? 1 : 0,
                q: p.q, c: p.c || { r: 200, g: 140, b: 60 },
                top: (p.surf === 1) ? 0 : 1,
                kAvg: 0,
                stick: 1,
                stationed: (p.stA && p.stB) ? 1 : 0,
                surf: p.surf,
                // A FLAT STICK IS ONE DOUBLE-SIDED QUAD. At zero thickness -
                // which plain cartoon asks for, because flatness IS its look -
                // the box collapses to a single face with nothing behind it,
                // and the renderer's rule for it is `orient it at the eye`.
                // That is a per-view decision, so it cannot be baked: carried
                // as a flag, the shader redoes it every frame. Without it the
                // stick cull deleted every side chain the moment the model
                // turned past the capture view.
                two: p.two ? 1 : 0, iMul: 1, nl: p.nl,
                // ONE FLAT COLOUR, no light. A contact is drawn as a solid so
                // it can attach to the ribbon and be occluded properly, but it
                // is an annotation and not made of anything - see `unlit` in
                // cartoon/geom.js. Shading it here while the 2D pass leaves
                // it flat is the two renderers disagreeing about what the thing
                // IS, which is the one disagreement that matters.
                unlit: p.unlit ? 1 : 0,
                // THE SQUARE THAT LIES ON THE BACKBONE. Painted like any other
                // face and never outlined: a side chain is part of its residue,
                // not an object standing on it, and a ring of ink around the
                // join draws it as a seam. See scBase in cartoon/geom.js.
                noInk: p.base ? 1 : 0,
                pal: p.ci !== undefined ? p.ci * 3 + (p.half || 0) : -1, colMode: 0,
                tan: [p.q[1][0] - p.q[0][0], p.q[1][1] - p.q[0][1], p.q[1][2] - p.q[0][2]] });
        } else if (p.kind === 'joint' && p.q && p.q.length >= 3) {
            for (let k = 1; k + 1 < p.q.length; k++) {
                faces.push({ res: residueOf(p), sc: p.sc ? 1 : 0,
                    q: [p.q[0], p.q[k], p.q[k + 1], p.q[0]],
                    c: p.c || { r: 200, g: 140, b: 60 }, top: 1, kAvg: 0, stick: 1,
                    stationed: p.pts ? 1 : 0,
                    surf: 6,
                    // A JUNCTION PLATE IS NEVER INKED, because it is not inked
                    // in the 2D pass either - and there the reason is explicit
                    // twice over: a joint prim carries no ink curves at all,
                    // and a leg's end cut is only stroked at a FREE end
                    // (`if (e.end === 0 && !prim.free0) continue`), which a
                    // junction is not. So nothing is drawn where three bonds
                    // meet, and the legs' own sides carry the outline.
                    //
                    // This pass derives its edges from geometry and has no idea
                    // what a free end is, so the plate's boundary - which lies
                    // exactly along the legs' end cuts - came out as strokes
                    // down the sides of the junction. At zero thickness the
                    // plate is double-sided, so those edges are drawn whatever
                    // way the model is turned. Hence lines at every three-way
                    // side-chain branch. noInk vetoes the whole edge, including
                    // where a leg claims the same one.
                    noInk: 1,
                    // the junction plate goes the same way as the legs it
                    // bridges: emitted once and eye-oriented at zero thickness
                    two: p.two ? 1 : 0, iMul: 1,
                    // WITHOUT THIS THE JUNCTION DOES NOT REPAINT. A three-way
                    // side-chain junction is a plate bridging its legs, and a
                    // face with no palette slot keeps whatever colour was baked
                    // when the mesh was built - so recolouring left the plates
                    // behind as wrong-coloured triangles while the legs around
                    // them changed. It takes the slot of the leg it bridges.
                    pal: p.ci !== undefined ? p.ci * 3 + (p.half || 0) : -1,
                    colMode: 0,
                    nl: p.nl,
                    tan: [p.q[k][0] - p.q[0][0], p.q[k][1] - p.q[0][1], p.q[k][2] - p.q[0][2]] });
            }
        } else if (p.kind === 'dot' && p.pA && p.rA > 0) {
            // A LONE ATOM - a metal ion, most often - IS A BALL, and the GPU
            // had no way to draw one: `dot` fell through to the skip list, so
            // every ion was simply absent from the GPU frame while the 2D pass
            // drew it. Measured on 1EHZ, {dot: 9} skipped - six magnesiums and
            // three manganeses, gone; on the 1TF6 zinc fingers, all six zincs.
            //
            // ONE QUAD, TURNED TO FACE THE EYE IN THE VERTEX SHADER, with the
            // circle and its two tones solved in the fragment. A real sphere of
            // facets was tried first and is the wrong drawing: this renderer
            // draws a lone atom as a flat disc with concentric bands (see
            // fillRound), and a lit, smoothly-shaded ball put a piece of a
            // different picture into the frame. It also cost ~50 faces an atom
            // against this one, which is 240 of them on a capsid.
            //
            // The quad is emitted as a SQUARE of the ball's diameter about the
            // centre, in projected space like every other prim, so it
            // unprojects to a square in model space and the mesh's own
            // machinery - bounds, depth range, visibility - all still work on
            // it. The shader keeps only its centre and half-diagonal.
            const R = p.r;                       // pixels, at the capture depth
            const cx = p.pA[0], cy = p.pA[1], cz = p.pA[2];
            faces.push({ res: residueOf(p),
                q: [[cx - R, cy - R, cz], [cx + R, cy - R, cz],
                    [cx + R, cy + R, cz], [cx - R, cy + R, cz]],
                c: p.c || { r: 200, g: 140, b: 60 }, top: 1, kAvg: 0, iMul: 1,
                // the shader shades it as a ball, so the mesh must not shade it
                // as a quad: unlit passes the base colour through untouched
                unlit: 1, disc: 1,
                // ...and the square's own four edges are not an outline. The
                // disc's rim is drawn by the fragment shader, which is the only
                // thing that knows where the circle actually is.
                noInk: 1,
                // A PLUGIN'S BALL HAS NO PALETTE SLOT AND MUST NOT NEED ONE: its
                // colour is its own and is baked, so recolouring the structure
                // leaves it alone - and it must not flip palComplete, which would
                // turn every recolour of the STRUCTURE into a rebuild.
                pal: p.ci !== undefined ? p.ci * 3 : (p.plugin ? -1 : (palComplete = false, -1)),
                colMode: 0, tan: [1, 0, 0] });
        } else if (p.kind === 'line' && p.pts && p.pts.length > 1) {
            // A FLAT STROKE - a contact, or a bond with no box. It is not a
            // surface and never was: the renderer draws it as a bright line of
            // its own width, from either side, and that is annotation rather
            // than structure. Carried whole and turned into ink instances once
            // the geometry is in model space.
            // ...WITH THE DEPTH BIAS AND THE ANGSTROM WIDTH, both of which
            // this dropped. A contact's projected z carries a near-surface
            // bias (geom.js: zBias) and the unprojection below takes it back
            // off - except it never arrived, so `zb` was always 0 and the
            // correction was dead code. The bias then unprojects into MODEL
            // space as half an Angstrom toward the eye, along whichever way
            // the view happened to be pointing when the mesh was built, and
            // turns with the structure from then on: the contact sits right
            // until you rotate, and snaps back the next time anything rebuilds
            // the mesh. Which is what "the old contact moves when I add
            // another one" is.
            //
            // wA went the same way, leaving the width to fall back to pixels
            // over the capture's scale - wrong under zoom.
            // ...A PLUGIN'S STROKE is told apart: it carries no dark border when
            // the plugin said noInk, and its extent counts towards the depth
            // range (see buildMeshPart) - a contact's never did and must not.
            lines.push({ pts: p.pts, c: p.c || { r: 90, g: 90, b: 90 },
                w: p.w || 1, wA: p.wA, zBias: p.zBias || 0, sel: !!p.sel,
                noInk: !!p.noInk, plugin: !!p.plugin });
        } else {
            skipped++;                            // tubes, dots, ribStrokes
            skipKinds[p.kind] = (skipKinds[p.kind] || 0) + 1;
        }
    }
    // WHAT THE MESH DOES NOT HOLD, by kind. Anything here is simply absent from
    // the GPU frame, which is how contacts and the round backbone tube went
    // missing without a word.
    window.__gpuSkipped = skipKinds;
    // ...and whether every face could be repainted from the palette. A prim
    // whose colour did NOT come from `colors` - an ss-mode colour, or any
    // per-residue override, which is what a selection is - reports ciPalette
    // false and carries a baked colour instead. The mesh can still draw it; it
    // just cannot RECOLOUR it, so a colour change has to rebuild.
    window.__gpuPaletteComplete = palComplete;
    return { faces, skipped, lines, paletteComplete: palComplete };
}

/* ------------------------------------------------------------------- CPU */

function paintCPU(cv, faces, zMin, zMax) {
    const g = cv.getContext('2d');
    g.setTransform(1, 0, 0, 1, 0, 0);
    g.fillStyle = '#fff';
    g.fillRect(0, 0, cv.width, cv.height);
    // painter's algorithm: the faces in the order the renderer sorted them
    for (const f of faces) {
        const t = toneOf(f.q, f.c, zMin, zMax, f.real);
        g.fillStyle = `rgb(${t[0]},${t[1]},${t[2]})`;
        g.beginPath();
        g.moveTo(f.q[0][0], f.q[0][1]);
        for (let i = 1; i < f.q.length; i++) g.lineTo(f.q[i][0], f.q[i][1]);
        g.closePath();
        g.fill();
    }
}

/* ------------------------------------------------------------------- GPU */

// PyMOL'S CLIP, IN THE FRAGMENT.
//
// A slab in camera space: keep what lies between uClipFar and uClipNear along
// view z and discard the rest. Per FRAGMENT, not per face, because that is what
// makes it a CUT - a ribbon crossing the plane is drawn up to it and stops, and
// the interior it exposes is open to the camera. Dropping whole faces instead
// would only remove geometry near the plane, which is hiding, not clipping.
//
// Off is uClipNear <= uClipFar, which no live slab can be (setClipSlab keeps
// them half an Angstrom apart), so one comparison turns the whole thing off.
//
// AND A SOFT EDGE, IF ONE IS ASKED FOR. uClipFade is the width in Angstrom over
// which coverage ramps 1 -> 0 outside each plane; 0 is the knife.
//
// Partial coverage is drawn by DROPPING PIXELS, not by blending: a 4x4 ordered
// dither, so a half-covered fragment keeps half its pixels and those write
// depth like any other. Blended fills would need back-to-front order this path
// does not keep - a ghost in front of the slab would paint over what should
// show through it - and this needs no order at all, is exact against whatever
// is behind it, and at export resolution the pattern is finer than the ink.
const CLIP_GLSL = `
uniform float uClipNear, uClipFar, uClipFade;
uniform vec2 uViewportOrg;
uniform int uClipPlaneCount;
uniform vec4 uClipPlanes[4];
uniform vec4 uClipView;
float clipCover(float z) {
  if (uClipPlaneCount > 0) {
    float peC = uClipView.w > 0.5 ? uClipView.w / max(0.1, uClipView.w - z) : 1.0;
    vec2 pRel = (gl_FragCoord.xy - uViewportOrg) - 0.5 * uClipView.xy;
    vec3 vPos = vec3(pRel / max(1e-6, uClipView.z * peC), z);
    for (int i = 0; i < 4; i++) {
      if (i >= uClipPlaneCount) break;
      if (dot(uClipPlanes[i].xyz, vPos) + uClipPlanes[i].w < 0.0) return 0.0;
    }
  }
  if (uClipNear <= uClipFar) return 1.0;
  float d = min(uClipNear - z, z - uClipFar);
  if (d >= 0.0) return 1.0;
  if (uClipFade <= 0.0) return 0.0;
  return max(0.0, 1.0 + d / uClipFade);
}
bool clipped(float z, float fade) {
  float c = min(clipCover(z), fade);
  if (c >= 1.0) return false;
  if (c <= 0.0) return true;
  const float BAYER[16] = float[16](
     0.0,  8.0,  2.0, 10.0,
    12.0,  4.0, 14.0,  6.0,
     3.0, 11.0,  1.0,  9.0,
    15.0,  7.0, 13.0,  5.0);
  ivec2 pxy = ivec2(gl_FragCoord.xy - uViewportOrg);
  int bi = (pxy.y - (pxy.y / 4) * 4) * 4 + (pxy.x - (pxy.x / 4) * 4);
  return c < (BAYER[bi] + 0.5) / 16.0;
}
bool clipped(float z) { return clipped(z, 1.0); }
`;

const VS = `#version 300 es
in vec2 aPos; in float aZ; in vec3 aCol;
uniform vec2 uSize; uniform vec2 uZRange;
out vec3 vCol;
out float vCull;      // the shared fragment shader reads it; nothing to cull here
out float vZv;        // view z, for the clip slab in the fragment
out float vFade;      // ...and likewise: this pass has no residue to ghost
// DECLARED BECAUSE THE FRAGMENT SHADER IS SHARED, not because this pass has
// discs. A varying the fragment reads and no vertex shader writes does not
// warn, it fails the LINK - and since both programs are built in one try
// block, the whole GPU path falls back to the 2D one with a single line in the
// console. Every disc lives in the VS3D pass; here they are always off.
out vec2 vDisc;
out float vIsDisc;
void main() {
  vDisc = vec2(0.0);
  vIsDisc = 0.0;
  vec2 ndc = vec2(aPos.x / uSize.x * 2.0 - 1.0, 1.0 - aPos.y / uSize.y * 2.0);
  // z grows toward the eye, so NEAR must become SMALL depth for gl.LESS
  float t = (aZ - uZRange.x) / max(1e-6, uZRange.y - uZRange.x);
  gl_Position = vec4(ndc, 1.0 - 2.0 * t, 1.0);
  vCol = aCol;
  vCull = 0.0;
  vZv = aZ;
  vFade = 1.0;
}`;

// RESIDENT GEOMETRY. The mesh is uploaded ONCE in model space and the camera is
// a uniform, which is the whole structural argument for a 3D port: the ribbon
// is a function of coordinates and secondary structure, not of the view, so
// turning it should not rebuild it. Recovering the model mesh from the
// captured primitives is possible because the projection is ORTHOGRAPHIC and
// therefore invertible - see unproject().
//
// The tone is computed here rather than on the CPU, from the rotated face
// normal, because a resident mesh has no CPU pass left to compute it in. This
// is the first piece of shade() actually living in a shader.
// THE RENDERER'S OWN SHADING, ported. Every input faceLum() and faceTone()
// take is a dot product of the ribbon's LOCAL FRAME with either the view
// direction or the fixed light:
//
//   oB  = ub·v     the ±b face's facing        oLb = ub·L   face normal · light
//   oT  = t·v      the tangent's dive          oK  = ub·k   inner-ness, view-FREE
//
// so the frame is all that has to travel. It is recoverable from the face
// itself - ub is the face normal, t runs along the strip - which is why this
// can be done from captured geometry at all. Rotating those two vectors by the
// camera reproduces the dots exactly, and the rest is shade() transcribed.
const VS3D = `#version 300 es
// ONE INSTANCE PER FACE: the quad's four corners and the frames at its two
// ends, with the corner chosen off gl_VertexID. Per-face values are then
// stored once instead of six times - see the emit for what that saved.
in vec3 aC0; in vec3 aC1; in vec3 aC2; in vec3 aC3;
in vec3 aNA; in vec3 aNB; in vec3 aTA; in vec3 aTB;
in vec3 aBase;
// Ten per-face scalars, packed three-to-a-vec4. WebGL2 allows 16 vertex
// attributes; declared singly these wanted 18 and the program simply failed to
// link. They are unpacked into their own names at the top of main, so the rest
// of the shader is unchanged.
in vec4 aFlags0;        // k, top, iMul, stick
in vec4 aFlags1;        // side, cap, sheet, residue
in vec4 aFlags2;        // palette slot, colour mode, -, -
out float vCull;
out float vZv;        // view z, for the clip slab in the fragment
out float vFade;      // this residue's coverage, 1 unless it has been ghosted
// where in a lone atom's disc this corner is, and whether it is one
out vec2 vDisc;
out float vIsDisc;
in vec3 aDots;          // captured oB, oLb, oT - only true at the capture view
in vec3 aFlatN;         // the FACE's own OUTWARD normal, constant over it
in vec3 aFlatShade;     // ...and the normal a FLAT face shades from
uniform mat3 uRot; uniform vec2 uSize; uniform vec2 uZRange; uniform vec2 uShadeRange;
uniform float uScale; uniform vec3 uPaper;
// WHERE THE VIEW IS CENTRED, as an offset from where it was centred when the
// mesh was captured - model space, so it goes in before the rotation. Orient
// moves the centre onto a selection; without this the mesh stays framed on
// whatever it was built around. Zero on every frame that has not moved it.
uniform vec3 uShift;
uniform float uPersp, uFL;      // 0 = orthographic; uFL is the focal length
uniform float uFlatCull;
uniform float uShowRibbon, uShowSticks;
uniform sampler2D uVis;     // RG8 texel per residue: r = cover, g = state bits
uniform float uVisW;
uniform float uVisN;    // how many residues the texture actually holds
uniform float uStateOn;
uniform vec4 uHoverTint, uSelectTint, uDimTint;
uniform sampler2D uPal;     // three texels per segment: base, half a, half b
uniform float uPalW;
uniform float uShadeAmt, uInnerShade, uHiGain, uKnee, uDepthFloor, uCel, uExact;
uniform float uTintK0, uTintK1;
// the STANDARD knee, for sticks - richardson's broad one does not apply to a solid
uniform float uStickKnee;
out vec3 vCol;

const vec3 LIGHT = normalize(vec3(-0.45, 0.6, 0.75));
const float LIGHT_AMB = 0.72, LIGHT_DIFF = 0.28, LIGHT_HI = 0.22;
const float FLAT_TONE = 0.72;

float soft(float v) { return 1.0 + (v - 1.0) * uShadeAmt; }

// CEL. It is on whenever cartoonSmooth is not true, which is the lab's case
// and the plain cartoon's, and it quantises BOTH the facing tone and the
// luminance into 8 bands before they reach shade(). A smooth shader against a
// banded reference disagrees on almost every pixel by a little - which is
// exactly what the first measurement showed.
const float CEL_LEVELS = 8.0;
float quant(float v, float lo, float hi) {
  if (hi - lo < 1e-9) return v;
  float t = clamp((v - lo) / (hi - lo), 0.0, 1.0);
  return lo + (floor(t * (CEL_LEVELS - 1.0) + 0.5) / (CEL_LEVELS - 1.0)) * (hi - lo);
}

float faceTone(float b, float isTop) {
  float a = isTop > 0.5 ? b : -b;
  return soft(0.72 + 0.28 * clamp(a / 0.4, 0.0, 1.0));
}

float faceLum(float lb, float k, float isTop, float a, float t, float iMul,
        float flatCard) {
  float nL = isTop > 0.5 ? lb : -lb;
  // A CARD IS LIT FROM WHICHEVER SIDE YOU SEE. nL is the OUTWARD normal against
  // the light, which is right for an opaque surface - a face turned away from
  // the light does not catch a highlight. A ribbon twists, so its normals sweep
  // through the light and every part of it lights somewhere.
  //
  // A base plate cannot. Every plate in a duplex is normal to the SAME axis, so
  // nL has one sign for all of them at once: point that axis away from the
  // light and not one plate highlights, at any Hilite setting, while their thin
  // sides - whose normals run across the rung - light normally. That is the
  // reported bug, and it is not a slider problem, it is orientation.
  //
  // The plate is a card with the same colour on both faces, so it takes the
  // light two-sided.
  if (flatCard > 0.5) nL = abs(nL);
  float inner = isTop > 0.5 ? k : -k;
  float q = LIGHT_AMB + LIGHT_DIFF * max(0.0, nL);
  float shadowF = inner > 0.0 ? 1.0 - uInnerShade * iMul * min(1.0, inner) : 1.0;
  q *= shadowF;
  // flatCard = a base plate: it never turns edge-on the way a ribbon does, so
  // the convergence damper does not apply. Its normal runs along the helix
  // axis, which is perpendicular to the view for any side-on look at a duplex,
  // and w collapsed to zero there - no modelling and no highlight.
  float w = flatCard > 0.5 ? 1.0
      : min(1.0, max(0.0, a) / 0.35) * min(1.0, max(0.0, 1.0 - abs(t)) / 0.3);
  float LUM_NEUTRAL = LIGHT_AMB + LIGHT_DIFF * 0.5;
  float base = soft(LUM_NEUTRAL + (q - LUM_NEUTRAL) * w);
  if (uHiGain > 0.0 && nL > uKnee) {
    return base + LIGHT_HI * uHiGain * ((nL - uKnee) / (1.0 - uKnee)) * w * shadowF;
  }
  return base;
}

// shade(rgb, near, dim=1, extra=tone, lum)
vec3 shadeCol(vec3 rgb, float near, float extra, float lum) {
  float f = (uDepthFloor + (1.0 - uDepthFloor) * near) * extra;
  float mul = lum < 1.0 ? lum : 1.0;
  float hi = lum > 1.0 ? min(1.0, lum - 1.0) : 0.0;
  vec3 c = (rgb * f + uPaper * (1.0 - f)) * mul;
  return (hi > 0.0 ? c + (255.0 - c) * hi : c) / 255.0;
}

void main() {
  float aTop = aFlags0.y, aStick = aFlags0.w;
  float aCap = aFlags1.y, aRes = aFlags1.w;
  float show = aStick > 0.5 ? uShowSticks : uShowRibbon;
  if (show < 0.5) {
    vCull = 0.0; vZv = 0.0; vFade = 1.0; vDisc = vec2(0.0); vIsDisc = 0.0; vCol = vec3(0.0);
    gl_Position = vec4(2.0, 2.0, 2.0, 1.0); return;
  }
  float aTwo = mod(aFlags2.z, 2.0) > 0.5 ? 1.0 : 0.0;
  float aDisc = mod(floor(aFlags2.z / 8.0), 2.0) > 0.5 ? 1.0 : 0.0;
  // Early-reject quads culled uniformly in orthographic view before corner/lighting/palette work.
  if (uPersp < 0.5 && aDisc < 0.5) {
    if (((aStick > 0.5 && aTwo < 0.5) || aCap > 0.5)
        && normalize(uRot * aFlatN).z < -0.02) {
      vCull = 1.0; vZv = 0.0; vFade = 1.0; vDisc = vec2(0.0); vIsDisc = 0.0; vCol = vec3(0.0);
      gl_Position = vec4(2.0, 2.0, 2.0, 1.0); return;
    }
    if (uFlatCull < 0.5 && min(aFlags1.z, aFlags2.w) > 0.5
        && ((aTop > 0.5) != ((uRot * aFlatShade).z > 0.0))) {
      vCull = 1.0; vZv = 0.0; vFade = 1.0; vDisc = vec2(0.0); vIsDisc = 0.0; vCol = vec3(0.0);
      gl_Position = vec4(2.0, 2.0, 2.0, 1.0); return;
    }
  }
  float resCover = 1.0;
  int resState = 0;
  if (uVisW > 0.5 && aRes >= 0.0) {
    int ri = clamp(int(aRes + 0.5), 0, int(uVisN) - 1);
    int w = int(uVisW);
    vec2 vs = texelFetch(uVis, ivec2(ri % w, ri / w), 0).rg;
    resCover = vs.r;
    if (resCover <= 0.0) {
      vCull = 0.0; vZv = 0.0; vFade = 1.0; vDisc = vec2(0.0); vIsDisc = 0.0; vCol = vec3(0.0);
      gl_Position = vec4(2.0, 2.0, 2.0, 1.0); return;
    }
    if (uStateOn > 0.5) resState = int(floor(vs.g * 255.0 + 0.5));
  }
  float aK = aFlags0.x, aIMul = aFlags0.z;
  float aSide = aFlags1.x;
  // aFlags2.z packs four flags: 1 = double-sided, 2 = unlit, 4 = base plate,
  // 8 = a lone atom's disc.
  // All per-face booleans, bit-packed into the one spare slot.
  float aPal = aFlags2.x, aColMode = aFlags2.y;
  // THE TWO-TONE, DECIDED HERE AND NOT BAKED. aColMode 3 marks a face that
  // CAN take the pale inner tint - a broad face of an uncoloured Richardson
  // helix - and this is where it finds out whether it does. aK is the piece's
  // concavity, and on the station path it is refetched from the piece texture
  // every frame, so this follows the geometry rather than the frame the mesh
  // was built at.
  //
  // BOTH the tint and the inner-shade multiplier come off the one sign, so
  // they cannot disagree. They could before: the colour was baked into the
  // instance row and aK was read fresh beside it, which drew a face tinted
  // pale by the build frame and shaded as the outside by this one.
  // ...AND IT IS AN AMOUNT, NOT A FLAG. The sign of aK only means "inner"
  // where the ribbon is curving enough for the word to mean anything, and a
  // transition interval - which ssCls gives to the helix for its COLOUR - is
  // half loop, so its concavity can cross zero inside one interval. Measured
  // on 6MRR: inside a helix |aK| is 0.72 to 0.98, on a transition piece 0.01
  // to 0.67, and one interval ran -0.47, -0.19, +0.22, +0.42 over its four
  // pieces - a pale patch in the loop leaving the helix with a hard step
  // across the ribbon where the sign flipped. The ramp is richTintAmount in
  // cartoon/geom.js, which has the measurement that set 0.15 and 0.6; these
  // ends are uTintK0 and uTintK1, handed in from cartoon/geom.js's own
  // constants rather than restated here - the SHADING bridge exists because
  // a second copy of a reference number drifts and nothing compares them.
  float kDec = clamp((abs(aK) - uTintK0) / max(1e-6, uTintK1 - uTintK0), 0.0, 1.0);
  float twoNow = (aColMode > 2.5 && (aTop > 0.5 ? aK : -aK) > 0.0) ? kDec : 0.0;
  // the shadow eases off by exactly as much as the hue came on, so the two
  // cannot double-count a face that is only partly tinted
  float aIMulE = aColMode > 2.5 ? (1.0 - (1.0 - 0.3) * twoNow) : aIMul;
  float aPlate = mod(floor(aFlags2.z / 4.0), 2.0) > 0.5 ? 1.0 : 0.0;
  // BIT 2, not ">= 2". This read the whole field as a magnitude, which was
  // right while it held only bits 1 and 2 (z was 0..3, so z >= 2 meant bit 2).
  // Adding the plate bit made z = 4 for every base plate and the test then
  // called it unlit - which skips the lighting outright, so no plate responded
  // to the Hilite slider at all. Extract the bit.
  float aUnlit = mod(floor(aFlags2.z / 2.0), 2.0) > 0.5 ? 1.0 : 0.0;
  // two triangles over the quad's four corners; 0 and 1 sit at the near
  // station, 2 and 3 at the far one, which is what picks the frame
  // drawn with an index buffer, so gl_VertexID IS the corner (see quadIdx)
  //
  // 🔴 ...BUT WHICH DIAGONAL SPLITS THE QUAD IS DECIDED BY THE GEOMETRY, NOT
  // BY THE LABELS. The index buffer cuts along 0-2. A ribbon frame's sign is a
  // direction, not an orientation - geom.js's loop pass negates a whole element
  // whenever that keeps a loop's twist under 90 degrees, and on a moving
  // structure that decision sits on a knife edge (dp crossing zero between two
  // frames). Negating the frame relabels the corners 0<->1 and 2<->3, so the
  // same four points were cut along the OTHER diagonal: a twisted quad is not
  // planar, so its silhouette moved and its normals blended across a different
  // pair of triangles - a loop's sides trading light and dark from one frame to
  // the next. The SHORTER diagonal names the same two points whichever way the
  // labels run. Rotating the labels by one keeps the winding, and everything
  // below reads the rotated label, so near and far still pick the right frame.
  int corner = gl_VertexID;
  {
    vec3 e02 = aC2 - aC0;
    vec3 e13 = aC3 - aC1;
    if (dot(e02, e02) > dot(e13, e13)) corner = (corner + 1) % 4;
  }
  // coincident at THIS end of the quad - corners 0 and 1 sit at the near
  // station, 2 and 3 at the far one, the same split the frames use. Declared
  // after the corner index because GLSL does not hoist: one line earlier
  // and the program does not link and the whole path falls back silently.
  float aSheet = (corner == 0 || corner == 1) ? aFlags1.z : aFlags2.w;
  vec3 aModel = corner == 0 ? aC0 : (corner == 1 ? aC1 : (corner == 2 ? aC2 : aC3));
  vec3 aNormal = (corner == 0 || corner == 1) ? aNA : aNB;
  vec3 aTangent = (corner == 0 || corner == 1) ? aTA : aTB;
  vec3 v = uRot * (aModel + uShift);
  // A LONE ATOM'S DISC FACES THE EYE, ALWAYS. The mesh is resident, so a flat
  // circle baked at the capture view would foreshorten to an ellipse and then
  // to a line as the model turned. Its four corners are placed here instead,
  // square to the screen about the centre the mesh carries - which is why the
  // quad is stored as a square: its half-diagonal IS the radius, in model
  // units, so the disc follows zoom and perspective like everything else.
  vDisc = vec2(0.0);
  vIsDisc = 0.0;
  if (aDisc > 0.5) {
    vec3 ctrD = (aC0 + aC1 + aC2 + aC3) * 0.25;
    float rD = length(aC0 - ctrD) * 0.70710678;
    vec2 loc = corner == 0 ? vec2(-1.0, -1.0)
        : (corner == 1 ? vec2(1.0, -1.0)
        : (corner == 2 ? vec2(1.0, 1.0) : vec2(-1.0, 1.0)));
    v = uRot * (ctrD + uShift) + vec3(loc * rD, 0.0);
    vDisc = loc;
    vIsDisc = 1.0;
  }
  vZv = v.z;
  // THE RENDERER'S OWN PROJECTION. pe = fl / (fl - z), applied to x and y and
  // not to z - which is what leaves z invertible on the way back in.
  float pe = uPersp > 0.5 ? uFL / max(0.1, uFL - v.z) : 1.0;
  vec2 px = vec2(uSize.x * 0.5 + v.x * uScale * pe, uSize.y * 0.5 - v.y * uScale * pe);
  vec2 ndc = vec2(px.x / uSize.x * 2.0 - 1.0, 1.0 - px.y / uSize.y * 2.0);
  float t01 = (v.z - uZRange.x) / max(1e-6, uZRange.y - uZRange.x);
  gl_Position = vec4(ndc, 1.0 - 2.0 * t01, 1.0);
  // DEPTH AND FADE ARE NOT THE SAME NUMBER, and using one for both is why the
  // Fade slider disagreed with the 2D pass by 84% of the frame.
  //
  // The depth buffer needs a range that CONTAINS every corner, or geometry
  // outside it is clipped - so uZRange is the model's bounding radius, which
  // has the further virtue of not changing as the model turns.
  //
  // The renderer's own 'near' is a different quantity: it normalises over the
  // actual span of PRIM CENTROID depths at this view, and it is one value for
  // the whole prim rather than per corner. So the shading takes its own range,
  // recomputed per frame from the face centroids, and evaluates at the face's
  // own centroid - which is what that near means.
  float tShade = 1.0;
  if (uDepthFloor < 1.0 && (aUnlit < 0.5 || aDisc > 0.5)) {
    vec3 ctr = (aC0 + aC1 + aC2 + aC3) * 0.25;
    float cz = (uRot * (ctr + uShift)).z;
    tShade = (cz - uShadeRange.x) / max(1e-6, uShadeRange.y - uShadeRange.x);
  }

  // SMOOTH OR FLAT, decided here rather than when the mesh was built. uCel is
  // already "not smooth", so the switch needs no new uniform: a smooth face
  // interpolates between its two stations' normals, a flat one takes the
  // single per-face normal - which for a width band is the PIECE mean,
  // because that is what the reference quantises.
  vec3 nSrc = uCel > 0.5 ? aFlatShade : aNormal;
  if (aPlate > 0.5 && aSide < 0.5 && aCap < 0.5) {
    vec3 fnA = normalize(cross(aTA, aC0 - aC1));
    vec3 fnB = normalize(cross(aTB, aC3 - aC2));
    nSrc = uCel > 0.5 ? (fnA + fnB) * 0.5 : ((corner == 0 || corner == 1) ? fnA : fnB);
  }
  vec3 ub = normalize(uRot * nSrc);
  vec3 tg = (aStick < 0.5 && aCap < 0.5 && aPlate < 0.5 && uExact < 0.5)
      ? normalize(uRot * aTangent) : vec3(0.0);         // along the strip
  // THE VIEW VECTOR, which under perspective is per point rather than (0,0,1).
  // Everything the renderer calls a facing term is this dotted with a frame
  // vector, so making it a variable is the whole of the perspective port.
  vec3 vd = uPersp > 0.5
      ? normalize(vec3(-v.x, -v.y, uFL - v.z))
      : vec3(0.0, 0.0, 1.0);
  // A DOUBLE-SIDED FACE HAS NO OUTWARD DIRECTION TO FIND, so the renderer
  // orients it at the eye - which both keeps it lit and makes it always drawn.
  // Its facing is therefore a property of the VIEW, and redoing it here is the
  // whole fix: baked from the capture, a flat side chain was lit from a camera
  // that had moved on and then back-face culled outright.
  if (aTwo > 0.5 && dot(ub, vd) < 0.0) ub = -ub;
  float oB = dot(ub, vd);
  float oT = dot(tg, vd);
  float oLb = dot(ub, LIGHT);
  // THE CONTROL. Recovering the frame from a projected drawing is accurate to
  // about 0.02-0.05 in these dots, which is invisible on its own and lands a
  // face one cel band out when it falls near a boundary. Feeding the
  // renderer's own numbers instead separates "is the shading port right" from
  // "is my capture hack precise". A real port builds the frame in model space
  // and never has this error.
  if (uExact > 0.5 && aStick < 0.5) { oB = aDots.x; oLb = aDots.y; oT = aDots.z; }

  float tone, lum;
  if (aCap > 0.5) {
    // A CAP IS A CROSS-SECTION, and caps only exist in the diving regime where
    // everything converges to neutral - so the renderer gives them exactly
    // that, with no light modelling at all.
    tone = soft(FLAT_TONE);
    lum = soft(LIGHT_AMB + LIGHT_DIFF * 0.5);
  } else if (aSide > 0.5) {
    // THE THICKNESS BAND. Lit by the WIDTH normal rather than the face normal,
    // with no inner shadow and a constant edge tone - it is the white card the
    // coloured face is mounted on, not part of the modelled surface.
    tone = soft(FLAT_TONE);
    lum = faceLum(oLb, 0.0, 1.0, oB, oT, 1.0, aPlate);
    // ...and it BANDS with everything else. This quantisation was missing, so
    // in cel mode the bands stayed continuous while every other surface
    // stepped - the same hole the 2D renderer had in paintSide, in the same
    // place, found by fixing that one and asking what its mirror was here.
    // The bounds are the face bounds with the inner-shadow term at zero,
    // which is what they collapse to at k = 0: a band off the faces' ladder
    // puts a visible step along an edge that should be continuous.
    if (uCel > 0.5) {
      lum = quant(lum, soft(LIGHT_AMB), soft(1.0) + LIGHT_HI * uHiGain);
    }
  } else if (aStick > 0.5) {
    // A STICK IS A SOLID, and takes none of the ribbon's treatment: no facing
    // wash (its side faces are edge-on at every angle and the ramp would
    // bleach exactly the faces that should read as its shaded sides), no
    // inner shadow, and the standard knee rather than richardson's broad one.
    // Only the light decides. Without this a side chain came out flat.
    float nl = oLb;
    float qv = LIGHT_AMB + LIGHT_DIFF * max(0.0, nl);
    // uStickKnee is HI_KNEE, handed in rather than written as 0.55 here. The
    // value is the same; the point is that it is the reference's copy, so it
    // cannot drift the way the outline weight did.
    if (uHiGain > 0.0 && nl > uStickKnee) {
      qv += LIGHT_HI * uHiGain * (nl - uStickKnee) / (1.0 - uStickKnee);
    }
    if (uCel > 0.5) qv = quant(qv, LIGHT_AMB, LIGHT_AMB + LIGHT_DIFF + LIGHT_HI * uHiGain);
    tone = 1.0;
    lum = soft(qv);
  } else {
    float a = aTop > 0.5 ? oB : -oB;
    tone = faceTone(oB, aTop);
    lum = faceLum(oLb, aK, aTop, a, oT, aIMulE, aPlate);
    if (uCel > 0.5) {
      // the same bounds the renderer quantises between, and they track iMul
      tone = quant(tone, soft(FLAT_TONE), 1.0);
      float lo = soft(LIGHT_AMB * (1.0 - uInnerShade * max(0.0, aIMulE)));
      float hi = soft(1.0 + uInnerShade * max(0.0, -aIMulE)) + LIGHT_HI * uHiGain;
      lum = quant(lum, lo, hi);
    }
  }
  // COLOUR COMES FROM A TEXTURE, not from the vertex. aBase is still there
  // as the fallback for anything whose palette slot the renderer could not
  // report, but where the slot exists the colour is looked up - so repainting
  // the whole structure is a texture upload against a mesh that never moves.
  //
  // The two derivations are redone here rather than baked: a sheet edge is
  // white in the Richardson convention, and a helix's inner face is tinted
  // 0.68 toward white. Baking them would have meant a palette entry per
  // DERIVED colour instead of per segment.
  vec3 base = aBase;
  if (uPalW > 0.5 && aPal >= 0.0) {
    int pi = int(aPal + 0.5);
    int pw = int(uPalW);
    base = texelFetch(uPal, ivec2(pi % pw, pi / pw), 0).rgb * 255.0;
  }
  // 3 IS THE PER-FRAME ONE, and it is tested first because it is also
  // greater than 1.5 and 0.5 and would otherwise be read as a white sheet edge.
  if (aColMode > 2.5) {
    base = base + (vec3(255.0) - base) * (0.68 * twoNow);
  }
  else if (aColMode > 1.5) base = vec3(244.0, 246.0, 240.0);
  else if (aColMode > 0.5) base = base + (vec3(255.0) - base) * 0.68;
  if (uStateOn > 0.5 && resState > 0) {
    if ((resState & 1) != 0) base = mix(base, uDimTint.rgb, uDimTint.a);
    if ((resState & 2) != 0) base = mix(base, uSelectTint.rgb, uSelectTint.a);
    if ((resState & 4) != 0) base = mix(base, uHoverTint.rgb, uHoverTint.a);
  }
  // straight through: no light, no depth blend, no cel banding (except a
  // lone-atom disc, which takes depth blend here and 2D band shading in FS)
  vCol = aUnlit > 0.5
      ? (aDisc > 0.5 ? shadeCol(base, tShade, 1.0, 1.0) : base / 255.0)
      : shadeCol(base, tShade, tone, lum);
  // A CAP IS CULLED THE SAME WAY, and for the same reason the stick faces
  // were: the renderer only draws one when its outward normal (the chain
  // tangent) faces the eye, and that is a per-VIEW decision. Emitting caps
  // unconditionally put a face at every piece end that the reference does not
  // draw at that angle.
  // CULLING IS PER FACE, NEVER INTERPOLATED. aFlatN is the face's own normal
  // and is identical at all six of its vertices, so vCull comes out constant
  // and the fragment test cannot cut a face part-way.
  //
  // It used to be computed from the SHADING normal, which is welded per vertex
  // and therefore varies across the face. Where it crossed zero the two
  // coincident faces of a flat sheet were each clipped at a slightly different
  // place, neither covered the seam, and paper showed through - a pale band
  // across the ribbon at a residue boundary.
  vec3 fn = normalize(uRot * aFlatN);
  // Hidden class / faded residues were already clipped before lighting.
  vFade = resCover;
  // ...and a double-sided face is never culled: there is no back of it to be on.
  vCull = (((aStick > 0.5 && aTwo < 0.5) || aCap > 0.5)
      && dot(fn, vd) < -0.02) ? 1.0 : 0.0;
  // A ZERO-THICKNESS PIECE has its two broad faces at the same depth, so a
  // depth test cannot separate them and the pale inner face breaks through the
  // outer one in patches - the helices that came out "all lighter". They are
  // not fighting if only the side facing the eye is drawn.
  // A zero-thickness piece keeps only the side turned toward the eye, and
  // aFlatN already points OUT of this particular face - so the pair is
  // exactly complementary by construction, rather than by an aTop/oB agreement
  // that per-vertex normals can break.
  // WHICH SIDE OF A ZERO-THICKNESS PIECE TO KEEP, and it has to be decided PER
  // FRAGMENT.
  //
  // A constant per-face normal is too coarse: a flat ribbon that twists through
  // edge-on WITHIN one quad keeps the side its first station faced for the
  // whole quad, while the next quad keeps the other - so the pale inner face
  // breaks through the coloured outer one in patches, on a plain helix with no
  // transition anywhere near it.
  //
  // The interpolated test partitions the quad exactly, and the reason is worth
  // stating: BOTH coincident faces carry the same aNormal - the +b direction -
  // with aTop saying which side each one is. So both compute the SAME oB, cross
  // zero at the same point, and one picks up precisely where the other leaves
  // off. Nothing falls through the gap because there is no gap.
  //
  // ...AND THE SIDE IS CHOSEN PER PIECE, WHICH IS WHAT THE REFERENCE DOES.
  //
  // The interpolated normal partitions a quad exactly where the surface turns
  // over, which sounds right and is not what the 2D pass draws: it paints both
  // faces of a piece back to front, keyed on bAvg - the piece MEAN - so one
  // side wins over the whole piece and a fold shows as a clean edge. Read per
  // fragment, the GPU flipped sides part-way through a piece the reference had
  // not cut, and the pale inner face came through the coloured outer one as a
  // wedge at every helix fold. That is the 6MRR report.
  //
  // aFlatShade is the piece mean for a broad face, and this branch only ever
  // sees broad faces (a side band is never marked thin). Measured over four
  // views each of 6MRR, 1TIM, 1UBQ and 3CHY: 1,047 pixels moved to agreeing
  // with the 2D pass, 149 away from it, and every structure's big-difference
  // count fell.
  //
  // window.__flatCull = true restores the per-face test.
  if (aSheet > 0.5) {
    float oBcull = dot(normalize(uRot * aFlatShade), vd);
    bool away = uFlatCull > 0.5 ? (dot(fn, vd) <= 0.0) : ((aTop > 0.5) != (oBcull > 0.0));
    if (away) vCull = 1.0;
  }
}`;

/**
 * THE SAME SHADER, FED BY STATIONS INSTEAD OF BY CORNERS.
 *
 * A ribbon face is a piece, a station and a surface - tests/station_faces.js
 * asserts that corner for corner - and a station is a model-space frame and two
 * scalars, which tests/cartoon_station.js asserts to 0.0000%. So the corners and
 * the shading frames a face needs can be READ from two stations rather than
 * stored on the face, and the per-frame upload stops being the mesh:
 *
 *     1TIM   648 KB of faces a frame  ->  87 KB of stations
 *
 * 🔴 DERIVED FROM VS3D BY SUBSTITUTION, NOT COPIED. Everything below the corner
 * fetch - the culling, the palette, shade(), the disc path - is two hundred
 * lines that must not fork: a bug fixed in one copy and not the other is a
 * picture that differs by which path drew it, which is the hardest kind of
 * difference to see. Only the ATTRIBUTES change, and the four corners and four
 * frame vectors keep their names as globals, so every line downstream is
 * untouched.
 *
 * 🔴 AND IT IS NOT BIT-IDENTICAL TO VS3D, BY CONSTRUCTION. The shipped path
 * captures corners that geom.js has already PROJECTED and buildMeshPart
 * unprojects them again; this one never leaves model space. The two agree to
 * the accuracy of that round trip and no further, so the gate compares the
 * instance rows with a tolerance - window.__fill under __gpuDiag - rather than
 * by equality.
 */
const VS3D_STATIONS = (() => {
    const src = VS3D;
    // 🔴 EVERY ATTRIBUTE THAT MOVES WITH THE GEOMETRY GOES. The corners, the
    // two ends' frames, the outward normal and the flat-shading normal are all
    // derivable from the two stations and the piece - proved slot by slot in
    // tests/station_corners.py, where nA, nB, tA, tB and the outward normal
    // come out at exactly 0.00e+00 against the rows buildMeshPart uploads.
    // What is left on the face is topology and colour, which do not move.
    // 🔴 MATCHED ON THE CODE, NEVER ON THE COMMENT BESIDE IT. tools/bundle.py
    // strips comments out of the shader literals, so a pattern that included
    // one matched in dev.html and matched nothing in the bundle - and the
    // throw below then fired at load, taking the whole painter down in the
    // built artefact while every source-loaded probe stayed green.
    // tests/bundles.js is what found it, by loading the bundle.
    const drop = [
        'in vec3 aC0; in vec3 aC1; in vec3 aC2; in vec3 aC3;\n'
        + 'in vec3 aNA; in vec3 aNB; in vec3 aTA; in vec3 aTB;',
        'in vec3 aFlatN;',
        'in vec3 aFlatShade;',
        'in vec3 aDots;',
    ];
    let out = src;
    for (const d of drop) {
        if (out.indexOf(d) < 0) {
            // A SUBSTITUTION THAT SILENTLY MATCHES NOTHING IS THE WORST
            // OUTCOME: the program links, reads an undeclared name as zero, and
            // draws an empty or unlit frame that looks like a culling bug.
            throw new Error('VS3D no longer declares verbatim: ' + d.slice(0, 40));
        }
        out = out.replace(d, '');
    }
    // 🔴 ONE LITERAL, AND IT OPENS WITH THE UNIFORMS ON PURPOSE.
    // tools/bundle.py strips comments and indentation out of shader
    // literals, but only from those that ANNOUNCE THEMSELVES as GLSL -
    // a template holding no `uniform`, `void main` or `#version` is not
    // one it will touch. Split into a declaration block and a function
    // block, the second announced nothing and twenty commented lines
    // rode into the bundle; tests/bundles.js counts them and says so.
    const block = `in float aStation;   // the NEAR station of this quad
in float aSurf;      // 0 +b, 1 -b, 2 +w, 3 -w, 4 start cap, 5 end cap
in float aPiece;     // which piece, for the two means below
uniform sampler2D uStations;  // four texels a station
uniform float uStationW;
uniform sampler2D uPieces;    // two texels a piece: nMean, wMean
uniform float uPieceW;
// The names VS3D uses, filled from the stations at the top of main.
vec3 aC0, aC1, aC2, aC3;
vec3 aNA, aNB, aTA, aTB;
vec3 aFlatN, aFlatShade, aDots;
// 🔴 THE PIECE'S CONCAVITY, FRESH. It rides in the instance row as aFlags0.x,
// which on this path is the install frame's while every normal beside it is
// this frame's - and it is a SIGN TEST: faceLum shades a face as the pale INNER
// one when it is positive. Measured over a 15-frame trajectory of 9FOG, 75 of
// 9,424 piece means cross zero, and about 11% sit within 0.05 of it. Frozen
// against fresh normals, those faces shade as the inside of a helix while the
// geometry says they are the outside.
float aKFresh;
// ...and whether this piece is a two-tone CANDIDATE, read from the piece
// texture rather than from the instance row. The row bakes it into colMode,
// and it is a secondary-structure test - see the note beside PP[po + 7].
// (No backticks in here: this is inside a JS template literal.)
float aCandFresh;

// 🔴 A STICK FACE'S OUTWARD NORMAL IS ITS OWN QUAD'S, NOT ITS SECTION'S AXIS.
// A ribbon section is perpendicular to the chain, so for surfaces 0..3 the
// frame vector IS the face normal and reading it back is exact. A STICK's
// section is not: a mitred junction and the flush cut where a side chain
// meets the backbone both slide the four corners along the bond, which tilts
// ub and wa out of the faces they are supposed to stand on while the
// faces themselves do not move. buildMeshPart takes a stick face's normal
// from the Newell sum over its own four corners; this is that sum, over the
// corners just reconstructed, so the two derivations answer with one number.
// The axis only chooses the SIGN, which is all it was ever reliable for.
//
// What it cost while the two disagreed: the cull is dot(fn, vd) < -0.02,
// so a face drawn near edge-on is decided by a few hundredths - and one side
// face of an ILE's arm was kept by the build and culled by the stations. A
// multi-frame object takes the station path (frames.length > 1) and a
// one-frame one does not, so the same structure drew a solid bar or a flat
// plate depending on how many frames it had been loaded with.
vec3 stickFaceN(vec3 axis) {
  vec3 q0 = aC0; vec3 q1 = aC1; vec3 q2 = aC2; vec3 q3 = aC3;
  vec3 n = vec3(
      (q0.y - q1.y) * (q0.z + q1.z) + (q1.y - q2.y) * (q1.z + q2.z)
    + (q2.y - q3.y) * (q2.z + q3.z) + (q3.y - q0.y) * (q3.z + q0.z),
      (q0.z - q1.z) * (q0.x + q1.x) + (q1.z - q2.z) * (q1.x + q2.x)
    + (q2.z - q3.z) * (q2.x + q3.x) + (q3.z - q0.z) * (q3.x + q0.x),
      (q0.x - q1.x) * (q0.y + q1.y) + (q1.x - q2.x) * (q1.y + q2.y)
    + (q2.x - q3.x) * (q2.y + q3.y) + (q3.x - q0.x) * (q3.y + q0.y));
  // A DEGENERATE QUAD KEEPS THE AXIS. A zero-length Newell sum normalises to
  // NaN, which discards the face at every angle rather than at the wrong one.
  if (dot(n, n) < 1e-20) return normalize(axis);
  return normalize(dot(n, axis) < 0.0 ? -n : n);
}

vec4 stTexel(int st, int slot) {
  int i = st * 4 + slot;
  int w = int(uStationW);
  return texelFetch(uStations, ivec2(i % w, i / w), 0);
}
vec4 pcTexel(int pc, int slot) {
  int i = pc * 2 + slot;
  int w = int(uPieceW);
  return texelFetch(uPieces, ivec2(i % w, i / w), 0);
}

void buildFromStations() {
  int k = int(aStation + 0.5);
  int surf = int(aSurf + 0.5);
  vec4 a0 = stTexel(k, 0);       vec4 a1 = stTexel(k, 1);
  vec4 a2 = stTexel(k, 2);       vec4 a3 = stTexel(k, 3);
  vec3 midA = a0.xyz; float hwA = a0.w;
  vec3 ubA  = a1.xyz; float htA = a1.w;
  vec3 waA  = a2.xyz; vec3 tvA  = a3.xyz;
  // A CAP IS THE CROSS-SECTION ITSELF, not a swept quad: one station, the four
  // corners in the order facesOf pushes them, and a normal from the winding
  // because a cap is not a rib face and buildMeshPart does not give it a frame.
  if (surf >= 4) {
    if (surf == 6) {
      aC0 = a0.xyz;
      aC1 = a1.xyz;
      aC2 = a2.xyz;
      aC3 = a3.xyz;
      vec3 wn = normalize(cross(aC1 - aC0, aC2 - aC0));
      aNA = wn; aNB = wn; aTA = vec3(0.0); aTB = vec3(0.0);
      aFlatN = wn; aFlatShade = wn; aDots = vec3(0.0);
      aKFresh = pcTexel(int(aPiece + 0.5), 0).w;
      aCandFresh = pcTexel(int(aPiece + 0.5), 1).w;
      return;
    }
    if (surf == 5) {
      aC0 = midA + waA * hwA + ubA * htA;
      aC1 = midA - waA * hwA + ubA * htA;
      aC2 = midA - waA * hwA - ubA * htA;
      aC3 = midA + waA * hwA - ubA * htA;
      aFlatN = stickFaceN(tvA);
      aNA = aFlatN; aNB = aFlatN; aTA = tvA; aTB = tvA;
      aFlatShade = aFlatN; aDots = vec3(0.0);
      aKFresh = pcTexel(int(aPiece + 0.5), 0).w;
      aCandFresh = pcTexel(int(aPiece + 0.5), 1).w;
      return;
    }
    if (surf == 4) {
      aC0 = midA + waA * hwA + ubA * htA;
      aC1 = midA + waA * hwA - ubA * htA;
      aC2 = midA - waA * hwA - ubA * htA;
      aC3 = midA - waA * hwA + ubA * htA;
      aFlatN = stickFaceN(-tvA);
      aNA = aFlatN; aNB = aFlatN; aTA = tvA; aTB = tvA;
      aFlatShade = aFlatN; aDots = vec3(0.0);
      aKFresh = pcTexel(int(aPiece + 0.5), 0).w;
      aCandFresh = pcTexel(int(aPiece + 0.5), 1).w;
      return;
    }
    vec4 b0 = stTexel(k + 1, 0);   vec4 b1 = stTexel(k + 1, 1);
    vec4 b2 = stTexel(k + 1, 2);   vec4 b3 = stTexel(k + 1, 3);
    vec3 midB = b0.xyz; float hwB = b0.w;
    vec3 ubB  = b1.xyz; float htB = b1.w;
    vec3 waB  = b2.xyz; vec3 tvB  = b3.xyz;
    if (surf == 7) {
      aC0 = midA + waA * hwA + ubA * htA;
      aC1 = midA - waA * hwA + ubA * htA;
      aC2 = midB - waB * hwB + ubB * htB;
      aC3 = midB + waB * hwB + ubB * htB;
      aFlatN = stickFaceN(ubA);
      aNA = aFlatN; aNB = aFlatN; aTA = tvA; aTB = tvB;
      aFlatShade = aFlatN; aDots = vec3(0.0);
      aKFresh = pcTexel(int(aPiece + 0.5), 0).w;
      aCandFresh = pcTexel(int(aPiece + 0.5), 1).w;
      return;
    }
    if (surf == 8) {
      aC0 = midA - waA * hwA + ubA * htA;
      aC1 = midA - waA * hwA - ubA * htA;
      aC2 = midB - waB * hwB - ubB * htB;
      aC3 = midB - waB * hwB + ubB * htB;
      aFlatN = stickFaceN(-waA);
      aNA = aFlatN; aNB = aFlatN; aTA = tvA; aTB = tvB;
      aFlatShade = aFlatN; aDots = vec3(0.0);
      aKFresh = pcTexel(int(aPiece + 0.5), 0).w;
      aCandFresh = pcTexel(int(aPiece + 0.5), 1).w;
      return;
    }
    if (surf == 9) {
      aC0 = midA - waA * hwA - ubA * htA;
      aC1 = midA + waA * hwA - ubA * htA;
      aC2 = midB + waB * hwB - ubB * htB;
      aC3 = midB - waB * hwB - ubB * htB;
      aFlatN = stickFaceN(-ubA);
      aNA = aFlatN; aNB = aFlatN; aTA = tvA; aTB = tvB;
      aFlatShade = aFlatN; aDots = vec3(0.0);
      aKFresh = pcTexel(int(aPiece + 0.5), 0).w;
      aCandFresh = pcTexel(int(aPiece + 0.5), 1).w;
      return;
    }
    if (surf == 10) {
      aC0 = midA + waA * hwA - ubA * htA;
      aC1 = midA + waA * hwA + ubA * htA;
      aC2 = midB + waB * hwB + ubB * htB;
      aC3 = midB + waB * hwB - ubB * htB;
      aFlatN = stickFaceN(waA);
      aNA = aFlatN; aNB = aFlatN; aTA = tvA; aTB = tvB;
      aFlatShade = aFlatN; aDots = vec3(0.0);
      aKFresh = pcTexel(int(aPiece + 0.5), 0).w;
      aCandFresh = pcTexel(int(aPiece + 0.5), 1).w;
      return;
    }
    return;
  }
  vec4 b0 = stTexel(k + 1, 0);   vec4 b1 = stTexel(k + 1, 1);
  vec4 b2 = stTexel(k + 1, 2);   vec4 b3 = stTexel(k + 1, 3);
  vec3 midB = b0.xyz; float hwB = b0.w;
  vec3 ubB  = b1.xyz; float htB = b1.w;
  vec3 waB  = b2.xyz; vec3 tvB  = b3.xyz;
  // WHICH TWO OF THE FOUR CORNER CURVES THIS SURFACE RUNS ALONG, as signs on
  // the width and thickness axes. facesOf's table, transcribed:
  //   0: Lp,Rp   1: Lm,Rm   2: Lp,Lm   3: Rp,Rm
  vec2 sA; vec2 sB;
  if (surf == 0)      { sA = vec2( 1.0,  1.0); sB = vec2(-1.0,  1.0); }
  else if (surf == 1) { sA = vec2( 1.0, -1.0); sB = vec2(-1.0, -1.0); }
  else if (surf == 2) { sA = vec2( 1.0,  1.0); sB = vec2( 1.0, -1.0); }
  else                { sA = vec2(-1.0,  1.0); sB = vec2(-1.0, -1.0); }
  // q = [A[k], B[k], B[k+1], A[k+1]] - corners 0 and 1 at the near station,
  // 2 and 3 at the far one, which is the split VS3D's frame pick already uses.
  aC0 = midA + waA * (hwA * sA.x) + ubA * (htA * sA.y);
  aC1 = midA + waA * (hwA * sB.x) + ubA * (htA * sB.y);
  aC2 = midB + waB * (hwB * sB.x) + ubB * (htB * sB.y);
  aC3 = midB + waB * (hwB * sA.x) + ubB * (htB * sA.y);
  bool broad = (surf < 2);
  // 🔴 ONE SIGN, USED TWO WAYS. buildMeshPart's sideSign is -1 on surface 2,
  // and the frame's w is stored NEGATED - R - L runs along -wa - so the shading
  // normal is sideSign * w = -sideSign * wa while the flat normal is
  // sideSign * wMean, which is already in the w convention. Deriving both from
  // one sign got the second flipped: a unit vector exactly 2.0 from the right
  // one, every width band lit from inside the ribbon.
  float sideSign = (surf == 2) ? -1.0 : 1.0;
  aNA = broad ? ubA : (waA * -sideSign);
  aNB = broad ? ubB : (waB * -sideSign);
  aTA = tvA;
  aTB = tvB;
  // The outward normal is the shading normal flipped by which side this is;
  // aFlags0.y is the top flag, read here rather than after main unpacks it.
  aFlatN = (broad && aFlags0.y < 0.5) ? -aNA : aNA;
  int pc = int(aPiece + 0.5);
  vec3 nMean = pcTexel(pc, 0).xyz;
  vec3 wMean = pcTexel(pc, 1).xyz;
  vec3 fShade = broad ? nMean : (wMean * sideSign);
  if (broad && aFlags0.y < 0.5 && aFlags0.w > 0.5) fShade = -fShade;
  aFlatShade = fShade;
  aKFresh = pcTexel(pc, 0).w;
  aCandFresh = pcTexel(pc, 1).w;
  // 🔴 THE CAPTURED DOTS ARE NOT REBUILT, AND uExact IS THE ONLY READER. They
  // are this frame's lighting already dotted at the capture view; the shader
  // computes its own from the frames for every other path. A station table has
  // no capture view to speak of, so uExact must stay off on this path.
  aDots = vec3(0.0);
}
`;
    const mainAt = 'void main() {\n';
    if (out.indexOf(mainAt) < 0) throw new Error('VS3D has no main to enter');
    out = out.replace(mainAt, block + mainAt + '  buildFromStations();\n');
    // ...and aK comes from the piece texture rather than the instance row. It
    // is the one value in aFlags0 that is geometry rather than topology.
    const kLine = 'float aK = aFlags0.x,';
    if (out.indexOf(kLine) < 0) throw new Error('VS3D no longer reads aK from aFlags0.x');
    out = out.replace(kLine, 'float aK = aKFresh,');
    // ...and the two-tone CANDIDACY the same way, for the same reason. The row
    // bakes `colMode` 3 for a Richardson helix's broad faces, and which pieces
    // are helices is the ASSIGNMENT - so on a frame whose letters have drifted
    // since the build, the row names the wrong pieces. The piece texture is
    // rewritten every frame and carries the answer in its spare slot.
    //
    // A SIDE face is never a candidate whatever its piece is (`!isSide` in
    // facesOf), and a piece that has STOPPED being one falls back to 0 - the
    // value the else branch there would have produced, since 1 and 2 both
    // require a palette slot the candidate branch does not take.
    // 🔴 THE ANCHOR IS THE WHOLE DECLARATION, because the substitution is a
    // STATEMENT plus a declaration and the old anchor sat INSIDE one:
    // `float aPal = aFlags2.x, aColMode = aFlags2.y;`. Replacing the second
    // half with anything that declares its own variable produced
    // `float aPal = aFlags2.x, float aCandBits = ...` and the program stopped
    // linking - "0:221: 'float' : syntax error" - which tests/station_shader.py
    // says out loud and every pixel probe downstream reports as a picture that
    // moved by 15%.
    const cLine = 'float aPal = aFlags2.x, aColMode = aFlags2.y;';
    if (out.indexOf(cLine) < 0) {
        throw new Error('VS3D no longer declares aPal and aColMode together');
    }
    // ...and BOTH bits of the slot, taken apart here. Bit 1 is the two-tone
    // candidate, which only a broad face can be; bit 2 is the pale side of a
    // Richardson strand or a nucleic rung, which only a side face can be. A
    // piece that has stopped being either falls back to what the row would have
    // said with no palette slot - 0 - and never to the stale 2 or 3 baked into
    // it, which is the whole point of reading them from the piece texture.
    out = out.replace(cLine,
        'float aCandBits = floor(aCandFresh + 0.5);'
        + ' float aPal = aFlags2.x,'
        + ' aColMode = (mod(aCandBits, 2.0) > 0.5 && aSurf < 1.5) ? 3.0'
        + ' : ((mod(floor(aCandBits / 2.0), 2.0) > 0.5 && aSurf > 1.5) ? 2.0'
        + ' : (aFlags2.y > 1.5 ? 0.0 : aFlags2.y));');
    // 🔴 NO BACKTICK SURVIVES INTO THE SHADER, and this has cost two rounds.
    // The GLSL above lives inside a JS template literal, so a backtick anywhere
    // in it - quoting an attribute name in a comment, which is the natural
    // thing to write - ends the string. The failure arrives as "Unexpected
    // identifier" pointing at a word inside a comment, which reads like
    // anything but what it is. Nothing can check this at runtime, because by
    // then the string has already ended; what the check below can catch is the
    // OTHER half of the same mistake, an unbalanced brace or a lost segment.
    if (out.indexOf('buildFromStations();') < 0 || out.indexOf('void main()') < 0) {
        throw new Error('the station shader lost its entry point in assembly');
    }
    return out;
})();

const VS3D_PACKED = (() => {
    let out = VS3D;
    const drop = [
        'in vec3 aC0; in vec3 aC1; in vec3 aC2; in vec3 aC3;\nin vec3 aNA; in vec3 aNB; in vec3 aTA; in vec3 aTB;\nin vec3 aBase;',
        'in vec4 aFlags0;',
        'in vec4 aFlags1;',
        'in vec4 aFlags2;',
        'in vec3 aDots;',
        'in vec3 aFlatN;',
        'in vec3 aFlatShade;',
    ];
    for (const d of drop) {
        if (out.indexOf(d) < 0) {
            throw new Error('VS3D_PACKED missing attr decl: ' + d.slice(0, 40));
        }
        out = out.replace(d, '');
    }
    const hdr = `in vec3 aC0; in vec3 aC1; in vec3 aC2; in vec3 aC3;
in vec4 aNOct; in vec4 aTOct; in vec4 aFOct; in vec4 aDotsK;
in vec4 aBaseIn; in vec4 aBits; in vec2 aIds;
vec3 decOct(vec2 e) {
  vec3 n = vec3(e.xy, 1.0 - abs(e.x) - abs(e.y));
  float t = max(-n.z, 0.0);
  n.xy += vec2(n.x >= 0.0 ? -t : t, n.y >= 0.0 ? -t : t);
  return normalize(n);
}
`;
    const unpack = `void main() {
  vec3 aNA = decOct(aNOct.xy);
  vec3 aNB = decOct(aNOct.zw);
  vec3 aTA = decOct(aTOct.xy);
  vec3 aTB = decOct(aTOct.zw);
  vec3 aFlatN = decOct(aFOct.xy);
  vec3 aFlatShade = decOct(aFOct.zw);
  vec3 aDots = aDotsK.xyz;
  vec3 aBase = aBaseIn.rgb;
  float bx = aBits.x;
  float aTopB = mod(bx, 2.0) > 0.5 ? 1.0 : 0.0;
  float aStickB = mod(floor(bx * 0.5), 2.0) > 0.5 ? 1.0 : 0.0;
  float aSideB = mod(floor(bx * 0.25), 2.0) > 0.5 ? 1.0 : 0.0;
  float aCapB = mod(floor(bx * 0.125), 2.0) > 0.5 ? 1.0 : 0.0;
  float aSheetAB = mod(floor(bx * 0.0625), 2.0) > 0.5 ? 1.0 : 0.0;
  float aSheetBB = mod(floor(bx * 0.03125), 2.0) > 0.5 ? 1.0 : 0.0;
  vec4 aFlags0 = vec4(aDotsK.w, aTopB, aBits.z * 0.01, aStickB);
  vec4 aFlags1 = vec4(aSideB, aCapB, aSheetAB, aIds.x);
  vec4 aFlags2 = vec4(aIds.y, aBaseIn.w, aBits.y, aSheetBB);
`;
    const mainAt = 'void main() {\n';
    if (out.indexOf(mainAt) < 0) throw new Error('VS3D_PACKED missing main');
    return out.replace(mainAt, hdr + unpack);
})();

// GPU HIDDEN-LINE OUTLINE.
//
// The point of difference from the renderer's `zbuf` ink backend, which was
// measured and rejected: that one keeps the analytic pass's shape - ONE binary
// visible/hidden decision per ink segment - and only swaps where the answer
// comes from. Every artefact in PERF_NOTES follows from that collapse, which is
// why supersampling the depth buffer made churn WORSE (4.74 -> 5.49) instead of
// better. You cannot supersample away a decision that was already reduced to
// one bit per segment.
//
// Here there is no query and no segment-level decision. The edge is real
// geometry and the depth test runs per FRAGMENT, so a line slides out from
// behind an occluder pixel by pixel. The failure mode changes from a segment
// blinking to a line stippling where it grazes its own surface, and stippling
// is what the depth bias (and later an ID buffer) is for.
//
// One instanced quad per edge; 6 vertices from gl_VertexID, no quad buffer.
const VSINK = `#version 300 es
precision highp float;
in vec3 aP0; in vec3 aP1; in vec3 aN0; in vec3 aN1; in float aAlways;
in float aEdgeStick;    // bit 1 = belongs to a stick, bit 2 = extreme-corner rule
in float aEdgePal;      // its palette slot, for the Ink tint
// THE COLOUR THE FACE WAS BUILT WITH, and a width multiplier. A slot is not
// always available: a prim whose colour did not come from the palette reports none
// (ss mode, any per-residue override), and the tint then had nothing to tint
// with, so the whole backbone inked black while side chains - which always
// carry a slot - tinted. This is the fallback, and it is also what lets a
// CONTACT ride through this same pass: a contact is an edge with its own colour
// and its own weight that is always drawn.
in vec3 aEdgeCol;
// 0 = an outline, and takes uWidth. Otherwise a stroke width in ANGSTROM,
// which uScale turns into device pixels - so it follows the zoom and the
// device ratio the way the geometry does, and the perspective factor the way
// the 2D pass does.
in float aEdgeW;
// WHOSE RESIDUE THIS EDGE OUTLINES, or -1 for an edge that belongs to none -
// a contact, which is annotation laid across the chain. The same coverage
// texture the fills are tested against, so an outline fades with the fill it
// draws the edge of rather than standing over a ghost at full strength.
in float aEdgeRes;
uniform sampler2D uVis;
uniform float uVisW, uVisN;
out vec3 vInk;
out float vFade;
out float vZv;        // view z, for the clip slab in the fragment
uniform mat3 uRot; uniform vec2 uSize, uZRange, uShadeRange;
uniform float uScale, uWidth, uBias, uPersp, uFL;
uniform vec3 uShift;            // see VS3D - the view centre's move since capture
uniform float uShowRibbon, uShowSticks;
uniform sampler2D uPal;
uniform float uPalW;
// the Ink control: 0 = black, 1 = the element's own colour at 0.7
uniform float uInkTint, uInkBase, uInkFloor, uBiasMax;
// how near zero a cross product counts as a handoff (see pairDraw)
uniform float uHandoff;
uniform vec3 uPaperInk;
vec2 toPx(vec3 v) {
    float pe = uPersp > 0.5 ? uFL / max(0.1, uFL - v.z) : 1.0;
    return vec2(uSize.x * 0.5 + v.x * uScale * pe, uSize.y * 0.5 - v.y * uScale * pe);
}
// facing, against the view vector at that point - (0,0,1) under ortho
bool faces(vec3 n, vec3 at) {
    vec3 vd = uPersp > 0.5 ? normalize(vec3(-at.x, -at.y, uFL - at.z)) : vec3(0.0, 0.0, 1.0);
    return dot(n, vd) > 0.0;
}
void main() {
  vInk = vec3(0.0);          // set on every path: an early return still runs
  // ...and so does this: a varying the fragment reads and a path leaves unset
  // is whatever was in the register.
  vFade = 1.0;
  if (aAlways < -0.5) {
    gl_Position = vec4(2.0, 2.0, 2.0, 1.0);
    return;
  }
  float aStickBit = mod(aEdgeStick, 2.0) > 0.5 ? 1.0 : 0.0;
  if ((aStickBit > 0.5 ? uShowSticks : uShowRibbon) < 0.5) {
    gl_Position = vec4(2.0, 2.0, 2.0, 1.0);   // hidden class: no outline either
    return;
  }
  if (uVisW > 0.5 && aEdgeRes >= 0.0) {
    int w = int(uVisW);
    int ri = clamp(int(aEdgeRes + 0.5), 0, int(uVisN) - 1);
    float cover = texelFetch(uVis, ivec2(ri % w, ri / w), 0).r;
    if (cover <= 0.0) { gl_Position = vec4(2.0, 2.0, 2.0, 1.0); return; }
    vFade = cover;
  }
  float aOuter = mod(floor(aEdgeStick / 2.0), 2.0) > 0.5 ? 1.0 : 0.0;
  vec3 r0 = uRot * aN0;
  vec3 r1 = uRot * aN1;
  vec3 v0, v1, mid;
  bool draw = true;
  if (uPersp < 0.5 && aAlways <= 1.5 && aOuter < 0.5) {
    if ((r0.z > 0.0) == (r1.z > 0.0)) {
      gl_Position = vec4(2.0, 2.0, 2.0, 1.0);
      return;
    }
    v0 = uRot * (aP0 + uShift);
    v1 = uRot * (aP1 + uShift);
    mid = (v0 + v1) * 0.5;
  } else if (uPersp < 0.5 && aAlways > 1.5 && aAlways <= 2.5) {
    if (!(r0.z > 0.0 || r1.z > 0.0)) {
      gl_Position = vec4(2.0, 2.0, 2.0, 1.0);
      return;
    }
    v0 = uRot * (aP0 + uShift);
    v1 = uRot * (aP1 + uShift);
    mid = (v0 + v1) * 0.5;
  } else {
    v0 = uRot * (aP0 + uShift);
    v1 = uRot * (aP1 + uShift);
    mid = (v0 + v1) * 0.5;
    if (aAlways <= 1.5) {
      bool f0 = faces(r0, mid);
      bool f1 = faces(r1, mid);
      if (aOuter > 0.5) {
        vec3 eDir = v1 - v0;
        float c0 = eDir.x * r0.y - eDir.y * r0.x;
        float c1 = eDir.x * r1.y - eDir.y * r1.x;
        float m0 = abs(c0), m1 = abs(c1);
        bool handoff = min(m0, m1) <= uHandoff * max(m0, m1);
        float eL = length(eDir.xy);
        bool usable = min(m0, m1) > 0.15 * max(1e-6, eL);
        draw = usable ? ((c0 * c1 > 0.0) || handoff) : (f0 != f1);
      } else {
        draw = (f0 != f1);
      }
    } else if (aAlways <= 2.5) {
      draw = faces(r0, mid) || faces(r1, mid);
    }
    if (!draw) {
      gl_Position = vec4(2.0, 2.0, 2.0, 1.0);   // clipped, no fragments at all
      return;
    }
  }
  vec2 s0 = toPx(v0);
  vec2 s1 = toPx(v1);
  vec2 d = s1 - s0;
  float L = length(d);
  vec2 dir = L > 1e-6 ? d / L : vec2(1.0, 0.0);
  float peW = uPersp > 0.5 ? uFL / max(0.1, uFL - mid.z) : 1.0;
  // a contact's ink BORDER is its core plus one outline width, which is what
  // the 2D pass strokes underneath it
  // the contact BORDER (4) is its core plus one outline width; the test is
  // bounded because 5 is an ordinary outline and must not collect it
  bool isContact = aAlways > 2.5 && aAlways < 4.5;
  float w = aEdgeW > 0.0
      ? max(0.5, aEdgeW * uScale * peW) + (aAlways > 3.5 && isContact ? uWidth : 0.0)
      : uWidth;
  vec2 perp = vec2(-dir.y, dir.x) * (w * 0.5);
  // drawn with an index buffer, so gl_VertexID IS the corner (see quadIdx)
  int c = gl_VertexID;
  bool far = (c == 1 || c == 2);
  vec2 p = far ? s1 : s0;
  p += (c >= 2) ? perp : -perp;
  // half a width of overshoot at each end, so consecutive edges of one strip
  // meet instead of leaving a notch at every station.
  //
  // NOT ON A STROKE. That overshoot exists because an outline turns corners
  // between segments; a contact does not turn, its pieces are collinear and
  // abut exactly, so butt ends meet with no notch to fill. Extending them
  // instead pushes the contact HALF A WIDTH past each of the two CAs it names -
  // and the width follows the zoom and the perspective, so that overhang
  // breathes as the view moves, which reads as the ends not sitting on the
  // residues. A contact should stop where it stops.
  // ...and only a CONTACT gives up the overshoot. A double-sided edge is an
  // outline like any other: it turns corners between segments, so without the
  // overshoot every station leaves a notch.
  float over = isContact ? 0.0 : (w * 0.5);
  p += dir * (far ? over : -over);
  float zv = far ? v1.z : v0.z;
  // ...and the clip slab reads the same depth this vertex is placed at, so an
  // outline crossing the plane is cut at it rather than dropping whole
  vZv = zv;
  vec2 ndc = vec2(p.x / uSize.x * 2.0 - 1.0, 1.0 - p.y / uSize.y * 2.0);
  float t01 = (zv - uZRange.x) / max(1e-6, uZRange.y - uZRange.x);

  // BIAS SCALED BY WIDTH AND SLOPE, which is what stops the zigzag.
  //
  // The line is a screen-space quad straddling the edge, so half its width lies
  // OVER one of the two faces - at that face's depth, which is why it z-fights
  // at all. How much depth that half spans depends on two things the shader
  // already knows: how wide the line is, and how steeply the face recedes.
  //
  // On a face with normal n, moving one pixel sideways changes view depth by
  // |n.xy| / |n.z| / uScale. A constant bias therefore over-corrects a
  // face-on surface and under-corrects a grazing one, and under-correction
  // eats the quad in a slope-dependent pattern - a line that alternates
  // between drawn and missing along its length, which is the zigzag.
  //
  // The steeper of the two faces is the one to satisfy. |n.z| is floored
  // because a face exactly edge-on wants infinite bias and cannot have it.
  float sl0 = length(r0.xy) / max(0.08, abs(r0.z));
  float sl1 = length(r1.xy) / max(0.08, abs(r1.z));
  float slope = max(sl0, sl1);
  float dz = (w * 0.5 / max(1e-6, uScale)) * slope;   // in view units
  // the depth range maps to 2.0 of clip z, so convert before applying it
  float slopeBias = 2.0 * dz / max(1e-6, uZRange.y - uZRange.x);
  // AND CAP IT. A grazing face recedes arbitrarily fast, so the correction it
  // asks for is unbounded - and a line pushed that far forward stops being
  // hidden by anything, which surfaces interior edges the drawing should not
  // have. Capping the RESULT rather than the slope is what bounds the damage:
  // the cap is in clip depth, so it says directly how far in front of its own
  // surface a line may ever sit.
  slopeBias = min(slopeBias, uBiasMax);
  gl_Position = vec4(ndc, 1.0 - 2.0 * t01 - uBias - slopeBias, 1.0);

  // THE INK COLOUR, ported from inkColor():
  //     f  = inkFloor + (1 - inkFloor) * near        (the same depth fade the
  //                                                   fills get, so a faded
  //                                                   structure does not read
  //                                                   as a dark wireframe over
  //                                                   ghost geometry)
  //     ch = (tint == 0 ? INK_BASE : v * 0.7 * tint) * f + PAPER * (1 - f)
  //
  // Note the black term is DROPPED once the tint is non-zero - it is not a mix
  // between black and the colour, it is the colour scaled by 0.7 * tint. At
  // 0.5 an outline is a dark version of its own element rather than a grey.
  vec3 elem = aEdgeCol;
  bool core = aAlways > 2.5 && aAlways < 3.5;
  if (!core && uInkTint > 0.0 && uPalW > 0.5 && aEdgePal >= 0.0) {
    int pi = int(aEdgePal + 0.5);
    int pw = int(uPalW);
    elem = texelFetch(uPal, ivec2(pi % pw, pi / pw), 0).rgb * 255.0;
  }
  float f = 1.0;
  if (!core && uInkFloor < 1.0) {
    float tShade = (((v0.z + v1.z) * 0.5) - uShadeRange.x)
        / max(1e-6, uShadeRange.y - uShadeRange.x);
    f = uInkFloor + (1.0 - uInkFloor) * tShade;
  }
  vec3 ink = core ? aEdgeCol
      : (uInkTint <= 0.0 ? vec3(uInkBase) : elem * 0.7 * uInkTint);
  vInk = (f < 1.0 ? (ink * f + uPaperInk * (1.0 - f)) : ink) / 255.0;
}`;

const VSINK_PACKED = (() => {
    let out = VSINK;
    const drop = [
        'in vec3 aP0; in vec3 aP1; in vec3 aN0; in vec3 aN1; in float aAlways;',
        'in float aEdgeStick;',
        'in float aEdgePal;',
        'in vec3 aEdgeCol;',
        'in float aEdgeW;',
        'in float aEdgeRes;',
    ];
    for (const d of drop) {
        if (out.indexOf(d) < 0) {
            throw new Error('VSINK_PACKED missing attr decl: ' + d.slice(0, 40));
        }
        out = out.replace(d, '');
    }
    const hdr = `in vec3 aP0; in vec3 aP1;
in vec4 aN0In; in vec4 aN1In;
in vec2 aEdgeIds; in vec4 aEdgeColFlags; in float aEdgeW;
`;
    const unpack = `void main() {
  vec3 aN0 = aN0In.xyz;
  vec3 aN1 = aN1In.xyz;
  float aEdgeRes = aEdgeIds.x;
  float aEdgePal = aEdgeIds.y;
  vec3 aEdgeCol = aEdgeColFlags.rgb;
  float ew = aEdgeColFlags.w;
  float aAlways = mod(ew, 8.0) - 1.0;
  float aEdgeStick = mod(floor(ew * 0.125), 4.0);
`;
    const mainAt = 'void main() {\n';
    if (out.indexOf(mainAt) < 0) throw new Error('VSINK_PACKED missing main');
    return out.replace(mainAt, hdr + unpack);
})();

/* ======================================================= THE TUBE STYLE
 * A different drawing and a much simpler one. Where the cartoon builds a mesh
 * of ribbon slabs, the tube style is one CAPSULE per segment: the 2D pass
 * strokes a thick round-capped line between two projected positions and fills a
 * disc at each end. So there is nothing to capture and nothing to unproject -
 * the geometry IS the coordinates, and the whole port is one instanced quad per
 * segment with the capsule solved in the fragment shader.
 *
 * WHAT THE GPU DOES DIFFERENTLY, and it is the reason to do this at all: the 2D
 * pass has no depth buffer, so it sorts segments back to front and paints them
 * whole. Two tubes that genuinely cross therefore have to pick a winner, and
 * the loser passes behind at the crossing even where it should emerge in front.
 * Writing gl_FragDepth from the capsule's own surface makes them intersect.
 *
 * WHAT IT DOES NOT DO IS DECIDE THE COLOUR. The tube's shading is screen-space
 * occlusion - every segment darkened by whatever lies in front of it - which is
 * core/mol.js's own calculation, cached and recomputed when a gesture settles
 * rather than per frame. The colour arrives here already shaded, one per
 * segment, and is re-uploaded when that cache is rebuilt. During a drag there is
 * nothing to upload and the frame is one draw call.
 */
const VSTUBE = `#version 300 es
precision highp float;
in vec3 aP0;            // the segment's two ends, MODEL space
in vec3 aP1;
in float aRad;          // its radius in ANGSTROM, so it follows zoom like the rest
in vec3 aTCol;          // colour, already shaded, 0..255
// 1 = this end is a free end of the chain, 0 = the next segment continues it
in float aCapA, aCapB;
// WHAT COLOUR THE BALL AT EACH END IS, packed as r*65536 + g*256 + b. At a
// joint both segments carry the SAME one - the owner's - see buildTube.
in vec2 aJCol;
// 1 = annotation (a contact): the 2D pass excludes these from shading
in float aNoAO;
// THE TWO POSITIONS THIS SEGMENT RUNS BETWEEN, and the per-residue coverage
// texture they index - the same texel the cartoon's fills are tested against,
// read here so a ghosted selection fades the tube too. Averaged over the two
// ends, so a segment between a faded residue and a solid one is half faded
// rather than snapping to whichever end happened to be written first.
in float aResA, aResB;
uniform sampler2D uVis;
uniform float uVisW, uVisN;
uniform float uStateOn;
uniform vec4 uHoverTint, uSelectTint, uDimTint;
out float vFade;
uniform mat3 uRot;
uniform vec2 uSize;
uniform vec2 uZRange;
uniform float uScale, uPersp, uFL;
// WHERE THE VIEW IS CENTRED, as an offset from the centre the instances were
// built about - model space, so it goes in before the rotation. Orient moves
// the centre onto a selection; without this the tube stays framed on the
// coordinate mean it was built around. Zero on every frame that has not
// moved it. Same idea and same name as VS3D's.
uniform vec3 uShift;
// extra radius in DISPLAY pixels, and a depth push, for the outline pass
uniform float uGrowPx, uPushZ, uRatio;
uniform float uDepthCue;   // per-segment depth darkening, the flat cue
out vec2 vA, vB;        // the ends in device pixels
out float vRpx;         // the radius actually DRAWN, in device pixels
// ...and the tube's own radius, which is not the same thing on the outline pass.
// The capsule's depth comes from its surface, and a grown radius bulges further
// toward the eye - by far more than the depth push meant to keep the outline
// behind its own fill, so the outline won everywhere and the whole drawing came
// out at 0.7. The halo is a flat skirt around the TRUE tube, not a fatter tube.
out float vRfill;
out float vZA, vZB;     // view-space depth at each end
out vec3 vTCol;
out vec3 vJColA, vJColB;
out float vCapA, vCapB;
out float vNoAO;
void main() {
  vec3 a = uRot * (aP0 + uShift);
  vec3 b = uRot * (aP1 + uShift);
  float peA = uPersp > 0.5 ? uFL / max(0.1, uFL - a.z) : 1.0;
  float peB = uPersp > 0.5 ? uFL / max(0.1, uFL - b.z) : 1.0;
  vA = vec2(uSize.x * 0.5 + a.x * uScale * peA, uSize.y * 0.5 - a.y * uScale * peA);
  vB = vec2(uSize.x * 0.5 + b.x * uScale * peB, uSize.y * 0.5 - b.y * uScale * peB);
  vZA = a.z; vZB = b.z;
  vCapA = aCapA; vCapB = aCapB; vNoAO = aNoAO;
  // THIS SEGMENT'S COVERAGE, from the two residues it runs between. The same
  // texel VS3D reads, through the same clamp: an out-of-range texelFetch
  // returns 0, which reads as hidden, so a stray index must not delete
  // geometry. A contact is annotation laid across the chain and keeps its own
  // ends, so it is not ghosted with the residues it happens to touch.
  vFade = 1.0;
  int stA = 0, stB = 0;
  if (uVisW > 0.5 && aNoAO < 0.5) {
    int w = int(uVisW);
    int ra = clamp(int(aResA + 0.5), 0, int(uVisN) - 1);
    int rb = clamp(int(aResB + 0.5), 0, int(uVisN) - 1);
    vec2 va = texelFetch(uVis, ivec2(ra % w, ra / w), 0).rg;
    vec2 vb = texelFetch(uVis, ivec2(rb % w, rb / w), 0).rg;
    vFade = (va.r + vb.r) * 0.5;
    // ...and a segment with nothing left of it is dropped outright rather than
    // dithered down to no pixels, which is what the fills do at zero.
    if (vFade <= 0.0) { gl_Position = vec4(2.0, 2.0, 2.0, 1.0); return; }
    if (uStateOn > 0.5) {
      stA = int(floor(va.g * 255.0 + 0.5));
      stB = int(floor(vb.g * 255.0 + 0.5));
    }
  }
  vJColA = vec3(floor(aJCol.x / 65536.0),
      floor(mod(aJCol.x / 256.0, 256.0)), floor(mod(aJCol.x, 256.0))) / 255.0;
  vJColB = vec3(floor(aJCol.y / 65536.0),
      floor(mod(aJCol.y / 256.0, 256.0)), floor(mod(aJCol.y, 256.0))) / 255.0;
  if (uStateOn > 0.5) {
    if (stA > 0) {
      if ((stA & 1) != 0) vJColA = mix(vJColA, uDimTint.rgb, uDimTint.a);
      if ((stA & 2) != 0) vJColA = mix(vJColA, uSelectTint.rgb, uSelectTint.a);
      if ((stA & 4) != 0) vJColA = mix(vJColA, uHoverTint.rgb, uHoverTint.a);
    }
    if (stB > 0) {
      if ((stB & 1) != 0) vJColB = mix(vJColB, uDimTint.rgb, uDimTint.a);
      if ((stB & 2) != 0) vJColB = mix(vJColB, uSelectTint.rgb, uSelectTint.a);
      if ((stB & 4) != 0) vJColB = mix(vJColB, uHoverTint.rgb, uHoverTint.a);
    }
  }
  // ONE TONE PER SEGMENT, and that is the point. The style is flat segments
  // with a dark rim, not lit tubes: the shading has to be constant across a
  // capsule or it stops reading as a flat mark. So the depth cue is computed
  // HERE, per instance, from the segment's own midpoint - free, and it cannot
  // vary across the fragment the way a surface normal does.
  //
  // It replaces the 2D pass's screen-space occlusion, which is a better cue and
  // costs ~90% of the frame (9FOG: 67 ms with, 6.8 ms without). This is the
  // cheap half of that idea: things further away are darker.
  float zMid = (a.z + b.z) * 0.5;
  float near01 = clamp((zMid - uZRange.x) / max(1e-6, uZRange.y - uZRange.x), 0.0, 1.0);
  vTCol = (aTCol / 255.0) * (uDepthCue > 0.5 ? (0.74 + 0.26 * near01) : 1.0);
  if (uStateOn > 0.5 && aNoAO < 0.5) {
    int stSeg = ((stA & stB & 1) != 0 ? 1 : 0) | ((stA | stB) & 6);
    if (stSeg > 0) {
      if ((stSeg & 1) != 0) vTCol = mix(vTCol, uDimTint.rgb, uDimTint.a);
      if ((stSeg & 2) != 0) vTCol = mix(vTCol, uSelectTint.rgb, uSelectTint.a);
      if ((stSeg & 4) != 0) vTCol = mix(vTCol, uHoverTint.rgb, uHoverTint.a);
    }
  }
  // THE RADIUS FOLLOWS THE PERSPECTIVE, averaged over the segment, which is
  // what the 2D pass does: it scales the stroke by the mean of its two ends'
  // perspective factors rather than per pixel.
  float pe = (peA + peB) * 0.5;
  vRfill = aRad * uScale * pe;
  // A PLUGIN'S CAPSULE THAT ASKED FOR NO INK (annotation slot 2) grows no
  // skirt: the outline and the fill are ONE pass that picks per fragment, so
  // the rim is taken away by giving it no width - dropping the instance would
  // leave the prepass's depth with nothing drawn over it, a paper-white hole.
  vRpx = vRfill + (aNoAO > 1.5 ? 0.0 : uGrowPx * uRatio);
  // A QUAD THAT COVERS THE CAPSULE: along the segment, extended by the radius
  // at each end so the round caps are inside it, and half a radius wider than
  // the tube on each side.
  vec2 d = vB - vA;
  float L = length(d);
  vec2 t = L > 1e-6 ? d / L : vec2(1.0, 0.0);
  vec2 n = vec2(-t.y, t.x);
  // drawn with an index buffer, so gl_VertexID IS the corner (see quadIdx)
  int c = gl_VertexID;
  float along = (c == 0 || c == 3) ? -vRpx : L + vRpx;
  float across = (c == 0 || c == 1) ? -vRpx : vRpx;
  vec2 p = vA + t * along + n * across;
  vec2 ndc = vec2(p.x / uSize.x * 2.0 - 1.0, 1.0 - p.y / uSize.y * 2.0);
  // A CONSERVATIVE DEPTH FOR THE QUAD, WHICH IS WHAT BUYS BACK EARLY-Z.
  //
  // This used to be 0 - the quad sat at the middle of the depth range and the
  // fragment shader wrote the real depth. Writing gl_FragDepth switches off
  // early depth rejection on every GPU, so at a capsid's depth complexity every
  // layer of every capsule ran the full fragment shader whether it could be
  // seen or not. That is what made the draw 58 ms on 3J3Q.
  //
  // Declaring the fragment depth depth_greater gives the hardware permission
  // to reject against the POLYGON's depth first, and the promise it needs is
  // that the shader's depth is never nearer than this one. So the quad is
  // placed at the nearest point the capsule can reach: the nearer end's axis,
  // plus a radius for the bulge. Every fragment's own zSurf is at or behind it
  // by construction, and uPushZ only ever pushes further back.
  float zNear = max(vZA, vZB) + aRad;
  float tNear = clamp((zNear - uZRange.x) / max(1.0e-6, uZRange.y - uZRange.x),
                      0.0, 1.0);
  gl_Position = vec4(ndc, 1.0 - 2.0 * tNear, 1.0);
}`;

// A FULL-SCREEN TRIANGLE with no attributes at all - gl_VertexID is enough,
// and it keeps the tube's instanced attribute state from having to be torn
// down and rebuilt around the occlusion pass.
const VSQUAD = `#version 300 es
void main() {
  vec2 p = vec2(float((gl_VertexID << 1) & 2), float(gl_VertexID & 2));
  gl_Position = vec4(p * 2.0 - 1.0, 0.0, 1.0);
}`;

// SCREEN-SPACE OCCLUSION, and the reason it exists rather than the CPU pass.
//
// The 2D renderer shades a segment by testing it against every other segment
// in front of it: two nested loops over the visible list, a grid above a size
// threshold. It is the single most expensive thing in the style - on 9FOG it
// is ~90% of the frame - and it grows with the structure, which is the wrong
// direction when the whole point of the GPU path is 3J3Q.
//
// The kernels below are the CPU's, unchanged: a rational stand-in for a
// sigmoid, c^2 / (c^2 + d^2 * 2), summed for shadow and maxed for tint, with
// the same cutoffs derived from the same reference bond lengths. What changes
// is WHAT IS SUMMED OVER. The CPU sums over segments; this sums over samples
// of the depth field the capsules just wrote, so the cost is a function of the
// number of PIXELS and not of the number of segments. Ten thousand segments
// cost exactly what five hundred do.
//
// Two consequences worth naming, because they are visible:
//
//  - It is better at crossings. The CPU compares segment CENTRES, so where one
//    strand passes over another the shadow is attributed to the whole segment
//    and the crossing softens into a general darkening. Sampling the depth
//    field puts the darkening where the strands actually cross, and the two
//    read as two, which is the thing a tube drawing has to get right.
//  - It only sees the front-most surface along each ray, where the CPU counts
//    every segment behind it too. That undercounts burial by a roughly
//    constant factor, which is what uDensity absorbs.
// THE MATCHING RESOLVE. A 4x4 box, which is exactly the period of the
// interleaved rotation above, so every output pixel averages one full set of
// sixteen sample orientations.
//
// It is depth-weighted, and that is not a refinement. A plain box would drag
// the dark band from behind a crossing out across the strand in front of it,
// and that halo is what makes screen-space occlusion look dirty. Weighting each
// tap by how near its depth is to the centre's keeps the average inside one
// surface: smooth along a tube, hard where one passes over another - which is
// the one place the drawing needs an edge.
const FBLUR = `#version 300 es
precision highp float;
uniform sampler2D uAOTex;
uniform sampler2D uZTex;
uniform vec2 uTexel;
uniform vec2 uUVMax;
out vec2 fragAO;
void main() {
  vec2 uvMin = 0.5 * uTexel;
  vec2 uv = clamp(gl_FragCoord.xy * uTexel, uvMin, uUVMax);
  float zc = texture(uZTex, uv).r;
  if (zc < -1.0e8) { fragAO = vec2(1.0, 1.0); return; }
  vec2 acc = vec2(0.0);
  float wsum = 0.0;
  for (int y = -2; y <= 1; y++) {
    for (int x = -2; x <= 1; x++) {
      vec2 uvk = clamp(uv + vec2(float(x), float(y)) * uTexel, uvMin, uUVMax);
      float zn = texture(uZTex, uvk).r;
      if (zn < -1.0e8) continue;
      float w = exp(-abs(zn - zc) * 1.5);
      acc += texture(uAOTex, uvk).rg * w;
      wsum += w;
    }
  }
  fragAO = wsum > 0.0 ? acc / wsum : texture(uAOTex, uv).rg;
}`;

const FSAO = `#version 300 es
precision highp float;
uniform sampler2D uZTex;
uniform vec2 uTexel;           // 1 / size of the depth texture, in pixels
uniform vec2 uUVMax;
uniform float uScale;          // device pixels per Angstrom at pe = 1
uniform float uPersp, uFL;
uniform float uShadowCut, uShadowMax;   // Angstrom, from REF_LENGTHS
uniform float uTintCut, uTintMax;
uniform float uStrength;       // the shadow slider
uniform float uIntensity;      // 0.95, the CPU's per-unit darkening
uniform float uDensity;        // segments per square Angstrom, times the gain
uniform float uSelfBias;       // Angstrom; below this a sample is the same tube
out vec2 fragAO;
const int NS = 28;             // burial: a wide disc, area-uniform
const int NT = 10;             // contact: a tight disc, where crossings live
void main() {
  vec2 uvMin = 0.5 * uTexel;
  vec2 uv = clamp(gl_FragCoord.xy * uTexel, uvMin, uUVMax);
  float zc = texture(uZTex, uv).r;
  if (zc < -1.0e8) { fragAO = vec2(1.0, 1.0); return; }   // paper
  float pe = uPersp > 0.5 ? uFL / max(0.1, uFL - zc) : 1.0;
  float pxPerA = max(1.0e-6, uScale * pe);
  float sc2 = uShadowCut * uShadowCut;
  float tc2 = uTintCut * uTintCut;
  float shadowSum = 0.0;
  float maxTint = 0.0;
  // BURIAL. Radii as sqrt(i/N) so the taps are uniform per unit AREA, which is
  // what lets one tap stand for a fixed patch of the disc and the whole sum be
  // scaled by a single density.
  float wArea = (3.14159265 * uShadowMax * uShadowMax / float(NS)) * uDensity;
  // INTERLEAVED SAMPLING. Twenty-odd taps is a coarse estimate of the disc
  // however they are placed, and placing them at the SAME angles for every
  // pixel makes the error identical across a neighbourhood - it shows up as
  // blotches and facets that look like shading and are not.
  //
  // A random per-pixel rotation fixes that but replaces it with grain, and
  // grain only averages out if you blur far enough to collect a fair sample of
  // rotations - which a small blur does not. So the rotation is not random: it
  // is the pixel's position in a 4x4 block, giving sixteen evenly spaced
  // angles, arranged so that EVERY 4x4 block contains each one exactly once.
  // The 4x4 blur that follows therefore averages a complete, fair set every
  // time, and the estimate lands at 16 x 28 effective taps for the cost of 28.
  ivec2 ip = ivec2(gl_FragCoord.xy) & 3;
  float rot = float(ip.x + (ip.y << 2)) * (6.2831853 / 16.0);
  for (int i = 0; i < NS; i++) {
    float fi = (float(i) + 0.5) / float(NS);
    float ang = float(i) * 2.39996323 + rot;   // golden angle, so no ring pattern
    float rr = sqrt(fi);
    float dA = rr * uShadowMax;
    vec2 off = vec2(cos(ang), sin(ang)) * dA * pxPerA;
    float zs = texture(uZTex, clamp(uv + off * uTexel, uvMin, uUVMax)).r;
    if (zs < -1.0e8) continue;
    float dz = zs - zc;
    if (dz <= uSelfBias) continue;          // behind, or the same tube's bulge
    shadowSum += (sc2 / (sc2 + (dA * dA + dz * dz) * 2.0)) * wArea;
  }
  // CONTACT. The tint cutoff is ~1.9 Angstrom, so this term is only alive
  // within a couple of Angstrom of something in front - which is exactly the
  // pixels beside a crossing. It is a max, not a sum: one occluder is enough.
  for (int i = 0; i < NT; i++) {
    float fi = (float(i) + 0.5) / float(NT);
    float ang = float(i) * 2.39996323 + rot + 1.1;
    float dA = sqrt(fi) * uTintMax;
    vec2 off = vec2(cos(ang), sin(ang)) * dA * pxPerA;
    float zs = texture(uZTex, clamp(uv + off * uTexel, uvMin, uUVMax)).r;
    if (zs < -1.0e8) continue;
    if (zs - zc <= uSelfBias) continue;
    maxTint = max(maxTint, tc2 / (tc2 + dA * dA * 2.0));
  }
  shadowSum = min(shadowSum * uStrength, 12.0);   // MAX_SHADOW_SUM
  fragAO = vec2(pow(uIntensity, shadowSum), 1.0 - maxTint * uStrength);
}`;

const FSTUBE = `#version 300 es
__CONSEXT__
precision highp float;
__CONSDECL__
in vec2 vA, vB;
in float vFade;         // this segment's coverage - see VSTUBE
in float vRpx;
in float vRfill;
in float vZA, vZB;
in vec3 vTCol;
in vec3 vJColA, vJColB;
in float vCapA, vCapB;
in float vNoAO;
uniform vec2 uZRange;
uniform float uScale, uPersp, uFL, uPushZ;
${CLIP_GLSL}
// HOW WIDE THE SKIRT IS, in device pixels, and whether there is one at all.
// The vertex shader grows the quad by it; the fragment shader needs it too,
// now that a fragment decides for itself whether it is skirt or fill.
uniform float uGrowPx;
uniform float uSkirtZ;
uniform float uCapZ;
// 1 = a free end keeps its round skirt, 0 = every end is cut square
uniform float uEndCaps;
// the skirt is the fill darkened - the 2D pass's own gap-filler colour
uniform float uDarken;
// 1 = light the capsule per fragment, 0 = flat (the outline skirt)
uniform float uLit;
// THE OCCLUSION, computed on the GPU from a depth prepass rather than on the
// CPU from every pair of segments. uZOnly makes this the prepass itself: the
// shader writes the capsule's view depth in Angstrom instead of a colour.
uniform float uZOnly;
uniform float uUseAO;
uniform vec2 uSizeF;
uniform vec2 uAOTexel;
uniform vec2 uAOUVMax;
uniform sampler2D uAOTex;
out vec4 fragColor;
void main() {
  // THE FRAGMENT'S OWN POSITION, TAKEN FROM gl_FragCoord RATHER THAN
  // INTERPOLATED ACROSS THE QUAD.
  //
  // It used to arrive as a varying, which made it a function of the quad's
  // corners: the same pixel on a differently-sized quad interpolates to a
  // last-bit-different position, and since the bulge is sqrt(r^2 - dist^2),
  // whose slope is unbounded at the silhouette, that becomes a LARGE difference
  // in depth right at a tube's edge. The prepass and the draw both write depth
  // and the draw tests LEQUAL against the prepass, so they have to agree - and
  // with a varying the only way to make them agree was to rasterise the same
  // grown quad in both, which had the prepass shading four times the fragments
  // it kept, at a capsid's outline-to-tube ratio.
  //
  // Read from gl_FragCoord it is the pixel centre, exactly, whatever quad
  // carried the fragment there. The two passes agree by construction and the
  // prepass can go back to the tube's own quad. vA/vB measure y downward from
  // the top, gl_FragCoord upward from the bottom.
  vec2 vPx = vec2(gl_FragCoord.x - uViewportOrg.x, uSizeF.y - (gl_FragCoord.y - uViewportOrg.y));
  // distance to the segment, in pixels, and how far along it the nearest point is
  vec2 d = vB - vA;
  float L2 = dot(d, d);
  float tRaw = L2 > 1e-9 ? dot(vPx - vA, d) / L2 : 0.0;
  float t = clamp(tRaw, 0.0, 1.0);
  vec2 q = vA + d * t;
  float dist = length(vPx - q);
  if (dist > vRpx) discard;              // outside the capsule
  // SKIRT OR FILL, DECIDED PER FRAGMENT INSTEAD OF PER PASS.
  //
  // These were two draws over the same instances: one at the grown radius that
  // discarded everything inside the tube, then one at the true radius. Measured
  // on 4UG0 they were the two most expensive things in the frame by a wide
  // margin - 5.1 ms and 6.3 ms of a 13.6 ms GPU frame - because a capsule quad
  // is mostly overdraw and the shader writes gl_FragDepth, which switches off
  // early-Z, so every fragment of every layer runs in full.
  //
  // The two regions are disjoint by construction: the skirt is dist > vRfill
  // and the fill is dist <= it. Nothing needed them in separate passes except
  // the depth ordering, and that is carried by the depth each writes - the
  // skirt at its tube's nearest point, pushed back by uPushZ so its own fill
  // beats it on a tie - which is per fragment and does not care which draw it
  // arrived in. So the grown quad is rasterised ONCE and each fragment picks.
  bool skirt = dist > vRfill;
  // WHICH CAP THIS FRAGMENT IS BEYOND, if any: 2 a joint cap, 1 a free end,
  // 0 a butt cut. Declared out here because the depth block below needs it
  // too, and a GLSL block scope does not reach it.
  float capKind = 0.0;
  if (tRaw < 0.0) capKind = vCapA;
  else if (tRaw > 1.0) capKind = vCapB;
  // WHY THE OUTLINE STOPS SQUARE IN THE MIDDLE OF A CHAIN.
  // Every segment carries its own rim, so a round cap at a joint draws a dark
  // arc BETWEEN consecutive residues and the backbone reads as a string of
  // sausages rather than one tube. A joint is not an end of anything: the next
  // segment starts exactly there. So on the outline pass the halo is cut off
  // flush at any end another segment continues, and the neighbour's halo takes
  // over from the same plane. Only a genuinely free end - a chain terminus, a
  // break - keeps its round cap. The FILL is always round, which is what
  // closes the wedge on the outside of a bend.
  // This is the 2D pass's rule too (shouldRoundEndpoint / the butt-capped gap
  // filler); the GPU had simply been rounding everything.
  if (skirt) {
    // no outline asked for: the grown radius is the true one and there is no
    // skirt to draw
    if (uGrowPx <= 0.0) discard;
    // OUTLINE MODE 'partial' CUTS EVERY END SQUARE. The 2D pass strokes the rim
    // butt-capped along the segment and only adds the round cap at a free end
    // when the mode is 'full'; this path treated anything that was not 'none'
    // as 'full', so partial came out with rounded outline caps at every chain
    // terminus that the 2D pass does not draw.
    if (tRaw < 0.0 || tRaw > 1.0) {
        if (capKind < 0.5) discard;             // butt cut
        // 3 = round fill, no outline cap. See the builder: that is the state
        // cartoonJointCaps = false asks for, and it has to keep the round FILL
        // or the elbow opens up.
        if (capKind > 2.5) discard;
        // 'partial' drops EVERY round outline cap, joint and free end alike -
        // the 2D pass gates both on outlineMode === 'full', in one branch.
        if (uEndCaps < 0.5) discard;
    }
  }
  // THE SURFACE, not the centre line. A tube is round, so the fragment nearest
  // the eye at distance d from the axis stands proud of it by
  // sqrt(r^2 - dist^2) - in PIXELS, which becomes Angstrom by dividing out the
  // same scale that put it there. Without this the whole capsule sits at its
  // axis depth and two crossing tubes meet as a flat seam instead of one
  // passing over the other.
  float zAxis = mix(vZA, vZB, t);
  float pe = uPersp > 0.5 ? uFL / max(0.1, uFL - zAxis) : 1.0;
  // FROM THE TUBE, NOT FROM THE HALO. Clamped so the skirt outside the tube
  // sits at the tube's own rim depth rather than diving behind it.
  float dIn = min(dist, vRfill);
  float bulgePx = sqrt(max(0.0, vRfill * vRfill - dIn * dIn));
  float zSurf = zAxis + bulgePx / max(1e-6, uScale * pe);
  // THE CLIP SLAB CUTS THE SURFACE, NOT THE AXIS. zSurf is where this fragment
  // of the tube actually is in depth, so a capsule crossing the plane is opened
  // at it - a hole with the tube's own rim - which is what clipping into a
  // tube looks like. Cutting on the axis depth would take whole segments.
  if (clipped(zSurf, vFade)) discard;
  // THE OUTLINE IS A SKIRT OUTSIDE THE TUBE, NOT A FATTER TUBE BEHIND IT.
  // This is the whole of what makes a depth buffer behave like the 2D pass's
  // painter, which strokes each segment's rim and then its fill, in depth
  // order, so a rim covers whatever is behind it and is covered by whatever is
  // in front - and is never in a tie, because order decides.
  //
  // A depth buffer has no order, so the geometry has to avoid the tie instead.
  // Two things went wrong before, and they pull in opposite directions:
  //
  //  - Put the skirt at its own surface depth and it wins over its OWN fill,
  //    printing a dark disc over the tube.
  //  - Sink it behind the tube to stop that, and it starts losing to fills that
  //    are behind the tube but in front of the sunk skirt. That does not remove
  //    a tie, it CHOPS THE RIM UP: what should be one continuous outline
  //    survives only in fragments, and because each fragment is butt-cut square
  //    at the joints, two segments meeting at an angle leave two straight
  //    dashes crossing each other. Those are the crosses at the corners. Deeper
  //    sinking just erases more of the rim - measured, the dark pixels fell
  //    steadily and the crosses never went away.
  //
  // Discarding the part of the skirt that lies inside its own fill removes the
  // conflict at its source: there is then no pixel where a segment's outline
  // and its own fill both want to be, so the skirt can sit at the tube's rim
  // depth and win against everything genuinely behind it. Which it does for
  if (skirt) {
    // ...and the skirt carries the depth of the NEAREST point of the tube it
    // belongs to, not the depth of the rim it sits on.
    //
    // This is the part that took two wrong answers to find. The 2D painter
    // decides coverage per SEGMENT: it strokes a rim, fills it, and moves to
    // the next one, so a nearer segment's rim covers a farther segment
    // outright. A depth buffer decides per PIXEL, and the thing it compares
    // against is the far tube's BULGED surface - which stands up to a radius
    // proud of its axis and can therefore poke in front of the near tube's rim
    // even while the near tube is, as a whole, in front. Wherever it does, one
    // pixel of rim is erased. Strung along a segment that is exactly a rim
    // chopped into dashes, and where two segments meet at an angle the two sets
    // of dashes cross - the crosses at the corners.
    //
    // Giving the skirt zAxis + r makes it as near as its own tube ever gets, so
    // it beats everything its own tube beats and the rim comes back in one
    // piece. uPushZ then settles the exact ties (a joint, where both tubes'
    // front surfaces meet at the shared point) in the fill's favour.
    // HOW FAR TOWARD THE EYE THE SKIRT SITS, as a fraction of the tube's
    // radius, and it is the one number that decides whether the outline is
    // right. Too near and a rim punches through tubes that are in front of it,
    // which is ink the 2D pass does not draw; too far and other tubes' bulges
    // beat it and the rim breaks into dashes, which is ink the 2D pass does
    // draw and this one loses.
    // A JOINT CAP SITS AT THE JOINT'S OWN AXIS, not proud of it.
    //
    // The disc is centred on a position two tubes share, so both of their
    // fills bulge up to a full radius in front of it there - and that is
    // exactly what should hide it. At the axis it survives only where neither
    // fill reaches: outside the elbow, which is where the 2D pass's disc
    // survives too. Given the side bands' uSkirtZ it would instead print
    // across the joint, which is the artefact this whole thing has to avoid.
    float sz = (capKind > 1.5) ? uCapZ : uSkirtZ;
    zSurf = zAxis + sz * vRfill / max(1e-6, uScale * pe);
  }
  float t01 = (zSurf - uZRange.x) / max(1e-6, uZRange.y - uZRange.x);
  // NDC z is 1 - 2*t01, the same mapping the other programs put in gl_Position,
  // and the depth buffer wants (z + 1) / 2 - which is 1 - t01. Clamping the NDC
  // value to 0..1 BEFORE that conversion, as this did, throws away the whole
  // near half of the range: every fragment nearer than the midpoint came out at
  // exactly 0.5 and nothing occluded anything correctly.
  //
  // uPushZ moves it AWAY from the eye for the outline pass, so a segment's own
  // fill wins where the two coincide.
  // THE DRAW TESTS LEQUAL AGAINST WHAT THE PREPASS LEFT HERE, so the two have
  // to agree to the last bit. They do, and only because they rasterise the same
  // triangles: vPx is interpolated across the quad, and the same pixel on a
  // differently-sized quad lands on different barycentric weights. That is not
  // a rounding curiosity - the bulge is sqrt(r^2 - dist^2), whose slope is
  // unbounded at the silhouette, so a last-bit difference in vPx becomes a
  // large difference in depth exactly at a tube's edge. Trying to absorb it
  // with a tolerance instead cost every outline in the picture.
  gl_FragDepth = clamp(1.0 - t01 + (skirt ? uPushZ : 0.0), 0.0, 1.0);
  // THE CAPSULE'S OWN NORMAL, which is what the screen-space occlusion was
  // standing in for. The 2D pass has no surface to light, so it fakes depth by
  // darkening each segment by however much lies in front of it - an O(n^2)
  // pass over the whole structure, measured at ~90% of the frame. A capsule
  // HAS a surface: the offset from the axis gives x and y, the bulge gives z,
  // and one dot product does what the occlusion pass was approximating.
  //
  // It is not the same picture. It is a rounder, more literal one - the
  // original was always pseudo-3D - and it costs nothing per frame.
  // THE PREPASS. Same geometry, same depth, but the colour channel carries the
  // surface's view z so the occlusion pass can read a real depth field instead
  // of guessing one from segment centres.
  if (uZOnly > 0.5) { fragColor = vec4(zSurf, 0.0, 0.0, 1.0); return; }
  // THE BALL AT A JOINT IS ONE COLOUR, AND IT IS DECIDED ON THE CPU.
  //
  // Two segments meeting at an atom overlap in a lens, and a depth buffer
  // picks between their surfaces per pixel. Their surfaces cross right there,
  // so the pick flips inside the lens and the seam between two differently
  // coloured segments is a hard diagonal - two bonds that appear to cross in
  // the middle. Arbitrating that by depth was tried twice, by cutting the
  // unowned side out (which exposed the joint cap's rim, since that rim is
  // hidden precisely BY both fills being there) and by pushing it back (which
  // needs to know which end's ball a fragment is in, and a segment pointing at
  // the camera projects both its ends into the same disc).
  //
  // Nothing needs to win. Both segments paint the ball in the OWNER's colour,
  // so whichever surface the depth buffer picks, the colour is the same and
  // there is no seam to place. The geometry is untouched - every fill, every
  // rim, every depth is exactly what it was - and the boundary is the ball's
  // own circle, which is the arc the 2D pass draws.
  vec3 col = vTCol;
  if (!skirt) {
    // a free end (cap 1) keeps its own colour; a joint - owned (2, 3) or not
    // (0) - takes the ball's. Which end is decided by the half of the segment
    // this fragment sits on, which stays meaningful when the two ends land on
    // top of each other on screen.
    if (tRaw < 0.5) {
      if ((vCapA < 0.5 || vCapA > 1.5) && distance(vPx, vA) < vRfill) col = vJColA;
    } else if ((vCapB < 0.5 || vCapB > 1.5) && distance(vPx, vB) < vRfill) {
      col = vJColB;
    }
  }
  // EXACTLY THE 2D PASS'S TWO TERMS, applied to a per-pixel occlusion instead
  // of a per-segment one: whiten by how exposed the pixel is, then darken by
  // how much lies in front of it. Same constants, same order - see the
  // shading block in core/mol.js.
  if (uUseAO > 0.5 && vNoAO < 0.5) {
    vec2 ao = texture(uAOTex, clamp((gl_FragCoord.xy - uViewportOrg) * uAOTexel, 0.5 * uAOTexel, uAOUVMax)).rg;
    col += (1.0 - col) * ((0.50 * ao.g) / 3.0);
    col *= (0.20 + 0.80 * ao.r);
  }
  if (uLit > 0.5 && !skirt) {
    vec2 off = (vPx - q) / max(1e-6, vRfill);
    vec3 nrm = normalize(vec3(off.x, -off.y, bulgePx / max(1e-6, vRfill)));
    const vec3 L = normalize(vec3(-0.45, 0.6, 0.75));
    float dif = max(0.0, dot(nrm, L));
    // ambient floor plus diffuse, then a soft rim so a tube reads as round
    // even where it faces away from the light
    float lum = 0.62 + 0.38 * dif;
    lum += 0.14 * pow(max(0.0, 1.0 - nrm.z), 2.0) * dif;
    col = clamp(col * lum, 0.0, 1.0);
  }
  fragColor = vec4(col * (skirt ? uDarken : 1.0), 1.0);
}`;

// ---- THE PAPER ---------------------------------------------------------
// The pencil grain is not stroke geometry and never was: the 2D renderer builds
// ONE 128 px tile of three-octave value noise, repeats it across the canvas,
// masks it to the structure's alpha and multiplies it down at 0.54. Only the
// middle two steps are the canvas's; on the GPU the mask is free, because a
// fragment only exists where geometry drew, and the multiply is arithmetic.
//
// So this is the whole port: sample the SAME tile at the fragment's canvas
// position and scale the colour by it. It goes in BOTH fragment shaders,
// because the 2D pass grains the finished frame - outline included.
//
// THE GRAIN DOES NOT ZOOM, and here that is not a decision but a consequence:
// gl_FragCoord is in device pixels, so the tile is pinned to the canvas whatever
// the view does. The paper is the medium, not the subject.
const GRAIN_GLSL = `
uniform sampler2D uPaperTex;
uniform vec2 uPaperSize;    // the drawing buffer, in device pixels
uniform float uPencil;      // PENCIL_STRENGTH * amount; 0 is off
uniform float uGrainK;      // GRAIN_SCALE: <1 minifies, so finer
vec3 grainAt(vec3 c) {
  if (uPencil <= 0.001) return c;
  // MATCH THE 2D PATTERN TRANSFORM EXACTLY. It maps pattern space to canvas
  // space as x = k*u + (cx - k*cx), so u = (x - cx)/k + cx, about the canvas
  // centre. The phase is invisible on its own, but the lab diffs this against
  // the 2D frame and a half-tile shift in noise would swamp every real
  // difference. gl_FragCoord.y counts up and canvas y counts down.
  vec2 ctr = uPaperSize * 0.5;
  vec2 localP = gl_FragCoord.xy - uViewportOrg;
  vec2 p = vec2(localP.x, uPaperSize.y - localP.y);
  vec2 u = (p - ctr) / uGrainK + ctr;
  vec3 g = texture(uPaperTex, u / 128.0).rgb;
  // The canvas does dst*(1-a) + a*dst*src, which is dst * mix(1, src, a) -
  // a multiply that leaves the highlights alone, which is how a pencil lays
  // colour down. Straight multiplication at full strength reads as dirt.
  return c * mix(vec3(1.0), g, uPencil);
}`;

// THE PICTURE ONTO THE CANVAS. blitFramebuffer would be the obvious way and it
// is not available: the context is created with antialias: true, so the default
// framebuffer is multisampled, and blitting a single-sample buffer into one is
// an INVALID_OPERATION - silently, as far as the picture is concerned, which is
// what a blank white frame turned out to be. A textured triangle has no such
// restriction and costs nothing measurable.
const FSCOPY = `#version 300 es
precision highp float;
uniform sampler2D uSrc;
uniform vec2 uViewportOrg;
out vec4 fragColor;
void main() { fragColor = texelFetch(uSrc, ivec2(gl_FragCoord.xy - uViewportOrg), 0); }`;

const FSINK = `#version 300 es
precision highp float;
in vec3 vInk; in float vZv; in float vFade; out vec4 fragColor;
${CLIP_GLSL}
${GRAIN_GLSL}
void main() {
  if (clipped(vZv, vFade)) discard;
  fragColor = vec4(grainAt(vInk), 1.0);
}`;

const FS = `#version 300 es
precision highp float;
in vec3 vCol; in float vCull; in float vZv; in float vFade; out vec4 fragColor;
in vec2 vDisc; in float vIsDisc;
// THE OCCLUSION, BORROWED WHOLE FROM THE TUBE. uZOnly makes this pass the depth
// prepass the shadow is computed from - the same fragment writing its view
// depth in Angstrom instead of a colour - and uAOTex is the answer coming back.
// Nothing in FSAO is about capsules: it reads a depth field and returns how
// buried each pixel is, so the cartoon needs no shader of its own, only its own
// constants (see drawResident).
uniform float uZOnly, uUseAO;
uniform float uShadeAmt, uHiGain, uCel;
// THE OUTLINE CONTROL, in device pixels, for the one thing this pass outlines
// itself: a lone atom's disc (the ink pass cannot - the circle is not in the
// mesh, only the square around it). Zero means the drawing has no outlines,
// and the ring must go with them.
uniform float uDiscInk;
// how much of the colour the shadow may take where it is fully buried
uniform float uAOAmt;
uniform vec2 uSizeF;
uniform vec2 uAOTexel;
uniform vec2 uAOUVMax;
uniform sampler2D uAOTex;
${CLIP_GLSL}
${GRAIN_GLSL}
void main() {
  // the per-frame version of the renderer's STICK_CULL: a face is dropped when
  // it turns away, decided now rather than when the mesh was captured
  if (vCull > 0.5) discard;
  // ...AND THE RESIDUE'S OWN COVERAGE WITH IT. One call, because the slab and
  // the ghost are the same kind of thing: a fraction of the pixels kept. It is
  // dropped here rather than after the prepass on purpose - a ghosted residue
  // that still wrote depth would go on shadowing what shows through it.
  if (clipped(vZv, vFade)) discard;
  // A LONE ATOM: THE QUAD IS A SQUARE AND THE ATOM IS A CIRCLE.
  //
  // Solved here rather than tessellated, and shaded the way the 2D pass shades
  // one - concentric bands stepping toward a centre offset along the light,
  // which is the flat read of a highlight sitting off-centre on a ball.
  // Cut BEFORE the depth prepass returns, or the shadow pass sees the square.
  float discQ = 1.0;
  bool discRim = false;
  if (vIsDisc > 0.5) {
    float r = length(vDisc);
    if (r > 1.0) discard;
    float px = max(fwidth(vDisc.x), fwidth(vDisc.y));
    float wG = clamp((2.0 / max(1e-4, px) - 2.0) / 3.0, 0.0, 1.0);
    float gn = 0.35 * wG;
    if (uShadeAmt > 0.001 && gn >= 0.02) {
      // the light, as the 2D pass sees it on the page: view-space x and y, with
      // y up because that is the direction this quad's corners were placed in
      vec2 ls = normalize(vec2(-0.45, 0.6));
      int bands = uCel > 0.5 ? 8 : 4;
      for (int k = 0; k < 8; k++) {
        if (k >= bands) break;
        float t2 = float(k) / float(bands - 1);
        float rk = 1.0 - 0.75 * gn * t2;
        float offk = (1.0 - rk) * t2;
        if (length(vDisc - ls * offk) <= rk) {
          float q = 0.72 + 0.28 * gn * t2
              + ((uHiGain > 0.0 && k == bands - 1) ? 0.22 * uHiGain * gn : 0.0);
          if (uCel > 0.5) {
            float lo = 0.72, hi = 0.72 + (0.28 + 0.22 * uHiGain) * gn;
            float qt = clamp((q - lo) / max(1e-9, hi - lo), 0.0, 1.0);
            q = lo + (floor(qt * 7.0 + 0.5) / 7.0) * (hi - lo);
          }
          discQ = q;
        }
      }
    }
    // ...and its RIM, which the 2D pass strokes as ink. Nothing else can draw
    // it: the square's own edges are vetoed in the mesh, because they are not
    // where the circle is. THIN AND ONLY HALF DARK - the 2D stroke is one
    // outline width on a ball a dozen pixels across, and a heavy ring read as
    // a drawn-on target rather than as the edge of a small round thing.
    // ...A FIXED NUMBER OF PIXELS WIDE, not a fraction of the radius. An
    // outline is a pen, and a pen does not get fatter because the thing it
    // draws is nearer: the 2D pass strokes this ring at the outline width
    // whatever the zoom. As a fraction it looked right at the size an ion
    // is on a whole-structure view and turned into a thick dark band as
    // soon as anyone zoomed in on the metal - which is the whole reason to
    // zoom in on one.
    //
    // fwidth gives how much of the disc one pixel spans, so 1 - k*px is the
    // radius k pixels in from the edge. Clamped because a disc smaller than
    // the pen is all pen otherwise, and one filling the screen would get a
    // hairline that aliases away.
    float pen = clamp(uDiscInk * px, 0.0, 0.3);
    if (pen > 0.004 && r > 1.0 - pen) discRim = true;
  }
  if (uZOnly > 0.5) { fragColor = vec4(vZv, 0.0, 0.0, 1.0); return; }
  vec3 col = discRim ? (vCol * 0.55)
      : (discQ < 1.0 ? vCol * discQ : vCol + (vec3(1.0) - vCol) * min(1.0, discQ - 1.0));
  if (uUseAO > 0.5) {
    // THE SHADOW TERM ONLY. The tube applies two: it whitens by how EXPOSED a
    // pixel is and then darkens by how much lies in front of it, because that
    // pair is what its 2D pass computes and this had to match it. The cartoon's
    // 2D pass has no exposure term to reproduce, and carrying it here made the
    // whole drawing 11 levels LIGHTER with no shadow to show for it: every
    // inked pixel lighter, not one darker, and barely a difference between the
    // crowded places and the bare ones.
    vec2 ao = texture(uAOTex, clamp((gl_FragCoord.xy - uViewportOrg) * uAOTexel, 0.5 * uAOTexel, uAOUVMax)).rg;
    col *= (1.0 - uAOAmt) + uAOAmt * ao.r;
  }
  fragColor = vec4(grainAt(col), 1.0);
}`;

let gl, prog, buf, locPos, locZ, locCol;
let prog3, buf3, resident = null;   // { count, zMin, zMax, scale }
// THE LAST MESH, AND THE ONE BEFORE IT.
//
// A mesh is built for exactly what is on screen, so switching an object off
// and on again asks for two meshes in turn, over and over - and each rebuild
// runs the whole 2D pass and the outline pass again: 1.2 s on a ribosome with
// a peptide beside it, for a change of 68 residues out of 17,618. The
// arrays a build uploads are kept, so coming back to a mesh already built is
// two bufferData calls.
//
// ONE SPARE SLOT, because the thing people actually do is alternate. It is
// held only while the arrays are small enough to be worth holding - a
// ribosome's mesh is 45 MB of floats, and two of those is a real cost to a
// laptop, so past the cap the previous mesh is dropped and the rebuild is
// paid as before.
let lastFill = null;             // what the current build uploaded...
let lastEdges = null;            // ...and its outline, when there is one
// ...AND THE SIZE CAP IS WHAT DECIDES IT, NOT THE OBJECT COUNT.
//
// This used to read "buys nothing at all for a viewer with one object in it,
// which has no eye to switch", and was switched on only past two objects. The
// eye is not the only thing that comes back to a picture already built: side
// chains, the backbone, bases, contacts, arrows, detail - every one of those
// alternates, and every alternation is a signature this slot already holds.
// Measured on 1UBQ, one object, seven toggles:
//
//     as shipped   1 1 1 1 1 1 1     seven rebuilds
//     kept         1 0 0 0 1 0 0     two
//
// The memory argument was real and is handled by MESH_KEEP_MAX_BYTES on its
// own: `hold` below refuses anything over 16 MB, captureMesh returns null
// without lastFill, so a ribosome's 45-67 MB was never held whatever this flag
// said. The object count was a second gate on the same risk that also cost the
// commonest page there is - one structure in a notebook cell - a full rebuild
// on every toggle.
let keepArrays = false;
let meshCacheMaxEntries = 16;
let meshCacheUserCap = false;
let meshCacheMaxBytes = 512 * 1024 * 1024;
let meshCacheBytesTotal = 0;
let tubeCacheBytesTotal = 0;
let lastFillBytes = 0;
let lastEdgeBytes = 0;
let appOwner = null;
let appPalSig = '';
let appResized = false;
const objIds = new WeakMap();
let nextObjId = 1;

function objIdOf(o) {
    if (o == null) return '0';
    if (typeof o !== 'object') return (typeof o)[0] + ':' + encodeURIComponent(String(o));
    let id = objIds.get(o);
    if (!id) objIds.set(o, id = nextObjId++);
    return 'o:' + id;
}

// Tracks both the base palette and per-object/frame color-override objects so
// swapping back to a cached viewer skips redundant palette texture uploads.
function palSigOf(renderer, colors) {
    const mode = renderer._getEffectiveColorMode
        ? renderer._getEffectiveColorMode() : (renderer.colorMode || '');
    const names = renderer.drawnObjects
        ? renderer.drawnObjects() : [renderer.currentObjectName];
    const fi = renderer.currentFrame >= 0 ? renderer.currentFrame : 0;
    let ovTag = '';
    for (let i = 0; i < names.length; i++) {
        const ob = renderer.objectsData && renderer.objectsData[names[i]];
        const fr = ob && ob.frames && ob.frames[fi];
        ovTag += ':' + objIdOf(ob && ob.color) + ':' + objIdOf(fr && fr.color);
    }
    return colourKeyOf(colors) + '|' + mode + '|' + (renderer.ssPalette || '') + ovTag;
}

function setAppState(sig, renderer, resized) {
    appSig = sig;
    appOwner = sig ? (renderer || null) : null;
    appResized = !!(sig && resized);
    if (!sig) activeCacheEntry = null;
    if (sig && renderer) renderer._lastGpuSig = sig;
}

const liveGLHandles = new Set();
const bufVaoMap = new Map();
const uLocCache = new WeakMap();
const aLocCache = new WeakMap();
const p3ALocCache = new WeakMap();
const pInkALocCache = new WeakMap();
const pDrawULocCache = new WeakMap();
const FILL_BYTES = 96;
const FILL_WORDS = 24;
const FILL_I16S = 48;
const EDGE_BYTES = 56;
const EDGE_WORDS = 14;
const EDGE_I16S = 28;
const _IS_LE = (new Uint8Array(new Uint16Array([1]).buffer))[0] === 1;
const _octTmpBuf = new ArrayBuffer(4);
const _octTmpI16 = new Int16Array(_octTmpBuf);
const _octTmpI32 = new Int32Array(_octTmpBuf);
function _octPack(x, y, z) {
    const ax = x < 0 ? -x : x, ay = y < 0 ? -y : y, az = z < 0 ? -z : z;
    const s = ax + ay + az;
    if (!(s > 1e-12)) return 0;
    const inv = 1 / s;
    let ox = x * inv, oy = y * inv;
    if (z < 0) {
        const tx = ox;
        ox = (1 - (oy < 0 ? -oy : oy)) * (tx >= 0 ? 1 : -1);
        oy = (1 - (tx < 0 ? -tx : tx)) * (oy >= 0 ? 1 : -1);
    }
    const q0 = Math.round(ox * 32767);
    const q1 = Math.round(oy * 32767);
    if (_IS_LE) return (q0 & 0xFFFF) | (q1 << 16);
    _octTmpI16[0] = q0; _octTmpI16[1] = q1;
    return _octTmpI32[0];
}
function _octPackInto(i16, idx, x, y, z) {
    const ax = x < 0 ? -x : x, ay = y < 0 ? -y : y, az = z < 0 ? -z : z;
    const s = ax + ay + az;
    if (!(s > 1e-12)) { i16[idx] = 0; i16[idx + 1] = 0; return; }
    const inv = 1 / s;
    let ox = x * inv, oy = y * inv;
    if (z < 0) {
        const tx = ox;
        ox = (1 - (oy < 0 ? -oy : oy)) * (tx >= 0 ? 1 : -1);
        oy = (1 - (tx < 0 ? -tx : tx)) * (oy >= 0 ? 1 : -1);
    }
    i16[idx] = Math.round(ox * 32767);
    i16[idx + 1] = Math.round(oy * 32767);
}
function _octPackPosNeg(x, y, z, posOut, negOut, idx) {
    const ax = x < 0 ? -x : x, ay = y < 0 ? -y : y, az = z < 0 ? -z : z;
    const s = ax + ay + az;
    if (!(s > 1e-12)) { posOut[idx] = 0; negOut[idx] = 0; return; }
    const inv = 1 / s;
    const bx = x * inv, by = y * inv;
    let ox = bx, oy = by, nox = -bx, noy = -by;
    if (z < 0) {
        ox = (1 - (by < 0 ? -by : by)) * (bx >= 0 ? 1 : -1);
        oy = (1 - (bx < 0 ? -bx : bx)) * (by >= 0 ? 1 : -1);
    } else if (z > 0) {
        const nx = nox, ny = noy;
        nox = (1 - (ny < 0 ? -ny : ny)) * (nx >= 0 ? 1 : -1);
        noy = (1 - (nx < 0 ? -nx : nx)) * (ny >= 0 ? 1 : -1);
    }
    const q0 = Math.round(ox * 32767), q1 = Math.round(oy * 32767);
    const nq0 = Math.round(nox * 32767), nq1 = Math.round(noy * 32767);
    if (_IS_LE) {
        posOut[idx] = (q0 & 0xFFFF) | (q1 << 16);
        negOut[idx] = (nq0 & 0xFFFF) | (nq1 << 16);
    } else {
        _octTmpI16[0] = q0; _octTmpI16[1] = q1;
        posOut[idx] = _octTmpI32[0];
        _octTmpI16[0] = nq0; _octTmpI16[1] = nq1;
        negOut[idx] = _octTmpI32[0];
    }
}
function _octDecode(i16, idx, out) {
    const x = i16[idx] * (1 / 32767), y = i16[idx + 1] * (1 / 32767);
    const nz = 1 - (x < 0 ? -x : x) - (y < 0 ? -y : y);
    let nx = x, ny = y;
    if (nz < 0) {
        const t = -nz;
        nx += nx >= 0 ? -t : t;
        ny += ny >= 0 ? -t : t;
    }
    const l = Math.sqrt(nx * nx + ny * ny + nz * nz) || 1;
    out[0] = nx / l; out[1] = ny / l; out[2] = nz / l;
}
const P3_ATTR_NAMES = [
    'aC0', 'aC1', 'aC2', 'aC3',
    'aNOct', 'aTOct', 'aFOct', 'aDotsK',
    'aBaseIn', 'aBits', 'aIds',
];
const P3_ATTR_SIZES = new Int32Array([3, 3, 3, 3, 4, 4, 4, 4, 4, 4, 2]);
const P3_ATTR_OFFS = new Int32Array([0, 12, 24, 36, 48, 56, 64, 72, 80, 84, 88]);
function getP3AttrLocs(p) {
    let locs = p3ALocCache.get(p);
    if (!locs) {
        locs = new Int32Array(P3_ATTR_NAMES.length);
        for (let i = 0; i < P3_ATTR_NAMES.length; i++) locs[i] = aLoc(p, P3_ATTR_NAMES[i]);
        p3ALocCache.set(p, locs);
    }
    return locs;
}
function bindPackedFillVAO(p, baseOffBytes) {
    const locs = getP3AttrLocs(p);
    for (let i = 0; i < 4; i++) {
        const l = locs[i];
        if (l < 0) continue;
        gl.enableVertexAttribArray(l);
        gl.vertexAttribPointer(l, 3, gl.FLOAT, false, FILL_BYTES, baseOffBytes + P3_ATTR_OFFS[i]);
        gl.vertexAttribDivisor(l, 1);
    }
    for (let i = 4; i < 8; i++) {
        const l = locs[i];
        if (l < 0) continue;
        gl.enableVertexAttribArray(l);
        gl.vertexAttribPointer(l, 4, gl.SHORT, true, FILL_BYTES, baseOffBytes + P3_ATTR_OFFS[i]);
        gl.vertexAttribDivisor(l, 1);
    }
    for (let i = 8; i < 10; i++) {
        const l = locs[i];
        if (l < 0) continue;
        gl.enableVertexAttribArray(l);
        gl.vertexAttribPointer(l, 4, gl.UNSIGNED_BYTE, false, FILL_BYTES, baseOffBytes + P3_ATTR_OFFS[i]);
        gl.vertexAttribDivisor(l, 1);
    }
    const lId = locs[10];
    if (lId >= 0) {
        gl.enableVertexAttribArray(lId);
        gl.vertexAttribPointer(lId, 2, gl.FLOAT, false, FILL_BYTES, baseOffBytes + 88);
        gl.vertexAttribDivisor(lId, 1);
    }
}
const PINK_ATTR_NAMES = ['aP0', 'aP1', 'aN0In', 'aN1In', 'aEdgeIds', 'aEdgeColFlags', 'aEdgeW'];
function getPInkAttrLocs(p) {
    let locs = pInkALocCache.get(p);
    if (!locs) {
        locs = new Int32Array(PINK_ATTR_NAMES.length);
        for (let i = 0; i < PINK_ATTR_NAMES.length; i++) locs[i] = aLoc(p, PINK_ATTR_NAMES[i]);
        pInkALocCache.set(p, locs);
    }
    return locs;
}
function bindPackedInkVAO(p) {
    const locs = getPInkAttrLocs(p);
    if (locs[0] >= 0) { gl.enableVertexAttribArray(locs[0]); gl.vertexAttribPointer(locs[0], 3, gl.FLOAT, false, EDGE_BYTES, 0); gl.vertexAttribDivisor(locs[0], 1); }
    if (locs[1] >= 0) { gl.enableVertexAttribArray(locs[1]); gl.vertexAttribPointer(locs[1], 3, gl.FLOAT, false, EDGE_BYTES, 12); gl.vertexAttribDivisor(locs[1], 1); }
    if (locs[2] >= 0) { gl.enableVertexAttribArray(locs[2]); gl.vertexAttribPointer(locs[2], 4, gl.SHORT, true, EDGE_BYTES, 24); gl.vertexAttribDivisor(locs[2], 1); }
    if (locs[3] >= 0) { gl.enableVertexAttribArray(locs[3]); gl.vertexAttribPointer(locs[3], 4, gl.SHORT, true, EDGE_BYTES, 32); gl.vertexAttribDivisor(locs[3], 1); }
    if (locs[4] >= 0) { gl.enableVertexAttribArray(locs[4]); gl.vertexAttribPointer(locs[4], 2, gl.FLOAT, false, EDGE_BYTES, 40); gl.vertexAttribDivisor(locs[4], 1); }
    if (locs[5] >= 0) { gl.enableVertexAttribArray(locs[5]); gl.vertexAttribPointer(locs[5], 4, gl.UNSIGNED_BYTE, false, EDGE_BYTES, 48); gl.vertexAttribDivisor(locs[5], 1); }
    if (locs[6] >= 0) { gl.enableVertexAttribArray(locs[6]); gl.vertexAttribPointer(locs[6], 1, gl.FLOAT, false, EDGE_BYTES, 52); gl.vertexAttribDivisor(locs[6], 1); }
}
function _q15(v) {
    const q = Math.round((v || 0) * 32767) | 0;
    return q > 32767 ? 32767 : (q < -32767 ? -32767 : q);
}
function _u8(v) {
    const q = Math.round(v || 0);
    return q > 255 ? 255 : (q < 0 ? 0 : q);
}
function _unpackFillRows(packedWords) {
    if (!packedWords || !packedWords.length) return new Float32Array(0);
    const n = (packedWords.byteLength / FILL_BYTES) | 0;
    const out = new Float32Array(n * 48);
    const buf = packedWords.buffer, off = packedWords.byteOffset;
    const f32 = new Float32Array(buf, off, n * FILL_WORDS);
    const i16 = new Int16Array(buf, off, n * FILL_I16S);
    const u8 = new Uint8Array(buf, off, n * FILL_BYTES);
    const inv15 = 1 / 32767;
    const tmp = [0, 0, 0];
    for (let f = 0; f < n; f++) {
        const w = f * FILL_WORDS, h = f * FILL_I16S, b = f * FILL_BYTES, o = f * 48;
        for (let i = 0; i < 12; i++) out[o + i] = f32[w + i];
        _octDecode(i16, h + 24, tmp); out[o + 12] = tmp[0]; out[o + 13] = tmp[1]; out[o + 14] = tmp[2];
        _octDecode(i16, h + 26, tmp); out[o + 15] = tmp[0]; out[o + 16] = tmp[1]; out[o + 17] = tmp[2];
        _octDecode(i16, h + 28, tmp); out[o + 18] = tmp[0]; out[o + 19] = tmp[1]; out[o + 20] = tmp[2];
        _octDecode(i16, h + 30, tmp); out[o + 21] = tmp[0]; out[o + 22] = tmp[1]; out[o + 23] = tmp[2];
        _octDecode(i16, h + 32, tmp); out[o + 24] = tmp[0]; out[o + 25] = tmp[1]; out[o + 26] = tmp[2];
        _octDecode(i16, h + 34, tmp); out[o + 27] = tmp[0]; out[o + 28] = tmp[1]; out[o + 29] = tmp[2];
        out[o + 30] = i16[h + 36] * inv15; out[o + 31] = i16[h + 37] * inv15; out[o + 32] = i16[h + 38] * inv15;
        out[o + 33] = u8[b + 80]; out[o + 34] = u8[b + 81]; out[o + 35] = u8[b + 82];
        const fl = u8[b + 84];
        out[o + 36] = i16[h + 39] * inv15;
        out[o + 37] = (fl & 1) ? 1 : 0;
        out[o + 38] = u8[b + 86] * 0.01;
        out[o + 39] = (fl & 2) ? 1 : 0;
        out[o + 40] = (fl & 4) ? 1 : 0;
        out[o + 41] = (fl & 8) ? 1 : 0;
        out[o + 42] = (fl & 16) ? 1 : 0;
        out[o + 43] = f32[w + 22];
        out[o + 44] = f32[w + 23];
        out[o + 45] = u8[b + 83];
        out[o + 46] = u8[b + 85];
        out[o + 47] = (fl & 32) ? 1 : 0;
    }
    return out;
}
function _unpackEdgeRows(packedWords) {
    if (!packedWords || !packedWords.length) return new Float32Array(0);
    const n = (packedWords.byteLength / EDGE_BYTES) | 0;
    const out = new Float32Array(n * 20);
    const buf = packedWords.buffer, off = packedWords.byteOffset;
    const f32 = new Float32Array(buf, off, n * EDGE_WORDS);
    const i16 = new Int16Array(buf, off, n * EDGE_I16S);
    const u8 = new Uint8Array(buf, off, n * EDGE_BYTES);
    const inv15 = 1 / 32767;
    for (let e = 0; e < n; e++) {
        const w = e * EDGE_WORDS, h = e * EDGE_I16S, b = e * EDGE_BYTES, o = e * 20;
        for (let i = 0; i < 6; i++) out[o + i] = f32[w + i];
        out[o + 6] = i16[h + 12] * inv15; out[o + 7] = i16[h + 13] * inv15; out[o + 8] = i16[h + 14] * inv15;
        out[o + 9] = i16[h + 16] * inv15; out[o + 10] = i16[h + 17] * inv15; out[o + 11] = i16[h + 18] * inv15;
        const ef = u8[b + 51];
        out[o + 12] = (ef & 7) - 1;
        out[o + 13] = (ef >> 3) & 3;
        out[o + 14] = f32[w + 11];
        out[o + 15] = u8[b + 48];
        out[o + 16] = u8[b + 49];
        out[o + 17] = u8[b + 50];
        out[o + 18] = f32[w + 13];
        out[o + 19] = f32[w + 10];
    }
    return out;
}
function getPDrawULocs(p) {
    let ul = pDrawULocCache.get(p);
    if (!ul) {
        ul = {
            uStations: uLoc(p, 'uStations'),
            uStationW: uLoc(p, 'uStationW'),
            uPieces: uLoc(p, 'uPieces'),
            uPieceW: uLoc(p, 'uPieceW'),
            uRot: uLoc(p, 'uRot'),
            uSize: uLoc(p, 'uSize'),
            uViewportOrg: uLoc(p, 'uViewportOrg'),
            uZRange: uLoc(p, 'uZRange'),
            uShift: uLoc(p, 'uShift'),
            uShadeRange: uLoc(p, 'uShadeRange'),
            uScale: uLoc(p, 'uScale'),
            uPersp: uLoc(p, 'uPersp'),
            uFL: uLoc(p, 'uFL'),
            uShowRibbon: uLoc(p, 'uShowRibbon'),
            uShowSticks: uLoc(p, 'uShowSticks'),
            uDiscInk: uLoc(p, 'uDiscInk'),
            uVis: uLoc(p, 'uVis'),
            uVisW: uLoc(p, 'uVisW'),
            uVisN: uLoc(p, 'uVisN'),
            uPal: uLoc(p, 'uPal'),
            uPalW: uLoc(p, 'uPalW'),
            uFlatCull: uLoc(p, 'uFlatCull'),
            uPaper: uLoc(p, 'uPaper'),
            uShadeAmt: uLoc(p, 'uShadeAmt'),
            uInnerShade: uLoc(p, 'uInnerShade'),
            uTintK0: uLoc(p, 'uTintK0'),
            uTintK1: uLoc(p, 'uTintK1'),
            uHiGain: uLoc(p, 'uHiGain'),
            uKnee: uLoc(p, 'uKnee'),
            uStickKnee: uLoc(p, 'uStickKnee'),
            uDepthFloor: uLoc(p, 'uDepthFloor'),
            uCel: uLoc(p, 'uCel'),
            uExact: uLoc(p, 'uExact'),
            uZOnly: uLoc(p, 'uZOnly'),
            uAOTex: uLoc(p, 'uAOTex'),
            uSizeF: uLoc(p, 'uSizeF'),
            uAOTexel: uLoc(p, 'uAOTexel'),
            uAOUVMax: uLoc(p, 'uAOUVMax'),
            uUseAO: uLoc(p, 'uUseAO'),
            uAOAmt: uLoc(p, 'uAOAmt'),
        };
        pDrawULocCache.set(p, ul);
    }
    return ul;
}
function getPInkULocs(p) {
    let ul = pDrawULocCache.get(p);
    if (!ul) {
        ul = {
            uRot: uLoc(p, 'uRot'),
            uSize: uLoc(p, 'uSize'),
            uViewportOrg: uLoc(p, 'uViewportOrg'),
            uZRange: uLoc(p, 'uZRange'),
            uShift: uLoc(p, 'uShift'),
            uShadeRange: uLoc(p, 'uShadeRange'),
            uScale: uLoc(p, 'uScale'),
            uVis: uLoc(p, 'uVis'),
            uVisW: uLoc(p, 'uVisW'),
            uVisN: uLoc(p, 'uVisN'),
            uPersp: uLoc(p, 'uPersp'),
            uFL: uLoc(p, 'uFL'),
            uShowRibbon: uLoc(p, 'uShowRibbon'),
            uShowSticks: uLoc(p, 'uShowSticks'),
            uWidth: uLoc(p, 'uWidth'),
            uBias: uLoc(p, 'uBias'),
            uInkTint: uLoc(p, 'uInkTint'),
            uHandoff: uLoc(p, 'uHandoff'),
            uBiasMax: uLoc(p, 'uBiasMax'),
            uInkBase: uLoc(p, 'uInkBase'),
            uInkFloor: uLoc(p, 'uInkFloor'),
            uPaperInk: uLoc(p, 'uPaperInk'),
            uPal: uLoc(p, 'uPal'),
            uPalW: uLoc(p, 'uPalW'),
        };
        pDrawULocCache.set(p, ul);
    }
    return ul;
}
function getPTubeULocs(p) {
    let ul = pDrawULocCache.get(p);
    if (!ul) {
        ul = {
            uViewportOrg: uLoc(p, 'uViewportOrg'),
            uVis: uLoc(p, 'uVis'),
            uVisW: uLoc(p, 'uVisW'),
            uVisN: uLoc(p, 'uVisN'),
            uRot: uLoc(p, 'uRot'),
            uSize: uLoc(p, 'uSize'),
            uShift: uLoc(p, 'uShift'),
            uZRange: uLoc(p, 'uZRange'),
            uScale: uLoc(p, 'uScale'),
            uPersp: uLoc(p, 'uPersp'),
            uFL: uLoc(p, 'uFL'),
            uRatio: uLoc(p, 'uRatio'),
            uDepthCue: uLoc(p, 'uDepthCue'),
            uSizeF: uLoc(p, 'uSizeF'),
            uZOnly: uLoc(p, 'uZOnly'),
            uUseAO: uLoc(p, 'uUseAO'),
            uGrowPx: uLoc(p, 'uGrowPx'),
            uPushZ: uLoc(p, 'uPushZ'),
            uSkirtZ: uLoc(p, 'uSkirtZ'),
            uEndCaps: uLoc(p, 'uEndCaps'),
            uCapZ: uLoc(p, 'uCapZ'),
            uDarken: uLoc(p, 'uDarken'),
            uLit: uLoc(p, 'uLit'),
            uAOTex: uLoc(p, 'uAOTex'),
            uAOTexel: uLoc(p, 'uAOTexel'),
            uAOUVMax: uLoc(p, 'uAOUVMax'),
        };
        pDrawULocCache.set(p, ul);
    }
    return ul;
}
const rotMat3 = new Float32Array(9);
function setRotMat3(R) {
    rotMat3[0] = R[0][0]; rotMat3[1] = R[1][0]; rotMat3[2] = R[2][0];
    rotMat3[3] = R[0][1]; rotMat3[4] = R[1][1]; rotMat3[5] = R[2][1];
    rotMat3[6] = R[0][2]; rotMat3[7] = R[1][2]; rotMat3[8] = R[2][2];
    return rotMat3;
}
function uLoc(p, name) {
    let m = uLocCache.get(p);
    if (!m) uLocCache.set(p, m = Object.create(null));
    const v = m[name];
    return v !== undefined ? v : (m[name] = gl.getUniformLocation(p, name));
}
const commonULocCache = new WeakMap();
function getCommonULocs(p) {
    let cl = commonULocCache.get(p);
    if (!cl) {
        cl = {
            uClipNear: uLoc(p, 'uClipNear'),
            uClipFar: uLoc(p, 'uClipFar'),
            uClipFade: uLoc(p, 'uClipFade'),
            uClipPlaneCount: uLoc(p, 'uClipPlaneCount'),
            uClipPlanes: uLoc(p, 'uClipPlanes[0]'),
            uClipView: uLoc(p, 'uClipView'),
            uStateOn: uLoc(p, 'uStateOn'),
            uHoverTint: uLoc(p, 'uHoverTint'),
            uSelectTint: uLoc(p, 'uSelectTint'),
            uDimTint: uLoc(p, 'uDimTint'),
            uPaperTex: uLoc(p, 'uPaperTex'),
            uPaperSize: uLoc(p, 'uPaperSize'),
            uGrainK: uLoc(p, 'uGrainK'),
            uPencil: uLoc(p, 'uPencil'),
        };
        commonULocCache.set(p, cl);
    }
    return cl;
}
function uCacheOf(p) {
    let c = p._uc;
    if (!c) { c = new Float64Array(72); c.fill(NaN); p._uc = c; }
    return c;
}
function setU1f(p, slot, loc, v) {
    if (loc === null) return;
    const c = p._uc || uCacheOf(p);
    if (c[slot] !== v) { c[slot] = v; gl.uniform1f(loc, v); }
}
function setU1i(p, slot, loc, v) {
    if (loc === null) return;
    const c = p._uc || uCacheOf(p);
    if (c[slot] !== v) { c[slot] = v; gl.uniform1i(loc, v); }
}
function setU2f(p, slot, loc, a, b) {
    if (loc === null) return;
    const c = p._uc || uCacheOf(p);
    if (c[slot] !== a || c[slot + 1] !== b) { c[slot] = a; c[slot + 1] = b; gl.uniform2f(loc, a, b); }
}
function setU3f(p, slot, loc, a, b, d) {
    if (loc === null) return;
    const c = p._uc || uCacheOf(p);
    if (c[slot] !== a || c[slot + 1] !== b || c[slot + 2] !== d) {
        c[slot] = a; c[slot + 1] = b; c[slot + 2] = d;
        gl.uniform3f(loc, a, b, d);
    }
}
function setU4f(p, slot, loc, a, b, d, e) {
    if (loc === null) return;
    const c = p._uc || uCacheOf(p);
    if (c[slot] !== a || c[slot + 1] !== b || c[slot + 2] !== d || c[slot + 3] !== e) {
        c[slot] = a; c[slot + 1] = b; c[slot + 2] = d; c[slot + 3] = e;
        gl.uniform4f(loc, a, b, d, e);
    }
}
function aLoc(p, name) {
    let m = aLocCache.get(p);
    if (!m) aLocCache.set(p, m = Object.create(null));
    const v = m[name];
    return v !== undefined ? v : (m[name] = gl.getAttribLocation(p, name));
}
function getOrCreateVAO(key, vbo, setupFn) {
    let rec = bufVaoMap.get(vbo);
    if (!rec) bufVaoMap.set(vbo, rec = new Map());
    let vao = rec.get(key);
    if (!vao) {
        vao = gl.createVertexArray();
        gl.bindVertexArray(vao);
        gl.bindBuffer(gl.ARRAY_BUFFER, vbo);
        setupFn();
        gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, quadIdx);
        rec.set(key, vao);
    } else {
        gl.bindVertexArray(vao);
    }
    return vao;
}
function trackGL(h) { if (h) liveGLHandles.add(h); return h; }
function dropGLBuf(b) {
    if (!b || !liveGLHandles.delete(b)) return;
    const rec = bufVaoMap.get(b);
    if (rec) {
        if (gl) {
            for (const vao of rec.values()) gl.deleteVertexArray(vao);
        }
        bufVaoMap.delete(b);
    }
    if (gl) gl.deleteBuffer(b);
}
function dropGLTex(t) {
    if (!t || !liveGLHandles.delete(t)) return;
    if (gl) gl.deleteTexture(t);
}
function isLiveGL(h) { return !!(gl && h && liveGLHandles.has(h)); }

const cachedMeshRefs = {
    glFillBuf: new Map(),
    glEdgeBuf: new Map(),
    glPalTex: new Map(),
    glVisTex: new Map(),
};
const cachedTubeRefs = {
    glTubeBuf: new Map(),
    glVisTex: new Map(),
};
function incRef(map, handle) {
    if (handle) map.set(handle, (map.get(handle) || 0) + 1);
}
function decRef(map, handle) {
    if (!handle) return;
    const n = map.get(handle) || 0;
    if (n <= 1) map.delete(handle);
    else map.set(handle, n - 1);
}
function adjustMeshEntryRefs(entry, delta) {
    if (!entry) return;
    const fn = delta > 0 ? incRef : decRef;
    fn(cachedMeshRefs.glFillBuf, entry.glFillBuf);
    fn(cachedMeshRefs.glEdgeBuf, entry.glEdgeBuf);
    fn(cachedMeshRefs.glPalTex, entry.glPalTex);
    fn(cachedMeshRefs.glVisTex, entry.glVisTex);
}
function adjustTubeEntryRefs(entry, delta) {
    if (!entry) return;
    const fn = delta > 0 ? incRef : decRef;
    fn(cachedTubeRefs.glTubeBuf, entry.glTubeBuf);
    fn(cachedTubeRefs.glVisTex, entry.glVisTex);
}

function isCachedHandle(field, handle) {
    if (!handle) return false;
    const m = cachedMeshRefs[field];
    if (m && m.has(handle)) return true;
    return field === 'glVisTex' && cachedTubeRefs.glVisTex.has(handle);
}

function isCachedTubeHandle(field, handle) {
    if (!handle) return false;
    const m = cachedTubeRefs[field];
    return !!(m && m.has(handle));
}

function freeTubeGL(t) {
    if (!t) return;
    if (gl) {
        if (t.glTubeBuf && t.glTubeBuf !== bufTube && !isCachedTubeHandle('glTubeBuf', t.glTubeBuf)) {
            dropGLBuf(t.glTubeBuf);
        }
        if (t.glVisTex && t.glVisTex !== visTex && !isCachedHandle('glVisTex', t.glVisTex)) {
            dropGLTex(t.glVisTex);
        }
    }
    t.glTubeBuf = null;
    t.glVisTex = null;
    t.glVisW = 0;
    t.glVisH = 0;
    t.glVisData = null;
    t.glVisStamp = '';
    t.glVisStateStamp = '';
}

function meshCacheSet(k, e) {
    if (meshCache.has(k)) {
        const old = meshCache.get(k);
        adjustMeshEntryRefs(old, -1);
        if (old) old._inMeshCache = false;
        meshCacheBytesTotal -= (old && old.bytes) || 0;
        meshCache.delete(k);
    }
    meshCache.set(k, e);
    adjustMeshEntryRefs(e, 1);
    if (e) e._inMeshCache = true;
    meshCacheBytesTotal += (e && e.bytes) || 0;
}

function meshCacheDelete(k) {
    const e = meshCache.get(k);
    if (!e && !meshCache.has(k)) return undefined;
    adjustMeshEntryRefs(e, -1);
    if (e) e._inMeshCache = false;
    meshCache.delete(k);
    meshCacheBytesTotal -= (e && e.bytes) || 0;
    if (meshCacheBytesTotal < 0) meshCacheBytesTotal = 0;
    return e;
}

function meshCacheClear() {
    for (const e of meshCache.values()) if (e) e._inMeshCache = false;
    cachedMeshRefs.glFillBuf.clear();
    cachedMeshRefs.glEdgeBuf.clear();
    cachedMeshRefs.glPalTex.clear();
    cachedMeshRefs.glVisTex.clear();
    meshCache.clear();
    meshCacheBytesTotal = 0;
}

function tubeCacheSet(k, e) {
    if (tubeCache.has(k)) {
        const old = tubeCache.get(k);
        adjustTubeEntryRefs(old, -1);
        if (old) old._inTubeCache = false;
        tubeCacheBytesTotal -= (old && old.bytes) || 0;
        tubeCache.delete(k);
    }
    tubeCache.set(k, e);
    adjustTubeEntryRefs(e, 1);
    if (e) e._inTubeCache = true;
    tubeCacheBytesTotal += (e && e.bytes) || 0;
}

function tubeCacheDelete(k) {
    const e = tubeCache.get(k);
    if (!e && !tubeCache.has(k)) return undefined;
    adjustTubeEntryRefs(e, -1);
    if (e) e._inTubeCache = false;
    tubeCache.delete(k);
    tubeCacheBytesTotal -= (e && e.bytes) || 0;
    if (tubeCacheBytesTotal < 0) tubeCacheBytesTotal = 0;
    return e;
}

function tubeCacheClear() {
    for (const e of tubeCache.values()) if (e) e._inTubeCache = false;
    cachedTubeRefs.glTubeBuf.clear();
    cachedTubeRefs.glVisTex.clear();
    tubeCache.clear();
    tubeCacheBytesTotal = 0;
}

function clearTubeCache() {
    const entries = Array.from(tubeCache.values());
    const sp = spareTube;
    spareTube = null;
    activeTubeEntry = null;
    tubeCacheClear();
    for (const entry of entries) freeTubeGL(entry);
    if (sp) freeTubeGL(sp);
    tubeLive = null;
    tubeSig = null;
    tubeOwner = null;
    tubeCount = 0;
    if (typeof window !== 'undefined' && window.__spareTube) window.__spareTube = null;
}

let voTickActive = false;
let liveOwnersCached = -1;
let liveOwnersVoSize = -1;

function countLiveOwnersFast() {
    if (typeof window === 'undefined' || !window.py2dmol_viewers) return 0;
    if (voTickActive && liveOwnersCached >= 0 && liveOwnersVoSize === voViewers.size) {
        return liveOwnersCached;
    }
    const vs = window.py2dmol_viewers;
    let n = 0;
    for (const id in vs) {
        const v = vs[id];
        const r = v && v.renderer;
        if (r && (!r.canvas || r.canvas.isConnected !== false)) n++;
    }
    if (voTickActive) {
        liveOwnersCached = n;
        liveOwnersVoSize = voViewers.size;
    }
    return n;
}

function effectiveMeshCacheMaxEntries() {
    if (meshCacheUserCap) return meshCacheMaxEntries;
    const nLive = countLiveOwnersFast();
    return nLive > 0 ? Math.max(meshCacheMaxEntries, nLive * 2) : meshCacheMaxEntries;
}

function freeMeshGL(m) {
    if (!m) return;
    if (gl) {
        if (m.glFillBuf && m.glFillBuf !== buf3 && !isCachedHandle('glFillBuf', m.glFillBuf)) dropGLBuf(m.glFillBuf);
        if (m.glEdgeBuf && m.glEdgeBuf !== bufInk && !isCachedHandle('glEdgeBuf', m.glEdgeBuf)) dropGLBuf(m.glEdgeBuf);
        if (m.glPalTex && m.glPalTex !== palTex && !isCachedHandle('glPalTex', m.glPalTex)) dropGLTex(m.glPalTex);
        if (m.glVisTex && m.glVisTex !== visTex && !isCachedHandle('glVisTex', m.glVisTex)) dropGLTex(m.glVisTex);
    }
    m.glFillBuf = null;
    m.glEdgeBuf = null;
    m.glPalTex = null;
    m.glPalW = 0;
    m.glPalH = 0;
    m.glPalSig = '';
    m.glVisTex = null;
    m.glVisW = 0;
    m.glVisH = 0;
    m.glVisData = null;
    m.glVisStamp = '';
}

function releaseUnsharedLiveGL(keepFill, keepEdge, keepPal, keepVis) {
    if (!gl) return;
    if (buf3 && buf3 !== keepFill && !isCachedHandle('glFillBuf', buf3)) dropGLBuf(buf3);
    if (bufInk && bufInk !== keepEdge && !isCachedHandle('glEdgeBuf', bufInk)) dropGLBuf(bufInk);
    if (palTex && palTex !== keepPal && !isCachedHandle('glPalTex', palTex)) dropGLTex(palTex);
    if (visTex && visTex !== keepVis && !isCachedHandle('glVisTex', visTex)) dropGLTex(visTex);
}

function clearCacheEntries() {
    const entries = Array.from(meshCache.values());
    const sp = spareMesh;
    spareMesh = null;
    activeCacheEntry = null;
    meshCacheClear();
    for (const entry of entries) freeMeshGL(entry);
    if (sp) freeMeshGL(sp);
    if (typeof window !== 'undefined' && window.__spareMesh) window.__spareMesh = null;
}

function clearMeshCache() {
    clearCacheEntries();
    lastFillBytes = 0;
    lastEdgeBytes = 0;
    appOwner = null;
}

function meshCacheStats() {
    let bytes = 0;
    let cpuBytes = 0;
    for (const entry of meshCache.values()) {
        if (!entry) continue;
        bytes += entry.bytes || 0;
        if (entry.fill) cpuBytes += entry.fill.byteLength;
        if (entry.edges) cpuBytes += entry.edges.byteLength;
    }
    let tubeBytes = 0;
    for (const entry of tubeCache.values()) {
        if (!entry) continue;
        tubeBytes += entry.bytes || 0;
        if (entry.data) cpuBytes += entry.data.byteLength;
    }
    return {
        entries: meshCache.size,
        tubeEntries: tubeCache.size,
        bytes,
        tubeBytes,
        cpuBytes,
        maxEntries: effectiveMeshCacheMaxEntries(),
        maxBytes: meshCacheMaxBytes,
    };
}

function setMeshCacheConfig(opts) {
    const parseCap = (v, floorInt) => {
        if (v === Infinity) return Infinity;
        if (typeof v === 'number' && Number.isFinite(v) && v >= 0) return floorInt ? Math.floor(v) : v;
        return undefined;
    };
    if (opts === null || opts === 'auto') {
        meshCacheMaxEntries = 16;
        meshCacheUserCap = false;
    } else if (typeof opts === 'number') {
        const cap = parseCap(opts, true);
        if (cap !== undefined) { meshCacheMaxEntries = cap; meshCacheUserCap = true; }
    } else if (opts && typeof opts === 'object') {
        if (opts.maxEntries === null || opts.maxEntries === 'auto') {
            meshCacheMaxEntries = 16;
            meshCacheUserCap = false;
        } else {
            const cap = parseCap(opts.maxEntries, true);
            if (cap !== undefined) { meshCacheMaxEntries = cap; meshCacheUserCap = true; }
        }
        const maxB = parseCap(opts.maxBytes, false);
        if (maxB !== undefined) meshCacheMaxBytes = maxB;
    }
    evictMeshCache(appSig);
    evictTubeCache(tubeSig);
    return meshCacheStats();
}

function setKeepMeshArrays(on) {
    keepArrays = !!on;
    if (!on) { lastFill = null; lastEdges = null; clearMeshCache(); }
}
/**
 * ...AND THE SMALLER CAP, for anything held ACROSS builds rather than between
 * two pictures. The spare slot is one mesh, exchanged, and it goes the moment
 * a structure is edited; the ribbon half of a mesh is held while the page
 * lives and is re-examined on every rebuild. 16 MB is a 748-residue protein
 * five times over and a capsid not at all, which is the intent: 1OHF is
 * 1,199,700 faces whose fills alone are 230 MB of floats, its build already
 * peaks at 4,160 MB against a ~4.3 GB limit - 140 MB of headroom - and nobody
 * clicks side chains onto a capsid, they wait twenty seconds for it to draw.
 * The structure that can least afford a held array is the one that benefits
 * from it least. Past the cap the ribbon is rebuilt exactly as it was before
 * the split, which at that size is a rounding error against the capture.
 */
const MESH_KEEP_MAX_BYTES = 16 * 1024 * 1024;
let spareMesh = null;            // { sig, fill, edges, edgeCount, resident, pal }
let activeCacheEntry = null;
const meshCache = new Map();     // sig -> mesh, caches recent meshes across focus/selection changes
let progInk, bufInk, edgeCount = 0;
// whether the resident edge buffer holds any contacts - see below
let residentHasContacts = false;
let residentPluginKey = '';
let progTube, bufTube, tubeCount = 0;
let tubeRange = [-1, 1];        // the depth range the capsules are mapped through
let tubeSig = null;             // what the instance buffer was built from
// ...AND THE CENTRE THEY WERE BUILT ABOUT. The instance data is model space
// with this subtracted, and it is deliberately view-independent - so when the
// view centre MOVES, as Orient moves it onto a selection, the difference has
// to reach the shader as a uniform. Without it the tube went on being drawn
// about the coordinate mean: measured on 1UBQ, orienting on residue 9 moved
// the 2D drawing's ink centroid to (217, 434) and left the GPU's at (299,
// 278), which is the whole structure still sitting in the middle.
let tubeCentre = [0, 0, 0];
// THE INSTANCE DATA ITSELF, kept the way the cartoon keeps its mesh: what a
// build produced, so it can be put back without being produced again. See
// captureTube/activateTube.
/* A FRAME MADE OF TWO PAINTERS.
 *
 * Objects carry their own style, so a merge can hold a ribosome drawn as a
 * tube beside a peptide drawn as a ribbon. They are different geometry models
 * and stay different (see docs/GPU_LIFECYCLE.md) - but they draw into the SAME
 * framebuffer with the SAME depth buffer, so interleaving them correctly costs
 * nothing: whoever is nearer wins, per pixel, with no sorting anywhere.
 *
 * Two things have to be arranged for that to be true:
 *
 *   composeKeepFrame - only the FIRST painter of a frame clears; the second
 *     adds to what is there. (The last one blits, and the entries decide.)
 *   composeZ - both painters map view z into the depth buffer as
 *     1 - 2 * (z - zMin) / (zMax - zMin), each from ITS OWN model's range. Two
 *     different ranges are two different depth scales, and the picture would
 *     be sorted by which model a pixel came from. In a composed frame both are
 *     given the union.
 */
let composeKeepFrame = false;   // do not clear: something is already drawn
let composeZ = null;            // the shared depth range, in view space
let tubeLive = null;            // the value currently in bufTube
let spareTube = null;           // ...and the one an eye can come back to
let activeTubeEntry = null;
const tubeCache = new Map();    // cacheKey -> tube entry for multi-owner reuse
let tubeOwner = null;           // renderer currently owning bufTube
let tubeTouch = null;           // per-position count of drawn segments, reused
let tubeClaim = null;           // ...and which segment owns each joint's cap
let tubeData = null;            // the instance staging array, reused
// ---- GPU TIMING, off unless asked for ----------------------------------
// A WebGL draw call returns as soon as it is QUEUED, so wrapping render() in
// performance.now() times the submit and not the work: 17,000 instances came
// back as 0.28 ms that way. EXT_disjoint_timer_query_webgl2 is the only thing
// that reports what the card actually spent, and it is asynchronous - a
// query's result lands some frames after the pass, so the readback is polled
// and the number reported belongs to an earlier frame. That is fine for a
// steady-state drag, which is what this measures.
//
// One query may be active at a time, so the passes are timed in sequence and
// never nested. window.__gpuTimers turns it on; window.__gpuTimes holds the
// last complete set, in milliseconds.
let timerExt = null, timerOn = false;
const timerPending = [];        // { pass, q }
function tmStart(pass) {
    if (!timerOn) return null;
    if (!timerExt) {
        timerExt = gl.getExtension('EXT_disjoint_timer_query_webgl2');
        if (!timerExt) { timerOn = false; return null; }
    }
    const q = gl.createQuery();
    gl.beginQuery(timerExt.TIME_ELAPSED_EXT, q);
    return { pass, q };
}
function tmEnd(h) {
    if (!h) return;
    gl.endQuery(timerExt.TIME_ELAPSED_EXT);
    timerPending.push(h);
}
function tmCollect() {
    if (!timerOn || !timerExt) return;
    const out = window.__gpuTimes || (window.__gpuTimes = {});
    for (let i = timerPending.length - 1; i >= 0; i--) {
        const h = timerPending[i];
        if (!gl.getQueryParameter(h.q, gl.QUERY_RESULT_AVAILABLE)) continue;
        const ns = gl.getQueryParameter(h.q, gl.QUERY_RESULT);
        gl.deleteQuery(h.q);
        timerPending.splice(i, 1);
        const ms = ns / 1e6;
        const acc = out[h.pass] || (out[h.pass] = { n: 0, sum: 0, last: 0 });
        acc.n++; acc.sum += ms; acc.last = ms;
        acc.mean = +(acc.sum / acc.n).toFixed(3);
    }
}
let progStations = null;        // VS3D fed by stations; see VS3D_STATIONS
let residentStations = null;    // { buf, stationTex, pieceTex, count, ... }
let residentEdges = null;       // { ed, edSrc } - the outline and its provenance
let edgeRichPreset = false;     // ...and whether it was built in the rich preset
let lastEdgeRefresh = null;     // what refreshEdgesFromStations last did
// The station table's buffers, grown once and written into every frame.
const stationScratch = {
    stations: new Float32Array(0), faceStation: new Float32Array(0),
    faceSurf: new Float32Array(0), facePiece: new Float32Array(0),
    pieces: new Float32Array(0),
};
// 🔴 A UNIQUE NAME, BECAUSE THE BUNDLE IS CONCATENATED. `lastFill` is
// already a top-level name in another file, and two of them are a parse
// error in the built artefact and nothing at all in dev.html.
let stationFillRows = null;     // the instance rows, while stationDraw is on
let stationFillFaces = null;    // ...and the faces they were built from
// HOW MANY FACES THIS FRAME'S STATION TABLE WILL COVER, known before the mesh
// is built because the table is made from the prims and the mesh is not. When
// it equals the ribbon part's face count the station path will draw every one
// of those faces from the station buffer, so their 48-float instance rows are
// built, uploaded and never issued - and can be left out entirely. -1 means
// "no table this frame", which is every frame the station path is off.
let stationCoverCount = -1;
// ...and the table itself, for the build to read its frames out of. Valid only
// within the frame it was made in - stationMeshOf hands back subarrays of a
// scratch it reuses - which is exactly as long as makeResident needs it.
let stationCoverMesh = null;
// -1 is "draw them all", which is every path but a probe's bisect.
let instanceLimit = -1;
const EMPTY_FILL = new Uint32Array(0);
// 🔴 MODULE SCOPE, because two functions need it. It was a const inside
// buildMeshPart's edge block and installParts reads it as well now - a
// ReferenceError thrown mid-rebuild, which surfaced as the station table
// failing to install with no reason given, four calls away.
const ED_FLOATS = 14;           // 14 x 32-bit words (56 bytes packed edge row)
// AN EDGE'S PROVENANCE, seven integers a row: the two endpoint corners, the
// two faces whose normals it holds, how many faces are incident, the crease
// cosine it is judged by in millionths, and whether the letter decides it.
const ED_SRC = 7;

// THE FOUR CORNER CURVES AS SIGNS, WORKED OUT ONCE. A corner is a sign on the
// width axis, a sign on the thickness axis, and whether it sits at the near
// station or the far one - and all three are decided by the SURFACE and the
// corner index alone, which is twenty combinations. The per-frame edge refresh
// was deriving them with a chain of branches twice per edge row, 31,376 times
// a frame on 1TIM. Indexed `surf * 4 + idx`; surfaces 4 and up are the caps,
// which sit at the near station whichever corner they are.
const CORNER_SURFS = 16;                   // wider than any surface index in use
const CORNER_SW = new Int8Array(CORNER_SURFS * 4);
const CORNER_SG = new Int8Array(CORNER_SURFS * 4);
const CORNER_DK = new Uint8Array(CORNER_SURFS * 4);  // 1 where the corner is the far station
for (let surf = 0; surf < CORNER_SURFS; surf += 1) {
    for (let idx = 0; idx < 4; idx += 1) {
        let sw = 0; let sg = 0; let dk = 0;
        if (surf === 4) {
            sw = (idx <= 1) ? 1 : -1;
            sg = (idx === 0 || idx === 3) ? 1 : -1;
            dk = 0;
        } else if (surf === 5) {
            sw = (idx === 0 || idx === 3) ? 1 : -1;
            sg = (idx <= 1) ? 1 : -1;
            dk = 0;
        } else if (surf === 6) {
            sw = 0; sg = 0; dk = 0;
        } else if (surf === 7) { // stick +u: [0, 1, 5, 4]
            sw = (idx === 0 || idx === 3) ? 1 : -1;
            sg = 1;
            dk = (idx <= 1) ? 0 : 1;
        } else if (surf === 8) { // stick -v: [1, 2, 6, 5]
            sw = -1;
            sg = (idx === 0 || idx === 3) ? 1 : -1;
            dk = (idx <= 1) ? 0 : 1;
        } else if (surf === 9) { // stick -u: [2, 3, 7, 6]
            sw = (idx === 1 || idx === 2) ? 1 : -1;
            sg = -1;
            dk = (idx <= 1) ? 0 : 1;
        } else if (surf === 10) { // stick +v: [3, 0, 4, 7]
            sw = 1;
            sg = (idx === 1 || idx === 2) ? 1 : -1;
            dk = (idx <= 1) ? 0 : 1;
        } else if (surf === 0) {
            const isA = (idx === 0 || idx === 3);
            sw = isA ? 1 : -1; sg = 1;
            dk = (idx <= 1) ? 0 : 1;
        } else if (surf === 1) {
            const isA = (idx === 0 || idx === 3);
            sw = isA ? 1 : -1; sg = -1;
            dk = (idx <= 1) ? 0 : 1;
        } else if (surf === 2) {
            const isA = (idx === 0 || idx === 3);
            sw = 1; sg = isA ? 1 : -1;
            dk = (idx <= 1) ? 0 : 1;
        } else if (surf === 3) {
            const isA = (idx === 0 || idx === 3);
            sw = -1; sg = isA ? 1 : -1;
            dk = (idx <= 1) ? 0 : 1;
        }
        const at = surf * 4 + idx;
        CORNER_SW[at] = sw; CORNER_SG[at] = sg;
        CORNER_DK[at] = dk;
    }
}

// A FACE'S OUTWARD NORMAL IS A PROPERTY OF THE FACE, not of the edge rows that
// meet there. Two rows an edge and roughly two rows a face meant the same
// normal was derived about four times a frame; it is derived once here and
// read back by index. Kept at module scope and resized, not allocated per
// frame - this runs on every step of a playback.
let edgeNormals = null;         // Float32Array(faces * 3)
let edgeNormalOk = null;        // Uint8Array(faces), 0 for a cap
let oneSided = null;            // Int32Array: rows that are a lone cross edge
let oneSidedAt = null;          // ...and the station each one's cross-section is at
let allRowHead = null;          // station -> first row whose face sits there
let allRowNext = null;
let stationDraw = false;        // off until a caller asks; see setStationDraw
let stationRefusal = null;      // why installStations said no
// 🔴 WHY THIS FRAME DID NOT TAKE THE STATION PATH, and it survives the rebuild
// that follows. stationRefusal and lastStationUpdate are both written and then
// CLEARED by the very rebuild they explain - installStations sets
// stationRefusal = null on the way through - so a probe reading them after the
// frame sees null and concludes nothing happened. That cost a long session on a
// nucleic structure, where every reason came back empty and the answer turned
// out to be a mesh that was never built. This is set once per decline and
// cleared once per frame, at the top, by the only writer that may.
let stationDecline = null;
let lastMeshMissing = null;     // which prims yielded no stations, and why
// 🔴 THE CAPTURE THE STATION PATH ALREADY PAID FOR, kept for the rebuild that
// may follow it.
//
// A step that tries the fast path and is declined captured the frame to find
// that out - stationMeshNow runs captureFrom to get the prims the mapping is
// compared from - and the rebuild below then captured the SAME frame again.
// Measured on _traj_1tim.pdb with the pin off: 59 captures over 29 steps,
// against 29 when the pin makes every step take the path.
//
// A capture is the most expensive thing in a step (7.88 ms of a 12.36 ms step
// unpinned, because without the pin it re-derives the segment list and the
// secondary structure inside), so paying for two is most of the difference
// between a declining step and a taken one.
//
// Held only between those two points and cleared at the top of every frame, so
// it can never describe a frame that is over. The prims are the largest thing
// a build allocates - 541 MB on a 135,780-position assembly - which is why the
// fast path drops this the moment it succeeds rather than holding it for the
// life of the frame.
let heldCapture = null;
// 🔴 AND THE AUTOMATIC TABLE GIVES UP WHERE IT NEVER PAYS.
//
// A trajectory gets the station table without asking, which is worth 1.3x-1.9x
// where the mapping sometimes holds. Where it never holds it is pure cost: the
// table is built on every rebuild and declined on every frame.
//
//     _traj_1tim.pdb   494 positions   14 of 29 steps take it   1.28x
//     _traj_unfold     128             23 of 29                 1.48x
//     _traj_1ehz        76              7 of 7                  1.91x
//     _traj_9fog.pdb  3348              0 of 14                 a wash
//     _traj_syn5000.pdb 5000            0 of 19                 152 ms -> 166
//
// The pattern is SIZE, and it is not a coincidence: the mapping holds only if
// NO residue changes its secondary structure that step, and the chance of that
// falls as the residue count rises. 1TIM changes 1.3 letters of 494 a step and
// often changes none; 9FOG and syn5000 change some every time.
//
// So the rule gives up on a structure the table has NEVER helped: twelve
// declines with not one step taken. Once a single step has been taken it never
// gives up again, whatever follows.
//
// 🔴 CONSECUTIVE DECLINES WAS THE FIRST RULE AND IT MISFIRED. Eight in a row
// looked safe - 1TIM's longest run is two - until tests/station_unpinned.py
// dropped from 23 of 29 steps to none: that file INVALIDATES between steps to
// build a reference frame, and every invalidated rebuild counted as a strike.
// Anything that invalidates does: a colour mode, a slider, a resize. A rule
// that a user's unrelated action can trip is the wrong rule, and "has this
// ever paid" cannot be tripped by anything except the answer being no.
//
// Only the AUTOMATIC table gives up - a slider that asked for it owns it,
// and a decline is not their answer to reverse.
let stationAuto = false;        // the table came from the trajectory rule
let stationTries = 0;           // declines since it did
let stationEverFast = false;    // ...and whether one step has ever been taken
let stationGaveUpFor = null;    // the object it gave up on
const STATION_TRY_LIMIT = 12;
let residentPartSpans = null;   // where each part sits in the buffers
let residentStationedSide = false;  // ...and in which of the two orders
let lastStickRefresh = null;    // why refreshSticksFrom last said no
let lastStationUpdate = null;   // why updateStations last said no
const STATION_ROW = 18;         // aStation, aSurf, aPiece, aBase, three flag vec4s
let stationLinkError = null;    // why it is null, when it is
let quadIdx = null;             // [0,1,2,0,2,3], shared by every quad pass
let progCopy = null;            // the offscreen picture onto the canvas
let progAO = null;              // screen-space occlusion
let progBlur = null;            // ...and its 4x4 depth-aware resolve
let zFbo = null, zTex = null, zRb = null;   // the view-depth prepass target
// THE PICTURE'S OWN TARGET, sharing the prepass's DEPTH renderbuffer - which is
// the whole point of it (see drawTube).
let gFbo = null, cTex = null;
let occTexW = 0, occTexH = 0;     // grow-only bucketed physical dimensions
let occAllocs = 0, appResizes = 0, aoPasses = 0, aoSkipsMotion = 0;
let projectCalls = 0, projectMarkCalls = 0;
let groupPresents = 0, scratchBlits = 0, singlePresents = 0, plainBlits = 0;
let activeVX = 0, activeVY = 0, activeW = 0, activeH = 0;
let maxBackingCache = 0;

function isMotionCoarse(renderer, ctx, compose) {
    if (compose || !renderer) return false;
    if (ctx && renderer.canvas && ctx !== renderer.ctx) return false;
    const mode = renderer._motionQuality;
    if (mode === 'full') return false;
    if (mode === 'coarse') return true;
    if (renderer.isDragging || renderer.isZooming || renderer.isOrientAnimating || renderer.isSpinning) return true;
    if ((renderer.autoRotate && !renderer._uiPaused)
        || Math.abs(renderer.spinVelocityX || 0) > 1e-4
        || Math.abs(renderer.spinVelocityY || 0) > 1e-4) return true;
    if (renderer._motionCoarseUntil && typeof performance !== 'undefined'
        && performance.now() < renderer._motionCoarseUntil) return true;
    return false;
}

function maxGLBackingDim() {
    if (maxBackingCache > 0) return maxBackingCache;
    if (!gl) return 4096;
    const vp = gl.getParameter(gl.MAX_VIEWPORT_DIMS);
    const maxVp = vp ? Math.min(vp[0] || 4096, vp[1] || 4096) : 4096;
    const maxTex = gl.getParameter(gl.MAX_TEXTURE_SIZE) || 4096;
    const maxRb = gl.getParameter(gl.MAX_RENDERBUFFER_SIZE) || 4096;
    maxBackingCache = Math.max(256, Math.min(4096, maxVp, maxTex, maxRb));
    return maxBackingCache;
}

function bucketDim(n) {
    const req = Math.max(1, Math.round(n));
    const maxDim = maxGLBackingDim();
    if (req >= maxDim) return maxDim;
    const step = req > 512 ? 128 : 64;
    return Math.min(maxDim, Math.ceil(req / step) * step);
}

function growCanvasBucket(cv, minW, minH) {
    const bw = bucketDim(minW);
    const bh = bucketDim(minH);
    if (!cv.width || !cv.height || cv.width < minW || cv.height < minH) {
        cv.width = Math.max(cv.width || 0, bw);
        cv.height = Math.max(cv.height || 0, bh);
        if (cv === appCv) appResizes++;
        return true;
    }
    return false;
}

let activeClip = false, activeScX = 0, activeScY = 0, activeScW = 0, activeScH = 0;
function setActiveViewport(x, y, w, h, toScreen) {
    gl.viewport(x, y, w, h);
    gl.enable(gl.SCISSOR_TEST);
    if (toScreen && activeClip) {
        const x0 = Math.max(x, activeScX);
        const y0 = Math.max(y, activeScY);
        const x1 = Math.min(x + w, activeScX + activeScW);
        const y1 = Math.min(y + h, activeScY + activeScH);
        gl.scissor(x0, y0, Math.max(0, x1 - x0), Math.max(0, y1 - y0));
    } else {
        gl.scissor(x, y, w, h);
    }
}
let aoFbo = null, aoTex = null;             // its shadow/tint answer
let aoFbo2 = null, aoTex2 = null;           // ...resolved
let occW = 0, occH = 0;
let occOk = false;              // false = no float render target; draw unshaded
// NO GPU-ONLY THICKNESS. Ribbon asks for thickness 0 and this renderer used to
// floor it at 0.3 A, because a zero-thickness piece has no outward direction and
// every awkward case lived there: normals whose sign means nothing, shared edges
// that are interior with nothing to test, coincident front and back faces.
//
// Those are fixed properly now - a double-sided boundary edge is drawn on its
// own flag, a degenerate face borrows its neighbour's normal - so the floor buys
// nothing and costs the one thing that matters here: the two renderers were
// drawing different geometry for the same setting. Kept as a knob for testing;
// 0 means the GPU builds exactly what the 2D pass builds.
// Where a fully-outlined surface counts a corner as a crease. A slab's broad
// face meets its side at 90 degrees; a ribbon bends a few degrees per station.
// how near zero a cross product counts as an extreme-corner handoff
// OFF, and the widening it controls is degenerate rather than merely too big.
//
// `c = cross_z(eDir, r)` is a normal's component across the edge, and for a
// rail both adjacent normals lie in the plane perpendicular to the chain. Seen
// broadside - the ordinary way to look at a base plate - the BROAD face points
// at the viewer, so its normal projects to nearly nothing on screen and
// min(|c0|,|c1|) is tiny at ALL FOUR corners. The test then reads every corner
// as a handoff and draws every rail, crease included. That is the inner line on
// a plate, and it is why only plates showed it: in richardson a ribbon uses the
// facing rule, so the plates are the only pieces this term reaches.
//
// The sweep is still worth recording, because it says the widening was never
// buying agreement anyway - it traded missing ink for extra ink almost 1:1 and
// the TOTAL disagreement barely moved: 10504 / 10200 / 10122 / 10222 / 10438 /
// 10393 px at 0 / .05 / .10 / .15 / .20 / .35. So switching it off costs some
// back-side outline and removes a line the reference never draws, which is the
// right side of that trade.
//
// A real handoff needs the corner projections at BOTH stations, which is what
// the 2D has and an edge-at-a-time test does not. Overridable as
// renderer.cartoonHandoff to try again.
const HANDOFF_TOL = 0.0;
const RICH_CREASE_DEG = 60;
const RICH_CREASE_COS = Math.cos(RICH_CREASE_DEG * Math.PI / 180);
// ...in the millionths the edge provenance is written in
const RICH_CREASE_M = Math.round(RICH_CREASE_COS * 1e6);
// 0.05 A, AND THE OUTLINE IS WHY. At exactly 0 a ribbon piece has no outward
// direction, so it is carried as one double-sided face - and the silhouette
// rule needs TWO faces to compare, so the edge table came out with no boundary
// edges and no creases at all: 3,422 edges against 6,988, and a drawing with
// almost no lines on it. Measured on 1TIM at the ribbon preset, dark pixels
// against the 2D pass's 14,789:
//
//   floor   dark    ink     mean abs difference from the 2D drawing
//   0       1,049   0.92x   8.60      <- the outline is simply gone
//   0.02    16,004  1.00x   2.98
//   0.05    15,987  1.01x   3.32
//   0.1     15,869  1.03x   4.43
//   0.3     14,621  1.10x   9.79      <- now visibly thicker than flat
//
// 0.02 matches marginally better and 0.05 is the safer of the two: the
// coincidence cull drops a piece to one face when its two surfaces land within
// 0.02 PROJECTED units, and the capture runs at the live zoom, so the thinner
// floor is the one that falls back through the cull first when zoomed out -
// and falling through it is exactly the no-outline case above.
const GPU_RIBBON_THICK = 0.05;
// 0, AND THE EXPERIMENT IS WHY. Giving a richardson helix a hair of real
// thickness was tried against the pale-patch bleed and does not help, because
// the pale patches in that view are not a bleed at all - the 2D reference draws
// them identically, and they are the two-tone underside a richardson helix is
// supposed to have.
//
// Worse, 0.1 is the one value to avoid. The coincidence cull fires when the two
// surfaces are within 0.02 (projected), so a helix at 0 is culled to one face
// and cannot fight itself; at 0.8 the faces are far enough apart for the depth
// buffer to separate them. 0.1 is above the cull and below the precision - both
// faces emitted, a fraction of a pixel apart - which is the z-fight the cull
// exists to prevent. Off by default; the knob stays for trying it again.
const GPU_RICH_HELIX_TH = 0;
let tubeDensity = 0.1;          // visible segments per square Angstrom
// Calibrated against the 2D render of 1TIM, matching the mean and spread of
// the drawn pixels: CPU 175.7 +/- 19.9, this 175.3 +/- 21.0. Overridable per
// renderer as tubeAOGain.
// The occlusion's areal density, in segments per square Angstrom: a constant,
// calibrated against the 2D pass across six structures spanning four orders of
// magnitude in size. See buildTube for the measurements and why it is not
// measured per structure any more.
const TUBE_AO_DENSITY = 0.164;
// The cartoon's own areal weight for the same kernel, and how much of a
// colour the shadow may take where a pixel is fully buried.
//
// Chosen by looking, over a sweep on 1TIM measured against the same view with
// the shadow off. 0.05 is real but barely legible (mean 3.4 levels darker,
// crowded places 1.6 more than bare); 0.4 reads as a shadow but starts to mud
// the colours; the tube's own density lands in between at 10.5 levels, with
// the crowded fifth of the drawing 4 levels darker than the bare fifth. Every
// inked pixel darkens or stays put - the cartoon has no exposure term, so
// nothing here can lighten the drawing.
const CARTOON_AO_DENSITY = 0.164;
const CARTOON_AO_AMOUNT = 0.8;
// WHERE THE OUTLINE SKIRT SITS IN DEPTH, as a fraction of the tube radius
// toward the eye. It was a whole radius - as near as the tube ever gets, chosen
// so a rim would never lose to its own fill - and that is too near: a rim then
// punches through tubes that are in front of it, and along a shared boundary
// the contest with the neighbour's bulge alternates pixel by pixel, which is
// the rim "chopped into dashes" recorded in FSTUBE.
//
// A QUARTER, AND THE REASON IS THE CROSSES AT THE JOINTS.
//
// Two segments that meet SHARE a position, so their axes coincide there. A
// skirt sitting uSkirtZ radii toward the eye therefore beats its neighbour's
// fill wherever that neighbour's bulge is under uSkirtZ * r - a band just
// inside the neighbour's silhouette, which prints as a dash across the joint,
// and two of them meeting is the cross. The band closes as uSkirtZ goes to 0.
//
// Measured on 1TIM at zoom 4, interior ink the 2D pass does not draw against
// rim ink it does:
//
//     uSkirtZ    crosses    missing rim
//        0          209        3139
//        0.25       210        2880
//        0.5        270        2613
//        1.0        511        2419
//
// 0.25 is at the cross floor - indistinguishable from 0 - while keeping some of
// the rim that 0 gives up, so it dominates both ends. A blurred-ink comparison
// against the 2D pass prefers 0.5 by 1-5%, and is ignored here on purpose: it
// is dominated by the antialiasing fringe, which is not fixable at this price,
// and it barely sees a thin interior line, which the eye goes straight to.
//
// It costs nothing: one multiply in the fragment shader, no extra pass.
// cartoonSkirtZ overrides it.
const SKIRT_Z = 0.25;
// ...and where a JOINT cap sits, which is a different question. The disc is
// centred on a position two tubes share, so it has to lose to BOTH of their
// fills, and it has to lose to them everywhere except where the 2D pass's own
// disc survives - outside the elbow, against the background.
//
// At the joint's own axis (0) it still surfaces as a complete ring through
// tubes it should be behind. Sunk two radii it does not, and it costs almost
// nothing to sink it: measured against the 2D pass, extra ink against rim the
// 2D draws and this does not -
//
//                 caps off        capZ -2      capZ -1.4    capZ -1
//     1TIM      206 / 4089     219 / 1401    326 / 1323   407 / 1294
//     1UBQ       82 / 1819      93 /  806    124 /  754   176 /  754
//
// - so -2 buys back two thirds of the missing rim for thirteen pixels of ink.
// Going further only buries the rim again. cartoonCapZ overrides it, and
// cartoonJointCaps = false turns the whole thing off.
const CAP_Z = -2.0;
// ...and the user-facing multiplier on it, now that the density carries the
// calibration itself.
const AO_GAIN = 1.0;

let softwareGL = false;
let softwareGLChecked = false;
let swAaDropped = false;
const activeFences = [];

function pruneGpuFences() {
    if (!gl || !activeFences.length) {
        if (!gl) activeFences.length = 0;
        return 0;
    }
    while (activeFences.length > 0) {
        const f = activeFences[0];
        let st = gl.SIGNALED;
        try { st = gl.getSyncParameter(f, gl.SYNC_STATUS); } catch (_) { st = gl.SIGNALED; }
        if (st === gl.SIGNALED) {
            try { gl.deleteSync(f); } catch (_) {}
            activeFences.shift();
        } else {
            break;
        }
    }
    return activeFences.length;
}

function markGpuFrameEnd() {
    if (!gl || activeFences.length >= 4) return;
    try {
        const f = gl.fenceSync(gl.SYNC_GPU_COMMANDS_COMPLETE, 0);
        if (f) activeFences.push(f);
        if (softwareGL) gl.flush();
    } catch (_) {}
}

function clearGpuFences() {
    if (gl) {
        for (let i = 0; i < activeFences.length; i++) {
            try { gl.deleteSync(activeFences[i]); } catch (_) {}
        }
    }
    activeFences.length = 0;
}

function detectSoftwareGL(g) {
    if (softwareGLChecked || !g) return softwareGL;
    softwareGLChecked = true;
    try {
        let rName = String(g.getParameter(g.RENDERER) || '');
        const dbg = g.getExtension('WEBGL_debug_renderer_info');
        if (dbg) {
            const unmasked = g.getParameter(dbg.UNMASKED_RENDERER_WEBGL);
            if (unmasked) rName = String(unmasked);
        }
        softwareGL = /SwiftShader|llvmpipe|softpipe|Software Rasterizer|Microsoft Basic Render/i.test(rName);
    } catch (_) { softwareGL = false; }
    return softwareGL;
}

let stationProgAttempted = false;
let occExtChecked = false;

function linkProgs(specs, allowFail = false) {
    if (!gl || !specs.length) return allowFail ? { prog: null, error: 'no gl' } : [];
    const pending = [];
    const shadersOf = new Map();
    for (let i = 0; i < specs.length; i++) {
        const [name, vsSrc, fsSrc] = specs[i];
        const p = gl.createProgram();
        const shs = [];
        const vs = gl.createShader(gl.VERTEX_SHADER);
        gl.shaderSource(vs, vsSrc); gl.compileShader(vs);
        gl.attachShader(p, vs); shs.push(vs);
        const fs = gl.createShader(gl.FRAGMENT_SHADER);
        gl.shaderSource(fs, fsSrc); gl.compileShader(fs);
        gl.attachShader(p, fs); shs.push(fs);
        gl.linkProgram(p);
        shadersOf.set(p, shs);
        pending.push([name, p]);
    }
    if (allowFail) {
        for (const [name, p] of pending) {
            let err = null;
            for (const sh of shadersOf.get(p) || []) {
                if (!gl.getShaderParameter(sh, gl.COMPILE_STATUS)) {
                    err = name + ': ' + gl.getShaderInfoLog(sh);
                    break;
                }
            }
            if (!err && !gl.getProgramParameter(p, gl.LINK_STATUS)) {
                err = name + ': ' + (gl.getProgramInfoLog(p) || 'link failed with no log');
            }
            for (const sh of shadersOf.get(p) || []) {
                try { gl.detachShader(p, sh); gl.deleteShader(sh); } catch (_) {}
            }
            if (err) return { prog: null, error: err };
        }
        return { prog: pending[0][1], error: null };
    }
    for (const [, p] of pending) {
        for (const sh of shadersOf.get(p) || []) {
            try { gl.detachShader(p, sh); gl.deleteShader(sh); } catch (_) {}
        }
    }
    return pending.map(([, p]) => p);
}

function ensureLegacyProg() {
    if (prog || !gl) return prog;
    [prog] = linkProgs([['prog', VS, FS]]);
    if (!buf) buf = gl.createBuffer();
    locPos = gl.getAttribLocation(prog, 'aPos');
    locZ = gl.getAttribLocation(prog, 'aZ');
    locCol = gl.getAttribLocation(prog, 'aCol');
    return prog;
}

function ensureCartoonProgs(needInk) {
    if (!gl) return;
    const specs = [];
    const targets = [];
    if (!prog3) { specs.push(['prog3', VS3D_PACKED, FS]); targets.push('prog3'); }
    if (needInk && !progInk) { specs.push(['progInk', VSINK_PACKED, FSINK]); targets.push('progInk'); }
    if (!specs.length) return;
    const res = linkProgs(specs);
    for (let i = 0; i < targets.length; i++) {
        if (targets[i] === 'prog3') prog3 = res[i];
        else progInk = res[i];
    }
}

function ensureStationProg() {
    if (progStations || stationProgAttempted || !gl) return progStations;
    shadowUniforms(gl);
    stationProgAttempted = true;
    const out = linkProgs([['stations', VS3D_STATIONS, FS]], true);
    progStations = out.prog;
    stationLinkError = out.error;
    return progStations;
}

function ensureTubeProg() {
    if (progTube || !gl) return progTube;
    const consDepth = !!gl.getExtension('EXT_conservative_depth');
    const fsTube = FSTUBE
        .replace('__CONSEXT__', consDepth
            ? '#extension GL_EXT_conservative_depth : enable' : '')
        .replace('__CONSDECL__', consDepth
            ? 'layout (depth_greater) out float gl_FragDepth;' : '');
    [progTube] = linkProgs([['progTube', VSTUBE, fsTube]]);
    return progTube;
}

function ensureOccProgs(needCopy) {
    if (!gl) return;
    const specs = [];
    const targets = [];
    if (!progAO) { specs.push(['progAO', VSQUAD, FSAO]); targets.push('ao'); }
    if (!progBlur) { specs.push(['progBlur', VSQUAD, FBLUR]); targets.push('blur'); }
    if (needCopy && !progCopy) { specs.push(['progCopy', VSQUAD, FSCOPY]); targets.push('copy'); }
    if (!specs.length) return;
    const res = linkProgs(specs);
    for (let i = 0; i < targets.length; i++) {
        if (targets[i] === 'ao') progAO = res[i];
        else if (targets[i] === 'blur') progBlur = res[i];
        else progCopy = res[i];
    }
}

function initGL(cv, opts) {
    const wantAA = (opts && typeof opts.antialias === 'boolean')
        ? opts.antialias : !(softwareGL && cv === appCv);
    gl = cv.getContext('webgl2', { antialias: wantAA, preserveDrawingBuffer: true });
    // Defer UNMASKED_RENDERER_WEBGL probe until after frame 0 so cold ANGLE startup stays non-blocking.
    if (!gl) return false;
    availCache = true;
    liveGLHandles.clear();
    bufVaoMap.clear();
    prog = null; buf = null; locPos = -1; locZ = -1; locCol = -1;
    prog3 = null; progInk = null; progTube = null; progAO = null; progBlur = null; progCopy = null;
    progStations = null; stationLinkError = null; stationProgAttempted = false;
    occExtChecked = false; occOk = false;
    buf3 = trackGL(gl.createBuffer());
    // A NEW CONTEXT INVALIDATES EVERY OBJECT THE OLD ONE OWNED. The buffers
    // below are recreated here, but the textures are made lazily and their
    // creators both short-circuit when the handle is already set - so after a
    // renderer switch they were rebound from the dead context and silently did
    // nothing. Clearing the handles is what makes initGL safe to call twice.
    visTex = null; visW = 0; visH = 0; visData = null; visStamp = ''; visStateStamp = '';
    palTex = null; palW = 0; palH = 0;
    paperTex = null; boundPaperTex = null;
    spareMesh = null; activeCacheEntry = null; meshCacheClear(); lastFillBytes = 0; lastEdgeBytes = 0; appOwner = null; appPalSig = ''; appResized = false;
    spareTube = null; activeTubeEntry = null; tubeCacheClear(); tubeLive = null; tubeSig = null; tubeOwner = null;
    edgeCount = 0;
    residentHasContacts = false;
    residentPluginKey = '';
    bufTube = trackGL(gl.createBuffer());
    tubeCount = 0;
    zFbo = null; zTex = null; zRb = null; aoFbo = null; aoTex = null;
    aoFbo2 = null; aoTex2 = null; cTex = null; gFbo = null;
    residentStations = null;
    occW = 0; occH = 0;
    bufInk = trackGL(gl.createBuffer());
    // SIX VERTICES FROM FOUR CORNERS.
    //
    // Every instanced quad here is two triangles over four corners, and each
    // pass synthesised the six vertices from gl_VertexID - which means the
    // vertex shader runs SIX times per quad, because two of the six carry
    // distinct gl_VertexID values for the same corner and nothing can tell the
    // GPU they are the same point.
    //
    // Drawn through an index buffer, gl_VertexID is the index VALUE, so the two
    // repeats are the same vertex and the post-transform cache serves them. It
    // is four invocations per quad instead of six for one buffer of six bytes.
    // That is worth having because the cartoon draw is GEOMETRY-bound: measured
    // on 4UG0, shrinking the structure to a 144th of its screen area only takes
    // the surface pass from 11.07 ms to 8.15, so the floor is the million
    // vertex invocations and not the fragments.
    quadIdx = gl.createBuffer();
    gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, quadIdx);
    gl.bufferData(gl.ELEMENT_ARRAY_BUFFER,
        new Uint8Array([0, 1, 2, 0, 2, 3]), gl.STATIC_DRAW);

    if (cv === appCv) ensureCartoonProgs(true);
    if (stationDraw) ensureStationProg();
    glEpoch++;
    return true;
}

function paintGPU(cv, faces, zMin, zMax, useDepth) {
    ensureLegacyProg();
    activeVX = 0; activeVY = 0; activeW = cv.width; activeH = cv.height;
    const data = new Float32Array(faces.length * 6 * 6);   // 2 triangles x 6 floats
    let o = 0;
    for (const f of faces) {
        const t = toneOf(f.q, f.c, zMin, zMax, f.real);
        const push = (p) => {
            data[o++] = p[0]; data[o++] = p[1]; data[o++] = p[2];
            data[o++] = t[0] / 255; data[o++] = t[1] / 255; data[o++] = t[2] / 255;
        };
        push(f.q[0]); push(f.q[1]); push(f.q[2]);
        push(f.q[0]); push(f.q[2]); push(f.q[3]);
    }
    setActiveViewport(0, 0, cv.width, cv.height);
    // THE CONTROL. Without the depth test WebGL draws in submission order -
    // the painter's algorithm, on the GPU. Diffing the 2D canvas against THAT
    // measures rasterisation alone (fill rules, antialiasing at every face
    // edge); diffing it against the depth-tested pass measures rasterisation
    // AND ordering. The difference between the two is the ordering.
    if (useDepth) { gl.enable(gl.DEPTH_TEST); gl.depthFunc(gl.LESS); }
    else gl.disable(gl.DEPTH_TEST);
    // ...and the frame is cleared to the paper, not to white. The GPU canvas is
    // blitted over whatever the app painted, so a white clear paints a white
    // square over a black page.
    clearToPaper();
    gl.clearDepth(1.0);
    gl.clear(gl.COLOR_BUFFER_BIT | gl.DEPTH_BUFFER_BIT);
    gl.bindBuffer(gl.ARRAY_BUFFER, buf);
    gl.bufferData(gl.ARRAY_BUFFER, data, gl.DYNAMIC_DRAW);
    const stride = 6 * 4;
    gl.enableVertexAttribArray(locPos);
    gl.vertexAttribPointer(locPos, 2, gl.FLOAT, false, stride, 0);
    gl.enableVertexAttribArray(locZ);
    gl.vertexAttribPointer(locZ, 1, gl.FLOAT, false, stride, 8);
    gl.enableVertexAttribArray(locCol);
    gl.vertexAttribPointer(locCol, 3, gl.FLOAT, false, stride, 12);
    gl.uniform2f(gl.getUniformLocation(prog, 'uSize'), cv.width, cv.height);
    gl.uniform2f(gl.getUniformLocation(prog, 'uZRange'), zMin, zMax);
    gl.drawArrays(gl.TRIANGLES, 0, faces.length * 6);
}

/* -------------------------------------------------- resident model geometry */

// The primitives come back in SCREEN space. Under an orthographic camera that
// is an affine map and therefore invertible:
//
//     sx = W/2 + x·scale        x = (sx − W/2) / scale
//     sy = H/2 − y·scale   ->   y = (H/2 − sy) / scale
//     sz = z                    z = sz
//
// so the rotated 3D positions can be recovered exactly, and undoing the known
// capture rotation gives model space. That is what lets the mesh live on the
// card while the camera becomes a uniform. It works ONLY under ortho - with
// perspective the divide has thrown information away, and the capture would
// have to move upstream into the geometry builder, which is step two proper.
function unproject(p, scale) {
    // z survives projection untouched, so the perspective factor that scaled x
    // and y is recoverable from it and divides straight back out. Under ortho
    // pe is 1 and this is the old expression exactly.
    //
    // The centre is the CAPTURE viewport's, not the canvas's - the prims were
    // projected about the middle of the wide one.
    const z = p[2];
    const fl = focalLength();
    const pe = isPersp() ? fl / Math.max(0.1, fl - z) : 1;
    const k = scale * pe;
    return [(p[0] - capW / 2) / k, (capH / 2 - p[1]) / k, z];
}

const matT = (m) => [[m[0][0], m[1][0], m[2][0]],
    [m[0][1], m[1][1], m[2][1]], [m[0][2], m[1][2], m[2][2]]];
const matMul = (a, b) => a.map((r, i) => [0, 1, 2].map((j) =>
    r[0] * b[0][j] + r[1] * b[1][j] + r[2] * b[2][j]));
// A NEGATED NORMAL, REUSING THE ARRAY WHERE THIS FACE IS THE ONLY THING
// HOLDING IT. `nn` in buildMeshPart starts as a fresh array built from the
// face's own Newell sum, and is REPLACED - not mutated - by `frA.n` or a
// `wSigned` result, both of which are SHARED by every face of the piece:
// negating one of those in place turns the whole strip inside out. `nnOwn`
// carries which of the two it is, so the allocation is paid only when the
// array is somebody else's.
const negOf = (v, own) => {
    if (own) { v[0] = -v[0]; v[1] = -v[1]; v[2] = -v[2]; return v; }
    return [-v[0], -v[1], -v[2]];
};
const dotv = (a, b) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
const apply = (m, v) => [
    m[0][0] * v[0] + m[0][1] * v[1] + m[0][2] * v[2],
    m[1][0] * v[0] + m[1][1] * v[1] + m[1][2] * v[2],
    m[2][0] * v[0] + m[2][1] * v[1] + m[2][2] * v[2]];
// ...and the same into a caller's array. `apply` returns a fresh three-element
// array, which is right where the answer is kept and pure garbage where it is
// read once and dropped - and in a mesh build it is read once and dropped
// several times per face.
const applyInto = (out, m, v) => {
    const x = v[0]; const y = v[1]; const z = v[2];
    out[0] = m[0][0] * x + m[0][1] * y + m[0][2] * z;
    out[1] = m[1][0] * x + m[1][1] * y + m[1][2] * z;
    out[2] = m[2][0] * x + m[2][1] * y + m[2][2] * z;
    return out;
};
const rotYawPitch = (yawDeg, pitchDeg) => {
    const t = yawDeg * Math.PI / 180, p = pitchDeg * Math.PI / 180;
    const Ry = [[Math.cos(t), 0, -Math.sin(t)], [0, 1, 0], [Math.sin(t), 0, Math.cos(t)]];
    const Rp = [[1, 0, 0], [0, Math.cos(p), -Math.sin(p)], [0, Math.sin(p), Math.cos(p)]];
    return matMul(Rp, Ry);
};

// THE VIEW IS ONE ACCUMULATED MATRIX, not a pair of Euler angles - the same way
// core/mol.js keeps `viewerState.rotation`. Yaw-and-pitch was fine for
// stepping to a named angle in a measurement, and wrong the moment a person
// dragged it: once pitched, a horizontal drag turns the model about the WORLD y
// axis rather than about the screen's vertical, so the structure rolls under
// the cursor and gimbal-locks looking down the axis.
//
// glRotX and glRotY are byte for byte the app's rotationMatrixX and
// rotationMatrixY, and the accumulation below is its update, so a drag here
// feels like a drag there.
//
// THE COPY STAYS, and it is named differently on purpose. This file is loaded ON
// ITS OWN by four GPU tests, so it cannot reach into core/mol.js for two
// three-line helpers - and sharing the app's NAMES made it the one file in the
// tree whose wrapper was load-bearing for parsing: concatenated into a bundle,
// `rotationMatrixX` was declared twice and the whole thing was a SyntaxError.
// Six duplicated lines under their own names cost less than either fix.
const glRotX = (a) => {
    const c = Math.cos(a), s2 = Math.sin(a);
    return [[1, 0, 0], [0, c, -s2], [0, s2, c]];
};
const glRotY = (a) => {
    const c = Math.cos(a), s2 = Math.sin(a);
    return [[c, 0, s2], [0, 1, 0], [-s2, 0, c]];
};
let viewRot = rotYawPitch(210, 20);
const currentRot = () => viewRot;
// Left-multiplied, which is what makes the increment happen in SCREEN space:
// the new rotation is applied after the accumulated one, so dragging right
// always spins the model about the screen's vertical whatever it has already
// been turned to. Right-multiplying gives the turntable that this replaces.
function rotateView(dx, dy) {
    if (dy !== 0) viewRot = matMul(glRotX(dy * 0.01), viewRot);
    if (dx !== 0) viewRot = matMul(glRotY(dx * 0.01), viewRot);
}
// For a page that still wants to step to a named angle - the lab's yaw slider,
// and every measurement taken through it.
function setViewYawPitch(yawDeg, pitchDeg2) { viewRot = rotYawPitch(yawDeg, pitchDeg2); }

// ZOOM IS A VIEW PARAMETER, so it must not rebuild the mesh. Under an
// orthographic camera zooming scales x and y and leaves depth ordering
// untouched, which is exactly one multiplier on uScale in the shader - the
// resident buffer is unaffected and a zoom costs the same as a rotation.
//
// The MESH IS ALWAYS CAPTURED AT ZOOM 1 for that to hold: `capture` renders
// through the 2D renderer to get its prims, and its `_viewScale` would
// otherwise already carry the zoom, which the shader would then apply a second
// time. `capturing` is the flag that keeps the two apart.
// THE CAMERA. `ortho` is the app's 0..1 slider and the renderer's own test is
// `persp = ortho < 1`, so anything below 1 is a perspective view - and the app
// SHIPS at 0.5. The focal length is viewerState.focalLength.
//
// Perspective was assumed to be out of reach here because the resident mesh is
// recovered by inverting the projection. It is not: `project` returns
// [x, y, z, pe] and carries z through UNCHANGED, so pe = fl / (fl - z) is
// recoverable at every captured point and divides straight back out. What
// perspective really changes is the VIEW VECTOR - (0,0,1) everywhere under
// ortho, normalize(-x, -y, fl - z) per point otherwise - which is what oB, oT
// and oN are dotted against. oLb and oLn use the fixed light and do not move.
// FOCAL LENGTH IS WHERE THE ORTHO SLIDER'S CONTINUITY LIVES. The renderer's own
// test is just `persp = ortho < 1` - a boolean - so the slider does nothing on
// its own, and with a fixed focal length it reads as a two-position switch.
// The app maps it (src/app/main.js):
//
//   baseSize    = object.stdDev * 2.0            // stdDev is the RMS radius
//   multiplier  = 1.5 + (20.0 - 1.5) * ortho     // 1.5 near, 20 far
//   focalLength = baseSize * multiplier
//
// So it scales with the structure - a ribosome and a hexapeptide get the same
// apparent perspective at the same slider value - and approaches orthographic
// as it rises. Reproduced here rather than approximated, because the reference
// renderer is driven by the same number and any disagreement shows up as the
// two projecting differently.
const STD_DEV_MULT = 2.0;
const PERSPECTIVE_MIN_MULT = 1.5;
const PERSPECTIVE_MAX_MULT = 20.0;
let sceneStdDev = 30;
// THE APP'S OWN NUMBER WINS. The focal length is not a free parameter: the
// capture projected through it, so the unprojection has to divide by exactly
// the same one or the model comes back the wrong size - and then the draw
// re-applies a different perspective on top. The app computes it once and
// keeps it on viewerState; the harness has no viewerState and derives it from
// the scene radius, which is where this formula comes from in the first place.
let flOverride = 0;
function setFocalLength(v) {
    flOverride = (typeof v === 'number' && isFinite(v) && v > 0) ? v : 0;
}
function focalLength() {
    if (flOverride) return flOverride;
    const o = Math.max(0, Math.min(1, orthoAmount()));
    return sceneStdDev * STD_DEV_MULT
        * (PERSPECTIVE_MIN_MULT + (PERSPECTIVE_MAX_MULT - PERSPECTIVE_MIN_MULT) * o);
}
const isPersp = () => orthoAmount() < 1;
function orthoAmount() { return orthoVal; }
// The view vector at a point, in view space - the renderer's own expression.
function viewVecAt(v) {
    if (!isPersp()) return [0, 0, 1];
    const d = [-v[0], -v[1], focalLength() - v[2]];
    const m = len3(d[0], d[1], d[2]) || 1;
    return [d[0] / m, d[1] / m, d[2] / m];
}

// NOTHING IS CULLED WHILE CAPTURING. The 2D renderer drops what falls outside
// its viewport, which is right for painting a frame and wrong for harvesting
// geometry: the mesh would hold only what was on screen at the capture view,
// and turning it afterwards opens holes where side chains used to be - atoms
// winking in and out as it rotates.
//
// `renderer._noViewCull` (cartoon/geom.js) switches that off at the source,
// which beats capturing into an oversized viewport: no second set of
// dimensions to thread through unproject, and no scale arithmetic to keep in
// step.
// INERTIA, with the app's own numbers (core/mol.js): velocity smoothed at
// 0.5 while dragging, then applied per frame as rotationMatrix*(v * 0.005) and
// damped by 0.95 until it drops under 1e-4.
//
// Whether to run it at all is decided by MEASURED FRAME COST, not by the size
// of the structure - the same call cartoon/geom.js makes for its gesture ink
// degrade, and for the same reason it gives there: a segment count is a bad
// proxy, because it knows nothing about canvas size, detail or the machine. A
// throw that stutters is worse than no throw.
let spinX = 0;
let spinY = 0;
let spinRAF = 0;
const SPIN_SMOOTH = 0.5;
const SPIN_STEP = 0.005;
const SPIN_DAMP = 0.95;
const SPIN_STOP = 0.0001;
const SPIN_BUDGET_MS = 25;

function noteDragVelocity(dx, dy, dtMs) {
    if (!(dtMs > 0)) return;
    spinX = spinX * (1 - SPIN_SMOOTH) + ((dx / dtMs) * 20) * SPIN_SMOOTH;
    spinY = spinY * (1 - SPIN_SMOOTH) + ((dy / dtMs) * 20) * SPIN_SMOOTH;
}

function stopInertia() {
    spinX = 0;
    spinY = 0;
    if (spinRAF) cancelAnimationFrame(spinRAF);
    spinRAF = 0;
}

// ONE STEP, callable on its own. Split out from the loop so the physics can be
// exercised without requestAnimationFrame - which never fires in a backgrounded
// tab, so a test that drives it through the loop proves nothing about the
// damping and everything about whether the window had focus.
// Returns true while the throw is still alive.
function inertiaStep(draw) {
    let moved = false;
    if (Math.abs(spinX) > SPIN_STOP) {
        viewRot = matMul(glRotY(spinX * SPIN_STEP), viewRot);
        spinX *= SPIN_DAMP;
        moved = true;
    } else spinX = 0;
    if (Math.abs(spinY) > SPIN_STOP) {
        viewRot = matMul(glRotX(spinY * SPIN_STEP), viewRot);
        spinY *= SPIN_DAMP;
        moved = true;
    } else spinY = 0;
    if (!moved) return false;
    const cost = draw();
    // Bow out of a throw this machine cannot carry smoothly.
    if (typeof cost === 'number' && cost > SPIN_BUDGET_MS) { stopInertia(); return false; }
    return true;
}

// `draw` repaints and returns how long it took, in ms.
function startInertia(draw) {
    if (spinRAF) cancelAnimationFrame(spinRAF);
    const step = () => {
        spinRAF = 0;
        if (inertiaStep(draw)) spinRAF = requestAnimationFrame(step);
    };
    spinRAF = requestAnimationFrame(step);
}

// SHOW/HIDE, as view state rather than geometry. The mesh always carries both
// classes; these decide what is drawn. Toggling costs one draw.
// PER-RESIDUE VISIBILITY, as a texture the shader samples. One byte per
// residue: adding or removing a side chain is a single texel write against a
// mesh that already holds the geometry - no capture, no upload of vertices.
let visTex = null;
let visW = 0;
let visH = 0;
let visData = null;
// THE PAPER TILE, uploaded once. It comes from the renderer's own paperTile()
// rather than a second noise generator here: the tile is built from
// Math.random(), so an independent copy would give the 2D reference and the GPU
// DIFFERENT paper, and every diff between them would be dominated by noise
// that means nothing. `paperTile` caches on the object it is handed, so the
// 2D renderer and this share one sheet.
//
// A SAMPLER WITH NO TEXTURE BOUND INVALIDATES THE WHOLE DRAW CALL - not just
// the fetch - so this always produces something, white when the tile cannot be
// built, and unit 2 is always bound whether the pencil is on or not.
let paperTex = null;
let boundPaperTex = null;
const paperCache = {};
function ensurePaperTexture() {
    if (paperTex) return paperTex;
    paperTex = gl.createTexture();
    gl.bindTexture(gl.TEXTURE_2D, paperTex);
    const C = window.py2dmolCartoon;
    const tile = (C && C.paperTile) ? C.paperTile(paperCache) : null;
    gl.pixelStorei(gl.UNPACK_ALIGNMENT, 4);
    if (tile) {
        gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, tile);
    } else {
        gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, 1, 1, 0, gl.RGBA,
            gl.UNSIGNED_BYTE, new Uint8Array([255, 255, 255, 255]));
    }
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.REPEAT);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.REPEAT);
    // GRAIN_SCALE is 0.4, so the tile is MINIFIED - 128 texels into 51 pixels.
    // Point sampling that is aliasing, and aliasing on a noise texture shimmers
    // under rotation, which is the one thing paper must not do. The 2D path
    // gets the same filtering free from the browser's pattern minification.
    // ...and NOT by mipmapping it. That was the first attempt and it deletes the
    // effect: the tooth is a ~3 px cluster on a 128 px tile, which GRAIN_SCALE
    // 0.4 lands at about 1.2 screen pixels, so the mip the GPU picks averages
    // exactly the octave the paper is made of. What survives is the tile's MEAN,
    // 232/255, applied uniformly - a flat 5% darkening over the whole drawing
    // and no grain at all, which is precisely how it looked.
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
    return paperTex;
}
// Bind the paper and hand a program the three numbers that place it. `amount`
// is the style's 0..1 pencil; the shader wants it already multiplied by
// PENCIL_STRENGTH, the same 0.54 the canvas puts in globalAlpha.
function bindPaper(prg, cv, amount) {
    const C = window.py2dmolCartoon;
    const K = (C && C.PENCIL) || { STRENGTH: 0.54, GRAIN_SCALE: 0.4 };
    const cl = getCommonULocs(prg);
    const pAmt = Math.max(0, Math.min(1, amount || 0)) * K.STRENGTH;
    setU1f(prg, 20, cl.uPencil, pAmt);
    if (!paperTex || boundPaperTex !== paperTex) {
        gl.activeTexture(gl.TEXTURE2);
        const pt = ensurePaperTexture();
        boundPaperTex = pt;
        gl.bindTexture(gl.TEXTURE_2D, pt);
        gl.activeTexture(gl.TEXTURE0);
    }
    setU1i(prg, 16, cl.uPaperTex, 2);
    setU2f(prg, 17, cl.uPaperSize, activeW || cv.width, activeH || cv.height);
    setU1f(prg, 19, cl.uGrainK, K.GRAIN_SCALE);
}

function makeDefaultVisData(texels, cover = 255) {
    const out = new Uint8Array(texels * 2);
    for (let i = 0; i < texels; i++) out[i * 2] = cover;
    return out;
}

function initVisTexStorage() {
    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D, visTex);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    gl.pixelStorei(gl.UNPACK_ALIGNMENT, 1);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RG8, visW, visH, 0, gl.RG, gl.UNSIGNED_BYTE, visData);
}

// Copy-on-write when mutating a live visibility texture still referenced by meshCache.
function detachCachedVisTex(preserveContents) {
    if (!gl || !visTex || !isCachedHandle('glVisTex', visTex)) return;
    activeCacheEntry = null; activeTubeEntry = null;
    visTex = trackGL(gl.createTexture());
    if (visW > 0 && visH > 0) {
        visData = (preserveContents && visData)
            ? new Uint8Array(visData)
            : makeDefaultVisData(visW * visH, 255);
        initVisTexStorage();
    } else {
        visData = null;
    }
    visStamp = '';
    visStateStamp = '';
}

function ensureVisTexture(n) {
    const w = Math.min(4096, Math.max(1, n));
    const h = Math.ceil(n / w) || 1;
    const ownedActive = !!(visTex && ((activeCacheEntry && activeCacheEntry.glVisTex === visTex)
        || (activeTubeEntry && activeTubeEntry.glVisTex === visTex)));
    const shared = isCachedHandle('glVisTex', visTex);
    if (visTex && (!shared || ownedActive) && visW === w && visH === h) return;
    activeCacheEntry = null; activeTubeEntry = null;
    visW = w; visH = h;
    visData = makeDefaultVisData(w * h, 255);
    visData._isDefaultSolid = true;
    visStamp = '';
    visStateStamp = '';
    if (!visTex || shared) visTex = trackGL(gl.createTexture());
    initVisTexStorage();
}
// THE EDIT. Show, hide, or GHOST one residue's geometry without touching the
// mesh. The texel is a coverage (R) + state bitmask (G): 0 hides, 255 draws
// solid, and everything between is dropped through ordered dither. See VS3D.
function setResidueVisible(idx, on) {
    setResidueCover(idx, on ? 255 : 0);
}
function setResidueOpacity(idx, alpha) {
    const a = Math.max(0, Math.min(1, +alpha));
    setResidueCover(idx, Math.round(a * 255));
}
function setResidueCover(idx, v) {
    const texels = visData ? (visData.length >> 1) : 0;
    if (!visData || idx < 0 || idx >= texels) return;
    if (visData[idx * 2] === v) return;
    detachCachedVisTex(true);
    activeCacheEntry = null; activeTubeEntry = null;
    visData._isDefaultSolid = false;
    visData[idx * 2] = v;
    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D, visTex);
    gl.pixelStorei(gl.UNPACK_ALIGNMENT, 1);
    gl.texSubImage2D(gl.TEXTURE_2D, 0, idx % visW, Math.floor(idx / visW), 1, 1,
        gl.RG, gl.UNSIGNED_BYTE, visData.subarray(idx * 2, idx * 2 + 2));
}
function setAllResiduesVisible(on) {
    setAllResiduesCover(on ? 255 : 0);
}
function setAllResiduesOpacity(alpha) {
    setAllResiduesCover(Math.round(Math.max(0, Math.min(1, +alpha)) * 255));
}
function setAllResiduesCover(v) {
    if (!visData) return;
    detachCachedVisTex(false);
    visData._isDefaultSolid = false;
    const texels = visData.length >> 1;
    for (let i = 0; i < texels; i++) visData[i * 2] = v;
    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D, visTex);
    gl.pixelStorei(gl.UNPACK_ALIGNMENT, 1);
    gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, 0, visW, visH, gl.RG, gl.UNSIGNED_BYTE, visData);
}

let visStamp = '';
let visStateStamp = '';
let visStateUploads = 0;
function applyResidueOpacity(renderer) {
    if (!gl || !visData || !visTex) return;
    const ver = (renderer && renderer._opacityVersion) || 0;
    const sVer = (renderer && renderer._highlightStateVersion) || 0;
    const hs = (renderer && renderer._highlightState) || null;
    const map = (renderer && typeof renderer.drawnOpacity === 'function')
        ? renderer.drawnOpacity() : null;
    const mapSz = map ? map.size : 0;
    const useState = !!(hs && (hs.dimUnmarked || hs.dimmed || hs.selected || hs.hovered));
    if (visData._isDefaultSolid && ver === 0 && mapSz === 0 && !useState) {
        return;
    }
    const vid = (renderer && renderer.viewerId) || '';
    const obj = (renderer && renderer.currentObjectName) || '';
    const meta = visData._stampMeta;
    if (meta && meta.ver === ver && meta.sVer === sVer && meta.w === visW
        && meta.h === visH && meta.mapSz === mapSz && meta.vid === vid && meta.obj === obj) {
        return;
    }
    detachCachedVisTex(true);
    activeCacheEntry = null; activeTubeEntry = null;
    visData._isDefaultSolid = false;
    visData._stampMeta = { ver, sVer, w: visW, h: visH, mapSz, vid, obj };
    visStamp = 'v';
    visStateStamp = 's';
    const texels = visData.length >> 1;
    const dimUnmarked = !!(useState && hs.dimUnmarked);
    const dimCover = (useState && typeof hs.dimCover === 'number')
        ? Math.round(Math.max(0, Math.min(1, hs.dimCover)) * 255)
        : 255;
    const baseCover = dimUnmarked ? dimCover : 255;
    const baseState = dimUnmarked ? 1 : 0;
    for (let i = 0; i < texels; i++) {
        visData[i * 2] = baseCover;
        visData[i * 2 + 1] = baseState;
    }
    if (map && map.size) {
        for (const [idx, a] of map) {
            if (idx >= 0 && idx < texels) {
                visData[idx * 2] = Math.round(Math.max(0, Math.min(1, +a)) * 255);
            }
        }
    }
    if (useState) {
        if (hs.dimmed) {
            for (const idx of hs.dimmed) {
                if (idx >= 0 && idx < texels) {
                    visData[idx * 2 + 1] |= 1;
                    if (typeof hs.dimCover === 'number' && (!map || !map.has(idx))) {
                        visData[idx * 2] = dimCover;
                    }
                }
            }
        }
        if (hs.selected) {
            for (const idx of hs.selected) {
                if (idx >= 0 && idx < texels) {
                    visData[idx * 2 + 1] = (visData[idx * 2 + 1] & ~1) | 2;
                    if (!map || !map.has(idx)) visData[idx * 2] = 255;
                }
            }
        }
        if (hs.hovered) {
            for (const idx of hs.hovered) {
                if (idx >= 0 && idx < texels) {
                    visData[idx * 2 + 1] = (visData[idx * 2 + 1] & ~1) | 4;
                    if (!map || !map.has(idx)) visData[idx * 2] = 255;
                }
            }
        }
        visStateUploads++;
    }
    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D, visTex);
    gl.pixelStorei(gl.UNPACK_ALIGNMENT, 1);
    gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, 0, visW, visH, gl.RG, gl.UNSIGNED_BYTE, visData);
}

function uploadStateUniforms(prg, renderer, norm255) {
    const cl = getCommonULocs(prg);
    const hs = renderer && renderer._highlightState;
    const on = !!(hs && (hs.dimUnmarked || hs.dimmed || hs.selected || hs.hovered));
    setU1f(prg, 3, cl.uStateOn, on ? 1 : 0);
    if (!on) return;
    const k = norm255 ? 1 / 255 : 1;
    const hv = hs.hoverColor || [245, 194, 66, 0.92];
    const sv = hs.selectColor || [96, 178, 255, 0.85];
    const dv = hs.dimColor || [120, 128, 142, 0.52];
    setU4f(prg, 4, cl.uHoverTint,
        hv[0] * k, hv[1] * k, hv[2] * k, typeof hv[3] === 'number' ? hv[3] : 0.92);
    setU4f(prg, 8, cl.uSelectTint,
        sv[0] * k, sv[1] * k, sv[2] * k, typeof sv[3] === 'number' ? sv[3] : 0.85);
    setU4f(prg, 12, cl.uDimTint,
        dv[0] * k, dv[1] * k, dv[2] * k, typeof dv[3] === 'number' ? dv[3] : 0.52);
}

// THE PALETTE, as a texture. Three texels per segment - its own colour and the
// two half-bond colours element colouring supplies - so repainting the whole
// structure is one upload of a few kilobytes against a mesh that never moves.
let palTex = null;
let palW = 0;
let palH = 0;
let palScratch = null;
function setPalette(cols) {
    if (!gl || !cols) return;
    activeCacheEntry = null;
    const n = cols.length;
    const need = n * 3;
    const w = Math.min(4096, Math.max(1, need));
    const h = Math.ceil(need / w) || 1;
    const byteLen = w * h * 4;
    if (!palScratch || palScratch.length < byteLen) {
        palScratch = new Uint8Array(byteLen);
    }
    const data = palScratch.subarray(0, byteLen);
    data.fill(0);
    const put = (i, c) => {
        if (!c) return;
        data[i * 4] = c.r; data[i * 4 + 1] = c.g; data[i * 4 + 2] = c.b; data[i * 4 + 3] = 255;
    };
    const halves = cols.halves || null;
    for (let i = 0; i < n; i++) {
        put(i * 3, cols[i]);
        const hv = halves && halves[i];
        // absent halves fall back to the segment's own colour, so a face that
        // asks for one always reads something sensible
        put(i * 3 + 1, (hv && hv.a) || cols[i]);
        put(i * 3 + 2, (hv && hv.b) || cols[i]);
    }
    // Copy-on-write: never overwrite a palette texture still referenced by a cached mesh.
    if (palTex && isCachedHandle('glPalTex', palTex)) {
        palTex = trackGL(gl.createTexture());
        palW = 0; palH = 0;
    }
    gl.activeTexture(gl.TEXTURE1);
    gl.bindTexture(gl.TEXTURE_2D, palTex || (palTex = trackGL(gl.createTexture())));
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    gl.pixelStorei(gl.UNPACK_ALIGNMENT, 1);
    if (palW !== w || palH !== h) {
        palW = w; palH = h;
        gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA8, w, h, 0, gl.RGBA, gl.UNSIGNED_BYTE, data);
    } else {
        gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, 0, w, h, gl.RGBA, gl.UNSIGNED_BYTE, data);
    }
    gl.activeTexture(gl.TEXTURE0);
}

let showRibbon = true;
let showSticks = true;
function setVisible(o) {
    if (o.ribbon !== undefined) showRibbon = !!o.ribbon;
    if (o.sticks !== undefined) showSticks = !!o.sticks;
}

// THE VIEW SPAN, as it stands against the view span the mesh was captured under.
//
// The mesh is model-space Angstrom: the capture divided the renderer's view
// scale out and its centre off. Both of those move WITHOUT the geometry
// changing - Orient reframes on a selection by writing viewerState.center and
// viewerState.extent, and the fly-to writes them again every frame - so
// treating them as view parameters is not an optimisation, it is the only way
// the animation can run at all. A rebuild per frame is seconds on the
// structures this path exists for.
//
// viewScaleMul is the ratio of what the live view span fits to against what the
// captured one did - see spanFit - and viewShift is capCentre - liveCentre in
// model space. Both are 1 and zero for the lab, which has no renderer and
// never moves either.
let viewScaleMul = 1;
let viewShift = [0, 0, 0];
let currentModelCenter = [0, 0, 0];
let currentCapCentre = [0, 0, 0];

const _modelCenterScratch = [0, 0, 0];
function modelCenterInto(renderer, out) {
    const o = (renderer && renderer.objectsData && renderer.objectsData[renderer.currentObjectName]);
    if (o && o.center && o.center.length >= 3) {
        out[0] = o.center[0]; out[1] = o.center[1]; out[2] = o.center[2];
        return out;
    }
    if (renderer && renderer._computeViewCentre) {
        const c = renderer._computeViewCentre(o);
        if (c) { out[0] = c.x; out[1] = c.y; out[2] = c.z; return out; }
    }
    out[0] = 0; out[1] = 0; out[2] = 0;
    return out;
}
function modelCenterOf(renderer) {
    const a = [0, 0, 0];
    return modelCenterInto(renderer, a);
}

const _viewShiftScratch = [0, 0, 0];
function setViewTransform(mul, shift) {
    viewScaleMul = (typeof mul === 'number' && isFinite(mul) && mul > 0) ? mul : 1;
    if (shift) {
        _viewShiftScratch[0] = shift[0];
        _viewShiftScratch[1] = shift[1];
        _viewShiftScratch[2] = shift[2];
    } else {
        _viewShiftScratch[0] = 0; _viewShiftScratch[1] = 0; _viewShiftScratch[2] = 0;
    }
    viewShift = _viewShiftScratch;
}
// device pixels per Angstrom, the one number both draw passes scale by
// ...and NOT a separate zoom term any more: `viewScaleMul` is a ratio of
// half-spans and those carry the zoom, so dividing it out here as well would
// apply it twice.
const drawScale = () => (resident ? resident.scale * viewScaleMul : 1)
    * pixelRatio;
// The depth range travels with the shift: it is measured around the capture's
// centre, and a shift moves every z by the same amount.
const shiftZ = () => {
    const R = currentRot();
    return R[2][0] * viewShift[0] + R[2][1] * viewShift[1] + R[2][2] * viewShift[2];
};

// The clip slab, in view space, straight from the renderer. off = near <= far.
let clipNear = 0, clipFar = 0, clipFade = 0;
let clipPlaneCount = 0;
const clipPlanesArr = new Float32Array(16);
let clipPlanesMeta = [];
function setClipSlab(near, far, fade) {
    clipNear = (typeof near === 'number' && isFinite(near)) ? near : 0;
    clipFar = (typeof far === 'number' && isFinite(far)) ? far : 0;
    clipFade = (typeof fade === 'number' && isFinite(fade) && fade > 0) ? fade : 0;
}
function setClipPlanes(planesView) {
    if (!Array.isArray(planesView) || !planesView.length) {
        clipPlaneCount = 0;
        clipPlanesMeta = [];
        return;
    }
    const n = Math.min(4, planesView.length);
    clipPlaneCount = n;
    clipPlanesArr.fill(0);
    clipPlanesMeta = [];
    for (let i = 0; i < n; i++) {
        const p = planesView[i];
        const v = (p && p.v) ? p.v : p;
        clipPlanesArr[i * 4] = Number(v[0]) || 0;
        clipPlanesArr[i * 4 + 1] = Number(v[1]) || 0;
        clipPlanesArr[i * 4 + 2] = Number(v[2]) || 0;
        clipPlanesArr[i * 4 + 3] = Number(v[3]) || 0;
        clipPlanesMeta.push({
            v: [clipPlanesArr[i * 4], clipPlanesArr[i * 4 + 1], clipPlanesArr[i * 4 + 2], clipPlanesArr[i * 4 + 3]],
            cap: p && p.cap !== undefined ? p.cap : 'planar',
            capColor: p && p.capColor !== undefined ? p.capColor : null,
        });
    }
}
// ...and onto whichever program is about to draw.
function uploadClip(prog, clipScale) {
    const cl = getCommonULocs(prog);
    setU1f(prog, 0, cl.uClipNear, clipNear);
    setU1f(prog, 1, cl.uClipFar, clipFar);
    setU1f(prog, 2, cl.uClipFade, clipFade);
    if (cl.uClipPlaneCount !== null) setU1i(prog, 64, cl.uClipPlaneCount, clipPlaneCount);
    if (clipPlaneCount > 0) {
        if (cl.uClipPlanes !== null) gl.uniform4fv(cl.uClipPlanes, clipPlanesArr);
        if (cl.uClipView !== null) {
            const sc = (typeof clipScale === 'number' && clipScale > 0) ? clipScale : drawScale();
            setU4f(prog, 65, cl.uClipView, activeW, activeH, sc, isPersp() ? focalLength() : 0);
        }
    }
}

let viewZoom = 1;
let capturing = false;
const currentZoom = () => (capturing ? 1 : viewZoom);
function setZoom(z) { viewZoom = Math.max(0.15, Math.min(12, z)); }
// The lab's slider has a range; the app's zoom does not, and clamping it would
// silently disagree with the 2D path at either end.
function setZoomExact(z) { viewZoom = (typeof z === 'number' && z > 0) ? z : 1; }
function zoomBy(f) { setZoom(viewZoom * f); }

// THE KEY LIGHT, used to decide which way a stick's Newell normal should point.
// It was written out inside buildMeshPart's per-face loop, so the array and its
// length were built again for every face in the build.
const LIT_L = [-0.45, 0.6, 0.75];
const LIT_LM = len3(LIT_L[0], LIT_L[1], LIT_L[2]);

// Build the resident buffer once: model-space corners, a model-space face
// normal, and the face's base colour. Shading happens in the shader from then on.

/**
 * ONE HALF OF A MESH: faces in, the arrays a draw needs out. No GL, no
 * globals - which is what lets it be called twice and one of the two answers
 * kept. See makeResident below for why there are two halves at all.
 */
/**
 * @param {boolean} [rowsUnused] this part's 48-float instance rows will not be
 *   drawn - the station buffer supplies them - so the five shading vectors and
 *   the row emit are skipped and the fill comes back empty. See makeResident
 *   for the test that decides it and stationRowsFromFaces for what the station
 *   table reads instead.
 */
let _bmM = new Float64Array(0);
let _bmHasM = new Uint8Array(0);
let _bmH = new Uint32Array(0);
let _bmHasH = new Uint8Array(0);
let _bmNLen = new Float64Array(0);
let _bmGHead = new Int32Array(0);
let _bmGTail = new Int32Array(0);
let _bmEF = new Float32Array(0);
let _bmECol = new Uint32Array(0);
let _bmEIn = new Int32Array(0);
let _bmEHi = new Uint32Array(0);
let _bmENext = new Int32Array(0);
let _bmEmKey = new Uint32Array(0);
let _bmEmVal = new Int32Array(0);
let _bmFsKeyA = new Uint32Array(0);
let _bmFsKeyB = new Uint32Array(0);
let _bmFsVal = new Int32Array(0);
let _bmGhLo = new Uint32Array(0);
let _bmGhHi = new Uint32Array(0);
let _bmGhFi = new Uint32Array(0);
let _bmWeldCands = new Int32Array(0);
let _rcM = new Float64Array(0);
let _rcH = new Uint32Array(0);
let _rcN = new Float64Array(0);
let _rcT = new Float64Array(0);
let _rcW = new Float64Array(0);
let _rcGhMeta = new Int32Array(0);
let _rcNOct = new Int32Array(0);
let _rcNNOct = new Int32Array(0);
let _rcWPOct = new Int32Array(0);
let _rcWNOct = new Int32Array(0);
let _rcTOct = new Int32Array(0);
let _rcCapInterior = new Uint8Array(0);
let _rcCapNrm = new Float64Array(0);

const _gpuRibCap = {
    stCount: 0,
    stCap: 4096,
    stRot: new Float64Array(4096 * 12),
    stFr: new Float64Array(4096 * 9),
    stDots: new Float64Array(4096 * 6),
    stThin: new Uint8Array(4096),
    pieceCount: 0,
    pieceCap: 2048,
    pI: new Int32Array(2048 * 8),
    pC: new Float32Array(2048 * 9),
    faceCount: 0,
    capCount: 0,
    stepQuadCount: 0,
    reset(est) {
        this.stCount = 0;
        this.pieceCount = 0;
        this.faceCount = 0;
        this.capCount = 0;
        this.stepQuadCount = 0;
        if (est > this.stCap) this.reserve(est);
    },
    reserve(need) {
        if (need <= this.stCap) return;
        let cap = this.stCap;
        while (cap < need) cap *= 2;
        const base = this.stCount;
        const r2 = new Float64Array(cap * 12); if (base) r2.set(this.stRot.subarray(0, base * 12)); this.stRot = r2;
        const f2 = new Float64Array(cap * 9); if (base) f2.set(this.stFr.subarray(0, base * 9)); this.stFr = f2;
        const d2 = new Float64Array(cap * 6); if (base) d2.set(this.stDots.subarray(0, base * 6)); this.stDots = d2;
        const t2 = new Uint8Array(cap); if (base) t2.set(this.stThin.subarray(0, base)); this.stThin = t2;
        this.stCap = cap;
    },
    pushStations(rot, fr, dots, thin, n) {
        const base = this.stCount;
        const need = base + n;
        if (need > this.stCap) this.reserve(need);
        this.stRot.set(rot.subarray(0, n * 12), base * 12);
        this.stFr.set(fr.subarray(0, n * 9), base * 9);
        this.stDots.set(dots.subarray(0, n * 6), base * 6);
        this.stThin.set(thin.subarray(0, n), base);
        this.stCount = need;
        return base;
    },
    pushPiece(stAbs0, ns, res, palSlot, palInk, seamAbs, a0, flags, r, g, b, kAvg, oB, oLb, oT, oN, oLn) {
        const p = this.pieceCount;
        if (p >= this.pieceCap) {
            const cap = this.pieceCap * 2;
            const pi2 = new Int32Array(cap * 8); pi2.set(this.pI.subarray(0, p * 8)); this.pI = pi2;
            const pc2 = new Float32Array(cap * 9); pc2.set(this.pC.subarray(0, p * 9)); this.pC = pc2;
            this.pieceCap = cap;
        }
        const ib = p * 8;
        this.pI[ib] = stAbs0; this.pI[ib + 1] = ns; this.pI[ib + 2] = res;
        this.pI[ib + 3] = palSlot; this.pI[ib + 4] = palInk; this.pI[ib + 5] = seamAbs;
        this.pI[ib + 6] = a0; this.pI[ib + 7] = flags;
        const cb = p * 9;
        this.pC[cb] = r; this.pC[cb + 1] = g; this.pC[cb + 2] = b;
        this.pC[cb + 3] = kAvg; this.pC[cb + 4] = oB; this.pC[cb + 5] = oLb;
        this.pC[cb + 6] = oT; this.pC[cb + 7] = oN; this.pC[cb + 8] = oLn;
        this.pieceCount = p + 1;
        this.faceCount += (flags & 1) + ((flags >> 1) & 1) + (ns - 1) * 4;
        this.capCount += (flags & 1) + ((flags >> 1) & 1);
        if (seamAbs >= 0) this.stepQuadCount++;
    }
};

function _bmPow2(n, minPow) {
    let p = minPow || 1024;
    while (p < n) p <<= 1;
    return p;
}

function _ribbonHashFromM(M, faces, hdrHash) {
    let kh = hdrHash >>> 0;
    for (let fi = 0; fi < faces.length; fi++) {
        const f = faces[fi];
        const mb = fi * 12;
        kh = (Math.imul(kh, 31) + ((M[mb] * 64) | 0)) | 0;
        kh = (Math.imul(kh, 31) + ((M[mb + 1] * 64) | 0)) | 0;
        kh = (Math.imul(kh, 31) + ((M[mb + 2] * 64) | 0)) | 0;
        kh = (Math.imul(kh, 31) + ((M[mb + 6] * 64) | 0)) | 0;
        kh = (Math.imul(kh, 31) + ((M[mb + 7] * 64) | 0)) | 0;
        kh = (Math.imul(kh, 31) + (f.c ? (f.c.r | 0) : 0)) | 0;
        kh = (Math.imul(kh, 31) + ((f.res || 0) | 0)) | 0;
        kh = (Math.imul(kh, 31) + (f.two ? 1 : 0)) | 0;
    }
    return kh >>> 0;
}

function _ribHashFromCollector(col, scale, hdrHash) {
    const nF = col.faceCount;
    if (!nF) return hdrHash >>> 0;
    const VR = currentRot();
    const inv = matT(VR);
    const i00 = inv[0][0], i01 = inv[0][1], i02 = inv[0][2];
    const i10 = inv[1][0], i11 = inv[1][1], i12 = inv[1][2];
    const i20 = inv[2][0], i21 = inv[2][1], i22 = inv[2][2];
    const dMx = currentCapCentre[0] - currentModelCenter[0];
    const dMy = currentCapCentre[1] - currentModelCenter[1];
    const dMz = currentCapCentre[2] - currentModelCenter[2];
    const stCount = col.stCount;
    const stRot = col.stRot;
    if (_rcM.length < stCount * 12) _rcM = new Float64Array(stCount * 12);
    const M = _rcM;
    for (let s = 0; s < stCount; s++) {
        const rb = s * 12;
        for (let c = 0; c < 4; c++) {
            const o = rb + c * 3;
            const x = stRot[o], y = stRot[o + 1], z = stRot[o + 2];
            M[o] = i00 * x + i01 * y + i02 * z + dMx;
            M[o + 1] = i10 * x + i11 * y + i12 * z + dMy;
            M[o + 2] = i20 * x + i21 * y + i22 * z + dMz;
        }
    }
    const rich = !!(defaultParams && defaultParams().rich);
    let h = hdrHash >>> 0;
    const pI = col.pI, pC = col.pC, nP = col.pieceCount;
    const mixPts = (o0, o2, r, res) => {
        h = (Math.imul(h, 31) + ((M[o0] * 64) | 0)) | 0;
        h = (Math.imul(h, 31) + ((M[o0 + 1] * 64) | 0)) | 0;
        h = (Math.imul(h, 31) + ((M[o0 + 2] * 64) | 0)) | 0;
        h = (Math.imul(h, 31) + ((M[o2] * 64) | 0)) | 0;
        h = (Math.imul(h, 31) + ((M[o2 + 1] * 64) | 0)) | 0;
        h = (Math.imul(h, 31) + (r | 0)) | 0;
        h = (Math.imul(h, 31) + (res | 0)) | 0;
        h = (Math.imul(h, 31) + 0) | 0;
    };
    for (let p = 0; p < nP; p++) {
        const ib = p * 8, cb = p * 9;
        const st0 = pI[ib], ns = pI[ib + 1], res = pI[ib + 2], flags = pI[ib + 7];
        const r = pC[cb];
        const pSS = (flags >> 6) & 3;
        const capR = (rich && pSS === 2) ? 244 : r;
        if (flags & 1) mixPts(st0 * 12, st0 * 12 + 9, capR, res);
        if (flags & 2) { const se = (st0 + ns - 1) * 12; mixPts(se, se + 9, capR, res); }
        const sideR = (rich && pSS === 2) ? 244 : r;
        for (let k = 0; k + 1 < ns; k++) {
            const sA = (st0 + k) * 12, sB = sA + 12;
            mixPts(sA, sB + 6, r, res);
            mixPts(sA + 3, sB + 9, r, res);
            mixPts(sA, sB + 3, sideR, res);
            mixPts(sA + 6, sB + 9, sideR, res);
        }
    }
    return h >>> 0;
}

const _RC_E_F = 12, _RC_E_I = 6, _RC_E_RES = 5;
const _RC_EB_NOINK = 2, _RC_EB_FULL = 8, _RC_EB_SEAM = 16, _RC_EB_OUTER = 32;
const _RC_EB_COL = 64, _RC_EB_N0 = 128, _RC_EB_N1 = 256, _RC_EB_CROSS = 512, _RC_EB_ALONG = 1024;
let _bmRcEmKV = new Int32Array(0);
let _rc_retain = false;
let _rc_gCap = 0, _rc_gN = 0, _rc_eCap = 0, _rc_eN = 0, _rc_emCap = 0, _rc_emMask = 0;
let _rc_pRes = 0, _rc_pPal = -1;
let _rc_gHead = null, _rc_gTail = null, _rc_emKV = null;
let _rc_eF = null, _rc_eCol = null, _rc_eIn = null, _rc_eHi = null, _rc_eNext = null;
let _rc_ghCap = 0, _rc_ghN = 0, _rc_ghLo = null, _rc_ghHi = null, _rc_ghFi = null, _rc_ghMeta = null;

function _rcEmGrow() {
    const oldKV = _rc_emKV, oldCap2 = _rc_emCap * 2;
    const nCap = _rc_emCap * 2;
    const nCap2 = nCap * 2;
    const mask2 = nCap2 - 2;
    _rc_emCap = nCap;
    _rc_emMask = mask2;
    const nkv = _bmRcEmKV.length >= nCap2 ? _bmRcEmKV : new Int32Array(nCap2);
    if (_rc_retain && nCap <= 262144) _bmRcEmKV = nkv;
    nkv.fill(-1, 0, nCap2);
    for (let i = 0; i < oldCap2; i += 2) {
        const v = oldKV[i + 1];
        if (v < 0) continue;
        const k = oldKV[i];
        let s = (Math.imul(k >>> 0, 2654435761) << 1) & mask2;
        while (nkv[s + 1] >= 0) s = (s + 2) & mask2;
        nkv[s] = k; nkv[s + 1] = v;
    }
    _rc_emKV = nkv;
}
function _rcGGrow() {
    if (typeof window !== 'undefined') window.__gGrow = (window.__gGrow || 0) + 1;
    const oldN = _rc_gN > 0 ? _rc_gN - 1 : 0;
    while (_rc_gCap < _rc_gN) _rc_gCap *= 2;
    if (_rc_gHead.length >= _rc_gCap && _rc_gTail.length >= _rc_gCap) return;
    const h2 = new Int32Array(_rc_gCap); h2.set(_rc_gHead.subarray(0, oldN)); _rc_gHead = h2;
    const t2 = new Int32Array(_rc_gCap); t2.set(_rc_gTail.subarray(0, oldN)); _rc_gTail = t2;
    if (_rc_retain && _rc_gCap <= 262144) { _bmGHead = h2; _bmGTail = t2; }
}
function _rcEGrow() {
    if (typeof window !== 'undefined') window.__eGrow = (window.__eGrow || 0) + 1;
    const oldN = _rc_eN > 0 ? _rc_eN - 1 : 0;
    while (_rc_eCap < _rc_eN) _rc_eCap *= 2;
    const f2 = new Float32Array(_rc_eCap * _RC_E_F); f2.set(_rc_eF.subarray(0, oldN * _RC_E_F)); _rc_eF = f2;
    const c2 = new Uint32Array(_rc_eCap); c2.set(_rc_eCol.subarray(0, oldN)); _rc_eCol = c2;
    const i2 = new Int32Array(_rc_eCap * _RC_E_I); i2.set(_rc_eIn.subarray(0, oldN * _RC_E_I)); _rc_eIn = i2;
    const h2 = new Uint32Array(_rc_eCap); h2.set(_rc_eHi.subarray(0, oldN)); _rc_eHi = h2;
    const n2 = new Int32Array(_rc_eCap); n2.set(_rc_eNext.subarray(0, oldN)); _rc_eNext = n2;
    if (_rc_retain && _rc_eCap <= 262144) { _bmEF = f2; _bmECol = c2; _bmEIn = i2; _bmEHi = h2; _bmENext = n2; }
}
function _rcGhGrow(need) {
    const n = _rc_ghN;
    const nc = Math.max(_rc_ghCap * 2, n + (need || 64));
    _rc_ghCap = nc;
    const l2 = new Uint32Array(nc); l2.set(_rc_ghLo.subarray(0, n)); _rc_ghLo = l2;
    const h2 = new Uint32Array(nc); h2.set(_rc_ghHi.subarray(0, n)); _rc_ghHi = h2;
    const f2 = new Uint32Array(nc); f2.set(_rc_ghFi.subarray(0, n)); _rc_ghFi = f2;
    const m2 = new Int32Array(nc); m2.set(_rc_ghMeta.subarray(0, n)); _rc_ghMeta = m2;
    if (_rc_retain) { _bmGhLo = l2; _bmGhHi = h2; _bmGhFi = f2; _rcGhMeta = m2; }
}
function _rcPushGhost(lo, other, p, meta) {
    const n = _rc_ghN;
    if (n >= _rc_ghCap) _rcGhGrow(64);
    _rc_ghLo[n] = lo;
    _rc_ghHi[n] = other;
    _rc_ghFi[n] = p;
    _rc_ghMeta[n] = meta;
    _rc_ghN = n + 1;
}
function _rcPushGhostInline(lo, other, ax, ay, az, bx, by, bz, inx, iny, inz, addBits) {
    const emKV = _rc_emKV, mask2 = _rc_emMask;
    const loI32 = lo | 0;
    let slot = (Math.imul(lo, 2654435761) << 1) & mask2;
    let g = emKV[slot + 1];
    while (g >= 0 && emKV[slot] !== loI32) {
        slot = (slot + 2) & mask2;
        g = emKV[slot + 1];
    }
    if (g < 0) {
        g = _rc_gN++;
        if (_rc_gN > _rc_gCap) _rcGGrow();
        _rc_gHead[g] = -1; _rc_gTail[g] = -1;
        emKV[slot] = loI32; emKV[slot + 1] = g;
        if (_rc_gN * 2 >= _rc_emCap) _rcEmGrow();
    }
    const gHead = _rc_gHead, eHi = _rc_eHi, eNext = _rc_eNext;
    let e = -1;
    for (let x = gHead[g]; x >= 0; x = eNext[x]) {
        if (eHi[x] === other) { e = x; break; }
    }
    if (e < 0) {
        e = _rc_eN++;
        if (_rc_eN > _rc_eCap) _rcEGrow();
        const f0 = e * _RC_E_F, i0 = e * _RC_E_I;
        const eF = _rc_eF, eIn = _rc_eIn;
        eF[f0] = ax; eF[f0 + 1] = ay; eF[f0 + 2] = az;
        eF[f0 + 3] = bx; eF[f0 + 4] = by; eF[f0 + 5] = bz;
        eF[f0 + 6] = inx; eF[f0 + 7] = iny; eF[f0 + 8] = inz;
        eIn[i0] = 0; eIn[i0 + 1] = 1; eIn[i0 + 2] = 1;
        eIn[i0 + 3] = _rc_pPal >= 0 ? _rc_pPal : -1;
        eIn[i0 + 4] = addBits | _RC_EB_N0;
        eIn[i0 + _RC_E_RES] = _rc_pRes;
        _rc_eHi[e] = other; _rc_eNext[e] = -1;
        const tail = _rc_gTail[g];
        if (tail < 0) _rc_gHead[g] = e; else _rc_eNext[tail] = e;
        _rc_gTail[g] = e;
        return e;
    }
    const eb = e * _RC_E_I, ef = e * _RC_E_F;
    const eIn = _rc_eIn, eF = _rc_eF;
    let bits = eIn[eb + 4] | addBits;
    if (eIn[eb + 3] < 0 && _rc_pPal >= 0) eIn[eb + 3] = _rc_pPal;
    eIn[eb + 1]++;
    const nc = eIn[eb + 2];
    if (nc === 0) {
        eF[ef + 6] = inx; eF[ef + 7] = iny; eF[ef + 8] = inz;
        bits |= _RC_EB_N0; eIn[eb + 2] = 1;
    } else if (nc === 1) {
        eF[ef + 9] = inx; eF[ef + 10] = iny; eF[ef + 11] = inz;
        bits |= _RC_EB_N1; eIn[eb + 2] = 2;
    }
    eIn[eb + 4] = bits;
    return e;
}
function _rcPushEdge(lo, other, ax, ay, az, bx, by, bz, inx, iny, inz, addBits, colW) {
    const emKV = _rc_emKV, mask2 = _rc_emMask;
    const loI32 = lo | 0;
    let slot = (Math.imul(lo, 2654435761) << 1) & mask2;
    let g = emKV[slot + 1];
    while (g >= 0 && emKV[slot] !== loI32) {
        slot = (slot + 2) & mask2;
        g = emKV[slot + 1];
    }
    if (g < 0) {
        g = _rc_gN++;
        if (_rc_gN > _rc_gCap) _rcGGrow();
        _rc_gHead[g] = -1; _rc_gTail[g] = -1;
        emKV[slot] = loI32; emKV[slot + 1] = g;
        if (_rc_gN * 2 >= _rc_emCap) _rcEmGrow();
    }
    const gHead = _rc_gHead, eHi = _rc_eHi, eNext = _rc_eNext;
    let e = -1;
    for (let x = gHead[g]; x >= 0; x = eNext[x]) {
        if (eHi[x] === other) { e = x; break; }
    }
    if (e < 0) {
        e = _rc_eN++;
        if (_rc_eN > _rc_eCap) _rcEGrow();
        const f0 = e * _RC_E_F, i0 = e * _RC_E_I;
        const eF = _rc_eF, eIn = _rc_eIn;
        eF[f0] = ax; eF[f0 + 1] = ay; eF[f0 + 2] = az;
        eF[f0 + 3] = bx; eF[f0 + 4] = by; eF[f0 + 5] = bz;
        eF[f0 + 6] = inx; eF[f0 + 7] = iny; eF[f0 + 8] = inz;
        eIn[i0] = 1; eIn[i0 + 1] = 1; eIn[i0 + 2] = 1;
        eIn[i0 + 3] = _rc_pPal >= 0 ? _rc_pPal : -1;
        eIn[i0 + 4] = addBits | _RC_EB_COL | _RC_EB_N0;
        eIn[i0 + _RC_E_RES] = _rc_pRes;
        _rc_eCol[e] = colW;
        _rc_eHi[e] = other; _rc_eNext[e] = -1;
        const tail = _rc_gTail[g];
        if (tail < 0) _rc_gHead[g] = e; else _rc_eNext[tail] = e;
        _rc_gTail[g] = e;
        return e;
    }
    const eb = e * _RC_E_I, ef = e * _RC_E_F;
    const eIn = _rc_eIn, eF = _rc_eF;
    let bits = eIn[eb + 4] | addBits;
    eIn[eb]++;
    if (eIn[eb + 3] < 0 && _rc_pPal >= 0) eIn[eb + 3] = _rc_pPal;
    if (!(bits & _RC_EB_COL)) {
        bits |= _RC_EB_COL;
        _rc_eCol[e] = colW;
    }
    eIn[eb + 1]++;
    const nc = eIn[eb + 2];
    if (nc === 0) {
        eF[ef + 6] = inx; eF[ef + 7] = iny; eF[ef + 8] = inz;
        bits |= _RC_EB_N0;
        eIn[eb + 2] = 1;
    } else if (nc === 1) {
        eF[ef + 9] = inx; eF[ef + 10] = iny; eF[ef + 11] = inz;
        bits |= _RC_EB_N1;
        eIn[eb + 2] = 2;
    }
    eIn[eb + 4] = bits;
    return e;
}
function _rcPushEdgePair(lo, other, ax, ay, az, bx, by, bz, n0x, n0y, n0z, n1x, n1y, n1z, addBits, colW) {
    const emKV = _rc_emKV, mask2 = _rc_emMask;
    const loI32 = lo | 0;
    let slot = (Math.imul(lo, 2654435761) << 1) & mask2;
    let g = emKV[slot + 1];
    while (g >= 0 && emKV[slot] !== loI32) {
        slot = (slot + 2) & mask2;
        g = emKV[slot + 1];
    }
    if (g < 0) {
        g = _rc_gN++;
        if (_rc_gN > _rc_gCap) _rcGGrow();
        _rc_gHead[g] = -1; _rc_gTail[g] = -1;
        emKV[slot] = loI32; emKV[slot + 1] = g;
        if (_rc_gN * 2 >= _rc_emCap) _rcEmGrow();
    }
    const gHead = _rc_gHead, eHi = _rc_eHi, eNext = _rc_eNext;
    let e = -1;
    for (let x = gHead[g]; x >= 0; x = eNext[x]) {
        if (eHi[x] === other) { e = x; break; }
    }
    if (e < 0) {
        e = _rc_eN++;
        if (_rc_eN > _rc_eCap) _rcEGrow();
        const f0 = e * _RC_E_F, i0 = e * _RC_E_I;
        const eF = _rc_eF, eIn = _rc_eIn;
        eF[f0] = ax; eF[f0 + 1] = ay; eF[f0 + 2] = az;
        eF[f0 + 3] = bx; eF[f0 + 4] = by; eF[f0 + 5] = bz;
        eF[f0 + 6] = n0x; eF[f0 + 7] = n0y; eF[f0 + 8] = n0z;
        eF[f0 + 9] = n1x; eF[f0 + 10] = n1y; eF[f0 + 11] = n1z;
        eIn[i0] = 2; eIn[i0 + 1] = 2; eIn[i0 + 2] = 2;
        eIn[i0 + 3] = _rc_pPal >= 0 ? _rc_pPal : -1;
        eIn[i0 + 4] = addBits | _RC_EB_COL | _RC_EB_N0 | _RC_EB_N1;
        eIn[i0 + _RC_E_RES] = _rc_pRes;
        _rc_eCol[e] = colW;
        _rc_eHi[e] = other; _rc_eNext[e] = -1;
        const tail = _rc_gTail[g];
        if (tail < 0) _rc_gHead[g] = e; else _rc_eNext[tail] = e;
        _rc_gTail[g] = e;
        return e;
    }
    const eb = e * _RC_E_I, ef = e * _RC_E_F;
    const eIn = _rc_eIn, eF = _rc_eF;
    let bits = eIn[eb + 4] | addBits;
    eIn[eb] += 2;
    if (eIn[eb + 3] < 0 && _rc_pPal >= 0) eIn[eb + 3] = _rc_pPal;
    if (!(bits & _RC_EB_COL)) {
        bits |= _RC_EB_COL;
        _rc_eCol[e] = colW;
    }
    eIn[eb + 1] += 2;
    const nc = eIn[eb + 2];
    if (nc === 0) {
        eF[ef + 6] = n0x; eF[ef + 7] = n0y; eF[ef + 8] = n0z;
        eF[ef + 9] = n1x; eF[ef + 10] = n1y; eF[ef + 11] = n1z;
        bits |= _RC_EB_N0 | _RC_EB_N1;
        eIn[eb + 2] = 2;
    } else if (nc === 1) {
        eF[ef + 9] = n0x; eF[ef + 10] = n0y; eF[ef + 11] = n0z;
        bits |= _RC_EB_N1;
        eIn[eb + 2] = 2;
    }
    eIn[eb + 4] = bits;
    return e;
}

function _rcUnprojectStations(col, i00, i01, i02, i10, i11, i12, i20, i21, i22, dMx, dMy, dMz, wantOutline, hashQ) {
    const stCount = col.stCount;
    if (_rcM.length < stCount * 12) _rcM = new Float64Array(stCount * 12);
    if (_rcN.length < stCount * 3) _rcN = new Float64Array(stCount * 3);
    if (_rcT.length < stCount * 3) _rcT = new Float64Array(stCount * 3);
    if (_rcW.length < stCount * 3) _rcW = new Float64Array(stCount * 3);
    if (_rcNOct.length < stCount) {
        _rcNOct = new Int32Array(stCount);
        _rcNNOct = new Int32Array(stCount);
        _rcWPOct = new Int32Array(stCount);
        _rcWNOct = new Int32Array(stCount);
        _rcTOct = new Int32Array(stCount);
    }
    if (wantOutline && _rcH.length < stCount * 4) _rcH = new Uint32Array(stCount * 4);
    const stM = _rcM, stN = _rcN, stT = _rcT, stW = _rcW, stH = _rcH;
    const stNOct = _rcNOct, stNNOct = _rcNNOct, stWPOct = _rcWPOct, stWNOct = _rcWNOct, stTOct = _rcTOct;
    const stRot = col.stRot, stFr = col.stFr;

    let rad2 = 0;
    for (let s = 0; s < stCount; s++) {
        const rb = s * 12, hb = s * 4;
        let rx = stRot[rb], ry = stRot[rb + 1], rz = stRot[rb + 2];
        let mx = i00 * rx + i01 * ry + i02 * rz + dMx;
        let my = i10 * rx + i11 * ry + i12 * rz + dMy;
        let mz = i20 * rx + i21 * ry + i22 * rz + dMz;
        stM[rb] = mx; stM[rb + 1] = my; stM[rb + 2] = mz;
        let d = mx * mx + my * my + mz * mz;
        if (d > rad2) rad2 = d;
        if (wantOutline) stH[hb] = (Math.imul(Math.round(mx * hashQ), 73856093) ^ Math.imul(Math.round(my * hashQ), 19349663) ^ Math.imul(Math.round(mz * hashQ), 83492791)) >>> 0;

        rx = stRot[rb + 3]; ry = stRot[rb + 4]; rz = stRot[rb + 5];
        mx = i00 * rx + i01 * ry + i02 * rz + dMx;
        my = i10 * rx + i11 * ry + i12 * rz + dMy;
        mz = i20 * rx + i21 * ry + i22 * rz + dMz;
        stM[rb + 3] = mx; stM[rb + 4] = my; stM[rb + 5] = mz;
        d = mx * mx + my * my + mz * mz;
        if (d > rad2) rad2 = d;
        if (wantOutline) stH[hb + 1] = (Math.imul(Math.round(mx * hashQ), 73856093) ^ Math.imul(Math.round(my * hashQ), 19349663) ^ Math.imul(Math.round(mz * hashQ), 83492791)) >>> 0;

        rx = stRot[rb + 6]; ry = stRot[rb + 7]; rz = stRot[rb + 8];
        mx = i00 * rx + i01 * ry + i02 * rz + dMx;
        my = i10 * rx + i11 * ry + i12 * rz + dMy;
        mz = i20 * rx + i21 * ry + i22 * rz + dMz;
        stM[rb + 6] = mx; stM[rb + 7] = my; stM[rb + 8] = mz;
        d = mx * mx + my * my + mz * mz;
        if (d > rad2) rad2 = d;
        if (wantOutline) stH[hb + 2] = (Math.imul(Math.round(mx * hashQ), 73856093) ^ Math.imul(Math.round(my * hashQ), 19349663) ^ Math.imul(Math.round(mz * hashQ), 83492791)) >>> 0;

        rx = stRot[rb + 9]; ry = stRot[rb + 10]; rz = stRot[rb + 11];
        mx = i00 * rx + i01 * ry + i02 * rz + dMx;
        my = i10 * rx + i11 * ry + i12 * rz + dMy;
        mz = i20 * rx + i21 * ry + i22 * rz + dMz;
        stM[rb + 9] = mx; stM[rb + 10] = my; stM[rb + 11] = mz;
        d = mx * mx + my * my + mz * mz;
        if (d > rad2) rad2 = d;
        if (wantOutline) stH[hb + 3] = (Math.imul(Math.round(mx * hashQ), 73856093) ^ Math.imul(Math.round(my * hashQ), 19349663) ^ Math.imul(Math.round(mz * hashQ), 83492791)) >>> 0;

        const fb = s * 9, ob = s * 3;
        const ubx = stFr[fb], uby = stFr[fb + 1], ubz = stFr[fb + 2];
        const nx0 = i00 * ubx + i01 * uby + i02 * ubz;
        const ny0 = i10 * ubx + i11 * uby + i12 * ubz;
        const nz0 = i20 * ubx + i21 * uby + i22 * ubz;
        const nl0 = 1 / (Math.sqrt(nx0 * nx0 + ny0 * ny0 + nz0 * nz0) || 1);
        const snx = nx0 * nl0, sny = ny0 * nl0, snz = nz0 * nl0;
        stN[ob] = snx; stN[ob + 1] = sny; stN[ob + 2] = snz;
        _octPackPosNeg(snx, sny, snz, stNOct, stNNOct, s);

        const tvx = stFr[fb + 6], tvy = stFr[fb + 7], tvz = stFr[fb + 8];
        const tx0 = i00 * tvx + i01 * tvy + i02 * tvz;
        const ty0 = i10 * tvx + i11 * tvy + i12 * tvz;
        const tz0 = i20 * tvx + i21 * tvy + i22 * tvz;
        const tl0 = 1 / (Math.sqrt(tx0 * tx0 + ty0 * ty0 + tz0 * tz0) || 1);
        const stx = tx0 * tl0, sty = ty0 * tl0, stz = tz0 * tl0;
        stT[ob] = stx; stT[ob + 1] = sty; stT[ob + 2] = stz;
        stTOct[s] = _octPack(stx, sty, stz);

        const wax = stFr[fb + 3], way = stFr[fb + 4], waz = stFr[fb + 5];
        const wx0 = i00 * wax + i01 * way + i02 * waz;
        const wy0 = i10 * wax + i11 * way + i12 * waz;
        const wz0 = i20 * wax + i21 * way + i22 * waz;
        const wl0 = -1 / (Math.sqrt(wx0 * wx0 + wy0 * wy0 + wz0 * wz0) || 1);
        const swx = wx0 * wl0, swy = wy0 * wl0, swz = wz0 * wl0;
        stW[ob] = swx; stW[ob + 1] = swy; stW[ob + 2] = swz;
        _octPackPosNeg(swx, swy, swz, stWPOct, stWNOct, s);
    }
    return Math.sqrt(rad2);
}

function _rcPrecomputeCaps(col, vr00, vr01, vr02, vr10, vr11, vr12, vr20, vr21, vr22, persp0, fl0, retainScratch) {
    const nCaps = col.capCount;
    if (nCaps > _rcCapInterior.length) {
        _rcCapInterior = new Uint8Array(Math.max(64, nCaps));
        _rcCapNrm = new Float64Array(Math.max(64, nCaps) * 4);
    }
    const capInt = _rcCapInterior;
    const capNrm = _rcCapNrm;
    capInt.fill(0, 0, nCaps);
    let fsVal = null, fsKeyA = null, fsKeyB = null, fsMask = 0;
    if (nCaps > 1) {
        const fsCap = _bmPow2(nCaps * 2, 64);
        fsMask = fsCap - 1;
        fsKeyA = _bmFsKeyA.length >= fsCap ? _bmFsKeyA : new Uint32Array(fsCap);
        fsKeyB = _bmFsKeyB.length >= fsCap ? _bmFsKeyB : new Uint32Array(fsCap);
        fsVal = _bmFsVal.length >= fsCap ? _bmFsVal : new Int32Array(fsCap);
        if (retainScratch && fsCap <= 262144) {
            if (fsKeyA !== _bmFsKeyA) _bmFsKeyA = fsKeyA;
            if (fsKeyB !== _bmFsKeyB) _bmFsKeyB = fsKeyB;
            if (fsVal !== _bmFsVal) _bmFsVal = fsVal;
        }
        fsVal.fill(-1, 0, fsCap);
    }
    const nPieces = col.pieceCount, pI = col.pI;
    const stM = _rcM, stH = _rcH, stDots = col.stDots;
    let cIdx = 0;
    for (let p = 0; p < nPieces; p++) {
        const ib = p * 8, flags = pI[ib + 7];
        if (!(flags & 3)) continue;
        const st0 = pI[ib], ns = pI[ib + 1];
        for (let which = 0; which < 2; which++) {
            if (!(flags & (1 << which))) continue;
            const sc = (which === 0 ? st0 : (st0 + ns - 1));
            const mb = sc * 12;
            const x0 = stM[mb], y0 = stM[mb + 1], z0 = stM[mb + 2];
            const x1 = stM[mb + 3], y1 = stM[mb + 4], z1 = stM[mb + 5];
            const x2 = stM[mb + 9], y2 = stM[mb + 10], z2 = stM[mb + 11];
            const x3 = stM[mb + 6], y3 = stM[mb + 7], z3 = stM[mb + 8];
            let cnx = (y0 - y1) * (z0 + z1) + (y1 - y2) * (z1 + z2) + (y2 - y3) * (z2 + z3) + (y3 - y0) * (z3 + z0);
            let cny = (z0 - z1) * (x0 + x1) + (z1 - z2) * (x1 + x2) + (z2 - z3) * (x2 + x3) + (z3 - z0) * (x3 + x0);
            let cnz = (x0 - x1) * (y0 + y1) + (x1 - x2) * (y1 + y2) + (x2 - x3) * (y2 + y3) + (x3 - x0) * (y3 + y0);
            const nl = Math.sqrt(cnx * cnx + cny * cny + cnz * cnz);
            const nlInv = 1 / (nl || 1);
            cnx *= nlInv; cny *= nlInv; cnz *= nlInv;
            const vx0 = vr00 * x0 + vr01 * y0 + vr02 * z0;
            const vy0 = vr10 * x0 + vr11 * y0 + vr12 * z0;
            const vz0 = vr20 * x0 + vr21 * y0 + vr22 * z0;
            const rnx = vr00 * cnx + vr01 * cny + vr02 * cnz;
            const rny = vr10 * cnx + vr11 * cny + vr12 * cnz;
            const rnz = vr20 * cnx + vr21 * cny + vr22 * cnz;
            let vdx = 0, vdy = 0, vdz = 1;
            if (persp0) {
                const dvx = -vx0, dvy = -vy0, dvz = fl0 - vz0;
                const vm = Math.sqrt(dvx * dvx + dvy * dvy + dvz * dvz) || 1;
                vdx = dvx / vm; vdy = dvy / vm; vdz = dvz / vm;
            }
            const nlDot = which === 0 ? -stDots[sc * 6 + 2] : stDots[sc * 6 + 2];
            if ((rnx * vdx + rny * vdy + rnz * vdz < 0) !== (nlDot < 0)) {
                cnx = -cnx; cny = -cny; cnz = -cnz;
            }
            const cnB = cIdx * 4;
            capNrm[cnB] = cnx; capNrm[cnB + 1] = cny; capNrm[cnB + 2] = cnz; capNrm[cnB + 3] = nl;
            if (fsVal) {
                const hb = sc * 4;
                const k0 = stH[hb], k1 = stH[hb + 1], k2 = stH[hb + 3], k3 = stH[hb + 2];
                const a = (k0 + k1 + k2 + k3) >>> 0;
                const b = (1 ^ k0 ^ k1 ^ k2 ^ k3) >>> 0;
                let idx = ((Math.imul(a, 2654435761) ^ b) >>> 0) & fsMask;
                let prev = fsVal[idx];
                while (prev >= 0 && (fsKeyA[idx] !== a || fsKeyB[idx] !== b)) {
                    idx = (idx + 1) & fsMask;
                    prev = fsVal[idx];
                }
                if (prev < 0) {
                    fsKeyA[idx] = a; fsKeyB[idx] = b; fsVal[idx] = cIdx;
                } else {
                    capInt[prev] = 1; capInt[cIdx] = 1;
                }
            }
            cIdx++;
        }
    }
}

function _rcPrepEdgeState(wantOutline, nFaces, nRibs, retainScratch) {
    _rc_retain = retainScratch;
    _rc_gN = 0; _rc_eN = 0; _rc_ghN = 0;
    if (!wantOutline) {
        _rc_gCap = 0; _rc_eCap = 0; _rc_emCap = 0; _rc_emMask = 0; _rc_ghCap = 0;
        return;
    }
    let gCap = Math.max(1024, (nFaces * (nFaces > 16384 ? 1.08 : (nFaces > 4096 ? 1.55 : 2.2))) | 0);
    const gHead = _bmGHead.length >= gCap ? _bmGHead : new Int32Array(gCap);
    const gTail = _bmGTail.length >= gCap ? _bmGTail : new Int32Array(gCap);
    if (gHead.length > gCap && gTail.length > gCap) gCap = Math.min(gHead.length, gTail.length);
    if (retainScratch) {
        if (gHead !== _bmGHead) _bmGHead = gHead;
        if (gTail !== _bmGTail) _bmGTail = gTail;
    }
    const emCap = (nFaces > 16384) ? _bmPow2(Math.max(1024, (nFaces * 2.0) | 0)) : _bmPow2(gCap * 2);
    const emCap2 = emCap * 2;
    const emKV = _bmRcEmKV.length >= emCap2 ? _bmRcEmKV : new Int32Array(emCap2);
    if (retainScratch && emCap <= 262144) {
        if (emKV !== _bmRcEmKV) _bmRcEmKV = emKV;
    }
    emKV.fill(-1, 0, emCap2);
    let eCap = gCap;
    const needEF = eCap * _RC_E_F, needEI = eCap * _RC_E_I;
    const eF = _bmEF.length >= needEF ? _bmEF : new Float32Array(needEF);
    const eCol = _bmECol.length >= eCap ? _bmECol : new Uint32Array(eCap);
    const eIn = _bmEIn.length >= needEI ? _bmEIn : new Int32Array(needEI);
    const eHi = _bmEHi.length >= eCap ? _bmEHi : new Uint32Array(eCap);
    const eNext = _bmENext.length >= eCap ? _bmENext : new Int32Array(eCap);
    const minSharedE = Math.min(Math.floor(eF.length / _RC_E_F), eCol.length, Math.floor(eIn.length / _RC_E_I), eHi.length, eNext.length);
    if (minSharedE > eCap) eCap = minSharedE;
    if (retainScratch) {
        if (eF !== _bmEF) _bmEF = eF;
        if (eCol !== _bmECol) _bmECol = eCol;
        if (eIn !== _bmEIn) _bmEIn = eIn;
        if (eHi !== _bmEHi) _bmEHi = eHi;
        if (eNext !== _bmENext) _bmENext = eNext;
    }
    _rc_gCap = gCap; _rc_eCap = eCap;
    _rc_emCap = emCap; _rc_emMask = emCap2 - 2;
    _rc_gHead = gHead; _rc_gTail = gTail;
    _rc_emKV = emKV;
    _rc_eF = eF; _rc_eCol = eCol; _rc_eIn = eIn; _rc_eHi = eHi; _rc_eNext = eNext;

    if (nRibs > 0) {
        const ghCap = 64;
        const ghLo = _bmGhLo.length >= ghCap ? _bmGhLo : new Uint32Array(ghCap);
        const ghHi = _bmGhHi.length >= ghCap ? _bmGhHi : new Uint32Array(ghCap);
        const ghFi = _bmGhFi.length >= ghCap ? _bmGhFi : new Uint32Array(ghCap);
        const ghMeta = _rcGhMeta.length >= ghCap ? _rcGhMeta : new Int32Array(ghCap);
        if (retainScratch) {
            if (ghLo !== _bmGhLo) _bmGhLo = ghLo;
            if (ghHi !== _bmGhHi) _bmGhHi = ghHi;
            if (ghFi !== _bmGhFi) _bmGhFi = ghFi;
            if (ghMeta !== _rcGhMeta) _rcGhMeta = ghMeta;
        }
        _rc_ghCap = ghCap;
        _rc_ghLo = ghLo; _rc_ghHi = ghHi; _rc_ghFi = ghFi; _rc_ghMeta = ghMeta;
    } else {
        _rc_ghCap = 0; _rc_ghLo = null; _rc_ghHi = null; _rc_ghFi = null; _rc_ghMeta = null;
    }
}

function _rcPushDegenerateQuadEdges(
    h0, h1, h2, h3, x0, y0, z0, x1, y1, z1, x2, y2, z2, x3, y3, z3,
    inkX, inkY, inkZ, stepQuad, fullOut, gA, gB, p, k, si,
    railBits, crossBits, seamCrossBits, rgbW, ownLo, ownHi
) {
    let ownN = 0;
    for (let i2 = 0; i2 < 4; i2++) {
        if (stepQuad && (i2 === 0 || i2 === 2)) continue;
        const ka = i2 === 0 ? h0 : i2 === 1 ? h1 : i2 === 2 ? h2 : h3;
        const kb = i2 === 0 ? h1 : i2 === 1 ? h2 : i2 === 2 ? h3 : h0;
        if (ka === kb) continue;
        const lo = ka < kb ? ka : kb, other = ka < kb ? kb : ka;
        let dup = false;
        for (let k2 = 0; k2 < ownN; k2++) if (ownLo[k2] === lo && ownHi[k2] === other) { dup = true; break; }
        if (dup) continue;
        if (ownN < 4) { ownLo[ownN] = lo; ownHi[ownN] = other; ownN++; }
        if (!fullOut && (i2 === 0 || i2 === 2)) {
            _rcPushGhost(lo, other, p, (k << 4) | (si << 2) | i2);
            continue;
        }
        const ax = i2 === 0 ? x0 : i2 === 1 ? x1 : i2 === 2 ? x2 : x3;
        const ay = i2 === 0 ? y0 : i2 === 1 ? y1 : i2 === 2 ? y2 : y3;
        const az = i2 === 0 ? z0 : i2 === 1 ? z1 : i2 === 2 ? z2 : z3;
        const bx = i2 === 0 ? x1 : i2 === 1 ? x2 : i2 === 2 ? x3 : x0;
        const by = i2 === 0 ? y1 : i2 === 1 ? y2 : i2 === 2 ? y3 : y0;
        const bz = i2 === 0 ? z1 : i2 === 1 ? z2 : i2 === 2 ? z3 : z0;
        const addBits = (i2 === 1 || i2 === 3) ? railBits : (((i2 === 0 && gA) || (i2 === 2 && gB)) ? seamCrossBits : crossBits);
        _rcPushEdge(lo, other, ax, ay, az, bx, by, bz, inkX, inkY, inkZ, addBits, rgbW);
    }
}

function _rcFillAndCollectEdges(col, vr00, vr01, vr02, vr10, vr11, vr12, vr20, vr21, vr22, persp0, fl0, wantOutline, richMode, nFaces, data, df32, di32, di16, du8, cen, computeKeepHdr) {
    const nPieces = col.pieceCount;
    const pI = col.pI, pC = col.pC, stDots = col.stDots, stThin = col.stThin;
    const stM = _rcM, stN = _rcN, stW = _rcW, stH = _rcH;
    const stNOct = _rcNOct, stNNOct = _rcNNOct, stWPOct = _rcWPOct, stWNOct = _rcWNOct, stTOct = _rcTOct;
    const capInt = _rcCapInterior, capNrm = _rcCapNrm;
    const ownLo = new Uint32Array(4), ownHi = new Uint32Array(4);
    const TX_OCT = _octPack(1, 0, 0);
    let ci2 = 0, capIdx = 0, foIdx = 0;
    let kh = computeKeepHdr !== undefined ? (computeKeepHdr >>> 0) : 0;
    const doHash = computeKeepHdr !== undefined && (nFaces * FILL_BYTES <= MESH_KEEP_MAX_BYTES);
    const isLE = _IS_LE;

    for (let p = 0; p < nPieces; p++) {
        const ib = p * 8, cb = p * 9;
        const st0 = pI[ib], ns = pI[ib + 1], res = pI[ib + 2];
        const palSlot = pI[ib + 3], palInk = pI[ib + 4], seamAbs = pI[ib + 5];
        const a0 = pI[ib + 6], flags = pI[ib + 7];
        _rc_pRes = res;
        _rc_pPal = palInk;
        const pSS = (flags >> 6) & 3;
        const co = (flags & 16) !== 0;
        const sqLoop = (flags & 32) !== 0;
        const r = _u8(pC[cb]), g2 = _u8(pC[cb + 1]), b = _u8(pC[cb + 2]);
        const kAvg = pC[cb + 3], oB = pC[cb + 4], oLb = pC[cb + 5];
        const oT = pC[cb + 6], oN = pC[cb + 7], oLn = pC[cb + 8];
        const sideWhite = richMode && pSS === 2;
        const fullOut = sideWhite ? 1 : 0;
        const outOnly = (sqLoop || !richMode) ? 1 : 0;
        const bColMode = (richMode && pSS === 1 && !co) ? 3 : 0;
        const sColMode = palSlot < 0 ? 0 : (sideWhite ? 2 : 0);
        const sr = sideWhite ? 244 : r, sg = sideWhite ? 246 : g2, sb2 = sideWhite ? 240 : b;
        const capMode = palInk < 0 ? 0 : (sideWhite ? 2 : 0);
        const railBits = (fullOut ? _RC_EB_FULL : 0) | (outOnly ? _RC_EB_OUTER : 0) | _RC_EB_ALONG;
        const crossBits = (fullOut ? _RC_EB_FULL : 0) | (outOnly ? _RC_EB_OUTER : 0) | (richMode ? _RC_EB_CROSS : _RC_EB_ALONG);
        const seamCrossBits = crossBits | _RC_EB_SEAM;
        const rgbBaseW = (r | (g2 << 8) | (b << 16)) >>> 0;
        const rgbSideW = (sr | (sg << 8) | (sb2 << 16)) >>> 0;

        let wmx = 0, wmy = 0, wmz = 0, nmx = 0, nmy = 0, nmz = 0;
        for (let sk = 0; sk < ns; sk++) {
            const ob = (st0 + sk) * 3;
            wmx += stW[ob]; wmy += stW[ob + 1]; wmz += stW[ob + 2];
            nmx += stN[ob]; nmy += stN[ob + 1]; nmz += stN[ob + 2];
        }
        const wl = 1 / (Math.sqrt(wmx * wmx + wmy * wmy + wmz * wmz) || 1);
        const nl2 = 1 / (Math.sqrt(nmx * nmx + nmy * nmy + nmz * nmz) || 1);
        wmx *= wl; wmy *= wl; wmz *= wl;
        nmx *= nl2; nmy *= nl2; nmz *= nl2;
        const nmOct = _octPack(nmx, nmy, nmz);
        const wmPosOct = _octPack(wmx, wmy, wmz);
        const wmNegOct = _octPack(-wmx, -wmy, -wmz);
        const kAvgQ = _q15(kAvg);
        const oBQ = _q15(oB), oLbQ = _q15(oLb), oTQ = _q15(oT);
        const oNQ = _q15(oN), oNNegQ = _q15(-oN), oLnQ = _q15(oLn), oLnNegQ = _q15(-oLn);
        const pQ1 = (oTQ & 0xFFFF) | (kAvgQ << 16);
        const pBotQ0 = (oBQ & 0xFFFF) | (oLbQ << 16);
        const pSideQ0Pos = (oNQ & 0xFFFF) | (oLnQ << 16);
        const pSideQ0Neg = (oNNegQ & 0xFFFF) | (oLnNegQ << 16);
        const pBaseColW = rgbBaseW | (bColMode << 24);
        const pSideColW = rgbSideW | (sColMode << 24);
        const pCapColW = rgbSideW | (capMode << 24);

        if (flags & 3) {
            for (let which = 0; which < 2; which++) {
                if (!(flags & (1 << which))) continue;
                const sc = which === 0 ? st0 : (st0 + ns - 1);
                const mb = sc * 12;
                let cnx, cny, cnz, cnl = 1;
                if (wantOutline) {
                    const cnB = capIdx * 4;
                    cnx = capNrm[cnB]; cny = capNrm[cnB + 1]; cnz = capNrm[cnB + 2]; cnl = capNrm[cnB + 3];
                } else {
                    const x0 = stM[mb], y0 = stM[mb + 1], z0 = stM[mb + 2];
                    const x1 = stM[mb + 3], y1 = stM[mb + 4], z1 = stM[mb + 5];
                    const x2 = stM[mb + 9], y2 = stM[mb + 10], z2 = stM[mb + 11];
                    const x3 = stM[mb + 6], y3 = stM[mb + 7], z3 = stM[mb + 8];
                    cnx = (y0 - y1) * (z0 + z1) + (y1 - y2) * (z1 + z2) + (y2 - y3) * (z2 + z3) + (y3 - y0) * (z3 + z0);
                    cny = (z0 - z1) * (x0 + x1) + (z1 - z2) * (x1 + x2) + (z2 - z3) * (x2 + x3) + (z3 - z0) * (x3 + x0);
                    cnz = (x0 - x1) * (y0 + y1) + (x1 - x2) * (y1 + y2) + (x2 - x3) * (y2 + y3) + (x3 - x0) * (y3 + y0);
                    const nlInv = 1 / (Math.sqrt(cnx * cnx + cny * cny + cnz * cnz) || 1);
                    cnx *= nlInv; cny *= nlInv; cnz *= nlInv;
                    const vx0 = vr00 * x0 + vr01 * y0 + vr02 * z0;
                    const vy0 = vr10 * x0 + vr11 * y0 + vr12 * z0;
                    const vz0 = vr20 * x0 + vr21 * y0 + vr22 * z0;
                    const rnx = vr00 * cnx + vr01 * cny + vr02 * cnz;
                    const rny = vr10 * cnx + vr11 * cny + vr12 * cnz;
                    const rnz = vr20 * cnx + vr21 * cny + vr22 * cnz;
                    let vdx = 0, vdy = 0, vdz = 1;
                    if (persp0) {
                        const dvx = -vx0, dvy = -vy0, dvz = fl0 - vz0;
                        const vm = Math.sqrt(dvx * dvx + dvy * dvy + dvz * dvz) || 1;
                        vdx = dvx / vm; vdy = dvy / vm; vdz = dvz / vm;
                    }
                    const nlDot = which === 0 ? -stDots[sc * 6 + 2] : stDots[sc * 6 + 2];
                    if ((rnx * vdx + rny * vdy + rnz * vdz < 0) !== (nlDot < 0)) {
                        cnx = -cnx; cny = -cny; cnz = -cnz;
                    }
                }
                const c0 = mb, c1 = mb + 3, c2 = mb + 9, c3 = mb + 6;
                const fw = foIdx * 24;
                df32[fw] = stM[c0]; df32[fw + 1] = stM[c0 + 1]; df32[fw + 2] = stM[c0 + 2];
                df32[fw + 3] = stM[c1]; df32[fw + 4] = stM[c1 + 1]; df32[fw + 5] = stM[c1 + 2];
                df32[fw + 6] = stM[c2]; df32[fw + 7] = stM[c2 + 1]; df32[fw + 8] = stM[c2 + 2];
                df32[fw + 9] = stM[c3]; df32[fw + 10] = stM[c3 + 1]; df32[fw + 11] = stM[c3 + 2];
                const capOct = _octPack(cnx, cny, cnz);
                di32[fw + 12] = capOct; di32[fw + 13] = capOct;
                di32[fw + 14] = TX_OCT; di32[fw + 15] = TX_OCT;
                di32[fw + 16] = capOct; di32[fw + 17] = capOct;
                if (isLE) {
                    di32[fw + 18] = 0; di32[fw + 19] = 0;
                    data[fw + 20] = pCapColW;
                    data[fw + 21] = 9 | (100 << 16);
                } else {
                    const fh = foIdx * 48, fb = foIdx * 96;
                    di16[fh + 36] = 0; di16[fh + 37] = 0; di16[fh + 38] = 0; di16[fh + 39] = 0;
                    du8[fb + 80] = sr; du8[fb + 81] = sg; du8[fb + 82] = sb2; du8[fb + 83] = capMode;
                    du8[fb + 84] = 9; du8[fb + 85] = 0; du8[fb + 86] = 100; du8[fb + 87] = 0;
                }
                df32[fw + 22] = res; df32[fw + 23] = palInk;
                cen[ci2++] = (stM[c0] + stM[c1] + stM[c2] + stM[c3]) * 0.25;
                cen[ci2++] = (stM[c0 + 1] + stM[c1 + 1] + stM[c2 + 1] + stM[c3 + 1]) * 0.25;
                cen[ci2++] = (stM[c0 + 2] + stM[c1 + 2] + stM[c2 + 2] + stM[c3 + 2]) * 0.25;
                if (doHash) {
                    kh = (Math.imul(kh, 31) + ((stM[c0] * 64) | 0)) | 0;
                    kh = (Math.imul(kh, 31) + ((stM[c0 + 1] * 64) | 0)) | 0;
                    kh = (Math.imul(kh, 31) + ((stM[c0 + 2] * 64) | 0)) | 0;
                    kh = (Math.imul(kh, 31) + ((stM[c2] * 64) | 0)) | 0;
                    kh = (Math.imul(kh, 31) + ((stM[c2 + 1] * 64) | 0)) | 0;
                    kh = (Math.imul(kh, 31) + (sr | 0)) | 0;
                    kh = (Math.imul(kh, 31) + (res | 0)) | 0;
                    kh = (Math.imul(kh, 31) + 0) | 0;
                }
                if (wantOutline && !capInt[capIdx] && cnl >= 1e-6) {
                    const hb = sc * 4;
                    const h0 = stH[hb], h1 = stH[hb + 1], h2 = stH[hb + 3], h3 = stH[hb + 2];
                    const allDistinct = (h0 !== h1 && h1 !== h2 && h2 !== h3 && h3 !== h0 && h0 !== h2 && h1 !== h3);
                    let ownN = 0;
                    const cNoInk = which === 0 ? ((flags & 4) ? _RC_EB_NOINK : 0) : ((flags & 8) ? _RC_EB_NOINK : 0);
                    const capAddBits = _RC_EB_ALONG | cNoInk;
                    for (let i2 = 0; i2 < 4; i2++) {
                        const ka = i2 === 0 ? h0 : i2 === 1 ? h1 : i2 === 2 ? h2 : h3;
                        const kb = i2 === 0 ? h1 : i2 === 1 ? h2 : i2 === 2 ? h3 : h0;
                        if (ka === kb) continue;
                        const lo = ka < kb ? ka : kb, other = ka < kb ? kb : ka;
                        if (!allDistinct) {
                            let dup = false;
                            for (let k2 = 0; k2 < ownN; k2++) if (ownLo[k2] === lo && ownHi[k2] === other) { dup = true; break; }
                            if (dup) continue;
                            if (ownN < 4) { ownLo[ownN] = lo; ownHi[ownN] = other; ownN++; }
                        }
                        const ca = i2 === 0 ? c0 : i2 === 1 ? c1 : i2 === 2 ? c2 : c3;
                        const cb2 = i2 === 0 ? c1 : i2 === 1 ? c2 : i2 === 2 ? c3 : c0;
                        _rcPushEdge(lo, other, stM[ca], stM[ca + 1], stM[ca + 2], stM[cb2], stM[cb2 + 1], stM[cb2 + 2],
                            cnx, cny, cnz, capAddBits, rgbSideW);
                    }
                }
                capIdx++;
                foIdx++;
            }
        }

        for (let k = 0; k + 1 < ns; k++) {
            const sA = st0 + k, sB = sA + 1;
            const gA = (seamAbs >= 0 && (a0 + k === seamAbs || a0 + k === seamAbs + 1)) ? 1 : 0;
            const gB = (seamAbs >= 0 && (a0 + k + 1 === seamAbs || a0 + k + 1 === seamAbs + 1)) ? 1 : 0;
            const stepQuad = !!(gA && gB);
            const thA = stThin[sA], thB = stThin[sB];
            const thinBits = (thA ? 16 : 0) | (thB ? 32 : 0);
            const mA = sA * 12, mB = sB * 12;
            const nOctA = stNOct[sA], nOctB = stNOct[sB], nnOctA = stNNOct[sA];
            const wpOctA = stWPOct[sA], wpOctB = stWPOct[sB], wnOctA = stWNOct[sA], wnOctB = stWNOct[sB];
            const tOctA = stTOct[sA], tOctB = stTOct[sB];
            if (wantOutline && !fullOut && !stepQuad && isLE) {
                const ax0 = stM[mA], ay0 = stM[mA + 1], az0 = stM[mA + 2];
                const ax1 = stM[mA + 3], ay1 = stM[mA + 4], az1 = stM[mA + 5];
                const ax2 = stM[mA + 6], ay2 = stM[mA + 7], az2 = stM[mA + 8];
                const ax3 = stM[mA + 9], ay3 = stM[mA + 10], az3 = stM[mA + 11];
                const bx0 = stM[mB], by0 = stM[mB + 1], bz0 = stM[mB + 2];
                const bx1 = stM[mB + 3], by1 = stM[mB + 4], bz1 = stM[mB + 5];
                const bx2 = stM[mB + 6], by2 = stM[mB + 7], bz2 = stM[mB + 8];
                const bx3 = stM[mB + 9], by3 = stM[mB + 10], bz3 = stM[mB + 11];
                const q2x = (ay0 - ay1) * (az0 + az1) + (ay1 - by1) * (az1 + bz1) + (by1 - by0) * (bz1 + bz0) + (by0 - ay0) * (bz0 + az0);
                const q2y = (az0 - az1) * (ax0 + ax1) + (az1 - bz1) * (ax1 + bx1) + (bz1 - bz0) * (bx1 + bx0) + (bz0 - az0) * (bx0 + ax0);
                const q2z = (ax0 - ax1) * (ay0 + ay1) + (ax1 - bx1) * (ay1 + by1) + (bx1 - bx0) * (by1 + by0) + (bx0 - ax0) * (by0 + ay0);
                const q3x = (ay2 - ay3) * (az2 + az3) + (ay3 - by3) * (az3 + bz3) + (by3 - by2) * (bz3 + bz2) + (by2 - ay2) * (bz2 + az2);
                const q3y = (az2 - az3) * (ax2 + ax3) + (az3 - bz3) * (ax3 + bx3) + (bz3 - bz2) * (bx3 + bx2) + (bz2 - az2) * (bx2 + ax2);
                const q3z = (ax2 - ax3) * (ay2 + ay3) + (ax3 - bx3) * (ay3 + by3) + (bx3 - bx2) * (by3 + by2) + (bx2 - ax2) * (by2 + ay2);
                const hA = sA * 4, hB = sB * 4;
                const hA0 = stH[hA], hA1 = stH[hA + 1], hA2 = stH[hA + 2], hA3 = stH[hA + 3];
                const hB0 = stH[hB], hB1 = stH[hB + 1], hB2 = stH[hB + 2], hB3 = stH[hB + 3];
                if (q2x * q2x + q2y * q2y + q2z * q2z >= 1e-12 && q3x * q3x + q3y * q3y + q3z * q3z >= 1e-12
                    && hA0 !== hA2 && hA2 !== hB2 && hB2 !== hB0 && hB0 !== hA0 && hA0 !== hB2 && hA2 !== hB0
                    && hA1 !== hA3 && hA3 !== hB3 && hB3 !== hB1 && hB1 !== hA1 && hA1 !== hB3 && hA3 !== hB1
                    && hA0 !== hA1 && hA1 !== hB1 && hB1 !== hB0 && hB0 !== hA0 && hA0 !== hB1 && hA1 !== hB0
                    && hA2 !== hA3 && hA3 !== hB3 && hB3 !== hB2 && hB2 !== hA2 && hA2 !== hB3 && hA3 !== hB2) {
                    const topMetaW = (1 | thinBits) | (100 << 16);
                    const botMetaW = thinBits | (100 << 16);
                    const sTopW = (1 | 4) | (100 << 16);
                    const sBotW = 4 | (100 << 16);

                    // si=0 (top): 0,2 -> b2,b0
                    let fw = foIdx * 24;
                    df32[fw] = ax0; df32[fw + 1] = ay0; df32[fw + 2] = az0;
                    df32[fw + 3] = ax2; df32[fw + 4] = ay2; df32[fw + 5] = az2;
                    df32[fw + 6] = bx2; df32[fw + 7] = by2; df32[fw + 8] = bz2;
                    df32[fw + 9] = bx0; df32[fw + 10] = by0; df32[fw + 11] = bz0;
                    di32[fw + 12] = nOctA; di32[fw + 13] = nOctB;
                    di32[fw + 14] = tOctA; di32[fw + 15] = tOctB;
                    di32[fw + 16] = nOctA; di32[fw + 17] = nmOct;
                    di32[fw + 18] = pBotQ0; di32[fw + 19] = pQ1;
                    data[fw + 20] = pBaseColW; data[fw + 21] = topMetaW;
                    df32[fw + 22] = res; df32[fw + 23] = palSlot;
                    cen[ci2++] = (ax0 + ax2 + bx2 + bx0) * 0.25;
                    cen[ci2++] = (ay0 + ay2 + by2 + by0) * 0.25;
                    cen[ci2++] = (az0 + az2 + bz2 + bz0) * 0.25;
                    if (doHash) {
                        kh = (Math.imul(kh, 31) + ((ax0 * 64) | 0)) | 0; kh = (Math.imul(kh, 31) + ((ay0 * 64) | 0)) | 0; kh = (Math.imul(kh, 31) + ((az0 * 64) | 0)) | 0;
                        kh = (Math.imul(kh, 31) + ((bx2 * 64) | 0)) | 0; kh = (Math.imul(kh, 31) + ((by2 * 64) | 0)) | 0;
                        kh = (Math.imul(kh, 31) + (r | 0)) | 0; kh = (Math.imul(kh, 31) + (res | 0)) | 0; kh = Math.imul(kh, 31) | 0;
                    }

                    // si=1 (bot): 1,3 -> b3,b1
                    fw += 24;
                    df32[fw] = ax1; df32[fw + 1] = ay1; df32[fw + 2] = az1;
                    df32[fw + 3] = ax3; df32[fw + 4] = ay3; df32[fw + 5] = az3;
                    df32[fw + 6] = bx3; df32[fw + 7] = by3; df32[fw + 8] = bz3;
                    df32[fw + 9] = bx1; df32[fw + 10] = by1; df32[fw + 11] = bz1;
                    di32[fw + 12] = nOctA; di32[fw + 13] = nOctB;
                    di32[fw + 14] = tOctA; di32[fw + 15] = tOctB;
                    di32[fw + 16] = nnOctA; di32[fw + 17] = nmOct;
                    di32[fw + 18] = pBotQ0; di32[fw + 19] = pQ1;
                    data[fw + 20] = pBaseColW; data[fw + 21] = botMetaW;
                    df32[fw + 22] = res; df32[fw + 23] = palSlot;
                    cen[ci2++] = (ax1 + ax3 + bx3 + bx1) * 0.25;
                    cen[ci2++] = (ay1 + ay3 + by3 + by1) * 0.25;
                    cen[ci2++] = (az1 + az3 + bz3 + bz1) * 0.25;
                    if (doHash) {
                        kh = (Math.imul(kh, 31) + ((ax1 * 64) | 0)) | 0; kh = (Math.imul(kh, 31) + ((ay1 * 64) | 0)) | 0; kh = (Math.imul(kh, 31) + ((az1 * 64) | 0)) | 0;
                        kh = (Math.imul(kh, 31) + ((bx3 * 64) | 0)) | 0; kh = (Math.imul(kh, 31) + ((by3 * 64) | 0)) | 0;
                        kh = (Math.imul(kh, 31) + (r | 0)) | 0; kh = (Math.imul(kh, 31) + (res | 0)) | 0; kh = Math.imul(kh, 31) | 0;
                    }

                    // si=2 (sideL): 0,1 -> b1,b0
                    fw += 24;
                    df32[fw] = ax0; df32[fw + 1] = ay0; df32[fw + 2] = az0;
                    df32[fw + 3] = ax1; df32[fw + 4] = ay1; df32[fw + 5] = az1;
                    df32[fw + 6] = bx1; df32[fw + 7] = by1; df32[fw + 8] = bz1;
                    df32[fw + 9] = bx0; df32[fw + 10] = by0; df32[fw + 11] = bz0;
                    di32[fw + 12] = wnOctA; di32[fw + 13] = wnOctB;
                    di32[fw + 14] = tOctA; di32[fw + 15] = tOctB;
                    di32[fw + 16] = wnOctA; di32[fw + 17] = wmNegOct;
                    di32[fw + 18] = pSideQ0Pos; di32[fw + 19] = pQ1;
                    data[fw + 20] = pSideColW; data[fw + 21] = sTopW;
                    df32[fw + 22] = res; df32[fw + 23] = palSlot;
                    cen[ci2++] = (ax0 + ax1 + bx1 + bx0) * 0.25;
                    cen[ci2++] = (ay0 + ay1 + by1 + by0) * 0.25;
                    cen[ci2++] = (az0 + az1 + bz1 + bz0) * 0.25;
                    if (doHash) {
                        kh = (Math.imul(kh, 31) + ((ax0 * 64) | 0)) | 0; kh = (Math.imul(kh, 31) + ((ay0 * 64) | 0)) | 0; kh = (Math.imul(kh, 31) + ((az0 * 64) | 0)) | 0;
                        kh = (Math.imul(kh, 31) + ((bx1 * 64) | 0)) | 0; kh = (Math.imul(kh, 31) + ((by1 * 64) | 0)) | 0;
                        kh = (Math.imul(kh, 31) + (sr | 0)) | 0; kh = (Math.imul(kh, 31) + (res | 0)) | 0; kh = Math.imul(kh, 31) | 0;
                    }

                    // si=3 (sideR): 2,3 -> b3,b2
                    fw += 24;
                    df32[fw] = ax2; df32[fw + 1] = ay2; df32[fw + 2] = az2;
                    df32[fw + 3] = ax3; df32[fw + 4] = ay3; df32[fw + 5] = az3;
                    df32[fw + 6] = bx3; df32[fw + 7] = by3; df32[fw + 8] = bz3;
                    df32[fw + 9] = bx2; df32[fw + 10] = by2; df32[fw + 11] = bz2;
                    di32[fw + 12] = wpOctA; di32[fw + 13] = wpOctB;
                    di32[fw + 14] = tOctA; di32[fw + 15] = tOctB;
                    di32[fw + 16] = wpOctA; di32[fw + 17] = wmPosOct;
                    di32[fw + 18] = pSideQ0Neg; di32[fw + 19] = pQ1;
                    data[fw + 20] = pSideColW; data[fw + 21] = sBotW;
                    df32[fw + 22] = res; df32[fw + 23] = palSlot;
                    cen[ci2++] = (ax2 + ax3 + bx3 + bx2) * 0.25;
                    cen[ci2++] = (ay2 + ay3 + by3 + by2) * 0.25;
                    cen[ci2++] = (az2 + az3 + bz3 + bz2) * 0.25;
                    if (doHash) {
                        kh = (Math.imul(kh, 31) + ((ax2 * 64) | 0)) | 0; kh = (Math.imul(kh, 31) + ((ay2 * 64) | 0)) | 0; kh = (Math.imul(kh, 31) + ((az2 * 64) | 0)) | 0;
                        kh = (Math.imul(kh, 31) + ((bx3 * 64) | 0)) | 0; kh = (Math.imul(kh, 31) + ((by3 * 64) | 0)) | 0;
                        kh = (Math.imul(kh, 31) + (sr | 0)) | 0; kh = (Math.imul(kh, 31) + (res | 0)) | 0; kh = Math.imul(kh, 31) | 0;
                    }
                    foIdx += 4;

                    const aB3 = sA * 3;
                    const nAx = stN[aB3], nAy = stN[aB3 + 1], nAz = stN[aB3 + 2];
                    const wAx = stW[aB3], wAy = stW[aB3 + 1], wAz = stW[aB3 + 2];
                    const r2lo = hA2 < hB2 ? hA2 : hB2, r2hi = hA2 < hB2 ? hB2 : hA2;
                    const r0lo = hB0 < hA0 ? hB0 : hA0, r0hi = hB0 < hA0 ? hA0 : hB0;
                    const r3lo = hA3 < hB3 ? hA3 : hB3, r3hi = hA3 < hB3 ? hB3 : hA3;
                    const r1lo = hB1 < hA1 ? hB1 : hA1, r1hi = hB1 < hA1 ? hA1 : hB1;
                    if (k === 0 || k + 2 === ns) {
                        const ghCrossBits = richMode ? _RC_EB_CROSS : _RC_EB_ALONG;
                        const gb0 = gA ? (ghCrossBits | _RC_EB_SEAM) : ghCrossBits;
                        const gb2 = gB ? (ghCrossBits | _RC_EB_SEAM) : ghCrossBits;
                        // si=0: c0, r2, c2, r0
                        if (k === 0) _rcPushGhostInline(hA0 < hA2 ? hA0 : hA2, hA0 < hA2 ? hA2 : hA0, ax0, ay0, az0, ax2, ay2, az2, nAx, nAy, nAz, gb0);
                        _rcPushEdge(r2lo, r2hi, ax2, ay2, az2, bx2, by2, bz2, nAx, nAy, nAz, railBits, rgbBaseW);
                        if (k + 2 === ns) _rcPushGhostInline(hB2 < hB0 ? hB2 : hB0, hB2 < hB0 ? hB0 : hB2, bx2, by2, bz2, bx0, by0, bz0, nAx, nAy, nAz, gb2);
                        _rcPushEdge(r0lo, r0hi, bx0, by0, bz0, ax0, ay0, az0, nAx, nAy, nAz, railBits, rgbBaseW);
                        // si=1: c0, r3, c2, r1
                        if (k === 0) _rcPushGhostInline(hA1 < hA3 ? hA1 : hA3, hA1 < hA3 ? hA3 : hA1, ax1, ay1, az1, ax3, ay3, az3, -nAx, -nAy, -nAz, gb0);
                        _rcPushEdge(r3lo, r3hi, ax3, ay3, az3, bx3, by3, bz3, -nAx, -nAy, -nAz, railBits, rgbBaseW);
                        if (k + 2 === ns) _rcPushGhostInline(hB3 < hB1 ? hB3 : hB1, hB3 < hB1 ? hB1 : hB3, bx3, by3, bz3, bx1, by1, bz1, -nAx, -nAy, -nAz, gb2);
                        _rcPushEdge(r1lo, r1hi, bx1, by1, bz1, ax1, ay1, az1, -nAx, -nAy, -nAz, railBits, rgbBaseW);
                        // si=2: c0, r1, c2, r0
                        if (k === 0) _rcPushGhostInline(hA0 < hA1 ? hA0 : hA1, hA0 < hA1 ? hA1 : hA0, ax0, ay0, az0, ax1, ay1, az1, -wAx, -wAy, -wAz, gb0);
                        _rcPushEdge(r1lo, r1hi, ax1, ay1, az1, bx1, by1, bz1, -wAx, -wAy, -wAz, railBits, rgbSideW);
                        if (k + 2 === ns) _rcPushGhostInline(hB1 < hB0 ? hB1 : hB0, hB1 < hB0 ? hB0 : hB1, bx1, by1, bz1, bx0, by0, bz0, -wAx, -wAy, -wAz, gb2);
                        _rcPushEdge(r0lo, r0hi, bx0, by0, bz0, ax0, ay0, az0, -wAx, -wAy, -wAz, railBits, rgbSideW);
                        // si=3: c0, r3, c2, r2
                        if (k === 0) _rcPushGhostInline(hA2 < hA3 ? hA2 : hA3, hA2 < hA3 ? hA3 : hA2, ax2, ay2, az2, ax3, ay3, az3, wAx, wAy, wAz, gb0);
                        _rcPushEdge(r3lo, r3hi, ax3, ay3, az3, bx3, by3, bz3, wAx, wAy, wAz, railBits, rgbSideW);
                        if (k + 2 === ns) _rcPushGhostInline(hB3 < hB2 ? hB3 : hB2, hB3 < hB2 ? hB2 : hB3, bx3, by3, bz3, bx2, by2, bz2, wAx, wAy, wAz, gb2);
                        _rcPushEdge(r2lo, r2hi, bx2, by2, bz2, ax2, ay2, az2, wAx, wAy, wAz, railBits, rgbSideW);
                    } else {
                        _rcPushEdgePair(r2lo, r2hi, ax2, ay2, az2, bx2, by2, bz2, nAx, nAy, nAz, wAx, wAy, wAz, railBits, rgbBaseW);
                        _rcPushEdgePair(r0lo, r0hi, bx0, by0, bz0, ax0, ay0, az0, nAx, nAy, nAz, -wAx, -wAy, -wAz, railBits, rgbBaseW);
                        _rcPushEdgePair(r3lo, r3hi, ax3, ay3, az3, bx3, by3, bz3, -nAx, -nAy, -nAz, wAx, wAy, wAz, railBits, rgbBaseW);
                        _rcPushEdgePair(r1lo, r1hi, bx1, by1, bz1, ax1, ay1, az1, -nAx, -nAy, -nAz, -wAx, -wAy, -wAz, railBits, rgbBaseW);
                    }
                    continue;
                }
            }
            let nAx = 0, nAy = 0, nAz = 0, wAx = 0, wAy = 0, wAz = 0, hA = 0, hB = 0;
            if (wantOutline) {
                const aB3 = sA * 3;
                nAx = stN[aB3]; nAy = stN[aB3 + 1]; nAz = stN[aB3 + 2];
                wAx = stW[aB3]; wAy = stW[aB3 + 1]; wAz = stW[aB3 + 2];
                hA = sA * 4; hB = sB * 4;
            }
            for (let si = 0; si < 4; si++) {
                const isSide = si >= 2;
                const top = (si === 0 || si === 2) ? 1 : 0;
                const c0 = mA + (si === 0 ? 0 : si === 1 ? 3 : si === 2 ? 0 : 6);
                const c1 = mA + (si === 0 ? 6 : si === 1 ? 9 : si === 2 ? 3 : 9);
                const c2 = mB + (si === 0 ? 6 : si === 1 ? 9 : si === 2 ? 3 : 9);
                const c3 = mB + (si === 0 ? 0 : si === 1 ? 3 : si === 2 ? 0 : 6);
                const sgn = isSide ? (si === 2 ? -1 : 1) : 0;
                const x0 = stM[c0], y0 = stM[c0 + 1], z0 = stM[c0 + 2];
                const x1 = stM[c1], y1 = stM[c1 + 1], z1 = stM[c1 + 2];
                const x2 = stM[c2], y2 = stM[c2 + 1], z2 = stM[c2 + 2];
                const x3 = stM[c3], y3 = stM[c3 + 1], z3 = stM[c3 + 2];
                const fw = foIdx * 24;
                df32[fw] = x0; df32[fw + 1] = y0; df32[fw + 2] = z0;
                df32[fw + 3] = x1; df32[fw + 4] = y1; df32[fw + 5] = z1;
                df32[fw + 6] = x2; df32[fw + 7] = y2; df32[fw + 8] = z2;
                df32[fw + 9] = x3; df32[fw + 10] = y3; df32[fw + 11] = z3;
                const naOct = isSide ? (sgn < 0 ? wnOctA : wpOctA) : nOctA;
                const nbOct = isSide ? (sgn < 0 ? wnOctB : wpOctB) : nOctB;
                di32[fw + 12] = naOct;
                di32[fw + 13] = nbOct;
                di32[fw + 14] = tOctA;
                di32[fw + 15] = tOctB;
                di32[fw + 16] = isSide ? naOct : (top ? nOctA : nnOctA);
                di32[fw + 17] = isSide ? (sgn < 0 ? wmNegOct : wmPosOct) : nmOct;
                if (isLE) {
                    di32[fw + 18] = isSide ? (si === 2 ? pSideQ0Pos : pSideQ0Neg) : pBotQ0;
                    di32[fw + 19] = pQ1;
                    data[fw + 20] = isSide ? pSideColW : pBaseColW;
                    data[fw + 21] = (isSide ? (top | 4) : (top | thinBits)) | (100 << 16);
                } else {
                    const fh = foIdx * 48, fb = foIdx * 96;
                    di16[fh + 36] = isSide ? (si === 2 ? oNQ : oNNegQ) : oBQ;
                    di16[fh + 37] = isSide ? (si === 2 ? oLnQ : oLnNegQ) : oLbQ;
                    di16[fh + 38] = oTQ;
                    di16[fh + 39] = kAvgQ;
                    du8[fb + 80] = isSide ? sr : r; du8[fb + 81] = isSide ? sg : g2; du8[fb + 82] = isSide ? sb2 : b;
                    du8[fb + 83] = isSide ? sColMode : bColMode;
                    du8[fb + 84] = top | (isSide ? 4 : thinBits);
                    du8[fb + 85] = 0; du8[fb + 86] = 100; du8[fb + 87] = 0;
                }
                df32[fw + 22] = res;
                df32[fw + 23] = palSlot;
                cen[ci2++] = (x0 + x1 + x2 + x3) * 0.25;
                cen[ci2++] = (y0 + y1 + y2 + y3) * 0.25;
                cen[ci2++] = (z0 + z1 + z2 + z3) * 0.25;
                if (doHash) {
                    kh = (Math.imul(kh, 31) + ((x0 * 64) | 0)) | 0;
                    kh = (Math.imul(kh, 31) + ((y0 * 64) | 0)) | 0;
                    kh = (Math.imul(kh, 31) + ((z0 * 64) | 0)) | 0;
                    kh = (Math.imul(kh, 31) + ((x2 * 64) | 0)) | 0;
                    kh = (Math.imul(kh, 31) + ((y2 * 64) | 0)) | 0;
                    kh = (Math.imul(kh, 31) + ((isSide ? sr : r) | 0)) | 0;
                    kh = (Math.imul(kh, 31) + (res | 0)) | 0;
                    kh = (Math.imul(kh, 31) + 0) | 0;
                }
                if (wantOutline) {
                    let skipFace = false;
                    if (isSide) {
                        const qnx = (y0 - y1) * (z0 + z1) + (y1 - y2) * (z1 + z2) + (y2 - y3) * (z2 + z3) + (y3 - y0) * (z3 + z0);
                        const qny = (z0 - z1) * (x0 + x1) + (z1 - z2) * (x1 + x2) + (z2 - z3) * (x2 + x3) + (z3 - z0) * (x3 + x0);
                        const qnz = (x0 - x1) * (y0 + y1) + (x1 - x2) * (y1 + y2) + (x2 - x3) * (y2 + y3) + (x3 - x0) * (y3 + y0);
                        if (qnx * qnx + qny * qny + qnz * qnz < 1e-12) skipFace = true;
                    }
                    if (!skipFace) {
                        let inkX = isSide ? wAx * sgn : (top ? nAx : -nAx);
                        let inkY = isSide ? wAy * sgn : (top ? nAy : -nAy);
                        let inkZ = isSide ? wAz * sgn : (top ? nAz : -nAz);
                        if (stepQuad && k > 0) {
                            const dfB = st0 * 3;
                            inkX = isSide ? stW[dfB] * sgn : (top ? stN[dfB] : -stN[dfB]);
                            inkY = isSide ? stW[dfB + 1] * sgn : (top ? stN[dfB + 1] : -stN[dfB + 1]);
                            inkZ = isSide ? stW[dfB + 2] * sgn : (top ? stN[dfB + 2] : -stN[dfB + 2]);
                        }
                        const h0 = stH[hA + (si === 0 ? 0 : si === 1 ? 1 : si === 2 ? 0 : 2)];
                        const h1 = stH[hA + (si === 0 ? 2 : si === 1 ? 3 : si === 2 ? 1 : 3)];
                        const h2 = stH[hB + (si === 0 ? 2 : si === 1 ? 3 : si === 2 ? 1 : 3)];
                        const h3 = stH[hB + (si === 0 ? 0 : si === 1 ? 1 : si === 2 ? 0 : 2)];
                        const rgbW = isSide ? rgbSideW : rgbBaseW;
                        if (h0 !== h1 && h1 !== h2 && h2 !== h3 && h3 !== h0 && h0 !== h2 && h1 !== h3) {
                            if (!stepQuad) {
                                const lo0 = h0 < h1 ? h0 : h1, hi0 = h0 < h1 ? h1 : h0;
                                if (!fullOut) { if (k === 0) _rcPushGhostInline(lo0, hi0, x0, y0, z0, x1, y1, z1, inkX, inkY, inkZ, gA ? seamCrossBits : crossBits); }
                                else _rcPushEdge(lo0, hi0, x0, y0, z0, x1, y1, z1, inkX, inkY, inkZ, gA ? seamCrossBits : crossBits, rgbW);
                            }
                            const lo1 = h1 < h2 ? h1 : h2, hi1 = h1 < h2 ? h2 : h1;
                            _rcPushEdge(lo1, hi1, x1, y1, z1, x2, y2, z2, inkX, inkY, inkZ, railBits, rgbW);
                            if (!stepQuad) {
                                const lo2 = h2 < h3 ? h2 : h3, hi2 = h2 < h3 ? h3 : h2;
                                if (!fullOut) { if (k + 2 === ns) _rcPushGhostInline(lo2, hi2, x2, y2, z2, x3, y3, z3, inkX, inkY, inkZ, gB ? seamCrossBits : crossBits); }
                                else _rcPushEdge(lo2, hi2, x2, y2, z2, x3, y3, z3, inkX, inkY, inkZ, gB ? seamCrossBits : crossBits, rgbW);
                            }
                            const lo3 = h3 < h0 ? h3 : h0, hi3 = h3 < h0 ? h0 : h3;
                            _rcPushEdge(lo3, hi3, x3, y3, z3, x0, y0, z0, inkX, inkY, inkZ, railBits, rgbW);
                        } else {
                            _rcPushDegenerateQuadEdges(
                                h0, h1, h2, h3, x0, y0, z0, x1, y1, z1, x2, y2, z2, x3, y3, z3,
                                inkX, inkY, inkZ, stepQuad, fullOut, gA, gB, p, k, si,
                                railBits, crossBits, seamCrossBits, rgbW, ownLo, ownHi
                            );
                        }
                    }
                }
                foIdx++;
            }
        }
    }
    return doHash ? (kh >>> 0) : 0;
}

function _rcResolveGhosts(col, richMode) {
    const ghN = _rc_ghN, mask2 = _rc_emMask;
    const emKV = _rc_emKV;
    const gHead = _rc_gHead, eHi = _rc_eHi, eNext = _rc_eNext;
    const eF = _rc_eF, eIn = _rc_eIn;
    const pI = col.pI, stW = _rcW, stN = _rcN;
    const ghLo = _rc_ghLo, ghHi = _rc_ghHi, ghFi = _rc_ghFi, ghMeta = _rc_ghMeta;
    for (let gi = 0; gi < ghN; gi++) {
        const lo = ghLo[gi];
        const loI32 = lo | 0;
        let slot = (Math.imul(lo, 2654435761) << 1) & mask2;
        let g = emKV[slot + 1];
        while (g >= 0 && emKV[slot] !== loI32) {
            slot = (slot + 2) & mask2;
            g = emKV[slot + 1];
        }
        if (g < 0) continue;
        const other = ghHi[gi];
        let e = -1;
        for (let x = gHead[g]; x >= 0; x = eNext[x]) {
            if (eHi[x] === other) { e = x; break; }
        }
        if (e < 0) continue;
        const p = ghFi[gi], meta = ghMeta[gi];
        const k = meta >> 4, si = (meta >> 2) & 3, i2 = meta & 3;
        const ib = p * 8;
        const st0 = pI[ib], palInk = pI[ib + 4], seamAbs = pI[ib + 5], a0 = pI[ib + 6];
        const sA = st0 + k;
        const gA = (seamAbs >= 0 && (a0 + k === seamAbs || a0 + k === seamAbs + 1)) ? 1 : 0;
        const gB = (seamAbs >= 0 && (a0 + k + 1 === seamAbs || a0 + k + 1 === seamAbs + 1)) ? 1 : 0;
        const isSide = si >= 2, top = (si === 0 || si === 2) ? 1 : 0;
        const sgn = isSide ? (si === 2 ? -1 : 1) : 0;
        const stUse = (gA && gB && k > 0) ? st0 : sA;
        const b3 = stUse * 3;
        const inkX = isSide ? stW[b3] * sgn : (top ? stN[b3] : -stN[b3]);
        const inkY = isSide ? stW[b3 + 1] * sgn : (top ? stN[b3 + 1] : -stN[b3 + 1]);
        const inkZ = isSide ? stW[b3 + 2] * sgn : (top ? stN[b3 + 2] : -stN[b3 + 2]);
        const eb = e * _RC_E_I, ef = e * _RC_E_F;
        let bits = eIn[eb + 4];
        if ((i2 === 0 && gA) || (i2 === 2 && gB)) bits |= _RC_EB_SEAM;
        if (richMode) bits |= _RC_EB_CROSS; else bits |= _RC_EB_ALONG;
        if (eIn[eb + 3] < 0 && palInk >= 0) eIn[eb + 3] = palInk;
        eIn[eb + 1]++;
        const nc = eIn[eb + 2];
        if (nc === 0) {
            eF[ef + 6] = inkX; eF[ef + 7] = inkY; eF[ef + 8] = inkZ;
            bits |= _RC_EB_N0;
            eIn[eb + 2] = 1;
        } else if (nc === 1) {
            eF[ef + 9] = inkX; eF[ef + 10] = inkY; eF[ef + 11] = inkZ;
            bits |= _RC_EB_N1;
            eIn[eb + 2] = 2;
        }
        eIn[eb + 4] = bits;
    }
}

function _rcEmitEdges(col, P0, wantOutline, richMode, nFaces, nRibs) {
    if (!wantOutline) {
        window.__edgeStats = { edges: 0, faces: nFaces, skipped: true };
        return { edges: null, edgeCount: 0 };
    }
    if (_rc_ghN > 0) _rcResolveGhosts(col, richMode);
    const eF = _rc_eF, eCol = _rc_eCol, eIn = _rc_eIn;

    const edgeTotal = _rc_eN, gN = _rc_gN;
    const creaseDeg = P0.creaseDeg, creaseCos = Math.cos(creaseDeg * Math.PI / 180);
    const richDeg = RICH_CREASE_DEG, richCos = RICH_CREASE_COS;
    edgeRichPreset = !!P0.rich;
    const ed = new Uint32Array(edgeTotal * ED_FLOATS);
    const edBuf = ed.buffer;
    const ef32 = new Float32Array(edBuf);
    const ei32 = new Int32Array(edBuf);
    const ei16 = new Int16Array(edBuf), eu8 = new Uint8Array(edBuf);
    const isLE = _IS_LE;
    let ei = 0, nBoundary = 0, nCrease = 0, nNonManifold = 0, nGhostOnly = 0;
    const edgeFlipFirst = !!(typeof window !== 'undefined' && window.__edgeFlipFirst);
    const gHead = _rc_gHead, eNext = _rc_eNext;
    for (let g = 0; g < gN; g++) for (let e = gHead[g]; e >= 0; e = eNext[e]) {
        const eb = e * _RC_E_I, ef = e * _RC_E_F, bits = eIn[eb + 4];
        if (!eIn[eb] || (bits & _RC_EB_NOINK) || (bits & _RC_EB_SEAM)) { nGhostOnly++; continue; }
        if (eIn[eb + 1] > 2) { nNonManifold++; continue; }
        const hasN0 = bits & _RC_EB_N0;
        const hasN1 = bits & _RC_EB_N1;
        const a0x = hasN0 ? eF[ef + 6] : 0;
        const a0y = hasN0 ? eF[ef + 7] : 0;
        const a0z = hasN0 ? eF[ef + 8] : 1;
        const b0x = hasN1 ? eF[ef + 9] : a0x;
        const b0y = hasN1 ? eF[ef + 10] : a0y;
        const b0z = hasN1 ? eF[ef + 11] : a0z;
        let always = 0;
        if (eIn[eb + 2] < 2) { always = 2; nBoundary++; }
        if (edgeFlipFirst && ei === 0) always = always === 2 ? 5 : 2;
        else if (hasN1) {
            const d2 = Math.abs(a0x * b0x + a0y * b0y + a0z * b0z);
            const cCos = (bits & _RC_EB_FULL) ? richCos : creaseCos;
            const cDeg = (bits & _RC_EB_FULL) ? richDeg : creaseDeg;
            if (cDeg < 180 && d2 < cCos) { always = 2; nCrease++; }
        }
        const ew = ei * EDGE_WORDS;
        ef32[ew] = eF[ef]; ef32[ew + 1] = eF[ef + 1]; ef32[ew + 2] = eF[ef + 2];
        ef32[ew + 3] = eF[ef + 3]; ef32[ew + 4] = eF[ef + 4]; ef32[ew + 5] = eF[ef + 5];
        let qa0x = 0, qa0y = 0, qa0z = 32767;
        if (hasN0) {
            qa0x = Math.round(a0x * 32767); if (qa0x > 32767) qa0x = 32767; else if (qa0x < -32767) qa0x = -32767;
            qa0y = Math.round(a0y * 32767); if (qa0y > 32767) qa0y = 32767; else if (qa0y < -32767) qa0y = -32767;
            qa0z = Math.round(a0z * 32767); if (qa0z > 32767) qa0z = 32767; else if (qa0z < -32767) qa0z = -32767;
        }
        let qb0x, qb0y, qb0z;
        if (hasN1) {
            qb0x = Math.round(b0x * 32767); if (qb0x > 32767) qb0x = 32767; else if (qb0x < -32767) qb0x = -32767;
            qb0y = Math.round(b0y * 32767); if (qb0y > 32767) qb0y = 32767; else if (qb0y < -32767) qb0y = -32767;
            qb0z = Math.round(b0z * 32767); if (qb0z > 32767) qb0z = 32767; else if (qb0z < -32767) qb0z = -32767;
        } else {
            qb0x = qa0x; qb0y = qa0y; qb0z = qa0z;
        }
        const flagByte = ((always + 1) & 7) | ((bits & _RC_EB_OUTER) ? 16 : 0);
        if (isLE) {
            ei32[ew + 6] = (qa0x & 0xFFFF) | (qa0y << 16);
            ei32[ew + 7] = qa0z & 0xFFFF;
            ei32[ew + 8] = (qb0x & 0xFFFF) | (qb0y << 16);
            ei32[ew + 9] = qb0z & 0xFFFF;
            ed[ew + 12] = ((bits & _RC_EB_COL) ? eCol[e] : 0) | (flagByte << 24);
        } else {
            const eh = ei * EDGE_I16S, ebu = ei * EDGE_BYTES;
            ei16[eh + 12] = qa0x; ei16[eh + 13] = qa0y; ei16[eh + 14] = qa0z;
            ei16[eh + 16] = qb0x; ei16[eh + 17] = qb0y; ei16[eh + 18] = qb0z;
            const cW = (bits & _RC_EB_COL) ? eCol[e] : 0;
            eu8[ebu + 48] = cW & 255; eu8[ebu + 49] = (cW >> 8) & 255; eu8[ebu + 50] = (cW >> 16) & 255;
            eu8[ebu + 51] = flagByte;
        }
        ef32[ew + 10] = eIn[eb + _RC_E_RES];
        ef32[ew + 11] = eIn[eb + 3];
        ei++;
    }
    const edUp = ed.subarray(0, ei * ED_FLOATS);
    window.__edgeStats = { edges: ei, boundary: nBoundary, crease: nCrease, faces: nFaces,
        interiorDropped: 0, nonManifoldDropped: nNonManifold, ghostOnly: nGhostOnly,
        tableEdges: edgeTotal, groups: gN, caps: 0, ribs: nRibs };
    if (!_rc_retain) {
        _rc_gHead = null; _rc_gTail = null; _rc_emKV = null;
        _rc_eF = null; _rc_eCol = null; _rc_eIn = null; _rc_eHi = null; _rc_eNext = null;
        _rc_ghLo = null; _rc_ghHi = null; _rc_ghFi = null; _rc_ghMeta = null;
    }
    return { edges: edUp, edgeCount: ei };
}

// Fast direct mesh builder for ribbon pieces captured into _gpuRibCap without intermediate JS face/corner objects.
function buildRibbonMeshFromCollector(col, scale, prm, computeKeepHdr) {
    const P0 = prm || defaultParams();
    if (P0.ortho !== undefined) setOrtho(P0.ortho);
    const nFaces = col.faceCount;
    const MP = (window.__mrPhase = { t0: performance.now(), faces: nFaces });
    const mark = (k) => { MP[k] = +(performance.now() - MP.t0).toFixed(1); };
    if (!nFaces) {
        const wantEdgesEmpty = !!P0.ink;
        window.__edgeStats = { edges: 0, faces: 0, skipped: !wantEdgesEmpty };
        mark('end');
        return { count: 0, rad: 0, scale, centroids: EMPTY_FILL, fill: EMPTY_FILL, edges: null, edgeSrc: null, edgeCount: 0, hasContacts: false, bytes: 0, _ribHash: 0 };
    }
    const VR = currentRot();
    const inv = matT(VR);
    const vr00 = VR[0][0], vr01 = VR[0][1], vr02 = VR[0][2];
    const vr10 = VR[1][0], vr11 = VR[1][1], vr12 = VR[1][2];
    const vr20 = VR[2][0], vr21 = VR[2][1], vr22 = VR[2][2];
    const i00 = inv[0][0], i01 = inv[0][1], i02 = inv[0][2];
    const i10 = inv[1][0], i11 = inv[1][1], i12 = inv[1][2];
    const i20 = inv[2][0], i21 = inv[2][1], i22 = inv[2][2];
    const dMx = currentCapCentre[0] - currentModelCenter[0];
    const dMy = currentCapCentre[1] - currentModelCenter[1];
    const dMz = currentCapCentre[2] - currentModelCenter[2];
    const fl0 = focalLength();
    const persp0 = isPersp();
    const wantOutline = !!P0.ink;
    const hashQ = window.__edgeQuantum || 1000;
    const retainScratch = nFaces <= 65536;

    mark('unprojectFrames');
    const rad = _rcUnprojectStations(col, i00, i01, i02, i10, i11, i12, i20, i21, i22, dMx, dMy, dMz, wantOutline, hashQ);
    mark('rails');
    mark('pieceFrames');
    mark('normals');

    const data = new Uint32Array(nFaces * FILL_WORDS);
    const fillBuf = data.buffer;
    const df32 = new Float32Array(fillBuf);
    const di32 = new Int32Array(fillBuf);
    const di16 = new Int16Array(fillBuf);
    const du8 = new Uint8Array(fillBuf);
    const cen = new Float32Array(nFaces * 3);

    const richMode = !!P0.rich;
    const nCaps = col.capCount;
    const nRibs = nFaces - nCaps;
    if (wantOutline && nCaps > 0) {
        _rcPrecomputeCaps(col, vr00, vr01, vr02, vr10, vr11, vr12, vr20, vr21, vr22, persp0, fl0, retainScratch);
    }
    _rcPrepEdgeState(wantOutline, nFaces, nRibs, retainScratch);
    const ribHash = _rcFillAndCollectEdges(col, vr00, vr01, vr02, vr10, vr11, vr12, vr20, vr21, vr22, persp0, fl0, wantOutline, richMode, nFaces, data, df32, di32, di16, du8, cen, computeKeepHdr);
    mark('facesAndEmit');
    mark('weld');
    mark('table');

    const { edges: edUp, edgeCount: partEdges } = _rcEmitEdges(col, P0, wantOutline, richMode, nFaces, nRibs);
    mark('edges');
    mark('buffers');
    mark('end');
    const partBytes = data.byteLength + (edUp ? edUp.byteLength : 0);
    return { count: nFaces, rad, scale, centroids: cen, fill: data, edges: edUp, edgeSrc: null,
        edgeCount: partEdges, hasContacts: false, bytes: partBytes, _ribHash: ribHash };
}

function _mergeMeshParts(a, b) {
    if (!a || !a.count) return b;
    if (!b || !b.count) return a;
    const count = a.count + b.count;
    const fill = new Uint32Array(a.fill.length + b.fill.length);
    fill.set(a.fill, 0);
    fill.set(b.fill, a.fill.length);
    const centroids = new Float32Array(a.centroids.length + b.centroids.length);
    centroids.set(a.centroids, 0);
    centroids.set(b.centroids, a.centroids.length);
    const edgeCount = a.edgeCount + b.edgeCount;
    let edges = null;
    if (edgeCount > 0) {
        edges = new Uint32Array(edgeCount * ED_FLOATS);
        let eoff = 0;
        if (a.edges && a.edges.length) { edges.set(a.edges, 0); eoff = a.edges.length; }
        if (b.edges && b.edges.length) edges.set(b.edges, eoff);
    }
    return {
        count,
        rad: Math.max(a.rad, b.rad),
        scale: a.scale,
        centroids,
        fill,
        edges,
        edgeSrc: null,
        edgeCount,
        hasContacts: !!(a.hasContacts || b.hasContacts),
        bytes: fill.byteLength + (edges ? edges.byteLength : 0),
        _ribHash: 0,
    };
}

// Module-level scratch state and stage helpers for buildMeshPart (avoids V8 mega-function OSR/deopts & per-call closures).
const _BM_EMPTY_ARR = [];
const _bmRN = [0, 0, 0];
const _bmTS = [0, 0, 0];
const _bmTV = [0, 0, 0];
const _bmM0 = [0, 0, 0];
const _bmVS = [0, 0, 0];
const _bmTX = [1, 0, 0];
const _bmOwnLo = new Uint32Array(4);
const _bmOwnHi = new Uint32Array(4);
const _bmEA = [0, 0, 0];
const _bmEB = [0, 0, 0];

const _BM_EB_TWO = 1;
const _BM_EB_NOINK = 2;
const _BM_EB_STICK = 4;
const _BM_EB_FULL = 8;
const _BM_EB_SEAM = 16;
const _BM_EB_OUTER = 32;
const _BM_EB_COL = 64;
const _BM_EB_N0 = 128;
const _BM_EB_N1 = 256;
const _BM_EB_CROSS = 512;
const _BM_EB_ALONG = 1024;
const _BM_AB_GHOST = 2048;
const _BM_AB_SC = 4096;

const _BM_E_F = 12;
let _bm_E_I = 6;
let _bm_E_RES = 5;
let _bm_gCap = 0;
let _bm_gN = 0;
let _bm_gHead = null;
let _bm_gTail = null;
let _bm_emCap = 0;
let _bm_emMask = 0;
let _bm_emKey = null;
let _bm_emVal = null;
let _bm_eCap = 0;
let _bm_eN = 0;
let _bm_eF = null;
let _bm_eCol = null;
let _bm_eIn = null;
let _bm_eHi = null;
let _bm_eNext = null;
let _bm_eSc = null;
let _bm_eOther = null;
let _bm_retain = true;

function _bmEmGrow() {
    const oldK = _bm_emKey; const oldV = _bm_emVal; const oldCap = _bm_emCap;
    const emCap = oldCap * 2;
    const emMask = emCap - 1;
    const nk = _bmEmKey.length >= emCap ? _bmEmKey : new Uint32Array(emCap);
    const nv = _bmEmVal.length >= emCap ? _bmEmVal : new Int32Array(emCap);
    if (_bm_retain && emCap <= 262144) { _bmEmKey = nk; _bmEmVal = nv; }
    nv.fill(-1, 0, emCap);
    for (let i = 0; i < oldCap; i++) {
        const v = oldV[i];
        if (v < 0) continue;
        const k = oldK[i];
        let s = (Math.imul(k, 2654435761) >>> 0) & emMask;
        while (nv[s] >= 0) s = (s + 1) & emMask;
        nk[s] = k; nv[s] = v;
    }
    _bm_emCap = emCap;
    _bm_emMask = emMask;
    _bm_emKey = nk;
    _bm_emVal = nv;
}

function _bmGGrow() {
    if (typeof window !== 'undefined') window.__gGrow = (window.__gGrow || 0) + 1;
    const oldN = _bm_gN > 0 ? _bm_gN - 1 : 0;
    let gCap = _bm_gCap;
    while (gCap < _bm_gN) gCap *= 2;
    _bm_gCap = gCap;
    if (_bm_gHead.length >= gCap && _bm_gTail.length >= gCap) return;
    const h2 = new Int32Array(gCap); h2.set(_bm_gHead.subarray(0, oldN)); _bm_gHead = h2;
    const t2 = new Int32Array(gCap); t2.set(_bm_gTail.subarray(0, oldN)); _bm_gTail = t2;
    if (_bm_retain && gCap <= 262144) { _bmGHead = h2; _bmGTail = t2; }
}

function _bmEGrow() {
    if (typeof window !== 'undefined') window.__eGrow = (window.__eGrow || 0) + 1;
    const oldN = _bm_eN > 0 ? _bm_eN - 1 : 0;
    let eCap = _bm_eCap;
    while (eCap < _bm_eN) eCap *= 2;
    _bm_eCap = eCap;
    const f2 = new Float32Array(eCap * _BM_E_F); f2.set(_bm_eF.subarray(0, oldN * _BM_E_F)); _bm_eF = f2;
    const c2 = new Uint32Array(eCap); c2.set(_bm_eCol.subarray(0, oldN)); _bm_eCol = c2;
    const i2 = new Int32Array(eCap * _bm_E_I); i2.set(_bm_eIn.subarray(0, oldN * _bm_E_I)); _bm_eIn = i2;
    const h2 = new Uint32Array(eCap); h2.set(_bm_eHi.subarray(0, oldN)); _bm_eHi = h2;
    const n2 = new Int32Array(eCap); n2.set(_bm_eNext.subarray(0, oldN)); _bm_eNext = n2;
    if (_bm_retain && eCap <= 262144) {
        _bmEF = f2; _bmECol = c2; _bmEIn = i2; _bmEHi = h2; _bmENext = n2;
    }
}

function _bmHashAt(M, o, hashQ) {
    return (
        Math.imul(Math.round(M[o] * hashQ) | 0, 73856093)
        ^ Math.imul(Math.round(M[o + 1] * hashQ) | 0, 19349663)
        ^ Math.imul(Math.round(M[o + 2] * hashQ) | 0, 83492791)
    ) >>> 0;
}

function _bmUnprojQuadScaleInto(M, hasM, fi, q, scale, invScale, persp0, fl0, w2, h2,
    i00, i01, i02, i10, i11, i12, i20, i21, i22, dMx, dMy, dMz) {
    const b = fi * 12;
    const sfl0 = scale * fl0;
    for (let k = 0; k < 4; k++) {
        const p = q[k];
        const z = p[2];
        const invK = persp0 ? Math.max(0.1, fl0 - z) / sfl0 : invScale;
        const x = (p[0] - w2) * invK;
        const y = (h2 - p[1]) * invK;
        const o = b + k * 3;
        M[o] = i00 * x + i01 * y + i02 * z + dMx;
        M[o + 1] = i10 * x + i11 * y + i12 * z + dMy;
        M[o + 2] = i20 * x + i21 * y + i22 * z + dMz;
    }
    hasM[fi] = 1;
}

function _bmExtractContacts(lines, scale, invScale, persp0, fl0, w2, h2,
    i00, i01, i02, i10, i11, i12, i20, i21, i22, dMx, dMy, dMz) {
    let lineRad2 = 0;
    const contactEdges = [];
    const sfl0 = scale * fl0;
    for (let li = 0; li < lines.length; li++) {
        const ln = lines[li];
        const zb = ln.zBias || 0;
        const pts = ln.pts;
        const mp = new Array(pts.length);
        const isPlugin = !!ln.plugin;
        for (let pi = 0; pi < pts.length; pi++) {
            const q2 = pts[pi];
            const z = q2[2] - zb;
            const invK = persp0 ? Math.max(0.1, fl0 - z) / sfl0 : invScale;
            const x = (q2[0] - w2) * invK;
            const y = (h2 - q2[1]) * invK;
            const px = i00 * x + i01 * y + i02 * z + dMx;
            const py = i10 * x + i11 * y + i12 * z + dMy;
            const pz = i20 * x + i21 * y + i22 * z + dMz;
            if (isPlugin) {
                const d2 = px * px + py * py + pz * pz;
                if (d2 > lineRad2) lineRad2 = d2;
            }
            mp[pi] = [px, py, pz];
        }
        const wA = ln.wA !== undefined ? ln.wA : (ln.w / Math.max(1e-6, scale));
        const cArr = [ln.c.r, ln.c.g, ln.c.b];
        const noInk = !!ln.noInk;
        for (let i2 = 0; i2 + 1 < mp.length; i2++) {
            contactEdges.push({ p0: mp[i2], p1: mp[i2 + 1], c: cArr, wA, noInk });
        }
    }
    return { contactEdges, lineRad2 };
}

function _bmUnNorm(v, sgn, i00, i01, i02, i10, i11, i12, i20, i21, i22) {
    const vx = v[0], vy = v[1], vz = v[2];
    const x = i00 * vx + i01 * vy + i02 * vz;
    const y = i10 * vx + i11 * vy + i12 * vz;
    const z = i20 * vx + i21 * vy + i22 * vz;
    const k = sgn / (Math.sqrt(x * x + y * y + z * z) || 1);
    return [x * k, y * k, z * k];
}

function _bmWSigned(fr, sgn) {
    if (!fr || !fr.w) return null;
    if (sgn < 0) return fr.wNeg || (fr.wNeg = [-fr.w[0], -fr.w[1], -fr.w[2]]);
    return fr.w;
}

function _bmCollectPieceFrames(faces, M, hasM, scale, invScale, persp0, fl0, w2, h2,
    i00, i01, i02, i10, i11, i12, i20, i21, i22, dMx, dMy, dMz, SM, mark) {
    mark('unprojectFrames');
    const pieceFrame = new Map();
    if (SM) {
        mark('rails');
        return pieceFrame;
    }
    const pieceRails = new Map();
    for (let fi = 0; fi < faces.length; fi++) {
        const f = faces[fi];
        if (f.pieceId === undefined || f.surf !== 0) continue;
        _bmUnprojQuadScaleInto(M, hasM, fi, f.q, scale, invScale, persp0, fl0, w2, h2,
            i00, i01, i02, i10, i11, i12, i20, i21, i22, dMx, dMy, dMz);
        let e = pieceRails.get(f.pieceId);
        if (!e) { e = { L: null, R: null, oB: f.oB, kAvg: f.kAvg, frames: null }; pieceRails.set(f.pieceId, e); }
        const st = f.st;
        if (f.ubA && f.waA && f.tvA) {
            if (!e.frames) e.frames = [];
            const frArr = e.frames;
            if (!frArr[st]) {
                frArr[st] = {
                    n: _bmUnNorm(f.ubA, 1, i00, i01, i02, i10, i11, i12, i20, i21, i22),
                    t: _bmUnNorm(f.tvA, 1, i00, i01, i02, i10, i11, i12, i20, i21, i22),
                    w: _bmUnNorm(f.waA, -1, i00, i01, i02, i10, i11, i12, i20, i21, i22),
                };
            }
            if (f.ubB && !frArr[st + 1]) {
                frArr[st + 1] = {
                    n: _bmUnNorm(f.ubB, 1, i00, i01, i02, i10, i11, i12, i20, i21, i22),
                    t: _bmUnNorm(f.tvB, 1, i00, i01, i02, i10, i11, i12, i20, i21, i22),
                    w: _bmUnNorm(f.waB, -1, i00, i01, i02, i10, i11, i12, i20, i21, i22),
                };
            }
        } else {
            if (!e.L) { e.L = []; e.R = []; }
            const s1 = st + 1;
            const b = fi * 12;
            const c0x = M[b], c0y = M[b + 1], c0z = M[b + 2];
            const c1x = M[b + 3], c1y = M[b + 4], c1z = M[b + 5];
            const c2x = M[b + 6], c2y = M[b + 7], c2z = M[b + 8];
            const c3x = M[b + 9], c3y = M[b + 10], c3z = M[b + 11];
            const l0 = e.L[st];
            if (l0) { l0[0] = c0x; l0[1] = c0y; l0[2] = c0z; } else e.L[st] = [c0x, c0y, c0z];
            const r0 = e.R[st];
            if (r0) { r0[0] = c1x; r0[1] = c1y; r0[2] = c1z; } else e.R[st] = [c1x, c1y, c1z];
            const l1 = e.L[s1];
            if (l1) { l1[0] = c3x; l1[1] = c3y; l1[2] = c3z; } else e.L[s1] = [c3x, c3y, c3z];
            const r1 = e.R[s1];
            if (r1) { r1[0] = c2x; r1[1] = c2y; r1[2] = c2z; } else e.R[s1] = [c2x, c2y, c2z];
        }
    }
    mark('rails');
    for (const [id, e] of pieceRails) {
        let frames = e.frames;
        if (!frames || e.L) {
            const eL = e.L || [];
            const eR = e.R || [];
            const ns2 = Math.max(eL.length, frames ? frames.length : 0);
            const cen = new Array(ns2);
            for (let k = 0; k < eL.length; k++) {
                const lk = eL[k], rk = eR[k];
                if (lk && rk) cen[k] = [(lk[0] + rk[0]) * 0.5, (lk[1] + rk[1]) * 0.5, (lk[2] + rk[2]) * 0.5];
            }
            const built = new Array(ns2);
            for (let k = 0; k < ns2; k++) {
                const src = frames && frames[k];
                if (src) { built[k] = src; continue; }
                const lk = eL[k], rk = eR[k];
                if (!lk || !rk) continue;
                const prev = cen[k - 1] || cen[k];
                const next = cen[k + 1] || cen[k];
                let tx = next[0] - prev[0], ty = next[1] - prev[1], tz = next[2] - prev[2];
                let tl = Math.sqrt(tx * tx + ty * ty + tz * tz);
                if (tl < 1e-9) { tx = 1; ty = 0; tz = 0; tl = 1; }
                const wx = rk[0] - lk[0], wy = rk[1] - lk[1], wz = rk[2] - lk[2];
                const nx = ty * wz - tz * wy, ny = tz * wx - tx * wz, nz = tx * wy - ty * wx;
                const nl = Math.sqrt(nx * nx + ny * ny + nz * nz) || 1;
                const wl = Math.sqrt(wx * wx + wy * wy + wz * wz) || 1;
                built[k] = {
                    n: [nx / nl, ny / nl, nz / nl],
                    t: [tx / tl, ty / tl, tz / tl],
                    w: [wx / wl, wy / wl, wz / wl],
                };
            }
            frames = built;
            if (!e.frames) {
                let ref = null;
                for (let k = 0; k < ns2; k++) if (frames[k]) { ref = frames[k].n; break; }
                if (ref) {
                    for (let k = 0; k < ns2; k++) {
                        const fr = frames[k];
                        if (fr && dotv(fr.n, ref) < 0) fr.n = [-fr.n[0], -fr.n[1], -fr.n[2]];
                    }
                }
            }
        }
        let wm0 = 0, wm1 = 0, wm2 = 0;
        let nm0 = 0, nm1 = 0, nm2 = 0;
        for (let k = 0; k < frames.length; k++) {
            const fr = frames[k];
            if (!fr) continue;
            const wv = fr.w; const nv = fr.n;
            wm0 += wv[0]; wm1 += wv[1]; wm2 += wv[2];
            nm0 += nv[0]; nm1 += nv[1]; nm2 += nv[2];
        }
        const wl = Math.sqrt(wm0 * wm0 + wm1 * wm1 + wm2 * wm2) || 1;
        const nl2 = Math.sqrt(nm0 * nm0 + nm1 * nm1 + nm2 * nm2) || 1;
        pieceFrame.set(id, {
            frames, oB: e.oB,
            wMean: [wm0 / wl, wm1 / wl, wm2 / wl],
            nMean: [nm0 / nl2, nm1 / nl2, nm2 / nl2],
        });
        e.L = null; e.R = null; e.frames = null;
    }
    return pieceFrame;
}

function _bmAssignFaceNormals(faces, M, hasM, nLenOf, pieceFrame, scale, VR, inv, invScale, persp0, fl0, w2, h2,
    i00, i01, i02, i10, i11, i12, i20, i21, i22, dMx, dMy, dMz, SM, smOff, rowsUnused) {
    const scNormalCheckOn = typeof window !== 'undefined' && window.__stationNormalCheck === true;
    const scStatNormTrack = typeof window !== 'undefined';
    let prevPieceId = undefined;
    let prevPieceFrame = null;
    for (let fi = 0; fi < faces.length; fi++) {
        const f = faces[fi];
        const mb = fi * 12;
        let m = null;
        let nx = 0; let ny = 0; let nz = 0;
        let isQuad = true;
        if (!hasM[fi]) {
            if (f.q.length === 4) {
                _bmUnprojQuadScaleInto(M, hasM, fi, f.q, scale, invScale, persp0, fl0, w2, h2,
                    i00, i01, i02, i10, i11, i12, i20, i21, i22, dMx, dMy, dMz);
            } else {
                isQuad = false;
                m = f.q.map((p) => apply(inv, unproject(p, scale)));
                for (let k = 0; k < m.length; k++) {
                    const c = m[k]; const o = mb + k * 3;
                    M[o] = c[0]; M[o + 1] = c[1]; M[o + 2] = c[2];
                }
                hasM[fi] = 1;
            }
        }
        const pidF = f.pieceId;
        let pf = null;
        if (pidF !== undefined) {
            if (pidF !== prevPieceId) {
                prevPieceId = pidF;
                prevPieceFrame = pieceFrame.get(pidF) || null;
            }
            pf = prevPieceFrame;
        }
        const frA = pf && pf.frames ? pf.frames[f.st] : null;
        const frB = pf && pf.frames ? pf.frames[f.st + 1] : null;
        const isRibFace = (f.surf === 0 || f.surf === 1);
        let nLen = 0;
        if (SM || !isQuad || !frA || !isRibFace) {
            if (isQuad) {
                const x0 = M[mb], y0 = M[mb + 1], z0 = M[mb + 2];
                const x1 = M[mb + 3], y1 = M[mb + 4], z1 = M[mb + 5];
                const x2 = M[mb + 6], y2 = M[mb + 7], z2 = M[mb + 8];
                const x3 = M[mb + 9], y3 = M[mb + 10], z3 = M[mb + 11];
                nx = (y0 - y1) * (z0 + z1) + (y1 - y2) * (z1 + z2)
                   + (y2 - y3) * (z2 + z3) + (y3 - y0) * (z3 + z0);
                ny = (z0 - z1) * (x0 + x1) + (z1 - z2) * (x1 + x2)
                   + (z2 - z3) * (x2 + x3) + (z3 - z0) * (x3 + x0);
                nz = (x0 - x1) * (y0 + y1) + (x1 - x2) * (y1 + y2)
                   + (x2 - x3) * (y2 + y3) + (x3 - x0) * (y3 + y0);
            } else {
                for (let i2 = 0; i2 < m.length; i2++) {
                    const a2 = m[i2];
                    const b2 = m[(i2 + 1) % m.length];
                    nx += (a2[1] - b2[1]) * (a2[2] + b2[2]);
                    ny += (a2[2] - b2[2]) * (a2[0] + b2[0]);
                    nz += (a2[0] - b2[0]) * (a2[1] + b2[1]);
                }
            }
            nLen = len3(nx, ny, nz);
            nLenOf[fi] = nLen;
        }
        if (SM && f.surf !== undefined && f.surf <= 10) {
            const k4 = SM.faceStation[fi + smOff] * 16;
            const st4 = SM.stations;
            const on = [0, 0, 0];
            if (STICK_AXIS_OFF[f.surf] >= 0) {
                stickFaceNormalInto(SM, fi + smOff, f.surf, on);
            } else if (f.surf === 6) {
                const v1x = st4[k4 + 4] - st4[k4];
                const v1y = st4[k4 + 5] - st4[k4 + 1];
                const v1z = st4[k4 + 6] - st4[k4 + 2];
                const v2x = st4[k4 + 8] - st4[k4];
                const v2y = st4[k4 + 9] - st4[k4 + 1];
                const v2z = st4[k4 + 10] - st4[k4 + 2];
                const snx = v1y * v2z - v1z * v2y;
                const sny = v1z * v2x - v1x * v2z;
                const snz = v1x * v2y - v1y * v2x;
                const snl = Math.sqrt(snx * snx + sny * sny + snz * snz) || 1;
                on[0] = snx / snl; on[1] = sny / snl; on[2] = snz / snl;
            } else {
                const broad4 = f.surf < 2;
                const sgn4 = (f.surf === 2) ? -1 : 1;
                const top4 = f.top === undefined ? 1 : f.top;
                const flip4 = (broad4 && top4 < 0.5) ? -1 : 1;
                for (let a4 = 0; a4 < 3; a4 += 1) {
                    on[a4] = (broad4 ? st4[k4 + 4 + a4] : -st4[k4 + 8 + a4] * sgn4) * flip4;
                }
            }
            f._outN = on;
            f._inkN = on;
            f._emitOK = 1;
            if (scStatNormTrack) window.__stationNormals = (window.__stationNormals || 0) + 1;
            continue;
        }
        const sideSign = f.surf === 2 ? -1 : 1;
        const isRibSide = !f.stick && (f.surf === 2 || f.surf === 3);
        const broadFace = !f.stick && isRibFace;
        const wFlat = (!rowsUnused && isRibSide && pf && pf.wMean)
            ? (sideSign < 0
                ? (pf.wMeanNeg || (pf.wMeanNeg = [-pf.wMean[0], -pf.wMean[1], -pf.wMean[2]]))
                : pf.wMean)
            : null;
        let nn;
        let nnOwn = false;
        let wsA = null;
        if (frA && isRibFace) {
            nn = frA.n;
        } else if (isRibSide && (wsA = _bmWSigned(frA, sideSign))) {
            nn = wsA;
        } else {
            const nl = nLen || 1;
            nn = [nx / nl, ny / nl, nz / nl];
            nnOwn = true;
            if ((f.stick || f.cap) && f.nl !== undefined) {
                const rn = applyInto(_bmRN, VR, nn);
                if (f.cap) {
                    _bmM0[0] = M[mb]; _bmM0[1] = M[mb + 1]; _bmM0[2] = M[mb + 2];
                    applyInto(_bmVS, VR, _bmM0);
                    const vdF = viewVecAt(_bmVS);
                    if ((dotv(rn, vdF) < 0) !== (f.nl < 0)) nn = negOf(nn, true);
                } else {
                    const dot = (rn[0] * LIT_L[0] + rn[1] * LIT_L[1] + rn[2] * LIT_L[2]) / LIT_LM;
                    if ((dot < 0) !== (f.nl < 0)) nn = negOf(nn, true);
                }
            } else if (f.oB !== undefined && f.oB !== 0) {
                _bmM0[0] = M[mb]; _bmM0[1] = M[mb + 1]; _bmM0[2] = M[mb + 2];
                applyInto(_bmVS, VR, _bmM0);
                const zAtCapture = dotv(applyInto(_bmRN, VR, nn), viewVecAt(_bmVS));
                if ((zAtCapture < 0) !== (f.oB < 0)) nn = negOf(nn, true);
            }
        }
        const topF = f.top === undefined ? 1 : f.top;
        if (broadFace && topF < 0.5) {
            f._outN = nnOwn
                ? negOf(nn, true)
                : (frA.nNeg || (frA.nNeg = [-nn[0], -nn[1], -nn[2]]));
        } else {
            f._outN = nn;
        }
        f._inkN = f._outN;
        if (scNormalCheckOn
            && stationCoverMesh && stationCoverMesh.faceCount === faces.length
            && f.surf !== undefined && f.surf < 4) {
            const D = (window.__stationNormalDiff = window.__stationNormalDiff
                || { faces: 0, worst: 0, at: null });
            const k9 = stationCoverMesh.faceStation[fi] * 16;
            const s9 = stationCoverMesh.stations;
            const br = f.surf < 2;
            const sg9 = (f.surf === 2) ? -1 : 1;
            const tp = f.top === undefined ? 1 : f.top;
            const fl = (br && tp < 0.5) ? -1 : 1;
            D.faces += 1;
            for (let a9 = 0; a9 < 3; a9 += 1) {
                const v9 = (br ? s9[k9 + 4 + a9] : -s9[k9 + 8 + a9] * sg9) * fl;
                const d9 = Math.abs(v9 - f._outN[a9]);
                if (d9 > D.worst) {
                    D.worst = d9;
                    D.at = `face ${fi} surf ${f.surf} station ${k9 / 16}`;
                }
            }
        }
        if (!rowsUnused) {
            let tt = null;
            if (!(frA && (broadFace || isRibSide))) {
                let tv;
                if (f.tan) {
                    _bmTS[0] = f.tan[0] / scale; _bmTS[1] = -f.tan[1] / scale; _bmTS[2] = f.tan[2];
                    tv = applyInto(_bmTV, inv, _bmTS);
                } else {
                    tv = _bmTX;
                }
                const tl = len3(tv[0], tv[1], tv[2]) || 1;
                tt = [tv[0] / tl, tv[1] / tl, tv[2] / tl];
            }
            const nA = isRibFace ? (frA ? frA.n : nn) : (isRibSide ? (wsA || _bmWSigned(frA, sideSign) || nn) : nn);
            const nB = isRibFace ? (frB ? frB.n : nA)
                : (isRibSide ? (_bmWSigned(frB, sideSign) || nA) : nA);
            const nFlat = isRibFace ? ((pf && pf.nMean) || nA)
                : (isRibSide ? (wFlat || wsA || _bmWSigned(frA, sideSign) || nn) : nn);
            const tA = (frA && (isRibFace || isRibSide)) ? frA.t : tt;
            const tB = (frB && (isRibFace || isRibSide)) ? frB.t : tA;
            f._nA = nA; f._nB = nB; f._nFlat = nFlat; f._tA = tA; f._tB = tB;
        }
        f._emitOK = 1;
    }
}

function _bmEmitFillRows(faces, M, rowsUnused, data) {
    if (rowsUnused) {
        for (let fi = 0; fi < faces.length; fi++) {
            const f = faces[fi];
            if (!f._emitOK) continue;
            f.q = null;
        }
        return 0;
    }
    const dbuf = data.buffer;
    const df32 = new Float32Array(dbuf);
    const di32 = new Int32Array(dbuf);
    const di16 = new Int16Array(dbuf);
    const du8 = new Uint8Array(dbuf);
    let foIdx = 0;
    for (let fi = 0; fi < faces.length; fi++) {
        const f = faces[fi];
        if (!f._emitOK) continue;
        const mb = fi * 12;
        const c = f.c;
        const nA = f._nA; const nB = f._nB;
        const tA = f._tA; const tB = f._tB;
        const fo = f._outN || nA;
        const nf = f._nFlat || nA;
        const fw = foIdx * FILL_WORDS, fh = foIdx * FILL_I16S, fb = foIdx * FILL_BYTES;
        df32[fw] = M[mb]; df32[fw + 1] = M[mb + 1]; df32[fw + 2] = M[mb + 2];
        df32[fw + 3] = M[mb + 3]; df32[fw + 4] = M[mb + 4]; df32[fw + 5] = M[mb + 5];
        df32[fw + 6] = M[mb + 6]; df32[fw + 7] = M[mb + 7]; df32[fw + 8] = M[mb + 8];
        df32[fw + 9] = M[mb + 9]; df32[fw + 10] = M[mb + 10]; df32[fw + 11] = M[mb + 11];
        di32[fw + 12] = _octPack(nA[0], nA[1], nA[2]);
        di32[fw + 13] = _octPack(nB[0], nB[1], nB[2]);
        di32[fw + 14] = _octPack(tA[0], tA[1], tA[2]);
        di32[fw + 15] = _octPack(tB[0], tB[1], tB[2]);
        di32[fw + 16] = _octPack(fo[0], fo[1], fo[2]);
        di32[fw + 17] = _octPack(nf[0], nf[1], nf[2]);
        di16[fh + 36] = _q15(f.oB);
        di16[fh + 37] = _q15(f.oLb);
        di16[fh + 38] = _q15(f.oT);
        di16[fh + 39] = _q15(f.kAvg);
        du8[fb + 80] = _u8(c.r); du8[fb + 81] = _u8(c.g); du8[fb + 82] = _u8(c.b);
        du8[fb + 83] = (f.colMode || 0) & 255;
        const fTop = f.top === undefined ? 1 : (f.top > 0.5 ? 1 : 0);
        du8[fb + 84] = fTop | (f.stick ? 2 : 0) | (f.side ? 4 : 0) | (f.cap ? 8 : 0)
            | (f.sheetA ? 16 : 0) | (f.sheetB ? 32 : 0);
        du8[fb + 85] = (f.two ? 1 : 0) + (f.unlit ? 2 : 0) + (f.plate ? 4 : 0) + (f.disc ? 8 : 0);
        du8[fb + 86] = _u8((f.iMul === undefined ? 1 : f.iMul) * 100);
        du8[fb + 87] = 0;
        df32[fw + 22] = f.res || 0;
        df32[fw + 23] = f.pal === undefined ? -1 : f.pal;
        foIdx++;
        f.q = null;
    }
    return foIdx;
}

function _bmWeldInterior(faces, M, hasM, nFaces, scProbeOn, wantOutline, hashQ, retainScratch, H, hasH) {
    let hasStepQuad = false;
    let nCaps = 0; let nRibs = 0;
    let nWeldCand = 0;
    const weldList = (!scProbeOn && wantOutline)
        ? (_bmWeldCands.length >= nFaces ? _bmWeldCands : (_bmWeldCands = new Int32Array(nFaces)))
        : null;
    for (let fi = 0; fi < faces.length; fi++) {
        const f = faces[fi];
        if (f.surf !== undefined) {
            if (f.surf >= 4) nCaps += 1; else nRibs += 1;
        }
        if (f.gA && f.gB) hasStepQuad = true;
        if (f.cap || f.stick || f.plate || f.surf === undefined) {
            if (weldList) weldList[nWeldCand] = fi;
            nWeldCand += 1;
        }
    }
    if (hasStepQuad) {
        const normDonor = new Map();
        for (let fi = 0; fi < faces.length; fi++) {
            const f = faces[fi];
            if (!(f.gA && f.gB) && f.pieceId !== undefined && f.surf !== undefined && f._inkN) {
                const k2 = f.pieceId * 16 + f.surf;
                if (!normDonor.has(k2)) normDonor.set(k2, f._inkN);
            }
        }
        for (let fi = 0; fi < faces.length; fi++) {
            const f = faces[fi];
            if (!(f.gA && f.gB)) continue;
            const d = normDonor.get(f.pieceId * 16 + f.surf);
            if (d) f._inkN = d;
        }
    }
    let nInterior = 0;
    if (wantOutline && (scProbeOn || nWeldCand > 0)) {
        const fsCap = _bmPow2(scProbeOn ? nFaces * 2 : nWeldCand * 2, scProbeOn ? 1024 : 64);
        const fsMask = fsCap - 1;
        const fsKeyA = _bmFsKeyA.length >= fsCap ? _bmFsKeyA : new Uint32Array(fsCap);
        const fsKeyB = _bmFsKeyB.length >= fsCap ? _bmFsKeyB : new Uint32Array(fsCap);
        const fsVal = _bmFsVal.length >= fsCap ? _bmFsVal : new Int32Array(fsCap);
        if (retainScratch && fsCap <= 262144) {
            if (fsKeyA !== _bmFsKeyA) _bmFsKeyA = fsKeyA;
            if (fsKeyB !== _bmFsKeyB) _bmFsKeyB = fsKeyB;
            if (fsVal !== _bmFsVal) _bmFsVal = fsVal;
        }
        fsVal.fill(-1, 0, fsCap);
        const loopLim = scProbeOn ? faces.length : nWeldCand;
        for (let wi = 0; wi < loopLim; wi++) {
            const fi = scProbeOn ? wi : weldList[wi];
            const f = faces[fi];
            if (!hasM[fi]) continue;
            if (f.sheetA && f.sheetB) continue;
            const base = fi * 12;
            const c0 = (Math.imul(Math.round(M[base] * hashQ) | 0, 73856093) ^ Math.imul(Math.round(M[base + 1] * hashQ) | 0, 19349663) ^ Math.imul(Math.round(M[base + 2] * hashQ) | 0, 83492791)) >>> 0;
            const c1 = (Math.imul(Math.round(M[base + 3] * hashQ) | 0, 73856093) ^ Math.imul(Math.round(M[base + 4] * hashQ) | 0, 19349663) ^ Math.imul(Math.round(M[base + 5] * hashQ) | 0, 83492791)) >>> 0;
            const c2 = (Math.imul(Math.round(M[base + 6] * hashQ) | 0, 73856093) ^ Math.imul(Math.round(M[base + 7] * hashQ) | 0, 19349663) ^ Math.imul(Math.round(M[base + 8] * hashQ) | 0, 83492791)) >>> 0;
            const c3 = (Math.imul(Math.round(M[base + 9] * hashQ) | 0, 73856093) ^ Math.imul(Math.round(M[base + 10] * hashQ) | 0, 19349663) ^ Math.imul(Math.round(M[base + 11] * hashQ) | 0, 83492791)) >>> 0;
            if (H) {
                const hb = fi * 4;
                H[hb] = c0; H[hb + 1] = c1; H[hb + 2] = c2; H[hb + 3] = c3;
                hasH[fi] = 1;
            }
            const a = (c0 + c1 + c2 + c3) >>> 0;
            const b = (1 ^ c0 ^ c1 ^ c2 ^ c3) >>> 0;
            if (scProbeOn) f._fkey = a * 4294967296 + b;
            let idx = ((Math.imul(a, 2654435761) ^ b) >>> 0) & fsMask;
            let prev = fsVal[idx];
            while (prev >= 0 && (fsKeyA[idx] !== a || fsKeyB[idx] !== b)) {
                idx = (idx + 1) & fsMask;
                prev = fsVal[idx];
            }
            if (prev < 0) {
                fsKeyA[idx] = a; fsKeyB[idx] = b; fsVal[idx] = fi;
                continue;
            }
            const p = faces[prev];
            if (!p._interior) { p._interior = 1; nInterior++; }
            if (!f._interior) { f._interior = 1; nInterior++; }
        }
    }
    if (typeof window !== 'undefined' && window.__scProbe) {
        const kinds = new Map();
        for (const f of faces) {
            if (f._fkey === undefined || !f._fkey) continue;
            let e = kinds.get(f._fkey);
            if (!e) kinds.set(f._fkey, e = { a: 0, b: 0 });
            if (f.sc) e.a++; else e.b++;
        }
        let welds = 0; let mixed = 0;
        for (const e of kinds.values()) {
            if (e.a + e.b < 2) continue;
            welds++;
            if (e.a && e.b) mixed++;
        }
        const P = window.__scProbe;
        P.welds = (P.welds || 0) + welds;
        P.mixedWelds = (P.mixedWelds || 0) + mixed;
        P.scFaces = (P.scFaces || 0) + faces.filter((f) => f.sc).length;
        P.stickFaces = (P.stickFaces || 0) + faces.filter((f) => f.stick).length;
        P.faces = (P.faces || 0) + faces.length;
    }
    return { nInterior, nCaps, nRibs };
}

function _bmPrepEdgeState(nFaces, edgeFactor, retainScratch, scProbeOn) {
    let gCap = Math.max(1024, (nFaces * edgeFactor) | 0);
    _bm_retain = retainScratch;
    _bm_E_I = stationDraw ? 10 : 6;
    _bm_E_RES = stationDraw ? 9 : 5;
    let gHead = _bmGHead.length >= gCap ? _bmGHead : new Int32Array(gCap);
    let gTail = _bmGTail.length >= gCap ? _bmGTail : new Int32Array(gCap);
    if (gHead.length > gCap && gTail.length > gCap) {
        gCap = Math.min(gHead.length, gTail.length);
    }
    if (retainScratch) {
        if (gHead !== _bmGHead) _bmGHead = gHead;
        if (gTail !== _bmGTail) _bmGTail = gTail;
    }
    const emCap = _bmPow2(gCap * 2);
    const emKey = _bmEmKey.length >= emCap ? _bmEmKey : new Uint32Array(emCap);
    const emVal = _bmEmVal.length >= emCap ? _bmEmVal : new Int32Array(emCap);
    if (retainScratch && emCap <= 262144) {
        if (emKey !== _bmEmKey) _bmEmKey = emKey;
        if (emVal !== _bmEmVal) _bmEmVal = emVal;
    }
    emVal.fill(-1, 0, emCap);
    let eCap = gCap;
    const needEF = eCap * _BM_E_F;
    const needEI = eCap * _bm_E_I;
    const eF = _bmEF.length >= needEF ? _bmEF : new Float32Array(needEF);
    const eCol = _bmECol.length >= eCap ? _bmECol : new Uint32Array(eCap);
    const eIn = _bmEIn.length >= needEI ? _bmEIn : new Int32Array(needEI);
    const eHi = _bmEHi.length >= eCap ? _bmEHi : new Uint32Array(eCap);
    const eNext = _bmENext.length >= eCap ? _bmENext : new Int32Array(eCap);
    const minSharedE = Math.min(
        Math.floor(eF.length / _BM_E_F),
        eCol.length,
        Math.floor(eIn.length / _bm_E_I),
        eHi.length,
        eNext.length
    );
    if (minSharedE > eCap) eCap = minSharedE;
    if (retainScratch) {
        if (eF !== _bmEF) _bmEF = eF;
        if (eCol !== _bmECol) _bmECol = eCol;
        if (eIn !== _bmEIn) _bmEIn = eIn;
        if (eHi !== _bmEHi) _bmEHi = eHi;
        if (eNext !== _bmENext) _bmENext = eNext;
    }
    _bm_gCap = gCap; _bm_gN = 0; _bm_gHead = gHead; _bm_gTail = gTail;
    _bm_emCap = emCap; _bm_emMask = emCap - 1; _bm_emKey = emKey; _bm_emVal = emVal;
    _bm_eCap = eCap; _bm_eN = 0; _bm_eF = eF; _bm_eCol = eCol; _bm_eIn = eIn; _bm_eHi = eHi; _bm_eNext = eNext;
    _bm_eSc = scProbeOn ? {} : null;
    _bm_eOther = scProbeOn ? {} : null;
}

function _bmPushFaceEdge(M, lo, other, oa, ob, addBits, fInkN, fRes, fPal, fCol) {
    let slot = (Math.imul(lo, 2654435761) >>> 0) & _bm_emMask;
    let g = _bm_emVal[slot];
    while (g >= 0 && _bm_emKey[slot] !== lo) {
        slot = (slot + 1) & _bm_emMask;
        g = _bm_emVal[slot];
    }
    if (g < 0) {
        g = _bm_gN++;
        if (_bm_gN > _bm_gCap) _bmGGrow();
        _bm_gHead[g] = -1; _bm_gTail[g] = -1;
        _bm_emKey[slot] = lo; _bm_emVal[slot] = g;
        if (_bm_gN * 2 >= _bm_emCap) _bmEmGrow();
    }
    let e = -1;
    const eHi = _bm_eHi; const eNext = _bm_eNext;
    for (let x = _bm_gHead[g]; x >= 0; x = eNext[x]) {
        if (eHi[x] === other) { e = x; break; }
    }
    if (e < 0) {
        e = _bm_eN++;
        if (_bm_eN > _bm_eCap) _bmEGrow();
        const f0 = e * _BM_E_F;
        const eF0 = _bm_eF;
        eF0[f0] = M[oa]; eF0[f0 + 1] = M[oa + 1]; eF0[f0 + 2] = M[oa + 2];
        eF0[f0 + 3] = M[ob]; eF0[f0 + 4] = M[ob + 1]; eF0[f0 + 5] = M[ob + 2];
        const i0 = e * _bm_E_I;
        const eIn0 = _bm_eIn;
        eIn0[i0] = 0; eIn0[i0 + 1] = 0; eIn0[i0 + 2] = 0;
        eIn0[i0 + 3] = -1; eIn0[i0 + 4] = 0;
        eIn0[i0 + _bm_E_RES] = fRes;
        if (stationDraw) {
            eIn0[i0 + 5] = oa; eIn0[i0 + 6] = ob;
            eIn0[i0 + 7] = -1; eIn0[i0 + 8] = -1;
        }
        _bm_eHi[e] = other; _bm_eNext[e] = -1;
        if (_bm_gTail[g] < 0) _bm_gHead[g] = e; else _bm_eNext[_bm_gTail[g]] = e;
        _bm_gTail[g] = e;
    }
    const eb = e * _bm_E_I;
    const ef = e * _BM_E_F;
    const eIn = _bm_eIn;
    const eF = _bm_eF;
    const ghost = (addBits & _BM_AB_GHOST) !== 0;
    let bits = eIn[eb + 4];
    if (!ghost) eIn[eb]++;
    bits |= (addBits & 2047);
    if (_bm_eSc) { if (addBits & _BM_AB_SC) _bm_eSc[e] = 1; else _bm_eOther[e] = 1; }
    if (eIn[eb + 3] < 0 && fPal !== undefined && fPal >= 0) eIn[eb + 3] = fPal;
    if (!(bits & _BM_EB_COL) && fCol && !ghost) {
        bits |= _BM_EB_COL;
        _bm_eCol[e] = (_u8(fCol.r) | (_u8(fCol.g) << 8) | (_u8(fCol.b) << 16)) >>> 0;
    }
    eIn[eb + 1]++;
    const nc = eIn[eb + 2];
    if (nc === 0) {
        if (fInkN) {
            eF[ef + 6] = fInkN[0]; eF[ef + 7] = fInkN[1]; eF[ef + 8] = fInkN[2];
            bits |= _BM_EB_N0;
        }
        if (stationDraw) eIn[eb + 7] = (oa / 12) | 0;
        eIn[eb + 2] = 1;
    } else if (nc === 1) {
        if (fInkN) {
            eF[ef + 9] = fInkN[0]; eF[ef + 10] = fInkN[1]; eF[ef + 11] = fInkN[2];
            bits |= _BM_EB_N1;
        }
        if (stationDraw) eIn[eb + 8] = (oa / 12) | 0;
        eIn[eb + 2] = 2;
    }
    eIn[eb + 4] = bits;
}

function _bmCollectActiveEdges(faces, M, hasM, H, hasH, nLenOf, nRibs, richMode, hashQ, deferGhost, retainScratch) {
    let ghLo = null; let ghHi = null; let ghFi = null;
    let ghCap = 0; let ghN = 0;
    if (deferGhost && nRibs > 0) {
        ghCap = Math.max(64, nRibs * 2);
        ghLo = _bmGhLo.length >= ghCap ? _bmGhLo : new Uint32Array(ghCap);
        ghHi = _bmGhHi.length >= ghCap ? _bmGhHi : new Uint32Array(ghCap);
        ghFi = _bmGhFi.length >= ghCap ? _bmGhFi : new Uint32Array(ghCap);
        if (retainScratch) {
            if (ghLo !== _bmGhLo) _bmGhLo = ghLo;
            if (ghHi !== _bmGhHi) _bmGhHi = ghHi;
            if (ghFi !== _bmGhFi) _bmGhFi = ghFi;
        }
    }
    const ownLo = _bmOwnLo; const ownHi = _bmOwnHi;
    for (let fi = 0; fi < faces.length; fi++) {
        const f = faces[fi];
        if (!hasM[fi] || f._interior) continue;
        const stepQuad = !!(f.gA && f.gB);
        const mBase = fi * 12;
        if ((f.surf === undefined || f.surf >= 2) && nLenOf[fi] < 1e-6) continue;
        const alongOnly = !f.stick && f.surf !== undefined && f.surf < 4 && !f.fullOutline;
        const fInkN = f._inkN; const fStick = !!f.stick;
        const fPal = f.palInk === undefined ? f.pal : f.palInk;
        const fCol = f.c || null;
        const fRes = f.res || 0;
        const baseBits = (f.noInk ? _BM_EB_NOINK : 0)
            | (fStick ? _BM_EB_STICK : 0)
            | (f.sc ? _BM_AB_SC : 0);
        const realBits = baseBits
            | (f.two ? _BM_EB_TWO : 0)
            | (f.fullOutline ? _BM_EB_FULL : 0)
            | (f.outerOnly ? _BM_EB_OUTER : 0);
        const ribCross = !fStick && richMode && f.surf !== undefined && f.surf < 4;
        let h0, h1, h2, h3;
        if (hasH && hasH[fi]) {
            const hb = fi * 4;
            h0 = H[hb]; h1 = H[hb + 1]; h2 = H[hb + 2]; h3 = H[hb + 3];
        } else {
            h0 = _bmHashAt(M, mBase, hashQ); h1 = _bmHashAt(M, mBase + 3, hashQ);
            h2 = _bmHashAt(M, mBase + 6, hashQ); h3 = _bmHashAt(M, mBase + 9, hashQ);
        }
        const allDistinct = (h0 !== h1 && h1 !== h2 && h2 !== h3 && h3 !== h0
            && h0 !== h2 && h1 !== h3);
        let ownN = 0;
        for (let i2 = 0; i2 < 4; i2++) {
            if (stepQuad && (i2 === 0 || i2 === 2)) continue;
            const ka = i2 === 0 ? h0 : i2 === 1 ? h1 : i2 === 2 ? h2 : h3;
            const kb = i2 === 0 ? h1 : i2 === 1 ? h2 : i2 === 2 ? h3 : h0;
            if (ka === kb) continue;
            const lo = ka < kb ? ka : kb;
            const other = ka < kb ? kb : ka;
            if (!allDistinct) {
                let dup = false;
                for (let k2 = 0; k2 < ownN; k2++) {
                    if (ownLo[k2] === lo && ownHi[k2] === other) { dup = true; break; }
                }
                if (dup) continue;
                if (ownN < 4) { ownLo[ownN] = lo; ownHi[ownN] = other; ownN++; }
            }
            const ghost = alongOnly && (i2 === 0 || i2 === 2);
            if (ghost && deferGhost) {
                if (ghN >= ghCap) {
                    ghCap = Math.max(ghCap * 2, ghN + 64);
                    const l2 = new Uint32Array(ghCap); l2.set(ghLo.subarray(0, ghN)); ghLo = l2;
                    const h2b = new Uint32Array(ghCap); h2b.set(ghHi.subarray(0, ghN)); ghHi = h2b;
                    const f2b = new Uint32Array(ghCap); f2b.set(ghFi.subarray(0, ghN)); ghFi = f2b;
                    if (retainScratch) { _bmGhLo = ghLo; _bmGhHi = ghHi; _bmGhFi = ghFi; }
                }
                ghLo[ghN] = lo; ghHi[ghN] = other; ghFi[ghN] = (fi << 2) | i2; ghN++;
                continue;
            }
            const oa = mBase + i2 * 3;
            const ob = mBase + ((i2 + 1) & 3) * 3;
            const seamCross = (i2 === 0 && f.gA) || (i2 === 2 && f.gB);
            const crossEdge = ribCross && (i2 === 0 || i2 === 2);
            const addBits = (ghost ? (baseBits | _BM_AB_GHOST) : realBits)
                | (seamCross ? _BM_EB_SEAM : 0)
                | (crossEdge ? _BM_EB_CROSS : _BM_EB_ALONG);
            _bmPushFaceEdge(M, lo, other, oa, ob, addBits, fInkN, fRes, fPal, fCol);
        }
    }
    return { ghLo, ghHi, ghFi, ghN };
}

function _bmResolveDeferredGhosts(faces, ghLo, ghHi, ghFi, ghN, richMode) {
    const emMask = _bm_emMask;
    const emKey = _bm_emKey;
    const emVal = _bm_emVal;
    const gHead = _bm_gHead;
    const eHi = _bm_eHi;
    const eNext = _bm_eNext;
    const eIn = _bm_eIn;
    const eF = _bm_eF;
    const E_I = _bm_E_I;
    const E_F = _BM_E_F;
    for (let gi = 0; gi < ghN; gi++) {
        const lo = ghLo[gi];
        let slot = (Math.imul(lo, 2654435761) >>> 0) & emMask;
        let g = emVal[slot];
        while (g >= 0 && emKey[slot] !== lo) {
            slot = (slot + 1) & emMask;
            g = emVal[slot];
        }
        if (g < 0) continue;
        const other = ghHi[gi];
        let e = -1;
        for (let x = gHead[g]; x >= 0; x = eNext[x]) {
            if (eHi[x] === other) { e = x; break; }
        }
        if (e < 0) continue;
        const pack = ghFi[gi];
        const f = faces[pack >>> 2];
        const i2 = pack & 3;
        const eb = e * E_I;
        const ef = e * E_F;
        let bits = eIn[eb + 4];
        if (f.noInk) bits |= _BM_EB_NOINK;
        if ((i2 === 0 && f.gA) || (i2 === 2 && f.gB)) bits |= _BM_EB_SEAM;
        if (richMode) bits |= _BM_EB_CROSS; else bits |= _BM_EB_ALONG;
        const fPal = f.palInk === undefined ? f.pal : f.palInk;
        if (eIn[eb + 3] < 0 && fPal !== undefined && fPal >= 0) eIn[eb + 3] = fPal;
        eIn[eb + 1]++;
        const nc = eIn[eb + 2];
        const fInkN = f._inkN;
        if (nc === 0) {
            if (fInkN) { eF[ef + 6] = fInkN[0]; eF[ef + 7] = fInkN[1]; eF[ef + 8] = fInkN[2]; bits |= _BM_EB_N0; }
            eIn[eb + 2] = 1;
        } else if (nc === 1) {
            if (fInkN) { eF[ef + 9] = fInkN[0]; eF[ef + 10] = fInkN[1]; eF[ef + 11] = fInkN[2]; bits |= _BM_EB_N1; }
            eIn[eb + 2] = 2;
        }
        eIn[eb + 4] = bits;
    }
}

function _bmPutContactEdge(c, always, col, w, ed, ef32, ei16, eu8, ei) {
    const ew = ei * EDGE_WORDS, eh = ei * EDGE_I16S, ebu = ei * EDGE_BYTES;
    ef32[ew] = c.p0[0]; ef32[ew + 1] = c.p0[1]; ef32[ew + 2] = c.p0[2];
    ef32[ew + 3] = c.p1[0]; ef32[ew + 4] = c.p1[1]; ef32[ew + 5] = c.p1[2];
    ei16[eh + 12] = 0; ei16[eh + 13] = 0; ei16[eh + 14] = 32767;
    ei16[eh + 16] = 0; ei16[eh + 17] = 0; ei16[eh + 18] = 32767;
    ef32[ew + 10] = -1;
    ef32[ew + 11] = -1;
    if (_IS_LE) {
        ed[ew + 12] = ((_u8(col[0]) | (_u8(col[1]) << 8) | (_u8(col[2]) << 16)) >>> 0)
            | (((always + 1) & 7) << 24);
    } else {
        eu8[ebu + 48] = _u8(col[0]); eu8[ebu + 49] = _u8(col[1]); eu8[ebu + 50] = _u8(col[2]);
        eu8[ebu + 51] = (always + 1) & 7;
    }
    ef32[ew + 13] = w;
    return ei + 1;
}

function _bmEmitEdgeRows(P0, wantOutline, contactEdges, nFaces, nInterior, nCaps, nRibs) {
    if (typeof window !== 'undefined' && window.__scProbe) {
        let both = 0;
        for (const k of Object.keys(_bm_eSc)) if (_bm_eOther[k]) both++;
        const P = window.__scProbe;
        P.edgesBothKinds = (P.edgesBothKinds || 0) + both;
        P.edges = (P.edges || 0) + _bm_eN;
    }
    const creaseDeg = P0.creaseDeg;
    const creaseCos = Math.cos(creaseDeg * Math.PI / 180);
    const richDeg = RICH_CREASE_DEG;
    const richCos = RICH_CREASE_COS;
    edgeRichPreset = !!P0.rich;
    const edgeTotal = _bm_eN;
    const edgeFlipFirst = typeof window !== 'undefined' && !!window.__edgeFlipFirst;
    const ed = new Uint32Array((edgeTotal + contactEdges.length * 2) * ED_FLOATS);
    const edBuf = ed.buffer;
    const ef32 = new Float32Array(edBuf);
    const ei16 = new Int16Array(edBuf);
    const eu8 = new Uint8Array(edBuf);
    const edgeSrc = stationDraw
        ? new Int32Array((edgeTotal + contactEdges.length * 2) * ED_SRC).fill(-1)
        : null;
    const eF = _bm_eF; const eCol = _bm_eCol; const eIn = _bm_eIn;
    const gHead = _bm_gHead; const eNext = _bm_eNext;
    const gN = _bm_gN; const E_I = _bm_E_I; const E_RES = _bm_E_RES; const E_F = _BM_E_F;
    const eA = _bmEA; const eB = _bmEB;
    const creaseCosM = creaseDeg < 180 ? Math.round(creaseCos * 1e6) : -1;
    let so = 0;
    let ei = 0;
    let nBoundary = 0;
    let nCrease = 0;
    let nNonManifold = 0;
    let nGhostOnly = 0;
    for (let g = 0; g < gN; g++) for (let e = gHead[g]; e >= 0; e = eNext[e]) {
        const eb = e * E_I;
        const ef = e * E_F;
        const bits = eIn[eb + 4];
        const byLetter = (bits & _BM_EB_CROSS) && !(bits & _BM_EB_ALONG);
        const revive = !eIn[eb] && byLetter && stationDraw
            && !(bits & _BM_EB_NOINK) && !(bits & _BM_EB_SEAM) && eIn[eb + 5] >= 0;
        if (!revive && (!eIn[eb] || (bits & _BM_EB_NOINK) || (bits & _BM_EB_SEAM))) {
            nGhostOnly++; continue;
        }
        if (bits & _BM_EB_N0) {
            eA[0] = eF[ef + 6]; eA[1] = eF[ef + 7]; eA[2] = eF[ef + 8];
        } else { eA[0] = 0; eA[1] = 0; eA[2] = 1; }
        if (bits & _BM_EB_N1) {
            eB[0] = eF[ef + 9]; eB[1] = eF[ef + 10]; eB[2] = eF[ef + 11];
        } else { eB[0] = eA[0]; eB[1] = eA[1]; eB[2] = eA[2]; }
        if (eIn[eb + 1] > 2) { nNonManifold++; continue; }
        if ((bits & _BM_EB_STICK) && (bits & _BM_EB_TWO) && eIn[eb] > 1) { continue; }
        let always = 0;
        if (eIn[eb + 2] < 2) { always = (bits & _BM_EB_TWO) ? 5 : 2; nBoundary++; }
        if (edgeFlipFirst && ei === 0) always = always === 2 ? 5 : 2;
        else {
            const d2 = Math.abs(eA[0] * eB[0] + eA[1] * eB[1] + eA[2] * eB[2]);
            const cDeg = (bits & _BM_EB_FULL) ? richDeg : creaseDeg;
            const cCos = (bits & _BM_EB_FULL) ? richCos : creaseCos;
            if (cDeg < 180 && d2 < cCos) { always = 2; nCrease++; }
        }
        if (revive) always = -1;
        if (edgeSrc) {
            edgeSrc[so++] = eIn[eb + 5]; edgeSrc[so++] = eIn[eb + 6];
            edgeSrc[so++] = eIn[eb + 7]; edgeSrc[so++] = eIn[eb + 8];
            edgeSrc[so++] = eIn[eb + 2];
            edgeSrc[so++] = creaseCosM;
            edgeSrc[so++] = byLetter ? 1 : 0;
        }
        const ew = ei * EDGE_WORDS, eh = ei * EDGE_I16S, ebu = ei * EDGE_BYTES;
        ef32[ew] = eF[ef]; ef32[ew + 1] = eF[ef + 1]; ef32[ew + 2] = eF[ef + 2];
        ef32[ew + 3] = eF[ef + 3]; ef32[ew + 4] = eF[ef + 4]; ef32[ew + 5] = eF[ef + 5];
        ei16[eh + 12] = _q15(eA[0]); ei16[eh + 13] = _q15(eA[1]); ei16[eh + 14] = _q15(eA[2]);
        ei16[eh + 16] = _q15(eB[0]); ei16[eh + 17] = _q15(eB[1]); ei16[eh + 18] = _q15(eB[2]);
        ef32[ew + 10] = eIn[eb + E_RES];
        ef32[ew + 11] = eIn[eb + 3];
        const hasCol = (bits & _BM_EB_COL) !== 0;
        const col24 = hasCol ? eCol[e] : 0;
        const fByte = ((always + 1) & 7) | ((bits & _BM_EB_STICK) ? 8 : 0) | ((bits & _BM_EB_OUTER) ? 16 : 0);
        if (_IS_LE) {
            ed[ew + 12] = (col24 | (fByte << 24)) >>> 0;
        } else {
            eu8[ebu + 48] = col24 & 255; eu8[ebu + 49] = (col24 >>> 8) & 255; eu8[ebu + 50] = (col24 >>> 16) & 255;
            eu8[ebu + 51] = fByte;
        }
        ef32[ew + 13] = 0;
        ei++;
    }
    if (wantOutline) {
        for (let ci = 0; ci < contactEdges.length; ci++) {
            const c = contactEdges[ci];
            if (!c.noInk) ei = _bmPutContactEdge(c, 4, c.c, c.wA, ed, ef32, ei16, eu8, ei);
        }
    }
    for (let ci = 0; ci < contactEdges.length; ci++) {
        const c = contactEdges[ci];
        ei = _bmPutContactEdge(c, 3, c.c, c.wA, ed, ef32, ei16, eu8, ei);
    }
    if (typeof window !== 'undefined') {
        window.__edgeStats = {
            edges: ei, boundary: nBoundary, crease: nCrease,
            faces: nFaces, interiorDropped: nInterior, nonManifoldDropped: nNonManifold,
            ghostOnly: nGhostOnly, tableEdges: edgeTotal, groups: gN, caps: nCaps, ribs: nRibs,
        };
    }
    return {
        edUp: ed.subarray(0, ei * ED_FLOATS),
        edSrcUp: edgeSrc ? edgeSrc.subarray(0, so) : null,
        partEdges: ei,
        hasContacts: contactEdges.length > 0,
    };
}

function _bmComputeRadAndCentroids(M, hasM, nFaces, lineRad2) {
    const cen = new Float32Array(nFaces * 3);
    let rad2 = 0;
    let ci2 = 0;
    for (let fi = 0; fi < nFaces; fi++) {
        if (!hasM[fi]) { ci2 += 3; continue; }
        const b = fi * 12;
        let ax = 0; let ay = 0; let az = 0;
        for (let k = 0; k < 4; k++) {
            const o = b + k * 3;
            const x = M[o], y = M[o + 1], z = M[o + 2];
            ax += x; ay += y; az += z;
            const d = x * x + y * y + z * z;
            if (d > rad2) rad2 = d;
        }
        cen[ci2++] = ax * 0.25; cen[ci2++] = ay * 0.25; cen[ci2++] = az * 0.25;
    }
    let rad = Math.sqrt(rad2);
    if (lineRad2 > 0) rad = Math.max(rad, Math.sqrt(lineRad2));
    return { rad, cen };
}

function buildMeshPart(faces, scale, prm, lines, rowsUnused, smOffset, computeKeepHdr) {
    const P0 = prm || defaultParams();
    if (P0.ortho !== undefined) setOrtho(P0.ortho);
    const MP = (typeof window !== 'undefined')
        ? (window.__mrPhase = { t0: performance.now(), faces: faces.length })
        : { t0: 0, faces: faces.length };
    const heapProbeOn = typeof window !== 'undefined' && !!window.__heapProbe;
    const mark = (k) => {
        MP[k] = +(performance.now() - MP.t0).toFixed(1);
        if (heapProbeOn) {
            if (window.gc) { window.gc(); window.gc(); }
            MP[k + 'MB'] = Math.round(((performance.memory || {}).usedJSHeapSize || 0) / 1e6);
        }
    };
    const nFaces = faces.length;
    if (nFaces === 0 && (!lines || !lines.length)) {
        const wantEdgesEmpty = !!P0.ink;
        if (typeof window !== 'undefined') {
            window.__edgeStats = { edges: 0, faces: 0, skipped: !wantEdgesEmpty };
        }
        mark('end');
        return {
            count: 0, rad: 0, scale, centroids: EMPTY_FILL,
            fill: EMPTY_FILL, edges: null, edgeSrc: null, edgeCount: 0,
            hasContacts: false, bytes: 0,
        };
    }
    const VR = currentRot();
    const inv = matT(VR);
    const fl0 = focalLength();
    const persp0 = isPersp();
    const w2 = capW * 0.5;
    const h2 = capH * 0.5;
    const invScale = 1 / scale;
    const i00 = inv[0][0]; const i01 = inv[0][1]; const i02 = inv[0][2];
    const i10 = inv[1][0]; const i11 = inv[1][1]; const i12 = inv[1][2];
    const i20 = inv[2][0]; const i21 = inv[2][1]; const i22 = inv[2][2];
    const dMx = currentCapCentre[0] - currentModelCenter[0];
    const dMy = currentCapCentre[1] - currentModelCenter[1];
    const dMz = currentCapCentre[2] - currentModelCenter[2];

    let contactEdges = _BM_EMPTY_ARR;
    let lineRad2 = 0;
    if (lines && lines.length > 0) {
        const cr = _bmExtractContacts(lines, scale, invScale, persp0, fl0, w2, h2,
            i00, i01, i02, i10, i11, i12, i20, i21, i22, dMx, dMy, dMz);
        contactEdges = cr.contactEdges;
        lineRad2 = cr.lineRad2;
    }

    const data = rowsUnused ? EMPTY_FILL : new Uint32Array(nFaces * FILL_WORDS);
    const smOff = smOffset || 0;
    const SM = (rowsUnused && stationCoverMesh
        && stationCoverMesh.faceCount >= smOff + nFaces
        && !(typeof window !== 'undefined' && window.__stationNormalCheck))
        ? stationCoverMesh : null;

    const needM = nFaces * 12;
    const M = _bmM.length >= needM ? _bmM : new Float64Array(needM);
    if (nFaces <= 65536 && M !== _bmM) _bmM = M;
    const hasM = _bmHasM.length >= nFaces ? _bmHasM : new Uint8Array(nFaces);
    if (nFaces <= 65536 && hasM !== _bmHasM) _bmHasM = hasM;
    hasM.fill(0, 0, nFaces);
    const nLenOf = _bmNLen.length >= nFaces ? _bmNLen : new Float64Array(nFaces);
    if (nFaces <= 65536 && nLenOf !== _bmNLen) _bmNLen = nLenOf;

    const pieceFrame = _bmCollectPieceFrames(faces, M, hasM, scale, invScale, persp0, fl0, w2, h2,
        i00, i01, i02, i10, i11, i12, i20, i21, i22, dMx, dMy, dMz, SM, mark);

    mark('pieceFrames');
    _bmAssignFaceNormals(faces, M, hasM, nLenOf, pieceFrame, scale, VR, inv, invScale, persp0, fl0, w2, h2,
        i00, i01, i02, i10, i11, i12, i20, i21, i22, dMx, dMy, dMz, SM, smOff, rowsUnused);

    mark('normals');
    _bmEmitFillRows(faces, M, rowsUnused, data);
    mark('facesAndEmit');

    const wantOutline = !!P0.ink;
    const wantEdges = wantOutline || contactEdges.length > 0;
    let partEdges = 0;
    let edUp = null;
    let edSrcUp = null;
    let hasContacts = false;
    if (typeof window !== 'undefined') {
        window.__edgeStats = { edges: 0, faces: nFaces, skipped: !wantEdges };
    }
    if (wantEdges) {
        const hashQ = (typeof window !== 'undefined' && window.__edgeQuantum) || 1000;
        const retainScratch = nFaces <= 65536;
        const scProbeOn = typeof window !== 'undefined' && !!window.__scProbe;
        let H = null;
        let hasH = null;
        if (scProbeOn) {
            const needH = nFaces * 4;
            H = _bmH.length >= needH ? _bmH : new Uint32Array(needH);
            hasH = _bmHasH.length >= nFaces ? _bmHasH : new Uint8Array(nFaces);
            if (retainScratch) {
                if (H !== _bmH) _bmH = H;
                if (hasH !== _bmHasH) _bmHasH = hasH;
            }
            hasH.fill(0, 0, nFaces);
        }
        const deferGhost = !stationDraw && !scProbeOn && nFaces > 4096;
        const edgeFactor = deferGhost ? (nFaces > 4096 ? 1.65 : 2.5) : 2.5;
        _bmPrepEdgeState(nFaces, edgeFactor, retainScratch, scProbeOn);
        const wres = _bmWeldInterior(faces, M, hasM, nFaces, scProbeOn, wantOutline, hashQ, retainScratch, H, hasH);
        mark('weld');
        if (wantOutline) {
            const gr = _bmCollectActiveEdges(faces, M, hasM, H, hasH, nLenOf, wres.nRibs, !!P0.rich, hashQ, deferGhost, retainScratch);
            if (gr.ghN > 0) _bmResolveDeferredGhosts(faces, gr.ghLo, gr.ghHi, gr.ghFi, gr.ghN, !!P0.rich);
        }
        mark('table');
        const er = _bmEmitEdgeRows(P0, wantOutline, contactEdges, nFaces, wres.nInterior, wres.nCaps, wres.nRibs);
        partEdges = er.partEdges;
        edUp = er.edUp;
        edSrcUp = er.edSrcUp;
        hasContacts = er.hasContacts;
    }
    mark('edges');

    const rc = _bmComputeRadAndCentroids(M, hasM, nFaces, lineRad2);
    if (typeof window !== 'undefined' && window.__gpuDiag) window.__faces = faces;
    mark('buffers');
    const partBytes = data.byteLength + (edUp ? edUp.byteLength : 0);
    const _ribHash = (computeKeepHdr !== undefined && partBytes <= MESH_KEEP_MAX_BYTES)
        ? _ribbonHashFromM(M, faces, computeKeepHdr) : 0;
    mark('end');
    return {
        count: nFaces, rad: rc.rad, scale, centroids: rc.cen,
        fill: data, edges: edUp, edgeSrc: edSrcUp, edgeCount: partEdges,
        hasContacts, bytes: partBytes, _ribHash,
    };
}

/**
 * TWO HALVES, AND ONLY ONE OF THEM IS EVER REBUILT FOR A SIDE CHAIN.
 *
 * Showing a few side chains APPENDS positions, so every term of the mesh
 * signature moves and the whole cartoon was rebuilt - 8,514 ribbon faces
 * recomputed to draw 182 new stick ones. What made that avoidable is three
 * measurements, all on 4HHB with 400 side chains out:
 *
 *   * the ribbon half does not change. Hashed over its faces' corners and
 *     colours it is byte-identical with the side chains on, off, and on again;
 *   * the weld that removes doubled lines never pairs a stick face with a
 *     ribbon one - 1,295 welds, none mixed;
 *   * and neither does the edge map - 30,119 edges, none claimed by both.
 *
 * So the two halves can be built separately and concatenated. What that COSTS
 * is the draw order: the halves arrive ribbon-then-stick rather than
 * interleaved by depth, and where a stick surface and the ribbon it grows out
 * of land on exactly the same depth, `depthFunc(LESS)` gives the pixel to
 * whichever was drawn first. That moves 260 pixels of 357,604, all of them on
 * seams, none on open ribbon - and the winner at a tie was already arbitrary,
 * being whichever face the depth sort happened to put first.
 *
 * The ribbon half is cached against a HASH OF ITS OWN FACES rather than
 * against the signature. A key assembled from renderer state is a list of
 * terms someone has to keep complete, and this file's history is largely the
 * story of a term going missing; a hash of the thing itself cannot forget one.
 * It costs about a millisecond and it fails safe - a miss rebuilds.
 */
let ribbonPart = null;           // { hash, part }
let otherPart = null;            // ...and the ligands, plates and contacts
/**
 * ...AND IT HAS TO BE CHEAP, or it eats what it saves. The first version
 * mixed every corner of every face through a closure with three multiplies
 * per number and cost 10 ms - as much as the build it was there to skip.
 *
 * This one samples: two of a quad's four corners, its colour's red channel
 * and its residue. Every face is still looked at, so a change anywhere in the
 * ribbon is still seen - what is given up is the ability to tell apart two
 * ribbons that agree on 8,514 faces' sampled fields and differ elsewhere,
 * which is not a thing geometry does. 0.6 ms against 10.
 */
function _ribbonHdrHash(nF, prm) {
    let h = 2166136261 >>> 0;
    const mix = (v) => {
        const q = Math.round(v * 1000) | 0;
        h ^= q & 255; h = Math.imul(h, 16777619) >>> 0;
        h ^= (q >>> 8) & 255; h = Math.imul(h, 16777619) >>> 0;
        h ^= (q >>> 16) & 255; h = Math.imul(h, 16777619) >>> 0;
    };
    mix(nF);
    if (prm) {
        if (typeof prm.ortho === 'number') mix(prm.ortho);
        mix(prm.rich ? 1 : 0);
        mix(prm.ink ? 1 : 0);
        if (typeof prm.creaseDeg === 'number') mix(prm.creaseDeg);
        if (prm.frame === 'welded') mix(1); else mix(2);
    }
    return h >>> 0;
}

function ribbonHashOf(faces, scale, prm) {
    const nF = faces ? faces.length : 0;
    let h = _ribbonHdrHash(nF, prm);
    if (!nF) return h >>> 0;
    const VR = currentRot();
    const inv = matT(VR);
    const i00 = inv[0][0]; const i01 = inv[0][1]; const i02 = inv[0][2];
    const i10 = inv[1][0]; const i11 = inv[1][1]; const i12 = inv[1][2];
    const i20 = inv[2][0]; const i21 = inv[2][1]; const i22 = inv[2][2];
    const dMx = currentCapCentre[0] - currentModelCenter[0];
    const dMy = currentCapCentre[1] - currentModelCenter[1];
    const dMz = currentCapCentre[2] - currentModelCenter[2];
    const fl = focalLength();
    const persp = isPersp();
    const w2 = capW * 0.5;
    const h2 = capH * 0.5;
    const invScale = 1 / scale;
    const invSFl = 1 / (scale * fl);
    // ...the inner loop, written out: no closure call, multiply only.
    for (let i = 0; i < nF; i++) {
        const f = faces[i];
        const q = f.q;
        const p0 = q[0];
        const p2 = q[2] || p0;

        const z0 = p0[2];
        const invK0 = persp ? Math.max(0.1, fl - z0) * invSFl : invScale;
        const x0 = (p0[0] - w2) * invK0;
        const y0 = (h2 - p0[1]) * invK0;
        const m0x = i00 * x0 + i01 * y0 + i02 * z0 + dMx;
        const m0y = i10 * x0 + i11 * y0 + i12 * z0 + dMy;
        const m0z = i20 * x0 + i21 * y0 + i22 * z0 + dMz;

        const z2 = p2[2];
        const invK2 = persp ? Math.max(0.1, fl - z2) * invSFl : invScale;
        const x2 = (p2[0] - w2) * invK2;
        const y2 = (h2 - p2[1]) * invK2;
        const m2x = i00 * x2 + i01 * y2 + i02 * z2 + dMx;
        const m2y = i10 * x2 + i11 * y2 + i12 * z2 + dMy;

        h = (Math.imul(h, 31) + ((m0x * 64) | 0)) | 0;
        h = (Math.imul(h, 31) + ((m0y * 64) | 0)) | 0;
        h = (Math.imul(h, 31) + ((m0z * 64) | 0)) | 0;
        h = (Math.imul(h, 31) + ((m2x * 64) | 0)) | 0;
        h = (Math.imul(h, 31) + ((m2y * 64) | 0)) | 0;
        h = (Math.imul(h, 31) + (f.c ? (f.c.r | 0) : 0)) | 0;
        h = (Math.imul(h, 31) + ((f.res || 0) | 0)) | 0;
        h = (Math.imul(h, 31) + (f.two ? 1 : 0)) | 0;
    }
    return h >>> 0;
}

/**
 * THE MESH AS STATIONS AND INDICES, which is what the card would be handed.
 *
 * Two arrays instead of one:
 *
 *   stations  four RGBA texels each - (mid, halfW), (ub, halfT), (wa, -), (tv, -)
 *             in MODEL space. This is the only part that moves when a
 *             trajectory does, and it is what a frame would upload.
 *   faces     two floats each - the near station's GLOBAL index, and which of
 *             the four surfaces. Topology: it does not change while the fold
 *             does not - which is what a trajectory of one molecule is.
 *
 * 🔴 THE ORDER IS facesOf's ORDER, EXACTLY, and it has to be: the flags, the
 * colour and the palette slot stay in the instance row facesOf already builds,
 * so row i of that array and row i of this one must describe the same face. The
 * caps are emitted first for the same reason - facesOf pushes them before the
 * quad loop.
 *
 * 🔴 AND A PRIM WITHOUT A FRAME IS SKIPPED, NOT GUESSED. `ub`, `wa`, `tv` and
 * `half` arrive only when the renderer sets _frameProbe, and `mid` only with
 * _traceProbe. Without them a station cannot be described at all, so this
 * returns null rather than a table with holes in it - a hole would draw as a
 * face collapsed onto the origin, which is a spike through the middle of the
 * structure and reads as a geometry bug rather than a missing input.
 */
function stationMeshOf(prims, trace, rot, centre, rich, liveCentre) {
    // 🔴 WRITTEN INTO TYPED ARRAYS THAT SURVIVE THE FRAME, not pushed into JS
    // ones and copied. A 5,000-residue chain has 34,555 stations, so the plain
    // version pushed 553,000 numbers a frame, then allocated a Float32Array and
    // copied all of them - 12.4% of a step in stationMeshOf and a good part of
    // the 8.2% the garbage collector took beside it. The shape does not change
    // while the topology holds, which is the condition the whole path already
    // requires, so the buffers are grown once and reused.
    const scratch = stationScratch;
    let so = 0; let fo = 0; let po = 0;
    let missing = 0;
    // 🔴 AND WHY, NOT JUST HOW MANY. A prim without a station is a prim whose
    // faces land in the tail, and a tail inside the ribbon part declines the
    // fast path for the WHOLE structure - so "9 missing" is the start of a
    // question and these three counters are the answer to it. Static 1EHZ was
    // diagnosed with exactly this.
    const why = { noFrame: 0, noCentre: 0, badStation: 0 };
    const room = (need) => {
        if (scratch.stations.length < need) {
            const grown = new Float32Array(Math.max(need, scratch.stations.length * 2));
            grown.set(scratch.stations);
            scratch.stations = grown;
        }
    };
    const faceRoom = (need) => {
        if (scratch.faceStation.length < need) {
            const n2 = Math.max(need, scratch.faceStation.length * 2);
            for (const k of ['faceStation', 'faceSurf', 'facePiece']) {
                const grown = new Float32Array(n2);
                grown.set(scratch[k]);
                scratch[k] = grown;
            }
        }
    };
    const pieceRoom = (need) => {
        if (scratch.pieces.length < need) {
            const grown = new Float32Array(Math.max(need, scratch.pieces.length * 2));
            grown.set(scratch.pieces);
            scratch.pieces = grown;
        }
    };
    // 🔴 THE CAPTURE IS IN ROTATED SPACE AND THE MESH IS NOT. geom.js says so
    // where it builds the frame probe - "ROTATED space, like everything else
    // here; the consumer un-rotates" - and buildMeshPart duly un-rotates every
    // frame it reads. A station table that skipped that would bake the view the
    // capture happened at into the geometry: right until the model turns, and
    // then wrong in a way that reads as the lighting coming unstuck rather than
    // as a bad table. The rotation is orthonormal, so its inverse is its
    // transpose.
    // 🔴 THE TRANSPOSE, AND IT IS READ COLUMN-WISE. mol.js's _storeRibbonTrace
    // un-rotates the centre line with m[0][0]*p[0] + m[1][0]*p[1] + ... - the
    // COLUMNS - and the frames have to travel the same way or the table holds a
    // centre line in one space and a frame in another. Written row-wise first,
    // which is the rotation applied FORWARD: every face came out 0.9-3.3 A
    // adrift, evenly across all four surfaces and unfixable by any per-axis
    // scale, which is what a residual rotation looks like and what told us it
    // was one.
    // 🔴 AND THE VIEW CENTRE COMES BACK OFF. _storeRibbonTrace ADDS it when it
    // un-rotates - the trace is for the selection halo, which wants world
    // coordinates - while the mesh buildMeshPart uploads does not carry it. A
    // table built without this is the right geometry about the wrong origin,
    // 30 A out on this structure, and it is a CONSTANT, so it survives every
    // check that looks at shape and none that looks at position.
    const C = centre || { x: 0, y: 0, z: 0 };
    const Cx = C.x !== undefined ? C.x : (C[0] !== undefined ? C[0] : 0);
    const Cy = C.y !== undefined ? C.y : (C[1] !== undefined ? C[1] : 0);
    const Cz = C.z !== undefined ? C.z : (C[2] !== undefined ? C[2] : 0);
    const LC = liveCentre || C;
    const Lx = LC.x !== undefined ? LC.x : (LC[0] !== undefined ? LC[0] : Cx);
    const Ly = LC.y !== undefined ? LC.y : (LC[1] !== undefined ? LC[1] : Cy);
    const Lz = LC.z !== undefined ? LC.z : (LC[2] !== undefined ? LC[2] : Cz);
    const dCx = Lx - Cx;
    const dCy = Ly - Cy;
    const dCz = Lz - Cz;
    const R = rot || [[1, 0, 0], [0, 1, 0], [0, 0, 1]];
    const r00 = R[0][0]; const r10 = R[1][0]; const r20 = R[2][0];
    const r01 = R[0][1]; const r11 = R[1][1]; const r21 = R[2][1];
    const r02 = R[0][2]; const r12 = R[1][2]; const r22 = R[2][2];
    const unTo = (v, out, off) => {
        const vx = v[0]; const vy = v[1]; const vz = v[2];
        out[off] = r00 * vx + r10 * vy + r20 * vz;
        out[off + 1] = r01 * vx + r11 * vy + r21 * vz;
        out[off + 2] = r02 * vx + r12 * vy + r22 * vz;
    };
    const _j0 = [0, 0, 0];
    const _jk = [0, 0, 0];
    const _jk1 = [0, 0, 0];
    let lastSegId = -1;
    let segBaseStation = 0;
    let segPieceId = 0;
    // TWO PASSES, IN THE ORDER makeResident CONCATENATES THE PARTS: all `rib`
    // prims first (group 0: backbone and nucleic base plates, which geom.js
    // emits after drawSticks), then side-chain `stickFace` and `joint` prims
    // (group 2). Walking `prims` in a single pass interleaved the side chains
    // between the backbone and the base plates, shifting every face index in
    // `SM` by the base-plate face count (336 on 1EHZ, 56 whole 6-face stick
    // boxes) relative to `groups[0].concat(groups[2])`.
    for (let pass = 0; pass < 2; pass++) {
        for (const p of prims) {
            if (!p) continue;
            if (pass === 1 && p.kind === 'stickFace' && p.stA && p.stB) {
                if (p.segId !== lastSegId) {
                    lastSegId = p.segId;
                    segBaseStation = so / 16;
                    segPieceId = po / 8;
                    room(so + 32);
                    pieceRoom(po + 8);
                    const S = scratch.stations;
                    const PP = scratch.pieces;
                    const soA = so;
                    unTo(p.stA.mid, S, soA);
                    S[soA] += dCx; S[soA + 1] += dCy; S[soA + 2] += dCz;
                    S[soA + 3] = p.stA.hw;
                    unTo(p.stA.ub, S, soA + 4);
                    S[soA + 7] = p.stA.ht;
                    unTo(p.stA.wa, S, soA + 8);
                    S[soA + 11] = 0;
                    unTo(p.stA.tv, S, soA + 12);
                    S[soA + 15] = 0;
                    so += 16;

                    const soB = so;
                    unTo(p.stB.mid, S, soB);
                    S[soB] += dCx; S[soB + 1] += dCy; S[soB + 2] += dCz;
                    S[soB + 3] = p.stB.hw;
                    unTo(p.stB.ub, S, soB + 4);
                    S[soB + 7] = p.stB.ht;
                    unTo(p.stB.wa, S, soB + 8);
                    S[soB + 11] = 0;
                    unTo(p.stB.tv, S, soB + 12);
                    S[soB + 15] = 0;
                    so += 16;

                    const nmx = (S[soA + 4] + S[soB + 4]) * 0.5;
                    const nmy = (S[soA + 5] + S[soB + 5]) * 0.5;
                    const nmz = (S[soA + 6] + S[soB + 6]) * 0.5;
                    const nl = len3(nmx, nmy, nmz) || 1;
                    const wmx = -(S[soA + 8] + S[soB + 8]) * 0.5;
                    const wmy = -(S[soA + 9] + S[soB + 9]) * 0.5;
                    const wmz = -(S[soA + 10] + S[soB + 10]) * 0.5;
                    const wl = len3(wmx, wmy, wmz) || 1;
                    PP[po] = nmx / nl; PP[po + 1] = nmy / nl; PP[po + 2] = nmz / nl;
                    PP[po + 3] = 0;
                    PP[po + 4] = wmx / wl; PP[po + 5] = wmy / wl; PP[po + 6] = wmz / wl;
                    PP[po + 7] = 0;
                    po += 8;
                }
                faceRoom(fo + 1);
                scratch.faceStation[fo] = (p.surf === 5) ? segBaseStation + 1 : segBaseStation;
                scratch.faceSurf[fo] = p.surf;
                scratch.facePiece[fo] = segPieceId;
                fo += 1;
                continue;
            }
            if (pass === 1 && p.kind === 'joint' && p.pts && p.pts.length >= 3) {
                const pts = p.pts;
                unTo(pts[0], _j0, 0);
                _j0[0] += dCx; _j0[1] += dCy; _j0[2] += dCz;
                for (let k = 1; k + 1 < pts.length; k++) {
                    unTo(pts[k], _jk, 0);
                    _jk[0] += dCx; _jk[1] += dCy; _jk[2] += dCz;
                    unTo(pts[k + 1], _jk1, 0);
                    _jk1[0] += dCx; _jk1[1] += dCy; _jk1[2] += dCz;

                    const jStation = so / 16;
                    const jPiece = po / 8;
                    room(so + 16);
                    pieceRoom(po + 8);
                    const S = scratch.stations;
                    const PP = scratch.pieces;

                    S[so] = _j0[0]; S[so + 1] = _j0[1]; S[so + 2] = _j0[2]; S[so + 3] = 0;
                    S[so + 4] = _jk[0]; S[so + 5] = _jk[1]; S[so + 6] = _jk[2]; S[so + 7] = 0;
                    S[so + 8] = _jk1[0]; S[so + 9] = _jk1[1]; S[so + 10] = _jk1[2]; S[so + 11] = 0;
                    S[so + 12] = _j0[0]; S[so + 13] = _j0[1]; S[so + 14] = _j0[2]; S[so + 15] = 0;
                    so += 16;

                    const v1x = _jk[0] - _j0[0]; const v1y = _jk[1] - _j0[1]; const v1z = _jk[2] - _j0[2];
                    const v2x = _jk1[0] - _j0[0]; const v2y = _jk1[1] - _j0[1]; const v2z = _jk1[2] - _j0[2];
                    const nx = v1y * v2z - v1z * v2y;
                    const ny = v1z * v2x - v1x * v2z;
                    const nz = v1x * v2y - v1y * v2x;
                    const nl = len3(nx, ny, nz) || 1;
                    PP[po] = nx / nl; PP[po + 1] = ny / nl; PP[po + 2] = nz / nl;
                    PP[po + 3] = 0;
                    PP[po + 4] = 0; PP[po + 5] = 0; PP[po + 6] = 0;
                    PP[po + 7] = 0;
                    po += 8;

                    faceRoom(fo + 1);
                    scratch.faceStation[fo] = jStation;
                    scratch.faceSurf[fo] = 6;
                    scratch.facePiece[fo] = jPiece;
                    fo += 1;
                }
                continue;
            }
            if (pass !== 0 || p.kind !== 'rib' || !p.Lp) continue;
        if (!p.ub || !p.wa || !p.tv || !p.half) {
            missing += 1; why.noFrame += 1; continue;
        }
        const ns = p.Lp.length;
        // THE CENTRE LINE COMES FROM THE TRACE, indexed the way
        // tests/cartoon_station.js indexes it: a piece knows which interval it
        // is in and where inside it it starts.
        const nsub = Math.round(1 / p.gsStep);
        const iv = Math.floor(p.gs0 + 1e-9);
        const a0 = Math.round((p.gs0 - iv) * nsub);
        // 🔴 THE TRACE IS THE RENDERER'S _ribbonTrace, ALREADY MODEL SPACE AND
        // ALREADY FLAT. _storeRibbonTrace un-rotates it and adds the view centre
        // back; geom's raw _traceProbe is rotated, and after a render it is
        // empty, because that is the array _storeRibbonTrace consumes.
        // 🔴 ...OR THE PRIM'S OWN, WHEN IT HAS ONE. A base plate is a rib prim
        // but it is not on the backbone curve: its centre line is the straight
        // rung from the ribbon face to the pair centre, and there is no trace
        // entry for it. geom emits those midpoints on the prim instead, in the
        // same space as the frames beside them, so both take the same un().
        // Without this a plate is skipped, lands in the tail the fast path
        // draws from the build frame, and stands still while the backbone
        // animates.
        const ownMid = p.mid;
        const cs = ownMid || (trace && trace[iv]);
        if (!cs || !cs.length) { missing += 1; why.noCentre += 1; continue; }
        const base = so / 16;
        let ok = true;
        room(so + ns * 16);
        const S = scratch.stations;
        for (let k = 0; k < ns; k++) {
            const mi = (a0 + k) * 3;
            const ub = p.ub[k]; const wa = p.wa[k]; const tv = p.tv[k];
            const hf = p.half[k];
            const haveMid = ownMid ? !!ownMid[k] : (mi + 2 < cs.length);
            if (!haveMid || !ub || !wa || !tv || !hf) { ok = false; break; }
            // The trace is model space with the view centre added back, so
            // subtracting C leaves un(rotated) relative to C. A prim's own
            // midpoints are un(rotated) relative to the live view centre (Lx,Ly,Lz);
            // adding dC = L - C places them into (coords - C) space, exactly
            // agreeing with the backbone stations when L !== C.
            if (ownMid) {
                unTo(ownMid[k], S, so);
                S[so] += dCx; S[so + 1] += dCy; S[so + 2] += dCz;
            } else {
                S[so] = cs[mi] - Cx; S[so + 1] = cs[mi + 1] - Cy;
                S[so + 2] = cs[mi + 2] - Cz;
            }
            S[so + 3] = hf[0];
            unTo(ub, S, so + 4);
            S[so + 7] = hf[1];
            unTo(wa, S, so + 8);
            // 🔴 THE CONCAVITY, WHICH IS GEOMETRY AND WAS BEING FROZEN. oK is
            // ub . k - how far the +b face points into the local bend - and its
            // piece mean is what decides whether a Richardson helix face is the
            // pale INNER one. It rides in the instance row, so on this path it
            // was the install frame's while every normal beside it was this
            // frame's. Slot 11 was spare.
            S[so + 11] = (p.oK && p.oK[k] !== undefined) ? p.oK[k] : 0;
            unTo(tv, S, so + 12);
            S[so + 15] = 0;
            so += 16;
        }
        if (!ok) { so = base * 16; missing += 1; why.badStation += 1; continue; }
        // 🔴 A PIECE THAT DRAWS NOTHING MUST NOT BE IN THE TABLE. One station
        // and no cap yields no quad and no face - it is invisible in the mesh
        // and in every face count - but numbering it shifts every piece and
        // station after it, and then a table that describes the identical
        // picture has a different SHAPE and cannot be written into the textures
        // in place.
        //
        // Measured: on a 30-frame trajectory of 1TIM exactly one frame grows
        // such a piece, and it declined 3 of 33 steps while the face count
        // stayed at 6927 either way. A rule about what is drawn, not about what
        // was captured.
        const yields = (ns > 1) || p.capStart || p.capEnd;
        if (!yields) { so = base * 16; continue; }
        // 🔴 THE PIECE MEANS, WHICH ARE NOT PER STATION AND NOT STATIC. The
        // shader's flat normal is the piece mean of the station normals - the
        // reference quantises one value per piece per side, and feeding it a
        // per-quad value snaps the two into different bands at every station
        // boundary. So they move with the geometry and travel in their own
        // small table, one entry a piece.
        //
        // A PLAIN NORMALISED MEAN, deliberately. buildMeshPart sign-aligns the
        // frames before averaging, but only when the frame probe did NOT supply
        // them - "nothing to decide when the frame came from the renderer: its
        // sign is the one every captured dot product was taken against". This
        // path always has the probe, so that branch never runs.
        //
        // ...and w is MINUS wa: buildMeshPart stores the frame's w negated,
        // because R - L runs along -wa and the L side's outward direction is
        // minus that.
        const pid = po / 8;
        let nmx = 0; let nmy = 0; let nmz = 0;
        let wmx = 0; let wmy = 0; let wmz = 0;
        let kSum = 0;
        const S2 = scratch.stations;
        for (let k = 0; k < ns; k++) {
            const o = (base + k) * 16;
            nmx += S2[o + 4]; nmy += S2[o + 5]; nmz += S2[o + 6];
            wmx -= S2[o + 8]; wmy -= S2[o + 9]; wmz -= S2[o + 10];
            kSum += S2[o + 11];
        }
        const nl = Math.sqrt(nmx * nmx + nmy * nmy + nmz * nmz) || 1;
        const wl = Math.sqrt(wmx * wmx + wmy * wmy + wmz * wmz) || 1;
        pieceRoom(po + 8);
        const PP = scratch.pieces;
        PP[po] = nmx / nl; PP[po + 1] = nmy / nl; PP[po + 2] = nmz / nl;
        // 🔴 NO HYSTERESIS HERE, AND THAT IS A MEASURED DECISION. The sign of
        // this mean decides the pale inner face of a Richardson helix and it
        // passes through zero - 75 of 9,424 piece means cross it over 15 frames
        // of 9FOG - so holding a marginal crossing looked like the fix for the
        // reported flicker. It is not: with the crossings held, the oscillating
        // pixels went from 0.4182% to 0.4160%, which is nothing. See the note
        // in tests/PERF_NOTES.md for where the flicker actually lives.
        PP[po + 3] = kSum / ns;
        PP[po + 4] = wmx / wl; PP[po + 5] = wmy / wl; PP[po + 6] = wmz / wl;
        // 🔴 AND THE SPARE SLOT CARRIES THE TWO-TONE CANDIDACY, FRESH. The
        // instance row bakes it as `colMode` 3 - facesOf writes
        // `twoCand = !isSide && rich && p.ss === 'H' && !p.co` - and that is a
        // SECONDARY STRUCTURE test, so a frame whose assignment has drifted
        // since the mesh was built draws the last assignment's helices.
        //
        // Invisible today because a change of letter also changes the station
        // count and forces a rebuild. The moment the sampling is made uniform
        // it stops doing that (tests/ss_axis.py) and this is what is left: the
        // measured 0.1376% of _traj_1tim.pdb's frame 2, thirty-two rows of
        // lane 15, which tests/station_unpinned.py catches.
        //
        // It goes here because the piece table is rewritten from the prims on
        // every frame, which is the same reason `aK` is read from slot 3
        // rather than from the row beside it.
        // 🔴 AND THE STRAND'S PALE SIDE FACES RIDE THE SAME SLOT, as bit 2.
        // `edgeWhite = isSide && rich && (p.ss === 'E' || p.naRung)` in facesOf
        // paints a Richardson strand's two side faces 244,246,240 and bakes
        // colMode 2 to say so - and that is a letter, exactly like the helix
        // test above. Once an arrowhead stopped forcing a rebuild, a residue
        // becoming a strand without one left those sides the loop's colour:
        // 0.7565% of _traj_unfold.pdb's frame at a worst channel of 172,
        // measured by tests/station_unpinned.py, against 0.0287% before.
        //
        // One float rather than two because a piece row is eight and both
        // texels are full: bit 1 is the two-tone candidate, bit 2 the pale
        // side, and the shader takes them apart.
        // ...and bit 4 is `fullOutline`: exactly `rich && ss === 'E'`, which is
        // NOT the same test as bit 2 - that one takes a nucleic rung too, and a
        // rung draws no creases. refreshEdgesFromStations reads this one to
        // decide whether a strip's cross edge is drawn this frame.
        PP[po + 7] = ((rich && p.ss === 'H' && !p.co) ? 1 : 0)
            + ((rich && (p.ss === 'E' || p.naRung)) ? 2 : 0)
            + ((rich && p.ss === 'E') ? 4 : 0);
        po += 8;
        // ...the caps first, exactly as facesOf pushes them. A cap is not a
        // swept quad - it is the cross-section itself - so it names its own
        // station and a surface of its own.
        faceRoom(fo + 2 + (ns - 1) * 4);
        const FS = scratch.faceStation; const FU = scratch.faceSurf;
        const FP = scratch.facePiece;
        if (p.capStart) { FS[fo] = base; FU[fo] = 4; FP[fo] = pid; fo += 1; }
        if (p.capEnd) { FS[fo] = base + ns - 1; FU[fo] = 5; FP[fo] = pid; fo += 1; }
        for (let k = 0; k + 1 < ns; k++) {
            for (let si = 0; si < 4; si++) {
                FS[fo] = base + k; FU[fo] = si; FP[fo] = pid; fo += 1;
            }
        }
        }
    }
    if (!fo) return null;
    // Subarrays, not copies: the caller reads them and either uploads or
    // compares, both before the next capture overwrites them.
    return {
        stations: scratch.stations.subarray(0, so),
        stationCount: so / 16,
        faceStation: scratch.faceStation.subarray(0, fo),
        faceSurf: scratch.faceSurf.subarray(0, fo),
        facePiece: scratch.facePiece.subarray(0, fo),
        pieces: scratch.pieces.subarray(0, po),
        pieceCount: po / 8,
        faceCount: fo,
        missing, missingWhy: why,
    };
}

// WHERE THE SLOT SITS IN AN INSTANCE ROW. 48 floats: four corners, six frame
// vectors, the three occlusion dots, the colour, and three flag words - the
// slot is the first float of the third. Keep in step with the emit pass.
const FILL_STRIDE = 24;
const FILL_PAL_AT = 23;

/**
 * THE CONTACT STROKES, AS A KEY, for the part that carries them.
 *
 * A contact is drawn WITH the mesh rather than painted over it - parts/embed.js
 * says so where it reloads the frame instead of merely redrawing - so the part
 * it rides in has to notice when the list changes. Digested rather than
 * stringified because this runs on every build, and a contact is a handful of
 * numbers and a colour.
 */
function linesKeyOf(lines) {
    if (!lines || !lines.length) return 0;
    let h = 2166136261 >>> 0;
    const mix = (v) => {
        const q = Math.round((typeof v === 'number' ? v : 0) * 100) | 0;
        h = Math.imul(h ^ (q & 255), 16777619) >>> 0;
        h = Math.imul(h ^ ((q >>> 8) & 255), 16777619) >>> 0;
        h = Math.imul(h ^ ((q >>> 16) & 255), 16777619) >>> 0;
    };
    mix(lines.length);
    for (const ln of lines) {
        if (!ln) { mix(-1); continue; }
        mix(ln.w); mix(ln.wA); mix(ln.zBias);
        // ...AND WHAT KIND OF STROKE IT IS. A plugin's stroke with and without its
        // border is the same geometry and a different mesh part; without these the
        // group-1 part cached under this hash is handed back across an `ink`
        // toggle with the old rim in it. Mixed only when set, so a contact's key
        // is what it always was.
        if (ln.noInk) mix(1);
        if (ln.plugin) mix(2);
        if (ln.c) { mix(ln.c.r); mix(ln.c.g); mix(ln.c.b); }
        const pts = ln.pts || [];
        mix(pts.length);
        for (const p of pts) { if (p) { mix(p[0]); mix(p[1]); mix(p[2]); } }
    }
    return h >>> 0;
}

/**
 * WHICH OF THE THREE PARTS A FACE BELONGS TO. 0 the ribbon, 1 everything else
 * that holds still under a click - ligands, base plates, contacts, lone atoms -
 * and 2 the side chains.
 *
 * 🔴 ONE RULE, IN ONE PLACE, BECAUSE THERE WERE TWO AND THEY DRIFTED. makeResident
 * grouped by `stick` alone and so did refreshSticksFrom, and a lone atom's disc
 * is neither a stick nor the ribbon: it fell into part 0, which the station
 * table is supposed to describe exactly. Nine ions on 1EHZ then took the fast
 * path away from the whole structure, and the second copy of the rule made the
 * first one's fix invisible - refreshSticksFrom went on declining with its own
 * message about the same nine faces.
 *
 * Part 0 must be exactly what stationMeshOf walks, which is `rib` prims. Every
 * face that is not one of those is part of the tail, and the tail is rebuilt.
 */
function faceGroup(f) {
    if (f.disc) return 1;
    if (f.stick) return f.sc ? 2 : 1;
    return 0;
}

function makeResident(faces, scale, prm, lines, ribCap) {
    const P0 = prm || defaultParams();
    // THREE GROUPS, AND EACH ONE CHANGES FOR ITS OWN REASONS.
    //
    //   ribbon   the backbone. Unchanged by anything a click does.
    //   other    ligands, base plates, contacts. A heme is 2,000 faces on
    //            4HHB and is exactly as unchanged by a side-chain click as
    //            the ribbon is - it was being rebuilt because it happened to
    //            be made of sticks.
    //   side     the side chains, which are what the click changed.
    //
    // The cut between the last two is `sc`, and it comes from cartoon/geom.js
    // rather than being worked out here: the CA-CB bond has one end on the
    // backbone and one in the side-chain map, and classifying by the position
    // index reads it as backbone while the CB-CG bond beside it reads as side
    // chain. Those two share a welded face. Measured with geom's own flag:
    // 0 mixed welds and 0 shared edges on 4HHB, 3PTB and 1EHZ.
    // 🔴 AND A LONE ATOM IS NOT THE RIBBON, however unlike a stick it is.
    //
    // The grouping asked one question - is it a stick? - so a disc, which is
    // neither, fell into the ribbon group. Group 0 is the part the station
    // table describes, and the table is built by walking `rib` prims, which a
    // disc is not: so part 0 held nine more faces than the table did, and
    // refreshSticksFrom declines on exactly that mismatch ("the tail is not
    // just sticks"). Nine magnesium and manganese ions took the whole
    // trajectory fast path away from 1EHZ - every control, every frame - and
    // the decline named the count without naming the cause, which is what
    // stationDecline() was added to fix.
    //
    // A disc belongs with the ligands and the base plates: it is not on the
    // backbone curve, it has no stations, and it IS rebuilt per frame - its
    // quad is emitted in projected space and unprojected, so it has to be.
    // Group 1 is refreshed by refreshSticksFrom, which is where it wanted to be
    // all along.
    let g0 = null, g1 = null, g2 = null;
    const nF = faces.length;
    for (let fi = 0; fi < nF; fi++) {
        const f = faces[fi];
        const g = f.disc ? 1 : (f.stick ? (f.sc ? 2 : 1) : 0);
        if (g === 0) {
            if (g0 !== null) g0.push(f);
        } else {
            if (g0 === null) g0 = faces.slice(0, fi);
            if (g === 1) (g1 || (g1 = [])).push(f);
            else (g2 || (g2 = [])).push(f);
        }
    }
    const groups = [g0 || faces, g1 || [], g2 || []];
    // 🔴 WHETHER THE SIDE CHAINS ARE STATIONED IS NEEDED BEFORE THE LOOP, NOT
    // AFTER IT. It used to be read where the parts are concatenated, which is
    // past the point where each part is BUILT - and the build has to know,
    // because a stationed face's outward normal comes from its station's frame
    // rather than from the winding. See the SM offset below.
    const stationedSide = (groups[2].length > 0 && !!groups[2][0].stationed);
    const RB = window.__rebuild || {};
    const t0 = performance.now();

    // ...and the same question for the side chains, asked once: the table has
    // to cover the ribbon AND them, since it describes them in that order.
    // 🔴 EXACTLY THE FACES THE TABLE WILL BE ACCEPTED FOR, and not "at least".
    // installStations takes a table only when it describes no more faces than
    // the rows it is handed (the ribbon's, and the stationed side group's after
    // them); a table can describe MORE - a ligand's sticks carry stations and are
    // counted by it, yet build into the `other` group, which is not a prefix of
    // the mesh - and then it is refused. Skipping the rows on "at least" left
    // that frame with a refused table and no rows to draw the ribbon from:
    // hemoglobin loaded after another structure came up as outlines and nothing
    // else, for good. The skip and the install now ask the same question.
    const sideRowsUnused = stationedSide && stationDraw
        && stationCoverCount === groups[0].length + groups[2].length
        && !(typeof window !== 'undefined' && window.__stationRowCheck);
    // ...the two that are worth keeping, each against a hash of its own faces
    const parts = [];
    for (let g = 0; g < 3; g++) {
        const face = groups[g];
        // CONTACTS RIDE WITH `other`: they are strokes rather than faces, and
        // they change when the contacts change, which is not when a side chain
        // does.
        const ln = (g === 1) ? lines : null;
        if (g === 2 && !face.length) {
            parts.push({
                count: 0, rad: 0, scale, centroids: EMPTY_FILL,
                fill: EMPTY_FILL, edges: null, edgeSrc: null, edgeCount: 0,
                hasContacts: false, bytes: 0,
            });
            continue;
        }
        if (g === 2) {                      // always rebuilt: it is the change
            parts.push(buildMeshPart(face, scale, P0, ln,
                sideRowsUnused, sideRowsUnused ? groups[0].length : 0));
            continue;
        }
        if (g === 1 && !face.length && (!ln || !ln.length)) {
            RB.otherReused = !otherPart;
            otherPart = null;
            parts.push({
                count: 0, rad: 0, scale, centroids: EMPTY_FILL,
                fill: EMPTY_FILL, edges: null, edgeSrc: null, edgeCount: 0,
                hasContacts: false, bytes: 0,
            });
            continue;
        }
        const slot = g === 0 ? ribbonPart : otherPart;
        // 🔴 THE RIBBON'S INSTANCE ROWS ARE NOT DRAWN WHEN THE TABLE COVERS IT.
        // drawResident issues part 0 from the station buffer, so the 48 floats
        // a face contributes here are built, uploaded and never read. The test
        // is exact rather than hopeful: the table was made from this frame's
        // prims and says how many faces it describes, and it has to be every
        // one of them - a table covering a prefix leaves the rest to be drawn
        // from these rows.
        // 🔴 AND THE ROW CHECK FORCES THEM TO BE BUILT, or it compares a thing
        // with itself. With the rows skipped, makeResidentStations takes the
        // face-derived path - and the check's "other" derivation is that same
        // path, so it would agree perfectly while proving nothing. The flag is
        // tests/station_rows.py's alone.
        const rowsUnused = (g === 0) && stationDraw
            && stationCoverCount === face.length + (stationedSide ? groups[2].length : 0) && face.length > 0   // exactly what installStations will accept: see sideRowsUnused
            && !(typeof window !== 'undefined' && window.__stationRowCheck);
        // ...and the cache is keyed on it, because a part built without its
        // rows must never be handed to a frame that will draw them.
        if (g === 0 && typeof window !== 'undefined') {
            window.__ribbonRowsSkipped = (window.__ribbonRowsSkipped || 0)
                + (rowsUnused ? 1 : 0);
            window.__ribbonRowsBuilt = (window.__ribbonRowsBuilt || 0)
                + (rowsUnused ? 0 : 1);
        }
        const hasRibCap = (g === 0 && ribCap && ribCap.pieceCount > 0 && !rowsUnused);
        const totalFaceN = hasRibCap ? (ribCap.faceCount + face.length) : face.length;
        const canKeep = rowsUnused || (totalFaceN * FILL_BYTES <= MESH_KEEP_MAX_BYTES && !(hasRibCap && face.length > 0));
        const lKey = (g === 1) ? linesKeyOf(ln) : 0;
        const extraKey = lKey ^ (rowsUnused ? 0x5bf03635 : 0);
        const hdrHash = canKeep ? _ribbonHdrHash(totalFaceN, P0) : 0;
        const mayHitSlot = !!(slot && canKeep && slot.nF === totalFaceN && slot.scale === scale
            && slot.hdrHash === hdrHash && slot.extraKey === extraKey);
        const hash = mayHitSlot
            ? (((hasRibCap ? _ribHashFromCollector(ribCap, scale, hdrHash) : ribbonHashOf(face, scale, P0)) ^ extraKey) >>> 0)
            : 0;
        let part = (mayHitSlot && slot.hash === hash) ? slot.part : null;
        const cameFromCache = !!part;
        if (g === 0) {
            RB.ribbonReused = cameFromCache;
            if (typeof window !== 'undefined') {
                if (cameFromCache) window.__sidechainBuilds = (window.__sidechainBuilds || 0) + 1;
                else window.__ribbonBuilds = (window.__ribbonBuilds || 0) + 1;
            }
        }
        if (g === 1) RB.otherReused = cameFromCache;
        if (!part) {
            if (hasRibCap) {
                const ribPart0 = buildRibbonMeshFromCollector(ribCap, scale, P0, (canKeep && face.length === 0) ? hdrHash : undefined);
                if (face.length > 0) {
                    const arrowPart = buildMeshPart(face, scale, P0, ln, false, 0, undefined);
                    part = {
                        subparts: [ribPart0, arrowPart],
                        count: ribPart0.count + arrowPart.count,
                        rad: Math.max(ribPart0.rad, arrowPart.rad),
                        scale: ribPart0.scale,
                        centroids: EMPTY_FILL,
                        fill: EMPTY_FILL,
                        edges: null,
                        edgeSrc: null,
                        edgeCount: ribPart0.edgeCount + arrowPart.edgeCount,
                        hasContacts: !!(ribPart0.hasContacts || arrowPart.hasContacts),
                        bytes: ribPart0.bytes + arrowPart.bytes,
                        _ribHash: 0,
                    };
                } else {
                    part = ribPart0;
                }
            } else {
                part = buildMeshPart(face, scale, P0, ln, rowsUnused, 0, canKeep ? hdrHash : undefined);
            }
            if (g === 0) {
                window.__mrRibbon = Object.assign({}, window.__mrPhase);
                window.__edgeStatsRibbon = Object.assign({}, window.__edgeStats);
            }
            const finalHash = canKeep ? ((part._ribHash ^ extraKey) >>> 0) : 0;
            const keep = (canKeep && part.bytes <= MESH_KEEP_MAX_BYTES)
                ? { hash: finalHash, part, nF: totalFaceN, scale, hdrHash, extraKey }
                : null;
            if (g === 0) ribbonPart = keep; else otherPart = keep;
        } else {
            if (face.length > 0) patchPalette(part, face, RB);
        }
        parts.push(part);
    }
    // ...and the ribbon's own faces, for the station rows. The fifteen static
    // floats a station row carries are all facesOf's - the colour and the three
    // flag words - so they can be read off the face instead of lifted out of a
    // 48-float instance row that the station path never draws. Kept only while
    // that path is on, for the same reason stationFillRows is.
    stationFillFaces = stationDraw ? (stationedSide ? groups[0].concat(groups[2]) : groups[0]) : null;
    RB.nRibbon = groups[0].length;
    RB.nOther = groups[1].length;
    RB.nSide = groups[2].length;
    RB.stickMs = +(performance.now() - t0).toFixed(1);
    const orderedParts = stationedSide ? [parts[0], parts[2], parts[1]] : parts;
    // 🔴 WHICH SPAN IS WHICH DEPENDS ON THIS, AND ONE READER DID NOT KNOW.
    // The mesh is ribbon, SIDE CHAINS, other when the table covers the side
    // chains too, and ribbon, other, side chains when it does not - so a span
    // index means two different parts. refreshSticksFrom read span 0 as "what
    // the stations cover" and spans 1 and 2 as "the sticks to rebuild", which
    // is only the second layout. See the note there.
    residentStationedSide = stationedSide;
    return installParts(orderedParts, scale);
}

/**
 * THE SLOTS, PUT BACK. A kept part's fill carries each face's baked colour AND
 * the palette slot it came from, and only the slot moves when a side chain is
 * added - `ci` indexes the segment list and a side-chain bond IS a segment.
 * Rewriting one float per face is too small to measure, and it is what keeps a
 * later colour change (which repaints from the palette without rebuilding)
 * exact.
 *
 * The OUTLINE's slots are not patched: an edge takes its slot from whichever
 * face claimed it first and the build does not record which that was. That is
 * the one approximation here - an outline tint on a couple of faces after a
 * palette change, never a fill and never a shape.
 */
function patchPalette(part, face, RB) {
    if (!part.fill || !part.fill.length) return;
    const ff32 = new Float32Array(part.fill.buffer, part.fill.byteOffset, part.fill.length);
    let patched = 0;
    for (let i = 0; i < face.length; i++) {
        const want = face[i].pal === undefined ? -1 : face[i].pal;
        const at = i * FILL_STRIDE + FILL_PAL_AT;
        if (ff32[at] !== want) { ff32[at] = want; patched++; }
    }
    if (RB) RB.palPatched = (RB.palPatched || 0) + patched;
}

/**
 * THE PARTS, CONCATENATED AND UPLOADED, in the order they are given: ribbon,
 * then the other sticks, then the side chains.
 *
 * That order is not the depth order the prims were sorted into, and where two
 * surfaces land on exactly the same depth `depthFunc(LESS)` gives the pixel to
 * whichever was drawn first. It moves 260 pixels of 357,604 on 4HHB with 400
 * side chains out, every one on a seam, none on open ribbon - and the winner
 * at a tie was already arbitrary. See docs/SELECTION_MARK.md's neighbour, the
 * mesh notes in CLAUDE.md.
 */
function _appendPartEdgeSrc(src, edSrc, so, faceBase) {
    for (let i = 0; i < src.length; i += ED_SRC) {
        const oa = src[i]; const ob = src[i + 1];
        const fa = src[i + 2]; const fb = src[i + 3];
        edSrc[so++] = oa < 0 ? -1 : oa + faceBase * 12;
        edSrc[so++] = ob < 0 ? -1 : ob + faceBase * 12;
        edSrc[so++] = fa < 0 ? -1 : fa + faceBase;
        edSrc[so++] = fb < 0 ? -1 : fb + faceBase;
        edSrc[so++] = src[i + 4];
        edSrc[so++] = src[i + 5];
        edSrc[so++] = src[i + 6];
    }
    return so;
}

function installParts(parts, scale) {
    let nFill = 0; let nEdge = 0; let nCen = 0; let count = 0;
    let rad = 0; let hasContacts = false; let edges = 0;
    let tailRadius = 0;
    let fillParts = 0; let onlyFillPart = null;
    let cenParts = 0; let onlyCenPart = null;
    for (let gi = 0; gi < parts.length; gi += 1) {
        const p = parts[gi];
        count += p.count;
        edges += p.edgeCount;
        if (p.rad > rad) rad = p.rad;
        if (gi > 0 && p.rad > tailRadius) tailRadius = p.rad;
        if (p.hasContacts) hasContacts = true;
        const sp = p.subparts;
        if (sp) {
            for (let si = 0; si < sp.length; si += 1) {
                const q = sp[si];
                if (q.fill.length > 0) { fillParts++; onlyFillPart = q; nFill += q.fill.length; }
                if (q.centroids.length > 0) { cenParts++; onlyCenPart = q; nCen += q.centroids.length; }
                if (q.edges && q.edges.length > 0) nEdge += q.edges.length;
            }
        } else {
            if (p.fill.length > 0) { fillParts++; onlyFillPart = p; nFill += p.fill.length; }
            if (p.centroids.length > 0) { cenParts++; onlyCenPart = p; nCen += p.centroids.length; }
            if (p.edges && p.edges.length > 0) nEdge += p.edges.length;
        }
    }
    // Allocate fresh GL handles whenever the previous live buffers are retained in meshCache.
    activeCacheEntry = null;
    if (!buf3 || isCachedHandle('glFillBuf', buf3)) buf3 = trackGL(gl.createBuffer());
    if (!nEdge && isCachedHandle('glEdgeBuf', bufInk)) bufInk = null;
    if (palTex && isCachedHandle('glPalTex', palTex)) {
        palTex = null; palW = 0; palH = 0; appPalSig = '';
    }
    if (visTex && isCachedHandle('glVisTex', visTex)) {
        visTex = null; visW = 0; visH = 0; visData = null; visStamp = ''; visStateStamp = '';
    }
    const singleFill = (fillParts === 1);
    const singleCen = (cenParts === 1 && !stationDraw);
    const glFillReady = isLiveGL(buf3);
    const useSubFill = !singleFill && glFillReady && nFill > 65536
        && typeof gl.bufferSubData === 'function'
        && !stationDraw && !window.__gpuDiag && !window.__meshDigest;
    const fill = (singleFill || useSubFill) ? (singleFill ? onlyFillPart.fill : null) : new Uint32Array(nFill);
    const cen = singleCen ? onlyCenPart.centroids : new Float32Array(nCen);
    if (useSubFill) {
        gl.bindBuffer(gl.ARRAY_BUFFER, buf3);
        gl.bufferData(gl.ARRAY_BUFFER, nFill * 4, gl.STATIC_DRAW);
    }
    let fo = 0; let co = 0;
    residentPartSpans = [];
    let eSpan = 0; let fBase = 0;
    for (let gi = 0; gi < parts.length; gi++) {
        const p = parts[gi];
        const fo0 = fo; const co0 = co; const eo0 = eSpan;
        const sp = p.subparts;
        if (sp) {
            for (let si = 0; si < sp.length; si += 1) {
                const q = sp[si];
                if (q.fill.length) {
                    if (useSubFill) gl.bufferSubData(gl.ARRAY_BUFFER, fo * 4, q.fill);
                    else if (!singleFill) fill.set(q.fill, fo);
                    fo += q.fill.length;
                }
                if (!singleCen && q.centroids.length) cen.set(q.centroids, co);
                co += q.centroids.length;
                eSpan += q.edges ? q.edges.length : 0;
            }
        } else {
            if (p.fill.length) {
                if (useSubFill) gl.bufferSubData(gl.ARRAY_BUFFER, fo * 4, p.fill);
                else if (!singleFill) fill.set(p.fill, fo);
                fo += p.fill.length;
            }
            if (!singleCen && p.centroids.length) cen.set(p.centroids, co);
            co += p.centroids.length;
            eSpan += p.edges ? p.edges.length : 0;
        }
        residentPartSpans.push({
            fillAt: fo0, fillLen: fo - fo0,
            cenAt: co0, cenLen: co - co0,
            edgeAt: eo0, edgeLen: eSpan - eo0,
            count: p.count, faceBase: fBase,
        });
        fBase += p.count;
    }
    if (!useSubFill) {
        gl.bindBuffer(gl.ARRAY_BUFFER, buf3);
        gl.bufferData(gl.ARRAY_BUFFER, fill, gl.STATIC_DRAW);
    }
    // THE INSTANCE ROWS, FOR A CONSUMER THAT WANTS TO CHECK THEM. Behind the
    // same flag as __faces, because it is the whole mesh - 1.3 MB on a
    // mid-sized protein - and pinning that for the life of the page is what
    // the note on __gpuDiag above is about.
    //
    // 🔴 tests/PERF_NOTES.md SAYS __fillHash AND __edgeHash WERE KEPT. They
    // were not: nothing in src/ has defined either for some time, and two
    // comments in this file were written against them on the strength of that
    // sentence. What is here is the array itself, which is strictly more than
    // a hash and is what a tolerance comparison needs.
    if (window.__gpuDiag) window.__fill = _unpackFillRows(fill);
    // ...and kept for the station path, which needs the row it lifts its flags
    // and colours out of. Only while that path is switched on: it is the whole
    // mesh, 1.3 MB on a mid-sized protein, and pinning it for everyone to hold
    // a copy nobody reads is what the note on __gpuDiag above is about.
    // 🔴 THE RIBBON PART'S OWN ROWS, NOT THE CONCATENATION. This was the
    // combined fill, which worked only because the ribbon is the first part in
    // it - and stops working the moment the ribbon contributes NO rows, which
    // is what happens when the station table covers it. The combined array is
    // then the TAIL's rows, and reading the table's fifteen floats out of them
    // gave a ligand's colour to a ribbon face: 18.2% of the frame on a
    // structure with side chains, and the table refusing on anything with a
    // tail at all. An empty array here now means exactly what it should - the
    // ribbon's rows were never built.
    stationFillRows = stationDraw ? (parts[0] ? (parts[0].subparts ? fill.subarray(0, residentPartSpans[0].fillLen) : parts[0].fill) : fill) : null;

    let ed = null;
    let edSrc = null;
    let glEdgeReady = !nEdge;
    if (nEdge) {
        if (!bufInk || isCachedHandle('glEdgeBuf', bufInk)) bufInk = trackGL(gl.createBuffer());
        glEdgeReady = isLiveGL(bufInk);
        let edgeParts = 0; let onlyEdgePart = null; let anyEdgeSrc = false;
        for (let gi = 0; gi < parts.length; gi++) {
            const p = parts[gi];
            if (!p) continue;
            const sp = p.subparts;
            if (sp) {
                for (let si = 0; si < sp.length; si += 1) {
                    const q = sp[si];
                    if (q && q.edges && q.edges.length) { edgeParts++; onlyEdgePart = q; }
                    if (q && q.edgeSrc) anyEdgeSrc = true;
                }
            } else {
                if (p.edges && p.edges.length) { edgeParts++; onlyEdgePart = p; }
                if (p.edgeSrc) anyEdgeSrc = true;
            }
        }
        const useSubEdge = edgeParts > 1 && !anyEdgeSrc && glEdgeReady && nEdge > 65536
            && typeof gl.bufferSubData === 'function'
            && !window.__gpuDiag && !window.__meshDigest && !window.__edgeCapture;
        if (edgeParts === 1 && !anyEdgeSrc) {
            ed = onlyEdgePart.edges;
            gl.bindBuffer(gl.ARRAY_BUFFER, bufInk);
            gl.bufferData(gl.ARRAY_BUFFER, ed, gl.STATIC_DRAW);
        } else {
            if (useSubEdge) {
                gl.bindBuffer(gl.ARRAY_BUFFER, bufInk);
                gl.bufferData(gl.ARRAY_BUFFER, nEdge * 4, gl.STATIC_DRAW);
            } else {
                ed = new Uint32Array(nEdge);
                edSrc = anyEdgeSrc ? new Int32Array(nEdge / ED_FLOATS * ED_SRC).fill(-1) : null;
            }
            let eo = 0;
            let so = 0;
            let faceBase = 0;
            for (let gi = 0; gi < parts.length; gi++) {
                const p = parts[gi];
                const sp = p.subparts;
                if (sp) {
                    for (let si = 0; si < sp.length; si += 1) {
                        const q = sp[si];
                        if (q.edges) {
                            if (useSubEdge) { if (q.edges.length) gl.bufferSubData(gl.ARRAY_BUFFER, eo * 4, q.edges); }
                            else ed.set(q.edges, eo);
                            eo += q.edges.length;
                            if (edSrc && q.edgeSrc) so = _appendPartEdgeSrc(q.edgeSrc, edSrc, so, faceBase);
                            else if (edSrc) so += (q.edges.length / ED_FLOATS) * ED_SRC;
                        }
                        faceBase += q.count;
                    }
                } else {
                    if (p.edges) {
                        if (useSubEdge) { if (p.edges.length) gl.bufferSubData(gl.ARRAY_BUFFER, eo * 4, p.edges); }
                        else ed.set(p.edges, eo);
                        eo += p.edges.length;
                        if (edSrc && p.edgeSrc) so = _appendPartEdgeSrc(p.edgeSrc, edSrc, so, faceBase);
                        else if (edSrc) so += (p.edges.length / ED_FLOATS) * ED_SRC;
                    }
                    faceBase += p.count;
                }
            }
            if (!useSubEdge) {
                gl.bindBuffer(gl.ARRAY_BUFFER, bufInk);
                gl.bufferData(gl.ARRAY_BUFFER, ed, gl.STATIC_DRAW);
            }
        }
    }
    // ...kept, so the station path can rewrite the outline without rebuilding
    // the adjacency. Nothing else reads them.
    residentEdges = ed && edSrc ? { ed, edSrc } : null;
    // ...and a COPY of them for the harness, which needs two builds side by
    // side in one process and cannot use these: `residentEdges` is replaced by
    // the next build and `ed` is the very buffer the refresh writes through.
    // Only while the flag is set - it is the whole outline, megabytes on a
    // large structure. See tests/station_edges.py.
    if (window.__edgeCapture) {
        window.__edgeCaptured = ed && edSrc
            ? { ed: _unpackEdgeRows(ed), edSrc: Int32Array.from(edSrc) }
            : null;
        window.__edgeCaptures = (window.__edgeCaptures || 0) + 1;
    }
    // ASKED OF THE WHOLE MESH, not of each part. They are kept and dropped
    // together - a mesh restored with its fills and without its outline is not
    // a mesh - so a fill just under the cap and an outline just over it must
    // not leave one of them pinned for a restore that can never happen.
    // Release duplicate CPU float arrays once uploaded into resident GL VBOs;
    // keep `ed` only when `edSrc` is present for station-table edge updates.
    const fillByteLen = nFill * 4;
    const edgeByteLen = nEdge * 4;
    const meshBytes = fillByteLen + edgeByteLen;
    const hold = keepArrays && meshBytes <= MESH_KEEP_MAX_BYTES;
    lastFillBytes = (hold || glFillReady) ? fillByteLen : 0;
    lastEdgeBytes = (hold || (nEdge && glEdgeReady)) ? edgeByteLen : 0;
    lastFill = (hold && !glFillReady) ? fill : null;
    lastEdges = (hold && (!glEdgeReady || edSrc)) ? ed : null;
    edgeCount = edges;
    residentHasContacts = hasContacts;

    if (window.__meshDigest) {
        const rowHash = (arr, stride) => {
            let acc = 0;
            for (let i = 0; i + stride <= arr.length; i += stride) {
                let h = 2166136261 >>> 0;
                for (let k = 0; k < stride; k++) {
                    const q = Math.round(arr[i + k] * 100) | 0;
                    h ^= q & 255; h = Math.imul(h, 16777619) >>> 0;
                    h ^= (q >>> 8) & 255; h = Math.imul(h, 16777619) >>> 0;
                    h ^= (q >>> 16) & 255; h = Math.imul(h, 16777619) >>> 0;
                }
                acc = (acc + h) >>> 0;
            }
            return acc;
        };
        const uFill = _unpackFillRows(fill);
        const uEd = ed ? _unpackEdgeRows(ed) : null;
        window.__meshDigest = { fill: rowHash(uFill, 48), fillN: uFill.length / 48,
            edges: uEd ? rowHash(uEd, 19) : 0, edgeN: uEd ? uEd.length / 19 : 0 };
    }

    // one texel per residue, sized to the structure
    ensureVisTexture(resMap && resMap.nBase ? resMap.nBase : 1);
    // WHERE THE COLOURS COME FROM is the consumer's business: the harness has a
    // colour-scheme dropdown, the app has a five-level hierarchy it has already
    // resolved. Both hand over a function, and recolour() calls the same one -
    // which is what makes a colour change a texture upload and not a rebuild.
    if (paletteSource) setPalette(paletteSource());
    srCache = null; srKey = '';
    resident = { count, zMin: -rad, zMax: rad, scale, centroids: cen };
    // ...and what of that radius is NOT the ribbon, kept for the correction
    // that follows installStations. The station table describes the ribbon
    // alone, and the depth range still has to hold a side chain that reaches
    // further out than the backbone.
    resident.tailRad = tailRadius;
    return resident;
}

// THE SPAN OF PRIM DEPTHS AT THIS VIEW, which is what the renderer normalises
// its `near` over - min and max of the face centroids' view z. Recomputed every
// frame, because it turns with the model: a loop over three floats per face,
// which is about ten microseconds on 3000 faces and three hundred on 100000.
// Cached on the rotation so a redraw that has not turned pays nothing.
let srCache = null;
let srKey = '';
let hullBuildBudget = 2;
let hullBudgetResetMs = -1;

function canBuildCentroidHull() {
    const now = (typeof performance !== 'undefined' && performance.now)
        ? performance.now() : Date.now();
    if (now - hullBudgetResetMs >= 8) {
        hullBudgetResetMs = now;
        hullBuildBudget = 2;
    }
    if (hullBuildBudget <= 0) return false;
    hullBuildBudget--;
    return true;
}

function invalidateShadeRange(animated) {
    activeCacheEntry = null;
    srCache = null;
    srKey = '';
    if (resident) {
        resident._srCache = null;
        resident.hull = undefined;
        if (animated) resident.hullAnimated = true;
    }
}

// Exact 3D Quickhull over face centroids: min/max along any view vector <n, p>
// is strictly attained on the convex hull vertices, shrinking 10k-50k-point
// scans to ~100-320 points with zero shading difference.
function buildCentroidHull(cen) {
    const nFloats = cen ? cen.length : 0;
    const nPts = (nFloats / 3) | 0;
    if (nPts <= 384) return null;

    const idxMin = new Int32Array(13);
    const idxMax = new Int32Array(13);
    const valMin = new Float64Array(13).fill(Infinity);
    const valMax = new Float64Array(13).fill(-Infinity);
    for (let i = 0, p = 0; i < nPts; i++, p += 3) {
        const x = cen[p], y = cen[p + 1], z = cen[p + 2];
        if (!(x === x && y === y && z === z)) continue;
        const xpy = x + y, xmy = x - y;
        const xzp = x + z, xzm = x - z, yzp = y + z, yzm = y - z;
        const d9 = xpy + z, d10 = xpy - z, d11 = xmy + z, d12 = xmy - z;
        if (x < valMin[0]) { valMin[0] = x; idxMin[0] = i; } if (x > valMax[0]) { valMax[0] = x; idxMax[0] = i; }
        if (y < valMin[1]) { valMin[1] = y; idxMin[1] = i; } if (y > valMax[1]) { valMax[1] = y; idxMax[1] = i; }
        if (z < valMin[2]) { valMin[2] = z; idxMin[2] = i; } if (z > valMax[2]) { valMax[2] = z; idxMax[2] = i; }
        if (xpy < valMin[3]) { valMin[3] = xpy; idxMin[3] = i; } if (xpy > valMax[3]) { valMax[3] = xpy; idxMax[3] = i; }
        if (xmy < valMin[4]) { valMin[4] = xmy; idxMin[4] = i; } if (xmy > valMax[4]) { valMax[4] = xmy; idxMax[4] = i; }
        if (xzp < valMin[5]) { valMin[5] = xzp; idxMin[5] = i; } if (xzp > valMax[5]) { valMax[5] = xzp; idxMax[5] = i; }
        if (xzm < valMin[6]) { valMin[6] = xzm; idxMin[6] = i; } if (xzm > valMax[6]) { valMax[6] = xzm; idxMax[6] = i; }
        if (yzp < valMin[7]) { valMin[7] = yzp; idxMin[7] = i; } if (yzp > valMax[7]) { valMax[7] = yzp; idxMax[7] = i; }
        if (yzm < valMin[8]) { valMin[8] = yzm; idxMin[8] = i; } if (yzm > valMax[8]) { valMax[8] = yzm; idxMax[8] = i; }
        if (d9 < valMin[9]) { valMin[9] = d9; idxMin[9] = i; } if (d9 > valMax[9]) { valMax[9] = d9; idxMax[9] = i; }
        if (d10 < valMin[10]) { valMin[10] = d10; idxMin[10] = i; } if (d10 > valMax[10]) { valMax[10] = d10; idxMax[10] = i; }
        if (d11 < valMin[11]) { valMin[11] = d11; idxMin[11] = i; } if (d11 > valMax[11]) { valMax[11] = d11; idxMax[11] = i; }
        if (d12 < valMin[12]) { valMin[12] = d12; idxMin[12] = i; } if (d12 > valMax[12]) { valMax[12] = d12; idxMax[12] = i; }
    }
    const dx = valMax[0] - valMin[0], dy = valMax[1] - valMin[1], dz = valMax[2] - valMin[2];
    const diag = Math.sqrt(dx * dx + dy * dy + dz * dz);
    if (!(diag > 1e-9)) return null;
    const eps = 1e-6 * diag;

    const seeds = [];
    for (let k = 0; k < 13; k++) {
        const a = idxMin[k], b = idxMax[k];
        if (seeds.indexOf(a) < 0) seeds.push(a);
        if (seeds.indexOf(b) < 0) seeds.push(b);
    }
    if (seeds.length < 4) return null;

    const p6 = [idxMin[0], idxMax[0], idxMin[1], idxMax[1], idxMin[2], idxMax[2]];
    let i0 = p6[0], i1 = p6[1], bestD2 = -1;
    for (let a = 0; a < 6; a++) {
        const ia = p6[a], ax = cen[ia * 3], ay = cen[ia * 3 + 1], az = cen[ia * 3 + 2];
        for (let b = a + 1; b < 6; b++) {
            const ib = p6[b];
            const ddx = cen[ib * 3] - ax, ddy = cen[ib * 3 + 1] - ay, ddz = cen[ib * 3 + 2] - az;
            const d2 = ddx * ddx + ddy * ddy + ddz * ddz;
            if (d2 > bestD2) { bestD2 = d2; i0 = ia; i1 = ib; }
        }
    }
    if (!(bestD2 > eps * eps)) return null;
    const p0x = cen[i0 * 3], p0y = cen[i0 * 3 + 1], p0z = cen[i0 * 3 + 2];
    const abx = cen[i1 * 3] - p0x, aby = cen[i1 * 3 + 1] - p0y, abz = cen[i1 * 3 + 2] - p0z;
    const ab2 = abx * abx + aby * aby + abz * abz;
    let i2 = -1, bestLineD2 = -1;
    for (let si = 0; si < seeds.length; si++) {
        const ic = seeds[si];
        if (ic === i0 || ic === i1) continue;
        const vx = cen[ic * 3] - p0x, vy = cen[ic * 3 + 1] - p0y, vz = cen[ic * 3 + 2] - p0z;
        const cx = aby * vz - abz * vy, cy = abz * vx - abx * vz, cz = abx * vy - aby * vx;
        const ld2 = (cx * cx + cy * cy + cz * cz) / ab2;
        if (ld2 > bestLineD2) { bestLineD2 = ld2; i2 = ic; }
    }
    if (i2 < 0 || !(bestLineD2 > eps * eps)) return null;
    const acx = cen[i2 * 3] - p0x, acy = cen[i2 * 3 + 1] - p0y, acz = cen[i2 * 3 + 2] - p0z;
    let nx = aby * acz - abz * acy, ny = abz * acx - abx * acz, nz = abx * acy - aby * acx;
    const nLen = Math.sqrt(nx * nx + ny * ny + nz * nz);
    if (!(nLen > 1e-12 * diag * diag)) return null;
    nx /= nLen; ny /= nLen; nz /= nLen;
    const pd = nx * p0x + ny * p0y + nz * p0z;
    let i3 = -1, bestAbsDist = -1, bestSigned = 0;
    for (let si = 0; si < seeds.length; si++) {
        const id = seeds[si];
        if (id === i0 || id === i1 || id === i2) continue;
        const dist = nx * cen[id * 3] + ny * cen[id * 3 + 1] + nz * cen[id * 3 + 2] - pd;
        const ad = Math.abs(dist);
        if (ad > bestAbsDist) { bestAbsDist = ad; i3 = id; bestSigned = dist; }
    }
    if (i3 < 0 || !(bestAbsDist > eps)) {
        for (let id = 0; id < nPts; id++) {
            if (id === i0 || id === i1 || id === i2) continue;
            const dist = nx * cen[id * 3] + ny * cen[id * 3 + 1] + nz * cen[id * 3 + 2] - pd;
            const ad = Math.abs(dist);
            if (ad > bestAbsDist) { bestAbsDist = ad; i3 = id; bestSigned = dist; }
        }
        if (i3 < 0 || !(bestAbsDist > eps)) return null;
    }
    if (bestSigned > 0) { const t = i1; i1 = i2; i2 = t; }

    const faces = [];
    function makeFace(a, b, c) {
        const ax = cen[a * 3], ay = cen[a * 3 + 1], az = cen[a * 3 + 2];
        const ux = cen[b * 3] - ax, uy = cen[b * 3 + 1] - ay, uz = cen[b * 3 + 2] - az;
        const vx = cen[c * 3] - ax, vy = cen[c * 3 + 1] - ay, vz = cen[c * 3 + 2] - az;
        let fnx = uy * vz - uz * vy, fny = uz * vx - ux * vz, fnz = ux * vy - uy * vx;
        const fl = Math.sqrt(fnx * fnx + fny * fny + fnz * fnz);
        if (!(fl > 1e-18)) return null;
        fnx /= fl; fny /= fl; fnz /= fl;
        return { a, b, c, nx: fnx, ny: fny, nz: fnz, d: fnx * ax + fny * ay + fnz * az, dead: false, pts: null };
    }
    const f0 = makeFace(i0, i1, i2), f1 = makeFace(i0, i3, i1);
    const f2 = makeFace(i1, i3, i2), f3 = makeFace(i2, i3, i0);
    if (!f0 || !f1 || !f2 || !f3) return null;
    faces.push(f0, f1, f2, f3);

    const live = [0, 1, 2, 3];
    const visIdx = [];
    const visEdges = new Set();
    const horizon = [];
    const orphaned = [];

    function stepApex(pIdx, epsVis, reassign) {
        const px = cen[pIdx * 3], py = cen[pIdx * 3 + 1], pz = cen[pIdx * 3 + 2];
        visIdx.length = 0;
        for (let li = 0; li < live.length; li++) {
            const f = faces[live[li]];
            if (f.nx * px + f.ny * py + f.nz * pz - f.d > epsVis) visIdx.push(li);
        }
        if (!visIdx.length) return true;
        visEdges.clear();
        horizon.length = 0;
        orphaned.length = 0;
        for (let k = 0; k < visIdx.length; k++) {
            const f = faces[live[visIdx[k]]];
            visEdges.add(f.a * 4294967296 + f.b);
            visEdges.add(f.b * 4294967296 + f.c);
            visEdges.add(f.c * 4294967296 + f.a);
        }
        for (let k = 0; k < visIdx.length; k++) {
            const f = faces[live[visIdx[k]]];
            if (!visEdges.has(f.b * 4294967296 + f.a)) horizon.push(f.a, f.b);
            if (!visEdges.has(f.c * 4294967296 + f.b)) horizon.push(f.b, f.c);
            if (!visEdges.has(f.a * 4294967296 + f.c)) horizon.push(f.c, f.a);
            f.dead = true;
            if (f.pts) {
                for (let m = 0; m < f.pts.length; m++) orphaned.push(f.pts[m]);
                f.pts = null;
            }
        }
        if (horizon.length < 6) {
            for (let k = 0; k < visIdx.length; k++) faces[live[visIdx[k]]].dead = false;
            return true;
        }
        for (let k = visIdx.length - 1; k >= 0; k--) {
            const li = visIdx[k];
            const last = live.pop();
            if (li < live.length) live[li] = last;
        }
        const newStart = faces.length;
        for (let hi = 0; hi < horizon.length; hi += 2) {
            const nf = makeFace(horizon[hi], horizon[hi + 1], pIdx);
            if (!nf) return false;
            const nfi = faces.length;
            faces.push(nf);
            live.push(nfi);
        }
        if (reassign && orphaned.length) {
            const nEnd = faces.length;
            for (let m = 0; m < orphaned.length; m++) {
                const op = orphaned[m];
                if (op === pIdx) continue;
                const ox = cen[op * 3], oy = cen[op * 3 + 1], oz = cen[op * 3 + 2];
                let bf = -1, bd = eps;
                for (let fi = newStart; fi < nEnd; fi++) {
                    const nf = faces[fi];
                    const dist = nf.nx * ox + nf.ny * oy + nf.nz * oz - nf.d;
                    if (dist > bd) { bd = dist; bf = fi; }
                }
                if (bf >= 0) {
                    if (!faces[bf].pts) faces[bf].pts = [];
                    faces[bf].pts.push(op);
                }
            }
        }
        return true;
    }

    for (let si = 0; si < seeds.length; si++) {
        const s = seeds[si];
        if (s === i0 || s === i1 || s === i2 || s === i3) continue;
        if (!stepApex(s, eps, false)) return null;
    }

    const fCountInit = live.length;
    const fnx = new Float64Array(fCountInit), fny = new Float64Array(fCountInit);
    const fnz = new Float64Array(fCountInit), fd = new Float64Array(fCountInit);
    for (let li = 0; li < fCountInit; li++) {
        const f = faces[live[li]];
        fnx[li] = f.nx; fny[li] = f.ny; fnz[li] = f.nz; fd[li] = f.d + eps;
    }
    const cx = (cen[i0 * 3] + cen[i1 * 3] + cen[i2 * 3] + cen[i3 * 3]) * 0.25;
    const cy = (cen[i0 * 3 + 1] + cen[i1 * 3 + 1] + cen[i2 * 3 + 1] + cen[i3 * 3 + 1]) * 0.25;
    const cz = (cen[i0 * 3 + 2] + cen[i1 * 3 + 2] + cen[i2 * 3 + 2] + cen[i3 * 3 + 2]) * 0.25;
    let rIn = Infinity;
    for (let li = 0; li < fCountInit; li++) {
        const dIn = -(fnx[li] * cx + fny[li] * cy + fnz[li] * cz - fd[li]);
        if (dIn < rIn) rIn = dIn;
    }
    const rIn2 = rIn > 0 ? (rIn * 0.999) * (rIn * 0.999) : 0;

    for (let i = 0, p = 0; i < nPts; i++, p += 3) {
        const x = cen[p], y = cen[p + 1], z = cen[p + 2];
        const rx = x - cx, ry = y - cy, rz = z - cz;
        if (rx * rx + ry * ry + rz * rz <= rIn2) continue;
        let bf = -1, bd = 0;
        for (let li = 0; li < fCountInit; li++) {
            const dist = fnx[li] * x + fny[li] * y + fnz[li] * z - fd[li];
            if (dist > bd) { bd = dist; bf = live[li]; }
        }
        if (bf >= 0) {
            if (!faces[bf].pts) faces[bf].pts = [];
            faces[bf].pts.push(i);
        }
    }

    const work = [];
    for (let li = 0; li < live.length; li++) {
        const fi = live[li];
        if (faces[fi].pts && faces[fi].pts.length) work.push(fi);
    }
    let wi = 0, steps = 0;
    while (wi < work.length) {
        const fi = work[wi++];
        const f = faces[fi];
        if (f.dead || !f.pts || !f.pts.length) continue;
        if (++steps > 4096) return null;
        const pts = f.pts;
        let apex = -1, bestD = eps;
        for (let k = 0; k < pts.length; k++) {
            const idx = pts[k];
            const dist = f.nx * cen[idx * 3] + f.ny * cen[idx * 3 + 1] + f.nz * cen[idx * 3 + 2] - f.d;
            if (dist > bestD) { bestD = dist; apex = idx; }
        }
        if (apex < 0) { f.pts = null; continue; }
        const newStart = faces.length;
        if (!stepApex(apex, eps * 0.25, true)) return null;
        for (let j = newStart; j < faces.length; j++) {
            if (faces[j].pts && faces[j].pts.length) work.push(j);
        }
    }

    const hullSet = new Set();
    for (let li = 0; li < live.length; li++) {
        const f = faces[live[li]];
        hullSet.add(f.a); hullSet.add(f.b); hullSet.add(f.c);
    }
    if (hullSet.size < 4 || hullSet.size * 1.1 >= nPts) return null;
    const out = new Float32Array(hullSet.size * 3);
    let oi = 0;
    for (const idx of hullSet) {
        out[oi++] = cen[idx * 3];
        out[oi++] = cen[idx * 3 + 1];
        out[oi++] = cen[idx * 3 + 2];
    }
    return out;
}

function shadeRange() {
    if (!resident || !resident.centroids) return [resident ? resident.zMin : -1,
        resident ? resident.zMax : 1];
    const R = viewRot;
    const a = R[2][0]; const b = R[2][1]; const d = R[2][2];
    const rc = resident.count;
    if (resident._srCache && resident._srA === a && resident._srB === b
        && resident._srD === d && resident._srCount === rc) {
        return resident._srCache;
    }
    let pts = resident.hull;
    if (pts === undefined) {
        if (resident._srSeen && !resident.hullAnimated
            && resident.centroids.length > 384 * 3 && canBuildCentroidHull()) {
            pts = buildCentroidHull(resident.centroids);
            resident.hull = pts;
        } else {
            resident._srSeen = true;
            pts = null;
        }
    }
    const c = pts || resident.centroids;
    let lo = Infinity; let hi = -Infinity;
    for (let i = 0; i < c.length; i += 3) {
        const z = a * c[i] + b * c[i + 1] + d * c[i + 2];
        if (z < lo) lo = z;
        if (z > hi) hi = z;
    }
    if (!(hi > lo)) { lo = resident.zMin; hi = resident.zMax; }
    const res = resident._srCache || [lo, hi];
    res[0] = lo; res[1] = hi;
    resident._srCache = res;
    resident._srA = a;
    resident._srB = b;
    resident._srD = d;
    resident._srCount = rc;
    srCache = res;
    srKey = 'v';
    return res;
}

// THE OCCLUSION ITSELF: a depth field in, a shadow/tint pair out, and a resolve
// that matches the interleaved rotation the sampling uses. Nothing here knows
// what drew the depth - FSAO reads a texture of view depths - which is why the
// tube and the cartoon can share it and differ only in what they hand in.
//
//   scale     device pixels per Angstrom at pe = 1
//   density   the kernel's areal weight, in segments per square Angstrom
//   selfBias  how much nearer a sample must be to count as something ELSE
//   strength  the Shadow control; intensity the per-unit darkening
function runOcclusion(cv, o) {
    // UNITS 4 AND 5, NOT 0 AND 1. The callers leave their own textures bound
    // on the low units - the cartoon reads its visibility map on 0 and its
    // palette on 1 - and this pass ran between those binds and the draw that
    // uses them. On 0 and 1 it left the depth field where the visibility map
    // should be and the raw occlusion where the palette should be: half the
    // drawing turned white and the density knob did nothing, because the damage
    // was in the palette rather than in the shadow.
        gl.bindFramebuffer(gl.FRAMEBUFFER, aoFbo);
        setActiveViewport(0, 0, activeW, activeH);
        gl.disable(gl.DEPTH_TEST); gl.depthMask(false);
        ensureOccProgs(false);
        gl.useProgram(progAO);
        const ua = (nm, v) => gl.uniform1f(uLoc(progAO, nm), v);
        gl.activeTexture(gl.TEXTURE4);
        gl.bindTexture(gl.TEXTURE_2D, zTex);
        gl.uniform1i(uLoc(progAO, 'uZTex'), 4);
        gl.uniform2f(uLoc(progAO, 'uTexel'), 1 / occTexW, 1 / occTexH);
        gl.uniform2f(uLoc(progAO, 'uUVMax'),
            (activeW - 0.5) / occTexW, (activeH - 0.5) / occTexH);
        ua('uScale', o.scale);
        ua('uPersp', isPersp() ? 1 : 0);
        ua('uFL', focalLength());
        // The 2D renderer's own numbers: cutoff 2.0 x the reference bond and an
        // offset 2.5 x it for the shadow, 0.5 x / 2.5 x for the tint.
        const refLen = 3.8;
        ua('uShadowCut', refLen * 2.0);
        ua('uShadowMax', refLen * 2.0 + refLen * 2.5);
        ua('uTintCut', refLen * 0.5);
        ua('uTintMax', refLen * 0.5 + refLen * 2.5);
        ua('uStrength', o.strength);
        ua('uIntensity', o.intensity);
        // The areal density the kernel is scaled by: a calibrated constant now
        // rather than a measurement - see buildTube for the six-structure sweep
        // that says the measurement was the thing making structures disagree -
        // with tubeAOGain as the knob on top of it.
        ua('uDensity', o.density);
        // A sample less than about a tube's radius nearer is the SAME tube's
        // own bulge, not something in front of it. Without this every capsule
        // shades its own rim and the flat segments come out looking moulded.
        ua('uSelfBias', o.selfBias);
        const tmA = tmStart('2-ao');
        gl.drawArrays(gl.TRIANGLES, 0, 3);
        tmEnd(tmA);

        // RESOLVE: the 4x4 box that matches the interleaved rotation.
        gl.bindFramebuffer(gl.FRAMEBUFFER, aoFbo2);
        setActiveViewport(0, 0, activeW, activeH);
        gl.useProgram(progBlur);
        gl.activeTexture(gl.TEXTURE5);
        gl.bindTexture(gl.TEXTURE_2D, aoTex);
        gl.uniform1i(uLoc(progBlur, 'uAOTex'), 5);
        gl.activeTexture(gl.TEXTURE4);
        gl.bindTexture(gl.TEXTURE_2D, zTex);
        gl.uniform1i(uLoc(progBlur, 'uZTex'), 4);
        gl.uniform2f(uLoc(progBlur, 'uTexel'), 1 / occTexW, 1 / occTexH);
        gl.uniform2f(uLoc(progBlur, 'uUVMax'),
            (activeW - 0.5) / occTexW, (activeH - 0.5) / occTexH);
        const tmB = tmStart('3-blur');
        gl.drawArrays(gl.TRIANGLES, 0, 3);
        tmEnd(tmB);
}

/**
 * THE STATION MESH, ON THE CARD.
 *
 * Two RGBA32F textures and one instance buffer. The buffer is topology and
 * colour - 18 floats a face against the 48 the other path uploads - and it does
 * not move when the structure does; the textures are the geometry, and they are
 * all a new frame has to write.
 *
 * 🔴 THE STATIC ROW IS LIFTED OUT OF THE FILL, DELIBERATELY. Those fifteen
 * floats - the colour, the three flag words - are computed by facesOf and are
 * the same numbers either way, so taking them from the row that already exists
 * makes this a change of ROUTE and not of content: if the picture then differs,
 * it is the geometry path and nothing else. Building them independently would
 * put two suspects in the frame for every pixel that moved.
 *
 * 🔴 AND THE TEXTURE IS WIDER THAN IT IS TALL, WITHIN THE DRIVER'S LIMIT. A
 * station is four texels and a piece two; laid out in one row they would exceed
 * MAX_TEXTURE_SIZE on anything but a small structure, and the failure is a
 * silent black draw rather than an error.
 */
/**
 * THE FIFTEEN STATIC FLOATS OF A STATION ROW, READ OFF THE FACE.
 *
 * makeResidentStations lifts them out of the 48-float instance row, and its
 * comment says why: "they are computed by facesOf and are the same numbers
 * either way, so taking them from the row that already exists makes this a
 * change of ROUTE and not of content". That was the right call while there was
 * nothing to check it against. This is the independent derivation, and
 * tests/station_rows.py is what turns the claim into a gate.
 *
 * It exists because the station path does not draw the 48-float rows at all -
 * they are built, uploaded and never issued for the ribbon - so every geometry
 * pass feeding them is work that only the outline still needs. Deriving the
 * fifteen floats here is the first step of not building them.
 *
 * @param {Array} faces the ribbon part's faces, in the order they were emitted
 * @param {number} rows how many the table covers
 * @returns {Float32Array|null} rows * STATION_ROW floats, the first three
 *   slots left for the caller's station indices
 */
function stationRowsFromFaces(faces, rows) {
    if (!faces || faces.length < rows) return null;
    const out = new Float32Array(rows * STATION_ROW);
    for (let f = 0; f < rows; f += 1) {
        const face = faces[f];
        if (!face) return null;
        const o = f * STATION_ROW;
        const c = face.c || { r: 0, g: 0, b: 0 };
        out[o + 3] = c.r; out[o + 4] = c.g; out[o + 5] = c.b;
        // flags0: k, top, iMul, stick
        out[o + 6] = face.kAvg || 0;
        out[o + 7] = face.top === undefined ? 1 : face.top;
        out[o + 8] = face.iMul === undefined ? 1 : face.iMul;
        out[o + 9] = face.stick ? 1 : 0;
        // flags1: side, cap, sheet, residue
        out[o + 10] = face.side ? 1 : 0;
        out[o + 11] = face.cap ? 1 : 0;
        out[o + 12] = face.sheetA ? 1 : 0;
        out[o + 13] = face.res || 0;
        // flags2: palette slot, colour mode, packed bits, sheet at the far end
        out[o + 14] = face.pal === undefined ? -1 : face.pal;
        out[o + 15] = face.colMode || 0;
        out[o + 16] = (face.two ? 1 : 0) + (face.unlit ? 2 : 0)
            + (face.plate ? 4 : 0) + (face.disc ? 8 : 0);
        out[o + 17] = face.sheetB ? 1 : 0;
    }
    return out;
}

// ONE WAY TO PUT A STATION TEXTURE ON THE CARD. A build allocates one from the
// capture and a restore allocates one from the cached copy, and two copies of
// the filter and wrap settings are two chances for a restored mesh to sample
// its table differently from the mesh it was built beside.
function stationTexture(padded, w, h) {
    const t = gl.createTexture();
    gl.bindTexture(gl.TEXTURE_2D, t);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA32F, w, h, 0, gl.RGBA, gl.FLOAT, padded);
    return t;
}

// ====================================================================
// A CACHED MESH HOLDS ITS STATION TABLE AS DATA, NEVER AS GL OBJECTS
//
// A station table is CPU arrays - the mapping, the static rows, the padded
// geometry - plus three GL handles: the row buffer and the station and piece
// textures. The card owns ONE live set of those, and clearResidentStations
// deletes it whenever a new table is installed.
//
// 🔴 captureMesh kept the table with `Object.assign({}, residentStations)`,
// which copied the HANDLES along with the arrays. The very next build deleted
// the objects they named, so every mesh in the cache was holding a table whose
// buffer and textures no longer existed - and a restore handed that table back.
// Every check on the fast path reads the arrays, which were intact, so all of
// them agreed: mapping equal, counts equal, `stale` false. updateStations wrote
// into a deleted texture, which WebGL no-ops without a word, and the draw bound
// objects that were gone. Measured on 1YNE, Hide / Plate / Hide and
// Hide / Show / Hide: the third press takes the station path with
// `live: false`, and the hairpin comes back as two translucent spheres and a
// handful of stray lines. The 2D painter drew every one of those states
// correctly, and a forced invalidate() - which throws both halves away - always
// fixed it, which is how it read as a cache fault for three rounds before the
// handles were checked.
//
// So the cache holds a SNAPSHOT: every field but the handles. A restore makes
// the live set from it, the same way activateMesh already re-uploads the fill
// and the edges from the CPU arrays a mesh keeps - so the card's objects always
// belong to exactly one table, the live one, and there is nothing in the cache
// for a delete to leave dangling. The cost is paid on a mesh EXCHANGE - one
// buffer and two texture uploads of data already in hand - and not on a frame
// step, which never exchanges a mesh.
function stationsSnapshot(t) {
    if (!t) return null;
    const snap = Object.assign({}, t);
    snap.buf = null; snap.stationTex = null; snap.pieceTex = null;
    return snap;
}

// ...and the live set made from one. The pads are COPIED: updateStations writes
// into the live table's pads in place, and the snapshot stays in the cache
// after a restore, so sharing them would let a later frame rewrite a cached
// mesh from under itself.
function activateStations(snap) {
    activeCacheEntry = null;
    clearResidentStations();
    if (!gl || !snap || !snap.rows || !snap.stationPad || !snap.piecePad
        || !(snap.stationW > 0) || !(snap.pieceW > 0)) return;
    const live = Object.assign({}, snap);
    live.stationPad = new Float32Array(snap.stationPad);
    live.piecePad = new Float32Array(snap.piecePad);
    live.buf = gl.createBuffer();
    gl.bindBuffer(gl.ARRAY_BUFFER, live.buf);
    gl.bufferData(gl.ARRAY_BUFFER, live.rows, gl.STATIC_DRAW);
    live.stationTex = stationTexture(live.stationPad, snap.stationW,
        live.stationPad.length / (snap.stationW * 4));
    live.pieceTex = stationTexture(live.piecePad, snap.pieceW,
        live.piecePad.length / (snap.pieceW * 4));
    residentStations = live;
}

function makeResidentStations(mesh, fill) {
    if (!gl || !mesh || !fill) return null;
    // 🔴 TWO SOURCES FOR FIFTEEN FLOATS, AND THE FILL IS THE OPTIONAL ONE NOW.
    // Where the ribbon's instance rows are not drawn they are not built either,
    // and the fill comes back empty; the same numbers are read off the face.
    // tests/station_rows.py holds the two derivations to zero differing floats
    // over 47,533 rows, which is what makes the choice a matter of route.
    const fromFill = fill.length > 0;
    const rows = fromFill
        ? Math.min(mesh.faceCount, Math.floor(fill.byteLength / FILL_BYTES))
        : mesh.faceCount;
    const data = fromFill ? new Float32Array(rows * STATION_ROW)
        : stationRowsFromFaces(stationFillFaces, rows);
    if (!data) return null;
    const fBuf = fromFill ? fill.buffer : null;
    const fOff = fromFill ? fill.byteOffset : 0;
    const fi16 = fromFill ? new Int16Array(fBuf, fOff, rows * FILL_I16S) : null;
    const fu8 = fromFill ? new Uint8Array(fBuf, fOff, rows * FILL_BYTES) : null;
    const ff32 = fromFill ? new Float32Array(fBuf, fOff, rows * FILL_WORDS) : null;
    for (let f = 0; f < rows; f++) {
        const o = f * STATION_ROW;
        data[o] = mesh.faceStation[f];
        data[o + 1] = mesh.faceSurf[f];
        data[o + 2] = mesh.facePiece[f];
        if (!fromFill) continue;
        const fw = f * FILL_WORDS, fh = f * FILL_I16S, fb = f * FILL_BYTES;
        data[o + 3] = fu8[fb + 80]; data[o + 4] = fu8[fb + 81]; data[o + 5] = fu8[fb + 82];
        data[o + 6] = fi16[fh + 39] / 32767;
        const fl = fu8[fb + 84];
        data[o + 7] = (fl & 1) ? 1 : 0;
        data[o + 8] = fu8[fb + 86] * 0.01;
        data[o + 9] = (fl & 2) ? 1 : 0;
        data[o + 10] = (fl & 4) ? 1 : 0;
        data[o + 11] = (fl & 8) ? 1 : 0;
        data[o + 12] = (fl & 16) ? 1 : 0;
        data[o + 13] = ff32[fw + 22];
        data[o + 14] = ff32[fw + 23];
        data[o + 15] = fu8[fb + 83];
        data[o + 16] = fu8[fb + 85];
        data[o + 17] = (fl & 32) ? 1 : 0;
    }
    // 🔴 THE SAME FIFTEEN FLOATS, DERIVED THE OTHER WAY, AND COMPARED. The row
    // above is lifted out of the instance row on the argument that facesOf
    // computed those numbers and they are the same either way. This is that
    // argument as a measurement: stationRowsFromFaces reads them off the face,
    // and every float has to agree. Off unless asked for - it builds a second
    // table - and tests/station_rows.py is what asks.
    if (typeof window !== 'undefined' && window.__stationRowCheck) {
        const alt = stationRowsFromFaces(stationFillFaces, rows);
        const d = { rows, faces: stationFillFaces ? stationFillFaces.length : -1,
            built: !!alt, diffs: 0, first: null };
        if (alt) {
            for (let f = 0; f < rows && d.diffs < 4096; f += 1) {
                for (let k = 3; k < STATION_ROW; k += 1) {
                    const i = f * STATION_ROW + k;
                    if (data[i] !== alt[i]) {
                        d.diffs += 1;
                        if (!d.first) {
                            d.first = `row ${f} column ${k}: ${data[i]} against ${alt[i]}`;
                        }
                    }
                }
            }
        }
        window.__stationRowDiff = d;
    }
    const buf = gl.createBuffer();
    gl.bindBuffer(gl.ARRAY_BUFFER, buf);
    gl.bufferData(gl.ARRAY_BUFFER, data, gl.STATIC_DRAW);

    const maxW = gl.getParameter(gl.MAX_TEXTURE_SIZE) || 2048;
    const mkTex = (floats, texels) => {
        const w = Math.min(maxW, Math.max(1, texels));
        const h = Math.ceil(texels / w);
        const padded = new Float32Array(w * h * 4);
        padded.set(floats.subarray(0, Math.min(floats.length, w * h * 4)));
        const t = stationTexture(padded, w, h);
        // ...and KEEP the padded copy. updateStations allocates exactly this
        // array on the first fast frame and holds it from then on, so nothing
        // is added at the peak - what changes is that the two paths leave the
        // same thing behind. Dropped here, `stationPad` was empty on any mesh
        // that had never taken the fast path, which is every mesh a probe
        // builds and reads in one step: tests/ss_axis.py read zero floats of
        // geometry across a letter change and could not tell that from a
        // change that did nothing.
        return { tex: t, w, h, pad: padded };
    };
    const st = mkTex(mesh.stations, mesh.stationCount * 4);
    const pc = mkTex(mesh.pieces, Math.max(1, mesh.pieceCount * 2));
    return {
        buf, count: rows,
        // 🔴 COPIES, NOT THE VIEWS HANDED IN. stationMeshOf writes into buffers
        // it reuses every frame, so keeping its subarrays here would mean the
        // "installed" mapping was overwritten by the next capture - and
        // updateStations would then compare the new mapping against itself and
        // agree with everything, which is the one thing it exists not to do.
        faceStation: new Float32Array(mesh.faceStation),
        facePiece: new Float32Array(mesh.facePiece),
        // ...and the SURFACE, which stationsMatch does not need - a face that
        // kept its station and its piece kept its surface too - but a splice
        // does: it is what says a face at the end of the new list is the same
        // face as the one at the end of the old, rather than a different
        // surface of the same station. See stationSplicePlan.
        faceSurf: new Float32Array(mesh.faceSurf),
        // ...and the static row itself, because the OUTWARD normal an edge
        // carries flips with the face's `top` flag and that flag lives here.
        rows: data,
        stations: new Float32Array(mesh.stations),
        stationTex: st.tex, stationW: st.w, stationPad: st.pad,
        pieceTex: pc.tex, pieceW: pc.w, piecePad: pc.pad,
        stationCount: mesh.stationCount, pieceCount: mesh.pieceCount,
        bytes: data.byteLength + mesh.stations.byteLength + mesh.pieces.byteLength,
    };
}

/**
 * THE STATION TABLE FOR THIS FRAME, captured the way the mesh is.
 *
 * 🔴 THE CAPTURE HAS TO BE captureFrom AND NOT A HAND-ROLLED ONE. It does more
 * than set the probes: it turns off view culling and the clip slab, and it
 * gives flat pieces a real thickness (cartoonGpuRibbonThick, and a richardson
 * helix its own floor) because a zero-thickness solid has no outward direction.
 * A table captured without those describes a slightly different ribbon, and
 * installing one convention while updating in the other drew 8.6% of the pixels
 * differently at worst 224 - a whole silhouette's width of outline, from two
 * captures that both looked correct on their own.
 *
 * So there is one way to build a station table, and this is it.
 */
function stationMeshNow(renderer, w, h, colors) {
    currentModelCenter = modelCenterOf(renderer);
    currentCapCentre = viewSpanOf(renderer).centre;
    // 🔴 THE ROTATED COORDINATES FIRST, AND THIS IS NOT OPTIONAL. The renderer
    // skips its rotation loop whenever it expects the GPU to take the frame, so
    // on a steady frame rotatedCoords belongs to whenever it was last needed -
    // and captureFrom runs the whole 2D renderer, which is built on it. The
    // rebuild path settles this debt before capturing and says so in a comment;
    // the fast path did not, and captured the PREVIOUS frame's geometry. It
    // drew a perfectly good ribbon one step behind: 8.6% of pixels, worst 224,
    // stable to four digits across runs because it was not noise at all.
    if (typeof renderer._ensureRotated === 'function') renderer._ensureRotated();
    // 🔴 THE MESH'S OWN COLOURS BY DEFAULT. captureFrom reads one per position
    // and dereferences it without asking, so a caller with nothing to say about
    // colour has to be given the array the resident mesh was built with rather
    // than null - which crashes inside drawRun, four frames from the call.
    const cap = captureFrom(renderer, w, h, colors || appColors);
    if (!cap || !cap.prims) {
        stationRefusal = 'the capture returned no prims';
        return null;
    }
    // ...kept for the rebuild that may follow this one. See heldCapture.
    // 🔴 AND A PROBE CAN DROP IT, so tests/capture_once.py can watch itself
    // fail: without the held capture the rebuild takes its own, which is the
    // second 2D pass that gate exists to forbid. Off in every build but the
    // probe's.
    heldCapture = window.__noHeldCapture ? null : cap;
    // ...and the centre line lands where every other consumer reads it, so the
    // selection halo follows this frame rather than the last one.
    if (typeof renderer._storeRibbonTrace === 'function') {
        renderer._storeRibbonTrace(cap.trace);
    }
    return stationMeshFrom(renderer, cap);
}

/**
 * THE STATION MESH FROM A CAPTURE SOMEONE ELSE ALREADY PAID FOR.
 *
 * Split out of stationMeshNow so the rebuild path can use it: on the frame that
 * INSTALLS the table there is no fast-path mesh to inherit, and capturing again
 * to build one is the third capture of the same frame. The rebuild has the
 * prims in its hand - this turns them into a table without touching the 2D pass.
 *
 * 🔴 IT DOES NOT STORE THE TRACE. Both callers do that themselves, and doing it
 * here as well would store it twice on the rebuild path.
 */
function stationMeshFrom(renderer, cap, optCentre) {
    const liveC = (typeof renderer._computeViewCentre === 'function'
        ? renderer._computeViewCentre(renderer.objectsData[renderer.currentObjectName])
        : null) || viewSpanOf(renderer).centre;
    const centre = optCentre || (resident && resident.capCentre) || modelCenterOf(renderer);
    const mesh = stationMeshOf(cap.prims, renderer._ribbonTrace || [],
        renderer.viewerState.rotation, centre,
        renderer.cartoonRichardson === true, liveC);
    // ...and THIS FRAME'S drawn positions travel with it. The capture already
    // produced them; without carrying them over, the overlay - halo, picking,
    // Orient - keeps projecting the frame the mesh was built at.
    if (mesh) mesh.pos = cap.pos;
    // ...and the prims themselves, for the parts the station table does NOT
    // describe. stationMeshOf only reads the rib ones and does not consume the
    // array, so the sticks are still in it and refreshSticksFrom rebuilds them
    // from here rather than running a second capture.
    if (mesh) mesh.prims = cap.prims;
    // ...and THE SCALE THEY WERE PROJECTED AT, which is this frame's and not
    // the mesh's. Everything refreshSticksFrom does with a scale is unproject
    // these prims back to model Angstrom, so it has to be the one the capture
    // used - see the call.
    if (mesh) mesh.capScale = cap.scale;
    // 🔴 WHY, WHEN IT IS NOTHING. Returning null and leaving the reason unset
    // meant a silent fall-back: the path simply never engaged and the only
    // symptom was that it was not faster. The three ways to get nothing are all
    // different problems.
    if (!mesh) {
        const ribs = cap.prims.filter((q) => q && q.kind === 'rib' && q.Lp).length;
        const trace = renderer._ribbonTrace;
        stationRefusal = `no station table: ${cap.prims.length} prims,`
            + ` ${ribs} of them ribbon, trace ${trace ? trace.length : 'absent'}`
            + ` (coords ${renderer.coords ? renderer.coords.length : 0};`
            + ' the trace is capped at 20000 by _wantRibbonTrace)';
    }
    return mesh;
}

/**
 * Build the station resources and hand them to the draw path.
 *
 * Separate from makeResidentStations so a caller can build a table without
 * installing it - which is what tests/station_corners.py does, and what any
 * comparison of the two paths needs.
 */
function installStations(mesh, fill) {
    clearResidentStations();
    stationRefusal = null;
    // 🔴 THE TABLE HAS TO COVER EVERY FACE THE MESH HOLDS, and on a nucleosome
    // it does not. stationMeshOf walks `rib` prims; base plates, ligands and
    // contacts are the OTHER group and arrive as faces with no station behind
    // them. Drawing 15,216 instances where the mesh holds 17,558 loses the
    // plates - measured on 1AOI as 14.5% of the frame inked against 13.6% - and
    // a path that quietly drops a whole class of geometry is worse than one
    // that declines.
    //
    // Declining is right for now and not forever: makeResident already keeps
    // the three groups apart, so the ribbon can be drawn from stations and the
    // rest from its rows in a second pass. Until that exists, this says no and
    // says why.
    // 🔴 THE TABLE COVERS A PREFIX, NOT NECESSARILY THE WHOLE MESH, and that is
    // the difference between working on real structures and not. stationMeshOf
    // walks `rib` prims; base plates, ligands, contacts and lone atoms are the
    // OTHER groups, and makeResident concatenates them AFTER the ribbon. So the
    // ribbon is instances [0, count) and the rest is [count, resident.count),
    // and drawResident issues one draw for each.
    //
    // Refusing on any mismatch was the first cut, and on a 10,000-residue chain
    // it cost the whole path for ONE face: 139,622 described against 139,623
    // held. A stray lone atom should not decide whether a trajectory animates.
    // ...counted from whichever source the rows will come from. An empty fill
    // means the ribbon's rows were never built (see makeResident), and the face
    // list is then what has to cover the table.
    const rows = (fill && fill.length) ? Math.floor(fill.length / FILL_STRIDE)
        : (stationFillFaces ? stationFillFaces.length : 0);
    if (!mesh || !mesh.faceCount || mesh.faceCount > rows) {
        stationRefusal = `the station table describes ${mesh ? mesh.faceCount : 0}`
            + ` faces and the mesh holds ${rows} - it cannot cover more than the`
            + ' mesh, so this is a table for a different structure';
        return false;
    }
    residentStations = makeResidentStations(mesh, fill);
    if (residentStations) residentStations.stale = false;
    // WHICH PRIMS THE TABLE COULD NOT DESCRIBE, kept for the same reason
    // stationDecline is: a prefix that stops short blocks the fast path for the
    // whole structure, and "9 rows in the tail" is not an answer until it says
    // which of the three ways a prim can fail to yield stations it was.
    lastMeshMissing = mesh.missingWhy
        ? Object.assign({ total: mesh.missing }, mesh.missingWhy) : null;
    return !!residentStations;
}

/**
 * THE OUTLINE, MOVED WITH THE STATIONS.
 *
 * The ink pass draws each edge as an instance carrying its two endpoints and
 * its two adjacent faces' normals, all in model space. Every one of those
 * twelve floats is geometry, so on a trajectory they belong to whatever frame
 * the mesh was built for - which is why the fast path used to decline whenever
 * outlines were on: the ribbon moved and its outline stayed, 5.4% of the pixels
 * at a worst channel of 224.
 *
 * The edge pass records where each row came from (see E_I): the two endpoint
 * corners as fi*12 + corner*3, and the two faces whose normals it holds. That
 * is enough to rewrite the twelve floats from a station table without running
 * the hash, the adjacency or the crease test again.
 *
 * 🔴 WHAT IS NOT REDONE IS THE CLASSIFICATION. Whether an edge is a boundary or
 * a crease was decided at build time from the angle between its two faces, and
 * that angle moves a little with the geometry. Recomputing it would let edges
 * appear and disappear between frames, which is a change of topology and
 * exactly what this path exists to avoid; keeping it is the same approximation
 * as keeping the piece cuts. It holds while the fold does - which is the
 * condition the whole path already asks for.
 *
 * 🔴 AND A CONTACT HAS NO SOURCE. Contacts ride through the same instance
 * buffer as annotations with their own endpoints and no face behind them; their
 * provenance is -1 and they are left exactly as they were.
 */
// IS THE PIECE THIS FACE BELONGS TO A RICHARDSON STRAND, THIS FRAME? The piece
// row's spare slot carries the letter-dependent flags, rewritten from the prims
// every frame: bit 1 the two-tone candidate, bit 2 the pale side, bit 4 exactly
// `rich && ss === 'E'`, which is what fullOutline asks.
function pieceIsStrand(mesh, face) {
    if (!mesh || !mesh.facePiece || !mesh.pieces) return false;
    if (!(face >= 0) || face >= mesh.facePiece.length) return false;
    const pid = mesh.facePiece[face];
    if (!(pid >= 0)) return false;
    const at = pid * 8 + 7;
    return at < mesh.pieces.length && (Math.round(mesh.pieces[at]) & 4) !== 0;
}

/**
 * ONE CORNER OF ONE FACE, FROM THIS FRAME'S STATIONS. The four corner curves,
 * as signs on the width and thickness axes, in the order facesOf pushes them:
 * q = [A[k], B[k], B[k+1], A[k+1]]. Shared by the edge refresh, which moves the
 * outline with the surfaces, and by stationsMatch, which asks whether a weld the
 * build made still holds - one rule, so the two cannot disagree about where a
 * corner is.
 */
function stationCornerInto(mesh, face, idx, out) {
    const st = mesh.stations;
    const surf = mesh.faceSurf[face];
    if (surf === 6) {
        const o = mesh.faceStation[face] * 16 + idx * 4;
        out[0] = st[o];
        out[1] = st[o + 1];
        out[2] = st[o + 2];
        return;
    }
    // ...the signs and which station, straight out of CORNER_SW/SG/DK
    const t = surf * 4 + idx;
    const sw = CORNER_SW[t]; const sg = CORNER_SG[t];
    const o = (mesh.faceStation[face] + CORNER_DK[t]) * 16;
    const hw = st[o + 3]; const ht = st[o + 7];
    out[0] = st[o] + st[o + 8] * hw * sw + st[o + 4] * ht * sg;
    out[1] = st[o + 1] + st[o + 9] * hw * sw + st[o + 5] * ht * sg;
    out[2] = st[o + 2] + st[o + 10] * hw * sw + st[o + 6] * ht * sg;
}

// WHICH FRAME VECTOR POINTS OUT OF EACH STICK SURFACE: the offset of the
// vector in the station's sixteen floats, and its sign. 4 and 5 are the two
// caps (-tv, +tv), 7..10 the four sides (+ub, -wa, -ub, +wa); every other
// surface is the ribbon's and reads -1, which is also the test for "is this a
// stick's". Typed, and indexed by surf, because the edge refresh walks every
// face of the mesh on every frame of a playback.
const STICK_AXIS_OFF = new Int8Array(CORNER_SURFS).fill(-1);
const STICK_AXIS_SGN = new Int8Array(CORNER_SURFS);
for (const [sf, off, sgn] of [[4, 12, -1], [5, 12, 1], [7, 4, 1],
    [8, 8, -1], [9, 4, -1], [10, 8, 1]]) {
    STICK_AXIS_OFF[sf] = off; STICK_AXIS_SGN[sf] = sgn;
}

/**
 * A STICK FACE'S OUTWARD NORMAL, FROM ITS OWN FOUR CORNERS.
 *
 * 🔴 AND NOT FROM THE SECTION'S AXIS, WHICH IS WHAT IT USED TO BE. A ribbon
 * section is perpendicular to the chain, so for surfaces 0..3 the frame vector
 * IS the face normal. A stick's is not: a mitred junction and the flush cut
 * where a side chain meets the backbone both slide the four corners along the
 * bond, which tilts `ub` and `wa` out of the faces they are meant to stand on
 * while the faces themselves stay where they are.
 *
 * buildMeshPart derives a stick face's normal from the Newell sum over its own
 * corners (`f.stick` takes the winding, oriented against the prim's own `nl`).
 * This is that sum over the corners the station rule reconstructs, so the two
 * derivations answer with one number - the remedy stationBoundsInto already
 * has, and the same class of fault the outline had before the station rule was
 * shared. The axis chooses only the SIGN, which is all it was ever right about.
 *
 * VS3D_STATIONS carries the GLSL twin of this (`stickFaceN`); the shader cannot
 * call a JS function, and that one duplication is the same one every line of
 * that shader already lives with.
 */
let _stationCornersScratch = new Float32Array(0);
let _stationCornersCount = 0;
let _stationCornersMesh = null;
let _edgeFaceStrandScratch = new Uint8Array(0);

function stickFaceNormalInto(mesh, face, surf, out) {
    const aoff = (surf >= 0 && surf < CORNER_SURFS) ? STICK_AXIS_OFF[surf] : -1;
    if (aoff < 0) return false;
    const sgn = STICK_AXIS_SGN[surf];
    const st = mesh.stations;
    const o = mesh.faceStation[face] * 16 + aoff;
    const axx = st[o] * sgn; const axy = st[o + 1] * sgn; const axz = st[o + 2] * sgn;
    let nx = 0; let ny = 0; let nz = 0;
    if (mesh === _stationCornersMesh && face >= 0 && face < _stationCornersCount) {
        const cb = face * 12;
        const c0x = _stationCornersScratch[cb];
        const c0y = _stationCornersScratch[cb + 1];
        const c0z = _stationCornersScratch[cb + 2];
        const c1x = _stationCornersScratch[cb + 3];
        const c1y = _stationCornersScratch[cb + 4];
        const c1z = _stationCornersScratch[cb + 5];
        const c2x = _stationCornersScratch[cb + 6];
        const c2y = _stationCornersScratch[cb + 7];
        const c2z = _stationCornersScratch[cb + 8];
        const c3x = _stationCornersScratch[cb + 9];
        const c3y = _stationCornersScratch[cb + 10];
        const c3z = _stationCornersScratch[cb + 11];
        nx = (c0y - c1y) * (c0z + c1z)
            + (c1y - c2y) * (c1z + c2z)
            + (c2y - c3y) * (c2z + c3z)
            + (c3y - c0y) * (c3z + c0z);
        ny = (c0z - c1z) * (c0x + c1x)
            + (c1z - c2z) * (c1x + c2x)
            + (c2z - c3z) * (c2x + c3x)
            + (c3z - c0z) * (c3x + c0x);
        nz = (c0x - c1x) * (c0y + c1y)
            + (c1x - c2x) * (c1y + c2y)
            + (c2x - c3x) * (c2y + c3y)
            + (c3x - c0x) * (c3y + c0y);
    } else {
        for (let i = 0; i < 4; i += 1) {
            stationCornerInto(mesh, face, i, i === 0 ? STK_A : STK_B);
            if (i === 0) { STK_C[0] = STK_A[0]; STK_C[1] = STK_A[1]; STK_C[2] = STK_A[2]; continue; }
            nx += (STK_A[1] - STK_B[1]) * (STK_A[2] + STK_B[2]);
            ny += (STK_A[2] - STK_B[2]) * (STK_A[0] + STK_B[0]);
            nz += (STK_A[0] - STK_B[0]) * (STK_A[1] + STK_B[1]);
            STK_A[0] = STK_B[0]; STK_A[1] = STK_B[1]; STK_A[2] = STK_B[2];
        }
        nx += (STK_A[1] - STK_C[1]) * (STK_A[2] + STK_C[2]);
        ny += (STK_A[2] - STK_C[2]) * (STK_A[0] + STK_C[0]);
        nz += (STK_A[0] - STK_C[0]) * (STK_A[1] + STK_C[1]);
    }
    let nl = Math.sqrt(nx * nx + ny * ny + nz * nz);
    // A DEGENERATE QUAD KEEPS THE AXIS, rather than normalising to NaN - which
    // would make the face's silhouette verdict meaningless at every angle
    // instead of at one.
    if (!(nl > 1e-10)) {
        const al = Math.sqrt(axx * axx + axy * axy + axz * axz) || 1;
        out[0] = axx / al; out[1] = axy / al; out[2] = axz / al;
        return true;
    }
    if (nx * axx + ny * axy + nz * axz < 0) nl = -nl;
    out[0] = nx / nl; out[1] = ny / nl; out[2] = nz / nl;
    return true;
}
const STK_A = [0, 0, 0]; const STK_B = [0, 0, 0]; const STK_C = [0, 0, 0];
const STK_OUT = [0, 0, 0];

/**
 * 🔴 A WELD BETWEEN OPPOSITE SIDES OF THE RIBBON IS ONLY A WELD WHILE THE RIBBON
 * IS COLLAPSED THERE. The edge table is keyed by corner POSITION, so where a
 * station has no thickness - a flat point, the first copy of a duplicated
 * station - the top face's corner and the bottom face's land on each other and
 * the build files them as ONE edge with two faces. The station path keeps the
 * edge table for good, so when a later frame gives that station its thickness
 * back the row still names both faces: its endpoints come from one of them,
 * its normals are roughly perpendicular, and the silhouette test draws it - a
 * stroke across the strand, at the place the sheet was broken when the mesh
 * was built. Reported as a line at the E|EE interface during an animation that
 * a rebuild, or a reloaded session, does not show.
 *
 * 🔴 SO THE ROW IS SWITCHED OFF FOR THE FRAME, NOT THE MESH REBUILT. Two faces
 * that no longer meet have no edge between them, and a row that draws nothing
 * is what the fresh build of this frame has there. Declining the step was
 * written first and measured (3 rebuilds over 24 steps of the fold that
 * showed it); the fast path exists so that a letter moving costs no build,
 * and this one would have. The row is asked again every frame - the refresh
 * rewrites every two-face row's verdict first - so it comes back by itself
 * the frame the station collapses again.
 *
 * Only the rows that weld OPPOSITE surfaces are asked (top/bottom, the two
 * sides, and the stick equivalents), collected once per edge table: a handful
 * of rows where there are thousands.
 */
let oppWeldFor = null;
let oppWeldRows = null;
const _weldA = [0, 0, 0];
const _weldB = [0, 0, 0];
const _weldC = [0, 0, 0];
const OPPOSITE_SURF = (a, b) => (a === 0 && b === 1) || (a === 1 && b === 0)
    || (a === 2 && b === 3) || (a === 3 && b === 2)
    || (a === 7 && b === 9) || (a === 9 && b === 7)
    || (a === 8 && b === 10) || (a === 10 && b === 8);
/** Clip every opposite-surface row whose weld this frame opens; how many. */
function clipOpenWelds(mesh, ed) {
    if (!residentEdges || !residentEdges.edSrc) return 0;
    const { edSrc } = residentEdges;
    const faceCount = Math.min(mesh.faceSurf.length, mesh.faceStation.length);
    if (oppWeldFor !== residentEdges) {
        const rows = [];
        const n = (edSrc.length / ED_SRC) | 0;
        for (let r = 0; r < n; r += 1) {
            const oa = edSrc[r * ED_SRC];
            if (oa < 0) continue;
            const fa = edSrc[r * ED_SRC + 2];
            const fb = edSrc[r * ED_SRC + 3];
            if (edSrc[r * ED_SRC + 4] < 2 || fa < 0 || fb < 0) continue;
            if (fa >= faceCount || fb >= faceCount) continue;
            if (OPPOSITE_SURF(mesh.faceSurf[fa], mesh.faceSurf[fb])) rows.push(r);
        }
        oppWeldRows = Int32Array.from(rows);
        oppWeldFor = residentEdges;
    }
    const TOL = 0.02;
    const near = (p, face) => {
        for (let k = 0; k < 4; k += 1) {
            stationCornerInto(mesh, face, k, _weldC);
            if (Math.abs(_weldC[0] - p[0]) < TOL && Math.abs(_weldC[1] - p[1]) < TOL
                && Math.abs(_weldC[2] - p[2]) < TOL) return true;
        }
        return false;
    };
    const eu8 = new Uint8Array(ed.buffer, ed.byteOffset, ed.byteLength);
    let clipped = 0;
    for (let x = 0; x < oppWeldRows.length; x += 1) {
        const r = oppWeldRows[x];
        const oa = edSrc[r * ED_SRC];
        const ob = edSrc[r * ED_SRC + 1];
        const faceA = (oa / 12) | 0;
        const faceB = (ob / 12) | 0;
        const fb = edSrc[r * ED_SRC + 3];
        const other = fb === faceA ? edSrc[r * ED_SRC + 2] : fb;
        if (faceA >= faceCount || faceB >= faceCount || other >= faceCount) continue;
        stationCornerInto(mesh, faceA, ((oa % 12) / 3) | 0, _weldA);
        stationCornerInto(mesh, faceB, ((ob % 12) / 3) | 0, _weldB);
        if (!near(_weldA, other) || !near(_weldB, other)) {
            eu8[r * EDGE_BYTES + 51] &= ~7;
            clipped += 1;
        }
    }
    return clipped;
}

function refreshEdgesFromStations(mesh) {
    // ...and what it cost, because this pass is a per-frame walk of every edge
    // row and a profile of a step puts a fifth of itself in here. Two clock
    // reads a frame; `lastEdgeRefresh.ms` is where a probe finds it.
    const __t0 = (typeof performance !== 'undefined') ? performance.now() : 0;
    lastEdgeRefresh = {why: null, rows: 0, touched: 0, ms: 0};
    if (!gl || !residentEdges || !residentStations || !mesh) {
        lastEdgeRefresh.why = !residentEdges ? 'no residentEdges'
            : !residentStations ? 'no residentStations' : 'no gl or mesh';
        return false;
    }
    const { ed, edSrc } = residentEdges;
    if (!ed || !edSrc) { lastEdgeRefresh.why = 'no ed or edSrc'; return false; }
    const st = mesh.stations;
    const rows = ed.length / ED_FLOATS;
    const edBuf = ed.buffer, edOff = ed.byteOffset;
    const ef32 = new Float32Array(edBuf, edOff, rows * EDGE_WORDS);
    const ei16 = new Int16Array(edBuf, edOff, rows * EDGE_I16S);
    const eu8 = new Uint8Array(edBuf, edOff, rows * EDGE_BYTES);
    const inv15 = 1 / 32767;
    lastEdgeRefresh.rows = rows;
    if (edSrc.length < rows * ED_SRC) {
        lastEdgeRefresh.why = `edSrc holds ${edSrc.length} for ${rows} rows`;
        return false;
    }
    // The four corner curves, as signs on the width and thickness axes, in the
    // order facesOf pushes them: q = [A[k], B[k], B[k+1], A[k+1]].
    const faceCount = Math.min(residentStations.count,
        mesh.faceSurf.length, mesh.faceStation.length);
    const stationN = residentStations.stationCount || 0;
    const haveCachedCorners = mesh === _stationCornersMesh && _stationCornersCount >= faceCount;
    const cornerOf = haveCachedCorners
        ? (face, idx, out) => {
            const cb = face * 12 + idx * 3;
            out[0] = _stationCornersScratch[cb];
            out[1] = _stationCornersScratch[cb + 1];
            out[2] = _stationCornersScratch[cb + 2];
        }
        : (face, idx, out) => stationCornerInto(mesh, face, idx, out);
    if (!edgeNormals || edgeNormalOk.length < faceCount) {
        edgeNormals = new Float32Array(faceCount * 3);
        edgeNormalOk = new Uint8Array(faceCount);
    }
    const hasPieces = !!(mesh && mesh.facePiece && mesh.pieces);
    const facePieceArr = hasPieces ? mesh.facePiece : null;
    const piecesArr = hasPieces ? mesh.pieces : null;
    const piecesLen = piecesArr ? piecesArr.length : 0;
    const facePieceLen = facePieceArr ? facePieceArr.length : 0;
    let edgeFaceStrand = _edgeFaceStrandScratch;
    if (edgeFaceStrand.length < faceCount) {
        edgeFaceStrand = new Uint8Array(faceCount);
        _edgeFaceStrandScratch = edgeFaceStrand;
    }
    {
        const srows = residentStations.rows;
        for (let f = 0; f < faceCount; f += 1) {
            if (f < facePieceLen) {
                const pid = facePieceArr[f];
                const at = pid * 8 + 7;
                edgeFaceStrand[f] = (pid >= 0 && at < piecesLen && (Math.round(piecesArr[at]) & 4) !== 0) ? 1 : 0;
            } else {
                edgeFaceStrand[f] = 0;
            }
            const surf = mesh.faceSurf[f];
            const o = mesh.faceStation[f] * 16;
            const b = f * 3;
            // The two caps and the four sides are a stick's, and a stick's
            // normal is its own quad's - see stickFaceNormalInto.
            if (surf === 4 || surf === 5) {
                stickFaceNormalInto(mesh, f, surf, STK_OUT);
                edgeNormals[b] = STK_OUT[0];
                edgeNormals[b + 1] = STK_OUT[1];
                edgeNormals[b + 2] = STK_OUT[2];
                edgeNormalOk[f] = 1;
                continue;
            }
            if (surf === 6) {
                const v1x = st[o + 4] - st[o];
                const v1y = st[o + 5] - st[o + 1];
                const v1z = st[o + 6] - st[o + 2];
                const v2x = st[o + 8] - st[o];
                const v2y = st[o + 9] - st[o + 1];
                const v2z = st[o + 10] - st[o + 2];
                const nx = v1y * v2z - v1z * v2y;
                const ny = v1z * v2x - v1x * v2z;
                const nz = v1x * v2y - v1y * v2x;
                const nl = len3(nx, ny, nz) || 1;
                edgeNormals[b] = nx / nl;
                edgeNormals[b + 1] = ny / nl;
                edgeNormals[b + 2] = nz / nl;
                edgeNormalOk[f] = 1;
                continue;
            }
            if (surf >= 7 && surf <= 10) {
                stickFaceNormalInto(mesh, f, surf, STK_OUT);
                edgeNormals[b] = STK_OUT[0];
                edgeNormals[b + 1] = STK_OUT[1];
                edgeNormals[b + 2] = STK_OUT[2];
                edgeNormalOk[f] = 1;
                continue;
            }
            if (surf > 10) { edgeNormalOk[f] = 0; continue; }
            const broad = surf < 2;
            const sideSign = (surf === 2) ? -1 : 1;
            const top = srows ? srows[f * STATION_ROW + 7] : 1;
            const flip = (broad && top < 0.5) ? -1 : 1;
            for (let a = 0; a < 3; a += 1) {
                edgeNormals[b + a] = (broad ? st[o + 4 + a] : -st[o + 8 + a] * sideSign) * flip;
            }
            edgeNormalOk[f] = 1;
        }
    }
    const pa = [0, 0, 0]; const pb = [0, 0, 0];
    // WHICH ROWS ARE A STRIP'S CROSS EDGE WITH ONLY ONE FACE BEHIND THEM.
    // Collected here and settled in a second pass, because the question they
    // ask is about the OTHER rows and those are not all written yet.
    if (!oneSided || oneSided.length < rows) {
        oneSided = new Int32Array(rows);
        oneSidedAt = new Int32Array(rows);
        allRowNext = new Int32Array(rows);
    }
    if (!allRowHead || allRowHead.length < stationN + 2) {
        allRowHead = new Int32Array(stationN + 2);
    }
    allRowHead.fill(-1, 0, stationN + 2);
    let oneSidedN = 0;
    let touched = 0;
    let worstMoved = 0;
    let alwaysMoved = 0;
    const selfCheck = (typeof window !== 'undefined') && !!window.__edgeSelfCheck;
    for (let r = 0; r < rows; r += 1) {
        const srcBase = r * ED_SRC;
        const oa = edSrc[srcBase];
        if (oa < 0) continue;                       // a contact, not a surface edge
        const ob = edSrc[srcBase + 1];
        const fa = edSrc[srcBase + 2];
        const fb = edSrc[srcBase + 3];
        const nCount = edSrc[srcBase + 4];
        const cCosM = edSrc[srcBase + 5];
        const byLetter = edSrc[srcBase + 6] > 0;
        const faceA = (oa / 12) | 0;
        const faceB = (ob / 12) | 0;
        if (faceA >= faceCount || faceB >= faceCount) continue;
        let pax, pay, paz, pbx, pby, pbz;
        if (haveCachedCorners) {
            pax = _stationCornersScratch[oa];
            pay = _stationCornersScratch[oa + 1];
            paz = _stationCornersScratch[oa + 2];
            pbx = _stationCornersScratch[ob];
            pby = _stationCornersScratch[ob + 1];
            pbz = _stationCornersScratch[ob + 2];
        } else {
            cornerOf(faceA, ((oa % 12) / 3) | 0, pa);
            cornerOf(faceB, ((ob % 12) / 3) | 0, pb);
            pax = pa[0]; pay = pa[1]; paz = pa[2];
            pbx = pb[0]; pby = pb[1]; pbz = pb[2];
        }
        const ew = r * EDGE_WORDS, eh = r * EDGE_I16S, ebu = r * EDGE_BYTES;
        if (selfCheck) {
            pa[0] = pax; pa[1] = pay; pa[2] = paz;
            pb[0] = pbx; pb[1] = pby; pb[2] = pbz;
            for (let a = 0; a < 3; a += 1) {
                const d0 = Math.abs(ef32[ew + a] - pa[a]);
                const d1 = Math.abs(ef32[ew + 3 + a] - pb[a]);
                if (d0 > worstMoved) worstMoved = d0;
                if (d1 > worstMoved) worstMoved = d1;
            }
        }
        ef32[ew] = pax; ef32[ew + 1] = pay; ef32[ew + 2] = paz;
        ef32[ew + 3] = pbx; ef32[ew + 4] = pby; ef32[ew + 5] = pbz;
        if (fa >= 0 && fa < faceCount && edgeNormalOk[fa]) {
            const b = fa * 3;
            if (selfCheck) {
                for (let a = 0; a < 3; a += 1) {
                    const d = Math.abs(ei16[eh + 12 + a] * inv15 - edgeNormals[b + a]);
                    if (d > worstMoved) worstMoved = d;
                }
            }
            ei16[eh + 12] = _q15(edgeNormals[b]);
            ei16[eh + 13] = _q15(edgeNormals[b + 1]);
            ei16[eh + 14] = _q15(edgeNormals[b + 2]);
        }
        if (fb >= 0 && fb < faceCount && edgeNormalOk[fb]) {
            const b = fb * 3;
            if (selfCheck) {
                for (let a = 0; a < 3; a += 1) {
                    const d = Math.abs(ei16[eh + 16 + a] * inv15 - edgeNormals[b + a]);
                    if (d > worstMoved) worstMoved = d;
                }
            }
            ei16[eh + 16] = _q15(edgeNormals[b]);
            ei16[eh + 17] = _q15(edgeNormals[b + 1]);
            ei16[eh + 18] = _q15(edgeNormals[b + 2]);
        }
        const isStrandEdge = (fa >= 0 && fa < faceCount && edgeFaceStrand[fa] !== 0)
            || (fb >= 0 && fb < faceCount && edgeFaceStrand[fb] !== 0);
        const richNow = edgeRichPreset && isStrandEdge;
        const cM = richNow ? RICH_CREASE_M : cCosM;
        if (nCount >= 2) {
            const was = (eu8[ebu + 51] & 7) - 1;
            let now = 0;
            if (cM >= 0) {
                const d2 = Math.abs(
                    (ei16[eh + 12] * ei16[eh + 16]
                        + ei16[eh + 13] * ei16[eh + 17]
                        + ei16[eh + 14] * ei16[eh + 18]) * (inv15 * inv15));
                now = (d2 < cM / 1e6) ? 2 : 0;
            }
            if (was !== now) alwaysMoved += 1;
            eu8[ebu + 51] = (eu8[ebu + 51] & ~7) | ((now + 1) & 7);
        }
        if (byLetter) {
            const was2 = (eu8[ebu + 51] & 7) - 1;
            const now2 = isStrandEdge ? (was2 < 0 ? 2 : was2) : -1;
            if (was2 !== now2) alwaysMoved += 1;
            eu8[ebu + 51] = (eu8[ebu + 51] & ~7) | ((now2 + 1) & 7);
            if (nCount < 2) {
                const ia = ((oa % 12) / 3) | 0;
                oneSidedAt[oneSidedN] = mesh.faceStation[faceA]
                    + CORNER_DK[mesh.faceSurf[faceA] * 4 + ia];
                oneSided[oneSidedN++] = r;
            }
        }
        {
            const st0 = mesh.faceStation[faceA];
            if (st0 >= 0 && st0 < stationN) {
                allRowNext[r] = allRowHead[st0]; allRowHead[st0] = r;
            } else { allRowNext[r] = -1; }
        }
        touched += 1;
    }
    if (oneSidedN > 0) {
        const TOL = 0.02;
        for (let x = 0; x < oneSidedN; x += 1) {
            const rx = oneSided[x]; const bx = rx * EDGE_WORDS;
            if ((eu8[rx * EDGE_BYTES + 51] & 7) === 0) continue;
            const at = oneSidedAt[x];
            let found = false;
            for (let dz = -2; dz <= 2 && !found; dz += 1) {
                const cell = at + dz;
                if (cell < 0 || cell >= stationN) continue;
                for (let ry = allRowHead[cell]; ry >= 0; ry = allRowNext[ry]) {
                if (ry === rx) continue;
                const by = ry * EDGE_WORDS;
                const s0 = Math.max(
                    Math.abs(ef32[bx] - ef32[by]), Math.abs(ef32[bx + 1] - ef32[by + 1]),
                    Math.abs(ef32[bx + 2] - ef32[by + 2]), Math.abs(ef32[bx + 3] - ef32[by + 3]),
                    Math.abs(ef32[bx + 4] - ef32[by + 4]), Math.abs(ef32[bx + 5] - ef32[by + 5]));
                const s1 = Math.max(
                    Math.abs(ef32[bx] - ef32[by + 3]), Math.abs(ef32[bx + 1] - ef32[by + 4]),
                    Math.abs(ef32[bx + 2] - ef32[by + 5]), Math.abs(ef32[bx + 3] - ef32[by]),
                    Math.abs(ef32[bx + 4] - ef32[by + 1]), Math.abs(ef32[bx + 5] - ef32[by + 2]));
                if (s0 < TOL || s1 < TOL) {
                    eu8[rx * EDGE_BYTES + 51] &= ~7; alwaysMoved += 1;
                    found = true; break;
                }
                }
            }
        }
    }
    // ...and a weld the build made across a collapsed station, which this
    // frame may have opened. See clipOpenWelds.
    lastEdgeRefresh.openWelds = clipOpenWelds(mesh, ed);
    lastEdgeRefresh.oneSided = oneSidedN;
    lastEdgeRefresh.touched = touched;
    // 🔴 AND HOW FAR IT MOVED WHAT WAS THERE. Refreshed against the very mesh
    // it was built from, this must be zero: the rule reproduces the numbers the
    // edge pass wrote, or it is not the same rule. Any other frame it is
    // whatever the geometry moved, so the check is only meaningful at install -
    // which is exactly where a probe can make it.
    lastEdgeRefresh.worst = worstMoved;
    lastEdgeRefresh.ms = (typeof performance !== 'undefined')
        ? performance.now() - __t0 : 0;
    // ...and how many edges changed class, which at install must be none.
    lastEdgeRefresh.reclassified = alwaysMoved;
    if (!touched) { lastEdgeRefresh.why = 'no row named a source'; return false; }
    gl.bindBuffer(gl.ARRAY_BUFFER, bufInk);
    gl.bufferData(gl.ARRAY_BUFFER, ed, gl.STATIC_DRAW);
    return true;
}

/**
 * NEW GEOMETRY INTO THE SAME TEXTURES, which is the whole point of the exercise.
 *
 * A trajectory step changes where the atoms are and nothing else: the face
 * list, the flags, the colours and the palette are the same, so the instance
 * buffer is untouched and only the two geometry textures are written. That is
 * 35 KB against a 191 KB rebuild on 1UBQ, and no facesOf, no buildMeshPart and
 * no edge table.
 *
 * 🔴 THE SHAPE HAS TO MATCH OR IT IS A DIFFERENT MESH. Same station count, same
 * piece count, same face count - anything else means the topology moved, which
 * is exactly the case a folding trajectory presents, and the
 * caller has to rebuild instead. texSubImage2D into a texture sized for a
 * different structure would draw whatever was left of the old one.
 */
/**
 * DOES THE TABLE STILL DESCRIBE THIS MESH? The comparison half of
 * updateStations, split out because it is PURE and the update is not.
 *
 * 🔴 THE ORDER MATTERS AND IT IS NOT OBVIOUS. refreshSticksFrom runs facesOf
 * and buildMeshPart over every stick in the structure - real work, thousands of
 * rows - and updateStations can refuse afterwards, in which case that work is
 * thrown away and the frame rebuilds anyway. Asking the cheap question first
 * means a structure whose mapping does not hold pays nothing for a path it was
 * never going to take.
 */
/**
 * CAN THIS FRAME'S TABLE BE SPLICED INTO THE LAST ONE'S, AS ONE WINDOW?
 *
 * 🔴 MEASURED, AND THE ANSWER IS USUALLY NO - WHICH IS WHY THIS IS STILL A
 * DIAGNOSTIC AND NOT A PATH. See tests/splice_window.py for the numbers. A
 * step changes several SS runs at once, scattered along the chain, so the
 * first and last changed face are far apart and everything between them falls
 * into one window: on _traj_9fog.pdb the windows are 74-96% of the face list,
 * and on _traj_1tim.pdb they range from 0 faces to 82%. A partial rebuild
 * needs a PIECEWISE decomposition - one window per changed run - which is a
 * different and larger thing, and this is what says so with a number.
 *
 * When the secondary-structure assignment moves a few runs, almost every face
 * keeps its station and its piece and only the ones in those runs change - so
 * the new face list is the old one with a WINDOW replaced and every index after
 * it shifted by a constant. Measured on _traj_9fog.pdb, a step changes a median
 * 22 of 3,348 letters and touches 16 of ~579 runs; on _traj_1tim.pdb a spliced
 * frame was head 6686, window 9, tail 249 of 6944 rows.
 *
 * This decides whether that decomposition exists, and answers null the moment
 * it does not. It compares nothing but the MAPPING - station, surface and piece
 * per face - because that is exactly what stationsMatch refuses on and exactly
 * what the instance buffer holds.
 *
 * @returns {{head:number, prevTo:number, nextTo:number, dStation:number,
 *            dPiece:number}|null} the head is the first face that differs,
 *   prevTo/nextTo the first face of the unchanged tail in each list, and the
 *   two deltas what every tail index shifts by.
 */
let lastSplicePlan = null;

function stationSplicePlan(mesh) {
    if (!residentStations || !mesh) return null;
    const pS = residentStations.faceStation; const nS = mesh.faceStation;
    const pF = residentStations.faceSurf; const nF = mesh.faceSurf;
    const pP = residentStations.facePiece; const nP = mesh.facePiece;
    if (!pS || !nS || !pF || !nF || !pP || !nP) return null;
    const pN = residentStations.count;
    const nN = mesh.faceCount;
    if (!(pN > 0) || !(nN > 0)) return null;

    let head = 0;
    const lim = Math.min(pN, nN);
    while (head < lim && pS[head] === nS[head] && pF[head] === nF[head]
        && pP[head] === nP[head]) head += 1;
    if (head === lim && pN === nN) return null;   // identical: stationsMatch's job

    // 🔴 THE TAIL IS A CONSTANT SHIFT OR IT IS NOT A TAIL. A face after the
    // window keeps its geometry and its surface; what moves is WHICH station
    // and WHICH piece it points at, and that moves by however many stations and
    // pieces the window gained or lost. A tail whose faces shift by different
    // amounts is not a window at all - it is a reordering, and there is nothing
    // to splice.
    let dStation = 0; let dPiece = 0; let tail = 0;
    const room = lim - head;
    while (tail < room) {
        const a = pN - 1 - tail; const b = nN - 1 - tail;
        if (pF[a] !== nF[b]) break;
        const ds = nS[b] - pS[a]; const dp = nP[b] - pP[a];
        if (tail === 0) { dStation = ds; dPiece = dp; }
        else if (ds !== dStation || dp !== dPiece) break;
        tail += 1;
    }
    const plan = { head, prevTo: pN - tail, nextTo: nN - tail, dStation, dPiece,
        prevCount: pN, nextCount: nN };

    // 🔴 THE DECOMPOSITION IS CHECKED, NOT ASSERTED. A plan is only worth
    // anything if replaying it over the OLD mapping reproduces the NEW one
    // exactly - head verbatim, window from the new list, tail shifted by the
    // two deltas - and that is three lines to verify against the arrays both
    // already in hand. A wrong plan is a ribbon made of the wrong slices, which
    // is the fault stationsMatch exists to catch, so it is not left to an
    // argument about how the diff was computed.
    for (let i = 0; i < head; i += 1) {
        if (pS[i] !== nS[i] || pF[i] !== nF[i] || pP[i] !== nP[i]) return null;
    }
    for (let j = 0; j < pN - plan.prevTo; j += 1) {
        const a = pN - 1 - j; const b = nN - 1 - j;
        if (pF[a] !== nF[b] || nS[b] - pS[a] !== dStation
            || nP[b] - pP[a] !== dPiece) return null;
    }
    return plan;
}

function stationsMatch(mesh) {
    lastStationUpdate = null;
    if (!gl || !residentStations || !mesh) { lastStationUpdate = 'no table'; return false; }
    if (mesh.stationCount !== residentStations.stationCount
        || mesh.pieceCount !== residentStations.pieceCount) {
        lastStationUpdate = `${mesh.stationCount}/${mesh.pieceCount} stations and`
            + ` pieces against ${residentStations.stationCount}/`
            + `${residentStations.pieceCount}`;
        return false;
    }
    // 🔴 THE COUNTS AGREEING IS NOT THE MAPPING AGREEING, and that distinction
    // cost two rounds of a probe reporting a fast frame with the wrong picture.
    // geom.js cuts a piece at every ORIENTATION FOLD - where the face or width
    // normal crosses zero - and those follow the geometry, so a cut can MOVE
    // from one station to another while the number of pieces and stations stays
    // exactly the same. The instance buffer still says face f reads station k;
    // it now reads the wrong one, and the frame draws a plausible ribbon made
    // of the wrong slices.
    //
    // Measured on a 30-frame trajectory of 1TIM: frames 4 and 5 matched on
    // every count and drew 7.5% of the pixels differently.
    const a = residentStations.faceStation;
    const b = mesh.faceStation;
    if (!a || !b || a.length !== b.length) {
        lastStationUpdate = `faceStation ${a ? a.length : 'null'} against`
            + ` ${b ? b.length : 'null'}`;
        return false;
    }
    for (let i = 0; i < a.length; i += 1) {
        if (a[i] !== b[i]) {
            lastStationUpdate = `face ${i} of ${a.length} moved from station`
                + ` ${a[i]} to ${b[i]}`;
            return false;
        }
    }
    const pa = residentStations.facePiece;
    const pb = mesh.facePiece;
    for (let i = 0; i < pa.length; i += 1) {
        if (pa[i] !== pb[i]) {
            lastStationUpdate = `face ${i} of ${pa.length} moved from piece`
                + ` ${pa[i]} to ${pb[i]}`;
            return false;
        }
    }
    return true;
}

function updateStations(mesh) {
    if (!stationsMatch(mesh)) return false;
    // 🔴 THE PADDING BUFFER IS KEPT, NOT MADE. A texture row has to be whole, so
    // the data is copied into a w*h*4 array before upload - and allocating that
    // every frame put 8.7% of a step in this one function, plus its share of the
    // collector. It is the same size every frame while the topology holds.
    const put = (tex, w, floats, texels, slot) => {
        const h = Math.ceil(texels / w);
        const need = w * h * 4;
        let padded = residentStations[slot];
        if (!padded || padded.length !== need) {
            padded = new Float32Array(need);
            residentStations[slot] = padded;
        }
        padded.set(floats.subarray(0, Math.min(floats.length, need)));
        gl.bindTexture(gl.TEXTURE_2D, tex);
        gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, 0, w, h, gl.RGBA, gl.FLOAT, padded);
    };
    put(residentStations.stationTex, residentStations.stationW,
        mesh.stations, mesh.stationCount * 4, 'stationPad');
    put(residentStations.pieceTex, residentStations.pieceW,
        mesh.pieces, Math.max(1, mesh.pieceCount * 2), 'piecePad');
    // ...and, for a probe only, a COPY of what went up. The arrays are
    // subarrays of a scratch buffer that the next capture overwrites, so a
    // reference kept here would compare the next frame with itself - which is
    // the trap residentStations' own comment describes about faceStation.
    if (window.__stationFloatProbe) {
        window.__lastStations = Float32Array.from(mesh.stations);
        window.__lastPieces = Float32Array.from(mesh.pieces);
    }
    // 🔴 A PROBE'S LEVER, AND THE ANSWER IT GAVE. Lane 6 of a station row is
    // `kAvg`, the one float in the row that is geometry rather than topology,
    // and it is written once per BUILD. The station vertex shader is supposed
    // to ignore it - `aK` is substituted for `aKFresh`, read from the piece
    // texture, which IS rewritten every frame. Refreshing lane 6 as well
    // changes nothing, which is what says the substitution reaches every face
    // that reads it; tests/outline_sync.py sets the flag and compares. Kept
    // because the question comes back whenever a lane moves between the row and
    // the piece texture, and it costs one property read a frame while off.
    if (window.__freshKAvg && residentStations.rows && mesh.pieces) {
        const rw = residentStations.rows;
        const pcs = mesh.pieces;
        let moved = 0;
        for (let f = 0; f < residentStations.count; f += 1) {
            const pid = residentStations.facePiece[f];
            const k = pcs[pid * 8 + 3];
            const at = f * STATION_ROW + 6;
            if (rw[at] !== k) { rw[at] = k; moved += 1; }
        }
        if (moved) {
            gl.bindBuffer(gl.ARRAY_BUFFER, residentStations.buf);
            gl.bufferData(gl.ARRAY_BUFFER, rw, gl.DYNAMIC_DRAW);
        }
        window.__freshKAvgMoved = (window.__freshKAvgMoved || 0) + moved;
    }
    // 🔴 AND THE MESH'S BOUNDS MOVE WITH IT. `resident` still holds frame 0's
    // centroids and depth range, and both are read every draw: shadeRange maps
    // depth to shading from the centroids, uZRange from zMin/zMax. Left behind,
    // the whole structure shades as though it were still where it started -
    // 5.4% of the pixels, at a worst channel of 224, from geometry that is
    // otherwise exactly right.
    //
    // The centroids are the four corners averaged, which is the same arithmetic
    // the shader does, on the CPU once a face. srKey is cleared because
    // shadeRange caches on the rotation and the face count, neither of which
    // changes when a trajectory steps.
    // 🔴 >=, NOT ===. This was an equality, so the whole centroid and radius
    // pass was skipped the moment the mesh held anything the table does not
    // describe - which is every structure with a side chain or a ligand
    // showing. The shade range and the depth range then stayed at the build
    // frame, which is the 5.4%-of-pixels fault this comment warns about,
    // reintroduced by the guard meant to protect it. Only the first
    // residentStations.count entries are written here; refreshSticksFrom fills
    // its own spans and reports its own radius, and the two are combined below.
    if (resident && resident.centroids
        && resident.centroids.length >= residentStations.count * 3) {
        // ...and the sticks' own radius, which is computed over geometry this
        // loop never sees. Taking only the ribbon's would shrink the depth
        // range whenever a side chain reaches further out than the backbone.
        const stickRad = (lastStickRefresh && lastStickRefresh.rad) || 0;
        const radius = Math.max(
            stationBoundsInto(mesh, resident.centroids, residentStations.count),
            stickRad);
        resident.zMin = -radius;
        resident.zMax = radius;
        resident.rad = radius;
        invalidateShadeRange(true);
    }
    // ...and the outline moves with the surfaces, or the ribbon steps out of
    // its own edges. See refreshEdgesFromStations for what it can and cannot
    // redo.
    refreshEdgesFromStations(mesh);
    _stationCornersCount = 0;
    _stationCornersMesh = null;
    if (residentStations.stations && residentStations.stations.length === mesh.stations.length) {
        residentStations.stations.set(mesh.stations);
    } else {
        residentStations.stations = new Float32Array(mesh.stations);
    }
    if (window.__edgeTopology) window.__edgeTopologyResult = edgeTopology(mesh);
    residentStations.stale = false;
    return true;
}

/**
 * THE RIBBON'S CENTROIDS AND RADIUS, FROM THE STATION TABLE.
 *
 * 🔴 AND IT IS SHARED WITH THE BUILD FOR A REASON THAT COST AN INVESTIGATION.
 * A build took this from the faces' own corners and a station update took it
 * from the table, and the two agree to about 2.5e-7 - the same 3.7e-06 A the
 * station rule reproduces a corner to. That difference is invisible until you
 * remember what it feeds: uZRange, which maps EVERY vertex's depth. Where two
 * surfaces are coincident - and the two sides of a zero-thickness Richardson
 * helix are exactly that - the depth test picks a different winner, and the
 * reader sees the other side of the slab: the same hue at a different
 * lightness, on a handful of antialiased pixels, on the frames that did not
 * rebuild. tests/outline_sync.py found 8 frames in 20 that way, with every
 * other byte on the card identical.
 *
 * So both paths ask this function, and the answer is the same number.
 */
function stationBoundsInto(mesh, cen, count) {
    {
        const st = mesh.stations;
        let rad = 0;
        const needCorners = count * 12;
        if (_stationCornersScratch.length < needCorners) {
            _stationCornersScratch = new Float32Array(Math.max(needCorners, _stationCornersScratch.length * 2));
        }
        const sc = _stationCornersScratch;
        _stationCornersCount = count;
        _stationCornersMesh = mesh;
        for (let f = 0; f < count; f += 1) {
            const k = mesh.faceStation[f];
            const surf = mesh.faceSurf[f];
            const o0 = k * 16;
            const cb = f * 12;
            const ci = f * 3;
            if (surf === 6) {
                const c0x = st[o0]; const c0y = st[o0 + 1]; const c0z = st[o0 + 2];
                const c1x = st[o0 + 4]; const c1y = st[o0 + 5]; const c1z = st[o0 + 6];
                const c2x = st[o0 + 8]; const c2y = st[o0 + 9]; const c2z = st[o0 + 10];
                const c3x = st[o0 + 12]; const c3y = st[o0 + 13]; const c3z = st[o0 + 14];
                sc[cb] = c0x; sc[cb + 1] = c0y; sc[cb + 2] = c0z;
                sc[cb + 3] = c1x; sc[cb + 4] = c1y; sc[cb + 5] = c1z;
                sc[cb + 6] = c2x; sc[cb + 7] = c2y; sc[cb + 8] = c2z;
                sc[cb + 9] = c3x; sc[cb + 10] = c3y; sc[cb + 11] = c3z;
                cen[ci] = (c0x + c1x + c2x + c3x) * 0.25;
                cen[ci + 1] = (c0y + c1y + c2y + c3y) * 0.25;
                cen[ci + 2] = (c0z + c1z + c2z + c3z) * 0.25;
                const d0 = c0x * c0x + c0y * c0y + c0z * c0z;
                const d1 = c1x * c1x + c1y * c1y + c1z * c1z;
                const d2 = c2x * c2x + c2y * c2y + c2z * c2z;
                const d3 = c3x * c3x + c3y * c3y + c3z * c3z;
                if (d0 > rad) rad = d0;
                if (d1 > rad) rad = d1;
                if (d2 > rad) rad = d2;
                if (d3 > rad) rad = d3;
                continue;
            }
            const cap = surf === 4 || surf === 5;
            const o1 = cap ? o0 : (k + 1) * 16;
            let sA0; let sA1; let sB0; let sB1;
            if (cap)              { sA0 = 1; sA1 = 1; sB0 = -1; sB1 = -1; }
            else if (surf === 0)  { sA0 = 1; sA1 = 1; sB0 = -1; sB1 = 1; }
            else if (surf === 1)  { sA0 = 1; sA1 = -1; sB0 = -1; sB1 = -1; }
            else if (surf === 2)  { sA0 = 1; sA1 = 1; sB0 = 1; sB1 = -1; }
            else if (surf === 3)  { sA0 = -1; sA1 = 1; sB0 = -1; sB1 = -1; }
            else if (surf === 7)  { sA0 = 1; sA1 = 1; sB0 = -1; sB1 = 1; }
            else if (surf === 8)  { sA0 = -1; sA1 = 1; sB0 = -1; sB1 = -1; }
            else if (surf === 9)  { sA0 = -1; sA1 = -1; sB0 = 1; sB1 = -1; }
            else if (surf === 10) { sA0 = 1; sA1 = -1; sB0 = 1; sB1 = 1; }
            else                  { sA0 = 0; sA1 = 0; sB0 = 0; sB1 = 0; }
            // 🔴 THE RADIUS IS THE FARTHEST CORNER, NOT THE FARTHEST CENTROID
            // COMPONENT. buildMeshPart takes max sqrt(x^2+y^2+z^2) over the
            // corners; a max of |component| over the centroids is a different
            // and smaller number, and it feeds the focal length and the depth
            // range, so the whole frame shades and outlines to a slightly wrong
            // scale. Worth 0.06% of the pixels with outlines on.
            const hwA = st[o0 + 3]; const htA = st[o0 + 7];
            const hwB = st[o1 + 3]; const htB = st[o1 + 7];
            const hwAsA0 = hwA * sA0; const htAsA1 = htA * sA1;
            const hwAsB0 = hwA * sB0; const htAsB1 = htA * sB1;
            const hwBsB0 = hwB * sB0; const htBsB1 = htB * sB1;
            const hwBsA0 = hwB * sA0; const htBsA1 = htB * sA1;

            const mAx = st[o0]; const uAx = st[o0 + 4]; const wAx = st[o0 + 8];
            const mBx = st[o1]; const uBx = st[o1 + 4]; const wBx = st[o1 + 8];
            const c0x = mAx + wAx * hwAsA0 + uAx * htAsA1;
            const c1x = mAx + wAx * hwAsB0 + uAx * htAsB1;
            const c2x = mBx + wBx * hwBsB0 + uBx * htBsB1;
            const c3x = mBx + wBx * hwBsA0 + uBx * htBsA1;

            const mAy = st[o0 + 1]; const uAy = st[o0 + 5]; const wAy = st[o0 + 9];
            const mBy = st[o1 + 1]; const uBy = st[o1 + 5]; const wBy = st[o1 + 9];
            const c0y = mAy + wAy * hwAsA0 + uAy * htAsA1;
            const c1y = mAy + wAy * hwAsB0 + uAy * htAsB1;
            const c2y = mBy + wBy * hwBsB0 + uBy * htBsB1;
            const c3y = mBy + wBy * hwBsA0 + uBy * htBsA1;

            const mAz = st[o0 + 2]; const uAz = st[o0 + 6]; const wAz = st[o0 + 10];
            const mBz = st[o1 + 2]; const uBz = st[o1 + 6]; const wBz = st[o1 + 10];
            const c0z = mAz + wAz * hwAsA0 + uAz * htAsA1;
            const c1z = mAz + wAz * hwAsB0 + uAz * htAsB1;
            const c2z = mBz + wBz * hwBsB0 + uBz * htBsB1;
            const c3z = mBz + wBz * hwBsA0 + uBz * htBsA1;

            sc[cb] = c0x; sc[cb + 1] = c0y; sc[cb + 2] = c0z;
            if (cap) {
                const pmx = mAx + wAx * hwA - uAx * htA;
                const pmy = mAy + wAy * hwA - uAy * htA;
                const pmz = mAz + wAz * hwA - uAz * htA;
                const mpx = mAx - wAx * hwA + uAx * htA;
                const mpy = mAy - wAy * hwA + uAy * htA;
                const mpz = mAz - wAz * hwA + uAz * htA;
                if (surf === 4) {
                    sc[cb + 3] = pmx; sc[cb + 4] = pmy; sc[cb + 5] = pmz;
                    sc[cb + 9] = mpx; sc[cb + 10] = mpy; sc[cb + 11] = mpz;
                } else {
                    sc[cb + 3] = mpx; sc[cb + 4] = mpy; sc[cb + 5] = mpz;
                    sc[cb + 9] = pmx; sc[cb + 10] = pmy; sc[cb + 11] = pmz;
                }
                sc[cb + 6] = c1x; sc[cb + 7] = c1y; sc[cb + 8] = c1z;
            } else {
                sc[cb + 3] = c1x; sc[cb + 4] = c1y; sc[cb + 5] = c1z;
                sc[cb + 6] = c2x; sc[cb + 7] = c2y; sc[cb + 8] = c2z;
                sc[cb + 9] = c3x; sc[cb + 10] = c3y; sc[cb + 11] = c3z;
            }

            cen[ci] = (c0x + c1x + c2x + c3x) * 0.25;
            cen[ci + 1] = (c0y + c1y + c2y + c3y) * 0.25;
            cen[ci + 2] = (c0z + c1z + c2z + c3z) * 0.25;

            const d0 = c0x * c0x + c0y * c0y + c0z * c0z;
            const d1 = c1x * c1x + c1y * c1y + c1z * c1z;
            const d2 = c2x * c2x + c2y * c2y + c2z * c2z;
            const d3 = c3x * c3x + c3y * c3y + c3z * c3z;
            if (d0 > rad) rad = d0;
            if (d1 > rad) rad = d1;
            if (d2 > rad) rad = d2;
            if (d3 > rad) rad = d3;
        }
        return Math.sqrt(rad);
    }
}

/**
 * THE TWO MEASUREMENTS STAGE 2 OF THE EDGE PLAN RESTS ON.
 *
 * The plan replaces the edge table's key - a hash of a corner POSITION - with
 * `station * 4 + variant`, the corner's identity in the station table. Two
 * things have to be true for that to be the same key:
 *
 *   1. NO TWO DISTINCT CORNER IDENTITIES MAY SHARE A POSITION. Where they do,
 *      the position hash welds two faces the integer key would leave apart -
 *      so the integer key would need canonicalising, and that is machinery
 *      worth pricing before it is written. Piece boundaries are the suspect:
 *      a fold cut splits one run into two pieces whose facing stations sit at
 *      the same place.
 *   2. HOW MUCH OF THE ADJACENCY IS STRIP-INTERNAL - an edge shared by two
 *      faces of one piece a station apart, which the topology gives directly -
 *      against found by coincidence. That is what says whether stage 4 can
 *      drop the table or only shrink it.
 *
 * Both are read off the SHIPPED arrays: the station table for the corners, and
 * `edSrc` for the edges, which is the provenance the refresh already draws
 * from. Nothing here is a second implementation of anything - the corner rule
 * is `cornerOf`'s, copied deliberately so that a divergence between them shows
 * up as a coincidence count rather than hiding.
 */
function edgeTopology(mesh) {
    if (!mesh || !residentEdges || !residentStations) return null;
    const st = mesh.stations;
    const FS = mesh.faceStation; const FU = mesh.faceSurf;
    const FP = mesh.facePiece;
    const nF = mesh.faceCount;
    // the corner rule, station and variant - cornerOf's, with the position
    const cornerAt = (face, idx, out) => {
        const k = FS[face]; const surf = FU[face];
        if (surf === 6) {
            const o = k * 16 + idx * 4;
            out[0] = st[o]; out[1] = st[o + 1]; out[2] = st[o + 2];
            return k * 4 + idx;
        }
        const t = surf * 4 + idx;
        const sw = CORNER_SW[t]; const sg = CORNER_SG[t];
        const at = k + CORNER_DK[t];
        const o = at * 16;
        const hw = st[o + 3]; const ht = st[o + 7];
        out[0] = st[o] + st[o + 8] * hw * sw + st[o + 4] * ht * sg;
        out[1] = st[o + 1] + st[o + 9] * hw * sw + st[o + 5] * ht * sg;
        out[2] = st[o + 2] + st[o + 10] * hw * sw + st[o + 6] * ht * sg;
        // the identity: four variants a station, the two signs
        return at * 4 + (sw > 0 ? 0 : 2) + (sg > 0 ? 0 : 1);
    };
    // ...hashed exactly as hashAt does, so this asks the question the edge
    // table actually asks and not a tidier one.
    const p = [0, 0, 0];
    const classes = new Map();       // position hash -> first corner key seen
    const multi = new Map();         // ...and the classes that hold more
    let corners = 0;
    for (let f = 0; f < nF; f += 1) {
        for (let idx = 0; idx < 4; idx += 1) {
            const key = cornerAt(f, idx, p);
            const h = (Math.round(p[0] * 1000) * 73856093
                ^ Math.round(p[1] * 1000) * 19349663
                ^ Math.round(p[2] * 1000) * 83492791) >>> 0;
            corners += 1;
            const had = classes.get(h);
            if (had === undefined) { classes.set(h, key); continue; }
            if (had === key) continue;
            let sset = multi.get(h);
            if (!sset) { sset = new Set([had]); multi.set(h, sset); }
            sset.add(key);
        }
    }
    // ...and WHICH piece each station belongs to, so a coincidence can be told
    // apart from a fold-back inside one piece. A rib face at station k spans k
    // and k+1 and names its own piece, so the faces are the mapping.
    const stationPiece = new Map();
    for (let f = 0; f < nF; f += 1) {
        stationPiece.set(FS[f], FP[f]);
        if (FU[f] < 4) stationPiece.set(FS[f] + 1, FP[f]);
    }
    let crossStation = 0; let crossVariant = 0;
    let crossPiece = 0; let withinPiece = 0;
    for (const sset of multi.values()) {
        const stations = new Set();
        const pieces = new Set();
        for (const key of sset) {
            const k = (key / 4) | 0;
            stations.add(k); pieces.add(stationPiece.get(k));
        }
        if (stations.size > 1) {
            crossStation += 1;
            if (pieces.size > 1) crossPiece += 1; else withinPiece += 1;
        } else crossVariant += 1;
    }

    // ---- and what the edges are made of -------------------------------
    const { edSrc } = residentEdges;
    const rows = residentEdges.ed.length / ED_FLOATS;
    let internal = 0; let boundaryEdge = 0; let other = 0; let contacts = 0;
    for (let r = 0; r < rows; r += 1) {
        const oa = edSrc[r * 6];
        if (oa < 0) { contacts += 1; continue; }
        const fa = edSrc[r * 6 + 2];
        const fb = edSrc[r * 6 + 3];
        if (fa < 0 || fb < 0) { boundaryEdge += 1; continue; }
        // ...and an edge whose faces are past the table is a TAIL edge - a
        // side chain, a ligand, a lone atom. The table covers the ribbon part
        // only, and those faces have no station at all, so they are neither
        // internal nor a failure of the topology.
        if (fa >= nF || fb >= nF) { other += 1; continue; }
        const sameP = FP[fa] === FP[fb];
        const dk = Math.abs(FS[fa] - FS[fb]);
        const rib = FU[fa] < 4 && FU[fb] < 4;
        if (sameP && rib && dk <= 1) internal += 1; else other += 1;
    }
    return {
        faces: nF, corners, classes: classes.size,
        coincident: multi.size, crossStation, crossVariant,
        crossPiece, withinPiece, pieces: mesh.pieceCount,
        stations: mesh.stationCount,
        rows, internal, boundaryEdge, other, contacts,
    };
}

/**
 * THE STICKS, REBUILT AND WRITTEN BACK OVER THEIR OWN SPANS.
 *
 * A station table describes rib prims. Everything else is a stick - side
 * chains, ligands, contacts, lone atoms - and a stick has no station: it is two
 * endpoints and a radius, not a swept slab, so there is nothing for the station
 * shader to interpolate. Those rows used to be issued from the buffer exactly
 * as they were built, which drew them at the frame the mesh was built for:
 * 1.53% of the frame on 1TIM with 74 side chains showing, standing still while
 * the backbone moved.
 *
 * So they are rebuilt, and only they. makeResident keeps three parts - ribbon,
 * other sticks, side chains - and installParts now records where each landed.
 * This runs facesOf and buildMeshPart over the NON-RIB prims alone and writes
 * the two stick parts back over their spans, skipping everything a rebuild
 * would also redo: the ribbon's faces and mesh, the ribbon hash, the edge
 * adjacency and crease pass, and the reallocation of every buffer.
 *
 * 🔴 IT IS ALL-OR-NOTHING, AND IT VALIDATES BEFORE IT WRITES. A span is only
 * usable while the part's size is unchanged; a side chain appearing would move
 * every offset after it. Both parts are built and checked before either is
 * uploaded, so a refusal leaves the buffers exactly as they were and the caller
 * can fall back to a full rebuild with nothing half-written.
 *
 * 🔴 AND THE TABLE MUST COVER EXACTLY THE FIRST PART. The tail is assumed to be
 * the two stick parts and nothing else; if the station table covers fewer faces
 * than part 0 holds - a piece that yielded nothing, a prim with no frame - then
 * leftover ribbon faces are in the tail too, the spans no longer describe what
 * is there, and this declines rather than writing over the wrong rows.
 */
function refreshSticksFrom(prims, scale, prm) {
    lastStickRefresh = { why: null, rows: 0, edges: 0 };
    if (!gl || !resident || !residentPartSpans || residentPartSpans.length < 3) {
        lastStickRefresh.why = 'no part spans';
        return false;
    }
    // 🔴 THE TABLE COVERS THE RIBBON, AND THE SIDE CHAINS WITH IT WHENEVER
    // THEY ARE STATIONED - so what it must equal is the whole station-covered
    // PREFIX, which is one part or two depending on the layout above. Written
    // as part 0 alone, a structure showing side chains AND carrying a ligand
    // refused here on every frame: measured on an AlphaFold 3 fold, the table
    // covering 2,702 faces against a 930-face ribbon, 25 of 25 steps rebuilt -
    // and after twelve of them `stationTries` gave the object up altogether,
    // so the path switched itself off and the whole trajectory ran on rebuilds.
    const covered = residentStationedSide
        ? residentPartSpans[0].count + residentPartSpans[1].count
        : residentPartSpans[0].count;
    if (!residentStations || residentStations.count !== covered) {
        lastStickRefresh.why = `stations cover ${residentStations
            ? residentStations.count : 0} faces and the stationed parts hold`
            + ` ${covered} - the tail is not just sticks`;
        return false;
    }
    const P0 = prm || defaultParams();
    const rest = [];
    for (const q of prims) {
        if (q && !(q.kind === 'rib' && q.Lp) && !(q.kind === 'stickFace' && q.stA) && !(q.kind === 'joint' && q.pts)) rest.push(q);
    }
    // consume:false - the caller's prim list is still the station table's
    const built = facesOf(rest, P0, false);
    const groups = [[], [], []];
    for (const f of built.faces) groups[faceGroup(f)].push(f);
    // A face from a non-rib prim that still claims part 0 would belong to the
    // one part this cannot rewrite. faceGroup sends a lone atom's disc to part
    // 1, which is what used to land here, so this is now a guard against a new
    // prim kind rather than an expected outcome - and it still declines rather
    // than writing over the wrong rows.
    if (groups[0].length) {
        lastStickRefresh.why = `${groups[0].length} non-stick faces came from`
            + ' prims the station table does not cover';
        return false;
    }
    // ...and the side chains are the station table's when they are stationed:
    // their prims carry stations, so the filter above already dropped them and
    // `groups[2]` is empty. Rebuilding that part would write zero rows over a
    // span that holds none and refuse on the length. What is left to rebuild
    // is the `other` group, and the span it landed in is the LAST one in that
    // layout rather than the middle one.
    if (residentStationedSide && groups[2].length) {
        lastStickRefresh.why = `${groups[2].length} side-chain faces came from`
            + ' prims the station table was supposed to cover';
        return false;
    }
    const made = [];
    const rebuild = residentStationedSide ? [[1, 2]] : [[1, 1], [2, 2]];
    for (const [g, si] of rebuild) {
        const span = residentPartSpans[si];
        const part = buildMeshPart(groups[g], scale, P0, g === 1 ? built.lines : null);
        const eLen = part.edges ? part.edges.length : 0;
        if (part.fill.length !== span.fillLen || eLen !== span.edgeLen
            || part.centroids.length !== span.cenLen) {
            lastStickRefresh.why = `part ${si} rebuilt to ${part.fill.length / FILL_STRIDE}`
                + ` rows and ${eLen / ED_FLOATS} edges, against`
                + ` ${span.fillLen / FILL_STRIDE} and ${span.edgeLen / ED_FLOATS}`;
            return false;
        }
        made.push({ span, part });
    }
    // ...nothing above has written anything. From here it all lands.
    let rad = 0;
    gl.bindBuffer(gl.ARRAY_BUFFER, buf3);
    for (const { span, part } of made) {
        gl.bufferSubData(gl.ARRAY_BUFFER, span.fillAt * 4, part.fill);
        // the shade range is measured off these, so they move with the geometry
        if (resident.centroids && resident.centroids.length >= span.cenAt + span.cenLen) {
            resident.centroids.set(part.centroids, span.cenAt);
            invalidateShadeRange(false);
        }
        if (part.rad > rad) rad = part.rad;
        lastStickRefresh.rows += part.fill.length / FILL_STRIDE;
        // 🔴 THE OUTLINE GOES INTO THE KEPT ARRAY AS WELL AS THE BUFFER.
        // refreshEdgesFromStations rewrites the ribbon's edges in residentEdges.ed
        // and then uploads the WHOLE array - so a stick edge written only to the
        // card is overwritten by the stale copy a moment later, and the side
        // chains keep their old outline while their fills move.
        if (part.edges && part.edges.length) {
            if (residentEdges && residentEdges.ed
                && residentEdges.ed.length >= span.edgeAt + span.edgeLen) {
                residentEdges.ed.set(part.edges, span.edgeAt);
            }
            if (bufInk) {
                gl.bindBuffer(gl.ARRAY_BUFFER, bufInk);
                gl.bufferSubData(gl.ARRAY_BUFFER, span.edgeAt * 4, part.edges);
                gl.bindBuffer(gl.ARRAY_BUFFER, buf3);
            }
            lastStickRefresh.edges += part.edges.length / ED_FLOATS;
        }
    }
    residentHasContacts = made.some(({ part }) => part.hasContacts);
    lastStickRefresh.rad = rad;
    return true;
}

/** Drop what the card holds for the station path. */
function clearResidentStations() {
    if (!gl || !residentStations) { residentStations = null; return; }
    if (residentStations.buf) dropGLBuf(residentStations.buf);
    if (residentStations.stationTex) dropGLTex(residentStations.stationTex);
    if (residentStations.pieceTex) dropGLTex(residentStations.pieceTex);
    residentStations = null;
}

/**
 * Turn the station path on or off for the next draw.
 *
 * 🔴 IT IS NOT A PICTURE SETTING AND MUST NOT BECOME ONE. Two paths drawing the
 * same frame is a state for developing and measuring in, not for shipping: the
 * moment a reader can reach it, "which one drew this" becomes a question every
 * bug report has to answer first.
 */
function setStationDraw(on) {
    stationDraw = !!on;
    if (stationDraw && gl) {
        shadowUniforms(gl);
        ensureStationProg();
    }
}

// WHAT EACH PROGRAM'S UNIFORMS WERE LAST SET TO, kept on this side of the
// context: program -> Map(name -> [setter, args]). Filled by the wrappers
// shadowUniforms installs, read by mirrorUniforms.
//
// 🔴 gl.getUniform IS A ROUND TRIP TO THE GPU PROCESS IN CHROME, NOT A CHEAP
// QUERY. mirrorUniforms read forty uniforms back that way on EVERY frame of a
// trajectory whose mesh has anything beside the ribbon - a ligand, RNA base
// plates, a plugin's ball - and the repaint went from 0.06 ms to 2.1 ms, 76%
// of it in getUniform (_traj_3ptb, _traj_1ehz; a protein-only trajectory never
// took the path). Every value it read was one this file had just written, so
// the writes are recorded instead. getActiveUniform and getUniformLocation are
// answered from Chrome's client-side copy of the program and cost nothing.
const uniformShadow = new WeakMap();
const UNIFORM_SETTERS = ['uniform1f', 'uniform2f', 'uniform3f', 'uniform4f',
    'uniform1i', 'uniform2i', 'uniform3i', 'uniform4i',
    'uniform1ui', 'uniform2ui', 'uniform3ui', 'uniform4ui',
    'uniform1fv', 'uniform2fv', 'uniform3fv', 'uniform4fv',
    'uniform1iv', 'uniform2iv', 'uniform3iv', 'uniform4iv',
    'uniform1uiv', 'uniform2uiv', 'uniform3uiv', 'uniform4uiv',
    'uniformMatrix2fv', 'uniformMatrix3fv', 'uniformMatrix4fv',
    'uniformMatrix2x3fv', 'uniformMatrix2x4fv', 'uniformMatrix3x2fv',
    'uniformMatrix3x4fv', 'uniformMatrix4x2fv', 'uniformMatrix4x3fv'];
function shadowUniforms(g) {
    if (g.__py2dmolShadow) return;
    g.__py2dmolShadow = true;
    const owner = new WeakMap();
    const getLoc = g.getUniformLocation.bind(g);
    g.getUniformLocation = (p, name) => {
        const loc = getLoc(p, name);
        if (loc) owner.set(loc, [p, String(name).replace(/\[0\]$/, '')]);
        return loc;
    };
    for (const k of UNIFORM_SETTERS) {
        const f = g[k];
        if (typeof f !== 'function') continue;
        g[k] = function (loc) {
            f.apply(g, arguments);
            if (!stationDraw || !progStations) return;
            const o = loc && owner.get(loc);
            if (!o || o[0] !== progStations) return;
            let m = uniformShadow.get(o[0]);
            if (!m) uniformShadow.set(o[0], m = new Map());
            const args = Array.prototype.slice.call(arguments, 1);
            if (args.length >= 2 && args[1] && typeof args[1].slice === 'function' && ArrayBuffer.isView(args[1])) {
                args[1] = args[1].slice();
            }
            m.set(o[1], [f, args]);
        };
    }
}

/**
 * EVERY UNIFORM OF ONE PROGRAM ONTO ANOTHER, BY ENUMERATION.
 *
 * The station path draws the ribbon and the ordinary path draws whatever the
 * station table does not cover - base plates, ligands, contacts, a lone atom -
 * and both need the same forty-odd uniforms: the rotation, the depth range, the
 * shade range, the palette and visibility samplers, the paper, the clip slab.
 *
 * 🔴 A HAND-WRITTEN LIST IS A LIST THAT DRIFTS. Two of them already did, in this
 * file: uploadClip and bindPaper kept naming prog3 after drawResident was
 * parameterised on its program, and the frame came out with correct geometry
 * and default clip and paper - 7% of pixels moved by 8-32 levels, spread over
 * every face. Asking the program what uniforms it has cannot miss one.
 *
 * The VALUES come from uniformShadow, never from gl.getUniform (see there). A
 * uniform this file never wrote on `src` - the AO trio while occlusion is off -
 * still holds what linking gave it, which is zero, so zero is what is copied.
 * window.__mirrorReadback = true puts the readback back, for comparing the two
 * within one page load.
 */
const UNIFORM_ZERO = {
    0x1406: 0, 0x8B50: new Float32Array(2), 0x8B51: new Float32Array(3),   // FLOAT, VEC2, VEC3
    0x8B52: new Float32Array(4), 0x8B5B: new Float32Array(9),                // VEC4, MAT3
    0x8B5C: new Float32Array(16), 0x1404: 0, 0x8B56: 0, 0x8B5E: 0, 0x8B60: 0, // MAT4, INT, BOOL, SAMPLER_2D/CUBE
};
function mirrorUniforms(src, dst) {
    if (dst && dst._uc) dst._uc.fill(NaN);
    const n = gl.getProgramParameter(src, gl.ACTIVE_UNIFORMS);
    const shadow = (typeof window !== 'undefined' && window.__mirrorReadback)
        ? null : uniformShadow.get(src);
    gl.useProgram(dst);
    for (let i = 0; i < n; i += 1) {
        const info = gl.getActiveUniform(src, i);
        if (!info) continue;
        const name = info.name.replace(/\[0\]$/, '');
        const to = uLoc(dst, name);
        if (!to) continue;                   // dst may not use it; that is fine
        let v;
        if (shadow) {
            const rec = shadow.get(name);
            if (rec) { rec[0].call(gl, to, ...rec[1]); continue; }
            v = UNIFORM_ZERO[info.type];
            if (v === undefined) continue;
        } else {
            const from = uLoc(src, name);
            if (!from) continue;
            v = gl.getUniform(src, from);
        }
        switch (info.type) {
        case gl.FLOAT: gl.uniform1f(to, v); break;
        case gl.FLOAT_VEC2: gl.uniform2fv(to, v); break;
        case gl.FLOAT_VEC3: gl.uniform3fv(to, v); break;
        case gl.FLOAT_VEC4: gl.uniform4fv(to, v); break;
        case gl.FLOAT_MAT3: gl.uniformMatrix3fv(to, false, v); break;
        case gl.FLOAT_MAT4: gl.uniformMatrix4fv(to, false, v); break;
        case gl.INT:
        case gl.BOOL:
        case gl.SAMPLER_2D:
        case gl.SAMPLER_CUBE: gl.uniform1i(to, v); break;
        default: break;
        }
    }
}

const capInstances = (n) => (instanceLimit >= 0 ? Math.min(n, instanceLimit) : n);

function drawResident(cv, prm, prmAO) {
    const P0 = prm || defaultParams();
    if (P0.ortho !== undefined) setOrtho(P0.ortho);
    if (!resident) return;              // nothing built yet; the caller builds
    if (stationDraw) ensureStationProg();
    ensureCartoonProgs(!!(P0.ink || residentHasContacts));
    // 🔴 ONE DRAW PATH, TWO WAYS OF FEEDING IT. The station program is the same
    // shader reading its geometry from a texture instead of from the instance
    // row (see VS3D_STATIONS), so everything below - the AO prepass, the ink,
    // the forty-odd uniforms - is identical and must not be forked. Only the
    // program handle and the attribute binding differ.
    // 🔴 AND ONLY WHILE THE TABLE IS CURRENT. A rebuild replaces the mesh and
    // leaves the stations describing the frame before it; drawing from them
    // then puts a correct picture's flags and colours on the previous frame's
    // geometry. Measured at 18.8% of pixels the first time a rebuild followed a
    // decline. The rebuild marks them stale and the draw falls back until a
    // caller installs again.
    const useStations = !!(stationDraw && progStations && residentStations
        && !residentStations.stale);
    const P = useStations ? progStations : prog3;
    // WHICH OF THE TWO PROGRAMS DREW, for a probe. They are different shaders
    // over different buffers, and a frame that falls back to the fill program
    // draws the ribbon from rows the station path does not build.
    if (typeof window !== 'undefined') {
        window.__drawProgram = useStations ? 'stations' : 'fill';
        window.__drawStale = residentStations ? !!residentStations.stale : null;
    }
    gl.useProgram(P);
    const dstFbo = layerTargetFbo || null;
    const dstVX = dstFbo ? 0 : activeVX;
    const dstVY = dstFbo ? 0 : activeVY;
    const dstToScreen = !dstFbo;
    if (dstFbo) gl.bindFramebuffer(gl.FRAMEBUFFER, dstFbo);
    setActiveViewport(dstVX, dstVY, activeW, activeH, dstToScreen);
    gl.enable(gl.DEPTH_TEST);
    gl.depthFunc(gl.LESS);
    if (!composeKeepFrame) {
        clearToPaper();
        gl.clearDepth(1.0);
        gl.clear(gl.COLOR_BUFFER_BIT | gl.DEPTH_BUFFER_BIT);
    }
    const stride = (useStations ? STATION_ROW : FILL_STRIDE) * 4;
    const ul = getPDrawULocs(P);
    const activeVbo = useStations ? residentStations.buf : buf3;
    let activeVao = null;
    if (useStations) {
        activeVao = getOrCreateVAO(P, activeVbo, () => {
            const bindVaoAttr = (name, size, off) => {
                const l = aLoc(P, name);
                if (l < 0) return;
                gl.enableVertexAttribArray(l);
                gl.vertexAttribPointer(l, size, gl.FLOAT, false, stride, off);
                gl.vertexAttribDivisor(l, 1);
            };
            bindVaoAttr('aStation', 1, 0); bindVaoAttr('aSurf', 1, 4); bindVaoAttr('aPiece', 1, 8);
            bindVaoAttr('aBase', 3, 12);
            bindVaoAttr('aFlags0', 4, 24); bindVaoAttr('aFlags1', 4, 40); bindVaoAttr('aFlags2', 4, 56);
        });
    } else {
        activeVao = getOrCreateVAO(P, activeVbo, () => bindPackedFillVAO(P, 0));
    }
    if (useStations) {
        gl.activeTexture(gl.TEXTURE4);
        gl.bindTexture(gl.TEXTURE_2D, residentStations.stationTex);
        gl.uniform1i(ul.uStations, 4);
        gl.uniform1f(ul.uStationW, residentStations.stationW);
        gl.activeTexture(gl.TEXTURE5);
        gl.bindTexture(gl.TEXTURE_2D, residentStations.pieceTex);
        gl.uniform1i(ul.uPieces, 5);
        gl.uniform1f(ul.uPieceW, residentStations.pieceW);
        gl.activeTexture(gl.TEXTURE0);
    }
    const R = currentRot();
    gl.uniformMatrix3fv(ul.uRot, false, setRotMat3(R));
    setU2f(P, 56, ul.uSize, activeW, activeH);
    setU2f(P, 58, ul.uViewportOrg, dstVX, dstVY);
    const dzprog3 = shiftZ();
    let zr3 = composeZ || [resident.zMin + dzprog3, resident.zMax + dzprog3];
    if (!composeZ && P0.layerZPad) zr3 = P0.layerZPad(zr3);
    activeZRange = zr3;
    gl.uniform2f(ul.uZRange, zr3[0], zr3[1]);
    gl.uniform3f(ul.uShift,
        viewShift[0], viewShift[1], viewShift[2]);
    if (P0.depthFloor < 1) {
        const sr = shadeRange();
        setU2f(P, 62, ul.uShadeRange, sr[0] + dzprog3, sr[1] + dzprog3);
    } else {
        setU2f(P, 62, ul.uShadeRange, 0, 1);
    }
    setU1f(P, 60, ul.uScale, drawScale());
    uploadClip(P, drawScale());
    setU1f(P, 21, ul.uPersp, isPersp() ? 1 : 0);
    setU1f(P, 22, ul.uFL, focalLength());
    setU1f(P, 23, ul.uShowRibbon, showRibbon ? 1 : 0);
    setU1f(P, 24, ul.uShowSticks, showSticks ? 1 : 0);
    setU1f(P, 45, ul.uDiscInk, P0.ink ? P0.inkWidth * pixelRatio : 0);
    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D, visTex);
    setU1i(P, 25, ul.uVis, 0);
    setU1f(P, 53, ul.uVisW, visTex ? visW : 0);
    setU1f(P, 54, ul.uVisN, (resMap && resMap.nBase) ? resMap.nBase : 1);
    uploadStateUniforms(P, (prm && prm.renderer) || appOwner, false);
    gl.activeTexture(gl.TEXTURE1);
    gl.bindTexture(gl.TEXTURE_2D, palTex);
    setU1i(P, 26, ul.uPal, 1);
    setU1f(P, 55, ul.uPalW, palTex ? palW : 0);
    gl.activeTexture(gl.TEXTURE0);
    setU1f(P, 28, ul.uFlatCull, P0.flatCull ? 1 : 0);
    setU3f(P, 29, ul.uPaper, PAPER[0], PAPER[1], PAPER[2]);
    const sp = P0;
    bindPaper(P, cv, sp.pencil);
    setU1f(P, 32, ul.uShadeAmt, sp.shadeAmt);
    setU1f(P, 33, ul.uInnerShade, sp.innerShade);
    setU1f(P, 34, ul.uTintK0, sp.tintK0);
    setU1f(P, 35, ul.uTintK1, sp.tintK1);
    setU1f(P, 36, ul.uHiGain, sp.hiGain);
    setU1f(P, 37, ul.uKnee, sp.knee);
    setU1f(P, 38, ul.uStickKnee, sp.stickKnee);
    setU1f(P, 39, ul.uDepthFloor, sp.depthFloor);
    setU1f(P, 40, ul.uCel, sp.cel);
    setU1f(P, 41, ul.uExact, sp.exact ? 1 : 0);
    timerOn = (typeof window !== 'undefined' && window.__gpuTimers === true);
    if (!activeVao) gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, quadIdx);

    const wantAO = !!prmAO && ensureOcc(activeW, activeH);
    if (wantAO) {
        const tmZ = tmStart('c0-prepass');
        gl.bindFramebuffer(gl.FRAMEBUFFER, zFbo);
        setActiveViewport(0, 0, activeW, activeH);
        setU2f(P, 58, ul.uViewportOrg, 0, 0);
        gl.enable(gl.DEPTH_TEST); gl.depthMask(true);
        gl.clearColor(-1e9, 0, 0, 1);       // -1e9 is "no surface here"
        gl.clear(gl.COLOR_BUFFER_BIT | gl.DEPTH_BUFFER_BIT);
        setU1f(P, 42, ul.uZOnly, 1);
        gl.drawElementsInstanced(gl.TRIANGLES, 6, gl.UNSIGNED_BYTE, 0,
            capInstances(useStations ? residentStations.count : resident.count));
        setU1f(P, 42, ul.uZOnly, 0);
        tmEnd(tmZ);
        if (activeVao) gl.bindVertexArray(null);
        runOcclusion(cv, prmAO);
        gl.activeTexture(gl.TEXTURE0);
        gl.bindTexture(gl.TEXTURE_2D, visTex);
        gl.activeTexture(gl.TEXTURE1);
        gl.bindTexture(gl.TEXTURE_2D, palTex);
        gl.bindFramebuffer(gl.FRAMEBUFFER, dstFbo);
        setActiveViewport(dstVX, dstVY, activeW, activeH, dstToScreen);
        setU2f(P, 58, ul.uViewportOrg, dstVX, dstVY);
        gl.enable(gl.DEPTH_TEST); gl.depthMask(true);
        gl.useProgram(P);
        if (activeVao) gl.bindVertexArray(activeVao);
        gl.activeTexture(gl.TEXTURE3);
        gl.bindTexture(gl.TEXTURE_2D, aoTex2);
        setU1i(P, 27, ul.uAOTex, 3);
        gl.uniform2f(ul.uSizeF, activeW, activeH);
        gl.uniform2f(ul.uAOTexel, 1 / occTexW, 1 / occTexH);
        gl.uniform2f(ul.uAOUVMax,
            (activeW - 0.5) / occTexW, (activeH - 0.5) / occTexH);
    } else {
        setU1f(P, 42, ul.uZOnly, 0);
    }
    setU1f(P, 43, ul.uUseAO, wantAO ? 1 : 0);
    setU1f(P, 44, ul.uAOAmt, wantAO && prmAO ? (typeof prmAO.amount === 'number' ? prmAO.amount : 0.8) : 0);

    const tmS = tmStart('c1-surfaces');
    gl.drawElementsInstanced(gl.TRIANGLES, 6, gl.UNSIGNED_BYTE, 0,
        capInstances(useStations ? residentStations.count : resident.count));
    tmEnd(tmS);
    if (useStations && residentStations.count < resident.count) {
        const restAt = (residentPartSpans && residentPartSpans[1]
            ? residentPartSpans[1].fillAt : residentStations.count * FILL_STRIDE) * 4;
        gl.useProgram(prog3);
        getOrCreateVAO('rest:' + restAt, buf3, () => bindPackedFillVAO(prog3, restAt));
        mirrorUniforms(P, prog3);
        gl.drawElementsInstanced(gl.TRIANGLES, 6, gl.UNSIGNED_BYTE, 0,
            resident.count - residentStations.count);
        if (restAt !== residentStations.count * FILL_BYTES) {
            window.__tailSpanDiffered = (window.__tailSpanDiffered || 0) + 1;
        }
        gl.bindVertexArray(null);
        gl.useProgram(P);
    } else if (activeVao) {
        gl.bindVertexArray(null);
    }
    if (sp.ink || residentHasContacts) drawInk(cv, sp);
    if (prog) gl.useProgram(prog);
}

// The outline, over the depth buffer the fills just wrote. Nothing is uploaded
// here - the edge buffer is resident and the view is a uniform, which is the
// structural difference from the analytic pass: that one rebuilds its occluder
// grid every frame (122 ms of 356 on 4UG0) because the grid is in SCREEN space
// and every rotation invalidates it.
function drawInk(cv, prm) {
    const spI = prm || defaultParams();
    if (!edgeCount) return;
    if (!progInk) ensureCartoonProgs(true);
    gl.useProgram(progInk);
    gl.enable(gl.DEPTH_TEST);
    gl.depthFunc(gl.LESS);
    gl.depthMask(false);            // ink must not occlude ink
    getOrCreateVAO(progInk, bufInk, () => bindPackedInkVAO(progInk));
    const R = currentRot();
    const ulI = getPInkULocs(progInk);
    gl.uniformMatrix3fv(ulI.uRot, false, setRotMat3(R));
    setU2f(progInk, 56, ulI.uSize, activeW, activeH);
    const inkVX = layerTargetFbo ? 0 : activeVX;
    const inkVY = layerTargetFbo ? 0 : activeVY;
    setU2f(progInk, 58, ulI.uViewportOrg, inkVX, inkVY);
    const dzprogInk = shiftZ();
    const zrInk = composeZ || (spI.layerZPad ? activeZRange : [resident.zMin + dzprogInk, resident.zMax + dzprogInk]);
    gl.uniform2f(ulI.uZRange, zrInk[0], zrInk[1]);
    gl.uniform3f(ulI.uShift,
        viewShift[0], viewShift[1], viewShift[2]);
    const inkFloorVal = 1 - (1 - (spI.depthFloor === undefined ? 1 : spI.depthFloor)) * 0.35;
    if (inkFloorVal < 1) {
        const srI = shadeRange();
        setU2f(progInk, 62, ulI.uShadeRange, srI[0] + dzprogInk, srI[1] + dzprogInk);
    } else {
        setU2f(progInk, 62, ulI.uShadeRange, 0, 1);
    }
    setU1f(progInk, 60, ulI.uScale, drawScale());
    uploadClip(progInk, drawScale());
    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D, visTex);
    setU1i(progInk, 25, ulI.uVis, 0);
    setU1f(progInk, 53, ulI.uVisW, visTex ? visW : 0);
    setU1f(progInk, 54, ulI.uVisN, (resMap && resMap.nBase) ? resMap.nBase : 1);
    setU1f(progInk, 21, ulI.uPersp, isPersp() ? 1 : 0);
    setU1f(progInk, 22, ulI.uFL, focalLength());
    setU1f(progInk, 23, ulI.uShowRibbon, showRibbon ? 1 : 0);
    setU1f(progInk, 24, ulI.uShowSticks, showSticks ? 1 : 0);
    setU1f(progInk, 46, ulI.uWidth, spI.inkWidth * pixelRatio);
    setU1f(progInk, 47, ulI.uBias, spI.inkBias);
    setU1f(progInk, 48, ulI.uInkTint, spI.outlineTint || 0);
    setU1f(progInk, 49, ulI.uHandoff, spI.handoff);
    setU1f(progInk, 50, ulI.uBiasMax, spI.biasMax);
    setU1f(progInk, 51, ulI.uInkBase, INK_BASE);
    setU1f(progInk, 52, ulI.uInkFloor, inkFloorVal);
    setU3f(progInk, 29, ulI.uPaperInk, PAPER[0], PAPER[1], PAPER[2]);
    gl.activeTexture(gl.TEXTURE1);
    gl.bindTexture(gl.TEXTURE_2D, palTex);
    setU1i(progInk, 26, ulI.uPal, 1);
    setU1f(progInk, 55, ulI.uPalW, palTex ? palW : 0);
    gl.activeTexture(gl.TEXTURE0);
    bindPaper(progInk, cv, spI.pencil);
    const tmI = tmStart('c2-ink');
    gl.drawElementsInstanced(gl.TRIANGLES, 6, gl.UNSIGNED_BYTE, 0,
        capInstances(edgeCount));
    tmEnd(tmI);
    tmCollect();
    gl.bindVertexArray(null);
    gl.depthMask(true);
}
/* ============================================================== THE APP ENTRY
 * Everything above is the port. This is the one function core/mol.js calls,
 * and its whole job is to answer three questions: what parameters does this
 * renderer imply, has anything changed that the resident mesh cannot absorb,
 * and where does the picture go.
 *
 * WHERE THE PICTURE GOES is an offscreen WebGL canvas, blitted onto the 2D
 * context the app already owns. That keeps the selection halo, the sequence
 * highlight overlay, picking and both exports on exactly the path they are on
 * today - the GPU replaces the DRAW, not the frame.
 *
 * WHAT CHANGED is a signature over everything the mesh is built from. Anything
 * not in it is a redraw: the rotation, the zoom, the ortho slider, shade,
 * highlight, fade, smooth, the pencil, the ink weight and the whole palette.
 * Anything in it rebuilds, which costs one 2D render with the painter switched
 * off - the same work the app was doing every frame before.
 */
// WHAT THE FRAME IS CLEARED TO. Paper on screen - the GPU canvas is blitted
// over whatever the app painted, so a white clear paints a white square over a
// black page - and NOTHING at all for an export asked to be transparent, which
// is what saveImage asks for. Premultiplied alpha, so transparent is (0,0,0,0)
// and not paper-with-zero-alpha.
let clearAlpha = 1;
let glEpoch = 0;
const resetCallbacks = [];
let activeZRange = [-50, 50];
let layerTargetFbo = null;
function setClearAlpha(a) { clearAlpha = (a === 0) ? 0 : 1; }
function clearToPaper() {
    if (clearAlpha === 0) gl.clearColor(0, 0, 0, 0);
    else gl.clearColor(PAPER[0] / 255, PAPER[1] / 255, PAPER[2] / 255, 1);
}
let appCv = null;                  // the offscreen drawing buffer
let appSig = null;                 // what the resident mesh was built from
let appTopoSig = null;             // ...and the same without the coordinates
let appColors = null;              // the palette the app last handed over
// 🔴 A CONTENT DIGEST, WHICH IT SAID IT WAS AND WAS NOT. This held idOf(colors)
// - a serial number handed out per ARRAY OBJECT - so it answered "is this the
// same array?" and never "are these the same colours?". Both clauses of the
// test below were then the same test, and any recolour that allocates a fresh
// array took the expensive branch whatever was in it.
//
// Where the palette is complete that cost a wasted texture upload, which is
// nothing. Where it is NOT - ss mode, or an object carrying explicit colour
// overrides - the else branch is a full rebuild, so re-selecting the mode you
// are already in, or anything else that recomputes colours without changing
// them, rebuilt the entire mesh. Measured on 1UBQ: switching to ss while
// already in ss, one rebuild, with the signature unmoved.
//
// colourKeyOf is the digest the TUBE path has always used for exactly this
// reason, and its own comment says so: "BY CONTENT, so coming back to a picture
// already built is an upload, not a build." The cartoon now asks the same
// question. It is cached per array, so a new array costs one walk and a
// repeated one costs a lookup.
let appColourKey = '';             // colourKeyOf(colors) - by CONTENT
let appPalComplete = true;         // ...and whether recolouring it would do anything
let appPos = null;                 // the drawn positions, model space, xyz triples
/**
 * A capture's drawn positions, un-rotated into model space, in the layout
 * projectPositions reads.
 *
 * 🔴 A FUNCTION BECAUSE TWO PATHS FILL IT AND ONLY ONE USED TO. Everything
 * drawn ON TOP of the canvas - the selection halo, the sequence hover,
 * click-picking, and Orient's framing of a selection - reads
 * renderer.screenX/screenY, which projectPositions writes from this array. The
 * full rebuild filled it and the station fast path did not, so on a trajectory
 * the picture was this frame's and the overlay was the frame the mesh was built
 * at: measured on _traj_1tim.pdb, three steps in, the projections were up to
 * 6.4 px from the plain path's and the picker answered a different residue at 3
 * of 42 sampled points. Selecting and orienting are the two things that look
 * broken when this goes stale, and neither leaves a mark on the mesh, so no
 * gate that compares PICTURES could see it.
 */
function modelPositions(pos) {
    if (!pos || !pos.length) return null;
    const out = new Float64Array(pos.length * 3);
    const mT = matT(currentRot());
    const dMx = currentCapCentre[0] - currentModelCenter[0];
    const dMy = currentCapCentre[1] - currentModelCenter[1];
    const dMz = currentCapCentre[2] - currentModelCenter[2];
    for (let i = 0; i < pos.length; i++) {
        const v = pos[i];
        if (!v) { out[i * 3] = NaN; continue; }
        const mv = apply(mT, [v.x, v.y, v.z]);
        out[i * 3] = mv[0] + dMx; out[i * 3 + 1] = mv[1] + dMy; out[i * 3 + 2] = mv[2] + dMz;
    }
    return out;
}

// The renderer's own properties, in the shape the port reads. Same object the
// harness builds from its controls, so there is one consumer and two producers
// rather than two of each.
// THE REFERENCE'S OWN NUMBERS. Restating them here is what let the outline
// weight drift to 1.45x; anything the 2D module names, this reads rather than
// repeats. Fallbacks are the values it exports today, so an older
// cartoon/geom.js still renders.
function ref() {
    return (window.py2dmolCartoon && window.py2dmolCartoon.SHADING) || {};
}

function _numOr(v, d) {
    return (typeof v === 'number' && isFinite(v)) ? v : d;
}
function fillParamsInto(r, out) {
    const rich = r.cartoonRichardson === true;
    const C = ref();
    const fade = Math.max(0, Math.min(1, _numOr(Number(r.cartoonFade), 0)));
    const outlineW = _numOr(r.relativeOutlineWidth, 0);
    const inkOn = outlineW > 0 && r.outlineMode !== 'none';
    const zoomW = Math.max(0.35, Math.min(1.5,
        (r.viewerState && r.viewerState.zoom) || 1));
    out.rich = rich;
    out.frame = 'welded';
    out.ink = inkOn;
    out.creaseDeg = 180;
    out.flatCull = (typeof window !== 'undefined' && window.__flatCull === true);
    out.exact = false;
    out.cel = r.cartoonSmooth === true ? 0.0 : 1.0;
    out.shadeAmt = _numOr(r.cartoonShade, 1);
    out.hiGain = _numOr(r.cartoonHighlight, 1);
    out.innerShade = 0.22;
    out.tintK0 = _numOr(C.RICH_TINT_K0, 0.15);
    out.tintK1 = _numOr(C.RICH_TINT_K1, 0.6);
    out.knee = rich ? _numOr(C.RICH_HI_KNEE, 0.25) : _numOr(C.HI_KNEE, 0.55);
    out.stickKnee = _numOr(C.HI_KNEE, 0.55);
    out.depthFloor = 1 - fade;
    out.ortho = r.viewerState && r.viewerState.ortho !== undefined
        ? r.viewerState.ortho : 1;
    out.pencil = r.cartoonPencil !== undefined ? r.cartoonPencil : (rich ? 1 : 0);
    out.inkWidth = Math.max(_numOr(C.INK_W_MIN, 0.35),
        outlineW * zoomW * _numOr(C.INK_W_MUL, 0.55))
        * (r._exportPxScale || 1);
    out.handoff = _numOr(r.cartoonHandoff, HANDOFF_TOL);
    out.inkBias = 0.002;
    out.biasMax = 0.004;
    out.outlineTint = _numOr(r.cartoonOutlineTint, 0);
    return out;
}

function paramsFromRenderer(r) {
    return fillParamsInto(r, {});
}

// CONTACTS ARE GEOMETRY, and an EDIT to one is invisible in a count. Their
// endpoints, weight and colour are baked into the mesh when it is built, so the
// width slider and the colour swatch both need a rebuild to be seen. Shared by
// both signatures rather than written twice.
/**
 * The contacts of EVERY DRAWN OBJECT, as one key.
 *
 * Contacts are drawn as segments of the merged array, so a second object's
 * contact is on screen and has to be able to force a rebuild - taking the
 * current object's alone, editing a contact in the other one changed nothing.
 */
function contactKeyOf(renderer) {
    const names = (renderer && renderer.drawnObjects) ? renderer.drawnObjects()
        : (renderer && renderer.currentObjectName ? [renderer.currentObjectName] : []);
    let a = 0;
    let n = 0;
    for (const nm of names) {
        const o = (renderer.objectsData || {})[nm];
        if (!o || !Array.isArray(o.contacts) || !o.contacts.length) continue;
        n += o.contacts.length;
        for (const c of o.contacts) {
            for (const v of c) {
                const t = typeof v === 'number' ? v : String(v).charCodeAt(0);
                a = ((a * 31) + (t * 1000 | 0)) >>> 0;
            }
        }
    }
    return n ? (n + ':' + a) : 'none';
}

/* WHAT BOTH GEOMETRY KEYS HAVE TO SAY.
 *
 * The cartoon's mesh and the tube's instance buffer are different models built
 * by different code, but the question "is this still the same picture?" has one
 * answer for the part of it neither of them owns: which object, which frame,
 * which coordinate array, which segments, which of them are drawn, which are
 * masked off, how wide the line is, what side chains and contacts were added,
 * what backbone is hidden. Each path used to list those by hand, and the two
 * lists had already drifted - the tube kept the coordinate array by identity
 * while the cartoon kept only its LENGTH, and the cartoon kept the merged
 * source names while the tube kept none. Identity was the WRONG half of that
 * disagreement (see below); both were one edit away from a stale picture.
 *
 * So: one builder, the STRONGER of the two everywhere they disagreed, and each
 * path appends only what is genuinely its own (the cartoon's outline, ribbon
 * and Richardson settings; the tube's colours and instance count).
 *
 * The hidden backbone comes from `backboneHiddenSet()`, which merges every
 * drawn object's set - where the cartoon's own term read `hiddenBackbone` off
 * the CURRENT object alone and would not have noticed a second merged object's
 * backbone being hidden.
 */
function pluginKeyOf(r) {
    return (typeof window !== 'undefined' && window.py2dmolPlugins
        && window.py2dmolPlugins.key) ? window.py2dmolPlugins.key(r) : '';
}

function sharedGeometryKey(r, topological) {
    const o = (r.objectsData || {})[r.currentObjectName];
    const bb = r.backboneHiddenSet ? r.backboneHiddenSet()
        : ((o && o.hiddenBackbone) || null);
    return [
        r.currentObjectName,
        // WHAT THE COORDINATE ARRAY HOLDS AND WHAT IS IN IT, in the
        // renderer's own words (core/mol.js:_coordsKey): every drawn object
        // with the frame it is showing, the appended side-chain atoms, and
        // three samples of the coordinates themselves.
        //
        // Not the array's IDENTITY - the merge is rebuilt from scratch
        // whenever the drawn set changes, so switching an object off and back
        // on yields the same picture in a new array, and identity rebuilt the
        // mesh for nothing (measured: 70-80 ms on every eye toggle). Not its
        // LENGTH alone either, which is what the cartoon's key used to keep
        // and cannot see an alignment move the coordinates inside a frame.
        //
        // The same statement the secondary-structure cache asks for, which is
        // the point: three hand-written versions of this list disagreed.
        // (The fallback is for the test harnesses, which build a renderer by
        // hand and have no objects behind it.)
        // 🔴 WITHOUT THE COORDINATES, WHEN ASKED. The trajectory fast path needs
        // to know whether ANYTHING BUT the atoms moved - a colour, an eye, a
        // side chain, the canvas size - because the instance row carries all of
        // those and only the textures are being rewritten. Same key, one term
        // swapped: see parts/multi.js for the pair.
        topological && r._topologyKey ? r._topologyKey()
            : r._coordsKey ? r._coordsKey()
            : (r.currentFrame + '|' + ((r.multiState && r.multiState.enabled
                && r.multiState.sourceNames) ? r.multiState.sourceNames.join(',') : '')
               + '|' + coordsProbe(r.coords)),
        r.segmentIndices && r.segmentIndices.length,
        // THE MASK BY WHAT IS IN IT. It is rebuilt from the objects' own
        // records whenever the drawn set changes, so an identical picture
        // arrives as a different Set - and by identity that rebuilt everything
        // for nothing on every eye toggle.
        setKeyOf(r.visiblePositions),
        // 🔴 LINE WIDTH IS NOT TOPOLOGY EITHER. widthScale = lineWidth / 3 is
        // the RIBBON's own half-width, not just the sticks' - which is why it
        // is in this key at all - and a half-width is slot 3 of a station. It
        // leaves the piece, station and face counts alone at every value:
        // 196/449/1019 on 1UBQ at 1.5, 3, 4.5 and 6, and 234/543/1238 on 1EHZ.
        // See tests/topology_survey.py, which asks the renderer rather than
        // remembering the answer.
        //
        // OUT OF THE TOPOLOGICAL KEY ONLY. It stays in the full signature,
        // because the mesh a repaint would reuse really is different geometry,
        // and it stays in both for the TUBE path - line 7554 calls this
        // function with no topological argument, so that key is unaffected.
        ...(topological ? [] : [r.lineWidth]),
        // per-residue side chains change the segment list
        r.sidechainMap ? r.sidechainMap.size : 0,
        // 🔴 BY CONTENT, LIKE THE MASK ABOVE, AND IT USED TO BE BY IDENTITY.
        // The argument is the mask's, word for word: the app rebuilds its
        // per-object sets whenever the drawn set changes, so an identical
        // picture arrives as a Set with a new identity and the spare mesh is
        // thrown away for a picture it has already built. Measured on two
        // objects, hiding one and showing it again: 0 rebuilds bare, 1 with a
        // hidden backbone in play. tests/rebuild_returns.py.
        (bb && bb.size) ? 'nobb' + setKeyOf(bb) : 'bb',
        // CONTACTS ARE GEOMETRY. Their endpoints, weight and colour are all
        // baked in when the mesh is built - a contact's width is CONTACT_WIDTH
        // times its own stored weight, in Angstrom - so the width slider and
        // the colour swatch both need a rebuild to be seen.
        contactKeyOf(r),
        // A PLUGIN'S GEOMETRY IS GEOMETRY OF THE MESH: its strokes and faces are
        // built into it, so the registry states a KEY that moves whenever what
        // its plugins would emit moves. Without this term a plugin that
        // registers, changes an option or is handed a new payload never
        // appears - the signature is the only thing that asks for a rebuild.
        // Excluded from the topological key so per-frame plugins and live
        // plugin updates can rewrite the `other` span via refreshSticksFrom
        // on the station fast path without forcing a full mesh rebuild.
        ...(topological ? [] : [pluginKeyOf(r)]),
        // 🔴 THE STRAND SET IS NOT IN HERE, and it was for an hour. The
        // outline's edge set is baked per strand face, so a residue that stops
        // being a strand keeps its creases until something rebuilds - and
        // hashing the strand set here forces that rebuild. It was added to stop
        // a reported flicker and it cannot: the same trajectory flickers
        // identically with EVERY FRAME REBUILT, because what moves is the
        // assignment underneath (tests/PERF_NOTES.md has the measurement -
        // 1 to 6 letters a frame on _traj_3ptb.pdb). So the term bought
        // rebuilds and nothing else: 4 of 5 steps on a beta protein, 9.00 ms a
        // step against 6.30.
        //
        // What it bought was exactness between a fast frame and a rebuild of
        // the same frame, and that is not free either: a strand that GROWS
        // keeps the crease at its old boundary, which is a line across the
        // middle of a sheet. That is what the cross edges below are for - the
        // row exists whatever the letter is, and which frames draw it is
        // decided per frame.
    ];
}



// THREE SAMPLES OF A COORDINATE ARRAY. Enough to notice that the geometry
// moved - an alignment moves everything - and cheap enough to ask every frame.
function coordsProbe(co) {
    if (!co || !co.length) return '0';
    const n = co.length;
    let s = '';
    for (const i of [0, n >> 1, n - 1]) {
        const p = co[i];
        if (p) s += (((p.x + p.y * 3 + p.z * 7) * 1000) | 0) + ',';
    }
    return n + ':' + s;
}

// WHAT FORCES A REBUILD. Deliberately generous: a signature that misses
// something shows up as a stale picture, which is far worse than a rebuild that
// was not strictly needed. Colour is the one thing kept OUT of it, because the
// palette is a texture and repainting is an upload against a mesh that never
// moves.
function signatureOf(r, w, h, colors, topological) {
    const o = r.objectsData && r.objectsData[r.currentObjectName];
    return sharedGeometryKey(r, topological).concat([
        // the extent of what is DRAWN - the merge has its own, and the camera
        // scale is built from it.
        //
        // 🔴 NOT WHEN THE VIEW SPAN IS SET. With viewerState.extent set - by
        // the app, or by the orient flight and focus mode through setViewSpan -
        // the scale is built from THAT (_viewHalfSpan: `extent || maxExtent`)
        // and maxExtent reaches nothing that is drawn, so it is not topology and
        // stays out of the topological key. Measured on protein_fighter, which
        // pins its camera and steps two chains with replaceFrame: the held
        // extent grows a quarter at a time as the fight spreads, and each
        // grow step was one full rebuild - the first jump of a round (the apex
        // is the highest point yet reached) and the fighters walking apart
        // each landed one, 50-95 ms a hitch on the jump itself. With the term
        // out those frames take the station path like every other.
        (topological && r.viewerState && r.viewerState.extent > 0) ? 'pinned'
            : ((r.drawnStats && r.drawnStats()) || o || {}).maxExtent,
        ...(topological ? [] : [w, h]),
        // 🔴 THICKNESS AND FLATNESS ARE NOT TOPOLOGY, so they are left out of
        // the topological key - the one the station fast path compares.
        //
        // Both move coordinates and the two per-station scalars and nothing
        // else: measured on 1UBQ, 201 ribbon prims, 454 stations and 1019 mesh
        // faces at sheetFlat 0, 0.5 and 1, and the same three numbers at
        // thickness 0, 0.5 and 1.5. A station already carries halfW and halfT -
        // slots 3 and 7 - so this is exactly the update the table exists to do,
        // the same one every trajectory step makes.
        //
        // They stay in the FULL signature, because the mesh a repaint would
        // reuse really is different geometry; what changes is that the station
        // path is now allowed to answer instead of the rebuild.
        //
        // DETAIL IS DIFFERENT and stays in both: it is the subdivision count,
        // so it changes the stations themselves - 325 at detail 2, 454 at 4,
        // 809 at 8 - and no table can be updated across that.
        ...(topological ? [] : [r.cartoonThickness, r.cartoonSheetFlat]),
        // 🔴 AND ANY NEW PER-STATION KNOB BELONGS ON THAT LINE, NOT OUTSIDE
        // THE SIGNATURE ALTOGETHER. A quantity that moves the half-width or
        // half-thickness and nothing else - not the station count, not the
        // piece cuts, not the face list - goes in the full signature and out of
        // the topological one, and the station path then answers it with two
        // texture writes instead of a rebuild. Left out of BOTH, renderApp
        // takes the `sig === appSig` early-out and draws the resident mesh
        // unchanged: measured at 0.000% of pixels across the whole range of the
        // knob, which is what "zero rebuilds" looks like when it means "zero
        // effect". The SS morph was built and removed here; that is the lesson
        // it left. See the SS axis sections in tests/PERF_NOTES.md.
        r.cartoonDetail,
        // 🔴 THE STICK LEVEL OF DETAIL, AND IT IS THE ANSWER IN HERE, NOT THE
        // ZOOM. cartoon/geom.js draws a stick thinner than two pixels as one
        // double-sided quad instead of a six-face box, and that decision is
        // baked into the resident mesh - while the zoom that moves it is a
        // REDRAW and rebuilds nothing (the capture is taken at the live zoom
        // and the draw divides it out again). Left out, a nucleosome built
        // while small stayed flat all the way in, which is the fault the
        // sampling rule in geom.js already refuses by name. A boolean, so a
        // crossing costs exactly one rebuild and zooming inside a regime
        // costs nothing.
        (window.py2dmolCartoon && window.py2dmolCartoon.stickLodFlat
            && typeof r._viewportScale === 'function')
            ? window.py2dmolCartoon.stickLodFlat(r, r._viewportScale(w, h, o))
            : false,
        r.cartoonArrows,
        // 🔴 RICHARDSON STAYS, AND IT IS THE COUNTEREXAMPLE TO THE WHOLE RULE
        // ABOVE. It leaves the piece, station and face counts alone on both a
        // protein and a nucleic chain - 196/449/1019 on 1UBQ, 234/543/1238 on
        // 1EHZ - so it looks exactly like thickness and line width, and
        // tests/topology_survey.py names it on the counts alone.
        //
        // Taking it out was measured and reverted. The station path then drew
        // 1.4975% of the frame differently at a worst channel of 171, against
        // a control effect of 8.7303% and a same-build floor of 0 - it
        // reproduces 17% of its own change wrongly. Richardson is not only a
        // profile: it moves the shading knee, the pale inner face of a helix
        // and the arrow tips, and those are baked per FACE, not per station.
        //
        // Equal counts are necessary and NOT sufficient. That is what
        // tests/station_controls.py is for, and this is the line that proves
        // the file earns its runtime.
        r.cartoonRichardson,
        r.cartoonStyle,
        // NOT colorMode. Colour is a texture: three texels per segment against
        // a mesh that never moves, and putting the mode in here made every
        // scheme change a full rebuild - 45 to 95 ms where the upload is under
        // one. What DOES belong is the half-bond table, because element colour
        // is not a colour at all as far as the geometry is concerned: the
        // RENDERER cuts a bond at its midpoint when the palette carries
        // `halves`, and that happens at capture.
        colors && colors.halves ? 'halves:' + colors.halves.length : 'nohalves',
        // ...and the thing that makes a colour change GEOMETRY. Where an
        // interval's two ends disagree the renderer CUTS it at its midpoint and
        // gives each half its own end's colour, so a single coloured residue
        // runs from the midpoint before it to the midpoint after it. Repainting
        // the old cut structure with new colours would put every transition
        // half a residue late - the loop after a strand coming out
        // strand-coloured - so what causes those cuts is in the signature.
        //
        // 🔴 ONLY AN OVERRIDE DOES. `colorMode === 'ss'` stood here too and
        // does not belong: ss resolves ONE colour per interval, both ends
        // taking ssPal[ssCls], so col === colFar and no cut is added anywhere -
        // 1019 mesh faces and 201 ribbon prims in chain, rainbow and ss alike.
        // What kept it here was that the ss colours were computed INSIDE the
        // draw pass, so a repaint had nothing to upload; resolveSegmentColors
        // answers that without a build and the term goes.
        //
        // An override is per RESIDUE, so ovI and ovN differ across an interval
        // and the cut is real. That one stays.
        (function () {
            // ANY DRAWN OBJECT'S per-position colours, not the current one's:
            // the mesh is captured for the whole picture, and a second
            // object's overrides cut its bonds just as the first one's do.
            const names = r.drawnObjects ? r.drawnObjects() : [r.currentObjectName];
            for (const nm of names) {
                const c = ((r.objectsData || {})[nm] || {}).color;
                if (c && c.type === 'advanced' && c.value
                    && (c.value.position || c.value.chain)) return true;
            }
            return false;
        }()),
        // 🔴 THE OUTLINE IS 91% OF A BUILD AND IS SKIPPED WHEN IT IS OFF, so
        // switching it ON is a rebuild by construction and deliberately so -
        // see wantEdges in buildMeshPart: the edge pass is not paid on every
        // structure for a box nobody ticked.
        //
        // Switching it OFF is not. The edges are already in the buffer and the
        // draw pass already gates on sp.ink, so the whole cost of turning them
        // off is not issuing a draw call - and this term flipping threw the
        // mesh away, so turning them back on paid the 91% a second time. A
        // toggle cost two full rebuilds where it owes at most one.
        //
        // ONE TERM, THEN: does this frame need edges the resident mesh does
        // not have? Off with edges present keeps the key it already had.
        //
        // ...and the MODE is not in here at all any more. 'partial' against
        // 'full' is uEndCaps, a uniform the draw pass sets (see uEndCaps), and
        // the width is another - neither has ever been a reason to rebuild.
        // Only 'none' is, and only in the direction that needs building.
        (((r.relativeOutlineWidth || 0) > 0 && r.outlineMode !== 'none')
            || !!(residentEdges && residentEdges.ed && residentEdges.ed.length)),
        // FORCED SECONDARY STRUCTURE IS GEOMETRY. objectsData[name].sse maps a
        // position to 'H', 'E' or 'C' and wins over the assignment, so editing
        // it turns a loop into a strand - a different ribbon, not a different
        // colour. The 2D pass folds the same digest into its own secKey.
        (window.py2dmolCartoon && window.py2dmolCartoon.sseKey
            ? window.py2dmolCartoon.sseKey(r) : ''),
        // FORCED BASE PAIRING IS GEOMETRY. objectsData[name].pairs maps
        // paired nucleotide indices, which places the rungs and flips the normals.
        (window.py2dmolCartoon && window.py2dmolCartoon.pairsKey
            ? window.py2dmolCartoon.pairsKey(r) : ''),
        // A BASE PLATE IS GEOMETRY, and which residues have one is a per-object
        // set the 2D pass reads while it builds them (baseShown). Nothing else
        // here moves when it changes - a plate is drawn from the ribbon frame,
        // not from a position - so hiding a base rebuilt nothing and the GPU
        // went on drawing the plate from the cached mesh. BY CONTENT: this said
        // "by identity, like the visibility mask", and the mask had already been
        // moved off identity for the reason above - a comment naming a fix that
        // had been superseded, holding the bug it was copied from.
        (() => { const b = r.mergedObjectSet ? r.mergedObjectSet('bases')
            : (o && o.bases); return b ? 'b' + setKeyOf(b) : 'ball'; })(),
        // ELEMENT COLOURS ARE GEOMETRY, for the reason the halves term above
        // gives: a bond whose ends differ is CUT at its midpoint when the mesh
        // is captured. Switching elements off uncuts it, and the halves term
        // cannot see that - it is a length, and the array keeps its length
        // whatever is in it. BY CONTENT, for the reason the backbone term
        // gives: setElementsFor assigns a new Set every time, and so does
        // mergedObjectSet on any change to which objects are drawn.
        (() => { const e = r.mergedObjectSet ? r.mergedObjectSet('elements')
            : (o && o.elements); return e ? 'e' + setKeyOf(e) : 'eall'; })(),
        // THE NUCLEIC TRACE SMOOTHING IS GEOMETRY: it moves the rails, the
        // plates and the rungs together (see smoothNucleicTrace), so switching
        // it rebuilds rather than repaints.
        // 🔴 NA SMOOTH MOVES THE TRACE, NOT THE MAPPING. It leaves the piece,
        // station and face counts alone on a nucleic chain - 234/543/1238 on
        // 1EHZ at both values - which is the same shape of answer thickness
        // and line width give, and a moved trace is exactly what a station's
        // `mid` carries. tests/topology_survey.py names it; the line stands or
        // falls on tests/station_controls.py, because richardson looks
        // identical on the counts and is not carried.
        ...(topological ? [] : [r.naSmooth === false ? 'naraw' : 'nasmooth']),
        r.cartoonBasePlates === false ? 'noplates' : 'plates',
    ]).join('|');
}

// ONE 2D RENDER WITH THE PAINTER SWITCHED OFF. The three hooks are set and
// cleared around it so a renderer that is also being drawn normally is never
// left in probe mode.
function captureFrom(renderer, w, h, colors) {
    // ONE 2D GEOMETRY PASS PER FRAME IS THE CLAIM heldCapture MAKES. Counted,
    // because it is the most expensive thing a fast frame does - the whole
    // ribbon pipeline, assignment and all - and a second one would double it
    // without changing a pixel. tests/capture_once.py divides by frames.
    if (typeof window !== 'undefined') {
        window.__captures2D = (window.__captures2D || 0) + 1;
    }
    const keep = {
        noViewCull: renderer._noViewCull, frameProbe: renderer._frameProbe,
        probeOnly: renderer._probeOnly, primProbe: renderer._primProbe,
        posProbe: renderer._posProbe, traceProbe: renderer._traceProbe,
        pencil: renderer.cartoonPencil, zoom: renderer.viewerState.zoom,
        noFoldCuts: renderer._noFoldCuts,
        thick: renderer.cartoonThickness, hxRel: renderer.cartoonHelixThRel,
        clipNear: renderer.clipNear, clipFar: renderer.clipFar,
    };
    // NOTHING IS CLIPPED WHILE CAPTURING, for the same reason nothing is
    // view-culled: this is harvesting GEOMETRY, not painting a frame. The 2D
    // pass drops whole primitives outside the slab - it cannot cut one - so a
    // mesh built while a clip was on would be missing every piece that straddles
    // a plane, and the shader would then cut what was left. Measured: a mesh
    // rebuilt under a slab drew 40,617 ink pixels where the same slab over a
    // complete mesh drew 41,520, and the missing 2% were exactly the boundary
    // pieces. The shader does the cutting; the mesh holds everything.
    // HOW MANY TIMES THE 2D PASS HAS BEEN RUN TO HARVEST GEOMETRY. This is the
    // expensive half of both a rebuild and a station frame, so "once per frame"
    // is a claim worth being able to check rather than assume.
    const capT0 = (typeof window !== 'undefined') ? performance.now() : 0;
    if (typeof window !== 'undefined') {
        window.__captures = (window.__captures || 0) + 1;
    }
    renderer.clipNear = null;
    renderer.clipFar = null;
    // GIVE THE FLAT PIECES A REAL THICKNESS, on this path only.
    //
    // Ribbon asks for thickness 0 and a richardson helix for exactly 0, and in
    // the 2D pass that is free: it paints polygons and a zero-thickness slab is
    // simply one polygon. This renderer rebuilds a SURFACE, and a piece with no
    // thickness has no outward direction - so it is carried as double-sided and
    // oriented at the eye every frame, which is where the awkward cases live:
    // normals whose sign means nothing, shared edges that are interior with
    // nothing to test, and a front face and a back face at identical depth.
    //
    // A fraction of an Angstrom makes each piece an ordinary closed solid and
    // all of that goes away by construction rather than by special case. Both
    // are floors, so raising Thick past them still does what it says, and both
    // are tunable: cartoonGpuRibbonThick / cartoonGpuHelixTh, either set to 0
    // to get the old geometry back.
    const rich = renderer.cartoonRichardson === true;
    const ribThick = typeof renderer.cartoonGpuRibbonThick === 'number'
        ? renderer.cartoonGpuRibbonThick : GPU_RIBBON_THICK;
    const hxTh = typeof renderer.cartoonGpuHelixTh === 'number'
        ? renderer.cartoonGpuHelixTh : GPU_RICH_HELIX_TH;
    if (rich) {
        if (hxTh > 0) renderer.cartoonHelixThRel = hxTh;
    } else if (ribThick > 0) {
        // 🔴 WHAT THE READER ASKED FOR SURVIVES THE FLOOR, because geom.js's
        // stick rule reads INTENT off this number - see _thickAsAsked there.
        renderer._thickAsAsked = renderer.cartoonThickness;
        renderer.cartoonThickness = Math.max(renderer.cartoonThickness || 0, ribThick);
    }
    // 🔴 AND NO ORIENTATION-FOLD CUTS, ON THIS PATH, ALWAYS.
    //
    // geom.js cuts a ribbon piece wherever the face or width normal crosses
    // zero. That cut is for a PAINTER THAT SORTS: a piece spanning a fold
    // carries its near half's depth key, and the painter then hoists the whole
    // footprint, folded-away part included, over lines plainly in front of it.
    // A depth buffer resolves that per fragment and needs none of it - so on
    // this path the cuts buy nothing, and they cost twice.
    //
    // They cost PRIMS: 201 pieces against 196 on 1UBQ, 1478 against 1454 on
    // 1TIM. And they cost REBUILDS, which is the expensive half: oB and oN
    // follow the geometry, so a cut MOVES when the structure does and the
    // face-to-station mapping moves with it. That is why a flatness drag still
    // rebuilt 2 or 3 times in 8 - at 0.7 the piece count went 201 -> 202 and
    // the station comparison correctly stood down.
    //
    // Measured with the outline ON, which is the case the caveat was about,
    // because a cut is also a piece boundary and piece boundaries are where the
    // outline is drawn: ink 8.77% either way on 1UBQ and 19.27% on 1TIM, and
    // 0.0000% of pixels moved, worst 1 level of 255. See
    // tests/station_foldcuts.py.
    //
    // 🔴 HERE AND NOT ON A BUTTON, which is where it used to be set.
    // This is a renderer flag geom.js reads on BOTH paths, so pinning it there
    // also took the cuts away from the 2D painter - which does sort, and does
    // need them. Set inside the capture and put back in the finally, it reaches
    // the mesh and nothing else.
    //
    // 🔴 AND AN ESCAPE HATCH THAT IS ALSO THE GATE. `_keepFoldCuts` puts them
    // back on this path, and tests/station_foldcuts.py is the reason it exists:
    // without it that probe sets _noFoldCuts, this line overrules it in both
    // arms, and the file compares a picture with itself and reports 0.0000% of
    // pixels moved - a perfect score from measuring nothing, which is the
    // failure mode this repository keeps paying for. With it the comparison is
    // real, and anyone who finds a structure where the cuts matter has a switch
    // rather than a patch.
    renderer._noFoldCuts = renderer._keepFoldCuts !== true;
    renderer._noViewCull = true;
    renderer._frameProbe = true;
    renderer._probeOnly = true;
    renderer._primProbe = null;
    renderer._posProbe = null;        // ...and the DRAWN position of each residue
    // ...AND THE CENTRE LINE BETWEEN THEM, which the selection mark traces so
    // it follows the ribbon's curve rather than chording it.
    //
    // 🔴 ASKED FOR ON EVERY BUILD, NOT ONLY WHEN SOMETHING IS SELECTED. This
    // path captures on a mesh REBUILD and selecting does not rebuild - that is
    // the whole point of the mesh cache - so a probe gated on the selection is
    // asked for at exactly the moments the answer is not wanted, and never at
    // the moment it is. It is recorded whenever the cartoon builds and kept in
    // the pre-rotation space, which is what makes it outlive the rebuild.
    //
    // Capped by size, and the renderer owns the cap: the 2D painter asks the
    // same question on its own path, and one number in two files is the drift
    // this codebase keeps paying for.
    renderer._traceProbe = (renderer._wantRibbonTrace
        && renderer._wantRibbonTrace()) ? null : undefined;
    // CAPTURED AT THE LIVE ZOOM, not at 1. The unprojection divides the view
    // scale back out, and it divides by whatever scale the renderer used - so
    // any zoom works, and everything zoom-INDEPENDENT comes back identical
    // either way.
    //
    // What is not zoom-independent is the ribbon's drawn THICKNESS: it fades
    // with projected size, so a ribbon small on screen really is drawn thinner
    // than the control says. The contact crop reads that thickness, and so does
    // the side-chain attachment. Capturing at zoom 1 while the 2D pass drew at
    // the live zoom therefore had the two renderers disagreeing about where a
    // contact ends - measured 0.24 A at zoom 0.5 on 1UBQ, and nothing at all at
    // zoom 1 and above, where the fade has saturated. Capturing at the zoom
    // being looked at makes the mesh agree with the 2D pass exactly, and the
    // draw divides that zoom out again so turning and zooming stay redraws.
    // ...and never with the grain: it is composited over the finished frame,
    // and there is no finished frame here.
    const useRibCap = !stationDraw && !window.__gpuDiag && !window.__stationFaceProbes && renderer._keepFoldCuts !== true;
    if (useRibCap) {
        const segN = renderer.segmentIndices ? renderer.segmentIndices.length : 0;
        _gpuRibCap.reset(segN > 1024 ? Math.min(262144, segN * 4) : 0);
        renderer._gpuRibCollector = _gpuRibCap;
    } else {
        renderer._gpuRibCollector = null;
    }
    renderer.cartoonPencil = 0;
    setCapturing(true);
    try {
        window.py2dmolCartoon.render(renderer, nullCtx(w, h), w, h, colors);
        // READ THE PROBES HERE, inside the try. A return expression is
        // evaluated before `finally` runs, and `finally` puts every hook back
        // where it found it - so a caller reading renderer._posProbe afterwards
        // gets the value from BEFORE the capture, which is undefined. The drawn
        // positions were silently never collected, appPos stayed null, and the
        // per-frame re-projection returned immediately: the selection halo and
        // the sequence highlight kept whatever screen coordinates the last 2D
        // render had left, and drifted the moment the model turned.
        // ...and no capZoom: the zoom is inside the half-span the view span
        // multiplier is built from, so recording it here and dividing it out
        // at draw time would apply it twice.
        return { prims: renderer._primProbe || [], ribCap: useRibCap ? _gpuRibCap : null, scale: renderer._viewScale,
            pos: renderer._posProbe, trace: renderer._traceProbe };
    } finally {
        renderer._gpuRibCollector = null;
        if (typeof window !== 'undefined') {
            window.__captureMs = (window.__captureMs || 0) + (performance.now() - capT0);
        }
        setCapturing(false);
        renderer._noFoldCuts = keep.noFoldCuts;
        renderer._noViewCull = keep.noViewCull;
        renderer._frameProbe = keep.frameProbe;
        renderer._probeOnly = keep.probeOnly;
        renderer._primProbe = keep.primProbe;
        renderer._traceProbe = keep.traceProbe;
        renderer._posProbe = keep.posProbe;
        renderer.cartoonPencil = keep.pencil;
        renderer.viewerState.zoom = keep.zoom;
        renderer.cartoonThickness = keep.thick;
        renderer._thickAsAsked = undefined;
        renderer.cartoonHelixThRel = keep.hxRel;
        renderer.clipNear = keep.clipNear;
        renderer.clipFar = keep.clipFar;
    }
}

// Force the next render to rebuild. The app calls this when something changed
// that the signature cannot see - a style object replaced wholesale, a new
// structure loaded under the same name.
/**
 * A MESH, AS A VALUE.
 *
 * What a build produces is not one thing: two buffers, the instance count and
 * the depth range, the outline's count, whether every face can be repainted
 * from the palette, the drawn positions everything on top of the canvas is
 * re-projected from, the scene's radius, and the SIZE of the visibility
 * texture - which is per structure, and shrinks. Holding a mesh so it can be
 * put back means holding all of that, and the first version of this held most
 * of it: the visibility texture was left at whatever size the last BUILD chose,
 * so restoring a bigger mesh had every residue past the smaller one's end read
 * as hidden. Its fills vanished and its outline stayed - which is exactly what
 * it looked like.
 *
 * So the mesh is a value now and there is one function that installs one.
 * Build and restore both go through it, and a piece that is not in `capture`
 * cannot be forgotten by one path and not the other: there is only one path.
 */
function captureMesh(sig) {
    const hasFill = !!(lastFill || (gl && buf3 && lastFillBytes > 0));
    if (!sig || !resident || !hasFill) return null;
    const hasEdges = edgeCount > 0 && !!(lastEdges || (gl && bufInk && lastEdgeBytes > 0));
    return {
        sig,
        fill: lastFill,
        edges: lastEdges,
        hasEdges,
        fillBytes: lastFillBytes,
        edgeBytes: lastEdgeBytes,
        owner: appOwner,
        edgeCount,
        resident,
        pal: appPalComplete,
        pos: appPos,
        stdDev: sceneStdDev,
        nBase: (resMap && resMap.nBase) || 0,
        scMap: (resMap && resMap.sidechainMap) || null,
        // 🔴 AND THE OUTLINE'S PROVENANCE AND LAYOUT, which are as much part of
        // a mesh as its buffers. `edSrc` is what refreshEdgesFromStations
        // rebuilds every edge row from, and the part spans are where each
        // group's rows landed in them. Neither was kept, so a restored mesh got
        // its own edge BUFFER back and then had it rewritten from the PREVIOUS
        // mesh's provenance - measured on _traj_3ptb.pdb by playing forward and
        // scrolling back to frame 0: the outline came back with 7,684 grey
        // pixels where the same frame drawn forward has 9,442, a fifth of it
        // simply missing.
        edSrc: residentEdges ? residentEdges.edSrc : null,
        edgeRich: edgeRichPreset,
        spans: residentPartSpans,
        // ...and WHICH ORDER those spans are in, which is as much part of a
        // mesh as the spans themselves: ribbon, side chains, other when the
        // table covers the side chains, and ribbon, other, side chains when it
        // does not. Left behind, a restored mesh is read with the LAST built
        // mesh's layout - the same shape of fault as the `edSrc` note above -
        // and refreshSticksFrom then measures the station coverage against the
        // wrong parts and refuses, which is a rebuild on every step.
        stationedSide: residentStationedSide,
        // a SNAPSHOT: the arrays without the GL handles - see stationsSnapshot
        residentStations: stationsSnapshot(residentStations),
        hasContacts: residentHasContacts,
        pluginKey: residentPluginKey,
        glFillBuf: (gl && buf3 && hasFill) ? buf3 : null,
        glEdgeBuf: (gl && bufInk && hasEdges) ? bufInk : null,
        glPalTex: (gl && palTex) ? palTex : null,
        glPalW: palW,
        glPalH: palH,
        glPalSig: appPalSig,
        glVisTex: (gl && visTex) ? visTex : null,
        glVisW: visW,
        glVisH: visH,
        glVisData: visData,
        glVisStamp: visStamp,
        glVisStateStamp: visStateStamp,
        srCache,
        srKey,
        bytes: lastFillBytes + lastEdgeBytes,
    };
}

function restoreMeshGL(m, hasEdges, skipUnsharedRelease) {
    const reuseFill = isLiveGL(m.glFillBuf);
    const reuseEdge = !hasEdges || isLiveGL(m.glEdgeBuf);
    if (reuseFill && reuseEdge) {
        const keepPal = isLiveGL(m.glPalTex) ? m.glPalTex : null;
        const keepVis = !!(isLiveGL(m.glVisTex) && m.glVisData
            && m.glVisW > 0 && m.glVisH > 0);
        const visHandle = keepVis ? m.glVisTex : null;
        if (!skipUnsharedRelease) {
            releaseUnsharedLiveGL(m.glFillBuf, hasEdges ? m.glEdgeBuf : null, keepPal, visHandle);
        }
        buf3 = m.glFillBuf;
        bufInk = hasEdges ? m.glEdgeBuf : null;
        palTex = keepPal;
        palW = keepPal ? m.glPalW : 0;
        palH = keepPal ? m.glPalH : 0;
        appPalSig = keepPal ? (m.glPalSig || '') : '';
        visTex = visHandle;
        visW = keepVis ? m.glVisW : 0;
        visH = keepVis ? m.glVisH : 0;
        visData = keepVis ? m.glVisData : null;
        visStamp = keepVis ? (m.glVisStamp || '') : '';
        visStateStamp = keepVis ? (m.glVisStateStamp || '') : '';
        return true;
    }
    if (!m.fill || (hasEdges && !m.edges)) return false;
    if (!buf3 || isCachedHandle('glFillBuf', buf3)) buf3 = trackGL(gl.createBuffer());
    if (hasEdges && (!bufInk || isCachedHandle('glEdgeBuf', bufInk))) bufInk = trackGL(gl.createBuffer());
    if (palTex && isCachedHandle('glPalTex', palTex)) palTex = null;
    palW = 0; palH = 0; appPalSig = '';
    if (visTex && isCachedHandle('glVisTex', visTex)) visTex = null;
    visW = 0; visH = 0; visData = null; visStamp = ''; visStateStamp = '';
    gl.bindBuffer(gl.ARRAY_BUFFER, buf3);
    gl.bufferData(gl.ARRAY_BUFFER, m.fill, gl.STATIC_DRAW);
    if (hasEdges && bufInk) {
        gl.bindBuffer(gl.ARRAY_BUFFER, bufInk);
        gl.bufferData(gl.ARRAY_BUFFER, m.edges, gl.STATIC_DRAW);
    }
    if (m._inMeshCache) adjustMeshEntryRefs(m, -1);
    m.glFillBuf = buf3;
    m.glEdgeBuf = hasEdges ? bufInk : null;
    m.glPalTex = null; m.glPalW = 0; m.glPalH = 0; m.glPalSig = '';
    m.glVisTex = null; m.glVisW = 0; m.glVisH = 0; m.glVisData = null; m.glVisStamp = '';
    if (m._inMeshCache) adjustMeshEntryRefs(m, 1);
    return true;
}

function activateMesh(m, skipUnsharedRelease) {
    if (!m || !gl) return false;
    const hasEdges = !!(m.hasEdges || m.edges);
    if (!restoreMeshGL(m, hasEdges, skipUnsharedRelease)) return false;
    edgeCount = hasEdges ? m.edgeCount : 0;
    // ...and the two things the edge refresh reads, which travel with the mesh
    // they describe. See the note in captureMesh.
    residentEdges = (hasEdges && m.edges && m.edSrc) ? { ed: m.edges, edSrc: m.edSrc } : null;
    edgeRichPreset = !!m.edgeRich;
    residentPartSpans = m.spans || [];
    residentStationedSide = !!m.stationedSide;
    // 🔴 ALWAYS, AND FROM DATA. This assigned the cached table only when there
    // was one - so a mesh cached without a table left the OUTGOING table in
    // place beside it - and assigned it by reference, handles and all.
    if (residentStations || m.residentStations) activateStations(m.residentStations);
    residentHasContacts = !!m.hasContacts;
    residentPluginKey = m.pluginKey || '';
    resident = m.resident;
    appPalComplete = m.pal;
    appPos = m.pos;
    setStdDev(m.stdDev);
    // THE TWO THINGS SIZED BY THE STRUCTURE, not by the view: the residue map
    // a side-chain face is traced back through, and the visibility texture a
    // face is tested against. Both are per mesh and both shrink.
    const rm = m._resMap || (m._resMap = { nBase: m.nBase, sidechainMap: m.scMap });
    setResidueMap(rm);
    if (!visTex) ensureVisTexture(m.nBase || 1);
    lastFill = m.fill;
    lastEdges = m.edges;
    lastFillBytes = m.fillBytes || (m.fill ? m.fill.byteLength : 0);
    lastEdgeBytes = m.edgeBytes || (m.edges ? m.edges.byteLength : 0);
    srCache = m.srCache || null;
    srKey = m.srKey || '';
    return true;
}

function collectLiveOwners() {
    const owners = new Set();
    if (typeof window === 'undefined' || !window.py2dmol_viewers) return owners;
    for (const v of Object.values(window.py2dmol_viewers)) {
        const r = v && v.renderer;
        if (r && (!r.canvas || r.canvas.isConnected !== false)) owners.add(r);
    }
    return owners;
}

function evictMeshCache(protectedSig) {
    if (meshCacheMaxEntries <= 0 || meshCacheMaxBytes <= 0) {
        clearCacheEntries();
        return;
    }
    if (meshCache.size <= meshCacheMaxEntries && meshCacheBytesTotal <= meshCacheMaxBytes) return;
    const capEntries = effectiveMeshCacheMaxEntries();
    if (meshCache.size <= capEntries && meshCacheBytesTotal <= meshCacheMaxBytes) return;
    let liveOwners = null;
    const dropEntry = (k, e) => {
        meshCacheDelete(k);
        if (spareMesh === e) spareMesh = null;
        freeMeshGL(e);
    };
    // Pass 1: evict detached or superseded entries before touching active viewers' live meshes.
    for (const [k, e] of meshCache.entries()) {
        if (meshCache.size <= capEntries && meshCacheBytesTotal <= meshCacheMaxBytes) break;
        if (k === protectedSig || k === appSig) continue;
        if (!liveOwners) liveOwners = collectLiveOwners();
        const owner = e && e.owner;
        if (!(owner && liveOwners.has(owner) && owner._lastGpuSig === k)) dropEntry(k, e);
    }
    // Pass 2: enforce budget strictly by oldest LRU if active owners alone exceed caps.
    for (const [k, e] of meshCache.entries()) {
        if (meshCache.size <= capEntries && meshCacheBytesTotal <= meshCacheMaxBytes) break;
        if (k === protectedSig || k === appSig) continue;
        dropEntry(k, e);
    }
}

/**
 * THE SPARE SLOT: one mesh, exchanged rather than read.
 *
 * Alternating between two pictures is what an eye is for, so the mesh coming
 * out swaps places with the one going in - a slot that is only ever read
 * leaves every second toggle rebuilding.
 */
function keepMesh(sig, protectedSig) {
    if (appResized || meshCacheMaxEntries <= 0 || meshCacheMaxBytes <= 0) {
        spareMesh = null;
        return;
    }
    if (activeCacheEntry && activeCacheEntry.sig === sig && activeCacheEntry._inMeshCache
        && activeCacheEntry.glFillBuf === buf3 && activeCacheEntry.glEdgeBuf === bufInk
        && activeCacheEntry.glPalTex === palTex && activeCacheEntry.glVisTex === visTex) {
        spareMesh = activeCacheEntry;
        if (typeof window !== 'undefined') {
            window.__spareMesh = activeCacheEntry._spareMeta
                || (activeCacheEntry._spareMeta = { sig: activeCacheEntry.sig, bytes: activeCacheEntry.bytes });
        }
        return;
    }
    const m = captureMesh(sig);
    if (!m || m.bytes > meshCacheMaxBytes) {
        spareMesh = null;
        return;
    }
    if (meshCache.has(sig)) {
        const prev = meshCache.get(sig);
        if (prev !== m) freeMeshGL(prev);
        meshCacheDelete(sig);
    }
    spareMesh = m;
    meshCacheSet(sig, m);
    evictMeshCache(protectedSig);
    if (typeof window !== 'undefined') {
        window.__spareMesh = spareMesh
            ? (spareMesh._spareMeta || (spareMesh._spareMeta = { sig: spareMesh.sig, bytes: spareMesh.bytes }))
            : null;
    }
}

function restoreMesh(sig) {
    let m = (spareMesh && spareMesh.sig === sig) ? spareMesh : null;
    if (!m && meshCache.has(sig)) {
        m = meshCache.get(sig);
    }
    if (!m) return false;
    // 🔴 A MESH CACHED BEFORE THE TABLE EXISTED IS NOT A RESTORE - IT IS THE
    // TABLE THROWN AWAY. activateStations(null) clears the live one and puts
    // nothing back, so returning to a value whose mesh was cached while the
    // station path was off leaves the next change with no table at all, and
    // that change rebuilds. A slider's OWN DEFAULT is always such a value: the
    // page built its mesh at load, long before anything asked for a table, so
    // sliding back to where the handle started threw the table away and the
    // next move paid a full rebuild.
    //
    // Refusing the restore costs one rebuild, which is what was being paid
    // anyway, and it is the last one: the build that follows installs a table
    // and the mesh kept under that signature carries it, so the second visit
    // to the same value is free. Only when there IS a live table to lose -
    // with none, a restore takes nothing away and the ordinary decline
    // handles it.
    if (stationDraw && residentStations && !m.residentStations) return false;
    const capEntries = effectiveMeshCacheMaxEntries();
    const canKeepInPlace = !!(!appResized && meshCache.has(sig)
        && meshCache.size < capEntries && meshCacheBytesTotal <= meshCacheMaxBytes);
    if (canKeepInPlace) {
        const outReady = !!(activeCacheEntry && activeCacheEntry._inMeshCache
            && activeCacheEntry.glFillBuf === buf3 && activeCacheEntry.glEdgeBuf === bufInk
            && activeCacheEntry.glPalTex === palTex && activeCacheEntry.glVisTex === visTex);
        if (!outReady && appSig && appSig !== sig) keepMesh(appSig, sig);
        spareMesh = m;
        const ok = activateMesh(m, outReady);
        activeCacheEntry = (ok && m._inMeshCache) ? m : null;
        if (!ok) spareMesh = null;
        return ok;
    }
    // Remove `sig` before `keepMesh(appSig, sig)` so the newly active resident
    // mesh does not occupy a cache slot during cyclic K+1 viewer switching.
    if (meshCache.has(sig)) meshCacheDelete(sig);
    // 🔴 AND IT DOES NOT CARRY THE STATION TABLE. The slot holds a mesh -
    // fills, edges, centroids, the residue map - and on the station path the
    // ribbon's GEOMETRY is not in any of those: it is in the station textures,
    // which describe whatever frame was drawn last. So a restore is only half
    // the picture, and the caller must not let it claim the signature until
    // the other half has been written. See the note at the call site.
    keepMesh(appSig, sig);         // the exchange
    const ok = activateMesh(m, false);
    activeCacheEntry = null;
    spareMesh = ok ? m : null;
    return ok;
}

function releaseOwner(renderer) {
    liveOwnersCached = -1;
    if (!renderer) return;
    if (appOwner === renderer || (activeCacheEntry && activeCacheEntry.owner === renderer)) {
        activeCacheEntry = null;
    }
    if (tubeOwner === renderer || (activeTubeEntry && activeTubeEntry.owner === renderer)) {
        activeTubeEntry = null;
    }
    for (const [k, e] of [...meshCache.entries()]) {
        if (e && e.owner === renderer) {
            meshCacheDelete(k);
            if (spareMesh === e) spareMesh = null;
            freeMeshGL(e);
        }
    }
    if (spareMesh && spareMesh.owner === renderer) {
        freeMeshGL(spareMesh);
        spareMesh = null;
    }
    for (const [k, e] of [...tubeCache.entries()]) {
        if (e && e.owner === renderer) {
            tubeCacheDelete(k);
            if (spareTube === e) spareTube = null;
            freeTubeGL(e);
        }
    }
    if (spareTube && spareTube.owner === renderer) {
        freeTubeGL(spareTube);
        spareTube = null;
    }
    if (tubeOwner === renderer) {
        if (bufTube && !isCachedTubeHandle('glTubeBuf', bufTube)) dropGLBuf(bufTube);
        bufTube = gl ? trackGL(gl.createBuffer()) : null;
        tubeOwner = null;
        tubeSig = null;
        tubeLive = null;
        tubeCount = 0;
    }
    if (appOwner === renderer) {
        releaseUnsharedLiveGL(null, null, null, null);
        buf3 = null; bufInk = null;
        palTex = null; palW = 0; palH = 0; appPalSig = '';
        visTex = null; visW = 0; visH = 0; visData = null; visStamp = ''; visStateStamp = '';
        edgeCount = 0;
        clearResident();
        setAppState(null);
        lastFill = null; lastEdges = null;
        lastFillBytes = 0; lastEdgeBytes = 0;
    }
    if (lastRenderOwner === renderer) lastRenderOwner = null;
    if (directOwner === renderer) releaseDirect();
    leaveViewportOverlay(renderer);
    leaveDirectGroup(renderer);
}

function invalidate() {
    setAppState(null); appColourKey = ''; appPalComplete = true; appPalSig = '';
    tubeSig = null; tubeTriKey = null;
    clearMeshCache();
    clearTubeCache();
    lastFill = null; lastEdges = null;
    ribbonPart = null;
    otherPart = null;
    clearResident();
}

// THE TWO NUMBERS THAT FRAME THE VIEW, read the way the 2D renderer reads
// them (core/mol.js: the scale block, and _computeViewCentre). Orient writes
// both; a pan writes the centre. The fallbacks are the renderer's own.
function viewSpanOf(renderer, canFast) {
    if (canFast && !renderer.shownObjects && !(renderer.overlayState && renderer.overlayState.enabled)
        && renderer._gpuFastSpan) {
        const fs = renderer._gpuFastSpan;
        const o = renderer.objectsData && renderer.objectsData[renderer.currentObjectName];
        const vs = renderer.viewerState;
        const c = vs && vs.center;
        if (fs.o === o && fs.vsCenter === c && fs.maxExtent === (o && o.maxExtent)
            && fs.zoom === (vs && vs.zoom) && fs.ortho === (vs && vs.ortho)
            && fs.extent === (vs && vs.extent) && fs.extAsp === (vs && vs.extentAspect)
            && (!c || (fs.cx === c.x && fs.cy === c.y && fs.cz === c.z))) {
            return fs.res;
        }
    }
    const o = (renderer.drawnStats && renderer.drawnStats())
        || (renderer.objectsData && renderer.objectsData[renderer.currentObjectName]);
    let c = renderer.viewerState.center;
    if (!c && renderer._computeViewCentre) c = renderer._computeViewCentre(o);
    const fallbackExtent = (renderer.viewerState && renderer.viewerState.extent > 0)
        ? renderer.viewerState.extent
        : ((o && o.maxExtent > 0) ? o.maxExtent : 30.0);
    const half = renderer._viewHalfSpan
        ? renderer._viewHalfSpan(o)
        : { x: fallbackExtent, y: fallbackExtent };
    const res = { centre: c ? [c.x, c.y, c.z] : [0, 0, 0], half };
    if (canFast && !renderer.shownObjects && !(renderer.overlayState && renderer.overlayState.enabled)) {
        const rawO = renderer.objectsData && renderer.objectsData[renderer.currentObjectName];
        const vs = renderer.viewerState;
        const vc = vs && vs.center;
        renderer._gpuFastSpan = {
            o: rawO,
            vsCenter: vc,
            cx: vc ? vc.x : 0, cy: vc ? vc.y : 0, cz: vc ? vc.z : 0,
            maxExtent: rawO && rawO.maxExtent,
            zoom: vs && vs.zoom, ortho: vs && vs.ortho,
            extent: vs && vs.extent, extAsp: vs && vs.extentAspect,
            res,
        };
    }
    return res;
}

/**
 * What a view span fits to, up to the padding: `min(w / 2hx, h / 2hy)`.
 *
 * A ratio of two of these IS the ratio of the scales they ask for, so the
 * view-span multiplier below is one division. It used to be the extents' ratio
 * times a separate term for the shape times a third for the zoom - three ways
 * for a cached mesh to be drawn at the wrong size, and two of them were.
 */
function spanFit(displayWidth, displayHeight, half) {
    const hx = (half && half.x > 0) ? half.x : 1;
    const hy = (half && half.y > 0) ? half.y : 1;
    return Math.min(displayWidth / (hx * 2), displayHeight / (hy * 2));
}

// THE SAME PROJECTION THE 2D TAIL DOES, from the captured model-space drawn
// positions. Display pixels, because that is the space every consumer of
// screenX/screenY works in.
function captureAppProjection(renderer, dw, dh) {
    if (!appPos || !appPos.length) return null;
    const R = currentRot();
    let buf = renderer._appPickBuf;
    if (!buf) {
        buf = {
            appPos,
            rot: [[0, 0, 0], [0, 0, 0], [0, 0, 0]],
            viewShift: [0, 0, 0],
            persp: false,
            fl: 0,
            sc: 1,
            dw: 0,
            dh: 0,
        };
        renderer._appPickBuf = buf;
    }
    buf.appPos = appPos;
    const br = buf.rot;
    const b0 = br[0], b1 = br[1], b2 = br[2];
    const r0 = R[0], r1 = R[1], r2 = R[2];
    b0[0] = r0[0]; b0[1] = r0[1]; b0[2] = r0[2];
    b1[0] = r1[0]; b1[1] = r1[1]; b1[2] = r1[2];
    b2[0] = r2[0]; b2[1] = r2[1]; b2[2] = r2[2];
    buf.viewShift[0] = viewShift[0];
    buf.viewShift[1] = viewShift[1];
    buf.viewShift[2] = viewShift[2];
    buf.persp = isPersp();
    buf.fl = focalLength();
    buf.sc = drawScale() / pixelRatio;
    buf.dw = dw;
    buf.dh = dh;
    return buf;
}

function projectPositions(renderer, dw, dh, snap, onlySet) {
    const n = renderer.coords ? renderer.coords.length : 0;
    const src = snap ? snap.appPos : appPos;
    if (!src || !renderer.screenX || renderer.screenX.length < n) return false;
    const R = snap ? snap.rot : currentRot();
    const persp = snap ? snap.persp : isPersp();
    const fl = snap ? snap.fl : focalLength();
    // EXACTLY WHAT THE FILLS ARE DRAWN AT, in display pixels: the mesh's scale
    // carries the zoom and the view span it was captured under, and drawScale
    // divides both out and applies the live ones. A halo that used a different
    // scale from the picture it sits on is a halo in the wrong place.
    const sc = snap ? snap.sc : (drawScale() / pixelRatio);
    const outW = snap ? snap.dw : dw;
    const outH = snap ? snap.dh : dh;
    const vs = snap ? snap.viewShift : viewShift;
    const cx = outW / 2;
    const cy = outH / 2;
    renderer.screenFrameId++;
    const fid = renderer.screenFrameId;
    const mask = renderer.visiblePositions;
    const marked = renderer.selectionInk ? renderer.selectionInk() : renderer.residueSelection;
    const shown = (i) => !mask || (mask.has ? mask.has(i) : !!mask[i])
        || !!(marked && marked.has(i));
    const lw = (renderer.lineWidth || 3.0) * sc;
    const projectOne = (i) => {
        const o = i * 3;
        if (o + 2 >= src.length || !(src[o] === src[o])) {
            renderer.screenValid[i] = 0;
            return;
        }
        if (!shown(i)) { renderer.screenValid[i] = 0; return; }
        const x = src[o] + vs[0];
        const y = src[o + 1] + vs[1];
        const z = src[o + 2] + vs[2];
        const vx = R[0][0] * x + R[0][1] * y + R[0][2] * z;
        const vy = R[1][0] * x + R[1][1] * y + R[1][2] * z;
        const vz = R[2][0] * x + R[2][1] * y + R[2][2] * z;
        let pe = 1;
        if (persp) {
            const dz = fl - vz;
            if (dz <= 0.1) { renderer.screenValid[i] = 0; return; }
            pe = fl / dz;
        }
        renderer.screenX[i] = cx + vx * sc * pe;
        renderer.screenY[i] = cy - vy * sc * pe;
        const rr = renderer._positionRadiiPx
            ? renderer._positionRadiiPx(i, lw, 0.5, pe, sc) : null;
        renderer.screenRadius[i] = rr ? rr.pick : Math.max(2, lw * 0.25 * pe);
        if (rr && renderer.screenDrawRadius) renderer.screenDrawRadius[i] = rr.drawn;
        renderer.screenValid[i] = fid;
    };
    if (onlySet && onlySet.size) {
        projectMarkCalls++;
        for (const i of onlySet) {
            if (i >= 0 && i < n) projectOne(i);
        }
        return true;
    }
    projectCalls++;
    for (let i = 0; i < n; i++) projectOne(i);
    renderer._pickIdx = null;
    if (renderer._appPickPending === snap) renderer._appPickPending = null;
    return true;
}

function projectPending(renderer, snap, onlySet) {
    if (!renderer || !snap) return false;
    return projectPositions(renderer, snap.dw, snap.dh, snap, onlySet);
}

/* The entry itself. Returns true if it drew, false if the caller should fall
 * back to the 2D path - which it must be able to do, because WebGL2 can be
 * absent, the context can be lost, and a shader can fail to link on a driver
 * nobody has tested.
 */
// WHETHER THE PALETTE CHANGED. This used to be a full digest - every colour
// hashed, every frame - on the reasoning that "the app keeps ONE colours array
// and recomputes it in place, so the reference never moves".
//
// That reasoning was wrong about core/mol.js. `this.colors` is only ever
// ASSIGNED, always a fresh array out of _calculateSegmentColors or
// _calculatePlddtColors, and there is no in-place colour edit anywhere in the
// file. So the pointer DOES move whenever the contents change, and identity
// answers the question exactly - which the line below already half-relied on,
// testing `colors !== appColors` beside the digest.
//
// Measured at 320,000 positions the digest was 10.3 ms of a ~20 ms frame,
// walking 300,000 colour objects to conclude that none of them had changed.
// See tubeKeyOf, which makes the same argument at greater length.

// HOW BIG THE DRAWING BUFFER MAY BE, and whether it came out that big.
//
// A canvas larger than the driver's limit does not fail: the drawing buffer is
// CLAMPED and canvas.width goes on reporting what was asked for, so the blit
// would silently scale a small picture up. A 1200 dpi export of a wide viewport
// asks for 16,000 px; a laptop's limit is often 8,192 or 16,384. Where it does
// not fit, this says so and the 2D path draws the export instead - which is
// what it did for every export before this.
function bufferFits(w, h) {
    if (!gl) return true;                 // nothing made yet; the caller inits
    return gl.drawingBufferWidth >= w && gl.drawingBufferHeight >= h;
}

function createAppCanvas(w, h, compose, forceVO, renderer, ctx) {
    const cv = document.createElement('canvas');
    if (typeof window !== 'undefined' && typeof document !== 'undefined') {
        let useVO = !!(viewportOverlayOn || forceVO);
        if (!useVO && !compose && directWant && directHolds <= 0 && !directGroup
            && window.py2dmol_viewers) {
            let gpuCount = 0;
            for (const k in window.py2dmol_viewers) {
                const r = window.py2dmol_viewers[k] && window.py2dmol_viewers[k].renderer;
                if (r && r.useGPU !== false && !r._disposed) {
                    if (++gpuCount >= 2) { useVO = true; break; }
                }
            }
        }
        if (useVO) {
            const de = (!forceVO && document.documentElement) ? document.documentElement : null;
            const vwCss = Math.max(1, (de && de.clientWidth) || window.innerWidth || 1);
            const vhCss = Math.max(1, (de && de.clientHeight) || window.innerHeight || 1);
            const dpr = window.devicePixelRatio || 1;
            const scaleMul = softwareGL ? Math.min(1, 1.0 / Math.max(1, dpr)) : 1;
            cv.width = Math.max(1, Math.round(vwCss * dpr * scaleMul));
            cv.height = Math.max(1, Math.round(vhCss * dpr * scaleMul));
        } else if (w > 0 && h > 0) {
            // Single direct-present viewer uses exact canvas size w x h immediately so ANGLE doesn't resize the GL swapchain on frame 0.
            if (renderer && ctx && canPresent(renderer, ctx, compose)) {
                cv.width = w;
                cv.height = h;
            } else {
                cv.width = bucketDim(w);
                cv.height = bucketDim(h);
            }
        }
    }
    cv.addEventListener('webglcontextlost', (e) => {
        e.preventDefault();
        if (cv !== appCv) return;
        releaseViewportOverlay();
        if (appCv && appCv.parentNode) appCv.parentNode.removeChild(appCv);
        directShown = false; directGeom = '';
        appCv = null; setAppState(null); tubeSig = null; clearResident(); clearGL();
    });
    return cv;
}

function prewarmVO() {
    if (gl || !available() || !directWant || directHolds > 0 || directGroup) return false;
    if (!appCv) appCv = createAppCanvas(0, 0, null, true);
    return initGL(appCv);
}

function ensureAppCanvasAndGL(renderer, ctx, w, h, compose) {
    if (!appCv) appCv = createAppCanvas(w, h, compose, false, renderer, ctx);
    if (gl) return true;
    if (!initGL(appCv)) return false;
    return true;
}

function checkDeferredSoftwareGL(renderer, ctx, w, h, compose) {
    if (softwareGLChecked || !gl || !renderer || !renderer._glColdRendered) return null;
    detectSoftwareGL(gl);
    if (softwareGL && !swAaDropped) {
        swAaDropped = true;
        try {
            const ext = gl.getExtension('WEBGL_lose_context');
            if (ext) ext.loseContext();
        } catch (_) {}
        if (appCv && appCv.parentNode) appCv.parentNode.removeChild(appCv);
        clearGL();
        appCv = createAppCanvas(w, h, compose, false, renderer, ctx);
        const nextInfo = prepareRenderTarget(renderer, ctx, w, h, compose);
        if (!nextInfo) return false;
        if (!initGL(appCv, { antialias: false })) {
            availCache = false;
            return false;
        }
        return nextInfo;
    }
    return null;
}

function makePalSourceFn(renderer) {
    if (renderer._gpuPalFn) return renderer._gpuPalFn;
    const fn = () => {
        const C = window.py2dmolCartoon;
        const live = (C && C.resolveSegmentColors)
            ? C.resolveSegmentColors(renderer, appColors) : null;
        return live || appColors;
    };
    renderer._gpuPalFn = fn;
    return fn;
}

function hasActivePlugin(r) {
    if (typeof window === 'undefined') return false;
    const P = window.py2dmolPlugins;
    if (!P) return false;
    if (P.list) return P.list.length > 0;
    return !!(P.key && P.key(r));
}

function fastMatchGpuSnap(r, w, h, colors) {
    const s = r._gpuFastSnap;
    if (!s || stationDraw) return null;
    if (hasActivePlugin(r)) return null;
    if (r.shownObjects != null || (r.overlayState && r.overlayState.enabled)
        || (r.multiState && r.multiState.enabled)) return null;
    if (s.w !== w || s.h !== h || s.objName !== r.currentObjectName) return null;
    const objs = r.objectsData;
    const o = objs && objs[r.currentObjectName];
    if (s.o !== o || s.frame !== r.currentFrame) return null;
    if (o && (o.color || o.sse || o.pairs || (o.contacts && o.contacts.length > 0))) return null;
    const fi = r.currentFrame >= 0 ? r.currentFrame : 0;
    const fr = o && o.frames && o.frames[fi];
    if (s.frObj !== fr || (fr && fr.color)) return null;
    const co = r.coords;
    const coLen = co ? co.length : 0;
    if (s.coords !== co || s.coordsLen !== coLen) return null;
    if (coLen > 0) {
        const p0 = co[0];
        const pm = co[coLen >> 1];
        const pe = co[coLen - 1];
        if (s.p0 !== p0 || s.pm !== pm || s.pe !== pe) return null;
        if (p0 && (p0.x !== s.p0x || p0.y !== s.p0y || p0.z !== s.p0z)) return null;
        if (pm && (pm.x !== s.pmx || pm.y !== s.pmy || pm.z !== s.pmz)) return null;
        if (pe && (pe.x !== s.pex || pe.y !== s.pey || pe.z !== s.pez)) return null;
    }
    const segLen = r.segmentIndices ? r.segmentIndices.length : -1;
    if (s.segLen !== segLen) return null;
    const vp = r.visiblePositions;
    if (s.visPos !== vp || s.visPosSize !== (vp ? vp.size : -1)) return null;
    const scSize = r.sidechainMap ? r.sidechainMap.size : 0;
    if (s.scMap !== r.sidechainMap || s.scSize !== scSize) return null;
    const shownSc = r.shownSidechainSet ? r.shownSidechainSet() : null;
    if (s.shownSc !== shownSc || s.shownScSize !== (shownSc ? shownSc.size : -1)) return null;
    const bb = r.backboneHiddenSet ? r.backboneHiddenSet() : (o && o.hiddenBackbone);
    if (s.bb !== bb || s.bbSize !== (bb ? bb.size : -1)) return null;
    const vs = r.viewerState;
    if (s.zoom !== (vs && vs.zoom) || s.ortho !== (vs && vs.ortho)
        || s.vsExtent !== (vs && vs.extent) || s.extAsp !== (vs && vs.extentAspect)
        || s.maxExtent !== (o && o.maxExtent)) return null;
    if (s.lineWidth !== r.lineWidth || s.thick !== r.cartoonThickness
        || s.flat !== r.cartoonSheetFlat || s.detail !== r.cartoonDetail
        || s.arrows !== r.cartoonArrows || s.rich !== r.cartoonRichardson
        || s.cstyle !== r.cartoonStyle || s.row !== r.relativeOutlineWidth
        || s.omode !== r.outlineMode || s.naSmooth !== r.naSmooth
        || s.plates !== r.cartoonBasePlates || s.showSticks !== r.showSticks
        || s.contactWidth !== r.contactWidth || s.exportPx !== r._exportPxScale) return null;
    const wantInk = (r.relativeOutlineWidth || 0) > 0 && r.outlineMode !== 'none';
    const hasResEd = !!(residentEdges && residentEdges.ed && residentEdges.ed.length);
    if (s.wantInk !== wantInk || (!wantInk && s.sigHasEdge !== hasResEd)) return null;
    if (s.oBases !== (o && o.bases) || s.oBasesSize !== (o && o.bases ? o.bases.size : -1)) return null;
    if (s.oElems !== (o && o.elements) || s.oElemsSize !== (o && o.elements ? o.elements.size : -1)) return null;
    if (s.colors !== colors || s.halvesLen !== (colors && colors.halves ? colors.halves.length : 0)) return null;
    if (s.colorMode !== r.colorMode || s.ssPalette !== r.ssPalette) return null;
    const effMode = r._getEffectiveColorMode ? r._getEffectiveColorMode() : (r.colorMode || '');
    if (s.effMode !== effMode) return null;
    return s;
}

function recordGpuSnap(r, w, h, colors, sigBody, sig, palSig, colourKey, modelCenter) {
    if (stationDraw) return;
    if (hasActivePlugin(r)) return;
    if (r.shownObjects != null || (r.overlayState && r.overlayState.enabled)
        || (r.multiState && r.multiState.enabled)) return;
    const o = r.objectsData && r.objectsData[r.currentObjectName];
    if (o && (o.color || o.sse || o.pairs || (o.contacts && o.contacts.length > 0))) return;
    const fi = r.currentFrame >= 0 ? r.currentFrame : 0;
    const fr = o && o.frames && o.frames[fi];
    if (fr && fr.color) return;
    const co = r.coords;
    const coLen = co ? co.length : 0;
    const p0 = coLen > 0 ? co[0] : null;
    const pm = coLen > 0 ? co[coLen >> 1] : null;
    const pe = coLen > 0 ? co[coLen - 1] : null;
    const vp = r.visiblePositions;
    const shownSc = r.shownSidechainSet ? r.shownSidechainSet() : null;
    const bb = r.backboneHiddenSet ? r.backboneHiddenSet() : (o && o.hiddenBackbone);
    const vs = r.viewerState;
    const wantInk = (r.relativeOutlineWidth || 0) > 0 && r.outlineMode !== 'none';
    const hasResEd = !!(residentEdges && residentEdges.ed && residentEdges.ed.length);
    const mc = [modelCenter[0], modelCenter[1], modelCenter[2]];
    let resMapObj = r._gpuResMap;
    if (!resMapObj) resMapObj = (r._gpuResMap = { nBase: coLen, sidechainMap: r.sidechainMap || null });
    else { resMapObj.nBase = coLen; resMapObj.sidechainMap = r.sidechainMap || null; }
    r._gpuFastSnap = {
        w, h,
        objName: r.currentObjectName, o,
        frame: r.currentFrame, frObj: fr,
        coords: co, coordsLen: coLen,
        p0, pm, pe,
        p0x: p0 ? p0.x : 0, p0y: p0 ? p0.y : 0, p0z: p0 ? p0.z : 0,
        pmx: pm ? pm.x : 0, pmy: pm ? pm.y : 0, pmz: pm ? pm.z : 0,
        pex: pe ? pe.x : 0, pey: pe ? pe.y : 0, pez: pe ? pe.z : 0,
        segLen: r.segmentIndices ? r.segmentIndices.length : -1,
        visPos: vp, visPosSize: vp ? vp.size : -1,
        scMap: r.sidechainMap, scSize: r.sidechainMap ? r.sidechainMap.size : 0,
        shownSc, shownScSize: shownSc ? shownSc.size : -1,
        bb, bbSize: bb ? bb.size : -1,
        zoom: vs && vs.zoom, ortho: vs && vs.ortho,
        vsExtent: vs && vs.extent, extAsp: vs && vs.extentAspect,
        maxExtent: o && o.maxExtent,
        lineWidth: r.lineWidth, thick: r.cartoonThickness,
        flat: r.cartoonSheetFlat, detail: r.cartoonDetail,
        arrows: r.cartoonArrows, rich: r.cartoonRichardson,
        cstyle: r.cartoonStyle, row: r.relativeOutlineWidth,
        omode: r.outlineMode, naSmooth: r.naSmooth,
        plates: r.cartoonBasePlates, showSticks: r.showSticks,
        contactWidth: r.contactWidth, exportPx: r._exportPxScale,
        wantInk, sigHasEdge: wantInk || hasResEd,
        oBases: o && o.bases, oBasesSize: o && o.bases ? o.bases.size : -1,
        oElems: o && o.elements, oElemsSize: o && o.elements ? o.elements.size : -1,
        colors, halvesLen: colors && colors.halves ? colors.halves.length : 0,
        colorMode: r.colorMode, ssPalette: r.ssPalette,
        effMode: r._getEffectiveColorMode ? r._getEffectiveColorMode() : (r.colorMode || ''),
        sigBody, sig, palSig, colourKey,
        modelCenter: mc, resMap: resMapObj,
        palSourceFn: makePalSourceFn(r),
    };
}

function renderApp(renderer, ctx, displayWidth, displayHeight, colors, compose) {
    if (!window.py2dmolCartoon || typeof document === 'undefined') return false;
    // ONE PAINTER OF A COMPOSED FRAME, when the caller says so: do not clear
    // what the other one drew, share its depth range, and leave the blit to
    // whoever goes last. See composeKeepFrame.
    composeKeepFrame = !!(compose && compose.keep);
    composeZ = (compose && compose.z) || null;
    // ANY 2D CANVAS, AT ITS OWN SIZE - the screen's, or the one saveImage makes
    // for an export. An SVG context is still the 2D path's: there is no vector
    // to hand back from a raster. See appSizeFor for the rest of the argument.
    if (!ctx || !ctx.canvas || !ctx.drawImage || ctx.getSerializedSvg) return false;
    const w = ctx.canvas.width;
    const h = ctx.canvas.height;
    if (!(w > 0 && h > 0)) return false;
    // 🔴 DO NOT BUILD A MESH FOR A SIZE NOBODY CHOSE.
    //
    // parts/viewport.js sets this while the container measures nothing - the
    // state index.html is in until a structure arrives, because the viewer
    // lives inside a `display: none` parent until then. The canvas size is
    // config.display.size, everything built at it is thrown away when the
    // viewer is shown, and on a large structure that is a whole mesh nobody
    // ever saw.
    //
    // DECLINING, NOT SKIPPING THE FRAME. false is the answer this path gives
    // whenever it cannot help, and the 2D renderer draws instead - so a hidden
    // container still produces pixels, which tests/render_page.py,
    // tests/embed.py and tests/colab.py depend on. What is saved is facesOf,
    // buildMeshPart and the uploads.
    //
    // An embed has no #canvasContainer to measure and is never provisional; an
    // export composes and is exempt.
    if (ctx.canvas.__viewportProvisional && !compose) return false;
    try {
        let hadGl = !!gl;
        if (!ensureAppCanvasAndGL(renderer, ctx, w, h, compose)) { availCache = false; return false; }
        let targetInfo = prepareRenderTarget(renderer, ctx, w, h, compose);
        if (!targetInfo) return false;
        const swTarget = checkDeferredSoftwareGL(renderer, ctx, w, h, compose);
        if (swTarget === false) return false;
        if (swTarget) { targetInfo = swTarget; hadGl = false; }
        syncDirectGroupSurface(renderer, targetInfo);
        if (!hadGl) setAppState(null);
        // ...and the SPARE IS DROPPED, because it holds a mesh captured on the
        // old canvas and the slot is found by SIGNATURE. Come back to a
        // signature that was current before the resize - clear a contact, hide
        // an object and show it again - and the restore hands back that mesh,
        // and the frame drawn from it is not this canvas's frame. Measured
        // through tests/embed.py, which does exactly that: setContacts([]) left
        // a picture that did not match the one before the contacts, every run,
        // and dropping the slot here makes it match every run.
        //
        // 🔴 THE RESIDENT MESH IS KEPT AND THE SPARE IS NOT, which looks
        // inconsistent and is not: the resident one carries capW/capH and the
        // draw's ratio corrects for them (that is what makes a resize a redraw
        // at all), while the spare is a SECOND answer to a question the
        // signature no longer distinguishes. One mesh in the slot cannot be
        // right for two canvases.
        // `sig` below now appends `|wh${w}x${h}`, so distinct canvas sizes own separate
        // cache keys cleanly and we no longer clear `meshCache` when concurrent viewers differ in size.

        if (!bufferFits(activeW, activeH)) return false;
        setRot(renderer.viewerState.rotation);
        setOrtho(renderer.viewerState && renderer.viewerState.ortho);
        setZoomExact((renderer.viewerState && renderer.viewerState.zoom) || 1);
        setPixelRatio(displayWidth > 0 ? activeW / displayWidth : 1);
        setClearAlpha(renderer.isTransparent ? 0 : 1);
        setFocalLength(renderer.viewerState && renderer.viewerState.focalLength);
        // the clip slab, in the same view space the geometry is drawn in
        setClipSlab(renderer.clipSlabOn && renderer.clipSlabOn() ? renderer.clipNear : 0,
            renderer.clipSlabOn && renderer.clipSlabOn() ? renderer.clipFar : 0,
            renderer.clipFadeWidth ? renderer.clipFadeWidth() : 0);
        // dark mode is the renderer's background, exactly as the 2D pass reads it
        const dark = renderer.backgroundColor === '#000000';
        setPaper(dark ? [0, 0, 0] : [255, 255, 255], dark ? 255 : 0);
        const prm = fillParamsInto(renderer, renderer._gpuPrm || (renderer._gpuPrm = {}));
        const prmGetter = renderer._gpuPrmFn || (renderer._gpuPrmFn = () => prm);

        // 🔴 THE CANVAS IS THE LAST TERM AND IT IS SEPARABLE, so a frame that
        // differs ONLY by the size of the box can be told apart from one that
        // differs by anything else. Everything else in the key describes the
        // mesh; the size describes the camera.
        const fastSnap = fastMatchGpuSnap(renderer, w, h, colors);
        const sigBody = fastSnap ? fastSnap.sigBody : signatureOf(renderer, 0, 0, colors);
        const sig = fastSnap ? fastSnap.sig : (sigBody + '|wh' + w + 'x' + h);
        // ...and if that is all that moved, the mesh already in hand IS this
        // frame's mesh. Adopt the key and fall through to the draw - no
        // rebuild, no station update, nothing to go stale, because nothing
        // about the geometry has changed. tests/resize_reuse.py measures the
        // picture this produces against the same frame rebuilt.
        if (sig !== appSig && resident && appSig && appOwner === renderer
            && String(appSig).slice(0, String(appSig).lastIndexOf('|wh')) === sigBody) {
            setAppState(sig, renderer, true);
        }
        // ...and the topology-only key only when something could use it. It is a
        // second full key built from a dozen terms, every frame, and with the
        // station path off nothing ever compares it.
        let topoSig = stationDraw ? signatureOf(renderer, w, h, colors, true) : null;
        // ...AND IS IT THE ONE WE PUT DOWN A MOMENT AGO? Switching an object
        // off and on again alternates between two meshes, and rebuilding each
        // time runs the whole 2D pass and the outline pass for geometry that
        // has not changed. Coming back to a mesh already built is two uploads.
        // WORTH KEEPING A MESH AT ALL? Only where an eye can switch one off
        // and on again, which means more than one object on the page.
        // ...on always: MESH_KEEP_MAX_BYTES is the cap that matters, and a
        // single-object page alternates as much as a multi-object one.
        setKeepMeshArrays(true);
        // 🔴 A TRAJECTORY GETS THE STATION TABLE WITHOUT BEING ASKED, and it
        // is a claim about nothing: where the face-to-station mapping happens
        // to hold, the frame is updated in place; where it does not,
        // stationsMatch says so and the frame rebuilds exactly as it would
        // have.
        //
        // 🔴 AND "THE PICTURE IS THE SAME EITHER WAY" IS NOT ESTABLISHED. This
        // used to say so and cite tests/station_integrated.py - which only ever
        // ran the table BESIDE the removed Keep SSE pin, so the unpinned case
        // it was being credited with was never compared. Run unpinned on
        // _traj_unfold.pdb it reports 0.083% of pixels differing from a rebuild
        // of the same frame, worst channel 223, and the same numbers appear on
        // the commit before Keep SSE was removed. So the auto-enable ships a
        // configuration whose correctness nothing checks. OPEN, and the first
        // thing docs/FRAME_STABILITY.md says to fix.
        //
        // The table is worth having on any trajectory:
        // Interleaved medians of four, both orders:
        //
        //     _traj_1tim.pdb    17.26 ms a step -> 13.45   (14 of 29 steps)
        //     _traj_unfold.pdb   3.88 ms        ->  2.63   (23 of 29)
        //     _traj_1ehz.pdb     5.63 ms        ->  2.94   (7 of 7)
        //
        // A nucleic trajectory never moves its assignment at all, so the
        // mapping holds for every step of it.
        //
        // ONLY EVER SWITCHED ON HERE. Turning it off automatically would undo
        // the slider latch (see wantStationTable in parts/ui.js) and the
        // button; both of those own the off switch, and a single structure
        // still pays nothing until something asks.
        //
        // `renderer._autoStationTable = false` turns this off, and three gates
        // need it: they measure the station path AGAINST a trajectory with no
        // table, and that baseline stops existing the moment this is automatic.
        // A switch is better than each of them reaching for setStationDraw and
        // having it undone on the next frame.
        // ...and a different structure is a fresh question
        if (stationGaveUpFor !== null
            && stationGaveUpFor !== renderer.currentObjectName) {
            stationGaveUpFor = null;
        }
        if (!stationDraw && renderer._autoStationTable !== false
            && stationGaveUpFor !== renderer.currentObjectName) {
            const ob = (renderer.objectsData || {})[renderer.currentObjectName];
            if (ob && ob.frames && ob.frames.length > 1) {
                setStationDraw(true);
                stationAuto = true;
                stationTries = 0;
                stationEverFast = false;
                // 🔴 AND THE TOPOLOGICAL KEY WITH IT, OR THE FIRST FRAME OF A
                // TRAJECTORY COSTS TWO REBUILDS. It is computed above, where
                // stationDraw was still false, so it was null - and the build
                // that follows records a null key. The next frame then finds
                // "there was no previous topological key to compare against"
                // and rebuilds a second time to record one. Two builds at the
                // start of every playback, which is how it was reported:
                // "video still rebuilding at times when first played".
                topoSig = signatureOf(renderer, w, h, colors, true);
            }
        }
        // 🔴 A RESTORED MESH DOES NOT CLAIM THE SIGNATURE WHILE THE STATION
        // TABLE STILL DESCRIBES ANOTHER FRAME. The slot holds the fills, the
        // edges and the centroids; on the station path the ribbon's geometry is
        // in neither - it is in the station textures, and those still hold
        // whatever was drawn last. Claiming the signature here told the station
        // branch below that nothing had changed, so it never wrote them: this
        // frame's rows and flags on the last frame's stations, 10.27% of the
        // picture at a worst channel of 214 on the first wrap of a playback of
        // _traj_1bna.pdb, and once per wrap for as long as the slot was filled.
        //
        // 🔴 AND THE RESTORE ITSELF IS KEPT, which the first version of this
        // fix threw away by declining outright - and tests/rebuild_actions.py
        // caught it: toggling side chains off returns to the picture from two
        // steps ago, and the slot is exactly what makes that a swap rather than
        // a rebuild. Leaving `appSig` alone costs one station update, which is
        // two texture writes, and is what that branch does anyway.
        const restored = sig !== appSig && restoreMesh(sig);
        // ...and the probe's escape hatch, so the gate can put the fault back
        // and watch itself fail. tests/outline_sync.py --stale-restore.
        const stationsOwe = restored && stationDraw && !!residentStations
            && !window.__allowStaleRestore;
        if (restored) {
            if (!stationsOwe) setAppState(sig, renderer);
            else {
                appOwner = renderer || null;
                appResized = false;
                if (renderer) renderer._lastGpuSig = sig;
            }
            appTopoSig = topoSig;
            appColors = colors;
            appColourKey = fastSnap ? fastSnap.colourKey : colourKeyOf(colors);
            setPaletteSource(fastSnap ? fastSnap.palSourceFn : makePalSourceFn(renderer));
            setDefaultParams(prmGetter);
            let rm = fastSnap ? fastSnap.resMap : renderer._gpuResMap;
            if (!rm) rm = (renderer._gpuResMap = { nBase: renderer.coords.length, sidechainMap: renderer.sidechainMap || null });
            else if (!fastSnap) { rm.nBase = renderer.coords.length; rm.sidechainMap = renderer.sidechainMap || null; }
            setResidueMap(rm);
            setSize(displayWidth, displayHeight);
            const wantPalSig = fastSnap ? fastSnap.palSig : palSigOf(renderer, colors);
            if (!palTex || appPalSig !== wantPalSig) {
                recolour();
                appPalSig = wantPalSig;
            }
        }
        currentModelCenter = fastSnap ? fastSnap.modelCenter : modelCenterInto(renderer, _modelCenterScratch);
        currentCapCentre = viewSpanOf(renderer, !stationDraw).centre;
        let stationFast = false;
        stationDecline = null;
        // ...and the cover count with it: it describes THIS frame's table and
        // a stale one would let a build skip rows that will be drawn.
        stationCoverCount = -1;
        stationCoverMesh = null;
        // never across a frame boundary - see heldCapture
        heldCapture = null;
        // 🔴 AND THE STATION MESH THE FAST PATH BUILT, for the rebuild that may
        // follow. A declining step used to capture the frame THREE times: once
        // for the mapping comparison, once for the rebuild, and once more to
        // reinstall the table afterwards. The third is this one, and the mesh
        // it needs has already been computed - from the same prims, by the same
        // function - a few hundred lines above.
        let stationMeshThisFrame = null;
        // 🔴 THE TRAJECTORY FAST PATH, AND IT ARMS ITSELF.
        // A frame change moves the atoms and nothing else: the face list, the
        // flags, the colours and the palette are all still right, so the mesh
        // does not have to be rebuilt - only the two geometry textures written.
        //
        // 🔴 THIS USED TO SAY "DEAD CODE UNLESS ASKED FOR" AND IT IS NOT TRUE
        // ANY MORE. The auto-switch a hundred lines above turns stationDraw on
        // for any object with more than one frame, so a trajectory takes this
        // path without anyone pressing anything. What is still true is the half
        // that matters: a SINGLE structure never steps, never arms the switch,
        // and pays nothing for any of it.
        // Measured on a 30-frame trajectory of 1TIM: 12.0 ms a step against
        // 4.0, with the picture the same to 0.0002% of pixels
        // (tests/station_frames.py).
        //
        // Three things have to hold, and each of them is a way this would
        // otherwise be wrong:
        //
        //   stationDraw       the table is on - because the object has frames
        //                     and the switch armed itself, or because the
        //                     slider latch or the button asked. Only ever
        //                     turned ON automatically; the off switch belongs
        //                     to the two callers that own it.
        //   topology unchanged  everything but the coordinates is the same. If
        //                     a colour or an eye or the canvas moved, the
        //                     instance row is stale and only a rebuild fixes it.
        //   updateStations    the face-to-station MAPPING survived. geom.js
        //                     cuts at orientation folds, which follow the
        //                     geometry, so a cut can move and the row then
        //                     points at the wrong slice. It compares, and says
        //                     no when it must - and this falls straight through
        //                     to the rebuild below.
        // 🔴 THE OUTLINE MOVES TOO, NOW. It used to be the reason this declined
        // whenever outlines were on - drawInk's instance buffer is edge
        // endpoints and face normals in model space, and nothing updated it, so
        // the ribbon moved and its outline did not: 5.4% of pixels at worst
        // 224. updateStations rewrites those twelve floats a row from the same
        // stations, using the provenance the edge pass records.
        // ...and when it does not match, WHICH TERM moved. A topology key that
        // shifts on a frame change is a rebuild nobody asked for, and the key is
        // a dozen terms joined by a bar - so this names the index rather than
        // leaving a reader to diff two long strings. It found the one that
        // mattered: the segment COUNT, 3336 to 3337 and back, twice a cycle,
        // because one CA-CA pair sat on the connectivity threshold and the
        // trajectory pushed it across.
        if (!stationDraw) {
            stationDecline = 'the station path is off (setStationDraw)';
        } else if (!appTopoSig) {
            stationDecline = 'there was no previous topological key to compare'
                + ' against - the last frame did not leave one';
        }
        if (stationDraw && topoSig !== appTopoSig && appTopoSig) {
            const a = String(appTopoSig).split('|');
            const b = String(topoSig).split('|');
            const at = [];
            for (let i = 0; i < Math.max(a.length, b.length); i += 1) {
                if (a[i] !== b[i]) at.push(`${i}: ${a[i]} -> ${b[i]}`);
            }
            window.__topoMoved = at;
            stationDecline = 'the topological key moved at ' + at.join('; ');
        }
        // 🔴 AND THE TABLE MUST COVER THE WHOLE MESH, NOT A PREFIX OF IT.
        //
        // The table describes rib prims - the backbone and, since base plates
        // were given a frame, the base plates. Everything else is a STICK: side
        // chains, ligands, contacts, lone atoms. Those rows sit after the
        // ribbon in the concatenation and drawResident issues them from the
        // buffer exactly as they were built, which is right on the frame they
        // were built for and wrong on every frame after it. Measured on
        // _traj_1tim.pdb with 74 side chains shown: the steps that took this
        // path drew them 1.53% of the frame out of place, at a worst channel of
        // 224, standing still while the backbone moved.
        //
        // installStations already argued this and then it was not done: "a path
        // that quietly drops a whole class of geometry is worse than one that
        // declines". A stale row is the same fault as a dropped one.
        //
        // Declining costs nothing on the structures this path exists for - a
        // protein or a nucleic trajectory with no side chains showing has a
        // tail of exactly zero rows (6927 of 6927 on 1TIM, 1238 of 1238 on a
        // tRNA, 1795 of 1795 on the unfolding one). It costs the speedup when
        // side chains or ligands are on screen, which is the correct trade
        // until those get a table of their own.
        const tail = resident ? resident.count - (residentStations
            ? residentStations.count : 0) : 0;
        // 🔴 A CONTACT OR A PLUGIN LINE IS ALL EDGES AND NO FILL, so on a
        // structure with no ligand `tail` is 0 and the tail was never rebuilt:
        // every contact and plugin line stayed where the mesh was built while
        // the ribbon moved on (tests/station_tail.py, 1,890 and 4,316 px).
        // A plugin whose key moved needs no term of its own here - anything it
        // drew is already fill or edges, and one that starts drawing changes
        // the prim count, which fails the station mapping and rebuilds.
        const tailEdges = (residentPartSpans && residentPartSpans.length >= 3)
            ? (residentStationedSide
                ? residentPartSpans[2].edgeLen
                : residentPartSpans[1].edgeLen + residentPartSpans[2].edgeLen)
            : 0;
        const pluginNow = pluginKeyOf(renderer);
        const pluginMoved = pluginNow !== residentPluginKey;
        const hasTail = tail > 0 || tailEdges > 0;
        // 🔴 EVERY WAY PAST THIS BRANCH HAS TO HAVE A NAME. The four conditions
        // below are each a decline, and two of them - no resident mesh, no
        // station table - were not named by anything above: a frame that
        // rebuilt for one of those reported "no reason recorded", which is the
        // fault stationDecline was added to fix, one layer further in.
        if (sig !== appSig && !stationDecline) {
            if (!resident) {
                stationDecline = 'there is no resident mesh to update';
            } else if (!residentStations) {
                stationDecline = 'there is no station table: '
                    + (stationRefusal || 'installStations did not run');
            }
        }
        // 🔴 WHY THIS GATE SAID NO, named. A frame that takes neither the
        // station path nor a rebuild draws the PREVIOUS frame's geometry under
        // this frame's coordinates, and the counters for the two paths both
        // read zero - so the reason has to be recorded where the decision is
        // made. See tests/outline_sync.py --play, the first wrap after Play.
        if (typeof window !== 'undefined' && window.__gateProbe) {
            window.__gateWhy = {
                // the two strings themselves, because "they are equal" is not
                // the same fact as "they should have been"
                sigNow: String(sig), sigWas: String(appSig),
                sigSame: sig === appSig,
                noResident: !resident,
                noStations: !residentStations,
                notDrawing: !stationDraw,
                topoMoved: topoSig !== appTopoSig,
            };
        }
        // 🔴 A RESIZE IS A REDRAW FOR THE RIBBON AND NOT YET FOR THE TAIL. The
        // ribbon's stations are model space and the draw's scale carries the
        // canvas the mesh was captured on, so a resized frame reuses them
        // exactly - 0.0000% against the same frame rebuilt on 1UBQ.
        //
        // The tail is rebuilt by refreshSticksFrom, which UNPROJECTS the
        // capture's quads with the scale it is handed - so that scale has to be
        // the one the capture was projected at. `resident.scale` is the mesh's,
        // which is right until the canvas moves. Two other numbers were tried
        // and neither is it: the capture's own `scale` field, which on a GPU
        // frame is the PREVIOUS frame's drawScale (the 2D block that would set
        // it does not run), and the live span fit, which is what the frame is
        // DRAWN at rather than what it was projected at. On 1EHZ's nine ions
        // those read 1.41% and 1.20% of the frame at a worst channel of 255,
        // against 1.92% doing nothing - closer, and not right.
        //
        // So while there is a tail, a canvas change declines and rebuilds. What
        // it needs is the scale the 2D pass actually projected the capture at,
        // recorded by captureFrom rather than inferred here.
        const canvasMoved = !!resident && resident.capW !== undefined
            && (resident.capW !== displayWidth || resident.capH !== displayHeight);
        if (stationDraw && canvasMoved && hasTail && !stationDecline) {
            stationDecline = `the canvas moved to ${displayWidth}x${displayHeight}`
                + ` and ${tail} rows (${tailEdges / ED_FLOATS} edges) are a tail, which is rebuilt by unprojecting`
                + " this frame's capture at the MESH's scale and cannot follow";
        }
        if (sig !== appSig && resident && residentStations && stationDraw
            && topoSig === appTopoSig && !(canvasMoved && hasTail)) {
            const mesh = stationMeshNow(renderer, displayWidth, displayHeight, colors);
            stationMeshThisFrame = mesh;
            // 🔴 AND THE TAIL IS REBUILT BEFORE THE RIBBON IS TOUCHED. The
            // station table describes rib prims; side chains, ligands and
            // contacts have no stations and were being issued from the frame
            // the mesh was built at - 1.53% of the frame on 1TIM with 74 side
            // chains out. refreshSticksFrom rewrites just those two parts.
            //
            // FIRST, because it is the one that can refuse: it validates every
            // span before it writes, so a refusal leaves the buffers untouched
            // and this falls back to a full rebuild with nothing half-applied.
            // updateStations, by contrast, has already rewritten the textures
            // by the time it can tell you it worked.
            lastStickRefresh = null;
            // ...and the cheap question first: if the ribbon's own mapping has
            // moved this frame rebuilds regardless, and rebuilding the sticks
            // on the way to finding that out is pure waste.
            const matched = !!mesh && stationsMatch(mesh);
            // ...and when it did not match, what a splice would have been.
            // Recorded whether or not anything acts on it, so the shape of the
            // decline can be sized before it is relied on.
            lastSplicePlan = matched ? null : stationSplicePlan(mesh);
            if (!mesh) {
                stationDecline = 'the capture produced no mesh: '
                    + (stationRefusal || 'stationMeshOf returned nothing');
            } else if (!matched) {
                stationDecline = 'the station mapping moved: '
                    + (lastStationUpdate || 'no reason recorded');
            }
            // 🔴 AT THE SCALE THE CAPTURE WAS TAKEN AT, NOT THE MESH'S. The
            // tail - ligands, base plates, contacts - is rebuilt by
            // unprojecting THIS frame's prims, and `unproject` divides by the
            // scale that projected them. Handed `resident.scale` it divided
            // by the scale of the BUILD, so every tail coordinate came out
            // multiplied by live/built: at zoom 1 the two are equal and
            // nothing shows, and at any other zoom the ligand is thrown that
            // many times further from the centre. Reported as distortion
            // after zooming in, playing, and zooming out - which is exactly
            // the sequence that plays frames at a zoom the mesh was not built
            // at. Measured on an AlphaFold 3 fold: 11,218 of 498,436 pixels
            // against a rebuild of the same frame at zoom 3, 14,111 at 3.5,
            // 51 at zoom 1. The model space the rows land in is the same
            // either way; only the number that gets them there was wrong.
            const tailOk = !matched || !hasTail
                || refreshSticksFrom(mesh.prims, mesh.capScale || resident.scale, prm);
            if (!tailOk) {
                stationRefusal = `${tail} of ${resident.count} rows (${tailEdges / ED_FLOATS} edges) are not`
                    + ' described by stations, and rebuilding them failed: '
                    + (lastStickRefresh ? lastStickRefresh.why : 'no mesh');
                stationDecline = stationRefusal;
            }
            if (mesh && matched && tailOk && updateStations(mesh)) {
                // 🔴 AND THE OVERLAY MOVES WITH THE PICTURE. Committed only on
                // the branch that actually took the step: on the other one the
                // frame is rebuilt below and fills these itself.
                const np = modelPositions(mesh.pos);
                if (np) { appPos = np; window.__gpuPosCount = mesh.pos.length; }
                setAppState(sig, renderer);
                residentPluginKey = pluginNow;
                appColors = colors;
                // 🔴 AND THE COLOURS ARE UPLOADED, NOT MERELY RECORDED. This
                // assigned `appColourKey = colourKeyOf(colors)` and stopped,
                // which tells the branch below - the one that turns a colour
                // change into three texels per segment - that these colours
                // are already on the card. They are not: `updateStations`
                // rewrites POSITIONS. So a frame whose colours changed while
                // the mesh held still kept the colours of the last real BUILD,
                // and the key said so from then on, permanently.
                //
                // Reported through LocalFold as an AlphaFold 3 fold's pLDDT
                // not reaching the structure. Its sampler frames are written
                // with a ZERO B-factor on purpose and the finished one carries
                // the confidence head's answer, so stepping to the last frame
                // is a colour change over a resident mesh - exactly this. It
                // was invisible during a live fold, where every frame is added
                // and therefore rebuilt, and appeared after a session restore,
                // where the mesh is resident and the station path takes every
                // step. Measured: frame 14 (pLDDT 0) drew the finished frame's
                // green, and only `invalidate()` put the red back.
                const stationKey = colourKeyOf(colors);
                if (stationKey !== appColourKey) {
                    appColourKey = stationKey;
                    appColors = colors;
                    if (appPalComplete) {
                        recolour();
                        appPalSig = palSigOf(renderer, colors);
                    } else {
                        // Baked colours: the mesh carries them per instance, so
                        // there is no texture to repaint and this frame has to
                        // be built. Same answer the colour-only branch gives.
                        setAppState(null);
                        appPalSig = '';
                        heldCapture = null;
                        return renderApp(renderer, ctx, displayWidth,
                                         displayHeight, colors);
                    }
                }
                stationFast = true;
                stationEverFast = true;   // it paid once; it stays for good
                // ...and the capture goes with it: nothing below will rebuild,
                // and the prims are the largest thing a frame holds.
                heldCapture = null;
                window.__stationFastPath = (window.__stationFastPath || 0) + 1;
            } else {
                window.__stationSlowPath = (window.__stationSlowPath || 0) + 1;
                if (!stationDecline) {
                    stationDecline = 'updateStations refused after the mapping'
                        + ' matched: ' + (lastStationUpdate || 'no reason'
                            + ' recorded');
                }
            }
        }
        // 🔴 A DECLINE ON A STRUCTURE THE TABLE HAS NEVER HELPED. Twelve of
        // those and it stops being offered for this object - see stationTries.
        // Counted here rather than inside the branch above because a frame can
        // decline before it gets that far (no previous key, a mapping that
        // moved), and every one of those is the same answer.
        //
        // 🔴 AND A MOVED KEY IS NOT ONE OF THOSE. A decline because the
        // topological key moved is new geometry - a bond across the threshold,
        // a letter changing - and says nothing about whether the table can
        // follow this structure once it holds still; only a decline with the
        // key MATCHED (the mapping moved, or updateStations refused) does. A
        // diffusion trajectory opens with dozens of frames of noise, every one
        // a moved key, and the twelfth switched the path off for the object:
        // measured on 60 added frames, the first 40 noisy, and the 20 settled
        // ones after them all rebuilt (__stationGaveUp 1). So a moved key
        // starts the count over - the structure it is being asked about is a
        // different one - and a key mismatch costs only the signature, since
        // the capture is behind the match above.
        //
        // 🔴 AND A MAPPING THAT MOVED WAS BRIEFLY RESET HERE TOO, WHICH IS THE
        // OPPOSITE OF WHAT THE PARAGRAPH ABOVE SAYS. It was written while a
        // ligand with side chains was refusing every frame and giving the
        // object up twelve frames later - a symptom of the part-order fault in
        // refreshSticksFrom, not of the counter. With that fixed the same fold
        // declines TWICE in twenty-four steps, and removing the reset changes
        // nothing there (2 of 24 either way, measured). A decline with the key
        // MATCHED is the one piece of evidence this counter has; resetting on
        // it would leave the path being offered forever to a structure it
        // cannot follow.
        if (stationAuto && renderer._autoStationTable !== false
            && stationDraw && !stationFast && !stationEverFast
            && sig !== appSig) {
            if (topoSig !== appTopoSig || pluginMoved) stationTries = 0;
            else stationTries += 1;
            if (stationTries >= STATION_TRY_LIMIT) {
                stationGaveUpFor = renderer.currentObjectName;
                stationAuto = false;
                stationTries = 0;
                setStationDraw(false);
                clearResidentStations();
                if (typeof window !== 'undefined') {
                    window.__stationGaveUp = (window.__stationGaveUp || 0) + 1;
                }
            }
        }
        // 🔴 IT FALLS THROUGH TO THE ORDINARY ENDING, and does not draw for
        // itself. drawResident and the blit are forty lines below with the AO
        // options and the compose rules beside them; a fast path that returned
        // early would be a second copy of all of that, drifting from the first
        // the moment either is touched. All it does is skip the rebuild.
        if (!stationFast && (sig !== appSig || !resident)) {
            // ...and whatever the station path was holding describes the mesh
            // about to be replaced. See useStations in drawResident.
            if (residentStations) residentStations.stale = true;
            // the mesh about to be replaced goes in the spare slot, so the way
            // back is an upload rather than a build
            keepMesh(appSig);
            // THE ONE THING ON THIS PATH THAT DOES NEED rotatedCoords. The
            // renderer skips its rotation loop when it expects the GPU to take
            // the frame (see _renderToContext), and a steady frame here never
            // touches the array - but a REBUILD does, twice: the scene radius
            // below is measured from it, and captureFrom runs the whole 2D
            // renderer, which is built on it. Settle the debt before either.
            if (typeof renderer._ensureRotated === 'function') renderer._ensureRotated();
            // THE RESIDUE MAP, so a side-chain face knows which residue owns it.
            // The app numbers side-chain positions above the backbone and keeps
            // the mapping on the renderer, which is the same shape the harness
            // builds for itself.
            let rm = renderer._gpuResMap;
            if (!rm) rm = (renderer._gpuResMap = { nBase: renderer.coords.length, sidechainMap: renderer.sidechainMap || null });
            else { rm.nBase = renderer.coords.length; rm.sidechainMap = renderer.sidechainMap || null; }
            setResidueMap(rm);
            setSize(displayWidth, displayHeight);
            setPaletteSource(makePalSourceFn(renderer));
            setDefaultParams(prmGetter);
            appColors = colors;
            appColourKey = colourKeyOf(colors);
            // THE SCENE'S RADIUS, which is what sets the focal length and so the
            // whole perspective. RMS about the centroid, the renderer's own
            // measure - see focalLength().
            const co = renderer.rotatedCoords;
            let cx = 0; let cy = 0; let cz = 0;
            const n = renderer.coords.length;
            for (let i = 0; i < n; i++) { cx += co[i].x; cy += co[i].y; cz += co[i].z; }
            if (n > 0) { cx /= n; cy /= n; cz /= n; }
            let sq = 0;
            for (let i = 0; i < n; i++) {
                const dx = co[i].x - cx; const dy = co[i].y - cy; const dz = co[i].z - cz;
                sq += dx * dx + dy * dy + dz * dz;
            }
            setStdDev(n > 0 ? Math.sqrt(sq / n) : 30);

            // DISPLAY PIXELS, not device. The capture is a real call into the
            // 2D renderer, and it sizes its projection from the width it is
            // handed: given the device size it centred at 448 instead of 299
            // and computed a scale 1.5x too large, so the unprojection came
            // back with model coordinates that were both offset and oversized -
            // the structure drawn half again too big and off to one side. The
            // ratio is applied ONCE, at the draw, and nowhere else.
            const RB = (window.__rebuild = { t0: performance.now() });
            // LIVE BYTES AT EACH STAGE, and nothing at all when nobody is
            // asking: this is the hot path, and a closure and an object per
            // build to hold numbers no one reads is exactly the kind of cost
            // a diagnostic must not have. `window.gc` needs
            // --js-flags=--expose-gc or the reading is garbage, not retention.
            const hm = window.__heapProbe ? (() => {
                const HS = (window.__heapStages = {});
                return (k, extra) => {
                    if (window.gc) { window.gc(); window.gc(); }
                    HS[k] = Math.round(
                        ((performance.memory || {}).usedJSHeapSize || 0) / 1e6);
                    if (extra !== undefined) HS[k + 'N'] = extra;
                };
            })() : () => {};
            hm('start');
            // 🔴 THE STATION PATH'S CAPTURE, WHERE IT MADE ONE AND WAS THEN
            // DECLINED. Same renderer, same size, same colours, same frame -
            // it is this frame's capture, and capturing again is paying twice
            // for one answer. See heldCapture.
            const reuse = heldCapture;
            heldCapture = null;
            const { prims, ribCap, scale, pos, trace } = reuse || captureFrom(renderer,
                displayWidth, displayHeight, colors);
            if (typeof window !== 'undefined' && reuse) {
                window.__capturesReused = (window.__capturesReused || 0) + 1;
            }
            // WHERE THE RIBBON RAN, handed straight to the renderer: the
            // capture puts `_traceProbe` back the way it found it, so without
            // this the samples exist for a moment and are dropped. Stored in
            // the pre-rotation space by _storeRibbonTrace, because THIS is the
            // path where the mesh outlives the rotation it was captured at.
            if (trace && renderer._storeRibbonTrace) {
                renderer._storeRibbonTrace(trace);
            }
            hm('afterCapture', prims.length + (ribCap ? ribCap.pieceCount : 0));
            RB.capture = +(performance.now() - RB.t0).toFixed(1);
            if (!prims.length && !(ribCap && ribCap.pieceCount)) return false;
            // 🔴 THE STATION TABLE'S MESH, FROM THESE PRIMS, BEFORE facesOf
            // EATS THEM. facesOf(consume) nulls each prim as it reads it and
            // the array is emptied straight after, so this is the last moment
            // the prims exist. Building it here rather than at the install
            // below is what stops a frame with no fast-path mesh - the one that
            // INSTALLS the table - capturing the same frame a second time.
            if (stationDraw && !stationMeshThisFrame) {
                stationMeshThisFrame = stationMeshFrom(renderer, { prims, pos }, currentModelCenter);
            }
            // ...and how many faces it covers, for makeResident to decide with.
            stationCoverCount = (stationDraw && stationMeshThisFrame)
                ? stationMeshThisFrame.faceCount : -1;
            stationCoverMesh = (stationCoverCount >= 0) ? stationMeshThisFrame : null;
            if (window.__stationFloatProbe && stationCoverMesh) {
                window.__lastStations = Float32Array.from(stationCoverMesh.stations);
                window.__lastPieces = Float32Array.from(stationCoverMesh.pieces);
            }
            const { faces, lines, paletteComplete } = facesOf(prims, prm, true);
            // 🔴 THE REBUILD COUNTER, AND THIS IS THE LINE THAT DEFINES ONE.
            // Not "renderApp ran" and not "the signature changed" - a rebuild
            // is the capture turned into faces and a mesh, which is the work
            // the station path exists to skip. dev.html's rebuild light reads
            // this, and tests/station_* divide by it: __labelsHeld and friends
            // accumulate PER BUILD, so a probe dividing by frames instead
            // reports a multiple of the truth, which one of mine did.
            window.__faceBuilds = (window.__faceBuilds || 0) + 1;
            hm('afterFaces', faces.length);
            // DROPPED AS SOON AS THE FACES EXIST. The capture's primitive list
            // is the single largest thing this build allocates - 288,611 prims
            // and 541 MB on a 135,780-position assembly - and nothing reads it
            // again. It stayed reachable through the whole of makeResident
            // simply because the binding was still in scope, so its cost was
            // part of the peak rather than part of a stage. Emptying the array
            // releases every prim the faces did not keep a reference to.
            prims.length = 0;
            hm('primsDropped');
            RB.facesOf = +(performance.now() - RB.t0).toFixed(1);
            makeResident(faces, scale, prm, lines, ribCap);
            hm('afterMesh');
            // ...and the stage-1 measurement, when a probe asks. Here as well
            // as after a station update, because a structure that never moves
            // never takes that path and would report nothing.
            if (window.__edgeTopology && stationCoverMesh) {
                window.__edgeTopologyResult = edgeTopology(stationCoverMesh);
            }
            RB.total = +(performance.now() - RB.t0).toFixed(1);
            // the mesh's scale already carries the zoom it was captured at, so
            // the draw multiplies by the RATIO rather than by the zoom itself
            if (resident) {
                const capFr = viewSpanOf(renderer);
                resident.capCentre = [currentModelCenter[0], currentModelCenter[1], currentModelCenter[2]];
                resident.capHalf = { x: capFr.half.x, y: capFr.half.y };
                resident.capW = displayWidth;
                resident.capH = displayHeight;
            }
            // THE DRAWN POSITIONS, in model space. Everything on top of the
            // canvas - the selection halo, the sequence hover, click-picking -
            // reads renderer.screenX/screenY, and the 2D pass fills them at the
            // END of a render that the GPU path no longer runs every frame. So
            // the positions are captured once and re-projected per frame, which
            // is exactly what that tail does.
            // a diagnostic, and the one that matters: zero here means the
            // overlay has nothing to project and will silently go stale
            window.__gpuPosCount = pos ? pos.length : 0;
            appPos = modelPositions(pos);
            setAppState(sig, renderer);
            residentPluginKey = pluginNow;
            // ...and what the mesh's TOPOLOGY was, which is what the trajectory
            // fast path above compares against. Recorded here and nowhere else:
            // this is the only place a mesh is actually built.
            appTopoSig = topoSig;
            // CAN THIS MESH BE REPAINTED AT ALL? Only if every face knows which
            // slot of `colors` it took. A prim whose colour did NOT come from
            // the palette - an ss-mode colour, or any per-residue override,
            // which is what a SELECTION is - reports ciPalette false and
            // carries a baked colour instead. Recolouring such a mesh changes
            // nothing, which is exactly how selecting a residue stopped
            // showing: the ribbon kept the colour it was captured with. Where
            // the palette is incomplete a colour change rebuilds instead.
            // 🔴 AND THE STATION TABLE IS REBUILT WITH THE MESH. Without this
            // the path can only ever be installed by hand: a rebuild marks the
            // table stale and nothing puts it back, so the first frame that
            // needs one falls back for good. Costs a second capture, on the
            // path that was already the slow one - and there are none of those
            // in a trajectory once the topology holds.
            if (stationDraw && stationFillRows) {
                // ...from the mesh this frame already built where there is one.
                // It came from the same prims the rebuild above just used - the
                // capture is shared through heldCapture - so it describes this
                // frame's faces, which is exactly what the table has to
                // describe. Only a frame that never tried the fast path
                // captures here.
                const sm = stationMeshThisFrame
                    || stationMeshNow(renderer, displayWidth, displayHeight, colors);
                if (sm) installStations(sm, stationFillRows);
                // 🔴 AND THE RIBBON'S SHARE OF THE DEPTH RANGE IS RETAKEN FROM
                // THE TABLE, because that is where every LATER frame takes it
                // from. The build had it from the faces' own corners and a
                // station update has it from the table; the two agree to the
                // eighth digit, which sounds like nothing until you remember
                // it feeds uZRange and uZRange maps every vertex's depth. Two
                // coincident surfaces - the two sides of a zero-thickness
                // Richardson slab - then resolve differently, and the reader
                // sees the other side of the slab on the frames that did not
                // rebuild. Measured at 8 frames in 20 with every other byte on
                // the card identical: tests/outline_sync.py.
                //
                // 🔴 IT HAS TO BE HERE AND NOT IN makeResident. installStations
                // runs after it, so `residentStations` there is still the
                // PREVIOUS mesh's table and the correction silently used the
                // wrong face count - which is the version of this that changed
                // nothing at all.
                if (sm && resident && residentStations && residentStations.count > 0
                    && resident.centroids
                    && resident.centroids.length >= residentStations.count * 3) {
                    const sr = stationBoundsInto(sm, resident.centroids,
                        residentStations.count);
                    if (sr > 0) {
                        const radius = Math.max(sr, resident.tailRad || 0);
                        resident.zMin = -radius;
                        resident.zMax = radius;
                        resident.rad = radius;
                        invalidateShadeRange(false);
                    }
                }
            }
            appPalComplete = paletteComplete !== false;
            appPalSig = palSigOf(renderer, colors);
            // ...reported, because it decides whether a colour change is an
            // upload or a rebuild, and one baked face out of a hundred
            // thousand is the difference. tests/gpu_recolour.py reads it.
            if (typeof window !== 'undefined') {
                window.__palComplete = appPalComplete;
                // ...and whether this frame's colours split a segment, which is
                // in the signature because a colour boundary is a CUT in the
                // ribbon (geom.js's midCut), not just a different texel.
                window.__lastHalves = (colors && colors.halves)
                    ? colors.halves.length : 0;
                // ...and the signature itself, so a probe can say WHICH term
                // moved rather than that something did. Same trick __topoMoved
                // plays for the topology key.
                window.__lastSig = sig;
                // ...and a short log of them, because two rebuilds inside one
                // animation frame are one sample to anything that polls. The
                // question "why did this rebuild" is always about a PAIR of
                // signatures, so keeping the last few is what makes it
                // answerable at all. Capped: this is a diagnostic, not a record.
                const L = window.__buildLog || (window.__buildLog = []);
                // ...with the size it was built AT, because the signature
                // holds w and h but reading them out of a 31-term string is
                // how a question about size gets answered slowly.
                L.push(sig + '   [' + displayWidth + 'x' + displayHeight + ']');
                if (L.length > 24) L.shift();
            }
        } else {
            // A COLOUR CHANGE IS AN UPLOAD, not a rebuild - three texels per
            // segment against a mesh that never moves.
            const key = fastSnap ? fastSnap.colourKey : colourKeyOf(colors);
            const wantPalSig = fastSnap ? fastSnap.palSig : palSigOf(renderer, colors);
            if (key !== appColourKey || wantPalSig !== appPalSig) {
                appColors = colors;
                appColourKey = key;
                if (appPalComplete) {
                    recolour();
                    appPalSig = wantPalSig;
                } else {
                    setAppState(null);
                    appPalSig = '';
                    return renderApp(renderer, ctx, displayWidth, displayHeight, colors);
                }
            } else if (colors !== appColors) {
                appColors = colors;
            }
        }
        if (!resident) return false;
        if (!fastSnap) {
            recordGpuSnap(renderer, w, h, colors, sigBody, sig, appPalSig, appColourKey, currentModelCenter);
        }
        const fr = viewSpanOf(renderer, !stationDraw);
        const capC = resident.capCentre || currentModelCenter;
        const capCanvas = (typeof window !== 'undefined' && window.__ignoreCapCanvas)
            ? [displayWidth, displayHeight]
            : [resident.capW || displayWidth, resident.capH || displayHeight];
        _viewShiftScratch[0] = capC[0] - fr.centre[0];
        _viewShiftScratch[1] = capC[1] - fr.centre[1];
        _viewShiftScratch[2] = capC[2] - fr.centre[2];
        setViewTransform(spanFit(displayWidth, displayHeight, fr.half)
            / spanFit(capCanvas[0], capCanvas[1], resident.capHalf || fr.half),
            _viewShiftScratch);
        // ...and tell the renderer what the picture is actually drawn at. A pan
        // converts its drag from pixels to Angstrom with this, and on a GPU
        // frame the 2D block that normally sets it never runs - so without this
        // a pan after an Orient moves by the wrong amount. The tube GPU path
        // sets it for the same reason (core/mol.js).
        renderer._viewScale = drawScale() / pixelRatio;
        // THE CARTOON'S OWN OCCLUSION, when it is asked for. GPU only, and off
        // OFF UNTIL ASKED FOR, renderer.cartoonAO === true. It works and it is
        // calibrated (see CARTOON_AO_DENSITY), but it is a look being invented
        // rather than a pass being ported: the 2D cartoon has no occlusion, so
        // with it on by default the GPU switch would change the drawing.
        //
        // Its two constants are not the tube's. Density is the areal weight of
        // the kernel and a ribbon covers far more Angstrom per drawn thing than
        // a tube does; the self-bias is what stops a surface shading itself, so
        // for a slab it is about half the thickness rather than a tube radius -
        // with a floor, because the ribbon preset's thickness is 0.
        const rawWantAO = renderer.cartoonAO === true
            && renderer.shadowEnabled !== false
            // ...and never in a composed frame: see the tube's copy of this
            && !(compose && compose.z);
        const coarseAO = rawWantAO && isMotionCoarse(renderer, ctx, compose);
        const wantAO = rawWantAO && !coarseAO;
        if (coarseAO) {
            aoSkipsMotion++;
            renderer._needsAOSettle = true;
            if (typeof renderer._scheduleAOSettle === 'function') renderer._scheduleAOSettle();
        } else if (wantAO) {
            aoPasses++;
            renderer._needsAOSettle = false;
        }
        const aoOpts = wantAO ? {
            scale: drawScale(),
            strength: typeof renderer.shadowStrength === 'number' ? renderer.shadowStrength : 0.5,
            intensity: typeof renderer.shadowIntensity === 'number' ? renderer.shadowIntensity : 0.95,
            density: (typeof renderer.cartoonAODensity === 'number'
                ? renderer.cartoonAODensity : CARTOON_AO_DENSITY),
            selfBias: (typeof renderer.cartoonAOSelfBias === 'number'
                ? renderer.cartoonAOSelfBias
                : Math.max(0.8, (renderer.cartoonThickness || 0) * 0.5 + 0.5)),
            // how much of the colour the shadow may take at its darkest
            amount: (typeof renderer.cartoonAOAmount === 'number'
                ? renderer.cartoonAOAmount : CARTOON_AO_AMOUNT),
        } : null;
        // GHOSTED RESIDUES, WRITTEN INTO THE TEXTURE THE MESH IS ALREADY
        // TESTED AGAINST. Here rather than where the opacity is SET, because
        // the texture belongs to the mesh: ensureVisTexture fills it solid
        // whenever the structure's size changes, so a fade set before a
        // rebuild would be quietly undone. Applying it on the frame, against a
        // stamp, costs one comparison when nothing has moved.
        applyResidueOpacity(renderer);
        prm.renderer = renderer;
        const layers = (typeof window !== 'undefined') ? window.py2dmolLayers : null;
        const layersActive = !!(layers && typeof layers.hasActiveLayers === 'function' && layers.hasActiveLayers(renderer));
        const voVisible = !(targetInfo.mode === 'viewport-overlay' && !targetInfo.visible);
        if (voVisible) {
            const frCur = viewSpanOf(renderer, !stationDraw);
            setClipPlanes(renderer._viewSpaceClipPlanes ? renderer._viewSpaceClipPlanes(frCur.centre, currentRot()) : null);
            layerTargetFbo = layersActive ? layers.beginSceneTarget(activeW, activeH, renderer, compose, clipPlanesMeta) : null;
            prm.layerZPad = layersActive ? (zr) => layers.expandZRange(renderer, zr, frCur.centre) : null;
            try {
                drawResident(appCv, prm, aoOpts);
                if (layersActive && !(compose && compose.deferPresent)) {
                    layers.compositeAndPresent(renderer, {
                        fbo: layerTargetFbo,
                        w: activeW,
                        h: activeH,
                        vx: activeVX,
                        vy: activeVY,
                        displayWidth,
                        displayHeight,
                        rot: currentRot(),
                        scale: drawScale(),
                        centre: frCur.centre,
                        persp: isPersp(),
                        fl: focalLength(),
                        zRange: activeZRange,
                        clearAlpha,
                        paper: PAPER,
                        clip: { near: clipNear, far: clipFar, fade: clipFade },
                        clipPlanes: clipPlanesMeta,
                    });
                }
            } finally {
                layerTargetFbo = null;
                prm.layerZPad = null;
            }
        }
        if (!compose) renderer._pickPending = null;
        renderer._appPickPending = voVisible ? captureAppProjection(renderer, displayWidth, displayHeight) : null;
        // ...and onto the canvas the app owns, under whatever transform it is
        // holding, which is why this saves and restores it - or, presenting
        // directly, the layer is placed under that canvas and nothing is copied.
        finishRenderTarget(renderer, ctx, compose, targetInfo);
        return true;
    } catch (err) {
        // A FAILURE HERE FALLS BACK, it does not break the viewer. The 2D path
        // is still complete and still correct; the GPU is an accelerator.
        if (window.console) window.console.warn('cartoon GPU path unavailable:', err);
        window.__gpuLastError = String((err && err.message) || err);
        setAppState(null);
        clearResident();
        clearGL();
        // ...and the CANVAS with it. Keeping it means the next attempt asks a
        // dead context for a new one and gets the dead one back.
        appCv = null;
        return false;
    }
}

/* ------------------------------------------------- the tube instance buffer
 * One instance per drawn segment: its two ends in MODEL space, its radius in
 * Angstrom, and the colour core/mol.js already shaded. Ten floats.
 *
 * NOTHING IS CAPTURED. The cartoon path has to run the 2D renderer to find out
 * where its ribbon goes; a tube segment runs between two positions and that is
 * all it is, so the geometry comes straight off `rotatedCoords` un-rotated -
 * which is just `coords` centred, the same space the ribbon mesh lives in.
 */
/* WHAT FORCES THE INSTANCE BUFFER TO BE REBUILT.
 *
 * IDENTITY, NOT A DIGEST. The first version of this asked signatureOf and
 * hashed the colours, which is what the cartoon path does - and on a large
 * structure that is the frame. Measured at 320,000 positions: colourDigest
 * alone was ~9 ms of a ~20 ms frame, walking 300,000 colour objects to
 * establish that not one of them had changed.
 *
 * It can be answered by pointer comparison instead, and exactly, because
 * core/mol.js never edits any of these in place:
 *
 *  - `colors` is ALWAYS a fresh array out of _calculateSegmentColors /
 *    _calculatePlddtColors; there is no in-place recolour anywhere in the file.
 *  - `visiblePositions` is only ever assigned - null, a new Set, or a freshly
 *    combined one. Never .add/.delete/.clear on the live mask.
 *  - `segmentIndices` is rebuilt into a new array whenever it changes.
 *
 * So a changed pointer means changed contents, and an unchanged pointer means
 * unchanged contents. (The cartoon path's own digest carries a comment saying
 * the app "recomputes it in place, so the reference never moves". That is not
 * true of core/mol.js, and the cartoon path is paying an O(n) hash per frame
 * for the same reason this one was. Left alone here: it feeds a palette upload
 * decision, not a mesh rebuild, and is not this change's business.)
 *
 * What is NOT in the key, deliberately: the canvas size and the view. Every
 * number in an instance is model space - two endpoints in Angstrom, a radius in
 * Angstrom, a colour - so resizing the window does not invalidate one.
 *
 * `renderShadows` is the honest exception: when a caller does ask for the CPU
 * occlusion to be baked in, those numbers change with the view and the buffer
 * has to be rebuilt every frame. Nothing asks for it on this path - the GPU
 * computes its own - but the key must not claim otherwise.
 */
// 🔴 idOf() WAS HERE, AND IT IS GONE ON PURPOSE. It gave each object a stable
// small integer, which is a correct answer to "is this the same object" and the
// wrong question for every caller it had: a signature wants to know whether the
// picture changed, and the app hands it a NEW Set with the same members
// whenever the drawn set changes. Its three remaining callers - the hidden
// backbone, the shown bases and the element colours - all use setKeyOf below
// now, and the last of them was still carrying a comment saying "by identity,
// like the visibility mask" long after the mask itself had been moved off
// identity for exactly this reason.
//
// Left as a note rather than a function so the next hand reaching for an
// identity key finds the argument instead of the tool.

/**
 * WHAT A SET OF POSITIONS CONTAINS, not which object it is.
 *
 * The mask is rebuilt from the objects' own records whenever what is drawn
 * changes, so switching an object off and on again produces a Set with exactly
 * the same members and a different identity. Keyed by identity, the mesh then
 * counts as out of date for a picture it has already built - which is what
 * made every eye toggle a full rebuild even with the mesh kept.
 *
 * Order-independent (a Set has no order worth relying on) and cached against
 * the Set, because this runs on every frame and the walk is O(n): 17,550
 * members is about half a millisecond, once.
 */
const visDigests = new WeakMap();
function setKeyOf(set) {
    if (!set) return 'all';
    let d = visDigests.get(set);
    if (d === undefined) {
        let a = set.size >>> 0;
        let b = 2166136261 >>> 0;
        for (const i of set) {
            a = (a + Math.imul(i | 0, 2654435761)) >>> 0;
            b = (b ^ (i | 0)) >>> 0;
        }
        d = 'v' + set.size + ':' + a.toString(36) + ':' + b.toString(36);
        visDigests.set(set, d);
    }
    return d;
}
/* WHAT A COLOUR ARRAY CONTAINS, cached against the array.
 *
 * The tube's instances carry their own colours, so a recolour is a rebuild -
 * but so was coming BACK to a picture already built, because the app rebuilds
 * the colours from scratch whenever the drawn set changes and identity said
 * "different" about an identical list. Same argument as the visibility mask,
 * and the same answer: ask what is in it, once per array. The walk is O(n) and
 * happens only when a new array appears, not per frame - which is what made
 * hashing it per frame 9 ms of a 20 ms frame at 320,000 positions.
 */
const colourDigests = new WeakMap();
function colourKeyOf(colors) {
    if (!colors || !colors.length) return 'nocol';
    let d = colourDigests.get(colors);
    if (d === undefined) {
        let a = colors.length >>> 0;
        for (let i = 0; i < colors.length; i++) {
            const c = colors[i];
            if (!c) { a = (a * 31 + 7) >>> 0; continue; }
            a = (Math.imul(a, 16777619) ^ (((c.r | 0) << 16) | ((c.g | 0) << 8) | (c.b | 0))) >>> 0;
        }
        d = 'c' + colors.length + ':' + a.toString(36);
        colourDigests.set(colors, d);
    }
    return d;
}
let tubeShadowTick = 0;
// the key of the last tube whose plugins emitted triangles - see renderTubeApp
let tubeTriKey = null;
function tubeKeyOf(renderer, S) {
    if (S.renderShadows) return 'shaded:' + (++tubeShadowTick);
    return sharedGeometryKey(renderer).concat([
        // COLOUR IS GEOMETRY HERE, unlike the cartoon: an instance carries its
        // own colour, so a recolour is a rebuilt buffer either way and there is
        // no palette texture to repaint instead. By CONTENT (see colourKeyOf),
        // so coming back to a picture already built is an upload, not a build.
        colourKeyOf(S.colors),
        // how many of the ordered segments are actually drawn
        S.count,
        // ...and whether this tube draws the plugins: alone it does, as one
        // painter of a composed frame it does not - the cartoon half has them
        S.compose ? 'composed' : '',
    ]).join('|');
}

/* A TUBE IS A VALUE TOO.
 *
 * The cartoon mesh learned this the hard way - a restore that put back the
 * buffers and forgot the visibility texture drew half a structure - and the
 * tube kept the same shape of state loose: an instance buffer, a count, a
 * centre and a density, four module variables set by one function and read by
 * another. There is less of it and it costs less to rebuild, so this is not
 * about speed; it is that "everything a build decides" should be one thing
 * that one function installs, in both paths, so neither can grow a second
 * writer.
 *
 * The scratch array is REUSED between builds, so a captured value has to own a
 * copy - which is also what makes the spare slot honest.
 */
function tubeCacheKeyOf(renderer, sig) {
    return (renderer ? objIdOf(renderer) : '0') + '|' + sig;
}

function captureTube(sig) {
    if (!tubeLive || !sig) return null;
    const ck = tubeCacheKeyOf(tubeOwner, sig);
    return Object.assign({}, tubeLive, {
        sig,
        cacheKey: ck,
        owner: tubeOwner,
        glTubeBuf: isLiveGL(bufTube) ? bufTube : null,
        glVisTex: isLiveGL(visTex) ? visTex : null,
        glVisW: visW,
        glVisH: visH,
        glVisData: visData,
        glVisStamp: visStamp,
        glVisStateStamp: visStateStamp,
    });
}

function evictTubeCache(protectedKey) {
    if (meshCacheMaxEntries <= 0 || meshCacheMaxBytes <= 0) {
        const entries = Array.from(tubeCache.values());
        const sp = spareTube;
        spareTube = null;
        tubeCacheClear();
        for (const entry of entries) freeTubeGL(entry);
        if (sp) freeTubeGL(sp);
        return;
    }
    if (tubeCache.size <= meshCacheMaxEntries && tubeCacheBytesTotal <= meshCacheMaxBytes) return;
    const capEntries = effectiveMeshCacheMaxEntries();
    if (tubeCache.size <= capEntries && tubeCacheBytesTotal <= meshCacheMaxBytes) return;
    let liveOwners = null;
    const dropEntry = (k, e) => {
        tubeCacheDelete(k);
        if (spareTube === e) spareTube = null;
        freeTubeGL(e);
    };
    for (const [k, e] of tubeCache.entries()) {
        if (tubeCache.size <= capEntries && tubeCacheBytesTotal <= meshCacheMaxBytes) break;
        if (k === protectedKey) continue;
        if (!liveOwners) liveOwners = collectLiveOwners();
        const owner = e && e.owner;
        if (!(owner && liveOwners.has(owner) && owner._lastTubeCacheKey === k)) dropEntry(k, e);
    }
    for (const [k, e] of tubeCache.entries()) {
        if (tubeCache.size <= capEntries && tubeCacheBytesTotal <= meshCacheMaxBytes) break;
        if (k === protectedKey) continue;
        dropEntry(k, e);
    }
}

function activateTube(m, skipUnsharedRelease) {
    activeTubeEntry = null;
    activeCacheEntry = null;
    if (!m || !gl) return false;
    const reuseBuf = isLiveGL(m.glTubeBuf);
    if (reuseBuf) {
        if (!skipUnsharedRelease && bufTube && bufTube !== m.glTubeBuf && !isCachedTubeHandle('glTubeBuf', bufTube)) {
            dropGLBuf(bufTube);
        }
        bufTube = m.glTubeBuf;
    } else if (m.data) {
        if (!bufTube || isCachedTubeHandle('glTubeBuf', bufTube)) {
            bufTube = trackGL(gl.createBuffer());
        }
        gl.bindBuffer(gl.ARRAY_BUFFER, bufTube);
        gl.bufferData(gl.ARRAY_BUFFER, m.data, gl.STATIC_DRAW);
        if (m._inTubeCache) {
            decRef(cachedTubeRefs.glTubeBuf, m.glTubeBuf);
            incRef(cachedTubeRefs.glTubeBuf, bufTube);
        }
        m.glTubeBuf = bufTube;
    } else {
        return false;
    }
    if (isLiveGL(m.glVisTex) && m.glVisData && m.glVisW > 0 && m.glVisH > 0) {
        if (!skipUnsharedRelease && visTex && visTex !== m.glVisTex && !isCachedHandle('glVisTex', visTex)) {
            dropGLTex(visTex);
        }
        visTex = m.glVisTex;
        visW = m.glVisW;
        visH = m.glVisH;
        visData = m.glVisData;
        visStamp = m.glVisStamp || '';
        visStateStamp = m.glVisStateStamp || '';
    } else if (!skipUnsharedRelease && visTex && isCachedHandle('glVisTex', visTex)) {
        visTex = null; visW = 0; visH = 0; visData = null; visStamp = ''; visStateStamp = '';
    }
    tubeLive = m;
    tubeCount = m.count;
    tubeCentre = m.centre;
    tubeRange = m.range;
    tubeDensity = m.density;
    return m.count > 0;
}

function keepTube(sig, protectedKey) {
    if (meshCacheMaxEntries <= 0 || meshCacheMaxBytes <= 0) {
        spareTube = null;
        return;
    }
    if (activeTubeEntry && activeTubeEntry.sig === sig && activeTubeEntry._inTubeCache
        && activeTubeEntry === tubeLive && activeTubeEntry.glTubeBuf === bufTube
        && activeTubeEntry.glVisTex === visTex) {
        spareTube = activeTubeEntry;
        if (typeof window !== 'undefined') {
            window.__spareTube = activeTubeEntry._spareMeta
                || (activeTubeEntry._spareMeta = { sig: activeTubeEntry.sig, bytes: activeTubeEntry.bytes });
        }
        return;
    }
    const m = captureTube(sig);
    if (!m || m.bytes > meshCacheMaxBytes) {
        spareTube = null;
        return;
    }
    const ck = m.cacheKey;
    if (tubeCache.has(ck)) {
        const prev = tubeCache.get(ck);
        if (prev !== m) freeTubeGL(prev);
        tubeCacheDelete(ck);
    }
    spareTube = m;
    tubeCacheSet(ck, m);
    evictTubeCache(protectedKey);
    if (typeof window !== 'undefined') {
        window.__spareTube = spareTube
            ? (spareTube._spareMeta || (spareTube._spareMeta = { sig: spareTube.sig, bytes: spareTube.bytes }))
            : null;
    }
}

function restoreTube(sig, renderer) {
    const ck = tubeCacheKeyOf(renderer, sig);
    let m = (spareTube && spareTube.cacheKey === ck) ? spareTube : null;
    if (!m && tubeCache.has(ck)) m = tubeCache.get(ck);
    if (!m) return false;
    const capEntries = effectiveMeshCacheMaxEntries();
    const canKeepInPlace = !!(tubeCache.has(ck) && tubeCache.size < capEntries
        && tubeCacheBytesTotal <= meshCacheMaxBytes);
    if (canKeepInPlace) {
        const outReady = !!(activeTubeEntry && activeTubeEntry._inTubeCache
            && activeTubeEntry === tubeLive && activeTubeEntry.glTubeBuf === bufTube
            && activeTubeEntry.glVisTex === visTex);
        if (!outReady && tubeSig) keepTube(tubeSig, ck);
        spareTube = m;
        const ok = activateTube(m, outReady);
        activeTubeEntry = (ok && m._inTubeCache) ? m : null;
        if (!ok) spareTube = null;
        return ok;
    }
    if (tubeCache.has(ck)) tubeCacheDelete(ck);
    keepTube(tubeSig, ck);
    const ok = activateTube(m, false);
    activeTubeEntry = null;
    spareTube = ok ? m : null;
    return ok;
}

// ...the two before the residues are the ends' ball colours, and the two after
// them are the POSITIONS the segment runs between - carried so the tube can be
// ghosted the way the cartoon is. See uVis in VSTUBE.
const TUBE_FLOATS = 17;
function buildTube(renderer, S, plug) {
    if (!gl) return false;
    const co = renderer.coords || [];
    const n = co.length;
    const order = S.order || [];
    const cnt = Math.min(S.count === undefined ? order.length : S.count, order.length);
    if (!cnt || !n) { tubeCount = 0; tubeLive = null; return false; }
    // the centre the app subtracts before rotating, so this is the same model
    // space the cartoon mesh lives in
    let cx = 0; let cy = 0; let cz = 0;
    for (let i = 0; i < n; i++) { cx += co[i].x; cy += co[i].y; cz += co[i].z; }
    cx /= n; cy /= n; cz /= n;
    const lw = renderer.lineWidth || 3.0;
    // HOW MANY DRAWN SEGMENTS TOUCH EACH POSITION. An end shared with the next
    // segment is not an end of anything - the chain runs straight through it -
    // and a round outline cap there draws a rim between every pair of residues,
    // which is what makes a backbone read as a string of sausages rather than a
    // tube. The 2D pass has the same rule (shouldRoundEndpoint): the outline is
    // butt-capped along the chain and rounded only where the chain stops.
    // A COUNTER PER POSITION, in a typed array kept between rebuilds rather
    // than a fresh Map. The Map was 2n insertions of boxed integer keys and
    // measured 5.4 ms on 4UG0 against 0.3 for this; the array is cleared by
    // rewriting only the entries this pass touches, so clearing is free too.
    if (!tubeTouch || tubeTouch.length < n) tubeTouch = new Int32Array(n);
    const touch = tubeTouch;
    if (!tubeClaim || tubeClaim.length < n) tubeClaim = new Int32Array(n);
    const claim = tubeClaim;
    const jointCaps = renderer.cartoonJointCaps !== false;
    for (let k = 0; k < cnt; k++) {
        const sg2 = S.segments[order[k]];
        if (!sg2 || sg2.idx1 === undefined) continue;
        touch[sg2.idx1] = 0; touch[sg2.idx2] = 0;
        claim[sg2.idx1] = 0; claim[sg2.idx2] = 0;
    }
    for (let k = 0; k < cnt; k++) {
        const sg2 = S.segments[order[k]];
        // contacts are annotation laid ACROSS the chain, not links in it: they
        // must not turn a real chain terminus into an interior joint, and they
        // keep their own round ends
        if (!sg2 || sg2.idx1 === undefined || sg2.type === 'C') continue;
        touch[sg2.idx1]++;
        touch[sg2.idx2]++;
    }
    // WHICH SEGMENT OWNS EACH JOINT'S BALL: the one that STARTS there.
    //
    // The 2D pass paints along the chain and the LATER segment's cap covers
    // the earlier one, so what shows at a joint is the OUTGOING segment's ball.
    // Claiming on first come gave it to the incoming one instead - the same
    // picture with the two colours the other way round, which is what did not
    // match. Claimed here rather than in the emit below because the incoming
    // segment reaches the position first there and would take it.
    //
    // claim holds the owner's slot as k + 1, so 0 still means unclaimed.
    for (let k = 0; k < cnt; k++) {
        const sg2 = S.segments[order[k]];
        if (!sg2 || sg2.idx1 === undefined || sg2.type === 'C') continue;
        if (touch[sg2.idx1] > 1 && claim[sg2.idx1] === 0) claim[sg2.idx1] = k + 1;
    }
    // ...and a joint where NOTHING starts - two chains meeting head to head -
    // still needs an owner, or both sides give up the ball and the tie is back.
    for (let k = 0; k < cnt; k++) {
        const sg2 = S.segments[order[k]];
        if (!sg2 || sg2.idx1 === undefined || sg2.type === 'C') continue;
        if (touch[sg2.idx2] > 1 && claim[sg2.idx2] === 0) claim[sg2.idx2] = k + 1;
    }
    // EACH SEGMENT'S FINAL COLOUR AND WHERE ITS INSTANCE LANDED, so a joint can
    // be given one colour after the fact. Both are per k, and the emit skips
    // some segments, so the slot is not the loop index.
    const colOf = new Float64Array(cnt);
    const slotOf = new Int32Array(cnt).fill(-1);
    // REUSED. At 30,000 segments this is a 1.5 MB allocation, and it was being
    // made every frame to hold bytes that had not changed.
    const nPlug = plug ? plug.lines.length + plug.dots.length : 0;
    const need = (cnt + nPlug) * TUBE_FLOATS;
    if (!tubeData || tubeData.length < need) tubeData = new Float32Array(need);
    const data = tubeData;
    let o = 0;
    let count = 0;
    let rad = 0;
    for (let k = 0; k < cnt; k++) {
        const idx = order[k];
        const sg = S.segments[idx];
        if (!sg) continue;
        const i1 = sg.idx1;
        const i2 = sg.idx2;
        if (i1 === undefined || i2 === undefined || i1 >= n || i2 >= n) continue;
        const base = S.colors && S.colors[idx];
        if (!base) continue;
        // THE LOOP'S OWN COLOUR, arrived at the same way: a contact stays bright
        // and flat, everything else is tinted toward white by the occlusion it
        // sits under and then multiplied down by it.
        let r = base.r / 255;
        let g = base.g / 255;
        let b = base.b / 255;
        if (sg.type !== 'C' && S.renderShadows) {
            const tf = (0.50 * S.tints[idx]) / 3;
            r += (1 - r) * tf; g += (1 - g) * tf; b += (1 - b) * tf;
            const sf = 0.20 + 0.80 * S.shadows[idx];
            r *= sf; g *= sf; b *= sf;
        }
        const wm = renderer._calculateSegmentWidthMultiplier
            ? renderer._calculateSegmentWidthMultiplier(S.segData && S.segData[idx], sg) : 1;
        const a = co[i1];
        const c2 = co[i2];
        data[o++] = a.x - cx; data[o++] = a.y - cy; data[o++] = a.z - cz;
        data[o++] = c2.x - cx; data[o++] = c2.y - cy; data[o++] = c2.z - cz;
        data[o++] = Math.max(0.02, lw * wm * 0.5);      // radius, Angstrom
        data[o++] = r * 255; data[o++] = g * 255; data[o++] = b * 255;
        // a free end gets a cap. Written out rather than through a closure
        // built per segment, which is what it was.
        // WHO CARRIES THE CAP AT A JOINT.
        //
        // The 2D pass lays a filled outline disc at every interior joint - for
        // whichever segment is drawn FIRST there - and the neighbours' fills
        // cover all but the outside of the elbow. That rim around every bend is
        // the biggest single difference between the two outlines: 490 of 1TIM's
        // 984 segment ends, 17,353 of 4UG0's 34,896.
        //
        // Letting BOTH segments round at a joint does not reproduce it - they
        // fight, and print the arc across the joint that the butt cut exists to
        // stop (measured: six times the interior marks). Only ONE may carry it.
        //
        // Which one does not matter, and that is what makes this portable. The
        // two share the position, so they would draw the SAME disc - same
        // centre, same radius, same depth - where the 2D pass has to pick the
        // back-most because it paints in order. So the owner is simply the
        // first segment to reach the position here: deterministic, independent
        // of the view, and therefore no reason to rebuild when the model turns.
        //
        // 2 marks a joint cap, 1 a free end. They differ in depth - see uCapZ.
        // ...AND THE CLAIM IS MADE WHETHER OR NOT THE OUTLINE WANTS IT. The
        // owner's round FILL is what closes the elbow now that the other side
        // is cut square there, so a joint always needs an owner; 3 is that
        // owner with no outline arc, which is what cartoonJointCaps = false
        // asks for. Gating the claim itself on the flag left both sides butt-
        // cut and opened a notch at every bend.
        const isC = sg.type === 'C';
        const jointOwn = jointCaps ? 2 : 3;
        let cA = 0, cB = 0;
        if (isC || touch[i1] <= 1) cA = 1;
        else if (claim[i1] === k + 1) cA = jointOwn;
        if (isC || touch[i2] <= 1) cB = 1;
        else if (claim[i2] === k + 1) cB = jointOwn;
        data[o++] = cA;
        data[o++] = cB;
        data[o++] = isC ? 1 : 0;                        // annotation: no shading
        // THE BALL COLOUR AT EACH END, its own for now. A joint's two segments
        // are patched to share the owner's below, once every segment's colour
        // has been worked out - the owner may be a segment this loop has not
        // reached yet, and its colour is not simply its palette entry: the
        // occlusion tint above is per segment.
        const packed = (Math.round(r * 255) * 65536) + (Math.round(g * 255) * 256)
            + Math.round(b * 255);
        colOf[k] = packed;
        slotOf[k] = count;
        data[o++] = packed;
        data[o++] = packed;
        // WHICH TWO RESIDUES THIS SEGMENT RUNS BETWEEN. Both, not one: a
        // segment spanning a ghosted residue and a solid one is half of each,
        // and taking a single end would snap it to whichever end was written.
        data[o++] = i1;
        data[o++] = i2;
        count++;
        const dax = a.x - cx; const day = a.y - cy; const daz = a.z - cz;
        const da = dax * dax + day * day + daz * daz;
        if (da > rad) rad = da;
        const dbx = c2.x - cx; const dby = c2.y - cy; const dbz = c2.z - cz;
        const db = dbx * dbx + dby * dby + dbz * dbz;
        if (db > rad) rad = db;
    }
    // ...AND NOW GIVE EACH JOINT ONE COLOUR. Both segments meeting at an atom
    // paint the ball there in the owner's colour, so the depth buffer's choice
    // between their two surfaces stops being visible: there is no colour
    // boundary inside the lens for it to place. See the fragment shader.
    for (let k = 0; k < cnt; k++) {
        const slot = slotOf[k];
        if (slot < 0) continue;
        const sg2 = S.segments[order[k]];
        if (!sg2 || sg2.type === 'C') continue;
        const at = slot * TUBE_FLOATS;
        const ownA = claim[sg2.idx1] - 1;
        const ownB = claim[sg2.idx2] - 1;
        if (ownA >= 0 && slotOf[ownA] >= 0) data[at + 13] = colOf[ownA];
        if (ownB >= 0 && slotOf[ownB] >= 0) data[at + 14] = colOf[ownB];
    }
    // A PLUGIN'S LINES AND BALLS ARE CAPSULES TOO (parts/plugins.js
    // collectModel): model-space endpoints - a ball's two coincide - a radius
    // in Angstrom and a colour, which is every byte an instance holds. Free
    // round ends; residue -1, owned by no residue; and 1 in the annotation
    // slot, flat and unshaded like a contact - or 2 where the plugin asked for
    // no ink, which VSTUBE reads as "no rim".
    // THEIR REACH DOES NOT JOIN THE DEPTH RANGE, unlike the cartoon's
    // (buildMeshPart). The tube writes gl_FragDepth CLAMPED into the range, so
    // a piece beyond the structure's depth sorts to the front or the back of
    // it - which is the right order against the structure - and is never cut
    // off; stretching the range would only spend the structure's own depth
    // precision. Measured: a cube 2.9x the structure's radius draws the same
    // with and without the fold.
    if (plug) {
        const put = (pa, pb, rr, cc, ink) => {
            data[o++] = pa[0] - cx; data[o++] = pa[1] - cy; data[o++] = pa[2] - cz;
            data[o++] = pb[0] - cx; data[o++] = pb[1] - cy; data[o++] = pb[2] - cz;
            data[o++] = Math.max(0.02, rr);
            data[o++] = cc.r; data[o++] = cc.g; data[o++] = cc.b;
            data[o++] = 1; data[o++] = 1;
            data[o++] = ink ? 1 : 2;
            const packed = (cc.r * 65536) + (cc.g * 256) + cc.b;
            data[o++] = packed; data[o++] = packed;
            data[o++] = -1; data[o++] = -1;
            count++;
        };
        for (const ln of plug.lines) put(ln.a, ln.b, ln.rad, ln.c, ln.ink);
        for (const dt of plug.dots) put(dt.p, dt.p, dt.rad, dt.c, dt.ink);
    }
    rad = Math.sqrt(rad) + 2;    // room for the capsule's own bulge
    // HOW MANY SEGMENTS PER SQUARE ANGSTROM the occlusion pass should assume.
    // Each of its taps stands for a patch of the sampling disc, and what the
    // CPU sums over that patch is SEGMENTS - so the two only agree if the pass
    // is told the areal density.
    //
    // MEASURED, THIS WAS THE THING MAKING STRUCTURES DISAGREE. It used to be
    // count / (pi * rad^2) with rad the distance to the FARTHEST atom - an
    // extreme, so one long loop set it for the whole structure and the density,
    // which goes as 1/r^2, collapsed for the bulk nowhere near it. On Q5VSL9
    // the farthest CA is 77.9 A out against an RMS radius of 35.7.
    //
    // Replacing the extreme with the RMS radius fixes that much, and measuring
    // what the shader actually NEEDS says to go further. Sweeping the gain
    // against the 2D pass on six structures from 75 to 311,880 segments, the
    // product the shader consumes - density x gain - comes out essentially
    // constant, while the measured density does not:
    //
    //     1UBQ      75 seg   required product 0.173
    //     3CHY     127                        0.160
    //     1TIM     492                        0.181
    //     Q5VSL9   836                        0.187
    //     4UG0  17,448                        0.127
    //     3J3Q 311,880                        0.162
    //
    // 1.5x across the set, against 4.3x for the RMS density and 5.3x for the
    // old one. So the measurement was contributing the variance rather than
    // removing it, and the honest value is a constant. The occlusion estimate
    // already responds to crowding on its own - a tap in a crowded structure
    // hits something nearer - which is presumably why scaling it by crowding
    // a second time overshot.
    //
    // tubeAOGain still multiplies this, so it stays the knob it was.
    // HOW MANY TIMES THE INSTANCE DATA HAS BEEN BUILT, for the probes: a
    // restore that quietly rebuilt would otherwise look identical.
    if (typeof window !== 'undefined') {
        window.__tubeBuilds = (window.__tubeBuilds || 0) + 1;
    }
    // ...and everything this build decided goes in as ONE value. `data` is the
    // scratch array and is written over by the next build, so the value takes
    // a copy of exactly the bytes it uses.
    const bytes = data.slice(0, o);
    if (!bufTube || isCachedTubeHandle('glTubeBuf', bufTube)) {
        bufTube = trackGL(gl.createBuffer());
    }
    gl.bindBuffer(gl.ARRAY_BUFFER, bufTube);
    gl.bufferData(gl.ARRAY_BUFFER, bytes, gl.STATIC_DRAW);
    if (visTex && isCachedHandle('glVisTex', visTex)) {
        visTex = null; visW = 0; visH = 0; visData = null; visStamp = ''; visStateStamp = '';
    }
    const cpuKeep = (bytes.byteLength <= MESH_KEEP_MAX_BYTES) ? bytes : null;
    return activateTube({
        data: cpuKeep, count, centre: [cx, cy, cz],
        range: [-rad, rad],
        density: TUBE_AO_DENSITY, bytes: bytes.byteLength,
        glTubeBuf: bufTube,
        owner: renderer,
    });
}

/* Two passes, outline then fill, exactly the order the 2D pass strokes them in
 * per segment - only here the depth buffer does the sorting, so all the
 * outlines can go down first and every tube is still outlined against whatever
 * is behind it. The outline is pushed away from the eye so a segment's own fill
 * wins where the two coincide.
 */
function drawTube(cv, renderer, prm) {
    if (!gl || !tubeCount) return false;
    timerOn = (typeof window !== 'undefined' && window.__gpuTimers === true);
    // DEVICE PIXELS PER DISPLAY PIXEL, measured against the display size THIS
    // frame is for. renderer.displayWidth is the screen's, and an export is a
    // different size entirely: read from it, a 300 dpi export scaled the tube
    // by the ratio between the two and drew the structure three times too
    // large. The caller passes the size it is drawing at.
    const dw = (prm && prm.displayWidth > 0 ? prm.displayWidth : 0)
        || renderer.displayWidth || activeW;
    const ratio = dw > 0 ? activeW / dw : 1;
    ensureTubeProg();
    gl.useProgram(progTube);
    const ulT = getPTubeULocs(progTube);
    const outW = (renderer.outlineMode !== 'none')
        ? Math.max(0, prm.outlineWidthPx || 0) : 0;
    const dstFbo = layerTargetFbo || null;
    const dstVX = dstFbo ? 0 : activeVX;
    const dstVY = dstFbo ? 0 : activeVY;
    const dstToScreen = !dstFbo;
    const rawWantAO = renderer.shadowEnabled !== false;
    const coarseAO = rawWantAO && !!(prm && prm.motionCoarse);
    const wantAO = rawWantAO && !coarseAO && ensureOcc(activeW, activeH);
    if (!wantAO) {
        if (dstFbo) gl.bindFramebuffer(gl.FRAMEBUFFER, dstFbo);
        setActiveViewport(dstVX, dstVY, activeW, activeH, dstToScreen);
        gl.uniform2f(ulT.uViewportOrg, dstVX, dstVY);
        gl.enable(gl.DEPTH_TEST);
        gl.depthFunc(gl.LESS);
        gl.depthMask(true);
        if (!composeKeepFrame) {
            clearToPaper();
            gl.clearDepth(1.0);
            gl.clear(gl.COLOR_BUFFER_BIT | gl.DEPTH_BUFFER_BIT);
        }
    }
    const stride = TUBE_FLOATS * 4;
    const tubeVao = getOrCreateVAO(progTube, bufTube, () => {
        const bind = (name, size, off) => {
            const l = aLoc(progTube, name);
            if (l < 0) return;
            gl.enableVertexAttribArray(l);
            gl.vertexAttribPointer(l, size, gl.FLOAT, false, stride, off);
            gl.vertexAttribDivisor(l, 1);
        };
        bind('aP0', 3, 0); bind('aP1', 3, 12); bind('aRad', 1, 24); bind('aTCol', 3, 28);
        bind('aCapA', 1, 40); bind('aCapB', 1, 44); bind('aNoAO', 1, 48);
        bind('aJCol', 2, 52);
        bind('aResA', 1, 60); bind('aResB', 1, 64);
    });
    const R = currentRot();
    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D, visTex);
    gl.uniform1i(ulT.uVis, 0);
    gl.uniform1f(ulT.uVisW, visTex ? visW : 0);
    gl.uniform1f(ulT.uVisN, (resMap && resMap.nBase) ? resMap.nBase : 1);
    uploadStateUniforms(progTube, renderer, true);
    gl.uniformMatrix3fv(ulT.uRot, false, setRotMat3(R));
    gl.uniform2f(ulT.uSize, activeW, activeH);
    const fr = viewSpanOf(renderer, true);
    const sx = tubeCentre[0] - fr.centre[0];
    const sy = tubeCentre[1] - fr.centre[1];
    const sz = tubeCentre[2] - fr.centre[2];
    gl.uniform3f(ulT.uShift, sx, sy, sz);
    const dzTube = R[2][0] * sx + R[2][1] * sy + R[2][2] * sz;
    let zrTube = composeZ || [tubeRange[0] + dzTube, tubeRange[1] + dzTube];
    if (!composeZ && prm && prm.layerZPad) zrTube = prm.layerZPad(zrTube);
    activeZRange = zrTube;
    gl.uniform2f(ulT.uZRange, zrTube[0], zrTube[1]);
    gl.uniform1f(ulT.uScale, (renderer._viewScale || 1) * ratio);
    uploadClip(progTube, (renderer._viewScale || 1) * ratio);
    gl.uniform1f(ulT.uPersp, isPersp() ? 1 : 0);
    gl.uniform1f(ulT.uFL, focalLength());
    gl.uniform1f(ulT.uRatio, ratio);
    gl.uniform1f(ulT.uDepthCue, 0);
    gl.uniform2f(ulT.uSizeF, activeW, activeH);

    if (coarseAO) {
        aoSkipsMotion++;
        renderer._needsAOSettle = true;
        if (typeof renderer._scheduleAOSettle === 'function') renderer._scheduleAOSettle();
    } else if (wantAO) {
        aoPasses++;
        renderer._needsAOSettle = false;
    }
    const useG = !dstFbo && !!gFbo && !composeZ && !(prm && prm.layerZPad);
    if (wantAO) {
        gl.bindFramebuffer(gl.FRAMEBUFFER, zFbo);
        setActiveViewport(0, 0, activeW, activeH);
        gl.uniform2f(ulT.uViewportOrg, 0, 0);
        gl.enable(gl.DEPTH_TEST); gl.depthMask(true);
        gl.clearColor(-1e9, 0, 0, 1);
        gl.clear(gl.COLOR_BUFFER_BIT | gl.DEPTH_BUFFER_BIT);
        gl.uniform1f(ulT.uZOnly, 1);
        gl.uniform1f(ulT.uUseAO, 0);
        gl.uniform1f(ulT.uGrowPx, 0);
        gl.uniform1f(ulT.uPushZ, 0);
        gl.uniform1f(ulT.uSkirtZ, 0);
        gl.uniform1f(ulT.uEndCaps, 1);
        gl.uniform1f(ulT.uCapZ, 0);
        gl.uniform1f(ulT.uDarken, 1.0);
        gl.uniform1f(ulT.uLit, 0);
        const tmZ = tmStart('1-prepass');
        gl.drawElementsInstanced(gl.TRIANGLES, 6, gl.UNSIGNED_BYTE, 0, tubeCount);
        tmEnd(tmZ);
        gl.bindVertexArray(null);

        runOcclusion(cv, {
            scale: (renderer._viewScale || 1) * ratio,
            strength: typeof renderer.shadowStrength === 'number' ? renderer.shadowStrength : 0.5,
            intensity: typeof renderer.shadowIntensity === 'number' ? renderer.shadowIntensity : 0.95,
            density: tubeDensity
                * (typeof renderer.tubeAOGain === 'number' ? renderer.tubeAOGain : AO_GAIN),
            selfBias: Math.max(0.6, (renderer.lineWidth || 3) * 0.5 * 1.1),
        });

        gl.useProgram(progTube);
        gl.bindVertexArray(tubeVao);
        const destX = useG ? 0 : dstVX;
        const destY = useG ? 0 : dstVY;
        gl.bindFramebuffer(gl.FRAMEBUFFER, useG ? gFbo : dstFbo);
        gl.activeTexture(gl.TEXTURE1);
        gl.bindTexture(gl.TEXTURE_2D, aoTex2);
        gl.uniform1i(ulT.uAOTex, 1);
        setActiveViewport(destX, destY, activeW, activeH, !useG && dstToScreen);
        gl.uniform2f(ulT.uViewportOrg, destX, destY);
        gl.uniform2f(ulT.uAOTexel, 1 / occTexW, 1 / occTexH);
        gl.uniform2f(ulT.uAOUVMax,
            (activeW - 0.5) / occTexW, (activeH - 0.5) / occTexH);
        gl.enable(gl.DEPTH_TEST);
        gl.depthMask(true);
        if (useG) gl.depthFunc(gl.LEQUAL);
        if (!composeKeepFrame) {
            clearToPaper();
            gl.clear(gl.COLOR_BUFFER_BIT | (useG ? 0 : gl.DEPTH_BUFFER_BIT));
        }
    }
    gl.uniform1f(ulT.uZOnly, 0);
    gl.uniform1f(ulT.uUseAO, wantAO ? 1 : 0);
    gl.uniform1f(ulT.uDepthCue, renderer.cartoonTubeDepthCue === true && !wantAO ? 1 : 0);
    gl.uniform1f(ulT.uGrowPx, outW * 0.5);
    gl.uniform1f(ulT.uPushZ, 0.0008);
    gl.uniform1f(ulT.uSkirtZ, typeof renderer.cartoonSkirtZ === 'number'
        ? renderer.cartoonSkirtZ : SKIRT_Z);
    gl.uniform1f(ulT.uEndCaps, renderer.outlineMode === 'partial' ? 0 : 1);
    gl.uniform1f(ulT.uCapZ, typeof renderer.cartoonCapZ === 'number' ? renderer.cartoonCapZ : CAP_Z);
    gl.uniform1f(ulT.uDarken, 0.7);
    gl.uniform1f(ulT.uLit,
        renderer.cartoonTubeLit === true ? 1 : 0);
    const tmF = tmStart('4-draw');
    gl.drawElementsInstanced(gl.TRIANGLES, 6, gl.UNSIGNED_BYTE, 0, tubeCount);
    tmEnd(tmF);
    gl.bindVertexArray(null);
    if (wantAO && useG) {
        const tmC = tmStart('5-copy');
        gl.bindFramebuffer(gl.FRAMEBUFFER, null);
        setActiveViewport(activeVX, activeVY, activeW, activeH, true);
        gl.disable(gl.DEPTH_TEST);
        ensureOccProgs(true);
        gl.useProgram(progCopy);
        gl.activeTexture(gl.TEXTURE0);
        gl.bindTexture(gl.TEXTURE_2D, cTex);
        gl.uniform1i(uLoc(progCopy, 'uSrc'), 0);
        gl.uniform2f(uLoc(progCopy, 'uViewportOrg'), activeVX, activeVY);
        gl.drawArrays(gl.TRIANGLES, 0, 3);
        gl.enable(gl.DEPTH_TEST);
        tmEnd(tmC);
        gl.depthFunc(gl.LESS);
        gl.depthMask(true);
    }
    tmCollect();
    return true;
}
// The two offscreen targets, at the drawing buffer's own size. Recreated only
// when that size changes.
//
// IT BORROWS THE ACTIVE TEXTURE UNIT AND MUST GIVE IT BACK. Every texture it
// makes is bound to whatever unit is current, and the unit that is current here
// is the fills program's uVis - so on the frame that allocates these, the
// visibility map became a depth texture, every residue read as hidden, and the
// cartoon's depth prepass came out EMPTY: no depth field, therefore no shadow,
// at any density. It resized on the first AO frame and again on every canvas
// resize, which is exactly the frame anyone looks at.
function ensureOcc(w, h) {
    if (!occExtChecked) {
        occExtChecked = true;
        occOk = !!gl.getExtension('EXT_color_buffer_float');
    }
    if (!occOk) return false;
    occW = w; occH = h;
    if (zFbo && occTexW >= w && occTexH >= h) return true;
    const maxDim = maxGLBackingDim();
    if (w > maxDim || h > maxDim) return false;
    const bw = Math.max(occTexW || 0, bucketDim(w));
    const bh = Math.max(occTexH || 0, bucketDim(h));
    const hadBound = gl.getParameter(gl.TEXTURE_BINDING_2D);
    const tex = (fmt, type, internal) => {
        const t = gl.createTexture();
        gl.bindTexture(gl.TEXTURE_2D, t);
        gl.texImage2D(gl.TEXTURE_2D, 0, internal, bw, bh, 0, fmt, type, null);
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST);
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST);
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
        return t;
    };
    if (cTex) gl.deleteTexture(cTex);
    if (gFbo) gl.deleteFramebuffer(gFbo);
    cTex = null; gFbo = null;
    if (zTex) gl.deleteTexture(zTex);
    if (aoTex) gl.deleteTexture(aoTex);
    if (aoTex2) gl.deleteTexture(aoTex2);
    if (aoFbo2) gl.deleteFramebuffer(aoFbo2);
    if (zRb) gl.deleteRenderbuffer(zRb);
    if (zFbo) gl.deleteFramebuffer(zFbo);
    if (aoFbo) gl.deleteFramebuffer(aoFbo);
    zTex = tex(gl.RED, gl.FLOAT, gl.R32F);
    aoTex = tex(gl.RG, gl.UNSIGNED_BYTE, gl.RG8);
    aoTex2 = tex(gl.RG, gl.UNSIGNED_BYTE, gl.RG8);
    // A REAL DEPTH BUFFER FOR THE PREPASS. The capsules resolve their own
    // overlaps with gl_FragDepth; without somewhere to write it the nearest
    // surface is whichever segment happened to be drawn last.
    zRb = gl.createRenderbuffer();
    gl.bindRenderbuffer(gl.RENDERBUFFER, zRb);
    gl.renderbufferStorage(gl.RENDERBUFFER, gl.DEPTH_COMPONENT24, bw, bh);
    zFbo = gl.createFramebuffer();
    gl.bindFramebuffer(gl.FRAMEBUFFER, zFbo);
    gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, zTex, 0);
    gl.framebufferRenderbuffer(gl.FRAMEBUFFER, gl.DEPTH_ATTACHMENT, gl.RENDERBUFFER, zRb);
    const okZ = gl.checkFramebufferStatus(gl.FRAMEBUFFER) === gl.FRAMEBUFFER_COMPLETE;
    aoFbo = gl.createFramebuffer();
    gl.bindFramebuffer(gl.FRAMEBUFFER, aoFbo);
    gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, aoTex, 0);
    const okA = gl.checkFramebufferStatus(gl.FRAMEBUFFER) === gl.FRAMEBUFFER_COMPLETE;
    aoFbo2 = gl.createFramebuffer();
    gl.bindFramebuffer(gl.FRAMEBUFFER, aoFbo2);
    gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, aoTex2, 0);
    const okB = gl.checkFramebufferStatus(gl.FRAMEBUFFER) === gl.FRAMEBUFFER_COMPLETE;
    // THE PICTURE, WITH THE PREPASS'S DEPTH BUFFER ALREADY IN IT.
    //
    // A renderbuffer can be attached to more than one framebuffer, and that one
    // fact is the optimisation: the prepass leaves zRb holding the depth of
    // every visible surface, so the draw that follows can test against a
    // COMPLETE depth buffer instead of building one as it goes. With the
    // conservative-depth quad in front of it, the hardware then rejects a
    // hidden capsule before its fragment shader runs - all of them, not just
    // the ones that happen to be drawn after their occluder.
    //
    // The cost is that the picture lands in a texture and has to be blitted to
    // the canvas, which is one full-screen copy the GPU does in its sleep.
    cTex = tex(gl.RGBA, gl.UNSIGNED_BYTE, gl.RGBA8);
    gFbo = gl.createFramebuffer();
    gl.bindFramebuffer(gl.FRAMEBUFFER, gFbo);
    gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, cTex, 0);
    gl.framebufferRenderbuffer(gl.FRAMEBUFFER, gl.DEPTH_ATTACHMENT, gl.RENDERBUFFER, zRb);
    const okG = gl.checkFramebufferStatus(gl.FRAMEBUFFER) === gl.FRAMEBUFFER_COMPLETE;
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    occTexW = bw; occTexH = bh; occAllocs++;
    gl.bindTexture(gl.TEXTURE_2D, hadBound);
    if (!okZ || !okA || !okB) { occOk = false; occTexW = 0; occTexH = 0; return false; }
    if (!okG) { gFbo = null; }      // the draw then goes straight to the canvas
    return true;
}

function drawTubeInstances() {
    gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, quadIdx);
    gl.drawElementsInstanced(gl.TRIANGLES, 6, gl.UNSIGNED_BYTE, 0, tubeCount);
}

/* The tube style's app entry. Same contract as renderApp: draws into the
 * offscreen WebGL canvas and blits, returns false for anything it cannot do so
 * the 2D path takes the frame instead.
 *
 * The instance buffer is rebuilt when the geometry or the COLOURS change - and
 * for this style the colours are most of it, because they carry the screen-space
 * occlusion core/mol.js computes and caches. That cache is rebuilt when a
 * gesture settles, so during a drag the digest is unchanged and the frame is one
 * uniform and two draw calls.
 */
function fastMatchTubeSnap(r, S) {
    const s = r._tubeFastSnap;
    if (!s || !S || S.renderShadows) return null;
    if (hasActivePlugin(r)) return null;
    if (r.shownObjects != null || (r.overlayState && r.overlayState.enabled)
        || (r.multiState && r.multiState.enabled)) return null;
    const o = r.objectsData && r.objectsData[r.currentObjectName];
    if (s.objName !== r.currentObjectName || s.o !== o || s.frame !== r.currentFrame) return null;
    if (o && (o.color || o.sse || o.pairs || (o.contacts && o.contacts.length > 0))) return null;
    const co = r.coords;
    const coLen = co ? co.length : 0;
    if (s.coords !== co || s.coordsLen !== coLen) return null;
    if (coLen > 0) {
        const p0 = co[0], pm = co[coLen >> 1], pe = co[coLen - 1];
        if (s.p0 !== p0 || s.pm !== pm || s.pe !== pe) return null;
        if (p0 && (p0.x !== s.p0x || p0.y !== s.p0y || p0.z !== s.p0z)) return null;
        if (pm && (pm.x !== s.pmx || pm.y !== s.pmy || pm.z !== s.pmz)) return null;
        if (pe && (pe.x !== s.pex || pe.y !== s.pey || pe.z !== s.pez)) return null;
    }
    const segLen = r.segmentIndices ? r.segmentIndices.length : -1;
    if (s.segLen !== segLen) return null;
    const vp = r.visiblePositions;
    if (s.visPos !== vp || s.visPosSize !== (vp ? vp.size : -1)) return null;
    if (s.scMap !== r.sidechainMap || s.scSize !== (r.sidechainMap ? r.sidechainMap.size : 0)) return null;
    const shownSc = r.shownSidechainSet ? r.shownSidechainSet() : null;
    if (s.shownSc !== shownSc || s.shownScSize !== (shownSc ? shownSc.size : -1)) return null;
    const bb = r.backboneHiddenSet ? r.backboneHiddenSet() : (o && o.hiddenBackbone);
    if (s.bb !== bb || s.bbSize !== (bb ? bb.size : -1)) return null;
    if (s.lineWidth !== r.lineWidth || s.contactWidth !== r.contactWidth) return null;
    if (s.colors !== S.colors || s.count !== S.count || s.compose !== !!S.compose) return null;
    return s;
}

function recordTubeSnap(r, S, key, ck) {
    if (!S || S.renderShadows || hasActivePlugin(r)) return;
    if (r.shownObjects != null || (r.overlayState && r.overlayState.enabled)
        || (r.multiState && r.multiState.enabled)) return;
    const o = r.objectsData && r.objectsData[r.currentObjectName];
    if (o && (o.color || o.sse || o.pairs || (o.contacts && o.contacts.length > 0))) return;
    const co = r.coords;
    const coLen = co ? co.length : 0;
    const p0 = coLen > 0 ? co[0] : null;
    const pm = coLen > 0 ? co[coLen >> 1] : null;
    const pe = coLen > 0 ? co[coLen - 1] : null;
    const vp = r.visiblePositions;
    const shownSc = r.shownSidechainSet ? r.shownSidechainSet() : null;
    const bb = r.backboneHiddenSet ? r.backboneHiddenSet() : (o && o.hiddenBackbone);
    let rm = r._gpuResMap;
    if (!rm) rm = (r._gpuResMap = { nBase: coLen, sidechainMap: r.sidechainMap || null });
    else { rm.nBase = coLen; rm.sidechainMap = r.sidechainMap || null; }
    r._tubeFastSnap = {
        objName: r.currentObjectName, o, frame: r.currentFrame,
        coords: co, coordsLen: coLen, p0, pm, pe,
        p0x: p0 ? p0.x : 0, p0y: p0 ? p0.y : 0, p0z: p0 ? p0.z : 0,
        pmx: pm ? pm.x : 0, pmy: pm ? pm.y : 0, pmz: pm ? pm.z : 0,
        pex: pe ? pe.x : 0, pey: pe ? pe.y : 0, pez: pe ? pe.z : 0,
        segLen: r.segmentIndices ? r.segmentIndices.length : -1,
        visPos: vp, visPosSize: vp ? vp.size : -1,
        scMap: r.sidechainMap, scSize: r.sidechainMap ? r.sidechainMap.size : 0,
        shownSc, shownScSize: shownSc ? shownSc.size : -1,
        bb, bbSize: bb ? bb.size : -1,
        lineWidth: r.lineWidth, contactWidth: r.contactWidth,
        colors: S.colors, count: S.count, compose: !!S.compose,
        key, ck, resMap: rm,
    };
}

function renderTubeApp(renderer, ctx, displayWidth, displayHeight, S) {
    if (typeof document === 'undefined') return false;
    const compose = S && S.compose;
    composeKeepFrame = !!(compose && compose.keep);
    composeZ = (compose && compose.z) || null;
    if (!ctx || !ctx.canvas || !ctx.drawImage || ctx.getSerializedSvg) return false;
    const w = ctx.canvas.width;
    const h = ctx.canvas.height;
    if (!(w > 0 && h > 0)) return false;
    try {
        let hadGl = !!gl;
        if (!ensureAppCanvasAndGL(renderer, ctx, w, h, compose)) { availCache = false; return false; }
        let targetInfo = prepareRenderTarget(renderer, ctx, w, h, compose);
        if (!targetInfo) return false;
        const swTarget = checkDeferredSoftwareGL(renderer, ctx, w, h, compose);
        if (swTarget === false) return false;
        if (swTarget) { targetInfo = swTarget; hadGl = false; }
        if (!hadGl) tubeSig = null;
        syncDirectGroupSurface(renderer, targetInfo);

        if (!bufferFits(activeW, activeH)) return false;
        setRot(renderer.viewerState.rotation);
        setOrtho(renderer.viewerState && renderer.viewerState.ortho);
        setPixelRatio(displayWidth > 0 ? activeW / displayWidth : 1);
        setFocalLength(renderer.viewerState && renderer.viewerState.focalLength);
        setClearAlpha(renderer.isTransparent ? 0 : 1);
        // the clip slab, in the same view space the geometry is drawn in
        setClipSlab(renderer.clipSlabOn && renderer.clipSlabOn() ? renderer.clipNear : 0,
            renderer.clipSlabOn && renderer.clipSlabOn() ? renderer.clipFar : 0,
            renderer.clipFadeWidth ? renderer.clipFadeWidth() : 0);
        const dark = renderer.backgroundColor === '#000000';
        setPaper(dark ? [0, 0, 0] : [255, 255, 255], dark ? 255 : 0);

        // REBUILT EVERY FRAME, and that is not a compromise. The visible list,
        // the depth order and the occlusion shading are all decided upstream per
        // frame, so there is no view for which last frame's instances are still
        // right. It is one Float32Array of twelve floats per drawn segment - 480 KB
        // at ten thousand segments - against the thousands of arc and stroke
        // calls it replaces.
        // REBUILT WHEN IT CHANGES, NOT EVERY FRAME.
        //
        // It used to be rebuilt every frame, on the reasoning that the visible
        // list, the depth order and the occlusion shading are decided per frame
        // upstream. Two of those three are no longer true and the third never
        // was: the GPU sorts with a depth buffer, it computes its own occlusion
        // from a depth prepass, and the instance data - two model-space
        // endpoints, a radius in Angstrom, a colour and two cap flags - has
        // never contained a single view-dependent number. Turning the model
        // does not change one byte of it.
        //
        // Measured on 4UG0: 18 ms of a 26 ms frame, every frame, to arrive at
        // the buffer that was already there.
        const tubeFast = fastMatchTubeSnap(renderer, S);
        const key = tubeFast ? tubeFast.key : tubeKeyOf(renderer, S);
        if (key === tubeTriKey) return false;
        let ck = tubeFast ? tubeFast.ck : '';
        if (key !== tubeSig || tubeOwner !== renderer || !tubeCount) {
            if (!ck) ck = tubeCacheKeyOf(renderer, key);
            if (!restoreTube(key, renderer)) {
                keepTube(tubeSig, ck);
                const PL = (typeof window !== 'undefined') ? window.py2dmolPlugins : null;
                const plug = (!compose && PL && PL.collectModel)
                    ? PL.collectModel(renderer, S.object || null) : null;
                if (plug && plug.tris) { tubeTriKey = key; tubeSig = null; tubeOwner = null; return false; }
                if (!buildTube(renderer, S, plug)) { tubeSig = null; tubeOwner = null; return false; }
            }
            tubeSig = key;
            tubeOwner = renderer;
            if (tubeLive) {
                tubeLive.sig = key;
                tubeLive.cacheKey = ck;
                tubeLive.owner = renderer;
            }
            if (renderer) renderer._lastTubeCacheKey = ck;
        }
        if (!tubeCount) return false;
        if (!tubeFast) {
            if (!ck) ck = tubeCacheKeyOf(renderer, key);
            recordTubeSnap(renderer, S, key, ck);
        }
        let rmT = tubeFast ? tubeFast.resMap : renderer._gpuResMap;
        if (!rmT) rmT = (renderer._gpuResMap = { nBase: renderer.coords ? renderer.coords.length : 0, sidechainMap: renderer.sidechainMap || null });
        else if (!tubeFast) { rmT.nBase = renderer.coords ? renderer.coords.length : 0; rmT.sidechainMap = renderer.sidechainMap || null; }
        setResidueMap(rmT);
        ensureVisTexture(rmT.nBase || 1);
        applyResidueOpacity(renderer);
        const layers = (typeof window !== 'undefined') ? window.py2dmolLayers : null;
        const layersActive = !!(layers && typeof layers.hasActiveLayers === 'function' && layers.hasActiveLayers(renderer));
        if (!(targetInfo.mode === 'viewport-overlay' && !targetInfo.visible)) {
            const motionCoarse = isMotionCoarse(renderer, ctx, compose);
            const frT = viewSpanOf(renderer, true);
            setClipPlanes(renderer._viewSpaceClipPlanes ? renderer._viewSpaceClipPlanes(frT.centre, currentRot()) : null);
            layerTargetFbo = layersActive ? layers.beginSceneTarget(activeW, activeH, renderer, compose, clipPlanesMeta) : null;
            const layerZPad = layersActive ? (zr) => layers.expandZRange(renderer, zr, frT.centre) : null;
            try {
                if (!drawTube(appCv, renderer,
                    { outlineWidthPx: S.outlineWidthPx || 0, hasOcclusion: !!S.renderShadows,
                        displayWidth, motionCoarse, layerZPad })) return false;
                if (layersActive && !(compose && compose.deferPresent)) {
                    const ratioT = displayWidth > 0 ? activeW / displayWidth : 1;
                    layers.compositeAndPresent(renderer, {
                        fbo: layerTargetFbo,
                        w: activeW,
                        h: activeH,
                        vx: activeVX,
                        vy: activeVY,
                        displayWidth,
                        displayHeight,
                        rot: currentRot(),
                        scale: (renderer._viewScale || 1) * ratioT,
                        centre: frT.centre,
                        persp: isPersp(),
                        fl: focalLength(),
                        zRange: activeZRange,
                        clearAlpha,
                        paper: PAPER,
                        clip: { near: clipNear, far: clipFar, fade: clipFade },
                        clipPlanes: clipPlanesMeta,
                    });
                }
            } finally {
                layerTargetFbo = null;
            }
        }
        finishRenderTarget(renderer, ctx, compose, targetInfo);
        return true;
    } catch (err) {
        if (window.console) window.console.warn('tube GPU path unavailable:', err);
        window.__gpuLastError = String((err && err.message) || err);
        tubeSig = null;
        clearGL();
        appCv = null;
        return false;
    }
}

/* ------------------------------------------------------ direct presentation
 * THE GL CANVAS ON THE PAGE ITSELF, instead of copied into the app's canvas.
 *
 * The blit below is a full-canvas copy every frame: the card resolves the
 * multisampled frame, the browser copies it into the 2D canvas, and the
 * compositor draws that. On a 3x phone that was three passes over three
 * million pixels for every frame of an animation. With this on, the GL canvas
 * is inserted into the page as the sibling just AFTER the app's canvas, under
 * it at z-index -1, at the same place and size, the app's canvas is made transparent and cleared
 * where the 2D pass had painted the paper, and the overlays the 2D pass draws
 * after the GPU frame (the halo, the selection, the sequence) land on the
 * transparent canvas over it. The paper is the card's clear colour, which the
 * blit path already relied on.
 *
 * THE DEFAULT, and rendering.gpuDirect: false (or setDirectPresent(false))
 * puts the blit back for a page. What changes for a host is that the app's
 * canvas no longer holds the picture: the drawing is on the layer, the next
 * sibling (marked data-py2dmol-layer), and the canvas carries the overlays.
 * A host that reads pixels composes the two, layer first, or asks for the
 * blit; seventeen probes of this suite did one or the other when this became
 * the default. Recording takes a hold (holdDirect) and gets the blit back for
 * its duration. An export renders into its own canvas and goes through the
 * blit as before, so PNG and SVG are unaffected.
 *
 * ONE VIEWER OWNS IT. There is one GL canvas for the page, so the first
 * renderer to present keeps the layer; any other keeps the blit - and since
 * the blit draws into that same canvas, the owner's last frame is copied onto
 * its own canvas and the layer hidden before another viewer draws
 * (keepOwnerFrame), until the owner presents again. A screen
 * frame the GPU did not draw - it declined, or the GPU is off - hides the
 * layer, so the 2D pass's drawing is not sitting over a stale frame: see
 * screenFrame, which core/mol.js calls around every screen frame.
 */
const DIRECT_HANDOFF_WINDOW_MS = 500;
const DIRECT_HANDOFF_LIMIT = 3;
const DIRECT_SUPPRESS_MS = 1500;
let directWant = true;   // the default; core/mol.js's DEFAULT_CONFIG.rendering.gpuDirect says the same
let directOwner = null;     // the renderer whose canvas the layer sits under
let directShown = false;    // the layer is in the page and visible
let directGeom = '';        // where it was last placed, to place it again only when that moves
let directRadius = '';      // cached computed borderRadius matching directGeom
let directDrew = false;     // this screen frame was presented (reset at 'begin')
let ownerHandoffTimes = []; // recent directOwner switches across competing viewers
let directSuppressUntil = 0;
let lastRenderOwner = null;

// Viewport-Fixed Single WebGL2 Overlay state: when >= DIRECT_HANDOFF_LIMIT viewers
// compete within DIRECT_HANDOFF_WINDOW_MS (or multi-viewer spin runs without directGroup),
// render all visible slots directly into one fixed-to-viewport appCv via gl.viewport/scissor.
let viewportOverlayOn = false;
let viewportOverlayUntil = 0;
let viewportOverlayShown = false;
let viewportOverlayPresents = 0;
let voSkippedOffscreen = 0;
const voKnownViewers = new Set();
const voViewers = new Set();
const voSlots = new Map();
const voDrew = new Set();
let voDirty = true;
let voGeomDirty = true;
let voHasClipOrPinned = false;
let voNeedsClear = true;
let voTickMeasured = false;
let voW = 0, voH = 0, voCssW = 0, voCssH = 0, voDprX = 1, voDprY = 1;
let voScratchW = 0, voScratchH = 0;
let voLastSX = 0, voLastSY = 0, voLastIW = 0, voLastIH = 0, voLastDPR = 1;
let voLastAppCss = '';
let voListenersAttached = false;
let voHooksAttached = false;
let voRO = null;
let voMO = null;
let voScrollCb = null;
let voResizeCb = null;

let directMO = null;
let directRO = null;
let directSyncRaf = 0;
let directObservedCv = null;

function scheduleDirectSync() {
    if (!directShown || !directOwner || directSyncRaf) return;
    if (typeof requestAnimationFrame !== 'function') return;
    directSyncRaf = requestAnimationFrame(() => {
        directSyncRaf = 0;
        directDrew = false;
        if (directShown && directOwner) syncDirect(directOwner);
    });
}

function detachDirectObservers() {
    if (directSyncRaf && typeof cancelAnimationFrame === 'function') {
        cancelAnimationFrame(directSyncRaf);
        directSyncRaf = 0;
    }
    if (directMO) { directMO.disconnect(); directMO = null; }
    if (directRO) { directRO.disconnect(); directRO = null; }
    directObservedCv = null;
}

function attachDirectObservers(cv) {
    if (!cv || typeof document === 'undefined') return;
    if (directObservedCv === cv && (directMO || directRO)) return;
    detachDirectObservers();
    directObservedCv = cv;
    if (typeof MutationObserver === 'function') {
        const root = document.body || document.documentElement;
        if (root) {
            directMO = new MutationObserver(() => scheduleDirectSync());
            directMO.observe(root, {
                childList: true,
                subtree: true,
                attributes: true,
                attributeFilter: ['style', 'class', 'hidden'],
            });
        }
    }
    if (typeof ResizeObserver === 'function') {
        directRO = new ResizeObserver(() => scheduleDirectSync());
        directRO.observe(cv);
        if (cv.parentNode) directRO.observe(cv.parentNode);
    }
}

let directGroup = null;
let directGroupShown = false;
const directGroupDrew = new Set();

function detachDirectGroupObservers() {
    if (!directGroup) return;
    if (directGroup.mo) { directGroup.mo.disconnect(); directGroup.mo = null; }
    if (directGroup.ro) { directGroup.ro.disconnect(); directGroup.ro = null; }
}

function wakeGroupMembers(exceptRenderer) {
    if (!directGroup || typeof window === 'undefined' || !window.py2dmolScheduler) return;
    for (const m of directGroup.viewers) {
        if (m && m !== exceptRenderer && m.canvas && m.canvas.isConnected) {
            window.py2dmolScheduler.markDirty(m, 'group-surface');
        }
    }
}

function releaseDirectGroup() {
    if (!directGroup) return;
    detachDirectGroupObservers();
    if (appCv && directGroup.layerWrap && appCv.parentNode === directGroup.layerWrap) {
        directGroup.layerWrap.removeChild(appCv);
    }
    if (directGroup.layerWrap && directGroup.layerWrap.parentNode) {
        directGroup.layerWrap.parentNode.removeChild(directGroup.layerWrap);
    }
    if (directGroup.hostEl && directGroup.__groupIsolation !== undefined) {
        directGroup.hostEl.style.isolation = directGroup.__groupIsolation;
        delete directGroup.__groupIsolation;
    }
    for (const v of directGroup.viewers) {
        if (v && v.canvas && v.__groupPaper !== undefined) {
            v.canvas.style.background = v.__groupPaper;
            delete v.__groupPaper;
        }
    }
    directGroup = null;
    directGroupShown = false;
    directGroupDrew.clear();
}

function setDirectGroup(hostEl, viewers = [], opts = {}) {
    if (!hostEl) { releaseDirectGroup(); return false; }
    if (directOwner) releaseDirect();
    if (directGroup && directGroup.hostEl !== hostEl) releaseDirectGroup();
    if (!directGroup) {
        directGroup = {
            hostEl,
            layerWrap: null,
            viewers: new Set(),
            slots: new Map(),
            gwCss: 0,
            ghCss: 0,
            gwPx: 0,
            ghPx: 0,
            dprX: 1,
            dprY: 1,
            scratchH: Math.max(0, opts.scratchMinH || 0),
            geomDirty: true,
            needsClear: true,
            mo: null,
            ro: null,
        };
    } else if (typeof opts.scratchMinH === 'number') {
        directGroup.scratchH = Math.max(directGroup.scratchH, opts.scratchMinH);
    }
    directGroup.viewers.clear();
    for (const v of viewers) if (v) directGroup.viewers.add(v);
    directGroup.geomDirty = true;
    directGroup.needsClear = true;
    return true;
}

function joinDirectGroup(hostEl, renderer, opts = {}) {
    if (!hostEl || !renderer) return false;
    if (directOwner) releaseDirect();
    if (directGroup && directGroup.hostEl !== hostEl) releaseDirectGroup();
    if (!directGroup) {
        setDirectGroup(hostEl, [renderer], opts);
    } else {
        directGroup.viewers.add(renderer);
        if (typeof opts.scratchMinH === 'number') {
            directGroup.scratchH = Math.max(directGroup.scratchH, opts.scratchMinH);
        }
        directGroup.geomDirty = true;
        directGroup.needsClear = true;
    }
    return true;
}

function leaveDirectGroup(renderer) {
    if (!directGroup || !renderer) return false;
    directGroup.viewers.delete(renderer);
    directGroup.slots.delete(renderer);
    directGroupDrew.delete(renderer);
    if (renderer.canvas && renderer.__groupPaper !== undefined) {
        renderer.canvas.style.background = renderer.__groupPaper;
        delete renderer.__groupPaper;
    }
    directGroup.geomDirty = true;
    directGroup.needsClear = true;
    if (directGroup.viewers.size === 0) releaseDirectGroup();
    else wakeGroupMembers(null);
    return true;
}

function canUseDirectGroup(renderer, ctx, compose) {
    if (!directWant || directHolds > 0 || compose) return false;
    if (!renderer || !renderer.canvas || ctx !== renderer.ctx) return false;
    if (renderer.canvas.isConnected === false) return false;
    if (!directGroup || !directGroup.hostEl || !directGroup.hostEl.isConnected) return false;
    return directGroup.viewers.has(renderer);
}

function measureDirectGroup() {
    if (!directGroup || !directGroup.hostEl || !directGroup.hostEl.isConnected) return false;
    const hostEl = directGroup.hostEl;
    const gRect = hostEl.getBoundingClientRect();
    if (!(gRect.width > 0 && gRect.height > 0)) return false;
    let dprX = (typeof window !== 'undefined' ? window.devicePixelRatio : 1) || 1;
    let dprY = dprX;
    for (const v of directGroup.viewers) {
        const cv = v && v.canvas;
        if (cv && cv.isConnected && cv.width > 0 && cv.height > 0) {
            const cr = cv.getBoundingClientRect();
            if (cr.width > 0 && cr.height > 0) {
                dprX = cv.width / cr.width;
                dprY = cv.height / cr.height;
                break;
            }
        }
    }
    const gwCss = Math.max(1, gRect.width);
    const ghCss = Math.max(1, gRect.height);
    const gwPx = Math.max(1, Math.round(gwCss * dprX));
    const ghPx = Math.max(1, Math.round(ghCss * dprY));
    if (gwPx !== directGroup.gwPx || ghPx !== directGroup.ghPx) {
        directGroup.needsClear = true;
    }
    directGroup.gwCss = gwCss;
    directGroup.ghCss = ghCss;
    directGroup.gwPx = gwPx;
    directGroup.ghPx = ghPx;
    directGroup.dprX = dprX;
    directGroup.dprY = dprY;

    if (!directGroup.layerWrap && typeof document !== 'undefined') {
        const wrap = document.createElement('div');
        wrap.setAttribute('data-py2dmol-group-layer', '');
        directGroup.layerWrap = wrap;
    }
    if (getComputedStyle(hostEl).position === 'static') hostEl.style.position = 'relative';
    if (directGroup.__groupIsolation === undefined) {
        directGroup.__groupIsolation = hostEl.style.isolation;
        hostEl.style.isolation = 'isolate';
    }
    const wrap = directGroup.layerWrap;
    if (wrap) {
        wrap.style.cssText = 'position:absolute;left:0;top:0;width:' + gwCss + 'px;height:'
            + ghCss + 'px;overflow:hidden;pointer-events:none;z-index:0;';
        if (wrap.parentNode !== hostEl || hostEl.firstChild !== wrap) {
            hostEl.insertBefore(wrap, hostEl.firstChild);
        }
    }
    directGroup.slots.clear();
    for (const v of directGroup.viewers) {
        const cv = v && v.canvas;
        if (!cv || !cv.isConnected || !(cv.width > 0 && cv.height > 0)) continue;
        const cr = cv.getBoundingClientRect();
        const rx = Math.max(0, Math.round((cr.left + cv.clientLeft - gRect.left - hostEl.clientLeft) * dprX));
        const topPx = Math.max(0, Math.round((cr.top + cv.clientTop - gRect.top - hostEl.clientTop) * dprY));
        directGroup.slots.set(v, { rx, topPx, vw: cv.width, vh: cv.height });
    }
    if (!directGroup.ro && typeof ResizeObserver === 'function') {
        directGroup.ro = new ResizeObserver(() => {
            if (!directGroup) return;
            directGroup.geomDirty = true;
            directGroup.needsClear = true;
            wakeGroupMembers(null);
        });
        directGroup.ro.observe(hostEl);
        for (const v of directGroup.viewers) {
            if (v && v.canvas) directGroup.ro.observe(v.canvas);
        }
    }
    if (!directGroup.mo && typeof MutationObserver === 'function') {
        directGroup.mo = new MutationObserver(() => {
            if (!directGroup) return;
            directGroup.geomDirty = true;
        });
        directGroup.mo.observe(hostEl, {
            childList: true,
            attributes: true,
            attributeFilter: ['style', 'class', 'hidden'],
        });
    }
    directGroup.geomDirty = false;
    return true;
}

function syncDirectGroupCss() {
    if (!directGroup || !directGroup.layerWrap || !appCv) return;
    const wrap = directGroup.layerWrap;
    appCv.style.cssText = 'position:absolute;left:0;top:0;width:'
        + (appCv.width / directGroup.dprX) + 'px;height:'
        + (appCv.height / directGroup.dprY) + 'px;pointer-events:none;display:block;';
    if (appCv.parentNode !== wrap) wrap.appendChild(appCv);
}

function clipAncestorsOf(cv, stCache) {
    if (cv.__voClipAncestors) return cv.__voClipAncestors;
    const out = [];
    let pinned = false;
    let el = cv.parentElement;
    while (el && el !== document.body && el !== document.documentElement) {
        let info = stCache && stCache.get(el);
        if (!info) {
            const st = getComputedStyle(el);
            const ox = st.overflowX, oy = st.overflowY;
            const pos = st.position;
            info = {
                clipped: !!((ox && ox !== 'visible') || (oy && oy !== 'visible')),
                pinned: (pos === 'fixed' || pos === 'sticky'),
            };
            if (stCache) stCache.set(el, info);
        }
        if (info.clipped) out.push(el);
        if (info.pinned) pinned = true;
        el = el.parentElement;
    }
    cv.__voHasPinned = pinned;
    cv.__voClipAncestors = out;
    return out;
}

function wakeViewportOverlayViewers(exceptRenderer) {
    if (typeof window === 'undefined' || !window.py2dmolScheduler) return;
    const sched = window.py2dmolScheduler;
    for (const m of voViewers) {
        if (!m || m === exceptRenderer || !m.canvas || !m.canvas.isConnected) continue;
        const s = voSlots.get(m);
        if (s && s.visible) sched.markDirty(m, 'vo-refresh');
    }
}

function onViewportOverlayInvalidate(isGeom) {
    if (!viewportOverlayOn) return;
    voDirty = true;
    if (isGeom) voGeomDirty = true;
    voNeedsClear = true;
    if (typeof window !== 'undefined' && window.py2dmolScheduler) {
        const sched = window.py2dmolScheduler;
        let wokeAny = false;
        for (const m of voViewers) {
            if (!m || !m.canvas || !m.canvas.isConnected) continue;
            const s = voSlots.get(m);
            if (!s || s.visible) {
                sched.markDirty(m, 'vo-scroll');
                wokeAny = true;
            }
        }
        if (!wokeAny) sched.wake();
    }
}

function endViewportOverlayFrame() {
    voTickActive = false;
    liveOwnersCached = -1;
    activeClip = false;
    voTickMeasured = false;
    if (gl) gl.disable(gl.SCISSOR_TEST);
}

function beginViewportOverlayFrame() {
    voTickActive = true;
    liveOwnersCached = -1;
    if (!viewportOverlayOn || !directWant || directHolds > 0 || directGroup) return;
    if (typeof window !== 'undefined') {
        const sx = window.scrollX || window.pageXOffset || 0;
        const sy = window.scrollY || window.pageYOffset || 0;
        const iw = window.innerWidth || 0;
        const ih = window.innerHeight || 0;
        const dprNow = window.devicePixelRatio || 1;
        if (iw !== voLastIW || ih !== voLastIH || dprNow !== voLastDPR) {
            voDirty = true;
            voGeomDirty = true;
            voNeedsClear = true;
        } else if (sx !== voLastSX || sy !== voLastSY) {
            voDirty = true;
            voNeedsClear = true;
        }
    }
    voDrew.clear();
    voTickMeasured = false;
    if (voDirty) measureViewportOverlay(null);
}

function attachViewportOverlayListeners() {
    if (typeof window === 'undefined' || typeof document === 'undefined') return;
    if (!voHooksAttached && window.py2dmolScheduler && typeof window.py2dmolScheduler.addHook === 'function') {
        window.py2dmolScheduler.addHook('before', beginViewportOverlayFrame);
        window.py2dmolScheduler.addHook('after', endViewportOverlayFrame);
        voHooksAttached = true;
    }
    if (voListenersAttached) return;
    voListenersAttached = true;
    voScrollCb = (ev) => {
        const t = ev && ev.target;
        const isDocScroll = !t || t === document || t === window
            || t === document.documentElement || t === document.body;
        onViewportOverlayInvalidate(!isDocScroll);
    };
    voResizeCb = () => onViewportOverlayInvalidate(true);
    window.addEventListener('scroll', voScrollCb, { passive: true, capture: true });
    window.addEventListener('resize', voResizeCb, { passive: true });
    if (typeof ResizeObserver === 'function' && !voRO) {
        voRO = new ResizeObserver((entries) => {
            if (!viewportOverlayOn) return;
            let changed = false;
            if (entries && entries.length) {
                for (let i = 0; i < entries.length; i++) {
                    const e = entries[i];
                    const t = e && e.target;
                    const bb = e && e.borderBoxSize && e.borderBoxSize[0];
                    const cr = e && e.contentRect;
                    if (!t || (!bb && !cr)) { changed = true; break; }
                    const w = Math.round((bb ? bb.inlineSize : cr.width) * 100);
                    const h = Math.round((bb ? bb.blockSize : cr.height) * 100);
                    if (t.__voRoW !== w || t.__voRoH !== h) {
                        t.__voRoW = w;
                        t.__voRoH = h;
                        changed = true;
                    }
                }
            } else {
                changed = true;
            }
            if (changed) onViewportOverlayInvalidate(true);
        });
        if (document.documentElement) {
            const de = document.documentElement;
            const dr = de.getBoundingClientRect();
            de.__voRoW = Math.round(dr.width * 100);
            de.__voRoH = Math.round(dr.height * 100);
            voRO.observe(de);
        }
    }
    if (typeof MutationObserver === 'function' && !voMO && document.body) {
        voMO = new MutationObserver((muts) => {
            if (!viewportOverlayOn) return;
            for (const m of muts) {
                const t = m.target;
                if (t === appCv || (t && t.__py2dmolVoCanvas)) continue;
                if (m.type === 'childList'
                    && (!m.addedNodes.length || (m.addedNodes.length === 1 && m.addedNodes[0] === appCv))
                    && (!m.removedNodes.length || (m.removedNodes.length === 1 && m.removedNodes[0] === appCv))) {
                    continue;
                }
                if (t && t.nodeType === 1) {
                    const isAttr = (m.type === 'attributes');
                    for (const v of voViewers) {
                        const vc = v && v.canvas;
                        if (!vc) continue;
                        if (t === vc || (t.contains && t.contains(vc))) {
                            vc.__voClipAncestors = null;
                            vc.__voHasPinned = false;
                            if (!isAttr) v.__voPosChecked = false;
                        }
                    }
                }
                voDirty = true;
                voGeomDirty = true;
                voNeedsClear = true;
                break;
            }
        });
        voMO.observe(document.body, {
            childList: true,
            subtree: true,
            attributes: true,
            attributeFilter: ['style', 'class', 'hidden'],
        });
    }
}

function detachViewportOverlayListeners() {
    if (typeof window !== 'undefined') {
        if (voScrollCb) window.removeEventListener('scroll', voScrollCb, true);
        if (voResizeCb) window.removeEventListener('resize', voResizeCb);
    }
    voScrollCb = null;
    voResizeCb = null;
    voListenersAttached = false;
    if (voRO) { voRO.disconnect(); voRO = null; }
    if (voMO) { voMO.disconnect(); voMO = null; }
}

function restoreVoViewerCss(v) {
    if (!v || !v.canvas) return;
    const cv = v.canvas;
    if (v.__voStyled) {
        if (v.__voPaper !== undefined) cv.style.background = v.__voPaper;
        if (v.__voPos !== undefined) cv.style.position = v.__voPos;
        if (v.__voZ !== undefined) cv.style.zIndex = v.__voZ;
    }
    delete v.__voStyled;
    delete v.__voPaper;
    delete v.__voPos;
    delete v.__voZ;
    delete v.__voStaticPos;
    delete v.__voPinned;
    delete cv.__voRoW;
    delete cv.__voRoH;
    delete v.__voPosChecked;
    delete v.__voClearedOnce;
    delete cv.__py2dmolVoCanvas;
    delete cv.__voClipAncestors;
    delete cv.__voHasPinned;
}

function leaveViewportOverlay(renderer) {
    liveOwnersCached = -1;
    voKnownViewers.delete(renderer);
    voViewers.delete(renderer);
    voSlots.delete(renderer);
    voDrew.delete(renderer);
    voGeomDirty = true;
    if (voRO && renderer && renderer.canvas) {
        try { voRO.unobserve(renderer.canvas); } catch (_) {}
    }
    restoreVoViewerCss(renderer);
    if (viewportOverlayOn && voViewers.size === 0) {
        releaseViewportOverlay();
    } else if (viewportOverlayShown) {
        voNeedsClear = true;
    }
}

function releaseViewportOverlay() {
    detachViewportOverlayListeners();
    activeClip = false;
    if (gl) gl.disable(gl.SCISSOR_TEST);
    if (appCv) {
        appCv.removeAttribute('data-py2dmol-viewport-overlay');
        if ((viewportOverlayShown || !directOwner) && appCv.parentNode) appCv.parentNode.removeChild(appCv);
    }
    for (const v of voViewers) restoreVoViewerCss(v);
    voViewers.clear();
    voSlots.clear();
    voDrew.clear();
    viewportOverlayOn = false;
    viewportOverlayUntil = 0;
    viewportOverlayShown = false;
    voDirty = true;
    voGeomDirty = true;
    voHasClipOrPinned = false;
    voNeedsClear = true;
    voTickMeasured = false;
    voLastAppCss = '';
    voW = 0; voH = 0; voCssW = 0; voCssH = 0;
    voScratchW = 0; voScratchH = 0;
}

function countConnectedVoKnown() {
    let n = 0;
    for (const m of voKnownViewers) {
        if (m && !m._disposed && m.canvas && m.canvas.isConnected) n++;
        else voKnownViewers.delete(m);
    }
    return n;
}

function activateViewportOverlay(now, triggerRenderer) {
    viewportOverlayOn = true;
    viewportOverlayUntil = now + DIRECT_SUPPRESS_MS;
    voDirty = true;
    voGeomDirty = true;
    voNeedsClear = true;
    releaseDirect();
    for (const m of voKnownViewers) {
        if (m && m.canvas && m.canvas.isConnected && !m._disposed) voViewers.add(m);
        else voKnownViewers.delete(m);
    }
    if (triggerRenderer && triggerRenderer.canvas && triggerRenderer.canvas.isConnected) {
        voViewers.add(triggerRenderer);
    }
    attachViewportOverlayListeners();
    wakeViewportOverlayViewers(triggerRenderer);
}

function canUseViewportOverlay(renderer, ctx, compose) {
    if (!directWant || directHolds > 0 || compose) return false;
    if (!viewportOverlayOn) return false;
    if (!renderer || !renderer.canvas || ctx !== renderer.ctx) return false;
    if (renderer.canvas.isConnected === false || renderer._disposed) return false;
    if (renderer._gpuDirectMode === 'blit' || renderer._gpuDirectMode === 'scratch') return false;
    if (directGroup && directGroup.viewers.has(renderer)) return false;
    return true;
}

function measureViewportOverlay(ensureRenderer) {
    if (typeof document === 'undefined' || typeof window === 'undefined' || !appCv) return false;
    if (ensureRenderer) voViewers.add(ensureRenderer);
    const iwNow = window.innerWidth || 0;
    const ihNow = window.innerHeight || 0;
    const dpr = window.devicePixelRatio || 1;
    if (!voGeomDirty && !voHasClipOrPinned && viewportOverlayShown && voSlots.size > 0
        && voW > 0 && voH > 0 && iwNow === voLastIW && ihNow === voLastIH
        && dpr === voLastDPR && (!ensureRenderer || voSlots.has(ensureRenderer))) {
        let allValid = (voViewers.size === voSlots.size);
        if (allValid) {
            for (const [v, s] of voSlots) {
                const cv = v && v.canvas;
                if (!v || v._disposed || !cv || !cv.isConnected || !v.__voStyled
                    || cv.width !== s.canvasW || cv.height !== s.canvasH) {
                    allValid = false;
                    break;
                }
            }
        }
        if (allValid) {
            const sx = window.scrollX || window.pageXOffset || 0;
            const sy = window.scrollY || window.pageYOffset || 0;
            voLastSX = sx;
            voLastSY = sy;
            const totalH = voH + voScratchH;
            let moved = false;
            const newlyVisible = [];
            for (const [v, s] of voSlots) {
                const left = s.docLeft - sx;
                const top = s.docTop - sy;
                const cL = Math.max(0, s.clipDocL - sx);
                const cT = Math.max(0, s.clipDocT - sy);
                const cR = Math.min(voCssW, s.clipDocR - sx);
                const cB = Math.min(voCssH, s.clipDocB - sy);
                const vx = Math.round(left * voDprX);
                const topPx = Math.round(top * voDprY);
                const vy = totalH - (topPx + s.vh);
                const scX = Math.max(0, Math.round(cL * voDprX));
                const scX1 = Math.min(voW, Math.round(cR * voDprX));
                const scY = Math.max(voScratchH, totalH - Math.round(cB * voDprY));
                const scY1 = Math.min(totalH, totalH - Math.round(cT * voDprY));
                const scW = Math.max(0, scX1 - scX);
                const scH = Math.max(0, scY1 - scY);
                const visible = (scW > 0 && scH > 0 && s.vw <= voW && s.vh <= voH && s.cssW > 0 && s.cssH > 0);
                if (s.vx !== vx || s.vy !== vy || s.scX !== scX || s.scY !== scY
                    || s.scW !== scW || s.scH !== scH || s.visible !== visible) {
                    if (visible || s.visible) moved = true;
                    if (!s.visible && visible) newlyVisible.push(v);
                    s.vx = vx; s.vy = vy;
                    s.scX = scX; s.scY = scY; s.scW = scW; s.scH = scH;
                    s.visible = visible;
                }
            }
            if (moved) voNeedsClear = true;
            voDirty = false;
            voTickMeasured = true;
            if (moved && typeof window !== 'undefined' && window.py2dmolScheduler) {
                wakeViewportOverlayViewers(ensureRenderer);
            } else if (newlyVisible.length && typeof window !== 'undefined' && window.py2dmolScheduler) {
                for (const v of newlyVisible) {
                    if (v !== ensureRenderer) window.py2dmolScheduler.markDirty(v, 'vo-enter');
                }
            }
            return true;
        }
    }

    const vwCss = Math.max(1, (document.documentElement && document.documentElement.clientWidth) || iwNow || 1);
    const vhCss = Math.max(1, (document.documentElement && document.documentElement.clientHeight) || ihNow || 1);
    voLastSX = window.scrollX || window.pageXOffset || 0;
    voLastSY = window.scrollY || window.pageYOffset || 0;
    voLastIW = iwNow || vwCss;
    voLastIH = ihNow || vhCss;
    voLastDPR = dpr;

    // Seed all connected GPU viewers before batched reads so cold multi-canvas
    // grids trigger a single read/write pass instead of N serial forced layouts.
    if ((voGeomDirty || voSlots.size === 0 || !ensureRenderer || !voSlots.has(ensureRenderer))
        && typeof window !== 'undefined' && window.py2dmol_viewers) {
        const viewersMap = window.py2dmol_viewers;
        for (const k in viewersMap) {
            const entry = viewersMap[k];
            const r = entry && entry.renderer;
            const cvR = r && r.canvas;
            if (r && r.useGPU === true && !r._disposed && cvR && cvR.isConnected
                && cvR.width > 0 && cvR.height > 0
                && !(directGroup && directGroup.viewers && directGroup.viewers.has(r))) {
                voViewers.add(r);
            }
        }
    }

    // 1. Batched read phase: measure all active canvases before any style writes.
    const measured = [];
    let anyClipOrPinned = false;
    const ancStyleCache = new Map();
    const ancRectCache = new Map();
    for (const v of Array.from(voViewers)) {
        const cv = v && v.canvas;
        if (!v || v._disposed || !cv || !cv.isConnected || !(cv.width > 0 && cv.height > 0)) {
            voViewers.delete(v);
            voSlots.delete(v);
            continue;
        }
        const cr = cv.getBoundingClientRect();
        const ancs = clipAncestorsOf(cv, ancStyleCache);
        const ancRects = [];
        for (let i = 0; i < ancs.length; i++) {
            const a = ancs[i];
            let ar = ancRectCache.get(a);
            if (!ar) { ar = a.getBoundingClientRect(); ancRectCache.set(a, ar); }
            ancRects.push(ar);
        }
        if (!v.__voStyled || !v.__voPosChecked) {
            if (!v.__voStyled) {
                v.__voPaper = cv.style.background;
                v.__voPos = cv.style.position;
                v.__voZ = cv.style.zIndex;
            }
            const cpos = getComputedStyle(cv).position;
            if (!v.__voStyled) v.__voStaticPos = (cpos === 'static');
            v.__voPinned = (cpos === 'fixed' || cpos === 'sticky');
            v.__voPosChecked = true;
        }
        if (v.__voPinned || cv.__voHasPinned) anyClipOrPinned = true;
        measured.push({ v, cv, cr, ancRects });
    }

    const scaleMul = softwareGL ? Math.min(1, 1.0 / Math.max(1, dpr)) : 1;
    const effDprX = dpr * scaleMul;
    const effDprY = dpr * scaleMul;
    const nextW = Math.max(1, Math.round(vwCss * effDprX));
    const nextH = Math.max(1, Math.round(vhCss * effDprY));
    const totalW = Math.max(nextW, voScratchW);
    const totalH = nextH + voScratchH;

    let moved = (nextW !== voW || nextH !== voH || appCv.width !== totalW || appCv.height !== totalH);
    const newlyVisible = [];
    for (let i = 0; i < measured.length; i++) {
        const { v, cv, cr, ancRects } = measured[i];
        const cw = cv.width, ch = cv.height;
        const w = Math.max(1, Math.round(cr.width > 0 ? cr.width * effDprX : cw * scaleMul));
        const h = Math.max(1, Math.round(cr.height > 0 ? cr.height * effDprY : ch * scaleMul));
        const left = cr.left, top = cr.top;
        let ancL = cr.left, ancT = cr.top, ancR = cr.right, ancB = cr.bottom;
        for (let k = 0; k < ancRects.length; k++) {
            const ar = ancRects[k];
            if (ar.left > ancL) ancL = ar.left;
            if (ar.top > ancT) ancT = ar.top;
            if (ar.right < ancR) ancR = ar.right;
            if (ar.bottom < ancB) ancB = ar.bottom;
        }
        const cL = Math.max(0, ancL);
        const cT = Math.max(0, ancT);
        const cR = Math.min(vwCss, ancR);
        const cB = Math.min(vhCss, ancB);
        const vx = Math.round(left * effDprX);
        const topPx = Math.round(top * effDprY);
        const vy = totalH - (topPx + h);
        const scX0 = Math.max(0, Math.round(cL * effDprX));
        const scX1 = Math.min(nextW, Math.round(cR * effDprX));
        const scY0 = Math.max(voScratchH, totalH - Math.round(cB * effDprY));
        const scY1 = Math.min(totalH, totalH - Math.round(cT * effDprY));
        const scW = Math.max(0, scX1 - scX0);
        const scH = Math.max(0, scY1 - scY0);
        const visible = (scW > 0 && scH > 0 && w <= nextW && h <= nextH && cr.width > 0 && cr.height > 0);
        const prev = voSlots.get(v);
        if (prev && (prev.vx !== vx || prev.vy !== vy || prev.vw !== w || prev.vh !== h
            || prev.scX !== scX0 || prev.scY !== scY0 || prev.scW !== scW || prev.scH !== scH
            || prev.visible !== visible)) {
            if (visible || prev.visible) moved = true;
            if (!prev.visible && visible) newlyVisible.push(v);
        } else if (!prev && visible) {
            newlyVisible.push(v);
        }
        voSlots.set(v, {
            vx, vy, vw: w, vh: h, canvasW: cw, canvasH: ch,
            scX: scX0, scY: scY0, scW, scH, visible,
            docLeft: left + voLastSX, docTop: top + voLastSY,
            clipDocL: ancL + voLastSX, clipDocT: ancT + voLastSY,
            clipDocR: ancR + voLastSX, clipDocB: ancB + voLastSY,
            cssW: cr.width, cssH: cr.height,
        });
    }

    voW = nextW; voH = nextH; voCssW = vwCss; voCssH = vhCss; voDprX = effDprX; voDprY = effDprY;
    voHasClipOrPinned = anyClipOrPinned;

    // 2. Batched write phase: apply canvas backing resize and CSS cleanly.
    if (appCv.width !== totalW || appCv.height !== totalH) {
        appCv.width = totalW;
        appCv.height = totalH;
        appResizes++;
        moved = true;
    }
    if (appCv.hasAttribute('data-py2dmol-layer')) appCv.removeAttribute('data-py2dmol-layer');
    if (!appCv.hasAttribute('data-py2dmol-viewport-overlay')) {
        appCv.setAttribute('data-py2dmol-viewport-overlay', '');
    }
    const cssTotalW = totalW / effDprX;
    const cssTotalH = totalH / effDprY;
    const clipR = Math.max(0, cssTotalW - voCssW);
    const clipB = Math.max(0, cssTotalH - voCssH);
    const clipCss = (clipR > 0 || clipB > 0)
        ? ('clip-path:inset(0 ' + clipR + 'px ' + clipB + 'px 0);') : '';
    const appCss = 'position:fixed;left:0;top:0;width:' + cssTotalW + 'px;height:'
        + cssTotalH + 'px;' + clipCss + 'pointer-events:none;z-index:1;display:block;';
    if (voLastAppCss !== appCss) {
        appCv.style.cssText = appCss;
        voLastAppCss = appCss;
    }
    if (document.body && appCv.parentNode !== document.body) {
        document.body.appendChild(appCv);
        moved = true;
    }
    viewportOverlayShown = true;

    for (let i = 0; i < measured.length; i++) {
        const { v, cv, cr } = measured[i];
        if (!v.__voStyled) {
            cv.__py2dmolVoCanvas = true;
            if (v.__voStaticPos) cv.style.position = 'relative';
            if (cv.style.background !== 'transparent') cv.style.background = 'transparent';
            if (cv.style.zIndex !== '2') cv.style.zIndex = '2';
            v.__voStyled = true;
            if (voRO) {
                cv.__voRoW = Math.round(cr.width * 100);
                cv.__voRoH = Math.round(cr.height * 100);
                voRO.observe(cv);
            }
        }
    }

    if (moved) voNeedsClear = true;
    voDirty = false;
    voGeomDirty = (measured.length === 0);
    voTickMeasured = true;
    if (moved && typeof window !== 'undefined' && window.py2dmolScheduler) {
        wakeViewportOverlayViewers(ensureRenderer);
    } else if (newlyVisible.length && typeof window !== 'undefined' && window.py2dmolScheduler) {
        for (const v of newlyVisible) {
            if (v !== ensureRenderer) window.py2dmolScheduler.markDirty(v, 'vo-enter');
        }
    }
    return true;
}

function prepareViewportOverlayTarget(renderer, ctx, w, h) {
    attachViewportOverlayListeners();
    voViewers.add(renderer);
    let slot = voSlots.get(renderer);
    if (voDirty || !slot || slot.canvasW !== w || slot.canvasH !== h) {
        if (!voTickMeasured || !slot || slot.canvasW !== w || slot.canvasH !== h) {
            measureViewportOverlay(renderer);
            slot = voSlots.get(renderer);
        }
    }
    if (!slot || slot.vw > voW || slot.vh > voH) return null;
    activeVX = slot.vx;
    activeVY = slot.vy;
    activeW = slot.vw;
    activeH = slot.vh;
    activeClip = true;
    activeScX = slot.scX;
    activeScY = slot.scY;
    activeScW = slot.scW;
    activeScH = slot.scH;
    return {
        mode: 'viewport-overlay',
        visible: slot.visible,
        needsClearVO: voNeedsClear,
        grew: false,
        needsClearGroup: false,
    };
}

function prepareRenderTarget(renderer, ctx, w, h, compose) {
    if (canUseDirectGroup(renderer, ctx, compose)) {
        if (directOwner) releaseDirect();
        if (viewportOverlayOn) releaseViewportOverlay();
        let slot = directGroup.slots.get(renderer);
        if (directGroup.geomDirty || !slot || slot.vw !== w || slot.vh !== h) {
            measureDirectGroup();
            slot = directGroup.slots.get(renderer);
        }
        if (slot && directGroup.gwPx > 0 && directGroup.ghPx > 0) {
            const reqW = Math.max(directGroup.gwPx, slot.rx + w, w);
            const reqH = Math.max(directGroup.ghPx, slot.topPx + h) + (directGroup.scratchH || 0);
            const grew = growCanvasBucket(appCv, reqW, reqH);
            activeVX = slot.rx;
            activeVY = Math.max(0, appCv.height - (slot.topPx + h));
            activeW = w;
            activeH = h;
            activeClip = false;
            return { mode: 'group', grew, needsClearGroup: grew || directGroup.needsClear };
        }
    }
    if (directGroup && directGroupShown) {
        const reqW = Math.max(directGroup.gwPx || 0, w);
        directGroup.scratchH = Math.max(directGroup.scratchH || 0, h);
        const reqH = (directGroup.ghPx || 0) + h;
        const grew = growCanvasBucket(appCv, reqW, reqH);
        activeVX = 0;
        activeVY = 0;
        activeW = w;
        activeH = h;
        activeClip = false;
        return { mode: 'scratch', grew, needsClearGroup: grew };
    }
    trackRenderOwner(renderer);
    if (!compose && renderer && renderer.canvas && ctx === renderer.ctx
        && renderer._gpuDirectMode !== 'blit' && renderer._gpuDirectMode !== 'scratch') {
        voKnownViewers.add(renderer);
        if (!viewportOverlayOn && typeof window !== 'undefined' && window.py2dmol_viewers) {
            const vs = window.py2dmol_viewers;
            for (const id in vs) {
                const vr = vs[id] && vs[id].renderer;
                if (vr && !vr._disposed && vr.canvas && vr.canvas.isConnected
                    && vr.canvas.width > 0 && vr._gpuDirectMode !== 'blit'
                    && vr._gpuDirectMode !== 'scratch') {
                    voKnownViewers.add(vr);
                }
            }
        }
        if (!viewportOverlayOn && countConnectedVoKnown() >= DIRECT_HANDOFF_LIMIT) {
            keepOwnerFrame(renderer);
            if (!viewportOverlayOn) activateViewportOverlay(performance.now(), renderer);
        }
    }
    if (!viewportOverlayOn) keepOwnerFrame(renderer);   // before the canvas is resized or drawn: it may be another viewer's layer
    if (canUseViewportOverlay(renderer, ctx, compose)) {
        const voTarget = prepareViewportOverlayTarget(renderer, ctx, w, h);
        if (voTarget) return voTarget;
    }
    activeClip = false;
    const willSingle = canPresent(renderer, ctx, compose);
    activeVX = 0; activeVY = 0; activeW = w; activeH = h;
    if (willSingle) {
        if (appCv.width !== w || appCv.height !== h) {
            appCv.width = w; appCv.height = h;
            appResizes++;
        }
    } else if (viewportOverlayShown) {
        if (w <= 2048 && h <= 2048) {
            // Reserve a clipped offscreen scratch strip below voH so scratch/blit viewers never clobber visible grid pixels.
            const nextSW = Math.max(w, voScratchW);
            const nextSH = Math.max(h, voScratchH);
            const needW = Math.max(voW, nextSW);
            const needH = voH + nextSH;
            const resized = (appCv.width !== needW || appCv.height !== needH
                || nextSW !== voScratchW || nextSH !== voScratchH);
            voScratchW = nextSW;
            voScratchH = nextSH;
            if (resized) {
                if (appCv.width !== needW) appCv.width = needW;
                if (appCv.height !== needH) appCv.height = needH;
                appResizes++;
                const dprX = voDprX || 1;
                const dprY = voDprY || 1;
                const cssW = needW / dprX;
                const cssH = needH / dprY;
                const cR = Math.max(0, cssW - voCssW);
                const cB = Math.max(0, cssH - voCssH);
                const appCss = 'position:fixed;left:0;top:0;width:' + cssW + 'px;height:' + cssH
                    + 'px;clip-path:inset(0 ' + cR + 'px ' + cB + 'px 0);pointer-events:none;z-index:1;display:block;';
                if (voLastAppCss !== appCss) {
                    appCv.style.cssText = appCss;
                    voLastAppCss = appCss;
                }
                voDirty = true;
                voGeomDirty = true;
                voNeedsClear = true;
                wakeViewportOverlayViewers(renderer);
            }
            return { mode: 'scratch', grew: resized, needsClearGroup: false };
        }
        // Oversized offscreen exports (>2048px) use the transient blit buffer without retaining huge voScratch backing.
        growCanvasBucket(appCv, Math.max(w, voW), Math.max(h, voH));
        wakeViewportOverlayViewers(renderer);
        return { mode: 'blit', grew: false, needsClearGroup: false };
    } else {
        growCanvasBucket(appCv, w, h);
    }
    return { mode: willSingle ? 'single' : 'blit', grew: false, needsClearGroup: false };
}

function syncDirectGroupSurface(renderer, info) {
    if (!info) return;
    if (info.mode === 'viewport-overlay') {
        if ((info.needsClearVO || voNeedsClear) && gl && appCv) {
            voNeedsClear = false;
            gl.disable(gl.SCISSOR_TEST);
            gl.bindFramebuffer(gl.FRAMEBUFFER, null);
            gl.viewport(0, 0, appCv.width, appCv.height);
            gl.clearColor(0, 0, 0, 0);
            gl.clear(gl.COLOR_BUFFER_BIT);
        }
        return;
    }
    if (!directGroup || (info.mode !== 'group' && info.mode !== 'scratch')) return;
    if (info.needsClearGroup && directGroup.gwPx > 0 && directGroup.ghPx > 0 && gl) {
        directGroup.needsClear = false;
        const cw = Math.min(appCv.width, directGroup.gwPx);
        const ch = Math.min(appCv.height, directGroup.ghPx);
        const y0 = Math.max(0, appCv.height - ch);
        gl.bindFramebuffer(gl.FRAMEBUFFER, null);
        setActiveViewport(0, y0, cw, ch);
        gl.clearColor(0, 0, 0, 0);
        gl.clear(gl.COLOR_BUFFER_BIT);
        if (info.grew) wakeGroupMembers(info.mode === 'group' ? renderer : null);
    }
    if (info.mode === 'group' || (info.mode === 'scratch' && info.grew)) {
        syncDirectGroupCss();
    }
}

function presentViewportOverlay(renderer, ctx, info) {
    const clearIfDirty = () => {
        if (!renderer.__voClearedOnce || renderer._overlay2dDirty) {
            ctx.save();
            ctx.setTransform(1, 0, 0, 1, 0, 0);
            ctx.clearRect(0, 0, ctx.canvas.width, ctx.canvas.height);
            ctx.restore();
            renderer.__voClearedOnce = true;
            renderer._overlay2dDirty = false;
        }
    };
    if (!info || !info.visible) {
        voSkippedOffscreen++;
        clearIfDirty();
        return;
    }
    voDrew.add(renderer);
    viewportOverlayPresents++;
    clearIfDirty();
}

function presentDirectGroup(renderer, ctx) {
    if (!directGroup || !directGroup.layerWrap || !appCv) return;
    const cv = renderer.canvas;
    if (renderer.__groupPaper === undefined) renderer.__groupPaper = cv.style.background;
    if (getComputedStyle(cv).position === 'static') cv.style.position = 'relative';
    if (cv.style.background !== 'transparent') cv.style.background = 'transparent';
    directGroup.layerWrap.style.display = 'block';
    syncDirectGroupCss();
    directGroupShown = true;
    directGroupDrew.add(renderer);
    ctx.save();
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    ctx.clearRect(0, 0, ctx.canvas.width, ctx.canvas.height);
    ctx.restore();
}

function finishRenderTarget(renderer, ctx, compose, info) {
    activeClip = false;
    if (gl) gl.disable(gl.SCISSOR_TEST);
    if (renderer) renderer._glColdRendered = true;
    const m = info ? info.mode : 'blit';
    if (m === 'viewport-overlay') {
        presentViewportOverlay(renderer, ctx, info);
    } else if (m === 'group') {
        presentDirectGroup(renderer, ctx);
        groupPresents++;
    } else if (m === 'single' && canPresent(renderer, ctx, compose)) {
        presentApp(renderer, ctx);
        singlePresents++;
    } else if (!compose || compose.blit !== false) {
        blitApp(ctx, activeVX, activeVY, activeW, activeH);
        if (renderer && renderer.ctx === ctx) renderer._overlay2dDirty = true;
        if (viewportOverlayShown && m !== 'scratch') { voNeedsClear = true; voDirty = true; voGeomDirty = true; }
        if (m === 'scratch') scratchBlits++;
        else plainBlits++;
    }
}

function setDirectPresent(on) {
    directWant = !!on;
    if (!directWant) { releaseDirect(); releaseDirectGroup(); releaseViewportOverlay(); }
    else { directSuppressUntil = 0; ownerHandoffTimes = []; }
}
function releaseDirect() {
    detachDirectObservers();
    if (appCv && appCv.parentNode) appCv.parentNode.removeChild(appCv);
    if (directOwner && directOwner.canvas && directOwner.__directPaper !== undefined) {
        directOwner.canvas.style.background = directOwner.__directPaper;
        delete directOwner.__directPaper;
        const parent = directOwner.canvas.parentNode;
        if (parent && parent.__directIsolation !== undefined) { parent.style.isolation = parent.__directIsolation; delete parent.__directIsolation; }
    }
    directOwner = null; directShown = false; directGeom = ''; directRadius = '';
}
function noteDirectHandoff(triggerRenderer) {
    const now = performance.now();
    ownerHandoffTimes = ownerHandoffTimes.filter((t) => (now - t) < DIRECT_HANDOFF_WINDOW_MS);
    ownerHandoffTimes.push(now);
    // Multiple alternating viewers trigger DOM layout/layerize thrash in single-layer mode;
    // promote seamlessly to the viewport-fixed shared WebGL2 overlay instead of falling back to blits.
    if (ownerHandoffTimes.length >= DIRECT_HANDOFF_LIMIT) {
        activateViewportOverlay(now, triggerRenderer);
        return true;
    }
    return false;
}
function trackRenderOwner(renderer) {
    const now = performance.now();
    if (viewportOverlayOn && lastRenderOwner && lastRenderOwner !== renderer && now < viewportOverlayUntil) {
        viewportOverlayUntil = now + DIRECT_SUPPRESS_MS;
    } else if (directSuppressUntil > 0 && lastRenderOwner && lastRenderOwner !== renderer && now < directSuppressUntil) {
        directSuppressUntil = now + DIRECT_SUPPRESS_MS;
    }
    lastRenderOwner = renderer;
}
function canPresent(renderer, ctx, compose) {
    if (viewportOverlayOn) return false;
    if (directSuppressUntil > 0 && performance.now() < directSuppressUntil) return false;
    if (renderer && (renderer._gpuDirectMode === 'blit' || renderer._gpuDirectMode === 'scratch')) return false;
    // an owner whose canvas has left the page (show() built a new viewer in
    // the same container, say) gives the layer up to the next one that asks
    if (directOwner && directOwner !== renderer && !(directOwner.canvas && directOwner.canvas.isConnected)) releaseDirect();
    return directWant && directHolds === 0 && !compose && !!renderer && !!renderer.canvas && ctx === renderer.ctx
        && renderer.canvas.isConnected !== false
        && (!directOwner || directOwner === renderer);
}
function presentApp(renderer, ctx) {
    if (directGroup) releaseDirectGroup();
    if (viewportOverlayOn) releaseViewportOverlay();
    const cv = renderer.canvas;
    if (directOwner !== renderer) {
        directOwner = renderer;
        renderer.__directPaper = cv.style.background;
        if (getComputedStyle(cv).position === 'static') cv.style.position = 'relative';
        // THE LAYER GOES AFTER THE CANVAS, at z-index -1, so a host or a probe
        // that takes the first canvas in the container still gets the app's.
        // Under the parent's own stacking context (isolation: isolate, which
        // changes no layout), so -1 sits above the parent's background rather
        // than behind it.
        // ...and marked, for a host or a probe that counts canvases
        appCv.setAttribute('data-py2dmol-layer', '');
        const parent = cv.parentNode;
        if (parent && parent.style && parent.__directIsolation === undefined) {
            parent.__directIsolation = parent.style.isolation;
            parent.style.isolation = 'isolate';
        }
    }
    // the app's canvas goes clear, so the layer shows through; parts/ui.js
    // paints the paper onto it on a background change, so this is per frame
    if (cv.style.background !== 'transparent') cv.style.background = 'transparent';
    placeLayer(cv, !directShown);
    directShown = true;
    attachDirectObservers(cv);
    if (appCv.parentNode !== cv.parentNode || cv.nextSibling !== appCv) cv.parentNode.insertBefore(appCv, cv.nextSibling);
    // the paper the 2D pass painted comes off, and the overlays go on over the layer
    ctx.save();
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    ctx.clearRect(0, 0, ctx.canvas.width, ctx.canvas.height);
    ctx.restore();
    if (renderer) renderer._overlay2dDirty = false;
    directDrew = true;
}
// WHERE THE LAYER GOES: over the canvas's CONTENT box (inside its border, which
// the canvas keeps drawing over the layer), with its corners, since the embed
// rounds them. PLACED BEFORE IT IS INSERTED - in the flow for even a moment it
// is a block as tall as itself, the canvas moves down by that, and the offsets
// read after are where the canvas was pushed to. Written only when the place
// moved, or when `force` says the layer is coming back from hidden.
function placeLayer(cv, force) {
    const left = cv.offsetLeft + cv.clientLeft, top = cv.offsetTop + cv.clientTop;
    const geom = left + ',' + top + ',' + cv.clientWidth + ',' + cv.clientHeight;
    if (geom === directGeom && !force) return false;
    if (geom !== directGeom) {
        directGeom = geom;
        directRadius = getComputedStyle(cv).borderRadius || '0';
    }
    appCv.style.cssText = 'position:absolute;left:' + left + 'px;top:' + top + 'px;width:'
        + cv.clientWidth + 'px;height:' + cv.clientHeight + 'px;pointer-events:none;z-index:-1;border-radius:'
        + (directRadius || '0') + ';';
    return true;
}
// 🔴 THE PAGE MOVES WITHOUT THE VIEWER DRAWING. The layer is absolutely placed
// at offsets measured when the owner last presented, so anything that moved
// the canvas since - a block inserted above it in its own parent, a font or an
// image loading above it, a notebook output growing - left the picture where
// the canvas used to be while the canvas and its overlays moved on: measured
// 70px off on the website with a block inserted inside #canvasContainer, and a
// whole embed's picture outside its box. Asked every frame from the renderer's
// own animation loop (core/mol.js animate), which already runs every frame, so
// this adds no wakeups: when nothing moved it is four property reads on a
// layout that is already clean.
function syncDirect(renderer) {
    if (!directShown || !appCv || directOwner !== renderer || !appCv.parentNode) return false;
    // 🔴 NOT AFTER A FRAME THAT DREW, ONCE. presentApp has just placed the layer for
    // that frame, and placing it reads offsetLeft, clientWidth and getComputedStyle - a
    // layout the page may owe, measured at 0.49 ms a frame of self time on a fight in
    // protein_fighter, which draws on every frame. This exists for the frames where
    // nothing drew and the page moved underneath, so the flag is CONSUMED rather than
    // tested: the frame after a draw skips, and a page that then stops drawing is
    // followed from the next frame on. Left as a plain test it skipped for good, since
    // nothing clears the flag until the next draw - tests/gpu_direct.py's inserted
    // block, which moves the canvas with no render, stayed 37 px behind.
    if (directDrew) { directDrew = false; return false; }
    const cv = renderer.canvas;
    if (!cv || !cv.isConnected) return false;
    return placeLayer(cv, false);
}
// HELD OFF WHILE SOMETHING READS THE APP'S CANVAS. A recording samples that
// canvas (captureStream, or a GIF's drawImage of it), and with the layer on it
// would get the overlays alone. A hold counts; while any stands the frame is
// blitted as it always was and the layer is hidden; the release puts it back.
let directHolds = 0;
function holdDirect() {
    directHolds += 1;
    if (directGroup && directGroup.layerWrap) {
        directGroup.layerWrap.style.display = 'none';
        directGroupShown = false;
    }
    if (viewportOverlayShown && appCv) {
        appCv.style.display = 'none';
        voLastAppCss = '';
        viewportOverlayShown = false;
        voNeedsClear = true;
    }
    let released = false;
    return () => {
        if (!released) {
            released = true;
            directHolds = Math.max(0, directHolds - 1);
            if (directHolds === 0 && directGroup) {
                directGroup.needsClear = true;
                wakeGroupMembers(null);
            }
            if (directHolds === 0 && viewportOverlayOn) {
                voDirty = true;
                voGeomDirty = true;
                voNeedsClear = true;
                wakeViewportOverlayViewers(null);
            }
        }
    };
}
function hideDirect() {
    detachDirectObservers();
    if (directShown && appCv) { appCv.style.display = 'none'; directShown = false; }
}
function keepOwnerFrame(renderer) {
    if (directGroup && directGroupShown) return;
    if (!directShown || !appCv || !directOwner || directOwner === renderer) return;
    const ctx = directOwner.ctx;
    if (ctx && ctx.drawImage) {
        ctx.save();
        ctx.setTransform(1, 0, 0, 1, 0, 0);
        ctx.clearRect(0, 0, ctx.canvas.width, ctx.canvas.height);
        ctx.drawImage(appCv, 0, 0, ctx.canvas.width, ctx.canvas.height);
        ctx.restore();
        directOwner._overlay2dDirty = true;
    }
    hideDirect();
    noteDirectHandoff(renderer);
}
function screenFrame(renderer, phase) {
    if (phase === 'begin') {
        directDrew = false;
        directGroupDrew.delete(renderer);
        voDrew.delete(renderer);
        return;
    }
    if (directOwner === renderer && !directDrew) hideDirect();
    if (directGroup && directGroup.viewers.has(renderer) && !directGroupDrew.has(renderer)) {
        const slot = directGroup.slots.get(renderer);
        if (slot && gl && appCv) {
            gl.bindFramebuffer(gl.FRAMEBUFFER, null);
            setActiveViewport(slot.rx, Math.max(0, appCv.height - (slot.topPx + slot.vh)), slot.vw, slot.vh);
            gl.clearColor(0, 0, 0, 0);
            gl.clear(gl.COLOR_BUFFER_BIT);
        }
    }
    if (viewportOverlayOn && voViewers.has(renderer) && !voDrew.has(renderer)) {
        const slot = voSlots.get(renderer);
        if (slot && slot.visible) {
            if (gl && appCv) {
                gl.bindFramebuffer(gl.FRAMEBUFFER, null);
                gl.enable(gl.SCISSOR_TEST);
                gl.scissor(slot.scX, slot.scY, slot.scW, slot.scH);
                gl.clearColor(0, 0, 0, 0);
                gl.clear(gl.COLOR_BUFFER_BIT);
                gl.disable(gl.SCISSOR_TEST);
            }
            restoreVoViewerCss(renderer);
        }
    }
}
function directPresent() {
    return { on: directWant, shown: directShown || directGroupShown || viewportOverlayShown,
        owner: !!(directOwner || directGroup || viewportOverlayOn),
        groupShown: directGroupShown, viewportOverlayShown,
        inPage: !!(appCv && appCv.parentNode), holds: directHolds };
}

/* THE OFFSCREEN CANVAS ONTO THE ONE THE APP OWNS, under whatever transform it
 * is holding - which is why this saves and restores it. Exported as well,
 * because a composed frame's last painter may be the one that declined, and
 * the pixels the first one drew still have to reach the page.
 */
function blitApp(ctx, sx, sy, sw, sh) {
    if (!appCv || !ctx || !ctx.drawImage) return false;
    ctx.save();
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    const dw = sw || ctx.canvas.width;
    const dh = sh || ctx.canvas.height;
    const ox = sx || 0;
    const oy = Math.max(0, appCv.height - ((sy || 0) + dh));
    const cw = Math.min(dw, Math.max(0, appCv.width - ox));
    const ch = Math.min(dh, Math.max(0, appCv.height - oy));
    if (cw > 0 && ch > 0) ctx.drawImage(appCv, ox, oy, cw, ch, 0, 0, dw, dh);
    ctx.restore();
    return true;
}

/* ------------------------------------------------- a context that draws nothing
 * The capture runs the real renderer for its primitives, not for a picture, so
 * it is handed a sink. Every 2D call is a no-op and the few that must return
 * something return the least it will accept.
 */
function nullCtx(w, h) {
    const noop = () => {};
    return new Proxy({}, { get: (t, k) => {
        if (k === 'canvas') return { width: w, height: h };
        if (k === 'getSerializedSvg') return undefined;   // or it takes the SVG path
        if (k === 'measureText') return () => ({ width: 10 });
        if (k === 'createLinearGradient' || k === 'createRadialGradient') {
            return () => ({ addColorStop: noop });
        }
        if (k === 'getImageData') return () => ({ data: new Uint8ClampedArray(4) });
        return noop;
    }, set: () => true });
}

/* ------------------------------------------------------------ module state
 * Everything the camera needs is module state with a setter rather than a
 * parameter on every call, because the port reads it in a dozen places and
 * threading it through each would have made the extraction from the harness a
 * rewrite instead of a move. The two consumers push their view in and the
 * module never asks where it came from.
 */
function setStdDev(v) { sceneStdDev = v; }
function setCapturing(on) { capturing = !!on; }
function getResident() { return resident; }
function clearResident() { resident = null; activeCacheEntry = null; }
function hasGL() { return !!gl; }
function clearGL() {
    for (let i = 0; i < resetCallbacks.length; i++) {
        try { resetCallbacks[i](gl); } catch (_) {}
    }
    glEpoch++;
    layerTargetFbo = null;
    liveGLHandles.clear();
    bufVaoMap.clear();
    clearGpuFences();
    voTickActive = false; liveOwnersCached = -1;
    gl = null; paperTex = null; boundPaperTex = null; spareMesh = null; activeCacheEntry = null; meshCacheClear();
    zFbo = null; zTex = null; zRb = null; aoFbo = null; aoTex = null; aoFbo2 = null; aoTex2 = null; cTex = null; gFbo = null;
    residentStations = null;
    prog = null; prog3 = null; progStations = null; progInk = null; progTube = null; progAO = null; progBlur = null; progCopy = null;
    stationLinkError = null; stationProgAttempted = false; occExtChecked = false; occOk = false;
    spareTube = null; activeTubeEntry = null; tubeCacheClear(); tubeLive = null; tubeSig = null; tubeOwner = null; tubeCount = 0;
    lastFillBytes = 0; lastEdgeBytes = 0; appOwner = null; appPalSig = ''; appResized = false; visStamp = ''; visStateStamp = '';
    ownerHandoffTimes = []; directSuppressUntil = 0; lastRenderOwner = null; directRadius = '';
    occTexW = 0; occTexH = 0; activeVX = 0; activeVY = 0; activeW = 0; activeH = 0; maxBackingCache = 0;
    activeClip = false;
    directGroupShown = false; directGroupDrew.clear();
    if (directGroup) { directGroup.geomDirty = true; directGroup.needsClear = true; }
    releaseDirect();
    releaseViewportOverlay();
    voKnownViewers.clear();
}
function getShow() { return { ribbon: showRibbon, sticks: showSticks }; }
function isCapturing() { return capturing; }
function setRot(m) { viewRot = m; }
function getZoom() { return viewZoom; }
function getEdgeCount() { return edgeCount; }
// IS WEBGL2 THERE AT ALL? Asked once and remembered - and the probe context is
// handed back immediately. A browser keeps only a dozen or so live WebGL
// contexts and drops the oldest when it runs out, so a probe that leaks one per
// call eventually costs a real renderer its context: the symptom was the GPU
// checkbox quietly disappearing from the panel after a few reloads.
let availCache = null;
function available() {
    if (availCache !== null) return availCache;
    if (typeof document === 'undefined' || typeof window === 'undefined') {
        availCache = false; return false;
    }
    availCache = (typeof window.WebGL2RenderingContext === 'function');
    return availCache;
}

window.py2dmolCartoonGPU = {
    // the app's entry, and the two calls that go with it
    // a build marker, so "is the browser running what I just wrote" is one
    // question with one answer rather than a guess
    build: 'plate-plain-2',
    // WHETHER THE STATION SHADER IS USABLE ON THIS DRIVER, and why not when it
    // is not. Nothing draws with it yet; this is what the gate reads.
    stationProgram: () => { if (gl) ensureStationProg(); return { linked: !!progStations, error: stationLinkError }; },
    stationMeshOf, stationMeshNow, makeResidentStations,
    installStations, updateStations,
    clearResidentStations, setStationDraw,
    stationRefusal: () => stationRefusal,
    edgeRefresh: () => lastEdgeRefresh,
    stickRefresh: () => lastStickRefresh,
    stationUpdate: () => lastStationUpdate,
    // 🔴 WHETHER THERE IS A KEY TO COMPARE AGAINST AT ALL. The fast path needs
    // topoSig === appTopoSig, and a NULL appTopoSig fails that comparison
    // silently - it is not a mismatch, so the "which term moved" diagnostic
    // does not fire either, and a probe sees a rebuild with no reason attached.
    // That cost a session's worth of guessing on a nucleic structure.
    topoSignature: () => appTopoSig,
    // WHY THE LAST FRAME REBUILT, in one string, surviving that rebuild.
    stationDecline: () => stationDecline,
    meshMissing: () => lastMeshMissing,
    // HOW THE MESH IS DIVIDED, which is what decides whether the tail can be
    // refreshed: part 0 must be exactly what the station table describes.
    partSpans: () => (residentPartSpans || []).map((p) => p.count),
    // ...and what the MESH holds, which is the other half of the question: the
    // table covers a prefix, so count against residentCount is the size of the
    // tail that is NOT described by stations.
    residentCount: () => (resident ? resident.count : 0),
    // WHAT A SPLICE WOULD HAVE LOOKED LIKE ON THE LAST FRAME THAT DECLINED.
    // Null when the two tables were identical or could not be decomposed. The
    // mesh itself cannot be exported: stationMeshOf hands back SUBARRAYS of a
    // shared scratch, so it describes the next frame by the time anyone reads
    // it. The plan is a handful of numbers and does not move.
    stationSplice: () => lastSplicePlan,
    stationsResident: () => (residentStations ? {
        count: residentStations.count,
        stations: residentStations.stationCount,
        pieces: residentStations.pieceCount,
        bytes: residentStations.bytes,
        // 🔴 WHETHER THE CARD STILL HAS THE OBJECTS THIS TABLE NAMES. A table is
        // CPU arrays plus three GL handles, and every comparison on the fast path
        // reads the arrays - so a table whose buffer or textures were deleted
        // agrees with everything and draws through objects that no longer exist.
        // WebGL does not throw on that; it no-ops the write and draws garbage.
        live: !!(gl && residentStations.buf && gl.isBuffer(residentStations.buf)
            && gl.isTexture(residentStations.stationTex)
            && gl.isTexture(residentStations.pieceTex)),
        stale: !!residentStations.stale,
    } : null),
    // WHAT THE CARD IS ACTUALLY HOLDING, for a probe that needs to know which
    // half of the fast path is stale. The station textures carry this frame's
    // GEOMETRY and are rewritten per frame; the rows carry the flags and the
    // colour and are written once per BUILD. A frame that draws differently
    // from a rebuild of itself is one or the other, and they want different
    // repairs - see tests/outline_sync.py. Copies, because both are reused.
    // WHAT THE CARD ACTUALLY HOLDS, read back rather than inferred. Every
    // comparison in tests/outline_sync.py so far has been of what was UPLOADED;
    // this is the texture itself, through a framebuffer. Only a probe calls it
    // - a readPixels is a full pipeline stall.
    stationTexels: () => {
        if (!gl || (!residentStations && !resident)) return null;
        const read = (tex, w, texels) => {
            const h = Math.ceil(texels / w);
            const fb = gl.createFramebuffer();
            gl.bindFramebuffer(gl.FRAMEBUFFER, fb);
            gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0,
                gl.TEXTURE_2D, tex, 0);
            const ok = gl.checkFramebufferStatus(gl.FRAMEBUFFER)
                === gl.FRAMEBUFFER_COMPLETE;
            let out = null;
            if (ok) {
                out = new Float32Array(w * h * 4);
                gl.readPixels(0, 0, w, h, gl.RGBA, gl.FLOAT, out);
            }
            gl.bindFramebuffer(gl.FRAMEBUFFER, null);
            gl.deleteFramebuffer(fb);
            return ok ? Array.from(out) : null;
        };
        // ...and the instance BUFFERS, which is the half nothing has compared.
        // `residentStations.rows` is a CPU copy written once at install; the
        // buffer on the card is what the draw reads, and anything that patches
        // it without writing the copy back - a palette patch, a halo, a stick
        // span - is invisible to every comparison made from the copy.
        const readBuf = (b, floats) => {
            if (!b || !(floats > 0)) return null;
            const out = new Float32Array(floats);
            gl.bindBuffer(gl.ARRAY_BUFFER, b);
            gl.getBufferSubData(gl.ARRAY_BUFFER, 0, out);
            return Array.from(out);
        };
        // ...and the two textures the DRAW samples that nothing above compares:
        // the per-residue visibility map and the PALETTE. The palette is
        // resolved by makeResident on every rebuild - setPalette(paletteSource())
        // - and never by a station update, so its content is whatever the last
        // build worked out. recolour() re-applies the same SOURCE and so cannot
        // show a difference; only reading the texture can.
        const readByte = (tex, w, h) => {
            if (!tex || !(w > 0) || !(h > 0)) return null;
            const fb = gl.createFramebuffer();
            gl.bindFramebuffer(gl.FRAMEBUFFER, fb);
            gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0,
                gl.TEXTURE_2D, tex, 0);
            const ok = gl.checkFramebufferStatus(gl.FRAMEBUFFER)
                === gl.FRAMEBUFFER_COMPLETE;
            let out = null;
            if (ok) {
                out = new Uint8Array(w * h * 4);
                gl.readPixels(0, 0, w, h, gl.RGBA, gl.UNSIGNED_BYTE, out);
            }
            gl.bindFramebuffer(gl.FRAMEBUFFER, null);
            gl.deleteFramebuffer(fb);
            return ok ? Array.from(out) : null;
        };
        const readPackedU32 = (b, words) => {
            if (!b || !(words > 0)) return null;
            const out = new Uint32Array(words);
            gl.bindBuffer(gl.ARRAY_BUFFER, b);
            gl.getBufferSubData(gl.ARRAY_BUFFER, 0, out);
            return out;
        };
        const rawFill = readPackedU32(buf3, resident ? resident.count * FILL_WORDS : 0);
        const rawEdge = readPackedU32(bufInk, edgeCount * EDGE_WORDS);
        return {
            palette: readByte(palTex, palW, palH),
            vis: readByte(visTex, visW, visH),
            stations: residentStations ? read(residentStations.stationTex, residentStations.stationW,
                residentStations.stationCount * 4) : null,
            pieces: residentStations ? read(residentStations.pieceTex, residentStations.pieceW,
                Math.max(1, residentStations.pieceCount * 2)) : null,
            rowBuf: residentStations ? readBuf(residentStations.buf,
                residentStations.count * STATION_ROW) : null,
            fillBuf: rawFill ? Array.from(_unpackFillRows(rawFill)) : null,
            // 🔴 AND THE OUTLINE BUFFER, which nothing compared for two
            // sessions. The ink pass draws whether or not the outline is
            // switched on - a contact is not an outline - so a probe that set
            // outlineMode off and concluded "it is not the outline" was
            // comparing pictures that both still had one.
            inkBuf: rawEdge ? Array.from(_unpackEdgeRows(rawEdge)) : null,
            edgeFloats: 20,
            edSrc: residentEdges && residentEdges.edSrc ? Array.from(residentEdges.edSrc) : null,
        };
    },
    // A PROBE'S SCALPEL: write one lane of the station rows and re-upload.
    // tests/outline_sync.py uses it to settle whether the one field that
    // differs between a fast frame and a rebuilt one - lane 6, kAvg - is what
    // the picture is differing over. An earlier attempt wrote the PIECE's k
    // instead of the rebuild's own row values and left a third of the lane
    // still differing, so it proved nothing either way.
    patchStationLane: (lane, values) => {
        if (!gl || !residentStations || !residentStations.rows) return 0;
        const rw = residentStations.rows;
        const n = Math.min(residentStations.count, values.length);
        let moved = 0;
        for (let f = 0; f < n; f += 1) {
            const at = f * STATION_ROW + lane;
            if (rw[at] !== values[f]) { rw[at] = values[f]; moved += 1; }
        }
        gl.bindBuffer(gl.ARRAY_BUFFER, residentStations.buf);
        gl.bufferData(gl.ARRAY_BUFFER, rw, gl.DYNAMIC_DRAW);
        return moved;
    },
    // ONE INSTANCE, WHOLE: its eighteen-float row and the sixteen floats of
    // the station it names. A bisect that says "instance 0 is drawn in one arm
    // and not the other" wants exactly this printed side by side.
    instanceDump: (i) => {
        if (!residentStations || !residentStations.rows) return null;
        const rw = residentStations.rows;
        const row = [];
        for (let k = 0; k < STATION_ROW; k += 1) row.push(rw[i * STATION_ROW + k]);
        const pad = residentStations.stationPad;
        const st = [];
        const at = Math.round(row[0]) * 16;
        if (pad) for (let k = 0; k < 16; k += 1) st.push(pad[at + k]);
        return {row, station: st, at: row[0], surf: row[1], piece: row[2]};
    },
    stationLane: (lane) => {
        if (!residentStations || !residentStations.rows) return null;
        const rw = residentStations.rows;
        const out = new Array(residentStations.count);
        for (let f = 0; f < residentStations.count; f += 1) {
            out[f] = rw[f * STATION_ROW + lane];
        }
        return out;
    },
    // THE GL CANVAS ITSELF. Everything drawn by this file lands here and is
    // then BLITTED onto the canvas the app owns, which afterwards carries
    // whatever the 2D painter puts on top - halos, contacts, labels,
    // selection. A probe comparing the app's canvas is comparing both, and a
    // difference in the second looks exactly like a difference in the first.
    glCanvas: () => appCv,
    // THE TEXTURE HANDLES BY NAME, so a probe can say WHICH texture is bound
    // to a unit rather than that some object is. Two arms binding different
    // textures to one unit set the same sampler uniform, so a uniform diff
    // cannot see it - and the first version of the GL recorder filtered
    // bindTexture out of the comparison entirely.
    // ...and the BUFFER handles, for the same reason. A log that prints an
    // object id cannot tell "the station rows" from "a buffer left bound by
    // something else", and the two arms allocate different objects, so ids
    // alone always differ and always look like noise.
    // A CLAMP ON THE INSTANCE COUNT, for a probe that needs to find WHICH
    // instance draws a given patch of pixels. Bisecting on it turns "these
    // thirty pixels differ" into "instance 4,213 differs", which is a face,
    // a station and a row that can be printed side by side.
    setInstanceLimit: (n) => { instanceLimit = (typeof n === 'number') ? n : -1; },
    bufferIds: () => ({
        stationRows: residentStations ? residentStations.buf : null,
        fill: buf3, ink: bufInk,
    }),
    textureIds: () => ({
        station: residentStations ? residentStations.stationTex : null,
        piece: residentStations ? residentStations.pieceTex : null,
        palette: palTex, vis: visTex,
    }),
    stationDump: () => (residentStations ? {
        // ...and the scale the draw actually uses. A rebuilt mesh carries this
        // frame's own scale with a ratio of one; a mesh kept from an earlier
        // frame carries THAT frame's scale and a ratio to correct it. The two
        // are equal in arithmetic and not in floating point, and every vertex
        // is multiplied by the result.
        drawScale: resident ? resident.scale * viewScaleMul : -1,
        // ...and the depth range, which maps every vertex's z. Two coincident
        // faces - the two sides of a zero-thickness slab, which is what a
        // Richardson helix is - are decided by the depth test, so a difference
        // in the last bits here changes WHICH of them the reader sees. Same
        // hue, different lightness, at a handful of pixels.
        // ...and how much of the mesh the table does NOT describe. Everything
        // past it - side chains, ligands, lone atoms, contacts - is refreshed
        // by refreshSticksFrom on a different route from the ribbon, so a
        // difference that lands in a compact blob wants to be told apart from
        // one on the backbone.
        residentCount: resident ? resident.count : -1,
        // ...and how many centroids stand behind the station count, because
        // the depth-range correction reads one against the other.
        centroidLen: (resident && resident.centroids) ? resident.centroids.length : -1,
        tail: resident ? resident.count - residentStations.count : -1,
        zMin: resident ? resident.zMin : -1,
        zMax: resident ? resident.zMax : -1,
        rad: resident ? resident.rad : -1,
        buildScale: resident ? resident.scale : -1,
        scaleMul: viewScaleMul,
        count: residentStations.count,
        stations: residentStations.stationCount,
        pieces: residentStations.pieceCount,
        rows: Array.from(residentStations.rows || []),
        stationPad: Array.from(residentStations.stationPad || []),
        piecePad: Array.from(residentStations.piecePad || []),
        stationsData: residentStations.stations,
        faceStation: Array.from(residentStations.faceStation || []),
        faceSurf: Array.from(residentStations.faceSurf || []),
        facePiece: Array.from(residentStations.facePiece || []),
    } : null),
    render: renderApp, renderTube: renderTubeApp, blit: blitApp,
    // the GL canvas on the page under the app's, instead of copied into it
    setDirectPresent, directPresent, screenFrame, holdDirect, syncDirect,
    isConstrained: () => softwareGL,
    gpuInFlight: pruneGpuFences,
    markGpuFrameEnd,
    invalidate, setMeshCacheConfig, meshCacheStats, releaseOwner, paramsFromRenderer,
    occStats: () => ({ occAllocs, appResizes, aoPasses, aoSkipsMotion, visStateUploads,
        projectCalls, projectMarkCalls,
        groupPresents, viewportOverlayPresents, voSkippedOffscreen, scratchBlits, singlePresents, plainBlits,
        occW, occH, occTexW, occTexH,
        appW: appCv ? appCv.width : 0, appH: appCv ? appCv.height : 0,
        groupShown: directGroupShown, viewportOverlayShown }),
    setDirectGroup, joinDirectGroup, leaveDirectGroup, releaseDirectGroup,
    projectPositions, projectPending,
    available, prewarmVO, initGL, hasGL, clearGL, setZoomExact,
    setResidueMap, setSize, setPaletteSource, setDefaultParams, setOrtho,
    setPixelRatio, setFocalLength, setPaper, recolour,
    facesOf, makeResident, drawResident, drawInk, nullCtx,
    getResident, clearResident, getEdgeCount,
    getResidentEdges: () => residentEdges,
    setPalette, setResidueVisible, setAllResiduesVisible,
    setResidueOpacity, setAllResiduesOpacity, setVisible, getShow,
    setStdDev, setCapturing, isCapturing, currentZoom, setZoom, zoomBy, getZoom,
    rotateView, setViewYawPitch, currentRot, setRot,
    focalLength, orthoAmount, isPersp, viewVecAt, unproject,
    noteDragVelocity, stopInertia, inertiaStep, startInertia,
    // The measurement harness reaches in for the pieces that only make sense
    // beside it - the CPU painter it compares against, the matrix helpers its
    // fixtures are built with. Not part of the contract with the app.
    _layersBridge: {
        getGL: () => gl,
        getCanvas: () => appCv,
        getViewport: () => ({ x: activeVX, y: activeVY, w: activeW, h: activeH }),
        getActiveZRange: () => activeZRange,
        getPixelRatio: () => pixelRatio,
        getEpoch: () => glEpoch,
        getPaper: () => PAPER,
        getClearAlpha: () => clearAlpha,
        getCopyProg: () => { ensureOccProgs(true); return progCopy; },
        getClip: () => ({ near: clipNear, far: clipFar, fade: clipFade }),
        setClipPlanes,
        getClipPlanes: () => clipPlanesMeta,
        CLIP_GLSL,
        GRAIN_GLSL,
        VSQUAD,
        FSCOPY,
        uLoc,
        aLoc,
        trackGL,
        dropGLBuf,
        dropGLTex,
        setActiveViewport,
        linkProgs,
        uploadClip,
        captureAppProjection,
        bufferFits,
        viewSpanOf,
        spanFit,
        clearToPaper,
        ensureAppCanvasAndGL,
        prepareRenderTarget,
        checkDeferredSoftwareGL,
        syncDirectGroupSurface,
        finishRenderTarget,
        setRot,
        setOrtho,
        setZoomExact,
        setPixelRatio,
        setClearAlpha,
        setFocalLength,
        setClipSlab,
        setPaper,
        currentRot,
        isPersp,
        focalLength,
        isSoftwareGL: () => softwareGL,
        onResetGL: (fn) => { if (typeof fn === 'function') resetCallbacks.push(fn); },
    },
    __internals: {
        PAPER, toneOf, residueOf, paintCPU, paintGPU,
        matT, matMul, dotv, apply, rotYawPitch,
        rotationMatrixX: glRotX, rotationMatrixY: glRotY,
    },
};
})();
