// ============================================================================
// src/parts/colormaps.js
// ----------------------
// AI Context: SCIENTIFIC COLORMAP LUT REGISTRY & COLOR PARSING
// - Publishes window.py2dmolColormaps with 256-entry RGBA8 lookup tables for
//   built-in perceptual/diverging colormaps plus custom runtime registration.
// - Also exports canonical CSS/tuple color parsers shared by surface,
//   pointcloud, shapes, labels, and paintgl_layers modules.
// ============================================================================
(function () {
'use strict';

function _clamp01(v) {
    if (!Number.isFinite(v)) return 0;
    return v < 0 ? 0 : (v > 1 ? 1 : v);
}

function _clamp255(v) {
    if (!Number.isFinite(v)) return 0;
    const n = Math.round(v);
    return n < 0 ? 0 : (n > 255 ? 255 : n);
}

const NAMED_RGBA255 = {
    transparent: [0, 0, 0, 0],
    black: [0, 0, 0, 255],
    white: [255, 255, 255, 255],
    navy: [0, 0, 128, 255],
    gray: [128, 128, 128, 255],
    grey: [128, 128, 128, 255],
    slate: [100, 116, 139, 255],
    red: [255, 0, 0, 255],
    green: [0, 128, 0, 255],
    blue: [0, 0, 255, 255],
    yellow: [255, 255, 0, 255],
    cyan: [0, 255, 255, 255],
    magenta: [255, 0, 255, 255],
};

/**
 * Parse a CSS hex/rgb/rgba string, [r,g,b(,a)] array (0..1 or 0..255), or
 * {r,g,b(,a)} object into a 4-element integer RGBA array in 0..255.
 */
function parseRgba255(c, fallback) {
    const def = fallback ? [
        _clamp255(fallback[0] ?? 185),
        _clamp255(fallback[1] ?? 195),
        _clamp255(fallback[2] ?? 210),
        _clamp255(fallback[3] ?? 255),
    ] : [185, 195, 210, 255];
    if (c === null || c === undefined) return def;
    if (typeof c === 'object' && !Array.isArray(c) && !ArrayBuffer.isView(c)) {
        if (c.r !== undefined) {
            const r0 = Number(c.r), g0 = Number(c.g), b0 = Number(c.b);
            if (!Number.isFinite(r0) || !Number.isFinite(g0) || !Number.isFinite(b0)) return def;
            const aRaw = c.a !== undefined ? Number(c.a) : 255;
            const aFin = Number.isFinite(aRaw) ? aRaw : 255;
            const s = (r0 <= 1 && g0 <= 1 && b0 <= 1 && (c.a === undefined || aFin <= 1)) ? 255 : 1;
            const a0 = c.a !== undefined ? (aFin <= 1 ? aFin * 255 : aFin) : 255;
            return [_clamp255(r0 * s), _clamp255(g0 * s), _clamp255(b0 * s), _clamp255(a0)];
        }
        return def;
    }
    if (Array.isArray(c) || ArrayBuffer.isView(c)) {
        if (c.length < 3) return def;
        const r0 = Number(c[0]), g0 = Number(c[1]), b0 = Number(c[2]);
        const s = (r0 <= 1 && g0 <= 1 && b0 <= 1 && (c.length < 4 || Number(c[3]) <= 1)) ? 255 : 1;
        const a0 = c.length >= 4 ? (Number(c[3]) <= 1 ? Number(c[3]) * 255 : Number(c[3])) : 255;
        if (!Number.isFinite(r0) || !Number.isFinite(g0) || !Number.isFinite(b0)) return def;
        return [_clamp255(r0 * s), _clamp255(g0 * s), _clamp255(b0 * s), _clamp255(Number.isFinite(a0) ? a0 : 255)];
    }
    if (typeof c === 'string') {
        const s = c.trim().toLowerCase();
        const named = NAMED_RGBA255[s];
        if (named) return named.slice();
        const m = s.match(/^rgba?\(\s*([\d.]+)\s*,\s*([\d.]+)\s*,\s*([\d.]+)(?:\s*,\s*([\d.]+))?\s*\)$/);
        if (m) {
            const a = m[4] !== undefined ? (parseFloat(m[4]) <= 1 ? parseFloat(m[4]) * 255 : parseFloat(m[4])) : 255;
            return [_clamp255(+m[1]), _clamp255(+m[2]), _clamp255(+m[3]), _clamp255(a)];
        }
        const hx3 = s.match(/^#([0-9a-f]{3})$/i);
        if (hx3) {
            const h = hx3[1];
            return [parseInt(h[0] + h[0], 16), parseInt(h[1] + h[1], 16), parseInt(h[2] + h[2], 16), 255];
        }
        const hx = s.match(/^#([0-9a-f]{6})([0-9a-f]{2})?$/i);
        if (hx) {
            const n = parseInt(hx[1], 16);
            const a = hx[2] !== undefined ? parseInt(hx[2], 16) : 255;
            return [(n >> 16) & 255, (n >> 8) & 255, n & 255, a];
        }
    }
    return def;
}

function parseRgb01(c, fallback) {
    const fb = fallback ? [
        _clamp255((fallback[0] ?? 0.76) * 255),
        _clamp255((fallback[1] ?? 0.80) * 255),
        _clamp255((fallback[2] ?? 0.86) * 255),
        255,
    ] : [194, 204, 219, 255];
    const rgba = parseRgba255(c, fb);
    return [rgba[0] / 255, rgba[1] / 255, rgba[2] / 255];
}

function _buildLutFromStops(stops) {
    // stops: normalized sorted [[t, [r,g,b,a]], ...] with values in 0..255
    const lut = new Uint8Array(256 * 4);
    let hasAlpha = false;
    const m = stops.length;
    if (m === 0) {
        for (let i = 0; i < 256; i++) {
            lut[i * 4] = i; lut[i * 4 + 1] = i; lut[i * 4 + 2] = i; lut[i * 4 + 3] = 255;
        }
        return { lut, hasAlpha: false };
    }
    let seg = 0;
    for (let i = 0; i < 256; i++) {
        const t = i / 255;
        while (seg + 1 < m - 1 && t > stops[seg + 1][0]) seg++;
        const s0 = stops[seg];
        const s1 = stops[Math.min(m - 1, seg + 1)];
        const dt = s1[0] - s0[0];
        const u = dt > 1e-6 ? _clamp01((t - s0[0]) / dt) : 0;
        const c0 = s0[1], c1 = s1[1];
        const r = _clamp255(c0[0] + (c1[0] - c0[0]) * u);
        const g = _clamp255(c0[1] + (c1[1] - c0[1]) * u);
        const b = _clamp255(c0[2] + (c1[2] - c0[2]) * u);
        const a = _clamp255(c0[3] + (c1[3] - c0[3]) * u);
        if (a < 255) hasAlpha = true;
        lut[i * 4] = r;
        lut[i * 4 + 1] = g;
        lut[i * 4 + 2] = b;
        lut[i * 4 + 3] = a;
    }
    return { lut, hasAlpha };
}

function _compileSpec(spec) {
    if ((spec instanceof Uint8Array || (typeof Uint8ClampedArray !== 'undefined' && spec instanceof Uint8ClampedArray)) && spec.length >= 256 * 4) {
        const lut = new Uint8Array(spec.subarray(0, 256 * 4));
        let hasAlpha = false;
        for (let i = 0; i < 256; i++) if (lut[i * 4 + 3] < 255) { hasAlpha = true; break; }
        return { lut, hasAlpha };
    }
    if (typeof spec === 'function') {
        const lut = new Uint8Array(256 * 4);
        let hasAlpha = false;
        for (let i = 0; i < 256; i++) {
            const c = parseRgba255(spec(i / 255), [255, 255, 255, 255]);
            if (c[3] < 255) hasAlpha = true;
            lut[i * 4] = c[0]; lut[i * 4 + 1] = c[1]; lut[i * 4 + 2] = c[2]; lut[i * 4 + 3] = c[3];
        }
        return { lut, hasAlpha };
    }
    if (Array.isArray(spec) && spec.length > 0) {
        const first = spec[0];
        const isPair = Array.isArray(first) && first.length === 2 && typeof first[0] === 'number';
        const stops = [];
        if (isPair) {
            for (let i = 0; i < spec.length; i++) {
                const rawT = Number(spec[i][0]);
                if (!Number.isFinite(rawT)) continue;
                stops.push([_clamp01(rawT), parseRgba255(spec[i][1])]);
            }
            if (!stops.length) throw new TypeError('py2Dmol.registerColormap: stop array must contain finite positions');
            stops.sort((a, b) => a[0] - b[0]);
        } else if (spec.length === 1) {
            const c = parseRgba255(spec[0]);
            stops.push([0, c], [1, c]);
        } else {
            const denom = spec.length - 1;
            for (let i = 0; i < spec.length; i++) {
                stops.push([i / denom, parseRgba255(spec[i])]);
            }
        }
        return _buildLutFromStops(stops);
    }
    throw new TypeError('py2Dmol.registerColormap: spec must be a color array, [t, color] pairs, function, or 1024-byte Uint8Array');
}

const _registry = new Map();
const _lowerIndex = new Map();
let _registryVersion = 1;

function registerColormap(name, spec) {
    if (typeof name !== 'string' || !name.trim()) {
        throw new TypeError('py2Dmol.registerColormap: name must be a non-empty string');
    }
    const cleanName = name.trim();
    const { lut, hasAlpha } = _compileSpec(spec);
    const prev = _registry.get(cleanName);
    const version = (prev ? prev.version : 0) + 1;
    const entry = { name: cleanName, lut, hasAlpha, version };
    _registry.set(cleanName, entry);
    _lowerIndex.set(cleanName.toLowerCase(), cleanName);
    _registryVersion++;
    return { name: cleanName, version, hasAlpha };
}

function resolveColormap(name, reverse) {
    let key = (typeof name === 'string' && name.trim()) ? name.trim() : 'viridis';
    let rev = !!reverse;
    const findKey = (k) => (_registry.has(k) ? k : _lowerIndex.get(k.toLowerCase()) || null);
    let found = findKey(key);
    if (!found && key.toLowerCase().endsWith('_r')) {
        const base = findKey(key.slice(0, -2));
        if (base) {
            found = base;
            rev = !rev;
        }
    }
    const entry = (found && _registry.get(found)) || _registry.get('viridis');
    return {
        name: entry.name,
        lut: entry.lut,
        hasAlpha: entry.hasAlpha,
        version: entry.version,
        reversed: rev,
    };
}

function getColormap(name) {
    const r = resolveColormap(name, false);
    const outLut = new Uint8Array(r.lut.length);
    if (r.reversed) {
        for (let i = 0; i < 256; i++) {
            const s = (255 - i) * 4, d = i * 4;
            outLut[d] = r.lut[s];
            outLut[d + 1] = r.lut[s + 1];
            outLut[d + 2] = r.lut[s + 2];
            outLut[d + 3] = r.lut[s + 3];
        }
    } else {
        outLut.set(r.lut);
    }
    return {
        name: r.name,
        version: r.version,
        hasAlpha: r.hasAlpha,
        reversed: r.reversed,
        lut: outLut,
    };
}

function listColormaps() {
    return Array.from(_registry.keys());
}

function sampleColormapRgba(name, t, reverse) {
    const r = resolveColormap(name, reverse);
    let x = _clamp01(Number.isFinite(t) ? t : 0);
    if (r.reversed) x = 1 - x;
    const f = x * 255;
    const i0 = Math.min(254, Math.max(0, Math.floor(f)));
    const i1 = i0 + 1;
    const u = f - i0;
    const lut = r.lut;
    return [
        Math.round(lut[i0 * 4] + (lut[i1 * 4] - lut[i0 * 4]) * u),
        Math.round(lut[i0 * 4 + 1] + (lut[i1 * 4 + 1] - lut[i0 * 4 + 1]) * u),
        Math.round(lut[i0 * 4 + 2] + (lut[i1 * 4 + 2] - lut[i0 * 4 + 2]) * u),
        Math.round(lut[i0 * 4 + 3] + (lut[i1 * 4 + 3] - lut[i0 * 4 + 3]) * u),
    ];
}

// Legacy 5 built-ins matching original COLORMAP_GLSL bit-for-bit within uint8 quantization
registerColormap('viridis', [
    [0.0, [0.267, 0.005, 0.329]],
    [0.333, [0.190, 0.407, 0.556]],
    [0.667, [0.208, 0.718, 0.472]],
    [1.0, [0.993, 0.906, 0.144]],
]);
registerColormap('coolwarm', [
    [0.0, [0.23, 0.30, 0.75]],
    [0.5, [0.86, 0.86, 0.86]],
    [1.0, [0.71, 0.02, 0.15]],
]);
registerColormap('rwb', [
    [0.0, [0.13, 0.34, 0.82]],
    [0.5, [0.95, 0.95, 0.96]],
    [1.0, [0.82, 0.14, 0.16]],
]);
registerColormap('turbo', [
    [0.0, [0.19, 0.07, 0.23]],
    [0.25, [0.16, 0.48, 0.92]],
    [0.5, [0.18, 0.82, 0.55]],
    [0.75, [0.96, 0.78, 0.15]],
    [1.0, [0.82, 0.16, 0.10]],
]);
registerColormap('reds', [
    [0.0, [0.95, 0.92, 0.88]],
    [1.0, [0.82, 0.10, 0.14]],
]);

// Curated scientific & chemistry palettes (standard electrostatics rdbu: negative=red -> neutral -> positive=blue)
registerColormap('rdbu', [
    [0.0, '#b2182b'],
    [0.25, '#ef8a62'],
    [0.5, '#f7f7f7'],
    [0.75, '#67a9cf'],
    [1.0, '#2166ac'],
]);
registerColormap('bwr', [
    [0.0, '#1d4ed8'],
    [0.5, '#f8fafc'],
    [1.0, '#dc2626'],
]);
registerColormap('puor', [
    [0.0, '#7f3b08'],
    [0.25, '#e08214'],
    [0.5, '#f7f7f7'],
    [0.75, '#8073ac'],
    [1.0, '#2d004b'],
]);
registerColormap('ylorrd', [
    [0.0, '#ffffcc'],
    [0.25, '#fed976'],
    [0.5, '#fd8d3c'],
    [0.75, '#e31a1c'],
    [1.0, '#800026'],
]);
registerColormap('plasma', [
    [0.0, '#0d0887'],
    [0.25, '#7e03a8'],
    [0.5, '#cc4778'],
    [0.75, '#f89540'],
    [1.0, '#f0f921'],
]);
registerColormap('magma', [
    [0.0, '#000004'],
    [0.25, '#51127c'],
    [0.5, '#b73779'],
    [0.75, '#fc8961'],
    [1.0, '#fcfdbf'],
]);
registerColormap('cividis', [
    [0.0, '#00224e'],
    [0.25, '#3b496c'],
    [0.5, '#7c7b78'],
    [0.75, '#bbaf71'],
    [1.0, '#fee838'],
]);
registerColormap('blues', [
    [0.0, '#eff6ff'],
    [0.5, '#60a5fa'],
    [1.0, '#1e3a8a'],
]);
registerColormap('greens', [
    [0.0, '#f0fdf4'],
    [0.5, '#34d399'],
    [1.0, '#065f46'],
]);
registerColormap('teal', [
    [0.0, '#e6f4f1'],
    [0.5, '#2a9d8f'],
    [1.0, '#0f4c5c'],
]);

function resolveSlotArgs(idOrSpec, maybeSpec) {
    if (typeof idOrSpec === 'string') {
        return { id: idOrSpec.trim() || 'default', opts: maybeSpec };
    }
    return { id: 'default', opts: idOrSpec };
}

function normScalarOpacity(raw, prevVal) {
    if (raw === undefined) return prevVal ? Object.assign({}, prevVal) : null;
    if (raw === null || raw === false) return null;
    if (raw === true) {
        return { min: 0.05, max: 1.0, vmin: null, vmax: null, power: 1.0, discardBelow: null, reverse: false };
    }
    if (Array.isArray(raw)) {
        return {
            min: _clamp01(Number(raw[0] ?? 0)),
            max: _clamp01(Number(raw[1] ?? 1)),
            vmin: null,
            vmax: null,
            power: 1.0,
            discardBelow: null,
            reverse: false,
        };
    }
    if (typeof raw === 'object') {
        const base = (prevVal && typeof prevVal === 'object')
            ? prevVal
            : { min: 0.0, max: 1.0, vmin: null, vmax: null, power: 1.0, discardBelow: null, reverse: false };
        const min = (raw.min !== undefined) ? (Number.isFinite(Number(raw.min)) ? _clamp01(Number(raw.min)) : base.min) : base.min;
        const max = (raw.max !== undefined) ? (Number.isFinite(Number(raw.max)) ? _clamp01(Number(raw.max)) : base.max) : base.max;
        const vmin = (raw.vmin === null || raw.vmin === false) ? null
            : (typeof raw.vmin === 'number' && Number.isFinite(raw.vmin) ? raw.vmin : base.vmin);
        const vmax = (raw.vmax === null || raw.vmax === false) ? null
            : (typeof raw.vmax === 'number' && Number.isFinite(raw.vmax) ? raw.vmax : base.vmax);
        const power = (typeof raw.power === 'number' && Number.isFinite(raw.power) && raw.power > 0) ? raw.power : base.power;
        const discardBelow = (raw.discardBelow === null || raw.discardBelow === false) ? null
            : (typeof raw.discardBelow === 'number' && Number.isFinite(raw.discardBelow) ? raw.discardBelow : base.discardBelow);
        const reverse = (raw.reverse !== undefined) ? !!raw.reverse : !!base.reverse;
        return { min, max, vmin, vmax, power, discardBelow, reverse };
    }
    return null;
}

function parseVec3(raw, idx) {
    if (!raw) return null;
    if (typeof idx === 'number' && (ArrayBuffer.isView(raw) || (Array.isArray(raw) && typeof raw[0] === 'number'))) {
        const o = idx * 3;
        const x = Number(raw[o]), y = Number(raw[o + 1]), z = Number(raw[o + 2]);
        return (Number.isFinite(x) && Number.isFinite(y) && Number.isFinite(z)) ? [x, y, z] : null;
    }
    if (Array.isArray(raw) || ArrayBuffer.isView(raw)) {
        const p = (typeof idx === 'number' && !ArrayBuffer.isView(raw)) ? raw[idx] : raw;
        if (!p) return null;
        const isSeq = Array.isArray(p) || ArrayBuffer.isView(p);
        const x = isSeq ? Number(p[0]) : Number(p.x);
        const y = isSeq ? Number(p[1]) : Number(p.y);
        const z = isSeq ? Number(p[2]) : Number(p.z);
        return (Number.isFinite(x) && Number.isFinite(y) && Number.isFinite(z)) ? [x, y, z] : null;
    }
    if (typeof raw === 'object' && raw.x !== undefined) {
        const x = Number(raw.x), y = Number(raw.y), z = Number(raw.z);
        return (Number.isFinite(x) && Number.isFinite(y) && Number.isFinite(z)) ? [x, y, z] : null;
    }
    return null;
}

function normCategoryMap(obj) {
    if (!obj || typeof obj !== 'object') return {};
    return Object.assign({}, obj);
}

if (typeof window !== 'undefined') {
    window.py2dmolColormaps = {
        registerColormap,
        resolveColormap,
        getColormap,
        listColormaps,
        sampleColormapRgba,
        parseRgba255,
        parseRgb01,
        parseVec3,
        normCategoryMap,
        clamp01: _clamp01,
        resolveSlotArgs,
        normScalarOpacity,
        getVersion: () => _registryVersion,
    };
}
}());
