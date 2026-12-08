// ============================================================================
// src/cartoon/paintgl_layers_aux.js
// --------------------------------
// AI Context: SHARED LAYER SHADER/TEXTURE/UNIFORM & CUTAWAY CAP HELPERS
// - Publishes window.py2dmolLayerAux used by cartoon/paintgl_layers.js and
//   cartoon/paintgl_shapes.js so colormap/palette LUT uploads, frame/clip
//   uniform binding, quad wireframe indexing, and solid planar cutaway cap
//   rendering share one code path without duplicating GL boilerplate.
// ============================================================================
(function () {
'use strict';

if (typeof window === 'undefined') return;

function buildCapFS(clipGlsl) {
    return `#version 300 es
precision highp float;
precision highp int;
${clipGlsl}

uniform sampler2D uCapMaskTex;
uniform int uCapPlaneIdx;
uniform vec2 uSize;
uniform vec2 uZRange;
uniform float uScale;
uniform float uPersp;
uniform float uFL;
uniform vec3 uCapColor;

out vec4 fragColor;

void main() {
  ivec2 px = ivec2(gl_FragCoord.xy);
  ivec2 sz = ivec2(uSize);
  vec2 cnt = texelFetch(uCapMaskTex, px, 0).rg;
  if (cnt.g <= cnt.r + 0.001) discard;

  vec4 pl = vec4(0.0, 0.0, -1.0, 0.0);
  for (int i = 0; i < 4; i++) {
    if (i == uCapPlaneIdx) { pl = uClipPlanes[i]; break; }
  }
  vec2 u = (gl_FragCoord.xy - 0.5 * uSize) / max(1e-6, uScale);
  vec3 vPos;
  if (uPersp > 0.5) {
    float denom = pl.x * u.x + pl.y * u.y - pl.z * uFL;
    if (denom <= 1e-4) discard;
    float s = -(pl.z * uFL + pl.w) / denom;
    if (s <= 0.02) discard;
    vPos = vec3(u.x * s, u.y * s, uFL * (1.0 - s));
  } else {
    if (pl.z >= -1e-4) discard;
    float zv = -(pl.x * u.x + pl.y * u.y + pl.w) / pl.z;
    vPos = vec3(u.x, u.y, zv);
  }
  if (uClipNear > uClipFar && (vPos.z > uClipNear || vPos.z < uClipFar)) discard;
  for (int j = 0; j < 4; j++) {
    if (j >= uClipPlaneCount) break;
    if (j == uCapPlaneIdx) continue;
    if (dot(uClipPlanes[j].xyz, vPos) + uClipPlanes[j].w < -1e-4) discard;
  }

  float t01 = (vPos.z - uZRange.x) / max(1e-6, uZRange.y - uZRange.x);
  if (t01 < 0.0 || t01 > 1.0) discard;
  gl_FragDepth = clamp(1.0 - t01, 0.0001, 0.9999);

  float rim = 0.0;
  if (px.x > 0 && px.x < sz.x - 1 && px.y > 0 && px.y < sz.y - 1) {
    vec2 cL = texelFetch(uCapMaskTex, px + ivec2(-1, 0), 0).rg;
    vec2 cR = texelFetch(uCapMaskTex, px + ivec2(1, 0), 0).rg;
    vec2 cD = texelFetch(uCapMaskTex, px + ivec2(0, -1), 0).rg;
    vec2 cU = texelFetch(uCapMaskTex, px + ivec2(0, 1), 0).rg;
    if (cL.g <= cL.r + 0.001 || cR.g <= cR.r + 0.001 || cD.g <= cD.r + 0.001 || cU.g <= cU.r + 0.001) rim = 1.0;
  }
  vec3 nCap = normalize(-pl.xyz);
  float ndl = max(0.0, dot(nCap, vec3(-0.3522082, 0.5534701, 0.7547319)));
  vec3 c = uCapColor * (0.64 + 0.32 * ndl);
  c = mix(c, c * 0.70, rim * 0.65);
  fragColor = vec4(c, 1.0);
}
`;
}

const _defaultRotBuf = new Float32Array(9);
const _defaultClipBuf = new Float32Array(16);
const _ownerTags = new WeakMap();
let _ownerSeq = 0;
let _resPalBuildCount = 0;

function ownerTag(renderer) {
    if (!renderer || typeof renderer !== 'object') return 'anon';
    let tag = _ownerTags.get(renderer);
    if (!tag) {
        tag = `${renderer.viewerId || 'r'}#${++_ownerSeq}`;
        _ownerTags.set(renderer, tag);
    }
    return tag;
}

function ownerKey(renderer, id) {
    return `${ownerTag(renderer)}:${id || 'default'}`;
}

const COMMON_FRAME_UNIFORMS = [
    'uRot', 'uSize', 'uZRange', 'uScale', 'uPersp', 'uFL',
    'uViewportOrg', 'uClipNear', 'uClipFar', 'uClipFade',
    'uClipPlaneCount', 'uClipView',
];

function getCommonFrameLocs(gl, prog, extraUniforms, attribNames) {
    const locs = {};
    for (let i = 0; i < COMMON_FRAME_UNIFORMS.length; i++) {
        const u = COMMON_FRAME_UNIFORMS[i];
        locs[u] = gl.getUniformLocation(prog, u);
    }
    locs.uClipPlanes = gl.getUniformLocation(prog, 'uClipPlanes[0]');
    if (Array.isArray(extraUniforms)) {
        for (let i = 0; i < extraUniforms.length; i++) {
            const u = extraUniforms[i];
            locs[u] = gl.getUniformLocation(prog, u);
        }
    }
    if (Array.isArray(attribNames)) {
        for (let i = 0; i < attribNames.length; i++) {
            const a = attribNames[i];
            locs[a] = gl.getAttribLocation(prog, a);
        }
    }
    return locs;
}

function bindScalarAlphaUniforms(gl, locs, so, fallbackMin, fallbackMax) {
    gl.uniform1f(locs.uScalarAlphaOn, so ? 1.0 : 0.0);
    if (so) {
        const aLo = (so.vmin !== null && so.vmin !== undefined) ? so.vmin : fallbackMin;
        const aHi = (so.vmax !== null && so.vmax !== undefined) ? so.vmax : fallbackMax;
        gl.uniform2f(locs.uAlphaRange, so.min, so.max);
        gl.uniform2f(locs.uAlphaBounds, aLo, aHi);
        gl.uniform1f(locs.uAlphaPow, so.power || 1.0);
        const hasDisc = so.discardBelow !== null && so.discardBelow !== undefined;
        gl.uniform1f(locs.uAlphaDiscard, hasDisc ? 1.0 : 0.0);
        gl.uniform1f(locs.uAlphaCutoff, hasDisc ? so.discardBelow : -1e30);
        gl.uniform1f(locs.uAlphaRev, so.reverse ? 1.0 : 0.0);
    } else {
        gl.uniform2f(locs.uAlphaRange, 1.0, 1.0);
        gl.uniform2f(locs.uAlphaBounds, 0.0, 1.0);
        gl.uniform1f(locs.uAlphaPow, 1.0);
        gl.uniform1f(locs.uAlphaDiscard, 0.0);
        gl.uniform1f(locs.uAlphaCutoff, -1e30);
        gl.uniform1f(locs.uAlphaRev, 0.0);
    }
}

function makeStaticVbo(gl, target, data, attribLoc, size, type, normalized) {
    const buf = gl.createBuffer();
    gl.bindBuffer(target, buf);
    gl.bufferData(target, data, gl.STATIC_DRAW);
    if (attribLoc !== undefined && attribLoc >= 0) {
        gl.enableVertexAttribArray(attribLoc);
        gl.vertexAttribPointer(attribLoc, size, type, !!normalized, 0, 0);
    }
    return buf;
}

function rotMat3ColMajor(R, outBuf) {
    const o = outBuf || new Float32Array(9);
    o[0] = R[0][0]; o[1] = R[1][0]; o[2] = R[2][0];
    o[3] = R[0][1]; o[4] = R[1][1]; o[5] = R[2][1];
    o[6] = R[0][2]; o[7] = R[1][2]; o[8] = R[2][2];
    return o;
}

function syncClipPlanesBuf(clipPlanes, outBuf) {
    const buf = outBuf || _defaultClipBuf;
    if (!Array.isArray(clipPlanes) || !clipPlanes.length) return 0;
    const n = Math.min(4, clipPlanes.length);
    buf.fill(0);
    for (let i = 0; i < n; i++) {
        const p = clipPlanes[i];
        const v = (p && p.v) ? p.v : p;
        buf[i * 4] = Number(v[0]) || 0;
        buf[i * 4 + 1] = Number(v[1]) || 0;
        buf[i * 4 + 2] = Number(v[2]) || 0;
        buf[i * 4 + 3] = Number(v[3]) || 0;
    }
    return n;
}

function bindClipPlaneUniforms(gl, locs, params, outBuf) {
    const buf = outBuf || _defaultClipBuf;
    const nCp = syncClipPlanesBuf(params.clipPlanes, buf);
    if (locs.uClipPlaneCount) gl.uniform1i(locs.uClipPlaneCount, nCp);
    if (nCp > 0) {
        if (locs.uClipPlanes) gl.uniform4fv(locs.uClipPlanes, buf);
        if (locs.uClipView) gl.uniform4f(locs.uClipView, params.w, params.h, params.scale, params.persp ? params.fl : 0);
    }
    return nCp;
}

function bindCommonFrameUniforms(gl, locs, params, rotBuf, clipBuf) {
    if (locs.uRot && params.rot) gl.uniformMatrix3fv(locs.uRot, false, rotMat3ColMajor(params.rot, rotBuf || _defaultRotBuf));
    if (locs.uSize) gl.uniform2f(locs.uSize, params.w, params.h);
    if (locs.uZRange) gl.uniform2f(locs.uZRange, params.zRange[0], params.zRange[1]);
    if (locs.uScale) gl.uniform1f(locs.uScale, params.scale);
    if (locs.uPersp) gl.uniform1f(locs.uPersp, params.persp ? 1 : 0);
    if (locs.uFL) gl.uniform1f(locs.uFL, params.fl);
    if (locs.uViewportOrg) gl.uniform2f(locs.uViewportOrg, params._vpOrgX || 0, params._vpOrgY || 0);
    if (locs.uClipNear) gl.uniform1f(locs.uClipNear, (params.clip && params.clip.near) || 0);
    if (locs.uClipFar) gl.uniform1f(locs.uClipFar, (params.clip && params.clip.far) || 0);
    if (locs.uClipFade) gl.uniform1f(locs.uClipFade, (params.clip && params.clip.fade) || 0);
    return bindClipPlaneUniforms(gl, locs, params, clipBuf);
}

function makeNearestTex(gl, internalFmt, fmt, type, w, h) {
    gl.activeTexture(gl.TEXTURE0);
    const tex = gl.createTexture();
    gl.bindTexture(gl.TEXTURE_2D, tex);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    gl.texImage2D(gl.TEXTURE_2D, 0, internalFmt, w, h, 0, fmt, type, null);
    return tex;
}

function ensureCapMaskFbo(gl, b) {
    if (b.capMaskFbo && b.capMaskTex) return b.capMaskFbo;
    const tex = makeNearestTex(gl, gl.RGBA8, gl.RGBA, gl.UNSIGNED_BYTE, b.w, b.h);
    const fbo = gl.createFramebuffer();
    gl.bindFramebuffer(gl.FRAMEBUFFER, fbo);
    gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, tex, 0);
    gl.drawBuffers([gl.COLOR_ATTACHMENT0]);
    const ok = gl.checkFramebufferStatus(gl.FRAMEBUFFER) === gl.FRAMEBUFFER_COMPLETE;
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    if (!ok) {
        try { gl.deleteFramebuffer(fbo); } catch (_) {}
        try { gl.deleteTexture(tex); } catch (_) {}
        return null;
    }
    b.capMaskFbo = fbo;
    b.capMaskTex = tex;
    return fbo;
}

function parseCssRgba255(col, fallback) {
    const cm = window.py2dmolColormaps;
    const fb = fallback ? [fallback[0], fallback[1], fallback[2], fallback[3] ?? 255] : [185, 195, 210, 255];
    if (cm && typeof cm.parseRgba255 === 'function') return cm.parseRgba255(col, fb);
    if (!col) return fb;
    if (Array.isArray(col) && col.length >= 3) {
        const s = (col[0] <= 1 && col[1] <= 1 && col[2] <= 1) ? 255 : 1;
        const a = col.length >= 4 ? (col[3] <= 1 ? col[3] * 255 : col[3]) : 255;
        return [Math.round(col[0] * s), Math.round(col[1] * s), Math.round(col[2] * s), Math.round(a)];
    }
    if (typeof col === 'string') {
        const hx = col.trim().toLowerCase().match(/^#([0-9a-f]{6})([0-9a-f]{2})?$/i);
        if (hx) {
            const n = parseInt(hx[1], 16);
            return [(n >> 16) & 255, (n >> 8) & 255, n & 255, hx[2] ? parseInt(hx[2], 16) : 255];
        }
    }
    return fb;
}

function _uploadRgbaTex(gl, unit, tex, w, h, data, linear) {
    gl.activeTexture(unit);
    gl.bindTexture(gl.TEXTURE_2D, tex);
    const flt = linear ? gl.LINEAR : gl.NEAREST;
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, flt);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, flt);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    gl.pixelStorei(gl.UNPACK_ALIGNMENT, 1);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA8, w, h, 0, gl.RGBA, gl.UNSIGNED_BYTE, data);
    gl.activeTexture(gl.TEXTURE0);
}

function syncColormapTex(gl, cmapTexMap, name, reverse) {
    const cm = window.py2dmolColormaps;
    const resolved = (cm && typeof cm.resolveColormap === 'function') ? cm.resolveColormap(name, reverse) : null;
    const key = resolved ? resolved.name : 'viridis';
    const ver = resolved ? resolved.version : 1;
    const revFlag = resolved ? (resolved.reversed ? 1.0 : 0.0) : (reverse ? 1.0 : 0.0);
    let rec = cmapTexMap.get(key);
    if (!rec) {
        rec = { tex: gl.createTexture(), version: -1, hasAlpha: false };
        cmapTexMap.set(key, rec);
    }
    if (rec.version !== ver) {
        let lut;
        if (resolved && resolved.lut) {
            lut = resolved.lut;
            rec.hasAlpha = !!resolved.hasAlpha;
        } else {
            lut = new Uint8Array(256 * 4);
            for (let i = 0; i < 256; i++) {
                lut[i * 4] = Math.round(68 + (253 - 68) * (i / 255));
                lut[i * 4 + 1] = Math.round(1 + (231 - 1) * (i / 255));
                lut[i * 4 + 2] = Math.round(84 + (37 - 84) * (i / 255));
                lut[i * 4 + 3] = 255;
            }
            rec.hasAlpha = false;
        }
        _uploadRgbaTex(gl, gl.TEXTURE5, rec.tex, 256, 1, lut, true);
        rec.version = ver;
    }
    return { tex: rec.tex, rev: revFlag, hasAlpha: rec.hasAlpha };
}

function syncResPaletteTex(gl, resPalMap, renderer) {
    const n = (renderer && renderer.coords) ? renderer.coords.length : 1;
    const cols = renderer && (renderer.colorMode === 'plddt' || renderer.colorMode === 'deepmind')
        ? renderer.plddtColors : renderer && renderer.colors;
    const sig = `${n}:${renderer && renderer.currentObjectName}:${renderer && renderer.currentFrame}:${renderer && renderer.colorMode}:${renderer && renderer.ssPalette}:${cols ? cols.length : 0}`;
    let rec = resPalMap.get(renderer);
    if (!rec) {
        rec = { tex: gl.createTexture(), w: 256, h: 0, sig: '', lastCols: undefined };
        resPalMap.set(renderer, rec);
    }
    const normCols = cols || null;
    const w = 256;
    const h = Math.max(1, Math.ceil(n / w));
    if (rec.sig !== sig || rec.h !== h || rec.lastCols !== normCols) {
        const data = new Uint8Array(w * h * 4);
        for (let i = 0; i < n; i++) {
            const rgb = (renderer && typeof renderer.getAtomColor === 'function')
                ? parseCssRgba255(renderer.getAtomColor(i))
                : [185, 195, 210, 255];
            data[i * 4] = rgb[0];
            data[i * 4 + 1] = rgb[1];
            data[i * 4 + 2] = rgb[2];
            data[i * 4 + 3] = 255;
        }
        _uploadRgbaTex(gl, gl.TEXTURE6, rec.tex, w, h, data, false);
        rec.h = h;
        rec.sig = sig;
        rec.lastCols = normCols;
        _resPalBuildCount++;
    }
    return rec.tex;
}

function surfPalHasAlpha(st) {
    if (!st) return false;
    if (st.categoryVisible && Object.keys(st.categoryVisible).length > 0) return true;
    if (st.categoryOpacity && Object.keys(st.categoryOpacity).length > 0) return true;
    return st.colorMode === 'palette' && st.palette != null;
}

function syncSurfPaletteTex(gl, surfPalMap, renderer, st, ownerKey) {
    const pal = st && st.palette;
    const catVis = (st && st.categoryVisible) || {};
    const catOp = (st && st.categoryOpacity) || {};
    const fb0 = Math.round(((st && st.solidColor && st.solidColor[0]) ?? 0.76) * 255);
    const fb1 = Math.round(((st && st.solidColor && st.solidColor[1]) ?? 0.80) * 255);
    const fb2 = Math.round(((st && st.solidColor && st.solidColor[2]) ?? 0.86) * 255);
    const palVer = (st && st.paletteVersion) || 0;
    let visCount = 0;
    for (const _ in catVis) visCount++;
    let opCount = 0;
    for (const _ in catOp) opCount++;
    const isAtomPalette = !pal && st && st.colorMode !== 'solid' && renderer && renderer.coords && typeof renderer.getAtomColor === 'function';
    const cols = isAtomPalette && (renderer.colorMode === 'plddt' || renderer.colorMode === 'deepmind')
        ? renderer.plddtColors : (isAtomPalette ? renderer.colors : null);
    const atomN = isAtomPalette ? renderer.coords.length : 0;
    const atomObj = isAtomPalette ? renderer.currentObjectName : null;
    const atomFrame = isAtomPalette ? renderer.currentFrame : -1;
    const atomCM = isAtomPalette ? renderer.colorMode : null;
    const atomSS = isAtomPalette ? renderer.ssPalette : null;

    const pk = ownerKey(renderer, (st && st.id) || 'default');
    let rec = surfPalMap.get(pk);
    if (!rec) {
        rec = {
            owner: renderer, tex: gl.createTexture(), w: 256, h: 0, sig: '', hasTranslucent: false,
            lastPalVer: -1, lastFb0: -1, lastFb1: -1, lastFb2: -1, lastVisCount: -1, lastOpCount: -1,
            lastPalRef: null, lastVisRef: null, lastOpRef: null,
            lastIsAtom: false, lastAtomN: -1, lastObj: null, lastFrame: -1, lastCM: null, lastSS: null, lastCols: null,
        };
        surfPalMap.set(pk, rec);
    }
    const fastMatch = (
        rec.lastPalVer === palVer
        && rec.lastFb0 === fb0 && rec.lastFb1 === fb1 && rec.lastFb2 === fb2
        && rec.lastVisCount === visCount && rec.lastOpCount === opCount
        && rec.lastPalRef === pal && rec.lastVisRef === catVis && rec.lastOpRef === catOp
        && rec.lastIsAtom === isAtomPalette
        && (!isAtomPalette || (
            rec.lastAtomN === atomN && rec.lastObj === atomObj && rec.lastFrame === atomFrame
            && rec.lastCM === atomCM && rec.lastSS === atomSS && rec.lastCols === cols
        ))
    );
    if (fastMatch) {
        return { tex: rec.tex, hasTranslucent: rec.hasTranslucent };
    }

    const fallback = [fb0, fb1, fb2, 255];
    const visSig = visCount ? Object.keys(catVis).sort().map((k) => `${k}:${catVis[k] ? 1 : 0}`).join(',') : '';
    const opSig = opCount ? Object.keys(catOp).sort().map((k) => `${k}:${catOp[k]}`).join(',') : '';
    const atomSig = isAtomPalette
        ? `${atomN}:${atomObj}:${atomFrame}:${atomCM}:${atomSS}:${cols ? cols.length : 0}`
        : 'noatom';
    const sig = `${palVer}:${fb0},${fb1},${fb2}:${visSig}:${opSig}:${atomSig}`;
    if (rec.sig !== sig) {
        const idMap = new Map();
        let maxId = 0;
        const putId = (id, rawCol) => {
            if (!Number.isInteger(id) || id < 0 || id > 65535) return;
            idMap.set(id, rawCol);
            if (id > maxId) maxId = id;
        };
        if (Array.isArray(pal)) {
            for (let i = 0; i < pal.length && i <= 65535; i++) {
                if (pal[i] !== undefined && pal[i] !== null) putId(i, pal[i]);
            }
        } else if (pal && typeof pal === 'object') {
            for (const [k, v] of Object.entries(pal)) {
                if (v !== undefined && v !== null) putId(Number(k), v);
            }
        } else if (isAtomPalette) {
            const n = Math.min(65536, renderer.coords.length | 0);
            for (let i = 0; i < n; i++) putId(i, renderer.getAtomColor(i));
        }
        for (const k of Object.keys(catVis)) putId(Number(k), idMap.get(Number(k)));
        for (const k of Object.keys(catOp)) putId(Number(k), idMap.get(Number(k)));

        const w = 256;
        const h = Math.max(1, Math.ceil((maxId + 1) / w));
        const total = w * h;
        const data = new Uint8Array(total * 4);
        for (let i = 0; i < total; i++) {
            data[i * 4] = fallback[0];
            data[i * 4 + 1] = fallback[1];
            data[i * 4 + 2] = fallback[2];
            data[i * 4 + 3] = 255;
        }
        let hasTrans = false;
        for (const [id, rawCol] of idMap) {
            const rgba = rawCol != null ? parseCssRgba255(rawCol, fallback) : fallback;
            const vis = catVis[id] !== undefined ? catVis[id] !== false
                : (catVis[String(id)] !== undefined ? catVis[String(id)] !== false : true);
            const opMul = catOp[id] !== undefined ? Number(catOp[id])
                : (catOp[String(id)] !== undefined ? Number(catOp[String(id)]) : 1.0);
            const finalA = vis ? Math.max(0, Math.min(255, Math.round(rgba[3] * (Number.isFinite(opMul) ? opMul : 1)))) : 0;
            if (finalA > 1 && finalA < 252) hasTrans = true;
            const o = id * 4;
            data[o] = rgba[0];
            data[o + 1] = rgba[1];
            data[o + 2] = rgba[2];
            data[o + 3] = finalA;
        }
        _uploadRgbaTex(gl, gl.TEXTURE6, rec.tex, w, h, data, false);
        rec.h = h;
        rec.sig = sig;
        rec.hasTranslucent = hasTrans;
    }
    rec.lastPalVer = palVer;
    rec.lastFb0 = fb0; rec.lastFb1 = fb1; rec.lastFb2 = fb2;
    rec.lastVisCount = visCount; rec.lastOpCount = opCount;
    rec.lastPalRef = pal; rec.lastVisRef = catVis; rec.lastOpRef = catOp;
    rec.lastIsAtom = isAtomPalette;
    rec.lastAtomN = atomN; rec.lastObj = atomObj; rec.lastFrame = atomFrame;
    rec.lastCM = atomCM; rec.lastSS = atomSS; rec.lastCols = cols;
    return { tex: rec.tex, hasTranslucent: rec.hasTranslucent };
}

function buildQuadWireframeIndices(indices, vCount) {
    const nIdx = indices.length;
    const stride = Math.max(1048576, (vCount | 0) + 1);
    const seen = new Set();
    const out = [];
    const addEdge = (a, b) => {
        if (a === b) return;
        const u = a < b ? a : b, v = a < b ? b : a;
        const k = (u < stride && v < stride) ? (u * stride + v) : `${u}:${v}`;
        if (seen.has(k)) return;
        seen.add(k);
        out.push(a, b);
    };
    const addIfNotDiag = (p, q, du, dv) => {
        const mn = p < q ? p : q, mx = p < q ? q : p;
        if (mn !== du || mx !== dv) addEdge(p, q);
    };
    let t = 0;
    while (t < nIdx) {
        if (t + 5 < nIdx) {
            const a0 = indices[t], b0 = indices[t + 1], c0 = indices[t + 2];
            const a1 = indices[t + 3], b1 = indices[t + 4], c1 = indices[t + 5];
            let sh0 = -1, sh1 = -1, shCount = 0;
            if (a0 === a1 || a0 === b1 || a0 === c1) { sh0 = a0; shCount = 1; }
            if (b0 === a1 || b0 === b1 || b0 === c1) { if (shCount === 0) sh0 = b0; else sh1 = b0; shCount++; }
            if (c0 === a1 || c0 === b1 || c0 === c1) { if (shCount === 0) sh0 = c0; else if (shCount === 1) sh1 = c0; shCount++; }
            if (shCount === 2) {
                const du = sh0 < sh1 ? sh0 : sh1, dv = sh0 < sh1 ? sh1 : sh0;
                addIfNotDiag(a0, b0, du, dv);
                addIfNotDiag(b0, c0, du, dv);
                addIfNotDiag(c0, a0, du, dv);
                addIfNotDiag(a1, b1, du, dv);
                addIfNotDiag(b1, c1, du, dv);
                addIfNotDiag(c1, a1, du, dv);
                t += 6;
                continue;
            }
        }
        addEdge(indices[t], indices[t + 1]);
        addEdge(indices[t + 1], indices[t + 2]);
        addEdge(indices[t + 2], indices[t]);
        t += 3;
    }
    return vCount < 65535 ? new Uint16Array(out) : new Uint32Array(out);
}

function drawPlanarClipCaps(gl, ctx) {
    const { progCap, capLocs, progSurf, surfLocs, unitDummyDepthTex, params, bucket, rec, st, palTex, bindDummyDepthSamplers, clipBuf } = ctx;
    if (!progCap || !capLocs || !Array.isArray(params.clipPlanes) || !params.clipPlanes.length) return;
    const cp = params.clipPlanes;
    const nCp = Math.min(4, cp.length);
    let hasPlanar = false;
    for (let pi = 0; pi < nCp; pi++) {
        if (cp[pi] && cp[pi].cap === 'planar') { hasPlanar = true; break; }
    }
    if (!hasPlanar) return;
    ensureCapMaskFbo(gl, bucket);
    if (!bucket.capMaskFbo || !bucket.capMaskTex) return;

    // Pass A: rasterize front/back parity mask once across all active clip planes for this surface
    gl.bindFramebuffer(gl.FRAMEBUFFER, bucket.capMaskFbo);
    gl.viewport(0, 0, params.w, params.h);
    gl.clearColor(0, 0, 0, 0);
    gl.clear(gl.COLOR_BUFFER_BIT);
    gl.disable(gl.CULL_FACE);
    gl.disable(gl.DEPTH_TEST);
    gl.depthMask(false);
    gl.enable(gl.BLEND);
    gl.blendFunc(gl.ONE, gl.ONE);
    gl.colorMask(true, true, false, false);

    gl.useProgram(progSurf);
    gl.bindVertexArray(rec.vao);
    gl.activeTexture(gl.TEXTURE6);
    gl.bindTexture(gl.TEXTURE_2D, palTex);
    gl.uniform1i(surfLocs.uResPalTex, 6);
    bindDummyDepthSamplers(gl, true);
    gl.uniform1i(surfLocs.uHasPeel, 0);
    gl.uniform1i(surfLocs.uWireOnly, 0);
    gl.uniform1f(surfLocs.uWireZBias, 0.0);
    gl.uniform1i(surfLocs.uZOnly, 3);
    gl.drawElements(gl.TRIANGLES, rec.idxCount, rec.idxType, 0);
    gl.bindVertexArray(null);

    // Pass B: project interior pixels onto each planar cutaway face inside bucket.fbo
    gl.bindFramebuffer(gl.FRAMEBUFFER, bucket.fbo);
    gl.viewport(0, 0, params.w, params.h);
    gl.colorMask(true, true, true, true);
    gl.enable(gl.DEPTH_TEST);
    gl.depthFunc(gl.LESS);
    gl.depthMask(true);
    gl.disable(gl.BLEND);

    gl.useProgram(progCap);
    gl.activeTexture(gl.TEXTURE7);
    gl.bindTexture(gl.TEXTURE_2D, bucket.capMaskTex);
    gl.uniform1i(capLocs.uCapMaskTex, 7);
    bindCommonFrameUniforms(gl, capLocs, params, null, clipBuf);

    for (let pi = 0; pi < nCp; pi++) {
        const plane = cp[pi];
        if (!plane || plane.cap !== 'planar') continue;
        const capCol = plane.capColor ? parseCssRgba255(plane.capColor, [160, 174, 196, 255]) : null;
        const c3 = capCol
            ? [capCol[0] / 255, capCol[1] / 255, capCol[2] / 255]
            : (st.clipCapColor || [st.solidColor[0] * 0.85, st.solidColor[1] * 0.85, st.solidColor[2] * 0.85]);
        gl.uniform1i(capLocs.uCapPlaneIdx, pi);
        gl.uniform3f(capLocs.uCapColor, c3[0], c3[1], c3[2]);
        gl.drawArrays(gl.TRIANGLES, 0, 3);
    }

    gl.activeTexture(gl.TEXTURE7);
    gl.bindTexture(gl.TEXTURE_2D, unitDummyDepthTex);
    gl.activeTexture(gl.TEXTURE0);
    gl.useProgram(progSurf);
}

window.py2dmolLayerAux = {
    buildCapFS,
    ownerTag,
    ownerKey,
    getCommonFrameLocs,
    bindScalarAlphaUniforms,
    makeStaticVbo,
    rotMat3ColMajor,
    syncClipPlanesBuf,
    bindClipPlaneUniforms,
    bindCommonFrameUniforms,
    makeNearestTex,
    uploadRgbaTex: _uploadRgbaTex,
    ensureCapMaskFbo,
    parseCssRgba255,
    syncColormapTex,
    syncResPaletteTex,
    getResPalBuildCount: () => _resPalBuildCount,
    surfPalHasAlpha,
    syncSurfPaletteTex,
    buildQuadWireframeIndices,
    drawPlanarClipCaps,
};
}());
