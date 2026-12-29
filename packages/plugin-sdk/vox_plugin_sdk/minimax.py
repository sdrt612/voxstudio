from __future__ import annotations

import asyncio
import base64
import io
import json
import re
import time
import wave
from typing import Any

import httpx

from vox_contracts import LLMRequest, LLMResponse, TTSRequest, TTSResponse

from .base import LLMPlugin, TTSPlugin

MINIMAX_CN_API_BASE = "https://api.minimax.cn/v1"
MINIMAX_LLM_DEFAULT_ENDPOINT = f"{MINIMAX_CN_API_BASE}/chat/completions"
MINIMAX_TTS_DEFAULT_ENDPOINT = f"{MINIMAX_CN_API_BASE}/t2a_v2"
MINIMAX_LLM_DEFAULT_MODEL = "MiniMax-M2.5"
MINIMAX_TTS_DEFAULT_MODEL = "speech-2.8-hd"
MINIMAX_TTS_DEFAULT_VOICE = "male-qn-qingse"

_SUPPORTED_SAMPLE_RATES: tuple[int, ...] = (8000, 16000, 22050, 24000, 32000, 44100)
_INTERNAL_VOICE_PREFIXES: tuple[str, ...] = ("asset-", "voice-", "char-", "mock-")

_EMOTION_MAP: dict[str, str] = {
    "happy": "happy",
    "excited": "happy",
    "joy": "happy",
    "开心": "happy",
    "高兴": "happy",
    "兴奋": "happy",
    "sad": "sad",
    "sorrow": "sad",
    "悲伤": "sad",
    "难过": "sad",
    "低落": "sad",
    "angry": "angry",
    "furious": "angry",
    "愤怒": "angry",
    "生气": "angry",
    "fearful": "fearful",
    "fear": "fearful",
    "tense": "fearful",
    "urgent": "fearful",
    "anxious": "fearful",
    "紧张": "fearful",
    "急促": "fearful",
    "惊恐": "fearful",
    "害怕": "fearful",
    "disgusted": "disgusted",
    "厌恶": "disgusted",
    "surprised": "surprised",
    "shocked": "surprised",
    "惊讶": "surprised",
    "震惊": "surprised",
    "calm": "calm",
    "whisper": "calm",
    "warm": "calm",
    "平静": "calm",
    "低沉": "calm",
    "冷峻": "calm",
    "温柔": "calm",
    "neutral": "neutral",
    "中性": "neutral",
}

_THINK_TAG_RE = re.compile(r"<think>[\s\S]*?</think>", flags=re.IGNORECASE)
_FENCED_JSON_RE = re.compile(r"```(?:json)?\s*([\s\S]*?)\s*```", flags=re.IGNORECASE)

_ERROR_HINTS: dict[int, str] = {
    1002: "触发 MiniMax RPM 速率限制，系统已自动退避重试；若仍失败可调低插件并发上限。",
    1004: "API Key 无效或未正确传入，请确认已填入 MiniMax 开放平台有效的 API Key。",
    1008: "账户余额或 M Plan 额度不足，请前往 MiniMax 控制台检查配额。",
    1039: "请求触发限流或令牌超限，请稍后重试或调低插件并发上限。",
    2013: "参数或模型名称不被支持，请检查模型名、音色 ID 或采样率配置。",
    2049: "无效的 API Key，请重新核对。",
}


def _resolve_minimax_endpoint(endpoint_url: str | None, suffix: str) -> str:
    default_url = f"{MINIMAX_CN_API_BASE}/{suffix.lstrip('/')}"
    raw = (endpoint_url or "").strip().rstrip("/")
    if not raw:
        return default_url
    clean_suffix = suffix.lstrip("/")
    if raw.endswith(f"/{clean_suffix}"):
        return raw
    if raw.endswith("/v1"):
        return f"{raw}/{clean_suffix}"
    return f"{raw}/v1/{clean_suffix}"


def _build_headers(api_key: str | None, auth_header: str = "Authorization") -> dict[str, str]:
    headers: dict[str, str] = {"Content-Type": "application/json"}
    key = (api_key or "").strip()
    if key:
        val = (
            f"Bearer {key}"
            if auth_header.lower() == "authorization" and not key.lower().startswith("bearer ")
            else key
        )
        headers[auth_header] = val
    return headers


def _format_minimax_error(code: int | None, msg: str, fallback: str = "MiniMax API error") -> str:
    hint = _ERROR_HINTS.get(code) if code is not None else None
    base = msg or fallback
    if code is not None:
        base = f"MiniMax error {code}: {base}"
    return f"{base}（{hint}）" if hint else base


def _strip_thinking_tags(text: str) -> str:
    return _THINK_TAG_RE.sub("", text or "").strip()


def _extract_json_object(text: str) -> dict[str, Any] | None:
    cleaned = _strip_thinking_tags(text)
    if not cleaned:
        return None
    for candidate in (cleaned,):
        try:
            obj = json.loads(candidate)
            if isinstance(obj, dict):
                return obj
        except Exception:
            pass
    fenced = _FENCED_JSON_RE.search(cleaned)
    if fenced:
        try:
            obj = json.loads(fenced.group(1).strip())
            if isinstance(obj, dict):
                return obj
        except Exception:
            pass
    start = cleaned.find("{")
    end = cleaned.rfind("}")
    if start != -1 and end > start:
        try:
            obj = json.loads(cleaned[start : end + 1])
            if isinstance(obj, dict):
                return obj
        except Exception:
            pass
    return None


def _pick_sample_rate(requested: int) -> int:
    if requested in _SUPPORTED_SAMPLE_RATES:
        return requested
    # Prefer highest MiniMax native rate <= requested (e.g. 48000 -> 44100)
    below = [sr for sr in _SUPPORTED_SAMPLE_RATES if sr <= requested]
    return max(below) if below else _SUPPORTED_SAMPLE_RATES[0]


def _map_emotion(emotion_tag: str | None) -> str | None:
    if not emotion_tag:
        return None
    normalized = emotion_tag.strip().lower()
    if not normalized:
        return None
    return _EMOTION_MAP.get(normalized)


def _read_wav_duration_ms(raw_bytes: bytes) -> int:
    try:
        with wave.open(io.BytesIO(raw_bytes), "rb") as wf:
            frames = wf.getnframes()
            rate = wf.getframerate()
            if rate > 0:
                return int(round((frames / rate) * 1000))
    except Exception:
        return 0
    return 0


class MiniMaxLLMPlugin(LLMPlugin):
    """Native adapter for MiniMax OpenAI-compatible Chat Completions API (M Plan / Platform)."""

    def __init__(
        self,
        plugin_id: str,
        endpoint_url: str | None = None,
        api_key: str | None = None,
        auth_header: str = "Authorization",
        timeout_s: float = 90.0,
        config: dict[str, Any] | None = None,
        max_retries: int = 2,
        backoff_s: float = 0.4,
        http_client: httpx.AsyncClient | None = None,
    ) -> None:
        super().__init__(plugin_id, config)
        self.endpoint_url = _resolve_minimax_endpoint(endpoint_url, "chat/completions")
        self.api_key = (api_key or "").strip() or None
        self.auth_header = auth_header or "Authorization"
        self.timeout_s = timeout_s
        self.max_retries = max_retries
        self.backoff_s = backoff_s
        self._owns_client = http_client is None
        self._client = http_client or httpx.AsyncClient(timeout=timeout_s)

    def _require_key(self) -> str:
        if not self.api_key:
            raise ValueError("MiniMax LLM 插件尚未配置 API Key，请前往「插件中心」填入 MiniMax API Key 并启用。")
        return self.api_key

    async def _post_json(self, body: dict[str, Any]) -> dict[str, Any]:
        headers = _build_headers(self._require_key(), self.auth_header)
        last_exc: Exception | None = None
        payload = dict(body)
        stripped_effort = False
        for attempt in range(self.max_retries + 1):
            try:
                resp = await self._client.post(
                    self.endpoint_url,
                    headers=headers,
                    json=payload,
                    timeout=self.timeout_s,
                )
                if resp.status_code == 429 and attempt < self.max_retries:
                    await asyncio.sleep(min(20.0, 2.5 * (2**attempt)))
                    continue
                if resp.status_code >= 500 and attempt < self.max_retries:
                    await asyncio.sleep(self.backoff_s * (2**attempt))
                    continue
                if resp.status_code >= 400:
                    err_msg = resp.text[:400]
                    err_code: int | None = None
                    try:
                        err_json = resp.json()
                        if isinstance(err_json.get("error"), dict):
                            err_msg = str(err_json["error"].get("message") or err_msg)
                        if isinstance(err_json.get("base_resp"), dict):
                            err_code = int(err_json["base_resp"].get("status_code") or 0) or None
                            err_msg = str(err_json["base_resp"].get("status_msg") or err_msg)
                    except Exception:
                        pass
                    if (
                        resp.status_code == 400
                        and "reasoning_effort" in payload
                        and "reasoning_effort" in err_msg.lower()
                        and not stripped_effort
                    ):
                        payload.pop("reasoning_effort", None)
                        stripped_effort = True
                        continue
                    raise RuntimeError(_format_minimax_error(err_code, err_msg, f"HTTP {resp.status_code}"))
                data = dict(resp.json())
                base_resp = data.get("base_resp")
                if isinstance(base_resp, dict) and int(base_resp.get("status_code", 0) or 0) != 0:
                    code = int(base_resp.get("status_code", -1))
                    if code in {1002, 1039} and attempt < self.max_retries:
                        await asyncio.sleep(min(20.0, 2.5 * (2**attempt)))
                        continue
                    raise RuntimeError(_format_minimax_error(code, str(base_resp.get("status_msg") or "")))
                return data
            except httpx.TimeoutException as exc:
                last_exc = exc
                # Avoid multiplying long LLM timeouts by 3x on retries
                if self.timeout_s < 45 and attempt < self.max_retries:
                    await asyncio.sleep(self.backoff_s * (2**attempt))
                    continue
                raise
            except httpx.TransportError as exc:
                last_exc = exc
                if attempt < self.max_retries:
                    await asyncio.sleep(self.backoff_s * (2**attempt))
                    continue
                raise
        assert last_exc is not None
        raise last_exc

    async def complete(self, request: LLMRequest) -> LLMResponse:
        model = str(request.model or self.config.get("model") or MINIMAX_LLM_DEFAULT_MODEL)
        # MiniMax OpenAI-compatible API requires temperature in (0.0, 1.0]
        temperature = max(0.01, min(1.0, float(request.temperature)))
        serialized_msgs: list[dict[str, Any]] = []
        for m in request.messages:
            msg_obj: dict[str, Any] = {"role": m.role, "content": m.content}
            if m.tool_calls:
                msg_obj["tool_calls"] = [
                    {
                        "id": str(tc.get("id") or f"call_{idx}"),
                        "type": "function",
                        "function": {
                            "name": str(tc.get("name") or (tc.get("function") or {}).get("name") or ""),
                            "arguments": (
                                json.dumps(tc.get("arguments"), ensure_ascii=False)
                                if isinstance(tc.get("arguments"), dict)
                                else str(
                                    tc.get("arguments")
                                    or (tc.get("function") or {}).get("arguments")
                                    or "{}"
                                )
                            ),
                        },
                    }
                    for idx, tc in enumerate(m.tool_calls)
                ]
            if m.tool_call_id:
                msg_obj["tool_call_id"] = m.tool_call_id
            if m.name:
                msg_obj["name"] = m.name
            serialized_msgs.append(msg_obj)

        body: dict[str, Any] = {
            "model": model,
            "messages": serialized_msgs,
            "temperature": temperature,
            "stream": False,
        }
        effort = str(
            request.params.get("reasoning_effort")
            or self.config.get("reasoning_effort")
            or "low"
        ).strip().lower()
        if effort in {"low", "medium", "high", "xhigh", "max"}:
            body["reasoning_effort"] = effort
        has_native_tools = bool(request.tools)
        if has_native_tools:
            body["tools"] = request.tools
            if request.tool_choice is not None:
                body["tool_choice"] = request.tool_choice
        elif request.response_schema:
            body["response_format"] = {"type": "json_object"}
        max_tokens = request.params.get("max_tokens") or self.config.get("max_tokens")
        if max_tokens is not None:
            body["max_tokens"] = int(max_tokens)

        try:
            data = await self._post_json(body)
        except RuntimeError as exc:
            # Graceful fallback for older MiniMax / proxy endpoints that reject native tools
            if has_native_tools and "tool" in str(exc).lower():
                fallback_body = dict(body)
                fallback_body.pop("tools", None)
                fallback_body.pop("tool_choice", None)
                if request.response_schema:
                    fallback_body["response_format"] = {"type": "json_object"}
                data = await self._post_json(fallback_body)
            else:
                raise

        choices = data.get("choices") or []
        raw_content = ""
        parsed_tool_calls: list[dict[str, Any]] = []
        if choices and isinstance(choices[0], dict):
            msg = choices[0].get("message") or {}
            raw_content = str(msg.get("content") or "")
            raw_tcs = msg.get("tool_calls") or []
            if isinstance(raw_tcs, list):
                for idx, tc in enumerate(raw_tcs):
                    if not isinstance(tc, dict):
                        continue
                    fn = tc.get("function") or {}
                    fn_name = str(fn.get("name") or tc.get("name") or "").strip()
                    raw_args = fn.get("arguments") if "arguments" in fn else tc.get("arguments")
                    args_obj: dict[str, Any] = {}
                    if isinstance(raw_args, dict):
                        args_obj = raw_args
                    elif isinstance(raw_args, str) and raw_args.strip():
                        try:
                            dec = json.loads(raw_args)
                            if isinstance(dec, dict):
                                args_obj = dec
                        except Exception:
                            args_obj = {"_raw": raw_args}
                    if fn_name:
                        parsed_tool_calls.append({
                            "id": str(tc.get("id") or f"call_{idx}"),
                            "name": fn_name,
                            "arguments": args_obj,
                        })
        cleaned_content = _strip_thinking_tags(raw_content)
        parsed = _extract_json_object(cleaned_content)

        raw_usage = data.get("usage") if isinstance(data.get("usage"), dict) else {}
        usage: dict[str, int] = {}
        for k in ("prompt_tokens", "completion_tokens", "total_tokens"):
            if raw_usage.get(k) is not None:
                usage[k] = int(raw_usage[k])

        return LLMResponse(
            content=cleaned_content,
            parsed_json=parsed,
            tool_calls=parsed_tool_calls,
            model=str(data.get("model") or model),
            usage=usage,
        )

    async def health_check(self) -> dict[str, Any]:
        if not self.api_key:
            return {
                "status": "missing_api_key",
                "plugin_id": self.plugin_id,
                "capability": self.capability.value,
                "endpoint_url": self.endpoint_url,
                "model": str(self.config.get("model") or MINIMAX_LLM_DEFAULT_MODEL),
                "message": "尚未配置 API Key，请先在「插件中心」填入 MiniMax API Key。",
            }
        started = time.perf_counter()
        model = str(self.config.get("model") or MINIMAX_LLM_DEFAULT_MODEL)
        try:
            res = await self._post_json(
                {
                    "model": model,
                    "messages": [{"role": "user", "content": "ping"}],
                    "max_tokens": 16,
                    "temperature": 0.1,
                    "stream": False,
                }
            )
            latency_ms = int(round((time.perf_counter() - started) * 1000))
            return {
                "status": "ok",
                "plugin_id": self.plugin_id,
                "capability": self.capability.value,
                "endpoint_url": self.endpoint_url,
                "model": str(res.get("model") or model),
                "latency_ms": latency_ms,
                "message": "MiniMax LLM 连通正常",
            }
        except Exception as exc:
            return {
                "status": "error",
                "plugin_id": self.plugin_id,
                "capability": self.capability.value,
                "endpoint_url": self.endpoint_url,
                "model": model,
                "message": str(exc),
            }

    async def close(self) -> None:
        if self._owns_client:
            await self._client.aclose()


class MiniMaxTTSPlugin(TTSPlugin):
    """Native adapter for MiniMax synchronous Speech T2A V2 HTTP API (/v1/t2a_v2)."""

    def __init__(
        self,
        plugin_id: str,
        endpoint_url: str | None = None,
        api_key: str | None = None,
        auth_header: str = "Authorization",
        timeout_s: float = 90.0,
        config: dict[str, Any] | None = None,
        max_retries: int = 4,
        backoff_s: float = 0.5,
        http_client: httpx.AsyncClient | None = None,
    ) -> None:
        super().__init__(plugin_id, config)
        self.endpoint_url = _resolve_minimax_endpoint(endpoint_url, "t2a_v2")
        self.api_key = (api_key or "").strip() or None
        self.auth_header = auth_header or "Authorization"
        self.timeout_s = timeout_s
        self.max_retries = max_retries
        self.backoff_s = backoff_s
        self._owns_client = http_client is None
        self._client = http_client or httpx.AsyncClient(timeout=timeout_s)

    def _require_key(self) -> str:
        if not self.api_key:
            raise ValueError("MiniMax TTS 插件尚未配置 API Key，请前往「插件中心」填入 MiniMax API Key 并启用。")
        return self.api_key

    def _resolve_voice_id(self, request: TTSRequest) -> str:
        param_voice = str(request.params.get("voice_id") or "").strip()
        if param_voice:
            return param_voice
        req_voice = str(request.voice_id or "").strip()
        if req_voice and not req_voice.lower().startswith(_INTERNAL_VOICE_PREFIXES):
            return req_voice
        return str(self.config.get("default_voice_id") or MINIMAX_TTS_DEFAULT_VOICE)

    async def _post_json(self, body: dict[str, Any]) -> dict[str, Any]:
        headers = _build_headers(self._require_key(), self.auth_header)
        last_exc: Exception | None = None
        for attempt in range(self.max_retries + 1):
            try:
                resp = await self._client.post(
                    self.endpoint_url,
                    headers=headers,
                    json=body,
                    timeout=self.timeout_s,
                )
                if resp.status_code == 429 and attempt < self.max_retries:
                    await asyncio.sleep(min(20.0, 2.5 * (2**attempt)))
                    continue
                if resp.status_code >= 500 and attempt < self.max_retries:
                    await asyncio.sleep(self.backoff_s * (2**attempt))
                    continue
                if resp.status_code >= 400:
                    raise RuntimeError(_format_minimax_error(resp.status_code, resp.text[:400]))
                data = dict(resp.json())
                base_resp = data.get("base_resp")
                if isinstance(base_resp, dict) and int(base_resp.get("status_code", 0) or 0) != 0:
                    code = int(base_resp.get("status_code", -1))
                    if code in {1002, 1039} and attempt < self.max_retries:
                        await asyncio.sleep(min(20.0, 2.5 * (2**attempt)))
                        continue
                    raise RuntimeError(_format_minimax_error(code, str(base_resp.get("status_msg") or "")))
                return data
            except (httpx.TransportError, httpx.TimeoutException) as exc:
                last_exc = exc
                if attempt < self.max_retries:
                    await asyncio.sleep(self.backoff_s * (2**attempt))
                    continue
                raise
        assert last_exc is not None
        raise last_exc

    async def synthesize(self, request: TTSRequest) -> TTSResponse:
        model = str(request.params.get("model") or self.config.get("model") or MINIMAX_TTS_DEFAULT_MODEL)
        voice_id = self._resolve_voice_id(request)
        audio_format = str(request.params.get("format") or self.config.get("audio_format") or "wav").lower()
        if audio_format not in {"wav", "mp3", "flac", "pcm"}:
            audio_format = "wav"
        sample_rate = _pick_sample_rate(int(self.config.get("sample_rate") or request.sample_rate or 44100))

        voice_setting: dict[str, Any] = {
            "voice_id": voice_id,
            "speed": round(max(0.5, min(2.0, float(request.speed_factor or 1.0))), 2),
            "vol": round(max(0.01, min(10.0, float(self.config.get("default_vol", 1.0)))), 2),
            "pitch": max(-12, min(12, int(self.config.get("default_pitch", 0)))),
        }
        mapped_emotion = _map_emotion(request.emotion_tag)
        if mapped_emotion:
            voice_setting["emotion"] = mapped_emotion

        audio_setting: dict[str, Any] = {
            "sample_rate": sample_rate,
            "format": audio_format,
            "channel": 1,
        }
        if audio_format == "mp3":
            audio_setting["bitrate"] = int(self.config.get("bitrate", 128000))

        body: dict[str, Any] = {
            "model": model,
            "text": request.text,
            "stream": False,
            "output_format": "hex",
            "voice_setting": voice_setting,
            "audio_setting": audio_setting,
        }
        language_boost = str(self.config.get("language_boost") or "Chinese").strip()
        if language_boost:
            body["language_boost"] = language_boost

        if request.pinyin_overrides:
            tone_entries = [
                f"{po.text}/({po.pinyin.strip()})"
                for po in request.pinyin_overrides
                if po.text.strip() and po.pinyin.strip()
            ]
            if tone_entries:
                body["pronunciation_dict"] = {"tone": tone_entries}

        data = await self._post_json(body)
        payload_data = data.get("data") or {}
        raw_audio = str(payload_data.get("audio") or "").strip()
        if not raw_audio:
            raise RuntimeError("MiniMax TTS 响应中未包含音频数据 (data.audio 为空)。")

        extra = data.get("extra_info") if isinstance(data.get("extra_info"), dict) else {}
        actual_sr = int(extra.get("audio_sample_rate") or sample_rate)
        duration_ms = int(extra.get("audio_length") or 0)

        audio_url: str | None = None
        audio_b64: str | None = None
        if raw_audio.lower().startswith(("http://", "https://")):
            audio_url = raw_audio
        else:
            audio_bytes = bytes.fromhex(raw_audio)
            if duration_ms <= 0 and audio_format == "wav":
                duration_ms = _read_wav_duration_ms(audio_bytes)
            audio_b64 = base64.b64encode(audio_bytes).decode("ascii")

        return TTSResponse(
            audio_url=audio_url,
            audio_b64=audio_b64,
            duration_ms=max(0, duration_ms),
            sample_rate=actual_sr,
            bit_depth=16,
            metadata={
                "provider": "minimax",
                "model": model,
                "voice_id": voice_id,
                "format": str(extra.get("audio_format") or audio_format),
                "trace_id": data.get("trace_id"),
                "usage_characters": extra.get("usage_characters"),
            },
        )

    async def health_check(self) -> dict[str, Any]:
        if not self.api_key:
            return {
                "status": "missing_api_key",
                "plugin_id": self.plugin_id,
                "capability": self.capability.value,
                "endpoint_url": self.endpoint_url,
                "model": str(self.config.get("model") or MINIMAX_TTS_DEFAULT_MODEL),
                "voice_id": str(self.config.get("default_voice_id") or MINIMAX_TTS_DEFAULT_VOICE),
                "message": "尚未配置 API Key，请先在「插件中心」填入 MiniMax API Key。",
            }
        started = time.perf_counter()
        model = str(self.config.get("model") or MINIMAX_TTS_DEFAULT_MODEL)
        voice_id = str(self.config.get("default_voice_id") or MINIMAX_TTS_DEFAULT_VOICE)
        try:
            res = await self.synthesize(
                TTSRequest(text="好", voice_id=voice_id, sample_rate=32000)
            )
            latency_ms = int(round((time.perf_counter() - started) * 1000))
            return {
                "status": "ok",
                "plugin_id": self.plugin_id,
                "capability": self.capability.value,
                "endpoint_url": self.endpoint_url,
                "model": model,
                "voice_id": voice_id,
                "audio_length_ms": res.duration_ms,
                "latency_ms": latency_ms,
                "message": "MiniMax TTS 连通正常",
            }
        except Exception as exc:
            return {
                "status": "error",
                "plugin_id": self.plugin_id,
                "capability": self.capability.value,
                "endpoint_url": self.endpoint_url,
                "model": model,
                "voice_id": voice_id,
                "message": str(exc),
            }

    async def close(self) -> None:
        if self._owns_client:
            await self._client.aclose()
