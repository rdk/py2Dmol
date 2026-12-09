// ============================================================================
// src/parts/surface.js
// --------------------
// AI Context: GAUSSIAN & ISOSURFACE MOLECULAR SURFACE STATE, SLOTS & DISPATCH
// - Registers setSurface, setIsosurface, updateSurfaceStyle,
//   setSurfaceCategoryState, removeSurface, clearSurface, getSurface, and
//   getSurfaces on Pseudo3DRenderer.prototype via window.py2dmolMolParts.
// - Supports multiple concurrent named surface slots (e.g. 'protein' glass skin
//   + 'pockets' colored cavity blobs + 'electro' scalar-field isosurfaces).
// - Preserves 100% backward compatibility with single-surface setSurface(opts)
//   and clearSurface() calling patterns ('default' slot).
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

const MAX_SURFACE_LRU = 24;
const MAX_SHARED_SURFACE_LRU = 16;
const SHARED_SURFACE_CACHE = new Map();
const SHARED_INFLIGHT = new Map();
const STD_PEP_SET = new Set([
    'ALA', 'ARG', 'ASN', 'ASP', 'CYS', 'GLN', 'GLU', 'GLY', 'HIS', 'ILE',
    'LEU', 'LYS', 'MET', 'MSE', 'PHE', 'PRO', 'HYP', 'SER', 'THR', 'TRP',
    'TYR', 'VAL', 'SEC', 'PYL', 'UNK',
]);
let _nextMeshId = 1;
let _nextExplicitId = 1;
let _nextIsoId = 1;

function _getSharedMesh(key) {
    if (!key) return null;
    const mesh = SHARED_SURFACE_CACHE.get(key);
    if (!mesh) return null;
    SHARED_SURFACE_CACHE.delete(key);
    SHARED_SURFACE_CACHE.set(key, mesh);
    return mesh;
}

function _putSharedMesh(key, mesh) {
    if (!key || !mesh) return;
    SHARED_SURFACE_CACHE.delete(key);
    SHARED_SURFACE_CACHE.set(key, mesh);
    while (SHARED_SURFACE_CACHE.size > MAX_SHARED_SURFACE_LRU) {
        const oldestKey = SHARED_SURFACE_CACHE.keys().next().value;
        if (oldestKey === key) break;
        SHARED_SURFACE_CACHE.delete(oldestKey);
    }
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

function _normIsoSpec(o, prevSpec) {
    const src = o.field || o.grid || o;
    const base = prevSpec ? Object.assign({}, prevSpec) : {
        _isoId: _nextIsoId++,
        cloudId: null,
        channel: null,
        points: null,
        values: null,
        dims: null,
        origin: null,
        spacing: null,
        iso: 0.25,
        sign: null,
        smoothPasses: null,
        splatRadius: null,
        posOwner: 1,
        negOwner: 2,
        maxPoints: 1400000,
    };
    const geomChanged = (src.points !== undefined || src.values !== undefined || src.dims !== undefined
        || o.cloudId !== undefined || o.channel !== undefined);
    if (geomChanged) base._isoId = _nextIsoId++;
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
    if (src.origin !== undefined) {
        base.origin = (Array.isArray(src.origin) || ArrayBuffer.isView(src.origin)) ? Array.from(src.origin).slice(0, 3) : null;
    }
    if (src.spacing !== undefined) base.spacing = src.spacing;
    if (o.iso !== undefined && Number.isFinite(Number(o.iso))) base.iso = Number(o.iso);
    else if (src.iso !== undefined && Number.isFinite(Number(src.iso))) base.iso = Number(src.iso);
    if (typeof (o.sign || src.sign) === 'string') base.sign = String(o.sign || src.sign).toLowerCase();
    if (o.smoothPasses !== undefined || src.smoothPasses !== undefined) {
        base.smoothPasses = (o.smoothPasses ?? src.smoothPasses) | 0;
    }
    if (o.splatRadius !== undefined || src.splatRadius !== undefined) {
        const sr = Number(o.splatRadius ?? src.splatRadius);
        if (Number.isFinite(sr) && sr > 0) base.splatRadius = sr;
    }
    if (typeof (o.posOwner ?? src.posOwner) === 'number') base.posOwner = (o.posOwner ?? src.posOwner) | 0;
    if (typeof (o.negOwner ?? src.negOwner) === 'number') base.negOwner = (o.negOwner ?? src.negOwner) | 0;
    if (typeof (o.maxPoints ?? src.maxPoints) === 'number') {
        const mp = Number(o.maxPoints ?? src.maxPoints);
        if (Number.isFinite(mp)) base.maxPoints = Math.min(20000000, Math.max(4096, Math.floor(mp)));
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
        excludeLigands: true,
        includeShortPeptides: false,
        chains: null,
        atomSource: 'auto',
        explicitAtoms: null,
        isoSpec: null,
        projection: null,
        mesh: null,
        meshKey: '',
        building: false,
        version: 1,
    };
    const o = raw || {};
    const out = Object.assign({}, base);
    out.id = slotId || out.id || 'default';
    out.categoryVisible = _cloneNumMap(base.categoryVisible);
    out.categoryOpacity = _cloneNumMap(base.categoryOpacity);
    out.projection = base.projection ? Object.assign({}, base.projection) : null;

    const hasIsoSpec = o.source === 'isosurface' || o.field !== undefined || o.grid !== undefined
        || o.points !== undefined || o.dims !== undefined || o.cloudId !== undefined;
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
            _expId: _nextExplicitId++,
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
    return { _expId: _nextExplicitId++, coords, owners: ownArr, chains: chArr, chainNames: chDict, caOnly: false, nResidues: n };
}

function _hashStrArr(h, arr) {
    if (!arr || !arr.length) return h;
    h = Math.imul(h ^ arr.length, 16777619) >>> 0;
    for (let i = 0; i < arr.length; i++) {
        const s = arr[i];
        if (!s) continue;
        h = Math.imul(h ^ s.charCodeAt(0), 16777619) >>> 0;
        if (s.length > 1) h = Math.imul(h ^ s.charCodeAt(s.length - 1), 16777619) >>> 0;
    }
    return h;
}

function _coordsStamp(coords, heavy, frame) {
    if (!coords || !coords.length) return '0';
    const n = coords.length;
    const hCoords = heavy && heavy.coords ? heavy.coords : null;
    const hLen = hCoords ? hCoords.length : 0;
    const pTypes = frame ? frame.position_types : null;
    const fChains = frame ? frame.chains : null;
    const c0 = coords[0];
    const cLast = coords[n - 1];
    const cached = frame && frame._surfStampCache;
    if (cached && cached.coords === coords && cached.heavy === heavy && cached.hCoords === hCoords
        && cached.pTypes === pTypes && cached.fChains === fChains
        && cached.n === n && cached.hLen === hLen && cached.c0 === c0 && cached.cLast === cLast) {
        return cached.stamp;
    }
    let h = 2166136261 >>> 0;
    h = Math.imul(h ^ n, 16777619) >>> 0;
    for (let i = 0; i < n; i++) {
        const p = coords[i];
        if (!p) continue;
        const x = Array.isArray(p) ? p[0] : p.x;
        const y = Array.isArray(p) ? p[1] : p.y;
        const z = Array.isArray(p) ? p[2] : p.z;
        if (Number.isFinite(x) && Number.isFinite(y) && Number.isFinite(z)) {
            h = Math.imul(h ^ Math.round(x * 100), 16777619) >>> 0;
            h = Math.imul(h ^ Math.round(y * 100), 16777619) >>> 0;
            h = Math.imul(h ^ Math.round(z * 100), 16777619) >>> 0;
        }
    }
    if (heavy && hCoords) {
        h = Math.imul(h ^ hLen, 16777619) >>> 0;
        for (let i = 0; i < hLen; i++) {
            const v = hCoords[i];
            if (Number.isFinite(v)) h = Math.imul(h ^ Math.round(v * 100), 16777619) >>> 0;
        }
        const hOwn = heavy.owners;
        if (hOwn && hOwn.length) {
            h = Math.imul(h ^ hOwn.length, 16777619) >>> 0;
            for (let i = 0; i < hOwn.length; i++) h = Math.imul(h ^ hOwn[i], 16777619) >>> 0;
        }
        const hCh = heavy.chains;
        if (hCh && hCh.length) {
            h = Math.imul(h ^ hCh.length, 16777619) >>> 0;
            for (let i = 0; i < hCh.length; i++) h = Math.imul(h ^ hCh[i], 16777619) >>> 0;
        }
        h = _hashStrArr(h, heavy.chainNames);
        h = Math.imul(h ^ (heavy.nResidues | 0), 16777619) >>> 0;
    }
    h = _hashStrArr(h, pTypes);
    h = _hashStrArr(h, fChains);
    const stamp = `${n}:${h}:${hLen}`;
    if (frame && typeof frame === 'object') {
        try {
            frame._surfStampCache = { coords, heavy, hCoords, pTypes, fChains, n, hLen, c0, cLast, stamp };
        } catch (_) {}
    }
    return stamp;
}

function _getCanonicalSurfaceFrame(renderer) {
    if (!renderer) return null;
    if (renderer.shownObjects instanceof Set && renderer.shownObjects.size > 0 && typeof renderer._mergeObjects === 'function') {
        const active = Array.from(renderer.shownObjects);
        const sig = active.join('|');
        if (!renderer._surfMergedFrame || renderer._surfMergedCoords !== renderer.coords || renderer._surfMergedSig !== sig) {
            renderer._surfMergedCoords = renderer.coords;
            renderer._surfMergedSig = sig;
            renderer._surfMergedFrame = renderer._mergeObjects(active) || null;
        }
        if (renderer._surfMergedFrame) return renderer._surfMergedFrame;
    }
    const obj = renderer.currentObjectName && renderer.objectsData ? renderer.objectsData[renderer.currentObjectName] : null;
    if (!obj || !obj.frames || !obj.frames.length) {
        if (renderer.coords && renderer.coords.length) {
            return {
                coords: renderer.coords,
                chains: renderer.chains,
                position_types: null,
                position_names: null,
                sidechains: renderer.sidechains || null,
                heavyAtoms: null,
            };
        }
        return null;
    }
    const idx = (typeof renderer._parkedFrameIndex === 'function')
        ? renderer._parkedFrameIndex(renderer.currentObjectName)
        : (renderer.currentFrame >= 0 ? renderer.currentFrame : 0);
    if (idx < 0 || idx >= obj.frames.length) return null;
    return (typeof renderer._resolvedFrame === 'function')
        ? renderer._resolvedFrame(obj, idx)
        : obj.frames[idx];
}

function _filterHeavyAtoms(heavy, frame, st) {
    const chainFilter = st.chains && st.chains.length ? new Set(st.chains) : null;
    const exLig = st.excludeLigands;
    const types = frame ? frame.position_types : null;
    const names = frame ? frame.position_names : null;
    const defaultNRes = (heavy && heavy.nResidues > 0) ? heavy.nResidues : (frame && frame.coords ? frame.coords.length : 100);
    if (!chainFilter) {
        let dropAny = false;
        if (exLig && types && types.length) {
            for (let r = 0; r < types.length; r++) {
                if (types[r] === 'L') {
                    if (exLig === 'all') { dropAny = true; break; }
                    if (exLig === true && !(st.includeShortPeptides && names && STD_PEP_SET.has(names[r]))) {
                        dropAny = true;
                        break;
                    }
                }
            }
        }
        if (!dropAny) {
            return {
                coords: heavy.coords,
                owners: heavy.owners,
                chains: heavy.chains,
                chainNames: heavy.chainNames || [],
                caOnly: !!heavy.caOnly,
                nResidues: defaultNRes,
            };
        }
    }
    const m = heavy.owners.length;
    const srcCoords = heavy.coords;
    const srcOwners = heavy.owners;
    const srcChains = heavy.chains;
    const srcNames = heavy.chainNames || [];
    const coords = new Float32Array(m * 3);
    const owners = new Int32Array(m);
    const ChainArr = srcNames.length > 65535 ? Uint32Array : Uint16Array;
    const chains = new ChainArr(m);
    const chDict = [];
    const chMap = new Map();
    const retainedOwners = new Set();
    let outN = 0;
    for (let k = 0; k < m; k++) {
        const own = srcOwners[k];
        const chName = srcNames[srcChains ? srcChains[k] : 0] || 'A';
        if (chainFilter && !chainFilter.has(chName)) continue;
        if (types && own >= 0 && own < types.length && types[own] === 'L') {
            if (exLig === 'all') continue;
            if (exLig === true && !(st.includeShortPeptides && names && STD_PEP_SET.has(names[own]))) continue;
        }
        let cid = chMap.get(chName);
        if (cid === undefined) { cid = chDict.length; chDict.push(chName); chMap.set(chName, cid); }
        const k3 = k * 3;
        const o3 = outN * 3;
        coords[o3] = srcCoords[k3];
        coords[o3 + 1] = srcCoords[k3 + 1];
        coords[o3 + 2] = srcCoords[k3 + 2];
        owners[outN] = own;
        chains[outN] = cid;
        outN++;
        if (own >= 0) retainedOwners.add(own);
    }
    if (!outN) return null;
    return {
        coords: outN === m ? coords : coords.subarray(0, outN * 3),
        owners: outN === m ? owners : owners.subarray(0, outN),
        chains: outN === m ? chains : chains.subarray(0, outN),
        chainNames: chDict,
        caOnly: !!heavy.caOnly,
        nResidues: retainedOwners.size || defaultNRes,
    };
}

function _resolveAtomData(frame, st) {
    if (st.atomSource === 'explicit' && st.explicitAtoms) {
        return _filterHeavyAtoms(st.explicitAtoms, frame, { chains: st.chains, excludeLigands: false, includeShortPeptides: true });
    }
    if (!frame || !frame.coords || !frame.coords.length) return null;
    if ((st.atomSource === 'auto' || st.atomSource === 'heavyAtoms') && frame.heavyAtoms && frame.heavyAtoms.owners && frame.heavyAtoms.owners.length) {
        return _filterHeavyAtoms(frame.heavyAtoms, frame, st);
    }
    const mesher = (typeof window !== 'undefined') ? window.py2dmolSurfaceMesher : null;
    if (!mesher || typeof mesher.collectModeAAtoms !== 'function') return null;
    return mesher.collectModeAAtoms(frame, {
        excludeLigands: st.excludeLigands,
        includeShortPeptides: st.includeShortPeptides,
        chains: st.chains,
    });
}

function _resolveIsoFieldSpec(renderer, st) {
    const isoSpec = st && st.isoSpec;
    if (!isoSpec) return null;
    if (isoSpec.dims && isoSpec.values) {
        return {
            dims: isoSpec.dims,
            origin: isoSpec.origin,
            spacing: isoSpec.spacing,
            values: isoSpec.values,
            iso: isoSpec.iso,
            sign: isoSpec.sign,
            smoothPasses: isoSpec.smoothPasses,
            maxPoints: isoSpec.maxPoints,
            posOwner: isoSpec.posOwner,
            negOwner: isoSpec.negOwner,
        };
    }
    let points = isoSpec.points;
    let values = isoSpec.values;
    if ((!points || !values) && isoSpec.cloudId && renderer && renderer._pointLayers) {
        const cloud = renderer._pointLayers.get(String(isoSpec.cloudId));
        if (cloud) {
            points = cloud.positions;
            const chName = isoSpec.channel || cloud.activeChannel || Object.keys(cloud.channels)[0];
            const ch = chName ? cloud.channels[chName] : null;
            values = ch ? ch.values : null;
        }
    }
    if (!points || !values) return null;
    return {
        points,
        values,
        spacing: isoSpec.spacing,
        iso: isoSpec.iso,
        sign: isoSpec.sign,
        smoothPasses: isoSpec.smoothPasses,
        splatRadius: isoSpec.splatRadius,
        maxPoints: isoSpec.maxPoints,
        posOwner: isoSpec.posOwner,
        negOwner: isoSpec.negOwner,
    };
}

function _buildKeyFor(frame, st, renderer) {
    if (st.source === 'isosurface' && st.isoSpec) {
        const is = st.isoSpec;
        let cloudTag = `id:${is._isoId || 0}`;
        if (is.cloudId && renderer && renderer._pointLayers) {
            const c = renderer._pointLayers.get(String(is.cloudId));
            if (c) {
                const ch = is.channel || c.activeChannel || '';
                cloudTag = `cl:${c.id}:${c.seq}:${c.geomVersion}:${ch}`;
            }
        }
        return `iso|${cloudTag}|${is.iso}|${is.sign || ''}|${is.spacing || ''}|${is.smoothPasses ?? ''}|${is.splatRadius ?? ''}|${is.posOwner}|${is.negOwner}`;
    }
    const srcTag = (st.atomSource === 'auto' && frame && frame.heavyAtoms) ? 'B' : st.atomSource;
    const chTag = st.chains ? st.chains.join(',') : '*';
    const stamp = (st.atomSource === 'explicit' && st.explicitAtoms)
        ? `exp:${st.explicitAtoms._expId || 0}`
        : (frame ? _coordsStamp(frame.coords, frame.heavyAtoms, frame) : 'exp');
    return `${st.sigma}|${st.iso}|${st.spacing}|${st.softProbe ? 1 : 0}|${st.adaptSmall ? 1 : 0}|${st.caOnly ? 1 : 0}|${st.excludeLigands}|${st.includeShortPeptides ? 1 : 0}|${srcTag}|${chTag}|${stamp}`;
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

function _getCachedMesh(renderer, frameKey, buildKey) {
    if (!renderer._surfaceCache || !frameKey) return null;
    const byKey = renderer._surfaceCache.get(frameKey);
    const mesh = byKey ? byKey.get(buildKey) : null;
    if (mesh && renderer._surfaceLru) {
        const lru = renderer._surfaceLru;
        for (let i = lru.length - 1; i >= 0; i--) {
            if (lru[i].frame === frameKey && lru[i].key === buildKey) {
                lru.splice(i, 1);
                break;
            }
        }
        lru.push({ frame: frameKey, key: buildKey });
    }
    return mesh || null;
}

function _putCachedMesh(renderer, frameKey, buildKey, mesh) {
    if (!frameKey || !mesh) return;
    if (!renderer._surfaceCache) renderer._surfaceCache = new WeakMap();
    if (!renderer._surfaceLru) renderer._surfaceLru = [];
    let byKey = renderer._surfaceCache.get(frameKey);
    if (!byKey) {
        byKey = new Map();
        renderer._surfaceCache.set(frameKey, byKey);
    }
    byKey.set(buildKey, mesh);
    const lru = renderer._surfaceLru;
    for (let i = lru.length - 1; i >= 0; i--) {
        if (lru[i].frame === frameKey && lru[i].key === buildKey) lru.splice(i, 1);
    }
    lru.push({ frame: frameKey, key: buildKey });
    while (lru.length > MAX_SURFACE_LRU) {
        const ev = lru.shift();
        const m = renderer._surfaceCache.get(ev.frame);
        if (m) {
            m.delete(ev.key);
            if (m.size === 0) renderer._surfaceCache.delete(ev.frame);
        }
    }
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
        async setSurface(idOrOpts = {}, maybeOpts) {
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

            const frame = st.source === 'isosurface' ? null : _getCanonicalSurfaceFrame(this);
            const isoKeyObj = st.source === 'isosurface'
                ? (this._isoCacheKey || (this._isoCacheKey = {}))
                : null;
            const frameKey = st.source === 'isosurface'
                ? isoKeyObj
                : ((st.atomSource === 'explicit' && st.explicitAtoms) ? st.explicitAtoms : frame);
            const key = _buildKeyFor(frame, st, this);
            const curGen = this._surfaceBuildGens.get(id) || 0;
            const inFlight = this._surfaceInFlightGens.get(id) || 0;

            // Preserve in-flight build or cached mesh when only style/colormap/opacity options change
            if (prev && prev.enabled && prev.meshKey === key && (prev.mesh || (inFlight && inFlight === curGen))) {
                _applyStylePreserveMesh(prev, st);
                _syncLegacySurfaceRef(this);
                if (prev.mesh) this.render('surface-style');
                return prev.mesh;
            }

            slots.set(id, st);
            _syncLegacySurfaceRef(this);

            const canShare = (st.source !== 'isosurface' && st.atomSource !== 'explicit');
            let cached = _getCachedMesh(this, frameKey, key);
            if (!cached && canShare) {
                cached = _getSharedMesh(key);
                if (cached) _putCachedMesh(this, frameKey, key, cached);
            }
            if (cached) {
                if (!cached._id) cached._id = _nextMeshId++;
                st.mesh = cached;
                st.meshKey = key;
                st.building = false;
                st.version = (st.version || 0) + 1;
                if (st.projection) {
                    st.projection = Object.assign({}, st.projection, { vals: null, valid: null });
                    await this.projectPointCloudToSurface(
                        st.projection.cloudId,
                        st.projection.channel,
                        Object.assign({}, st.projection.opts, { surfaceId: id, sync: rawOpts && rawOpts.sync })
                    );
                    if (this._disposed || slots.get(id) !== st || !st.enabled) return null;
                }
                this.render('surface-ready');
                return cached;
            }

            const gen = curGen + 1;
            this._surfaceBuildGens.set(id, gen);
            this._surfaceInFlightGens.set(id, gen);
            st.meshKey = key;
            st.building = true;

            const workers = (typeof window !== 'undefined') ? window.py2dmolWorkers : null;
            const mesher = (typeof window !== 'undefined') ? window.py2dmolSurfaceMesher : null;
            const cancelKey = 'surf:' + (this.viewerId || 'default') + ':' + id;
            const noWorker = !!(rawOpts && rawOpts.sync);
            let mesh = null;

            try {
                if (st.source === 'isosurface') {
                    const fieldSpec = _resolveIsoFieldSpec(this, st);
                    if (!fieldSpec) {
                        st.mesh = null;
                        st.meshKey = '';
                        st.building = false;
                        this.render('surface-empty');
                        return null;
                    }
                    const isoSpecNow = st.isoSpec || {};
                    const isoOpts = {
                        iso: isoSpecNow.iso,
                        sign: isoSpecNow.sign,
                        spacing: isoSpecNow.spacing,
                        smoothPasses: isoSpecNow.smoothPasses,
                        splatRadius: isoSpecNow.splatRadius,
                        posOwner: isoSpecNow.posOwner,
                        negOwner: isoSpecNow.negOwner,
                        maxPoints: isoSpecNow.maxPoints,
                        noWorker,
                        cancelKey,
                    };
                    if (!noWorker && workers && typeof workers.buildIsosurfaceAsync === 'function' && workers.isSupported()) {
                        mesh = await workers.buildIsosurfaceAsync(fieldSpec, isoOpts);
                    } else if (mesher && typeof mesher.buildScalarFieldIsosurface === 'function') {
                        mesh = mesher.buildScalarFieldIsosurface(fieldSpec, isoOpts);
                    }
                } else if (canShare && !noWorker) {
                    let sharedP = SHARED_INFLIGHT.get(key);
                    if (!sharedP) {
                        const atomData = _resolveAtomData(frame, st);
                        if (!atomData) {
                            st.mesh = null;
                            st.meshKey = '';
                            st.building = false;
                            this.render('surface-empty');
                            return null;
                        }
                        const buildOpts = {
                            sigma: st.sigma,
                            iso: st.iso,
                            spacing: st.spacing,
                            softProbe: st.softProbe,
                            adaptSmall: st.adaptSmall,
                            caOnly: st.caOnly,
                            noWorker: false,
                            cancelKey: null,
                        };
                        let pRef = null;
                        pRef = (async () => {
                            try {
                                let built = null;
                                if (workers && typeof workers.buildSurfaceAsync === 'function' && workers.isSupported()) {
                                    built = await workers.buildSurfaceAsync(atomData, buildOpts);
                                } else if (mesher && typeof mesher.buildGaussianSurface === 'function') {
                                    built = mesher.buildGaussianSurface(atomData, buildOpts);
                                }
                                if (built) {
                                    if (!built._id) built._id = _nextMeshId++;
                                    _putSharedMesh(key, built);
                                }
                                return built;
                            } finally {
                                if (SHARED_INFLIGHT.get(key) === pRef) SHARED_INFLIGHT.delete(key);
                            }
                        })();
                        sharedP = pRef;
                        SHARED_INFLIGHT.set(key, sharedP);
                    }
                    mesh = await sharedP;
                } else {
                    const atomData = _resolveAtomData(frame, st);
                    if (!atomData) {
                        st.mesh = null;
                        st.meshKey = '';
                        st.building = false;
                        this.render('surface-empty');
                        return null;
                    }
                    const buildOpts = {
                        sigma: st.sigma,
                        iso: st.iso,
                        spacing: st.spacing,
                        softProbe: st.softProbe,
                        adaptSmall: st.adaptSmall,
                        caOnly: st.caOnly,
                        noWorker,
                        cancelKey,
                    };
                    if (!noWorker && workers && typeof workers.buildSurfaceAsync === 'function' && workers.isSupported()) {
                        mesh = await workers.buildSurfaceAsync(atomData, buildOpts);
                    } else if (mesher && typeof mesher.buildGaussianSurface === 'function') {
                        mesh = mesher.buildGaussianSurface(atomData, buildOpts);
                    }
                }
            } finally {
                if (this._surfaceInFlightGens.get(id) === gen) {
                    this._surfaceInFlightGens.set(id, 0);
                    if (slots.get(id) === st) st.building = false;
                }
            }

            if (this._disposed || gen !== this._surfaceBuildGens.get(id) || slots.get(id) !== st || !st.enabled) {
                return null;
            }
            if (mesh && !mesh._id) mesh._id = _nextMeshId++;
            st.mesh = mesh;
            st.meshKey = mesh ? key : '';
            st.building = false;
            st.version = (st.version || 0) + 1;
            if (mesh) {
                _putCachedMesh(this, frameKey, key, mesh);
                if (canShare) _putSharedMesh(key, mesh);
            }

            if (mesh && st.projection) {
                st.projection = Object.assign({}, st.projection, { vals: null, valid: null });
                await this.projectPointCloudToSurface(
                    st.projection.cloudId,
                    st.projection.channel,
                    Object.assign({}, st.projection.opts, { surfaceId: id, sync: noWorker })
                );
                if (this._disposed || gen !== this._surfaceBuildGens.get(id) || slots.get(id) !== st || !st.enabled) {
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

        _syncSurfaceForCurrentFrame() {
            if (!this._surfaceLayers || this._surfaceLayers.size === 0) return;
            const shownSig = (this.shownObjects instanceof Set) ? Array.from(this.shownObjects).join('|') : '';
            const curFrameIdx = (typeof this._parkedFrameIndex === 'function' && this.currentObjectName)
                ? this._parkedFrameIndex(this.currentObjectName)
                : (this.currentFrame >= 0 ? this.currentFrame : 0);
            const frame = _getCanonicalSurfaceFrame(this);
            if (!frame) return;
            for (const [slotId, st] of this._surfaceLayers) {
                if (!st || !st.enabled || st.atomSource === 'explicit' || st.source === 'isosurface') continue;
                const cur = this._surfaceBuildGens ? (this._surfaceBuildGens.get(slotId) || 0) : 0;
                const fl = this._surfaceInFlightGens ? (this._surfaceInFlightGens.get(slotId) || 0) : 0;
                if (fl && fl === cur) continue;
                if (st._syncObj === this.currentObjectName && st._syncFrameIdx === curFrameIdx
                    && st._syncShownSig === shownSig && st._syncCoordsRef === this.coords && st.mesh) {
                    continue;
                }
                st._syncObj = this.currentObjectName;
                st._syncFrameIdx = curFrameIdx;
                st._syncShownSig = shownSig;
                st._syncCoordsRef = this.coords;
                const key = _buildKeyFor(frame, st, this);
                if (st.meshKey === key) continue;
                void this.setSurface(slotId, st).catch(() => {});
            }
        },
    },
});
}());
