import type {
  AudioClip,
  PanEnvelopePoint,
  ReviewAnnotation,
  TimelineJSON,
  TimelineTrack,
  VolumeEnvelopePoint,
} from "@voxstudio/contracts";

export const RULER_H = 28;
export const TRACK_H = 74;
export const TRACK_H_COLLAPSED = 34;
export const CLIP_PAD_Y = 5;
export const CLIP_PAD_Y_COLLAPSED = 4;
export const CLIP_H = TRACK_H - CLIP_PAD_Y * 2;
export const MIN_DB = -24;
export const MAX_DB = 12;
export const DB_RANGE = MAX_DB - MIN_DB;
export const SNAP_THRESHOLD_PX = 9;
export const MIN_CLIP_MS = 100;

export const TRACK_COLORS: Record<string, string> = {
  dialogue_main: "#22d3ee",    // Studio Cyan — 人声主轨
  dialogue_overlap: "#38bdf8", // Sky Cyan — 人声叠声
  sfx_anchored: "#f59e0b",     // Warm Amber — 音效拟音
  room_tone: "#d97706",        // Deep Amber — 环境底噪
  bgm: "#10b981",              // Vivid Emerald — 背景配乐
};

/**
 * Strip internal machine IDs (`ep-e1759e9546...`, `asset-xxx`, `clip-xxx`) from clip titles.
 */
export function cleanDisplayName(rawName: string | undefined | null, fallback = "音频片段"): string {
  if (!rawName) return fallback;
  let cleaned = rawName.trim();
  // Remove leading episode/project/line hashes like "ep-e1759e9546_line-1"
  cleaned = cleaned.replace(/^(ep|proj|asset|clip|line|node|ln)-[a-z0-9_-]{6,}[_\s·-]*/i, "");
  // Remove trailing random timestamps/hashes like "_a1b2c3d4" or "_22:59:10"
  cleaned = cleaned.replace(/_[0-9a-f]{6,}$/i, "");
  cleaned = cleaned.replace(/^(ep|asset|clip|line)-[a-z0-9]{6,}$/i, "");
  cleaned = cleaned.trim();
  return cleaned || fallback;
}

export const DEFAULT_TRACK_GAIN: Record<string, number> = {
  dialogue_main: 0,
  dialogue_overlap: 0,
  sfx_anchored: 0,
  bgm: -6,
  room_tone: -18,
};

export type TimelineTool = "select" | "blade" | "track_forward" | "rate_stretch";
export type EnvelopeMode = "volume" | "pan";

export type HitZone =
  | "fade_in"
  | "fade_out"
  | "trim_left"
  | "trim_right"
  | "rate_stretch"
  | "envelope_point"
  | "pan_point"
  | "gain"
  | "pan"
  | "take_badge"
  | "body";

export interface TrackLayoutEntry {
  trackId: string;
  index: number;
  y: number;
  height: number;
  clipPadY: number;
  clipH: number;
  collapsed: boolean;
}

export function getTrackLayout(tracks: readonly TimelineTrack[]): TrackLayoutEntry[] {
  let y = RULER_H;
  return tracks.map((t, index) => {
    const collapsed = Boolean(t.collapsed);
    const height = collapsed ? TRACK_H_COLLAPSED : TRACK_H;
    const clipPadY = collapsed ? CLIP_PAD_Y_COLLAPSED : CLIP_PAD_Y;
    const entry: TrackLayoutEntry = {
      trackId: t.track_id,
      index,
      y,
      height,
      clipPadY,
      clipH: height - clipPadY * 2,
      collapsed,
    };
    y += height;
    return entry;
  });
}

export function getTotalCanvasHeight(tracks: readonly TimelineTrack[]): number {
  const layout = getTrackLayout(tracks);
  const last = layout[layout.length - 1];
  return last ? last.y + last.height + 12 : RULER_H + TRACK_H + 12;
}

export function findTrackAtY(
  tracks: readonly TimelineTrack[],
  y: number,
): TrackLayoutEntry | null {
  if (y < RULER_H) return null;
  const layout = getTrackLayout(tracks);
  for (const entry of layout) {
    if (y >= entry.y && y < entry.y + entry.height) return entry;
  }
  return layout[layout.length - 1] ?? null;
}

export function clamp(v: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, v));
}

export function dbToGainY(db: number, cy: number, ch: number): number {
  const norm = clamp((db - MIN_DB) / DB_RANGE, 0, 1);
  return cy + ch - 6 - norm * (ch - 12);
}

export function gainYToDb(y: number, cy: number, ch: number): number {
  const norm = clamp((cy + ch - 6 - y) / Math.max(1, ch - 12), 0, 1);
  return MIN_DB + norm * DB_RANGE;
}

export function panToY(pan: number, cy: number, ch: number): number {
  // -1 (Left) near bottom, 0 (Center) middle, +1 (Right) near top
  const norm = clamp((pan + 1) / 2, 0, 1);
  return cy + ch - 6 - norm * (ch - 12);
}

export function yToPan(y: number, cy: number, ch: number): number {
  const norm = clamp((cy + ch - 6 - y) / Math.max(1, ch - 12), 0, 1);
  return clamp(norm * 2 - 1, -1, 1);
}

export function getSortedEnvelope(
  clip: AudioClip,
): Array<{ point: VolumeEnvelopePoint; origIndex: number }> {
  return clip.volume_envelope
    .map((point, origIndex) => ({ point, origIndex }))
    .sort((a, b) => a.point.offset_ms - b.point.offset_ms);
}

export function getSortedPanEnvelope(
  clip: AudioClip,
): Array<{ point: PanEnvelopePoint; origIndex: number }> {
  return (clip.pan_envelope ?? [])
    .map((point, origIndex) => ({ point, origIndex }))
    .sort((a, b) => a.point.offset_ms - b.point.offset_ms);
}

export function getGainLineYAtX(clip: AudioClip, localMs: number, cy: number, ch: number): number {
  const sorted = getSortedEnvelope(clip);
  if (sorted.length === 0) {
    return dbToGainY(clip.gain_db, cy, ch);
  }
  const first = sorted[0]!.point;
  const last = sorted[sorted.length - 1]!.point;
  let relDb = 0;
  if (localMs <= first.offset_ms) {
    relDb = first.gain_db;
  } else if (localMs >= last.offset_ms) {
    relDb = last.gain_db;
  } else {
    for (let i = 0; i < sorted.length - 1; i++) {
      const a = sorted[i]!.point;
      const b = sorted[i + 1]!.point;
      if (localMs >= a.offset_ms && localMs <= b.offset_ms) {
        const span = b.offset_ms - a.offset_ms;
        const t = span > 0 ? (localMs - a.offset_ms) / span : 1;
        relDb = a.gain_db + (b.gain_db - a.gain_db) * t;
        break;
      }
    }
  }
  return dbToGainY(clip.gain_db + relDb, cy, ch);
}

export function getPanLineYAtX(clip: AudioClip, localMs: number, cy: number, ch: number): number {
  const sorted = getSortedPanEnvelope(clip);
  const basePan = clip.pan ?? 0;
  if (sorted.length === 0) {
    return panToY(basePan, cy, ch);
  }
  const first = sorted[0]!.point;
  const last = sorted[sorted.length - 1]!.point;
  let relPan = 0;
  if (localMs <= first.offset_ms) relPan = first.pan;
  else if (localMs >= last.offset_ms) relPan = last.pan;
  else {
    for (let i = 0; i < sorted.length - 1; i++) {
      const a = sorted[i]!.point;
      const b = sorted[i + 1]!.point;
      if (localMs >= a.offset_ms && localMs <= b.offset_ms) {
        const span = b.offset_ms - a.offset_ms;
        const t = span > 0 ? (localMs - a.offset_ms) / span : 1;
        relPan = a.pan + (b.pan - a.pan) * t;
        break;
      }
    }
  }
  return panToY(clamp(basePan + relPan, -1, 1), cy, ch);
}

export function resolveMagneticPush(
  clips: AudioClip[],
  movedClipId: string,
  minGapMs = 0,
): AudioClip[] {
  const sorted = [...clips].sort((a, b) => {
    if (a.start_ms !== b.start_ms) return a.start_ms - b.start_ms;
    return a.clip_id === movedClipId ? -1 : b.clip_id === movedClipId ? 1 : 0;
  });
  let prevEnd = -Infinity;
  return sorted.map((c) => {
    if (c.clip_id === movedClipId) {
      prevEnd = Math.max(prevEnd, c.start_ms + c.duration_ms + minGapMs);
      return c;
    }
    if (c.start_ms < prevEnd) {
      const shifted = { ...c, start_ms: Math.round(prevEnd) };
      prevEnd = shifted.start_ms + shifted.duration_ms + minGapMs;
      return shifted;
    }
    prevEnd = c.start_ms + c.duration_ms + minGapMs;
    return c;
  });
}

export function computeSnapTarget(
  timeline: TimelineJSON,
  candidateMs: number,
  excludeClipId: string,
  playheadMs: number,
  pxPerSec: number,
): { ms: number; snappedTo: number | null } {
  const threshMs = (SNAP_THRESHOLD_PX / Math.max(1, pxPerSec)) * 1000;
  const targets: number[] = [0, playheadMs];
  for (const t of timeline.tracks) {
    for (const c of t.clips) {
      if (c.clip_id === excludeClipId) continue;
      targets.push(c.start_ms, c.start_ms + c.duration_ms);
    }
  }
  let bestTarget: number | null = null;
  let bestDist = threshMs;
  for (const tgt of targets) {
    const d = Math.abs(candidateMs - tgt);
    if (d <= bestDist) {
      bestDist = d;
      bestTarget = tgt;
    }
  }
  if (bestTarget !== null) {
    return { ms: Math.max(0, Math.round(bestTarget)), snappedTo: bestTarget };
  }
  return { ms: Math.max(0, Math.round(candidateMs)), snappedTo: null };
}

export interface LongGapInterval {
  prevClipId: string;
  nextClipId: string;
  startMs: number;
  endMs: number;
  gapMs: number;
}

export function findLongGaps(clips: readonly AudioClip[], thresholdMs = 700): LongGapInterval[] {
  if (clips.length < 2) return [];
  const sorted = [...clips].sort((a, b) => a.start_ms - b.start_ms);
  const gaps: LongGapInterval[] = [];
  for (let i = 0; i < sorted.length - 1; i++) {
    const prev = sorted[i]!;
    const next = sorted[i + 1]!;
    const prevEnd = prev.start_ms + prev.duration_ms;
    const gap = next.start_ms - prevEnd;
    if (gap > thresholdMs) {
      gaps.push({
        prevClipId: prev.clip_id,
        nextClipId: next.clip_id,
        startMs: prevEnd,
        endMs: next.start_ms,
        gapMs: gap,
      });
    }
  }
  return gaps;
}

export function hitTestAnnotation(
  annotations: ReviewAnnotation[],
  x: number,
  y: number,
  pxPerSec: number,
): ReviewAnnotation | null {
  if (y > RULER_H) return null;
  for (const ann of annotations) {
    const mx = (ann.timestamp_ms / 1000) * pxPerSec;
    if (Math.abs(x - mx) <= 8 && y >= 14) return ann;
  }
  return null;
}

export interface HitClipResult {
  track: TimelineTrack;
  clip: AudioClip;
  zone: HitZone;
  pointIndex?: number;
  layout: TrackLayoutEntry;
}

export function hitTestClip(
  timeline: TimelineJSON,
  x: number,
  y: number,
  pxPerSec: number,
  options?: {
    envelopeMode?: EnvelopeMode;
    tool?: TimelineTool;
    takeCountMap?: Record<string, number>;
  },
): HitClipResult | null {
  const layout = findTrackAtY(timeline.tracks, y);
  if (!layout) return null;
  const track = timeline.tracks[layout.index];
  if (!track) return null;

  const cy = layout.y + layout.clipPadY;
  const ch = layout.clipH;
  const envMode = options?.envelopeMode ?? "volume";
  const tool = options?.tool ?? "select";
  const takeCountMap = options?.takeCountMap;

  for (let i = track.clips.length - 1; i >= 0; i--) {
    const clip = track.clips[i]!;
    const cx = (clip.start_ms / 1000) * pxPerSec;
    const cw = Math.max(14, (clip.duration_ms / 1000) * pxPerSec);
    if (x < cx - 4 || x > cx + cw + 4 || y < cy - 3 || y > cy + ch + 3) continue;

    // 0) Take badge top-right click zone
    if (!layout.collapsed && clip.linked_line_id && takeCountMap && (takeCountMap[clip.linked_line_id] ?? 0) > 1) {
      if (x >= cx + cw - 66 && x <= cx + cw - 4 && y >= cy + 3 && y <= cy + 20) {
        return { track, clip, zone: "take_badge", layout };
      }
    }

    // 1) Fade handles
    const fiW = Math.min(cw / 2, (clip.fade_in_ms / 1000) * pxPerSec);
    const foW = Math.min(cw / 2, (clip.fade_out_ms / 1000) * pxPerSec);
    if (!layout.collapsed && cw >= 28 && tool === "select") {
      if (Math.hypot(x - (cx + Math.max(6, fiW)), y - (cy + 6)) <= 10) {
        return { track, clip, zone: "fade_in", layout };
      }
      if (Math.hypot(x - (cx + cw - Math.max(6, foW)), y - (cy + 6)) <= 10) {
        return { track, clip, zone: "fade_out", layout };
      }
    }

    // 2) Trim / Rate stretch edges
    if (tool === "rate_stretch" && Math.abs(x - (cx + cw)) <= 10) {
      return { track, clip, zone: "rate_stretch", layout };
    }
    if (Math.abs(x - cx) <= 8) return { track, clip, zone: "trim_left", layout };
    if (Math.abs(x - (cx + cw)) <= 8) {
      return { track, clip, zone: tool === "rate_stretch" ? "rate_stretch" : "trim_right", layout };
    }

    if (!layout.collapsed && tool === "select") {
      if (envMode === "pan") {
        const sortedPan = getSortedPanEnvelope(clip);
        for (const { point, origIndex } of sortedPan) {
          const ex = cx + (point.offset_ms / Math.max(1, clip.duration_ms)) * cw;
          const ey = panToY(clamp((clip.pan ?? 0) + point.pan, -1, 1), cy, ch);
          if (Math.hypot(x - ex, y - ey) <= 9) {
            return { track, clip, zone: "pan_point", pointIndex: origIndex, layout };
          }
        }
        const localMs = clamp(((x - cx) / cw) * clip.duration_ms, 0, clip.duration_ms);
        const lineY = getPanLineYAtX(clip, localMs, cy, ch);
        if (Math.abs(y - lineY) <= 6) {
          return { track, clip, zone: "pan", layout };
        }
      } else {
        const sortedEnv = getSortedEnvelope(clip);
        for (const { point, origIndex } of sortedEnv) {
          const ex = cx + (point.offset_ms / Math.max(1, clip.duration_ms)) * cw;
          const ey = dbToGainY(clip.gain_db + point.gain_db, cy, ch);
          if (Math.hypot(x - ex, y - ey) <= 9) {
            return { track, clip, zone: "envelope_point", pointIndex: origIndex, layout };
          }
        }
        const localMs = clamp(((x - cx) / cw) * clip.duration_ms, 0, clip.duration_ms);
        const lineY = getGainLineYAtX(clip, localMs, cy, ch);
        if (Math.abs(y - lineY) <= 6) {
          return { track, clip, zone: "gain", layout };
        }
      }
    }

    if (x >= cx && x <= cx + cw && y >= cy && y <= cy + ch) {
      return { track, clip, zone: "body", layout };
    }
  }
  return null;
}
