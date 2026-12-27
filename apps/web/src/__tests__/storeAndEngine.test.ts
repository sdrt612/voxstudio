import type { Project, TimelineJSON } from "@voxstudio/contracts";
import { describe, expect, it } from "vitest";

import { LRUBufferCache, selectClipsInWindow } from "../lib/audio-engine/WebAudioEngine";
import { resolveActiveProjectAndEpisode, useVoxStore } from "../lib/store";

function fakeAudioBuffer(bytes: number): AudioBuffer {
  const frames = Math.max(1, Math.floor(bytes / 4));
  return { length: frames, numberOfChannels: 1 } as unknown as AudioBuffer;
}

function makeTimeline(label: string): TimelineJSON {
  return {
    episode_id: label,
    sample_rate: 48000,
    bit_depth: 24,
    is_magnetic: true,
    video_asset_id: null,
    loudness_preset: "broadcast_ebu",
    tracks: [],
  };
}

describe("LRUBufferCache", () => {
  it("evicts least-recently-used buffer when exceeding maxEntries or maxBytes", () => {
    const cache = new LRUBufferCache(2, 1000);
    cache.set("a", fakeAudioBuffer(400));
    cache.set("b", fakeAudioBuffer(400));
    // Touch 'a' so 'b' becomes LRU
    expect(cache.get("a")).toBeDefined();
    cache.set("c", fakeAudioBuffer(400));

    expect(cache.get("b")).toBeUndefined();
    expect(cache.get("a")).toBeDefined();
    expect(cache.get("c")).toBeDefined();
    expect(cache.stats().evictions).toBeGreaterThanOrEqual(1);

    cache.clear();
    expect(cache.stats().entries).toBe(0);
    expect(cache.stats().bytes).toBe(0);
  });
});

describe("useVoxStore timeline undo/redo", () => {
  it("supports history push, undo, redo, and explicit snapshot commits", () => {
    const st = useVoxStore.getState();
    const t0 = makeTimeline("v0");
    const t1 = makeTimeline("v1");
    const t2 = makeTimeline("v2");

    st.resetTimelineHistory(t0);
    expect(useVoxStore.getState().timelinePresent?.episode_id).toBe("v0");

    useVoxStore.getState().setTimeline(t1, true);
    useVoxStore.getState().pushTimelineHistory(t1);
    useVoxStore.getState().setTimeline(t2, false);
    expect(useVoxStore.getState().timelinePresent?.episode_id).toBe("v2");

    useVoxStore.getState().undoTimeline();
    expect(useVoxStore.getState().timelinePresent?.episode_id).toBe("v1");

    useVoxStore.getState().undoTimeline();
    expect(useVoxStore.getState().timelinePresent?.episode_id).toBe("v0");

    useVoxStore.getState().redoTimeline();
    expect(useVoxStore.getState().timelinePresent?.episode_id).toBe("v1");
  });
});

describe("selectClipsInWindow", () => {
  it("selects only clips overlapping the active lookahead window (prevents 160-clip LRU eviction)", () => {
    const tl = makeTimeline("window-test");
    tl.tracks = [
      {
        track_id: "t-main",
        name: "主对白",
        track_type: "dialogue_main",
        gain_db: 0,
        pan: 0,
        muted: false,
        solo: false,
        collapsed: false,
        auto_ducking: null,
        effect_chain: [],
        clips: [
          { clip_id: "c1", media_asset_id: "a1", linked_line_id: null, start_ms: 0, duration_ms: 5000, source_offset_ms: 0, gain_db: 0, pan: 0, playback_rate: 1, fade_in_ms: 10, fade_out_ms: 10, volume_envelope: [], pan_envelope: [], effect_chain: [] },
          { clip_id: "c2", media_asset_id: "a2", linked_line_id: null, start_ms: 30000, duration_ms: 10000, source_offset_ms: 0, gain_db: 0, pan: 0, playback_rate: 1, fade_in_ms: 10, fade_out_ms: 10, volume_envelope: [], pan_envelope: [], effect_chain: [] },
          { clip_id: "c3", media_asset_id: "a3", linked_line_id: null, start_ms: 60000, duration_ms: 5000, source_offset_ms: 0, gain_db: 0, pan: 0, playback_rate: 1, fade_in_ms: 10, fade_out_ms: 10, volume_envelope: [], pan_envelope: [], effect_chain: [] },
        ],
      },
    ];
    const win0 = selectClipsInWindow(tl, 0, 35000);
    expect(win0.map((x) => x.clipId)).toEqual(["c1", "c2"]);
    const winLate = selectClipsInWindow(tl, 36000, 71000);
    expect(winLate.map((x) => x.clipId)).toEqual(["c2", "c3"]);
  });
});

function makeProject(id: string, episodeIds: string[]): Project {
  const now = "2026-12-27T00:00:00Z";
  return {
    project_id: id,
    title: id,
    mode: "radio_program",
    description: "",
    cover_s3_key: null,
    cover_preset: null,
    cover_url: null,
    members: [],
    episodes: episodeIds.map((eid, idx) => ({
      episode_id: eid,
      project_id: id,
      title: `EP${idx + 1}`,
      episode_number: idx + 1,
      review_stage: "draft",
      script_ir: null,
      canvas_graph: null,
      timeline_json: null,
      snapshots: [],
      duration_ms: 0,
      latest_master_asset_id: null,
      has_script: false,
      has_canvas: false,
      has_timeline: false,
      created_at: now,
      updated_at: now,
    })),
    plugin_usage: [],
    episode_count: episodeIds.length,
    total_duration_ms: 0,
    character_count: 2,
    latest_stage: "draft",
    created_at: now,
    updated_at: now,
  };
}

describe("resolveActiveProjectAndEpisode", () => {
  const projects = [makeProject("p1", ["e1a", "e1b"]), makeProject("p2", ["e2a", "e2b"])];

  it("prioritizes URL params over stored selection and fallback", () => {
    const r = resolveActiveProjectAndEpisode(projects, "p2", "e2b", "p1", "e1b");
    expect(r.projectId).toBe("p2");
    expect(r.episodeId).toBe("e2b");
  });

  it("falls back to stored selection when URL params are absent", () => {
    const r = resolveActiveProjectAndEpisode(projects, null, null, "p2", "e2b");
    expect(r.projectId).toBe("p2");
    expect(r.episodeId).toBe("e2b");
  });

  it("defaults to first episode of URL project when URL omits episodeId", () => {
    const r = resolveActiveProjectAndEpisode(projects, "p2", null, "p1", "e1b");
    expect(r.projectId).toBe("p2");
    expect(r.episodeId).toBe("e2a");
  });

  it("falls back to first project when URL and stored IDs are stale", () => {
    const r = resolveActiveProjectAndEpisode(projects, "missing", "nope", "gone", "none");
    expect(r.projectId).toBe("p1");
    expect(r.episodeId).toBe("e1a");
  });
});
