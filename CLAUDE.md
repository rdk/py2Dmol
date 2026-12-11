# py2Dmol Entry Map

Protein structure viewer (`src/` sources concatenated into five classic-script bundles under `py2Dmol/resources/bundles/` via `tools/bundle.py`).
Commit sources only; `./tools/check.sh` and `tools/staged.sh` build fresh bundles in a temporary directory (decision Q2).

## Read Next By Task

- Rules, showcase HTML guide, and benchmark cadence: [`AGENTS.md`](AGENTS.md) and [`.agents/rules/showcase-examples.md`](.agents/rules/showcase-examples.md)
- Performance gates, CI checks, and WebGL2 invariants: [`docs/PERFORMANCE_ONBOARDING.md`](docs/PERFORMANCE_ONBOARDING.md)
- Module boundaries, global scope, cartoon/GPU internals: [`docs/RENDERER_ARCHITECTURE.md`](docs/RENDERER_ARCHITECTURE.md)
- Multi-shell UI, panels, slots, and Python/notebook bridge: [`docs/PANELS_AND_NOTEBOOK.md`](docs/PANELS_AND_NOTEBOOK.md)
- Historical debugging investigations and traps: [`docs/INCIDENT_HISTORIES.md`](docs/INCIDENT_HISTORIES.md)
- Visual test pages and lane inventory: [`tests/README.md`](tests/README.md)

## Bundle Targets At A Glance

| Target | Output file (`py2Dmol/resources/bundles/`) | Consumer & scope |
|---|---|---|
| `notebook` | `py2Dmol.notebook.min.js` | Inlined once per document by `py2Dmol/viewer.py`; includes WebGL2 + 2D painters (`gpu` is a runtime flag) + `src/panels/heatmap.js`. |
| `web` | `py2Dmol.web.min.js` | Standalone web app (`index.html`, or generated `dev.html` for loose-source debugging); pairs with standalone `src/align/align.js`. |
| `embed` | `py2Dmol.embed.min.js` | HTTP embed build (`py2Dmol.show`, `showAsync`, `mountGridAsync`, WebGL2 + surface/pointcloud/camera + `src/panels/heatmap.js`); specified by `embed.html`. |
| `embed.cpu` | `py2Dmol.embed.cpu.min.js` | CPU/2D + SVG-capable embed build (no WebGL2 layers). |
| `full` | `py2Dmol.full.min.js` | `web` + `src/parts/embed.js` for hosts combining app panels (`#paeContainer` / `#heatmapContainer`, MSA, Seq, Scatter) with `py2Dmol.show`; requires standalone `src/align/align.js`. |

## Common Changes

| Change area | Owner file(s) | Public entry point | Focused test | Key invariant / doc link |
|---|---|---|---|---|
| PDB/mmCIF parsing & biounits | `src/io/parse.js`, `src/io/bonds.js`, `src/io/sidechains.js` | `py2Dmol.frameFromText`, `py2Dmol.framesFromText` | `tools/staged.sh node tests/loaders.js` | Match worker parity field-for-field; exclude `metalc`; [`docs/RENDERER_ARCHITECTURE.md`](docs/RENDERER_ARCHITECTURE.md) |
| BinaryCIF decoding & parsing | `src/io/bcif.js`, `src/io/parse_bcif.js` | `py2Dmol.frameFromText`, `py2Dmol.show` | `node tests/bcif.js` | Edit in `bcif-lite` and sync via `tools/sync_bcif_lite.py`; [`docs/INCIDENT_HISTORIES.md`](docs/INCIDENT_HISTORIES.md) |
| Worker pool & async loading | `src/io/worker_pool.js` | `py2Dmol.framesFromTextAsync`, `py2Dmol.showAsync` | `node tests/worker_pool.js` | Same fields as main thread; transferable buffers; cancel/CSP safe; [`docs/RENDERER_ARCHITECTURE.md`](docs/RENDERER_ARCHITECTURE.md) |
| Embed mount & lifetime | `src/parts/embed.js`, `src/parts/viewport.js`, `src/core/mol.js` | `py2Dmol.show`, `showAsync`, `mountGridAsync`, `dispose` | `tools/staged.sh python3 tests/lifetime_browser.py` | Latest mount wins (`AbortError`); `dispose()` frees all listeners/observers; [`docs/PERFORMANCE_ONBOARDING.md`](docs/PERFORMANCE_ONBOARDING.md) |
| Gaussian surfaces & IDW | `src/parts/surface.js`, `src/surface/mesher.js` | `setSurface`, `updateSurfaceStyle`, `setIsosurface` | `node tests/surface_mesher.js` | Closed 2-manifold (`openEdges === 0`), complete `_coordsStamp`, empty `SHARED_INFLIGHT`; [`docs/SURFACE_PERFORMANCE.md`](docs/SURFACE_PERFORMANCE.md) |
| Point clouds & 3D overlays | `src/parts/pointcloud.js`, `src/parts/shapes.js`, `src/parts/labels.js` | `setPointCloud`, `projectPointCloudToSurface`, `setShapes` | `tools/staged.sh python3 tests/layers_browser.py` | Clean GL (`glErr === 0`), no per-frame `bufferData`; [`docs/PERFORMANCE_ONBOARDING.md`](docs/PERFORMANCE_ONBOARDING.md) |
| Camera, orient & clip planes | `src/parts/camera.js`, `src/parts/orient.js`, `src/parts/clip.js` | `getCamera`, `setCamera`, `syncCameras`, `clipTo`, `setClipPlane` | `node tests/camera_state.js` | Coalesced rAF sync; motion-tier settling; `halfSpanOf` view span; [`docs/RENDERER_ARCHITECTURE.md`](docs/RENDERER_ARCHITECTURE.md) |
| Cartoon geometry & 2D/GPU paint | `src/cartoon/geom.js`, `src/cartoon/paint2d.js`, `src/cartoon/paintgl.js`, `src/cartoon/paintgl_layers.js` | `renderer.render`, `setStyle`, `py2Dmol.superpose` | `node tests/smoke.js`, `node tests/paint_trace.js` | Bond-graph-only topology; zero shader comments; shared `gpuDirectGroup` vs `scratch`; [`docs/DRAW_GRAPH.md`](docs/DRAW_GRAPH.md) |
| Shared UI, focus, selection, capture | `src/parts/panel.js`, `src/parts/selectpanel.js`, `src/parts/focus.js`, `src/parts/capture.js` | `py2Dmol.show` (`controls: true`), `saveImage`, `toImage` | `node tests/config.js`, `python3 tests/selection_shells.py` | Single panel table across 3 shells; container-scoped `byId`; [`docs/PANELS_AND_NOTEBOOK.md`](docs/PANELS_AND_NOTEBOOK.md) |
| Heatmap, slots, seq & MSA panels | `src/panels/heatmap.js`, `src/parts/slots.js`, `src/panels/seq.js`, `src/panels/msa.js` | `renderer.setSlots`, `Heatmap` / `PAE`, `MSA` | `python3 tests/slots.py`, `python3 tests/heatmap_maps.py` | Keep legacy `pae`/`big`/`small` aliases; residue-vs-cell once in `render()`; [`docs/PANELS_AND_NOTEBOOK.md`](docs/PANELS_AND_NOTEBOOK.md) |
| Plugins | `src/parts/plugins.js` | `window.py2dmolPlugins.register` | `node tests/plugin_seam.js`, `python3 tests/plugin_state.py` | Register via `py2dmolPlugins`, never `py2dmolMolParts`; key in `sharedGeometryKey`; [`docs/PLUGINS.md`](docs/PLUGINS.md) |
| Python & notebook delivery | `py2Dmol/viewer.py`, `py2Dmol/grid.py`, `src/parts/ui.js` | `py2Dmol.view`, `add`, `replace`, `save_state`, `load_state` | `python3 tests/packaging.py`, `python3 tests/state_roundtrip.py` | Reverse prepended script order; `FRAME_ALWAYS` / `STATIC_FRAME_FIELDS` parity; [`docs/PANELS_AND_NOTEBOOK.md`](docs/PANELS_AND_NOTEBOOK.md) |
| Bundles, staging & gates | `tools/bundle.py`, `tools/staged.sh`, `tools/check.sh` | `bundle.py check\|verify\|stage\|release` | `node tests/bundles.js`, `python3 tests/paths.py` | Single manifest (`MODULES`/`BUNDLES`); `tests/lift.js` `UTILS` matches `src/io/`; [`docs/RENDERER_ARCHITECTURE.md`](docs/RENDERER_ARCHITECTURE.md) |
| Showcase HTML examples | `examples/p2rank-visualization-examples.html`, `examples/surface-pointcloud-camera.html`, `examples/two-heatmaps.html` | `py2Dmol.show`, `py2Dmol.syncCameras` | `tools/staged.sh python3 tests/showcase_sync_browser.py` | Light theme default; 320x210 `scratch` previews; self-sufficient snippets; zero `U+2014`; [rules](.agents/rules/showcase-examples.md) |

## Essential Workflow Commands

```bash
# Fast gate (builds staged bundles, ~6-7 s: hygiene, manifest, bcif, packaging, Node parity)
./tools/check.sh --fast

# Full pre-commit gate (~36 s: fast gate + headless WebGL2 layers, showcase, lifetime checks)
./tools/check.sh

# Run any test against bundles freshly built from current working-tree sources
tools/staged.sh python3 tests/showcase_sync_browser.py
tools/staged.sh node tests/loaders.js

# Inspect bundle manifest, regenerate dev.html, release bundles, or verify committed bundles
python3 tools/bundle.py show
python3 tools/bundle.py dev
python3 tools/bundle.py release
python3 tools/bundle.py verify

# Extract methods from src/core/mol.js into src/parts/<name>.js (using free_vars.js as pre-flight & bundle gate)
node tools/free_vars.js src/core/mol.js <fromLine> <toLine>
python3 tools/extract_part.py <name> <startLine> <endLine> --title "<TITLE>" --allow-free <N>
node tools/free_vars.js --bundles

# Path integrity & performance ladder
python3 tests/paths.py
./tools/bench.sh smoke      # ~6 s CPU surface + 4 WebGL2 hot scenarios
./tools/bench.sh quick      # < 20 s fast gate + CPU parity + 11 WebGL2 scenarios
./tools/bench.sh full       # HW showcase + 16-case GPU surface + 7-mode parity + N=1,4,9 scaling
```

## Non-Negotiable Repository Rules

- **Classic global `<script>` scope**: `src/` mixes wrapped IIFEs (`'use strict'`) and column-zero global files. Do not convert one into the other. `src/cartoon/` IIFEs use brace depth 1 as module scope.
- **Bundles are release artifacts**: Never commit files under `py2Dmol/resources/bundles/` on feature or packet branches; run `tools/staged.sh` or `./tools/check.sh` instead.
- **No `U+2014` em-dashes or `cursor: help`**: Checked by `./tools/check.sh`.
- **Keep `tests/paths.py` clean**: Run `python3 tests/paths.py` after `git add` when creating or moving files.
