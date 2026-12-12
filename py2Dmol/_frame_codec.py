"""Internal frame codec for py2Dmol.

Owns the canonical frame field table (wire spelling, scope, clear/inherit rules,
and precision), single-pass user input normalization, saved-frame / wire decoding,
frame projections for static HTML and state snapshots, and sparse
``frame_colors_patch`` delta generation.
"""

import base64
import math
from typing import Any, Dict, Iterable, List, Optional, Sequence, Tuple

import numpy as np

# ---------------------------------------------------------------------------
# Color vocabulary and normalization
# ---------------------------------------------------------------------------

VALID_COLOR_MODES = {
    "chain",
    "plddt",
    "rainbow",
    "auto",
    "entropy",
    "deepmind",
    "ss",
    "hydrophobicity",
}


def normalize_color(color: Any) -> Optional[Dict[str, Any]]:
    """Normalize a color specification into ``{"type": ..., "value": ...}``."""
    if color is None:
        return None
    if isinstance(color, dict):
        if "type" in color and "value" in color:
            return color
        return {"type": "advanced", "value": color}
    color_str = str(color).lower()
    if color_str in VALID_COLOR_MODES:
        return {"type": "mode", "value": color_str}
    return {"type": "literal", "value": color}


def strip_advanced_color(holder: Dict[str, Any], advanced_color: Dict[str, Any]) -> None:
    """Remove chain/position keys in ``advanced_color`` from ``holder["color"]``."""
    existing = holder.get("color")
    if not existing or existing.get("type") != "advanced":
        holder["color"] = None
        return
    value = existing.get("value", {})
    for key in ("chain", "position"):
        if key not in advanced_color:
            continue
        target = value.get(key)
        if not isinstance(target, dict):
            continue
        for k in advanced_color[key]:
            target.pop(k, None)
            target.pop(str(k), None)
            if isinstance(k, str) and k.isdigit():
                target.pop(int(k), None)
        if not target:
            value.pop(key, None)
    holder["color"] = {"type": "advanced", "value": value} if value else None


# ---------------------------------------------------------------------------
# Residue x residue map codec
# ---------------------------------------------------------------------------

MAP_LIMITS = {"pae": (0.0, 255.0 / 8.0), "contact": (0.0, 1.0)}
MAP_LIMITS_DEFAULT = (0.0, 1.0)


def map_cap(config: Optional[Dict[str, Any]]) -> int:
    """Return the maximum grid width for downsampled 2D maps."""
    cfg = config or {}
    box = cfg.get("heatmap") or cfg.get("pae") or {}
    return max(int(box.get("size") or 300), 256)


def downsample_square(arr: np.ndarray, k: int) -> np.ndarray:
    """Area-average downsample an ``n x n`` uint8 matrix to ``k x k`` (``k < n``)."""
    n = arr.shape[0]
    bounds = (np.arange(k + 1) * n) // k
    counts = np.diff(bounds).astype(np.float64)
    rows = np.add.reduceat(arr.astype(np.uint32), bounds[:-1], axis=0) / counts[:, None]
    cells = np.add.reduceat(rows, bounds[:-1], axis=1) / counts[None, :]
    return np.clip(np.round(cells), 0, 255).astype(np.uint8)


def encode_map(matrix: Any, vmin: float, vmax: float, cap: int) -> Tuple[str, int]:
    """Encode a 2D numeric matrix as ``(base64_uint8, residue_count)``."""
    arr = np.asarray(matrix, dtype=float)
    span = (vmax - vmin) or 1.0
    scaled = np.clip(np.round((arr - vmin) / span * 255.0), 0, 255).astype(np.uint8)
    n = int(scaled.shape[0])
    if n > cap:
        scaled = downsample_square(scaled, cap)
    return base64.b64encode(scaled.flatten().tobytes()).decode("ascii"), n


def validate_saved_matrix(data: str, what: str) -> str:
    """Validate that ``data`` is base64 text of a non-empty square byte matrix."""
    try:
        raw = base64.b64decode(data, validate=True)
    except ValueError as exc:
        raise ValueError(f"{what} is not base64 text ({exc})") from None
    side = math.isqrt(len(raw))
    if not raw or side * side != len(raw):
        raise ValueError(
            f"{what} holds {len(raw)} bytes, which is not a square matrix"
        )
    return data


def is_flat_number_list(data: Any) -> bool:
    """Return True if ``data`` is a non-empty flat list of scalar values."""
    return (
        isinstance(data, list)
        and len(data) > 0
        and not isinstance(data[0], (list, tuple, dict, str))
    )


def flat_bytes_to_base64(data: List[Any], what: str) -> str:
    """Validate a flat list of 0..255 byte ints and encode as base64 text."""
    try:
        arr = np.asarray(data, dtype=float)
    except (TypeError, ValueError):
        arr = None
    if (
        arr is None
        or arr.ndim != 1
        or not np.all(np.isfinite(arr))
        or np.any(arr != np.round(arr))
        or arr.min() < 0
        or arr.max() > 255
    ):
        raise ValueError(
            f"{what} is a flat list that is not bytes (whole numbers from 0 to 255)"
        )
    text = base64.b64encode(arr.astype(np.uint8).tobytes()).decode("ascii")
    return validate_saved_matrix(text, what)


def validate_saved_count(value: Any, what: str) -> int:
    """Validate a positive integer residue count (``pae_n`` or map ``n``)."""
    try:
        n = int(value)
    except (TypeError, ValueError, OverflowError):
        n = None
    if isinstance(value, bool) or n is None or n != value or n < 1:
        raise ValueError(f"{what} must be a whole number above zero, got {value!r}")
    return n


# ---------------------------------------------------------------------------
# Canonical frame field table
# ---------------------------------------------------------------------------

FRAME_FIELD_TABLE: Tuple[Dict[str, Any], ...] = (
    {
        "name": "coords",
        "wire": "coords",
        "scope": "frame",
        "inherit": "none",
        "clear": "required",
        "precision": "float:2dp",
        "save": True,
        "static_object_fallback": None,
    },
    {
        "name": "name",
        "wire": "name",
        "scope": "frame",
        "inherit": "none",
        "clear": "omit",
        "precision": "str",
        "save": True,
        "static_object_fallback": None,
    },
    {
        "name": "plddts",
        "wire": "plddts",
        "scope": "frame",
        "inherit": "frame",
        "clear": "send_none",
        "precision": "int:0dp",
        "save": True,
        "static_object_fallback": None,
    },
    {
        "name": "position_names",
        "wire": "position_names",
        "scope": "frame",
        "inherit": "frame",
        "clear": "omit",
        "precision": "list[str]",
        "save": True,
        "static_object_fallback": None,
    },
    {
        "name": "residue_numbers",
        "wire": "residue_numbers",
        "scope": "frame",
        "inherit": "frame",
        "clear": "omit",
        "precision": "list[int]",
        "save": True,
        "static_object_fallback": None,
    },
    {
        "name": "position_elements",
        "wire": "position_elements",
        "scope": "frame",
        "inherit": "frame",
        "clear": "omit",
        "precision": "list[str]",
        "save": True,
        "static_object_fallback": None,
    },
    {
        "name": "position_types",
        "wire": "position_types",
        "input_alias": "atom_types",
        "scope": "frame_or_object",
        "inherit": "frame",
        "clear": "omit",
        "precision": "list[str]",
        "save": True,
        "static_object_fallback": "position_types",
    },
    {
        "name": "chains",
        "wire": "chains",
        "scope": "frame_or_object",
        "inherit": "frame",
        "clear": "omit",
        "precision": "list[str]",
        "save": True,
        "static_object_fallback": "chains",
    },
    {
        "name": "bonds",
        "wire": "bonds",
        "scope": "frame_or_object",
        "inherit": "frame",
        "clear": "omit",
        "precision": "list[[int,int]]",
        "save": True,
        "static_object_fallback": "bonds",
    },
    {
        "name": "scatter",
        "wire": "scatter",
        "scope": "frame",
        "inherit": "frame",
        "clear": "omit",
        "precision": "[float,float]",
        "save": True,
        "static_object_fallback": None,
    },
    {
        "name": "sidechain_atoms",
        "wire": "sidechain_atoms",
        "scope": "frame",
        "inherit": "frame",
        "clear": "omit",
        "precision": "list[[int,str,list[[str,float:2dp,float:2dp,float:2dp,str]]]]",
        "save": True,
        "static_object_fallback": None,
    },
    {
        "name": "pae",
        "wire": "pae",
        "scope": "frame",
        "inherit": "none",
        "clear": "omit",
        "precision": "uint8_base64 (0..31.875 A at 1/8 A, <=heatmap.size)",
        "save": True,
        "static_object_fallback": None,
    },
    {
        "name": "pae_n",
        "wire": "pae_n",
        "scope": "frame",
        "inherit": "none",
        "clear": "omit",
        "precision": "int (pre-downsample residue count)",
        "save": True,
        "static_object_fallback": None,
    },
    {
        "name": "maps",
        "wire": "maps",
        "scope": "frame",
        "inherit": "none",
        "clear": "omit",
        "precision": "dict[str,uint8_base64+metadata]",
        "save": True,
        "static_object_fallback": None,
    },
    {
        "name": "color",
        "wire": "color",
        "scope": "frame",
        "inherit": "none",
        "clear": "null_in_patch",
        "precision": "normalized_color_dict",
        "save": True,
        "static_object_fallback": None,
    },
    {
        "name": "align",
        "wire": "align",
        "scope": "frame",
        "inherit": "none",
        "clear": "omit_if_false",
        "precision": "bool",
        "save": True,
        "static_object_fallback": None,
    },
    {
        "name": "allow_reflection",
        "wire": "allow_reflection",
        "scope": "frame",
        "inherit": "none",
        "clear": "omit_if_false",
        "precision": "bool",
        "save": True,
        "static_object_fallback": None,
    },
)

FRAME_FIELDS_BY_NAME: Dict[str, Dict[str, Any]] = {
    spec["name"]: spec for spec in FRAME_FIELD_TABLE
}

FRAME_INHERITED: Tuple[str, ...] = (
    "plddts",
    "position_names",
    "residue_numbers",
    "position_elements",
    "position_types",
    "chains",
    "bonds",
    "scatter",
    "sidechain_atoms",
)

FRAME_SEND_NONE = frozenset(
    spec["wire"] for spec in FRAME_FIELD_TABLE if spec["clear"] == "send_none"
)

FRAME_ALWAYS: Tuple[str, ...] = tuple(
    spec["wire"]
    for spec in FRAME_FIELD_TABLE
    if spec["inherit"] == "none" and spec["name"] not in ("coords", "name")
)

REDUNDANT_OBJECT_FIELDS: Tuple[str, ...] = tuple(
    spec["wire"] for spec in FRAME_FIELD_TABLE if spec["scope"] == "frame_or_object"
)

SAVED_COPY_FIELDS: Tuple[str, ...] = tuple(
    spec["wire"]
    for spec in FRAME_FIELD_TABLE
    if spec["save"] and spec["name"] not in ("coords", "plddts", "name")
)


# ---------------------------------------------------------------------------
# Input normalization & validation helpers
# ---------------------------------------------------------------------------


def normalize_scatter_point(scatter: Any) -> Optional[List[float]]:
    """Normalize a single scatter point to ``[float(x), float(y)]``."""
    if scatter is None:
        return None
    if isinstance(scatter, dict) and "x" in scatter and "y" in scatter:
        raw = [scatter["x"], scatter["y"]]
    elif isinstance(scatter, (list, tuple)) and len(scatter) == 2:
        raw = list(scatter)
    else:
        raise ValueError(
            "scatter must be [x, y], (x, y), or {'x': x, 'y': y} "
            f"for a single point per frame, got: {type(scatter)}"
        )
    try:
        x = float(raw[0])
        y = float(raw[1])
    except (ValueError, TypeError) as exc:
        raise ValueError(f"scatter values must be numeric: {exc}") from exc
    if not (math.isfinite(x) and math.isfinite(y)):
        raise ValueError(f"scatter values must be finite numbers, got {[x, y]!r}")
    return [x, y]


def _normalize_sidechain_atoms(sidechain_atoms: Any, *, strict: bool = False) -> Optional[List[Any]]:
    """Validate and normalize raw sidechain atom rows when provided."""
    if sidechain_atoms is None:
        return None
    if not isinstance(sidechain_atoms, (list, tuple)):
        if strict:
            raise ValueError(
                f"sidechain_atoms must be a list of residue entries, got {type(sidechain_atoms).__name__}"
            )
        return None
    if not sidechain_atoms:
        return None
    out: List[Any] = []
    for idx, row in enumerate(sidechain_atoms):
        if not isinstance(row, (list, tuple)) or len(row) != 3:
            raise ValueError(
                f"sidechain_atoms[{idx}] must be [position, res_name, atoms], got {row!r}"
            )
        pos, res_name, atoms = row
        if isinstance(pos, bool) or not isinstance(pos, (int, np.integer)) or int(pos) < 0:
            raise ValueError(
                f"sidechain_atoms[{idx}] position must be a non-negative int, got {pos!r}"
            )
        pos_int = int(pos)
        if not isinstance(res_name, str):
            raise ValueError(
                f"sidechain_atoms[{idx}] residue name must be str, got {res_name!r}"
            )
        if not isinstance(atoms, (list, tuple)):
            raise ValueError(
                f"sidechain_atoms[{idx}] atoms must be a list, got {type(atoms).__name__}"
            )
        clean_atoms: List[List[Any]] = []
        for a_idx, atom in enumerate(atoms):
            if not isinstance(atom, (list, tuple)) or len(atom) != 5:
                raise ValueError(
                    f"sidechain_atoms[{idx}][2][{a_idx}] must be [name, x, y, z, element]"
                )
            aname, ax, ay, az, elem = atom
            if not isinstance(aname, str) or not isinstance(elem, str):
                raise ValueError(
                    f"sidechain_atoms[{idx}][2][{a_idx}] atom name and element must be str"
                )
            fx, fy, fz = float(ax), float(ay), float(az)
            if not (math.isfinite(fx) and math.isfinite(fy) and math.isfinite(fz)):
                raise ValueError(
                    f"sidechain_atoms[{idx}][2][{a_idx}] coordinates must be finite"
                )
            clean_atoms.append([aname, round(fx, 2), round(fy, 2), round(fz, 2), elem])
        out.append([pos_int, res_name, clean_atoms])
    return out or None


def normalize_frame_input(
    coords: Any,
    *,
    plddts: Any = None,
    chains: Any = None,
    position_types: Any = None,
    pae: Any = None,
    scatter: Any = None,
    align: bool = True,
    position_names: Any = None,
    residue_numbers: Any = None,
    atom_types: Any = None,
    allow_reflection: bool = False,
    position_elements: Any = None,
    sidechain_atoms: Any = None,
    maps: Any = None,
    color: Any = None,
    name: Optional[str] = None,
    config: Optional[Dict[str, Any]] = None,
    warn: Any = print,
) -> Tuple[Dict[str, Any], Dict[str, Any]]:
    """Normalize raw Python input for one frame into wire representation.

    Returns ``(frame_dict, state_attrs)`` where ``frame_dict`` holds the canonical
    normalized frame fields and ``state_attrs`` holds the legacy ``view`` fields
    for callers that inspect ``self._coords`` / ``self._plddts`` / etc.
    """
    if atom_types is not None and position_types is None:
        position_types = atom_types

    scatter_norm = normalize_scatter_point(scatter)

    coords_arr = coords if isinstance(coords, np.ndarray) else np.asarray(coords, dtype=float)
    n_positions = int(coords_arr.shape[0])

    # Length-checked position columns (match upstream warning behavior)
    if plddts is not None and len(plddts) != n_positions:
        warn("Warning: pLDDT length mismatch. Ignoring pLDDTs for this frame.")
        plddts = None
    if chains is not None and len(chains) != n_positions:
        warn("Warning: Chains length mismatch. Ignoring chains for this frame.")
        chains = None
    if position_types is not None and len(position_types) != n_positions:
        warn("Warning: Position types length mismatch. Ignoring position types for this frame.")
        position_types = None
    if position_names is not None and len(position_names) != n_positions:
        warn("Warning: Position names length mismatch. Ignoring position names for this frame.")
        position_names = None
    if residue_numbers is not None and len(residue_numbers) != n_positions:
        warn("Warning: Residue numbers length mismatch. Ignoring residue numbers for this frame.")
        residue_numbers = None
    if position_elements is not None and len(position_elements) != n_positions:
        warn("Warning: Elements length mismatch. Ignoring elements for this frame.")
        position_elements = None

    pae_arr = None
    if pae is not None:
        candidate = np.asarray(pae, dtype=float)
        if candidate.ndim == 2:
            pae_arr = candidate
        else:
            warn(
                f"Warning: PAE must be a 2D matrix, got shape {candidate.shape}. "
                "Did you pass `paes=data['pae']` instead of `paes=[data['pae']]`? Ignoring PAE."
            )

    normalized_maps = None
    if maps:
        normalized_maps = {}
        for key, entry in maps.items():
            if entry is None:
                continue
            opts = {}
            raw_m = entry
            if isinstance(entry, dict):
                opts = {
                    k: entry.get(k)
                    for k in ("vmin", "vmax", "colors", "xlabel", "ylabel", "chains")
                }
                raw_m = entry.get("data")
                if raw_m is None:
                    continue
            arr = np.asarray(raw_m, dtype=float)
            if arr.ndim != 2 or arr.shape[0] != arr.shape[1]:
                warn(
                    f"Warning: map '{key}' must be a square 2D matrix, got shape {arr.shape}. Ignoring it."
                )
                continue
            normalized_maps[key] = (arr, opts)
        if not normalized_maps:
            normalized_maps = None

    align_bool = bool(align)
    refl_bool = bool(allow_reflection)
    sidechains_norm = _normalize_sidechain_atoms(sidechain_atoms, strict=False)

    frame: Dict[str, Any] = {
        "coords": np.round(coords_arr, 2).tolist(),
    }
    if align_bool:
        frame["align"] = True
        if refl_bool:
            frame["allow_reflection"] = True
    if plddts is not None:
        frame["plddts"] = np.round(plddts, 0).astype(int).tolist()
    if chains is not None:
        frame["chains"] = list(chains)
    if position_types is not None:
        frame["position_types"] = list(position_types)

    cap = map_cap(config)
    if pae_arr is not None:
        frame["pae"], frame["pae_n"] = encode_map(pae_arr, *MAP_LIMITS["pae"], cap)

    if normalized_maps:
        packed_maps: Dict[str, Any] = {}
        for key, (m_arr, opts) in normalized_maps.items():
            lo, hi = MAP_LIMITS.get(key, MAP_LIMITS_DEFAULT)
            if opts.get("vmin") is not None:
                lo = float(opts["vmin"])
            if opts.get("vmax") is not None:
                hi = float(opts["vmax"])
            encoded_data, n = encode_map(m_arr, lo, hi, cap)
            m_entry: Dict[str, Any] = {"data": encoded_data, "n": n, "vmin": lo, "vmax": hi}
            if opts.get("colors"):
                m_entry["colors"] = opts["colors"]
            for ax in ("xlabel", "ylabel"):
                if opts.get(ax) is not None:
                    m_entry[ax] = str(opts[ax])
            if opts.get("chains"):
                m_entry["chains"] = [str(c) for c in opts["chains"]]
            packed_maps[key] = m_entry
        if packed_maps:
            frame["maps"] = packed_maps

    if scatter_norm is not None:
        frame["scatter"] = scatter_norm
    if position_names is not None:
        frame["position_names"] = list(position_names)
    if residue_numbers is not None:
        frame["residue_numbers"] = list(residue_numbers)
    if position_elements is not None:
        frame["position_elements"] = list(position_elements)
    if sidechains_norm:
        frame["sidechain_atoms"] = sidechains_norm

    if color is not None:
        normalized_color = normalize_color(color)
        if normalized_color is not None:
            frame["color"] = normalized_color

    frame["name"] = name

    state_attrs = {
        "_coords": coords_arr,
        "_align": align_bool,
        "_allow_reflection": refl_bool,
        "_plddts": plddts,
        "_chains": chains,
        "_position_types": position_types,
        "_pae": pae_arr,
        "_maps": normalized_maps,
        "_scatter": scatter_norm,
        "_position_names": position_names,
        "_position_residue_numbers": residue_numbers,
        "_position_elements": position_elements,
        "_sidechain_atoms": sidechains_norm,
    }
    return frame, state_attrs


# ---------------------------------------------------------------------------
# Saved-frame / wire decoding (separate entry point)
# ---------------------------------------------------------------------------


def _decode_saved_maps(maps: Any, cap: int) -> Optional[Dict[str, Any]]:
    """Decode saved frame ``maps`` (base64, flat byte list, or numeric 2D matrix)."""
    if not maps:
        return None
    if not isinstance(maps, dict):
        raise ValueError(f"maps is a {type(maps).__name__}, not an object")
    decoded: Dict[str, Any] = {}
    for key, entry in maps.items():
        if entry is None:
            continue
        opts = entry if isinstance(entry, dict) else {"data": entry}
        data = opts.get("data")
        if data is None:
            continue
        if isinstance(data, str):
            if not data:
                continue
            text = validate_saved_matrix(data, f"map {key!r}")
            out = dict(opts)
            out["data"] = text
            if out.get("n"):
                out["n"] = validate_saved_count(out["n"], f"map {key!r}'s n")
            decoded[key] = out
        elif is_flat_number_list(data):
            text = flat_bytes_to_base64(data, f"map {key!r}")
            out = dict(opts)
            out["data"] = text
            if out.get("n"):
                out["n"] = validate_saved_count(out["n"], f"map {key!r}'s n")
            decoded[key] = out
        else:
            arr = np.asarray(data, dtype=float)
            if arr.ndim != 2 or arr.shape[0] != arr.shape[1]:
                raise ValueError(
                    f"map {key!r} must be a square 2D matrix, got shape {arr.shape}"
                )
            lo, hi = MAP_LIMITS.get(key, MAP_LIMITS_DEFAULT)
            if opts.get("vmin") is not None:
                lo = float(opts["vmin"])
            if opts.get("vmax") is not None:
                hi = float(opts["vmax"])
            text, n = encode_map(arr, lo, hi, cap)
            m_entry: Dict[str, Any] = {"data": text, "n": n, "vmin": lo, "vmax": hi}
            if opts.get("colors"):
                m_entry["colors"] = opts["colors"]
            for ax in ("xlabel", "ylabel"):
                if opts.get(ax) is not None:
                    m_entry[ax] = str(opts[ax])
            if opts.get("chains"):
                m_entry["chains"] = [str(c) for c in opts["chains"]]
            decoded[key] = m_entry
    return decoded or None


def decode_saved_frame(
    frame_data: Dict[str, Any],
    *,
    object_defaults: Optional[Dict[str, Any]] = None,
    map_cap_val: int = 300,
    warn: Any = print,
) -> Optional[Dict[str, Any]]:
    """Decode one frame from saved JSON / wire format without going through ``add()``.

    Accepts encoded base64 matrices, web-session flat byte lists, and legacy
    nested numeric matrices. Raises ``ValueError`` / ``TypeError`` on malformed
    inputs so callers can validate into a temporary scene before mutating state.
    """
    if not isinstance(frame_data, dict):
        raise ValueError(f"frame must be an object, got {type(frame_data).__name__}")

    raw_coords = frame_data.get("coords", [])
    if raw_coords is None or len(raw_coords) == 0:
        warn("Warning: Skipping frame with no coordinates")
        return None
    coords_arr = np.asarray(raw_coords, dtype=float)
    if coords_arr.ndim != 2 or coords_arr.shape[1] != 3:
        raise ValueError(f"coords must be N x 3, got shape {coords_arr.shape}")
    if not np.all(np.isfinite(coords_arr)):
        raise ValueError("coords contains non-finite values")
    n_positions = int(coords_arr.shape[0])

    out: Dict[str, Any] = {
        "coords": np.round(coords_arr, 2).tolist(),
        "name": None,
    }

    defaults = object_defaults or {}

    if frame_data.get("align"):
        out["align"] = True
    if frame_data.get("allow_reflection"):
        out["allow_reflection"] = True

    raw_plddts = frame_data.get("plddts")
    if raw_plddts is not None and len(raw_plddts) > 0:
        plddt_arr = np.asarray(raw_plddts, dtype=float)
        if plddt_arr.ndim != 1:
            raise ValueError(f"plddts must be 1D, got shape {plddt_arr.shape}")
        if len(plddt_arr) == n_positions:
            out["plddts"] = np.round(plddt_arr, 0).astype(int).tolist()
        else:
            warn("Warning: pLDDT length mismatch. Ignoring pLDDTs for this frame.")

    for key, obj_fallback_key, label in (
        ("chains", "chains", "Chains"),
        ("position_types", "position_types", "Position types"),
        ("position_names", None, "Position names"),
        ("residue_numbers", None, "Residue numbers"),
        ("position_elements", None, "Elements"),
    ):
        if key in frame_data:
            val = frame_data[key]
        elif obj_fallback_key and obj_fallback_key in defaults:
            val = defaults[obj_fallback_key]
        else:
            val = None
        if val is not None:
            if not isinstance(val, (list, tuple, np.ndarray)):
                raise ValueError(f"{key} must be a sequence, got {type(val).__name__}")
            if len(val) == n_positions:
                out[key] = list(val)
            else:
                warn(f"Warning: {label} length mismatch. Ignoring {label.lower()} for this frame.")

    if "bonds" in frame_data and frame_data["bonds"] is not None:
        raw_bonds = frame_data["bonds"]
        if not isinstance(raw_bonds, list):
            raise ValueError(f"bonds must be a list, got {type(raw_bonds).__name__}")
        out["bonds"] = raw_bonds

    if frame_data.get("scatter") is not None:
        out["scatter"] = normalize_scatter_point(frame_data["scatter"])

    if frame_data.get("sidechain_atoms") is not None:
        sc = _normalize_sidechain_atoms(frame_data["sidechain_atoms"], strict=True)
        if sc:
            out["sidechain_atoms"] = sc

    if frame_data.get("color") is not None:
        norm_col = normalize_color(frame_data["color"])
        if norm_col is not None:
            out["color"] = norm_col

    raw_pae = frame_data.get("pae")
    if raw_pae is not None:
        if isinstance(raw_pae, str):
            if raw_pae:
                out["pae"] = validate_saved_matrix(raw_pae, "the PAE")
        elif is_flat_number_list(raw_pae):
            out["pae"] = flat_bytes_to_base64(raw_pae, "the PAE")
        else:
            pae_arr = np.asarray(raw_pae, dtype=float)
            if pae_arr.ndim != 2 or pae_arr.shape[0] != pae_arr.shape[1]:
                raise ValueError(f"the PAE must be a square 2D matrix, got shape {pae_arr.shape}")
            out["pae"], out["pae_n"] = encode_map(pae_arr, *MAP_LIMITS["pae"], map_cap_val)

    if out.get("pae") is not None and frame_data.get("pae_n"):
        out["pae_n"] = validate_saved_count(frame_data["pae_n"], "pae_n")

    decoded_maps = _decode_saved_maps(frame_data.get("maps"), map_cap_val)
    if decoded_maps:
        out["maps"] = decoded_maps

    return out


# ---------------------------------------------------------------------------
# Frame projections & delta emission
# ---------------------------------------------------------------------------


def project_static_frame(
    frame: Dict[str, Any],
    prev_inherited: Dict[str, Any],
    frame_idx: int,
) -> Dict[str, Any]:
    """Project one frame for the static HTML payload using ``FRAME_FIELD_TABLE`` rules."""
    light_frame: Dict[str, Any] = {"coords": frame["coords"]}
    if frame.get("name") is not None:
        light_frame["name"] = frame["name"]

    for key in FRAME_INHERITED:
        cur = frame.get(key)
        if frame_idx == 0 or cur != prev_inherited.get(key):
            if cur is not None or key in FRAME_SEND_NONE:
                light_frame[key] = cur
            prev_inherited[key] = cur

    for key in FRAME_ALWAYS:
        val = frame.get(key)
        if val is not None and val is not False:
            light_frame[key] = val

    return light_frame


def project_saved_frame(frame: Dict[str, Any]) -> Dict[str, Any]:
    """Project one frame for ``save_state`` JSON serialization."""
    frame_data: Dict[str, Any] = {
        "coords": [[round(c, 2) for c in coord] for coord in frame["coords"]],
    }
    if "plddts" in frame and frame["plddts"] is not None:
        frame_data["plddts"] = [round(p) for p in frame["plddts"]]
    if frame.get("name") is not None:
        frame_data["name"] = frame["name"]
    for key in SAVED_COPY_FIELDS:
        if key in frame and frame[key] is not None:
            frame_data[key] = frame[key]
    return frame_data


def build_frame_colors_patch(
    frames: Sequence[Dict[str, Any]],
    dirty_indices: Optional[Iterable[int]],
    delivered_count: int,
) -> Optional[Dict[str, Any]]:
    """Build a sparse ``frame_colors_patch`` dict for already-delivered frames."""
    if not dirty_indices or delivered_count <= 0:
        return None
    patch: Dict[str, Any] = {}
    for idx in sorted(dirty_indices):
        if 0 <= idx < delivered_count:
            patch[str(idx)] = frames[idx].get("color", None)
    return patch or None
