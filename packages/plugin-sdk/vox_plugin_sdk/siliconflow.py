from __future__ import annotations

import asyncio
import base64
import difflib
import re
from datetime import UTC, datetime
from typing import Any

import httpx

from vox_contracts import ASRQARequest, ASRQAResponse, QAReport, WordDiffItem

from .base import ASRQAPlugin

SILICONFLOW_ASR_DEFAULT_ENDPOINT = "https://api.siliconflow.cn/v1/audio/transcriptions"
SILICONFLOW_ASR_DEFAULT_MODEL = "Qwen/Qwen3-ASR-1.7B"
SILICONFLOW_MODELS_ENDPOINT = "https://api.siliconflow.cn/v1/models"

_KEEP_CHAR_RE = re.compile(r"[\u4e00-\u9fffA-Za-z0-9]")
_NUM_RUN_RE = re.compile(r"\d+(?:\.\d+)?")
_CN_DIGITS = "零一二三四五六七八九"
_CN_UNITS = ["", "十", "百", "千"]


def _detect_audio_upload_meta(audio_bytes: bytes) -> tuple[str, str]:
    if audio_bytes[:4] == b"RIFF":
        return "audio.wav", "audio/wav"
    if audio_bytes[:4] == b"OggS":
        return "audio.ogg", "audio/ogg"
    if audio_bytes[:4] == b"fLaC":
        return "audio.flac", "audio/flac"
    return "audio.mp3", "audio/mpeg"


def _int_to_cn_cardinal(n: int) -> str:
    if n == 0:
        return "零"
    if n < 0:
        return "负" + _int_to_cn_cardinal(-n)
    if n >= 10000:
        wan = n // 10000
        rem = n % 10000
        head = _int_to_cn_cardinal(wan) + "万"
        if rem == 0:
            return head
        return head + ("零" if rem < 1000 else "") + _int_to_cn_cardinal(rem)
    parts: list[str] = []
    zero_pending = False
    for pos in range(3, -1, -1):
        d = (n // (10**pos)) % 10
        if d == 0:
            if parts:
                zero_pending = True
        else:
            if zero_pending:
                parts.append("零")
                zero_pending = False
            if pos == 1 and d == 1 and not parts:
                parts.append("十")
            else:
                parts.append(_CN_DIGITS[d] + _CN_UNITS[pos])
    return "".join(parts)


def _arabic_to_cn_token(num_str: str, *, is_year: bool = False, is_digit_seq: bool = False) -> str:
    if "." in num_str:
        ip, fp = num_str.split(".", 1)
        left = _int_to_cn_cardinal(int(ip)) if ip else "零"
        right = "".join(_CN_DIGITS[int(ch)] for ch in fp if ch.isdigit())
        return f"{left}点{right}"
    if is_year or is_digit_seq or (len(num_str) >= 2 and num_str.startswith("0")):
        return "".join(_CN_DIGITS[int(ch)] for ch in num_str if ch.isdigit())
    val = int(num_str)
    if val >= 100000000:
        return "".join(_CN_DIGITS[int(ch)] for ch in num_str if ch.isdigit())
    return _int_to_cn_cardinal(val)


def _canonicalize_cn_num_variant(ch: str) -> str:
    if ch in ("〇", "○"):
        return "零"
    if ch == "两":
        return "二"
    return ch


def _normalize_for_diff(text: str) -> tuple[str, list[int]]:
    """Keep CJK / ASCII alphanumeric characters with Chinese TN number normalization.

    Maps Arabic numerals (e.g. ``12月29日``, ``2026年``, ``3.5``) to canonical Chinese
    readings so ASR text-normalization differences do not inflate CER, while keeping
    a parallel index map back to original character positions in ``text``.
    """
    chars: list[str] = []
    index_map: list[int] = []
    n = len(text)
    i = 0
    while i < n:
        ch = text[i]
        if ch.isdigit():
            m = _NUM_RUN_RE.match(text, i)
            if m is not None:
                start, end = m.span()
                token = m.group(0)
                nxt = text[end] if end < n else ""
                prev = text[start - 1] if start > 0 else ""
                # Year like 2026年 or codes/phones >= 6 digits read digit-by-digit
                is_year = nxt == "年" and len(token) == 4 and "." not in token
                is_digit_seq = len(token) >= 6 and "." not in token
                # If preceded by '%' handle normally; convert Arabic run to canonical Chinese
                spoken = _arabic_to_cn_token(token, is_year=is_year, is_digit_seq=is_digit_seq)
                # Also handle "10点" etc. naturally via cardinal
                if prev in ("-", "−") and token:
                    pass
                for s_ch in spoken:
                    chars.append(_canonicalize_cn_num_variant(s_ch))
                    index_map.append(start)
                i = end
                continue
        if _KEEP_CHAR_RE.match(ch):
            chars.append(_canonicalize_cn_num_variant(ch.lower()))
            index_map.append(i)
        i += 1
    # Collapse common year reading "二千零二十六" vs "二零二六" when followed by 年
    norm = "".join(chars)
    return norm, index_map


def _normalize_for_diff_with_alt_year(text: str) -> tuple[str, list[int]]:
    return _normalize_for_diff(text)


def _compute_qa_report(
    expected_text: str,
    transcript: str,
    plugin_id: str,
) -> QAReport:
    norm_exp, exp_map = _normalize_for_diff(expected_text)
    norm_act, _ = _normalize_for_diff(transcript)
    # Collapse "百分之X" vs "X%" edge case (expected has % stripped)
    if "%" in expected_text and "百分之" in norm_act and "百分之" not in norm_exp:
        pct_exp = re.sub(r"(\d+(?:\.\d+)?)%", lambda m: f"百分之{m.group(1)}", expected_text)
        norm_exp, exp_map = _normalize_for_diff(pct_exp)

    if not norm_exp and not norm_act:
        return QAReport(
            status="pass",
            transcript=transcript,
            cer=0.0,
            diffs=[],
            checked_at=datetime.now(UTC),
            plugin_id=plugin_id,
        )

    matcher = difflib.SequenceMatcher(a=norm_exp, b=norm_act)
    diffs: list[WordDiffItem] = []
    edit_chars = 0

    for tag, i1, i2, j1, j2 in matcher.get_opcodes():
        if tag == "equal":
            continue
        edit_chars += max(i2 - i1, j2 - j1)
        if i1 < i2 and exp_map:
            start_orig = exp_map[i1]
            end_orig = exp_map[i2 - 1] + 1
            expected_slice = expected_text[start_orig:end_orig]
        else:
            if not exp_map:
                start_orig = 0
            elif i1 < len(exp_map):
                start_orig = exp_map[i1]
            else:
                start_orig = exp_map[-1] + 1
            end_orig = start_orig
            expected_slice = ""

        diffs.append(
            WordDiffItem(
                op=tag,
                expected=expected_slice,
                actual=norm_act[j1:j2],
                start_index=start_orig,
                end_index=end_orig,
            )
        )

    denom = max(1, len(norm_exp))
    cer = round(min(1.0, edit_chars / denom), 4)
    status = "pass" if (cer <= 0.0 or not diffs) else ("warning" if cer <= 0.15 else "fail")

    return QAReport(
        status=status,
        transcript=transcript,
        cer=cer,
        diffs=diffs,
        checked_at=datetime.now(UTC),
        plugin_id=plugin_id,
    )


class SiliconFlowASRQAPlugin(ASRQAPlugin):
    """SiliconFlow OpenAI-compatible ASR plugin (default: Qwen/Qwen3-ASR-1.7B)."""

    def __init__(
        self,
        plugin_id: str = "siliconflow-asr-qa",
        endpoint_url: str = SILICONFLOW_ASR_DEFAULT_ENDPOINT,
        api_key: str | None = None,
        auth_header: str = "Authorization",
        timeout_s: float = 60.0,
        config: dict[str, Any] | None = None,
        http_client: httpx.AsyncClient | None = None,
    ) -> None:
        super().__init__(plugin_id, config)
        self.endpoint_url = (endpoint_url or SILICONFLOW_ASR_DEFAULT_ENDPOINT).strip()
        self.api_key = (api_key or "").strip() or None
        self.auth_header = auth_header or "Authorization"
        self.timeout_s = float(timeout_s)
        self._http_client = http_client

    @property
    def model(self) -> str:
        raw = str(self.config.get("model") or "").strip()
        return raw or SILICONFLOW_ASR_DEFAULT_MODEL

    def _auth_headers(self) -> dict[str, str]:
        if not self.api_key:
            return {}
        key = self.api_key
        if self.auth_header.lower() == "authorization" and not key.lower().startswith("bearer "):
            return {self.auth_header: f"Bearer {key}"}
        return {self.auth_header: key}

    def _models_url(self) -> str:
        if "/v1/" in self.endpoint_url:
            base = self.endpoint_url.split("/v1/", 1)[0].rstrip("/")
            return f"{base}/v1/models"
        return SILICONFLOW_MODELS_ENDPOINT

    async def _load_audio_bytes(self, request: ASRQARequest) -> bytes:
        if request.audio_b64:
            raw = request.audio_b64.strip()
            if raw.startswith("data:") and "," in raw:
                raw = raw.split(",", 1)[1]
            return base64.b64decode(raw)
        if request.audio_url:
            if self._http_client is not None:
                resp = await self._http_client.get(request.audio_url, timeout=self.timeout_s)
                resp.raise_for_status()
                return resp.content
            async with httpx.AsyncClient(timeout=self.timeout_s, follow_redirects=True) as client:
                resp = await client.get(request.audio_url)
                resp.raise_for_status()
                return resp.content
        raise ValueError("SiliconFlow ASR requires either audio_b64 or audio_url")

    async def inspect(self, request: ASRQARequest) -> ASRQAResponse:
        if not self.api_key:
            raise RuntimeError("SiliconFlow API key is not configured")

        audio_bytes = await self._load_audio_bytes(request)
        if not audio_bytes:
            raise ValueError("Audio payload for SiliconFlow ASR is empty")

        filename, mime = _detect_audio_upload_meta(audio_bytes)
        model_name = str(request.params.get("model") or self.model).strip() or SILICONFLOW_ASR_DEFAULT_MODEL
        headers = self._auth_headers()
        # SiliconFlow strictly validates multipart fields on Qwen/Qwen3-ASR-1.7B:
        # send ONLY file + model (no response_format / language / timestamp_granularities).
        files = {"file": (filename, audio_bytes, mime)}
        data = {"model": model_name}

        last_exc: Exception | None = None
        resp: httpx.Response | None = None
        for attempt in range(3):
            try:
                if self._http_client is not None:
                    resp = await self._http_client.post(
                        self.endpoint_url,
                        headers=headers,
                        files=files,
                        data=data,
                        timeout=self.timeout_s,
                    )
                else:
                    async with httpx.AsyncClient(timeout=self.timeout_s) as client:
                        resp = await client.post(
                            self.endpoint_url,
                            headers=headers,
                            files=files,
                            data=data,
                        )
                if resp.status_code in (429, 500, 502, 503, 504) and attempt < 2:
                    await asyncio.sleep(0.5 * (attempt + 1))
                    continue
                break
            except httpx.HTTPError as exc:
                last_exc = exc
                if attempt < 2:
                    await asyncio.sleep(0.5 * (attempt + 1))
                    continue
                raise

        if resp is None:
            raise RuntimeError(f"SiliconFlow ASR request failed: {last_exc}")

        if resp.status_code >= 400:
            raise RuntimeError(
                f"SiliconFlow ASR HTTP {resp.status_code}: {resp.text[:300]}"
            )

        body = resp.json()
        transcript = str(body.get("text") or "").strip()
        report = _compute_qa_report(request.expected_text, transcript, self.plugin_id)
        return ASRQAResponse(
            qa_report=report,
            metadata={
                "provider": "siliconflow",
                "model": model_name,
                "raw_transcript": transcript,
            },
        )

    async def health_check(self) -> dict[str, Any]:
        if not self.api_key:
            return {
                "status": "unconfigured",
                "plugin_id": self.plugin_id,
                "provider": "siliconflow",
                "model": self.model,
                "error": "API Key 未配置",
            }
        models_url = self._models_url()
        try:
            if self._http_client is not None:
                resp = await self._http_client.get(
                    models_url,
                    headers=self._auth_headers(),
                    params={"type": "audio"},
                    timeout=15.0,
                )
            else:
                async with httpx.AsyncClient(timeout=15.0) as client:
                    resp = await client.get(
                        models_url,
                        headers=self._auth_headers(),
                        params={"type": "audio"},
                    )
            if 200 <= resp.status_code < 300:
                return {
                    "status": "ok",
                    "plugin_id": self.plugin_id,
                    "provider": "siliconflow",
                    "model": self.model,
                    "http_status": resp.status_code,
                }
            return {
                "status": "error",
                "plugin_id": self.plugin_id,
                "provider": "siliconflow",
                "model": self.model,
                "http_status": resp.status_code,
                "detail": resp.text[:240],
            }
        except Exception as exc:
            return {
                "status": "error",
                "plugin_id": self.plugin_id,
                "provider": "siliconflow",
                "model": self.model,
                "error": str(exc),
            }
