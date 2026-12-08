// ============================================================================
// src/parts/shapes.js
// -------------------
// AI Context: GPU 3D PRIMITIVES (ARROWS, VECTORS, DASHED BONDS, ELLIPSOIDS)
// - Registers setShapes, setVectors, updateShapesStyle, removeShapes,
//   clearShapes, and getShapes on Pseudo3DRenderer.prototype.
// - Stores named geometric primitive layers on renderer._shapeLayers cleanly
//   for batched WebGL2 rendering in cartoon/paintgl_shapes.js with zero
//   per-frame JS allocation or residue topology rebuilds.
// ============================================================================
(function () {
'use strict';

let _nextShapeSeq = 1;

function _cmapHelper() {
    return (typeof window !== 'undefined') ? window.py2dmolColormaps : null;
}

function _clamp01(v) {
    const cm = _cmapHelper();
    return (cm && typeof cm.clamp01 === 'function') ? cm.clamp01(v) : (v < 0 ? 0 : (v > 1 ? 1 : v));
}

function _parseRgba(c, fallback) {
    const cm = _cmapHelper();
    if (cm && typeof cm.parseRgba255 === 'function') {
        return cm.parseRgba255(c, fallback);
    }
    if (Array.isArray(c) && c.length >= 3) {
        const s = (c[0] <= 1 && c[1] <= 1 && c[2] <= 1) ? 255 : 1;
        const a = c.length >= 4 ? (c[3] <= 1 ? c[3] * 255 : c[3]) : 255;
        return [Math.round(c[0] * s), Math.round(c[1] * s), Math.round(c[2] * s), Math.round(a)];
    }
    if (typeof c === 'string') {
        const m = c.trim().match(/^#?([0-9a-f]{6})([0-9a-f]{2})?$/i);
        if (m) {
            const n = parseInt(m[1], 16);
            return [(n >> 16) & 255, (n >> 8) & 255, n & 255, m[2] ? parseInt(m[2], 16) : 255];
        }
    }
    return fallback ? fallback.slice() : [74, 144, 226, 255];
}

function _readVec3(v, idx) {
    const cm = _cmapHelper();
    if (cm && typeof cm.parseVec3 === 'function') return cm.parseVec3(v, idx);
    if (!v) return null;
    if (typeof idx === 'number' && (ArrayBuffer.isView(v) || (Array.isArray(v) && typeof v[0] === 'number'))) {
        const o = idx * 3;
        const x = Number(v[o]), y = Number(v[o + 1]), z = Number(v[o + 2]);
        return (Number.isFinite(x) && Number.isFinite(y) && Number.isFinite(z)) ? [x, y, z] : null;
    }
    if (Array.isArray(v) || ArrayBuffer.isView(v)) {
        const p = (typeof idx === 'number' && !ArrayBuffer.isView(v)) ? v[idx] : v;
        if (!p) return null;
        const isSeq = Array.isArray(p) || ArrayBuffer.isView(p);
        const x = Number(isSeq ? p[0] : p.x), y = Number(isSeq ? p[1] : p.y), z = Number(isSeq ? p[2] : p.z);
        return (Number.isFinite(x) && Number.isFinite(y) && Number.isFinite(z)) ? [x, y, z] : null;
    }
    if (typeof v === 'object' && v.x !== undefined) {
        const x = Number(v.x), y = Number(v.y), z = Number(v.z);
        return (Number.isFinite(x) && Number.isFinite(y) && Number.isFinite(z)) ? [x, y, z] : null;
    }
    return null;
}

function _applyColorOpacity(rgba255, itemOpacity) {
    if (typeof itemOpacity !== 'number' || !Number.isFinite(itemOpacity)) return rgba255;
    return [rgba255[0], rgba255[1], rgba255[2], Math.max(0, Math.min(255, Math.round(rgba255[3] * _clamp01(itemOpacity))))];
}

function _normMat3(axes) {
    if (!axes) return null;
    let m = null;
    if (Array.isArray(axes) && Array.isArray(axes[0])) {
        m = [
            Number(axes[0][0]), Number(axes[1][0]), Number(axes[2][0]),
            Number(axes[0][1]), Number(axes[1][1]), Number(axes[2][1]),
            Number(axes[0][2]), Number(axes[1][2]), Number(axes[2][2]),
        ];
    } else if ((Array.isArray(axes) || ArrayBuffer.isView(axes)) && axes.length >= 9) {
        m = [
            Number(axes[0]), Number(axes[1]), Number(axes[2]),
            Number(axes[3]), Number(axes[4]), Number(axes[5]),
            Number(axes[6]), Number(axes[7]), Number(axes[8]),
        ];
    }
    if (!m) return null;
    for (let i = 0; i < 9; i++) {
        if (!Number.isFinite(m[i])) return null;
    }
    const det = m[0] * (m[4] * m[8] - m[5] * m[7])
        - m[3] * (m[1] * m[8] - m[2] * m[7])
        + m[6] * (m[1] * m[5] - m[2] * m[4]);
    if (!(Math.abs(det) > 1e-6)) return null;
    if (det < 0) {
        m[6] = -m[6]; m[7] = -m[7]; m[8] = -m[8];
    }
    return m;
}

function _expandBounds(b, x, y, z, r) {
    if (!Number.isFinite(x) || !Number.isFinite(y) || !Number.isFinite(z)) return;
    const rad = (Number.isFinite(r) && r > 0) ? r : 0;
    if (x < b.minX) b.minX = x; if (x > b.maxX) b.maxX = x;
    if (y < b.minY) b.minY = y; if (y > b.maxY) b.maxY = y;
    if (z < b.minZ) b.minZ = z; if (z > b.maxZ) b.maxZ = z;
    if (rad > b.maxRad) b.maxRad = rad;
}

function _compilePrimitives(spec, defaults) {
    const primitives = [];
    const bounds = { minX: Infinity, minY: Infinity, minZ: Infinity, maxX: -Infinity, maxY: -Infinity, maxZ: -Infinity, maxRad: 0 };
    const defCol = defaults.colorRGBA;
    const defRad = defaults.radius;
    const defStyle = defaults.style;

    const pushArrow = (it) => {
        const a = _readVec3(it.start || it.origin || it.from);
        let b = _readVec3(it.end || it.to);
        if (!a) return;
        if (!b && it.dir) {
            const d = _readVec3(it.dir);
            if (!d) return;
            const dLen = Math.hypot(d[0], d[1], d[2]);
            if (!(dLen > 1e-6)) return;
            const scale = (typeof it.length === 'number' && Number.isFinite(it.length)) ? it.length : dLen;
            b = [a[0] + (d[0] / dLen) * scale, a[1] + (d[1] / dLen) * scale, a[2] + (d[2] / dLen) * scale];
        }
        if (!b) return;
        if (!(Math.hypot(b[0] - a[0], b[1] - a[1], b[2] - a[2]) > 1e-6)) return;
        const r = (typeof it.radius === 'number' && it.radius > 0) ? it.radius : defRad;
        const hr = (typeof it.headRadius === 'number' && it.headRadius > 0) ? it.headRadius : (defaults.headRadius || r * 2.25);
        const hl = (typeof it.headLength === 'number' && it.headLength > 0) ? it.headLength : (defaults.headLength || hr * 2.1);
        const rgba = _applyColorOpacity(_parseRgba(it.color, defCol), it.opacity);
        _expandBounds(bounds, a[0], a[1], a[2], hr);
        _expandBounds(bounds, b[0], b[1], b[2], hr);
        primitives.push({ kind: 'arrow', start: a, end: b, radius: r, headRadius: hr, headLength: hl, rgba });
    };

    const pushSegment = (it, forceDashed) => {
        const a = _readVec3(it.start || it.from || it.a);
        const b = _readVec3(it.end || it.to || it.b);
        if (!a || !b) return;
        if (!(Math.hypot(b[0] - a[0], b[1] - a[1], b[2] - a[2]) > 1e-6)) return;
        const r = (typeof it.radius === 'number' && it.radius > 0) ? it.radius : (forceDashed ? defRad * 0.55 : defRad);
        const dashed = forceDashed !== undefined ? !!forceDashed : !!it.dashed;
        const dashLength = (typeof it.dashLength === 'number' && it.dashLength > 0.04) ? it.dashLength : 0.38;
        const gapLength = (typeof it.gapLength === 'number' && it.gapLength > 0.02) ? it.gapLength : 0.28;
        const rgba = _applyColorOpacity(_parseRgba(it.color, defCol), it.opacity);
        _expandBounds(bounds, a[0], a[1], a[2], r);
        _expandBounds(bounds, b[0], b[1], b[2], r);
        primitives.push({ kind: dashed ? 'dashed' : 'cylinder', start: a, end: b, radius: r, dashLength, gapLength, rgba });
    };

    const pushEllipsoid = (it, isSphere) => {
        const c = _readVec3(it.center || it.pos || it.position);
        if (!c) return;
        let rx, ry, rz;
        if (!isSphere && (Array.isArray(it.radii) || ArrayBuffer.isView(it.radii))) {
            const rxRaw = Number(it.radii[0]), ryRaw = Number(it.radii[1]), rzRaw = Number(it.radii[2]);
            rx = Number.isFinite(rxRaw) ? Math.max(0.05, rxRaw) : 1;
            ry = Number.isFinite(ryRaw) ? Math.max(0.05, ryRaw) : rx;
            rz = Number.isFinite(rzRaw) ? Math.max(0.05, rzRaw) : rx;
        } else {
            const sr = (typeof it.radius === 'number' && Number.isFinite(it.radius)) ? Math.max(0.05, it.radius) : 1.0;
            rx = ry = rz = sr;
        }
        const maxR = Math.max(rx, ry, rz);
        const rgba = _applyColorOpacity(_parseRgba(it.color, defCol), it.opacity);
        const st = typeof it.style === 'string' ? it.style : (it.wireframe ? 'wireframe' : defStyle);
        const axes = _normMat3(it.axes);
        _expandBounds(bounds, c[0], c[1], c[2], maxR);
        primitives.push({
            kind: 'ellipsoid',
            center: c,
            radii: [rx, ry, rz],
            axes,
            rgba,
            style: st === 'glass' ? 'fresnel' : st,
            wireframe: !!(it.wireframe || st === 'wireframe' || st === 'mesh'),
            segments: (typeof it.segments === 'number' && it.segments >= 6) ? Math.min(32, it.segments | 0) : 14,
        });
    };

    if (Array.isArray(spec.arrows)) for (let i = 0; i < spec.arrows.length; i++) pushArrow(spec.arrows[i]);
    if (Array.isArray(spec.cylinders)) for (let i = 0; i < spec.cylinders.length; i++) pushSegment(spec.cylinders[i], undefined);
    if (Array.isArray(spec.lines)) for (let i = 0; i < spec.lines.length; i++) pushSegment(spec.lines[i], undefined);
    if (Array.isArray(spec.dashed)) for (let i = 0; i < spec.dashed.length; i++) pushSegment(spec.dashed[i], true);
    if (Array.isArray(spec.ellipsoids)) for (let i = 0; i < spec.ellipsoids.length; i++) pushEllipsoid(spec.ellipsoids[i], false);
    if (Array.isArray(spec.spheres)) for (let i = 0; i < spec.spheres.length; i++) pushEllipsoid(spec.spheres[i], true);
    if (Array.isArray(spec.items)) {
        for (let i = 0; i < spec.items.length; i++) {
            const it = spec.items[i];
            if (!it) continue;
            const tp = String(it.type || 'arrow').toLowerCase();
            if (tp === 'arrow' || tp === 'vector') pushArrow(it);
            else if (tp === 'dashed') pushSegment(it, true);
            else if (tp === 'cylinder' || tp === 'line' || tp === 'bond') pushSegment(it, it.dashed);
            else if (tp === 'ellipsoid') pushEllipsoid(it, false);
            else if (tp === 'sphere') pushEllipsoid(it, true);
        }
    }

    return { primitives, bounds };
}

function _resolveSlotArgs(idOrOpts, maybeOpts) {
    const cm = _cmapHelper();
    if (cm && typeof cm.resolveSlotArgs === 'function') return cm.resolveSlotArgs(idOrOpts, maybeOpts);
    return typeof idOrOpts === 'string'
        ? { id: idOrOpts.trim() || 'default', opts: maybeOpts }
        : { id: 'default', opts: idOrOpts };
}

function _maybeReleaseOwnerIfEmpty(renderer) {
    const layers = (typeof window !== 'undefined') ? window.py2dmolLayers : null;
    if (!layers) return;
    if (typeof layers.releaseOwnerIfEmpty === 'function') {
        layers.releaseOwnerIfEmpty(renderer);
        return;
    }
    if (typeof layers.releaseOwner !== 'function') return;
    const hasSurf = !!(renderer._surfaceLayers && renderer._surfaceLayers.size > 0);
    const hasCloud = !!(renderer._pointLayers && renderer._pointLayers.size > 0);
    const hasShapes = !!(renderer._shapeLayers && renderer._shapeLayers.size > 0);
    if (!hasSurf && !hasCloud && !hasShapes) layers.releaseOwner(renderer);
}

(window.py2dmolMolParts = window.py2dmolMolParts || []).push({
    name: 'shapes',
    proto: {
        setShapes(idOrSpec = {}, maybeSpec) {
            const { id, opts } = _resolveSlotArgs(idOrSpec, maybeSpec);
            const spec = (opts === undefined && typeof idOrSpec !== 'string') ? idOrSpec : opts;
            if (!spec || spec === false || spec.enabled === false) {
                this.removeShapes(id);
                return null;
            }
            if (this.useGPU === false || this.drawMode === true || (typeof window !== 'undefined' && !window.py2dmolLayers && window.py2dmolCartoonPaint)) {
                if (!this._warnedNoLayerShapes && typeof console !== 'undefined' && console.warn) {
                    this._warnedNoLayerShapes = true;
                    console.warn('py2Dmol.setShapes: 3D shapes require WebGL2 (GPU mode)');
                }
                return null;
            }
            const defaults = {
                colorRGBA: _parseRgba(spec.color || spec.solidColor, [42, 132, 224, 255]),
                radius: (typeof spec.radius === 'number' && spec.radius > 0) ? spec.radius : 0.22,
                headRadius: (typeof spec.headRadius === 'number' && spec.headRadius > 0) ? spec.headRadius : null,
                headLength: (typeof spec.headLength === 'number' && spec.headLength > 0) ? spec.headLength : null,
                style: typeof spec.style === 'string' ? (spec.style === 'glass' ? 'fresnel' : spec.style) : 'shaded',
            };
            const { primitives, bounds } = _compilePrimitives(spec, defaults);
            if (!primitives.length) {
                this.removeShapes(id);
                return null;
            }
            const seq = _nextShapeSeq++;
            const rec = {
                id,
                seq,
                primitives,
                bounds,
                opacity: (typeof spec.opacity === 'number' && Number.isFinite(spec.opacity)) ? _clamp01(spec.opacity) : 1.0,
                style: defaults.style,
                depthMode: spec.depthMode === 'front' ? 'front' : 'scene',
                visible: spec.visible !== false,
                geomVersion: seq,
                styleVersion: 1,
            };
            if (!this._shapeLayers) this._shapeLayers = new Map();
            this._shapeLayers.set(id, rec);
            this.render('shapes-set');
            return this.getShapes(id);
        },

        setVectors(idOrSpec = {}, maybeSpec) {
            const { id, opts } = _resolveSlotArgs(idOrSpec, maybeSpec);
            const spec = (opts === undefined && typeof idOrSpec !== 'string') ? idOrSpec : opts;
            if (!spec || spec === false || spec.enabled === false) {
                this.removeShapes(id);
                return null;
            }
            const rawO = spec.origins || spec.positions || [];
            const rawD = spec.directions || spec.vectors || [];
            const flatO = ArrayBuffer.isView(rawO) || (Array.isArray(rawO) && typeof rawO[0] === 'number');
            const flatD = ArrayBuffer.isView(rawD) || (Array.isArray(rawD) && typeof rawD[0] === 'number');
            const nO = flatO ? ((rawO.length / 3) | 0) : (rawO.length | 0);
            const nD = flatD ? ((rawD.length / 3) | 0) : (rawD.length | 0);
            const n = Math.min(nO, nD);
            if (!n) {
                this.removeShapes(id);
                return null;
            }
            const scale = (typeof spec.scale === 'number' && Number.isFinite(spec.scale)) ? spec.scale : 1.0;
            const lengths = spec.lengths || null;
            const minL = typeof spec.minLength === 'number' && Number.isFinite(spec.minLength) ? spec.minLength : 0.1;
            const maxL = typeof spec.maxLength === 'number' && Number.isFinite(spec.maxLength) ? spec.maxLength : Infinity;
            const vals = spec.values || null;
            const cm = (typeof window !== 'undefined') ? window.py2dmolColormaps : null;
            const cmapName = spec.colormap || (vals && cm ? 'viridis' : null);
            const cmapRev = !!spec.reverse;
            let vmin = (typeof spec.vmin === 'number' && Number.isFinite(spec.vmin)) ? spec.vmin : Infinity;
            let vmax = (typeof spec.vmax === 'number' && Number.isFinite(spec.vmax)) ? spec.vmax : -Infinity;
            const needMin = !Number.isFinite(vmin);
            const needMax = !Number.isFinite(vmax);
            if (vals && (needMin || needMax)) {
                for (let i = 0; i < n; i++) {
                    const v = Number(vals[i]);
                    if (!Number.isFinite(v)) continue;
                    if (needMin && v < vmin) vmin = v;
                    if (needMax && v > vmax) vmax = v;
                }
            }
            if (!Number.isFinite(vmin)) vmin = 0;
            if (!Number.isFinite(vmax) || vmax <= vmin) vmax = vmin + 1;

            const arrows = [];
            for (let i = 0; i < n; i++) {
                const o = _readVec3(rawO, i);
                const d = _readVec3(rawD, i);
                if (!o || !d) continue;
                const dLen = Math.hypot(d[0], d[1], d[2]);
                if (!(dLen > 1e-6)) continue;
                let L = lengths ? Number(lengths[i]) * scale : dLen * scale;
                if (!Number.isFinite(L) || L < minL) continue;
                if (L > maxL) L = maxL;
                const inv = 1 / dLen;
                let col = spec.colors ? spec.colors[i] : spec.color;
                if (!col && vals && cm && cmapName) {
                    const vv = Number(vals[i]);
                    if (Number.isFinite(vv)) {
                        const t = (vv - vmin) / (vmax - vmin);
                        col = cm.sampleColormapRgba(cmapName, t, cmapRev);
                    }
                }
                arrows.push({
                    start: o,
                    end: [o[0] + d[0] * inv * L, o[1] + d[1] * inv * L, o[2] + d[2] * inv * L],
                    radius: spec.radii ? Number(spec.radii[i]) : spec.radius,
                    headRadius: spec.headRadius,
                    headLength: spec.headLength,
                    color: col,
                });
            }
            return this.setShapes(id, {
                arrows,
                color: spec.color || '#2563eb',
                radius: spec.radius || 0.22,
                headRadius: spec.headRadius,
                headLength: spec.headLength,
                opacity: spec.opacity,
                style: spec.style,
                depthMode: spec.depthMode,
                visible: spec.visible,
            });
        },

        updateShapesStyle(idOrPartial = {}, maybePartial) {
            const { id, opts } = _resolveSlotArgs(idOrPartial, maybePartial);
            if (!this._shapeLayers || this._shapeLayers.size === 0) return false;
            const rec = this._shapeLayers.get(id)
                || (typeof idOrPartial !== 'string' && this._shapeLayers.size === 1 ? this._shapeLayers.values().next().value : null);
            if (!rec) return false;
            const p = (opts === undefined && typeof idOrPartial !== 'string') ? (idOrPartial || {}) : (opts || {});
            if (p.enabled === false) {
                this.removeShapes(rec.id);
                return true;
            }
            if (typeof p.opacity === 'number' && Number.isFinite(p.opacity)) rec.opacity = _clamp01(p.opacity);
            if (typeof p.style === 'string') {
                const nextStyle = p.style === 'glass' ? 'fresnel' : p.style;
                if (nextStyle !== rec.style) {
                    rec.style = nextStyle;
                    rec.geomVersion = _nextShapeSeq++;
                }
            }
            if (p.depthMode === 'front' || p.depthMode === 'scene') rec.depthMode = p.depthMode;
            if (p.visible !== undefined) rec.visible = !!p.visible;
            rec.styleVersion++;
            this.render('shapes-style');
            return true;
        },

        removeShapes(id = 'default') {
            const key = (typeof id === 'string' ? id.trim() : String(id || '')) || 'default';
            if (!this._shapeLayers) return false;
            const existed = this._shapeLayers.delete(key);
            if (!existed) return false;
            const layers = (typeof window !== 'undefined') ? window.py2dmolLayers : null;
            if (layers && typeof layers.releaseShape === 'function') layers.releaseShape(this, key);
            _maybeReleaseOwnerIfEmpty(this);
            this.render('shapes-remove');
            return true;
        },

        clearShapes(id) {
            if (id !== undefined && id !== null) return this.removeShapes(String(id).trim() || 'default');
            if (!this._shapeLayers || this._shapeLayers.size === 0) return false;
            const layers = (typeof window !== 'undefined') ? window.py2dmolLayers : null;
            for (const k of Array.from(this._shapeLayers.keys())) {
                if (layers && typeof layers.releaseShape === 'function') layers.releaseShape(this, k);
            }
            this._shapeLayers.clear();
            _maybeReleaseOwnerIfEmpty(this);
            this.render('shapes-clear');
            return true;
        },

        getShapes(id) {
            if (!this._shapeLayers || this._shapeLayers.size === 0) return id === undefined ? {} : null;
            if (id === undefined || id === null) {
                const out = {};
                for (const k of this._shapeLayers.keys()) out[k] = this.getShapes(k);
                return out;
            }
            const rec = this._shapeLayers.get(String(id).trim() || 'default');
            if (!rec) return null;
            return {
                id: rec.id,
                count: rec.primitives.length,
                visible: rec.visible,
                opacity: rec.opacity,
                style: rec.style,
                depthMode: rec.depthMode,
                bounds: Object.assign({}, rec.bounds),
            };
        },
    },
});
}());
