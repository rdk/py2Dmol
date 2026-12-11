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

shutil.rmtree(TMP, ignore_errors=True)
if bad:
    print(f"{len(bad)} check(s) failed")
    sys.exit(1)
print("ok")
