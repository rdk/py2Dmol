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

function _normClipInput(cam) {
    if (cam.clip !== undefined) {
        if (cam.clip === null) return { ok: true, value: null };
        if (!Array.isArray(cam.clip) || cam.clip.length < 2) return { ok: false, value: null };
        const n = Number(cam.clip[0]), f = Number(cam.clip[1]);
        const fade = cam.clip.length >= 3 && cam.clip[2] !== undefined && cam.clip[2] !== null
            ? Number(cam.clip[2]) : 0.1;
        if (!Number.isFinite(n) || !Number.isFinite(f) || !Number.isFinite(fade) || !(n > f)
            || Math.abs(n) > 1e7 || Math.abs(f) > 1e7) {
            return { ok: false, value: null };
        }
        return { ok: true, value: [n, f, _clamp01(fade)] };
    }
    if (cam.clipNear !== undefined || cam.clipFar !== undefined) {
        if (cam.clipNear === null || cam.clipFar === null) return { ok: true, value: null };
        const n = Number(cam.clipNear), f = Number(cam.clipFar);
        const fade = typeof cam.clipFade === 'number' && Number.isFinite(cam.clipFade)
            ? _clamp01(cam.clipFade) : 0.1;
        if (!Number.isFinite(n) || !Number.isFinite(f) || !(n > f)
            || Math.abs(n) > 1e7 || Math.abs(f) > 1e7) {
            return { ok: false, value: null };
        }
        return { ok: true, value: [n, f, fade] };
    }
    return { ok: true, value: undefined };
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
        : (Array.isArray(rawRot) && rawRot.length === 3 ? _cloneMat3(rawRot) : null);
    if (!rot) return null;

    const cRes = _normCenterInput(raw.center);
    if (!cRes.ok) return null;

    let extent = null;
    if (raw.extent !== undefined && raw.extent !== null) {
        const e = Number(raw.extent);
        if (!Number.isFinite(e) || !(e >= 1e-3 && e <= 1e6)) return null;
        extent = e;
    }

    const aRes = _normAspectInput(raw.aspect !== undefined ? raw.aspect : (raw.extentAspect !== undefined ? raw.extentAspect : raw.extent_aspect));
    if (!aRes.ok) return null;

    let zoom = 1.0;
    if (raw.zoom !== undefined && raw.zoom !== null) {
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
    if (rawFl !== undefined && rawFl !== null) {
        const fl = Number(rawFl);
        if (!Number.isFinite(fl) || !(fl >= 1e-2 && fl <= 1e7)) return null;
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
        value: { orthoExplicit, clipExplicit },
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
        c.clip ? [f(c.clip[0]), f(c.clip[1]), f(c.clip[2])].join(',') : 'null',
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

function _syncApplyCamera(renderer, cam, opts) {
    const vs = renderer.viewerState;
    const partial = cam._partial || { orthoExplicit: true, clipExplicit: true };
    const resolvedOrtho = partial.orthoExplicit
        ? cam.ortho
        : ((typeof vs.ortho === 'number' && Number.isFinite(vs.ortho)) ? _clamp01(vs.ortho) : 0.5);
    const apply = () => {
        vs.rotation = _cloneMat3(cam.rotation);
        vs.center = cam.center ? { x: cam.center[0], y: cam.center[1], z: cam.center[2] } : null;
        vs.zoom = cam.zoom;
        const setSpan = typeof setViewSpan === 'function' ? setViewSpan : window.py2dmolSetViewSpan;
        const toHalf = typeof halfSpanOf === 'function' ? halfSpanOf : window.py2dmolHalfSpanOf;
        if (cam.extent !== null && cam.extent > 0) {
            const asp = cam.aspect ? { x: cam.aspect[0], y: cam.aspect[1] } : null;
            const half = toHalf ? toHalf(cam.extent, asp, 1.0)
                : { x: cam.extent * (asp ? asp.x : 1), y: cam.extent * (asp ? asp.y : 1) };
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
        vs._wholeSceneSpan = !!(cam.center === null && cam.extent === null && opts.wholeScene !== false);
        vs._baseHalf = null;

        vs.ortho = resolvedOrtho;
        const flFn = (typeof focalLengthFor === 'function') ? focalLengthFor : window.py2dmolFocalLengthFor;
        if (cam.focalLength && cam.focalLength > 0) {
            vs.focalLength = cam.focalLength;
        } else if (flFn) {
            const stats = (renderer.drawnStats && renderer.drawnStats())
                || (renderer.currentObjectName && renderer.objectsData && renderer.objectsData[renderer.currentObjectName])
                || null;
            vs.focalLength = flFn(stats, resolvedOrtho);
        }
        if (renderer.orthoSlider) {
            renderer.orthoSlider.value = String(resolvedOrtho);
        }

        if (partial.clipExplicit) {
            renderer.clipAuto = null;
            if (cam.clip) {
                const MIN = 0.5;
                renderer.clipNear = Math.max(cam.clip[0], cam.clip[1] + MIN);
                renderer.clipFar = Math.min(cam.clip[1], renderer.clipNear - MIN);
                renderer.clipFade = cam.clip[2];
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
        if (typeof renderer._onExternalCameraSync === 'function') {
            try { renderer._onExternalCameraSync(); } catch (_) {}
        }
        renderer.spinVelocityX = 0;
        renderer.spinVelocityY = 0;
        renderer._focusAnim = null;
        renderer.isOrientAnimating = false;
        if (renderer._orientAnim) renderer._orientAnim.active = false;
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

window.py2dmolCamera = { validCamera };

(window.py2dmolMolParts = window.py2dmolMolParts || []).push({
    name: 'camera',
    proto: {
        validCamera(cam) {
            return !!validCamera(cam);
        },

        getCamera() {
            const vs = this.viewerState;
            if (!vs) return null;
            const c = vs.center;
            const a = vs.extentAspect;
            const rot = (typeof orthonormalizeSO3 === 'function' ? orthonormalizeSO3(vs.rotation, 0.2) : null)
                || _cloneMat3(vs.rotation || [[1, 0, 0], [0, 1, 0], [0, 0, 1]]);
            const clip = (this.clipSlabOn && this.clipSlabOn())
                ? [this.clipNear, this.clipFar, typeof this.clipFade === 'number' ? this.clipFade : 0.1]
                : null;
            const snap = {
                v: 1,
                rotation: rot,
                center: (c && Number.isFinite(c.x) && Number.isFinite(c.y) && Number.isFinite(c.z))
                    ? [c.x, c.y, c.z] : null,
                extent: (typeof vs.extent === 'number' && Number.isFinite(vs.extent) && vs.extent > 0)
                    ? vs.extent : null,
                aspect: (a && Number.isFinite(a.x) && Number.isFinite(a.y) && a.x > 0 && a.y > 0)
                    ? [a.x, a.y] : null,
                zoom: (typeof vs.zoom === 'number' && Number.isFinite(vs.zoom) && vs.zoom > 0) ? vs.zoom : 1.0,
                ortho: (typeof vs.ortho === 'number' && Number.isFinite(vs.ortho)) ? _clamp01(vs.ortho) : 0.5,
                focalLength: (typeof vs.focalLength === 'number' && Number.isFinite(vs.focalLength) && vs.focalLength > 0)
                    ? vs.focalLength : 200.0,
                clip,
            };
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
                const vs = this.viewerState || {};
                const partial = cam._partial || { orthoExplicit: true, clipExplicit: true };
                const resolvedOrtho = partial.orthoExplicit
                    ? cam.ortho
                    : ((typeof vs.ortho === 'number' && Number.isFinite(vs.ortho)) ? _clamp01(vs.ortho) : 0.5);
                const resolvedClip = partial.clipExplicit
                    ? cam.clip
                    : ((this.clipSlabOn && this.clipSlabOn())
                        ? [this.clipNear, this.clipFar, typeof this.clipFade === 'number' ? this.clipFade : 0.1]
                        : null);
                this.spinVelocityX = 0;
                this.spinVelocityY = 0;
                window.py2dmolOrient.flyToCamera(this, {
                    rotation: cam.rotation,
                    center: cam.center,
                    extent: cam.extent,
                    aspect: cam.aspect,
                    zoom: cam.zoom,
                    ortho: resolvedOrtho,
                    focalLength: cam.focalLength,
                    clip: resolvedClip,
                    wholeScene: !!(cam.center === null && cam.extent === null && opts.wholeScene !== false),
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

        exportCameraJSON(pretty = false) {
            const cam = this.getCamera();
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
            this._cameraStorageKey = String(storageKey);
            this.restoreStoredCamera(this._cameraStorageKey);
            return this.onCameraChange((cam) => {
                try {
                    window.localStorage.setItem(this._cameraStorageKey, JSON.stringify(cam));
                } catch (_) {}
            }, { debounceMs: 300 });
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
