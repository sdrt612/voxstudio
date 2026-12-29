"use client";

import type { PeaksData } from "@voxstudio/contracts";
import { Pause, Play } from "lucide-react";
import { useEffect, useRef, useState } from "react";

import { api } from "@/lib/api";
import { useVoxStore } from "@/lib/store";

const _peaksCache = new Map<string, PeaksData>();
const _peaksInFlight = new Map<string, Promise<PeaksData>>();

function fetchPeaksCached(assetId: string): Promise<PeaksData> {
  const hit = _peaksCache.get(assetId);
  if (hit) return Promise.resolve(hit);
  const inflight = _peaksInFlight.get(assetId);
  if (inflight) return inflight;
  const p = api
    .getMediaPeaks(assetId)
    .then((data) => {
      _peaksCache.set(assetId, data);
      _peaksInFlight.delete(assetId);
      return data;
    })
    .catch((err) => {
      _peaksInFlight.delete(assetId);
      throw err;
    });
  _peaksInFlight.set(assetId, p);
  return p;
}

export function MiniWaveformPlayer({
  assetId,
  title,
  durationMs,
  height = 38,
}: {
  assetId: string;
  title: string;
  durationMs?: number;
  height?: number;
}) {
  const rootRef = useRef<HTMLDivElement | null>(null);
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const [visible, setVisible] = useState(false);
  const [peaks, setPeaks] = useState<PeaksData | null>(() => _peaksCache.get(assetId) ?? null);
  const { playingAssetId, isPlaying, playAsset, stopAudio } = useVoxStore();
  const active = playingAssetId === assetId && isPlaying;

  useEffect(() => {
    if (_peaksCache.has(assetId)) {
      setPeaks(_peaksCache.get(assetId) ?? null);
      setVisible(true);
      return;
    }
    const el = rootRef.current;
    if (!el || typeof IntersectionObserver === "undefined") {
      setVisible(true);
      return;
    }
    const observer = new IntersectionObserver(
      (entries) => {
        if (entries.some((e) => e.isIntersecting)) {
          setVisible(true);
          observer.disconnect();
        }
      },
      { rootMargin: "120px" },
    );
    observer.observe(el);
    return () => observer.disconnect();
  }, [assetId]);

  useEffect(() => {
    if (!visible && !active) return;
    const hit = _peaksCache.get(assetId);
    if (hit) {
      setPeaks(hit);
      return;
    }
    let cancelled = false;
    fetchPeaksCached(assetId)
      .then((data) => {
        if (!cancelled) setPeaks(data);
      })
      .catch(() => {
        if (!cancelled) setPeaks(null);
      });
    return () => {
      cancelled = true;
    };
  }, [assetId, visible, active]);

  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const ctx = canvas.getContext("2d");
    if (!ctx) return;

    const width = canvas.width;
    const h = canvas.height;
    ctx.clearRect(0, 0, width, h);
    ctx.fillStyle = "#0b111b";
    ctx.fillRect(0, 0, width, h);

    const mid = h / 2;
    ctx.strokeStyle = "#1e293b";
    ctx.beginPath();
    ctx.moveTo(0, mid);
    ctx.lineTo(width, mid);
    ctx.stroke();

    if (!peaks || peaks.max_peaks.length === 0) {
      ctx.fillStyle = "#475569";
      ctx.fillRect(0, mid - 1, width, 2);
      return;
    }

    const total = peaks.max_peaks.length;
    ctx.fillStyle = active ? "#f59e0b" : "#38bdf8";
    const barCount = Math.min(width, 160);
    const barWidth = width / barCount;
    for (let i = 0; i < barCount; i++) {
      const idx = Math.min(total - 1, Math.floor((i / barCount) * total));
      const maxVal = peaks.max_peaks[idx] ?? 0;
      const minVal = peaks.min_peaks[idx] ?? 0;
      const top = mid - Math.min(1, Math.abs(maxVal)) * (h * 0.44);
      const bottom = mid + Math.min(1, Math.abs(minVal)) * (h * 0.44);
      const barH = Math.max(2, bottom - top);
      ctx.fillRect(i * barWidth, top, Math.max(1, barWidth - 0.8), barH);
    }
  }, [peaks, active]);

  const effectiveMs = durationMs ?? peaks?.duration_ms ?? 0;

  return (
    <div ref={rootRef} className="flex items-center gap-2 rounded-lg border border-studio-border bg-studio-bg px-2 py-1.5">
      <button
        type="button"
        onClick={() => (active ? stopAudio() : playAsset(assetId, title))}
        className={`flex h-7 w-7 shrink-0 items-center justify-center rounded-md transition ${
          active
            ? "bg-studio-amber text-slate-950"
            : "bg-studio-accent/20 text-studio-accent hover:bg-studio-accent/35"
        }`}
        aria-label={active ? `停止试听 ${title}` : `试听 ${title}`}
        title={active ? "停止预览" : "试听 Opus 预览流"}
      >
        {active ? <Pause className="h-3.5 w-3.5" /> : <Play className="h-3.5 w-3.5" />}
      </button>
      <canvas
        ref={canvasRef}
        width={260}
        height={height}
        className="h-8 min-w-0 flex-1 rounded"
      />
      <span className="w-12 shrink-0 text-right font-mono text-[11px] text-slate-400">
        {(effectiveMs / 1000).toFixed(2)}s
      </span>
    </div>
  );
}
