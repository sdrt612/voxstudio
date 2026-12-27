from __future__ import annotations

from datetime import UTC, datetime
from typing import Any, Literal

from pydantic import BaseModel, Field


def _utc_now() -> datetime:
    return datetime.now(UTC)


class CharacterBible(BaseModel):
    character_id: str
    name: str
    aliases: list[str] = Field(default_factory=list)
    voice_asset_id: str | None = None
    preferred_tts_plugin_id: str | None = None
    default_params: dict[str, Any] = Field(default_factory=dict)


class PinyinOverride(BaseModel):
    char_index: int = Field(ge=0)
    text: str
    pinyin: str


class WordDiffItem(BaseModel):
    op: str  # equal | replace | delete | insert
    expected: str = ""
    actual: str = ""
    start_index: int = Field(default=0, ge=0)
    end_index: int = Field(default=0, ge=0)


class QAReport(BaseModel):
    status: str = "pending"  # pending | pass | warning | fail
    transcript: str = ""
    cer: float = Field(default=0.0, ge=0.0)
    diffs: list[WordDiffItem] = Field(default_factory=list)
    checked_at: datetime | None = None
    plugin_id: str | None = None


class LineTake(BaseModel):
    take_id: str
    plugin_id: str
    media_asset_id: str
    duration_ms: int = Field(ge=0)
    emotion_tag: str = "neutral"
    speed_factor: float = Field(default=1.0, gt=0.0)
    params: dict[str, Any] = Field(default_factory=dict)
    created_at: datetime = Field(default_factory=_utc_now)


class ScriptLine(BaseModel):
    line_id: str
    character_id: str
    text: str
    prompt_directive: str = ""
    pinyin_overrides: list[PinyinOverride] = Field(default_factory=list)
    emotion_tag: str = "neutral"
    speed_factor: float = Field(default=1.0, gt=0.0, le=3.0)
    target_duration_ms: int | None = Field(default=None, ge=0)
    sfx_hints: list[str] = Field(default_factory=list)
    bgm_mood: str | None = None
    active_take_id: str | None = None
    takes: list[LineTake] = Field(default_factory=list)
    qa_report: QAReport | None = None


class ScriptScene(BaseModel):
    scene_id: str
    title: str
    description: str = ""
    production_mode: Literal["per_line", "seed_audio_omni"] = "per_line"
    scene_kind: Literal["dialogue", "audio_slot"] = "dialogue"
    slot_role: Literal["song", "jingle", "field_recording", "hotline_clip", "bed_music"] | None = None
    slot_media_asset_id: str | None = None
    slot_media_name: str | None = None
    slot_duration_ms: int | None = Field(default=None, ge=0)
    slot_track_type: Literal["bgm", "sfx_anchored", "dialogue_main"] | None = None
    slot_gain_db: float = 0.0
    slot_auto_ducking: bool = False
    director_prompt: str = ""
    is_dirty: bool = False
    attached_skill_ids: list[str] = Field(default_factory=list)
    omni_params: dict[str, Any] = Field(default_factory=dict)
    target_duration_s: int | None = Field(default=None, ge=0)
    segment_type: str | None = None
    room_tone_asset_id: str | None = None
    lines: list[ScriptLine] = Field(default_factory=list)


class ScriptIR(BaseModel):
    episode_id: str
    characters: list[CharacterBible] = Field(default_factory=list)
    scenes: list[ScriptScene] = Field(default_factory=list)
    version: int = Field(default=1, ge=1)
