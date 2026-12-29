from __future__ import annotations

import re
from typing import Any

from vox_contracts import AssetContentTags, AssetKind

KIND_CATEGORY_ZH: dict[str, str] = {
    AssetKind.VOICE_MASTER.value: "角色音色",
    AssetKind.DIALOGUE_TAKE.value: "对白",
    AssetKind.BGM.value: "背景配乐",
    AssetKind.SFX.value: "动作音效",
    AssetKind.ROOM_TONE.value: "环境底噪",
    AssetKind.EXPORT_MASTER.value: "成品母带",
    AssetKind.VIDEO.value: "参考视频",
    AssetKind.IR_IMPULSE.value: "声场脉冲",
}

EMOTION_ZH_MAP: dict[str, str] = {
    "neutral": "中性",
    "calm": "沉稳",
    "happy": "明快",
    "excited": "兴奋",
    "sad": "悲伤",
    "angry": "愤怒",
    "fearful": "惊恐",
    "tense": "紧张",
    "urgent": "急促",
    "surprised": "惊讶",
    "whisper": "低语",
    "warm": "温情",
    "omni_scene": "整场连演",
}

_MOOD_LEXICON: tuple[tuple[str, str], ...] = (
    ("悬疑", "悬疑"),
    ("紧张", "紧张"),
    ("压迫", "压迫"),
    ("诡异", "诡异"),
    ("惊悚", "惊悚"),
    ("谍战", "谍战"),
    ("温情", "温情"),
    ("温暖", "温暖"),
    ("治愈", "治愈"),
    ("感人", "感人"),
    ("悲伤", "悲伤"),
    ("哀婉", "哀婉"),
    ("沉重", "沉重"),
    ("庄重", "庄重"),
    ("深沉", "深沉"),
    ("激昂", "激昂"),
    ("轻松", "轻松"),
    ("欢快", "欢快"),
    ("明亮", "明亮"),
    ("新闻", "新闻播报"),
    ("播报", "新闻播报"),
    ("脱口秀", "脱口秀"),
    ("访谈", "访谈"),
    ("克制", "克制"),
    ("冷冽", "冷峻"),
    ("冷峻", "冷峻"),
    ("释然", "释然"),
)

_SCENE_LEXICON: tuple[str, ...] = (
    "雨夜",
    "暴雨",
    "暴雪",
    "雪夜",
    "深夜",
    "午夜",
    "黄昏",
    "清晨",
    "早间",
    "钟表铺",
    "密室",
    "直播间",
    "电台",
    "火车站",
    "候车室",
    "便利店",
    "弄堂",
    "老街",
    "上海",
    "民国",
    "都市",
    "室内",
    "室外",
    "车内",
    "走廊",
    "大厅",
    "医院",
    "咖啡馆",
)

_ELEMENT_LEXICON: tuple[str, ...] = (
    "大提琴",
    "小提琴",
    "钢琴",
    "弦乐",
    "吉他",
    "鼓点",
    "合成器",
    "电子",
    "纯音乐",
    "纯器乐",
    "拨弦",
    "钟表",
    "滴答",
    "大摆钟",
    "雨声",
    "雷声",
    "风声",
    "汽笛",
    "门铃",
    "木门",
    "推门",
    "脚步",
    "皮靴",
    "高跟鞋",
    "枪声",
    "上膛",
    "火机",
    "碎裂",
    "玻璃",
    "茶杯",
    "瓷杯",
    "电话",
    "振铃",
    "对讲机",
    "电流",
    "雪花",
    "噪声",
    "麻雀",
    "乳胶手套",
    "纸张",
    "翻页",
    "手铐",
    "报时",
    "警笛",
    "呼吸",
    "鼓掌",
    "开关",
    "台灯",
)

_OPAQUE_NAME_RE = re.compile(r"^(?:ep-[0-9a-f]+|asset-[0-9a-f]+|dialogue_take|rendered_master)", re.IGNORECASE)


def _dedupe(items: list[str], limit: int = 16) -> list[str]:
    out: list[str] = []
    seen: set[str] = set()
    for raw in items:
        s = str(raw or "").strip()
        if not s or s.lower() in seen:
            continue
        seen.add(s.lower())
        out.append(s)
        if len(out) >= limit:
            break
    return out


def _truncate_text(text: str, max_len: int = 180) -> str:
    clean = re.sub(r"\s+", " ", (text or "").strip())
    if len(clean) <= max_len:
        return clean
    return clean[: max_len - 1].rstrip() + "…"


def build_human_asset_name(
    kind: AssetKind | str,
    *,
    character_name: str = "",
    text: str = "",
    scene_title: str = "",
    line_count: int = 0,
    fallback: str = "",
) -> str:
    """Produce human-readable asset names for cross-project reuse instead of opaque ep-xxx IDs."""
    k = kind.value if isinstance(kind, AssetKind) else str(kind)
    clean_text = re.sub(r"\s+", " ", (text or "").strip())
    if k == AssetKind.VOICE_MASTER.value and character_name:
        return f"音色母带 · {character_name}"
    if k == AssetKind.DIALOGUE_TAKE.value:
        if scene_title and line_count > 1:
            return f"{scene_title} · 多角色直出（{line_count}句）"
        if character_name and clean_text:
            snippet = clean_text[:22] + ("…" if len(clean_text) > 22 else "")
            return f"{character_name}：{snippet}"
        if clean_text:
            return clean_text[:28] + ("…" if len(clean_text) > 28 else "")
    if fallback and not _OPAQUE_NAME_RE.match(fallback):
        return fallback
    return fallback or KIND_CATEGORY_ZH.get(k, "音频素材")


def build_asset_content_tags(
    *,
    name: str,
    kind: AssetKind | str,
    text: str = "",
    prompt: str = "",
    scene_title: str = "",
    character_name: str = "",
    emotion_tag: str = "",
    sfx_hints: list[str] | None = None,
    bgm_mood: str = "",
    duration_ms: int = 0,
    source_engine: str = "",
    extra_tags: list[str] | None = None,
    reusable: bool | None = None,
) -> AssetContentTags:
    """Deterministically extract rich structured content tags for any uploaded or generated asset."""
    k = kind.value if isinstance(kind, AssetKind) else str(kind)
    category = KIND_CATEGORY_ZH.get(k, "音频素材")
    corpus = " ".join(
        part for part in (name, text, prompt, scene_title, bgm_mood, " ".join(sfx_hints or [])) if part
    )

    moods: list[str] = []
    if emotion_tag:
        mapped = EMOTION_ZH_MAP.get(emotion_tag.strip().lower())
        if mapped:
            moods.append(mapped)
    if bgm_mood:
        moods.append(bgm_mood.strip())
    for needle, label in _MOOD_LEXICON:
        if needle in corpus:
            moods.append(label)

    scenes: list[str] = []
    if scene_title:
        scenes.append(scene_title.strip())
    for sc in _SCENE_LEXICON:
        if sc in corpus:
            scenes.append(sc)

    elements: list[str] = []
    for hint in sfx_hints or []:
        if str(hint).strip():
            elements.append(str(hint).strip())
    for el in _ELEMENT_LEXICON:
        if el in corpus:
            elements.append(el)

    characters: list[str] = []
    if character_name:
        for ch in re.split(r"[/,，、\s]+", character_name.strip()):
            if ch:
                characters.append(ch)
    if k == AssetKind.VOICE_MASTER.value:
        cleaned = re.sub(r"^音色母带[_\-\s·]*", "", name).strip()
        if cleaned:
            characters.append(cleaned)

    usage_hints: list[str] = []
    if k == AssetKind.BGM.value:
        if duration_ms >= 30_000:
            usage_hints.append("可循环垫乐")
        elif duration_ms >= 10_000:
            usage_hints.append("短配乐/过渡")
        else:
            usage_hints.append("片花/进歌提示")
        if any(x in corpus for x in ("纯音乐", "纯器乐", "无人声", "配乐")):
            usage_hints.append("纯器乐无人声")
        if "新闻" in corpus:
            usage_hints.append("适合新闻播报")
        else:
            usage_hints.append("适合广播剧/播客")
    elif k == AssetKind.SFX.value:
        usage_hints.append("短音效/片花" if duration_ms < 5_000 else "长动作音效")
        usage_hints.append("可跨项目复用")
    elif k == AssetKind.ROOM_TONE.value:
        usage_hints.append("环境底噪铺底")
        usage_hints.append("可循环复用")
    elif k == AssetKind.VOICE_MASTER.value:
        usage_hints.append("角色参考音")
        usage_hints.append("支持多集复用")
    elif k == AssetKind.DIALOGUE_TAKE.value:
        if duration_ms >= 25_000 or emotion_tag == "omni_scene":
            usage_hints.append("整场多角色连演")
        else:
            usage_hints.append("单句对白片段")
    elif k == AssetKind.EXPORT_MASTER.value:
        usage_hints.append("成片归档母带")

    summary_src = text or prompt or (f"{scene_title} · {name}" if scene_title and scene_title not in name else name)
    summary = _truncate_text(summary_src, 180)

    keywords = _dedupe(
        [
            category,
            *moods,
            *scenes,
            *elements,
            *characters,
            *(extra_tags or []),
        ],
        limit=24,
    )

    is_reusable = (
        bool(reusable)
        if reusable is not None
        else k in {
            AssetKind.BGM.value,
            AssetKind.SFX.value,
            AssetKind.ROOM_TONE.value,
            AssetKind.VOICE_MASTER.value,
            AssetKind.IR_IMPULSE.value,
        }
    )

    return AssetContentTags(
        summary=summary,
        category=category,
        moods=_dedupe(moods, 10),
        scenes=_dedupe(scenes, 10),
        characters=_dedupe(characters, 8),
        instruments_or_elements=_dedupe(elements, 14),
        usage_hints=_dedupe(usage_hints, 8),
        source_engine=source_engine.strip(),
        language="zh",
        keywords=keywords,
        reusable=is_reusable,
    )


def merge_asset_content_tags(
    base: AssetContentTags,
    *,
    summary: str | None = None,
    category: str | None = None,
    moods: list[str] | None = None,
    scenes: list[str] | None = None,
    characters: list[str] | None = None,
    instruments_or_elements: list[str] | None = None,
    usage_hints: list[str] | None = None,
    source_engine: str | None = None,
    keywords: list[str] | None = None,
    reusable: bool | None = None,
) -> AssetContentTags:
    return AssetContentTags(
        summary=summary.strip() if summary else base.summary,
        category=category.strip() if category else base.category,
        moods=_dedupe([*base.moods, *(moods or [])], 12),
        scenes=_dedupe([*base.scenes, *(scenes or [])], 12),
        characters=_dedupe([*base.characters, *(characters or [])], 10),
        instruments_or_elements=_dedupe(
            [*base.instruments_or_elements, *(instruments_or_elements or [])], 16
        ),
        usage_hints=_dedupe([*base.usage_hints, *(usage_hints or [])], 10),
        source_engine=source_engine.strip() if source_engine else base.source_engine,
        language=base.language,
        keywords=_dedupe(
            [
                *base.keywords,
                *(moods or []),
                *(scenes or []),
                *(characters or []),
                *(instruments_or_elements or []),
                *(keywords or []),
            ],
            28,
        ),
        reusable=base.reusable if reusable is None else bool(reusable),
    )


def tags_to_search_tokens(tags: dict[str, Any] | None) -> list[str]:
    if not isinstance(tags, dict):
        return []
    tokens: list[str] = []
    for k in ("summary", "category", "source_engine"):
        val = tags.get(k)
        if val:
            tokens.append(str(val))
    for k in ("moods", "scenes", "characters", "instruments_or_elements", "usage_hints", "keywords"):
        arr = tags.get(k)
        if isinstance(arr, list):
            tokens.extend(str(x) for x in arr if x)
    return tokens
