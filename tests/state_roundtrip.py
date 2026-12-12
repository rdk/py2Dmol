"""A STATE FILE COMES BACK AS IT WAS SAVED, INTO THE VIEWER THAT LOADS IT.

    python3 tests/state_roundtrip.py

save_state() and load_state() in Python, with no browser:

  * the receiving viewer keeps its own ID. The saved config carries the ID of
    the viewer that wrote the file, so two viewers that loaded one file shared
    an ID, and a viewer on screen addressed its updates to one that was not.
  * a file that cannot be loaded raises ValueError and leaves the viewer, shown
    or not, as it was. load_state used to empty the viewer and then parse.
  * a saved PAE comes back with its residue count, its maps and the frames'
    alignment flags: two-residue, 50-residue, three-frame and downsampled
    400-residue PAEs, each with a named map. Every PAE Python had saved failed
    to load, and the file did not carry pae_n, maps or align at all.
  * the old spelling (a nested matrix of numbers) and the web app's session
    form (a flat list of bytes, with pae_n and maps) load too.
  * a file of a format version this reader does not know is refused.
  * a viewer on screen is sent the restored scene in one update when it shows
    the start of it, and nothing, with a note, when it does not; ten reloads
    into a viewer on screen keep one scene in memory.
  * a 500-frame trajectory with a PAE and a map on every frame: file size,
    load time and peak memory, printed.

IPython is stubbed with a recorder of what would be displayed, and Gemmi is
stubbed when it is not installed (only add_pdb() reads it).
"""
import atexit
import contextlib
import gc
import io
import json
import os
import re
import shutil
import sys
import tempfile
import time
import tracemalloc
import types

EMITTED = []          # (display_id, html, bytes) of every output the viewers emit
KEEP = {"html": True}  # off while memory is measured: then html is None


def _record(display_id, obj):
    html = getattr(obj, "data", str(obj))
    EMITTED.append((display_id, html if KEEP["html"] else None,
                    len(html.encode("utf-8"))))


class _HTML:
    def __init__(self, data=None, *a, **k):
        self.data = data


class _Handle:
    def __init__(self, display_id):
        self.display_id = display_id

    def update(self, obj, *a, **k):
        _record(self.display_id, obj)


def _display(obj, *a, display_id=None, **k):
    _record(display_id, obj)
    return _Handle(display_id)


ip = types.ModuleType("IPython"); disp = types.ModuleType("IPython.display")
disp.HTML = disp.Javascript = _HTML
disp.display = _display; disp.update_display = lambda *a, **k: None
ip.display = disp; ip.get_ipython = lambda: None
sys.modules["IPython"] = ip; sys.modules["IPython.display"] = disp
try:
    import gemmi  # noqa: F401
except ImportError:
    sys.modules["gemmi"] = types.ModuleType("gemmi")
ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
if not os.environ.get("PY2DMOL_TEST_INSTALLED"):
    sys.path.insert(0, ROOT)
import numpy as np  # noqa: E402
import py2Dmol  # noqa: E402

TMP = tempfile.mkdtemp(prefix="py2dmol_state_")
atexit.register(shutil.rmtree, TMP, True)      # the 500-frame file is 142 MB
bad = []


def fail(msg):
    print("FAIL", msg)
    bad.append(msg)


def quiet(fn, *a, **k):
    """Run fn, returning (result, what it printed)."""
    buf = io.StringIO()
    with contextlib.redirect_stdout(buf):
        r = fn(*a, **k)
    return r, buf.getvalue()


def path(name):
    return os.path.join(TMP, name)


def helix(n, turn=0.0):
    t = np.linspace(0, 6 * np.pi, n) + turn
    return np.stack([np.cos(t) * 5, np.sin(t) * 5, t * 1.5], axis=1)


# --- THE RECEIVING VIEWER KEEPS ITS OWN ID ----------------------------------
src = py2Dmol.view()
quiet(src.add, helix(20), name="a")
quiet(src.save_state, path("ids.json"))
one, two = py2Dmol.view(), py2Dmol.view()
ids = (one.config["viewer_id"], two.config["viewer_id"])
quiet(one.load_state, path("ids.json")); quiet(two.load_state, path("ids.json"))
got = (one.config["viewer_id"], two.config["viewer_id"])
if got != ids:
    fail(f"two viewers that loaded one file have IDs {got}, they had {ids}"
         f" (the file's is {src.config['viewer_id']})")
else:
    print("two viewers that load one file keep their own IDs")


# --- A FILE THAT CANNOT BE LOADED CHANGES NOTHING ---------------------------
# load_state emptied the viewer first and parsed second, so a bad file left a
# viewer holding one object, `keepme`, with an empty object named `0`.
def snapshot(v):
    current = v.objects[-1]["frames"] if v.objects else None
    return json.dumps({
        "objects": v.objects, "config": v.config, "live": v._is_live,
        "sent": v._sent_frame_count, "plugins": v._plugins, "clip": v._clip,
        "shown": v._shown_objects, "slots": v._slots,
        "sidechains": v._sidechains,
        "current": v._current_object_data is current}, sort_keys=True, default=str)


def stale_cache(v):
    """Colour-cache entries that do not belong to an object the viewer holds."""
    return [k for k, t in v._frame_colors_cache.items()
            if not any(id(o) == k and o["frames"] is t[0] for o in v.objects)]


plain = py2Dmol.view()
for i in range(3):
    quiet(plain.add, helix(30, turn=0.1 * i), name="good")
quiet(plain.add, helix(12), name="second")
quiet(plain.save_state, path("plain.json"))
doc = json.load(open(path("plain.json")))
doc["objects"][-1]["frames"][-1]["scatter"] = [1]     # not [x, y]: add() refuses it
json.dump(doc, open(path("bad_scatter.json"), "w"))
withpae = py2Dmol.view()
for i in range(2):
    quiet(withpae.add, helix(30, turn=0.1 * i), pae=np.full((30, 30), 3.0 + i))
quiet(withpae.save_state, path("pae.json"))
doc = json.load(open(path("pae.json")))
doc["objects"][0]["frames"][-1]["pae"] = doc["objects"][0]["frames"][-1]["pae"][:-8]
json.dump(doc, open(path("bad_pae.json"), "w"))

holder = py2Dmol.view()
quiet(holder.add, helix(5), name="keepme")
n0 = len(bad)
for shown in (False, True):
    if shown:
        quiet(holder.show)
    for name, where in (("bad_scatter.json", "'second'"), ("bad_pae.json", "'0'")):
        before, k = snapshot(holder), len(EMITTED)
        try:
            quiet(holder.load_state, path(name))
            fail(f"load_state({name}) did not raise")
            continue
        except ValueError as e:
            msg = str(e)
        if snapshot(holder) != before:
            fail(f"a failed load of {name} changed the viewer"
                 f" (now {[(o['name'], len(o['frames'])) for o in holder.objects]})")
        if EMITTED[k:]:
            fail(f"a failed load of {name} emitted {len(EMITTED) - k} output(s)")
        if name not in msg or where not in msg:
            fail(f"the error for {name} does not say which file and where:"
                 f" {msg[:300]}")
if len(bad) == n0:
    print("a file that cannot be loaded raises ValueError and leaves the"
          " viewer, shown or not, as it was")
n0 = len(bad)
old_obj = holder.objects[0]          # kept alive, so its id cannot be reused
quiet(holder.load_state, path("plain.json"))
got = [(o["name"], len(o["frames"])) for o in holder.objects]
if got != [("good", 3), ("second", 1)]:
    fail(f"a good file loaded as {got}")
if holder._current_object_data is not holder.objects[-1]["frames"]:
    fail("after a load, add() does not continue the last object it restored")
if stale_cache(holder):
    fail(f"load_state kept {len(stale_cache(holder))} colour-cache entries of"
         " the objects it replaced")
if len(bad) == n0:
    print(f"a good file replaces what the viewer held: {got}")


# --- A SAVED PAE COMES BACK, WITH ITS MAPS AND ITS ALIGNMENT FLAGS ----------
# The writer copied a fixed list of frame fields that left out `pae_n`, `maps`
# and `align`, and the reader handed the saved PAE, base64 text, to add(),
# which wants numbers: every PAE Python had saved failed with ValueError.
def short(x):
    r = repr(x)
    return r if len(r) <= 60 else r[:57] + "..."


def first_difference(a, b):
    """Where viewer b's objects differ from viewer a's, or None."""
    if [o["name"] for o in a.objects] != [o["name"] for o in b.objects]:
        return (f"objects {[o['name'] for o in a.objects]} came back as"
                f" {[o['name'] for o in b.objects]}")
    for o1, o2 in zip(a.objects, b.objects):
        if len(o1["frames"]) != len(o2["frames"]):
            return (f"{o1['name']!r} had {len(o1['frames'])} frames and came"
                    f" back with {len(o2['frames'])}")
        for i, (f1, f2) in enumerate(zip(o1["frames"], o2["frames"])):
            for key in sorted(set(f1) | set(f2)):
                if f1.get(key) != f2.get(key):
                    return (f"{o1['name']!r} frame {i}: {key} was"
                            f" {short(f1.get(key))}, came back {short(f2.get(key))}")
    return None


def build(n, frames=1, align=True, allow_reflection=False, styled=False):
    rng = np.random.default_rng(n + frames)
    coords = rng.normal(size=(n, 3)) * 10
    m = (np.array([[0.0, 2.0], [2.0, 0.0]]) if n == 2
         else rng.uniform(0, 30, size=(n, n)))
    v = py2Dmol.view()
    for i in range(frames):
        cmap = {"data": (m + i) / 31.0}
        if styled:
            cmap.update(vmin=0, vmax=1.2, colors=["#ffffff", "#253494"],
                        xlabel="Residue", ylabel="Residue")
        quiet(v.add, coords + i, pae=m + i, maps={"contact": cmap},
              align=align, allow_reflection=allow_reflection)
    return v


n0 = len(bad)
for label, kw in (("two_residue", dict(n=2)),
                  ("fifty", dict(n=50, styled=True)),
                  ("three_frames", dict(n=50, frames=3)),
                  ("downsampled_400", dict(n=400)),
                  ("not_aligned", dict(n=20, align=False)),
                  ("reflection", dict(n=20, frames=2, allow_reflection=True))):
    src = build(**kw)
    quiet(src.save_state, path(label + ".json"))
    saved = json.load(open(path(label + ".json")))["objects"][0]["frames"][0]
    want = ["pae", "pae_n", "maps"] + (["align"] if kw.get("align", True) else [])
    want += ["allow_reflection"] if kw.get("allow_reflection") else []
    if [k for k in want if k not in saved]:
        fail(f"{label}: the file's frame has {sorted(saved)}, missing"
             f" {[k for k in want if k not in saved]}")
    dst = py2Dmol.view()
    try:
        quiet(dst.load_state, path(label + ".json"))
    except Exception as e:  # noqa: BLE001
        fail(f"{label}: load_state raised {type(e).__name__}: {str(e)[:200]}")
        continue
    diff = first_difference(src, dst)
    if diff:
        fail(f"{label}: {diff}")
        continue
    f0 = dst.objects[0]["frames"][0]
    print(f"{label}: {len(dst.objects[0]['frames'])} frame(s), PAE of"
          f" {f0['pae_n']} residues in {len(f0['pae'])} characters, maps"
          f" {sorted(f0['maps'])}, align {f0.get('align', False)},"
          f" allow_reflection {f0.get('allow_reflection', False)}: came back"
          " exactly")
# ...and into a viewer that already holds something, which the old reader
# left holding an empty object named `0`
holder = py2Dmol.view()
quiet(holder.add, helix(5), name="keepme")
try:
    quiet(holder.load_state, path("fifty.json"))
    diff = first_difference(build(n=50, styled=True), holder)
except Exception as e:  # noqa: BLE001
    diff = f"load_state raised {type(e).__name__}: {str(e)[:200]}"
if diff:
    fail(f"loading fifty.json into a viewer holding `keepme`: {diff}")
# ...and the old spelling, a nested matrix of floats, still loads through
# add()'s numeric path, a nested map with it
legacy = {"version": "2.0", "objects": [{"name": "leg", "frames": [
    {"coords": [[0, 0, 0], [3.8, 0, 0]], "pae": [[0.0, 2.0], [2.0, 0.0]],
     "maps": {"contact": {"data": [[0, 1], [1, 0]], "vmin": 0, "vmax": 1}}}]}]}
json.dump(legacy, open(path("legacy.json"), "w"))
leg = py2Dmol.view()
try:
    quiet(leg.load_state, path("legacy.json"))
    f0 = leg.objects[0]["frames"][0]
except Exception as e:  # noqa: BLE001
    f0 = {"error": f"{type(e).__name__}: {str(e)[:200]}"}
want = {"pae": "ABAQAA==", "pae_n": 2,
        "maps": {"contact": {"data": "AP//AA==", "n": 2, "vmin": 0.0, "vmax": 1.0}}}
if {k: f0.get(k) for k in want} != want:
    fail(f"a nested PAE and map loaded as"
         f" {short({k: f0.get(k) for k in want})}, wanted {want}")
if len(bad) == n0:
    print("a nested PAE and map, the old spelling, still load")
# ...and a damaged map is refused like a damaged PAE, naming the map, with
# the viewer left as it was
n0 = len(bad)
doc = json.load(open(path("fifty.json")))
data = doc["objects"][0]["frames"][0]["maps"]["contact"]["data"]
doc["objects"][0]["frames"][0]["maps"]["contact"]["data"] = "!" + data[1:]
json.dump(doc, open(path("bad_map.json"), "w"))
before = snapshot(holder)
try:
    quiet(holder.load_state, path("bad_map.json"))
    fail("a map that is not base64 loaded")
except ValueError as e:
    if "'contact'" not in str(e):
        fail(f"the error for a damaged map does not name it: {str(e)[:300]}")
if snapshot(holder) != before:
    fail("a failed load of a damaged map changed the viewer")
if len(bad) == n0:
    print("a map that is not base64 is refused, naming it, and changes nothing")


# --- A SESSION SAVED BY THE WEB APP LOADS WITH ITS PAE AND MAPS -------------
# src/app/session.js writes the PAE as a flat list of its scaled bytes
# (Array.from of a Uint8Array), pae_n beside it, and each map's data as base64
# text or as such a flat list, with its own n, vmin, vmax, labels and the older
# per_unit. The reader gave the flat PAE to add(), which warned that it was not
# a 2D matrix and dropped it.
WEB_CONFIG = {        # window.viewerConfig in src/app/main.js, as session.js saves it
    "selection": {"enabled": True},
    "display": {"size": [600, 600], "rotate": False, "autoplay": False,
                "controls": True, "box": True},
    "rendering": {"shadow": True, "outline": "full", "width": 3.0,
                  "style": "cartoon", "preset": "richardson", "ortho": 0.5,
                  "cyclic": False},
    "color": {"mode": "auto", "colorblind": False},
    "heatmap": {"enabled": True, "size": 300},
    "scatter": {"enabled": False, "size": 340, "xlabel": None, "ylabel": None,
                "xlim": None, "ylim": None},
    "overlay": {"enabled": False},
    "ui": {"biounit": True, "loadLigands": True, "filterAdditives": True},
    "viewer_id": "standalone-viewer-1"}
web = {"version": "2.0", "config": WEB_CONFIG, "current_object": "web",
       "viewer_state": {"current_object_name": "web"}, "selections_by_object": {},
       "objects": [{"name": "web", "frames": [
           {"coords": [[0, 0, 0], [3.8, 0, 0]], "pae": [0, 16, 16, 0], "pae_n": 2,
            "maps": {"contact": {"data": "AP//AA==", "n": 2, "vmin": 0, "vmax": 1,
                                 "xlabel": "Residue", "ylabel": "Residue"},
                     "custom": {"data": [0, 255, 128, 0], "n": 2, "per_unit": 8}},
            "name": "model_0.pdb"},
           {"coords": [[0, 0, 1], [3.8, 0, 1]], "pae": [0, 8, 8, 0], "pae_n": 2,
            "name": "model_1.pdb"}]}]}
json.dump(web, open(path("web.json"), "w"))
want = [{"pae": "ABAQAA==", "pae_n": 2,
         "maps": {"contact": web["objects"][0]["frames"][0]["maps"]["contact"],
                  "custom": {"data": "AP+AAA==", "n": 2, "per_unit": 8}}},
        {"pae": "AAgIAA==", "pae_n": 2, "maps": None}]
n0 = len(bad)
wv = py2Dmol.view()
try:
    _, printed = quiet(wv.load_state, path("web.json"))
    frames = wv.objects[0]["frames"]
except Exception as e:  # noqa: BLE001
    printed, frames = "", []
    fail(f"the web session did not load: {type(e).__name__}: {str(e)[:200]}")
for i, w in enumerate(want[:len(frames)]):
    got = {k: frames[i].get(k) for k in w}
    if got != w:
        fail(f"web session frame {i} loaded as {short(got)}, wanted {short(w)}")
if "Warning" in printed:
    fail(f"loading the web session warned: {printed.strip()[:200]}")
if len(bad) == n0:
    print("a session saved by the web app loads with its flat PAE, pae_n and"
          " both forms of map")
# ...and a flat list that is not a square of bytes is refused like damaged
# text, before the viewer changes
n0 = len(bad)
for label, pae_list in (("out of range", [0, 300, 300, 0]), ("not square", [0, 16, 0])):
    doc = json.loads(json.dumps(web))
    doc["objects"][0]["frames"][1]["pae"] = pae_list
    json.dump(doc, open(path("web_bad.json"), "w"))
    before = snapshot(wv)
    try:
        quiet(wv.load_state, path("web_bad.json"))
        fail(f"a flat PAE that is {label} loaded")
    except ValueError as e:
        if "frame 1" not in str(e):
            fail(f"the error for a flat PAE that is {label} does not name the"
                 f" frame: {str(e)[:300]}")
    if snapshot(wv) != before:
        fail(f"a failed load of a flat PAE that is {label} changed the viewer")
if len(bad) == n0:
    print("a flat PAE that is not a square of bytes is refused and changes nothing")

# --- A FILE OF A FORMAT VERSION THIS READER DOES NOT KNOW IS REFUSED -------
# Every file was read as version 2.0 whatever it said. Readable: "2.0", which
# Python and the web app both write, and no version at all, which is what
# files from before versions were recorded have (the web app's oldest wrote
# `py2dmol_version` instead). Anything else raises before the viewer changes.
n0 = len(bad)
doc = json.load(open(path("fifty.json")))
vv = py2Dmol.view()
quiet(vv.add, helix(5), name="keepme")
for version in ("2.0", None, "missing"):
    d = dict(doc)
    if version == "missing":
        d.pop("version")
    else:
        d["version"] = version
    json.dump(d, open(path("version.json"), "w"))
    try:
        quiet(vv.load_state, path("version.json"))
    except Exception as e:  # noqa: BLE001
        fail(f"a file with version {version!r} did not load: {str(e)[:200]}")
quiet(vv.load_state, path("plain.json"))
for version in ("3.0", "2.1", 2, "1.0"):
    d = dict(doc, version=version)
    json.dump(d, open(path("version.json"), "w"))
    before = snapshot(vv)
    try:
        quiet(vv.load_state, path("version.json"))
        fail(f"a file of version {version!r} loaded")
    except ValueError as e:
        if repr(version) not in str(e):
            fail(f"the error for version {version!r} does not name it: {str(e)[:300]}")
    if snapshot(vv) != before:
        fail(f"a refused file of version {version!r} changed the viewer")
if len(bad) == n0:
    print("versions 2.0 and none load; 3.0, 2.1, 2 and 1.0 are refused, naming"
          " the version, and change nothing")

# --- A VIEWER ON SCREEN GETS THE RESTORED SCENE IN ONE UPDATE, OR NOTHING ---
# The notebook bridge (src/parts/ui.js) can append frames and objects to a
# viewer on the page and patch their metadata; nothing in it removes an object
# or a frame. So the page can be brought to the restored scene only when it
# shows the start of it - nothing yet, or the same scene - and then one update
# does it. load_state used to add() the file frame by frame into a live viewer,
# one output per frame, and after a temporary scene it sent one update with
# whatever lay past each name's sent count: onto a page showing a different
# scene that draws a mixture of the two. The scene is the one the performance
# review measured (perf-review/py/m_load_live.py): 200 frames of 400 positions,
# chain A, coloured red.
def messages(entries):
    """The live updates among emitted outputs, as their payloads."""
    out = []
    for _, html, _ in entries:
        if html and "const p=" in html and ";const f=" in html:
            out.append(json.loads(html.split("const p=", 1)[1].split(";const f=", 1)[0]))
    return out


def page_frames(entries):
    """The frames those updates would leave on a page that held none."""
    page = {}
    for m in messages(entries):
        for name, frames in (m.get("frames") or {}).items():
            page.setdefault(name, []).extend(frames)
    return page


NL = 400
rng = np.random.default_rng(0)
base_l = np.cumsum(rng.normal(size=(NL, 3)) * 2.2, axis=0)
live_src = py2Dmol.view()
for i in range(200):
    quiet(live_src.add, base_l + rng.normal(size=(NL, 3)) * 0.3, chains=["A"] * NL,
          color="red")
quiet(live_src.save_state, path("live.json"))
want = {o["name"]: json.loads(json.dumps(o["frames"])) for o in live_src.objects}

# an empty viewer on screen: the whole scene, in one update
n0 = len(bad)
lv = py2Dmol.view()
quiet(lv.show)
k = len(EMITTED)
quiet(lv.load_state, path("live.json"))
new = EMITTED[k:]
if len(new) != 1 or len(messages(new)) != 1:
    fail(f"an empty viewer on screen was sent {len(new)} outputs for one load")
elif page_frames(new) != want:
    fail("the update to an empty viewer on screen does not carry the restored"
         " scene's frames")
elif (messages(new)[0]["meta"].get("0", {}).get("color")
        != json.loads(json.dumps(live_src.objects[0].get("color")))):
    fail("the update to an empty viewer on screen does not carry the object's colour")
# ...and a replace() after it writes an output of its own. With persistence
# on, replace() rewrites the output of the last update that carried frames,
# and this one carries the whole file: rewritten, a reopened notebook would
# replay one frame where the file had 200.
k = len(EMITTED)
quiet(lv.replace, base_l, chains=["A"] * NL, name="0")
if new and EMITTED[k:] and EMITTED[k][0] == new[0][0]:
    fail("a replace() after loading into a viewer on screen rewrote the output"
         " that carried the whole file")
if len(bad) == n0:
    print(f"an empty viewer on screen is sent the restored scene, {len(want['0'])}"
          f" frames, in 1 update of {new[0][2]:,} bytes, which a later replace()"
          " leaves alone")

# a viewer showing the scene it reloads: nothing to send, and it stays live
n0 = len(bad)
same = py2Dmol.view()
quiet(same.load_state, path("live.json"))
quiet(same.show)
k = len(EMITTED)
_, printed = quiet(same.load_state, path("live.json"))
if any(m.get("frames") for m in messages(EMITTED[k:])):
    fail("a viewer showing the scene it reloads was sent its frames again")
if not same._is_live or "show()" in printed:
    fail("a viewer showing the scene it reloads stopped counting as live")
if len(bad) == n0:
    print(f"a viewer showing the scene it reloads is sent no frames"
          f" ({len(EMITTED) - k} output(s)) and stays live")

# a viewer showing a different scene, or an object the file does not have:
# nothing sent, a note, and the next show() publishes the restored scene
n0 = len(bad)
for label, pre in (("3 other frames of its object", [("0", 3)]),
                   ("an object the file does not have", [("extra", 1)])):
    other = py2Dmol.view()
    quiet(other.show)
    for name, count in pre:
        for i in range(count):
            quiet(other.add, base_l, chains=["A"] * NL, name=name)
    k = len(EMITTED)
    _, printed = quiet(other.load_state, path("live.json"))
    new = EMITTED[k:]
    if new:
        fail(f"a viewer showing {label} was sent {len(new)} output(s)"
             f" ({sum(len(f) for f in page_frames(new).values())} frames), which"
             " the page would draw on top of what it shows")
    if other._is_live:
        fail(f"a viewer showing {label} still counts as live, so show() would"
             " do nothing")
    if "show()" not in printed:
        fail(f"loading into a viewer showing {label} printed no note that the"
             f" screen keeps its scene: {printed.strip()[:200]!r}")
    k = len(EMITTED)
    quiet(other.show)
    if len(EMITTED) - k != 1 or other._sent_frame_count != {"0": 200}:
        fail(f"show() after loading into a viewer showing {label} did not"
             f" publish the restored scene ({other._sent_frame_count})")
if len(bad) == n0:
    print("a viewer showing a different scene is sent nothing, says so, and"
          " show() publishes the restored scene")

# ten reloads into a viewer on screen keep one scene in memory, and the
# viewer goes on showing it
n0 = len(bad)
ten_src = py2Dmol.view()
rng = np.random.default_rng(1)
for i in range(100):
    m = rng.uniform(0, 30, size=(300, 300))
    quiet(ten_src.add, rng.normal(size=(300, 3)) * 10, pae=m,
          maps={"contact": m / 30})
quiet(ten_src.save_state, path("ten.json"))
del ten_src
KEEP["html"] = False
gc.collect()
tracemalloc.start()          # before the first load: its scene must be traced
held = py2Dmol.view()        # for its release to show
quiet(held.load_state, path("ten.json"))
quiet(held.show)
gc.collect()
m0 = tracemalloc.get_traced_memory()[0]
fresh = py2Dmol.view()
quiet(fresh.load_state, path("ten.json"))
gc.collect()
one_scene = tracemalloc.get_traced_memory()[0] - m0
del fresh
gc.collect()
k, after = len(EMITTED), []
for i in range(10):
    _, printed = quiet(held.load_state, path("ten.json"))
    gc.collect()
    after.append(tracemalloc.get_traced_memory()[0] - m0)
tracemalloc.stop()
KEEP["html"] = True
if max(after) > 0.1 * one_scene:
    fail(f"after ten reloads a viewer on screen holds {max(after) / 2**20:.1f} MB"
         f" more than before them; one scene is {one_scene / 2**20:.1f} MB")
if not held._is_live or "show()" in printed or len(EMITTED) > k + 10:
    fail("ten reloads of the scene a viewer shows took it off the screen or"
         f" sent {len(EMITTED) - k} outputs")
if stale_cache(held):
    fail(f"after ten reloads the colour cache holds {len(stale_cache(held))}"
         " entries of replaced objects")
if len(bad) == n0:
    print(f"ten reloads into a viewer on screen: one scene is"
          f" {one_scene / 2**20:.1f} MB, and the viewer holds"
          f" {', '.join('%+.2f' % (a / 2**20) for a in after)} MB against"
          " what it held before them")

# --- 500 FRAMES WITH A PAE AND A MAP: FILE SIZE, LOAD TIME, PEAK MEMORY -----
# The scene of the performance review (perf-review/py/m_state.py): 400
# residues with chains, types, names, numbers and pLDDTs on every frame, and a
# 400 x 400 PAE and contact map on every frame, the worst case. Each matrix is
# stored as base64 of its bytes, resampled to the panel's 300 cells.
N, F = 400, 500
rng = np.random.default_rng(0)
base = np.cumsum(rng.normal(size=(N, 3)) * 2.2, axis=0)
pae = rng.uniform(0, 30, size=(N, N))
cmap = rng.uniform(0, 1, size=(N, N))
meta = dict(chains=["A"] * N, position_types=["P"] * N,
            position_names=["ALA"] * N, residue_numbers=list(range(1, N + 1)))
plddt = rng.uniform(30, 100, size=N)
big = py2Dmol.view()
for i in range(F):
    quiet(big.add, base + rng.normal(size=(N, 3)) * 0.3, plddts=plddt, **meta,
          pae=pae, maps={"contact": cmap})
t0 = time.perf_counter()
quiet(big.save_state, path("big.json"))
save_s = time.perf_counter() - t0
size = os.path.getsize(path("big.json"))
del big
loads = []
for _ in range(3):
    gc.collect()
    t0 = time.perf_counter()
    dst = py2Dmol.view()
    try:
        quiet(dst.load_state, path("big.json"))
    except Exception:  # noqa: BLE001
        pass                     # reported once, by the traced load below
    loads.append(time.perf_counter() - t0)
    del dst
gc.collect()
tracemalloc.start()
start = tracemalloc.get_traced_memory()[0]
dst = py2Dmol.view()
try:
    quiet(dst.load_state, path("big.json"))
except Exception as e:  # noqa: BLE001
    fail(f"the {F}-frame file did not load: {type(e).__name__}: {str(e)[:200]}")
held, peak = tracemalloc.get_traced_memory()
tracemalloc.stop()
frames = dst.objects[0]["frames"] if dst.objects else []
if len(frames) != F or not all(f.get("pae") and f.get("pae_n") == N
                               and "contact" in (f.get("maps") or {}) for f in frames):
    fail(f"the {F}-frame file loaded {len(frames)} frames, not all with a PAE"
         f" of {N} residues and a contact map")
print(f"{F} frames x {N} residues, a PAE and a map on each: file"
      f" {size / 2**20:.1f} MB ({size:,} bytes), saved in {save_s:.2f} s, loaded in"
      f" {min(loads):.2f} s (best of 3: {', '.join('%.2f' % t for t in loads)}),"
      f" peak {(peak - start) / 2**20:.0f} MB traced during the load,"
      f" {(held - start) / 2**20:.0f} MB held after")
del dst, frames

def cfg_of_html(html):
    m = re.search(r"window\.py2dmol_configs\['([^']+)'\] = (\{.*?\});\n", html, re.S)
    if not m:
        raise AssertionError("missing window.py2dmol_configs in exported HTML")
    return m.group(1), json.loads(m.group(2))


# --- SAVING BEFORE RENDER CAPTURES SETTINGS; LOADING RESTORES FOCUS -------
# clip, focus, shown_objects, sidechains and slots were synced into config only
# inside _display_viewer(), so save_state() before show()/to_html() dropped
# them, and _read_state()/load_state() never restored _focus.
n0 = len(bad)
s2 = py2Dmol.view()
quiet(s2.add, helix(30), chains=["A"] * 30, name="a")
quiet(s2.add, helix(30, turn=0.2), chains=["B"] * 30, name="b")
quiet(s2.clip, chain="A", position=(3, 9))
quiet(s2.focus, chain="A", position=5)
quiet(s2.show_objects, ["a", "b"])
quiet(s2.show_sidechains, chain="A", position=5)
quiet(s2.set_slots, "structure")
quiet(s2.orient, chain="A", position=5)
quiet(s2.save_state, path("settings_before_render.json"))
cfg_saved = json.load(open(path("settings_before_render.json")))["config"]
want_settings = {
    "clip": {"chain": "A", "positions": [3, 4, 5, 6, 7, 8]},
    "focus": {"chain": "A", "positions": [5]},
    "shown_objects": ["a", "b"],
    "sidechains": [{"sel": {"chain": "A", "positions": [5]}, "on": True}],
    "slots": {"views": ["structure"], "count": None},
}
for k, wval in want_settings.items():
    if cfg_saved.get(k) != wval:
        fail(f"save_state before render dropped or altered {k}: got {cfg_saved.get(k)!r}, want {wval!r}")
if "orient" in cfg_saved:
    fail(f"save_state before render serialized one-shot orient: {cfg_saved['orient']!r}")
if (s2._sent_clip is not False or s2._sent_shown_objects is not False
        or s2._sent_focus is not False or s2._sent_sidechains != 0
        or s2._sent_slots is not False or s2._orient_request is None):
    fail("save_state marked viewer settings as sent or popped _orient_request")

# multi=True resolves shown_objects when objects exist, without marking sent
pm = py2Dmol.view(multi=True)
quiet(pm.add, helix(10), name="x")
quiet(pm.add, helix(10, turn=0.1), name="y")
quiet(pm.save_state, path("multi_before_render.json"))
pm_cfg = json.load(open(path("multi_before_render.json")))["config"]
if pm_cfg.get("shown_objects") != ["x", "y"] or pm._sent_shown_objects is not False:
    fail(f"multi=True save_state before render gave {pm_cfg.get('shown_objects')!r}, sent={pm._sent_shown_objects!r}")

# Live viewer: save_state after changing a setting must not swallow the pending delta
s2_live = py2Dmol.view(persistence=False)
quiet(s2_live.show)
quiet(s2_live.add, helix(10), chains=["A"] * 10, name="a")
s2_live._is_live = False  # set setting without triggering send yet, or test direct mutation + save
s2_live._clip = {"chain": "A", "positions": [1]}
s2_live._is_live = True
quiet(s2_live.save_state, path("live_pending_clip.json"))
k = len(EMITTED)
quiet(s2_live.add, helix(10, turn=0.1), chains=["A"] * 10, name="a")
live_msgs = messages(EMITTED[k:])
if not live_msgs or (live_msgs[0].get("viewer") or {}).get("clip") != {"chain": "A", "positions": [1]}:
    fail("save_state before incremental send swallowed pending clip update")

# Load into a fresh viewer: keeps receiver ID, restores _focus, next to_html() keeps all 5 settings
rec = py2Dmol.view()
rec_id = rec.config["viewer_id"]
quiet(rec.load_state, path("settings_before_render.json"))
if rec.config["viewer_id"] != rec_id:
    fail(f"load_state replaced viewer_id {rec_id} with {rec.config['viewer_id']}")
if rec._focus != want_settings["focus"]:
    fail(f"load_state did not restore _focus: got {rec._focus!r}")
html_rec, _ = quiet(rec.to_html)
vid_rec, cfg_rec = cfg_of_html(html_rec)
if vid_rec != rec_id:
    fail(f"exported HTML used viewer_id {vid_rec}, expected {rec_id}")
for k, wval in want_settings.items():
    if cfg_rec.get(k) != wval:
        fail(f"to_html after load_state lost {k}: got {cfg_rec.get(k)!r}, want {wval!r}")

# Loading a state file without 'overlay' in config does not raise KeyError on add() or reload
no_ov_doc = json.load(open(path("settings_before_render.json")))
no_ov_doc["config"].pop("overlay", None)
no_ov_doc["config"].pop("scatter", None)
no_ov_doc["config"].pop("heatmap", None)
json.dump(no_ov_doc, open(path("no_overlay.json"), "w"))
no_ov = py2Dmol.view()
quiet(no_ov.load_state, path("no_overlay.json"))
try:
    quiet(no_ov.add, helix(30, turn=0.3), chains=["B"] * 30, name="b")
    quiet(no_ov.load_state, path("three_frames.json"))
except KeyError as e:
    fail(f"state without overlay/scatter/heatmap raised KeyError: {e}")

if len(bad) == n0:
    print("save_state before render captures all 5 settings, load_state restores _focus, and missing overlay loads cleanly")


# --- FROZEN A6 FIXTURE AND S6 REGRESSIONS ----------------------------------
# Full frozen fixture: two objects ("traj" with two trajectory frames, PAE,
# named map, cleared confidence null on frame 1, overridden residue color,
# sidechain_atoms, focus, clip, slots, plugin payload; and "downsampled" with a
# 400x400 PAE whose residue count exceeds both the 300-cell grid width and
# len(coords)=60), plus S6 checks (sidechain_atoms preserved, current_object
# restored when not the last object, and missing overlay safe through save/html).
n0 = len(bad)
py2Dmol.register_plugin(
    "a6_frozen_plugin",
    "(function(){var P=window.py2dmolPlugins=window.py2dmolPlugins||{list:[],pending:[]};"
    "var d={name:'a6_frozen_plugin',version:'1',apiVersion:1,prims:function(){}};"
    "if(P.register)P.register(d);else P.pending.push(d);})();",
    version="1",
)

def _sample_sidechains(coords_arr):
    rows = []
    for pos in range(1, len(coords_arr) - 1):
        c = coords_arr[pos]
        rows.append([
            pos,
            "VAL",
            [["CB", round(float(c[0]) + 0.1, 2), round(float(c[1]) + 0.8, 2), round(float(c[2]) + 0.9, 2), "C"]],
        ])
    return rows

a6_rng = np.random.default_rng(42)
N1, N2, PAE_RES = 24, 60, 400
c1_0 = helix(N1, turn=0.0)
c1_1 = helix(N1, turn=0.15)
c2_0 = helix(N2, turn=0.4)
pae_24 = a6_rng.uniform(0, 25, size=(N1, N1))
cmap_24 = a6_rng.uniform(0, 1, size=(N1, N1))
pae_400 = a6_rng.uniform(0, 30, size=(PAE_RES, PAE_RES))
cmap_400 = a6_rng.uniform(0, 1, size=(PAE_RES, PAE_RES))

a6_src = py2Dmol.view(sidechains=True)
quiet(
    a6_src.add,
    c1_0,
    plddts=[88.0] * N1,
    chains=["A"] * 12 + ["B"] * 12,
    position_types=["P"] * N1,
    position_names=["VAL"] * N1,
    residue_numbers=list(range(1, N1 + 1)),
    pae=pae_24,
    maps={"contact": {"data": cmap_24, "vmin": 0.0, "vmax": 1.0,
                      "colors": ["#ffffff", "#253494"],
                      "xlabel": "Res", "ylabel": "Res"}},
    sidechain_atoms=_sample_sidechains(c1_0),
    align=True,
    name="traj",
)
quiet(
    a6_src.add,
    c2_0,
    plddts=[72.0] * N2,
    chains=["A"] * N2,
    position_types=["P"] * N2,
    position_names=["ALA"] * N2,
    residue_numbers=list(range(1, N2 + 1)),
    pae=pae_400,
    maps={"contact": cmap_400},
    align=False,
    name="downsampled",
)
# Switch current object back to "traj" by appending frame 1 (with cleared confidence)
quiet(
    a6_src.add,
    c1_1,
    plddts=None,
    sidechain_atoms=_sample_sidechains(c1_1),
    align=True,
    name="traj",
)
quiet(a6_src.set_color, "red", name="traj", position=3)
quiet(a6_src.focus, name="traj", position=3)
quiet(a6_src.clip, name="traj", position=(1, 10))
quiet(a6_src.set_slots, "structure", "contact")
quiet(a6_src.show_sidechains, name="traj", position=3)
a6_src.add_plugin("a6_frozen_plugin", {"markers": [3], "note": "frozen"},
                  object="traj", frame=0, options={"shown": True}, version="1")

quiet(a6_src.save_state, path("frozen_a6.json"))
a6_saved = json.load(open(path("frozen_a6.json")))

if a6_saved.get("current_object") != "traj":
    fail(f"S6 current_object on save: got {a6_saved.get('current_object')!r}, want 'traj'")
if (a6_saved.get("viewer_state") or {}).get("current_object_name") != "traj":
    fail(f"S6 viewer_state.current_object_name on save: got {(a6_saved.get('viewer_state') or {}).get('current_object_name')!r}, want 'traj'")
if not a6_saved["objects"][0]["frames"][0].get("sidechain_atoms"):
    fail("S6 sidechain_atoms missing from saved state JSON")

a6_dst = py2Dmol.view()
quiet(a6_dst.load_state, path("frozen_a6.json"))

diff = first_difference(a6_src, a6_dst)
if diff:
    fail(f"frozen A6 round-trip object/frame mismatch: {diff}")
if a6_dst.objects[0]["frames"][0].get("plddts") is None:
    fail("frozen A6 frame 0 lost plddts")
if a6_dst.objects[0]["frames"][1].get("plddts") is not None:
    fail(f"frozen A6 frame 1 cleared confidence came back as {a6_dst.objects[0]['frames'][1].get('plddts')!r}")
if not a6_dst.objects[0]["frames"][0].get("sidechain_atoms"):
    fail("S6 sidechain_atoms lost after load_state")
if a6_dst.objects[1]["frames"][0].get("pae_n") != PAE_RES or len(a6_dst.objects[1]["frames"][0]["coords"]) != N2:
    fail(f"downsampled PAE pae_n={a6_dst.objects[1]['frames'][0].get('pae_n')} vs len(coords)={len(a6_dst.objects[1]['frames'][0]['coords'])}")
if json.loads(json.dumps(a6_dst.objects[0].get("color"))) != {"type": "advanced", "value": {"position": {"3": "red"}}}:
    fail(f"frozen A6 overridden residue color mismatch: {a6_dst.objects[0].get('color')!r}")
if a6_dst._focus != {"object": "traj", "positions": [3]}:
    fail(f"frozen A6 focus mismatch: {a6_dst._focus!r}")
if a6_dst._clip != {"object": "traj", "positions": list(range(1, 10))}:
    fail(f"frozen A6 clip mismatch: {a6_dst._clip!r}")
if a6_dst._slots != {"views": ["structure", "contact"], "count": None}:
    fail(f"frozen A6 slots mismatch: {a6_dst._slots!r}")
if a6_dst._plugins != a6_src._plugins:
    fail(f"frozen A6 plugins mismatch: {a6_dst._plugins!r}")
if a6_dst._current_object_data is not a6_dst.objects[0]["frames"]:
    fail("S6 current_object not restored: _current_object_data points to wrong object")
else:
    # An unnamed add() continues the restored current_object ("traj"), not "downsampled"
    quiet(a6_dst.add, helix(N1, turn=0.25))
    if len(a6_dst.objects[0]["frames"]) != 3 or len(a6_dst.objects[1]["frames"]) != 1:
        fail(f"after current_object restore, unnamed add appended to wrong object: {[len(o['frames']) for o in a6_dst.objects]}")

# Missing overlay/scatter/heatmap on frozen fixture also stays safe through save_state & to_html
a6_no_ov = json.load(open(path("frozen_a6.json")))
for k_rm in ("overlay", "scatter", "heatmap"):
    a6_no_ov["config"].pop(k_rm, None)
json.dump(a6_no_ov, open(path("frozen_a6_no_ov.json"), "w"))
a6_min = py2Dmol.view()
quiet(a6_min.load_state, path("frozen_a6_no_ov.json"))
try:
    quiet(a6_min.save_state, path("frozen_a6_resaved.json"))
    _h_min, _ = quiet(a6_min.to_html)
    if "a6_frozen_plugin" not in _h_min:
        fail("to_html after loading frozen fixture without overlay dropped plugin")
except Exception as e:
    fail(f"frozen fixture without overlay failed on save_state/to_html: {type(e).__name__}: {e}")

if len(bad) == n0:
    print("frozen A6 fixture and S6 regressions (sidechain_atoms, current_object, missing overlay): ok")


if bad:
    print(f"{len(bad)} check(s) failed")
    sys.exit(1)
print("ok")
