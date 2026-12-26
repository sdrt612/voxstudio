from __future__ import annotations

import base64
import io
import json
import os
import subprocess
import sys
import zipfile
from pathlib import Path
from xml.etree import ElementTree as ET

import httpx
import numpy as np
import soundfile as sf

from app.core.config import Settings
from app.main import create_app
from app.plugins.pipeline import PluginPipelineService
from app.services.daw_export import export_audition_sesx, export_daw_bundle_zip, export_reaper_rpp
from app.services.storage import InMemoryStorageService
from vox_contracts import (
    LOUDNESS_TARGETS,
    AssetKind,
    AudioClip,
    AutoDuckingConfig,
    EffectChainNode,
    EffectTier,
    LoudnessPreset,
    PluginCapability,
    TTSRequest,
    TimelineJSON,
    TimelineTrack,
    TrackType,
)
from vox_media_worker import (
    apply_zero_crossing_fades,
    compute_lookahead_ducking_gain,
    ingest_audio_asset,
    measure_loudness_and_true_peak,
    normalize_loudness_broadcast,
    process_pedalboard_node,
    read_wav_float32,
    render_timeline,
    write_wav_pcm24,
)
from vox_plugin_sdk import sign_webhook_payload

ROOT = Path(__file__).resolve().parent.parent
API_DIR = ROOT / "apps" / "api"


def _make_tone_wav_bytes(
    duration_s: float = 1.0,
    freq_hz: float = 440.0,
    amplitude: float = 0.3,
    sr: int = 48000,
    subtype: str = "PCM_24",
    channels: int = 1,
) -> bytes:
    t = np.linspace(0.0, duration_s, int(round(sr * duration_s)), endpoint=False, dtype=np.float32)
    sig = amplitude * np.sin(2.0 * np.pi * freq_hz * t).astype(np.float32)
    arr = np.repeat(sig[:, None], channels, axis=1)
    buf = io.BytesIO()
    sf.write(buf, arr, sr, format="WAV", subtype=subtype)
    return buf.getvalue()


async def test_dual_stream_ingest_conforms_22k_16bit_to_trio() -> None:
    storage = InMemoryStorageService()
    raw_22k = _make_tone_wav_bytes(duration_s=1.0, sr=22050, subtype="PCM_16", amplitude=0.25)
    asset = await ingest_audio_asset(
        raw_22k,
        storage,
        asset_id="asset-trio-01",
        name="low_sr_voice",
        kind=AssetKind.DIALOGUE_TAKE,
        project_id="proj-trio",
    )
    assert asset.sample_rate == 48000
    assert asset.bit_depth == 24
    assert asset.preview_s3_key is not None
    assert asset.peaks_s3_key is not None
    assert asset.lufs is not None and asset.true_peak_dbtp is not None

    master = await storage.download_bytes(asset.master_s3_key)
    info = sf.info(io.BytesIO(master))
    assert info.samplerate == 48000
    assert info.subtype == "PCM_24"

    opus = await storage.download_bytes(asset.preview_s3_key)
    assert opus[:4] == b"OggS" and len(opus) > 100

    peaks = json.loads((await storage.download_bytes(asset.peaks_s3_key)).decode("utf-8"))
    assert len(peaks["min_peaks"]) == len(peaks["max_peaks"]) > 0
    assert peaks["sample_rate"] == 48000


def test_zero_crossing_fades_eliminate_edge_steps() -> None:
    sr = 48000
    # Start and end at high amplitude (worst-case DC/step splice)
    audio = np.full((sr // 2, 1), 0.75, dtype=np.float32)
    faded = apply_zero_crossing_fades(audio, sr, fade_in_ms=10, fade_out_ms=10)
    assert abs(float(faded[0, 0])) == 0.0
    assert abs(float(faded[-1, 0])) == 0.0
    assert float(faded[sr // 4, 0]) == 0.75


def test_lookahead_bgm_ducking_attenuates_before_and_during_speech() -> None:
    sr = 48000
    total = sr * 2  # 2 seconds
    trigger = np.zeros((total, 1), dtype=np.float32)
    # Speech starts at 1.0s and runs to 1.5s
    t = np.linspace(0.0, 0.5, sr // 2, endpoint=False, dtype=np.float32)
    trigger[sr : int(sr * 1.5), 0] = 0.4 * np.sin(2.0 * np.pi * 300.0 * t)

    cfg = AutoDuckingConfig(
        enabled=True,
        lookahead_ms=120,
        duck_db=-12.0,
        attack_ms=40,
        release_ms=200,
    )
    gain = compute_lookahead_ducking_gain(trigger, sr, cfg)
    assert gain.shape == (total,)
    # Well before lookahead (0.2s) -> ~0 dB (gain ~ 1.0)
    assert float(gain[int(0.2 * sr)]) > 0.98
    # Inside lookahead window just before speech onset (0.95s, 50ms before 1.0s) -> already ducking!
    assert float(gain[int(0.95 * sr)]) < 0.75
    # During speech (1.25s) -> heavily ducked (~ -12 dB = 0.251)
    assert float(gain[int(1.25 * sr)]) < 0.30


async def test_all_three_effect_tiers_and_bypass() -> None:
    sr = 48000
    tone = _make_tone_wav_bytes(duration_s=0.6, sr=sr, channels=2, amplitude=0.25)
    arr, _ = read_wav_float32(tone)

    ir_node = EffectChainNode(
        node_id="n-ir",
        plugin_id="builtin-ir",
        effect_name="hall",
        tier=EffectTier.WEB_IR_PRESET,
        parameters={"wet_dry_mix": 0.5},
    )
    ir_out = process_pedalboard_node(arr, sr, ir_node)
    assert ir_out.shape == arr.shape
    assert not np.allclose(ir_out, arr)

    dsp_node = EffectChainNode(
        node_id="n-dsp",
        plugin_id="builtin-dsp",
        effect_name="voice_chain",
        tier=EffectTier.BUILTIN_DSP,
        parameters={"low_cut_hz": 120.0, "gain_db": -6.0, "compressor_enabled": True},
    )
    dsp_out = process_pedalboard_node(arr, sr, dsp_node)
    assert not np.allclose(dsp_out, arr)

    bypass_node = dsp_node.model_copy(update={"bypass": True})
    assert np.allclose(process_pedalboard_node(arr, sr, bypass_node), arr)

    called = {"count": 0}

    async def _mock_vst(node: EffectChainNode, in_wav: bytes, sample_rate: int) -> bytes:
        called["count"] += 1
        data, s = read_wav_float32(in_wav)
        return write_wav_pcm24(data * 0.5, s)

    tl = TimelineJSON(
        episode_id="ep-fx",
        tracks=[
            TimelineTrack(
                track_id="t1",
                name="Main",
                track_type=TrackType.DIALOGUE_MAIN,
                clips=[
                    AudioClip(
                        clip_id="c1",
                        media_asset_id="a1",
                        start_ms=0,
                        duration_ms=600,
                        effect_chain=[
                            EffectChainNode(
                                node_id="n-vst",
                                plugin_id="ext-vst",
                                effect_name="pro_comp",
                                tier=EffectTier.EXTERNAL_VST,
                                parameters={"gain_db": -6.0},
                            )
                        ],
                    )
                ],
            )
        ],
    )
    async def _loader(aid: str) -> bytes:
        return tone

    rendered, report = await render_timeline(tl, _loader, external_fx_resolver=_mock_vst)
    assert called["count"] == 1
    assert report.sample_rate == 48000 and report.bit_depth == 24
    assert len(rendered) > 1000


def test_broadcast_loudness_presets_hit_targets() -> None:
    sr = 48000
    tone = _make_tone_wav_bytes(duration_s=2.0, freq_hz=440.0, amplitude=0.35, sr=sr, channels=2)
    arr, _ = read_wav_float32(tone)
    for preset in (
        LoudnessPreset.BROADCAST_EBU,
        LoudnessPreset.PODCAST_DRAMA,
        LoudnessPreset.WEB_STREAMING,
    ):
        norm, lufs, tp = normalize_loudness_broadcast(arr, sr, preset)
        target = LOUDNESS_TARGETS[preset]
        assert abs(lufs - target["lufs"]) <= 1.0, f"{preset}: got {lufs}, target {target['lufs']}"
        assert tp <= target["true_peak_dbtp"] + 0.05, f"{preset}: tp {tp} > {target['true_peak_dbtp']}"
        assert norm.shape == arr.shape


async def test_daw_exporters_rpp_sesx_and_zip() -> None:
    tone = _make_tone_wav_bytes(duration_s=0.5, sr=48000)
    tl = TimelineJSON(
        episode_id="ep-daw",
        tracks=[
            TimelineTrack(
                track_id="trk-1",
                name="主对白",
                track_type=TrackType.DIALOGUE_MAIN,
                clips=[
                    AudioClip(
                        clip_id="clip-1",
                        media_asset_id="asset-a",
                        start_ms=250,
                        duration_ms=500,
                        fade_in_ms=10,
                        fade_out_ms=12,
                    )
                ],
            )
        ],
    )
    rpp = export_reaper_rpp(tl, {"asset-a": "audio/asset-a.wav"}, project_title="测试剧")
    assert rpp.count("<") == rpp.count(">")
    assert "SAMPLERATE 48000 1 0" in rpp
    assert 'FILE "audio/asset-a.wav"' in rpp

    sesx = export_audition_sesx(tl, {"asset-a": "audio/asset-a.wav"}, project_title="测试剧")
    root = ET.fromstring(sesx)
    assert root.tag == "sesx"
    assert root.find("./session").attrib["sampleRate"] == "48000"

    async def _loader(aid: str) -> bytes:
        return tone

    zip_bytes, _, _ = await export_daw_bundle_zip(tl, _loader, project_title="测试剧")
    with zipfile.ZipFile(io.BytesIO(zip_bytes), "r") as zf:
        names = set(zf.namelist())
        assert {"audio/asset-a.wav", "project.rpp", "project.sesx"} <= names
        info = sf.info(io.BytesIO(zf.read("audio/asset-a.wav")))
        assert info.samplerate == 48000 and info.subtype == "PCM_24"


async def test_plugin_pipeline_hooks_pullback_polling_and_webhooks(tmp_path: Path) -> None:
    app = create_app(
        settings=Settings(
            database_url=f"sqlite+aiosqlite:///{tmp_path / 'pipe.db'}",
            storage_backend="memory",
            limiter_backend="memory",
            enable_builtin_mocks=True,
            plugin_secret_key="phase1-webhook-secret",
        )
    )
    sample_22k = _make_tone_wav_bytes(duration_s=0.6, sr=22050, subtype="PCM_16", amplitude=0.25)

    def _mock_transport_handler(request: httpx.Request) -> httpx.Response:
        if request.url.path == "/jobs":
            return httpx.Response(
                200,
                json={"status": "pending", "job_id": "ext-job-42", "poll_url": "https://ext.test/jobs/42"},
            )
        if request.url.path == "/jobs/42":
            return httpx.Response(
                200,
                json={"status": "succeeded", "audio_url": "https://cdn.test/ext_42.wav"},
            )
        if request.url.path == "/ext_42.wav":
            return httpx.Response(200, content=sample_22k)
        return httpx.Response(404)

    async with app.router.lifespan_context(app):
        transport = httpx.ASGITransport(app=app)
        async with httpx.AsyncClient(transport=transport, base_url="http://test") as client:
            # 1) Configure post-process hook on mock-tts (always trigger super_resolution)
            await client.patch(
                "/api/v1/plugins/mock-tts",
                json={
                    "extra_config": {
                        "post_process_hooks": [
                            {
                                "plugin_id": "mock-audio-process",
                                "operation": "super_resolution",
                                "condition_max_sample_rate": 48000,
                                "target_sample_rate": 48000,
                            }
                        ]
                    }
                },
            )
            pipe_resp = await client.post(
                "/api/v1/plugins/pipeline/synthesize",
                json={
                    "tts_request": {"text": "测试错字测试管线", "target_duration_ms": 600},
                    "plugin_id": "mock-tts",
                    "asset_name": "hooked_line",
                    "run_asr_qa": True,
                },
            )
            assert pipe_resp.status_code == 201, pipe_resp.text
            pdata = pipe_resp.json()
            assert pdata["hooks_applied"] == ["mock-audio-process:super_resolution"]
            assert pdata["media_asset"]["sample_rate"] == 48000
            assert pdata["qa_report"]["status"] in {"warning", "fail"}

            # 2) Register external HTTP plugin for polling + webhook tests
            await client.post(
                "/api/v1/plugins",
                json={
                    "plugin_id": "ext-async-tts",
                    "name": "External Async TTS",
                    "capability": "tts",
                    "provider_type": "http",
                    "endpoint_url": "https://ext.test",
                },
            )

            # 3) Test async submit + polling + URL pull-back into storage
            async with httpx.AsyncClient(transport=httpx.MockTransport(_mock_transport_handler)) as ext_client:
                async with app.state.session_factory() as session:
                    svc: PluginPipelineService = app.state.plugin_pipeline
                    job = await svc.submit_async_http_job(
                        session,
                        PluginCapability.TTS,
                        {"text": "异步任务"},
                        plugin_id="ext-async-tts",
                        http_client=ext_client,
                    )
                    assert job.status == "pending"
                    done = await svc.poll_external_job(
                        session, job.job_id, http_client=ext_client, max_attempts=2, interval_s=0.0
                    )
                    assert done.status == "succeeded"
                    assert done.media_asset_id is not None

            # 4) Webhook HMAC verification: reject bad signature (401), accept valid signature (200)
            b64_audio = base64.b64encode(sample_22k).decode("ascii")
            raw_hook = json.dumps(
                {
                    "event_id": "evt-hook-1",
                    "plugin_id": "ext-async-tts",
                    "capability": "tts",
                    "job_id": "job-webhook-1",
                    "status": "succeeded",
                    "payload": {"audio_b64": b64_audio},
                }
            ).encode("utf-8")

            bad = await client.post(
                "/api/v1/plugins/webhooks/ext-async-tts",
                content=raw_hook,
                headers={"Content-Type": "application/json", "X-Vox-Signature": "bad-sig"},
            )
            assert bad.status_code == 401

            good_sig = sign_webhook_payload(raw_hook, "phase1-webhook-secret")
            ok = await client.post(
                "/api/v1/plugins/webhooks/ext-async-tts",
                content=raw_hook,
                headers={"Content-Type": "application/json", "X-Vox-Signature": good_sig},
            )
            assert ok.status_code == 200, ok.text
            assert ok.json()["media_asset_id"] is not None


def test_alembic_0002_upgrade_downgrade_cycle(tmp_path: Path) -> None:
    db_file = tmp_path / "alembic_p1.db"
    env = os.environ.copy()
    env["DATABASE_URL"] = f"sqlite+aiosqlite:///{db_file}"
    alembic_bin = Path(sys.executable).parent / "alembic"

    for args in (["upgrade", "head"], ["downgrade", "0001_initial_schema"], ["upgrade", "head"]):
        proc = subprocess.run(
            [str(alembic_bin), *args],
            cwd=API_DIR,
            env=env,
            capture_output=True,
            text=True,
            check=False,
        )
        assert proc.returncode == 0, f"alembic {args} failed: {proc.stderr}"
