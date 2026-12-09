# Agent Instructions for py2Dmol

> Core architecture, renderer invariants, and bundle map: [`CLAUDE.md`](CLAUDE.md).
> Showcase HTML rule details: [`.agents/rules/showcase-examples.md`](.agents/rules/showcase-examples.md).
> Performance regression onboarding & autoresearch guide: [`docs/PERFORMANCE_ONBOARDING.md`](docs/PERFORMANCE_ONBOARDING.md).

## Showcase Example HTML Documents (`examples/*.html`)

When creating or updating interactive showcase HTML documents in `examples/`:

1. **Default Theme, Restraint & Tasteful Palettes**:
   - Default to the **Light** theme (`<body class="light">`, `#ffffff` viewer canvas) and keep a top-bar toggle for Dark mode.
   - Default protein representation color uses the P2Rank PyMOL / ChimeraX cool light steel-grey (`#bcc5d6` light / `#a8b2cc` dark), never light green.
   - Avoid dark/muddy low-end colormaps (`viridis`, `turbo`) for score or sparse scalar channels; default to light-neutral ramps (`reds` `#f2ebe0 -> #d11a24`, `rwb`, `coolwarm`, or pearl-to-crimson RGBA) so background regions stay calm and hotspots read clearly.
   - Keep each example clean and visually restrained (do not mix redundant representations without a clear scientific reason) and state briefly in each recipe caption why it is interesting or visually effective.

2. **Companion Pre-Made Recipes Panel Under Every Complex-Config Panel**:
   - Every panel with complex configuration controls MUST have a companion **Pre-Made Recipes** panel directly underneath it containing **3 to 6** exceptionally well-tuned, visually striking or pleasant presets.
   - Each recipe card renders a **live interactive `py2Dmol` visualization window** (`cursor: grab` to orbit freely). Clicking or dragging inside the preview card MUST NOT move it into the main control panel above; **only clicking the explicit `Open in Controls` button** opens and applies that exact recipe inside the main panel (synchronizing all controls, sliders, dropdowns, checkboxes, camera framing, active card highlight, and code snippet).
   - Shared-context WebGL2 hygiene: default single and recipe mini-viewers to `gpuDirectMode: 'scratch'` (instead of setting page-wide `py2Dmol.configure({ gpuDirect: false })`), mount synchronized multi-view comparison containers into a shared `gpuDirectGroup` (`gpuDirectMode: 'auto'`, `position: relative` container, transparent `.viewer-box` with `border-radius: 2px`) wired with `py2Dmol.syncCameras(...)`, pass identical fixed dimensions (e.g. `320 x 210`, `follow: false`) to all recipe mini-viewers so they reuse a single FBO bucket out of `MAX_FBO_BUCKETS = 4`, lazy-mount offscreen trays via `IntersectionObserver` through a serialized async queue (mounting Section 1 eagerly), dispose mini-viewers cleanly on dataset reload, and re-theme them when Light/Dark toggles.

3. **Self-Sufficient, Formatted & Syntax-Highlighted Source Code**:
   - All displayed source code snippets MUST be **100% self-sufficient** and show **every element the user sees** in the canvas (data loading/parsing, `py2Dmol.show`, steel/context colors, sidechains, clipping, surfaces, point clouds, projections, and camera framing, with zero undefined helper placeholders).
   - Format snippets cleanly across multiple lines with indentation, Light/Dark syntax highlighting (`--syn-*` CSS variables, zero external CDN deps), and a working Copy button.

## Testing & Regular Benchmark Verification

- Full contributor & agent handbook (decision matrix, non-negotiable invariants, and autoresearch optimization rules): [`docs/PERFORMANCE_ONBOARDING.md`](docs/PERFORMANCE_ONBOARDING.md).
- Always run `./tools/check.sh` before every commit (`./tools/check.sh --fast` during inner loops; `./tools/check.sh` full run includes `bundle.py check`, `packaging.py`, Node unit/mesher/worker/camera/smoke/bcif tests, `layers_browser.py`, and `showcase_sync_browser.py`).
- Regularly run selected benchmarks whenever modifying rendering, surface meshing/shading, camera sync, worker pool, or WebGL2 paths, and periodically before releases or vendoring updated bundles into `uniweave-web`:
  - CPU surface meshing & IDW parity: `node tests/surface_bench.js` (and `--check-ref <ref.json> --max-regression-pct 15` against a saved reference)
  - WebGL2 surface & showcase load micro-benchmark: `/mnt/ssd2/uniweave/uniweave-web/.venv/bin/python tests/surface_gpu_bench.py` (supports `--check-ref <dir> --max-regression-pct 15`)
  - Full `py2Dmol_bench` invariant & regression gate: `/mnt/ssd2/uniweave/uniweave-web/.venv/bin/python ../py2Dmol_bench/bench_suite.py --versions worktree --gpu auto --assert-invariants --compare <baseline_sha> --max-regression-pct 15` (add `--only synced_3up_surface_drag` for a quick sync-drag check)

## Typography & Hygiene

- Never use em-dashes (`U+2014`) in UI copy, rules, comments, docs, or commit messages.
- Never use CSS help hover cursors (`cursor` set to `'help'`); use `default` on tooltip badges, `grab` on interactive canvas stages, and `pointer` on buttons/controls.
