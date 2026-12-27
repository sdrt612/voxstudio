"use client";

import { useEffect, useRef } from "react";

import type { StereoMeterReading } from "@/lib/audio-engine/WebAudioEngine";

export function MiniTrackMeter({ level = 0 }: { level?: number }) {
  const clamped = Math.max(0, Math.min(1, level));
  const color = clamped > 0.9 ? "#f43f5e" : clamped > 0.72 ? "#f59e0b" : "#10b981";
  return (
    <div className="h-[3px] w-full overflow-hidden rounded-full bg-[#0b0c0f]">
      <div
        style={{ width: `${Math.round(clamped * 100)}%`, backgroundColor: color }}
        className="h-full rounded-full transition-[width] duration-75"
      />
    </div>
  );
}

export function ChannelMeter({ level = 0, height = 116 }: { level?: number; height?: number }) {
  const segs = 18;
  const lit = Math.round(Math.max(0, Math.min(1, level)) * segs);
  return (
    <div style={{ height }} className="flex w-2 flex-col-reverse gap-[2px] rounded bg-[#0a0b0e] p-[1px]">
      {Array.from({ length: segs }).map((_, idx) => {
        const active = idx < lit;
        const bg =
          idx >= 16
            ? active
              ? "bg-rose-500"
              : "bg-rose-950/35"
            : idx >= 13
              ? active
                ? "bg-amber-400"
                : "bg-amber-950/35"
              : active
                ? "bg-emerald-400"
                : "bg-emerald-950/35";
        return <span key={idx} className={`flex-1 rounded-[1px] ${bg}`} />;
      })}
    </div>
  );
}

export function CompactStereoMeter({
  reading,
  playing,
}: {
  reading: StereoMeterReading;
  playing: boolean;
}) {
  const bars = (val: number) => {
    const segs = 12;
    const lit = playing ? Math.round(Math.max(0, Math.min(1, val)) * segs) : 0;
    return (
      <div className="flex items-center gap-[1.5px]">
        {Array.from({ length: segs }).map((_, idx) => {
          const active = idx < lit;
          const color =
            idx >= 10
              ? active
                ? "bg-rose-500"
                : "bg-rose-950/40"
              : idx >= 8
                ? active
                  ? "bg-amber-400"
                  : "bg-amber-950/40"
                : active
                  ? "bg-emerald-400"
                  : "bg-emerald-950/40";
          return <span key={idx} className={`h-[4px] w-[3px] rounded-[1px] ${color}`} />;
        })}
      </div>
    );
  };

  return (
    <div
      className="flex flex-col gap-[2px] rounded border border-[#252934] bg-[#0e0f12] px-1.5 py-1"
      title={`L/R 实时电平 · True Peak: ${reading.truePeakDbtp.toFixed(1)} dBTP`}
    >
      {bars(reading.peakL)}
      {bars(reading.peakR)}
    </div>
  );
}

export function BroadcastStereoMeter({
  reading,
  targetLufs,
  onReset,
}: {
  reading: StereoMeterReading;
  targetLufs: number;
  onReset: () => void;
}) {
  const peakHoldL = useRef(0);
  const peakHoldR = useRef(0);

  useEffect(() => {
    if (reading.peakL > peakHoldL.current) peakHoldL.current = reading.peakL;
    else peakHoldL.current = Math.max(0, peakHoldL.current - 0.008);
    if (reading.peakR > peakHoldR.current) peakHoldR.current = reading.peakR;
    else peakHoldR.current = Math.max(0, peakHoldR.current - 0.008);
  });

  const isClip = reading.truePeakDbtp > -1.5;
  const segs = 22;

  const renderCol = (label: string, val: number, hold: number) => {
    const lit = Math.round(Math.max(0, Math.min(1, val)) * segs);
    const holdIdx = Math.min(segs - 1, Math.floor(Math.max(0, Math.min(1, hold)) * segs));
    return (
      <div className="flex flex-col items-center gap-0.5">
        <div className="relative flex h-[92px] w-3.5 flex-col-reverse gap-[2px] rounded bg-[#0a0b0e] p-[2px] ring-1 ring-[#252934]">
          {/* -1.5 dBTP ceiling hairline */}
          <span className="pointer-events-none absolute left-0 right-0 top-[14%] z-10 h-px bg-rose-400/80" />
          {Array.from({ length: segs }).map((_, idx) => {
            const active = idx < lit || (hold > 0.02 && idx === holdIdx);
            const bg =
              idx >= 19
                ? active
                  ? "bg-rose-500 shadow-[0_0_4px_rgba(244,63,94,0.8)]"
                  : "bg-rose-950/35"
                : idx >= 15
                  ? active
                    ? "bg-amber-400"
                    : "bg-amber-950/35"
                  : active
                    ? "bg-emerald-400"
                    : "bg-emerald-950/35";
            return <span key={idx} className={`flex-1 rounded-[1px] ${bg}`} />;
          })}
        </div>
        <span className="font-mono text-[9px] text-zinc-500">{label}</span>
      </div>
    );
  };

  return (
    <div className="flex items-center gap-3 rounded-lg border border-[#252934] bg-[#14161b] px-3 py-2">
      <div className="flex items-end gap-1.5">
        {renderCol("L", reading.peakL, peakHoldL.current)}
        {renderCol("R", reading.peakR, peakHoldR.current)}
        <div className="flex h-[92px] flex-col justify-between pb-3.5 font-mono text-[8px] text-zinc-500">
          <span className="text-rose-400">0</span>
          <span>-6</span>
          <span>-18</span>
          <span>-36</span>
          <span>-60</span>
        </div>
      </div>

      <div className="grid min-w-[146px] grid-cols-1 gap-1.5 text-[10px]">
        <div className="flex items-center justify-between rounded bg-[#0e0f12] px-2 py-1 ring-1 ring-[#252934]">
          <span className="text-zinc-500">ST LUFS</span>
          <span className="font-mono font-semibold text-sky-300">
            {reading.shortTermLufs > -59 ? reading.shortTermLufs.toFixed(1) : "-∞"}
          </span>
        </div>
        <div className="flex items-center justify-between rounded bg-[#0e0f12] px-2 py-1 ring-1 ring-[#252934]">
          <span className="text-zinc-500">INT ({targetLufs})</span>
          <span className="font-mono font-semibold text-emerald-300">
            {reading.integratedLufs > -59 ? reading.integratedLufs.toFixed(1) : "-∞"}
          </span>
        </div>
        <div
          className={`flex items-center justify-between rounded px-2 py-1 ring-1 ${
            isClip
              ? "bg-rose-500/20 text-rose-200 ring-rose-500/60"
              : "bg-[#0e0f12] text-zinc-200 ring-[#252934]"
          }`}
        >
          <span className={isClip ? "text-rose-300" : "text-zinc-500"}>TRUE PEAK</span>
          <span className="font-mono font-semibold">
            {reading.truePeakDbtp > -59 ? `${reading.truePeakDbtp.toFixed(1)} dBTP` : "-∞"}
          </span>
        </div>
        <button
          type="button"
          onClick={onReset}
          className="rounded border border-[#252934] bg-[#181b21] py-0.5 text-[9px] text-zinc-400 hover:border-zinc-500 hover:text-zinc-200"
        >
          重置响度峰值
        </button>
      </div>
    </div>
  );
}
