from __future__ import annotations

import base64
import importlib.util
from pathlib import Path

import httpx

from app.core.config import Settings
from app.main import create_app
from vox_contracts import AudioFXDescribeResponse, AudioFXResponse, TTSResponse
from vox_plugin_sdk.mocks.audio_gen import generate_pcm24_wav_bytes

ROOT = Path(__file__).resolve().parent.parent


def _make_app(tmp_path: Path):
    return create_app(
        settings=Settings(
            database_url=f"sqlite+aiosqlite:///{tmp_path / 'phase4.db'}",
            storage_backend="memory",
            limiter_backend="memory",
            enable_builtin_mocks=True,
        )
    )


def _load_adapter_app(rel_path: str, module_name: str):
    path = ROOT / rel_path
    spec = importlib.util.spec_from_file_location(module_name, path)
    assert spec and spec.loader
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    return mod.app


async def test_three_stage_review_gate_and_metering(tmp_path: Path) -> None:
    app = _make_app(tmp_path)
    async with app.router.lifespan_context(app):
        transport = httpx.ASGITransport(app=app)
        async with httpx.AsyncClient(transport=transport, base_url="http://test") as client:
            proj = (
                await client.post(
                    "/api/v1/projects",
                    json={"title": "三审三校测试", "mode": "radio_drama"},
                )
            ).json()
            pid = proj["project_id"]
            ep_id = proj["episodes"][0]["episode_id"]

            seg = (
                await client.post(
                    f"/api/v1/episodes/{ep_id}/script/segment",
                    json={"raw_text": "旁白：迷雾灯塔。\n林默：快锁门！"},
                )
            ).json()
            l1 = seg["script_ir"]["scenes"][0]["lines"][0]["line_id"]
            syn = (
                await client.post(
                    f"/api/v1/episodes/{ep_id}/script/lines/{l1}/synthesize",
                    json={"tts_plugin_id": "mock-tts", "run_asr_qa": True},
                )
            ).json()
            aid = syn["media_asset"]["media_asset_id"]

            # Place clip on timeline so auto-link picks up clip_id + line_id
            await client.put(
                f"/api/v1/episodes/{ep_id}/timeline",
                json={
                    "episode_id": ep_id,
                    "tracks": [
                        {
                            "track_id": "trk-main",
                            "name": "主对白",
                            "track_type": "dialogue_main",
                            "clips": [
                                {
                                    "clip_id": "clip-1",
                                    "media_asset_id": aid,
                                    "linked_line_id": l1,
                                    "start_ms": 0,
                                    "duration_ms": 1000,
                                    "fade_in_ms": 2,
                                    "fade_out_ms": 10,
                                }
                            ],
                        }
                    ],
                },
            )

            # Create review annotation at 500ms -> should auto-link clip-1 and l1
            ann = await client.post(
                f"/api/v1/review/episodes/{ep_id}/annotations",
                json={"stage": "review_1", "timestamp_ms": 500, "comment": "句尾语气过急"},
            )
            assert ann.status_code == 201, ann.text
            adata = ann.json()
            assert adata["linked_clip_id"] == "clip-1"
            assert adata["linked_line_id"] == l1
            ann_id = adata["annotation_id"]

            # Gate blocks advancing while annotation is open
            blocked = await client.post(
                f"/api/v1/review/episodes/{ep_id}/advance-stage",
                json={"require_all_resolved": True},
            )
            assert blocked.status_code == 409

            # Resolve annotation -> stage advances cleanly
            res = await client.patch(
                f"/api/v1/review/episodes/{ep_id}/annotations/{ann_id}",
                json={"status": "resolved"},
            )
            assert res.status_code == 200
            assert res.json()["resolved_at"] is not None

            advanced = await client.post(
                f"/api/v1/review/episodes/{ep_id}/advance-stage",
                json={"require_all_resolved": True},
            )
            assert advanced.status_code == 200
            assert advanced.json()["review_stage"] == "review_1"

            # Metering dashboard reflects LLM + TTS + ASR calls
            meter = (await client.get(f"/api/v1/review/metering?project_id={pid}")).json()
            assert meter["totals"]["total_calls"] >= 3
            assert len(meter["by_plugin"]) >= 2


async def test_builtin_agents_editing_qa_and_music(tmp_path: Path) -> None:
    app = _make_app(tmp_path)
    async with app.router.lifespan_context(app):
        transport = httpx.ASGITransport(app=app)
        async with httpx.AsyncClient(transport=transport, base_url="http://test") as client:
            proj = (
                await client.post(
                    "/api/v1/projects",
                    json={"title": "Agent测试", "mode": "radio_drama"},
                )
            ).json()
            ep_id = proj["episodes"][0]["episode_id"]

            seg = (
                await client.post(
                    f"/api/v1/episodes/{ep_id}/script/segment",
                    json={"raw_text": "旁白：雨夜街头。\n林默：快走！"},
                )
            ).json()
            lines = seg["script_ir"]["scenes"][0]["lines"]
            assets = []
            for ln in lines:
                s = (
                    await client.post(
                        f"/api/v1/episodes/{ep_id}/script/lines/{ln['line_id']}/synthesize",
                        json={"tts_plugin_id": "mock-tts", "run_asr_qa": True},
                    )
                ).json()
                assets.append(s["media_asset"])

            # Put a 1500ms dead-air gap + a short fade (<5ms) splice warning
            await client.put(
                f"/api/v1/episodes/{ep_id}/timeline",
                json={
                    "episode_id": ep_id,
                    "loudness_preset": "broadcast_ebu",
                    "tracks": [
                        {
                            "track_id": "trk-main",
                            "name": "主对白",
                            "track_type": "dialogue_main",
                            "clips": [
                                {
                                    "clip_id": "c1",
                                    "media_asset_id": assets[0]["media_asset_id"],
                                    "linked_line_id": lines[0]["line_id"],
                                    "start_ms": 0,
                                    "duration_ms": 1000,
                                    "fade_in_ms": 2,
                                    "fade_out_ms": 10,
                                },
                                {
                                    "clip_id": "c2",
                                    "media_asset_id": assets[1]["media_asset_id"],
                                    "linked_line_id": lines[1]["line_id"],
                                    "start_ms": 2500,
                                    "duration_ms": 1000,
                                    "fade_in_ms": 10,
                                    "fade_out_ms": 10,
                                },
                            ],
                        }
                    ],
                },
            )

            # 1) Editing Advice Agent detects gap & tightens when apply_adjustments=True
            adv = (
                await client.post(
                    f"/api/v1/agents/episodes/{ep_id}/editing-advice",
                    json={"apply_adjustments": True},
                )
            ).json()
            assert adv["stats"]["long_gaps"] == 1
            assert adv["adjustments_applied"] is True
            tl_after = (await client.get(f"/api/v1/episodes/{ep_id}/timeline")).json()
            clips = tl_after["tracks"][0]["clips"]
            assert clips[1]["start_ms"] - (clips[0]["start_ms"] + clips[0]["duration_ms"]) == 300

            # 2) Broadcast QA Agent flags short fade warning & measures -23 LUFS loudness
            qa = (
                await client.post(
                    f"/api/v1/agents/episodes/{ep_id}/qa-report",
                    json={"measure_loudness": True},
                )
            ).json()
            assert qa["asr_summary"]["passed"] == 2
            assert len(qa["splice_warnings"]) == 1
            assert qa["loudness"]["passed"] is True
            assert -24.0 <= qa["loudness"]["measured_lufs"] <= -22.0
            assert 0 <= qa["score"] < 100

            # 3) Music recommendation Agent returns hits per scene
            music = (
                await client.post(
                    f"/api/v1/agents/episodes/{ep_id}/recommend-music",
                    json={},
                )
            ).json()
            assert len(music["scenes"]) == 1
            assert len(music["scenes"][0]["hits"]) >= 1


async def test_external_reference_adapters_contract_compliance(monkeypatch) -> None:
    monkeypatch.setenv("DRY_RUN", "true")
    seed_app = _load_adapter_app("adapters/seed-audio-adapter/server.py", "seed_adapter")
    async with httpx.AsyncClient(
        transport=httpx.ASGITransport(app=seed_app), base_url="http://seed"
    ) as client:
        assert (await client.get("/health")).status_code == 200
        resp = await client.post("/synthesize", json={"text": "火山适配器测试", "target_duration_ms": 600})
        assert resp.status_code == 200
        parsed = TTSResponse.model_validate(resp.json())
        assert parsed.sample_rate == 48000 and parsed.bit_depth == 24 and parsed.duration_ms == 600

    idx_app = _load_adapter_app("adapters/indextts-adapter/server.py", "indextts_adapter")
    async with httpx.AsyncClient(
        transport=httpx.ASGITransport(app=idx_app), base_url="http://indextts"
    ) as client:
        assert (await client.get("/health")).status_code == 200
        resp = await client.post("/synthesize", json={"text": "IndexTTS测试", "target_duration_ms": 500})
        assert resp.status_code == 200
        parsed = TTSResponse.model_validate(resp.json())
        assert parsed.sample_rate == 48000 and parsed.duration_ms == 500

    vst_app = _load_adapter_app("adapters/vst-agent/agent.py", "vst_agent")
    async with httpx.AsyncClient(
        transport=httpx.ASGITransport(app=vst_app), base_url="http://vst"
    ) as client:
        assert (await client.get("/health")).status_code == 200
        desc = AudioFXDescribeResponse.model_validate((await client.get("/describe")).json())
        assert len(desc.parameters) >= 3
        wav = generate_pcm24_wav_bytes(duration_ms=800, freq_hz=440.0, amplitude=0.2)
        state = base64.b64encode(b"studio-vst-state").decode("ascii")
        rend = await client.post(
            "/render",
            json={
                "effect_name": "studio_warm",
                "audio_b64": base64.b64encode(wav).decode("ascii"),
                "parameters": {"gain_db": -2.0},
                "raw_state_b64": state,
                "audition_start_ms": 0,
                "audition_duration_ms": 500,
                "sample_rate": 48000,
            },
        )
        assert rend.status_code == 200
        parsed_fx = AudioFXResponse.model_validate(rend.json())
        assert parsed_fx.raw_state_b64 == state
        assert parsed_fx.sample_rate == 48000 and parsed_fx.duration_ms == 500


def test_zero_gpu_iron_law_including_adapters() -> None:
    forbidden = ("torch", "vllm", "transformers", "diffusers", "tensorflow", "onnxruntime-gpu", "triton")
    for pyfile in (ROOT / "adapters").rglob("*.py"):
        text = pyfile.read_text(encoding="utf-8").lower()
        for pkg in forbidden:
            assert f"import {pkg}" not in text and f"from {pkg}" not in text, (
                f"Forbidden import '{pkg}' in {pyfile}"
            )
