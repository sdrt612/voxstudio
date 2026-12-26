from __future__ import annotations

import base64

import pytest

from vox_contracts import (
    ASRQARequest,
    AssetKind,
    AudioFXRequest,
    AudioProcessOperation,
    AudioProcessRequest,
    LLMChatMessage,
    LLMRequest,
    MediaSearchRequest,
    PluginCapability,
    TTSRequest,
)
from vox_plugin_sdk import (
    MockASRQAPlugin,
    MockAudioFXPlugin,
    MockAudioProcessPlugin,
    MockLLMPlugin,
    MockMediaSearchPlugin,
    MockTTSPlugin,
    create_default_mock_plugins,
    parse_webhook_envelope,
    sign_webhook_payload,
    verify_webhook_signature,
)
from vox_plugin_sdk.mocks.audio_gen import inspect_wav_bytes


def test_default_mock_registry_covers_all_six_capabilities() -> None:
    plugins = create_default_mock_plugins()
    caps = {p.capability for p in plugins.values()}
    assert caps == set(PluginCapability)


async def test_mock_tts_generates_48k_24bit_wav_honoring_target_duration() -> None:
    plugin = MockTTSPlugin()
    res = await plugin.synthesize(
        TTSRequest(text="测试语音", emotion_tag="tense", target_duration_ms=750)
    )
    assert res.audio_b64 is not None
    wav = base64.b64decode(res.audio_b64)
    info = inspect_wav_bytes(wav)
    assert info["sample_rate"] == 48000
    assert info["bit_depth"] == 24
    assert info["duration_ms"] == 750
    assert res.duration_ms == 750


async def test_mock_audio_process_supports_all_operations() -> None:
    plugin = MockAudioProcessPlugin()
    sr_res = await plugin.process(
        AudioProcessRequest(operation=AudioProcessOperation.SUPER_RESOLUTION)
    )
    assert sr_res.output_audio_b64 is not None
    assert inspect_wav_bytes(base64.b64decode(sr_res.output_audio_b64))["sample_rate"] == 48000

    denoise_res = await plugin.process(
        AudioProcessRequest(
            operation=AudioProcessOperation.DENOISE,
            audio_b64=sr_res.output_audio_b64,
        )
    )
    assert denoise_res.output_audio_b64 is not None

    stem_res = await plugin.process(
        AudioProcessRequest(operation=AudioProcessOperation.STEM_SEPARATION)
    )
    assert set(stem_res.stems_b64.keys()) == {"vocals", "accompaniment"}
    for stem_b64 in stem_res.stems_b64.values():
        info = inspect_wav_bytes(base64.b64decode(stem_b64))
        assert info["sample_rate"] == 48000
        assert info["bit_depth"] == 24


async def test_mock_asr_qa_clean_and_error_diffs() -> None:
    plugin = MockASRQAPlugin()
    ok = await plugin.inspect(ASRQARequest(expected_text="今晚的灯塔非常明亮"))
    assert ok.qa_report.status == "pass"
    assert ok.qa_report.cer == 0.0
    assert ok.qa_report.diffs == []

    err = await plugin.inspect(ASRQARequest(expected_text="这里有一句错字测试文本"))
    assert err.qa_report.status in {"warning", "fail"}
    assert err.qa_report.cer > 0.0
    assert len(err.qa_report.diffs) > 0

    forced = await plugin.inspect(
        ASRQARequest(expected_text="正常台词", params={"simulate_error": True})
    )
    assert forced.qa_report.cer > 0.0


async def test_mock_llm_returns_structured_script_json() -> None:
    plugin = MockLLMPlugin()
    res = await plugin.complete(
        LLMRequest(
            messages=[
                LLMChatMessage(role="user", content="旁白：雨夜街头。\n林默：快走！")
            ]
        )
    )
    assert res.parsed_json is not None
    scenes = res.parsed_json["scenes"]
    assert len(scenes) == 1
    assert len(scenes[0]["lines"]) == 2
    assert scenes[0]["lines"][1]["speaker"] == "林默"
    assert scenes[0]["lines"][1]["emotion_tag"] == "tense"


async def test_mock_media_search_returns_catalog_hits_with_copyright() -> None:
    plugin = MockMediaSearchPlugin()
    res = await plugin.search(
        MediaSearchRequest(query="海浪", kinds=[AssetKind.SFX], limit=5)
    )
    assert res.total >= 1
    assert res.hits[0].kind == AssetKind.SFX
    assert res.hits[0].copyright.commercial_allowed is True


async def test_mock_audio_fx_describe_and_render_roundtrips_raw_state() -> None:
    plugin = MockAudioFXPlugin()
    desc = await plugin.describe()
    assert {"phone", "walkie_talkie", "car", "hall", "behind_wall", "memory_echo"} <= set(
        desc.presets.keys()
    )
    assert len(desc.parameters) >= 3

    custom_state = base64.b64encode(b"custom-vst-state-v1").decode("ascii")
    rendered = await plugin.render(
        AudioFXRequest(
            effect_name="hall",
            parameters={"gain_db": -3.0},
            raw_state_b64=custom_state,
            audition_start_ms=0,
            audition_duration_ms=1000,
        )
    )
    assert rendered.raw_state_b64 == custom_state
    assert rendered.output_audio_b64 is not None
    info = inspect_wav_bytes(base64.b64decode(rendered.output_audio_b64))
    assert info["sample_rate"] == 48000
    assert info["bit_depth"] == 24
    assert info["duration_ms"] == 1000


def test_webhook_hmac_signing_and_verification() -> None:
    raw = (
        b'{"event_id":"e1","plugin_id":"ext-tts","capability":"tts",'
        b'"job_id":"j1","status":"succeeded","payload":{}}'
    )
    secret = "test-secret"
    sig = sign_webhook_payload(raw, secret)
    assert verify_webhook_signature(raw, sig, secret)
    assert verify_webhook_signature(raw, f"sha256={sig}", secret)
    assert not verify_webhook_signature(raw, "0" * 64, secret)

    env = parse_webhook_envelope(raw, signature=sig, secret=secret)
    assert env.event_id == "e1"
    with pytest.raises(ValueError, match="Invalid webhook signature"):
        parse_webhook_envelope(raw, signature="bad", secret=secret)
