import type { QuickPromptTemplate, ScriptIR, ScriptLine, ScriptScene } from "@voxstudio/contracts";

const DEFAULT_CHARS_PER_SEC = 4.2;

export function makeId(prefix: string): string {
  return `${prefix}-${Math.random().toString(36).slice(2, 8)}`;
}

export function estimateLineDurationSec(line: ScriptLine): number {
  const activeTake =
    line.takes.find((t) => t.take_id === line.active_take_id) ??
    line.takes[line.takes.length - 1];
  if (activeTake && activeTake.duration_ms > 0) {
    return activeTake.duration_ms / 1000;
  }
  const len = (line.text || "").trim().length;
  if (len === 0) return 0;
  const speed = Math.max(0.5, Math.min(2.5, line.speed_factor || 1.0));
  return Math.max(1.2, Math.round((len / (DEFAULT_CHARS_PER_SEC * speed)) * 10) / 10);
}

export function estimateSceneDurationSec(scene: ScriptScene): number {
  if (scene.scene_kind === "audio_slot") {
    if (scene.slot_duration_ms && scene.slot_duration_ms > 0) {
      return Math.round((scene.slot_duration_ms / 1000) * 10) / 10;
    }
    return scene.target_duration_s ?? 0;
  }
  const firstTake = scene.lines[0]?.takes?.find(
    (t) => t.take_id === scene.lines[0]?.active_take_id || t.emotion_tag === "omni_scene",
  );
  if (scene.production_mode === "seed_audio_omni" && firstTake && firstTake.duration_ms > 0) {
    return firstTake.duration_ms / 1000;
  }
  return Math.round(scene.lines.reduce((acc, ln) => acc + estimateLineDurationSec(ln), 0) * 10) / 10;
}

export function createAudioSlotScene(
  ir: ScriptIR,
  role: "song" | "jingle" | "field_recording" | "hotline_clip" | "bed_music",
  title?: string,
): ScriptIR {
  const labelMap: Record<typeof role, string> = {
    song: "音乐进歌",
    jingle: "栏目片花 / 台呼",
    field_recording: "记者现场实录",
    hotline_clip: "听众热线录音",
    bed_music: "背景垫乐",
  };
  const trackMap: Record<typeof role, "bgm" | "sfx_anchored" | "dialogue_main"> = {
    song: "bgm",
    bed_music: "bgm",
    jingle: "sfx_anchored",
    field_recording: "dialogue_main",
    hotline_clip: "dialogue_main",
  };
  const durMap: Record<typeof role, number> = {
    song: 180000,
    bed_music: 60000,
    jingle: 5000,
    field_recording: 30000,
    hotline_clip: 25000,
  };
  const newScene: ScriptScene = {
    scene_id: makeId("slot"),
    title: (title || "").trim() || labelMap[role],
    description: "",
    production_mode: "per_line",
    scene_kind: "audio_slot",
    slot_role: role,
    slot_media_asset_id: null,
    slot_media_name: null,
    slot_duration_ms: durMap[role],
    slot_track_type: trackMap[role],
    slot_gain_db: role === "bed_music" ? -8.0 : role === "song" ? -2.0 : 0.0,
    slot_auto_ducking: role === "bed_music",
    director_prompt: "",
    is_dirty: false,
    attached_skill_ids: [],
    omni_params: {},
    target_duration_s: Math.round(durMap[role] / 1000),
    segment_type: labelMap[role],
    room_tone_asset_id: null,
    lines: [],
  };
  return { ...ir, scenes: [...ir.scenes, newScene] };
}

export function sceneHasOmniTake(scene: ScriptScene): boolean {
  const first = scene.lines[0];
  if (!first) return false;
  return first.takes.some(
    (t) => t.emotion_tag === "omni_scene" || t.plugin_id === "jimeng-seed-audio",
  );
}

export function markSceneDirtyIfOmni(scene: ScriptScene): ScriptScene {
  if (scene.production_mode === "seed_audio_omni" || sceneHasOmniTake(scene)) {
    return { ...scene, is_dirty: true };
  }
  return scene;
}

export function createNewScene(ir: ScriptIR, title?: string, defaultCharId?: string): ScriptIR {
  const nextIdx = ir.scenes.length + 1;
  const charId = defaultCharId || ir.characters[0]?.character_id || "char-default";
  const newScene: ScriptScene = {
    scene_id: makeId("scene"),
    title: (title || "").trim() || `新场次 ${nextIdx}`,
    description: "",
    production_mode: "per_line",
    director_prompt: "",
    is_dirty: false,
    attached_skill_ids: [],
    omni_params: {},
    target_duration_s: null,
    segment_type: null,
    room_tone_asset_id: null,
    lines: [
      {
        line_id: makeId(`s${nextIdx}-line`),
        character_id: charId,
        text: "",
        prompt_directive: "",
        pinyin_overrides: [],
        emotion_tag: "neutral",
        speed_factor: 1.0,
        target_duration_ms: null,
        sfx_hints: [],
        bgm_mood: null,
        active_take_id: null,
        takes: [],
        qa_report: null,
      },
    ],
  };
  return { ...ir, scenes: [...ir.scenes, newScene] };
}

export function renameScene(ir: ScriptIR, sceneId: string, title: string): ScriptIR {
  return {
    ...ir,
    scenes: ir.scenes.map((sc) =>
      sc.scene_id === sceneId ? { ...sc, title } : sc,
    ),
  };
}

export function moveScene(ir: ScriptIR, fromIndex: number, toIndex: number): ScriptIR {
  if (
    fromIndex < 0 ||
    toIndex < 0 ||
    fromIndex >= ir.scenes.length ||
    toIndex >= ir.scenes.length ||
    fromIndex === toIndex
  ) {
    return ir;
  }
  const next = [...ir.scenes];
  const [moved] = next.splice(fromIndex, 1);
  if (!moved) return ir;
  next.splice(toIndex, 0, moved);
  return { ...ir, scenes: next };
}

export function deleteScene(ir: ScriptIR, sceneId: string): ScriptIR {
  return {
    ...ir,
    scenes: ir.scenes.filter((sc) => sc.scene_id !== sceneId),
  };
}

export function splitSceneAtLine(ir: ScriptIR, sceneId: string, lineIndex: number): ScriptIR {
  const sIdx = ir.scenes.findIndex((s) => s.scene_id === sceneId);
  if (sIdx === -1) return ir;
  const target = ir.scenes[sIdx]!;
  if (lineIndex <= 0 || lineIndex >= target.lines.length) return ir;

  const headLines = target.lines.slice(0, lineIndex);
  const tailLines = target.lines.slice(lineIndex);

  const headScene = markSceneDirtyIfOmni({ ...target, lines: headLines });
  const tailScene: ScriptScene = {
    ...target,
    scene_id: makeId("scene"),
    title: `${target.title}（续）`,
    lines: tailLines,
    director_prompt: "",
    is_dirty: target.production_mode === "seed_audio_omni",
  };

  const nextScenes = [...ir.scenes];
  nextScenes.splice(sIdx, 1, headScene, tailScene);
  return { ...ir, scenes: nextScenes };
}

export function mergeSceneWithPrev(ir: ScriptIR, sceneId: string): ScriptIR {
  const sIdx = ir.scenes.findIndex((s) => s.scene_id === sceneId);
  if (sIdx <= 0) return ir;
  const prev = ir.scenes[sIdx - 1]!;
  const cur = ir.scenes[sIdx]!;
  const mergedSkills = Array.from(
    new Set([...(prev.attached_skill_ids ?? []), ...(cur.attached_skill_ids ?? [])]),
  );
  const merged: ScriptScene = markSceneDirtyIfOmni({
    ...prev,
    attached_skill_ids: mergedSkills,
    lines: [...prev.lines, ...cur.lines],
    target_duration_s:
      prev.target_duration_s != null || cur.target_duration_s != null
        ? (prev.target_duration_s ?? 0) + (cur.target_duration_s ?? 0)
        : null,
  });

  const nextScenes = [...ir.scenes];
  nextScenes.splice(sIdx - 1, 2, merged);
  return { ...ir, scenes: nextScenes };
}

export function addLineToScene(ir: ScriptIR, sceneId: string, characterId?: string): ScriptIR {
  return {
    ...ir,
    scenes: ir.scenes.map((sc) => {
      if (sc.scene_id !== sceneId) return sc;
      const cid =
        characterId ||
        sc.lines[sc.lines.length - 1]?.character_id ||
        ir.characters[0]?.character_id ||
        "char-default";
      const newLine: ScriptLine = {
        line_id: makeId("line"),
        character_id: cid,
        text: "",
        prompt_directive: "",
        pinyin_overrides: [],
        emotion_tag: "neutral",
        speed_factor: 1.0,
        target_duration_ms: null,
        sfx_hints: [],
        bgm_mood: null,
        active_take_id: null,
        takes: [],
        qa_report: null,
      };
      return markSceneDirtyIfOmni({ ...sc, lines: [...sc.lines, newLine] });
    }),
  };
}

export function deleteLineFromScene(ir: ScriptIR, sceneId: string, lineId: string): ScriptIR {
  return {
    ...ir,
    scenes: ir.scenes.map((sc) => {
      if (sc.scene_id !== sceneId) return sc;
      return markSceneDirtyIfOmni({
        ...sc,
        lines: sc.lines.filter((ln) => ln.line_id !== lineId),
      });
    }),
  };
}

export function moveLineInScene(
  ir: ScriptIR,
  sceneId: string,
  fromIndex: number,
  toIndex: number,
): ScriptIR {
  return {
    ...ir,
    scenes: ir.scenes.map((sc) => {
      if (sc.scene_id !== sceneId) return sc;
      if (
        fromIndex < 0 ||
        toIndex < 0 ||
        fromIndex >= sc.lines.length ||
        toIndex >= sc.lines.length ||
        fromIndex === toIndex
      ) {
        return sc;
      }
      const nextLines = [...sc.lines];
      const [moved] = nextLines.splice(fromIndex, 1);
      if (!moved) return sc;
      nextLines.splice(toIndex, 0, moved);
      return markSceneDirtyIfOmni({ ...sc, lines: nextLines });
    }),
  };
}

export function setSceneProductionMode(
  ir: ScriptIR,
  sceneId: string,
  mode: "per_line" | "seed_audio_omni",
): ScriptIR {
  return {
    ...ir,
    scenes: ir.scenes.map((sc) =>
      sc.scene_id === sceneId ? { ...sc, production_mode: mode } : sc,
    ),
  };
}

export function applyQuickTemplateToScene(
  template: QuickPromptTemplate,
  scene: ScriptScene,
  charNameById: Record<string, string>,
): string {
  const uniqSpeakers = Array.from(
    new Set(scene.lines.map((ln) => charNameById[ln.character_id] || "角色")),
  );
  const voiceLock =
    uniqSpeakers.length > 0
      ? uniqSpeakers.map((nm) => `${nm}音色参考{{char:${nm}}}`).join("，")
      : "按各角色默认音色";
  const linesText = scene.lines
    .map((ln) => {
      const sp = charNameById[ln.character_id] || "角色";
      const sfx = ln.sfx_hints?.length ? `（音效：${ln.sfx_hints.join("、")}）\n` : "";
      return `${sfx}${sp}（${ln.emotion_tag || "自然"}）：${ln.text.trim()}`;
    })
    .join("\n");
  const bgmMood =
    scene.lines.find((ln) => ln.bgm_mood)?.bgm_mood || "氛围克制";
  const vars: Record<string, string> = {
    scene: scene.title || "未命名场次",
    voice_lock: voiceLock,
    lines: linesText || "（在此填写台词）",
    bgm_mood: bgmMood,
    pace: "自然流畅",
  };
  return template.template_text.replace(/\{\{([a-zA-Z_][a-zA-Z0-9_]*)\}\}/g, (m, k: string) =>
    Object.prototype.hasOwnProperty.call(vars, k) ? vars[k]! : m,
  );
}
