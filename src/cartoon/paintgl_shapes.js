// ============================================================================
// src/cartoon/paintgl_shapes.js
// ------------------------------
// AI Context: WEBGL2 3D PRIMITIVES PAINTER (ARROWS, CYLINDERS, ELLIPSOIDS)
// - Publishes window.py2dmolLayerShapes used by cartoon/paintgl_layers.js inside
//   the shared scene FBO and WebGL2 context.
// - Tessellates arrows, solid/dashed cylinders, and scaled/rotated ellipsoids
//   on CPU once per geomVersion, plus clean great-circle wireframes for
//   inertia/pocket ellipsoids, honoring Z-slab and model-space clip planes.
// ============================================================================
(function () {
'use strict';

if (typeof window === 'undefined') return;

const SHAPE_VS = `#version 300 es
precision highp float;
in vec3 aPos;
in vec3 aNorm;
in vec4 aCol;

uniform mat3 uRot;
uniform vec3 uShift;
uniform vec2 uSize;
uniform vec2 uZRange;
uniform float uScale;
uniform float uPersp;
uniform float uFL;

out vec3 vNorm;
out vec4 vCol;
out float vZv;

void main() {
  vec3 v = uRot * (aPos + uShift);
  float pe = uPersp > 0.5 ? uFL / max(0.1, uFL - v.z) : 1.0;
  vec2 ndc = vec2(2.0 * v.x * uScale * pe / max(1.0, uSize.x), 2.0 * v.y * uScale * pe / max(1.0, uSize.y));
  float t01 = (v.z - uZRange.x) / max(1e-6, uZRange.y - uZRange.x);
  gl_Position = vec4(ndc, 1.0 - 2.0 * t01, 1.0);
  vNorm = normalize(uRot * aNorm);
  vCol = aCol;
  vZv = v.z;
}
`;

function _buildShapeFS(clipGlsl) {
    return `#version 300 es
precision highp float;
precision highp int;
${clipGlsl}

in vec3 vNorm;
in vec4 vCol;
in float vZv;

uniform int uStyle;
uniform float uOpacity;
uniform float uWire;

out vec4 fragColor;

void main() {
  if (clipped(vZv, 1.0)) discard;
  vec3 baseCol = vCol.rgb;
  float alpha = vCol.a * uOpacity;
  if (alpha <= 0.004) discard;
  if (uWire > 0.5 || uStyle == 1) {
    fragColor = vec4(baseCol * alpha, alpha);
    return;
  }
  vec3 n = normalize(vNorm);
  if (!gl_FrontFacing) n = -n;
  vec3 litDir = normalize(vec3(-0.35, 0.55, 0.75));
  float ndl = max(0.0, dot(n, litDir));
  float wrap = 0.50 + 0.50 * ndl;
  float spec = pow(max(0.0, reflect(-litDir, n).z), 20.0) * 0.24;
  vec3 col = baseCol * wrap + vec3(spec);
  if (uStyle == 2) {
    float ndv = clamp(abs(n.z), 0.0, 1.0);
    float fres = 0.16 + 0.84 * pow(1.0 - ndv, 2.2);
    alpha = clamp(alpha * fres, 0.06, 0.96);
    col = mix(col, col * 1.15 + vec3(0.10), fres * 0.45);
  }
  fragColor = vec4(col * alpha, alpha);
}
`;
}

let cachedGl = null;
let progShape = null;
let shapeFailed = false;
let shapeLocs = null;
const shapeGlMap = new Map();

function _aux() {
    return (typeof window !== 'undefined') ? window.py2dmolLayerAux : null;
}

function _ownerKey(renderer, id) {
    const aux = _aux();
    return (aux && typeof aux.ownerKey === 'function') ? aux.ownerKey(renderer, id) : `shape:${id || 'default'}`;
}

function _orthoBasis(ux, uy, uz) {
    const ax = Math.abs(ux) < 0.85 ? 1 : 0;
    const ay = Math.abs(ux) < 0.85 ? 0 : 1;
    let vx = uy * 0 - uz * ay, vy = uz * ax - ux * 0, vz = ux * ay - uy * ax;
    const vl = Math.hypot(vx, vy, vz) || 1;
    vx /= vl; vy /= vl; vz /= vl;
    const wx = uy * vz - uz * vy, wy = uz * vx - ux * vz, wz = ux * vy - uy * vx;
    return [[vx, vy, vz], [wx, wy, wz]];
}

function _makeMeshSink() {
    const pos = [], norm = [], col = [], idx = [];
    const wPos = [], wCol = [], wIdx = [];
    const pushV = (x, y, z, nx, ny, nz, rgba) => {
        const vi = (pos.length / 3) | 0;
        pos.push(x, y, z);
        norm.push(nx, ny, nz);
        col.push(rgba[0], rgba[1], rgba[2], rgba[3]);
        return vi;
    };
    const addFrustum = (ax, ay, az, bx, by, bz, r0, r1, cap0, cap1, rgba, segs) => {
        const dx = bx - ax, dy = by - ay, dz = bz - az;
        const len = Math.hypot(dx, dy, dz);
        if (!(len > 1e-6)) return;
        const ux = dx / len, uy = dy / len, uz = dz / len;
        const [b1, b2] = _orthoBasis(ux, uy, uz);
        const slope = (r0 - r1) / len;
        const ring0 = [], ring1 = [];
        for (let k = 0; k <= segs; k++) {
            const ang = (k / segs) * Math.PI * 2;
            const cs = Math.cos(ang), sn = Math.sin(ang);
            const rx = b1[0] * cs + b2[0] * sn;
            const ry = b1[1] * cs + b2[1] * sn;
            const rz = b1[2] * cs + b2[2] * sn;
            let nx = rx + ux * slope, ny = ry + uy * slope, nz = rz + uz * slope;
            const nl = Math.hypot(nx, ny, nz) || 1;
            nx /= nl; ny /= nl; nz /= nl;
            ring0.push(pushV(ax + rx * r0, ay + ry * r0, az + rz * r0, nx, ny, nz, rgba));
            ring1.push(pushV(bx + rx * r1, by + ry * r1, bz + rz * r1, nx, ny, nz, rgba));
        }
        for (let k = 0; k < segs; k++) {
            idx.push(ring0[k], ring0[k + 1], ring1[k], ring0[k + 1], ring1[k + 1], ring1[k]);
        }
        if (cap0 && r0 > 1e-5) {
            const c0 = pushV(ax, ay, az, -ux, -uy, -uz, rgba);
            const cRing = [];
            for (let k = 0; k <= segs; k++) {
                const ang = (k / segs) * Math.PI * 2;
                const cs = Math.cos(ang), sn = Math.sin(ang);
                const rx = b1[0] * cs + b2[0] * sn, ry = b1[1] * cs + b2[1] * sn, rz = b1[2] * cs + b2[2] * sn;
                cRing.push(pushV(ax + rx * r0, ay + ry * r0, az + rz * r0, -ux, -uy, -uz, rgba));
            }
            for (let k = 0; k < segs; k++) idx.push(c0, cRing[k + 1], cRing[k]);
        }
        if (cap1 && r1 > 1e-5) {
            const c1 = pushV(bx, by, bz, ux, uy, uz, rgba);
            const cRing = [];
            for (let k = 0; k <= segs; k++) {
                const ang = (k / segs) * Math.PI * 2;
                const cs = Math.cos(ang), sn = Math.sin(ang);
                const rx = b1[0] * cs + b2[0] * sn, ry = b1[1] * cs + b2[1] * sn, rz = b1[2] * cs + b2[2] * sn;
                cRing.push(pushV(bx + rx * r1, by + ry * r1, bz + rz * r1, ux, uy, uz, rgba));
            }
            for (let k = 0; k < segs; k++) idx.push(c1, cRing[k], cRing[k + 1]);
        }
    };
    const addWireSeg = (ax, ay, az, bx, by, bz, rgba) => {
        const v0 = (wPos.length / 3) | 0;
        wPos.push(ax, ay, az, bx, by, bz);
        wCol.push(rgba[0], rgba[1], rgba[2], rgba[3], rgba[0], rgba[1], rgba[2], rgba[3]);
        wIdx.push(v0, v0 + 1);
    };
    return { pos, norm, col, idx, wPos, wCol, wIdx, pushV, addFrustum, addWireSeg };
}

function _emitArrowOrCylinder(sink, p, layerWire, layerWireOnly) {
    const [ax, ay, az] = p.start;
    const [bx, by, bz] = p.end;
    if (p.kind === 'cylinder') {
        if (layerWire) sink.addWireSeg(ax, ay, az, bx, by, bz, p.rgba);
        if (!layerWireOnly) sink.addFrustum(ax, ay, az, bx, by, bz, p.radius, p.radius, true, true, p.rgba, 10);
        return;
    }
    const dx = bx - ax, dy = by - ay, dz = bz - az;
    const len = Math.hypot(dx, dy, dz);
    if (!(len > 1e-6)) return;
    const hl = Math.min(len * 0.58, p.headLength);
    const neckFrac = Math.max(0.05, (len - hl) / len);
    const nx = ax + dx * neckFrac, ny = ay + dy * neckFrac, nz = az + dz * neckFrac;
    if (layerWire) {
        sink.addWireSeg(ax, ay, az, bx, by, bz, p.rgba);
        const [b1, b2] = _orthoBasis(dx / len, dy / len, dz / len);
        const hr = p.headRadius;
        for (let k = 0; k < 4; k++) {
            const ang = (k / 4) * Math.PI * 2;
            const c = Math.cos(ang), s = Math.sin(ang);
            sink.addWireSeg(
                nx + (b1[0] * c + b2[0] * s) * hr,
                ny + (b1[1] * c + b2[1] * s) * hr,
                nz + (b1[2] * c + b2[2] * s) * hr,
                bx, by, bz, p.rgba
            );
        }
    }
    if (!layerWireOnly) {
        sink.addFrustum(ax, ay, az, nx, ny, nz, p.radius, p.radius, true, true, p.rgba, 12);
        sink.addFrustum(nx, ny, nz, bx, by, bz, p.headRadius, 0.0001, true, false, p.rgba, 12);
    }
}

function _emitDashedSegments(sink, p, layerWire, layerWireOnly) {
    const [ax, ay, az] = p.start;
    const [bx, by, bz] = p.end;
    const dx = bx - ax, dy = by - ay, dz = bz - az;
    const len = Math.hypot(dx, dy, dz);
    if (!(len > 1e-6)) return;
    const stride = p.dashLength + p.gapLength;
    const ux = dx / len, uy = dy / len, uz = dz / len;
    for (let t = 0; t < len - 0.02; t += stride) {
        const t1 = Math.min(len, t + p.dashLength);
        if (t1 - t < 0.04) break;
        if (layerWire) {
            sink.addWireSeg(ax + ux * t, ay + uy * t, az + uz * t, ax + ux * t1, ay + uy * t1, az + uz * t1, p.rgba);
        }
        if (!layerWireOnly) {
            sink.addFrustum(
                ax + ux * t, ay + uy * t, az + uz * t,
                ax + ux * t1, ay + uy * t1, az + uz * t1,
                p.radius, p.radius, true, true, p.rgba, 8
            );
        }
    }
}

function _emitEllipsoid(sink, p, rec) {
    const [cx, cy, cz] = p.center;
    const [rx, ry, rz] = p.radii;
    const m = p.axes || [1, 0, 0, 0, 1, 0, 0, 0, 1];
    const xformP = (lx, ly, lz) => [
        cx + m[0] * (lx * rx) + m[3] * (ly * ry) + m[6] * (lz * rz),
        cy + m[1] * (lx * rx) + m[4] * (ly * ry) + m[7] * (lz * rz),
        cz + m[2] * (lx * rx) + m[5] * (ly * ry) + m[8] * (lz * rz),
    ];
    const xformN = (lx, ly, lz) => {
        const sx = lx / rx, sy = ly / ry, sz = lz / rz;
        const nx = m[0] * sx + m[3] * sy + m[6] * sz;
        const ny = m[1] * sx + m[4] * sy + m[7] * sz;
        const nz = m[2] * sx + m[5] * sy + m[8] * sz;
        const nl = Math.hypot(nx, ny, nz) || 1;
        return [nx / nl, ny / nl, nz / nl];
    };

    const wantWire = !!(p.wireframe || p.style === 'wireframe' || p.style === 'mesh' || rec.style === 'wireframe' || rec.style === 'mesh');
    const wireOnly = (p.style === 'wireframe' || rec.style === 'wireframe');
    if (wantWire) {
        const ringSegs = 28;
        const emitRing = (plane) => {
            const startV = (sink.wPos.length / 3) | 0;
            for (let k = 0; k < ringSegs; k++) {
                const ang = (k / ringSegs) * Math.PI * 2;
                const c = Math.cos(ang), s = Math.sin(ang);
                const q = plane === 0 ? xformP(c, s, 0) : (plane === 1 ? xformP(c, 0, s) : xformP(0, c, s));
                sink.wPos.push(q[0], q[1], q[2]);
                sink.wCol.push(p.rgba[0], p.rgba[1], p.rgba[2], p.rgba[3]);
            }
            for (let k = 0; k < ringSegs; k++) {
                sink.wIdx.push(startV + k, startV + ((k + 1) % ringSegs));
            }
        };
        emitRing(0); emitRing(1); emitRing(2);
        if (wireOnly) return;
    }

    const rings = Math.max(8, p.segments | 0);
    const cols = rings * 2;
    const baseV = (sink.pos.length / 3) | 0;
    for (let r = 0; r <= rings; r++) {
        const theta = (r / rings) * Math.PI;
        const st = Math.sin(theta), ct = Math.cos(theta);
        for (let k = 0; k <= cols; k++) {
            const phi = (k / cols) * Math.PI * 2;
            const lx = st * Math.cos(phi), ly = ct, lz = st * Math.sin(phi);
            const pt = xformP(lx, ly, lz);
            const nm = xformN(lx, ly, lz);
            sink.pushV(pt[0], pt[1], pt[2], nm[0], nm[1], nm[2], p.rgba);
        }
    }
    const stride = cols + 1;
    for (let r = 0; r < rings; r++) {
        for (let k = 0; k < cols; k++) {
            const a = baseV + r * stride + k, b = a + 1, c = a + stride, d = c + 1;
            if (r > 0) sink.idx.push(a, b, c);
            if (r < rings - 1) sink.idx.push(b, d, c);
        }
    }
}

function _buildGeometry(rec) {
    const sink = _makeMeshSink();
    let hasTranslucent = false;
    const layerWire = (rec.style === 'wireframe' || rec.style === 'mesh');
    const layerWireOnly = (rec.style === 'wireframe');
    const prims = rec.primitives;
    for (let i = 0; i < prims.length; i++) {
        const p = prims[i];
        if (p.rgba[3] < 252 || p.style === 'fresnel') hasTranslucent = true;
        if (p.kind === 'arrow' || p.kind === 'cylinder') _emitArrowOrCylinder(sink, p, layerWire, layerWireOnly);
        else if (p.kind === 'dashed') _emitDashedSegments(sink, p, layerWire, layerWireOnly);
        else if (p.kind === 'ellipsoid') _emitEllipsoid(sink, p, rec);
    }

    const vCount = (sink.pos.length / 3) | 0;
    const wvCount = (sink.wPos.length / 3) | 0;
    return {
        positions: new Float32Array(sink.pos),
        normals: new Float32Array(sink.norm),
        colors: new Uint8Array(sink.col),
        indices: vCount < 65535 ? new Uint16Array(sink.idx) : new Uint32Array(sink.idx),
        idxBits: vCount < 65535 ? 16 : 32,
        idxCount: sink.idx.length,
        wirePositions: new Float32Array(sink.wPos),
        wireColors: new Uint8Array(sink.wCol),
        wireIndices: wvCount < 65535 ? new Uint16Array(sink.wIdx) : new Uint32Array(sink.wIdx),
        wireIdxBits: wvCount < 65535 ? 16 : 32,
        wireCount: sink.wIdx.length,
        hasTranslucent,
    };
}

function _deleteRec(gl, g) {
    if (!g || !gl) return;
    try {
        if (g.vao) gl.deleteVertexArray(g.vao);
        if (g.vboPos) gl.deleteBuffer(g.vboPos);
        if (g.vboNorm) gl.deleteBuffer(g.vboNorm);
        if (g.vboCol) gl.deleteBuffer(g.vboCol);
        if (g.ibo) gl.deleteBuffer(g.ibo);
        if (g.wVao) gl.deleteVertexArray(g.wVao);
        if (g.wVboPos) gl.deleteBuffer(g.wVboPos);
        if (g.wVboCol) gl.deleteBuffer(g.wVboCol);
        if (g.wIbo) gl.deleteBuffer(g.wIbo);
    } catch (_) {}
}

function _ensurePrograms(B, gl) {
    cachedGl = gl;
    if (shapeFailed) return false;
    if (!progShape) {
        const res = B.linkProgs([['layersShapes', SHAPE_VS, _buildShapeFS(B.CLIP_GLSL)]], true);
        if (!res || !res.prog) { shapeFailed = true; return false; }
        progShape = res.prog;
        const aux = _aux();
        shapeLocs = aux.getCommonFrameLocs(gl, progShape, ['uShift', 'uStyle', 'uOpacity', 'uWire'], ['aPos', 'aNorm', 'aCol']);
    }
    return !!progShape;
}

function _syncShapeGl(gl, renderer, rec) {
    const k = _ownerKey(renderer, rec.id);
    let g = shapeGlMap.get(k);
    if (g && g.geomVersion === rec.geomVersion) return g;
    if (g) _deleteRec(gl, g);
    const aux = _aux();
    const geom = _buildGeometry(rec);
    g = {
        key: k,
        owner: renderer,
        geomVersion: rec.geomVersion,
        hasTranslucent: geom.hasTranslucent,
        idxCount: geom.idxCount,
        idxType: geom.idxBits === 32 ? gl.UNSIGNED_INT : gl.UNSIGNED_SHORT,
        wireCount: geom.wireCount,
        wireIdxType: geom.wireIdxBits === 32 ? gl.UNSIGNED_INT : gl.UNSIGNED_SHORT,
        vao: null, vboPos: null, vboNorm: null, vboCol: null, ibo: null,
        wVao: null, wVboPos: null, wVboCol: null, wIbo: null,
    };
    if (geom.idxCount > 0) {
        g.vao = gl.createVertexArray();
        gl.bindVertexArray(g.vao);
        g.vboPos = aux.makeStaticVbo(gl, gl.ARRAY_BUFFER, geom.positions, shapeLocs.aPos, 3, gl.FLOAT, false);
        g.vboNorm = aux.makeStaticVbo(gl, gl.ARRAY_BUFFER, geom.normals, shapeLocs.aNorm, 3, gl.FLOAT, false);
        g.vboCol = aux.makeStaticVbo(gl, gl.ARRAY_BUFFER, geom.colors, shapeLocs.aCol, 4, gl.UNSIGNED_BYTE, true);
        g.ibo = aux.makeStaticVbo(gl, gl.ELEMENT_ARRAY_BUFFER, geom.indices);
        gl.bindVertexArray(null);
    }
    if (geom.wireCount > 0) {
        g.wVao = gl.createVertexArray();
        gl.bindVertexArray(g.wVao);
        g.wVboPos = aux.makeStaticVbo(gl, gl.ARRAY_BUFFER, geom.wirePositions, shapeLocs.aPos, 3, gl.FLOAT, false);
        if (shapeLocs.aNorm >= 0) { gl.disableVertexAttribArray(shapeLocs.aNorm); gl.vertexAttrib3f(shapeLocs.aNorm, 0, 0, 1); }
        g.wVboCol = aux.makeStaticVbo(gl, gl.ARRAY_BUFFER, geom.wireColors, shapeLocs.aCol, 4, gl.UNSIGNED_BYTE, true);
        g.wIbo = aux.makeStaticVbo(gl, gl.ELEMENT_ARRAY_BUFFER, geom.wireIndices);
        gl.bindVertexArray(null);
    }
    shapeGlMap.set(k, g);
    return g;
}

function _bindFrame(gl, params, rotMat3, clipPlanesArr) {
    gl.useProgram(progShape);
    _aux().bindCommonFrameUniforms(gl, shapeLocs, params, rotMat3, clipPlanesArr);
    gl.uniform3f(shapeLocs.uShift, -params.centre[0], -params.centre[1], -params.centre[2]);
}

window.py2dmolLayerShapes = {
    ensurePrograms: _ensurePrograms,

    drawShapes(gl, renderer, params, passKind, rotMat3, clipPlanesArr) {
        if (!renderer._shapeLayers || renderer._shapeLayers.size === 0) return;
        const recs = [];
        const gpus = [];
        for (const rec of renderer._shapeLayers.values()) {
            if (!rec || !rec.visible || !rec.primitives.length) continue;
            const g = _syncShapeGl(gl, renderer, rec);
            const isFront = rec.depthMode === 'front';
            const isTrans = !isFront && (rec.opacity < 0.995 || rec.style === 'fresnel' || rec.style === 'mesh' || g.hasTranslucent);
            const bucketMatch = (passKind === 'front' && isFront)
                || (passKind === 'translucent' && !isFront && isTrans)
                || (passKind === 'opaque' && !isFront && !isTrans);
            if (!bucketMatch) continue;
            recs.push(rec);
            gpus.push(g);
        }
        if (!recs.length) return;
        _bindFrame(gl, params, rotMat3, clipPlanesArr);

        if (passKind === 'front') {
            gl.disable(gl.DEPTH_TEST);
            gl.depthMask(false);
            gl.enable(gl.BLEND);
            gl.blendFuncSeparate(gl.ONE, gl.ONE_MINUS_SRC_ALPHA, gl.ONE, gl.ONE_MINUS_SRC_ALPHA);
        } else if (passKind === 'translucent') {
            gl.enable(gl.DEPTH_TEST);
            gl.depthFunc(gl.LEQUAL);
            gl.depthMask(false);
            gl.enable(gl.BLEND);
            gl.blendFuncSeparate(gl.ONE, gl.ONE_MINUS_SRC_ALPHA, gl.ONE, gl.ONE_MINUS_SRC_ALPHA);
        } else {
            gl.enable(gl.DEPTH_TEST);
            gl.depthFunc(gl.LEQUAL);
            gl.depthMask(true);
            gl.disable(gl.BLEND);
        }

        for (let i = 0; i < recs.length; i++) {
            const rec = recs[i];
            const g = gpus[i];
            const stIdx = rec.style === 'flat' ? 1 : ((rec.style === 'fresnel' || rec.style === 'mesh') ? 2 : 0);
            gl.uniform1i(shapeLocs.uStyle, stIdx);
            gl.uniform1f(shapeLocs.uOpacity, rec.opacity);

            if (g.vao && g.idxCount > 0 && rec.style !== 'wireframe') {
                gl.uniform1f(shapeLocs.uWire, 0);
                gl.bindVertexArray(g.vao);
                if (passKind === 'translucent') {
                    gl.enable(gl.CULL_FACE);
                    gl.cullFace(gl.FRONT);
                    gl.drawElements(gl.TRIANGLES, g.idxCount, g.idxType, 0);
                    gl.cullFace(gl.BACK);
                    gl.drawElements(gl.TRIANGLES, g.idxCount, g.idxType, 0);
                    gl.disable(gl.CULL_FACE);
                } else {
                    gl.disable(gl.CULL_FACE);
                    gl.drawElements(gl.TRIANGLES, g.idxCount, g.idxType, 0);
                }
            }
            if (g.wVao && g.wireCount > 0) {
                gl.disable(gl.CULL_FACE);
                gl.uniform1f(shapeLocs.uWire, 1);
                gl.bindVertexArray(g.wVao);
                gl.drawElements(gl.LINES, g.wireCount, g.wireIdxType, 0);
            }
        }
        gl.disable(gl.CULL_FACE);
        gl.bindVertexArray(null);
    },

    releaseShape(glNow, renderer, id) {
        const k = _ownerKey(renderer, id);
        const g = shapeGlMap.get(k);
        if (g) {
            if (glNow) _deleteRec(glNow, g);
            shapeGlMap.delete(k);
        }
    },

    releaseOwner(glNow, renderer) {
        for (const [k, g] of Array.from(shapeGlMap.entries())) {
            if (g.owner === renderer) {
                if (glNow) _deleteRec(glNow, g);
                shapeGlMap.delete(k);
            }
        }
    },

    resetGL(glNow) {
        const canDel = !!(glNow && cachedGl === glNow && (typeof glNow.isContextLost !== 'function' || !glNow.isContextLost()));
        if (canDel) {
            if (progShape) try { glNow.deleteProgram(progShape); } catch (_) {}
            for (const g of shapeGlMap.values()) _deleteRec(glNow, g);
        }
        cachedGl = null;
        progShape = null;
        shapeFailed = false;
        shapeLocs = null;
        shapeGlMap.clear();
    },

    count: () => shapeGlMap.size,
};
}());
