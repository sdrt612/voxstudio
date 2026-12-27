"use client";

import { useRef, useState } from "react";

export function AudioFader({
  orientation = "horizontal",
  value,
  min,
  max,
  step = 0.5,
  defaultValue = 0,
  accentColor = "#38bdf8",
  length,
  showTicks = false,
  disabled = false,
  title,
  onChange,
  onDragStart,
  onDragEnd,
}: {
  orientation?: "horizontal" | "vertical";
  value: number;
  min: number;
  max: number;
  step?: number;
  defaultValue?: number;
  accentColor?: string;
  length?: number;
  showTicks?: boolean;
  disabled?: boolean;
  title?: string;
  onChange: (next: number) => void;
  onDragStart?: () => void;
  onDragEnd?: () => void;
}) {
  const trackRef = useRef<HTMLDivElement | null>(null);
  const draggingRef = useRef(false);
  const [dragging, setDragging] = useState(false);

  const clamped = Math.max(min, Math.min(max, Number.isFinite(value) ? value : defaultValue));
  const pct = max > min ? ((clamped - min) / (max - min)) * 100 : 0;

  const updateFromClientPos = (clientX: number, clientY: number, fine: boolean) => {
    const el = trackRef.current;
    if (!el) return;
    const rect = el.getBoundingClientRect();
    let norm: number;
    if (orientation === "vertical") {
      norm = 1 - (clientY - rect.top) / Math.max(1, rect.height);
    } else {
      norm = (clientX - rect.left) / Math.max(1, rect.width);
    }
    norm = Math.max(0, Math.min(1, norm));
    let next = min + norm * (max - min);
    const effStep = fine ? step * 0.5 : step;
    next = Math.round(next / effStep) * effStep;
    const dec = effStep < 1 ? Math.min(2, String(effStep).split(".")[1]?.length ?? 1) : 0;
    next = Number(Math.max(min, Math.min(max, next)).toFixed(dec));
    if (Math.abs(next - defaultValue) <= (max - min) * 0.015 && !fine) {
      next = defaultValue;
    }
    onChange(next);
  };

  const handlePointerDown = (e: React.PointerEvent<HTMLDivElement>) => {
    if (disabled) return;
    e.stopPropagation();
    draggingRef.current = true;
    setDragging(true);
    onDragStart?.();
    e.currentTarget.setPointerCapture(e.pointerId);
    updateFromClientPos(e.clientX, e.clientY, e.shiftKey);
  };

  const handlePointerMove = (e: React.PointerEvent<HTMLDivElement>) => {
    if (!draggingRef.current || disabled) return;
    updateFromClientPos(e.clientX, e.clientY, e.shiftKey);
  };

  const handlePointerUp = () => {
    if (!draggingRef.current) return;
    draggingRef.current = false;
    setDragging(false);
    onDragEnd?.();
  };

  if (orientation === "vertical") {
    const h = length ?? 116;
    const ticks = showTicks ? [100, 83, 66, 48, 25, 0] : [];
    return (
      <div
        ref={trackRef}
        style={{ height: h }}
        title={title ?? "上下拖拽调节（双击归零）"}
        onPointerDown={handlePointerDown}
        onPointerMove={handlePointerMove}
        onPointerUp={handlePointerUp}
        onDoubleClick={(e) => {
          e.stopPropagation();
          if (!disabled) onChange(defaultValue);
        }}
        className={`relative flex w-7 items-center justify-center select-none touch-none ${
          disabled ? "opacity-40" : "cursor-ns-resize"
        }`}
      >
        {ticks.map((t) => (
          <span
            key={t}
            style={{ bottom: `${t}%` }}
            className="pointer-events-none absolute left-0 h-px w-1.5 bg-zinc-700"
          />
        ))}
        {ticks.map((t) => (
          <span
            key={`r-${t}`}
            style={{ bottom: `${t}%` }}
            className="pointer-events-none absolute right-0 h-px w-1.5 bg-zinc-700"
          />
        ))}
        {/* Recessed track slot */}
        <div className="relative h-full w-[3px] rounded-full bg-[#0b0c0f] ring-1 ring-white/5">
          <div
            style={{ height: `${pct}%`, backgroundColor: accentColor }}
            className="absolute bottom-0 left-0 right-0 rounded-full opacity-90"
          />
        </div>
        {/* Machined console fader cap */}
        <div
          style={{ bottom: `calc(${pct}% - 7px)` }}
          className={`pointer-events-none absolute left-1/2 flex h-[14px] w-[22px] -translate-x-1/2 items-center justify-center rounded-[3px] border bg-gradient-to-b from-zinc-300 via-zinc-200 to-zinc-400 shadow-[0_2px_6px_rgba(0,0,0,0.7)] ${
            dragging ? "border-sky-300" : "border-zinc-500"
          }`}
        >
          <span className="h-[1.5px] w-3.5 rounded-full bg-zinc-900" />
        </div>
      </div>
    );
  }

  return (
    <div
      ref={trackRef}
      style={length ? { width: length } : undefined}
      title={title ?? "拖拽调节（双击复位）"}
      onPointerDown={handlePointerDown}
      onPointerMove={handlePointerMove}
      onPointerUp={handlePointerUp}
      onDoubleClick={(e) => {
        e.stopPropagation();
        if (!disabled) onChange(defaultValue);
      }}
      className={`relative flex h-4 items-center select-none touch-none ${
        length ? "" : "flex-1"
      } ${disabled ? "opacity-40" : "cursor-ew-resize"}`}
    >
      {/* Recessed horizontal groove */}
      <div className="relative h-[3px] w-full rounded-full bg-[#0a0b0e] ring-1 ring-white/5">
        <div
          style={{ width: `${pct}%`, backgroundColor: accentColor }}
          className="h-full rounded-full"
        />
      </div>
      {/* Slim machined horizontal thumb */}
      <div
        style={{ left: `calc(${pct}% - 3px)` }}
        className={`pointer-events-none absolute top-1/2 h-3 w-[6px] -translate-y-1/2 rounded-[2px] border shadow-[0_1px_4px_rgba(0,0,0,0.8)] ${
          dragging ? "border-white bg-white" : "border-zinc-300 bg-zinc-100"
        }`}
      />
    </div>
  );
}
