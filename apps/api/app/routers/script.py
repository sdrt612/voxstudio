from __future__ import annotations

import json
import re
import uuid
from collections.abc import AsyncIterator
from datetime import UTC, datetime
from typing import Any, Literal

import httpx
from fastapi import APIRouter, Depends, HTTPException, Request, Response, status
from fastapi.responses import JSONResponse
from pydantic import BaseModel
from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

from vox_contracts import (
    CharacterBible,
    LineTake,
    PluginCapability,
    ProjectMode,
    QAReport,
    ScriptIR,
    ScriptLine,
    ScriptScene,
    TTSRequest,
)

from ..core.database import yield_session
from ..core.security import (
    PROJECT_EDIT_ROLES,
    AuthenticatedUser,
    get_optional_user,
    get_user_group_ids,
    is_system_admin,
    record_audit_log,
    require_creator_role,
    require_project_access,
)
from ..models.tables import CharacterBibleRow, EpisodeRow, MediaAssetRow, ProjectRow
from ..agents.canvas_director_agent import generate_ai_director_canvas
from ..harness.script_validator import parse_script_offline_clean, validate_script_structure
from ..services.canvas_compiler import CompileCanvasRequest, compile_canvas_graph
from ..services.jobs import AsyncJobService
from ..services.media_tagging import build_asset_content_tags, build_human_asset_name
from ..services.storage import StorageBackend
from ..plugins.limiter import ConcurrencyLimitExceeded
from ..plugins.pipeline import PluginPipelineService
from ..plugins.registry import (
    PluginCapabilityMismatchError,
    PluginNotFoundError,
    PluginRegistryService,
)
from ..services.prompt_registry import (
    format_skills_context,
    get_skills_by_ids,
    get_system_prompt,
    seed_builtin_prompts_and_skills,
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


class ScriptSegmentationValidationError(ValueError):
    """Raised when LLM script segmentation fails structure validation and offline fallback is disabled."""

    def __init__(
        self,
        message: str,
        *,
        errors: list[str],
        warnings: list[str] | None = None,
        stats: dict[str, Any] | None = None,
    ) -> None:
        super().__init__(message)
        self.errors = errors
        self.warnings = warnings or []
        self.stats = stats or {}


_THINK_TAG_RE = re.compile(r"<think>[\s\S]*?</think>", re.IGNORECASE)
_CODE_FENCE_RE = re.compile(r"```(?:json)?\s*([\s\S]*?)\s*```", re.IGNORECASE)


def _extract_json_payload(raw_content: str) -> dict[str, Any] | None:
    """Robustly extract a JSON object from LLM text containing <think> blocks, code fences, or prose."""
    txt = _THINK_TAG_RE.sub("", str(raw_content or "")).strip()
    if not txt:
        return None
    fence_match = _CODE_FENCE_RE.search(txt)
    if fence_match:
        candidate = fence_match.group(1).strip()
        try:
            obj = json.loads(candidate)
            if isinstance(obj, dict):
                return obj
        except Exception:
            txt = candidate
    try:
        obj = json.loads(txt)
        if isinstance(obj, dict):
            return obj
    except Exception:
        pass
    first_brace = txt.find("{")
    last_brace = txt.rfind("}")
    if first_brace != -1 and last_brace > first_brace:
        try:
            obj = json.loads(txt[first_brace : last_brace + 1])
            if isinstance(obj, dict):
                return obj
        except Exception:
            return None
    return None


class SegmentScriptRequest(BaseModel):
    raw_text: str
    llm_plugin_id: str | None = None
    auto_create_characters: bool = True
    production_mode: Literal["per_line", "seed_audio_omni"] = "per_line"
    skill_ids: list[str] | None = None
    style_preset: Literal["auto", "radio_drama", "radio_program", "audiobook", "video_dubbing"] = "auto"
    allow_offline_fallback: bool = False


class PushToTimelineRequest(BaseModel):
    apply_broadcast_packaging: bool = True
    auto_synthesize_missing: bool = False


_DEFAULT_FEMALE_VOICES = ("female-chengshu", "female-shaonv", "female-yujie", "audiobook_female_1")
_DEFAULT_MALE_VOICES = ("male-qn-jingying", "male-qn-qingse", "audiobook_male_1", "male-qn-badao")
_BROADCAST_MALE_VOICES = ("male-qn-jingying", "male-qn-qingse", "male-qn-badao")
_FEMALE_NAME_HINTS = ("女", "夏", "清", "姐", "母", "妈", "芳", "琳", "晓", "婷", "雪", "薇", "娜", "小美", "阿姨", "念", "晚")
_ELDER_NAME_HINTS = ("爷", "老", "伯", "叔", "翁", "苍老", "怀安", "大师", "祖")
_HOST_ALIAS_SEATS = ("男主播", "女主播", "主播1", "主持人", "播音员")


async def assign_default_sensory_voices(
    session: AsyncSession,
    project_id: str,
) -> list[CharacterBibleRow]:
    """Ensure every character in the project has a sensible sensory voice_id or voice master."""
    proj = await session.get(ProjectRow, project_id)
    is_broadcast = proj is not None and proj.mode == ProjectMode.RADIO_PROGRAM.value
    char_rows = await _load_project_characters(session, project_id)
    f_idx = 0
    m_idx = 0
    changed = False
    for row in char_rows:
        params = dict(row.default_params_json or {})
        if row.voice_asset_id or str(params.get("voice_id") or "").strip():
            continue
        name = row.name or ""
        if any(h in name for h in _ELDER_NAME_HINTS):
            voice_id = "audiobook_male_2"
        elif any(h in name for h in _FEMALE_NAME_HINTS):
            voice_id = _DEFAULT_FEMALE_VOICES[f_idx % len(_DEFAULT_FEMALE_VOICES)]
            f_idx += 1
        elif "旁白" in name or "报幕" in name:
            voice_id = "audiobook_male_1"
        elif is_broadcast:
            voice_id = _BROADCAST_MALE_VOICES[m_idx % len(_BROADCAST_MALE_VOICES)]
            m_idx += 1
        else:
            voice_id = _DEFAULT_MALE_VOICES[m_idx % len(_DEFAULT_MALE_VOICES)]
            m_idx += 1
        params["voice_id"] = voice_id
        row.default_params_json = params
        session.add(row)
        changed = True
    if changed:
        await session.commit()
        for row in char_rows:
            await session.refresh(row)
    return char_rows


class SynthesizeSceneOmniRequest(BaseModel):
    tts_plugin_id: str | None = "jimeng-seed-audio"
    prompt_override: str | None = None
    credit_ceiling: int | None = None
    reference_video_url: str | None = None
    omni_params: dict[str, Any] | None = None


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
    async_mode: bool = False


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
    response: Response,
    session: AsyncSession = Depends(get_db_session),
    user: AuthenticatedUser | None = Depends(get_optional_user),
) -> ScriptIR:
    ep = await _get_episode_or_404(session, episode_id)
    await require_project_access(session, ep.project_id, user)
    response.headers["X-Episode-Version"] = str(int(ep.version or 1))
    return await _load_script_ir(session, ep)


@router.put("", response_model=ScriptIR)
async def save_script(
    episode_id: str,
    payload: ScriptIR,
    request: Request,
    response: Response,
    session: AsyncSession = Depends(get_db_session),
    user: AuthenticatedUser | None = Depends(get_optional_user),
) -> ScriptIR:
    ep = await _get_episode_or_404(session, episode_id)
    if user is not None:
        await require_project_access(session, ep.project_id, user, allowed_roles=PROJECT_EDIT_ROLES)
    raw_exp = request.headers.get("x-expected-version")
    if raw_exp and raw_exp.strip().isdigit() and int(raw_exp.strip()) != int(ep.version or 1):
        raise HTTPException(
            status_code=status.HTTP_409_CONFLICT,
            detail=f"剧集已被其他协作者更新（当前版本 v{ep.version}），请刷新后再保存",
        )
    ir = payload.model_copy(update={"episode_id": episode_id})
    ep.script_ir_json = dict(ir.model_dump(mode="json"))
    ep.version = int(ep.version or 1) + 1
    ep.workspace_revision = int(ep.workspace_revision or 1) + 1
    ep.updated_at = _utc_now()
    session.add(ep)
    await session.commit()
    await session.refresh(ep)
    response.headers["X-Episode-Version"] = str(int(ep.version))
    return ir


async def run_script_segmentation(
    session: AsyncSession,
    registry: PluginRegistryService,
    ep: EpisodeRow,
    payload: SegmentScriptRequest,
) -> dict[str, Any]:
    episode_id = ep.episode_id
    if not payload.raw_text.strip():
        raise ValueError("raw_text cannot be empty")

    await seed_builtin_prompts_and_skills(session)
    proj = await session.get(ProjectRow, ep.project_id)
    effective_mode = (
        payload.style_preset
        if payload.style_preset != "auto"
        else (proj.mode if proj is not None else ProjectMode.RADIO_DRAMA.value)
    )
    is_radio_program = effective_mode == ProjectMode.RADIO_PROGRAM.value
    rcfg = dict((proj.radio_config_json if proj is not None else None) or {})
    db_chars_init = await _load_project_characters(session, ep.project_id)
    char_names_str = "、".join(c.name for c in db_chars_init) or "待自动识别"
    mode_note = (
        "本节目/剧集采用【Seed Audio 1.5 多角色场次直出】模式，可将同一场次/环节内 ≤6 位说话人的接话保持在同一 scene 中。"
        if payload.production_mode == "seed_audio_omni"
        else "本节目/剧集采用【逐句精控】模式，每条台词独立拆分以便精细调整字音与气口。"
    )
    prompt_key = (
        "script_segment_radio_program"
        if is_radio_program
        else (
            "script_segment_radio_drama"
            if effective_mode == ProjectMode.RADIO_DRAMA.value
            else "script_segment_audiobook"
        )
    )
    system_prompt = await get_system_prompt(
        session,
        prompt_key,
        {
            "program_type": str(rcfg.get("program_format") or effective_mode),
            "characters": char_names_str,
            "production_mode_note": mode_note,
        },
    )
    active_skill_ids = (
        list(payload.skill_ids)
        if payload.skill_ids is not None
        else list(rcfg.get("default_skill_ids") or [])
    )
    if active_skill_ids:
        skills = await get_skills_by_ids(session, active_skill_ids)
        if skills:
            system_prompt += "\n\n【已挂载创作规范（Skills）】\n" + format_skills_context(skills)

    messages: list[dict[str, str]] = [
        {"role": "system", "content": system_prompt},
        {"role": "user", "content": payload.raw_text},
    ]

    def _parse_and_validate(llm_response: dict[str, Any]) -> tuple[dict[str, Any] | None, list[dict[str, Any]], dict[str, Any], str]:
        raw_content = str(llm_response.get("content") or "")
        pj = llm_response.get("parsed_json")
        parsed_obj = pj if isinstance(pj, dict) else _extract_json_payload(raw_content)
        if parsed_obj is not None and not isinstance(parsed_obj.get("scenes"), list):
            # Try re-extracting from content in case upstream parsed_json was partial
            retry_obj = _extract_json_payload(raw_content)
            if isinstance(retry_obj, dict) and isinstance(retry_obj.get("scenes"), list):
                parsed_obj = retry_obj
        scenes_cand = parsed_obj.get("scenes") if isinstance(parsed_obj, dict) else None
        chars_cand = parsed_obj.get("characters") if isinstance(parsed_obj, dict) else None
        valid_scenes = scenes_cand if isinstance(scenes_cand, list) else []
        valid_chars = [c for c in chars_cand if isinstance(c, dict)] if isinstance(chars_cand, list) else None
        report = validate_script_structure(payload.raw_text, valid_scenes, valid_chars)
        if parsed_obj is None:
            report = {
                **report,
                "passed": False,
                "errors": ["LLM 返回内容无法解析为合法 JSON 对象（须包含 scenes 数组）", *report["errors"]],
            }
        return parsed_obj, valid_scenes, report, raw_content

    llm_plugin_id, llm_res = await registry.invoke(
        session=session,
        capability=PluginCapability.LLM,
        payload={
            "messages": messages,
            "temperature": 0.1,
            "response_schema": {"type": "object"},
            "params": {"max_tokens": 8192},
        },
        plugin_id=payload.llm_plugin_id,
        project_id=ep.project_id,
    )
    parsed, raw_scenes, val_report, raw_content = _parse_and_validate(llm_res)

    # Automatic self-check retry (up to 1 retry) if JSON extraction failed or structure validation failed
    if parsed is None or not raw_scenes or not val_report["passed"]:
        err_bullets = "\n".join(f"- {e}" for e in val_report["errors"])
        retry_messages = [
            *messages,
            {"role": "assistant", "content": raw_content[:6000] or "{}"},
            {
                "role": "user",
                "content": (
                    "你上一轮的拆本结果未通过结构质检，发现以下问题：\n"
                    f"{err_bullets}\n\n"
                    "请严格修正全部问题：严禁把剧名/时长/角色表/时间戳/音效标记拆成角色或台词，"
                    "显式场次必须按场分开。请只输出合法 JSON 对象（含 scenes 数组），不要附带多余说明。"
                ),
            },
        ]
        llm_plugin_id, llm_res = await registry.invoke(
            session=session,
            capability=PluginCapability.LLM,
            payload={
                "messages": retry_messages,
                "temperature": 0.05,
                "response_schema": {"type": "object"},
                "params": {"max_tokens": 8192},
            },
            plugin_id=payload.llm_plugin_id or llm_plugin_id,
            project_id=ep.project_id,
        )
        parsed, raw_scenes, val_report, raw_content = _parse_and_validate(llm_res)

    editing_suggestions: list[str] = (
        list(parsed.get("editing_suggestions", [])) if isinstance(parsed, dict) else []
    )

    if parsed is None or not raw_scenes or not val_report["passed"]:
        if payload.allow_offline_fallback:
            clean_scenes = parse_script_offline_clean(payload.raw_text)
            if not clean_scenes:
                raise ScriptSegmentationValidationError(
                    "离线规则解析未识别出任何有效台词",
                    errors=val_report["errors"] or ["未识别出有效台词"],
                    warnings=val_report["warnings"],
                    stats=val_report["stats"],
                )
            raw_scenes = clean_scenes
            editing_suggestions = [
                *editing_suggestions,
                "已使用确定性离线规则解析器完成干净分场（未写入头部元信息/音效垃圾角色）。",
            ]
        else:
            raise ScriptSegmentationValidationError(
                "AI 拆本重试后仍未通过结构质检，已拒绝写入脏数据",
                errors=val_report["errors"],
                warnings=val_report["warnings"],
                stats=val_report["stats"],
            )

    char_rows = await _load_project_characters(session, ep.project_id)
    char_by_name: dict[str, CharacterBibleRow] = {}
    for cr in char_rows:
        char_by_name[cr.name.strip().lower()] = cr
        for alias in cr.aliases_json or []:
            char_by_name[str(alias).strip().lower()] = cr

    reused_seat_ids: set[str] = set()
    scenes_out: list[ScriptScene] = []
    for s_idx, s_raw in enumerate(raw_scenes, start=1):
        lines_out: list[ScriptLine] = []
        for l_idx, l_raw in enumerate(s_raw.get("lines", []), start=1):
            speaker = str(l_raw.get("speaker") or l_raw.get("character") or "旁白").strip()
            key = speaker.lower()
            char_row = char_by_name.get(key)
            if char_row is None and speaker in ("主播", "主持人", "主理人"):
                # Reuse unused initial host seat (e.g. 男主播 / 女主播 / 主播1) instead of creating duplicate 0-line role
                seat = next(
                    (
                        r
                        for r in char_rows
                        if r.character_id not in reused_seat_ids
                        and (r.name in _HOST_ALIAS_SEATS or r.name.startswith("主播"))
                    ),
                    None,
                )
                if seat is not None:
                    if seat.name not in (seat.aliases_json or []):
                        seat.aliases_json = [*list(seat.aliases_json or []), seat.name]
                    seat.name = speaker
                    session.add(seat)
                    char_by_name[key] = seat
                    reused_seat_ids.add(seat.character_id)
                    char_row = seat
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
                production_mode=payload.production_mode,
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
        "characters": [_char_row_to_dto(r).model_dump(mode="json") for r in char_rows],
    }


@router.post("/segment")
async def segment_script(
    episode_id: str,
    payload: SegmentScriptRequest,
    session: AsyncSession = Depends(get_db_session),
    registry: PluginRegistryService = Depends(get_registry),
    user: AuthenticatedUser | None = Depends(require_creator_role()),
) -> dict[str, Any]:
    ep = await _get_episode_or_404(session, episode_id)
    await require_project_access(session, ep.project_id, user, allowed_roles=PROJECT_EDIT_ROLES)
    try:
        res = await run_script_segmentation(session, registry, ep, payload)
    except ConcurrencyLimitExceeded as exc:
        raise HTTPException(status_code=status.HTTP_429_TOO_MANY_REQUESTS, detail=str(exc)) from exc
    except PluginNotFoundError as exc:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail=str(exc)) from exc
    except ScriptSegmentationValidationError as exc:
        raise HTTPException(
            status_code=status.HTTP_422_UNPROCESSABLE_ENTITY,
            detail={
                "message": str(exc),
                "errors": exc.errors,
                "warnings": exc.warnings,
                "stats": exc.stats,
            },
        ) from exc
    except (PluginCapabilityMismatchError, ValueError) as exc:
        raise HTTPException(status_code=status.HTTP_400_BAD_REQUEST, detail=str(exc)) from exc
    except (RuntimeError, httpx.HTTPError) as exc:
        raise HTTPException(status_code=status.HTTP_502_BAD_GATEWAY, detail=str(exc)) from exc
    return {
        "script_ir": res["script_ir"],
        "llm_plugin_id": res["llm_plugin_id"],
        "editing_suggestions": res["editing_suggestions"],
    }


@router.post("/push-to-timeline")
async def push_script_to_timeline(
    episode_id: str,
    payload: PushToTimelineRequest | None = None,
    session: AsyncSession = Depends(get_db_session),
    registry: PluginRegistryService = Depends(get_registry),
    pipeline: PluginPipelineService = Depends(get_pipeline),
    user: AuthenticatedUser | None = Depends(require_creator_role()),
) -> dict[str, Any]:
    """Direct ① -> ③ shortcut: sync ScriptIR into CanvasGraph and incrementally compile to TimelineJSON."""
    opts = payload or PushToTimelineRequest()
    ep = await _get_episode_or_404(session, episode_id)
    await require_project_access(session, ep.project_id, user, allowed_roles=PROJECT_EDIT_ROLES)
    ir = await _load_script_ir(session, ep)
    has_omni = any(s.production_mode == "seed_audio_omni" for s in ir.scenes)
    gen_mode: Literal["per_line", "hybrid"] = "hybrid" if has_omni else "per_line"

    await generate_ai_director_canvas(
        session,
        registry,
        episode_id,
        preserve_locked=True,
        auto_bind_assets=True,
        generation_mode=gen_mode,
    )
    await session.refresh(ep)
    tl = await compile_canvas_graph(
        session,
        pipeline,
        ep,
        CompileCanvasRequest(
            mode="incremental",
            auto_synthesize_missing=opts.auto_synthesize_missing,
            apply_broadcast_packaging=opts.apply_broadcast_packaging,
            sync_review_notes=True,
        ),
    )
    return {
        "timeline": tl.model_dump(mode="json"),
        "clip_count": sum(len(t.clips) for t in tl.tracks),
        "scene_count": len(ir.scenes),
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
    current_user: AuthenticatedUser | None = None,
) -> dict[str, Any]:
    db_chars = await _load_project_characters(session, ep.project_id)
    char_map: dict[str, CharacterBible] = {c.character_id: c for c in ir.characters}
    for row in db_chars:
        char_map[row.character_id] = _char_row_to_dto(row)
    char = char_map.get(line.character_id)
    chosen_plugin = tts_plugin_id or (char.preferred_tts_plugin_id if char else None)
    default_voice_param = (
        str(char.default_params.get("voice_id")).strip()
        if char and isinstance(char.default_params, dict) and char.default_params.get("voice_id")
        else None
    )
    chosen_voice = voice_asset_id or default_voice_param or (char.voice_asset_id if char else None)

    # Voice-rights isolation check when using a stored voice_master asset
    if chosen_voice and current_user is not None and not is_system_admin(current_user):
        asset_row = await session.get(MediaAssetRow, chosen_voice)
        if asset_row is not None and asset_row.visibility == "private" and asset_row.owner_id and asset_row.owner_id != current_user.user_id:
            raise HTTPException(
                status_code=status.HTTP_403_FORBIDDEN,
                detail="该克隆音色已设为「仅本人可用」，无权调用",
            )
        if asset_row is not None and asset_row.visibility == "group" and asset_row.group_id:
            gids = set(await get_user_group_ids(session, current_user.user_id))
            if asset_row.owner_id != current_user.user_id and asset_row.group_id not in gids:
                raise HTTPException(
                    status_code=status.HTTP_403_FORBIDDEN,
                    detail="该克隆音色仅限所属部门/制作组使用",
                )
    if chosen_voice and current_user is not None:
        record_audit_log(
            session,
            user=current_user,
            action="voice.synthesize",
            resource_type="episode",
            resource_id=ep.episode_id,
            detail={"line_id": line.line_id, "voice_ref": chosen_voice},
        )

    tts_req = TTSRequest(
        text=line.text,
        pinyin_overrides=line.pinyin_overrides,
        voice_id=chosen_voice,
        emotion_tag=line.emotion_tag,
        speed_factor=line.speed_factor,
        target_duration_ms=line.target_duration_ms,
        sample_rate=48000,
    )
    char_name = char.name if char else ""
    human_name = build_human_asset_name(
        "dialogue_take",
        character_name=char_name,
        text=line.text,
        fallback=f"{ep.episode_id}_{line.line_id}",
    )
    scene_title_for_tag = next(
        (sc.title for sc in ir.scenes if any(ln.line_id == line.line_id for ln in sc.lines)),
        "",
    )
    line_tags = build_asset_content_tags(
        name=human_name,
        kind="dialogue_take",
        text=line.text,
        scene_title=scene_title_for_tag,
        character_name=char_name,
        emotion_tag=line.emotion_tag,
        sfx_hints=line.sfx_hints,
        bgm_mood=line.bgm_mood or "",
        source_engine=chosen_plugin or "",
        reusable=False,
    )
    res = await pipeline.synthesize_with_pipeline(
        session=session,
        tts_request=tts_req,
        plugin_id=chosen_plugin,
        project_id=ep.project_id,
        asset_name=human_name,
        content_tags=line_tags,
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
    current_user: AuthenticatedUser | None = Depends(get_optional_user),
) -> dict[str, Any]:
    ep = await _get_episode_or_404(session, episode_id)
    if current_user is not None:
        await require_project_access(session, ep.project_id, current_user, allowed_roles=PROJECT_EDIT_ROLES)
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
            current_user=current_user,
        )
    except ConcurrencyLimitExceeded as exc:
        raise HTTPException(status_code=status.HTTP_429_TOO_MANY_REQUESTS, detail=str(exc)) from exc
    except PluginNotFoundError as exc:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail=str(exc)) from exc
    except ScriptSegmentationValidationError as exc:
        raise HTTPException(
            status_code=status.HTTP_422_UNPROCESSABLE_ENTITY,
            detail={
                "message": str(exc),
                "errors": exc.errors,
                "warnings": exc.warnings,
                "stats": exc.stats,
            },
        ) from exc
    except (PluginCapabilityMismatchError, ValueError) as exc:
        raise HTTPException(status_code=status.HTTP_400_BAD_REQUEST, detail=str(exc)) from exc
    except httpx.HTTPStatusError as exc:
        if exc.response.status_code in (401, 402):
            try:
                body = exc.response.json()
                detail = body.get("detail", body) if isinstance(body, dict) else body
            except Exception:
                detail = exc.response.text[:400]
            raise HTTPException(status_code=exc.response.status_code, detail=detail) from exc
        raise HTTPException(status_code=status.HTTP_502_BAD_GATEWAY, detail=str(exc)) from exc
    except (RuntimeError, httpx.HTTPError) as exc:
        raise HTTPException(status_code=status.HTTP_502_BAD_GATEWAY, detail=str(exc)) from exc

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
    request: Request,
    session: AsyncSession = Depends(get_db_session),
    pipeline: PluginPipelineService = Depends(get_pipeline),
    user: AuthenticatedUser | None = Depends(require_creator_role()),
) -> Any:
    ep = await _get_episode_or_404(session, episode_id)
    await require_project_access(session, ep.project_id, user, allowed_roles=PROJECT_EDIT_ROLES)
    if payload.async_mode:
        job_service: AsyncJobService = request.app.state.job_service
        job_dto = await job_service.dispatch_batch_tts_job(
            session,
            episode_id=episode_id,
            project_id=ep.project_id,
            only_missing=payload.only_missing,
            tts_plugin_id=payload.tts_plugin_id,
            run_asr_qa=payload.run_asr_qa,
            asr_plugin_id=payload.asr_plugin_id,
            created_by=user.user_id if user else None,
        )
        return JSONResponse(status_code=status.HTTP_202_ACCEPTED, content=job_dto)

    ir = await _load_script_ir(session, ep)
    synthesized_count = 0
    skipped_omni_scenes = 0

    for scene in ir.scenes:
        if scene.scene_kind == "audio_slot" or scene.production_mode == "seed_audio_omni":
            skipped_omni_scenes += 1
            continue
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
        "skipped_omni_scenes": skipped_omni_scenes,
    }


@router.post("/scenes/{scene_id}/synthesize-omni")
async def synthesize_scene_omni(
    episode_id: str,
    scene_id: str,
    payload: SynthesizeSceneOmniRequest,
    request: Request,
    session: AsyncSession = Depends(get_db_session),
    pipeline: PluginPipelineService = Depends(get_pipeline),
    user: AuthenticatedUser | None = Depends(require_creator_role()),
) -> dict[str, Any]:
    """Synthesize an entire dramatic scene in one Seed Audio 1.5 omni-dubbing pass (multi-character + embedded SFX)."""
    import base64

    from ..agents.canvas_director_agent import build_omni_scene_prompt

    ep = await _get_episode_or_404(session, episode_id)
    await require_project_access(session, ep.project_id, user, allowed_roles=PROJECT_EDIT_ROLES)
    ir = await _load_script_ir(session, ep)
    scene = next((sc for sc in ir.scenes if sc.scene_id == scene_id), None)
    if scene is None:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail=f"Scene '{scene_id}' not found")
    if not scene.lines:
        raise HTTPException(status_code=status.HTTP_400_BAD_REQUEST, detail="该场次没有可合成的台词")

    db_chars = await _load_project_characters(session, ep.project_id)
    char_map: dict[str, dict[str, Any]] = {}
    for row in db_chars:
        char_map[row.character_id] = {
            "character_id": row.character_id,
            "name": row.name,
            "voice_asset_id": row.voice_asset_id,
            "default_params": dict(row.default_params_json or {}),
        }
    for ch in ir.characters:
        char_map.setdefault(
            ch.character_id,
            {
                "character_id": ch.character_id,
                "name": ch.name,
                "voice_asset_id": ch.voice_asset_id,
                "default_params": dict(ch.default_params or {}),
            },
        )

    # Collect up to 6 unique character reference audio clips from RustFS
    storage: StorageBackend = request.app.state.storage
    ref_audios: list[dict[str, str]] = []
    seen_chars: set[str] = set()
    for ln in scene.lines:
        if ln.character_id in seen_chars or len(ref_audios) >= 6:
            continue
        seen_chars.add(ln.character_id)
        info = char_map.get(ln.character_id)
        asset_id = info.get("voice_asset_id") if info else None
        if not asset_id:
            continue
        asset_row = await session.get(MediaAssetRow, str(asset_id))
        if asset_row is None:
            continue
        try:
            key = asset_row.master_s3_key or asset_row.preview_s3_key
            if key:
                raw_b = await storage.download_bytes(key)
                ref_audios.append(
                    {
                        "name": str(info["name"]),
                        "audio_b64": base64.b64encode(raw_b).decode("ascii"),
                    }
                )
        except Exception:
            continue

    merged_omni_params: dict[str, Any] = {
        **dict(scene.omni_params or {}),
        **dict(payload.omni_params or {}),
    }

    # Optional emotion/style reference audio clip (counts toward Seed Audio 6-ref cap)
    emo_ref_id = str(merged_omni_params.get("emotion_ref_asset_id") or "").strip()
    if emo_ref_id and len(ref_audios) < 6:
        emo_row = await session.get(MediaAssetRow, emo_ref_id)
        if emo_row is not None:
            try:
                ekey = emo_row.master_s3_key or emo_row.preview_s3_key
                if ekey:
                    raw_eb = await storage.download_bytes(ekey)
                    ref_audios.append(
                        {
                            "name": "情绪参考",
                            "audio_b64": base64.b64encode(raw_eb).decode("ascii"),
                        }
                    )
            except Exception:
                pass

    proj = await session.get(ProjectRow, ep.project_id)
    prompt_text = (
        (payload.prompt_override or "").strip()
        or (scene.director_prompt or "").strip()
        or build_omni_scene_prompt(
            scene,
            scene.lines,
            char_map,
            space_label=None,
            bgm_mood=None,
            bound_ref_names={r["name"] for r in ref_audios},
            project_mode=proj.mode if proj is not None else None,
        )
    )

    pause_style = str(merged_omni_params.get("pause_style") or "").strip()
    speed_factor = float(merged_omni_params.get("speed_factor") or 1.0)
    cadence_notes: list[str] = []
    if abs(speed_factor - 1.0) >= 0.05 and "语速" not in prompt_text:
        cadence_notes.append(f"整体语速约 {speed_factor:.2f}x")
    if pause_style and pause_style != "natural" and "停顿" not in prompt_text:
        cadence_notes.append(
            "句间留白更舒缓" if pause_style == "spacious" else "节奏紧凑干脆、缩短气口"
        )
    if cadence_notes:
        prompt_text = f"{prompt_text}\n【节奏控制】{'，'.join(cadence_notes)}。"

    params: dict[str, Any] = {
        "model": "seed_audio_v1_5",
        "scenario": "omni-dubbing",
        "mode": "omni_scene",
        "title": f"{scene.title[:24]} 合演",
    }
    seed_val = merged_omni_params.get("seed")
    if merged_omni_params.get("seed_locked") and isinstance(seed_val, int):
        params["seed"] = seed_val
    if ref_audios:
        params["reference_audios"] = ref_audios
    if payload.credit_ceiling:
        params["credit_ceiling"] = int(payload.credit_ceiling)

    tts_req = TTSRequest(
        text=prompt_text,
        reference_video_url=payload.reference_video_url,
        emotion_tag="neutral",
        sample_rate=48000,
        params=params,
    )
    omni_chars = "、".join(
        dict.fromkeys(
            str(char_map.get(ln.character_id, {}).get("name") or "")
            for ln in scene.lines
            if char_map.get(ln.character_id, {}).get("name")
        )
    )
    omni_dialogue_preview = "\n".join((ln.text or "").strip() for ln in scene.lines if (ln.text or "").strip())
    omni_name = build_human_asset_name(
        "dialogue_take",
        scene_title=scene.title,
        line_count=len(scene.lines),
        fallback=f"{ep.episode_id}_{scene.scene_id}_omni",
    )
    omni_tags = build_asset_content_tags(
        name=omni_name,
        kind="dialogue_take",
        text=omni_dialogue_preview,
        scene_title=scene.title,
        character_name=omni_chars,
        emotion_tag="omni_scene",
        sfx_hints=[h for ln in scene.lines for h in (ln.sfx_hints or [])],
        source_engine=payload.tts_plugin_id or "jimeng-seed-audio",
        reusable=False,
    )
    try:
        res = await pipeline.synthesize_with_pipeline(
            session=session,
            tts_request=tts_req,
            plugin_id=payload.tts_plugin_id or "jimeng-seed-audio",
            project_id=ep.project_id,
            asset_name=omni_name,
            content_tags=omni_tags,
            run_asr_qa=False,
        )
    except ConcurrencyLimitExceeded as exc:
        raise HTTPException(status_code=status.HTTP_429_TOO_MANY_REQUESTS, detail=str(exc)) from exc
    except PluginNotFoundError as exc:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail=str(exc)) from exc
    except ScriptSegmentationValidationError as exc:
        raise HTTPException(
            status_code=status.HTTP_422_UNPROCESSABLE_ENTITY,
            detail={
                "message": str(exc),
                "errors": exc.errors,
                "warnings": exc.warnings,
                "stats": exc.stats,
            },
        ) from exc
    except (PluginCapabilityMismatchError, ValueError) as exc:
        raise HTTPException(status_code=status.HTTP_400_BAD_REQUEST, detail=str(exc)) from exc
    except httpx.HTTPStatusError as exc:
        if exc.response.status_code in (401, 402):
            try:
                body = exc.response.json()
                detail = body.get("detail", body) if isinstance(body, dict) else body
            except Exception:
                detail = exc.response.text[:400]
            raise HTTPException(status_code=exc.response.status_code, detail=detail) from exc
        raise HTTPException(status_code=status.HTTP_502_BAD_GATEWAY, detail=str(exc)) from exc
    except (RuntimeError, httpx.HTTPError) as exc:
        raise HTTPException(status_code=status.HTTP_502_BAD_GATEWAY, detail=str(exc)) from exc

    asset = res["media_asset"]
    take_params: dict[str, Any] = {"scenario": "omni-dubbing", "scene_id": scene.scene_id, "line_count": len(scene.lines)}
    if "seed" in params:
        take_params["seed"] = params["seed"]
    take = LineTake(
        take_id=f"take-omni-{uuid.uuid4().hex[:8]}",
        plugin_id=res["plugin_id"],
        media_asset_id=asset["media_asset_id"],
        duration_ms=int(asset["duration_ms"]),
        emotion_tag="omni_scene",
        speed_factor=speed_factor,
        params=take_params,
    )
    scene.production_mode = "seed_audio_omni"
    scene.director_prompt = prompt_text
    scene.is_dirty = False
    scene.omni_params = merged_omni_params
    first_line = scene.lines[0]
    first_line.prompt_directive = prompt_text
    first_line.takes.append(take)
    first_line.active_take_id = take.take_id
    ep.script_ir_json = dict(ir.model_dump(mode="json"))
    ep.updated_at = _utc_now()
    session.add(ep)
    await session.commit()
    await session.refresh(ep)

    return {
        "scene_id": scene.scene_id,
        "prompt": prompt_text,
        "character_refs": [r["name"] for r in ref_audios],
        "take": take.model_dump(mode="json"),
        "media_asset": asset,
        "plugin_id": res["plugin_id"],
        "script_ir": ir.model_dump(mode="json"),
    }
