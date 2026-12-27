from __future__ import annotations

from datetime import UTC, datetime
from typing import Any

from sqlalchemy.ext.asyncio import AsyncSession

from vox_contracts import PluginCapability, TimelineJSON, TrackType

from ..models.tables import EpisodeRow
from ..plugins.registry import PluginRegistryService


async def run_editing_advice_agent(
    session: AsyncSession,
    registry: PluginRegistryService,
    episode_id: str,
    *,
    llm_plugin_id: str | None = None,
    apply_adjustments: bool = False,
) -> dict[str, Any]:
    """Analyze timeline pacing, dead-air gaps, overlaps, and beds, backed by LLMPlugin."""
    ep = await session.get(EpisodeRow, episode_id)
    if ep is None:
        raise KeyError(f"Episode '{episode_id}' not found")

    timeline = TimelineJSON.model_validate(ep.timeline_json) if ep.timeline_json else None
    proposed_adjustments: list[dict[str, Any]] = []
    stats: dict[str, Any] = {
        "long_gaps": 0,
        "has_bgm": False,
        "has_room_tone": False,
        "overlap_clips": 0,
    }

    if timeline is not None:
        main_track = next((t for t in timeline.tracks if t.track_type == TrackType.DIALOGUE_MAIN), None)
        overlap_track = next((t for t in timeline.tracks if t.track_type == TrackType.DIALOGUE_OVERLAP), None)
        bgm_track = next((t for t in timeline.tracks if t.track_type == TrackType.BGM), None)
        rt_track = next((t for t in timeline.tracks if t.track_type == TrackType.ROOM_TONE), None)

        stats["has_bgm"] = bool(bgm_track and bgm_track.clips)
        stats["has_room_tone"] = bool(rt_track and rt_track.clips)
        stats["overlap_clips"] = len(overlap_track.clips) if overlap_track else 0

        if main_track and len(main_track.clips) >= 2:
            sorted_clips = sorted(main_track.clips, key=lambda c: c.start_ms)
            for prev_clip, cur_clip in zip(sorted_clips, sorted_clips[1:]):
                gap_ms = cur_clip.start_ms - (prev_clip.start_ms + prev_clip.duration_ms)
                if gap_ms > 800:
                    stats["long_gaps"] += 1
                    proposed_adjustments.append(
                        {
                            "clip_id": cur_clip.clip_id,
                            "action": "tighten_gap",
                            "from_gap_ms": gap_ms,
                            "target_gap_ms": 300,
                            "reason": f"对白停顿达 {gap_ms}ms，建议收紧至 300ms 气口以提升节奏紧凑度。",
                        }
                    )

            if apply_adjustments and proposed_adjustments:
                delta = 0
                for prev_clip, cur_clip in zip(sorted_clips, sorted_clips[1:]):
                    cur_clip.start_ms = max(0, cur_clip.start_ms - delta)
                    gap_ms = cur_clip.start_ms - (prev_clip.start_ms + prev_clip.duration_ms)
                    if gap_ms > 800:
                        shift = gap_ms - 300
                        cur_clip.start_ms -= shift
                        delta += shift
                main_track.clips = sorted_clips
                ep.timeline_json = dict(timeline.model_dump(mode="json"))
                ep.updated_at = datetime.now(UTC)
                session.add(ep)
                await session.commit()

    prompt = (
        f"剧集：{ep.title}\n"
        f"长停顿(>800ms)数量：{stats['long_gaps']}\n"
        f"抢话叠声片段数：{stats['overlap_clips']}\n"
        f"是否铺设 BGM：{stats['has_bgm']}\n"
        f"是否铺设 Room Tone：{stats['has_room_tone']}\n"
        "请给出精简剪辑节奏与抢话重叠建议。"
    )
    used_llm_id, llm_res = await registry.invoke(
        session=session,
        capability=PluginCapability.LLM,
        payload={
            "messages": [
                {
                    "role": "system",
                    "content": (
                        "你是广电广播剧剪辑指导 Agent。请严格输出合法 JSON 对象："
                        "{\"editing_suggestions\": [\"建议1\", \"建议2\", \"建议3\"]}，"
                        "给出 3-5 条精简可执行的剪辑节奏、气口、闪避与声场建议。"
                    ),
                },
                {"role": "user", "content": prompt},
            ],
            "temperature": 0.3,
            "response_schema": {"type": "object"},
            "params": {"max_tokens": 1024},
        },
        plugin_id=llm_plugin_id,
        project_id=ep.project_id,
    )

    suggestions: list[str] = []
    parsed = llm_res.get("parsed_json")
    if isinstance(parsed, dict) and isinstance(parsed.get("editing_suggestions"), list):
        suggestions.extend(str(s).strip() for s in parsed["editing_suggestions"] if str(s).strip())
    elif isinstance(llm_res.get("content"), str) and llm_res["content"].strip():
        for raw_ln in llm_res["content"].splitlines():
            clean = raw_ln.strip().lstrip("-•*0123456789.、) ").strip()
            if clean and not clean.startswith("{") and not clean.startswith("}"):
                suggestions.append(clean)
        suggestions = suggestions[:6]
    if not stats["has_room_tone"]:
        suggestions.append("当前未检测到 Room Tone 环境底噪轨，建议铺设低电平室内底噪防止句间死寂。")
    if not stats["has_bgm"]:
        suggestions.append("当前未铺设 BGM，可前往资产库搜索并启用 Lookahead 自动闪避。")

    return {
        "episode_id": episode_id,
        "llm_plugin_id": used_llm_id,
        "stats": stats,
        "suggestions": suggestions,
        "proposed_adjustments": proposed_adjustments,
        "adjustments_applied": bool(apply_adjustments and proposed_adjustments),
    }
