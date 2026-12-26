from __future__ import annotations

import asyncio
import time
import uuid
from abc import ABC, abstractmethod
from collections.abc import AsyncIterator
from contextlib import asynccontextmanager
from typing import Any

from redis.asyncio import Redis

_ACQUIRE_LUA = """
local key = KEYS[1]
local now = tonumber(ARGV[1])
local expires_at = tonumber(ARGV[2])
local max_concurrency = tonumber(ARGV[3])
local token = ARGV[4]
local ttl_ms = tonumber(ARGV[5])

redis.call('ZREMRANGEBYSCORE', key, '-inf', now)
local count = redis.call('ZCARD', key)
if count < max_concurrency then
    redis.call('ZADD', key, expires_at, token)
    redis.call('PEXPIRE', key, ttl_ms)
    return 1
end
return 0
"""


class ConcurrencyLimitExceeded(Exception):
    """Raised when a plugin concurrency semaphore slot cannot be acquired in time."""


class BaseConcurrencyLimiter(ABC):
    @abstractmethod
    async def acquire(self, key: str, max_concurrency: int, lease_ttl_s: int = 120) -> str | None:
        raise NotImplementedError

    @abstractmethod
    async def release(self, key: str, token: str) -> None:
        raise NotImplementedError

    @abstractmethod
    async def health_check(self) -> dict[str, Any]:
        raise NotImplementedError

    async def close(self) -> None:
        return None

    @asynccontextmanager
    async def slot(
        self,
        key: str,
        max_concurrency: int,
        lease_ttl_s: int = 120,
        wait_timeout_s: float = 0.0,
    ) -> AsyncIterator[str]:
        deadline = time.monotonic() + max(0.0, wait_timeout_s)
        token: str | None = None
        while True:
            token = await self.acquire(key, max_concurrency=max_concurrency, lease_ttl_s=lease_ttl_s)
            if token is not None:
                break
            if time.monotonic() >= deadline:
                raise ConcurrencyLimitExceeded(
                    f"Plugin '{key}' reached max_concurrency={max_concurrency}"
                )
            await asyncio.sleep(0.02)
        try:
            yield token
        finally:
            await self.release(key, token)


class ValkeyConcurrencyLimiter(BaseConcurrencyLimiter):
    """Distributed lease-based concurrency limiter backed by Valkey (Redis protocol)."""

    def __init__(self, valkey_url: str) -> None:
        self.valkey_url = valkey_url
        self._redis: Redis = Redis.from_url(valkey_url, decode_responses=True)
        self._acquire_script = self._redis.register_script(_ACQUIRE_LUA)

    def _redis_key(self, key: str) -> str:
        return f"vox:sem:{key}"

    async def acquire(self, key: str, max_concurrency: int, lease_ttl_s: int = 120) -> str | None:
        now_ms = int(time.time() * 1000)
        ttl_ms = max(1000, lease_ttl_s * 1000)
        expires_at = now_ms + ttl_ms
        token = uuid.uuid4().hex
        acquired = await self._acquire_script(
            keys=[self._redis_key(key)],
            args=[now_ms, expires_at, max_concurrency, token, ttl_ms + 5000],
        )
        return token if int(acquired) == 1 else None

    async def release(self, key: str, token: str) -> None:
        await self._redis.zrem(self._redis_key(key), token)

    async def health_check(self) -> dict[str, Any]:
        try:
            pong = await self._redis.ping()
            return {"status": "ok" if pong else "error", "backend": "valkey"}
        except Exception as exc:
            return {"status": "error", "backend": "valkey", "error": str(exc)}

    async def close(self) -> None:
        await self._redis.aclose()


class InMemoryConcurrencyLimiter(BaseConcurrencyLimiter):
    """Local lease-based concurrency limiter mirroring ValkeyConcurrencyLimiter for tests."""

    def __init__(self) -> None:
        self._lock = asyncio.Lock()
        self._leases: dict[str, dict[str, float]] = {}

    async def acquire(self, key: str, max_concurrency: int, lease_ttl_s: int = 120) -> str | None:
        now = time.monotonic()
        async with self._lock:
            bucket = self._leases.setdefault(key, {})
            expired = [tok for tok, exp in bucket.items() if exp <= now]
            for tok in expired:
                bucket.pop(tok, None)
            if len(bucket) >= max_concurrency:
                return None
            token = uuid.uuid4().hex
            bucket[token] = now + max(1, lease_ttl_s)
            return token

    async def release(self, key: str, token: str) -> None:
        async with self._lock:
            bucket = self._leases.get(key)
            if bucket is not None:
                bucket.pop(token, None)

    async def health_check(self) -> dict[str, Any]:
        return {"status": "ok", "backend": "memory"}
