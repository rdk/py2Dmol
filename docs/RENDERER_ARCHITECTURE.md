# py2Dmol Renderer & Bundle Architecture

Protein structure viewer. Python package for notebooks, web embeds, and a standalone web app.
Classic `<script>` files sharing one global scope: no ES modules, no bundler.
Source is split by role; delivery is merged per application (`tools/bundle.py`).

**`src/` holds every source file. `py2Dmol/resources/` holds only what the Python wheel ships** (`py2Dmol/resources/viewer.html` and the release bundles in `py2Dmol/resources/bundles/`). That split used to be `web/` versus `py2Dmol/resources/`, where shared files like `src/io/math.js` sat in `web/` while web-only files like `src/panels/seq.js` and `src/panels/msa.js` sat inside the Python package. Run `python3 tools/bundle.py show` to list all modules, load order, and target bundles.

For historical bug investigations, measurements, and regression traps, see [`docs/INCIDENT_HISTORIES.md`](INCIDENT_HISTORIES.md). For shared UI panels, multi-shell styling, and notebook delivery, see [`docs/PANELS_AND_NOTEBOOK.md`](PANELS_AND_NOTEBOOK.md).

---

## 1. File Map

One row per file and what it owns. A file that outgrows its row has grown code that belongs in another module. Run `python3 tools/bundle.py show` for the authoritative load order and bundle membership.

### Renderer Core & Parts (`src/core/`, `src/parts/`)

| File | Owns |
|---|---|
| `src/core/mol.js` | The renderer proper: data model, camera, gestures, picking, selection and visibility, colour resolution, the tube style, and the frame loop. Also `installMolParts`, which attaches `py2dmolMolParts` onto the prototype. |
| `src/core/objstate.js` | `OBJECT_STATE` (every per-object field keyed by position index) plus the per-frame ligand cache. |
| `src/core/svg.js` | `window.C2S`, the optional SVG export context. |
| `src/parts/multi.js` | Several objects as one: merging and reading a merged index back to its source object (`_objectWindow`, `sourceOffsetOf`, etc.). |
| `src/parts/ui.js` | `wireViewerUI`: once-per-viewer bootstrap for canvas, controls, initial data, public API wiring, and notebook live-update channels. Plain function, not a part mixin. |
| `src/parts/capture.js` | Export formatting, sizing, and sinks (`_renderImage`, `saveImage`, `toImage`, `saveAsSvg`). |
| `src/parts/savepanel.js` | The Save panel's DOM, built fresh on every open. |
| `src/parts/clip.js` | Camera-space depth slab and planar cutaway clip planes (`clipTo`, `setClipSlab`, `setClipFade`, `setClipPlane`, `setClipPlanes`). |
| `src/parts/orient.js` | Best-view search and smooth flight (`orient`, `py2dmolOrient.orientTo`, Van Wijk & Nuij framing interpolation). Needs `src/io/math.js`. |
| `src/parts/focus.js` | Residue neighbourhood focus mode (`focusOn`, `clearFocus`, `enterFocusMode`, `exitFocusMode`). |
| `src/parts/panel.js` | Style panel and Selection panel descriptors as data, plus `buildStylePanel`, `buildSelectionPanel`, and `SELECTION_PANEL_CSS`. Mounted by all three shells. |
| `src/parts/selectpanel.js` | Selection panel actions (colour, secondary structure, side chains, elements, bases, contacts, visibility, Find interactions, Align), state syncers, and `wireSelectionPanel`. Uses `py2dmolSelectionHost({renderer, setStatus, afterChange})`. |
| `src/parts/viewport.js` | `setupViewport`: canvas sizing, DPR scaling, `ResizeObserver`, and fullscreen mode. |
| `src/parts/slots.js` | Numbered layout slots (`1`, `2`, ...) and view swapping/parking between Structure, maps, and Scatter (`renderer.setSlots`/`getSlots`). |
| `src/parts/embed.js` | Public embed entry points (`py2Dmol.show`, `showAsync`, `mountGridAsync`, `fetch`, `fetchBinary`, `superpose`), `positionsFor` selector helpers, and `wireEmbedUI`. `src/core/mol.js` picks `wireEmbedUI` vs `wireViewerUI` from `config.embed`. |
| `src/parts/sidechains.js` | Relative side-chain visibility and colouring (`showSidechains`, `hideSidechains`, `setSidechainColor`). |
| `src/parts/shadow.js` | Occlusion / shadowing between segments. |
| `src/parts/align.js` | Renderer side of TM-align (`superpose` / object alignment transform applied on output). |
| `src/parts/plugins.js` | Plugin registry `window.py2dmolPlugins`: `register`, combined geometry `key`, `collect`, fit-to-view `extent`, error state. Not a `py2dmolMolParts` mixin because plugins can register after the first viewer seals the part queue. Contract in `docs/PLUGINS.md`. |
| `src/parts/camera.js` | Portable v1 Camera JSON (`getCamera`, `setCamera`, `exportCameraJSON`, `importCameraJSON`), `onCameraChange`, `orientToPoints`, `orientToPocket`, and `py2Dmol.syncCameras`. |
| `src/parts/colormaps.js` | Built-in and custom colormaps (`registerColormap`, `reds`, `rwb`, `coolwarm`, etc.). |
| `src/parts/surface.js` | Gaussian molecular surfaces, volumetric isosurfaces, multi-surface named slots, `_coordsStamp` / `STAMP_MEMO`, and cross-viewer mesh caching (`SHARED_SURFACE_CACHE`, `SHARED_INFLIGHT`). |
| `src/parts/pointcloud.js` | GPU sphere/glow SAS point clouds, category visibility/colors, IDW projection (`projectPointCloudToSurface`), and spatial-hash 3D-DDA picking (`pickPointCloud`). |
| `src/parts/shapes.js` | 3D geometric overlay shapes (`setShapes`, `clearShapes`, `getShapes`). |
| `src/parts/labels.js` | 3D anchored text labels (`setLabels`, `clearLabels`). |

### Cartoon Geometry, Painters & Alignment (`src/cartoon/`, `src/align/`)

| File | Owns |
|---|---|
| `src/cartoon/geom.js` | Secondary structure assignment, sheet frames, profiles, sticks, base plates, and `render()` building the primitive list. Publishes `window.py2dmolCartoonShared` (names shared with the 2D painter) and `window.py2dmolCartoon` helpers (`thicknessAsked`, `thicknessIsChosen`, `stickLodFlat`). |
| `src/cartoon/paint2d.js` | 2D canvas painter (`paintPrims`: hidden-line ink, joints, halos, grain, wash, SVG export). Independent of `paintgl.js`. |
| `src/cartoon/paintgl.js` | WebGL2 cartoon painter (`buildMeshPart`, `makeResident`, station fast path, direct presentation layer). Independent of `paint2d.js`. |
| `src/cartoon/paintgl_shapes.js` | Instanced shape/cylinder shaders and GPU helpers. |
| `src/cartoon/paintgl_layers_shaders.js` | WebGL2 shaders for Gaussian surfaces, Fresnel/Beer-Lambert depth peeling, point clouds, and clip caps. |
| `src/cartoon/paintgl_layers_surface.js` | GPU surface layer buffers, palette textures, and clip-cap rendering. |
| `src/cartoon/paintgl_layers_points.js` | GPU point-cloud layer buffers and sphere/glow splat passes. |
| `src/cartoon/paintgl_layers_aux.js` | Auxiliary GPU layers (3D shapes, labels). |
| `src/cartoon/paintgl_layers.js` | Layer coordinator integrating cartoon, surface, point-cloud, and auxiliary GPU passes and FBO bucket pooling (`MAX_FBO_BUCKETS = 4`). |
| `src/align/align.js` | TM-align worker (`py2dmolAlignModule`), vendored from `../foldjs` between generated markers. Standalone `<script>` tag. |

### Parsing, Meshing, Workers & Web App (`src/io/`, `src/surface/`, `src/app/`)

| File | Owns |
|---|---|
| `src/io/parse.js` | PDB/mmCIF text parsing to frame (`frameFromText`, `framesFromText`), biounit extraction, connectivity. No DOM, no dependencies. |
| `src/io/bcif.js` | Auto-generated wrapper around `bcif-lite` columnar BinaryCIF decoder (synced via `tools/sync_bcif_lite.py`). |
| `src/io/parse_bcif.js` | BinaryCIF category parsing to frame (`parseBCIF`). |
| `src/io/worker_pool.js` | Blob-URL Web Worker pool for async parsing (`framesFromTextAsync`), Gaussian surface meshing, and IDW projection with transferable buffers. |
| `src/io/math.js` | Kabsch superposition, best-view search, and self-contained 3x3 SVD. No dependencies. |
| `src/io/bonds.js` | Element-pair bond cutoffs (`bondMaxFor`) and ligand bond completion (`fillLigandBonds`). Shared by `src/io/parse.js` and `src/core/mol.js`. |
| `src/io/sidechains.js` | Backbone-local side-chain frame coefficients (`buildSidechainTable`). Shared by `src/io/parse.js` and `src/parts/ui.js`. |
| `src/io/gif.js` | GIF89a encoder for capture sinks. |
| `src/surface/mesher.js` | CPU Gaussian density Surface Nets mesher, 3-scale volumetric enclosure AO, and IDW weights. |
| `src/app/` | Standalone web app UI (`src/app/main.js`, `src/app/objects.js`, `src/app/fetch.js`, `src/app/scatter.js`, `src/app/session.js`, `src/app/style.css`). Not used by notebooks or bare embeds. |

### Python & Tooling (`py2Dmol/`, `tools/`, `tests/`)

| File | Owns |
|---|---|
| `py2Dmol/viewer.py` | Python API (`view`, `show`, `add`, `replace`, `save_state`, `load_state`) and notebook HTML generator (inlines `py2Dmol/resources/bundles/py2Dmol.notebook.min.js`). |
| `py2Dmol/grid.py` | Multi-viewer `Grid` layout helper. |
| `tools/bundle.py` | Single authoritative module manifest (`MODULES`, `BUNDLES`), bundle builder (`release`, `stage`, `dev`), and verification (`check`, `verify`). |
| `tools/staged.sh` | Copies the working tree to a temp dir, runs `tools/bundle.py stage`, executes a command against fresh bundles built from current sources, and cleans up. |
| `tools/check.sh` | Standard verification gate (runs inside `tools/staged.sh`). |
| `tools/free_vars.js` | Static pre-flight checking free variables in a line range before extracting into `src/parts/`. |
| `tools/extract_part.py` | Mechanical extraction of methods from `src/core/mol.js` into `src/parts/<name>.js`. |
| `tools/sync_bcif_lite.py` | Syncs and verifies `src/io/bcif.js` and its vendor manifest against a tagged `bcif-lite` commit. |
| `tests/lift.js` | Helper that lifts shipped functions out of source files at any indentation for Node unit tests. |
| `tests/paths.py` | Verifies every `py2Dmol/...`, `src/...`, `tests/...`, `tools/...` path mentioned in tracked files still exists. |
| `tests/paint_trace.js` | 2D cartoon primitive/canvas drawing digest for zero-change verification across refactors (`--show NAME` diffs a stream). |
| `tests/cartoon_station.js`, `tests/station_faces.js` | Station and face model-space geometry invariants (`station` = model-space frame + 2 scalars; `face` = piece + station + surface). |
| `tests/station_corners.py`, `tests/station_pixels.py`, `tests/station_frames.py` | Verifies station tables reproduce `buildMeshPart` meshes, identical pixels, and station-only frame step costs. |
| `tests/ss_every.py`, `tests/station_integrated.py`, `tests/station_foldcuts.py` | Verifies `cartoonSecEvery` cadence, `renderApp` station-path integration/declines, and orientation-fold cut trade-offs. |
| `tests/make_traj.py` | Generates synthetic trajectories (`_traj_*`, holding fold vs unfolding) read by animation probes. |

---

## 2. Bundles, Global Scope & Pages

### Two Kinds of File (Load-Bearing)

- **Wrapped files**: IIFE with `'use strict'`, publishing one global (`window.py2dmolCartoon`, `window.Heatmap`, or a push onto `window.py2dmolMolParts`). Internal declarations live at column zero inside the wrapper (the wrapper is a boundary, not an indent level).
- **Global-scope files**: Declare at column zero and those declarations ARE the cross-file interface (`src/core/mol.js`'s `initializePy2DmolViewer` and constants, `src/core/objstate.js`'s `OBJECT_STATE`, `src/io/parse.js`'s parsers, `src/app/*`).

Do not normalize one into the other:
- Unwrapping wrapped files causes `SyntaxError: Identifier '...' has already been declared` on concatenation (for instance `src/cartoon/geom.js` declares constants that `src/cartoon/paint2d.js` destructures).
- Wrapping global-scope files hides `OBJECT_STATE` and parsers from sibling files.
- `tests/lift.js`'s `UTILS` list must match every `src/io/` module in `tools/bundle.py`; `python3 tools/bundle.py check` enforces this.

### One Manifest (`tools/bundle.py`)

Adding, moving, or renaming a JS source file requires updating `tools/bundle.py` (and `py2Dmol/viewer.py` / `setup.py` / `tests/lift.js` where applicable), then running `python3 tools/bundle.py dev` to regenerate `dev.html` and `python3 tools/bundle.py check`. Do NOT hand-edit `dev.html`.

Committed files under `py2Dmol/resources/bundles/` are release artifacts updated only by `python3 tools/bundle.py release` on release commits (decision Q2). Ordinary branches commit sources only; `./tools/check.sh` and `tools/staged.sh` build fresh bundles in a temporary directory.

### Five Bundles & HTML Pages

- **`notebook`**: Inlined once per document in `viewer.py` (shared across cells in Jupyter or via `BroadcastChannel` in Colab). Includes BOTH painters (`paintgl` and `paint2d`), so `gpu` is a runtime setting (`config.rendering.gpu`) and SVG export always has the 2D painter.
- **`web`**: Standalone web app (`index.html`). Uses `dev.html` (generated) in development so browser probes test loose working-tree sources with real line numbers. (`tests/multi_object.py` intentionally tests `index.html`).
- **`embed`** and **`embed.cpu`**: HTTP-served embed builds (`py2Dmol.embed.min.js` WebGL2, `py2Dmol.embed.cpu.min.js` 2D + SVG-capable), plus `src/panels/heatmap.js`. Specified and checked by `embed.html` + `tests/embed.py`. `embed.html` keeps `window.__pageErrors` from its first statement and self-documents live executed snippets.
- **`full`**: `web` + `src/parts/embed.js` (~18 KB extra). Gives hosts both the full app controls/panels and `py2Dmol.show` / `frameFromText` / `framesFromText` / `superpose`.
  - Panel markup (`#paeContainer` / `#heatmapContainer`, `#scatterContainer`, `#sequence-viewer-container`, MSA controls) MUST sit beside `#viewer`, never inside it (`show()` replaces its container's children).
  - Mount panels on embed with `{controls: true, heatmap: {enabled: true}}` (or legacy `pae: {enabled: true}`).
  - Host entry doors in `src/app/main.js`: `py2dmolLoadFiles(files, loadAsFrames, groupName)` taking virtual `{name, readAsync}` files (extension decides format), and `py2dmolReadyMessage`.
  - Still requires loading `src/align/align.js` as a separate `<script>` tag (matching `index.html`).

### `src/align/align.js` Worker Delivery

`src/align/align.js` exposes `py2dmolAlignModule` and constructs its Web Worker from a `Blob` of its own source (`importScripts` is not used, so `file://` pages and bundled copies work without a fetchable script URL). If Worker construction, `onerror`, or `postMessage` fails (e.g. strict CSP), it falls back to running on the main thread; only algorithm errors reject. It remains standalone outside the concatenated bundles solely to keep ~25 KB out of every bundle.

### Size / Decomposition Queue

Target ceiling: no file over ~2,500 lines, no function over ~400 lines. Current legacy monoliths above target (recorded from the refactor baseline):
- Files: `src/core/mol.js`, `src/cartoon/geom.js`, `src/app/` (total), `src/cartoon/paintgl.js`, `src/panels/msa.js`, `src/io/parse.js`.
- Functions: `paintPrims()` in `src/cartoon/paint2d.js`, `render()` / `drawRun()` / `drawSticks()` / `mergeBondRuns()` in `src/cartoon/geom.js`, `buildMeshPart()` in `src/cartoon/paintgl.js`.

---

## 3. Core Renderer, Cartoon & GPU Invariants

### Direct Presentation (`gpuDirect`)

`rendering.gpuDirect: true` (default) places the shared WebGL canvas behind the transparent viewer canvas (`data-py2dmol-layer`, `z-index: -1` under a stacking context), avoiding full-canvas `drawImage` copies every frame. Screen frames not drawn by the GPU hide the layer; exports render offscreen and blit; `holdDirect` temporarily restores blitting during recordings (`tests/gpu_direct.py`). `gpuDirectMode: 'scratch'` isolates auxiliary viewers from explicit `gpuDirectGroup` multi-view containers.

### Styles, Presets & Config Normalization

- Flat public style names (`tube`, `richardson`, `ribbon`, `3d`; `cartoon` aliases `richardson`) map internally via `resolveStyleName` in `src/core/mol.js` to `(style, stylePreset)`.
- `setStyle` enters `cartoon` first, then switches preset, so `_recallStyleSettings` does not short-circuit and restore stale preset settings.
- `normalizeConfig` resolves `rendering.bg`, `rendering.gpu`, `rendering.shade`, `rendering.ortho`, and `3d` dark background defaults in one place so `py2Dmol.show`, `py2Dmol.view`, and UI dropdowns agree (`tests/config.js`).
- Controls tied to one painter (`Draw` requiring 2D) declare `needs2d` in `src/parts/panel.js` so GPU-only builds omit them instead of offering inert controls.

### Viewing Geometry, Camera & Framing

- The browser owns all viewing geometry (`parts/orient.js` best view, `addFrame` Kabsch superposition, `py2Dmol.superpose(mobile, ref, {from, to})`). Python sends requests (`align`, `allow_reflection`), never computed alignments.
- Selector-to-action translations live once in the renderer (`renderer.clipTo(sel)`, `py2dmolOrient.orientTo(renderer, req)`, `renderer._setSidechains`, `renderer.setSidechainColor`, `renderer.selectTo(sel, mode)`), never duplicated per shell.
- View span is one quantity (`_viewHalfSpan` / `_framingHalfSpan` / `setViewSpan` / `halfSpanOf(extent, aspect, zoom)`):
  - `extentAspect` is measured once at orient time about the visible centroid (not origin) and interpolated during flights (`{1, 1}` when null) so cached GPU meshes (`spanFit(live) / spanFit(captured)`) and zoom stay continuous.
  - `cameraAt(from, to, t)` interpolates extent geometrically `e0 * (e1 / e0)^t` and pan linearly in screen space (`w(t) = (k^t - 1) / (k - 1)`), keeping `focalLength` fixed to `focalLengthFor(stdDev, ortho)` rather than re-deriving perspective per selection.
  - `_orthoSetting()` reads `orthoSlider` when present and `config.rendering.ortho` (default 0.5) otherwise.
- `orientToBestView` clears `autoRotate` on interactive user button presses, and preserves spin when passed `keepSpin` on automatic initial load.

### Multi-Object Timeline, Frame Policy & Focus Mode

- `_timelineLength()` is the max frame count of drawn objects (plus edited object). `_frameForObject(name, t)` resolves timeline position `t` via the active policy (`hold` default, `loop`, `stretch`; `setFramePolicy` / `view.set_frame_policy`), used uniformly by merges, aligner, single-object load, `animate()`, and `_arrayKey`.
- `_mergedStatsOfFrames` computes drawn stats across all frames (cached via `_drawnStatsKey` with object transforms, excluding current frame index) so multi-object playback does not cause camera breathing or invalidate `maxExtent` in the GPU mesh key (`tests/multi_step.py`).
- `replaceFrame(frame, object)` replaces the last frame in place for animations (`_growHeldObjectStats` keeps centre/spread and grows extent with 25% headroom so fast-path stations do not rebuild on small spreads).
- Focus mode (`parts/focus.js`) is a stateful mode with entry/exit snapshots (`enterFocusMode` / `exitFocusMode`):
  - Snapshots selection, per-object side chains, clip slab, camera centre/zoom, and drawn set (NOT rotation, which belongs to the user).
  - Borrows `outline` selection mark (`SELECTION_HALO_GAIN`: 1.3 band / 1.0 ring) while active unless changed by the user, and restores on exit (`!_focusMode`).
  - `_focusByObject` remembers per-object focus inside the mode while unmerged; `setShownObjects` drops focus memories if the drawn set changes; `clearAllObjects` calls `_resetFocusState()`.
  - `focusCamera` applies `FOCUS_MIN_EXTENT_A` (8 A) to both extent and half-spans so magnification stays constant across single-residue clicks.
  - Selection change events announce before heavy side-chain geometry rebuilds (`_materialiseSidechains`). All callers must use `setResidueSelection` / `clearResidueSelection` rather than mutating `renderer.residueSelection` directly.

### Side Chains, Ligands, Bonds & Colours

- `src/io/bonds.js` (`bondMaxFor`, `fillLigandBonds`) is the single source for element-pair bond cutoffs across `parse.js` and `core/mol.js`'s distance fallback (`null` default lets table run; blank elements fall back to `cutoffs.ligand_bond` 2.0 A). `metalc` coordination records are excluded from stick bonds.
- `src/io/sidechains.js` (`buildSidechainTable`) builds backbone-local frame coefficients once, shared by JS parsing and `parts/ui.js` (when Python sends raw side-chain atoms under `view(sidechains=True)`).
- `position_atoms` was removed from the wire (only `position_elements` travels, gated independently on `anyElements`); side-chain tables keep compact comma-joined `elements` (`trimSidechainTable`) so reloaded sessions retain heteroatom colors (`tests/session_elements.py`).
- Anything downstream asking what is connected reads `segmentIndices`, never raw `this.bonds`.
- Colours and overrides:
  - `PYMOL_COLOR_FAMILIES` organizes the picker by hue family (distinct from the 40-colour categorical chain cycle and colorblind palette).
  - `hydrophobicity` (Kyte-Doolittle 5-bucket orange-to-blue; `MSE` treated as methionine; unmapped ligands/nucleotides grey) is exported via `py2Dmol.hydrophobicityBands` getter.
  - `loneAtomRadiusA` (`src/cartoon/geom.js`) uses PyMOL's `ElementTable` (Bondi where defined, `1.80` A otherwise).
  - `sidechainColor` resolves via `_colorForMode` at draw time with element coloring layered on bond halves (`halves`) rather than mutating `getAtomColor`.
  - `_colorSegmentPosition` translates `CA-CB` bonds to the side-chain owner in both `_calculateSegmentColors` and `resolveSegmentColors`.
  - `_calculatePlddtColors` and `cartoon/geom.js` preserve `ovN || colFar` so manual overrides do not disturb neighbouring averaged pLDDT segments.

### Cartoon Geometry & GPU Mesh Fast Paths

- **Bond-graph vs frame rule (`docs/DRAW_GRAPH.md`)**: Topology (station counts, face counts, base pairing `_topologyKey`, stick subdivision `K`, mitred junctions, run shared sections, `dropShortStrands` in `applySse`) MUST depend only on the bond graph and secondary structure overrides, never per-frame geometry. Geometry degrades gracefully (clamped mitre cut, narrowed oblique cut, `clipOpenWelds` on collapsed stations, `tipHW` square arrow ends at Detail 2, `dupSeam` above Detail 2).
- **3-part mesh split**: `makeResident` / `buildMeshPart` builds `ribbon`, `other` (ligands/plates/contacts), and `sidechains` separately (with `orderedParts` and `residentStationedSide` tracked on cached meshes), concatenated via `installParts`. Mesh reuse hashes sampled face corners/colors (`palette` slot offsets patched into fill).
- **Stick LOD**: `stickLodFlat` (`STICK_FLAT_PX`) switches sticks thinner than 2 px to flat quads; its boolean answer is part of `signatureOf`.
- **Station fast path & tail**: Rewrites ribbon vertex positions from the station table and unprojects tail prims using `mesh.capScale` (`cap.scale`), updating palette textures whenever `appColourKey` moves and preserving `shadowUniforms` instead of calling `gl.getUniform`. See `docs/FRAME_STABILITY.md`, `docs/FASTPATH_ARTIFACTS.md`, and `docs/OPEN_WORK.md`.
- **Performance hotspots & invariants**:
  - Skip `prims.sort` and `inkCurves` (`inkKept` vs `inkWanted`) when `_probeOnly` is harvesting for GPU.
  - Use `len3(x, y, z)` (`Math.sqrt`) instead of `Math.hypot` in `src/cartoon/`.
  - Keep flat typed-array storage (`M`, edge arrays) and index loops in `buildMeshPart` / `emitSeg` / `stickFrame`.
  - Note: on the GPU path, cross-page-load pixels vary slightly on tie-breaks; use `window.__meshDigest = 1` for structural/mesh identity across loads and single-page A/Bs for pixel checks.

### Part Extraction & Plugin Contract

- **`tools/free_vars.js`**: Heuristic pre-flight for moving methods out of `src/core/mol.js`'s `initializePy2DmolViewer` closure. Run `node tools/free_vars.js <file> <from> <to>` before extracting, and `node tools/free_vars.js --bundles` (V5) to verify concatenated targets contain no undefined names. Remember `src/cartoon/*.js` are IIFEs where module scope is brace depth 1, not column-0 indentation.
- **`tools/extract_part.py`**: Mechanically extracts a method range from `src/core/mol.js` into `src/parts/<name>.js` (handling prototype methods vs `statics`), after which `tools/bundle.py`, HTML entry points, `viewer.py`, `setup.py`, and `tests/lift.js` must be updated.
- **`tests/paint_trace.js`**: Verifies 2D cartoon primitive/canvas digests are unchanged across refactors (covers cartoon only; run browser probes for tube and GPU paths).
- **Plugins (`docs/PLUGINS.md`)**: Register via `window.py2dmolPlugins` (never `py2dmolMolParts`), fold plugin key into `sharedGeometryKey` (not topological key), widen orient/fit spans via `widenForPlugins` (`floorViewSpan`), mark GPU `tri`/`dot` primitives with residue `-1` so opacity fades do not hide them, and include edge tails in `refreshSticksFrom`.

---

## 4. Verification & Showcase Rules

- **Full test inventory & lanes**: [`tests/README.md`](../tests/README.md).
- **Performance onboarding & invariants**: [`docs/PERFORMANCE_ONBOARDING.md`](PERFORMANCE_ONBOARDING.md).
- **Showcase HTML design rules**: [`.agents/rules/showcase-examples.md`](../.agents/rules/showcase-examples.md) and [`AGENTS.md`](../AGENTS.md) (Light theme default, cool steel-grey `#bcc5d6`/`#a8b2cc`, serene colormaps, live 320x210 recipe trays under complex controls with `Open in Controls` button-only load, zero-CDN syntax-highlighted self-sufficient snippets, zero `U+2014` em-dashes, zero `cursor: help`).
- **Rule for empty/silent tests**: Never truncate a file before building new text, and ensure harnesses fail if zero items/cases actually executed (`na_frame.js`, `tests/run.sh`).
