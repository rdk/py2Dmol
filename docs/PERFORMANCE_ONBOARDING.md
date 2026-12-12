# Performance Verification, Regression Guarding & Unified Q5 Protocol

This guide defines the single authoritative correctness, visual-parity, and performance-gating protocol for **`py2Dmol-uw`** (`develop`) and `py2Dmol_bench`.

> **Protocol unification & superseded rules**: The three earlier drafts (refactoring plan v1's threshold-free confidence bound, the old `docs/PERFORMANCE_ONBOARDING.md` 15% single-run / 0.5 ms ledger floor rule, and the 9 December optimization-handout 2-repeat / 5-repeat rule) are **superseded**. All changes now follow the **Q5 / V6 Protocol** documented here.

> **Core Q2 rule (source-only commits)**: Ordinary commits in `py2Dmol-uw` carry source changes (`src/`, `py2Dmol/*.py`) and never mutate `py2Dmol/resources/bundles/` or `web/py2Dmol*.js`. Always run `./tools/staged.sh ...` or `--build-from-source auto` (never read stale release bundles) when benchmarking a branch or worktree.

---

## 1. Why Performance Regression Checking Matters Here

A single change in `src/` compiles into five bundles (`notebook`, `web`, `embed`, `embed.cpu`, `full`) and runs across single-viewer notebooks, multi-viewer showcase pages (`gpuDirectGroup` + `scratch`), and dense host apps like `uniweave-web`.

### Common Failure Modes to Watch For

- **Stale release bundles**: Committed `py2Dmol/resources/bundles/*.min.js` are frozen release artifacts. Passing `--build-from-source never` on a source-only commit measures old code; `./tools/check.sh`, `./tools/staged.sh`, and `bench_paired.py` build isolated temporary bundles from `src/` automatically.
- **Hidden work-per-tick regressions on fixed-refresh GPUs**: On a 60 Hz display (`lab`), `rafP95` stays pinned at `16.7 ms` until work per tick blows past the frame budget (`PF1`). Always measure JS `workMsPerTick` / `workMsPerStep` and `EXT_disjoint_timer_query_webgl2` GPU frame time, never refresh-pinned rAF intervals alone.
- **Shared-GL context hijacking**: Default `gpuDirectMode: 'auto'` on small viewers must not trigger `prewarmVO()` or steal presentation (`appResizes > 0`).
- **Per-frame CPU/GPU churn**: Camera motion and hover sweeps must emit zero `faceBuildsDelta`, zero `gl.bufferData`, zero `occAllocs`, and zero idle `schedulerRafTicks`.

---

## 2. The Unified Q5 Verification Ladder

Pick the tier matching your stage of work via [`tools/bench.sh`](../tools/bench.sh) or [`tools/check.sh`](../tools/check.sh):

| Stage / Tier | Command | What it enforces |
| --- | --- | --- |
| Fast CI check | `./tools/check.sh` | Node suite, packaging, wheel build, browser smoke/layers/showcase on fresh staged bundles |
| Quick smoke screen | `./tools/bench.sh smoke` | CPU surface geometry/IDW parity + 4 hot WebGL2 scenarios & invariants |
| Local dev gate | `./tools/bench.sh quick` | `./tools/check.sh --fast`, CPU surfaces, full WebGL2 suite + exact counters + invariants |
| Full local + surface gate | `./tools/bench.sh full` | `./tools/check.sh`, HW showcase sync, 16-case `surface_gpu_bench.py --strict-pixels`, suite, scaling |
| **Pre-vendor Q5 paired gate** | **`./tools/bench.sh paired --parent <ref> --record-drift`** | **20 alternating AB/BA fresh-process pairs on `lab`, cold shader-cache cold loads, exact counters + SwiftShader 0-diff pixels, drift ledger** |

---

## 3. Non-Negotiable Acceptance Gates (Every Change)

### Gate 1: Exact Deterministic Counters (`lib/counters.py`)
Every touched scenario is compared against the parent for:
- `faceBuildsDelta`
- WebGL buffer uploads: `bufferData`, `bufferDataBytes`, `bufferSubData`, `bufferSubDataBytes`
- Worker pool traffic: `workerDispatches`, `workerCompleted`, `workerFallbacks`, `workerSentBytes`, `workerReceivedBytes`, `workerTransferredBytes`

Any difference fails unless explicitly declared **before** the run via `--declared-counters <json>` with a non-empty `reason` per scenario and counter (`{ "scenarios": { "<name>": { "<counter>": { "expected" | "delta": <int>, "reason": "..." } } } }`).

### Gate 2: Exact Pixel Determinism (`tolerance = 0` on SwiftShader)
- `paperTile(renderer)` in `src/cartoon/geom.js` uses its own seeded LCG (`0x12345678`) isolated from global `Math.random()` so pixel output is independent of viewer mount order (`0` vs `3` dummy pre-mounts produce `0` differing pixels).
- `bench_suite.py` never skips SwiftShader parity and checks 7 cartoon modes (`richardson`, `ribbon`, `tube`, `3d`, `ss`, `override`, `opacity`) after explicit viewer settle (`__waitSettled`) with `--pixel-tolerance 0` (`diff_px === 0` required).
- `tests/surface_gpu_bench.py --strict-pixels` enforces exact `0` pixel diff across all 16 surface cases on SwiftShader and checks hardware reference images (`--save-hw-ref` / `--check-hw-ref`) at measured self-tolerance (`0` when shader cache mode matches on RTX 4090).

### Gate 3: Paired Timing Before Vendoring (`bench_paired.py`)
Whenever `py2Dmol-uw` changes are prepared for vendoring into `uniweave-web` (or when gating a performance-sensitive packet):
1. **Locked environment**: Pinned `playwright==1.66.0` (Chromium `160.0.8195.19`), single-job `.bench_gpu.lock`, pre-run load guard (`--max-load 4.0`), continuous `/proc/stat` + load + `nvidia-smi` sampling (`SystemLoadMonitor`), plus recorded GPU driver, refresh rate, and power state.
2. **AB / BA fresh-process pairing**: Alternate `parent` and `candidate` in isolated processes across `20` initial pairs on `lab` (`--gpu egl --dpr 2`), keeping all raw samples.
3. **Cold shader cache for cold loads**: Run `cold_load_small` and `cold_load_large` in **separate fresh browser processes** with `--disable-gpu-shader-disk-cache` and `__GL_SHADER_DISK_CACHE=0` (this is Q5's gated cold load). Report warm `cold_load_*` runs beside them.
4. **Failure rule & adaptive escalation (no 0.5 ms floor)**:
   - Fail (`exit 1`) if median paired slowdown `>= +20.0%` on any gated work-per-tick, work-per-step, cold-load, parse (`--suite parse`), or extended GPU/first-frame (`--suite extended`) scenario.
   - Report bootstrap 90% CIs (`n_boot = 5000`). If `median < +20.0%` while `ci90_hi >= +20.0%`, automatically add `+20` pairs (up to `40`) before deciding pass/fail.
5. **Dual cold-load reporting for P2Rank**: Record both the isolated fresh-browser cold load (~795 ms warm cache / ~1042 ms disabled shader cache at `c765586`) and same-browser post-surface cold load (~905-940 ms at `c765586`), noting which timer boundary each measures.

### Gate 4: Cumulative Drift Budget (`history/drift_ledger.json`, Proposed)
Every pre-vendor paired gate appends its summary medians (`--record-drift`) against **both**:
1. The **frozen post-Wave-H / Batch-2 reference**, and
2. The **`8a76624` campaign baseline**.

**Proposed Step 9 Cumulative Drift Budget** *(subject to owner sign-off with V6)*:
- **Per-workstream undeclared drift vs frozen post-Wave-H reference**: `<= +10.0%` median slowdown on any gated scenario.
- **Total cumulative undeclared drift vs `8a76624` across the full refactor**: `<= +15.0%` median slowdown on any gated scenario.
- **Declared intended costs** (e.g., correctness guards or new required passes with `--declared-counters` and commit justification) are tracked separately in `drift_ledger.json` under `declared_overrides` and audited explicitly rather than silently folded into baseline noise.

---

## 4. Non-Negotiable Code & Visual Invariants

1. **Surface CPU geometry & IDW (`tests/surface_bench.js`)**: `openEdges === 0`, `signedVolume > 0`, `ccwPct >= 99.5%`, `vDriftPct <= 0.5%`, `meanSurfDistA <= 2e-3` A, `lenDiff === 0`, `nanMismatch === 0`, `maxDiff <= 1e-5`.
2. **Surface GPU (`tests/surface_gpu_bench.py`, `tests/layers_browser.py`)**: `glErr === 0`, `meanAbsDiff <= 2.5`, `pctDiffGt12 <= 1.5%`, and `0` pixel diff under `--strict-pixels` on SwiftShader.
3. **Shader & typography hygiene (`tests/bundles.js`)**: `0` comments inside GLSL shader templates, `0` `U+2014` em-dashes, `0` `cursor: help` rules.
4. **Shared-GL & idle hygiene (`evaluate_invariants`)**: zero `occAllocs`, `appResizes`, `projectCalls`, `faceBuildsDelta`, or `gl.bufferData` during steady spin / hover / split / deck / sync drag; `aoSkipsMotion >= 1` and `aoSettlePasses >= 1`; `idle_raf_hygiene` has `0` rAF ticks and `0` GL calls; churn tests leave zero live scheduler/cache/layer owners.

---

## 5. References

- Repo rules & command cadence: [`AGENTS.md`](../AGENTS.md)
- Showcase HTML & shared-GL contract: [`.agents/rules/showcase-examples.md`](../.agents/rules/showcase-examples.md)
- Surface performance engineering write-up: [`SURFACE_PERFORMANCE.md`](SURFACE_PERFORMANCE.md)
- Unified check gate: [`tools/check.sh`](../tools/check.sh)
- Benchmark suite & drift ledger: `../py2Dmol_bench/bench_paired.py`, `../py2Dmol_bench/bench_suite.py`, `../py2Dmol_bench/history/drift_ledger.json`
