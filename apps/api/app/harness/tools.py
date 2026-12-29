"""10 Core Director Tools (5 read + 5 controlled write) reusing existing VoxStudio services."""
from __future__ import annotations

import asyncio
import uuid
from datetime import UTC, datetime
from typing import Any

from sqlalchemy import func, select
from sqlalchemy.ext.asyncio import AsyncSession

from vox_contracts import (
    AgentToolSpec,
    CanvasEdge,
    CanvasGraph,
    CanvasNode,
    CanvasNodeType,
    EffectTier,
    LineTake,
    PluginCapability,
    ReviewStage,
    ScriptIR,
    ScriptLine,
    ScriptScene,
    TimelineJSON,
    TrackType,
    XYPosition,
)

from ..agents.canvas_director_agent import generate_ai_director_canvas
from ..agents.qa_agent import run_broadcast_qa_agent
from ..core.security import (
    PROJECT_EDIT_ROLES,
    PROJECT_EXPORT_MASTER_ROLES,
    AuthenticatedUser,
    ensure_project_review_permission,
    is_system_admin,
    record_audit_log,
    require_episode_access,
    require_project_access,
)
from ..models.tables import (
    CreationSkillRow,
    EpisodeRow,
    EpisodeSnapshotRow,
    MediaAssetRow,
    PluginConfigRow,
    ProjectRow,
    RenderJobRow,
)
from ..plugins.pipeline import media_row_to_dto
from ..services.canvas_compiler import (
    CompileCanvasRequest,
    SynthesizeCanvasNodeRequest,
    compile_canvas_graph,
    compute_canvas_timeline_diff,
    default_timeline,
    synthesize_node_and_persist,
)
from ..services.delivery_package import build_delivery_package_zip
from ..services.embeddings import search_media_semantic
from ..services.prompt_registry import (
    resolve_system_prompt_detail,
    seed_builtin_prompts_and_skills,
    skill_row_to_dto,
)


def _utc_now() -> datetime:
    return datetime.now(UTC)


TOOL_SPECS: list[AgentToolSpec] = [
    AgentToolSpec(
        name="inspect_episode_state",
        title="查看剧集全局状态",
        description="查看当前项目/剧集的场次列表、缺音统计、锁定节点数量、审核阶段与协作编辑锁状态。",
        risk="read",
        requires_approval=False,
        parameters_schema={
            "type": "object",
            "properties": {"episode_id": {"type": "string", "description": "剧集 ID"}},
            "required": [],
        },
    ),
    AgentToolSpec(
        name="read_canvas_selection",
        title="读取画布框选卡片",
        description="读取用户在无限画布中框选的节点详情（台词、音色、情绪、导演提示词、Take 列表、FX 与相邻场次信息）。",
        risk="read",
        requires_approval=False,
        parameters_schema={
            "type": "object",
            "properties": {
                "episode_id": {"type": "string"},
                "selected_node_ids": {"type": "array", "items": {"type": "string"}},
            },
            "required": [],
        },
    ),
    AgentToolSpec(
        name="load_creation_skill",
        title="按需读取创作 Skill 规范",
        description="从三层提示词与 Skill 中心按关键词/分类/ID 读取规范（项目覆写 > 个人 > 用户组 > 系统）。",
        risk="read",
        requires_approval=False,
        parameters_schema={
            "type": "object",
            "properties": {
                "query": {"type": "string", "description": "关键词，如 悬疑/脱口秀/新闻/SeedAudio"},
                "skill_ids": {"type": "array", "items": {"type": "string"}},
                "prompt_key": {"type": "string", "description": "可选读取系统提示词 key"},
            },
            "required": [],
        },
    ),
    AgentToolSpec(
        name="search_audio_assets",
        title="检索曲库与音效资产",
        description="在本地媒资库与外部 MediaSearchPlugin 中按情绪或关键词检索 BGM、拟音 SFX 和音色素材，返回试听链接。",
        risk="read",
        requires_approval=False,
        parameters_schema={
            "type": "object",
            "properties": {
                "query": {"type": "string"},
                "kinds": {"type": "array", "items": {"type": "string"}},
                "limit": {"type": "integer", "default": 8},
            },
            "required": ["query"],
        },
    ),
    AgentToolSpec(
        name="propose_director_plan",
        title="输出结构化导演方案",
        description="在「仅讨论方案」模式下输出可执行的结构化修改步骤清单，供制片人确认后再动手，零数据改动。",
        risk="read",
        requires_approval=False,
        parameters_schema={
            "type": "object",
            "properties": {
                "title": {"type": "string"},
                "summary": {"type": "string"},
                "steps": {
                    "type": "array",
                    "items": {
                        "type": "object",
                        "properties": {
                            "label": {"type": "string"},
                            "detail": {"type": "string"},
                            "tool": {"type": "string"},
                        },
                    },
                },
            },
            "required": ["title", "steps"],
        },
    ),
    AgentToolSpec(
        name="patch_script_scenes",
        title="局部修改剧本场次",
        description="新增、拆分或润色指定场次与台词，保留未修改场次；执行前自动创建剧集回滚快照。",
        risk="write",
        requires_approval=False,
        parameters_schema={
            "type": "object",
            "properties": {
                "action": {"type": "string", "enum": ["add_scene", "update_line", "append_line", "split_scene", "rename_scene"]},
                "scene_id": {"type": "string"},
                "scene_title": {"type": "string"},
                "line_id": {"type": "string"},
                "speaker": {"type": "string"},
                "text": {"type": "string"},
                "emotion_tag": {"type": "string"},
                "sfx_hints": {"type": "array", "items": {"type": "string"}},
            },
            "required": ["action"],
        },
    ),
    AgentToolSpec(
        name="patch_canvas_nodes",
        title="局部增删改画布卡片",
        description="对未锁定的画布卡片打局部补丁（修改情绪/台词/提示词、挂电话失真等空间 FX、添加锚定 SFX 卡、添加场次级 BGM 配乐卡、一键铺开全剧画布、锁定/解锁场次或卡片、连接播序线）；后端强制跳过已锁定节点。",
        risk="write",
        requires_approval=False,
        parameters_schema={
            "type": "object",
            "properties": {
                "operations": {
                    "type": "array",
                    "items": {
                        "type": "object",
                        "properties": {
                            "op": {"type": "string", "enum": ["update_node", "add_sfx_node", "add_bgm_node", "attach_fx_node", "add_sticky", "delete_node", "connect", "auto_layout", "set_lock"]},
                            "node_id": {"type": "string"},
                            "target_node_id": {"type": "string"},
                            "scene_group_id": {"type": "string"},
                            "label": {"type": "string"},
                            "data_patch": {"type": "object"},
                            "media_asset_id": {"type": "string"},
                            "media_name": {"type": "string"},
                            "query": {"type": "string"},
                            "track_type": {"type": "string"},
                            "preset": {"type": "string"},
                            "locked": {"type": "boolean"},
                            "generation_mode": {"type": "string", "enum": ["per_line", "seed_audio_omni", "hybrid"]},
                        },
                    },
                },
            },
            "required": ["operations"],
        },
    ),
    AgentToolSpec(
        name="run_audio_synthesis",
        title="后台合成配音与音效（多 Take）",
        description="为指定未锁定卡片提交配音 / 即梦 SeedAudio / 音效生成后台任务（支持 1-3 版盲听 Take）。批量或付费引擎必弹确认执行卡。",
        risk="paid_async",
        requires_approval=True,
        parameters_schema={
            "type": "object",
            "properties": {
                "node_ids": {"type": "array", "items": {"type": "string"}},
                "takes_count": {"type": "integer", "default": 1, "minimum": 1, "maximum": 3},
                "tts_plugin_id": {"type": "string"},
                "auto_generate_music_fallback": {"type": "boolean", "default": True},
            },
            "required": [],
        },
    ),
    AgentToolSpec(
        name="sync_canvas_to_timeline",
        title="增量同步画布至时间轴",
        description="调用增量 Diff 对比引擎将画布变更无损同步到多轨时间轴，保护人工锁定的时间轴轨道与微调；执行前必弹确认卡。",
        risk="overwrite_risk",
        requires_approval=True,
        parameters_schema={
            "type": "object",
            "properties": {
                "auto_synthesize_missing": {"type": "boolean", "default": False},
                "ripple_on_take_change": {"type": "boolean", "default": False},
            },
            "required": [],
        },
    ),
    AgentToolSpec(
        name="trigger_review_or_export",
        title="发起三审流转、质检或交付打包",
        description="运行广电响度质检、推进三审三校阶段（严格校验角色权限）或打包导出合规交付包，写入审计日志。",
        risk="workflow",
        requires_approval=True,
        parameters_schema={
            "type": "object",
            "properties": {
                "action": {"type": "string", "enum": ["qa_report", "advance_stage", "build_delivery_package"]},
                "target_stage": {"type": "string", "enum": ["draft", "review_1", "review_2", "review_3", "final"]},
                "check_raw_mix": {"type": "boolean", "default": False},
            },
            "required": ["action"],
        },
    ),
]

TOOL_SPEC_MAP: dict[str, AgentToolSpec] = {t.name: t for t in TOOL_SPECS}


def list_tool_specs() -> list[dict[str, Any]]:
    return [t.model_dump(mode="json") for t in TOOL_SPECS]


async def create_episode_snapshot(
    session: AsyncSession,
    ep: EpisodeRow,
    *,
    label: str,
    created_by: str,
) -> EpisodeSnapshotRow:
    max_stmt = select(func.coalesce(func.max(EpisodeSnapshotRow.version_number), 0)).where(
        EpisodeSnapshotRow.episode_id == ep.episode_id
    )
    next_ver = int((await session.execute(max_stmt)).scalar_one()) + 1
    snap = EpisodeSnapshotRow(
        snapshot_id=f"snap-{uuid.uuid4().hex[:10]}",
        episode_id=ep.episode_id,
        version_number=next_ver,
        label=label[:240],
        created_by=created_by[:120],
        payload_json={
            "review_stage": ep.review_stage,
            "script_ir": ep.script_ir_json,
            "canvas_graph": ep.canvas_graph_json,
            "timeline_json": ep.timeline_json,
        },
        created_at=_utc_now(),
    )
    session.add(snap)
    await session.flush()
    return snap


async def evaluate_approval_requirement(
    session: AsyncSession,
    *,
    tool_name: str,
    arguments: dict[str, Any],
    episode_id: str | None,
    selected_node_ids: list[str] | None = None,
    session_mode: str = "execute",
) -> tuple[bool, str, str, dict[str, Any]]:
    """Determine if a tool invocation must pause for human approval and build card details."""
    if tool_name == "sync_canvas_to_timeline":
        summary = "将对比当前画布与多轨时间轴的差异，执行增量同步并保护人工锁定轨道。"
        cost: dict[str, Any] = {"risk": "overwrite_risk", "locked_tracks_protected": True}
        if episode_id:
            ep = await session.get(EpisodeRow, episode_id)
            if ep is not None and ep.canvas_graph_json:
                existing_tl = (
                    TimelineJSON.model_validate(ep.timeline_json)
                    if ep.timeline_json
                    else default_timeline(episode_id)
                )
                graph = CanvasGraph.model_validate(ep.canvas_graph_json)
                locked_tracks = [
                    str(t.get("name") or t.get("track_id"))
                    for t in ((ep.timeline_json or {}).get("tracks") or [])
                    if isinstance(t, dict) and t.get("locked") is True
                ]
                take_nodes = [n for n in graph.nodes if n.type == CanvasNodeType.TAKE_COMPARE_NODE]
                existing_clip_cnt = sum(len(t.clips) for t in existing_tl.tracks)
                summary = (
                    f"画布共 {len(take_nodes)} 张对白卡，当前时间轴已有 {existing_clip_cnt} 个片段。"
                    f"增量同步将保留人工微调"
                    + (f"（保护锁定轨道：{'、'.join(locked_tracks)}）" if locked_tracks else "")
                    + "。"
                )
                cost = {
                    "canvas_take_nodes": len(take_nodes),
                    "existing_clips": existing_clip_cnt,
                    "locked_tracks": locked_tracks,
                }
        return True, "确认增量同步画布至时间轴", summary, cost

    if tool_name == "run_audio_synthesis":
        node_ids = list(arguments.get("node_ids") or selected_node_ids or [])
        takes_count = max(1, min(3, int(arguments.get("takes_count") or 1)))
        tts_plugin_id = arguments.get("tts_plugin_id")
        locked_skipped: list[str] = []
        runnable_ids: list[str] = []
        total_chars = 0

        if episode_id:
            ep = await session.get(EpisodeRow, episode_id)
            if ep is not None and ep.canvas_graph_json:
                graph = CanvasGraph.model_validate(ep.canvas_graph_json)
                node_map = {n.id: n for n in graph.nodes}
                candidates = [node_map[nid] for nid in node_ids if nid in node_map] if node_ids else [
                    n for n in graph.nodes
                    if (
                        (n.type == CanvasNodeType.TAKE_COMPARE_NODE and not list(n.data.get("takes") or []))
                        or (n.type == CanvasNodeType.MUSIC_SFX_NODE and not n.data.get("media_asset_id"))
                    )
                ]
                for n in candidates:
                    if n.locked:
                        locked_skipped.append(n.id)
                    else:
                        runnable_ids.append(n.id)
                        total_chars += len(str(n.data.get("text") or ""))

        is_paid_engine = False
        if tts_plugin_id:
            pcfg = await session.get(PluginConfigRow, str(tts_plugin_id))
            is_paid_engine = bool(pcfg is not None and pcfg.provider_type != "mock")
        else:
            real_tts = (
                await session.execute(
                    select(PluginConfigRow).where(
                        PluginConfigRow.capability == PluginCapability.TTS.value,
                        PluginConfigRow.enabled.is_(True),
                        PluginConfigRow.provider_type != "mock",
                    )
                )
            ).scalars().first()
            is_paid_engine = real_tts is not None

        effective_calls = max(len(runnable_ids), len(node_ids)) * takes_count
        must_confirm = (
            effective_calls >= 2
            or is_paid_engine
            or session_mode == "plan"
            or bool(arguments.get("force_confirm"))
        )
        est_usd = round((total_chars / 1000.0) * 0.03 * takes_count, 4) if is_paid_engine else 0.0
        summary = (
            f"准备后台合成 {len(runnable_ids) or len(node_ids)} 张卡片 × {takes_count} 版盲听 Take"
            f"（共约 {effective_calls} 次调用，约 {total_chars} 字）。"
            + (f"已自动跳过 {len(locked_skipped)} 张锁定卡片。" if locked_skipped else "")
        )
        cost = {
            "runnable_nodes": len(runnable_ids) or len(node_ids),
            "takes_count": takes_count,
            "estimated_calls": effective_calls,
            "estimated_chars": total_chars * takes_count,
            "estimated_usd": est_usd,
            "paid_engine": is_paid_engine,
            "locked_skipped": locked_skipped,
        }
        return must_confirm, "确认批量生成音频素材", summary, cost

    if tool_name == "trigger_review_or_export":
        action = str(arguments.get("action") or "qa_report")
        if action in {"advance_stage", "build_delivery_package"}:
            title = "确认推进三审阶段" if action == "advance_stage" else "确认打包合规交付包"
            summary = (
                f"将剧集审片阶段流转至「{arguments.get('target_stage') or '下一阶段'}」并写入审计日志。"
                if action == "advance_stage"
                else "将合成并打包 -23 LUFS 母带 WAV、-16 LUFS 分发版、SRT/LRC 字幕与质检报告 ZIP。"
            )
            return True, title, summary, {"action": action, "target_stage": arguments.get("target_stage")}

    return False, "", "", {}


def _dispatch_targeted_node_synthesis_job(
    app_state: Any,
    *,
    job_id: str,
    episode_id: str,
    node_ids: list[str],
    takes_count: int,
    tts_plugin_id: str | None,
) -> None:
    """Spawn async background task synthesizing targeted unlocked canvas nodes with live progress."""
    job_service = app_state.job_service

    async def _bg() -> None:
        node_statuses: dict[str, str] = {nid: "pending" for nid in node_ids}
        node_errors: dict[str, str] = {}
        skipped_locked: list[str] = []
        done = 0
        total = max(1, len(node_ids) * takes_count)
        await job_service.update_job(
            job_id,
            status="running",
            progress_pct=5,
            message=f"正在后台合成 {len(node_ids)} 张卡片（各 {takes_count} 版盲听 Take）",
            result={"node_statuses": dict(node_statuses), "node_errors": dict(node_errors)},
        )
        try:
            async with app_state.session_factory() as s:
                ep = await s.get(EpisodeRow, episode_id)
                if ep is None:
                    raise ValueError(f"Episode '{episode_id}' not found")
                for nid in node_ids:
                    await s.refresh(ep)
                    graph = (
                        CanvasGraph.model_validate(ep.canvas_graph_json)
                        if ep.canvas_graph_json
                        else CanvasGraph(episode_id=episode_id)
                    )
                    node = next((n for n in graph.nodes if n.id == nid), None)
                    if node is None:
                        node_statuses[nid] = "failed"
                        node_errors[nid] = "节点不存在"
                        done += takes_count
                        continue
                    if node.locked:
                        skipped_locked.append(nid)
                        node_statuses[nid] = "skipped_locked"
                        done += takes_count
                        continue
                    if node.type != CanvasNodeType.TAKE_COMPARE_NODE:
                        node_statuses[nid] = "ready"
                        done += takes_count
                        continue
                    node_statuses[nid] = "running"
                    await job_service.update_job(
                        job_id,
                        status="running",
                        progress_pct=min(95, int(done * 90 / total) + 5),
                        message=f"正在生成 {node.data.get('character_name') or nid}",
                        result={"node_statuses": dict(node_statuses), "node_errors": dict(node_errors)},
                    )
                    try:
                        for t_idx in range(takes_count):
                            req = SynthesizeCanvasNodeRequest(
                                node_id=node.id,
                                line_id=str(node.data.get("line_id") or "") or None,
                                character_name=str(node.data.get("character_name") or "旁白"),
                                text=str(node.data.get("text") or "测试台词"),
                                emotion_tag=str(node.data.get("emotion_tag") or "neutral"),
                                tts_plugin_id=tts_plugin_id or (
                                    str(node.data.get("tts_plugin_id")) if node.data.get("tts_plugin_id") else None
                                ),
                                speed_factor=float(node.data.get("speed_factor") or 1.0),
                                prompt_directive=str(node.data.get("prompt_directive") or "") or None,
                                run_asr_qa=False,
                            )
                            await synthesize_node_and_persist(
                                s,
                                app_state.plugin_pipeline,
                                ep,
                                req,
                                storage=app_state.storage,
                            )
                            done += 1
                            await job_service.update_job(
                                job_id,
                                status="running",
                                progress_pct=min(95, int(done * 90 / total) + 5),
                                message=f"已生成 {done}/{total} 版音频",
                                result={"node_statuses": dict(node_statuses), "node_errors": dict(node_errors)},
                            )
                        node_statuses[nid] = "ready"
                    except Exception as exc:
                        node_statuses[nid] = "failed"
                        node_errors[nid] = str(exc)
                        done += takes_count

            await job_service.update_job(
                job_id,
                status="succeeded",
                progress_pct=100,
                message=f"合成完成（已跳过 {len(skipped_locked)} 个锁定节点）",
                result={
                    "node_statuses": node_statuses,
                    "node_errors": node_errors,
                    "skipped_locked": skipped_locked,
                    "changed_node_ids": [k for k, v in node_statuses.items() if v == "ready"],
                },
            )
        except Exception as exc:
            await job_service.update_job(
                job_id,
                status="failed",
                progress_pct=100,
                message=f"后台合成失败: {exc}",
                error_message=str(exc),
                result={"node_statuses": node_statuses, "node_errors": node_errors},
            )

    job_service._track_task(_bg())


async def execute_tool(
    tool_name: str,
    arguments: dict[str, Any],
    *,
    session: AsyncSession,
    app_state: Any,
    user: AuthenticatedUser | None,
    project_id: str | None = None,
    episode_id: str | None = None,
    selected_node_ids: list[str] | None = None,
    approved: bool = False,
) -> dict[str, Any]:
    """Execute one of the 10 core director tools with strict RBAC, lock protection & snapshot safety."""
    if tool_name not in TOOL_SPEC_MAP:
        raise ValueError(f"Unknown tool '{tool_name}'")

    eff_ep_id = str(arguments.get("episode_id") or episode_id or "").strip() or None
    eff_proj_id = project_id

    # --- 1) inspect_episode_state (READ) ---
    if tool_name == "inspect_episode_state":
        if not eff_ep_id:
            return {"ok": False, "error": "未指定 episode_id"}
        ep, role = await require_episode_access(session, eff_ep_id, user)
        proj = await session.get(ProjectRow, ep.project_id)
        ir = ScriptIR.model_validate(ep.script_ir_json) if ep.script_ir_json else ScriptIR(episode_id=eff_ep_id)
        graph = CanvasGraph.model_validate(ep.canvas_graph_json) if ep.canvas_graph_json else CanvasGraph(episode_id=eff_ep_id)
        lock = await app_state.edit_locks.get_lock(eff_ep_id)

        take_nodes = [n for n in graph.nodes if n.type == CanvasNodeType.TAKE_COMPARE_NODE]
        missing_takes = [n.id for n in take_nodes if not list(n.data.get("takes") or [])]
        locked_nodes = [n.id for n in graph.nodes if n.locked]
        music_nodes = [n for n in graph.nodes if n.type == CanvasNodeType.MUSIC_SFX_NODE]
        missing_music = [n.id for n in music_nodes if not n.data.get("media_asset_id")]
        return {
            "ok": True,
            "project_id": ep.project_id,
            "project_title": proj.title if proj else "",
            "project_mode": proj.mode if proj else "",
            "episode_id": ep.episode_id,
            "episode_title": ep.title,
            "review_stage": ep.review_stage,
            "user_project_role": role,
            "scene_count": len(ir.scenes),
            "scenes": [
                {
                    "scene_id": sc.scene_id,
                    "title": sc.title,
                    "production_mode": sc.production_mode,
                    "line_count": len(sc.lines),
                    "missing_audio_lines": sum(1 for ln in sc.lines if not ln.active_take_id),
                }
                for sc in ir.scenes
            ],
            "canvas_node_count": len(graph.nodes),
            "canvas_take_count": len(take_nodes),
            "missing_take_node_ids": missing_takes[:30],
            "missing_take_count": len(missing_takes),
            "missing_music_node_ids": missing_music[:20],
            "locked_node_ids": locked_nodes,
            "locked_node_count": len(locked_nodes),
            "active_edit_lock": lock.to_dict() if lock is not None else None,
        }

    # --- 2) read_canvas_selection (READ) ---
    if tool_name == "read_canvas_selection":
        if not eff_ep_id:
            return {"ok": False, "error": "未指定 episode_id"}
        ep, _ = await require_episode_access(session, eff_ep_id, user)
        graph = CanvasGraph.model_validate(ep.canvas_graph_json) if ep.canvas_graph_json else CanvasGraph(episode_id=eff_ep_id)
        req_ids = list(arguments.get("selected_node_ids") or selected_node_ids or [])
        node_map = {n.id: n for n in graph.nodes}
        targets = [node_map[nid] for nid in req_ids if nid in node_map]
        if not targets and graph.nodes:
            targets = graph.nodes[:12]

        def _compact_node(n: CanvasNode) -> dict[str, Any]:
            d = dict(n.data or {})
            text = str(d.get("text") or "")
            if len(text) > 220:
                text = text[:220] + "…"
            takes = list(d.get("takes") or [])
            return {
                "id": n.id,
                "type": n.type.value,
                "parent_id": n.parent_id,
                "locked": bool(n.locked),
                "generated_by": n.generated_by,
                "label": d.get("label") or d.get("title") or d.get("character_name") or "",
                "character_name": d.get("character_name"),
                "emotion_tag": d.get("emotion_tag"),
                "text": text,
                "prompt_directive": str(d.get("prompt_directive") or "")[:180],
                "take_count": len(takes),
                "active_take_id": d.get("active_take_id"),
                "media_asset_id": d.get("media_asset_id"),
                "track_type": d.get("track_type"),
                "preset": d.get("preset"),
            }

        parent_ids = {n.parent_id for n in targets if n.parent_id}
        neighbor_scenes = [
            {"id": n.id, "title": n.data.get("title") or n.data.get("label") or n.id}
            for n in graph.nodes
            if n.type == CanvasNodeType.SCENE_GROUP_NODE and n.id in parent_ids
        ]
        return {
            "ok": True,
            "episode_id": eff_ep_id,
            "selected_count": len(targets),
            "nodes": [_compact_node(n) for n in targets[:30]],
            "scene_groups": neighbor_scenes,
        }

    # --- 3) load_creation_skill (READ) ---
    if tool_name == "load_creation_skill":
        await seed_builtin_prompts_and_skills(session)
        if eff_proj_id is None and eff_ep_id:
            ep_row = await session.get(EpisodeRow, eff_ep_id)
            eff_proj_id = ep_row.project_id if ep_row else None
        if eff_proj_id:
            await require_project_access(session, eff_proj_id, user)

        prompt_key = str(arguments.get("prompt_key") or "").strip()
        if prompt_key:
            detail = await resolve_system_prompt_detail(
                session,
                prompt_key,
                project_id=eff_proj_id,
                user_id=user.user_id if user else None,
            )
            return {"ok": True, "system_prompt": detail}

        skill_ids = [str(s) for s in (arguments.get("skill_ids") or []) if str(s).strip()]
        query = str(arguments.get("query") or "").strip().lower()
        rows = list((await session.execute(select(CreationSkillRow))).scalars().all())
        scope_rank = {"project": 4, "user": 3, "group": 2, "system": 1}

        matched: list[CreationSkillRow] = []
        for r in rows:
            if skill_ids and r.skill_id not in skill_ids:
                continue
            if r.scope_type == "project" and eff_proj_id and r.scope_id != eff_proj_id:
                continue
            if r.scope_type == "user" and user is not None and r.scope_id not in {None, user.user_id}:
                continue
            if query:
                hay = f"{r.name} {r.description} {r.category} {' '.join(r.tags_json or [])} {r.content_md}".lower()
                if not any(tok in hay for tok in query.split()):
                    continue
            matched.append(r)

        matched.sort(key=lambda r: (scope_rank.get(r.scope_type or "system", 0), r.updated_at), reverse=True)
        return {
            "ok": True,
            "skills": [
                {
                    **skill_row_to_dto(r).model_dump(mode="json"),
                    "scope_type": r.scope_type or "system",
                }
                for r in matched[:5]
            ],
        }

    # --- 4) search_audio_assets (READ) ---
    if tool_name == "search_audio_assets":
        query = str(arguments.get("query") or "").strip()
        kinds = [str(k) for k in (arguments.get("kinds") or []) if str(k).strip()]
        limit = max(1, min(20, int(arguments.get("limit") or 8)))
        if eff_proj_id:
            await require_project_access(session, eff_proj_id, user)
        local_hits = await search_media_semantic(
            session,
            query,
            kinds=kinds or None,
            project_id=eff_proj_id,
            limit=limit,
        )
        local_out = [
            {
                "media_asset_id": r.media_asset_id,
                "name": r.name,
                "kind": r.kind,
                "duration_ms": r.duration_ms,
                "similarity_score": score,
                "preview_url": f"/api/v1/media/{r.media_asset_id}/stream/preview",
            }
            for r, score in local_hits
        ]
        plugin_hits: list[dict[str, Any]] = []
        try:
            _, res = await app_state.plugin_registry.invoke(
                session=session,
                capability=PluginCapability.MEDIA_SEARCH,
                payload={"query": query, "kinds": kinds, "limit": min(5, limit)},
                project_id=eff_proj_id,
                user_id=user.user_id if user else None,
            )
            plugin_hits = list(res.get("hits") or [])[:5]
        except Exception:
            plugin_hits = []
        return {"ok": True, "query": query, "local_assets": local_out, "plugin_hits": plugin_hits}

    # --- 5) propose_director_plan (READ) ---
    if tool_name == "propose_director_plan":
        return {
            "ok": True,
            "card_type": "plan_card",
            "title": str(arguments.get("title") or "导演修改方案"),
            "summary": str(arguments.get("summary") or ""),
            "steps": list(arguments.get("steps") or []),
        }

    # --- 6) patch_script_scenes (WRITE) ---
    if tool_name == "patch_script_scenes":
        if not eff_ep_id:
            return {"ok": False, "error": "未指定 episode_id"}
        ep, _ = await require_episode_access(session, eff_ep_id, user, allowed_roles=PROJECT_EDIT_ROLES)
        snap = await create_episode_snapshot(
            session,
            ep,
            label=f"AI 修改剧本前备份 ({arguments.get('action')})",
            created_by=user.display_name if user else "AI 副导演",
        )
        ir = ScriptIR.model_validate(ep.script_ir_json) if ep.script_ir_json else ScriptIR(episode_id=eff_ep_id)
        action = str(arguments.get("action") or "update_line")
        summary_msg = ""

        if action == "add_scene":
            sc_id = str(arguments.get("scene_id") or f"scene-{uuid.uuid4().hex[:6]}")
            lines = []
            if arguments.get("text"):
                lines.append(
                    ScriptLine(
                        line_id=f"{sc_id}-line-1",
                        character_id=str(arguments.get("speaker") or "narrator"),
                        text=str(arguments["text"]).strip(),
                        emotion_tag=str(arguments.get("emotion_tag") or "neutral"),
                        sfx_hints=list(arguments.get("sfx_hints") or []),
                    )
                )
            ir.scenes.append(
                ScriptScene(
                    scene_id=sc_id,
                    title=str(arguments.get("scene_title") or f"新场次 {len(ir.scenes) + 1}"),
                    lines=lines,
                )
            )
            summary_msg = f"已新增场次「{ir.scenes[-1].title}」"
        elif action == "rename_scene":
            sc = next((s for s in ir.scenes if s.scene_id == arguments.get("scene_id")), None)
            if sc is None:
                return {"ok": False, "error": "未找到目标场次"}
            sc.title = str(arguments.get("scene_title") or sc.title).strip()
            summary_msg = f"已将场次重命名为「{sc.title}」"
        elif action == "append_line":
            sc = next((s for s in ir.scenes if s.scene_id == arguments.get("scene_id")), ir.scenes[0] if ir.scenes else None)
            if sc is None:
                sc = ScriptScene(scene_id="scene-1", title="场景一", lines=[])
                ir.scenes.append(sc)
            new_ln = ScriptLine(
                line_id=f"{sc.scene_id}-line-{len(sc.lines) + 1}",
                character_id=str(arguments.get("speaker") or "narrator"),
                text=str(arguments.get("text") or "").strip(),
                emotion_tag=str(arguments.get("emotion_tag") or "neutral"),
                sfx_hints=list(arguments.get("sfx_hints") or []),
            )
            sc.lines.append(new_ln)
            sc.is_dirty = True
            summary_msg = f"已在「{sc.title}」追加台词 {new_ln.line_id}"
        elif action == "update_line":
            target_lid = str(arguments.get("line_id") or "")
            found = None
            for sc in ir.scenes:
                for ln in sc.lines:
                    if ln.line_id == target_lid:
                        found = (sc, ln)
                        break
            if found is None:
                return {"ok": False, "error": f"未找到台词 '{target_lid}'"}
            sc, ln = found
            if arguments.get("text") is not None:
                ln.text = str(arguments["text"]).strip()
            if arguments.get("emotion_tag") is not None:
                ln.emotion_tag = str(arguments["emotion_tag"])
            if arguments.get("sfx_hints") is not None:
                ln.sfx_hints = list(arguments["sfx_hints"])
            sc.is_dirty = True
            summary_msg = f"已更新台词 {ln.line_id}（已标记内容变更）"
        elif action == "split_scene":
            target_lid = str(arguments.get("line_id") or "")
            split_done = False
            for idx, sc in enumerate(list(ir.scenes)):
                pos = next((i for i, ln in enumerate(sc.lines) if ln.line_id == target_lid), None)
                if pos is not None and pos > 0:
                    tail = sc.lines[pos:]
                    sc.lines = sc.lines[:pos]
                    new_sc = ScriptScene(
                        scene_id=f"scene-{uuid.uuid4().hex[:6]}",
                        title=str(arguments.get("scene_title") or f"{sc.title}（续）"),
                        lines=tail,
                    )
                    ir.scenes.insert(idx + 1, new_sc)
                    split_done = True
                    summary_msg = f"已将「{sc.title}」拆分为两场"
                    break
            if not split_done:
                return {"ok": False, "error": "拆分点无效（请指定场次内非首句的 line_id）"}

        ep.script_ir_json = dict(ir.model_dump(mode="json"))
        ep.version = int(ep.version or 1) + 1
        ep.workspace_revision = int(ep.workspace_revision or 1) + 1
        ep.updated_at = _utc_now()
        session.add(ep)
        record_audit_log(
            session,
            user=user,
            action="agent.patch_script",
            resource_type="episode",
            resource_id=ep.episode_id,
            detail={"action": action, "snapshot_id": snap.snapshot_id},
        )
        await session.commit()
        return {
            "ok": True,
            "summary": summary_msg,
            "undo_snapshot_id": snap.snapshot_id,
            "version": ep.version,
        }

    # --- 7) patch_canvas_nodes (WRITE, HARD-LOCK PROTECTED) ---
    if tool_name == "patch_canvas_nodes":
        if not eff_ep_id:
            return {"ok": False, "error": "未指定 episode_id"}
        ep, _ = await require_episode_access(session, eff_ep_id, user, allowed_roles=PROJECT_EDIT_ROLES)
        graph = CanvasGraph.model_validate(ep.canvas_graph_json) if ep.canvas_graph_json else CanvasGraph(episode_id=eff_ep_id)
        ops = list(arguments.get("operations") or [])
        if not ops:
            return {"ok": False, "error": "operations 不能为空"}

        snap = await create_episode_snapshot(
            session,
            ep,
            label=f"AI 副导演修改画布前备份（{len(ops)} 项操作）",
            created_by=user.display_name if user else "AI 副导演",
        )
        node_map = {n.id: n for n in graph.nodes}
        changed_ids: list[str] = []
        skipped_locked: list[str] = []
        applied_summaries: list[str] = []

        for op_item in ops:
            op = str(op_item.get("op") or "update_node")
            if op == "auto_layout":
                gen_mode = str(op_item.get("generation_mode") or "per_line")
                if gen_mode not in {"per_line", "seed_audio_omni", "hybrid"}:
                    gen_mode = "per_line"
                await generate_ai_director_canvas(
                    session,
                    app_state.plugin_registry,
                    eff_ep_id,
                    preserve_locked=True,
                    auto_bind_assets=True,
                    generation_mode=gen_mode,
                )
                await session.refresh(ep)
                reloaded_graph = (
                    CanvasGraph.model_validate(ep.canvas_graph_json)
                    if ep.canvas_graph_json
                    else CanvasGraph(episode_id=eff_ep_id)
                )
                all_ids = [n.id for n in reloaded_graph.nodes]
                record_audit_log(
                    session,
                    user=user,
                    action="agent.canvas_auto_layout",
                    resource_type="episode",
                    resource_id=ep.episode_id,
                    detail={"generation_mode": gen_mode, "snapshot_id": snap.snapshot_id, "node_count": len(all_ids)},
                )
                await session.commit()
                return {
                    "ok": True,
                    "changed_node_ids": all_ids,
                    "skipped_locked": [n.id for n in reloaded_graph.nodes if n.locked],
                    "applied_summaries": ["已为你铺开全剧画布并保留锁定卡片"],
                    "undo_snapshot_id": snap.snapshot_id,
                    "version": ep.version,
                    "summary": f"已为你铺开全剧画布（共 {len(all_ids)} 张卡片，已保留锁定节点）",
                }
            if op == "set_lock":
                target = node_map.get(
                    str(op_item.get("node_id") or op_item.get("target_node_id") or op_item.get("scene_group_id") or "")
                )
                if target is None:
                    continue
                want_lock = bool(op_item.get("locked", True))
                target.locked = want_lock
                changed_ids.append(target.id)
                if target.type == CanvasNodeType.SCENE_GROUP_NODE:
                    for child in graph.nodes:
                        if child.parent_id == target.id:
                            child.locked = want_lock
                            changed_ids.append(child.id)
                t_lbl = str(target.data.get("title") or target.data.get("label") or target.id)
                applied_summaries.append(f"已{'锁定' if want_lock else '解锁'}「{t_lbl}」")
                continue
            nid = str(op_item.get("node_id") or "")
            if op == "update_node":
                node = node_map.get(nid)
                if node is None:
                    continue
                if node.locked:
                    skipped_locked.append(nid)
                    continue
                patch = dict(op_item.get("data_patch") or {})
                for k, v in patch.items():
                    if k in {"locked", "id"}:
                        continue
                    node.data[k] = v
                node.generated_by = "ai_agent"
                changed_ids.append(node.id)
                applied_summaries.append(f"更新卡片「{node.data.get('label') or node.data.get('character_name') or node.id}」")
            elif op == "delete_node":
                node = node_map.get(nid)
                if node is None:
                    continue
                if node.locked:
                    skipped_locked.append(nid)
                    continue
                graph.nodes = [n for n in graph.nodes if n.id != nid]
                graph.edges = [e for e in graph.edges if e.source != nid and e.target != nid]
                node_map.pop(nid, None)
                changed_ids.append(nid)
                applied_summaries.append(f"删除未锁定卡片 {nid}")
            elif op in {"add_sfx_node", "add_bgm_node"}:
                anchor = node_map.get(str(op_item.get("target_node_id") or op_item.get("scene_group_id") or ""))
                is_bgm = op == "add_bgm_node" or str(op_item.get("track_type") or "") == TrackType.BGM.value
                is_scene_anchor = anchor is not None and anchor.type == CanvasNodeType.SCENE_GROUP_NODE
                parent_id = (
                    anchor.id
                    if is_scene_anchor
                    else (anchor.parent_id if anchor is not None else None)
                )
                new_id = f"node-{'bgm' if is_bgm else 'sfx'}-ai-{uuid.uuid4().hex[:6]}"
                base_x = (anchor.position.x + 280) if (anchor and not is_scene_anchor) else 80
                base_y = anchor.position.y if (anchor and not is_scene_anchor) else (60 if is_bgm else 180)
                lbl = str(op_item.get("label") or ("AI 推荐配乐" if is_bgm else "AI 推荐音效"))
                media_name = str(op_item.get("media_name") or lbl)
                track_type_val = (
                    TrackType.BGM.value
                    if is_bgm
                    else str(op_item.get("track_type") or TrackType.SFX_ANCHORED.value)
                )
                data_patch = dict(op_item.get("data_patch") or {})
                media_node = CanvasNode(
                    id=new_id,
                    type=CanvasNodeType.MUSIC_SFX_NODE,
                    position=XYPosition(x=base_x, y=base_y),
                    parent_id=parent_id,
                    generated_by="ai_agent",
                    locked=False,
                    data={
                        "label": lbl,
                        "track_type": track_type_val,
                        "media_asset_id": op_item.get("media_asset_id"),
                        "media_name": media_name,
                        "query": str(op_item.get("query") or lbl),
                        "gain_db": float(data_patch.get("gain_db", -10.0 if is_bgm else -4.0)),
                        "auto_ducking": bool(data_patch.get("auto_ducking", is_bgm)),
                        "duration_ms": int(data_patch.get("duration_ms", 30000 if is_bgm else 3000)),
                    },
                )
                graph.nodes.append(media_node)
                node_map[new_id] = media_node
                changed_ids.append(new_id)
                if anchor is not None and not is_scene_anchor:
                    graph.edges.append(
                        CanvasEdge(
                            id=f"e-ai-{anchor.id}-{new_id}",
                            source=anchor.id,
                            target=new_id,
                            label="配乐" if is_bgm else "锚定SFX",
                            animated=False,
                        )
                    )
                if is_scene_anchor:
                    changed_ids.append(anchor.id)
                    scene_lbl = str(anchor.data.get("title") or anchor.data.get("label") or anchor.id)
                    applied_summaries.append(
                        f"已将{'配乐' if is_bgm else '音效'}「{lbl}」挂到场次「{scene_lbl}」"
                    )
                else:
                    applied_summaries.append(
                        f"新增{'配乐' if is_bgm else '锚定音效'}卡「{lbl}」"
                    )
            elif op == "attach_fx_node":
                anchor = node_map.get(str(op_item.get("target_node_id") or ""))
                if anchor is not None and anchor.locked:
                    skipped_locked.append(anchor.id)
                    continue
                new_id = f"node-fx-ai-{uuid.uuid4().hex[:6]}"
                preset = str(op_item.get("preset") or "phone")
                lbl = str(op_item.get("label") or f"空间 FX ({preset})")
                fx_node = CanvasNode(
                    id=new_id,
                    type=CanvasNodeType.AUDIO_FX_NODE,
                    position=XYPosition(
                        x=(anchor.position.x + 260) if anchor else 380,
                        y=(anchor.position.y + 90) if anchor else 240,
                    ),
                    parent_id=anchor.parent_id if anchor else None,
                    generated_by="ai_agent",
                    locked=False,
                    data={
                        "label": lbl,
                        "preset": preset,
                        "tier": EffectTier.WEB_IR_PRESET.value,
                        "plugin_id": "builtin-ir",
                        "parameters": dict((op_item.get("data_patch") or {}).get("parameters") or {"wet_dry_mix": 0.55}),
                    },
                )
                graph.nodes.append(fx_node)
                node_map[new_id] = fx_node
                changed_ids.append(new_id)
                if anchor is not None:
                    graph.edges.append(
                        CanvasEdge(
                            id=f"e-fx-{anchor.id}-{new_id}",
                            source=anchor.id,
                            target=new_id,
                            label="FX",
                            animated=True,
                        )
                    )
                    changed_ids.append(anchor.id)
                applied_summaries.append(f"挂接空间 FX「{lbl}」")
            elif op == "add_sticky":
                new_id = f"node-note-ai-{uuid.uuid4().hex[:6]}"
                note_txt = str((op_item.get("data_patch") or {}).get("note") or op_item.get("label") or "导演备注")
                st_node = CanvasNode(
                    id=new_id,
                    type=CanvasNodeType.REVIEW_STICKY_NODE,
                    position=XYPosition(x=80, y=80),
                    generated_by="ai_agent",
                    locked=False,
                    data={"note": note_txt},
                )
                graph.nodes.append(st_node)
                changed_ids.append(new_id)
                applied_summaries.append("新增导演便签")
            elif op == "connect":
                src = str(op_item.get("node_id") or "")
                dst = str(op_item.get("target_node_id") or "")
                if src in node_map and dst in node_map:
                    graph.edges.append(
                        CanvasEdge(
                            id=f"e-ai-{src}-{dst}-{uuid.uuid4().hex[:4]}",
                            source=src,
                            target=dst,
                            label=str(op_item.get("label") or "") or None,
                        )
                    )
                    changed_ids.extend([src, dst])
                    applied_summaries.append(f"连接 {src} → {dst}")

        ep.canvas_graph_json = dict(graph.model_dump(mode="json"))
        ep.version = int(ep.version or 1) + 1
        ep.workspace_revision = int(ep.workspace_revision or 1) + 1
        ep.updated_at = _utc_now()
        session.add(ep)
        record_audit_log(
            session,
            user=user,
            action="agent.patch_canvas",
            resource_type="episode",
            resource_id=ep.episode_id,
            detail={
                "changed_node_ids": list(dict.fromkeys(changed_ids)),
                "skipped_locked": skipped_locked,
                "snapshot_id": snap.snapshot_id,
            },
        )
        await session.commit()
        return {
            "ok": True,
            "changed_node_ids": list(dict.fromkeys(changed_ids)),
            "skipped_locked": skipped_locked,
            "applied_summaries": applied_summaries,
            "undo_snapshot_id": snap.snapshot_id,
            "version": ep.version,
            "summary": (
                "；".join(applied_summaries) if applied_summaries else "无实际改动"
            )
            + (f"（已保护并跳过 {len(skipped_locked)} 个锁定节点）" if skipped_locked else ""),
        }

    # --- 8) run_audio_synthesis (PAID + ASYNC) ---
    if tool_name == "run_audio_synthesis":
        if not eff_ep_id:
            return {"ok": False, "error": "未指定 episode_id"}
        ep, _ = await require_episode_access(session, eff_ep_id, user, allowed_roles=PROJECT_EDIT_ROLES)
        node_ids = [str(x) for x in (arguments.get("node_ids") or selected_node_ids or []) if str(x).strip()]
        takes_count = max(1, min(3, int(arguments.get("takes_count") or 1)))
        tts_plugin_id = str(arguments.get("tts_plugin_id") or "").strip() or None

        if node_ids:
            graph = CanvasGraph.model_validate(ep.canvas_graph_json) if ep.canvas_graph_json else CanvasGraph(episode_id=eff_ep_id)
            node_map = {n.id: n for n in graph.nodes}
            locked_skipped = [nid for nid in node_ids if nid in node_map and node_map[nid].locked]
            runnable = [nid for nid in node_ids if nid in node_map and not node_map[nid].locked]
            if not runnable:
                return {
                    "ok": False,
                    "error": "所选节点均已锁定或不存在，未触发任何音频生成。",
                    "skipped_locked": locked_skipped,
                }
            job = await app_state.job_service.create_job(
                session,
                job_type="canvas_materialize",
                project_id=ep.project_id,
                episode_id=ep.episode_id,
                created_by=user.user_id if user else None,
                message=f"已提交 {len(runnable)} 张卡片 × {takes_count} 版后台合成任务",
            )
            _dispatch_targeted_node_synthesis_job(
                app_state,
                job_id=job.job_id,
                episode_id=ep.episode_id,
                node_ids=runnable,
                takes_count=takes_count,
                tts_plugin_id=tts_plugin_id,
            )
            return {
                "ok": True,
                "async": True,
                "job_id": job.job_id,
                "status": "queued",
                "runnable_node_ids": runnable,
                "skipped_locked": locked_skipped,
                "takes_count": takes_count,
                "summary": f"已投入后台队列生成 {len(runnable)} 张卡片 × {takes_count} 版（跳过 {len(locked_skipped)} 个锁定节点），对话可继续。",
            }

        job_dto = await app_state.job_service.dispatch_canvas_materialize_job(
            session,
            episode_id=ep.episode_id,
            project_id=ep.project_id,
            auto_generate_music_fallback=bool(arguments.get("auto_generate_music_fallback", True)),
            run_asr_qa=False,
            concurrency=4,
            created_by=user.user_id if user else None,
        )
        return {
            "ok": True,
            "async": True,
            "job_id": job_dto["job_id"],
            "status": job_dto["status"],
            "summary": "已将缺失素材批量生成任务投入后台队列，对话可继续。",
        }

    # --- 9) sync_canvas_to_timeline (OVERWRITE RISK) ---
    if tool_name == "sync_canvas_to_timeline":
        if not eff_ep_id:
            return {"ok": False, "error": "未指定 episode_id"}
        ep, _ = await require_episode_access(session, eff_ep_id, user, allowed_roles=PROJECT_EDIT_ROLES)
        snap = await create_episode_snapshot(
            session,
            ep,
            label="AI 增量同步时间轴前自动备份",
            created_by=user.display_name if user else "AI 副导演",
        )
        saved_tl_raw = dict(ep.timeline_json) if ep.timeline_json else None
        locked_tracks_raw = {
            t.get("track_id"): t
            for t in ((saved_tl_raw or {}).get("tracks") or [])
            if isinstance(t, dict) and t.get("locked") is True
        }
        existing_tl = TimelineJSON.model_validate(saved_tl_raw) if saved_tl_raw else default_timeline(eff_ep_id)

        # Build compiled candidate without losing locked tracks
        compiled_tl = await compile_canvas_graph(
            session,
            app_state.plugin_pipeline,
            ep,
            CompileCanvasRequest(
                mode="replace",
                auto_synthesize_missing=bool(arguments.get("auto_synthesize_missing", False)),
                ripple_on_take_change=bool(arguments.get("ripple_on_take_change", False)),
                sync_review_notes=False,
            ),
        )
        merged_res = compute_canvas_timeline_diff(
            existing_tl,
            compiled_tl,
            ripple_on_take_change=bool(arguments.get("ripple_on_take_change", False)),
        )
        merged_dict = merged_res["merged_timeline"].model_dump(mode="json")
        if locked_tracks_raw:
            merged_dict["tracks"] = [
                locked_tracks_raw.get(t.get("track_id"), t)
                for t in merged_dict.get("tracks", [])
            ]
        ep.timeline_json = merged_dict
        ep.version = int(ep.version or 1) + 1
        ep.workspace_revision = int(ep.workspace_revision or 1) + 1
        ep.updated_at = _utc_now()
        session.add(ep)
        record_audit_log(
            session,
            user=user,
            action="agent.sync_timeline",
            resource_type="episode",
            resource_id=ep.episode_id,
            detail={"diff": merged_res["diff"], "snapshot_id": snap.snapshot_id},
        )
        await session.commit()
        return {
            "ok": True,
            "undo_snapshot_id": snap.snapshot_id,
            "diff": merged_res["diff"],
            "protected_locked_tracks": list(locked_tracks_raw.keys()),
            "summary": (
                f"已完成增量同步：新增 {len(merged_res['diff'].get('added_clips') or [])} 段，"
                f"更新 {len(merged_res['diff'].get('updated_takes') or [])} 段。"
                + (f"已保护锁定轨道 {len(locked_tracks_raw)} 条。" if locked_tracks_raw else "")
            ),
        }

    # --- 10) trigger_review_or_export (WORKFLOW / DELIVERY) ---
    if tool_name == "trigger_review_or_export":
        if not eff_ep_id:
            return {"ok": False, "error": "未指定 episode_id"}
        action = str(arguments.get("action") or "qa_report")
        ep, _ = await require_episode_access(session, eff_ep_id, user)
        if action == "qa_report":
            report = await run_broadcast_qa_agent(
                session,
                app_state.plugin_registry,
                app_state.storage,
                eff_ep_id,
                check_raw_mix=bool(arguments.get("check_raw_mix", False)),
            )
            return {"ok": True, "action": action, "report": report, "summary": "已完成广电质检报告。"}

        if action == "advance_stage":
            target = str(arguments.get("target_stage") or "review_1")
            stage_enum = ReviewStage(target)
            await ensure_project_review_permission(session, ep.project_id, user, stage_enum.value)
            prev = ep.review_stage
            ep.review_stage = stage_enum.value
            ep.updated_at = _utc_now()
            session.add(ep)
            record_audit_log(
                session,
                user=user,
                action="agent.review.advance",
                resource_type="episode",
                resource_id=ep.episode_id,
                detail={"from": prev, "to": stage_enum.value},
            )
            await session.commit()
            return {
                "ok": True,
                "action": action,
                "previous_stage": prev,
                "review_stage": stage_enum.value,
                "summary": f"已将剧集从「{prev}」流转至「{stage_enum.value}」。",
            }

        if action == "build_delivery_package":
            await require_project_access(
                session, ep.project_id, user, allowed_roles=PROJECT_EXPORT_MASTER_ROLES
            )
            if not ep.timeline_json:
                return {"ok": False, "error": "当前剧集尚未生成多轨时间轴，请先同步入轨。"}
            proj = await session.get(ProjectRow, ep.project_id)
            timeline = TimelineJSON.model_validate(ep.timeline_json)
            script_ir = ScriptIR.model_validate(ep.script_ir_json) if ep.script_ir_json else None
            # Reuse latest rendered master if present
            rnd = (
                await session.execute(
                    select(RenderJobRow)
                    .where(
                        RenderJobRow.episode_id == eff_ep_id,
                        RenderJobRow.status == "succeeded",
                        RenderJobRow.output_media_asset_id.is_not(None),
                    )
                    .order_by(RenderJobRow.created_at.desc())
                    .limit(1)
                )
            ).scalars().first()
            if rnd is None or not rnd.output_media_asset_id:
                return {"ok": False, "error": "请先在时间轴渲染成片母带，再打包合规交付 ZIP。"}
            master_row = await session.get(MediaAssetRow, rnd.output_media_asset_id)
            if master_row is None:
                return {"ok": False, "error": "母带文件缺失"}
            master_wav = await app_state.storage.download_bytes(master_row.master_s3_key)
            zip_bytes, manifest = build_delivery_package_zip(
                master_wav=master_wav,
                timeline=timeline,
                script_ir=script_ir,
                project_title=proj.title if proj else "VoxStudio",
                episode_title=ep.title,
                review_stage=ep.review_stage,
            )
            dlv_id = f"dlv-{uuid.uuid4().hex[:10]}"
            await app_state.storage.upload_bytes(
                f"exports/{eff_ep_id}/{dlv_id}.zip", zip_bytes, content_type="application/zip"
            )
            record_audit_log(
                session,
                user=user,
                action="agent.delivery.build",
                resource_type="episode",
                resource_id=ep.episode_id,
                detail={"delivery_id": dlv_id, "size_bytes": len(zip_bytes)},
            )
            await session.commit()
            return {
                "ok": True,
                "action": action,
                "delivery_id": dlv_id,
                "download_path": f"/api/v1/render/episodes/{eff_ep_id}/delivery-package/{dlv_id}",
                "manifest": manifest,
                "summary": "已完成合规交付包打包。",
            }

        return {"ok": False, "error": f"未知 action '{action}'"}

    return {"ok": False, "error": f"Unhandled tool '{tool_name}'"}
