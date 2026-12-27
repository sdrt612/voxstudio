import { describe, expect, it } from "vitest";

import { encodeWavPcm16, mergeFloatChunks, resampleLinear } from "../lib/audio-engine/micRecorder";

describe("micRecorder WAV encoding helpers", () => {
  it("resamples audio linearly to 48000 Hz", () => {
    const src = new Float32Array(44100);
    for (let i = 0; i < src.length; i++) src[i] = Math.sin((2 * Math.PI * 440 * i) / 44100);
    const out = resampleLinear(src, 44100, 48000);
    expect(out.length).toBe(48000);
    expect(Math.max(...Array.from(out.slice(0, 200)))).toBeGreaterThan(0.5);
  });

  it("encodes a valid RIFF/WAVE 48kHz PCM-16 header and clamps overflow samples", () => {
    const samples = mergeFloatChunks([
      new Float32Array([0, 0.5, -0.5]),
      new Float32Array([2.5, -3.0]),
    ]);
    const buf = encodeWavPcm16(samples, 48000);
    const view = new DataView(buf);
    const magic = String.fromCharCode(
      view.getUint8(0),
      view.getUint8(1),
      view.getUint8(2),
      view.getUint8(3),
    );
    const wave = String.fromCharCode(
      view.getUint8(8),
      view.getUint8(9),
      view.getUint8(10),
      view.getUint8(11),
    );
    expect(magic).toBe("RIFF");
    expect(wave).toBe("WAVE");
    expect(view.getUint32(24, true)).toBe(48000);
    expect(view.getUint16(34, true)).toBe(16);
    expect(view.getUint32(40, true)).toBe(samples.length * 2);
    // Overflow clamped cleanly to Int16 max/min
    expect(view.getInt16(44 + 3 * 2, true)).toBe(0x7fff);
    expect(view.getInt16(44 + 4 * 2, true)).toBe(-0x8000);
  });
});
