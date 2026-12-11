"""A STATE FILE COMES BACK AS IT WAS SAVED, INTO THE VIEWER THAT LOADS IT.

    python3 tests/state_roundtrip.py

save_state() and load_state() in Python, with no browser:

  * the receiving viewer keeps its own ID. The saved config carries the ID of
    the viewer that wrote the file, so two viewers that loaded one file shared
    an ID, and a viewer on screen addressed its updates to one that was not.

IPython is stubbed with a recorder of what would be displayed, and Gemmi is
stubbed when it is not installed (only add_pdb() reads it).
"""
import contextlib
import io
import json
import os
import shutil
import sys
import tempfile
import types

EMITTED = []          # (display_id, html) of every output the viewers emit


class _HTML:
    def __init__(self, data=None, *a, **k):
        self.data = data


class _Handle:
    def __init__(self, display_id):
        self.display_id = display_id

    def update(self, obj, *a, **k):
        EMITTED.append((self.display_id, getattr(obj, "data", str(obj))))


def _display(obj, *a, display_id=None, **k):
    EMITTED.append((display_id, getattr(obj, "data", str(obj))))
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
sys.path.insert(0, ROOT)
import numpy as np  # noqa: E402
import py2Dmol  # noqa: E402

TMP = tempfile.mkdtemp(prefix="py2dmol_state_")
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

shutil.rmtree(TMP, ignore_errors=True)
if bad:
    print(f"{len(bad)} check(s) failed")
    sys.exit(1)
print("ok")
