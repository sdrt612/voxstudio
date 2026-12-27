export interface VoiceCard {
  voiceId: string;
  label: string;
  shortRole: string;
  gender: "male" | "female";
  vibe: string;
  tags: string[];
}

export const VOICE_CARDS: VoiceCard[] = [
  {
    voiceId: "male-qn-jingying",
    label: "新闻男主播 · 沉稳大气",
    shortRole: "男主播 / 队长",
    gender: "male",
    vibe: "吐字扎实、沉稳可靠",
    tags: ["新闻", "男声", "刑侦", "主持"],
  },
  {
    voiceId: "female-chengshu",
    label: "新闻女主播 · 知性干练",
    shortRole: "女主播 / 访谈",
    gender: "female",
    vibe: "从容清晰、权威亲切",
    tags: ["新闻", "女声", "访谈", "播报"],
  },
  {
    voiceId: "male-qn-badao",
    label: "悬疑男声 · 低沉冷峻",
    shortRole: "反派 / 硬汉",
    gender: "male",
    vibe: "压迫感强、层次深沉",
    tags: ["悬疑", "广播剧", "反派", "冷峻"],
  },
  {
    voiceId: "female-yujie",
    label: "悬疑女声 · 清冷干脆",
    shortRole: "御姐 / 女主",
    gender: "female",
    vibe: "冷淡克制、辨识度高",
    tags: ["悬疑", "广播剧", "清冷", "干练"],
  },
  {
    voiceId: "male-qn-qingse",
    label: "青年男声 · 温和自然",
    shortRole: "搭档 / 徒弟",
    gender: "male",
    vibe: "松弛自然、适合互动对白",
    tags: ["脱口秀", "青年", "对白", "温和"],
  },
  {
    voiceId: "female-shaonv",
    label: "元气女声 · 灵动敏锐",
    shortRole: "助理 / 少女",
    gender: "female",
    vibe: "清亮利落、反应轻快",
    tags: ["年轻", "灵动", "脱口秀", "法医"],
  },
  {
    voiceId: "audiobook_male_1",
    label: "有声书男旁白 · 磁性浑厚",
    shortRole: "旁白 / 报幕",
    gender: "male",
    vibe: "娓娓道来、叙事感强",
    tags: ["旁白", "有声书", "报幕", "DJ"],
  },
  {
    voiceId: "audiobook_male_2",
    label: "苍老长者 · 沙哑沧桑",
    shortRole: "长辈 / 匠人",
    gender: "male",
    vibe: "厚重沧桑、岁月质感",
    tags: ["老人", "长者", "历史", "广播剧"],
  },
  {
    voiceId: "audiobook_female_1",
    label: "有声书女旁白 · 温暖娓娓",
    shortRole: "女旁白 / DJ",
    gender: "female",
    vibe: "温柔贴耳、深夜电台感",
    tags: ["旁白", "DJ", "治愈", "有声书"],
  },
];

const FEMALE_HINTS = ["女", "夏", "清", "姐", "母", "妈", "芳", "琳", "晓", "婷", "雪", "薇", "娜", "小美", "阿姨"];
const ELDER_HINTS = ["爷", "老", "伯", "叔", "翁", "苍老", "怀安", "大师", "祖"];

export function findVoiceCardById(voiceId?: string | null): VoiceCard | null {
  if (!voiceId) return null;
  return VOICE_CARDS.find((c) => c.voiceId === voiceId) ?? null;
}

export function pickDefaultVoiceCardForName(name: string, index = 0): VoiceCard {
  const safeName = name || "";
  if (ELDER_HINTS.some((h) => safeName.includes(h))) {
    return VOICE_CARDS.find((c) => c.voiceId === "audiobook_male_2")!;
  }
  if (FEMALE_HINTS.some((h) => safeName.includes(h))) {
    const females = VOICE_CARDS.filter((c) => c.gender === "female");
    return females[index % females.length]!;
  }
  if (safeName.includes("旁白") || safeName.includes("报幕")) {
    return VOICE_CARDS.find((c) => c.voiceId === "audiobook_male_1")!;
  }
  const males = VOICE_CARDS.filter((c) => c.gender === "male" && c.voiceId !== "audiobook_male_2");
  return males[index % males.length]!;
}
