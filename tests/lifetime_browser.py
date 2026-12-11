"""What a viewer takes from the page, and gives back: headless WebGL2 checks.

A mount takes things that outlive it, and the first of them is an observer on
the host element. Its callback holds the renderer, so while it stays connected
a disposed viewer stays alive, with its frames and its canvas, and is called
into. Measured on 8a76624: twenty structure changes on one element left twenty
disposed renderers alive, the heap at 44 MB against 9 MB, and one resize then
ran 21 renders on them (finding R3).

The page loads the COMMITTED embed bundle,
py2Dmol/resources/bundles/py2Dmol.embed.min.js, so rebuild it after a source
change (python3 tools/bundle.py build embed). The structures are generated in
the page, so nothing here needs a fixture file or a sibling checkout.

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
<script src="__BUNDLE__"></script>
</body></html>
"""


class Handler(http.server.SimpleHTTPRequestHandler):
    def log_message(self, format, *args):
        pass

    def do_GET(self):
        if self.path.partition("?")[0] == PAGE_PATH:
            body = PAGE.replace("__BUNDLE__", BUNDLE).encode("utf-8")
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

def collect_garbage(ws):
    """A full collection, asked for over CDP. NOT gc() from the page: called
    from the page's own JavaScript, a collection runs with that JavaScript on
    the stack, which Blink scans conservatively. Measured that way, one run in
    five kept two or three disposed renderers alive through five seconds of
    repeated calls, and the inspector's collection, run from an empty stack,
    freed them at once."""
    ws.call("HeapProfiler.collectGarbage")
    ws.call("HeapProfiler.collectGarbage")


def run_page(ws, port, steps, what=""):
    """A fresh page, then each step evaluated in it, with a collection between
    one step and the next; the results are merged. A fresh page is a fresh
    worker pool and fresh module state, so sections cannot leak into each
    other."""
    ws.call("Page.navigate", url=f"http://127.0.0.1:{port}{PAGE_PATH}")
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
