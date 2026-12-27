import type {
  AudioClip,
  FadeCurve,
  PanEnvelopePoint,
  TimelineJSON,
  TimelineTrack,
  VolumeEnvelopePoint,
} from "@voxstudio/contracts";

import { evaluateFadeShape } from "./clipEditorUtils";

export function dbToGain(db: number): number {
  if (db <= -60) return 0;
  return Math.pow(10, db / 20);
}

export function gainToDb(gain: number): number {
  if (gain <= 0.0001) return -60;
  return 20 * Math.log10(gain);
}

/**
 * Piecewise-linear dB envelope evaluation matching `apply_volume_envelope` in
 * `workers/media/vox_media_worker/dsp.py`.
 */
export function evaluateEnvelopeDb(
  points: readonly VolumeEnvelopePoint[] | undefined,
  localMs: number,
): number {
  if (!points || points.length === 0) return 0;
  const sorted =
    points.length === 1
      ? points
      : [...points].sort((a, b) => a.offset_ms - b.offset_ms);
  const first = sorted[0]!;
  if (localMs <= first.offset_ms) return first.gain_db;
  const last = sorted[sorted.length - 1]!;
  if (localMs >= last.offset_ms) return last.gain_db;

  for (let i = 0; i < sorted.length - 1; i++) {
    const a = sorted[i]!;
    const b = sorted[i + 1]!;
    if (localMs >= a.offset_ms && localMs <= b.offset_ms) {
      const span = b.offset_ms - a.offset_ms;
      if (span <= 0) return b.gain_db;
      const t = (localMs - a.offset_ms) / span;
      return a.gain_db + (b.gain_db - a.gain_db) * t;
    }
  }
  return last.gain_db;
}

/**
 * Fade factor with selectable curve shapes matching `apply_zero_crossing_fades` in `dsp.py`.
 */
export function evaluateFadeFactor(
  localMs: number,
  durationMs: number,
  fadeInMs: number,
  fadeOutMs: number,
  fadeInCurve: FadeCurve = "s_curve",
  fadeOutCurve: FadeCurve = "s_curve",
): number {
  const dur = Math.max(1, durationMs);
  const fi = Math.max(0, Math.min(dur / 2, fadeInMs));
  const fo = Math.max(0, Math.min(dur / 2, fadeOutMs));
  let factor = 1.0;
  if (fi > 0 && localMs < fi) {
    factor *= evaluateFadeShape(localMs / fi, fadeInCurve, false);
  }
  if (fo > 0 && localMs > dur - fo) {
    factor *= evaluateFadeShape((localMs - (dur - fo)) / fo, fadeOutCurve, true);
  }
  return factor;
}

/**
 * Combined linear amplitude multiplier for real-time waveform display and preview.
 */
export function evaluateClipLinearGain(
  clip: Pick<
    AudioClip,
    "gain_db" | "duration_ms" | "fade_in_ms" | "fade_out_ms" | "volume_envelope" | "fade_in_curve" | "fade_out_curve"
  >,
  localMs: number,
  trackGainDb = 0,
): number {
  const envDb = evaluateEnvelopeDb(clip.volume_envelope, localMs);
  const baseLin = dbToGain(clip.gain_db + envDb + trackGainDb);
  return (
    baseLin *
    evaluateFadeFactor(
      localMs,
      clip.duration_ms,
      clip.fade_in_ms,
      clip.fade_out_ms,
      clip.fade_in_curve ?? "s_curve",
      clip.fade_out_curve ?? "s_curve",
    )
  );
}

/**
 * Piecewise-linear pan envelope evaluation (`-1.0` Left to `+1.0` Right).
 */
export function evaluatePanEnvelope(
  points: readonly PanEnvelopePoint[] | undefined,
  localMs: number,
): number {
  if (!points || points.length === 0) return 0;
  const sorted =
    points.length === 1
      ? points
      : [...points].sort((a, b) => a.offset_ms - b.offset_ms);
  const first = sorted[0]!;
  if (localMs <= first.offset_ms) return first.pan;
  const last = sorted[sorted.length - 1]!;
  if (localMs >= last.offset_ms) return last.pan;

  for (let i = 0; i < sorted.length - 1; i++) {
    const a = sorted[i]!;
    const b = sorted[i + 1]!;
    if (localMs >= a.offset_ms && localMs <= b.offset_ms) {
      const span = b.offset_ms - a.offset_ms;
      if (span <= 0) return b.pan;
      const t = (localMs - a.offset_ms) / span;
      return a.pan + (b.pan - a.pan) * t;
    }
  }
  return last.pan;
}

export function buildClipPanCurve(
  clip: Pick<AudioClip, "pan" | "duration_ms" | "pan_envelope">,
  skippedMs: number,
  playDurS: number,
): Float32Array {
  const safeDurS = Math.max(0.02, playDurS);
  const sampleCount = Math.max(32, Math.min(1024, Math.ceil(safeDurS * 60)));
  const curve = new Float32Array(sampleCount);
  const basePan = clip.pan ?? 0;
  for (let i = 0; i < sampleCount; i++) {
    const tS = (i / (sampleCount - 1)) * safeDurS;
    const localMs = skippedMs + tS * 1000;
    const p = basePan + evaluatePanEnvelope(clip.pan_envelope, localMs);
    curve[i] = Math.max(-1, Math.min(1, Number.isFinite(p) ? p : 0));
  }
  return curve;
}

export interface ClipOverlapInterval {
  prevClipId: string;
  nextClipId: string;
  startMs: number;
  endMs: number;
  durationMs: number;
}

/**
 * Identify same-track overlapping clip pairs for automatic equal-power X crossfades.
 */
export function computeSameTrackOverlaps(
  clips: readonly AudioClip[],
): ClipOverlapInterval[] {
  if (clips.length < 2) return [];
  const sorted = [...clips].sort((a, b) =>
    a.start_ms !== b.start_ms ? a.start_ms - b.start_ms : a.clip_id.localeCompare(b.clip_id),
  );
  const out: ClipOverlapInterval[] = [];
  for (let i = 0; i < sorted.length - 1; i++) {
    const prev = sorted[i]!;
    const next = sorted[i + 1]!;
    const prevEnd = prev.start_ms + prev.duration_ms;
    if (prevEnd > next.start_ms) {
      const endMs = Math.min(prevEnd, next.start_ms + next.duration_ms);
      const durationMs = endMs - next.start_ms;
      if (durationMs > 2) {
        out.push({
          prevClipId: prev.clip_id,
          nextClipId: next.clip_id,
          startMs: next.start_ms,
          endMs,
          durationMs,
        });
      }
    }
  }
  return out;
}

/**
 * Build a click-free gain automation curve for Web Audio `setValueCurveAtTime`.
 * Guarantees `curve[0] === 0` and `curve[N - 1] === 0` even when playback starts
 * mid-clip (`skippedMs > 0`) or when clip fades are set to 0ms.
 * Optionally layers equal-power crossfade `sin`/`cos` multipliers for overlaps.
 */
export function buildClipGainCurve(
  clip: Pick<AudioClip, "gain_db" | "duration_ms" | "fade_in_ms" | "fade_out_ms" | "volume_envelope">,
  skippedMs: number,
  playDurS: number,
  declickS = 0.015,
  crossfadeInMs = 0,
  crossfadeOutMs = 0,
): Float32Array {
  const safeDurS = Math.max(0.02, playDurS);
  const sampleCount = Math.max(64, Math.min(2048, Math.ceil(safeDurS * 120)));
  const curve = new Float32Array(sampleCount);
  const effDeclickS = Math.min(declickS, safeDurS * 0.25);

  for (let i = 0; i < sampleCount; i++) {
    const frac = i / (sampleCount - 1);
    const tS = frac * safeDurS;
    const localMs = skippedMs + tS * 1000;
    let g = evaluateClipLinearGain(clip, localMs, 0);

    // Equal-power crossfade at overlap boundaries (cos^2 + sin^2 === 1)
    if (crossfadeInMs > 1 && localMs < crossfadeInMs) {
      const r = Math.max(0, Math.min(1, localMs / crossfadeInMs));
      g *= Math.sin(r * (Math.PI / 2));
    }
    if (crossfadeOutMs > 1 && localMs > clip.duration_ms - crossfadeOutMs) {
      const r = Math.max(0, Math.min(1, (localMs - (clip.duration_ms - crossfadeOutMs)) / crossfadeOutMs));
      g *= Math.cos(r * (Math.PI / 2));
    }

    if (effDeclickS > 0 && tS < effDeclickS) {
      const r = tS / effDeclickS;
      g *= 0.5 * (1 - Math.cos(Math.PI * r));
    }
    const remS = safeDurS - tS;
    if (effDeclickS > 0 && remS < effDeclickS) {
      const r = remS / effDeclickS;
      g *= 0.5 * (1 - Math.cos(Math.PI * r));
    }

    curve[i] = Number.isFinite(g) ? Math.max(0, g) : 0;
  }

  curve[0] = 0;
  curve[sampleCount - 1] = 0;
  return curve;
}

/**
 * Build a smooth raised-cosine de-click curve for single-asset audition playback.
 */
export function buildDeclickCurve(durationS: number, declickS = 0.015): Float32Array {
  const safeDurS = Math.max(0.02, durationS);
  const sampleCount = Math.max(64, Math.min(2048, Math.ceil(safeDurS * 120)));
  const curve = new Float32Array(sampleCount);
  const effDeclickS = Math.min(declickS, safeDurS * 0.25);

  for (let i = 0; i < sampleCount; i++) {
    const tS = (i / (sampleCount - 1)) * safeDurS;
    let g = 1;
    if (effDeclickS > 0 && tS < effDeclickS) {
      g *= 0.5 * (1 - Math.cos(Math.PI * (tS / effDeclickS)));
    }
    const remS = safeDurS - tS;
    if (effDeclickS > 0 && remS < effDeclickS) {
      g *= 0.5 * (1 - Math.cos(Math.PI * (remS / effDeclickS)));
    }
    curve[i] = g;
  }
  curve[0] = 0;
  curve[sampleCount - 1] = 0;
  return curve;
}

/**
 * Compute real-time lookahead BGM auto-ducking curve matching backend `dsp.py`.
 */
export function buildLookaheadDuckingCurve(
  timeline: TimelineJSON,
  bgmTrack: TimelineTrack,
  fromMs: number,
  totalPlayMs: number,
  stepMs = 20,
): Float32Array {
  const cfg = bgmTrack.auto_ducking;
  const n = Math.max(2, Math.min(4096, Math.ceil(Math.max(stepMs, totalPlayMs) / stepMs) + 1));
  const curve = new Float32Array(n);
  if (!cfg || !cfg.enabled) {
    curve.fill(1.0);
    return curve;
  }

  const anySolo = timeline.tracks.some((t) => t.solo);
  const triggerIds = new Set(cfg.trigger_track_ids ?? []);
  const triggerSpans: Array<[number, number]> = [];

  for (const track of timeline.tracks) {
    const isAudible = anySolo ? track.solo : !track.muted;
    if (!isAudible || track.track_id === bgmTrack.track_id) continue;
    const isTrigger =
      triggerIds.size > 0
        ? triggerIds.has(track.track_id)
        : track.track_type === "dialogue_main" || track.track_type === "dialogue_overlap";
    if (!isTrigger) continue;
    for (const clip of track.clips) {
      const start = clip.start_ms - cfg.lookahead_ms;
      const end = clip.start_ms + clip.duration_ms;
      triggerSpans.push([start, end]);
    }
  }

  if (triggerSpans.length === 0) {
    curve.fill(1.0);
    return curve;
  }

  const duckLin = dbToGain(cfg.duck_db);
  const attackMs = Math.max(5, cfg.attack_ms);
  const releaseMs = Math.max(10, cfg.release_ms);
  let curGain = 1.0;

  for (let i = 0; i < n; i++) {
    const tMs = fromMs + (i / (n - 1)) * totalPlayMs;
    const active = triggerSpans.some(([s, e]) => tMs >= s && tMs <= e);
    const target = active ? duckLin : 1.0;
    const coeff = active ? Math.min(1, stepMs / attackMs) : Math.min(1, stepMs / releaseMs);
    curGain = curGain + (target - curGain) * coeff;
    curve[i] = Math.max(0.01, Math.min(1.0, curGain));
  }
  return curve;
}

export function formatTimecode(ms: number): string {
  const clamped = Math.max(0, Math.round(ms));
  const totalSec = Math.floor(clamped / 1000);
  const minutes = Math.floor(totalSec / 60);
  const seconds = totalSec % 60;
  const millis = clamped % 1000;
  return `${String(minutes).padStart(2, "0")}:${String(seconds).padStart(2, "0")}.${String(millis).padStart(3, "0")}`;
}
