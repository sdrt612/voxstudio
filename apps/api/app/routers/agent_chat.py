"""REST + SSE + MCP router for the v3.0 Lightweight Python Agent Harness."""
from __future__ import annotations

import json
import os
import re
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
from ..routers.script import assign_default_sensory_voices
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
    selected_clip_ids: list[str] = Field(default_factory=list)
    playhead_ms: int | None = None
    active_route: str | None = None
    attached_asset_ids: list[str] = Field(default_factory=list)
    mode: Literal["plan", "execute"] | None = None
    llm_plugin_id: str | None = None


class ApplyAgentOutputRequest(BaseModel):
    episode_id: str
    asset_id: str
    mode: Literal["replace_clip", "new_take", "new_track"]
    target_node_id: str | None = None
    target_clip_id: str | None = None
    track_type: Literal["dialogue_main", "dialogue_overlap", "sfx_anchored", "bgm", "room_tone"] = "sfx_anchored"
    start_ms: int = Field(default=0, ge=0)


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
            selected_clip_ids=payload.selected_clip_ids,
            playhead_ms=payload.playhead_ms,
            active_route=payload.active_route,
            attached_asset_ids=payload.attached_asset_ids,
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


_QUICK_START_TITLE_PREFIX_RE = re.compile(r"^(?:剧名|片名|标题)\s*[：:]\s*")
_AUTO_START_PROMPT = (
    "请读取 raw_input.txt，按当前节目形态完成分场拆本与角色表提取，"
    "严禁把剧名/时长/时间戳/音效标记拆成角色。"
    "拆完后必须调用 validate_script_structure 自检，如有问题自行修正直至通过，"
    "然后调用 apply_to_studio 落库并完成默认音色绑定与初始画布生成。"
)


@router.post("/quick-start", status_code=status.HTTP_201_CREATED)
async def quick_start_from_prompt(
    payload: QuickStartFromPromptRequest,
    request: Request,
    session: AsyncSession = Depends(get_db_session),
    user: AuthenticatedUser | None = Depends(require_creator_role()),
) -> dict[str, Any]:
    """Studio Home async handoff: create empty project/episode, write raw_input.txt to sandbox, return auto_start_prompt."""
    brief = payload.prompt.strip()
    mode = payload.mode or _infer_project_mode(brief)
    now = _utc_now()
    proj_id = f"proj-{uuid.uuid4().hex[:10]}"
    ep_id = f"ep-{uuid.uuid4().hex[:10]}"
    first_line = brief.splitlines()[0].strip() if brief.splitlines() else ""
    stripped_title = _QUICK_START_TITLE_PREFIX_RE.sub("", first_line).strip("《》\"'“” 。！？!?：:")
    clean_title = (payload.title or "").strip() or stripped_title[:24].strip() or "AI 新作品"
    owner_id = user.user_id if user else None
    actor_id = owner_id or "usr-admin-seed"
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
        script_ir_json={
            "episode_id": ep_id,
            "raw_input": brief,
            "characters": [],
            "scenes": [],
            "version": 1,
        },
        created_at=now,
        updated_at=now,
    )
    session.add(ep)
    await session.flush()

    # Write original input text directly into sandbox workspace (zero synchronous LLM blocking!)
    ep_dir = request.app.state.sandbox_manager.episode_workspace_dir(actor_id, ep_id)
    raw_input_path = ep_dir / "raw_input.txt"
    raw_input_path.write_text(brief, encoding="utf-8")
    try:
        os.chmod(raw_input_path, 0o666)
    except OSError:
        pass

    # Create paired Agent session in execute mode so frontend immediately auto-starts streaming split
    ag_sess = AgentSessionRow(
        session_id=f"asess-{uuid.uuid4().hex[:10]}",
        project_id=proj_id,
        episode_id=ep_id,
        user_id=actor_id,
        title=f"创作：{clean_title}",
        mode="execute",
        status="idle",
        created_at=now,
        updated_at=now,
    )
    session.add(ag_sess)
    await session.commit()

    return {
        "project_id": proj_id,
        "episode_id": ep_id,
        "session_id": ag_sess.session_id,
        "mode": mode.value,
        "title": clean_title,
        "auto_start": True,
        "auto_start_prompt": _AUTO_START_PROMPT,
        "script_url": (
            f"/script?projectId={proj_id}&episodeId={ep_id}"
            f"&episode_id={ep_id}&agent_session={ag_sess.session_id}"
            f"&agentSessionId={ag_sess.session_id}&autostart=1"
        ),
        "canvas_url": (
            f"/canvas?projectId={proj_id}&episodeId={ep_id}"
            f"&episode_id={ep_id}&agent_session={ag_sess.session_id}"
            f"&agentSessionId={ag_sess.session_id}&autostart=1"
        ),
    }


@router.get("/sessions/{session_id}/runs/{run_id}/logs")
async def stream_sandbox_run_logs(
    session_id: str,
    run_id: str,
    request: Request,
    session: AsyncSession = Depends(get_db_session),
    user: AuthenticatedUser | None = Depends(get_optional_user),
) -> StreamingResponse:
    """Stream real-time logs & progress for a background sandbox run_bash execution."""
    import asyncio as _asyncio

    ag_sess = await session.get(AgentSessionRow, session_id)
    if ag_sess is None:
        raise HTTPException(status_code=404, detail="Agent session not found")
    await _check_session_access(session, ag_sess, user)

    runs_map = getattr(request.app.state, "sandbox_runs", {}) or {}
    run_obj = runs_map.get(run_id)
    if run_obj is None or run_obj.session_id != session_id:
        raise HTTPException(status_code=404, detail=f"Sandbox run '{run_id}' not found")

    async def _gen() -> AsyncIterator[str]:
        for past in list(run_obj.logs):
            yield f"event: {past.get('event', 'log')}\ndata: {json.dumps(past, ensure_ascii=False)}\n\n"
        if run_obj.status != "running":
            return
        q: _asyncio.Queue[dict[str, Any] | None] = _asyncio.Queue(maxsize=200)
        run_obj.subscribers.append(q)
        try:
            while True:
                try:
                    evt = await _asyncio.wait_for(q.get(), timeout=30.0)
                except TimeoutError:
                    yield ": keepalive\n\n"
                    continue
                if evt is None:
                    break
                yield f"event: {evt.get('event', 'log')}\ndata: {json.dumps(evt, ensure_ascii=False)}\n\n"
        finally:
            if q in run_obj.subscribers:
                run_obj.subscribers.remove(q)

    return StreamingResponse(
        _gen(),
        media_type="text/event-stream",
        headers={"Cache-Control": "no-cache", "X-Accel-Buffering": "no"},
    )


@router.post("/sessions/{session_id}/apply-output")
async def apply_agent_audio_output(
    session_id: str,
    payload: ApplyAgentOutputRequest,
    session: AsyncSession = Depends(get_db_session),
    user: AuthenticatedUser | None = Depends(require_creator_role()),
) -> dict[str, Any]:
    """One-click apply a generated sandbox audio asset to canvas/timeline (non-destructive snapshot + Take preserve)."""
    from ..harness.tools import create_episode_snapshot
    from ..models.tables import MediaAssetRow

    ag_sess = await session.get(AgentSessionRow, session_id)
    if ag_sess is None:
        raise HTTPException(status_code=404, detail="Agent session not found")
    await _check_session_access(session, ag_sess, user, write=True)

    ep = await session.get(EpisodeRow, payload.episode_id)
    if ep is None:
        raise HTTPException(status_code=404, detail="Episode not found")
    asset = await session.get(MediaAssetRow, payload.asset_id)
    if asset is None:
        raise HTTPException(status_code=404, detail="MediaAsset not found")

    snap = await create_episode_snapshot(
        session,
        ep,
        label=f"[agent_apply_output] {payload.mode} {asset.name}",
        created_by=user.username if user else "director",
    )

    changed_node_ids: list[str] = []
    changed_clip_ids: list[str] = []
    now_iso = _utc_now().isoformat()

    if payload.mode == "new_take":
        canvas = dict(ep.canvas_graph_json or {"episode_id": ep.episode_id, "nodes": [], "edges": []})
        nodes = list(canvas.get("nodes") or [])
        target_id = payload.target_node_id
        updated = False
        for idx, n in enumerate(nodes):
            if n.get("id") == target_id or (not target_id and n.get("type") == "take_compare_node"):
                if n.get("locked"):
                    raise HTTPException(status_code=403, detail=f"节点 {n.get('id')} 已锁定，禁止修改")
                data = dict(n.get("data") or {})
                takes = list(data.get("takes") or [])
                new_take_id = f"take-ai-{uuid.uuid4().hex[:6]}"
                takes.append({
                    "take_id": new_take_id,
                    "plugin_id": "sandbox-agent",
                    "media_asset_id": asset.media_asset_id,
                    "duration_ms": int(asset.duration_ms or 0),
                    "emotion_tag": str(data.get("emotion_tag") or "neutral"),
                    "speed_factor": 1.0,
                    "params": {"source": "agent_output"},
                    "created_at": now_iso,
                })
                data["takes"] = takes
                data["active_take_id"] = new_take_id
                data["media_asset_id"] = asset.media_asset_id
                data["duration_ms"] = int(asset.duration_ms or 0)
                nodes[idx] = {**n, "data": data}
                changed_node_ids.append(str(n.get("id")))
                updated = True
                break
        if not updated:
            raise HTTPException(status_code=404, detail="未找到可追加 Take 的目标对白卡片")
        canvas["nodes"] = nodes
        ep.canvas_graph_json = canvas

    elif payload.mode == "replace_clip":
        tl = dict(ep.timeline_json or {"episode_id": ep.episode_id, "sample_rate": 48000, "bit_depth": 24, "is_magnetic": True, "tracks": []})
        tracks = list(tl.get("tracks") or [])
        replaced = False
        for ti, tr in enumerate(tracks):
            clips = list(tr.get("clips") or [])
            for ci, cl in enumerate(clips):
                if cl.get("clip_id") == payload.target_clip_id or (not payload.target_clip_id and ti == 0 and ci == 0):
                    if tr.get("locked") or cl.get("locked"):
                        raise HTTPException(status_code=403, detail=f"轨道/片段 {cl.get('clip_id')} 已锁定，禁止替换")
                    clips[ci] = {
                        **cl,
                        "media_asset_id": asset.media_asset_id,
                        "duration_ms": int(asset.duration_ms or cl.get("duration_ms") or 1000),
                    }
                    tracks[ti] = {**tr, "clips": clips}
                    changed_clip_ids.append(str(cl.get("clip_id")))
                    replaced = True
                    break
            if replaced:
                break
        if not replaced:
            raise HTTPException(status_code=404, detail="未找到目标时间轴片段")
        tl["tracks"] = tracks
        ep.timeline_json = tl

    elif payload.mode == "new_track":
        tl = dict(ep.timeline_json or {"episode_id": ep.episode_id, "sample_rate": 48000, "bit_depth": 24, "is_magnetic": True, "tracks": []})
        tracks = list(tl.get("tracks") or [])
        new_tid = f"tr-ai-{uuid.uuid4().hex[:6]}"
        new_cid = f"cl-ai-{uuid.uuid4().hex[:6]}"
        tracks.append({
            "track_id": new_tid,
            "name": asset.name[:16] or "AI 音轨",
            "track_type": payload.track_type,
            "clips": [{
                "clip_id": new_cid,
                "media_asset_id": asset.media_asset_id,
                "start_ms": payload.start_ms,
                "duration_ms": max(100, int(asset.duration_ms or 1000)),
                "gain_db": -6.0 if payload.track_type in {"sfx_anchored", "bgm", "room_tone"} else 0.0,
            }],
        })
        changed_clip_ids.append(new_cid)
        tl["tracks"] = tracks
        ep.timeline_json = tl

    ep.version = int(ep.version or 1) + 1
    ep.workspace_revision = int(ep.workspace_revision or 1) + 1
    ep.updated_at = _utc_now()
    session.add(ep)
    await session.commit()
    return {
        "ok": True,
        "mode": payload.mode,
        "episode_id": ep.episode_id,
        "workspace_revision": ep.workspace_revision,
        "snapshot_id": snap.snapshot_id,
        "changed_node_ids": changed_node_ids,
        "changed_clip_ids": changed_clip_ids,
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
