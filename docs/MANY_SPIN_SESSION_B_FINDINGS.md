# `exp/many-spin-session-b` Campaign Findings & Porting Audit

## Status & Metadata

- **Audit Date**: `2026-12-07`
- **Branch**: `exp/many-spin-session-b` (campaign wrap-up tip `fc6a5b5`, branched from `595cfb1`)
- **Compared Against**: `perf/shared-gl-overhaul` / `develop` (`ce040b2`, vendored in `uniweave-web` as `2.0.2-uw.ce040b2`)
- **Verdict**: **Campaign complete (`B-01..B-57`), archived as an experimental reference branch; no immediate port into `perf/shared-gl-overhaul` / `develop` is recommended.**

---

## Campaign Purpose & Key Results

On `2026-12-05`, a 4.5-hour dual-session autonomous "many-spin" performance campaign investigated how to keep `9`, `16`, `25`, and up to `64+` simultaneously spinning distinct protein canvases smooth and lag-free on a single page. Session B (`exp/many-spin-session-b`, 22 commits ending at `fc6a5b5`, 57 logged experiments `B-01..B-57`) ran independently alongside Session A (`exp/many-spin-session-a`, `58423ba`), exploring both production WebGL2 optimizations and clean-room / opt-in WebGPU architectures:

- **Production WebGL2 `ViewportOverlay` path (`fc6a5b5`)**:
  - Cut `bench_many_spin.py` `lag_score` from `408.19` (`595cfb1`) to `24.57` (`25.07` on final built bundle `fc6a5b5`).
  - Preserved strict `0.0%` pixel-exact parity across `richardson`, `tube`, and `3d`, plus 9/9 multi-angle direct WebGL canvas parity checks (`B-57`).
  - Cut `cold_9_distinct` wall time from `537.0 ms` to `146.6-184.7 ms`, eliminated `spin_25_stress` and `sw_9` frame collapses, and sustained `n=64` spinning canvases at `60.36 fps` (`0.140 s` Task / `0.097 s` Script, `0.0 ms` LoAF).
- **Opt-in WebGPU backend (`src/cartoon/paintwgpu.js`, 1,939 lines)**:
  - Uses a single fixed `ViewportOverlay` swapchain, pre-recorded `GPURenderBundle` draws, and `wgpuFastTick` pure-spin bypass (`B-39..B-49`).
  - Reached `lag_score = 23.70` (`24.06` final `fc6a5b5`) and `n=64` spinning canvases at `60.24 fps` with `0.0389 s` Task / `0.0220 s` Script, plus mixed-style `n=49` (`richardson + tube AO + 3d`) at `60.12 fps`, at `near-exact` cross-API parity (`richardson ~14.0%`, `tube ~5.05%`, `3d ~2.64%`).
- **Clean-room prototype highlights (stored in sibling `py2Dmol_bench`)**:
  - `mvp_b8_webgpu_complete.js`: `lag_score = 23.09` (`23.35` in `B-55`), `cold_9 = 61.1 ms`, `n=64` at `60.25 fps` (`0.0245 s` Task / `0.0110 s` Script).
- **Empirical scaling laws established**:
  - Per-canvas WebGL2 `OffscreenCanvas` via `transferControlToOffscreen()` hits Chromium's hard ~16-context eviction cap (`B-04`, fails at `N=25` with only `16` canvases updating).
  - Per-canvas WebGPU `GPUCanvasContext` works past 16, then hits a Chromium Vulkan compositor swapchain cliff at `n >= 36` (`~41-42 fps` on both the main thread and Dedicated Workers, `B-32`/`B-34`). A single shared `ViewportOverlay` swapchain avoids both cliffs across `n=49..100`.
  - Pre-recorded `GPURenderBundle` passes materially outperform direct per-frame WebGPU command encoding (`B-29`: direct encoding added `+50%` `Script` and `+28%` `Task` at `spin_25`).

---

## Why This Branch Was Not Merged Directly

- **Session A (`58423ba`) was selected as the production WebGL2 foundation** because it maintained strict `0.0%` pixel parity across all `27` standard + `18` AO/SwiftShader cases, added clipped `voScratch` floating-dialog isolation (required for UniWeave's `AfdbHover3DCard` and `DirectGroup` UI containers), hardened `dispose()` and `WEBGL_lose_context` recovery, and implemented depth-1 `gl.fenceSync` budget scheduling on SwiftShader.
- **Wave-2 Loop 1 (`exp/cold-worker-mega` -> `17d5ed4` -> `ce040b2`)** then built directly on Session A and fast-forwarded into `perf/shared-gl-overhaul` and `develop` (now vendored in `uniweave-web`). That line independently covered cold-start mmCIF parsing, packed GPU vertex formats, `glVisTex` reuse, and Blob-URL Worker pool offloading with strict `0.0%` parity.

---

## Feature-by-Feature Porting Audit (`fc6a5b5` vs `ce040b2`)

| Area / Commits on `exp/many-spin-session-b` | Status in `ce040b2` (`perf/shared-gl-overhaul`) | Decision | Notes |
| --- | --- | --- | --- |
| Core WebGL2 `ViewportOverlay`, O(1) GL handle lifetime tracking, VAOs/uniform cache, dynamic `meshCache`, multi-owner `tubeCache` + `visTex` reuse, zero-throwaway `available()`, lazy shader compile (`be8467d`..`da96d9a`) | Already present / stronger | **Skip (covered)** | `ce040b2` also adds `voScratch`, depth-1 `fenceSync` pacing, `0` `gl.texImage2D` tube uploads, and `0` idle rAF ticks. |
| `B-38` (`81a6f48`): `charCodeAt` CIF tokenizer & zero-copy `installParts` | Surpassed | **Skip (covered)** | `ce040b2` uses fused `parseCIFFramesDirect`, compact `96 B` fill / `48 B` edge GPU formats (`-43.6%` VRAM), `bufferSubData` multi-part streaming, and a bundled Blob-URL `py2dmolWorkers` pool. |
| `B-51`, `B-53` (`53e7cb2`, `7d7431e`): `facesOf` hoisting, fused `buildMeshPart`, inline `makeResident` group partitioning | Superseded | **Skip (covered)** | `ce040b2` routes ribbons through direct typed-array `_gpuRibCap` -> `buildRibbonMeshFromCollector` (bypassing `facesOf`/`buildMeshPart` on the hot ribbon path), hoists `facesOf` invariants, and skips `g0` allocation in `makeResident` on pure-ribbon meshes. |
| `B-47` (`4ad4a7c`): self-healing detached `ViewportOverlay` (`isConnected` check) | Already covered | **Skip (covered)** | `ce040b2` re-attaches `appCv` whenever `appCv.parentNode !== document.body` (`src/cartoon/paintgl.js`) and guards live owners with `isConnected`. |
| `B-42` (`1278dac`): 21-axis approximate hull `shadeRange` | Exact 3D Quickhull kept | **Do not port** | Trading away 3D Quickhull drops multi-angle parity (`~3.8%` compositor diff at non-zero Y rotations); `ce040b2` preserves `0.0%` parity and already skips `shadeRange` when `fade = 0`. |
| `B-37` (`e5c8f40`): eager `setTimeout(() => initGL(appCv), 0)` at script load | Explicit `prewarmVO()` kept | **Do not port** | Eager script-load GL init explains most of Session B's apparent `~60 ms` `cold_9` lead by moving GL init from mount timing into script load. `ce040b2` exposes explicit `py2dmolCartoonGPU.prewarmVO()` without forcing context creation on every page load. |
| `B-54` (`fc6a5b5`): `tests/interaction.js` source-regex adjustments | Upstream test hygiene only | **Skip (non-runtime)** | No runtime benefit; only relevant if cleaning up legacy source-regex test assertions upstream. |
| `B-39..B-49` (`f3f56c6`..`a02093d`): Opt-in WebGPU backend (`src/cartoon/paintwgpu.js`, `GPURenderBundle`, `wgpuFastTick`) | WebGL2-only in `ce040b2` | **Defer** | Unique unmerged feature; not worth the bundle and rebase cost for UniWeave's current 1-6 viewer counts (details below). |

### Why Opt-in WebGPU (`paintwgpu.js`) Is Deferred

- **UniWeave's live concurrency is 1-6 viewers**: Radial uses 2 split panes, Complex3D uses a 2x2 gallery (4 viewers), and Atlas hover cards pin at most a handful of floating 3D dialogs. At this scale, `ce040b2` WebGL2 already runs locked at `60 fps` with `0.0 ms` LoAF and `0.011-0.024 s` JS across `perf_bench.py` and `Complex3D`.
- **High integration & maintenance cost**: Porting 1,939 lines of WGSL + WebGPU backend cleanly onto `ce040b2` requires rebasing onto Wave-2's `96 B`/`48 B` packed vertex/edge formats and Session A's `voScratch` / `DirectGroup` popup isolation, increasing single-file embed bundle size while maintaining dual WebGL2 + WebGPU code paths (since WebGL2 remains required for non-WebGPU browsers).
- **Cross-API parity trade-off**: WebGPU produces `near-exact` rasterization (`~14.0%` pixel diff in `richardson`, `~5.05%` in `tube`, `~2.64%` in `3d`) relative to WebGL2 due to Vulkan vs ANGLE-EGL rasterization and line-edge differences, whereas `ce040b2` guarantees `0.0%` exact parity everywhere.

---

## When to Revisit & Higher-Leverage Next Steps

1. **When to revisit `paintwgpu.js`**: Re-evaluate porting Session B's `ViewportOverlay` + `GPURenderBundle` WebGPU path (rebased onto `ce040b2`'s `voScratch` isolation and packed buffers) only if a downstream feature introduces a live **`25-64+` simultaneously spinning 3D gallery** where WebGL2 main-thread draw submission becomes a measurable bottleneck.
2. **Higher-leverage startup wins already available in `ce040b2`**: UniWeave does not yet call the Blob-URL Worker pool or explicit GL prewarm APIs already bundled inside `ce040b2`. Wiring `py2Dmol.showAsync`, `py2Dmol.mountGridAsync`, `py2Dmol.framesFromTextAsync`, `py2Dmol.prewarmWorkers`, or calling `window.py2dmolCartoonGPU.prewarmVO()` in parallel with AFDB mmCIF network fetches delivers immediate parse/geometry offload without dual-backend WebGPU complexity.

---

## Reference Artifacts (Sibling `py2Dmol_bench` Repo)

All campaign benchmarks, prototypes, and raw telemetry for `exp/many-spin-session-b` live in `/mnt/ssd2/uniweave/py2Dmol_bench`:

- `campaigns/2026-12-05-many-spin/SYNTHESIS.md`
- `campaigns/2026-12-05-many-spin/session-b/SUMMARY.md`
- `campaigns/2026-12-05-many-spin/session-b/LAB_NOTEBOOK.md`
- `campaigns/2026-12-05-many-spin/session-b/experiments.jsonl`
- `campaigns/2026-12-05-many-spin/session-b/prototypes/mvp_b8_webgpu_complete.js`
