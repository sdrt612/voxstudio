"use client";

import { useRef, useState } from "react";

function polarToCartesian(cx: number, cy: number, r: number, angleDeg: number) {
  const rad = ((angleDeg - 90) * Math.PI) / 180;
  return { x: cx + r * Math.cos(rad), y: cy + r * Math.sin(rad) };
}

function describeArc(cx: number, cy: number, r: number, startAngle: number, endAngle: number): string {
  const start = polarToCartesian(cx, cy, r, endAngle);
  const end = polarToCartesian(cx, cy, r, startAngle);
  const diff = Math.abs(endAngle - startAngle);
  const largeArc = diff > 180 ? 1 : 0;
  const sweep = endAngle >= startAngle ? 0 : 1;
  return `M ${start.x.toFixed(2)} ${start.y.toFixed(2)} A ${r} ${r} 0 ${largeArc} ${sweep} ${end.x.toFixed(2)} ${end.y.toFixed(2)}`;
}

export function RotaryKnob({
  value,
  min,
  max,
  step = 0.01,
  defaultValue,
  bipolar = false,
  size = 28,
  accentColor = "#22d3ee",
  label,
  formatValue,
  disabled = false,
  onChange,
  onDragStart,
  onDragEnd,
}: {
  value: number;
  min: number;
  max: number;
  step?: number;
  defaultValue: number;
  bipolar?: boolean;
  size?: number;
  accentColor?: string;
  label?: string;
  formatValue?: (v: number) => string;
  disabled?: boolean;
  onChange: (next: number) => void;
  onDragStart?: () => void;
  onDragEnd?: () => void;
}) {
  const dragRef = useRef<{ startY: number; startVal: number } | null>(null);
  const [dragging, setDragging] = useState(false);

  const clamped = Math.max(min, Math.min(max, Number.isFinite(value) ? value : defaultValue));
  const norm = max > min ? (clamped - min) / (max - min) : 0.5;
  const startDeg = -135;
  const endDeg = 135;
  const valDeg = startDeg + norm * (endDeg - startDeg);
  const midDeg = bipolar ? 0 : startDeg;

  const cx = size / 2;
  const cy = size / 2;
  const r = size / 2 - 3.2;
  const knobR = size * 0.34;
  const pointer = polarToCartesian(cx, cy, knobR - 1.5, valDeg);

  const quantize = (raw: number) => {
    const c = Math.max(min, Math.min(max, raw));
    const q = Math.round(c / step) * step;
    const dec = step < 1 ? Math.min(3, String(step).split(".")[1]?.length ?? 2) : 0;
    return Number(Math.max(min, Math.min(max, q)).toFixed(dec));
  };

  const handlePointerDown = (e: React.PointerEvent<HTMLDivElement>) => {
    if (disabled) return;
    e.stopPropagation();
    e.preventDefault();
    dragRef.current = { startY: e.clientY, startVal: clamped };
    setDragging(true);
    onDragStart?.();
    e.currentTarget.setPointerCapture(e.pointerId);
  };

  const handlePointerMove = (e: React.PointerEvent<HTMLDivElement>) => {
    const drag = dragRef.current;
    if (!drag || disabled) return;
    const dy = drag.startY - e.clientY;
    const sensitivity = e.shiftKey ? 0.25 : 1;
    const delta = (dy / 110) * (max - min) * sensitivity;
    let next = quantize(drag.startVal + delta);
    if (bipolar && !e.altKey && Math.abs(next) <= (max - min) * 0.025) {
      next = 0;
    }
    if (next !== value) onChange(next);
  };

  const handlePointerUp = () => {
    if (!dragRef.current) return;
    dragRef.current = null;
    setDragging(false);
    onDragEnd?.();
  };

  const handleWheel = (e: React.WheelEvent<HTMLDivElement>) => {
    if (disabled) return;
    e.preventDefault();
    e.stopPropagation();
    const dir = e.deltaY < 0 ? 1 : -1;
    onChange(quantize(clamped + dir * step * (e.shiftKey ? 1 : 2)));
  };

  const valueText = formatValue ? formatValue(clamped) : String(clamped);

  return (
    <div
      className={`inline-flex flex-col items-center select-none ${disabled ? "opacity-40" : "cursor-ns-resize"}`}
      title={label ? `${label}: ${valueText}（上下拖调节，Shift微调，双击复位）` : `${valueText}（双击复位）`}
      onPointerDown={handlePointerDown}
      onPointerMove={handlePointerMove}
      onPointerUp={handlePointerUp}
      onDoubleClick={(e) => {
        e.stopPropagation();
        if (!disabled) onChange(defaultValue);
      }}
      onWheel={handleWheel}
    >
      <svg width={size} height={size} viewBox={`0 0 ${size} ${size}`} className="overflow-visible">
        {/* Background track groove */}
        <path
          d={describeArc(cx, cy, r, startDeg, endDeg)}
          fill="none"
          stroke="#282d38"
          strokeWidth={2.4}
          strokeLinecap="round"
        />
        {/* Active arc */}
        {Math.abs(valDeg - midDeg) > 1.2 && (
          <path
            d={describeArc(cx, cy, r, Math.min(midDeg, valDeg), Math.max(midDeg, valDeg))}
            fill="none"
            stroke={accentColor}
            strokeWidth={2.5}
            strokeLinecap="round"
            style={dragging ? { filter: `drop-shadow(0 0 4px ${accentColor})` } : undefined}
          />
        )}
        {/* Bipolar center notch */}
        {bipolar && (
          <circle cx={cx} cy={cy - r} r={1.0} fill="#71717a" />
        )}
        {/* Machined dial cap */}
        <circle
          cx={cx}
          cy={cy}
          r={knobR}
          fill={dragging ? "#2a2f3b" : "#1c1f27"}
          stroke={dragging ? accentColor : "#3a404f"}
          strokeWidth={1.1}
        />
        {/* Indicator dot / needle */}
        <line
          x1={cx}
          y1={cy}
          x2={pointer.x}
          y2={pointer.y}
          stroke={dragging ? "#ffffff" : accentColor}
          strokeWidth={1.8}
          strokeLinecap="round"
        />
      </svg>
      {label && (
        <span className="mt-0.5 text-[9px] font-medium leading-none tracking-tight text-zinc-400">
          {label}
        </span>
      )}
    </div>
  );
}
