import type { AudioClip, VolumeEnvelopePoint } from "@voxstudio/contracts";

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
 * Raised-cosine fade factor matching `apply_zero_crossing_fades` in `dsp.py`.
 */
export function evaluateFadeFactor(
  localMs: number,
  durationMs: number,
  fadeInMs: number,
  fadeOutMs: number,
): number {
  const dur = Math.max(1, durationMs);
  const fi = Math.max(0, Math.min(dur / 2, fadeInMs));
  const fo = Math.max(0, Math.min(dur / 2, fadeOutMs));
  let factor = 1.0;
  if (fi > 0 && localMs < fi) {
    const t = Math.max(0, Math.min(1, localMs / fi));
    factor *= 0.5 * (1 - Math.cos(Math.PI * t));
  }
  if (fo > 0 && localMs > dur - fo) {
    const t = Math.max(0, Math.min(1, (localMs - (dur - fo)) / fo));
    factor *= 0.5 * (1 + Math.cos(Math.PI * t));
  }
  return factor;
}

/**
 * Combined linear amplitude multiplier for real-time waveform display and preview.
 */
export function evaluateClipLinearGain(
  clip: Pick<AudioClip, "gain_db" | "duration_ms" | "fade_in_ms" | "fade_out_ms" | "volume_envelope">,
  localMs: number,
  trackGainDb = 0,
): number {
  const envDb = evaluateEnvelopeDb(clip.volume_envelope, localMs);
  const baseLin = dbToGain(clip.gain_db + envDb + trackGainDb);
  return baseLin * evaluateFadeFactor(localMs, clip.duration_ms, clip.fade_in_ms, clip.fade_out_ms);
}

/**
 * Build a click-free gain automation curve for Web Audio `setValueCurveAtTime`.
 * Guarantees `curve[0] === 0` and `curve[N - 1] === 0` even when playback starts
 * mid-clip (`skippedMs > 0`) or when clip fades are set to 0ms.
 */
export function buildClipGainCurve(
  clip: Pick<AudioClip, "gain_db" | "duration_ms" | "fade_in_ms" | "fade_out_ms" | "volume_envelope">,
  skippedMs: number,
  playDurS: number,
  declickS = 0.015,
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

export function formatTimecode(ms: number): string {
  const clamped = Math.max(0, Math.round(ms));
  const totalSec = Math.floor(clamped / 1000);
  const minutes = Math.floor(totalSec / 60);
  const seconds = totalSec % 60;
  const millis = clamped % 1000;
  return `${String(minutes).padStart(2, "0")}:${String(seconds).padStart(2, "0")}.${String(millis).padStart(3, "0")}`;
}
