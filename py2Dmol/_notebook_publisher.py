"""Internal notebook live-update publisher for py2Dmol.

Owns emitted sequence numbers, IPython display/mailbox handles, per-object
delivery cursors, pending operations, deferred post-emission commit, and
idempotent sequence retries while preserving BroadcastChannel wire messages
for ``src/parts/ui.js``.
"""

import copy
from dataclasses import dataclass, field
from typing import Any, Callable, Dict, List, Optional, Set, Tuple

from ._frame_codec import build_frame_colors_patch

OP_APPEND = "append"
OP_REPLACE_LAST = "replace-last"
OP_REPLACE_ALL = "replace-all"
OP_METADATA_PATCH = "metadata-patch"

WIRE_OP_INCREMENTAL = "incrementalStateUpdate"
WIRE_OP_REPLACE_FRAME = "replaceFrame"


def collect_object_metadata(obj: Dict[str, Any]) -> Dict[str, Any]:
    """Collect per-object metadata fields for incremental tracking and diffing."""
    current_metadata = {}
    if obj.get("color") is not None:
        current_metadata["color"] = obj["color"]
    if obj.get("contacts") is not None:
        current_metadata["contacts"] = obj["contacts"]
    if obj.get("bonds") is not None:
        current_metadata["bonds"] = obj["bonds"]
    if obj.get("sse"):
        current_metadata["sse"] = {str(k): v for k, v in obj["sse"].items()}
    if obj.get("pairs"):
        current_metadata["pairs"] = {str(k): v for k, v in obj["pairs"].items()}
    if obj.get("opacity"):
        current_metadata["opacity"] = {str(k): v for k, v in obj["opacity"].items()}
    if obj.get("frame_policy") is not None:
        current_metadata["frame_policy"] = obj["frame_policy"]
    if obj.get("scatter_config") is not None:
        current_metadata["scatter_config"] = obj["scatter_config"]
    if obj.get("rotation_matrix") is not None:
        current_metadata["rotation_matrix"] = obj["rotation_matrix"]
    if obj.get("center") is not None:
        current_metadata["center"] = obj["center"]
    return current_metadata


def page_shows_start_of(
    objects: List[Dict[str, Any]],
    replaced: List[Dict[str, Any]],
    sent_frame_count: Dict[str, int],
    sent_metadata: Dict[str, Any],
) -> bool:
    """Return True if the rendered page holds a prefix of ``objects``."""
    sent = list(sent_frame_count)
    sent += [n for n in sent_metadata if n not in sent_frame_count]
    if [o.get("name") for o in objects[: len(sent)]] != sent:
        return False
    old = {o.get("name"): o.get("frames", []) for o in replaced}
    for obj in objects[: len(sent)]:
        k = sent_frame_count.get(obj["name"], 0)
        if k and old.get(obj["name"], [])[:k] != obj["frames"][:k]:
            return False
    return True


@dataclass
class PublishOperation:
    """One prepared notebook live-update or scene-publish operation."""

    op: str
    seq: int
    wire_op: str
    payload: Optional[Dict[str, Any]]
    payload_json: Optional[str]
    html_content: str
    update_last_add: bool = False
    carries_frames: bool = False
    committed: bool = False
    _commit: Dict[str, Any] = field(default_factory=dict, repr=False)


class NotebookPublisher:
    """Manages ordered notebook operations, handles, and post-emit cursors."""

    def __init__(self, *, persistence: bool = False) -> None:
        self.persistence: bool = bool(persistence)
        self.is_live: bool = False
        self.managed: bool = False
        self.seq: int = 0
        self.mailbox_handle: Any = None
        self.latest_output_handle: Any = None
        self.sent_frame_count: Dict[str, int] = {}
        self.sent_metadata: Dict[str, Dict[str, Any]] = {}
        self.dirty_frame_colors: Dict[str, Set[int]] = {}
        self.frame_colors_cache: Dict[Any, Any] = {}
        self.sent_has_plddts: Dict[str, bool] = {}
        self.sent_clip: Any = False
        self.sent_shown_objects: Any = False
        self.sent_focus: Any = False
        self.sent_sidechains: int = 0
        self.sent_slots: Any = False
        self.sent_plugins: Dict[str, Any] = {}
        self.sent_plugin_sources: Dict[str, str] = {}
        self._pending_op: Optional[PublishOperation] = None
        self._last_op: Optional[PublishOperation] = None

    @staticmethod
    def encode_payload_json(payload: Dict[str, Any]) -> str:
        """Encode a wire JSON dict safely for embedding inside a ``<script>`` tag."""
        import json

        return json.dumps(payload, separators=(",", ":")).replace("<", "\\u003c")

    def live_post_js(self, wire_op: str, args_js: str) -> str:
        """Return JS snippet forwarding a live update over ``BroadcastChannel``."""
        keep_all = "true" if self.persistence else "false"
        return (
            'try{const T=(window.__py2dmolTx=window.__py2dmolTx||{});let t=T[vid];'
            'if(!t){t=T[vid]={ch:new BroadcastChannel("py2dmol_"+vid),held:new Map()};'
            'const tt=t;t.ch.onmessage=(e)=>{if(e.data&&e.data.operation==="viewerReady"){'
            'for(const k of [...tt.held.keys()].sort((a,b)=>a-b))tt.ch.postMessage(tt.held.get(k));}};}'
            f'const msg={{operation:"{wire_op}",args:{args_js},seq:p.seq}};'
            f'if(!{keep_all})t.held.clear();t.held.set(p.seq,msg);t.ch.postMessage(msg);'
            '}catch(e){}'
        )

    def reset_live_state(self, *, reset_settings: bool = False) -> None:
        """Reset live delivery tracking after ``clear()`` or incompatible ``load_state()``."""
        self.is_live = False
        self.sent_frame_count.clear()
        self.sent_metadata.clear()
        self.dirty_frame_colors.clear()
        self.frame_colors_cache.clear()
        self.sent_has_plddts.clear()
        self.sent_plugins.clear()
        self.sent_plugin_sources.clear()
        self._pending_op = None
        if reset_settings:
            self.sent_clip = False
            self.sent_shown_objects = False
            self.sent_focus = False
            self.sent_sidechains = 0
            self.sent_slots = False

    def mark_settings_sent(
        self,
        *,
        clip: Any,
        shown_objects: Any,
        focus: Any,
        sidechains_count: int,
        slots: Any,
    ) -> None:
        """Record viewer-level settings already written into rendered HTML."""
        self.sent_clip = copy.deepcopy(clip)
        self.sent_shown_objects = copy.deepcopy(shown_objects)
        self.sent_focus = copy.deepcopy(focus)
        self.sent_sidechains = int(sidechains_count)
        self.sent_slots = copy.deepcopy(slots)

    def mark_plugins_sent(
        self,
        plugins: Dict[str, Any],
        plugin_sources: Dict[str, Tuple[str, Optional[str]]],
    ) -> None:
        """Record plugin payloads and JS sources already written into rendered HTML."""
        self.sent_plugins = copy.deepcopy(plugins)
        self.sent_plugin_sources = {
            name: plugin_sources[name][0]
            for name in plugins
            if name in plugin_sources
        }

    def mark_published(
        self,
        viewer: Any,
        *,
        plugin_sources: Optional[Dict[str, Tuple[str, Optional[str]]]] = None,
        mark_objects: bool = True,
    ) -> None:
        """Transition viewer into live mode after initial page/grid publication."""
        self.managed = False
        self.is_live = True
        self._pending_op = None
        if mark_objects:
            self.sent_frame_count.clear()
            self.sent_metadata.clear()
            self.dirty_frame_colors.clear()
            self.sent_has_plddts.clear()
            for obj in viewer.objects:
                obj_name = obj.get("name", "")
                if not obj_name:
                    continue
                frames = obj.get("frames", [])
                self.sent_frame_count[obj_name] = len(frames)
                self.sent_has_plddts[obj_name] = bool(
                    frames and frames[-1].get("plddts") is not None
                )
                current_metadata = collect_object_metadata(obj)
                if current_metadata:
                    self.sent_metadata[obj_name] = copy.deepcopy(current_metadata)
        self.mark_settings_sent(
            clip=viewer._clip,
            shown_objects=viewer._shown_objects,
            focus=viewer._focus,
            sidechains_count=len(viewer._sidechains),
            slots=viewer._slots,
        )
        viewer._orient_request = None
        if plugin_sources is not None:
            self.mark_plugins_sent(viewer._plugins, plugin_sources)

    def _prepare_frames_for_wire(
        self,
        obj_name: str,
        new_frames: List[Dict[str, Any]],
    ) -> Tuple[List[Dict[str, Any]], bool]:
        """Return wire frames, injecting ``plddts: None`` when confidence clears."""
        has_plddts = self.sent_has_plddts.get(obj_name, False)
        out: Optional[List[Dict[str, Any]]] = None
        for idx, frame in enumerate(new_frames):
            cur_has = "plddts" in frame and frame["plddts"] is not None
            if not cur_has and has_plddts:
                if out is None:
                    out = list(new_frames[:idx])
                patched = dict(frame)
                patched["plddts"] = None
                out.append(patched)
            elif out is not None:
                out.append(frame)
            has_plddts = cur_has
        return (out if out is not None else new_frames), has_plddts

    def _plan_plugin_delta(
        self,
        plugins: Dict[str, Any],
        plugin_sources: Dict[str, Tuple[str, Optional[str]]],
    ) -> Tuple[Dict[str, Any], Dict[str, Any], Dict[str, str]]:
        """Compute incremental plugin delta without advancing sent tracking."""
        out: Dict[str, Any] = {}
        next_sent_plugins: Dict[str, Any] = {}
        next_sent_sources: Dict[str, str] = {}

        for name, cur in plugins.items():
            sent = self.sent_plugins.get(name)
            if sent == cur:
                continue
            entry: Dict[str, Any] = {
                "version": cur.get("version"),
                "apiVersion": cur.get("apiVersion"),
                "options": copy.deepcopy(cur.get("options") or {}),
            }
            now = cur.get("payloads") or []
            had = (sent or {}).get("payloads")
            if had is None or had != now:
                k = len(had) if had is not None and now[: len(had)] == had else 0
                entry["payloads"] = copy.deepcopy(now[k:])
                if k:
                    entry["payloads_from"] = k
            src = plugin_sources.get(name)
            if src is not None and self.sent_plugin_sources.get(name) != src[0]:
                entry["source"] = src[0]
                next_sent_sources[name] = src[0]
            out[name] = entry
            next_sent_plugins[name] = dict(
                cur,
                payloads=list(now),
                options=copy.deepcopy(cur.get("options") or {}),
            )
        return out, next_sent_plugins, next_sent_sources

    def plan_incremental(
        self,
        viewer: Any,
        *,
        objects: List[Dict[str, Any]],
        plugin_sources: Optional[Dict[str, Tuple[str, Optional[str]]]] = None,
    ) -> Optional[PublishOperation]:
        """Compute next append or metadata-patch op without mutating cursors."""
        if not self.is_live:
            return None

        viewer_id = viewer.config["viewer_id"]
        new_frames_by_object: Dict[str, List[Dict[str, Any]]] = {}
        changed_metadata_by_object: Dict[str, Dict[str, Any]] = {}

        commit_frame_counts: Dict[str, int] = {}
        commit_has_plddts: Dict[str, bool] = {}
        commit_metadata: Dict[str, Dict[str, Any]] = {}
        commit_dirty_consumed: Dict[str, Set[int]] = {}

        for obj in objects:
            obj_name = obj.get("name", "")
            if not obj_name:
                continue

            frames = obj.get("frames", [])
            total_frame_count = len(frames)
            frames_already_sent = self.sent_frame_count.get(obj_name, 0)

            if total_frame_count > frames_already_sent:
                raw_new_frames = frames[frames_already_sent:]
                wire_frames, end_has_plddts = self._prepare_frames_for_wire(
                    obj_name, raw_new_frames
                )
                new_frames_by_object[obj_name] = wire_frames
                commit_frame_counts[obj_name] = total_frame_count
                commit_has_plddts[obj_name] = end_has_plddts

            current_metadata = collect_object_metadata(obj)
            previously_sent_metadata = self.sent_metadata.get(obj_name, {})
            changed_metadata_fields: Dict[str, Any] = {}

            for field_name, field_value in current_metadata.items():
                if (
                    field_name not in previously_sent_metadata
                    or previously_sent_metadata[field_name] != field_value
                ):
                    changed_metadata_fields[field_name] = field_value
            for field_name in previously_sent_metadata:
                if field_name not in current_metadata:
                    changed_metadata_fields[field_name] = None

            if changed_metadata_fields:
                commit_metadata[obj_name] = copy.deepcopy(current_metadata)

            dirty_indices = self.dirty_frame_colors.get(obj_name)
            if dirty_indices:
                patch = build_frame_colors_patch(
                    frames, dirty_indices, frames_already_sent
                )
                if patch:
                    changed_metadata_fields["frame_colors_patch"] = patch
                commit_dirty_consumed[obj_name] = set(dirty_indices)

            if changed_metadata_fields:
                changed_metadata_by_object[obj_name] = changed_metadata_fields

        commit_settings: Dict[str, Any] = {}
        viewer_block = None
        if viewer._clip != self.sent_clip:
            viewer_block = {"clip": viewer._clip}
            commit_settings["clip"] = copy.deepcopy(viewer._clip)

        effective_shown = viewer._shown_objects
        if viewer.config.get("multi"):
            effective_shown = [o["name"] for o in objects]
        if effective_shown != self.sent_shown_objects:
            viewer_block = viewer_block or {}
            viewer_block["shown_objects"] = effective_shown
            commit_settings["shown_objects"] = copy.deepcopy(effective_shown)

        if viewer._focus != self.sent_focus:
            viewer_block = viewer_block or {}
            viewer_block["focus"] = viewer._focus
            commit_settings["focus"] = copy.deepcopy(viewer._focus)

        if len(viewer._sidechains) > self.sent_sidechains:
            viewer_block = viewer_block or {}
            viewer_block["sidechains"] = viewer._sidechains[self.sent_sidechains :]
            commit_settings["sidechains_count"] = len(viewer._sidechains)

        if viewer._slots != self.sent_slots:
            viewer_block = viewer_block or {}
            viewer_block["slots"] = viewer._slots
            commit_settings["slots"] = copy.deepcopy(viewer._slots)

        if viewer._orient_request is not None:
            viewer_block = viewer_block or {}
            viewer_block["orient"] = viewer._orient_request
            commit_settings["orient_snapshot"] = viewer._orient_request

        plugin_block, next_plugins, next_plugin_sources = self._plan_plugin_delta(
            viewer._plugins,
            plugin_sources if plugin_sources is not None else {},
        )
        if plugin_block:
            viewer_block = viewer_block or {}
            viewer_block["plugins"] = plugin_block

        if (
            not new_frames_by_object
            and not changed_metadata_by_object
            and viewer_block is None
        ):
            return None

        next_seq = self.seq + 1
        payload = {
            "seq": next_seq,
            "frames": new_frames_by_object,
            "meta": changed_metadata_by_object,
            "viewer": viewer_block,
        }
        payload_json = self.encode_payload_json(payload)
        update_js = (
            f"(function(){{"
            f"const p={payload_json};"
            f"const f=p.frames||p.new_frames||{{}};"
            f"const m=p.meta||p.changed_meta||{{}};"
            f"const vw=p.viewer||null;"
            f'const vid="{viewer_id}";'
            + self.live_post_js(WIRE_OP_INCREMENTAL, "[f,m,vw]")
            + "if(window.py2dmol_viewers&&window.py2dmol_viewers[vid])"
            "{window.py2dmol_viewers[vid].handleIncrementalStateUpdate(f,m,p.seq,vw);}"
            "})();"
        )
        html_script = f'<script style="display:none">{update_js}</script>'
        op_kind = OP_APPEND if new_frames_by_object else OP_METADATA_PATCH
        op = PublishOperation(
            op=op_kind,
            seq=next_seq,
            wire_op=WIRE_OP_INCREMENTAL,
            payload=payload,
            payload_json=payload_json,
            html_content=html_script,
            update_last_add=False,
            carries_frames=bool(new_frames_by_object),
            _commit={
                "viewer": viewer,
                "frame_counts": commit_frame_counts,
                "has_plddts": commit_has_plddts,
                "metadata": commit_metadata,
                "dirty_consumed": commit_dirty_consumed,
                "settings": commit_settings,
                "plugins": next_plugins,
                "plugin_sources": next_plugin_sources,
            },
        )
        self._pending_op = op
        return op

    def plan_replace_last(
        self,
        viewer: Any,
        object_name: str,
        target_obj: Optional[Dict[str, Any]],
        frame_data: Dict[str, Any],
        meta: Optional[Dict[str, Any]],
        *,
        mutate_target: bool = True,
        meta_updates: Optional[Dict[str, Any]] = None,
    ) -> Optional[PublishOperation]:
        """Prepare a replace-last operation at ``seq + 1`` without mutating state."""
        if not self.is_live:
            return None

        viewer_id = viewer.config["viewer_id"]
        next_seq = self.seq + 1
        frames = target_obj.get("frames", []) if target_obj is not None else []
        prev_had_plddts = (
            self.sent_has_plddts.get(object_name, False)
            or (len(frames) >= 2 and frames[-2].get("plddts") is not None)
        )
        wire_frame = frame_data
        frame_has_plddts = "plddts" in frame_data and frame_data["plddts"] is not None
        if not frame_has_plddts and prev_had_plddts:
            wire_frame = dict(frame_data)
            wire_frame["plddts"] = None

        payload = {
            "seq": next_seq,
            "frame": wire_frame,
            "meta": meta or {},
            "object": object_name,
        }
        payload_json = self.encode_payload_json(payload)
        update_js = (
            "(function(){"
            f"const p={payload_json};"
            f'const obj=p.object||"{object_name}";'
            "const f=p.frame||{};"
            "const m=p.meta||{};"
            f'const vid="{viewer_id}";'
            + self.live_post_js(WIRE_OP_REPLACE_FRAME, "[f,m,obj]")
            + "if(window.py2dmol_viewers&&window.py2dmol_viewers[vid])"
            "{window.py2dmol_viewers[vid].handleReplaceFrame(f,m,obj,p.seq);}"
            "})();"
        )
        html_script = f'<script style="display:none">{update_js}</script>'
        op = PublishOperation(
            op=OP_REPLACE_LAST,
            seq=next_seq,
            wire_op=WIRE_OP_REPLACE_FRAME,
            payload=payload,
            payload_json=payload_json,
            html_content=html_script,
            update_last_add=True,
            carries_frames=True,
            _commit={
                "viewer": viewer,
                "replace_target": target_obj,
                "replace_object_name": object_name,
                "replace_frame": frame_data,
                "mutate_target": mutate_target,
                "replace_meta_updates": dict(meta_updates) if meta_updates else None,
                "has_plddts": {object_name: frame_has_plddts},
            },
        )
        self._pending_op = op
        return op

    def emit_to_output(
        self,
        viewer_id: str,
        html_content: str,
        *,
        payload_json: Optional[str] = None,
        update_last_add: bool = False,
        carries_frames: bool = True,
        seq: Optional[int] = None,
        display_fn: Callable[..., Any],
        html_cls: Callable[[str], Any],
    ) -> None:
        """Deliver rendered HTML/JSON to notebook display handles."""
        if self.persistence:
            if update_last_add and self.latest_output_handle:
                self.latest_output_handle.update(html_cls(html_content))
            else:
                seq_tag = seq if seq is not None else self.seq
                display_id = f"py2dmol_add_{viewer_id}_{seq_tag}"
                handle = display_fn(html_cls(html_content), display_id=display_id)
                if carries_frames:
                    self.latest_output_handle = handle
        else:
            seq_attr = f' data-seq="{seq}"' if seq is not None else ""
            if payload_json:
                mailbox_html = (
                    f'<script id="py2dmol_live_{viewer_id}" type="application/json"'
                    f'{seq_attr} style="display:none">{payload_json}</script>'
                    f"{html_content}"
                )
            else:
                mailbox_html = html_content
            if not self.mailbox_handle:
                display_id = f"py2dmol_mailbox_{viewer_id}"
                self.mailbox_handle = display_fn(
                    html_cls(mailbox_html), display_id=display_id
                )
            else:
                self.mailbox_handle.update(html_cls(mailbox_html))

    def _commit_operation(self, op: PublishOperation) -> None:
        """Advance seq, cursors, and deferred mutations after emission succeeds."""
        commit = op._commit
        viewer = commit.get("viewer")

        if op.op == OP_REPLACE_LAST and commit.get("replace_target") is not None:
            target_obj = commit["replace_target"]
            obj_name = commit["replace_object_name"]
            frame_data = commit["replace_frame"]
            meta_updates = commit.get("replace_meta_updates")
            if meta_updates:
                for key, val in meta_updates.items():
                    target_obj[key] = val
            if commit.get("mutate_target", True):
                frames = target_obj["frames"]
                if frames:
                    frames[-1] = frame_data
                    dirty = self.dirty_frame_colors.get(obj_name)
                    if dirty:
                        dirty.discard(len(frames) - 1)
                else:
                    frames.append(frame_data)
                self.sent_frame_count[obj_name] = len(frames)
            full_meta = collect_object_metadata(target_obj)
            if full_meta:
                self.sent_metadata[obj_name] = copy.deepcopy(full_meta)
            else:
                self.sent_metadata.pop(obj_name, None)

        for obj_name, count in commit.get("frame_counts", {}).items():
            self.sent_frame_count[obj_name] = count
        for obj_name, has_pl in commit.get("has_plddts", {}).items():
            self.sent_has_plddts[obj_name] = has_pl
        for obj_name, meta_snap in commit.get("metadata", {}).items():
            self.sent_metadata[obj_name] = meta_snap
        for obj_name, consumed in commit.get("dirty_consumed", {}).items():
            bucket = self.dirty_frame_colors.get(obj_name)
            if bucket:
                bucket.difference_update(consumed)
                if not bucket:
                    self.dirty_frame_colors.pop(obj_name, None)

        settings = commit.get("settings") or {}
        if "clip" in settings:
            self.sent_clip = settings["clip"]
        if "shown_objects" in settings:
            if viewer is not None and viewer.config.get("multi"):
                viewer._shown_objects = copy.deepcopy(settings["shown_objects"])
            self.sent_shown_objects = copy.deepcopy(settings["shown_objects"])
        if "focus" in settings:
            self.sent_focus = settings["focus"]
        if "sidechains_count" in settings:
            self.sent_sidechains = settings["sidechains_count"]
        if "slots" in settings:
            self.sent_slots = settings["slots"]
        if "orient_snapshot" in settings and viewer is not None:
            if viewer._orient_request is settings["orient_snapshot"]:
                viewer._orient_request = None

        for name, plug_snap in commit.get("plugins", {}).items():
            self.sent_plugins[name] = plug_snap
        for name, src in commit.get("plugin_sources", {}).items():
            self.sent_plugin_sources[name] = src

        self.seq = op.seq
        op.committed = True
        if self._pending_op is op:
            self._pending_op = None
        self._last_op = op

    def execute_operation(
        self,
        op: PublishOperation,
        *,
        emit_fn: Callable[[PublishOperation], None],
    ) -> bool:
        """Emit ``op`` once and advance cursors only if emission succeeds.

        Returns True when ``op`` was emitted and committed, or False if ``op``
        was already committed (idempotent retry of an already-acked ``seq``).
        """
        if op.committed or op.seq <= self.seq:
            if self._pending_op is op:
                self._pending_op = None
            return False
        if op.seq != self.seq + 1:
            raise ValueError(
                f"NotebookPublisher expected sequence {self.seq + 1}, got {op.seq}"
            )
        emit_fn(op)
        self._commit_operation(op)
        return True

    def publish_incremental(
        self,
        viewer: Any,
        *,
        objects: List[Dict[str, Any]],
        plugin_sources: Optional[Dict[str, Tuple[str, Optional[str]]]] = None,
        emit_fn: Callable[[PublishOperation], None],
    ) -> Optional[PublishOperation]:
        """Plan and execute an append or metadata-patch operation."""
        op = self.plan_incremental(
            viewer, objects=objects, plugin_sources=plugin_sources
        )
        if op is None:
            return None
        self.execute_operation(op, emit_fn=emit_fn)
        return op

    def publish_replace_last(
        self,
        viewer: Any,
        object_name: str,
        target_obj: Optional[Dict[str, Any]],
        frame_data: Dict[str, Any],
        meta: Optional[Dict[str, Any]],
        *,
        emit_fn: Callable[[PublishOperation], None],
        mutate_target: bool = True,
        meta_updates: Optional[Dict[str, Any]] = None,
    ) -> Optional[PublishOperation]:
        """Plan and execute a replace-last operation."""
        op = self.plan_replace_last(
            viewer,
            object_name,
            target_obj,
            frame_data,
            meta,
            mutate_target=mutate_target,
            meta_updates=meta_updates,
        )
        if op is None:
            return None
        self.execute_operation(op, emit_fn=emit_fn)
        return op

    def publish_replace_all(
        self,
        viewer: Any,
        *,
        has_frames: bool,
        render_html_fn: Callable[[], str],
        display_html_fn: Callable[[str], None],
        plugin_sources: Optional[Dict[str, Tuple[str, Optional[str]]]] = None,
    ) -> PublishOperation:
        """Render and display a full viewer HTML snapshot, advancing state after emit."""
        html_to_display = render_html_fn()
        next_seq = self.seq + 1
        display_html_fn(html_to_display)
        self.seq = next_seq
        self.mark_published(
            viewer,
            plugin_sources=plugin_sources,
            mark_objects=has_frames,
        )
        op = PublishOperation(
            op=OP_REPLACE_ALL,
            seq=next_seq,
            wire_op=OP_REPLACE_ALL,
            payload=None,
            payload_json=None,
            html_content=html_to_display,
            update_last_add=False,
            carries_frames=has_frames,
            committed=True,
        )
        self._last_op = op
        return op

    def retry_pending(
        self,
        *,
        emit_fn: Callable[[PublishOperation], None],
    ) -> Optional[PublishOperation]:
        """Retry an unacknowledged pending operation at its original ``seq``."""
        pending = self._pending_op
        if pending is None:
            return None
        self.execute_operation(pending, emit_fn=emit_fn)
        return pending

    def retry_operation(
        self,
        op: PublishOperation,
        *,
        emit_fn: Callable[[PublishOperation], None],
    ) -> bool:
        """Retry ``op`` idempotently (no-op if ``op.seq`` was already committed)."""
        return self.execute_operation(op, emit_fn=emit_fn)
