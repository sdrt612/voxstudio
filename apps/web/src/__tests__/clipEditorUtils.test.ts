import { describe, expect, it } from "vitest";
import type { TimelineJSON } from "@voxstudio/contracts";

import {
  applyRangeGainDip,
  computeSpectrogramColumns,
  computeWordAlignmentSegments,
  evaluateFadeShape,
  rippleCutClipRange,
  splicePatchedClipRange,
  stripPromptDirective,
} from "../lib/audio-engine/clipEditorUtils";

function sampleTimeline(): TimelineJSON {
  return {
    episode_id: "ep-test",
    sample_rate: 48000,
    bit_depth: 24,
    is_magnetic: true,
    video_asset_id: null,
    loudness_preset: "broadcast_ebu",
    tracks: [
      {
        track_id: "trk-main",
        name: "主对白",
        track_type: "dialogue_main",
        muted: false,
        solo: false,
        gain_db: 0,
        auto_ducking: null,
        effect_chain: [],
        clips: [
          {
            clip_id: "clip-1",
            media_asset_id: "asset-1",
            linked_line_id: "line-1",
            start_ms: 0,
            duration_ms: 4000,
            source_offset_ms: 0,
            gain_db: 0,
            fade_in_ms: 10,
            fade_out_ms: 10,
            volume_envelope: [],
            effect_chain: [],
          },
          {
            clip_id: "clip-2",
            media_asset_id: "asset-2",
            linked_line_id: "line-2",
            start_ms: 4200,
            duration_ms: 2000,
            source_offset_ms: 0,
            gain_db: 0,
            fade_in_ms: 10,
            fade_out_ms: 10,
            volume_envelope: [],
            effect_chain: [],
          },
        ],
      },
    ],
  };
}

describe("clipEditorUtils", () => {
  it("strips legacy Seed Audio directive boilerplate cleanly", () => {
    const raw =
      "【场景：雨夜】\n不要生成背景配乐（BGM 由独立音乐轨铺设）。\n【角色声线锁定】林夏音色参考{{char:林夏}}。\n（音效：雷声）\n林夏{{char:林夏}}（急促）：快关门！";
    expect(stripPromptDirective(raw)).toBe("林夏：快关门！");
  });

  it("evaluates linear, s_curve, and exponential fade shapes properly", () => {
    expect(evaluateFadeShape(0, "linear", false)).toBe(0);
    expect(evaluateFadeShape(1, "linear", false)).toBe(1);
    expect(evaluateFadeShape(0.25, "exponential", false)).toBeLessThan(
      evaluateFadeShape(0.25, "s_curve", false),
    );
    expect(evaluateFadeShape(0.25, "s_curve", false)).toBeLessThan(
      evaluateFadeShape(0.25, "linear", false),
    );
  });

  it("inserts non-destructive 4-point range gain dip without altering outside points", () => {
    const env = applyRangeGainDip(
      [{ offset_ms: 100, gain_db: 2 }],
      3000,
      1000,
      1500,
      -16,
      10,
    );
    expect(env[0]).toEqual({ offset_ms: 100, gain_db: 2 });
    const mid = env.find((p) => p.offset_ms === 1000);
    expect(mid?.gain_db).toBeCloseTo(-14, 1);
  });

  it("ripple-cuts range on magnetic main track and shifts downstream clip", () => {
    const tl = sampleTimeline();
    const res = rippleCutClipRange(tl, "trk-main", "clip-1", 1000, 1500, 10);
    const clips = res.timeline.tracks[0]!.clips;
    expect(clips).toHaveLength(3);
    expect(clips[0]!.duration_ms).toBe(1000);
    expect(clips[1]!.start_ms).toBe(1000);
    expect(clips[1]!.duration_ms).toBe(2500);
    expect(clips[1]!.source_offset_ms).toBe(1500);
    // clip-2 shifted earlier by 500ms
    expect(clips[2]!.start_ms).toBe(3700);
  });

  it("splices AI patched clip and shifts downstream clips by duration delta", () => {
    const tl = sampleTimeline();
    const res = splicePatchedClipRange(
      tl,
      "trk-main",
      "clip-1",
      1000,
      1500,
      { media_asset_id: "asset-patch", duration_ms: 800, name: "patch" },
      "补丁台词",
      15,
    );
    const clips = res.timeline.tracks[0]!.clips;
    expect(clips).toHaveLength(4);
    expect(clips[1]!.media_asset_id).toBe("asset-patch");
    expect(clips[1]!.duration_ms).toBe(800);
    expect(clips[2]!.start_ms).toBe(1800);
    // clip-2 shifted later by +300ms (800 - 500)
    expect(clips[3]!.start_ms).toBe(4500);
  });

  it("computes word alignment segments with ASR error flags", () => {
    const segs = computeWordAlignmentSegments("茶水凉透了，死亡时间不对。", 4000, {
      status: "warning",
      transcript: "茶水热透了，死亡时间不对。",
      cer: 0.1,
      diffs: [{ op: "replace", expected: "凉", actual: "热", start_index: 2, end_index: 3 }],
      checked_at: null,
      plugin_id: "mock-asr",
    });
    expect(segs.length).toBeGreaterThanOrEqual(2);
    expect(segs[0]!.isError).toBe(true);
    expect(segs[segs.length - 1]!.endMs).toBe(4000);
  });

  it("computes normalized FFT spectrogram columns for sine wave", () => {
    const sr = 16000;
    const samples = new Float32Array(2048);
    for (let i = 0; i < samples.length; i++) {
      samples[i] = Math.sin((2 * Math.PI * 1000 * i) / sr) * 0.8;
    }
    const spec = computeSpectrogramColumns(samples, 0, samples.length, 16, 256);
    expect(spec.cols).toBe(16);
    expect(spec.bins).toBe(128);
    const colStart = 8 * spec.bins;
    let maxBin = 0;
    let maxVal = -1;
    for (let b = 0; b < spec.bins; b++) {
      const v = spec.values[colStart + b]!;
      if (v > maxVal) {
        maxVal = v;
        maxBin = b;
      }
    }
    // 1000 Hz at sr=16000, N=256 => bin 16
    expect(Math.abs(maxBin - 16)).toBeLessThanOrEqual(1);
    expect(maxVal).toBeGreaterThan(0.8);
  });
});
