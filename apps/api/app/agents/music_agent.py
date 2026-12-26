from __future__ import annotations

from typing import Any

from sqlalchemy.ext.asyncio import AsyncSession

from vox_contracts import AssetKind, PluginCapability, ScriptIR

from ..models.tables import EpisodeRow
from ..plugins.registry import PluginRegistryService


async def run_music_recommendation_agent(
    session: AsyncSession,
    registry: PluginRegistryService,
    episode_id: str,
    *,
    llm_plugin_id: str | None = None,
    search_plugin_id: str | None = None,
) -> dict[str, Any]:
    """Expand scene/mood hints via LLMPlugin and match BGM/SFX/Room Tone via MediaSearchPlugin."""
    ep = await session.get(EpisodeRow, episode_id)
    if ep is None:
        raise KeyError(f"Episode '{episode_id}' not found")

    ir = (
        ScriptIR.model_validate(ep.script_ir_json)
        if ep.script_ir_json
        else ScriptIR(episode_id=episode_id)
    )

    recommendations: list[dict[str, Any]] = []
    for scene in ir.scenes:
        sfx_hints: list[str] = []
        mood: str | None = None
        for line in scene.lines:
            sfx_hints.extend(line.sfx_hints)
            if not mood and line.bgm_mood:
                mood = line.bgm_mood

        query = sfx_hints[0] if sfx_hints else (mood or "悬疑")
        await registry.invoke(
            session=session,
            capability=PluginCapability.LLM,
            payload={
                "messages": [
                    {"role": "system", "content": "你是配乐与音效搜索词改写助手。"},
                    {"role": "user", "content": f"场景：{scene.title} 关键词：{query}"},
                ]
            },
            plugin_id=llm_plugin_id,
            project_id=ep.project_id,
        )
        used_search_id, search_res = await registry.invoke(
            session=session,
            capability=PluginCapability.MEDIA_SEARCH,
            payload={
                "query": query,
                "kinds": [AssetKind.BGM.value, AssetKind.SFX.value, AssetKind.ROOM_TONE.value],
                "mood": mood,
                "limit": 5,
            },
            plugin_id=search_plugin_id,
            project_id=ep.project_id,
        )
        recommendations.append(
            {
                "scene_id": scene.scene_id,
                "scene_title": scene.title,
                "query": query,
                "search_plugin_id": used_search_id,
                "hits": search_res.get("hits", []),
            }
        )

    if not recommendations:
        used_search_id, search_res = await registry.invoke(
            session=session,
            capability=PluginCapability.MEDIA_SEARCH,
            payload={"query": "底噪", "limit": 3},
            plugin_id=search_plugin_id,
            project_id=ep.project_id,
        )
        recommendations.append(
            {
                "scene_id": "default",
                "scene_title": "全局环境推荐",
                "query": "底噪",
                "search_plugin_id": used_search_id,
                "hits": search_res.get("hits", []),
            }
        )

    return {"episode_id": episode_id, "scenes": recommendations}
