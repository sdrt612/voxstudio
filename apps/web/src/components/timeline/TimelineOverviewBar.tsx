"use client";

import type { TimelineJSON } from "@voxstudio/contracts";
import { useRef } from "react";

import { TRACK_COLORS, clamp } from "./timelineGeometry";

export function TimelineOverviewBar({
  timeline,
  totalMs,
  playheadMs,
  scrollLeft,
  viewportWidth,
  canvasW,
  pxPerSec,
  onScrollTo,
  onZoomChange,
}: {
  timeline: TimelineJSON;
  totalMs: number;
  playheadMs: number;
  scrollLeft: number;
  viewportWidth: number;
  canvasW: number;
  pxPerSec: number;
  onScrollTo: (scrollLeft: number) => void;
  onZoomChange: (nextPxPerSec: number) => void;
}) {
  const barRef = useRef<HTMLDivElement | null>(null);
  const dragRef = useRef<{
    kind: "pan" | "left" | "right";
    startX: number;
    origScrollLeft: number;
    origPxPerSec: number;
    origViewFracStart: number;
    origViewFracEnd: number;
  } | null>(null);

  const safeCanvasW = Math.max(1, canvasW);
  const viewFracStart = clamp(scrollLeft / safeCanvasW, 0, 1);
  const viewFracWidth = clamp(viewportWidth / safeCanvasW, 0.04, 1);
  const viewFracEnd = clamp(viewFracStart + viewFracWidth, 0.04, 1);
  const trackCount = Math.max(1, timeline.tracks.length);

  const handlePointerDown = (e: React.PointerEvent<HTMLElement>, kind: "pan" | "left" | "right") => {
    e.stopPropagation();
    const rect = barRef.current?.getBoundingClientRect();
    if (!rect) return;
    dragRef.current = {
      kind,
      startX: e.clientX,
      origScrollLeft: scrollLeft,
      origPxPerSec: pxPerSec,
      origViewFracStart: viewFracStart,
      origViewFracEnd: viewFracEnd,
    };
    e.currentTarget.setPointerCapture(e.pointerId);
  };

  const handlePointerMove = (e: React.PointerEvent<HTMLElement>) => {
    const drag = dragRef.current;
    const rect = barRef.current?.getBoundingClientRect();
    if (!drag || !rect) return;
    const dxFrac = (e.clientX - drag.startX) / Math.max(1, rect.width);

    if (drag.kind === "pan") {
      const nextFracStart = clamp(drag.origViewFracStart + dxFrac, 0, 1 - viewFracWidth);
      onScrollTo(nextFracStart * safeCanvasW);
      return;
    }

    const totalSec = Math.max(1, totalMs / 1000);
    if (drag.kind === "right") {
      const nextEnd = clamp(drag.origViewFracEnd + dxFrac, drag.origViewFracStart + 0.05, 1);
      const visibleSec = Math.max(2, (nextEnd - drag.origViewFracStart) * totalSec);
      const nextPx = Math.round(clamp(viewportWidth / visibleSec, 35, 360));
      onZoomChange(nextPx);
    } else {
      const nextStart = clamp(drag.origViewFracStart + dxFrac, 0, drag.origViewFracEnd - 0.05);
      const visibleSec = Math.max(2, (drag.origViewFracEnd - nextStart) * totalSec);
      const nextPx = Math.round(clamp(viewportWidth / visibleSec, 35, 360));
      onZoomChange(nextPx);
      onScrollTo(nextStart * totalSec * nextPx);
    }
  };

  const handlePointerUp = () => {
    dragRef.current = null;
  };

  const handleBarClick = (e: React.MouseEvent<HTMLDivElement>) => {
    const rect = barRef.current?.getBoundingClientRect();
    if (!rect) return;
    const clickFrac = clamp((e.clientX - rect.left) / Math.max(1, rect.width), 0, 1);
    const targetStart = clamp(clickFrac - viewFracWidth / 2, 0, 1 - viewFracWidth);
    onScrollTo(targetStart * safeCanvasW);
  };

  return (
    <div className="flex h-[24px] shrink-0 border-b border-[#252934] bg-[#111317]">
      <div className="flex w-[228px] shrink-0 items-center justify-between border-r border-[#252934] px-2.5 text-[9px] font-medium uppercase tracking-wider text-zinc-500">
        <span>全集概览</span>
        <span className="font-mono text-zinc-400">{(totalMs / 1000).toFixed(1)}s</span>
      </div>
      <div
        ref={barRef}
        onClick={handleBarClick}
        className="relative min-w-0 flex-1 cursor-pointer overflow-hidden bg-[#0c0d10]"
      >
        {/* Miniature clips */}
        {timeline.tracks.map((track, tIdx) => {
          const color = TRACK_COLORS[track.track_type] ?? "#0ea5e9";
          const topPct = (tIdx / trackCount) * 84 + 8;
          const hPct = Math.max(10, 72 / trackCount);
          return track.clips.map((clip) => {
            const leftPct = (clip.start_ms / Math.max(1, totalMs)) * 100;
            const widthPct = Math.max(0.4, (clip.duration_ms / Math.max(1, totalMs)) * 100);
            return (
              <span
                key={clip.clip_id}
                style={{
                  left: `${leftPct}%`,
                  width: `${widthPct}%`,
                  top: `${topPct}%`,
                  height: `${hPct}%`,
                  backgroundColor: color,
                }}
                className="pointer-events-none absolute rounded-[1px] opacity-75"
              />
            );
          });
        })}

        {/* Playhead hairline */}
        <span
          style={{ left: `${clamp((playheadMs / Math.max(1, totalMs)) * 100, 0, 100)}%` }}
          className="pointer-events-none absolute bottom-0 top-0 w-px bg-rose-500"
        />

        {/* Interactive viewport window */}
        <div
          style={{
            left: `${viewFracStart * 100}%`,
            width: `${viewFracWidth * 100}%`,
          }}
          onClick={(e) => e.stopPropagation()}
          onPointerDown={(e) => handlePointerDown(e, "pan")}
          onPointerMove={handlePointerMove}
          onPointerUp={handlePointerUp}
          className="absolute bottom-[1px] top-[1px] cursor-grab rounded-[3px] border border-zinc-400/75 bg-white/10 active:cursor-grabbing"
        >
          <span
            onPointerDown={(e) => handlePointerDown(e, "left")}
            onPointerMove={handlePointerMove}
            onPointerUp={handlePointerUp}
            className="absolute bottom-0 left-0 top-0 w-1.5 cursor-ew-resize rounded-l bg-zinc-300/60 hover:bg-sky-400"
          />
          <span
            onPointerDown={(e) => handlePointerDown(e, "right")}
            onPointerMove={handlePointerMove}
            onPointerUp={handlePointerUp}
            className="absolute bottom-0 right-0 top-0 w-1.5 cursor-ew-resize rounded-r bg-zinc-300/60 hover:bg-sky-400"
          />
        </div>
      </div>
    </div>
  );
}
