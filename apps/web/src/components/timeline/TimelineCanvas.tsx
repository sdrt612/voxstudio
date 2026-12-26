"use client";

import type {
  AudioClip,
  PeaksData,
  ReviewAnnotation,
  TimelineJSON,
  TimelineTrack,
  VolumeEnvelopePoint,
} from "@voxstudio/contracts";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";

import { api } from "@/lib/api";
import { evaluateClipLinearGain, formatTimecode } from "@/lib/audio-engine/envelope";

const RULER_H = 32;
const TRACK_H = 76;
const CLIP_PAD_Y = 8;
const CLIP_H = TRACK_H - CLIP_PAD_Y * 2;
const MIN_DB = -24;
const MAX_DB = 12;
const DB_RANGE = MAX_DB - MIN_DB;
const SNAP_THRESHOLD_PX = 9;
const MIN_CLIP_MS = 100;

const TRACK_COLORS: Record<string, string> = {
  dialogue_main: "#38bdf8",
  dialogue_overlap: "#818cf8",
  sfx_anchored: "#f59e0b",
  bgm: "#10b981",
  room_tone: "#64748b",
};

const DEFAULT_TRACK_GAIN: Record<string, number> = {
  dialogue_main: 0,
  dialogue_overlap: 0,
  sfx_anchored: 0,
  bgm: -6,
  room_tone: -18,
};

type HitZone =
  | "fade_in"
  | "fade_out"
  | "trim_left"
  | "trim_right"
  | "envelope_point"
  | "gain"
  | "body";

type DragMode =
  | { kind: "playhead" }
  | {
      kind: "move";
      origTrackId: string;
      currentTrackId: string;
      clipId: string;
      startX: number;
      origStartMs: number;
    }
  | {
      kind: "trim_left";
      trackId: string;
      clipId: string;
      startX: number;
      origStartMs: number;
      origDurationMs: number;
      origOffsetMs: number;
    }
  | {
      kind: "trim_right";
      trackId: string;
      clipId: string;
      startX: number;
      origDurationMs: number;
      origOffsetMs: number;
      sourceDurationMs: number | null;
      isLoop: boolean;
    }
  | {
      kind: "fade_in";
      trackId: string;
      clipId: string;
      startX: number;
      origMs: number;
    }
  | {
      kind: "fade_out";
      trackId: string;
      clipId: string;
      startX: number;
      origMs: number;
    }
  | {
      kind: "gain";
      trackId: string;
      clipId: string;
      startY: number;
      origGainDb: number;
    }
  | {
      kind: "envelope_point";
      trackId: string;
      clipId: string;
      pointIndex: number;
      clipGainDb: number;
      clipStartMs: number;
      clipDurationMs: number;
    };

interface HoverState {
  trackId: string | null;
  clipId: string | null;
  zone: HitZone | null;
  pointIndex?: number;
  x: number;
  y: number;
  annotation?: ReviewAnnotation | null;
}

interface HudState {
  text: string;
  x: number;
  y: number;
}

function clamp(v: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, v));
}

function dbToGainY(db: number, cy: number, ch: number): number {
  const norm = clamp((db - MIN_DB) / DB_RANGE, 0, 1);
  return cy + ch - 6 - norm * (ch - 12);
}

function gainYToDb(y: number, cy: number, ch: number): number {
  const norm = clamp((cy + ch - 6 - y) / Math.max(1, ch - 12), 0, 1);
  return MIN_DB + norm * DB_RANGE;
}

function getSortedEnvelope(clip: AudioClip): Array<{ point: VolumeEnvelopePoint; origIndex: number }> {
  return clip.volume_envelope
    .map((point, origIndex) => ({ point, origIndex }))
    .sort((a, b) => a.point.offset_ms - b.point.offset_ms);
}

function roundedRectPath(
  ctx: CanvasRenderingContext2D,
  x: number,
  y: number,
  w: number,
  h: number,
  r: number,
): void {
  const rad = Math.min(r, w / 2, h / 2);
  ctx.beginPath();
  ctx.moveTo(x + rad, y);
  ctx.lineTo(x + w - rad, y);
  ctx.quadraticCurveTo(x + w, y, x + w, y + rad);
  ctx.lineTo(x + w, y + h - rad);
  ctx.quadraticCurveTo(x + w, y + h, x + w - rad, y + h);
  ctx.lineTo(x + rad, y + h);
  ctx.quadraticCurveTo(x, y + h, x, y + h - rad);
  ctx.lineTo(x, y + rad);
  ctx.quadraticCurveTo(x, y, x + rad, y);
  ctx.closePath();
}

/**
 * Push overlapping neighbor clips forward on `dialogue_main` without rigidly gluing
 * spaced-apart clips together (Final Cut Pro style ripple push).
 */
function resolveMagneticPush(clips: AudioClip[], movedClipId: string, minGapMs = 0): AudioClip[] {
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

function getGainLineYAtX(clip: AudioClip, localMs: number, cy: number, ch: number): number {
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

export function TimelineCanvas({
  timeline,
  playheadMs,
  pxPerSec,
  tool,
  selectedClipId,
  assetNames,
  annotations = [],
  onSeek,
  onSelectClip,
  onUpdateTimeline,
  onCommitHistory,
  onChangePxPerSec,
}: {
  timeline: TimelineJSON;
  playheadMs: number;
  pxPerSec: number;
  tool: "select" | "blade";
  selectedClipId: string | null;
  assetNames: Record<string, string>;
  annotations?: ReviewAnnotation[];
  onSeek: (ms: number) => void;
  onSelectClip: (trackId: string | null, clipId: string | null) => void;
  onUpdateTimeline: (next: TimelineJSON, pushHistory?: boolean) => void;
  onCommitHistory: (beforeSnapshot: TimelineJSON) => void;
  onChangePxPerSec: (nextPxPerSec: number) => void;
}) {
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const scrollRef = useRef<HTMLDivElement | null>(null);
  const peaksCache = useRef<Map<string, PeaksData>>(new Map());
  const [peaksVersion, setPeaksVersion] = useState(0);

  const dragRef = useRef<DragMode | null>(null);
  const beforeDragRef = useRef<TimelineJSON | null>(null);
  const beforeTrackGainRef = useRef<TimelineJSON | null>(null);
  const didMutateRef = useRef(false);
  const pendingZoomScrollRef = useRef<number | null>(null);

  const [hover, setHover] = useState<HoverState | null>(null);
  const [hud, setHud] = useState<HudState | null>(null);
  const [snapGuideMs, setSnapGuideMs] = useState<number | null>(null);
  const [cursorStyle, setCursorStyle] = useState<string>("default");

  const anySolo = useMemo(() => timeline.tracks.some((t) => t.solo), [timeline.tracks]);

  const totalMs = Math.max(
    14000,
    ...timeline.tracks.flatMap((t) => t.clips.map((c) => c.start_ms + c.duration_ms + 3000)),
    ...annotations.map((a) => a.timestamp_ms + 2500),
    playheadMs + 2500,
  );
  const canvasW = Math.max(920, Math.ceil((totalMs / 1000) * pxPerSec));
  const canvasH = RULER_H + timeline.tracks.length * TRACK_H + 10;

  // Apply scrollLeft adjustment after Ctrl/Cmd+Wheel pointer-anchored zoom
  useEffect(() => {
    if (pendingZoomScrollRef.current !== null && scrollRef.current) {
      scrollRef.current.scrollLeft = Math.max(0, pendingZoomScrollRef.current);
      pendingZoomScrollRef.current = null;
    }
  }, [pxPerSec]);

  // Ctrl/Cmd + Wheel zoom centered on pointer; Shift + Wheel horizontal pan
  useEffect(() => {
    const el = scrollRef.current;
    if (!el) return;
    const onWheel = (e: WheelEvent) => {
      if (e.ctrlKey || e.metaKey) {
        e.preventDefault();
        const rect = el.getBoundingClientRect();
        const pointerOffsetX = e.clientX - rect.left;
        const timelineX = el.scrollLeft + pointerOffsetX;
        const anchorSec = timelineX / Math.max(1, pxPerSec);
        const factor = e.deltaY < 0 ? 1.15 : 0.87;
        const nextPxPerSec = Math.round(clamp(pxPerSec * factor, 35, 360));
        if (nextPxPerSec !== pxPerSec) {
          pendingZoomScrollRef.current = anchorSec * nextPxPerSec - pointerOffsetX;
          onChangePxPerSec(nextPxPerSec);
        }
      } else if (e.shiftKey && Math.abs(e.deltaY) > Math.abs(e.deltaX)) {
        e.preventDefault();
        el.scrollLeft += e.deltaY;
      }
    };
    el.addEventListener("wheel", onWheel, { passive: false });
    return () => el.removeEventListener("wheel", onWheel);
  }, [pxPerSec, onChangePxPerSec]);

  // Fetch peaks.json lazily for every clip (never downloading master.wav!)
  useEffect(() => {
    let active = true;
    const missing = new Set<string>();
    for (const track of timeline.tracks) {
      for (const clip of track.clips) {
        if (!peaksCache.current.has(clip.media_asset_id)) {
          missing.add(clip.media_asset_id);
        }
      }
    }
    if (missing.size === 0) return;
    Promise.all(
      Array.from(missing).map((id) =>
        api
          .getMediaPeaks(id)
          .then((p) => {
            peaksCache.current.set(id, p);
          })
          .catch(() => undefined),
      ),
    ).then(() => {
      if (active) setPeaksVersion((v) => v + 1);
    });
    return () => {
      active = false;
    };
  }, [timeline]);

  const computeSnap = useCallback(
    (candidateMs: number, excludeClipId: string): { ms: number; snappedTo: number | null } => {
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
    },
    [pxPerSec, playheadMs, timeline.tracks],
  );

  // Draw pure lane canvas (x = 0 maps to 0ms)
  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const ctx = canvas.getContext("2d");
    if (!ctx) return;

    const dpr = window.devicePixelRatio || 1;
    canvas.width = canvasW * dpr;
    canvas.height = canvasH * dpr;
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);

    // Background
    ctx.fillStyle = "#090e17";
    ctx.fillRect(0, 0, canvasW, canvasH);

    // Ruler background
    ctx.fillStyle = "#0f172a";
    ctx.fillRect(0, 0, canvasW, RULER_H);
    ctx.strokeStyle = "#233046";
    ctx.beginPath();
    ctx.moveTo(0, RULER_H - 0.5);
    ctx.lineTo(canvasW, RULER_H - 0.5);
    ctx.stroke();

    // Adaptive ruler ticks
    const secCount = Math.ceil(totalMs / 1000);
    const subDiv = pxPerSec >= 160 ? 5 : pxPerSec >= 75 ? 2 : 1;
    const labelEvery = pxPerSec < 50 ? 2 : 1;
    ctx.font = "10px ui-monospace, SFMono-Regular, Menlo, monospace";

    for (let s = 0; s <= secCount; s++) {
      const x = s * pxPerSec;
      ctx.strokeStyle = "#1a2436";
      ctx.beginPath();
      ctx.moveTo(x + 0.5, RULER_H);
      ctx.lineTo(x + 0.5, canvasH);
      ctx.stroke();

      ctx.strokeStyle = "#475569";
      ctx.beginPath();
      ctx.moveTo(x + 0.5, RULER_H - 10);
      ctx.lineTo(x + 0.5, RULER_H);
      ctx.stroke();

      if (s % labelEvery === 0) {
        ctx.fillStyle = "#94a3b8";
        const mm = Math.floor(s / 60);
        const ss = s % 60;
        const lbl = mm > 0 ? `${mm}:${String(ss).padStart(2, "0")}` : `${s}s`;
        ctx.fillText(lbl, x + 4, 15);
      }

      if (subDiv > 1 && s < secCount) {
        for (let k = 1; k < subDiv; k++) {
          const sx = x + (k / subDiv) * pxPerSec;
          ctx.strokeStyle = "#334155";
          ctx.beginPath();
          ctx.moveTo(sx + 0.5, RULER_H - 5);
          ctx.lineTo(sx + 0.5, RULER_H);
          ctx.stroke();
        }
      }
    }

    // Track lanes
    timeline.tracks.forEach((track, tIdx) => {
      const y = RULER_H + tIdx * TRACK_H;
      const accent = TRACK_COLORS[track.track_type] ?? "#38bdf8";
      const isAudible = anySolo ? track.solo : !track.muted;

      ctx.fillStyle = tIdx % 2 === 0 ? "#0c1320" : "#090e17";
      ctx.fillRect(0, y, canvasW, TRACK_H);

      // Subtle track divider
      ctx.strokeStyle = "#1e293b";
      ctx.beginPath();
      ctx.moveTo(0, y + TRACK_H - 0.5);
      ctx.lineTo(canvasW, y + TRACK_H - 0.5);
      ctx.stroke();

      // Highlight drop target track while cross-track dragging
      const drag = dragRef.current;
      if (drag?.kind === "move" && drag.currentTrackId === track.track_id) {
        ctx.fillStyle = `${accent}14`;
        ctx.fillRect(0, y, canvasW, TRACK_H);
      }

      // Render clips
      track.clips.forEach((clip) => {
        const cx = (clip.start_ms / 1000) * pxPerSec;
        const cw = Math.max(14, (clip.duration_ms / 1000) * pxPerSec);
        const cy = y + CLIP_PAD_Y;
        const ch = CLIP_H;
        const isSel = clip.clip_id === selectedClipId;
        const isClipHovered = hover?.clipId === clip.clip_id;
        const effectiveColor = isAudible ? accent : "#64748b";

        ctx.save();

        // Clip rounded body fill
        roundedRectPath(ctx, cx, cy, cw, ch, 6);
        ctx.fillStyle = isAudible ? `${accent}24` : "rgba(71,85,105,0.18)";
        ctx.fill();

        // Clip inside region so waveform/labels never overflow
        ctx.save();
        roundedRectPath(ctx, cx + 1, cy + 1, Math.max(1, cw - 2), ch - 2, 5);
        ctx.clip();

        // Centerline guide
        const midY = cy + ch / 2;
        ctx.strokeStyle = `${effectiveColor}28`;
        ctx.beginPath();
        ctx.moveTo(cx, midY + 0.5);
        ctx.lineTo(cx + cw, midY + 0.5);
        ctx.stroke();

        // Dual-layer real-time reactive waveform from peaks.json
        const peaks = peaksCache.current.get(clip.media_asset_id);
        const isLoop = track.track_type === "room_tone";
        if (peaks && peaks.max_peaks.length > 0) {
          const srcDurMs = Math.max(1, peaks.duration_ms || clip.duration_ms);
          const nBins = peaks.max_peaks.length;
          const stepPx = 2;
          const halfH = ch * 0.44;
          const ghostHalfH = ch * 0.36;

          for (let px = 0; px < cw; px += stepPx) {
            const localMs = (px / cw) * clip.duration_ms;
            const localMsNext = ((px + stepPx) / cw) * clip.duration_ms;
            let rawStartMs = clip.source_offset_ms + localMs;
            let rawEndMs = clip.source_offset_ms + localMsNext;

            if (isLoop) {
              rawStartMs = rawStartMs % srcDurMs;
              rawEndMs = rawStartMs + Math.max(1, localMsNext - localMs);
            } else if (rawStartMs >= srcDurMs) {
              // Past source audio end -> draw faint baseline silence
              continue;
            }

            const binStart = Math.min(nBins - 1, Math.max(0, Math.floor((rawStartMs / srcDurMs) * nBins)));
            const binEnd = Math.min(nBins - 1, Math.max(binStart, Math.ceil((Math.min(rawEndMs, srcDurMs) / srcDurMs) * nBins)));

            let maxV = 0;
            let minV = 0;
            for (let b = binStart; b <= binEnd; b++) {
              const mx = Math.abs(peaks.max_peaks[b] ?? 0);
              const mn = Math.abs(peaks.min_peaks[b] ?? mx);
              if (mx > maxV) maxV = mx;
              if (mn > minV) minV = mn;
            }

            // Layer 1: ghost raw waveform (so editor always sees source even when faded/attenuated)
            const gTop = Math.min(1, maxV) * ghostHalfH;
            const gBot = Math.min(1, minV) * ghostHalfH;
            ctx.fillStyle = `${effectiveColor}2b`;
            ctx.fillRect(cx + px, midY - gTop, 1.5, Math.max(1, gTop + gBot));

            // Layer 2: real-time gain * envelope * fade * track gain shaped waveform
            const effGain = evaluateClipLinearGain(clip, localMs, track.gain_db);
            const scaledMax = maxV * effGain;
            const scaledMin = minV * effGain;
            const clampedTop = Math.min(1, scaledMax) * halfH;
            const clampedBot = Math.min(1, scaledMin) * halfH;
            const totalH = Math.max(effGain > 0.005 ? 1 : 0, clampedTop + clampedBot);

            if (totalH > 0) {
              ctx.fillStyle = isAudible ? `${accent}e2` : "#64748b88";
              ctx.fillRect(cx + px, midY - clampedTop, 1.5, totalH);
            }

            // Clipping tips indicator (> 1.0 amber / > 1.15 red)
            if (isAudible && (scaledMax > 1.0 || scaledMin > 1.0)) {
              const peakOver = Math.max(scaledMax, scaledMin);
              ctx.fillStyle = peakOver > 1.15 ? "#ef4444" : "#f59e0b";
              if (scaledMax > 1.0) {
                ctx.fillRect(cx + px, midY - halfH, 1.5, 3);
              }
              if (scaledMin > 1.0) {
                ctx.fillRect(cx + px, midY + halfH - 3, 1.5, 3);
              }
            }
          }
        }

        // Smooth raised-cosine fade-in & fade-out wedges + curves
        const fiW = Math.min(cw / 2, (clip.fade_in_ms / 1000) * pxPerSec);
        const foW = Math.min(cw / 2, (clip.fade_out_ms / 1000) * pxPerSec);
        const steps = 16;

        if (fiW > 1) {
          ctx.fillStyle = "rgba(4, 7, 14, 0.56)";
          ctx.beginPath();
          ctx.moveTo(cx, cy);
          ctx.lineTo(cx + fiW, cy);
          for (let i = steps; i >= 0; i--) {
            const t = i / steps;
            const curveVal = 0.5 * (1 - Math.cos(Math.PI * t));
            ctx.lineTo(cx + t * fiW, cy + ch * (1 - curveVal));
          }
          ctx.closePath();
          ctx.fill();

          ctx.strokeStyle = "rgba(248, 250, 252, 0.88)";
          ctx.lineWidth = 1.5;
          ctx.beginPath();
          for (let i = 0; i <= steps; i++) {
            const t = i / steps;
            const curveVal = 0.5 * (1 - Math.cos(Math.PI * t));
            const pxX = cx + t * fiW;
            const pxY = cy + ch * (1 - curveVal);
            if (i === 0) ctx.moveTo(pxX, pxY);
            else ctx.lineTo(pxX, pxY);
          }
          ctx.stroke();
        }

        if (foW > 1) {
          ctx.fillStyle = "rgba(4, 7, 14, 0.56)";
          ctx.beginPath();
          ctx.moveTo(cx + cw, cy);
          ctx.lineTo(cx + cw - foW, cy);
          for (let i = 0; i <= steps; i++) {
            const t = i / steps;
            const curveVal = 0.5 * (1 + Math.cos(Math.PI * t));
            ctx.lineTo(cx + cw - foW + t * foW, cy + ch * (1 - curveVal));
          }
          ctx.closePath();
          ctx.fill();

          ctx.strokeStyle = "rgba(248, 250, 252, 0.88)";
          ctx.lineWidth = 1.5;
          ctx.beginPath();
          for (let i = 0; i <= steps; i++) {
            const t = i / steps;
            const curveVal = 0.5 * (1 + Math.cos(Math.PI * t));
            const pxX = cx + cw - foW + t * foW;
            const pxY = cy + ch * (1 - curveVal);
            if (i === 0) ctx.moveTo(pxX, pxY);
            else ctx.lineTo(pxX, pxY);
          }
          ctx.stroke();
        }
        ctx.lineWidth = 1;

        // 0 dB dotted reference line when selected
        if (isSel) {
          const zeroY = dbToGainY(0, cy, ch);
          ctx.strokeStyle = "rgba(226, 232, 240, 0.3)";
          ctx.setLineDash([2, 3]);
          ctx.beginPath();
          ctx.moveTo(cx, zeroY + 0.5);
          ctx.lineTo(cx + cw, zeroY + 0.5);
          ctx.stroke();
          ctx.setLineDash([]);
        }

        // Yellow volume gain line + envelope keyframes
        const sortedEnv = getSortedEnvelope(clip);
        const gainActive =
          (hover?.clipId === clip.clip_id && (hover.zone === "gain" || hover.zone === "envelope_point")) ||
          (dragRef.current?.kind === "gain" && dragRef.current.clipId === clip.clip_id) ||
          (dragRef.current?.kind === "envelope_point" && dragRef.current.clipId === clip.clip_id);

        ctx.strokeStyle = gainActive ? "#fef08a" : "#facc15";
        ctx.lineWidth = gainActive ? 2.2 : 1.5;
        ctx.beginPath();
        if (sortedEnv.length === 0) {
          const gainY = dbToGainY(clip.gain_db, cy, ch);
          ctx.moveTo(cx, gainY);
          ctx.lineTo(cx + cw, gainY);
        } else {
          const firstPt = sortedEnv[0]!.point;
          const lastPt = sortedEnv[sortedEnv.length - 1]!.point;
          ctx.moveTo(cx, dbToGainY(clip.gain_db + firstPt.gain_db, cy, ch));
          for (const { point } of sortedEnv) {
            const ex = cx + (point.offset_ms / Math.max(1, clip.duration_ms)) * cw;
            const ey = dbToGainY(clip.gain_db + point.gain_db, cy, ch);
            ctx.lineTo(ex, ey);
          }
          ctx.lineTo(cx + cw, dbToGainY(clip.gain_db + lastPt.gain_db, cy, ch));
        }
        ctx.stroke();
        ctx.lineWidth = 1;

        // Draw envelope keyframe dots
        if (sortedEnv.length > 0) {
          for (const { point, origIndex } of sortedEnv) {
            const ex = cx + (point.offset_ms / Math.max(1, clip.duration_ms)) * cw;
            const ey = dbToGainY(clip.gain_db + point.gain_db, cy, ch);
            const ptHover =
              hover?.clipId === clip.clip_id &&
              hover.zone === "envelope_point" &&
              hover.pointIndex === origIndex;
            ctx.fillStyle = "#facc15";
            ctx.strokeStyle = ptHover ? "#38bdf8" : "#090e17";
            ctx.lineWidth = 1.5;
            ctx.beginPath();
            ctx.arc(ex, ey, ptHover ? 5.5 : 4.2, 0, Math.PI * 2);
            ctx.fill();
            ctx.stroke();
          }
          ctx.lineWidth = 1;
        }

        // Clip title badge & FX pill (bottom-left)
        const rawAssetName = assetNames[clip.media_asset_id] ?? "";
        const shortAsset = rawAssetName.length > 18 ? `${rawAssetName.slice(0, 17)}…` : rawAssetName;
        const primaryLabel = clip.linked_line_id
          ? shortAsset
            ? `${clip.linked_line_id} · ${shortAsset}`
            : clip.linked_line_id
          : shortAsset || clip.clip_id;
        const gainStr = `${clip.gain_db >= 0 ? "+" : ""}${clip.gain_db.toFixed(1)}dB`;
        const fxStr = clip.effect_chain.length > 0 ? ` FX:${clip.effect_chain.length}` : "";

        ctx.font = "10px ui-monospace, SFMono-Regular, Menlo, monospace";
        const badgeText = `${primaryLabel}${fxStr} ${gainStr}`;
        const badgeW = Math.min(cw - 12, ctx.measureText(badgeText).width + 10);
        if (badgeW > 20) {
          ctx.fillStyle = "rgba(9, 14, 23, 0.72)";
          roundedRectPath(ctx, cx + 6, cy + ch - 19, badgeW, 15, 3);
          ctx.fill();
          ctx.fillStyle = isAudible ? "#f8fafc" : "#94a3b8";
          ctx.fillText(badgeText, cx + 11, cy + ch - 8);
        }

        // Trim edge handles when hovered or selected
        if (isSel || isClipHovered) {
          ctx.fillStyle =
            hover?.clipId === clip.clip_id && hover.zone === "trim_left"
              ? "#38bdf8"
              : "rgba(248, 250, 252, 0.75)";
          roundedRectPath(ctx, cx + 2, cy + ch / 2 - 12, 3, 24, 1.5);
          ctx.fill();

          ctx.fillStyle =
            hover?.clipId === clip.clip_id && hover.zone === "trim_right"
              ? "#38bdf8"
              : "rgba(248, 250, 252, 0.75)";
          roundedRectPath(ctx, cx + cw - 5, cy + ch / 2 - 12, 3, 24, 1.5);
          ctx.fill();
        }

        ctx.restore(); // unclip inside

        // Clip outer border
        roundedRectPath(ctx, cx, cy, cw, ch, 6);
        ctx.strokeStyle = isSel ? "#ffffff" : isClipHovered ? "#bae6fd" : effectiveColor;
        ctx.lineWidth = isSel ? 2 : 1.2;
        if (isSel) {
          ctx.shadowColor = `${accent}80`;
          ctx.shadowBlur = 8;
        }
        ctx.stroke();
        ctx.shadowBlur = 0;
        ctx.lineWidth = 1;

        // Fade handles drawn on top of border so they stay easy to spot/grab
        const fiHandleX = cx + Math.max(6, fiW);
        const foHandleX = cx + cw - Math.max(6, foW);
        const handleY = cy + 6;
        const fiHot =
          (hover?.clipId === clip.clip_id && hover.zone === "fade_in") ||
          (dragRef.current?.kind === "fade_in" && dragRef.current.clipId === clip.clip_id);
        const foHot =
          (hover?.clipId === clip.clip_id && hover.zone === "fade_out") ||
          (dragRef.current?.kind === "fade_out" && dragRef.current.clipId === clip.clip_id);

        if (cw >= 28) {
          ctx.fillStyle = "#f8fafc";
          ctx.strokeStyle = fiHot ? "#38bdf8" : "#090e17";
          ctx.lineWidth = fiHot ? 2 : 1.2;
          ctx.beginPath();
          ctx.arc(fiHandleX, handleY, fiHot ? 5.6 : 4.2, 0, Math.PI * 2);
          ctx.fill();
          ctx.stroke();

          ctx.strokeStyle = foHot ? "#38bdf8" : "#090e17";
          ctx.lineWidth = foHot ? 2 : 1.2;
          ctx.beginPath();
          ctx.arc(foHandleX, handleY, foHot ? 5.6 : 4.2, 0, Math.PI * 2);
          ctx.fill();
          ctx.stroke();
          ctx.lineWidth = 1;
        }

        // Blade cut preview inside hovered clip
        if (tool === "blade" && isClipHovered && hover && hover.x > cx + 6 && hover.x < cx + cw - 6) {
          ctx.strokeStyle = "#f59e0b";
          ctx.lineWidth = 1.5;
          ctx.setLineDash([4, 3]);
          ctx.beginPath();
          ctx.moveTo(hover.x, cy);
          ctx.lineTo(hover.x, cy + ch);
          ctx.stroke();
          ctx.setLineDash([]);
          ctx.lineWidth = 1;
        }

        ctx.restore();
      });
    });

    // Ruler Review Annotation Markers (including synced Infinite Canvas sticky notes)
    annotations.forEach((ann) => {
      const mx = (ann.timestamp_ms / 1000) * pxPerSec;
      ctx.strokeStyle = "rgba(250, 204, 21, 0.32)";
      ctx.setLineDash([2, 4]);
      ctx.beginPath();
      ctx.moveTo(mx + 0.5, RULER_H);
      ctx.lineTo(mx + 0.5, canvasH);
      ctx.stroke();
      ctx.setLineDash([]);

      ctx.fillStyle = ann.status === "resolved" ? "#10b981" : "#facc15";
      ctx.beginPath();
      ctx.moveTo(mx - 5, 16);
      ctx.lineTo(mx + 5, 16);
      ctx.lineTo(mx + 5, 24);
      ctx.lineTo(mx, 30);
      ctx.lineTo(mx - 5, 24);
      ctx.closePath();
      ctx.fill();
    });

    // Magnetic snap guideline
    if (snapGuideMs !== null) {
      const sx = (snapGuideMs / 1000) * pxPerSec;
      ctx.strokeStyle = "#22d3ee";
      ctx.lineWidth = 1.5;
      ctx.setLineDash([5, 3]);
      ctx.beginPath();
      ctx.moveTo(sx + 0.5, 0);
      ctx.lineTo(sx + 0.5, canvasH);
      ctx.stroke();
      ctx.setLineDash([]);
      ctx.lineWidth = 1;
    }

    // Playhead
    const phX = (playheadMs / 1000) * pxPerSec;
    ctx.strokeStyle = "#f43f5e";
    ctx.lineWidth = 2;
    ctx.beginPath();
    ctx.moveTo(phX, 0);
    ctx.lineTo(phX, canvasH);
    ctx.stroke();
    ctx.fillStyle = "#f43f5e";
    ctx.beginPath();
    ctx.moveTo(phX - 7, 0);
    ctx.lineTo(phX + 7, 0);
    ctx.lineTo(phX + 7, 7);
    ctx.lineTo(phX, 14);
    ctx.lineTo(phX - 7, 7);
    ctx.closePath();
    ctx.fill();
    ctx.lineWidth = 1;
  }, [
    timeline,
    playheadMs,
    pxPerSec,
    selectedClipId,
    canvasW,
    canvasH,
    totalMs,
    peaksVersion,
    assetNames,
    annotations,
    anySolo,
    hover,
    snapGuideMs,
    tool,
  ]);

  const toCanvasCoords = (e: React.PointerEvent<HTMLCanvasElement> | React.MouseEvent<HTMLCanvasElement>) => {
    const rect = canvasRef.current!.getBoundingClientRect();
    return { x: e.clientX - rect.left, y: e.clientY - rect.top };
  };

  const hitTestAnnotation = (x: number, y: number): ReviewAnnotation | null => {
    if (y > RULER_H) return null;
    for (const ann of annotations) {
      const mx = (ann.timestamp_ms / 1000) * pxPerSec;
      if (Math.abs(x - mx) <= 8 && y >= 14) return ann;
    }
    return null;
  };

  const hitTestClip = (
    x: number,
    y: number,
  ): { track: TimelineTrack; clip: AudioClip; zone: HitZone; pointIndex?: number } | null => {
    const tIdx = Math.floor((y - RULER_H) / TRACK_H);
    const track = timeline.tracks[tIdx];
    if (!track) return null;
    const trackTop = RULER_H + tIdx * TRACK_H;
    const cy = trackTop + CLIP_PAD_Y;
    const ch = CLIP_H;

    for (let i = track.clips.length - 1; i >= 0; i--) {
      const clip = track.clips[i]!;
      const cx = (clip.start_ms / 1000) * pxPerSec;
      const cw = Math.max(14, (clip.duration_ms / 1000) * pxPerSec);
      if (x < cx - 4 || x > cx + cw + 4 || y < cy - 3 || y > cy + ch + 3) continue;

      // 1) Fade handles
      const fiW = Math.min(cw / 2, (clip.fade_in_ms / 1000) * pxPerSec);
      const foW = Math.min(cw / 2, (clip.fade_out_ms / 1000) * pxPerSec);
      if (cw >= 28) {
        if (Math.hypot(x - (cx + Math.max(6, fiW)), y - (cy + 6)) <= 10) {
          return { track, clip, zone: "fade_in" };
        }
        if (Math.hypot(x - (cx + cw - Math.max(6, foW)), y - (cy + 6)) <= 10) {
          return { track, clip, zone: "fade_out" };
        }
      }

      // 2) Trim edges
      if (Math.abs(x - cx) <= 8) return { track, clip, zone: "trim_left" };
      if (Math.abs(x - (cx + cw)) <= 8) return { track, clip, zone: "trim_right" };

      // 3) Envelope keyframes
      const sortedEnv = getSortedEnvelope(clip);
      for (const { point, origIndex } of sortedEnv) {
        const ex = cx + (point.offset_ms / Math.max(1, clip.duration_ms)) * cw;
        const ey = dbToGainY(clip.gain_db + point.gain_db, cy, ch);
        if (Math.hypot(x - ex, y - ey) <= 9) {
          return { track, clip, zone: "envelope_point", pointIndex: origIndex };
        }
      }

      // 4) Gain / envelope line
      const localMs = clamp(((x - cx) / cw) * clip.duration_ms, 0, clip.duration_ms);
      const lineY = getGainLineYAtX(clip, localMs, cy, ch);
      if (Math.abs(y - lineY) <= 6) {
        return { track, clip, zone: "gain" };
      }

      if (x >= cx && x <= cx + cw && y >= cy && y <= cy + ch) {
        return { track, clip, zone: "body" };
      }
    }
    return null;
  };

  const applyClipSplit = (track: TimelineTrack, clip: AudioClip, splitMs: number) => {
    if (splitMs <= clip.start_ms + 50 || splitMs >= clip.start_ms + clip.duration_ms - 50) return;
    const leftDur = Math.round(splitMs - clip.start_ms);
    const rightDur = clip.duration_ms - leftDur;
    const left: AudioClip = {
      ...clip,
      duration_ms: leftDur,
      fade_in_ms: Math.min(clip.fade_in_ms, Math.floor(leftDur / 2)),
      fade_out_ms: Math.min(Math.max(8, clip.fade_out_ms), Math.floor(leftDur / 2)),
      volume_envelope: clip.volume_envelope.filter((p) => p.offset_ms <= leftDur),
    };
    const right: AudioClip = {
      ...clip,
      clip_id: `clip-${Date.now().toString(36)}`,
      start_ms: Math.round(splitMs),
      duration_ms: rightDur,
      source_offset_ms: clip.source_offset_ms + leftDur,
      fade_in_ms: Math.min(Math.max(8, clip.fade_in_ms), Math.floor(rightDur / 2)),
      fade_out_ms: Math.min(clip.fade_out_ms, Math.floor(rightDur / 2)),
      volume_envelope: clip.volume_envelope
        .filter((p) => p.offset_ms >= leftDur)
        .map((p) => ({ ...p, offset_ms: p.offset_ms - leftDur })),
    };
    const next: TimelineJSON = {
      ...timeline,
      tracks: timeline.tracks.map((t) =>
        t.track_id === track.track_id
          ? {
              ...t,
              clips: t.clips
                .flatMap((c) => (c.clip_id === clip.clip_id ? [left, right] : [c]))
                .sort((a, b) => a.start_ms - b.start_ms),
            }
          : t,
      ),
    };
    onUpdateTimeline(next, true);
    onSelectClip(track.track_id, right.clip_id);
  };

  const handleDoubleClick = (e: React.MouseEvent<HTMLCanvasElement>) => {
    if (tool === "blade") return;
    const { x, y } = toCanvasCoords(e);
    if (y <= RULER_H) return;
    const hit = hitTestClip(x, y);
    if (!hit || hit.zone !== "gain") return;

    const cx = (hit.clip.start_ms / 1000) * pxPerSec;
    const cw = Math.max(14, (hit.clip.duration_ms / 1000) * pxPerSec);
    const offsetMs = Math.round(clamp(((x - cx) / cw) * hit.clip.duration_ms, 0, hit.clip.duration_ms));
    const nextPoint: VolumeEnvelopePoint = { offset_ms: offsetMs, gain_db: 0 };

    const next: TimelineJSON = {
      ...timeline,
      tracks: timeline.tracks.map((t) =>
        t.track_id === hit.track.track_id
          ? {
              ...t,
              clips: t.clips.map((c) =>
                c.clip_id === hit.clip.clip_id
                  ? { ...c, volume_envelope: [...c.volume_envelope, nextPoint].sort((a, b) => a.offset_ms - b.offset_ms) }
                  : c,
              ),
            }
          : t,
      ),
    };
    onUpdateTimeline(next, true);
    setHud({ text: `已添加包络点 ${(offsetMs / 1000).toFixed(2)}s`, x, y });
    window.setTimeout(() => setHud(null), 1200);
  };

  const handlePointerDown = (e: React.PointerEvent<HTMLCanvasElement>) => {
    const { x, y } = toCanvasCoords(e);
    const clickedMs = Math.max(0, Math.round((x / pxPerSec) * 1000));

    if (y <= RULER_H) {
      const ann = hitTestAnnotation(x, y);
      onSeek(ann ? ann.timestamp_ms : clickedMs);
      dragRef.current = { kind: "playhead" };
      e.currentTarget.setPointerCapture(e.pointerId);
      return;
    }

    const hit = hitTestClip(x, y);
    if (!hit) {
      onSelectClip(null, null);
      onSeek(clickedMs);
      return;
    }

    if (tool === "blade") {
      applyClipSplit(hit.track, hit.clip, clickedMs);
      return;
    }

    // Alt+Click removes an envelope keyframe
    if (hit.zone === "envelope_point" && e.altKey && hit.pointIndex !== undefined) {
      const rmIdx = hit.pointIndex;
      const next: TimelineJSON = {
        ...timeline,
        tracks: timeline.tracks.map((t) =>
          t.track_id === hit.track.track_id
            ? {
                ...t,
                clips: t.clips.map((c) =>
                  c.clip_id === hit.clip.clip_id
                    ? { ...c, volume_envelope: c.volume_envelope.filter((_, idx) => idx !== rmIdx) }
                    : c,
                ),
              }
            : t,
        ),
      };
      onUpdateTimeline(next, true);
      return;
    }

    onSelectClip(hit.track.track_id, hit.clip.clip_id);
    beforeDragRef.current = timeline;
    didMutateRef.current = false;

    if (hit.zone === "fade_in") {
      dragRef.current = { kind: "fade_in", trackId: hit.track.track_id, clipId: hit.clip.clip_id, startX: x, origMs: hit.clip.fade_in_ms };
      setHud({ text: `淡入 ${hit.clip.fade_in_ms} ms`, x, y });
    } else if (hit.zone === "fade_out") {
      dragRef.current = { kind: "fade_out", trackId: hit.track.track_id, clipId: hit.clip.clip_id, startX: x, origMs: hit.clip.fade_out_ms };
      setHud({ text: `淡出 ${hit.clip.fade_out_ms} ms`, x, y });
    } else if (hit.zone === "trim_left") {
      dragRef.current = {
        kind: "trim_left",
        trackId: hit.track.track_id,
        clipId: hit.clip.clip_id,
        startX: x,
        origStartMs: hit.clip.start_ms,
        origDurationMs: hit.clip.duration_ms,
        origOffsetMs: hit.clip.source_offset_ms,
      };
      setHud({ text: `起点 ${formatTimecode(hit.clip.start_ms)}`, x, y });
    } else if (hit.zone === "trim_right") {
      const peaks = peaksCache.current.get(hit.clip.media_asset_id);
      dragRef.current = {
        kind: "trim_right",
        trackId: hit.track.track_id,
        clipId: hit.clip.clip_id,
        startX: x,
        origDurationMs: hit.clip.duration_ms,
        origOffsetMs: hit.clip.source_offset_ms,
        sourceDurationMs: peaks && peaks.duration_ms > 0 ? peaks.duration_ms : null,
        isLoop: hit.track.track_type === "room_tone",
      };
      setHud({ text: `时长 ${(hit.clip.duration_ms / 1000).toFixed(2)}s`, x, y });
    } else if (hit.zone === "envelope_point" && hit.pointIndex !== undefined) {
      dragRef.current = {
        kind: "envelope_point",
        trackId: hit.track.track_id,
        clipId: hit.clip.clip_id,
        pointIndex: hit.pointIndex,
        clipGainDb: hit.clip.gain_db,
        clipStartMs: hit.clip.start_ms,
        clipDurationMs: hit.clip.duration_ms,
      };
      const pt = hit.clip.volume_envelope[hit.pointIndex];
      setHud({
        text: `包络点 ${((pt?.offset_ms ?? 0) / 1000).toFixed(2)}s · ${(pt?.gain_db ?? 0).toFixed(1)} dB`,
        x,
        y,
      });
    } else if (hit.zone === "gain") {
      dragRef.current = { kind: "gain", trackId: hit.track.track_id, clipId: hit.clip.clip_id, startY: y, origGainDb: hit.clip.gain_db };
      setHud({ text: `音量 ${hit.clip.gain_db >= 0 ? "+" : ""}${hit.clip.gain_db.toFixed(1)} dB`, x, y });
    } else {
      dragRef.current = {
        kind: "move",
        origTrackId: hit.track.track_id,
        currentTrackId: hit.track.track_id,
        clipId: hit.clip.clip_id,
        startX: x,
        origStartMs: hit.clip.start_ms,
      };
      setCursorStyle("grabbing");
      setHud({ text: `开始 ${formatTimecode(hit.clip.start_ms)}`, x, y });
    }
    e.currentTarget.setPointerCapture(e.pointerId);
  };

  const handlePointerMove = (e: React.PointerEvent<HTMLCanvasElement>) => {
    const { x, y } = toCanvasCoords(e);
    const drag = dragRef.current;

    if (!drag) {
      if (tool === "blade") {
        setCursorStyle("crosshair");
        const hit = y > RULER_H ? hitTestClip(x, y) : null;
        setHover({ trackId: hit?.track.track_id ?? null, clipId: hit?.clip.clip_id ?? null, zone: hit?.zone ?? null, x, y, annotation: null });
        return;
      }
      if (y <= RULER_H) {
        const ann = hitTestAnnotation(x, y);
        setCursorStyle(ann ? "pointer" : "col-resize");
        setHover((prev) => {
          if (
            prev &&
            prev.clipId === null &&
            prev.annotation?.annotation_id === ann?.annotation_id
          ) {
            return prev;
          }
          return { trackId: null, clipId: null, zone: null, x, y, annotation: ann };
        });
        return;
      }
      const hit = hitTestClip(x, y);
      if (!hit) {
        setCursorStyle("default");
        setHover((prev) => (prev === null ? prev : null));
        return;
      }
      if (hit.zone === "fade_in" || hit.zone === "fade_out" || hit.zone === "trim_left" || hit.zone === "trim_right") {
        setCursorStyle("ew-resize");
      } else if (hit.zone === "gain") {
        setCursorStyle("ns-resize");
      } else if (hit.zone === "envelope_point") {
        setCursorStyle("move");
      } else {
        setCursorStyle("grab");
      }
      setHover((prev) => {
        if (
          prev &&
          prev.trackId === hit.track.track_id &&
          prev.clipId === hit.clip.clip_id &&
          prev.zone === hit.zone &&
          prev.pointIndex === hit.pointIndex &&
          !prev.annotation
        ) {
          return prev;
        }
        return {
          trackId: hit.track.track_id,
          clipId: hit.clip.clip_id,
          zone: hit.zone,
          pointIndex: hit.pointIndex,
          x,
          y,
          annotation: null,
        };
      });
      return;
    }

    if (drag.kind === "playhead") {
      onSeek(Math.max(0, Math.round((x / pxPerSec) * 1000)));
      return;
    }

    didMutateRef.current = true;

    if (drag.kind === "move") {
      const rawStartMs = Math.max(0, drag.origStartMs + Math.round(((x - drag.startX) / pxPerSec) * 1000));
      const snapped = e.altKey ? { ms: rawStartMs, snappedTo: null } : computeSnap(rawStartMs, drag.clipId);
      setSnapGuideMs(snapped.snappedTo);

      const hoveredTrackIdx = clamp(Math.floor((y - RULER_H) / TRACK_H), 0, timeline.tracks.length - 1);
      const targetTrack = timeline.tracks[hoveredTrackIdx]!;
      const prevTrackId = drag.currentTrackId;
      drag.currentTrackId = targetTrack.track_id;

      let movingClip: AudioClip | null = null;
      for (const tr of timeline.tracks) {
        const found = tr.clips.find((c) => c.clip_id === drag.clipId);
        if (found) {
          movingClip = { ...found, start_ms: snapped.ms };
          break;
        }
      }
      if (!movingClip) return;

      const nextTracks = timeline.tracks.map((track) => {
        if (prevTrackId !== targetTrack.track_id && track.track_id === prevTrackId) {
          return { ...track, clips: track.clips.filter((c) => c.clip_id !== drag.clipId) };
        }
        if (track.track_id === targetTrack.track_id) {
          const without = track.clips.filter((c) => c.clip_id !== drag.clipId);
          const inserted = [...without, movingClip!];
          if (timeline.is_magnetic && track.track_type === "dialogue_main") {
            return { ...track, clips: resolveMagneticPush(inserted, drag.clipId, 0) };
          }
          return { ...track, clips: inserted.sort((a, b) => a.start_ms - b.start_ms) };
        }
        return track;
      });

      onSelectClip(targetTrack.track_id, drag.clipId);
      onUpdateTimeline({ ...timeline, tracks: nextTracks }, false);
      setHud({
        text: `开始 ${formatTimecode(snapped.ms)}${snapped.snappedTo !== null ? " · 已吸附" : ""}${prevTrackId !== targetTrack.track_id ? ` · ${targetTrack.name}` : ""}`,
        x,
        y,
      });
      return;
    }

    if (drag.kind === "trim_left") {
      const origEndMs = drag.origStartMs + drag.origDurationMs;
      const rawNewStart = drag.origStartMs + Math.round(((x - drag.startX) / pxPerSec) * 1000);
      const snapped = e.altKey ? { ms: rawNewStart, snappedTo: null } : computeSnap(rawNewStart, drag.clipId);
      const minStartByOffset = drag.origStartMs - drag.origOffsetMs;
      const maxStart = origEndMs - MIN_CLIP_MS;
      const newStart = Math.round(clamp(snapped.ms, Math.max(0, minStartByOffset), maxStart));
      const delta = newStart - drag.origStartMs;
      const newDuration = origEndMs - newStart;
      const newOffset = Math.max(0, drag.origOffsetMs + delta);
      setSnapGuideMs(snapped.snappedTo);

      const nextTracks = timeline.tracks.map((track) => {
        if (track.track_id !== drag.trackId) return track;
        return {
          ...track,
          clips: track.clips.map((c) => {
            if (c.clip_id !== drag.clipId) return c;
            const half = Math.floor(newDuration / 2);
            return {
              ...c,
              start_ms: newStart,
              duration_ms: newDuration,
              source_offset_ms: newOffset,
              fade_in_ms: Math.min(c.fade_in_ms, half),
              fade_out_ms: Math.min(c.fade_out_ms, half),
            };
          }),
        };
      });
      onUpdateTimeline({ ...timeline, tracks: nextTracks }, false);
      setHud({ text: `裁剪 ${(newDuration / 1000).toFixed(2)}s · 偏移 ${(newOffset / 1000).toFixed(2)}s`, x, y });
      return;
    }

    if (drag.kind === "trim_right") {
      const maxBySource =
        !drag.isLoop && drag.sourceDurationMs !== null
          ? Math.max(MIN_CLIP_MS, drag.sourceDurationMs - drag.origOffsetMs)
          : Infinity;
      const rawDur = drag.origDurationMs + Math.round(((x - drag.startX) / pxPerSec) * 1000);

      let newStartMsForSnap = 0;
      for (const t of timeline.tracks) {
        if (t.track_id === drag.trackId) {
          const found = t.clips.find((c) => c.clip_id === drag.clipId);
          if (found) newStartMsForSnap = found.start_ms;
        }
      }
      const snappedEnd = e.altKey
        ? { ms: newStartMsForSnap + rawDur, snappedTo: null }
        : computeSnap(newStartMsForSnap + rawDur, drag.clipId);
      setSnapGuideMs(snappedEnd.snappedTo);
      const newDuration = Math.round(clamp(snappedEnd.ms - newStartMsForSnap, MIN_CLIP_MS, maxBySource));

      const nextTracks = timeline.tracks.map((track) => {
        if (track.track_id !== drag.trackId) return track;
        return {
          ...track,
          clips: track.clips.map((c) => {
            if (c.clip_id !== drag.clipId) return c;
            const half = Math.floor(newDuration / 2);
            return {
              ...c,
              duration_ms: newDuration,
              fade_in_ms: Math.min(c.fade_in_ms, half),
              fade_out_ms: Math.min(c.fade_out_ms, half),
              volume_envelope: c.volume_envelope.filter((p) => p.offset_ms <= newDuration),
            };
          }),
        };
      });
      onUpdateTimeline({ ...timeline, tracks: nextTracks }, false);
      setHud({ text: `裁剪时长 ${(newDuration / 1000).toFixed(2)}s${snappedEnd.snappedTo !== null ? " · 已吸附" : ""}`, x, y });
      return;
    }

    if (drag.kind === "fade_in") {
      let nextVal = 0;
      const nextTracks = timeline.tracks.map((track) => {
        if (track.track_id !== drag.trackId) return track;
        return {
          ...track,
          clips: track.clips.map((c) => {
            if (c.clip_id !== drag.clipId) return c;
            const deltaMs = Math.round(((x - drag.startX) / pxPerSec) * 1000);
            nextVal = Math.round(clamp(drag.origMs + deltaMs, 0, Math.floor(c.duration_ms / 2)));
            return { ...c, fade_in_ms: nextVal };
          }),
        };
      });
      onUpdateTimeline({ ...timeline, tracks: nextTracks }, false);
      setHud({ text: `淡入 ${nextVal} ms`, x, y });
      return;
    }

    if (drag.kind === "fade_out") {
      let nextVal = 0;
      const nextTracks = timeline.tracks.map((track) => {
        if (track.track_id !== drag.trackId) return track;
        return {
          ...track,
          clips: track.clips.map((c) => {
            if (c.clip_id !== drag.clipId) return c;
            const deltaMs = Math.round(((drag.startX - x) / pxPerSec) * 1000);
            nextVal = Math.round(clamp(drag.origMs + deltaMs, 0, Math.floor(c.duration_ms / 2)));
            return { ...c, fade_out_ms: nextVal };
          }),
        };
      });
      onUpdateTimeline({ ...timeline, tracks: nextTracks }, false);
      setHud({ text: `淡出 ${nextVal} ms`, x, y });
      return;
    }

    if (drag.kind === "envelope_point") {
      const tIdx = Math.max(0, timeline.tracks.findIndex((t) => t.track_id === drag.trackId));
      const cy = RULER_H + tIdx * TRACK_H + CLIP_PAD_Y;
      const offsetMs = Math.round(clamp((x / pxPerSec) * 1000 - drag.clipStartMs, 0, drag.clipDurationMs));
      const absDb = gainYToDb(y, cy, CLIP_H);
      let relDb = Math.round(clamp(absDb - drag.clipGainDb, -24, 18) * 10) / 10;
      if (!e.altKey && Math.abs(relDb) <= 0.4) relDb = 0;

      const nextTracks = timeline.tracks.map((track) => {
        if (track.track_id !== drag.trackId) return track;
        return {
          ...track,
          clips: track.clips.map((c) => {
            if (c.clip_id !== drag.clipId) return c;
            return {
              ...c,
              volume_envelope: c.volume_envelope.map((p, idx) =>
                idx === drag.pointIndex ? { offset_ms: offsetMs, gain_db: relDb } : p,
              ),
            };
          }),
        };
      });
      onUpdateTimeline({ ...timeline, tracks: nextTracks }, false);
      setHud({ text: `包络点 ${(offsetMs / 1000).toFixed(2)}s · ${relDb >= 0 ? "+" : ""}${relDb.toFixed(1)} dB`, x, y });
      return;
    }

    // Clip gain drag
    const deltaDb = ((drag.startY - y) / (CLIP_H - 12)) * DB_RANGE;
    let nextDb = Math.round(clamp(drag.origGainDb + deltaDb, MIN_DB, MAX_DB) * 10) / 10;
    if (!e.altKey && Math.abs(nextDb) <= 0.4) nextDb = 0;

    const nextTracks = timeline.tracks.map((track) => {
      if (track.track_id !== drag.trackId) return track;
      return {
        ...track,
        clips: track.clips.map((c) => (c.clip_id === drag.clipId ? { ...c, gain_db: nextDb } : c)),
      };
    });
    onUpdateTimeline({ ...timeline, tracks: nextTracks }, false);
    setHud({ text: `音量 ${nextDb >= 0 ? "+" : ""}${nextDb.toFixed(1)} dB`, x, y });
  };

  const handlePointerUp = () => {
    if (dragRef.current && dragRef.current.kind !== "playhead" && didMutateRef.current && beforeDragRef.current) {
      onCommitHistory(beforeDragRef.current);
    }
    dragRef.current = null;
    beforeDragRef.current = null;
    didMutateRef.current = false;
    setSnapGuideMs(null);
    setHud(null);
    setCursorStyle(tool === "blade" ? "crosshair" : "default");
  };

  const updateTrack = (trackId: string, patch: Partial<TimelineTrack>) => {
    onUpdateTimeline(
      {
        ...timeline,
        tracks: timeline.tracks.map((t) => (t.track_id === trackId ? { ...t, ...patch } : t)),
      },
      true,
    );
  };

  const toggleDucking = (track: TimelineTrack) => {
    const cur = track.auto_ducking ?? {
      enabled: true,
      trigger_track_ids: ["trk-main", "trk-overlap"],
      lookahead_ms: 120,
      duck_db: -12,
      attack_ms: 80,
      release_ms: 350,
    };
    updateTrack(track.track_id, {
      auto_ducking: { ...cur, enabled: !cur.enabled },
    });
  };

  return (
    <div className="flex overflow-hidden rounded-xl border border-studio-border bg-[#090e17]">
      {/* Sticky Interactive Track Headers */}
      <div className="w-[196px] shrink-0 border-r border-studio-border bg-[#0d1421]">
        <div
          style={{ height: RULER_H }}
          className="flex items-center justify-between border-b border-studio-border bg-[#0f172a] px-2.5"
        >
          <span className="font-mono text-[11px] font-semibold text-studio-accent">
            {formatTimecode(playheadMs)}
          </span>
          <span
            className={`rounded px-1.5 py-0.5 text-[9px] font-medium ${
              timeline.is_magnetic
                ? "bg-emerald-500/20 text-emerald-300"
                : "bg-slate-700/60 text-slate-400"
            }`}
          >
            {timeline.is_magnetic ? "磁吸" : "自由"}
          </span>
        </div>

        {timeline.tracks.map((track) => {
          const accent = TRACK_COLORS[track.track_type] ?? "#38bdf8";
          const isAudible = anySolo ? track.solo : !track.muted;
          const defaultGain = DEFAULT_TRACK_GAIN[track.track_type] ?? 0;

          return (
            <div
              key={track.track_id}
              style={{ height: TRACK_H }}
              className={`relative flex flex-col justify-between border-b border-[#1e293b] px-3 py-2 transition ${
                isAudible ? "bg-[#0e1624]" : "bg-[#0a1019] opacity-65"
              }`}
            >
              <span
                className="absolute bottom-1.5 left-0 top-1.5 w-1 rounded-r"
                style={{ backgroundColor: isAudible ? accent : "#475569" }}
              />
              <div className="flex items-center justify-between gap-1 pl-1">
                <div className="flex min-w-0 items-center gap-1.5">
                  <span className="truncate text-xs font-medium text-slate-100">
                    {track.name}
                  </span>
                  <span className="rounded bg-studio-bg px-1 py-0 text-[9px] font-mono text-slate-400">
                    {track.clips.length}
                  </span>
                </div>
                <div className="flex shrink-0 items-center gap-1">
                  {track.track_type === "bgm" && (
                    <button
                      type="button"
                      onClick={() => toggleDucking(track)}
                      title="Lookahead 自动闪避开关"
                      className={`rounded px-1 py-0.5 text-[9px] font-semibold transition ${
                        track.auto_ducking?.enabled
                          ? "bg-emerald-500/25 text-emerald-300 ring-1 ring-emerald-500/40"
                          : "bg-studio-surface text-slate-500 hover:text-slate-300"
                      }`}
                    >
                      DUCK
                    </button>
                  )}
                  <button
                    type="button"
                    onClick={() => updateTrack(track.track_id, { muted: !track.muted })}
                    title="静音轨道"
                    className={`h-5 w-5 rounded text-[10px] font-semibold transition ${
                      track.muted
                        ? "bg-rose-500/30 text-rose-200 ring-1 ring-rose-400/50"
                        : "bg-studio-surface text-slate-400 hover:text-slate-200"
                    }`}
                  >
                    M
                  </button>
                  <button
                    type="button"
                    onClick={() => updateTrack(track.track_id, { solo: !track.solo })}
                    title="独奏轨道"
                    className={`h-5 w-5 rounded text-[10px] font-semibold transition ${
                      track.solo
                        ? "bg-amber-500/30 text-amber-200 ring-1 ring-amber-400/50"
                        : "bg-studio-surface text-slate-400 hover:text-slate-200"
                    }`}
                  >
                    S
                  </button>
                </div>
              </div>

              <div className="flex items-center gap-2 pl-1">
                <input
                  type="range"
                  min={-30}
                  max={6}
                  step={0.5}
                  value={track.gain_db}
                  onPointerDown={() => {
                    beforeTrackGainRef.current = timeline;
                  }}
                  onPointerUp={() => {
                    if (beforeTrackGainRef.current) {
                      onCommitHistory(beforeTrackGainRef.current);
                      beforeTrackGainRef.current = null;
                    }
                  }}
                  onDoubleClick={() => updateTrack(track.track_id, { gain_db: defaultGain })}
                  onChange={(e) => {
                    onUpdateTimeline(
                      {
                        ...timeline,
                        tracks: timeline.tracks.map((t) =>
                          t.track_id === track.track_id
                            ? { ...t, gain_db: Number(e.target.value) }
                            : t,
                        ),
                      },
                      false,
                    );
                  }}
                  title="轨道增益（双击恢复默认）"
                  className="h-1 flex-1 cursor-pointer accent-sky-400"
                />
                <span className="w-11 text-right font-mono text-[10px] text-slate-300">
                  {track.gain_db >= 0 ? "+" : ""}
                  {track.gain_db.toFixed(1)}dB
                </span>
              </div>
            </div>
          );
        })}
        <div className="h-[10px]" />
      </div>

      {/* Scrollable Pure-Lane Canvas Viewport */}
      <div ref={scrollRef} className="relative min-w-0 flex-1 overflow-x-auto bg-[#090e17]">
        <canvas
          ref={canvasRef}
          style={{ width: canvasW, height: canvasH, cursor: cursorStyle }}
          className="block touch-none select-none"
          onPointerDown={handlePointerDown}
          onPointerMove={handlePointerMove}
          onPointerUp={handlePointerUp}
          onPointerLeave={() => {
            if (!dragRef.current) setHover(null);
          }}
          onDoubleClick={handleDoubleClick}
        />

        {/* Floating Drag HUD Tooltip */}
        {hud && (
          <div
            style={{
              left: Math.min(Math.max(8, canvasW - 150), Math.max(8, hud.x - 40)),
              top: Math.max(4, hud.y - 34),
            }}
            className="pointer-events-none absolute z-20 whitespace-nowrap rounded-md border border-sky-400/50 bg-slate-950/92 px-2 py-1 font-mono text-[10px] font-medium text-sky-200 shadow-lg"
          >
            {hud.text}
          </div>
        )}

        {/* Ruler Annotation Hover Tooltip */}
        {!hud && hover?.annotation && (
          <div
            style={{
              left: Math.max(8, hover.x - 20),
              top: RULER_H + 4,
            }}
            className="pointer-events-none absolute z-20 max-w-60 rounded-md border border-yellow-400/50 bg-yellow-950/95 px-2.5 py-1.5 text-[11px] text-yellow-100 shadow-lg"
          >
            <div className="font-mono text-[9px] text-yellow-300">
              {hover.annotation.reviewer_name ?? "审片备注"} ·{" "}
              {formatTimecode(hover.annotation.timestamp_ms)}
            </div>
            <div className="mt-0.5 line-clamp-2">{hover.annotation.comment}</div>
          </div>
        )}
      </div>
    </div>
  );
}
