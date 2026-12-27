/** Pure 48kHz WAV PCM-16 encoder + browser microphone recorder (human + AI hybrid recording). */

export const TARGET_MIC_SAMPLE_RATE = 48000;

export function resampleLinear(
  samples: Float32Array,
  fromRate: number,
  toRate: number,
): Float32Array {
  if (fromRate === toRate || samples.length === 0) return samples;
  const ratio = fromRate / toRate;
  const outLen = Math.max(1, Math.round(samples.length / ratio));
  const out = new Float32Array(outLen);
  for (let i = 0; i < outLen; i++) {
    const pos = i * ratio;
    const idx = Math.floor(pos);
    const frac = pos - idx;
    const a = samples[idx] ?? 0;
    const b = samples[Math.min(samples.length - 1, idx + 1)] ?? a;
    out[i] = a + (b - a) * frac;
  }
  return out;
}

export function encodeWavPcm16(
  samples: Float32Array,
  sampleRate: number = TARGET_MIC_SAMPLE_RATE,
): ArrayBuffer {
  const numChannels = 1;
  const bytesPerSample = 2;
  const blockAlign = numChannels * bytesPerSample;
  const byteRate = sampleRate * blockAlign;
  const dataSize = samples.length * bytesPerSample;
  const buffer = new ArrayBuffer(44 + dataSize);
  const view = new DataView(buffer);

  const writeStr = (offset: number, s: string) => {
    for (let i = 0; i < s.length; i++) view.setUint8(offset + i, s.charCodeAt(i));
  };

  writeStr(0, "RIFF");
  view.setUint32(4, 36 + dataSize, true);
  writeStr(8, "WAVE");
  writeStr(12, "fmt ");
  view.setUint32(16, 16, true); // PCM chunk size
  view.setUint16(20, 1, true); // PCM format
  view.setUint16(22, numChannels, true);
  view.setUint32(24, sampleRate, true);
  view.setUint32(28, byteRate, true);
  view.setUint16(32, blockAlign, true);
  view.setUint16(34, 16, true); // 16-bit
  writeStr(36, "data");
  view.setUint32(40, dataSize, true);

  let offset = 44;
  for (let i = 0; i < samples.length; i++, offset += 2) {
    const s = Math.max(-1, Math.min(1, samples[i] ?? 0));
    view.setInt16(offset, s < 0 ? Math.round(s * 0x8000) : Math.round(s * 0x7fff), true);
  }
  return buffer;
}

export function mergeFloatChunks(chunks: Float32Array[]): Float32Array {
  const total = chunks.reduce((sum, c) => sum + c.length, 0);
  const merged = new Float32Array(total);
  let pos = 0;
  for (const c of chunks) {
    merged.set(c, pos);
    pos += c.length;
  }
  return merged;
}

export class MicRecorder {
  private ctx: AudioContext | null = null;
  private stream: MediaStream | null = null;
  private processor: ScriptProcessorNode | null = null;
  private source: MediaStreamAudioSourceNode | null = null;
  private chunks: Float32Array[] = [];
  private inputRate = TARGET_MIC_SAMPLE_RATE;
  private startTs = 0;
  private onLevel?: (rms: number, elapsedSec: number) => void;

  async start(onLevel?: (rms: number, elapsedSec: number) => void): Promise<void> {
    if (typeof navigator === "undefined" || !navigator.mediaDevices?.getUserMedia) {
      throw new Error("当前浏览器不支持麦克风录制（请在 Chrome/Edge HTTPS 或 localhost 下使用）");
    }
    this.onLevel = onLevel;
    this.chunks = [];
    this.stream = await navigator.mediaDevices.getUserMedia({
      audio: {
        channelCount: 1,
        sampleRate: TARGET_MIC_SAMPLE_RATE,
        echoCancellation: false,
        noiseSuppression: false,
        autoGainControl: false,
      },
    });
    const AudioCtx = window.AudioContext || (window as unknown as { webkitAudioContext: typeof AudioContext }).webkitAudioContext;
    this.ctx = new AudioCtx({ sampleRate: TARGET_MIC_SAMPLE_RATE });
    this.inputRate = this.ctx.sampleRate;
    this.source = this.ctx.createMediaStreamSource(this.stream);
    this.processor = this.ctx.createScriptProcessor(4096, 1, 1);
    this.startTs = performance.now();

    this.processor.onaudioprocess = (ev) => {
      const ch = ev.inputBuffer.getChannelData(0);
      const copy = new Float32Array(ch.length);
      copy.set(ch);
      this.chunks.push(copy);
      if (this.onLevel) {
        let sq = 0;
        for (let i = 0; i < copy.length; i++) sq += copy[i]! * copy[i]!;
        const rms = Math.min(1, Math.sqrt(sq / Math.max(1, copy.length)) * 3.5);
        this.onLevel(rms, (performance.now() - this.startTs) / 1000);
      }
    };

    this.source.connect(this.processor);
    this.processor.connect(this.ctx.destination);
  }

  async stop(): Promise<{ blob: Blob; durationMs: number; sampleRate: number }> {
    const durationMs = Math.max(100, Math.round(performance.now() - this.startTs));
    if (this.processor) {
      this.processor.disconnect();
      this.processor.onaudioprocess = null;
      this.processor = null;
    }
    if (this.source) {
      this.source.disconnect();
      this.source = null;
    }
    if (this.stream) {
      for (const track of this.stream.getTracks()) track.stop();
      this.stream = null;
    }
    if (this.ctx) {
      await this.ctx.close().catch(() => undefined);
      this.ctx = null;
    }

    const merged = mergeFloatChunks(this.chunks);
    this.chunks = [];
    const resampled = resampleLinear(merged, this.inputRate, TARGET_MIC_SAMPLE_RATE);
    const wavBuf = encodeWavPcm16(resampled, TARGET_MIC_SAMPLE_RATE);
    return {
      blob: new Blob([wavBuf], { type: "audio/wav" }),
      durationMs: Math.max(durationMs, Math.round((resampled.length / TARGET_MIC_SAMPLE_RATE) * 1000)),
      sampleRate: TARGET_MIC_SAMPLE_RATE,
    };
  }
}
