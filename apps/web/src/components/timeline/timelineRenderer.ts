import type { PeaksData, ReviewAnnotation, TimelineJSON } from "@voxstudio/contracts";

import {
  buildLookaheadDuckingCurve,
  computeSameTrackOverlaps,
  evaluateClipLinearGain,
} from "@/lib/audio-engine/envelope";
import { stripPromptDirective } from "@/lib/audio-engine/clipEditorUtils";

import {
  RULER_H,
  TRACK_COLORS,
  cleanDisplayName,
  dbToGainY,
  getSortedEnvelope,
  getSortedPanEnvelope,
  getTrackLayout,
  panToY,
  type EnvelopeMode,
  type HitZone,
  type LongGapInterval,
  type TimelineTool,
} from "./timelineGeometry";

export interface TimelineRenderHover {
  trackId: string | null;
  clipId: string | null;
  zone: HitZone | null;
  pointIndex?: number;
  x: number;
  y: number;
}

export interface TimelineRenderState {
  timeline: TimelineJSON;
  playheadMs: number;
  pxPerSec: number;
  totalMs: number;
  canvasW: number;
  canvasH: number;
  selectedClipId: string | null;
  selectedClipIds: readonly string[];
  anySolo: boolean;
  tool: TimelineTool;
  envelopeMode: EnvelopeMode;
  loopRegion: { startMs: number | null; endMs: number | null; enabled: boolean };
  stripSilenceGaps: readonly LongGapInterval[];
  assetNames: Record<string, string>;
  lineTextMap: Record<string, string>;
  characterNameMap: Record<string, string>;
  takeBadgeMap: Record<string, string>;
  annotations: ReviewAnnotation[];
  peaksCache: Map<string, PeaksData>;
  hover: TimelineRenderHover | null;
  activeDragKind: string | null;
  activeDragClipId: string | null;
  activeMoveTargetTrackId: string | null;
  snapGuideMs: number | null;
  marqueeBox: { x1: number; y1: number; x2: number; y2: number } | null;
  dropPreview: { trackId: string; startMs: number; durationMs: number; label: string } | null;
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

function hexToRgba(hex: string, alpha: number): string {
  const h = hex.replace("#", "");
  const r = parseInt(h.slice(0, 2), 16) || 14;
  const g = parseInt(h.slice(2, 4), 16) || 165;
  const b = parseInt(h.slice(4, 6), 16) || 233;
  return `rgba(${r}, ${g}, ${b}, ${alpha})`;
}

export function drawTimelineCanvas(
  ctx: CanvasRenderingContext2D,
  state: TimelineRenderState,
): void {
  const {
    timeline,
    playheadMs,
    pxPerSec,
    totalMs,
    canvasW,
    canvasH,
    selectedClipId,
    selectedClipIds,
    anySolo,
    tool,
    envelopeMode,
    loopRegion,
    stripSilenceGaps,
    assetNames,
    lineTextMap,
    characterNameMap,
    takeBadgeMap,
    annotations,
    peaksCache,
    hover,
    activeDragKind,
    activeDragClipId,
    activeMoveTargetTrackId,
    snapGuideMs,
    marqueeBox,
    dropPreview,
  } = state;

  const selectedSet = new Set(selectedClipIds);
  if (selectedClipId) selectedSet.add(selectedClipId);
  const layoutList = getTrackLayout(timeline.tracks);
  const clipGeometryMap = new Map<string, { cx: number; cy: number; cw: number; ch: number }>();

  // Broadcast dark slate DAW backdrop
  ctx.fillStyle = "#0b0f17";
  ctx.fillRect(0, 0, canvasW, canvasH);

  // Ruler bar
  ctx.fillStyle = "#0f1520";
  ctx.fillRect(0, 0, canvasW, RULER_H);
  ctx.strokeStyle = "#1e293b";
  ctx.beginPath();
  ctx.moveTo(0, RULER_H - 0.5);
  ctx.lineTo(canvasW, RULER_H - 0.5);
  ctx.stroke();

  // I/O loop region band
  if (loopRegion.startMs !== null && loopRegion.endMs !== null && loopRegion.endMs > loopRegion.startMs) {
    const lx1 = (loopRegion.startMs / 1000) * pxPerSec;
    const lx2 = (loopRegion.endMs / 1000) * pxPerSec;
    ctx.fillStyle = loopRegion.enabled ? "rgba(56, 189, 248, 0.10)" : "rgba(161, 161, 170, 0.06)";
    ctx.fillRect(lx1, RULER_H, lx2 - lx1, canvasH - RULER_H);
    ctx.fillStyle = loopRegion.enabled ? "rgba(56, 189, 248, 0.55)" : "rgba(161, 161, 170, 0.30)";
    ctx.fillRect(lx1, 0, lx2 - lx1, 4);
    ctx.strokeStyle = loopRegion.enabled ? "rgba(56, 189, 248, 0.6)" : "rgba(161, 161, 170, 0.35)";
    ctx.setLineDash([4, 3]);
    ctx.beginPath();
    ctx.moveTo(lx1, 0);
    ctx.lineTo(lx1, canvasH);
    ctx.moveTo(lx2, 0);
    ctx.lineTo(lx2, canvasH);
    ctx.stroke();
    ctx.setLineDash([]);
  }

  // Ruler grid & ticks
  const secCount = Math.ceil(totalMs / 1000);
  const subDiv = pxPerSec >= 160 ? 5 : pxPerSec >= 75 ? 2 : 1;
  const labelEvery = pxPerSec < 50 ? 2 : 1;
  ctx.font = "10px ui-monospace, SFMono-Regular, Menlo, monospace";

  for (let s = 0; s <= secCount; s++) {
    const x = s * pxPerSec;
    ctx.strokeStyle = "#1c1f26";
    ctx.beginPath();
    ctx.moveTo(x + 0.5, RULER_H);
    ctx.lineTo(x + 0.5, canvasH);
    ctx.stroke();

    ctx.strokeStyle = "#3f4451";
    ctx.beginPath();
    ctx.moveTo(x + 0.5, RULER_H - 9);
    ctx.lineTo(x + 0.5, RULER_H);
    ctx.stroke();

    if (s % labelEvery === 0) {
      ctx.fillStyle = "#8a909e";
      const mm = Math.floor(s / 60);
      const ss = s % 60;
      ctx.fillText(
        mm > 0 ? `${mm}:${String(ss).padStart(2, "0")}` : `0:${String(ss).padStart(2, "0")}`,
        s === 0 ? x + 9 : x + 4,
        15,
      );
    }

    if (subDiv > 1 && s < secCount) {
      for (let k = 1; k < subDiv; k++) {
        const sx = x + (k / subDiv) * pxPerSec;
        ctx.strokeStyle = "#2b2f3a";
        ctx.beginPath();
        ctx.moveTo(sx + 0.5, RULER_H - 4);
        ctx.lineTo(sx + 0.5, RULER_H);
        ctx.stroke();
      }
    }
  }

  // Track lanes
  timeline.tracks.forEach((track, tIdx) => {
    const layout = layoutList[tIdx]!;
    const y = layout.y;
    const trH = layout.height;
    const accent = TRACK_COLORS[track.track_type] ?? "#0ea5e9";
    const isAudible = anySolo ? track.solo : !track.muted;

    ctx.fillStyle = tIdx % 2 === 0 ? "#101724" : "#0c111b";
    ctx.fillRect(0, y, canvasW, trH);

    ctx.strokeStyle = "#1e293b";
    ctx.beginPath();
    ctx.moveTo(0, y + trH - 0.5);
    ctx.lineTo(canvasW, y + trH - 0.5);
    ctx.stroke();

    if (
      (activeDragKind === "move" && activeMoveTargetTrackId === track.track_id) ||
      dropPreview?.trackId === track.track_id
    ) {
      ctx.fillStyle = hexToRgba(accent, 0.08);
      ctx.fillRect(0, y, canvasW, trH);
    }

    // Highlight Strip Silence long gaps
    if (track.track_type === "dialogue_main" && stripSilenceGaps.length > 0) {
      for (const gap of stripSilenceGaps) {
        const gx1 = (gap.startMs / 1000) * pxPerSec;
        const gx2 = (gap.endMs / 1000) * pxPerSec;
        ctx.fillStyle = "rgba(245, 158, 11, 0.14)";
        ctx.fillRect(gx1, y + 2, gx2 - gx1, trH - 4);
        ctx.strokeStyle = "rgba(245, 158, 11, 0.55)";
        ctx.setLineDash([3, 3]);
        ctx.strokeRect(gx1 + 0.5, y + 2.5, Math.max(1, gx2 - gx1 - 1), trH - 5);
        ctx.setLineDash([]);
        if (gx2 - gx1 > 40 && !layout.collapsed) {
          ctx.fillStyle = "#fcd34d";
          ctx.font = "9px ui-monospace, SFMono-Regular, Menlo, monospace";
          ctx.fillText(`气口 ${gap.gapMs}ms`, gx1 + 4, y + 13);
        }
      }
    }

    // Clips (BandLab / Soundtrap refined visual style)
    track.clips.forEach((clip) => {
      const cx = (clip.start_ms / 1000) * pxPerSec;
      const cw = Math.max(16, (clip.duration_ms / 1000) * pxPerSec);
      const cy = y + layout.clipPadY;
      const ch = layout.clipH;
      const headerH = layout.collapsed ? 0 : Math.min(18, ch * 0.32);
      const waveTop = cy + headerH;
      const waveH = ch - headerH;
      const midY = waveTop + waveH / 2;

      const isSel = selectedSet.has(clip.clip_id);
      const isClipHovered = hover?.clipId === clip.clip_id;
      const effectiveColor = isAudible ? accent : "#52525b";
      clipGeometryMap.set(clip.clip_id, { cx, cy, cw, ch });

      ctx.save();
      // Clip body base
      roundedRectPath(ctx, cx, cy, cw, ch, 6);
      ctx.fillStyle = isAudible ? hexToRgba(accent, 0.16) : "rgba(63, 63, 70, 0.2)";
      ctx.fill();

      ctx.save();
      roundedRectPath(ctx, cx + 0.5, cy + 0.5, Math.max(1, cw - 1), ch - 1, 5.5);
      ctx.clip();

      // Top colored header strip (crisp 3-color broadcast hierarchy)
      if (!layout.collapsed) {
        ctx.fillStyle = isAudible
          ? hexToRgba(accent, isSel ? 0.78 : 0.42)
          : "rgba(82, 82, 91, 0.35)";
        ctx.fillRect(cx, cy, cw, headerH);
      }

      // Subtle center zero line inside waveform zone
      ctx.strokeStyle = hexToRgba(effectiveColor, 0.2);
      ctx.beginPath();
      ctx.moveTo(cx, midY + 0.5);
      ctx.lineTo(cx + cw, midY + 0.5);
      ctx.stroke();

      // Smooth centered symmetric anti-aliased waveform polygon
      const peaks = peaksCache.get(clip.media_asset_id);
      const isLoop = track.track_type === "room_tone";
      if (peaks && peaks.max_peaks.length > 0) {
        const srcDurMs = Math.max(1, peaks.duration_ms || clip.duration_ms);
        const nBins = peaks.max_peaks.length;
        const stepPx = Math.max(2, Math.floor(cw / 260));
        const halfH = waveH * 0.45;
        const ghostHalfH = waveH * 0.35;
        const clipRate = clip.playback_rate ?? 1.0;

        const pts: Array<{ x: number; gTop: number; gBot: number; top: number; bot: number; clip: boolean }> = [];
        for (let px = 0; px <= cw; px += stepPx) {
          const localMs = (px / cw) * clip.duration_ms * clipRate;
          const localMsNext = ((px + stepPx) / cw) * clip.duration_ms * clipRate;
          let rawStartMs = clip.source_offset_ms + localMs;
          let rawEndMs = clip.source_offset_ms + localMsNext;
          if (isLoop) {
            rawStartMs %= srcDurMs;
            rawEndMs = rawStartMs + Math.max(1, localMsNext - localMs);
          } else if (rawStartMs >= srcDurMs) {
            break;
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
          const effGain = evaluateClipLinearGain(clip, (px / cw) * clip.duration_ms, track.gain_db);
          const sMax = maxV * effGain;
          const sMin = minV * effGain;
          pts.push({
            x: cx + px,
            gTop: Math.min(1, maxV) * ghostHalfH,
            gBot: Math.min(1, minV) * ghostHalfH,
            top: Math.max(0.5, Math.min(1, sMax) * halfH),
            bot: Math.max(0.5, Math.min(1, sMin) * halfH),
            clip: isAudible && (sMax > 1.0 || sMin > 1.0),
          });
        }

        if (pts.length >= 2) {
          // Subtle ghost un-gained silhouette
          if (!layout.collapsed) {
            ctx.fillStyle = hexToRgba(effectiveColor, 0.14);
            ctx.beginPath();
            ctx.moveTo(pts[0]!.x, midY - pts[0]!.gTop);
            for (let i = 1; i < pts.length; i++) ctx.lineTo(pts[i]!.x, midY - pts[i]!.gTop);
            for (let i = pts.length - 1; i >= 0; i--) ctx.lineTo(pts[i]!.x, midY + pts[i]!.gBot);
            ctx.closePath();
            ctx.fill();
          }

          // Smooth filled symmetric waveform with vertical gradient
          const grad = ctx.createLinearGradient(0, waveTop, 0, waveTop + waveH);
          if (isAudible) {
            grad.addColorStop(0, hexToRgba(accent, 0.92));
            grad.addColorStop(0.5, hexToRgba(accent, 0.65));
            grad.addColorStop(1, hexToRgba(accent, 0.92));
          } else {
            grad.addColorStop(0, "rgba(113,113,122,0.45)");
            grad.addColorStop(1, "rgba(113,113,122,0.45)");
          }
          ctx.fillStyle = grad;
          ctx.beginPath();
          ctx.moveTo(pts[0]!.x, midY - pts[0]!.top);
          for (let i = 1; i < pts.length; i++) ctx.lineTo(pts[i]!.x, midY - pts[i]!.top);
          for (let i = pts.length - 1; i >= 0; i--) ctx.lineTo(pts[i]!.x, midY + pts[i]!.bot);
          ctx.closePath();
          ctx.fill();

          // Red/amber clip peaks only where signal exceeds 0 dBFS
          if (!layout.collapsed) {
            ctx.fillStyle = "#f43f5e";
            for (const p of pts) {
              if (p.clip) {
                ctx.fillRect(p.x - 1, waveTop + 1, 2.5, 2.5);
                ctx.fillRect(p.x - 1, waveTop + waveH - 3.5, 2.5, 2.5);
              }
            }
          }
        }
      }

      if (!layout.collapsed) {
        // Raised-cosine fade wedges
        const fiW = Math.min(cw / 2, (clip.fade_in_ms / 1000) * pxPerSec);
        const foW = Math.min(cw / 2, (clip.fade_out_ms / 1000) * pxPerSec);
        const steps = 14;
        if (fiW > 1) {
          ctx.fillStyle = "rgba(8, 9, 12, 0.55)";
          ctx.beginPath();
          ctx.moveTo(cx, cy);
          ctx.lineTo(cx + fiW, cy);
          for (let i = steps; i >= 0; i--) {
            const t = i / steps;
            ctx.lineTo(cx + t * fiW, cy + ch * (1 - 0.5 * (1 - Math.cos(Math.PI * t))));
          }
          ctx.closePath();
          ctx.fill();
          ctx.strokeStyle = "rgba(255, 255, 255, 0.78)";
          ctx.lineWidth = 1.2;
          ctx.beginPath();
          for (let i = 0; i <= steps; i++) {
            const t = i / steps;
            const pxX = cx + t * fiW;
            const pxY = cy + ch * (1 - 0.5 * (1 - Math.cos(Math.PI * t)));
            if (i === 0) ctx.moveTo(pxX, pxY);
            else ctx.lineTo(pxX, pxY);
          }
          ctx.stroke();
        }
        if (foW > 1) {
          ctx.fillStyle = "rgba(8, 9, 12, 0.55)";
          ctx.beginPath();
          ctx.moveTo(cx + cw, cy);
          ctx.lineTo(cx + cw - foW, cy);
          for (let i = 0; i <= steps; i++) {
            const t = i / steps;
            ctx.lineTo(cx + cw - foW + t * foW, cy + ch * (1 - 0.5 * (1 + Math.cos(Math.PI * t))));
          }
          ctx.closePath();
          ctx.fill();
          ctx.strokeStyle = "rgba(255, 255, 255, 0.78)";
          ctx.lineWidth = 1.2;
          ctx.beginPath();
          for (let i = 0; i <= steps; i++) {
            const t = i / steps;
            const pxX = cx + cw - foW + t * foW;
            const pxY = cy + ch * (1 - 0.5 * (1 + Math.cos(Math.PI * t)));
            if (i === 0) ctx.moveTo(pxX, pxY);
            else ctx.lineTo(pxX, pxY);
          }
          ctx.stroke();
        }
        ctx.lineWidth = 1;

        // Envelope line (volume dB or stereo pan L/C/R)
        if (envelopeMode === "pan") {
          const centerY = panToY(0, cy, ch);
          ctx.strokeStyle = "rgba(34, 211, 238, 0.28)";
          ctx.setLineDash([2, 3]);
          ctx.beginPath();
          ctx.moveTo(cx, centerY + 0.5);
          ctx.lineTo(cx + cw, centerY + 0.5);
          ctx.stroke();
          ctx.setLineDash([]);

          const basePan = clip.pan ?? 0;
          const sortedPan = getSortedPanEnvelope(clip);
          ctx.strokeStyle = "#22d3ee";
          ctx.lineWidth = 1.7;
          ctx.beginPath();
          if (sortedPan.length === 0) {
            const py = panToY(basePan, cy, ch);
            ctx.moveTo(cx, py);
            ctx.lineTo(cx + cw, py);
          } else {
            ctx.moveTo(cx, panToY(Math.max(-1, Math.min(1, basePan + sortedPan[0]!.point.pan)), cy, ch));
            for (const { point } of sortedPan) {
              ctx.lineTo(
                cx + (point.offset_ms / Math.max(1, clip.duration_ms)) * cw,
                panToY(Math.max(-1, Math.min(1, basePan + point.pan)), cy, ch),
              );
            }
            ctx.lineTo(cx + cw, panToY(Math.max(-1, Math.min(1, basePan + sortedPan[sortedPan.length - 1]!.point.pan)), cy, ch));
          }
          ctx.stroke();
          for (const { point, origIndex } of sortedPan) {
            const ex = cx + (point.offset_ms / Math.max(1, clip.duration_ms)) * cw;
            const ey = panToY(Math.max(-1, Math.min(1, basePan + point.pan)), cy, ch);
            const ptHot = hover?.clipId === clip.clip_id && hover.zone === "pan_point" && hover.pointIndex === origIndex;
            ctx.fillStyle = "#22d3ee";
            ctx.strokeStyle = ptHot ? "#ffffff" : "#0e0f12";
            ctx.beginPath();
            ctx.arc(ex, ey, ptHot ? 5.2 : 3.8, 0, Math.PI * 2);
            ctx.fill();
            ctx.stroke();
          }
          ctx.lineWidth = 1;
        } else {
          const sortedEnv = getSortedEnvelope(clip);
          const gainActive =
            (hover?.clipId === clip.clip_id && (hover.zone === "gain" || hover.zone === "envelope_point")) ||
            ((activeDragKind === "gain" || activeDragKind === "envelope_point") && activeDragClipId === clip.clip_id);
          ctx.strokeStyle = gainActive ? "#fef08a" : "rgba(250, 204, 21, 0.72)";
          ctx.lineWidth = gainActive ? 2 : 1.2;
          ctx.beginPath();
          if (sortedEnv.length === 0) {
            const gainY = dbToGainY(clip.gain_db, cy, ch);
            ctx.moveTo(cx, gainY);
            ctx.lineTo(cx + cw, gainY);
          } else {
            ctx.moveTo(cx, dbToGainY(clip.gain_db + sortedEnv[0]!.point.gain_db, cy, ch));
            for (const { point } of sortedEnv) {
              ctx.lineTo(
                cx + (point.offset_ms / Math.max(1, clip.duration_ms)) * cw,
                dbToGainY(clip.gain_db + point.gain_db, cy, ch),
              );
            }
            ctx.lineTo(cx + cw, dbToGainY(clip.gain_db + sortedEnv[sortedEnv.length - 1]!.point.gain_db, cy, ch));
          }
          ctx.stroke();
          for (const { point, origIndex } of sortedEnv) {
            const ex = cx + (point.offset_ms / Math.max(1, clip.duration_ms)) * cw;
            const ey = dbToGainY(clip.gain_db + point.gain_db, cy, ch);
            const ptHover = hover?.clipId === clip.clip_id && hover.zone === "envelope_point" && hover.pointIndex === origIndex;
            ctx.fillStyle = "#facc15";
            ctx.strokeStyle = ptHover ? "#38bdf8" : "#0e0f12";
            ctx.lineWidth = 1.4;
            ctx.beginPath();
            ctx.arc(ex, ey, ptHover ? 5.2 : 3.8, 0, Math.PI * 2);
            ctx.fill();
            ctx.stroke();
          }
          ctx.lineWidth = 1;
        }

        // BGM auto-ducking dashed preview curve
        if (track.track_type === "bgm" && track.auto_ducking?.enabled && cw >= 36) {
          const curve = buildLookaheadDuckingCurve(timeline, track, clip.start_ms, clip.duration_ms, 40);
          ctx.strokeStyle = "rgba(52, 211, 153, 0.85)";
          ctx.lineWidth = 1.3;
          ctx.setLineDash([4, 3]);
          ctx.beginPath();
          for (let i = 0; i < curve.length; i++) {
            const pxX = cx + (i / Math.max(1, curve.length - 1)) * cw;
            const g = curve[i] ?? 1;
            const py = waveTop + waveH - 3 - Math.min(1, g) * (waveH - 6);
            if (i === 0) ctx.moveTo(pxX, py);
            else ctx.lineTo(pxX, py);
          }
          ctx.stroke();
          ctx.setLineDash([]);
          ctx.lineWidth = 1;
        }

        // Top Header Text (prefer clean display_label, sanitize legacy prompt boilerplate — ZERO machine IDs!)
        const rawLineText = clip.linked_line_id ? lineTextMap[clip.linked_line_id] : undefined;
        const lineText = rawLineText ? stripPromptDirective(rawLineText) : undefined;
        const charName = clip.linked_line_id ? characterNameMap[clip.linked_line_id] : undefined;
        const fallbackTitle = cleanDisplayName(
          assetNames[clip.media_asset_id],
          track.track_type === "bgm"
            ? "背景配乐"
            : track.track_type === "sfx_anchored"
              ? "音效贴片"
              : track.track_type === "room_tone"
                ? "环境底噪"
                : "对白片段",
        );
        const titleStr = clip.display_label
          ? clip.display_label
          : lineText
            ? charName
              ? `${charName} · ${lineText}`
              : lineText
            : fallbackTitle;

        // Compact right-side pill badges inside top bar
        const takeBadge = clip.linked_line_id ? takeBadgeMap[clip.linked_line_id] : undefined;
        const pills: Array<{ text: string; bg: string; fg: string; isTake?: boolean }> = [];
        if (Math.abs(clip.gain_db) >= 0.1) {
          pills.push({
            text: `${clip.gain_db >= 0 ? "+" : ""}${clip.gain_db.toFixed(1)}dB`,
            bg: "rgba(0,0,0,0.45)",
            fg: "#fde047",
          });
        }
        if (Math.abs((clip.playback_rate ?? 1) - 1) > 0.01) {
          pills.push({
            text: `${(clip.playback_rate ?? 1).toFixed(2)}x`,
            bg: "rgba(139,92,246,0.35)",
            fg: "#ddd6fe",
          });
        }
        if (clip.effect_chain.length > 0) {
          pills.push({
            text: `FX·${clip.effect_chain.length}`,
            bg: "rgba(168,85,247,0.35)",
            fg: "#f3e8ff",
          });
        }
        if (takeBadge) {
          pills.push({
            text: takeBadge,
            bg:
              hover?.clipId === clip.clip_id && hover.zone === "take_badge"
                ? "rgba(16,185,129,0.55)"
                : "rgba(0,0,0,0.5)",
            fg: "#6ee7b7",
            isTake: true,
          });
        }

        let pillsRightEdge = cx + cw - 5;
        ctx.font = "9px ui-monospace, SFMono-Regular, Menlo, monospace";
        if (cw >= 84) {
          for (let i = pills.length - 1; i >= 0; i--) {
            const p = pills[i]!;
            const pw = ctx.measureText(p.text).width + 9;
            if (pillsRightEdge - pw < cx + 44) break;
            pillsRightEdge -= pw;
            ctx.fillStyle = p.bg;
            roundedRectPath(ctx, pillsRightEdge, cy + 2.5, pw, 13, 3);
            ctx.fill();
            ctx.fillStyle = p.fg;
            ctx.fillText(p.text, pillsRightEdge + 4.5, cy + 12);
            pillsRightEdge -= 3;
          }
        }

        const availTitleW = Math.max(0, pillsRightEdge - (cx + 7));
        if (availTitleW > 20) {
          ctx.font = "10.5px system-ui, -apple-system, sans-serif";
          ctx.fillStyle = isAudible ? "rgba(250, 250, 250, 0.96)" : "rgba(161, 161, 170, 0.7)";
          const maxChars = Math.max(3, Math.floor(availTitleW / 9.5));
          const display = titleStr.length > maxChars ? `${titleStr.slice(0, maxChars - 1)}…` : titleStr;
          ctx.fillText(display, cx + 7, cy + 13);
        }
      }

      ctx.restore();

      // Clean refined outer border (luminous accent ring when selected)
      roundedRectPath(ctx, cx, cy, cw, ch, 6);
      ctx.strokeStyle = isSel
        ? accent
        : clip.group_id
          ? "#c084fc"
          : isClipHovered
            ? "rgba(255,255,255,0.65)"
            : hexToRgba(effectiveColor, 0.7);
      ctx.lineWidth = isSel ? 2 : 1;
      ctx.stroke();
      ctx.lineWidth = 1;

      if (!layout.collapsed && cw >= 28 && tool === "select") {
        const fiHandleX = cx + Math.max(6, Math.min(cw / 2, (clip.fade_in_ms / 1000) * pxPerSec));
        const foHandleX = cx + cw - Math.max(6, Math.min(cw / 2, (clip.fade_out_ms / 1000) * pxPerSec));
        const handleY = cy + headerH + 3;
        ctx.fillStyle = "#fafafa";
        ctx.strokeStyle = hover?.clipId === clip.clip_id && hover.zone === "fade_in" ? "#38bdf8" : "#0e0f12";
        ctx.beginPath();
        ctx.arc(fiHandleX, handleY, 3.6, 0, Math.PI * 2);
        ctx.fill();
        ctx.stroke();
        ctx.strokeStyle = hover?.clipId === clip.clip_id && hover.zone === "fade_out" ? "#38bdf8" : "#0e0f12";
        ctx.beginPath();
        ctx.arc(foHandleX, handleY, 3.6, 0, Math.PI * 2);
        ctx.fill();
        ctx.stroke();
      }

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

    // Drop preview ghost when dragging from right Asset Drawer
    if (dropPreview && dropPreview.trackId === track.track_id) {
      const gx = (dropPreview.startMs / 1000) * pxPerSec;
      const gw = Math.max(24, (dropPreview.durationMs / 1000) * pxPerSec);
      const gy = y + layout.clipPadY;
      ctx.fillStyle = hexToRgba(accent, 0.25);
      ctx.strokeStyle = accent;
      ctx.lineWidth = 1.5;
      ctx.setLineDash([5, 3]);
      roundedRectPath(ctx, gx, gy, gw, layout.clipH, 6);
      ctx.fill();
      ctx.stroke();
      ctx.setLineDash([]);
      ctx.lineWidth = 1;
      ctx.fillStyle = "#f4f4f5";
      ctx.font = "10px system-ui, sans-serif";
      ctx.fillText(`+ ${dropPreview.label}`, gx + 6, gy + 15);
    }

    // Auto equal-power crossfade X-curves
    const overlaps = computeSameTrackOverlaps(track.clips);
    for (const ov of overlaps) {
      const ox1 = (ov.startMs / 1000) * pxPerSec;
      const ox2 = (ov.endMs / 1000) * pxPerSec;
      const oy = y + layout.clipPadY;
      const oh = layout.clipH;
      ctx.fillStyle = "rgba(255, 255, 255, 0.08)";
      ctx.fillRect(ox1, oy, ox2 - ox1, oh);
      ctx.strokeStyle = "rgba(255, 255, 255, 0.85)";
      ctx.lineWidth = 1.2;
      ctx.beginPath();
      ctx.moveTo(ox1, oy);
      ctx.lineTo(ox2, oy + oh);
      ctx.moveTo(ox1, oy + oh);
      ctx.lineTo(ox2, oy);
      ctx.stroke();
      ctx.lineWidth = 1;
    }
  });

  // Magnetic anchor connectors
  for (const track of timeline.tracks) {
    for (const clip of track.clips) {
      if (!clip.anchor_clip_id) continue;
      const srcG = clipGeometryMap.get(clip.anchor_clip_id);
      const dstG = clipGeometryMap.get(clip.clip_id);
      if (!srcG || !dstG) continue;
      ctx.save();
      ctx.strokeStyle = "rgba(34, 211, 238, 0.55)";
      ctx.lineWidth = 1.2;
      ctx.setLineDash([4, 3]);
      ctx.beginPath();
      ctx.moveTo(srcG.cx + 5, srcG.cy + srcG.ch);
      ctx.lineTo(dstG.cx + 5, dstG.cy);
      ctx.stroke();
      ctx.setLineDash([]);
      ctx.fillStyle = "#22d3ee";
      ctx.beginPath();
      ctx.arc(srcG.cx + 5, srcG.cy + srcG.ch, 2.5, 0, Math.PI * 2);
      ctx.arc(dstG.cx + 5, dstG.cy, 2.5, 0, Math.PI * 2);
      ctx.fill();
      ctx.restore();
    }
  }

  // Ruler annotation pins
  annotations.forEach((ann) => {
    const mx = (ann.timestamp_ms / 1000) * pxPerSec;
    ctx.strokeStyle = "rgba(250, 204, 21, 0.28)";
    ctx.setLineDash([2, 4]);
    ctx.beginPath();
    ctx.moveTo(mx + 0.5, RULER_H);
    ctx.lineTo(mx + 0.5, canvasH);
    ctx.stroke();
    ctx.setLineDash([]);
    ctx.fillStyle = ann.status === "resolved" ? "#10b981" : "#facc15";
    ctx.beginPath();
    ctx.moveTo(mx - 4.5, 14);
    ctx.lineTo(mx + 4.5, 14);
    ctx.lineTo(mx + 4.5, 21);
    ctx.lineTo(mx, 27);
    ctx.lineTo(mx - 4.5, 21);
    ctx.closePath();
    ctx.fill();
  });

  if (snapGuideMs !== null) {
    const sx = (snapGuideMs / 1000) * pxPerSec;
    ctx.strokeStyle = "#22d3ee";
    ctx.lineWidth = 1.2;
    ctx.setLineDash([5, 3]);
    ctx.beginPath();
    ctx.moveTo(sx + 0.5, 0);
    ctx.lineTo(sx + 0.5, canvasH);
    ctx.stroke();
    ctx.setLineDash([]);
    ctx.lineWidth = 1;
  }

  if (marqueeBox) {
    const mx = Math.min(marqueeBox.x1, marqueeBox.x2);
    const my = Math.min(marqueeBox.y1, marqueeBox.y2);
    const mw = Math.abs(marqueeBox.x2 - marqueeBox.x1);
    const mh = Math.abs(marqueeBox.y2 - marqueeBox.y1);
    ctx.fillStyle = "rgba(14, 165, 233, 0.14)";
    ctx.strokeStyle = "rgba(56, 189, 248, 0.85)";
    ctx.lineWidth = 1.2;
    ctx.fillRect(mx, my, mw, mh);
    ctx.strokeRect(mx, my, mw, mh);
    ctx.lineWidth = 1;
  }

  // Studio Cyan Playhead
  const phX = (playheadMs / 1000) * pxPerSec;
  ctx.strokeStyle = "#22d3ee";
  ctx.lineWidth = 1.6;
  ctx.beginPath();
  ctx.moveTo(phX, 0);
  ctx.lineTo(phX, canvasH);
  ctx.stroke();
  ctx.fillStyle = "#22d3ee";
  ctx.beginPath();
  ctx.moveTo(phX - 6, 0);
  ctx.lineTo(phX + 6, 0);
  ctx.lineTo(phX + 6, 6);
  ctx.lineTo(phX, 13);
  ctx.lineTo(phX - 6, 6);
  ctx.closePath();
  ctx.fill();
  ctx.lineWidth = 1;
}
