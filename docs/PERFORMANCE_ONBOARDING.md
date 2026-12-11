# Performance Verification, Regression Guarding & Autoresearch Onboarding

This guide helps human contributors, coding agents, and autonomous optimization loops verify correctness, visual parity, and frame-time stability in **`py2Dmol-uw`** (`develop`).

> **Core rule**: Speed improvements only count when geometry, visual quality, WebGL error cleanliness, and neighboring workloads hold steady. Always rebuild bundles after editing `src/` (`python3 tools/bundle.py build`) before running any browser test or benchmark.

---

## 1. Why Performance Regression Checking Matters Here

A single change in `src/` ships into five bundles (`notebook`, `web`, `embed`, `embed.cpu`, `full`) and runs across three very different host regimes that share global state and a single WebGL2 context:

1. **Single-viewer mode**: Python/Colab notebooks and standalone embeds (`index.html`, `embed.html`).
2. **Multi-viewer showcase pages**: `examples/*.html` pages with 2-up / 3-up synchronized viewports (`gpuDirectGroup`) sharing the page with 10+ `scratch`-mode viewers and lazy recipe thumbnails (`MAX_FBO_BUCKETS = 4`).
3. **Dense web applications**: hosts such as `uniweave-web` mixing floating `gpuDirectMode: 'scratch'` hover cards with docked split `directGroup` panels and hover highlight updates.

### Common Failure Modes to Watch For

- **Stale bundles**: The committed `py2Dmol/resources/bundles/*.min.js` are release artefacts and may be older than `src/` (decision Q2). `./tools/check.sh` tests bundles it builds from the sources, but anything else that loads them (a single test, `examples/*.html`, a benchmark) measures old code unless it runs through `tools/staged.sh` or after a local `python3 tools/bundle.py build`, whose output you do not commit.
- **Shared-GL context hijacking**: Leaving default `gpuDirectMode: 'auto'` on dozens of single/mini viewers triggers `prewarmVO()` (`viewportOverlayShown`), stealing shared presentation from explicit `gpuDirectGroup` containers or causing `appResizes > 0`.
- **Sync drag starvation or missing motion tier**: Trailing `setTimeout` debouncing on `onCameraChange` starves peer panes until `mouseup`, while omitting `noteMotion(160)` on synced `setCamera` calls forces full-resolution AO/shading passes on peers on every drag tick.
- **Per-frame CPU/GPU leaks**: Triggering `faceBuildsDelta > 0` or `gl.bufferData > 0` during camera motion or hover sweeps (`stateTex` RG8 regression), breaking 2-manifold topology (`openEdges > 0`), skipping alpha-discard checks in depth-only surface prepasses, or leaving `schedulerRafTicks > 0` at idle.

---

## 2. Day-to-Day Verification & Benchmark Ladder

Pick the tier that covers your edits via [`tools/bench.sh`](../tools/bench.sh) or [`tools/check.sh`](../tools/check.sh), and always run `./tools/check.sh` before committing.

| Tier / Scenario | Measured runtime | What to run |
| --- | --- | --- |
| Quick smoke benchmark (~6 s) | ~6 s | `./tools/bench.sh smoke` (CPU surface parity/timing vs [`tests/baselines/surface_cpu_baseline.json`](../tests/baselines/surface_cpu_baseline.json) + 4 hot WebGL2 scenarios) |
| **Ultra-quick full gate (< 20 s)** | **~15 s** | `./tools/bench.sh quick` (`./tools/check.sh --fast` + CPU surface parity + all 11 WebGL2 scenarios vs `--compare latest --max-regression-pct 15`) |
| Pre-commit correctness & showcase CI gate | ~2.5 s fast / ~68 s full | `./tools/check.sh --fast` (Node/bundles/hygiene) or `./tools/check.sh` (adds `layers_browser.py` + `showcase_sync_browser.py`) |
| Full pre-vendor / hot-path gate | ~1-2 min | `./tools/bench.sh full` (full CI + `showcase_sync_browser.py --hw` + 16-case `surface_gpu_bench.py` + 11 scenarios + 7-mode parity + `N=1,4,9` scaling) |
| **Statistical release suite (cold cache, N repeats)** | configurable (`~3-5 min` at N=5) | `./tools/bench.sh release --repeats 5` (`bench_release.py`: fresh subprocesses & temp Chromium profiles per repeat, `p50`, `mean +/- 95% CI`, `CV%`, cross-repeat GPU determinism) |

### Individual Tools & Commands

- Run one test on bundles built from your `src/`: `tools/staged.sh python3 tests/<test>.py`. To benchmark, rebuild in place with `python3 tools/bundle.py build && python3 tools/bundle.py check` and leave the rebuilt bundles out of your commit: only a release commit carries them.
- Hardware GPU showcase sync test: `python3 tests/showcase_sync_browser.py --gpu auto` (or `--gpu metal|egl|vulkan|swiftshader`; `--hw` maps to `--gpu auto`)
- Committed CPU surface baseline check/update: `node tests/surface_bench.js --check-ref tests/baselines/surface_cpu_baseline.json --max-regression-pct 15` (auto-skips the timing guard on mismatched CPU hosts while still enforcing geometry/IDW parity; pass `--strict-host` to force, or refresh intentionally via `node tests/surface_bench.js --save-summary tests/baselines/surface_cpu_baseline.json`)
- WebGL2 surface parity + timing gate: `/mnt/ssd2/uniweave/uniweave-web/.venv/bin/python tests/surface_gpu_bench.py --save-ref <dir>` and `--check-ref <dir> --max-regression-pct 15` (`--no-hw` for software-only hosts; `--no-sw` for HW-only surface timings)
- Standardized 11-scenario suite (includes `surface_lifecycle_churn` and `--compare latest`):
  `/mnt/ssd2/uniweave/uniweave-web/.venv/bin/python ../py2Dmol_bench/bench_suite.py --versions worktree --gpu auto --parity-baseline 2328361 --compare latest --max-regression-pct 15 --assert-invariants`
- Multi-repeat cold-cache release report comparison (pass `--cooldown-sec 5..15` on fanless laptops and `--sw-surfaces {auto,all,skip}`):
  `/mnt/ssd2/uniweave/uniweave-web/.venv/bin/python ../py2Dmol_bench/bench_release.py --repeats 5 --compare ../py2Dmol_bench/results/<prev_release>.json --max-regression-pct 15`
- Low-level GPU pass timer profiling: `python3 tests/gpu_bench.py <structure.cif>` (`EXT_disjoint_timer_query_webgl2`)

```bash
# Quick sub-30s end-to-end check during development
./tools/bench.sh quick

# Before bigger releases or vendoring into uniweave-web
./tools/bench.sh release --repeats 5

# Record a clean committed HEAD baseline into ../py2Dmol_bench/history/
/mnt/ssd2/uniweave/uniweave-web/.venv/bin/python ../py2Dmol_bench/bench_suite.py \
  --versions HEAD --gpu auto --assert-invariants --record
```

---

## 3. Non-Negotiable Performance & Visual-Quality Invariants

Optimization work or refactoring must preserve all invariant checks enforced by `tools/check.sh` and `py2Dmol_bench`:

1. **Cartoon 7-Mode Pixel Parity (`bench_suite.py` `parity_and_cache`)**:
   - `0.0000%` pixel difference (`<= 2` per-channel RGBA tolerance) across `richardson`, `ribbon`, `tube`, `3d`, `ss`, `override`, and `opacity` vs baseline.
2. **Surface CPU Geometry & IDW Parity (`tests/surface_bench.js`)**:
   - Oriented closed 2-manifold invariants: `openEdges === 0`, `signedVolume > 0`, `ccwPct >= 99.5%`.
   - Shape & AO bounds: `vDriftPct <= 0.5%`, `centreDrift <= 2e-3` A, `radiusDrift <= 2e-3` A, `aoMeanMaxDrift <= 1.0/255`, `meanSurfDistA <= 2e-3` A.
   - IDW scalar projection: `lenDiff === 0`, `nanMismatch === 0`, `maxDiff <= 1e-5`, `meanDiff <= 1e-6`.
3. **Surface GPU Parity & Clean GL (`tests/surface_gpu_bench.py`, `tests/layers_browser.py`)**:
   - `glErr === 0`, `meanAbsDiff <= 2.5`, `pctDiffGt12 <= 1.5%` (using deterministic seeded `Math.random` paper grain).
4. **Shader & Typography Hygiene (`tests/bundles.js`, `tools/check.sh`)**:
   - `0` comments inside GLSL shader template strings.
   - `0` `U+2014` em-dashes and `0` `cursor: help` declarations.
5. **Shared-GL, Cache & Idle Hygiene (`py2Dmol_bench/lib/ledger.py` `evaluate_invariants`)**:
   - Steady spin, hover sweep (`path == 'stateTex'`), `split_2x_direct_group`, `mixed_4x_scratch_deck`, and `synced_3up_surface_drag` must emit `0` `occAllocs`, `0` `appResizes`, `0` `projectCalls`, `0` `faceBuildsDelta`, and `0` `gl.bufferData` uploads.
   - Shadowed/motion rendering skips expensive passes while moving (`aoSkipsMotion >= 1`) AND restores full quality once motion stops (`aoSettlePasses >= 1`).
   - Idle `1.5s` check (`idle_raf_hygiene`): `schedulerRafTicks === 0`, `glCallsTotal === 0`.
   - 24-cycle cartoon churn (`lifecycle_churn_24`) and 12-cycle Fresnel+pointcloud surface churn (`surface_lifecycle_churn`): `schedulerRegisteredAfter === 0`, `cacheEntriesAfterLastDispose === 0`, `layerOwnerCountAfter === 0`, `layerFboCountAfter === 0`, `layerCloudCountAfter === 0`, `layerPalCountAfter === 0`, `layerMeshLruAfter === 0`.
6. **Multi-View Sync & Preload UX (`tests/showcase_sync_browser.py`, `synced_3up_surface_drag`)**:
   - Shared `gpuDirectGroup` active (`groupShown === true`, `viewportOverlayShown === false`).
   - High-rate drags coalesce via leading-edge `requestAnimationFrame` (`during.A < dispatchedMoves`), drive all peer panes during drag (`during.A/B/C > 0`), engage motion tier across peers (`motion === during`), converge cleanly after `mouseup` (`rotDiffMax < 1e-4`), and leave coexisting `scratch` viewers non-blank.
   - Showcase pages preload expected bundled feature packs (0 remaining `Fetch (` buttons in `examples/p2rank-visualization-examples.html`).

---

## 4. Guide for Agents & Autoresearch Optimization Loops

Autonomous optimization loops can deliver huge speedups (for example, `7.1x` cold IDW speedup and `> 50x` multi-viewer speedups recorded in [SURFACE_PERFORMANCE.md](SURFACE_PERFORMANCE.md) and [`py2Dmol_bench/history/REPORT.md`](../../py2Dmol_bench/history/REPORT.md)), or they can quietly game a single metric while degrading correctness elsewhere. Follow these five operational rules.

### Rule 1: Lock Baseline & Provenance Before Touching Code

- Always record clean pre-edit references (`--save-ref` for CPU/GPU surface benches and `--record` / baseline JSON in `py2Dmol_bench`) before changing a line of `src/`.
- Never compare numbers across mismatched conditions:
  - Always run `python3 tools/bundle.py build` before benchmarking bundles (`raw` vs `min` or stale bundle comparisons are invalid).
  - Never compare runs across different GPU backends (`egl`, `vulkan`, `swiftshader`), DPR values (`1.0` vs `2.0`), or scenario subsets (`fast` vs `full`).
- Keep raw benchmark dumps and experiment logs out of tracked `py2Dmol-uw` git trees (write references and logs to ignored `results/` directories or scratch storage).

### Rule 2: Guard Orthogonal Workloads (Prevent Whack-a-Mole Regressions)

Do not optimize only for your target micro-benchmark. Check the coupled systems listed below whenever running an autoresearch loop:

| Target area you optimize | Orthogonal workloads & failure modes you MUST keep green |
| --- | --- |
| Spin / frame shader speed | `cold_load_small`, `cold_load_large`, `aoSettlePasses >= 1`, 7-mode pixel parity, `idle_raf_hygiene` |
| CPU meshing (`mesher.js`) | `openEdges === 0`, `signedVolume > 0`, `ccwPct >= 99.5%`, surface clip-cap correctness in `layers_browser.py`, multi-viewer cold load |
| Surface GPU passes (`paintgl*.js`) | `uSurfStyle == 2` Fresnel `peelFbo`, alpha-discard `Z`-pass disabling (`usePalAlpha`, low `scalarOpacity.min`), opaque planar clip caps, `4x` HW MSAA |
| Multi-viewer `directGroup` / `scratch` | Coexisting `scratch` card pixel content, `appResizes === 0`, `split_2x_direct_group`, `mixed_4x_scratch_deck`, `synced_3up_surface_drag` |
| Worker pool & caching (`worker_pool.js`, `surface.js`) | `SHARED_SURFACE_CACHE` `cancelKey: null` safety, `_coordsStamp` completeness (`heavyAtoms`, `chains`, `position_types`, `position_names`, and the side-chain table `pos`/`frameOf`/`onBackbone`/`names`/`coef`), one stamp per new trajectory step and none on a second pass (`window.__surfaceStamps`), `SHARED_INFLIGHT` empty once builds settle (with Workers, without them, and with `blob:` workers refused), `knownProjectionWorker` fallback when busy, `lifecycle_churn_24` leak check |
| Input coalescing & `syncCameras` | Both HW Vulkan/EGL (DPR=2) AND SwiftShader (DPR=1) synced drag lockstep (`during.{A,B,C} > 0`, `rotDiffMax < 1e-4`), zero idle loop/rAF churn |

Reject any candidate that fails `--assert-invariants` or exceeds `--max-regression-pct` (default `15%`) on **any** guarded scenario, unless a documented trade-off is explicitly approved.

### Rule 3: Never Cheat by Silently Reducing Visual Quality

Reducing visual fidelity to hit a frame-time target is a **bug**, not an optimization, unless the user explicitly requested an opt-in quality preset (`preset: 'coarse'`) or documented interaction-only degradation.

- **Disallowed silent shortcuts**:
  - Increasing resting voxel spacing or weakening resting AO (`aoMeanMaxDrift > 1.0/255`) while keeping default quality names (`standard`, `detailed`).
  - Disabling hardware MSAA globally instead of gating MSAA only on `!isSoftwareGL()`.
  - Skipping `peelFbo` when `uSurfStyle === 2` (`fresnel`/`glass`), or using depth-only Z shaders when fragments can `discard`.
  - Flipping pinched-saddle triangle normals in `_finalizeSurfaceNetsMesh` (creates manifold tears `openEdges > 0`) or changing paper-grain noise/gamma.
  - Hiding frame cost during drag behind a trailing `setTimeout` debounce that leaves synced peer canvases frozen until mouse release.
- **Allowed and encouraged techniques**:
  - Exact algorithmic equivalence (`0.0000%` / `maxDiff <= 1e-5` parity): separable 1D Gaussian splats, CSR flat spatial grids, AABB early-outs, state-texture updates (`stateTex`), FBO bucket sharing, cross-viewer mesh dedup, direct-to-backbuffer opaque rendering.
  - **Interaction-only coarse tier** (`isDragging`, `isZooming`, `noteMotion(160)`): skipping expensive ambient-occlusion/settle passes *only while actively moving*, paired with guaranteed post-motion settle (`aoSettlePasses >= 1`) back to full quality.
- **Screenshot sanity**: When touching shaders, compositing, borders, themes, or example HTML layouts, visually inspect real rendered PNGs in both **Light** and **Dark** themes (check corners, borders, background clear, and scratch vs directGroup panes).

### Rule 4: Avoid Common Benchmark & Measurement Traps

1. **Measure real GPU completion, not just JS submit time**: `renderer.render()` queues WebGL commands and returns early. Use rAF-to-rAF intervals (`bench_suite.py` / `surface_gpu_bench.py`) or `EXT_disjoint_timer_query_webgl2` (`tests/gpu_bench.py`) on real GPU hardware rather than wrapping synchronous JS draw calls with `performance.now()`.
2. **Respect backend vertex vs fragment balance**: SwiftShader (CPU LLVM rasterizer) is fill-rate and CPU-draw bound, while RTX/Apple Silicon GPUs are often synchronization or JS-churn bound. Always validate hot render changes on hardware `--gpu egl` or `--gpu vulkan` (`DPR=2`) as well as SwiftShader (`DPR=1`).
3. **Eliminate host interference & GC/VM skew**: Run GPU benchmarks one at a time (never in parallel with another Chrome/GPU job), reuse V8 same-realm compilation (`new Function` instead of `vm.createContext` for `TypedArray` benchmarks like `surface_bench.js`), use medians over multiple iterations, and apply noise floors (`> 0.5ms` CPU / `> 1.0ms` GPU) alongside percentage regression gates.
4. **Watch out for asynchronous trailing frames**: After a drag test finishes (`mouseup`), always wait for post-drag settle timers **plus** two `requestAnimationFrame` ticks (`await raf(); await raf();`) before checking final synced camera equality (`rotDiffMax`).

### Rule 5: Recommended Autoresearch Iteration Protocol

1. **Define target + guardrails**: State the target metric, target backend (`CPU`, `SwiftShader`, `EGL/Vulkan`), and confirm upfront whether **any** visual-quality change is permitted (default: **strict parity only**).
2. **Capture baseline**: Save clean CPU/GPU refs and record current `HEAD` via `bench_suite.py --record`.
3. **Iterate with one hypothesis per commit**: Edit `src/` -> rebuild locally (`python3 tools/bundle.py build`, not committed) -> run fast targeted check + `--max-regression-pct 15` parity check -> **keep** only if target improves beyond noise AND parity + invariants pass; otherwise `git checkout -- .` immediately.
4. **Promote through full cross-scenario gate**: Run `./tools/check.sh`, `tests/showcase_sync_browser.py --hw`, full `bench_suite.py --versions worktree --parity-baseline 2328361 --compare <baseline_sha> --max-regression-pct 15 --assert-invariants`, and inspect light/dark PNG renders before keeping.
5. **Document findings**: Summarize kept optimizations, failed/reverted ideas, exact before/after environment specs, and lessons learned (see [SURFACE_PERFORMANCE.md](SURFACE_PERFORMANCE.md) for the house template).

---

## 5. Further Reading & Reference Map

- Repo rules & command cadence: [`AGENTS.md`](../AGENTS.md)
- Module ownership & bundle targets: [`CLAUDE.md`](../CLAUDE.md)
- Showcase HTML design & shared-GL contract: [`.agents/rules/showcase-examples.md`](../.agents/rules/showcase-examples.md)
- Surface performance engineering write-up: [`docs/SURFACE_PERFORMANCE.md`](SURFACE_PERFORMANCE.md)
- GPU lifecycle & frame stability notes: [`docs/GPU_LIFECYCLE.md`](GPU_LIFECYCLE.md), [`docs/FRAME_STABILITY.md`](FRAME_STABILITY.md)
- Unified local gate script: [`tools/check.sh`](../tools/check.sh)
- Standardized cross-version benchmark harness & campaign archives: `../py2Dmol_bench/README.md`, `../py2Dmol_bench/history/REPORT.md`, `../py2Dmol_bench/campaigns/README.md`
