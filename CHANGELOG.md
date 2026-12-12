# Changelog

## Unreleased (py2Dmol-uw)

### New

- **TypeScript host contract in `types/py2dmol.embed.d.ts`.** Ships supported declarations (wired via `package.json` `"types"`) for `show`, `showAsync`, `mountGridAsync`, `syncCameras`, `setClipSlab`, `setClipFade`, `getCamera`, `setCamera`, `exportCameraJSON`, `importCameraJSON`, `batch`, `dispose`, optional `signal?: AbortSignal`, and the exact clip tuple `clip: [number | null, number | null, number] | null`.
- **`AbortSignal` support and `SurfaceMeshCache` telemetry (`A2`, `A3`).** `showAsync()`, `mountGridAsync()`, and `framesFromTextAsync()` accept `{ signal?: AbortSignal }` and immediately terminate superseded/aborted worker parses (`worker_pool.js` PF18); `window.py2dmolSurfaceCache` / `surfaceMeshCacheStats()` / `configureSurfaceMeshCache()` expose the unified pending+finished mesh cache and byte budget.

### Breaking

**Operator-product assembly copies use `A|2*3` naming on both threads (`A1`, `L9`).**
For Cartesian operator products such as `(2)(3)`, `expandOperExpr_light` no longer reverses the operator sequence before building the copy suffix: both main and worker threads apply rightmost operator `3` first and `2` second (`composeBiounitOperations`), and name the resulting copy chain `A|2*3` instead of `A|3*2`. Operator sequences containing an ID missing from `_pdbx_struct_oper_list` are skipped on both threads instead of substituting operator `'1'`. Any selector written against main-thread `A|3*2` copy names should switch to `A|2*3`.

**`NotebookPublisher` emits strictly +1 monotonic `seq` values and commits cursors only after delivery.**
Previously in `persistence=True` mode, `viewer.py` incremented `_live_seq` once before building the wire payload and a second time inside `_emit_to_output()`, skipping every even sequence number (1, 3, 5...). Sequence numbers now increment by +1 per operation (`append`, `replace-last`, `replace-all`, `metadata-patch`), and `seq` plus delivery cursors (`_sent_frame_count`, `_sent_metadata`, `_dirty_frame_colors`, viewer settings, and plugin state) advance only after emission succeeds. Failed emissions preserve the pending operation for exact-`seq` retry, and duplicate retries of an already-committed `seq` are idempotent no-ops. Note: legacy v2.0 saved state files, nested numeric PAEs, flat byte arrays, and saved notebooks with `frame_colors` or missing `data-seq` continue to load unchanged.

**Live notebook updates use `frame_colors_patch` and mailbox `data-seq`.**
Instead of resending and deep-copying the full `frame_colors` map on every
live `add()`, Python now tracks modified frame indices in `_dirty_frame_colors`
and emits `frame_colors_patch` only for already-delivered frames modified by
`set_color(frame=...)` (with `null` for cleared colours). The mailbox `<script>`
element also carries a `data-seq` attribute so `processMailbox()` skips
`JSON.parse` when the sequence number is not new. Legacy saved notebooks with
`frame_colors` or without `data-seq` continue to replay as before.

**`replace()` in `persistence=False` replaces only the last frame.**
Previously `replace()` documented and cleared all local frames when
`persistence=False` while the browser replaced only the last frame, and later
`add()` calls on unnamed objects appended to an orphaned list. In both
`persistence=False` and `persistence=True`, `replace()` now replaces the last
frame in place (or appends if empty) to match the browser.

**`py2Dmol-uw` is a hard fork with no upstream compatibility promise.** `README.md` no longer promises drop-in compatibility with `sokrypton/py2Dmol` (forked at v2.0.2, `2328361`). Upstream releases are not merged, and public calls, saved state formats, and notebook messages may change here, with each breaking change documented in this changelog. The Python import name stays `import py2Dmol` for now; renaming it is a separate change.

**BinaryCIF input builds its biological assembly on the main thread.**
`show()`, `framesFromText` and the website's loader decoded a BinaryCIF file's
assembly and then ignored it: the test for an assembly looked for the category
names in the text, and a BinaryCIF caller has no text. So they drew the
asymmetric unit, while `showAsync`, text input and the notebook drew the
assembly. They build it now. 1FBL comes back with 800 positions instead of 400,
and 4INS with 52 instead of 104, because its assembly is a subset of its
chains. Pass `biounit: false` for the deposited chains. Parsing such a file on
the main thread takes longer than before, because the copies are now built: see
the pull request for the measured times.

**The worker names assembly copies `A|2`, as the main thread does.**
`showAsync` and `framesFromTextAsync` called chain A under an assembly's second
operator `A_2`. They call it `A|2` now, take the operator's id from the file
rather than counting the operators, and keep the plain chain name under
operator `1` alone. A selector written against `A_2` stops matching.

**A superseded `showAsync()` now rejects with an `AbortError`.** When a newer
`show()`, `showAsync()` or `mountGridAsync()` claims the same element before an
older `showAsync()` has finished parsing, the older call mounts nothing and its
promise rejects with a `DOMException` named `AbortError`; it used to resolve
with a viewer. `mountGridAsync()` does the same when any of its elements is
claimed by a newer request. A host that awaits these calls without catching
now sees an unhandled rejection where it saw none. Catch it and ignore it when
`err.name === 'AbortError'`, the way a `fetch` cancelled with an
`AbortController` is handled: the newer request is the one on screen.

**State files that carry maps are larger.** `save_state` now writes every map
a frame carries, not only the PAE, and with them `pae_n`, `align` and
`allow_reflection` (see the PAE entry under Fixed). A 500-frame, 400-residue
trajectory with a PAE and a contact map on every frame went from 84.6 MB to
142.0 MB, 68% larger; a file with no maps grows by a few bytes a frame. Files
written before this change load as they did, and their frames come back with
no alignment request, as they always have. Nothing needs doing; to keep a file
small, pass `add()` only the maps you want saved.

**`load_state` refuses a file of a format version it does not know.** It read
every file as version 2.0 whatever the file said, so a file from a later
format would have been misread without a word. A file whose `version` is not
"2.0" now raises `ValueError` naming the version, before the viewer changes.
Files with no version, written before versions were recorded, load as before,
and `save_state` still writes "2.0", because an older reader ignores the fields
this release adds. A refused file needs the py2Dmol that wrote it, or a later
one.

**A `develop` commit may carry bundles older than its sources.** The bundles in
`py2Dmol/resources/bundles/` are release artefacts now: only
`python3 tools/bundle.py release` writes them, in a commit of its own, and CI
requires them to be current only on `main`, on tags and on pull requests into
`main`. The gate tests bundles it builds from the sources instead. So installing
from a `develop` commit, or vendoring its embed bundle, can give bundles that lag
that commit's sources. Install or vendor from `main` or a tag, or run
`npm ci && python3 tools/bundle.py release` in the checkout first.

**The BinaryCIF decoder is bcif-lite 0.2.0, which refuses some files the old
copy read.** `src/io/bcif.js` is generated from bcif-lite's tag `v0.2.0` again,
instead of being a copy of bcif-lite 0.1.0 with fixes made here. The size
limits, the FixedPoint and IntervalQuantization guards and the NaN reading of
`toFloat32Array(true)` are bcif-lite's own now, with the same defaults. A file
whose run lengths or packed integers do not add up to the sizes it declares, or
whose row count is negative or not a whole number, now fails to load with an
error; the old copy cut the excess or left zeros. Error messages read
differently, for example `id RunLength srcSize 50000000 exceeds safe limit
65536 (maxElements)`. Code that calls `bcifLite` directly sees three more
changes. A column's `int()` returns a value beyond 32 bits as it is instead of
wrapping it. `maxElements` and `maxTotalElements` must be numbers of at least
1, or `Infinity` for no cap; the old copy ignored zero, negative and
non-numeric values, and turned `Infinity` into a cap of 0. And a global
`TextDecoder` is required, as in every browser and in Node 11 and later. To
change the decoder, fix it in bcif-lite, then run
`python3 tools/sync_bcif_lite.py sync --ref <tag>`.

### Fixed

**One shared post-tokeniser structure converter across main and worker threads (`A1`, `L6`, `L8`, `L9`, `L10`, `PF7`, `PF11`).**
Fast mmCIF, PDB, and BinaryCIF tokenisers now feed one shared post-tokeniser converter (`_py2dmolInitBiounitOps`, `_py2dmolInitStructureStages`, `_py2dmolInitSidechains`, `_py2dmolInitBonds`, and `_py2dmolInitBcifReader`), injected into the Blob Worker in `ensureBlobUrl()` with the worker's duplicate assembly, sidechain, chemistry, and BinaryCIF converter copies removed (`src/io/worker_pool.js`). Multi-row `_pdbx_struct_assembly_gen` blocks scope operators and `seenRT` matrix deduplication strictly to each row's `asym_id_list` (`L8`), sorted `BOND_MAX_BY_PAIR` keys (`'BR-C'`, `'CA-N'`, `'CA-O'`, `'CA-S'`, `'FE-N'`, `'FE-O'`, `'FE-S'`, `'MG-N'`, `'MG-O'`, `'MG-S'`) make all ligand bond cutoffs reachable (`L10`), the worker transfers `disulfideFlat` cleanly to match main-thread `disulfideResidues` across assembly copies (`L6`), and `parseCIFFramesDirect` / `parseBcifFramesDirect` expand multi-operator biological assemblies directly over packed typed/residue arrays without intermediate atom-object copies (`PF11`).

**Viewers own and cleanly release their resources across embed, notebook, panels, and scheduler (`A2`).**
`dispose()` and viewer unmount paths now release the scheduler's `_urgentList`/`_bgSpinList` and `boxMap` entries, cancel pending panel rAFs/timers/observers (`heatmap`, `scatter`, `plddt`, `seq`, `msa`, `slots`), clean refcounted embed/selection stylesheets, and guard host DOM and `window.py2dmol_configs` cleanup by viewer identity. In notebook mode, per-viewer `MutationObserver` instances are replaced by a singleton per-document page hub that routes mailbox updates in O(1) and auto-disposes removed viewer outputs (PF17).

**Unified `SurfaceMeshCache` with complete mesher-input identity, leases, and R7 memoization (`A3`).**
Pending and finished Gaussian/isosurface builds share one cache (`window.py2dmolSurfaceCache`) with per-`(viewer, slot)` leases, pending publication before worker dispatch, typed-array byte-capped LRU eviction (`64 MiB` / `64 entries` default), and 128-bit digest + exact input equality (`extractGaussianInput` / `extractIsosurfaceInput`). Isosurface grid/point transforms support arbitrary rigid/reflected matrices with outward CCW winding, normalized Gaussian `maxPoints` is forwarded cleanly, dead per-renderer caches are removed, and `_syncSurfaceForCurrentFrame` skips unchanged renders before copying aligned or merged frames (`R7`).

**`setClipSlab(near, far)` and `setClipFade(fade)` skip unchanged renders and validate canonical clip tuples (`A4`, PF14).**
Both clip setters in `src/parts/clip.js` normalize their inputs (and current values) before checking for changes and return early without calling `render()` when the effective clip state did not change, reducing repeated clip sync broadcasts inside `batch()` from 3 WebGL draws per apply to 1. `_normClipInput`, `_resolveCameraInputs`, `_syncApplyCamera`, and `getCamera` reject malformed clip forms and preserve `[null, null, fade]` instead of coercing `null` slab endpoints to `0`.

**Split Python frame normalization, scene snapshots, and notebook publishing into internal owners (A6).**
Extracted `py2Dmol/_frame_codec.py` (`FRAME_FIELD_TABLE` with wire spelling, scope, clear/inherit rules, and precision; single-pass input normalization; separate saved/wire decode entry point; and sparse `frame_colors_patch` delta generation), `py2Dmol/_scene_snapshot.py` (snapshot projection for `save_state` and static HTML bootstrap plus validated temporary-scene decode preserving destination `viewer_id` and notebook handles), and `py2Dmol/_notebook_publisher.py` (`NotebookPublisher` explicit operations `append`, `replace-last`, `replace-all`, and `metadata-patch`, post-emission cursor advance, idempotent retries, Q4 replace-last in both persistence modes, and flat U6 coloured stream byte/time scaling). `py2Dmol/viewer.py` delegates these responsibilities to the three owner modules without altering public signatures or notebook BroadcastChannel wire messages.

**Fixed `sidechain_atoms`, active `current_object`, sparse config sections, and live `plddts=None` clearing (S6).**
`save_state()` and `load_state()` now preserve `sidechain_atoms`, record and restore the actual active `current_object` (even when earlier objects precede it or follow it in `objects`), backfill missing or null config sections such as `overlay`, `scatter`, and `heatmap` from `DEFAULT_CONFIG`, stop hoisting `chains`/`position_types` onto frames that omitted them, and send explicit `"plddts": None` on live `add()` and `replace()` transitions after an earlier frame carried confidence scores.

**Coloured live streams send only changed frame colours (S5).**
Previously every `add()` in a coloured stream scanned/copied and re-sent the
entire `frame_colors` map across all frames, causing emitted bytes and add time
to grow linearly with frame count, and causing every viewer on the page to
re-parse the full mailbox on unrelated DOM mutations. Emitted bytes per add
and add latency now stay flat in both Python and the browser.

**`replace()` keeps the active frame list and updates the send cursor.**
Replacing in `persistence=False`, or calling `replace()` as the first operation
on an object in either persistence mode, no longer replaces `target_obj["frames"]`
with a new list that orphans `_current_object_data`, and now updates
`_sent_frame_count` so subsequent `add()` calls neither drop nor re-send frames.

**Four latent undefined-name bugs caught by bundle free-variable checking.**
Scanning the five concatenated targets with an AST lexical-scope walker
(`node tools/free_vars.js --bundles`) surfaced four pre-existing undeclared
references from earlier refactors: `resolvedPae` instead of
`resolvedData.pae ?? null` in `src/core/mol.js`'s `_loadFrameData`, missing
fallback `extent` in `src/cartoon/paintgl.js`'s `viewSpanOf`, removed
`handleMSAFetch` in `src/app/main.js`'s `handleExampleButtonClick`, and missing
`viewerApi?.renderer` binding in `src/app/main.js`'s `#drawCheckbox` handler.

**A surface is rebuilt when only side chains or residue names differ.** A mesh
is shared between viewers, and kept across a trajectory step, whenever two
frames give the same key. The frame's half of that key hashed the trace to
0.01 Å, the heavy atoms when kept, and the first and last character of each
residue type and chain, while the surface is built from every side-chain atom
and reads the residue names. So a rotamer repack or a point mutant in a second
viewer, a trajectory step that moved only side chains, and the full chain after
a C-alpha payload were each drawn with a mesh built for other atoms: 7,902
vertices where the frame's own surface has 8,300. The key now covers the
side-chain table, the residue names and every character of each label. Such a
surface now costs a rebuild, 36 ms at 393 residues and 79 ms at 2,505, where it
reused the wrong mesh. The key's memo also works now: a trajectory step computes
it once instead of twice, and a second pass through the trajectory computes
none.

**Surface builds without a worker no longer stay in memory.** Where the worker
pool cannot run (no `Worker`, or a Content-Security-Policy that refuses `blob:`
workers, which turns the pool off after its first attempt), every surface build
left its entry in the list of builds in progress, holding the finished mesh, for
the life of the page: 120 builds kept 120 entries and 26 MB. The entry is now
removed when the build finishes, with a worker or without one.

**`showAsync` draws covalent links to ligands.** The worker dropped every
`_struct_conn` row that names a non-polymer partner, and could not resolve a
link to a side-chain atom: 1BBH's haem thioethers and 1A09's inhibitor bond
were missing.

**`showAsync` draws a ligand's bonds as its dictionary gives them.** The worker
dropped every dictionary bond with a metal at one end, so a haem's iron was
drawn unbonded, and it guessed bonds by distance inside ligands the dictionary
already describes, which bonded 4HHB's carboxylate oxygens 1.54 A apart.
Coordination between residues (`metalc`) is still not drawn, on either thread.

**A declared disulfide is drawn on every copy of an assembly.** The file's
disulfide records were resolved against the copy that keeps the deposited chain
names, and the renderer draws a declaration instead of guessing by distance, so
an assembly of two copies drew one disulfide: 1FBL. Each pair is now declared on
every copy; if any copy lacks one, the declaration is dropped and the distance
rule applies, as it already did for a record that does not resolve.

**`show()` draws side chains next to long C-alpha steps.** Beside a C-alpha step
between 4.2 and 4.5 A, the main thread's side-chain table and the code that
draws it used different step ranges, and the side chain was left out: five
residues of 4HHB. Both threads now build the same table.

**The newest request on an element is what it shows.** Two calls on one element
used to race: whichever parse finished last was mounted, and mounting disposes
what the element holds. So an older `showAsync()` that resolved after a newer
call put the old structure back and killed the newer viewer; a sync `show()`
made while an async one was parsing was replaced the same way; and a host that
destroys stale results, as UniWeave's stage does, then cleared the element and
was left showing nothing. Each element now keeps a request number, and only
the latest request mounts.

**A disposed viewer is let go, and draws nothing.** A viewer mounted without
controls watches its host element for size changes, and `dispose()` left that
observer connected. The host outlives every viewer mounted into it, so each
disposed renderer stayed alive with its frames and its canvas: twenty
structure changes on one element kept twenty of them and took the heap from
9 MB to 44, and the next resize of the host drew all twenty. `dispose()`
disconnects it now, and `render()` on a disposed viewer returns without
drawing, whoever calls it.

**`controls: true` gives back what it took, too.** The notebook's shell, which
`py2Dmol.show(el, text, {controls: true})` mounts, took a window listener, five
document listeners, five capture listeners on the host, an observer on the
page body and a BroadcastChannel, and `dispose()` returned none of them: each
disposed viewer stayed alive, a click anywhere ran its handlers, a mouseup
reached its slider, and every change to the page woke its observer. The first
such viewer on a page was also held for good by the slider readout's document
listener. All of them are released by `dispose()` now. A page that never calls
`dispose()`, a notebook among them, behaves as before.

**`clear()` lets go of the frames it removes.** A viewer that had been shown
kept each object's frames in its frame-colour cache, and nothing but
`set_color` emptied that cache, so the frames of every cleared object stayed
in memory for the life of the viewer. A loop that shows and clears one viewer
grew without bound: about 450 frames after 40 cycles of three four-frame
objects. `clear()` now drops the cache with the objects, and `load_state` drops
the entries of the objects it replaces. Colours are unchanged; the cache only
saves rescanning frames.

**A viewer that loads a state file keeps its own ID.** `load_state` took the
whole saved configuration, including the ID of the viewer that wrote the file,
so two viewers that loaded one file shared an ID, and a viewer already on
screen sent its later updates to a viewer that was not on the page.

**A state file that cannot be loaded leaves the viewer as it was.**
`load_state` emptied the viewer before it read the file, so a file that failed
part of the way through left an empty object named `0` in place of the
viewer's scene. The whole file is now read first, and a file that cannot be
loaded raises `ValueError` naming the file, the object and the frame. A
missing file or one that is not JSON still prints an error and changes
nothing.

**A saved PAE loads again, with its maps and its alignment flags.**
`save_state` writes each frame's PAE as base64 text, and `load_state` handed
that text to `add()`, which takes numbers, so every state file with a PAE that
Python had written failed with "could not convert string to float". The writer
also left out `pae_n` (the residue count of a resampled PAE), every map but the
PAE, and the request to superpose the frames, so a trajectory came back
unaligned even when it loaded. The saved PAE and maps now go into the frame as
they were written, after a check that each is base64 of a square matrix of
bytes, and `pae_n`, `maps`, `align` and `allow_reflection` are written and read
back. A nested matrix of numbers, the old spelling, still loads.

**A session saved by the web app loads with its PAE and maps.** The web app
saves a frame's PAE, and often its maps, as a flat list of the matrix's bytes.
`load_state` handed that list to `add()`, which warned that it was not a 2D
matrix and dropped it. The list is now read as those bytes, the way the web
app's own panel reads it, with the session's `pae_n` and each map's own scale
and labels. A list that is not a square number of whole numbers from 0 to 255
is refused with `ValueError`.

**A state file loaded into a viewer on screen reaches it in one update, or not
at all.** `load_state` added the file to a viewer on screen frame by frame, one
output per frame, on top of whatever the page showed, and a page can be added
to but not emptied, so a viewer showing another scene drew a mixture of the
two. When the page shows nothing yet, or the start of the restored scene (a
reload of the same file), it is now sent what it lacks in one update: 200
frames of 400 positions went from 200 outputs and 2.9 MB to one output of
2.0 MB. When it shows anything else, nothing is sent: a note says the screen
keeps its scene, and `show()` displays the restored one.

## 2.0.0

280 commits since `v1.6.5`. The major number is not for the size of it — it is
for the five things below that change what existing code does.

### Breaking

**`position_atoms` is gone.** `add()`, `replace()` and the payload no longer
take or carry a ligand atom's NAME. It was produced by both parsers, copied
through every field-by-field rebuilder and stored on the renderer, and read by
nothing — 2.7 KB a frame on 4HHB, 574 of whose 748 entries were blank, paid
again per frame per viewer in a notebook. `position_elements` stays and now
does two jobs: colour by element, and the per-pair bond thresholds. Passing
`position_atoms=` is now a `TypeError` rather than a silent no-op.

**Biological assemblies are built by default.** `add_pdb`, `from_pdb` and
`from_afdb` all took `use_biounit=False`; they take `use_biounit=True` now, and
the website and the embed do the same. A multimeric entry loads as the multimer
it is. Two consequences worth knowing before you upgrade:

- **The chains are renamed.** `gemmi.make_assembly` renames every chain it
  copies, so chain `A` comes back as `A1 A2 A3`. Any `set_color(..., chain='A')`
  or `add_contacts([['A', 10, 'A', 20, 1.0]])` against such an entry stops
  resolving — silently, because a selector that matches nothing is not an error.
  Pass `use_biounit=False` to keep the deposited chains.
- It is skipped when it would not expand the structure, compared by atom count,
  so a monomer is unaffected.

The reason it was off is that it never worked from an mmCIF:
`extractCIFBiounitOperations` asked the parser for loops without telling it what
to seek, and read the assembly only as a `loop_` when a file with one assembly
writes it as key-value items. The website's Load Biounit box has been ticked all
along and drawing the asymmetric unit.

**`set_color(chain=..., position=...)` together now raises.** It used to colour
the whole chain *and* those positions — a union — while the selector everywhere
else in py2Dmol reads the same pair as an intersection. Rather than let one word
mean two things, the combination is refused by name and the error says which
spelling you want. Either key alone is unchanged.

**Metal coordination is no longer drawn as a bond.** `_struct_conn` carries
`covale`, `disulf`, `hydrog` and `metalc`, and a coordination record is not a
bond: 7P1E declares Ca 506 chelated by both carboxylate oxygens of the ligand
K99, and those two sticks plus the carboxylate's own close a four-ring that
reads as a solid triangle. `metalc` is excluded.

**Lone-atom radii follow PyMOL.** `loneAtomRadiusA` is PyMOL's `ElementTable` —
Bondi where Bondi reaches, 1.80 for everything else. Eight elements change size,
calcium most visibly (2.31 → 1.80).

**`detect_cyclic` is now `cyclic`.** It was the only argument on `view()` named
for an action; everything else there names a state (`box`, `rotate`, `overlay`,
`multi`, `gpu`, `shadow`, `arrows`), and the toggle it drives is labelled
Cyclic. The verb-named family — `use_biounit`, `load_ligands`,
`filter_additives`, `ignore_ligands`, `allow_reflection` — all sit on the
loaders and describe a one-off instruction; this is a live setting. The config
key is `rendering.cyclic` and the checkbox is `#cyclicCheckbox`, with no alias:
a state file written before 2.0.0 loses that one setting on load and the toggle
comes back at its default.

**Some `view()` defaults moved**: `ortho` 1.0 → 0.5, `outline` `"full"` → `None`,
`width` 3.0 → `None` (the style decides). And `best_view`, `kabsch` and
`align_a_to_b` are gone from `py2Dmol.viewer` — the browser chooses the angle
now, so Python sends the *request* (`align`, `allow_reflection`) rather than the
result.

### New

- **The colour picker is organised by colour.** One row per family — reds,
  greens, blues, yellows, magentas, cyans, oranges, tints, grays — each running
  its own shades, which is how PyMOL's colour menu is laid out and where these
  values come from. It used to be the chain cycle: 40 colours in the order
  PyMOL hands them to chains, deliberately unlike itself from one to the next
  so neighbours contrast, which is right for chains and unreadable as a grid.
- **`view.show_sidechains()` / `view.hide_sidechains()`** — name the residues
  whose side chains are drawn, with the same selector as `clip` and `focus`.
  Relative, both of them: `show_sidechains(chain="A")` then
  `hide_sidechains(position=45)` is chain A without residue 45, and with
  nothing named either means every residue. Needs `view(sidechains=True)`,
  which is what carries the atoms; without it there is nothing to draw and the
  call says so. The verb itself moved out of `parts/embed.js` into
  `parts/sidechains.js`, so all three shells have it — the embed's JS API could
  draw a side chain and a notebook could not ask at all.
- **`view(style=...)`** — one flat list: `tube`, `richardson`, `ribbon`, `3d`,
  with `preset`, `smooth`, `thickness`, `sheet_flat`, `pencil`, `arrows`,
  `base_plates`, `detail`, `fade`, `highlight`, `outline_tint`, `shade`, `bg`
  and `ss_palette` beside it.
- **`view(gpu=...)`** — WebGL2 by default; `gpu=False` inlines the 2D painter
  instead, which is 46 KB smaller and the only build that can save an SVG. A
  notebook cannot fall back at runtime, so this chooses which bundle is written
  into the cell.
- **One notebook bundle, and `gpu` is a runtime setting again.** There were
  three — WebGL2, 2D, and a cartoon-less tube — because the library is inlined
  into the `.ipynb` once per `show()` cell. Sharing pays it once per document,
  so the notebook now ships both painters for 26 KB more: `gpu=False` reaches
  the 2D painter without a different file, a machine with no WebGL2 has a
  fallback, and **the cartoon can export an SVG from a notebook**. The embeds
  still ship one painter each — they are gzipped over HTTP, a different trade.
- **A PAE travels as base64, and the payload is written without spaces.** A
  PAE is N² numbers and it is inlined into the `.ipynb`: one 837×837 matrix was
  **72% of the demo notebook**. It is stored as a `Uint8Array` at 1/8 Å either
  way — that part is unchanged — but writing it as a JSON list of the scaled
  integers costs three characters and a comma each, where base64 of the same
  bytes costs 1.33. With compact JSON separators beside it (a megabyte of
  numbers was paying one space per element), the demo notebook goes from
  **4.32 MB to 2.03 MB**. Lossless, and `setData` still takes the three forms
  it always did, so an older payload still draws.

    | AF-Q5VSL9, 837×837 | |
    |---|---|
    | list of ints, `", "` separators | 3,048 KB |
    | …compact separators | 2,364 KB |
    | base64 of the bytes | 912 KB |
    | …resampled to the panel's 300px | **120 KB** |

- **A PAE carries no more resolution than the panel can draw.** The plot is an
  n×n image scaled into a canvas of `pae_size` pixels — 300 by default — so
  above that the browser was already throwing the detail away on every frame,
  and an 837-row matrix gave each residue 0.36 of a pixel. Doing the resample
  once, in Python, is the same picture. With the two changes above the demo
  notebook goes **4.32 MB → 1.22 MB**.

    The matrix side and the residue count are two numbers now, and `pae_n`
    carries the second: a box dragged on the plot is a range of *residues*
    handed to `setVisibility`, so it is scaled back out on the way. Selection
    edges on a resampled matrix land on a block of residues rather than one —
    on a plot where a residue was already a third of a pixel.

- **The notebook library is shared between cells where it can be.** Each
  `show()` used to write ~450 KB into its own output, because Colab gives every
  cell output its own iframe — ten viewers was 4.5 MB of `.ipynb`. The first
  viewer of a session now writes it and offers it on a `BroadcastChannel`;
  later ones ask, and keep a copy so they can lend to the next. Two viewers go
  from ~950 KB to ~505; ten from 4.5 MB to ~700 KB.

  There is no flag, and it is always on. In Jupyter every output shares one
  document, so a borrower finds the library already there and the channel is
  never used; in Colab the outputs are separate frames and the channel carries
  it. Eight viewers: **3,872 KB down to 645**.

  Python also pings the page at each `show()`, and a positive answer lets a
  fresh kernel borrow from a page that still has a lender. A negative one is
  ignored — it cannot be told apart from a question that never arrived.

  Re-running the cell that carries the library makes it carry the library
  again. Re-running a cell replaces its output, so the copy went with it while
  the kernel still believed it had lent one — the next viewer asked a lender
  that no longer existed and came up as an error box. A cell that creates
  several viewers is one execution, so a grid still writes the library once.

  The library is offered under a key that includes a **hash of its content**, so
  a cell can only borrow a library that matches the payload it is writing. A
  notebook is re-run cell by cell, and the cell holding the library can be from
  an older build than the cell now asking; today's payload handed to
  yesterday's renderer draws, silently missing whatever the two disagree about.
  A borrower that finds no matching lender inlines its own copy.
- **`view.focus(name=, chain=, position=, cutoff=)`**, a **Focus** button
  beside Style and `v.focus(sel)` on the embed — click a residue or a
  ligand and see what it is doing. Four things at once, each replaced by the
  next call: the residue is selected, the side chains of everything within 5 Å
  are drawn and the last focus's are taken away, the camera moves in, and a
  slab is cut around it. **It does not turn the structure** — only the centre
  and the zoom move, so focusing from one residue to the next walks through a
  structure rather than spinning it, which is the difference between this and
  `orient()`. Every step is an existing verb (`residuesWithin`, the object's
  side-chain set, `autoClip`); `parts/focus.js` is the composition, so all
  three shells get it from one place.

  A click in the **sequence strip** focuses too — it wrote the selection field
  directly and so went past everything hanging off a selection; it uses the
  renderer's setter now, as does Select all.

  The camera **moves over about a third of a second** rather than jumping, and
  clicking the background comes back out — an empty selection is the same
  signal the mode already reads, so the way back needs no second control.

  Side chains in a notebook need `view(sidechains=True)` — see below.
- **`view(sidechains=True)`** — a notebook can draw side chains. The payload
  carried one position per residue and nothing else, so `showSidechains`, the
  side-chain half of Focus, and any side-chain-to-side-chain measurement were
  web-only. Python now sends the raw atoms and the browser builds the table
  with the same code the website uses — `buildSidechainTable`, cut out of
  `src/io/parse.js` into `src/io/sidechains.js` so the notebook can have the
  chemistry (8.7 KB) without the parser (36 KB).

  **Off by default, and the reason is the payload.** Side-chain atoms are
  coordinates, so every frame carries its own: a 251-residue design goes from
  9.0 KB a frame to 37.2 — six frames is 54 KB against 223, and a hundred would
  be 2.8 MB inlined into the `.ipynb`. It is a viewer-wide setting rather than
  a per-load one because the table is per frame with no inheritance; mixing
  would make side chains appear and vanish as you step through frames.
- **`view.clip(name=, chain=, position=)`**, and a Clip button in the notebook
  and embed shells. `parts/clip.js` was in every bundle already — the slab, the
  tracking and the per-frame refit — and only the website could reach any of it.
  The depth is the selection's own depth along the view, so to cut deeper, clip
  to less; `clip()` with nothing turns it off.
- **`view(multi=True)` and `view.show_objects(...)`** — several objects in one
  picture, which is a different question from `overlay=True` (every FRAME of
  one object). The renderer has drawn several at once since the website grew
  its Multi button and the embed has exposed it as `v.showObjects()`; Python
  had no way to ask. `show_objects()` with no argument means every object
  loaded, resolved in Python at the moment of the call.
- **`view.orient(name=, chain=, position=, animate=)`** — turn the camera onto
  a selection. A viewer already does this once, unprompted, when the first
  frame lands; this is for afterwards.
- **`set_sse(sse, name=, chain=, position=)`** — force a region to helix, strand
  or coil, or pass `None` to return it to the automatic assignment.
- **Structural alignment** — TM-align, vendored from foldjs, running in a worker.
- **Cross-object contacts** — a contact whose two ends are in different objects.
- **An embeddable build**: `py2Dmol.embed.min.js` (512 KB, WebGL2) and
  `py2Dmol.embed.cpu.min.js` (467 KB, 2D and SVG-capable), documented by
  `embed.html`, with one selector grammar shared with the Python API.

### Fixed

- **Focus gives back a camera that shows what is drawn.** The mode snapshots
  the camera when you press Focus and restores it on every background click —
  a camera measured on the picture that was there at the time. Turn Multi on,
  or switch which objects are drawn, and that snapshot framed one object inside
  a scene of several: clicking the background put you back there every time,
  with Orient the only way out. It now widens to fit when the drawn set has
  changed, and the slab goes rather than coming back, since a near and a far
  along the view cut somewhere arbitrary once the picture is different.
- **The sequence strip forgets its hover when it is rebuilt.** Copy a
  selection, move the pointer up to a chain label, and part of the old
  selection stayed marked. The hover is a set of position indices and the only
  thing that took it back was a mousemove on the strip's canvas — which a
  rebuild destroys, so no `mouseleave` could ever arrive.
- **Flat ribbons get flat side chains on the GPU.** In `ribbon` — plain
  cartoon, whose whole look is flatness — side chains were drawn as fat 3-D
  sticks while the Thickness knob read 0, and dragging the knob fixed it until
  something rebuilt. The GPU floors the thickness at 0.05 Å before capturing so
  each ribbon piece is a closed solid and keeps its outline (at 0 the silhouette
  rule has one face to work with and the drawing loses almost every line:
  1,049 dark pixels against the 2D painter's 14,789). The stick rule reads that
  same field to ask whether the preset *wants* flat — `thickness === 0` — so the
  floored value said no, and every side chain took the ligand's own 0.5. The
  reader's value now survives the floor. The 2D painter never had the fault.
- **The PAE plot's selection box is drawn where the selection is.** A stored
  box is in residues and the canvas is laid out in cells, and only the mask had
  been converted — the black outline multiplied residue indices by a cell
  width, so on a matrix resampled for the panel (which happens in a notebook,
  above `pae.size`) it framed a region 1.2× out from the region it was
  highlighting. The chain boundary lines had the same fault from the other
  side, walking cells while indexing residues. `render()` converts once and
  hands cells to both.
- **Focus is a mode with one focus at a time.** Four things it got wrong:
  loading a structure, or anything else that emptied the selection, handed the
  Sele dropdown back to Highlight while the Focus button stayed lit; a click in
  the sequence strip ADDED to the focus rather than moving it, so each click
  focused the union and walked the camera to the centroid of everything ever
  clicked; switching objects and coming back parked you at the pocket you had
  focused with nothing marked, since the camera is per object and the selection
  was not; and merging objects left one structure's slab cutting through
  another. Clear All drops the mode too, rather than carrying a snapshot of
  objects that no longer exist into the next structure.
- **Anything that can be set can now be unset.** `set_color(None)`,
  `add_contacts([])` and `add_bonds([])` clear, and for `set_color` the clear
  reaches exactly as far as the selector that set it — the object, one chain,
  some positions, or one frame. Previously `set_color(None)` returned silently
  and `add_contacts([])` warned and refused, so a colour or a contact could be
  put on and never taken off.
- **The live path works in Colab.** Colab renders every cell output in its own
  iframe, so a later `add()` cannot reach the viewer directly and
  `BroadcastChannel` is the only bridge. It does not retain, and there was no
  handshake — `viewerReady` was posted by the viewer and listened for by nobody
  — so on a notebook **reopen** the update cells routinely posted before the
  viewer's channel existed and their frames were lost. They answer the
  announcement now, and because the replay arrives in whatever order the iframes
  ran, the viewer holds it briefly and applies it sorted.
- **`align=True` actually superposes a trajectory loaded with `add()` then
  `show()`.** The fitting moved to the browser, so the payload carries the
  request rather than the result — and `_display_viewer` builds its frames
  field by field and never named it, as did the static loader on the other
  side. Both ends were dropping it, each silently. `show()` then `add()` was
  unaffected, because the live path sends the frame whole. A helix and the same
  helix turned 90 degrees came out 7.07 A apart instead of 0.
- **`set_sse()` and `set_color(frame=N)` reached a live viewer at all.** The
  first was dropped on arrival by a second, drifted copy of the metadata
  applier; the second had no route, because a frame is delivered once.
- **The wheel ships what `viewer.py` opens.** `package_data` omitted the GPU
  renderer, which `viewer.py` reads unconditionally — a `FileNotFoundError` on
  the first `show()`, in the wheel only.
- 🔴 **Orient uses the whole canvas.** The best-view search already reads the
  window's aspect and lays the long axis along the long side; the framing then
  fitted the result into a square of side `min(width, height)`, so a 600×300
  viewer drew an elongated structure across 47% of its width. It now measures
  the shape under the rotation it chose. The same rod fills **94%**; a globular
  structure in the same window goes from ~50% to 99% of its height.

  The framing belongs to that rotation — turning a long structure end-on
  afterwards can push it past the edge, as in PyMOL. Press Orient again to
  reframe.
- 🔴 **An SVG of the tube kept its shading with the GPU on.** The CPU occlusion
  pass is skipped when the GPU is going to draw — it computes its own — but the
  question was asked of the renderer's state rather than of the context, and an
  SVG context is one the GPU refuses. So the export took the 2D path with a
  pass that had been skipped on its behalf, and `gpu` + `tube` + SVG came out
  flat.
- 🔴 **`bg` did nothing whenever `box` was off.** The box is the frame and `bg`
  is the paper: turning the frame off set the canvas background to transparent
  *after* the requested colour had been put on it, and told the renderer to
  clear transparent too. `py2Dmol.grid` defaults `box` to False, so
  `g.view(bg="black")` came out on white. White still means "not asked for" and
  still floats on the page, which is what `box=False` is for; any other colour
  is honoured. **`grid(bg=...)`** is a grid-wide default now, beside `size`,
  `controls` and `box`.
- **No white space under a viewer in Colab.** The stylesheet gave the canvas
  box 600×600 and a script corrected it, so the markup alone was 648px for a
  300px viewer. Colab inserts output HTML with `innerHTML` — which never runs a
  script — and sizes the output iframe from what it measures in that window: a
  2×2 grid of 300px viewers is ~1,220px of unsized markup, and the frame kept
  ~1,000px around a 644px page. The size is in the markup now.
- **A grid emits one output, not twenty-eight.** `Grid.view()` said "do not
  show yourself" by setting `_is_live` — and that flag also means "you are on
  the page, so send updates". The grid has not been emitted yet, so every
  `add()` during collection wrote an update addressed to a viewer that did not
  exist: four viewers came to twenty-seven of them, twenty from a single NMR
  ensemble, each an empty output element and together a band of white space
  under the cell. `_managed` says the first thing alone, and `Grid.show()`
  marks the viewers published afterwards — so an `add()` *after* the grid still
  reaches the viewer beside it, which is the one thing the old flag got right.
- **`rotate=True` turns the structure.** It reached the config, the
  constructor and the Rotate checkbox, and was then switched off by the
  viewer's own opening orient — which stopped the spin unconditionally, on the
  reasoning that a reader pressing Orient wants the view held. Nobody presses
  the automatic one. It passes `keepSpin` now; a deliberate Orient still stops
  the turn. Affected the notebook and the embed alike.
- **`py2dmol_scatter_loaded`** was dispatched on `document` and listened for on
  `window`; a bare `Event` does not bubble.
- An NMR ensemble kept one model of six when an assembly was built.
- A contact drifted when the view rotated: the GPU repack dropped `zBias` and
  `wA` from a line primitive, so the near-surface bias was applied in model
  space along whichever way the view happened to be pointing.
- 🔴 **A ribose-bearing cofactor is a ligand, not a nucleotide.** `add_pdb`
  promoted any residue carrying `C4'` + `O4'` + `C1'` to a nucleotide — a rule
  written for modified bases inside an RNA chain, which also caught SAM, SAH,
  ATP, NAD and FAD. Such a ligand collapsed onto a single position at its `C4'`
  and drew as one sphere, in every frame of a trajectory. The rule now applies
  only inside a chain that holds nucleic acid. The website was never affected:
  its parser asks a stricter question.
- Element colouring is on by default, and the parser infers an element from the
  atom name when columns 77–78 are blank.

### The interface

- **A Clip control in the notebook and the embed**, and `view.clip()` in Python
  — `parts/clip.js` was in every bundle and only the website could reach it.
  It shows whether it is on, which it previously did not.
- **The Cyclic toggle works outside the website.** The shared Style panel put
  it on screen in the notebook and the embed, where nothing wired it: it came
  up unticked while `cyclic` was true and the ring was closed, and
  clicking it did nothing.
- **An Orient control in the notebook.** The website and the embed both had one.
- **Draw is not offered where no 2D painter can honour it**, and SVG export of
  the cartoon is refused rather than writing an empty file. The tube exports a
  vector on every build, because it is stroked by the core rather than by a
  painter.
- **Capture lights up while its panel is open**, like Style beside it and Clip
  above it. The open cue in the notebook and embed shells was written as
  `#styleToggle[aria-expanded="true"]` — one button by name — so Capture put
  its panel up with its own button unlit and nothing said which of the two
  panels you had. Both shells key it on the state now, as `index.html` always
  did, and a latch (`aria-pressed`) and an open panel (`aria-expanded`) wear
  one skin.
- **A more compact viewer menu** in the notebook and the embed: one control
  height for the whole viewer, stated once, and one spacing rhythm. The column
  is 88px closed against 106, and an embed keeps its own spacing in a host page
  that styles bare elements.
- **The website is compacted and aligned**: the header block is 122px against
  161, the page is 79px shorter, and every block shares its edges — header,
  viewer row, sequence strip, control panel, PAE and scatter.
- **The object picker is not shown when there is one object** — where the
  picker is all its row holds, which is the notebook's shell and the embed's.
  The website keeps its row: there the picker sits beside Multi and the
  prev/next buttons, which stay useful with one object.
- **Chain mode in the sequence strip shows the selection.** It showed nothing
  at all, while the same click lit the structure.

**The selection mark follows the ribbon.** It joined consecutive residues with
a straight line, and a cartoon helix is a ribbon spiralling *through* those
residues — so the mark chorded the thing it was marking, by more than twice its
own width. `cartoon/geom.js` hands back the centre line it actually drew and
the mark traces that: on 4HHB's longest helix the path is 328 px against 295.8
of chords, which is the arc-over-chord ratio of a helical step. A tube is
unchanged, because a tube *is* the straight lines between its residues.

**Focus is a mode with a door at each end.** Entering remembers the selection,
every object's side chains, the slab and the camera's centre and zoom, then
clears the decorations so the session starts from the structure rather than
from whatever was left on screen — and focuses a selection that is already
there, since pressing Focus with something picked is asking to look at it
closer. Leaving puts it all back. Two things it deliberately does not take
back: an angle you turned to while inside (focus never rotates, so if it moved,
you moved it) and a selection mark you chose in there. The mark goes to
**Outline** while the mode is on, which is what that option was built for, and
the selection panel stays out of the way.

**How a selection is marked is a setting.** A `Sele` dropdown in the Style
panel, beside `Color` — **Highlight**, **Outline**, **None** — in the website,
the notebook and the embed alike. Highlight is the translucent band this has always drawn and
stays the default. Outline draws the same band and punches its middle out, so a
thin line traces the residue and the geometry inside is untouched: over a
yellow chain, where the band is a blot with the answer somewhere inside it,
that is the difference between marking a residue and covering it. None draws
nothing.

`docs/SELECTION_MARK.md` has the six treatments this was chosen from, with the
pictures and the constants, and the measurements that say the choice costs
nothing — 0.02 ms between the cheapest and the dearest, on an operation that
runs in a tenth of a millisecond.

### Faster

**A side-chain click costs half what it did.** (And half of that again: see
the three-part mesh below.) Showing side chains appends
positions, which changed every term of the GPU mesh signature and rebuilt the
whole cartoon — 8,514 ribbon faces recomputed to draw 182 new stick ones. The
mesh is built in two halves now, ribbon and sticks, concatenated into one
buffer so the draw path is untouched, and the ribbon half is reused whenever
its own faces are unchanged. On 4HHB with 40 side chains, toggled eight times:
**62 ms a click to 32.5**. It applies to every way side chains change — the
Style panel toggle, `showSidechains` from the embed, `view(sidechains=True)`,
a contact, and Focus, which is the one that does it most often.

The mesh is three parts now — the ribbon, the ligands and contacts, and the
side chains — and a click rebuilds only the last: on 4HHB that is 198 faces
instead of 10,336, taking the stick work from 12 ms to 2.5 and the whole click
to a **31 ms median**. A heme is 1,822 faces and was being rebuilt on every
side-chain click purely because it is made of sticks.

What it costs is 260 pixels of 357,604, all of them where a stick surface meets
the ribbon it grows out of: the halves arrive ribbon-then-stick rather than
interleaved by depth, and a tie under `depthFunc(LESS)` goes to whoever drew
first. The winner there was already arbitrary. Indistinguishable at 6x.

**A large structure allocates about half the garbage it used to.** The prim
list is dropped as it is read rather than one pass later, the per-edge objects
and per-face corner arrays are flat typed arrays, and the edge table's Map of
Maps is one map and a chain. On a ribosome the live peak in a build is 288 MB
against 259, and the heap as V8 actually lets it grow went from ~450 MB to
214-436. Nothing about the mesh changed: verified by an order-independent
digest of the fill and the outline, identical across five structures, because
two runs of the same code differ in a third of their pixels on this path and
images cannot settle the question.

### Internal

One translation per surface, not three. A selector becomes a slab in
`renderer.clipTo` and a camera move in `py2dmolOrient.orientTo`, and the
website, the notebook and the embed all call those - each had grown its own
copy, and the copies had already diverged over whether the Clip button gets
re-synced.

The JavaScript is 26 source files under `src/`, merged per target by
`tools/bundle.py` — one manifest, from which every other file list is derived.
`dev.html` is generated from it and `bundle.py check` fails if it has drifted.
The suite is three lanes and about 40 seconds: node checks, headless-Chrome
probes, and GPU probes that run alone because they measure time.

## 1.6.5 and earlier

See the commit history.
