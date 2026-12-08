// ============================================================================
// src/cartoon/paintgl_layers.js
// ----------------------------
// AI Context: WEBGL2 AUXILIARY LAYERS (GAUSSIAN SURFACE + 3D POINT CLOUD)
// - Renders molecular surfaces (opaque or 2-pass front-shell Fresnel/Beer-
//   Lambert translucency using hardware DEPTH_COMPONENT24 depth peeling) and
//   instanced 3D point clouds (sphere, disc, surfel, glow) inside paintgl's
//   existing WebGL2 context via window.py2dmolCartoonGPU._layersBridge.
// - Zero-burden guarantee: never allocates occ textures or GPU buffers unless
//   a renderer actively enables a Surface or PointCloud.
// ============================================================================
(function () {
'use strict';

if (typeof window === 'undefined') return;

function _bridge() {
    const G = window.py2dmolCartoonGPU;
    return (G && G._layersBridge) ? G._layersBridge : null;
}

const SURF_VS = `#version 300 es
precision highp float;
precision highp int;
in vec3 aPos;
in vec2 aNormOct;
in vec4 aEnc;
in float aResId;
in vec2 aProj;

uniform mat3 uRot;
uniform vec3 uShift;
uniform vec2 uSize;
uniform vec2 uZRange;
uniform float uScale;
uniform float uPersp;
uniform float uFL;

out vec3 vNorm;
out vec4 vEnc;
flat out float vResId;
out vec2 vProj;
out float vZv;
invariant gl_Position;

vec3 decodeOct(vec2 e) {
  vec3 n = vec3(e.x, e.y, 1.0 - abs(e.x) - abs(e.y));
  if (n.z < 0.0) {
    vec2 s = vec2(n.x >= 0.0 ? 1.0 : -1.0, n.y >= 0.0 ? 1.0 : -1.0);
    n.xy = (1.0 - abs(n.yx)) * s;
  }
  return normalize(n);
}

void main() {
  vec3 v = uRot * (aPos + uShift);
  float pe = uPersp > 0.5 ? uFL / max(0.1, uFL - v.z) : 1.0;
  vec2 ndc = vec2(2.0 * v.x * uScale * pe / max(1.0, uSize.x), 2.0 * v.y * uScale * pe / max(1.0, uSize.y));
  float t01 = (v.z - uZRange.x) / max(1e-6, uZRange.y - uZRange.x);
  gl_Position = vec4(ndc, 1.0 - 2.0 * t01, 1.0);
  vNorm = normalize(uRot * decodeOct(aNormOct / 32767.0));
  vEnc = aEnc;
  vResId = aResId;
  vProj = aProj;
  vZv = v.z;
}
`;

const COLORMAP_GLSL = `// precision highp float;
vec3 sampleColormap(int kind, float t) {
  float x = clamp(t, 0.0, 1.0);
  if (kind == 1) {
    vec3 lo = vec3(0.23, 0.30, 0.75);
    vec3 mid = vec3(0.86, 0.86, 0.86);
    vec3 hi = vec3(0.71, 0.02, 0.15);
    return x < 0.5 ? mix(lo, mid, x * 2.0) : mix(mid, hi, (x - 0.5) * 2.0);
  }
  if (kind == 2) {
    vec3 r = vec3(0.82, 0.14, 0.16);
    vec3 w = vec3(0.95, 0.95, 0.96);
    vec3 b = vec3(0.13, 0.34, 0.82);
    return x < 0.5 ? mix(b, w, x * 2.0) : mix(w, r, (x - 0.5) * 2.0);
  }
  if (kind == 3) {
    vec3 c0 = vec3(0.19, 0.07, 0.23);
    vec3 c1 = vec3(0.16, 0.48, 0.92);
    vec3 c2 = vec3(0.18, 0.82, 0.55);
    vec3 c3 = vec3(0.96, 0.78, 0.15);
    vec3 c4 = vec3(0.82, 0.16, 0.10);
    if (x < 0.25) return mix(c0, c1, x * 4.0);
    if (x < 0.50) return mix(c1, c2, (x - 0.25) * 4.0);
    if (x < 0.75) return mix(c2, c3, (x - 0.50) * 4.0);
    return mix(c3, c4, (x - 0.75) * 4.0);
  }
  if (kind == 4) {
    return mix(vec3(0.95, 0.92, 0.88), vec3(0.82, 0.10, 0.14), x);
  }
  vec3 v0 = vec3(0.267, 0.005, 0.329);
  vec3 v1 = vec3(0.190, 0.407, 0.556);
  vec3 v2 = vec3(0.208, 0.718, 0.472);
  vec3 v3 = vec3(0.993, 0.906, 0.144);
  if (x < 0.333) return mix(v0, v1, x * 3.0);
  if (x < 0.667) return mix(v1, v2, (x - 0.333) * 3.0);
  return mix(v2, v3, (x - 0.667) * 3.0);
}
`;

function _buildSurfFS(clipGlsl) {
    return `#version 300 es
precision highp float;
precision highp int;
${clipGlsl}
${COLORMAP_GLSL}

in vec3 vNorm;
in vec4 vEnc;
flat in float vResId;
in vec2 vProj;
in float vZv;

uniform int uZOnly;
uniform int uColorMode;
uniform int uSurfStyle;
uniform int uCmap;
uniform float uOpacity;
uniform float uValMin;
uniform float uValMax;
uniform vec3 uSolidCol;
uniform vec2 uZRange;
uniform sampler2D uResPalTex;
uniform sampler2D uFrontDepthTex;
uniform sampler2D uPeelDepthTex;

out vec4 fragColor;

void main() {
  if (clipped(vZv, 1.0)) discard;
  ivec2 px = ivec2(gl_FragCoord.xy);
  if (uZOnly == 1) {
    fragColor = vec4(1.0);
    return;
  }
  float dFront = texelFetch(uFrontDepthTex, px, 0).r;
  if (uZOnly == 2) {
    if (gl_FragCoord.z <= dFront + 2.0e-4) discard;
    fragColor = vec4(1.0);
    return;
  }
  if (uOpacity < 0.995 || uSurfStyle == 2) {
    if (abs(gl_FragCoord.z - dFront) > 2.5e-4) discard;
  }

  vec3 n = normalize(vNorm);
  if (!gl_FrontFacing) n = -n;

  float nearOcc = vEnc.r * 2.0;
  float farOcc = vEnc.g * 2.0;
  float wideOcc = vEnc.b;
  float ao = clamp(1.0 - 0.36 * clamp(nearOcc - 0.30, 0.0, 1.2) - 0.34 * clamp(farOcc - 0.25, 0.0, 1.2) - 0.30 * wideOcc, 0.24, 1.0);

  vec3 baseCol = uSolidCol;
  if (uColorMode == 0 && vResId >= -0.25) {
    int rid = int(floor(vResId + 0.5));
    if (rid >= 0) {
      baseCol = texelFetch(uResPalTex, ivec2(rid & 255, rid >> 8), 0).rgb;
    }
  } else if (uColorMode == 2) {
    if (vProj.y > 0.5 && !isnan(vProj.x) && !isinf(vProj.x)) {
      float span = max(1e-6, uValMax - uValMin);
      baseCol = sampleColormap(uCmap, (vProj.x - uValMin) / span);
    } else {
      baseCol = mix(uSolidCol, vec3(0.55, 0.58, 0.64), 0.5);
    }
  }

  vec3 litDir = normalize(vec3(-0.35, 0.55, 0.75));
  float ndl = max(0.0, dot(n, litDir));
  float ndv = clamp(abs(n.z), 0.0, 1.0);
  float wrap = 0.52 + 0.48 * ndl;
  float spec = pow(max(0.0, reflect(-litDir, n).z), 20.0) * 0.22;
  vec3 shadedCol = baseCol * (wrap * ao) + vec3(spec * ao);

  float alpha = uOpacity;
  vec3 outCol = shadedCol;
  if (uSurfStyle == 1) {
    outCol = baseCol * mix(0.75, 1.0, ao);
  } else if (uSurfStyle == 2) {
    float dBack = texelFetch(uPeelDepthTex, px, 0).r;
    float zFront = mix(uZRange.x, uZRange.y, 1.0 - dFront);
    float zBack = mix(uZRange.x, uZRange.y, 1.0 - dBack);
    float thick = (dBack >= 0.9995) ? 2.5 : clamp(zFront - zBack, 0.0, 14.0);
    float fresnel = 0.08 + 0.92 * pow(1.0 - ndv, 2.8);
    float absorb = 1.0 - exp(-thick * (0.14 + 0.48 * uOpacity));
    alpha = clamp(mix(uOpacity * 0.55, 0.96, fresnel * 0.72 + absorb * 0.36), 0.08, 0.98);
    outCol = mix(shadedCol, shadedCol * 1.18 + vec3(0.14), fresnel * 0.48);
  } else if (uSurfStyle == 3) {
    float rim = pow(1.0 - ndv, 1.6);
    alpha = clamp(uOpacity * (0.18 + 0.82 * rim), 0.05, 0.98);
    outCol = mix(shadedCol, baseCol * 1.15 + vec3(0.08), rim * 0.5);
  }

  fragColor = vec4(outCol * alpha, alpha);
}
`;
}

const POINT_VS = `#version 300 es
precision highp float;
precision highp int;
in vec2 aCorner;
in vec3 aPos;
in float aRad;
in float aVal;
in float aFilterVal;
in float aCatSlot;
in vec4 aCol;
in vec3 aNorm;

uniform mat3 uRot;
uniform vec3 uShift;
uniform vec2 uSize;
uniform vec2 uZRange;
uniform float uScale;
uniform float uPersp;
uniform float uFL;
uniform float uPxScale;
uniform float uSizeScale;
uniform int uSpace;
uniform int uColorMode;
uniform float uFilterOn;
uniform float uFilterMin;
uniform float uFilterMax;
uniform sampler2D uCatPalTex;

out vec2 vQuad;
out float vVal;
out float vZv;
out float vRadEffA;
out vec4 vCatRGBA;
out vec4 vPointRGBA;
out vec3 vSurfelNorm;
out float vVisible;

void main() {
  if (uFilterOn > 0.5 && !(aFilterVal >= uFilterMin && aFilterVal <= uFilterMax)) {
    vVisible = 0.0;
    gl_Position = vec4(2.0, 2.0, 2.0, 1.0);
    return;
  }
  int slot = int(floor(aCatSlot + 0.5));
  vec4 catRGBA = vec4(1.0);
  if (uColorMode == 2 || slot >= 0) {
    int s = max(0, slot);
    catRGBA = texelFetch(uCatPalTex, ivec2(s & 255, s >> 8), 0);
    if (catRGBA.a <= 0.004) {
      vVisible = 0.0;
      gl_Position = vec4(2.0, 2.0, 2.0, 1.0);
      return;
    }
  }
  vVisible = 1.0;

  vec3 v = (uSpace == 1) ? aPos : (uRot * (aPos + uShift));
  float pe = uPersp > 0.5 ? uFL / max(0.1, uFL - v.z) : 1.0;
  float rA = aRad * uSizeScale;
  float rPx = uScale * rA * pe;
  float rClampPx = max(rPx, 1.35 * uPxScale);
  float rEffA = rClampPx / max(1e-4, uScale * pe);

  vec2 centerNdc = vec2(2.0 * v.x * uScale * pe / max(1.0, uSize.x), 2.0 * v.y * uScale * pe / max(1.0, uSize.y));
  vec2 offsetNdc = vec2(2.0 * aCorner.x * rClampPx / max(1.0, uSize.x), 2.0 * aCorner.y * rClampPx / max(1.0, uSize.y));
  float t01 = (v.z - uZRange.x) / max(1e-6, uZRange.y - uZRange.x);
  gl_Position = vec4(centerNdc + offsetNdc, 1.0 - 2.0 * t01, 1.0);

  vQuad = aCorner;
  vVal = aVal;
  vZv = v.z;
  vRadEffA = rEffA;
  vCatRGBA = catRGBA;
  vPointRGBA = aCol;
  vSurfelNorm = (dot(aNorm, aNorm) > 1e-4) ? normalize(uSpace == 1 ? aNorm : (uRot * aNorm)) : vec3(0.0, 0.0, 1.0);
}
`;

function _buildPointFS(clipGlsl) {
    return `#version 300 es
precision highp float;
precision highp int;
${clipGlsl}
${COLORMAP_GLSL}

in vec2 vQuad;
in float vVal;
in float vZv;
in float vRadEffA;
in vec4 vCatRGBA;
in vec4 vPointRGBA;
in vec3 vSurfelNorm;
in float vVisible;

uniform int uShape;
uniform int uColorMode;
uniform int uCmap;
uniform int uWriteDepth;
uniform float uValMin;
uniform float uValMax;
uniform float uOpacity;
uniform vec3 uSolidCol;
uniform vec2 uZRange;

out vec4 fragColor;

void main() {
  if (vVisible < 0.5) discard;
  vec2 p = vQuad;
  if (uShape == 2) {
    vec3 sn = normalize(vSurfelNorm);
    float tilt = abs(sn.z);
    if (tilt > 0.08 && tilt < 0.995) {
      vec2 tDir = normalize(sn.xy);
      float along = dot(p, tDir);
      vec2 perp = p - tDir * along;
      p = perp + tDir * (along / max(0.22, tilt));
    }
  }
  float r2 = dot(p, p);
  if (r2 > 1.0) discard;
  float r = sqrt(r2);

  float zFrag = vZv;
  float alphaMul = 1.0;
  vec3 litMul = vec3(1.0);

  if (uShape == 0) {
    float nz = sqrt(max(0.0, 1.0 - r2));
    vec3 sn = vec3(p.x, p.y, nz);
    vec3 lit = normalize(vec3(-0.38, 0.52, 0.76));
    float ndl = max(0.0, dot(sn, lit));
    float spec = pow(max(0.0, reflect(-lit, sn).z), 22.0) * 0.25;
    litMul = vec3(0.42 + 0.58 * ndl) + vec3(spec);
    zFrag = vZv + nz * vRadEffA;
    alphaMul = (uOpacity >= 0.995) ? 1.0 : smoothstep(1.0, 0.88, r);
  } else if (uShape == 1 || uShape == 2) {
    float rim = smoothstep(1.0, 0.72, r);
    alphaMul = rim;
    litMul = vec3(mix(0.88, 1.04, rim));
  } else {
    float falloff = exp(-3.4 * r2) * smoothstep(1.0, 0.15, r);
    alphaMul = falloff;
    litMul = vec3(1.0 + 0.25 * (1.0 - r));
  }

  if (clipped(zFrag, 1.0)) discard;
  if (uWriteDepth > 0) {
    float t01 = (zFrag - uZRange.x) / max(1e-6, uZRange.y - uZRange.x);
    gl_FragDepth = clamp(1.0 - t01, 0.0001, 0.9999);
  } else {
    gl_FragDepth = gl_FragCoord.z;
  }

  vec3 col = uSolidCol;
  float a = uOpacity * alphaMul;
  if (uColorMode == 1) {
    if (!isnan(vVal) && !isinf(vVal)) {
      float span = max(1e-6, uValMax - uValMin);
      col = sampleColormap(uCmap, (vVal - uValMin) / span);
    } else {
      a *= 0.2;
      col = vec3(0.6, 0.62, 0.66);
    }
  } else if (uColorMode == 2) {
    col = vCatRGBA.rgb;
  } else if (uColorMode == 3) {
    col = vPointRGBA.rgb;
    a *= vPointRGBA.a;
  }

  vec3 shaded = (uShape == 0) ? (col * litMul) : (col * litMul);
  fragColor = vec4(shaded * a, a);
}
`;
}

let stLastEpoch = -1;
let handlesGl = null;
let progSurf = null;
let progPoints = null;
let progsFailed = false;
let surfLocs = null;
let pointLocs = null;
let quadCornerVbo = null;
let unitDummyCatTex = null;
let unitDummyDepthTex = null;

// Size-bucketed offscreen scene targets (optional MSAA + resolved single-sample) & peel buffers
const MAX_FBO_BUCKETS = 4;
const fboPool = new Map();
const fboByHandle = new WeakMap();
let lastBucketKey = null;

let meshGlMap = new WeakMap();
const meshGlLru = [];
const MAX_MESH_GL_LRU = 16;

const cloudGlMap = new Map();
const resPalMap = new Map();
const activeOwners = new Set();
let ownerIdMap = new WeakMap();
let ownerSeq = 0;

let resetHookRegistered = false;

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
}

function _deleteAllResources(glNow) {
    const canDel = !!(glNow && handlesGl === glNow && (typeof glNow.isContextLost !== 'function' || !glNow.isContextLost()));
    if (canDel) {
        if (progSurf) try { glNow.deleteProgram(progSurf); } catch (_) {}
        if (progPoints) try { glNow.deleteProgram(progPoints); } catch (_) {}
        if (quadCornerVbo) try { glNow.deleteBuffer(quadCornerVbo); } catch (_) {}
        if (unitDummyCatTex) try { glNow.deleteTexture(unitDummyCatTex); } catch (_) {}
        if (unitDummyDepthTex) try { glNow.deleteTexture(unitDummyDepthTex); } catch (_) {}
        for (const b of fboPool.values()) {
            _deleteFboBucket(glNow, b);
        }
        for (const rec of meshGlLru) {
            _deleteMeshRec(glNow, rec);
        }
        for (const c of cloudGlMap.values()) {
            _deleteCloudRec(glNow, c);
        }
        for (const p of resPalMap.values()) {
            if (p.tex) try { glNow.deleteTexture(p.tex); } catch (_) {}
        }
    }
    handlesGl = null;
    progSurf = null; progPoints = null; progsFailed = false; surfLocs = null; pointLocs = null;
    quadCornerVbo = null; unitDummyCatTex = null; unitDummyDepthTex = null;
    fboPool.clear();
    lastBucketKey = null;
    meshGlMap = new WeakMap();
    meshGlLru.length = 0;
    cloudGlMap.clear();
    resPalMap.clear();
    activeOwners.clear();
}

function _deleteMeshRec(gl, rec) {
    if (!rec || !gl) return;
    try {
        if (rec.vao) gl.deleteVertexArray(rec.vao);
        if (rec.vboPos) gl.deleteBuffer(rec.vboPos);
        if (rec.vboNorm) gl.deleteBuffer(rec.vboNorm);
        if (rec.vboEnc) gl.deleteBuffer(rec.vboEnc);
        if (rec.vboRes) gl.deleteBuffer(rec.vboRes);
        if (rec.vboProj) gl.deleteBuffer(rec.vboProj);
        if (rec.ibo) gl.deleteBuffer(rec.ibo);
    } catch (_) {}
}

function _deleteCloudRec(gl, c) {
    if (!c || !gl) return;
    try {
        if (c.vao) gl.deleteVertexArray(c.vao);
        if (c.vboPos) gl.deleteBuffer(c.vboPos);
        if (c.vboRad) gl.deleteBuffer(c.vboRad);
        if (c.vboVal) gl.deleteBuffer(c.vboVal);
        if (c.vboFlt) gl.deleteBuffer(c.vboFlt);
        if (c.vboCat) gl.deleteBuffer(c.vboCat);
        if (c.vboCol) gl.deleteBuffer(c.vboCol);
        if (c.vboNorm) gl.deleteBuffer(c.vboNorm);
        if (c.catTex) gl.deleteTexture(c.catTex);
    } catch (_) {}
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
    if (progsFailed) return false;
    if (!progSurf) {
        const res = B.linkProgs([['layersSurf', SURF_VS, _buildSurfFS(B.CLIP_GLSL)]], true);
        if (!res || !res.prog) {
            progsFailed = true;
            return false;
        }
        progSurf = res.prog;
        surfLocs = {
            uRot: gl.getUniformLocation(progSurf, 'uRot'),
            uShift: gl.getUniformLocation(progSurf, 'uShift'),
            uSize: gl.getUniformLocation(progSurf, 'uSize'),
            uZRange: gl.getUniformLocation(progSurf, 'uZRange'),
            uScale: gl.getUniformLocation(progSurf, 'uScale'),
            uPersp: gl.getUniformLocation(progSurf, 'uPersp'),
            uFL: gl.getUniformLocation(progSurf, 'uFL'),
            uViewportOrg: gl.getUniformLocation(progSurf, 'uViewportOrg'),
            uClipNear: gl.getUniformLocation(progSurf, 'uClipNear'),
            uClipFar: gl.getUniformLocation(progSurf, 'uClipFar'),
            uClipFade: gl.getUniformLocation(progSurf, 'uClipFade'),
            uZOnly: gl.getUniformLocation(progSurf, 'uZOnly'),
            uColorMode: gl.getUniformLocation(progSurf, 'uColorMode'),
            uSurfStyle: gl.getUniformLocation(progSurf, 'uSurfStyle'),
            uCmap: gl.getUniformLocation(progSurf, 'uCmap'),
            uOpacity: gl.getUniformLocation(progSurf, 'uOpacity'),
            uValMin: gl.getUniformLocation(progSurf, 'uValMin'),
            uValMax: gl.getUniformLocation(progSurf, 'uValMax'),
            uSolidCol: gl.getUniformLocation(progSurf, 'uSolidCol'),
            uResPalTex: gl.getUniformLocation(progSurf, 'uResPalTex'),
            uFrontDepthTex: gl.getUniformLocation(progSurf, 'uFrontDepthTex'),
            uPeelDepthTex: gl.getUniformLocation(progSurf, 'uPeelDepthTex'),
            aPos: gl.getAttribLocation(progSurf, 'aPos'),
            aNormOct: gl.getAttribLocation(progSurf, 'aNormOct'),
            aEnc: gl.getAttribLocation(progSurf, 'aEnc'),
            aResId: gl.getAttribLocation(progSurf, 'aResId'),
            aProj: gl.getAttribLocation(progSurf, 'aProj'),
        };
    }
    if (!progPoints) {
        const resP = B.linkProgs([['layersPoints', POINT_VS, _buildPointFS(B.CLIP_GLSL)]], true);
        if (!resP || !resP.prog) {
            progsFailed = true;
            return false;
        }
        progPoints = resP.prog;
        pointLocs = {
            uRot: gl.getUniformLocation(progPoints, 'uRot'),
            uShift: gl.getUniformLocation(progPoints, 'uShift'),
            uSize: gl.getUniformLocation(progPoints, 'uSize'),
            uZRange: gl.getUniformLocation(progPoints, 'uZRange'),
            uScale: gl.getUniformLocation(progPoints, 'uScale'),
            uPersp: gl.getUniformLocation(progPoints, 'uPersp'),
            uFL: gl.getUniformLocation(progPoints, 'uFL'),
            uPxScale: gl.getUniformLocation(progPoints, 'uPxScale'),
            uSizeScale: gl.getUniformLocation(progPoints, 'uSizeScale'),
            uSpace: gl.getUniformLocation(progPoints, 'uSpace'),
            uColorMode: gl.getUniformLocation(progPoints, 'uColorMode'),
            uFilterOn: gl.getUniformLocation(progPoints, 'uFilterOn'),
            uFilterMin: gl.getUniformLocation(progPoints, 'uFilterMin'),
            uFilterMax: gl.getUniformLocation(progPoints, 'uFilterMax'),
            uViewportOrg: gl.getUniformLocation(progPoints, 'uViewportOrg'),
            uClipNear: gl.getUniformLocation(progPoints, 'uClipNear'),
            uClipFar: gl.getUniformLocation(progPoints, 'uClipFar'),
            uClipFade: gl.getUniformLocation(progPoints, 'uClipFade'),
            uShape: gl.getUniformLocation(progPoints, 'uShape'),
            uCmap: gl.getUniformLocation(progPoints, 'uCmap'),
            uWriteDepth: gl.getUniformLocation(progPoints, 'uWriteDepth'),
            uValMin: gl.getUniformLocation(progPoints, 'uValMin'),
            uValMax: gl.getUniformLocation(progPoints, 'uValMax'),
            uOpacity: gl.getUniformLocation(progPoints, 'uOpacity'),
            uSolidCol: gl.getUniformLocation(progPoints, 'uSolidCol'),
            uCatPalTex: gl.getUniformLocation(progPoints, 'uCatPalTex'),
            aCorner: gl.getAttribLocation(progPoints, 'aCorner'),
            aPos: gl.getAttribLocation(progPoints, 'aPos'),
            aRad: gl.getAttribLocation(progPoints, 'aRad'),
            aVal: gl.getAttribLocation(progPoints, 'aVal'),
            aFilterVal: gl.getAttribLocation(progPoints, 'aFilterVal'),
            aCatSlot: gl.getAttribLocation(progPoints, 'aCatSlot'),
            aCol: gl.getAttribLocation(progPoints, 'aCol'),
            aNorm: gl.getAttribLocation(progPoints, 'aNorm'),
        };
    }
    if (!quadCornerVbo) {
        quadCornerVbo = gl.createBuffer();
        gl.bindBuffer(gl.ARRAY_BUFFER, quadCornerVbo);
        gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1, -1, 1, -1, 1, 1, -1, -1, 1, 1, -1, 1]), gl.STATIC_DRAW);
    }
    if (!unitDummyCatTex) {
        unitDummyCatTex = gl.createTexture();
        gl.activeTexture(gl.TEXTURE6);
        gl.bindTexture(gl.TEXTURE_2D, unitDummyCatTex);
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST);
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST);
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
        gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA8, 1, 1, 0, gl.RGBA, gl.UNSIGNED_BYTE, new Uint8Array([255, 255, 255, 255]));
        gl.activeTexture(gl.TEXTURE0);
    }
    if (!unitDummyDepthTex) {
        gl.activeTexture(gl.TEXTURE7);
        unitDummyDepthTex = _makeNearestTex(gl, gl.DEPTH_COMPONENT24, gl.DEPTH_COMPONENT, gl.UNSIGNED_INT, 1, 1);
        gl.activeTexture(gl.TEXTURE0);
    }
    return !!(progSurf && progPoints);
}

function _makeNearestTex(gl, internalFmt, fmt, type, w, h) {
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

function _ensureDepthFbo(gl, fbo, depthTex, dummyCol, w, h) {
    if (fbo) {
        try { gl.deleteFramebuffer(fbo); } catch (_) {}
    }
    if (depthTex) {
        try { gl.deleteTexture(depthTex); } catch (_) {}
    }
    if (dummyCol) {
        try { gl.deleteRenderbuffer(dummyCol); } catch (_) {}
    }
    const f = gl.createFramebuffer();
    const dt = _makeNearestTex(gl, gl.DEPTH_COMPONENT24, gl.DEPTH_COMPONENT, gl.UNSIGNED_INT, w, h);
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
    const key = `${w}x${h}`;
    let b = fboPool.get(key);
    if (b) {
        fboPool.delete(key);
        fboPool.set(key, b);
    } else {
        const fbo = gl.createFramebuffer();
        const colorTex = _makeNearestTex(gl, gl.RGBA8, gl.RGBA, gl.UNSIGNED_BYTE, w, h);
        const depthTex = _makeNearestTex(gl, gl.DEPTH_COMPONENT24, gl.DEPTH_COMPONENT, gl.UNSIGNED_INT, w, h);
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
        const maxSamples = wantMsaa && typeof gl.renderbufferStorageMultisample === 'function'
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

function _ensurePeelFbos(gl, b) {
    if (!b.frontFbo) {
        const s = _ensureDepthFbo(gl, null, null, null, b.w, b.h);
        b.frontFbo = s.f; b.frontDepthTex = s.dt; b.frontDummyCol = s.colRb;
    }
    if (!b.peelFbo) {
        const p = _ensureDepthFbo(gl, null, null, null, b.w, b.h);
        b.peelFbo = p.f; b.peelDepthTex = p.dt; b.peelDummyCol = p.colRb;
    }
}

function _rotMat3ColMajor(R) {
    return new Float32Array([
        R[0][0], R[1][0], R[2][0],
        R[0][1], R[1][1], R[2][1],
        R[0][2], R[1][2], R[2][2],
    ]);
}

function _cmapIndex(name) {
    if (name === 'coolwarm') return 1;
    if (name === 'rwb') return 2;
    if (name === 'turbo') return 3;
    if (name === 'reds') return 4;
    return 0;
}

function _surfStyleIndex(name) {
    if (name === 'flat') return 1;
    if (name === 'fresnel' || name === 'glass') return 2;
    if (name === 'silhouette') return 3;
    return 0;
}

function _surfColorModeIndex(name) {
    if (name === 'solid') return 1;
    if (name === 'scalar') return 2;
    return 0;
}

function _parseCssRgb255(col, fallback) {
    const def = fallback || [185, 195, 210];
    if (!col) return def;
    if (typeof col === 'object' && !Array.isArray(col) && col.r !== undefined) {
        return [Math.round(col.r), Math.round(col.g), Math.round(col.b)];
    }
    if (Array.isArray(col) && col.length >= 3) {
        const s = (col[0] <= 1 && col[1] <= 1 && col[2] <= 1) ? 255 : 1;
        return [Math.round(col[0] * s), Math.round(col[1] * s), Math.round(col[2] * s)];
    }
    if (typeof col === 'string') {
        const s = col.trim().toLowerCase();
        if (s === 'black') return [0, 0, 0];
        if (s === 'white') return [255, 255, 255];
        const m = s.match(/rgba?\(\s*([\d.]+)\s*,\s*([\d.]+)\s*,\s*([\d.]+)/);
        if (m) return [Math.round(+m[1]), Math.round(+m[2]), Math.round(+m[3])];
        const hx3 = s.match(/^#([0-9a-f]{3})$/i);
        if (hx3) {
            const h = hx3[1];
            return [parseInt(h[0] + h[0], 16), parseInt(h[1] + h[1], 16), parseInt(h[2] + h[2], 16)];
        }
        const hx = s.match(/^#([0-9a-f]{6})(?:[0-9a-f]{2})?$/i);
        if (hx) {
            const n = parseInt(hx[1], 16);
            return [(n >> 16) & 255, (n >> 8) & 255, n & 255];
        }
    }
    return def;
}

function _syncResPaletteTex(gl, renderer) {
    const n = (renderer && renderer.coords) ? renderer.coords.length : 1;
    const cols = renderer && (renderer.colorMode === 'plddt' || renderer.colorMode === 'deepmind')
        ? renderer.plddtColors : renderer && renderer.colors;
    const sig = `${n}:${renderer && renderer.currentObjectName}:${renderer && renderer.currentFrame}:${renderer && renderer.colorMode}:${renderer && renderer.ssPalette}:${cols ? cols.length : 0}`;
    let rec = resPalMap.get(renderer);
    if (!rec) {
        rec = { tex: gl.createTexture(), w: 256, h: 0, sig: '' };
        resPalMap.set(renderer, rec);
    }
    const w = 256;
    const h = Math.max(1, Math.ceil(n / w));
    if (rec.sig !== sig || rec.h !== h || !rec.lastCols || rec.lastCols !== cols) {
        const data = new Uint8Array(w * h * 4);
        for (let i = 0; i < n; i++) {
            const rgb = (renderer && typeof renderer.getAtomColor === 'function')
                ? _parseCssRgb255(renderer.getAtomColor(i))
                : [185, 195, 210];
            data[i * 4] = rgb[0];
            data[i * 4 + 1] = rgb[1];
            data[i * 4 + 2] = rgb[2];
            data[i * 4 + 3] = 255;
        }
        gl.activeTexture(gl.TEXTURE6);
        gl.bindTexture(gl.TEXTURE_2D, rec.tex);
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST);
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST);
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
        gl.pixelStorei(gl.UNPACK_ALIGNMENT, 1);
        gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA8, w, h, 0, gl.RGBA, gl.UNSIGNED_BYTE, data);
        gl.activeTexture(gl.TEXTURE0);
        rec.h = h;
        rec.sig = sig;
        rec.lastCols = cols;
    }
    return rec.tex;
}

function _ensureMeshBuffers(gl, mesh, surfState, renderer) {
    let rec = meshGlMap.get(mesh);
    if (!rec) {
        const vboPos = gl.createBuffer();
        const vboNorm = gl.createBuffer();
        const vboEnc = gl.createBuffer();
        const vboRes = gl.createBuffer();
        const vboProj = gl.createBuffer();
        const ibo = gl.createBuffer();
        const vao = gl.createVertexArray();
        gl.bindVertexArray(vao);

        gl.bindBuffer(gl.ARRAY_BUFFER, vboPos);
        gl.bufferData(gl.ARRAY_BUFFER, mesh.positions, gl.STATIC_DRAW);
        if (surfLocs.aPos >= 0) { gl.enableVertexAttribArray(surfLocs.aPos); gl.vertexAttribPointer(surfLocs.aPos, 3, gl.FLOAT, false, 0, 0); }

        gl.bindBuffer(gl.ARRAY_BUFFER, vboNorm);
        gl.bufferData(gl.ARRAY_BUFFER, mesh.normalsOct, gl.STATIC_DRAW);
        if (surfLocs.aNormOct >= 0) { gl.enableVertexAttribArray(surfLocs.aNormOct); gl.vertexAttribPointer(surfLocs.aNormOct, 2, gl.SHORT, false, 0, 0); }

        gl.bindBuffer(gl.ARRAY_BUFFER, vboEnc);
        gl.bufferData(gl.ARRAY_BUFFER, mesh.enclosure, gl.STATIC_DRAW);
        if (surfLocs.aEnc >= 0) { gl.enableVertexAttribArray(surfLocs.aEnc); gl.vertexAttribPointer(surfLocs.aEnc, 4, gl.UNSIGNED_BYTE, true, 0, 0); }

        gl.bindBuffer(gl.ARRAY_BUFFER, vboRes);
        gl.bufferData(gl.ARRAY_BUFFER, mesh.resIds, gl.STATIC_DRAW);
        if (surfLocs.aResId >= 0) { gl.enableVertexAttribArray(surfLocs.aResId); gl.vertexAttribPointer(surfLocs.aResId, 1, gl.FLOAT, false, 0, 0); }

        gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, ibo);
        gl.bufferData(gl.ELEMENT_ARRAY_BUFFER, mesh.indices, gl.STATIC_DRAW);
        gl.bindVertexArray(null);

        rec = {
            mesh, vao, vboPos, vboNorm, vboEnc, vboRes, vboProj, ibo,
            idxType: mesh.indexBits === 32 ? gl.UNSIGNED_INT : gl.UNSIGNED_SHORT,
            idxCount: mesh.indices.length,
            projValsRef: null,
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
        const packed = new Float32Array(mesh.vertexCount * 2);
        const vals = proj.vals;
        for (let i = 0; i < mesh.vertexCount; i++) {
            const v = vals[i];
            if (Number.isFinite(v)) { packed[i * 2] = v; packed[i * 2 + 1] = 1.0; }
            else { packed[i * 2] = 0.0; packed[i * 2 + 1] = 0.0; }
        }
        gl.bindVertexArray(rec.vao);
        gl.bindBuffer(gl.ARRAY_BUFFER, rec.vboProj);
        gl.bufferData(gl.ARRAY_BUFFER, packed, gl.STATIC_DRAW);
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
    } else if (!wantProj && surfLocs.aProj >= 0) {
        gl.bindVertexArray(rec.vao);
        gl.disableVertexAttribArray(surfLocs.aProj);
        gl.vertexAttrib2f(surfLocs.aProj, 0.0, 0.0);
        gl.bindVertexArray(null);
    }
    return rec;
}

function _ownerTag(renderer) {
    if (!renderer || typeof renderer !== 'object') return 'anon';
    let tag = ownerIdMap.get(renderer);
    if (!tag) {
        tag = `${renderer.viewerId || 'r'}#${++ownerSeq}`;
        ownerIdMap.set(renderer, tag);
    }
    return tag;
}

function _ownerKey(renderer, cid) {
    return `${_ownerTag(renderer)}:${cid}`;
}

function _syncCloudGl(gl, renderer, cloud) {
    const k = _ownerKey(renderer, cloud.id);
    let rec = cloudGlMap.get(k);
    if (!rec) {
        rec = {
            key: k,
            owner: renderer,
            geomVersion: -1,
            palVersion: -1,
            vao: gl.createVertexArray(),
            vboPos: gl.createBuffer(),
            vboRad: gl.createBuffer(),
            vboVal: gl.createBuffer(),
            vboFlt: gl.createBuffer(),
            vboCat: gl.createBuffer(),
            vboCol: gl.createBuffer(),
            vboNorm: gl.createBuffer(),
            catTex: gl.createTexture(),
            activeChannel: null,
            filterChannel: null,
            activeCategory: null,
            hasRadArray: false,
            hasColArray: false,
            hasNormArray: false,
            hasValArray: false,
            hasFltArray: false,
            hasCatArray: false,
        };
        cloudGlMap.set(k, rec);
    }

    const n = cloud.count;
    const chVal = cloud.activeChannel && cloud.channels[cloud.activeChannel] ? cloud.channels[cloud.activeChannel].values : null;
    const chFlt = cloud.filterChannel && cloud.channels[cloud.filterChannel] ? cloud.channels[cloud.filterChannel].values : null;
    const cat = cloud.activeCategory && cloud.categories[cloud.activeCategory] ? cloud.categories[cloud.activeCategory] : null;

    if (rec.geomVersion !== cloud.geomVersion) {
        gl.bindVertexArray(rec.vao);
        gl.bindBuffer(gl.ARRAY_BUFFER, quadCornerVbo);
        if (pointLocs.aCorner >= 0) {
            gl.enableVertexAttribArray(pointLocs.aCorner);
            gl.vertexAttribPointer(pointLocs.aCorner, 2, gl.FLOAT, false, 0, 0);
            gl.vertexAttribDivisor(pointLocs.aCorner, 0);
        }

        const bindInst = (loc, buf, data, size, type, norm) => {
            if (loc < 0) return;
            gl.bindBuffer(gl.ARRAY_BUFFER, buf);
            gl.bufferData(gl.ARRAY_BUFFER, data, gl.STATIC_DRAW);
            gl.enableVertexAttribArray(loc);
            gl.vertexAttribPointer(loc, size, type, !!norm, 0, 0);
            gl.vertexAttribDivisor(loc, 1);
        };
        bindInst(pointLocs.aPos, rec.vboPos, cloud.positions, 3, gl.FLOAT, false);
        if (cloud.radii) {
            bindInst(pointLocs.aRad, rec.vboRad, cloud.radii, 1, gl.FLOAT, false);
            rec.hasRadArray = true;
        } else {
            if (pointLocs.aRad >= 0) gl.disableVertexAttribArray(pointLocs.aRad);
            rec.hasRadArray = false;
        }
        if (cloud.colors) {
            bindInst(pointLocs.aCol, rec.vboCol, cloud.colors, 4, gl.UNSIGNED_BYTE, true);
            rec.hasColArray = true;
        } else {
            if (pointLocs.aCol >= 0) gl.disableVertexAttribArray(pointLocs.aCol);
            rec.hasColArray = false;
        }
        if (cloud.normals) {
            bindInst(pointLocs.aNorm, rec.vboNorm, cloud.normals, 3, gl.FLOAT, false);
            rec.hasNormArray = true;
        } else {
            if (pointLocs.aNorm >= 0) gl.disableVertexAttribArray(pointLocs.aNorm);
            rec.hasNormArray = false;
        }
        gl.bindVertexArray(null);
        rec.geomVersion = cloud.geomVersion;
        rec.activeChannel = null;
        rec.filterChannel = null;
        rec.activeCategory = null;
        rec.hasValArray = false;
        rec.hasFltArray = false;
        rec.hasCatArray = false;
    }

    if (rec.activeChannel !== cloud.activeChannel) {
        gl.bindVertexArray(rec.vao);
        if (chVal && pointLocs.aVal >= 0) {
            gl.bindBuffer(gl.ARRAY_BUFFER, rec.vboVal);
            gl.bufferData(gl.ARRAY_BUFFER, chVal, gl.STATIC_DRAW);
            gl.enableVertexAttribArray(pointLocs.aVal);
            gl.vertexAttribPointer(pointLocs.aVal, 1, gl.FLOAT, false, 0, 0);
            gl.vertexAttribDivisor(pointLocs.aVal, 1);
            rec.hasValArray = true;
        } else {
            if (pointLocs.aVal >= 0) gl.disableVertexAttribArray(pointLocs.aVal);
            rec.hasValArray = false;
        }
        gl.bindVertexArray(null);
        rec.activeChannel = cloud.activeChannel;
    }

    if (rec.filterChannel !== cloud.filterChannel) {
        gl.bindVertexArray(rec.vao);
        if (chFlt && pointLocs.aFilterVal >= 0) {
            gl.bindBuffer(gl.ARRAY_BUFFER, rec.vboFlt);
            gl.bufferData(gl.ARRAY_BUFFER, chFlt, gl.STATIC_DRAW);
            gl.enableVertexAttribArray(pointLocs.aFilterVal);
            gl.vertexAttribPointer(pointLocs.aFilterVal, 1, gl.FLOAT, false, 0, 0);
            gl.vertexAttribDivisor(pointLocs.aFilterVal, 1);
            rec.hasFltArray = true;
        } else {
            if (pointLocs.aFilterVal >= 0) gl.disableVertexAttribArray(pointLocs.aFilterVal);
            rec.hasFltArray = false;
        }
        gl.bindVertexArray(null);
        rec.filterChannel = cloud.filterChannel;
    }

    if (rec.activeCategory !== cloud.activeCategory) {
        gl.bindVertexArray(rec.vao);
        if (cat && pointLocs.aCatSlot >= 0) {
            gl.bindBuffer(gl.ARRAY_BUFFER, rec.vboCat);
            gl.bufferData(gl.ARRAY_BUFFER, cat.pointSlots, gl.STATIC_DRAW);
            gl.enableVertexAttribArray(pointLocs.aCatSlot);
            gl.vertexAttribPointer(pointLocs.aCatSlot, 1, gl.FLOAT, false, 0, 0);
            gl.vertexAttribDivisor(pointLocs.aCatSlot, 1);
            rec.hasCatArray = true;
        } else {
            if (pointLocs.aCatSlot >= 0) gl.disableVertexAttribArray(pointLocs.aCatSlot);
            rec.hasCatArray = false;
        }
        gl.bindVertexArray(null);
        rec.activeCategory = cloud.activeCategory;
        rec.palVersion = -1;
    }

    if (cat && rec.palVersion !== cat.palVersion) {
        const kCount = Math.max(1, cat.idBySlot.length);
        const pw = 256;
        const ph = Math.max(1, Math.ceil(kCount / pw));
        const buf = new Uint8Array(pw * ph * 4);
        for (let s = 0; s < kCount; s++) {
            buf[s * 4] = cat.paletteRGBA[s * 4];
            buf[s * 4 + 1] = cat.paletteRGBA[s * 4 + 1];
            buf[s * 4 + 2] = cat.paletteRGBA[s * 4 + 2];
            buf[s * 4 + 3] = cat.visible[s] ? Math.max(2, cat.paletteRGBA[s * 4 + 3]) : 0;
        }
        gl.activeTexture(gl.TEXTURE6);
        gl.bindTexture(gl.TEXTURE_2D, rec.catTex);
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST);
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST);
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
        gl.pixelStorei(gl.UNPACK_ALIGNMENT, 1);
        gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA8, pw, ph, 0, gl.RGBA, gl.UNSIGNED_BYTE, buf);
        gl.activeTexture(gl.TEXTURE0);
        rec.palVersion = cat.palVersion;
    }
    return { rec, catTex: cat ? rec.catTex : unitDummyCatTex, n };
}

function _drawPointClouds(gl, B, renderer, params, targetDepthMode) {
    if (!renderer._pointLayers || renderer._pointLayers.size === 0) return;
    const clouds = Array.from(renderer._pointLayers.values());
    gl.useProgram(progPoints);
    const rotMat = _rotMat3ColMajor(params.rot);
    gl.uniformMatrix3fv(pointLocs.uRot, false, rotMat);
    gl.uniform3f(pointLocs.uShift, -params.centre[0], -params.centre[1], -params.centre[2]);
    gl.uniform2f(pointLocs.uSize, params.w, params.h);
    gl.uniform2f(pointLocs.uZRange, params.zRange[0], params.zRange[1]);
    gl.uniform1f(pointLocs.uScale, params.scale);
    gl.uniform1f(pointLocs.uPersp, params.persp ? 1 : 0);
    gl.uniform1f(pointLocs.uFL, params.fl);
    gl.uniform1f(pointLocs.uPxScale, B.getPixelRatio());
    gl.uniform2f(pointLocs.uViewportOrg, 0, 0);
    gl.uniform1f(pointLocs.uClipNear, params.clip.near || 0);
    gl.uniform1f(pointLocs.uClipFar, params.clip.far || 0);
    gl.uniform1f(pointLocs.uClipFade, params.clip.fade || 0);

    const darkPaper = params.paper && params.paper[0] < 128 && params.clearAlpha > 0.5;
    for (let i = 0; i < clouds.length; i++) {
        const cloud = clouds[i];
        if (!cloud.visible || cloud.depthMode !== targetDepthMode) continue;
        const { rec, catTex, n } = _syncCloudGl(gl, renderer, cloud);
        const shapeIdx = cloud.shape === 'disc' ? 1 : (cloud.shape === 'surfel' ? 2 : (cloud.shape === 'glow' ? 3 : 0));
        const modeIdx = cloud.colorMode === 'scalar' ? 1 : (cloud.colorMode === 'category' ? 2 : (cloud.colorMode === 'colors' ? 3 : 0));
        const fltCh = cloud.filterChannel ? cloud.channels[cloud.filterChannel] : null;
        const hasFlt = !!(fltCh && Array.isArray(cloud.filterRange) && cloud.filterRange.length >= 2);
        const fMin = hasFlt && cloud.filterRange[0] != null ? Number(cloud.filterRange[0]) : -1e30;
        const fMax = hasFlt && cloud.filterRange[1] != null ? Number(cloud.filterRange[1]) : 1e30;

        if (targetDepthMode === 'front') {
            gl.disable(gl.DEPTH_TEST);
            gl.depthMask(false);
        } else {
            gl.enable(gl.DEPTH_TEST);
            gl.depthFunc(gl.LEQUAL);
            const opaquePoint = shapeIdx !== 3 && cloud.opacity >= 0.995;
            gl.depthMask(opaquePoint);
        }

        if (shapeIdx === 3 && darkPaper) {
            gl.enable(gl.BLEND);
            gl.blendFunc(gl.ONE, gl.ONE);
        } else if (cloud.opacity < 0.995 || shapeIdx === 3 || shapeIdx === 1 || shapeIdx === 2) {
            gl.enable(gl.BLEND);
            gl.blendFuncSeparate(gl.ONE, gl.ONE_MINUS_SRC_ALPHA, gl.ONE, gl.ONE_MINUS_SRC_ALPHA);
        } else {
            gl.disable(gl.BLEND);
        }

        gl.activeTexture(gl.TEXTURE6);
        gl.bindTexture(gl.TEXTURE_2D, catTex);
        gl.uniform1i(pointLocs.uCatPalTex, 6);
        gl.uniform1i(pointLocs.uShape, shapeIdx);
        gl.uniform1i(pointLocs.uColorMode, modeIdx);
        gl.uniform1i(pointLocs.uCmap, _cmapIndex(cloud.colormap));
        gl.uniform1i(pointLocs.uWriteDepth, (shapeIdx === 0 && targetDepthMode !== 'front') ? 1 : 0);
        gl.uniform1f(pointLocs.uSizeScale, cloud.sizeScale);
        gl.uniform1i(pointLocs.uSpace, cloud.space === 'view' ? 1 : 0);
        gl.uniform1f(pointLocs.uFilterOn, hasFlt ? 1.0 : 0.0);
        gl.uniform1f(pointLocs.uFilterMin, fMin);
        gl.uniform1f(pointLocs.uFilterMax, fMax);
        gl.uniform1f(pointLocs.uValMin, cloud.vmin);
        gl.uniform1f(pointLocs.uValMax, cloud.vmax);
        gl.uniform1f(pointLocs.uOpacity, cloud.opacity);
        gl.uniform3f(pointLocs.uSolidCol, cloud.solidColor[0], cloud.solidColor[1], cloud.solidColor[2]);

        gl.bindVertexArray(rec.vao);
        if (pointLocs.aRad >= 0 && !rec.hasRadArray) gl.vertexAttrib1f(pointLocs.aRad, cloud.radius);
        if (pointLocs.aVal >= 0 && !rec.hasValArray) gl.vertexAttrib1f(pointLocs.aVal, 0.0);
        if (pointLocs.aFilterVal >= 0 && !rec.hasFltArray) gl.vertexAttrib1f(pointLocs.aFilterVal, 0.0);
        if (pointLocs.aCatSlot >= 0 && !rec.hasCatArray) gl.vertexAttrib1f(pointLocs.aCatSlot, -1.0);
        if (pointLocs.aCol >= 0 && !rec.hasColArray) gl.vertexAttrib4f(pointLocs.aCol, 1.0, 1.0, 1.0, 1.0);
        if (pointLocs.aNorm >= 0 && !rec.hasNormArray) gl.vertexAttrib3f(pointLocs.aNorm, 0.0, 0.0, 1.0);
        gl.drawArraysInstanced(gl.TRIANGLES, 0, 6, n);
    }
    gl.bindVertexArray(null);
}

function _bindDummyDepthSamplers(gl, setUniforms) {
    gl.activeTexture(gl.TEXTURE7);
    gl.bindTexture(gl.TEXTURE_2D, unitDummyDepthTex);
    gl.activeTexture(gl.TEXTURE8);
    gl.bindTexture(gl.TEXTURE_2D, unitDummyDepthTex);
    if (setUniforms && surfLocs) {
        gl.uniform1i(surfLocs.uFrontDepthTex, 7);
        gl.uniform1i(surfLocs.uPeelDepthTex, 8);
    }
    gl.activeTexture(gl.TEXTURE0);
}

function _drawSurface(gl, renderer, params, bucket) {
    const st = renderer._surfaceLayer;
    if (!st || !st.enabled || !st.mesh || !st.mesh.triCount) return;
    const mesh = st.mesh;
    const rec = _ensureMeshBuffers(gl, mesh, st, renderer);
    const palTex = _syncResPaletteTex(gl, renderer);
    const translucent = st.opacity < 0.995 || st.style === 'fresnel' || st.style === 'glass' || st.style === 'silhouette';

    gl.useProgram(progSurf);
    gl.uniformMatrix3fv(surfLocs.uRot, false, _rotMat3ColMajor(params.rot));
    gl.uniform3f(surfLocs.uShift, mesh.centre[0] - params.centre[0], mesh.centre[1] - params.centre[1], mesh.centre[2] - params.centre[2]);
    gl.uniform2f(surfLocs.uSize, params.w, params.h);
    gl.uniform2f(surfLocs.uZRange, params.zRange[0], params.zRange[1]);
    gl.uniform1f(surfLocs.uScale, params.scale);
    gl.uniform1f(surfLocs.uPersp, params.persp ? 1 : 0);
    gl.uniform1f(surfLocs.uFL, params.fl);
    gl.uniform2f(surfLocs.uViewportOrg, 0, 0);
    gl.uniform1f(surfLocs.uClipNear, params.clip.near || 0);
    gl.uniform1f(surfLocs.uClipFar, params.clip.far || 0);
    gl.uniform1f(surfLocs.uClipFade, params.clip.fade || 0);
    gl.uniform1i(surfLocs.uColorMode, _surfColorModeIndex(st.colorMode));
    gl.uniform1i(surfLocs.uSurfStyle, _surfStyleIndex(st.style));
    gl.uniform1i(surfLocs.uCmap, _cmapIndex(st.colormap));
    gl.uniform1f(surfLocs.uOpacity, st.opacity);
    gl.uniform1f(surfLocs.uValMin, st.vmin);
    gl.uniform1f(surfLocs.uValMax, st.vmax);
    gl.uniform3f(surfLocs.uSolidCol, st.solidColor[0], st.solidColor[1], st.solidColor[2]);
    gl.activeTexture(gl.TEXTURE6);
    gl.bindTexture(gl.TEXTURE_2D, palTex);
    gl.uniform1i(surfLocs.uResPalTex, 6);

    gl.bindVertexArray(rec.vao);

    if (!translucent) {
        _bindDummyDepthSamplers(gl, true);
        gl.enable(gl.DEPTH_TEST);
        gl.depthFunc(gl.LESS);
        gl.depthMask(true);
        gl.disable(gl.BLEND);
        gl.colorMask(true, true, true, true);
        gl.uniform1i(surfLocs.uZOnly, 0);
        gl.drawElements(gl.TRIANGLES, rec.idxCount, rec.idxType, 0);
        gl.bindVertexArray(null);
        return;
    }

    _ensurePeelFbos(gl, bucket);

    // Pass 1: copy existing scene depth from resolved scene FBO -> bucket.frontFbo, write closest surface front depth
    gl.bindFramebuffer(gl.READ_FRAMEBUFFER, bucket.fbo);
    gl.bindFramebuffer(gl.DRAW_FRAMEBUFFER, bucket.frontFbo);
    gl.blitFramebuffer(0, 0, params.w, params.h, 0, 0, params.w, params.h, gl.DEPTH_BUFFER_BIT, gl.NEAREST);
    gl.bindFramebuffer(gl.FRAMEBUFFER, bucket.frontFbo);
    gl.viewport(0, 0, params.w, params.h);
    _bindDummyDepthSamplers(gl, true);
    gl.enable(gl.DEPTH_TEST);
    gl.depthFunc(gl.LESS);
    gl.depthMask(true);
    gl.disable(gl.BLEND);
    gl.colorMask(false, false, false, false);
    gl.uniform1i(surfLocs.uZOnly, 1);
    gl.drawElements(gl.TRIANGLES, rec.idxCount, rec.idxType, 0);

    // Pass 2: peel second surface depth layer behind dFront
    gl.bindFramebuffer(gl.FRAMEBUFFER, bucket.peelFbo);
    gl.viewport(0, 0, params.w, params.h);
    gl.clearDepth(1.0);
    gl.clear(gl.DEPTH_BUFFER_BIT);
    gl.depthFunc(gl.LESS);
    gl.depthMask(true);
    gl.activeTexture(gl.TEXTURE7);
    gl.bindTexture(gl.TEXTURE_2D, bucket.frontDepthTex);
    gl.uniform1i(surfLocs.uFrontDepthTex, 7);
    gl.activeTexture(gl.TEXTURE8);
    gl.bindTexture(gl.TEXTURE_2D, unitDummyDepthTex);
    gl.uniform1i(surfLocs.uPeelDepthTex, 8);
    gl.activeTexture(gl.TEXTURE0);
    gl.uniform1i(surfLocs.uZOnly, 2);
    gl.drawElements(gl.TRIANGLES, rec.idxCount, rec.idxType, 0);

    // Pass 3: shade front shell with Beer-Lambert thickness + Fresnel + enclosure AO over resolved scene FBO
    gl.bindFramebuffer(gl.FRAMEBUFFER, bucket.fbo);
    gl.viewport(0, 0, params.w, params.h);
    gl.colorMask(true, true, true, true);
    gl.depthFunc(gl.LEQUAL);
    gl.depthMask(false);
    gl.enable(gl.BLEND);
    gl.blendFuncSeparate(gl.ONE, gl.ONE_MINUS_SRC_ALPHA, gl.ONE, gl.ONE_MINUS_SRC_ALPHA);
    gl.activeTexture(gl.TEXTURE6);
    gl.bindTexture(gl.TEXTURE_2D, palTex);
    gl.uniform1i(surfLocs.uResPalTex, 6);
    gl.activeTexture(gl.TEXTURE7);
    gl.bindTexture(gl.TEXTURE_2D, bucket.frontDepthTex);
    gl.uniform1i(surfLocs.uFrontDepthTex, 7);
    gl.activeTexture(gl.TEXTURE8);
    gl.bindTexture(gl.TEXTURE_2D, bucket.peelDepthTex);
    gl.uniform1i(surfLocs.uPeelDepthTex, 8);
    gl.activeTexture(gl.TEXTURE0);
    gl.uniform1i(surfLocs.uZOnly, 0);
    gl.drawElements(gl.TRIANGLES, rec.idxCount, rec.idxType, 0);
    _bindDummyDepthSamplers(gl, false);
    gl.bindVertexArray(null);
}

function _presentSceneToBackbuffer(gl, B, bucket, vx, vy, w, h) {
    const progCopy = B.getCopyProg();
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    B.setActiveViewport(vx, vy, w, h, true);
    gl.disable(gl.DEPTH_TEST);
    gl.disable(gl.BLEND);
    gl.colorMask(true, true, true, true);
    gl.useProgram(progCopy);
    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D, bucket.colorTex);
    gl.uniform1i(gl.getUniformLocation(progCopy, 'uSrc'), 0);
    gl.uniform2f(gl.getUniformLocation(progCopy, 'uViewportOrg'), vx, vy);
    gl.drawArrays(gl.TRIANGLES, 0, 3);
}

function _restoreGLState(gl) {
    if (!gl) return;
    if (unitDummyDepthTex) _bindDummyDepthSamplers(gl, false);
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
    let maxR = 0;
    const st = renderer && renderer._surfaceLayer;
    if (st && st.enabled && st.mesh) {
        const mc = st.mesh.centre;
        if (mc && Number.isFinite(mc[0]) && Number.isFinite(mc[1]) && Number.isFinite(mc[2])) {
            const mr = Number.isFinite(st.mesh.radius) ? st.mesh.radius : 0;
            const d = Math.hypot(mc[0] - cx, mc[1] - cy, mc[2] - cz) + mr;
            if (Number.isFinite(d) && d > maxR) maxR = d;
        }
    }
    if (renderer && renderer._pointLayers) {
        for (const cloud of renderer._pointLayers.values()) {
            if (!cloud.visible) continue;
            if (!cloud.bounds) {
                const pos = cloud.positions;
                let lx = Infinity, ly = Infinity, lz = Infinity, hx = -Infinity, hy = -Infinity, hz = -Infinity;
                let hasFinite = false;
                for (let i = 0; i + 2 < pos.length; i += 3) {
                    const x = pos[i], y = pos[i + 1], z = pos[i + 2];
                    if (!Number.isFinite(x) || !Number.isFinite(y) || !Number.isFinite(z)) continue;
                    hasFinite = true;
                    if (x < lx) lx = x; if (x > hx) hx = x;
                    if (y < ly) ly = y; if (y > hy) hy = y;
                    if (z < lz) lz = z; if (z > hz) hz = z;
                }
                if (!hasFinite) continue;
                const bx = Math.max(Math.abs(lx - cx), Math.abs(hx - cx));
                const by = Math.max(Math.abs(ly - cy), Math.abs(hy - cy));
                const bz = Math.max(Math.abs(lz - cz), Math.abs(hz - cz));
                const pr = (Number.isFinite(cloud.radius) ? cloud.radius : 0.8) * (Number.isFinite(cloud.sizeScale) ? cloud.sizeScale : 1.0);
                const r = Math.hypot(bx, by, bz) + pr + 2;
                if (Number.isFinite(r) && r > maxR) maxR = r;
            } else {
                const b = cloud.bounds;
                if (!Number.isFinite(b.minX) || !Number.isFinite(b.maxX)
                    || !Number.isFinite(b.minY) || !Number.isFinite(b.maxY)
                    || !Number.isFinite(b.minZ) || !Number.isFinite(b.maxZ)) {
                    continue;
                }
                const rx = Math.max(Math.abs(b.minX - cx), Math.abs(b.maxX - cx));
                const ry = Math.max(Math.abs(b.minY - cy), Math.abs(b.maxY - cy));
                const rz = Math.max(Math.abs(b.minZ - cz), Math.abs(b.maxZ - cz));
                const mr = Number.isFinite(b.maxRad) ? b.maxRad : 0;
                const r = Math.hypot(rx, ry, rz) + mr + 2;
                if (Number.isFinite(r) && r > maxR) maxR = r;
            }
        }
    }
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

window.py2dmolLayers = {
    hasActiveLayers(renderer) {
        if (!renderer) return false;
        const hasSurf = !!(renderer._surfaceLayer && renderer._surfaceLayer.enabled && renderer._surfaceLayer.mesh && renderer._surfaceLayer.mesh.triCount > 0);
        let hasCloud = false;
        if (renderer._pointLayers && renderer._pointLayers.size > 0) {
            for (const c of renderer._pointLayers.values()) {
                if (c && c.visible && c.count > 0) { hasCloud = true; break; }
            }
        }
        return hasSurf || hasCloud;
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

    beginSceneTarget(w, h) {
        const B = _bridge();
        if (!B) return null;
        _syncEpoch(B);
        const gl = B.getGL();
        if (!gl || !_ensurePrograms(B, gl)) return null;
        const b = _ensureSceneFbo(gl, w, h, true);
        return b ? (b.msaaFbo || b.fbo) : null;
    },

    compositeAndPresent(renderer, params) {
        const B = _bridge();
        if (!B || !params || !params.fbo) return false;
        const gl = B.getGL();
        if (!gl || !_ensurePrograms(B, gl)) return false;
        if (renderer) activeOwners.add(renderer);
        let bucket = fboByHandle.get(params.fbo) || null;
        if (!bucket) {
            bucket = _ensureSceneFbo(gl, params.w, params.h, false);
        }
        if (!bucket) return false;
        try {
            if (bucket.msaaFbo && params.fbo === bucket.msaaFbo) {
                gl.bindFramebuffer(gl.READ_FRAMEBUFFER, bucket.msaaFbo);
                gl.bindFramebuffer(gl.DRAW_FRAMEBUFFER, bucket.fbo);
                gl.blitFramebuffer(0, 0, bucket.w, bucket.h, 0, 0, bucket.w, bucket.h, gl.COLOR_BUFFER_BIT, gl.NEAREST);
                gl.blitFramebuffer(0, 0, bucket.w, bucket.h, 0, 0, bucket.w, bucket.h, gl.DEPTH_BUFFER_BIT, gl.NEAREST);
            }
            gl.bindFramebuffer(gl.FRAMEBUFFER, bucket.fbo);
            gl.viewport(0, 0, params.w, params.h);
            _drawPointClouds(gl, B, renderer, params, 'scene');
            _drawSurface(gl, renderer, params, bucket);
            _drawPointClouds(gl, B, renderer, params, 'front');
            _presentSceneToBackbuffer(gl, B, bucket, params.vx, params.vy, params.w, params.h);
            return true;
        } finally {
            _restoreGLState(gl);
        }
    },

    compositeDeferred(renderer, displayWidth, displayHeight, z) {
        const B = _bridge();
        const b = lastBucketKey ? fboPool.get(lastBucketKey) : null;
        if (!B || !b) return false;
        const vp = B.getViewport();
        const fr = B.viewSpanOf(renderer, true);
        return this.compositeAndPresent(renderer, {
            fbo: b.msaaFbo || b.fbo,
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
        const bgRgb = _parseCssRgb255(renderer.backgroundColor || '#ffffff', [255, 255, 255]);
        const bgLuma = 0.2126 * bgRgb[0] + 0.7152 * bgRgb[1] + 0.0722 * bgRgb[2];
        B.setPaper(bgRgb, bgLuma < 128 ? 255 : 0);

        const gl = B.getGL();
        if (!gl || !_ensurePrograms(B, gl)) return false;
        const bucket = _ensureSceneFbo(gl, vp.w, vp.h, false);
        if (!bucket) return false;
        const fbo = bucket.fbo;
        const fr = B.viewSpanOf(renderer, true);
        const extR = _layerExtentAt(renderer, fr.centre);
        const zR = Math.max(30, Math.min(5000, (Number.isFinite(extR) ? extR : 30) + 4));
        const ratio = displayWidth > 0 ? vp.w / displayWidth : 1;
        const scale = _computeLayerScale(renderer, displayWidth, displayHeight, B, fr);

        try {
            gl.bindFramebuffer(gl.FRAMEBUFFER, fbo);
            gl.viewport(0, 0, vp.w, vp.h);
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
            });
            renderer._viewScale = scale / (ratio || 1);
            B.finishRenderTarget(renderer, ctx, null, targetInfo);
            return true;
        } finally {
            _restoreGLState(gl);
        }
    },

    releaseCloud(renderer, id) {
        const B = _bridge();
        const gl = B ? B.getGL() : null;
        const canDel = !!(gl && handlesGl === gl && (typeof gl.isContextLost !== 'function' || !gl.isContextLost()));
        const k = _ownerKey(renderer, id);
        const rec = cloudGlMap.get(k);
        if (rec) {
            if (canDel) _deleteCloudRec(gl, rec);
            cloudGlMap.delete(k);
        }
    },

    releaseOwner(renderer) {
        const B = _bridge();
        const gl = B ? B.getGL() : null;
        const canDel = !!(gl && handlesGl === gl && (typeof gl.isContextLost !== 'function' || !gl.isContextLost()));
        const pr = resPalMap.get(renderer);
        if (pr) {
            if (canDel && pr.tex) try { gl.deleteTexture(pr.tex); } catch (_) {}
            resPalMap.delete(renderer);
        }
        for (const [k, c] of Array.from(cloudGlMap.entries())) {
            if (c.owner === renderer) {
                if (canDel) _deleteCloudRec(gl, c);
                cloudGlMap.delete(k);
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
        activeOwners.delete(renderer);
        if (activeOwners.size === 0 && resPalMap.size === 0 && cloudGlMap.size === 0 && meshGlLru.length === 0) {
            if (canDel) {
                for (const b of fboPool.values()) _deleteFboBucket(gl, b);
            }
            fboPool.clear();
            lastBucketKey = null;
        }
    },

    stats() {
        let lastB = null;
        if (lastBucketKey && fboPool.has(lastBucketKey)) lastB = fboPool.get(lastBucketKey);
        else if (fboPool.size > 0) {
            for (const b of fboPool.values()) lastB = b;
        }
        return {
            hasFbo: fboPool.size > 0,
            fboCount: fboPool.size,
            fboW: lastB ? lastB.w : 0,
            fboH: lastB ? lastB.h : 0,
            msaaSamples: lastB ? lastB.samples : 0,
            cloudCount: cloudGlMap.size,
            meshLruCount: meshGlLru.length,
            ownerCount: activeOwners.size,
            epoch: stLastEpoch,
        };
    },
};
})();
