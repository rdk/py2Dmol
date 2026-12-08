// ============================================================================
// src/parts/labels.js
// -------------------
// AI Context: 3D WORLD-ANCHORED CALLOUT LABELS OVERLAY
// - Registers setLabels, updateLabelsStyle, removeLabels, clearLabels, and
//   getLabels on Pseudo3DRenderer.prototype via window.py2dmolMolParts.
// - Projects 3D world anchors onto 2D canvas coordinates via worldToScreen(),
//   depth-sorts back-to-front, optionally resolves pill overlaps cleanly, and
//   draws resolution-independent crisp badges inside _paintOverlays (works across
//   GPU direct-present, GPU blit, 2D CPU painter, and PNG exports).
// ============================================================================
(function () {
'use strict';

let _nextLabelSeq = 1;

function _cmapHelper() {
    return (typeof window !== 'undefined') ? window.py2dmolColormaps : null;
}

function _clamp01(v) {
    const cm = _cmapHelper();
    return (cm && typeof cm.clamp01 === 'function') ? cm.clamp01(v) : (v < 0 ? 0 : (v > 1 ? 1 : v));
}

function _isDarkBg(bg) {
    const cm = _cmapHelper();
    if (cm && typeof cm.parseRgba255 === 'function') {
        const c = cm.parseRgba255(bg, [255, 255, 255, 255]);
        return (0.2126 * c[0] + 0.7152 * c[1] + 0.0722 * c[2]) < 128;
    }
    const s = String(bg || '').trim().toLowerCase();
    if (!s || s === '#ffffff' || s === '#fff' || s === 'white') return false;
    if (s === '#000000' || s === '#000' || s === 'black') return true;
    const rgb = s.match(/^rgba?\(\s*([\d.]+)\s*,\s*([\d.]+)\s*,\s*([\d.]+)/);
    if (rgb) return (0.2126 * +rgb[1] + 0.7152 * +rgb[2] + 0.0722 * +rgb[3]) < 128;
    const hx = s.match(/^#(?:([0-9a-f]{3})|([0-9a-f]{6})([0-9a-f]{2})?)$/i);
    if (hx) {
        let r, g, b;
        if (hx[1]) {
            r = parseInt(hx[1][0] + hx[1][0], 16); g = parseInt(hx[1][1] + hx[1][1], 16); b = parseInt(hx[1][2] + hx[1][2], 16);
        } else {
            const n = parseInt(hx[2], 16);
            r = (n >> 16) & 255; g = (n >> 8) & 255; b = n & 255;
        }
        return (0.2126 * r + 0.7152 * g + 0.0722 * b) < 128;
    }
    return false;
}

function _parseVec3(raw) {
    const cm = _cmapHelper();
    if (cm && typeof cm.parseVec3 === 'function') return cm.parseVec3(raw);
    if (!raw) return null;
    const isSeq = Array.isArray(raw) || ArrayBuffer.isView(raw);
    if (!isSeq && typeof raw !== 'object') return null;
    const x = Number(isSeq ? raw[0] : raw.x), y = Number(isSeq ? raw[1] : raw.y), z = Number(isSeq ? raw[2] : raw.z);
    return (Number.isFinite(x) && Number.isFinite(y) && Number.isFinite(z)) ? [x, y, z] : null;
}

function _normLabelItems(rawList) {
    if (!Array.isArray(rawList)) return [];
    const out = [];
    for (let i = 0; i < rawList.length; i++) {
        const it = rawList[i];
        if (!it || typeof it !== 'object') continue;
        const pos = _parseVec3(it.position || it.pos || it.xyz);
        if (!pos) continue;
        const text = (it.text !== undefined && it.text !== null) ? String(it.text)
            : ((it.label !== undefined && it.label !== null) ? String(it.label) : '');
        const subtext = (it.subtext !== undefined && it.subtext !== null) ? String(it.subtext) : '';
        if (!text && !subtext) continue;
        out.push({
            position: pos,
            text,
            subtext,
            color: typeof it.color === 'string' ? it.color : null,
            bg: typeof it.bg === 'string' ? it.bg : null,
            textColor: typeof it.textColor === 'string' ? it.textColor : null,
            borderColor: typeof it.borderColor === 'string' ? it.borderColor : null,
            offset: Array.isArray(it.offset) ? [Number(it.offset[0]) || 0, Number(it.offset[1]) || 0] : null,
            fontSize: (typeof it.fontSize === 'number' && it.fontSize > 4) ? it.fontSize : null,
            dot: it.dot !== undefined ? !!it.dot : undefined,
            dotRadius: (typeof it.dotRadius === 'number' && it.dotRadius > 0) ? it.dotRadius : null,
        });
    }
    return out;
}

function _resolveSlotArgs(idOrSpec, maybeSpec) {
    const cm = _cmapHelper();
    if (cm && typeof cm.resolveSlotArgs === 'function') return cm.resolveSlotArgs(idOrSpec, maybeSpec);
    if (typeof idOrSpec === 'string') {
        return { id: idOrSpec.trim() || 'default', opts: maybeSpec };
    }
    return { id: 'default', opts: idOrSpec };
}

function _drawRoundRect(ctx, x, y, w, h, r) {
    const rad = Math.min(r, w * 0.5, h * 0.5);
    ctx.beginPath();
    ctx.moveTo(x + rad, y);
    ctx.arcTo(x + w, y, x + w, y + h, rad);
    ctx.arcTo(x + w, y + h, x, y + h, rad);
    ctx.arcTo(x, y + h, x, y, rad);
    ctx.arcTo(x, y, x + w, y, rad);
    ctx.closePath();
}

function _clamp(v, lo, hi) {
    return lo > hi ? lo : (v < lo ? lo : (v > hi ? hi : v));
}

function _boxOverlapArea(a, b, pad) {
    const ox = Math.min(a.x + a.w, b.x + b.w) + pad - Math.max(a.x, b.x);
    if (ox <= 0) return 0;
    const oy = Math.min(a.y + a.h, b.y + b.h) + pad - Math.max(a.y, b.y);
    return oy > 0 ? ox * oy : 0;
}

function _closestPointOnBox(box, px, py) {
    return {
        x: _clamp(px, box.x, box.x + box.w),
        y: _clamp(py, box.y, box.y + box.h),
    };
}

function _segIntersectsSeg(ax, ay, bx, by, cx, cy, dx, dy) {
    const eps = 1e-3;
    if (Math.hypot(ax - cx, ay - cy) < eps || Math.hypot(ax - dx, ay - dy) < eps
        || Math.hypot(bx - cx, by - cy) < eps || Math.hypot(bx - dx, by - dy) < eps) {
        return false;
    }
    if (Math.max(ax, bx) < Math.min(cx, dx) || Math.max(cx, dx) < Math.min(ax, bx)
        || Math.max(ay, by) < Math.min(cy, dy) || Math.max(cy, dy) < Math.min(ay, by)) {
        return false;
    }
    const c1 = (bx - ax) * (cy - ay) - (by - ay) * (cx - ax);
    const c2 = (bx - ax) * (dy - ay) - (by - ay) * (dx - ax);
    const c3 = (dx - cx) * (ay - cy) - (dy - cy) * (ax - cx);
    const c4 = (dx - cx) * (by - cy) - (dy - cy) * (bx - cx);
    if (((c1 > eps && c2 < -eps) || (c1 < -eps && c2 > eps))
        && ((c3 > eps && c4 < -eps) || (c3 < -eps && c4 > eps))) {
        return true;
    }
    const onSeg = (px, py, qx, qy, rx, ry) => (
        qx >= Math.min(px, rx) - eps && qx <= Math.max(px, rx) + eps
        && qy >= Math.min(py, ry) - eps && qy <= Math.max(py, ry) + eps
    );
    if (Math.abs(c1) <= eps && onSeg(ax, ay, cx, cy, bx, by)) return true;
    if (Math.abs(c2) <= eps && onSeg(ax, ay, dx, dy, bx, by)) return true;
    if (Math.abs(c3) <= eps && onSeg(cx, cy, ax, ay, dx, dy)) return true;
    if (Math.abs(c4) <= eps && onSeg(cx, cy, bx, by, dx, dy)) return true;
    return false;
}

function _segIntersectsBox(ax, ay, bx, by, box, pad) {
    const x0 = box.x - pad, x1 = box.x + box.w + pad;
    const y0 = box.y - pad, y1 = box.y + box.h + pad;
    const dx = bx - ax, dy = by - ay;
    let t0 = 0, t1 = 1;
    const tests = [
        [-dx, ax - x0],
        [dx, x1 - ax],
        [-dy, ay - y0],
        [dy, y1 - ay],
    ];
    for (let i = 0; i < 4; i++) {
        const p = tests[i][0], q = tests[i][1];
        if (Math.abs(p) < 1e-9) {
            if (q < 0) return false;
        } else {
            const r = q / p;
            if (p < 0) {
                if (r > t1) return false;
                if (r > t0) t0 = r;
            } else {
                if (r < t0) return false;
                if (r < t1) t1 = r;
            }
        }
    }
    return t0 <= t1;
}

(window.py2dmolMolParts = window.py2dmolMolParts || []).push({
    name: 'labels',
    proto: {
        setLabels(idOrSpec = {}, maybeSpec) {
            const { id, opts } = _resolveSlotArgs(idOrSpec, maybeSpec);
            const raw = (opts === undefined && typeof idOrSpec !== 'string') ? idOrSpec : opts;
            if (!raw || raw === false || (raw && raw.enabled === false)) {
                this.removeLabels(id);
                return null;
            }
            const spec = Array.isArray(raw) ? { items: raw } : raw;
            const items = _normLabelItems(spec.items || spec.labels || []);
            if (!items.length) {
                this.removeLabels(id);
                return null;
            }
            const rec = {
                id,
                seq: _nextLabelSeq++,
                items,
                visible: spec.visible !== false,
                fontSize: (typeof spec.fontSize === 'number' && spec.fontSize >= 7) ? spec.fontSize : 11.5,
                fontFamily: typeof spec.fontFamily === 'string' ? spec.fontFamily : 'system-ui, -apple-system, Segoe UI, Roboto, sans-serif',
                fontWeight: typeof spec.fontWeight === 'string' ? spec.fontWeight : '600',
                bg: typeof spec.bg === 'string' ? spec.bg : null,
                textColor: typeof spec.textColor === 'string' ? spec.textColor : null,
                borderColor: typeof spec.borderColor === 'string' ? spec.borderColor : null,
                paddingX: (typeof spec.paddingX === 'number' && spec.paddingX >= 2) ? spec.paddingX : 7,
                paddingY: (typeof spec.paddingY === 'number' && spec.paddingY >= 1) ? spec.paddingY : 3.5,
                borderRadius: (typeof spec.borderRadius === 'number' && spec.borderRadius >= 0) ? spec.borderRadius : 6,
                dot: spec.dot !== false,
                dotRadius: (typeof spec.dotRadius === 'number' && spec.dotRadius > 0) ? spec.dotRadius : 3.2,
                leader: spec.leader !== undefined ? !!spec.leader : false,
                depthFade: spec.depthFade !== false,
                avoidOverlap: spec.avoidOverlap !== false,
                respectClip: spec.respectClip !== false,
                opacity: (typeof spec.opacity === 'number' && Number.isFinite(spec.opacity)) ? _clamp01(spec.opacity) : 0.96,
                offset: Array.isArray(spec.offset) ? [Number(spec.offset[0]) || 0, Number(spec.offset[1]) || 0] : [0, -14],
            };
            if (!this._labelLayers) this._labelLayers = new Map();
            this._labelLayers.set(id, rec);
            this.render('labels-set');
            return this.getLabels(id);
        },

        updateLabelsStyle(idOrPartial = {}, maybePartial) {
            const { id, opts } = _resolveSlotArgs(idOrPartial, maybePartial);
            if (!this._labelLayers || this._labelLayers.size === 0) return false;
            const rec = this._labelLayers.get(id)
                || (typeof idOrPartial !== 'string' && this._labelLayers.size === 1 ? this._labelLayers.values().next().value : null);
            if (!rec) return false;
            const p = (opts === undefined && typeof idOrPartial !== 'string') ? (idOrPartial || {}) : (opts || {});
            if (p.enabled === false) {
                this.removeLabels(rec.id);
                return true;
            }
            if (p.visible !== undefined) rec.visible = !!p.visible;
            if (typeof p.fontSize === 'number' && p.fontSize >= 7) rec.fontSize = p.fontSize;
            if (typeof p.fontFamily === 'string' && p.fontFamily) rec.fontFamily = p.fontFamily;
            if (typeof p.fontWeight === 'string' && p.fontWeight) rec.fontWeight = p.fontWeight;
            if (typeof p.paddingX === 'number' && p.paddingX >= 2) rec.paddingX = p.paddingX;
            if (typeof p.paddingY === 'number' && p.paddingY >= 1) rec.paddingY = p.paddingY;
            if (typeof p.borderRadius === 'number' && p.borderRadius >= 0) rec.borderRadius = p.borderRadius;
            if (typeof p.dotRadius === 'number' && p.dotRadius > 0) rec.dotRadius = p.dotRadius;
            if (typeof p.bg === 'string' || p.bg === null) rec.bg = p.bg;
            if (typeof p.textColor === 'string' || p.textColor === null) rec.textColor = p.textColor;
            if (typeof p.borderColor === 'string' || p.borderColor === null) rec.borderColor = p.borderColor;
            if (p.dot !== undefined) rec.dot = !!p.dot;
            if (p.leader !== undefined) rec.leader = !!p.leader;
            if (p.avoidOverlap !== undefined) rec.avoidOverlap = !!p.avoidOverlap;
            if (p.respectClip !== undefined) rec.respectClip = !!p.respectClip;
            if (p.depthFade !== undefined) rec.depthFade = !!p.depthFade;
            if (typeof p.opacity === 'number' && Number.isFinite(p.opacity)) rec.opacity = _clamp01(p.opacity);
            if (Array.isArray(p.offset)) rec.offset = [Number(p.offset[0]) || 0, Number(p.offset[1]) || 0];
            this.render('labels-style');
            return true;
        },

        removeLabels(id = 'default') {
            if (!this._labelLayers) return false;
            const key = (typeof id === 'string' ? id.trim() : String(id || '')) || 'default';
            const existed = this._labelLayers.delete(key);
            if (existed) this.render('labels-remove');
            return existed;
        },

        clearLabels(id) {
            if (id !== undefined && id !== null) return this.removeLabels(String(id).trim() || 'default');
            if (!this._labelLayers || this._labelLayers.size === 0) return false;
            this._labelLayers.clear();
            this.render('labels-clear');
            return true;
        },

        getLabels(id) {
            if (!this._labelLayers || this._labelLayers.size === 0) return id === undefined ? {} : null;
            if (id === undefined || id === null) {
                const out = {};
                for (const k of this._labelLayers.keys()) out[k] = this.getLabels(k);
                return out;
            }
            const rec = this._labelLayers.get(String(id).trim() || 'default');
            if (!rec) return null;
            const w2s = typeof this.worldToScreen === 'function' ? (p) => this.worldToScreen(p, { respectClip: rec.respectClip }) : null;
            return {
                id: rec.id,
                visible: rec.visible,
                count: rec.items.length,
                items: rec.items.map((it) => ({
                    text: it.text,
                    subtext: it.subtext,
                    position: it.position.slice(),
                    color: it.color,
                    screen: w2s ? w2s(it.position) : null,
                })),
            };
        },

        _paintLabels(ctx, pxScale = 1) {
            if (!ctx || !this._labelLayers || this._labelLayers.size === 0) return;
            if (ctx.getSerializedSvg || typeof ctx.measureText !== 'function') return;
            if (typeof this.worldToScreen !== 'function') return;
            if (ctx === this.ctx) this._overlay2dDirty = true;

            const darkBg = _isDarkBg(this.backgroundColor);
            const sc = this._exportPxScale ? pxScale : 1;
            const useExportSize = !!(this._exportPxScale && ctx.canvas && ctx.canvas.width > 1 && ctx.canvas.height > 1);
            const viewW = useExportSize
                ? ctx.canvas.width
                : ((this.displayWidth || this.width || (ctx.canvas ? ctx.canvas.width : 600)) * sc);
            const viewH = useExportSize
                ? ctx.canvas.height
                : ((this.displayHeight || this.height || (ctx.canvas ? ctx.canvas.height : 600)) * sc);
            const edgePad = 4 * sc;
            const projItems = [];
            let zMin = Infinity, zMax = -Infinity;

            for (const layer of this._labelLayers.values()) {
                if (!layer || !layer.visible || !(layer.opacity > 0.01)) continue;
                const wOpts = useExportSize
                    ? { respectClip: layer.respectClip, margin: 40 * sc, width: ctx.canvas.width, height: ctx.canvas.height }
                    : { respectClip: layer.respectClip, margin: 40 };
                for (let i = 0; i < layer.items.length; i++) {
                    const it = layer.items[i];
                    const p = this.worldToScreen(it.position, wOpts);
                    if (!p || p.behindCamera || p.clipped || !p.inBounds) continue;
                    if (p.z < zMin) zMin = p.z;
                    if (p.z > zMax) zMax = p.z;
                    projItems.push({ layer, it, p });
                }
            }
            if (!projItems.length) return;

            // Compute overlap placements front-to-back (+z is closer) so foreground labels hold their anchors
            projItems.sort((a, b) => b.p.z - a.p.z);
            const zSpan = zMax - zMin;

            ctx.save();
            const measured = [];
            const anchorObstacles = [];
            let sumAx = 0, sumAy = 0;

            for (let i = 0; i < projItems.length; i++) {
                const { layer, it, p } = projItems[i];
                const fs = (it.fontSize || layer.fontSize) * sc;
                const padX = layer.paddingX * sc;
                const padY = layer.paddingY * sc;
                const accent = it.color || (darkBg ? '#7dd3fc' : '#2563eb');
                const showDot = it.dot !== undefined ? it.dot : layer.dot;
                const dotR = (it.dotRadius || layer.dotRadius) * sc;
                const pillDotR = showDot ? Math.max(2.5 * sc, dotR * 0.85) : 0;
                const subStr = it.subtext ? (' · ' + it.subtext) : '';

                ctx.font = `${layer.fontWeight} ${fs}px ${layer.fontFamily}`;
                const mainW = ctx.measureText(it.text).width;
                let subW = 0;
                if (subStr) {
                    ctx.font = `500 ${fs * 0.88}px ${layer.fontFamily}`;
                    subW = ctx.measureText(subStr).width;
                }
                const boxW = mainW + subW + padX * 2 + (showDot ? pillDotR * 2 + 5 * sc : 0);
                const boxH = fs * 1.24 + padY * 2;
                const off = it.offset || layer.offset;
                const ox = off[0] * sc;
                const oy = off[1] * sc;
                const ax = useExportSize ? p.x : p.x * sc;
                const ay = useExportSize ? p.y : p.y * sc;
                const obsR = showDot ? (dotR + 3.5 * sc) : (3 * sc);

                sumAx += ax;
                sumAy += ay;
                anchorObstacles.push({ x: ax - obsR, y: ay - obsR, w: obsR * 2, h: obsR * 2, idx: i });
                measured.push({
                    layer, it, p, fs, padX, accent, showDot, dotR, pillDotR,
                    subStr, mainW, boxW, boxH, ox, oy, ax, ay,
                });
            }

            const meanAx = sumAx / measured.length;
            const meanAy = sumAy / measured.length;
            const placedBoxes = [];
            const placedLeaders = [];
            const drawList = [];
            const ring1Angles = [
                -Math.PI / 2, Math.PI / 2, Math.PI, 0,
                -3 * Math.PI / 4, -Math.PI / 4, 3 * Math.PI / 4, Math.PI / 4,
            ];

            for (let i = 0; i < measured.length; i++) {
                const m = measured[i];
                const { layer, ox, oy, ax, ay, boxW, boxH, showDot } = m;
                const bxRaw = ox > 0 ? (ax + ox) : (ox < 0 ? (ax + ox - boxW) : (ax - boxW * 0.5));
                const byRaw = oy < 0 ? (ay + oy - boxH) : (oy > 0 ? (ay + oy) : (ay - boxH * 0.5));
                const clampBox = (x, y) => ({
                    x: _clamp(x, edgePad, viewW - edgePad - boxW),
                    y: _clamp(y, edgePad, viewH - edgePad - boxH),
                    w: boxW,
                    h: boxH,
                });
                const pref = clampBox(bxRaw, byRaw);
                let chosen = pref;
                let chosenLp = _closestPointOnBox(chosen, ax, ay);

                if (layer.avoidOverlap) {
                    const placeAtAngle = (angle, dist) => {
                        const cx = ax + Math.cos(angle) * (dist + boxW * 0.5);
                        const cy = ay + Math.sin(angle) * (dist + boxH * 0.5);
                        return clampBox(cx - boxW * 0.5, cy - boxH * 0.5);
                    };
                    const gap = Math.max(8 * sc, Math.hypot(ox, oy) || 12 * sc);
                    const gap2 = gap + Math.min(boxH, 16 * sc);
                    const gap3 = gap + boxH * 1.65;
                    const cands = [pref];
                    for (let a = 0; a < ring1Angles.length; a++) cands.push(placeAtAngle(ring1Angles[a], gap));
                    for (let k = 0; k < 12; k++) cands.push(placeAtAngle(k * (Math.PI / 6) - Math.PI / 2, gap2));
                    for (let k = 0; k < 12; k++) cands.push(placeAtAngle(k * (Math.PI / 6) - Math.PI / 2, gap3));

                    const mdx = ax - meanAx;
                    const mdy = ay - meanAy;
                    const md = measured.length >= 2 ? Math.hypot(mdx, mdy) : 0;
                    const outX = md > 1e-3 ? mdx / md : 0;
                    const outY = md > 1e-3 ? mdy / md : 0;
                    const prefCx = pref.x + boxW * 0.5;
                    const prefCy = pref.y + boxH * 0.5;
                    const skipSelfAnchor = (ox === 0 && oy === 0 && !showDot);

                    let bestScore = Infinity;
                    for (let cIdx = 0; cIdx < cands.length; cIdx++) {
                        const cand = cands[cIdx];
                        const lp = _closestPointOnBox(cand, ax, ay);
                        let hard = 0;
                        for (let q = 0; q < placedBoxes.length; q++) {
                            const area = _boxOverlapArea(cand, placedBoxes[q], 3 * sc);
                            if (area > 0) hard += 100000 + area;
                        }
                        for (let q = 0; q < anchorObstacles.length; q++) {
                            const ao = anchorObstacles[q];
                            if (skipSelfAnchor && ao.idx === i) continue;
                            const area = _boxOverlapArea(cand, ao, 0);
                            if (area > 0) hard += 50000 + area;
                        }
                        for (let q = 0; q < placedLeaders.length; q++) {
                            const pl = placedLeaders[q];
                            if (_segIntersectsSeg(ax, ay, lp.x, lp.y, pl.ax, pl.ay, pl.lx, pl.ly)) {
                                hard += 4000;
                            }
                            if (_segIntersectsBox(pl.ax, pl.ay, pl.lx, pl.ly, cand, 1 * sc)) {
                                hard += 3000;
                            }
                        }
                        for (let q = 0; q < placedBoxes.length; q++) {
                            if (_segIntersectsBox(ax, ay, lp.x, lp.y, placedBoxes[q], 1 * sc)) {
                                hard += 3000;
                            }
                        }
                        if (cIdx === 0 && hard === 0) {
                            chosen = cand;
                            chosenLp = lp;
                            break;
                        }
                        const leaderLen = Math.hypot(lp.x - ax, lp.y - ay);
                        const candCx = cand.x + boxW * 0.5;
                        const candCy = cand.y + boxH * 0.5;
                        const vx = candCx - ax;
                        const vy = candCy - ay;
                        const vd = Math.hypot(vx, vy);
                        const outwardDot = (vd > 1e-3 && md > 1e-3) ? ((vx / vd) * outX + (vy / vd) * outY) : 0;
                        const prefDrift = Math.hypot(candCx - prefCx, candCy - prefCy);
                        const score = hard + 2.5 * (leaderLen / sc) + 0.35 * (prefDrift / sc) - 6 * outwardDot;
                        if (score < bestScore) {
                            bestScore = score;
                            chosen = cand;
                            chosenLp = lp;
                        }
                    }
                }

                placedBoxes.push(chosen);
                placedLeaders.push({ ax, ay, lx: chosenLp.x, ly: chosenLp.y });
                drawList.push(Object.assign({}, m, { bx: chosen.x, by: chosen.y, lx: chosenLp.x, ly: chosenLp.y }));
            }

            // Pass 1 (back-to-front): leader lines from anchor point to closest pill border point
            for (let i = drawList.length - 1; i >= 0; i--) {
                const { layer, p, dotR, ax, ay, lx, ly } = drawList[i];
                if (!layer.leader && Math.hypot(lx - ax, ly - ay) <= dotR + 2 * sc) continue;
                const depthT = zSpan > 1e-3 ? (p.z - zMin) / zSpan : 1.0;
                const depthAlpha = layer.depthFade ? (0.72 + 0.28 * depthT) : 1.0;
                ctx.globalAlpha = layer.opacity * depthAlpha;
                ctx.beginPath();
                ctx.moveTo(ax, ay);
                ctx.lineTo(lx, ly);
                ctx.strokeStyle = darkBg ? 'rgba(203, 213, 225, 0.55)' : 'rgba(51, 65, 85, 0.45)';
                ctx.lineWidth = 1.15 * sc;
                ctx.stroke();
            }

            // Pass 2 (back-to-front): anchor dots
            for (let i = drawList.length - 1; i >= 0; i--) {
                const { layer, p, accent, showDot, dotR, ax, ay } = drawList[i];
                if (!showDot) continue;
                const depthT = zSpan > 1e-3 ? (p.z - zMin) / zSpan : 1.0;
                const depthAlpha = layer.depthFade ? (0.72 + 0.28 * depthT) : 1.0;
                ctx.globalAlpha = layer.opacity * depthAlpha;
                ctx.beginPath();
                ctx.arc(ax, ay, dotR, 0, Math.PI * 2);
                ctx.fillStyle = accent;
                ctx.fill();
                ctx.lineWidth = 1.4 * sc;
                ctx.strokeStyle = darkBg ? 'rgba(15, 23, 42, 0.92)' : 'rgba(255, 255, 255, 0.96)';
                ctx.stroke();
            }

            // Pass 3 (back-to-front): pill badges and labels cleanly above all dots and leaders
            for (let i = drawList.length - 1; i >= 0; i--) {
                const { layer, it, p, fs, padX, accent, showDot, pillDotR, subStr, mainW, boxW, boxH, bx, by } = drawList[i];
                const depthT = zSpan > 1e-3 ? (p.z - zMin) / zSpan : 1.0;
                const depthAlpha = layer.depthFade ? (0.72 + 0.28 * depthT) : 1.0;
                ctx.globalAlpha = layer.opacity * depthAlpha;

                const bgCol = it.bg || layer.bg || (darkBg ? 'rgba(18, 24, 34, 0.88)' : 'rgba(255, 255, 255, 0.92)');
                const bdCol = it.borderColor || layer.borderColor || (darkBg ? 'rgba(148, 163, 184, 0.34)' : 'rgba(15, 23, 42, 0.16)');
                const txtCol = it.textColor || layer.textColor || (darkBg ? '#f1f5f9' : '#0f172a');
                const subCol = darkBg ? '#94a3b8' : '#475569';

                _drawRoundRect(ctx, bx, by, boxW, boxH, layer.borderRadius * sc);
                ctx.fillStyle = bgCol;
                ctx.fill();
                ctx.lineWidth = 1.0 * sc;
                ctx.strokeStyle = bdCol;
                ctx.stroke();

                let tx = bx + padX;
                const ty = by + boxH * 0.5;
                if (showDot) {
                    ctx.beginPath();
                    ctx.arc(tx + pillDotR, ty, pillDotR, 0, Math.PI * 2);
                    ctx.fillStyle = accent;
                    ctx.fill();
                    tx += pillDotR * 2 + 5 * sc;
                }
                ctx.textAlign = 'left';
                ctx.textBaseline = 'middle';
                ctx.font = `${layer.fontWeight} ${fs}px ${layer.fontFamily}`;
                ctx.fillStyle = txtCol;
                ctx.fillText(it.text, tx, ty + 0.5 * sc);
                if (subStr) {
                    ctx.font = `500 ${fs * 0.88}px ${layer.fontFamily}`;
                    ctx.fillStyle = subCol;
                    ctx.fillText(subStr, tx + mainW, ty + 0.5 * sc);
                }
            }
            ctx.restore();
        },
    },
});
}());
