"""AI Sound Director Agent: transform ScriptIR into a layered, sound-designed CanvasGraph."""
from __future__ import annotations

import json
import re
import uuid
from datetime import UTC, datetime
from typing import Any, Literal

from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

from vox_contracts import (
    AssetKind,
    CanvasEdge,
    CanvasGraph,
    CanvasNode,
    CanvasNodeType,
    EffectTier,
    PluginCapability,
    ProjectMode,
    ScriptIR,
    ScriptLine,
    ScriptScene,
    TrackType,
    XYPosition,
)

from ..models.tables import (
    CharacterBibleRow,
    EpisodeRow,
    MediaAssetRow,
    PluginConfigRow,
    ProjectRow,
)
from ..plugins.registry import PluginRegistryService
from ..services.embeddings import search_media_semantic
from ..services.prompt_registry import get_system_prompt

_SPACE_RULES: list[tuple[str, str, float, tuple[str, ...]]] = [
    ("phone", "电话通话质感", 0.60, ("电话", "通话", "来电", "手机", "热线", "拨通", "外放", "录音", "语音", "微信", "喂，", "phone", "call")),
    ("walkie_talkie", "对讲机声场", 0.65, ("对讲机", "无线电", "频道", "呼叫", "radio", "walkie")),
    ("car", "车内封闭空间", 0.40, ("车内", "车厢", "驾驶", "副驾", "方向盘", "高速", "taxi", "car")),
    ("behind_wall", "门外隔墙", 0.62, ("门外", "隔墙", "墙外", "窗外", "隔着门", "门后", "behind door")),
    ("memory_echo", "回忆闪回回声", 0.52, ("回忆", "闪回", "梦境", "脑海", "昔日", "曾经", "memory", "flashback")),
    ("hall", "大厅混响", 0.42, ("大厅", "礼堂", "教堂", "走廊", "空旷", "山洞", "回荡", "hall", "cathedral")),
]

_SFX_KEYWORD_PATTERNS: list[tuple[str, str]] = [
    ("推开木门", "木门 推门 门响"),
    ("推门", "推门 门响"),
    ("敲门", "敲门 knock"),
    ("关门", "关门 锁门 门响"),
    ("锁门", "锁门 门锁"),
    ("倒咖啡", "倒咖啡 水声 咖啡"),
    ("咖啡", "咖啡 杯子 倒水"),
    ("雷声", "雷声 暴雨 thunder"),
    ("打雷", "雷声 暴雨 thunder"),
    ("雨声", "雨声 暴雨 rain"),
    ("下雨", "雨声 暴雨 rain"),
    ("雨夜", "雨声 暴雨 rain"),
    ("脚步", "脚步声 footstep"),
    ("铃声", "电话铃 铃声 ring"),
    ("电话铃", "电话铃 ring"),
    ("枪声", "枪声 gunshot"),
    ("风声", "风声 wind"),
    ("玻璃", "玻璃碎 碎裂 glass"),
    ("警报", "警报 siren alarm"),
    ("钟声", "钟声 bell clock"),
    ("心跳", "心跳 heartbeat"),
]

_OVERLAP_MARKERS = ("抢话", "打断", "插嘴", "同时", "齐声", "interrupt")
_FAR_MARKERS = ("画外音", "远处", "远方", "门外", "窗外", "轻声远")
_LEFT_MARKERS = ("左侧", "左边", "左耳", "left")
_RIGHT_MARKERS = ("右侧", "右边", "右耳", "right")
_INTENSE_EMOTIONS = {"tense", "angry", "sad", "whisper", "excited", "fear", "panic", "cry"}


def _utc_now() -> datetime:
    return datetime.now(UTC)


def _infer_scene_space(text_blob: str, llm_space: str | None = None) -> tuple[str | None, str | None, float]:
    valid_spaces = {name: (label, wet) for name, label, wet, _ in _SPACE_RULES}
    if llm_space and llm_space in valid_spaces:
        label, wet = valid_spaces[llm_space]
        return llm_space, label, wet
    lowered = text_blob.lower()
    for preset, label, wet, keywords in _SPACE_RULES:
        if any(kw in lowered for kw in keywords):
            return preset, label, wet
    return None, None, 0.35


def _extract_sfx_cues(line: ScriptLine, llm_sfx: list[str] | None = None) -> list[tuple[str, str]]:
    cues: list[tuple[str, str]] = []
    seen: set[str] = set()
    for hint in [*list(line.sfx_hints or []), *list(llm_sfx or [])]:
        clean = str(hint).strip()
        if clean and clean.lower() not in seen:
            seen.add(clean.lower())
            cues.append((clean, clean))
    for pattern, query in _SFX_KEYWORD_PATTERNS:
        if pattern in line.text and pattern not in seen:
            seen.add(pattern)
            cues.append((pattern, query))
    return cues[:2]


def _extract_llm_director_plan(llm_res: dict[str, Any]) -> dict[str, Any]:
    parsed = llm_res.get("parsed_json")
    if isinstance(parsed, dict) and ("scenes" in parsed or "space_preset" in parsed or "bgm_mood" in parsed):
        return parsed
    raw = str(llm_res.get("content") or "").strip()
    if raw.startswith("{"):
        try:
            obj = json.loads(raw)
            if isinstance(obj, dict):
                return obj
        except Exception:
            pass
    m = re.search(r"\{[\s\S]*\}", raw)
    if m:
        try:
            obj = json.loads(m.group(0))
            if isinstance(obj, dict):
                return obj
        except Exception:
            pass
    return {}


async def _find_best_local_asset(
    session: AsyncSession,
    registry: PluginRegistryService,
    query: str,
    kinds: list[str],
    *,
    mood: str | None = None,
    project_id: str | None = None,
    search_plugin_id: str | None = None,
) -> tuple[str | None, str | None, int | None]:
    """Search local pgvector semantic library first, then fallback metadata from MediaSearchPlugin."""
    try:
        scored = await search_media_semantic(session, query, kinds=kinds, project_id=project_id, limit=3)
        if scored and scored[0][1] >= 0.12:
            row = scored[0][0]
            return row.media_asset_id, row.name, int(row.duration_ms or 0) or None
    except Exception:
        pass
    try:
        _, res = await registry.invoke(
            session=session,
            capability=PluginCapability.MEDIA_SEARCH,
            payload={"query": query, "kinds": kinds, "mood": mood, "limit": 3},
            plugin_id=search_plugin_id,
            project_id=project_id,
        )
        hits = res.get("hits") or []
        if hits:
            # Only accept a hit whose asset is actually persisted locally. A plugin may
            # return an id that was never ingested (or was deleted since); binding it
            # would mark the node "ready" while pointing at a non-existent asset.
            for hit in hits:
                if not isinstance(hit, dict):
                    continue
                aid = hit.get("local_media_asset_id")
                if not aid:
                    continue
                aid_str = str(aid)
                try:
                    row = await session.get(MediaAssetRow, aid_str)
                except Exception:
                    row = None
                if row is not None:
                    return aid_str, str(hit.get("title") or row.name or query), (
                        int(row.duration_ms or 0) or None
                    )
    except Exception:
        pass
    return None, None, None


_HOTLINE_KEYWORDS = ("听众热线", "电话连线", "热线连线", "场外连线")


def _infer_broadcast_space(text_blob: str) -> tuple[str | None, str | None, float]:
    """Keep radio broadcast booths dry and clean unless an explicit caller hotline is present."""
    if any(kw in text_blob for kw in _HOTLINE_KEYWORDS):
        return "phone", "听众热线通话质感", 0.58
    return None, None, 0.0


def build_omni_scene_prompt(
    scene: ScriptScene,
    lines: list[ScriptLine],
    char_map: dict[str, dict[str, Any]],
    *,
    space_label: str | None = None,
    bgm_mood: str | None = None,
    bound_ref_names: set[str] | None = None,
    project_mode: str | None = None,
) -> str:
    """Format a cohesive Seed Audio 1.5 omni-dubbing director prompt with multi-character cues & Foley."""
    parts: list[str] = []
    is_radio_program = project_mode == ProjectMode.RADIO_PROGRAM.value
    if is_radio_program:
        env_bits = [f"广播节目环节：{scene.title}", "录音棚/直播间清晰干声直录"]
        if scene.description:
            env_bits.append(scene.description.strip())
        if space_label:
            env_bits.append(f"连线效果：{space_label}")
        parts.append("【" + "｜".join(env_bits) + "】")
        parts.append("不要生成背景配乐与歌曲（BGM/垫乐由独立音乐轨铺设并做自动闪避），仅演绎清晰饱满的广播级主播口播、自然接话互动与必要片花提示音。")
        if bound_ref_names:
            ref_desc = "，".join(f"{nm}音色参考{{{{char:{nm}}}}}" for nm in sorted(bound_ref_names))
            parts.append(f"【主播声线锁定】{ref_desc}。")
        for ln in lines:
            cinfo = char_map.get(ln.character_id)
            cname = str(cinfo["name"]) if cinfo else "主播"
            sfx_list = [str(s).strip() for s in (ln.sfx_hints or []) if str(s).strip()]
            if sfx_list:
                parts.append(f"（提示音/转场：{'、'.join(sfx_list)}）")
            emo = f"，{ln.emotion_tag}" if ln.emotion_tag and ln.emotion_tag != "neutral" else ""
            anchor = f"{{{{char:{cname}}}}}" if bound_ref_names and cname in bound_ref_names else ""
            parts.append(f"{cname}{anchor}（{emo.lstrip('，') or '专业自然'}）：{ln.text.strip()}")
        if bgm_mood:
            parts.append(f"【节目垫乐/歌曲基调参考：{bgm_mood}（纯主播人声，无配乐）】")
        return "\n".join(parts)

    env_bits = [f"场景：{scene.title}"]
    if scene.description:
        env_bits.append(scene.description.strip())
    if space_label:
        env_bits.append(f"声场空间：{space_label}")
    parts.append("【" + "｜".join(env_bits) + "】")
    parts.append("不要生成背景配乐（BGM 由独立音乐轨铺设），仅演绎自然对白、情绪呼吸与环境/动作音效。")

    if bound_ref_names:
        ref_desc = "，".join(f"{nm}音色参考{{{{char:{nm}}}}}" for nm in sorted(bound_ref_names))
        parts.append(f"【角色声线锁定】{ref_desc}。")

    for ln in lines:
        cinfo = char_map.get(ln.character_id)
        cname = str(cinfo["name"]) if cinfo else "旁白"
        sfx_list = [str(s).strip() for s in (ln.sfx_hints or []) if str(s).strip()]
        if sfx_list:
            parts.append(f"（音效：{'、'.join(sfx_list)}）")
        emo = f"，{ln.emotion_tag}" if ln.emotion_tag and ln.emotion_tag != "neutral" else ""
        anchor = f"{{{{char:{cname}}}}}" if bound_ref_names and cname in bound_ref_names else ""
        parts.append(f"{cname}{anchor}（{emo.lstrip('，') or '自然'}）：{ln.text.strip()}")

    if bgm_mood:
        parts.append(f"【情绪基调参考：{bgm_mood}（纯对白与拟音，无配乐）】")
    return "\n".join(parts)


def _partition_omni_blocks(lines: list[ScriptLine], *, max_chars: int = 9, max_text_len: int = 900) -> list[list[ScriptLine]]:
    """Split a scene into dramatic blocks respecting Seed Audio 1.5 <=6 reference-audio limit."""
    limit_chars = min(6, max_chars)
    blocks: list[list[ScriptLine]] = []
    cur: list[ScriptLine] = []
    cur_speakers: set[str] = set()
    cur_len = 0

    for ln in lines:
        line_len = len(ln.text or "") + 24
        would_exceed_speakers = ln.character_id not in cur_speakers and len(cur_speakers) >= limit_chars
        would_exceed_len = bool(cur) and (cur_len + line_len > max_text_len)
        if cur and (would_exceed_speakers or would_exceed_len):
            blocks.append(cur)
            cur = []
            cur_speakers = set()
            cur_len = 0
        cur.append(ln)
        cur_speakers.add(ln.character_id)
        cur_len += line_len

    if cur:
        blocks.append(cur)
    return blocks


async def generate_ai_director_canvas(
    session: AsyncSession,
    registry: PluginRegistryService,
    episode_id: str,
    *,
    llm_plugin_id: str | None = None,
    search_plugin_id: str | None = None,
    preserve_locked: bool = True,
    auto_bind_assets: bool = True,
    generation_mode: Literal["per_line", "seed_audio_omni", "hybrid"] = "per_line",
) -> dict[str, Any]:
    """Generate an 80-point sound-designed CanvasGraph organized by scene groups."""
    ep = await session.get(EpisodeRow, episode_id)
    if ep is None:
        raise KeyError(f"Episode '{episode_id}' not found")

    proj = await session.get(ProjectRow, ep.project_id)
    project_mode = proj.mode if proj is not None else ProjectMode.RADIO_DRAMA.value
    is_radio_program = project_mode == ProjectMode.RADIO_PROGRAM.value

    ir = (
        ScriptIR.model_validate(ep.script_ir_json)
        if ep.script_ir_json
        else ScriptIR(episode_id=episode_id)
    )
    char_rows = (
        await session.execute(
            select(CharacterBibleRow)
            .where(CharacterBibleRow.project_id == ep.project_id)
            .order_by(CharacterBibleRow.created_at.asc())
        )
    ).scalars().all()
    default_tts_row = (
        await session.execute(
            select(PluginConfigRow)
            .where(PluginConfigRow.capability == PluginCapability.TTS.value)
            .where(PluginConfigRow.enabled.is_(True))
            .order_by(PluginConfigRow.routing_weight.desc(), PluginConfigRow.plugin_id.asc())
        )
    ).scalars().first()
    default_tts_plugin_id = default_tts_row.plugin_id if default_tts_row is not None else ""

    char_map: dict[str, dict[str, Any]] = {}
    for ch in char_rows:
        dp = ch.default_params_json if isinstance(ch.default_params_json, dict) else {}
        char_map[ch.character_id] = {
            "character_id": ch.character_id,
            "name": ch.name,
            "voice_asset_id": ch.voice_asset_id,
            "voice_id": str(dp.get("voice_id")).strip() if dp.get("voice_id") else None,
            "preferred_tts_plugin_id": ch.preferred_tts_plugin_id or default_tts_plugin_id,
        }
    for ch in ir.characters:
        dp = ch.default_params if isinstance(ch.default_params, dict) else {}
        char_map.setdefault(
            ch.character_id,
            {
                "character_id": ch.character_id,
                "name": ch.name,
                "voice_asset_id": ch.voice_asset_id,
                "voice_id": str(dp.get("voice_id")).strip() if dp.get("voice_id") else None,
                "preferred_tts_plugin_id": ch.preferred_tts_plugin_id or default_tts_plugin_id,
            },
        )

    # Preserve locked nodes and their incident edges when requested
    existing_graph = (
        CanvasGraph.model_validate(ep.canvas_graph_json)
        if ep.canvas_graph_json
        else CanvasGraph(episode_id=episode_id)
    )
    locked_nodes: list[CanvasNode] = []
    locked_ids: set[str] = set()
    locked_line_ids: set[str] = set()
    locked_char_ids: set[str] = set()
    preserved_parent_ids: set[str] = set()

    if preserve_locked:
        existing_by_id = {n.id: n for n in existing_graph.nodes}
        for n in existing_graph.nodes:
            if n.locked:
                locked_nodes.append(n)
                locked_ids.add(n.id)
                if n.data.get("line_id"):
                    locked_line_ids.add(str(n.data["line_id"]))
                if n.type == CanvasNodeType.CHARACTER_VOICE_NODE and n.data.get("character_id"):
                    locked_char_ids.add(str(n.data["character_id"]))
                if n.parent_id and n.parent_id in existing_by_id:
                    preserved_parent_ids.add(n.parent_id)
        for pid in preserved_parent_ids:
            if pid not in locked_ids:
                locked_nodes.append(existing_by_id[pid])
                locked_ids.add(pid)

    nodes: list[CanvasNode] = []
    edges: list[CanvasEdge] = []
    stats = {
        "generation_mode": generation_mode,
        "scenes": 0,
        "takes": 0,
        "omni_blocks": 0,
        "fx_nodes": 0,
        "sfx_nodes": 0,
        "bgm_nodes": 0,
        "room_tone_nodes": 0,
        "sticky_notes": 0,
        "preserved_locked": len([n for n in locked_nodes if n.locked]),
    }

    # Add preserved locked scene groups first (React Flow requires parent before children)
    locked_groups = [n for n in locked_nodes if n.type == CanvasNodeType.SCENE_GROUP_NODE]
    locked_non_groups = [n for n in locked_nodes if n.type != CanvasNodeType.SCENE_GROUP_NODE]
    nodes.extend(locked_groups)
    node_id_set = {n.id for n in nodes}

    def _add_node(node: CanvasNode) -> None:
        if node.id in node_id_set:
            return
        nodes.append(node)
        node_id_set.add(node.id)

    # Episode-level ScriptNode + CharacterVoiceNodes
    script_node_id = "node-script-1"
    if script_node_id not in locked_ids:
        _add_node(
            CanvasNode(
                id=script_node_id,
                type=CanvasNodeType.SCRIPT_NODE,
                position=XYPosition(x=20, y=40),
                generated_by="ai_agent",
                data={
                    "title": ep.title,
                    "scene_count": len(ir.scenes),
                    "line_count": sum(len(s.lines) for s in ir.scenes),
                    "status": "ready",
                },
            )
        )

    char_node_id_by_char: dict[str, str] = {}
    for c_idx, (char_id, info) in enumerate(char_map.items()):
        cid = f"node-char-{char_id}"
        char_node_id_by_char[char_id] = cid
        if char_id in locked_char_ids or cid in locked_ids:
            continue
        _add_node(
            CanvasNode(
                id=cid,
                type=CanvasNodeType.CHARACTER_VOICE_NODE,
                position=XYPosition(x=20, y=200 + c_idx * 220),
                generated_by="ai_agent",
                data={
                    "character_id": char_id,
                    "name": info["name"],
                    "voice_asset_id": info["voice_asset_id"],
                    "voice_id": info.get("voice_id"),
                    "preferred_tts_plugin_id": info["preferred_tts_plugin_id"],
                    "status": "ready" if (info["voice_asset_id"] or info.get("voice_id")) else "pending",
                },
            )
        )

    # Ask LLMPlugin for optional high-level sound design cues (gracefully merged with rules)
    llm_plan_scenes: dict[str, dict[str, Any]] = {}
    used_llm_id = llm_plugin_id
    if ir.scenes:
        compact_scenes = [
            {
                "scene_id": sc.scene_id,
                "title": sc.title,
                "lines": [
                    {"line_id": ln.line_id, "text": ln.text[:80], "emotion_tag": ln.emotion_tag}
                    for ln in sc.lines[:12]
                ],
            }
            for sc in ir.scenes
        ]
        try:
            director_prompt_key = "canvas_director_program" if is_radio_program else "canvas_director_drama"
            director_sys_prompt = await get_system_prompt(
                session,
                director_prompt_key,
                {"program_type": project_mode},
            )
            used_llm_id, llm_res = await registry.invoke(
                session=session,
                capability=PluginCapability.LLM,
                payload={
                    "messages": [
                        {
                            "role": "system",
                            "content": director_sys_prompt,
                        },
                        {"role": "user", "content": json.dumps({"scenes": compact_scenes}, ensure_ascii=False)},
                    ],
                    "temperature": 0.2,
                    "response_schema": {"type": "object"},
                    "params": {"max_tokens": 2048},
                },
                plugin_id=llm_plugin_id,
                project_id=ep.project_id,
            )
            plan = _extract_llm_director_plan(llm_res)
            for p_sc in plan.get("scenes") or []:
                if isinstance(p_sc, dict) and p_sc.get("scene_id"):
                    llm_plan_scenes[str(p_sc["scene_id"])] = p_sc
        except Exception:
            used_llm_id = None

    # Ensure at least one placeholder scene if script is empty
    scenes_to_build = list(ir.scenes) or [ScriptScene(scene_id="scene-1", title="第一场", lines=[])]
    last_rundown_node_id: str | None = None

    for s_idx, scene in enumerate(scenes_to_build):
        stats["scenes"] += 1
        group_id = f"group-{scene.scene_id}"
        # Non-dialogue Rundown Audio Slot (Song / Jingle / Field Recording / Hotline Clip)
        if scene.scene_kind == "audio_slot":
            slot_role = scene.slot_role or "song"
            default_track = (
                TrackType.BGM.value
                if slot_role in {"song", "bed_music"}
                else (
                    TrackType.DIALOGUE_MAIN.value
                    if slot_role in {"field_recording", "hotline_clip"}
                    else TrackType.SFX_ANCHORED.value
                )
            )
            slot_track = scene.slot_track_type or default_track
            slot_dur_ms = int(
                scene.slot_duration_ms
                or (scene.target_duration_s * 1000 if scene.target_duration_s else 15000)
            )
            if group_id not in locked_ids:
                _add_node(
                    CanvasNode(
                        id=group_id,
                        type=CanvasNodeType.SCENE_GROUP_NODE,
                        position=XYPosition(x=340 + s_idx * 1360, y=40),
                        generated_by="ai_agent",
                        data={
                            "scene_id": scene.scene_id,
                            "title": scene.title or "音频环节",
                            "summary": f"非台词音频环节 ({slot_role}) · {slot_dur_ms / 1000:.1f}s",
                            "scene_kind": "audio_slot",
                            "slot_role": slot_role,
                            "collapsed": False,
                            "width": 520,
                            "height": 340,
                            "status": "ready" if scene.slot_media_asset_id else "pending",
                        },
                    )
                )
            slot_nid = f"node-slot-{scene.scene_id}"
            if slot_nid not in locked_ids:
                _add_node(
                    CanvasNode(
                        id=slot_nid,
                        type=CanvasNodeType.MUSIC_SFX_NODE,
                        position=XYPosition(x=40, y=80),
                        parent_id=group_id,
                        generated_by="ai_agent",
                        data={
                            "label": scene.title or scene.slot_media_name or "音频环节",
                            "is_rundown_slot": True,
                            "slot_role": slot_role,
                            "track_type": slot_track,
                            "media_asset_id": scene.slot_media_asset_id,
                            "media_name": scene.slot_media_name or scene.title or "待绑定音频",
                            "duration_ms": slot_dur_ms,
                            "gain_db": float(scene.slot_gain_db or 0.0),
                            "pan": 0.0,
                            "start_ms": 0,
                            "auto_ducking": bool(scene.slot_auto_ducking),
                            "status": "ready" if scene.slot_media_asset_id else "pending",
                        },
                    )
                )
                if last_rundown_node_id:
                    edges.append(
                        CanvasEdge(
                            id=f"e-seq-{last_rundown_node_id}-{slot_nid}",
                            source=last_rundown_node_id,
                            target=slot_nid,
                            source_handle="seq",
                            target_handle="seq",
                            label="播序",
                            animated=False,
                        )
                    )
                elif script_node_id in node_id_set:
                    edges.append(
                        CanvasEdge(
                            id=f"e-script-{slot_nid}",
                            source=script_node_id,
                            target=slot_nid,
                            source_handle="seq",
                            target_handle="seq",
                            animated=False,
                        )
                    )
                last_rundown_node_id = slot_nid
                if slot_track == TrackType.BGM.value:
                    stats["bgm_nodes"] += 1
                else:
                    stats["sfx_nodes"] += 1
            continue
        sc_plan = llm_plan_scenes.get(scene.scene_id, {})
        scene_text_blob = " ".join([scene.title, scene.description or "", *[ln.text for ln in scene.lines], *[h for ln in scene.lines for h in (ln.sfx_hints or [])]])
        if is_radio_program:
            space_preset, space_label, space_wet = _infer_broadcast_space(scene_text_blob)
            default_mood = "新闻垫乐" if any(k in scene_text_blob for k in ("新闻", "快讯", "播报")) else "轻快律动"
            scene_mood = str(
                sc_plan.get("bgm_mood")
                or next((ln.bgm_mood for ln in scene.lines if ln.bgm_mood), None)
                or default_mood
            )
        else:
            space_preset, space_label, space_wet = _infer_scene_space(
                scene_text_blob,
                sc_plan.get("space_preset") if isinstance(sc_plan.get("space_preset"), str) else None,
            )
            scene_mood = str(
                sc_plan.get("bgm_mood")
                or next((ln.bgm_mood for ln in scene.lines if ln.bgm_mood), None)
                or ("悬疑" if "夜" in scene_text_blob or "雾" in scene_text_blob else "氛围")
            )

        group_h = max(560, 140 + max(1, len(scene.lines)) * 300)
        if group_id not in locked_ids:
            _add_node(
                CanvasNode(
                    id=group_id,
                    type=CanvasNodeType.SCENE_GROUP_NODE,
                    position=XYPosition(x=340 + s_idx * 1360, y=40),
                    generated_by="ai_agent",
                    data={
                        "scene_id": scene.scene_id,
                        "title": scene.title or f"场次 {s_idx + 1}",
                        "summary": f"{len(scene.lines)} 句对白 · {space_label or '自然干声'} · BGM:{scene_mood}",
                        "space_preset": space_preset,
                        "bgm_mood": scene_mood,
                        "collapsed": False,
                        "width": 1280,
                        "height": group_h,
                        "status": "ready" if scene.lines else "pending",
                    },
                )
            )

        scene_is_omni = (generation_mode == "seed_audio_omni") or (
            generation_mode == "hybrid" and scene.production_mode == "seed_audio_omni"
        )
        # Scene-level acoustic FX node (only when contextually warranted)
        # In omni mode, skip whole-scene phone/walkie bandpass so dialogue mentioning "手机/语音" doesn't distort the entire room.
        if scene_is_omni and space_preset in {"phone", "walkie_talkie"}:
            space_preset, space_label = None, None
        fx_node_id: str | None = None
        if space_preset and space_label:
            fx_node_id = f"node-fx-{scene.scene_id}-{space_preset}"
            if fx_node_id not in locked_ids:
                _add_node(
                    CanvasNode(
                        id=fx_node_id,
                        type=CanvasNodeType.AUDIO_FX_NODE,
                        position=XYPosition(x=380, y=80),
                        parent_id=group_id,
                        generated_by="ai_agent",
                        data={
                            "label": space_label,
                            "preset": space_preset,
                            "tier": EffectTier.WEB_IR_PRESET.value,
                            "plugin_id": "builtin-ir",
                            "parameters": {"wet_dry_mix": space_wet, "gain_db": 0.0},
                            "bypass": False,
                            "status": "ready",
                        },
                    )
                )
                stats["fx_nodes"] += 1

        # Build dialogue Take nodes + line-level SFX / FX / sticky notes
        prev_take_id: str | None = None
        sfx_count_in_scene = 0
        sticky_count_in_scene = 0

        if scene_is_omni:
            blocks = _partition_omni_blocks(scene.lines)
            for b_idx, block in enumerate(blocks):
                nid = f"node-omni-{scene.scene_id}-{b_idx + 1}"
                if nid in locked_ids:
                    continue
                block_char_ids: list[str] = []
                block_char_names: list[str] = []
                bound_ref_names: set[str] = set()
                embedded_sfx: list[str] = []
                seen_sfx: set[str] = set()
                for ln in block:
                    if ln.character_id not in block_char_ids:
                        block_char_ids.append(ln.character_id)
                        cinfo = char_map.get(ln.character_id)
                        cname = str(cinfo["name"]) if cinfo else "旁白"
                        block_char_names.append(cname)
                        if cinfo and cinfo.get("voice_asset_id"):
                            bound_ref_names.add(cname)
                    for cue_lbl, _ in _extract_sfx_cues(ln):
                        if cue_lbl not in seen_sfx:
                            seen_sfx.add(cue_lbl)
                            embedded_sfx.append(cue_lbl)

                custom_scene_prompt = (scene.director_prompt or "").strip() if len(blocks) == 1 else ""
                prompt_text = custom_scene_prompt or build_omni_scene_prompt(
                    scene,
                    block,
                    char_map,
                    space_label=space_label,
                    bgm_mood=scene_mood,
                    bound_ref_names=bound_ref_names,
                    project_mode=project_mode,
                )
                label_name = (
                    block_char_names[0]
                    if len(block_char_names) == 1
                    else f"多角色合演（{'·'.join(block_char_names[:4])}{'等' if len(block_char_names) > 4 else ''}）"
                )
                clean_summary = f"{scene.title} · {' / '.join(block_char_names[:4])}（{len(block)} 句合演）"
                dialogue_lines_meta = [
                    {
                        "line_id": ln.line_id,
                        "speaker": str((char_map.get(ln.character_id) or {}).get("name") or "旁白"),
                        "text": ln.text.strip(),
                        "emotion_tag": ln.emotion_tag,
                    }
                    for ln in block
                ]
                if block and not block[0].prompt_directive:
                    block[0].prompt_directive = prompt_text
                scene.production_mode = "seed_audio_omni"
                _add_node(
                    CanvasNode(
                        id=nid,
                        type=CanvasNodeType.TAKE_COMPARE_NODE,
                        position=XYPosition(x=28, y=72 + b_idx * 292),
                        parent_id=group_id,
                        generated_by="ai_agent",
                        data={
                            "line_id": block[0].line_id if block else None,
                            "included_line_ids": [ln.line_id for ln in block],
                            "generation_mode": "omni_scene",
                            "scenario": "omni-dubbing",
                            "model": "seed_audio_v1_5",
                            "preferred_tts_plugin_id": "jimeng-seed-audio",
                            "character_id": block_char_ids[0] if block_char_ids else None,
                            "character_ids": block_char_ids,
                            "character_names": block_char_names,
                            "character_name": label_name,
                            "text": clean_summary,
                            "prompt_directive": prompt_text,
                            "attached_skill_ids": list(scene.attached_skill_ids or []),
                            "omni_params": dict(scene.omni_params or {}),
                            "dialogue_lines": dialogue_lines_meta,
                            "emotion_tag": "neutral",
                            "sfx_embedded": True,
                            "embedded_sfx": embedded_sfx,
                            "takes": [],
                            "active_take_id": None,
                            "track_target": TrackType.DIALOGUE_MAIN.value,
                            "pan": 0.0,
                            "gain_db": 0.0,
                            "status": "pending",
                        },
                    )
                )
                stats["takes"] += 1
                stats["omni_blocks"] += 1

                for cid_key in block_char_ids[:6]:
                    char_nid = char_node_id_by_char.get(cid_key)
                    if char_nid and char_nid in node_id_set:
                        edges.append(
                            CanvasEdge(
                                id=f"e-voice-{char_nid}-{nid}",
                                source=char_nid,
                                target=nid,
                                source_handle="voice",
                                target_handle="voice",
                                label="音色",
                                animated=False,
                            )
                        )
                if prev_take_id:
                    edges.append(
                        CanvasEdge(
                            id=f"e-seq-{prev_take_id}-{nid}",
                            source=prev_take_id,
                            target=nid,
                            source_handle="seq",
                            target_handle="seq",
                            label="播序",
                            animated=False,
                        )
                    )
                elif last_rundown_node_id:
                    edges.append(
                        CanvasEdge(
                            id=f"e-seq-{last_rundown_node_id}-{nid}",
                            source=last_rundown_node_id,
                            target=nid,
                            source_handle="seq",
                            target_handle="seq",
                            label="播序",
                            animated=False,
                        )
                    )
                elif script_node_id in node_id_set:
                    edges.append(
                        CanvasEdge(
                            id=f"e-script-{nid}",
                            source=script_node_id,
                            target=nid,
                            source_handle="seq",
                            target_handle="seq",
                            animated=False,
                        )
                    )
                prev_take_id = nid
                last_rundown_node_id = nid
                if fx_node_id:
                    edges.append(
                        CanvasEdge(
                            id=f"e-fx-{nid}-{fx_node_id}",
                            source=nid,
                            target=fx_node_id,
                            source_handle="audio",
                            target_handle="fx",
                            label="FX",
                            animated=True,
                        )
                    )
        else:
            for l_idx, line in enumerate(scene.lines):
                if line.line_id in locked_line_ids:
                    continue
                nid = f"node-take-{line.line_id}"
                if nid in locked_ids:
                    continue

                is_overlap = line.text.lstrip().startswith("——") or any(mk in line.text for mk in _OVERLAP_MARKERS)
                is_far = any(mk in line.text for mk in _FAR_MARKERS)
                pan = -0.45 if any(mk in line.text for mk in _LEFT_MARKERS) else 0.45 if any(mk in line.text for mk in _RIGHT_MARKERS) else 0.0
                gain_db = -3.5 if is_far else 0.0
                has_takes = len(line.takes) > 0
                char_info = char_map.get(line.character_id)

                _add_node(
                    CanvasNode(
                        id=nid,
                        type=CanvasNodeType.TAKE_COMPARE_NODE,
                        position=XYPosition(x=28, y=72 + l_idx * 292),
                        parent_id=group_id,
                        generated_by="ai_agent",
                        data={
                            "line_id": line.line_id,
                            "character_id": line.character_id,
                            "character_name": char_info["name"] if char_info else "旁白",
                            "text": line.text,
                            "emotion_tag": line.emotion_tag,
                            "active_take_id": line.active_take_id,
                            "takes": [t.model_dump(mode="json") for t in line.takes],
                            "track_target": TrackType.DIALOGUE_OVERLAP.value if is_overlap else TrackType.DIALOGUE_MAIN.value,
                            "pan": pan,
                            "gain_db": gain_db,
                            "status": "ready" if has_takes else "pending",
                        },
                    )
                )
                stats["takes"] += 1

                # Bind character voice edge
                char_nid = char_node_id_by_char.get(line.character_id)
                if char_nid and char_nid in node_id_set:
                    edges.append(
                        CanvasEdge(
                            id=f"e-voice-{char_nid}-{nid}",
                            source=char_nid,
                            target=nid,
                            source_handle="voice",
                            target_handle="voice",
                            label="音色",
                            animated=False,
                        )
                    )

                # Sequence edge connecting dialogue lines in order
                if prev_take_id:
                    edges.append(
                        CanvasEdge(
                            id=f"e-seq-{prev_take_id}-{nid}",
                            source=prev_take_id,
                            target=nid,
                            source_handle="seq",
                            target_handle="seq",
                            label="播序",
                            animated=False,
                        )
                    )
                elif last_rundown_node_id:
                    edges.append(
                        CanvasEdge(
                            id=f"e-seq-{last_rundown_node_id}-{nid}",
                            source=last_rundown_node_id,
                            target=nid,
                            source_handle="seq",
                            target_handle="seq",
                            label="播序",
                            animated=False,
                        )
                    )
                elif script_node_id in node_id_set:
                    edges.append(
                        CanvasEdge(
                            id=f"e-script-{nid}",
                            source=script_node_id,
                            target=nid,
                            source_handle="seq",
                            target_handle="seq",
                            animated=False,
                        )
                    )
                prev_take_id = nid
                last_rundown_node_id = nid

                # Attach scene acoustic FX node (or per-line FX if specific cue matches line only)
                line_space, _, _ = _infer_scene_space(line.text)
                if fx_node_id and (line_space == space_preset or l_idx == 0 or is_far):
                    edges.append(
                        CanvasEdge(
                            id=f"e-fx-{nid}-{fx_node_id}",
                            source=nid,
                            target=fx_node_id,
                            source_handle="audio",
                            target_handle="fx",
                            label="FX",
                            animated=True,
                        )
                    )

                # Extract and anchor SFX nodes
                for cue_idx, (cue_label, cue_query) in enumerate(_extract_sfx_cues(line)):
                    sfx_nid = f"node-sfx-{line.line_id}-{cue_idx}"
                    if sfx_nid in locked_ids:
                        continue
                    asset_id: str | None = None
                    asset_name: str | None = None
                    asset_dur: int | None = None
                    if auto_bind_assets:
                        asset_id, asset_name, asset_dur = await _find_best_local_asset(
                            session,
                            registry,
                            cue_query,
                            [AssetKind.SFX.value],
                            mood=scene_mood,
                            project_id=ep.project_id,
                            search_plugin_id=search_plugin_id,
                        )
                    _add_node(
                        CanvasNode(
                            id=sfx_nid,
                            type=CanvasNodeType.MUSIC_SFX_NODE,
                            position=XYPosition(x=688, y=72 + sfx_count_in_scene * 240),
                            parent_id=group_id,
                            generated_by="ai_agent",
                            data={
                                "label": f"音效：{cue_label}",
                                "search_query": cue_query,
                                "track_type": TrackType.SFX_ANCHORED.value,
                                "media_asset_id": asset_id,
                                "media_name": asset_name or f"待绑定 ({cue_label})",
                                "duration_ms": asset_dur or 1200,
                                "gain_db": -2.0,
                                "pan": pan,
                                "start_ms": 0,
                                "auto_ducking": False,
                                "status": "ready" if asset_id else "pending",
                            },
                        )
                    )
                    edges.append(
                        CanvasEdge(
                            id=f"e-anchor-{nid}-{sfx_nid}",
                            source=nid,
                            target=sfx_nid,
                            source_handle="anchor",
                            target_handle="anchor",
                            label="锚定",
                            animated=True,
                        )
                    )
                    sfx_count_in_scene += 1
                    stats["sfx_nodes"] += 1

                # Director sticky note for polyphonic or intense emotion lines
                needs_note = bool(line.pinyin_overrides) or (line.emotion_tag.lower() in _INTENSE_EMOTIONS)
                if needs_note:
                    reasons: list[str] = []
                    if line.pinyin_overrides:
                        reasons.append(f"多音字校验({len(line.pinyin_overrides)}处)")
                    if line.emotion_tag.lower() in _INTENSE_EMOTIONS:
                        reasons.append(f"高难度情绪[{line.emotion_tag}]")
                    sticky_nid = f"node-sticky-{line.line_id}"
                    if sticky_nid not in locked_ids:
                        _add_node(
                            CanvasNode(
                                id=sticky_nid,
                                type=CanvasNodeType.REVIEW_STICKY_NODE,
                                position=XYPosition(x=996, y=72 + sticky_count_in_scene * 200),
                                parent_id=group_id,
                                generated_by="ai_agent",
                                data={
                                    "note": f"AI导演提示：{' / '.join(reasons)}，建议重点多抽 Take 盲听对比。",
                                    "status": "ready",
                                },
                            )
                        )
                        edges.append(
                            CanvasEdge(
                                id=f"e-note-{nid}-{sticky_nid}",
                                source=nid,
                                target=sticky_nid,
                                source_handle="anchor",
                                target_handle="anchor",
                                label="备注",
                                animated=False,
                            )
                        )
                        sticky_count_in_scene += 1
                        stats["sticky_notes"] += 1

        # Per-scene BGM & Room Tone nodes
        ambient_base_y = max(72 + sfx_count_in_scene * 240, 260)
        bgm_nid = f"node-bgm-{scene.scene_id}"
        if bgm_nid not in locked_ids:
            bgm_id, bgm_name, bgm_dur = (None, None, None)
            if auto_bind_assets:
                bgm_id, bgm_name, bgm_dur = await _find_best_local_asset(
                    session,
                    registry,
                    scene_mood,
                    [AssetKind.BGM.value],
                    mood=scene_mood,
                    project_id=ep.project_id,
                    search_plugin_id=search_plugin_id,
                )
            est_dur_s = max(30, min(360, max(45, len(scene.lines) * 6)))
            if is_radio_program:
                music_prompt = (
                    f"广播节目《{ep.title}》环节「{scene.title}」专用片花/新闻垫乐/DJ 转场音乐床，"
                    f"{scene_mood}风格，干净明亮节奏稳定，无主唱人声，频段避让人声中频，适合主播口播时自动闪避铺底。"
                )
            else:
                music_prompt = f"广播剧《{ep.title}》场次「{scene.title}」配乐，{scene_mood}氛围，电影感弦乐与氛围合成器，慢至中速，纯音乐无人声，留白克制适合对白铺底。"
            _add_node(
                CanvasNode(
                    id=bgm_nid,
                    type=CanvasNodeType.MUSIC_SFX_NODE,
                    position=XYPosition(x=688, y=ambient_base_y),
                    parent_id=group_id,
                    generated_by="ai_agent",
                    data={
                        "label": f"配乐：{scene_mood}",
                        "search_query": scene_mood,
                        "music_plugin_id": "jimeng-seed-music",
                        "music_prompt": music_prompt,
                        "music_duration_s": est_dur_s,
                        "track_type": TrackType.BGM.value,
                        "media_asset_id": bgm_id,
                        "media_name": bgm_name or f"待绑定 ({scene_mood})",
                        "duration_ms": bgm_dur or (est_dur_s * 1000 if generation_mode == "seed_audio_omni" else 6000),
                        "auto_ducking": True,
                        "gain_db": -6.0,
                        "pan": 0.0,
                        "start_ms": 0,
                        "status": "ready" if bgm_id else "pending",
                    },
                )
            )
            stats["bgm_nodes"] += 1

        rt_nid = f"node-rt-{scene.scene_id}"
        if rt_nid not in locked_ids:
            rt_query = f"环境 底噪 {space_label or scene.title}"
            rt_id, rt_name, rt_dur = (None, None, None)
            if auto_bind_assets:
                rt_id, rt_name, rt_dur = await _find_best_local_asset(
                    session,
                    registry,
                    rt_query,
                    [AssetKind.ROOM_TONE.value],
                    project_id=ep.project_id,
                    search_plugin_id=search_plugin_id,
                )
            _add_node(
                CanvasNode(
                    id=rt_nid,
                    type=CanvasNodeType.MUSIC_SFX_NODE,
                    position=XYPosition(x=688, y=ambient_base_y + 240),
                    parent_id=group_id,
                    generated_by="ai_agent",
                    data={
                        "label": f"底噪：{scene.title}",
                        "search_query": rt_query,
                        "track_type": TrackType.ROOM_TONE.value,
                        "media_asset_id": rt_id,
                        "media_name": rt_name or "待绑定 (室内底噪)",
                        "duration_ms": rt_dur or 5000,
                        "auto_ducking": False,
                        "gain_db": -18.0,
                        "pan": 0.0,
                        "start_ms": 0,
                        "status": "ready" if rt_id else "pending",
                    },
                )
            )
            stats["room_tone_nodes"] += 1

        # Adjust scene group height cleanly to enclose every child node
        child_bottoms = [
            n.position.y + 320
            for n in nodes
            if n.parent_id == group_id
        ]
        if child_bottoms:
            for gn in nodes:
                if gn.id == group_id:
                    gn.data["height"] = max(group_h, int(max(child_bottoms) + 40))
                    break

    # Re-append locked non-group nodes & preserve edges touching locked nodes
    for ln in locked_non_groups:
        _add_node(ln)
    if preserve_locked and locked_ids:
        existing_edge_ids = {e.id for e in edges}
        for e in existing_graph.edges:
            if (e.source in locked_ids or e.target in locked_ids) and e.source in node_id_set and e.target in node_id_set:
                if e.id not in existing_edge_ids:
                    edges.append(e)
                    existing_edge_ids.add(e.id)

    if ir.scenes:
        if generation_mode != "hybrid":
            for sc in ir.scenes:
                sc.production_mode = "seed_audio_omni" if generation_mode == "seed_audio_omni" else "per_line"
        ep.script_ir_json = dict(ir.model_dump(mode="json"))

    graph = CanvasGraph(episode_id=episode_id, nodes=nodes, edges=edges)
    ep.canvas_graph_json = dict(graph.model_dump(mode="json"))
    ep.updated_at = _utc_now()
    session.add(ep)
    await session.commit()
    await session.refresh(ep)

    return {
        "canvas": graph.model_dump(mode="json"),
        "stats": stats,
        "llm_plugin_id": used_llm_id,
    }
