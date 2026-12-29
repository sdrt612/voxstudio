from __future__ import annotations

import base64
import importlib.util
import io
import math
import struct
import sys
import wave
from pathlib import Path

import httpx
import pytest
from fastapi.testclient import TestClient
from sqlalchemy import select

from vox_contracts import ASRQARequest, PluginCapability
from vox_plugin_sdk import (
    SILICONFLOW_ASR_DEFAULT_ENDPOINT,
    SILICONFLOW_ASR_DEFAULT_MODEL,
    SiliconFlowASRQAPlugin,
)


def _make_test_wav_bytes(
    *,
    sample_rate: int = 24000,
    channels: int = 2,
    duration_s: float = 0.6,
    freq_hz: float = 440.0,
) -> bytes:
    n_frames = int(sample_rate * duration_s)
    buf = io.BytesIO()
    with wave.open(buf, "wb") as wf:
        wf.setnchannels(channels)
        wf.setsampwidth(2)
        wf.setframerate(sample_rate)
        frames = bytearray()
        for i in range(n_frames):
            t = i / sample_rate
            tone = 0.35 * math.sin(2.0 * math.pi * freq_hz * t)
            # Slight deterministic ripple / side content for stereo separation test
            left = tone + 0.12 * math.sin(2.0 * math.pi * 1200.0 * t)
            right = tone - 0.12 * math.sin(2.0 * math.pi * 1200.0 * t)
            if channels == 1:
                val = int(max(-1.0, min(1.0, tone)) * 32767)
                frames += struct.pack("<h", val)
            else:
                l_val = int(max(-1.0, min(1.0, left)) * 32767)
                r_val = int(max(-1.0, min(1.0, right)) * 32767)
                frames += struct.pack("<hh", l_val, r_val)
        wf.writeframes(bytes(frames))
    return buf.getvalue()


def _load_audio_process_app():
    adapter_path = Path(__file__).resolve().parent.parent / "adapters" / "audio-process-adapter" / "server.py"
    spec = importlib.util.spec_from_file_location("vox_audio_process_adapter_test", adapter_path)
    assert spec is not None and spec.loader is not None
    mod = importlib.util.module_from_spec(spec)
    sys.modules[spec.name] = mod
    spec.loader.exec_module(mod)
    return mod.app


def _parse_multipart_field_names(content_type: str, raw_body: bytes) -> list[str]:
    marker = "boundary="
    assert marker in content_type, f"Missing boundary in {content_type}"
    boundary = content_type.split(marker, 1)[1].split(";", 1)[0].strip().strip('"')
    parts = raw_body.split(f"--{boundary}".encode())
    names: list[str] = []
    for part in parts:
        header_end = part.find(b"\r\n\r\n")
        if header_end == -1:
            continue
        headers_text = part[:header_end].decode("utf-8", errors="ignore")
        if 'name="' in headers_text:
            start = headers_text.index('name="') + len('name="')
            end = headers_text.index('"', start)
            names.append(headers_text[start:end])
    return names


@pytest.mark.asyncio
async def test_siliconflow_asr_strict_multipart_and_chinese_diff() -> None:
    captured: list[tuple[str, str, list[str], bytes]] = []
    responses = [
        {"text": "你好世界"},
        {"text": "欢迎收看广播剧！"},
    ]

    async def handler(request: httpx.Request) -> httpx.Response:
        raw = request.content
        ctype = request.headers.get("content-type", "")
        fields = _parse_multipart_field_names(ctype, raw)
        captured.append((str(request.url), request.headers.get("authorization", ""), fields, raw))
        payload = responses[len(captured) - 1]
        return httpx.Response(200, json=payload)

    wav_b64 = base64.b64encode(_make_test_wav_bytes(channels=1, duration_s=0.2)).decode("ascii")
    async with httpx.AsyncClient(transport=httpx.MockTransport(handler)) as client:
        plugin = SiliconFlowASRQAPlugin(
            plugin_id="siliconflow-asr-qa",
            endpoint_url=SILICONFLOW_ASR_DEFAULT_ENDPOINT,
            api_key="sk-test-dummy-not-real",
            config={"model": SILICONFLOW_ASR_DEFAULT_MODEL},
            http_client=client,
        )

        # 1) Punctuation-tolerant exact match
        res_ok = await plugin.inspect(ASRQARequest(expected_text="你好，世界！", audio_b64=wav_b64))
        assert res_ok.qa_report.status == "pass"
        assert res_ok.qa_report.cer == 0.0
        assert res_ok.qa_report.diffs == []

        # 2) Single character mismatch mapped back to original expected_text index
        res_diff = await plugin.inspect(ASRQARequest(expected_text="欢迎收听，广播剧。", audio_b64=wav_b64))
        assert res_diff.qa_report.cer > 0.0
        assert len(res_diff.qa_report.diffs) == 1
        d = res_diff.qa_report.diffs[0]
        assert d.op == "replace"
        assert d.expected == "听"
        assert d.actual == "看"
        assert res_diff.qa_report.transcript == "欢迎收看广播剧！"
        assert "欢迎收听，广播剧。"[d.start_index : d.end_index] == "听"

    assert len(captured) == 2
    for url, auth, fields, raw in captured:
        assert url == SILICONFLOW_ASR_DEFAULT_ENDPOINT
        assert auth == "Bearer sk-test-dummy-not-real"
        assert sorted(fields) == ["file", "model"]
        assert b"response_format" not in raw
        assert b"timestamp_granularities" not in raw
        assert SILICONFLOW_ASR_DEFAULT_MODEL.encode() in raw


def test_cpu_audio_process_adapter_real_ffmpeg() -> None:
    app = _load_audio_process_app()
    stereo_wav = _make_test_wav_bytes(sample_rate=24000, channels=2, duration_s=0.4)
    stereo_b64 = base64.b64encode(stereo_wav).decode("ascii")

    with TestClient(app) as client:
        hr = client.get("/health")
        assert hr.status_code == 200
        hdata = hr.json()
        assert hdata["status"] == "ok"
        assert hdata["engine"] == "ffmpeg"

        for op in ("denoise", "super_resolution", "stem_separation"):
            resp = client.post(
                "/process",
                json={
                    "operation": op,
                    "audio_b64": stereo_b64,
                    "target_sample_rate": 48000,
                },
            )
            assert resp.status_code == 200, f"{op} failed: {resp.text}"
            body = resp.json()
            assert body["operation"] == op
            assert body["sample_rate"] == 48000
            assert body["bit_depth"] == 24
            out_bytes = base64.b64decode(body["output_audio_b64"])
            assert out_bytes[:4] == b"RIFF"
            with wave.open(io.BytesIO(out_bytes), "rb") as wf:
                assert wf.getframerate() == 48000
                assert wf.getsampwidth() == 3  # 24-bit PCM
                assert wf.getnframes() > 0

            if op == "stem_separation":
                stems = body["stems_b64"]
                assert "vocals" in stems and "accompaniment" in stems
                for stem_name in ("vocals", "accompaniment"):
                    sbytes = base64.b64decode(stems[stem_name])
                    assert sbytes[:4] == b"RIFF"
                    with wave.open(io.BytesIO(sbytes), "rb") as wf:
                        assert wf.getframerate() == 48000
                        assert wf.getsampwidth() == 3
                        assert wf.getnframes() > 0


@pytest.mark.asyncio
async def test_siliconflow_preset_encryption_and_real_over_mock_routing(tmp_path: Path, monkeypatch) -> None:
    from app.core.config import Settings
    from app.main import create_app
    from app.models.tables import PluginConfigRow

    settings = Settings(
        app_env="test",
        database_url=f"sqlite+aiosqlite:///{tmp_path / 'sf_preset.db'}",
        storage_backend="memory",
        limiter_backend="memory",
        enable_builtin_mocks=True,
        auth_mode="single_user",
        auto_seed_default_admin=False,
        plugin_secret_key="test-sf-strong-secret-key-for-fernet-encryption-999",
    )
    app = create_app(settings)

    async def fake_health(self):
        return {"status": "ok", "plugin_id": self.plugin_id, "provider": "siliconflow", "model": self.model}

    monkeypatch.setattr(SiliconFlowASRQAPlugin, "health_check", fake_health)

    raw_dummy_key = "sk-unit-test-secret-value-xyz"
    async with app.router.lifespan_context(app):
        async with httpx.AsyncClient(
            transport=httpx.ASGITransport(app=app),
            base_url="http://testserver",
        ) as client:
            resp = await client.post(
                "/api/v1/plugins/presets/siliconflow/api-key",
                json={"api_key": raw_dummy_key, "model": "Qwen/Qwen3-ASR-1.7B", "enable": True},
            )
            assert resp.status_code == 200, resp.text
            data = resp.json()
            assert data["configured"] is True
            assert data["enabled"] is True
            assert data["health"]["status"] == "ok"
            assert data["plugin"]["plugin_id"] == "siliconflow-asr-qa"
            assert data["plugin"]["has_api_key"] is True

        # Confirm key is Fernet-encrypted in DB (never stored in plaintext) and routing prefers real over mock
        async with app.state.session_factory() as session:
            row = (
                await session.execute(
                    select(PluginConfigRow).where(PluginConfigRow.plugin_id == "siliconflow-asr-qa")
                )
            ).scalar_one()
            assert row.api_key is not None
            assert raw_dummy_key not in row.api_key
            assert row.api_key.startswith("enc:v1:")

            registry = app.state.plugin_registry
            for _ in range(10):
                picked = await registry.resolve_plugin_row(session, PluginCapability.ASR_QA, plugin_id=None)
                assert picked.plugin_id == "siliconflow-asr-qa"

            explicit_mock = await registry.resolve_plugin_row(
                session, PluginCapability.ASR_QA, plugin_id="mock-asr-qa"
            )
            assert explicit_mock.plugin_id == "mock-asr-qa"


@pytest.mark.asyncio
async def test_media_search_skips_jimeng_seed_music_and_review_409_is_chinese(tmp_path: Path) -> None:
    from app.core.config import Settings
    from app.main import create_app
    from vox_contracts import PluginConfigUpdate

    settings = Settings(
        app_env="test",
        database_url=f"sqlite+aiosqlite:///{tmp_path / 'routing_and_review.db'}",
        storage_backend="memory",
        limiter_backend="memory",
        enable_builtin_mocks=True,
        auth_mode="single_user",
        auto_seed_default_admin=False,
        plugin_secret_key="test-routing-strong-secret-key-for-e2e-fix-123456",
    )
    app = create_app(settings)

    async with app.router.lifespan_context(app):
        async with app.state.session_factory() as session:
            registry = app.state.plugin_registry
            await registry.seed_builtin_presets(session)
            await registry.update_plugin(session, "jimeng-seed-music", PluginConfigUpdate(enabled=True))
            # Default MEDIA_SEARCH auto-routing MUST skip jimeng-seed-music (explicit_only)
            for _ in range(10):
                picked = await registry.resolve_plugin_row(session, PluginCapability.MEDIA_SEARCH, plugin_id=None)
                assert picked.plugin_id == "mock-media-search"
            # Explicit selection still works
            explicit = await registry.resolve_plugin_row(
                session, PluginCapability.MEDIA_SEARCH, plugin_id="jimeng-seed-music"
            )
            assert explicit.plugin_id == "jimeng-seed-music"

        async with httpx.AsyncClient(
            transport=httpx.ASGITransport(app=app),
            base_url="http://testserver",
        ) as client:
            pr = await client.post("/api/v1/projects", json={"title": "门禁测试", "mode": "radio_drama"})
            assert pr.status_code == 201
            ep_id = pr.json()["episodes"][0]["episode_id"]
            ann = await client.post(
                f"/api/v1/review/episodes/{ep_id}/annotations",
                json={"comment": "需要修改", "timestamp_ms": 0, "reviewer_name": "测试员"},
            )
            assert ann.status_code == 201
            adv = await client.post(f"/api/v1/review/episodes/{ep_id}/advance-stage", json={})
            assert adv.status_code == 409
            detail = adv.json()["detail"]
            assert "一审" in detail
            assert "review_1" not in detail
