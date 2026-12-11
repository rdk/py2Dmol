# Surface Rendering Performance Analysis, Benchmarks & Lessons Learned

Recorded `2026-12-08` from systematic profiling and hillclimbing on `py2Dmol-uw` (`develop`, fork of `sokrypton/py2Dmol`, base `b130fd3`), with reproducible CPU (`tests/surface_bench.js`) and WebGL2 GPU (`tests/surface_gpu_bench.py`) parity harnesses.

> **Verification note**: All before/after timings and `PARITY OK` / `glErr === 0` assertions below were measured after final optimization edits (`2026-12-08 10:37-10:39` CET). Following the subsequent `paintgl_layers_*` modular split, `_finalizeSurfaceNetsMesh` preserves strict oriented closed 2-manifold topology (`openEdges === 0`, positive signed volume), and the bundle, CPU mesher/IDW, worker pool, camera, and WebGL2 browser suites all pass on the committed tree.

---

## 1. Where the Time Went

1. **CPU Meshing & IDW Projection (`src/surface/mesher.js`)**:
   - Fine Gaussian splats, coarse 3 A AO fields, and scattered-point scalar isosurfaces iterated over full `(2*rc + 1)^3` cuboids (`~48%` wasted corner checks outside the cutoff sphere) and recomputed 3D `Math.exp` on coarse AO and scalar fields instead of separable 1D axis factors (`ex * ey * ez`).
   - Surface Nets Pass 2 rescanned all `(nx-1)*(ny-1)*(nz-1)` cells instead of walking active straddling cells; `softProbe` allocated arrays and evaluated 27 trig calls per vertex.
   - Cold IDW projection (`projectPointsToSurface`) used `Map`-backed `buildSpatialHash` lookups (`~1.9M` `Map.get` calls on `1FBL`) and evaluated `Math.pow(d2 + eps, -0.5 * power)` for every cutoff candidate instead of only the final `maxK` nearest neighbors.
2. **WebGL2 Frame Pipeline (`src/cartoon/paintgl_layers*.js`, `paintgl.js`, `paintgl_layers_aux.js`)**:
   - Pass 2 depth peeling (`peelFbo`) cleared and rasterized every translucent surface, even though only `uSurfStyle == 2` (`fresnel`/`glass`/`mesh`) reads `uPeelDepthTex`.
   - Z-only pre-passes ran the full fragment uber-shader without `gl.CULL_FACE` on closed unclipped manifolds.
   - Opaque-only and wireframe-only scenes allocated an offscreen `sceneFbo`, ran MSAA resolve blits, and executed a full-screen present copy instead of drawing directly to the backbuffer (`fbo: null`). SwiftShader also allocated 4x MSAA offscreen FBOs despite software GL dropping backbuffer AA.
3. **Multi-Viewer Cold Load & Worker Pool (`src/parts/surface.js`, `src/io/worker_pool.js`)**:
   - Pages with many viewers showing the same structure (e.g., `examples/p2rank-visualization-examples.html` with `17` owners) rebuilt identical `1FBL` meshes independently (`18` worker dispatches, `15` GPU mesh entries).
   - Repeated IDW projection calls did not route to the idle worker holding that `cacheKey`'s cached spatial grid.

---

## 2. How to Run the Benchmarks & Parity Checks

### CPU Mesher & IDW (`tests/surface_bench.js`)

```bash
node tests/surface_bench.js --save-ref /tmp/py2dmol_surf_ref/cpu_ref.json
node tests/surface_bench.js --check-ref /tmp/py2dmol_surf_ref/cpu_ref.json
```

Asserts `vDrift <= 0.5%`, `centreDrift <= 2e-3 A`, `radiusDrift <= 2e-3 A`, `aoMeanMaxDrift <= 1.0/255`, `meanSurfDistA <= 2e-3 A`, `openEdges === 0`, `signedVolume > 0`, `ccwPct >= 99.5%`, IDW `nanMismatch === 0`, and IDW `maxDiff <= 1e-5`.

### WebGL2 GPU & Cold Load (`tests/surface_gpu_bench.py`)

```bash
python3 tests/surface_gpu_bench.py --save-ref /tmp/py2dmol_surf_ref/gpu_ref
python3 tests/surface_gpu_bench.py --check-ref /tmp/py2dmol_surf_ref/gpu_ref --no-hw
```

Runs 16 synchronized cases across SwiftShader (`800x600`, DPR=1, seeded `Math.random` paper grain for bit-exact pixel diffing) and RTX 4090 ANGLE ES 3.2 (`1600x1200`, DPR=2), plus cold load timing/stats on `examples/p2rank-visualization-examples.html`, asserting `gl.getError() === 0`.

---

## 3. Baseline vs Optimized Measurements

### CPU Meshing & IDW Projection (`1FBL`: 2,966 heavy atoms, 19,959 SAS points)

| Case | Baseline (med) | Optimized (med) | Speedup | Parity |
|---|---:|---:|---:|---|
| `1fbl_coarse` (`V=9213, T=18428`) | 47.17 ms | 22.06 ms | **2.14x** | `vDrift=0%`, `ao=0/255`, `surfDist=0.00001A`, `CCW=100%` |
| `1fbl_standard` (`V=15285, T=30576`) | 66.82 ms | 23.71 ms | **2.82x** | `vDrift=0%`, `ao=0/255`, `surfDist=0.00001A`, `CCW=100%` |
| `1fbl_detailed` (`V=26498, T=52992`) | 99.35 ms | 32.82 ms | **3.03x** | `vDrift=0%`, `ao=0/255`, `surfDist=0.00001A`, `CCW=100%` |
| `1fbl_sas_softprobe` (`V=19278, T=38552`) | 95.46 ms | 43.85 ms | **2.18x** | `vDrift=0%`, `ao=0/255`, `surfDist=0.00001A`, `CCW=100%` |
| `large12k_1chain_std` (`V=35122, T=70292`) | 134.83 ms | 67.12 ms | **2.01x** | `vDrift=0%`, `ao=0/255`, `surfDist=0.00001A`, `CCW=100%` |
| `large12k_4chain_std` (`V=61140, T=122304`) | 181.64 ms | 95.09 ms | **1.91x** | `vDrift=0%`, `ao=0/255`, `surfDist=0.00001A`, `CCW=100%` |
| `isosurface_1fbl_sas` (`V=975, T=1920`) | 21.77 ms | 13.88 ms | **1.57x** | `vDrift=0%`, `ao=0/255`, `surfDist=0A`, `CCW=100%` |
| `idw_cold_1fbl` (`15285` verts) | 108.79 ms | 15.29 ms | **7.12x** | `maxDiff=5.96e-8`, `meanDiff=1.73e-9`, `nanMismatch=0` |
| `idw_warm_1fbl` | 0.48 ms | 0.38 ms | **1.26x** | `maxDiff=5.96e-8`, `meanDiff=1.74e-9`, `nanMismatch=0` |

### WebGL2 GPU & Multi-Viewer Cold Load

| Case / Backend | Baseline | Optimized | Draws / Blits & Parity |
|---|---:|---:|---|
| SwiftShader `8_surf_only_opaque_std` | 14.30 ms | 8.90 ms (**1.61x**, 112.7 fps) | `1/0 -> 1/0`; `meanAbsDiff=0.0005` |
| SwiftShader `9_surf_only_fresnel_std` | 40.20 ms | 18.60 ms (**2.16x**, 53.8 fps) | `3/1 -> 3/1`; `meanAbsDiff=0.0015` |
| SwiftShader `2_surf_shaded_trans_std` | 141.50 ms | 120.00 ms (**1.18x**) | `3/3 -> 2/1` (`tris 183k -> 122k`) |
| SwiftShader `4_surf_silhouette_trans_std` | 146.50 ms | 118.60 ms (**1.24x**) | `3/3 -> 2/1` |
| SwiftShader `10_surf_shaded_trans_det` | 154.30 ms | 130.70 ms (**1.18x**) | `3/3 -> 2/1` (`tris 318k -> 212k`) |
| SwiftShader `12_multi_2surf_fresnel_shaded` | 178.00 ms | 128.00 ms (**1.39x**) | `6/4 -> 5/2`; `meanAbsDiff=0.3775` |
| SwiftShader `14_surf_planar_clip_cap` | 139.10 ms | 153.40 ms | `2/2 -> 2/0`; `meanAbsDiff=0.0523`, cap `(199, 57, 57, 255)` |
| SwiftShader `15_stress_det_fresnel_cloud19k` | 389.20 ms | 313.00 ms (**1.24x**) | `3/3 -> 3/1` |
| RTX 4090 (`1600x1200`, DPR=2) standard/det/clip | 0.30 - 0.50 ms | 0.20 - 0.50 ms (`1,887 - 3,947 fps`) | 4x MSAA preserved on HW |
| RTX 4090 `15_stress_det_fresnel_cloud19k` | 0.90 ms | 0.90 ms (`1,016.9 fps`) | `3/3` |
| `p2rank-examples` cold load (RTX 4090) | 1,659.7 ms | 731.8 ms (**2.27x**) | `workers.dispatched`: `18 -> 9`, `meshLru`: `15 -> 6` |
| `p2rank-examples` cold load (SwiftShader) | 8,064.9 ms | 6,332.5 ms (**1.27x**) | `workers.dispatched`: `18 -> 9`, `meshLru`: `15 -> 6` |

---

## 6. Key Lessons Learned

1. **Separable 1D Gaussians + spherical X-span bounds** replace both cuboid LUT indexing and inner 3D `Math.exp` calls across fine, coarse AO, and scattered scalar fields (`1.57x-3.03x` faster, `0/255` AO drift).
2. **Preserve oriented 2-manifold winding in `_finalizeSurfaceNetsMesh` (do not flip individual triangles against gradient normals)**: `_extractSurfaceNetsPass` emits strictly closed oriented quads (`openEdges === 0`, positive signed volume). Flipping individual pinched-saddle micro-slivers (`< 0.004%` of surface area) to force `100%` per-triangle gradient agreement creates oriented half-edge tears (`openEdges = 10` on `1fbl_standard`, `4` on the `16x16x16` saddle test) that fail manifold invariants and break stencil planar clip caps. Verify `openEdges === 0`, `signedVolume > 0`, and `ccwPct >= 99.5%` instead.
3. **CSR flat spatial grids + distance-sorted AABB shells + final-`k` weighting** eliminate ~1.9M `Map` lookups in cold IDW (`7.12x` speedup at `5.96e-8` maxDiff).
4. **Same-realm V8 benchmark loading (`new Function`)** avoids cross-realm `vm.createContext` `TypedArray` deopts, and IDW parity tests should reuse saved reference vertex coordinates so sub-`1e-5 A` rounding does not flip cutoff membership.
5. **Depth-only `progSurfZ`/`progSurfPeel` shaders must stay disabled whenever fragments can discard** (`usePalAlpha || hasScalarAlpha`, including low `scalarOpacity.min <= 0.004`), and Pass 2 `peelFbo` can only be skipped when `uSurfStyle !== 2`.
6. **Gate `st.scalarOpacity` translucency on `effectiveColorMode === 'scalar'`** inside `_classifySurface`; inherited `scalarOpacity` on subsequent `residue`-colored surfaces otherwise suppresses opaque planar cutaway caps.
7. **Direct-to-backbuffer opaque rendering (`fbo: null`)** requires guarding `drawTube`'s `useG` path when `layerZPad` is active and propagating `_vpOrgX`/`_vpOrgY` to all clip/frame uniform binders.
8. **Deterministic paper-grain PRNG for Playwright GPU parity**: `paintgl.js` builds its `128x128` pencil grain texture with `Math.random()`; seeding `Math.random()` via `page.add_init_script` turns noisy `~5%` frame deltas into bit-exact `diffMean = 0.0` verification.
9. **Cross-viewer `SHARED_SURFACE_CACHE` + `SHARED_INFLIGHT`** deduplication must pass `cancelKey: null` to shared worker tasks (so viewer cancellation cannot abort sibling awaiters), and `_coordsStamp`, the frame half of the shared key, must cover everything the mesher reads: the trace and kept heavy atoms rounded to 0.01 A, every character of residue types, residue names and chains, and the side-chain table (`pos`, `frameOf`, `onBackbone`, `names`, and `coef` by its bits). It used to hash the first and last character of types and chains and neither the side-chain table nor the names, so a repacked chain, a point mutant, a side-chain-only trajectory step and a full chain after a C-alpha payload were served a mesh built for other atoms (7,902 vertices where the frame's own build has 8,300). Its memo is a `WeakMap` keyed by the stored coordinate array and checked against every other array the stamp read, because `_resolvedFrame` returns a new frame object on every call and a memo kept on the frame was never found; the surface sync hands the frame it stamped to `setSurface`. A new trajectory step computes the stamp once, a second pass computes none, and `window.__surfaceStamps` counts the computations (`tests/surface_mesher.js` sections 11 and 12). A `SHARED_INFLIGHT` entry is stored as soon as its build is dispatched and removed by a settle handler attached after that: a build with no worker to hand it to never awaits, so a `finally` inside the build ran before the entry existed, and each such build left its entry, holding the finished mesh, for the life of the page (120 builds, 120 entries, 26 MB; section 13).
10. **Pin stateful worker tasks (`knownProjectionWorker`)** with `{ preferredSlot, onSlot }` so warm IDW re-projections hit cached spatial structures, falling back cleanly if busy or evicted.
11. **Gate offscreen MSAA on `!isSoftwareGL() && ctxAttrs.antialias !== false`** so SwiftShader skips software multisample resolves while hardware GPUs retain 4x MSAA.
