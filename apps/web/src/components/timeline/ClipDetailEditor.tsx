"use client";

import type {
  AudioClip,
  FadeCurve,
  LineTake,
  PluginConfig,
  ScriptLine,
  TimelineJSON,
  TimelineTrack,
} from "@voxstudio/contracts";
import {
  Activity,
  AudioWaveform,
  Loader2,
  Play,
  Repeat,
  Scissors,
  SlidersHorizontal,
  Sparkles,
  Square,
  Volume1,
  VolumeX,
  X,
  ZoomIn,
  ZoomOut,
} from "lucide-react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";

import { RotaryKnob } from "@/components/audio-ui/RotaryKnob";
import { api } from "@/lib/api";
import {
  applyRangeGainDip,
  computeSpectrogramColumns,
  computeWordAlignmentSegments,
  evaluateFadeShape,
  rippleCutClipRange,
  splicePatchedClipRange,
  stripPromptDirective,
} from "@/lib/audio-engine/clipEditorUtils";
import { evaluateEnvelopeDb, formatTimecode } from "@/lib/audio-engine/envelope";
import { webAudioEngine } from "@/lib/audio-engine/WebAudioEngine";

import { TRACK_COLORS } from "./timelineGeometry";

function hexToRgbaLocal(hex: string, alpha: number): string {
  const h = hex.replace("#", "");
  const r = parseInt(h.slice(0, 2), 16) || 34;
  const g = parseInt(h.slice(2, 4), 16) || 211;
  const b = parseInt(h.slice(4, 6), 16) || 238;
  return `rgba(${r}, ${g}, ${b}, ${alpha})`;
}

const CURVE_OPTIONS: Array<{ value: FadeCurve; label: string }> = [
  { value: "linear", label: "线性" },
  { value: "s_curve", label: "S曲线" },
  { value: "exponential", label: "指数" },
];

function infernoColor(vRaw: number): [number, number, number] {
  const v = Math.max(0, Math.min(1, vRaw));
  if (v < 0.25) {
    const t = v / 0.25;
    return [Math.round(12 + t * 65), Math.round(10 + t * 12), Math.round(24 + t * 88)];
  }
  if (v < 0.55) {
    const t = (v - 0.25) / 0.3;
    return [Math.round(77 + t * 135), Math.round(22 + t * 38), Math.round(112 - t * 28)];
  }
  if (v < 0.82) {
    const t = (v - 0.55) / 0.27;
    return [Math.round(212 + t * 40), Math.round(60 + t * 118), Math.round(84 - t * 64)];
  }
  const t = (v - 0.82) / 0.18;
  return [255, Math.round(178 + t * 72), Math.round(20 + t * 185)];
}

export function ClipDetailEditor({
  episodeId,
  timeline,
  selectedTrack,
  selectedClip,
  linkedLine,
  clipDisplayName,
  onUpdateTimeline,
  onSelectClip,
  onSwitchTake,
  onFlash,
  onClose,
}: {
  episodeId: string;
  timeline: TimelineJSON;
  selectedTrack: TimelineTrack | null;
  selectedClip: AudioClip | null;
  linkedLine: ScriptLine | null;
  clipDisplayName: string;
  onUpdateTimeline: (next: TimelineJSON, pushHistory?: boolean) => void;
  onSelectClip: (trackId: string | null, clipId: string | null) => void;
  onSwitchTake?: (lineId: string, take: LineTake) => void;
  onFlash: (msg: string, isError?: boolean) => void;
  onClose: () => void;
}) {
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const specCacheRef = useRef<{ key: string; img: ImageData } | null>(null);
  const containerRef = useRef<HTMLDivElement | null>(null);

  const [viewMode, setViewMode] = useState<"waveform" | "spectrogram">("waveform");
  const [buffer, setBuffer] = useState<AudioBuffer | null>(null);
  const [loadingBuf, setLoadingBuf] = useState(false);
  const [zoom, setZoom] = useState(1); // 1x fits entire clip; up to 40x
  const [scrollFrac, setScrollFrac] = useState(0); // 0..1 start offset in unzoomed clip
  const [selection, setSelection] = useState<{ startMs: number; endMs: number } | null>(null);
  const [localPlayheadMs, setLocalPlayheadMs] = useState(0);
  const [auditioning, setAuditioning] = useState(false);
  const [loopSel, setLoopSel] = useState(false);
  const [gainAdjustDb, setGainAdjustDb] = useState(-6);
  const [gainPopoverOpen, setGainPopoverOpen] = useState(false);
  const [patchOpen, setPatchOpen] = useState(false);
  const [patchText, setPatchText] = useState("");
  const [patchPluginId, setPatchPluginId] = useState("");
  const [ttsPlugins, setTtsPlugins] = useState<PluginConfig[]>([]);
  const [patching, setPatching] = useState(false);
  const [canvasSize, setCanvasSize] = useState({ w: 960, h: 168 });

  const dragStateRef = useRef<
    | { kind: "select"; anchorMs: number }
    | { kind: "slip"; startX: number; origOffsetMs: number }
    | null
  >(null);

  // Load TTS plugins once for AI local patch popover
  useEffect(() => {
    api
      .listPlugins("tts")
      .then((list) => {
        const enabled = list.filter((p) => p.enabled);
        setTtsPlugins(enabled);
        if (enabled[0]) setPatchPluginId((cur) => cur || enabled[0]!.plugin_id);
      })
      .catch(() => undefined);
  }, []);

  // Decode selected clip's preview buffer via shared LRU cache
  useEffect(() => {
    if (!selectedClip) {
      setBuffer(null);
      setSelection(null);
      return;
    }
    let active = true;
    setLoadingBuf(true);
    setSelection(null);
    setScrollFrac(0);
    setZoom(1);
    setLocalPlayheadMs(0);
    specCacheRef.current = null;
    webAudioEngine
      .getDecodedBuffer(selectedClip.media_asset_id)
      .then((buf) => {
        if (active) setBuffer(buf);
      })
      .catch(() => {
        if (active) setBuffer(null);
      })
      .finally(() => {
        if (active) setLoadingBuf(false);
      });
    return () => {
      active = false;
    };
  }, [selectedClip?.media_asset_id, selectedClip?.clip_id]);

  // Responsive canvas sizing
  useEffect(() => {
    const el = containerRef.current;
    if (!el || typeof ResizeObserver === "undefined") return;
    const update = () => {
      const rect = el.getBoundingClientRect();
      if (rect.width > 120 && rect.height > 80) {
        setCanvasSize({ w: Math.round(rect.width), h: Math.round(rect.height) });
      }
    };
    update();
    const obs = new ResizeObserver(update);
    obs.observe(el);
    return () => obs.disconnect();
  }, []);

  // Visible window inside clip timeline coordinates (ms)
  const clipDurMs = selectedClip?.duration_ms ?? 1000;
  const visibleDurMs = Math.max(80, clipDurMs / Math.max(1, zoom));
  const maxScrollMs = Math.max(0, clipDurMs - visibleDurMs);
  const winStartMs = maxScrollMs * Math.max(0, Math.min(1, scrollFrac));
  const winEndMs = Math.min(clipDurMs, winStartMs + visibleDurMs);

  const wordSegments = useMemo(() => {
    if (!selectedClip || !linkedLine) return [];
    const clean = stripPromptDirective(linkedLine.text);
    return computeWordAlignmentSegments(clean, selectedClip.duration_ms, linkedLine.qa_report);
  }, [selectedClip, linkedLine]);

  // Draw Waveform or Spectrogram canvas (devicePixelRatio aware)
  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas || !selectedClip) return;
    const dpr = Math.min(2, window.devicePixelRatio || 1);
    const W = Math.max(200, canvasSize.w);
    const H = Math.max(96, canvasSize.h);
    canvas.width = Math.round(W * dpr);
    canvas.height = Math.round(H * dpr);
    const ctx = canvas.getContext("2d");
    if (!ctx) return;
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);

    const rulerH = 20;
    const bodyY = rulerH;
    const bodyH = H - rulerH;
    const midY = bodyY + bodyH / 2;

    // Background (deep studio navy)
    ctx.fillStyle = "#090e17";
    ctx.fillRect(0, 0, W, H);
    ctx.fillStyle = "#0d1421";
    ctx.fillRect(0, 0, W, rulerH);

    // Millisecond ruler grid
    const spanMs = Math.max(1, winEndMs - winStartMs);
    const targetTicks = 10;
    const rawStep = spanMs / targetTicks;
    const steps = [10, 20, 50, 100, 200, 250, 500, 1000, 2000, 5000, 10000, 30000];
    const stepMs = steps.find((s) => s >= rawStep) ?? 60000;
    const firstTick = Math.ceil(winStartMs / stepMs) * stepMs;
    ctx.font = "10px ui-monospace, SFMono-Regular, Menlo, monospace";
    ctx.textBaseline = "middle";
    for (let t = firstTick; t <= winEndMs; t += stepMs) {
      const x = ((t - winStartMs) / spanMs) * W;
      ctx.strokeStyle = "#1c202a";
      ctx.beginPath();
      ctx.moveTo(x, bodyY);
      ctx.lineTo(x, H);
      ctx.stroke();
      ctx.fillStyle = "#7c8496";
      const label = stepMs < 1000 ? `${(t / 1000).toFixed(2)}s` : `${(t / 1000).toFixed(1)}s`;
      ctx.fillText(label, x + 3, rulerH / 2);
    }

    const rate = selectedClip.playback_rate ?? 1;
    const monoSamples = buffer ? buffer.getChannelData(0) : null;
    const sr = buffer?.sampleRate ?? 48000;

    if (viewMode === "spectrogram" && monoSamples) {
      const s0 = Math.max(0, Math.floor(((selectedClip.source_offset_ms + winStartMs * rate) / 1000) * sr));
      const s1 = Math.min(monoSamples.length, Math.ceil(((selectedClip.source_offset_ms + winEndMs * rate) / 1000) * sr));
      const specCols = Math.min(480, Math.max(120, Math.floor(W / 2)));
      const cacheKey = `${selectedClip.media_asset_id}:${s0}:${s1}:${specCols}`;
      if (!specCacheRef.current || specCacheRef.current.key !== cacheKey) {
        const spec = computeSpectrogramColumns(monoSamples, s0, s1, specCols, 512);
        const off = document.createElement("canvas");
        off.width = spec.cols;
        off.height = spec.bins;
        const octx = off.getContext("2d");
        if (octx) {
          const img = octx.createImageData(spec.cols, spec.bins);
          for (let c = 0; c < spec.cols; c++) {
            for (let b = 0; b < spec.bins; b++) {
              // Flip vertically so low freq is at bottom
              const val = spec.values[c * spec.bins + b] ?? 0;
              const [r, g, bl] = infernoColor(val);
              const yRow = spec.bins - 1 - b;
              const idx = (yRow * spec.cols + c) * 4;
              img.data[idx] = r;
              img.data[idx + 1] = g;
              img.data[idx + 2] = bl;
              img.data[idx + 3] = 255;
            }
          }
          specCacheRef.current = { key: cacheKey, img };
        }
      }
      const cached = specCacheRef.current;
      if (cached) {
        const off = document.createElement("canvas");
        off.width = cached.img.width;
        off.height = cached.img.height;
        off.getContext("2d")?.putImageData(cached.img, 0, 0);
        ctx.drawImage(off, 0, bodyY, W, bodyH);
      }
      // Subtle frequency ticks
      ctx.fillStyle = "rgba(255,255,255,0.65)";
      const nyquistKhz = sr / 2000;
      for (const khz of [1, 4, 8, 12, 16]) {
        if (khz >= nyquistKhz) continue;
        const fy = bodyY + bodyH * (1 - khz / nyquistKhz);
        ctx.fillText(`${khz}kHz`, 4, fy - 5);
      }
    } else {
      // Waveform Mode: 0 dB center + -6/-12 dB reference lines
      ctx.strokeStyle = "#222733";
      ctx.setLineDash([3, 3]);
      for (const dbLin of [0.5, -0.5]) {
        const gy = midY - dbLin * (bodyH * 0.44);
        ctx.beginPath();
        ctx.moveTo(0, gy);
        ctx.lineTo(W, gy);
        ctx.stroke();
      }
      ctx.setLineDash([]);
      ctx.strokeStyle = "#313848";
      ctx.beginPath();
      ctx.moveTo(0, midY);
      ctx.lineTo(W, midY);
      ctx.stroke();

      // Ghosted pre-roll / post-roll indicator strips when trimmed
      if (selectedClip.source_offset_ms > 10 && winStartMs < 2) {
        ctx.fillStyle = "rgba(148,163,184,0.12)";
        ctx.fillRect(0, bodyY, 24, bodyH);
        ctx.fillStyle = "rgba(148,163,184,0.7)";
        ctx.fillText(`◀ ${(selectedClip.source_offset_ms / 1000).toFixed(2)}s`, 4, bodyY + 12);
      }

      if (monoSamples) {
        const halfAmp = bodyH * 0.45;
        const baseOffsetS = selectedClip.source_offset_ms / 1000;
        const maxClipsPx: number[] = [];
        const accentHex = TRACK_COLORS[selectedTrack?.track_type ?? "dialogue_main"] ?? "#22d3ee";

        ctx.fillStyle = hexToRgbaLocal(accentHex, 0.34);
        ctx.strokeStyle = accentHex;
        ctx.lineWidth = 1;
        ctx.beginPath();
        const tops = new Float32Array(W);
        const bots = new Float32Array(W);
        for (let px = 0; px < W; px++) {
          const t0 = winStartMs + (px / W) * spanMs;
          const t1 = winStartMs + ((px + 1) / W) * spanMs;
          const i0 = Math.max(0, Math.floor((baseOffsetS + (t0 * rate) / 1000) * sr));
          const i1 = Math.min(monoSamples.length, Math.max(i0 + 1, Math.ceil((baseOffsetS + (t1 * rate) / 1000) * sr)));
          let lo = 0;
          let hi = 0;
          let clipped = false;
          const stride = Math.max(1, Math.floor((i1 - i0) / 64));
          for (let i = i0; i < i1; i += stride) {
            const v = monoSamples[i] ?? 0;
            if (v < lo) lo = v;
            if (v > hi) hi = v;
            if (Math.abs(v) >= 0.985) clipped = true;
          }
          const localMid = (t0 + t1) / 2;
          const envGain = Math.pow(10, evaluateEnvelopeDb(selectedClip.volume_envelope, localMid) / 20);
          let fadeG = 1;
          if (selectedClip.fade_in_ms > 0 && localMid < selectedClip.fade_in_ms) {
            fadeG *= evaluateFadeShape(localMid / selectedClip.fade_in_ms, selectedClip.fade_in_curve ?? "s_curve", false);
          }
          if (selectedClip.fade_out_ms > 0 && localMid > clipDurMs - selectedClip.fade_out_ms) {
            fadeG *= evaluateFadeShape(
              (localMid - (clipDurMs - selectedClip.fade_out_ms)) / selectedClip.fade_out_ms,
              selectedClip.fade_out_curve ?? "s_curve",
              true,
            );
          }
          const g = Math.min(2.0, envGain * fadeG);
          tops[px] = midY - Math.min(1.05, hi * g) * halfAmp;
          bots[px] = midY - Math.max(-1.05, lo * g) * halfAmp;
          if (clipped) maxClipsPx.push(px);
        }
        ctx.moveTo(0, tops[0]!);
        for (let px = 1; px < W; px++) ctx.lineTo(px, tops[px]!);
        for (let px = W - 1; px >= 0; px--) ctx.lineTo(px, bots[px]!);
        ctx.closePath();
        ctx.fill();

        ctx.beginPath();
        for (let px = 0; px < W; px++) {
          ctx.moveTo(px, tops[px]!);
          ctx.lineTo(px, bots[px]!);
        }
        ctx.strokeStyle = hexToRgbaLocal(accentHex, 0.8);
        ctx.stroke();

        // Red clipping point markers
        if (maxClipsPx.length > 0) {
          ctx.fillStyle = "#f43f5e";
          for (const px of maxClipsPx) {
            ctx.fillRect(px, bodyY, 2, 5);
            ctx.fillRect(px, H - 5, 2, 5);
          }
        }
      }

      // Luminous interactive Fade-In / Fade-Out curves + circular shoulder handles
      const curveHex = TRACK_COLORS[selectedTrack?.track_type ?? "dialogue_main"] ?? "#22d3ee";
      if (selectedClip.fade_in_ms > 0 && selectedClip.fade_in_ms > winStartMs) {
        const fxEnd = Math.min(W, ((selectedClip.fade_in_ms - winStartMs) / spanMs) * W);
        const fxStart = Math.max(0, ((0 - winStartMs) / spanMs) * W);
        ctx.strokeStyle = curveHex;
        ctx.lineWidth = 2;
        ctx.beginPath();
        const stepsN = Math.max(8, Math.round(fxEnd - fxStart));
        for (let i = 0; i <= stepsN; i++) {
          const px = fxStart + (i / stepsN) * (fxEnd - fxStart);
          const ms = winStartMs + (px / W) * spanMs;
          const frac = ms / Math.max(1, selectedClip.fade_in_ms);
          const g = evaluateFadeShape(frac, selectedClip.fade_in_curve ?? "s_curve", false);
          const py = bodyY + (1 - g) * (bodyH - 12) + 6;
          if (i === 0) ctx.moveTo(px, py);
          else ctx.lineTo(px, py);
        }
        ctx.stroke();
        // Shoulder handle dot
        if (selectedClip.fade_in_ms <= winEndMs) {
          ctx.fillStyle = curveHex;
          ctx.strokeStyle = "#090e17";
          ctx.lineWidth = 1.5;
          ctx.beginPath();
          ctx.arc(fxEnd, bodyY + 6, 4.5, 0, Math.PI * 2);
          ctx.fill();
          ctx.stroke();
        }
      }
      const foStartMs = clipDurMs - selectedClip.fade_out_ms;
      if (selectedClip.fade_out_ms > 0 && foStartMs < winEndMs) {
        const fxStart = Math.max(0, ((foStartMs - winStartMs) / spanMs) * W);
        const fxEnd = Math.min(W, ((clipDurMs - winStartMs) / spanMs) * W);
        ctx.strokeStyle = curveHex;
        ctx.lineWidth = 2;
        ctx.beginPath();
        const stepsN = Math.max(8, Math.round(fxEnd - fxStart));
        for (let i = 0; i <= stepsN; i++) {
          const px = fxStart + (i / stepsN) * (fxEnd - fxStart);
          const ms = winStartMs + (px / W) * spanMs;
          const frac = (ms - foStartMs) / Math.max(1, selectedClip.fade_out_ms);
          const g = evaluateFadeShape(frac, selectedClip.fade_out_curve ?? "s_curve", true);
          const py = bodyY + (1 - g) * (bodyH - 12) + 6;
          if (i === 0) ctx.moveTo(px, py);
          else ctx.lineTo(px, py);
        }
        ctx.stroke();
        // Shoulder handle dot
        if (foStartMs >= winStartMs) {
          ctx.fillStyle = curveHex;
          ctx.strokeStyle = "#090e17";
          ctx.lineWidth = 1.5;
          ctx.beginPath();
          ctx.arc(fxStart, bodyY + 6, 4.5, 0, Math.PI * 2);
          ctx.fill();
          ctx.stroke();
        }
      }

      // Volume envelope line overlay (matches EDL edits live!)
      if (selectedClip.volume_envelope.length > 0) {
        const sorted = [...selectedClip.volume_envelope].sort((a, b) => a.offset_ms - b.offset_ms);
        ctx.strokeStyle = "#fbbf24";
        ctx.lineWidth = 1.5;
        ctx.beginPath();
        const envY = (db: number) => bodyY + Math.max(0, Math.min(1, 1 - (db + 24) / 36)) * bodyH;
        ctx.moveTo(0, envY(evaluateEnvelopeDb(sorted, winStartMs)));
        for (const pt of sorted) {
          if (pt.offset_ms < winStartMs || pt.offset_ms > winEndMs) continue;
          ctx.lineTo(((pt.offset_ms - winStartMs) / spanMs) * W, envY(pt.gain_db));
        }
        ctx.lineTo(W, envY(evaluateEnvelopeDb(sorted, winEndMs)));
        ctx.stroke();
      }
    }

    // Ghost post-roll hint when zoomed to clip end
    if (buffer && (selectedClip.source_offset_ms + clipDurMs * rate) < buffer.duration * 1000 - 20 && winEndMs >= clipDurMs - 2) {
      const remS = Math.max(0, buffer.duration - (selectedClip.source_offset_ms + clipDurMs * rate) / 1000);
      ctx.fillStyle = "rgba(148,163,184,0.12)";
      ctx.fillRect(W - 56, bodyY, 56, bodyH);
      ctx.fillStyle = "rgba(148,163,184,0.75)";
      ctx.fillText(`+${remS.toFixed(2)}s ▶`, W - 52, bodyY + 12);
    }

    // Selection overlay
    if (selection && selection.endMs > selection.startMs) {
      const sx = ((selection.startMs - winStartMs) / spanMs) * W;
      const ex = ((selection.endMs - winStartMs) / spanMs) * W;
      ctx.fillStyle = "rgba(56, 189, 248, 0.22)";
      ctx.fillRect(sx, bodyY, Math.max(2, ex - sx), bodyH);
      ctx.strokeStyle = "#38bdf8";
      ctx.lineWidth = 1.5;
      ctx.beginPath();
      ctx.moveTo(sx, bodyY);
      ctx.lineTo(sx, H);
      ctx.moveTo(ex, bodyY);
      ctx.lineTo(ex, H);
      ctx.stroke();
    }

    // Local playhead
    if (localPlayheadMs >= winStartMs && localPlayheadMs <= winEndMs) {
      const px = ((localPlayheadMs - winStartMs) / spanMs) * W;
      ctx.strokeStyle = "#f43f5e";
      ctx.lineWidth = 1.5;
      ctx.beginPath();
      ctx.moveTo(px, 0);
      ctx.lineTo(px, H);
      ctx.stroke();
    }
  }, [buffer, canvasSize, viewMode, selectedClip, winStartMs, winEndMs, clipDurMs, selection, localPlayheadMs]);

  const msFromClientX = useCallback(
    (clientX: number) => {
      const rect = canvasRef.current?.getBoundingClientRect();
      if (!rect) return winStartMs;
      const frac = Math.max(0, Math.min(1, (clientX - rect.left) / Math.max(1, rect.width)));
      return Math.round(winStartMs + frac * (winEndMs - winStartMs));
    },
    [winStartMs, winEndMs],
  );

  const handlePointerDown = (e: React.PointerEvent<HTMLCanvasElement>) => {
    if (!selectedClip) return;
    if (e.altKey) {
      dragStateRef.current = { kind: "slip", startX: e.clientX, origOffsetMs: selectedClip.source_offset_ms };
    } else {
      const ms = msFromClientX(e.clientX);
      dragStateRef.current = { kind: "select", anchorMs: ms };
      setLocalPlayheadMs(ms);
      setSelection({ startMs: ms, endMs: ms });
    }
    e.currentTarget.setPointerCapture(e.pointerId);
  };

  const handlePointerMove = (e: React.PointerEvent<HTMLCanvasElement>) => {
    const drag = dragStateRef.current;
    if (!drag || !selectedClip || !selectedTrack) return;
    if (drag.kind === "select") {
      const cur = msFromClientX(e.clientX);
      setSelection({ startMs: Math.min(drag.anchorMs, cur), endMs: Math.max(drag.anchorMs, cur) });
    } else if (drag.kind === "slip") {
      const dx = e.clientX - drag.startX;
      const deltaMs = Math.round((-dx / Math.max(100, canvasSize.w)) * (winEndMs - winStartMs));
      const maxOffset = buffer ? Math.max(0, Math.round(buffer.duration * 1000 - selectedClip.duration_ms)) : 600000;
      const nextOffset = Math.max(0, Math.min(maxOffset, drag.origOffsetMs + deltaMs));
      onUpdateTimeline(
        {
          ...timeline,
          tracks: timeline.tracks.map((t) =>
            t.track_id !== selectedTrack.track_id
              ? t
              : {
                  ...t,
                  clips: t.clips.map((c) =>
                    c.clip_id !== selectedClip.clip_id ? c : { ...c, source_offset_ms: nextOffset },
                  ),
                },
          ),
        },
        false,
      );
    }
  };

  const handlePointerUp = () => {
    const drag = dragStateRef.current;
    dragStateRef.current = null;
    if (drag?.kind === "select" && selection && selection.endMs - selection.startMs < 15) {
      setSelection(null);
    }
  };

  const patchClipFields = (patch: Partial<AudioClip>) => {
    if (!selectedClip || !selectedTrack) return;
    onUpdateTimeline(
      {
        ...timeline,
        tracks: timeline.tracks.map((t) =>
          t.track_id !== selectedTrack.track_id
            ? t
            : { ...t, clips: t.clips.map((c) => (c.clip_id !== selectedClip.clip_id ? c : { ...c, ...patch })) },
        ),
      },
      true,
    );
  };

  const handleDipOrGain = (deltaDb: number, rampMs = 8, label = "已调整区间增益") => {
    if (!selectedClip || !selection || selection.endMs - selection.startMs < 15) return;
    const nextEnv = applyRangeGainDip(
      selectedClip.volume_envelope,
      selectedClip.duration_ms,
      selection.startMs,
      selection.endMs,
      deltaDb,
      rampMs,
    );
    patchClipFields({ volume_envelope: nextEnv });
    onFlash(`${label} (${((selection.endMs - selection.startMs) / 1000).toFixed(2)}s)`);
  };

  const handleRippleCut = () => {
    if (!selectedClip || !selectedTrack || !selection || selection.endMs - selection.startMs < 20) return;
    const res = rippleCutClipRange(timeline, selectedTrack.track_id, selectedClip.clip_id, selection.startMs, selection.endMs, 10);
    onUpdateTimeline(res.timeline, true);
    onSelectClip(selectedTrack.track_id, res.selectedClipId);
    setSelection(null);
    onFlash(`已波纹切除 ${((selection.endMs - selection.startMs) / 1000).toFixed(2)}s（10ms 零交叉淡化）`);
  };

  const handleAudition = () => {
    if (!selectedClip || !selectedTrack) return;
    if (auditioning) {
      webAudioEngine.stop();
      setAuditioning(false);
      return;
    }
    const startMs = selection && selection.endMs - selection.startMs >= 20 ? selection.startMs : localPlayheadMs;
    const endMs = selection && selection.endMs - selection.startMs >= 20 ? selection.endMs : selectedClip.duration_ms;
    setAuditioning(true);
    void webAudioEngine.auditionClipRange(
      selectedClip,
      startMs,
      endMs,
      selectedTrack.gain_db,
      loopSel,
      (ms) => setLocalPlayheadMs(ms),
      () => setAuditioning(false),
    );
  };

  const handleAiPatch = async () => {
    if (!selectedClip || !selectedTrack || !selection || !patchText.trim()) return;
    setPatching(true);
    try {
      const targetDur = Math.max(200, selection.endMs - selection.startMs);
      const res = await api.patchTimelineClip(episodeId, {
        text: patchText.trim(),
        tts_plugin_id: patchPluginId || null,
        character_id: linkedLine?.character_id ?? null,
        emotion_tag: linkedLine?.emotion_tag ?? "neutral",
        speed_factor: linkedLine?.speed_factor ?? 1.0,
        target_duration_ms: targetDur,
      });
      const spliced = splicePatchedClipRange(
        timeline,
        selectedTrack.track_id,
        selectedClip.clip_id,
        selection.startMs,
        selection.endMs,
        res.media_asset,
        patchText.trim(),
        15,
      );
      onUpdateTimeline(spliced.timeline, true);
      onSelectClip(selectedTrack.track_id, spliced.patchClipId);
      setPatchOpen(false);
      setSelection(null);
      onFlash(`AI 局部补丁已贴回（${res.plugin_id} · 15ms 交叉淡化）`);
    } catch (err) {
      onFlash(err instanceof Error ? err.message : "局部重绘失败", true);
    } finally {
      setPatching(false);
    }
  };

  const hasRange = Boolean(selection && selection.endMs - selection.startMs >= 15);
  const trackAccent = TRACK_COLORS[selectedTrack?.track_type ?? "dialogue_main"] ?? "#22d3ee";
  const maxFadeMs = Math.max(100, Math.min(3000, Math.floor(clipDurMs / 2)));

  return (
    <div className="flex h-full min-h-0 flex-col bg-[#0b1019] text-slate-100">
      {/* Top Toolbar */}
      <div className="flex h-9 shrink-0 items-center justify-between gap-2 border-b border-[#1e293b] bg-[#0e1420] px-3 text-[11px]">
        <div className="flex min-w-0 items-center gap-2">
          <span
            className="inline-flex shrink-0 items-center gap-1 rounded px-1.5 py-0.5 font-medium"
            style={{ backgroundColor: hexToRgbaLocal(trackAccent, 0.18), color: trackAccent }}
          >
            <AudioWaveform className="h-3 w-3" />
            单轨精剪器
          </span>
          <span className="truncate font-medium text-white">
            {selectedClip ? clipDisplayName || "音频片段" : "请在上方时间轴选中任意片段"}
          </span>
          {selectedClip && (
            <span className="hidden shrink-0 font-mono text-[10px] text-slate-400 sm:inline">
              {selectedTrack?.name ?? ""} · {(selectedClip.duration_ms / 1000).toFixed(2)}s
            </span>
          )}
        </div>

        {selectedClip && (
          <div className="flex shrink-0 items-center gap-1.5">
            {/* Waveform / Spectrogram Switch */}
            <div className="flex items-center overflow-hidden rounded border border-[#2a2f3b] bg-[#0e1015] text-[10px]">
              <button
                type="button"
                onClick={() => setViewMode("waveform")}
                className={`inline-flex items-center gap-1 px-2 py-0.5 ${viewMode === "waveform" ? "bg-sky-500/25 text-sky-200" : "text-zinc-400 hover:text-white"}`}
              >
                <AudioWaveform className="h-2.5 w-2.5" /> 波形
              </button>
              <button
                type="button"
                onClick={() => setViewMode("spectrogram")}
                className={`inline-flex items-center gap-1 px-2 py-0.5 ${viewMode === "spectrogram" ? "bg-amber-500/25 text-amber-200" : "text-zinc-400 hover:text-white"}`}
              >
                <Activity className="h-2.5 w-2.5" /> 频谱
              </button>
            </div>

            {/* Fade Curve Selectors */}
            <div className="hidden items-center gap-1 text-[10px] text-zinc-400 lg:flex">
              <span>淡入</span>
              <select
                value={selectedClip.fade_in_curve ?? "s_curve"}
                onChange={(e) => patchClipFields({ fade_in_curve: e.target.value as FadeCurve })}
                className="rounded border border-[#2a2f3b] bg-[#0e1015] px-1 py-0.5 text-[10px] text-amber-200 outline-none"
              >
                {CURVE_OPTIONS.map((o) => <option key={o.value} value={o.value}>{o.label}</option>)}
              </select>
              <span>淡出</span>
              <select
                value={selectedClip.fade_out_curve ?? "s_curve"}
                onChange={(e) => patchClipFields({ fade_out_curve: e.target.value as FadeCurve })}
                className="rounded border border-[#2a2f3b] bg-[#0e1015] px-1 py-0.5 text-[10px] text-amber-200 outline-none"
              >
                {CURVE_OPTIONS.map((o) => <option key={o.value} value={o.value}>{o.label}</option>)}
              </select>
            </div>

            {/* Independent Zoom */}
            <button
              type="button"
              onClick={() => setZoom((z) => Math.max(1, Number((z / 1.6).toFixed(2))))}
              className="rounded border border-[#2a2f3b] bg-[#1a1d24] p-1 text-zinc-300 hover:text-white"
              title="缩小单轨视野"
            >
              <ZoomOut className="h-3 w-3" />
            </button>
            <span className="w-9 text-center font-mono text-[10px] text-zinc-400">{zoom.toFixed(1)}x</span>
            <button
              type="button"
              onClick={() => setZoom((z) => Math.min(40, Number((z * 1.6).toFixed(2))))}
              className="rounded border border-[#2a2f3b] bg-[#1a1d24] p-1 text-zinc-300 hover:text-white"
              title="放大至毫秒/字级视野"
            >
              <ZoomIn className="h-3 w-3" />
            </button>

            <button
              type="button"
              onClick={() => setLoopSel((v) => !v)}
              className={`rounded border p-1 ${loopSel ? "border-emerald-500/50 bg-emerald-500/20 text-emerald-300" : "border-[#2a2f3b] bg-[#1a1d24] text-zinc-400"}`}
              title="循环试听选区"
            >
              <Repeat className="h-3 w-3" />
            </button>
            <button
              type="button"
              onClick={handleAudition}
              className={`inline-flex h-6 items-center gap-1 rounded px-2 text-[10px] font-semibold ${auditioning ? "bg-rose-500 text-white" : "bg-emerald-500 text-zinc-950 hover:bg-emerald-400"}`}
            >
              {auditioning ? <Square className="h-2.5 w-2.5" /> : <Play className="h-2.5 w-2.5" />}
              {auditioning ? "停止" : hasRange ? "试听选区" : "试听"}
            </button>
          </div>
        )}

        <button
          type="button"
          onClick={onClose}
          className="rounded p-1 text-zinc-400 hover:bg-[#252934] hover:text-white"
          title="收起单轨精修 (E)"
        >
          <X className="h-3.5 w-3.5" />
        </button>
      </div>

      {!selectedClip ? (
        <div className="flex flex-1 items-center justify-center text-xs text-slate-500">
          点击时间轴上任意音频片段，或按 <kbd className="mx-1 rounded border border-[#243248] bg-[#0e1420] px-1.5 py-0.5 font-mono text-[10px] text-slate-300">E</kbd> 展开单轨精剪器
        </div>
      ) : (
        <div className="flex min-h-0 flex-1 overflow-hidden">
          {/* Left Fixed Precision Control Panel (Take / Gain Knob / Trim / Fade / Rate) */}
          <aside className="daw-scroll flex w-[252px] shrink-0 flex-col gap-3 overflow-y-auto border-r border-[#1e293b] bg-[#0e1420] p-3 text-[11px]">
            {/* Take Switcher Pills */}
            {linkedLine && linkedLine.takes.length > 0 && (
              <div className="space-y-1.5">
                <div className="text-[10px] font-medium text-slate-400">版本切换 (Take)</div>
                <div className="flex flex-wrap gap-1.5">
                  {linkedLine.takes.slice(0, 4).map((t, idx) => {
                    const active = t.take_id === linkedLine.active_take_id;
                    return (
                      <button
                        key={t.take_id}
                        type="button"
                        onClick={() => onSwitchTake?.(linkedLine.line_id, t)}
                        className={`rounded-md px-2.5 py-1 text-[10px] font-semibold transition ${
                          active
                            ? "bg-cyan-400 text-slate-950 shadow-[0_0_10px_rgba(34,211,238,0.3)]"
                            : "border border-[#243248] bg-[#131b2b] text-slate-300 hover:border-cyan-400/50 hover:text-white"
                        }`}
                      >
                        {active ? `✓ Take ${idx + 1}` : `Take ${idx + 1}`}
                      </button>
                    );
                  })}
                </div>
              </div>
            )}

            {/* Gain Rotary Knob + Live dB */}
            <div className="flex items-center gap-3 rounded-lg border border-[#1d283a] bg-[#090e17] px-2.5 py-2">
              <RotaryKnob
                value={selectedClip.gain_db}
                min={-24}
                max={12}
                step={0.5}
                defaultValue={0}
                bipolar
                size={38}
                accentColor={trackAccent}
                formatValue={(v) => `${v >= 0 ? "+" : ""}${v.toFixed(1)} dB`}
                onChange={(next) => patchClipFields({ gain_db: next })}
              />
              <div className="min-w-0">
                <div className="text-[10px] text-slate-400">片段增益</div>
                <div className="font-mono text-sm font-semibold text-white">
                  {selectedClip.gain_db >= 0 ? "+" : ""}
                  {selectedClip.gain_db.toFixed(1)} dB
                </div>
                <div className="text-[9px] text-slate-500">上下拖旋钮 · 双击归零</div>
              </div>
            </div>

            {/* Trim Timecode Readout */}
            <div className="space-y-1 text-[10px]">
              <div className="flex items-center justify-between text-slate-400">
                <span>起止时间</span>
                <span className="font-mono text-slate-200">
                  {formatTimecode(selectedClip.start_ms).slice(3, 11)} –{" "}
                  {formatTimecode(selectedClip.start_ms + selectedClip.duration_ms).slice(3, 11)}
                </span>
              </div>
            </div>

            {/* Fade In */}
            <div className="space-y-1">
              <div className="flex items-center justify-between text-[10px]">
                <span className="text-slate-400">
                  淡入：<span className="font-mono text-slate-100">{(selectedClip.fade_in_ms / 1000).toFixed(2)}s</span>
                </span>
                <div className="flex gap-0.5">
                  {CURVE_OPTIONS.map((o) => (
                    <button
                      key={o.value}
                      type="button"
                      onClick={() => patchClipFields({ fade_in_curve: o.value })}
                      className={`rounded px-1.5 py-0.5 text-[9px] ${
                        (selectedClip.fade_in_curve ?? "s_curve") === o.value
                          ? "bg-cyan-500/20 text-cyan-300"
                          : "text-slate-500 hover:text-slate-200"
                      }`}
                    >
                      {o.label}
                    </button>
                  ))}
                </div>
              </div>
              <input
                type="range"
                min={0}
                max={maxFadeMs}
                step={10}
                value={Math.min(maxFadeMs, selectedClip.fade_in_ms)}
                onChange={(e) => patchClipFields({ fade_in_ms: Number(e.target.value) })}
                className="h-1 w-full cursor-pointer accent-cyan-400"
              />
            </div>

            {/* Fade Out */}
            <div className="space-y-1">
              <div className="flex items-center justify-between text-[10px]">
                <span className="text-slate-400">
                  淡出：<span className="font-mono text-slate-100">{(selectedClip.fade_out_ms / 1000).toFixed(2)}s</span>
                </span>
                <div className="flex gap-0.5">
                  {CURVE_OPTIONS.map((o) => (
                    <button
                      key={o.value}
                      type="button"
                      onClick={() => patchClipFields({ fade_out_curve: o.value })}
                      className={`rounded px-1.5 py-0.5 text-[9px] ${
                        (selectedClip.fade_out_curve ?? "s_curve") === o.value
                          ? "bg-cyan-500/20 text-cyan-300"
                          : "text-slate-500 hover:text-slate-200"
                      }`}
                    >
                      {o.label}
                    </button>
                  ))}
                </div>
              </div>
              <input
                type="range"
                min={0}
                max={maxFadeMs}
                step={10}
                value={Math.min(maxFadeMs, selectedClip.fade_out_ms)}
                onChange={(e) => patchClipFields({ fade_out_ms: Number(e.target.value) })}
                className="h-1 w-full cursor-pointer accent-cyan-400"
              />
            </div>

            {/* Playback Rate */}
            <div className="space-y-1">
              <div className="flex items-center justify-between text-[10px] text-slate-400">
                <span>
                  语速：
                  <span className="font-mono text-slate-100">
                    {(selectedClip.playback_rate ?? 1).toFixed(2)}x
                  </span>
                </span>
                <button
                  type="button"
                  onClick={() => patchClipFields({ playback_rate: 1.0 })}
                  className="text-[9px] text-slate-500 hover:text-cyan-300"
                >
                  复位
                </button>
              </div>
              <input
                type="range"
                min={0.75}
                max={1.35}
                step={0.05}
                value={selectedClip.playback_rate ?? 1}
                onChange={(e) => patchClipFields({ playback_rate: Number(e.target.value) })}
                onDoubleClick={() => patchClipFields({ playback_rate: 1.0 })}
                className="h-1 w-full cursor-pointer accent-cyan-400"
              />
            </div>
          </aside>

          {/* Right High-DPI Waveform / Spectrogram Stage */}
          <div className="relative flex min-h-0 min-w-0 flex-1 flex-col">
          {/* Word / Subtitle Alignment Strip */}
          {wordSegments.length > 0 && (
            <div className="flex shrink-0 items-center gap-1 overflow-x-auto border-b border-[#1f232e] bg-[#0f1116] px-2 py-1">
              <span className="shrink-0 text-[9px] text-zinc-500">字词定位:</span>
              {wordSegments.map((seg, i) => {
                const active = selection && Math.abs(selection.startMs - seg.startMs) < 12 && Math.abs(selection.endMs - seg.endMs) < 12;
                return (
                  <button
                    key={`${seg.startIndex}-${i}`}
                    type="button"
                    onClick={() => {
                      setSelection({ startMs: seg.startMs, endMs: seg.endMs });
                      setLocalPlayheadMs(seg.startMs);
                      setPatchText(seg.text.replace(/[，。！？；：、]/g, ""));
                    }}
                    className={`shrink-0 rounded px-1.5 py-0.5 text-[10px] transition ${
                      seg.isError
                        ? "bg-rose-500/25 text-rose-200 ring-1 ring-rose-500/50"
                        : active
                          ? "bg-sky-500/30 text-white ring-1 ring-sky-400/60"
                          : "bg-[#181b22] text-zinc-300 hover:bg-[#222631]"
                    }`}
                  >
                    {seg.text}
                  </button>
                );
              })}
            </div>
          )}

          {/* Main High-DPI Waveform / Spectrogram Canvas */}
          <div ref={containerRef} className="relative min-h-0 flex-1 overflow-hidden">
            <canvas
              ref={canvasRef}
              style={{ width: "100%", height: "100%", cursor: "text" }}
              onPointerDown={handlePointerDown}
              onPointerMove={handlePointerMove}
              onPointerUp={handlePointerUp}
              onWheel={(e) => {
                if (e.ctrlKey || e.metaKey) {
                  e.preventDefault();
                  setZoom((z) => Math.max(1, Math.min(40, Number((z * (e.deltaY < 0 ? 1.25 : 0.8)).toFixed(2)))));
                } else if (zoom > 1) {
                  setScrollFrac((f) => Math.max(0, Math.min(1, f + (e.deltaY > 0 ? 0.08 : -0.08))));
                }
              }}
            />
            {loadingBuf && (
              <div className="pointer-events-none absolute right-3 top-6 inline-flex items-center gap-1.5 rounded bg-[#14171d]/90 px-2 py-1 text-[10px] text-sky-300">
                <Loader2 className="h-3 w-3 animate-spin" /> 解码精确波形中...
              </div>
            )}

            {/* Floating Selection Action Bar */}
            {hasRange && selection && (
              <div className="absolute bottom-2 left-1/2 z-20 flex -translate-x-1/2 flex-wrap items-center gap-1.5 rounded-xl border border-[#2f3646] bg-[#161922]/95 px-2.5 py-1.5 text-[11px] shadow-2xl backdrop-blur">
                <span className="font-mono text-[10px] text-sky-300">
                  {formatTimecode(selection.startMs).slice(3, 11)}–{formatTimecode(selection.endMs).slice(3, 11)}
                </span>
                <span className="h-3.5 w-px bg-[#2c3342]" />
                <button
                  type="button"
                  onClick={() => handleDipOrGain(-16, 10, "已压低气口 -16dB")}
                  className="inline-flex items-center gap-1 rounded bg-[#212633] px-2 py-1 text-zinc-100 hover:bg-sky-500/25 hover:text-sky-200"
                >
                  <Volume1 className="h-3 w-3 text-sky-400" /> 压低气口 (-16dB)
                </button>
                <button
                  type="button"
                  onClick={() => handleDipOrGain(-60, 5, "已静音选区 (5ms 斜坡)")}
                  className="inline-flex items-center gap-1 rounded bg-[#212633] px-2 py-1 text-zinc-100 hover:bg-rose-500/25 hover:text-rose-200"
                >
                  <VolumeX className="h-3 w-3 text-rose-400" /> 静音
                </button>
                <button
                  type="button"
                  onClick={handleRippleCut}
                  className="inline-flex items-center gap-1 rounded bg-[#212633] px-2 py-1 text-zinc-100 hover:bg-amber-500/25 hover:text-amber-200"
                >
                  <Scissors className="h-3 w-3 text-amber-400" /> 波纹切除
                </button>
                <button
                  type="button"
                  onClick={() => { setGainPopoverOpen((v) => !v); setPatchOpen(false); }}
                  className="inline-flex items-center gap-1 rounded bg-[#212633] px-2 py-1 text-zinc-100 hover:bg-emerald-500/25 hover:text-emerald-200"
                >
                  <SlidersHorizontal className="h-3 w-3 text-emerald-400" /> 区间增益
                </button>
                <button
                  type="button"
                  onClick={() => {
                    setPatchOpen((v) => !v);
                    setGainPopoverOpen(false);
                    if (!patchText && linkedLine) setPatchText(stripPromptDirective(linkedLine.text).slice(0, 36));
                  }}
                  className="inline-flex items-center gap-1 rounded bg-violet-500/25 px-2 py-1 font-medium text-violet-200 ring-1 ring-violet-500/40 hover:bg-violet-500/40"
                >
                  <Sparkles className="h-3 w-3" /> AI 局部重绘/补丁
                </button>

                {gainPopoverOpen && (
                  <div className="flex items-center gap-1.5 rounded-lg border border-emerald-500/35 bg-[#101319] px-2 py-1">
                    <input
                      type="range"
                      min={-18}
                      max={12}
                      step={0.5}
                      value={gainAdjustDb}
                      onChange={(e) => setGainAdjustDb(Number(e.target.value))}
                      className="w-20 accent-emerald-400"
                    />
                    <span className="w-11 font-mono text-[10px] text-emerald-300">
                      {gainAdjustDb >= 0 ? "+" : ""}{gainAdjustDb.toFixed(1)}dB
                    </span>
                    <button
                      type="button"
                      onClick={() => { handleDipOrGain(gainAdjustDb, 8, `已应用区间增益 ${gainAdjustDb}dB`); setGainPopoverOpen(false); }}
                      className="rounded bg-emerald-500 px-1.5 py-0.5 text-[10px] font-semibold text-zinc-950"
                    >
                      应用
                    </button>
                  </div>
                )}

                {patchOpen && (
                  <div className="flex flex-wrap items-center gap-1.5 rounded-lg border border-violet-500/40 bg-[#101319] px-2 py-1">
                    <input
                      className="w-40 rounded border border-[#2a2f3b] bg-[#0b0d11] px-2 py-0.5 text-[10px] text-zinc-100 outline-none"
                      placeholder="输入需重合成的局部台词..."
                      value={patchText}
                      onChange={(e) => setPatchText(e.target.value)}
                    />
                    <select
                      value={patchPluginId}
                      onChange={(e) => setPatchPluginId(e.target.value)}
                      className="rounded border border-[#2a2f3b] bg-[#0b0d11] px-1.5 py-0.5 text-[10px] text-zinc-200 outline-none"
                    >
                      {ttsPlugins.map((p) => (
                        <option key={p.plugin_id} value={p.plugin_id}>{p.name}</option>
                      ))}
                    </select>
                    <button
                      type="button"
                      disabled={patching || !patchText.trim()}
                      onClick={() => void handleAiPatch()}
                      className="inline-flex items-center gap-1 rounded bg-violet-500 px-2 py-0.5 text-[10px] font-semibold text-white disabled:opacity-50"
                    >
                      {patching && <Loader2 className="h-2.5 w-2.5 animate-spin" />}
                      生成补丁
                    </button>
                  </div>
                )}
              </div>
            )}
          </div>

          {/* Horizontal Scroll Bar when zoomed */}
          {zoom > 1 && (
            <div className="flex h-4 shrink-0 items-center gap-2 border-t border-[#1e293b] bg-[#0b1019] px-2 text-[9px] text-slate-500">
              <span>位置</span>
              <input
                type="range"
                min={0}
                max={1}
                step={0.005}
                value={scrollFrac}
                onChange={(e) => setScrollFrac(Number(e.target.value))}
                className="h-1 flex-1 accent-cyan-400"
              />
              <span className="font-mono">{(winStartMs / 1000).toFixed(2)}s–{(winEndMs / 1000).toFixed(2)}s</span>
              <span className="hidden sm:inline">· 按住 Alt 拖拽滑移素材 (Slip)</span>
            </div>
          )}
          </div>
        </div>
      )}
    </div>
  );
}
