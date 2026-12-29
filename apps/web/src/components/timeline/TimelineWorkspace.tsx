"use client";

import {
  LOUDNESS_TARGETS,
  type AudioClip,
  type EffectChainNode,
  type LineTake,
  type LoudnessPreset,
  type MediaAsset,
  type Project,
  type ReviewAnnotation,
  type ScriptIR,
  type ScriptLine,
  type TimelineJSON,
  type TimelineTrack,
} from "@voxstudio/contracts";
import {
  AlertCircle,
  ArrowRightToLine,
  AudioWaveform,
  CheckCircle2,
  Clock,
  Compass,
  Download,
  Film,
  Gauge,
  Group,
  Layers,
  Library,
  Loader2,
  Magnet,
  Maximize2,
  MousePointer2,
  Package,
  Pause,
  Play,
  Redo2,
  Repeat,
  RotateCcw,
  Scissors,
  ScissorsLineDashed,
  Search,
  SkipBack,
  Sliders,
  Sparkles,
  Trash2,
  Undo2,
  Ungroup,
  Workflow,
  X,
} from "lucide-react";
import Link from "next/link";
import { useRouter, useSearchParams } from "next/navigation";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";

import { EpisodeWorkflowBar } from "@/components/layout/EpisodeWorkflowBar";
import { MicRecordButton } from "@/components/audio/MicRecordButton";
import { AudioFader } from "@/components/audio-ui/AudioFader";
import {
  BroadcastStereoMeter,
  CompactStereoMeter,
} from "@/components/audio-ui/LevelMeter";
import { FxDrawerChain } from "@/components/fx-rack/FxDrawerChain";
import { ClipDetailEditor } from "@/components/timeline/ClipDetailEditor";
import { MixerDrawer } from "@/components/timeline/MixerDrawer";
import {
  RightStudioDrawer,
  type RightDrawerTab,
} from "@/components/timeline/RightStudioDrawer";
import {
  TimelineCanvas,
  type TimelineCanvasHandle,
} from "@/components/timeline/TimelineCanvas";
import { TimelineOverviewBar } from "@/components/timeline/TimelineOverviewBar";
import {
  cleanDisplayName,
  findLongGaps,
  type EnvelopeMode,
  type TimelineTool,
} from "@/components/timeline/timelineGeometry";
import {
  api,
  getPreviewAudioUrl,
  getVideoStreamUrl,
  mediaDownloadUrl,
  type AsyncJobDTO,
  type EpisodeRenderRecord,
  type ExportDAWResult,
  type RenderResult,
} from "@/lib/api";
import {
  webAudioEngine,
  type StereoMeterReading,
} from "@/lib/audio-engine/WebAudioEngine";
import { stripPromptDirective } from "@/lib/audio-engine/clipEditorUtils";
import { formatTimecode } from "@/lib/audio-engine/envelope";
import { matchKeyEvent } from "@/lib/keybindings";
import { useEpisodeLock } from "@/lib/useEpisodeLock";
import {
  readStoredActiveSelection,
  resolveActiveProjectAndEpisode,
  useVoxStore,
} from "@/lib/store";
import { useAutoSave } from "@/lib/useAutoSave";

const EMPTY_METER: StereoMeterReading = {
  peakL: 0,
  peakR: 0,
  rmsDbL: -60,
  rmsDbR: -60,
  truePeakDbtp: -60,
  shortTermLufs: -60,
  integratedLufs: -60,
};

export function TimelineWorkspace() {
  const router = useRouter();
  const searchParams = useSearchParams();
  const canvasHandleRef = useRef<TimelineCanvasHandle | null>(null);
  const videoRef = useRef<HTMLVideoElement | null>(null);

  const [projects, setProjects] = useState<Project[]>([]);
  const [projectId, setProjectId] = useState("");
  const [episodeId, setEpisodeId] = useState("");
  const [mediaAssets, setMediaAssets] = useState<MediaAsset[]>([]);
  const [scriptIr, setScriptIr] = useState<ScriptIR | null>(null);
  const [annotations, setAnnotations] = useState<ReviewAnnotation[]>([]);

  const [tool, setTool] = useState<TimelineTool>("select");
  const [envelopeMode, setEnvelopeMode] = useState<EnvelopeMode>("volume");
  const [pxPerSec, setPxPerSec] = useState(110);
  const [playheadMs, setPlayheadMs] = useState(0);
  const playheadRef = useRef(0);
  const [playing, setPlaying] = useState(false);
  const [playbackRate, setPlaybackRate] = useState(1.0);
  const [stereoMeter, setStereoMeter] = useState<StereoMeterReading>(EMPTY_METER);
  const [trackMeters, setTrackMeters] = useState<Record<string, number>>({});

  // Studio drawer layout states (Timeline dominates viewport by default!)
  const [bottomDrawer, setBottomDrawer] = useState<"closed" | "clip" | "fx" | "mixer">("closed");
  const [dockHeight, setDockHeight] = useState(320);
  const [rightDrawerOpen, setRightDrawerOpen] = useState(false);
  const [rightTab, setRightTab] = useState<RightDrawerTab>("library");
  const [monitorOpen, setMonitorOpen] = useState(false);

  // Minimap viewport state
  const [viewport, setViewport] = useState({ scrollLeft: 0, clientWidth: 1000, canvasW: 1600, totalMs: 14000 });

  // I/O loop region
  const [loopStartMs, setLoopStartMs] = useState<number | null>(null);
  const [loopEndMs, setLoopEndMs] = useState<number | null>(null);
  const [loopEnabled, setLoopEnabled] = useState(false);

  const [searchQuery, setSearchQuery] = useState("");
  const [stripOpen, setStripOpen] = useState(false);
  const [stripThresholdMs, setStripThresholdMs] = useState(700);
  const [stripTargetGapMs, setStripTargetGapMs] = useState(260);
  const [hoverHint, setHoverHint] = useState("Space 播放 · V/B/A/R 切换工具 · 双击包络线加点 · 点击底栏开启 FX / 调音台");

  const [takeMenu, setTakeMenu] = useState<{
    trackId: string;
    clipId: string;
    lineId: string;
    x: number;
    y: number;
  } | null>(null);

  const [ctxMenu, setCtxMenu] = useState<{
    trackId: string;
    clipId: string;
    x: number;
    y: number;
  } | null>(null);

  const [renderResult, setRenderResult] = useState<RenderResult | null>(null);
  const [renderHistory, setRenderHistory] = useState<EpisodeRenderRecord[]>([]);
  const [dawResult, setDawResult] = useState<ExportDAWResult | null>(null);
  const [jobProgress, setJobProgress] = useState<AsyncJobDTO | null>(null);
  const [exportModalOpen, setExportModalOpen] = useState(false);
  const [renderElapsedSec, setRenderElapsedSec] = useState(0);
  const [deliveryBusy, setDeliveryBusy] = useState(false);
  const [deliveryResult, setDeliveryResult] = useState<{
    delivery_id: string;
    filename: string;
    size_bytes: number;
    download_path: string;
    manifest: Record<string, unknown>;
  } | null>(null);
  const [clockFitOpen, setClockFitOpen] = useState(false);
  const [clockTargetMin, setClockTargetMin] = useState("28");
  const [clockTargetSec, setClockTargetSec] = useState("0");
  const [clockFitPlan, setClockFitPlan] = useState<{
    actual_s: number;
    target_s: number;
    delta_s: number;
    status: "on_target" | "overtime" | "undertime";
    strategies: Array<{
      id: "adjust_gaps" | "trim_bed_outro" | "rate_stretch" | "auto";
      label: string;
      description: string;
      estimated_delta_s?: number;
      recommended_rate?: number;
    }>;
  } | null>(null);
  const [clockFitBusy, setClockFitBusy] = useState(false);
  const [busy, setBusy] = useState(false);
  const [toast, setToast] = useState<{ msg: string; error?: boolean } | null>(null);
  const [lastSavedText, setLastSavedText] = useState("已同步");
  const [tlHydratedVer, setTlHydratedVer] = useState(0);
  const [quickProduceBanner, setQuickProduceBanner] = useState(false);

  const {
    timelinePresent,
    timelinePast,
    timelineFuture,
    selectedClipId,
    selectedClipIds,
    selectedTrackId,
    keybindings,
    setSelectedClip,
    setSelectedClips,
    toggleClipSelection,
    resetTimelineHistory,
    setTimeline,
    pushTimelineHistory,
    undoTimeline,
    redoTimeline,
  } = useVoxStore();
  const episodeLock = useEpisodeLock(episodeId);

  useEffect(() => {
    playheadRef.current = playheadMs;
  }, [playheadMs]);

  const flash = useCallback((msg: string, isError = false) => {
    setToast({ msg, error: isError });
    window.setTimeout(() => setToast(null), 3500);
  }, []);

  useEffect(() => {
    if (searchParams.get("compiled") === "1") {
      flash("已同步对白、锚定音效与导演便签");
    }
    if (searchParams.get("fromQuickProduce") === "1") {
      setQuickProduceBanner(true);
    }
    Promise.all([api.listProjects(), api.listMedia()])
      .then(([projList, mediaList]) => {
        setProjects(projList);
        setMediaAssets(mediaList.filter((m) => m.kind !== "video"));
        const stored = readStoredActiveSelection();
        const {
          activeProjectId: memProj,
          activeEpisodeId: memEp,
          setActiveSelection,
        } = useVoxStore.getState();
        const resolved = resolveActiveProjectAndEpisode(
          projList,
          searchParams.get("projectId"),
          searchParams.get("episodeId"),
          memProj ?? stored.projectId,
          memEp ?? stored.episodeId,
        );
        if (resolved.projectId) {
          setProjectId(resolved.projectId);
          setEpisodeId(resolved.episodeId);
          setActiveSelection(resolved.projectId, resolved.episodeId || null);
        }
      })
      .catch((err) => flash(err instanceof Error ? err.message : "初始化时间轴失败", true));
  }, [searchParams, flash]);

  useEffect(() => {
    if (!episodeId) return;
    webAudioEngine.stop();
    webAudioEngine.clearCache();
    webAudioEngine.resetLoudnessStats();
    setPlaying(false);
    setPlayheadMs(0);
    useVoxStore.getState().setTimelinePlayheadMs(0);
    setTakeMenu(null);
    setCtxMenu(null);
    setRenderResult(null);
    setRenderHistory([]);
    Promise.all([
      api.getTimeline(episodeId),
      api.listAnnotations(episodeId).catch(() => [] as ReviewAnnotation[]),
      api.getScript(episodeId).catch(() => null),
      api.listEpisodeRenders(episodeId).catch(() => [] as EpisodeRenderRecord[]),
    ])
      .then(([tl, anns, ir, renders]) => {
        resetTimelineHistory(tl);
        setTlHydratedVer((v) => v + 1);
        setAnnotations(anns);
        setScriptIr(ir);
        setRenderHistory(renders);
        const latestOk = renders.find((r) => r.status === "succeeded" && r.media_asset && r.report);
        if (latestOk && latestOk.media_asset && latestOk.report) {
          setRenderResult({
            render_id: latestOk.render_id,
            media_asset: latestOk.media_asset,
            report: latestOk.report,
            wav_download_path: latestOk.wav_download_path ?? undefined,
            opus_download_path: latestOk.opus_download_path ?? undefined,
          });
        }
        if (tl.video_asset_id) setMonitorOpen(true);
      })
      .catch((err) => flash(err instanceof Error ? err.message : "加载时间轴失败", true));
  }, [episodeId, resetTimelineHistory, flash]);

  // Publish playhead position when paused/scrubbed & reload on global AI workspace updates
  const workspaceRefreshNonce = useVoxStore((s) => s.workspaceRefreshNonce);
  const seenTlRefreshRef = useRef(workspaceRefreshNonce);
  useEffect(() => {
    if (!playing) {
      useVoxStore.getState().setTimelinePlayheadMs(playheadMs);
    }
  }, [playheadMs, playing]);

  useEffect(() => {
    if (!episodeId || workspaceRefreshNonce === seenTlRefreshRef.current) return;
    seenTlRefreshRef.current = workspaceRefreshNonce;
    void api.getTimeline(episodeId).then((tl) => {
      resetTimelineHistory(tl);
      setTlHydratedVer((v) => v + 1);
      flash("已同步 AI 制作人更新的时间轴");
    }).catch(() => undefined);
  }, [episodeId, workspaceRefreshNonce, resetTimelineHistory, flash]);

  useEffect(() => {
    const active = busy && jobProgress && jobProgress.status !== "succeeded" && jobProgress.status !== "failed";
    if (!active) return;
    setRenderElapsedSec(0);
    const t = window.setInterval(() => setRenderElapsedSec((s) => s + 1), 1000);
    return () => window.clearInterval(t);
  }, [busy, jobProgress?.job_id, jobProgress?.status]);

  useEffect(() => {
    if (timelinePresent && playing) webAudioEngine.updateMix(timelinePresent);
  }, [timelinePresent, playing]);

  // Live L/R Stereo + Per-Track meter polling loop
  useEffect(() => {
    if (!playing) {
      setTrackMeters({});
      return;
    }
    let raf = 0;
    const poll = () => {
      setStereoMeter(webAudioEngine.getStereoMeter());
      setTrackMeters(webAudioEngine.getTrackMeters());
      raf = requestAnimationFrame(poll);
    };
    raf = requestAnimationFrame(poll);
    return () => cancelAnimationFrame(raf);
  }, [playing]);

  useEffect(() => {
    return () => {
      webAudioEngine.stop();
    };
  }, []);

  useEffect(() => {
    if (videoRef.current) videoRef.current.playbackRate = playbackRate;
  }, [playbackRate]);

  const assetNames = useMemo(() => {
    const map: Record<string, string> = {};
    for (const m of mediaAssets) map[m.media_asset_id] = m.name;
    return map;
  }, [mediaAssets]);

  const { lineMap, lineTextMap, characterNameMap, takeBadgeMap, takeCountMap } = useMemo(() => {
    const lMap: Record<string, ScriptLine> = {};
    const tMap: Record<string, string> = {};
    const chMap: Record<string, string> = {};
    const bMap: Record<string, string> = {};
    const cMap: Record<string, number> = {};
    const charById: Record<string, string> = {};
    for (const ch of scriptIr?.characters ?? []) charById[ch.character_id] = ch.name;
    for (const sc of scriptIr?.scenes ?? []) {
      for (const ln of sc.lines) {
        lMap[ln.line_id] = ln;
        tMap[ln.line_id] = ln.text;
        chMap[ln.line_id] = charById[ln.character_id] ?? "";
        cMap[ln.line_id] = ln.takes.length;
        if (ln.takes.length > 1) {
          const idx = Math.max(0, ln.takes.findIndex((t) => t.take_id === ln.active_take_id));
          bMap[ln.line_id] = `Take ${idx + 1}/${ln.takes.length}`;
        }
      }
    }
    return { lineMap: lMap, lineTextMap: tMap, characterNameMap: chMap, takeBadgeMap: bMap, takeCountMap: cMap };
  }, [scriptIr]);

  const stripSilenceGaps = useMemo(() => {
    if (!stripOpen || !timelinePresent) return [];
    const mainTrack = timelinePresent.tracks.find((t) => t.track_type === "dialogue_main");
    return mainTrack ? findLongGaps(mainTrack.clips, stripThresholdMs) : [];
  }, [stripOpen, timelinePresent, stripThresholdMs]);

  const syncVideo = useCallback(
    (ms: number, shouldPlay?: boolean) => {
      const vid = videoRef.current;
      if (!vid) return;
      vid.playbackRate = playbackRate;
      const targetS = ms / 1000;
      if (Math.abs(vid.currentTime - targetS) > 0.08) vid.currentTime = targetS;
      if (shouldPlay === true && vid.paused) void vid.play().catch(() => undefined);
      else if (shouldPlay === false && !vid.paused) vid.pause();
    },
    [playbackRate],
  );

  const togglePlay = useCallback(async () => {
    if (!timelinePresent) return;
    if (playing) {
      webAudioEngine.stop();
      setPlaying(false);
      syncVideo(playheadRef.current, false);
      return;
    }
    const startMs = playheadRef.current;
    setPlaying(true);
    syncVideo(startMs, true);
    try {
      await webAudioEngine.play(
        timelinePresent,
        startMs,
        (ms) => {
          setPlayheadMs(ms);
          syncVideo(ms);
        },
        () => {
          setPlaying(false);
          syncVideo(playheadRef.current, false);
        },
        {
          playbackRate,
          loopStartMs: loopEnabled ? loopStartMs : null,
          loopEndMs: loopEnabled ? loopEndMs : null,
        },
      );
    } catch (err) {
      setPlaying(false);
      flash(err instanceof Error ? err.message : "Web Audio 播放失败", true);
    }
  }, [timelinePresent, playing, syncVideo, playbackRate, loopEnabled, loopStartMs, loopEndMs, flash]);

  const handlePlaybackRateChange = useCallback(
    (nextRate: number) => {
      setPlaybackRate(nextRate);
      if (videoRef.current) videoRef.current.playbackRate = nextRate;
      if (playing && timelinePresent) {
        void webAudioEngine
          .play(
            timelinePresent,
            playheadRef.current,
            (ms) => {
              setPlayheadMs(ms);
              syncVideo(ms);
            },
            () => {
              setPlaying(false);
              syncVideo(playheadRef.current, false);
            },
            { playbackRate: nextRate, loopStartMs: loopEnabled ? loopStartMs : null, loopEndMs: loopEnabled ? loopEndMs : null },
          )
          .catch(() => setPlaying(false));
      }
    },
    [playing, timelinePresent, syncVideo, loopEnabled, loopStartMs, loopEndMs],
  );

  const fitTimelineToScreen = useCallback(() => {
    if (!timelinePresent) return;
    const maxMs = Math.max(8000, ...timelinePresent.tracks.flatMap((t) => t.clips.map((c) => c.start_ms + c.duration_ms + 800)));
    const vpW = Math.max(400, canvasHandleRef.current?.getViewport().clientWidth ?? 900);
    const nextPx = Math.max(35, Math.min(360, Math.floor((vpW - 24) / (maxMs / 1000))));
    setPxPerSec(nextPx);
    canvasHandleRef.current?.scrollTo(0);
  }, [timelinePresent]);

  const deleteSelectedClip = useCallback(() => {
    if (!timelinePresent) return;
    const targets = new Set(selectedClipIds.length > 0 ? selectedClipIds : selectedClipId ? [selectedClipId] : []);
    if (targets.size === 0) return;
    const nextTracks = timelinePresent.tracks.map((track) => {
      const remaining = track.clips.filter((c) => !targets.has(c.clip_id));
      if (timelinePresent.is_magnetic && track.track_type === "dialogue_main" && remaining.length !== track.clips.length) {
        let cursor = remaining[0]?.start_ms ?? 0;
        return {
          ...track,
          clips: remaining.map((c) => {
            const placed = { ...c, start_ms: cursor };
            cursor += c.duration_ms + 80;
            return placed;
          }),
        };
      }
      return { ...track, clips: remaining };
    });
    setTimeline({ ...timelinePresent, tracks: nextTracks }, true);
    setSelectedClip(null, null);
    setLastSavedText("未保存");
  }, [timelinePresent, selectedClipIds, selectedClipId, setTimeline, setSelectedClip]);

  const splitAtPlayhead = useCallback(() => {
    if (!timelinePresent || !selectedClipId || !selectedTrackId) return;
    const track = timelinePresent.tracks.find((t) => t.track_id === selectedTrackId);
    const clip = track?.clips.find((c) => c.clip_id === selectedClipId);
    if (!track || !clip) return;
    if (playheadMs <= clip.start_ms + 50 || playheadMs >= clip.start_ms + clip.duration_ms - 50) return;
    const leftDur = Math.round(playheadMs - clip.start_ms);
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
      start_ms: Math.round(playheadMs),
      duration_ms: rightDur,
      source_offset_ms: clip.source_offset_ms + Math.round(leftDur * (clip.playback_rate ?? 1)),
      fade_in_ms: Math.min(Math.max(8, clip.fade_in_ms), Math.floor(rightDur / 2)),
      fade_out_ms: Math.min(clip.fade_out_ms, Math.floor(rightDur / 2)),
      volume_envelope: clip.volume_envelope.filter((p) => p.offset_ms >= leftDur).map((p) => ({ ...p, offset_ms: p.offset_ms - leftDur })),
      pan_envelope: (clip.pan_envelope ?? []).filter((p) => p.offset_ms >= leftDur).map((p) => ({ ...p, offset_ms: p.offset_ms - leftDur })),
    };
    setTimeline(
      {
        ...timelinePresent,
        tracks: timelinePresent.tracks.map((t) =>
          t.track_id === track.track_id
            ? { ...t, clips: t.clips.flatMap((c) => (c.clip_id === clip.clip_id ? [left, right] : [c])).sort((a, b) => a.start_ms - b.start_ms) }
            : t,
        ),
      },
      true,
    );
    setSelectedClip(track.track_id, right.clip_id);
    setLastSavedText("未保存");
  }, [timelinePresent, selectedClipId, selectedTrackId, playheadMs, setTimeline, setSelectedClip]);

  const groupSelected = useCallback(() => {
    if (!timelinePresent || selectedClipIds.length < 2) {
      flash("请先框选或 Shift+点击选中至少 2 个片段", true);
      return;
    }
    const gid = `grp-${Date.now().toString(36)}`;
    const targetSet = new Set(selectedClipIds);
    setTimeline(
      {
        ...timelinePresent,
        tracks: timelinePresent.tracks.map((t) => ({
          ...t,
          clips: t.clips.map((c) => (targetSet.has(c.clip_id) ? { ...c, group_id: gid } : c)),
        })),
      },
      true,
    );
    flash(`已编组 ${selectedClipIds.length} 个片段`);
  }, [timelinePresent, selectedClipIds, setTimeline, flash]);

  const ungroupSelected = useCallback(() => {
    if (!timelinePresent || selectedClipIds.length === 0) return;
    const targetSet = new Set(selectedClipIds);
    setTimeline(
      {
        ...timelinePresent,
        tracks: timelinePresent.tracks.map((t) => ({
          ...t,
          clips: t.clips.map((c) => (targetSet.has(c.clip_id) ? { ...c, group_id: null } : c)),
        })),
      },
      true,
    );
    flash("已解除编组");
  }, [timelinePresent, selectedClipIds, setTimeline, flash]);

  const applyStripSilence = () => {
    if (!timelinePresent) return;
    const mainTrack = timelinePresent.tracks.find((t) => t.track_type === "dialogue_main");
    if (!mainTrack || mainTrack.clips.length < 2) return;
    const sorted = [...mainTrack.clips].sort((a, b) => a.start_ms - b.start_ms);
    let cumShift = 0;
    const shiftByClipId = new Map<string, number>();
    const newMainClips: AudioClip[] = [];
    for (let i = 0; i < sorted.length; i++) {
      const c = sorted[i]!;
      if (i > 0) {
        const prevOrigEnd = sorted[i - 1]!.start_ms + sorted[i - 1]!.duration_ms;
        const origGap = c.start_ms - prevOrigEnd;
        if (origGap > stripThresholdMs) cumShift += origGap - stripTargetGapMs;
      }
      const nextStart = Math.max(0, c.start_ms - cumShift);
      shiftByClipId.set(c.clip_id, nextStart - c.start_ms);
      newMainClips.push({ ...c, start_ms: nextStart });
    }
    if (cumShift === 0) {
      flash("没有超过阈值的过长气口");
      return;
    }
    setTimeline(
      {
        ...timelinePresent,
        tracks: timelinePresent.tracks.map((t) =>
          t.track_id === mainTrack.track_id
            ? { ...t, clips: newMainClips }
            : {
                ...t,
                clips: t.clips.map((cl) =>
                  cl.anchor_clip_id && shiftByClipId.has(cl.anchor_clip_id)
                    ? { ...cl, start_ms: Math.max(0, cl.start_ms + shiftByClipId.get(cl.anchor_clip_id)!) }
                    : cl,
                ),
              },
        ),
      },
      true,
    );
    setStripOpen(false);
    setLastSavedText("未保存");
    flash(`已收紧气口，缩短 ${(cumShift / 1000).toFixed(2)}s`);
  };

  // Keyboard shortcuts
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      const tag = (e.target as HTMLElement | null)?.tagName;
      if (tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT") return;
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "z") {
        e.preventDefault();
        if (e.shiftKey) redoTimeline();
        else undoTimeline();
        return;
      }
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "g") {
        e.preventDefault();
        if (e.shiftKey) ungroupSelected();
        else groupSelected();
        return;
      }
      if (e.key === "Escape") {
        setBottomDrawer((d) => (d === "clip" ? "closed" : d));
        setExportModalOpen(false);
        setClockFitOpen(false);
        setTakeMenu(null);
        setCtxMenu(null);
        return;
      }
      if (matchKeyEvent(e, keybindings.play_pause)) { e.preventDefault(); void togglePlay(); }
      else if (matchKeyEvent(e, keybindings.tool_select)) setTool("select");
      else if (matchKeyEvent(e, keybindings.tool_blade)) { setTool("blade"); splitAtPlayhead(); }
      else if (matchKeyEvent(e, keybindings.tool_track_forward)) setTool("track_forward");
      else if (matchKeyEvent(e, keybindings.tool_rate_stretch)) setTool("rate_stretch");
      else if (matchKeyEvent(e, keybindings.toggle_clip_editor)) setBottomDrawer((d) => (d === "clip" ? "closed" : "clip"));
      else if (matchKeyEvent(e, keybindings.set_loop_in)) { setLoopStartMs(Math.round(playheadRef.current)); setLoopEnabled(true); flash(`I = ${formatTimecode(playheadRef.current)}`); }
      else if (matchKeyEvent(e, keybindings.set_loop_out)) { setLoopEndMs(Math.round(playheadRef.current)); setLoopEnabled(true); flash(`O = ${formatTimecode(playheadRef.current)}`); }
      else if (matchKeyEvent(e, keybindings.delete_clip)) { e.preventDefault(); deleteSelectedClip(); }
      else if (matchKeyEvent(e, keybindings.shuttle_rev)) { const next = Math.max(0, playheadRef.current - 1000); setPlayheadMs(next); syncVideo(next); }
      else if (matchKeyEvent(e, keybindings.shuttle_stop)) { webAudioEngine.stop(); setPlaying(false); syncVideo(playheadRef.current, false); }
      else if (matchKeyEvent(e, keybindings.shuttle_fwd)) { if (!playing) void togglePlay(); else { const next = playheadRef.current + 1000; setPlayheadMs(next); syncVideo(next); } }
      else if (matchKeyEvent(e, keybindings.toggle_magnetic) && timelinePresent) { setTimeline({ ...timelinePresent, is_magnetic: !timelinePresent.is_magnetic }, true); }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [keybindings, togglePlay, undoTimeline, redoTimeline, splitAtPlayhead, deleteSelectedClip, groupSelected, ungroupSelected, playing, timelinePresent, setTimeline, syncVideo, flash]);

  const selectedTrack = timelinePresent?.tracks.find((t) => t.track_id === selectedTrackId) ?? timelinePresent?.tracks[0] ?? null;
  const selectedClip = timelinePresent?.tracks.find((t) => t.track_id === selectedTrackId)?.clips.find((c) => c.clip_id === selectedClipId) ?? null;

  const patchSelectedClip = (patch: Partial<AudioClip>, pushHistory = false) => {
    if (!timelinePresent || !selectedTrackId || !selectedClipId) return;
    setTimeline(
      {
        ...timelinePresent,
        tracks: timelinePresent.tracks.map((t) =>
          t.track_id === selectedTrackId
            ? { ...t, clips: t.clips.map((c) => (c.clip_id === selectedClipId ? { ...c, ...patch } : c)) }
            : t,
        ),
      },
      pushHistory,
    );
    setLastSavedText("未保存");
  };

  const patchTrack = (trackId: string, patch: Partial<TimelineTrack>, push = true) => {
    if (!timelinePresent) return;
    setTimeline(
      { ...timelinePresent, tracks: timelinePresent.tracks.map((t) => (t.track_id === trackId ? { ...t, ...patch } : t)) },
      push,
    );
    setLastSavedText("未保存");
  };

  const handleDropAsset = (
    trackId: string,
    startMs: number,
    asset: { media_asset_id: string; name: string; duration_ms: number; content_tags?: { summary?: string } | null },
  ) => {
    if (!timelinePresent) return;
    let linkedLineId: string | null = null;
    let displayLabel = asset.content_tags?.summary || cleanDisplayName(asset.name, "素材");
    if (scriptIr) {
      for (const sc of scriptIr.scenes) {
        for (const ln of sc.lines) {
          if (ln.takes.some((tk) => tk.media_asset_id === asset.media_asset_id)) {
            linkedLineId = ln.line_id;
            const charName = scriptIr.characters.find((c) => c.character_id === ln.character_id)?.name ?? "";
            const cleanLine = stripPromptDirective(ln.text).slice(0, 48);
            displayLabel = charName ? `${charName}：${cleanLine}` : cleanLine || displayLabel;
            break;
          }
        }
        if (linkedLineId) break;
      }
    }
    const clip: AudioClip = {
      clip_id: `clip-${Date.now().toString(36)}`,
      media_asset_id: asset.media_asset_id,
      linked_line_id: linkedLineId,
      display_label: displayLabel,
      start_ms: Math.max(0, startMs),
      duration_ms: Math.max(400, asset.duration_ms || 3000),
      source_offset_ms: 0,
      gain_db: 0,
      pan: 0,
      playback_rate: 1.0,
      fade_in_ms: 10,
      fade_out_ms: 10,
      volume_envelope: [],
      effect_chain: [],
    };
    setTimeline(
      {
        ...timelinePresent,
        tracks: timelinePresent.tracks.map((t) =>
          t.track_id === trackId ? { ...t, clips: [...t.clips, clip].sort((a, b) => a.start_ms - b.start_ms) } : t,
        ),
      },
      true,
    );
    setSelectedClip(trackId, clip.clip_id);
    setLastSavedText("未保存");
    flash(`已入轨：${displayLabel}`);
  };

  const handleAddAssetToActiveTrack = (asset: MediaAsset) => {
    if (!timelinePresent) return;
    const targetTrack = selectedTrack ?? timelinePresent.tracks[0];
    if (!targetTrack) return;
    const tail = Math.max(0, ...targetTrack.clips.map((c) => c.start_ms + c.duration_ms));
    handleDropAsset(targetTrack.track_id, tail > 0 ? tail + 100 : Math.round(playheadRef.current), asset);
  };

  const handleSwitchTakeInPlace = (trackId: string, clipId: string, lineId: string, take: LineTake) => {
    if (!timelinePresent) return;
    setTimeline(
      {
        ...timelinePresent,
        tracks: timelinePresent.tracks.map((t) =>
          t.track_id !== trackId
            ? t
            : { ...t, clips: t.clips.map((c) => (c.clip_id === clipId ? { ...c, media_asset_id: take.media_asset_id } : c)) },
        ),
      },
      true,
    );
    if (scriptIr) {
      const nextIr: ScriptIR = {
        ...scriptIr,
        scenes: scriptIr.scenes.map((sc) => ({
          ...sc,
          lines: sc.lines.map((ln) => (ln.line_id === lineId ? { ...ln, active_take_id: take.take_id } : ln)),
        })),
      };
      setScriptIr(nextIr);
      void api.saveScript(episodeId, nextIr).catch(() => undefined);
    }
    setTakeMenu(null);
    setLastSavedText("未保存");
    flash("已原地切换 Take");
  };

  const handleExpandTakeToOverlap = (trackId: string, clipId: string, take: LineTake) => {
    if (!timelinePresent) return;
    const srcClip = timelinePresent.tracks.find((t) => t.track_id === trackId)?.clips.find((c) => c.clip_id === clipId);
    const ovTrack = timelinePresent.tracks.find((t) => t.track_type === "dialogue_overlap");
    if (!srcClip || !ovTrack) return;
    const newClip: AudioClip = {
      clip_id: `clip-take-${Date.now().toString(36)}`,
      media_asset_id: take.media_asset_id,
      linked_line_id: srcClip.linked_line_id,
      start_ms: srcClip.start_ms,
      duration_ms: Math.max(200, take.duration_ms || srcClip.duration_ms),
      source_offset_ms: 0,
      gain_db: 0,
      pan: 0,
      playback_rate: 1.0,
      fade_in_ms: 10,
      fade_out_ms: 10,
      volume_envelope: [],
      effect_chain: [],
    };
    setTimeline(
      {
        ...timelinePresent,
        tracks: timelinePresent.tracks.map((t) =>
          t.track_id === ovTrack.track_id ? { ...t, clips: [...t.clips, newClip].sort((a, b) => a.start_ms - b.start_ms) } : t,
        ),
      },
      true,
    );
    setTakeMenu(null);
    flash("已展开备选 Take 到叠声轨");
  };

  const handleSeekToLine = (lineId: string) => {
    if (!timelinePresent) return;
    for (const tr of timelinePresent.tracks) {
      const clip = tr.clips.find((c) => c.linked_line_id === lineId);
      if (clip) {
        setPlayheadMs(clip.start_ms);
        syncVideo(clip.start_ms);
        setSelectedClip(tr.track_id, clip.clip_id);
        return;
      }
    }
  };

  const handleSearchDialogue = (e: React.FormEvent) => {
    e.preventDefault();
    const q = searchQuery.trim().toLowerCase();
    if (!q || !timelinePresent) return;
    for (const tr of timelinePresent.tracks) {
      for (const cl of tr.clips) {
        const text = (cl.linked_line_id ? lineTextMap[cl.linked_line_id] : "") ?? assetNames[cl.media_asset_id] ?? "";
        if (text.toLowerCase().includes(q)) {
          setPlayheadMs(cl.start_ms);
          syncVideo(cl.start_ms);
          setSelectedClip(tr.track_id, cl.clip_id);
          flash(`已定位：${text.slice(0, 18)}`);
          return;
        }
      }
    }
    flash(`未找到「${searchQuery}」`, true);
  };

  const handleUploadAudio = async (file: File, insertAtPlayhead = true) => {
    setBusy(true);
    try {
      const form = new FormData();
      form.append("file", file);
      form.append("kind", "sfx");
      form.append("project_id", projectId);
      const asset = await api.uploadMediaFile(form);
      setMediaAssets((prev) => [asset, ...prev]);
      if (insertAtPlayhead && timelinePresent) {
        handleDropAsset(
          selectedTrackId || timelinePresent.tracks[0]?.track_id || "",
          playheadRef.current,
          asset,
        );
        flash(`已上传并插入光标处：${asset.name}`);
      } else {
        flash(`已上传素材：${asset.name}`);
      }
    } catch (err) {
      flash(err instanceof Error ? err.message : "上传失败", true);
    } finally {
      setBusy(false);
    }
  };

  const handleUploadVideo = async (file: File) => {
    if (!timelinePresent) return;
    setBusy(true);
    try {
      const form = new FormData();
      form.append("file", file);
      form.append("project_id", projectId);
      const vidAsset = await api.uploadVideoFile(form);
      setTimeline({ ...timelinePresent, video_asset_id: vidAsset.media_asset_id }, true);
      setMonitorOpen(true);
      flash(`已绑定参考视频：${file.name}`);
    } catch (err) {
      flash(err instanceof Error ? err.message : "视频上传失败", true);
    } finally {
      setBusy(false);
    }
  };

  const handleBuildDeliveryPackage = async () => {
    if (!episodeId || !timelinePresent) return;
    setDeliveryBusy(true);
    setExportModalOpen(true);
    try {
      await api.saveTimeline(episodeId, timelinePresent);
      const res = await api.buildDeliveryPackage(episodeId);
      setDeliveryResult(res);
      flash("合规交付包已打包就绪（WAV + -16 LUFS M4A + SRT/LRC + 三审 PDF）");
    } catch (err) {
      flash(err instanceof Error ? err.message : "生成合规交付包失败", true);
    } finally {
      setDeliveryBusy(false);
    }
  };

  const handleClockFit = async (
    apply: boolean,
    strategy: "auto" | "adjust_gaps" | "trim_bed_outro" | "rate_stretch" = "auto",
  ) => {
    if (!episodeId || !timelinePresent) return;
    const totalTargetS = Math.max(10, (Number(clockTargetMin) || 0) * 60 + (Number(clockTargetSec) || 0));
    setClockFitBusy(true);
    try {
      await api.saveTimeline(episodeId, timelinePresent);
      const res = await api.clockFitEpisode(episodeId, {
        target_duration_s: totalTargetS,
        apply,
        strategy,
      });
      setClockFitPlan(res.plan);
      if (apply && res.timeline) {
        pushTimelineHistory(timelinePresent);
        setTimeline(res.timeline, false);
        setLastSavedText("已同步");
        flash(`已完成卡时长调整（${res.outcome?.actions_taken.join(" · ") ?? `当前 ${res.new_duration_s}s`}）`);
      }
    } catch (err) {
      flash(err instanceof Error ? err.message : "智能卡时长分析失败", true);
    } finally {
      setClockFitBusy(false);
    }
  };

  const handleMicClipRecorded = (asset: MediaAsset) => {
    if (!timelinePresent) return;
    const targetTrack =
      timelinePresent.tracks.find((t) => t.track_id === selectedTrackId) ??
      timelinePresent.tracks.find((t) => t.track_type === "dialogue_main") ??
      timelinePresent.tracks[0];
    if (!targetTrack) return;
    setMediaAssets((prev) => [asset, ...prev]);
    handleDropAsset(targetTrack.track_id, Math.max(0, Math.round(playheadMs)), {
      media_asset_id: asset.media_asset_id,
      name: asset.name,
      duration_ms: asset.duration_ms,
    });
    flash(`已直录 48kHz WAV 并插入「${targetTrack.name}」@ ${formatTimecode(playheadMs)}`);
  };

  const tlFingerprint = useCallback((tl: TimelineJSON) => JSON.stringify(tl), []);
  const handleAutoSaveTimeline = useCallback(async (tl: TimelineJSON, targetEpId: string) => {
    await api.saveTimeline(targetEpId, tl);
    setLastSavedText("已自动保存");
  }, []);
  const tlAutoSave = useAutoSave<TimelineJSON>({
    enabled: Boolean(episodeId && timelinePresent && tlHydratedVer > 0),
    resourceKey: episodeId,
    hydratedVersion: tlHydratedVer,
    data: timelinePresent,
    getFingerprint: tlFingerprint,
    delayMs: 800,
    onSave: handleAutoSaveTimeline,
  });

  const unsyncedReadyLinesCount = useMemo(() => {
    if (!scriptIr || !timelinePresent) return 0;
    const tlLineIds = new Set<string>();
    const tlAssetIds = new Set<string>();
    for (const tr of timelinePresent.tracks) {
      if (tr.track_type !== "dialogue_main" && tr.track_type !== "dialogue_overlap") continue;
      for (const cl of tr.clips) {
        if (cl.linked_line_id) tlLineIds.add(cl.linked_line_id);
        if (cl.media_asset_id) tlAssetIds.add(cl.media_asset_id);
      }
    }
    let missing = 0;
    for (const sc of scriptIr.scenes) {
      const isOmni = sc.production_mode === "seed_audio_omni";
      sc.lines.forEach((ln, idx) => {
        if (isOmni && idx > 0) return;
        const tk = ln.takes.find((t) => t.take_id === ln.active_take_id) ?? ln.takes[ln.takes.length - 1];
        if (!tk) return;
        if (!tlLineIds.has(ln.line_id) && !tlAssetIds.has(tk.media_asset_id)) missing += 1;
      });
    }
    return missing;
  }, [scriptIr, timelinePresent]);

  const handleSyncFromScript = async () => {
    if (!episodeId) return;
    setBusy(true);
    try {
      await tlAutoSave.flushNow();
      const tl = await api.compileCanvasToTimeline(episodeId, {
        mode: "incremental",
        auto_synthesize_missing: false,
        sync_review_notes: true,
      });
      resetTimelineHistory(tl);
      setTlHydratedVer((v) => v + 1);
      flash("已从剧本/画布增量同步最新对白入轨");
    } catch (err) {
      flash(err instanceof Error ? err.message : "同步入轨失败", true);
    } finally {
      setBusy(false);
    }
  };

  const handleRender = async () => {
    if (!timelinePresent) return;
    setExportModalOpen(true);
    setBusy(true);
    setRenderElapsedSec(0);
    setJobProgress({
      job_id: "pending",
      job_type: "render_timeline",
      celery_task_id: null,
      project_id: projectId || null,
      episode_id: episodeId || null,
      status: "queued",
      progress_pct: 5,
      message: "正在保存时间轴并提交渲染任务...",
      result: {},
      error_message: null,
      created_by: null,
      poll_url: "",
      events_url: "",
      created_at: new Date().toISOString(),
      updated_at: new Date().toISOString(),
    });
    try {
      await tlAutoSave.flushNow();
      const job = await api.submitRenderTimelineJob({ timeline: timelinePresent, project_id: projectId || null, output_name: `${episodeId}_master` });
      setJobProgress(job);
      const done = await api.waitForJob(job.job_id, setJobProgress);
      const res = done.result as unknown as RenderResult;
      if (res?.report) {
        setRenderResult(res);
        flash(`渲染完成：${res.report.integrated_lufs} LUFS，点击下载无损母带`);
      }
      if (episodeId) {
        const refreshed = await api.listEpisodeRenders(episodeId).catch(() => [] as EpisodeRenderRecord[]);
        if (refreshed.length > 0) setRenderHistory(refreshed);
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : "渲染失败";
      setJobProgress((prev) => (prev ? { ...prev, status: "failed", message: msg, error_message: msg } : prev));
      flash(msg, true);
    } finally {
      setBusy(false);
    }
  };

  const handleExportDaw = async () => {
    if (!timelinePresent) return;
    setExportModalOpen(true);
    setBusy(true);
    setRenderElapsedSec(0);
    setJobProgress({
      job_id: "pending-daw",
      job_type: "export_daw",
      celery_task_id: null,
      project_id: projectId || null,
      episode_id: episodeId || null,
      status: "queued",
      progress_pct: 5,
      message: "正在保存时间轴并打包 DAW 分轨工程...",
      result: {},
      error_message: null,
      created_by: null,
      poll_url: "",
      events_url: "",
      created_at: new Date().toISOString(),
      updated_at: new Date().toISOString(),
    });
    try {
      await api.saveTimeline(episodeId, timelinePresent);
      const job = await api.submitExportDawJob({ timeline: timelinePresent, project_title: episodeId, project_id: projectId || null, formats: ["rpp", "sesx"] });
      setJobProgress(job);
      const done = await api.waitForJob(job.job_id, setJobProgress);
      const res = done.result as unknown as ExportDAWResult;
      if (res?.zip_download_path) {
        setDawResult(res);
        flash("DAW 工程包已就绪 (.rpp / .sesx)");
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : "导出失败";
      setJobProgress((prev) => (prev ? { ...prev, status: "failed", message: msg, error_message: msg } : prev));
      flash(msg, true);
    } finally {
      setBusy(false);
    }
  };

  const handleJumpToCanvasNode = (clip: AudioClip) => {
    const qp = new URLSearchParams({ projectId, episodeId });
    const focusId = clip.source_node_id || (clip.linked_line_id ? `node-take-${clip.linked_line_id}` : "");
    if (focusId) qp.set("focusNodeId", focusId);
    router.push(`/canvas?${qp.toString()}`);
  };

  const openRightTab = (tab: RightDrawerTab) => {
    if (rightDrawerOpen && rightTab === tab) setRightDrawerOpen(false);
    else {
      setRightTab(tab);
      setRightDrawerOpen(true);
    }
  };

  const currentProject = projects.find((p) => p.project_id === projectId) ?? null;
  const activeCtxClip = ctxMenu
    ? timelinePresent?.tracks.find((t) => t.track_id === ctxMenu.trackId)?.clips.find((c) => c.clip_id === ctxMenu.clipId) ?? null
    : null;
  const activeTakeLine = takeMenu ? lineMap[takeMenu.lineId] ?? null : null;
  const targetLufs = timelinePresent ? LOUDNESS_TARGETS[timelinePresent.loudness_preset].lufs : -23;
  const selectedClipLabel = selectedClip
    ? selectedClip.display_label
      ? selectedClip.display_label
      : selectedClip.linked_line_id && lineTextMap[selectedClip.linked_line_id]
        ? stripPromptDirective(lineTextMap[selectedClip.linked_line_id]!).slice(0, 22)
        : cleanDisplayName(assetNames[selectedClip.media_asset_id], "音频片段")
    : "";

  const totalClips = timelinePresent?.tracks.reduce((acc, t) => acc + t.clips.length, 0) ?? 0;

  const handleSelectClipFromCanvas = useCallback(
    (trackId: string | null, clipId: string | null) => {
      setSelectedClip(trackId, clipId);
      if (clipId !== null) {
        setBottomDrawer((cur) => (cur === "closed" ? "clip" : cur));
      } else {
        setBottomDrawer((cur) => (cur === "clip" ? "closed" : cur));
      }
    },
    [setSelectedClip],
  );

  return (
    <div
      className="flex h-full min-h-0 flex-col overflow-hidden bg-[#0b0f17] text-slate-100"
      onClick={() => setCtxMenu(null)}
    >
      <EpisodeWorkflowBar
        activeStep="timeline"
        projects={projects}
        projectId={projectId}
        episodeId={episodeId}
        onSelectProject={(nextProjId, nextEpId) => {
          setProjectId(nextProjId);
          setEpisodeId(nextEpId);
          useVoxStore.getState().setActiveSelection(nextProjId, nextEpId || null);
        }}
        onSelectEpisode={(nextEpId) => {
          setEpisodeId(nextEpId);
          useVoxStore.getState().setActiveSelection(projectId || null, nextEpId || null);
        }}
        saveStatus={tlAutoSave.status}
        saveError={tlAutoSave.errorMessage}
        onRetrySave={() => void tlAutoSave.flushNow()}
        onBeforeNavigate={() => tlAutoSave.flushNow()}
        lockedByName={episodeLock.lockedByName}
        onTakeoverLock={() => episodeLock.takeoverLock()}
        rightSlot={
          <div className="flex items-center gap-1.5">
            <button
              type="button"
              disabled={busy || deliveryBusy || !timelinePresent}
              onClick={() => void handleBuildDeliveryPackage()}
              className="hidden h-7 items-center gap-1 rounded-md border border-violet-500/40 bg-violet-500/15 px-2.5 text-[11px] font-medium text-violet-200 transition hover:bg-violet-500/25 disabled:opacity-40 lg:inline-flex"
              title="一键打包：母带 WAV + 播客 M4A（含封面/章节）+ SRT/LRC + 签字 PDF"
            >
              {deliveryBusy ? <Loader2 className="h-3 w-3 animate-spin" /> : <Package className="h-3 w-3" />}
              <span>交付包</span>
            </button>
            <button
              type="button"
              disabled={busy || !timelinePresent}
              onClick={() => void handleExportDaw()}
              className="hidden h-7 items-center gap-1 rounded-md border border-[#2a2f3b] bg-[#1b1e25] px-2 text-[11px] text-amber-200 transition hover:border-amber-500/50 disabled:opacity-40 md:inline-flex"
              title="导出 REAPER (.rpp) + Audition (.sesx) 无损分轨工程"
            >
              <Download className="h-3 w-3" />
              <span>DAW</span>
            </button>
            <button
              type="button"
              disabled={!timelinePresent}
              onClick={() => {
                if (busy) setExportModalOpen(true);
                else void handleRender();
              }}
              className="inline-flex h-7 items-center gap-1 rounded-md bg-zinc-100 px-3 text-[11px] font-semibold text-zinc-950 transition hover:bg-white disabled:opacity-40"
            >
              {busy && jobProgress ? (
                <>
                  <Loader2 className="h-3 w-3 animate-spin" />
                  <span>渲染中 {jobProgress.progress_pct}%</span>
                </>
              ) : (
                <>
                  <Sparkles className="h-3 w-3" />
                  <span>渲染成片</span>
                </>
              )}
            </button>
          </div>
        }
      />

      {quickProduceBanner && (
        <div className="flex shrink-0 items-center justify-between gap-2 border-b border-emerald-500/35 bg-emerald-950/35 px-4 py-1.5 text-xs text-emerald-200">
          <span>
            ✨ 初版节目已就绪！按下 <kbd className="rounded border border-emerald-500/40 bg-emerald-900/40 px-1.5 py-0.5 font-mono text-[10px]">Space</kbd> 空格键立即试听，随时可切回「① 剧本与配音」改词或直接拖拽精剪。
          </span>
          <button
            type="button"
            onClick={() => setQuickProduceBanner(false)}
            className="text-emerald-300/70 hover:text-white"
            aria-label="关闭提示"
          >
            <X className="h-3.5 w-3.5" />
          </button>
        </div>
      )}

      {/* 1) Compact Precision Transport Bar */}
      <div className="flex h-10 shrink-0 items-center justify-between gap-3 border-b border-[#252934] bg-[#111317] px-3">
        {/* Left: subtle status */}
        <div className="hidden min-w-0 items-center gap-2 text-[10px] text-zinc-500 lg:flex">
          <span>{totalClips} 个片段</span>
          <span>·</span>
          <span>{lastSavedText}</span>
        </div>

        {/* Center: Precision Transport Cluster */}
        <div className="mx-auto flex shrink-0 items-center gap-1.5 rounded-lg border border-[#252934] bg-[#0e0f12] px-2 py-0.5">
          <button
            type="button"
            onClick={() => { setPlayheadMs(0); syncVideo(0); }}
            className="rounded p-1 text-zinc-400 hover:bg-[#1e2129] hover:text-white"
            title="跳到开头"
          >
            <SkipBack className="h-3.5 w-3.5" />
          </button>
          <button
            type="button"
            onClick={() => void togglePlay()}
            className={`flex h-7 w-7 items-center justify-center rounded-full transition ${
              playing ? "bg-rose-500 text-white shadow-[0_0_12px_rgba(244,63,94,0.6)]" : "bg-zinc-100 text-zinc-950 hover:bg-white"
            }`}
            title="播放 / 暂停 (Space)"
          >
            {playing ? <Pause className="h-3.5 w-3.5" /> : <Play className="ml-0.5 h-3.5 w-3.5" />}
          </button>
          <button
            type="button"
            onClick={() => setLoopEnabled((v) => !v)}
            className={`rounded p-1 transition ${
              loopEnabled ? "bg-sky-500/25 text-sky-300 ring-1 ring-sky-500/40" : "text-zinc-500 hover:bg-[#1e2129] hover:text-zinc-200"
            }`}
            title="I/O 区间循环"
          >
            <Repeat className="h-3.5 w-3.5" />
          </button>

          <span className="h-4 w-px bg-[#252934]" />

          <span className="min-w-[82px] text-center font-mono text-[13px] font-semibold tracking-tight text-zinc-100">
            {formatTimecode(playheadMs)}
          </span>

          <select
            aria-label="播放倍速"
            className="rounded bg-[#1a1d24] px-1 py-0.5 font-mono text-[10px] text-zinc-300 outline-none hover:bg-[#242833]"
            value={playbackRate}
            onChange={(e) => handlePlaybackRateChange(Number(e.target.value))}
          >
            <option value={0.75} className="bg-[#14161b]">0.75x</option>
            <option value={1} className="bg-[#14161b]">1.0x</option>
            <option value={1.25} className="bg-[#14161b]">1.25x</option>
            <option value={1.5} className="bg-[#14161b]">1.5x</option>
            <option value={2} className="bg-[#14161b]">2.0x</option>
          </select>

          <CompactStereoMeter reading={stereoMeter} playing={playing} />
        </div>

        {/* Right: Loudness Preset + Monitor + Master Download */}
        <div className="flex shrink-0 items-center gap-1.5">
          {timelinePresent && (
            <select
              className="hidden h-7 rounded-md border border-[#2a2f3b] bg-[#181b21] px-2 font-mono text-[10px] text-emerald-300 outline-none lg:block"
              value={timelinePresent.loudness_preset}
              onChange={(e) => setTimeline({ ...timelinePresent, loudness_preset: e.target.value as LoudnessPreset }, true)}
            >
              <option value="broadcast_ebu" className="bg-[#14161b]">-23 LUFS (EBU)</option>
              <option value="broadcast_atsc" className="bg-[#14161b]">-24 LUFS (ATSC)</option>
              <option value="podcast_drama" className="bg-[#14161b]">-18 LUFS (播客)</option>
              <option value="web_streaming" className="bg-[#14161b]">-14 LUFS (网播)</option>
            </select>
          )}
          <button
            type="button"
            onClick={() => setMonitorOpen((v) => !v)}
            className={`inline-flex h-7 items-center gap-1 rounded-md border px-2 text-[11px] transition ${
              monitorOpen
                ? "border-sky-500/50 bg-sky-500/15 text-sky-300"
                : "border-[#2a2f3b] bg-[#1b1e25] text-zinc-300 hover:text-white"
            }`}
            title="显示/收起 视频参考监看与广电响度表"
          >
            <Film className="h-3.5 w-3.5" />
            <span className="hidden xl:inline">监看</span>
          </button>
          {unsyncedReadyLinesCount > 0 && (
            <button
              type="button"
              disabled={busy}
              onClick={() => void handleSyncFromScript()}
              className="inline-flex h-7 items-center gap-1 rounded-md border border-amber-500/50 bg-amber-500/15 px-2 text-[11px] font-medium text-amber-200 transition hover:bg-amber-500/25 disabled:opacity-50"
              title="剧本台有已合成对白尚未同步到当前时间轴，点击一键增量入轨"
            >
              <span>⚠ 待同步 {unsyncedReadyLinesCount} 句 · 一键入轨</span>
            </button>
          )}
          {(renderResult || renderHistory.some((r) => r.status === "succeeded")) && (
            <button
              type="button"
              onClick={() => setExportModalOpen(true)}
              className="inline-flex h-7 items-center gap-1 rounded-md border border-emerald-500/40 bg-emerald-500/15 px-2.5 text-[11px] font-medium text-emerald-300 transition hover:bg-emerald-500/25"
              title="查看历史渲染并下载无损母带 / Opus"
            >
              <Download className="h-3.5 w-3.5" />
              <span>成片下载</span>
            </button>
          )}
        </div>
      </div>

      {/* 2) 36px Clean Sub-Toolbar */}
      {timelinePresent && (
        <div className="flex h-9 shrink-0 items-center justify-between gap-2 border-b border-[#22252f] bg-[#111317] px-3 text-[11px]">
          <div className="flex items-center gap-1.5">
            {/* Segmented tool group */}
            <div className="flex items-center overflow-hidden rounded-md border border-[#252934] bg-[#181b21]">
              {([
                ["select", "V", MousePointer2, "选择 / 框选 (V)"],
                ["blade", "B", Scissors, "刀片切分 (B)"],
                ["track_forward", "A", ArrowRightToLine, "向后全选 (A)"],
                ["rate_stretch", "R", Gauge, "变速对口型 (R)"],
              ] as const).map(([key, label, Icon, tip]) => (
                <button
                  key={key}
                  type="button"
                  onClick={() => setTool(key)}
                  title={tip}
                  className={`inline-flex h-6 items-center gap-1 border-r border-[#252934] px-2 text-[10px] font-medium last:border-r-0 transition ${
                    tool === key
                      ? "bg-sky-500/25 text-sky-300"
                      : "text-zinc-400 hover:bg-[#222630] hover:text-zinc-100"
                  }`}
                >
                  <Icon className="h-3 w-3" />
                  <span>{label}</span>
                </button>
              ))}
            </div>

            {/* Volume / Pan Envelope Mode Pill */}
            <button
              type="button"
              onClick={() => setEnvelopeMode((m) => (m === "volume" ? "pan" : "volume"))}
              className={`h-6 rounded-md border px-2 text-[10px] font-medium transition ${
                envelopeMode === "pan"
                  ? "border-cyan-500/50 bg-cyan-500/15 text-cyan-300"
                  : "border-[#252934] bg-[#181b21] text-yellow-200 hover:border-zinc-500"
              }`}
              title="切换片段音量 dB / 声像 L/R 包络视图"
            >
              {envelopeMode === "pan" ? "声像包络" : "音量包络"}
            </button>

            <button
              type="button"
              onClick={() => setStripOpen((v) => !v)}
              className={`inline-flex h-6 items-center gap-1 rounded-md border px-2 text-[10px] transition ${
                stripOpen
                  ? "border-amber-500/50 bg-amber-500/15 text-amber-200"
                  : "border-[#252934] bg-[#181b21] text-zinc-400 hover:text-zinc-100"
              }`}
            >
              <ScissorsLineDashed className="h-3 w-3" /> 气口
            </button>

            <button
              type="button"
              onClick={() => setTimeline({ ...timelinePresent, is_magnetic: !timelinePresent.is_magnetic }, true)}
              className={`inline-flex h-6 items-center gap-1 rounded-md border px-2 text-[10px] transition ${
                timelinePresent.is_magnetic
                  ? "border-emerald-500/40 bg-emerald-500/15 text-emerald-300"
                  : "border-[#252934] bg-[#181b21] text-zinc-500"
              }`}
            >
              <Magnet className="h-3 w-3" /> {timelinePresent.is_magnetic ? "磁吸" : "自由"}
            </button>

            <label
              className="inline-flex h-6 cursor-pointer items-center gap-1 rounded-md border border-[#252934] bg-[#181b21] px-2 text-[10px] text-zinc-200 transition hover:border-cyan-500/50 hover:text-cyan-200"
              title="上传本地音频 (.wav/.mp3/.flac/.m4a) 并插入播放头位置（零 AI）"
            >
              <ArrowRightToLine className="h-3 w-3 rotate-90 text-cyan-400" /> 上传音频
              <input
                type="file"
                accept=".wav,.mp3,.flac,.m4a,.ogg,.aac,audio/*"
                className="hidden"
                onChange={(e) => {
                  const f = e.target.files?.[0];
                  if (f) void handleUploadAudio(f, true);
                  e.target.value = "";
                }}
              />
            </label>

            <button
              type="button"
              onClick={() => {
                setRightTab("library");
                setRightDrawerOpen(true);
              }}
              className="inline-flex h-6 items-center gap-1 rounded-md border border-amber-500/35 bg-amber-500/10 px-2 text-[10px] text-amber-200 transition hover:bg-amber-500/20"
              title="打开右侧全局音效库抽屉（零 AI 试听并拖入时间轴）"
            >
              <Library className="h-3 w-3" /> 音效库
            </button>

            <MicRecordButton
              kind="dialogue_take"
              projectId={projectId}
              defaultName="时间轴直录"
              label="直录入轨"
              onRecorded={handleMicClipRecorded}
              onError={(m) => flash(m, true)}
            />

            <button
              type="button"
              onClick={() => {
                const next = !clockFitOpen;
                setClockFitOpen(next);
                if (next && currentProject?.target_duration_s) {
                  setClockTargetMin(String(Math.floor(currentProject.target_duration_s / 60)));
                  setClockTargetSec(String(currentProject.target_duration_s % 60));
                }
              }}
              className={`inline-flex h-6 items-center gap-1 rounded-md border px-2 text-[10px] transition ${
                clockFitOpen
                  ? "border-sky-500/50 bg-sky-500/20 text-sky-200"
                  : "border-[#252934] bg-[#181b21] text-zinc-300 hover:border-sky-500/40"
              }`}
              title="智能卡时长助手：自动测算误差并建议调气口/裁垫乐/微变速"
            >
              <Clock className="h-3 w-3" /> 智能卡时长
            </button>

            <span className="h-3.5 w-px bg-[#252934]" />

            <button type="button" disabled={timelinePast.length === 0} onClick={undoTimeline} className="rounded p-1 text-zinc-400 hover:bg-[#1e2129] hover:text-white disabled:opacity-25" title="撤销 (Ctrl+Z)">
              <Undo2 className="h-3.5 w-3.5" />
            </button>
            <button type="button" disabled={timelineFuture.length === 0} onClick={redoTimeline} className="rounded p-1 text-zinc-400 hover:bg-[#1e2129] hover:text-white disabled:opacity-25" title="重做 (Ctrl+Shift+Z)">
              <Redo2 className="h-3.5 w-3.5" />
            </button>
            <button type="button" disabled={selectedClipIds.length === 0 && !selectedClip} onClick={deleteSelectedClip} className="rounded p-1 text-zinc-400 hover:bg-rose-500/20 hover:text-rose-300 disabled:opacity-25" title="删除片段 (Del)">
              <Trash2 className="h-3.5 w-3.5" />
            </button>
            {selectedClipIds.length > 1 && (
              <>
                <button type="button" onClick={groupSelected} className="inline-flex h-6 items-center gap-1 rounded border border-violet-500/40 bg-violet-500/15 px-2 text-[10px] text-violet-200">
                  <Group className="h-3 w-3" /> 编组({selectedClipIds.length})
                </button>
                <button type="button" onClick={ungroupSelected} className="inline-flex h-6 items-center gap-1 rounded border border-[#252934] bg-[#181b21] px-2 text-[10px] text-zinc-300">
                  <Ungroup className="h-3 w-3" /> 解组
                </button>
              </>
            )}
          </div>

          <div className="flex items-center gap-2">
            <form onSubmit={handleSearchDialogue} className="flex items-center gap-1 rounded-md border border-[#252934] bg-[#0e0f12] px-2 py-0.5">
              <Search className="h-3 w-3 text-zinc-500" />
              <input
                className="w-28 bg-transparent text-[10px] text-zinc-200 placeholder-zinc-600 outline-none"
                placeholder="搜台词定位..."
                value={searchQuery}
                onChange={(e) => setSearchQuery(e.target.value)}
              />
            </form>

            <button
              type="button"
              onClick={fitTimelineToScreen}
              className="rounded p-1 text-zinc-400 hover:bg-[#1e2129] hover:text-white"
              title="适配全集宽度"
            >
              <Maximize2 className="h-3.5 w-3.5" />
            </button>

            <AudioFader
              orientation="horizontal"
              length={82}
              min={35}
              max={360}
              step={5}
              defaultValue={110}
              value={pxPerSec}
              accentColor="#a1a1aa"
              title="缩放时间轴（双击复位）"
              onChange={setPxPerSec}
            />

            <span className="h-3.5 w-px bg-[#252934]" />

            <button
              type="button"
              onClick={() => openRightTab("library")}
              className={`inline-flex h-6 items-center gap-1 rounded-md border px-2 text-[10px] transition ${
                rightDrawerOpen && rightTab === "library"
                  ? "border-sky-500/50 bg-sky-500/15 text-sky-300"
                  : "border-[#252934] bg-[#181b21] text-zinc-400 hover:text-zinc-100"
              }`}
            >
              <Library className="h-3 w-3" /> 素材库
            </button>
            <button
              type="button"
              onClick={() => openRightTab("inspector")}
              className={`inline-flex h-6 items-center gap-1 rounded-md border px-2 text-[10px] transition ${
                rightDrawerOpen && rightTab === "inspector"
                  ? "border-sky-500/50 bg-sky-500/15 text-sky-300"
                  : "border-[#252934] bg-[#181b21] text-zinc-400 hover:text-zinc-100"
              }`}
            >
              <Sliders className="h-3 w-3" /> 检查器
            </button>
          </div>
        </div>
      )}

      {/* Optional Strip Silence bar */}
      {/* Smart Clock-Fit Assistant Strip */}
      {clockFitOpen && timelinePresent && (
        <div className="flex flex-wrap items-center gap-2 border-b border-sky-500/25 bg-[#12161e] px-3 py-2 text-[11px]">
          <span className="inline-flex items-center gap-1 font-medium text-sky-300">
            <Clock className="h-3.5 w-3.5" /> 目标时长：
          </span>
          <input
            type="number"
            min={0}
            className="w-12 rounded border border-[#2a2f3b] bg-[#0e1015] px-1.5 py-0.5 font-mono text-white outline-none"
            value={clockTargetMin}
            onChange={(e) => setClockTargetMin(e.target.value)}
          />
          <span className="text-zinc-500">分</span>
          <input
            type="number"
            min={0}
            max={59}
            className="w-12 rounded border border-[#2a2f3b] bg-[#0e1015] px-1.5 py-0.5 font-mono text-white outline-none"
            value={clockTargetSec}
            onChange={(e) => setClockTargetSec(e.target.value)}
          />
          <span className="text-zinc-500">秒</span>
          <button
            type="button"
            disabled={clockFitBusy}
            onClick={() => void handleClockFit(false)}
            className="rounded border border-sky-500/45 bg-sky-500/15 px-2.5 py-0.5 text-sky-200 hover:bg-sky-500/25 disabled:opacity-50"
          >
            {clockFitBusy ? "分析中..." : "测算误差"}
          </button>
          {clockFitPlan && (
            <>
              <span className="font-mono text-zinc-300">
                实际 {clockFitPlan.actual_s.toFixed(1)}s ·{" "}
                <strong className={clockFitPlan.status === "on_target" ? "text-emerald-300" : "text-amber-300"}>
                  {clockFitPlan.delta_s >= 0 ? `+${clockFitPlan.delta_s.toFixed(1)}s` : `${clockFitPlan.delta_s.toFixed(1)}s`}
                </strong>
              </span>
              <div className="flex flex-wrap gap-1.5">
                {clockFitPlan.strategies.map((st) => (
                  <button
                    key={st.id}
                    type="button"
                    disabled={clockFitBusy}
                    onClick={() => void handleClockFit(true, st.id)}
                    title={st.description}
                    className={`rounded px-2 py-0.5 text-[10px] font-medium transition ${
                      st.id === "auto"
                        ? "bg-emerald-500 text-zinc-950 hover:bg-emerald-400"
                        : "border border-[#2a2f3b] bg-[#1a1d24] text-zinc-200 hover:border-sky-400"
                    }`}
                  >
                    {st.label}
                  </button>
                ))}
              </div>
            </>
          )}
          <button type="button" onClick={() => setClockFitOpen(false)} className="ml-auto text-zinc-500 hover:text-white">
            <X className="h-3.5 w-3.5" />
          </button>
        </div>
      )}

      {stripOpen && timelinePresent && (
        <div className="flex shrink-0 flex-wrap items-center gap-3 border-b border-amber-500/35 bg-amber-950/25 px-4 py-1.5 text-[11px]">
          <span className="font-medium text-amber-200">自动收紧静音/气口</span>
          <label className="flex items-center gap-1 text-zinc-300">
            阈值 &gt;
            <input type="number" min={200} max={5000} step={50} value={stripThresholdMs} onChange={(e) => setStripThresholdMs(Number(e.target.value) || 700)} className="w-14 rounded border border-[#2a2f3b] bg-[#0e0f12] px-1.5 py-0.5 font-mono text-[10px]" />
            ms
          </label>
          <label className="flex items-center gap-1 text-zinc-300">
            收紧至
            <input type="number" min={0} max={2000} step={20} value={stripTargetGapMs} onChange={(e) => setStripTargetGapMs(Number(e.target.value) || 260)} className="w-14 rounded border border-[#2a2f3b] bg-[#0e0f12] px-1.5 py-0.5 font-mono text-[10px]" />
            ms
          </label>
          <span className="text-amber-300">检测到 {stripSilenceGaps.length} 处过长停顿</span>
          <button type="button" disabled={stripSilenceGaps.length === 0} onClick={applyStripSilence} className="ml-auto rounded bg-amber-400 px-2.5 py-0.5 text-[10px] font-semibold text-zinc-950 disabled:opacity-40">
            一键收紧
          </button>
          <button type="button" onClick={() => setStripOpen(false)} className="text-zinc-400 hover:text-white"><X className="h-3.5 w-3.5" /></button>
        </div>
      )}

      {/* Collapsible Broadcast Video Monitor + Big L/R LUFS Meter */}
      {monitorOpen && timelinePresent && (
        <div className="flex shrink-0 items-center justify-between gap-4 border-b border-[#252934] bg-[#101216] px-4 py-2">
          <div className="flex items-center gap-3">
            {timelinePresent.video_asset_id ? (
              <video
                ref={videoRef}
                src={getVideoStreamUrl(timelinePresent.video_asset_id)}
                className="h-[116px] rounded-md border border-[#252934] bg-black"
                muted
              />
            ) : (
              <label className="flex h-[116px] w-[206px] cursor-pointer flex-col items-center justify-center gap-1.5 rounded-md border border-dashed border-[#2f3543] bg-[#15171c] text-[11px] text-zinc-400 hover:border-sky-500/60 hover:text-zinc-200">
                <Film className="h-5 w-5 text-zinc-500" />
                <span>点击绑定 MP4/WebM 参考视频</span>
                <input type="file" accept="video/mp4,video/webm" className="hidden" onChange={(e) => { const f = e.target.files?.[0]; if (f) void handleUploadVideo(f); e.target.value = ""; }} />
              </label>
            )}
            <div className="hidden space-y-1 text-[11px] text-zinc-400 md:block">
              <div className="font-medium text-zinc-200">广电参考监看与响度监控</div>
              <div>目标标准：<code className="text-emerald-300">{targetLufs} LUFS</code> · 真峰值上限 <code className="text-rose-300">-1.5 dBTP</code></div>
              <div className="text-[10px] text-zinc-500">支持 HTTP 206 分片拖曳，视频播放速率与时间轴实时同步。</div>
            </div>
          </div>

          <BroadcastStereoMeter
            reading={stereoMeter}
            targetLufs={targetLufs}
            onReset={() => {
              webAudioEngine.resetLoudnessStats();
              setStereoMeter(EMPTY_METER);
            }}
          />
        </div>
      )}

      {/* 3) Main Edge-to-Edge Center Stage: Overview + Timeline + Right Drawer */}
      <div className="flex min-h-0 flex-1 overflow-hidden">
        <div className="flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden">
          {timelinePresent && (
            <>
              <TimelineOverviewBar
                timeline={timelinePresent}
                totalMs={viewport.totalMs}
                playheadMs={playheadMs}
                scrollLeft={viewport.scrollLeft}
                viewportWidth={viewport.clientWidth}
                canvasW={viewport.canvasW}
                pxPerSec={pxPerSec}
                onScrollTo={(left) => canvasHandleRef.current?.scrollTo(left)}
                onZoomChange={setPxPerSec}
              />
              <TimelineCanvas
                ref={canvasHandleRef}
                timeline={timelinePresent}
                playheadMs={playheadMs}
                pxPerSec={pxPerSec}
                tool={tool}
                envelopeMode={envelopeMode}
                loopRegion={{ startMs: loopStartMs, endMs: loopEndMs, enabled: loopEnabled }}
                stripSilenceGaps={stripSilenceGaps}
                selectedClipId={selectedClipId}
                selectedClipIds={selectedClipIds}
                selectedTrackId={selectedTrackId}
                trackMeters={trackMeters}
                assetNames={assetNames}
                lineTextMap={lineTextMap}
                characterNameMap={characterNameMap}
                takeBadgeMap={takeBadgeMap}
                takeCountMap={takeCountMap}
                annotations={annotations}
                onSeek={(ms) => { setPlayheadMs(ms); syncVideo(ms); }}
                onSelectClip={handleSelectClipFromCanvas}
                onSelectTrack={(tid) => {
                  setSelectedClip(tid, null);
                  setBottomDrawer((cur) => (cur === "clip" ? "closed" : cur));
                }}
                onSelectClips={setSelectedClips}
                onToggleClipSelection={toggleClipSelection}
                onUpdateTimeline={(next, push) => {
                  setTimeline(next, push);
                  setLastSavedText("未保存");
                }}
                onCommitHistory={pushTimelineHistory}
                onChangePxPerSec={setPxPerSec}
                onOpenTakeSwitcher={(trackId, clipId, x, y) => {
                  const clip = timelinePresent.tracks.find((t) => t.track_id === trackId)?.clips.find((c) => c.clip_id === clipId);
                  if (clip?.linked_line_id) setTakeMenu({ trackId, clipId, lineId: clip.linked_line_id, x, y });
                }}
                onClipContextMenu={(trackId, clipId, x, y) => setCtxMenu({ trackId, clipId, x, y })}
                onClipDoubleClick={(trackId, clipId) => {
                  setSelectedClip(trackId, clipId);
                  setBottomDrawer("clip");
                }}
                onDropAsset={handleDropAsset}
                onViewportChange={setViewport}
                onHoverHint={setHoverHint}
              />
            </>
          )}
        </div>

        {rightDrawerOpen && timelinePresent && (
          <RightStudioDrawer
            tab={rightTab}
            onChangeTab={setRightTab}
            onClose={() => setRightDrawerOpen(false)}
            mediaAssets={mediaAssets}
            timeline={timelinePresent}
            selectedTrack={selectedTrack}
            selectedClip={selectedClip}
            scriptIr={scriptIr}
            annotations={annotations}
            onAddAssetToActiveTrack={handleAddAssetToActiveTrack}
            onUpdateClip={patchSelectedClip}
            onUpdateTrack={patchTrack}
            onUploadAudio={(f) => void handleUploadAudio(f)}
            onUploadVideo={(f) => void handleUploadVideo(f)}
            onSwitchTake={(lineId, take) => {
              if (selectedTrackId && selectedClipId) {
                handleSwitchTakeInPlace(selectedTrackId, selectedClipId, lineId, take);
              }
            }}
            onExpandTakeToOverlap={(take) => {
              if (selectedTrackId && selectedClipId) {
                handleExpandTakeToOverlap(selectedTrackId, selectedClipId, take);
              }
            }}
            onJumpToCanvasNode={handleJumpToCanvasNode}
            onSeekToLine={handleSeekToLine}
            onSeek={(ms) => { setPlayheadMs(ms); syncVideo(ms); }}
          />
        )}
      </div>

      {/* 4) Resizable 3-in-1 Bottom Studio Dock (Clip Editor | FX Chain | Console Mixer) */}
      {bottomDrawer !== "closed" && timelinePresent && (
        <div
          style={bottomDrawer === "clip" ? { height: dockHeight } : undefined}
          className={`flex shrink-0 flex-col overflow-hidden border-t border-[#252934] bg-[#12141a] ${
            bottomDrawer === "clip" ? "min-h-[210px] max-h-[62vh]" : ""
          }`}
        >
          {bottomDrawer === "clip" && (
            <div
              onPointerDown={(e) => {
                const startY = e.clientY;
                const startH = dockHeight;
                const onMove = (ev: PointerEvent) => {
                  const maxH = Math.round(window.innerHeight * 0.62);
                  setDockHeight(Math.max(210, Math.min(maxH, startH + (startY - ev.clientY))));
                };
                const onUp = () => {
                  window.removeEventListener("pointermove", onMove);
                  window.removeEventListener("pointerup", onUp);
                };
                window.addEventListener("pointermove", onMove);
                window.addEventListener("pointerup", onUp);
              }}
              className="flex h-2 shrink-0 cursor-ns-resize items-center justify-center bg-[#181b22] hover:bg-sky-500/30"
              title="上下拖拽调整单轨编辑器高度"
            >
              <span className="h-0.5 w-10 rounded-full bg-zinc-600" />
            </div>
          )}

          {bottomDrawer === "clip" && (
            <ClipDetailEditor
              episodeId={episodeId}
              timeline={timelinePresent}
              selectedTrack={selectedTrack}
              selectedClip={selectedClip}
              linkedLine={selectedClip?.linked_line_id ? lineMap[selectedClip.linked_line_id] ?? null : null}
              clipDisplayName={selectedClipLabel}
              onUpdateTimeline={(next, push) => { setTimeline(next, push); setLastSavedText("未保存"); }}
              onSelectClip={setSelectedClip}
              onSwitchTake={(lineId, take) => {
                if (selectedTrackId && selectedClipId) {
                  handleSwitchTakeInPlace(selectedTrackId, selectedClipId, lineId, take);
                }
              }}
              onFlash={flash}
              onClose={() => setBottomDrawer("closed")}
            />
          )}
          {bottomDrawer === "fx" && (
            <FxDrawerChain
              selectedClip={selectedClip}
              projectId={projectId || null}
              clipDisplayName={selectedClipLabel}
              onUpdateClipChain={(chain: EffectChainNode[]) => patchSelectedClip({ effect_chain: chain }, true)}
              onClose={() => setBottomDrawer("closed")}
            />
          )}
          {bottomDrawer === "mixer" && (
            <MixerDrawer
              timeline={timelinePresent}
              trackMeters={trackMeters}
              stereoMeter={stereoMeter}
              onUpdateTimeline={(next, push) => { setTimeline(next, push); setLastSavedText("未保存"); }}
              onCommitHistory={pushTimelineHistory}
              onClose={() => setBottomDrawer("closed")}
            />
          )}
        </div>
      )}

      {/* 5) 26px Bottom Studio Status Bar (3-in-1 Drawer Triggers + Dynamic Hint) */}
      <footer className="flex h-[26px] shrink-0 items-center justify-between gap-3 border-t border-[#252934] bg-[#111317] px-2.5 text-[10px]">
        <div className="flex items-center gap-1.5">
          <button
            type="button"
            onClick={() => setBottomDrawer((d) => (d === "clip" ? "closed" : "clip"))}
            className={`inline-flex h-[18px] items-center gap-1 rounded px-2 font-medium transition ${
              bottomDrawer === "clip" ? "bg-sky-500/25 text-sky-200 ring-1 ring-sky-500/45" : "bg-[#1a1d24] text-zinc-400 hover:text-zinc-100"
            }`}
          >
            <AudioWaveform className="h-2.5 w-2.5" /> 单轨精修 (E)
          </button>
          <button
            type="button"
            onClick={() => setBottomDrawer((d) => (d === "fx" ? "closed" : "fx"))}
            className={`inline-flex h-[18px] items-center gap-1 rounded px-2 font-medium transition ${
              bottomDrawer === "fx" ? "bg-purple-500/25 text-purple-200 ring-1 ring-purple-500/40" : "bg-[#1a1d24] text-zinc-400 hover:text-zinc-100"
            }`}
          >
            <Sparkles className="h-2.5 w-2.5" /> FX 效果链
          </button>
          <button
            type="button"
            onClick={() => setBottomDrawer((d) => (d === "mixer" ? "closed" : "mixer"))}
            className={`inline-flex h-[18px] items-center gap-1 rounded px-2 font-medium transition ${
              bottomDrawer === "mixer" ? "bg-emerald-500/25 text-emerald-200 ring-1 ring-emerald-500/40" : "bg-[#1a1d24] text-zinc-400 hover:text-zinc-100"
            }`}
          >
            <Sliders className="h-2.5 w-2.5" /> 调音台 Mixer
          </button>

          {renderResult && (
            <button
              type="button"
              onClick={() => setExportModalOpen(true)}
              className="ml-1 inline-flex h-[18px] items-center gap-1 rounded bg-emerald-500/15 px-1.5 font-mono text-[9px] text-emerald-300 transition hover:bg-emerald-500/25"
            >
              <Download className="h-2.5 w-2.5" />
              成片 {renderResult.report.integrated_lufs.toFixed(1)} LUFS · 下载
            </button>
          )}
          {dawResult && (
            <a href={dawResult.zip_download_path} className="rounded bg-amber-500/20 px-1.5 py-0 font-mono text-[9px] text-amber-200 hover:underline">
              下载 DAW ZIP
            </a>
          )}
        </div>

        <div className="min-w-0 truncate text-center text-zinc-500">
          {toast ? (
            <span className={toast.error ? "text-rose-300" : "text-emerald-300"}>{toast.msg}</span>
          ) : jobProgress && jobProgress.status !== "succeeded" ? (
            <span className="text-sky-300">{jobProgress.message} ({jobProgress.progress_pct}%)</span>
          ) : (
            hoverHint
          )}
        </div>

        <div className="flex shrink-0 items-center gap-2 font-mono text-[9px] text-zinc-500">
          <span>{timelinePresent?.tracks.length ?? 0} 轨</span>
          <span>·</span>
          <span>{totalClips} 片段</span>
          <span>·</span>
          <span>48kHz · 24-bit</span>
        </div>
      </footer>

      {/* In-Place Take Switcher Popover */}
      {takeMenu && activeTakeLine && (
        <div
          style={{ position: "fixed", left: Math.min(window.innerWidth - 290, takeMenu.x), top: Math.min(window.innerHeight - 280, takeMenu.y) }}
          onClick={(e) => e.stopPropagation()}
          className="z-50 w-72 space-y-2 rounded-xl border border-emerald-500/50 bg-[#181b21] p-3 shadow-2xl"
        >
          <div className="flex items-center justify-between text-xs font-semibold text-emerald-300">
            <span className="inline-flex items-center gap-1"><Layers className="h-3.5 w-3.5" />原地切换 Take ({activeTakeLine.takes.length})</span>
            <button type="button" onClick={() => setTakeMenu(null)}><X className="h-3.5 w-3.5 text-zinc-400" /></button>
          </div>
          <div className="truncate text-[11px] text-zinc-300">{activeTakeLine.text}</div>
          <div className="max-h-48 space-y-1 overflow-y-auto">
            {activeTakeLine.takes.map((t, idx) => {
              const active = t.take_id === activeTakeLine.active_take_id;
              return (
                <div key={t.take_id} className={`flex items-center justify-between gap-1 rounded border px-2 py-1 text-[11px] ${active ? "border-emerald-400 bg-emerald-500/15 text-emerald-200" : "border-[#252934] bg-[#0e0f12] text-zinc-300"}`}>
                  <button type="button" onClick={() => handleSwitchTakeInPlace(takeMenu.trackId, takeMenu.clipId, takeMenu.lineId, t)} className="flex-1 truncate text-left hover:text-white">
                    Take {idx + 1} · {t.plugin_id} ({(t.duration_ms / 1000).toFixed(2)}s)
                  </button>
                  <button type="button" onClick={() => void webAudioEngine.auditionSingleAssetWithPreset(t.media_asset_id, null)} className="rounded bg-[#252934] p-1 text-sky-300" title="试听">
                    <Play className="h-2.5 w-2.5" />
                  </button>
                  <button type="button" onClick={() => handleExpandTakeToOverlap(takeMenu.trackId, takeMenu.clipId, t)} className="rounded bg-indigo-500/20 px-1 py-0.5 text-[9px] text-indigo-200" title="展开到叠声轨拼接">
                    叠轨
                  </button>
                </div>
              );
            })}
          </div>
        </div>
      )}

      {/* Render & Export Modal */}
      {exportModalOpen && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center bg-black/70 p-4 backdrop-blur-sm"
          onClick={() => setExportModalOpen(false)}
        >
          <div
            className="w-full max-w-xl space-y-4 rounded-2xl border border-[#262b36] bg-[#14171d] p-5 text-zinc-100 shadow-2xl"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="flex items-center justify-between border-b border-[#22252f] pb-3">
              <div>
                <h2 className="text-base font-semibold text-white">广播级成片渲染与导出</h2>
                <p className="mt-0.5 text-[11px] text-zinc-400">
                  48kHz / 24-bit 立体声无损母带 · 关闭窗口不会中断后台渲染任务
                </p>
              </div>
              <button
                type="button"
                onClick={() => setExportModalOpen(false)}
                className="rounded-lg p-1.5 text-zinc-400 transition hover:bg-[#1f232c] hover:text-white"
                aria-label="关闭"
              >
                <X className="h-4 w-4" />
              </button>
            </div>

            {/* Active / Failed Job Banner */}
            {jobProgress && (busy || jobProgress.status !== "succeeded") && (
              <div
                className={`space-y-2 rounded-xl border p-3.5 ${
                  jobProgress.status === "failed"
                    ? "border-rose-500/40 bg-rose-500/10"
                    : "border-sky-500/35 bg-sky-500/10"
                }`}
              >
                <div className="flex items-center justify-between text-xs">
                  <div className="flex items-center gap-2 font-medium">
                    {jobProgress.status === "failed" ? (
                      <AlertCircle className="h-4 w-4 text-rose-400" />
                    ) : (
                      <Loader2 className="h-4 w-4 animate-spin text-sky-400" />
                    )}
                    <span className={jobProgress.status === "failed" ? "text-rose-200" : "text-sky-200"}>
                      {jobProgress.message || "任务处理中..."}
                    </span>
                  </div>
                  <span className="font-mono text-[11px] text-zinc-300">
                    {jobProgress.status === "failed"
                      ? "失败"
                      : `${jobProgress.progress_pct}% · 已耗时 ${renderElapsedSec}s`}
                  </span>
                </div>
                {jobProgress.status !== "failed" && (
                  <div className="h-1.5 w-full overflow-hidden rounded-full bg-[#0e1015]">
                    <div
                      className="h-full rounded-full bg-gradient-to-r from-sky-500 to-emerald-400 transition-all duration-500"
                      style={{ width: `${Math.max(4, Math.min(100, jobProgress.progress_pct))}%` }}
                    />
                  </div>
                )}
              </div>
            )}

            {/* Latest Rendered Master */}
            {renderResult?.media_asset && (
              <div className="space-y-3 rounded-xl border border-emerald-500/30 bg-[#181b22] p-4">
                <div className="flex items-center justify-between gap-2">
                  <div className="flex min-w-0 items-center gap-2">
                    <CheckCircle2 className="h-4 w-4 shrink-0 text-emerald-400" />
                    <span className="truncate text-sm font-semibold text-white">
                      {renderResult.media_asset.name}
                    </span>
                  </div>
                  <span className="shrink-0 font-mono text-[10px] text-zinc-400">
                    {renderResult.media_asset.media_asset_id}
                  </span>
                </div>

                <div className="grid grid-cols-4 gap-2 text-center font-mono text-[11px]">
                  <div className="rounded-lg bg-[#101217] p-2">
                    <div className="text-[9px] text-zinc-500">时长</div>
                    <div className="mt-0.5 text-zinc-100">{formatTimecode(renderResult.report.duration_ms).slice(0, 8)}</div>
                  </div>
                  <div className="rounded-lg bg-[#101217] p-2">
                    <div className="text-[9px] text-zinc-500">积分响度</div>
                    <div className="mt-0.5 text-emerald-300">{renderResult.report.integrated_lufs.toFixed(1)} LUFS</div>
                  </div>
                  <div className="rounded-lg bg-[#101217] p-2">
                    <div className="text-[9px] text-zinc-500">真峰值</div>
                    <div className="mt-0.5 text-sky-300">{renderResult.report.true_peak_dbtp.toFixed(1)} dBTP</div>
                  </div>
                  <div className="rounded-lg bg-[#101217] p-2">
                    <div className="text-[9px] text-zinc-500">规格</div>
                    <div className="mt-0.5 text-zinc-100">48k/24b</div>
                  </div>
                </div>

                <audio
                  controls
                  preload="metadata"
                  src={getPreviewAudioUrl(renderResult.media_asset.media_asset_id)}
                  className="h-9 w-full"
                />

                <div className="flex flex-wrap gap-2">
                  <a
                    href={renderResult.wav_download_path || mediaDownloadUrl(renderResult.media_asset.media_asset_id, "wav")}
                    download
                    className="inline-flex flex-1 items-center justify-center gap-1.5 rounded-lg bg-emerald-500 px-3 py-2 text-xs font-semibold text-zinc-950 transition hover:bg-emerald-400"
                  >
                    <Download className="h-3.5 w-3.5" />
                    下载无损母带 WAV (48kHz/24-bit)
                  </a>
                  <a
                    href={renderResult.opus_download_path || mediaDownloadUrl(renderResult.media_asset.media_asset_id, "opus")}
                    download
                    className="inline-flex items-center justify-center gap-1.5 rounded-lg border border-[#2a2f3b] bg-[#1f232c] px-3 py-2 text-xs font-medium text-zinc-200 transition hover:border-zinc-500"
                  >
                    <Download className="h-3.5 w-3.5" />
                    下载轻量预览 Opus
                  </a>
                </div>
              </div>
            )}

            {/* DAW Export Card */}
            {dawResult && (
              <div className="space-y-2 rounded-xl border border-amber-500/30 bg-amber-500/5 p-3.5">
                <div className="text-xs font-medium text-amber-200">DAW 分轨工程包已就绪</div>
                <div className="flex flex-wrap gap-2">
                  <a
                    href={dawResult.zip_download_path}
                    download
                    className="inline-flex items-center gap-1.5 rounded-lg bg-amber-500 px-3 py-1.5 text-xs font-semibold text-zinc-950 hover:bg-amber-400"
                  >
                    <Download className="h-3.5 w-3.5" />
                    DAW 完整分轨 ZIP
                  </a>
                  {dawResult.rpp_download_path && (
                    <a
                      href={dawResult.rpp_download_path}
                      download
                      className="inline-flex items-center gap-1 rounded-lg border border-amber-500/40 bg-[#1b1e25] px-2.5 py-1.5 text-xs text-amber-200 hover:bg-amber-500/15"
                    >
                      REAPER (.rpp)
                    </a>
                  )}
                  {dawResult.sesx_download_path && (
                    <a
                      href={dawResult.sesx_download_path}
                      download
                      className="inline-flex items-center gap-1 rounded-lg border border-amber-500/40 bg-[#1b1e25] px-2.5 py-1.5 text-xs text-amber-200 hover:bg-amber-500/15"
                    >
                      Audition (.sesx)
                    </a>
                  )}
                </div>
              </div>
            )}

            {/* One-Click Broadcast & Podcast Compliance Delivery Package */}
            <div className="space-y-2 rounded-xl border border-violet-500/35 bg-violet-500/[0.06] p-3.5">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div>
                  <div className="flex items-center gap-1.5 text-xs font-semibold text-violet-200">
                    <Package className="h-3.5 w-3.5" /> 广电与新媒体一键合规交付包
                  </div>
                  <div className="mt-0.5 text-[10px] text-zinc-400">
                    打包：-23 LUFS 母带 WAV · -16 LUFS 播客 M4A（含封面与章节）· SRT/LRC 字幕 · 三审签字 PDF/HTML 报告
                  </div>
                </div>
                <button
                  type="button"
                  disabled={deliveryBusy || !timelinePresent || !renderResult}
                  onClick={() => void handleBuildDeliveryPackage()}
                  title={!renderResult ? "需先渲染成片后才可生成合规交付包" : "生成包含母带、播客 M4A、字幕和中文 PDF 报告的交付包"}
                  className="inline-flex h-7 items-center gap-1 rounded-lg bg-violet-500 px-3 text-[11px] font-semibold text-white hover:bg-violet-400 disabled:cursor-not-allowed disabled:opacity-45"
                >
                  {deliveryBusy ? <Loader2 className="h-3 w-3 animate-spin" /> : <Package className="h-3 w-3" />}
                  {deliveryBusy ? "打包中..." : !renderResult ? "需先渲染成片" : "生成交付包 ZIP"}
                </button>
              </div>
              {deliveryResult && (
                <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-violet-500/30 bg-[#101217] px-3 py-2 text-[11px]">
                  <div className="flex flex-wrap items-center gap-2">
                    <span className="font-mono text-zinc-200">
                      {deliveryResult.filename} ({(deliveryResult.size_bytes / 1024 / 1024).toFixed(2)} MB)
                    </span>
                    <span
                      className={`rounded px-1.5 py-0.5 text-[10px] font-medium ${
                        deliveryResult.manifest["compliance_status"] === "final_compliant"
                          ? "bg-emerald-500/20 text-emerald-300"
                          : "bg-amber-500/20 text-amber-200"
                      }`}
                    >
                      {String(deliveryResult.manifest["compliance_label"] ?? "草稿预览包")}
                    </span>
                  </div>
                  <a
                    href={deliveryResult.download_path}
                    download
                    className="inline-flex items-center gap-1 rounded bg-emerald-500 px-2.5 py-1 text-[11px] font-semibold text-zinc-950 hover:bg-emerald-400"
                  >
                    <Download className="h-3 w-3" /> 下载 ZIP
                  </a>
                </div>
              )}
            </div>

            {/* Episode Render History */}
            {renderHistory.filter((r) => r.status === "succeeded" && r.media_asset).length > 0 && (
              <div className="space-y-2">
                <div className="flex items-center justify-between text-[11px] font-medium text-zinc-400">
                  <span>本集渲染历史 ({renderHistory.filter((r) => r.status === "succeeded" && r.media_asset).length})</span>
                  <Link href="/assets" className="text-sky-400 hover:underline">
                    前往资产库管理全部成片 →
                  </Link>
                </div>
                <div className="max-h-40 space-y-1.5 overflow-y-auto pr-1">
                  {renderHistory
                    .filter((r) => r.status === "succeeded" && r.media_asset)
                    .map((rec) => {
                      const asset = rec.media_asset!;
                      return (
                        <div
                          key={rec.render_id}
                          className="flex items-center justify-between gap-2 rounded-lg border border-[#242832] bg-[#101217] px-3 py-1.5 text-[11px]"
                        >
                          <div className="min-w-0">
                            <div className="truncate text-zinc-200">{asset.name}</div>
                            <div className="font-mono text-[10px] text-zinc-500">
                              {new Date(rec.created_at).toLocaleString("zh-CN")} · {(asset.duration_ms / 1000).toFixed(1)}s
                              {rec.report ? ` · ${rec.report.integrated_lufs.toFixed(1)} LUFS` : ""}
                            </div>
                          </div>
                          <a
                            href={rec.wav_download_path || mediaDownloadUrl(asset.media_asset_id, "wav")}
                            download
                            className="shrink-0 rounded bg-[#1f232c] px-2 py-1 font-mono text-[10px] text-emerald-300 transition hover:bg-emerald-500/20"
                          >
                            WAV
                          </a>
                        </div>
                      );
                    })}
                </div>
              </div>
            )}

            {!renderResult && !busy && !dawResult && (
              <div className="rounded-xl border border-[#242832] bg-[#101217] p-6 text-center text-xs text-zinc-400">
                当前剧集尚无渲染成片，请点击右上角「渲染成片」开始生成。
              </div>
            )}
          </div>
        </div>
      )}

      {/* Right-Click Context Menu */}
      {ctxMenu && activeCtxClip && (
        <div
          style={{ position: "fixed", left: Math.min(window.innerWidth - 220, ctxMenu.x), top: Math.min(window.innerHeight - 250, ctxMenu.y) }}
          onClick={(e) => e.stopPropagation()}
          className="z-50 w-52 rounded-xl border border-[#2a2f3b] bg-[#181b21] p-1.5 text-xs shadow-2xl"
        >
          <button type="button" onClick={() => { setCtxMenu(null); handleJumpToCanvasNode(activeCtxClip); }} className="flex w-full items-center gap-2 rounded-lg px-2.5 py-1.5 text-left text-violet-200 hover:bg-[#252934]">
            <Compass className="h-3.5 w-3.5" /> 回到画布定位重新抽卡
          </button>
          {activeCtxClip.linked_line_id && (takeCountMap[activeCtxClip.linked_line_id] ?? 0) > 1 && (
            <button type="button" onClick={() => { setTakeMenu({ trackId: ctxMenu.trackId, clipId: ctxMenu.clipId, lineId: activeCtxClip.linked_line_id!, x: ctxMenu.x, y: ctxMenu.y }); setCtxMenu(null); }} className="flex w-full items-center gap-2 rounded-lg px-2.5 py-1.5 text-left text-emerald-200 hover:bg-[#252934]">
              <Layers className="h-3.5 w-3.5" /> 原地切换 Take
            </button>
          )}
          <button type="button" onClick={() => { setCtxMenu(null); setBottomDrawer("fx"); }} className="flex w-full items-center gap-2 rounded-lg px-2.5 py-1.5 text-left text-purple-200 hover:bg-[#252934]">
            <Sparkles className="h-3.5 w-3.5" /> 打开 FX 效果链
          </button>
          <button type="button" onClick={() => { setCtxMenu(null); splitAtPlayhead(); }} className="flex w-full items-center gap-2 rounded-lg px-2.5 py-1.5 text-left text-zinc-200 hover:bg-[#252934]">
            <Scissors className="h-3.5 w-3.5" /> 在播放头切分
          </button>
          <button type="button" onClick={() => { setCtxMenu(null); groupSelected(); }} className="flex w-full items-center gap-2 rounded-lg px-2.5 py-1.5 text-left text-zinc-200 hover:bg-[#252934]">
            <Group className="h-3.5 w-3.5" /> 编组选中片段 (Ctrl+G)
          </button>
          <button type="button" onClick={() => { setCtxMenu(null); patchSelectedClip({ pan: 0, playback_rate: 1, volume_envelope: [], pan_envelope: [] }, true); }} className="flex w-full items-center gap-2 rounded-lg px-2.5 py-1.5 text-left text-zinc-200 hover:bg-[#252934]">
            <RotateCcw className="h-3.5 w-3.5" /> 重置声像/变速/包络
          </button>
          <button type="button" onClick={() => { setCtxMenu(null); deleteSelectedClip(); }} className="flex w-full items-center gap-2 rounded-lg px-2.5 py-1.5 text-left text-rose-300 hover:bg-rose-500/20">
            <Trash2 className="h-3.5 w-3.5" /> 删除片段
          </button>
        </div>
      )}
    </div>
  );
}
