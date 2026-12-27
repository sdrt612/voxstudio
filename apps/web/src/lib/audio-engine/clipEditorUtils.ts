import type {
  AudioClip,
  FadeCurve,
  MediaAsset,
  QAReport,
  TimelineJSON,
  VolumeEnvelopePoint,
} from "@voxstudio/contracts";

// ---------------------------------------------------------------------------
// Prompt / Pure Dialogue Separation (mirrors backend canvas_compiler.py)
// ---------------------------------------------------------------------------

const DIRECTIVE_MARKERS = [
  "不要生成背景配乐",
  "【角色声线锁定】",
  "【情绪基调参考",
  "【场景：",
] as const;

const REF_TOKEN_RE = /\{\{(?:char|res):[^}]+\}\}/g;
const LINE_SPEAKER_RE = /^([^：:\n（(]{1,18})(?:（[^）]*）|\([^)]*\))?[：:]\s*(.+)$/;

export function hasPromptDirective(text: string | null | undefined): boolean {
  if (!text) return false;
  return DIRECTIVE_MARKERS.some((m) => text.includes(m)) || text.includes("{{char:");
}

export function stripPromptDirective(text: string | null | undefined): string {
  if (!text) return "";
  const raw = text.trim();
  if (!hasPromptDirective(raw)) return raw;
  const kept: string[] = [];
  for (const line of raw.split(/\r?\n/)) {
    const s = line.trim();
    if (!s) continue;
    if (DIRECTIVE_MARKERS.some((m) => s.includes(m))) continue;
    if (s.startsWith("（音效：") || s.startsWith("(音效:") || s.startsWith("【音效：")) continue;
    const cleaned = s.replace(REF_TOKEN_RE, "").trim();
    if (!cleaned) continue;
    const m = LINE_SPEAKER_RE.exec(cleaned);
    if (m) kept.push(`${m[1]!.trim()}：${m[2]!.trim()}`);
    else kept.push(cleaned);
  }
  return kept.join("\n").trim();
}

export function splitPromptAndDialogue(text: string | null | undefined): {
  promptDirective: string;
  dialogue: string;
} {
  const raw = (text ?? "").trim();
  if (!raw) return { promptDirective: "", dialogue: "" };
  if (hasPromptDirective(raw)) {
    return { promptDirective: raw, dialogue: stripPromptDirective(raw) };
  }
  return { promptDirective: "", dialogue: raw };
}

// ---------------------------------------------------------------------------
// Fade Curve Shapes (matching workers/media/vox_media_worker/dsp.py)
// ---------------------------------------------------------------------------

export function evaluateFadeShape(tRaw: number, curve: FadeCurve = "s_curve", isFadeOut = false): number {
  const t = Math.max(0, Math.min(1, tRaw));
  if (curve === "linear") {
    return isFadeOut ? 1 - t : t;
  }
  if (curve === "exponential") {
    return isFadeOut ? Math.pow(1 - t, 2.2) : Math.pow(t, 2.2);
  }
  // Raised-cosine equal-power-feeling S-curve (default)
  return isFadeOut ? 0.5 * (1 + Math.cos(Math.PI * t)) : 0.5 * (1 - Math.cos(Math.PI * t));
}

// ---------------------------------------------------------------------------
// Non-Destructive Range EDL Helpers
// ---------------------------------------------------------------------------

function evalPiecewiseDb(sorted: readonly VolumeEnvelopePoint[], offsetMs: number): number {
  if (sorted.length === 0) return 0;
  const first = sorted[0]!;
  if (offsetMs <= first.offset_ms) return first.gain_db;
  const last = sorted[sorted.length - 1]!;
  if (offsetMs >= last.offset_ms) return last.gain_db;
  for (let i = 0; i < sorted.length - 1; i++) {
    const a = sorted[i]!;
    const b = sorted[i + 1]!;
    if (offsetMs >= a.offset_ms && offsetMs <= b.offset_ms) {
      const span = b.offset_ms - a.offset_ms;
      if (span <= 0) return b.gain_db;
      return a.gain_db + (b.gain_db - a.gain_db) * ((offsetMs - a.offset_ms) / span);
    }
  }
  return last.gain_db;
}

/**
 * Insert a smooth 4-point non-destructive gain dip/boost across `[selStartMs, selEndMs]`
 * without disturbing points outside `[selStartMs - rampMs, selEndMs + rampMs]`.
 */
export function applyRangeGainDip(
  envelope: readonly VolumeEnvelopePoint[],
  clipDurationMs: number,
  selStartMs: number,
  selEndMs: number,
  deltaDb: number,
  rampMs = 8,
): VolumeEnvelopePoint[] {
  const dur = Math.max(10, Math.round(clipDurationMs));
  const s = Math.max(0, Math.min(dur - 2, Math.round(Math.min(selStartMs, selEndMs))));
  const e = Math.max(s + 2, Math.min(dur, Math.round(Math.max(selStartMs, selEndMs))));
  const effRamp = Math.max(2, Math.min(rampMs, Math.floor((e - s) / 2)));

  const pre = Math.max(0, s - effRamp);
  const post = Math.min(dur, e + effRamp);
  const sorted = [...envelope].sort((a, b) => a.offset_ms - b.offset_ms);

  const kept = sorted.filter((p) => p.offset_ms < pre || p.offset_ms > post);
  const basePre = evalPiecewiseDb(sorted, pre);
  const baseStart = evalPiecewiseDb(sorted, s);
  const baseEnd = evalPiecewiseDb(sorted, e);
  const basePost = evalPiecewiseDb(sorted, post);

  const clampDb = (db: number) => Math.max(-60, Math.min(18, Math.round(db * 10) / 10));
  const injected: VolumeEnvelopePoint[] = [
    { offset_ms: pre, gain_db: clampDb(basePre) },
    { offset_ms: s, gain_db: clampDb(deltaDb <= -55 ? -60 : baseStart + deltaDb) },
    { offset_ms: e, gain_db: clampDb(deltaDb <= -55 ? -60 : baseEnd + deltaDb) },
    { offset_ms: post, gain_db: clampDb(basePost) },
  ];

  // Deduplicate exact offset_ms collisions preferring later injected boundaries
  const merged = [...kept, ...injected].sort((a, b) => a.offset_ms - b.offset_ms);
  const deduped: VolumeEnvelopePoint[] = [];
  for (const pt of merged) {
    const prev = deduped[deduped.length - 1];
    if (prev && prev.offset_ms === pt.offset_ms) {
      deduped[deduped.length - 1] = pt;
    } else {
      deduped.push(pt);
    }
  }
  return deduped;
}

function makeSubClipId(baseId: string, suffix: string): string {
  return `${baseId.slice(0, 14)}-${suffix}-${Math.random().toString(36).slice(2, 6)}`;
}

/**
 * Non-destructively remove `[selStartMs, selEndMs]` inside a clip, closing the gap
 * (rippling downstream clips when `track_type === "dialogue_main"` and timeline is magnetic),
 * and applying zero-crossing micro fades at the splice seam.
 */
export function rippleCutClipRange(
  timeline: TimelineJSON,
  trackId: string,
  clipId: string,
  selStartMs: number,
  selEndMs: number,
  crossfadeMs = 10,
): { timeline: TimelineJSON; selectedClipId: string | null } {
  const track = timeline.tracks.find((t) => t.track_id === trackId);
  const clip = track?.clips.find((c) => c.clip_id === clipId);
  if (!track || !clip) return { timeline, selectedClipId: clipId };

  const dur = clip.duration_ms;
  const s = Math.max(0, Math.min(dur, Math.round(Math.min(selStartMs, selEndMs))));
  const e = Math.max(s, Math.min(dur, Math.round(Math.max(selStartMs, selEndMs))));
  const cutLen = e - s;
  if (cutLen < 20) return { timeline, selectedClipId: clipId };

  const rate = clip.playback_rate ?? 1;
  const fade = Math.max(5, Math.min(50, Math.round(crossfadeMs)));
  const keepLeft = s >= 40;
  const keepRight = dur - e >= 40;

  const replacement: AudioClip[] = [];
  if (keepLeft) {
    replacement.push({
      ...clip,
      clip_id: makeSubClipId(clip.clip_id, "L"),
      duration_ms: s,
      fade_in_ms: Math.min(clip.fade_in_ms, Math.floor(s / 2)),
      fade_out_ms: Math.min(fade, Math.floor(s / 2)),
      fade_out_curve: "s_curve",
      volume_envelope: clip.volume_envelope
        .filter((p) => p.offset_ms <= s)
        .map((p) => ({ ...p })),
      pan_envelope: (clip.pan_envelope ?? [])
        .filter((p) => p.offset_ms <= s)
        .map((p) => ({ ...p })),
    });
  }
  if (keepRight) {
    const rightDur = dur - e;
    const rightStart = keepLeft ? clip.start_ms + s : clip.start_ms;
    replacement.push({
      ...clip,
      clip_id: makeSubClipId(clip.clip_id, "R"),
      start_ms: rightStart,
      duration_ms: rightDur,
      source_offset_ms: Math.max(0, Math.round(clip.source_offset_ms + e * rate)),
      fade_in_ms: Math.min(fade, Math.floor(rightDur / 2)),
      fade_in_curve: "s_curve",
      fade_out_ms: Math.min(clip.fade_out_ms, Math.floor(rightDur / 2)),
      volume_envelope: clip.volume_envelope
        .filter((p) => p.offset_ms >= e)
        .map((p) => ({ offset_ms: p.offset_ms - e, gain_db: p.gain_db })),
      pan_envelope: (clip.pan_envelope ?? [])
        .filter((p) => p.offset_ms >= e)
        .map((p) => ({ offset_ms: p.offset_ms - e, pan: p.pan })),
    });
  }

  const clipEndMs = clip.start_ms + dur;
  const shouldRipple = timeline.is_magnetic && track.track_type === "dialogue_main";
  const actualRemovedMs = shouldRipple
    ? clipEndMs - (replacement.length > 0 ? Math.max(...replacement.map((c) => c.start_ms + c.duration_ms)) : clip.start_ms)
    : 0;

  const nextTracks = timeline.tracks.map((t) => {
    if (t.track_id !== trackId) return t;
    const nextClips: AudioClip[] = [];
    for (const c of t.clips) {
      if (c.clip_id === clipId) {
        nextClips.push(...replacement);
      } else if (actualRemovedMs > 0 && c.start_ms >= clipEndMs) {
        nextClips.push({ ...c, start_ms: Math.max(0, c.start_ms - actualRemovedMs) });
      } else {
        nextClips.push(c);
      }
    }
    return { ...t, clips: nextClips.sort((a, b) => a.start_ms - b.start_ms) };
  });

  return {
    timeline: { ...timeline, tracks: nextTracks },
    selectedClipId: replacement[0]?.clip_id ?? null,
  };
}

/**
 * Replace `[selStartMs, selEndMs]` inside a clip with a newly synthesized patch asset,
 * applying crossfade overlaps at both seams and shifting downstream clips by duration delta.
 */
export function splicePatchedClipRange(
  timeline: TimelineJSON,
  trackId: string,
  clipId: string,
  selStartMs: number,
  selEndMs: number,
  patchAsset: Pick<MediaAsset, "media_asset_id" | "duration_ms" | "name">,
  patchLabel: string,
  crossfadeMs = 15,
): { timeline: TimelineJSON; patchClipId: string } {
  const track = timeline.tracks.find((t) => t.track_id === trackId);
  const clip = track?.clips.find((c) => c.clip_id === clipId);
  if (!track || !clip) return { timeline, patchClipId: clipId };

  const dur = clip.duration_ms;
  const s = Math.max(0, Math.min(dur, Math.round(Math.min(selStartMs, selEndMs))));
  const e = Math.max(s, Math.min(dur, Math.round(Math.max(selStartMs, selEndMs))));
  const rate = clip.playback_rate ?? 1;
  const fade = Math.max(8, Math.min(60, Math.round(crossfadeMs)));
  const patchDur = Math.max(120, Math.round(patchAsset.duration_ms || e - s || 500));
  const deltaMs = patchDur - (e - s);

  const pieces: AudioClip[] = [];
  if (s >= 40) {
    pieces.push({
      ...clip,
      clip_id: makeSubClipId(clip.clip_id, "pre"),
      duration_ms: s,
      fade_in_ms: Math.min(clip.fade_in_ms, Math.floor(s / 2)),
      fade_out_ms: Math.min(fade, Math.floor(s / 2)),
      fade_out_curve: "s_curve",
      volume_envelope: clip.volume_envelope
        .filter((p) => p.offset_ms <= s)
        .map((p) => ({ ...p })),
    });
  }

  const patchClipId = makeSubClipId(clip.clip_id, "patch");
  const patchClip: AudioClip = {
    clip_id: patchClipId,
    media_asset_id: patchAsset.media_asset_id,
    display_label: `补丁 · ${patchLabel.slice(0, 22)}`,
    linked_line_id: clip.linked_line_id,
    start_ms: clip.start_ms + s,
    duration_ms: patchDur,
    source_offset_ms: 0,
    gain_db: clip.gain_db,
    pan: clip.pan ?? 0,
    playback_rate: 1,
    fade_in_ms: Math.min(fade, Math.floor(patchDur / 2)),
    fade_out_ms: Math.min(fade, Math.floor(patchDur / 2)),
    fade_in_curve: "s_curve",
    fade_out_curve: "s_curve",
    volume_envelope: [],
    pan_envelope: [],
    effect_chain: [...clip.effect_chain],
    source_node_id: clip.source_node_id ?? null,
    group_id: clip.group_id ?? null,
  };
  pieces.push(patchClip);

  if (dur - e >= 40) {
    const rightDur = dur - e;
    pieces.push({
      ...clip,
      clip_id: makeSubClipId(clip.clip_id, "post"),
      start_ms: Math.max(0, clip.start_ms + e + deltaMs),
      duration_ms: rightDur,
      source_offset_ms: Math.max(0, Math.round(clip.source_offset_ms + e * rate)),
      fade_in_ms: Math.min(fade, Math.floor(rightDur / 2)),
      fade_in_curve: "s_curve",
      fade_out_ms: Math.min(clip.fade_out_ms, Math.floor(rightDur / 2)),
      volume_envelope: clip.volume_envelope
        .filter((p) => p.offset_ms >= e)
        .map((p) => ({ offset_ms: p.offset_ms - e, gain_db: p.gain_db })),
    });
  }

  const clipEndMs = clip.start_ms + dur;
  const shiftDownstream = timeline.is_magnetic && track.track_type === "dialogue_main" ? deltaMs : 0;

  const nextTracks = timeline.tracks.map((t) => {
    if (t.track_id !== trackId) return t;
    const nextClips: AudioClip[] = [];
    for (const c of t.clips) {
      if (c.clip_id === clipId) {
        nextClips.push(...pieces);
      } else if (shiftDownstream !== 0 && c.start_ms >= clipEndMs) {
        nextClips.push({ ...c, start_ms: Math.max(0, c.start_ms + shiftDownstream) });
      } else {
        nextClips.push(c);
      }
    }
    return { ...t, clips: nextClips.sort((a, b) => a.start_ms - b.start_ms) };
  });

  return { timeline: { ...timeline, tracks: nextTracks }, patchClipId };
}

// ---------------------------------------------------------------------------
// Proportional Word / Subtitle Alignment Strip
// ---------------------------------------------------------------------------

export interface AlignmentSegment {
  text: string;
  startMs: number;
  endMs: number;
  isError: boolean;
  startIndex: number;
  endIndex: number;
}

export function computeWordAlignmentSegments(
  rawText: string,
  durationMs: number,
  qaReport?: QAReport | null,
): AlignmentSegment[] {
  const clean = stripPromptDirective(rawText);
  if (!clean || durationMs <= 0) return [];

  // Split into natural readable chunks (phrases or short segments) while tracking original character offsets
  const segments: Array<{ text: string; startIndex: number; endIndex: number }> = [];
  const regex = /[^，。！？；：、\n]{1,12}[，。！？；：、\n]?|\S+/g;
  let match: RegExpExecArray | null;
  while ((match = regex.exec(clean)) !== null) {
    const val = match[0].trim();
    if (!val) continue;
    segments.push({
      text: val,
      startIndex: match.index,
      endIndex: match.index + match[0].length,
    });
  }
  if (segments.length === 0) return [];

  const totalChars = Math.max(1, segments.reduce((acc, s) => acc + Math.max(1, s.text.length), 0));
  const diffs = qaReport?.diffs ?? [];
  let cursorMs = 0;

  return segments.map((seg, idx) => {
    const weight = Math.max(1, seg.text.length) / totalChars;
    const endMs = idx === segments.length - 1 ? durationMs : Math.round(cursorMs + weight * durationMs);
    const isError = diffs.some(
      (d) => d.op !== "equal" && d.start_index < seg.endIndex && Math.max(d.end_index, d.start_index + 1) > seg.startIndex,
    );
    const item: AlignmentSegment = {
      text: seg.text,
      startMs: cursorMs,
      endMs: Math.max(cursorMs + 10, endMs),
      isError,
      startIndex: seg.startIndex,
      endIndex: seg.endIndex,
    };
    cursorMs = endMs;
    return item;
  });
}

// ---------------------------------------------------------------------------
// Radix-2 Cooley-Tukey FFT Spectrogram (for Audition-style Frequency View)
// ---------------------------------------------------------------------------

function fftInPlace(re: Float32Array, im: Float32Array): void {
  const n = re.length;
  // Bit-reversal permutation
  for (let i = 1, j = 0; i < n; i++) {
    let bit = n >> 1;
    for (; j & bit; bit >>= 1) j ^= bit;
    j ^= bit;
    if (i < j) {
      const tr = re[i]!;
      re[i] = re[j]!;
      re[j] = tr;
      const ti = im[i]!;
      im[i] = im[j]!;
      im[j] = ti;
    }
  }
  for (let len = 2; len <= n; len <<= 1) {
    const ang = (-2 * Math.PI) / len;
    const wRe = Math.cos(ang);
    const wIm = Math.sin(ang);
    for (let i = 0; i < n; i += len) {
      let curRe = 1;
      let curIm = 0;
      const half = len >> 1;
      for (let j = 0; j < half; j++) {
        const uRe = re[i + j]!;
        const uIm = im[i + j]!;
        const vRe = re[i + j + half]! * curRe - im[i + j + half]! * curIm;
        const vIm = re[i + j + half]! * curIm + im[i + j + half]! * curRe;
        re[i + j] = uRe + vRe;
        im[i + j] = uIm + vIm;
        re[i + j + half] = uRe - vRe;
        im[i + j + half] = uIm - vIm;
        const nextRe = curRe * wRe - curIm * wIm;
        curIm = curRe * wIm + curIm * wRe;
        curRe = nextRe;
      }
    }
  }
}

export interface SpectrogramData {
  cols: number;
  bins: number;
  /** Column-major normalized energy [0..1] where index = col * bins + bin (low→high freq). */
  values: Float32Array;
}

export function computeSpectrogramColumns(
  samples: Float32Array,
  startSample: number,
  endSample: number,
  widthCols: number,
  fftSize = 512,
): SpectrogramData {
  const cols = Math.max(1, Math.min(800, Math.round(widthCols)));
  const bins = fftSize >> 1;
  const values = new Float32Array(cols * bins);
  if (samples.length === 0 || endSample <= startSample) {
    return { cols, bins, values };
  }

  const hann = new Float32Array(fftSize);
  for (let i = 0; i < fftSize; i++) {
    hann[i] = 0.5 * (1 - Math.cos((2 * Math.PI * i) / (fftSize - 1)));
  }

  const re = new Float32Array(fftSize);
  const im = new Float32Array(fftSize);
  const span = Math.max(1, endSample - startSample);
  const normRef = fftSize * 0.25;

  for (let c = 0; c < cols; c++) {
    const center = startSample + ((c + 0.5) / cols) * span;
    const winStart = Math.floor(center - fftSize / 2);
    for (let i = 0; i < fftSize; i++) {
      const idx = winStart + i;
      const s = idx >= 0 && idx < samples.length ? samples[idx]! : 0;
      re[i] = s * hann[i]!;
      im[i] = 0;
    }
    fftInPlace(re, im);
    const colOffset = c * bins;
    for (let b = 0; b < bins; b++) {
      const mag = Math.hypot(re[b]!, im[b]!) / normRef;
      const db = 20 * Math.log10(Math.max(1e-5, mag));
      // Map [-85 dB, -6 dB] -> [0, 1]
      values[colOffset + b] = Math.max(0, Math.min(1, (db + 85) / 79));
    }
  }

  return { cols, bins, values };
}
