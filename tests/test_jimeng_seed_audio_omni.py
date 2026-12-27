"""Unit & integration tests for Jimeng CLI Bridge Adapter and Dual-Paradigm (seed_audio_omni vs per_line) workflow.

All CLI subprocess calls are 100% mocked — ZERO credits consumed.
"""
from __future__ import annotations

import base64
import importlib.util
from pathlib import Path
from typing import Any

import pytest
from fastapi.testclient import TestClient

from vox_plugin_sdk.mocks.audio_gen import generate_pcm24_wav_bytes


def _load_jimeng_adapter():
    adapter_path = Path(__file__).resolve().parent.parent / "adapters" / "jimeng-cli-adapter" / "server.py"
    spec = importlib.util.spec_from_file_location("jimeng_cli_adapter_server", adapter_path)
    assert spec and spec.loader
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    return mod


def test_jimeng_adapter_health_and_catalog(monkeypatch: pytest.MonkeyPatch) -> None:
    mod = _load_jimeng_adapter()
    mod._HEALTH_CACHE = None
    mod._CATALOG_CACHE = None

    async def fake_run_cli(*args: str, timeout_s: float = 120.0):
        if args[0] == "version":
            return 0, {"ok": True, "data": {"version": "1.6.1"}}, "", ""
        if args[:2] == ("auth", "account"):
            return (
                0,
                {
                    "ok": True,
                    "data": {
                        "displayName": "TestUser",
                        "availableCredits": "10100",
                        "isVip": True,
                        "vipLevel": "maestro",
                    },
                },
                "",
                "",
            )
        if args[:3] == ("model", "ls", "--type"):
            return (
                0,
                {
                    "ok": True,
                    "data": {
                        "items": [
                            {"model": "seed_audio_v1_5", "displayName": "Seed Audio 1.5"},
                            {"model": "seed_music_1.0", "displayName": "SeedMusic 1.0 Preview"},
                        ]
                    },
                },
                "",
                "",
            )
        if args[:2] == ("voice", "ls"):
            return (
                0,
                {
                    "ok": True,
                    "data": {
                        "models": {
                            "seed_audio_v1_5": {
                                "items": [{"voiceId": "v-1", "voiceName": "低音炮", "previewAvailable": True}],
                                "hasMore": False,
                            }
                        }
                    },
                },
                "",
                "",
            )
        raise AssertionError(f"Unexpected CLI args: {args}")

    monkeypatch.setattr(mod, "run_cli", fake_run_cli)
    client = TestClient(mod.app)

    hr = client.get("/health")
    assert hr.status_code == 200
    hdata = hr.json()
    assert hdata["status"] == "ok"
    assert hdata["cli_version"] == "1.6.1"
    assert hdata["account"]["available_credits"] == "10100"

    cr = client.get("/catalog")
    assert cr.status_code == 200
    cdata = cr.json()
    assert cdata["default_tts_model"] == "seed_audio_v1_5"
    assert cdata["default_music_model"] == "seed_music_1.0"
    assert cdata["voice_count"] == 1


def test_jimeng_adapter_omni_dubbing_char_refs_and_recovery(monkeypatch: pytest.MonkeyPatch) -> None:
    mod = _load_jimeng_adapter()
    mod._CACHE_PROJECT_ID = "proj-uuid-test"
    mod._UPLOAD_CACHE.clear()
    calls: list[tuple[str, ...]] = []
    sample_wav = generate_pcm24_wav_bytes(duration_ms=600, freq_hz=220.0, amplitude=0.2)

    async def fake_run_cli(*args: str, timeout_s: float = 120.0):
        calls.append(args)
        if args[:2] == ("resource", "upload"):
            return 0, {"ok": True, "data": {"resourceId": "res-chenmo-001"}}, "", ""
        if args[:3] == ("node", "create", "audio"):
            # Simulate exit code 20 (wait interrupted) -> adapter MUST call `operation wait` instead of re-creating
            return 20, {"ok": False, "error": {"code": 20, "message": "wait timed out"}}, "", ""
        if args[:2] == ("operation", "wait"):
            return (
                0,
                {
                    "ok": True,
                    "data": {
                        "nodeId": "node-123",
                        "resources": [{"resourceId": "res-output-999"}],
                    },
                },
                "",
                "",
            )
        if args[:2] == ("resource", "download"):
            if "--url-only" in args:
                return (
                    0,
                    {"ok": True, "data": {"downloadUrl": "https://cdn.example.test/res-output-999.wav"}},
                    "",
                    "",
                )
            out_idx = args.index("--output") + 1
            Path(args[out_idx]).write_bytes(sample_wav)
            return 0, {"ok": True, "data": {"bytes": len(sample_wav)}}, "", ""
        raise AssertionError(f"Unexpected CLI args: {args}")

    async def fake_fetch_url_bytes(url: str) -> bytes:
        assert url == "https://cdn.example.test/res-output-999.wav"
        return sample_wav

    monkeypatch.setattr(mod, "run_cli", fake_run_cli)
    monkeypatch.setattr(mod, "_fetch_url_bytes", fake_fetch_url_bytes)
    client = TestClient(mod.app)

    resp = client.post(
        "/synthesize",
        json={
            "text": "陈默{{char:陈默}}（沉稳）：茶水凉透了。",
            "params": {
                "mode": "omni_scene",
                "scenario": "omni-dubbing",
                "reference_audios": [
                    {"name": "陈默", "audio_b64": base64.b64encode(sample_wav).decode("ascii")}
                ],
            },
        },
    )
    assert resp.status_code == 200, resp.text
    body = resp.json()
    assert body["metadata"]["scenario"] == "omni-dubbing"
    assert body["metadata"]["resource_id"] == "res-output-999"
    assert body["metadata"]["bound_char_refs"] == ["陈默"]

    create_calls = [c for c in calls if c[:3] == ("node", "create", "audio")]
    wait_calls = [c for c in calls if c[:2] == ("operation", "wait")]
    assert len(create_calls) == 1, "MUST NOT re-submit create on exit code 20!"
    assert len(wait_calls) == 1
    prompt_idx = create_calls[0].index("--prompt") + 1
    assert "{{res:res-chenmo-001}}" in create_calls[0][prompt_idx]
    assert "--ref" in create_calls[0]
    assert "res:res-chenmo-001" in create_calls[0]


def test_jimeng_adapter_credit_ceiling_returns_402_and_music_bounds(monkeypatch: pytest.MonkeyPatch) -> None:
    mod = _load_jimeng_adapter()
    mod._CACHE_PROJECT_ID = "proj-uuid-test"

    async def fake_run_cli(*args: str, timeout_s: float = 120.0):
        if args[:3] == ("node", "create", "audio"):
            return (
                10,
                {
                    "ok": False,
                    "error": {"code": 40018, "message": "approval required"},
                    "creditConfirmation": {"minimumCreditCeiling": 120},
                    "partialData": {"items": [{"nodeId": "node-q1", "submitId": "sub-q1"}]},
                },
                "",
                "",
            )
        raise AssertionError(f"Unexpected CLI args: {args}")

    monkeypatch.setattr(mod, "run_cli", fake_run_cli)
    client = TestClient(mod.app)

    # Credit gate returns 402 with exact minimumCreditCeiling
    r_quote = client.post("/synthesize", json={"text": "测试短句", "voice_id": "v-1"})
    assert r_quote.status_code == 402
    assert r_quote.json()["detail"]["minimumCreditCeiling"] == 120

    # Music duration below 30s rejected by validation before calling CLI
    r_bad_dur = client.post("/generate-music", json={"prompt": "悬疑钢琴", "duration_s": 10})
    assert r_bad_dur.status_code == 422

    # Passive search NEVER triggers CLI / credit spending
    r_search = client.post("/search", json={"query": "雨夜悬疑"})
    assert r_search.status_code == 200
    assert r_search.json()["hits"] == []


async def test_dual_paradigm_ai_director_omni_vs_per_line(tmp_path: Path) -> None:
    import httpx
    from app.core.config import Settings
    from app.main import create_app
    from app.plugins.limiter import InMemoryConcurrencyLimiter
    from app.services.storage import InMemoryStorageService

    settings = Settings(
        app_env="test",
        database_url=f"sqlite+aiosqlite:///{tmp_path / 'jimeng_test.db'}",
        storage_backend="memory",
        limiter_backend="memory",
        enable_builtin_mocks=True,
    )
    app = create_app(
        settings=settings,
        storage=InMemoryStorageService(),
        limiter=InMemoryConcurrencyLimiter(),
    )

    async with app.router.lifespan_context(app):
        transport = httpx.ASGITransport(app=app)
        async with httpx.AsyncClient(transport=transport, base_url="http://test") as client:
            # Configure Jimeng preset (disabled check skipped; we verify endpoint updates both presets)
            cfg_res = await client.post(
                "/api/v1/plugins/presets/jimeng/configure",
                json={
                    "endpoint_url": "https://example.invalid:9105",
                    "enable": False,
                    "max_credits_tts": 45,
                    "max_credits_music": 90,
                },
            )
            assert cfg_res.status_code == 200, cfg_res.text
            assert {p["plugin_id"] for p in cfg_res.json()["plugins"]} == {"jimeng-seed-audio", "jimeng-seed-music"}

            proj = (
                await client.post(
                    "/api/v1/projects",
                    json={"title": "Omni测试剧", "mode": "radio_drama", "initial_episode_title": "EP1"},
                )
            ).json()
            ep_id = proj["episodes"][0]["episode_id"]

            # Segment a multi-character scene with SFX cues
            seg = await client.post(
                f"/api/v1/episodes/{ep_id}/script/segment",
                json={
                    "raw_text": "陈默：推开木门，里面黑漆漆的。\n林夏：听，有钟声和脚步声！\n周明远：别动，外面在下雨。",
                    "production_mode": "seed_audio_omni",
                },
            )
            assert seg.status_code == 200, seg.text

            # Generate canvas in seed_audio_omni mode -> 1 packed multi-character node + SeedMusic BGM (no redundant SFX nodes)
            omni_res = await client.post(
                f"/api/v1/episodes/{ep_id}/canvas/ai-generate",
                json={"generation_mode": "seed_audio_omni", "auto_bind_assets": False},
            )
            assert omni_res.status_code == 200, omni_res.text
            odata = omni_res.json()
            assert odata["stats"]["generation_mode"] == "seed_audio_omni"
            assert odata["stats"]["omni_blocks"] >= 1
            assert odata["stats"]["sfx_nodes"] == 0
            nodes = odata["canvas"]["nodes"]
            omni_takes = [n for n in nodes if n["type"] == "take_compare_node"]
            assert len(omni_takes) == odata["stats"]["omni_blocks"]
            assert omni_takes[0]["data"]["generation_mode"] == "omni_scene"
            assert omni_takes[0]["data"]["sfx_embedded"] is True
            assert omni_takes[0]["data"]["preferred_tts_plugin_id"] == "jimeng-seed-audio"
            bgm_nodes = [n for n in nodes if n["type"] == "music_sfx_node" and n["data"]["track_type"] == "bgm"]
            assert bgm_nodes
            assert bgm_nodes[0]["data"]["music_plugin_id"] == "jimeng-seed-music"
            assert 30 <= bgm_nodes[0]["data"]["music_duration_s"] <= 360

            # Switch back to per_line mode -> classic per-line take nodes intact
            per_res = await client.post(
                f"/api/v1/episodes/{ep_id}/canvas/ai-generate",
                json={"generation_mode": "per_line", "auto_bind_assets": False},
            )
            assert per_res.status_code == 200, per_res.text
            pdata = per_res.json()
            assert pdata["stats"]["generation_mode"] == "per_line"
            assert pdata["stats"]["takes"] >= 3
