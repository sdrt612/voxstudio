import type { TimelineJSON } from "@voxstudio/contracts";
import { describe, expect, it } from "vitest";

import {
  buildClipGainCurve,
  buildClipPanCurve,
  buildDeclickCurve,
  buildLookaheadDuckingCurve,
  computeSameTrackOverlaps,
  dbToGain,
  evaluateClipLinearGain,
  evaluateEnvelopeDb,
  evaluateFadeFactor,
  evaluatePanEnvelope,
  formatTimecode,
  gainToDb,
} from "../lib/audio-engine/envelope";

describe("envelope DSP helpers", () => {
  it("converts dB to linear gain and back accurately", () => {
    expect(dbToGain(0)).toBeCloseTo(1, 5);
    expect(dbToGain(-6)).toBeCloseTo(0.501187, 4);
    expect(dbToGain(-60)).toBe(0);
    expect(dbToGain(-80)).toBe(0);
    expect(gainToDb(1)).toBeCloseTo(0, 5);
    expect(gainToDb(0.5)).toBeCloseTo(-6.0206, 3);
    expect(gainToDb(0)).toBe(-60);
  });

  it("evaluates piecewise-linear volume envelopes even when unsorted", () => {
    const points = [
      { offset_ms: 1000, gain_db: -6 },
      { offset_ms: 0, gain_db: 0 },
      { offset_ms: 500, gain_db: -3 },
    ];
    expect(evaluateEnvelopeDb(points, -50)).toBe(0);
    expect(evaluateEnvelopeDb(points, 250)).toBeCloseTo(-1.5, 4);
    expect(evaluateEnvelopeDb(points, 750)).toBeCloseTo(-4.5, 4);
    expect(evaluateEnvelopeDb(points, 1500)).toBe(-6);
    expect(evaluateEnvelopeDb([], 100)).toBe(0);
  });

  it("applies raised-cosine fade in/out factors", () => {
    expect(evaluateFadeFactor(0, 1000, 100, 100)).toBeCloseTo(0, 5);
    expect(evaluateFadeFactor(50, 1000, 100, 100)).toBeCloseTo(0.5, 4);
    expect(evaluateFadeFactor(100, 1000, 100, 100)).toBeCloseTo(1, 5);
    expect(evaluateFadeFactor(500, 1000, 100, 100)).toBeCloseTo(1, 5);
    expect(evaluateFadeFactor(950, 1000, 100, 100)).toBeCloseTo(0.5, 4);
    expect(evaluateFadeFactor(1000, 1000, 100, 100)).toBeCloseTo(0, 5);
  });

  it("combines clip gain, envelope, track gain, and fades", () => {
    const g = evaluateClipLinearGain(
      {
        gain_db: 6,
        duration_ms: 1000,
        fade_in_ms: 0,
        fade_out_ms: 0,
        volume_envelope: [{ offset_ms: 0, gain_db: -6 }],
      },
      200,
      0,
    );
    expect(g).toBeCloseTo(1.0, 4);
  });

  it("guarantees click-free zero endpoints in clip and declick curves", () => {
    const clipCurve = buildClipGainCurve(
      {
        gain_db: 0,
        duration_ms: 2000,
        fade_in_ms: 0,
        fade_out_ms: 0,
        volume_envelope: [],
      },
      500,
      1.0,
      0.015,
    );
    expect(clipCurve[0]).toBe(0);
    expect(clipCurve[clipCurve.length - 1]).toBe(0);
    expect(clipCurve[Math.floor(clipCurve.length / 2)]).toBeGreaterThan(0.95);

    const auditionCurve = buildDeclickCurve(0.8, 0.015);
    expect(auditionCurve[0]).toBe(0);
    expect(auditionCurve[auditionCurve.length - 1]).toBe(0);
  });

  it("computes lookahead BGM auto-ducking curve ahead of dialogue clips", () => {
    const tl: TimelineJSON = {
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
          gain_db: 0,
          muted: false,
          solo: false,
          auto_ducking: null,
          effect_chain: [],
          clips: [
            {
              clip_id: "dlg-1",
              media_asset_id: "a1",
              linked_line_id: null,
              start_ms: 1000,
              duration_ms: 1000,
              source_offset_ms: 0,
              gain_db: 0,
              fade_in_ms: 10,
              fade_out_ms: 10,
              volume_envelope: [],
              effect_chain: [],
            },
          ],
        },
        {
          track_id: "trk-bgm",
          name: "BGM",
          track_type: "bgm",
          gain_db: -6,
          muted: false,
          solo: false,
          effect_chain: [],
          auto_ducking: {
            enabled: true,
            trigger_track_ids: ["trk-main"],
            duck_db: -12,
            lookahead_ms: 200,
            attack_ms: 40,
            release_ms: 200,
          },
          clips: [
            {
              clip_id: "bgm-1",
              media_asset_id: "b1",
              linked_line_id: null,
              start_ms: 0,
              duration_ms: 3000,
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

    const curve = buildLookaheadDuckingCurve(tl, tl.tracks[1]!, 0, 3000, 20);
    // At 0ms: full volume
    expect(curve[0]).toBeCloseTo(1.0, 2);
    // At 900ms (inside 200ms lookahead window before 1000ms dialogue): already ducking
    const idx900 = Math.round((900 / 3000) * (curve.length - 1));
    expect(curve[idx900]!).toBeLessThan(0.5);
    // At 1500ms (mid-dialogue): settled near -12dB (~0.251)
    const idx1500 = Math.round((1500 / 3000) * (curve.length - 1));
    expect(curve[idx1500]!).toBeLessThan(0.32);
    // At 2900ms (after release): recovered close to 1.0
    expect(curve[curve.length - 1]!).toBeGreaterThan(0.95);
  });

  it("formats timecode cleanly", () => {
    expect(formatTimecode(0)).toBe("00:00.000");
    expect(formatTimecode(65432)).toBe("01:05.432");
    expect(formatTimecode(-120)).toBe("00:00.000");
  });

  it("evaluates pan envelopes and clamps stereo pan curves", () => {
    expect(evaluatePanEnvelope([{ offset_ms: 0, pan: -1 }, { offset_ms: 1000, pan: 1 }], 500)).toBeCloseTo(0, 4);
    const curve = buildClipPanCurve(
      { pan: 0.2, duration_ms: 1000, pan_envelope: [{ offset_ms: 0, pan: -0.5 }, { offset_ms: 1000, pan: 1.0 }] },
      0,
      1.0,
    );
    expect(curve[0]).toBeCloseTo(-0.3, 2);
    expect(curve[curve.length - 1]).toBe(1);
  });

  it("detects same-track overlap intervals for equal-power crossfade", () => {
    const overlaps = computeSameTrackOverlaps([
      {
        clip_id: "c1",
        media_asset_id: "a1",
        linked_line_id: null,
        start_ms: 0,
        duration_ms: 1000,
        source_offset_ms: 0,
        gain_db: 0,
        fade_in_ms: 10,
        fade_out_ms: 10,
        volume_envelope: [],
        effect_chain: [],
      },
      {
        clip_id: "c2",
        media_asset_id: "a2",
        linked_line_id: null,
        start_ms: 800,
        duration_ms: 1000,
        source_offset_ms: 0,
        gain_db: 0,
        fade_in_ms: 10,
        fade_out_ms: 10,
        volume_envelope: [],
        effect_chain: [],
      },
    ]);
    expect(overlaps).toEqual([
      { prevClipId: "c1", nextClipId: "c2", startMs: 800, endMs: 1000, durationMs: 200 },
    ]);
  });
});
