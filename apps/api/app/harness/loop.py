"""Lightweight PostgreSQL-backed ReAct Agent Harness loop with SSE events, approvals, branching & undo."""
from __future__ import annotations

import json
import re
import uuid
from collections.abc import AsyncIterator
from datetime import UTC, datetime
from typing import Any

from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

from vox_contracts import CanvasGraph, CanvasNodeType, PluginCapability

from ..core.security import AuthenticatedUser, record_audit_log
from ..models.tables import (
    AgentApprovalRow,
    AgentMessageRow,
    AgentSessionRow,
    EpisodeRow,
    EpisodeSnapshotRow,
)
from .context import (
    AgentRunController,
    build_branch_messages,
    compact_context_if_needed,
    estimate_tokens,
    select_llm_plugin_id,
)
from .tools import (
    TOOL_SPECS,
    evaluate_approval_requirement,
    execute_tool,
)


def _utc_now() -> datetime:
    return datetime.now(UTC)


def session_row_to_dto(row: AgentSessionRow) -> dict[str, Any]:
    return {
        "session_id": row.session_id,
        "project_id": row.project_id,
        "episode_id": row.episode_id,
        "user_id": row.user_id,
        "title": row.title,
        "mode": row.mode,
        "active_leaf_message_id": row.active_leaf_message_id,
        "summary_text": row.summary_text,
        "status": row.status,
        "created_at": row.created_at.isoformat(),
        "updated_at": row.updated_at.isoformat(),
    }


def message_row_to_dto(row: AgentMessageRow) -> dict[str, Any]:
    return {
        "message_id": row.message_id,
        "session_id": row.session_id,
        "parent_id": row.parent_id,
        "role": row.role,
        "content": row.content,
        "selected_node_ids": list(row.selected_node_ids_json or []),
        "tool_calls": list(row.tool_calls_json or []),
        "tool_result": dict(row.tool_result_json) if row.tool_result_json is not None else None,
        "undo_snapshot_id": row.undo_snapshot_id,
        "changed_node_ids": list(row.changed_node_ids_json or []),
        "model_plugin_id": row.model_plugin_id,
        "token_estimate": int(row.token_estimate or 0),
        "created_at": row.created_at.isoformat(),
    }


def approval_row_to_dto(row: AgentApprovalRow) -> dict[str, Any]:
    return {
        "approval_id": row.approval_id,
        "session_id": row.session_id,
        "message_id": row.message_id,
        "tool_name": row.tool_name,
        "title": row.title,
        "summary": row.summary,
        "arguments": dict(row.arguments_json or {}),
        "estimated_cost": dict(row.estimated_cost_json or {}),
        "status": row.status,
        "requested_by": row.requested_by,
        "decided_by": row.decided_by,
        "decision_note": row.decision_note,
        "result": dict(row.result_json) if row.result_json is not None else None,
        "created_at": row.created_at.isoformat(),
        "decided_at": row.decided_at.isoformat() if row.decided_at else None,
    }


def _extract_json_obj(raw: Any) -> dict[str, Any] | None:
    if isinstance(raw, dict):
        return raw
    txt = str(raw or "").strip()
    if not txt:
        return None
    if txt.startswith("{"):
        try:
            obj = json.loads(txt)
            return obj if isinstance(obj, dict) else None
        except Exception:
            pass
    m = re.search(r"\{[\s\S]*\}", txt)
    if m:
        try:
            obj = json.loads(m.group(0))
            return obj if isinstance(obj, dict) else None
        except Exception:
            return None
    return None


def _parse_emotion(text: str) -> str | None:
    pairs = [
        (("压低", "低沉", "冷静", "沉稳", "平静", "舒缓"), "calm"),
        (("紧张", "悬疑", "急促", "压迫", "忐忑"), "tense"),
        (("害怕", "恐惧", "惊恐", "发颤"), "fearful"),
        (("悲伤", "难过", "哽咽", "绝望", "失落"), "sad"),
        (("愤怒", "生气", "怒斥", "激动", "严厉"), "angry"),
        (("开心", "欢快", "轻松", "笑", "愉悦"), "happy"),
        (("惊讶", "震惊", "一愣"), "surprised"),
    ]
    for kws, tag in pairs:
        if any(k in text for k in kws):
            return tag
    return None


def _extract_sfx_cue(text: str) -> str | None:
    candidates = [
        "警笛声", "警笛", "雷声", "暴雨声", "雨声", "脚步声", "敲门声",
        "门铃声", "钟表滴答声", "摆钟报时", "瓷杯碎裂", "呼吸声", "笑声",
        "转场提示音", "台呼", "咖啡馆", "麻雀叫声", "海浪声", "电话铃声",
    ]
    for c in candidates:
        if c in text:
            return c
    m = re.search(r"(?:加(?:上|点|入|一段|个)|配(?:上|一段|个)|补(?:上|点|一段))([^\s，。,！!？?]{2,10})", text)
    if m:
        return m.group(1).strip()
    return None


def _extract_fx_preset(text: str) -> tuple[str, str] | None:
    mapping = [
        (("电话", "微信语音", "外放", "热线"), ("phone", "电话外放失真 FX")),
        (("对讲机", "步话机"), ("walkie_talkie", "对讲机 FX")),
        (("隔墙", "门外"), ("behind_wall", "隔墙闷沉 FX")),
        (("回忆", "闪回", "回声"), ("memory_echo", "回忆回声 FX")),
        (("大厅", "空旷", "混响"), ("hall", "大厅混响 FX")),
        (("车内", "驾驶室"), ("car", "车内空间 FX")),
    ]
    for kws, pair in mapping:
        if any(k in text for k in kws):
            return pair
    return None


def _extract_takes_count(text: str) -> int:
    if any(k in text for k in ("三版", "3版", "3 个版本", "3个take")):
        return 3
    if any(k in text for k in ("两版", "2版", "两遍", "双版", "2 个版本", "2个take", "盲听")):
        return 2
    return 1


def _build_heuristic_actions(
    user_text: str,
    *,
    mode: str,
    selected_node_ids: list[str],
    canvas_nodes: list[dict[str, Any]],
) -> tuple[list[dict[str, Any]], str]:
    """Deterministic Chinese director planner enabling 100% offline v3.0 Harness workflows."""
    txt = user_text.strip()
    low = txt.lower()
    calls: list[dict[str, Any]] = []

    wants_state = any(k in txt for k in ("状态", "检查", "缺音", "多少", "锁", "概览", "统计", "诊断"))
    wants_skill = any(k in low for k in ("skill", "规范", "秘籍", "防串音", "播音腔", "脱口秀规范"))
    wants_search = any(k in txt for k in ("找", "搜", "检索", "曲库", "配乐库", "找点")) and any(
        k in txt for k in ("bgm", "配乐", "音乐", "音效", "sfx", "底噪")
    )
    wants_sync = any(k in txt for k in ("同步", "入轨", "推到时间轴", "推送时间轴", "更新到时间轴"))
    wants_qa = any(k in low for k in ("质检", "qa", "响度", "lufs", "错字检查"))
    wants_export = any(k in txt for k in ("打包", "交付包", "导出交付"))
    wants_advance = any(k in txt for k in ("初审", "复审", "终审", "定稿", "推进审核"))
    wants_synth = any(k in txt for k in ("合成", "生成音频", "重新配音", "重配", "出两版", "两版", "双版", "三版", "盲听", "物化"))
    wants_script_add = any(k in txt for k in ("新增场次", "加一场", "拆分场次", "拆场"))

    emotion = _parse_emotion(txt)
    sfx_cue = _extract_sfx_cue(txt)
    fx_info = _extract_fx_preset(txt)
    takes_count = _extract_takes_count(txt)

    if wants_state:
        calls.append({"name": "inspect_episode_state", "arguments": {}})
        if selected_node_ids:
            calls.append({"name": "read_canvas_selection", "arguments": {"selected_node_ids": selected_node_ids}})

    if wants_skill:
        calls.append({"name": "load_creation_skill", "arguments": {"query": txt[:24]}})

    if wants_search:
        q = sfx_cue or ("悬疑" if "悬疑" in txt else "雨夜" if "雨" in txt else "新闻" if "新闻" in txt else txt[:12])
        calls.append({"name": "search_audio_assets", "arguments": {"query": q}})

    # If user explicitly selected canvas nodes and gave creative tweaks
    target_take_ids = [
        n["id"]
        for n in canvas_nodes
        if n["id"] in selected_node_ids and n["type"] == CanvasNodeType.TAKE_COMPARE_NODE.value
    ]
    if not target_take_ids and selected_node_ids:
        target_take_ids = [
            n["id"]
            for n in canvas_nodes
            if n.get("parent_id") in selected_node_ids and n["type"] == CanvasNodeType.TAKE_COMPARE_NODE.value
        ]
    if not target_take_ids and (emotion or sfx_cue or fx_info) and canvas_nodes:
        # Pick first unlocked take node as fallback target when user didn't frame-select
        first_take = next(
            (n["id"] for n in canvas_nodes if n["type"] == CanvasNodeType.TAKE_COMPARE_NODE.value and not n.get("locked")),
            None,
        )
        if first_take:
            target_take_ids = [first_take]

    # Build proposed canvas patch operations if requested
    patch_ops: list[dict[str, Any]] = []
    if emotion and target_take_ids:
        for nid in target_take_ids[:8]:
            patch_ops.append(
                {
                    "op": "update_node",
                    "node_id": nid,
                    "data_patch": {"emotion_tag": emotion},
                }
            )
    if sfx_cue:
        anchor_id = target_take_ids[0] if target_take_ids else (selected_node_ids[0] if selected_node_ids else None)
        patch_ops.append(
            {
                "op": "add_sfx_node",
                "target_node_id": anchor_id,
                "label": sfx_cue,
                "data_patch": {"gain_db": -5.0, "duration_ms": 3500},
            }
        )
    if fx_info and target_take_ids:
        preset, label = fx_info
        patch_ops.append(
            {
                "op": "attach_fx_node",
                "target_node_id": target_take_ids[0],
                "preset": preset,
                "label": label,
            }
        )

    # Plan mode: never mutate, always emit structured plan card!
    if mode == "plan":
        plan_steps: list[dict[str, str]] = []
        if not calls:
            calls.append({"name": "inspect_episode_state", "arguments": {}})
            if selected_node_ids:
                calls.append({"name": "read_canvas_selection", "arguments": {"selected_node_ids": selected_node_ids}})
        if patch_ops:
            plan_steps.append(
                {
                    "label": f"局部修改 {len(patch_ops)} 项画布节点",
                    "detail": (
                        (f"将选中台词情绪调整为 {emotion}；" if emotion else "")
                        + (f"新增锚定音效卡「{sfx_cue}」；" if sfx_cue else "")
                        + (f"挂接 {fx_info[1]}；" if fx_info else "")
                        + "后端自动跳过已锁定卡片。"
                    ),
                    "tool": "patch_canvas_nodes",
                }
            )
        if wants_synth:
            plan_steps.append(
                {
                    "label": f"后台生成 {len(target_take_ids) or '缺失'} 处音频（{takes_count} 版盲听）",
                    "detail": "会弹出确认执行卡，批准后进入后台队列执行不卡对话。",
                    "tool": "run_audio_synthesis",
                }
            )
        if wants_sync:
            plan_steps.append(
                {
                    "label": "增量同步画布至多轨时间轴",
                    "detail": "保留时间轴已有人工微调与锁定轨道，确认后应用。",
                    "tool": "sync_canvas_to_timeline",
                }
            )
        if wants_qa:
            plan_steps.append({"label": "运行广电响度与 ASR 质检", "detail": "扫描缺字/错字与母带响度。", "tool": "trigger_review_or_export"})
        if not plan_steps:
            plan_steps = [
                {"label": "检查当前场次与缺音节点", "detail": "定位未配音与已锁定卡片。", "tool": "inspect_episode_state"},
                {"label": "匹配导演创作规范", "detail": "读取 Skill 库中对应节目类型的防串音/节奏规范。", "tool": "load_creation_skill"},
                {"label": "切换到执行模式进行局部调整", "detail": "确认后对未锁定节点打局部补丁并生成多版盲听。", "tool": "patch_canvas_nodes"},
            ]
        calls.append(
            {
                "name": "propose_director_plan",
                "arguments": {
                    "title": f"针对「{txt[:22]}」的导演执行方案",
                    "summary": "当前处于「仅讨论方案 (Plan)」模式，未改动任何画布或剧本数据。确认后可一键切到执行模式落地。",
                    "steps": plan_steps,
                },
            }
        )
        return calls, "我已先检查上下文并给出结构化执行方案（未修改任何数据）。"

    # Execute mode
    if selected_node_ids and not wants_state:
        calls.append({"name": "read_canvas_selection", "arguments": {"selected_node_ids": selected_node_ids}})

    if wants_script_add:
        calls.append(
            {
                "name": "patch_script_scenes",
                "arguments": {"action": "add_scene", "scene_title": txt[:16] or "新场次"},
            }
        )
    if patch_ops:
        calls.append({"name": "patch_canvas_nodes", "arguments": {"operations": patch_ops}})
    if wants_synth:
        synth_targets = target_take_ids if selected_node_ids or target_take_ids else []
        calls.append(
            {
                "name": "run_audio_synthesis",
                "arguments": {
                    "node_ids": synth_targets,
                    "takes_count": takes_count,
                },
            }
        )
    if wants_sync:
        calls.append({"name": "sync_canvas_to_timeline", "arguments": {}})
    if wants_qa:
        calls.append({"name": "trigger_review_or_export", "arguments": {"action": "qa_report"}})
    if wants_export:
        calls.append({"name": "trigger_review_or_export", "arguments": {"action": "build_delivery_package"}})
    if wants_advance:
        target_stage = (
            "final"
            if "定稿" in txt
            else "review_3"
            if "终审" in txt
            else "review_2"
            if "复审" in txt
            else "review_1"
        )
        calls.append(
            {
                "name": "trigger_review_or_export",
                "arguments": {"action": "advance_stage", "target_stage": target_stage},
            }
        )

    if not calls:
        calls.append({"name": "inspect_episode_state", "arguments": {}})
        calls.append(
            {
                "name": "propose_director_plan",
                "arguments": {
                    "title": "AI 副导演建议",
                    "summary": "可以框选具体画布卡片后直接告诉我「压低语气」「加远处警笛声」「挂电话混响」「出两版盲听」或「同步进时间轴」。",
                    "steps": [
                        {"label": "框选画布卡片", "detail": "将精准的台词/场次上下文带入右侧抽屉。", "tool": "read_canvas_selection"},
                        {"label": "下达局部精修指令", "detail": "仅改动未锁定卡片，随时支持一键撤销。", "tool": "patch_canvas_nodes"},
                    ],
                },
            }
        )
    return calls, ""


def _build_system_prompt(mode: str, summary_text: str | None) -> str:
    tools_desc = "\n".join(
        f"- {t.name} ({t.risk}): {t.description} 参数: {json.dumps(t.parameters_schema, ensure_ascii=False)}"
        for t in TOOL_SPECS
    )
    mode_hint = (
        "当前为【Plan 仅讨论方案模式】：禁止调用任何修改/付费/覆盖工具，只能调用只读工具并通过 propose_director_plan 输出方案。"
        if mode == "plan"
        else "当前为【Execute 允许直接修改模式】：可调用局部修改工具（后端会自动跳过锁定节点并对付费/覆盖动作弹出确认卡）。"
    )
    ctx_block = f"\n历史压缩摘要：\n{summary_text}\n" if summary_text else ""
    return (
        "你是 VoxStudio 的 AI 副导演（基于无限画布协作），职责是帮导演检查剧集、按 Skill 规范优化剧本、"
        "对框选的画布卡片打局部补丁（绝不推倒重做）、调度后台音频合成与增量入轨。\n"
        f"{mode_hint}\n{ctx_block}"
        "可用导演工具（仅限这 10 个）：\n"
        f"{tools_desc}\n\n"
        "请严格只输出 JSON 对象：\n"
        "{\"thought\":\"简短中文思考\",\"tool_calls\":[{\"name\":\"工具名\",\"arguments\":{}}],\"reply\":\"给导演看的中文回复\"}"
    )


def _format_tool_reply(results: list[tuple[str, dict[str, Any]]], pending_approvals: list[dict[str, Any]]) -> str:
    lines: list[str] = []
    for name, res in results:
        if not res.get("ok", True):
            lines.append(f"⚠️ {name}：{res.get('error') or '执行失败'}")
            continue
        if name == "inspect_episode_state":
            lines.append(
                f"📊 当前剧集「{res.get('episode_title')}」（{res.get('review_stage')}）："
                f"{res.get('scene_count')} 场、{res.get('canvas_take_count')} 张对白卡，"
                f"缺音 {res.get('missing_take_count')} 处，已锁定 {res.get('locked_node_count')} 张卡片。"
            )
        elif name == "read_canvas_selection":
            locked_cnt = sum(1 for n in res.get("nodes", []) if n.get("locked"))
            lines.append(
                f"🎯 已读取框选的 {res.get('selected_count')} 张画布卡片"
                + (f"（含 {locked_cnt} 张已锁定保护卡）" if locked_cnt else "")
                + "。"
            )
        elif name == "load_creation_skill":
            names = [s.get("name") for s in res.get("skills", [])]
            lines.append(
                f"📚 已加载创作规范：{'、'.join(names)}" if names else "📚 未匹配到特定 Skill，将按通用广电品质标准执行。"
            )
        elif name == "search_audio_assets":
            loc = len(res.get("local_assets") or [])
            plg = len(res.get("plugin_hits") or [])
            lines.append(f"🔎 检索「{res.get('query')}」：本地媒资 {loc} 条，曲库插件 {plg} 条。")
        elif name == "propose_director_plan":
            lines.append(f"📝 已生成方案卡：**{res.get('title')}**（共 {len(res.get('steps') or [])} 步）。")
        elif name in {"patch_script_scenes", "patch_canvas_nodes", "sync_canvas_to_timeline", "trigger_review_or_export", "run_audio_synthesis"}:
            if res.get("summary"):
                lines.append(f"✅ {res['summary']}")
    for ap in pending_approvals:
        lines.append(f"⏸ 已暂停等待确认：**{ap['title']}** — {ap['summary']}")
    return "\n".join(lines) or "已完成分析。"


async def run_agent_turn(
    *,
    app_state: Any,
    agent_session_id: str,
    user: AuthenticatedUser | None,
    content: str,
    parent_id: str | None = None,
    selected_node_ids: list[str] | None = None,
    mode_override: str | None = None,
    llm_plugin_id: str | None = None,
) -> AsyncIterator[dict[str, Any]]:
    """Run one Agent Harness turn and yield structured SSE event dicts."""
    controller: AgentRunController = app_state.agent_run_controller
    sel_ids = [str(x) for x in (selected_node_ids or []) if str(x).strip()]
    uid = user.user_id if user else "usr-admin-seed"

    await controller.start(agent_session_id)
    try:
        async with app_state.session_factory() as session:
            ag_sess = await session.get(AgentSessionRow, agent_session_id)
            if ag_sess is None:
                yield {"event": "error", "data": {"detail": f"Agent session '{agent_session_id}' not found"}}
                return

            if mode_override in {"plan", "execute"}:
                ag_sess.mode = mode_override
            ag_sess.status = "running"
            ag_sess.updated_at = _utc_now()

            # Persist user message as a node in the message tree
            eff_parent = parent_id if parent_id is not None else ag_sess.active_leaf_message_id
            user_msg = AgentMessageRow(
                message_id=f"amsg-{uuid.uuid4().hex[:10]}",
                session_id=ag_sess.session_id,
                parent_id=eff_parent,
                role="user",
                content=content.strip(),
                selected_node_ids_json=sel_ids,
                tool_calls_json=[],
                changed_node_ids_json=[],
                token_estimate=estimate_tokens(content),
                created_at=_utc_now(),
            )
            session.add(user_msg)
            ag_sess.active_leaf_message_id = user_msg.message_id
            if ag_sess.title in {"AI 副导演会话", "新对话", ""}:
                ag_sess.title = content.strip()[:36]
            session.add(ag_sess)
            await session.commit()

            yield {
                "event": "turn_started",
                "data": {
                    "session_id": ag_sess.session_id,
                    "mode": ag_sess.mode,
                    "user_message": message_row_to_dto(user_msg),
                },
            }

            # Load full tree branch & compact context if needed
            all_msgs = list(
                (
                    await session.execute(
                        select(AgentMessageRow)
                        .where(AgentMessageRow.session_id == ag_sess.session_id)
                        .order_by(AgentMessageRow.created_at.asc())
                    )
                ).scalars().all()
            )
            branch = build_branch_messages(all_msgs, user_msg.message_id)
            summary_txt, recent_branch = compact_context_if_needed(ag_sess, branch)

            # Snapshot canvas nodes lightly for context & heuristic planner
            canvas_nodes_meta: list[dict[str, Any]] = []
            if ag_sess.episode_id:
                ep_row = await session.get(EpisodeRow, ag_sess.episode_id)
                if ep_row and ep_row.canvas_graph_json:
                    cg = CanvasGraph.model_validate(ep_row.canvas_graph_json)
                    canvas_nodes_meta = [
                        {
                            "id": n.id,
                            "type": n.type.value,
                            "parent_id": n.parent_id,
                            "locked": bool(n.locked),
                        }
                        for n in cg.nodes
                    ]

            # Light/heavy model routing
            chosen_llm = await select_llm_plugin_id(session, tier="heavy", requested=llm_plugin_id)
            yield {
                "event": "thinking",
                "data": {
                    "model_plugin_id": chosen_llm or "builtin-director",
                    "mode": ag_sess.mode,
                    "selected_count": len(sel_ids),
                    "compacted": bool(summary_txt),
                },
            }

            # Call real LLM plugin if available (non-mock); otherwise use deterministic director planner
            planned_calls: list[dict[str, Any]] = []
            llm_reply = ""
            if chosen_llm and chosen_llm != "mock-llm":
                try:
                    sys_prompt = _build_system_prompt(ag_sess.mode, summary_txt)
                    ctx_note = f"\n[当前画布框选节点ID: {sel_ids}]" if sel_ids else ""
                    msgs_payload = [{"role": "system", "content": sys_prompt}]
                    for bm in recent_branch[-6:]:
                        if bm.role in {"user", "assistant"}:
                            msgs_payload.append({"role": bm.role, "content": bm.content[:800]})
                    msgs_payload[-1]["content"] = msgs_payload[-1]["content"] + ctx_note
                    _, llm_res = await app_state.plugin_registry.invoke(
                        session=session,
                        capability=PluginCapability.LLM,
                        payload={
                            "messages": msgs_payload,
                            "temperature": 0.2,
                            "response_schema": {"type": "object"},
                            "params": {"max_tokens": 2048},
                        },
                        plugin_id=chosen_llm,
                        project_id=ag_sess.project_id,
                        user_id=user.user_id if user else None,
                    )
                    parsed = _extract_json_obj(llm_res.get("parsed_json") or llm_res.get("content"))
                    if parsed and isinstance(parsed.get("tool_calls"), list):
                        planned_calls = [
                            tc for tc in parsed["tool_calls"]
                            if isinstance(tc, dict) and tc.get("name")
                        ]
                        llm_reply = str(parsed.get("reply") or "").strip()
                except Exception:
                    planned_calls = []

            if not planned_calls:
                planned_calls, llm_reply = _build_heuristic_actions(
                    content,
                    mode=ag_sess.mode,
                    selected_node_ids=sel_ids,
                    canvas_nodes=canvas_nodes_meta,
                )
            else:
                # Guarantee actionable PlanCard in plan mode and concrete tool execution in execute mode
                # when a real LLM stops after only calling read-only inspection tools.
                h_calls, _ = _build_heuristic_actions(
                    content,
                    mode=ag_sess.mode,
                    selected_node_ids=sel_ids,
                    canvas_nodes=canvas_nodes_meta,
                )
                existing_names = {str(c.get("name") or "") for c in planned_calls}
                if ag_sess.mode == "plan" and "propose_director_plan" not in existing_names:
                    for hc in h_calls:
                        if hc.get("name") == "propose_director_plan":
                            planned_calls.append(hc)
                elif ag_sess.mode == "execute":
                    write_tools = {
                        "patch_script_scenes",
                        "patch_canvas_nodes",
                        "run_audio_synthesis",
                        "sync_canvas_to_timeline",
                        "trigger_review_or_export",
                    }
                    if not (existing_names & write_tools):
                        for hc in h_calls:
                            if hc.get("name") in write_tools:
                                planned_calls.append(hc)

            # Execute planned tool calls sequentially with stop/steer & approval gates
            executed_results: list[tuple[str, dict[str, Any]]] = []
            pending_approvals: list[dict[str, Any]] = []
            all_changed_ids: list[str] = []
            last_undo_snapshot: str | None = None
            plan_card_payload: dict[str, Any] | None = None
            active_jobs: list[dict[str, Any]] = []
            stopped_early = False

            for tc in planned_calls[:6]:
                if await controller.should_stop(agent_session_id):
                    stopped_early = True
                    break
                steers = await controller.pop_steers(agent_session_id)
                if steers:
                    yield {"event": "steer_applied", "data": {"messages": steers}}

                t_name = str(tc.get("name") or "")
                t_args = dict(tc.get("arguments") or {})

                # Check approval guard (paid batch, timeline overwrite, review stage, delivery pack)
                must_approve, ap_title, ap_summary, ap_cost = await evaluate_approval_requirement(
                    session,
                    tool_name=t_name,
                    arguments=t_args,
                    episode_id=ag_sess.episode_id,
                    selected_node_ids=sel_ids,
                    session_mode=ag_sess.mode,
                )
                if must_approve:
                    ap_row = AgentApprovalRow(
                        approval_id=f"apr-{uuid.uuid4().hex[:10]}",
                        session_id=ag_sess.session_id,
                        tool_name=t_name,
                        title=ap_title,
                        summary=ap_summary,
                        arguments_json=t_args,
                        estimated_cost_json=ap_cost,
                        status="pending",
                        requested_by=uid,
                        created_at=_utc_now(),
                    )
                    session.add(ap_row)
                    await session.flush()
                    ap_dto = approval_row_to_dto(ap_row)
                    pending_approvals.append(ap_dto)
                    yield {"event": "approval_required", "data": ap_dto}
                    continue

                # Plan mode hard guard against accidental write tool execution
                if ag_sess.mode == "plan" and t_name in {
                    "patch_script_scenes",
                    "patch_canvas_nodes",
                    "run_audio_synthesis",
                    "sync_canvas_to_timeline",
                    "trigger_review_or_export",
                }:
                    continue

                yield {"event": "tool_start", "data": {"name": t_name, "arguments": t_args}}
                try:
                    t_res = await execute_tool(
                        t_name,
                        t_args,
                        session=session,
                        app_state=app_state,
                        user=user,
                        project_id=ag_sess.project_id,
                        episode_id=ag_sess.episode_id,
                        selected_node_ids=sel_ids,
                    )
                except Exception as exc:
                    t_res = {"ok": False, "error": str(exc)}

                executed_results.append((t_name, t_res))
                yield {"event": "tool_result", "data": {"name": t_name, "result": t_res}}

                if t_res.get("card_type") == "plan_card":
                    plan_card_payload = t_res
                if t_res.get("undo_snapshot_id"):
                    last_undo_snapshot = str(t_res["undo_snapshot_id"])
                if t_res.get("changed_node_ids"):
                    changed = [str(x) for x in t_res["changed_node_ids"]]
                    all_changed_ids.extend(changed)
                    yield {
                        "event": "canvas_patch",
                        "data": {
                            "changed_node_ids": list(dict.fromkeys(changed)),
                            "skipped_locked": list(t_res.get("skipped_locked") or []),
                            "undo_snapshot_id": last_undo_snapshot,
                        },
                    }
                if t_res.get("async") and t_res.get("job_id"):
                    jinfo = {"job_id": t_res["job_id"], "status": t_res.get("status", "queued"), "summary": t_res.get("summary", "")}
                    active_jobs.append(jinfo)
                    yield {"event": "job_started", "data": jinfo}

            final_text = llm_reply or _format_tool_reply(executed_results, pending_approvals)
            if stopped_early:
                final_text = (final_text + "\n（已按你的指令中止后续步骤）").strip()

            assistant_msg = AgentMessageRow(
                message_id=f"amsg-{uuid.uuid4().hex[:10]}",
                session_id=ag_sess.session_id,
                parent_id=user_msg.message_id,
                role="assistant",
                content=final_text,
                selected_node_ids_json=sel_ids,
                tool_calls_json=[
                    {"name": name, "ok": bool(res.get("ok", True)), "summary": res.get("summary")}
                    for name, res in executed_results
                ],
                tool_result_json={
                    "plan_card": plan_card_payload,
                    "jobs": active_jobs,
                    "approval_ids": [a["approval_id"] for a in pending_approvals],
                    "results": [{"name": n, "result": r} for n, r in executed_results],
                },
                undo_snapshot_id=last_undo_snapshot,
                changed_node_ids_json=list(dict.fromkeys(all_changed_ids)),
                model_plugin_id=chosen_llm or "builtin-director",
                token_estimate=estimate_tokens(final_text),
                created_at=_utc_now(),
            )
            session.add(assistant_msg)
            await session.flush()

            # Backfill message_id on newly created approvals
            for ap_dto in pending_approvals:
                ap_row = await session.get(AgentApprovalRow, ap_dto["approval_id"])
                if ap_row is not None:
                    ap_row.message_id = assistant_msg.message_id
                    session.add(ap_row)

            ag_sess.active_leaf_message_id = assistant_msg.message_id
            ag_sess.status = "awaiting_approval" if pending_approvals else "idle"
            ag_sess.updated_at = _utc_now()
            session.add(ag_sess)
            await session.commit()

            msg_dto = message_row_to_dto(assistant_msg)
            yield {"event": "assistant_message", "data": msg_dto}
            yield {
                "event": "done",
                "data": {
                    "session": session_row_to_dto(ag_sess),
                    "changed_node_ids": list(dict.fromkeys(all_changed_ids)),
                    "approvals": pending_approvals,
                    "active_jobs": active_jobs,
                },
            }
    finally:
        await controller.finish(agent_session_id)


async def execute_approval_decision(
    *,
    session: AsyncSession,
    app_state: Any,
    approval_id: str,
    decision: str,
    decision_note: str | None,
    user: AuthenticatedUser | None,
) -> dict[str, Any]:
    """Approve or reject a paused tool execution card and persist resulting message/job."""
    ap = await session.get(AgentApprovalRow, approval_id)
    if ap is None:
        raise KeyError(f"Approval '{approval_id}' not found")
    ag_sess = await session.get(AgentSessionRow, ap.session_id)
    if ag_sess is None:
        raise KeyError(f"Session '{ap.session_id}' not found")
    if ap.status != "pending":
        return {"approval": approval_row_to_dto(ap), "session": session_row_to_dto(ag_sess), "already_decided": True}

    ap.decided_by = user.user_id if user else "usr-admin-seed"
    ap.decision_note = (decision_note or "").strip() or None
    ap.decided_at = _utc_now()

    if decision != "approve":
        ap.status = "rejected"
        session.add(ap)
        rej_msg = AgentMessageRow(
            message_id=f"amsg-{uuid.uuid4().hex[:10]}",
            session_id=ag_sess.session_id,
            parent_id=ag_sess.active_leaf_message_id,
            role="assistant",
            content=f"已取消执行「{ap.title}」。" + (f"备注：{ap.decision_note}" if ap.decision_note else ""),
            tool_calls_json=[],
            changed_node_ids_json=[],
            created_at=_utc_now(),
        )
        session.add(rej_msg)
        ag_sess.active_leaf_message_id = rej_msg.message_id
        ag_sess.status = "idle"
        ag_sess.updated_at = _utc_now()
        session.add(ag_sess)
        record_audit_log(
            session,
            user=user,
            action="agent.approval.reject",
            resource_type="agent_approval",
            resource_id=ap.approval_id,
            detail={"tool_name": ap.tool_name},
        )
        await session.commit()
        return {
            "approval": approval_row_to_dto(ap),
            "session": session_row_to_dto(ag_sess),
            "message": message_row_to_dto(rej_msg),
        }

    # Approved -> execute paused tool now
    ap.status = "approved"
    session.add(ap)
    await session.flush()

    try:
        res = await execute_tool(
            ap.tool_name,
            dict(ap.arguments_json or {}),
            session=session,
            app_state=app_state,
            user=user,
            project_id=ag_sess.project_id,
            episode_id=ag_sess.episode_id,
            approved=True,
        )
        ap.status = "executed" if res.get("ok", True) else "failed"
        ap.result_json = res
    except Exception as exc:
        res = {"ok": False, "error": str(exc)}
        ap.status = "failed"
        ap.result_json = res

    session.add(ap)
    jobs = (
        [{"job_id": res["job_id"], "status": res.get("status", "queued"), "summary": res.get("summary", "")}]
        if res.get("async") and res.get("job_id")
        else []
    )
    reply_msg = AgentMessageRow(
        message_id=f"amsg-{uuid.uuid4().hex[:10]}",
        session_id=ag_sess.session_id,
        parent_id=ag_sess.active_leaf_message_id,
        role="assistant",
        content=(
            f"✅ 已确认并执行「{ap.title}」：{res.get('summary') or '已完成'}"
            if res.get("ok", True)
            else f"⚠️ 执行「{ap.title}」失败：{res.get('error') or '未知错误'}"
        ),
        tool_calls_json=[{"name": ap.tool_name, "ok": bool(res.get("ok", True)), "summary": res.get("summary")}],
        tool_result_json={"jobs": jobs, "approval_result": res},
        undo_snapshot_id=str(res["undo_snapshot_id"]) if res.get("undo_snapshot_id") else None,
        changed_node_ids_json=list(res.get("changed_node_ids") or []),
        created_at=_utc_now(),
    )
    session.add(reply_msg)
    await session.flush()

    # Check if any other pending approvals remain
    rem = (
        await session.execute(
            select(AgentApprovalRow).where(
                AgentApprovalRow.session_id == ag_sess.session_id,
                AgentApprovalRow.status == "pending",
            )
        )
    ).scalars().first()
    ag_sess.active_leaf_message_id = reply_msg.message_id
    ag_sess.status = "awaiting_approval" if rem is not None else "idle"
    ag_sess.updated_at = _utc_now()
    session.add(ag_sess)
    record_audit_log(
        session,
        user=user,
        action="agent.approval.execute",
        resource_type="agent_approval",
        resource_id=ap.approval_id,
        detail={"tool_name": ap.tool_name, "status": ap.status},
    )
    await session.commit()
    return {
        "approval": approval_row_to_dto(ap),
        "session": session_row_to_dto(ag_sess),
        "message": message_row_to_dto(reply_msg),
        "active_jobs": jobs,
    }


async def undo_agent_message_snapshot(
    session: AsyncSession,
    ag_sess: AgentSessionRow,
    message_id: str,
    user: AuthenticatedUser | None,
) -> dict[str, Any]:
    """Restore episode state from the snapshot saved immediately before an AI write turn."""
    msg = await session.get(AgentMessageRow, message_id)
    if msg is None or msg.session_id != ag_sess.session_id:
        raise KeyError(f"Message '{message_id}' not found")
    if not msg.undo_snapshot_id:
        raise ValueError("该条消息未关联可回滚快照")
    snap = await session.get(EpisodeSnapshotRow, msg.undo_snapshot_id)
    if snap is None:
        raise KeyError(f"Snapshot '{msg.undo_snapshot_id}' not found")
    ep = await session.get(EpisodeRow, snap.episode_id)
    if ep is None:
        raise KeyError(f"Episode '{snap.episode_id}' not found")

    data = dict(snap.payload_json or {})
    ep.review_stage = str(data.get("review_stage", ep.review_stage))
    ep.script_ir_json = dict(data["script_ir"]) if data.get("script_ir") is not None else None
    ep.canvas_graph_json = dict(data["canvas_graph"]) if data.get("canvas_graph") is not None else None
    ep.timeline_json = dict(data["timeline_json"]) if data.get("timeline_json") is not None else None
    ep.version = int(ep.version or 1) + 1
    ep.updated_at = _utc_now()
    session.add(ep)
    record_audit_log(
        session,
        user=user,
        action="agent.undo_snapshot",
        resource_type="episode",
        resource_id=ep.episode_id,
        detail={"snapshot_id": snap.snapshot_id, "message_id": message_id},
    )
    await session.commit()
    return {
        "ok": True,
        "episode_id": ep.episode_id,
        "restored_snapshot_id": snap.snapshot_id,
        "version": ep.version,
        "canvas_graph": ep.canvas_graph_json,
        "script_ir": ep.script_ir_json,
    }
