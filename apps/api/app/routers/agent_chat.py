"""REST + SSE + MCP router for the v3.0 Lightweight Python Agent Harness."""
from __future__ import annotations

import json
import uuid
from collections.abc import AsyncIterator
from datetime import UTC, datetime
from typing import Any, Literal

from fastapi import APIRouter, Depends, HTTPException, Query, Request, Response, status
from fastapi.responses import StreamingResponse
from pydantic import BaseModel, Field
from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

from vox_contracts import ProjectMode, ReviewStage

from ..agents.canvas_director_agent import generate_ai_director_canvas
from ..core.database import yield_session
from ..core.security import (
    PROJECT_EDIT_ROLES,
    AuthenticatedUser,
    get_optional_user,
    get_user_group_ids,
    is_system_admin,
    require_creator_role,
    require_project_access,
)
from ..harness import (
    approval_row_to_dto,
    build_branch_messages,
    execute_approval_decision,
    handle_mcp_request,
    list_tool_specs,
    message_row_to_dto,
    run_agent_turn,
    session_row_to_dto,
    undo_agent_message_snapshot,
)
from ..models.tables import (
    AgentApprovalRow,
    AgentMessageRow,
    AgentSessionRow,
    AsyncJobRow,
    EpisodeRow,
    ProjectMemberRow,
    ProjectRow,
    UserRow,
)
from ..routers.script import SegmentScriptRequest, assign_default_sensory_voices, run_script_segmentation
from ..services.jobs import job_row_to_dto
from ..services.prompt_registry import FORMAT_DEFAULT_SKILLS

router = APIRouter(prefix="/api/v1/agent", tags=["agent"])


def _utc_now() -> datetime:
    return datetime.now(UTC)


async def get_db_session(request: Request) -> AsyncIterator[AsyncSession]:
    async for session in yield_session(request.app.state.session_factory):
        yield session


class CreateAgentSessionRequest(BaseModel):
    project_id: str | None = None
    episode_id: str | None = None
    title: str = "AI 副导演会话"
    mode: Literal["plan", "execute"] = "plan"


class UpdateAgentSessionRequest(BaseModel):
    title: str | None = None
    mode: Literal["plan", "execute"] | None = None
    active_leaf_message_id: str | None = None


class SendAgentMessageRequest(BaseModel):
    content: str = Field(min_length=1, max_length=8000)
    parent_id: str | None = None
    selected_node_ids: list[str] = Field(default_factory=list)
    mode: Literal["plan", "execute"] | None = None
    llm_plugin_id: str | None = None


class SteerRequest(BaseModel):
    action: Literal["steer", "stop"] = "steer"
    message: str = ""


class ForkSessionRequest(BaseModel):
    message_id: str | None = None


class UndoMessageRequest(BaseModel):
    message_id: str


class ApprovalDecisionRequest(BaseModel):
    decision: Literal["approve", "reject"]
    decision_note: str | None = None


class QuickStartFromPromptRequest(BaseModel):
    prompt: str = Field(min_length=1, max_length=12000)
    mode: ProjectMode | None = None
    title: str | None = None
    auto_generate_canvas: bool = True


def _infer_project_mode(text: str) -> ProjectMode:
    if any(k in text for k in ("新闻", "脱口秀", "DJ", "dj", "电台", "广播节目", "访谈", "主播")):
        return ProjectMode.RADIO_PROGRAM
    if any(k in text for k in ("小说", "有声书", "章节", "连载")):
        return ProjectMode.AUDIOBOOK
    if any(k in text for k in ("配音", "视频", "口播", "解说")):
        return ProjectMode.VIDEO_DUBBING
    return ProjectMode.RADIO_DRAMA


async def _check_session_access(
    session: AsyncSession,
    ag_sess: AgentSessionRow,
    user: AuthenticatedUser | None,
    *,
    write: bool = False,
) -> None:
    if user is None or is_system_admin(user):
        return
    if ag_sess.project_id:
        await require_project_access(
            session,
            ag_sess.project_id,
            user,
            allowed_roles=PROJECT_EDIT_ROLES if write else None,
        )
        return
    if ag_sess.user_id != user.user_id:
        raise HTTPException(status_code=status.HTTP_403_FORBIDDEN, detail="无权访问该 AI 会话")


@router.get("/tools")
async def get_agent_tools(
    _user: AuthenticatedUser | None = Depends(get_optional_user),
) -> list[dict[str, Any]]:
    return list_tool_specs()


@router.get("/sessions")
async def list_agent_sessions(
    project_id: str | None = Query(default=None),
    episode_id: str | None = Query(default=None),
    limit: int = Query(default=20, ge=1, le=100),
    session: AsyncSession = Depends(get_db_session),
    user: AuthenticatedUser | None = Depends(get_optional_user),
) -> list[dict[str, Any]]:
    if project_id:
        await require_project_access(session, project_id, user)
    stmt = select(AgentSessionRow)
    if project_id:
        stmt = stmt.where(AgentSessionRow.project_id == project_id)
    if episode_id:
        stmt = stmt.where(AgentSessionRow.episode_id == episode_id)
    stmt = stmt.order_by(AgentSessionRow.updated_at.desc()).limit(limit)
    rows = list((await session.execute(stmt)).scalars().all())
    if user is not None and not is_system_admin(user) and not project_id:
        rows = [r for r in rows if r.user_id == user.user_id]
    return [session_row_to_dto(r) for r in rows]


@router.post("/sessions", status_code=status.HTTP_201_CREATED)
async def create_agent_session(
    payload: CreateAgentSessionRequest,
    session: AsyncSession = Depends(get_db_session),
    user: AuthenticatedUser | None = Depends(get_optional_user),
) -> dict[str, Any]:
    proj_id = payload.project_id
    if payload.episode_id:
        ep = await session.get(EpisodeRow, payload.episode_id)
        if ep is None:
            raise HTTPException(status_code=404, detail=f"Episode '{payload.episode_id}' not found")
        proj_id = proj_id or ep.project_id
    if proj_id:
        await require_project_access(session, proj_id, user)

    now = _utc_now()
    row = AgentSessionRow(
        session_id=f"asess-{uuid.uuid4().hex[:10]}",
        project_id=proj_id,
        episode_id=payload.episode_id,
        user_id=user.user_id if user else "usr-admin-seed",
        title=payload.title.strip() or "AI 副导演会话",
        mode=payload.mode,
        status="idle",
        created_at=now,
        updated_at=now,
    )
    session.add(row)
    await session.commit()
    await session.refresh(row)
    return session_row_to_dto(row)


@router.get("/sessions/{session_id}")
async def get_agent_session_detail(
    session_id: str,
    session: AsyncSession = Depends(get_db_session),
    user: AuthenticatedUser | None = Depends(get_optional_user),
) -> dict[str, Any]:
    ag_sess = await session.get(AgentSessionRow, session_id)
    if ag_sess is None:
        raise HTTPException(status_code=404, detail="Agent session not found")
    await _check_session_access(session, ag_sess, user)

    all_msgs = list(
        (
            await session.execute(
                select(AgentMessageRow)
                .where(AgentMessageRow.session_id == session_id)
                .order_by(AgentMessageRow.created_at.asc())
            )
        ).scalars().all()
    )
    branch = build_branch_messages(all_msgs, ag_sess.active_leaf_message_id)
    approvals = list(
        (
            await session.execute(
                select(AgentApprovalRow)
                .where(AgentApprovalRow.session_id == session_id)
                .order_by(AgentApprovalRow.created_at.asc())
            )
        ).scalars().all()
    )
    active_jobs: list[dict[str, Any]] = []
    if ag_sess.episode_id:
        job_rows = (
            await session.execute(
                select(AsyncJobRow)
                .where(AsyncJobRow.episode_id == ag_sess.episode_id)
                .order_by(AsyncJobRow.created_at.desc())
                .limit(5)
            )
        ).scalars().all()
        active_jobs = [job_row_to_dto(j) for j in job_rows]

    return {
        "session": session_row_to_dto(ag_sess),
        "messages": [message_row_to_dto(m) for m in all_msgs],
        "branch_messages": [message_row_to_dto(m) for m in branch],
        "approvals": [approval_row_to_dto(a) for a in approvals],
        "active_jobs": active_jobs,
    }


@router.patch("/sessions/{session_id}")
async def update_agent_session(
    session_id: str,
    payload: UpdateAgentSessionRequest,
    session: AsyncSession = Depends(get_db_session),
    user: AuthenticatedUser | None = Depends(get_optional_user),
) -> dict[str, Any]:
    ag_sess = await session.get(AgentSessionRow, session_id)
    if ag_sess is None:
        raise HTTPException(status_code=404, detail="Agent session not found")
    await _check_session_access(session, ag_sess, user)
    if payload.title is not None:
        ag_sess.title = payload.title.strip() or ag_sess.title
    if payload.mode is not None:
        ag_sess.mode = payload.mode
    if payload.active_leaf_message_id is not None:
        ag_sess.active_leaf_message_id = payload.active_leaf_message_id
    ag_sess.updated_at = _utc_now()
    session.add(ag_sess)
    await session.commit()
    await session.refresh(ag_sess)
    return session_row_to_dto(ag_sess)


@router.delete("/sessions/{session_id}", status_code=status.HTTP_204_NO_CONTENT)
async def delete_agent_session(
    session_id: str,
    session: AsyncSession = Depends(get_db_session),
    user: AuthenticatedUser | None = Depends(get_optional_user),
) -> Response:
    ag_sess = await session.get(AgentSessionRow, session_id)
    if ag_sess is None:
        raise HTTPException(status_code=404, detail="Agent session not found")
    await _check_session_access(session, ag_sess, user, write=True)
    await session.delete(ag_sess)
    await session.commit()
    return Response(status_code=status.HTTP_204_NO_CONTENT)


@router.post("/sessions/{session_id}/messages")
async def send_agent_message_sse(
    session_id: str,
    payload: SendAgentMessageRequest,
    request: Request,
    session: AsyncSession = Depends(get_db_session),
    user: AuthenticatedUser | None = Depends(get_optional_user),
) -> StreamingResponse:
    ag_sess = await session.get(AgentSessionRow, session_id)
    if ag_sess is None:
        raise HTTPException(status_code=404, detail="Agent session not found")
    eff_mode = payload.mode or ag_sess.mode
    await _check_session_access(session, ag_sess, user, write=(eff_mode == "execute"))

    async def _stream() -> AsyncIterator[str]:
        async for evt in run_agent_turn(
            app_state=request.app.state,
            agent_session_id=session_id,
            user=user,
            content=payload.content,
            parent_id=payload.parent_id,
            selected_node_ids=payload.selected_node_ids,
            mode_override=payload.mode,
            llm_plugin_id=payload.llm_plugin_id,
        ):
            name = evt["event"]
            data = json.dumps(evt["data"], ensure_ascii=False)
            yield f"event: {name}\ndata: {data}\n\n"

    return StreamingResponse(
        _stream(),
        media_type="text/event-stream",
        headers={"Cache-Control": "no-cache", "X-Accel-Buffering": "no"},
    )


@router.post("/sessions/{session_id}/steer")
async def steer_agent_run(
    session_id: str,
    payload: SteerRequest,
    request: Request,
    session: AsyncSession = Depends(get_db_session),
    user: AuthenticatedUser | None = Depends(get_optional_user),
) -> dict[str, Any]:
    ag_sess = await session.get(AgentSessionRow, session_id)
    if ag_sess is None:
        raise HTTPException(status_code=404, detail="Agent session not found")
    await _check_session_access(session, ag_sess, user)
    ctrl = request.app.state.agent_run_controller
    if payload.action == "stop":
        ok = await ctrl.request_stop(session_id)
        return {"ok": ok, "action": "stop"}
    ok = await ctrl.push_steer(session_id, payload.message)
    return {"ok": ok, "action": "steer"}


@router.post("/sessions/{session_id}/fork")
async def fork_agent_session(
    session_id: str,
    payload: ForkSessionRequest,
    session: AsyncSession = Depends(get_db_session),
    user: AuthenticatedUser | None = Depends(get_optional_user),
) -> dict[str, Any]:
    """Rewind active branch pointer to an earlier message so the next turn forks cleanly."""
    ag_sess = await session.get(AgentSessionRow, session_id)
    if ag_sess is None:
        raise HTTPException(status_code=404, detail="Agent session not found")
    await _check_session_access(session, ag_sess, user)
    if payload.message_id is not None:
        msg = await session.get(AgentMessageRow, payload.message_id)
        if msg is None or msg.session_id != session_id:
            raise HTTPException(status_code=404, detail="Target message not found in session")
        ag_sess.active_leaf_message_id = msg.message_id
    else:
        ag_sess.active_leaf_message_id = None
    ag_sess.updated_at = _utc_now()
    session.add(ag_sess)
    await session.commit()
    return {"session": session_row_to_dto(ag_sess)}


@router.post("/sessions/{session_id}/undo")
async def undo_agent_turn(
    session_id: str,
    payload: UndoMessageRequest,
    session: AsyncSession = Depends(get_db_session),
    user: AuthenticatedUser | None = Depends(require_creator_role()),
) -> dict[str, Any]:
    ag_sess = await session.get(AgentSessionRow, session_id)
    if ag_sess is None:
        raise HTTPException(status_code=404, detail="Agent session not found")
    await _check_session_access(session, ag_sess, user, write=True)
    try:
        return await undo_agent_message_snapshot(session, ag_sess, payload.message_id, user)
    except KeyError as exc:
        raise HTTPException(status_code=404, detail=str(exc)) from exc
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc


@router.post("/approvals/{approval_id}/decide")
async def decide_agent_approval(
    approval_id: str,
    payload: ApprovalDecisionRequest,
    request: Request,
    session: AsyncSession = Depends(get_db_session),
    user: AuthenticatedUser | None = Depends(get_optional_user),
) -> dict[str, Any]:
    ap = await session.get(AgentApprovalRow, approval_id)
    if ap is None:
        raise HTTPException(status_code=404, detail="Approval not found")
    ag_sess = await session.get(AgentSessionRow, ap.session_id)
    if ag_sess is None:
        raise HTTPException(status_code=404, detail="Session not found")
    await _check_session_access(session, ag_sess, user, write=(payload.decision == "approve"))
    return await execute_approval_decision(
        session=session,
        app_state=request.app.state,
        approval_id=approval_id,
        decision=payload.decision,
        decision_note=payload.decision_note,
        user=user,
    )


@router.post("/quick-start", status_code=status.HTTP_201_CREATED)
async def quick_start_from_prompt(
    payload: QuickStartFromPromptRequest,
    request: Request,
    session: AsyncSession = Depends(get_db_session),
    user: AuthenticatedUser | None = Depends(require_creator_role()),
) -> dict[str, Any]:
    """Studio Home 'one sentence to start': create project + episode + script + canvas + Agent session."""
    brief = payload.prompt.strip()
    mode = payload.mode or _infer_project_mode(brief)
    now = _utc_now()
    proj_id = f"proj-{uuid.uuid4().hex[:10]}"
    ep_id = f"ep-{uuid.uuid4().hex[:10]}"
    clean_title = (payload.title or "").strip() or brief.splitlines()[0][:24].strip("。！？!?：: ") or "AI 新作品"
    owner_id = user.user_id if user else None
    gids = await get_user_group_ids(session, user.user_id) if user else []
    group_id = gids[0] if gids else "grp-default"

    radio_cfg: dict[str, Any] | None = None
    if mode == ProjectMode.RADIO_PROGRAM:
        fmt = "talk" if "脱口秀" in brief else "dj" if ("dj" in brief.lower() or "音乐" in brief) else "interview" if "访谈" in brief else "news"
        radio_cfg = {
            "program_format": fmt,
            "default_skill_ids": list(FORMAT_DEFAULT_SKILLS.get(fmt, [])),
        }

    proj = ProjectRow(
        project_id=proj_id,
        title=clean_title,
        mode=mode.value,
        description=f"由 AI 一键开工创建：{brief[:140]}",
        cover_preset="midnight_wave" if mode == ProjectMode.RADIO_DRAMA else "violet_pulse",
        radio_config_json=radio_cfg,
        group_id=group_id,
        owner_id=owner_id,
        is_shared=False,
        members_json=[],
        created_at=now,
        updated_at=now,
    )
    session.add(proj)
    await session.flush()
    if owner_id and await session.get(UserRow, owner_id) is not None:
        session.add(
            ProjectMemberRow(
                project_id=proj_id,
                user_id=owner_id,
                project_role="producer",
                added_by=owner_id,
                created_at=now,
            )
        )
    ep = EpisodeRow(
        episode_id=ep_id,
        project_id=proj_id,
        title="第 1 集",
        episode_number=1,
        review_stage=ReviewStage.DRAFT.value,
        created_at=now,
        updated_at=now,
    )
    session.add(ep)
    await session.commit()
    await session.refresh(ep)

    # Run deterministic/LLM segmentation + sensory voice binding + canvas director
    seg_error: str | None = None
    try:
        await run_script_segmentation(
            session,
            request.app.state.plugin_registry,
            ep,
            SegmentScriptRequest(
                raw_text=brief,
                auto_create_characters=True,
                production_mode="per_line",
                style_preset=mode.value,  # type: ignore[arg-type]
            ),
        )
        await assign_default_sensory_voices(session, proj_id)
        if payload.auto_generate_canvas:
            await generate_ai_director_canvas(
                session,
                request.app.state.plugin_registry,
                ep_id,
                preserve_locked=True,
                auto_bind_assets=True,
                generation_mode="per_line",
            )
    except Exception as exc:
        seg_error = str(exc)

    # Create paired Agent session so user lands directly in Canvas with AI co-director ready
    ag_sess = AgentSessionRow(
        session_id=f"asess-{uuid.uuid4().hex[:10]}",
        project_id=proj_id,
        episode_id=ep_id,
        user_id=user.user_id if user else "usr-admin-seed",
        title=f"创作：{clean_title}",
        mode="plan",
        status="idle",
        created_at=now,
        updated_at=now,
    )
    session.add(ag_sess)
    await session.flush()
    # Refresh episode to count generated scenes for proactive guidance
    await session.refresh(ep)
    scene_count = len(((ep.script_ir_json or {}).get("scenes") or []))
    if scene_count == 0 and ep.canvas_graph_json:
        scene_count = sum(
            1
            for n in (ep.canvas_graph_json.get("nodes") or [])
            if n.get("type") == "scene_group_node"
        )
    welcome_msg = AgentMessageRow(
        message_id=f"amsg-{uuid.uuid4().hex[:10]}",
        session_id=ag_sess.session_id,
        parent_id=None,
        role="assistant",
        content=(
            f"初版《{clean_title}》已排好"
            + (f"（共 {scene_count} 个场次）" if scene_count > 0 else "")
            + "。要现在直接生成全部配音，还是先微调一下角色音色或氛围音效？"
            + (f"\n（提示：自动拆场降级：{seg_error}）" if seg_error else "")
        ),
        tool_calls_json=[],
        tool_result_json={
            "suggested_actions": [
                {
                    "label": "立即生成全部配音",
                    "prompt": "生成本集全部缺失音频",
                    "mode": "execute",
                },
                {
                    "label": "查一首配乐挂到第 1 场",
                    "prompt": "先帮我查一下曲库里的氛围配乐，挑一首最搭的挂到第 1 场",
                    "mode": "execute",
                },
                {
                    "label": "先看本集导演方案",
                    "prompt": "检查本集场次并给出一份声场和节奏优化方案",
                    "mode": "plan",
                },
            ]
        },
        changed_node_ids_json=[],
        created_at=now,
    )
    session.add(welcome_msg)
    ag_sess.active_leaf_message_id = welcome_msg.message_id
    session.add(ag_sess)
    await session.commit()

    return {
        "project_id": proj_id,
        "episode_id": ep_id,
        "mode": mode.value,
        "title": clean_title,
        "session_id": ag_sess.session_id,
        "canvas_url": f"/canvas?projectId={proj_id}&episodeId={ep_id}&agentSessionId={ag_sess.session_id}",
        "script_url": f"/script?projectId={proj_id}&episodeId={ep_id}",
    }


@router.post("/mcp")
async def mcp_jsonrpc_endpoint(
    payload: dict[str, Any],
    request: Request,
    session: AsyncSession = Depends(get_db_session),
    user: AuthenticatedUser | None = Depends(get_optional_user),
) -> dict[str, Any]:
    """Optional standard MCP JSON-RPC 2.0 endpoint exposing the 10 core director tools."""
    return await handle_mcp_request(
        payload,
        session=session,
        app_state=request.app.state,
        user=user,
    )
