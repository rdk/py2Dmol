"""What a viewer takes from the page, and gives back: headless WebGL2 checks.

A mount takes things that outlive it: an observer on the host element, listeners
on the window, the document and the host, observers on the body and a
BroadcastChannel. Each callback holds the renderer, so whatever dispose() does
not give back keeps a disposed viewer alive, with its frames and its canvas, and
calls into it. Measured on 8a76624: twenty structure changes on one element left
twenty disposed renderers alive, the heap at 44 MB against 9 MB, and one resize
then ran 21 renders on them (finding R3). With controls on, every mount left a
window listener, five document listeners, five capture listeners on the host, a
body observer, a resize observer and a channel behind, and all twelve disposed
renderers of twelve mounts stayed alive (R4).

And two requests on one element: on 8a76624 whichever parse finished last was
mounted, disposing the newer viewer to make room, so an older showAsync that
resolved after a newer call put the old structure back, and UniWeave's mount
effect then cleared the stage (R2). The newest request wins now, and the call it
supersedes rejects with an AbortError.

The page loads py2Dmol/resources/bundles/py2Dmol.embed.min.js. On a branch the
committed one may be older than the sources (decision Q2), so tools/check.sh
runs this in a staged copy whose bundles are built from the sources; for a run
on its own, `tools/staged.sh python3 tests/lifetime_browser.py` does the same.
The structures are generated in the page, so nothing here needs a fixture file
or a sibling checkout.

Run:
    python3 tests/lifetime_browser.py [--dump]
"""
import functools
import http.server
import json
import os
import shutil
import socket
import socketserver
import sys
import tempfile
import threading

HERE = os.path.dirname(os.path.abspath(__file__))
ROOT = os.path.dirname(HERE)
sys.path.insert(0, HERE)
import cdp  # noqa: E402

BUNDLE = "/py2Dmol/resources/bundles/py2Dmol.embed.min.js"
PAGE_PATH = "/__lifetime__.html"

# Chrome reports this as an error event, and by the specification it is a
# notice: a size change made inside an observer callback is delivered on the
# next frame. The controls shell raises it on 8a76624 already; it says nothing
# about lifetime.
BENIGN = ("ResizeObserver loop completed with undelivered notifications",)

# Runs BEFORE the bundle, when the page asks for it: counts every long-lived
# subscription the viewer takes and whether it is given back. It changes no
# behaviour; the retention check still loads a page without it, so nothing the
# instrument keeps can pass for something the viewer keeps.
INSTRUMENT = r"""
(function () {
    const T = window.__track = { listeners: new Map(), once: [], mo: [], ro: [], io: [], bc: [], probeSeen: 0 };
    const tracked = (t) => t === window || t === document
        || (t instanceof Element && t.hasAttribute('data-track'));
    const nameOf = (t) => (t === window ? 'window' : t === document ? 'document' : '#' + t.id);
    const proto = EventTarget.prototype;
    const add = proto.addEventListener;
    const rem = proto.removeEventListener;
    const capOf = (o) => !!(o === true || (o && typeof o === 'object' && o.capture));
    proto.addEventListener = function (type, fn, o) {
        if (tracked(this) && fn) {
            const key = nameOf(this) + ':' + type + (capOf(o) ? ':capture' : '');
            // A once listener that never fires stays registered, so it is
            // counted apart: it can leak, and it cannot be told from here
            // when it has fired.
            if (o && typeof o === 'object' && o.once) T.once.push(key);
            else {
                if (!T.listeners.has(key)) T.listeners.set(key, new Set());
                T.listeners.get(key).add(fn);
            }
        }
        return add.call(this, type, fn, o);
    };
    proto.removeEventListener = function (type, fn, o) {
        if (tracked(this) && fn) {
            const key = nameOf(this) + ':' + type + (capOf(o) ? ':capture' : '');
            if (T.listeners.has(key)) T.listeners.get(key).delete(fn);
        }
        return rem.call(this, type, fn, o);
    };
    // A callback counts when its records name the probe node a test adds
    // (__probe), so a viewer's own DOM work cannot pass for a leak.
    const sawProbe = (records) => Array.isArray(records) && records.some((r) =>
        [...(r.addedNodes || []), ...(r.removedNodes || [])].some((n) => n.__probe));
    const wrapObserver = (name, list, countProbe) => {
        const Orig = window[name];
        if (!Orig) return;
        window[name] = class extends Orig {
            constructor(cb, opts) {
                const rec = { targets: new Set() };
                super(function (...a) { if (countProbe && sawProbe(a[0])) T.probeSeen++; return cb.apply(this, a); }, opts);
                this.__rec = rec; list.push(rec);
            }
            observe(t, o) { this.__rec.targets.add(t); return super.observe(t, o); }
            unobserve(t) { this.__rec.targets.delete(t); return super.unobserve(t); }
            disconnect() { this.__rec.targets.clear(); return super.disconnect(); }
        };
    };
    wrapObserver('MutationObserver', T.mo, true);
    wrapObserver('ResizeObserver', T.ro, false);
    wrapObserver('IntersectionObserver', T.io, false);
    const BC = window.BroadcastChannel;
    if (BC) {
        window.BroadcastChannel = class extends BC {
            constructor(n) { super(n); this.__rec = { open: true }; T.bc.push(this.__rec); }
            close() { this.__rec.open = false; return super.close(); }
        };
    }
    // Every count, flat, so two snapshots compare key by key.
    window.__snapshot = () => {
        const out = {};
        for (const [k, s] of T.listeners) if (s.size) out[k] = s.size;
        const live = (list, pred) => list.filter((r) => r.targets.size > 0
            && (!pred || [...r.targets].some(pred))).length;
        out['observers:mutation'] = live(T.mo);
        out['observers:mutation on body'] = live(T.mo, (t) => t === document.body);
        out['observers:resize'] = live(T.ro);
        out['observers:intersection'] = live(T.io);
        out['channels:open'] = T.bc.filter((r) => r.open).length;
        out['listeners:once'] = T.once.length;
        return out;
    };
})();
"""

PAGE = """<!doctype html>
<html><head><meta charset="utf-8"><title>py2Dmol lifetime</title>
<style>
body { margin: 0; }
.host { width: 360px; height: 280px; position: relative; display: inline-block; vertical-align: top; }
</style>
</head><body>
<div id="hostA" class="host" data-track></div><div id="hostB" class="host" data-track></div>
<script>
window.__testErrors = [];
window.addEventListener('error', (e) => window.__testErrors.push('pageerror: ' + (e.message || e.error)));
window.addEventListener('unhandledrejection', (e) => window.__testErrors.push('unhandledrejection: '
    + (e.reason && e.reason.name ? e.reason.name + ': ' : '') + (e.reason && e.reason.message ? e.reason.message : String(e.reason))));
const __origError = console.error;
console.error = function () {
    window.__testErrors.push('console.error: ' + Array.from(arguments).join(' '));
    return __origError.apply(this, arguments);
};
// A chain of n residues as mmCIF: lysines on an ideal helix, folded into
// 30-residue rods so a long chain stays compact. Main-chain and side-chain
// atoms both, so the text and the parse scale like a real model's.
window.__makeCIF = (n, tag) => {
    const L = ['data_' + tag, 'loop_', '_atom_site.group_PDB', '_atom_site.id', '_atom_site.type_symbol',
        '_atom_site.label_atom_id', '_atom_site.label_comp_id', '_atom_site.label_asym_id',
        '_atom_site.label_seq_id', '_atom_site.Cartn_x', '_atom_site.Cartn_y', '_atom_site.Cartn_z',
        '_atom_site.B_iso_or_equiv'];
    let id = 1;
    const f = (v) => v.toFixed(3);
    for (let i = 0; i < n; i++) {
        const rod = Math.floor(i / 30), k = i % 30;
        const ang = i * 1.745;
        const ax = rod * 12.0, az = (rod % 2 ? 29 - k : k) * 1.5;
        const ux = Math.cos(ang), uy = Math.sin(ang);
        const x = ax + 2.3 * ux, y = 2.3 * uy, z = az;
        const seq = i + 1;
        const atom = (name, el, dx, dy, dz) => L.push(['ATOM', id++, el, name, 'LYS', 'A', seq,
            f(x + dx), f(y + dy), f(z + dz), '90.0'].join(' '));
        atom('N', 'N', -0.9, -0.5, -0.6);
        atom('CA', 'C', 0, 0, 0);
        atom('C', 'C', 0.8, 0.6, 0.6);
        atom('O', 'O', 1.3, 1.1, 1.2);
        ['CB', 'CG', 'CD', 'CE'].forEach((name, j) => atom(name, 'C', ux * 1.5 * (j + 1), uy * 1.5 * (j + 1), 0.3));
        atom('NZ', 'N', ux * 7.5, uy * 7.5, 0.3);
    }
    return L.join('\\n') + '\\n';
};
</script>
<script>__INSTRUMENT__</script>
<script src="__BUNDLE__"></script>
</body></html>
"""


class Handler(http.server.SimpleHTTPRequestHandler):
    def log_message(self, format, *args):
        pass

    def do_GET(self):
        path, _, query = self.path.partition("?")
        if path == PAGE_PATH:
            body = (PAGE.replace("__BUNDLE__", BUNDLE)
                    .replace("__INSTRUMENT__", INSTRUMENT if "instrument=1" in query else "")
                    .encode("utf-8"))
            self.send_response(200)
            self.send_header("Content-Type", "text/html; charset=utf-8")
            self.send_header("Content-Length", str(len(body)))
            self.send_header("Cache-Control", "no-store")
            self.end_headers()
            self.wfile.write(body)
            return
        return super().do_GET()


class ThreadedHTTPServer(socketserver.ThreadingMixIn, http.server.HTTPServer):
    daemon_threads = True
    allow_reuse_address = True


def free_port():
    with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as s:
        s.bind(("127.0.0.1", 0))
        return s.getsockname()[1]


def start_server():
    handler = functools.partial(Handler, directory=ROOT)
    httpd = ThreadedHTTPServer(("127.0.0.1", 0), handler)
    port = httpd.server_address[1]
    t = threading.Thread(target=httpd.serve_forever, daemon=True)
    t.start()
    return httpd, port


# Shared by every step: the waits, the state a section keeps between its steps
# (window.__L), and UniWeave's own teardown, ported from destroyPy2DmolViewer
# (uniweave-web b713d758, frontend/src/lib/py2dmolLoader.ts, L1327).
HELPERS = r"""
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const raf = () => new Promise((r) => requestAnimationFrame(() => r()));
const L = window.__L || (window.__L = {});
const alive = (refs) => refs.filter((r) => r.deref()).length;
const heapMB = () => +(performance.memory.usedJSHeapSize / 1048576).toFixed(1);
const errors = () => window.__testErrors.filter((e) => !__BENIGN__.some((b) => e.includes(b)));
const hostA = document.getElementById('hostA');
const hostB = document.getElementById('hostB');
const until = async (cond, ms = 10000) => {
    const t0 = performance.now();
    while (!cond()) {
        if (performance.now() - t0 > ms) throw new Error('timed out waiting for ' + cond);
        await sleep(10);
    }
};
const UW = { controls: false, play: false, box: false, rotate: false };
const destroyLikeUniWeave = (v, el) => {
    if (v) {
        try { v.autoRotate = false; if (v.stopPlay) v.stopPlay(); v.dispose(); } catch (_) {}
        const G = window.py2dmolCartoonGPU;
        if (G) { if (G.leaveDirectGroup) G.leaveDirectGroup(v); if (G.releaseOwner) G.releaseOwner(v); }
        if (v.viewerId) { delete window.py2dmol_viewers[v.viewerId]; delete window.py2dmol_configs[v.viewerId]; }
    }
    if (el) el.innerHTML = '';
};
"""

# Twenty structure changes on one element in UniWeave's configuration, then a
# resize, while a second viewer spins on the same page. Four steps, with a
# collection between each (see run_page).
RETENTION = [r"""
// THE SECOND VIEWER, drawing on its own throughout: it shares the GL context,
// the scheduler and the caches with the viewers being disposed beside it.
L.big = __makeCIF(2400, 'big');
const vB = L.vB = py2Dmol.show(hostB, __makeCIF(140, 'b'), Object.assign({}, UW, { rotate: true }));
L.bDraws = 0;
const bDraw = vB._renderToContext.bind(vB);
vB._renderToContext = (...a) => { L.bDraws++; return bDraw(...a); };
// Count what disposed renderers are asked to do, on the class itself.
const v0 = py2Dmol.show(hostA, L.big, UW);
const proto = L.proto = Object.getPrototypeOf(v0);
L.renderCallsOnDisposed = 0; L.framesOnDisposed = 0;
const render0 = L.render0 = proto.render, frame0 = L.frame0 = proto._renderToContext;
proto.render = function (...a) { if (this._disposed) L.renderCallsOnDisposed++; return render0.apply(this, a); };
proto._renderToContext = function (...a) { if (this._disposed) L.framesOnDisposed++; return frame0.apply(this, a); };
destroyLikeUniWeave(v0, hostA);
return {};
""", r"""
const bDrewSince = async (n0) => { for (let i = 0; i < 60 && L.bDraws === n0; i++) await raf(); return L.bDraws > n0; };
const out = { heapBaselineMB: heapMB() };
const N = 20;
L.refs = [];
let last = null;
let bStalls = 0;
for (let i = 0; i < N; i++) {
    if (last) destroyLikeUniWeave(last, hostA);
    last = py2Dmol.show(hostA, L.big, UW);
    L.refs.push(new WeakRef(last));
    await raf();
    if (!(await bDrewSince(L.bDraws))) bStalls++;
}
out.shownLast = last.coords.length;
destroyLikeUniWeave(last, hostA);
last = null;
L.bStalls = bStalls;
return out;
""", r"""
const out = { afterChanges: { mounts: L.refs.length, disposedAlive: alive(L.refs), heapMB: heapMB() } };
// One resize of the long-lived host: a connected observer would draw every
// disposed renderer it still holds.
L.renderCallsOnDisposed = 0; L.framesOnDisposed = 0;
hostA.style.width = '460px'; hostA.style.height = '340px';
await sleep(300); await raf();
out.resize = { renderCallsOnDisposed: L.renderCallsOnDisposed, framesOnDisposed: L.framesOnDisposed };
return out;
""", r"""
const bDrewSince = async (n0) => { for (let i = 0; i < 60 && L.bDraws === n0; i++) await raf(); return L.bDraws > n0; };
const out = { afterResize: { disposedAlive: alive(L.refs), heapMB: heapMB() } };
// render() on a disposed renderer does nothing, whoever calls it.
const vD = py2Dmol.show(hostA, __makeCIF(60, 'd'), UW);
await raf();
destroyLikeUniWeave(vD, hostA);
L.framesOnDisposed = 0;
vD.render('called after dispose');
out.directRenderOnDisposed = { framesOnDisposed: L.framesOnDisposed };
const vB = L.vB;
out.second = {
    stalls: L.bStalls,
    drewAfterResize: await bDrewSince(L.bDraws),
    disposed: !!vB._disposed,
    registered: !!(window.py2dmol_viewers[vB.viewerId] && window.py2dmol_viewers[vB.viewerId].renderer === vB),
};
vB.render('final check');
out.second.gpuDrewLastFrame = !!vB.gpuDrewLastFrame;
const G = window.py2dmolCartoonGPU;
const gl = G && G._layersBridge && G._layersBridge.getGL ? G._layersBridge.getGL() : null;
out.glError = gl ? gl.getError() : null;
L.proto.render = L.render0; L.proto._renderToContext = L.frame0;
vB.dispose();
out.errors = errors();
return out;
"""]

# The same mounts with an instrumented page: every counted subscription returns
# to its count before the mount. Two steps, with a collection between them.
LISTENERS_DIFF = r"""
const P = __makeCIF(140, 'p');
const snap = window.__snapshot;
const diff = (a, b) => {
    const d = {};
    for (const k of new Set([...Object.keys(a), ...Object.keys(b)])) {
        const x = a[k] || 0, y = b[k] || 0;
        if (x !== y) d[k] = y - x;
    }
    return d;
};
"""
LISTENERS = [LISTENERS_DIFF + r"""
const out = { baseline: snap() };
L.baseline = out.baseline;
const refs = L.ctlRefs = [];

// ---- controls on: the notebook's shell, as py2Dmol.show builds it ----
{
    const o = { controls: true, width: 300, height: 240 };
    const base = snap();
    let v1 = py2Dmol.show(hostA, P, o);
    refs.push(new WeakRef(v1));
    await raf();
    out.controlsMountTakes = diff(base, snap());
    v1.dispose();
    out.controlsAfterDispose = diff(base, snap());
    let v2 = py2Dmol.show(hostA, P, o);
    refs.push(new WeakRef(v2));
    await raf();
    // one window mouseup: only the live viewer's slider flag may move
    v1.isSliderDragging = true; v2.isSliderDragging = true;
    window.dispatchEvent(new MouseEvent('mouseup'));
    out.mouseup = { disposedFlagCleared: v1.isSliderDragging === false, liveFlagCleared: v2.isSliderDragging === false };
    // One node added to the body and removed again: how many observer
    // callbacks see it.
    const mutationCallbacks = async () => {
        const c0 = window.__track.probeSeen;
        const probe = document.createElement('span');
        probe.__probe = true;
        document.body.appendChild(probe);
        await sleep(30);
        probe.remove();
        await sleep(30);
        return window.__track.probeSeen - c0;
    };
    out.callbacksPerMutationOneLive = await mutationCallbacks();
    let v = v2;
    for (let i = 0; i < 10; i++) { v.dispose(); v = py2Dmol.show(hostA, P, o); refs.push(new WeakRef(v)); }
    await raf();
    out.controls12Mounts = diff(base, snap());
    out.callbacksPerMutationAfter12 = await mutationCallbacks();
    v.dispose(); hostA.innerHTML = '';
    v = v1 = v2 = null;
    out.controlsAfterFinalDispose = diff(base, snap());
    out.callbacksPerMutationNoneLive = await mutationCallbacks();
}
return out;
""", LISTENERS_DIFF + r"""
const out = { controlsDisposedAlive: alive(L.ctlRefs) };

// ---- controls off: UniWeave's bare embed ----
{
    const base = snap();
    const v1 = py2Dmol.show(hostA, P, UW);
    await raf(); await raf();
    out.bareMountTakes = diff(base, snap());
    let renders = 0, resizes = 0;
    const r0 = v1.render.bind(v1); v1.render = (...a) => { renders++; return r0(...a); };
    const u0 = v1._updateCanvasDimensions.bind(v1); v1._updateCanvasDimensions = (...a) => { resizes++; return u0(...a); };
    destroyLikeUniWeave(v1, hostA);
    out.bareAfterDispose = diff(base, snap());
    const v2 = py2Dmol.show(hostA, P, UW);
    await raf(); await raf();
    hostA.style.width = '420px'; hostA.style.height = '320px';
    await sleep(150); await raf();
    out.bareResizeAfterDispose = { renders, resizes, liveCanvasWidth: v2.canvas.width };
    let v = v2;
    for (let i = 0; i < 10; i++) { destroyLikeUniWeave(v, hostA); v = py2Dmol.show(hostA, P, UW); }
    await raf();
    destroyLikeUniWeave(v, hostA);
    out.bareAfterFinalDispose = diff(base, snap());
}
{
    // ---- mountGridAsync failed parse and host removal with instrumentation ----
    const W = window.py2dmolWorkers, realParse = W.parseTextAsync;
    const gateTwo = () => {
        const gates = [];
        W.parseTextAsync = async function (text, o, fb) {
            const frames = await realParse.call(W, text, o, fb);
            await new Promise((res) => gates.push(res));
            return frames;
        };
        return { gates, restore: () => { W.parseTextAsync = realParse; } };
    };
    const base = snap();
    let failErr = null;
    try {
        await py2Dmol.mountGridAsync([
            { target: hostA, text: P },
            { target: hostB, text: 'invalid payload' },
        ], { controls: true, width: 300, height: 240 });
    } catch (e) { failErr = String((e && e.message) || e); }
    out.gridFailedParse = {
        rejected: !!failErr,
        canvasesA: hostA.querySelectorAll('canvas').length,
        canvasesB: hostB.querySelectorAll('canvas').length,
        leaked: diff(base, snap()),
    };
    const recov = await py2Dmol.mountGridAsync([
        { target: hostA, text: P },
        { target: hostB, text: P },
    ], UW);
    out.gridFailedParse.recovered = recov.map((r) => !!(r && !r._disposed && r.coords && r.coords.length === 140));
    recov.forEach((r, idx) => destroyLikeUniWeave(r, idx ? hostB : hostA));
    out.gridFailedParse.afterRecoverDispose = diff(base, snap());

    const g1 = gateTwo();
    const tempIdEl = document.createElement('div');
    tempIdEl.id = 'removedGridStringHost';
    tempIdEl.className = 'host';
    tempIdEl.setAttribute('data-track', '');
    document.body.appendChild(tempIdEl);
    let strErr = null;
    try {
        const pStr = py2Dmol.mountGridAsync([
            { target: 'removedGridStringHost', text: P },
            { target: hostB, text: P },
        ], { controls: true, width: 300, height: 240 }).catch((e) => { strErr = String((e && e.message) || e); });
        const t0 = performance.now();
        while (g1.gates.length < 2 && performance.now() - t0 < 10000) await sleep(10);
        tempIdEl.remove();
        g1.gates.forEach((fn) => fn());
        await pStr;
    } finally { g1.restore(); tempIdEl.remove(); }
    out.gridRemovedStringListeners = {
        error: strErr,
        canvasesB: hostB.querySelectorAll('canvas').length,
        leaked: diff(base, snap()),
    };

    const g2 = gateTwo();
    const detEl = document.createElement('div');
    detEl.className = 'host';
    detEl.setAttribute('data-track', '');
    document.body.appendChild(detEl);
    let detResult = null;
    try {
        const pDet = py2Dmol.mountGridAsync([
            { target: detEl, text: P },
            { target: hostB, text: P },
        ], UW);
        const t0 = performance.now();
        while (g2.gates.length < 2 && performance.now() - t0 < 10000) await sleep(10);
        detEl.remove();
        g2.gates.forEach((fn) => fn());
        const rs = await pDet;
        await raf();
        detResult = { resolved: rs.length, detachedConnected: detEl.isConnected, hostBLive: !!(rs[1] && !rs[1]._disposed) };
        rs.forEach((r, idx) => destroyLikeUniWeave(r, idx ? hostB : detEl));
    } finally { g2.restore(); detEl.remove(); }
    out.gridRemovedDetachedListeners = {
        result: detResult,
        leaked: diff(base, snap()),
    };
}
out.final = diff(L.baseline, snap());
out.errors = errors();
return out;
"""]


# Two requests on one element, in every order they can finish in: the newest is
# what the element shows, and the older call rejects with an AbortError.
# Structures are told apart by their position counts: 393 is the older request,
# 142 the newer one, 2505 a structure big enough to be the slow parse.
MOUNTS = [r"""
const A = __makeCIF(393, 'older');
const B = __makeCIF(142, 'newer');
const big = __makeCIF(2505, 'big');
const host = hostA;
const reg = () => (window.py2dmol_viewers[host.id] || {}).renderer || null;
const nPos = (r) => (r && r.coords ? r.coords.length : null);
const settle = (p) => p.then((v) => ({ ok: true, v }), (e) => ({ ok: false, name: e && e.name, message: e && e.message }));
const outcome = (s) => (s.ok ? 'resolved' : s.name);
const live = (r) => !!(r && !r._disposed && r.canvas && r.canvas.isConnected);
const clear = (el = host) => {
    const r = el._py2dmolRenderer || (el === host ? reg() : null);
    if (r && !r._disposed) r.dispose();
    el.innerHTML = '';
};
const gateParses = () => {
    // Holds each parse until released, keyed by its text: parse order is not
    // call order. Only the resolution is held; the parse itself is the real one.
    const W = window.py2dmolWorkers, real = W.parseTextAsync, gates = new Map();
    W.parseTextAsync = async function (text, o, fb) {
        const frames = await real.call(W, text, o, fb);
        await new Promise((res) => gates.set(text, res));
        return frames;
    };
    return { gates, restore: () => { W.parseTextAsync = real; } };
};
const out = {};

// THE NATURAL RACE ON A COLD POOL, first, so no parse has started a worker.
out.statsBefore = py2Dmol.workerStats();
{
    const order = [];
    const t0 = performance.now();
    const mark = (name) => (s) => { order.push([name, +(performance.now() - t0).toFixed(1)]); return s; };
    const pBig = settle(py2Dmol.showAsync(host, big, UW)).then(mark('big'));
    const pSmall = settle(py2Dmol.showAsync(host, B, UW)).then(mark('newer'));
    const [sBig, sSmall] = await Promise.all([pBig, pSmall]);
    await raf();
    out.naturalCold = { order, big: outcome(sBig), newer: outcome(sSmall), shown: nPos(reg()),
        newerLive: sSmall.ok && live(sSmall.v), workersBefore: out.statsBefore.workersCreated };
    clear();
}
// ...and warm, five times over.
{
    const runs = [];
    for (let i = 0; i < 5; i++) {
        const order = [];
        const p1 = settle(py2Dmol.showAsync(host, big, UW)).then((s) => { order.push('big'); return s; });
        const p2 = settle(py2Dmol.showAsync(host, B, UW)).then((s) => { order.push('newer'); return s; });
        const [s1, s2] = await Promise.all([p1, p2]);
        await raf();
        runs.push({ order: order.join('>'), big: outcome(s1), newer: outcome(s2), shown: nPos(reg()), newerLive: s2.ok && live(s2.v) });
        clear();
    }
    out.naturalWarm = runs;
}

// THE NEWER PARSE RESOLVING FIRST, held so it does.
{
    const g = gateParses();
    try {
        const pA = settle(py2Dmol.showAsync(host, A, UW));
        const pB = settle(py2Dmol.showAsync(host, B, UW));
        await until(() => g.gates.size >= 2);
        g.gates.get(B)();
        const sB = await pB;
        const afterNewer = nPos(reg());
        g.gates.get(A)();
        const sA = await pA;
        await raf();
        out.newerFirst = { newer: outcome(sB), older: outcome(sA), olderMessage: sA.message || null,
            shownAfterNewer: afterNewer, shown: nPos(reg()), newerLive: sB.ok && live(sB.v) };
    } finally { g.restore(); }
    clear();
}

// ...AND THE OLDER ONE FIRST: superseded already, so it mounts nothing, and
// the element does not flash the structure nobody wants any more.
{
    const g = gateParses();
    try {
        const pA = settle(py2Dmol.showAsync(host, A, UW));
        const pB = settle(py2Dmol.showAsync(host, B, UW));
        await until(() => g.gates.size >= 2);
        g.gates.get(A)();
        const sA = await pA;
        const afterOlder = nPos(reg());
        g.gates.get(B)();
        const sB = await pB;
        await raf();
        out.olderFirst = { newer: outcome(sB), older: outcome(sA), shownAfterOlder: afterOlder,
            shown: nPos(reg()), newerLive: sB.ok && live(sB.v) };
    } finally { g.restore(); }
    clear();
}

// AN ASYNCHRONOUS CALL, THEN A SYNCHRONOUS ONE on the same element.
{
    const g = gateParses();
    try {
        const pA = settle(py2Dmol.showAsync(host, A, UW));
        const rB = py2Dmol.show(host, B, UW);
        await until(() => g.gates.size >= 1);
        g.gates.get(A)();
        const sA = await pA;
        await raf();
        out.asyncThenSync = { older: outcome(sA), shown: nPos(reg()), newerLive: live(rB) };
    } finally { g.restore(); }
    clear();
}

// A GRID superseded on one of its elements while it parses mounts none of it...
{
    hostB.innerHTML = '';
    const pGrid = settle(py2Dmol.mountGridAsync([
        { target: hostA, text: big }, { target: hostB, text: A }], UW));
    const rB = py2Dmol.show(hostA, B, UW);
    const sGrid = await pGrid;
    await raf();
    out.gridSuperseded = { grid: outcome(sGrid), shownA: nPos(reg()), newerLive: live(rB),
        canvasesB: hostB.querySelectorAll('canvas').length };
    clear(); clear(hostB);
    // ...one nobody supersedes mounts as it did...
    const sPlain = await settle(py2Dmol.mountGridAsync([
        { target: hostA, text: B }, { target: hostB, text: A }], UW));
    out.gridPlain = { grid: outcome(sPlain), shown: sPlain.ok ? sPlain.v.map(nPos) : null,
        live: sPlain.ok ? sPlain.v.map(live) : null };
    clear(); clear(hostB);
    // ...and naming one element twice is not a newer request on itself.
    const sTwice = await settle(py2Dmol.mountGridAsync([
        { target: hostA, text: A }, { target: hostA, text: B }], UW));
    out.gridSameElementTwice = { grid: outcome(sTwice), shown: nPos(reg()) };
    clear();

    // ...failed parse in cell 2 (both invalid and blank) rejects before mounting
    // any cell, and a subsequent mount succeeds.
    const sFailInvalid = await settle(py2Dmol.mountGridAsync([
        { target: hostA, text: B }, { target: hostB, text: 'invalid structure payload' }], UW));
    const sFailBlank = await settle(py2Dmol.mountGridAsync([
        { target: hostA, text: B }, { target: hostB, text: '   \n  ' }], UW));
    const canvasesDuringFail = hostA.querySelectorAll('canvas').length + hostB.querySelectorAll('canvas').length;
    const sAfterFail = await settle(py2Dmol.mountGridAsync([
        { target: hostA, text: B }, { target: hostB, text: A }], UW));
    out.gridFailedParse = {
        invalid: outcome(sFailInvalid),
        blank: outcome(sFailBlank),
        canvasesDuringFail,
        afterFail: outcome(sAfterFail),
        afterShown: sAfterFail.ok ? sAfterFail.v.map(nPos) : null,
        afterLive: sAfterFail.ok ? sAfterFail.v.map(live) : null,
    };
    clear(); clear(hostB);

    // ...string-ID target removed from DOM while framesFromTextAsync is pending
    // rejects with "missing target", and a subsequent grid still works.
    {
        const g = gateParses();
        const tmpHost = document.createElement('div');
        tmpHost.id = 'tempGridRemoveHost';
        tmpHost.className = 'host';
        document.body.appendChild(tmpHost);
        try {
            const pGrid = settle(py2Dmol.mountGridAsync([
                { target: 'tempGridRemoveHost', text: A }, { target: hostB, text: B }], UW));
            await until(() => g.gates.size >= 2);
            tmpHost.remove();
            g.gates.get(A)();
            g.gates.get(B)();
            const sRemoved = await pGrid;
            g.restore();
            await raf();
            const canvasesBOnFail = hostB.querySelectorAll('canvas').length;
            const sAfterRemove = await settle(py2Dmol.mountGridAsync([
                { target: hostA, text: B }, { target: hostB, text: A }], UW));
            out.gridRemovedStringTarget = {
                grid: outcome(sRemoved),
                message: sRemoved.message || null,
                canvasesBOnFail,
                afterGrid: outcome(sAfterRemove),
                afterShown: sAfterRemove.ok ? sAfterRemove.v.map(nPos) : null,
            };
        } finally {
            g.restore();
            tmpHost.remove();
            clear(); clear(hostB);
        }
    }

    // ...detached Element reference removed from DOM while framesFromTextAsync
    // is pending behaves cleanly (no unhandled rejections) and cleans up on dispose.
    {
        const g = gateParses();
        const detachedHost = document.createElement('div');
        detachedHost.className = 'host';
        document.body.appendChild(detachedHost);
        try {
            const pGrid = settle(py2Dmol.mountGridAsync([
                { target: detachedHost, text: A }, { target: hostB, text: B }], UW));
            await until(() => g.gates.size >= 2);
            detachedHost.remove();
            g.gates.get(A)();
            g.gates.get(B)();
            const sDetached = await pGrid;
            await raf();
            const shown = sDetached.ok ? sDetached.v.map(nPos) : null;
            const liveFlags = sDetached.ok ? sDetached.v.map(live) : null;
            if (sDetached.ok) sDetached.v.forEach((r, idx) => destroyLikeUniWeave(r, idx ? hostB : detachedHost));
            out.gridRemovedDetachedTarget = {
                grid: outcome(sDetached),
                shown,
                liveFlags,
                detachedConnected: detachedHost.isConnected,
                disposedAll: sDetached.ok ? sDetached.v.every((r) => !!r._disposed) : false,
            };
        } finally {
            g.restore();
            detachedHost.remove();
            clear(); clear(hostB);
        }
    }
}

// UNIWEAVE'S MOUNT EFFECT, copied from uniweave-web b713d758
// (frontend/src/components/lab/Py2DmolStage.tsx, the effect at L261-L443 with its
// stale-resolve branch at L315-L320 and its catch at L412-L418): a big
// structure goes to showAsync, the reader picks another before it parses, and
// the next one is small enough for show().
{
    const stage = { viewerRef: null, events: [], libError: null };
    const effect = (structureText, useWorker) => {
        const st = { cancelled: false };
        st.done = Promise.resolve().then(async () => {
            if (st.cancelled) return;
            destroyLikeUniWeave(stage.viewerRef, host); stage.viewerRef = null;
            const viewer = useWorker ? await py2Dmol.showAsync(host, structureText, UW)
                                     : py2Dmol.show(host, structureText, UW);
            if (st.cancelled) { stage.events.push('stale mount resolved -> destroy'); destroyLikeUniWeave(viewer, host); return; }
            stage.viewerRef = viewer; stage.events.push('committed ' + nPos(viewer));
        }).catch((err) => {
            if (!st.cancelled) stage.libError = String(err && err.name);
            else stage.events.push('rejection ignored (cancelled): ' + (err && err.name));
        });
        st.cleanup = () => { st.cancelled = true; destroyLikeUniWeave(stage.viewerRef, host); stage.viewerRef = null; };
        return st;
    };
    const e1 = effect(big, true);
    await sleep(0);
    e1.cleanup();
    const e2 = effect(B, false);
    await e2.done; await e1.done; await sleep(50); await raf();
    out.uniweave = { events: stage.events, libError: stage.libError, shown: nPos(stage.viewerRef),
        viewerLive: live(stage.viewerRef), canvases: host.querySelectorAll('canvas').length };
    destroyLikeUniWeave(stage.viewerRef, host);
}
out.errors = errors();

// A HOST THAT DOES NOT CATCH, last: what it sees now is an unhandled rejection.
{
    const before = window.__testErrors.length;
    py2Dmol.showAsync(host, big, UW);
    const rB = py2Dmol.show(host, B, UW);
    await until(() => window.__testErrors.length > before || nPos(reg()) === 2505, 5000).catch(() => {});
    await sleep(100);
    out.fireAndForget = { pageErrors: window.__testErrors.slice(before), shown: nPos(reg()), newerLive: live(rB) };
    clear();
}
return out;
"""]


def collect_garbage(ws):
    """A full collection, asked for over CDP. NOT gc() from the page: called
    from the page's own JavaScript, a collection runs with that JavaScript on
    the stack, which Blink scans conservatively. Measured that way, one run in
    five kept two or three disposed renderers alive through five seconds of
    repeated calls, and the inspector's collection, run from an empty stack,
    freed them at once."""
    ws.call("HeapProfiler.collectGarbage")
    ws.call("HeapProfiler.collectGarbage")


def run_page(ws, port, steps, instrument=False, what=""):
    """A fresh page, then each step evaluated in it, with a collection between
    one step and the next; the results are merged. A fresh page is a fresh
    worker pool and fresh module state, so sections cannot leak into each
    other."""
    q = "?instrument=1" if instrument else ""
    ws.call("Page.navigate", url=f"http://127.0.0.1:{port}{PAGE_PATH}{q}")
    cdp.wait_for(ws, "document.readyState === 'complete' && !!window.py2Dmol && !!window.py2dmolWorkers",
                 timeout=45, what=f"{what} page ready")
    out = {}
    for i, body in enumerate(steps):
        if i:
            collect_garbage(ws)
        expr = ("(async () => {\n" + HELPERS.replace("__BENIGN__", json.dumps(list(BENIGN)))
                + body + "\n})()")
        out.update(cdp.evaluate(ws, expr))
    return out


def check_retention(res):
    a, r = res["afterChanges"], res["resize"]
    print(f"   retention: {a['mounts']} structure changes, {a['disposedAlive']} disposed renderers alive,"
          f" heap {a['heapMB']} MB against {res['heapBaselineMB']} MB at the start;"
          f" resize: {r['renderCallsOnDisposed']} render calls on disposed renderers")
    assert res["shownLast"] == 2400, f"the last mount did not show the structure it was given: {res['shownLast']}"
    # At most one: the host keeps a reference to the viewer mounted last
    # (el._py2dmolRenderer), until the next mount replaces it.
    assert a["disposedAlive"] <= 1, f"R3: disposed renderers are still alive after {a['mounts']} changes: {a}"
    assert res["afterResize"]["disposedAlive"] <= 1, f"R3: disposed renderers alive after a resize: {res['afterResize']}"
    grew = a["heapMB"] - res["heapBaselineMB"]
    assert grew < 8, f"R3: the heap grew {grew:.1f} MB over {a['mounts']} structure changes: {res}"
    assert r["renderCallsOnDisposed"] == 0 and r["framesOnDisposed"] == 0, (
        f"R3: a resize ran renders on disposed renderers: {r}")
    assert res["directRenderOnDisposed"]["framesOnDisposed"] == 0, (
        f"render() on a disposed renderer still drew: {res['directRenderOnDisposed']}")
    s = res["second"]
    assert s["stalls"] == 0 and s["drewAfterResize"], f"the second viewer stopped drawing: {s}"
    assert not s["disposed"] and s["registered"] and s["gpuDrewLastFrame"], f"the second viewer was disturbed: {s}"
    assert res["glError"] in (0, None), f"WebGL error after the churn: {res['glError']}"
    assert not res["errors"], f"page errors: {res['errors']}"


def check_listeners(res):
    took = res["controlsMountTakes"]
    print("   controls mount takes:", json.dumps(took, sort_keys=True))
    print("   after dispose:", json.dumps(res["controlsAfterDispose"]),
          "| after 12 mounts and the last dispose:", json.dumps(res["controlsAfterFinalDispose"]),
          f"| {res['controlsDisposedAlive']} of 12 disposed renderers alive")
    # What the probe of R4 counted, and three it did not: the five capture
    # listeners the selection panel puts on the host and the slider readout's
    # document listener held a disposed renderer each as well. If a mount
    # stops taking one of these, the checks below pass for the wrong reason.
    for k in ("window:mouseup", "document:fullscreenchange", "document:click",
              "document:py2dmol-residue-selection-change", "document:pointerup",
              "#hostA:click:capture", "observers:mutation on body", "observers:resize", "channels:open"):
        assert took.get(k, 0) >= 1, f"a controls mount no longer takes {k}; update this check: {took}"
    assert not res["controlsAfterDispose"], (
        f"R4: dispose() left subscriptions behind: {res['controlsAfterDispose']}")
    assert res["controls12Mounts"] == took, (
        f"R4: subscriptions grow with remounts: {res['controls12Mounts']} against one mount's {took}")
    assert not res["controlsAfterFinalDispose"], (
        f"R4: twelve mounts left subscriptions behind: {res['controlsAfterFinalDispose']}")
    # One may stay: the host keeps the viewer mounted last (el._py2dmolRenderer).
    assert res["controlsDisposedAlive"] <= 1, (
        f"R4: {res['controlsDisposedAlive']} of 12 disposed controls renderers are still alive")
    m = res["mouseup"]
    assert m["liveFlagCleared"] and not m["disposedFlagCleared"], f"R4: a window mouseup reached a disposed renderer: {m}"
    assert res["callbacksPerMutationOneLive"] >= 1, "the body observers saw nothing; the probe node is not reaching them"
    assert res["callbacksPerMutationAfter12"] == res["callbacksPerMutationOneLive"], (
        f"R4: one DOM change runs more observer callbacks after remounts: "
        f"{res['callbacksPerMutationOneLive']} -> {res['callbacksPerMutationAfter12']}")
    assert res["callbacksPerMutationNoneLive"] == 0, (
        f"R4: observers of disposed viewers still run: {res['callbacksPerMutationNoneLive']} callbacks")
    print("   bare mount takes:", json.dumps(res["bareMountTakes"], sort_keys=True),
          "| after dispose:", json.dumps(res["bareAfterDispose"]))
    assert res["bareMountTakes"].get("observers:resize", 0) >= 1, f"a bare mount no longer observes its host: {res['bareMountTakes']}"
    assert not res["bareAfterDispose"] and not res["bareAfterFinalDispose"], (
        f"R3: a bare mount left subscriptions behind: {res['bareAfterDispose']} / {res['bareAfterFinalDispose']}")
    b = res["bareResizeAfterDispose"]
    assert b["renders"] == 0 and b["resizes"] == 0, f"R3: a resize reached a disposed bare renderer: {b}"
    assert not res["final"], f"subscriptions left on the page: {res['final']}"
    gf = res["gridFailedParse"]
    assert gf["rejected"] and gf["canvasesA"] == 0 and gf["canvasesB"] == 0, f"failed grid mounted partial cells: {gf}"
    assert not gf["leaked"], f"failed grid leaked listeners/observers: {gf}"
    assert gf["recovered"] == [True, True] and not gf["afterRecoverDispose"], f"subsequent grid failed/leaked: {gf}"
    gs = res["gridRemovedStringListeners"]
    assert gs["error"] and "missing target" in gs["error"] and gs["canvasesB"] == 0 and not gs["leaked"], (
        f"removed string target grid leaked or did not fail with missing target: {gs}"
    )
    gd = res["gridRemovedDetachedListeners"]
    assert gd["result"] and gd["result"]["resolved"] == 2 and gd["result"]["detachedConnected"] is False, (
        f"detached element target grid behaved unexpectedly: {gd}"
    )
    assert not gd["leaked"], f"detached element target grid leaked listeners/observers after dispose: {gd}"
    assert not res["errors"], f"page errors: {res['errors']}"


def check_mounts(res):
    cold, warm = res["naturalCold"], res["naturalWarm"]
    print(f"   cold pool (workers before: {cold['workersBefore']}): settled {cold['order']}, big {cold['big']},"
          f" newer {cold['newer']}, shown {cold['shown']}")
    print("   warm pool:", "; ".join(f"{r['order']} -> {r['shown']}" for r in warm))
    for name in ("newerFirst", "olderFirst", "asyncThenSync", "gridSuperseded", "gridPlain",
                 "gridSameElementTwice", "gridFailedParse", "gridRemovedStringTarget",
                 "gridRemovedDetachedTarget", "uniweave", "fireAndForget"):
        print(f"   {name}:", json.dumps(res[name], sort_keys=True))
    assert cold["workersBefore"] == 0, f"the cold case ran on a warm pool: {res['statsBefore']}"
    for case in [cold] + warm:
        assert case["shown"] == 142 and case["newerLive"], f"R2: the newer request is not what the element shows: {case}"
        assert case["big"] == "AbortError" and case["newer"] == "resolved", f"R2: the superseded call did not reject with AbortError: {case}"
    n = res["newerFirst"]
    assert n["shownAfterNewer"] == 142 and n["shown"] == 142 and n["newerLive"], f"R2: the older parse resolving last replaced the newer viewer: {n}"
    assert n["newer"] == "resolved" and n["older"] == "AbortError", f"R2: the superseded call did not reject with AbortError: {n}"
    assert "superseded" in (n["olderMessage"] or ""), f"the AbortError does not say why: {n}"
    o = res["olderFirst"]
    assert o["shownAfterOlder"] is None and o["shown"] == 142 and o["newerLive"], (
        f"a superseded call that finished first still mounted: {o}")
    assert o["newer"] == "resolved" and o["older"] == "AbortError", f"the superseded call did not reject with AbortError: {o}"
    a = res["asyncThenSync"]
    assert a["shown"] == 142 and a["newerLive"] and a["older"] == "AbortError", f"R2: an async call replaced the sync one after it: {a}"
    g = res["gridSuperseded"]
    assert g["grid"] == "AbortError" and g["shownA"] == 142 and g["newerLive"] and g["canvasesB"] == 0, (
        f"R2: a superseded grid mounted: {g}")
    assert res["gridPlain"] == {"grid": "resolved", "shown": [142, 393], "live": [True, True]}, (
        f"a grid nobody superseded did not mount: {res['gridPlain']}")
    assert res["gridSameElementTwice"] == {"grid": "resolved", "shown": 142}, (
        f"a grid naming one element twice superseded itself: {res['gridSameElementTwice']}")
    gfp = res["gridFailedParse"]
    assert gfp["invalid"] == "Error" and gfp["blank"] == "Error" and gfp["canvasesDuringFail"] == 0, (
        f"failed grid parse did not reject cleanly: {gfp}")
    assert gfp["afterGrid" if "afterGrid" in gfp else "afterFail"] == "resolved", gfp
    assert gfp["afterShown"] == [142, 393] and gfp["afterLive"] == [True, True], (
        f"subsequent mount after failed grid failed: {gfp}")
    grs = res["gridRemovedStringTarget"]
    assert grs["grid"] == "Error" and "missing target" in (grs["message"] or "") and grs["canvasesBOnFail"] == 0, (
        f"removed string target did not reject cleanly with missing target: {grs}")
    assert grs["afterGrid"] == "resolved" and grs["afterShown"] == [142, 393], (
        f"subsequent mount after removed string target failed: {grs}")
    grd = res["gridRemovedDetachedTarget"]
    assert grd["grid"] == "resolved" and grd["shown"] == [393, 142] and grd["detachedConnected"] is False and grd["disposedAll"], (
        f"detached element reference during mountGridAsync behaved unexpectedly: {grd}")
    u = res["uniweave"]
    assert u["libError"] is None, f"UniWeave's mount effect would show an error: {u}"
    assert u["viewerLive"] and u["shown"] == 142 and u["canvases"] >= 1, f"UniWeave's mount effect lost the new viewer: {u}"
    assert u["events"] == ["committed 142", "rejection ignored (cancelled): AbortError"], f"unexpected mount effect events: {u}"
    f = res["fireAndForget"]
    assert f["shown"] == 142 and f["newerLive"], f"R2: an uncaught older call replaced the newer viewer: {f}"
    assert len(f["pageErrors"]) == 1 and f["pageErrors"][0].startswith("unhandledrejection: AbortError"), (
        f"a superseded call nobody catches should surface as one unhandled AbortError: {f}")
    assert not res["errors"], f"page errors: {res['errors']}"


def main():
    httpd, http_port = start_server()
    cdp_port = free_port()
    profile = tempfile.mkdtemp(prefix="py2dmol_lifetime_")
    proc = None
    ws = None
    results = {}
    try:
        proc, ws = cdp.launch(
            cdp_port,
            profile,
            extra_args=[
                "--no-sandbox",
                "--use-gl=angle",
                "--use-angle=swiftshader",
                "--enable-webgl",
                "--ignore-gpu-blocklist",
                # heap sizes that move with the heap
                "--enable-precise-memory-info",
            ],
        )
        ws.s.settimeout(240)
        ws.call("Page.enable")
        ws.call("Runtime.enable")
        ws.call("HeapProfiler.enable")
        ws.call("Emulation.setDeviceMetricsOverride", width=1000, height=700, deviceScaleFactor=1, mobile=False)
        results["retention"] = run_page(ws, http_port, RETENTION, what="retention")
        results["listeners"] = run_page(ws, http_port, LISTENERS, instrument=True, what="listeners")
        results["mounts"] = run_page(ws, http_port, MOUNTS, what="mounts")
    finally:
        if ws and ws.s:
            try:
                ws.s.close()
            except Exception:
                pass
        if proc:
            try:
                proc.kill()
                proc.wait(timeout=5)
            except Exception:
                pass
        shutil.rmtree(profile, ignore_errors=True)
        httpd.shutdown()
        httpd.server_close()

    if "--dump" in sys.argv:
        print(json.dumps(results, indent=1, sort_keys=True))
    failed = []
    for name, check, what in (
        ("retention", check_retention,
         "dispose(): 20 structure changes keep at most one renderer, the heap flat, no render after a resize, a second viewer drawing (R3)"),
        ("listeners", check_listeners,
         "dispose(): every listener, observer and channel a mount takes is given back, with controls and without (R4)"),
        ("mounts", check_mounts,
         "the latest request on an element wins, and a superseded call rejects with AbortError (R2)"),
    ):
        try:
            check(results[name])
            print("PASS", what)
        except AssertionError as e:
            failed.append(name)
            print("FAIL", what)
            print("     ", e)
    if failed:
        print("lifetime_browser: FAILED", ", ".join(failed))
        sys.exit(1)
    print("lifetime_browser: ok")


if __name__ == "__main__":
    main()
