"""The one list of what JavaScript this project has, and who needs it.

    python3 tools/bundle.py check     # every consumer agrees with MODULES
    python3 tools/bundle.py build --out DIR   # build every bundle into DIR
    python3 tools/bundle.py build --out DIR embed   # ...or just one
    python3 tools/bundle.py stage DIR # copy this working tree to DIR and build
                                      # its bundles there: what the gates test
    python3 tools/bundle.py dev       # regenerate dev.html alone
    python3 tools/bundle.py release   # write the committed bundles and their
                                      # record (`build` with no --out is this)
    python3 tools/bundle.py verify --fast   # the release check: the committed
                                            # bundles match their record
    python3 tools/bundle.py verify    # ...and rebuild byte for byte
    python3 tools/bundle.py show      # print the manifest

Building needs the pinned terser: run `npm ci` once.

WHY THIS EXISTS. The same set of files was written out by hand in five places -
index.html's script tags, viewer.py's inline reads, tests/run.sh's
terser loop, and setup.py's package_data - and they had already drifted apart:

  * setup.py did not ship viewer-cartoon-gpu.min.js, which viewer.py opens
    unconditionally. A wheel built by CI raised FileNotFoundError on the first
    show(); a wheel built here did not, because setuptools-scm covered for it.
  * tests/run.sh built viewer-seq.min.js on every run and nothing consumed it,
    while viewer-align.js had no .min.js at all.
  * viewer-msa.min.js, 63 KB, is committed and consumed by nothing.

Five lists that must agree, and nothing checking them, is one list plus four
copies waiting to rot - and the file split about to happen turns nine files into
twenty. So the manifest below is the list, `check` derives every consumer from
it, and tests/run.sh runs `check` in the node lane.

This is deliberately NOT a bundler. The files are classic scripts sharing one
global scope; they concatenate with no ceremony (verified - the whole set passes
`node --check` when cat'd together) and load with plain <script> tags. What is
needed is a manifest, not a module system.
"""
import os
import re
import subprocess
import sys

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))


class Mod:
    """One JavaScript file, and everything that decides who gets it.

    `targets` is which HTML entry points load it. `inlined` is whether
    viewer.py reads it into the notebook's HTML - which is a different question,
    because the notebook has no <script src> at all. `minified` follows from
    `inlined`: a .min.js exists to be inlined and for no other reason.

    `standalone` marks a file that must NEVER be concatenated or inlined.
    align/align.js is the only one: it starts its Worker by having the worker
    importScripts *itself*, found through document.currentScript.src. With no
    URL of its own that lookup returns '' and it silently runs TM-align on the
    main thread instead - seconds of frozen page, no error.
    """

    def __init__(self, name, path, targets, inlined=False, standalone=False):
        self.name = name
        self.path = path
        self.targets = set(targets)
        self.inlined = inlined
        self.standalone = standalone

    @property
    def minified(self):
        # NOTHING is minified on its own any more - see BUNDLES. Kept so
        # check() can say so when a stray .min.js turns up beside a source.
        return False

    @property
    def min_path(self):
        return self.path[:-3] + '.min.js'


# IN LOAD ORDER. The order of this list is the order the tags are written and
# the order a bundle concatenates in - parts before core/mol, which installs
# them; cartoon/geom before cartoon/paint2d, which reads its vocabulary.
MODULES = [
    # FIRST, and it is the only tag index.html carries beside the bundle: it
    # cannot be concatenated (see Mod.standalone), and everything that uses it
    # - the renderer's align methods - only reaches for window.Align at click
    # time, so being early costs nothing and keeps one order for both pages.
    Mod('align',      'src/align/align.js',     ['web'], standalone=True),
    Mod('math',       'src/io/math.js',                          ['web']),
    # ...the chemistry of a side chain, cut out of parse.js so the NOTEBOOK can
    # have it without the other 36 KB of parser. Must precede parse.js, which
    # calls buildSidechainTable.
    Mod('sidechains', 'src/io/sidechains.js',                    ['web']),
    # ...and what counts as a bond, by element. Read by parse.js AND by
    # core/mol.js's distance fallback, which is the notebook's only route -
    # so it precedes both.
    Mod('bonds',      'src/io/bonds.js',                         ['web']),
    Mod('bcif',       'src/io/bcif.js',                          ['web']),
    Mod('parse',      'src/io/parse.js',                         ['web']),
    Mod('parse-bcif', 'src/io/parse_bcif.js',                    ['web']),
    Mod('surface-mesher', 'src/surface/mesher.js',               ['web']),
    Mod('workerpool', 'src/io/worker_pool.js',                   ['web']),
    Mod('gif',        'src/io/gif.js',                           ['web']),
    Mod('svg',        'src/core/svg.js',        ['web']),
    Mod('objstate',   'src/core/objstate.js',   ['web']),
    Mod('viewport',   'src/parts/viewport.js',  ['web']),
    Mod('shadow',     'src/parts/shadow.js',    ['web']),
    Mod('clip',       'src/parts/clip.js',      ['web']),
    # ...one click, one neighbourhood. Composes clip, the side-chain set and
    # residuesWithin, so it loads after clip and before ui.js, which wires it.
    Mod('focus',      'src/parts/focus.js',     ['web']),
    # ...and which residues show their side chains. After focus.js, which is
    # the other thing that writes that set. Named for the part rather than the
    # file so it does not collide with src/io/sidechains.js, which builds the
    # TABLE this one decides what to draw from - same split as mol-align.
    Mod('mol-sidechains', 'src/parts/sidechains.js', ['web']),
    Mod('capture',    'src/parts/capture.js',   ['web']),
    Mod('savepanel',  'src/parts/savepanel.js', ['web']),
    Mod('mol-align',  'src/parts/align.js',     ['web']),
    Mod('multi',      'src/parts/multi.js',     ['web']),
    # ...the style panel's rows, as data. Before ui.js, which mounts it.
    Mod('panel',      'src/parts/panel.js',     ['web']),
    # ...the selection panel's verbs. They were under src/app/, so only the
    # website could reach them; the DOM ids it looks up are panel.js's, so it
    # works in whichever shell mounted the panel.
    Mod('selpanel',   'src/parts/selectpanel.js', ['web']),
    # ...turning a structure to face the reader. Needs src/io/math.js, which is
    # why that file is no longer web-only.
    Mod('orient',     'src/parts/orient.js',    ['web']),
    Mod('camera',     'src/parts/camera.js',    ['web']),
    Mod('colormaps',  'src/parts/colormaps.js', ['web']),
    Mod('surface',    'src/parts/surface.js',   ['web']),
    Mod('pointcloud', 'src/parts/pointcloud.js', ['web']),
    Mod('shapes',     'src/parts/shapes.js',    ['web']),
    Mod('labels',     'src/parts/labels.js',    ['web']),
    Mod('slots',      'src/parts/slots.js',     ['web']),
    Mod('ui',         'src/parts/ui.js',        ['web']),
    # ...the other wirer. Not on the website, which has the panel; core/mol.js
    # picks between the two on config.embed.
    Mod('embed',      'src/parts/embed.js',     []),
    # ...the PLUGIN REGISTRY. Not a viewer-mol part - those seal at the first
    # viewer, and a plugin has to be able to register at any time - so it is a
    # wrapped file that publishes window.py2dmolPlugins, which core/mol.js,
    # cartoon/geom.js and cartoon/paintgl.js ask at run time. In EVERY bundle:
    # a plugin's JavaScript is inlined into the page beside whichever one the
    # page carries, and a bundle without the registry would drop it silently.
    Mod('plugins',    'src/parts/plugins.js',   ['web']),
    Mod('mol',        'src/core/mol.js',        ['web']),
    Mod('geom',       'src/cartoon/geom.js',    ['web']),
    Mod('paint2d',    'src/cartoon/paint2d.js', ['web']),
    Mod('paintgl',            'src/cartoon/paintgl.js',            ['web']),
    Mod('paintgl-layers-aux',     'src/cartoon/paintgl_layers_aux.js',     ['web']),
    Mod('paintgl-layers-shaders', 'src/cartoon/paintgl_layers_shaders.js', ['web']),
    Mod('paintgl-shapes',         'src/cartoon/paintgl_shapes.js',         ['web']),
    Mod('paintgl-layers-surface', 'src/cartoon/paintgl_layers_surface.js', ['web']),
    Mod('paintgl-layers-points',  'src/cartoon/paintgl_layers_points.js',  ['web']),
    Mod('paintgl-layers',         'src/cartoon/paintgl_layers.js',         ['web']),
    Mod('heatmap',    'src/panels/heatmap.js',  ['web']),
    Mod('plddt',      'src/panels/plddt.js',    ['web']),
    Mod('scatter',    'src/panels/scatter.js',  ['web']),
    Mod('seq',        'src/panels/seq.js',      ['web']),
    Mod('msa',        'src/panels/msa.js',      ['web']),
    # the browser UI, split by what each part is for. Load order is loose -
    # everything here is a top-level function called after the page is up - but
    # main.js declares the shared state, so it goes first.
    Mod('app',        'src/app/main.js',                      ['web']),
    Mod('app-objects','src/app/objects.js',                   ['web']),
    Mod('app-fetch',  'src/app/fetch.js',                     ['web']),
    Mod('app-scatter','src/app/scatter.js',                   ['web']),
    Mod('app-session','src/app/session.js',                   ['web']),
]

# WHAT EACH APPLICATION ACTUALLY SHIPS.
#
# Many small source files are for reading; nobody should download twenty-two of
# them. A bundle is a named subset, concatenated in MODULES order and minified
# once - so the notebook fetches one script instead of fifteen, and an embed
# carries neither the panels nor the capture machinery it will never open.
#
# `standalone` modules are never in a bundle: align/align.js starts its Worker
# by importing its own URL, which a concatenation does not have.
BUNDLES = {
    # The notebook: everything a Jupyter cell can reach, panels included.
    #
    # PAE and scatter used to be added only when the config asked, as two
    # conditional reads and then as two one-file bundles. They are 15 KB and
    # 8 KB against 466 KB - five per cent - and both register a global and do
    # nothing at all until something asks for them. Two branches in viewer.py,
    # two artefacts and two entries in every list, to save five per cent of one
    # download, was not a trade worth keeping.
    # NO 'mol-align'. parts/align.js is the renderer's side of TM-align, and in
    # a notebook it is dead twice over: its only caller is the Align row of
    # parts/selectpanel.js, which hides itself when the aligner is absent, and the engine it needs - align/align.js - cannot be
    # concatenated into any bundle at all (see Mod.standalone). Every method it
    # adds throws "the aligner is not loaded" the moment it is reached.
    #
    # Worth removing even though it is small, because the notebook bundle is
    # INLINED INTO THE .ipynb, uncompressed, once per show() cell. Bytes here
    # are paid again for every viewer in the document.
    'notebook': ['math', 'sidechains', 'bonds', 'svg', 'objstate', 'viewport', 'shadow', 'clip', 'focus',
                 'mol-sidechains', 'capture', 'savepanel', 'multi', 'panel', 'selpanel',
                 'orient', 'camera', 'labels', 'slots', 'ui', 'plugins', 'mol', 'geom', 'paintgl', 'paint2d', 'heatmap', 'plddt', 'scatter'],
    # ONE NOTEBOOK BUNDLE, WITH BOTH PAINTERS. There were three - GPU, 2D, and
    # a tube-only one without the cartoon geometry - and they existed for one
    # reason: this file is inlined into the .ipynb, uncompressed, ONCE PER
    # show() CELL, so a notebook with five viewers carried five copies and
    # every kilobyte was paid five times.
    #
    # SHARING ends that. The first viewer of a session writes the library
    # and lends it over a BroadcastChannel; every later one asks. The bytes are
    # paid once for the document, so the reason to ship three narrow builds
    # instead of one complete one is gone.
    #
    # WHAT THE SECOND PAINTER COSTS: 26 KB. paint2d.js is 81% comment and
    # minifies to 25 against paintgl's 71. What it buys is everything that was
    # given up to save it - `gpu` is a runtime choice again rather than a
    # choice of FILE, a machine without WebGL2 has a painter to fall back on,
    # and the cartoon can export an SVG, which needs the 2D painter because a
    # raster has no vector to hand back.
    #
    # And a notebook that mixes the two stops paying twice: one gpu=True viewer
    # and one gpu=False used to carry 429 + 384 KB of two different libraries,
    # neither of which could serve the other.
    'web': ['math', 'sidechains', 'bonds', 'bcif', 'parse', 'parse-bcif', 'surface-mesher', 'workerpool', 'gif', 'svg', 'objstate', 'viewport', 'shadow', 'clip', 'focus',
            'mol-sidechains', 'capture', 'savepanel', 'mol-align', 'multi', 'panel', 'selpanel', 'orient', 'camera', 'colormaps', 'surface', 'pointcloud', 'shapes', 'labels', 'slots', 'ui', 'plugins', 'mol',
            'geom', 'paint2d', 'paintgl', 'paintgl-layers-aux', 'paintgl-layers-shaders', 'paintgl-shapes', 'paintgl-layers-surface', 'paintgl-layers-points', 'paintgl-layers', 'heatmap', 'plddt', 'scatter', 'seq', 'msa',
            'app', 'app-objects', 'app-fetch', 'app-scatter',
            'app-session'],
    # ONE PAINTER PER BUNDLE, AND OUTSIDE THE WEBSITE IT IS THE GPU.
    #
    # The website keeps both and a toggle; everything else picks one and has no
    # fallback behind it. What that does to a download depends entirely on what
    # the bundle carried before, so the three numbers go in three directions and
    # only one of them is a saving:
    #
    #   notebook    478 -> 453 KB   had BOTH; dropped paint2d          -25
    #   embed       321 -> 414 KB   had paint2d; swapped for paintgl   +93
    #
    # THERE WAS A THIRD, AND GOING GPU-ONLY IS WHAT ENDED IT. embed-tube was the
    # small one: tube only, no cartoon geometry, no painter at all - the tube is
    # drawn by _drawFrame in core/mol.js - and it came to 195 KB against embed's
    # 321. Needing paintgl took it to 313 against 415. A quarter smaller, for a
    # build that cannot draw a cartoon, is not a choice worth offering or a
    # second artefact worth keeping in step.
    #
    # MEASURE THIS MINIFIED, NOT IN LINES. paint2d.js is 2,487 lines and 25 KB
    # minified; paintgl.js is 5,834 lines and 118 KB. Twice the source, nearly
    # five times the download - paint2d is 81% comment and whitespace against
    # paintgl's 62%, so line counts understate the swap by half.
    #
    # What it buys is what the sizes were never the point of: 26 ms a frame on a
    # capsid against 840, and 455 ms to first paint against 1,813.
    #
    # TWO THINGS FOLLOW AND ARE NOT OPTIONAL. Without WebGL2 these builds draw
    # nothing, loudly - cartoon/geom.js says so on the console rather than
    # leaving a blank canvas. And SVG export is gone from them: the GPU refuses
    # an export context by design (paintgl.js checks ctx.getSerializedSvg), so
    # vector output only ever came from the 2D painter. The Save panel hides the
    # option when that painter is absent.

    # A structure on someone's web page: parse, render, and a JS API. No panels,
    # no save UI, no session, no alignment.
    # panel + ui are what `controls: true` and `play` need: the embed mounts
    # the notebook's own Style panel and is wired by wireViewerUI, rather than
    # growing a third set of controls to keep in step. 25 KB for exact parity.
    #
    # 🔴 AND 'heatmap' IS IN IT, BECAUSE THE SWITCH THAT ASKS FOR IT ALREADY
    # WAS. `heatmap: {enabled: true}` is a config key normalizeConfig carries
    # and parts/ui.js reads - it calls window.Heatmap.initialize under
    # `if (window.Heatmap)` - so without the module an embed asking for the
    # panel got silence: the promise honoured everywhere else and nowhere here.
    # That is this file's own rule from the other side, where the usual case is
    # a capability in the bundle no interface reaches.
    # 15 KB minified, 6 KB gzipped over the wire, and it registers a global and
    # does nothing at all until a host page provides #heatmapContainer.
    'embed': ['math', 'sidechains', 'bonds', 'bcif', 'parse', 'parse-bcif', 'surface-mesher', 'workerpool', 'objstate', 'viewport', 'shadow', 'clip', 'focus',
              'mol-sidechains', 'capture', 'savepanel', 'multi', 'panel', 'selpanel',
              'orient', 'camera', 'colormaps', 'surface', 'pointcloud', 'shapes', 'labels', 'slots', 'ui', 'embed', 'plugins', 'mol', 'geom', 'paintgl', 'paintgl-layers-aux', 'paintgl-layers-shaders', 'paintgl-shapes', 'paintgl-layers-surface', 'paintgl-layers-points', 'paintgl-layers', 'heatmap', 'plddt'],
    # ...and the same embed drawn on the CPU. THE SECOND ARTEFACT THAT EARNS ITS
    # KEEP, where embed-tube did not: it draws the same picture from the same
    # geometry - one geometry, two painters - so nothing is given up but speed on
    # a large structure, and paint2d.js is 25 KB against paintgl.js's 118, which
    # is 93 KB off the download. It can also export SVG, which the GPU cannot:
    # vector output is the primitives replayed into an SVG context, and the GPU
    # holds a raster. So capture and svg come with it.
    #
    # NOT A FALLBACK. Neither bundle has anything behind it; parts/embed.js asks
    # which painter is present and refuses a request for the other one.
    'embed.cpu': ['math', 'sidechains', 'bonds', 'bcif', 'parse', 'parse-bcif', 'workerpool', 'objstate', 'svg', 'viewport', 'shadow',
                  'clip', 'focus', 'mol-sidechains', 'capture', 'savepanel', 'multi',
                  'panel', 'selpanel', 'orient', 'camera', 'labels', 'slots', 'ui', 'embed', 'plugins', 'mol', 'geom', 'paint2d',
                  'heatmap', 'plddt'],
    # THE WEBSITE, PLUS THE EMBED API. Set-for-set this is exactly `web` plus
    # ONE module - parts/embed.js - so a page gets the whole app (the panels,
    # the sessions, the ingestion) AND can call py2Dmol.show / frameFromText /
    # framesFromText / superpose directly. 755 KB against web's 737: the embed
    # half costs 18 KB, because everything it needs was already there for the
    # app. LocalFold wants both halves - the app to ingest a prediction as
    # files, the embed helpers to morph one conformation into another
    # (framesFromText parses the fourteen-model walk once, then replaceFrame
    # steps it, which is the rule on animations against trajectories).
    #
    # 🔴 THE BUNDLE IS THE EASY HALF, AND HERE IT IS THE WHOLE APP'S MARKUP,
    # NOT JUST A PANEL'S. Every panel finds its own DOM and does nothing until
    # it exists - `#paeContainer` + `#paeCanvas`, `#scatterContainer` +
    # `#scatterCanvas`, `#sequence-viewer-container` + `#sequenceView`, eight
    # controls for the MSA - and src/app/ looks up the website's controls the
    # same way. Loading this over a bare canvas buys a bigger download and the
    # same picture; a host page is hosting index.html's markup, or the parts of
    # it whose features it wants. The shell in parts/embed.js builds none of it.
    #
    # AND THE STRIP AND THE MSA LOOK THEIR ELEMENTS UP ON `document`, not
    # inside the viewer's own container - so two of these on one page would
    # find each other's. The PAE panel scopes to the container and falls back
    # to document, which is the pattern the other two need before an embed can
    # honestly have more than one.
    #
    # THE HOST'S TWO DOORS INTO THE APP, both in src/app/main.js:
    # `py2dmolLoadFiles(files, loadAsFrames, groupName)` is processFiles, which
    # already took VIRTUAL files - `{name, readAsync}` - so a page hands over a
    # structure it computed in memory rather than faking a File and replaying a
    # change event; and `py2dmolReadyMessage` replaces "Upload a file or fetch
    # an ID", which names two controls a host page may not have.
    #
    # 🔴 AND IT CARRIES 'mol-align', SO THE PAGE MUST LOAD align/align.js
    # ITSELF - exactly as index.html does, and for the reason no bundle may
    # contain it: it starts its Worker by having the worker importScripts
    # ITSELF, found through document.currentScript.src, so concatenated it has
    # no URL of its own and TM-align silently runs on the main thread. Every
    # method mol-align adds throws until that second script is loaded. This is
    # the one bundle whose page needs two <script> tags, and it is the same two
    # index.html has.
    'full': ['math', 'sidechains', 'bonds', 'bcif', 'parse', 'parse-bcif', 'surface-mesher', 'workerpool', 'gif', 'svg', 'objstate', 'viewport', 'shadow', 'clip', 'focus',
             'mol-sidechains', 'capture', 'savepanel', 'mol-align', 'multi', 'panel', 'selpanel', 'orient', 'camera', 'colormaps', 'surface', 'pointcloud', 'shapes', 'labels', 'slots', 'ui', 'embed', 'plugins', 'mol',
             'geom', 'paint2d', 'paintgl', 'paintgl-layers-aux', 'paintgl-layers-shaders', 'paintgl-shapes', 'paintgl-layers-surface', 'paintgl-layers-points', 'paintgl-layers', 'heatmap', 'plddt', 'scatter', 'seq', 'msa',
             'app', 'app-objects', 'app-fetch', 'app-scatter',
             'app-session'],
}

BUNDLE_DIR = 'py2Dmol/resources/bundles'

# THE FILENAME SAYS WHICH LIBRARY IT IS. A bundle is copied into someone else's
# project and sits beside their own scripts; `py2Dmol.embed.min.js` there is anonymous,
# and the directory that would have explained it is left behind. The target name
# stays as the suffix, so the set reads as one family.
BUNDLE_PREFIX = 'py2Dmol.'


def bundle_file(target):
    return f'{BUNDLE_DIR}/{BUNDLE_PREFIX}{target}.min.js'

BY_PATH = {m.path: m for m in MODULES}

# TWO PAGES, ONE MARKUP. index.html is what py2dmol.solab.org serves, so it
# loads the bundle: one 729 KB request instead of twenty-seven totalling 2.9 MB.
# dev.html is the same page with the twenty-six bundled files as loose tags, for
# edit-and-reload with real line numbers, and it is GENERATED - `build` writes
# it and `check` fails if it is not what regeneration would produce. Keeping it
# by hand is how aoe's two near-identical pages drifted.
SITE_HTML = 'index.html'
DEV_HTML = 'dev.html'
ENTRY_HTML = {'web': DEV_HTML}

DEV_BANNER = ("    <!-- GENERATED by tools/bundle.py from index.html. Do not edit:\n"
              "         change index.html and run `python3 tools/bundle.py build`.\n"
              "         This is index.html with the bundle expanded into the loose\n"
              "         sources it was built from - the page to develop against. -->\n")


# 🔴 THE REBUILD LIGHT, AND IT IS ONLY EVER ON dev.html.
#
# A cartoon frame is either REBUILT - the capture, facesOf, buildMeshPart, the
# whole mesh - or answered from the station table, which uploads new positions
# into a mesh that already exists. The difference is the whole point of Keep
# SSE and it is invisible: both draw the same picture, one of them at several
# times the cost. So the page says which, and a trajectory that is quietly
# rebuilding every frame stops being something you have to instrument to
# notice.
#
# INJECTED HERE RATHER THAN WRITTEN INTO index.html, so it cannot ship. dev.html
# is generated from index.html, and this is the one thing the two pages differ
# by beyond the script tags.
#
# 🔴 IT WATCHES window.__faceBuilds, WHICH IS THE GPU CARTOON'S COUNTER. A tube
# frame or a 2D fallback increments nothing and lights nothing - the light means
# "the cartoon mesh was rebuilt", not "something happened". Anything else would
# be a light that is always on.
DEV_REBUILD_LIGHT = """
<div id="devRebuildLight" aria-hidden="true"></div>
<style>
  #devRebuildLight {
    position: fixed; top: 8px; right: 10px; z-index: 99999;
    pointer-events: none;                       /* never in the way of a click */
    font: 600 13px/1 ui-monospace, SFMono-Regular, Menlo, monospace;
    color: #c0392b; background: rgba(255,255,255,0.82);
    border: 1px solid rgba(192,57,43,0.45); border-radius: 3px;
    padding: 2px 5px; opacity: 0; transition: opacity 140ms ease-out;
  }
  #devRebuildLight.on { opacity: 1; transition: none; }
  #devRebuildLight.sc { color: #d35400; border-color: rgba(211,84,0,0.45); }
</style>
<script>
(function () {
  var el = document.getElementById('devRebuildLight');
  if (!el) return;
  var seen = 0, off = 0;
  // A COUNT AS WELL AS A FLASH. At playback speed a flash you miss is a flash
  // that told you nothing, and "R x18" over a run is the number worth reading.
  function tick() {
    var n = window.__faceBuilds || 0;
    if (n !== seen) {
      if (n > seen) {
        var rb = window.__rebuild || {};
        var ribReused = !!rb.ribbonReused;
        if (ribReused) {
          var sc = window.__sidechainBuilds || 0;
          el.textContent = 'SC' + (sc > 1 ? ' \u00d7' + sc : '');
          el.title = 'Sidechains rebuilt (' + sc + '), ribbon 100% reused (0 ms)';
          el.classList.add('sc');
        } else {
          var rib = window.__ribbonBuilds || n;
          el.textContent = 'R' + (rib > 1 ? ' \u00d7' + rib : '');
          el.title = rib + ' cartoon ribbon rebuild' + (rib === 1 ? '' : 's');
          el.classList.remove('sc');
        }
        el.classList.add('on');
        clearTimeout(off);
        off = setTimeout(function () { el.classList.remove('on'); }, 420);
      }
      seen = n;
    }
    requestAnimationFrame(tick);
  }
  requestAnimationFrame(tick);
})();
</script>
"""


def render_dev():
    """index.html with the bundle tag expanded into the manifest's loose tags."""
    src = open(os.path.join(ROOT, SITE_HTML)).read()
    tag = f'<script src="{bundle_file("web")}"></script>'
    if src.count(tag) != 1:
        sys.exit(f'{SITE_HTML} must carry exactly one {tag}')
    loose = ''.join(f'    <script src="{m.path}"></script>\n'
                    for m in for_target('web') if not m.standalone)
    out = src.replace('    ' + tag + '\n', DEV_BANNER + loose, 1)
    if out.count('</body>') != 1:
        sys.exit(f'{SITE_HTML} must carry exactly one </body>')
    return out.replace('</body>', DEV_REBUILD_LIGHT + '</body>', 1)


def for_target(t):
    return [m for m in MODULES if t in m.targets]


# --- reading what each consumer currently believes -------------------------

def tags_in(html):
    """The local <script src> paths in an HTML entry point, in document order."""
    src = open(os.path.join(ROOT, html)).read()
    return re.findall(r'<script src="((?:py2Dmol|src)/[^"?]+)', src)


def inlined_by_viewer():
    """The .min.js files viewer.py reads.

    BY THE NAME, NOT BY THE CALL. This matched `_resource_text("...")` with a
    literal inside, and viewer.py chooses between two bundles now - so the
    argument is a variable and the scan came back EMPTY while both names sat
    three lines above it. A check that reads nothing passes everything.

    What matters is that every bundle the file names is one that gets built and
    shipped; how the string reaches the call does not change that.
    """
    src = open(os.path.join(ROOT, 'py2Dmol', 'viewer.py')).read()
    return sorted(set(re.findall(r"""["'](bundles/[^"']+\.min\.js)["']""", src)))


def minified_by_runsh():
    """What tests/run.sh minifies: a list of its own, or None if it delegates.

    None is the right answer and the one this repo gives - run.sh calls
    `tools/bundle.py minify`, so there is no second list to disagree with. The
    literal-list branch stays because that is what it used to do, and a revert
    to it should be caught rather than silently accepted.
    """
    src = open(os.path.join(ROOT, 'tests', 'run.sh')).read()
    if re.search(r'bundle\.py\s+minify', src):
        return None
    m = re.search(r'for f in ((?:py2Dmol|src)/[\s\S]*?); do\n\s*npx terser', src)
    return re.findall(r'(?:py2Dmol|src)/\S+\.js', m.group(1)) if m else []


# --- building -----------------------------------------------------------

BY_NAME = {m.name: m for m in MODULES}


def bundle_paths(target):
    """The files in a bundle, in MODULES order, with the names checked."""
    want = set(BUNDLES[target])
    unknown = want - set(BY_NAME)
    if unknown:
        sys.exit(f"bundle {target!r} names modules that do not exist: {sorted(unknown)}")
    standalone = [n for n in want if BY_NAME[n].standalone]
    if standalone:
        sys.exit(f"bundle {target!r} includes {standalone}, which cannot be"
                 " concatenated - see Mod.standalone")
    return [m.path for m in MODULES if m.name in want]


# GLSL IS A STRING, AND TERSER DOES NOT LOOK INSIDE STRINGS.
#
# cartoon/paintgl.js carries its shaders as template literals, and they are
# commented the way the rest of the project is - which is right in the source
# and dead weight in the download: 65 KB of the 118 KB that file minifies to is
# shader text that terser copies through byte for byte, comments, indentation
# and all. Stripping it at BUILD time is the whole of the saving and costs the
# reader nothing, because the file on disk keeps every word.
#
# 118.3 KB -> 70.8 KB for that file; 41.4 -> 22.9 gzipped.
#
# NEWLINES ARE KEPT. GLSL is whitespace-insensitive except for the
# preprocessor: `#version 300 es` and every `#define` must end at a line break,
# so runs of spaces collapse and indentation goes, but line structure stays.
#
# Only literals that ANNOUNCE THEMSELVES as GLSL are touched, and only in that
# one file. parts/embed.js also carries big template literals - its HTML shell
# and the scoped stylesheet - and collapsing whitespace inside markup changes
# what the text nodes say.
# 🔴 A TEMPLATE LITERAL CAN CONTAIN AN ESCAPED BACKTICK, and `[^`]*` ends at
# it. The panel's stylesheet is generated text and its comments quoted class
# names in backticks; the naive pattern cut the literal in half there, so the
# strip ran over the first fragment, left the rest, and the boundary it thought
# it had was inside a string. Nothing throws - the bundle is still valid JS -
# and the check that caught it was the shader one, counting indented lines.
TEMPLATE_LITERAL = r'`(?:\\.|[^`\\])*`'

GLSL_MARKS = ('#version', 'void main', 'gl_Position', 'gl_FragColor',
              'uniform ', 'varying ', 'attribute ', 'precision ')


def strip_glsl(src):
    """Comments and indentation out of the shader literals in one file."""
    def one(m):
        t = m.group(0)
        if len(t) < 400 or not any(k in t for k in GLSL_MARKS):
            return t
        t = re.sub(r'//[^\n]*', '', t)
        t = re.sub(r'/\*.*?\*/', '', t, flags=re.S)
        t = re.sub(r'[ \t]+', ' ', t)
        t = re.sub(r' *\n *', '\n', t)
        t = re.sub(r'\n{2,}', '\n', t)
        return t
    return re.sub(TEMPLATE_LITERAL, one, src, flags=re.S)


# ...AND THE SELECTION PANEL'S STYLESHEET IS THE SAME PROBLEM, ONE FILE ALONG.
#
# parts/panel.js carries the panel's forty-six rules as a template literal -
# they used to be src/app/style.css and could not travel from there - and they
# are commented and indented like everything else here. 13.0 KB of text that
# terser copies through byte for byte, and the NOTEBOOK bundle is inlined into
# the .ipynb once per document, so those bytes are paid for real.
#
# Only a literal that announces itself as this stylesheet is touched: `SCOPE`
# is the scoping token selectionPanelCSS() substitutes and appears nowhere
# else in the tree. CSS is whitespace-insensitive throughout - there is no
# preprocessor line rule as there is in GLSL - so the newlines go too.
CSS_MARK = 'SCOPE .selection-panel'


def strip_css(src):
    """Comments and layout out of the panel stylesheet literal."""
    def one(m):
        t = m.group(0)
        if len(t) < 400 or CSS_MARK not in t:
            return t
        t = re.sub(r'/\*.*?\*/', '', t, flags=re.S)
        t = re.sub(r'\s+', ' ', t)
        # 🔴 NOT AROUND `:`. `:where(.selection-panel) :where(.btn)` is a
        # DESCENDANT selector, and closing the space before that second colon
        # makes it a compound one - a different rule, silently, in the bundle
        # only. The saving from a colon is a byte a rule; the cost is the whole
        # panel's skin. Braces and semicolons have no such reading.
        t = re.sub(r'\s*([{};,])\s*', r'\1', t)
        return t
    return re.sub(TEMPLATE_LITERAL, one, src, flags=re.S)


def source_for_bundle(path):
    text = open(os.path.join(ROOT, path), encoding='utf-8').read()
    if 'cartoon/paintgl' in path:
        return strip_glsl(text)
    if path.endswith('parts/panel.js'):
        return strip_css(text)
    return text


# --- building: the gates test the bytes they build, and the release check
#     proves the committed bundles are what the sources build to
#
# THE GATE TESTED WHATEVER WAS LAST COMMITTED. The browser tests load
# py2Dmol/resources/bundles/, and nothing compared those files with their
# sources: a rebuild of every fork commit found 74 of 110 whose committed
# bundles differed from what that commit's own sources build to, and changing
# the label size in src/parts/labels.js without rebuilding passed the fast
# gate, the full gate and CI.
#
# DECISION Q2. The bundles are release artefacts kept in git. One command
# writes them, in a commit of their own, and ordinary changes never touch
# them. Every gate builds bundles from the sources and tests those bytes, so on
# a branch the committed bundles may be older than the sources and nothing
# fails for it there; the release check, on main and on tags, is what requires
# them to be current.
#
#   stage DIR         copies this working tree (tracked and untracked files as
#                     they are on disk, not ignored ones) to DIR, links its
#                     node_modules, and builds the five bundles there, keeping
#                     the copy's dev.html, which `check` judges as it is.
#                     tools/staged.sh runs a command in such a copy, and
#                     tools/check.sh and tests/run.sh run themselves in one, so
#                     every test loads bundles built from the sources it tests,
#                     at the paths it always used, and nothing is written here.
#   build --out DIR   builds into DIR and writes nothing inside the checkout.
#   dev               regenerates dev.html alone: an ordinary change that adds
#                     or moves a source file commits that and no bundle.
#   release           THE ONE COMMAND THAT WRITES THE COMMITTED BUNDLES: all
#                     five, dev.html when it changes, and RECORD, which says
#                     what they were built from and with. Run it for the
#                     release commit, before main or a tag. `build` with no
#                     --out is the same command, because that is the name
#                     every note in this tree types.
#   verify [--fast]   THE RELEASE CHECK. --fast recomputes RECORD's input
#                     digests from the checkout and checks each bundle's sha256
#                     against it: no minifier, 0.05 s here. Without --fast it
#                     also rebuilds every bundle into a temporary folder, in
#                     parallel, and compares bytes. CI runs it on main, on tags
#                     and on pull requests into main, and the PyPI workflow
#                     before it builds; tools/check.sh only reports it.
#
# AND THE MINIFIER IS PINNED. `npx terser` resolved the package from the
# registry on every call, so the bytes depended on the day: 5.49.2 to 5.51.4
# reproduce the committed bundles, 5.31.3 does not. package-lock.json names
# the version, `npm ci` installs it into node_modules/, and only that copy is
# run - a missing or different one is a failure that says `npm ci`, never a
# quiet fallback to whatever npx finds.
RECORD = f'{BUNDLE_DIR}/build-digest.txt'
TERSER_ARGS = ['-c', '-m']
REGENERATE = ('npm ci && python3 tools/bundle.py release, then commit'
              f' {BUNDLE_DIR}/ (and {DEV_HTML}, if it changed) in a commit of its own')


def sha256(data):
    import hashlib
    if isinstance(data, str):
        data = data.encode('utf-8')
    return hashlib.sha256(data).hexdigest()


def pinned_terser():
    """The terser version package-lock.json pins, or None with the reason."""
    import json
    lock = os.path.join(ROOT, 'package-lock.json')
    if not os.path.exists(lock):
        return None, ('package-lock.json is missing - it pins the terser the'
                      ' bundles are built with')
    try:
        pkgs = json.load(open(lock, encoding='utf-8')).get('packages', {})
        return pkgs['node_modules/terser']['version'], None
    except (ValueError, KeyError, TypeError):
        return None, 'package-lock.json does not pin terser (no node_modules/terser entry)'


def find_terser():
    """(binary, version, None) for the installed terser if it is the pinned one,
    else (None, None, the reason)."""
    import json
    want, why = pinned_terser()
    if not want:
        return None, None, why
    binary = os.path.join(ROOT, 'node_modules', '.bin', 'terser')
    meta = os.path.join(ROOT, 'node_modules', 'terser', 'package.json')
    if not (os.path.exists(binary) and os.path.exists(meta)):
        return None, None, f'terser {want} is not installed in node_modules/ - run: npm ci'
    have = json.load(open(meta, encoding='utf-8')).get('version')
    if have != want:
        return None, None, (f'node_modules/ has terser {have} and package-lock.json'
                            f' pins {want} - run: npm ci')
    return binary, want, None


def terser_binary():
    binary, version, why = find_terser()
    if why:
        sys.exit('FAIL: ' + why)
    return binary, version


def bundle_inputs(targets):
    """Per target: its files, and the exact text terser is given. Plus each file's text."""
    texts = {}
    out = {}
    for target in targets:
        paths = bundle_paths(target)
        for p in paths:
            if p not in texts:
                texts[p] = source_for_bundle(p)
        out[target] = (paths, '\n'.join(texts[p] for p in paths))
    return out, texts


def minify_one(target, text, outdir, terser):
    raw = os.path.join(outdir, target + '.js')
    out = os.path.join(outdir, os.path.basename(bundle_file(target)))
    with open(raw, 'w', encoding='utf-8') as f:
        f.write(text)
    r = subprocess.run([terser, raw] + TERSER_ARGS + ['-o', out],
                       cwd=ROOT, capture_output=True, text=True)
    os.remove(raw)
    if r.returncode != 0:
        raise RuntimeError(f'terser failed on bundle {target}:\n' + r.stderr.strip()[:400])
    return out


def default_workers(n):
    return max(1, min(n, (os.cpu_count() or 3) - 2))


def build_into(outdir, targets=None, workers=None, terser=None):
    """Build bundles and dev.html into outdir, in parallel. Writes nothing else.

    Returns {target: {files, order, input, path}}, the per-file texts, and the
    pinned terser version, which is what the record is made from.
    """
    from concurrent.futures import ThreadPoolExecutor
    terser, version = terser or terser_binary()
    outdir = os.path.abspath(outdir)
    targets = list(targets or BUNDLES)
    inputs, texts = bundle_inputs(targets)
    os.makedirs(outdir, exist_ok=True)
    with ThreadPoolExecutor(max_workers=workers or default_workers(len(targets))) as ex:
        futures = {t: ex.submit(minify_one, t, inputs[t][1], outdir, terser) for t in targets}
        try:
            paths = {t: f.result() for t, f in futures.items()}
        except RuntimeError as e:
            sys.exit(str(e))
    built = {t: {'files': len(inputs[t][0]), 'order': sha256('\n'.join(inputs[t][0])),
                 'input': sha256(inputs[t][1]), 'path': paths[t]} for t in targets}
    with open(os.path.join(outdir, DEV_HTML), 'w', encoding='utf-8') as f:
        f.write(render_dev())
    return built, texts, version


def record_text(built, texts, version):
    lines = [
        "# What the bundles in this folder were built from, and with. Written by",
        "# `python3 tools/bundle.py release` together with the bundles; do not edit.",
        "# The fast gate recomputes every source and input digest from the checkout",
        "# and checks each bundle against its output digest. The full gate and CI",
        "# also rebuild every bundle into a temporary folder and compare bytes.",
        "format 1",
        "terser " + ' '.join([version] + TERSER_ARGS),
    ]
    lines += [f"source {sha256(texts[m.path])} {m.path}" for m in MODULES if m.path in texts]
    for t in BUNDLES:
        b = built[t]
        lines.append(f"bundle {t} files={b['files']} order={b['order']}"
                     f" input={b['input']} output={b['output']}")
    return '\n'.join(lines) + '\n'


def read_record():
    """RECORD parsed, or None with the reason."""
    path = os.path.join(ROOT, RECORD)
    if not os.path.exists(path):
        return None, f'{RECORD} is missing - it records what the bundles were built from'
    rec = {'format': None, 'terser': None, 'sources': {}, 'bundles': {}}
    for n, line in enumerate(open(path, encoding='utf-8').read().splitlines(), 1):
        if not line or line.startswith('#'):
            continue
        word, _, rest = line.partition(' ')
        if word == 'format':
            rec['format'] = rest
        elif word == 'terser':
            rec['terser'] = rest.split()
        elif word == 'source':
            digest, _, p = rest.partition(' ')
            rec['sources'][p] = digest
        elif word == 'bundle' and rest.split() and all('=' in f for f in rest.split()[1:]):
            name, *fields = rest.split()
            rec['bundles'][name] = dict(f.split('=', 1) for f in fields)
        else:
            return None, f'{RECORD} line {n} is not a line this format has: {line[:60]!r}'
    if rec['format'] != '1':
        return None, f'{RECORD} is format {rec["format"]!r}; this tool reads format 1'
    return rec, None


def stale_inputs(rec):
    """What the fast gate can say without a minifier: the record against the checkout."""
    bad = []
    want, why = pinned_terser()
    if not want:
        bad.append(why)
    elif rec['terser'] != [want] + TERSER_ARGS:
        bad.append(f"the bundles were built with terser {' '.join(rec['terser'] or ['?'])}"
                   f" and package-lock.json pins {' '.join([want] + TERSER_ARGS)}")
    inputs, texts = bundle_inputs(BUNDLES)
    for target, (paths, text) in inputs.items():
        r = rec['bundles'].get(target)
        name = bundle_file(target)
        if r is None:
            bad.append(f"{name}: {RECORD} has no line for it")
            continue
        if sha256(text) != r.get('input'):
            changed = [p for p in paths if rec['sources'].get(p) != sha256(texts[p])]
            why = []
            if changed:
                why.append('built from an older ' + ', '.join(changed))
            if sha256('\n'.join(paths)) != r.get('order'):
                why.append(f"its file list or load order changed in tools/bundle.py"
                           f" ({r.get('files', '?')} files then, {len(paths)} now)")
            bad.append(f"{name} is older than its sources: " + ('; '.join(why) or
                       'the text terser is given changed'))
        f = os.path.join(ROOT, name)
        if not os.path.exists(f):
            bad.append(f"{name} is missing")
        elif sha256(open(f, 'rb').read()) != r.get('output'):
            bad.append(f"{name} is not the file {RECORD} describes - edited by hand,"
                       " or written by something other than `release`")
    for target in rec['bundles']:
        if target not in BUNDLES:
            bad.append(f"{RECORD} records a bundle {target!r} that tools/bundle.py does not build")
    return bad


def verify(fast=False, workers=None):
    import time
    t0 = time.time()
    rec, why = read_record()
    bad = [why] if why else stale_inputs(rec)
    rebuilt = ''
    terser, version, tool = (None, None, None) if fast else find_terser()
    if tool:
        print(f'FAIL: {tool} (the full gate rebuilds every bundle with it)')
    elif not fast:
        import tempfile
        with tempfile.TemporaryDirectory(prefix='py2dmol-bundles-') as tmp:
            built, _, version = build_into(tmp, list(BUNDLES), workers, (terser, version))
            for target in BUNDLES:
                name = bundle_file(target)
                new = open(built[target]['path'], 'rb').read()
                path = os.path.join(ROOT, name)
                old = open(path, 'rb').read() if os.path.exists(path) else None
                if old is None:
                    if why:     # otherwise stale_inputs has said so already
                        bad.append(f"{name} is missing")
                    continue
                if new != old:
                    at = next((i for i, (a, b) in enumerate(zip(new, old)) if a != b),
                              min(len(new), len(old)))
                    bad.append(f"{name} ({target}) is not what its sources build to:"
                               f" committed {len(old)} bytes, rebuilt {len(new)},"
                               f" first difference at byte {at}")
        rebuilt = f', rebuilt byte for byte with terser {version}'
    for b in bad:
        print('FAIL: ' + b)
    if bad:
        print('  regenerate: ' + REGENERATE)
    if bad or tool:
        return 1
    print(f"OK: the {len(BUNDLES)} bundles match {RECORD}"
          f"{rebuilt} ({time.time() - t0:.2f} s)")
    return 0


def release(workers=None):
    """THE ONE COMMAND THAT WRITES THE COMMITTED BUNDLES - see the note above."""
    import shutil
    import tempfile
    with tempfile.TemporaryDirectory(prefix='py2dmol-bundles-') as tmp:
        built, texts, version = build_into(tmp, list(BUNDLES), workers)
        os.makedirs(os.path.join(ROOT, BUNDLE_DIR), exist_ok=True)
        for target in BUNDLES:
            name = bundle_file(target)
            dst = os.path.join(ROOT, name)
            new = open(built[target]['path'], 'rb').read()
            built[target]['output'] = sha256(new)
            same = os.path.exists(dst) and open(dst, 'rb').read() == new
            if not same:
                shutil.copyfile(built[target]['path'], dst)
            print(f"  {len(new):>9} {name}  ({built[target]['files']} files)"
                  f"{'' if same else '  REWRITTEN'}")
        dev = open(os.path.join(tmp, DEV_HTML), encoding='utf-8').read()
    for path, text in ((DEV_HTML, dev), (RECORD, record_text(built, texts, version))):
        full = os.path.join(ROOT, path)
        same = os.path.exists(full) and open(full, encoding='utf-8').read() == text
        if not same:
            with open(full, 'w', encoding='utf-8') as f:
                f.write(text)
        print(f"  {len(text):>9} {path}{'' if same else '  REWRITTEN'}")
    print(f"built with terser {version}. Commit {BUNDLE_DIR}/ (and {DEV_HTML}, if it"
          " changed) in a commit of its own.")
    return 0


def write_dev():
    """Regenerate dev.html alone - see the note above."""
    text = render_dev()
    full = os.path.join(ROOT, DEV_HTML)
    same = os.path.exists(full) and open(full, encoding='utf-8').read() == text
    if not same:
        with open(full, 'w', encoding='utf-8') as f:
            f.write(text)
    print(f"  {len(text):>9} {DEV_HTML}{'' if same else '  REWRITTEN'}")
    return 0


def stage(dest):
    """Copy this working tree to DEST and build its bundles there - see the note above."""
    import shutil
    import time
    t0 = time.time()
    if not dest:
        sys.exit('usage: python3 tools/bundle.py stage DIR')
    dest = os.path.abspath(dest)
    root, real = os.path.realpath(ROOT), os.path.realpath(dest)
    if real == root or real.startswith(root + os.sep):
        sys.exit(f'stage {dest}: the copy must be outside the checkout, which this'
                 ' writes nothing to')
    if os.path.exists(dest) and os.listdir(dest):
        sys.exit(f'stage {dest}: the folder is not empty')
    # The working tree as it is: tracked files with their uncommitted edits, and
    # untracked ones that are not ignored (a new source file not yet added).
    r = subprocess.run(['git', 'ls-files', '-z', '--cached', '--others', '--exclude-standard'],
                       cwd=ROOT, capture_output=True)
    if r.returncode != 0:
        sys.exit(f'stage: git ls-files failed in {ROOT}: '
                 + r.stderr.decode(errors='replace').strip())
    copied = 0
    for rel in dict.fromkeys(n for n in r.stdout.decode('utf-8', 'surrogateescape').split('\0') if n):
        if rel == 'node_modules' or rel.startswith('node_modules/'):
            continue
        src = os.path.join(ROOT, rel)
        if not os.path.lexists(src):        # deleted here, not yet in git
            continue
        dst = os.path.join(dest, rel)
        os.makedirs(os.path.dirname(dst), exist_ok=True)
        if os.path.islink(src):
            os.symlink(os.readlink(src), dst)
        else:
            shutil.copy2(src, dst)
        copied += 1
    if not copied:
        sys.exit(f'stage: git lists no files in {ROOT}')
    nm_src = os.path.join(ROOT, 'node_modules')
    nm_dst = os.path.join(dest, 'node_modules')
    if os.path.isdir(nm_src) and not os.path.lexists(nm_dst):
        os.symlink(os.path.realpath(nm_src), nm_dst)
    # `release` in the copy writes its bundles and RECORD. It also regenerates
    # dev.html, which is not a release artefact: `check` must see the copy's own,
    # or a dev.html left stale here would pass the gate.
    dev = os.path.join(dest, DEV_HTML)
    kept = open(dev, 'rb').read() if os.path.exists(dev) else None
    r = subprocess.run([sys.executable, os.path.join(dest, 'tools', 'bundle.py'), 'release'],
                       cwd=dest, capture_output=True, text=True)
    if r.returncode != 0:
        sys.stdout.write(r.stdout + r.stderr)
        return r.returncode
    if kept is None:
        os.remove(dev)
    else:
        with open(dev, 'wb') as f:
            f.write(kept)
    print(f'staged {copied} files in {dest} and built its {len(BUNDLES)} bundles'
          f' from them ({time.time() - t0:.1f} s)')
    return 0


def build(args):
    """`build --out DIR [targets]` builds into DIR; bare `build` is `release`."""
    out, workers, targets = None, None, []
    it = iter(args)
    for a in it:
        if a == '--out':
            out = next(it, None)
        elif a == '--workers':
            workers = int(next(it, '0')) or None
        else:
            targets.append(a)
    unknown = [t for t in targets if t not in BUNDLES]
    if unknown:
        sys.exit(f'no such bundle: {unknown}; the bundles are {list(BUNDLES)}')
    if out is None:
        if targets:
            sys.exit('building some bundles needs --out DIR: the committed ones are'
                     ' written together, with their record, by `release`')
        return release(workers)
    real = os.path.realpath(out)
    if real in (os.path.realpath(ROOT), os.path.realpath(os.path.join(ROOT, BUNDLE_DIR))):
        sys.exit(f'--out {out} is where the committed files live; the one command'
                 ' that writes them is: python3 tools/bundle.py release')
    built, _, version = build_into(out, targets or None, workers)
    for t, b in built.items():
        print(f"  {os.path.getsize(b['path']):>9} {b['path']}  ({b['files']} files)")
    print(f"  {os.path.getsize(os.path.join(out, DEV_HTML)):>9}"
          f" {os.path.join(out, DEV_HTML)}  (terser {version})")
    return 0


# --- the check --------------------------------------------------------------

def check():
    bad = []
    print(f"{len(MODULES)} modules, {len(BUNDLES)} bundles")

    for target, html in ENTRY_HTML.items():
        want = [m.path for m in for_target(target)]
        have = tags_in(html)
        print(f"  {html}: {len(have)} tags")
        if have != want:
            bad.append(f"{html} loads\n      {have}\n    but the manifest says\n      {want}")

    # ...and the DEPLOYED page loads the bundle and the one file that cannot be
    # in it, and nothing else. A loose tag surviving here is a source file
    # served to the public beside a bundle that already contains it.
    site_want = [m.path for m in for_target('web') if m.standalone] + \
                [bundle_file('web')]
    site_have = tags_in(SITE_HTML)
    if site_have != site_want:
        bad.append(f"{SITE_HTML} loads\n      {site_have}\n    but should load\n"
                   f"      {site_want}")

    # ...and dev.html IS index.html with the bundle expanded. Generated, so the
    # two pages cannot drift in markup - only in the tag block, which is derived.
    dev_path = os.path.join(ROOT, DEV_HTML)
    if not os.path.exists(dev_path):
        bad.append(f"{DEV_HTML} is missing - run: python3 tools/bundle.py dev")
    elif open(dev_path).read() != render_dev():
        bad.append(f"{DEV_HTML} is not what index.html regenerates to - it was"
                   " edited by hand, or index.html changed without a rebuild."
                   " Run: python3 tools/bundle.py dev")

    # ...and the web bundle IS index.html's tag list, minus what cannot be
    # concatenated. A deployed page serving a bundle that omits a file the dev
    # page loads is a page that works locally and not in production.
    if 'web' in BUNDLES:
        want_web = [m.name for m in for_target('web') if not m.standalone]
        if sorted(BUNDLES['web']) != sorted(want_web):
            miss = sorted(set(want_web) - set(BUNDLES['web']))
            extra = sorted(set(BUNDLES['web']) - set(want_web))
            if miss:
                bad.append(f"the web bundle is missing {miss}, which index.html loads")
            if extra:
                bad.append(f"the web bundle has {extra}, which index.html does not load")

    # 🔴 ...AND tests/lift.js's UTILS IS EVERY src/io FILE. That list is what a
    # node test evaluates as "the utilities", and a file left out of it is a
    # declaration missing from that blob while its callers are in it - green
    # until a test reaches the line. It happened when the bond table moved out
    # of parse.js into src/io/bonds.js: `bondMaxFor` was undefined there and
    # the parser called it. The io directory IS the utilities, so the two
    # lists are derivable from each other and this says so.
    lift_path = os.path.join(ROOT, 'tests', 'lift.js')
    if os.path.exists(lift_path):
        lift = open(lift_path).read()
        m = re.search(r'const UTILS = \[(.*?)\];', lift, re.S)
        listed = set(re.findall(r"'(src/io/[\w./-]+\.js)'", m.group(1) if m else ''))
        want_io = {mod.path for mod in MODULES if mod.path.startswith('src/io/')}
        if not m:
            bad.append("tests/lift.js has no UTILS list where this expects one")
        else:
            miss = sorted(want_io - listed)
            extra = sorted(listed - want_io)
            if miss:
                bad.append(f"tests/lift.js's UTILS is missing {miss} - a node test"
                           " evaluating it gets the callers without the declaration")
            if extra:
                bad.append(f"tests/lift.js's UTILS names {extra}, which the manifest"
                           " does not have")

    # ...every module is in at least one bundle, or is loose, or is standalone,
    # or is web-app-only. A file nobody ships is a file nobody notices rotting.
    bundled = {n for names in BUNDLES.values() for n in names}
    WEB_ONLY = {'gif', 'seq', 'msa', 'app', 'app-objects',
                'app-fetch', 'app-scatter', 'app-session'}
    for m in MODULES:
        if m.name in bundled or m.standalone or m.name in WEB_ONLY:
            continue
        bad.append(f"{m.path} is in no bundle and is not loose - nothing ships it")

    # THE ONE THE NOTEBOOK INLINES. There were three - the WebGL2 cartoon, the
    # 2D one for gpu=False, and a cartoon-less tube - because this file goes
    # into the .ipynb once per show() cell. Sharing pays it once for the
    # document, so one complete bundle costs less than three narrow ones and
    # `gpu` chooses a painter inside it rather than choosing a file.
    want_inline = sorted(f'bundles/{BUNDLE_PREFIX}{t}.min.js'
                         for t in ('notebook',))
    have_inline = sorted(set(inlined_by_viewer()))
    print(f"  viewer.py inlines: {len(have_inline)}")
    if have_inline != want_inline:
        bad.append(f"viewer.py inlines {have_inline}, manifest says {want_inline}")

    for target in BUNDLES:
        f = os.path.join(ROOT, bundle_file(target))
        if not os.path.exists(f):
            bad.append(f"{bundle_file(target)} has not been built"
                       " - run: python3 tools/bundle.py release")
    # ...AND NOTHING MINIFIED OUTSIDE bundles/. Everything that ships is a
    # bundle, so a .min.js beside a source file is a leftover - it will not be
    # rebuilt, nothing loads it, and it is indistinguishable from something that
    # matters.
    for dirpath, _, names in os.walk(os.path.join(ROOT, 'py2Dmol', 'resources')):
        if os.path.basename(dirpath) == 'bundles':
            continue
        for n in names:
            if n.endswith('.min.js'):
                rel = os.path.relpath(os.path.join(dirpath, n), ROOT)
                bad.append(f"{rel} is minified but not in bundles/ - nothing"
                           " builds or loads it")

    if not MODULES or not BUNDLES:
        bad.append("the manifest is empty - this check would pass forever")

    for b in bad:
        print("FAIL: " + b)
    return 1 if bad else 0


def minify():
    """Kept as a name people type; building the bundles is the same job now."""
    return release()


def show():
    for m in MODULES:
        flags = ' '.join(filter(None, [
            'inlined' if m.inlined else '', 'standalone' if m.standalone else '']))
        print(f"  {m.name:<12} {m.path:<42} {','.join(sorted(m.targets)):<9} {flags}")
    return 0


if __name__ == '__main__':
    cmd = sys.argv[1] if len(sys.argv) > 1 else 'check'
    args = sys.argv[2:]
    if cmd == 'build':
        sys.exit(build(args))
    if cmd == 'stage':
        sys.exit(stage(args[0] if args else None))
    if cmd == 'dev':
        sys.exit(write_dev())
    if cmd in ('release', 'verify'):
        workers = None
        if '--workers' in args:
            workers = int(args[args.index('--workers') + 1])
        if cmd == 'release':
            sys.exit(release(workers))
        sys.exit(verify(fast='--fast' in args, workers=workers))
    sys.exit({'check': check, 'minify': minify, 'show': show}[cmd]())
