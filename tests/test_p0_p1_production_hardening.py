from __future__ import annotations

import asyncio
import base64
import importlib.util
from pathlib import Path
from typing import Any

import httpx
import pytest
from sqlalchemy import select

from app.core.config import Settings
from app.core.security import (
    SSRFBlockedError,
    is_encrypted_secret,
    validate_external_url,
)
from app.main import create_app
from app.models.tables import AuditLogRow, PluginConfigRow, PluginUsageLogRow
from vox_contracts import (
    AssetKind,
    AudioClip,
    LoudnessPreset,
    PluginCapability,
    PluginConfigCreate,
    PluginProviderType,
    TimelineJSON,
    TimelineTrack,
    TrackType,
)
from vox_media_worker.app import ingest_asset_task, render_timeline_task
from vox_media_worker.renderer import render_timeline
from vox_plugin_sdk.mocks.audio_gen import generate_pcm24_wav_bytes

ROOT = Path(__file__).resolve().parent.parent


def _make_app(tmp_path: Path, **overrides: Any):
    params: dict[str, Any] = {
        "database_url": f"sqlite+aiosqlite:///{tmp_path / 'hardening.db'}",
        "storage_backend": "memory",
        "limiter_backend": "memory",
        "enable_builtin_mocks": True,
        "celery_broker_enabled": False,
        "plugin_secret_key": "test-secret-key-for-fernet-and-jwt-0123456789",
    }
    params.update(overrides)
    return create_app(settings=Settings(**params))


def _load_adapter_module(rel_path: str, module_name: str):
    path = ROOT / rel_path
    spec = importlib.util.spec_from_file_location(module_name, path)
    assert spec and spec.loader
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    return mod


async def _wait_for_job(client: httpx.AsyncClient, job_id: str, timeout_s: float = 15.0) -> dict[str, Any]:
    loop = asyncio.get_running_loop()
    deadline = loop.time() + timeout_s
    while loop.time() < deadline:
        resp = await client.get(f"/api/v1/jobs/{job_id}")
        assert resp.status_code == 200, resp.text
        data = resp.json()
        if data["status"] in {"succeeded", "failed"}:
            return data
        await asyncio.sleep(0.05)
    raise AssertionError(f"Job {job_id} did not complete within {timeout_s}s")


async def test_async_jobs_pipeline_and_worker_tasks(tmp_path: Path, monkeypatch) -> None:
    app = _make_app(tmp_path)
    async with app.router.lifespan_context(app):
        transport = httpx.ASGITransport(app=app)
        async with httpx.AsyncClient(transport=transport, base_url="http://test") as client:
            proj = (
                await client.post("/api/v1/projects", json={"title": "异步管线测试", "mode": "radio_drama"})
            ).json()
            pid = proj["project_id"]
            ep_id = proj["episodes"][0]["episode_id"]

            seg = (
                await client.post(
                    f"/api/v1/episodes/{ep_id}/script/segment",
                    json={"raw_text": "旁白：深夜电台开播。\n林默：信号接通了。"},
                )
            ).json()
            lines = seg["script_ir"]["scenes"][0]["lines"]

            # 1) Batch TTS async job
            batch_resp = await client.post(
                f"/api/v1/episodes/{ep_id}/script/synthesize-all",
                json={"only_missing": True, "tts_plugin_id": "mock-tts", "run_asr_qa": True, "async_mode": True},
            )
            assert batch_resp.status_code == 202, batch_resp.text
            batch_done = await _wait_for_job(client, batch_resp.json()["job_id"])
            assert batch_done["status"] == "succeeded", batch_done
            assert batch_done["result"]["synthesized_count"] == len(lines)

            ir = batch_done["result"]["script_ir"]
            a1 = ir["scenes"][0]["lines"][0]["takes"][0]["media_asset_id"]
            a2 = ir["scenes"][0]["lines"][1]["takes"][0]["media_asset_id"]

            tl_payload = {
                "episode_id": ep_id,
                "loudness_preset": "broadcast_ebu",
                "tracks": [
                    {
                        "track_id": "trk-main",
                        "name": "主对白",
                        "track_type": "dialogue_main",
                        "clips": [
                            {"clip_id": "c1", "media_asset_id": a1, "start_ms": 0, "duration_ms": 800, "fade_in_ms": 10, "fade_out_ms": 10},
                            {"clip_id": "c2", "media_asset_id": a2, "start_ms": 900, "duration_ms": 800, "fade_in_ms": 10, "fade_out_ms": 10},
                        ],
                    }
                ],
            }
            await client.put(f"/api/v1/episodes/{ep_id}/timeline", json=tl_payload)

            # 2) Render timeline async job
            rnd_resp = await client.post(
                "/api/v1/render/timeline",
                json={"timeline": tl_payload, "project_id": pid, "output_name": "async_master", "async_mode": True},
            )
            assert rnd_resp.status_code == 202, rnd_resp.text
            rnd_done = await _wait_for_job(client, rnd_resp.json()["job_id"])
            assert rnd_done["status"] == "succeeded", rnd_done
            assert rnd_done["result"]["media_asset"]["kind"] == "export_master"

            # 3) Export DAW async job
            daw_resp = await client.post(
                "/api/v1/render/export-daw",
                json={"timeline": tl_payload, "project_id": pid, "project_title": "async_daw", "formats": ["rpp", "sesx"], "async_mode": True},
            )
            assert daw_resp.status_code == 202, daw_resp.text
            daw_done = await _wait_for_job(client, daw_resp.json()["job_id"])
            assert daw_done["status"] == "succeeded", daw_done
            assert daw_done["result"]["zip_download_path"].endswith("bundle.zip")

            # 4) QA async job — should inspect latest_master instead of re-normalizing
            qa_resp = await client.post(
                f"/api/v1/agents/episodes/{ep_id}/qa-report",
                json={"measure_loudness": True, "async_mode": True},
            )
            assert qa_resp.status_code == 202, qa_resp.text
            qa_done = await _wait_for_job(client, qa_resp.json()["job_id"])
            assert qa_done["status"] == "succeeded", qa_done
            assert qa_done["result"]["loudness"]["source"] == "latest_master"

            # 5) Raw mix QA mode skips loudness normalization
            raw_qa = await client.post(
                f"/api/v1/agents/episodes/{ep_id}/qa-report",
                json={"measure_loudness": True, "check_raw_mix": True},
            )
            assert raw_qa.status_code == 200, raw_qa.text
            assert raw_qa.json()["loudness"]["source"] == "raw_mix"

    # 6) Direct Celery worker task test using raw_s3_key (temp key deleted) & external_fx_configs
    import vox_media_worker.app as worker_app_mod

    store: dict[str, bytes] = {}

    class _MemWorkerStorage:
        async def upload_bytes(self, key: str, data: bytes, content_type: str = "application/octet-stream") -> str:
            store[key] = data
            return key

        async def download_bytes(self, key: str) -> bytes:
            return store[key]

        async def delete_object(self, key: str) -> None:
            store.pop(key, None)

    monkeypatch.setattr(worker_app_mod, "_create_rustfs_storage", lambda: _MemWorkerStorage())
    raw_wav = generate_pcm24_wav_bytes(duration_ms=500, freq_hz=330.0, amplitude=0.2)
    store["tmp/ingest/asset-w1.wav"] = raw_wav

    ingested = await asyncio.to_thread(
        ingest_asset_task.run,
        asset_id="asset-w1",
        name="worker_test",
        kind="dialogue_take",
        raw_s3_key="tmp/ingest/asset-w1.wav",
        cleanup_temp_key=True,
    )
    assert ingested["media_asset_id"] == "asset-w1"
    assert "tmp/ingest/asset-w1.wav" not in store
    assert ingested["master_s3_key"] in store

    rendered = await asyncio.to_thread(
        render_timeline_task.run,
        timeline_dict={
            "episode_id": "ep-w",
            "tracks": [
                {
                    "track_id": "t1",
                    "name": "Main",
                    "track_type": "dialogue_main",
                    "clips": [
                        {
                            "clip_id": "cw1",
                            "media_asset_id": "asset-w1",
                            "start_ms": 0,
                            "duration_ms": 500,
                            "fade_in_ms": 10,
                            "fade_out_ms": 10,
                            "effect_chain": [
                                {"node_id": "fx-w1", "plugin_id": "mock-audio-fx", "effect_name": "studio_fx", "tier": "builtin_dsp", "parameters": {"gain_db": 0.0}}
                            ],
                        }
                    ],
                }
            ],
        },
        asset_s3_keys={"asset-w1": ingested["master_s3_key"]},
        output_asset_id="asset-wout",
        external_fx_configs={"mock-audio-fx": {"provider_type": "mock"}},
        isolate_dsp=False,
    )
    assert rendered["media_asset"]["media_asset_id"] == "asset-wout"
    assert rendered["report"]["clips_rendered"] == 1


async def test_oom_safe_renderer_cache_eviction_and_skip_norm() -> None:
    wav_a = generate_pcm24_wav_bytes(duration_ms=400, freq_hz=220.0, amplitude=0.08)
    wav_b = generate_pcm24_wav_bytes(duration_ms=400, freq_hz=440.0, amplitude=0.08)
    assets = {"a": wav_a, "b": wav_b}

    tl = TimelineJSON(
        episode_id="ep-oom",
        loudness_preset=LoudnessPreset.BROADCAST_EBU,
        tracks=[
            TimelineTrack(
                track_id="t1",
                name="Main",
                track_type=TrackType.DIALOGUE_MAIN,
                clips=[
                    AudioClip(clip_id="c1", media_asset_id="a", start_ms=0, duration_ms=400),
                    AudioClip(clip_id="c2", media_asset_id="b", start_ms=420, duration_ms=400),
                ],
            )
        ],
    )

    async def _loader(aid: str) -> bytes:
        return assets[aid]

    _, raw_report = await render_timeline(
        tl,
        _loader,
        max_asset_cache_mb=0.05,
        skip_loudness_norm=True,
    )
    assert raw_report.loudness_normalized is False
    assert raw_report.cache_evictions >= 1

    _, norm_report = await render_timeline(
        tl,
        _loader,
        max_asset_cache_mb=0.05,
        skip_loudness_norm=False,
    )
    assert norm_report.loudness_normalized is True
    assert -24.5 <= norm_report.integrated_lufs <= -21.5


async def test_true_http_206_video_range_streaming(tmp_path: Path) -> None:
    app = _make_app(tmp_path)
    video_bytes = bytes(range(256)) * 4  # 1024 bytes deterministic payload
    async with app.router.lifespan_context(app):
        transport = httpx.ASGITransport(app=app)
        async with httpx.AsyncClient(transport=transport, base_url="http://test") as client:
            upload = await client.post(
                "/api/v1/media/ingest/video",
                files={"file": ("ref.mp4", video_bytes, "video/mp4")},
                data={"name": "Range Test Video"},
            )
            assert upload.status_code == 201, upload.text
            vid_id = upload.json()["media_asset_id"]

            r206 = await client.get(
                f"/api/v1/media/{vid_id}/stream/video",
                headers={"Range": "bytes=0-9"},
            )
            assert r206.status_code == 206
            assert r206.headers["content-range"] == f"bytes 0-9/{len(video_bytes)}"
            assert r206.headers["accept-ranges"] == "bytes"
            assert r206.content == video_bytes[0:10]

            suffix = await client.get(
                f"/api/v1/media/{vid_id}/stream/video",
                headers={"Range": "bytes=-16"},
            )
            assert suffix.status_code == 206
            assert suffix.content == video_bytes[-16:]

            bad = await client.get(
                f"/api/v1/media/{vid_id}/stream/video",
                headers={"Range": "bytes=99999-100000"},
            )
            assert bad.status_code == 416


async def test_security_rbac_fernet_ssrf_and_audit(tmp_path: Path) -> None:
    # 1) SSRF validation rules
    for bad_url in (
        "http://rustfs:9000/voxstudio-media/a.wav",
        "http://127.0.0.1:8000/api/health",
        "http://169.254.169.254/latest/meta-data",
        "file:///etc/passwd",
        "http://postgres:5432/",
    ):
        with pytest.raises(SSRFBlockedError):
            validate_external_url(bad_url)

    assert validate_external_url("https://api.example.invalid/tts").startswith("https://")

    # 2) Auth + RBAC + Fernet + Audit Log
    app = _make_app(tmp_path, require_auth=True)
    async with app.router.lifespan_context(app):
        transport = httpx.ASGITransport(app=app)
        async with httpx.AsyncClient(transport=transport, base_url="http://test") as client:
            # Unauthenticated blocked
            assert (await client.get("/api/v1/projects")).status_code == 401

            # Seeded admin login
            admin_login = await client.post(
                "/api/v1/auth/login",
                json={"username": "admin", "password": app.state.settings.default_admin_password},
            )
            assert admin_login.status_code == 200, admin_login.text
            admin_headers = {"Authorization": f"Bearer {admin_login.json()['access_token']}"}

            # Register writer & reviewer_1
            writer_reg = await client.post(
                "/api/v1/auth/register",
                json={"username": "writer1", "password": "writer_password_123", "role": "writer"},
                headers=admin_headers,
            )
            assert writer_reg.status_code == 201, writer_reg.text
            writer_headers = {"Authorization": f"Bearer {writer_reg.json()['access_token']}"}

            rev1_reg = await client.post(
                "/api/v1/auth/register",
                json={"username": "rev1", "password": "rev1_password_123", "role": "reviewer_1"},
                headers=admin_headers,
            )
            assert rev1_reg.status_code == 201, rev1_reg.text
            rev1_headers = {"Authorization": f"Bearer {rev1_reg.json()['access_token']}"}

            # Writer cannot mutate plugins
            plug_denied = await client.post(
                "/api/v1/plugins",
                json={
                    "plugin_id": "denied-tts",
                    "name": "Denied",
                    "capability": "tts",
                    "provider_type": "http",
                    "endpoint_url": "https://tts.example.invalid",
                    "api_key": "sk-super-secret",
                },
                headers=writer_headers,
            )
            assert plug_denied.status_code == 403

            # Admin creates plugin -> api_key stored Fernet-encrypted in DB
            plug_ok = await client.post(
                "/api/v1/plugins",
                json={
                    "plugin_id": "enc-tts",
                    "name": "Encrypted TTS",
                    "capability": "tts",
                    "provider_type": "http",
                    "endpoint_url": "https://tts.example.invalid",
                    "api_key": "sk-super-secret-value",
                },
                headers=admin_headers,
            )
            assert plug_ok.status_code == 201, plug_ok.text

            async with app.state.session_factory() as s:
                row = await s.get(PluginConfigRow, "enc-tts")
                assert row is not None
                assert row.api_key != "sk-super-secret-value"
                assert is_encrypted_secret(row.api_key)
                assert app.state.plugin_registry.decrypt_api_key(row) == "sk-super-secret-value"

            # Admin creates project; writer advances draft -> review_1; writer forbidden on review_1 -> review_2
            proj = (
                await client.post(
                    "/api/v1/projects",
                    json={"title": "RBAC 审片", "mode": "radio_drama"},
                    headers=admin_headers,
                )
            ).json()
            ep_id = proj["episodes"][0]["episode_id"]

            to_r1 = await client.post(
                f"/api/v1/review/episodes/{ep_id}/advance-stage",
                json={"target_stage": "review_1", "require_all_resolved": False},
                headers=writer_headers,
            )
            assert to_r1.status_code == 200, to_r1.text

            writer_r2_denied = await client.post(
                f"/api/v1/review/episodes/{ep_id}/advance-stage",
                json={"target_stage": "review_2", "require_all_resolved": False},
                headers=writer_headers,
            )
            assert writer_r2_denied.status_code == 403

            rev1_r2_ok = await client.post(
                f"/api/v1/review/episodes/{ep_id}/advance-stage",
                json={"target_stage": "review_2", "require_all_resolved": False},
                headers=rev1_headers,
            )
            assert rev1_r2_ok.status_code == 200, rev1_r2_ok.text

            # Audit log captured events
            async with app.state.session_factory() as s:
                logs = (await s.execute(select(AuditLogRow))).scalars().all()
                actions = {log.action for log in logs}
                assert "plugin.create" in actions
                assert "review.stage.advance" in actions


async def test_music_llm_expansion_semantic_search_and_cost_metering(tmp_path: Path) -> None:
    app = _make_app(tmp_path)
    async with app.router.lifespan_context(app):
        # Seed a BGM asset in Chinese and verify bilingual semantic search ("suspense" -> "悬疑弦乐暗流")
        transport = httpx.ASGITransport(app=app)
        async with httpx.AsyncClient(transport=transport, base_url="http://test") as client:
            wav = generate_pcm24_wav_bytes(duration_ms=500, freq_hz=110.0, amplitude=0.15)
            bgm = await client.post(
                "/api/v1/media/ingest",
                json={
                    "name": "悬疑弦乐暗流",
                    "kind": "bgm",
                    "audio_b64": base64.b64encode(wav).decode("ascii"),
                    "copyright": {
                        "tags": ["suspense", "tension", "悬疑", "雨夜"],
                        "source": "local_lib",
                        "license_type": "royalty_free",
                    },
                },
            )
            assert bgm.status_code == 201, bgm.text

            sem = await client.post(
                "/api/v1/media/search",
                json={"query": "suspense", "kinds": ["bgm"], "include_local": True},
            )
            assert sem.status_code == 200, sem.text
            local_names = [item["name"] for item in sem.json()["local_assets"]]
            assert "悬疑弦乐暗流" in local_names

            # Create project, segment, synthesize with mock-tts -> check non-zero cost metering
            proj = (
                await client.post("/api/v1/projects", json={"title": "计量与语义", "mode": "radio_drama"})
            ).json()
            pid = proj["project_id"]
            ep_id = proj["episodes"][0]["episode_id"]

            await client.post(
                f"/api/v1/episodes/{ep_id}/script/segment",
                json={"raw_text": "旁白：悬疑的雨夜街角。\n林默：小心身后。"},
            )
            await client.post(
                f"/api/v1/episodes/{ep_id}/script/synthesize-all",
                json={"tts_plugin_id": "mock-tts", "run_asr_qa": True},
            )

            meter = (await client.get(f"/api/v1/review/metering?project_id={pid}")).json()
            assert meter["totals"]["estimated_cost_usd"] > 0.0
            async with app.state.session_factory() as s:
                usage_rows = (await s.execute(select(PluginUsageLogRow))).scalars().all()
                assert any(r.estimated_cost_usd > 0.0 for r in usage_rows)

            music = (
                await client.post(f"/api/v1/agents/episodes/{ep_id}/recommend-music", json={})
            ).json()
            scene_rec = music["scenes"][0]
            assert "expanded_query" in scene_rec
            assert isinstance(scene_rec["local_semantic_hits"], list)
            assert len(scene_rec["local_semantic_hits"]) >= 1


async def test_hardened_external_adapters(monkeypatch) -> None:
    # 1) Seed Audio returns 503 when creds missing and DRY_RUN=false
    monkeypatch.delenv("SEED_AUDIO_APP_ID", raising=False)
    monkeypatch.delenv("SEED_AUDIO_ACCESS_TOKEN", raising=False)
    monkeypatch.setenv("DRY_RUN", "false")
    seed_mod = _load_adapter_module("adapters/seed-audio-adapter/server.py", "seed_hardened")
    async with httpx.AsyncClient(
        transport=httpx.ASGITransport(app=seed_mod.app), base_url="http://seed"
    ) as client:
        r503 = await client.post("/synthesize", json={"text": "测试"})
        assert r503.status_code == 503

    # SSML phoneme mapping works when DRY_RUN=true
    monkeypatch.setenv("DRY_RUN", "true")
    async with httpx.AsyncClient(
        transport=httpx.ASGITransport(app=seed_mod.app), base_url="http://seed"
    ) as client:
        ok = await client.post(
            "/synthesize",
            json={
                "text": "银行行长",
                "pinyin_overrides": [{"char_index": 2, "text": "行", "pinyin": "hang2"}],
                "target_duration_ms": 600,
            },
        )
        assert ok.status_code == 200
        meta = ok.json()["metadata"]
        assert meta["text_type"] == "ssml"
        assert '<phoneme alphabet="py" ph="hang2">' in meta["formatted_text"]

    # 2) IndexTTS returns 503 when upstream missing and DRY_RUN=false; probes real binary WAV duration
    monkeypatch.delenv("INDEXTTS_UPSTREAM_URL", raising=False)
    monkeypatch.setenv("DRY_RUN", "false")
    idx_mod = _load_adapter_module("adapters/indextts-adapter/server.py", "indextts_hardened")
    async with httpx.AsyncClient(
        transport=httpx.ASGITransport(app=idx_mod.app), base_url="http://idx"
    ) as client:
        assert (await client.post("/synthesize", json={"text": "测试"})).status_code == 503

    wav_750 = generate_pcm24_wav_bytes(duration_ms=750, freq_hz=440.0, amplitude=0.2)
    dur_ms, sr = idx_mod.probe_audio_metadata(wav_750, fallback_sr=48000, fallback_dur_ms=1000)
    assert sr == 48000
    assert 745 <= dur_ms <= 755

    # 3) Remote VST3 agent concurrent /render isolation without raw_state clobbering
    vst_mod = _load_adapter_module("adapters/vst-agent/agent.py", "vst_hardened")
    wav_in = generate_pcm24_wav_bytes(duration_ms=300, freq_hz=440.0, amplitude=0.2)
    audio_b64 = base64.b64encode(wav_in).decode("ascii")
    async with httpx.AsyncClient(
        transport=httpx.ASGITransport(app=vst_mod.app), base_url="http://vst"
    ) as client:
        assert (await client.get("/plugins")).status_code == 200

        async def _call(idx: int):
            state_b64 = base64.b64encode(f"state-{idx}".encode("utf-8")).decode("ascii")
            resp = await client.post(
                "/render",
                json={
                    "effect_name": "studio_fx",
                    "audio_b64": audio_b64,
                    "parameters": {"gain_db": float(idx - 3)},
                    "raw_state_b64": state_b64,
                    "sample_rate": 48000,
                },
            )
            assert resp.status_code == 200
            return state_b64, resp.json()["raw_state_b64"]

        results = await asyncio.gather(*[_call(i) for i in range(6)])
        for expected, actual in results:
            assert actual == expected
