// ============================================================================
// src/cartoon/paintgl_layers.js
// ----------------------------
// AI Context: WEBGL2 AUXILIARY LAYERS COORDINATOR (FBO POOL + 6-STAGE PIPELINE)
// - Coordinates Surface, PointCloud, and Shapes sub-renderers inside paintgl's
//   existing WebGL2 context via window.py2dmolCartoonGPU._layersBridge.
// - Owns the size+MSAA bucketed FBO pool, shared dummy/colormap textures,
//   6-stage back-to-front compositing, standalone offscreen rendering, and
//   resource/owner lifecycle. Zero GPU allocations when no layers are enabled.
// ============================================================================
(function () {
'use strict';

if (typeof window === 'undefined') return;

function _bridge() {
    const G = window.py2dmolCartoonGPU;
    return (G && G._layersBridge) ? G._layersBridge : null;
}

function _aux() { return window.py2dmolLayerAux; }
function _surf() { return window.py2dmolLayerSurface; }
function _pts() { return window.py2dmolLayerPoints; }
function _shapes() { return window.py2dmolLayerShapes; }

let stLastEpoch = -1;
let handlesGl = null;
let copyLocs = null;
let lastBeginUsedFbo = false;
let unitDummyCatTex = null;
let unitDummyDepthTex = null;
let resetHookRegistered = false;

const _rotBuf = new Float32Array(9);
const _clipPlanesUpload = new Float32Array(16);

const MAX_FBO_BUCKETS = 4;
const fboPool = new Map();
const fboByHandle = new WeakMap();
let lastBucketKey = null;

const cmapTexMap = new Map();
const activeOwners = new Set();

function _canDeleteGL(gl) {
    return !!(gl && handlesGl === gl && (typeof gl.isContextLost !== 'function' || !gl.isContextLost()));
}

function _deleteFboBucket(glNow, b) {
    if (!b || !glNow) return;
    try { if (b.msaaFbo) glNow.deleteFramebuffer(b.msaaFbo); } catch (_) {}
    try { if (b.msaaColRb) glNow.deleteRenderbuffer(b.msaaColRb); } catch (_) {}
    try { if (b.msaaDepthRb) glNow.deleteRenderbuffer(b.msaaDepthRb); } catch (_) {}
    try { if (b.fbo) glNow.deleteFramebuffer(b.fbo); } catch (_) {}
    try { if (b.colorTex) glNow.deleteTexture(b.colorTex); } catch (_) {}
    try { if (b.depthTex) glNow.deleteTexture(b.depthTex); } catch (_) {}
    try { if (b.frontFbo) glNow.deleteFramebuffer(b.frontFbo); } catch (_) {}
    try { if (b.frontDepthTex) glNow.deleteTexture(b.frontDepthTex); } catch (_) {}
    try { if (b.frontDummyCol) glNow.deleteRenderbuffer(b.frontDummyCol); } catch (_) {}
    try { if (b.peelFbo) glNow.deleteFramebuffer(b.peelFbo); } catch (_) {}
    try { if (b.peelDepthTex) glNow.deleteTexture(b.peelDepthTex); } catch (_) {}
    try { if (b.peelDummyCol) glNow.deleteRenderbuffer(b.peelDummyCol); } catch (_) {}
    try { if (b.capMaskFbo) glNow.deleteFramebuffer(b.capMaskFbo); } catch (_) {}
    try { if (b.capMaskTex) glNow.deleteTexture(b.capMaskTex); } catch (_) {}
}

function _deleteAllResources(glNow) {
    const canDel = _canDeleteGL(glNow);
    if (canDel) {
        if (unitDummyCatTex) try { glNow.deleteTexture(unitDummyCatTex); } catch (_) {}
        if (unitDummyDepthTex) try { glNow.deleteTexture(unitDummyDepthTex); } catch (_) {}
        for (const b of fboPool.values()) _deleteFboBucket(glNow, b);
        for (const c of cmapTexMap.values()) {
            if (c.tex) try { glNow.deleteTexture(c.tex); } catch (_) {}
        }
    }
    const surf = _surf();
    if (surf) surf.resetGL(glNow, canDel);
    const pts = _pts();
    if (pts) pts.resetGL(glNow, canDel);
    const shapes = _shapes();
    if (shapes && typeof shapes.resetGL === 'function') shapes.resetGL(glNow);

    handlesGl = null;
    copyLocs = null;
    lastBeginUsedFbo = false;
    unitDummyCatTex = null;
    unitDummyDepthTex = null;
    fboPool.clear();
    lastBucketKey = null;
    cmapTexMap.clear();
    activeOwners.clear();
}

function _syncEpoch(B) {
    if (!resetHookRegistered) {
        resetHookRegistered = true;
        B.onResetGL((glNow) => {
            _deleteAllResources(glNow);
            stLastEpoch = -1;
        });
    }
    const ep = B.getEpoch();
    if (ep !== stLastEpoch) {
        _deleteAllResources(B.getGL());
        stLastEpoch = ep;
    }
}

function _ensurePrograms(B, gl) {
    handlesGl = gl;
    const aux = _aux();
    const surf = _surf();
    const pts = _pts();
    if (!aux || !surf || !pts) return false;
    if (!surf.ensurePrograms(B, gl, aux)) return false;
    if (!pts.ensurePrograms(B, gl, aux)) return false;

    if (!unitDummyCatTex) {
        unitDummyCatTex = gl.createTexture();
        aux.uploadRgbaTex(gl, gl.TEXTURE6, unitDummyCatTex, 1, 1, new Uint8Array([255, 255, 255, 255]), false);
    }
    if (!unitDummyDepthTex) {
        gl.activeTexture(gl.TEXTURE7);
        unitDummyDepthTex = aux.makeNearestTex(gl, gl.DEPTH_COMPONENT24, gl.DEPTH_COMPONENT, gl.UNSIGNED_INT, 1, 1);
        gl.activeTexture(gl.TEXTURE0);
    }
    return true;
}

function _ensureDepthFbo(gl, fbo, depthTex, dummyCol, w, h) {
    if (fbo) try { gl.deleteFramebuffer(fbo); } catch (_) {}
    if (depthTex) try { gl.deleteTexture(depthTex); } catch (_) {}
    if (dummyCol) try { gl.deleteRenderbuffer(dummyCol); } catch (_) {}
    const f = gl.createFramebuffer();
    const dt = _aux().makeNearestTex(gl, gl.DEPTH_COMPONENT24, gl.DEPTH_COMPONENT, gl.UNSIGNED_INT, w, h);
    gl.bindFramebuffer(gl.FRAMEBUFFER, f);
    gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.DEPTH_ATTACHMENT, gl.TEXTURE_2D, dt, 0);
    gl.drawBuffers([gl.NONE]);
    let colRb = null;
    if (gl.checkFramebufferStatus(gl.FRAMEBUFFER) !== gl.FRAMEBUFFER_COMPLETE) {
        colRb = gl.createRenderbuffer();
        gl.bindRenderbuffer(gl.RENDERBUFFER, colRb);
        gl.renderbufferStorage(gl.RENDERBUFFER, gl.RGBA8, w, h);
        gl.framebufferRenderbuffer(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.RENDERBUFFER, colRb);
        gl.drawBuffers([gl.COLOR_ATTACHMENT0]);
    }
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    return { f, dt, colRb };
}

function _ensureSceneFbo(gl, w, h, wantMsaa) {
    const key = `${w}x${h}:${wantMsaa ? 1 : 0}`;
    let b = fboPool.get(key);
    if (b) {
        fboPool.delete(key);
        fboPool.set(key, b);
    } else {
        const aux = _aux();
        const fbo = gl.createFramebuffer();
        const colorTex = aux.makeNearestTex(gl, gl.RGBA8, gl.RGBA, gl.UNSIGNED_BYTE, w, h);
        const depthTex = aux.makeNearestTex(gl, gl.DEPTH_COMPONENT24, gl.DEPTH_COMPONENT, gl.UNSIGNED_INT, w, h);
        gl.bindFramebuffer(gl.FRAMEBUFFER, fbo);
        gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, colorTex, 0);
        gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.DEPTH_ATTACHMENT, gl.TEXTURE_2D, depthTex, 0);
        gl.drawBuffers([gl.COLOR_ATTACHMENT0]);
        if (gl.checkFramebufferStatus(gl.FRAMEBUFFER) !== gl.FRAMEBUFFER_COMPLETE) {
            gl.bindFramebuffer(gl.FRAMEBUFFER, null);
            try { gl.deleteFramebuffer(fbo); gl.deleteTexture(colorTex); gl.deleteTexture(depthTex); } catch (_) {}
            return null;
        }
        let msaaFbo = null, msaaColRb = null, msaaDepthRb = null, samples = 0;
        const B = _bridge();
        const isSw = !!(B && B.isSoftwareGL && B.isSoftwareGL());
        const ctxAttrs = (!isSw && typeof gl.getContextAttributes === 'function') ? gl.getContextAttributes() : null;
        const allowMsaa = wantMsaa && !isSw && (!ctxAttrs || ctxAttrs.antialias !== false);
        const maxSamples = allowMsaa && typeof gl.renderbufferStorageMultisample === 'function'
            ? (gl.getParameter(gl.MAX_SAMPLES) | 0) : 0;
        const targetSamples = Math.min(4, maxSamples);
        if (targetSamples >= 2) {
            msaaFbo = gl.createFramebuffer();
            msaaColRb = gl.createRenderbuffer();
            msaaDepthRb = gl.createRenderbuffer();
            gl.bindRenderbuffer(gl.RENDERBUFFER, msaaColRb);
            gl.renderbufferStorageMultisample(gl.RENDERBUFFER, targetSamples, gl.RGBA8, w, h);
            gl.bindRenderbuffer(gl.RENDERBUFFER, msaaDepthRb);
            gl.renderbufferStorageMultisample(gl.RENDERBUFFER, targetSamples, gl.DEPTH_COMPONENT24, w, h);
            gl.bindFramebuffer(gl.FRAMEBUFFER, msaaFbo);
            gl.framebufferRenderbuffer(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.RENDERBUFFER, msaaColRb);
            gl.framebufferRenderbuffer(gl.FRAMEBUFFER, gl.DEPTH_ATTACHMENT, gl.RENDERBUFFER, msaaDepthRb);
            gl.drawBuffers([gl.COLOR_ATTACHMENT0]);
            if (gl.checkFramebufferStatus(gl.FRAMEBUFFER) === gl.FRAMEBUFFER_COMPLETE) {
                samples = targetSamples;
            } else {
                try { gl.deleteFramebuffer(msaaFbo); gl.deleteRenderbuffer(msaaColRb); gl.deleteRenderbuffer(msaaDepthRb); } catch (_) {}
                msaaFbo = null; msaaColRb = null; msaaDepthRb = null; samples = 0;
            }
        }
        gl.bindFramebuffer(gl.FRAMEBUFFER, null);
        b = {
            key, w, h, fbo, colorTex, depthTex,
            msaaFbo, msaaColRb, msaaDepthRb, samples,
            frontFbo: null, frontDepthTex: null, frontDummyCol: null,
            peelFbo: null, peelDepthTex: null, peelDummyCol: null,
            capMaskFbo: null, capMaskTex: null,
        };
        fboPool.set(key, b);
        fboByHandle.set(fbo, b);
        if (msaaFbo) fboByHandle.set(msaaFbo, b);
        while (fboPool.size > MAX_FBO_BUCKETS) {
            const oldestKey = fboPool.keys().next().value;
            if (oldestKey === key) break;
            const oldB = fboPool.get(oldestKey);
            fboPool.delete(oldestKey);
            _deleteFboBucket(gl, oldB);
        }
    }
    lastBucketKey = key;
    return b;
}

function _ensurePeelFbos(gl, b, needPeel) {
    if (!b.frontFbo) {
        const s = _ensureDepthFbo(gl, null, null, null, b.w, b.h);
        b.frontFbo = s.f; b.frontDepthTex = s.dt; b.frontDummyCol = s.colRb;
    }
    if (needPeel && !b.peelFbo) {
        const p = _ensureDepthFbo(gl, null, null, null, b.w, b.h);
        b.peelFbo = p.f; b.peelDepthTex = p.dt; b.peelDummyCol = p.colRb;
    }
}

function _bindDummyDepthSamplers(gl, optLocs) {
    gl.activeTexture(gl.TEXTURE7);
    gl.bindTexture(gl.TEXTURE_2D, unitDummyDepthTex);
    gl.activeTexture(gl.TEXTURE8);
    gl.bindTexture(gl.TEXTURE_2D, unitDummyDepthTex);
    if (optLocs) {
        if (optLocs.uFrontDepthTex) gl.uniform1i(optLocs.uFrontDepthTex, 7);
        if (optLocs.uPeelDepthTex) gl.uniform1i(optLocs.uPeelDepthTex, 8);
    }
    gl.activeTexture(gl.TEXTURE0);
}

function _sharedCtx() {
    return {
        cmapTexMap,
        unitDummyCatTex,
        unitDummyDepthTex,
        rotBuf: _rotBuf,
        clipBuf: _clipPlanesUpload,
        ensurePeelFbos: _ensurePeelFbos,
        bindDummyDepthSamplers: _bindDummyDepthSamplers,
    };
}

function _presentSceneToBackbuffer(gl, B, bucket, vx, vy, w, h) {
    const progCopy = B.getCopyProg();
    if (!copyLocs || copyLocs.prog !== progCopy) {
        copyLocs = {
            prog: progCopy,
            uSrc: gl.getUniformLocation(progCopy, 'uSrc'),
            uViewportOrg: gl.getUniformLocation(progCopy, 'uViewportOrg'),
        };
    }
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    B.setActiveViewport(vx, vy, w, h, true);
    gl.disable(gl.DEPTH_TEST);
    gl.disable(gl.BLEND);
    gl.colorMask(true, true, true, true);
    gl.useProgram(progCopy);
    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D, bucket.colorTex);
    gl.uniform1i(copyLocs.uSrc, 0);
    gl.uniform2f(copyLocs.uViewportOrg, vx, vy);
    gl.drawArrays(gl.TRIANGLES, 0, 3);
}

function _restoreGLState(gl) {
    if (!gl) return;
    gl.disable(gl.CULL_FACE);
    if (unitDummyDepthTex) _bindDummyDepthSamplers(gl, null);
    else gl.activeTexture(gl.TEXTURE0);
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    gl.bindVertexArray(null);
    gl.depthMask(true);
    gl.depthFunc(gl.LESS);
    gl.enable(gl.DEPTH_TEST);
    gl.disable(gl.BLEND);
    gl.blendFuncSeparate(gl.ONE, gl.ONE_MINUS_SRC_ALPHA, gl.ONE, gl.ONE_MINUS_SRC_ALPHA);
    gl.colorMask(true, true, true, true);
}

function _layerExtentAt(renderer, centre) {
    const cx = centre && Number.isFinite(centre[0]) ? centre[0] : 0;
    const cy = centre && Number.isFinite(centre[1]) ? centre[1] : 0;
    const cz = centre && Number.isFinite(centre[2]) ? centre[2] : 0;
    const surf = _surf();
    let maxR = surf ? surf.extentForSurfaces(renderer, cx, cy, cz) : 0;
    if (renderer && renderer._shapeLayers) {
        for (const rec of renderer._shapeLayers.values()) {
            if (!rec || !rec.visible || !rec.bounds || !Number.isFinite(rec.bounds.minX)) continue;
            const b = rec.bounds;
            const rx = Math.max(Math.abs(b.minX - cx), Math.abs(b.maxX - cx));
            const ry = Math.max(Math.abs(b.minY - cy), Math.abs(b.maxY - cy));
            const rz = Math.max(Math.abs(b.minZ - cz), Math.abs(b.maxZ - cz));
            const r = Math.hypot(rx, ry, rz) + (Number.isFinite(b.maxRad) ? b.maxRad : 0) + 2;
            if (Number.isFinite(r) && r > maxR) maxR = r;
        }
    }
    const pts = _pts();
    if (pts) maxR = pts.extentForClouds(renderer, cx, cy, cz, maxR);
    return maxR;
}

function _computeLayerScale(renderer, displayWidth, displayHeight, B, fr) {
    const vp = B.getViewport();
    const ratio = displayWidth > 0 ? vp.w / displayWidth : 1;
    if (renderer && typeof renderer._viewportScale === 'function') {
        const obj = (renderer.drawnStats && renderer.drawnStats())
            || (renderer.objectsData && renderer.objectsData[renderer.currentObjectName])
            || null;
        return renderer._viewportScale(displayWidth, displayHeight, obj) * ratio;
    }
    return B.spanFit(displayWidth, displayHeight, fr.half) * 0.85 * ratio;
}

function _cleanupEmptyFboPool(gl, canDel) {
    const surf = _surf();
    const pts = _pts();
    if (activeOwners.size === 0 && (!surf || surf.isEmpty()) && (!pts || pts.isEmpty())) {
        if (canDel) {
            for (const b of fboPool.values()) _deleteFboBucket(gl, b);
        }
        fboPool.clear();
        lastBucketKey = null;
    }
}

window.py2dmolLayers = {
    hasActiveLayers(renderer) {
        if (!renderer) return false;
        const surf = _surf();
        if (surf && surf.collectSurfaces(renderer).length > 0) return true;
        const pts = _pts();
        if (pts && pts.hasAnyVisible(renderer)) return true;
        if (renderer._shapeLayers && renderer._shapeLayers.size > 0) {
            for (const s of renderer._shapeLayers.values()) {
                if (s && s.visible && s.primitives && s.primitives.length > 0) return true;
            }
        }
        return false;
    },

    expandRadius(renderer, baseR, framed) {
        const safeBase = (Number.isFinite(baseR) && baseR > 0) ? baseR : 30;
        const c = (renderer && renderer.viewerState && renderer.viewerState.center)
            ? [renderer.viewerState.center.x, renderer.viewerState.center.y, renderer.viewerState.center.z]
            : ((framed && framed.center) || [0, 0, 0]);
        const lr = _layerExtentAt(renderer, c);
        if (!(Number.isFinite(lr) && lr > 0)) return safeBase;
        const cap = Math.max(safeBase * 12, 500);
        return Math.min(cap, Math.max(safeBase, lr + 4));
    },

    expandZRange(renderer, zr, centre) {
        const lr = _layerExtentAt(renderer, centre);
        if (!(Number.isFinite(lr) && lr > 0)) return zr;
        const baseZ = (zr && Number.isFinite(zr[1])) ? Math.abs(zr[1]) : 50;
        const cap = Math.max(baseZ * 12, 500);
        const pad = Math.min(cap, lr + 4);
        return [Math.min(zr[0], -pad), Math.max(zr[1], pad)];
    },

    beginSceneTarget(w, h, renderer, compose, clipPlanes) {
        const B = _bridge();
        if (!B) return null;
        _syncEpoch(B);
        const gl = B.getGL();
        if (!gl || !_ensurePrograms(B, gl)) return null;
        const surf = _surf();
        if (renderer && surf && !surf.needsOffscreenTarget(gl, renderer, clipPlanes, _aux(), _sharedCtx())) {
            lastBeginUsedFbo = false;
            return null;
        }
        const b = _ensureSceneFbo(gl, w, h, true);
        lastBeginUsedFbo = !!b;
        return b ? (b.msaaFbo || b.fbo) : null;
    },

    compositeAndPresent(renderer, params) {
        const B = _bridge();
        if (!B || !params) return false;
        _syncEpoch(B);
        const gl = B.getGL();
        if (!gl || !_ensurePrograms(B, gl)) return false;
        if (renderer) activeOwners.add(renderer);
        let bucket = null;
        if (params.fbo) {
            bucket = fboByHandle.get(params.fbo) || _ensureSceneFbo(gl, params.w, params.h, false);
            if (!bucket) return false;
        }
        try {
            if (bucket) {
                if (bucket.msaaFbo && params.fbo === bucket.msaaFbo) {
                    gl.bindFramebuffer(gl.READ_FRAMEBUFFER, bucket.msaaFbo);
                    gl.bindFramebuffer(gl.DRAW_FRAMEBUFFER, bucket.fbo);
                    gl.blitFramebuffer(0, 0, bucket.w, bucket.h, 0, 0, bucket.w, bucket.h, gl.COLOR_BUFFER_BIT, gl.NEAREST);
                    gl.blitFramebuffer(0, 0, bucket.w, bucket.h, 0, 0, bucket.w, bucket.h, gl.DEPTH_BUFFER_BIT, gl.NEAREST);
                }
                gl.bindFramebuffer(gl.FRAMEBUFFER, bucket.fbo);
                gl.viewport(0, 0, params.w, params.h);
                params._vpOrgX = 0;
                params._vpOrgY = 0;
            } else {
                gl.bindFramebuffer(gl.FRAMEBUFFER, null);
                B.setActiveViewport(params.vx, params.vy, params.w, params.h, true);
                params._vpOrgX = params.vx || 0;
                params._vpOrgY = params.vy || 0;
            }

            const aux = _aux();
            const surf = _surf();
            const pts = _pts();
            const shared = _sharedCtx();

            const surfs = surf.collectSurfaces(renderer);
            const opaqueSurfs = [], wireSurfs = [], transSurfs = [];
            const clsMap = new Map();
            for (let i = 0; i < surfs.length; i++) {
                const st = surfs[i];
                const cls = surf.classifySurface(gl, renderer, st, aux, shared);
                clsMap.set(st, cls);
                if (st.style === 'wireframe') wireSurfs.push(st);
                else if (cls.translucent) transSurfs.push(st);
                else opaqueSurfs.push(st);
            }
            const surfSort = (a, b) => ((a.order || 0) - (b.order || 0)) || ((a.mesh.radius || 0) - (b.mesh.radius || 0));
            opaqueSurfs.sort(surfSort);
            wireSurfs.sort(surfSort);
            transSurfs.sort(surfSort);

            const shapesApi = (renderer._shapeLayers && renderer._shapeLayers.size > 0) ? _shapes() : null;
            const rotMat3 = aux.rotMat3ColMajor(params.rot, _rotBuf);
            if (shapesApi) aux.syncClipPlanesBuf(params.clipPlanes, _clipPlanesUpload);
            const shapesReady = !!(shapesApi && typeof shapesApi.ensurePrograms === 'function' && shapesApi.ensurePrograms(B, gl));

            const passes = pts.collectPasses(gl, renderer, aux, shared);
            const darkPaper = !!(params.paper && params.paper[0] < 128 && params.clearAlpha > 0.5);
            const hasSceneClouds = passes.opaqueClouds.length || passes.transClouds.length || passes.glowClouds.length;

            if (hasSceneClouds || passes.frontClouds.length) {
                pts.bindFrameUniforms(gl, B, params, aux, shared);
                // Stage 1: opaque 'scene' point clouds write depth before surface and translucent layers
                pts.drawUnsortedClouds(gl, passes.opaqueClouds, passes.opaqueSyncs, 'scene', true, darkPaper, aux, shared);
            }

            // Stage 2: opaque molecular surfaces (with optional planar clip caps), wireframes & opaque 3D shapes
            for (let i = 0; i < opaqueSurfs.length; i++) {
                const st = opaqueSurfs[i];
                surf.drawSurface(gl, renderer, params, bucket, st, false, clsMap.get(st), aux, shared);
            }
            for (let i = 0; i < wireSurfs.length; i++) {
                const st = wireSurfs[i];
                surf.drawSurface(gl, renderer, params, bucket, st, true, clsMap.get(st), aux, shared);
            }
            if (shapesReady) {
                shapesApi.drawShapes(gl, renderer, params, 'opaque', rotMat3, _clipPlanesUpload);
            }

            if (passes.transClouds.length || passes.glowClouds.length) {
                pts.bindFrameUniforms(gl, B, params, aux, shared);
                // Stage 3: translucent 'scene' clouds interleaved and sorted strictly back-to-front
                pts.drawSortedPass(gl, renderer, 'scene-trans', passes.transClouds, passes.transSyncs, params, 'scene', darkPaper, aux, shared);
                // Stage 4: 'glow' clouds (unsorted additive on dark paper, back-to-front sorted on light)
                if (passes.glowClouds.length) {
                    if (darkPaper) pts.drawUnsortedClouds(gl, passes.glowClouds, passes.glowSyncs, 'scene', false, true, aux, shared);
                    else pts.drawSortedPass(gl, renderer, 'scene-glow', passes.glowClouds, passes.glowSyncs, params, 'scene', false, aux, shared);
                }
            }

            // Stage 5: translucent 3D shapes & depth-peeled translucent surfaces (sorted inner-to-outer)
            if (shapesReady) {
                shapesApi.drawShapes(gl, renderer, params, 'translucent', rotMat3, _clipPlanesUpload);
            }
            for (let i = 0; i < transSurfs.length; i++) {
                const st = transSurfs[i];
                surf.drawSurface(gl, renderer, params, bucket, st, false, clsMap.get(st), aux, shared);
            }

            // Stage 6: depth-disabled 'front' overlays sorted back-to-front
            if (passes.frontClouds.length) {
                pts.bindFrameUniforms(gl, B, params, aux, shared);
                pts.drawSortedPass(gl, renderer, 'front', passes.frontClouds, passes.frontSyncs, params, 'front', darkPaper, aux, shared);
            }
            if (shapesReady) {
                shapesApi.drawShapes(gl, renderer, params, 'front', rotMat3, _clipPlanesUpload);
            }

            if (bucket) {
                _presentSceneToBackbuffer(gl, B, bucket, params.vx, params.vy, params.w, params.h);
            }
            return true;
        } finally {
            _restoreGLState(gl);
        }
    },

    compositeDeferred(renderer, displayWidth, displayHeight, z) {
        const B = _bridge();
        if (!B) return false;
        const b = lastBeginUsedFbo && lastBucketKey ? fboPool.get(lastBucketKey) : null;
        if (lastBeginUsedFbo && !b) return false;
        const vp = B.getViewport();
        const fr = B.viewSpanOf(renderer, true);
        return this.compositeAndPresent(renderer, {
            fbo: b ? (b.msaaFbo || b.fbo) : null,
            w: vp.w,
            h: vp.h,
            vx: vp.x,
            vy: vp.y,
            displayWidth,
            displayHeight,
            rot: B.currentRot(),
            scale: _computeLayerScale(renderer, displayWidth, displayHeight, B, fr),
            centre: fr.centre,
            persp: B.isPersp(),
            fl: B.focalLength(),
            zRange: z || B.getActiveZRange(),
            clearAlpha: B.getClearAlpha(),
            paper: B.getPaper(),
            clip: B.getClip(),
            clipPlanes: B.getClipPlanes ? B.getClipPlanes() : [],
        });
    },

    renderStandalone(renderer, ctx, displayWidth, displayHeight) {
        const B = _bridge();
        if (!B || !this.hasActiveLayers(renderer)) return false;
        if (!ctx || !ctx.canvas || !ctx.drawImage || ctx.getSerializedSvg) return false;
        const w = ctx.canvas.width, h = ctx.canvas.height;
        if (!(w > 0 && h > 0)) return false;
        _syncEpoch(B);
        if (!B.ensureAppCanvasAndGL(renderer, ctx, w, h, null)) return false;
        let targetInfo = B.prepareRenderTarget(renderer, ctx, w, h, null);
        if (!targetInfo) return false;
        const sw = B.checkDeferredSoftwareGL(renderer, ctx, w, h, null);
        if (sw === false) return false;
        if (sw) targetInfo = sw;
        B.syncDirectGroupSurface(renderer, targetInfo);
        const vp = B.getViewport();
        if (!B.bufferFits(vp.w, vp.h)) return false;

        const vs = renderer.viewerState || {};
        B.setRot(vs.rotation);
        B.setOrtho(vs.ortho);
        B.setZoomExact(vs.zoom || 1);
        B.setPixelRatio(displayWidth > 0 ? vp.w / displayWidth : 1);
        B.setClearAlpha(renderer.isTransparent ? 0 : 1);
        B.setFocalLength(vs.focalLength);
        const clipOn = renderer.clipSlabOn && renderer.clipSlabOn();
        B.setClipSlab(clipOn ? renderer.clipNear : 0, clipOn ? renderer.clipFar : 0,
            renderer.clipFadeWidth ? renderer.clipFadeWidth() : 0);
        const fr = B.viewSpanOf(renderer, true);
        if (B.setClipPlanes) {
            B.setClipPlanes(renderer._viewSpaceClipPlanes ? renderer._viewSpaceClipPlanes(fr.centre, B.currentRot()) : null);
        }
        const bgRgba = _aux().parseCssRgba255(renderer.backgroundColor || '#ffffff', [255, 255, 255, 255]);
        const bgLuma = 0.2126 * bgRgba[0] + 0.7152 * bgRgba[1] + 0.0722 * bgRgba[2];
        B.setPaper([bgRgba[0], bgRgba[1], bgRgba[2]], bgLuma < 128 ? 255 : 0);

        const gl = B.getGL();
        if (!gl || !_ensurePrograms(B, gl)) return false;
        const clipPlanesNow = B.getClipPlanes ? B.getClipPlanes() : [];
        const needFbo = _surf().needsOffscreenTarget(gl, renderer, clipPlanesNow, _aux(), _sharedCtx());
        const bucket = needFbo ? _ensureSceneFbo(gl, vp.w, vp.h, false) : null;
        if (needFbo && !bucket) return false;
        const fbo = bucket ? bucket.fbo : null;
        const extR = _layerExtentAt(renderer, fr.centre);
        const zR = Math.max(30, Math.min(5000, (Number.isFinite(extR) ? extR : 30) + 4));
        const ratio = displayWidth > 0 ? vp.w / displayWidth : 1;
        const scale = _computeLayerScale(renderer, displayWidth, displayHeight, B, fr);

        try {
            if (fbo) {
                gl.bindFramebuffer(gl.FRAMEBUFFER, fbo);
                gl.viewport(0, 0, vp.w, vp.h);
            } else {
                gl.bindFramebuffer(gl.FRAMEBUFFER, null);
                B.setActiveViewport(vp.x, vp.y, vp.w, vp.h, true);
            }
            B.clearToPaper();
            gl.clearDepth(1.0);
            gl.clear(gl.COLOR_BUFFER_BIT | gl.DEPTH_BUFFER_BIT);
            this.compositeAndPresent(renderer, {
                fbo,
                w: vp.w,
                h: vp.h,
                vx: vp.x,
                vy: vp.y,
                displayWidth,
                displayHeight,
                rot: B.currentRot(),
                scale,
                centre: fr.centre,
                persp: B.isPersp(),
                fl: B.focalLength(),
                zRange: [-zR, zR],
                clearAlpha: B.getClearAlpha(),
                paper: B.getPaper(),
                clip: B.getClip(),
                clipPlanes: clipPlanesNow,
            });
            renderer._viewScale = scale / (ratio || 1);
            B.finishRenderTarget(renderer, ctx, null, targetInfo);
            return true;
        } finally {
            _restoreGLState(gl);
        }
    },

    releaseSurface(renderer, id) {
        const B = _bridge();
        const gl = B ? B.getGL() : null;
        const surf = _surf();
        if (surf) surf.releaseSurface(gl, _canDeleteGL(gl), renderer, id, _aux());
    },

    releaseShape(renderer, id) {
        const B = _bridge();
        const gl = B ? B.getGL() : null;
        const shapes = _shapes();
        if (shapes && typeof shapes.releaseShape === 'function') {
            shapes.releaseShape(_canDeleteGL(gl) ? gl : null, renderer, id || 'default');
        }
    },

    releaseCloud(renderer, id) {
        const B = _bridge();
        const gl = B ? B.getGL() : null;
        const pts = _pts();
        if (pts) pts.releaseCloud(gl, _canDeleteGL(gl), renderer, id, _aux());
    },

    releaseOwner(renderer) {
        const B = _bridge();
        const gl = B ? B.getGL() : null;
        const canDel = _canDeleteGL(gl);
        const surf = _surf();
        if (surf) surf.releaseOwner(gl, canDel, renderer);
        const shapes = _shapes();
        if (shapes && typeof shapes.releaseOwner === 'function') {
            shapes.releaseOwner(canDel ? gl : null, renderer);
        }
        const pts = _pts();
        if (pts) pts.releaseOwner(gl, canDel, renderer);
        activeOwners.delete(renderer);
        _cleanupEmptyFboPool(gl, canDel);
    },

    releaseOwnerIfEmpty(renderer) {
        if (!renderer) return;
        const hasSurf = !!(renderer._surfaceLayer || (renderer._surfaceLayers && renderer._surfaceLayers.size > 0));
        const hasPts = !!(renderer._pointLayers && renderer._pointLayers.size > 0);
        const hasShapes = !!(renderer._shapeLayers && renderer._shapeLayers.size > 0);
        if (!hasSurf && !hasPts && !hasShapes) {
            this.releaseOwner(renderer);
        }
    },

    stats() {
        let lastB = null;
        if (lastBucketKey && fboPool.has(lastBucketKey)) lastB = fboPool.get(lastBucketKey);
        else if (fboPool.size > 0) {
            for (const b of fboPool.values()) lastB = b;
        }
        const surfStats = _surf() ? _surf().stats() : { surfacePalCount: 0, meshLruCount: 0 };
        const pts = _pts();
        const shapes = _shapes();
        return {
            hasFbo: fboPool.size > 0,
            fboCount: fboPool.size,
            fboW: lastB ? lastB.w : 0,
            fboH: lastB ? lastB.h : 0,
            msaaSamples: lastB ? lastB.samples : 0,
            cloudCount: pts ? pts.count() : 0,
            surfacePalCount: surfStats.surfacePalCount,
            shapeCount: shapes && typeof shapes.count === 'function' ? shapes.count() : 0,
            cmapCount: cmapTexMap.size,
            meshLruCount: surfStats.meshLruCount,
            ownerCount: activeOwners.size,
            epoch: stLastEpoch,
        };
    },
};
})();
