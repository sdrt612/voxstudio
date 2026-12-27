from __future__ import annotations

from enum import StrEnum

CONTRACT_VERSION = "0.1.0"


class ProjectMode(StrEnum):
    AUDIOBOOK = "audiobook"
    RADIO_DRAMA = "radio_drama"
    RADIO_PROGRAM = "radio_program"
    VIDEO_DUBBING = "video_dubbing"


class ReviewStage(StrEnum):
    DRAFT = "draft"
    REVIEW_1 = "review_1"
    REVIEW_2 = "review_2"
    REVIEW_3 = "review_3"
    FINAL = "final"


class ReviewStatus(StrEnum):
    OPEN = "open"
    RESOLVED = "resolved"


class LoudnessPreset(StrEnum):
    BROADCAST_EBU = "broadcast_ebu"
    BROADCAST_ATSC = "broadcast_atsc"
    PODCAST_DRAMA = "podcast_drama"
    WEB_STREAMING = "web_streaming"


LOUDNESS_TARGETS: dict[LoudnessPreset, dict[str, float]] = {
    LoudnessPreset.BROADCAST_EBU: {"lufs": -23.0, "true_peak_dbtp": -1.5},
    LoudnessPreset.BROADCAST_ATSC: {"lufs": -24.0, "true_peak_dbtp": -1.5},
    LoudnessPreset.PODCAST_DRAMA: {"lufs": -18.0, "true_peak_dbtp": -1.5},
    LoudnessPreset.WEB_STREAMING: {"lufs": -14.0, "true_peak_dbtp": -1.0},
}


class PluginCapability(StrEnum):
    TTS = "tts"
    AUDIO_PROCESS = "audio_process"
    ASR_QA = "asr_qa"
    LLM = "llm"
    MEDIA_SEARCH = "media_search"
    AUDIO_FX = "audio_fx"


class PluginProviderType(StrEnum):
    MOCK = "mock"
    HTTP = "http"
    BUILTIN = "builtin"


class AssetKind(StrEnum):
    VOICE_MASTER = "voice_master"
    DIALOGUE_TAKE = "dialogue_take"
    BGM = "bgm"
    SFX = "sfx"
    ROOM_TONE = "room_tone"
    VIDEO = "video"
    IR_IMPULSE = "ir_impulse"
    EXPORT_MASTER = "export_master"


class EffectTier(StrEnum):
    WEB_IR_PRESET = "web_ir_preset"
    BUILTIN_DSP = "builtin_dsp"
    EXTERNAL_VST = "external_vst"


class TrackType(StrEnum):
    DIALOGUE_MAIN = "dialogue_main"
    DIALOGUE_OVERLAP = "dialogue_overlap"
    SFX_ANCHORED = "sfx_anchored"
    BGM = "bgm"
    ROOM_TONE = "room_tone"


class CanvasNodeType(StrEnum):
    SCRIPT_NODE = "script_node"
    SCENE_GROUP_NODE = "scene_group_node"
    CHARACTER_VOICE_NODE = "character_voice_node"
    TAKE_COMPARE_NODE = "take_compare_node"
    AUDIO_FX_NODE = "audio_fx_node"
    MUSIC_SFX_NODE = "music_sfx_node"
    REVIEW_STICKY_NODE = "review_sticky_node"


class ProjectRole(StrEnum):
    OWNER = "owner"
    DIRECTOR = "director"
    EDITOR = "editor"
    SOUND_DESIGNER = "sound_designer"
    REVIEWER = "reviewer"


class AudioProcessOperation(StrEnum):
    SUPER_RESOLUTION = "super_resolution"
    DENOISE = "denoise"
    STEM_SEPARATION = "stem_separation"
