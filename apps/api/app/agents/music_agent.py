from __future__ import annotations

import json
import re
from typing import Any

from sqlalchemy.ext.asyncio import AsyncSession

from vox_contracts import AssetKind, PluginCapability, ScriptIR

from ..models.tables import EpisodeRow
from ..plugins.pipeline import media_row_to_dto
from ..plugins.registry import PluginRegistryService
from ..services.embeddings import search_media_semantic
from ..services.prompt_registry import get_system_prompt


def _extract_llm_keywords(llm_res: dict[str, Any], base_query: str) -> tuple[str, list[str]]:
    """Parse expanded keywords/mood from LLMPlugin output without discarding the response."""
    keywords: list[str] = []
    parsed = llm_res.get("parsed_json")
    if parsed is None:
        raw_content = str(llm_res.get("content") or "").strip()
        if raw_content.startswith("{"):
            try:
                parsed = json.loads(raw_content)
            except Exception:
                parsed = None
        elif raw_content:
            # Split plain-text comma/space/slash keyword lists
            tokens = [t.strip() for t in re.split(r"[,，、;；\s/|]+", raw_content) if t.strip()]
            keywords.extend([t for t in tokens if len(t) <= 20][:6])

    if isinstance(parsed, dict):
        for key in ("keywords", "expanded_keywords", "tags"):
            vals = parsed.get(key)
            if isinstance(vals, list):
                keywords.extend(str(v).strip() for v in vals if str(v).strip())
        for key in ("expanded_query", "query", "mood"):
            val = parsed.get(key)
            if isinstance(val, str) and val.strip():
                keywords.append(val.strip())
        # Extract hints from structured script JSON if returned by a generic LLM
        for scene in parsed.get("scenes") or []:
            if isinstance(scene, dict):
                for ln in scene.get("lines") or []:
                    if isinstance(ln, dict):
                        for h in ln.get("sfx_hints") or []:
                            if str(h).strip():
                                keywords.append(str(h).strip())
                        if ln.get("bgm_mood"):
                            keywords.append(str(ln["bgm_mood"]).strip())

    # Deduplicate while preserving order
    deduped: list[str] = []
    seen: set[str] = set()
    for term in [base_query, *keywords]:
        clean = term.strip()
        if not clean or clean.lower() in seen:
            continue
        seen.add(clean.lower())
        deduped.append(clean)

    expanded_query = " ".join(deduped[:6])
    return expanded_query, deduped[1:7]


async def run_music_recommendation_agent(
    session: AsyncSession,
    registry: PluginRegistryService,
    episode_id: str,
    *,
    llm_plugin_id: str | None = None,
    search_plugin_id: str | None = None,
) -> dict[str, Any]:
    """Expand scene/mood hints via LLMPlugin and match BGM/SFX/Room Tone via pgvector + MediaSearchPlugin."""
    ep = await session.get(EpisodeRow, episode_id)
    if ep is None:
        raise KeyError(f"Episode '{episode_id}' not found")

    ir = (
        ScriptIR.model_validate(ep.script_ir_json)
        if ep.script_ir_json
        else ScriptIR(episode_id=episode_id)
    )

    recommendations: list[dict[str, Any]] = []
    kinds = [AssetKind.BGM.value, AssetKind.SFX.value, AssetKind.ROOM_TONE.value]

    for scene in ir.scenes:
        sfx_hints: list[str] = []
        mood: str | None = None
        for line in scene.lines:
            sfx_hints.extend(line.sfx_hints)
            if not mood and line.bgm_mood:
                mood = line.bgm_mood

        base_query = sfx_hints[0] if sfx_hints else (mood or "悬疑")
        sys_prompt = await get_system_prompt(
            session,
            "music_qa_rewrite",
            {"scene_title": scene.title, "query": base_query, "mood": mood or ""},
        )
        llm_id, llm_res = await registry.invoke(
            session=session,
            capability=PluginCapability.LLM,
            payload={
                "messages": [
                    {"role": "system", "content": sys_prompt},
                    {"role": "user", "content": f"场景：{scene.title} 关键词：{base_query} 情绪：{mood or ''}"},
                ]
            },
            plugin_id=llm_plugin_id,
            project_id=ep.project_id,
        )
        expanded_query, expanded_keywords = _extract_llm_keywords(llm_res, base_query)

        # Combine local pgvector semantic search with external MediaSearchPlugin
        local_scored = await search_media_semantic(
            session,
            expanded_query,
            kinds=kinds,
            limit=5,
        )
        local_hits = [
            {**media_row_to_dto(r).model_dump(mode="json"), "similarity_score": score}
            for r, score in local_scored
        ]

        used_search_id, search_res = await registry.invoke(
            session=session,
            capability=PluginCapability.MEDIA_SEARCH,
            payload={
                "query": expanded_query,
                "kinds": kinds,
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
                "query": base_query,
                "expanded_query": expanded_query,
                "expanded_keywords": expanded_keywords,
                "llm_plugin_id": llm_id,
                "search_plugin_id": used_search_id,
                "local_semantic_hits": local_hits,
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
        local_scored = await search_media_semantic(session, "底噪", kinds=kinds, limit=3)
        recommendations.append(
            {
                "scene_id": "default",
                "scene_title": "全局环境推荐",
                "query": "底噪",
                "expanded_query": "底噪",
                "expanded_keywords": [],
                "search_plugin_id": used_search_id,
                "local_semantic_hits": [
                    {**media_row_to_dto(r).model_dump(mode="json"), "similarity_score": score}
                    for r, score in local_scored
                ],
                "hits": search_res.get("hits", []),
            }
        )

    return {"episode_id": episode_id, "scenes": recommendations}
