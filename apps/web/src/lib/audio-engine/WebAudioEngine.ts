"use client";

import type { EffectChainNode, TimelineJSON } from "@voxstudio/contracts";

import { getPreviewAudioUrl } from "@/lib/api";

import { buildClipGainCurve, buildDeclickCurve, dbToGain, gainToDb } from "./envelope";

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

interface PlaybackSession {
  id: number;
  sessionGain: GainNode;
  sources: AudioBufferSourceNode[];
  trackGains: Map<string, GainNode>;
}

/**
 * Pure Web Audio API real-time multitrack playback & 0ms IR convolution preview engine.
 * Strictly loads lightweight `preview.opus` streams (never uncompressed `master.wav`).
 * Features a persistent master limiter/analyser bus and click-free raised-cosine start/stop ramps.
 */
export class WebAudioEngine {
  private ctx: AudioContext | null = null;
  private masterInput: GainNode | null = null;
  private limiter: DynamicsCompressorNode | null = null;
  private analyser: AnalyserNode | null = null;
  private meterBuf = new Float32Array(512);

  private bufferCache = new Map<string, AudioBuffer>();
  private irCache = new Map<ScenePresetName, AudioBuffer>();
  private activeSession: PlaybackSession | null = null;
  private sessionSeq = 0;

  private rafId: number | null = null;
  private startedAtCtxTime = 0;
  private startOffsetMs = 0;
  private playing = false;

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

      this.masterInput.connect(this.limiter);
      this.limiter.connect(this.analyser);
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
    const cached = this.bufferCache.get(assetId);
    if (cached) return cached;
    const ctx = await this.ensureContext();
    const resp = await fetch(getPreviewAudioUrl(assetId));
    if (!resp.ok) {
      throw new Error(`加载预览流失败 (${assetId}: ${resp.status})`);
    }
    const arrayBuf = await resp.arrayBuffer();
    const decoded = await ctx.decodeAudioData(arrayBuf.slice(0));
    this.bufferCache.set(assetId, decoded);
    return decoded;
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

  /**
   * Smoothly update track mute/solo/gain values while playing without restarting playback.
   */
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
  ): Promise<void> {
    this.stop();
    const mySeq = ++this.sessionSeq;
    const ctx = await this.ensureContext();
    if (this.sessionSeq !== mySeq) return;
    const masterInput = this.masterInput ?? ctx.destination;

    const anySolo = timeline.tracks.some((t) => t.solo);

    // Preload all unique preview buffers across all tracks so live unmute/unsolo works smoothly
    const uniqueIds = new Set<string>();
    let totalDurationMs = 0;
    for (const track of timeline.tracks) {
      for (const clip of track.clips) {
        uniqueIds.add(clip.media_asset_id);
        totalDurationMs = Math.max(totalDurationMs, clip.start_ms + clip.duration_ms);
      }
    }
    if (totalDurationMs <= fromMs) {
      onEnded?.();
      return;
    }

    await Promise.all(
      Array.from(uniqueIds).map((id) => this.loadBuffer(id).catch(() => null)),
    );
    if (this.sessionSeq !== mySeq) return;

    const sessionGain = ctx.createGain();
    sessionGain.gain.setValueAtTime(1.0, ctx.currentTime);
    sessionGain.connect(masterInput);

    const session: PlaybackSession = {
      id: mySeq,
      sessionGain,
      sources: [],
      trackGains: new Map(),
    };

    const baseCtxTime = ctx.currentTime + 0.06;
    this.startedAtCtxTime = baseCtxTime;
    this.startOffsetMs = fromMs;
    this.activeSession = session;
    this.playing = true;

    for (const track of timeline.tracks) {
      const trackGain = ctx.createGain();
      const audible = anySolo ? track.solo : !track.muted;
      trackGain.gain.setValueAtTime(audible ? dbToGain(track.gain_db) : 0, ctx.currentTime);
      session.trackGains.set(track.track_id, trackGain);
      this.connectIrNodes(ctx, trackGain, sessionGain, track.effect_chain);

      for (const clip of track.clips) {
        const clipEndMs = clip.start_ms + clip.duration_ms;
        if (clipEndMs <= fromMs) continue;
        const buf = this.bufferCache.get(clip.media_asset_id);
        if (!buf) continue;

        const startDeltaMs = Math.max(0, clip.start_ms - fromMs);
        const skippedMs = Math.max(0, fromMs - clip.start_ms);
        const playWhen = Math.max(ctx.currentTime + 0.01, baseCtxTime + startDeltaMs / 1000);
        const playOffsetS = (clip.source_offset_ms + skippedMs) / 1000;
        const rawPlayDurS = (clip.duration_ms - skippedMs) / 1000;
        if (rawPlayDurS <= 0.02) continue;

        let srcOffsetS = playOffsetS;
        let playDurS = rawPlayDurS;
        const isLoop = track.track_type === "room_tone";

        if (isLoop) {
          srcOffsetS = playOffsetS % Math.max(0.01, buf.duration);
        } else {
          if (playOffsetS >= buf.duration - 0.01) continue;
          playDurS = Math.min(rawPlayDurS, buf.duration - playOffsetS);
        }
        if (playDurS <= 0.02) continue;

        const src = ctx.createBufferSource();
        src.buffer = buf;
        if (isLoop) {
          src.loop = true;
        }

        const clipGain = ctx.createGain();
        clipGain.gain.setValueAtTime(0, ctx.currentTime);
        const curve = buildClipGainCurve(clip, skippedMs, playDurS, 0.015);
        clipGain.gain.setValueCurveAtTime(curve, playWhen, playDurS);

        src.connect(clipGain);
        this.connectIrNodes(ctx, clipGain, trackGain, clip.effect_chain);

        src.start(playWhen, Math.max(0, srcOffsetS), playDurS);
        session.sources.push(src);
      }
    }

    const tick = () => {
      if (!this.playing || this.activeSession?.id !== mySeq) return;
      const elapsedMs = Math.max(0, (ctx.currentTime - this.startedAtCtxTime) * 1000);
      const curMs = this.startOffsetMs + elapsedMs;
      onTick(Math.min(totalDurationMs, curMs));
      if (curMs >= totalDurationMs) {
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
