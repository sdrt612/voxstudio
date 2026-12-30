"""Deterministic script structure validator & clean offline parser (VoxStudio v6.0)."""
from __future__ import annotations

import re
from typing import Any

META_SPEAKER_BLACKLIST: frozenset[str] = frozenset(
    {
        "剧名",
        "片名",
        "标题",
        "题材",
        "类型",
        "时长",
        "人物",
        "角色",
        "角色表",
        "人物表",
        "简介",
        "梗概",
        "时间",
        "地点",
        "场景",
        "场次",
        "音效",
        "配乐",
        "bgm",
        "sfx",
        "备注",
        "说明",
    }
)

_INVALID_SPEAKER_PREFIX_RE = re.compile(r"^[【\[(\（#\d]")
_SFX_BGM_TS_TEXT_RE = re.compile(
    r"^【\s*(?:音效|SFX|BGM|音乐|配乐|环境|底噪|转场|\d{1,2}[:：]\d{2})",
    re.IGNORECASE,
)
_BRACKET_ONLY_TEXT_RE = re.compile(r"^\[.*\]$", re.DOTALL)

_HEADER_META_LINE_RE = re.compile(
    r"^(?:剧名|片名|标题|题材|类型|时长|角色|人物表?|简介|梗概)\s*[：:]\s*(.*)$"
)
_STANDALONE_BOOK_TITLE_RE = re.compile(r"^《[^》]+》$")
_DURATION_META_RE = re.compile(r"约\s*\d+(?:\.\d+)?\s*(?:分钟|分|小时|秒)")
_CHAR_BIO_META_RE = re.compile(
    r"(?:^\s*[\u4e00-\u9fa5A-Za-z]{1,8}\s*[（(]\s*\d+\s*多?\s*岁|^\s*\d+\s*多?\s*岁)"
)

_SCENE_MARKER_PATTERNS: tuple[re.Pattern[str], ...] = (
    re.compile(r"^【\s*\d{1,2}[:：]\d{2}"),
    re.compile(r"^【?\s*第[一二三四五六七八九十\d]+[场幕]"),
    re.compile(r"^【?\s*场景[一二三四五六七八九十\d]+"),
    re.compile(r"^【?\s*Scene\s*\d+", re.IGNORECASE),
)

_SCENE_HEADER_PARSE_RE = re.compile(
    r"^【\s*\d{1,2}[:：]\d{2}.*】$"
    r"|^【?\s*(?:第[一二三四五六七八九十\d]+[场幕]|场景[一二三四五六七八九十\d]+|Scene\s*\d+)\b.*】?$",
    re.IGNORECASE,
)
_SFX_LINE_PARSE_RE = re.compile(
    r"^[【\[]\s*(?:音效|SFX|环境音?|底噪|转场)\s*[：:]\s*(.+?)\s*[】\]]$",
    re.IGNORECASE,
)
_BGM_LINE_PARSE_RE = re.compile(
    r"^[【\[]\s*(?:BGM|配乐|音乐)\s*[：:]\s*(.+?)\s*[】\]]$",
    re.IGNORECASE,
)
_DIALOGUE_LINE_PARSE_RE = re.compile(
    r"^([\u4e00-\u9fa5A-Za-z]{1,8})(?:\s*[（(]([^）)]*)[）)])?\s*[：:]\s*(.+)$"
)
_INLINE_TS_SFX_RE = re.compile(
    r"^【\s*\d{1,2}[:：]\d{2}\s*[｜|]\s*(音效|环境音?|配乐|BGM|悬疑音效)\s*】\s*(.+)$",
    re.IGNORECASE,
)
_PAREN_STRIP_RE = re.compile(r"[（(].*?[）)]")
_ROLE_NAME_EXTRACT_RE = re.compile(r"([\u4e00-\u9fa5A-Za-z]{1,8})(?:\s*[（(][^）)]*[）)])?")


def _is_illegal_speaker(name: str) -> str | None:
    """Return error reason if speaker name violates Rule 1, else None."""
    cleaned = name.strip()
    if not cleaned:
        return "说话人为空"
    if len(cleaned) < 1 or len(cleaned) > 12:
        return f"角色名长度非法（{len(cleaned)} 字，须在 1..12 字之间）"
    if _INVALID_SPEAKER_PREFIX_RE.match(cleaned):
        return "角色名不得以【、[、(、（、# 或数字开头"
    norm = re.sub(r"[\s：:]+$", "", cleaned).lower()
    if norm in META_SPEAKER_BLACKLIST:
        return f"角色名命中元信息黑名单「{norm}」"
    base_norm = _PAREN_STRIP_RE.sub("", norm).strip()
    if base_norm in META_SPEAKER_BLACKLIST:
        return f"角色名命中元信息黑名单「{base_norm}」"
    return None


def _count_explicit_scene_markers(raw_text: str) -> int:
    count = 0
    for raw_line in (raw_text or "").splitlines():
        s = raw_line.strip()
        if not s:
            continue
        if any(pat.match(s) for pat in _SCENE_MARKER_PATTERNS):
            count += 1
    return count


def _has_header_metadata(raw_text: str) -> bool:
    checked = 0
    for raw_line in (raw_text or "").splitlines():
        s = raw_line.strip()
        if not s:
            continue
        if _HEADER_META_LINE_RE.match(s):
            return True
        checked += 1
        if checked >= 10:
            break
    return False


def _infer_emotion_from_hint(hint: str, text: str) -> str:
    combined = f"{hint} {text}"
    if any(k in combined for k in ("怒", "喝", "斥", "吼", "暴躁")):
        return "angry"
    if any(k in combined for k in ("叹气", "悲", "哭", "哽咽", "绝望", "苦笑", "沉痛")):
        return "sad"
    if any(k in combined for k in ("喘", "紧张", "急", "冷笑", "警惕", "发紧", "压迫")):
        return "tense"
    if any(k in combined for k in ("恐惧", "发颤", "害怕", "惊恐", "倒吸")):
        return "fearful"
    if any(k in combined for k in ("惊讶", "一愣", "震惊", "失声")):
        return "surprised"
    if any(k in combined for k in ("笑", "开心", "轻松", "欢快", "打趣")):
        return "happy"
    if any(k in combined for k in ("轻柔", "温和", "沉稳", "冷静", "低声", "轻叹", "平静")):
        return "calm"
    if "！" in text or "!" in text:
        return "tense"
    return "neutral"


def validate_script_structure(
    raw_text: str,
    scenes: list[dict[str, Any]],
    characters: list[dict[str, Any]] | None = None,
) -> dict[str, Any]:
    """Deterministically validate segmented script structure against 6 broadcast hard rules."""
    errors: list[str] = []
    warnings: list[str] = []

    char_id_to_name: dict[str, str] = {}
    char_names_raw: list[str] = []
    if characters:
        for ch in characters:
            if not isinstance(ch, dict):
                continue
            cname = str(ch.get("name") or "").strip()
            cid = str(ch.get("character_id") or "").strip()
            if cid and cname:
                char_id_to_name[cid] = cname
            if cname:
                char_names_raw.append(cname)

    scenes_list = list(scenes or [])
    speaker_line_counts: dict[str, int] = {}
    all_lines_flat: list[tuple[str, str, str]] = []  # (line_id, speaker, text)
    total_valid_lines = 0
    has_audio_slot = False

    for s_idx, sc in enumerate(scenes_list, start=1):
        if not isinstance(sc, dict):
            errors.append(f"场次 #{s_idx} 格式非法（必须为对象）")
            continue
        if sc.get("scene_kind") == "audio_slot":
            has_audio_slot = True
            continue
        sc_lines = sc.get("lines") or []
        for l_idx, ln in enumerate(sc_lines, start=1):
            if not isinstance(ln, dict):
                errors.append(f"场次 #{s_idx} 台词 #{l_idx} 格式非法")
                continue
            line_id = str(ln.get("line_id") or f"s{s_idx}-line-{l_idx}")
            raw_speaker = str(ln.get("speaker") or ln.get("character") or "").strip()
            if not raw_speaker:
                cid = str(ln.get("character_id") or "").strip()
                raw_speaker = char_id_to_name.get(cid, cid)
            text = str(ln.get("text") or "").strip()

            # Rule 6: non-empty text
            if not text:
                errors.append(f"台词 [{line_id}] 正文为空（speaker={raw_speaker or '未知'}）")
                continue

            total_valid_lines += 1
            all_lines_flat.append((line_id, raw_speaker, text))
            if raw_speaker:
                speaker_line_counts[raw_speaker] = speaker_line_counts.get(raw_speaker, 0) + 1

            # Rule 1: forbid metadata-polluted speaker names
            bad_reason = _is_illegal_speaker(raw_speaker)
            if bad_reason:
                errors.append(
                    f"非法说话人「{raw_speaker}」（line_id={line_id}）：{bad_reason}"
                )

            # Rule 2: forbid SFX / BGM / timestamp lines kept in spoken text
            compact_text = re.sub(r"\s+", "", text)
            if _SFX_BGM_TS_TEXT_RE.match(compact_text) or _BRACKET_ONLY_TEXT_RE.match(compact_text):
                errors.append(
                    f"台词 [{line_id}] 正文包含音效/配乐/时间戳标记「{text[:32]}」，"
                    "应移入 sfx_hints / bgm_mood 或作为场次标题，不得保留在口播正文 text 中"
                )

    # Rule 3: forbid header metadata leaking into the first 5 dialogue lines
    has_header = _has_header_metadata(raw_text)
    if has_header:
        for line_id, speaker, text in all_lines_flat[:5]:
            if _STANDALONE_BOOK_TITLE_RE.match(text):
                errors.append(
                    f"头部剧名误拆为台词（line_id={line_id}，speaker={speaker}）：「{text}」"
                )
            elif _DURATION_META_RE.search(text) and speaker in {"时长", "简介", "梗概", "旁白", "备注"}:
                errors.append(
                    f"头部时长元信息误拆为台词（line_id={line_id}，speaker={speaker}）：「{text[:40]}」"
                )
            elif _DURATION_META_RE.fullmatch(text):
                errors.append(
                    f"头部时长元信息误拆为台词（line_id={line_id}，speaker={speaker}）：「{text[:40]}」"
                )
            elif _CHAR_BIO_META_RE.search(text):
                errors.append(
                    f"头部人物设定介绍误拆为台词（line_id={line_id}，speaker={speaker}）：「{text[:40]}」"
                )

    # Rule 4: explicit scene collapse check
    explicit_markers = _count_explicit_scene_markers(raw_text)
    if explicit_markers >= 2 and len(scenes_list) <= 1:
        errors.append(
            f"检测到原文包含 {explicit_markers} 个显式场次/时间段，但被压进了 {len(scenes_list)} 个场次，请按场次正确拆分"
        )

    # Rule 5: character list consistency & deduplication
    if characters is not None:
        seen_lower: set[str] = set()
        for cname in char_names_raw:
            low = cname.lower()
            if low in seen_lower:
                warnings.append(f"角色表存在重复角色「{cname}」")
            seen_lower.add(low)
            if len(cname) > 15:
                errors.append(f"角色表角色名过长（{len(cname)} 字 > 15 字）：「{cname[:24]}…」")
            else:
                ch_bad = _is_illegal_speaker(cname)
                if ch_bad:
                    errors.append(f"角色表包含非法角色「{cname}」：{ch_bad}")
            if speaker_line_counts.get(cname, 0) == 0:
                errors.append(f"角色表存在 0 句台词的孤立角色「{cname}」")

    # Rule 6: basic completeness check
    if len(scenes_list) < 1:
        errors.append("拆分结果缺少场次（len(scenes) < 1）")
    if total_valid_lines < 1 and not has_audio_slot:
        errors.append("拆分结果缺少有效台词（总有效台词数为 0）")

    stats = {
        "scene_count": len(scenes_list),
        "line_count": total_valid_lines,
        "speaker_count": len(speaker_line_counts),
        "speakers": sorted(speaker_line_counts.keys()),
        "explicit_scene_markers": explicit_markers,
        "character_count": len(char_names_raw) if characters is not None else len(speaker_line_counts),
        "error_count": len(errors),
        "warning_count": len(warnings),
    }
    return {
        "passed": len(errors) == 0,
        "errors": errors,
        "warnings": warnings,
        "stats": stats,
    }


def parse_script_offline_clean(raw_text: str) -> list[dict[str, Any]]:
    """Clean deterministic rule-based script parser for pure manual offline mode (never splits metadata by colon)."""
    if not (raw_text or "").strip():
        return []

    scenes: list[dict[str, Any]] = []
    cur_scene: dict[str, Any] | None = None
    pending_sfx: list[str] = []
    pending_bgm: str | None = None
    header_seen = False
    known_role_hints: set[str] = set()

    def _ensure_scene(default_title: str = "场景一") -> dict[str, Any]:
        nonlocal cur_scene
        if cur_scene is None:
            cur_scene = {
                "scene_id": f"scene-{len(scenes) + 1}",
                "title": default_title,
                "description": "",
                "lines": [],
            }
            scenes.append(cur_scene)
        return cur_scene

    def _flush_pending_to_line(line: dict[str, Any]) -> None:
        nonlocal pending_sfx, pending_bgm
        if pending_sfx:
            line["sfx_hints"] = [*line.get("sfx_hints", []), *pending_sfx]
            pending_sfx = []
        if pending_bgm and not line.get("bgm_mood"):
            line["bgm_mood"] = pending_bgm
            pending_bgm = None

    for raw_line in raw_text.splitlines():
        s = raw_line.strip()
        if not s:
            continue
        if re.fullmatch(r"[-=—*_]{3,}", s):
            continue

        # 1) Ignore header metadata lines (剧名/片名/标题/题材/类型/时长/角色/人物表/简介/梗概)
        hm = _HEADER_META_LINE_RE.match(s)
        if hm:
            header_seen = True
            if re.match(r"^(?:角色|人物表?)\s*[：:]", s):
                rhs = hm.group(1) or ""
                for part in re.split(r"[、,，;；/]", rhs):
                    rm = _ROLE_NAME_EXTRACT_RE.match(part.strip())
                    if rm:
                        cand = rm.group(1).strip()
                        if cand and not _is_illegal_speaker(cand):
                            known_role_hints.add(cand)
            continue

        if header_seen and cur_scene is None and _STANDALONE_BOOK_TITLE_RE.match(s):
            continue

        # 2) Inline timestamp + SFX/BGM marker (e.g. 【0:00｜音效】 暴雨声...)
        its = _INLINE_TS_SFX_RE.match(s)
        if its:
            tag_kind = its.group(1).lower()
            cue = its.group(2).strip()
            if cue:
                if "bgm" in tag_kind or "配乐" in tag_kind:
                    pending_bgm = cue
                    if cur_scene and cur_scene["lines"] and not cur_scene["lines"][-1].get("bgm_mood"):
                        cur_scene["lines"][-1]["bgm_mood"] = cue
                        pending_bgm = None
                else:
                    pending_sfx.append(cue)
            continue

        # 3) Explicit scene header line (NEVER split by colon)
        if _SCENE_HEADER_PARSE_RE.match(s):
            title = s.strip("【】[] ").strip() or f"场景 {len(scenes) + 1}"
            if cur_scene is not None and not cur_scene["lines"] and not pending_sfx and not pending_bgm:
                cur_scene["title"] = title
            else:
                if cur_scene is not None and cur_scene["lines"] and pending_sfx:
                    cur_scene["lines"][-1]["sfx_hints"].extend(pending_sfx)
                    pending_sfx = []
                cur_scene = {
                    "scene_id": f"scene-{len(scenes) + 1}",
                    "title": title,
                    "description": "",
                    "lines": [],
                }
                scenes.append(cur_scene)
            continue

        # 4) SFX / Ambient lines
        sm = _SFX_LINE_PARSE_RE.match(s)
        if sm:
            cue = sm.group(1).strip()
            if cue:
                if cur_scene is not None and cur_scene["lines"]:
                    cur_scene["lines"][-1]["sfx_hints"].append(cue)
                else:
                    pending_sfx.append(cue)
            continue

        # 5) BGM / Music lines
        bm = _BGM_LINE_PARSE_RE.match(s)
        if bm:
            mood = bm.group(1).strip()
            if mood:
                if cur_scene is not None and cur_scene["lines"] and not cur_scene["lines"][-1].get("bgm_mood"):
                    cur_scene["lines"][-1]["bgm_mood"] = mood
                else:
                    pending_bgm = mood
            continue

        # Ignore unparsed pure bracket directives like 【停顿两秒】 or [转场]
        compact = re.sub(r"\s+", "", s)
        if _SFX_BGM_TS_TEXT_RE.match(compact) or _BRACKET_ONLY_TEXT_RE.match(compact):
            continue
        if re.fullmatch(r"【[^】]{1,24}】", s):
            inner = s.strip("【】").strip()
            if inner:
                pending_sfx.append(inner)
            continue

        # 6) Standard dialogue line: ^([\u4e00-\u9fa5A-Za-z]{1,8})(?:[（(][^）)]*[）)])?\s*[：:]\s*(.+)$
        dm = _DIALOGUE_LINE_PARSE_RE.match(s)
        if dm:
            speaker = dm.group(1).strip()
            hint = (dm.group(2) or "").strip()
            text = dm.group(3).strip()
            if not _is_illegal_speaker(speaker) and text:
                sc = _ensure_scene()
                l_idx = len(sc["lines"]) + 1
                s_idx = len(scenes)
                line_obj: dict[str, Any] = {
                    "line_id": f"s{s_idx}-line-{l_idx}",
                    "speaker": speaker,
                    "text": text,
                    "emotion_tag": _infer_emotion_from_hint(hint, text),
                    "sfx_hints": [],
                    "bgm_mood": None,
                }
                _flush_pending_to_line(line_obj)
                sc["lines"].append(line_obj)
                continue

        # 7) Fallback: pure narration line (skip standalone book titles or obvious bio metadata)
        if _STANDALONE_BOOK_TITLE_RE.match(s) or (header_seen and _CHAR_BIO_META_RE.search(s)):
            continue
        sc = _ensure_scene()
        l_idx = len(sc["lines"]) + 1
        s_idx = len(scenes)
        narration: dict[str, Any] = {
            "line_id": f"s{s_idx}-line-{l_idx}",
            "speaker": "旁白",
            "text": s,
            "emotion_tag": _infer_emotion_from_hint("", s),
            "sfx_hints": [],
            "bgm_mood": None,
        }
        _flush_pending_to_line(narration)
        sc["lines"].append(narration)

    # Drop completely empty scenes and renumber sequentially
    non_empty = [sc for sc in scenes if sc.get("lines")]
    for s_idx, sc in enumerate(non_empty, start=1):
        sc["scene_id"] = f"scene-{s_idx}"
        for l_idx, ln in enumerate(sc["lines"], start=1):
            ln["line_id"] = f"s{s_idx}-line-{l_idx}"
    return non_empty
