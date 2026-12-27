"use client";

import type {
  AudioClip,
  PanEnvelopePoint,
  PeaksData,
  ReviewAnnotation,
  TimelineJSON,
  TimelineTrack,
  VolumeEnvelopePoint,
} from "@voxstudio/contracts";
import { useEffect, useImperativeHandle, useMemo, useRef, useState, forwardRef } from "react";

import { api } from "@/lib/api";
import { formatTimecode } from "@/lib/audio-engine/envelope";

import { TrackHeaderList } from "./TrackHeaderList";
import {
  DB_RANGE,
  MAX_DB,
  MIN_CLIP_MS,
  MIN_DB,
  RULER_H,
  clamp,
  computeSnapTarget,
  findTrackAtY,
  gainYToDb,
  getTotalCanvasHeight,
  hitTestAnnotation,
  hitTestClip,
  resolveMagneticPush,
  yToPan,
  type EnvelopeMode,
  type HitZone,
  type LongGapInterval,
  type TimelineTool,
} from "./timelineGeometry";
import { drawTimelineCanvas } from "./timelineRenderer";

export interface TimelineCanvasHandle {
  scrollTo: (scrollLeft: number) => void;
  getViewport: () => { scrollLeft: number; clientWidth: number; canvasW: number; totalMs: number };
}

type DragMode =
  | { kind: "playhead" }
  | { kind: "marquee"; startX: number; startY: number }
  | {
      kind: "move";
      origTrackId: string;
      currentTrackId: string;
      clipId: string;
      startX: number;
      origStartMs: number;
      coupledIds: string[];
      origStarts: Record<string, number>;
      origTimeline: TimelineJSON;
    }
  | {
      kind: "trim_left";
      trackId: string;
      clipId: string;
      startX: number;
      origStartMs: number;
      origDurationMs: number;
      origOffsetMs: number;
    }
  | {
      kind: "trim_right";
      trackId: string;
      clipId: string;
      startX: number;
      origDurationMs: number;
      origOffsetMs: number;
      sourceDurationMs: number | null;
      isLoop: boolean;
    }
  | {
      kind: "rate_stretch";
      trackId: string;
      clipId: string;
      startX: number;
      origDurationMs: number;
      origRate: number;
    }
  | { kind: "fade_in"; trackId: string; clipId: string; startX: number; origMs: number }
  | { kind: "fade_out"; trackId: string; clipId: string; startX: number; origMs: number }
  | { kind: "gain"; trackId: string; clipId: string; startY: number; origGainDb: number; clipH: number }
  | { kind: "pan"; trackId: string; clipId: string; startY: number; origPan: number; clipH: number }
  | {
      kind: "envelope_point";
      trackId: string;
      clipId: string;
      pointIndex: number;
      clipGainDb: number;
      clipStartMs: number;
      clipDurationMs: number;
      cy: number;
      clipH: number;
    }
  | {
      kind: "pan_point";
      trackId: string;
      clipId: string;
      pointIndex: number;
      clipPan: number;
      clipStartMs: number;
      clipDurationMs: number;
      cy: number;
      clipH: number;
    };

interface HoverState {
  trackId: string | null;
  clipId: string | null;
  zone: HitZone | null;
  pointIndex?: number;
  x: number;
  y: number;
  annotation?: ReviewAnnotation | null;
}

export const TimelineCanvas = forwardRef<
  TimelineCanvasHandle,
  {
    timeline: TimelineJSON;
    playheadMs: number;
    pxPerSec: number;
    tool: TimelineTool;
    envelopeMode: EnvelopeMode;
    loopRegion: { startMs: number | null; endMs: number | null; enabled: boolean };
    stripSilenceGaps: readonly LongGapInterval[];
    selectedClipId: string | null;
    selectedClipIds: readonly string[];
    selectedTrackId: string | null;
    trackMeters: Record<string, number>;
    assetNames: Record<string, string>;
    lineTextMap: Record<string, string>;
    characterNameMap: Record<string, string>;
    takeBadgeMap: Record<string, string>;
    takeCountMap: Record<string, number>;
    annotations?: ReviewAnnotation[];
    onSeek: (ms: number) => void;
    onSelectClip: (trackId: string | null, clipId: string | null) => void;
    onSelectTrack: (trackId: string) => void;
    onSelectClips: (trackId: string | null, clipIds: string[]) => void;
    onToggleClipSelection: (trackId: string, clipId: string) => void;
    onUpdateTimeline: (next: TimelineJSON, pushHistory?: boolean) => void;
    onCommitHistory: (beforeSnapshot: TimelineJSON) => void;
    onChangePxPerSec: (nextPxPerSec: number) => void;
    onOpenTakeSwitcher: (trackId: string, clipId: string, clientX: number, clientY: number) => void;
    onClipContextMenu: (trackId: string, clipId: string, clientX: number, clientY: number) => void;
    onClipDoubleClick?: (trackId: string, clipId: string) => void;
    onDropAsset: (trackId: string, startMs: number, asset: { media_asset_id: string; name: string; duration_ms: number }) => void;
    onViewportChange?: (vp: { scrollLeft: number; clientWidth: number; canvasW: number; totalMs: number }) => void;
    onHoverHint?: (hint: string) => void;
  }
>(function TimelineCanvas(
  {
    timeline,
    playheadMs,
    pxPerSec,
    tool,
    envelopeMode,
    loopRegion,
    stripSilenceGaps,
    selectedClipId,
    selectedClipIds,
    selectedTrackId,
    trackMeters,
    assetNames,
    lineTextMap,
    characterNameMap,
    takeBadgeMap,
    takeCountMap,
    annotations = [],
    onSeek,
    onSelectClip,
    onSelectTrack,
    onSelectClips,
    onToggleClipSelection,
    onUpdateTimeline,
    onCommitHistory,
    onChangePxPerSec,
    onOpenTakeSwitcher,
    onClipContextMenu,
    onClipDoubleClick,
    onDropAsset,
    onViewportChange,
    onHoverHint,
  },
  ref,
) {
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const scrollRef = useRef<HTMLDivElement | null>(null);
  const peaksCache = useRef<Map<string, PeaksData>>(new Map());
  const [peaksVersion, setPeaksVersion] = useState(0);

  const dragRef = useRef<DragMode | null>(null);
  const beforeDragRef = useRef<TimelineJSON | null>(null);
  const didMutateRef = useRef(false);
  const pendingZoomScrollRef = useRef<number | null>(null);

  const [hover, setHover] = useState<HoverState | null>(null);
  const [hud, setHud] = useState<{ text: string; x: number; y: number } | null>(null);
  const [snapGuideMs, setSnapGuideMs] = useState<number | null>(null);
  const [cursorStyle, setCursorStyle] = useState<string>("default");
  const [marqueeBox, setMarqueeBox] = useState<{ x1: number; y1: number; x2: number; y2: number } | null>(null);
  const [dropPreview, setDropPreview] = useState<{
    trackId: string;
    startMs: number;
    durationMs: number;
    label: string;
  } | null>(null);
  const [viewportMetrics, setViewportMetrics] = useState<{ left: number; width: number }>({
    left: 0,
    width: 1200,
  });

  const anySolo = useMemo(() => timeline.tracks.some((t) => t.solo), [timeline.tracks]);

  const totalMs = Math.max(
    14000,
    ...timeline.tracks.flatMap((t) => t.clips.map((c) => c.start_ms + c.duration_ms + 3000)),
    ...annotations.map((a) => a.timestamp_ms + 2500),
    playheadMs + 2500,
  );
  const canvasW = Math.max(920, Math.ceil((totalMs / 1000) * pxPerSec));
  const canvasH = getTotalCanvasHeight(timeline.tracks);

  useImperativeHandle(
    ref,
    () => ({
      scrollTo: (left: number) => {
        if (scrollRef.current) scrollRef.current.scrollLeft = Math.max(0, left);
      },
      getViewport: () => ({
        scrollLeft: scrollRef.current?.scrollLeft ?? 0,
        clientWidth: scrollRef.current?.clientWidth ?? 900,
        canvasW,
        totalMs,
      }),
    }),
    [canvasW, totalMs],
  );

  // Report viewport metrics to Overview Minimap and drive virtual-viewport Canvas rendering
  useEffect(() => {
    const el = scrollRef.current;
    if (!el) return;
    const emit = () => {
      const nextLeft = el.scrollLeft;
      const nextWidth = Math.max(300, el.clientWidth || 1200);
      setViewportMetrics((prev) =>
        prev.left === nextLeft && prev.width === nextWidth ? prev : { left: nextLeft, width: nextWidth },
      );
      onViewportChange?.({
        scrollLeft: nextLeft,
        clientWidth: el.clientWidth,
        canvasW,
        totalMs,
      });
    };
    emit();
    const ro = new ResizeObserver(emit);
    ro.observe(el);
    el.addEventListener("scroll", emit, { passive: true });
    return () => {
      ro.disconnect();
      el.removeEventListener("scroll", emit);
    };
  }, [canvasW, totalMs, onViewportChange]);

  useEffect(() => {
    if (pendingZoomScrollRef.current !== null && scrollRef.current) {
      scrollRef.current.scrollLeft = Math.max(0, pendingZoomScrollRef.current);
      pendingZoomScrollRef.current = null;
    }
  }, [pxPerSec]);

  useEffect(() => {
    const el = scrollRef.current;
    if (!el) return;
    const onWheel = (e: WheelEvent) => {
      if (e.ctrlKey || e.metaKey) {
        e.preventDefault();
        const rect = el.getBoundingClientRect();
        const pointerOffsetX = e.clientX - rect.left;
        const anchorSec = (el.scrollLeft + pointerOffsetX) / Math.max(1, pxPerSec);
        const nextPx = Math.round(clamp(pxPerSec * (e.deltaY < 0 ? 1.15 : 0.87), 35, 360));
        if (nextPx !== pxPerSec) {
          pendingZoomScrollRef.current = anchorSec * nextPx - pointerOffsetX;
          onChangePxPerSec(nextPx);
        }
      } else if (e.shiftKey && Math.abs(e.deltaY) > Math.abs(e.deltaX)) {
        e.preventDefault();
        el.scrollLeft += e.deltaY;
      }
    };
    el.addEventListener("wheel", onWheel, { passive: false });
    return () => el.removeEventListener("wheel", onWheel);
  }, [pxPerSec, onChangePxPerSec]);

  useEffect(() => {
    let active = true;
    const missing = new Set<string>();
    for (const track of timeline.tracks) {
      for (const clip of track.clips) {
        if (!peaksCache.current.has(clip.media_asset_id)) missing.add(clip.media_asset_id);
      }
    }
    if (missing.size === 0) return;
    Promise.all(
      Array.from(missing).map((id) =>
        api
          .getMediaPeaks(id)
          .then((p) => {
            peaksCache.current.set(id, p);
          })
          .catch(() => undefined),
      ),
    ).then(() => {
      if (active) setPeaksVersion((v) => v + 1);
    });
    return () => {
      active = false;
    };
  }, [timeline]);

  const viewW = Math.max(300, Math.min(canvasW, viewportMetrics.width || 1200));
  const viewLeft = Math.max(0, Math.min(Math.max(0, canvasW - viewW), viewportMetrics.left));

  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const ctx = canvas.getContext("2d");
    if (!ctx) return;

    // Virtual-viewport backing canvas avoids Chromium's ~32,767px max canvas width on long episodes
    const dpr = window.devicePixelRatio || 1;
    canvas.width = Math.ceil(viewW * dpr);
    canvas.height = Math.ceil(canvasH * dpr);
    ctx.setTransform(dpr, 0, 0, dpr, -viewLeft * dpr, 0);

    const drag = dragRef.current;
    drawTimelineCanvas(ctx, {
      timeline,
      playheadMs,
      pxPerSec,
      totalMs,
      canvasW,
      canvasH,
      selectedClipId,
      selectedClipIds,
      anySolo,
      tool,
      envelopeMode,
      loopRegion,
      stripSilenceGaps,
      assetNames,
      lineTextMap,
      characterNameMap,
      takeBadgeMap,
      annotations,
      peaksCache: peaksCache.current,
      hover,
      activeDragKind: drag?.kind ?? null,
      activeDragClipId: drag && "clipId" in drag ? drag.clipId : null,
      activeMoveTargetTrackId: drag?.kind === "move" ? drag.currentTrackId : null,
      snapGuideMs,
      marqueeBox,
      dropPreview,
    });
  }, [
    timeline,
    playheadMs,
    pxPerSec,
    selectedClipId,
    selectedClipIds,
    canvasW,
    canvasH,
    viewW,
    viewLeft,
    totalMs,
    peaksVersion,
    assetNames,
    lineTextMap,
    characterNameMap,
    takeBadgeMap,
    annotations,
    anySolo,
    hover,
    snapGuideMs,
    tool,
    envelopeMode,
    loopRegion,
    stripSilenceGaps,
    marqueeBox,
    dropPreview,
  ]);

  const toCanvasCoords = (e: React.PointerEvent<HTMLCanvasElement> | React.MouseEvent<HTMLCanvasElement> | React.DragEvent<HTMLCanvasElement>) => {
    const scroller = scrollRef.current;
    if (scroller) {
      const sRect = scroller.getBoundingClientRect();
      return {
        x: e.clientX - sRect.left + scroller.scrollLeft,
        y: e.clientY - sRect.top + scroller.scrollTop,
      };
    }
    const rect = canvasRef.current!.getBoundingClientRect();
    return { x: e.clientX - rect.left, y: e.clientY - rect.top };
  };

  const applyClipSplit = (track: TimelineTrack, clip: AudioClip, splitMs: number) => {
    if (splitMs <= clip.start_ms + 50 || splitMs >= clip.start_ms + clip.duration_ms - 50) return;
    const leftDur = Math.round(splitMs - clip.start_ms);
    const rightDur = clip.duration_ms - leftDur;
    const left: AudioClip = {
      ...clip,
      duration_ms: leftDur,
      fade_in_ms: Math.min(clip.fade_in_ms, Math.floor(leftDur / 2)),
      fade_out_ms: Math.min(Math.max(8, clip.fade_out_ms), Math.floor(leftDur / 2)),
      volume_envelope: clip.volume_envelope.filter((p) => p.offset_ms <= leftDur),
      pan_envelope: (clip.pan_envelope ?? []).filter((p) => p.offset_ms <= leftDur),
    };
    const right: AudioClip = {
      ...clip,
      clip_id: `clip-${Date.now().toString(36)}`,
      start_ms: Math.round(splitMs),
      duration_ms: rightDur,
      source_offset_ms: clip.source_offset_ms + Math.round(leftDur * (clip.playback_rate ?? 1)),
      fade_in_ms: Math.min(Math.max(8, clip.fade_in_ms), Math.floor(rightDur / 2)),
      fade_out_ms: Math.min(clip.fade_out_ms, Math.floor(rightDur / 2)),
      volume_envelope: clip.volume_envelope
        .filter((p) => p.offset_ms >= leftDur)
        .map((p) => ({ ...p, offset_ms: p.offset_ms - leftDur })),
      pan_envelope: (clip.pan_envelope ?? [])
        .filter((p) => p.offset_ms >= leftDur)
        .map((p) => ({ ...p, offset_ms: p.offset_ms - leftDur })),
    };
    onUpdateTimeline(
      {
        ...timeline,
        tracks: timeline.tracks.map((t) =>
          t.track_id === track.track_id
            ? {
                ...t,
                clips: t.clips
                  .flatMap((c) => (c.clip_id === clip.clip_id ? [left, right] : [c]))
                  .sort((a, b) => a.start_ms - b.start_ms),
              }
            : t,
        ),
      },
      true,
    );
    onSelectClip(track.track_id, right.clip_id);
  };

  const handleDragOver = (e: React.DragEvent<HTMLCanvasElement>) => {
    if (!e.dataTransfer.types.includes("application/x-vox-asset")) return;
    e.preventDefault();
    e.dataTransfer.dropEffect = "copy";
    const { x, y } = toCanvasCoords(e);
    const layout = findTrackAtY(timeline.tracks, y);
    if (!layout) {
      setDropPreview(null);
      return;
    }
    const track = timeline.tracks[layout.index];
    if (!track) return;
    const startMs = Math.max(0, Math.round((x / pxPerSec) * 1000));
    setDropPreview({ trackId: track.track_id, startMs, durationMs: 2500, label: "松手入轨" });
    onHoverHint?.(`松手放置到「${track.name}」· ${formatTimecode(startMs)}`);
  };

  const handleDrop = (e: React.DragEvent<HTMLCanvasElement>) => {
    const raw = e.dataTransfer.getData("application/x-vox-asset");
    setDropPreview(null);
    if (!raw) return;
    e.preventDefault();
    try {
      const asset = JSON.parse(raw) as { media_asset_id: string; name: string; duration_ms: number };
      const { x, y } = toCanvasCoords(e);
      const layout = findTrackAtY(timeline.tracks, y);
      const track = layout ? timeline.tracks[layout.index] : timeline.tracks[0];
      if (!track) return;
      const startMs = Math.max(0, Math.round((x / pxPerSec) * 1000));
      onDropAsset(track.track_id, startMs, asset);
    } catch {
      // ignore invalid drag payload
    }
  };

  const handleContextMenu = (e: React.MouseEvent<HTMLCanvasElement>) => {
    const { x, y } = toCanvasCoords(e);
    if (y <= RULER_H) return;
    const hit = hitTestClip(timeline, x, y, pxPerSec, { envelopeMode, tool, takeCountMap });
    if (!hit) return;
    e.preventDefault();
    if (!selectedClipIds.includes(hit.clip.clip_id)) {
      onSelectClip(hit.track.track_id, hit.clip.clip_id);
    }
    onClipContextMenu(hit.track.track_id, hit.clip.clip_id, e.clientX, e.clientY);
  };

  const handleDoubleClick = (e: React.MouseEvent<HTMLCanvasElement>) => {
    if (tool !== "select") return;
    const { x, y } = toCanvasCoords(e);
    if (y <= RULER_H) return;
    const hit = hitTestClip(timeline, x, y, pxPerSec, { envelopeMode, tool, takeCountMap });
    if (!hit) return;

    const cx = (hit.clip.start_ms / 1000) * pxPerSec;
    const cw = Math.max(14, (hit.clip.duration_ms / 1000) * pxPerSec);
    const offsetMs = Math.round(clamp(((x - cx) / cw) * hit.clip.duration_ms, 0, hit.clip.duration_ms));

    if (hit.zone === "pan") {
      const nextPt: PanEnvelopePoint = { offset_ms: offsetMs, pan: 0 };
      onUpdateTimeline(
        {
          ...timeline,
          tracks: timeline.tracks.map((t) =>
            t.track_id === hit.track.track_id
              ? {
                  ...t,
                  clips: t.clips.map((c) =>
                    c.clip_id === hit.clip.clip_id
                      ? { ...c, pan_envelope: [...(c.pan_envelope ?? []), nextPt].sort((a, b) => a.offset_ms - b.offset_ms) }
                      : c,
                  ),
                }
              : t,
          ),
        },
        true,
      );
      setHud({ text: `已添加声像点 ${(offsetMs / 1000).toFixed(2)}s`, x, y });
      window.setTimeout(() => setHud(null), 1200);
      return;
    }

    if (hit.zone === "gain") {
      const nextPt: VolumeEnvelopePoint = { offset_ms: offsetMs, gain_db: 0 };
      onUpdateTimeline(
        {
          ...timeline,
          tracks: timeline.tracks.map((t) =>
            t.track_id === hit.track.track_id
              ? {
                  ...t,
                  clips: t.clips.map((c) =>
                    c.clip_id === hit.clip.clip_id
                      ? { ...c, volume_envelope: [...c.volume_envelope, nextPt].sort((a, b) => a.offset_ms - b.offset_ms) }
                      : c,
                  ),
                }
              : t,
          ),
        },
        true,
      );
      setHud({ text: `已添加音量点 ${(offsetMs / 1000).toFixed(2)}s`, x, y });
      window.setTimeout(() => setHud(null), 1200);
      return;
    }

    // Double-clicking clip body opens precision Clip Detail Editor in bottom dock
    onSelectClip(hit.track.track_id, hit.clip.clip_id);
    onClipDoubleClick?.(hit.track.track_id, hit.clip.clip_id);
  };

  const handlePointerDown = (e: React.PointerEvent<HTMLCanvasElement>) => {
    if (e.button === 2) return;
    const { x, y } = toCanvasCoords(e);
    const clickedMs = Math.max(0, Math.round((x / pxPerSec) * 1000));

    if (y <= RULER_H) {
      const ann = hitTestAnnotation(annotations, x, y, pxPerSec);
      onSeek(ann ? ann.timestamp_ms : clickedMs);
      dragRef.current = { kind: "playhead" };
      e.currentTarget.setPointerCapture(e.pointerId);
      return;
    }

    if (tool === "track_forward") {
      const allIds = timeline.tracks.flatMap((t) =>
        t.clips.filter((c) => c.start_ms + c.duration_ms >= clickedMs).map((c) => c.clip_id),
      );
      onSelectClips(findTrackAtY(timeline.tracks, y)?.trackId ?? null, allIds);
      setHud({ text: `已向后选中 ${allIds.length} 个片段`, x, y });
      window.setTimeout(() => setHud(null), 1400);
      return;
    }

    const hit = hitTestClip(timeline, x, y, pxPerSec, { envelopeMode, tool, takeCountMap });
    if (!hit) {
      if (!e.shiftKey) onSelectClip(null, null);
      onSeek(clickedMs);
      if (tool === "select") {
        dragRef.current = { kind: "marquee", startX: x, startY: y };
        setMarqueeBox({ x1: x, y1: y, x2: x, y2: y });
        e.currentTarget.setPointerCapture(e.pointerId);
      }
      return;
    }

    if (hit.zone === "take_badge") {
      onSelectClip(hit.track.track_id, hit.clip.clip_id);
      onOpenTakeSwitcher(hit.track.track_id, hit.clip.clip_id, e.clientX, e.clientY);
      return;
    }
    if (tool === "blade") {
      applyClipSplit(hit.track, hit.clip, clickedMs);
      return;
    }
    if (hit.zone === "envelope_point" && e.altKey && hit.pointIndex !== undefined) {
      const rmIdx = hit.pointIndex;
      onUpdateTimeline(
        {
          ...timeline,
          tracks: timeline.tracks.map((t) =>
            t.track_id === hit.track.track_id
              ? { ...t, clips: t.clips.map((c) => (c.clip_id === hit.clip.clip_id ? { ...c, volume_envelope: c.volume_envelope.filter((_, i) => i !== rmIdx) } : c)) }
              : t,
          ),
        },
        true,
      );
      return;
    }
    if (hit.zone === "pan_point" && e.altKey && hit.pointIndex !== undefined) {
      const rmIdx = hit.pointIndex;
      onUpdateTimeline(
        {
          ...timeline,
          tracks: timeline.tracks.map((t) =>
            t.track_id === hit.track.track_id
              ? { ...t, clips: t.clips.map((c) => (c.clip_id === hit.clip.clip_id ? { ...c, pan_envelope: (c.pan_envelope ?? []).filter((_, i) => i !== rmIdx) } : c)) }
              : t,
          ),
        },
        true,
      );
      return;
    }

    if (e.shiftKey && hit.zone === "body") {
      onToggleClipSelection(hit.track.track_id, hit.clip.clip_id);
      return;
    }

    const baseSelected = selectedClipIds.includes(hit.clip.clip_id) ? [...selectedClipIds] : [hit.clip.clip_id];
    if (!selectedClipIds.includes(hit.clip.clip_id)) {
      onSelectClip(hit.track.track_id, hit.clip.clip_id);
    }

    beforeDragRef.current = timeline;
    didMutateRef.current = false;
    const cy = hit.layout.y + hit.layout.clipPadY;
    const ch = hit.layout.clipH;

    if (hit.zone === "fade_in") {
      dragRef.current = { kind: "fade_in", trackId: hit.track.track_id, clipId: hit.clip.clip_id, startX: x, origMs: hit.clip.fade_in_ms };
      setHud({ text: `淡入 ${hit.clip.fade_in_ms} ms`, x, y });
    } else if (hit.zone === "fade_out") {
      dragRef.current = { kind: "fade_out", trackId: hit.track.track_id, clipId: hit.clip.clip_id, startX: x, origMs: hit.clip.fade_out_ms };
      setHud({ text: `淡出 ${hit.clip.fade_out_ms} ms`, x, y });
    } else if (hit.zone === "rate_stretch") {
      dragRef.current = { kind: "rate_stretch", trackId: hit.track.track_id, clipId: hit.clip.clip_id, startX: x, origDurationMs: hit.clip.duration_ms, origRate: hit.clip.playback_rate ?? 1.0 };
      setHud({ text: `变速 ${(hit.clip.playback_rate ?? 1.0).toFixed(2)}x`, x, y });
    } else if (hit.zone === "trim_left") {
      dragRef.current = { kind: "trim_left", trackId: hit.track.track_id, clipId: hit.clip.clip_id, startX: x, origStartMs: hit.clip.start_ms, origDurationMs: hit.clip.duration_ms, origOffsetMs: hit.clip.source_offset_ms };
      setHud({ text: `起点 ${formatTimecode(hit.clip.start_ms)}`, x, y });
    } else if (hit.zone === "trim_right") {
      const peaks = peaksCache.current.get(hit.clip.media_asset_id);
      dragRef.current = { kind: "trim_right", trackId: hit.track.track_id, clipId: hit.clip.clip_id, startX: x, origDurationMs: hit.clip.duration_ms, origOffsetMs: hit.clip.source_offset_ms, sourceDurationMs: peaks && peaks.duration_ms > 0 ? peaks.duration_ms : null, isLoop: hit.track.track_type === "room_tone" };
      setHud({ text: `时长 ${(hit.clip.duration_ms / 1000).toFixed(2)}s`, x, y });
    } else if (hit.zone === "envelope_point" && hit.pointIndex !== undefined) {
      dragRef.current = { kind: "envelope_point", trackId: hit.track.track_id, clipId: hit.clip.clip_id, pointIndex: hit.pointIndex, clipGainDb: hit.clip.gain_db, clipStartMs: hit.clip.start_ms, clipDurationMs: hit.clip.duration_ms, cy, clipH: ch };
    } else if (hit.zone === "pan_point" && hit.pointIndex !== undefined) {
      dragRef.current = { kind: "pan_point", trackId: hit.track.track_id, clipId: hit.clip.clip_id, pointIndex: hit.pointIndex, clipPan: hit.clip.pan ?? 0, clipStartMs: hit.clip.start_ms, clipDurationMs: hit.clip.duration_ms, cy, clipH: ch };
    } else if (hit.zone === "gain") {
      dragRef.current = { kind: "gain", trackId: hit.track.track_id, clipId: hit.clip.clip_id, startY: y, origGainDb: hit.clip.gain_db, clipH: ch };
      setHud({ text: `音量 ${hit.clip.gain_db >= 0 ? "+" : ""}${hit.clip.gain_db.toFixed(1)} dB`, x, y });
    } else if (hit.zone === "pan") {
      dragRef.current = { kind: "pan", trackId: hit.track.track_id, clipId: hit.clip.clip_id, startY: y, origPan: hit.clip.pan ?? 0, clipH: ch };
    } else {
      const coupled = new Set<string>(baseSelected);
      const allClips = timeline.tracks.flatMap((t) => t.clips);
      const groupIds = new Set(allClips.filter((c) => coupled.has(c.clip_id) && c.group_id).map((c) => c.group_id!));
      if (groupIds.size > 0) {
        for (const c of allClips) {
          if (c.group_id && groupIds.has(c.group_id)) coupled.add(c.clip_id);
        }
      }
      if (!e.altKey) {
        let added = true;
        while (added) {
          added = false;
          for (const c of allClips) {
            if (c.anchor_clip_id && coupled.has(c.anchor_clip_id) && !coupled.has(c.clip_id)) {
              coupled.add(c.clip_id);
              added = true;
            }
          }
        }
      }
      const origStarts: Record<string, number> = {};
      for (const c of allClips) {
        if (coupled.has(c.clip_id)) origStarts[c.clip_id] = c.start_ms;
      }
      dragRef.current = {
        kind: "move",
        origTrackId: hit.track.track_id,
        currentTrackId: hit.track.track_id,
        clipId: hit.clip.clip_id,
        startX: x,
        origStartMs: hit.clip.start_ms,
        coupledIds: Array.from(coupled),
        origStarts,
        origTimeline: timeline,
      };
      setCursorStyle("grabbing");
      setHud({ text: coupled.size > 1 ? `联动移动 ${coupled.size} 个片段` : `开始 ${formatTimecode(hit.clip.start_ms)}`, x, y });
    }
    e.currentTarget.setPointerCapture(e.pointerId);
  };

  const handlePointerMove = (e: React.PointerEvent<HTMLCanvasElement>) => {
    const { x, y } = toCanvasCoords(e);
    const drag = dragRef.current;

    if (!drag) {
      if (tool === "blade") {
        setCursorStyle("crosshair");
        onHoverHint?.("刀片模式：点击任意片段位置切分（自动施加微淡入淡出）");
        const hit = y > RULER_H ? hitTestClip(timeline, x, y, pxPerSec, { envelopeMode, tool, takeCountMap }) : null;
        setHover({ trackId: hit?.track.track_id ?? null, clipId: hit?.clip.clip_id ?? null, zone: hit?.zone ?? null, x, y, annotation: null });
        return;
      }
      if (tool === "track_forward") {
        setCursorStyle("e-resize");
        onHoverHint?.("向后全选：点击任意时间点选中其后全部片段");
        return;
      }
      if (y <= RULER_H) {
        const ann = hitTestAnnotation(annotations, x, y, pxPerSec);
        setCursorStyle(ann ? "pointer" : "col-resize");
        onHoverHint?.(ann ? `审片批注：${ann.comment}` : "拖拽标尺定位播放头 · Ctrl+滚轮锚点缩放");
        setHover((prev) =>
          prev && prev.clipId === null && prev.annotation?.annotation_id === ann?.annotation_id
            ? prev
            : { trackId: null, clipId: null, zone: null, x, y, annotation: ann },
        );
        return;
      }
      const hit = hitTestClip(timeline, x, y, pxPerSec, { envelopeMode, tool, takeCountMap });
      if (!hit) {
        setCursorStyle("default");
        onHoverHint?.("拖拽框选多个片段 · 从右侧素材库拖放 BGM/SFX 至任意轨道");
        setHover((prev) => (prev === null ? prev : null));
        return;
      }
      const hints: Record<HitZone, string> = {
        take_badge: "点击原地切换 Take 版本或展开到叠声轨拼接",
        fade_in: "左右拖拽调整淡入时长（Raised-Cosine 零爆音）",
        fade_out: "左右拖拽调整淡出时长（Raised-Cosine 零爆音）",
        trim_left: "拖拽无损裁剪片段入点",
        trim_right: "拖拽无损裁剪片段出点（拉至重叠自动生成 X 交叉淡化）",
        rate_stretch: "拖拽边缘无损变速对口型 (0.85x–1.25x)",
        gain: "上下拖调整片段增益 · 双击插入音量包络关键帧",
        pan: "上下拖调整声像 L/R · 双击插入声像包络关键帧",
        envelope_point: "拖拽包络点 · Alt+点击删除",
        pan_point: "拖拽声像点 · Alt+点击删除",
        body: "拖拽移动片段（自动吸附与联动锚定 SFX）· Alt+拖独立微调 · 右键更多",
      };
      onHoverHint?.(hints[hit.zone]);
      setCursorStyle(
        hit.zone === "take_badge"
          ? "pointer"
          : hit.zone === "gain" || hit.zone === "pan"
            ? "ns-resize"
            : hit.zone === "envelope_point" || hit.zone === "pan_point"
              ? "move"
              : hit.zone === "body"
                ? "grab"
                : "ew-resize",
      );
      setHover({
        trackId: hit.track.track_id,
        clipId: hit.clip.clip_id,
        zone: hit.zone,
        pointIndex: hit.pointIndex,
        x,
        y,
        annotation: null,
      });
      return;
    }

    if (drag.kind === "playhead") {
      onSeek(Math.max(0, Math.round((x / pxPerSec) * 1000)));
      return;
    }

    if (drag.kind === "marquee") {
      setMarqueeBox({ x1: drag.startX, y1: drag.startY, x2: x, y2: y });
      return;
    }

    didMutateRef.current = true;
    const snap = (ms: number, ex: string) =>
      e.altKey ? { ms: Math.max(0, Math.round(ms)), snappedTo: null } : computeSnapTarget(timeline, ms, ex, playheadMs, pxPerSec);

    if (drag.kind === "move") {
      const snapped = snap(drag.origStartMs + Math.round(((x - drag.startX) / pxPerSec) * 1000), drag.clipId);
      setSnapGuideMs(snapped.snappedTo);
      const deltaMs = snapped.ms - drag.origStartMs;
      const coupledSet = new Set(drag.coupledIds);

      if (drag.coupledIds.length === 1) {
        const targetLayout = findTrackAtY(timeline.tracks, y);
        const targetTrack = targetLayout ? timeline.tracks[targetLayout.index]! : timeline.tracks[0]!;
        const prevTrackId = drag.currentTrackId;
        drag.currentTrackId = targetTrack.track_id;
        const movingClip = drag.origTimeline.tracks.flatMap((t) => t.clips).find((c) => c.clip_id === drag.clipId);
        if (!movingClip) return;
        const moved = { ...movingClip, start_ms: snapped.ms };
        const nextTracks = timeline.tracks.map((track) => {
          if (prevTrackId !== targetTrack.track_id && track.track_id === prevTrackId) {
            return { ...track, clips: track.clips.filter((c) => c.clip_id !== drag.clipId) };
          }
          if (track.track_id === targetTrack.track_id) {
            const inserted = [...track.clips.filter((c) => c.clip_id !== drag.clipId), moved];
            return {
              ...track,
              clips: timeline.is_magnetic && track.track_type === "dialogue_main"
                ? resolveMagneticPush(inserted, drag.clipId, 0)
                : inserted.sort((a, b) => a.start_ms - b.start_ms),
            };
          }
          return track;
        });
        onSelectClip(targetTrack.track_id, drag.clipId);
        onUpdateTimeline({ ...timeline, tracks: nextTracks }, false);
        setHud({ text: `${formatTimecode(snapped.ms)}${snapped.snappedTo !== null ? " · 已吸附" : ""}`, x, y });
      } else {
        const nextTracks = drag.origTimeline.tracks.map((track) => ({
          ...track,
          clips: track.clips
            .map((c) =>
              coupledSet.has(c.clip_id)
                ? { ...c, start_ms: Math.max(0, Math.round((drag.origStarts[c.clip_id] ?? c.start_ms) + deltaMs)) }
                : c,
            )
            .sort((a, b) => a.start_ms - b.start_ms),
        }));
        onUpdateTimeline({ ...timeline, tracks: nextTracks }, false);
        setHud({ text: `联动偏移 ${deltaMs >= 0 ? "+" : ""}${deltaMs}ms (${drag.coupledIds.length})`, x, y });
      }
      return;
    }

    if (drag.kind === "rate_stretch") {
      const nextDur = Math.max(MIN_CLIP_MS, drag.origDurationMs + Math.round(((x - drag.startX) / pxPerSec) * 1000));
      const nextRate = clamp(Math.round(drag.origRate * (drag.origDurationMs / nextDur) * 100) / 100, 0.85, 1.25);
      const clampedDur = Math.round(drag.origDurationMs * (drag.origRate / nextRate));
      onUpdateTimeline({
        ...timeline,
        tracks: timeline.tracks.map((t) =>
          t.track_id !== drag.trackId ? t : {
            ...t,
            clips: t.clips.map((c) => (c.clip_id !== drag.clipId ? c : { ...c, duration_ms: clampedDur, playback_rate: nextRate })),
          },
        ),
      }, false);
      setHud({ text: `变速 ${nextRate.toFixed(2)}x · ${(clampedDur / 1000).toFixed(2)}s`, x, y });
      return;
    }

    if (drag.kind === "trim_left") {
      const origEndMs = drag.origStartMs + drag.origDurationMs;
      const snapped = snap(drag.origStartMs + Math.round(((x - drag.startX) / pxPerSec) * 1000), drag.clipId);
      setSnapGuideMs(snapped.snappedTo);
      const newStart = Math.round(clamp(snapped.ms, Math.max(0, drag.origStartMs - drag.origOffsetMs), origEndMs - MIN_CLIP_MS));
      const newDuration = origEndMs - newStart;
      const newOffset = Math.max(0, drag.origOffsetMs + (newStart - drag.origStartMs));
      onUpdateTimeline({
        ...timeline,
        tracks: timeline.tracks.map((t) =>
          t.track_id !== drag.trackId ? t : {
            ...t,
            clips: t.clips.map((c) =>
              c.clip_id !== drag.clipId ? c : { ...c, start_ms: newStart, duration_ms: newDuration, source_offset_ms: newOffset, fade_in_ms: Math.min(c.fade_in_ms, Math.floor(newDuration / 2)), fade_out_ms: Math.min(c.fade_out_ms, Math.floor(newDuration / 2)) },
            ),
          },
        ),
      }, false);
      setHud({ text: `入点 ${(newDuration / 1000).toFixed(2)}s`, x, y });
      return;
    }

    if (drag.kind === "trim_right") {
      const maxBySource = !drag.isLoop && drag.sourceDurationMs !== null ? Math.max(MIN_CLIP_MS, drag.sourceDurationMs - drag.origOffsetMs) : Infinity;
      const clipStart = timeline.tracks.find((t) => t.track_id === drag.trackId)?.clips.find((c) => c.clip_id === drag.clipId)?.start_ms ?? 0;
      const snappedEnd = snap(clipStart + drag.origDurationMs + Math.round(((x - drag.startX) / pxPerSec) * 1000), drag.clipId);
      setSnapGuideMs(snappedEnd.snappedTo);
      const newDuration = Math.round(clamp(snappedEnd.ms - clipStart, MIN_CLIP_MS, maxBySource));
      onUpdateTimeline({
        ...timeline,
        tracks: timeline.tracks.map((t) =>
          t.track_id !== drag.trackId ? t : {
            ...t,
            clips: t.clips.map((c) =>
              c.clip_id !== drag.clipId ? c : { ...c, duration_ms: newDuration, fade_in_ms: Math.min(c.fade_in_ms, Math.floor(newDuration / 2)), fade_out_ms: Math.min(c.fade_out_ms, Math.floor(newDuration / 2)), volume_envelope: c.volume_envelope.filter((p) => p.offset_ms <= newDuration) },
            ),
          },
        ),
      }, false);
      setHud({ text: `时长 ${(newDuration / 1000).toFixed(2)}s`, x, y });
      return;
    }

    if (drag.kind === "fade_in" || drag.kind === "fade_out") {
      let nextVal = 0;
      const deltaMs = drag.kind === "fade_in" ? Math.round(((x - drag.startX) / pxPerSec) * 1000) : Math.round(((drag.startX - x) / pxPerSec) * 1000);
      onUpdateTimeline({
        ...timeline,
        tracks: timeline.tracks.map((t) =>
          t.track_id !== drag.trackId ? t : {
            ...t,
            clips: t.clips.map((c) => {
              if (c.clip_id !== drag.clipId) return c;
              nextVal = Math.round(clamp(drag.origMs + deltaMs, 0, Math.floor(c.duration_ms / 2)));
              return drag.kind === "fade_in" ? { ...c, fade_in_ms: nextVal } : { ...c, fade_out_ms: nextVal };
            }),
          },
        ),
      }, false);
      setHud({ text: `${drag.kind === "fade_in" ? "淡入" : "淡出"} ${nextVal} ms`, x, y });
      return;
    }

    if (drag.kind === "pan") {
      const deltaPan = ((drag.startY - y) / Math.max(12, drag.clipH - 12)) * 2;
      let nextPan = Math.round(clamp(drag.origPan + deltaPan, -1, 1) * 20) / 20;
      if (!e.altKey && Math.abs(nextPan) <= 0.06) nextPan = 0;
      onUpdateTimeline({
        ...timeline,
        tracks: timeline.tracks.map((t) =>
          t.track_id !== drag.trackId ? t : { ...t, clips: t.clips.map((c) => (c.clip_id === drag.clipId ? { ...c, pan: nextPan } : c)) },
        ),
      }, false);
      setHud({ text: `声像 ${Math.abs(nextPan) < 0.03 ? "C" : nextPan < 0 ? `L${Math.round(-nextPan * 100)}` : `R${Math.round(nextPan * 100)}`}`, x, y });
      return;
    }

    if (drag.kind === "pan_point") {
      const offsetMs = Math.round(clamp((x / pxPerSec) * 1000 - drag.clipStartMs, 0, drag.clipDurationMs));
      let relPan = Math.round(clamp(yToPan(y, drag.cy, drag.clipH) - drag.clipPan, -1, 1) * 20) / 20;
      if (!e.altKey && Math.abs(relPan) <= 0.06) relPan = 0;
      onUpdateTimeline({
        ...timeline,
        tracks: timeline.tracks.map((t) =>
          t.track_id !== drag.trackId ? t : {
            ...t,
            clips: t.clips.map((c) =>
              c.clip_id !== drag.clipId ? c : { ...c, pan_envelope: (c.pan_envelope ?? []).map((p, idx) => (idx === drag.pointIndex ? { offset_ms: offsetMs, pan: relPan } : p)) },
            ),
          },
        ),
      }, false);
      setHud({ text: `声像 ${(offsetMs / 1000).toFixed(2)}s · ${relPan.toFixed(2)}`, x, y });
      return;
    }

    if (drag.kind === "envelope_point") {
      const offsetMs = Math.round(clamp((x / pxPerSec) * 1000 - drag.clipStartMs, 0, drag.clipDurationMs));
      let relDb = Math.round(clamp(gainYToDb(y, drag.cy, drag.clipH) - drag.clipGainDb, -24, 18) * 10) / 10;
      if (!e.altKey && Math.abs(relDb) <= 0.4) relDb = 0;
      onUpdateTimeline({
        ...timeline,
        tracks: timeline.tracks.map((t) =>
          t.track_id !== drag.trackId ? t : {
            ...t,
            clips: t.clips.map((c) =>
              c.clip_id !== drag.clipId ? c : { ...c, volume_envelope: c.volume_envelope.map((p, idx) => (idx === drag.pointIndex ? { offset_ms: offsetMs, gain_db: relDb } : p)) },
            ),
          },
        ),
      }, false);
      setHud({ text: `${(offsetMs / 1000).toFixed(2)}s · ${relDb >= 0 ? "+" : ""}${relDb.toFixed(1)}dB`, x, y });
      return;
    }

    const deltaDb = ((drag.startY - y) / Math.max(12, drag.clipH - 12)) * DB_RANGE;
    let nextDb = Math.round(clamp(drag.origGainDb + deltaDb, MIN_DB, MAX_DB) * 10) / 10;
    if (!e.altKey && Math.abs(nextDb) <= 0.4) nextDb = 0;
    onUpdateTimeline({
      ...timeline,
      tracks: timeline.tracks.map((t) =>
        t.track_id !== drag.trackId ? t : { ...t, clips: t.clips.map((c) => (c.clip_id === drag.clipId ? { ...c, gain_db: nextDb } : c)) },
      ),
    }, false);
    setHud({ text: `${nextDb >= 0 ? "+" : ""}${nextDb.toFixed(1)} dB`, x, y });
  };

  const handlePointerUp = () => {
    const drag = dragRef.current;
    if (drag?.kind === "marquee" && marqueeBox) {
      const mx1 = Math.min(marqueeBox.x1, marqueeBox.x2);
      const mx2 = Math.max(marqueeBox.x1, marqueeBox.x2);
      const my1 = Math.min(marqueeBox.y1, marqueeBox.y2);
      const my2 = Math.max(marqueeBox.y1, marqueeBox.y2);
      if (mx2 - mx1 > 6 || my2 - my1 > 6) {
        const picked: string[] = [];
        let firstTrackId: string | null = null;
        let curY = RULER_H;
        for (const t of timeline.tracks) {
          const th = t.collapsed ? 34 : 74;
          if (curY + th >= my1 && curY <= my2) {
            for (const c of t.clips) {
              const cx1 = (c.start_ms / 1000) * pxPerSec;
              const cx2 = cx1 + Math.max(16, (c.duration_ms / 1000) * pxPerSec);
              if (cx2 >= mx1 && cx1 <= mx2) {
                picked.push(c.clip_id);
                if (!firstTrackId) firstTrackId = t.track_id;
              }
            }
          }
          curY += th;
        }
        onSelectClips(firstTrackId, picked);
      }
      setMarqueeBox(null);
    } else if (drag && drag.kind !== "playhead" && didMutateRef.current && beforeDragRef.current) {
      onCommitHistory(beforeDragRef.current);
    }
    dragRef.current = null;
    beforeDragRef.current = null;
    didMutateRef.current = false;
    setSnapGuideMs(null);
    setHud(null);
    setCursorStyle(tool === "blade" ? "crosshair" : "default");
  };

  return (
    <div className="daw-scroll flex min-h-0 flex-1 overflow-y-auto bg-[#0e0f12]">
      <TrackHeaderList
        timeline={timeline}
        anySolo={anySolo}
        selectedTrackId={selectedTrackId}
        trackMeters={trackMeters}
        onSelectTrack={onSelectTrack}
        onUpdateTimeline={onUpdateTimeline}
        onCommitHistory={onCommitHistory}
      />

      <div ref={scrollRef} className="daw-scroll relative min-w-0 flex-1 overflow-x-auto bg-[#0e0f12]">
        <div style={{ width: canvasW, height: canvasH }} className="relative">
          <canvas
            ref={canvasRef}
            style={{ width: viewW, height: canvasH, cursor: cursorStyle }}
            className="sticky left-0 block touch-none select-none"
            onPointerDown={handlePointerDown}
            onPointerMove={handlePointerMove}
            onPointerUp={handlePointerUp}
            onPointerLeave={() => {
              if (!dragRef.current) setHover(null);
            }}
            onDoubleClick={handleDoubleClick}
            onContextMenu={handleContextMenu}
            onDragOver={handleDragOver}
            onDragLeave={() => setDropPreview(null)}
            onDrop={handleDrop}
          />

          {hud && (
            <div
              style={{
                left: Math.min(Math.max(8, canvasW - 180), Math.max(8, hud.x - 40)),
                top: Math.max(4, hud.y - 34),
              }}
              className="pointer-events-none absolute z-20 whitespace-nowrap rounded border border-sky-400/50 bg-[#0e0f12]/95 px-2 py-0.5 font-mono text-[10px] font-medium text-sky-200 shadow-lg"
            >
              {hud.text}
            </div>
          )}

          {!hud && hover?.annotation && (
            <div
              style={{ left: Math.max(8, hover.x - 20), top: RULER_H + 4 }}
              className="pointer-events-none absolute z-20 max-w-60 rounded-md border border-yellow-400/50 bg-yellow-950/95 px-2.5 py-1.5 text-[11px] text-yellow-100 shadow-lg"
            >
              <div className="font-mono text-[9px] text-yellow-300">
                {hover.annotation.reviewer_name ?? "审片备注"} · {formatTimecode(hover.annotation.timestamp_ms)}
              </div>
              <div className="mt-0.5 line-clamp-2">{hover.annotation.comment}</div>
            </div>
          )}
        </div>
      </div>
    </div>
  );
});
