"""Clip-sync draw count and staged embed host-interface checks in headless WebGL2.

Ports p3g_clip_sync_draws.js into an automated browser check against the staged
py2Dmol.embed.min.js bundle:
1. Unchanged clip sync (setClipSlab + setClipFade + render) draws once
   (drawsPerApply === 1, not 3), both directly and inside v.batch().
2. Changed clip sync inside v.batch() draws once, and repeating unchanged
   normalized clip inputs (crossed slabs, clamped fade, nulls) emits 0 draws.
3. All declared host-interface methods exist on the staged embed bundle and
   camera clip tuples [near, far, fade] | null round-trip cleanly while
   object-form { near, far, fade } clips are rejected.

Run:
    ./tools/staged.sh python3 tests/clip_sync_draws_browser.py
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
PAGE_PATH = "/__clip_sync_draws__.html"

PAGE = """<!doctype html>
<html><head><meta charset="utf-8"><title>py2Dmol clip sync draws</title>
<style>
body { margin: 0; }
.host { width: 360px; height: 280px; position: relative; display: inline-block; vertical-align: top; }
</style>
</head><body>
<div id="hostA" class="host"></div><div id="hostB" class="host"></div>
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
window.__makeCIF = (n, tag) => {
    const L = ['data_' + tag, 'loop_', '_atom_site.group_PDB', '_atom_site.id', '_atom_site.type_symbol',
        '_atom_site.label_atom_id', '_atom_site.label_comp_id', '_atom_site.label_asym_id',
        '_atom_site.label_seq_id', '_atom_site.Cartn_x', '_atom_site.Cartn_y', '_atom_site.Cartn_z',
        '_atom_site.B_iso_or_equiv'];
    let id = 1;
    const f = (v) => v.toFixed(3);
    for (let i = 0; i < n; i++) {
        const ang = i * 1.745;
        const x = 2.3 * Math.cos(ang), y = 2.3 * Math.sin(ang), z = i * 1.5;
        const seq = i + 1;
        L.push(['ATOM', id++, 'C', 'CA', 'ALA', 'A', seq, f(x), f(y), f(z), '90.0'].join(' '));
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
        path, _, _ = self.path.partition("?")
        if path == PAGE_PATH:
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


PROBE_JS = r"""(async () => {
    const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
    const raf = () => new Promise((r) => requestAnimationFrame(() => r()));
    const hostA = document.getElementById('hostA');
    const hostB = document.getElementById('hostB');
    const cif = window.__makeCIF(64, 'p3g');
    const opts = { controls: false, play: false, box: false, rotate: false };

    const v = py2Dmol.show(hostA, cif, opts);
    await raf(); await sleep(120); await raf();

    const api = {
        show: typeof py2Dmol.show === 'function',
        showAsync: typeof py2Dmol.showAsync === 'function',
        mountGridAsync: typeof py2Dmol.mountGridAsync === 'function',
        syncCameras: typeof py2Dmol.syncCameras === 'function',
        setClipSlab: typeof v.setClipSlab === 'function',
        setClipFade: typeof v.setClipFade === 'function',
        getCamera: typeof v.getCamera === 'function',
        setCamera: typeof v.setCamera === 'function',
        exportCameraJSON: typeof v.exportCameraJSON === 'function',
        importCameraJSON: typeof v.importCameraJSON === 'function',
        batch: typeof v.batch === 'function',
        dispose: typeof v.dispose === 'function',
    };

    let draws = 0;
    const orig = v._renderToContext.bind(v);
    v._renderToContext = function (...a) {
        draws++;
        return orig(...a);
    };

    const snap = { clipNear: v.clipNear, clipFar: v.clipFar, clipFade: v.clipFade };
    const apply = () => {
        if (snap.clipNear !== undefined || snap.clipFar !== undefined) {
            v.setClipSlab(snap.clipNear ?? null, snap.clipFar ?? null);
        }
        if (typeof snap.clipFade === 'number' && Number.isFinite(snap.clipFade)) {
            v.setClipFade(snap.clipFade);
        }
        v.render('camera-sync');
    };
    const count = (fn, n) => {
        draws = 0;
        for (let i = 0; i < n; i++) fn();
        return draws / n;
    };

    const drawsPerApply = count(apply, 20);
    const drawsPerApplyInsideBatch = count(() => v.batch(apply), 20);
    const drawsPerPlainRender = count(() => v.render('camera-sync'), 20);

    // Changed clip wrapped in batch() must also draw once, and repeating the same values draws 0 extra.
    let step = 0;
    const drawsPerChangedApplyInsideBatch = count(() => {
        step++;
        v.batch(() => {
            v.setClipSlab(10 + step, -10 - step);
            v.setClipFade((step % 5) * 0.1 + 0.05);
            v.render('camera-sync');
        });
    }, 10);

    v.setClipSlab(12, -12);
    v.setClipFade(0.35);
    draws = 0;
    v.setClipSlab(12, -12);
    const noopSlabDraws = draws;
    v.setClipFade(0.35);
    const noopFadeDraws = draws;
    v.setClipSlab(12, -12);
    v.setClipFade(0.35);
    v.render('camera-sync');
    const repeatChangedApplyDraws = draws;

    // Crossed/clamped normalization: first call changes and draws once, repeated normalized call draws 0.
    draws = 0;
    v.setClipSlab(-100, 50);
    const crossedFirstDraws = draws;
    draws = 0;
    v.setClipSlab(-100, 50);
    const crossedRepeatDraws = draws;

    draws = 0;
    v.setClipFade(4);
    const clampedFadeFirstDraws = draws;
    draws = 0;
    v.setClipFade(1);
    const clampedFadeRepeatDraws = draws;

    // [near, far, fade] | null camera round-trip & object-form rejection
    v.setClipSlab(14, -14);
    v.setClipFade(0.25);
    const camWithClip = v.getCamera();
    const jsonWithClip = v.exportCameraJSON(false);
    v.setClipSlab(null, null);
    v.setClipFade(0.1);
    const camWithoutClip = v.getCamera();
    const importedClipOk = v.importCameraJSON(jsonWithClip, { animate: false });
    const camRestoredClip = v.getCamera();

    // [null, null, fade] clears slab and sets fade cleanly
    const tupleNullSlabOk = v.setCamera(
        { v: 1, rotation: [[1, 0, 0], [0, 1, 0], [0, 0, 1]], zoom: 1.5, ortho: 0.5, clip: [null, null, 0.4] },
        { animate: false }
    );
    const camAfterNullTuple = v.getCamera();
    const fadeAfterNullTuple = v.clipFade;

    // Object-form clip must be rejected without clobbering active camera state
    const badObjSetOk = v.setCamera(
        { v: 1, rotation: [[1, 0, 0], [0, 1, 0], [0, 0, 1]], zoom: 2.2, ortho: 0.5, clip: { near: 10, far: -10, fade: 0.2 } },
        { animate: false }
    );
    const badObjJsonOk = v.importCameraJSON(
        JSON.stringify({ v: 1, rotation: [[1, 0, 0], [0, 1, 0], [0, 0, 1]], zoom: 2.2, ortho: 0.5, clip: { near: 10, far: -10, fade: 0.2 } }),
        { animate: false }
    );
    const zoomAfterRejected = v.getCamera().zoom;

    // syncCameras propagates camera + clip to follower with 1 draw per broadcast
    const v2 = py2Dmol.show(hostB, cif, opts);
    await raf();
    let v2Draws = 0;
    const orig2 = v2._renderToContext.bind(v2);
    v2._renderToContext = function (...a) {
        v2Draws++;
        return orig2(...a);
    };
    const stopSync = py2Dmol.syncCameras([v, v2]);
    v2Draws = 0;
    v.setCamera(
        { v: 1, rotation: [[0, -1, 0], [1, 0, 0], [0, 0, 1]], zoom: 1.75, ortho: 0.4, clip: [9, -9, 0.2] },
        { animate: false }
    );
    const syncV2Draws = v2Draws;
    const syncV2Cam = v2.getCamera();
    stopSync.dispose();

    v.dispose();
    v2.dispose();
    hostA.innerHTML = '';
    hostB.innerHTML = '';

    return {
        api,
        defaults: { clipNear: snap.clipNear, clipFar: snap.clipFar, clipFade: snap.clipFade },
        drawsPerApply,
        drawsPerApplyInsideBatch,
        drawsPerPlainRender,
        drawsPerChangedApplyInsideBatch,
        noopSlabDraws,
        noopFadeDraws,
        repeatChangedApplyDraws,
        crossedFirstDraws,
        crossedRepeatDraws,
        clampedFadeFirstDraws,
        clampedFadeRepeatDraws,
        camWithClip,
        camWithoutClip,
        importedClipOk,
        camRestoredClip,
        tupleNullSlabOk,
        camAfterNullTuple,
        fadeAfterNullTuple,
        badObjSetOk,
        badObjJsonOk,
        zoomAfterRejected,
        syncV2Draws,
        syncV2Cam,
        errors: window.__testErrors,
    };
})()"""


def main():
    httpd, http_port = start_server()
    cdp_port = free_port()
    profile = tempfile.mkdtemp(prefix="py2dmol_clip_sync_")
    proc = None
    ws = None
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
            ],
        )
        ws.s.settimeout(120)
        ws.call("Page.enable")
        ws.call("Runtime.enable")
        ws.call("Emulation.setDeviceMetricsOverride", width=900, height=640, deviceScaleFactor=1, mobile=False)
        ws.call("Page.navigate", url=f"http://127.0.0.1:{http_port}{PAGE_PATH}")
        cdp.wait_for(ws, "document.readyState === 'complete' && !!window.py2Dmol", timeout=45, what="clip sync page")
        res = cdp.evaluate(ws, PROBE_JS)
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
        print(json.dumps(res, indent=1, sort_keys=True))

    for k, ok in res["api"].items():
        assert ok, f"missing declared embed API member: {k}"

    assert res["drawsPerApply"] == 1, (
        f"PF14 regression: expected drawsPerApply === 1, got {res['drawsPerApply']}"
    )
    assert res["drawsPerApplyInsideBatch"] == 1, (
        f"expected drawsPerApplyInsideBatch === 1, got {res['drawsPerApplyInsideBatch']}"
    )
    assert res["drawsPerPlainRender"] == 1, (
        f"expected drawsPerPlainRender === 1, got {res['drawsPerPlainRender']}"
    )
    assert res["drawsPerChangedApplyInsideBatch"] == 1, (
        f"expected batched changed clip apply === 1 draw, got {res['drawsPerChangedApplyInsideBatch']}"
    )
    assert res["noopSlabDraws"] == 0, f"unchanged setClipSlab drew {res['noopSlabDraws']} times"
    assert res["noopFadeDraws"] == 0, f"unchanged setClipFade drew {res['noopFadeDraws']} times"
    assert res["repeatChangedApplyDraws"] == 1, (
        f"repeat unchanged apply drew {res['repeatChangedApplyDraws']} times"
    )
    assert res["crossedFirstDraws"] == 1 and res["crossedRepeatDraws"] == 0, (
        f"crossed normalization draws wrong: {res['crossedFirstDraws']}/{res['crossedRepeatDraws']}"
    )
    assert res["clampedFadeFirstDraws"] == 1 and res["clampedFadeRepeatDraws"] == 0, (
        f"clamped fade normalization draws wrong: {res['clampedFadeFirstDraws']}/{res['clampedFadeRepeatDraws']}"
    )

    assert res["camWithClip"]["clip"] == [14, -14, 0.25], f"bad clip tuple: {res['camWithClip']}"
    assert res["camWithoutClip"]["clip"] is None, f"expected null clip: {res['camWithoutClip']}"
    assert res["importedClipOk"] is True
    assert res["camRestoredClip"]["clip"] == [14, -14, 0.25], f"clip round-trip failed: {res['camRestoredClip']}"
    assert res["tupleNullSlabOk"] is True
    assert res["camAfterNullTuple"]["clip"] is None, f"[null, null, fade] must normalize clip to null: {res['camAfterNullTuple']}"
    assert abs(res["fadeAfterNullTuple"] - 0.4) < 1e-6, f"expected clipFade 0.4, got {res['fadeAfterNullTuple']}"
    assert res["badObjSetOk"] is False and res["badObjJsonOk"] is False, "object-form clip must be rejected"
    assert abs(res["zoomAfterRejected"] - 1.5) < 1e-6, "rejected camera mutated active state"
    assert res["syncV2Draws"] == 1, f"syncCameras follower drew {res['syncV2Draws']} times"
    assert res["syncV2Cam"]["clip"] == [9, -9, 0.2], f"syncCameras failed to propagate clip: {res['syncV2Cam']}"
    assert not res["errors"], f"page errors: {res['errors']}"

    print(
        f"clip_sync_draws_browser: ok (drawsPerApply={res['drawsPerApply']}, "
        f"batched={res['drawsPerApplyInsideBatch']}, plain={res['drawsPerPlainRender']}, "
        f"syncV2={res['syncV2Draws']})"
    )


if __name__ == "__main__":
    main()
