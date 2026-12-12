"""A LIVE add() IN PYTHON COSTS THE SAME AT FRAME 12,000 AS AT 2,000.

    python3 tests/live_python.py

The browser half of the ProteinEBM report is tests/live_stream.py; this is the
kernel half. Every live add() packs the object's metadata to see what changed,
and that walked EVERY frame for the colours set_color(frame=N) writes - so
add() n cost n: on Colab, seconds per thousand adds by 18,000 frames. The scan
is resumed per object now (viewer.py, _object_metadata), and set_color resets
it, being the one thing that rewrites a frame already counted.

Two halves: the frame colours the live path packs are exactly what a full
rescan finds, through adds, set_color(frame=), a colour cleared, replace() of
a plain and of a coloured last frame, and a second object; and 1,000 add()s at
~12,000 frames cost under twice what 1,000 at ~2,000 do (before: about 3x).
No browser; IPython is stubbed, and so is Gemmi when it is not installed,
because only add_pdb() reads it and nothing here parses a file.

The timed bursts run with the cyclic garbage collector frozen and off. A full
collection walks every tracked object, and 12,000 frames are many more objects
than 2,000, so with the collector running a late add() measured 2.2x to 3.3x
an early one on Python 3.11 and 3.12 whatever add() itself did, and the file
failed on code that was right. With the collector off the ratio is 1.0. What
this measures is add()'s own walk, which the collector cannot hide.
"""
import gc, json, os, re, shutil, subprocess, sys, tempfile, types
_REC = None
ip = types.ModuleType("IPython"); disp = types.ModuleType("IPython.display")
class _H:
    def __init__(s, data=None, *a, **k): s.data = data
class _Handle:
    def __init__(s, display_id=None): s.display_id = display_id
    def update(s, obj, *a, **k):
        if _REC is not None:
            _REC.append(("update", s.display_id, getattr(obj, "data", str(obj))))
for n in ("HTML", "Javascript"): setattr(disp, n, _H)
def _disp(obj, *a, display_id=None, **k):
    if _REC is not None:
        _REC.append(("display", display_id, getattr(obj, "data", str(obj))))
    return _Handle(display_id)
disp.display = _disp; disp.update_display = lambda *a, **k: None
ip.display = disp; ip.get_ipython = lambda: None
sys.modules["IPython"] = ip; sys.modules["IPython.display"] = disp
try:
    import gemmi  # noqa: F401
except ImportError:
    sys.modules["gemmi"] = types.ModuleType("gemmi")
import os
if not os.environ.get("PY2DMOL_TEST_INSTALLED"):
    sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
import numpy as np, py2Dmol
from py2Dmol._notebook_publisher import (
    OP_APPEND,
    OP_METADATA_PATCH,
    OP_REPLACE_ALL,
    OP_REPLACE_LAST,
)

_PAYLOAD_RE = re.compile(r"\(function\(\)\{const p=(\{.*?\});const (f|obj)=", re.S)

def _payload_of(html):
    if len(html) > 200000:
        return "VIEWER-HTML", None
    m = _PAYLOAD_RE.search(html)
    if not m:
        return "VIEWER-HTML", None
    return ("REPLACE" if m.group(2) == "obj" else "INCREMENTAL"), json.loads(m.group(1))

_REC = []
v = py2Dmol.view(persistence=False); v.show()
_REC.clear()
_SIM_FRAMES = {}
_PATCH_LOG = []

def brute(obj):
    return {str(i): f["color"] for i, f in enumerate(obj["frames"]) if isinstance(f, dict) and f.get("color") is not None}

def _apply_emitted():
    for _, _, html in _REC:
        kind, p = _payload_of(html)
        if p is None:
            continue
        if kind == "INCREMENTAL":
            for oname, fl in (p.get("frames") or {}).items():
                _SIM_FRAMES.setdefault(oname, []).extend(copy.deepcopy(fl))
            for oname, meta in (p.get("meta") or {}).items():
                if "frame_colors" in meta:
                    print("FAIL incremental payload still carried full frame_colors map")
                    sys.exit(1)
                if "frame_colors_patch" in meta:
                    _PATCH_LOG.append((oname, meta["frame_colors_patch"]))
                    frames = _SIM_FRAMES.setdefault(oname, [])
                    for idx_s, col in meta["frame_colors_patch"].items():
                        idx = int(idx_s)
                        if col is None:
                            frames[idx].pop("color", None)
                        else:
                            frames[idx]["color"] = copy.deepcopy(col)
        elif kind == "REPLACE":
            oname = p.get("object") or "0"
            frames = _SIM_FRAMES.setdefault(oname, [])
            if frames:
                frames[-1] = copy.deepcopy(p["frame"])
            else:
                frames.append(copy.deepcopy(p["frame"]))
    _REC.clear()

import copy
def check(tag):
    _apply_emitted()
    if v._dirty_frame_colors:
        print(f"FAIL _dirty_frame_colors not drained after {tag}: {v._dirty_frame_colors}")
        sys.exit(1)
    for obj in v.objects:
        if "frame_colors" in v._object_metadata(obj):
            print(f"FAIL _object_metadata(obj) still emits frame_colors after {tag}")
            sys.exit(1)
        got = {str(i): f["color"] for i, f in enumerate(_SIM_FRAMES.get(obj.get("name"), [])) if f.get("color") is not None}
        want = brute(obj)
        if got != want:
            print("FAIL frame_colors after %s on %s: delivered %s, a rescan finds %s" % (tag, obj.get("name"), got, want)); sys.exit(1)

x = np.random.rand(6, 3) * 10
for i in range(10):
    v.add(x + i, chains=["A"] * 6); check(f"add {i}")
k0 = len(_PATCH_LOG)
v.set_color("red", frame=3); check("set frame 3")
if _PATCH_LOG[k0:] != [("0", {"3": {"type": "literal", "value": "red"}})]:
    print("FAIL set_color(frame=3) patch:", _PATCH_LOG[k0:]); sys.exit(1)
k0 = len(_PATCH_LOG)
for i in range(5): v.add(x, chains=["A"] * 6); check("add after")
if _PATCH_LOG[k0:]:
    print("FAIL plain add() emitted frame_colors_patch:", _PATCH_LOG[k0:]); sys.exit(1)
k0 = len(_PATCH_LOG)
v.set_color(None, frame=3); check("cleared frame 3")
if _PATCH_LOG[k0:] != [("0", {"3": None})]:
    print("FAIL set_color(None, frame=3) patch:", _PATCH_LOG[k0:]); sys.exit(1)
v.set_color("blue", frame=12); check("frame 12")
v.set_color("teal", chain="A", frame=1); check("chain frame 1")
v.set_color(None, chain="A", frame=1); check("clear chain frame 1")
v.set_color({"frames": {0: "purple"}}); check("legacy frames dict")
v.replace(x * 2); check("replace")
v.set_color("green", frame=v.objects[-1]["frames"].__len__() - 1); check("last frame")
v.replace(x * 3); check("replace a coloured last frame")
v.new_obj()
for i in range(4): v.add(x); check("second object")
v.set_color("orange", frame=1); check("second obj frame 1")
_REC = None
print("frame_colors_patch deltas match a full rescan through every step")

# ...AND WHAT THAT CACHE HOLDS IS LET GO WITH THE OBJECTS. It is keyed by
# id(obj) and keeps the object's frames list, and only set_color emptied it,
# so clear() left every frame of a shown viewer reachable, and a viewer shown
# and cleared in a loop kept them all: about 450 frames after 40 cycles of
# three four-frame objects (fewer than 480 only where an id was reused). load_state replaced the objects and kept the old ones'
# entries the same way.
import contextlib, io, tempfile
def quiet(fn, *a, **k):
    with contextlib.redirect_stdout(io.StringIO()):
        return fn(*a, **k)
def held(view):
    return sum(len(t[0]) for t in view._frame_colors_cache.values())
c = py2Dmol.view(persistence=False); c.show()
for i in range(4): c.add(x + i)
c.clear()
if c._frame_colors_cache or c._dirty_frame_colors:
    print("FAIL clear() on a live viewer left %d colour-cache entries holding %d frames" % (len(c._frame_colors_cache), held(c))); sys.exit(1)
s = py2Dmol.view()
for i in range(4): s.add(x + i)
quiet(s.show); s.clear()
if s._frame_colors_cache or s._dirty_frame_colors:
    print("FAIL clear() after a static show() left %d frames in the colour cache" % held(s)); sys.exit(1)
g = py2Dmol.view()
for cycle in range(1, 41):
    for o in range(3):
        for i in range(4): g.add(x + i, name=f"o{cycle}_{o}")
    quiet(g.show); g.clear()
    if g._frame_colors_cache or g._dirty_frame_colors:
        print("FAIL after %d show-and-clear cycles the colour cache holds %d frames" % (cycle, held(g))); sys.exit(1)
a = py2Dmol.view()
for i in range(4): a.add(x + i)
quiet(a.show)
# the replaced object is kept alive here, so its id cannot be reused by the
# object load_state builds: an entry that survives is then visible as one
old_obj, old_frames = a.objects[0], a.objects[0]["frames"]
path = os.path.join(tempfile.mkdtemp(), "state.json")
quiet(a.save_state, path); quiet(a.load_state, path); os.remove(path)
stale = [k for k, t in a._frame_colors_cache.items()
         if not any(id(o) == k and o["frames"] is t[0] for o in a.objects)]
if stale or any(t[0] is old_frames for t in a._frame_colors_cache.values()) or a._dirty_frame_colors:
    print("FAIL load_state kept %d colour-cache entries of the objects it replaced" % len(stale)); sys.exit(1)
print("clear() and load_state let go of the frames the colour cache held")

import time
w = py2Dmol.view(scatter=True, persistence=False); w.new_obj(scatter_config={"xlabel": "Step", "ylabel": "E"}); w.show()
y = np.random.rand(34, 3) * 10
def burst(n):
    t0 = time.perf_counter()
    for i in range(n):
        w.add(y, scatter=[i, 0.0], align=False)
    return (time.perf_counter() - t0) / n
gc.collect(); gc.freeze(); gc.disable()
try:
    burst(1000); early = burst(1000)
    burst(9000); late = burst(1000)
finally:
    gc.enable(); gc.unfreeze()
print("ms per add(): %.3f at ~2,000 frames, %.3f at ~12,000" % (early * 1e3, late * 1e3))
if late > 2 * early:
    print("FAIL a live add() at ~12,000 frames costs %.1fx one at ~2,000 - it walks the frames already there" % (late / early))
    sys.exit(1)
# --- REPLACE KEEPS THE FRAMES LIST AND REPLACES THE LAST FRAME (S3, Q4) ----
def _tag_coords(tag):
    c = np.zeros((6, 3))
    c[:, 0] = np.arange(6) * 3.8
    c[0, 0] = float(tag)
    return c

def _frame_tags(frames):
    return "".join("?ABCDE"[int(round(f["coords"][0][0]))] for f in frames)

def _sim_browser(entries):
    browser = []
    for _, _, html in entries:
        kind, p = _payload_of(html)
        if p is None:
            continue
        if kind == "INCREMENTAL":
            for fl in (p.get("frames") or {}).values():
                browser.extend("?ABCDE"[int(round(f["coords"][0][0]))] for f in fl)
        elif kind == "REPLACE":
            tag = "?ABCDE"[int(round(p["frame"]["coords"][0][0]))]
            if browser:
                browser[-1] = tag
            else:
                browser.append(tag)
    return "".join(browser)

doc = (py2Dmol.view.replace.__doc__ or "").lower()
if "all frames" in doc or "always 1 frame" in doc or "last frame" not in doc:
    print("FAIL replace() docstring does not describe Q4 replace-last in both modes:", repr(py2Dmol.view.replace.__doc__))
    sys.exit(1)

for persistence in (False, True):
    for named in (False, True):
        kw = {"name": "traj"} if named else {}
        obj_name = "traj" if named else "0"
        _REC = []
        rv = py2Dmol.view(persistence=persistence)
        quiet(rv.show)
        _REC.clear()
        emitted_kinds = []
        for expected_kind, fn, tag in (
            ("INCREMENTAL", rv.add, 1),
            ("INCREMENTAL", rv.add, 2),
            ("INCREMENTAL", rv.add, 3),
            ("REPLACE", rv.replace, 4),
            ("INCREMENTAL", rv.add, 5),
        ):
            n0 = len(_REC)
            quiet(fn, _tag_coords(tag), **kw)
            step_msgs = [_payload_of(e[2])[0] for e in _REC[n0:]]
            if step_msgs != [expected_kind]:
                print(f"FAIL 3-adds-replace-add (persistence={persistence}, named={named}) step tag={tag}: emitted {step_msgs}, want [{expected_kind}]")
                sys.exit(1)
            emitted_kinds.extend(step_msgs)
        py_tags = _frame_tags(rv.objects[0]["frames"])
        br_tags = _sim_browser(_REC)
        if py_tags != "ABDE" or br_tags != "ABDE" or rv.objects[0]["frames"] is not rv._current_object_data:
            print(f"FAIL 3-adds-replace-add (persistence={persistence}, named={named}): py={py_tags!r}, browser={br_tags!r}, aliased={rv.objects[0]['frames'] is rv._current_object_data}")
            sys.exit(1)

        # replace-first -> replace -> add -> add
        _REC = []
        rf = py2Dmol.view(persistence=persistence)
        quiet(rf.show)
        _REC.clear()
        for expected_kind, fn, tag in (
            ("REPLACE", rf.replace, 1),
            ("REPLACE", rf.replace, 2),
            ("INCREMENTAL", rf.add, 3),
            ("INCREMENTAL", rf.add, 4),
        ):
            n0 = len(_REC)
            quiet(fn, _tag_coords(tag), **kw)
            step_msgs = [_payload_of(e[2])[0] for e in _REC[n0:]]
            if step_msgs != [expected_kind]:
                print(f"FAIL replace-first (persistence={persistence}, named={named}) step tag={tag}: emitted {step_msgs}, want [{expected_kind}]")
                sys.exit(1)
        py_tags = _frame_tags(rf.objects[0]["frames"])
        br_tags = _sim_browser(_REC)
        if py_tags != "BCD" or br_tags != "BCD" or rf.objects[0]["frames"] is not rf._current_object_data or rf._sent_frame_count.get(obj_name) != 3:
            print(f"FAIL replace-first (persistence={persistence}, named={named}): py={py_tags!r}, browser={br_tags!r}, aliased={rf.objects[0]['frames'] is rf._current_object_data}, sent={rf._sent_frame_count}")
            sys.exit(1)
_REC = []
sf = py2Dmol.view(persistence=False)
for tag in (1, 2, 3):
    quiet(sf.add, _tag_coords(tag))
quiet(sf.show)
_REC.clear()
quiet(sf.replace, _tag_coords(4))
quiet(sf.add, _tag_coords(5))
sf_msgs = [_payload_of(e[2])[0] for e in _REC]
if sf_msgs != ["REPLACE", "INCREMENTAL"] or _frame_tags(sf.objects[0]["frames"]) != "ABDE" or sf.objects[0]["frames"] is not sf._current_object_data:
    print(f"FAIL static-then-live replace: msgs={sf_msgs}, py={_frame_tags(sf.objects[0]['frames'])!r}, aliased={sf.objects[0]['frames'] is sf._current_object_data}")
    sys.exit(1)
_REC = None
print("replace() keeps the frames list and matches browser replace-last (ABDE / BCD) in both modes")

# PF8 long loop in persistence=False: 1,000 adds each followed by 9 replaces
def _pf8_replace_loop(named):
    marker = f"PF8_UNIQ_{'NAMED' if named else 'UNNAMED'}"
    kw = {"name": "pf8"} if named else {}
    chains = [marker] * 6
    lv = py2Dmol.view(persistence=False)
    quiet(lv.show)
    coords_base = np.zeros((6, 3))
    coords_base[:, 0] = np.arange(6) * 3.8
    t0 = time.perf_counter()
    for step in range(1000):
        quiet(lv.add, coords_base, chains=chains, align=False, **kw)
        for rep in range(9):
            quiet(lv.replace, coords_base, chains=chains, align=False, **kw)
    elapsed = time.perf_counter() - t0
    frames_kept = len(lv.objects[0]["frames"])
    aliased = lv.objects[0]["frames"] is lv._current_object_data
    gc.collect()
    live_lists = [
        obj for obj in gc.get_objects()
        if isinstance(obj, list) and obj and isinstance(obj[0], dict) and obj[0].get("chains") == chains
    ]
    if frames_kept != 1000 or not aliased or len(live_lists) != 1 or live_lists[0] is not lv.objects[0]["frames"]:
        print(f"FAIL PF8 loop (named={named}): kept={frames_kept}, aliased={aliased}, lists={len(live_lists)}")
        sys.exit(1)
    del lv, live_lists
    gc.collect()
    after_lists = [
        obj for obj in gc.get_objects()
        if isinstance(obj, list) and obj and isinstance(obj[0], dict) and obj[0].get("chains") == chains
    ]
    if after_lists:
        print(f"FAIL PF8 loop (named={named}): {len(after_lists)} frame list(s) remained reachable after gc.collect()")
        sys.exit(1)
    return frames_kept, elapsed

for named in (False, True):
    kept, dt = _pf8_replace_loop(named)
    print(f"PF8 replace loop (persistence=False, named={named}): {kept} frames kept in {dt:.3f} s, 0 orphaned lists")

# --- COLOURED STREAMS SEND ONLY CHANGED COLOURS (S5 / U6) ------------------
_REC = None
_STREAM_SIZES = []
_STREAM_MAILBOX_SEQS = []
_MAILBOX_SEQ_RE = re.compile(r'<script id="py2dmol_live_[^"]+" type="application/json"([^>]*)>', re.S)

def _run_coloured_stream(persistence, kind):
    """Stream 12,000 coloured frames (literal or per-position) and measure bytes/time."""
    global _REC
    pos_n = 100
    xyz = np.random.default_rng(1).random((pos_n, 3)) * 30
    if kind == "literal":
        cols = ["red", "#3366cc"]
    else:
        rng_c = np.random.default_rng(7)
        cols = [
            {"position": {p: "#%06x" % int(rng_c.integers(0, 1 << 24)) for p in range(pos_n)}}
            for _ in range(4)
        ]

    sv = py2Dmol.view(persistence=persistence)
    _REC = []
    quiet(sv.show)
    _REC.clear()

    marks = {10, 500, 2000, 12000}
    byte_marks = {}
    total_bytes = 0
    saved_payloads = [] if persistence else None

    def step_burst(start_idx, count, collect_payloads=False):
        nonlocal total_bytes
        t0 = time.perf_counter()
        for offset in range(count):
            idx = start_idx + offset
            _REC.clear()
            sv.add(xyz, color=cols[idx % len(cols)], align=False)
            html = _REC[-1][2]
            b = len(html.encode("utf-8"))
            total_bytes += b
            if idx in marks:
                byte_marks[idx] = b
                if not persistence:
                    m_attr = _MAILBOX_SEQ_RE.search(html)
                    attrs = m_attr.group(1) if m_attr else ""
                    m_dseq = re.search(r'\bdata-seq="(\d+)"', attrs)
                    _, payload_dict = _payload_of(html)
                    if not m_dseq or not payload_dict or int(m_dseq.group(1)) != payload_dict["seq"]:
                        print(f"FAIL mailbox missing/mismatched data-seq at frame {idx}: attrs={attrs!r}")
                        sys.exit(1)
            if collect_payloads and saved_payloads is not None:
                _, payload_dict = _payload_of(html)
                saved_payloads.append(payload_dict)
        return (time.perf_counter() - t0) / count

    gc.collect(); gc.freeze(); gc.disable()
    try:
        step_burst(1, 1000, collect_payloads=True)
        early = step_burst(1001, 1000, collect_payloads=True)   # frames 1,001..2,000
        replay_2k_bytes = total_bytes
        step_burst(2001, 9000)
        late = step_burst(11001, 1000)                         # frames 11,001..12,000
    finally:
        gc.enable(); gc.unfreeze()
    _REC = None

    # Flat bytes/add: only seq digits grow (a few bytes from 2 digits to 5 digits)
    if abs(byte_marks[12000] - byte_marks[10]) > 32 or abs(byte_marks[2000] - byte_marks[10]) > 32:
        print(f"FAIL coloured stream bytes grew (persistence={persistence}, kind={kind}): {byte_marks}")
        sys.exit(1)
    if late > 2.0 * early:
        print(f"FAIL coloured stream slowed (persistence={persistence}, kind={kind}): early={early*1e3:.3f} ms, late={late*1e3:.3f} ms ({late/early:.2f}x)")
        sys.exit(1)
    print(f"coloured stream (persistence={persistence}, kind={kind}): bytes@10={byte_marks[10]:,}, @2k={byte_marks[2000]:,}, @12k={byte_marks[12000]:,}; ms/add early={early*1e3:.3f}, late={late*1e3:.3f}")
    if persistence:
        print(f"  saved notebook replay size at 2,000 frames: {replay_2k_bytes:,} bytes")
    return saved_payloads, replay_2k_bytes

replay_literal_2k = None
for persistence in (False, True):
    for kind in ("literal", "per-position"):
        saved = _run_coloured_stream(persistence, kind)
        if persistence and kind == "literal":
            replay_literal_2k = saved[0]

# --- NODE REPLAY THROUGH NOTEBOOK BUNDLE (U6) ------------------------------
def _notebook_bundle_path():
    if os.environ.get("PY2DMOL_TEST_INSTALLED"):
        import importlib.resources
        from py2Dmol import resources as py2dmol_resources

        pkg_bundle = importlib.resources.files(py2dmol_resources).joinpath(
            "bundles/py2Dmol.notebook.min.js"
        )
        return os.fspath(pkg_bundle), None
    root = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
    bundle_rel = os.path.join("py2Dmol", "resources", "bundles", "py2Dmol.notebook.min.js")
    bundle_abs = os.path.join(root, bundle_rel)
    if os.environ.get("PY2DMOL_STAGE_OF"):
        return bundle_abs, None
    bundle_tool = os.path.join(root, "tools", "bundle.py")
    if not os.path.isfile(bundle_tool):
        import importlib.resources
        from py2Dmol import resources as py2dmol_resources

        pkg_bundle = importlib.resources.files(py2dmol_resources).joinpath(
            "bundles/py2Dmol.notebook.min.js"
        )
        return os.fspath(pkg_bundle), None
    r = subprocess.run([sys.executable, bundle_tool, "verify", "--fast"],
                       cwd=root, capture_output=True)
    if r.returncode == 0:
        return bundle_abs, None
    tmp = tempfile.mkdtemp(prefix="py2dmol_u6_bundle_")
    subprocess.check_call([sys.executable, bundle_tool, "build", "--out", tmp, "notebook"],
                          cwd=root, stdout=subprocess.DEVNULL)
    return os.path.join(tmp, "py2Dmol.notebook.min.js"), tmp

# --- A6 PUBLISHER PROTOCOL INVARIANTS & LIVE plddts=None CLEARING -----------
# 1. Explicit operation kinds + strict +1 monotonic seq in both persistence modes
for pers in (False, True):
    _REC = []
    op_v = py2Dmol.view(persistence=pers)
    quiet(op_v.show)
    if op_v._publisher._last_op.op != OP_REPLACE_ALL or op_v._live_seq != 1:
        print(f"FAIL show() op/seq (persistence={pers}): {op_v._publisher._last_op.op!r}, seq={op_v._live_seq}")
        sys.exit(1)
    quiet(op_v.add, x, align=False)
    if op_v._publisher._last_op.op != OP_APPEND or op_v._live_seq != 2:
        print(f"FAIL add() op/seq (persistence={pers}): {op_v._publisher._last_op.op!r}, seq={op_v._live_seq}")
        sys.exit(1)
    quiet(op_v.set_color, "red")
    if op_v._publisher._last_op.op != OP_METADATA_PATCH or op_v._live_seq != 3:
        print(f"FAIL set_color() op/seq (persistence={pers}): {op_v._publisher._last_op.op!r}, seq={op_v._live_seq}")
        sys.exit(1)
    quiet(op_v.replace, x + 0.5, align=False)
    if op_v._publisher._last_op.op != OP_REPLACE_LAST or op_v._live_seq != 4:
        print(f"FAIL replace() op/seq (persistence={pers}): {op_v._publisher._last_op.op!r}, seq={op_v._live_seq}")
        sys.exit(1)
_REC = None

# 2. Failed emission does NOT advance seq/cursors; retry sends same seq once;
# duplicate retry of an already-committed seq is an idempotent no-op.
retry_emits = []
rv_fail = py2Dmol.view(persistence=False)
_REC = []
quiet(rv_fail.show)
_REC = None
rv_fail._emit_to_output = lambda *a, **k: retry_emits.append((a, k))
quiet(rv_fail.add, x, plddts=[88.0] * 6, align=False)
seq_before = rv_fail._live_seq
counts_before = dict(rv_fail._sent_frame_count)
dirty_before = {k: set(val) for k, val in rv_fail._dirty_frame_colors.items()}
clip_before = rv_fail._sent_clip

def _raise_emit(*a, **k):
    raise RuntimeError("transient emit failure")

rv_fail._emit_to_output = _raise_emit
rv_fail._clip = {"object": "0", "positions": [0, 1]}
rv_fail._orient_request = {"object": "0", "animate": True}
try:
    quiet(rv_fail.add, x + 1.0, plddts=None, align=False)
    print("FAIL expected add() emit failure to raise")
    sys.exit(1)
except RuntimeError:
    pass

if (rv_fail._live_seq != seq_before or rv_fail._sent_frame_count != counts_before
        or rv_fail._sent_clip != clip_before or rv_fail._orient_request is None
        or rv_fail._publisher._pending_op is None
        or rv_fail._publisher._pending_op.seq != seq_before + 1):
    print(f"FAIL failed append mutated publisher cursors: seq={rv_fail._live_seq}/{seq_before}, counts={rv_fail._sent_frame_count}/{counts_before}, orient={rv_fail._orient_request}")
    sys.exit(1)

retry_emits.clear()
rv_fail._emit_to_output = lambda *a, **k: retry_emits.append((a, k))
retried = rv_fail._publisher.retry_pending(emit_fn=rv_fail._emit_publish_op)
if (retried is None or retried.seq != seq_before + 1 or len(retry_emits) != 1
        or rv_fail._live_seq != seq_before + 1
        or rv_fail._sent_frame_count.get("0") != 2
        or rv_fail._orient_request is not None):
    print(f"FAIL retry_pending did not commit exact pending seq: len={len(retry_emits)}, seq={rv_fail._live_seq}")
    sys.exit(1)

# Re-executing/retrying the committed op applies zero times (idempotent)
applied_again = rv_fail._publisher.retry_operation(retried, emit_fn=rv_fail._emit_publish_op)
if applied_again or len(retry_emits) != 1 or rv_fail._live_seq != seq_before + 1:
    print(f"FAIL duplicate seq retry was not idempotent: applied={applied_again}, emits={len(retry_emits)}, seq={rv_fail._live_seq}")
    sys.exit(1)

# Failed replace-last keeps frames[-1] untouched until retry succeeds
seq_rep = rv_fail._live_seq
frames_before_rep = [dict(f) for f in rv_fail.objects[0]["frames"]]
rv_fail._emit_to_output = _raise_emit
try:
    quiet(rv_fail.replace, x + 9.0, plddts=[66.0] * 6, align=False)
    print("FAIL expected replace() emit failure to raise")
    sys.exit(1)
except RuntimeError:
    pass
if (rv_fail._live_seq != seq_rep or rv_fail.objects[0]["frames"] != frames_before_rep
        or rv_fail._publisher._pending_op is None or rv_fail._publisher._pending_op.op != OP_REPLACE_LAST):
    print("FAIL failed replace() mutated scene or seq prematurely")
    sys.exit(1)
retry_emits.clear()
rv_fail._emit_to_output = lambda *a, **k: retry_emits.append((a, k))
rep_op = rv_fail._publisher.retry_pending(emit_fn=rv_fail._emit_publish_op)
if (rep_op is None or rep_op.seq != seq_rep + 1 or len(retry_emits) != 1
        or rv_fail._live_seq != seq_rep + 1
        or rv_fail.objects[0]["frames"][-1]["coords"][0][0] != round(float(x[0, 0]) + 9.0, 2)):
    print("FAIL replace() retry_pending did not commit cleanly")
    sys.exit(1)

# Failed frame_colors_patch keeps dirty_frame_colors intact until retry succeeds
rv_fail._emit_to_output = _raise_emit
try:
    quiet(rv_fail.set_color, "green", frame=0)
    print("FAIL expected set_color() emit failure to raise")
    sys.exit(1)
except RuntimeError:
    pass
if 0 not in rv_fail._dirty_frame_colors.get("0", set()):
    print("FAIL failed set_color cleared dirty_frame_colors prematurely")
    sys.exit(1)
rv_fail._emit_to_output = lambda *a, **k: retry_emits.append((a, k))
rv_fail._publisher.retry_pending(emit_fn=rv_fail._emit_publish_op)
if rv_fail._dirty_frame_colors:
    print(f"FAIL retry_pending did not clear dirty_frame_colors: {rv_fail._dirty_frame_colors}")
    sys.exit(1)

# 3. Live cleared confidence (plddts=None) emits explicit None on append & replace-last
_REC = []
pl_v = py2Dmol.view(persistence=False)
quiet(pl_v.show)
_REC.clear()
quiet(pl_v.add, x, plddts=[88.0] * 6, align=False)
quiet(pl_v.add, x + 0.2, plddts=None, align=False)
live_plddt_append_0 = _payload_of(_REC[0][2])[1]
live_plddt_append_clear = _payload_of(_REC[1][2])[1]
f_clear_wire = live_plddt_append_clear["frames"]["0"][0]
if "plddts" not in f_clear_wire or f_clear_wire["plddts"] is not None:
    print(f"FAIL live append with plddts=None omitted explicit null clear: {f_clear_wire!r}")
    sys.exit(1)
_REC.clear()
quiet(pl_v.add, x + 0.4, plddts=[77.0] * 6, align=False)
quiet(pl_v.replace, x + 0.6, plddts=None, align=False)
live_plddt_add2 = _payload_of(_REC[0][2])[1]
live_plddt_rep_clear = _payload_of(_REC[1][2])[1]
if "plddts" not in live_plddt_rep_clear["frame"] or live_plddt_rep_clear["frame"]["plddts"] is not None:
    print(f"FAIL live replace with plddts=None omitted explicit null clear: {live_plddt_rep_clear['frame']!r}")
    sys.exit(1)
_REC = None
print("A6 publisher ops, post-emit cursor advance, idempotent retry, and live plddts=None clear: ok")

# Capture real patch payloads emitted by Python for Node verification
_REC = []
pv = py2Dmol.view(persistence=False)
quiet(pv.show)
for _ in range(3):
    quiet(pv.add, x, align=False)
_REC.clear()
quiet(pv.set_color, "red", frame=1)
patch_set_payload = _payload_of(_REC[-1][2])[1]
_REC.clear()
quiet(pv.set_color, None, frame=1)
patch_clear_payload = _payload_of(_REC[-1][2])[1]
_REC = None

bundle_path, tmp_bundle_dir = _notebook_bundle_path()
try:
    node_data_file = tempfile.NamedTemporaryFile("w", suffix=".json", delete=False)
    json.dump({
        "bundle_path": bundle_path,
        "replay_2k": replay_literal_2k,
        "patch_set": patch_set_payload,
        "patch_clear": patch_clear_payload,
        "live_plddt_stream": [
            live_plddt_append_0,
            live_plddt_append_clear,
            live_plddt_add2,
            live_plddt_rep_clear,
        ],
    }, node_data_file, separators=(",", ":"))
    node_data_file.close()

    node_js = r"""
'use strict';
const assert = require('assert');
const fs = require('fs');
const vm = require('vm');

const data = JSON.parse(fs.readFileSync(process.argv[2], 'utf8'));
const bundleCode = fs.readFileSync(data.bundle_path, 'utf8');

function mountNotebookViewer(viewerId) {
    let parseCount = 0;
    const observers = [];
    const mailboxNode = {
        nodeType: 1,
        id: 'py2dmol_live_' + viewerId,
        attrs: {},
        textContent: '',
        getAttribute(k) { return Object.prototype.hasOwnProperty.call(this.attrs, k) ? this.attrs[k] : null; },
        setAttribute(k, v) { this.attrs[k] = String(v); },
        removeAttribute(k) { delete this.attrs[k]; },
    };
    const ctx2d = {
        canvas: { width: 400, height: 400 },
        lineWidth: 1, lineJoin: 'round', lineCap: 'butt', miterLimit: 10,
        globalAlpha: 1, globalCompositeOperation: 'source-over',
        fillStyle: '#000', strokeStyle: '#000', font: '12px sans-serif',
        textAlign: 'left', textBaseline: 'alphabetic',
        scale() {}, save() {}, restore() {}, clearRect() {}, fillRect() {}, strokeRect() {},
        setTransform() {}, resetTransform() {}, translate() {}, rotate() {}, clip() {},
        beginPath() {}, moveTo() {}, lineTo() {}, closePath() {}, stroke() {}, fill() {}, arc() {},
        quadraticCurveTo() {}, bezierCurveTo() {}, fillText() {}, strokeText() {},
        measureText: (s) => ({ width: (s || '').length * 6 }),
        setLineDash() {}, createLinearGradient() { return { addColorStop() {} }; },
    };
    const makeEl = () => ({
        style: {}, dataset: {}, width: 400, height: 400, options: [], value: '', checked: false, hidden: false, disabled: false,
        children: [], nextSibling: null,
        classList: { toggle() {}, add() {}, remove() {}, contains: () => false },
        addEventListener() {}, removeEventListener() {}, dispatchEvent() {},
        setAttribute() {}, getAttribute: () => null, appendChild() {},
        getBoundingClientRect: () => ({ width: 400, height: 400 }),
        getContext: () => ctx2d,
        querySelector: () => null,
        querySelectorAll: () => [],
        closest: () => null,
        matches: () => false,
        parentNode: { insertBefore() {}, appendChild() {}, removeChild() {} },
    });
    const canvasEl = makeEl();
    const containerEl = makeEl();
    containerEl.id = 'c_' + viewerId;
    containerEl.isConnected = true;
    const skipSels = new Set(['#stylePanelMount', '#selectionPanelMount', '#selectionPanel', '#scatterContainer', '#scatterCanvas', '#heatmapCanvas', '#objectSelect']);
    const elCache = new Map([['#canvas', canvasEl]]);
    containerEl.querySelector = (sel) => {
        if (skipSels.has(sel)) return null;
        if (!elCache.has(sel)) {
            const el = makeEl();
            el.ownerDocument = doc;
            elCache.set(sel, el);
        }
        return elCache.get(sel);
    };

    const JSONProxy = {
        parse(s) { parseCount++; return JSON.parse(s); },
        stringify: JSON.stringify,
    };

    const doc = {
        head: { appendChild() {} },
        documentElement: { appendChild() {} },
        body: { appendChild() {} },
        createElement: makeEl,
        addEventListener() {}, removeEventListener() {}, dispatchEvent() {},
        querySelector: () => null,
        querySelectorAll: () => [],
        getElementById: (id) => (id === 'py2dmol_live_' + viewerId ? mailboxNode : null),
    };
    canvasEl.ownerDocument = doc;
    containerEl.ownerDocument = doc;

    const sandbox = {
        console, Math, Number, String, Boolean, Array, Object, Set, Map, Date,
        Float32Array, Int32Array, Uint16Array, Uint8Array, ArrayBuffer,
        Error, TypeError, RangeError, RegExp, Promise,
        JSON: JSONProxy,
        Event: function Event(t) { this.type = t; },
        CustomEvent: function CustomEvent(t, opts) { this.type = t; this.detail = opts && opts.detail; },
        setTimeout: () => 0, clearTimeout: () => {},
        requestAnimationFrame: () => 0, cancelAnimationFrame: () => {},
        performance: { now: () => Number(process.hrtime.bigint()) / 1e6 },
        navigator: {}, TextDecoder,
        ResizeObserver: function () { return { observe() {}, disconnect() {} }; },
        MutationObserver: function (cb) {
            const inst = { cb, targets: [], observe(target) { this.targets.push(target); }, disconnect() { this.targets = []; } };
            observers.push(inst);
            return inst;
        },
        window: null,
        addEventListener() {}, removeEventListener() {}, dispatchEvent() {},
        document: doc,
    };
    sandbox.window = sandbox;
    sandbox.globalThis = sandbox;
    sandbox.self = sandbox;
    sandbox.window.py2dmol_configs = {
        [viewerId]: {
            viewer_id: viewerId,
            display: { size: [400, 400], controls: false, rotate: false, autoplay: false, box: false },
            rendering: { gpu: false, style: 'tube' },
        },
    };
    sandbox.window.py2dmol_viewers = {};
    vm.createContext(sandbox);
    vm.runInContext(bundleCode, sandbox);
    sandbox.initializePy2DmolViewer(containerEl, viewerId);
    const api = sandbox.window.py2dmol_viewers[viewerId];
    assert(api && api.renderer, 'viewer did not mount');
    return {
        api, mailboxNode, observers, docBody: doc.body,
        getParseCount: () => parseCount,
        resetParseCount: () => { parseCount = 0; },
    };
}

// 1. Replay 2,000 real Python-emitted coloured outputs and measure replay time
const vReplay = mountNotebookViewer('u6_replay');
const tReplay0 = performance.now();
for (const p of data.replay_2k) {
    vReplay.api.handleIncrementalStateUpdate(p.frames || {}, p.meta || {}, p.seq, p.viewer || null);
}
const replayMs = performance.now() - tReplay0;
const replayFrames = vReplay.api.renderer.objectsData['0'].frames;
assert.strictEqual(replayFrames.length, 2000);
assert.deepStrictEqual(replayFrames[0].color, { type: 'literal', value: '#3366cc' });
assert.deepStrictEqual(replayFrames[1].color, { type: 'literal', value: 'red' });

// 2. Measure browser update time at ~2,000 vs ~12,000 coloured frames
const vLin = mountNotebookViewer('u6_linear');
const templateFrame = data.replay_2k[0].frames['0'][0];
const runBrowserBurst = (startSeq, count) => {
    const t0 = performance.now();
    for (let i = 0; i < count; i++) {
        const seq = startSeq + i;
        const f = {
            coords: templateFrame.coords,
            color: { type: 'literal', value: (seq % 2) ? 'red' : '#3366cc' },
        };
        vLin.api.handleIncrementalStateUpdate({ '0': [f] }, {}, seq, null);
    }
    return (performance.now() - t0) / count;
};
runBrowserBurst(1, 1000);
const earlyBrowserMs = runBrowserBurst(1001, 1000);
runBrowserBurst(2001, 9000);
const lateBrowserMs = runBrowserBurst(11001, 1000);
assert.strictEqual(vLin.api.renderer.objectsData['0'].frames.length, 12000);
assert(lateBrowserMs < 2.0 * earlyBrowserMs,
    `browser coloured update slowed: early=${earlyBrowserMs.toFixed(4)} ms, late=${lateBrowserMs.toFixed(4)} ms`);
console.log(`browser coloured update ms/add: ${earlyBrowserMs.toFixed(4)} at ~2,000, ${lateBrowserMs.toFixed(4)} at ~12,000; 2k replay=${replayMs.toFixed(1)} ms`);

// 3. frame_colors_patch set & null clear + legacy frame_colors replay
const vPatch = mountNotebookViewer('u6_patch');
for (let i = 1; i <= 3; i++) {
    vPatch.api.handleIncrementalStateUpdate({ '0': [{ coords: templateFrame.coords.slice(0, 6) }] }, {}, i, null);
}
vPatch.api.handleIncrementalStateUpdate(
    data.patch_set.frames || {}, data.patch_set.meta || {}, data.patch_set.seq, data.patch_set.viewer || null);
assert.deepStrictEqual(vPatch.api.renderer.objectsData['0'].frames[1].color, { type: 'literal', value: 'red' });
vPatch.api.handleIncrementalStateUpdate(
    data.patch_clear.frames || {}, data.patch_clear.meta || {}, data.patch_clear.seq, data.patch_clear.viewer || null);
assert.strictEqual(vPatch.api.renderer.objectsData['0'].frames[1].color, null);
// Legacy frame_colors authoritative map still replays
vPatch.api.handleIncrementalStateUpdate(
    {}, { '0': { frame_colors: { '0': { type: 'literal', value: 'purple' } } } }, 99, null);
assert.deepStrictEqual(vPatch.api.renderer.objectsData['0'].frames[0].color, { type: 'literal', value: 'purple' });
assert.strictEqual(vPatch.api.renderer.objectsData['0'].frames[1].color, null);

// 4. processMailbox() routes through singleton page MutationObserver and skips JSON.parse when data-seq <= mailboxSeq
const vMb = mountNotebookViewer('u6_mailbox');
const rootObsList = vMb.observers.filter((o) => o.targets.includes(vMb.docBody));
const perNodeObsList = vMb.observers.filter((o) => o.targets.includes(vMb.mailboxNode));
assert.strictEqual(rootObsList.length, 1, 'expected singleton page MutationObserver');
assert.strictEqual(perNodeObsList.length, 0, 'unexpected per-viewer mailbox MutationObserver');
const rootObs = rootObsList[0];
const triggerMailbox = () => {
    rootObs.cb([
        { type: 'attributes', target: vMb.mailboxNode },
        { type: 'childList', target: vMb.mailboxNode, addedNodes: [], removedNodes: [] },
    ]);
};
const triggerPageDomChange = () => {
    rootObs.cb([
        { type: 'childList', target: vMb.docBody, addedNodes: [{ nodeType: 1, id: 'unrelated_dom_node' }], removedNodes: [] },
    ]);
};
const makeMailboxPayload = (seq) => JSON.stringify({
    seq,
    frames: { '0': [{ coords: templateFrame.coords.slice(0, 6), color: { type: 'literal', value: 'red' } }] },
    meta: {},
    viewer: null,
});
vMb.mailboxNode.setAttribute('data-seq', '5');
vMb.mailboxNode.textContent = makeMailboxPayload(5);
vMb.resetParseCount();
triggerMailbox();
assert.strictEqual(vMb.getParseCount(), 1, 'initial mailbox delivery should parse once through singleton observer');
assert.strictEqual(vMb.api.renderer.objectsData['0'].frames.length, 1);

vMb.resetParseCount();
for (let i = 0; i < 5; i++) triggerPageDomChange();
assert.strictEqual(vMb.getParseCount(), 0, 'unrelated DOM changes with stale data-seq must skip JSON.parse');

vMb.mailboxNode.setAttribute('data-seq', '4');
triggerMailbox();
assert.strictEqual(vMb.getParseCount(), 0, 'older data-seq < mailboxSeq must skip JSON.parse');

// Legacy mailbox node without data-seq still parses and deduplicates via payload.seq
vMb.mailboxNode.removeAttribute('data-seq');
triggerMailbox();
assert.strictEqual(vMb.getParseCount(), 1, 'legacy node without data-seq still parses');
assert.strictEqual(vMb.api.renderer.objectsData['0'].frames.length, 1);

// New data-seq triggers parse once through singleton observer and applies frame
vMb.resetParseCount();
vMb.mailboxNode.setAttribute('data-seq', '6');
vMb.mailboxNode.textContent = makeMailboxPayload(6);
triggerMailbox();
assert.strictEqual(vMb.getParseCount(), 1, 'newer data-seq must parse once');
assert.strictEqual(vMb.api.renderer.objectsData['0'].frames.length, 2);

// 5. Live cleared confidence (plddts: null) through real Python wire payloads
const vPlddt = mountNotebookViewer('a6_plddt_clear');
for (const p of data.live_plddt_stream) {
    if (p.frame !== undefined) {
        vPlddt.api.handleReplaceFrame(p.frame, p.meta || {}, p.object || '0', p.seq);
    } else {
        vPlddt.api.handleIncrementalStateUpdate(p.frames || {}, p.meta || {}, p.seq, p.viewer || null);
    }
}
const plddtFrames = vPlddt.api.renderer.objectsData['0'].frames;
assert.strictEqual(plddtFrames.length, 3);
assert.strictEqual(plddtFrames[0].plddts[0], 88);
assert.strictEqual(plddtFrames[1].plddts, null);
assert.strictEqual(plddtFrames[2].plddts, null);

console.log('Node notebook bundle replay, frame_colors_patch, legacy frame_colors, plddts clear, and data-seq guard: ok');
"""
    subprocess.run(["node", "-", node_data_file.name], input=node_js, text=True, check=True)
finally:
    if tmp_bundle_dir:
        shutil.rmtree(tmp_bundle_dir, ignore_errors=True)
    if 'node_data_file' in locals() and os.path.exists(node_data_file.name):
        os.remove(node_data_file.name)

print("ok")
