"""REST endpoints for the Three-Layer Prompt & Creation Skill Center."""
from __future__ import annotations

import json
import re
import uuid
from collections.abc import AsyncIterator
from datetime import UTC, datetime
from typing import Any, Literal

from fastapi import APIRouter, Depends, HTTPException, Query, Request, Response, status
from pydantic import BaseModel, Field
from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

from vox_contracts import (
    CreationSkill,
    PluginCapability,
    QuickPromptTemplate,
    SkillCategory,
    SystemPromptTemplate,
)

from ..core.database import yield_session
from ..core.security import (
    PROJECT_EDIT_ROLES,
    AuthenticatedUser,
    get_optional_user,
    get_user_group_ids,
    is_system_admin,
    require_creator_role,
    require_project_access,
    resolve_project_role,
)
from ..models.tables import (
    CreationSkillRow,
    ProjectRow,
    QuickPromptTemplateRow,
    SystemPromptOverrideRow,
    SystemPromptRow,
)
from ..plugins.registry import PluginRegistryService
from ..services.prompt_registry import (
    BUILTIN_CREATION_SKILLS,
    BUILTIN_SYSTEM_PROMPTS,
    QUICK_PROMPT_TEMPLATES,
    extract_template_vars,
    format_skills_context,
    get_skills_by_ids,
    get_system_prompt,
    prompt_row_to_dto,
    quick_template_row_to_dto,
    resolve_system_prompt_detail,
    seed_builtin_prompts_and_skills,
    skill_row_to_dto,
)

router = APIRouter(prefix="/api/v1/prompts", tags=["prompts"])


def _utc_now() -> datetime:
    return datetime.now(UTC)


def _slugify(text: str) -> str:
    s = re.sub(r"[^a-zA-Z0-9\u4e00-\u9fff]+", "-", text.strip().lower()).strip("-")
    return (s or f"skill-{uuid.uuid4().hex[:6]}")[:64]


async def get_db_session(request: Request) -> AsyncIterator[AsyncSession]:
    async for session in yield_session(request.app.state.session_factory):
        yield session


def get_registry(request: Request) -> PluginRegistryService:
    return request.app.state.plugin_registry


class UpdateSystemPromptRequest(BaseModel):
    content: str = Field(min_length=1)
    scope_type: Literal["system", "group", "project", "user"] = "system"
    scope_id: str | None = None


class CreateSkillRequest(BaseModel):
    name: str = Field(min_length=1, max_length=255)
    category: SkillCategory = "seed_audio"
    program_formats: list[str] = Field(default_factory=list)
    description: str = ""
    content_md: str = Field(min_length=1)
    tags: list[str] = Field(default_factory=list)
    scope_type: Literal["system", "group", "project", "user"] = "user"
    scope_id: str | None = None


class UpdateSkillRequest(BaseModel):
    name: str | None = None
    category: SkillCategory | None = None
    program_formats: list[str] | None = None
    description: str | None = None
    content_md: str | None = None
    tags: list[str] | None = None


class ComposeLineInput(BaseModel):
    speaker: str = "旁白"
    text: str
    emotion_tag: str = "neutral"
    sfx_hints: list[str] = Field(default_factory=list)


class ComposeDirectorRequest(BaseModel):
    scene_title: str = "未命名场次"
    scene_description: str = ""
    program_type: str = "radio_drama"
    characters: list[str] = Field(default_factory=list)
    lines: list[ComposeLineInput] = Field(default_factory=list)
    skill_ids: list[str] = Field(default_factory=list)
    base_prompt: str = ""
    mode: Literal["director", "radio_rewrite"] = "director"
    llm_plugin_id: str | None = None
    project_id: str | None = None


class DistillSkillRequest(BaseModel):
    source_prompt: str = Field(min_length=1)
    sample_context: str = ""
    suggested_name: str | None = None
    category: SkillCategory = "seed_audio"
    llm_plugin_id: str | None = None
    project_id: str | None = None


def _compose_deterministic_fallback(
    req: ComposeDirectorRequest,
    skills: list[CreationSkillRow],
) -> str:
    is_radio = req.program_type == "radio_program" or req.mode == "radio_rewrite"
    header_tag = "广播节目环节" if is_radio else "场景"
    env_tag = "录音棚/直播间清晰干声直录" if is_radio else (req.scene_description.strip() or "自然真实声场")
    parts = [f"【{header_tag}：{req.scene_title}｜{env_tag}】"]
    if is_radio:
        parts.append("不要生成背景配乐与歌曲（BGM/垫乐由独立音乐轨配合 Auto-Ducking 铺底），仅演绎清晰饱满的广播级主播口播、自然接话互动与片花提示音。")
    else:
        parts.append("不要生成背景配乐（BGM 由独立音乐轨铺设），仅演绎自然对白、情绪呼吸与环境/动作音效。")

    uniq_chars = [c.strip() for c in req.characters if c.strip()]
    if uniq_chars:
        lock_txt = "，".join(f"{c}音色参考{{{{char:{c}}}}}" for c in uniq_chars[:6])
        parts.append(f"【声线锁定】{lock_txt}。")

    if skills:
        rules: list[str] = []
        for sk in skills:
            for ln in sk.content_md.splitlines():
                s = ln.strip()
                if s.startswith(("- ", "* ")):
                    rules.append(s[2:].strip())
        if rules:
            parts.append("【挂载创作规范要点】" + "；".join(rules[:4]) + "。")

    for ln in req.lines:
        if ln.sfx_hints:
            cue = "、".join(h.strip() for h in ln.sfx_hints if h.strip())
            if cue:
                parts.append(f"（{'提示音' if is_radio else '音效'}：{cue}）")
        emo = ln.emotion_tag if ln.emotion_tag and ln.emotion_tag != "neutral" else ("专业自然" if is_radio else "自然")
        anchor = f"{{{{char:{ln.speaker}}}}}" if ln.speaker in uniq_chars else ""
        parts.append(f"{ln.speaker}{anchor}（{emo}）：{ln.text.strip()}")

    if req.base_prompt.strip() and not req.lines:
        parts.append(req.base_prompt.strip())
    return "\n".join(parts)


def _distill_deterministic_fallback(req: DistillSkillRequest) -> dict[str, Any]:
    raw = req.source_prompt.strip()
    bullets: list[str] = []
    if "不要生成背景配乐" in raw or "禁" in raw and "配乐" in raw:
        bullets.append("- **强制禁 BGM**：在导演指令开头显式声明「不要生成背景配乐」，所有音乐由独立音轨配合自动闪避处理。")
    if "{{char:" in raw or "声线锁定" in raw:
        bullets.append("- **声线显式锁定**：为每位出场角色保留 `{{char:角色名}}` 占位符，并在开篇集中建立音色映射防止串音。")
    if any(k in raw for k in ("停顿", "呼吸", "气口", "慢语速", "留白")):
        bullets.append("- **气口与停顿控制**：在转折或重点台词前标注显式停顿与呼吸动作（如 `（停顿半秒，轻吸气）`），增强真实演播质感。")
    if any(k in raw for k in ("干声", "直播间", "录音棚")):
        bullets.append("- **演播空间约束**：保持直播间/录音棚清晰干声，避免随机混响破坏主播人声清晰度。")
    if any(k in raw for k in ("音效", "提示音", "拟音")):
        bullets.append("- **音效独立标记**：使用 `（音效：...）` 单独成行标注环境拟音或转场提示音，避免混入角色正文。")
    if not bullets:
        # Generic summary from anonymized lines
        cleaned_hint = re.sub(r"\{\{char:[^}]+\}\}", "{{char:角色名}}", raw)
        cleaned_hint = re.sub(r"^[^：:\n]{1,6}[：:]", "角色：", cleaned_hint, flags=re.MULTILINE)
        snippet = cleaned_hint[:140].replace("\n", " ")
        bullets.append(f"- **结构规范**：参考范例结构组织场景头、语气说明与纯净台词（摘要：{snippet}…）。")
        bullets.append("- **人声优先**：避免把动作说明或系统提示混入台词正文，便于后续 ASR 反向质检。")

    name = (req.suggested_name or "").strip() or (
        "SeedAudio 自定义演播规范" if req.category == "seed_audio" else "广播节目自定义编导规范"
    )
    tags = ["自定义", "沉淀经验", "SeedAudio" if req.category == "seed_audio" else "广播节目"]
    content_md = f"# {name}\n\n" + "\n".join(bullets)
    return {
        "name": name,
        "category": req.category,
        "description": "从高质量导演 Prompt 反向提炼的可复用创作规范（已去除具体角色与剧情）。",
        "tags": tags,
        "content_md": content_md,
    }


def _extract_json_dict(llm_res: dict[str, Any]) -> dict[str, Any] | None:
    parsed = llm_res.get("parsed_json")
    if isinstance(parsed, dict):
        return parsed
    raw = str(llm_res.get("content") or "").strip()
    if raw.startswith("{"):
        try:
            obj = json.loads(raw)
            if isinstance(obj, dict):
                return obj
        except Exception:
            return None
    m = re.search(r"\{[\s\S]*\}", raw)
    if m:
        try:
            obj = json.loads(m.group(0))
            if isinstance(obj, dict):
                return obj
        except Exception:
            return None
    return None


async def _can_edit_scoped(
    session: AsyncSession,
    user: AuthenticatedUser | None,
    scope_type: str,
    scope_id: str | None,
    created_by: str | None = None,
) -> bool:
    if user is None:
        return True
    if scope_type == "system":
        return is_system_admin(user)
    if scope_type == "user":
        return is_system_admin(user) or scope_id == user.user_id or created_by == user.user_id
    if scope_type == "project" and scope_id:
        role = await resolve_project_role(session, scope_id, user)
        return is_system_admin(user) or (role in PROJECT_EDIT_ROLES)
    if scope_type == "group" and scope_id:
        return is_system_admin(user)
    return is_system_admin(user)


@router.get("/system")
async def list_system_prompts(
    project_id: str | None = Query(default=None),
    group_id: str | None = Query(default=None),
    session: AsyncSession = Depends(get_db_session),
    user: AuthenticatedUser | None = Depends(get_optional_user),
) -> list[dict[str, Any]]:
    await seed_builtin_prompts_and_skills(session)
    eff_group_id = group_id
    if not eff_group_id and project_id:
        proj = await session.get(ProjectRow, project_id)
        if proj is not None:
            eff_group_id = proj.group_id
    order = list(BUILTIN_SYSTEM_PROMPTS.keys())
    rows = (await session.execute(select(SystemPromptRow))).scalars().all()
    keys = sorted({r.prompt_key for r in rows}, key=lambda k: order.index(k) if k in order else 999)
    return [
        await resolve_system_prompt_detail(
            session,
            k,
            project_id=project_id,
            user_id=user.user_id if user else None,
            group_id=eff_group_id,
        )
        for k in keys
    ]


@router.put("/system/{prompt_key}")
async def update_system_prompt(
    prompt_key: str,
    payload: UpdateSystemPromptRequest,
    session: AsyncSession = Depends(get_db_session),
    user: AuthenticatedUser | None = Depends(get_optional_user),
) -> dict[str, Any]:
    await seed_builtin_prompts_and_skills(session)
    scope_type = payload.scope_type
    scope_id = payload.scope_id
    if scope_type == "user":
        scope_id = user.user_id if user else "usr-admin-seed"

    if not await _can_edit_scoped(session, user, scope_type, scope_id):
        raise HTTPException(
            status_code=status.HTTP_403_FORBIDDEN,
            detail=f"无权编辑 {scope_type} 作用域的系统提示词",
        )

    if scope_type == "system":
        row = await session.get(SystemPromptRow, prompt_key)
        if row is None:
            raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail=f"System prompt '{prompt_key}' not found")
        row.content = payload.content.strip()
        row.updated_at = _utc_now()
        session.add(row)
        await session.commit()
        await session.refresh(row)
        return {
            **prompt_row_to_dto(row).model_dump(mode="json"),
            "effective_scope": "system",
            "effective_scope_id": None,
            "has_override": False,
        }

    if not scope_id:
        raise HTTPException(status_code=400, detail=f"{scope_type} 作用域需要指定 scope_id")
    ov = (
        await session.execute(
            select(SystemPromptOverrideRow).where(
                SystemPromptOverrideRow.scope_type == scope_type,
                SystemPromptOverrideRow.scope_id == scope_id,
                SystemPromptOverrideRow.prompt_key == prompt_key,
            )
        )
    ).scalars().first()
    if ov is None:
        ov = SystemPromptOverrideRow(
            override_id=f"pov-{uuid.uuid4().hex[:10]}",
            scope_type=scope_type,
            scope_id=scope_id,
            prompt_key=prompt_key,
            content=payload.content.strip(),
            created_by=user.user_id if user else None,
            updated_at=_utc_now(),
        )
    else:
        ov.content = payload.content.strip()
        ov.updated_at = _utc_now()
    session.add(ov)
    await session.commit()
    return await resolve_system_prompt_detail(
        session,
        prompt_key,
        project_id=scope_id if scope_type == "project" else None,
        user_id=scope_id if scope_type == "user" else (user.user_id if user else None),
        group_id=scope_id if scope_type == "group" else None,
    )


@router.post("/system/{prompt_key}/reset")
async def reset_system_prompt(
    prompt_key: str,
    scope_type: Literal["system", "group", "project", "user"] = Query(default="system"),
    scope_id: str | None = Query(default=None),
    session: AsyncSession = Depends(get_db_session),
    user: AuthenticatedUser | None = Depends(get_optional_user),
) -> dict[str, Any]:
    if scope_type == "user":
        scope_id = user.user_id if user else "usr-admin-seed"
    if not await _can_edit_scoped(session, user, scope_type, scope_id):
        raise HTTPException(status_code=403, detail=f"无权重置 {scope_type} 作用域的系统提示词")

    if scope_type != "system" and scope_id:
        ov = (
            await session.execute(
                select(SystemPromptOverrideRow).where(
                    SystemPromptOverrideRow.scope_type == scope_type,
                    SystemPromptOverrideRow.scope_id == scope_id,
                    SystemPromptOverrideRow.prompt_key == prompt_key,
                )
            )
        ).scalars().first()
        if ov is not None:
            await session.delete(ov)
            await session.commit()
        return await resolve_system_prompt_detail(
            session,
            prompt_key,
            project_id=scope_id if scope_type == "project" else None,
            user_id=user.user_id if user else None,
            group_id=scope_id if scope_type == "group" else None,
        )

    spec = BUILTIN_SYSTEM_PROMPTS.get(prompt_key)
    if spec is None:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail=f"No builtin default for '{prompt_key}'")
    row = await session.get(SystemPromptRow, prompt_key)
    if row is None:
        row = SystemPromptRow(
            prompt_key=prompt_key,
            title=str(spec["title"]),
            category=str(spec["category"]),
            description=str(spec["description"]),
            content=str(spec["content"]),
            variables_json=list(spec["variables"]),
            updated_at=_utc_now(),
        )
    else:
        row.content = str(spec["content"])
        row.updated_at = _utc_now()
    session.add(row)
    await session.commit()
    await session.refresh(row)
    return {
        **prompt_row_to_dto(row).model_dump(mode="json"),
        "effective_scope": "system",
        "effective_scope_id": None,
        "has_override": False,
    }


@router.get("/skills")
async def list_skills(
    category: str | None = Query(default=None),
    program_format: str | None = Query(default=None),
    project_id: str | None = Query(default=None),
    scope: str | None = Query(default=None),
    session: AsyncSession = Depends(get_db_session),
    user: AuthenticatedUser | None = Depends(get_optional_user),
) -> list[dict[str, Any]]:
    await seed_builtin_prompts_and_skills(session)
    stmt = select(CreationSkillRow).order_by(CreationSkillRow.is_builtin.desc(), CreationSkillRow.updated_at.desc())
    if category:
        stmt = stmt.where(CreationSkillRow.category == category)
    rows = (await session.execute(stmt)).scalars().all()
    if program_format:
        rows = [r for r in rows if program_format in (r.program_formats_json or [])]

    gids = set(await get_user_group_ids(session, user.user_id)) if user else set()
    out: list[dict[str, Any]] = []
    for r in rows:
        st = r.scope_type or "system"
        sid = r.scope_id
        # Visibility filter
        visible = False
        if st == "system":
            visible = True
        elif st == "group":
            visible = is_system_admin(user) or (sid in gids)
        elif st == "project":
            visible = bool(project_id and sid == project_id) or is_system_admin(user)
            if not visible and sid and user is not None:
                visible = (await resolve_project_role(session, sid, user)) is not None and not project_id
        elif st == "user":
            visible = user is None or sid == user.user_id or r.created_by == user.user_id
        if not visible:
            continue
        if scope and st != scope:
            continue
        dto = skill_row_to_dto(r).model_dump(mode="json")
        dto["scope_type"] = st
        dto["scope_id"] = sid
        dto["created_by"] = r.created_by
        dto["can_edit"] = await _can_edit_scoped(session, user, st, sid, r.created_by)
        out.append(dto)
    return out


@router.post("/skills", status_code=status.HTTP_201_CREATED)
async def create_skill(
    payload: CreateSkillRequest,
    session: AsyncSession = Depends(get_db_session),
    user: AuthenticatedUser | None = Depends(require_creator_role()),
) -> dict[str, Any]:
    st = payload.scope_type
    sid = payload.scope_id
    if st == "user":
        sid = user.user_id if user else "usr-admin-seed"
    if not await _can_edit_scoped(session, user, st, sid):
        raise HTTPException(status_code=403, detail=f"无权在 {st} 作用域创建 Skill")

    row = CreationSkillRow(
        skill_id=f"skill-{uuid.uuid4().hex[:10]}",
        name=payload.name.strip(),
        slug=_slugify(payload.name),
        category=payload.category,
        program_formats_json=[str(f).strip() for f in payload.program_formats if str(f).strip()],
        description=payload.description.strip(),
        content_md=payload.content_md.strip(),
        tags_json=[str(t).strip() for t in payload.tags if str(t).strip()],
        is_builtin=False,
        scope_type=st,
        scope_id=sid,
        created_by=user.user_id if user else None,
        updated_at=_utc_now(),
    )
    session.add(row)
    await session.commit()
    await session.refresh(row)
    dto = skill_row_to_dto(row).model_dump(mode="json")
    dto.update({"scope_type": st, "scope_id": sid, "created_by": row.created_by, "can_edit": True})
    return dto


class ShareSkillRequest(BaseModel):
    project_id: str


@router.post("/skills/{skill_id}/share-to-project", status_code=status.HTTP_201_CREATED)
async def share_skill_to_project(
    skill_id: str,
    payload: ShareSkillRequest,
    session: AsyncSession = Depends(get_db_session),
    user: AuthenticatedUser | None = Depends(get_optional_user),
) -> dict[str, Any]:
    src = await session.get(CreationSkillRow, skill_id)
    if src is None:
        raise HTTPException(status_code=404, detail="Skill not found")
    await require_project_access(session, payload.project_id, user, allowed_roles=PROJECT_EDIT_ROLES)
    clone = CreationSkillRow(
        skill_id=f"skill-{uuid.uuid4().hex[:10]}",
        name=src.name,
        slug=_slugify(src.name),
        category=src.category,
        program_formats_json=list(src.program_formats_json or []),
        description=src.description,
        content_md=src.content_md,
        tags_json=list(src.tags_json or []),
        is_builtin=False,
        scope_type="project",
        scope_id=payload.project_id,
        created_by=user.user_id if user else None,
        updated_at=_utc_now(),
    )
    session.add(clone)
    await session.commit()
    await session.refresh(clone)
    dto = skill_row_to_dto(clone).model_dump(mode="json")
    dto.update({"scope_type": "project", "scope_id": payload.project_id, "created_by": clone.created_by, "can_edit": True})
    return dto


@router.post("/skills/{skill_id}/bookmark", status_code=status.HTTP_201_CREATED)
async def bookmark_skill_to_user(
    skill_id: str,
    session: AsyncSession = Depends(get_db_session),
    user: AuthenticatedUser | None = Depends(get_optional_user),
) -> dict[str, Any]:
    src = await session.get(CreationSkillRow, skill_id)
    if src is None:
        raise HTTPException(status_code=404, detail="Skill not found")
    uid = user.user_id if user else "usr-admin-seed"
    clone = CreationSkillRow(
        skill_id=f"skill-{uuid.uuid4().hex[:10]}",
        name=src.name,
        slug=_slugify(src.name),
        category=src.category,
        program_formats_json=list(src.program_formats_json or []),
        description=src.description,
        content_md=src.content_md,
        tags_json=list(src.tags_json or []),
        is_builtin=False,
        scope_type="user",
        scope_id=uid,
        created_by=uid,
        updated_at=_utc_now(),
    )
    session.add(clone)
    await session.commit()
    await session.refresh(clone)
    dto = skill_row_to_dto(clone).model_dump(mode="json")
    dto.update({"scope_type": "user", "scope_id": uid, "created_by": uid, "can_edit": True})
    return dto


@router.patch("/skills/{skill_id}", response_model=CreationSkill)
async def update_skill(
    skill_id: str,
    payload: UpdateSkillRequest,
    session: AsyncSession = Depends(get_db_session),
    user: AuthenticatedUser | None = Depends(require_creator_role()),
) -> CreationSkill:
    await seed_builtin_prompts_and_skills(session)
    row = await session.get(CreationSkillRow, skill_id)
    if row is None:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail=f"Skill '{skill_id}' not found")
    if not await _can_edit_scoped(session, user, row.scope_type or "system", row.scope_id, row.created_by):
        raise HTTPException(status_code=status.HTTP_403_FORBIDDEN, detail="无权编辑该作用域的 Skill")
    updates = payload.model_dump(exclude_unset=True)
    if "name" in updates and updates["name"] is not None:
        row.name = updates["name"].strip()
        if not row.is_builtin:
            row.slug = _slugify(row.name)
    if "category" in updates and updates["category"] is not None:
        row.category = str(updates["category"])
    if "program_formats" in updates and updates["program_formats"] is not None:
        row.program_formats_json = [str(f).strip() for f in updates["program_formats"] if str(f).strip()]
    if "description" in updates and updates["description"] is not None:
        row.description = updates["description"].strip()
    if "content_md" in updates and updates["content_md"] is not None:
        row.content_md = updates["content_md"].strip()
    if "tags" in updates and updates["tags"] is not None:
        row.tags_json = [str(t).strip() for t in updates["tags"] if str(t).strip()]
    row.updated_at = _utc_now()
    session.add(row)
    await session.commit()
    await session.refresh(row)
    return skill_row_to_dto(row)


@router.delete("/skills/{skill_id}", status_code=status.HTTP_204_NO_CONTENT)
async def delete_skill(
    skill_id: str,
    session: AsyncSession = Depends(get_db_session),
    user: AuthenticatedUser | None = Depends(require_creator_role()),
) -> Response:
    row = await session.get(CreationSkillRow, skill_id)
    if row is None:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail=f"Skill '{skill_id}' not found")
    if row.is_builtin:
        raise HTTPException(status_code=status.HTTP_400_BAD_REQUEST, detail="内置 Skill 不可删除，可编辑或恢复默认")
    if not await _can_edit_scoped(session, user, row.scope_type or "system", row.scope_id, row.created_by):
        raise HTTPException(status_code=status.HTTP_403_FORBIDDEN, detail="无权删除该作用域的 Skill")
    await session.delete(row)
    await session.commit()
    return Response(status_code=status.HTTP_204_NO_CONTENT)


@router.post("/skills/{skill_id}/reset", response_model=CreationSkill)
async def reset_skill(
    skill_id: str,
    session: AsyncSession = Depends(get_db_session),
    user: AuthenticatedUser | None = Depends(require_creator_role()),
) -> CreationSkill:
    if user is not None and not is_system_admin(user):
        raise HTTPException(status_code=status.HTTP_403_FORBIDDEN, detail="仅平台管理员可重置内置 Skill")
    spec = next((s for s in BUILTIN_CREATION_SKILLS if s["skill_id"] == skill_id), None)
    if spec is None:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail=f"No builtin default for skill '{skill_id}'")
    row = await session.get(CreationSkillRow, skill_id)
    if row is None:
        row = CreationSkillRow(
            skill_id=skill_id,
            name=str(spec["name"]),
            slug=str(spec["slug"]),
            category=str(spec["category"]),
            program_formats_json=list(spec["program_formats"]),
            description=str(spec["description"]),
            content_md=str(spec["content_md"]),
            tags_json=list(spec["tags"]),
            is_builtin=True,
            updated_at=_utc_now(),
        )
    else:
        row.name = str(spec["name"])
        row.category = str(spec["category"])
        row.program_formats_json = list(spec["program_formats"])
        row.description = str(spec["description"])
        row.content_md = str(spec["content_md"])
        row.tags_json = list(spec["tags"])
        row.updated_at = _utc_now()
    session.add(row)
    await session.commit()
    await session.refresh(row)
    return skill_row_to_dto(row)


class CreateQuickTemplateRequest(BaseModel):
    name: str = Field(min_length=1, max_length=255)
    category: str = "seed_audio"
    description: str = ""
    template_text: str = Field(min_length=1)


class UpdateQuickTemplateRequest(BaseModel):
    name: str | None = None
    category: str | None = None
    description: str | None = None
    template_text: str | None = None


@router.get("/quick-templates", response_model=list[QuickPromptTemplate])
async def list_quick_templates(
    session: AsyncSession = Depends(get_db_session),
    _user: AuthenticatedUser | None = Depends(get_optional_user),
) -> list[QuickPromptTemplate]:
    await seed_builtin_prompts_and_skills(session)
    stmt = select(QuickPromptTemplateRow).order_by(
        QuickPromptTemplateRow.is_builtin.desc(),
        QuickPromptTemplateRow.updated_at.desc(),
    )
    rows = (await session.execute(stmt)).scalars().all()
    return [quick_template_row_to_dto(r) for r in rows]


@router.post("/quick-templates", response_model=QuickPromptTemplate, status_code=status.HTTP_201_CREATED)
async def create_quick_template(
    payload: CreateQuickTemplateRequest,
    session: AsyncSession = Depends(get_db_session),
    user: AuthenticatedUser | None = Depends(require_creator_role()),
) -> QuickPromptTemplate:
    vars_list = extract_template_vars(payload.template_text)
    scope_type = "user" if user is not None and not is_system_admin(user) else "system"
    scope_id = user.user_id if scope_type == "user" and user is not None else None
    row = QuickPromptTemplateRow(
        template_id=f"tpl-{uuid.uuid4().hex[:10]}",
        name=payload.name.strip(),
        category=payload.category.strip() or "seed_audio",
        description=payload.description.strip(),
        template_text=payload.template_text.strip(),
        variables_json=vars_list,
        is_builtin=False,
        scope_type=scope_type,
        scope_id=scope_id,
        created_by=user.user_id if user else None,
        updated_at=_utc_now(),
    )
    session.add(row)
    await session.commit()
    await session.refresh(row)
    return quick_template_row_to_dto(row)


@router.patch("/quick-templates/{template_id}", response_model=QuickPromptTemplate)
async def update_quick_template(
    template_id: str,
    payload: UpdateQuickTemplateRequest,
    session: AsyncSession = Depends(get_db_session),
    user: AuthenticatedUser | None = Depends(require_creator_role()),
) -> QuickPromptTemplate:
    await seed_builtin_prompts_and_skills(session)
    row = await session.get(QuickPromptTemplateRow, template_id)
    if row is None:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail=f"Template '{template_id}' not found")
    if not await _can_edit_scoped(session, user, row.scope_type or "system", row.scope_id, row.created_by):
        raise HTTPException(status_code=status.HTTP_403_FORBIDDEN, detail="无权编辑该作用域的模板")
    updates = payload.model_dump(exclude_unset=True)
    if "name" in updates and updates["name"] is not None:
        row.name = updates["name"].strip()
    if "category" in updates and updates["category"] is not None:
        row.category = updates["category"].strip() or row.category
    if "description" in updates and updates["description"] is not None:
        row.description = updates["description"].strip()
    if "template_text" in updates and updates["template_text"] is not None:
        row.template_text = updates["template_text"].strip()
        row.variables_json = extract_template_vars(row.template_text)
    row.updated_at = _utc_now()
    session.add(row)
    await session.commit()
    await session.refresh(row)
    return quick_template_row_to_dto(row)


@router.delete("/quick-templates/{template_id}", status_code=status.HTTP_204_NO_CONTENT)
async def delete_quick_template(
    template_id: str,
    session: AsyncSession = Depends(get_db_session),
    user: AuthenticatedUser | None = Depends(require_creator_role()),
) -> Response:
    row = await session.get(QuickPromptTemplateRow, template_id)
    if row is None:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail=f"Template '{template_id}' not found")
    if row.is_builtin:
        raise HTTPException(status_code=status.HTTP_400_BAD_REQUEST, detail="内置模板不可删除，可编辑或恢复默认")
    if not await _can_edit_scoped(session, user, row.scope_type or "system", row.scope_id, row.created_by):
        raise HTTPException(status_code=status.HTTP_403_FORBIDDEN, detail="无权删除该作用域的模板")
    await session.delete(row)
    await session.commit()
    return Response(status_code=status.HTTP_204_NO_CONTENT)


@router.post("/quick-templates/{template_id}/reset", response_model=QuickPromptTemplate)
async def reset_quick_template(
    template_id: str,
    session: AsyncSession = Depends(get_db_session),
    user: AuthenticatedUser | None = Depends(require_creator_role()),
) -> QuickPromptTemplate:
    if user is not None and not is_system_admin(user):
        raise HTTPException(status_code=status.HTTP_403_FORBIDDEN, detail="仅平台管理员可重置内置模板")
    spec = next((t for t in QUICK_PROMPT_TEMPLATES if t["template_id"] == template_id), None)
    if spec is None:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail=f"No builtin default for template '{template_id}'")
    row = await session.get(QuickPromptTemplateRow, template_id)
    if row is None:
        row = QuickPromptTemplateRow(
            template_id=template_id,
            name=str(spec["name"]),
            category=str(spec["category"]),
            description=str(spec["description"]),
            template_text=str(spec["template_text"]),
            variables_json=list(spec["variables"]),
            is_builtin=True,
            updated_at=_utc_now(),
        )
    else:
        row.name = str(spec["name"])
        row.category = str(spec["category"])
        row.description = str(spec["description"])
        row.template_text = str(spec["template_text"])
        row.variables_json = list(spec["variables"])
        row.updated_at = _utc_now()
    session.add(row)
    await session.commit()
    await session.refresh(row)
    return quick_template_row_to_dto(row)


@router.post("/compose-director")
async def compose_director_prompt(
    payload: ComposeDirectorRequest,
    session: AsyncSession = Depends(get_db_session),
    registry: PluginRegistryService = Depends(get_registry),
    user: AuthenticatedUser | None = Depends(require_creator_role()),
) -> dict[str, Any]:
    if payload.project_id:
        await require_project_access(session, payload.project_id, user, allowed_roles=PROJECT_EDIT_ROLES)
    await seed_builtin_prompts_and_skills(session)
    skills = await get_skills_by_ids(session, payload.skill_ids)
    prompt_key = "radio_host_rewrite" if payload.mode == "radio_rewrite" else "seed_audio_director"
    sys_prompt = await get_system_prompt(
        session,
        prompt_key,
        {
            "scene_title": payload.scene_title,
            "program_type": payload.program_type,
            "characters": "、".join(payload.characters) or "未指定",
            "skills_context": format_skills_context(skills),
        },
    )
    user_lines = "\n".join(
        f"{ln.speaker}（{ln.emotion_tag}）"
        + (f" [音效:{','.join(ln.sfx_hints)}]" if ln.sfx_hints else "")
        + f"：{ln.text}"
        for ln in payload.lines
    )
    user_msg = (
        f"场次：{payload.scene_title}\n"
        f"环境说明：{payload.scene_description or '无'}\n"
        f"当前草稿 Prompt：\n{payload.base_prompt or '（空）'}\n\n"
        f"台词内容：\n{user_lines or '（无台词）'}"
    )

    used_llm_id = "deterministic-fallback"
    composed = ""
    try:
        used_llm_id, llm_res = await registry.invoke(
            session=session,
            capability=PluginCapability.LLM,
            payload={
                "messages": [
                    {"role": "system", "content": sys_prompt},
                    {"role": "user", "content": user_msg},
                ],
                "temperature": 0.4,
                "response_schema": {"type": "object"},
                "params": {"max_tokens": 4096},
            },
            plugin_id=payload.llm_plugin_id,
            project_id=payload.project_id,
        )
        obj = _extract_json_dict(llm_res)
        if obj and isinstance(obj.get("prompt"), str) and obj["prompt"].strip():
            composed = obj["prompt"].strip()
        else:
            raw_content = str(llm_res.get("content") or "").strip()
            # Guard against MockLLMPlugin returning script-segmentation JSON without a "prompt" field
            if raw_content and not raw_content.startswith("{"):
                composed = raw_content
    except Exception:
        used_llm_id = "deterministic-fallback"

    if not composed:
        composed = _compose_deterministic_fallback(payload, skills)

    return {
        "prompt": composed,
        "used_skills": [{"skill_id": s.skill_id, "name": s.name} for s in skills],
        "llm_plugin_id": used_llm_id,
    }


@router.post("/distill-skill")
async def distill_skill_from_prompt(
    payload: DistillSkillRequest,
    session: AsyncSession = Depends(get_db_session),
    registry: PluginRegistryService = Depends(get_registry),
    user: AuthenticatedUser | None = Depends(require_creator_role()),
) -> dict[str, Any]:
    if payload.project_id:
        await require_project_access(session, payload.project_id, user, allowed_roles=PROJECT_EDIT_ROLES)
    sys_prompt = (
        "你是声音创作经验沉淀助手。请分析用户提供的一段高质量导演 Prompt，"
        "剔除具体角色名、地名与一次性剧情，提炼为可复用的通用 Markdown 创作规范（Skill）。\n"
        "严格只输出 JSON：{\"name\":\"规范名称\",\"description\":\"一句话适用场景\",\"tags\":[\"标签1\",\"标签2\"],\"content_md\":\"# 标题\\n\\n- ...\"}"
    )
    user_msg = (
        f"目标分类：{payload.category}\n"
        f"建议名称：{payload.suggested_name or '自动拟定'}\n"
        f"补充上下文：{payload.sample_context or '无'}\n\n"
        f"源导演 Prompt：\n{payload.source_prompt}"
    )

    used_llm_id = "deterministic-fallback"
    distilled: dict[str, Any] | None = None
    try:
        used_llm_id, llm_res = await registry.invoke(
            session=session,
            capability=PluginCapability.LLM,
            payload={
                "messages": [
                    {"role": "system", "content": sys_prompt},
                    {"role": "user", "content": user_msg},
                ],
                "temperature": 0.3,
                "response_schema": {"type": "object"},
                "params": {"max_tokens": 2048},
            },
            plugin_id=payload.llm_plugin_id,
            project_id=payload.project_id,
        )
        obj = _extract_json_dict(llm_res)
        if obj and isinstance(obj.get("content_md"), str) and obj["content_md"].strip():
            distilled = {
                "name": str(obj.get("name") or payload.suggested_name or "自定义创作规范").strip(),
                "category": payload.category,
                "description": str(obj.get("description") or "").strip(),
                "tags": [str(t).strip() for t in (obj.get("tags") or []) if str(t).strip()][:6],
                "content_md": str(obj["content_md"]).strip(),
            }
    except Exception:
        used_llm_id = "deterministic-fallback"

    if distilled is None:
        distilled = _distill_deterministic_fallback(payload)

    return {**distilled, "llm_plugin_id": used_llm_id}
