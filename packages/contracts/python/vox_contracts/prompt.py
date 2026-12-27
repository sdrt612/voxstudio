from __future__ import annotations

from datetime import UTC, datetime
from typing import Literal

from pydantic import BaseModel, Field


def _utc_now() -> datetime:
    return datetime.now(UTC)


PromptCategory = Literal[
    "script_segment",
    "director_prompt",
    "canvas_director",
    "radio_rewrite",
    "music_qa",
]

SkillCategory = Literal[
    "seed_audio",
    "radio_program",
    "script",
    "music",
    "general",
]


class SystemPromptTemplate(BaseModel):
    prompt_key: str
    title: str
    category: PromptCategory
    description: str = ""
    content: str
    default_content: str
    variables: list[str] = Field(default_factory=list)
    is_customized: bool = False
    updated_at: datetime = Field(default_factory=_utc_now)


class CreationSkill(BaseModel):
    skill_id: str
    name: str
    slug: str
    category: SkillCategory = "seed_audio"
    program_formats: list[str] = Field(default_factory=list)
    description: str = ""
    content_md: str
    tags: list[str] = Field(default_factory=list)
    is_builtin: bool = False
    updated_at: datetime = Field(default_factory=_utc_now)


class QuickPromptTemplate(BaseModel):
    template_id: str
    name: str
    category: str
    description: str = ""
    template_text: str
    variables: list[str] = Field(default_factory=list)
    is_builtin: bool = True
