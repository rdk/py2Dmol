"""The PYTHON api's own page, with two objects, checked in a real browser.

    python3 tests/python_page.py

The Python path builds its page from `_display_viewer` and loads core/mol.js
and the cartoon plugin and nothing else - no object list, no sequence strip -
so what it covers is the RENDERER'S multi-object handling, reached through the
state that `view.set_color`, `set_sse` and `add_contacts` write:

  * one object drawn to begin with, exactly as a Python page has always been;
  * each object's per-position colour on its own residue (both objects here
    colour their residue 3, and the two must not be the same colour);
  * forced secondary structure on the object that was given it, and not on the
    other object's residue of the same number;
  * a contact of "chain A 10 to 20" in EACH object, which both objects have -
    each must resolve inside its own window, or one of them draws twice and
    the other not at all.

IPython is stubbed when it is absent: the module imports it at load time, and
nothing here displays anything.
"""
import atexit, http.server, json, os, re, shutil, socketserver, sys, tempfile, threading, types, time
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import cdp  # noqa: E402
from probe_js import HELPERS, DEADLINE, check_js  # noqa: E402

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
PROBE_NAME = f'_pypage_{os.getpid()}.html'
PROBE = os.path.join(ROOT, PROBE_NAME)

try:
    import IPython.display  # noqa: F401
except ImportError:
    ip = types.ModuleType('IPython'); disp = types.ModuleType('IPython.display')
    for n in ('display', 'HTML', 'Javascript', 'update_display'):
        setattr(disp, n, lambda *a, **k: None)
    ip.display = disp
    sys.modules['IPython'] = ip; sys.modules['IPython.display'] = disp
if not os.environ.get('PY2DMOL_TEST_INSTALLED'):
    sys.path.insert(0, ROOT)
import py2Dmol


def _write_chain_pdb(path, n_res):
    """Write a synthetic protein chain (N, CA, C, O, CB) with n_res positions."""
    lines = []
    atom_id = 1
    for i in range(n_res):
        res_seq = i + 1
        # Extended 3.76 A step zig-zag chain so unforced SSE stays coil/'none' at index 5
        # while staying within CA-CA step limits for sidechain local frames.
        x = i * 3.3
        y = 1.8 if (i % 2 == 0) else 0.0
        z = ((i % 3) - 1) * 0.3
        for name, dx, dy, dz, elem in (
            ('N',  -0.6,  0.2, 0.0, 'N'),
            ('CA',  0.0,  0.0, 0.0, 'C'),
            ('C',   0.7, -0.1, 0.2, 'C'),
            ('O',   0.9, -0.9, 0.8, 'O'),
            ('CB',  0.1,  0.8, 0.9, 'C'),
        ):
            lines.append(
                f'ATOM  {atom_id:5d}  {name:<3s} VAL A{res_seq:4d}    '
                f'{x + dx:8.3f}{y + dy:8.3f}{z + dz:8.3f}  1.00 50.00          {elem:>2s}'
            )
            atom_id += 1
    lines.extend(('TER', 'END'))
    with open(path, 'w', encoding='utf-8') as f:
        f.write('\n'.join(lines) + '\n')


_FIXTURE_TMP = tempfile.TemporaryDirectory(prefix='py2dmol-pypage-fix-')
atexit.register(_FIXTURE_TMP.cleanup)
_UBQ_FIXTURE = os.path.join(_FIXTURE_TMP.name, 'ubq76.pdb')
_PEP_FIXTURE = os.path.join(_FIXTURE_TMP.name, 'pep68.pdb')
_write_chain_pdb(_UBQ_FIXTURE, 76)
_write_chain_pdb(_PEP_FIXTURE, 68)

# ...and the state pipeline both ways, before the page: what Python saves must
# reload in Python, and what the WEB saves - which carries keys Python has
# never seen, `shown_objects` among them - must not choke it.
def _check_state_round_trip():
    a = py2Dmol.view()
    a.add_pdb(_UBQ_FIXTURE, name='ubq')
    a.add_pdb(_PEP_FIXTURE, name='pep')
    a.set_color('red', name='ubq', position=3)
    a.add_contacts([['A', 10, 'A', 20, 1.0]], name='pep')
    # chain= AND position= TOGETHER MEANT THE UNION, and the selector on the JS
    # side reads that pair as the intersection. One word cannot mean two things
    # across two languages, and quietly changing which one Python meant would
    # recolour existing notebooks - so the combination is refused by name.
    # Either key ALONE is untouched, which is what the two calls below check.
    try:
        a.set_color('red', chain='A', position=3)
        raise AssertionError('set_color(chain=, position=) must refuse the'
                             ' combination - it used to mean the union while'
                             ' a JS selector reads it as the intersection')
    except ValueError as e:
        assert 'ambiguous' in str(e), e
    a.set_color('green', name='ubq', chain='A')
    a.set_color('blue', name='ubq', position=7)
    # ...AND THE VIEWER SETTINGS, which the round trip was losing. Save before
    # rendering so save_state() itself must sync them without needing show(),
    # and check focus alongside clip and shown_objects. `multi` is read from
    # the config and re-resolved against whatever objects exist.
    a.clip(name='ubq', position=(0, 5))
    a.focus(name='ubq', position=3)
    a.show_objects(['ubq', 'pep'])
    path = os.path.join(tempfile.gettempdir(), 'py2dmol_state_check.json')
    a.save_state(path)
    st = json.load(open(path))
    assert st['config'].get('focus') == {'object': 'ubq', 'positions': [3]}, st['config'].get('focus')
    a._display_viewer(static_data=a.objects)
    b = py2Dmol.view(); b.load_state(path)
    # ...compared THROUGH JSON. A position map is keyed by an int in memory and
    # by a string once it has been through a file, because that is what JSON
    # keys are; JS reads either, so the two states mean the same thing and a
    # literal comparison would fail on the round trip it is meant to bless.
    def shape(view):
        return json.loads(json.dumps(
            [[o.get('color'), o.get('contacts')] for o in view.objects]))
    same = shape(a) == shape(b)
    b._display_viewer(static_data=b.objects)
    assert b.config.get('focus') == {'object': 'ubq', 'positions': [3]}, b.config.get('focus')
    viewer_own = (b.config.get('clip'), b.config.get('shown_objects'))
    # ...now the web's extra keys
    st['viewer_state']['shown_objects'] = ['ubq', 'pep']
    st['objects'][0]['viewerState'] = {'style': 'tube', 'styleChosen': True}
    json.dump(st, open(path, 'w'))
    c = py2Dmol.view(); c.load_state(path)
    os.remove(path)
    # ...AND LEAVE NO MARK ON THE MODULE. _LENT_BUNDLE is process state: the
    # first viewer to reach _display_viewer writes the library and every later
    # one writes a request to borrow it. A check that builds a viewer here and
    # nowhere the page can see it would make the page's OWN first viewer a
    # borrower, with nothing on the page lending - a blank page and a dozen
    # unrelated failures.
    py2Dmol.viewer._LENT_BUNDLE = None
    return same, [len(o['frames']) for o in c.objects], viewer_own

SAME, WEB_FRAMES, VIEWER_OWN = _check_state_round_trip()

# SIDE CHAINS, WHICH PYTHON COULD NOT ASK FOR AT ALL until show_sidechains.
# The flag carries the atoms - without it there is no table and nothing to draw
# - and the two verbs are RELATIVE, so this is 10-14 minus 12.
v = py2Dmol.view(sidechains=True)
v.add_pdb(_UBQ_FIXTURE, name='ubq')
v.add_pdb(_PEP_FIXTURE, name='pep')
v.set_color('red', name='ubq', position=3)      # ubq's OWN residue 3
v.set_color('blue', name='pep', position=3)     # pep's own residue 3
v.set_sse('H', name='pep', position=5)
# ...and a contact in EACH object, between residues both objects have: chain A
# 10-20 exists in ubq and in pep, so each must resolve inside its own window
v.add_contacts([['A', 10, 'A', 20, 1.0]], name='ubq')
v.add_contacts([['A', 10, 'A', 20, 1.0]], name='pep')
v.show_sidechains(name='ubq', position=(10, 15))
v.hide_sidechains(name='ubq', position=12)

# ...and two more, THE SAME LENGTH, one carrying chains and one carrying none.
# The renderer's per-field caches let a frame that omits `chains` inherit the
# last array it saw, which is right within an object - a trajectory writes them
# on frame 0 and omits them after - and was guarded by nothing but
# `length === n`. Two objects of equal length therefore inherited each other's:
# switch from the two-chain one to the one-chain one and it was drawn as two
# chains, split at a break that is not in it. The lengths must MATCH for this to
# probe anything, which is why they are built rather than loaded.
import numpy as _np
_t = _np.linspace(0, 8 * _np.pi, 60)
_helix = _np.stack([_np.cos(_t) * 5, _np.sin(_t) * 5, _t * 1.5], axis=1)
v.add(_helix, align=False, name='twochain', chains=['A'] * 30 + ['B'] * 30)
v.add(_helix, align=False, name='nochain')          # no chains at all
v.add(_helix, align=False, name='nochain')          # ...and a second frame

body = v._display_viewer(static_data=v.objects)

# --- FROZEN A6 FIXTURE: save_state -> load_state -> browser verification ----
def _build_and_reload_a6_fixture():
    py2Dmol.register_plugin(
        'a6_page_plugin',
        "(function(){var P=window.py2dmolPlugins=window.py2dmolPlugins||{list:[],pending:[]};"
        "var d={name:'a6_page_plugin',version:'1',apiVersion:1,prims:function(){}};"
        "if(P.register)P.register(d);else P.pending.push(d);})();",
        version='1',
    )
    rng = _np.random.default_rng(7)
    n1, n2, pae_res = 24, 60, 400
    t1 = _np.linspace(0, 6 * _np.pi, n1)
    c1_0 = _np.stack([_np.cos(t1) * 5, _np.sin(t1) * 5, t1 * 1.5], axis=1)
    c1_1 = _np.stack([_np.cos(t1 + 0.2) * 5, _np.sin(t1 + 0.2) * 5, t1 * 1.5], axis=1)
    t2 = _np.linspace(0, 8 * _np.pi, n2)
    c2_0 = _np.stack([_np.cos(t2) * 5, _np.sin(t2) * 5, t2 * 1.5], axis=1)

    def sc_rows(coords_arr):
        return [
            [pos, 'VAL', [['CB', round(float(coords_arr[pos][0]) + 0.1, 2),
                           round(float(coords_arr[pos][1]) + 0.8, 2),
                           round(float(coords_arr[pos][2]) + 0.9, 2), 'C']]]
            for pos in range(1, len(coords_arr) - 1)
        ]

    src = py2Dmol.view(sidechains=True, id='a6_frozen_viewer')
    src.add(
        c1_0,
        plddts=[88.0] * n1,
        chains=['A'] * 12 + ['B'] * 12,
        position_types=['P'] * n1,
        position_names=['VAL'] * n1,
        residue_numbers=list(range(1, n1 + 1)),
        pae=rng.uniform(0, 25, size=(n1, n1)),
        maps={'contact': {'data': rng.uniform(0, 1, size=(n1, n1)),
                          'vmin': 0.0, 'vmax': 1.0,
                          'colors': ['#ffffff', '#253494'],
                          'xlabel': 'Res', 'ylabel': 'Res'}},
        sidechain_atoms=sc_rows(c1_0),
        align=True,
        name='traj',
    )
    src.add(
        c2_0,
        plddts=[72.0] * n2,
        chains=['A'] * n2,
        position_types=['P'] * n2,
        position_names=['ALA'] * n2,
        residue_numbers=list(range(1, n2 + 1)),
        pae=rng.uniform(0, 30, size=(pae_res, pae_res)),
        maps={'contact': rng.uniform(0, 1, size=(pae_res, pae_res))},
        align=False,
        name='downsampled',
    )
    # Append frame 1 to "traj" with cleared confidence (None) so current_object is "traj"
    src.add(
        c1_1,
        plddts=None,
        sidechain_atoms=sc_rows(c1_1),
        align=True,
        name='traj',
    )
    src.set_color('red', name='traj', position=3)
    src.focus(name='traj', position=3)
    src.clip(name='traj', position=(1, 10))
    src.set_slots('structure', 'contact')
    src.show_sidechains(name='traj', position=3)
    src.add_plugin('a6_page_plugin', {'markers': [3]}, object='traj', frame=0, options={'shown': True}, version='1')

    a6_path = os.path.join(_FIXTURE_TMP.name, 'a6_frozen_page.json')
    src.save_state(a6_path)
    saved_doc = json.load(open(a6_path))
    reloaded = py2Dmol.view(id='a6_frozen_viewer_dst')
    reloaded.load_state(a6_path)
    a6_meta = {
        'saved_current_object': saved_doc.get('current_object'),
        'reloaded_viewer_id': reloaded.config.get('viewer_id'),
        'reloaded_current_is_traj': reloaded._current_object_data is reloaded.objects[0]['frames'],
        'reloaded_sc_len': len(reloaded.objects[0]['frames'][0].get('sidechain_atoms') or []),
        'reloaded_f1_plddt': reloaded.objects[0]['frames'][1].get('plddts'),
        'reloaded_downsampled_pae_n': reloaded.objects[1]['frames'][0].get('pae_n'),
    }
    html_fragment = reloaded._display_viewer(static_data=reloaded.objects, include_libs=False)
    return a6_meta, html_fragment

A6_META, a6_body = _build_and_reload_a6_fixture()
body = body + '\n' + a6_body

JS = """
<script>
window.addEventListener('load', () => {
  //HELPERS
  const go = async () => {
    const R = {};
    try {
      await settle();
      const ids = Object.keys(window.py2dmol_viewers || {});
      R.viewers = ids;
      const r = window.py2dmol_viewers[ids[0]].renderer;
      // WHAT PYTHON ASKED FOR, AS THE OBJECT SEES IT. The set is the
      // object's own numbering and the requests are replayed in order, so
      // show(10..14) then hide(12) is four residues and not five.
      //
      // 🔴 `map` AND `table` ARE THE RENDERER'S, WHICH MEANS THE DRAWN
      // OBJECT'S - so reading them here reads whichever object the page opened
      // on, and this leg passed only because that is ubq. It is ubq again, and
      // they are still taken below, after ubq is picked: a leg that measures
      // the right thing for a reason it does not state is one line from
      // measuring the wrong one.
      R.sc = {
        set: [...((r.objectsData.ubq || {}).sidechains || [])].sort((a, b) => a - b),
      };
      R.objects = Object.keys(r.objectsData);
      R.drawn = r.drawnObjects();
      R.current = r.currentObjectName;
      R.n = r.coords.length;
      R.merged = !!(r.multiState && r.multiState.enabled);
      const col = (i) => { const c = r.getAtomColor(i, r._getEffectiveColorMode(i));
        return [c.r, c.g, c.b].join(','); };
      R.colourOfThird = col(3);
      // --- TWO OBJECTS OF THE SAME LENGTH, and only one of them has chains.
      // BEFORE the merge below, and never through setShownObjects: both of
      // those build a chains array of their own, so neither ever asks the
      // per-field caches anything. The route that inherits is the single
      // object one - _switchToObject then setFrame - which is what the object
      // picker calls, and it was reusing the LAST object's arrays whenever the
      // new one omitted them and the lengths happened to match.
      const pick = async (name) => { r._switchToObject(name); r.setFrame(0); await settle(); };
      await pick('twochain');
      R.twoChain = [...new Set(r.chains)].sort().join('');
      await pick('nochain');
      R.noChain = [...new Set(r.chains)].sort().join('');
      R.noChainN = r.coords.length;
      // ...and the inheritance the cache exists for: frame 1 of twochain
      // carries no chains of its own and must still be AB
      await pick('twochain');
      r.setFrame(1); await settle();
      R.inheritF0 = [...new Set(r.chains)].sort().join('');
      await pick('ubq');
      // ...and now the renderer-level half of the side-chain question, with
      // ubq the object it is about. See R.sc above.
      R.sc.map = r.sidechainMap ? r.sidechainMap.size : -1;
      R.sc.table = !!(r.sidechains);

      // ...now show BOTH, which the renderer supports even with no list UI.
      // Named rather than "all of them": the page carries two more objects for
      // the equal-length check below, and this measures the merge of these two.
      r.setShownObjects(['ubq', 'pep']);
      await settle();
      R.bothDrawn = r.drawnObjects();
      R.bothN = r.coords.length;
      R.bothMerged = !!(r.multiState && r.multiState.enabled);
      const offs = r.multiState.sourceOffsets;
      R.offsets = offs;
      R.ubqThird = col(offs[0] + 3);
      R.pepThird = col(offs[1] + 3);
      // the forced SSE of pep's residue 5 must be pep's, not ubq's
      R.sseAt = (r.forcedSseFor ? r.forcedSseFor([offs[1] + 5]) : '?');
      R.sseOther = (r.forcedSseFor ? r.forcedSseFor([offs[0] + 5]) : '?');
      // ...and the contact of ubq resolves inside ubq
      R.contactSegs = r.segmentIndices.filter((s) => s.type === 'C')
        .map((s) => [s.idx1, s.idx2, (r.ownerOf(s.idx1) || {}).name,
          (r.ownerOf(s.idx2) || {}).name]);

      // --- FROZEN A6 FIXTURE IN BROWSER (reloaded from save_state) ---
      const a6Viewer = window.py2dmol_viewers['a6_frozen_viewer_dst'];
      if (!a6Viewer || !a6Viewer.renderer) {
        R.a6 = { missing: true };
      } else {
        const ar = a6Viewer.renderer;
        const a6cfg = (window.py2dmol_configs || {})['a6_frozen_viewer_dst'] || {};
        ar._switchToObject('traj');
        ar.setFrame(0);
        await settle();
        const colA6 = (i) => {
          const c = ar.getAtomColor(i, ar._getEffectiveColorMode(i));
          return [c.r, c.g, c.b].join(',');
        };
        const f0Plddt0 = ar.plddts ? ar.plddts[0] : null;
        const f0SidechainMap = ar.sidechainMap ? ar.sidechainMap.size : 0;
        const f0SidechainsTable = !!ar.sidechains;
        const f0SidechainSet = [...((ar.objectsData.traj || {}).sidechains || [])].sort((a, b) => a - b);
        const f0Col3 = colA6(3);
        const f0Col4 = colA6(4);
        const f0Maps = window.Heatmap ? Object.keys(window.Heatmap.mapsOfFrame(ar.objectsData.traj.frames[0])) : [];
        ar.setFrame(1);
        await settle();
        const f1Plddt0 = ar.plddts ? ar.plddts[0] : null;
        ar._switchToObject('downsampled');
        ar.setFrame(0);
        await settle();
        const dsCoordsLen = ar.coords ? ar.coords.length : 0;
        const dsHeatmapN = ar.heatmapRenderer ? ar.heatmapRenderer.n : 0;
        const dsHeatmapRes = ar.heatmapRenderer ? ar.heatmapRenderer.residues : 0;
        const dsMaps = window.Heatmap ? Object.keys(window.Heatmap.mapsOfFrame(ar.objectsData.downsampled.frames[0])) : [];
        const pp = window.py2dmolPlugins && window.py2dmolPlugins.snapshot
          ? window.py2dmolPlugins.snapshot(ar) : null;
        R.a6 = {
          objects: Object.keys(ar.objectsData),
          trajFrames: (ar.objectsData.traj || {}).frames ? ar.objectsData.traj.frames.length : 0,
          downsampledFrames: (ar.objectsData.downsampled || {}).frames ? ar.objectsData.downsampled.frames.length : 0,
          f0Plddt0,
          f1Plddt0,
          f0SidechainMap,
          f0SidechainsTable,
          f0SidechainSet,
          f0Col3,
          f0Col4,
          f0Maps,
          dsCoordsLen,
          dsHeatmapN,
          dsHeatmapRes,
          dsMaps,
          cfgFocus: a6cfg.focus || null,
          cfgClip: a6cfg.clip || null,
          cfgSlots: a6cfg.slots || null,
          plugin: pp && pp.a6_page_plugin ? pp.a6_page_plugin : null,
        };
      }
    } catch (e) { R.error = String((e && e.stack) || e); }
    await fetch('/_result', {method: 'POST', body: JSON.stringify(R)});
  };
  setTimeout(go, 300);
});
</script>
"""
JS = JS.replace("//HELPERS", HELPERS)
check_js(JS if "PAGE_JS" not in globals() else PAGE_JS)
page = ('<!doctype html><html><head><meta charset="utf-8"></head><body>'
        + body + JS + '</body></html>')
# the page references the bundles by relative path from the repo root
open(PROBE, 'w').write(page)

box = []
class H(http.server.SimpleHTTPRequestHandler):
    def __init__(self, *a, **k): super().__init__(*a, directory=ROOT, **k)
    def log_message(self, *a): pass
    def do_POST(self):
        box.append(json.loads(self.rfile.read(int(self.headers.get('Content-Length', 0)))))
        self.send_response(200); self.send_header('Content-Length', '2')
        self.end_headers(); self.wfile.write(b'ok')

socketserver.ThreadingTCPServer.allow_reuse_address = True
httpd = socketserver.ThreadingTCPServer(('127.0.0.1', 0), H); httpd.daemon_threads = True
port = httpd.server_address[1]
threading.Thread(target=httpd.serve_forever, daemon=True).start()
prof = os.path.join(tempfile.gettempdir(), f'py2dmol-pypage-{os.getpid()}')
p, prof = cdp.launch_url(f'http://127.0.0.1:{port}/{PROBE_NAME}', prof,
                         extra_args=['--window-size=1000,1000'])
try:
    end = time.time() + DEADLINE
    while not box and time.time() < end: time.sleep(0.5)
finally:
    p.kill(); httpd.shutdown()
    try: os.remove(PROBE)
    except OSError: pass
    shutil.rmtree(prof, ignore_errors=True)
R = box[0] if box else {'error': 'no result posted'}
if R.get('error'):
    sys.exit('page error: ' + R['error'])

print(f"state round trip: python->python same {SAME}, web file loads {WEB_FRAMES}")
print(f"objects {R['objects']}, drawn {R['drawn']} ({R['n']} positions,"
      f" merged {R['merged']})")
print(f"  both shown: {R['bothDrawn']} ({R['bothN']} positions,"
      f" offsets {R['offsets']})")
print(f"  residue 3: ubq {R['ubqThird']}, pep {R['pepThird']}")
print(f"  forced SSE: pep 5 -> {R['sseAt']!r}, ubq 5 -> {R['sseOther']!r}")
print(f"  contacts: {R['contactSegs']}")
print(f"  equal-length objects: twochain {R.get('twoChain')!r},"
      f" nochain {R.get('noChain')!r} ({R.get('noChainN')} positions),"
      f" inherited within twochain {R.get('inheritF0')!r}")

bad = []
if not SAME:
    bad.append("a state file saved from Python did not reload with the same"
               " per-object colours and contacts")
if VIEWER_OWN != ({'object': 'ubq', 'positions': [0, 1, 2, 3, 4]}, ['ubq', 'pep']):
    bad.append(f"a reloaded state came back with clip/shown_objects"
               f" {VIEWER_OWN} - _display_viewer writes those keys from the"
               " private fields and pops them when it does not find one, so"
               " restoring them into the config alone loses them again")
if WEB_FRAMES != [1, 1]:
    bad.append(f"a state file saved by the WEB - which carries shown_objects and"
               f" a per-object viewerState - loaded as {WEB_FRAMES}")
# THE FIRST OBJECT, which is the order the page's author chose. Opening on the
# one with the most FRAMES instead was built and declined - see parts/ui.js.
if R['drawn'] != ['ubq'] or R['merged']:
    bad.append(f"a Python page opened showing {R['drawn']} - one object is the"
               " resting state there as everywhere else, and it is the first")
if R['bothDrawn'] != ['ubq', 'pep'] or not R['bothMerged']:
    bad.append(f"showing both left {R['bothDrawn']}")
sc = R.get('sc') or {}
print(f"  side chains: python asked for {sc.get('set')}, {sc.get('map')} atom"
      f" positions materialised (table: {sc.get('table')})")
if not sc.get('table'):
    bad.append('view(sidechains=True) sent no side-chain table, so this leg is'
               ' measuring nothing')
elif sc.get('set') != [10, 11, 13, 14]:
    bad.append(f"show_sidechains(position=(10, 15)) then"
               f" hide_sidechains(position=12) left {sc.get('set')}, wanted"
               " [10, 11, 13, 14] - the two verbs are relative and replayed in"
               " order, so the hide has to subtract from the show")
elif not sc.get('map'):
    bad.append('the set is right but nothing was materialised - the request'
               ' reached the object and no side chain was drawn')
# ...+ the side-chain atoms, which are APPENDED positions: 144 is the two
# objects' residues and the rest is what the request above drew.
if R['bothN'] != 144 + sc.get('map', 0) or R['offsets'] != [0, 76]:
    bad.append(f"the merge came out {R['bothN']} positions at {R['offsets']}")
if R['ubqThird'] == R['pepThird']:
    bad.append(f"both objects' residue 3 is {R['ubqThird']} - a per-position"
               " colour set from Python landed on the wrong object")
if R['sseAt'] != 'H' or R['sseOther'] != 'none':
    bad.append(f"forced SSE reads {R['sseAt']!r} on the object given it and"
               f" {R['sseOther']!r} on the other")
if R.get('twoChain') != 'AB':
    bad.append(f"the two-chain object reads {R.get('twoChain')!r}, so this pair"
               " cannot show the inheritance and the check below proves nothing")
if R.get('noChain') != 'A':
    bad.append(f"an object with no chains of its own reads {R.get('noChain')!r}"
               " after a two-chain object of the SAME LENGTH was shown - the"
               " per-field caches are the renderer's, not the object's, and"
               " `length === n` is not enough to tell two objects apart")
if R.get('inheritF0') != 'AB':
    bad.append(f"twochain reads {R.get('inheritF0')!r} - dropping the caches"
               " between objects has broken the inheritance they exist for,"
               " where a later frame omits what frame 0 carried")

owners = [c[2] for c in R['contactSegs']]
if sorted(owners) != ['pep', 'ubq'] or any(c[2] != c[3] for c in R['contactSegs']):
    bad.append(f"the two contacts resolved to {R['contactSegs']} - each names"
               " chain A 10 to 20, which both objects have")

# --- FROZEN A6 FIXTURE CHECKS ---
if A6_META.get('saved_current_object') != 'traj':
    bad.append(f"A6 S6 save_state current_object={A6_META.get('saved_current_object')!r}, want 'traj'")
if not A6_META.get('reloaded_current_is_traj'):
    bad.append("A6 S6 load_state did not restore current_object='traj'")
if A6_META.get('reloaded_viewer_id') != 'a6_frozen_viewer_dst':
    bad.append(f"A6 load_state overwrote viewer_id: {A6_META.get('reloaded_viewer_id')!r}")
if not A6_META.get('reloaded_sc_len'):
    bad.append("A6 S6 load_state dropped sidechain_atoms on frame 0")
if A6_META.get('reloaded_f1_plddt') is not None:
    bad.append(f"A6 cleared confidence on frame 1 came back as {A6_META.get('reloaded_f1_plddt')!r}")
if A6_META.get('reloaded_downsampled_pae_n') != 400:
    bad.append(f"A6 downsampled PAE pae_n={A6_META.get('reloaded_downsampled_pae_n')!r}, want 400")

a6r = R.get('a6') or {}
if a6r.get('missing'):
    bad.append("A6 frozen viewer did not mount in browser")
else:
    print(f"A6 frozen fixture in browser: objects={a6r.get('objects')}, f0_plddt={a6r.get('f0Plddt0')}, "
          f"f1_plddt={a6r.get('f1Plddt0')}, sc_map={a6r.get('f0SidechainMap')}, "
          f"ds_grid={a6r.get('dsHeatmapN')}/{a6r.get('dsHeatmapRes')} (coords={a6r.get('dsCoordsLen')})")
    if a6r.get('objects') != ['traj', 'downsampled']:
        bad.append(f"A6 browser objects={a6r.get('objects')!r}")
    if a6r.get('trajFrames') != 2 or a6r.get('downsampledFrames') != 1:
        bad.append(f"A6 browser frame counts=({a6r.get('trajFrames')}, {a6r.get('downsampledFrames')})")
    if a6r.get('f0Plddt0') != 88 or a6r.get('f1Plddt0') != 50:
        bad.append(f"A6 browser confidence f0={a6r.get('f0Plddt0')}, f1={a6r.get('f1Plddt0')} (want 88 then cleared->50)")
    if not a6r.get('f0SidechainsTable') or not a6r.get('f0SidechainMap'):
        bad.append(f"A6 browser lost sidechains after state round-trip: table={a6r.get('f0SidechainsTable')}, map={a6r.get('f0SidechainMap')}")
    if 3 not in (a6r.get('f0SidechainSet') or []):
        bad.append(f"A6 browser sidechain selector={a6r.get('f0SidechainSet')!r}, want to include 3")
    if a6r.get('f0Col3') != '255,0,0' or a6r.get('f0Col3') == a6r.get('f0Col4'):
        bad.append(f"A6 browser overridden residue 3 color={a6r.get('f0Col3')!r} vs 4={a6r.get('f0Col4')!r}")
    if sorted(a6r.get('f0Maps') or []) != ['contact', 'pae']:
        bad.append(f"A6 browser traj maps={a6r.get('f0Maps')!r}, want ['contact', 'pae']")
    if a6r.get('dsCoordsLen') != 60 or a6r.get('dsHeatmapN') != 300 or a6r.get('dsHeatmapRes') != 400:
        bad.append(f"A6 browser downsampled PAE grid={a6r.get('dsHeatmapN')}, residues={a6r.get('dsHeatmapRes')}, coords={a6r.get('dsCoordsLen')}")
    if sorted(a6r.get('dsMaps') or []) != ['contact', 'pae']:
        bad.append(f"A6 browser downsampled maps={a6r.get('dsMaps')!r}, want ['contact', 'pae']")
    if a6r.get('cfgFocus') != {'object': 'traj', 'positions': [3]}:
        bad.append(f"A6 browser focus config={a6r.get('cfgFocus')!r}")
    if a6r.get('cfgClip') != {'object': 'traj', 'positions': list(range(1, 10))}:
        bad.append(f"A6 browser clip config={a6r.get('cfgClip')!r}")
    if a6r.get('cfgSlots') != {'views': ['structure', 'contact'], 'count': None}:
        bad.append(f"A6 browser slots config={a6r.get('cfgSlots')!r}")
    plug = a6r.get('plugin') or {}
    if not plug.get('payloads') or plug['payloads'][0].get('payload') != {'markers': [3]}:
        bad.append(f"A6 browser plugin payload={plug!r}")

for m in bad:
    print('FAIL:', m)
sys.exit(1 if bad else 0)
