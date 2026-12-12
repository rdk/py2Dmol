// ============================================================================
// src/parts/camera.js
// -------------------
// AI Context: PORTABLE CAMERA STATE, VALIDATION & PERSISTENCE
// - Provides versioned v1 JSON camera get/set/export/import, strict SO(3)
//   determinant validation with lastGoodCamera recovery, debounced change
//   subscriptions, opt-in localStorage persistence, and point/pocket framing
//   delegation on every Pseudo3DRenderer across all bundles.
// ============================================================================
(function () {
'use strict';

function _clamp01(v) {
    return Math.max(0, Math.min(1, v));
}

function _cloneMat3(M) {
    return [
        [M[0][0], M[0][1], M[0][2]],
        [M[1][0], M[1][1], M[1][2]],
        [M[2][0], M[2][1], M[2][2]],
    ];
}

function _normCenterInput(raw) {
    if (raw === null || raw === undefined) return { ok: true, value: null };
    let x, y, z;
    if (Array.isArray(raw) && raw.length >= 3) {
        x = Number(raw[0]); y = Number(raw[1]); z = Number(raw[2]);
    } else if (typeof raw === 'object') {
        x = Number(raw.x); y = Number(raw.y); z = Number(raw.z);
    } else {
        return { ok: false, value: null };
    }
    if (!Number.isFinite(x) || !Number.isFinite(y) || !Number.isFinite(z)
        || Math.abs(x) > 1e7 || Math.abs(y) > 1e7 || Math.abs(z) > 1e7) {
        return { ok: false, value: null };
    }
    return { ok: true, value: [x, y, z] };
}

function _normAspectInput(raw) {
    if (raw === null || raw === undefined) return { ok: true, value: null };
    let ax, ay;
    if (Array.isArray(raw) && raw.length >= 2) {
        ax = Number(raw[0]); ay = Number(raw[1]);
    } else if (typeof raw === 'object') {
        ax = Number(raw.x); ay = Number(raw.y);
    } else {
        return { ok: false, value: null };
    }
    if (!Number.isFinite(ax) || !Number.isFinite(ay) || !(ax >= 1e-3 && ax <= 1e3) || !(ay >= 1e-3 && ay <= 1e3)) {
        return { ok: false, value: null };
    }
    return { ok: true, value: [ax, ay] };
}

function _normFiniteNum(v) {
    if (v === null || v === undefined || typeof v === 'boolean') return NaN;
    if (typeof v === 'string' && v.trim() === '') return NaN;
    const n = Number(v);
    return Number.isFinite(n) ? n : NaN;
}

function _normClipFade(v, fallback) {
    if (v === undefined || v === null) return fallback;
    const n = _normFiniteNum(v);
    if (!Number.isFinite(n)) return NaN;
    return _clamp01(n);
}

function _normClipInput(cam) {
    if (cam.clip !== undefined) {
        if (cam.clip === null) return { ok: true, value: null, fade: undefined };
        if (!Array.isArray(cam.clip) || cam.clip.length < 2 || cam.clip.length > 3) {
            return { ok: false, value: null, fade: undefined };
        }
        const rawNear = cam.clip[0];
        const rawFar = cam.clip[1];
        const fade = _normClipFade(cam.clip.length >= 3 ? cam.clip[2] : undefined, 0.1);
        if (!Number.isFinite(fade)) return { ok: false, value: null, fade: undefined };
        if (rawNear === null || rawFar === null) {
            const other = rawNear === null ? rawFar : rawNear;
            if (other !== null) {
                const nOther = _normFiniteNum(other);
                if (!Number.isFinite(nOther) || Math.abs(nOther) > 1e7) {
                    return { ok: false, value: null, fade: undefined };
                }
            }
            const explicitFade = (cam.clip.length >= 3 && cam.clip[2] !== undefined && cam.clip[2] !== null) ? fade : undefined;
            return { ok: true, value: null, fade: explicitFade };
        }
        const n = _normFiniteNum(rawNear), f = _normFiniteNum(rawFar);
        if (!Number.isFinite(n) || !Number.isFinite(f) || !(n > f)
            || Math.abs(n) > 1e7 || Math.abs(f) > 1e7) {
            return { ok: false, value: null, fade: undefined };
        }
        return { ok: true, value: [n, f, fade], fade };
    }
    if (cam.clipNear !== undefined || cam.clipFar !== undefined) {
        const hasFade = cam.clipFade !== undefined && cam.clipFade !== null;
        const fade = _normClipFade(cam.clipFade, 0.1);
        if (hasFade && !Number.isFinite(fade)) return { ok: false, value: null, fade: undefined };
        if (cam.clipNear === null || cam.clipFar === null) {
            const other = cam.clipNear === null ? cam.clipFar : cam.clipNear;
            if (other !== null && other !== undefined) {
                const nOther = _normFiniteNum(other);
                if (!Number.isFinite(nOther) || Math.abs(nOther) > 1e7) {
                    return { ok: false, value: null, fade: undefined };
                }
            }
            return { ok: true, value: null, fade: hasFade ? fade : undefined };
        }
        const n = _normFiniteNum(cam.clipNear), f = _normFiniteNum(cam.clipFar);
        if (!Number.isFinite(n) || !Number.isFinite(f) || !(n > f)
            || Math.abs(n) > 1e7 || Math.abs(f) > 1e7) {
            return { ok: false, value: null, fade: undefined };
        }
        return { ok: true, value: [n, f, fade], fade };
    }
    if (cam.clipFade !== undefined && cam.clipFade !== null) {
        const fade = _normClipFade(cam.clipFade, 0.1);
        if (!Number.isFinite(fade)) return { ok: false, value: null, fade: undefined };
        return { ok: true, value: undefined, fade };
    }
    return { ok: true, value: undefined, fade: undefined };
}

function _validateFallbackRotMat3(M) {
    if (!Array.isArray(M) || M.length !== 3) return null;
    for (let i = 0; i < 3; i++) {
        if (!Array.isArray(M[i]) || M[i].length !== 3) return null;
        for (let j = 0; j < 3; j++) {
            if (!Number.isFinite(M[i][j])) return null;
        }
    }
    const det = M[0][0] * (M[1][1] * M[2][2] - M[1][2] * M[2][1])
        - M[0][1] * (M[1][0] * M[2][2] - M[1][2] * M[2][0])
        + M[0][2] * (M[1][0] * M[2][1] - M[1][1] * M[2][0]);
    if (!Number.isFinite(det) || Math.abs(det - 1) > 0.05) return null;
    const c01x = M[0][1] * M[1][2] - M[0][2] * M[1][1];
    const c01y = M[0][2] * M[1][0] - M[0][0] * M[1][2];
    const c01z = M[0][0] * M[1][1] - M[0][1] * M[1][0];
    if (c01x * M[2][0] + c01y * M[2][1] + c01z * M[2][2] <= 0.85) return null;
    return _cloneMat3(M);
}

/**
 * Validate and canonicalize a camera state (v1 JSON schema or session view).
 * Rejects NaNs, out-of-range zoom/extent/focalLength, singular bases, and det(R) < 0 reflections.
 * Returns canonical normalized object or null if invalid.
 */
function validCamera(raw) {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
    if (raw.v !== undefined && raw.v !== 1) return null;

    const rawRot = raw.rotation || raw.rotation_matrix;
    const rot = (typeof orthonormalizeSO3 === 'function')
        ? orthonormalizeSO3(rawRot, 0.05)
        : _validateFallbackRotMat3(rawRot);
    if (!rot) return null;

    const centerExplicit = (raw.center !== undefined);
    const cRes = _normCenterInput(raw.center);
    if (!cRes.ok) return null;

    let extent = null;
    const extentExplicit = (raw.extent !== undefined);
    if (raw.extent !== undefined && raw.extent !== null) {
        const e = Number(raw.extent);
        if (!Number.isFinite(e) || !(e >= 1e-3 && e <= 1e6)) return null;
        extent = e;
    }

    const rawAsp = raw.aspect !== undefined ? raw.aspect : (raw.extentAspect !== undefined ? raw.extentAspect : raw.extent_aspect);
    const aspectExplicit = (rawAsp !== undefined);
    const aRes = _normAspectInput(rawAsp);
    if (!aRes.ok) return null;

    let zoom = 1.0;
    const zoomExplicit = (raw.zoom !== undefined && raw.zoom !== null);
    if (zoomExplicit) {
        const z = Number(raw.zoom);
        if (!Number.isFinite(z) || !(z >= 1e-4 && z <= 1e4)) return null;
        zoom = z;
    }

    let ortho = 0.5;
    const orthoExplicit = (raw.ortho !== undefined && raw.ortho !== null);
    if (orthoExplicit) {
        const o = Number(raw.ortho);
        if (!Number.isFinite(o) || o < 0 || o > 1) return null;
        ortho = o;
    }

    let focalLength;
    const rawFl = raw.focalLength !== undefined ? raw.focalLength : raw.focal_length;
    const focalLengthExplicit = (rawFl !== undefined && rawFl !== null);
    if (focalLengthExplicit) {
        const fl = Number(rawFl);
        if (!Number.isFinite(fl) || !(fl >= 1.0 && fl <= 1e7)) return null;
        focalLength = fl;
    }

    const clipRes = _normClipInput(raw);
    if (!clipRes.ok) return null;
    const clipExplicit = clipRes.value !== undefined;

    const out = {
        v: 1,
        rotation: rot,
        center: cRes.value,
        extent,
        aspect: aRes.value,
        zoom,
        ortho,
        clip: clipExplicit ? clipRes.value : null,
    };
    if (focalLength !== undefined) out.focalLength = focalLength;
    Object.defineProperty(out, '_partial', {
        value: {
            isFullSchema: raw.v === 1,
            centerExplicit,
            extentExplicit,
            aspectExplicit,
            zoomExplicit,
            orthoExplicit,
            clipExplicit,
            clipFadeExplicit: clipRes.fade !== undefined,
            clipFade: clipRes.fade,
            focalLengthExplicit,
        },
        enumerable: false,
    });
    return out;
}

function _cameraKey(c) {
    if (!c) return '';
    const r = c.rotation;
    const f = (n) => Math.round(n * 1e5);
    return [
        f(r[0][0]), f(r[0][1]), f(r[0][2]),
        f(r[1][0]), f(r[1][1]), f(r[1][2]),
        f(r[2][0]), f(r[2][1]), f(r[2][2]),
        c.center ? [f(c.center[0]), f(c.center[1]), f(c.center[2])].join(',') : 'null',
        c.extent === null ? 'null' : f(c.extent),
        c.aspect ? [f(c.aspect[0]), f(c.aspect[1])].join(',') : 'null',
        f(c.zoom),
        f(c.ortho),
        c.clip ? [f(c.clip[0]), f(c.clip[1]), f(typeof c.clip[2] === 'number' ? c.clip[2] : 0.1)].join(',') : 'null',
        c.focalLength ? f(c.focalLength) : 'auto',
    ].join('|');
}

function _syncListenerKeys(renderer) {
    if (!renderer._cameraListeners || renderer._cameraListeners.size === 0) return;
    const snap = renderer.getCamera();
    const key = snap ? _cameraKey(snap) : '';
    for (const entry of renderer._cameraListeners) {
        entry.lastKey = key;
        if (entry.timer) {
            clearTimeout(entry.timer);
            entry.timer = null;
        }
    }
}

function _resolveCameraInputs(renderer, cam, opts) {
    const vs = renderer.viewerState || {};
    const partial = cam._partial || {
        isFullSchema: true, centerExplicit: true, extentExplicit: true,
        aspectExplicit: true, zoomExplicit: true, orthoExplicit: true, clipExplicit: true,
        focalLengthExplicit: true,
    };
    const keepUnset = !partial.isFullSchema;
    const curCenter = (vs.center && Number.isFinite(vs.center.x) && Number.isFinite(vs.center.y) && Number.isFinite(vs.center.z))
        ? [vs.center.x, vs.center.y, vs.center.z] : null;
    const resolvedCenter = (partial.centerExplicit || !keepUnset) ? cam.center : curCenter;
    const curExtent = (typeof vs.extent === 'number' && Number.isFinite(vs.extent) && vs.extent > 0) ? vs.extent : null;
    const resolvedExtent = (partial.extentExplicit || !keepUnset) ? cam.extent : curExtent;
    const curAspect = (vs.extentAspect && Number.isFinite(vs.extentAspect.x) && Number.isFinite(vs.extentAspect.y))
        ? [vs.extentAspect.x, vs.extentAspect.y] : null;
    const resolvedAspect = (partial.aspectExplicit || !keepUnset) ? cam.aspect : curAspect;
    const curZoom = (typeof vs.zoom === 'number' && Number.isFinite(vs.zoom) && vs.zoom > 0) ? vs.zoom : 1.0;
    const resolvedZoom = partial.zoomExplicit ? cam.zoom : (keepUnset ? curZoom : cam.zoom);
    const curOrtho = (typeof vs.ortho === 'number' && Number.isFinite(vs.ortho)) ? _clamp01(vs.ortho) : 0.5;
    const resolvedOrtho = partial.orthoExplicit ? cam.ortho : curOrtho;
    const resolvedClipFade = partial.clipFadeExplicit
        ? partial.clipFade
        : (typeof renderer.clipFade === 'number' && Number.isFinite(renderer.clipFade) ? _clamp01(renderer.clipFade) : 0.1);
    const resolvedClip = partial.clipExplicit
        ? (cam.clip ? [cam.clip[0], cam.clip[1], cam.clip[2]] : null)
        : ((renderer.clipSlabOn && renderer.clipSlabOn())
            ? [renderer.clipNear, renderer.clipFar, resolvedClipFade]
            : null);

    const prevFl = vs.focalLength;
    const isWholeScene = (resolvedCenter === null && resolvedExtent === null);
    const orthoChanged = partial.orthoExplicit && Math.abs(resolvedOrtho - curOrtho) > 1e-6;
    const staleFlCopied = (typeof prevFl === 'number' && cam.focalLength > 0 && Math.abs(cam.focalLength - prevFl) < 1e-3);
    const wholeSceneOmit = isWholeScene && !(opts && opts.preserveFocalLength);
    let resolvedFl = (cam.focalLength && cam.focalLength > 0 && !wholeSceneOmit && !(orthoChanged && staleFlCopied && !(opts && opts.preserveFocalLength)))
        ? cam.focalLength
        : null;
    if (!resolvedFl) {
        const flFn = (typeof focalLengthFor === 'function') ? focalLengthFor : window.py2dmolFocalLengthFor;
        if (flFn) {
            const stats = (renderer.drawnStats && renderer.drawnStats())
                || (renderer.currentObjectName && renderer.objectsData && renderer.objectsData[renderer.currentObjectName])
                || null;
            resolvedFl = flFn(stats, resolvedOrtho);
        }
    }
    return {
        partial,
        center: resolvedCenter,
        extent: resolvedExtent,
        aspect: resolvedAspect,
        zoom: resolvedZoom,
        ortho: resolvedOrtho,
        focalLength: resolvedFl,
        clip: resolvedClip,
        clipFade: resolvedClipFade,
        wholeScene: !!(isWholeScene && (!opts || opts.wholeScene !== false)),
    };
}

function _syncApplyCamera(renderer, cam, opts) {
    const vs = renderer.viewerState;
    const r = _resolveCameraInputs(renderer, cam, opts || {});
    const apply = () => {
        vs.rotation = _cloneMat3(cam.rotation);
        vs.center = r.center ? { x: r.center[0], y: r.center[1], z: r.center[2] } : null;
        vs.zoom = r.zoom;
        const setSpan = typeof setViewSpan === 'function' ? setViewSpan : window.py2dmolSetViewSpan;
        const toHalf = typeof halfSpanOf === 'function' ? halfSpanOf : window.py2dmolHalfSpanOf;
        if (r.extent !== null && r.extent > 0) {
            const asp = r.aspect ? { x: r.aspect[0], y: r.aspect[1] } : null;
            const half = toHalf ? toHalf(r.extent, asp, 1.0)
                : { x: r.extent * (asp ? asp.x : 1), y: r.extent * (asp ? asp.y : 1) };
            if (setSpan) setSpan(vs, half);
            else {
                const e = Math.max(half.x, half.y);
                vs.extent = e;
                vs.extentAspect = { x: half.x / e, y: half.y / e };
            }
        } else if (setSpan) {
            setSpan(vs, null);
        } else {
            vs.extent = null;
            vs.extentAspect = null;
        }
        vs._wholeSceneSpan = r.wholeScene;
        vs._baseHalf = null;

        vs.ortho = r.ortho;
        if (r.focalLength && r.focalLength > 0) vs.focalLength = r.focalLength;
        if (renderer.orthoSlider) {
            renderer.orthoSlider.value = String(r.ortho);
        }

        if (r.partial.clipExplicit || r.partial.clipFadeExplicit) {
            if (r.partial.clipExplicit) {
                renderer.clipAuto = null;
                if (r.clip) {
                    const MIN = 0.5;
                    renderer.clipNear = Math.max(r.clip[0], r.clip[1] + MIN);
                    renderer.clipFar = Math.min(r.clip[1], renderer.clipNear - MIN);
                    renderer.clipFade = r.clip[2];
                } else {
                    renderer.clipNear = null;
                    renderer.clipFar = null;
                    if (r.partial.clipFadeExplicit) renderer.clipFade = r.clipFade;
                }
            } else if (r.partial.clipFadeExplicit) {
                renderer.clipFade = r.clipFade;
            }
            const curObj = renderer.objectsData && renderer.objectsData[renderer.currentObjectName];
            if (curObj && curObj.viewerState) {
                curObj.viewerState.clipNear = renderer.clipNear;
                curObj.viewerState.clipFar = renderer.clipFar;
                curObj.viewerState.clipFade = renderer.clipFade;
            }
            if (typeof renderer._syncClipButton === 'function') renderer._syncClipButton();
        }
        if (typeof renderer._onExternalCameraSync === 'function') {
            try { renderer._onExternalCameraSync(); } catch (_) {}
        }
        renderer.spinVelocityX = 0;
        renderer.spinVelocityY = 0;
        renderer._focusAnim = null;
        renderer.isOrientAnimating = false;
        if (renderer._orientAnim) renderer._orientAnim.active = false;
        if (opts.motion && typeof renderer.noteMotion === 'function') {
            renderer.noteMotion(typeof opts.motionMs === 'number' ? opts.motionMs : 160);
        }
        if (opts.silent) {
            renderer._suppressCameraChange = true;
            _syncListenerKeys(renderer);
        }
    };

    const renderReason = opts.silent ? 'camera-sync' : (opts.syncReason || opts.reason || 'camera-set');
    if (typeof renderer.batch === 'function') {
        renderer.batch(() => {
            apply();
            renderer.render(renderReason);
        });
    } else {
        apply();
        renderer.render(renderReason);
    }
    if (opts.silent) renderer._suppressCameraChange = false;
}

function computeProjectionBasis(renderer, opts) {
    const vs = (renderer && renderer.viewerState) || {};
    const R = vs.rotation || [[1, 0, 0], [0, 1, 0], [0, 0, 1]];
    let dw = (renderer && (renderer.displayWidth || renderer.width)) || 0;
    let dh = (renderer && (renderer.displayHeight || renderer.height)) || 0;
    if (opts && opts.width > 1 && opts.height > 1) {
        dw = opts.width;
        dh = opts.height;
    } else if (!(dw > 1 && dh > 1)) {
        if (renderer && renderer.canvas && typeof renderer.canvas.getBoundingClientRect === 'function') {
            const rect = renderer.canvas.getBoundingClientRect();
            if (rect && rect.width > 1 && rect.height > 1) { dw = rect.width; dh = rect.height; }
        }
        if (!(dw > 1 && dh > 1)) { dw = 600; dh = 600; }
    }
    const obj = renderer && renderer.currentObjectName && renderer.objectsData
        ? renderer.objectsData[renderer.currentObjectName] : null;
    const statsObj = (renderer && typeof renderer.drawnStats === 'function' ? renderer.drawnStats() : null) || obj;
    const c = vs.center
        || (renderer && typeof renderer._computeViewCentre === 'function' ? renderer._computeViewCentre(statsObj) : null)
        || (statsObj && statsObj.center ? { x: statsObj.center[0], y: statsObj.center[1], z: statsObj.center[2] } : { x: 0, y: 0, z: 0 });
    const ext = (typeof vs.extent === 'number' && vs.extent > 0) ? vs.extent : ((statsObj && statsObj.maxExtent) || 30);
    const asp = vs.extentAspect || { x: 1, y: 1 };
    const halfX = ext * asp.x, halfY = ext * asp.y;
    const zoom = (typeof vs.zoom === 'number' && vs.zoom > 0) ? vs.zoom : 1.0;
    const sc = (renderer && typeof renderer._viewportScale === 'function')
        ? renderer._viewportScale(dw, dh, statsObj)
        : ((renderer && typeof renderer._viewScale === 'number' && renderer._viewScale > 0 && !(opts && opts.width > 1))
            ? renderer._viewScale
            : Math.min((dw * 0.85) / (halfX * 2), (dh * 0.85) / (halfY * 2)) * zoom);
    const ortho = (typeof vs.ortho === 'number') ? vs.ortho : 0.5;
    const fl = (typeof vs.focalLength === 'number' && vs.focalLength > 0) ? vs.focalLength : 200;
    const persp = ortho < 1;
    return { dw, dh, R, center: c, sc: sc || 1, ext: Math.max(ext, 40), persp, fl };
}

/**
 * Synchronize cameras bidirectionally across 2+ viewer instances.
 * Uses leading-edge requestAnimationFrame coalescing, motion-tier rendering
 * on peer updates, passive interaction handoff (canceling peer spin/orient
 * inertia), and optional throttled status callback (`onSync`).
 * Returns an unsubscribe / cleanup function (also exposed as `.dispose`).
 */
function syncCameras(viewers, opts = {}) {
    const list = [];
    if (Array.isArray(viewers)) {
        for (let i = 0; i < viewers.length; i++) {
            const raw = viewers[i];
            const r = raw && typeof raw === 'object' ? (raw.renderer || raw._renderer || raw) : null;
            if (r && typeof r.onCameraChange === 'function' && typeof r.setCamera === 'function' && !r._disposed) {
                if (list.indexOf(r) < 0) list.push(r);
            }
        }
    }
    if (list.length < 2) {
        const noop = () => {};
        noop.dispose = noop;
        return noop;
    }

    const isEnabled = typeof opts.isEnabled === 'function' ? opts.isEnabled : null;
    const useMotion = opts.motion !== false;
    const motionMs = (typeof opts.motionMs === 'number' && opts.motionMs >= 0) ? opts.motionMs : 160;
    const syncReason = opts.syncReason || 'camera-sync';
    const onSync = typeof opts.onSync === 'function' ? opts.onSync : null;
    const statusThrottleMs = (typeof opts.statusThrottleMs === 'number' && opts.statusThrottleMs >= 0)
        ? opts.statusThrottleMs : 120;
    const stopPeerMomentum = opts.stopPeerMomentum !== false;
    const stopAutoRotate = opts.stopAutoRotate !== false;

    let disposed = false;
    let syncing = false;
    let rafId = 0;
    let pendingPush = null;
    let lastStatusTime = 0;
    let statusTimer = null;
    let pendingStatusPayload = null;
    const unsubs = [];

    const emitSync = (payload) => {
        if (!onSync || disposed) return;
        if (statusThrottleMs <= 0) {
            onSync(payload);
            return;
        }
        const now = (typeof performance !== 'undefined' && performance && typeof performance.now === 'function')
            ? performance.now() : Date.now();
        const elapsed = now - lastStatusTime;
        if (elapsed >= statusThrottleMs && !statusTimer) {
            lastStatusTime = now;
            onSync(payload);
            return;
        }
        pendingStatusPayload = payload;
        if (!statusTimer) {
            const wait = Math.max(8, statusThrottleMs - Math.max(0, elapsed));
            statusTimer = setTimeout(() => {
                statusTimer = null;
                if (disposed || !pendingStatusPayload) return;
                const last = pendingStatusPayload;
                pendingStatusPayload = null;
                lastStatusTime = (typeof performance !== 'undefined' && performance && typeof performance.now === 'function')
                    ? performance.now() : Date.now();
                onSync(last);
            }, wait);
        }
    };

    const pushNow = (source, cam, reason) => {
        if (disposed || syncing) return;
        if (isEnabled && !isEnabled()) return;
        const snapshot = cam || (typeof source.getCamera === 'function' ? source.getCamera() : null);
        if (!snapshot) return;
        syncing = true;
        try {
            for (let i = 0; i < list.length; i++) {
                const dst = list[i];
                if (dst === source || dst._disposed) continue;
                dst.setCamera(snapshot, {
                    animate: false,
                    silent: true,
                    motion: useMotion,
                    motionMs,
                    syncReason,
                });
            }
            emitSync({ source, camera: snapshot, reason });
        } finally {
            syncing = false;
        }
    };

    const scheduleBroadcast = (source, cam, reason) => {
        if (disposed || syncing) return;
        if (isEnabled && !isEnabled()) return;
        if (typeof requestAnimationFrame !== 'function') {
            pushNow(source, cam, reason);
            return;
        }
        if (rafId) {
            pendingPush = { source, cam, reason };
            return;
        }
        const flush = (s, c, rsn) => {
            pushNow(s, c, rsn);
            rafId = requestAnimationFrame(() => {
                rafId = 0;
                if (disposed) { pendingPush = null; return; }
                if (pendingPush) {
                    const next = pendingPush;
                    pendingPush = null;
                    flush(next.source, next.cam, next.reason);
                }
            });
        };
        flush(source, cam, reason);
    };

    for (let i = 0; i < list.length; i++) {
        const src = list[i];
        const unsubCam = src.onCameraChange((cam, reason) => {
            scheduleBroadcast(src, cam, typeof reason === 'string' ? reason : (reason && reason.reason));
        }, { debounceMs: 0 });
        if (typeof unsubCam === 'function') unsubs.push(unsubCam);

        if (stopPeerMomentum && src.canvas && typeof src.canvas.addEventListener === 'function') {
            const canvas = src.canvas;
            const onInteract = () => {
                if (disposed || (isEnabled && !isEnabled())) return;
                if (pendingPush && pendingPush.source !== src) {
                    pendingPush = null;
                }
                for (let j = 0; j < list.length; j++) {
                    const peer = list[j];
                    if (peer === src || peer._disposed) continue;
                    peer.spinVelocityX = 0;
                    peer.spinVelocityY = 0;
                    peer._focusAnim = null;
                    peer.isOrientAnimating = false;
                    if (peer._orientAnim) peer._orientAnim.active = false;
                    if (stopAutoRotate && peer.autoRotate && typeof peer._setAutoRotate === 'function') {
                        peer._setAutoRotate(false);
                    }
                }
            };
            const evs = ['pointerdown', 'mousedown', 'touchstart', 'wheel'];
            for (let k = 0; k < evs.length; k++) {
                canvas.addEventListener(evs[k], onInteract, { capture: true, passive: true });
            }
            unsubs.push(() => {
                if (typeof canvas.removeEventListener === 'function') {
                    for (let k = 0; k < evs.length; k++) {
                        canvas.removeEventListener(evs[k], onInteract, { capture: true });
                    }
                }
            });
        }
    }

    if (opts.initialSync) {
        const leader = list[0];
        if (leader && typeof leader.getCamera === 'function') {
            const cam0 = leader.getCamera();
            if (cam0) pushNow(leader, cam0, 'initial-sync');
        }
    }

    const dispose = () => {
        if (disposed) return;
        disposed = true;
        if (rafId && typeof cancelAnimationFrame === 'function') {
            cancelAnimationFrame(rafId);
        }
        rafId = 0;
        pendingPush = null;
        if (statusTimer) {
            clearTimeout(statusTimer);
            statusTimer = null;
        }
        pendingStatusPayload = null;
        for (let i = 0; i < unsubs.length; i++) {
            try { unsubs[i](); } catch (_) {}
        }
        unsubs.length = 0;
    };
    dispose.dispose = dispose;
    return dispose;
}

window.py2dmolCamera = { validCamera, computeProjectionBasis, syncCameras };

(window.py2dmolMolParts = window.py2dmolMolParts || []).push({
    name: 'camera',
    proto: {
        validCamera(cam) {
            return !!validCamera(cam);
        },

        worldToScreen(xyz, opts = {}) {
            if (!xyz) return null;
            const x = Array.isArray(xyz) || ArrayBuffer.isView(xyz) ? Number(xyz[0]) : Number(xyz.x);
            const y = Array.isArray(xyz) || ArrayBuffer.isView(xyz) ? Number(xyz[1]) : Number(xyz.y);
            const z = Array.isArray(xyz) || ArrayBuffer.isView(xyz) ? Number(xyz[2]) : Number(xyz.z);
            if (!Number.isFinite(x) || !Number.isFinite(y) || !Number.isFinite(z)) return null;
            const b = computeProjectionBasis(this, opts);
            const dx = x - b.center.x, dy = y - b.center.y, dz = z - b.center.z;
            const R = b.R;
            const vx = R[0][0] * dx + R[0][1] * dy + R[0][2] * dz;
            const vy = R[1][0] * dx + R[1][1] * dy + R[1][2] * dz;
            const vz = R[2][0] * dx + R[2][1] * dy + R[2][2] * dz;
            const behindCamera = b.persp && (b.fl - vz) <= 0.1;
            const pe = b.persp ? (b.fl / Math.max(0.1, b.fl - vz)) : 1.0;
            const sx = b.dw * 0.5 + vx * b.sc * pe;
            const sy = b.dh * 0.5 - vy * b.sc * pe;
            const respectClip = !opts || opts.respectClip !== false;
            let clipped = false;
            if (respectClip) {
                if (typeof this.clipAccepts === 'function' && !this.clipAccepts(vz)) clipped = true;
                if (!clipped && typeof this.clipPlanesAccept === 'function' && !this.clipPlanesAccept(x, y, z)) clipped = true;
            }
            const margin = (opts && typeof opts.margin === 'number') ? opts.margin : 0;
            const inBounds = !behindCamera && sx >= -margin && sx <= b.dw + margin && sy >= -margin && sy <= b.dh + margin;
            return {
                x: sx,
                y: sy,
                z: vz,
                view: [vx, vy, vz],
                pe,
                scale: b.sc * pe,
                visible: !behindCamera && !clipped && inBounds,
                inBounds,
                clipped,
                behindCamera,
            };
        },

        getCamera(opts = {}) {
            const vs = this.viewerState;
            if (!vs) return null;
            const c = vs.center;
            const a = vs.extentAspect;
            const rot = (typeof orthonormalizeSO3 === 'function' ? orthonormalizeSO3(vs.rotation, 0.2) : null)
                || _cloneMat3(vs.rotation || [[1, 0, 0], [0, 1, 0], [0, 0, 1]]);
            const clip = (this.clipSlabOn && this.clipSlabOn())
                ? [this.clipNear, this.clipFar, Number.isFinite(this.clipFade) ? _clamp01(this.clipFade) : 0.1]
                : null;
            const center = (c && Number.isFinite(c.x) && Number.isFinite(c.y) && Number.isFinite(c.z))
                ? [c.x, c.y, c.z] : null;
            const extent = (typeof vs.extent === 'number' && Number.isFinite(vs.extent) && vs.extent > 0)
                ? vs.extent : null;
            const isWholeScene = (center === null && extent === null);
            const includeFl = (opts && opts.includeFocalLength !== undefined)
                ? !!opts.includeFocalLength
                : !isWholeScene;
            const snap = {
                v: 1,
                rotation: rot,
                center,
                extent,
                aspect: (a && Number.isFinite(a.x) && Number.isFinite(a.y) && a.x > 0 && a.y > 0)
                    ? [a.x, a.y] : null,
                zoom: (typeof vs.zoom === 'number' && Number.isFinite(vs.zoom) && vs.zoom > 0) ? vs.zoom : 1.0,
                ortho: (typeof vs.ortho === 'number' && Number.isFinite(vs.ortho)) ? _clamp01(vs.ortho) : 0.5,
                clip,
            };
            if (includeFl) {
                snap.focalLength = (typeof vs.focalLength === 'number' && Number.isFinite(vs.focalLength) && vs.focalLength > 0)
                    ? vs.focalLength : 200.0;
            }
            return snap;
        },

        setCamera(state, opts = {}) {
            const parsed = (typeof state === 'string') ? (() => {
                try { return JSON.parse(state); } catch (_) { return null; }
            })() : state;
            const cam = validCamera(parsed);
            if (!cam) return false;
            const wantAnimate = !!(opts && opts.animate) && !(typeof opts.durationMs === 'number' && opts.durationMs <= 0);
            if (wantAnimate && window.py2dmolOrient && typeof window.py2dmolOrient.flyToCamera === 'function') {
                const r = _resolveCameraInputs(this, cam, opts || {});
                this.spinVelocityX = 0;
                this.spinVelocityY = 0;
                window.py2dmolOrient.flyToCamera(this, {
                    rotation: cam.rotation,
                    center: r.center,
                    extent: r.extent,
                    aspect: r.aspect,
                    zoom: r.zoom,
                    ortho: r.ortho,
                    focalLength: r.focalLength,
                    clip: r.clip,
                    wholeScene: r.wholeScene,
                }, {
                    animate: true,
                    durationMs: opts.durationMs,
                    keepSpin: false,
                    reason: opts.reason || 'camera-fly',
                    syncReason: opts.silent ? 'camera-sync' : (opts.syncReason || 'camera-set'),
                    silent: !!opts.silent,
                });
            } else {
                _syncApplyCamera(this, cam, opts || {});
            }
            return true;
        },

        exportCameraJSON(pretty = false, opts = {}) {
            const cam = this.getCamera(opts);
            return pretty ? JSON.stringify(cam, null, 2) : JSON.stringify(cam);
        },

        importCameraJSON(jsonStr, opts = {}) {
            if (typeof jsonStr !== 'string' || !jsonStr.trim()) return false;
            let parsed;
            try { parsed = JSON.parse(jsonStr); } catch (_) { return false; }
            return this.setCamera(parsed, opts);
        },

        onCameraChange(cb, opts = {}) {
            if (typeof cb !== 'function') return () => undefined;
            const debounceMs = (opts && typeof opts.debounceMs === 'number') ? opts.debounceMs : 300;
            const entry = { cb, debounceMs, lastKey: _cameraKey(this.getCamera()), timer: null };
            if (!this._cameraListeners) this._cameraListeners = new Set();
            this._cameraListeners.add(entry);
            return () => {
                if (entry.timer) {
                    clearTimeout(entry.timer);
                    entry.timer = null;
                }
                if (this._cameraListeners) {
                    this._cameraListeners.delete(entry);
                    if (this._cameraListeners.size === 0) this._cameraListeners = null;
                }
            };
        },

        _onCameraRendered(reason) {
            if (!this._cameraListeners || this._cameraListeners.size === 0) return;
            if (this._suppressCameraChange || reason === 'camera-sync') {
                _syncListenerKeys(this);
                return;
            }
            const snap = this.getCamera();
            if (!snap) return;
            const key = _cameraKey(snap);
            for (const entry of Array.from(this._cameraListeners)) {
                if (entry.lastKey === key) continue;
                const delay = entry.debounceMs;
                if (!(delay > 0)) {
                    entry.lastKey = key;
                    try { entry.cb(snap, reason); } catch (_) {}
                } else {
                    if (entry.timer) clearTimeout(entry.timer);
                    entry.timer = setTimeout(() => {
                        entry.timer = null;
                        if (this._disposed || !this._cameraListeners || !this._cameraListeners.has(entry)) return;
                        const cur = this.getCamera();
                        const curKey = _cameraKey(cur);
                        if (entry.lastKey !== curKey) {
                            entry.lastKey = curKey;
                            try { entry.cb(cur, reason); } catch (_) {}
                        }
                    }, delay);
                }
            }
        },

        enableCameraPersistence(storageKey) {
            if (!storageKey || typeof window === 'undefined' || !window.localStorage) return () => undefined;
            if (typeof this._cameraPersistUnsub === 'function') {
                this._cameraPersistUnsub();
                this._cameraPersistUnsub = null;
            }
            this._cameraStorageKey = String(storageKey);
            this.restoreStoredCamera(this._cameraStorageKey);
            const unsub = this.onCameraChange((cam) => {
                try {
                    window.localStorage.setItem(this._cameraStorageKey, JSON.stringify(cam));
                } catch (_) {}
            }, { debounceMs: 300 });
            this._cameraPersistUnsub = unsub;
            return unsub;
        },

        restoreStoredCamera(storageKey) {
            const key = storageKey || this._cameraStorageKey || (this.config && this.config.cameraStorageKey);
            if (!key || typeof window === 'undefined' || !window.localStorage) return false;
            try {
                const raw = window.localStorage.getItem(String(key));
                if (!raw) return false;
                return this.importCameraJSON(raw, { animate: false, silent: true, reason: 'camera-restore' });
            } catch (_) {
                return false;
            }
        },

        orientToPoints(pts, opts) {
            if (!window.py2dmolOrient || typeof window.py2dmolOrient.orientToPoints !== 'function') {
                throw new Error('py2Dmol.orientToPoints: parts/orient.js is not loaded');
            }
            return window.py2dmolOrient.orientToPoints(this, pts, opts);
        },

        orientToPocket(cloudId, pocketId, opts) {
            if (!window.py2dmolOrient || typeof window.py2dmolOrient.orientToPocket !== 'function') {
                throw new Error('py2Dmol.orientToPocket: parts/orient.js is not loaded');
            }
            return window.py2dmolOrient.orientToPocket(this, cloudId, pocketId, opts);
        },
    },
});
}());
