"""Tree-branch context assembly, auto-compaction, steer/stop controller, and model routing."""
from __future__ import annotations

import asyncio
from dataclasses import dataclass, field
from typing import Literal

from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

from vox_contracts import PluginCapability

from ..models.tables import AgentMessageRow, AgentSessionRow, PluginConfigRow


def estimate_tokens(text: str | None) -> int:
    if not text:
        return 0
    # Approximate token count for mixed Chinese/English text
    cjk = sum(1 for ch in text if "\u4e00" <= ch <= "\u9fff")
    other = len(text) - cjk
    return max(1, int(cjk * 1.3 + other / 4.0))


def build_branch_messages(
    all_rows: list[AgentMessageRow],
    leaf_id: str | None,
) -> list[AgentMessageRow]:
    """Walk parent_id pointers from active leaf back to root, returning chronological branch."""
    if not all_rows:
        return []
    by_id = {r.message_id: r for r in all_rows}
    if not leaf_id or leaf_id not in by_id:
        # Pick most recently created message as fallback leaf
        leaf = max(all_rows, key=lambda r: r.created_at)
    else:
        leaf = by_id[leaf_id]

    chain: list[AgentMessageRow] = []
    seen: set[str] = set()
    cur: AgentMessageRow | None = leaf
    while cur is not None and cur.message_id not in seen:
        seen.add(cur.message_id)
        chain.append(cur)
        cur = by_id.get(cur.parent_id) if cur.parent_id else None
    chain.reverse()
    return chain


def compact_context_if_needed(
    agent_session: AgentSessionRow,
    branch_rows: list[AgentMessageRow],
    *,
    max_tokens: int = 4800,
    keep_recent: int = 8,
) -> tuple[str | None, list[AgentMessageRow]]:
    """Auto-compact older branch turns into session.summary_text while keeping recent turns intact."""
    if len(branch_rows) <= keep_recent:
        return agent_session.summary_text, branch_rows

    total_tokens = sum(r.token_estimate or estimate_tokens(r.content) for r in branch_rows)
    if total_tokens <= max_tokens:
        return agent_session.summary_text, branch_rows

    older = branch_rows[:-keep_recent]
    recent = branch_rows[-keep_recent:]

    bullets: list[str] = []
    if agent_session.summary_text:
        bullets.append(agent_session.summary_text.strip())
    for row in older:
        snippet = (row.content or "").strip().replace("\n", " ")[:120]
        if not snippet:
            continue
        role_lbl = "导演" if row.role == "user" else ("副导演" if row.role == "assistant" else row.role)
        bullets.append(f"- [{role_lbl}] {snippet}")
    compacted = "\n".join(bullets[-18:])[:2400]
    agent_session.summary_text = compacted
    return compacted, recent


@dataclass
class _RunState:
    stop_requested: bool = False
    steer_queue: list[str] = field(default_factory=list)


class AgentRunController:
    """In-process mid-run steer & stop registry inspired by Pi's interruptible loop."""

    def __init__(self) -> None:
        self._runs: dict[str, _RunState] = {}
        self._lock = asyncio.Lock()

    async def start(self, session_id: str) -> None:
        async with self._lock:
            self._runs[session_id] = _RunState()

    async def finish(self, session_id: str) -> None:
        async with self._lock:
            self._runs.pop(session_id, None)

    async def is_running(self, session_id: str) -> bool:
        async with self._lock:
            return session_id in self._runs

    async def request_stop(self, session_id: str) -> bool:
        async with self._lock:
            st = self._runs.get(session_id)
            if st is None:
                return False
            st.stop_requested = True
            return True

    async def push_steer(self, session_id: str, text: str) -> bool:
        cleaned = text.strip()
        if not cleaned:
            return False
        async with self._lock:
            st = self._runs.get(session_id)
            if st is None:
                return False
            st.steer_queue.append(cleaned)
            return True

    async def should_stop(self, session_id: str) -> bool:
        async with self._lock:
            st = self._runs.get(session_id)
            return bool(st and st.stop_requested)

    async def pop_steers(self, session_id: str) -> list[str]:
        async with self._lock:
            st = self._runs.get(session_id)
            if st is None or not st.steer_queue:
                return []
            items = list(st.steer_queue)
            st.steer_queue.clear()
            return items


async def select_llm_plugin_id(
    session: AsyncSession,
    *,
    tier: Literal["fast", "heavy"] = "heavy",
    requested: str | None = None,
) -> str | None:
    """Route lightweight scheduling/intent tasks to fast LLM if configured, else best enabled LLM."""
    if requested:
        row = await session.get(PluginConfigRow, requested)
        if row is not None and row.enabled and row.capability == PluginCapability.LLM.value:
            return row.plugin_id

    stmt = select(PluginConfigRow).where(
        PluginConfigRow.capability == PluginCapability.LLM.value,
        PluginConfigRow.enabled.is_(True),
    )
    rows = list((await session.execute(stmt)).scalars().all())
    if not rows:
        return None

    if tier == "fast":
        fast_candidates = [
            r
            for r in rows
            if str((r.extra_config_json or {}).get("role") or "").lower() in {"router", "fast"}
        ]
        if fast_candidates:
            fast_candidates.sort(key=lambda r: r.routing_weight, reverse=True)
            return fast_candidates[0].plugin_id

    # Prefer real HTTP LLM over mock for heavy creative reasoning when available
    real_rows = [r for r in rows if r.provider_type != "mock"]
    pool = real_rows if real_rows and tier == "heavy" else rows
    pool.sort(key=lambda r: r.routing_weight, reverse=True)
    return pool[0].plugin_id
