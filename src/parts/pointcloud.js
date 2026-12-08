// ============================================================================
// src/parts/pointcloud.js
// -----------------------
// AI Context: INSTANCED MULTI-LABEL 3D POINT CLOUD LAYER, PROJECTION & DDA PICK
// - Registers setPointCloud, updatePointCloudStyle, setPointCloudCategoryState,
//   removePointCloud, getPointCloudSummary, projectPointCloudToSurface, and
//   pickPointCloud on Pseudo3DRenderer.prototype via window.py2dmolMolParts.
// - Supports arbitrary signed/high category IDs via dense slot indirection and
//   2D palette rows, NaN-safe scalar filters, scene/front depth modes,
//   world/view spaces, and 4 A 3D-DDA CSS-pixel picking with clip/filter parity.
// ============================================================================
(function () {
'use strict';

let _nextCloudSeq = 1;

function _clamp01(v) {
    return Number.isFinite(v) ? Math.max(0, Math.min(1, v)) : 0;
}

function _parseRgba255(c, fallback) {
    const cm = (typeof window !== 'undefined') ? window.py2dmolColormaps : null;
    if (cm && typeof cm.parseRgba255 === 'function') {
        return cm.parseRgba255(c, fallback || [92, 184, 255, 255]);
    }
    if (Array.isArray(c) && c.length >= 3) {
        const s = (c[0] <= 1 && c[1] <= 1 && c[2] <= 1) ? 255 : 1;
        const a = c.length >= 4 ? (c[3] <= 1 ? c[3] * 255 : c[3]) : 255;
        return [
            Math.max(0, Math.min(255, Math.round(Number(c[0]) * s))),
            Math.max(0, Math.min(255, Math.round(Number(c[1]) * s))),
            Math.max(0, Math.min(255, Math.round(Number(c[2]) * s))),
            Math.max(0, Math.min(255, Math.round(a))),
        ];
    }
    if (typeof c === 'string') {
        const m = c.trim().match(/^#?([0-9a-f]{6})([0-9a-f]{2})?$/i);
        if (m) {
            const n = parseInt(m[1], 16);
            const a = m[2] !== undefined ? parseInt(m[2], 16) : 255;
            return [(n >> 16) & 255, (n >> 8) & 255, n & 255, a];
        }
    }
    return fallback || [92, 184, 255, 255];
}

function _normScalarOpacity(raw, prevVal) {
    const cm = (typeof window !== 'undefined') ? window.py2dmolColormaps : null;
    if (cm && typeof cm.normScalarOpacity === 'function') return cm.normScalarOpacity(raw, prevVal);
    if (raw === undefined) return prevVal ? Object.assign({}, prevVal) : null;
    if (raw === null || raw === false) return null;
    if (typeof raw === 'object' && !Array.isArray(raw)) {
        const base = prevVal || { min: 0.0, max: 1.0, vmin: null, vmax: null, power: 1.0, discardBelow: null, reverse: false };
        return {
            min: typeof raw.min === 'number' && Number.isFinite(raw.min) ? _clamp01(raw.min) : base.min,
            max: typeof raw.max === 'number' && Number.isFinite(raw.max) ? _clamp01(raw.max) : base.max,
            vmin: typeof raw.vmin === 'number' && Number.isFinite(raw.vmin) ? raw.vmin : base.vmin,
            vmax: typeof raw.vmax === 'number' && Number.isFinite(raw.vmax) ? raw.vmax : base.vmax,
            power: typeof raw.power === 'number' && Number.isFinite(raw.power) && raw.power > 0 ? raw.power : base.power,
            discardBelow: raw.discardBelow === null || raw.discardBelow === false ? null
                : (typeof raw.discardBelow === 'number' && Number.isFinite(raw.discardBelow) ? raw.discardBelow : base.discardBelow),
            reverse: raw.reverse !== undefined ? !!raw.reverse : base.reverse,
        };
    }
    return null;
}

function _normSlotKey(id) {
    if (typeof id === 'string') return id.trim() || 'default';
    return (id !== undefined && id !== null && String(id).trim()) || 'default';
}

function _defaultCategoryColor(idx) {
    const hue = ((idx * 137.508) % 360) / 360;
    const h = hue * 6;
    const c = 0.72, x = c * (1 - Math.abs((h % 2) - 1)), m = 0.22;
    let r = 0, g = 0, b = 0;
    if (h < 1) { r = c; g = x; }
    else if (h < 2) { r = x; g = c; }
    else if (h < 3) { g = c; b = x; }
    else if (h < 4) { g = x; b = c; }
    else if (h < 5) { r = x; b = c; }
    else { r = c; b = x; }
    return [Math.round((r + m) * 255), Math.round((g + m) * 255), Math.round((b + m) * 255), 255];
}

function _packVec3(src) {
    if (!src) return null;
    if (src instanceof Float32Array) return new Float32Array(src);
    if (ArrayBuffer.isView(src)) return Float32Array.from(src);
    if (Array.isArray(src)) {
        if (src.length && typeof src[0] === 'number') return Float32Array.from(src);
        const n = src.length;
        const out = new Float32Array(n * 3);
        for (let i = 0; i < n; i++) {
            const p = src[i];
            out[i * 3] = Array.isArray(p) ? Number(p[0]) : Number(p.x);
            out[i * 3 + 1] = Array.isArray(p) ? Number(p[1]) : Number(p.y);
            out[i * 3 + 2] = Array.isArray(p) ? Number(p[2]) : Number(p.z);
        }
        return out;
    }
    return null;
}

function _sanitizeScalarChannel(arr, n) {
    if (!arr || (typeof arr.length !== 'number' && !ArrayBuffer.isView(arr))) {
        throw new TypeError('py2Dmol.setPointCloud: scalar channel data must be an array or typed array');
    }
    const values = new Float32Array(n);
    let min = Infinity, max = -Infinity, finiteCount = 0;
    for (let i = 0; i < n; i++) {
        const raw = i < arr.length ? arr[i] : NaN;
        const v = (raw === null || raw === undefined) ? NaN : Number(raw);
        if (Number.isFinite(v)) {
            values[i] = v;
            if (v < min) min = v;
            if (v > max) max = v;
            finiteCount++;
        } else {
            values[i] = NaN;
        }
    }
    return {
        values,
        min: finiteCount > 0 ? min : 0,
        max: finiteCount > 0 ? max : 1,
        finiteCount,
    };
}

function _normCategoryId(cid, fallback) {
    const n = Number(cid);
    if (!Number.isFinite(n)) {
        if (fallback !== undefined) return fallback;
        throw new RangeError(`py2Dmol.setPointCloud: category id must be finite (got ${cid})`);
    }
    if (n < -2147483648 || n > 2147483647) {
        throw new RangeError(`py2Dmol.setPointCloud: category id ${cid} exceeds 32-bit signed integer range`);
    }
    return Math.trunc(n);
}

function _buildCategoryTable(rawCat, n) {
    const rawIds = ArrayBuffer.isView(rawCat) || Array.isArray(rawCat) ? rawCat : (rawCat && rawCat.ids) || [];
    const slotById = new Map();
    const idList = [];
    const slotOf = (cid) => {
        const key = _normCategoryId(cid);
        let s = slotById.get(key);
        if (s === undefined) {
            s = idList.length;
            idList.push(key);
            slotById.set(key, s);
        }
        return s;
    };
    const pointSlots = new Float32Array(n);
    for (let i = 0; i < n; i++) {
        const cid = i < rawIds.length && rawIds[i] !== null && rawIds[i] !== undefined
            ? _normCategoryId(rawIds[i]) : 0;
        pointSlots[i] = slotOf(cid);
    }
    const colorsSpec = (!Array.isArray(rawCat) && !ArrayBuffer.isView(rawCat) && rawCat && rawCat.colors) ? rawCat.colors : null;
    const visSpec = (!Array.isArray(rawCat) && !ArrayBuffer.isView(rawCat) && rawCat && rawCat.visible) ? rawCat.visible : null;
    const labelSpec = (!Array.isArray(rawCat) && !ArrayBuffer.isView(rawCat) && rawCat && rawCat.labels) ? rawCat.labels : null;
    if (colorsSpec) for (const k of Object.keys(colorsSpec)) slotOf(Number(k));
    if (visSpec) for (const k of Object.keys(visSpec)) slotOf(Number(k));
    if (labelSpec) for (const k of Object.keys(labelSpec)) slotOf(Number(k));

    const kCount = Math.max(1, idList.length);
    const idBySlot = Int32Array.from(idList);
    const paletteRGBA = new Uint8Array(kCount * 4);
    const visible = new Uint8Array(kCount);
    const labels = new Array(kCount);
    for (let s = 0; s < idList.length; s++) {
        const cid = idList[s];
        const c = colorsSpec && (colorsSpec[cid] !== undefined || colorsSpec[String(cid)] !== undefined)
            ? _parseRgba255(colorsSpec[cid] !== undefined ? colorsSpec[cid] : colorsSpec[String(cid)], _defaultCategoryColor(s))
            : _defaultCategoryColor(s);
        paletteRGBA[s * 4] = c[0];
        paletteRGBA[s * 4 + 1] = c[1];
        paletteRGBA[s * 4 + 2] = c[2];
        paletteRGBA[s * 4 + 3] = c[3];
        const vRaw = visSpec && (visSpec[cid] !== undefined ? visSpec[cid] : visSpec[String(cid)]);
        visible[s] = vRaw === false ? 0 : 1;
        labels[s] = (labelSpec && (labelSpec[cid] || labelSpec[String(cid)])) || String(cid);
    }
    return {
        slotById,
        idBySlot,
        pointSlots,
        paletteRGBA,
        visible,
        labels,
        palVersion: 1,
    };
}

function _packColorsRGBA(src, n) {
    if (!src) return null;
    const out = new Uint8Array(n * 4);
    if (src instanceof Uint8Array && src.length >= n * 4) {
        out.set(src.subarray(0, n * 4));
        return out;
    }
    const stride = (ArrayBuffer.isView(src) || (Array.isArray(src) && typeof src[0] === 'number'))
        ? (src.length >= n * 4 ? 4 : 3) : 0;
    if (stride > 0) {
        let isUnit = true;
        for (let i = 0, lim = Math.min(src.length, n * stride); i < lim; i++) {
            if (src[i] > 1) { isUnit = false; break; }
        }
        const s = isUnit ? 255 : 1;
        for (let i = 0; i < n; i++) {
            const p = i * stride, q = i * 4;
            out[q] = Math.max(0, Math.min(255, Math.round(src[p] * s)));
            out[q + 1] = Math.max(0, Math.min(255, Math.round(src[p + 1] * s)));
            out[q + 2] = Math.max(0, Math.min(255, Math.round(src[p + 2] * s)));
            out[q + 3] = stride === 4 ? Math.max(0, Math.min(255, Math.round(src[p + 3] * s))) : 255;
        }
        return out;
    }
    if (Array.isArray(src)) {
        for (let i = 0; i < n; i++) {
            const c = _parseRgba255(src[i], [92, 184, 255, 255]);
            const q = i * 4;
            out[q] = c[0]; out[q + 1] = c[1]; out[q + 2] = c[2]; out[q + 3] = c[3];
        }
        return out;
    }
    return null;
}

function _computeFilterBounds(cloud) {
    const fr = cloud.filterRange;
    if (!Array.isArray(fr) || fr.length < 2) return [-1e30, 1e30];
    const lo = fr[0] !== null && fr[0] !== undefined && Number.isFinite(Number(fr[0])) ? Number(fr[0]) : -1e30;
    const hi = fr[1] !== null && fr[1] !== undefined && Number.isFinite(Number(fr[1])) ? Number(fr[1]) : 1e30;
    return [lo, hi];
}

function _ensureCloudSpatialGrid(cloud) {
    if (cloud.grid) return cloud.grid;
    const mesher = (typeof window !== 'undefined') ? window.py2dmolSurfaceMesher : null;
    if (!mesher || typeof mesher.buildSpatialHash !== 'function') return null;
    cloud.grid = mesher.buildSpatialHash(cloud.positions, 4.0);
    return cloud.grid;
}

function _unprojectRay(renderer, xCss, yCss, minZStart) {
    const camApi = (typeof window !== 'undefined') ? window.py2dmolCamera : null;
    if (!camApi || typeof camApi.computeProjectionBasis !== 'function') return null;
    const b = camApi.computeProjectionBasis(renderer);
    if (!b) return null;
    const { dw, dh, R, center: c, sc, ext, persp, fl } = b;
    const nx = (xCss - dw * 0.5) / sc;
    const ny = -(yCss - dh * 0.5) / sc;
    let oxView, oyView, ozView, dxView, dyView, dzView;
    const zStart = Math.max(ext * 8, 1000, minZStart || 0);
    if (persp) {
        oxView = 0; oyView = 0; ozView = fl;
        const len = Math.hypot(nx, ny, -fl) || 1;
        dxView = nx / len; dyView = ny / len; dzView = -fl / len;
    } else {
        oxView = nx; oyView = ny; ozView = zStart;
        dxView = 0; dyView = 0; dzView = -1;
    }
    return {
        R,
        center: c,
        sc,
        zStart,
        persp,
        fl,
        worldOrigin: [
            c.x + R[0][0] * oxView + R[1][0] * oyView + R[2][0] * ozView,
            c.y + R[0][1] * oxView + R[1][1] * oyView + R[2][1] * ozView,
            c.z + R[0][2] * oxView + R[1][2] * oyView + R[2][2] * ozView,
        ],
        worldDir: [
            R[0][0] * dxView + R[1][0] * dyView + R[2][0] * dzView,
            R[0][1] * dxView + R[1][1] * dyView + R[2][1] * dzView,
            R[0][2] * dxView + R[1][2] * dyView + R[2][2] * dzView,
        ],
        ext,
    };
}

function collectCategoryPoints(layer, categoryId, categoryName) {
    if (!layer || !layer.positions || !layer.count) return null;
    const catKey = categoryName || layer.activeCategory || 'pocket';
    const cat = (layer.categories && (layer.categories[catKey] || layer.categories.default)) || null;
    if (!cat || !cat.slotById || !cat.pointSlots) return null;
    const numId = Number(categoryId);
    if (!Number.isFinite(numId)) return null;
    const slot = cat.slotById.get(_normCategoryId(numId, numId | 0));
    if (slot === undefined) return null;
    const points = [];
    const normals = layer.normals ? [] : null;
    const pos = layer.positions, norm = layer.normals, slots = cat.pointSlots;
    for (let i = 0; i < layer.count; i++) {
        if ((slots[i] | 0) !== slot) continue;
        const p3 = i * 3;
        const x = pos[p3], y = pos[p3 + 1], z = pos[p3 + 2];
        if (!Number.isFinite(x) || !Number.isFinite(y) || !Number.isFinite(z)) continue;
        points.push([x, y, z]);
        if (normals) normals.push([norm[p3], norm[p3 + 1], norm[p3 + 2]]);
    }
    return points.length ? { points, normals } : null;
}

if (typeof window !== 'undefined') {
    window.py2dmolPointCloud = { collectCategoryPoints };
}

function _computeCloudBounds(positions, radii, radius, sizeScale) {
    let minX = Infinity, minY = Infinity, minZ = Infinity;
    let maxX = -Infinity, maxY = -Infinity, maxZ = -Infinity;
    const count = (positions.length / 3) | 0;
    let maxRad = radius * sizeScale;
    for (let i = 0; i < count; i++) {
        const o = i * 3;
        const x = positions[o], y = positions[o + 1], z = positions[o + 2];
        if (!Number.isFinite(x) || !Number.isFinite(y) || !Number.isFinite(z)) continue;
        if (x < minX) minX = x; if (x > maxX) maxX = x;
        if (y < minY) minY = y; if (y > maxY) maxY = y;
        if (z < minZ) minZ = z; if (z > maxZ) maxZ = z;
        if (radii) {
            const rr = radii[i] * sizeScale;
            if (rr > maxRad) maxRad = rr;
        }
    }
    return { minX, minY, minZ, maxX, maxY, maxZ, maxRad };
}

function _rayAabbInterval(ox, oy, oz, dx, dy, dz, bx0, by0, bz0, bx1, by1, bz1) {
    let tmin = 0;
    let tmax = Infinity;
    const axis = (o, d, a, b) => {
        if (Math.abs(d) < 1e-12) return o >= a && o <= b;
        const invD = 1 / d;
        let t1 = (a - o) * invD;
        let t2 = (b - o) * invD;
        if (t1 > t2) { const tmp = t1; t1 = t2; t2 = tmp; }
        if (t1 > tmin) tmin = t1;
        if (t2 < tmax) tmax = t2;
        return tmin <= tmax;
    };
    if (!axis(ox, dx, bx0, bx1) || !axis(oy, dy, by0, by1) || !axis(oz, dz, bz0, bz1)) return null;
    if (tmax < 0) return null;
    return [tmin, tmax];
}

function _raySphereHitViewT(ox, oy, oz, dx, dy, dz, px, py, pz, r) {
    const mx = px - ox, my = py - oy, mz = pz - oz;
    const b = mx * dx + my * dy + mz * dz;
    if (b < 0) return -1;
    const d2 = (mx * mx + my * my + mz * mz) - b * b;
    const r2 = r * r;
    if (d2 > r2) return -1;
    const thc = Math.sqrt(r2 - d2);
    return Math.max(0, b - thc);
}

(window.py2dmolMolParts = window.py2dmolMolParts || []).push({
    name: 'pointcloud',
    proto: {
        setPointCloud(id, spec = {}) {
            const key = _normSlotKey(id);
            if (!spec || spec === false) {
                this.removePointCloud(key);
                return null;
            }
            if (this.useGPU === false || this.drawMode === true || (typeof window !== 'undefined' && !window.py2dmolLayers && window.py2dmolCartoonPaint)) {
                if (!this._warnedNoLayerCloud && typeof console !== 'undefined' && console.warn) {
                    this._warnedNoLayerCloud = true;
                    console.warn('py2Dmol.setPointCloud: point clouds require WebGL2 (GPU mode)');
                }
                return null;
            }
            const positions = _packVec3(spec.positions);
            if (!positions || positions.length < 3) {
                this.removePointCloud(key);
                return null;
            }
            const count = (positions.length / 3) | 0;
            const channels = Object.create(null);
            if (spec.channels && typeof spec.channels === 'object') {
                for (const name of Object.keys(spec.channels)) {
                    channels[name] = _sanitizeScalarChannel(spec.channels[name], count);
                }
            }
            const defCh = spec.channel || 'default';
            if (spec.values && !channels[defCh]) {
                channels[defCh] = _sanitizeScalarChannel(spec.values, count);
            }
            const categories = Object.create(null);
            if (spec.categories && typeof spec.categories === 'object') {
                for (const name of Object.keys(spec.categories)) {
                    categories[name] = _buildCategoryTable(spec.categories[name], count);
                }
            } else if (spec.categoryIds) {
                categories.default = _buildCategoryTable({
                    ids: spec.categoryIds,
                    colors: spec.categoryColors,
                    labels: spec.categoryLabels,
                    visible: spec.categoryVisible,
                }, count);
            }
            const chNames = Object.keys(channels);
            const catNames = Object.keys(categories);

            let radii = null;
            if (spec.radii && spec.radii.length >= count) {
                radii = new Float32Array(count);
                for (let i = 0; i < count; i++) {
                    const rv = Number(spec.radii[i]);
                    radii[i] = (Number.isFinite(rv) && rv > 0) ? rv : 0.75;
                }
            }
            const radius = (typeof spec.radius === 'number' && Number.isFinite(spec.radius) && spec.radius > 0) ? spec.radius : 0.75;
            const normals = spec.normals ? _packVec3(spec.normals) : null;
            const colors = spec.colors ? _packColorsRGBA(spec.colors, count) : null;
            const shape = typeof spec.shape === 'string' ? spec.shape : 'sphere';
            const opacity = (typeof spec.opacity === 'number' && Number.isFinite(spec.opacity))
                ? _clamp01(spec.opacity)
                : (shape === 'glow' ? 0.55 : 1.0);
            const activeChannel = (typeof spec.activeChannel === 'string' && channels[spec.activeChannel])
                ? spec.activeChannel
                : (chNames[0] || null);
            const activeCategory = (typeof spec.activeCategory === 'string' && categories[spec.activeCategory])
                ? spec.activeCategory
                : (catNames[0] || null);
            let colorMode = typeof spec.colorMode === 'string' ? spec.colorMode : '';
            if (!colorMode) {
                if (colors) colorMode = 'colors';
                else if (activeCategory) colorMode = 'category';
                else if (activeChannel) colorMode = 'scalar';
                else colorMode = 'solid';
            }
            const chRec = activeChannel ? channels[activeChannel] : null;
            const vmin = (typeof spec.vmin === 'number' && Number.isFinite(spec.vmin)) ? spec.vmin : (chRec ? chRec.min : 0);
            const vmax = (typeof spec.vmax === 'number' && Number.isFinite(spec.vmax)) ? spec.vmax : (chRec ? chRec.max : 1);
            const sc = _parseRgba255(spec.solidColor || [64, 184, 255], [64, 184, 255, 255]);

            const recSeq = _nextCloudSeq++;
            const rec = {
                id: key,
                seq: recSeq,
                count,
                positions,
                normals: normals && normals.length >= count * 3 ? normals : null,
                colors,
                radii,
                radius,
                sizeScale: (typeof spec.sizeScale === 'number' && Number.isFinite(spec.sizeScale) && spec.sizeScale > 0) ? spec.sizeScale : 1.0,
                bounds: null,
                channels,
                categories,
                activeChannel,
                activeCategory,
                filterChannel: (typeof spec.filterChannel === 'string' && channels[spec.filterChannel]) ? spec.filterChannel : activeChannel,
                filterRange: Array.isArray(spec.filterRange) ? spec.filterRange.slice(0, 2) : null,
                shape,
                colorMode,
                solidColor: [sc[0] / 255, sc[1] / 255, sc[2] / 255],
                colormap: typeof spec.colormap === 'string' ? spec.colormap : 'viridis',
                reverse: !!spec.reverse,
                vmin,
                vmax,
                scalarOpacity: _normScalarOpacity(spec.scalarOpacity !== undefined ? spec.scalarOpacity : spec.opacityByScalar, null),
                opacity,
                depthMode: spec.depthMode === 'front' ? 'front' : 'scene',
                space: spec.space === 'view' ? 'view' : 'world',
                visible: spec.visible !== false,
                geomVersion: recSeq,
                styleVersion: 1,
                grid: null,
            };

            rec.bounds = _computeCloudBounds(positions, radii, radius, rec.sizeScale);
            if (!this._pointLayers) this._pointLayers = new Map();
            if (this._pointLayers.has(key)) {
                const layers = (typeof window !== 'undefined') ? window.py2dmolLayers : null;
                if (layers && typeof layers.releaseCloud === 'function') layers.releaseCloud(this, key);
            }
            this._pointLayers.set(key, rec);
            this.render('pointcloud-set');
            return this.getPointCloudSummary(key);
        },

        updatePointCloudStyle(idOrPartial, maybePartial = {}) {
            if (!this._pointLayers || this._pointLayers.size === 0) return false;
            const hasExplicitId = typeof idOrPartial === 'string';
            const key = hasExplicitId ? _normSlotKey(idOrPartial) : 'default';
            const rec = this._pointLayers.get(key)
                || (!hasExplicitId && this._pointLayers.size === 1 ? this._pointLayers.values().next().value : null);
            if (!rec) return false;
            const partial = (hasExplicitId ? maybePartial : idOrPartial) || {};
            if (typeof partial.shape === 'string') rec.shape = partial.shape;
            if (typeof partial.opacity === 'number' && Number.isFinite(partial.opacity)) rec.opacity = _clamp01(partial.opacity);
            if (typeof partial.radius === 'number' && Number.isFinite(partial.radius) && partial.radius > 0) {
                rec.radius = partial.radius;
                rec.bounds = null;
            }
            if (typeof partial.sizeScale === 'number' && Number.isFinite(partial.sizeScale) && partial.sizeScale > 0) {
                rec.sizeScale = partial.sizeScale;
                rec.bounds = null;
            }
            if (typeof partial.colorMode === 'string') rec.colorMode = partial.colorMode;
            if (partial.solidColor !== undefined) {
                const sc = _parseRgba255(partial.solidColor, [64, 184, 255, 255]);
                rec.solidColor = [sc[0] / 255, sc[1] / 255, sc[2] / 255];
            }
            if (typeof partial.colormap === 'string') rec.colormap = partial.colormap;
            if (partial.reverse !== undefined) rec.reverse = !!partial.reverse;
            if (typeof partial.activeChannel === 'string' && rec.channels[partial.activeChannel]) {
                rec.activeChannel = partial.activeChannel;
                if (partial.vmin === undefined) rec.vmin = rec.channels[partial.activeChannel].min;
                if (partial.vmax === undefined) rec.vmax = rec.channels[partial.activeChannel].max;
            }
            if (typeof partial.activeCategory === 'string' && rec.categories[partial.activeCategory]) {
                rec.activeCategory = partial.activeCategory;
            }
            if (typeof partial.filterChannel === 'string' && rec.channels[partial.filterChannel]) {
                rec.filterChannel = partial.filterChannel;
            }
            if (partial.filterRange !== undefined) {
                rec.filterRange = Array.isArray(partial.filterRange) ? partial.filterRange.slice(0, 2) : null;
            }
            if (typeof partial.vmin === 'number' && Number.isFinite(partial.vmin)) rec.vmin = partial.vmin;
            if (typeof partial.vmax === 'number' && Number.isFinite(partial.vmax)) rec.vmax = partial.vmax;
            const nextSo = partial.scalarOpacity !== undefined ? partial.scalarOpacity : partial.opacityByScalar;
            if (nextSo !== undefined) rec.scalarOpacity = _normScalarOpacity(nextSo, rec.scalarOpacity);
            if (partial.depthMode === 'front' || partial.depthMode === 'scene') rec.depthMode = partial.depthMode;
            if (partial.space === 'view' || partial.space === 'world') rec.space = partial.space;
            if (partial.visible !== undefined) rec.visible = !!partial.visible;
            rec.styleVersion++;
            this.render('pointcloud-style');
            return true;
        },

        setPointCloudCategoryState(id, updates = {}) {
            if (!this._pointLayers) return false;
            const rec = this._pointLayers.get(_normSlotKey(id));
            if (!rec) return false;
            const catName = (updates && updates.categoryName) || rec.activeCategory;
            const cat = catName ? rec.categories[catName] : null;
            if (!cat) return false;
            const visMap = (updates && updates.visible) || null;
            const colMap = (updates && updates.colors) || null;
            if (visMap) {
                for (const k of Object.keys(visMap)) {
                    const num = Number(k);
                    if (!Number.isFinite(num)) continue;
                    const slot = cat.slotById.get(Math.trunc(num));
                    if (slot !== undefined) cat.visible[slot] = visMap[k] === false ? 0 : 1;
                }
            }
            if (colMap) {
                for (const k of Object.keys(colMap)) {
                    const num = Number(k);
                    if (!Number.isFinite(num)) continue;
                    const slot = cat.slotById.get(Math.trunc(num));
                    if (slot !== undefined) {
                        const rgba = _parseRgba255(colMap[k], _defaultCategoryColor(slot));
                        cat.paletteRGBA[slot * 4] = rgba[0];
                        cat.paletteRGBA[slot * 4 + 1] = rgba[1];
                        cat.paletteRGBA[slot * 4 + 2] = rgba[2];
                        cat.paletteRGBA[slot * 4 + 3] = rgba[3];
                    }
                }
            }
            cat.palVersion++;
            rec.styleVersion++;
            this.render('pointcloud-category');
            return true;
        },

        removePointCloud(id) {
            if (!this._pointLayers) return false;
            const key = _normSlotKey(id);
            const existed = this._pointLayers.delete(key);
            if (!existed) return false;
            const layers = (typeof window !== 'undefined') ? window.py2dmolLayers : null;
            if (layers && typeof layers.releaseCloud === 'function') layers.releaseCloud(this, key);
            if (layers && typeof layers.releaseOwnerIfEmpty === 'function') {
                layers.releaseOwnerIfEmpty(this);
            } else {
                const hasSurf = !!(this._surfaceLayers ? this._surfaceLayers.size > 0 : (this._surfaceLayer && this._surfaceLayer.enabled));
                const hasShapes = !!(this._shapeLayers && this._shapeLayers.size > 0);
                if (!hasSurf && !hasShapes && this._pointLayers.size === 0 && layers && typeof layers.releaseOwner === 'function') {
                    layers.releaseOwner(this);
                }
            }
            this.render('pointcloud-remove');
            return true;
        },

        getPointCloudSummary(id) {
            if (!this._pointLayers) return null;
            if (id === undefined || id === null) {
                const all = {};
                for (const [k] of this._pointLayers) all[k] = this.getPointCloudSummary(k);
                return all;
            }
            const rec = this._pointLayers.get(_normSlotKey(id));
            if (!rec) return null;
            const chInfo = {};
            for (const cn of Object.keys(rec.channels)) {
                const c = rec.channels[cn];
                chInfo[cn] = { min: c.min, max: c.max, finiteCount: c.finiteCount };
            }
            const catInfo = {};
            for (const kn of Object.keys(rec.categories)) {
                const c = rec.categories[kn];
                const entries = [];
                for (let s = 0; s < c.idBySlot.length; s++) {
                    entries.push({
                        id: c.idBySlot[s],
                        label: c.labels[s],
                        visible: !!c.visible[s],
                        color: [c.paletteRGBA[s * 4], c.paletteRGBA[s * 4 + 1], c.paletteRGBA[s * 4 + 2], c.paletteRGBA[s * 4 + 3]],
                    });
                }
                catInfo[kn] = entries;
            }
            return {
                id: rec.id,
                count: rec.count,
                visible: rec.visible,
                shape: rec.shape,
                colorMode: rec.colorMode,
                opacity: rec.opacity,
                radius: rec.radius,
                sizeScale: rec.sizeScale,
                depthMode: rec.depthMode,
                space: rec.space,
                activeChannel: rec.activeChannel,
                activeCategory: rec.activeCategory,
                filterChannel: rec.filterChannel,
                filterRange: rec.filterRange,
                colormap: rec.colormap,
                reverse: !!rec.reverse,
                vmin: rec.vmin,
                vmax: rec.vmax,
                scalarOpacity: rec.scalarOpacity ? Object.assign({}, rec.scalarOpacity) : null,
                channels: chInfo,
                categories: catInfo,
            };
        },

        async projectPointCloudToSurface(id, channel, opts = {}) {
            const targetSurfId = (opts && opts.surfaceId !== undefined) ? String(opts.surfaceId) : 'default';
            const surf = (this._surfaceLayers && (
                this._surfaceLayers.get(targetSurfId)
                || (opts.surfaceId === undefined && this._surfaceLayers.size === 1 ? this._surfaceLayers.values().next().value : null)
            )) || this._surfaceLayer;
            const rec = this._pointLayers ? this._pointLayers.get(_normSlotKey(id)) : null;
            if (!surf || !surf.enabled || !rec) return null;
            const chName = channel || rec.activeChannel || Object.keys(rec.channels)[0];
            const ch = chName ? rec.channels[chName] : null;
            if (!ch) return null;

            const surfKey = surf.id || 'default';
            const pGen = (surf._projGen = (surf._projGen || 0) + 1);
            surf.projection = {
                cloudId: rec.id,
                channel: chName,
                opts: Object.assign({}, opts),
                vals: null,
                valid: null,
                vmin: typeof opts.vmin === 'number' ? opts.vmin : ch.min,
                vmax: typeof opts.vmax === 'number' ? opts.vmax : ch.max,
            };
            if (opts.colormap) surf.colormap = opts.colormap;
            if (opts.reverse !== undefined) surf.reverse = !!opts.reverse;
            const nextSo = opts.scalarOpacity !== undefined ? opts.scalarOpacity : opts.opacityByScalar;
            if (nextSo !== undefined) {
                const cm = (typeof window !== 'undefined') ? window.py2dmolColormaps : null;
                if (cm && typeof cm.normScalarOpacity === 'function') {
                    surf.scalarOpacity = cm.normScalarOpacity(nextSo, surf.scalarOpacity);
                }
            }
            surf.colorMode = 'scalar';
            surf.vmin = surf.projection.vmin;
            surf.vmax = surf.projection.vmax;

            if (!surf.mesh || !surf.mesh.positions) return null;
            const meshId = surf.mesh._id || surf.mesh.vertexCount;
            const cut = (opts.cutoff > 0) ? opts.cutoff : 6.5;
            const eps = (opts.eps > 0) ? opts.eps : 0.25;
            const pow = (opts.power > 0) ? opts.power : 2;
            const mk = (opts.maxNeighbors > 0) ? (opts.maxNeighbors | 0) : 12;
            const cs = (opts.cellSize > 0) ? opts.cellSize : 4.0;
            const cacheKey = `s:${meshId}:c:${rec.id}:${rec.seq}:${rec.geomVersion}:${cut}:${eps}:${pow}:${mk}:${cs}`;
            const projSpec = {
                cacheKey,
                surfPositions: surf.mesh.positions,
                surfCentre: surf.mesh.centre,
                cloudPositions: rec.positions,
                cloudValues: ch.values,
            };
            const workers = (typeof window !== 'undefined') ? window.py2dmolWorkers : null;
            const mesher = (typeof window !== 'undefined') ? window.py2dmolSurfaceMesher : null;
            let vals = null;
            if (!(opts && opts.sync) && workers && typeof workers.projectToSurfaceAsync === 'function' && workers.isSupported()) {
                const workerProjOpts = Object.assign({}, opts, {
                    cancelKey: 'proj:' + (this.viewerId || 'default') + ':' + surfKey,
                });
                vals = await workers.projectToSurfaceAsync(projSpec, workerProjOpts);
            } else if (mesher && typeof mesher.projectPointsToSurface === 'function') {
                const res = mesher.projectPointsToSurface(surf.mesh.positions, surf.mesh.centre, rec.positions, ch.values, opts);
                vals = res ? res.values : null;
            }
            const curSurf = (this._surfaceLayers && this._surfaceLayers.get(surfKey)) || (surfKey === 'default' ? this._surfaceLayer : null);
            if (this._disposed || curSurf !== surf || pGen !== surf._projGen || !surf.projection) return null;
            if (!vals) return null;
            const valid = new Uint8Array(vals.length);
            for (let i = 0; i < vals.length; i++) valid[i] = Number.isFinite(vals[i]) ? 255 : 0;
            surf.projection.vals = vals;
            surf.projection.valid = valid;
            surf.version = (surf.version || 0) + 1;
            this.render('surface-projection');
            return { values: vals, valid, vmin: surf.vmin, vmax: surf.vmax };
        },

        /**
         * Analytic CPU ray-sphere pick for world-space point clouds (3D-DDA spatial hash).
         * Returns nearest hit along the ray within each depthMode ('front' precedes 'scene').
         * Note: analytical test (does not occlude against structure/surface) and skips space='view' overlays.
         */
        pickPointCloud(xCss, yCss, opts = {}) {
            if (!this._pointLayers || this._pointLayers.size === 0) return null;
            const targetId = opts && opts.cloudId !== undefined ? _normSlotKey(opts.cloudId) : null;
            const minPickPx = (opts && typeof opts.minPickPx === 'number' && Number.isFinite(opts.minPickPx)) ? opts.minPickPx : 3;
            const pickRadScale = (opts && typeof opts.pickRadiusScale === 'number' && Number.isFinite(opts.pickRadiusScale) && opts.pickRadiusScale > 0)
                ? opts.pickRadiusScale : 1.0;
            let maxCloudReach = 0;
            for (const [cid, cloud] of this._pointLayers) {
                if (!cloud.visible || (targetId && cid !== targetId) || cloud.space !== 'world') continue;
                if (!cloud.bounds) cloud.bounds = _computeCloudBounds(cloud.positions, cloud.radii, cloud.radius, cloud.sizeScale);
                const bnd = cloud.bounds;
                if (!Number.isFinite(bnd.minX)) continue;
                const d = Math.hypot(
                    Math.max(Math.abs(bnd.minX), Math.abs(bnd.maxX)),
                    Math.max(Math.abs(bnd.minY), Math.abs(bnd.maxY)),
                    Math.max(Math.abs(bnd.minZ), Math.abs(bnd.maxZ))
                ) + bnd.maxRad * pickRadScale;
                if (d > maxCloudReach) maxCloudReach = d;
            }
            const ray = _unprojectRay(this, Number(xCss), Number(yCss), maxCloudReach * 2 + 100);
            if (!ray) return null;
            const hasClipAccepts = typeof this.clipAccepts === 'function';
            const clipOn = typeof this.clipSlabOn === 'function' ? this.clipSlabOn() : false;
            const clipPlanesOn = typeof this.clipPlanesOn === 'function' ? this.clipPlanesOn() : false;
            const clipNear = this.clipNear, clipFar = this.clipFar;
            const ro = ray.worldOrigin, rd = ray.worldDir, R = ray.R, ctr = ray.center;
            let best = null;
            let bestFront = false;
            let bestExact = false;
            let bestDist = Infinity;

            const recordCandidate = (cid, cloud, pi, fCh, hasFilter, fLo, fHi, vCh, soCut, cat, isFront) => {
                if (hasFilter) {
                    const fv = fCh.values[pi];
                    if (!(fv >= fLo && fv <= fHi)) return;
                }
                if (soCut !== null) {
                    const sv = vCh ? vCh.values[pi] : 0;
                    if (!Number.isFinite(sv) || sv < soCut) return;
                }
                if (cloud.colorMode === 'colors' && cloud.colors && cloud.colors[pi * 4 + 3] <= 1) return;
                if (cat) {
                    const slot = cat.pointSlots[pi] | 0;
                    if (!cat.visible[slot]) return;
                }
                const p3 = pi * 3;
                const px = cloud.positions[p3], py = cloud.positions[p3 + 1], pz = cloud.positions[p3 + 2];
                if (clipPlanesOn && !this.clipPlanesAccept(px, py, pz)) return;
                const dxC = px - ctr.x, dyC = py - ctr.y, dzC = pz - ctr.z;
                const vz = R[2][0] * dxC + R[2][1] * dyC + R[2][2] * dzC;
                if (hasClipAccepts ? !this.clipAccepts(vz) : (clipOn && (vz > clipNear || vz < clipFar))) return;
                if (ray.persp && (ray.fl - vz) <= 0.1) return;
                const pe = ray.persp ? ray.fl / (ray.fl - vz) : 1.0;
                const pr = (cloud.radii ? cloud.radii[pi] : cloud.radius) * cloud.sizeScale * pickRadScale;
                const rPick = Math.max(pr, minPickPx / Math.max(1e-4, ray.sc * pe));
                const tHit = _raySphereHitViewT(ro[0], ro[1], ro[2], rd[0], rd[1], rd[2], px, py, pz, rPick);
                if (tHit < 0) return;
                const tExact = rPick > pr + 1e-6
                    ? _raySphereHitViewT(ro[0], ro[1], ro[2], rd[0], rd[1], rd[2], px, py, pz, pr)
                    : tHit;
                const isExact = tExact >= 0;
                const rankHit = isExact ? tExact : tHit;
                const wins = (isFront && !bestFront)
                    || (isFront === bestFront && ((isExact && !bestExact) || (isExact === bestExact && rankHit < bestDist)));
                if (wins) {
                    bestFront = isFront;
                    bestExact = isExact;
                    bestDist = rankHit;
                    const vals = {};
                    for (const cn of Object.keys(cloud.channels)) vals[cn] = cloud.channels[cn].values[pi];
                    const cats = {};
                    for (const kn of Object.keys(cloud.categories)) {
                        const cTab = cloud.categories[kn];
                        const s = cTab.pointSlots[pi] | 0;
                        cats[kn] = { id: cTab.idBySlot[s], label: cTab.labels[s] };
                    }
                    best = {
                        cloudId: cid,
                        index: pi,
                        point: [px, py, pz],
                        viewZ: vz,
                        distance: rankHit,
                        values: vals,
                        categories: cats,
                    };
                }
            };

            for (const [cid, cloud] of this._pointLayers) {
                if (!cloud.visible || (targetId && cid !== targetId)) continue;
                if (cloud.space !== 'world') continue;
                if (!cloud.bounds) cloud.bounds = _computeCloudBounds(cloud.positions, cloud.radii, cloud.radius, cloud.sizeScale);
                const bnd = cloud.bounds;
                if (!Number.isFinite(bnd.minX)) continue;

                // Worst-case perspective shrink across the cloud AABB so far-side points remain pickable
                let minPe = 1.0;
                if (ray.persp) {
                    let minVz = Infinity;
                    for (let cxB = 0; cxB < 2; cxB++) {
                        const bx = (cxB ? bnd.maxX : bnd.minX) - ctr.x;
                        for (let cyB = 0; cyB < 2; cyB++) {
                            const by = (cyB ? bnd.maxY : bnd.minY) - ctr.y;
                            for (let czB = 0; czB < 2; czB++) {
                                const bz = (czB ? bnd.maxZ : bnd.minZ) - ctr.z;
                                const cornerVz = R[2][0] * bx + R[2][1] * by + R[2][2] * bz;
                                if (cornerVz < minVz) minVz = cornerVz;
                            }
                        }
                    }
                    minPe = Math.max(0.15, Math.min(1.0, ray.fl / Math.max(0.1, ray.fl - minVz)));
                }
                const pxMargin = minPickPx / Math.max(1e-4, ray.sc * minPe);
                const scaledMaxRad = bnd.maxRad * pickRadScale;
                const pad = scaledMaxRad + pxMargin + 1.0;
                const hitRange = _rayAabbInterval(
                    ro[0], ro[1], ro[2], rd[0], rd[1], rd[2],
                    bnd.minX - pad, bnd.minY - pad, bnd.minZ - pad,
                    bnd.maxX + pad, bnd.maxY + pad, bnd.maxZ + pad
                );
                if (!hitRange) continue;

                const fCh = cloud.filterChannel ? cloud.channels[cloud.filterChannel] : null;
                const hasFilter = !!(fCh && Array.isArray(cloud.filterRange) && cloud.filterRange.length >= 2);
                const [fLo, fHi] = hasFilter ? _computeFilterBounds(cloud) : [-1e30, 1e30];
                const soCut = (cloud.colorMode === 'scalar' && cloud.scalarOpacity && cloud.scalarOpacity.discardBelow != null)
                    ? Number(cloud.scalarOpacity.discardBelow) : null;
                const vCh = (soCut !== null && cloud.activeChannel) ? cloud.channels[cloud.activeChannel] : null;
                const cat = cloud.activeCategory ? cloud.categories[cloud.activeCategory] : null;
                const isFront = cloud.depthMode === 'front';

                const grid = _ensureCloudSpatialGrid(cloud);
                if (!grid) {
                    for (let pi = 0; pi < cloud.count; pi++) {
                        recordCandidate(cid, cloud, pi, fCh, hasFilter, fLo, fHi, vCh, soCut, cat, isFront);
                    }
                    continue;
                }
                const h = grid.cellSize;
                const inv = grid.invCell;
                const padCells = Math.max(1, Math.ceil((scaledMaxRad + pxMargin) * inv));
                const tStart = Math.max(0, hitRange[0]);
                const tEnd = hitRange[1];
                const span = Math.max(0, tEnd - tStart);
                const estSteps = Math.min(2000, Math.ceil(span * inv) + 2);
                const stencilSide = 2 * padCells + 1;
                const estLookups = estSteps * stencilSide * stencilSide * stencilSide;

                // When zoomed far out or searching huge point radii, flat linear scan beats cubic DDA Set lookups
                if (padCells > 3 || estLookups > cloud.count * 2) {
                    const nPts = cloud.count;
                    for (let pi = 0; pi < nPts; pi++) {
                        recordCandidate(cid, cloud, pi, fCh, hasFilter, fLo, fHi, vCh, soCut, cat, isFront);
                    }
                    continue;
                }

                const keyOf = grid.keyOf || ((x, y, z) => `${x},${y},${z}`);
                const sx = ro[0] + rd[0] * tStart;
                const sy = ro[1] + rd[1] * tStart;
                const sz = ro[2] + rd[2] * tStart;
                let ix = Math.floor(sx * inv), iy = Math.floor(sy * inv), iz = Math.floor(sz * inv);
                const stepX = rd[0] > 1e-12 ? 1 : (rd[0] < -1e-12 ? -1 : 0);
                const stepY = rd[1] > 1e-12 ? 1 : (rd[1] < -1e-12 ? -1 : 0);
                const stepZ = rd[2] > 1e-12 ? 1 : (rd[2] < -1e-12 ? -1 : 0);
                const tDeltaX = stepX !== 0 ? Math.abs(h / rd[0]) : Infinity;
                const tDeltaY = stepY !== 0 ? Math.abs(h / rd[1]) : Infinity;
                const tDeltaZ = stepZ !== 0 ? Math.abs(h / rd[2]) : Infinity;
                let tNextX = stepX > 0 ? ((ix + 1) * h - sx) / rd[0] : (stepX < 0 ? (ix * h - sx) / rd[0] : Infinity);
                let tNextY = stepY > 0 ? ((iy + 1) * h - sy) / rd[1] : (stepY < 0 ? (iy * h - sy) / rd[1] : Infinity);
                let tNextZ = stepZ > 0 ? ((iz + 1) * h - sz) / rd[2] : (stepZ < 0 ? (iz * h - sz) / rd[2] : Infinity);
                if (!Number.isFinite(tNextX)) tNextX = Infinity;
                if (!Number.isFinite(tNextY)) tNextY = Infinity;
                if (!Number.isFinite(tNextZ)) tNextZ = Infinity;

                const visitedCells = new Set();
                const testedPts = new Set();
                const checkCell = (cx0, cy0, cz0) => {
                    for (let dz = -padCells; dz <= padCells; dz++) {
                        for (let dy = -padCells; dy <= padCells; dy++) {
                            for (let dx = -padCells; dx <= padCells; dx++) {
                                const ck = keyOf(cx0 + dx, cy0 + dy, cz0 + dz);
                                if (visitedCells.has(ck)) continue;
                                visitedCells.add(ck);
                                const list = grid.cells.get(ck);
                                if (!list) continue;
                                for (let m = 0; m < list.length; m++) {
                                    const pi = list[m];
                                    if (testedPts.has(pi)) continue;
                                    testedPts.add(pi);
                                    recordCandidate(cid, cloud, pi, fCh, hasFilter, fLo, fHi, vCh, soCut, cat, isFront);
                                }
                            }
                        }
                    }
                };

                let tCur = 0;
                const maxSteps = Math.min(2000, Math.ceil(span * inv) * 3 + 16);
                for (let step = 0; step < maxSteps && tCur <= span; step++) {
                    checkCell(ix, iy, iz);
                    if (tNextX <= tNextY && tNextX <= tNextZ) {
                        tCur = tNextX; tNextX += tDeltaX; ix += stepX;
                    } else if (tNextY <= tNextZ) {
                        tCur = tNextY; tNextY += tDeltaY; iy += stepY;
                    } else {
                        tCur = tNextZ; tNextZ += tDeltaZ; iz += stepZ;
                    }
                }
            }
            return best;
        },
    },
});
}());
