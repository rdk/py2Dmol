// ============================================================================
// src/cartoon/paintgl_layers_shaders.js
// --------------------------------------
// AI Context: WEBGL2 GLSL SHADER SOURCES FOR SURFACE + POINT CLOUD LAYERS
// - Publishes window.py2dmolLayerShaders consumed by paintgl_layers_surface.js
//   and paintgl_layers_points.js.
// - Preserves invariant gl_Position across main, Z-prepass, and depth-peel
//   vertex shaders so depth equality / offset comparisons stay bitwise exact.
// - 3-scale volumetric enclosure ambient occlusion shading model
//   (nearOcc/farOcc/wideOcc) adapted from molart
//   (https://github.com/martin-steinegger/molart, MIT License) by Martin Steinegger.
// ============================================================================
(function () {
'use strict';

if (typeof window === 'undefined') return;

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
uniform float uWireZBias;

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
  gl_Position = vec4(ndc, (1.0 - 2.0 * t01) + uWireZBias, 1.0);
  vNorm = normalize(uRot * decodeOct(aNormOct / 32767.0));
  vEnc = aEnc;
  vResId = aResId;
  vProj = aProj;
  vZv = v.z;
}
`;

const COLORMAP_GLSL = `
uniform sampler2D uCmapTex;
uniform float uCmapRev;
vec4 sampleColormap(float t) {
  float x = clamp(t, 0.0, 1.0);
  if (uCmapRev > 0.5) x = 1.0 - x;
  return texture(uCmapTex, vec2((x * 255.0 + 0.5) / 256.0, 0.5));
}
`;

const SURF_Z_VS = `#version 300 es
precision highp float;
layout(location = 0) in vec3 aPos;
uniform mat3 uRot;
uniform vec3 uShift;
uniform vec2 uSize;
uniform vec2 uZRange;
uniform float uScale;
uniform float uPersp;
uniform float uFL;
invariant gl_Position;
void main() {
  vec3 v = uRot * (aPos + uShift);
  float pe = uPersp > 0.5 ? uFL / max(0.1, uFL - v.z) : 1.0;
  vec2 ndc = vec2(2.0 * v.x * uScale * pe / max(1.0, uSize.x), 2.0 * v.y * uScale * pe / max(1.0, uSize.y));
  float t01 = (v.z - uZRange.x) / max(1e-6, uZRange.y - uZRange.x);
  gl_Position = vec4(ndc, (1.0 - 2.0 * t01) + 0.0, 1.0);
}
`;

const SURF_Z_FS = `#version 300 es
precision highp float;
out vec4 fragColor;
void main() {
  fragColor = vec4(1.0);
}
`;

const SURF_PEEL_VS = `#version 300 es
precision highp float;
layout(location = 0) in vec3 aPos;
uniform mat3 uRot;
uniform vec3 uShift;
uniform vec2 uSize;
uniform vec2 uZRange;
uniform float uScale;
uniform float uPersp;
uniform float uFL;
out float vZv;
invariant gl_Position;
void main() {
  vec3 v = uRot * (aPos + uShift);
  float pe = uPersp > 0.5 ? uFL / max(0.1, uFL - v.z) : 1.0;
  vec2 ndc = vec2(2.0 * v.x * uScale * pe / max(1.0, uSize.x), 2.0 * v.y * uScale * pe / max(1.0, uSize.y));
  float t01 = (v.z - uZRange.x) / max(1e-6, uZRange.y - uZRange.x);
  gl_Position = vec4(ndc, (1.0 - 2.0 * t01) + 0.0, 1.0);
  vZv = v.z;
}
`;

function buildSurfPeelFS(clipGlsl) {
    return `#version 300 es
precision highp float;
precision highp int;
${clipGlsl}
in float vZv;
uniform int uHasClip;
uniform sampler2D uFrontDepthTex;
out vec4 fragColor;
void main() {
  if (uHasClip > 0 && clipped(vZv, 1.0)) discard;
  float dFront = texelFetch(uFrontDepthTex, ivec2(gl_FragCoord.xy), 0).r;
  if (gl_FragCoord.z <= dFront + 2.0e-4) discard;
  fragColor = vec4(1.0);
}
`;
}

function buildSurfFS(clipGlsl) {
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
uniform int uHasPeel;
uniform int uUsePalAlpha;
uniform float uOpacity;
uniform float uValMin;
uniform float uValMax;
uniform vec3 uSolidCol;
uniform vec2 uZRange;
uniform float uScalarAlphaOn;
uniform vec2 uAlphaRange;
uniform vec2 uAlphaBounds;
uniform float uAlphaPow;
uniform float uAlphaDiscard;
uniform float uAlphaCutoff;
uniform float uAlphaRev;
uniform vec3 uCapCol;
uniform int uCapMode;
uniform int uWireOnly;
uniform sampler2D uResPalTex;
uniform sampler2D uFrontDepthTex;
uniform sampler2D uPeelDepthTex;

out vec4 fragColor;

bool evalPalColor(bool needCol, inout vec3 palRgb, out float palAlpha) {
  palAlpha = 1.0;
  if (vResId < -0.25) return true;
  int rid = int(floor(vResId + 0.5));
  if (rid < 0) return true;
  ivec2 palSz = textureSize(uResPalTex, 0);
  int palRow = rid >> 8;
  if (palRow >= palSz.y) return true;
  vec4 palTap = texelFetch(uResPalTex, ivec2(rid & 255, palRow), 0);
  if (uUsePalAlpha > 0) {
    palAlpha = palTap.a;
    if (palAlpha <= 0.004) return false;
    if (needCol) palRgb = palTap.rgb;
  } else if (needCol && palTap.a > 0.5) {
    palRgb = palTap.rgb;
  }
  return true;
}

bool evalScalarColor(out vec3 outRgb, out float outAlpha) {
  outRgb = mix(uSolidCol, vec3(0.55, 0.58, 0.64), 0.5);
  outAlpha = 1.0;
  bool validProj = (vProj.y > 0.5 && !isnan(vProj.x) && !isinf(vProj.x));
  if (uAlphaDiscard > 0.5 && (!validProj || vProj.x < uAlphaCutoff)) return false;
  if (validProj) {
    float span = max(1e-6, uValMax - uValMin);
    vec4 cm = sampleColormap((vProj.x - uValMin) / span);
    outRgb = cm.rgb;
    outAlpha *= cm.a;
    if (uScalarAlphaOn > 0.5) {
      float saSpan = max(1e-6, uAlphaBounds.y - uAlphaBounds.x);
      float st = clamp((vProj.x - uAlphaBounds.x) / saSpan, 0.0, 1.0);
      if (uAlphaRev > 0.5) st = 1.0 - st;
      outAlpha *= mix(uAlphaRange.x, uAlphaRange.y, pow(st, max(0.05, uAlphaPow)));
    }
  } else if (uScalarAlphaOn > 0.5) {
    outAlpha *= uAlphaRange.x;
  }
  return outAlpha > 0.004;
}

void main() {
  if (clipped(vZv, 1.0)) discard;

  if (uZOnly == 3) {
    vec3 capRgb = uSolidCol;
    float capPalA = 1.0;
    if (uUsePalAlpha > 0 && !evalPalColor(false, capRgb, capPalA)) discard;
    if (uColorMode == 2 && (uAlphaDiscard > 0.5 || uScalarAlphaOn > 0.5)) {
      vec3 sRgbZ;
      float sAlphaZ;
      if (!evalScalarColor(sRgbZ, sAlphaZ)) discard;
    }
    fragColor = gl_FrontFacing ? vec4(1.0 / 255.0, 0.0, 0.0, 0.0) : vec4(0.0, 1.0 / 255.0, 0.0, 0.0);
    return;
  }

  ivec2 px = ivec2(gl_FragCoord.xy);
  float dFront = 1.0;
  if (uZOnly == 2) {
    dFront = texelFetch(uFrontDepthTex, px, 0).r;
    if (gl_FragCoord.z <= dFront + 2.0e-4) discard;
  } else if (uZOnly == 0 && uWireOnly == 0 && uHasPeel > 0) {
    dFront = texelFetch(uFrontDepthTex, px, 0).r;
    if (abs(gl_FragCoord.z - dFront) > 2.5e-4) discard;
  }

  bool isDepthPass = (uZOnly == 1 || uZOnly == 2);
  vec3 baseCol = uSolidCol;
  float palAlpha = 1.0;
  if (uUsePalAlpha > 0 || (!isDepthPass && uColorMode == 0)) {
    if (!evalPalColor(!isDepthPass && uColorMode == 0, baseCol, palAlpha)) discard;
  }

  float scalarAlpha = 1.0;
  if (uColorMode == 2 && (!isDepthPass || uAlphaDiscard > 0.5 || uScalarAlphaOn > 0.5)) {
    vec3 sRgb;
    if (!evalScalarColor(sRgb, scalarAlpha)) discard;
    baseCol = sRgb;
  }

  if (isDepthPass) {
    fragColor = vec4(1.0);
    return;
  }

  float nearOcc = vEnc.r * 2.0;
  float farOcc = vEnc.g * 2.0;
  float wideOcc = vEnc.b;
  float ao = clamp(1.0 - 0.36 * clamp(nearOcc - 0.30, 0.0, 1.2) - 0.34 * clamp(farOcc - 0.25, 0.0, 1.2) - 0.30 * wideOcc, 0.24, 1.0);

  if (uWireOnly > 0) {
    float wa = clamp(uOpacity * palAlpha * scalarAlpha, 0.04, 1.0);
    vec3 wCol = baseCol * mix(0.84, 1.04, ao);
    fragColor = vec4(wCol * wa, wa);
    return;
  }

  vec3 n = normalize(vNorm);
  bool frontFace = gl_FrontFacing;
  if (!frontFace) n = -n;

  const vec3 LIT_DIR = vec3(-0.3522082, 0.5534701, 0.7547319);
  float rawNdl = dot(n, LIT_DIR);
  float ndl = max(0.0, rawNdl);
  float ndv = clamp(abs(n.z), 0.0, 1.0);
  float wrap = 0.52 + 0.48 * ndl;
  float rz = max(0.0, 2.0 * rawNdl * n.z - LIT_DIR.z);
  float rz2 = rz * rz;
  float rz4 = rz2 * rz2;
  float rz8 = rz4 * rz4;
  float spec = (rz8 * rz8 * rz4) * 0.22;
  vec3 shadedCol = baseCol * (wrap * ao) + vec3(spec * ao);

  float alpha = uOpacity * palAlpha * scalarAlpha;
  vec3 outCol = shadedCol;
  if (!frontFace && uClipPlaneCount > 0 && uCapMode > 0) {
    vec3 intTint = uCapCol.r >= -0.5 ? uCapCol : (baseCol * 0.72);
    outCol = intTint * (0.65 + 0.35 * ao);
  } else if (uSurfStyle == 1) {
    outCol = baseCol * mix(0.75, 1.0, ao);
  } else if (uSurfStyle == 2) {
    float dBack = texelFetch(uPeelDepthTex, px, 0).r;
    float zFront = mix(uZRange.x, uZRange.y, 1.0 - dFront);
    float zBack = mix(uZRange.x, uZRange.y, 1.0 - dBack);
    float thick = (dBack >= 0.9995) ? 2.5 : clamp(zFront - zBack, 0.0, 14.0);
    float fresnel = 0.08 + 0.92 * pow(1.0 - ndv, 2.8);
    float absorb = 1.0 - exp(-thick * (0.14 + 0.48 * uOpacity));
    alpha = clamp(mix(uOpacity * 0.55, 0.96, fresnel * 0.72 + absorb * 0.36) * palAlpha * scalarAlpha, 0.04, 0.98);
    outCol = mix(shadedCol, shadedCol * 1.18 + vec3(0.14), fresnel * 0.48);
  } else if (uSurfStyle == 3) {
    float rim = pow(1.0 - ndv, 1.6);
    alpha = clamp(uOpacity * (0.18 + 0.82 * rim) * palAlpha * scalarAlpha, 0.04, 0.98);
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
in float aPointIdx;

uniform mat3 uRot;
uniform vec3 uShift;
uniform vec2 uSize;
uniform vec2 uZRange;
uniform float uScale;
uniform float uPersp;
uniform float uFL;
uniform float uPxScale;
uniform float uSizeScale;
uniform float uDefaultRad;
uniform int uSpace;
uniform int uColorMode;
uniform int uUseOrder;
uniform int uTexMask;
uniform int uTexShift;
uniform int uHasColTex;
uniform float uFilterOn;
uniform float uFilterMin;
uniform float uFilterMax;
uniform sampler2D uCatPalTex;
uniform sampler2D uPosRadTex;
uniform sampler2D uNormValTex;
uniform sampler2D uMetaTex;
uniform sampler2D uColTex;

out vec2 vQuad;
out float vVal;
out float vZv;
out float vRadEffA;
out vec4 vCatRGBA;
out vec4 vPointRGBA;
out vec3 vSurfelNorm;
out float vVisible;

void main() {
  int idx = (uUseOrder > 0) ? int(aPointIdx + 0.5) : gl_InstanceID;
  ivec2 pTex = ivec2(idx & uTexMask, idx >> uTexShift);
  vec4 posRad = texelFetch(uPosRadTex, pTex, 0);
  vec4 normVal = texelFetch(uNormValTex, pTex, 0);
  vec4 meta = texelFetch(uMetaTex, pTex, 0);
  vec4 ptCol = (uHasColTex > 0) ? texelFetch(uColTex, pTex, 0) : vec4(1.0);

  if (uFilterOn > 0.5 && !(meta.x >= uFilterMin && meta.x <= uFilterMax)) {
    vVisible = 0.0;
    gl_Position = vec4(2.0, 2.0, 2.0, 1.0);
    return;
  }
  int slot = int(floor(meta.y + 0.5));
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
  if (uColorMode == 3 && ptCol.a <= 0.004) {
    vVisible = 0.0;
    gl_Position = vec4(2.0, 2.0, 2.0, 1.0);
    return;
  }
  vVisible = 1.0;

  vec3 v = (uSpace == 1) ? posRad.xyz : (uRot * (posRad.xyz + uShift));
  float pe = uPersp > 0.5 ? uFL / max(0.1, uFL - v.z) : 1.0;
  float rA = posRad.w * uDefaultRad * uSizeScale;
  float rPx = uScale * rA * pe;
  float rClampPx = max(rPx, 1.35 * uPxScale);
  float rEffA = rClampPx / max(1e-4, uScale * pe);

  vec2 centerNdc = vec2(2.0 * v.x * uScale * pe / max(1.0, uSize.x), 2.0 * v.y * uScale * pe / max(1.0, uSize.y));
  vec2 offsetNdc = vec2(2.0 * aCorner.x * rClampPx / max(1.0, uSize.x), 2.0 * aCorner.y * rClampPx / max(1.0, uSize.y));
  float t01 = (v.z - uZRange.x) / max(1e-6, uZRange.y - uZRange.x);
  gl_Position = vec4(centerNdc + offsetNdc, 1.0 - 2.0 * t01, 1.0);

  vQuad = aCorner;
  vVal = normVal.w;
  vZv = v.z;
  vRadEffA = rEffA;
  vCatRGBA = catRGBA;
  vPointRGBA = ptCol;
  vSurfelNorm = (dot(normVal.xyz, normVal.xyz) > 1e-4) ? normalize(uSpace == 1 ? normVal.xyz : (uRot * normVal.xyz)) : vec3(0.0, 0.0, 1.0);
}
`;

function buildPointFS(clipGlsl) {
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
uniform int uWriteDepth;
uniform int uOpaquePass;
uniform float uValMin;
uniform float uValMax;
uniform float uOpacity;
uniform float uScalarAlphaOn;
uniform vec2 uAlphaRange;
uniform vec2 uAlphaBounds;
uniform float uAlphaPow;
uniform float uAlphaDiscard;
uniform float uAlphaCutoff;
uniform float uAlphaRev;
uniform vec3 uSolidCol;
uniform vec2 uZRange;

out vec4 fragColor;

void main() {
  if (vVisible < 0.5) discard;
  if (uColorMode == 1 && uAlphaDiscard > 0.5) {
    if (isnan(vVal) || isinf(vVal) || vVal < uAlphaCutoff) discard;
  }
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
    alphaMul = (uOpaquePass > 0) ? 1.0 : smoothstep(1.0, 0.88, r);
  } else if (uShape == 1 || uShape == 2) {
    float rim = smoothstep(1.0, 0.72, r);
    alphaMul = (uOpaquePass > 0) ? 1.0 : rim;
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
    bool validVal = (!isnan(vVal) && !isinf(vVal));
    if (validVal) {
      float span = max(1e-6, uValMax - uValMin);
      vec4 cm = sampleColormap((vVal - uValMin) / span);
      col = cm.rgb;
      a *= cm.a;
      if (uScalarAlphaOn > 0.5) {
        float saSpan = max(1e-6, uAlphaBounds.y - uAlphaBounds.x);
        float st = clamp((vVal - uAlphaBounds.x) / saSpan, 0.0, 1.0);
        if (uAlphaRev > 0.5) st = 1.0 - st;
        a *= mix(uAlphaRange.x, uAlphaRange.y, pow(st, max(0.05, uAlphaPow)));
      }
    } else {
      a *= (uScalarAlphaOn > 0.5 ? uAlphaRange.x : 0.2);
      col = vec3(0.6, 0.62, 0.66);
    }
    if (a <= 0.004) discard;
  } else if (uColorMode == 2) {
    col = vCatRGBA.rgb;
    a *= vCatRGBA.a;
  } else if (uColorMode == 3) {
    col = vPointRGBA.rgb;
    a *= vPointRGBA.a;
  }

  vec3 shaded = col * litMul;
  fragColor = vec4(shaded * a, a);
}
`;
}

window.py2dmolLayerShaders = {
    SURF_VS,
    SURF_Z_VS,
    SURF_Z_FS,
    SURF_PEEL_VS,
    buildSurfPeelFS,
    buildSurfFS,
    POINT_VS,
    buildPointFS,
};
})();
