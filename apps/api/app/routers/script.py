from __future__ import annotations

import json
import uuid
from collections.abc import AsyncIterator
from datetime import UTC, datetime
from typing import Any

from fastapi import APIRouter, Depends, HTTPException, Request, status
from pydantic import BaseModel
from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

from vox_contracts import (
    CharacterBible,
    LineTake,
    PluginCapability,
    QAReport,
    ScriptIR,
    ScriptLine,
    ScriptScene,
    TTSRequest,
)

from ..core.database import yield_session
from ..models.tables import CharacterBibleRow, EpisodeRow
from ..plugins.limiter import ConcurrencyLimitExceeded
from ..plugins.pipeline import PluginPipelineService
from ..plugins.registry import (
    PluginCapabilityMismatchError,
    PluginNotFoundError,
    PluginRegistryService,
)

router = APIRouter(prefix="/api/v1/episodes/{episode_id}/script", tags=["script"])


def _utc_now() -> datetime:
    return datetime.now(UTC)


async def get_db_session(request: Request) -> AsyncIterator[AsyncSession]:
    async for session in yield_session(request.app.state.session_factory):
        yield session


def get_registry(request: Request) -> PluginRegistryService:
    return request.app.state.plugin_registry


def get_pipeline(request: Request) -> PluginPipelineService:
    return request.app.state.plugin_pipeline


class SegmentScriptRequest(BaseModel):
    raw_text: str
    llm_plugin_id: str | None = None
    auto_create_characters: bool = True


class SynthesizeLineRequest(BaseModel):
    tts_plugin_id: str | None = None
    voice_asset_id: str | None = None
    run_asr_qa: bool = True
    asr_plugin_id: str | None = None
    simulate_asr_error: bool = False


class SynthesizeAllRequest(BaseModel):
    only_missing: bool = True
    tts_plugin_id: str | None = None
    run_asr_qa: bool = True
    asr_plugin_id: str | None = None


async def _load_project_characters(
    session: AsyncSession, project_id: str
) -> list[CharacterBibleRow]:
    stmt = (
        select(CharacterBibleRow)
        .where(CharacterBibleRow.project_id == project_id)
        .order_by(CharacterBibleRow.created_at.asc())
    )
    return list((await session.execute(stmt)).scalars().all())


def _char_row_to_dto(row: CharacterBibleRow) -> CharacterBible:
    return CharacterBible(
        character_id=row.character_id,
        name=row.name,
        aliases=list(row.aliases_json or []),
        voice_asset_id=row.voice_asset_id,
        preferred_tts_plugin_id=row.preferred_tts_plugin_id,
        default_params=dict(row.default_params_json or {}),
    )


async def _get_episode_or_404(session: AsyncSession, episode_id: str) -> EpisodeRow:
    ep = await session.get(EpisodeRow, episode_id)
    if ep is None:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail=f"Episode '{episode_id}' not found")
    return ep


async def _load_script_ir(session: AsyncSession, ep: EpisodeRow) -> ScriptIR:
    char_rows = await _load_project_characters(session, ep.project_id)
    char_dtos = [_char_row_to_dto(r) for r in char_rows]
    if ep.script_ir_json:
        ir = ScriptIR.model_validate(ep.script_ir_json)
        # Keep project CharacterBible synchronized with episode view.
        ir.characters = char_dtos or ir.characters
        return ir
    return ScriptIR(episode_id=ep.episode_id, characters=char_dtos, scenes=[], version=1)


def _find_line(ir: ScriptIR, line_id: str) -> ScriptLine | None:
    for scene in ir.scenes:
        for line in scene.lines:
            if line.line_id == line_id:
                return line
    return None


@router.get("", response_model=ScriptIR)
async def get_script(
    episode_id: str,
    session: AsyncSession = Depends(get_db_session),
) -> ScriptIR:
    ep = await _get_episode_or_404(session, episode_id)
    return await _load_script_ir(session, ep)


@router.put("", response_model=ScriptIR)
async def save_script(
    episode_id: str,
    payload: ScriptIR,
    session: AsyncSession = Depends(get_db_session),
) -> ScriptIR:
    ep = await _get_episode_or_404(session, episode_id)
    ir = payload.model_copy(update={"episode_id": episode_id})
    ep.script_ir_json = dict(ir.model_dump(mode="json"))
    ep.updated_at = _utc_now()
    session.add(ep)
    await session.commit()
    await session.refresh(ep)
    return ir


@router.post("/segment")
async def segment_script(
    episode_id: str,
    payload: SegmentScriptRequest,
    session: AsyncSession = Depends(get_db_session),
    registry: PluginRegistryService = Depends(get_registry),
) -> dict[str, Any]:
    ep = await _get_episode_or_404(session, episode_id)
    if not payload.raw_text.strip():
        raise HTTPException(status_code=status.HTTP_400_BAD_REQUEST, detail="raw_text cannot be empty")

    try:
        llm_plugin_id, llm_res = await registry.invoke(
            session=session,
            capability=PluginCapability.LLM,
            payload={
                "messages": [
                    {
                        "role": "system",
                        "content": "你是广播剧/有声书剧本拆解助手，请将文本拆解为 scenes[].lines[]（JSON 格式）。",
                    },
                    {"role": "user", "content": payload.raw_text},
                ],
                "temperature": 0.2,
            },
            plugin_id=payload.llm_plugin_id,
            project_id=ep.project_id,
        )
    except ConcurrencyLimitExceeded as exc:
        raise HTTPException(status_code=status.HTTP_429_TOO_MANY_REQUESTS, detail=str(exc)) from exc
    except PluginNotFoundError as exc:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail=str(exc)) from exc
    except (PluginCapabilityMismatchError, ValueError) as exc:
        raise HTTPException(status_code=status.HTTP_400_BAD_REQUEST, detail=str(exc)) from exc

    parsed = llm_res.get("parsed_json")
    if parsed is None:
        try:
            parsed = json.loads(str(llm_res.get("content", "{}")))
        except Exception:
            parsed = None

    raw_scenes = parsed.get("scenes") if isinstance(parsed, dict) else None
    editing_suggestions: list[str] = (
        list(parsed.get("editing_suggestions", [])) if isinstance(parsed, dict) else []
    )

    if not raw_scenes:
        fallback_lines = []
        for idx, raw_line in enumerate(payload.raw_text.splitlines(), start=1):
            stripped = raw_line.strip()
            if not stripped:
                continue
            if "：" in stripped:
                speaker, text = stripped.split("：", 1)
            elif ":" in stripped:
                speaker, text = stripped.split(":", 1)
            else:
                speaker, text = "旁白", stripped
            fallback_lines.append(
                {
                    "line_id": f"line-{idx}",
                    "speaker": speaker.strip() or "旁白",
                    "text": text.strip() or stripped,
                    "emotion_tag": "neutral",
                    "sfx_hints": [],
                }
            )
        raw_scenes = [{"scene_id": "scene-1", "title": "场景一", "lines": fallback_lines}]

    char_rows = await _load_project_characters(session, ep.project_id)
    char_by_name: dict[str, CharacterBibleRow] = {}
    for cr in char_rows:
        char_by_name[cr.name.strip().lower()] = cr
        for alias in cr.aliases_json or []:
            char_by_name[str(alias).strip().lower()] = cr

    scenes_out: list[ScriptScene] = []
    for s_idx, s_raw in enumerate(raw_scenes, start=1):
        lines_out: list[ScriptLine] = []
        for l_idx, l_raw in enumerate(s_raw.get("lines", []), start=1):
            speaker = str(l_raw.get("speaker") or l_raw.get("character") or "旁白").strip()
            key = speaker.lower()
            char_row = char_by_name.get(key)
            if char_row is None and payload.auto_create_characters:
                char_row = CharacterBibleRow(
                    character_id=f"char-{uuid.uuid4().hex[:10]}",
                    project_id=ep.project_id,
                    name=speaker,
                    aliases_json=[],
                    voice_asset_id=None,
                    preferred_tts_plugin_id=None,
                    default_params_json={},
                    created_at=_utc_now(),
                )
                session.add(char_row)
                char_rows.append(char_row)
                char_by_name[key] = char_row
            char_id = char_row.character_id if char_row else f"char-{speaker}"
            lines_out.append(
                ScriptLine(
                    line_id=str(l_raw.get("line_id") or f"s{s_idx}-line-{l_idx}"),
                    character_id=char_id,
                    text=str(l_raw.get("text", "")).strip(),
                    emotion_tag=str(l_raw.get("emotion_tag") or "neutral"),
                    sfx_hints=[str(h) for h in (l_raw.get("sfx_hints") or [])],
                    bgm_mood=l_raw.get("bgm_mood"),
                )
            )
        scenes_out.append(
            ScriptScene(
                scene_id=str(s_raw.get("scene_id") or f"scene-{s_idx}"),
                title=str(s_raw.get("title") or f"场景 {s_idx}"),
                description=str(s_raw.get("description") or ""),
                lines=lines_out,
            )
        )

    existing_ver = int((ep.script_ir_json or {}).get("version", 0))
    ir = ScriptIR(
        episode_id=episode_id,
        characters=[_char_row_to_dto(r) for r in char_rows],
        scenes=scenes_out,
        version=existing_ver + 1,
    )
    ep.script_ir_json = dict(ir.model_dump(mode="json"))
    ep.updated_at = _utc_now()
    session.add(ep)
    await session.commit()
    await session.refresh(ep)

    return {
        "script_ir": ir.model_dump(mode="json"),
        "llm_plugin_id": llm_plugin_id,
        "editing_suggestions": editing_suggestions,
    }


async def _synthesize_single_line(
    session: AsyncSession,
    pipeline: PluginPipelineService,
    ep: EpisodeRow,
    ir: ScriptIR,
    line: ScriptLine,
    *,
    tts_plugin_id: str | None = None,
    voice_asset_id: str | None = None,
    run_asr_qa: bool = True,
    asr_plugin_id: str | None = None,
    simulate_asr_error: bool = False,
) -> dict[str, Any]:
    char_map = {c.character_id: c for c in ir.characters}
    char = char_map.get(line.character_id)
    chosen_plugin = tts_plugin_id or (char.preferred_tts_plugin_id if char else None)
    chosen_voice = voice_asset_id or (char.voice_asset_id if char else None)

    tts_req = TTSRequest(
        text=line.text,
        pinyin_overrides=line.pinyin_overrides,
        voice_id=chosen_voice,
        emotion_tag=line.emotion_tag,
        speed_factor=line.speed_factor,
        target_duration_ms=line.target_duration_ms,
        sample_rate=48000,
    )
    res = await pipeline.synthesize_with_pipeline(
        session=session,
        tts_request=tts_req,
        plugin_id=chosen_plugin,
        project_id=ep.project_id,
        asset_name=f"{ep.episode_id}_{line.line_id}",
        run_asr_qa=run_asr_qa,
        asr_plugin_id=asr_plugin_id,
        asr_params={"simulate_error": True} if simulate_asr_error else None,
    )
    asset = res["media_asset"]
    take = LineTake(
        take_id=f"take-{uuid.uuid4().hex[:8]}",
        plugin_id=res["plugin_id"],
        media_asset_id=asset["media_asset_id"],
        duration_ms=int(asset["duration_ms"]),
        emotion_tag=line.emotion_tag,
        speed_factor=line.speed_factor,
        params={"voice_id": chosen_voice} if chosen_voice else {},
    )
    line.takes.append(take)
    line.active_take_id = take.take_id
    if res.get("qa_report"):
        line.qa_report = QAReport.model_validate(res["qa_report"])
    return res


@router.post("/lines/{line_id}/synthesize")
async def synthesize_script_line(
    episode_id: str,
    line_id: str,
    payload: SynthesizeLineRequest,
    session: AsyncSession = Depends(get_db_session),
    pipeline: PluginPipelineService = Depends(get_pipeline),
) -> dict[str, Any]:
    ep = await _get_episode_or_404(session, episode_id)
    ir = await _load_script_ir(session, ep)
    line = _find_line(ir, line_id)
    if line is None:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail=f"Line '{line_id}' not found")

    try:
        res = await _synthesize_single_line(
            session,
            pipeline,
            ep,
            ir,
            line,
            tts_plugin_id=payload.tts_plugin_id,
            voice_asset_id=payload.voice_asset_id,
            run_asr_qa=payload.run_asr_qa,
            asr_plugin_id=payload.asr_plugin_id,
            simulate_asr_error=payload.simulate_asr_error,
        )
    except ConcurrencyLimitExceeded as exc:
        raise HTTPException(status_code=status.HTTP_429_TOO_MANY_REQUESTS, detail=str(exc)) from exc
    except PluginNotFoundError as exc:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail=str(exc)) from exc
    except (PluginCapabilityMismatchError, ValueError) as exc:
        raise HTTPException(status_code=status.HTTP_400_BAD_REQUEST, detail=str(exc)) from exc

    ep.script_ir_json = dict(ir.model_dump(mode="json"))
    ep.updated_at = _utc_now()
    session.add(ep)
    await session.commit()
    await session.refresh(ep)

    return {
        "line": line.model_dump(mode="json"),
        "media_asset": res["media_asset"],
        "qa_report": res["qa_report"],
        "plugin_id": res["plugin_id"],
    }


@router.post("/synthesize-all")
async def synthesize_all_lines(
    episode_id: str,
    payload: SynthesizeAllRequest,
    session: AsyncSession = Depends(get_db_session),
    pipeline: PluginPipelineService = Depends(get_pipeline),
) -> dict[str, Any]:
    ep = await _get_episode_or_404(session, episode_id)
    ir = await _load_script_ir(session, ep)
    synthesized_count = 0

    for scene in ir.scenes:
        for line in scene.lines:
            if payload.only_missing and line.active_take_id:
                continue
            await _synthesize_single_line(
                session,
                pipeline,
                ep,
                ir,
                line,
                tts_plugin_id=payload.tts_plugin_id,
                run_asr_qa=payload.run_asr_qa,
                asr_plugin_id=payload.asr_plugin_id,
            )
            synthesized_count += 1

    ep.script_ir_json = dict(ir.model_dump(mode="json"))
    ep.updated_at = _utc_now()
    session.add(ep)
    await session.commit()
    await session.refresh(ep)

    return {
        "script_ir": ir.model_dump(mode="json"),
        "synthesized_count": synthesized_count,
    }
