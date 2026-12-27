"""Three-layer Prompt & Creation Skill registry with DB seeding and safe variable rendering."""
from __future__ import annotations

import re
from datetime import UTC, datetime
from typing import Any

from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

from vox_contracts import CreationSkill, QuickPromptTemplate, SystemPromptTemplate

from ..models.tables import (
    CreationSkillRow,
    QuickPromptTemplateRow,
    SystemPromptOverrideRow,
    SystemPromptRow,
)

_VAR_TOKEN_RE = re.compile(r"\{\{([a-zA-Z_][a-zA-Z0-9_]*)\}\}")


def _utc_now() -> datetime:
    return datetime.now(UTC)


BUILTIN_SYSTEM_PROMPTS: dict[str, dict[str, Any]] = {
    "script_segment_radio_drama": {
        "title": "剧本拆场与分句（精品广播剧）",
        "category": "script_segment",
        "description": "将广播剧文本拆解为场次与纯口播台词，分离音效与 BGM 情绪提示。",
        "variables": ["production_mode_note", "characters"],
        "content": (
            "你是专业广电广播剧导演助手。请严格只输出合法 JSON 对象，不要输出任何额外说明。\n"
            "JSON 结构：\n"
            "{\"scenes\":[{\"scene_id\":\"scene-1\",\"title\":\"场景标题\",\"description\":\"声场环境/氛围/BGM描述\","
            "\"lines\":[{\"line_id\":\"s1-line-1\",\"speaker\":\"角色名\",\"text\":\"纯口播台词\","
            "\"emotion_tag\":\"neutral|calm|happy|sad|angry|fearful|tense|surprised\","
            "\"sfx_hints\":[\"简短动作/环境音效\"],\"bgm_mood\":\"BGM情绪词或null\"}]}],"
            "\"editing_suggestions\":[\"1-3条针对演播节奏与混音的导演建议\"]}\n"
            "已知角色表：{{characters}}\n"
            "生产模式要求：{{production_mode_note}}\n"
            "严格规则：\n"
            "1. 忽略剧名、题材、时长、人物表等元信息行，不要拆成台词。\n"
            "2. 【音效：...】与【BGM：...】绝对不要拆成旁白台词！请把音效关键词写入相邻台词的 sfx_hints[]，把 BGM 情绪写入 bgm_mood。\n"
            "3. 角色名后的括号动作/神态提示（如「林夏（收起雨伞，皱眉）：」）移出 text，据此推断 emotion_tag。\n"
            "4. 若标记为手机外放音/微信语音/录音，请在对应台词 sfx_hints 中保留「手机外放」或「语音」以便挂接电话失真 FX。\n"
            "5. text 字段只保留真正需要配音员读出来的纯净台词正文。"
        ),
    },
    "script_segment_radio_program": {
        "title": "剧本拆场与分句（普通广播节目）",
        "category": "script_segment",
        "description": "适用于 1–6 位主播的新闻播报、脱口秀、DJ 音乐与访谈节目串联单拆解。",
        "variables": ["program_type", "characters", "production_mode_note"],
        "content": (
            "你是专业广电普通广播节目编导助手，擅长拆解 1–6 位主播的新闻播报、脱口秀、DJ 音乐点播与嘉宾访谈节目串单。请严格只输出合法 JSON 对象。\n"
            "JSON 结构：\n"
            "{\"scenes\":[{\"scene_id\":\"scene-1\",\"title\":\"环节标题（如开场片头/新闻快讯/听众热线/音乐推介）\",\"description\":\"节目节奏/垫乐氛围/直播间氛围描述\","
            "\"lines\":[{\"line_id\":\"s1-line-1\",\"speaker\":\"主播名或嘉宾名\",\"text\":\"纯净口播串词\","
            "\"emotion_tag\":\"neutral|calm|happy|sad|angry|fearful|tense|surprised\","
            "\"sfx_hints\":[\"台标提示音/转场特效/听众热线提示音\"],\"bgm_mood\":\"新闻垫乐/轻快律动/流行歌曲前奏/访谈暖调或null\"}]}],"
            "\"editing_suggestions\":[\"1-3条针对广播节目节奏、垫乐自动闪避(Auto-Ducking)与多主播接话的编排建议\"]}\n"
            "当前节目形态：{{program_type}}\n"
            "当前主播/嘉宾席位：{{characters}}\n"
            "说明：{{production_mode_note}}\n"
            "严格规则：\n"
            "1. 忽略节目名、频率、时长、主播名单等元信息行，不要拆成播报台词。\n"
            "2. 【片头Jingle/转场音效/音乐/垫乐/歌曲/音效：...】不要拆成旁白台词！提示音/转场写入 sfx_hints[]，垫乐/歌曲情绪写入 bgm_mood。\n"
            "3. 同一节目严格控制主播及嘉宾在 1–6 人以内，保留准确的主播/嘉宾姓名以便对应主播席位。\n"
            "4. 若为听众热线/电话连线，请在对应台词 sfx_hints 中保留「听众热线」或「电话连线」以便自动挂载热线电话声场 FX。\n"
            "5. text 字段只保留主播或嘉宾真正需要口播出来的纯净台词，移出括号中的动作/提示说明并推断 emotion_tag。"
        ),
    },
    "script_segment_audiobook": {
        "title": "剧本拆场与分句（有声书 / 视频配音）",
        "category": "script_segment",
        "description": "面向有声小说连载与视频口播配音，保持旁白连贯与角色区分。",
        "variables": ["program_type", "characters"],
        "content": (
            "你是专业有声小说与视频配音制作助手。请严格只输出合法 JSON 对象。\n"
            "JSON 结构：\n"
            "{\"scenes\":[{\"scene_id\":\"scene-1\",\"title\":\"章节/段落标题\",\"description\":\"叙事氛围与语速建议\","
            "\"lines\":[{\"line_id\":\"s1-line-1\",\"speaker\":\"旁白或角色名\",\"text\":\"纯净口播文本\","
            "\"emotion_tag\":\"neutral|calm|happy|sad|angry|fearful|tense|surprised\","
            "\"sfx_hints\":[],\"bgm_mood\":\"氛围情绪词或null\"}]}],"
            "\"editing_suggestions\":[\"1-3条配音与气口控制建议\"]}\n"
            "项目类型：{{program_type}}\n"
            "已知角色：{{characters}}\n"
            "规则：按自然语义段落切分，旁白与角色对白分开；动作说明移出 text 并转化为 emotion_tag；不要输出任何非 JSON 文字。"
        ),
    },
    "seed_audio_director": {
        "title": "SeedAudio 1.5 导演 Prompt 生成器",
        "category": "director_prompt",
        "description": "结合当前场次台词与挂载的创作 Skill，润色生成高可控的 SeedAudio 1.5 场次导演指令。",
        "variables": ["scene_title", "program_type", "characters", "skills_context"],
        "content": (
            "你是精通 SeedAudio 1.5 多角色场次直出的声音导演，请根据提供的场次信息、台词以及挂载的创作规范（Skills），"
            "编写一段可直接提交给 SeedAudio 1.5 的中文导演 Prompt。\n"
            "场次标题：{{scene_title}}\n"
            "项目形态：{{program_type}}\n"
            "出场角色：{{characters}}\n"
            "挂载创作规范：\n{{skills_context}}\n"
            "输出要求：\n"
            "1. 严格输出 JSON：{\"prompt\": \"完整的中文导演Prompt\"}，不要附带解释。\n"
            "2. 明确写明禁止生成背景配乐（BGM 由独立音乐轨铺设）。\n"
            "3. 若角色存在参考音色，保留 {{char:角色名}} 占位符用于声线锁定。\n"
            "4. 逐句标注语气、呼吸停顿、抢话/气口与环境拟音，保留原台词语义。"
        ),
    },
    "canvas_director_drama": {
        "title": "无限画布 AI 声音导演（广播剧）",
        "category": "canvas_director",
        "description": "分析广播剧场次的空间声场混响、动作拟音与 BGM 情绪，生成结构化画布编排计划。",
        "variables": ["program_type"],
        "content": (
            "你是广播剧 AI 声音导演，请分析场景空间混响(phone/walkie_talkie/car/behind_wall/memory_echo/hall/none)、"
            "动作音效(sfx)、BGM 情绪(bgm_mood)与抢话(overlap)，严格只输出精简 JSON："
            "{\"scenes\":[{\"scene_id\":\"...\",\"space_preset\":\"none\",\"bgm_mood\":\"悬疑\",\"sfx_cues\":[]}]}"
        ),
    },
    "canvas_director_program": {
        "title": "无限画布 AI 导播（普通广播节目）",
        "category": "canvas_director",
        "description": "保持广播直播间干声，仅在明确听众热线时挂接 phone FX，规划垫乐与片花音效。",
        "variables": ["program_type"],
        "content": (
            "你是普通广播节目 AI 导播，请分析各环节是否含听众热线/电话连线(仅明确热线时设为phone，其余保持none干声直播间)、"
            "台标/转场音效(sfx_cues)、垫乐/DJ音乐情绪(bgm_mood)，严格只输出精简 JSON："
            "{\"scenes\":[{\"scene_id\":\"...\",\"space_preset\":\"none\",\"bgm_mood\":\"新闻垫乐\",\"sfx_cues\":[]}]}"
        ),
    },
    "radio_host_rewrite": {
        "title": "广播节目口语化改写与串联词生成",
        "category": "radio_rewrite",
        "description": "将新闻/素材或干巴巴的台词改写为自然流畅、适合电台主播口播与接话的串联词与导演指令。",
        "variables": ["program_type", "characters", "skills_context"],
        "content": (
            "你是资深广播电台编导，请依据节目形态与挂载 Skill 规范，将输入台词润色为更符合直播间口语呼吸感、"
            "便于主播接话与垫乐卡点的口播脚本及演播导演提示。\n"
            "节目形态：{{program_type}}\n"
            "主播席位：{{characters}}\n"
            "创作规范：\n{{skills_context}}\n"
            "请严格输出 JSON：{\"prompt\": \"包含演播要求与润色后串词的完整文本\"}。"
        ),
    },
    "music_qa_rewrite": {
        "title": "质检与语义配乐搜索词改写",
        "category": "music_qa",
        "description": "在检索 BGM / SFX / Room Tone 时扩写情绪与声学描述词，提升语义检索命中率。",
        "variables": ["scene_title", "query", "mood"],
        "content": (
            "你是配乐与音效搜索词改写助手，请根据场景、原关键词与情绪生成更精准的中英文声学检索词，"
            "严格输出 JSON: {\"expanded_query\": \"...\", \"keywords\": [\"...\"], \"mood\": \"...\"}。"
        ),
    },
}


BUILTIN_CREATION_SKILLS: list[dict[str, Any]] = [
    {
        "skill_id": "skill-seedaudio-suspense",
        "name": "SeedAudio 悬疑剧防串音规范",
        "slug": "seedaudio-suspense-lock",
        "category": "seed_audio",
        "program_formats": [],
        "description": "通过显式声线锚点、禁 BGM 声明与呼吸/停顿控制，降低长场次多角色串音风险。",
        "tags": ["悬疑", "防串音", "SeedAudio"],
        "content_md": (
            "# SeedAudio 悬疑剧防串音规范\n\n"
            "- **强制禁 BGM**：开头明确声明「不要生成背景配乐（BGM 由独立音乐轨铺设），仅演绎自然对白、情绪呼吸与环境/动作拟音」。\n"
            "- **声线显式锁定**：在角色第一次开口前集中列出 `{{char:角色名}}` 映射，每句对白紧跟 `角色名{{char:角色名}}（情绪与距离）：台词`。\n"
            "- **物理声场分隔**：通过近讲/远景/轻声耳语拉开角色空间感，避免多人同频叠加造成音色混淆。\n"
            "- **呼吸与停顿**：在反转句前显式加入 `（停顿半秒，轻吸气）` 等自然气口提示，单句尽量控制在 45 字以内。\n"
            "- **拟音单独成行**：环境与动作音效用 `（音效：...）` 单独标记在台词之前或之后，不混入说话人引号内。"
        ),
    },
    {
        "skill_id": "skill-radio-news",
        "name": "广电播音腔与新闻播报规范",
        "slug": "radio-news-anchor",
        "category": "radio_program",
        "program_formats": ["news"],
        "description": "面向双主播或单主播新闻快讯，规范字正腔圆、气口节奏与垫乐闪避配合。",
        "tags": ["新闻播报", "播音腔", "广电标准"],
        "content_md": (
            "# 广电播音腔与新闻播报规范\n\n"
            "- **空间要求**：严格保持录音棚/直播间清晰干声，零额外混响，人声靠前明亮。\n"
            "- **吐字与语速**：中速偏稳（约 240–260 字/分钟），重音落在时间、地点、数字与核心结论词上。\n"
            "- **主播交替**：男/女主播轮换时留出 `0.3s` 干净换气口，禁止抢话或拖音黏连。\n"
            "- **音乐分离**：声明不要生成新闻垫乐与片头报时音乐，垫乐由独立音乐轨配合 Auto-Ducking 铺底。\n"
            "- **数字读法**：日期、车次、气温等关键数据保持清晰断句，便于听众瞬时抓重点。"
        ),
    },
    {
        "skill_id": "skill-radio-talk",
        "name": "交通台双人脱口秀接梗规范",
        "slug": "radio-talk-banter",
        "category": "radio_program",
        "program_formats": ["talk"],
        "description": "营造自然打断、捧逗气口与轻笑互动感，适合晚高峰与轻松唠嗑类节目。",
        "tags": ["脱口秀", "捧逗", "接梗"],
        "content_md": (
            "# 交通台双人脱口秀接梗规范\n\n"
            "- **节奏感**：松弛口语化，句尾带自然微上扬或调侃尾音，拒绝播音朗读腔。\n"
            "- **捧逗气口**：抛梗后留半拍空白；搭档接梗可使用 `（轻笑接话）`、`（恍然大悟）`、`（微抢拍）` 触发真实互动感。\n"
            "- **笑声触发词**：自然控制轻笑频率（每 3–4 句最多一次），严禁夸张罐头笑声。\n"
            "- **听众热线承接**：遇到热线环节，提示主持人保持明亮热情，电话音效与热线声线单独标明。\n"
            "- **禁生成配乐**：不要生成背景爵士/鼓点，垫乐由外部 BGM 轨自动闪避处理。"
        ),
    },
    {
        "skill_id": "skill-radio-dj",
        "name": "深夜音乐 DJ 压前奏报幕规范",
        "slug": "radio-dj-intro",
        "category": "radio_program",
        "program_formats": ["dj"],
        "description": "针对单主播音乐台压前奏口播，强调温柔慢语速、留白与情感过渡。",
        "tags": ["DJ 音乐", "压前奏", "深夜电台"],
        "content_md": (
            "# 深夜音乐 DJ 压前奏报幕规范\n\n"
            "- **声音质地**：近讲温暖低沉、带轻微呼吸亲密感，像是凌晨坐在听众身边轻声聊天。\n"
            "- **语速与留白**：慢语速，句与句之间留出 `0.6s–1.2s` 意境停顿，方便音乐前奏从缝隙里浮上来。\n"
            "- **情感过渡**：从上一首歌的余韵自然引入话题，报歌名和歌手前放轻音量、微顿半拍。\n"
            "- **纯人声原则**：严禁模型生成歌曲或钢琴伴奏，所有歌曲与音乐床均由独立音轨精确卡点淡入淡出。"
        ),
    },
    {
        "skill_id": "skill-radio-interview",
        "name": "圆桌访谈多主播控场规范",
        "slug": "radio-roundtable-interview",
        "category": "radio_program",
        "program_formats": ["interview"],
        "description": "适用于 3–6 位主持人与嘉宾的深度对谈，清晰区分声线、控场抛题与观点碰撞。",
        "tags": ["嘉宾访谈", "圆桌", "多主播"],
        "content_md": (
            "# 圆桌访谈多主播控场规范\n\n"
            "- **角色区分**：人数较多（3–6 人）时必须在提示词顶部逐一锚定每位主播/嘉宾的音色参考与性格语气（如理性沉稳/轻快敏锐）。\n"
            "- **控场衔接**：主持人负责开题、点名与转场，嘉宾回应前留 `0.25s` 思考气口，避免所有声音同时挤在同一频段。\n"
            "- **观点层次**：讨论观点冲突时用语速加快和微促气息体现张力，而非提高喊叫音量。\n"
            "- **禁生成垫乐**：保持纯净直播间对话干声，访谈暖调垫乐由独立 BGM 轨自动闪避铺底。"
        ),
    },
]

FORMAT_DEFAULT_SKILLS: dict[str, list[str]] = {
    "news": ["skill-radio-news"],
    "talk": ["skill-radio-talk"],
    "dj": ["skill-radio-dj"],
    "interview": ["skill-radio-interview"],
}

QUICK_PROMPT_TEMPLATES: list[dict[str, Any]] = [
    {
        "template_id": "tpl-drama-omni",
        "name": "广播剧多角色场次直出模板",
        "category": "seed_audio",
        "description": "标准防串音广播剧合演骨架，含声线锁定与禁 BGM 声明。",
        "variables": ["scene", "voice_lock", "lines", "bgm_mood", "pace"],
        "template_text": (
            "【场景：{{scene}}｜声场自然真实｜节奏：{{pace}}】\n"
            "不要生成背景配乐（BGM 由独立音乐轨铺设），仅演绎自然对白、情绪呼吸与环境/动作音效。\n"
            "【声线锁定：{{voice_lock}}】\n"
            "{{lines}}\n"
            "【情绪基调参考：{{bgm_mood}}（纯对白与拟音，无配乐）】"
        ),
    },
    {
        "template_id": "tpl-radio-studio",
        "name": "广播直播间干声互动模板",
        "category": "radio_program",
        "description": "适合新闻播报、脱口秀及圆桌访谈的清晰干声播录模板。",
        "variables": ["scene", "voice_lock", "lines", "bgm_mood", "pace"],
        "template_text": (
            "【广播节目环节：{{scene}}｜录音棚清晰干声直录｜节奏：{{pace}}】\n"
            "不要生成背景配乐与歌曲（垫乐由独立音乐轨配合 Auto-Ducking 铺底），仅演绎清晰饱满的主播口播、自然接话互动与片花提示音。\n"
            "【主播声线锁定：{{voice_lock}}】\n"
            "{{lines}}\n"
            "【垫乐基调参考：{{bgm_mood}}（纯主播人声，无配乐）】"
        ),
    },
    {
        "template_id": "tpl-radio-dj-intro",
        "name": "深夜 DJ 压前奏报幕模板",
        "category": "radio_program",
        "description": "温暖近讲、句间留白充足的音乐电台报幕模板。",
        "variables": ["scene", "voice_lock", "lines", "bgm_mood", "pace"],
        "template_text": (
            "【深夜音乐台环节：{{scene}}｜近讲温暖低沉｜语速：{{pace}}】\n"
            "不要生成歌曲与伴奏，句间保留 0.6s–1.2s 自然留白，便于外部前奏音乐切入。\n"
            "【主播声线：{{voice_lock}}】\n"
            "{{lines}}\n"
            "【音乐前奏氛围：{{bgm_mood}}（纯人声报幕）】"
        ),
    },
    {
        "template_id": "tpl-hotline-call",
        "name": "听众热线 / 电话连线混合模板",
        "category": "radio_program",
        "description": "区分演播室干声主播与电话听筒质感的场外听众连线。",
        "variables": ["scene", "voice_lock", "lines", "bgm_mood", "pace"],
        "template_text": (
            "【热线连线环节：{{scene}}｜主播演播室干声 + 听众微失真电话音｜节奏：{{pace}}】\n"
            "不要生成背景配乐，保持主播清晰明亮、连线听众自然带轻度通话频段感。\n"
            "【声线锁定：{{voice_lock}}】\n"
            "{{lines}}\n"
            "【情绪氛围：{{bgm_mood}}】"
        ),
    },
]


def render_prompt_vars(template: str, variables: dict[str, str] | None = None) -> str:
    """Replace only declared `{{var}}` keys while keeping `{{char:Name}}` / `{{res:id}}` intact."""
    if not variables:
        return template

    def _sub(match: re.Match[str]) -> str:
        key = match.group(1)
        if key in variables:
            return str(variables[key])
        return match.group(0)

    return _VAR_TOKEN_RE.sub(_sub, template)


def prompt_row_to_dto(row: SystemPromptRow) -> SystemPromptTemplate:
    meta = BUILTIN_SYSTEM_PROMPTS.get(row.prompt_key)
    default_content = str(meta["content"]) if meta else row.content
    return SystemPromptTemplate(
        prompt_key=row.prompt_key,
        title=row.title,
        category=row.category,  # type: ignore[arg-type]
        description=row.description,
        content=row.content,
        default_content=default_content,
        variables=list(row.variables_json or []),
        is_customized=(row.content.strip() != default_content.strip()),
        updated_at=row.updated_at,
    )


def skill_row_to_dto(row: CreationSkillRow) -> CreationSkill:
    return CreationSkill(
        skill_id=row.skill_id,
        name=row.name,
        slug=row.slug,
        category=row.category,  # type: ignore[arg-type]
        program_formats=list(row.program_formats_json or []),
        description=row.description,
        content_md=row.content_md,
        tags=list(row.tags_json or []),
        is_builtin=bool(row.is_builtin),
        updated_at=row.updated_at,
    )


def extract_template_vars(template_text: str) -> list[str]:
    """Extract unique {{var}} placeholder identifiers while ignoring {{char:...}} / {{res:...}}."""
    found: list[str] = []
    seen: set[str] = set()
    for m in _VAR_TOKEN_RE.finditer(template_text or ""):
        key = m.group(1)
        if key not in seen:
            seen.add(key)
            found.append(key)
    return found


def quick_template_row_to_dto(row: QuickPromptTemplateRow) -> QuickPromptTemplate:
    return QuickPromptTemplate(
        template_id=row.template_id,
        name=row.name,
        category=row.category,
        description=row.description,
        template_text=row.template_text,
        variables=list(row.variables_json or extract_template_vars(row.template_text)),
        is_builtin=bool(row.is_builtin),
    )


def get_quick_templates() -> list[QuickPromptTemplate]:
    return [QuickPromptTemplate.model_validate(item) for item in QUICK_PROMPT_TEMPLATES]


async def seed_builtin_prompts_and_skills(session: AsyncSession) -> None:
    """Idempotently seed Layer 1 prompts, Layer 2 Skills, and Layer 3 quick templates without overwriting edits."""
    now = _utc_now()
    changed = False
    for key, spec in BUILTIN_SYSTEM_PROMPTS.items():
        if await session.get(SystemPromptRow, key) is None:
            session.add(
                SystemPromptRow(
                    prompt_key=key,
                    title=str(spec["title"]),
                    category=str(spec["category"]),
                    description=str(spec["description"]),
                    content=str(spec["content"]),
                    variables_json=list(spec["variables"]),
                    updated_at=now,
                )
            )
            changed = True

    for spec in BUILTIN_CREATION_SKILLS:
        sid = str(spec["skill_id"])
        if await session.get(CreationSkillRow, sid) is None:
            session.add(
                CreationSkillRow(
                    skill_id=sid,
                    name=str(spec["name"]),
                    slug=str(spec["slug"]),
                    category=str(spec["category"]),
                    program_formats_json=list(spec["program_formats"]),
                    description=str(spec["description"]),
                    content_md=str(spec["content_md"]),
                    tags_json=list(spec["tags"]),
                    is_builtin=True,
                    updated_at=now,
                )
            )
            changed = True

    for spec in QUICK_PROMPT_TEMPLATES:
        tid = str(spec["template_id"])
        if await session.get(QuickPromptTemplateRow, tid) is None:
            session.add(
                QuickPromptTemplateRow(
                    template_id=tid,
                    name=str(spec["name"]),
                    category=str(spec["category"]),
                    description=str(spec["description"]),
                    template_text=str(spec["template_text"]),
                    variables_json=list(spec["variables"]),
                    is_builtin=True,
                    updated_at=now,
                )
            )
            changed = True

    if changed:
        await session.commit()


async def resolve_system_prompt_detail(
    session: AsyncSession,
    prompt_key: str,
    *,
    project_id: str | None = None,
    user_id: str | None = None,
    group_id: str | None = None,
) -> dict[str, Any]:
    """Resolve effective system prompt by priority: project > user > group > system."""
    await seed_builtin_prompts_and_skills(session)
    base = await session.get(SystemPromptRow, prompt_key)
    if base is None and prompt_key not in BUILTIN_SYSTEM_PROMPTS:
        raise KeyError(f"Unknown system prompt key: {prompt_key}")

    meta = BUILTIN_SYSTEM_PROMPTS.get(prompt_key, {})
    default_content = str(meta.get("content") or (base.content if base else ""))
    content = base.content if base is not None else default_content
    effective_scope = "system"
    effective_scope_id: str | None = None
    has_override = False

    candidates: list[tuple[str, str | None]] = [
        ("project", project_id),
        ("user", user_id),
        ("group", group_id),
    ]
    for sc_type, sc_id in candidates:
        if not sc_id:
            continue
        ov = (
            await session.execute(
                select(SystemPromptOverrideRow).where(
                    SystemPromptOverrideRow.scope_type == sc_type,
                    SystemPromptOverrideRow.scope_id == sc_id,
                    SystemPromptOverrideRow.prompt_key == prompt_key,
                )
            )
        ).scalars().first()
        if ov is not None and ov.content.strip():
            content = ov.content
            effective_scope = sc_type
            effective_scope_id = sc_id
            has_override = True
            break

    return {
        "prompt_key": prompt_key,
        "title": base.title if base else str(meta.get("title") or prompt_key),
        "category": base.category if base else str(meta.get("category") or "script_segment"),
        "description": base.description if base else str(meta.get("description") or ""),
        "content": content,
        "default_content": default_content,
        "variables": list(base.variables_json if base else meta.get("variables") or []),
        "is_customized": has_override or (content.strip() != default_content.strip()),
        "effective_scope": effective_scope,
        "effective_scope_id": effective_scope_id,
        "has_override": has_override,
        "updated_at": (base.updated_at if base else _utc_now()).isoformat(),
    }


async def get_system_prompt(
    session: AsyncSession,
    prompt_key: str,
    variables: dict[str, str] | None = None,
    *,
    project_id: str | None = None,
    user_id: str | None = None,
    group_id: str | None = None,
) -> str:
    detail = await resolve_system_prompt_detail(
        session,
        prompt_key,
        project_id=project_id,
        user_id=user_id,
        group_id=group_id,
    )
    return render_prompt_vars(str(detail["content"]), variables)


async def get_skills_by_ids(session: AsyncSession, skill_ids: list[str] | None) -> list[CreationSkillRow]:
    clean = [str(s).strip() for s in (skill_ids or []) if str(s).strip()]
    if not clean:
        return []
    rows = (
        await session.execute(
            select(CreationSkillRow).where(CreationSkillRow.skill_id.in_(clean))
        )
    ).scalars().all()
    order_map = {sid: idx for idx, sid in enumerate(clean)}
    return sorted(rows, key=lambda r: order_map.get(r.skill_id, 999))


def format_skills_context(skills: list[CreationSkillRow]) -> str:
    if not skills:
        return "（未挂载特定 Skill，按通用广电品质标准执行）"
    blocks = [f"### Skill：{sk.name}\n{sk.content_md.strip()}" for sk in skills]
    return "\n\n".join(blocks)
