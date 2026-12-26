from __future__ import annotations

import base64
import io
import zipfile
from pathlib import Path
from xml.etree import ElementTree as ET

import httpx
import numpy as np
import soundfile as sf

from app.core.config import Settings
from app.main import create_app
from vox_contracts import (
    AudioClip,
    AutoDuckingConfig,
    EffectChainNode,
    EffectTier,
    LoudnessPreset,
    TimelineJSON,
    TimelineTrack,
    TrackType,
)
from vox_media_worker import measure_loudness_and_true_peak, read_wav_float32
from vox_plugin_sdk.mocks.audio_gen import generate_pcm24_wav_bytes


async def test_phase1_golden_end_to_end_pipeline(tmp_path: Path) -> None:
    """Golden E2E: Script -> LLM -> TTS+ASR+Dual-Stream Ingest -> Multi-track Mix w/ Ducking -> -23 LUFS -> .rpp/.sesx."""
    app = create_app(
        settings=Settings(
            database_url=f"sqlite+aiosqlite:///{tmp_path / 'golden_e2e.db'}",
            storage_backend="memory",
            limiter_backend="memory",
            enable_builtin_mocks=True,
        )
    )
    async with app.router.lifespan_context(app):
        transport = httpx.ASGITransport(app=app)
        async with httpx.AsyncClient(transport=transport, base_url="http://test") as client:
            # 1) Segment script via MockLLMPlugin
            llm_resp = await client.post(
                "/api/v1/plugins/invoke/llm",
                json={
                    "messages": [
                        {
                            "role": "user",
                            "content": "旁白：深夜的海风吹过灯塔。\n陈默：快关门，风暴来了！",
                        }
                    ]
                },
            )
            assert llm_resp.status_code == 200
            lines = llm_resp.json()["result"]["parsed_json"]["scenes"][0]["lines"]
            assert len(lines) == 2

            # 2) Synthesize each line with TTS + ASR QA + Dual-Stream Ingest
            dialogue_assets = []
            for idx, line in enumerate(lines, start=1):
                syn_resp = await client.post(
                    "/api/v1/plugins/pipeline/synthesize",
                    json={
                        "tts_request": {
                            "text": line["text"],
                            "emotion_tag": line["emotion_tag"],
                            "target_duration_ms": 1400,
                        },
                        "project_id": "proj-golden",
                        "asset_name": f"line_{idx}",
                        "run_asr_qa": True,
                    },
                )
                assert syn_resp.status_code == 201, syn_resp.text
                body = syn_resp.json()
                assert body["qa_report"]["status"] == "pass"
                dialogue_assets.append(body["media_asset"])

            # 3) Search BGM & Room Tone via MockMediaSearchPlugin and ingest dual-stream assets
            search_resp = await client.post(
                "/api/v1/plugins/invoke/media_search",
                json={"query": "悬疑", "limit": 3},
            )
            assert search_resp.status_code == 200
            assert search_resp.json()["result"]["total"] >= 1

            bgm_wav = generate_pcm24_wav_bytes(duration_ms=4200, freq_hz=110.0, amplitude=0.22)
            room_wav = generate_pcm24_wav_bytes(
                duration_ms=1200, freq_hz=60.0, amplitude=0.01, noise_level=0.008
            )
            sfx_wav = generate_pcm24_wav_bytes(
                duration_ms=600, freq_hz=520.0, amplitude=0.18, noise_level=0.05
            )

            ingested = {}
            for name, kind, raw in (
                ("bgm_bed", "bgm", bgm_wav),
                ("room_tone_bed", "room_tone", room_wav),
                ("sfx_wind", "sfx", sfx_wav),
            ):
                resp = await client.post(
                    "/api/v1/media/ingest",
                    json={
                        "name": name,
                        "kind": kind,
                        "project_id": "proj-golden",
                        "audio_b64": base64.b64encode(raw).decode("ascii"),
                    },
                )
                assert resp.status_code == 201, resp.text
                ingested[name] = resp.json()

            # Verify peaks endpoint works (no full WAV needed for UI)
            peaks_resp = await client.get(
                f"/api/v1/media/{dialogue_assets[0]['media_asset_id']}/peaks"
            )
            assert peaks_resp.status_code == 200
            assert len(peaks_resp.json()["max_peaks"]) > 0

            # 4) Build 5-track TimelineJSON with lookahead ducking + IR preset + external VST node
            timeline = TimelineJSON(
                episode_id="ep-golden-01",
                sample_rate=48000,
                bit_depth=24,
                is_magnetic=True,
                loudness_preset=LoudnessPreset.BROADCAST_EBU,
                tracks=[
                    TimelineTrack(
                        track_id="trk-main",
                        name="主对白",
                        track_type=TrackType.DIALOGUE_MAIN,
                        clips=[
                            AudioClip(
                                clip_id="c-l1",
                                media_asset_id=dialogue_assets[0]["media_asset_id"],
                                linked_line_id=lines[0]["line_id"],
                                start_ms=500,
                                duration_ms=1400,
                                fade_in_ms=10,
                                fade_out_ms=10,
                                effect_chain=[
                                    EffectChainNode(
                                        node_id="fx-ir",
                                        plugin_id="builtin-ir",
                                        effect_name="hall",
                                        tier=EffectTier.WEB_IR_PRESET,
                                        parameters={"wet_dry_mix": 0.25},
                                    )
                                ],
                            )
                        ],
                    ),
                    TimelineTrack(
                        track_id="trk-overlap",
                        name="抢话叠声",
                        track_type=TrackType.DIALOGUE_OVERLAP,
                        clips=[
                            AudioClip(
                                clip_id="c-l2",
                                media_asset_id=dialogue_assets[1]["media_asset_id"],
                                linked_line_id=lines[1]["line_id"],
                                start_ms=1750,
                                duration_ms=1400,
                                fade_in_ms=10,
                                fade_out_ms=12,
                                effect_chain=[
                                    EffectChainNode(
                                        node_id="fx-vst",
                                        plugin_id="mock-audio-fx",
                                        effect_name="phone",
                                        tier=EffectTier.EXTERNAL_VST,
                                        parameters={"gain_db": -1.0},
                                    )
                                ],
                            )
                        ],
                    ),
                    TimelineTrack(
                        track_id="trk-sfx",
                        name="锚定音效",
                        track_type=TrackType.SFX_ANCHORED,
                        gain_db=-4.0,
                        clips=[
                            AudioClip(
                                clip_id="c-sfx",
                                media_asset_id=ingested["sfx_wind"]["media_asset_id"],
                                start_ms=1600,
                                duration_ms=600,
                            )
                        ],
                    ),
                    TimelineTrack(
                        track_id="trk-bgm",
                        name="背景配乐",
                        track_type=TrackType.BGM,
                        gain_db=-6.0,
                        auto_ducking=AutoDuckingConfig(
                            enabled=True,
                            trigger_track_ids=["trk-main", "trk-overlap"],
                            lookahead_ms=120,
                            duck_db=-12.0,
                            attack_ms=80,
                            release_ms=300,
                        ),
                        clips=[
                            AudioClip(
                                clip_id="c-bgm",
                                media_asset_id=ingested["bgm_bed"]["media_asset_id"],
                                start_ms=0,
                                duration_ms=4200,
                            )
                        ],
                    ),
                    TimelineTrack(
                        track_id="trk-roomtone",
                        name="环境底噪",
                        track_type=TrackType.ROOM_TONE,
                        gain_db=-18.0,
                        clips=[
                            AudioClip(
                                clip_id="c-rt",
                                media_asset_id=ingested["room_tone_bed"]["media_asset_id"],
                                start_ms=0,
                                duration_ms=4200,  # exceeds 1200ms source -> seamless loop
                            )
                        ],
                    ),
                ],
            )

            # 5) Render timeline to broadcast -23 LUFS / <= -1.5 dBTP WAV
            rnd_resp = await client.post(
                "/api/v1/render/timeline",
                json={
                    "timeline": timeline.model_dump(mode="json"),
                    "project_id": "proj-golden",
                    "output_name": "golden_ep01_master",
                },
            )
            assert rnd_resp.status_code == 201, rnd_resp.text
            rdata = rnd_resp.json()
            report = rdata["report"]
            out_asset = rdata["media_asset"]
            assert report["sample_rate"] == 48000
            assert report["bit_depth"] == 24
            assert report["tracks_rendered"] == 5
            assert report["clips_rendered"] == 5

            # Independently verify final WAV file in storage
            master_wav = await app.state.storage.download_bytes(out_asset["master_s3_key"])
            info = sf.info(io.BytesIO(master_wav))
            assert info.samplerate == 48000
            assert info.subtype == "PCM_24"
            assert info.channels == 2
            arr, sr = read_wav_float32(master_wav)
            lufs, tp = measure_loudness_and_true_peak(arr, sr)
            assert -24.0 <= lufs <= -22.0, f"Expected ~ -23 LUFS, got {lufs}"
            assert tp <= -1.45, f"Expected True Peak <= -1.5 dBTP, got {tp}"
            assert float(np.max(np.abs(arr))) > 0.01

            # 6) Export DAW bundle (.rpp + .sesx + lossless 48k/24bit stems)
            daw_resp = await client.post(
                "/api/v1/render/export-daw",
                json={
                    "timeline": timeline.model_dump(mode="json"),
                    "project_title": "迷雾灯塔第一集",
                    "project_id": "proj-golden",
                    "formats": ["rpp", "sesx"],
                },
            )
            assert daw_resp.status_code == 200, daw_resp.text
            ddata = daw_resp.json()
            zip_bytes = await app.state.storage.download_bytes(ddata["zip_s3_key"])
            with zipfile.ZipFile(io.BytesIO(zip_bytes), "r") as zf:
                names = set(zf.namelist())
                assert "project.rpp" in names
                assert "project.sesx" in names
                rpp_text = zf.read("project.rpp").decode("utf-8")
                assert rpp_text.count("<") == rpp_text.count(">")
                assert rpp_text.count("<TRACK") == 5
                sesx_root = ET.fromstring(zf.read("project.sesx"))
                assert len(sesx_root.findall("./session/tracks/audioTrack")) == 5
                wav_entries = [n for n in names if n.startswith("audio/") and n.endswith(".wav")]
                assert len(wav_entries) == 5
                for entry in wav_entries:
                    winfo = sf.info(io.BytesIO(zf.read(entry)))
                    assert winfo.samplerate == 48000 and winfo.subtype == "PCM_24"
