import type { AudioClip, TimelineJSON } from "@voxstudio/contracts";
import { describe, expect, it } from "vitest";

import {
  CLIP_PAD_Y,
  RULER_H,
  TRACK_H,
  TRACK_H_COLLAPSED,
  computeSnapTarget,
  findLongGaps,
  getTrackLayout,
  hitTestClip,
  panToY,
  resolveMagneticPush,
  yToPan,
} from "../components/timeline/timelineGeometry";

function makeClip(id: string, startMs: number, durMs: number): AudioClip {
  return {
    clip_id: id,
    media_asset_id: `asset-${id}`,
    linked_line_id: null,
    start_ms: startMs,
    duration_ms: durMs,
    source_offset_ms: 0,
    gain_db: 0,
    fade_in_ms: 10,
    fade_out_ms: 10,
    volume_envelope: [],
    effect_chain: [],
  };
}

describe("timelineGeometry helpers", () => {
  it("pushes overlapping clips forward without closing unrelated gaps", () => {
    const clips = [makeClip("a", 0, 1000), makeClip("b", 800, 500), makeClip("c", 2500, 500)];
    const pushed = resolveMagneticPush(clips, "a", 0);
    expect(pushed.map((c) => [c.clip_id, c.start_ms])).toEqual([
      ["a", 0],
      ["b", 1000],
      ["c", 2500],
    ]);
  });

  it("snaps near playhead or neighbor clip boundary within pixel threshold", () => {
    const tl: TimelineJSON = {
      episode_id: "ep-1",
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
          clips: [makeClip("a", 0, 1000), makeClip("b", 2000, 1000)],
        },
      ],
    };

    // pxPerSec = 100 -> threshold 9px = 90ms
    expect(computeSnapTarget(tl, 1040, "b", 500, 100)).toEqual({ ms: 1000, snappedTo: 1000 });
    expect(computeSnapTarget(tl, 520, "b", 500, 100)).toEqual({ ms: 500, snappedTo: 500 });
    expect(computeSnapTarget(tl, 1500, "b", 500, 100)).toEqual({ ms: 1500, snappedTo: null });
  });

  it("hit-tests clip trim edges, body, and gain line accurately", () => {
    const tl: TimelineJSON = {
      episode_id: "ep-1",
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
          clips: [makeClip("a", 1000, 2000)],
        },
      ],
    };
    const pxPerSec = 100;
    const midY = RULER_H + TRACK_H / 2;

    // Left edge (x=100)
    expect(hitTestClip(tl, 101, midY, pxPerSec)?.zone).toBe("trim_left");
    // Right edge (x=300)
    expect(hitTestClip(tl, 299, midY, pxPerSec)?.zone).toBe("trim_right");
    // Body (below gain line)
    expect(hitTestClip(tl, 200, RULER_H + CLIP_PAD_Y + 48, pxPerSec)?.zone).toBe("body");
    // Outside
    expect(hitTestClip(tl, 20, midY, pxPerSec)).toBeNull();
  });

  it("computes collapsed track layouts, pan coordinate mapping, and Strip Silence gaps", () => {
    const tracks = [
      { track_id: "t1", name: "Main", track_type: "dialogue_main" as const, gain_db: 0, muted: false, solo: false, collapsed: true, auto_ducking: null, effect_chain: [], clips: [] },
      { track_id: "t2", name: "SFX", track_type: "sfx_anchored" as const, gain_db: 0, muted: false, solo: false, collapsed: false, auto_ducking: null, effect_chain: [], clips: [] },
    ];
    const layout = getTrackLayout(tracks);
    expect(layout[0]!.height).toBe(TRACK_H_COLLAPSED);
    expect(layout[1]!.y).toBe(RULER_H + TRACK_H_COLLAPSED);

    expect(yToPan(panToY(0, 10, 60), 10, 60)).toBeCloseTo(0, 4);
    expect(yToPan(panToY(-0.75, 10, 60), 10, 60)).toBeCloseTo(-0.75, 4);
    expect(yToPan(panToY(0.5, 10, 60), 10, 60)).toBeCloseTo(0.5, 4);

    const gaps = findLongGaps([makeClip("a", 0, 500), makeClip("b", 1500, 400), makeClip("c", 2000, 300)], 700);
    expect(gaps).toEqual([{ prevClipId: "a", nextClipId: "b", startMs: 500, endMs: 1500, gapMs: 1000 }]);
  });
});
