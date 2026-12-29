import type { QuickPromptTemplate, ScriptIR } from "@voxstudio/contracts";
import { describe, expect, it } from "vitest";

import {
  addLineToScene,
  applyQuickTemplateToScene,
  createAudioSlotScene,
  deleteLineFromScene,
  estimateSceneDurationSec,
  markSceneDirtyIfOmni,
  mergeSceneWithPrev,
  moveLineInScene,
  moveScene,
  setSceneProductionMode,
  splitSceneAtLine,
} from "../components/script/scriptSceneOps";
import { useVoxStore } from "../lib/store";

function makeIR(): ScriptIR {
  return {
    episode_id: "ep-test",
    version: 1,
    characters: [
      {
        character_id: "c1",
        name: "主持人",
        aliases: [],
        voice_asset_id: null,
        preferred_tts_plugin_id: null,
        default_params: {},
      },
      {
        character_id: "c2",
        name: "嘉宾",
        aliases: [],
        voice_asset_id: null,
        preferred_tts_plugin_id: null,
        default_params: {},
      },
    ],
    scenes: [
      {
        scene_id: "s1",
        title: "开场互动",
        description: "",
        production_mode: "seed_audio_omni",
        director_prompt: "旧导演指令",
        is_dirty: false,
        attached_skill_ids: ["skill-radio-talk"],
        omni_params: {},
        room_tone_asset_id: null,
        lines: [
          {
            line_id: "l1",
            character_id: "c1",
            text: "各位晚上好，欢迎来到直播间。",
            pinyin_overrides: [],
            emotion_tag: "happy",
            speed_factor: 1,
            target_duration_ms: null,
            sfx_hints: ["片头提示音"],
            bgm_mood: "轻快律动",
            active_take_id: null,
            takes: [],
            qa_report: null,
          },
          {
            line_id: "l2",
            character_id: "c2",
            text: "很高兴今天能来和大家聊声音创作！",
            pinyin_overrides: [],
            emotion_tag: "happy",
            speed_factor: 1,
            target_duration_ms: null,
            sfx_hints: [],
            bgm_mood: null,
            active_take_id: null,
            takes: [],
            qa_report: null,
          },
          {
            line_id: "l3",
            character_id: "c1",
            text: "那我们马上切入第一个话题。",
            pinyin_overrides: [],
            emotion_tag: "neutral",
            speed_factor: 1,
            target_duration_ms: null,
            sfx_hints: [],
            bgm_mood: null,
            active_take_id: null,
            takes: [],
            qa_report: null,
          },
        ],
      },
    ],
  };
}

describe("scriptSceneOps", () => {
  it("splits a scene at a line and merges back cleanly", () => {
    const ir = makeIR();
    const split = splitSceneAtLine(ir, "s1", 2);
    expect(split.scenes).toHaveLength(2);
    expect(split.scenes[0]!.lines.map((l) => l.line_id)).toEqual(["l1", "l2"]);
    expect(split.scenes[0]!.is_dirty).toBe(true);
    expect(split.scenes[1]!.lines.map((l) => l.line_id)).toEqual(["l3"]);
    expect(split.scenes[1]!.title).toContain("（续）");

    const merged = mergeSceneWithPrev(split, split.scenes[1]!.scene_id);
    expect(merged.scenes).toHaveLength(1);
    expect(merged.scenes[0]!.lines.map((l) => l.line_id)).toEqual(["l1", "l2", "l3"]);
  });

  it("moves scenes and lines, adds and deletes lines, marking omni dirty", () => {
    let ir = makeIR();
    ir = addLineToScene(ir, "s1", "c2");
    expect(ir.scenes[0]!.lines).toHaveLength(4);
    expect(ir.scenes[0]!.is_dirty).toBe(true);

    ir = moveLineInScene(ir, "s1", 0, 2);
    expect(ir.scenes[0]!.lines[2]!.line_id).toBe("l1");

    ir = deleteLineFromScene(ir, "s1", "l2");
    expect(ir.scenes[0]!.lines).toHaveLength(3);

    const split = splitSceneAtLine(ir, "s1", 1);
    const reordered = moveScene(split, 0, 1);
    expect(reordered.scenes[1]!.scene_id).toBe("s1");
  });

  it("marks dirty only for omni scenes or scenes with omni takes", () => {
    const ir = makeIR();
    const dryScene = { ...ir.scenes[0]!, production_mode: "per_line" as const, is_dirty: false };
    expect(markSceneDirtyIfOmni(dryScene).is_dirty).toBe(false);
    expect(markSceneDirtyIfOmni(ir.scenes[0]!).is_dirty).toBe(true);
  });

  it("estimates scene duration and renders Layer-3 quick template preserving {{char:...}}", () => {
    const ir = makeIR();
    const dur = estimateSceneDurationSec(ir.scenes[0]!);
    expect(dur).toBeGreaterThan(5);

    const tpl: QuickPromptTemplate = {
      template_id: "t1",
      name: "模板",
      category: "radio_program",
      description: "",
      variables: ["scene", "voice_lock", "lines", "bgm_mood", "pace"],
      template_text: "【{{scene}}】{{voice_lock}}\n{{lines}}\nBGM:{{bgm_mood}}|{{pace}}",
      is_builtin: true,
    };
    const rendered = applyQuickTemplateToScene(tpl, ir.scenes[0]!, {
      c1: "主持人",
      c2: "嘉宾",
    });
    expect(rendered).toContain("【开场互动】");
    expect(rendered).toContain("{{char:主持人}}");
    expect(rendered).toContain("{{char:嘉宾}}");
    expect(rendered).toContain("BGM:轻快律动");
  });

  it("creates non-dialogue audio slot scenes and counts slot duration in rundown clock", () => {
    const base = makeIR();
    const withSong = createAudioSlotScene(base, "song", "片中金曲");
    const slot = withSong.scenes[1]!;
    expect(slot.scene_kind).toBe("audio_slot");
    expect(slot.slot_track_type).toBe("bgm");
    expect(slot.slot_duration_ms).toBe(180000);
    expect(estimateSceneDurationSec(slot)).toBe(180);
  });

  it("preserves all rapid consecutive scene mode toggles via atomic updateScript", () => {
    const base = makeIR();
    const fourScenes: ScriptIR = {
      ...base,
      scenes: [
        { ...base.scenes[0]!, scene_id: "s1", production_mode: "per_line" },
        { ...base.scenes[0]!, scene_id: "s2", production_mode: "per_line" },
        { ...base.scenes[0]!, scene_id: "s3", production_mode: "per_line" },
        { ...base.scenes[0]!, scene_id: "s4", production_mode: "per_line" },
      ],
    };
    useVoxStore.getState().resetScriptHistory(fourScenes);
    for (const id of ["s1", "s2", "s3", "s4"]) {
      useVoxStore.getState().updateScript((cur) => setSceneProductionMode(cur, id, "seed_audio_omni"));
    }
    const result = useVoxStore.getState().scriptPresent!;
    expect(result.scenes.map((sc) => sc.production_mode)).toEqual([
      "seed_audio_omni",
      "seed_audio_omni",
      "seed_audio_omni",
      "seed_audio_omni",
    ]);
  });
});
