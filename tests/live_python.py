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
import gc, json, re, sys, types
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
sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
import numpy as np, py2Dmol
v = py2Dmol.view(persistence=False); v.show()
def brute(obj):
    return {str(i): f["color"] for i, f in enumerate(obj["frames"]) if isinstance(f, dict) and f.get("color") is not None}
def check(tag):
    for obj in v.objects:
        got = v._object_metadata(obj).get("frame_colors", {})
        want = brute(obj)
        if got != want:
            print("FAIL frame_colors after %s on %s: packed %s, a rescan finds %s" % (tag, obj.get("name"), got, want)); sys.exit(1)
x = np.random.rand(6, 3) * 10
for i in range(10):
    v.add(x + i); check(f"add {i}")
v.set_color("red", frame=3); check("set frame 3")
for i in range(5): v.add(x); check("add after")
v.set_color(None, frame=3); check("cleared frame 3")
v.set_color("blue", frame=12); check("frame 12")
v.replace(x * 2); check("replace")
v.set_color("green", frame=v.objects[-1]["frames"].__len__() - 1); check("last frame")
v.replace(x * 3); check("replace a coloured last frame")
v.new_obj(); 
for i in range(4): v.add(x); check("second object")
v.set_color("orange", frame=1); check("second obj frame 1")
print("frame_colors match a full rescan through every step")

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
if c._frame_colors_cache:
    print("FAIL clear() on a live viewer left %d colour-cache entries holding %d frames" % (len(c._frame_colors_cache), held(c))); sys.exit(1)
s = py2Dmol.view()
for i in range(4): s.add(x + i)
quiet(s.show); s.clear()
if s._frame_colors_cache:
    print("FAIL clear() after a static show() left %d frames in the colour cache" % held(s)); sys.exit(1)
g = py2Dmol.view()
for cycle in range(1, 41):
    for o in range(3):
        for i in range(4): g.add(x + i, name=f"o{cycle}_{o}")
    quiet(g.show); g.clear()
    if g._frame_colors_cache:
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
if stale or any(t[0] is old_frames for t in a._frame_colors_cache.values()):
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
_PAYLOAD_RE = re.compile(r"\(function\(\)\{const p=(\{.*?\});const (f|obj)=", re.S)

def _payload_of(html):
    if len(html) > 200000:
        return "VIEWER-HTML", None
    m = _PAYLOAD_RE.search(html)
    if not m:
        return "VIEWER-HTML", None
    return ("REPLACE" if m.group(2) == "obj" else "INCREMENTAL"), json.loads(m.group(1))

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

print("ok")
