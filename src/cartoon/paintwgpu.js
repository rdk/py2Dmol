/**
 * Opt-in WebGPU ViewportOverlay + GPURenderBundle backend for py2Dmol.
 *
 * Activated when py2Dmol.configure({ backend: 'webgpu' }),
 * show(..., { backend: 'webgpu' }), ?py2dmol_backend=webgpu, or
 * window.__PY2DMOL_BACKEND === 'webgpu'.
 * Default WebGL2 execution in paintgl.js remains completely untouched unless opted in.
 */
(function () {
  'use strict';

  const UBO_STRIDE = 512; // 128 f32 per slot (256B aligned)
  const UBO_FLOATS = UBO_STRIDE >> 2;

  const WGSL_COMMON = /* wgsl */ `
struct Uniforms {
  rot0: vec4<f32>,          // xyz = rot col 0, w = aoSelfBias
  rot1: vec4<f32>,
  rot2: vec4<f32>,
  shiftPad: vec4<f32>,      // xyz = shift
  sizeScaleFl: vec4<f32>,   // x=W, y=H, z=scaleDev, w=fl
  zShadeRange: vec4<f32>,   // x=zMin, y=zMax, z=shadeMin, w=shadeMax
  look0: vec4<f32>,         // x=shadeAmt, y=hiGain, z=knee, w=pencil
  look1: vec4<f32>,         // xyz=paperRGB(0..255), w=innerShade
  look2: vec4<f32>,         // x=tintK0, y=tintK1, z=stickKnee, w=depthFloor
  look3: vec4<f32>,         // x=cel, y=exact, z=flatCull, w=persp
  flagsShow: vec4<f32>,     // x=showRibbon, y=showSticks, z=discInk, w=palCount
  ink0: vec4<f32>,          // x=inkWidthPx, y=inkBias, z=biasMax, w=handoff
  ink1: vec4<f32>,          // x=inkTint, y=inkBase(0|255), z=inkFloor, w=inkOn
  clip0: vec4<f32>,         // x=clipNear, y=clipFar, z=clipFade, w=clipActive
  vpOrg: vec4<f32>,         // x=vx, y=vyTop, z=dpr, w=clearAlpha
  bgCol: vec4<f32>,         // xyz=bgRGB(0..255), w=stateOn
  hoverTint: vec4<f32>,     // rgb(0..255), a=mix
  selectTint: vec4<f32>,    // rgb(0..255), a=mix
  dimTint: vec4<f32>,       // rgb(0..255), a=mix
  tube0: vec4<f32>,         // x=growPx, y=pushZ, z=skirtZ, w=capZ
  tube1: vec4<f32>,         // x=endCaps, y=ratio, z=depthCue, w=useAO
  tubeAO: vec4<f32>,        // x=aoTexW, y=aoTexH, z=aoStrength, w=aoDensity
  tubeAO2: vec4<f32>,       // x=aoIntensity, y=aoRadius, z=aoMaxW, w=uvMaxX
  tubeAO3: vec4<f32>,       // x=uvMaxY, y=lit, z=hasVisBuf, w=darken
};
@group(0) @binding(0) var<uniform> u: Uniforms;

fn mulRot(v: vec3<f32>) -> vec3<f32> {
  return u.rot0.xyz * v.x + u.rot1.xyz * v.y + u.rot2.xyz * v.z;
}

fn bayer4(xy: vec2<f32>) -> f32 {
  let px = vec2<i32>(i32(floor(xy.x)) & 3, i32(floor(xy.y)) & 3);
  let idx = px.x + (px.y << 2);
  let mat = array<f32, 16>(
    0.0, 8.0, 2.0, 10.0,
    12.0, 4.0, 14.0, 6.0,
    3.0, 11.0, 1.0, 9.0,
    15.0, 7.0, 13.0, 5.0
  );
  return (mat[idx] + 0.5) / 16.0;
}

fn applyStateTint(col: vec3<f32>, stBits: u32) -> vec3<f32> {
  var c = col;
  if ((stBits & 1u) != 0u) { c = mix(c, u.dimTint.rgb, u.dimTint.a); }
  if ((stBits & 2u) != 0u) { c = mix(c, u.selectTint.rgb, u.selectTint.a); }
  if ((stBits & 4u) != 0u) { c = mix(c, u.hoverTint.rgb, u.hoverTint.a); }
  return c;
}

fn checkClipped(zv: f32) -> bool {
  if (u.clip0.w < 0.5) { return false; }
  if (u.clip0.x < 0.0 && zv > u.clip0.x) { return true; }
  if (u.clip0.y > 0.0 && zv < -u.clip0.y) { return true; }
  return false;
}
`;

  const WGSL_BG = /* wgsl */ WGSL_COMMON + `
@vertex fn vs_bg(@builtin(vertex_index) vi: u32) -> @builtin(position) vec4<f32> {
  var p = array<vec2<f32>, 6>(
    vec2<f32>(-1.0, -1.0), vec2<f32>(1.0, -1.0), vec2<f32>(1.0, 1.0),
    vec2<f32>(-1.0, -1.0), vec2<f32>(1.0, 1.0), vec2<f32>(-1.0, 1.0)
  );
  return vec4<f32>(p[vi], 1.0, 1.0);
}
@fragment fn fs_bg() -> @location(0) vec4<f32> {
  return vec4<f32>(u.bgCol.xyz / 255.0, u.vpOrg.w);
}
`;

  const WGSL_CARTOON = /* wgsl */ WGSL_COMMON + `
@group(1) @binding(0) var paperTex: texture_2d<f32>;
@group(1) @binding(1) var paperSamp: sampler;

@group(2) @binding(0) var<storage, read> fillFloats: array<f32>;
@group(2) @binding(1) var<storage, read> palCols: array<u32>;
@group(2) @binding(2) var<storage, read> resStates: array<u32>;

struct VSOut {
  @builtin(position) pos: vec4<f32>,
  @location(0) vCol: vec3<f32>,
  @location(1) vZv: f32,
  @location(2) @interpolate(flat) vCover: f32,
  @location(3) @interpolate(flat) vDiscRpx: f32,
  @location(4) vDiscUV: vec2<f32>,
  @location(5) vCull: f32,
};

const LIGHT_DIR = vec3<f32>(-0.42426407, 0.56568542, 0.70710678);
const CEL_LEVELS: f32 = 8.0;

fn soft(v: f32) -> f32 {
  return 1.0 + (v - 1.0) * u.look0.x;
}

fn quant(v: f32, lo: f32, hi: f32) -> f32 {
  if (hi - lo < 1e-9) { return v; }
  let t = clamp((v - lo) / (hi - lo), 0.0, 1.0);
  return lo + (floor(t * (CEL_LEVELS - 1.0) + 0.5) / (CEL_LEVELS - 1.0)) * (hi - lo);
}

fn faceTone(b: f32, isTop: f32) -> f32 {
  let a = select(-b, b, isTop > 0.5);
  return soft(0.72 + 0.28 * clamp(a / 0.4, 0.0, 1.0));
}

fn faceLum(lb: f32, k: f32, isTop: f32, a: f32, t: f32, iMul: f32, flatCard: f32) -> f32 {
  var nL = select(-lb, lb, isTop > 0.5);
  if (flatCard > 0.5) { nL = abs(nL); }
  let inner = select(-k, k, isTop > 0.5);
  var q = 0.72 + 0.28 * max(0.0, nL);
  let shadowF = select(1.0, 1.0 - u.look1.w * iMul * min(1.0, inner), inner > 0.0);
  q *= shadowF;
  let w = select(min(1.0, max(0.0, a) / 0.35) * min(1.0, max(0.0, 1.0 - abs(t)) / 0.3), 1.0, flatCard > 0.5);
  let LUM_NEUTRAL = 0.72 + 0.28 * 0.5;
  let base = soft(LUM_NEUTRAL + (q - LUM_NEUTRAL) * w);
  let hiGain = u.look0.y;
  let knee = u.look0.z;
  if (hiGain > 0.0 && nL > knee) {
    return base + 0.22 * hiGain * ((nL - knee) / (1.0 - knee)) * w * shadowF;
  }
  return base;
}

fn shadeCol(rgb: vec3<f32>, near01: f32, extra: f32, lum: f32) -> vec3<f32> {
  let df = u.look2.w;
  let f = (df + (1.0 - df) * near01) * extra;
  let mul = min(1.0, lum);
  let hi = select(0.0, min(1.0, lum - 1.0), lum > 1.0);
  let c = (rgb * f + u.look1.xyz * (1.0 - f)) * mul;
  return select(c, c + (vec3<f32>(255.0) - c) * hi, hi > 0.0);
}

fn ldV3(b: u32, off: u32) -> vec3<f32> {
  let k = b + off;
  return vec3<f32>(fillFloats[k], fillFloats[k + 1u], fillFloats[k + 2u]);
}

@vertex
fn vs_main(@builtin(vertex_index) vid: u32, @builtin(instance_index) instIdx: u32) -> VSOut {
  var out: VSOut;
  out.vCol = vec3<f32>(0.0);
  out.vZv = 0.0;
  out.vCover = 1.0;
  out.vDiscRpx = 0.0;
  out.vDiscUV = vec2<f32>(0.0);
  out.vCull = 0.0;

  let b = instIdx * 48u;
  let aStick = fillFloats[b + 39u];
  if (select(u.flagsShow.x, u.flagsShow.y, aStick > 0.5) < 0.5) {
    out.pos = vec4<f32>(2.0, 2.0, 2.0, 1.0);
    return out;
  }

  let aRes = fillFloats[b + 43u];
  let rLen = arrayLength(&resStates);
  var cov: f32 = 1.0;
  var stBits: u32 = 0u;
  if (u.tubeAO3.z > 0.5 && rLen > 0u && aRes >= 0.0) {
    let ri = min(u32(aRes + 0.5), rLen - 1u);
    let pk = resStates[ri];
    cov = f32((pk >> 8u) & 255u) / 255.0;
    stBits = pk & 255u;
    if (cov <= 0.0) {
      out.vCover = 0.0;
      out.pos = vec4<f32>(2.0, 2.0, 2.0, 1.0);
      return out;
    }
  }
  out.vCover = cov;

  let c0 = ldV3(b, 0u);
  let c1 = ldV3(b, 3u);
  let c2 = ldV3(b, 6u);
  let c3 = ldV3(b, 9u);

  let aPack = fillFloats[b + 46u];
  let aTwo = (u32(aPack + 0.5) & 1u) != 0u;
  let aUnlit = (u32(aPack + 0.5) & 2u) != 0u;
  let aPlate = (u32(aPack + 0.5) & 4u) != 0u;
  let aDisc = (u32(aPack + 0.5) & 8u) != 0u;

  let aK = fillFloats[b + 36u];
  let aTop = fillFloats[b + 37u];
  let aIMul = fillFloats[b + 38u];
  let aSide = fillFloats[b + 40u];
  let aCap = fillFloats[b + 41u];
  let aSheetA = fillFloats[b + 42u];
  let aPal = fillFloats[b + 44u];
  let aColMode = fillFloats[b + 45u];
  let aSheetB = fillFloats[b + 47u];

  let idxArr = array<u32, 6>(0u, 1u, 2u, 0u, 2u, 3u);
  var corner = idxArr[vid];
  let e02 = c2 - c0;
  let e13 = c3 - c1;
  if (dot(e02, e02) > dot(e13, e13)) { corner = (corner + 1u) % 4u; }

  var base = ldV3(b, 33u);
  let palLen = u32(max(0.0, u.flagsShow.w + 0.5));
  if (palLen > 0u && aPal >= 0.0) {
    let pi = min(u32(aPal + 0.5), palLen - 1u);
    let pk = palCols[pi];
    base = vec3<f32>(f32(pk & 255u), f32((pk >> 8u) & 255u), f32((pk >> 16u) & 255u));
  }

  let kDec = clamp((abs(aK) - u.look2.x) / max(1e-5, u.look2.y - u.look2.x), 0.0, 1.0);
  let kSigned = select(-aK, aK, aTop > 0.5);
  let twoNow = select(0.0, kDec, aColMode > 2.5 && kSigned > 0.0);
  if (aColMode > 2.5) {
    base = base + (vec3<f32>(255.0) - base) * (0.68 * twoNow);
  } else if (aColMode > 1.5) {
    base = vec3<f32>(244.0, 246.0, 240.0);
  } else if (aColMode > 0.5) {
    base = base + (vec3<f32>(255.0) - base) * 0.68;
  }
  if (u.bgCol.w > 0.5 && stBits != 0u) {
    base = applyStateTint(base, stBits);
  }

  let uFL = u.sizeScaleFl.w;
  let persp = u.look3.w > 0.5;
  let scale = u.sizeScaleFl.z;
  let shift = u.shiftPad.xyz;

  if (aDisc) {
    let ctr = mulRot(((c0 + c2) * 0.5) + shift);
    let peC = select(1.0, uFL / max(0.1, uFL - ctr.z), persp);
    let rPx = max(1.0, length(c2 - c0) * 0.35355339 * scale * peC);
    let pad = rPx + max(1.5, u.flagsShow.z + 1.0);
    var offs = vec2<f32>(-1.0, -1.0);
    if (corner == 1u) { offs = vec2<f32>(1.0, -1.0); }
    else if (corner == 2u) { offs = vec2<f32>(1.0, 1.0); }
    else if (corner == 3u) { offs = vec2<f32>(-1.0, 1.0); }
    let px = vec2<f32>(u.sizeScaleFl.x * 0.5 + ctr.x * scale * peC, u.sizeScaleFl.y * 0.5 - ctr.y * scale * peC) + offs * pad;
    let ndc = vec2<f32>(px.x / u.sizeScaleFl.x * 2.0 - 1.0, 1.0 - px.y / u.sizeScaleFl.y * 2.0);
    let t01 = clamp((ctr.z - u.zShadeRange.x) / max(1e-6, u.zShadeRange.y - u.zShadeRange.x), 0.0, 1.0);
    let tShadeD = clamp((ctr.z - u.zShadeRange.z) / max(1e-6, u.zShadeRange.w - u.zShadeRange.z), 0.0, 1.0);
    out.pos = vec4<f32>(ndc, min(0.9999, 1.0 - t01), 1.0);
    out.vZv = ctr.z;
    out.vCol = shadeCol(base, tShadeD, 1.0, 1.0) / 255.0;
    out.vDiscRpx = rPx;
    out.vDiscUV = offs * pad;
    return out;
  }

  var m = c0;
  if (corner == 1u) { m = c1; }
  else if (corner == 2u) { m = c2; }
  else if (corner == 3u) { m = c3; }

  let flatN = ldV3(b, 24u);
  let flatShade = ldV3(b, 27u);
  let rFn = normalize(mulRot(flatN));
  let v = mulRot(m + shift);
  let vd = select(vec3<f32>(0.0, 0.0, 1.0), normalize(vec3<f32>(-v.x, -v.y, uFL - v.z)), persp);

  let cz = mulRot(((c0 + c1 + c2 + c3) * 0.25) + shift).z;
  let tShade = clamp((cz - u.zShadeRange.z) / max(1e-6, u.zShadeRange.w - u.zShadeRange.z), 0.0, 1.0);

  let sheetHere = select(aSheetB, aSheetA, corner == 0u || corner == 1u);
  let isNear = (corner == 0u || corner == 1u);
  var col255 = base;
  if (!aUnlit) {
    var nLoc = select(ldV3(b, 15u), ldV3(b, 12u), isNear);
    let tLoc = select(ldV3(b, 21u), ldV3(b, 18u), isNear);
    let uCelOn = u.look3.x > 0.5;
    var nSrc = select(nLoc, flatShade, uCelOn);
    if (aPlate && aSide < 0.5 && aCap < 0.5) {
      let fnA = normalize(cross(ldV3(b, 18u), c0 - c1));
      let fnB = normalize(cross(ldV3(b, 21u), c3 - c2));
      nSrc = select(select(fnB, fnA, isNear), (fnA + fnB) * 0.5, uCelOn);
    }
    var rB = normalize(mulRot(nSrc));
    let rT = normalize(mulRot(tLoc));
    if (aTwo && dot(rB, vd) < 0.0) { rB = -rB; }
    var oB = dot(rB, vd);
    var oLb = dot(rB, LIGHT_DIR);
    var oT = dot(rT, vd);
    if (u.look3.y > 0.5 && aStick < 0.5) {
      let dots = ldV3(b, 30u);
      oB = dots.x; oLb = dots.y; oT = dots.z;
    }

    var tone: f32 = 1.0;
    var lum: f32 = 1.0;
    let hiGain = u.look0.y;
    let flatCard = select(0.0, 1.0, aPlate);
    if (aCap > 0.5) {
      tone = soft(0.72);
      lum = soft(0.86);
    } else if (aSide > 0.5) {
      tone = soft(0.72);
      lum = faceLum(oLb, 0.0, 1.0, oB, oT, 1.0, flatCard);
      if (uCelOn) {
        lum = quant(lum, soft(0.72), soft(1.0) + 0.22 * hiGain);
      }
    } else if (aStick > 0.5) {
      let nl = oLb;
      let sKnee = u.look2.z;
      var qv = 0.72 + 0.28 * max(0.0, nl);
      if (hiGain > 0.0 && nl > sKnee) {
        qv += 0.22 * hiGain * ((nl - sKnee) / (1.0 - sKnee));
      }
      if (uCelOn) {
        qv = quant(qv, 0.72, 1.0 + 0.22 * hiGain);
      }
      tone = 1.0;
      lum = soft(qv);
    } else {
      let iMulE = select(aIMul, 1.0 - 0.7 * twoNow, aColMode > 2.5);
      let a = select(-oB, oB, aTop > 0.5);
      tone = faceTone(oB, aTop);
      lum = faceLum(oLb, aK, aTop, a, oT, iMulE, flatCard);
      if (uCelOn) {
        tone = quant(tone, soft(0.72), 1.0);
        let lo = soft(0.72 * (1.0 - u.look1.w * max(0.0, iMulE)));
        let hi = soft(1.0 + u.look1.w * max(0.0, -iMulE)) + 0.22 * hiGain;
        lum = quant(lum, lo, hi);
      }
    }
    col255 = shadeCol(base, tShade, tone, lum);
  }
  out.vCol = col255 / 255.0;

  if (((aStick > 0.5 && !aTwo) || aCap > 0.5) && dot(rFn, vd) < -0.02) {
    out.vCull = 1.0;
  }
  if (sheetHere > 0.5) {
    let oBcull = dot(normalize(mulRot(flatShade)), vd);
    let away = select((aTop > 0.5) != (oBcull > 0.0), dot(rFn, vd) <= 0.0, u.look3.z > 0.5);
    if (away) { out.vCull = 1.0; }
  }

  let pe = select(1.0, uFL / max(0.1, uFL - v.z), persp);
  let px = u.sizeScaleFl.x * 0.5 + v.x * scale * pe;
  let py = u.sizeScaleFl.y * 0.5 - v.y * scale * pe;
  let ndc = vec2<f32>(px / u.sizeScaleFl.x * 2.0 - 1.0, 1.0 - py / u.sizeScaleFl.y * 2.0);
  let t01 = clamp((v.z - u.zShadeRange.x) / max(1e-6, u.zShadeRange.y - u.zShadeRange.x), 0.0, 1.0);
  out.pos = vec4<f32>(ndc, min(0.9999, 1.0 - t01), 1.0);
  out.vZv = v.z;
  return out;
}

@fragment
fn fs_main(inp: VSOut) -> @location(0) vec4<f32> {
  if (inp.vCull > 0.5) { discard; }
  if (checkClipped(inp.vZv)) { discard; }
  if (inp.vCover < 0.998 && inp.vCover <= bayer4(inp.pos.xy - u.vpOrg.xy)) {
    discard;
  }
  var c = inp.vCol;
  if (inp.vDiscRpx > 0.0) {
    let r = length(inp.vDiscUV);
    let rim = inp.vDiscRpx + u.flagsShow.z;
    if (r > rim) { discard; }
    if (r > inp.vDiscRpx) {
      return vec4<f32>(vec3<f32>(u.ink1.y / 255.0), 1.0);
    }
    let dFrac = r / max(1.0, inp.vDiscRpx);
    c = c * (1.0 - 0.12 * dFrac * dFrac);
    return vec4<f32>(c, 1.0);
  }
  let pencil = u.look0.w;
  if (pencil > 0.001) {
    let ctr = u.sizeScaleFl.xy * 0.5;
    let localP = inp.pos.xy - u.vpOrg.xy;
    let p = vec2<f32>(localP.x, u.sizeScaleFl.y - localP.y);
    let uv = ((p - ctr) / 0.4 + ctr) / 128.0;
    let g = textureSampleLevel(paperTex, paperSamp, uv, 0.0).rgb;
    c *= mix(vec3<f32>(1.0), g, pencil);
  }
  return vec4<f32>(c, 1.0);
}
`;

  const WGSL_INK = /* wgsl */ WGSL_COMMON + `
@group(1) @binding(0) var paperTex: texture_2d<f32>;
@group(1) @binding(1) var paperSamp: sampler;

@group(2) @binding(0) var<storage, read> edgeFloats: array<f32>;
@group(2) @binding(1) var<storage, read> palCols: array<u32>;
@group(2) @binding(2) var<storage, read> resStates: array<u32>;

struct VSOut {
  @builtin(position) pos: vec4<f32>,
  @location(0) vInk: vec3<f32>,
  @location(1) vZv: f32,
  @location(2) @interpolate(flat) vCover: f32,
};

fn ldE3(b: u32, off: u32) -> vec3<f32> {
  let k = b + off;
  return vec3<f32>(edgeFloats[k], edgeFloats[k + 1u], edgeFloats[k + 2u]);
}

@vertex
fn vs_ink(@builtin(vertex_index) vid: u32, @builtin(instance_index) instIdx: u32) -> VSOut {
  var out: VSOut;
  out.vInk = vec3<f32>(0.0);
  out.vZv = 0.0;
  out.vCover = 1.0;

  let b = instIdx * 20u;
  let aAlways = edgeFloats[b + 12u];
  if (aAlways < -0.5) { out.pos = vec4<f32>(2.0, 2.0, 2.0, 1.0); return out; }

  let isContact = aAlways > 2.5 && aAlways < 4.5;
  if (u.ink1.w < 0.5 && !isContact) {
    out.pos = vec4<f32>(2.0, 2.0, 2.0, 1.0);
    return out;
  }

  let aEdgeStick = edgeFloats[b + 13u];
  let aStickBit = (u32(aEdgeStick + 0.5) & 1u) != 0u;
  let aOuter = (u32(aEdgeStick + 0.5) & 2u) != 0u;
  if (select(u.flagsShow.x, u.flagsShow.y, aStickBit) < 0.5) {
    out.pos = vec4<f32>(2.0, 2.0, 2.0, 1.0);
    return out;
  }

  let aRes = edgeFloats[b + 19u];
  let rLen = arrayLength(&resStates);
  var cov: f32 = 1.0;
  var stBits: u32 = 0u;
  if (u.tubeAO3.z > 0.5 && rLen > 0u && aRes >= 0.0) {
    let ri = min(u32(aRes + 0.5), rLen - 1u);
    let pk = resStates[ri];
    cov = f32((pk >> 8u) & 255u) / 255.0;
    stBits = pk & 255u;
    if (cov <= 0.0) {
      out.vCover = 0.0;
      out.pos = vec4<f32>(2.0, 2.0, 2.0, 1.0);
      return out;
    }
  }
  out.vCover = cov;

  let shift = u.shiftPad.xyz;
  let v0 = mulRot(ldE3(b, 0u) + shift);
  let v1 = mulRot(ldE3(b, 3u) + shift);
  let r0 = mulRot(ldE3(b, 6u));
  let r1 = mulRot(ldE3(b, 9u));
  let mid = (v0 + v1) * 0.5;
  let uFL = u.sizeScaleFl.w;
  let persp = u.look3.w > 0.5;
  let vd = select(vec3<f32>(0.0, 0.0, 1.0), normalize(vec3<f32>(-mid.x, -mid.y, uFL - mid.z)), persp);
  let f0 = dot(r0, vd) > 0.0;
  let f1 = dot(r1, vd) > 0.0;

  let eDir = v1 - v0;
  let c0 = eDir.x * r0.y - eDir.y * r0.x;
  let c1 = eDir.x * r1.y - eDir.y * r1.x;
  let m0 = abs(c0);
  let m1 = abs(c1);
  let handoff = min(m0, m1) <= u.ink0.w * max(m0, m1);
  let eL = length(eDir.xy);
  let usable = min(m0, m1) > 0.15 * max(1e-6, eL);
  let pairDraw = select(f0 != f1, select(f0 != f1, (c0 * c1 > 0.0) || handoff, usable), aOuter);
  let draw = select(pairDraw, select(f0 || f1, true, aAlways > 2.5), aAlways > 1.5);
  if (!draw) { out.pos = vec4<f32>(2.0, 2.0, 2.0, 1.0); return out; }

  let pe0 = select(1.0, uFL / max(0.1, uFL - v0.z), persp);
  let pe1 = select(1.0, uFL / max(0.1, uFL - v1.z), persp);
  let scale = u.sizeScaleFl.z;
  let s0 = vec2<f32>(u.sizeScaleFl.x * 0.5 + v0.x * scale * pe0, u.sizeScaleFl.y * 0.5 - v0.y * scale * pe0);
  let s1 = vec2<f32>(u.sizeScaleFl.x * 0.5 + v1.x * scale * pe1, u.sizeScaleFl.y * 0.5 - v1.y * scale * pe1);
  let d = s1 - s0;
  let L = length(d);
  let dir = select(vec2<f32>(1.0, 0.0), d / L, L > 1e-6);

  let peW = select(1.0, uFL / max(0.1, uFL - mid.z), persp);
  let aEdgeW = edgeFloats[b + 18u];
  var w = u.ink0.x;
  if (aEdgeW > 0.0) {
    w = max(0.5, aEdgeW * scale * peW) + select(0.0, u.ink0.x, aAlways > 3.5 && isContact);
  }
  let perp = vec2<f32>(-dir.y, dir.x) * (w * 0.5);
  let idxArr = array<u32, 6>(0u, 1u, 2u, 0u, 2u, 3u);
  let c = idxArr[vid];
  let far = (c == 1u || c == 2u);
  var p = select(s0, s1, far);
  p += select(-perp, perp, c >= 2u);
  let over = select(w * 0.5, 0.0, isContact);
  p += dir * select(-over, over, far);

  let zv = select(v0.z, v1.z, far);
  out.vZv = zv;
  let ndc = vec2<f32>(p.x / u.sizeScaleFl.x * 2.0 - 1.0, 1.0 - p.y / u.sizeScaleFl.y * 2.0);
  let zSpan = max(1e-6, u.zShadeRange.y - u.zShadeRange.x);
  let t01 = clamp((zv - u.zShadeRange.x) / zSpan, 0.0, 1.0);

  let sl0 = length(r0.xy) / max(0.08, abs(r0.z));
  let sl1 = length(r1.xy) / max(0.08, abs(r1.z));
  let dz = (w * 0.5 / max(1e-6, scale)) * max(sl0, sl1);
  let slopeBias = min(2.0 * dz / zSpan, u.ink0.z);
  out.pos = vec4<f32>(ndc, clamp(1.0 - t01 - (u.ink0.y + slopeBias) * 0.5, 0.0, 1.0), 1.0);

  var elem = ldE3(b, 15u);
  let aPal = edgeFloats[b + 14u];
  let palLen = u32(max(0.0, u.flagsShow.w + 0.5));
  if (palLen > 0u && aPal >= 0.0) {
    let pi = min(u32(aPal + 0.5), palLen - 1u);
    let pk = palCols[pi];
    elem = vec3<f32>(f32(pk & 255u), f32((pk >> 8u) & 255u), f32((pk >> 16u) & 255u));
  }
  if (u.bgCol.w > 0.5 && stBits != 0u) {
    elem = applyStateTint(elem, stBits);
  }
  let core = aAlways > 2.5 && aAlways < 3.5;
  let tShade = clamp((mid.z - u.zShadeRange.z) / max(1e-6, u.zShadeRange.w - u.zShadeRange.z), 0.0, 1.0);
  let f = select(u.ink1.z + (1.0 - u.ink1.z) * tShade, 1.0, core);
  let ink = select(select(elem * 0.7 * u.ink1.x, vec3<f32>(u.ink1.y), u.ink1.x <= 0.0), ldE3(b, 15u), core);
  out.vInk = (ink * f + u.look1.xyz * (1.0 - f)) / 255.0;
  return out;
}

@fragment
fn fs_ink(inp: VSOut) -> @location(0) vec4<f32> {
  if (checkClipped(inp.vZv)) { discard; }
  if (inp.vCover < 0.998 && inp.vCover <= bayer4(inp.pos.xy - u.vpOrg.xy)) {
    discard;
  }
  var c = inp.vInk;
  let pencil = u.look0.w;
  if (pencil > 0.001) {
    let ctr = u.sizeScaleFl.xy * 0.5;
    let localP = inp.pos.xy - u.vpOrg.xy;
    let p = vec2<f32>(localP.x, u.sizeScaleFl.y - localP.y);
    let uv = ((p - ctr) / 0.4 + ctr) / 128.0;
    let g = textureSampleLevel(paperTex, paperSamp, uv, 0.0).rgb;
    c *= mix(vec3<f32>(1.0), g, pencil);
  }
  return vec4<f32>(c, 1.0);
}
`;

  const WGSL_TUBE = /* wgsl */ WGSL_COMMON + `
@group(1) @binding(0) var<storage, read> segFloats: array<f32>;
@group(1) @binding(1) var<storage, read> resStates: array<u32>;
@group(2) @binding(0) var aoTex: texture_2d<f32>;
@group(2) @binding(1) var aoSamp: sampler;

struct TubeVSOut {
  @builtin(position) pos: vec4<f32>,
  @location(0) vA: vec2<f32>,
  @location(1) vB: vec2<f32>,
  @location(2) @interpolate(flat) vRpx: f32,
  @location(3) @interpolate(flat) vRfill: f32,
  @location(4) @interpolate(flat) vZA: f32,
  @location(5) @interpolate(flat) vZB: f32,
  @location(6) @interpolate(flat) vCapA: f32,
  @location(7) @interpolate(flat) vCapB: f32,
  @location(8) @interpolate(flat) vNoAO: f32,
  @location(9) @interpolate(flat) vTCol: vec3<f32>,
  @location(10) @interpolate(flat) vJColA: vec3<f32>,
  @location(11) @interpolate(flat) vJColB: vec3<f32>,
  @location(12) vPx: vec2<f32>,
  @location(13) @interpolate(flat) vFade: f32,
};

struct TubeFragOut {
  @builtin(frag_depth) depth: f32,
  @location(0) color: vec4<f32>,
};

struct TubeZOut {
  @builtin(frag_depth) depth: f32,
  @location(0) zVal: vec4<f32>,
};

fn ldT3(b: u32, off: u32) -> vec3<f32> {
  let k = b + off;
  return vec3<f32>(segFloats[k], segFloats[k + 1u], segFloats[k + 2u]);
}

fn unpack24(p: f32) -> vec3<f32> {
  let u24 = u32(max(0.0, p + 0.5));
  return vec3<f32>(f32((u24 >> 16u) & 255u), f32((u24 >> 8u) & 255u), f32(u24 & 255u)) / 255.0;
}

fn tubeVsCore(vid: u32, instIdx: u32, growPx: f32) -> TubeVSOut {
  var out: TubeVSOut;
  let b = instIdx * 17u;
  let shift = u.shiftPad.xyz;
  let a = mulRot(ldT3(b, 0u) + shift);
  let bb = mulRot(ldT3(b, 3u) + shift);
  let persp = u.look3.w > 0.5;
  let uFL = u.sizeScaleFl.w;
  let scale = u.sizeScaleFl.z;
  let peA = select(1.0, uFL / max(0.1, uFL - a.z), persp);
  let peB = select(1.0, uFL / max(0.1, uFL - bb.z), persp);
  let vA = vec2<f32>(u.sizeScaleFl.x * 0.5 + a.x * scale * peA, u.sizeScaleFl.y * 0.5 - a.y * scale * peA);
  let vB = vec2<f32>(u.sizeScaleFl.x * 0.5 + bb.x * scale * peB, u.sizeScaleFl.y * 0.5 - bb.y * scale * peB);
  out.vA = vA; out.vB = vB;
  out.vZA = a.z; out.vZB = bb.z;
  out.vCapA = segFloats[b + 10u];
  out.vCapB = segFloats[b + 11u];
  out.vNoAO = segFloats[b + 12u];

  var fade: f32 = 1.0;
  var stA: u32 = 0u;
  var stB: u32 = 0u;
  let rLen = arrayLength(&resStates);
  if (u.tubeAO3.z > 0.5 && rLen > 0u && out.vNoAO < 0.5) {
    let ra = min(u32(max(0.0, segFloats[b + 15u] + 0.5)), rLen - 1u);
    let rb = min(u32(max(0.0, segFloats[b + 16u] + 0.5)), rLen - 1u);
    let pka = resStates[ra];
    let pkb = resStates[rb];
    fade = 0.5 * (f32((pka >> 8u) & 255u) + f32((pkb >> 8u) & 255u)) / 255.0;
    if (fade <= 0.0) { out.pos = vec4<f32>(2.0, 2.0, 2.0, 1.0); return out; }
    stA = pka & 255u;
    stB = pkb & 255u;
  }
  out.vFade = fade;

  let zMid = (a.z + bb.z) * 0.5;
  let near01 = clamp((zMid - u.zShadeRange.x) / max(1e-6, u.zShadeRange.y - u.zShadeRange.x), 0.0, 1.0);
  var tCol = (ldT3(b, 7u) / 255.0) * select(1.0, 0.74 + 0.26 * near01, u.tube1.z > 0.5);
  var jColA = unpack24(segFloats[b + 13u]);
  var jColB = unpack24(segFloats[b + 14u]);
  if (u.bgCol.w > 0.5 && out.vNoAO < 0.5) {
    if (stA != 0u) { jColA = applyStateTint(jColA * 255.0, stA) / 255.0; }
    if (stB != 0u) { jColB = applyStateTint(jColB * 255.0, stB) / 255.0; }
    let stSeg = (stA & stB & 1u) | ((stA | stB) & 6u);
    if (stSeg != 0u) { tCol = applyStateTint(tCol * 255.0, stSeg) / 255.0; }
  }
  out.vTCol = tCol; out.vJColA = jColA; out.vJColB = jColB;

  let pe = (peA + peB) * 0.5;
  let rFill = segFloats[b + 6u] * scale * pe;
  let growEff = select(growPx * u.tube1.y, 0.0, out.vNoAO > 1.5);
  let rPx = rFill + growEff;
  out.vRfill = rFill;
  out.vRpx = rPx;

  let pad = rPx + 1.5;
  let d = vB - vA;
  let L = length(d);
  let dir = select(vec2<f32>(1.0, 0.0), d / L, L > 1e-6);
  let perp = vec2<f32>(-dir.y, dir.x);
  let idxArr = array<u32, 6>(0u, 1u, 2u, 0u, 2u, 3u);
  let c = idxArr[vid];
  let sx = select(-1.0, 1.0, c == 1u || c == 2u);
  let sy = select(-1.0, 1.0, c >= 2u);
  let p = select(vA - dir * pad, vB + dir * pad, sx > 0.0) + perp * (sy * pad);
  out.vPx = p;
  let ndc = vec2<f32>(p.x / u.sizeScaleFl.x * 2.0 - 1.0, 1.0 - p.y / u.sizeScaleFl.y * 2.0);
  out.pos = vec4<f32>(ndc, 0.5, 1.0);
  return out;
}

@vertex fn vs_tube_fill(@builtin(vertex_index) vid: u32, @builtin(instance_index) ii: u32) -> TubeVSOut {
  return tubeVsCore(vid, ii, 0.0);
}
@vertex fn vs_tube_skirt(@builtin(vertex_index) vid: u32, @builtin(instance_index) ii: u32) -> TubeVSOut {
  return tubeVsCore(vid, ii, u.tube0.x);
}

fn tubeSurf(inp: TubeVSOut, skirt: bool) -> vec4<f32> {
  // Returns (keep01, zSurf, tRaw, dist)
  let ab = inp.vB - inp.vA;
  let l2 = dot(ab, ab);
  let tRaw = select(0.5, dot(inp.vPx - inp.vA, ab) / l2, l2 > 1e-6);
  let t = clamp(tRaw, 0.0, 1.0);
  let dist = length(inp.vPx - (inp.vA + ab * t));
  let hit = dist - inp.vRpx;
  if (hit > 0.0) { return vec4<f32>(0.0, 0.0, tRaw, dist); }
  if (skirt && dist <= inp.vRfill) { return vec4<f32>(0.0, 0.0, tRaw, dist); }
  if (skirt && (tRaw < 0.0 || tRaw > 1.0)) {
    let capK = select(inp.vCapB, inp.vCapA, tRaw < 0.0);
    if (capK < 0.5 || capK > 2.5 || u.tube1.x < 0.5) { return vec4<f32>(0.0, 0.0, tRaw, dist); }
  }
  let zAxis = mix(inp.vZA, inp.vZB, t);
  let persp = u.look3.w > 0.5;
  let uFL = u.sizeScaleFl.w;
  let pe = select(1.0, uFL / max(0.1, uFL - zAxis), persp);
  let dIn = min(dist, inp.vRfill);
  let bulgePx = sqrt(max(0.0, inp.vRfill * inp.vRfill - dIn * dIn));
  var zSurf = zAxis + bulgePx / max(1e-6, u.sizeScaleFl.z * pe);
  if (checkClipped(zSurf)) { return vec4<f32>(0.0, 0.0, tRaw, dist); }
  if (skirt) {
    var sz = u.tube0.z;
    if (tRaw < 0.0 && inp.vCapA > 1.5) { sz = u.tube0.w; }
    else if (tRaw > 1.0 && inp.vCapB > 1.5) { sz = u.tube0.w; }
    zSurf = zAxis + sz * inp.vRfill / max(1e-6, u.sizeScaleFl.z * pe);
  }
  return vec4<f32>(1.0, zSurf, tRaw, dist);
}

@fragment
fn fs_tube_z(inp: TubeVSOut) -> TubeZOut {
  var out: TubeZOut;
  if (inp.vFade < 0.998 && inp.vFade <= bayer4(inp.pos.xy - u.vpOrg.xy)) { discard; }
  let s = tubeSurf(inp, false);
  if (s.x < 0.5) { discard; }
  let zSurf = s.y;
  let t01 = (zSurf - u.zShadeRange.x) / max(1e-6, u.zShadeRange.y - u.zShadeRange.x);
  out.depth = clamp(1.0 - t01, 0.0, 1.0);
  out.zVal = vec4<f32>(zSurf, 0.0, 0.0, 1.0);
  return out;
}

fn tubeColorFrag(inp: TubeVSOut, skirt: bool) -> TubeFragOut {
  var out: TubeFragOut;
  if (inp.vFade < 0.998 && inp.vFade <= bayer4(inp.pos.xy - u.vpOrg.xy)) { discard; }
  let s = tubeSurf(inp, skirt);
  if (s.x < 0.5) { discard; }
  let zSurf = s.y;
  let tRaw = s.z;
  let dist = s.w;
  let t01 = (zSurf - u.zShadeRange.x) / max(1e-6, u.zShadeRange.y - u.zShadeRange.x);
  out.depth = clamp(1.0 - t01 + select(0.0, u.tube0.y, skirt), 0.0, 1.0);

  var col = inp.vTCol;
  if (tRaw < 0.5) {
    if ((inp.vCapA < 0.5 || inp.vCapA > 1.5) && distance(inp.vPx, inp.vA) < inp.vRfill) { col = inp.vJColA; }
  } else if ((inp.vCapB < 0.5 || inp.vCapB > 1.5) && distance(inp.vPx, inp.vB) < inp.vRfill) {
    col = inp.vJColB;
  }

  if (u.tube1.w > 0.5 && inp.vNoAO < 0.5 && u.tubeAO.x > 0.5) {
    let pLocal = inp.pos.xy - u.vpOrg.xy;
    let uv = clamp(vec2<f32>(pLocal.x / u.tubeAO.x, pLocal.y / u.tubeAO.y), vec2<f32>(0.5 / u.tubeAO.x, 0.5 / u.tubeAO.y), vec2<f32>(u.tubeAO2.w, u.tubeAO3.x));
    let occ = textureSampleLevel(aoTex, aoSamp, uv, 0.0).rg;
    col = col + (vec3<f32>(1.0) - col) * ((0.50 * occ.g) / 3.0);
    col = col * (0.20 + 0.80 * occ.r);
  }
  out.color = vec4<f32>(col * select(1.0, u.tubeAO3.w, skirt), 1.0);
  return out;
}

@fragment fn fs_tube_fill(inp: TubeVSOut) -> TubeFragOut { return tubeColorFrag(inp, false); }
@fragment fn fs_tube_skirt(inp: TubeVSOut) -> TubeFragOut { return tubeColorFrag(inp, true); }
`;

  const WGSL_AO = /* wgsl */ WGSL_COMMON + `
@group(1) @binding(0) var zTex: texture_2d<f32>;
@vertex fn vs_quad(@builtin(vertex_index) vi: u32) -> @builtin(position) vec4<f32> {
  var p = array<vec2<f32>, 3>(vec2<f32>(-1.0, -1.0), vec2<f32>(3.0, -1.0), vec2<f32>(-1.0, 3.0));
  return vec4<f32>(p[vi], 0.0, 1.0);
}
@fragment fn fs_ao(@builtin(position) pos: vec4<f32>) -> @location(0) vec4<f32> {
  let wMax = i32(u.sizeScaleFl.x) - 1;
  let hMax = i32(u.sizeScaleFl.y) - 1;
  let ip = vec2<i32>(clamp(i32(pos.x), 0, wMax), clamp(i32(pos.y), 0, hMax));
  let zc = textureLoad(zTex, ip, 0).r;
  if (zc < -1.0e8) { return vec4<f32>(1.0, 1.0, 0.0, 1.0); }

  let uFL = u.sizeScaleFl.w;
  let persp = u.look3.w > 0.5;
  let pe = select(1.0, uFL / max(0.1, uFL - zc), persp);
  let pxPerA = max(1e-6, u.sizeScaleFl.z * pe);

  let shadowCut = 3.8 * 2.0;
  let shadowMax = shadowCut + 3.8 * 2.5;
  let tintCut = 3.8 * 0.5;
  let tintMax = tintCut + 3.8 * 2.5;
  let sc2 = shadowCut * shadowCut;
  let tc2 = tintCut * tintCut;
  let strength = u.tubeAO.z;
  let density = u.tubeAO.w;
  let selfBias = select(1.65, u.rot0.w, u.rot0.w > 0.01);
  let wArea = (3.14159265 * shadowMax * shadowMax / 28.0) * density;

  let b4 = vec2<i32>(ip.x & 3, ip.y & 3);
  let rot = f32(b4.x + (b4.y << 2)) * (6.2831853 / 16.0);

  var shadowSum: f32 = 0.0;
  var maxTint: f32 = 0.0;
  for (var i = 0; i < 28; i++) {
    let fi = (f32(i) + 0.5) / 28.0;
    let ang = f32(i) * 2.39996323 + rot;
    let dA = sqrt(fi) * shadowMax;
    let off = vec2<f32>(cos(ang), sin(ang)) * dA * pxPerA;
    let sp = vec2<i32>(clamp(i32(round(pos.x + off.x)), 0, wMax), clamp(i32(round(pos.y + off.y)), 0, hMax));
    let zs = textureLoad(zTex, sp, 0).r;
    if (zs < -1.0e8) { continue; }
    let dz = zs - zc;
    if (dz <= selfBias) { continue; }
    shadowSum += (sc2 / (sc2 + (dA * dA + dz * dz) * 2.0)) * wArea;
  }
  for (var i = 0; i < 10; i++) {
    let fi = (f32(i) + 0.5) / 10.0;
    let ang = f32(i) * 2.39996323 + rot + 1.1;
    let dA = sqrt(fi) * tintMax;
    let off = vec2<f32>(cos(ang), sin(ang)) * dA * pxPerA;
    let sp = vec2<i32>(clamp(i32(round(pos.x + off.x)), 0, wMax), clamp(i32(round(pos.y + off.y)), 0, hMax));
    let zs = textureLoad(zTex, sp, 0).r;
    if (zs < -1.0e8) { continue; }
    if (zs - zc <= selfBias) { continue; }
    maxTint = max(maxTint, tc2 / (tc2 + dA * dA * 2.0));
  }
  let sClamped = min(shadowSum * strength, 12.0);
  return vec4<f32>(pow(max(0.01, u.tubeAO2.x), sClamped), 1.0 - maxTint * strength, 0.0, 1.0);
}
`;

  const WGSL_BLUR = /* wgsl */ WGSL_COMMON + `
@group(1) @binding(0) var aoIn: texture_2d<f32>;
@group(1) @binding(1) var zIn: texture_2d<f32>;
@vertex fn vs_quad(@builtin(vertex_index) vi: u32) -> @builtin(position) vec4<f32> {
  var p = array<vec2<f32>, 3>(vec2<f32>(-1.0, -1.0), vec2<f32>(3.0, -1.0), vec2<f32>(-1.0, 3.0));
  return vec4<f32>(p[vi], 0.0, 1.0);
}
@fragment fn fs_blur(@builtin(position) pos: vec4<f32>) -> @location(0) vec4<f32> {
  let wMax = i32(u.sizeScaleFl.x) - 1;
  let hMax = i32(u.sizeScaleFl.y) - 1;
  let ip = vec2<i32>(clamp(i32(pos.x), 0, wMax), clamp(i32(pos.y), 0, hMax));
  let zc = textureLoad(zIn, ip, 0).r;
  if (zc < -1.0e8) { return vec4<f32>(1.0, 1.0, 0.0, 1.0); }
  var acc = vec2<f32>(0.0);
  var wsum: f32 = 0.0;
  for (var dy = -2; dy <= 1; dy++) {
    for (var dx = -2; dx <= 1; dx++) {
      let sp = vec2<i32>(clamp(ip.x + dx, 0, wMax), clamp(ip.y + dy, 0, hMax));
      let zn = textureLoad(zIn, sp, 0).r;
      if (zn < -1.0e8) { continue; }
      let w = exp(-abs(zn - zc) * 1.5);
      acc += textureLoad(aoIn, sp, 0).rg * w;
      wsum += w;
    }
  }
  let res = select(textureLoad(aoIn, ip, 0).rg, acc / max(1e-4, wsum), wsum > 0.0);
  return vec4<f32>(res, 0.0, 1.0);
}
`;

  function buildPaperPixels() {
    let seed = 0x517cc1b7 >>> 0;
    const rnd = () => {
      seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
      return seed / 4294967296;
    };
    const px = new Uint8Array(128 * 128 * 4);
    for (let i = 0; i < 128 * 128; i++) {
      const n = Math.round(230 + (rnd() - 0.5) * 40);
      const v = Math.max(0, Math.min(255, n));
      px[i * 4] = v; px[i * 4 + 1] = v; px[i * 4 + 2] = v; px[i * 4 + 3] = 255;
    }
    return px;
  }

  let enabled = false;
  if (typeof window !== 'undefined') {
    if (window.__PY2DMOL_BACKEND === 'webgpu') enabled = true;
    else {
      try {
        const sp = new URLSearchParams(window.location.search || '');
        if (sp.get('py2dmol_backend') === 'webgpu') enabled = true;
      } catch (_) {}
    }
  }

  const eng = {
    mode: 'off', // 'off' | 'pending' | 'webgpu' | 'unavailable'
    initPromise: null,
    device: null,
    format: 'bgra8unorm',
    uboBuf: null,
    uboArr: null,
    uboCap: 0,
    uboBindGroups: [],
    uboBGL: null,
    paperBGL: null,
    storBGL: null,
    tubeStorBGL: null,
    aoInBGL: null,
    blurInBGL: null,
    tubeAOBGL: null,
    paperGpuBG: null,
    dummyStateBuf: null,
    dummyPalBuf: null,
    bgPipe: null,
    ribPipe: null,
    ribPipeMsaa: null,
    inkPipe: null,
    inkPipeMsaa: null,
    tubeZPipe: null,
    tubeSkirtPipe: null,
    tubeFillPipe: null,
    aoPipe: null,
    blurPipe: null,
    gpuOverlayCv: null,
    gpuOverlayCtx: null,
    gpuOverlayDepth: null,
    gpuStaticCv: null,
    gpuStaticCtx: null,
    staticDepth: new Map(),
    msaaCache: new Map(),
    aoCache: new Map(),
    entries: new WeakMap(),
    activeSpin: new Set(),
    pendingQueue: new Set(),
    pendingUploads: new Set(),
    flushScheduled: false,
    schedulerHooked: false,
  };

  function ensureSchedulerHook() {
    if (eng.schedulerHooked || typeof window === 'undefined') return;
    const sch = window.py2dmolScheduler;
    if (sch) {
      if (typeof sch.addHook === 'function') {
        sch.addHook('after', flushFrame);
        eng.schedulerHooked = true;
      } else if (typeof sch.addAfterHook === 'function') {
        sch.addAfterHook(flushFrame);
        eng.schedulerHooked = true;
      }
    }
  }

  function wants(renderer) {
    if (eng.mode === 'unavailable') return false;
    return !!(enabled || (renderer && renderer._wantWebGPU === true));
  }

  function isActiveFor(renderer) {
    return eng.mode === 'webgpu' && wants(renderer);
  }

  function init() {
    if (eng.initPromise) return eng.initPromise;
    if (typeof navigator === 'undefined' || !navigator.gpu || typeof document === 'undefined') {
      eng.mode = 'unavailable';
      return Promise.resolve(false);
    }
    eng.mode = 'pending';
    eng.initPromise = (async () => {
      try {
        const adapter = await navigator.gpu.requestAdapter({ powerPreference: 'high-performance' });
        if (!adapter || adapter.isFallbackAdapter) {
          eng.mode = 'unavailable';
          wakeAll();
          return false;
        }
        const dev = await adapter.requestDevice();
        const fmt = navigator.gpu.getPreferredCanvasFormat();
        eng.device = dev;
        eng.format = fmt;

        eng.uboBGL = dev.createBindGroupLayout({
          entries: [{ binding: 0, visibility: GPUShaderStage.VERTEX | GPUShaderStage.FRAGMENT, buffer: { type: 'uniform' } }],
        });
        eng.paperBGL = dev.createBindGroupLayout({
          entries: [
            { binding: 0, visibility: GPUShaderStage.FRAGMENT, texture: { sampleType: 'float' } },
            { binding: 1, visibility: GPUShaderStage.FRAGMENT, sampler: { type: 'filtering' } },
          ],
        });
        eng.storBGL = dev.createBindGroupLayout({
          entries: [
            { binding: 0, visibility: GPUShaderStage.VERTEX, buffer: { type: 'read-only-storage' } },
            { binding: 1, visibility: GPUShaderStage.VERTEX, buffer: { type: 'read-only-storage' } },
            { binding: 2, visibility: GPUShaderStage.VERTEX, buffer: { type: 'read-only-storage' } },
          ],
        });
        eng.tubeStorBGL = dev.createBindGroupLayout({
          entries: [
            { binding: 0, visibility: GPUShaderStage.VERTEX, buffer: { type: 'read-only-storage' } },
            { binding: 1, visibility: GPUShaderStage.VERTEX, buffer: { type: 'read-only-storage' } },
          ],
        });
        eng.aoInBGL = dev.createBindGroupLayout({
          entries: [{ binding: 0, visibility: GPUShaderStage.FRAGMENT, texture: { sampleType: 'unfilterable-float' } }],
        });
        eng.blurInBGL = dev.createBindGroupLayout({
          entries: [
            { binding: 0, visibility: GPUShaderStage.FRAGMENT, texture: { sampleType: 'unfilterable-float' } },
            { binding: 1, visibility: GPUShaderStage.FRAGMENT, texture: { sampleType: 'unfilterable-float' } },
          ],
        });
        eng.tubeAOBGL = dev.createBindGroupLayout({
          entries: [
            { binding: 0, visibility: GPUShaderStage.FRAGMENT, texture: { sampleType: 'float' } },
            { binding: 1, visibility: GPUShaderStage.FRAGMENT, sampler: { type: 'filtering' } },
          ],
        });

        const pTex = dev.createTexture({
          size: [128, 128],
          format: 'rgba8unorm',
          usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST,
        });
        eng.paperTex = pTex;
        eng.paperTileUploaded = false;
        let initPx = null;
        try {
          const C = window.py2dmolCartoon;
          const tile = (C && C.paperTile) ? C.paperTile(eng.paperCache || (eng.paperCache = {})) : null;
          if (tile && tile.getContext) {
            const tctx = tile.getContext('2d');
            if (tctx) {
              initPx = new Uint8Array(tctx.getImageData(0, 0, 128, 128).data.buffer);
              eng.paperTileUploaded = true;
            }
          }
        } catch (_) {}
        dev.queue.writeTexture({ texture: pTex }, initPx || buildPaperPixels(), { bytesPerRow: 128 * 4 }, [128, 128]);
        const pSamp = dev.createSampler({ addressModeU: 'repeat', addressModeV: 'repeat', minFilter: 'linear', magFilter: 'linear' });
        eng.paperGpuBG = dev.createBindGroup({
          layout: eng.paperBGL,
          entries: [{ binding: 0, resource: pTex.createView() }, { binding: 1, resource: pSamp }],
        });

        eng.dummyStateBuf = dev.createBuffer({ size: 16, usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST });
        dev.queue.writeBuffer(eng.dummyStateBuf, 0, new Uint32Array([0xff00, 0xff00, 0xff00, 0xff00]));
        eng.dummyPalBuf = dev.createBuffer({ size: 16, usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST });

        const bgMod = dev.createShaderModule({ code: WGSL_BG });
        const ribMod = dev.createShaderModule({ code: WGSL_CARTOON });
        const inkMod = dev.createShaderModule({ code: WGSL_INK });

        const ribLayout = dev.createPipelineLayout({ bindGroupLayouts: [eng.uboBGL, eng.paperBGL, eng.storBGL] });
        const bgLayout = dev.createPipelineLayout({ bindGroupLayouts: [eng.uboBGL] });

        eng.bgPipe = dev.createRenderPipeline({
          layout: bgLayout,
          vertex: { module: bgMod, entryPoint: 'vs_bg' },
          fragment: { module: bgMod, entryPoint: 'fs_bg', targets: [{ format: fmt }] },
          primitive: { topology: 'triangle-list' },
          depthStencil: { format: 'depth24plus', depthWriteEnabled: true, depthCompare: 'always' },
        });
        eng.ribPipe = dev.createRenderPipeline({
          layout: ribLayout,
          vertex: { module: ribMod, entryPoint: 'vs_main' },
          fragment: { module: ribMod, entryPoint: 'fs_main', targets: [{ format: fmt }] },
          primitive: { topology: 'triangle-list', cullMode: 'none' },
          depthStencil: { format: 'depth24plus', depthWriteEnabled: true, depthCompare: 'less' },
        });
        eng.ribPipeMsaa = dev.createRenderPipeline({
          layout: ribLayout,
          vertex: { module: ribMod, entryPoint: 'vs_main' },
          fragment: { module: ribMod, entryPoint: 'fs_main', targets: [{ format: fmt }] },
          primitive: { topology: 'triangle-list', cullMode: 'none' },
          depthStencil: { format: 'depth24plus', depthWriteEnabled: true, depthCompare: 'less' },
          multisample: { count: 4 },
        });
        eng.inkPipe = dev.createRenderPipeline({
          layout: ribLayout,
          vertex: { module: inkMod, entryPoint: 'vs_ink' },
          fragment: { module: inkMod, entryPoint: 'fs_ink', targets: [{ format: fmt }] },
          primitive: { topology: 'triangle-list', cullMode: 'none' },
          depthStencil: { format: 'depth24plus', depthWriteEnabled: false, depthCompare: 'less' },
        });
        eng.inkPipeMsaa = dev.createRenderPipeline({
          layout: ribLayout,
          vertex: { module: inkMod, entryPoint: 'vs_ink' },
          fragment: { module: inkMod, entryPoint: 'fs_ink', targets: [{ format: fmt }] },
          primitive: { topology: 'triangle-list', cullMode: 'none' },
          depthStencil: { format: 'depth24plus', depthWriteEnabled: false, depthCompare: 'less' },
          multisample: { count: 4 },
        });

        const ocv = document.createElement('canvas');
        ocv.setAttribute('data-py2dmol-viewport-overlay', '1');
        ocv.style.cssText = 'position:fixed;inset:0;width:100vw;height:100vh;pointer-events:none;z-index:2;display:none;';
        const dpr = window.devicePixelRatio || 1;
        ocv.width = Math.max(1, Math.round((window.innerWidth || 1280) * dpr));
        ocv.height = Math.max(1, Math.round((window.innerHeight || 900) * dpr));
        document.body.appendChild(ocv);
        const octx = ocv.getContext('webgpu');
        octx.configure({ device: dev, format: fmt, alphaMode: 'premultiplied' });
        eng.gpuOverlayCv = ocv;
        eng.gpuOverlayCtx = octx;

        const scv = document.createElement('canvas');
        scv.width = 64; scv.height = 64;
        const sctx = scv.getContext('webgpu');
        sctx.configure({ device: dev, format: fmt, alphaMode: 'opaque' });
        eng.gpuStaticCv = scv;
        eng.gpuStaticCtx = sctx;

        eng.mode = 'webgpu';
        for (const r of Array.from(eng.pendingUploads)) {
          eng.pendingUploads.delete(r);
          const e = eng.entries.get(r);
          if (!e) continue;
          if (e._pendFill) { const pf = e._pendFill; e._pendFill = null; installFill(r, pf); }
          if (e._pendTube) { const pt = e._pendTube; e._pendTube = null; installTube(r, pt); }
          if (e._pendPal) { const pp = e._pendPal; e._pendPal = null; syncPalette(r, pp); }
          if (e._pendState) { const ps = e._pendState; e._pendState = null; syncState(r, ps.vis, ps.n, ps.st); }
        }
        ensureSchedulerHook();
        wakeAll();
        flushFrame();
        return true;
      } catch (err) {
        if (window.console) window.console.warn('WebGPU init failed, falling back to WebGL2:', err);
        eng.mode = 'unavailable';
        wakeAll();
        return false;
      }
    })();
    return eng.initPromise;
  }

  function wakeAll() {
    if (typeof window === 'undefined' || !window.py2dmolScheduler) return;
    if (window.py2dmol_viewers) {
      for (const k in window.py2dmol_viewers) {
        const slot = window.py2dmol_viewers[k];
        const r = (slot && slot.renderer) ? slot.renderer : slot;
        if (r && !r._disposed && typeof r.animate === 'function') {
          window.py2dmolScheduler.markDirty(r, 'wgpu-init');
        }
      }
    }
  }

  function ensureUbo(n) {
    if (n <= eng.uboCap) return;
    const cap = Math.max(n, 32);
    if (eng.uboBuf) eng.uboBuf.destroy();
    const dev = eng.device;
    eng.uboBuf = dev.createBuffer({ size: cap * UBO_STRIDE, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST });
    eng.uboArr = new Float32Array(cap * UBO_FLOATS);
    eng.uboBindGroups = [];
    for (let i = 0; i < cap; i++) {
      eng.uboBindGroups.push(dev.createBindGroup({
        layout: eng.uboBGL,
        entries: [{ binding: 0, resource: { buffer: eng.uboBuf, offset: i * UBO_STRIDE, size: UBO_STRIDE } }],
      }));
    }
    eng.uboCap = cap;
    // Invalidate cached bundles tied to old uboBuf bindGroups
    for (const r of eng.activeSpin) {
      const e = eng.entries.get(r);
      if (e) { e.bundleRib = null; e.bundleTube = null; e.bundleTubeZ = null; }
    }
  }

  function ensureOverlayDepth(w, h) {
    if (eng.gpuOverlayDepth && eng.gpuOverlayDepth.w === w && eng.gpuOverlayDepth.h === h) {
      return eng.gpuOverlayDepth.view;
    }
    if (eng.gpuOverlayDepth) eng.gpuOverlayDepth.tex.destroy();
    const tex = eng.device.createTexture({ size: [w, h], format: 'depth24plus', usage: GPUTextureUsage.RENDER_ATTACHMENT });
    eng.gpuOverlayDepth = { w, h, tex, view: tex.createView() };
    return eng.gpuOverlayDepth.view;
  }

  function getStaticDepth(w, h) {
    const k = w + 'x' + h;
    let d = eng.staticDepth.get(k);
    if (!d) {
      const tex = eng.device.createTexture({ size: [w, h], format: 'depth24plus', usage: GPUTextureUsage.RENDER_ATTACHMENT });
      d = { tex, view: tex.createView() };
      eng.staticDepth.set(k, d);
    }
    return d.view;
  }

  function getMsaaForSize(w, h) {
    const k = w + 'x' + h;
    let r = eng.msaaCache.get(k);
    if (!r) {
      const dev = eng.device;
      const cTex = dev.createTexture({ size: [w, h], sampleCount: 4, format: eng.format, usage: GPUTextureUsage.RENDER_ATTACHMENT });
      const dTex = dev.createTexture({ size: [w, h], sampleCount: 4, format: 'depth24plus', usage: GPUTextureUsage.RENDER_ATTACHMENT });
      r = { cTex, cView: cTex.createView(), dTex, dView: dTex.createView() };
      eng.msaaCache.set(k, r);
    }
    return r;
  }

  function getAOForSize(w, h) {
    const k = w + 'x' + h;
    let r = eng.aoCache.get(k);
    if (!r) {
      const dev = eng.device;
      const zTex = dev.createTexture({ size: [w, h], format: 'r32float', usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.TEXTURE_BINDING });
      const aoTex = dev.createTexture({ size: [w, h], format: 'rgba16float', usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.TEXTURE_BINDING });
      const ao2Tex = dev.createTexture({ size: [w, h], format: 'rgba8unorm', usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.TEXTURE_BINDING });
      const samp = dev.createSampler({ minFilter: 'linear', magFilter: 'linear' });
      r = {
        w, h,
        zTex, zView: zTex.createView(),
        aoTex, aoView: aoTex.createView(),
        ao2Tex, ao2View: ao2Tex.createView(),
        aoInBG: dev.createBindGroup({ layout: eng.aoInBGL, entries: [{ binding: 0, resource: zTex.createView() }] }),
        blurInBG: dev.createBindGroup({ layout: eng.blurInBGL, entries: [{ binding: 0, resource: aoTex.createView() }, { binding: 1, resource: zTex.createView() }] }),
        tubeAOBG: dev.createBindGroup({ layout: eng.tubeAOBGL, entries: [{ binding: 0, resource: ao2Tex.createView() }, { binding: 1, resource: samp }] }),
      };
      eng.aoCache.set(k, r);
    }
    return r;
  }

  function destroyEntryGpu(e) {
    if (!e) return;
    if (e.faceBuf) { e.faceBuf.destroy(); e.faceBuf = null; }
    if (e.edgeBuf) { e.edgeBuf.destroy(); e.edgeBuf = null; }
    if (e.segBuf) { e.segBuf.destroy(); e.segBuf = null; }
    if (e.palBuf) { e.palBuf.destroy(); e.palBuf = null; }
    if (e.stateBuf) { e.stateBuf.destroy(); e.stateBuf = null; }
    e.faceBG = null; e.edgeBG = null; e.segBG = null;
    e.bundleRib = null; e.bundleTubeZ = null; e.bundleTube = null;
  }

  function release(renderer) {
    if (!renderer) return;
    const e = eng.entries.get(renderer);
    if (e) {
      destroyEntryGpu(e);
      eng.entries.delete(renderer);
    }
    eng.activeSpin.delete(renderer);
    eng.pendingQueue.delete(renderer);
    if (eng.activeSpin.size === 0 && eng.gpuOverlayCv && eng.gpuOverlayCv.style.display !== 'none') {
      eng.gpuOverlayCv.style.display = 'none';
    }
  }

  function getEntry(renderer) {
    let e = eng.entries.get(renderer);
    if (!e) {
      e = {
        slotIdx: -1,
        kind: 'fill', // 'fill' | 'tube'
        sig: '',
        sigBody: '',
        tubeKey: '',
        fillCount: 0, edgeCount: 0, segCount: 0,
        rad: 10, scale: 1, zMin: -10, zMax: 10,
        cen: null, hull: null,
        capW: 0, capH: 0, capCentre: null, capHalf: 10,
        hasContacts: false,
        tubeCentre: null, tubeRange: null, tubeDensity: 0.16,
        palCount: 0, palKey: '',
        stateArr: null, stateLen: 0, stateStamp: '',
        faceBuf: null, faceCapBytes: 0,
        edgeBuf: null, edgeCapBytes: 0,
        segBuf: null, segCapBytes: 0,
        palBuf: null, palCapBytes: 0,
        stateBuf: null, stateCapBytes: 0,
        faceBG: null, edgeBG: null, segBG: null,
        bundleRib: null, bundleTubeZ: null, bundleTube: null,
        frame: null,
      };
      eng.entries.set(renderer, e);
    }
    return e;
  }

  function ensureTubePipes() {
    if (eng.tubeZPipe || !eng.device) return;
    const dev = eng.device;
    const fmt = eng.format;
    const tubeMod = dev.createShaderModule({ code: WGSL_TUBE });
    const aoMod = dev.createShaderModule({ code: WGSL_AO });
    const blurMod = dev.createShaderModule({ code: WGSL_BLUR });
    const tubeLayout = dev.createPipelineLayout({ bindGroupLayouts: [eng.uboBGL, eng.tubeStorBGL, eng.tubeAOBGL] });
    eng.tubeZPipe = dev.createRenderPipeline({
      layout: dev.createPipelineLayout({ bindGroupLayouts: [eng.uboBGL, eng.tubeStorBGL] }),
      vertex: { module: tubeMod, entryPoint: 'vs_tube_fill' },
      fragment: { module: tubeMod, entryPoint: 'fs_tube_z', targets: [{ format: 'r32float' }] },
      primitive: { topology: 'triangle-list', cullMode: 'none' },
      depthStencil: { format: 'depth24plus', depthWriteEnabled: true, depthCompare: 'less' },
    });
    eng.tubeSkirtPipe = dev.createRenderPipeline({
      layout: tubeLayout,
      vertex: { module: tubeMod, entryPoint: 'vs_tube_skirt' },
      fragment: { module: tubeMod, entryPoint: 'fs_tube_skirt', targets: [{ format: fmt }] },
      primitive: { topology: 'triangle-list', cullMode: 'none' },
      depthStencil: { format: 'depth24plus', depthWriteEnabled: true, depthCompare: 'less-equal' },
    });
    eng.tubeFillPipe = dev.createRenderPipeline({
      layout: tubeLayout,
      vertex: { module: tubeMod, entryPoint: 'vs_tube_fill' },
      fragment: { module: tubeMod, entryPoint: 'fs_tube_fill', targets: [{ format: fmt }] },
      primitive: { topology: 'triangle-list', cullMode: 'none' },
      depthStencil: { format: 'depth24plus', depthWriteEnabled: true, depthCompare: 'less-equal' },
    });
    eng.aoPipe = dev.createRenderPipeline({
      layout: dev.createPipelineLayout({ bindGroupLayouts: [eng.uboBGL, eng.aoInBGL] }),
      vertex: { module: aoMod, entryPoint: 'vs_quad' },
      fragment: { module: aoMod, entryPoint: 'fs_ao', targets: [{ format: 'rgba16float' }] },
      primitive: { topology: 'triangle-list' },
    });
    eng.blurPipe = dev.createRenderPipeline({
      layout: dev.createPipelineLayout({ bindGroupLayouts: [eng.uboBGL, eng.blurInBGL] }),
      vertex: { module: blurMod, entryPoint: 'vs_quad' },
      fragment: { module: blurMod, entryPoint: 'fs_blur', targets: [{ format: 'rgba8unorm' }] },
      primitive: { topology: 'triangle-list' },
    });
  }

  function uploadStorage(dev, oldBuf, oldCap, data) {
    const need = Math.max(16, (data.byteLength + 15) & ~15);
    let buf = oldBuf;
    let cap = oldCap;
    let recreated = false;
    if (!buf || cap < need) {
      if (buf) buf.destroy();
      const mapInit = data.byteLength > 0 && (data.byteLength & 3) === 0;
      buf = dev.createBuffer({
        size: need,
        usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST,
        mappedAtCreation: mapInit,
      });
      cap = need;
      recreated = true;
      if (mapInit) {
        const dst = buf.getMappedRange(0, data.byteLength);
        if (data instanceof Float32Array) {
          new Float32Array(dst).set(data);
        } else {
          new Uint8Array(dst).set(new Uint8Array(data.buffer, data.byteOffset, data.byteLength));
        }
        buf.unmap();
        return { buf, cap, recreated };
      }
    }
    if (data.byteLength > 0) {
      const alignedLen = (data.byteLength + 3) & ~3;
      if (alignedLen === data.byteLength) {
        dev.queue.writeBuffer(buf, 0, data);
      } else {
        const tmp = new Uint8Array(alignedLen);
        tmp.set(new Uint8Array(data.buffer, data.byteOffset, data.byteLength));
        dev.queue.writeBuffer(buf, 0, tmp);
      }
    }
    return { buf, cap, recreated };
  }

  function rebuildEntryBindGroups(e) {
    const dev = eng.device;
    const pBuf = e.palBuf || eng.dummyPalBuf;
    const sBuf = e.stateBuf || eng.dummyStateBuf;
    if (e.faceBuf) {
      e.faceBG = dev.createBindGroup({
        layout: eng.storBGL,
        entries: [
          { binding: 0, resource: { buffer: e.faceBuf } },
          { binding: 1, resource: { buffer: pBuf } },
          { binding: 2, resource: { buffer: sBuf } },
        ],
      });
    }
    if (e.edgeBuf) {
      e.edgeBG = dev.createBindGroup({
        layout: eng.storBGL,
        entries: [
          { binding: 0, resource: { buffer: e.edgeBuf } },
          { binding: 1, resource: { buffer: pBuf } },
          { binding: 2, resource: { buffer: sBuf } },
        ],
      });
    }
    if (e.segBuf) {
      e.segBG = dev.createBindGroup({
        layout: eng.tubeStorBGL,
        entries: [
          { binding: 0, resource: { buffer: e.segBuf } },
          { binding: 1, resource: { buffer: sBuf } },
        ],
      });
    }
    e.bundleRib = null;
    e.bundleTubeZ = null;
    e.bundleTube = null;
  }

  function installFill(renderer, payload) {
    if (eng.mode === 'unavailable') return false;
    const e = getEntry(renderer);
    e.kind = 'fill';
    e.sig = payload.sig;
    e.sigBody = payload.sigBody;
    e.fillCount = payload.count || 0;
    e.edgeCount = payload.edgeCount || 0;
    e.rad = payload.rad || 10;
    e.scale = payload.scale || 1;
    e.zMin = payload.zMin;
    e.zMax = payload.zMax;
    e.cen = payload.cen || null;
    e.hull = payload.hull || null;
    e.hasContacts = !!payload.hasContacts;
    e.capCentre = payload.capCentre || null;
    e.capHalf = payload.capHalf || 10;
    e.capW = payload.capW || 0;
    e.capH = payload.capH || 0;
    e.palComplete = payload.palComplete !== false;

    if (eng.mode !== 'webgpu') {
      e._pendFill = payload;
      eng.pendingUploads.add(renderer);
      return true;
    }
    const dev = eng.device;
    let needRebind = false;
    if (payload.fill && e.fillCount > 0) {
      const u = uploadStorage(dev, e.faceBuf, e.faceCapBytes, payload.fill);
      e.faceBuf = u.buf; e.faceCapBytes = u.cap;
      needRebind = needRebind || u.recreated || !e.faceBG;
    } else if (e.faceBuf) {
      e.faceBuf.destroy(); e.faceBuf = null; e.faceCapBytes = 0; e.faceBG = null;
    }
    if (payload.ed && e.edgeCount > 0) {
      const u = uploadStorage(dev, e.edgeBuf, e.edgeCapBytes, payload.ed);
      e.edgeBuf = u.buf; e.edgeCapBytes = u.cap;
      needRebind = needRebind || u.recreated || !e.edgeBG;
    } else if (e.edgeBuf) {
      e.edgeBuf.destroy(); e.edgeBuf = null; e.edgeCapBytes = 0; e.edgeBG = null;
    }
    if (needRebind) rebuildEntryBindGroups(e);
    return true;
  }

  function installTube(renderer, payload) {
    if (eng.mode === 'unavailable') return false;
    const e = getEntry(renderer);
    e.kind = 'tube';
    e.tubeKey = payload.key;
    e.segCount = payload.count || 0;
    e.tubeCentre = payload.centre || [0, 0, 0];
    e.tubeRange = payload.range || [-10, 10];
    e.tubeDensity = payload.density || 0.16;
    if (eng.mode !== 'webgpu') {
      e._pendTube = payload;
      eng.pendingUploads.add(renderer);
      return true;
    }
    const dev = eng.device;
    ensureTubePipes();
    if (payload.data && e.segCount > 0) {
      const u = uploadStorage(dev, e.segBuf, e.segCapBytes, payload.data);
      e.segBuf = u.buf; e.segCapBytes = u.cap;
      if (u.recreated || !e.segBG) rebuildEntryBindGroups(e);
    }
    return true;
  }

  function syncPalette(renderer, colors) {
    if (eng.mode === 'unavailable' || !colors || !colors.length) return;
    const e = eng.entries.get(renderer);
    if (!e) return;
    if (eng.mode !== 'webgpu') {
      e._pendPal = colors;
      eng.pendingUploads.add(renderer);
      return;
    }
    const n = colors.length;
    const need = n * 3;
    const u32 = new Uint32Array(need);
    const halves = colors.halves || null;
    const pack = (c) => c ? (((c.r & 255) | ((c.g & 255) << 8) | ((c.b & 255) << 16) | 0xff000000) >>> 0) : 0xffdcdcdc;
    let hash = need >>> 0;
    for (let i = 0; i < n; i++) {
      const pk0 = pack(colors[i]);
      const hv = halves && halves[i];
      const pk1 = (hv && hv.a) ? pack(hv.a) : pk0;
      const pk2 = (hv && hv.b) ? pack(hv.b) : pk0;
      u32[i * 3] = pk0;
      u32[i * 3 + 1] = pk1;
      u32[i * 3 + 2] = pk2;
      hash = (Math.imul(hash, 16777619) ^ pk0 ^ pk1 ^ pk2) >>> 0;
    }
    const key = need + ':' + hash;
    if (e.palKey === key && e.palBuf) return;
    e.palKey = key;
    e.palCount = need;
    const u = uploadStorage(eng.device, e.palBuf, e.palCapBytes, u32);
    e.palBuf = u.buf; e.palCapBytes = u.cap;
    if (u.recreated) rebuildEntryBindGroups(e);
  }

  function syncState(renderer, visData, nRes, stateInfo) {
    if (eng.mode === 'unavailable') return;
    const e = eng.entries.get(renderer);
    if (!e) return;
    if (eng.mode !== 'webgpu') {
      e._pendState = { vis: visData ? new Uint8Array(visData) : null, n: nRes, st: stateInfo };
      eng.pendingUploads.add(renderer);
      return;
    }
    if (!visData || !(nRes > 0)) {
      e.stateLen = 0;
      return;
    }
    const hs = stateInfo && stateInfo.active;
    if (!hs && !stateInfo?.hasFade && !e.stateBuf) {
      e.stateLen = 0;
      return;
    }
    if (!e.stateArr || e.stateArr.length !== nRes) {
      e.stateArr = new Uint32Array(nRes);
    }
    const arr = e.stateArr;
    for (let i = 0; i < nRes; i++) {
      arr[i] = (visData[i * 2] << 8) | visData[i * 2 + 1];
    }
    e.stateLen = nRes;
    const u = uploadStorage(eng.device, e.stateBuf, e.stateCapBytes, arr);
    e.stateBuf = u.buf; e.stateCapBytes = u.cap;
    if (u.recreated) rebuildEntryBindGroups(e);
  }

  function queueDraw(renderer, frameDesc) {
    if (eng.mode === 'unavailable') return false;
    const e = getEntry(renderer);
    e.frame = frameDesc;
    eng.pendingQueue.add(renderer);
    if (eng.mode !== 'webgpu') return true;
    ensureSchedulerHook();
    if (!eng.flushScheduled && (!eng.schedulerHooked || !frameDesc.isSpin)) {
      eng.flushScheduled = true;
      queueMicrotask(flushFrame);
    }
    return true;
  }

  function parseHex3(s, def) {
    if (!s || typeof s !== 'string') return def;
    const m = /^#?([0-9a-f]{6})$/i.exec(s.trim());
    if (!m) return def;
    const n = parseInt(m[1], 16);
    return [(n >> 16) & 255, (n >> 8) & 255, n & 255];
  }

  function writeSlotUbo(e, i, f, vx, vyTop, cw, ch, aoRes) {
    const uArr = eng.uboArr;
    const b = i * UBO_FLOATS;
    const R = f.rot;
    // mat3 columns padded to vec4 (rot0.w carries aoSelfBias)
    uArr[b + 0] = R[0][0]; uArr[b + 1] = R[1][0]; uArr[b + 2] = R[2][0]; uArr[b + 3] = f.aoSelfBias || 1.65;
    uArr[b + 4] = R[0][1]; uArr[b + 5] = R[1][1]; uArr[b + 6] = R[2][1]; uArr[b + 7] = 0;
    uArr[b + 8] = R[0][2]; uArr[b + 9] = R[1][2]; uArr[b + 10] = R[2][2]; uArr[b + 11] = 0;

    const sh = f.shift;
    uArr[b + 12] = sh[0]; uArr[b + 13] = sh[1]; uArr[b + 14] = sh[2]; uArr[b + 15] = 0;
    uArr[b + 16] = cw; uArr[b + 17] = ch; uArr[b + 18] = f.scaleDev; uArr[b + 19] = f.fl;
    uArr[b + 20] = f.zMin; uArr[b + 21] = f.zMax; uArr[b + 22] = f.shadeMin; uArr[b + 23] = f.shadeMax;

    const p = f.prm;
    const K = (typeof window !== 'undefined' && window.py2dmolCartoon && window.py2dmolCartoon.PENCIL) || { STRENGTH: 0.54 };
    const pencilVal = Math.max(0, Math.min(1, p.pencil || 0)) * (K.STRENGTH || 0.54);
    uArr[b + 24] = p.shadeAmt; uArr[b + 25] = p.hiGain; uArr[b + 26] = p.knee; uArr[b + 27] = pencilVal;
    uArr[b + 28] = f.paper[0]; uArr[b + 29] = f.paper[1]; uArr[b + 30] = f.paper[2]; uArr[b + 31] = p.innerShade;
    uArr[b + 32] = p.tintK0; uArr[b + 33] = p.tintK1; uArr[b + 34] = p.stickKnee; uArr[b + 35] = p.depthFloor;
    uArr[b + 36] = p.cel; uArr[b + 37] = p.exact ? 1 : 0; uArr[b + 38] = p.flatCull ? 1 : 0; uArr[b + 39] = f.persp ? 1 : 0;
    uArr[b + 40] = f.showRibbon ? 1 : 0; uArr[b + 41] = f.showSticks ? 1 : 0;
    uArr[b + 42] = p.ink ? p.inkWidth * f.dpr : 0; uArr[b + 43] = e.palCount;

    uArr[b + 44] = p.inkWidth * f.dpr; uArr[b + 45] = p.inkBias; uArr[b + 46] = p.biasMax; uArr[b + 47] = p.handoff;
    uArr[b + 48] = p.outlineTint || 0; uArr[b + 49] = f.inkBase; uArr[b + 50] = f.inkFloor; uArr[b + 51] = p.ink ? 1 : 0;
    uArr[b + 52] = f.clipNear; uArr[b + 53] = f.clipFar; uArr[b + 54] = f.clipFade; uArr[b + 55] = f.clipActive ? 1 : 0;
    uArr[b + 56] = vx; uArr[b + 57] = vyTop; uArr[b + 58] = f.dpr; uArr[b + 59] = f.clearAlpha;

    const bg = f.bgRgb || f.paper;
    uArr[b + 60] = bg[0]; uArr[b + 61] = bg[1]; uArr[b + 62] = bg[2]; uArr[b + 63] = f.stateOn ? 1 : 0;
    const hv = f.hoverTint, sv = f.selectTint, dv = f.dimTint;
    uArr[b + 64] = hv[0]; uArr[b + 65] = hv[1]; uArr[b + 66] = hv[2]; uArr[b + 67] = hv[3];
    uArr[b + 68] = sv[0]; uArr[b + 69] = sv[1]; uArr[b + 70] = sv[2]; uArr[b + 71] = sv[3];
    uArr[b + 72] = dv[0]; uArr[b + 73] = dv[1]; uArr[b + 74] = dv[2]; uArr[b + 75] = dv[3];

    uArr[b + 93] = 0; uArr[b + 94] = (e.stateBuf && e.stateLen > 0) ? 1 : 0; uArr[b + 95] = 0.7;
    if (e.kind === 'tube') {
      uArr[b + 76] = f.growPx || 0; uArr[b + 77] = f.pushZ || 0.002; uArr[b + 78] = f.skirtZ || 1.0; uArr[b + 79] = f.capZ || 0.0;
      uArr[b + 80] = f.endCaps ? 1 : 0; uArr[b + 81] = f.ratio || f.dpr; uArr[b + 82] = f.depthCue ? 1 : 0; uArr[b + 83] = aoRes ? 1 : 0;
      if (aoRes) {
        uArr[b + 84] = aoRes.w; uArr[b + 85] = aoRes.h; uArr[b + 86] = f.aoStrength || 0.5; uArr[b + 87] = e.tubeDensity || 0.16;
        uArr[b + 88] = f.aoIntensity || 0.95; uArr[b + 89] = f.aoRadius || 12.0; uArr[b + 90] = f.aoMaxW || 16.0;
        uArr[b + 91] = Math.max(0, (cw - 0.5) / aoRes.w); uArr[b + 92] = Math.max(0, (ch - 0.5) / aoRes.h);
      } else {
        uArr[b + 84] = cw; uArr[b + 85] = ch; uArr[b + 86] = 0; uArr[b + 87] = 0;
        uArr[b + 91] = 1; uArr[b + 92] = 1;
      }
      uArr[b + 93] = 0; uArr[b + 94] = (e.stateBuf && e.stateLen > 0) ? 1 : 0; uArr[b + 95] = 0.7;
    }
  }

  function ensureBundles(e, slotIdx, cw, ch) {
    const dev = eng.device;
    if (e.slotIdx !== slotIdx) {
      e.slotIdx = slotIdx;
      e.bundleRib = null;
      e.bundleTubeZ = null;
      e.bundleTube = null;
    }
    if (e.kind === 'fill') {
      if (!e.bundleRib && e.faceBG && e.fillCount > 0) {
        const er = dev.createRenderBundleEncoder({ colorFormats: [eng.format], depthStencilFormat: 'depth24plus' });
        er.setPipeline(eng.bgPipe);
        er.setBindGroup(0, eng.uboBindGroups[slotIdx]);
        er.draw(6);
        er.setPipeline(eng.ribPipe);
        er.setBindGroup(0, eng.uboBindGroups[slotIdx]);
        er.setBindGroup(1, eng.paperGpuBG);
        er.setBindGroup(2, e.faceBG);
        er.draw(6, e.fillCount);
        if (e.edgeBG && e.edgeCount > 0) {
          er.setPipeline(eng.inkPipe);
          er.setBindGroup(0, eng.uboBindGroups[slotIdx]);
          er.setBindGroup(1, eng.paperGpuBG);
          er.setBindGroup(2, e.edgeBG);
          er.draw(6, e.edgeCount);
        }
        e.bundleRib = er.finish();
      }
    } else if (e.kind === 'tube' && e.segBG && e.segCount > 0) {
      const aoRes = getAOForSize(cw, ch);
      const szChanged = e._aoW !== cw || e._aoH !== ch;
      if (!e.bundleTubeZ || szChanged) {
        e._aoW = cw; e._aoH = ch;
        const ez = dev.createRenderBundleEncoder({ colorFormats: ['r32float'], depthStencilFormat: 'depth24plus' });
        ez.setPipeline(eng.tubeZPipe);
        ez.setBindGroup(0, eng.uboBindGroups[slotIdx]);
        ez.setBindGroup(1, e.segBG);
        ez.draw(6, e.segCount);
        e.bundleTubeZ = ez.finish();

        const ec = dev.createRenderBundleEncoder({ colorFormats: [eng.format], depthStencilFormat: 'depth24plus' });
        ec.setPipeline(eng.bgPipe);
        ec.setBindGroup(0, eng.uboBindGroups[slotIdx]);
        ec.draw(6);
        if ((e.frame?.growPx || 0) > 0) {
          ec.setPipeline(eng.tubeSkirtPipe);
          ec.setBindGroup(0, eng.uboBindGroups[slotIdx]);
          ec.setBindGroup(1, e.segBG);
          ec.setBindGroup(2, aoRes.tubeAOBG);
          ec.draw(6, e.segCount);
        }
        ec.setPipeline(eng.tubeFillPipe);
        ec.setBindGroup(0, eng.uboBindGroups[slotIdx]);
        ec.setBindGroup(1, e.segBG);
        ec.setBindGroup(2, aoRes.tubeAOBG);
        ec.draw(6, e.segCount);
        e.bundleTube = ec.finish();
      }
    }
  }

  function flushFrame() {
    eng.flushScheduled = false;
    if (eng.mode !== 'webgpu') return;
    const queued = Array.from(eng.pendingQueue);
    eng.pendingQueue.clear();
    if (!queued.length && eng.activeSpin.size === 0) return;

    const dpr = window.devicePixelRatio || 1;
    const winW = window.innerWidth || 1280;
    const winH = window.innerHeight || 900;
    const wantW = Math.max(1, Math.round(winW * dpr));
    const wantH = Math.max(1, Math.round(winH * dpr));
    if (eng.gpuOverlayCv.width !== wantW || eng.gpuOverlayCv.height !== wantH) {
      eng.gpuOverlayCv.width = wantW;
      eng.gpuOverlayCv.height = wantH;
    }

    const staticItems = [];
    const spinItems = [];
    const seenSpin = new Set();
    for (const r of queued) {
      if (!r || r._disposed || !r.canvas || !r.canvas.isConnected) {
        eng.activeSpin.delete(r);
        continue;
      }
      const e = eng.entries.get(r);
      if (!e || !e.frame) continue;
      const f = e.frame;
      if (f.isSpin) {
        eng.activeSpin.add(r);
        seenSpin.add(r);
        spinItems.push({ r, e, f });
      } else {
        eng.activeSpin.delete(r);
        staticItems.push({ r, e, f });
      }
    }

    // Re-prune activeSpin and preserve any non-queued spinning viewers on overlay clear
    for (const r of Array.from(eng.activeSpin)) {
      if (!r || r._disposed || !r.canvas || !r.canvas.isConnected || !r.autoRotate) {
        eng.activeSpin.delete(r);
        continue;
      }
      if (!seenSpin.has(r) && spinItems.length > 0) {
        const e = eng.entries.get(r);
        if (e && e.frame) spinItems.push({ r, e, f: e.frame });
      }
    }

    const totalNeed = staticItems.length + spinItems.length;
    if (!totalNeed) {
      if (eng.activeSpin.size === 0 && eng.gpuOverlayCv.style.display !== 'none') {
        eng.gpuOverlayCv.style.display = 'none';
      }
      return;
    }

    ensureUbo(totalNeed);
    const dev = eng.device;
    let slotCursor = 0;

    // 1. Static renders -> 4x MSAA (fill) / 1x (tube) -> gpuStaticCv -> drawImage to viewer canvas
    for (const item of staticItems) {
      const { r, e, f } = item;
      const i = slotCursor++;
      const cw = Math.max(1, f.w);
      const ch = Math.max(1, f.h);
      const aoRes = (e.kind === 'tube' && f.useAO) ? getAOForSize(cw, ch) : null;
      writeSlotUbo(e, i, f, 0, 0, cw, ch, aoRes);
      dev.queue.writeBuffer(eng.uboBuf, i * UBO_STRIDE, eng.uboArr, i * UBO_FLOATS, UBO_FLOATS);

      if (eng.gpuStaticCv.width !== cw || eng.gpuStaticCv.height !== ch) {
        eng.gpuStaticCv.width = cw;
        eng.gpuStaticCv.height = ch;
      }
      const encS = dev.createCommandEncoder();
      const bg = f.bgRgb || f.paper || [255, 255, 255];
      const clearVal = { r: bg[0] / 255, g: bg[1] / 255, b: bg[2] / 255, a: f.clearAlpha };

      if (e.kind === 'tube' && e.segBG && e.segCount > 0) {
        const dView = getStaticDepth(cw, ch);
        const aoR = getAOForSize(cw, ch);
        if (f.useAO) {
          ensureBundles(e, i, cw, ch);
          const pZ = encS.beginRenderPass({
            colorAttachments: [{ view: aoR.zView, clearValue: { r: -1e9, g: 0, b: 0, a: 1 }, loadOp: 'clear', storeOp: 'store' }],
            depthStencilAttachment: { view: dView, depthClearValue: 1.0, depthLoadOp: 'clear', depthStoreOp: 'store' },
          });
          pZ.executeBundles([e.bundleTubeZ]); pZ.end();
          const pAO = encS.beginRenderPass({ colorAttachments: [{ view: aoR.aoView, clearValue: { r: 1, g: 1, b: 0, a: 1 }, loadOp: 'clear', storeOp: 'store' }] });
          pAO.setPipeline(eng.aoPipe); pAO.setBindGroup(0, eng.uboBindGroups[i]); pAO.setBindGroup(1, aoR.aoInBG); pAO.draw(3); pAO.end();
          const pBl = encS.beginRenderPass({ colorAttachments: [{ view: aoR.ao2View, clearValue: { r: 1, g: 1, b: 0, a: 1 }, loadOp: 'clear', storeOp: 'store' }] });
          pBl.setPipeline(eng.blurPipe); pBl.setBindGroup(0, eng.uboBindGroups[i]); pBl.setBindGroup(1, aoR.blurInBG); pBl.draw(3); pBl.end();
        }
        const pT = encS.beginRenderPass({
          colorAttachments: [{ view: eng.gpuStaticCtx.getCurrentTexture().createView(), clearValue: clearVal, loadOp: 'clear', storeOp: 'store' }],
          depthStencilAttachment: { view: dView, depthClearValue: 1.0, depthLoadOp: 'clear', depthStoreOp: 'discard' },
        });
        if ((f.growPx || 0) > 0) {
          pT.setPipeline(eng.tubeSkirtPipe); pT.setBindGroup(0, eng.uboBindGroups[i]); pT.setBindGroup(1, e.segBG); pT.setBindGroup(2, aoR.tubeAOBG); pT.draw(6, e.segCount);
        }
        pT.setPipeline(eng.tubeFillPipe); pT.setBindGroup(0, eng.uboBindGroups[i]); pT.setBindGroup(1, e.segBG); pT.setBindGroup(2, aoR.tubeAOBG); pT.draw(6, e.segCount);
        pT.end();
      } else if (e.faceBG && e.fillCount > 0) {
        const ms = getMsaaForSize(cw, ch);
        const pR = encS.beginRenderPass({
          colorAttachments: [{ view: ms.cView, resolveTarget: eng.gpuStaticCtx.getCurrentTexture().createView(), clearValue: clearVal, loadOp: 'clear', storeOp: 'store' }],
          depthStencilAttachment: { view: ms.dView, depthClearValue: 1.0, depthLoadOp: 'clear', depthStoreOp: 'discard' },
        });
        pR.setPipeline(eng.ribPipeMsaa);
        pR.setBindGroup(0, eng.uboBindGroups[i]);
        pR.setBindGroup(1, eng.paperGpuBG);
        pR.setBindGroup(2, e.faceBG);
        pR.draw(6, e.fillCount);
        if (e.edgeBG && e.edgeCount > 0) {
          pR.setPipeline(eng.inkPipeMsaa);
          pR.setBindGroup(0, eng.uboBindGroups[i]);
          pR.setBindGroup(1, eng.paperGpuBG);
          pR.setBindGroup(2, e.edgeBG);
          pR.draw(6, e.edgeCount);
        }
        pR.end();
      }
      dev.queue.submit([encS.finish()]);
      const ctx2 = r.ctx || r.canvas.getContext('2d');
      if (ctx2) {
        ctx2.save();
        ctx2.setTransform(1, 0, 0, 1, 0, 0);
        ctx2.clearRect(0, 0, cw, ch);
        ctx2.drawImage(eng.gpuStaticCv, 0, 0, cw, ch);
        ctx2.restore();
      }
      r.canvas._wgpuOverlayClean = false;
    }

    // 2. Spinning viewers -> single ViewportOverlay swapchain + GPURenderBundle
    if (spinItems.length > 0) {
      if (!eng.gpuOverlayCv.isConnected && document.body) {
        document.body.appendChild(eng.gpuOverlayCv);
      }
      if (eng.gpuOverlayCv.style.display === 'none') {
        eng.gpuOverlayCv.style.display = 'block';
      }
      const sch = window.py2dmolScheduler;
      const rects = spinItems.map((it) => (sch && sch.peekTickRect && sch.peekTickRect(it.r)) || it.r.canvas.getBoundingClientRect());
      const ribSpin = [];
      const tubeSpin = [];
      const uStart = slotCursor;

      for (let k = 0; k < spinItems.length; k++) {
        const { r, e, f } = spinItems[k];
        const rect = rects[k];
        if (!rect || rect.bottom <= 0 || rect.top >= winH || rect.right <= 0 || rect.left >= winW) continue;
        const vx = Math.round(rect.left * dpr);
        const vyTop = Math.round(rect.top * dpr);
        const vw = Math.max(1, Math.round(rect.width * dpr));
        const vh = Math.max(1, Math.round(rect.height * dpr));
        const sx = Math.max(0, vx);
        const sy = Math.max(0, vyTop);
        const sx1 = Math.min(wantW, vx + vw);
        const sy1 = Math.min(wantH, vyTop + vh);
        if (sx1 <= sx || sy1 <= sy) continue;

        const i = slotCursor++;
        const cw = vw;
        const ch = vh;
        const aoRes = (e.kind === 'tube' && f.useAO) ? getAOForSize(cw, ch) : null;
        ensureBundles(e, i, cw, ch);
        writeSlotUbo(e, i, f, vx, vyTop, cw, ch, aoRes);

        if (!r.canvas._wgpuOverlayClean) {
          const ctx2 = r.ctx || r.canvas.getContext('2d');
          if (ctx2) {
            ctx2.save();
            ctx2.setTransform(1, 0, 0, 1, 0, 0);
            ctx2.clearRect(0, 0, r.canvas.width, r.canvas.height);
            ctx2.restore();
          }
          r.canvas._wgpuOverlayClean = true;
        }

        const item = { r, e, f, i, vx, vyTop, vw, vh, sx, sy, sw: sx1 - sx, sh: sy1 - sy, cw, ch };
        if (e.kind === 'tube') tubeSpin.push(item);
        else ribSpin.push(item);
      }

      if (slotCursor > uStart) {
        dev.queue.writeBuffer(
          eng.uboBuf,
          uStart * UBO_STRIDE,
          eng.uboArr,
          uStart * UBO_FLOATS,
          (slotCursor - uStart) * UBO_FLOATS
        );
        const enc = dev.createCommandEncoder();
        const ovColor = eng.gpuOverlayCtx.getCurrentTexture().createView();
        const ovDepth = ensureOverlayDepth(wantW, wantH);
        let firstPass = true;

        if (ribSpin.length > 0) {
          const pass = enc.beginRenderPass({
            colorAttachments: [{ view: ovColor, clearValue: { r: 0, g: 0, b: 0, a: 0 }, loadOp: 'clear', storeOp: 'store' }],
            depthStencilAttachment: { view: ovDepth, depthClearValue: 1.0, depthLoadOp: 'clear', depthStoreOp: 'store' },
          });
          firstPass = false;
          for (const it of ribSpin) {
            if (!it.e.bundleRib) continue;
            pass.setViewport(it.vx, it.vyTop, it.vw, it.vh, 0, 1);
            pass.setScissorRect(it.sx, it.sy, it.sw, it.sh);
            pass.executeBundles([it.e.bundleRib]);
          }
          pass.end();
        }

        for (const it of tubeSpin) {
          if (!it.e.bundleTube) continue;
          if (it.f.useAO) {
            const aoR = getAOForSize(it.cw, it.ch);
            const dOff = getStaticDepth(it.cw, it.ch);
            const pZ = enc.beginRenderPass({
              colorAttachments: [{ view: aoR.zView, clearValue: { r: -1e9, g: 0, b: 0, a: 1 }, loadOp: 'clear', storeOp: 'store' }],
              depthStencilAttachment: { view: dOff, depthClearValue: 1.0, depthLoadOp: 'clear', depthStoreOp: 'store' },
            });
            pZ.executeBundles([it.e.bundleTubeZ]); pZ.end();
            const pAO = enc.beginRenderPass({ colorAttachments: [{ view: aoR.aoView, clearValue: { r: 1, g: 1, b: 0, a: 1 }, loadOp: 'clear', storeOp: 'store' }] });
            pAO.setPipeline(eng.aoPipe); pAO.setBindGroup(0, eng.uboBindGroups[it.i]); pAO.setBindGroup(1, aoR.aoInBG); pAO.draw(3); pAO.end();
            const pBl = enc.beginRenderPass({ colorAttachments: [{ view: aoR.ao2View, clearValue: { r: 1, g: 1, b: 0, a: 1 }, loadOp: 'clear', storeOp: 'store' }] });
            pBl.setPipeline(eng.blurPipe); pBl.setBindGroup(0, eng.uboBindGroups[it.i]); pBl.setBindGroup(1, aoR.blurInBG); pBl.draw(3); pBl.end();
          }
          const pass = enc.beginRenderPass({
            colorAttachments: [{ view: ovColor, clearValue: { r: 0, g: 0, b: 0, a: 0 }, loadOp: firstPass ? 'clear' : 'load', storeOp: 'store' }],
            depthStencilAttachment: { view: ovDepth, depthClearValue: 1.0, depthLoadOp: firstPass ? 'clear' : 'load', depthStoreOp: 'store' },
          });
          firstPass = false;
          pass.setViewport(it.vx, it.vyTop, it.vw, it.vh, 0, 1);
          pass.setScissorRect(it.sx, it.sy, it.sw, it.sh);
          pass.executeBundles([it.e.bundleTube]);
          pass.end();
        }
        dev.queue.submit([enc.finish()]);
      }
    } else if (eng.activeSpin.size === 0 && eng.gpuOverlayCv && eng.gpuOverlayCv.style.display !== 'none') {
      eng.gpuOverlayCv.style.display = 'none';
    }
  }

  function configureBackend(mode) {
    if (mode === 'webgpu') {
      enabled = true;
      init();
    } else if (mode === 'webgl2' || mode === 'auto' || mode === 'off') {
      enabled = false;
    }
    return eng.mode;
  }

  if (enabled) {
    init();
  }

  window.py2dmolCartoonWGPU = {
    configure: configureBackend,
    wants,
    isActiveFor,
    isEnabled: () => enabled,
    mode: () => eng.mode,
    init,
    getEntry,
    installFill,
    installTube,
    syncPalette,
    syncState,
    queueDraw,
    flush: flushFrame,
    release,
    stats: () => ({
      mode: eng.mode,
      enabled,
      activeSpin: eng.activeSpin.size,
      pending: eng.pendingQueue.size,
    }),
  };
})();
