"""Episode soft edit-lock lease manager (Valkey 30s TTL with in-memory fallback)."""
from __future__ import annotations

import json
import logging
import time
from dataclasses import asdict, dataclass
from datetime import UTC, datetime, timedelta
from typing import Any, Protocol

logger = logging.getLogger(__name__)


@dataclass
class EditLockInfo:
    episode_id: str
    user_id: str
    username: str
    display_name: str
    role: str
    acquired_at: str
    expires_at: str

    def to_dict(self) -> dict[str, Any]:
        return asdict(self)


class BaseEditLockManager(Protocol):
    async def get_lock(self, episode_id: str) -> EditLockInfo | None: ...
    async def acquire_or_renew(
        self,
        episode_id: str,
        *,
        user_id: str,
        username: str,
        display_name: str,
        role: str,
        ttl_s: int = 30,
    ) -> tuple[bool, EditLockInfo]: ...
    async def release(self, episode_id: str, user_id: str) -> bool: ...
    async def force_takeover(
        self,
        episode_id: str,
        *,
        user_id: str,
        username: str,
        display_name: str,
        role: str,
        ttl_s: int = 30,
    ) -> tuple[EditLockInfo | None, EditLockInfo]: ...
    async def close(self) -> None: ...


class InMemoryEditLockManager:
    def __init__(self) -> None:
        self._locks: dict[str, tuple[EditLockInfo, float]] = {}

    def _prune(self, episode_id: str) -> EditLockInfo | None:
        entry = self._locks.get(episode_id)
        if not entry:
            return None
        info, exp_mono = entry
        if time.monotonic() >= exp_mono:
            self._locks.pop(episode_id, None)
            return None
        return info

    async def get_lock(self, episode_id: str) -> EditLockInfo | None:
        return self._prune(episode_id)

    async def acquire_or_renew(
        self,
        episode_id: str,
        *,
        user_id: str,
        username: str,
        display_name: str,
        role: str,
        ttl_s: int = 30,
    ) -> tuple[bool, EditLockInfo]:
        cur = self._prune(episode_id)
        if cur is not None and cur.user_id != user_id:
            return False, cur
        now = datetime.now(UTC)
        info = EditLockInfo(
            episode_id=episode_id,
            user_id=user_id,
            username=username,
            display_name=display_name,
            role=role,
            acquired_at=cur.acquired_at if cur is not None else now.isoformat(),
            expires_at=(now + timedelta(seconds=ttl_s)).isoformat(),
        )
        self._locks[episode_id] = (info, time.monotonic() + ttl_s)
        return True, info

    async def release(self, episode_id: str, user_id: str) -> bool:
        cur = self._prune(episode_id)
        if cur is None or cur.user_id != user_id:
            return False
        self._locks.pop(episode_id, None)
        return True

    async def force_takeover(
        self,
        episode_id: str,
        *,
        user_id: str,
        username: str,
        display_name: str,
        role: str,
        ttl_s: int = 30,
    ) -> tuple[EditLockInfo | None, EditLockInfo]:
        prev = self._prune(episode_id)
        now = datetime.now(UTC)
        nxt = EditLockInfo(
            episode_id=episode_id,
            user_id=user_id,
            username=username,
            display_name=display_name,
            role=role,
            acquired_at=now.isoformat(),
            expires_at=(now + timedelta(seconds=ttl_s)).isoformat(),
        )
        self._locks[episode_id] = (nxt, time.monotonic() + ttl_s)
        return prev, nxt

    async def close(self) -> None:
        self._locks.clear()


class ValkeyEditLockManager:
    def __init__(self, valkey_url: str) -> None:
        self._valkey_url = valkey_url
        self._client: Any | None = None
        self._fallback = InMemoryEditLockManager()

    def _key(self, episode_id: str) -> str:
        return f"voxstudio:edit_lock:{episode_id}"

    async def _get_client(self) -> Any | None:
        if self._client is not None:
            return self._client
        try:
            import redis.asyncio as aioredis

            self._client = aioredis.from_url(self._valkey_url, decode_responses=True)
            await self._client.ping()
            return self._client
        except Exception as exc:
            logger.warning("Valkey edit-lock fallback to memory: %s", exc)
            self._client = None
            return None

    async def get_lock(self, episode_id: str) -> EditLockInfo | None:
        client = await self._get_client()
        if client is None:
            return await self._fallback.get_lock(episode_id)
        raw = await client.get(self._key(episode_id))
        if not raw:
            return None
        return EditLockInfo(**json.loads(raw))

    async def acquire_or_renew(
        self,
        episode_id: str,
        *,
        user_id: str,
        username: str,
        display_name: str,
        role: str,
        ttl_s: int = 30,
    ) -> tuple[bool, EditLockInfo]:
        client = await self._get_client()
        if client is None:
            return await self._fallback.acquire_or_renew(
                episode_id,
                user_id=user_id,
                username=username,
                display_name=display_name,
                role=role,
                ttl_s=ttl_s,
            )
        cur = await self.get_lock(episode_id)
        if cur is not None and cur.user_id != user_id:
            return False, cur
        now = datetime.now(UTC)
        info = EditLockInfo(
            episode_id=episode_id,
            user_id=user_id,
            username=username,
            display_name=display_name,
            role=role,
            acquired_at=cur.acquired_at if cur is not None else now.isoformat(),
            expires_at=(now + timedelta(seconds=ttl_s)).isoformat(),
        )
        await client.set(self._key(episode_id), json.dumps(info.to_dict()), ex=ttl_s)
        return True, info

    async def release(self, episode_id: str, user_id: str) -> bool:
        client = await self._get_client()
        if client is None:
            return await self._fallback.release(episode_id, user_id)
        cur = await self.get_lock(episode_id)
        if cur is None or cur.user_id != user_id:
            return False
        await client.delete(self._key(episode_id))
        return True

    async def force_takeover(
        self,
        episode_id: str,
        *,
        user_id: str,
        username: str,
        display_name: str,
        role: str,
        ttl_s: int = 30,
    ) -> tuple[EditLockInfo | None, EditLockInfo]:
        client = await self._get_client()
        if client is None:
            return await self._fallback.force_takeover(
                episode_id,
                user_id=user_id,
                username=username,
                display_name=display_name,
                role=role,
                ttl_s=ttl_s,
            )
        prev = await self.get_lock(episode_id)
        now = datetime.now(UTC)
        nxt = EditLockInfo(
            episode_id=episode_id,
            user_id=user_id,
            username=username,
            display_name=display_name,
            role=role,
            acquired_at=now.isoformat(),
            expires_at=(now + timedelta(seconds=ttl_s)).isoformat(),
        )
        await client.set(self._key(episode_id), json.dumps(nxt.to_dict()), ex=ttl_s)
        return prev, nxt

    async def close(self) -> None:
        if self._client is not None:
            try:
                await self._client.aclose()
            except Exception:
                pass
            self._client = None
        await self._fallback.close()
