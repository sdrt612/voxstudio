from __future__ import annotations

import asyncio
from typing import Any

import httpx

from vox_contracts import (
    ASRQARequest,
    ASRQAResponse,
    AudioFXDescribeResponse,
    AudioFXRequest,
    AudioFXResponse,
    AudioProcessRequest,
    AudioProcessResponse,
    LLMRequest,
    LLMResponse,
    MediaSearchRequest,
    MediaSearchResponse,
    TTSRequest,
    TTSResponse,
)

from .base import (
    ASRQAPlugin,
    AudioFXPlugin,
    AudioProcessPlugin,
    LLMPlugin,
    MediaSearchPlugin,
    TTSPlugin,
)


class HttpPluginClient:
    """Async HTTP client with auth header injection and bounded retry on transient errors."""

    def __init__(
        self,
        endpoint_url: str,
        api_key: str | None = None,
        auth_header: str = "Authorization",
        timeout_s: float = 60.0,
        max_retries: int = 2,
        backoff_s: float = 0.25,
    ) -> None:
        self.endpoint_url = endpoint_url.rstrip("/")
        self.auth_header = auth_header
        self.api_key = api_key
        self.timeout_s = timeout_s
        self.max_retries = max_retries
        self.backoff_s = backoff_s
        self._client = httpx.AsyncClient(timeout=timeout_s)

    def _headers(self) -> dict[str, str]:
        headers: dict[str, str] = {"Content-Type": "application/json"}
        if self.api_key:
            value = (
                f"Bearer {self.api_key}"
                if self.auth_header.lower() == "authorization"
                and not self.api_key.lower().startswith("bearer ")
                else self.api_key
            )
            headers[self.auth_header] = value
        return headers

    async def request_json(
        self,
        method: str,
        path: str,
        json_body: dict[str, Any] | None = None,
    ) -> dict[str, Any]:
        url = f"{self.endpoint_url}/{path.lstrip('/')}" if path else self.endpoint_url
        last_exc: Exception | None = None
        for attempt in range(self.max_retries + 1):
            try:
                resp = await self._client.request(
                    method=method,
                    url=url,
                    headers=self._headers(),
                    json=json_body,
                )
                if resp.status_code >= 500 and attempt < self.max_retries:
                    await asyncio.sleep(self.backoff_s * (2**attempt))
                    continue
                resp.raise_for_status()
                return dict(resp.json())
            except (httpx.TransportError, httpx.TimeoutException) as exc:
                last_exc = exc
                if attempt < self.max_retries:
                    await asyncio.sleep(self.backoff_s * (2**attempt))
                    continue
                raise
        assert last_exc is not None
        raise last_exc

    async def health(self) -> dict[str, Any]:
        return await self.request_json("GET", "health")

    async def close(self) -> None:
        await self._client.aclose()


class _HttpPluginMixin:
    _http: HttpPluginClient

    async def health_check(self) -> dict[str, Any]:
        payload = await self._http.health()
        return {"status": payload.get("status", "ok"), "remote": payload}

    async def close(self) -> None:
        await self._http.close()


class HttpTTSPlugin(_HttpPluginMixin, TTSPlugin):
    def __init__(
        self,
        plugin_id: str,
        endpoint_url: str,
        api_key: str | None = None,
        auth_header: str = "Authorization",
        timeout_s: float = 60.0,
        config: dict[str, Any] | None = None,
    ) -> None:
        super().__init__(plugin_id, config)
        self._http = HttpPluginClient(endpoint_url, api_key, auth_header, timeout_s)

    async def synthesize(self, request: TTSRequest) -> TTSResponse:
        data = await self._http.request_json("POST", "synthesize", request.model_dump(mode="json"))
        return TTSResponse.model_validate(data)


class HttpAudioProcessPlugin(_HttpPluginMixin, AudioProcessPlugin):
    def __init__(
        self,
        plugin_id: str,
        endpoint_url: str,
        api_key: str | None = None,
        auth_header: str = "Authorization",
        timeout_s: float = 60.0,
        config: dict[str, Any] | None = None,
    ) -> None:
        super().__init__(plugin_id, config)
        self._http = HttpPluginClient(endpoint_url, api_key, auth_header, timeout_s)

    async def process(self, request: AudioProcessRequest) -> AudioProcessResponse:
        data = await self._http.request_json("POST", "process", request.model_dump(mode="json"))
        return AudioProcessResponse.model_validate(data)


class HttpASRQAPlugin(_HttpPluginMixin, ASRQAPlugin):
    def __init__(
        self,
        plugin_id: str,
        endpoint_url: str,
        api_key: str | None = None,
        auth_header: str = "Authorization",
        timeout_s: float = 60.0,
        config: dict[str, Any] | None = None,
    ) -> None:
        super().__init__(plugin_id, config)
        self._http = HttpPluginClient(endpoint_url, api_key, auth_header, timeout_s)

    async def inspect(self, request: ASRQARequest) -> ASRQAResponse:
        data = await self._http.request_json("POST", "inspect", request.model_dump(mode="json"))
        return ASRQAResponse.model_validate(data)


class HttpLLMPlugin(_HttpPluginMixin, LLMPlugin):
    def __init__(
        self,
        plugin_id: str,
        endpoint_url: str,
        api_key: str | None = None,
        auth_header: str = "Authorization",
        timeout_s: float = 60.0,
        config: dict[str, Any] | None = None,
    ) -> None:
        super().__init__(plugin_id, config)
        self._http = HttpPluginClient(endpoint_url, api_key, auth_header, timeout_s)

    async def complete(self, request: LLMRequest) -> LLMResponse:
        data = await self._http.request_json("POST", "complete", request.model_dump(mode="json"))
        return LLMResponse.model_validate(data)


class HttpMediaSearchPlugin(_HttpPluginMixin, MediaSearchPlugin):
    def __init__(
        self,
        plugin_id: str,
        endpoint_url: str,
        api_key: str | None = None,
        auth_header: str = "Authorization",
        timeout_s: float = 60.0,
        config: dict[str, Any] | None = None,
    ) -> None:
        super().__init__(plugin_id, config)
        self._http = HttpPluginClient(endpoint_url, api_key, auth_header, timeout_s)

    async def search(self, request: MediaSearchRequest) -> MediaSearchResponse:
        data = await self._http.request_json("POST", "search", request.model_dump(mode="json"))
        return MediaSearchResponse.model_validate(data)


class HttpAudioFXPlugin(_HttpPluginMixin, AudioFXPlugin):
    def __init__(
        self,
        plugin_id: str,
        endpoint_url: str,
        api_key: str | None = None,
        auth_header: str = "Authorization",
        timeout_s: float = 60.0,
        config: dict[str, Any] | None = None,
    ) -> None:
        super().__init__(plugin_id, config)
        self._http = HttpPluginClient(endpoint_url, api_key, auth_header, timeout_s)

    async def describe(self) -> AudioFXDescribeResponse:
        data = await self._http.request_json("GET", "describe")
        return AudioFXDescribeResponse.model_validate(data)

    async def render(self, request: AudioFXRequest) -> AudioFXResponse:
        data = await self._http.request_json("POST", "render", request.model_dump(mode="json"))
        return AudioFXResponse.model_validate(data)
