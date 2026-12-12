// ============================================================================
// src/parts/surface.js
// --------------------
// AI Context: GAUSSIAN & ISOSURFACE MOLECULAR SURFACE STATE, SLOTS & DISPATCH
// - Registers setSurface, setIsosurface, updateSurfaceStyle,
//   setSurfaceCategoryState, removeSurface, clearSurface, getSurface,
//   getSurfaces, surfaceMeshCacheStats, and configureSurfaceMeshCache on
//   Pseudo3DRenderer.prototype via window.py2dmolMolParts.
// - Unified SurfaceMeshCache (window.py2dmolSurfaceCache) owns both pending and
//   finished surface meshes behind one API with per-(viewer, slot) leases,
//   deterministic byte tracking, and a configurable byte cap (default 64 MiB).
// - Canonical mesher-input extraction and 128-bit digest + equality checking
//   ensure reuse is strictly a property of the mesher input.
// - Gaussian molecular surface preset/meshing and adaptive scaling lineage
//   adapted from molart (https://github.com/martin-steinegger/molart,
//   src/geometry/surface.ts, MIT License) by Martin Steinegger.
// ============================================================================
(function () {
'use strict';

const SURFACE_PRESETS = {
    coarse: { sigma: 2.3, iso: 0.9, spacing: 1.45, softProbe: false },
    standard: { sigma: 1.9, iso: 1.0, spacing: 1.1, softProbe: false },
    detailed: { sigma: 1.55, iso: 1.05, spacing: 0.85, softProbe: false },
    sas: { sigma: 2.05, iso: 0.72, spacing: 1.0, softProbe: true },
};

// Sized well above P2Rank showcase (~10 meshes, ~7-10 MB) and UniWeave's largest gallery
// so page revisits do not thrash while keeping retained typed-array bytes strictly bounded.
const DEFAULT_SURFACE_CACHE_MAX_BYTES = 64 * 1024 * 1024;
const DEFAULT_SURFACE_CACHE_MAX_ENTRIES = 64;
const MAX_EXACT_GAUSSIAN_SNAPSHOT_BYTES = 8 * 1024 * 1024;
const MAX_EXACT_ISO_SNAPSHOT_BYTES = 1 * 1024 * 1024;

let _nextMeshId = 1;

function _mesher() {
    return (typeof window !== 'undefined') ? window.py2dmolSurfaceMesher : null;
}

function _cmapHelper() {
    return (typeof window !== 'undefined') ? window.py2dmolColormaps : null;
}

function _clamp01(v) {
    const cm = _cmapHelper();
    return (cm && typeof cm.clamp01 === 'function') ? cm.clamp01(v) : (v < 0 ? 0 : (v > 1 ? 1 : v));
}

function _parseColor3(c, fallback) {
    const cm = _cmapHelper();
    if (cm && typeof cm.parseRgb01 === 'function') {
        return cm.parseRgb01(c, fallback);
    }
    if (Array.isArray(c) && c.length >= 3) {
        const s = (c[0] > 1 || c[1] > 1 || c[2] > 1) ? (1 / 255) : 1;
        return [_clamp01(Number(c[0]) * s), _clamp01(Number(c[1]) * s), _clamp01(Number(c[2]) * s)];
    }
    if (typeof c === 'string') {
        const m = c.trim().match(/^#?([0-9a-f]{6})$/i);
        if (m) {
            const n = parseInt(m[1], 16);
            return [((n >> 16) & 255) / 255, ((n >> 8) & 255) / 255, (n & 255) / 255];
        }
    }
    return fallback ? fallback.slice() : [0.76, 0.80, 0.86];
}

function _resolveSlotArgs(idOrOpts, maybeOpts) {
    const cm = _cmapHelper();
    if (cm && typeof cm.resolveSlotArgs === 'function') return cm.resolveSlotArgs(idOrOpts, maybeOpts);
    return typeof idOrOpts === 'string'
        ? { id: idOrOpts.trim() || 'default', opts: maybeOpts }
        : { id: 'default', opts: idOrOpts };
}

function _syncLegacySurfaceRef(renderer) {
    if (!renderer) return;
    if (!renderer._surfaceLayers || renderer._surfaceLayers.size === 0) {
        renderer._surfaceLayer = null;
        return;
    }
    renderer._surfaceLayer = renderer._surfaceLayers.get('default')
        || renderer._surfaceLayers.values().next().value
        || null;
}

function _ensureSurfaceSlots(renderer) {
    if (!renderer._surfaceLayers) renderer._surfaceLayers = new Map();
    if (!renderer._surfaceBuildGens) renderer._surfaceBuildGens = new Map();
    if (!renderer._surfaceInFlightGens) renderer._surfaceInFlightGens = new Map();
    return renderer._surfaceLayers;
}

function _normScalarOpacity(raw, prevVal) {
    const cm = _cmapHelper();
    if (cm && typeof cm.normScalarOpacity === 'function') return cm.normScalarOpacity(raw, prevVal);
    if (raw === undefined) return prevVal ? Object.assign({}, prevVal) : null;
    if (raw === null || raw === false) return null;
    if (typeof raw === 'object' && !Array.isArray(raw)) {
        return {
            min: typeof raw.min === 'number' ? _clamp01(raw.min) : 0.0,
            max: typeof raw.max === 'number' ? _clamp01(raw.max) : 1.0,
            vmin: typeof raw.vmin === 'number' ? raw.vmin : null,
            vmax: typeof raw.vmax === 'number' ? raw.vmax : null,
            power: typeof raw.power === 'number' && raw.power > 0 ? raw.power : 1.0,
            discardBelow: typeof raw.discardBelow === 'number' ? raw.discardBelow : null,
            reverse: !!raw.reverse,
        };
    }
    return null;
}

function _cloneNumMap(obj) {
    const cm = _cmapHelper();
    if (cm && typeof cm.normCategoryMap === 'function') return cm.normCategoryMap(obj);
    if (!obj || typeof obj !== 'object') return {};
    return Object.assign({}, obj);
}

function _cloneTransformSpec(raw) {
    const m = _mesher();
    if (m && typeof m.normalizeTransform === 'function') return m.normalizeTransform(raw);
    return raw || null;
}

function _normIsoSpec(o, prevSpec) {
    const src = o.field || o.grid || o;
    const base = prevSpec ? Object.assign({}, prevSpec) : {
        cloudId: null,
        channel: null,
        points: null,
        values: null,
        dims: null,
        origin: null,
        spacing: null,
        transform: null,
        iso: 0.25,
        sign: null,
        smoothPasses: null,
        splatRadius: null,
        posOwner: 1,
        negOwner: 2,
        maxPoints: 1400000,
    };
    if (o.cloudId !== undefined) {
        base.cloudId = o.cloudId ? String(o.cloudId) : null;
        if (base.cloudId && src.points === undefined && src.dims === undefined && src.values === undefined) {
            base.points = null; base.values = null; base.dims = null;
        }
    }
    if (o.channel !== undefined) base.channel = o.channel ? String(o.channel) : null;
    if (src.points !== undefined) {
        base.points = src.points;
        if (src.dims === undefined && o.cloudId === undefined) { base.dims = null; base.cloudId = null; base.channel = null; }
    }
    if (src.values !== undefined) base.values = src.values;
    if (src.dims !== undefined) {
        base.dims = (Array.isArray(src.dims) || ArrayBuffer.isView(src.dims)) ? Array.from(src.dims).slice(0, 3) : null;
        if (src.points === undefined && o.cloudId === undefined) { base.points = null; base.cloudId = null; base.channel = null; }
    }
    if (src.origin !== undefined || o.origin !== undefined) {
        const rawOrg = src.origin !== undefined ? src.origin : o.origin;
        base.origin = (Array.isArray(rawOrg) || ArrayBuffer.isView(rawOrg)) ? Array.from(rawOrg).slice(0, 3) : null;
    }
    if (src.spacing !== undefined || o.spacing !== undefined) {
        const rawSp = src.spacing !== undefined ? src.spacing : o.spacing;
        base.spacing = rawSp === null ? null : (Array.isArray(rawSp) || ArrayBuffer.isView(rawSp) ? Array.from(rawSp).slice(0, 3) : rawSp);
    }
    if (src.transform !== undefined || o.transform !== undefined || src.gridTransform !== undefined || o.gridTransform !== undefined) {
        const rawXf = src.transform !== undefined ? src.transform
            : (o.transform !== undefined ? o.transform
                : (src.gridTransform !== undefined ? src.gridTransform : o.gridTransform));
        base.transform = _cloneTransformSpec(rawXf);
    }
    if (o.iso !== undefined && Number.isFinite(Number(o.iso))) base.iso = Number(o.iso);
    else if (src.iso !== undefined && Number.isFinite(Number(src.iso))) base.iso = Number(src.iso);
    if (o.sign === null || src.sign === null) base.sign = null;
    else if (typeof (o.sign || src.sign) === 'string') base.sign = String(o.sign || src.sign).toLowerCase();
    if (o.smoothPasses === null || src.smoothPasses === null) {
        base.smoothPasses = null;
    } else if (o.smoothPasses !== undefined || src.smoothPasses !== undefined) {
        base.smoothPasses = (o.smoothPasses ?? src.smoothPasses) | 0;
    }
    if (o.splatRadius === null || src.splatRadius === null) {
        base.splatRadius = null;
    } else if (o.splatRadius !== undefined || src.splatRadius !== undefined) {
        const sr = Number(o.splatRadius ?? src.splatRadius);
        if (Number.isFinite(sr) && sr > 0) base.splatRadius = sr;
    }
    if (typeof (o.posOwner ?? src.posOwner) === 'number') base.posOwner = (o.posOwner ?? src.posOwner) | 0;
    if (typeof (o.negOwner ?? src.negOwner) === 'number') base.negOwner = (o.negOwner ?? src.negOwner) | 0;
    if (typeof (o.maxPoints ?? src.maxPoints) === 'number') {
        const mp = Number(o.maxPoints ?? src.maxPoints);
        if (Number.isFinite(mp)) base.maxPoints = mp <= 0 ? 0 : Math.min(20000000, Math.max(4096, Math.floor(mp)));
    }
    return base;
}

function _normSurfaceStyle(raw, prev, slotId) {
    const base = prev || {
        id: slotId || 'default',
        enabled: true,
        source: 'atoms',
        order: 0,
        opacity: 0.72,
        style: 'shaded',
        colorMode: 'residue',
        solidColor: [0.76, 0.80, 0.86],
        palette: null,
        paletteVersion: 0,
        categoryVisible: {},
        categoryOpacity: {},
        colormap: 'viridis',
        reverse: false,
        vmin: 0,
        vmax: 1,
        scalarOpacity: null,
        clipCap: 'planar',
        clipCapColor: null,
        wireframeAlpha: null,
        hideCartoon: false,
        preset: 'standard',
        sigma: 1.9,
        iso: 1.0,
        spacing: 1.1,
        softProbe: false,
        adaptSmall: true,
        caOnly: false,
        maxPoints: 800000,
        excludeLigands: true,
        includeShortPeptides: false,
        chains: null,
        atomSource: 'auto',
        explicitAtoms: null,
        isoSpec: null,
        projection: null,
        mesh: null,
        meshKey: '',
        pendingMeshKey: '',
        building: false,
        version: 1,
    };
    const o = raw || {};
    if (prev && o === prev) {
        return Object.assign({}, prev, {
            categoryVisible: _cloneNumMap(prev.categoryVisible),
            categoryOpacity: _cloneNumMap(prev.categoryOpacity),
            projection: prev.projection ? Object.assign({}, prev.projection) : null,
            building: false,
            pendingMeshKey: '',
        });
    }
    const out = Object.assign({}, base);
    out.id = slotId || out.id || 'default';
    out.categoryVisible = _cloneNumMap(base.categoryVisible);
    out.categoryOpacity = _cloneNumMap(base.categoryOpacity);
    out.projection = base.projection ? Object.assign({}, base.projection) : null;
    out.pendingMeshKey = '';

    const hasIsoSpec = o.source === 'isosurface' || o.field !== undefined || o.grid !== undefined
        || o.points !== undefined || o.dims !== undefined || o.cloudId !== undefined
        || o.origin !== undefined || o.transform !== undefined || o.gridTransform !== undefined;
    const hasAtomSpec = o.preset !== undefined || o.atoms !== undefined || o.atomSource !== undefined
        || o.chains !== undefined || o.sigma !== undefined;
    if (hasIsoSpec) out.source = 'isosurface';
    else if (typeof o.source === 'string') out.source = o.source;
    else if (prev && prev.source === 'isosurface' && hasAtomSpec) out.source = 'atoms';
    if (prev && prev.source !== out.source && (!o || o.projection === undefined)) {
        out.projection = null;
    }

    if (o.enabled !== undefined) out.enabled = !!o.enabled;
    if (typeof o.order === 'number' && Number.isFinite(o.order)) out.order = o.order;
    if (typeof o.opacity === 'number' && Number.isFinite(o.opacity)) out.opacity = _clamp01(o.opacity);
    if (typeof o.style === 'string') {
        out.style = o.style === 'glass' ? 'fresnel' : o.style;
    }
    if (typeof o.colorMode === 'string') out.colorMode = o.colorMode;
    if (o.solidColor !== undefined) out.solidColor = _parseColor3(o.solidColor, out.solidColor);
    if (o.palette !== undefined) {
        out.palette = o.palette == null
            ? null
            : (Array.isArray(o.palette) ? o.palette.slice() : Object.assign({}, o.palette));
        out.paletteVersion = ((prev && prev.paletteVersion) || 0) + 1;
        if (o.colorMode === undefined && out.palette != null) out.colorMode = 'palette';
    }
    if (o.categoryVisible && typeof o.categoryVisible === 'object') {
        for (const k of Object.keys(o.categoryVisible)) out.categoryVisible[k] = o.categoryVisible[k] !== false;
        out.paletteVersion = (out.paletteVersion || 0) + 1;
    }
    if (o.categoryOpacity && typeof o.categoryOpacity === 'object') {
        for (const k of Object.keys(o.categoryOpacity)) {
            const ov = Number(o.categoryOpacity[k]);
            if (Number.isFinite(ov)) out.categoryOpacity[k] = _clamp01(ov);
        }
        out.paletteVersion = (out.paletteVersion || 0) + 1;
    }
    if (typeof o.colormap === 'string') out.colormap = o.colormap;
    if (o.reverse !== undefined) out.reverse = !!o.reverse;
    if (typeof o.vmin === 'number' && Number.isFinite(o.vmin)) out.vmin = o.vmin;
    if (typeof o.vmax === 'number' && Number.isFinite(o.vmax)) out.vmax = o.vmax;
    const nextSo = o.scalarOpacity !== undefined ? o.scalarOpacity : o.opacityByScalar;
    if (nextSo !== undefined) out.scalarOpacity = _normScalarOpacity(nextSo, base.scalarOpacity);
    if (o.clipCap !== undefined) {
        out.clipCap = (o.clipCap === false || o.clipCap === 'none') ? false
            : (o.clipCap === 'interior' ? 'interior' : 'planar');
    }
    if (o.clipCapColor !== undefined) {
        out.clipCapColor = o.clipCapColor == null ? null : _parseColor3(o.clipCapColor, out.solidColor);
    }
    if (o.wireframeAlpha === null) out.wireframeAlpha = null;
    else if (typeof o.wireframeAlpha === 'number' && Number.isFinite(o.wireframeAlpha)) {
        out.wireframeAlpha = _clamp01(o.wireframeAlpha);
    }
    if (o.hideCartoon !== undefined) out.hideCartoon = !!o.hideCartoon;

    if (out.source === 'isosurface') {
        if (!prev || prev.source !== 'isosurface') out.projection = null;
        out.isoSpec = _normIsoSpec(o, prev && prev.isoSpec);
        out.building = false;
        return out;
    }

    if (typeof o.preset === 'string' && SURFACE_PRESETS[o.preset]) {
        const p = SURFACE_PRESETS[o.preset];
        out.preset = o.preset;
        out.sigma = p.sigma;
        out.iso = p.iso;
        out.spacing = p.spacing;
        out.softProbe = p.softProbe;
    }
    if (typeof o.sigma === 'number' && Number.isFinite(o.sigma) && o.sigma > 0.4) out.sigma = o.sigma;
    if (typeof o.iso === 'number' && Number.isFinite(o.iso) && o.iso > 0.05) out.iso = o.iso;
    if (typeof o.spacing === 'number' && Number.isFinite(o.spacing) && o.spacing > 0.25) out.spacing = o.spacing;
    if (o.softProbe !== undefined) out.softProbe = !!o.softProbe;
    if (o.adaptSmall !== undefined) out.adaptSmall = !!o.adaptSmall;
    if (o.caOnly !== undefined) out.caOnly = !!o.caOnly;
    if (typeof o.maxPoints === 'number' && Number.isFinite(o.maxPoints)) {
        out.maxPoints = o.maxPoints <= 0 ? 0 : Math.min(20000000, Math.max(4096, Math.floor(o.maxPoints)));
    }
    if (o.excludeLigands !== undefined) out.excludeLigands = o.excludeLigands;
    if (o.includeShortPeptides !== undefined) out.includeShortPeptides = !!o.includeShortPeptides;
    const isExplicit = o.atomSource === 'explicit' || (o.atoms && !o.atomSource);
    const explicitChainLabels = o.atomChains || (
        isExplicit && o.atoms && (Array.isArray(o.chains) || ArrayBuffer.isView(o.chains))
            ? o.chains : null
    );
    if (o.chains !== undefined && explicitChainLabels !== o.chains) {
        out.chains = Array.isArray(o.chains) && o.chains.length ? o.chains.map(String) : null;
    }
    if (typeof o.atomSource === 'string') out.atomSource = o.atomSource;
    if (o.atomSource === 'explicit' && o.atoms) {
        out.explicitAtoms = _normalizeExplicitAtoms(o.atoms, o.owners, explicitChainLabels);
    } else if (o.atoms && !o.atomSource) {
        out.atomSource = 'explicit';
        out.explicitAtoms = _normalizeExplicitAtoms(o.atoms, o.owners, explicitChainLabels);
    }
    out.building = false;
    return out;
}

function _normalizeExplicitAtoms(atoms, owners, chains) {
    if (!atoms) return null;
    let coords;
    if (atoms.coords && (atoms.coords instanceof Float32Array || ArrayBuffer.isView(atoms.coords))) {
        const n = (atoms.coords.length / 3) | 0;
        const ownSrc = atoms.owners || owners;
        const ownArr = new Int32Array(n);
        if (ownSrc && ownSrc.length >= n) ownArr.set(ownSrc.subarray ? ownSrc.subarray(0, n) : ownSrc.slice(0, n));
        else ownArr.fill(-1);
        let chDict;
        let chArr;
        if (atoms.chains && Array.isArray(atoms.chainNames) && atoms.chainNames.length) {
            chDict = atoms.chainNames.slice();
            chArr = chDict.length > 65535 ? new Uint32Array(atoms.chains) : new Uint16Array(atoms.chains);
        } else if ((atoms.chains && atoms.chains.length >= n) || (chains && chains.length >= n)) {
            const chSrc = (atoms.chains && atoms.chains.length >= n) ? atoms.chains : chains;
            chDict = [];
            const chMap = new Map();
            const rawCids = new Uint32Array(n);
            for (let i = 0; i < n; i++) {
                const k = String(chSrc[i] ?? 'A');
                let cid = chMap.get(k);
                if (cid === undefined) { cid = chDict.length; chDict.push(k); chMap.set(k, cid); }
                rawCids[i] = cid;
            }
            chArr = chDict.length > 65535 ? rawCids : new Uint16Array(rawCids);
        } else {
            chDict = ['A'];
            chArr = new Uint16Array(n);
        }
        return {
            coords: new Float32Array(atoms.coords),
            owners: ownArr,
            chains: chArr,
            chainNames: chDict,
            caOnly: !!atoms.caOnly,
            nResidues: atoms.nResidues | 0,
        };
    }
    let n = 0;
    if (ArrayBuffer.isView(atoms)) {
        n = (atoms.length / 3) | 0;
        coords = new Float32Array(atoms);
    } else if (Array.isArray(atoms)) {
        if (atoms.length && typeof atoms[0] === 'number') {
            n = (atoms.length / 3) | 0;
            coords = new Float32Array(atoms);
        } else {
            n = atoms.length;
            coords = new Float32Array(n * 3);
            for (let i = 0; i < n; i++) {
                const p = atoms[i];
                coords[i * 3] = Array.isArray(p) ? p[0] : p.x;
                coords[i * 3 + 1] = Array.isArray(p) ? p[1] : p.y;
                coords[i * 3 + 2] = Array.isArray(p) ? p[2] : p.z;
            }
        }
    } else {
        return null;
    }
    const ownArr = new Int32Array(n);
    if (owners && owners.length >= n) ownArr.set(owners.subarray ? owners.subarray(0, n) : owners.slice(0, n));
    else ownArr.fill(-1);
    const chDict = [];
    const chMap = new Map();
    const rawCids = new Uint32Array(n);
    if (chains && chains.length >= n) {
        for (let i = 0; i < n; i++) {
            const k = String(chains[i] || 'A');
            let cid = chMap.get(k);
            if (cid === undefined) { cid = chDict.length; chDict.push(k); chMap.set(k, cid); }
            rawCids[i] = cid;
        }
    } else {
        chDict.push('A');
    }
    const chArr = chDict.length > 65535 ? rawCids : new Uint16Array(rawCids);
    return { coords, owners: ownArr, chains: chArr, chainNames: chDict, caOnly: false, nResidues: n };
}

// ============================================================================
// 128-BIT CANONICAL CONTENT DIGEST & EXACT EQUALITY CHECK
// ============================================================================
const HASH_ABSENT = 0x7e0001;
const HASH_STR_END = 0x10000;
const HASH_NAN_HI = 0x7ff80000;
const _hashF64 = new Float64Array(1);
const _hashF64Words = new Int32Array(_hashF64.buffer);

function _newDigestState() {
    return [2166136261 | 0, -1640531527 | 0, 123456789 | 0, 987654321 | 0];
}

function _mixDigestWord(s, v) {
    let h0 = Math.imul(s[0] ^ v, 16777619);
    h0 ^= h0 >>> 15;
    let h1 = Math.imul(s[1] ^ ((v + 0x9e3779b9) | 0), 2246822519);
    h1 ^= h1 >>> 13;
    let h2 = Math.imul(s[2] ^ ((v ^ (h0 >>> 7)) | 0), 3266489917);
    h2 ^= h2 >>> 16;
    let h3 = Math.imul(s[3] ^ Math.imul(v ^ 0x517cc1b7, 668265263), 374761393);
    h3 ^= h3 >>> 14;
    s[0] = h0 | 0;
    s[1] = h1 | 0;
    s[2] = h2 | 0;
    s[3] = h3 | 0;
}

function _hashFloat64(s, v) {
    if (!Number.isFinite(v)) {
        if (Number.isNaN(v)) {
            _mixDigestWord(s, HASH_NAN_HI);
            _mixDigestWord(s, 0);
        } else {
            _mixDigestWord(s, v > 0 ? 0x7ff00000 : -1048576);
            _mixDigestWord(s, 0);
        }
        return;
    }
    _hashF64[0] = v === 0 ? 0 : v;
    _mixDigestWord(s, _hashF64Words[0]);
    _mixDigestWord(s, _hashF64Words[1]);
}

function _hashFloat32Arr(s, arr) {
    if (!arr) { _mixDigestWord(s, HASH_ABSENT); return; }
    const n = arr.length;
    _mixDigestWord(s, n);
    if (arr instanceof Float32Array && (arr.byteOffset & 3) === 0) {
        const words = new Int32Array(arr.buffer, arr.byteOffset, n);
        for (let i = 0; i < n; i++) {
            let w = words[i];
            if (w === -2147483648) w = 0;
            else if ((w & 0x7fffffff) > 0x7f800000) w = 0x7fc00000;
            _mixDigestWord(s, w);
        }
        return;
    }
    for (let i = 0; i < n; i++) _hashFloat64(s, Number(arr[i]));
}

function _hashIntArr(s, arr) {
    if (!arr) { _mixDigestWord(s, HASH_ABSENT); return; }
    const n = arr.length;
    _mixDigestWord(s, n);
    for (let i = 0; i < n; i++) _mixDigestWord(s, arr[i] | 0);
}

function _hashStr(s, str) {
    _mixDigestWord(s, str.length);
    for (let j = 0; j < str.length; j++) _mixDigestWord(s, str.charCodeAt(j));
    _mixDigestWord(s, HASH_STR_END);
}

function _hashStrArr(s, arr) {
    if (!arr) { _mixDigestWord(s, HASH_ABSENT); return; }
    const n = arr.length;
    _mixDigestWord(s, n);
    for (let i = 0; i < n; i++) _hashStr(s, String(arr[i]));
}

function _finishDigest128(s) {
    return `${(s[0] >>> 0).toString(36)}:${(s[1] >>> 0).toString(36)}:${(s[2] >>> 0).toString(36)}:${(s[3] >>> 0).toString(36)}`;
}

function _cloneIsolatedTyped(arr) {
    if (!arr) return null;
    if (arr.byteOffset === 0 && arr.buffer.byteLength === arr.byteLength) return arr;
    return arr.slice();
}

function _typedFloatEqual(a, b) {
    if (a === b) return true;
    if (!a || !b || a.length !== b.length) return false;
    for (let i = 0; i < a.length; i++) {
        const av = a[i];
        const bv = b[i];
        if (av === bv) continue;
        if (Number.isNaN(av) && Number.isNaN(bv)) continue;
        return false;
    }
    return true;
}

function _typedIntEqual(a, b) {
    if (a === b) return true;
    if (!a || !b || a.length !== b.length) return false;
    for (let i = 0; i < a.length; i++) {
        if (a[i] !== b[i]) return false;
    }
    return true;
}

function _strArrEqual(a, b) {
    if (a === b) return true;
    if (!a || !b || a.length !== b.length) return false;
    for (let i = 0; i < a.length; i++) {
        if (a[i] !== b[i]) return false;
    }
    return true;
}

function _numTupleEqual(a, b) {
    if (a === b) return true;
    if (!a || !b || a.length !== b.length) return false;
    for (let i = 0; i < a.length; i++) {
        if (a[i] !== b[i]) return false;
    }
    return true;
}

function _transformEqual(a, b) {
    if (a === b) return true;
    if (!a || !b) return false;
    return _numTupleEqual(a.t, b.t) && _numTupleEqual(a.u, b.u);
}

function _gaussianCacheInputsEqual(a, b) {
    if (a === b) return true;
    if (!a || !b || a.kind !== 'gaussian' || b.kind !== 'gaussian') return false;
    const oa = a.options;
    const ob = b.options;
    if (oa.sigma !== ob.sigma || oa.iso !== ob.iso || oa.spacing !== ob.spacing
        || oa.maxPoints !== ob.maxPoints || oa.adaptSmall !== ob.adaptSmall
        || oa.softProbe !== ob.softProbe || oa.caOnly !== ob.caOnly) {
        return false;
    }
    if (a.atomCount !== b.atomCount || a.nResidues !== b.nResidues || a.caOnly !== b.caOnly) return false;
    if (!a.atomData || !b.atomData) {
        return !a.atomData && !b.atomData && a.digest === b.digest;
    }
    return _strArrEqual(a.atomData.chainNames, b.atomData.chainNames)
        && _typedFloatEqual(a.atomData.coords, b.atomData.coords)
        && _typedIntEqual(a.atomData.owners, b.atomData.owners)
        && _typedIntEqual(a.atomData.chains, b.atomData.chains);
}

function _isoCacheInputsEqual(a, b) {
    if (a === b) return true;
    if (!a || !b || a.kind !== 'isosurface' || b.kind !== 'isosurface') return false;
    if (a.mode !== b.mode || a.iso !== b.iso || a.sign !== b.sign
        || a.smoothPasses !== b.smoothPasses || a.splatRadius !== b.splatRadius
        || a.posOwner !== b.posOwner || a.negOwner !== b.negOwner
        || a.maxPoints !== b.maxPoints
        || a.valuesLen !== b.valuesLen || a.pointsLen !== b.pointsLen) {
        return false;
    }
    if (!_numTupleEqual(a.dims, b.dims)) return false;
    if (!_numTupleEqual(a.origin, b.origin)) return false;
    if (Array.isArray(a.spacing) || Array.isArray(b.spacing)) {
        if (!_numTupleEqual(a.spacing, b.spacing)) return false;
    } else if (a.spacing !== b.spacing) {
        return false;
    }
    if (!_transformEqual(a.transform, b.transform)) return false;
    if (!a.values || !b.values) {
        return !a.values && !b.values && a.digest === b.digest;
    }
    if (!_typedFloatEqual(a.values, b.values)) return false;
    if (a.points || b.points) {
        if (!a.points || !b.points) return a.digest === b.digest;
        if (!_typedFloatEqual(a.points, b.points)) return false;
    }
    return true;
}

function _cacheInputsEqual(a, b) {
    if (!a || !b || a.kind !== b.kind) return false;
    return a.kind === 'gaussian' ? _gaussianCacheInputsEqual(a, b) : _isoCacheInputsEqual(a, b);
}

function _computeGaussianIdentity(extracted) {
    if (!extracted || !extracted.atomData) return null;
    if (typeof window !== 'undefined') window.__surfaceStamps = (window.__surfaceStamps || 0) + 1;
    const ad = extracted.atomData;
    const bo = extracted.options;
    const s = _newDigestState();
    _hashStr(s, 'gaussian');
    _hashFloat64(s, bo.sigma);
    _hashFloat64(s, bo.iso);
    _hashFloat64(s, bo.spacing);
    _mixDigestWord(s, bo.maxPoints | 0);
    _mixDigestWord(s, bo.adaptSmall ? 1 : 0);
    _mixDigestWord(s, bo.softProbe ? 1 : 0);
    _mixDigestWord(s, bo.caOnly ? 1 : 0);
    _mixDigestWord(s, ad.caOnly ? 1 : 0);
    _mixDigestWord(s, ad.nResidues | 0);
    _hashFloat32Arr(s, ad.coords);
    _hashIntArr(s, ad.owners);
    _hashIntArr(s, ad.chains);
    _hashStrArr(s, ad.chainNames);

    const digest = _finishDigest128(s);
    const atomCount = (ad.coords.length / 3) | 0;
    const optSig = `${bo.sigma}|${bo.iso}|${bo.spacing}|${bo.softProbe ? 1 : 0}|${bo.adaptSmall ? 1 : 0}|${bo.caOnly ? 1 : 0}|${bo.maxPoints}`;
    const key = `g|${optSig}|${atomCount}:${ad.nResidues}:${ad.caOnly ? 1 : 0}:${(ad.chainNames || []).length}|${digest}`;
    const totalBytes = ad.coords.byteLength + ad.owners.byteLength + ad.chains.byteLength;
    const keepExact = totalBytes <= MAX_EXACT_GAUSSIAN_SNAPSHOT_BYTES;
    return {
        key,
        digest,
        cacheInput: {
            kind: 'gaussian',
            digest,
            options: bo,
            atomCount,
            nResidues: ad.nResidues | 0,
            caOnly: !!ad.caOnly,
            atomData: keepExact ? {
                coords: _cloneIsolatedTyped(ad.coords),
                owners: _cloneIsolatedTyped(ad.owners),
                chains: _cloneIsolatedTyped(ad.chains),
                chainNames: (ad.chainNames || []).slice(),
                caOnly: !!ad.caOnly,
                nResidues: ad.nResidues | 0,
            } : null,
        },
        atomData: ad,
        options: bo,
    };
}

function _computeIsosurfaceIdentity(extracted) {
    if (!extracted) return null;
    if (typeof window !== 'undefined') window.__surfaceStamps = (window.__surfaceStamps || 0) + 1;
    const s = _newDigestState();
    _hashStr(s, 'isosurface');
    _hashStr(s, extracted.mode);
    _hashFloat64(s, extracted.iso);
    _hashStr(s, extracted.sign || '');
    _mixDigestWord(s, extracted.smoothPasses | 0);
    _hashFloat64(s, extracted.splatRadius === null ? NaN : extracted.splatRadius);
    _mixDigestWord(s, extracted.posOwner | 0);
    _mixDigestWord(s, extracted.negOwner | 0);
    _mixDigestWord(s, extracted.maxPoints | 0);
    if (extracted.dims) _hashIntArr(s, extracted.dims);
    else _mixDigestWord(s, HASH_ABSENT);
    if (extracted.origin) {
        for (let i = 0; i < 3; i++) _hashFloat64(s, extracted.origin[i]);
    } else {
        _mixDigestWord(s, HASH_ABSENT);
    }
    if (Array.isArray(extracted.spacing)) {
        _mixDigestWord(s, 3);
        for (let i = 0; i < 3; i++) _hashFloat64(s, extracted.spacing[i]);
    } else if (extracted.spacing !== null && extracted.spacing !== undefined) {
        _mixDigestWord(s, 1);
        _hashFloat64(s, extracted.spacing);
    } else {
        _mixDigestWord(s, HASH_ABSENT);
    }
    if (extracted.transform) {
        _mixDigestWord(s, 12);
        for (let i = 0; i < 3; i++) _hashFloat64(s, extracted.transform.t[i]);
        for (let i = 0; i < 9; i++) _hashFloat64(s, extracted.transform.u[i]);
    } else {
        _mixDigestWord(s, HASH_ABSENT);
    }
    _hashFloat32Arr(s, extracted.points);
    _hashFloat32Arr(s, extracted.values);

    const digest = _finishDigest128(s);
    const valuesLen = extracted.values ? extracted.values.length : 0;
    const pointsLen = extracted.points ? extracted.points.length : 0;
    const key = `iso|${extracted.mode}|${extracted.iso}|${extracted.sign || ''}|${extracted.smoothPasses}|${extracted.posOwner}|${extracted.negOwner}|${extracted.maxPoints}|${valuesLen}:${pointsLen}|${digest}`;
    const totalBytes = (extracted.values ? extracted.values.byteLength : 0) + (extracted.points ? extracted.points.byteLength : 0);
    const keepExact = totalBytes <= MAX_EXACT_ISO_SNAPSHOT_BYTES;
    return {
        key,
        digest,
        cacheInput: {
            kind: 'isosurface',
            digest,
            mode: extracted.mode,
            dims: extracted.dims ? extracted.dims.slice() : null,
            origin: extracted.origin ? extracted.origin.slice() : null,
            spacing: Array.isArray(extracted.spacing) ? extracted.spacing.slice() : extracted.spacing,
            transform: extracted.transform ? { t: extracted.transform.t.slice(), u: extracted.transform.u.slice() } : null,
            iso: extracted.iso,
            sign: extracted.sign,
            smoothPasses: extracted.smoothPasses,
            splatRadius: extracted.splatRadius,
            posOwner: extracted.posOwner,
            negOwner: extracted.negOwner,
            maxPoints: extracted.maxPoints,
            valuesLen,
            pointsLen,
            values: keepExact ? _cloneIsolatedTyped(extracted.values) : null,
            points: (keepExact && extracted.points) ? _cloneIsolatedTyped(extracted.points) : null,
        },
        extracted,
    };
}

// ============================================================================
// UNIFIED SURFACE MESH CACHE (PENDING + FINISHED + LEASES + BYTE BUDGET)
// ============================================================================
function _measureMeshTypedBytes(mesh) {
    if (!mesh || typeof mesh !== 'object') return 0;
    let total = 0;
    const seen = new Set();
    const keys = Object.keys(mesh);
    for (let i = 0; i < keys.length; i++) {
        const val = mesh[keys[i]];
        if (val && ArrayBuffer.isView(val) && !seen.has(val)) {
            seen.add(val);
            total += val.byteLength;
        }
    }
    return total;
}

function _isLeaseLive(lease) {
    if (!lease || !lease.viewer) return false;
    const v = lease.viewer;
    if (v._disposed) return false;
    if (!v._surfaceLayers || !v._surfaceLayers.has(lease.slotId)) return false;
    if (v._surfaceBuildGens && (v._surfaceBuildGens.get(lease.slotId) || 0) !== lease.gen) return false;
    return true;
}

class SurfaceMeshCache {
    constructor(opts) {
        const o = opts || {};
        this._maxBytes = (typeof o.maxBytes === 'number' && Number.isFinite(o.maxBytes) && o.maxBytes >= 0)
            ? o.maxBytes : DEFAULT_SURFACE_CACHE_MAX_BYTES;
        this._maxEntries = (typeof o.maxEntries === 'number' && Number.isFinite(o.maxEntries) && o.maxEntries >= 0)
            ? Math.floor(o.maxEntries) : DEFAULT_SURFACE_CACHE_MAX_ENTRIES;
        this._finished = new Map();     // key -> entry[]
        this._lruOrder = new Set();     // oldest -> newest
        this._pending = new Map();      // key -> pendingRec[]
        this._viewerLeases = new WeakMap(); // viewer -> Map<slotId, lease>
        this._disposeHooked = new WeakSet();
        this._retainedBytes = 0;
        this._hits = 0;
        this._misses = 0;
        this._evictions = 0;
    }

    _hookViewerDispose(viewer) {
        if (!viewer || typeof viewer._onDispose !== 'function' || this._disposeHooked.has(viewer)) return;
        this._disposeHooked.add(viewer);
        viewer._onDispose(() => { this.releaseOwner(viewer); });
    }

    _getViewerLeaseMap(viewer, create) {
        if (!viewer) return null;
        let m = this._viewerLeases.get(viewer);
        if (!m && create) {
            m = new Map();
            this._viewerLeases.set(viewer, m);
        }
        return m || null;
    }

    _clearLeaseFromRecord(lease) {
        if (!lease || !lease.record) return;
        const rec = lease.record;
        if (rec.leases) rec.leases.delete(lease);
        if (lease.kind === 'pending') {
            if (rec.leases && rec.leases.size === 0 && !rec.settled) {
                rec.cancelled = true;
                this._removePendingRecord(rec.key, rec);
            }
        }
    }

    releaseLease(viewer, slotId) {
        if (!viewer) return false;
        const m = this._viewerLeases.get(viewer);
        if (!m) return false;
        const lease = m.get(slotId);
        if (!lease) return false;
        m.delete(slotId);
        this._clearLeaseFromRecord(lease);
        return true;
    }

    releaseOwner(viewer) {
        if (!viewer) return 0;
        const m = this._viewerLeases.get(viewer);
        if (!m) return 0;
        let n = 0;
        for (const lease of m.values()) {
            this._clearLeaseFromRecord(lease);
            n++;
        }
        m.clear();
        this._viewerLeases.delete(viewer);
        return n;
    }

    _attachLease(kind, record, viewer, slotId, gen) {
        if (!viewer) return null;
        this._hookViewerDispose(viewer);
        this.releaseLease(viewer, slotId);
        const lease = { kind, record, key: record.key, viewer, slotId, gen };
        record.leases.add(lease);
        this._getViewerLeaseMap(viewer, true).set(slotId, lease);
        return lease;
    }

    _detachViewerLeaseIfSame(lease) {
        if (!lease || !lease.viewer) return;
        const m = this._viewerLeases.get(lease.viewer);
        if (m && m.get(lease.slotId) === lease) m.delete(lease.slotId);
    }

    _pruneEntryLeases(entry) {
        if (!entry || !entry.leases || entry.leases.size === 0) return 0;
        for (const lease of Array.from(entry.leases)) {
            if (!_isLeaseLive(lease)) {
                entry.leases.delete(lease);
                this._detachViewerLeaseIfSame(lease);
            }
        }
        return entry.leases.size;
    }

    _findFinished(key, input) {
        const list = this._finished.get(key);
        if (!list) return null;
        for (let i = 0; i < list.length; i++) {
            const entry = list[i];
            if (_cacheInputsEqual(entry.input, input)) return entry;
        }
        return null;
    }

    _findPending(key, input) {
        const list = this._pending.get(key);
        if (!list) return null;
        for (let i = 0; i < list.length; i++) {
            const rec = list[i];
            if (!rec.cancelled && !rec.settled && _cacheInputsEqual(rec.input, input)) return rec;
        }
        return null;
    }

    _addPendingRecord(key, rec) {
        let list = this._pending.get(key);
        if (!list) {
            list = [];
            this._pending.set(key, list);
        }
        list.push(rec);
    }

    _removePendingRecord(key, rec) {
        const list = this._pending.get(key);
        if (!list) return;
        const idx = list.indexOf(rec);
        if (idx >= 0) list.splice(idx, 1);
        if (list.length === 0) this._pending.delete(key);
    }

    _deleteFinishedEntry(entry) {
        if (!entry) return;
        this._lruOrder.delete(entry);
        const list = this._finished.get(entry.key);
        if (list) {
            const idx = list.indexOf(entry);
            if (idx >= 0) list.splice(idx, 1);
            if (list.length === 0) this._finished.delete(entry.key);
        }
        this._retainedBytes -= entry.bytes;
        if (this._retainedBytes < 0) this._retainedBytes = 0;
        for (const lease of entry.leases) this._detachViewerLeaseIfSame(lease);
        entry.leases.clear();
    }

    _evict(protectedEntry) {
        if (this._maxBytes <= 0 || this._maxEntries <= 0) {
            for (const entry of Array.from(this._lruOrder)) {
                if (entry === protectedEntry) continue;
                this._deleteFinishedEntry(entry);
                this._evictions++;
            }
            if (protectedEntry && (this._maxBytes <= 0 || this._maxEntries <= 0)) {
                this._deleteFinishedEntry(protectedEntry);
                this._evictions++;
            }
            return;
        }
        if (this._lruOrder.size <= this._maxEntries && this._retainedBytes <= this._maxBytes) return;
        // Pass 1: evict oldest entries with zero active leases
        for (const entry of Array.from(this._lruOrder)) {
            if (this._lruOrder.size <= this._maxEntries && this._retainedBytes <= this._maxBytes) break;
            if (entry === protectedEntry) continue;
            if (this._pruneEntryLeases(entry) === 0) {
                this._deleteFinishedEntry(entry);
                this._evictions++;
            }
        }
        // Pass 2: enforce budget strictly by LRU if leased entries still exceed cap
        for (const entry of Array.from(this._lruOrder)) {
            if (this._lruOrder.size <= this._maxEntries && this._retainedBytes <= this._maxBytes) break;
            if (entry === protectedEntry) continue;
            this._deleteFinishedEntry(entry);
            this._evictions++;
        }
    }

    _storeFinished(key, input, mesh) {
        if (!key || !mesh) return null;
        const bytes = _measureMeshTypedBytes(mesh);
        const existing = this._findFinished(key, input);
        if (existing) {
            existing.mesh = mesh;
            this._retainedBytes += bytes - existing.bytes;
            existing.bytes = bytes;
            this._lruOrder.delete(existing);
            this._lruOrder.add(existing);
            this._evict(existing);
            return this._lruOrder.has(existing) ? existing : null;
        }
        if (this._maxBytes <= 0 || this._maxEntries <= 0 || bytes > this._maxBytes) {
            this._evict(null);
            return null;
        }
        const entry = { key, input, mesh, bytes, leases: new Set() };
        let list = this._finished.get(key);
        if (!list) {
            list = [];
            this._finished.set(key, list);
        }
        list.push(entry);
        this._lruOrder.add(entry);
        this._retainedBytes += bytes;
        this._evict(entry);
        return this._lruOrder.has(entry) ? entry : null;
    }

    acquire({ key, input, viewer, slotId, gen, noWorker, buildFn }) {
        const hit = this._findFinished(key, input);
        if (hit) {
            this._hits++;
            this._lruOrder.delete(hit);
            this._lruOrder.add(hit);
            this._attachLease('finished', hit, viewer, slotId, gen);
            return { hit: true, sharedPending: false, mesh: hit.mesh, promise: null };
        }

        if (!noWorker) {
            const pendingHit = this._findPending(key, input);
            if (pendingHit) {
                this._hits++;
                this._attachLease('pending', pendingHit, viewer, slotId, gen);
                return { hit: false, sharedPending: true, mesh: null, promise: pendingHit.promise };
            }
        }

        this._misses++;
        const rec = {
            key,
            input,
            leases: new Set(),
            promise: null,
            cancelled: false,
            settled: false,
        };
        this._attachLease('pending', rec, viewer, slotId, gen);
        // Publish pending record BEFORE invoking worker or synchronous fallback
        this._addPendingRecord(key, rec);

        const settlePending = () => {
            if (rec.settled) return;
            rec.settled = true;
            this._removePendingRecord(key, rec);
        };

        const finalizeBuilt = (built) => {
            settlePending();
            const liveWaiters = [];
            for (const lease of rec.leases) {
                this._detachViewerLeaseIfSame(lease);
                if (!rec.cancelled && _isLeaseLive(lease)) {
                    liveWaiters.push(lease);
                }
            }
            rec.leases.clear();
            if (built) {
                if (!built._id) built._id = _nextMeshId++;
                if (!rec.cancelled && liveWaiters.length > 0) {
                    const entry = this._storeFinished(key, input, built);
                    if (entry) {
                        for (let i = 0; i < liveWaiters.length; i++) {
                            const lw = liveWaiters[i];
                            this._attachLease('finished', entry, lw.viewer, lw.slotId, lw.gen);
                        }
                    }
                }
            }
            return built;
        };

        let rawOut;
        try {
            rawOut = buildFn();
        } catch (syncErr) {
            settlePending();
            for (const lease of rec.leases) this._detachViewerLeaseIfSame(lease);
            rec.leases.clear();
            const rej = Promise.reject(syncErr);
            rej.catch(() => {});
            rec.promise = rej;
            return { hit: false, sharedPending: false, mesh: null, promise: rej };
        }

        if (!rawOut || typeof rawOut.then !== 'function') {
            const built = finalizeBuilt(rawOut || null);
            const resP = Promise.resolve(built);
            rec.promise = resP;
            return { hit: false, sharedPending: false, mesh: built, promise: resP, synchronous: true };
        }

        const wrapped = rawOut.then(
            (built) => finalizeBuilt(built || null),
            (err) => {
                settlePending();
                for (const lease of rec.leases) this._detachViewerLeaseIfSame(lease);
                rec.leases.clear();
                throw err;
            }
        );
        // Guard against unhandled rejection if all waiters dispose mid-build
        wrapped.catch(() => {});
        rec.promise = wrapped;
        return { hit: false, sharedPending: false, mesh: null, promise: wrapped };
    }

    setConfig(opts) {
        const parseCap = (v, floorInt) => {
            if (v === Infinity) return Infinity;
            if (typeof v === 'number' && Number.isFinite(v) && v >= 0) return floorInt ? Math.floor(v) : v;
            return undefined;
        };
        if (opts === null || opts === 'auto') {
            this._maxBytes = DEFAULT_SURFACE_CACHE_MAX_BYTES;
            this._maxEntries = DEFAULT_SURFACE_CACHE_MAX_ENTRIES;
        } else if (typeof opts === 'number') {
            const cap = parseCap(opts, false);
            if (cap !== undefined) this._maxBytes = cap;
        } else if (opts && typeof opts === 'object') {
            if (opts.maxBytes === null || opts.maxBytes === 'auto') this._maxBytes = DEFAULT_SURFACE_CACHE_MAX_BYTES;
            else {
                const mb = parseCap(opts.maxBytes, false);
                if (mb !== undefined) this._maxBytes = mb;
            }
            if (opts.maxEntries === null || opts.maxEntries === 'auto') this._maxEntries = DEFAULT_SURFACE_CACHE_MAX_ENTRIES;
            else {
                const me = parseCap(opts.maxEntries, true);
                if (me !== undefined) this._maxEntries = me;
            }
        }
        this._evict(null);
        return this.meshCacheStats();
    }

    configure(opts) {
        return this.setConfig(opts);
    }

    clear() {
        for (const list of this._pending.values()) {
            for (let i = 0; i < list.length; i++) {
                const rec = list[i];
                rec.cancelled = true;
                rec.settled = true;
                for (const lease of rec.leases) this._detachViewerLeaseIfSame(lease);
                rec.leases.clear();
            }
        }
        this._pending.clear();
        for (const entry of Array.from(this._lruOrder)) {
            this._deleteFinishedEntry(entry);
        }
        this._finished.clear();
        this._lruOrder.clear();
        this._retainedBytes = 0;
    }

    meshCacheStats() {
        let pending = 0;
        for (const list of this._pending.values()) pending += list.length;
        let leases = 0;
        for (const entry of this._lruOrder) leases += this._pruneEntryLeases(entry);
        for (const list of this._pending.values()) {
            for (let i = 0; i < list.length; i++) leases += list[i].leases.size;
        }
        return {
            entries: this._lruOrder.size,
            pending,
            leases,
            retainedBytes: this._retainedBytes,
            cpuBytes: this._retainedBytes,
            maxBytes: this._maxBytes,
            maxEntries: this._maxEntries,
            hits: this._hits,
            misses: this._misses,
            evictions: this._evictions,
        };
    }

    stats() {
        return this.meshCacheStats();
    }
}

const SURFACE_MESH_CACHE = new SurfaceMeshCache();
if (typeof window !== 'undefined') {
    window.py2dmolSurfaceCache = SURFACE_MESH_CACHE;
}

// ============================================================================
// STABLE FRAME / SOURCE MEMOIZATION & CANONICAL MESHER-INPUT RESOLUTION
// ============================================================================
const FRAME_INPUT_MEMO = new WeakMap();   // unaligned rawFrame.coords -> entry[]
const ALIGNED_INPUT_MEMO = new WeakMap(); // aligned rawFrame.coords -> entry[]
const MERGED_INPUT_MEMO = new WeakMap();  // WeakMap trie on [src0.coords, ...] -> { entries: [] }
const EXPLICIT_INPUT_MEMO = new WeakMap(); // explicitAtoms obj -> entry[]
const ISO_INPUT_MEMO = new WeakMap();     // isoSpec obj -> entry

function _selectionSig(st) {
    const ch = st.chains && st.chains.length ? st.chains.join(',') : '*';
    const src = st.atomSource || 'auto';
    return `${src}|${st.excludeLigands}|${st.includeShortPeptides ? 1 : 0}|${ch}`;
}

function _buildOptsSig(st) {
    const m = _mesher();
    if (m && typeof m.normalizeGaussianOptions === 'function') {
        const bo = m.normalizeGaussianOptions(st, null);
        return `${bo.valid ? 1 : 0}|${bo.sigma}|${bo.iso}|${bo.spacing}|${bo.softProbe ? 1 : 0}|${bo.adaptSmall ? 1 : 0}|${bo.caOnly ? 1 : 0}|${bo.maxPoints}`;
    }
    return `${st.sigma}|${st.iso}|${st.spacing}|${st.softProbe ? 1 : 0}|${st.adaptSmall ? 1 : 0}|${st.caOnly ? 1 : 0}|${st.maxPoints ?? 800000}`;
}

function _coordPtEqual(a, b) {
    if (!a && !b) return true;
    if (!a || !b) return false;
    const ax = Array.isArray(a) ? a[0] : a.x;
    const ay = Array.isArray(a) ? a[1] : a.y;
    const az = Array.isArray(a) ? a[2] : a.z;
    const bx = Array.isArray(b) ? b[0] : b.x;
    const by = Array.isArray(b) ? b[1] : b.y;
    const bz = Array.isArray(b) ? b[2] : b.z;
    return ax === bx && ay === by && az === bz;
}

function _frameSnapshot(frame) {
    const c = frame ? frame.coords : null;
    const n = c ? c.length : 0;
    const p0 = n > 0 ? c[0] : null;
    const pLast = n > 0 ? c[n - 1] : null;
    const h = frame ? frame.heavyAtoms : null;
    const sc = frame ? frame.sidechains : null;
    return {
        coords: c,
        len: n,
        p0x: p0 ? (Array.isArray(p0) ? p0[0] : p0.x) : undefined,
        p0y: p0 ? (Array.isArray(p0) ? p0[1] : p0.y) : undefined,
        p0z: p0 ? (Array.isArray(p0) ? p0[2] : p0.z) : undefined,
        pLx: pLast ? (Array.isArray(pLast) ? pLast[0] : pLast.x) : undefined,
        pLy: pLast ? (Array.isArray(pLast) ? pLast[1] : pLast.y) : undefined,
        pLz: pLast ? (Array.isArray(pLast) ? pLast[2] : pLast.z) : undefined,
        heavy: h || null,
        hCoords: h ? h.coords : null,
        hLen: h && h.coords ? h.coords.length : 0,
        hOwners: h ? h.owners : null,
        hChains: h ? h.chains : null,
        hChainNames: h ? h.chainNames : null,
        hNRes: h ? h.nResidues : 0,
        hCaOnly: h ? !!h.caOnly : false,
        types: frame ? frame.position_types : null,
        chains: frame ? frame.chains : null,
        names: frame ? frame.position_names : null,
        sc: sc || null,
        scPos: sc ? sc.pos : null,
        scFrameOf: sc ? sc.frameOf : null,
        scOnBb: sc ? sc.onBackbone : null,
        scNames: sc ? sc.names : null,
        scCoef: sc ? sc.coef : null,
    };
}

function _frameSnapshotMatches(snap, frame) {
    const c = frame ? frame.coords : null;
    const n = c ? c.length : 0;
    if (snap.coords !== c || snap.len !== n) return false;
    if (n > 0) {
        const p0 = c[0];
        const pLast = c[n - 1];
        if (!p0 || (Array.isArray(p0) ? (p0[0] !== snap.p0x || p0[1] !== snap.p0y || p0[2] !== snap.p0z) : (p0.x !== snap.p0x || p0.y !== snap.p0y || p0.z !== snap.p0z))) return false;
        if (!pLast || (Array.isArray(pLast) ? (pLast[0] !== snap.pLx || pLast[1] !== snap.pLy || pLast[2] !== snap.pLz) : (pLast.x !== snap.pLx || pLast.y !== snap.pLy || pLast.z !== snap.pLz))) return false;
    }
    const h = frame ? frame.heavyAtoms : null;
    if ((h || null) !== snap.heavy) return false;
    if (h) {
        if (h.coords !== snap.hCoords || (h.coords ? h.coords.length : 0) !== snap.hLen
            || h.owners !== snap.hOwners || h.chains !== snap.hChains
            || h.chainNames !== snap.hChainNames || h.nResidues !== snap.hNRes
            || !!h.caOnly !== snap.hCaOnly) {
            return false;
        }
    }
    if ((frame ? frame.position_types : null) !== snap.types) return false;
    if ((frame ? frame.chains : null) !== snap.chains) return false;
    if ((frame ? frame.position_names : null) !== snap.names) return false;
    const sc = frame ? frame.sidechains : null;
    if ((sc || null) !== snap.sc) return false;
    if (sc) {
        if (sc.pos !== snap.scPos || sc.frameOf !== snap.scFrameOf || sc.onBackbone !== snap.scOnBb
            || sc.names !== snap.scNames || sc.coef !== snap.scCoef) {
            return false;
        }
    }
    return true;
}

function _xfSnapshot(xf) {
    if (!xf) return null;
    const t = xf.t || [0, 0, 0];
    const u = xf.u || [1, 0, 0, 0, 1, 0, 0, 0, 1];
    return [t[0], t[1], t[2], u[0], u[1], u[2], u[3], u[4], u[5], u[6], u[7], u[8]];
}

function _xfMatches(snap, xf) {
    if (!snap && !xf) return true;
    if (!snap || !xf) return false;
    const t = xf.t || [0, 0, 0];
    const u = xf.u || [1, 0, 0, 0, 1, 0, 0, 0, 1];
    return snap[0] === t[0] && snap[1] === t[1] && snap[2] === t[2]
        && snap[3] === u[0] && snap[4] === u[1] && snap[5] === u[2]
        && snap[6] === u[3] && snap[7] === u[4] && snap[8] === u[5]
        && snap[9] === u[6] && snap[10] === u[7] && snap[11] === u[8];
}

function _extractAndDigestGaussian(frame, st) {
    const m = _mesher();
    if (!m || typeof m.extractGaussianInput !== 'function') return null;
    const extracted = m.extractGaussianInput(frame, st);
    if (!extracted) return null;
    return _computeGaussianIdentity(extracted);
}

function _resolveGaussianFromFrame(frame, st) {
    if (!frame || !frame.coords || !frame.coords.length) return null;
    const optTag = _selectionSig(st) + '||' + _buildOptsSig(st);
    const list = FRAME_INPUT_MEMO.get(frame.coords);
    if (list) {
        for (let i = 0; i < list.length; i++) {
            const e = list[i];
            if (e.optTag === optTag && _frameSnapshotMatches(e.snap, frame)) {
                return {
                    _isResolvedSurfaceInput: true,
                    key: e.id.key,
                    cacheInput: e.id.cacheInput,
                    options: e.id.options,
                    getAtomData: () => {
                        if (e.id.cacheInput && e.id.cacheInput.atomData) return e.id.cacheInput.atomData;
                        const ex = _mesher().extractGaussianInput(frame, st);
                        return ex ? ex.atomData : null;
                    },
                };
            }
        }
    }
    const id = _extractAndDigestGaussian(frame, st);
    if (!id) return null;
    const snap = _frameSnapshot(frame);
    const rec = { optTag, snap, id };
    if (list) {
        if (list.length >= 16) list.shift();
        list.push(rec);
    } else {
        FRAME_INPUT_MEMO.set(frame.coords, [rec]);
    }
    return {
        _isResolvedSurfaceInput: true,
        key: id.key,
        cacheInput: id.cacheInput,
        options: id.options,
        getAtomData: () => id.atomData,
    };
}

function _resolveExplicitGaussianInput(st) {
    const exp = st && st.explicitAtoms;
    if (!exp || !exp.coords || !exp.coords.length) return null;
    const optTag = _selectionSig(st) + '||' + _buildOptsSig(st);
    const list = EXPLICIT_INPUT_MEMO.get(exp);
    if (list) {
        for (let i = 0; i < list.length; i++) {
            const e = list[i];
            if (e.optTag === optTag) {
                return {
                    _isResolvedSurfaceInput: true,
                    key: e.id.key,
                    cacheInput: e.id.cacheInput,
                    options: e.id.options,
                    getAtomData: () => e.id.atomData,
                };
            }
        }
    }
    const id = _extractAndDigestGaussian(null, st);
    if (!id) return null;
    const rec = { optTag, id };
    if (list) {
        if (list.length >= 8) list.shift();
        list.push(rec);
    } else {
        EXPLICIT_INPUT_MEMO.set(exp, [rec]);
    }
    return {
        _isResolvedSurfaceInput: true,
        key: id.key,
        cacheInput: id.cacheInput,
        options: id.options,
        getAtomData: () => id.atomData,
    };
}

function _resolveMergedSurfaceInput(renderer, st) {
    const active = Array.from(renderer.shownObjects);
    const sig = active.join('|') + '::' + _currentSurfaceAlignSig(renderer, active.join('|'));
    const sources = [];
    let canMemoTuple = true;
    for (let i = 0; i < active.length; i++) {
        const name = active[i];
        const obj = renderer.objectsData && renderer.objectsData[name];
        if (!obj || !obj.frames || !obj.frames.length) continue;
        const fIdx = (typeof renderer._parkedFrameIndex === 'function')
            ? renderer._parkedFrameIndex(name)
            : (renderer.currentFrame >= 0 ? renderer.currentFrame : 0);
        if (fIdx < 0 || fIdx >= obj.frames.length) { canMemoTuple = false; break; }
        const rawFrame = obj.frames[fIdx];
        if (!rawFrame || !rawFrame.coords || !rawFrame.coords.length) { canMemoTuple = false; break; }
        sources.push({ name, rawFrame, xf: obj.alignTransform || null });
    }
    if (canMemoTuple && sources.length > 0) {
        const optTag = _selectionSig(st) + '||' + _buildOptsSig(st);
        let node = MERGED_INPUT_MEMO;
        for (let i = 0; i < sources.length; i++) {
            let next = node.get(sources[i].rawFrame.coords);
            if (!next) {
                next = new WeakMap();
                node.set(sources[i].rawFrame.coords, next);
            }
            node = next;
        }
        const leafKey = sources[sources.length - 1].rawFrame.coords;
        let bucket = node.get(leafKey);
        if (bucket) {
            for (let bi = 0; bi < bucket.length; bi++) {
                const entry = bucket[bi];
                if (entry.optTag !== optTag || entry.mergeFn !== renderer._mergeObjects
                    || entry.resolveFn !== renderer._resolvedFrame || entry.sources.length !== sources.length) {
                    continue;
                }
                let ok = true;
                for (let si = 0; si < sources.length; si++) {
                    const es = entry.sources[si];
                    const cs = sources[si];
                    if (es.name !== cs.name || !_frameSnapshotMatches(es.snap, cs.rawFrame) || !_xfMatches(es.xfSnap, cs.xf)) {
                        ok = false;
                        break;
                    }
                }
                if (ok) {
                    return {
                        _isResolvedSurfaceInput: true,
                        key: entry.id.key,
                        cacheInput: entry.id.cacheInput,
                        options: entry.id.options,
                        getAtomData: () => {
                            if (entry.id.cacheInput && entry.id.cacheInput.atomData) return entry.id.cacheInput.atomData;
                            if (!renderer._surfMergedFrame || renderer._surfMergedCoords !== renderer.coords || renderer._surfMergedSig !== sig) {
                                renderer._surfMergedCoords = renderer.coords;
                                renderer._surfMergedSig = sig;
                                renderer._surfMergedFrame = renderer._mergeObjects(active) || null;
                            }
                            const ex = renderer._surfMergedFrame ? _mesher().extractGaussianInput(renderer._surfMergedFrame, st) : null;
                            return ex ? ex.atomData : null;
                        },
                    };
                }
            }
        }
        if (!renderer._surfMergedFrame || renderer._surfMergedCoords !== renderer.coords || renderer._surfMergedSig !== sig) {
            renderer._surfMergedCoords = renderer.coords;
            renderer._surfMergedSig = sig;
            renderer._surfMergedFrame = renderer._mergeObjects(active) || null;
        }
        if (!renderer._surfMergedFrame) return null;
        const id = _extractAndDigestGaussian(renderer._surfMergedFrame, st);
        if (!id) return null;
        if (!bucket) {
            bucket = [];
            node.set(leafKey, bucket);
        }
        if (bucket.length >= 8) bucket.shift();
        bucket.push({
            optTag,
            mergeFn: renderer._mergeObjects,
            resolveFn: renderer._resolvedFrame,
            sources: sources.map((s) => ({ name: s.name, snap: _frameSnapshot(s.rawFrame), xfSnap: _xfSnapshot(s.xf) })),
            id,
        });
        return {
            _isResolvedSurfaceInput: true,
            key: id.key,
            cacheInput: id.cacheInput,
            options: id.options,
            getAtomData: () => id.atomData,
        };
    }

    if (!renderer._surfMergedFrame || renderer._surfMergedCoords !== renderer.coords || renderer._surfMergedSig !== sig) {
        renderer._surfMergedCoords = renderer.coords;
        renderer._surfMergedSig = sig;
        renderer._surfMergedFrame = renderer._mergeObjects(active) || null;
    }
    return renderer._surfMergedFrame ? _resolveGaussianFromFrame(renderer._surfMergedFrame, st) : null;
}

function _resolveGaussianSurfaceInput(renderer, st) {
    if (!renderer) return null;
    if (st.atomSource === 'explicit' && st.explicitAtoms) {
        return _resolveExplicitGaussianInput(st);
    }
    if (renderer.shownObjects instanceof Set && renderer.shownObjects.size > 0 && typeof renderer._mergeObjects === 'function') {
        return _resolveMergedSurfaceInput(renderer, st);
    }
    const obj = renderer.currentObjectName && renderer.objectsData ? renderer.objectsData[renderer.currentObjectName] : null;
    if (!obj || !obj.frames || !obj.frames.length) {
        if (renderer.coords && renderer.coords.length) {
            return _resolveGaussianFromFrame({
                coords: renderer.coords,
                chains: renderer.chains,
                position_types: null,
                position_names: null,
                sidechains: renderer.sidechains || null,
                heavyAtoms: null,
            }, st);
        }
        return null;
    }
    const idx = (typeof renderer._parkedFrameIndex === 'function')
        ? renderer._parkedFrameIndex(renderer.currentObjectName)
        : (renderer.currentFrame >= 0 ? renderer.currentFrame : 0);
    if (idx < 0 || idx >= obj.frames.length) return null;

    const rawFrame = obj.frames[idx];
    const xf = obj.alignTransform || null;
    if (!xf) {
        const resolved = (typeof renderer._resolvedFrame === 'function')
            ? renderer._resolvedFrame(obj, idx)
            : rawFrame;
        return _resolveGaussianFromFrame(resolved, st);
    }

    // Aligned single-object trajectory: memoize against the stored source frame + transform
    // so Pass 2 avoids both coordinate rotation copies and re-stamping.
    if (rawFrame && rawFrame.coords && rawFrame.coords.length) {
        const optTag = _selectionSig(st) + '||' + _buildOptsSig(st);
        const list = ALIGNED_INPUT_MEMO.get(rawFrame.coords);
        if (list) {
            for (let i = 0; i < list.length; i++) {
                const e = list[i];
                if (e.optTag === optTag && e.resolveFn === renderer._resolvedFrame
                    && _frameSnapshotMatches(e.snap, rawFrame) && _xfMatches(e.xfSnap, xf)) {
                    return {
                        _isResolvedSurfaceInput: true,
                        key: e.id.key,
                        cacheInput: e.id.cacheInput,
                        options: e.id.options,
                        getAtomData: () => {
                            if (e.id.cacheInput && e.id.cacheInput.atomData) return e.id.cacheInput.atomData;
                            const resolved = (typeof renderer._resolvedFrame === 'function')
                                ? renderer._resolvedFrame(obj, idx) : rawFrame;
                            const ex = resolved ? _mesher().extractGaussianInput(resolved, st) : null;
                            return ex ? ex.atomData : null;
                        },
                    };
                }
            }
        }
        const resolved = (typeof renderer._resolvedFrame === 'function')
            ? renderer._resolvedFrame(obj, idx) : rawFrame;
        if (!resolved || !resolved.coords || !resolved.coords.length) return null;
        const id = _extractAndDigestGaussian(resolved, st);
        if (!id) return null;
        const rec = {
            optTag,
            resolveFn: renderer._resolvedFrame,
            snap: _frameSnapshot(rawFrame),
            xfSnap: _xfSnapshot(xf),
            id,
        };
        if (list) {
            if (list.length >= 16) list.shift();
            list.push(rec);
        } else {
            ALIGNED_INPUT_MEMO.set(rawFrame.coords, [rec]);
        }
        return {
            _isResolvedSurfaceInput: true,
            key: id.key,
            cacheInput: id.cacheInput,
            options: id.options,
            getAtomData: () => id.atomData,
        };
    }

    const resolved = (typeof renderer._resolvedFrame === 'function')
        ? renderer._resolvedFrame(obj, idx) : rawFrame;
    return _resolveGaussianFromFrame(resolved, st);
}

function _resolveIsoFieldSpec(renderer, st) {
    const isoSpec = st && st.isoSpec;
    if (!isoSpec) return null;
    if (isoSpec.dims && isoSpec.values) {
        return {
            dims: isoSpec.dims,
            origin: isoSpec.origin,
            spacing: isoSpec.spacing,
            transform: isoSpec.transform || null,
            values: isoSpec.values,
            iso: isoSpec.iso,
            sign: isoSpec.sign,
            smoothPasses: isoSpec.smoothPasses,
            maxPoints: isoSpec.maxPoints,
            posOwner: isoSpec.posOwner,
            negOwner: isoSpec.negOwner,
            _cloudTag: null,
        };
    }
    let points = isoSpec.points;
    let values = isoSpec.values;
    let cloudTag = null;
    if ((!points || !values) && isoSpec.cloudId && renderer && renderer._pointLayers) {
        const cloud = renderer._pointLayers.get(String(isoSpec.cloudId));
        if (cloud) {
            points = cloud.positions;
            const chName = isoSpec.channel || cloud.activeChannel || Object.keys(cloud.channels)[0];
            const ch = chName ? cloud.channels[chName] : null;
            values = ch ? ch.values : null;
            cloudTag = `${cloud.id}:${cloud.seq}:${cloud.geomVersion}:${chName || ''}`;
        }
    }
    if (!points || !values) return null;
    return {
        points,
        values,
        spacing: isoSpec.spacing,
        transform: isoSpec.transform || null,
        iso: isoSpec.iso,
        sign: isoSpec.sign,
        smoothPasses: isoSpec.smoothPasses,
        splatRadius: isoSpec.splatRadius,
        maxPoints: isoSpec.maxPoints,
        posOwner: isoSpec.posOwner,
        negOwner: isoSpec.negOwner,
        _cloudTag: cloudTag,
    };
}

function _rawOptsTouchesIsoGeom(rawOpts) {
    if (!rawOpts || typeof rawOpts !== 'object') return false;
    const src = rawOpts.field || rawOpts.grid || rawOpts;
    return src.points !== undefined || src.values !== undefined || src.dims !== undefined
        || src.origin !== undefined || rawOpts.origin !== undefined
        || src.spacing !== undefined || rawOpts.spacing !== undefined
        || src.transform !== undefined || rawOpts.transform !== undefined
        || src.gridTransform !== undefined || rawOpts.gridTransform !== undefined
        || rawOpts.cloudId !== undefined || rawOpts.channel !== undefined
        || rawOpts.iso !== undefined || src.iso !== undefined
        || rawOpts.sign !== undefined || src.sign !== undefined
        || rawOpts.smoothPasses !== undefined || src.smoothPasses !== undefined
        || rawOpts.splatRadius !== undefined || src.splatRadius !== undefined
        || rawOpts.posOwner !== undefined || src.posOwner !== undefined
        || rawOpts.negOwner !== undefined || src.negOwner !== undefined
        || rawOpts.maxPoints !== undefined || src.maxPoints !== undefined;
}

function _resolveIsosurfaceInput(renderer, st, rawOpts) {
    const fieldSpec = _resolveIsoFieldSpec(renderer, st);
    if (!fieldSpec) return null;
    const m = _mesher();
    if (!m || typeof m.extractIsosurfaceInput !== 'function') return null;

    const memo = st.isoSpec ? ISO_INPUT_MEMO.get(st.isoSpec) : null;
    if (memo && !_rawOptsTouchesIsoGeom(rawOpts)
        && memo.cloudTag === fieldSpec._cloudTag
        && memo.valuesRef === fieldSpec.values
        && memo.pointsRef === fieldSpec.points) {
        return {
            _isResolvedSurfaceInput: true,
            key: memo.id.key,
            cacheInput: memo.id.cacheInput,
            fieldSpec,
            isoOpts: memo.isoOpts,
        };
    }

    const extracted = m.extractIsosurfaceInput(fieldSpec, st.isoSpec || {});
    if (!extracted) return null;
    const id = _computeIsosurfaceIdentity(extracted);
    if (!id) return null;
    const isoOpts = {
        iso: extracted.iso,
        sign: extracted.sign,
        spacing: extracted.mode === 'points' ? extracted.spacing : (st.isoSpec ? st.isoSpec.spacing : null),
        smoothPasses: extracted.smoothPasses,
        splatRadius: extracted.splatRadius,
        posOwner: extracted.posOwner,
        negOwner: extracted.negOwner,
        maxPoints: extracted.maxPoints,
    };
    if (st.isoSpec) {
        ISO_INPUT_MEMO.set(st.isoSpec, {
            cloudTag: fieldSpec._cloudTag,
            valuesRef: fieldSpec.values,
            pointsRef: fieldSpec.points,
            isoOpts,
            id,
        });
    }
    return {
        _isResolvedSurfaceInput: true,
        key: id.key,
        cacheInput: id.cacheInput,
        fieldSpec,
        isoOpts,
    };
}

function _currentSurfaceAlignSig(renderer, shownSig) {
    if (!renderer || !renderer.objectsData) return '';
    if (!shownSig) {
        const obj = renderer.currentObjectName ? renderer.objectsData[renderer.currentObjectName] : null;
        const xf = obj && obj.alignTransform;
        if (!xf) return '';
        const t = xf.t;
        const u = xf.u;
        return (t ? `${t[0]},${t[1]},${t[2]}` : '') + ';' + (u ? `${u[0]},${u[1]},${u[2]},${u[3]},${u[4]},${u[5]},${u[6]},${u[7]},${u[8]}` : '');
    }
    let sig = '';
    for (const name of renderer.shownObjects) {
        const obj = renderer.objectsData[name];
        if (!obj || !obj.frames || !obj.frames.length) continue;
        const fIdx = (typeof renderer._parkedFrameIndex === 'function')
            ? renderer._parkedFrameIndex(name)
            : (renderer.currentFrame >= 0 ? renderer.currentFrame : 0);
        const xf = obj.alignTransform;
        const xfStr = xf
            ? ((xf.t ? `${xf.t[0]},${xf.t[1]},${xf.t[2]}` : '') + ';' + (xf.u ? `${xf.u[0]},${xf.u[1]},${xf.u[2]},${xf.u[3]},${xf.u[4]},${xf.u[5]},${xf.u[6]},${xf.u[7]},${xf.u[8]}` : ''))
            : '';
        sig += `${name}#${fIdx}@${xfStr}|`;
    }
    return sig;
}

function _updateSyncTracking(renderer, st) {
    if (!renderer || !st || st.atomSource === 'explicit' || st.source === 'isosurface') return;
    const shownSig = (renderer.shownObjects instanceof Set && renderer.shownObjects.size > 0)
        ? Array.from(renderer.shownObjects).join('|') : '';
    const curFrameIdx = (typeof renderer._parkedFrameIndex === 'function' && renderer.currentObjectName)
        ? renderer._parkedFrameIndex(renderer.currentObjectName)
        : (renderer.currentFrame >= 0 ? renderer.currentFrame : 0);
    st._syncObj = renderer.currentObjectName;
    st._syncFrameIdx = curFrameIdx;
    st._syncShownSig = shownSig;
    st._syncCoordsRef = renderer.coords;
    st._syncAlignSig = _currentSurfaceAlignSig(renderer, shownSig);
}

function _applyStylePreserveMesh(prev, st) {
    prev.enabled = true;
    prev.order = st.order;
    prev.opacity = st.opacity;
    prev.style = st.style;
    prev.colorMode = st.colorMode;
    prev.solidColor = st.solidColor;
    prev.palette = st.palette;
    prev.paletteVersion = (prev.paletteVersion || 0) + 1;
    prev.categoryVisible = _cloneNumMap(st.categoryVisible);
    prev.categoryOpacity = _cloneNumMap(st.categoryOpacity);
    prev.colormap = st.colormap;
    prev.reverse = st.reverse;
    prev.vmin = st.vmin;
    prev.vmax = st.vmax;
    prev.scalarOpacity = st.scalarOpacity;
    prev.clipCap = st.clipCap;
    prev.clipCapColor = st.clipCapColor;
    prev.wireframeAlpha = st.wireframeAlpha;
    prev.hideCartoon = st.hideCartoon;
    prev.version = (prev.version || 0) + 1;
}

function _summarizeSurface(st, inFlightGen) {
    if (!st || !st.enabled) return null;
    return {
        id: st.id || 'default',
        enabled: true,
        source: st.source || 'atoms',
        building: !!(inFlightGen && st.building),
        order: st.order || 0,
        opacity: st.opacity,
        style: st.style,
        colorMode: st.colorMode,
        colormap: st.colormap,
        reverse: !!st.reverse,
        vmin: st.vmin,
        vmax: st.vmax,
        scalarOpacity: st.scalarOpacity ? Object.assign({}, st.scalarOpacity) : null,
        clipCap: st.clipCap,
        wireframeAlpha: (st.wireframeAlpha !== null && st.wireframeAlpha !== undefined) ? st.wireframeAlpha : null,
        hideCartoon: !!st.hideCartoon,
        preset: st.preset,
        sigma: st.sigma,
        iso: st.source === 'isosurface' && st.isoSpec ? st.isoSpec.iso : st.iso,
        sign: st.source === 'isosurface' && st.isoSpec ? st.isoSpec.sign : null,
        spacing: st.spacing,
        softProbe: !!st.softProbe,
        adaptSmall: !!st.adaptSmall,
        hasPalette: !!st.palette,
        categoryVisible: _cloneNumMap(st.categoryVisible),
        categoryOpacity: _cloneNumMap(st.categoryOpacity),
        caOnly: st.mesh ? !!st.mesh.caOnly : !!st.caOnly,
        vertexCount: st.mesh ? st.mesh.vertexCount : 0,
        triCount: st.mesh ? st.mesh.triCount : 0,
        mesh: st.mesh || null,
        projection: st.projection ? {
            cloudId: st.projection.cloudId,
            channel: st.projection.channel,
            vmin: st.projection.vmin,
            vmax: st.projection.vmax,
        } : null,
    };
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

function _lookupSurfaceSlot(renderer, idOrArg, explicitId) {
    const slots = renderer._surfaceLayers;
    if (!slots || slots.size === 0) return null;
    if (slots.has(idOrArg)) return slots.get(idOrArg);
    if (!explicitId && slots.size === 1) return slots.values().next().value;
    return null;
}

(window.py2dmolMolParts = window.py2dmolMolParts || []).push({
    name: 'surface',
    proto: {
        async setSurface(idOrOpts = {}, maybeOpts, syncInputOrFrame) {
            if (this._disposed) return null;
            const { id, opts } = _resolveSlotArgs(idOrOpts, maybeOpts);
            const rawOpts = (opts === undefined && typeof idOrOpts !== 'string') ? {} : opts;
            if (rawOpts === false || (rawOpts && rawOpts.enabled === false)) {
                this.removeSurface(id);
                return null;
            }
            if (this.useGPU === false || this.drawMode === true || (typeof window !== 'undefined' && !window.py2dmolLayers && window.py2dmolCartoonPaint)) {
                if (!this._warnedNoLayerSurf && typeof console !== 'undefined' && console.warn) {
                    this._warnedNoLayerSurf = true;
                    console.warn('py2Dmol.setSurface: Gaussian surface requires WebGL2 (GPU mode)');
                }
                return null;
            }
            const slots = _ensureSurfaceSlots(this);
            const prev = slots.get(id) || null;
            const st = _normSurfaceStyle(rawOpts || {}, prev, id);
            st.enabled = true;

            let resolved;
            if (st.source === 'isosurface') {
                resolved = _resolveIsosurfaceInput(this, st, rawOpts);
            } else if (syncInputOrFrame && syncInputOrFrame._isResolvedSurfaceInput) {
                resolved = syncInputOrFrame;
            } else if (syncInputOrFrame && syncInputOrFrame.coords) {
                resolved = _resolveGaussianFromFrame(syncInputOrFrame, st);
            } else {
                resolved = _resolveGaussianSurfaceInput(this, st);
            }

            if (!resolved) {
                SURFACE_MESH_CACHE.releaseLease(this, id);
                st.mesh = null;
                st.meshKey = '';
                st.pendingMeshKey = '';
                st.building = false;
                slots.set(id, st);
                _syncLegacySurfaceRef(this);
                this.render('surface-empty');
                return null;
            }

            const key = resolved.key;
            const curGen = this._surfaceBuildGens.get(id) || 0;
            const inFlight = this._surfaceInFlightGens.get(id) || 0;
            const isInFlight = !!(inFlight && inFlight === curGen);

            // Preserve in-flight build or cached mesh when only style/colormap/opacity options change
            if (prev && prev.enabled) {
                if (isInFlight && prev.pendingMeshKey === key) {
                    _applyStylePreserveMesh(prev, st);
                    _syncLegacySurfaceRef(this);
                    return prev.mesh;
                }
                if (!isInFlight && prev.mesh && prev.meshKey === key) {
                    _applyStylePreserveMesh(prev, st);
                    _syncLegacySurfaceRef(this);
                    _updateSyncTracking(this, prev);
                    this.render('surface-style');
                    return prev.mesh;
                }
            }

            const gen = curGen + 1;
            this._surfaceBuildGens.set(id, gen);
            this._surfaceInFlightGens.set(id, gen);
            st.pendingMeshKey = key;
            st.building = true;
            slots.set(id, st);
            _syncLegacySurfaceRef(this);

            const workers = (typeof window !== 'undefined') ? window.py2dmolWorkers : null;
            const mesher = _mesher();
            const noWorker = !!(rawOpts && rawOpts.sync);
            let mesh = null;

            try {
                const acq = SURFACE_MESH_CACHE.acquire({
                    key,
                    input: resolved.cacheInput,
                    viewer: this,
                    slotId: id,
                    gen,
                    noWorker,
                    buildFn: () => {
                        if (st.source === 'isosurface') {
                            const fieldSpec = resolved.fieldSpec;
                            if (!fieldSpec) return null;
                            const isoOpts = Object.assign({}, resolved.isoOpts, {
                                noWorker,
                                cancelKey: null,
                            });
                            if (!noWorker && workers && typeof workers.buildIsosurfaceAsync === 'function' && workers.isSupported()) {
                                return workers.buildIsosurfaceAsync(fieldSpec, isoOpts);
                            }
                            if (mesher && typeof mesher.buildScalarFieldIsosurface === 'function') {
                                return mesher.buildScalarFieldIsosurface(fieldSpec, isoOpts);
                            }
                            return null;
                        }
                        const atomData = resolved.getAtomData();
                        if (!atomData) return null;
                        const bo = resolved.options;
                        const buildOpts = {
                            sigma: bo.sigma,
                            iso: bo.iso,
                            spacing: bo.spacing,
                            softProbe: bo.softProbe,
                            adaptSmall: bo.adaptSmall,
                            caOnly: bo.caOnly,
                            maxPoints: bo.maxPoints,
                            noWorker,
                            cancelKey: null,
                        };
                        if (!noWorker && workers && typeof workers.buildSurfaceAsync === 'function' && workers.isSupported()) {
                            return workers.buildSurfaceAsync(atomData, buildOpts);
                        }
                        if (mesher && typeof mesher.buildGaussianSurface === 'function') {
                            return mesher.buildGaussianSurface(atomData, buildOpts);
                        }
                        return null;
                    },
                });
                mesh = acq.hit ? acq.mesh : (acq.synchronous ? acq.mesh : await acq.promise);
            } finally {
                if (this._surfaceInFlightGens.get(id) === gen) {
                    this._surfaceInFlightGens.set(id, 0);
                    if (slots.get(id) === st) {
                        st.building = false;
                        st.pendingMeshKey = '';
                    }
                }
            }

            if (this._disposed || gen !== this._surfaceBuildGens.get(id) || slots.get(id) !== st || !st.enabled) {
                SURFACE_MESH_CACHE.releaseLease(this, id);
                return null;
            }
            if (!mesh) {
                SURFACE_MESH_CACHE.releaseLease(this, id);
                st.mesh = null;
                st.meshKey = '';
                st.building = false;
                st.version = (st.version || 0) + 1;
                this.render('surface-empty');
                return null;
            }
            if (!mesh._id) mesh._id = _nextMeshId++;
            st.mesh = mesh;
            st.meshKey = key;
            st.building = false;
            st.version = (st.version || 0) + 1;
            _updateSyncTracking(this, st);

            if (st.projection) {
                st.projection = Object.assign({}, st.projection, { vals: null, valid: null });
                await this.projectPointCloudToSurface(
                    st.projection.cloudId,
                    st.projection.channel,
                    Object.assign({}, st.projection.opts, { surfaceId: id, sync: noWorker })
                );
                if (this._disposed || gen !== this._surfaceBuildGens.get(id) || slots.get(id) !== st || !st.enabled) {
                    SURFACE_MESH_CACHE.releaseLease(this, id);
                    return null;
                }
            }
            this.render('surface-ready');
            return mesh;
        },

        async setIsosurface(idOrSpec = {}, maybeSpec) {
            const { id, opts } = _resolveSlotArgs(idOrSpec, maybeSpec);
            const rawSpec = (opts === undefined && typeof idOrSpec !== 'string') ? {} : opts;
            if (rawSpec === false || (rawSpec && rawSpec.enabled === false)) {
                this.removeSurface(id);
                return null;
            }
            const spec = Object.assign({}, rawSpec || {}, { source: 'isosurface' });
            if (String(spec.sign || '').toLowerCase() === 'both'
                && spec.palette === undefined
                && spec.colorMode === undefined) {
                const pOwn = spec.posOwner ?? 1;
                const nOwn = spec.negOwner ?? 2;
                spec.colorMode = 'palette';
                spec.palette = { [pOwn]: '#2166ac', [nOwn]: '#b2182b' };
            }
            return this.setSurface(id, spec);
        },

        updateSurfaceStyle(idOrPartial = {}, maybePartial) {
            if (this._disposed) return false;
            const { id, opts } = _resolveSlotArgs(idOrPartial, maybePartial);
            const st = _lookupSurfaceSlot(this, id, typeof idOrPartial === 'string');
            if (!st) return false;
            const partial = (opts === undefined && typeof idOrPartial !== 'string') ? (idOrPartial || {}) : (opts || {});
            if (partial && partial.enabled === false) {
                this.removeSurface(st.id);
                return true;
            }
            if (typeof partial.order === 'number' && Number.isFinite(partial.order)) st.order = partial.order;
            if (typeof partial.opacity === 'number' && Number.isFinite(partial.opacity)) st.opacity = _clamp01(partial.opacity);
            if (typeof partial.style === 'string') st.style = partial.style === 'glass' ? 'fresnel' : partial.style;
            if (typeof partial.colorMode === 'string') st.colorMode = partial.colorMode;
            if (partial.solidColor !== undefined) st.solidColor = _parseColor3(partial.solidColor, st.solidColor);
            if (partial.palette !== undefined) {
                st.palette = partial.palette == null
                    ? null
                    : (Array.isArray(partial.palette) ? partial.palette.slice() : Object.assign({}, partial.palette));
                st.paletteVersion = (st.paletteVersion || 0) + 1;
                if (partial.colorMode === undefined && st.palette != null) st.colorMode = 'palette';
            }
            if (partial.categoryVisible && typeof partial.categoryVisible === 'object') {
                if (!st.categoryVisible) st.categoryVisible = {};
                for (const k of Object.keys(partial.categoryVisible)) st.categoryVisible[k] = partial.categoryVisible[k] !== false;
                st.paletteVersion = (st.paletteVersion || 0) + 1;
            }
            if (partial.categoryOpacity && typeof partial.categoryOpacity === 'object') {
                if (!st.categoryOpacity) st.categoryOpacity = {};
                for (const k of Object.keys(partial.categoryOpacity)) {
                    const ov = Number(partial.categoryOpacity[k]);
                    if (Number.isFinite(ov)) st.categoryOpacity[k] = _clamp01(ov);
                }
                st.paletteVersion = (st.paletteVersion || 0) + 1;
            }
            if (typeof partial.colormap === 'string') st.colormap = partial.colormap;
            if (partial.reverse !== undefined) st.reverse = !!partial.reverse;
            if (typeof partial.vmin === 'number' && Number.isFinite(partial.vmin)) st.vmin = partial.vmin;
            if (typeof partial.vmax === 'number' && Number.isFinite(partial.vmax)) st.vmax = partial.vmax;
            const nextSo = partial.scalarOpacity !== undefined ? partial.scalarOpacity : partial.opacityByScalar;
            if (nextSo !== undefined) st.scalarOpacity = _normScalarOpacity(nextSo, st.scalarOpacity);
            if (partial.clipCap !== undefined) {
                st.clipCap = (partial.clipCap === false || partial.clipCap === 'none') ? false
                    : (partial.clipCap === 'interior' ? 'interior' : 'planar');
            }
            if (partial.clipCapColor !== undefined) {
                st.clipCapColor = partial.clipCapColor == null ? null : _parseColor3(partial.clipCapColor, st.solidColor);
            }
            if (partial.wireframeAlpha === null) st.wireframeAlpha = null;
            else if (typeof partial.wireframeAlpha === 'number' && Number.isFinite(partial.wireframeAlpha)) {
                st.wireframeAlpha = _clamp01(partial.wireframeAlpha);
            }
            if (partial.hideCartoon !== undefined) st.hideCartoon = !!partial.hideCartoon;
            st.version = (st.version || 0) + 1;
            this.render('surface-style');
            return true;
        },

        setSurfaceCategoryState(idOrUpdates = {}, maybeUpdates) {
            if (this._disposed) return false;
            const { id, opts } = _resolveSlotArgs(idOrUpdates, maybeUpdates);
            const st = _lookupSurfaceSlot(this, id, typeof idOrUpdates === 'string');
            if (!st) return false;
            const updates = (opts === undefined && typeof idOrUpdates !== 'string') ? (idOrUpdates || {}) : (opts || {});
            if (!st.categoryVisible) st.categoryVisible = {};
            if (!st.categoryOpacity) st.categoryOpacity = {};
            if (updates.visible && typeof updates.visible === 'object') {
                for (const k of Object.keys(updates.visible)) {
                    st.categoryVisible[k] = updates.visible[k] !== false;
                }
            }
            const opMap = updates.opacity || updates.opacities;
            if (opMap && typeof opMap === 'object') {
                for (const k of Object.keys(opMap)) {
                    const ov = Number(opMap[k]);
                    if (Number.isFinite(ov)) st.categoryOpacity[k] = _clamp01(ov);
                }
            }
            if (updates.colors && typeof updates.colors === 'object') {
                if (!st.palette) st.palette = {};
                if (Array.isArray(st.palette)) {
                    for (const k of Object.keys(updates.colors)) {
                        const idx = Number(k);
                        if (Number.isInteger(idx) && idx >= 0) st.palette[idx] = updates.colors[k];
                    }
                } else {
                    Object.assign(st.palette, updates.colors);
                }
                if (st.colorMode === 'solid' || st.colorMode === 'residue') st.colorMode = 'palette';
            }
            st.paletteVersion = (st.paletteVersion || 0) + 1;
            st.version = (st.version || 0) + 1;
            this.render('surface-category');
            return true;
        },

        removeSurface(id = 'default') {
            const key = (typeof id === 'string' ? id.trim() : String(id || '')) || 'default';
            SURFACE_MESH_CACHE.releaseLease(this, key);
            if (!this._surfaceLayers) return false;
            if (this._surfaceBuildGens) {
                this._surfaceBuildGens.set(key, (this._surfaceBuildGens.get(key) || 0) + 1);
            }
            if (this._surfaceInFlightGens) this._surfaceInFlightGens.set(key, 0);
            const existed = this._surfaceLayers.delete(key);
            _syncLegacySurfaceRef(this);
            const layers = (typeof window !== 'undefined') ? window.py2dmolLayers : null;
            if (layers && typeof layers.releaseSurface === 'function') layers.releaseSurface(this, key);
            _maybeReleaseOwnerIfEmpty(this);
            if (existed) this.render('surface-clear');
            return existed;
        },

        clearSurface(id) {
            if (id !== undefined && id !== null) {
                return this.removeSurface(String(id).trim() || 'default');
            }
            SURFACE_MESH_CACHE.releaseOwner(this);
            if (this._surfaceLayers) {
                const keys = Array.from(this._surfaceLayers.keys());
                for (let i = 0; i < keys.length; i++) {
                    const k = keys[i];
                    if (this._surfaceBuildGens) this._surfaceBuildGens.set(k, (this._surfaceBuildGens.get(k) || 0) + 1);
                    if (this._surfaceInFlightGens) this._surfaceInFlightGens.set(k, 0);
                }
                this._surfaceLayers.clear();
                this._surfaceLayer = null;
                const layers = (typeof window !== 'undefined') ? window.py2dmolLayers : null;
                if (layers && typeof layers.releaseSurface === 'function') {
                    for (let i = 0; i < keys.length; i++) layers.releaseSurface(this, keys[i]);
                }
            }
            this._surfaceLayer = null;
            _maybeReleaseOwnerIfEmpty(this);
            this.render('surface-clear');
            return true;
        },

        getSurface(id) {
            const slots = this._surfaceLayers;
            let st = null;
            if (id !== undefined && id !== null) {
                const key = String(id).trim() || 'default';
                st = slots ? slots.get(key) : null;
            } else {
                st = (slots && slots.get('default')) || this._surfaceLayer || (slots && slots.values().next().value) || null;
            }
            if (!st) return null;
            const slotId = st.id || 'default';
            const cur = this._surfaceBuildGens ? (this._surfaceBuildGens.get(slotId) || 0) : 0;
            const fl = this._surfaceInFlightGens ? (this._surfaceInFlightGens.get(slotId) || 0) : 0;
            return _summarizeSurface(st, !!(fl && fl === cur));
        },

        getSurfaces() {
            const out = {};
            if (!this._surfaceLayers) return out;
            for (const [k, st] of this._surfaceLayers) {
                const cur = this._surfaceBuildGens ? (this._surfaceBuildGens.get(k) || 0) : 0;
                const fl = this._surfaceInFlightGens ? (this._surfaceInFlightGens.get(k) || 0) : 0;
                const sum = _summarizeSurface(st, !!(fl && fl === cur));
                if (sum) out[k] = sum;
            }
            return out;
        },

        surfaceMeshCacheStats() {
            return SURFACE_MESH_CACHE.meshCacheStats();
        },

        configureSurfaceMeshCache(opts) {
            return SURFACE_MESH_CACHE.setConfig(opts);
        },

        _syncSurfaceForCurrentFrame() {
            if (this._disposed || !this._surfaceLayers || this._surfaceLayers.size === 0) return;
            const shownSig = (this.shownObjects instanceof Set && this.shownObjects.size > 0)
                ? Array.from(this.shownObjects).join('|') : '';
            const curFrameIdx = (typeof this._parkedFrameIndex === 'function' && this.currentObjectName)
                ? this._parkedFrameIndex(this.currentObjectName)
                : (this.currentFrame >= 0 ? this.currentFrame : 0);
            const alignSig = _currentSurfaceAlignSig(this, shownSig);
            const pendingSlots = [];
            for (const [slotId, st] of this._surfaceLayers) {
                if (!st || !st.enabled || st.atomSource === 'explicit' || st.source === 'isosurface') continue;
                const cur = this._surfaceBuildGens ? (this._surfaceBuildGens.get(slotId) || 0) : 0;
                const fl = this._surfaceInFlightGens ? (this._surfaceInFlightGens.get(slotId) || 0) : 0;
                if (fl && fl === cur) continue;
                if (st._syncObj === this.currentObjectName
                    && st._syncFrameIdx === curFrameIdx
                    && st._syncShownSig === shownSig
                    && st._syncCoordsRef === this.coords
                    && st._syncAlignSig === alignSig
                    && st.mesh) {
                    continue;
                }
                pendingSlots.push([slotId, st]);
            }
            // Early return BEFORE building/copying any resolved, aligned, or merged frame
            if (pendingSlots.length === 0) return;

            for (let i = 0; i < pendingSlots.length; i++) {
                const [slotId, st] = pendingSlots[i];
                st._syncObj = this.currentObjectName;
                st._syncFrameIdx = curFrameIdx;
                st._syncShownSig = shownSig;
                st._syncCoordsRef = this.coords;
                st._syncAlignSig = alignSig;
                const resolved = _resolveGaussianSurfaceInput(this, st);
                if (!resolved) continue;
                if (st.meshKey === resolved.key && st.mesh) continue;
                void this.setSurface(slotId, st, resolved).catch(() => {});
            }
        },
    },
});
}());
