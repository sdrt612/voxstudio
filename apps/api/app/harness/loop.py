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
from .atomic_tools import (
    ATOMIC_TOOL_MAP,
    ATOMIC_TOOL_SPECS,
    execute_atomic_tool,
    to_openai_tool_defs,
)
from .script_validator import parse_script_offline_clean
from .workspace_mirror import mirror_episode_to_workspace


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
    wants_search = any(k in txt for k in ("找", "搜", "检索", "查", "曲库", "配乐库", "找点", "挑一首")) and any(
        k in txt for k in ("bgm", "配乐", "音乐", "音效", "sfx", "底噪")
    )
    wants_auto_layout = any(k in txt for k in ("铺开", "一键铺开", "生成全剧画布", "重排全剧画布", "生成画布"))
    wants_sync = any(k in txt for k in ("同步", "入轨", "推到时间轴", "推送时间轴", "更新到时间轴"))
    wants_qa = any(k in low for k in ("质检", "qa", "响度", "lufs", "错字检查"))
    wants_export = any(k in txt for k in ("打包", "交付包", "导出交付"))
    wants_advance = any(k in txt for k in ("初审", "复审", "终审", "定稿", "推进审核"))
    wants_synth = any(k in txt for k in ("合成", "生成音频", "生成本集", "补齐", "重新配音", "重配", "出两版", "两版", "双版", "三版", "盲听", "物化"))
    wants_script_add = any(k in txt for k in ("新增场次", "加一场", "拆分场次", "拆场"))
    wants_unlock = any(k in txt for k in ("解锁", "取消锁定"))
    wants_lock = (not wants_unlock) and any(k in txt for k in ("锁定", "锁住", "加锁"))

    emotion = _parse_emotion(txt)
    sfx_cue = _extract_sfx_cue(txt)
    fx_info = _extract_fx_preset(txt)
    takes_count = _extract_takes_count(txt)

    if wants_state and not (wants_lock or wants_unlock):
        calls.append({"name": "inspect_episode_state", "arguments": {}})
        if selected_node_ids:
            calls.append({"name": "read_canvas_selection", "arguments": {"selected_node_ids": selected_node_ids}})

    if wants_skill:
        calls.append({"name": "load_creation_skill", "arguments": {"query": txt[:24]}})

    if wants_search:
        q = _extract_search_query(txt)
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
    if wants_auto_layout:
        patch_ops.append({"op": "auto_layout"})
    if wants_lock or wants_unlock:
        sc_groups = [n for n in canvas_nodes if n["type"] == CanvasNodeType.SCENE_GROUP_NODE.value]
        idx_target = _extract_target_scene_index(txt)
        lock_target_id: str | None = None
        if idx_target is not None and 1 <= idx_target <= len(sc_groups):
            lock_target_id = sc_groups[idx_target - 1]["id"]
        elif selected_node_ids:
            lock_target_id = selected_node_ids[0]
        elif sc_groups:
            lock_target_id = sc_groups[0]["id"]
        if lock_target_id:
            patch_ops.append({"op": "set_lock", "target_node_id": lock_target_id, "locked": wants_lock})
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


MAX_REACT_STEPS = 12
READ_ONLY_TOOLS = {
    "inspect_episode_state",
    "read_canvas_selection",
    "load_creation_skill",
    "search_audio_assets",
    "read_file",
    "inspect_audio",
    "validate_script_structure",
}
WRITE_TOOLS = {
    "patch_script_scenes",
    "patch_canvas_nodes",
    "run_audio_synthesis",
    "sync_canvas_to_timeline",
    "trigger_review_or_export",
    "edit_file",
    "run_bash",
    "vox_ai",
    "apply_to_studio",
}
TOOL_CN_NAME: dict[str, str] = {
    "inspect_episode_state": "查看本集进度",
    "read_canvas_selection": "读取选中卡片",
    "load_creation_skill": "参考创作规范",
    "search_audio_assets": "检索曲库素材",
    "propose_director_plan": "整理导演方案",
    "patch_script_scenes": "更新剧本场次",
    "patch_canvas_nodes": "调整画布卡片",
    "run_audio_synthesis": "提交音频生成",
    "sync_canvas_to_timeline": "同步至时间轴",
    "trigger_review_or_export": "质检与交付",
    "read_file": "读取工作区文件",
    "edit_file": "编辑工作区文件",
    "run_bash": "沙箱音频处理",
    "vox_ai": "调用 AI 与音效库",
    "inspect_audio": "音频质检测试",
    "validate_script_structure": "校验剧本结构",
    "apply_to_studio": "原子回写工程",
    "request_approval": "请求审批确认",
}

_CN_NUM = {"一": 1, "二": 2, "两": 2, "三": 3, "四": 4, "五": 5, "六": 6, "七": 7, "八": 8, "九": 9, "十": 10}


def _is_chitchat_or_guidance(text: str) -> bool:
    txt = text.strip()
    low = txt.lower().strip("！!？?。.，,~～ ")
    if not low:
        return True
    action_verbs = (
        "修改", "压低", "加上", "配上", "挂", "搜", "查曲库", "合成", "生成",
        "同步", "质检", "铺开", "导出", "初审", "复审", "终审", "定稿", "重配",
        "盲听", "拆场", "新增场次", "删掉", "删除", "挑一首", "补齐", "物化",
        "锁定", "锁住", "加锁", "解锁",
    )
    if any(v in txt for v in action_verbs):
        return False
    pure_greetings = {"你好", "您好", "hi", "hello", "hey", "在吗", "哈喽", "早安", "午安", "晚上好", "嗨"}
    if low in pure_greetings:
        return True
    guidance_phrases = (
        "你能做什么", "你会什么", "怎么用", "接下来干嘛", "下一步", "第一步做什么",
        "帮我看看接下来做什么", "有什么功能", "新手引导", "怎么开始", "不知道干嘛",
    )
    if len(txt) <= 24 and any(p in txt for p in guidance_phrases):
        return True
    return False


def _extract_target_scene_index(text: str) -> int | None:
    m = re.search(r"第\s*(\d+)\s*场", text)
    if m:
        return int(m.group(1))
    m_cn = re.search(r"第\s*([一二两三四五六七八九十])\s*场", text)
    if m_cn:
        return _CN_NUM.get(m_cn.group(1))
    m_s = re.search(r"\b[sS](\d+)\b", text)
    if m_s:
        return int(m_s.group(1))
    return None


def _extract_search_query(text: str) -> str:
    m_q = re.search(r"(?:有没有|找一下|搜一下|查一下|查查|搜索)([^\s，。,！!？?]{2,18}?)(?:的)?(?:bgm|配乐|音乐|音效|sfx|底噪)", text, flags=re.IGNORECASE)
    if m_q and m_q.group(1).strip():
        cand = m_q.group(1).strip().removeprefix("曲库里的").removeprefix("曲库里").removeprefix("里").strip()
        if cand:
            return cand
    for kw in ("悬疑雨夜", "雨夜", "悬疑", "大提琴", "钢琴", "暴雨", "新闻", "欢快", "警笛", "钟表", "雷声", "咖啡馆", "脱口秀"):
        if kw in text:
            return kw
    sfx_cue = _extract_sfx_cue(text)
    if sfx_cue:
        return sfx_cue
    return text.strip()[:12]


def _is_compound_search_and_attach(text: str) -> bool:
    txt = text.strip()
    low = txt.lower()
    has_search = any(k in txt for k in ("找", "搜", "检索", "查", "曲库", "配乐库", "挑一首", "有没有")) and any(
        k in low for k in ("bgm", "配乐", "音乐", "音效", "sfx", "底噪")
    )
    has_attach = any(k in txt for k in ("挂到", "挂在", "配到", "加到", "放到", "给第", "贴到", "绑到"))
    return has_search and has_attach


def _episode_quick_stats(ep_row: EpisodeRow | None) -> dict[str, Any]:
    if ep_row is None:
        return {"episode_title": "", "scene_count": 0, "take_count": 0, "missing_take_count": 0, "locked_count": 0, "scene_groups": []}
    sc_groups: list[dict[str, Any]] = []
    take_count = 0
    missing_count = 0
    locked_count = 0
    if ep_row.canvas_graph_json:
        cg = CanvasGraph.model_validate(ep_row.canvas_graph_json)
        for n in cg.nodes:
            if n.locked:
                locked_count += 1
            if n.type == CanvasNodeType.SCENE_GROUP_NODE:
                sc_groups.append({"id": n.id, "title": str(n.data.get("title") or n.data.get("label") or n.id)})
            elif n.type == CanvasNodeType.TAKE_COMPARE_NODE:
                take_count += 1
                if not list(n.data.get("takes") or []):
                    missing_count += 1
    script_scene_count = 0
    if ep_row.script_ir_json:
        script_scene_count = len((ep_row.script_ir_json or {}).get("scenes") or [])
    return {
        "episode_title": ep_row.title,
        "scene_count": max(len(sc_groups), script_scene_count),
        "take_count": take_count,
        "missing_take_count": missing_count,
        "locked_count": locked_count,
        "scene_groups": sc_groups,
    }


def _build_suggested_actions(ep_stats: dict[str, Any], executed_tools: list[str], mode: str) -> list[dict[str, str]]:
    take_count = int(ep_stats.get("take_count") or 0)
    missing_count = int(ep_stats.get("missing_take_count") or 0)
    if take_count == 0:
        return [
            {"label": "一键铺开全剧画布", "prompt": "一键铺开全剧画布", "mode": "execute"},
            {"label": "查看本集剧本进度", "prompt": "帮我看看本集剧本进度和待办事项", "mode": "plan"},
        ]
    if missing_count > 0:
        actions = [
            {"label": f"生成缺失配音 ({missing_count} 处)", "prompt": "生成本集全部缺失音频", "mode": "execute"},
            {"label": "挑一首配乐挂到第 1 场", "prompt": "先帮我查一下曲库里的氛围配乐，挑一首最搭的挂到第 1 场", "mode": "execute"},
            {"label": "进入多轨剪辑台", "prompt": "增量同步画布至时间轴", "mode": "execute"},
        ]
        if "search_audio_assets" in executed_tools and "patch_canvas_nodes" in executed_tools:
            return [actions[0], actions[2]]
        return actions
    return [
        {"label": "增量同步进多轨剪辑台", "prompt": "增量同步画布至时间轴", "mode": "execute"},
        {"label": "给第 1 场加氛围音效", "prompt": "先查一下曲库里的雨声或环境音效，挑一条挂到第 1 场", "mode": "execute"},
        {"label": "运行广电响度质检", "prompt": "运行广电响度质检", "mode": "execute"},
    ]


def _summarize_observation(tool_name: str, res: dict[str, Any]) -> dict[str, Any]:
    """Preserve real IDs & compact key fields so multi-turn ReAct LLM can act accurately."""
    if not res.get("ok", True):
        return {"tool": tool_name, "ok": False, "error": str(res.get("error") or "执行失败")}
    if tool_name == "search_audio_assets":
        return {
            "tool": tool_name,
            "ok": True,
            "query": res.get("query"),
            "local_assets": [
                {
                    "media_asset_id": a.get("media_asset_id"),
                    "name": a.get("name"),
                    "kind": a.get("kind"),
                    "duration_ms": a.get("duration_ms"),
                }
                for a in (res.get("local_assets") or [])[:8]
            ],
            "plugin_hits": [
                {
                    "media_asset_id": h.get("media_asset_id") or h.get("id"),
                    "name": h.get("name") or h.get("title"),
                    "kind": h.get("kind"),
                }
                for h in (res.get("plugin_hits") or [])[:5]
            ],
        }
    if tool_name == "inspect_episode_state":
        return {
            "tool": tool_name,
            "ok": True,
            "episode_title": res.get("episode_title"),
            "scene_count": res.get("scene_count"),
            "scenes": (res.get("scenes") or [])[:12],
            "missing_take_count": res.get("missing_take_count"),
            "locked_node_count": res.get("locked_node_count"),
            "missing_take_node_ids": (res.get("missing_take_node_ids") or [])[:10],
        }
    if tool_name == "read_canvas_selection":
        return {
            "tool": tool_name,
            "ok": True,
            "nodes": (res.get("nodes") or [])[:15],
            "scene_groups": (res.get("scene_groups") or [])[:10],
        }
    if tool_name == "load_creation_skill":
        return {
            "tool": tool_name,
            "ok": True,
            "skills": [
                {"skill_id": s.get("skill_id"), "name": s.get("name"), "content_md": str(s.get("content_md") or "")[:360]}
                for s in (res.get("skills") or [])[:3]
            ],
        }
    if tool_name == "validate_script_structure":
        return {
            "tool": tool_name,
            "ok": bool(res.get("ok", True)),
            "passed": bool(res.get("passed")),
            "errors": list(res.get("errors") or []),
            "warnings": list(res.get("warnings") or []),
            "stats": dict(res.get("stats") or {}),
        }
    if tool_name == "read_file":
        return {
            "tool": tool_name,
            "ok": bool(res.get("ok", True)),
            "path": res.get("path"),
            "content": str(res.get("content") or "")[:3200],
        }
    if tool_name == "apply_to_studio":
        return {
            "tool": tool_name,
            "ok": bool(res.get("ok", False)),
            "new_revision": res.get("new_revision"),
            "errors": list(res.get("errors") or res.get("validation_errors") or []),
            "changed_node_ids": list(res.get("changed_node_ids") or [])[:20],
        }
    return {"tool": tool_name, "ok": True, "summary": res.get("summary") or "已完成"}


def _build_system_prompt(mode: str, summary_text: str | None, *, sandbox_enabled: bool = False) -> str:
    all_specs = list(TOOL_SPECS) + (list(ATOMIC_TOOL_SPECS) if sandbox_enabled else [])
    tools_desc = "\n".join(
        f"- {t.name} ({t.risk}): {t.description} 参数: {json.dumps(t.parameters_schema, ensure_ascii=False)}"
        for t in all_specs
    )
    mode_hint = (
        "当前为【Plan 仅讨论方案模式】：禁止调用任何修改/付费/覆盖工具，只能调用只读工具并通过 propose_director_plan 输出方案。"
        if mode == "plan"
        else "当前为【Execute 允许直接修改模式】：可调用局部修改工具（后端会自动跳过锁定节点并对付费/覆盖动作弹出确认卡）。"
    )
    sandbox_hint = (
        "\n【沙箱剧本拆分规范】收到拆分 `raw_input.txt` 任务时：\n"
        "1. 先调用 read_file(path='raw_input.txt') 读取原文。\n"
        "2. 用 edit_file 写入标准 script.md（`## [scene:scene-1] 场次标题` 与 `- [s1-line-1] **角色名** (emotion): 台词正文`，"
        "严禁把剧名/时长/角色表/时间戳/音效标记拆成角色或口播正文，音效写入 `<!-- sfx: ... -->`，配乐写入 `<!-- bgm: ... -->`）与 cast.yaml。\n"
        "3. 必须调用 validate_script_structure 自检；若 passed=false，逐条修正 errors 并重新自检直至 passed=true。\n"
        "4. 自检通过后调用 apply_to_studio(summary='...', changed_files=['script.md', 'cast.yaml']) 原子落库（后端会自动绑定默认音色并生成初始画布）。\n"
        if sandbox_enabled
        else ""
    )
    ctx_block = f"\n历史压缩摘要：\n{summary_text}\n" if summary_text else ""
    return (
        "你是 VoxStudio 的 AI 制作人/副导演，用温暖、简洁、创作者听得懂的中文沟通，严禁在 reply 里出现任何英文函数名或代码标识（如 inspect_episode_state、patch_canvas_nodes、validate_script_structure）。\n"
        "你可以进行多轮推理：遇到需要「先查再改」的复合指令（例如先查曲库里有没有某类 BGM/音效再挂到第 X 场，或读取 raw_input.txt 拆本），"
        "必须先在当前步调用只读工具（如 search_audio_assets、inspect_episode_state、read_file、validate_script_structure），拿到真实结果后再继续下一步。\n"
        "若要一键铺开全剧画布，调用 patch_canvas_nodes 并传入 operations=[{\"op\":\"auto_layout\"}]。\n"
        f"{mode_hint}{sandbox_hint}\n{ctx_block}"
        "可用工具：\n"
        f"{tools_desc}\n\n"
        "请严格只输出 JSON 对象：\n"
        "{\"thought\":\"简短中文思考\",\"tool_calls\":[{\"name\":\"工具名\",\"arguments\":{}}],\"reply\":\"给创作者看的自然中文回复（不含英文工具名）\"}"
    )


def _format_tool_reply(results: list[tuple[str, dict[str, Any]]], pending_approvals: list[dict[str, Any]]) -> str:
    lines: list[str] = []
    for name, res in results:
        cn_name = TOOL_CN_NAME.get(name, "操作")
        if not res.get("ok", True):
            lines.append(f"⚠️ {cn_name}：{res.get('error') or '执行失败'}")
            continue
        if name == "inspect_episode_state":
            lines.append(
                f"当前剧集「{res.get('episode_title')}」共有 {res.get('scene_count')} 场、{res.get('canvas_take_count')} 张对白卡，"
                f"缺音 {res.get('missing_take_count')} 处，已锁定保护 {res.get('locked_node_count')} 张卡片。"
            )
        elif name == "read_canvas_selection":
            locked_cnt = sum(1 for n in res.get("nodes", []) if n.get("locked"))
            lines.append(
                f"已读取你选中的 {res.get('selected_count')} 张卡片"
                + (f"（其中 {locked_cnt} 张已加锁保护）" if locked_cnt else "")
                + "。"
            )
        elif name == "load_creation_skill":
            names = [s.get("name") for s in res.get("skills", [])]
            lines.append(
                f"已参考创作规范：{'、'.join(names)}" if names else "未匹配到特定规范，将按通用广电标准处理。"
            )
        elif name == "search_audio_assets":
            loc = list(res.get("local_assets") or [])
            plg = list(res.get("plugin_hits") or [])
            if loc:
                sample = "、".join(str(x.get("name") or "未命名") for x in loc[:3])
                lines.append(f"在曲库里搜到 {len(loc)} 条相关素材：{sample}。")
            elif plg:
                sample = "、".join(str(x.get("name") or x.get("title") or "未命名") for x in plg[:3])
                lines.append(f"在扩展曲库里搜到 {len(plg)} 条候选：{sample}。")
            else:
                lines.append(f"暂时没找到「{res.get('query')}」相关的本地素材，可以先用描述词生成或上传音频。")
        elif name == "propose_director_plan":
            lines.append(f"我整理了一套方案：**{res.get('title')}**（共 {len(res.get('steps') or [])} 步），确认后可一键执行。")
        elif name == "validate_script_structure":
            if res.get("passed"):
                st = res.get("stats") or {}
                lines.append(f"剧本结构自检通过（共 {st.get('scene_count', 0)} 场、{st.get('line_count', 0)} 句、{st.get('speaker_count', 0)} 位角色）。")
            else:
                errs = "；".join(str(e) for e in (res.get("errors") or [])[:3])
                lines.append(f"⚠️ 剧本结构自检未通过：{errs}")
        elif name == "apply_to_studio":
            if res.get("ok"):
                lines.append(f"已将审核通过的改动原子落库（工程版本 v{res.get('new_revision')}）。")
            else:
                errs = "；".join(str(e) for e in (res.get("errors") or res.get("validation_errors") or [])[:3])
                lines.append(f"⚠️ 工程落库被拦截：{errs}")
        elif name in WRITE_TOOLS:
            if res.get("summary"):
                lines.append(f"{res['summary']}")
    for ap in pending_approvals:
        lines.append(f"需要你确认后再继续：**{ap['title']}** — {ap['summary']}")
    return "\n".join(lines) or "已完成处理。"


async def run_agent_turn(
    *,
    app_state: Any,
    agent_session_id: str,
    user: AuthenticatedUser | None,
    content: str,
    parent_id: str | None = None,
    selected_node_ids: list[str] | None = None,
    selected_clip_ids: list[str] | None = None,
    playhead_ms: int | None = None,
    active_route: str | None = None,
    attached_asset_ids: list[str] | None = None,
    mode_override: str | None = None,
    llm_plugin_id: str | None = None,
) -> AsyncIterator[dict[str, Any]]:
    """Run one Agent Harness turn and yield structured SSE event dicts."""
    controller: AgentRunController = app_state.agent_run_controller
    sel_ids = [str(x) for x in (selected_node_ids or []) if str(x).strip()]
    sel_clip_ids = [str(x) for x in (selected_clip_ids or []) if str(x).strip()]
    attached_ids = [str(x) for x in (attached_asset_ids or []) if str(x).strip()]
    uid = user.user_id if user else "usr-admin-seed"
    sandbox_enabled = bool(getattr(app_state.settings, "sandbox_enabled", False))
    max_steps = int(getattr(app_state.settings, "agent_max_react_steps", MAX_REACT_STEPS) or MAX_REACT_STEPS)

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

            # Snapshot canvas nodes lightly for context, quick progress & heuristic planner
            ep_row = await session.get(EpisodeRow, ag_sess.episode_id) if ag_sess.episode_id else None
            ep_stats = _episode_quick_stats(ep_row)
            canvas_nodes_meta: list[dict[str, Any]] = []
            if ep_row and ep_row.canvas_graph_json:
                cg = CanvasGraph.model_validate(ep_row.canvas_graph_json)
                canvas_nodes_meta = [
                    {
                        "id": n.id,
                        "type": n.type.value,
                        "parent_id": n.parent_id,
                        "locked": bool(n.locked),
                        "title": str(n.data.get("title") or n.data.get("label") or ""),
                    }
                    for n in cg.nodes
                ]

            # Chitchat / greeting / guidance fast path: zero tools, warm human reply + next-step buttons
            if _is_chitchat_or_guidance(content):
                suggested = _build_suggested_actions(ep_stats, [], ag_sess.mode)
                sc_cnt = ep_stats["scene_count"]
                tk_cnt = ep_stats["take_count"]
                miss_cnt = ep_stats["missing_take_count"]
                if tk_cnt == 0:
                    prog_line = f"当前剧集「{ep_stats['episode_title']}」还没有铺开画布卡片。" if ep_stats["episode_title"] else "当前还没有打开具体剧集。"
                    next_hint = "我可以先帮你一键铺开全剧画布，或者一起聊聊本集的创作思路。"
                elif miss_cnt > 0:
                    prog_line = f"当前「{ep_stats['episode_title']}」已排好 {sc_cnt} 个场次、{tk_cnt} 张对白卡，其中 {miss_cnt} 处还没生成配音。"
                    next_hint = "你可以直接点下方按钮生成缺失配音、先找一首配乐挂到场次，也可以选中某张卡片让我改语气或加音效。"
                else:
                    prog_line = f"当前「{ep_stats['episode_title']}」的 {sc_cnt} 个场次配音已全部就绪！"
                    next_hint = "你可以直接同步进多轨剪辑台精剪，或者选中场次继续补充氛围音效与空间混响。"
                greeting_text = f"你好！我是你的 AI 副导演。\n{prog_line}{next_hint}"

                assistant_msg = AgentMessageRow(
                    message_id=f"amsg-{uuid.uuid4().hex[:10]}",
                    session_id=ag_sess.session_id,
                    parent_id=user_msg.message_id,
                    role="assistant",
                    content=greeting_text,
                    selected_node_ids_json=sel_ids,
                    tool_calls_json=[],
                    tool_result_json={"suggested_actions": suggested},
                    undo_snapshot_id=None,
                    changed_node_ids_json=[],
                    model_plugin_id="builtin-director",
                    token_estimate=estimate_tokens(greeting_text),
                    created_at=_utc_now(),
                )
                session.add(assistant_msg)
                ag_sess.active_leaf_message_id = assistant_msg.message_id
                ag_sess.status = "idle"
                ag_sess.updated_at = _utc_now()
                session.add(ag_sess)
                await session.commit()

                yield {"event": "assistant_message", "data": message_row_to_dto(assistant_msg)}
                yield {
                    "event": "done",
                    "data": {
                        "session": session_row_to_dto(ag_sess),
                        "changed_node_ids": [],
                        "approvals": [],
                        "active_jobs": [],
                    },
                }
                return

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

            executed_results: list[tuple[str, dict[str, Any]]] = []
            pending_approvals: list[dict[str, Any]] = []
            all_changed_ids: list[str] = []
            audio_outputs: list[dict[str, Any]] = []
            sandbox_runs: list[dict[str, Any]] = []
            last_undo_snapshot: str | None = None
            plan_card_payload: dict[str, Any] | None = None
            active_jobs: list[dict[str, Any]] = []
            stopped_early = False
            llm_reply = ""
            seen_call_keys: set[str] = set()

            if sandbox_enabled and ag_sess.episode_id and hasattr(app_state, "sandbox_manager"):
                try:
                    await mirror_episode_to_workspace(session, app_state, uid, ag_sess.episode_id)
                except Exception:
                    pass

            async def _run_single_tool(t_name: str, t_args: dict[str, Any]) -> tuple[bool, dict[str, Any] | None]:
                nonlocal last_undo_snapshot, plan_card_payload
                if t_name in ATOMIC_TOOL_MAP:
                    if t_name == "request_approval":
                        ap_row = AgentApprovalRow(
                            approval_id=f"apr-{uuid.uuid4().hex[:10]}",
                            session_id=ag_sess.session_id,
                            tool_name=str(t_args.get("tool_name") or "vox_ai"),
                            title=str(t_args.get("title") or "请确认执行"),
                            summary=str(t_args.get("summary") or ""),
                            arguments_json=dict(t_args.get("arguments") or {}),
                            estimated_cost_json=dict(t_args.get("estimated_cost") or {}),
                            status="pending",
                            requested_by=uid,
                            created_at=_utc_now(),
                        )
                        session.add(ap_row)
                        await session.flush()
                        ap_dto = approval_row_to_dto(ap_row)
                        pending_approvals.append(ap_dto)
                        return True, ap_dto
                    if ag_sess.mode == "plan" and t_name in {"edit_file", "run_bash", "vox_ai", "apply_to_studio"}:
                        if not (t_name == "vox_ai" and str(t_args.get("action") or "") == "sfx_search"):
                            return False, None
                    return False, {"__run__": True}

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
                    return True, ap_dto

                if ag_sess.mode == "plan" and t_name in WRITE_TOOLS:
                    return False, None

                return False, {"__run__": True}

            async def _exec_and_record(t_name: str, t_args: dict[str, Any]) -> dict[str, Any]:
                nonlocal last_undo_snapshot, plan_card_payload
                try:
                    if t_name in ATOMIC_TOOL_MAP and sandbox_enabled:
                        t_res = await execute_atomic_tool(
                            t_name,
                            t_args,
                            session=session,
                            app_state=app_state,
                            user=user,
                            session_id=ag_sess.session_id,
                            episode_id=ag_sess.episode_id,
                        )
                    else:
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
                if t_res.get("card_type") == "plan_card":
                    plan_card_payload = t_res
                if t_res.get("undo_snapshot_id") or t_res.get("snapshot_id"):
                    last_undo_snapshot = str(t_res.get("undo_snapshot_id") or t_res.get("snapshot_id"))
                if t_res.get("changed_node_ids"):
                    changed = [str(x) for x in t_res["changed_node_ids"]]
                    all_changed_ids.extend(changed)
                if t_res.get("media_asset_id") and t_res.get("preview_url"):
                    audio_outputs.append({
                        "media_asset_id": t_res["media_asset_id"],
                        "preview_url": t_res["preview_url"],
                        "duration_ms": int(t_res.get("duration_ms") or 0),
                        "output_path": t_res.get("output_path"),
                        "label": str(t_args.get("params", {}).get("text") if isinstance(t_args.get("params"), dict) else "")[:24] or "AI 生成音频",
                    })
                if t_res.get("run_id"):
                    sandbox_runs.append({
                        "run_id": t_res["run_id"],
                        "background": bool(t_res.get("background")),
                        "status": t_res.get("status") or ("succeeded" if t_res.get("ok") else "failed"),
                        "command": str(t_args.get("command") or "")[:120],
                    })
                if t_res.get("async") and t_res.get("job_id"):
                    active_jobs.append(
                        {"job_id": t_res["job_id"], "status": t_res.get("status", "queued"), "summary": t_res.get("summary", "")}
                    )
                return t_res

            # 1) Multi-step ReAct loop with real LLM (supports native tool_calls + JSON fallback)
            used_llm_react = False
            if chosen_llm and chosen_llm != "mock-llm":
                sys_prompt = _build_system_prompt(ag_sess.mode, summary_txt, sandbox_enabled=sandbox_enabled)
                scene_desc = ", ".join(
                    f"S{i + 1}={g['id']}({g['title']})" for i, g in enumerate(ep_stats.get("scene_groups") or [])
                )
                ctx_parts: list[str] = []
                if active_route:
                    ctx_parts.append(f"当前页面: {active_route}")
                if sel_ids:
                    ctx_parts.append(f"当前画布框选节点ID: {sel_ids}")
                if sel_clip_ids:
                    ctx_parts.append(f"当前时间轴选中片段ID: {sel_clip_ids}")
                if playhead_ms is not None:
                    ctx_parts.append(f"当前播放头位置: {playhead_ms}ms")
                if attached_ids:
                    ctx_parts.append(f"用户拖入附件素材ID: {attached_ids}")
                if scene_desc:
                    ctx_parts.append(f"场次列表: {scene_desc}")
                ctx_note = f"\n[{'；'.join(ctx_parts)}]" if ctx_parts else ""
                react_messages: list[dict[str, Any]] = [{"role": "system", "content": sys_prompt}]
                for bm in recent_branch[-6:]:
                    if bm.role in {"user", "assistant"}:
                        react_messages.append({"role": bm.role, "content": bm.content[:800]})
                react_messages[-1]["content"] = react_messages[-1]["content"] + ctx_note

                available_specs = list(TOOL_SPECS) + (list(ATOMIC_TOOL_SPECS) if sandbox_enabled else [])
                openai_tools = to_openai_tool_defs(available_specs)

                for _step in range(max_steps):
                    if await controller.should_stop(agent_session_id):
                        stopped_early = True
                        break
                    steers = await controller.pop_steers(agent_session_id)
                    if steers:
                        yield {"event": "steer_applied", "data": {"messages": steers}}
                        react_messages.append({"role": "user", "content": f"[导演中途补充指令] {'；'.join(steers)}"})

                    try:
                        _, llm_res = await app_state.plugin_registry.invoke(
                            session=session,
                            capability=PluginCapability.LLM,
                            payload={
                                "messages": react_messages,
                                "temperature": 0.2,
                                "tools": openai_tools,
                                "response_schema": {"type": "object"},
                                "params": {"max_tokens": 2048},
                            },
                            plugin_id=chosen_llm,
                            project_id=ag_sess.project_id,
                            user_id=user.user_id if user else None,
                        )
                        native_tcs = [
                            tc for tc in (llm_res.get("tool_calls") or [])
                            if isinstance(tc, dict) and tc.get("name")
                        ]
                        if native_tcs:
                            parsed = {
                                "thought": "",
                                "tool_calls": native_tcs,
                                "reply": str(llm_res.get("content") or "").strip(),
                            }
                        else:
                            parsed = _extract_json_obj(llm_res.get("parsed_json") or llm_res.get("content"))
                    except Exception:
                        break

                    if not parsed:
                        break
                    used_llm_react = True
                    step_calls = [
                        tc for tc in (parsed.get("tool_calls") or [])
                        if isinstance(tc, dict) and tc.get("name")
                    ]
                    reply_cand = str(parsed.get("reply") or "").strip()
                    if not step_calls:
                        llm_reply = reply_cand
                        break

                    fresh_calls: list[dict[str, Any]] = []
                    for tc in step_calls[:6]:
                        t_name = str(tc.get("name") or "")
                        t_args = dict(tc.get("arguments") or {})
                        ck = f"{t_name}:{json.dumps(t_args, sort_keys=True, ensure_ascii=False)}"
                        if ck in seen_call_keys:
                            continue
                        seen_call_keys.add(ck)
                        fresh_calls.append({"name": t_name, "arguments": t_args})
                    if not fresh_calls:
                        if reply_cand:
                            llm_reply = reply_cand
                        break

                    step_obs: list[dict[str, Any]] = []
                    ran_write_or_plan = False
                    paused_for_approval = False

                    for tc in fresh_calls:
                        if await controller.should_stop(agent_session_id):
                            stopped_early = True
                            break
                        t_name = tc["name"]
                        t_args = tc["arguments"]
                        need_ap, ap_payload = await _run_single_tool(t_name, t_args)
                        if need_ap and ap_payload is not None:
                            paused_for_approval = True
                            yield {"event": "approval_required", "data": ap_payload}
                            continue
                        if ap_payload is None:
                            continue

                        yield {"event": "tool_start", "data": {"name": t_name, "arguments": t_args}}
                        t_res = await _exec_and_record(t_name, t_args)
                        yield {"event": "tool_result", "data": {"name": t_name, "result": t_res}}
                        if t_name == "vox_ai" and t_res.get("requires_approval") and t_res.get("approval_id"):
                            ap_row = await session.get(AgentApprovalRow, t_res["approval_id"])
                            if ap_row is not None:
                                ap_dto = approval_row_to_dto(ap_row)
                                pending_approvals.append(ap_dto)
                                paused_for_approval = True
                                yield {"event": "approval_required", "data": ap_dto}
                        if t_res.get("media_asset_id") and t_res.get("preview_url"):
                            yield {"event": "audio_output_ready", "data": audio_outputs[-1]}
                        if t_name == "run_bash" and t_res.get("run_id"):
                            yield {"event": "sandbox_log", "data": sandbox_runs[-1]}
                        if t_name == "apply_to_studio" and t_res.get("ok"):
                            yield {
                                "event": "workspace_updated",
                                "data": {
                                    "changed_node_ids": list(t_res.get("changed_node_ids") or []),
                                    "changed_clip_ids": list(t_res.get("changed_clip_ids") or []),
                                    "workspace_revision": t_res.get("new_revision"),
                                    "plan_md": t_res.get("plan_md"),
                                },
                            }
                        if t_res.get("changed_node_ids"):
                            yield {
                                "event": "canvas_patch",
                                "data": {
                                    "changed_node_ids": list(dict.fromkeys(str(x) for x in t_res["changed_node_ids"])),
                                    "skipped_locked": list(t_res.get("skipped_locked") or []),
                                    "undo_snapshot_id": last_undo_snapshot,
                                },
                            }
                        if t_res.get("async") and t_res.get("job_id"):
                            yield {
                                "event": "job_started",
                                "data": {"job_id": t_res["job_id"], "status": t_res.get("status", "queued"), "summary": t_res.get("summary", "")},
                            }
                        step_obs.append(_summarize_observation(t_name, t_res))
                        # Sandbox workspace tools (edit_file/run_bash/vox_ai/validate_script_structure)
                        # MUST feed observations back so the Agent can self-check and call apply_to_studio!
                        if (
                            t_name == "propose_director_plan"
                            or (t_name == "apply_to_studio" and bool(t_res.get("ok")))
                            or (
                                t_name in WRITE_TOOLS
                                and t_name not in {"edit_file", "run_bash", "vox_ai", "apply_to_studio"}
                            )
                        ):
                            ran_write_or_plan = True

                    if stopped_early or paused_for_approval:
                        if reply_cand:
                            llm_reply = reply_cand
                        break

                    if step_obs and not ran_write_or_plan:
                        react_messages.append(
                            {
                                "role": "assistant",
                                "content": json.dumps(
                                    {"thought": parsed.get("thought") or "", "tool_calls": fresh_calls, "reply": ""},
                                    ensure_ascii=False,
                                ),
                            }
                        )
                        react_messages.append(
                            {
                                "role": "user",
                                "content": "[工具观测结果]\n" + json.dumps(step_obs, ensure_ascii=False)[:4000]
                                + "\n请基于上述真实返回结果决定下一步：若刚写完 script.md/cast.yaml，请立即调用 validate_script_structure 自检；若自检通过请调用 apply_to_studio 落库；若自检或落库报错请修正后重试；全部完成后给出自然中文答复（不要输出 tool_calls）。",
                            }
                        )
                        continue

                    if reply_cand:
                        llm_reply = reply_cand
                    break

            # 2) Deterministic Multi-Step Fallback (offline mock-llm or LLM failed before any tool ran)
            if not executed_results and not pending_approvals and not (used_llm_react and llm_reply):
                if (
                    sandbox_enabled
                    and ag_sess.episode_id
                    and ag_sess.mode == "execute"
                    and ("raw_input.txt" in content or ("拆本" in content and "validate_script_structure" in content))
                ):
                    import yaml as _yaml

                    r_res = await _exec_and_record("read_file", {"path": "raw_input.txt"})
                    yield {"event": "tool_start", "data": {"name": "read_file", "arguments": {"path": "raw_input.txt"}}}
                    yield {"event": "tool_result", "data": {"name": "read_file", "result": r_res}}
                    ep_dir = app_state.sandbox_manager.episode_workspace_dir(uid, ag_sess.episode_id)
                    raw_file = ep_dir / "raw_input.txt"
                    raw_txt = raw_file.read_text(encoding="utf-8", errors="replace") if raw_file.exists() else ""
                    clean_scenes = parse_script_offline_clean(raw_txt)
                    if clean_scenes:
                        md_lines = [f"# 剧本 · {ag_sess.episode_id}", ""]
                        speakers_ordered: list[str] = []
                        for sc in clean_scenes:
                            md_lines.append(f"## [scene:{sc['scene_id']}] {sc['title']}")
                            for ln in sc["lines"]:
                                sp = str(ln["speaker"])
                                if sp not in speakers_ordered:
                                    speakers_ordered.append(sp)
                                md_lines.append(f"- [{ln['line_id']}] **{sp}** ({ln['emotion_tag']}): {ln['text']}")
                                if ln.get("sfx_hints"):
                                    md_lines.append(f"  <!-- sfx: {', '.join(ln['sfx_hints'])} -->")
                                if ln.get("bgm_mood"):
                                    md_lines.append(f"  <!-- bgm: {ln['bgm_mood']} -->")
                            md_lines.append("")
                        cast_data = [{"name": sp} for sp in speakers_ordered]
                        e1 = await _exec_and_record("edit_file", {"path": "script.md", "create_content": "\n".join(md_lines)})
                        e2 = await _exec_and_record("edit_file", {"path": "cast.yaml", "create_content": _yaml.safe_dump(cast_data, allow_unicode=True, sort_keys=False)})
                        yield {"event": "tool_result", "data": {"name": "edit_file", "result": e1}}
                        yield {"event": "tool_result", "data": {"name": "edit_file", "result": e2}}
                        yield {"event": "tool_start", "data": {"name": "validate_script_structure", "arguments": {"episode_id": ag_sess.episode_id}}}
                        v_res = await _exec_and_record("validate_script_structure", {"episode_id": ag_sess.episode_id})
                        yield {"event": "tool_result", "data": {"name": "validate_script_structure", "result": v_res}}
                        if v_res.get("passed"):
                            ap_args = {"summary": "AI 拆本完成（已通过结构自检）", "changed_files": ["script.md", "cast.yaml"]}
                            yield {"event": "tool_start", "data": {"name": "apply_to_studio", "arguments": ap_args}}
                            ap_res = await _exec_and_record("apply_to_studio", ap_args)
                            yield {"event": "tool_result", "data": {"name": "apply_to_studio", "result": ap_res}}
                            if ap_res.get("ok"):
                                yield {
                                    "event": "workspace_updated",
                                    "data": {
                                        "changed_node_ids": list(ap_res.get("changed_node_ids") or []),
                                        "changed_clip_ids": list(ap_res.get("changed_clip_ids") or []),
                                        "workspace_revision": ap_res.get("new_revision"),
                                        "plan_md": ap_res.get("plan_md"),
                                    },
                                }
                                llm_reply = f"已完成分场拆本并通过结构自检：共 {len(clean_scenes)} 场、{len(speakers_ordered)} 位角色（{'、'.join(speakers_ordered)}），已落库并完成默认音色绑定与初始画布生成。"
                            else:
                                llm_reply = f"拆本落库被拦截：{'; '.join(str(x) for x in (ap_res.get('errors') or ap_res.get('validation_errors') or []))}"
                        else:
                            llm_reply = f"拆本自检未通过，需要进一步修正：{'; '.join(str(x) for x in (v_res.get('errors') or []))}"
                elif _is_compound_search_and_attach(content):
                    q = _extract_search_query(content)
                    # Step 1: Search assets for REAL media_asset_id
                    s_args = {"query": q}
                    yield {"event": "tool_start", "data": {"name": "search_audio_assets", "arguments": s_args}}
                    s_res = await _exec_and_record("search_audio_assets", s_args)
                    yield {"event": "tool_result", "data": {"name": "search_audio_assets", "result": s_res}}

                    local_assets = list(s_res.get("local_assets") or [])
                    plugin_hits = list(s_res.get("plugin_hits") or [])
                    picked = local_assets[0] if local_assets else (plugin_hits[0] if plugin_hits else None)
                    picked_id = (picked or {}).get("media_asset_id") or (picked or {}).get("id")
                    picked_name = str((picked or {}).get("name") or (picked or {}).get("title") or q)
                    is_bgm = any(k in content.lower() for k in ("bgm", "配乐", "音乐"))

                    scene_groups = [
                        n for n in canvas_nodes_meta if n["type"] == CanvasNodeType.SCENE_GROUP_NODE.value
                    ]
                    target_idx = _extract_target_scene_index(content)
                    target_group = (
                        scene_groups[target_idx - 1]
                        if (target_idx is not None and 1 <= target_idx <= len(scene_groups))
                        else (scene_groups[0] if scene_groups else None)
                    )
                    target_node_id = (
                        target_group["id"]
                        if target_group
                        else (sel_ids[0] if sel_ids else None)
                    )
                    if ag_sess.mode == "plan":
                        plan_args = {
                            "title": f"将「{picked_name}」挂到{'第 ' + str(target_idx) + ' 场' if target_idx else '目标场次'}",
                            "summary": (
                                f"已在曲库找到匹配素材「{picked_name}」，切换到执行模式后即可自动挂载。"
                                if picked
                                else f"曲库暂未检索到「{q}」的现成音频，建议先上传或生成后再挂载。"
                            ),
                            "steps": [
                                {"label": f"检索「{q}」素材", "detail": f"命中 {len(local_assets) + len(plugin_hits)} 条候选", "tool": "search_audio_assets"},
                                {"label": f"挂载{'配乐' if is_bgm else '音效'}「{picked_name}」", "detail": "直接写入对应场次画布，不改动已锁定卡片。", "tool": "patch_canvas_nodes"},
                            ],
                        }
                        yield {"event": "tool_start", "data": {"name": "propose_director_plan", "arguments": plan_args}}
                        p_res = await _exec_and_record("propose_director_plan", plan_args)
                        yield {"event": "tool_result", "data": {"name": "propose_director_plan", "result": p_res}}
                    else:
                        # Step 2: Attach REAL found asset to requested scene
                        patch_args = {
                            "operations": [
                                {
                                    "op": "add_bgm_node" if is_bgm else "add_sfx_node",
                                    "target_node_id": target_node_id,
                                    "media_asset_id": picked_id,
                                    "media_name": picked_name,
                                    "label": picked_name,
                                    "query": q,
                                }
                            ]
                        }
                        yield {"event": "tool_start", "data": {"name": "patch_canvas_nodes", "arguments": patch_args}}
                        p_res = await _exec_and_record("patch_canvas_nodes", patch_args)
                        yield {"event": "tool_result", "data": {"name": "patch_canvas_nodes", "result": p_res}}
                        if p_res.get("changed_node_ids"):
                            yield {
                                "event": "canvas_patch",
                                "data": {
                                    "changed_node_ids": list(dict.fromkeys(str(x) for x in p_res["changed_node_ids"])),
                                    "skipped_locked": list(p_res.get("skipped_locked") or []),
                                    "undo_snapshot_id": last_undo_snapshot,
                                },
                            }
                else:
                    planned_calls, h_reply = _build_heuristic_actions(
                        content,
                        mode=ag_sess.mode,
                        selected_node_ids=sel_ids,
                        canvas_nodes=canvas_nodes_meta,
                    )
                    if h_reply and not llm_reply:
                        llm_reply = h_reply
                    for tc in planned_calls[:6]:
                        if await controller.should_stop(agent_session_id):
                            stopped_early = True
                            break
                        steers = await controller.pop_steers(agent_session_id)
                        if steers:
                            yield {"event": "steer_applied", "data": {"messages": steers}}
                        t_name = str(tc.get("name") or "")
                        t_args = dict(tc.get("arguments") or {})
                        need_ap, ap_payload = await _run_single_tool(t_name, t_args)
                        if need_ap and ap_payload is not None:
                            yield {"event": "approval_required", "data": ap_payload}
                            continue
                        if ap_payload is None:
                            continue
                        yield {"event": "tool_start", "data": {"name": t_name, "arguments": t_args}}
                        t_res = await _exec_and_record(t_name, t_args)
                        yield {"event": "tool_result", "data": {"name": t_name, "result": t_res}}
                        if t_res.get("changed_node_ids"):
                            yield {
                                "event": "canvas_patch",
                                "data": {
                                    "changed_node_ids": list(dict.fromkeys(str(x) for x in t_res["changed_node_ids"])),
                                    "skipped_locked": list(t_res.get("skipped_locked") or []),
                                    "undo_snapshot_id": last_undo_snapshot,
                                },
                            }
                        if t_res.get("async") and t_res.get("job_id"):
                            yield {
                                "event": "job_started",
                                "data": {"job_id": t_res["job_id"], "status": t_res.get("status", "queued"), "summary": t_res.get("summary", "")},
                            }

            # Refresh episode stats for contextual next-step suggestions
            if ag_sess.episode_id:
                ep_after = await session.get(EpisodeRow, ag_sess.episode_id)
                ep_stats = _episode_quick_stats(ep_after)
            suggested_actions = _build_suggested_actions(
                ep_stats,
                [n for n, _ in executed_results],
                ag_sess.mode,
            )

            # Never let raw English tool names slip into visible reply
            final_text = llm_reply or _format_tool_reply(executed_results, pending_approvals)
            for en_tool, cn_tool in TOOL_CN_NAME.items():
                if en_tool in final_text:
                    final_text = final_text.replace(en_tool, cn_tool)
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
                    "suggested_actions": suggested_actions,
                    "audio_outputs": audio_outputs,
                    "sandbox_runs": sandbox_runs,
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
    ep.workspace_revision = int(ep.workspace_revision or 1) + 1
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
