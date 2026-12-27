"use client";

import type { AudioClip, EffectChainNode, TimelineJSON } from "@voxstudio/contracts";

import { getPreviewAudioUrl } from "@/lib/api";

import {
  buildClipGainCurve,
  buildClipPanCurve,
  buildDeclickCurve,
  buildLookaheadDuckingCurve,
  computeSameTrackOverlaps,
  dbToGain,
  gainToDb,
} from "./envelope";

export type ScenePresetName =
  | "phone"
  | "walkie_talkie"
  | "car"
  | "hall"
  | "behind_wall"
  | "memory_echo";

export const SCENE_PRESET_SPECS: Record<
  ScenePresetName,
  {
    label: string;
    durationS: number;
    decay: number;
    hpHz: number;
    lpHz: number;
    wet: number;
    gainDb: number;
    seed: number;
  }
> = {
  phone: { label: "电话", durationS: 0.06, decay: 35, hpHz: 320, lpHz: 3400, wet: 0.55, gainDb: -1, seed: 11 },
  walkie_talkie: { label: "对讲机", durationS: 0.08, decay: 28, hpHz: 520, lpHz: 2800, wet: 0.65, gainDb: -1.5, seed: 12 },
  car: { label: "车内", durationS: 0.14, decay: 18, hpHz: 80, lpHz: 9500, wet: 0.35, gainDb: 0, seed: 13 },
  hall: { label: "大厅", durationS: 1.0, decay: 3.6, hpHz: 120, lpHz: 12000, wet: 0.45, gainDb: -0.5, seed: 14 },
  behind_wall: { label: "门外隔墙", durationS: 0.22, decay: 14, hpHz: 50, lpHz: 900, wet: 0.6, gainDb: -3, seed: 15 },
  memory_echo: { label: "回忆回声", durationS: 0.85, decay: 4.8, hpHz: 180, lpHz: 6500, wet: 0.5, gainDb: -1, seed: 16 },
};

function seededRand(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (1664525 * state + 1013904223) >>> 0;
    return state / 0xffffffff;
  };
}

export interface BufferCacheStats {
  entries: number;
  bytes: number;
  maxEntries: number;
  maxBytes: number;
  evictions: number;
}

/**
 * Memory-bounded LRU cache for decoded Web Audio `AudioBuffer` objects.
 */
export class LRUBufferCache {
  private map = new Map<string, { buf: AudioBuffer; bytes: number }>();
  private totalBytes = 0;
  private evictions = 0;

  constructor(
    public readonly maxEntries = 64,
    public readonly maxBytes = 128 * 1024 * 1024,
  ) {}

  private estimateBytes(buf: AudioBuffer): number {
    return Math.max(1, buf.length * Math.max(1, buf.numberOfChannels) * 4);
  }

  get(key: string): AudioBuffer | undefined {
    const entry = this.map.get(key);
    if (!entry) return undefined;
    // Refresh recency
    this.map.delete(key);
    this.map.set(key, entry);
    return entry.buf;
  }

  set(key: string, buf: AudioBuffer): void {
    const bytes = this.estimateBytes(buf);
    const prev = this.map.get(key);
    if (prev) {
      this.totalBytes -= prev.bytes;
      this.map.delete(key);
    }
    while (
      this.map.size > 0 &&
      (this.map.size >= this.maxEntries || this.totalBytes + bytes > this.maxBytes)
    ) {
      const oldestKey = this.map.keys().next().value as string | undefined;
      if (!oldestKey) break;
      const oldest = this.map.get(oldestKey);
      this.map.delete(oldestKey);
      if (oldest) this.totalBytes -= oldest.bytes;
      this.evictions += 1;
    }
    this.map.set(key, { buf, bytes });
    this.totalBytes += bytes;
  }

  clear(): void {
    this.map.clear();
    this.totalBytes = 0;
  }

  stats(): BufferCacheStats {
    return {
      entries: this.map.size,
      bytes: this.totalBytes,
      maxEntries: this.maxEntries,
      maxBytes: this.maxBytes,
      evictions: this.evictions,
    };
  }
}

interface PlaybackSession {
  id: number;
  sessionGain: GainNode;
  sources: AudioBufferSourceNode[];
  trackGains: Map<string, GainNode>;
  trackPanners: Map<string, StereoPannerNode>;
  trackAnalysers: Map<string, AnalyserNode>;
  trackOutputs: Map<string, AudioNode>;
  scheduledClipIds: Set<string>;
  schedulerTimer: number | null;
  schedulingBusy: boolean;
  playbackRate: number;
}

const DEFAULT_LOOKAHEAD_MS = 35_000;
const SCHEDULER_INTERVAL_MS = 1_500;
const PREVIEW_FETCH_CONCURRENCY = 6;

/**
 * Pure helper selecting clips whose timeline span overlaps `[windowStartMs, windowEndMs]`.
 */
export function selectClipsInWindow(
  timeline: TimelineJSON,
  windowStartMs: number,
  windowEndMs: number,
): Array<{ trackId: string; assetId: string; clipId: string }> {
  const out: Array<{ trackId: string; assetId: string; clipId: string }> = [];
  for (const track of timeline.tracks) {
    for (const clip of track.clips) {
      const clipEndMs = clip.start_ms + clip.duration_ms;
      if (clipEndMs > windowStartMs && clip.start_ms < windowEndMs) {
        out.push({
          trackId: track.track_id,
          assetId: clip.media_asset_id,
          clipId: clip.clip_id,
        });
      }
    }
  }
  return out;
}

export interface StereoMeterReading {
  peakL: number;
  peakR: number;
  rmsDbL: number;
  rmsDbR: number;
  truePeakDbtp: number;
  shortTermLufs: number;
  integratedLufs: number;
}

export interface PlayOptions {
  playbackRate?: number;
  loopStartMs?: number | null;
  loopEndMs?: number | null;
}

/**
 * Pure Web Audio API real-time multitrack playback & 0ms IR convolution preview engine.
 * Features:
 * - Strictly loads lightweight `preview.opus` streams (never uncompressed `master.wav`).
 * - Persistent master limiter/analyser bus & click-free raised-cosine start/stop ramps.
 * - Memory-bounded LRU AudioBuffer cache (prevents OOM on long dramas).
 * - Variable-speed audition (0.5x–2.0x) for rapid 三审三校 review.
 * - Real-time Lookahead BGM Auto-Ducking preview matching backend `dsp.py`.
 */
export class WebAudioEngine {
  private ctx: AudioContext | null = null;
  private masterInput: GainNode | null = null;
  private limiter: DynamicsCompressorNode | null = null;
  private analyser: AnalyserNode | null = null;
  private analyserL: AnalyserNode | null = null;
  private analyserR: AnalyserNode | null = null;
  private meterBuf = new Float32Array(512);
  private meterBufL = new Float32Array(512);
  private meterBufR = new Float32Array(512);
  private trackMeterBuf = new Float32Array(256);
  private stEnergyWindow: number[] = [];
  private intEnergySum = 0;
  private intEnergyCount = 0;
  private maxTruePeakLin = 0;

  public readonly cache = new LRUBufferCache(256, 256 * 1024 * 1024);
  private inflightLoads = new Map<string, Promise<AudioBuffer>>();
  private irCache = new Map<ScenePresetName, AudioBuffer>();
  private activeSession: PlaybackSession | null = null;
  private sessionSeq = 0;

  private rafId: number | null = null;
  private startedAtCtxTime = 0;
  private startOffsetMs = 0;
  private playing = false;

  clearCache(): void {
    this.cache.clear();
  }

  getCacheStats(): BufferCacheStats {
    return this.cache.stats();
  }

  /**
   * Decode (or return cached) preview AudioBuffer for precision Clip Editor waveform/FFT views.
   */
  async getDecodedBuffer(assetId: string): Promise<AudioBuffer> {
    await this.ensureContext();
    return this.loadBuffer(assetId);
  }

  /**
   * Audition a precise sub-range `[rangeStartMs, rangeEndMs]` within a single AudioClip,
   * applying clip gain, envelope automation, fade curve shapes, and pan.
   */
  async auditionClipRange(
    clip: AudioClip,
    rangeStartMs: number,
    rangeEndMs: number,
    trackGainDb = 0,
    loop = false,
    onProgressMs?: (localMs: number) => void,
    onEnded?: () => void,
  ): Promise<void> {
    this.stop();
    const mySeq = ++this.sessionSeq;
    const ctx = await this.ensureContext();
    const buf = await this.loadBuffer(clip.media_asset_id);
    if (this.sessionSeq !== mySeq) return;
    const masterInput = this.masterInput ?? ctx.destination;

    const clipDur = Math.max(20, clip.duration_ms);
    const localStart = Math.max(0, Math.min(clipDur - 20, rangeStartMs));
    const localEnd = Math.max(localStart + 20, Math.min(clipDur, rangeEndMs));
    const spanMs = localEnd - localStart;
    const clipRate = Math.max(0.5, Math.min(2.0, clip.playback_rate ?? 1.0));
    const srcOffsetS = Math.max(0, (clip.source_offset_ms + localStart * clipRate) / 1000);
    if (srcOffsetS >= buf.duration - 0.01) {
      onEnded?.();
      return;
    }
    const maxPlayS = Math.min(spanMs / 1000, (buf.duration - srcOffsetS) / clipRate);
    if (maxPlayS <= 0.02) {
      onEnded?.();
      return;
    }

    const sessionGain = ctx.createGain();
    sessionGain.gain.setValueAtTime(dbToGain(trackGainDb), ctx.currentTime);
    sessionGain.connect(masterInput);

    const src = ctx.createBufferSource();
    src.buffer = buf;
    src.playbackRate.value = clipRate;

    const clipGain = ctx.createGain();
    const startWhen = ctx.currentTime + 0.025;
    const curve = buildClipGainCurve(clip, localStart, maxPlayS, 0.008);
    clipGain.gain.setValueAtTime(0, ctx.currentTime);
    clipGain.gain.setValueCurveAtTime(curve, startWhen, maxPlayS);

    const panner = ctx.createStereoPanner();
    panner.pan.setValueAtTime(Math.max(-1, Math.min(1, clip.pan ?? 0)), ctx.currentTime);

    src.connect(clipGain);
    clipGain.connect(panner);
    this.connectIrNodes(ctx, panner, sessionGain, clip.effect_chain);

    const session: PlaybackSession = {
      id: mySeq,
      sessionGain,
      sources: [src],
      trackGains: new Map(),
      trackPanners: new Map(),
      trackAnalysers: new Map(),
      trackOutputs: new Map(),
      scheduledClipIds: new Set([clip.clip_id]),
      schedulerTimer: null,
      schedulingBusy: false,
      playbackRate: 1.0,
    };
    this.activeSession = session;
    this.playing = true;
    this.startedAtCtxTime = startWhen;
    this.startOffsetMs = localStart;

    src.onended = () => {
      if (this.activeSession?.id !== mySeq) return;
      if (loop) {
        void this.auditionClipRange(clip, localStart, localEnd, trackGainDb, true, onProgressMs, onEnded);
        return;
      }
      this.stop();
      onEnded?.();
    };
    src.start(startWhen, srcOffsetS, maxPlayS * clipRate);

    if (onProgressMs) {
      const tick = () => {
        if (!this.playing || this.activeSession?.id !== mySeq) return;
        const elapsedMs = Math.max(0, (ctx.currentTime - startWhen) * 1000);
        onProgressMs(Math.min(localEnd, localStart + elapsedMs));
        this.rafId = requestAnimationFrame(tick);
      };
      this.rafId = requestAnimationFrame(tick);
    }
  }

  private async ensureContext(): Promise<AudioContext> {
    if (!this.ctx) {
      this.ctx = new AudioContext();
      this.masterInput = this.ctx.createGain();
      this.masterInput.gain.setValueAtTime(1.0, this.ctx.currentTime);

      this.limiter = this.ctx.createDynamicsCompressor();
      this.limiter.threshold.setValueAtTime(-3.0, this.ctx.currentTime);
      this.limiter.knee.setValueAtTime(6.0, this.ctx.currentTime);
      this.limiter.ratio.setValueAtTime(12.0, this.ctx.currentTime);
      this.limiter.attack.setValueAtTime(0.003, this.ctx.currentTime);
      this.limiter.release.setValueAtTime(0.08, this.ctx.currentTime);

      this.analyser = this.ctx.createAnalyser();
      this.analyser.fftSize = 512;
      this.analyser.smoothingTimeConstant = 0.72;
      this.meterBuf = new Float32Array(this.analyser.fftSize);

      const splitter = this.ctx.createChannelSplitter(2);
      this.analyserL = this.ctx.createAnalyser();
      this.analyserL.fftSize = 512;
      this.analyserL.smoothingTimeConstant = 0.65;
      this.analyserR = this.ctx.createAnalyser();
      this.analyserR.fftSize = 512;
      this.analyserR.smoothingTimeConstant = 0.65;
      this.meterBufL = new Float32Array(this.analyserL.fftSize);
      this.meterBufR = new Float32Array(this.analyserR.fftSize);

      this.masterInput.connect(this.limiter);
      this.limiter.connect(this.analyser);
      this.limiter.connect(splitter);
      splitter.connect(this.analyserL, 0);
      splitter.connect(this.analyserR, 1);
      this.analyser.connect(this.ctx.destination);
    }

    if (this.ctx.state !== "running") {
      try {
        await this.ctx.resume();
      } catch {
        // Browser may keep context suspended until a user gesture.
      }
    }
    return this.ctx;
  }

  private getIrBuffer(ctx: AudioContext, preset: ScenePresetName): AudioBuffer {
    const cached = this.irCache.get(preset);
    if (cached && cached.sampleRate === ctx.sampleRate) {
      return cached;
    }
    const spec = SCENE_PRESET_SPECS[preset];
    const len = Math.max(64, Math.floor(spec.durationS * ctx.sampleRate));
    const buffer = ctx.createBuffer(2, len, ctx.sampleRate);
    const rng = seededRand(spec.seed);

    for (let ch = 0; ch < 2; ch++) {
      const data = buffer.getChannelData(ch);
      for (let i = 0; i < len; i++) {
        const t = i / ctx.sampleRate;
        const env = Math.exp(-spec.decay * t);
        data[i] = (rng() * 2 - 1) * 0.25 * env;
      }
      data[0] = 1.0;
      if (preset === "memory_echo") {
        for (const [tapS, g] of [
          [0.18, 0.45],
          [0.36, 0.28],
          [0.54, 0.16],
        ] as const) {
          const idx = Math.floor(tapS * ctx.sampleRate);
          if (idx < len) {
            data[idx] = (data[idx] ?? 0) + g;
          }
        }
      }
    }
    this.irCache.set(preset, buffer);
    return buffer;
  }

  async loadBuffer(assetId: string): Promise<AudioBuffer> {
    const cached = this.cache.get(assetId);
    if (cached) return cached;
    const inflight = this.inflightLoads.get(assetId);
    if (inflight) return inflight;

    const task = (async () => {
      const ctx = await this.ensureContext();
      let lastErr: unknown = null;
      for (let attempt = 0; attempt < 2; attempt++) {
        try {
          const resp = await fetch(getPreviewAudioUrl(assetId));
          if (!resp.ok) {
            throw new Error(`加载预览流失败 (${assetId}: ${resp.status})`);
          }
          const arrayBuf = await resp.arrayBuffer();
          const decoded = await ctx.decodeAudioData(arrayBuf.slice(0));
          this.cache.set(assetId, decoded);
          return decoded;
        } catch (err) {
          lastErr = err;
          if (attempt === 0) {
            await new Promise((r) => window.setTimeout(r, 150));
          }
        }
      }
      throw lastErr instanceof Error ? lastErr : new Error(`加载预览流失败 (${assetId})`);
    })();

    this.inflightLoads.set(assetId, task);
    try {
      return await task;
    } finally {
      this.inflightLoads.delete(assetId);
    }
  }

  /**
   * Fetch and decode a set of assets with bounded HTTP concurrency, returning direct
   * AudioBuffer references so active playback never loses a clip to LRU eviction.
   */
  private async loadBuffersBounded(
    assetIds: readonly string[],
    concurrency = PREVIEW_FETCH_CONCURRENCY,
  ): Promise<Map<string, AudioBuffer>> {
    const resolved = new Map<string, AudioBuffer>();
    const unique = Array.from(new Set(assetIds));
    let cursor = 0;
    const workers = Array.from({ length: Math.min(concurrency, unique.length) }, async () => {
      while (cursor < unique.length) {
        const idx = cursor++;
        const id = unique[idx]!;
        try {
          const buf = await this.loadBuffer(id);
          resolved.set(id, buf);
        } catch (err) {
          console.warn("[WebAudioEngine] 跳过无法加载的预览音频:", id, err);
        }
      }
    });
    await Promise.all(workers);
    return resolved;
  }

  private connectIrChain(
    ctx: AudioContext,
    input: AudioNode,
    output: AudioNode,
    presetName: string,
    wetOverride?: number,
  ): void {
    const key = (presetName in SCENE_PRESET_SPECS ? presetName : "hall") as ScenePresetName;
    const spec = SCENE_PRESET_SPECS[key];
    const wetAmount = Math.max(0, Math.min(1, wetOverride ?? spec.wet));

    const hp = ctx.createBiquadFilter();
    hp.type = "highpass";
    hp.frequency.value = spec.hpHz;

    const lp = ctx.createBiquadFilter();
    lp.type = "lowpass";
    lp.frequency.value = spec.lpHz;

    const dryGain = ctx.createGain();
    dryGain.gain.value = 1 - wetAmount * 0.5;

    const wetGain = ctx.createGain();
    wetGain.gain.value = wetAmount;

    const convolver = ctx.createConvolver();
    convolver.buffer = this.getIrBuffer(ctx, key);

    const outGain = ctx.createGain();
    outGain.gain.value = dbToGain(spec.gainDb);

    input.connect(hp);
    hp.connect(lp);
    lp.connect(dryGain);
    lp.connect(convolver);
    convolver.connect(wetGain);
    dryGain.connect(outGain);
    wetGain.connect(outGain);
    outGain.connect(output);
  }

  private connectIrNodes(
    ctx: AudioContext,
    input: AudioNode,
    output: AudioNode,
    chain: EffectChainNode[],
  ): void {
    const irNodes = chain.filter((n) => !n.bypass && n.tier === "web_ir_preset");
    if (irNodes.length === 0) {
      input.connect(output);
      return;
    }
    let currentInput: AudioNode = input;
    irNodes.forEach((node, idx) => {
      const isLast = idx === irNodes.length - 1;
      const stageOut = isLast ? output : ctx.createGain();
      const wet =
        typeof node.parameters["wet_dry_mix"] === "number"
          ? node.parameters["wet_dry_mix"]
          : undefined;
      this.connectIrChain(ctx, currentInput, stageOut, node.effect_name, wet);
      currentInput = stageOut;
    });
  }

  private teardownSession(session: PlaybackSession): void {
    if (session.schedulerTimer !== null) {
      window.clearInterval(session.schedulerTimer);
      session.schedulerTimer = null;
    }
    const ctx = this.ctx;
    if (ctx && ctx.state === "running") {
      const now = ctx.currentTime;
      const g = session.sessionGain.gain;
      const curVal = Math.max(0, g.value);
      try {
        g.cancelScheduledValues(now);
        g.setValueAtTime(curVal, now);
        g.linearRampToValueAtTime(0, now + 0.015);
      } catch {
        // ignore automation teardown race
      }
      window.setTimeout(() => {
        for (const src of session.sources) {
          try {
            src.stop();
          } catch {
            // already stopped
          }
          try {
            src.disconnect();
          } catch {
            // ignore
          }
        }
        try {
          session.sessionGain.disconnect();
        } catch {
          // ignore
        }
      }, 35);
      return;
    }

    for (const src of session.sources) {
      try {
        src.stop();
      } catch {
        // already stopped
      }
      try {
        src.disconnect();
      } catch {
        // ignore
      }
    }
    try {
      session.sessionGain.disconnect();
    } catch {
      // ignore
    }
  }

  stop(): void {
    this.playing = false;
    if (this.rafId !== null) {
      cancelAnimationFrame(this.rafId);
      this.rafId = null;
    }
    const oldSession = this.activeSession;
    this.activeSession = null;
    if (oldSession) {
      this.teardownSession(oldSession);
    }
  }

  isPlaying(): boolean {
    return this.playing;
  }

  getLiveMeter(): { peak: number; rmsDb: number } {
    if (!this.playing || !this.analyser) {
      return { peak: 0, rmsDb: -60 };
    }
    this.analyser.getFloatTimeDomainData(this.meterBuf);
    let peak = 0;
    let sumSq = 0;
    for (let i = 0; i < this.meterBuf.length; i++) {
      const s = this.meterBuf[i] ?? 0;
      const abs = Math.abs(s);
      if (abs > peak) peak = abs;
      sumSq += s * s;
    }
    const rms = Math.sqrt(sumSq / Math.max(1, this.meterBuf.length));
    return {
      peak: Math.min(1, peak),
      rmsDb: Math.max(-60, Math.min(0, gainToDb(rms))),
    };
  }

  getStereoMeter(): StereoMeterReading {
    if (!this.playing || !this.analyserL || !this.analyserR) {
      return {
        peakL: 0,
        peakR: 0,
        rmsDbL: -60,
        rmsDbR: -60,
        truePeakDbtp: this.maxTruePeakLin > 0.0001 ? Math.max(-60, gainToDb(this.maxTruePeakLin)) : -60,
        shortTermLufs: -60,
        integratedLufs:
          this.intEnergyCount > 0
            ? Math.max(-60, -0.691 + 10 * Math.log10(Math.max(1e-10, this.intEnergySum / this.intEnergyCount)))
            : -60,
      };
    }

    const measure = (an: AnalyserNode, buf: Float32Array<ArrayBuffer>) => {
      an.getFloatTimeDomainData(buf);
      let peak = 0;
      let sumSq = 0;
      for (let i = 0; i < buf.length; i++) {
        const s = buf[i] ?? 0;
        const abs = Math.abs(s);
        if (abs > peak) peak = abs;
        sumSq += s * s;
      }
      const meanSq = sumSq / Math.max(1, buf.length);
      return { peak, meanSq, rmsDb: Math.max(-60, Math.min(0, gainToDb(Math.sqrt(meanSq)))) };
    };

    const l = measure(this.analyserL, this.meterBufL);
    const r = measure(this.analyserR, this.meterBufR);
    const curPeak = Math.max(l.peak, r.peak);
    if (curPeak > this.maxTruePeakLin) this.maxTruePeakLin = curPeak;

    const framePower = l.meanSq + r.meanSq;
    this.stEnergyWindow.push(framePower);
    if (this.stEnergyWindow.length > 180) this.stEnergyWindow.shift();
    const stMean = this.stEnergyWindow.reduce((acc, v) => acc + v, 0) / Math.max(1, this.stEnergyWindow.length);
    const shortTermLufs = Math.max(-60, -0.691 + 10 * Math.log10(Math.max(1e-10, stMean)));

    // Simple BS.1770 absolute gate (~-70 LUFS) for cumulative integrated readout
    if (framePower > 1e-6) {
      this.intEnergySum += framePower;
      this.intEnergyCount += 1;
    }
    const integratedLufs =
      this.intEnergyCount > 0
        ? Math.max(-60, -0.691 + 10 * Math.log10(Math.max(1e-10, this.intEnergySum / this.intEnergyCount)))
        : -60;

    return {
      peakL: Math.min(1, l.peak),
      peakR: Math.min(1, r.peak),
      rmsDbL: l.rmsDb,
      rmsDbR: r.rmsDb,
      truePeakDbtp: this.maxTruePeakLin > 0.0001 ? Math.max(-60, gainToDb(this.maxTruePeakLin)) : -60,
      shortTermLufs,
      integratedLufs,
    };
  }

  getTrackMeters(): Record<string, number> {
    const out: Record<string, number> = {};
    if (!this.playing || !this.activeSession) return out;
    this.activeSession.trackAnalysers.forEach((an, trackId) => {
      an.getFloatTimeDomainData(this.trackMeterBuf);
      let peak = 0;
      for (let i = 0; i < this.trackMeterBuf.length; i++) {
        const abs = Math.abs(this.trackMeterBuf[i] ?? 0);
        if (abs > peak) peak = abs;
      }
      out[trackId] = Math.min(1, peak);
    });
    return out;
  }

  resetLoudnessStats(): void {
    this.stEnergyWindow = [];
    this.intEnergySum = 0;
    this.intEnergyCount = 0;
    this.maxTruePeakLin = 0;
  }

  updateMix(timeline: TimelineJSON): void {
    if (!this.playing || !this.ctx || !this.activeSession) return;
    const anySolo = timeline.tracks.some((t) => t.solo);
    const now = this.ctx.currentTime;
    for (const track of timeline.tracks) {
      const gainNode = this.activeSession.trackGains.get(track.track_id);
      if (!gainNode) continue;
      const audible = anySolo ? track.solo : !track.muted;
      const target = audible ? dbToGain(track.gain_db) : 0;
      try {
        gainNode.gain.setTargetAtTime(target, now, 0.015);
      } catch {
        gainNode.gain.value = target;
      }
      const panner = this.activeSession.trackPanners.get(track.track_id);
      if (panner) {
        const targetPan = Math.max(-1, Math.min(1, track.pan ?? 0));
        try {
          panner.pan.setTargetAtTime(targetPan, now, 0.015);
        } catch {
          panner.pan.value = targetPan;
        }
      }
    }
  }

  async auditionSingleAssetWithPreset(
    assetId: string,
    presetName: string | null,
    onEnded?: () => void,
  ): Promise<void> {
    this.stop();
    const mySeq = ++this.sessionSeq;
    const ctx = await this.ensureContext();
    const buf = await this.loadBuffer(assetId);
    if (this.sessionSeq !== mySeq) return;
    const masterInput = this.masterInput ?? ctx.destination;

    const sessionGain = ctx.createGain();
    sessionGain.gain.setValueAtTime(1.0, ctx.currentTime);
    sessionGain.connect(masterInput);

    const src = ctx.createBufferSource();
    src.buffer = buf;

    const auditionGain = ctx.createGain();
    const startWhen = ctx.currentTime + 0.05;
    const durS = Math.max(0.02, buf.duration);
    auditionGain.gain.setValueAtTime(0, ctx.currentTime);
    auditionGain.gain.setValueCurveAtTime(buildDeclickCurve(durS, 0.015), startWhen, durS);

    src.connect(auditionGain);
    if (presetName) {
      this.connectIrChain(ctx, auditionGain, sessionGain, presetName);
    } else {
      auditionGain.connect(sessionGain);
    }

    const session: PlaybackSession = {
      id: mySeq,
      sessionGain,
      sources: [src],
      trackGains: new Map(),
      trackPanners: new Map(),
      trackAnalysers: new Map(),
      trackOutputs: new Map(),
      scheduledClipIds: new Set(),
      schedulerTimer: null,
      schedulingBusy: false,
      playbackRate: 1.0,
    };
    this.activeSession = session;
    this.playing = true;

    src.onended = () => {
      if (this.activeSession?.id !== mySeq) return;
      this.playing = false;
      this.activeSession = null;
      try {
        sessionGain.disconnect();
      } catch {
        // ignore
      }
      onEnded?.();
    };
    src.start(startWhen, 0, durS);
  }

  async play(
    timeline: TimelineJSON,
    fromMs: number,
    onTick: (currentMs: number) => void,
    onEnded?: () => void,
    options?: PlayOptions,
  ): Promise<void> {
    this.stop();
    const mySeq = ++this.sessionSeq;
    const ctx = await this.ensureContext();
    if (this.sessionSeq !== mySeq) return;
    const masterInput = this.masterInput ?? ctx.destination;

    const rate = Math.max(0.5, Math.min(2.0, options?.playbackRate ?? 1.0));
    const loopStartMs = options?.loopStartMs ?? null;
    const loopEndMs = options?.loopEndMs ?? null;
    const hasLoopRegion =
      loopStartMs !== null && loopEndMs !== null && loopEndMs > loopStartMs + 50;
    const effectiveFromMs =
      hasLoopRegion && (fromMs < loopStartMs || fromMs >= loopEndMs) ? loopStartMs : fromMs;
    const anySolo = timeline.tracks.some((t) => t.solo);

    let totalDurationMs = 0;
    for (const track of timeline.tracks) {
      for (const clip of track.clips) {
        totalDurationMs = Math.max(totalDurationMs, clip.start_ms + clip.duration_ms);
      }
    }
    const playbackEndMs = hasLoopRegion ? Math.min(totalDurationMs || loopEndMs, loopEndMs) : totalDurationMs;
    if (playbackEndMs <= effectiveFromMs) {
      onEnded?.();
      return;
    }

    // Preload ONLY the immediate lookahead window (bounded concurrency, direct buffer map)
    // so long episodes with 100+ clips start instantly and NEVER evict dialogue clips!
    const initialWindowEndMs = Math.min(playbackEndMs, effectiveFromMs + DEFAULT_LOOKAHEAD_MS);
    const initialEntries = selectClipsInWindow(timeline, effectiveFromMs, initialWindowEndMs);
    const initialBuffers = await this.loadBuffersBounded(initialEntries.map((e) => e.assetId));
    if (this.sessionSeq !== mySeq) return;

    const sessionGain = ctx.createGain();
    sessionGain.gain.setValueAtTime(1.0, ctx.currentTime);
    sessionGain.connect(masterInput);

    const session: PlaybackSession = {
      id: mySeq,
      sessionGain,
      sources: [],
      trackGains: new Map(),
      trackPanners: new Map(),
      trackAnalysers: new Map(),
      trackOutputs: new Map(),
      scheduledClipIds: new Set(),
      schedulerTimer: null,
      schedulingBusy: false,
      playbackRate: rate,
    };

    const baseCtxTime = ctx.currentTime + 0.06;
    const remainingTimelineMs = Math.max(20, playbackEndMs - effectiveFromMs);
    const remainingWallS = remainingTimelineMs / 1000 / rate;
    this.startedAtCtxTime = baseCtxTime;
    this.startOffsetMs = effectiveFromMs;
    this.activeSession = session;
    this.playing = true;

    const trackXfadeIn = new Map<string, Map<string, number>>();
    const trackXfadeOut = new Map<string, Map<string, number>>();

    for (const track of timeline.tracks) {
      const trackGain = ctx.createGain();
      const audible = anySolo ? track.solo : !track.muted;
      trackGain.gain.setValueAtTime(audible ? dbToGain(track.gain_db) : 0, ctx.currentTime);
      session.trackGains.set(track.track_id, trackGain);

      const trackPanner = ctx.createStereoPanner();
      trackPanner.pan.setValueAtTime(Math.max(-1, Math.min(1, track.pan ?? 0)), ctx.currentTime);
      session.trackPanners.set(track.track_id, trackPanner);

      const trackAnalyser = ctx.createAnalyser();
      trackAnalyser.fftSize = 256;
      trackAnalyser.smoothingTimeConstant = 0.65;
      session.trackAnalysers.set(track.track_id, trackAnalyser);

      // Live Lookahead BGM Auto-Ducking bus when enabled
      let trackOut: AudioNode = sessionGain;
      if (track.track_type === "bgm" && track.auto_ducking?.enabled && remainingWallS >= 0.04) {
        const duckGain = ctx.createGain();
        const duckCurve = buildLookaheadDuckingCurve(timeline, track, effectiveFromMs, remainingTimelineMs, 20);
        duckGain.gain.setValueAtTime(duckCurve[0] ?? 1.0, ctx.currentTime);
        duckGain.gain.setValueCurveAtTime(duckCurve, baseCtxTime, remainingWallS);
        duckGain.connect(sessionGain);
        trackOut = duckGain;
      }
      session.trackOutputs.set(track.track_id, trackOut);

      trackGain.connect(trackPanner);
      trackPanner.connect(trackAnalyser);
      this.connectIrNodes(ctx, trackAnalyser, trackOut, track.effect_chain);

      const overlaps = computeSameTrackOverlaps(track.clips);
      const xfadeInMap = new Map<string, number>();
      const xfadeOutMap = new Map<string, number>();
      for (const ov of overlaps) {
        xfadeOutMap.set(ov.prevClipId, Math.max(xfadeOutMap.get(ov.prevClipId) ?? 0, ov.durationMs));
        xfadeInMap.set(ov.nextClipId, Math.max(xfadeInMap.get(ov.nextClipId) ?? 0, ov.durationMs));
      }
      trackXfadeIn.set(track.track_id, xfadeInMap);
      trackXfadeOut.set(track.track_id, xfadeOutMap);
    }

    const scheduleWindow = (
      winStartMs: number,
      winEndMs: number,
      directBuffers: Map<string, AudioBuffer>,
    ) => {
      if (!this.playing || this.activeSession?.id !== mySeq) return;
      for (const track of timeline.tracks) {
        const trackGain = session.trackGains.get(track.track_id);
        if (!trackGain) continue;
        const xfadeInMap = trackXfadeIn.get(track.track_id);
        const xfadeOutMap = trackXfadeOut.get(track.track_id);

        for (const clip of track.clips) {
          if (session.scheduledClipIds.has(clip.clip_id)) continue;
          const clipEndMs = clip.start_ms + clip.duration_ms;
          if (clipEndMs <= winStartMs || clip.start_ms >= winEndMs || clip.start_ms >= playbackEndMs) {
            continue;
          }
          const buf = directBuffers.get(clip.media_asset_id) ?? this.cache.get(clip.media_asset_id);
          if (!buf) continue;

          const startDeltaMs = Math.max(0, clip.start_ms - effectiveFromMs);
          const nominalPlayWhen = baseCtxTime + startDeltaMs / 1000 / rate;
          const lateWallS = Math.max(0, ctx.currentTime + 0.015 - nominalPlayWhen);
          const playWhen = nominalPlayWhen + lateWallS;
          const skippedMs = Math.max(0, effectiveFromMs - clip.start_ms) + lateWallS * 1000 * rate;

          const clipRate = Math.max(0.5, Math.min(2.0, clip.playback_rate ?? 1.0));
          const effRate = Math.max(0.25, Math.min(4.0, rate * clipRate));
          const playOffsetS = (clip.source_offset_ms + skippedMs * clipRate) / 1000;
          const remainingClipMs = Math.min(clipEndMs, playbackEndMs) - (clip.start_ms + skippedMs);
          const clampedClipTimelineDurS = remainingClipMs / 1000;
          if (clampedClipTimelineDurS <= 0.02) {
            session.scheduledClipIds.add(clip.clip_id);
            continue;
          }

          let srcOffsetS = playOffsetS;
          let mediaDurS = clampedClipTimelineDurS * clipRate;
          const isLoop = track.track_type === "room_tone";

          if (isLoop) {
            srcOffsetS = playOffsetS % Math.max(0.01, buf.duration);
          } else {
            if (playOffsetS >= buf.duration - 0.01) {
              session.scheduledClipIds.add(clip.clip_id);
              continue;
            }
            mediaDurS = Math.min(mediaDurS, buf.duration - playOffsetS);
          }
          const wallDurS = Math.min(clampedClipTimelineDurS / rate, mediaDurS / effRate);
          if (wallDurS <= 0.02) {
            session.scheduledClipIds.add(clip.clip_id);
            continue;
          }

          const src = ctx.createBufferSource();
          src.buffer = buf;
          src.playbackRate.value = effRate;
          if (isLoop) {
            src.loop = true;
          }

          const clipGain = ctx.createGain();
          clipGain.gain.setValueAtTime(0, ctx.currentTime);
          const curve = buildClipGainCurve(
            clip,
            skippedMs,
            clampedClipTimelineDurS,
            0.015,
            xfadeInMap?.get(clip.clip_id) ?? 0,
            xfadeOutMap?.get(clip.clip_id) ?? 0,
          );
          clipGain.gain.setValueCurveAtTime(curve, playWhen, wallDurS);

          const clipPanner = ctx.createStereoPanner();
          if (clip.pan_envelope && clip.pan_envelope.length > 0 && wallDurS >= 0.04) {
            const panCurve = buildClipPanCurve(clip, skippedMs, clampedClipTimelineDurS);
            clipPanner.pan.setValueAtTime(panCurve[0] ?? 0, ctx.currentTime);
            clipPanner.pan.setValueCurveAtTime(panCurve, playWhen, wallDurS);
          } else {
            clipPanner.pan.setValueAtTime(Math.max(-1, Math.min(1, clip.pan ?? 0)), ctx.currentTime);
          }

          src.connect(clipGain);
          clipGain.connect(clipPanner);
          this.connectIrNodes(ctx, clipPanner, trackGain, clip.effect_chain);

          src.start(playWhen, Math.max(0, srcOffsetS), mediaDurS);
          session.sources.push(src);
          session.scheduledClipIds.add(clip.clip_id);
        }
      }
    };

    // Schedule initial window immediately with direct buffer references
    scheduleWindow(effectiveFromMs, initialWindowEndMs, initialBuffers);

    // Background rolling lookahead preloader for remaining clips beyond 35s
    if (initialWindowEndMs < playbackEndMs) {
      session.schedulerTimer = window.setInterval(() => {
        if (!this.playing || this.activeSession?.id !== mySeq || session.schedulingBusy) return;
        const curMs = this.startOffsetMs + Math.max(0, (ctx.currentTime - this.startedAtCtxTime) * 1000 * rate);
        const winEndMs = Math.min(playbackEndMs, curMs + DEFAULT_LOOKAHEAD_MS);
        const upcoming = selectClipsInWindow(timeline, curMs, winEndMs).filter(
          (item) => !session.scheduledClipIds.has(item.clipId),
        );
        if (upcoming.length === 0) return;

        session.schedulingBusy = true;
        void this.loadBuffersBounded(upcoming.map((u) => u.assetId))
          .then((bufs) => {
            if (this.sessionSeq === mySeq && this.playing) {
              scheduleWindow(curMs, winEndMs, bufs);
            }
          })
          .finally(() => {
            session.schedulingBusy = false;
          });
      }, SCHEDULER_INTERVAL_MS);
    }

    const tick = () => {
      if (!this.playing || this.activeSession?.id !== mySeq) return;
      const elapsedMs = Math.max(0, (ctx.currentTime - this.startedAtCtxTime) * 1000 * rate);
      const curMs = this.startOffsetMs + elapsedMs;
      onTick(Math.min(playbackEndMs, curMs));
      if (curMs >= playbackEndMs) {
        if (hasLoopRegion && loopStartMs !== null) {
          void this.play(timeline, loopStartMs, onTick, onEnded, options);
          return;
        }
        this.stop();
        onEnded?.();
        return;
      }
      this.rafId = requestAnimationFrame(tick);
    };
    this.rafId = requestAnimationFrame(tick);
  }
}

export const webAudioEngine = new WebAudioEngine();
