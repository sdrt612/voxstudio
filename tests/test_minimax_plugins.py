from __future__ import annotations

import json
from pathlib import Path

import httpx
import pytest

from app.core.config import Settings
from app.core.security import is_encrypted_secret
from app.main import create_app
from app.models.tables import PluginConfigRow
from app.plugins.limiter import InMemoryConcurrencyLimiter
from app.services.storage import InMemoryStorageService
from vox_contracts import LLMChatMessage, LLMRequest, PinyinOverride, TTSRequest
from vox_plugin_sdk import (
    MiniMaxLLMPlugin,
    MiniMaxTTSPlugin,
)
from vox_plugin_sdk.mocks.audio_gen import generate_pcm24_wav_bytes


def _make_test_app(tmp_path: Path):
    settings = Settings(
        app_env="test",
        database_url=f"sqlite+aiosqlite:///{tmp_path / 'minimax_test.db'}",
        storage_backend="memory",
        limiter_backend="memory",
        enable_builtin_mocks=True,
    )
    return create_app(
        settings=settings,
        storage=InMemoryStorageService(),
        limiter=InMemoryConcurrencyLimiter(),
    )


async def test_minimax_llm_request_response_and_think_strip() -> None:
    seen: list[tuple[str, dict, dict]] = []

    def handler(request: httpx.Request) -> httpx.Response:
        seen.append((str(request.url), dict(request.headers), json.loads(request.content.decode())))
        return httpx.Response(
            200,
            json={
                "model": "MiniMax-M2.5",
                "choices": [
                    {
                        "message": {
                            "role": "assistant",
                            "content": (
                                "<think>先分析场次与角色</think>\n"
                                "```json\n"
                                '{"scenes": [{"scene_id": "s1", "title": "夜航灯塔", "lines": []}]}\n'
                                "```"
                            ),
                        }
                    }
                ],
                "usage": {"prompt_tokens": 12, "completion_tokens": 34, "total_tokens": 46},
            },
        )

    client = httpx.AsyncClient(transport=httpx.MockTransport(handler))
    plugin = MiniMaxLLMPlugin(
        plugin_id="minimax-llm",
        endpoint_url="https://api.minimax.cn/v1",
        api_key="mm-test-secret",
        http_client=client,
    )
    try:
        res = await plugin.complete(
            LLMRequest(
                messages=[LLMChatMessage(role="user", content="拆解剧本")],
                temperature=0.0,  # should clamp to 0.01 for MiniMax
                response_schema={"type": "object"},
            )
        )
    finally:
        await client.aclose()

    assert len(seen) == 1
    url, headers, body = seen[0]
    assert url == "https://api.minimax.cn/v1/chat/completions"
    assert headers["authorization"] == "Bearer mm-test-secret"
    assert body["model"] == "MiniMax-M2.5"
    assert body["temperature"] == 0.01
    assert body["reasoning_effort"] == "low"
    assert body["response_format"] == {"type": "json_object"}
    assert "<think>" not in res.content
    assert res.parsed_json == {"scenes": [{"scene_id": "s1", "title": "夜航灯塔", "lines": []}]}
    assert res.usage == {"prompt_tokens": 12, "completion_tokens": 34, "total_tokens": 46}


async def test_minimax_llm_health_missing_key_and_error_hint() -> None:
    no_key_plugin = MiniMaxLLMPlugin(plugin_id="minimax-llm", api_key=None)
    try:
        health = await no_key_plugin.health_check()
        assert health["status"] == "missing_api_key"
        with pytest.raises(ValueError, match="API Key"):
            await no_key_plugin.complete(LLMRequest(messages=[LLMChatMessage(role="user", content="hi")]))
    finally:
        await no_key_plugin.close()

    def err_handler(request: httpx.Request) -> httpx.Response:
        return httpx.Response(
            401,
            json={"base_resp": {"status_code": 1004, "status_msg": "login fail"}},
        )

    client = httpx.AsyncClient(transport=httpx.MockTransport(err_handler))
    plugin = MiniMaxLLMPlugin(plugin_id="minimax-llm", api_key="bad-key", http_client=client)
    try:
        with pytest.raises(RuntimeError, match="1004"):
            await plugin.complete(LLMRequest(messages=[LLMChatMessage(role="user", content="hi")]))
    finally:
        await client.aclose()


async def test_minimax_tts_payload_hex_decode_and_pronunciation_dict() -> None:
    sample_wav = generate_pcm24_wav_bytes(duration_ms=420, sample_rate=44100, freq_hz=330.0)
    seen: list[tuple[str, dict, dict]] = []

    def handler(request: httpx.Request) -> httpx.Response:
        seen.append((str(request.url), dict(request.headers), json.loads(request.content.decode())))
        return httpx.Response(
            200,
            json={
                "data": {"audio": sample_wav.hex(), "status": 2},
                "extra_info": {
                    "audio_length": 420,
                    "audio_sample_rate": 44100,
                    "audio_format": "wav",
                    "usage_characters": 7,
                },
                "trace_id": "trace-minimax-001",
                "base_resp": {"status_code": 0, "status_msg": "success"},
            },
        )

    client = httpx.AsyncClient(transport=httpx.MockTransport(handler))
    plugin = MiniMaxTTSPlugin(
        plugin_id="minimax-tts",
        endpoint_url="https://api.minimax.cn",
        api_key="mm-tts-secret",
        config={"model": "speech-2.8-hd", "default_voice_id": "male-qn-qingse"},
        http_client=client,
    )
    try:
        res = await plugin.synthesize(
            TTSRequest(
                text="我要去重庆出差",
                voice_id="asset-internal-123",  # must fall back to default_voice_id
                emotion_tag="急促",
                speed_factor=1.15,
                sample_rate=48000,  # clamps to 44100
                pinyin_overrides=[PinyinOverride(char_index=3, text="重", pinyin="chong2")],
            )
        )
    finally:
        await client.aclose()

    assert len(seen) == 1
    url, headers, body = seen[0]
    assert url == "https://api.minimax.cn/v1/t2a_v2"
    assert headers["authorization"] == "Bearer mm-tts-secret"
    assert body["model"] == "speech-2.8-hd"
    assert body["voice_setting"]["voice_id"] == "male-qn-qingse"
    assert body["voice_setting"]["emotion"] == "fearful"
    assert body["voice_setting"]["speed"] == 1.15
    assert body["audio_setting"] == {"sample_rate": 44100, "format": "wav", "channel": 1}
    assert body["pronunciation_dict"] == {"tone": ["重/(chong2)"]}
    assert body["output_format"] == "hex"
    assert res.audio_b64 is not None
    assert res.duration_ms == 420
    assert res.sample_rate == 44100
    assert res.metadata["format"] == "wav"


async def test_minimax_tts_base_resp_error_and_missing_key() -> None:
    no_key = MiniMaxTTSPlugin(plugin_id="minimax-tts", api_key=None)
    try:
        hc = await no_key.health_check()
        assert hc["status"] == "missing_api_key"
    finally:
        await no_key.close()

    def err_handler(request: httpx.Request) -> httpx.Response:
        return httpx.Response(
            200,
            json={"base_resp": {"status_code": 1004, "status_msg": "login fail"}},
        )

    client = httpx.AsyncClient(transport=httpx.MockTransport(err_handler))
    plugin = MiniMaxTTSPlugin(plugin_id="minimax-tts", api_key="bad", http_client=client)
    try:
        with pytest.raises(RuntimeError, match="1004"):
            await plugin.synthesize(TTSRequest(text="测试"))
    finally:
        await client.aclose()


async def test_minimax_tts_retries_on_1002_rpm_limit() -> None:
    calls = 0
    sample_wav = generate_pcm24_wav_bytes(duration_ms=200, sample_rate=32000)

    def handler(request: httpx.Request) -> httpx.Response:
        nonlocal calls
        calls += 1
        if calls == 1:
            return httpx.Response(200, json={"base_resp": {"status_code": 1002, "status_msg": "rate limit exceeded(RPM)"}})
        return httpx.Response(
            200,
            json={
                "data": {"audio": sample_wav.hex(), "status": 2},
                "extra_info": {"audio_length": 200, "audio_sample_rate": 32000, "audio_format": "wav"},
                "base_resp": {"status_code": 0, "status_msg": "success"},
            },
        )

    client = httpx.AsyncClient(transport=httpx.MockTransport(handler))
    plugin = MiniMaxTTSPlugin(plugin_id="minimax-tts", api_key="ok", max_retries=2, http_client=client)
    try:
        res = await plugin.synthesize(TTSRequest(text="限流重试测试"))
    finally:
        await client.aclose()
    assert calls == 2
    assert res.duration_ms == 200


async def test_minimax_quick_key_api_encrypts_and_enables_both_plugins(tmp_path: Path) -> None:
    app = _make_test_app(tmp_path)
    async with app.router.lifespan_context(app):
        transport = httpx.ASGITransport(app=app)
        async with httpx.AsyncClient(transport=transport, base_url="http://test") as client:
            # Presets seeded disabled with no key
            llm_pre = (await client.get("/api/v1/plugins/minimax-llm")).json()
            tts_pre = (await client.get("/api/v1/plugins/minimax-tts")).json()
            assert llm_pre["enabled"] is False and llm_pre["has_api_key"] is False
            assert tts_pre["enabled"] is False and tts_pre["has_api_key"] is False

            # Empty key rejected
            empty_resp = await client.post("/api/v1/plugins/presets/minimax/api-key", json={"api_key": "   "})
            assert empty_resp.status_code == 400

            # Health check without key returns missing_api_key cleanly
            hc_llm = (await client.post("/api/v1/plugins/minimax-llm/health")).json()
            hc_tts = (await client.post("/api/v1/plugins/minimax-tts/health")).json()
            assert hc_llm["status"] == "missing_api_key"
            assert hc_tts["status"] == "missing_api_key"

            # Save one API key for both plugins
            secret_token = "sk-minimax-demo-key-999"
            save_resp = await client.post(
                "/api/v1/plugins/presets/minimax/api-key",
                json={"api_key": secret_token, "enable": True},
            )
            assert save_resp.status_code == 200
            assert secret_token not in save_resp.text
            data = save_resp.json()
            assert data["configured"] is True
            assert {p["plugin_id"] for p in data["plugins"]} == {"minimax-llm", "minimax-tts"}
            assert all(p["enabled"] is True and p["has_api_key"] is True for p in data["plugins"])

        # Confirm Fernet encryption in DB & correct SDK adapter instantiation
        async with app.state.session_factory() as session:
            llm_row = await session.get(PluginConfigRow, "minimax-llm")
            tts_row = await session.get(PluginConfigRow, "minimax-tts")
            assert llm_row is not None and is_encrypted_secret(llm_row.api_key)
            assert tts_row is not None and is_encrypted_secret(tts_row.api_key)
            assert llm_row.api_key != secret_token
            assert tts_row.api_key != secret_token
            inst_llm = app.state.plugin_registry.instantiate_plugin(llm_row)
            inst_tts = app.state.plugin_registry.instantiate_plugin(tts_row)
            assert isinstance(inst_llm, MiniMaxLLMPlugin)
            assert isinstance(inst_tts, MiniMaxTTSPlugin)
            assert inst_llm.api_key == secret_token
            assert inst_tts.api_key == secret_token
            await inst_llm.close()
            await inst_tts.close()
