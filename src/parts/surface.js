// ============================================================================
// src/parts/surface.js
// --------------------
// AI Context: GAUSSIAN MOLECULAR SURFACE STATE, CACHE & WORKER DISPATCH
// - Registers setSurface, updateSurfaceStyle, clearSurface, and getSurface on
//   Pseudo3DRenderer.prototype via window.py2dmolMolParts.
// - Supports Dual Heavy-Atom Mode A (zero-burden reconstruction via mesher) and
//   Mode B (opt-in frame.heavyAtoms), plus explicit atomSource override.
// - Gaussian Surface Nets mesher & 3-scale enclosure AO adapted from molart
//   (https://github.com/martin-steinegger/molart, src/geometry/surface.ts,
//   MIT License) by Martin Steinegger.
// ============================================================================
(function () {
'use strict';

const SURFACE_PRESETS = {
    coarse: { sigma: 2.3, iso: 0.9, spacing: 1.45, softProbe: false },
    standard: { sigma: 1.9, iso: 1.0, spacing: 1.1, softProbe: false },
    detailed: { sigma: 1.55, iso: 1.05, spacing: 0.85, softProbe: false },
    sas: { sigma: 2.05, iso: 0.72, spacing: 1.0, softProbe: true },
};

const MAX_SURFACE_LRU = 16;
let _nextMeshId = 1;
let _nextExplicitId = 1;

function _clamp01(v) {
    return Math.max(0, Math.min(1, v));
}

function _parseColor3(c, fallback) {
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

function _normSurfaceStyle(raw, prev) {
    const base = prev || {
        enabled: true,
        opacity: 0.72,
        style: 'shaded',
        colorMode: 'residue',
        solidColor: [0.76, 0.80, 0.86],
        colormap: 'viridis',
        vmin: 0,
        vmax: 1,
        hideCartoon: false,
        preset: 'standard',
        sigma: 1.9,
        iso: 1.0,
        spacing: 1.1,
        softProbe: false,
        caOnly: false,
        excludeLigands: true,
        includeShortPeptides: false,
        chains: null,
        atomSource: 'auto',
        explicitAtoms: null,
        projection: null,
        mesh: null,
        meshKey: '',
        building: false,
        version: 1,
    };
    const o = raw || {};
    const out = Object.assign({}, base);
    if (o.enabled !== undefined) out.enabled = !!o.enabled;
    if (typeof o.opacity === 'number' && Number.isFinite(o.opacity)) out.opacity = _clamp01(o.opacity);
    if (typeof o.style === 'string') {
        out.style = o.style === 'glass' ? 'fresnel' : o.style;
    }
    if (typeof o.colorMode === 'string') out.colorMode = o.colorMode;
    if (o.solidColor !== undefined) out.solidColor = _parseColor3(o.solidColor, out.solidColor);
    if (typeof o.colormap === 'string') out.colormap = o.colormap;
    if (typeof o.vmin === 'number' && Number.isFinite(o.vmin)) out.vmin = o.vmin;
    if (typeof o.vmax === 'number' && Number.isFinite(o.vmax)) out.vmax = o.vmax;
    if (o.hideCartoon !== undefined) out.hideCartoon = !!o.hideCartoon;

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
    if (o.caOnly !== undefined) out.caOnly = !!o.caOnly;
    if (o.excludeLigands !== undefined) out.excludeLigands = o.excludeLigands;
    if (o.includeShortPeptides !== undefined) out.includeShortPeptides = !!o.includeShortPeptides;
    const explicitChainLabels = o.atomChains || (
        (o.atomSource === 'explicit' || (o.atoms && !o.atomSource)) && o.atoms && Array.isArray(o.chains)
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
        const chDict = Array.isArray(atoms.chainNames) ? atoms.chainNames.slice() : ['A'];
        return {
            _expId: _nextExplicitId++,
            coords: new Float32Array(atoms.coords),
            owners: atoms.owners ? new Int32Array(atoms.owners) : new Int32Array((atoms.coords.length / 3) | 0).fill(-1),
            chains: atoms.chains
                ? (chDict.length > 65535 ? new Uint32Array(atoms.chains) : new Uint16Array(atoms.chains))
                : new Uint16Array((atoms.coords.length / 3) | 0),
            chainNames: chDict,
            caOnly: !!atoms.caOnly,
            nResidues: atoms.nResidues | 0,
        };
    }
    let n = 0;
    if (ArrayBuffer.isView(atoms)) {
        n = (atoms.length / 3) | 0;
        coords = new Float32Array(atoms.buffer ? atoms : atoms);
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

function _coordsStamp(coords, heavy) {
    if (!coords || !coords.length) return '0';
    let h = 2166136261 >>> 0;
    const n = coords.length;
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
    const hLen = heavy && heavy.coords ? heavy.coords.length : 0;
    return `${n}:${h}:${hLen}`;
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
    if (!chainFilter && exLig === false) {
        return {
            coords: heavy.coords,
            owners: heavy.owners,
            chains: heavy.chains,
            chainNames: heavy.chainNames || [],
            caOnly: false,
            nResidues: (heavy && heavy.nResidues > 0) ? heavy.nResidues : (frame && frame.coords ? frame.coords.length : 100),
        };
    }
    const m = heavy.owners.length;
    const coords = [];
    const owners = [];
    const chains = [];
    const chDict = [];
    const chMap = new Map();
    const srcNames = heavy.chainNames || [];
    const srcCoords = heavy.coords;
    const retainedOwners = new Set();
    const stdPep = new Set([
        'ALA', 'ARG', 'ASN', 'ASP', 'CYS', 'GLN', 'GLU', 'GLY', 'HIS', 'ILE',
        'LEU', 'LYS', 'MET', 'MSE', 'PHE', 'PRO', 'HYP', 'SER', 'THR', 'TRP',
        'TYR', 'VAL', 'SEC', 'PYL', 'UNK',
    ]);
    for (let k = 0; k < m; k++) {
        const own = heavy.owners[k];
        const chName = srcNames[heavy.chains ? heavy.chains[k] : 0] || 'A';
        if (chainFilter && !chainFilter.has(chName)) continue;
        if (types && own >= 0 && own < types.length && types[own] === 'L') {
            if (exLig === 'all') continue;
            if (exLig === true && !(st.includeShortPeptides && names && stdPep.has(names[own]))) continue;
        }
        let cid = chMap.get(chName);
        if (cid === undefined) { cid = chDict.length; chDict.push(chName); chMap.set(chName, cid); }
        const k3 = k * 3;
        coords.push(srcCoords[k3], srcCoords[k3 + 1], srcCoords[k3 + 2]);
        owners.push(own);
        if (own >= 0) retainedOwners.add(own);
        chains.push(cid);
    }
    if (!owners.length) return null;
    const ChainArr = chDict.length > 65535 ? Uint32Array : Uint16Array;
    return {
        coords: new Float32Array(coords),
        owners: new Int32Array(owners),
        chains: new ChainArr(chains),
        chainNames: chDict,
        caOnly: false,
        nResidues: retainedOwners.size || ((heavy && heavy.nResidues > 0) ? heavy.nResidues : (frame && frame.coords ? frame.coords.length : 100)),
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

function _buildKeyFor(frame, st) {
    const srcTag = (st.atomSource === 'auto' && frame && frame.heavyAtoms) ? 'B' : st.atomSource;
    const chTag = st.chains ? st.chains.join(',') : '*';
    const stamp = (st.atomSource === 'explicit' && st.explicitAtoms)
        ? `exp:${st.explicitAtoms._expId || 0}`
        : (frame ? _coordsStamp(frame.coords, frame.heavyAtoms) : 'exp');
    return `${st.sigma}|${st.iso}|${st.spacing}|${st.softProbe ? 1 : 0}|${st.caOnly ? 1 : 0}|${st.excludeLigands}|${st.includeShortPeptides ? 1 : 0}|${srcTag}|${chTag}|${stamp}`;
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

(window.py2dmolMolParts = window.py2dmolMolParts || []).push({
    name: 'surface',
    proto: {
        async setSurface(opts = {}) {
            if (opts === false || (opts && opts.enabled === false)) {
                this.clearSurface();
                return null;
            }
            if (this.useGPU === false || this.drawMode === true || (typeof window !== 'undefined' && !window.py2dmolLayers && window.py2dmolCartoonPaint)) {
                if (!this._warnedNoLayerSurf && typeof console !== 'undefined' && console.warn) {
                    this._warnedNoLayerSurf = true;
                    console.warn('py2Dmol.setSurface: Gaussian surface requires WebGL2 (GPU mode)');
                }
                return null;
            }
            const prev = this._surfaceLayer;
            const st = _normSurfaceStyle(opts, prev);
            st.enabled = true;

            const frame = _getCanonicalSurfaceFrame(this);
            const frameKey = (st.atomSource === 'explicit' && st.explicitAtoms) ? st.explicitAtoms : frame;
            const key = _buildKeyFor(frame, st);

            // Preserve in-flight build for the same geometry when only style/opacity options change
            if (prev && prev.enabled && prev.meshKey === key && (prev.mesh || (this._surfaceInFlightGen && this._surfaceInFlightGen === this._surfaceBuildGen))) {
                prev.opacity = st.opacity;
                prev.style = st.style;
                prev.colorMode = st.colorMode;
                prev.solidColor = st.solidColor;
                prev.colormap = st.colormap;
                prev.vmin = st.vmin;
                prev.vmax = st.vmax;
                prev.hideCartoon = st.hideCartoon;
                prev.version = (prev.version || 0) + 1;
                if (prev.mesh) this.render('surface-style');
                return prev.mesh;
            }

            this._surfaceLayer = st;

            const cached = _getCachedMesh(this, frameKey, key);
            if (cached) {
                st.mesh = cached;
                st.meshKey = key;
                st.building = false;
                st.version = (st.version || 0) + 1;
                if (st.projection) {
                    st.projection.vals = null;
                    st.projection.valid = null;
                    await this.projectPointCloudToSurface(st.projection.cloudId, st.projection.channel, Object.assign({}, st.projection.opts, { sync: opts && opts.sync }));
                }
                this.render('surface-ready');
                return cached;
            }

            const atomData = _resolveAtomData(frame, st);
            if (!atomData) {
                st.mesh = null;
                st.meshKey = '';
                st.building = false;
                this.render('surface-empty');
                return null;
            }

            const gen = (this._surfaceBuildGen = (this._surfaceBuildGen || 0) + 1);
            this._surfaceInFlightGen = gen;
            st.meshKey = key;
            st.building = true;
            const buildOpts = {
                sigma: st.sigma,
                iso: st.iso,
                spacing: st.spacing,
                softProbe: st.softProbe,
                caOnly: st.caOnly,
                noWorker: !!(opts && opts.sync),
                cancelKey: 'surf:' + (this.viewerId || 'default'),
            };

            const workers = (typeof window !== 'undefined') ? window.py2dmolWorkers : null;
            const mesher = (typeof window !== 'undefined') ? window.py2dmolSurfaceMesher : null;
            let mesh = null;
            try {
                if (!buildOpts.noWorker && workers && typeof workers.buildSurfaceAsync === 'function' && workers.isSupported()) {
                    mesh = await workers.buildSurfaceAsync(atomData, buildOpts);
                } else if (mesher && typeof mesher.buildGaussianSurface === 'function') {
                    mesh = mesher.buildGaussianSurface(atomData, buildOpts);
                }
            } finally {
                if (this._surfaceInFlightGen === gen) {
                    this._surfaceInFlightGen = 0;
                    if (this._surfaceLayer === st) st.building = false;
                }
            }

            if (this._disposed || gen !== this._surfaceBuildGen || !this._surfaceLayer || !this._surfaceLayer.enabled) {
                return null;
            }
            if (mesh) mesh._id = _nextMeshId++;
            st.mesh = mesh;
            st.meshKey = mesh ? key : '';
            st.building = false;
            st.version = (st.version || 0) + 1;
            if (mesh) _putCachedMesh(this, frameKey, key, mesh);

            if (mesh && st.projection) {
                st.projection.vals = null;
                st.projection.valid = null;
                await this.projectPointCloudToSurface(st.projection.cloudId, st.projection.channel, Object.assign({}, st.projection.opts, { sync: buildOpts.noWorker }));
            }
            this.render('surface-ready');
            return mesh;
        },

        updateSurfaceStyle(partial = {}) {
            const st = this._surfaceLayer;
            if (!st) return false;
            if (partial && partial.enabled === false) {
                this.clearSurface();
                return true;
            }
            if (typeof partial.opacity === 'number' && Number.isFinite(partial.opacity)) st.opacity = _clamp01(partial.opacity);
            if (typeof partial.style === 'string') st.style = partial.style === 'glass' ? 'fresnel' : partial.style;
            if (typeof partial.colorMode === 'string') st.colorMode = partial.colorMode;
            if (partial.solidColor !== undefined) st.solidColor = _parseColor3(partial.solidColor, st.solidColor);
            if (typeof partial.colormap === 'string') st.colormap = partial.colormap;
            if (typeof partial.vmin === 'number' && Number.isFinite(partial.vmin)) st.vmin = partial.vmin;
            if (typeof partial.vmax === 'number' && Number.isFinite(partial.vmax)) st.vmax = partial.vmax;
            if (partial.hideCartoon !== undefined) st.hideCartoon = !!partial.hideCartoon;
            st.version = (st.version || 0) + 1;
            this.render('surface-style');
            return true;
        },

        clearSurface() {
            this._surfaceBuildGen = (this._surfaceBuildGen || 0) + 1;
            this._surfaceInFlightGen = 0;
            this._surfaceLayer = null;
            const layers = (typeof window !== 'undefined') ? window.py2dmolLayers : null;
            if (layers && typeof layers.releaseOwner === 'function' && (!this._pointLayers || this._pointLayers.size === 0)) {
                layers.releaseOwner(this);
            }
            this.render('surface-clear');
        },

        getSurface() {
            const st = this._surfaceLayer;
            if (!st || !st.enabled) return null;
            return {
                enabled: true,
                building: !!(this._surfaceInFlightGen && this._surfaceInFlightGen === this._surfaceBuildGen),
                opacity: st.opacity,
                style: st.style,
                colorMode: st.colorMode,
                colormap: st.colormap,
                vmin: st.vmin,
                vmax: st.vmax,
                hideCartoon: !!st.hideCartoon,
                preset: st.preset,
                sigma: st.sigma,
                iso: st.iso,
                spacing: st.spacing,
                softProbe: !!st.softProbe,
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
        },

        _syncSurfaceForCurrentFrame() {
            const st = this._surfaceLayer;
            if (!st || !st.enabled || st.atomSource === 'explicit') return;
            if (this._surfaceInFlightGen && this._surfaceInFlightGen === this._surfaceBuildGen) return;
            const shownSig = (this.shownObjects instanceof Set) ? Array.from(this.shownObjects).join('|') : '';
            const curFrameIdx = (typeof this._parkedFrameIndex === 'function' && this.currentObjectName)
                ? this._parkedFrameIndex(this.currentObjectName)
                : (this.currentFrame >= 0 ? this.currentFrame : 0);
            if (st._syncObj === this.currentObjectName && st._syncFrameIdx === curFrameIdx
                && st._syncShownSig === shownSig && st._syncCoordsRef === this.coords && st.mesh) {
                return;
            }
            st._syncObj = this.currentObjectName;
            st._syncFrameIdx = curFrameIdx;
            st._syncShownSig = shownSig;
            st._syncCoordsRef = this.coords;
            const frame = _getCanonicalSurfaceFrame(this);
            if (!frame) return;
            const key = _buildKeyFor(frame, st);
            if (st.meshKey === key) return;
            void this.setSurface(st).catch(() => {});
        },
    },
});
}());
