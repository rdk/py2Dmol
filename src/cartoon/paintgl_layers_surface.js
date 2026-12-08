// ============================================================================
// src/cartoon/paintgl_layers_surface.js
// --------------------------------------
// AI Context: WEBGL2 MOLECULAR SURFACE RENDERER (OPAQUE + 2-PASS DEPTH PEEL)
// - Publishes window.py2dmolLayerSurface consumed by cartoon/paintgl_layers.js.
// - Manages surface programs (main, fast Z-only, back-depth peel, planar cap),
//   per-mesh VAO/VBO LRU cache (lazy projection VBO), residue/surface palette
//   textures, surface classification, and wireframe / depth-peeled drawing.
// ============================================================================
(function () {
'use strict';

if (typeof window === 'undefined') return;

let progSurf = null;
let progSurfZ = null;
let progSurfPeel = null;
let progCap = null;
let progsFailed = false;
let surfLocs = null;
let surfZLocs = null;
let surfPeelLocs = null;
let capLocs = null;
let _projPackScratch = null;

let meshGlMap = new WeakMap();
const meshGlLru = [];
const MAX_MESH_GL_LRU = 24;

const resPalMap = new Map();
const surfPalMap = new Map();

function _shaders() {
    return window.py2dmolLayerShaders;
}

function _surfStyleIndex(name) {
    if (name === 'flat') return 1;
    if (name === 'fresnel' || name === 'glass' || name === 'mesh') return 2;
    if (name === 'silhouette') return 3;
    return 0;
}

function _surfColorModeIndex(name) {
    if (name === 'solid') return 1;
    if (name === 'scalar') return 2;
    return 0;
}

function _deleteMeshRec(gl, rec) {
    if (!rec || !gl) return;
    try {
        if (rec.vao) gl.deleteVertexArray(rec.vao);
        if (rec.vaoZ) gl.deleteVertexArray(rec.vaoZ);
        if (rec.vboPos) gl.deleteBuffer(rec.vboPos);
        if (rec.vboNorm) gl.deleteBuffer(rec.vboNorm);
        if (rec.vboEnc) gl.deleteBuffer(rec.vboEnc);
        if (rec.vboRes) gl.deleteBuffer(rec.vboRes);
        if (rec.vboProj) gl.deleteBuffer(rec.vboProj);
        if (rec.ibo) gl.deleteBuffer(rec.ibo);
        if (rec.wireIbo) gl.deleteBuffer(rec.wireIbo);
    } catch (_) {}
}

function ensurePrograms(B, gl, aux) {
    if (progsFailed) return false;
    const S = _shaders();
    if (!S) { progsFailed = true; return false; }

    if (!progSurf) {
        const res = B.linkProgs([['layersSurf', S.SURF_VS, S.buildSurfFS(B.CLIP_GLSL)]], true);
        if (!res || !res.prog) {
            progsFailed = true;
            return false;
        }
        progSurf = res.prog;
        surfLocs = aux.getCommonFrameLocs(gl, progSurf, [
            'uShift', 'uWireZBias', 'uZOnly', 'uColorMode', 'uSurfStyle',
            'uHasPeel', 'uUsePalAlpha', 'uCmapTex', 'uCmapRev', 'uOpacity',
            'uValMin', 'uValMax', 'uSolidCol', 'uScalarAlphaOn', 'uAlphaRange',
            'uAlphaBounds', 'uAlphaPow', 'uAlphaDiscard', 'uAlphaCutoff',
            'uAlphaRev', 'uCapCol', 'uCapMode', 'uWireOnly', 'uResPalTex',
            'uFrontDepthTex', 'uPeelDepthTex',
        ], ['aPos', 'aNormOct', 'aEnc', 'aResId', 'aProj']);
        gl.useProgram(progSurf);
        if (surfLocs.uCmapTex) gl.uniform1i(surfLocs.uCmapTex, 5);
        if (surfLocs.uResPalTex) gl.uniform1i(surfLocs.uResPalTex, 6);
        if (surfLocs.uFrontDepthTex) gl.uniform1i(surfLocs.uFrontDepthTex, 7);
        if (surfLocs.uPeelDepthTex) gl.uniform1i(surfLocs.uPeelDepthTex, 8);
    }
    if (!progSurfZ) {
        const resZ = B.linkProgs([['layersSurfZ', S.SURF_Z_VS, S.SURF_Z_FS]], true);
        if (resZ && resZ.prog) {
            progSurfZ = resZ.prog;
            surfZLocs = {
                uRot: gl.getUniformLocation(progSurfZ, 'uRot'),
                uShift: gl.getUniformLocation(progSurfZ, 'uShift'),
                uSize: gl.getUniformLocation(progSurfZ, 'uSize'),
                uZRange: gl.getUniformLocation(progSurfZ, 'uZRange'),
                uScale: gl.getUniformLocation(progSurfZ, 'uScale'),
                uPersp: gl.getUniformLocation(progSurfZ, 'uPersp'),
                uFL: gl.getUniformLocation(progSurfZ, 'uFL'),
                aPos: gl.getAttribLocation(progSurfZ, 'aPos'),
            };
        }
    }
    if (!progSurfPeel) {
        const resPeel = B.linkProgs([['layersSurfPeel', S.SURF_PEEL_VS, S.buildSurfPeelFS(B.CLIP_GLSL)]], true);
        if (resPeel && resPeel.prog) {
            progSurfPeel = resPeel.prog;
            surfPeelLocs = aux.getCommonFrameLocs(gl, progSurfPeel, [
                'uShift', 'uHasClip', 'uFrontDepthTex',
            ], ['aPos']);
            gl.useProgram(progSurfPeel);
            if (surfPeelLocs.uFrontDepthTex) gl.uniform1i(surfPeelLocs.uFrontDepthTex, 7);
        }
    }
    if (!progCap && B.VSQUAD) {
        const resC = B.linkProgs([['layersCap', B.VSQUAD, aux.buildCapFS(B.CLIP_GLSL)]], true);
        if (resC && resC.prog) {
            progCap = resC.prog;
            capLocs = aux.getCommonFrameLocs(gl, progCap, [
                'uCapMaskTex', 'uCapPlaneIdx', 'uCapColor',
            ], null);
            gl.useProgram(progCap);
            if (capLocs.uCapMaskTex) gl.uniform1i(capLocs.uCapMaskTex, 7);
        }
    }
    return !!progSurf;
}

function _ensureMeshBuffers(gl, mesh, surfState, renderer, aux) {
    let rec = meshGlMap.get(mesh);
    if (!rec) {
        const vao = gl.createVertexArray();
        gl.bindVertexArray(vao);
        const vboPos = aux.makeStaticVbo(gl, gl.ARRAY_BUFFER, mesh.positions, surfLocs.aPos, 3, gl.FLOAT, false);
        const vboNorm = aux.makeStaticVbo(gl, gl.ARRAY_BUFFER, mesh.normalsOct, surfLocs.aNormOct, 2, gl.SHORT, false);
        const vboEnc = aux.makeStaticVbo(gl, gl.ARRAY_BUFFER, mesh.enclosure, surfLocs.aEnc, 4, gl.UNSIGNED_BYTE, true);
        const vboRes = aux.makeStaticVbo(gl, gl.ARRAY_BUFFER, mesh.resIds, surfLocs.aResId, 1, gl.FLOAT, false);
        if (surfLocs.aProj >= 0) {
            gl.disableVertexAttribArray(surfLocs.aProj);
            gl.vertexAttrib2f(surfLocs.aProj, 0.0, 0.0);
        }
        const ibo = aux.makeStaticVbo(gl, gl.ELEMENT_ARRAY_BUFFER, mesh.indices);
        gl.bindVertexArray(null);

        let vaoZ = null;
        if (progSurfZ) {
            vaoZ = gl.createVertexArray();
            gl.bindVertexArray(vaoZ);
            gl.bindBuffer(gl.ARRAY_BUFFER, vboPos);
            gl.enableVertexAttribArray(0);
            gl.vertexAttribPointer(0, 3, gl.FLOAT, false, 0, 0);
            gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, ibo);
            gl.bindVertexArray(null);
        }

        const idxType = mesh.indexBits === 32 ? gl.UNSIGNED_INT : gl.UNSIGNED_SHORT;
        rec = {
            mesh, vao, vaoZ, vboPos, vboNorm, vboEnc, vboRes,
            vboProj: null,
            ibo,
            wireIbo: null,
            wireCount: 0,
            wireIdxType: idxType,
            idxType,
            idxCount: mesh.indices.length,
            projValsRef: null,
            projBufVerts: 0,
            hasProj: false,
            owners: new Set(),
        };
        if (renderer) rec.owners.add(renderer);
        meshGlMap.set(mesh, rec);
        meshGlLru.push(rec);
        while (meshGlLru.length > MAX_MESH_GL_LRU) {
            const ev = meshGlLru.shift();
            if (ev && ev !== rec) {
                meshGlMap.delete(ev.mesh);
                _deleteMeshRec(gl, ev);
            }
        }
    } else {
        if (renderer && rec.owners) rec.owners.add(renderer);
        const idx = meshGlLru.indexOf(rec);
        if (idx >= 0 && idx < meshGlLru.length - 1) {
            meshGlLru.splice(idx, 1);
            meshGlLru.push(rec);
        }
    }

    const proj = surfState.projection;
    const wantProj = !!(proj && proj.vals && proj.vals.length === mesh.vertexCount);
    if (wantProj && rec.projValsRef !== proj.vals) {
        const need = mesh.vertexCount * 2;
        if (!_projPackScratch || _projPackScratch.length < need) {
            _projPackScratch = new Float32Array(need);
        }
        const packed = _projPackScratch.subarray(0, need);
        const vals = proj.vals;
        for (let i = 0; i < mesh.vertexCount; i++) {
            const v = vals[i];
            if (Number.isFinite(v)) { packed[i * 2] = v; packed[i * 2 + 1] = 1.0; }
            else { packed[i * 2] = 0.0; packed[i * 2 + 1] = 0.0; }
        }
        if (!rec.vboProj) rec.vboProj = gl.createBuffer();
        gl.bindVertexArray(rec.vao);
        gl.bindBuffer(gl.ARRAY_BUFFER, rec.vboProj);
        if (rec.projBufVerts === mesh.vertexCount) {
            gl.bufferSubData(gl.ARRAY_BUFFER, 0, packed);
        } else {
            gl.bufferData(gl.ARRAY_BUFFER, packed, gl.DYNAMIC_DRAW);
            rec.projBufVerts = mesh.vertexCount;
        }
        if (surfLocs.aProj >= 0) {
            gl.enableVertexAttribArray(surfLocs.aProj);
            gl.vertexAttribPointer(surfLocs.aProj, 2, gl.FLOAT, false, 0, 0);
        }
        gl.bindVertexArray(null);
        rec.projValsRef = proj.vals;
        rec.hasProj = true;
    } else if (!wantProj && rec.hasProj) {
        gl.bindVertexArray(rec.vao);
        if (surfLocs.aProj >= 0) {
            gl.disableVertexAttribArray(surfLocs.aProj);
            gl.vertexAttrib2f(surfLocs.aProj, 0.0, 0.0);
        }
        gl.bindVertexArray(null);
        rec.projValsRef = null;
        rec.hasProj = false;
    }
    if ((surfState.style === 'wireframe' || surfState.style === 'mesh') && !rec.wireIbo && mesh.indices) {
        const wIdx = aux.buildQuadWireframeIndices(mesh.indices, mesh.vertexCount);
        rec.wireCount = wIdx.length;
        rec.wireIdxType = (wIdx instanceof Uint32Array) ? gl.UNSIGNED_INT : gl.UNSIGNED_SHORT;
        rec.wireIbo = aux.makeStaticVbo(gl, gl.ELEMENT_ARRAY_BUFFER, wIdx);
        gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, null);
    }
    return rec;
}

function collectSurfaces(renderer) {
    const out = [];
    if (renderer && renderer._surfaceLayers && renderer._surfaceLayers.size > 0) {
        for (const st of renderer._surfaceLayers.values()) {
            if (st && st.enabled && st.mesh && st.mesh.triCount > 0) out.push(st);
        }
    } else if (renderer && renderer._surfaceLayer && renderer._surfaceLayer.enabled && renderer._surfaceLayer.mesh && renderer._surfaceLayer.mesh.triCount > 0) {
        out.push(renderer._surfaceLayer);
    }
    return out;
}

function classifySurface(gl, renderer, st, aux, shared) {
    const useSurfPal = st.colorMode === 'palette' || aux.surfPalHasAlpha(st);
    const effectiveColorMode = (st.colorMode === 'palette' && !st.palette) ? 'solid' : st.colorMode;
    const palSync = useSurfPal ? aux.syncSurfPaletteTex(gl, surfPalMap, renderer, st, aux.ownerKey) : null;
    const palTex = (effectiveColorMode === 'palette' || useSurfPal)
        ? (palSync ? palSync.tex : aux.syncSurfPaletteTex(gl, surfPalMap, renderer, st, aux.ownerKey).tex)
        : aux.syncResPaletteTex(gl, resPalMap, renderer);
    let hasCatState = false;
    if (st.categoryVisible) { for (const _ in st.categoryVisible) { hasCatState = true; break; } }
    if (!hasCatState && st.categoryOpacity) { for (const _ in st.categoryOpacity) { hasCatState = true; break; } }
    const usePalAlpha = !!palSync && (hasCatState || (effectiveColorMode === 'palette' && palSync.hasTranslucent));
    const cm = aux.syncColormapTex(gl, shared.cmapTexMap, st.colormap, !!st.reverse);
    const isWire = st.style === 'wireframe';
    const fillOpacity = st.style === 'mesh' ? Math.min(0.45, st.opacity * 0.45) : st.opacity;
    const translucent = !isWire && (
        fillOpacity < 0.995
        || st.style === 'fresnel' || st.style === 'glass' || st.style === 'silhouette' || st.style === 'mesh'
        || (effectiveColorMode === 'scalar' && !!st.scalarOpacity)
        || (effectiveColorMode === 'scalar' && cm.hasAlpha)
        || (!!palSync && palSync.hasTranslucent)
    );
    return { useSurfPal, effectiveColorMode, palSync, palTex, usePalAlpha, cm, fillOpacity, translucent };
}

function needsOffscreenTarget(gl, renderer, clipPlanes, aux, shared) {
    const surfs = collectSurfaces(renderer);
    if (!surfs.length) return false;
    let hasPlanarClip = false;
    if (Array.isArray(clipPlanes)) {
        for (let i = 0; i < clipPlanes.length; i++) {
            if (clipPlanes[i] && clipPlanes[i].cap === 'planar') { hasPlanarClip = true; break; }
        }
    }
    for (let i = 0; i < surfs.length; i++) {
        const st = surfs[i];
        if (st.style === 'wireframe') continue;
        if (hasPlanarClip && st.clipCap === 'planar') return true;
        if (classifySurface(gl, renderer, st, aux, shared).translucent) return true;
    }
    return false;
}

function _bindDepthProgFrameUniforms(gl, locs, mesh, params, aux, shared) {
    gl.uniformMatrix3fv(locs.uRot, false, aux.rotMat3ColMajor(params.rot, shared.rotBuf));
    gl.uniform3f(locs.uShift, mesh.centre[0] - params.centre[0], mesh.centre[1] - params.centre[1], mesh.centre[2] - params.centre[2]);
    gl.uniform2f(locs.uSize, params.w, params.h);
    gl.uniform2f(locs.uZRange, params.zRange[0], params.zRange[1]);
    gl.uniform1f(locs.uScale, params.scale);
    gl.uniform1f(locs.uPersp, params.persp ? 1 : 0);
    gl.uniform1f(locs.uFL, params.fl);
}

function _drawSurfaceWire(gl, rec, st, palTex, cm, shared) {
    if (!rec.wireIbo || !rec.wireCount) return;
    gl.bindVertexArray(rec.vao);
    gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, rec.wireIbo);
    try {
        gl.uniform1i(surfLocs.uWireOnly, 1);
        gl.uniform1f(surfLocs.uWireZBias, st.style === 'mesh' ? -0.0005 : 0.0);
        gl.uniform1i(surfLocs.uHasPeel, 0);
        gl.uniform1i(surfLocs.uZOnly, 0);
        const wireAlpha = st.wireframeAlpha !== null && st.wireframeAlpha !== undefined
            ? st.wireframeAlpha : (st.style === 'mesh' ? Math.max(0.45, st.opacity) : st.opacity);
        gl.uniform1f(surfLocs.uOpacity, wireAlpha);
        gl.activeTexture(gl.TEXTURE5);
        gl.bindTexture(gl.TEXTURE_2D, cm.tex);
        gl.activeTexture(gl.TEXTURE6);
        gl.bindTexture(gl.TEXTURE_2D, palTex);
        shared.bindDummyDepthSamplers(gl, surfLocs);
        gl.enable(gl.DEPTH_TEST);
        gl.depthFunc(gl.LEQUAL);
        if (st.style === 'mesh' || wireAlpha < 0.995) {
            gl.depthMask(false);
            gl.enable(gl.BLEND);
            gl.blendFuncSeparate(gl.ONE, gl.ONE_MINUS_SRC_ALPHA, gl.ONE, gl.ONE_MINUS_SRC_ALPHA);
        } else {
            gl.depthMask(true);
            gl.disable(gl.BLEND);
        }
        gl.drawElements(gl.LINES, rec.wireCount, rec.wireIdxType || rec.idxType, 0);
    } finally {
        gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, rec.ibo);
        gl.uniform1f(surfLocs.uWireZBias, 0.0);
        gl.uniform1i(surfLocs.uWireOnly, 0);
        gl.bindVertexArray(null);
    }
}

function drawSurface(gl, renderer, params, bucket, st, forceWireOnly, preCls, aux, shared) {
    if (!st || !st.enabled || !st.mesh || !st.mesh.triCount) return;
    const mesh = st.mesh;
    const rec = _ensureMeshBuffers(gl, mesh, st, renderer, aux);
    const cls = preCls || classifySurface(gl, renderer, st, aux, shared);
    const { effectiveColorMode, palTex, usePalAlpha, cm, fillOpacity } = cls;
    const isWireOnly = !!(forceWireOnly || st.style === 'wireframe');
    const translucent = isWireOnly ? false : cls.translucent;

    gl.useProgram(progSurf);
    const nCp = aux.bindCommonFrameUniforms(gl, surfLocs, params, shared.rotBuf, shared.clipBuf);
    gl.uniform3f(surfLocs.uShift, mesh.centre[0] - params.centre[0], mesh.centre[1] - params.centre[1], mesh.centre[2] - params.centre[2]);
    gl.uniform1f(surfLocs.uWireZBias, 0.0);
    gl.uniform1i(surfLocs.uColorMode, _surfColorModeIndex(effectiveColorMode));
    const styleIdx = _surfStyleIndex(st.style);
    gl.uniform1i(surfLocs.uSurfStyle, styleIdx);
    gl.uniform1i(surfLocs.uUsePalAlpha, usePalAlpha ? 1 : 0);
    gl.uniform1f(surfLocs.uOpacity, fillOpacity);
    gl.uniform1f(surfLocs.uValMin, st.vmin);
    gl.uniform1f(surfLocs.uValMax, st.vmax);
    gl.uniform3f(surfLocs.uSolidCol, st.solidColor[0], st.solidColor[1], st.solidColor[2]);

    const so = st.scalarOpacity;
    aux.bindScalarAlphaUniforms(gl, surfLocs, so, st.vmin, st.vmax);
    const cCol = st.clipCapColor || [-1, -1, -1];
    gl.uniform3f(surfLocs.uCapCol, cCol[0], cCol[1], cCol[2]);
    gl.uniform1i(surfLocs.uCapMode, st.clipCap === false ? 0 : 1);

    gl.activeTexture(gl.TEXTURE5);
    gl.bindTexture(gl.TEXTURE_2D, cm.tex);
    gl.uniform1f(surfLocs.uCmapRev, cm.rev);

    gl.activeTexture(gl.TEXTURE6);
    gl.bindTexture(gl.TEXTURE_2D, palTex);

    if (isWireOnly) {
        _drawSurfaceWire(gl, rec, st, palTex, cm, shared);
        return;
    }

    const hasSlabClip = !!(params.clip && params.clip.near > params.clip.far);
    const hasAnyClip = hasSlabClip || nCp > 0;
    const hasScalarAlpha = (effectiveColorMode === 'scalar' && (!!so || cm.hasAlpha));
    const hasAlphaDiscard = !!(usePalAlpha || hasScalarAlpha);
    const canCullBack = !!(mesh.closed && !hasAnyClip && !usePalAlpha && !hasScalarAlpha);

    if (!translucent || !bucket) {
        gl.bindVertexArray(rec.vao);
        shared.bindDummyDepthSamplers(gl, surfLocs);
        gl.uniform1i(surfLocs.uHasPeel, 0);
        gl.uniform1i(surfLocs.uWireOnly, 0);
        gl.enable(gl.DEPTH_TEST);
        gl.depthFunc(gl.LESS);
        gl.depthMask(true);
        gl.disable(gl.BLEND);
        gl.colorMask(true, true, true, true);
        gl.uniform1i(surfLocs.uZOnly, 0);
        if (canCullBack) {
            gl.enable(gl.CULL_FACE);
            gl.cullFace(gl.BACK);
        } else {
            gl.disable(gl.CULL_FACE);
        }
        gl.drawElements(gl.TRIANGLES, rec.idxCount, rec.idxType, 0);
        gl.disable(gl.CULL_FACE);
        gl.bindVertexArray(null);
        if (bucket && nCp > 0 && st.clipCap === 'planar') {
            aux.drawPlanarClipCaps(gl, {
                progCap,
                capLocs,
                progSurf,
                surfLocs,
                unitDummyDepthTex: shared.unitDummyDepthTex,
                params,
                bucket,
                rec,
                st,
                palTex,
                bindDummyDepthSamplers: (g, u) => shared.bindDummyDepthSamplers(g, u ? surfLocs : null),
                clipBuf: shared.clipBuf,
            });
        }
        return;
    }

    const needsPeelBack = (styleIdx === 2);
    shared.ensurePeelFbos(gl, bucket, needsPeelBack);

    // Pass 1: copy existing scene depth -> bucket.frontFbo and write frontmost surface depth
    gl.bindFramebuffer(gl.READ_FRAMEBUFFER, bucket.fbo);
    gl.bindFramebuffer(gl.DRAW_FRAMEBUFFER, bucket.frontFbo);
    gl.blitFramebuffer(0, 0, params.w, params.h, 0, 0, params.w, params.h, gl.DEPTH_BUFFER_BIT, gl.NEAREST);
    gl.bindFramebuffer(gl.FRAMEBUFFER, bucket.frontFbo);
    gl.viewport(0, 0, params.w, params.h);
    gl.enable(gl.DEPTH_TEST);
    gl.depthFunc(gl.LESS);
    gl.depthMask(true);
    gl.disable(gl.BLEND);
    gl.colorMask(false, false, false, false);
    if (canCullBack) {
        gl.enable(gl.CULL_FACE);
        gl.cullFace(gl.BACK);
    } else {
        gl.disable(gl.CULL_FACE);
    }

    if (progSurfZ && surfZLocs && rec.vaoZ && !hasAlphaDiscard && !hasAnyClip) {
        gl.useProgram(progSurfZ);
        gl.bindVertexArray(rec.vaoZ);
        _bindDepthProgFrameUniforms(gl, surfZLocs, mesh, params, aux, shared);
        gl.drawElements(gl.TRIANGLES, rec.idxCount, rec.idxType, 0);
    } else {
        gl.bindVertexArray(rec.vao);
        shared.bindDummyDepthSamplers(gl, surfLocs);
        gl.uniform1i(surfLocs.uHasPeel, 1);
        gl.uniform1i(surfLocs.uWireOnly, 0);
        gl.uniform1i(surfLocs.uZOnly, 1);
        gl.drawElements(gl.TRIANGLES, rec.idxCount, rec.idxType, 0);
    }

    // Pass 2: peel second surface depth layer behind dFront for styles reading back thickness
    if (needsPeelBack) {
        gl.disable(gl.CULL_FACE);
        gl.bindFramebuffer(gl.FRAMEBUFFER, bucket.peelFbo);
        gl.viewport(0, 0, params.w, params.h);
        gl.clearDepth(1.0);
        gl.clear(gl.DEPTH_BUFFER_BIT);
        gl.depthFunc(gl.LESS);
        gl.depthMask(true);
        if (progSurfPeel && surfPeelLocs && rec.vaoZ && !hasAlphaDiscard) {
            gl.useProgram(progSurfPeel);
            gl.bindVertexArray(rec.vaoZ);
            if (hasAnyClip) {
                aux.bindCommonFrameUniforms(gl, surfPeelLocs, params, shared.rotBuf, shared.clipBuf);
                gl.uniform3f(surfPeelLocs.uShift, mesh.centre[0] - params.centre[0], mesh.centre[1] - params.centre[1], mesh.centre[2] - params.centre[2]);
            } else {
                _bindDepthProgFrameUniforms(gl, surfPeelLocs, mesh, params, aux, shared);
            }
            gl.uniform1i(surfPeelLocs.uHasClip, hasAnyClip ? 1 : 0);
            gl.activeTexture(gl.TEXTURE7);
            gl.bindTexture(gl.TEXTURE_2D, bucket.frontDepthTex);
            gl.activeTexture(gl.TEXTURE0);
            gl.drawElements(gl.TRIANGLES, rec.idxCount, rec.idxType, 0);
        } else {
            gl.useProgram(progSurf);
            gl.bindVertexArray(rec.vao);
            gl.activeTexture(gl.TEXTURE7);
            gl.bindTexture(gl.TEXTURE_2D, bucket.frontDepthTex);
            gl.activeTexture(gl.TEXTURE8);
            gl.bindTexture(gl.TEXTURE_2D, shared.unitDummyDepthTex);
            gl.activeTexture(gl.TEXTURE0);
            gl.uniform1i(surfLocs.uHasPeel, 1);
            gl.uniform1i(surfLocs.uWireOnly, 0);
            gl.uniform1i(surfLocs.uZOnly, 2);
            gl.drawElements(gl.TRIANGLES, rec.idxCount, rec.idxType, 0);
        }
    }

    // Pass 3: shade front shell with Beer-Lambert thickness + Fresnel + enclosure AO
    gl.useProgram(progSurf);
    gl.bindVertexArray(rec.vao);
    gl.bindFramebuffer(gl.FRAMEBUFFER, bucket.fbo);
    gl.viewport(0, 0, params.w, params.h);
    gl.colorMask(true, true, true, true);
    gl.depthFunc(gl.LEQUAL);
    gl.depthMask(false);
    gl.enable(gl.BLEND);
    gl.blendFuncSeparate(gl.ONE, gl.ONE_MINUS_SRC_ALPHA, gl.ONE, gl.ONE_MINUS_SRC_ALPHA);
    if (canCullBack) {
        gl.enable(gl.CULL_FACE);
        gl.cullFace(gl.BACK);
    } else {
        gl.disable(gl.CULL_FACE);
    }
    gl.activeTexture(gl.TEXTURE7);
    gl.bindTexture(gl.TEXTURE_2D, bucket.frontDepthTex);
    gl.activeTexture(gl.TEXTURE8);
    gl.bindTexture(gl.TEXTURE_2D, needsPeelBack ? bucket.peelDepthTex : shared.unitDummyDepthTex);
    gl.activeTexture(gl.TEXTURE0);
    gl.uniform1i(surfLocs.uHasPeel, 1);
    gl.uniform1i(surfLocs.uWireOnly, 0);
    gl.uniform1i(surfLocs.uZOnly, 0);
    gl.drawElements(gl.TRIANGLES, rec.idxCount, rec.idxType, 0);
    gl.disable(gl.CULL_FACE);
    shared.bindDummyDepthSamplers(gl, null);
    gl.bindVertexArray(null);
    if (st.style === 'mesh') {
        _drawSurfaceWire(gl, rec, st, palTex, cm, shared);
    }
}

function extentForSurfaces(renderer, cx, cy, cz) {
    let maxR = 0;
    const surfs = collectSurfaces(renderer);
    for (let i = 0; i < surfs.length; i++) {
        const st = surfs[i];
        const mc = st.mesh.centre;
        if (mc && Number.isFinite(mc[0]) && Number.isFinite(mc[1]) && Number.isFinite(mc[2])) {
            const mr = Number.isFinite(st.mesh.radius) ? st.mesh.radius : 0;
            const d = Math.hypot(mc[0] - cx, mc[1] - cy, mc[2] - cz) + mr;
            if (Number.isFinite(d) && d > maxR) maxR = d;
        }
    }
    return maxR;
}

function releaseSurface(gl, canDel, renderer, id, aux) {
    const relId = id || 'default';
    const pk = aux.ownerKey(renderer, relId);
    const sp = surfPalMap.get(pk);
    if (sp) {
        if (canDel && sp.tex) try { gl.deleteTexture(sp.tex); } catch (_) {}
        surfPalMap.delete(pk);
    }
    const keepMeshes = new Set();
    if (renderer) {
        if (renderer._surfaceLayers) {
            for (const [lid, st] of renderer._surfaceLayers.entries()) {
                if (lid !== relId && st && st.mesh) keepMeshes.add(st.mesh);
            }
        }
        if (relId !== 'default' && renderer._surfaceLayer && renderer._surfaceLayer.mesh) {
            keepMeshes.add(renderer._surfaceLayer.mesh);
        }
    }
    for (let i = meshGlLru.length - 1; i >= 0; i--) {
        const rec = meshGlLru[i];
        if (rec && rec.owners && rec.owners.has(renderer) && !keepMeshes.has(rec.mesh)) {
            rec.owners.delete(renderer);
            if (rec.owners.size === 0) {
                meshGlMap.delete(rec.mesh);
                if (canDel) _deleteMeshRec(gl, rec);
                meshGlLru.splice(i, 1);
            }
        }
    }
}

function releaseOwner(gl, canDel, renderer) {
    const pr = resPalMap.get(renderer);
    if (pr) {
        if (canDel && pr.tex) try { gl.deleteTexture(pr.tex); } catch (_) {}
        resPalMap.delete(renderer);
    }
    for (const [k, sp] of Array.from(surfPalMap.entries())) {
        if (sp && sp.owner === renderer) {
            if (canDel && sp.tex) try { gl.deleteTexture(sp.tex); } catch (_) {}
            surfPalMap.delete(k);
        }
    }
    for (let i = meshGlLru.length - 1; i >= 0; i--) {
        const rec = meshGlLru[i];
        if (rec && rec.owners && rec.owners.has(renderer)) {
            rec.owners.delete(renderer);
            if (rec.owners.size === 0) {
                meshGlMap.delete(rec.mesh);
                if (canDel) _deleteMeshRec(gl, rec);
                meshGlLru.splice(i, 1);
            }
        }
    }
}

function resetGL(gl, canDel) {
    if (canDel) {
        if (progSurf) try { gl.deleteProgram(progSurf); } catch (_) {}
        if (progSurfZ) try { gl.deleteProgram(progSurfZ); } catch (_) {}
        if (progSurfPeel) try { gl.deleteProgram(progSurfPeel); } catch (_) {}
        if (progCap) try { gl.deleteProgram(progCap); } catch (_) {}
        for (const rec of meshGlLru) _deleteMeshRec(gl, rec);
        for (const p of resPalMap.values()) { if (p.tex) try { gl.deleteTexture(p.tex); } catch (_) {} }
        for (const p of surfPalMap.values()) { if (p.tex) try { gl.deleteTexture(p.tex); } catch (_) {} }
    }
    progSurf = null; progSurfZ = null; progSurfPeel = null; progCap = null; progsFailed = false;
    surfLocs = null; surfZLocs = null; surfPeelLocs = null; capLocs = null;
    _projPackScratch = null;
    meshGlMap = new WeakMap();
    meshGlLru.length = 0;
    resPalMap.clear();
    surfPalMap.clear();
}

function isEmpty() {
    return resPalMap.size === 0 && surfPalMap.size === 0 && meshGlLru.length === 0;
}

function stats() {
    return {
        surfacePalCount: surfPalMap.size,
        meshLruCount: meshGlLru.length,
    };
}

window.py2dmolLayerSurface = {
    ensurePrograms,
    collectSurfaces,
    classifySurface,
    needsOffscreenTarget,
    drawSurface,
    extentForSurfaces,
    releaseSurface,
    releaseOwner,
    resetGL,
    isEmpty,
    stats,
};
})();
