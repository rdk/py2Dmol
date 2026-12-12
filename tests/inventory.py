"""Single source of truth for every test and helper script in tests/.

    python3 tests/inventory.py --check
    python3 tests/inventory.py --summary

Each entry records:
    id           unique test identifier
    file         file name under tests/
    owner        owning subsystem
    lane         primary lane: node | ui | gpu | tool
    command      argv relative to repo root (or None for library modules)
    fixtures     required untracked/generated paths relative to repo root
    runtime      node | python | browser-ui | browser-gpu | library
    restrictions serial/parallel, prerequisites, timeout, gate membership, notes
"""
import glob
import os
import sys

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
TESTS_DIR = os.path.dirname(os.path.abspath(__file__))

HELPERS = frozenset({"cdp", "probe_js", "draw_diff", "build", "inventory", "run"})

# Legacy failing / missing-fixture Node tests documented honestly (G8 / V8).
LEGACY_NODE_NOTES = {
    "cartoon_station": "legacy fail (8a76624): requires untracked 1UBQ.cif and 1TIM.cif in repo root",
    "station_faces": "legacy fail (8a76624): requires untracked 1UBQ.cif, 1TIM.cif and 3CHY.cif in repo root",
    "na_frame": "legacy fail (8a76624): requires generated tests/out/na_truth.json (python3 tests/na_table.py --build)",
    "paint_trace": "legacy fail (8a76624): requires saved baseline tests/paint_trace.json (node tests/paint_trace.js --save)",
    "cyclic_bench": "legacy fail (8a76624): requires generated tests/out/cyclic_truth.json (python3 tests/cyclic_bench.py --build)",
    "sidechain_chain": "legacy fail (8a76624): requires untracked 1UBQ.cif/1TIM.cif/4HHB.cif and TextDecoder in vm sandbox (post-V8)",
    "interaction": "legacy fail (8a76624): 13 lifted-source checks fail (TextDecoder in vm sandbox and stale source patterns)",
    "covalent_links": "legacy fail (post-V8): src/io/bcif.js requires global TextDecoder inside vm sandbox",
    "short_peptide": "legacy fail (post-V8): src/io/bcif.js requires global TextDecoder inside vm sandbox",
    "chain_order": "legacy fail (post-V8): src/io/bcif.js requires global TextDecoder inside vm sandbox",
    "unknown_nucleotides": "legacy fail (post-V8): src/io/bcif.js requires global TextDecoder inside vm sandbox",
}

BUILD_HINTS = {
    "na_frame": "python3 tests/na_table.py --build && node tests/na_frame.js",
    "paint_trace": "node tests/paint_trace.js --save && node tests/paint_trace.js",
    "cyclic_bench": "python3 tests/cyclic_bench.py --build && node tests/cyclic_bench.js",
    "bench": "python3 tests/make_bench.py && node tests/bench.js",
}

TIMEOUT_OVERRIDES = {
    "embed": 120,
    "topology_survey": 150,
    "station_controls": 150,
    "rebuild_actions": 120,
    "rebuild_returns": 150,
    "render_counts": 120,
    "diffusion_connectivity": 150,
    "pick_index": 200,
    "halo_partial": 150,
    "load_work": 100,
    "station_unpinned": 200,
    "panel_idle": 100,
    "frame_share": 120,
    "colour_cache": 150,
    "ss_agree": 150,
    "splice_window": 150,
    "station_rows": 150,
    "station_edges": 150,
    "outline_sync": 200,
    "capture_once": 120,
    "arrow_rebuilds": 150,
    "ss_arrow_shape": 150,
    "arrow_faces_2d": 150,
    "ss_axis": 150,
    "ss_axis_detail2": 150,
    "resize_reuse": 150,
    "resize_reuse_1ehz": 150,
    "frame_revisit": 150,
    "colab": 80,
    "focus_mode": 60,
    "mobile_layout": 60,
    "selection_shells": 60,
    "export_html": 150,
    "plugin_browser": 300,
    "default_object": 150,
    "opacity": 100,
    "python_opacity": 100,
    "named_object": 100,
    "layers_browser": 120,
    "showcase_sync_browser": 120,
    "lifetime_browser": 180,
}

# Untracked local structure / truth files required when present; missing files mark unavailable.
FIXTURES_MAP = {
    "against_baseline": ("_traj_1tim.pdb", "1AOI.cif"),
    "align_objects": ("2OMF.cif", "2POR.cif"),
    "anim_profile": ("_traj_1tim.pdb",),
    "arrow_rebuilds": ("_traj_1tim.pdb",),
    "bench": ("tests/out/bench.html",),
    "capture_once": ("_traj_1tim.pdb",),
    "cartoon_station": ("1UBQ.cif", "1TIM.cif"),
    "chainbreak_hysteresis": ("_traj_flicker.pdb",),
    "colour_cache": ("_traj_9fog.pdb",),
    "colour_centre": ("1TIM.cif",),
    "colour_repaint": ("1UBQ.cif",),
    "cut_ligands": ("4HHB.cif",),
    "cyclic_bench": ("tests/out/cyclic_truth.json",),
    "default_object": ("_traj_1tim.pdb", "1EHZ.cif"),
    "dev_rebuild_light": ("_traj_1tim.pdb",),
    "diffusion_connectivity": ("_traj_diffusion_3chy.pdb",),
    "disulfides": ("3PTB.cif", "_traj_3ptb.pdb"),
    "edge_phases": ("1AOI.cif", "_traj_1tim.pdb"),
    "element_halves": ("3PTB.cif",),
    "embed": ("2OMF.cif",),
    "embed_follow": ("GABARAP_P3.pdb",),
    "export_html": ("1UBQ.cif",),
    "focus_cost": ("4HHB.cif",),
    "focus_faces": ("4HHB.cif",),
    "focus_mode": ("1UBQ.cif", "4HHB.cif"),
    "focus_pixels": ("4HHB.cif",),
    "focus_rebuilds": ("4HHB.cif",),
    "frame_policy": ("1UBQ.cif",),
    "frame_revisit": ("_traj_3ptb.pdb",),
    "frame_share": ("_traj_9fog.pdb",),
    "gpu_bench": ("4UG0.cif",),
    "gpu_direct": ("GABARAP_P3.pdb",),
    "gpu_mesh_reuse": ("4HHB.cif", "6MRR.cif"),
    "gpu_mixed_style": ("1TIM.cif", "1UBQ.cif"),
    "gpu_prototype": ("tests/out/bench.html",),
    "gpu_recolour": ("1EHZ.cif", "1UBQ.cif"),
    "gpu_stick_flat": ("6MRR.cif",),
    "gpu_tube_reuse": ("4HHB.cif", "6MRR.cif"),
    "halo_partial": ("1EHZ.cif", "1UBQ.cif", "3PTB.cif"),
    "heatmap_names": ("1UBQ.cif",),
    "heatmap_objects": ("1UBQ.cif", "6MRR.cif"),
    "heatmap_resize_paint": ("6MRR.cif",),
    "heatmap_visibility": ("1UBQ.cif", "6MRR.cif"),
    "hidden_reload": ("1UBQ.cif", "4HHB.cif", "6MRR.cif"),
    "hover_echo": ("6MRR.cif",),
    "mixed_sidechains": ("1AOI.cif",),
    "mobile_layout": ("4HHB.cif",),
    "msa_paired_ui": ("1TIM.cif",),
    "multi_frame_fit": ("1AOI.cif", "4HHB.cif", "6MRR.cif"),
    "multi_object": ("1BBH.cif", "1EHZ.cif"),
    "multi_step": ("1YNE.cif",),
    "na_frame": ("tests/out/na_truth.json",),
    "named_object": ("1UBQ.cif", "6MRR.cif"),
    "notebook_narrow": ("1UBQ.cif",),
    "nucleic_multi": ("1YNE.cif", "6MRR.cif"),
    "object_reload": ("1BBH.cif", "1EHZ.cif", "1UBQ.cif"),
    "opacity": ("1UBQ.cif", "6MRR.cif"),
    "opacity_2d": ("1UBQ.cif",),
    "outline_sync": ("_traj_1bna.pdb",),
    "paint_trace": ("tests/paint_trace.json",),
    "pair_append": ("1BNA.cif",),
    "panel": ("1UBQ.cif",),
    "panel_drag": ("1TIM.cif",),
    "panel_idle": ("_traj_1tim.pdb",),
    "parse_ligand": ("1EHZ.cif",),
    "pick_empty": ("1BBH.cif", "1EHZ.cif"),
    "pick_index": ("1EHZ.cif", "1UBQ.cif", "3PTB.cif"),
    "play_stop": ("1YNE.cif",),
    "plddt_override": ("1UBQ.cif",),
    "plddt_panel": ("1UBQ.cif",),
    "python_multi": ("1UBQ.cif",),
    "python_opacity": ("1UBQ.cif",),
    "rebuild_actions": ("1UBQ.cif",),
    "rebuild_returns": ("1UBQ.cif", "3CHY.cif"),
    "render_counts": ("1UBQ.cif",),
    "render_page": ("1UBQ.cif", "3CHY.cif"),
    "resize_reuse": ("1UBQ.cif",),
    "resize_reuse_1ehz": ("1EHZ.cif",),
    "ribbon_bypass": ("4HHB.cif",),
    "richardson_tint": ("6MRR.cif",),
    "save_multi": ("1UBQ.cif", "3CHY.cif", "6MRR.cif"),
    "scale_indep": ("4HHB.cif",),
    "selection_mark": ("4HHB.cif",),
    "selection_panel": ("1UBQ.cif", "355D.cif"),
    "selection_shells": ("1UBQ.cif", "1EHZ.cif"),
    "session_append": ("1UBQ.cif",),
    "session_elements": ("3PTB.cif",),
    "sheet_merge": ("_traj_3ptb.pdb",),
    "sidechain_chain": ("1UBQ.cif", "1TIM.cif", "4HHB.cif"),
    "sidechain_toggle": ("1UBQ.cif", "3CHY.cif"),
    "slots": ("1UBQ.cif",),
    "splice_window": ("_traj_1tim.pdb",),
    "ss_agree": ("1AOI.cif", "1EHZ.cif", "1UBQ.cif", "2POR.cif", "3CHY.cif", "4HHB.cif"),
    "ss_axis": ("1UBQ.cif", "3CHY.cif"),
    "ss_axis_detail2": ("1UBQ.cif", "3CHY.cif"),
    "ss_every": ("GABARAP_P3.pdb",),
    "station_controls": ("1UBQ.cif",),
    "station_corners": ("1UBQ.cif",),
    "station_edges": ("1AOI.cif", "1EHZ.cif", "1UBQ.cif"),
    "station_faces": ("1UBQ.cif", "1TIM.cif", "3CHY.cif"),
    "station_foldcuts": ("1UBQ.cif",),
    "station_frames": ("_traj_1tim.pdb",),
    "station_integrated": ("_traj_1tim.pdb",),
    "station_ligand": ("_traj_3ptb.pdb",),
    "station_overlay": ("_traj_1tim.pdb",),
    "station_pixels": ("1UBQ.cif",),
    "station_restore": ("1YNE.cif",),
    "station_rows": ("1AOI.cif", "1EHZ.cif", "1UBQ.cif", "_traj_1tim.pdb"),
    "station_shader": ("1UBQ.cif",),
    "station_sidechains": ("_traj_1tim.pdb",),
    "station_stick_faces": ("_traj_3ptb.pdb",),
    "station_tail": ("_traj_1tim.pdb",),
    "station_unpinned": ("_traj_unfold.pdb",),
    "stick_topology": ("_traj_1bna.pdb", "_traj_1ehz.pdb", "_traj_1hvr.pdb", "_traj_3ptb.pdb", "_traj_patho_3chy.pdb"),
    "style_per_object": ("1UBQ.cif", "6MRR.cif"),
    "test_absolute_focus": ("4HHB.cif",),
    "topology_survey": ("1UBQ.cif",),
}

# Python tests that require numpy / gemmi / playwright beyond bare stdlib.
PY_REQUIRES = {
    "bleed": ("python", "numpy"),
    "colab": ("python", "numpy", "gemmi", "chrome"),
    "config_reads": ("python", "numpy", "gemmi"),
    "contacts_forms": ("python", "numpy", "gemmi"),
    "cyclic_bench_py": ("python", "numpy"),
    "default_object": ("python", "numpy", "gemmi", "chrome"),
    "export_html": ("python", "numpy", "gemmi", "chrome"),
    "frame_revisit": ("python", "numpy", "chrome"),
    "gpu_stick_flat": ("python", "numpy", "chrome"),
    "grid": ("python", "numpy", "gemmi"),
    "heatmap_auto": ("python", "numpy", "gemmi"),
    "heatmap_maps": ("python", "numpy", "gemmi", "chrome"),
    "junction_sp3": ("python", "numpy"),
    "live_python": ("python", "numpy"),
    "live_stream": ("python", "numpy", "gemmi", "chrome"),
    "minimal_input": ("python", "numpy", "gemmi", "chrome"),
    "na_bench_py": ("python", "numpy", "gemmi"),
    "na_table": ("python", "numpy", "gemmi"),
    "notebook_narrow": ("python", "numpy", "gemmi", "chrome"),
    "parse_ligand": ("python", "numpy", "gemmi"),
    "plddt_panel": ("python", "numpy", "gemmi", "chrome"),
    "plugin_browser": ("python", "numpy", "gemmi", "chrome"),
    "plugin_state": ("python", "numpy", "gemmi"),
    "python_multi": ("python", "numpy", "gemmi", "chrome"),
    "python_opacity": ("python", "numpy", "gemmi", "chrome"),
    "python_page": ("python", "numpy", "gemmi", "chrome"),
    "resize_reuse": ("python", "numpy", "chrome"),
    "resize_reuse_1ehz": ("python", "numpy", "chrome"),
    "selection_shells": ("python", "numpy", "gemmi", "chrome"),
    "sheet_bench_py": ("python", "numpy"),
    "slots": ("python", "numpy", "gemmi", "chrome"),
    "ss_bench_py": ("python", "numpy"),
    "state_roundtrip": ("python", "numpy"),
    "surface_gpu_bench": ("python", "numpy", "playwright"),
}

OWNER_GROUPS = {
    "bundles": {
        "bundles", "packaging", "smoke", "gpu_direct",
    },
    "plugins": {
        "plugin_seam", "plugin_state", "plugin_browser",
    },
    "loaders": {
        "bcif", "loaders", "worker_pool", "chain_order", "covalent_links",
        "short_peptide", "unknown_nucleotides", "sidechain_chain", "parse_ligand",
        "disulfides",
    },
    "surface": {
        "surface_mesher", "surface_bench", "surface_gpu_bench", "layers_browser",
        "showcase_sync_browser", "halo_partial", "opacity", "opacity_2d",
        "python_opacity",
    },
    "camera": {
        "camera_state", "focus_mode", "focus_cost", "focus_faces", "focus_pixels",
        "focus_rebuilds", "test_absolute_focus", "multi_frame_fit", "resize_reuse",
        "resize_reuse_1ehz", "scale_indep", "render_page", "embed_follow",
        "fullscreen_host", "export_html", "save_multi",
    },
    "python": {
        "config", "config_reads", "contacts_forms", "grid", "heatmap_auto",
        "live_python", "live_stream", "minimal_input", "notebook_narrow",
        "colab", "python_multi", "python_page", "state_roundtrip",
    },
    "panels": {
        "heatmap_maps", "heatmap_names", "heatmap_objects", "heatmap_resize_paint",
        "heatmap_resolve", "heatmap_visibility", "msa_paired", "msa_paired_ui",
        "panel", "panel_drag", "panel_idle", "plddt_override", "plddt_panel",
        "play_stop", "selection_mark", "selection_panel", "selection_shells",
        "sequence", "slots", "strip_flash", "strip_host",
    },
    "renderer": {
        "align", "align_objects", "copy_selection", "cut_ligands", "default_object",
        "embed", "frame_policy", "frame_revisit", "hidden_reload", "hover_echo",
        "interaction", "lifetime_browser", "load_work", "mobile_layout",
        "multi_object", "multi_step", "named_object", "nucleic_multi",
        "object_reload", "pair_append", "pick_empty", "session_append",
        "session_elements", "sidechain_toggle", "style_per_object",
        "against_baseline",
    },
    "workflow": {
        "index", "paths", "lift",
    },
}

GATE_ALL = frozenset({
    "bundles", "surface_mesher", "worker_pool", "camera_state", "smoke", "bcif",
    "loaders", "packaging", "layers_browser", "showcase_sync_browser", "lifetime_browser",
})
GATE_FAST = frozenset({
    "bundles", "surface_mesher", "worker_pool", "camera_state", "smoke", "bcif",
    "loaders", "packaging",
})

NODE_JS_IDS = (
    "interaction", "smoke", "sequence", "copy_selection", "sidechain_chain",
    "covalent_links", "short_peptide", "chain_order", "unknown_nucleotides",
    "na_frame", "align", "paint_trace", "cartoon_station", "station_faces",
    "math", "config", "msa_paired", "heatmap_resolve", "cyclic_partner",
    "cyclic_bench", "plugin_seam", "surface_mesher", "camera_state", "bcif",
    "worker_pool", "bundles", "loaders",
)

NODE_PY_IDS = (
    "packaging", "heatmap_auto", "grid", "config_reads", "live_python",
    "parse_ligand", "contacts_forms", "plugin_state", "index", "paths",
    "state_roundtrip",
)

UI_IDS = (
    "pick_empty", "selection_mark", "richardson_tint", "colour_centre",
    "element_halves", "focus_mode", "hover_echo", "heatmap_objects",
    "heatmap_visibility", "hidden_reload", "cut_ligands", "sidechain_toggle",
    "mixed_sidechains", "session_elements", "station_restore", "nucleic_multi",
    "save_multi", "selection_panel", "minimal_input", "object_reload",
    "python_page", "python_multi", "style_per_object", "align_objects",
    "embed", "panel", "msa_paired_ui", "selection_shells", "mobile_layout",
    "notebook_narrow", "play_stop", "heatmap_maps", "heatmap_names",
    "heatmap_resize_paint", "render_page", "frame_policy", "embed_follow",
    "strip_host", "strip_flash", "fullscreen_host", "slots", "session_append",
    "plddt_panel", "opacity_2d", "pair_append", "live_stream", "multi_object",
    "multi_frame_fit", "colab",
)

GPU_IDS = (
    "ss_every", "multi_step", "gpu_recolour", "gpu_mesh_reuse", "gpu_tube_reuse",
    "gpu_mixed_style", "gpu_stick_flat", "disulfides", "sequence_connectivity",
    "dev_rebuild_light", "colour_repaint", "station_shader", "station_corners",
    "station_pixels", "station_frames", "station_ligand", "station_tail",
    "chainbreak_hysteresis", "station_foldcuts", "station_overlay",
    "station_sidechains", "plugin_browser", "topology_survey", "station_controls",
    "rebuild_actions", "rebuild_returns", "render_counts", "diffusion_connectivity",
    "pick_index", "halo_partial", "load_work", "station_unpinned", "panel_idle",
    "frame_share", "colour_cache", "ss_agree", "splice_window", "station_rows",
    "station_edges", "sheet_merge", "weld_open", "stick_topology", "outline_sync",
    "station_stick_faces", "panel_drag", "capture_once", "arrow_rebuilds",
    "ss_arrow_shape", "arrow_faces_2d", "ss_axis", "resize_reuse",
    "frame_revisit", "export_html", "opacity", "default_object",
    "python_opacity", "named_object", "gpu_direct", "layers_browser",
    "showcase_sync_browser", "lifetime_browser",
)

# Standalone tool scripts & libraries (not run as part of node/ui/gpu suites).
TOOL_SPECS = (
    ("against_baseline", "against_baseline.py", "python", ["python3", "tests/against_baseline.py"]),
    ("anim_profile", "anim_profile.py", "python", ["python3", "tests/anim_profile.py"]),
    ("bench", "bench.js", "node", ["node", "tests/bench.js"]),
    ("bleed", "bleed.py", "python", ["python3", "tests/bleed.py"]),
    ("cyclic_bench_py", "cyclic_bench.py", "python", ["python3", "tests/cyclic_bench.py"]),
    ("edge_phases", "edge_phases.py", "python", ["python3", "tests/edge_phases.py"]),
    ("focus_cost", "focus_cost.py", "python", ["python3", "tests/focus_cost.py"]),
    ("focus_faces", "focus_faces.py", "python", ["python3", "tests/focus_faces.py"]),
    ("focus_pixels", "focus_pixels.py", "python", ["python3", "tests/focus_pixels.py"]),
    ("focus_rebuilds", "focus_rebuilds.py", "python", ["python3", "tests/focus_rebuilds.py"]),
    ("gpu3d_core", "gpu3d_core.js", "library", None),
    ("gpu_bench", "gpu_bench.py", "browser-gpu", ["python3", "tests/gpu_bench.py", "4UG0.cif"]),
    ("gpu_prototype", "gpu_prototype.js", "node", ["node", "tests/gpu_prototype.js"]),
    ("junction_math", "junction_math.py", "python", ["python3", "tests/junction_math.py"]),
    ("junction_sp3", "junction_sp3.py", "python", ["python3", "tests/junction_sp3.py"]),
    ("lift", "lift.js", "library", None),
    ("na_axis", "na_axis.js", "node", ["node", "tests/na_axis.js"]),
    ("na_bench", "na_bench.js", "node", ["node", "tests/na_bench.js"]),
    ("na_bench_py", "na_bench.py", "python", ["python3", "tests/na_bench.py"]),
    ("na_table", "na_table.py", "python", ["python3", "tests/na_table.py"]),
    ("paint_order_audit", "paint_order_audit.js", "node", ["node", "tests/paint_order_audit.js"]),
    ("paint_order_bench", "paint_order_bench.js", "node", ["node", "tests/paint_order_bench.js"]),
    ("plddt_override", "plddt_override.py", "browser-ui", ["python3", "tests/plddt_override.py"]),
    ("ribbon_bypass", "ribbon_bypass.py", "python", ["python3", "tests/ribbon_bypass.py"]),
    ("scale_indep", "scale_indep.py", "python", ["python3", "tests/scale_indep.py"]),
    ("sheet_bench", "sheet_bench.js", "node", ["node", "tests/sheet_bench.js"]),
    ("sheet_bench_py", "sheet_bench.py", "python", ["python3", "tests/sheet_bench.py"]),
    ("ss_bench", "ss_bench.js", "node", ["node", "tests/ss_bench.js"]),
    ("ss_bench_py", "ss_bench.py", "python", ["python3", "tests/ss_bench.py"]),
    ("ss_legacy", "ss_legacy.js", "library", None),
    ("ss_tune", "ss_tune.js", "node", ["node", "tests/ss_tune.js"]),
    ("station_integrated", "station_integrated.py", "python", ["python3", "tests/station_integrated.py"]),
    ("surface_bench", "surface_bench.js", "node", ["node", "tests/surface_bench.js", "--check-ref", "tests/baselines/surface_cpu_baseline.json"]),
    ("surface_gpu_bench", "surface_gpu_bench.py", "python", ["python3", "tests/surface_gpu_bench.py"]),
    ("test_absolute_focus", "test_absolute_focus.py", "browser-gpu", ["python3", "tests/test_absolute_focus.py"]),
)


def _owner_of(tid):
    for owner, names in OWNER_GROUPS.items():
        if tid in names:
            return owner
    return "cartoon"


def _make_entry(tid, filename, lane, command, runtime, extra_args=None):
    serial = (lane == "gpu") or (tid == "colab")
    if tid in PY_REQUIRES:
        requires = PY_REQUIRES[tid]
    elif runtime == "node":
        requires = ("node",)
    elif runtime in ("browser-ui", "browser-gpu"):
        requires = ("python", "chrome")
    elif runtime == "python":
        requires = ("python",)
    else:
        requires = ()
    default_timeout = 30 if lane in ("node", "tool") else (60 if lane == "gpu" else 40)
    fixtures = FIXTURES_MAP.get(tid, ())
    if filename == "gpu_prototype.js" or filename == "bench.js":
        requires = requires + ("playwright",)
    restrictions = {
        "serial": serial,
        "requires": requires,
        "timeout": TIMEOUT_OVERRIDES.get(tid, default_timeout),
        "gate": tid in GATE_ALL,
        "gate_fast": tid in GATE_FAST,
        "build_hint": BUILD_HINTS.get(tid),
        "legacy_note": LEGACY_NODE_NOTES.get(tid),
    }
    return {
        "id": tid,
        "file": filename,
        "owner": _owner_of(tid),
        "lane": lane,
        "command": list(command) if command else None,
        "fixtures": tuple(fixtures),
        "runtime": runtime,
        "restrictions": restrictions,
    }


def _build_tests():
    out = []
    for tid in NODE_JS_IDS:
        cmd = ["node", f"tests/{tid}.js"]
        out.append(_make_entry(tid, f"{tid}.js", "node", cmd, "node"))
    for tid in NODE_PY_IDS:
        cmd = ["python3", f"tests/{tid}.py"]
        if tid == "index":
            cmd.append("--check")
        out.append(_make_entry(tid, f"{tid}.py", "node", cmd, "python"))
    for tid in UI_IDS:
        cmd = ["python3", f"tests/{tid}.py"]
        if tid == "multi_object":
            cmd.extend(["1BBH.cif", "1EHZ.cif"])
        out.append(_make_entry(tid, f"{tid}.py", "ui", cmd, "browser-ui"))
    for tid in GPU_IDS:
        out.append(_make_entry(tid, f"{tid}.py", "gpu", ["python3", f"tests/{tid}.py"], "browser-gpu"))
    # Parameterized variants from the serial GPU lane.
    out.append(_make_entry(
        "resize_reuse_1ehz", "resize_reuse.py", "gpu",
        ["python3", "tests/resize_reuse.py", "1EHZ.cif"], "browser-gpu",
    ))
    out.append(_make_entry(
        "ss_axis_detail2", "ss_axis.py", "gpu",
        ["python3", "tests/ss_axis.py", "--detail=2"], "browser-gpu",
    ))
    for tid, filename, runtime, cmd in TOOL_SPECS:
        out.append(_make_entry(tid, filename, "tool", cmd, runtime))
    return out


TESTS = _build_tests()


def all_test_files():
    """Return every non-helper test/tool filename in tests/*.py and tests/*.js."""
    files = []
    for p in sorted(glob.glob(os.path.join(TESTS_DIR, "*.py"))
                    + glob.glob(os.path.join(TESTS_DIR, "*.js"))):
        bn = os.path.basename(p)
        stem = bn.rsplit(".", 1)[0]
        if stem in HELPERS or stem.startswith("make_"):
            continue
        files.append(bn)
    return files


def index_rows():
    """Return (filename, lane) pairs derived directly from TESTS for tests/index.py."""
    primary = {}
    for entry in TESTS:
        fn = entry["file"]
        if fn not in primary:
            primary[fn] = entry["lane"]
    return sorted(primary.items())


def for_lane(lane):
    if lane == "all":
        return [t for t in TESTS if t["lane"] in ("node", "ui", "gpu")]
    if lane == "gate":
        return [t for t in TESTS if t["restrictions"]["gate"]]
    if lane == "gate-fast":
        return [t for t in TESTS if t["restrictions"]["gate_fast"]]
    return [t for t in TESTS if t["lane"] == lane]


def by_owner(owner):
    return [t for t in TESTS if t["owner"] == owner]


def by_id(tid):
    for t in TESTS:
        if t["id"] == tid:
            return t
    raise KeyError(f"Unknown test id: {tid}")


def validate():
    seen_ids = set()
    covered_files = set()
    errors = []
    for t in TESTS:
        if t["id"] in seen_ids:
            errors.append(f"duplicate test id: {t['id']}")
        seen_ids.add(t["id"])
        covered_files.add(t["file"])
        if not os.path.exists(os.path.join(TESTS_DIR, t["file"])):
            errors.append(f"{t['id']} names missing file tests/{t['file']}")
        if t["lane"] not in ("node", "ui", "gpu", "tool"):
            errors.append(f"{t['id']} has invalid lane {t['lane']!r}")
    disk_files = set(all_test_files())
    missing = sorted(disk_files - covered_files)
    extra = sorted(covered_files - disk_files)
    if missing:
        errors.append("tests missing from tests/inventory.py: " + ", ".join(missing))
    if extra:
        errors.append("tests/inventory.py lists removed/helper files: " + ", ".join(extra))
    return errors


if __name__ == "__main__":
    errs = validate()
    if "--check" in sys.argv:
        if errs:
            for e in errs:
                print("FAIL:", e)
            sys.exit(1)
        print(f"inventory: ok ({len(TESTS)} entries covering {len(all_test_files())} files)")
        sys.exit(0)
    if errs:
        for e in errs:
            print("FAIL:", e, file=sys.stderr)
        sys.exit(1)
    by_lane = {}
    for t in TESTS:
        by_lane.setdefault(t["lane"], []).append(t)
    for lane in ("node", "ui", "gpu", "tool"):
        items = by_lane.get(lane, [])
        serial_n = sum(1 for t in items if t["restrictions"]["serial"])
        print(f"{lane:5s}: {len(items):3d} entries ({serial_n} serial)")
