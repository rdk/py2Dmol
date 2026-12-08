// ============================================================================
// src/parts/orient.js
// ---------------------------------
// AI Context: TURNING A STRUCTURE TO FACE THE READER (orientToBestView)
// - The best-view search and the animation that flies the camera there.
// ============================================================================
(function () {
'use strict';

// SIX HUNDRED LINES THAT LIVED IN THE WEB APP FOR NO REASON BUT HISTORY.
//
// Orienting is geometry: it belongs wherever a structure is drawn, which is the
// notebook and an embedded viewer as much as the website. It sat in
// src/app/main.js because of two lines - it read the renderer off the app's
// `viewerApi` and the object name off the app's #objectSelect dropdown - and
// neither of those is anything but a parameter.
//
// It needs the maths in src/io/math.js: bestViewTargetRotation_relaxed_AUTO for
// the search, and rotationAngleBetweenMatrices and lerpRotationMatrix for the
// flight. That file is 6 KB minified and has no other dependencies, which is
// what makes carrying this into an embed cheap.

// ONE FLIGHT PER VIEWER, NOT ONE PER PAGE.
//
// This was a module-level object, so every viewer on the page shared a single
// animation state - and the last one to press Orient took it. The symptom is
// quiet and looks like the feature is broken rather than the state: the
// earlier viewer stops mid-flight at whatever angle it had reached, with
// isOrientAnimating stuck true, so it never finishes and never clears its
// shadow cache. Found on embed.html, where two sections orient as the page
// loads and the first one simply did not zoom.
//
// Held on the renderer, which is the thing a flight belongs to.
// ============================================================================
// THE CAMERA PATH
// ============================================================================
// A flight moves three things: where the camera looks (`centre`), how much it
// takes in (`extent`), and the shape of that (`aspect`). Interpolating each of
// them linearly is the obvious thing and it is why Orient overshot.
//
// 🔴 MAGNIFICATION IS 1 / EXTENT, SO A LINEAR RAMP IN EXTENT IS NOT A LINEAR
// RAMP IN ZOOM. Going 38 A -> 8 A linearly, half the flight is spent between
// 38 and 23 - a magnification change of 1.6x - and the remaining 2.9x arrives
// in the second half. The picture creeps, then rushes. Zoom is MULTIPLICATIVE,
// so the even path is the geometric one:
//
//     e(t) = e0 * (e1 / e0)^t
//
// 🔴 AND A PAN MUST BE EVEN ON THE SCREEN, NOT IN THE MOLECULE. Moving the
// centre linearly while the extent shrinks fivefold means the last frames
// cover five times the screen distance of the first. Together with the zoom
// that reads as the camera swooping out and back - which is what was reported.
//
// Screen speed is (dc/dt) / e, so for it to be constant dc/dt must be
// proportional to e(t). Integrating e0 * k^t gives the pan weight:
//
//     w(t) = (k^t - 1) / (k - 1),   k = e1 / e0
//
// which is the fraction of the pan completed at t. At k = 1 that is 0/0 and
// the answer is t - with no zoom, an even pan already IS even on screen - and
// near 1 the expression is numerically poor, hence the explicit branch.
//
// This is the core of Van Wijk & Nuij's smooth zoom-and-pan, minus the part
// that also chooses the DURATION; the duration here is still the rotation's,
// which is what keeps a flight feeling like one movement rather than two.
// 🔴 AND `zoom` IS PART OF THE MAGNIFICATION, NOT A SEPARATE MOVEMENT.
// _viewportScale returns `baseScale(extent, aspect) * zoom`, and orient ramped
// the zoom LINEARLY to 1.0 while this ramped the extent geometrically. A
// geometric ramp times a linear one is not monotonic: with the reader zoomed
// in at 2.5 and the extent closing on a selection, the product rises, dips and
// rises again - sudden zoom in and out, mid-flight, with each half of the
// camera doing exactly what it was told. Caught by counting writes to
// viewerState during one flight: extent 58, center 58, zoom 57.
//
// Both are multiplicative - a zoom of 2 means twice as big, exactly as half
// the extent does - so both take the geometric path and their quotient, which
// is what the eye sees, is geometric too.
// ...written through core/mol.js's setViewSpan, so the extent and the aspect
// cannot be put down separately or in two conventions. Orient measures a
// radius and a shape; what is STORED is the half-span pair, normalised one way
// for everybody.
// 🔴 `frame` IS A TRAJECTORY FRAME IN THIS PROJECT, NEVER THE VIEWPORT.
// The camera's is a VIEW SPAN. This helper was called `frame` for one
// commit and `const frame = object.frames[currentFrame]`, eighty lines
// below, shadowed it inside the very function that needed it - so the
// call read `frame is not a function`, which is a shadowed binding and
// looks nothing like a missing one. The two meanings had already been
// mixed in `viewSpanOf`, `viewScaleMul` and `setViewTransform` before
// they were renamed.
function setViewSpanFrom(renderer, extent, aspect) {
    setViewSpan(renderer.viewerState, halfSpanOf(extent, aspect));
}

// 🔴 AND WHAT MUST BE EVEN IS THE MAGNIFICATION ITSELF, NOT ITS INGREDIENTS.
//
// The scale is `padding * min(w / ax, h / ay) / (2 * extent) * zoom`. Making
// the extent geometric and the aspect linear makes each INPUT well behaved and
// still leaves the output free to misbehave, because of the `min`: if one axis
// grows while the other shrinks, the term that binds SWAPS part way, and the
// minimum of a rising and a falling function rises and then falls. The picture
// zooms in and back out with every input moving monotonically.
//
// So the magnification is interpolated directly - geometric between the two
// endpoint scales - and the extent is SOLVED to produce it:
//
//     M(t) = M0 * (M1 / M0)^t          and      e(t) = S(a(t)) * zoom(t) / M(t)
//
// where S(a) = min(w / ax, h / ay). At t = 0 that returns e0 exactly and at
// t = 1, e1, so the flight still lands where it was told. **And when the two
// endpoints have the SAME magnification it is constant for the whole flight**
// - a reframing that does not change the zoom no longer animates one, which
// is the case that was reported.
//
// Needs the viewport, which is the one thing here that is not camera state;
// without it this falls back to the geometric extent, which is what it did
// before and is right whenever the aspect is not moving.
function cameraAt(fromHalf, toHalf, fromCentre, toCentre, t, view) {
    const pos = (v, fallback) => ((v > 0) ? v : fallback);
    const h0 = { x: pos(fromHalf.x, 1), y: pos(fromHalf.y, 1) };
    const h1 = { x: pos(toHalf.x, h0.x), y: pos(toHalf.y, h0.y) };
    // THE SHAPE LINEARLY, THE SIZE SOLVED. Interpolating both half-spans
    // geometrically would be the obvious thing and it is not enough: the scale
    // is a `min` of the two terms, so when one axis grows while the other
    // shrinks the binding term swaps part way and the minimum rises and then
    // falls. Interpolating the MAGNIFICATION and solving the size for it is
    // monotonic by construction - and constant when the two ends ask for the
    // same one, which is a reframing that does not zoom.
    const fit = (h) => Math.min((view && view.w > 0 ? view.w : 1) / (2 * h.x),
                                (view && view.h > 0 ? view.h : 1) / (2 * h.y));
    let half;
    if (view && view.w > 0 && view.h > 0) {
        const m0 = fit(h0);
        const m1 = fit(h1);
        // ...the shape at t, then scaled so its fit is the geometric one
        const shape = { x: h0.x + (h1.x - h0.x) * t, y: h0.y + (h1.y - h0.y) * t };
        const want = m0 * Math.pow(m1 / m0, t);
        const k = fit(shape) / want;
        half = { x: shape.x * k, y: shape.y * k };
    } else {
        half = { x: h0.x * Math.pow(h1.x / h0.x, t),
                 y: h0.y * Math.pow(h1.y / h0.y, t) };
    }
    // ...and the pan rides on the size, because screen speed is (dc/dt) / half.
    const s0 = Math.max(h0.x, h0.y);
    const s1 = Math.max(h1.x, h1.y);
    const k2 = s1 / s0;
    // ...1e-6 is where (k^t - 1) / (k - 1) stops being worth computing, not a
    // tolerance on anything physical.
    const w = (Math.abs(k2 - 1) < 1e-6) ? t : (Math.pow(k2, t) - 1) / (k2 - 1);
    const lerp = (a, b, u) => a + (b - a) * u;
    return {
        half,
        centre: (fromCentre && toCentre) ? {
            x: lerp(fromCentre.x, toCentre.x, w),
            y: lerp(fromCentre.y, toCentre.y, w),
            z: lerp(fromCentre.z, toCentre.z, w),
        } : null,
    };
}
if (typeof window !== 'undefined') window.py2dmolCameraAt = cameraAt;

/**
 * A VIEW SPAN, FLOORED PER AXIS, AND STORED THE WAY IT ALWAYS IS.
 *
 * The span is `(extent, aspect)` - `extent * aspect.x` and `extent * aspect.y` are the two
 * half-spans in Angstrom (halfSpanOf). In the STORED form the aspect is normalised so its
 * larger part is 1 (orient's own `targetAspect` is normalised by the 3D radius instead, so
 * this function computes real half-spans from `extent * aspect` and assumes nothing else).
 * A floor - a plugin's radius - is a floor on EACH half-span, not on the extent: raising the
 * extent alone raises the long axis by the same factor as the short one, and for an elongated
 * structure (aspect 0.05 : 1) asking the short axis for a 45 A floor pushed the long one out
 * to 850 A, nineteen times further than needed. So: take the two half-spans, raise each to
 * `need`, and write them back as (larger, ratio). Untouched when both already hold `need`.
 * Pure, and the only arithmetic of the floor, so a node test can hold it to account.
 */
function floorViewSpan(extent, aspect, need) {
    const ax = (aspect && aspect.x > 0) ? aspect.x : 1;
    const ay = (aspect && aspect.y > 0) ? aspect.y : 1;
    const hx = extent * ax;
    const hy = extent * ay;
    if (!(need > 0) || (hx >= need && hy >= need)) return { extent, aspect };
    const fx = Math.max(hx, need);
    const fy = Math.max(hy, need);
    const e = Math.max(fx, fy);
    return { extent: e, aspect: { x: fx / e, y: fy / e } };
}

function animOf(renderer) {
    if (!renderer._orientAnim) {
        renderer._orientAnim = {
            active: false,
            startMatrix: null,
            targetMatrix: null,
            startTime: 0,
            duration: 1000
        };
    }
    return renderer._orientAnim;
}

function orientToBestView(renderer, options) {
    if (!renderer) return;
    const rotationAnimation = animOf(renderer);
    const opts = options || {};
    const animate = opts.animate !== false;
    // ...WHICH OBJECT, ASKED OF THE RENDERER. This used to read the app's
    // #objectSelect dropdown, which is the one thing a notebook and an embed do
    // not have - and the only reason 611 lines of geometry lived in the web
    // app's main file.
    const objectName = opts.name || renderer.currentObjectName;
    if (!objectName) return;

    const object = renderer.objectsData[objectName];
    if (!object || !object.frames || object.frames.length === 0) return;

    // ...AND THE FRAME IS THIS OBJECT'S, RESOLVED FROM THE TIMELINE POSITION.
    // `renderer.currentFrame` is a position shared by every drawn object, so
    // indexing this object's frames with it is undefined past its own end and
    // Orient returned without doing anything - on a one-frame reference beside
    // a trajectory, at every position but the first. It was also the wrong
    // object's index whenever `opts.name` named another one.
    const currentFrame = renderer.currentFrame || 0;
    const at = renderer._parkedFrameIndex
        ? renderer._parkedFrameIndex(objectName)
        : currentFrame;
    const frame = object.frames[at >= 0 ? at : 0];
    if (!frame || !frame.coords || frame.coords.length === 0) return;

    // Ensure frame data is loaded into renderer if not already.
    // Through reloadDrawn: with several objects merged, lastRenderedFrame does
    // not track the merge, so loading "the frame" here would throw every other
    // object off the screen on the way to orienting on them.
    if (renderer.coords.length === 0 || renderer.lastRenderedFrame !== currentFrame) {
        renderer.reloadDrawn(true); // Load without render
    }

    // WHAT TO ORIENT ON:
    //   selection INTERSECTED WITH what is visible, or just what is visible
    //   when nothing is selected. A hidden residue is not something you are
    //   looking at, so it cannot pull the view towards itself either way.
    //
    // ASK THE MASK, NOT THE MODEL. This used to read getVisibility().positions,
    // which is the visibility MODEL - and that field is normalised to hold
    // every position whenever the mode is 'default'. Hide a chain (which sets
    // .chains and leaves the mode alone) or drag a PAE box (which sets
    // .heatmapBoxes and never touches .positions at all) and the field still said
    // "all of them", so the first branch matched and Orient framed the whole
    // structure. renderer.visiblePositions is the composed mask the renderer
    // actually draws from: null means everything is visible, an empty Set
    // means nothing is.
    //
    // residueSelection is a Set, or null when nothing is selected; some paths
    // hand back an array, so normalise before asking for .size
    // WHAT TO ORIENT ON, WHEN THE CALLER SAYS SO. opts.positions is a set
    // handed in - parts/embed.js resolves a selector into it, so v.orient({type:
    // 'L'}) frames the ligand - and it stands in for the live selection rather
    // than adding to it. Without this an embed could only orient on whatever
    // happened to be selected, which for a scripted close-up is the wrong
    // question: it framed the PREVIOUS selection and looked plausible.
    const rawSel = (opts.positions !== undefined && opts.positions !== null)
        ? opts.positions : renderer.residueSelection;
    const picked = rawSel
        ? (rawSel instanceof Set ? rawSel : new Set(rawSel))
        : null;
    const visible = renderer.visiblePositions;   // null = everything
    let selectedPositionIndices = null;          // null = everything

    if (picked && picked.size > 0) {
        selectedPositionIndices = visible
            ? new Set([...picked].filter((i) => visible.has(i)))
            : new Set(picked);
        // A SELECTION THAT IS ENTIRELY HIDDEN is not a request to orient on
        // nothing - it is stale, left behind by whatever was hidden after it
        // was made. Fall back to what is on screen rather than returning with
        // no coordinates and letting the button do nothing.
        if (selectedPositionIndices.size === 0) {
            selectedPositionIndices = visible ? new Set(visible) : null;
        }
    } else if (visible) {
        selectedPositionIndices = new Set(visible);
    }

    // EVERY ATOM OF WHAT WAS PICKED, not one point per residue. A residue is a
    // single position in this model, so orienting on one framed a point; its
    // side-chain atoms and a ligand's other atoms are positions too, and they
    // are what the thing actually occupies. See framingPositions - the
    // selection itself is not touched.
    if (selectedPositionIndices && renderer.framingPositions) {
        selectedPositionIndices = renderer.framingPositions(selectedPositionIndices);
    }

    // THE LIVE COORDINATES, not the stored frame's. A shown side chain is
    // APPENDED to the renderer's array when the frame loads, so its atoms exist
    // at indices past the end of frame.coords, and the stored frame does not
    // have them at all.
    //
    // WHENEVER THERE ARE ANY, not "when there are at least as many as the
    // picker's object has". With several objects on screen the array holds
    // exactly what is DRAWN, which can be far SHORTER than the object the
    // picker names - switch the picker's object off and leave a small one on,
    // and that test failed, so Orient swung the view onto a structure that was
    // not on screen. The array is what is drawn; the frame is the fallback for
    // when nothing is loaded at all.
    const liveCoords = (renderer.coords && renderer.coords.length)
        ? renderer.coords : (frame ? frame.coords : []);
    if (!liveCoords.length) return;
    const xyzAt = (i) => {
        const c = liveCoords[i];
        if (!c) return null;
        return Array.isArray(c) ? c : [c.x, c.y, c.z];
    };

    // Filter coordinates to only selected positions (or use all if no selection)
    let coordsForBestView = [];
    if (selectedPositionIndices && selectedPositionIndices.size > 0) {
        for (const positionIndex of selectedPositionIndices) {
            const c = positionIndex >= 0 ? xyzAt(positionIndex) : null;
            if (c) coordsForBestView.push(c);
        }
    } else {
        // EVERYTHING THAT IS DRAWN, which with nothing selected is the whole
        // array - one object or several, and never an object that is loaded
        // but switched off. This used to fall back to the picker's own frame,
        // which is a different structure the moment its eye is closed.
        for (let i = 0; i < liveCoords.length; i++) {
            const c = xyzAt(i);
            if (c) coordsForBestView.push(c);
        }
    }

    if (coordsForBestView.length === 0) {
        // No coordinates to orient to, return early
        return;
    }

    // Calculate center and extent from selected positions only
    let visibleCenter = null;
    let visibleExtent = null;
    let frameExtent = 0;

    if (coordsForBestView.length > 0) {
        // Calculate center from selected positions
        const sum = [0, 0, 0];
        for (const c of coordsForBestView) {
            sum[0] += c[0];
            sum[1] += c[1];
            sum[2] += c[2];
        }
        visibleCenter = [
            sum[0] / coordsForBestView.length,
            sum[1] / coordsForBestView.length,
            sum[2] / coordsForBestView.length
        ];

        // >>> ORIENT EXTENT BEGIN  (tests/interaction.js lifts this block)
        // Calculate extent from selected positions
        let maxDistSq = 0;
        for (const c of coordsForBestView) {
            const dx = c[0] - visibleCenter[0];
            const dy = c[1] - visibleCenter[1];
            const dz = c[2] - visibleCenter[2];
            const distSq = dx * dx + dy * dy + dz * dz;
            if (distSq > maxDistSq) maxDistSq = distSq;
        }
        // A SINGLE POSITION HAS NO EXTENT, and one residue is a perfectly
        // ordinary thing to orient on - it is the whole point of picking one.
        // Its extent is exactly 0, which is FALSY, so the target-centre branch
        // below was skipped and orienting on one residue quietly did nothing
        // at all. Two adjacent residues are barely better: 1.9 A of extent
        // would ask the renderer for a magnification nothing is legible at.
        //
        // The floor is a residue's own reach - an arginine's tip sits ~7 A from
        // its CA - so orienting on one residue frames that residue and its side
        // chain, drawn or not, with a little of what surrounds it. Anything
        // larger than that reaches the floor on its own and is unaffected.
        const ORIENT_MIN_EXTENT_A = 8;
        visibleExtent = Math.max(Math.sqrt(maxDistSq), ORIENT_MIN_EXTENT_A);
        frameExtent = visibleExtent;

        // <<< ORIENT EXTENT END
        // 🔴 THE PERSPECTIVE IS NOT ORIENT'S TO MOVE, and it was the last
        // thing in here fighting the zoom.
        //
        // `focalLength` came from `object.stdDev * 2 * multiplier` whenever
        // ortho < 1 - which is the DEFAULT (0.5) - and a flight interpolated
        // that stdDev to the framed subset's, recomputed the focal length
        // every frame, and dispatched a synthetic `input` on the ortho slider
        // to make it stick. So an Orient moved the magnification TWICE, by two
        // mechanisms: the scale, and the strength of the perspective.
        // Measured on dev.html flying to a 40-residue selection, scale went
        // 6.81 -> 12.71 while focalLength went 521.5 -> 283.4. Neither
        // overshoots on its own - and the second is DEPTH-DEPENDENT, so near
        // parts of the structure inflate while far parts deflate. Reported as
        // sudden zoom in and out during Orient, and invisible to every
        // measurement of `_viewScale`, which is only the linear term.
        //
        // Perspective strength belongs to the STRUCTURE and to the reader's
        // ortho slider, not to whichever subset is being framed - re-deriving
        // it from a selection makes the slider's meaning drift under the
        // reader. The whole apparatus is gone rather than deferred to the end
        // of the flight: there is nothing left to keep in step with.
    }

    const Rcur = renderer.viewerState.rotation;

    // Get canvas dimensions to determine longest axis
    const canvas = renderer.canvas;
    const canvasWidth = canvas ? (parseInt(canvas.style.width) || renderer.displayWidth || canvas.width) : null;
    const canvasHeight = canvas ? (parseInt(canvas.style.height) || renderer.displayHeight || canvas.height) : null;

    // Use filtered coordinates (selected positions only) for best view rotation
    const Rtarget = bestViewTargetRotation_relaxed_AUTO(coordsForBestView, Rcur, canvasWidth, canvasHeight);

    let targetAspect = (() => {
        if (!visibleCenter) return null;
        let hx = 0; let hy = 0;
        for (const c of coordsForBestView) {
            const dx = c[0] - visibleCenter[0];
            const dy = c[1] - visibleCenter[1];
            const dz = c[2] - visibleCenter[2];
            const x = Rtarget[0][0] * dx + Rtarget[0][1] * dy + Rtarget[0][2] * dz;
            const y = Rtarget[1][0] * dx + Rtarget[1][1] * dy + Rtarget[1][2] * dz;
            if (Math.abs(x) > hx) hx = Math.abs(x);
            if (Math.abs(y) > hy) hy = Math.abs(y);
        }
        if (!(visibleExtent > 0) || !(Math.max(hx, hy) > 0)) return null;
        return { x: hx / visibleExtent, y: hy / visibleExtent };
    })();

    const angle = rotationAngleBetweenMatrices(Rcur, Rtarget);
    const deg = angle * 180 / Math.PI;
    const baseDuration = deg * 12;
    const duration = typeof opts.durationMs === 'number'
        ? Math.max(0, opts.durationMs)
        : Math.max(400, Math.min(2500, baseDuration));

    // Calculate target center and zoom based on final orientation
    let targetCenter = null;
    let targetExtent = null;
    let targetZoom = renderer.viewerState.zoom;
    let baseHalf = null;

    if (visibleCenter && visibleExtent > 0 && coordsForBestView.length > 0) {
        targetCenter = visibleCenter;
        targetExtent = visibleExtent;
        if (!selectedPositionIndices) {
            baseHalf = halfSpanOf(targetExtent, targetAspect);
        }
        if (!selectedPositionIndices && window.py2dmolPlugins && window.py2dmolPlugins.extent) {
            const vs = renderer.viewerState;
            const was = vs.center;
            const about = (c) => {
                vs.center = c;
                try { return window.py2dmolPlugins.extent(renderer, object); } finally { vs.center = was; }
            };
            const pr = Math.max(
                about({ x: visibleCenter[0], y: visibleCenter[1], z: visibleCenter[2] }),
                about(null));
            renderer._computeViewCentre(object);
            if (pr > 0) {
                const floored = floorViewSpan(targetExtent, targetAspect, pr);
                targetExtent = floored.extent;
                targetAspect = floored.aspect;
            }
        }
        targetZoom = 1.0;
    } else {
        targetZoom = renderer.viewerState.zoom;
        if (frameExtent > 0) targetExtent = frameExtent;
    }

    if (renderer.autoRotate && !opts.keepSpin) {
        if (typeof renderer._setAutoRotate === 'function') {
            renderer._setAutoRotate(false);
        } else {
            renderer.autoRotate = false;
            if (renderer.rotationCheckbox) {
                renderer.rotationCheckbox.checked = false;
                renderer.rotationCheckbox.dispatchEvent(new Event('change', { bubbles: true }));
            }
        }
    }

    flyToCamera(renderer, {
        rotation: Rtarget,
        center: targetCenter,
        extent: targetExtent,
        aspect: targetAspect,
        zoom: targetZoom,
        wholeScene: !selectedPositionIndices,
        baseHalf: !selectedPositionIndices ? baseHalf : null,
    }, {
        animate,
        durationMs: duration,
        keepSpin: !!opts.keepSpin,
        reason: animate ? 'main.js: applyBestViewRotation' : 'main.js: applyBestViewRotation',
        syncReason: opts.syncReason || (selectedPositionIndices ? 'orient-selection' : 'orient'),
        object,
        frame,
    });
}

function _displayViewSize(renderer) {
    const c = renderer && renderer.canvas;
    if (!c) return { w: 0, h: 0 };
    if (renderer.displayWidth > 0 && renderer.displayHeight > 0) {
        return { w: renderer.displayWidth, h: renderer.displayHeight };
    }
    const dpr = (typeof window !== 'undefined' && window.devicePixelRatio) || 1;
    const w = parseInt(c.style && c.style.width) || (c.width / dpr) || 0;
    const h = parseInt(c.style && c.style.height) || (c.height / dpr) || 0;
    return { w, h };
}

function _resolveConcreteCenter(renderer, object, frame) {
    const vc = renderer.viewerState && renderer.viewerState.center;
    if (vc && Number.isFinite(vc.x) && Number.isFinite(vc.y) && Number.isFinite(vc.z)) {
        return { x: vc.x, y: vc.y, z: vc.z };
    }
    if (typeof renderer._computeViewCentre === 'function') {
        const computed = renderer._computeViewCentre(object);
        if (computed && Number.isFinite(computed.x)) {
            return { x: computed.x, y: computed.y, z: computed.z };
        }
    }
    const coords = (renderer.coords && renderer.coords.length)
        ? renderer.coords : (frame && frame.coords) || [];
    if (coords.length > 0) {
        let sx = 0, sy = 0, sz = 0;
        for (let i = 0; i < coords.length; i++) {
            const c = coords[i];
            if (Array.isArray(c)) { sx += c[0]; sy += c[1]; sz += c[2]; }
            else if (c) { sx += c.x; sy += c.y; sz += c.z; }
        }
        const inv = 1 / coords.length;
        return { x: sx * inv, y: sy * inv, z: sz * inv };
    }
    return { x: 0, y: 0, z: 0 };
}

function _cancelAndNotifyExternal(renderer) {
    if (!renderer) return;
    if (typeof renderer._onExternalCameraSync === 'function') {
        try { renderer._onExternalCameraSync(); } catch (_) {}
    }
    renderer._focusAnim = null;
    renderer.spinVelocityX = 0;
    renderer.spinVelocityY = 0;
}

function cancelOrient(renderer) {
    if (!renderer) return;
    if (renderer._orientAnim) renderer._orientAnim.active = false;
    renderer.isOrientAnimating = false;
}

function _applyFinalCameraState(renderer, A) {
    const vs = renderer.viewerState;
    const doApply = () => {
        vs.rotation = A.targetMatrix.map((row) => [row[0], row[1], row[2]]);
        if (A.targetCenterExplicitNull) {
            vs.center = null;
        } else if (A.targetCenter) {
            vs.center = { x: A.targetCenter.x, y: A.targetCenter.y, z: A.targetCenter.z };
        }
        const zFinal = (typeof A.targetZoom === 'number' && A.targetZoom > 0) ? A.targetZoom : (vs.zoom > 0 ? vs.zoom : 1);
        vs.zoom = zFinal;
        if (A.targetExtentExplicitNull) {
            setViewSpan(vs, null);
        } else if (A.targetHalf) {
            setViewSpan(vs, { x: A.targetHalf.x * zFinal, y: A.targetHalf.y * zFinal });
        }
        vs._wholeSceneSpan = !!A.wholeScene;
        vs._baseHalf = A.wholeScene ? (A.baseHalf || null) : null;

        if (typeof A.targetOrtho === 'number' && Number.isFinite(A.targetOrtho)) {
            const clampedO = Math.max(0, Math.min(1, A.targetOrtho));
            vs.ortho = clampedO;
            if (typeof A.targetFocalLength === 'number' && A.targetFocalLength > 0) {
                vs.focalLength = A.targetFocalLength;
            } else if (typeof focalLengthFor === 'function') {
                const stats = (renderer.drawnStats && renderer.drawnStats()) || A.object;
                vs.focalLength = focalLengthFor(stats, clampedO);
            }
            if (renderer.orthoSlider) {
                renderer.orthoSlider.value = String(clampedO);
            }
        } else if (typeof A.targetFocalLength === 'number' && A.targetFocalLength > 0) {
            vs.focalLength = A.targetFocalLength;
        }

        if (A.hasClip) {
            renderer.clipAuto = null;
            if (A.targetClip) {
                const nz = Number(A.targetClip[0]), fz = Number(A.targetClip[1]);
                if (Number.isFinite(nz) && Number.isFinite(fz)) {
                    const MIN = 0.5;
                    renderer.clipNear = Math.max(nz, fz + MIN);
                    renderer.clipFar = Math.min(fz, renderer.clipNear - MIN);
                    if (typeof A.targetClip[2] === 'number' && Number.isFinite(A.targetClip[2])) {
                        renderer.clipFade = Math.max(0, Math.min(1, A.targetClip[2]));
                    }
                }
            } else {
                renderer.clipNear = null;
                renderer.clipFar = null;
            }
            const curObj = renderer.objectsData && renderer.objectsData[renderer.currentObjectName];
            if (curObj && curObj.viewerState) {
                curObj.viewerState.clipNear = renderer.clipNear;
                curObj.viewerState.clipFar = renderer.clipFar;
                curObj.viewerState.clipFade = renderer.clipFade;
            }
            if (typeof renderer._syncClipButton === 'function') renderer._syncClipButton();
        }
        renderer.isOrientAnimating = false;
        renderer.cachedShadows = null;
        renderer.cachedTints = null;
        renderer.lastShadowRotationMatrix = null;
        if (A.silent) renderer._suppressCameraChange = true;
    };
    if (typeof renderer.batch === 'function') {
        renderer.batch(() => {
            doApply();
            renderer.render(A.syncReason || A.reason || 'orient');
        });
    } else {
        doApply();
        renderer.render(A.syncReason || A.reason || 'orient');
    }
    if (A.silent) renderer._suppressCameraChange = false;
}

/**
 * Fly smoothly or jump directly to a target camera specification.
 * Resolves null center/extent into concrete concrete endpoints during 0 <= t < 1,
 * restoring explicit null only upon arrival at t = 1.
 */
function flyToCamera(renderer, target, opts = {}) {
    if (!renderer || !renderer.viewerState) return;
    const rotationAnimation = animOf(renderer);
    const animate = opts.animate !== false;
    const object = opts.object
        || (renderer.currentObjectName && renderer.objectsData && renderer.objectsData[renderer.currentObjectName])
        || null;
    const frame = opts.frame || (object && object.frames && object.frames[renderer.currentFrame >= 0 ? renderer.currentFrame : 0]) || null;

    const Rcur = renderer.viewerState.rotation || [[1, 0, 0], [0, 1, 0], [0, 0, 1]];
    const Rtarget = (target && target.rotation)
        ? target.rotation.map((r) => [r[0], r[1], r[2]])
        : Rcur.map((r) => [r[0], r[1], r[2]]);

    let targetCenter = null;
    let targetCenterExplicitNull = false;
    if (target && target.center === null) {
        targetCenterExplicitNull = true;
    } else if (target && target.center !== undefined) {
        const c = target.center;
        targetCenter = Array.isArray(c) ? { x: c[0], y: c[1], z: c[2] } : { x: c.x, y: c.y, z: c.z };
    } else if (renderer.viewerState.center) {
        const c = renderer.viewerState.center;
        targetCenter = { x: c.x, y: c.y, z: c.z };
    } else {
        targetCenterExplicitNull = true;
    }

    const targetZoom = (target && typeof target.zoom === 'number' && target.zoom > 0)
        ? target.zoom
        : (renderer.viewerState.zoom > 0 ? renderer.viewerState.zoom : 1.0);

    let targetHalf = null;
    let targetExtentExplicitNull = false;
    const tgtAspect = (target && target.aspect)
        ? (Array.isArray(target.aspect) ? { x: target.aspect[0], y: target.aspect[1] } : target.aspect)
        : null;
    if (target && target.extent === null) {
        targetExtentExplicitNull = true;
    } else if (target && typeof target.extent === 'number' && target.extent > 0) {
        targetHalf = halfSpanOf(target.extent, tgtAspect, targetZoom);
    } else if (target && target.half && target.half.x > 0 && target.half.y > 0) {
        targetHalf = { x: target.half.x, y: target.half.y };
    } else if (renderer.viewerState.extent > 0) {
        targetHalf = halfSpanOf(renderer.viewerState.extent, renderer.viewerState.extentAspect, targetZoom);
    } else {
        targetExtentExplicitNull = true;
    }

    const startConcreteCenter = _resolveConcreteCenter(renderer, object, frame);
    const concreteTargetCenter = targetCenter
        ? targetCenter
        : (function () {
            const was = renderer.viewerState.center;
            renderer.viewerState.center = null;
            try { return _resolveConcreteCenter(renderer, object, frame); }
            finally { renderer.viewerState.center = was; }
        })();

    const framedStats = (renderer.drawnStats && renderer.drawnStats()) || object;
    const maxExt = (framedStats && framedStats.maxExtent > 0) ? framedStats.maxExtent : 30.0;
    const startHalf = (typeof renderer._viewHalfSpan === 'function' ? renderer._viewHalfSpan(object) : null)
        || halfSpanOf(maxExt, null, renderer.viewerState.zoom || 1);
    const concreteTargetHalf = targetHalf || halfSpanOf(maxExt, null, targetZoom);

    const hasClip = target && target.clip !== undefined;
    const targetClip = hasClip ? target.clip : undefined;
    const targetOrtho = (target && typeof target.ortho === 'number') ? target.ortho : undefined;
    const targetFocalLength = (target && typeof target.focalLength === 'number') ? target.focalLength : undefined;

    const angle = rotationAngleBetweenMatrices(Rcur, Rtarget);
    const defaultDur = Math.max(400, Math.min(2500, (angle * 180 / Math.PI) * 12));
    const duration = (typeof opts.durationMs === 'number') ? opts.durationMs : defaultDur;

    _cancelAndNotifyExternal(renderer);

    const spec = {
        api: { renderer },
        object,
        wholeScene: !!(target && target.wholeScene),
        baseHalf: (target && target.baseHalf) || null,
        startMatrix: Rcur.map((r) => [r[0], r[1], r[2]]),
        targetMatrix: Rtarget,
        startCenter: startConcreteCenter,
        targetCenter: concreteTargetCenter,
        targetCenterExplicitNull,
        startHalf,
        targetHalf,
        concreteTargetHalf,
        targetExtentExplicitNull,
        startZoom: renderer.viewerState.zoom > 0 ? renderer.viewerState.zoom : 1.0,
        targetZoom,
        startOrtho: typeof renderer.viewerState.ortho === 'number' ? renderer.viewerState.ortho : 1.0,
        targetOrtho,
        startFocalLength: renderer.viewerState.focalLength > 0 ? renderer.viewerState.focalLength : 200.0,
        targetFocalLength,
        hasClip,
        targetClip,
        reason: opts.reason || 'camera-fly',
        syncReason: opts.syncReason || opts.reason || 'camera-fly',
        silent: !!opts.silent,
        duration,
        startTime: performance.now(),
        active: false,
    };

    if (!animate || !(duration > 0) || typeof requestAnimationFrame !== 'function') {
        rotationAnimation.active = false;
        _applyFinalCameraState(renderer, spec);
        return;
    }

    Object.assign(rotationAnimation, spec);
    rotationAnimation.active = true;
    renderer.viewerState.zoom = targetZoom;
    renderer.isOrientAnimating = true;

    if (renderer.smoothAnimationOk && !renderer.smoothAnimationOk()) {
        rotationAnimation.startTime = performance.now() - duration;
    }
    requestAnimationFrame(() => animateRotation(rotationAnimation));
}

function animateRotation(rotationAnimation) {
    const viewerApi = rotationAnimation.api;
    if (!rotationAnimation.active || !viewerApi || !viewerApi.renderer) {
        rotationAnimation.active = false;
        rotationAnimation.startHalf = null;
        rotationAnimation.targetHalf = null;
        if (viewerApi && viewerApi.renderer) {
            const renderer = viewerApi.renderer;
            renderer.isOrientAnimating = false;
            renderer.cachedShadows = null;
            renderer.cachedTints = null;
            renderer.lastShadowRotationMatrix = null;
        }
        return;
    }

    const renderer = viewerApi.renderer;
    const dur = rotationAnimation.duration;
    const now = performance.now();
    const elapsed = now - rotationAnimation.startTime;
    let progress = (dur > 0) ? (elapsed / dur) : 1.0;

    if (progress >= 0.99 || elapsed >= dur) {
        progress = 1.0;
    }

    if (progress >= 1.0) {
        rotationAnimation.active = false;
        _applyFinalCameraState(renderer, rotationAnimation);
        rotationAnimation.startCenter = null;
        rotationAnimation.targetCenter = null;
        rotationAnimation.startHalf = null;
        rotationAnimation.targetHalf = null;
        rotationAnimation.concreteTargetHalf = null;
        rotationAnimation.object = null;
        return;
    }

    const clamped = Math.max(0, Math.min(1, progress));
    const eased = clamped < 0.5
        ? 4 * clamped * clamped * clamped
        : 1 - Math.pow(-2 * clamped + 2, 3) / 2;

    renderer.viewerState.rotation = lerpRotationMatrix(
        rotationAnimation.startMatrix,
        rotationAnimation.targetMatrix,
        eased
    );

    const view = _displayViewSize(renderer);
    const at = cameraAt(
        rotationAnimation.startHalf,
        rotationAnimation.concreteTargetHalf || rotationAnimation.startHalf,
        rotationAnimation.startCenter,
        rotationAnimation.targetCenter,
        eased,
        view
    );
    const z = (renderer.viewerState.zoom > 0) ? renderer.viewerState.zoom : 1;
    setViewSpan(renderer.viewerState, { x: at.half.x * z, y: at.half.y * z });
    if (at.centre) renderer.viewerState.center = at.centre;

    // Smoothly interpolate perspective (via 1/focalLength to avoid ortho 0.999->1 jumps)
    if (typeof rotationAnimation.targetOrtho === 'number' && Number.isFinite(rotationAnimation.targetOrtho)) {
        const o0 = rotationAnimation.startOrtho;
        const o1 = Math.max(0, Math.min(1, rotationAnimation.targetOrtho));
        const oCur = o0 + (o1 - o0) * eased;
        renderer.viewerState.ortho = oCur;
        const stats = (renderer.drawnStats && renderer.drawnStats()) || rotationAnimation.object;
        const flEnd = (typeof rotationAnimation.targetFocalLength === 'number' && rotationAnimation.targetFocalLength > 0)
            ? rotationAnimation.targetFocalLength
            : (typeof focalLengthFor === 'function' ? focalLengthFor(stats, o1) : rotationAnimation.startFocalLength);
        const fl0 = rotationAnimation.startFocalLength > 0 ? rotationAnimation.startFocalLength : flEnd;
        if (fl0 > 0 && flEnd > 0) {
            const invFl = (1 / fl0) + ((1 / flEnd) - (1 / fl0)) * eased;
            if (invFl > 1e-6) renderer.viewerState.focalLength = 1 / invFl;
        }
    }

    renderer.render(rotationAnimation.reason || 'orient-frame');
    requestAnimationFrame(() => animateRotation(rotationAnimation));
}

function _norm3v(v) {
    const l = Math.hypot(v[0], v[1], v[2]);
    return l > 1e-9 ? [v[0] / l, v[1] / l, v[2] / l] : null;
}

function _cross3v(a, b) {
    return [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
}

/** Build right-handed SO(3) matrix facing outwardDir (+Z) with in-plane PCA axes. */
function _rotationFromOutwardAndPCA(pts, center, outwardDir, Rcur, canvasW, canvasH) {
    const zAxis = _norm3v(outwardDir);
    if (!zAxis) return bestViewTargetRotation_relaxed_AUTO(pts, Rcur, canvasW, canvasH);

    // Arbitrary orthonormal basis (e1, e2) orthogonal to zAxis
    const seed = Math.abs(zAxis[0]) < 0.8 ? [1, 0, 0] : [0, 1, 0];
    const e1 = _norm3v(_cross3v(seed, zAxis));
    const e2 = _cross3v(zAxis, e1);

    // 2D projected covariance onto (e1, e2)
    let c11 = 0, c12 = 0, c22 = 0;
    for (let i = 0; i < pts.length; i++) {
        const dx = pts[i][0] - center[0];
        const dy = pts[i][1] - center[1];
        const dz = pts[i][2] - center[2];
        const u = dx * e1[0] + dy * e1[1] + dz * e1[2];
        const v = dx * e2[0] + dy * e2[1] + dz * e2[2];
        c11 += u * u; c12 += u * v; c22 += v * v;
    }
    const ang2d = (Math.abs(c12) < 1e-12 && Math.abs(c11 - c22) < 1e-12)
        ? 0 : 0.5 * Math.atan2(2 * c12, c11 - c22);
    const cosA = Math.cos(ang2d), sinA = Math.sin(ang2d);
    let maj = _norm3v([e1[0] * cosA + e2[0] * sinA, e1[1] * cosA + e2[1] * sinA, e1[2] * cosA + e2[2] * sinA]);
    // Ensure lambda_maj >= lambda_min
    const varA = c11 * cosA * cosA + 2 * c12 * cosA * sinA + c22 * sinA * sinA;
    const varB = c11 * sinA * sinA - 2 * c12 * cosA * sinA + c22 * cosA * cosA;
    if (varB > varA) {
        maj = _norm3v([-e1[0] * sinA + e2[0] * cosA, -e1[1] * sinA + e2[1] * cosA, -e1[2] * sinA + e2[2] * cosA]);
    }

    const wantWideX = !(canvasW && canvasH) || canvasW >= canvasH;
    // Choose sign of maj minimizing rotation distance from Rcur
    let bestR = null;
    let bestAng = Infinity;
    for (const sgn of [1, -1]) {
        const v = [maj[0] * sgn, maj[1] * sgn, maj[2] * sgn];
        let r0, r1;
        if (wantWideX) {
            r0 = v;
            r1 = _norm3v(_cross3v(zAxis, r0));
        } else {
            r1 = v;
            r0 = _norm3v(_cross3v(r1, zAxis));
        }
        const cand = [r0, r1, zAxis];
        const a = Rcur ? rotationAngleBetweenMatrices(Rcur, cand) : 0;
        if (a < bestAng) { bestAng = a; bestR = cand; }
    }
    return bestR;
}

/**
 * Orient camera to an arbitrary set of 3D points without requiring object.frames.
 */
function orientToPoints(renderer, xyzInput, options = {}) {
    if (!renderer || !xyzInput) return renderer;
    const opts = options || {};
    const pts = [];
    if (ArrayBuffer.isView(xyzInput) && xyzInput.length >= 3) {
        for (let i = 0; i + 2 < xyzInput.length; i += 3) {
            const x = xyzInput[i], y = xyzInput[i + 1], z = xyzInput[i + 2];
            if (Number.isFinite(x) && Number.isFinite(y) && Number.isFinite(z)) pts.push([x, y, z]);
        }
    } else if (Array.isArray(xyzInput)) {
        if (xyzInput.length >= 3 && typeof xyzInput[0] === 'number') {
            for (let i = 0; i + 2 < xyzInput.length; i += 3) {
                const x = xyzInput[i], y = xyzInput[i + 1], z = xyzInput[i + 2];
                if (Number.isFinite(x) && Number.isFinite(y) && Number.isFinite(z)) pts.push([x, y, z]);
            }
        } else {
            for (let i = 0; i < xyzInput.length; i++) {
                const p = xyzInput[i];
                if (!p) continue;
                const x = Array.isArray(p) ? p[0] : p.x;
                const y = Array.isArray(p) ? p[1] : p.y;
                const z = Array.isArray(p) ? p[2] : p.z;
                if (Number.isFinite(x) && Number.isFinite(y) && Number.isFinite(z)) pts.push([x, y, z]);
            }
        }
    }
    if (!pts.length) return renderer;

    let sx = 0, sy = 0, sz = 0;
    for (let i = 0; i < pts.length; i++) { sx += pts[i][0]; sy += pts[i][1]; sz += pts[i][2]; }
    const cx = sx / pts.length, cy = sy / pts.length, cz = sz / pts.length;
    const center = [cx, cy, cz];

    const Rcur = renderer.viewerState.rotation || [[1, 0, 0], [0, 1, 0], [0, 0, 1]];
    const view = _displayViewSize(renderer);
    const Rtarget = (opts.outwardDir && Array.isArray(opts.outwardDir))
        ? _rotationFromOutwardAndPCA(pts, center, opts.outwardDir, Rcur, view.w, view.h)
        : bestViewTargetRotation_relaxed_AUTO(pts, Rcur, view.w, view.h);

    let hx = 0, hy = 0;
    for (let i = 0; i < pts.length; i++) {
        const dx = pts[i][0] - cx, dy = pts[i][1] - cy, dz = pts[i][2] - cz;
        const px = Math.abs(Rtarget[0][0] * dx + Rtarget[0][1] * dy + Rtarget[0][2] * dz);
        const py = Math.abs(Rtarget[1][0] * dx + Rtarget[1][1] * dy + Rtarget[1][2] * dz);
        if (px > hx) hx = px;
        if (py > hy) hy = py;
    }
    const pad = (typeof opts.padding === 'number' && opts.padding > 0) ? opts.padding : 1.15;
    const minExt = (typeof opts.minExtent === 'number' && opts.minExtent > 0) ? opts.minExtent : 4.0;
    const fx = Math.max(hx * pad, minExt);
    const fy = Math.max(hy * pad, minExt);
    const ext = Math.max(fx, fy);

    if (renderer.autoRotate && !opts.keepSpin && typeof renderer._setAutoRotate === 'function') {
        renderer._setAutoRotate(false);
    }

    flyToCamera(renderer, {
        rotation: Rtarget,
        center,
        extent: ext,
        aspect: { x: fx / ext, y: fy / ext },
        zoom: 1.0,
        wholeScene: false,
        baseHalf: null,
    }, {
        animate: opts.animate !== false,
        durationMs: opts.durationMs,
        keepSpin: opts.keepSpin !== undefined ? !!opts.keepSpin : true,
        reason: 'orient-points',
        syncReason: opts.syncReason || 'orient-points',
        silent: !!opts.silent,
    });
    return renderer;
}

/**
 * Orient camera to inspect a predicted binding pocket inside a point cloud.
 * Resolves outward mouth viewing direction via local SAS normals when available,
 * falling back to hemispherical protein-atom occlusion testing (and global COM
 * only when unoccluded and far from COM).
 */
function orientToPocket(renderer, cloudId, pocketId, options = {}) {
    if (!renderer || !renderer._pointLayers) return renderer;
    const layer = renderer._pointLayers.get(cloudId);
    if (!layer) return renderer;
    const pc = (typeof window !== 'undefined') ? window.py2dmolPointCloud : null;
    const collected = (pc && typeof pc.collectCategoryPoints === 'function')
        ? pc.collectCategoryPoints(layer, pocketId, options.category)
        : (typeof layer.collectCategoryPoints === 'function' ? layer.collectCategoryPoints(renderer, pocketId) : null);
    if (!collected || !collected.points || !collected.points.length) return renderer;

    const pts = collected.points;
    const norms = collected.normals;
    let cx = 0, cy = 0, cz = 0;
    for (let i = 0; i < pts.length; i++) { cx += pts[i][0]; cy += pts[i][1]; cz += pts[i][2]; }
    cx /= pts.length; cy /= pts.length; cz /= pts.length;

    let outwardDir = null;
    if (options.outwardDir === null) {
        outwardDir = null;
    } else if (norms && norms.length === pts.length) {
        let nx = 0, ny = 0, nz = 0;
        for (let i = 0; i < norms.length; i++) {
            nx += norms[i][0]; ny += norms[i][1]; nz += norms[i][2];
        }
        const nLen = Math.hypot(nx, ny, nz);
        if (nLen > 0.15 * norms.length) {
            outwardDir = [nx / nLen, ny / nLen, nz / nLen];
        }
    }

    if (!outwardDir && options.outwardDir !== null) {
        // Hemisphere protein-atom occlusion check over +/- PCA axes + radial COM
        const cands = [];
        const Rcur = renderer.viewerState.rotation || [[1, 0, 0], [0, 1, 0], [0, 0, 1]];
        const pcaR = bestViewTargetRotation_relaxed_AUTO(pts, Rcur, 100, 100);
        for (let row = 0; row < 3; row++) {
            cands.push([pcaR[row][0], pcaR[row][1], pcaR[row][2]]);
            cands.push([-pcaR[row][0], -pcaR[row][1], -pcaR[row][2]]);
        }
        // Global COM radial candidate
        const coords = renderer.coords || [];
        let comDir = null;
        if (coords.length > 0) {
            let px = 0, py = 0, pz = 0;
            for (let i = 0; i < coords.length; i++) {
                const c = coords[i];
                if (Array.isArray(c)) { px += c[0]; py += c[1]; pz += c[2]; }
                else if (c) { px += c.x; py += c.y; pz += c.z; }
            }
            px /= coords.length; py /= coords.length; pz /= coords.length;
            const dLen = Math.hypot(cx - px, cy - py, cz - pz);
            if (dLen > 5.0) {
                comDir = [(cx - px) / dLen, (cy - py) / dLen, (cz - pz) / dLen];
                cands.unshift(comDir);
            }
        }
        if (coords.length > 0) {
            const step = Math.max(1, Math.floor(coords.length / 2000));
            const occRadSq = 18.0 * 18.0;
            let bestOcc = Infinity;
            let bestCand = cands[0];
            for (let ci = 0; ci < cands.length; ci++) {
                const dir = cands[ci];
                let occ = 0;
                for (let k = 0; k < coords.length; k += step) {
                    const c = coords[k];
                    const ax = Array.isArray(c) ? c[0] : c.x;
                    const ay = Array.isArray(c) ? c[1] : c.y;
                    const az = Array.isArray(c) ? c[2] : c.z;
                    const dx = ax - cx, dy = ay - cy, dz = az - cz;
                    const d2 = dx * dx + dy * dy + dz * dz;
                    if (d2 < 4.0 || d2 > occRadSq) continue;
                    const d = Math.sqrt(d2);
                    const cosT = (dx * dir[0] + dy * dir[1] + dz * dir[2]) / d;
                    if (cosT > 0.25) occ += (cosT - 0.25) / Math.max(4.0, d2);
                }
                if (occ < bestOcc) { bestOcc = occ; bestCand = dir; }
            }
            outwardDir = bestCand;
        } else {
            outwardDir = comDir;
        }
    }

    return orientToPoints(renderer, pts, Object.assign({
        padding: 1.25,
        minExtent: 6.0,
        syncReason: 'orient-pocket',
    }, options, { outwardDir }));
}
/**
 * A SELECTOR IN, A CAMERA MOVE OUT - orientToBestView with the project's way
 * of naming residues in front of it.
 *
 * ONE OBJECT, TWO NAMESPACES: the selector keys say WHAT to frame and the rest
 * are options, so `orientTo(r, {type: 'L', animate: false})` reads as one
 * thought and there is no key in both lists.
 *
 * This lived in parts/embed.js, where the notebook and the website could not
 * reach it - and the notebook's own copy, written later for what Python asks
 * for, handled only `object`. Written once here it is worth saying why the
 * merge matters: without it `orient({type: 'L'})` is an options object with no
 * recognised key, so it frames whatever happened to be selected at the time.
 * In the ligand example that is the pocket, which looks close enough to a
 * close-up on the ligand to pass.
 */
function orientTo(renderer, request) {
    const o = request || {};
    const opts = {};
    const sel = {};
    for (const k of Object.keys(o)) {
        if (SELECTOR_KEYS.includes(k)) sel[k] = o[k];
        else opts[k] = o[k];
    }
    if (Object.keys(sel).length) {
        opts.positions = positionsFor(renderer, sel);
        // ...and the object it belongs to, which orient reads separately to
        // find the frame whose coordinates it should be measuring.
        if (sel.object) opts.name = sel.object;
    }
    orientToBestView(renderer, opts);
    return renderer;
}

window.py2dmolOrient = {
    orientToBestView,
    orientTo,
    orientToPoints,
    orientToPocket,
    flyToCamera,
    cancelOrient,
};
}());
