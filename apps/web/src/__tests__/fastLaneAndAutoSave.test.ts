import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  findVoiceCardById,
  pickDefaultVoiceCardForName,
  VOICE_CARDS,
} from "@/components/script/voiceCards";
import { AutoSaveController, formatAutoSaveLabel } from "@/lib/useAutoSave";

describe("voiceCards sensory presets", () => {
  it("provides curated sensory cards with unique voiceIds", () => {
    expect(VOICE_CARDS.length).toBeGreaterThanOrEqual(8);
    const ids = new Set(VOICE_CARDS.map((c) => c.voiceId));
    expect(ids.size).toBe(VOICE_CARDS.length);
    expect(findVoiceCardById("male-qn-jingying")?.label).toContain("新闻男主播");
    expect(findVoiceCardById("nonexistent")).toBeNull();
  });

  it("picks sensible defaults by Chinese character name heuristics", () => {
    expect(pickDefaultVoiceCardForName("林夏").gender).toBe("female");
    expect(pickDefaultVoiceCardForName("顾清").gender).toBe("female");
    expect(pickDefaultVoiceCardForName("顾怀安").voiceId).toBe("audiobook_male_2");
    expect(pickDefaultVoiceCardForName("旁白").voiceId).toBe("audiobook_male_1");
    expect(pickDefaultVoiceCardForName("陈默", 0).gender).toBe("male");
  });
});

describe("AutoSaveController", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("does not save on hydration baseline and debounces rapid edits", async () => {
    const saved: Array<{ val: string; key: string }> = [];
    const states: string[] = [];
    const ctrl = new AutoSaveController<{ text: string }>({
      delayMs: 800,
      getFingerprint: (v) => v.text,
      onSave: async (val, key) => {
        saved.push({ val: val.text, key });
      },
      onStateChange: (s) => states.push(s.status),
    });

    ctrl.sync(true, "ep-1", 1, { text: "v1" });
    await vi.advanceTimersByTimeAsync(1500);
    expect(saved).toHaveLength(0);

    ctrl.sync(true, "ep-1", 1, { text: "v2" });
    await vi.advanceTimersByTimeAsync(400);
    ctrl.sync(true, "ep-1", 1, { text: "v3" });
    expect(saved).toHaveLength(0);

    await vi.advanceTimersByTimeAsync(850);
    expect(saved).toEqual([{ val: "v3", key: "ep-1" }]);
    expect(states.at(-1)).toBe("saved");
    expect(formatAutoSaveLabel("saved")).toBe("已自动保存");
    ctrl.dispose();
  });

  it("cancels pending timer on episode switch without cross-episode overwrite", async () => {
    const saved: Array<{ val: string; key: string }> = [];
    const ctrl = new AutoSaveController<{ text: string }>({
      delayMs: 800,
      getFingerprint: (v) => v.text,
      onSave: async (val, key) => {
        saved.push({ val: val.text, key });
      },
    });

    ctrl.sync(true, "ep-a", 1, { text: "initial-a" });
    ctrl.sync(true, "ep-a", 1, { text: "dirty-a" });
    await vi.advanceTimersByTimeAsync(300);

    // Switch to ep-b before debounce fires
    ctrl.sync(true, "ep-b", 1, { text: "initial-b" });
    await vi.advanceTimersByTimeAsync(1200);
    expect(saved).toHaveLength(0);

    // Editing ep-b saves only ep-b
    ctrl.sync(true, "ep-b", 1, { text: "dirty-b" });
    await ctrl.flushNow();
    expect(saved).toEqual([{ val: "dirty-b", key: "ep-b" }]);
    ctrl.dispose();
  });
});
