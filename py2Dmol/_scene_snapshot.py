"""Internal scene snapshot projection and validated loading for py2Dmol.

Owns scene-level projection for ``save_state`` and static HTML bootstrap, plus
validated decode into a temporary scene before mutating a destination viewer.
"""

import copy
from typing import Any, Callable, Dict, List, Optional, Sequence, Tuple

import numpy as np

from ._frame_codec import (
    REDUNDANT_OBJECT_FIELDS,
    decode_saved_frame,
    map_cap,
    project_saved_frame,
    project_static_frame,
)

STATE_VERSIONS: Tuple[str, ...] = ("2.0",)

RENDER_STATE_KEYS: Tuple[Tuple[str, str], ...] = (
    ("style", "style"),
    ("preset", "preset"),
    ("thickness", "thickness"),
    ("detail", "detail"),
    ("smooth", "smooth"),
    ("arrows", "arrows"),
    ("sheet_flat", "sheet_flat"),
    ("pencil", "pencil"),
    ("highlight", "highlight"),
    ("outline_tint", "outline_tint"),
    ("outline", "outline_mode"),
    ("width", "line_width"),
    ("shade", "shade"),
    ("shadow", "shadow_enabled"),
    ("ortho", "ortho_slider_value"),
)

_OBJECT_META_KEYS: Tuple[str, ...] = (
    "scatter_config",
    "contacts",
    "bonds",
    "color",
    "sse",
    "pairs",
    "opacity",
    "rotation_matrix",
    "center",
)


def normalize_slots(spec: Any) -> Optional[Dict[str, Any]]:
    """Normalize slot layouts into ``{"views": [...], "count": n or None}``."""
    if spec is None:
        return None
    if isinstance(spec, dict) and ("views" in spec or "count" in spec):
        return {
            "views": list(spec.get("views") or []),
            "count": spec.get("count"),
        }
    if isinstance(spec, dict):
        views: List[Any] = []
        count: Optional[int] = None
        for i, key in enumerate(("big", "small")):
            val = spec.get(key)
            if val is False or val == "none":
                count = i
                views.append(None)
            else:
                views.append(val)
        while views and views[-1] is None:
            views.pop()
        return {"views": views, "count": count}
    if isinstance(spec, (list, tuple)):
        return {"views": list(spec), "count": None}
    return {"views": [spec], "count": None}


def detect_redundant_fields(frames: Sequence[Dict[str, Any]]) -> Dict[str, Any]:
    """Detect frame fields that are identical across all frames in an object."""
    if not frames:
        return {}

    redundant: Dict[str, Any] = {}
    for field in ("chains", "position_types", "bonds"):
        if field not in REDUNDANT_OBJECT_FIELDS and field not in ("chains", "position_types", "bonds"):
            continue
        if not any(field in frame and frame[field] is not None for frame in frames):
            continue

        first_value = frames[0].get(field)
        if first_value is None:
            continue

        if all(
            field in frame and frame[field] == first_value
            for frame in frames
        ):
            redundant[field] = first_value

    return redundant


def resolve_current_object(
    objects: Sequence[Dict[str, Any]],
    current_object_data: Any,
) -> Optional[Dict[str, Any]]:
    """Return the object dict matching ``current_object_data``, or last object."""
    if current_object_data is not None:
        for obj in objects:
            if obj.get("frames") is current_object_data:
                return obj
    return objects[-1] if objects else None


def resolve_current_object_name(
    objects: Sequence[Dict[str, Any]],
    current_object_data: Any,
) -> Optional[str]:
    """Return the active object's name for ``save_state`` / ``viewer_state``."""
    active = resolve_current_object(objects, current_object_data)
    return active.get("name") if active is not None else None


def any_frame_has_map(objects: Sequence[Dict[str, Any]]) -> bool:
    """Return True if any frame across ``objects`` carries ``maps`` or ``pae``."""
    for obj in objects:
        for frame in obj.get("frames", []):
            if frame.get("maps") or frame.get("pae") is not None:
                return True
    return False


def backfill_missing_config_sections(
    config: Dict[str, Any],
    default_config: Dict[str, Any],
) -> Dict[str, Any]:
    """Ensure standard dict config sections exist even on sparse saved configs."""
    for section, default_val in default_config.items():
        if isinstance(default_val, dict):
            existing = config.get(section)
            if not isinstance(existing, dict):
                config[section] = copy.deepcopy(default_val)
    return config


def sync_viewer_settings_to_config(
    viewer: Any,
    config: Dict[str, Any],
    *,
    mark_sent: bool = False,
) -> None:
    """Sync durable viewer-level settings into ``config`` before save or HTML."""
    clip = viewer._clip
    if clip is not None:
        config["clip"] = copy.deepcopy(clip)
    else:
        config.pop("clip", None)
    if mark_sent:
        viewer._sent_clip = copy.deepcopy(clip)

    if config.get("multi") and viewer.objects:
        viewer._shown_objects = [o["name"] for o in viewer.objects]
    shown_objects = viewer._shown_objects
    if shown_objects is not None:
        config["shown_objects"] = list(shown_objects)
    else:
        config.pop("shown_objects", None)
    if mark_sent:
        viewer._sent_shown_objects = copy.deepcopy(shown_objects)

    focus = viewer._focus
    if focus is not None:
        config["focus"] = copy.deepcopy(focus)
    else:
        config.pop("focus", None)
    if mark_sent:
        viewer._sent_focus = copy.deepcopy(focus)

    sidechains = viewer._sidechains
    if sidechains:
        config["sidechains"] = copy.deepcopy(sidechains)
    else:
        config.pop("sidechains", None)
    if mark_sent:
        viewer._sent_sidechains = len(sidechains)

    slots = viewer._slots
    if slots is not None:
        config["slots"] = copy.deepcopy(slots)
    else:
        config.pop("slots", None)
    if mark_sent:
        viewer._sent_slots = copy.deepcopy(slots)


def project_static_objects(static_data: Sequence[Dict[str, Any]]) -> List[Dict[str, Any]]:
    """Project internal objects into serialized static HTML object payloads."""
    serialized_objects: List[Dict[str, Any]] = []
    for py_obj in static_data:
        if not py_obj.get("frames") and not any(
            py_obj.get(key) for key in _OBJECT_META_KEYS
        ):
            continue

        light_frames: List[Dict[str, Any]] = []
        prev: Dict[str, Any] = {}

        for frame_idx, frame in enumerate(py_obj.get("frames", [])):
            if "coords" not in frame or not frame["coords"]:
                continue
            light_frames.append(project_static_frame(frame, prev, frame_idx))

        obj_to_serialize = {
            "name": py_obj.get("name"),
            "frames": light_frames,
        }

        if light_frames:
            first_frame = light_frames[0]
            if "chains" in first_frame and first_frame["chains"] is not None:
                obj_to_serialize["chains"] = first_frame["chains"]
            if "position_types" in first_frame and first_frame["position_types"] is not None:
                obj_to_serialize["position_types"] = first_frame["position_types"]

        if "rotation_matrix" in py_obj and py_obj["rotation_matrix"] is not None:
            obj_to_serialize["rotation_matrix"] = py_obj["rotation_matrix"]
        if "center" in py_obj and py_obj["center"] is not None:
            obj_to_serialize["center"] = py_obj["center"]

        if "contacts" in py_obj and py_obj["contacts"] is not None and len(py_obj["contacts"]) > 0:
            obj_to_serialize["contacts"] = py_obj["contacts"]

        if "bonds" in py_obj and py_obj["bonds"] is not None and len(py_obj["bonds"]) > 0:
            obj_to_serialize["bonds"] = py_obj["bonds"]

        if "color" in py_obj and py_obj["color"] is not None:
            obj_to_serialize["color"] = py_obj["color"]

        if py_obj.get("sse"):
            obj_to_serialize["sse"] = {str(k): v for k, v in py_obj["sse"].items()}
        if py_obj.get("pairs"):
            obj_to_serialize["pairs"] = {str(k): v for k, v in py_obj["pairs"].items()}
        if py_obj.get("opacity"):
            obj_to_serialize["opacity"] = {str(k): v for k, v in py_obj["opacity"].items()}

        if py_obj.get("frame_policy"):
            obj_to_serialize["frame_policy"] = py_obj["frame_policy"]

        if "scatter_config" in py_obj and py_obj["scatter_config"] is not None:
            obj_to_serialize["scatter_config"] = py_obj["scatter_config"]

        serialized_objects.append(obj_to_serialize)

    return serialized_objects


def project_save_snapshot(
    viewer: Any,
    *,
    render_state_keys: Sequence[Tuple[str, str]] = RENDER_STATE_KEYS,
) -> Dict[str, Any]:
    """Project the viewer scene into a version 2.0 JSON-serializable state dict."""
    objects: List[Dict[str, Any]] = []
    for obj in viewer.objects:
        frames = [project_saved_frame(frame) for frame in obj["frames"]]

        redundant_fields = detect_redundant_fields(frames)
        for frame in frames:
            for field in redundant_fields:
                if field in frame and frame[field] == redundant_fields[field]:
                    del frame[field]

        obj_to_serialize: Dict[str, Any] = {
            "name": obj["name"],
            "frames": frames,
        }
        obj_to_serialize.update(redundant_fields)

        if "contacts" in obj and obj["contacts"]:
            obj_to_serialize["contacts"] = obj["contacts"]
        if "bonds" in obj and obj["bonds"]:
            obj_to_serialize["bonds"] = obj["bonds"]
        if obj.get("color") is not None:
            obj_to_serialize["color"] = obj["color"]
        if obj.get("sse"):
            obj_to_serialize["sse"] = {str(k): v for k, v in obj["sse"].items()}
        if obj.get("pairs"):
            obj_to_serialize["pairs"] = {str(k): v for k, v in obj["pairs"].items()}
        if obj.get("opacity"):
            obj_to_serialize["opacity"] = {str(k): v for k, v in obj["opacity"].items()}
        if obj.get("frame_policy"):
            obj_to_serialize["frame_policy"] = obj["frame_policy"]
        if "scatter_config" in obj and obj["scatter_config"] is not None:
            obj_to_serialize["scatter_config"] = obj["scatter_config"]
        if "scatter_metadata" in obj and obj["scatter_metadata"] is not None:
            obj_to_serialize["scatter_metadata"] = obj["scatter_metadata"]
        objects.append(obj_to_serialize)

    sync_viewer_settings_to_config(viewer, viewer.config, mark_sent=False)
    current_name = resolve_current_object_name(viewer.objects, viewer._current_object_data)
    rendering = viewer.config.get("rendering") or {}
    color_cfg = viewer.config.get("color") or {}
    viewer_state: Dict[str, Any] = {
        "current_object_name": current_name,
        "color_mode": color_cfg.get("mode"),
        "colorblind_mode": color_cfg.get("colorblind"),
    }
    for cfg_key, state_key in render_state_keys:
        viewer_state[state_key] = rendering.get(cfg_key)

    state_data: Dict[str, Any] = {
        "version": "2.0",
        "config": viewer.config,
        "objects": objects,
        "current_object": current_name,
        "viewer_state": viewer_state,
    }
    if viewer._plugins:
        state_data["plugins"] = copy.deepcopy(viewer._plugins)
    return state_data


def decode_state_snapshot(
    state_data: Any,
    *,
    receiver_config: Dict[str, Any],
    default_config: Dict[str, Any],
    render_state_keys: Sequence[Tuple[str, str]] = RENDER_STATE_KEYS,
    warn: Callable[[str], None] = print,
) -> Dict[str, Any]:
    """Validate and decode a saved state payload into a temporary scene dict.

    Does not mutate ``receiver_config`` or any destination viewer fields.
    """
    if not isinstance(state_data, dict):
        raise ValueError(
            f"the file holds a JSON {type(state_data).__name__}, not a state object"
        )
    version = state_data.get("version")
    if version is not None and version not in STATE_VERSIONS:
        raise ValueError(
            f"it is format version {version!r}, and this py2Dmol reads"
            f" version{'s' if len(STATE_VERSIONS) > 1 else ''}"
            f" {', '.join(STATE_VERSIONS)} and files with no version"
        )

    config: Optional[Dict[str, Any]] = None
    viewer_fields: Optional[Tuple[Any, Any, Any, Any, List[Any]]] = None
    if "config" in state_data:
        raw_config = state_data["config"]
        if not isinstance(raw_config, dict):
            raise ValueError("'config' is not an object")
        config = copy.deepcopy(raw_config)
        # Destination keeps its own viewer_id so two viewers loading one file
        # never collide on DOM ids or BroadcastChannels.
        config["viewer_id"] = receiver_config.get("viewer_id")
        backfill_missing_config_sections(config, default_config)

        viewer_fields = (
            copy.deepcopy(config.get("clip")),
            copy.deepcopy(config.get("shown_objects")),
            copy.deepcopy(config.get("focus")),
            normalize_slots(config.get("slots")),
            copy.deepcopy(config.get("sidechains") or []),
        )
        rend = config.setdefault("rendering", {})
        if rend.get("style") == "richardson":
            rend["style"] = "cartoon"
            rend.setdefault("preset", "richardson")
        elif rend.get("style") == "ribbon":
            rend["style"] = "tube"

    vs = state_data.get("viewer_state")
    if isinstance(vs, dict):
        if config is None:
            config = copy.deepcopy(receiver_config)
            backfill_missing_config_sections(config, default_config)
        rend = config.setdefault("rendering", {})
        color_cfg = config.setdefault("color", {})
        for cfg_key, state_key in render_state_keys:
            if vs.get(state_key) is not None:
                rend[cfg_key] = vs[state_key]
        if vs.get("color_mode") is not None:
            color_cfg["mode"] = vs["color_mode"]
        if vs.get("colorblind_mode") is not None:
            color_cfg["colorblind"] = vs["colorblind_mode"]

    effective_cfg = config if config is not None else receiver_config
    effective_cap = map_cap(effective_cfg)
    overlay_enabled = bool((effective_cfg.get("overlay") or {}).get("enabled"))

    raw_objects = state_data.get("objects")
    if raw_objects is not None and not isinstance(raw_objects, list):
        raise ValueError("'objects' is not a list")

    decoded_objects: List[Dict[str, Any]] = []
    for obj_data in raw_objects or []:
        if (
            not isinstance(obj_data, dict)
            or not obj_data.get("name")
            or not obj_data.get("frames")
        ):
            warn(f"Warning: Skipping invalid object in state file: {obj_data}")
            continue

        obj_name = obj_data["name"]
        obj_defaults = {
            key: obj_data[key]
            for key in ("chains", "position_types")
            if key in obj_data
        }
        frames: List[Dict[str, Any]] = []

        for i, frame_data in enumerate(obj_data["frames"]):
            try:
                decoded = decode_saved_frame(
                    frame_data,
                    object_defaults=obj_defaults,
                    map_cap_val=effective_cap,
                    warn=warn,
                )
                if decoded is not None:
                    frames.append(decoded)
            except (ValueError, TypeError, KeyError, AttributeError, IndexError) as exc:
                raise ValueError(f"object {obj_name!r}, frame {i}: {exc}") from exc

        target: Dict[str, Any] = {
            "name": obj_name,
            "frames": frames,
            "contacts": None,
            "bonds": None,
            "color": None,
            "scatter_config": obj_data.get("scatter_config"),
        }

        try:
            if "contacts" in obj_data:
                target["contacts"] = obj_data["contacts"]
            if "bonds" in obj_data:
                target["bonds"] = obj_data["bonds"]
            if "color" in obj_data:
                target["color"] = obj_data["color"]
            if obj_data.get("sse"):
                target["sse"] = {int(k): v for k, v in obj_data["sse"].items()}
            if obj_data.get("pairs"):
                target["pairs"] = {int(k): int(v) for k, v in obj_data["pairs"].items()}
            if obj_data.get("opacity"):
                target["opacity"] = {
                    int(k): float(v) for k, v in obj_data["opacity"].items()
                }
            if obj_data.get("frame_policy"):
                target["frame_policy"] = obj_data["frame_policy"]
            if "rotation_matrix" in obj_data and obj_data["rotation_matrix"] is not None:
                target["rotation_matrix"] = copy.deepcopy(obj_data["rotation_matrix"])
            if "center" in obj_data and obj_data["center"] is not None:
                target["center"] = copy.deepcopy(obj_data["center"])
            elif overlay_enabled and len(frames) > 1:
                all_coords = [np.asarray(f["coords"], dtype=float) for f in frames]
                target["center"] = np.vstack(all_coords).mean(axis=0).tolist()

            scatter_cfg = obj_data.get("scatter_config")
            if not scatter_cfg and obj_data.get("scatter_metadata"):
                scatter_cfg = obj_data["scatter_metadata"]
            if scatter_cfg:
                target["scatter_config"] = scatter_cfg
        except (ValueError, TypeError, KeyError, AttributeError, IndexError) as exc:
            raise ValueError(f"object {obj_name!r}: {exc}") from exc

        decoded_objects.append(target)

    wanted_current = state_data.get("current_object")
    if wanted_current is None and isinstance(vs, dict):
        wanted_current = vs.get("current_object_name")

    current_frames: Optional[List[Dict[str, Any]]] = None
    if wanted_current is not None:
        for obj in decoded_objects:
            if obj.get("name") == wanted_current:
                current_frames = obj["frames"]
                break
    if current_frames is None and decoded_objects:
        current_frames = decoded_objects[-1]["frames"]

    plugins: Dict[str, Any] = {}
    raw_plugins = state_data.get("plugins")
    if isinstance(raw_plugins, dict):
        for pname, pdata in raw_plugins.items():
            plugins[pname] = copy.deepcopy(pdata)

    return {
        "objects": decoded_objects,
        "current": current_frames,
        "config": config,
        "viewer_fields": viewer_fields,
        "plugins": plugins,
    }
