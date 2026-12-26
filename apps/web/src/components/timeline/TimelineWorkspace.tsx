"use client";

import type {
  AudioClip,
  EffectChainNode,
  LoudnessPreset,
  MediaAsset,
  Project,
  ReviewAnnotation,
} from "@voxstudio/contracts";
import {
  CheckCircle2,
  Download,
  Film,
  Magnet,
  MousePointer2,
  Pause,
  Play,
  Plus,
  Redo2,
  RotateCcw,
  Save,
  Scissors,
  Sparkles,
  Trash2,
  Undo2,
  Volume2,
} from "lucide-react";
import { useSearchParams } from "next/navigation";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";

import { FxRackPanel } from "@/components/fx-rack/FxRackPanel";
import { TimelineCanvas } from "@/components/timeline/TimelineCanvas";
import { api, getVideoStreamUrl, type ExportDAWResult, type RenderResult } from "@/lib/api";
import { webAudioEngine } from "@/lib/audio-engine/WebAudioEngine";
import { formatTimecode } from "@/lib/audio-engine/envelope";
import { useVoxStore } from "@/lib/store";

export function TimelineWorkspace() {
  const searchParams = useSearchParams();
  const [projects, setProjects] = useState<Project[]>([]);
  const [projectId, setProjectId] = useState("");
  const [episodeId, setEpisodeId] = useState("");
  const [mediaAssets, setMediaAssets] = useState<MediaAsset[]>([]);
  const [annotations, setAnnotations] = useState<ReviewAnnotation[]>([]);

  const [tool, setTool] = useState<"select" | "blade">("select");
  const [pxPerSec, setPxPerSec] = useState(110);
  const [playheadMs, setPlayheadMs] = useState(0);
  const playheadRef = useRef(0);
  const beforeInspectorGainRef = useRef<typeof timelinePresent>(null);
  const [playing, setPlaying] = useState(false);
  const [meter, setMeter] = useState<{ peak: number; rmsDb: number }>({ peak: 0, rmsDb: -60 });

  const [addTrackId, setAddTrackId] = useState("trk-main");
  const [addAssetId, setAddAssetId] = useState("");

  const [renderResult, setRenderResult] = useState<RenderResult | null>(null);
  const [dawResult, setDawResult] = useState<ExportDAWResult | null>(null);
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [compiledBanner, setCompiledBanner] = useState(false);
  const videoRef = useRef<HTMLVideoElement | null>(null);

  const {
    timelinePresent,
    timelinePast,
    timelineFuture,
    selectedClipId,
    selectedTrackId,
    setSelectedClip,
    resetTimelineHistory,
    setTimeline,
    pushTimelineHistory,
    undoTimeline,
    redoTimeline,
  } = useVoxStore();

  useEffect(() => {
    playheadRef.current = playheadMs;
  }, [playheadMs]);

  const flash = (msg: string) => {
    setNotice(msg);
    window.setTimeout(() => setNotice(null), 3500);
  };

  useEffect(() => {
    if (searchParams.get("compiled") === "1") {
      setCompiledBanner(true);
    }
    Promise.all([api.listProjects(), api.listMedia()])
      .then(([projList, mediaList]) => {
        setProjects(projList);
        const audioOnly = mediaList.filter((m) => m.kind !== "video");
        setMediaAssets(audioOnly);
        setAddAssetId(audioOnly[0]?.media_asset_id ?? "");
        const qpProj = searchParams.get("projectId");
        const qpEp = searchParams.get("episodeId");
        const chosenProj = projList.find((p) => p.project_id === qpProj) ?? projList[0] ?? null;
        if (chosenProj) {
          setProjectId(chosenProj.project_id);
          const chosenEp =
            chosenProj.episodes.find((e) => e.episode_id === qpEp) ?? chosenProj.episodes[0] ?? null;
          if (chosenEp) setEpisodeId(chosenEp.episode_id);
        }
      })
      .catch((err) => setError(err instanceof Error ? err.message : "初始化时间轴失败"));
  }, [searchParams]);

  useEffect(() => {
    if (!episodeId) return;
    webAudioEngine.stop();
    setPlaying(false);
    setPlayheadMs(0);
    Promise.all([
      api.getTimeline(episodeId),
      api.listAnnotations(episodeId).catch(() => [] as ReviewAnnotation[]),
    ])
      .then(([tl, anns]) => {
        resetTimelineHistory(tl);
        setAnnotations(anns);
        setAddTrackId(tl.tracks[0]?.track_id ?? "trk-main");
      })
      .catch((err) => setError(err instanceof Error ? err.message : "加载时间轴失败"));
  }, [episodeId, resetTimelineHistory]);

  // Smoothly update Web Audio track mix during live playback
  useEffect(() => {
    if (timelinePresent && playing) {
      webAudioEngine.updateMix(timelinePresent);
    }
  }, [timelinePresent, playing]);

  // Live VU meter polling while playing
  useEffect(() => {
    if (!playing) {
      setMeter({ peak: 0, rmsDb: -60 });
      return;
    }
    let raf = 0;
    const poll = () => {
      setMeter(webAudioEngine.getLiveMeter());
      raf = requestAnimationFrame(poll);
    };
    raf = requestAnimationFrame(poll);
    return () => cancelAnimationFrame(raf);
  }, [playing]);

  // Stop audio on unmount
  useEffect(() => {
    return () => {
      webAudioEngine.stop();
    };
  }, []);

  const assetNames = useMemo(() => {
    const map: Record<string, string> = {};
    for (const m of mediaAssets) {
      map[m.media_asset_id] = m.name;
    }
    return map;
  }, [mediaAssets]);

  // Keep <video> frame synced with Web Audio playhead
  const syncVideo = useCallback((ms: number, shouldPlay?: boolean) => {
    const vid = videoRef.current;
    if (!vid) return;
    const targetS = ms / 1000;
    if (Math.abs(vid.currentTime - targetS) > 0.08) {
      vid.currentTime = targetS;
    }
    if (shouldPlay === true && vid.paused) {
      void vid.play().catch(() => undefined);
    } else if (shouldPlay === false && !vid.paused) {
      vid.pause();
    }
  }, []);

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
      );
    } catch (err) {
      setPlaying(false);
      setError(err instanceof Error ? err.message : "Web Audio 播放失败");
    }
  }, [timelinePresent, playing, syncVideo]);

  const deleteSelectedClip = useCallback(() => {
    if (!timelinePresent || !selectedClipId || !selectedTrackId) return;
    const nextTracks = timelinePresent.tracks.map((track) => {
      if (track.track_id !== selectedTrackId) return track;
      const remaining = track.clips.filter((c) => c.clip_id !== selectedClipId);
      if (timelinePresent.is_magnetic && track.track_type === "dialogue_main") {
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
  }, [timelinePresent, selectedClipId, selectedTrackId, setTimeline, setSelectedClip]);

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
    };
    const right: AudioClip = {
      ...clip,
      clip_id: `clip-${Date.now().toString(36)}`,
      start_ms: Math.round(playheadMs),
      duration_ms: rightDur,
      source_offset_ms: clip.source_offset_ms + leftDur,
      fade_in_ms: Math.min(Math.max(8, clip.fade_in_ms), Math.floor(rightDur / 2)),
      fade_out_ms: Math.min(clip.fade_out_ms, Math.floor(rightDur / 2)),
      volume_envelope: clip.volume_envelope
        .filter((p) => p.offset_ms >= leftDur)
        .map((p) => ({ ...p, offset_ms: p.offset_ms - leftDur })),
    };
    setTimeline(
      {
        ...timelinePresent,
        tracks: timelinePresent.tracks.map((t) =>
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
    setSelectedClip(track.track_id, right.clip_id);
  }, [timelinePresent, selectedClipId, selectedTrackId, playheadMs, setTimeline, setSelectedClip]);

  // Single-key shortcuts: Space / V / B / Delete / J / K / L / M + Undo/Redo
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

      if (e.code === "Space") {
        e.preventDefault();
        void togglePlay();
      } else if (e.key.toLowerCase() === "v") {
        setTool("select");
      } else if (e.key.toLowerCase() === "b") {
        setTool("blade");
        splitAtPlayhead();
      } else if (e.key === "Delete" || e.key === "Backspace") {
        e.preventDefault();
        deleteSelectedClip();
      } else if (e.key.toLowerCase() === "j") {
        const next = Math.max(0, playheadRef.current - 1000);
        setPlayheadMs(next);
        syncVideo(next);
      } else if (e.key.toLowerCase() === "k") {
        webAudioEngine.stop();
        setPlaying(false);
        syncVideo(playheadRef.current, false);
      } else if (e.key.toLowerCase() === "l") {
        if (!playing) void togglePlay();
        else {
          const next = playheadRef.current + 1000;
          setPlayheadMs(next);
          syncVideo(next);
        }
      } else if (e.key.toLowerCase() === "m" && timelinePresent) {
        setTimeline({ ...timelinePresent, is_magnetic: !timelinePresent.is_magnetic }, true);
        flash(`磁吸波纹编辑：${!timelinePresent.is_magnetic ? "开启" : "关闭"}`);
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [
    togglePlay,
    undoTimeline,
    redoTimeline,
    splitAtPlayhead,
    deleteSelectedClip,
    playing,
    timelinePresent,
    setTimeline,
    syncVideo,
  ]);

  const selectedClip =
    timelinePresent?.tracks
      .find((t) => t.track_id === selectedTrackId)
      ?.clips.find((c) => c.clip_id === selectedClipId) ?? null;

  const patchSelectedClip = (patch: Partial<AudioClip>, pushHistory = false) => {
    if (!timelinePresent || !selectedTrackId || !selectedClipId) return;
    setTimeline(
      {
        ...timelinePresent,
        tracks: timelinePresent.tracks.map((t) =>
          t.track_id === selectedTrackId
            ? {
                ...t,
                clips: t.clips.map((c) =>
                  c.clip_id === selectedClipId ? { ...c, ...patch } : c,
                ),
              }
            : t,
        ),
      },
      pushHistory,
    );
  };

  const handleUpdateClipChain = (nextChain: EffectChainNode[]) => {
    patchSelectedClip({ effect_chain: nextChain }, true);
  };

  const handleAddClip = () => {
    if (!timelinePresent || !addAssetId) return;
    const asset = mediaAssets.find((m) => m.media_asset_id === addAssetId);
    if (!asset) return;
    const targetTrack = timelinePresent.tracks.find((t) => t.track_id === addTrackId);
    const tailMs = targetTrack
      ? Math.max(0, ...targetTrack.clips.map((c) => c.start_ms + c.duration_ms))
      : 0;
    const clip: AudioClip = {
      clip_id: `clip-${Date.now().toString(36)}`,
      media_asset_id: asset.media_asset_id,
      linked_line_id: null,
      start_ms: tailMs > 0 ? tailMs + 100 : Math.round(playheadMs),
      duration_ms: Math.max(500, asset.duration_ms),
      source_offset_ms: 0,
      gain_db: 0,
      fade_in_ms: 10,
      fade_out_ms: 10,
      volume_envelope: [],
      effect_chain: [],
    };
    setTimeline(
      {
        ...timelinePresent,
        tracks: timelinePresent.tracks.map((t) =>
          t.track_id === addTrackId ? { ...t, clips: [...t.clips, clip] } : t,
        ),
      },
      true,
    );
    setSelectedClip(addTrackId, clip.clip_id);
  };

  const handleVideoUpload = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (!file || !timelinePresent) return;
    setBusy(true);
    setError(null);
    try {
      const form = new FormData();
      form.append("file", file);
      form.append("project_id", projectId);
      const vidAsset = await api.uploadVideoFile(form);
      setTimeline({ ...timelinePresent, video_asset_id: vidAsset.media_asset_id }, true);
      flash(`已绑定视频参考轨：${file.name}`);
    } catch (err) {
      setError(err instanceof Error ? err.message : "上传视频失败");
    } finally {
      setBusy(false);
      e.target.value = "";
    }
  };

  const handleSave = async () => {
    if (!episodeId || !timelinePresent) return;
    setBusy(true);
    setError(null);
    try {
      const saved = await api.saveTimeline(episodeId, timelinePresent);
      setTimeline(saved, false);
      flash("时间轴工程已保存");
    } catch (err) {
      setError(err instanceof Error ? err.message : "保存失败");
    } finally {
      setBusy(false);
    }
  };

  const handleRender = async () => {
    if (!timelinePresent) return;
    setBusy(true);
    setError(null);
    try {
      await api.saveTimeline(episodeId, timelinePresent);
      const res = await api.renderTimeline({
        timeline: timelinePresent,
        project_id: projectId || null,
        output_name: `${episodeId}_master`,
      });
      setRenderResult(res);
      flash(`广播成片渲染完成：${res.report.integrated_lufs} LUFS`);
    } catch (err) {
      setError(err instanceof Error ? err.message : "渲染成片失败");
    } finally {
      setBusy(false);
    }
  };

  const handleExportDaw = async () => {
    if (!timelinePresent) return;
    setBusy(true);
    setError(null);
    try {
      await api.saveTimeline(episodeId, timelinePresent);
      const res = await api.exportDaw({
        timeline: timelinePresent,
        project_title: episodeId,
        project_id: projectId || null,
        formats: ["rpp", "sesx"],
      });
      setDawResult(res);
      flash("已打包 REAPER (.rpp) + Audition (.sesx) 无损分轨工程");
    } catch (err) {
      setError(err instanceof Error ? err.message : "导出 DAW 工程失败");
    } finally {
      setBusy(false);
    }
  };

  const currentProject = projects.find((p) => p.project_id === projectId) ?? null;
  const meterSegments = 12;
  const litSegments = Math.round(meter.peak * meterSegments);

  return (
    <div className="flex gap-4">
      <div className="min-w-0 flex-1 space-y-3">
        {/* Header & Episode picker */}
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div>
            <h1 className="text-xl font-semibold text-white">剪映式磁吸多轨时间轴</h1>
            <p className="text-xs text-slate-400">
              快捷键：<code className="text-slate-300">Space</code> 播放 ·{" "}
              <code className="text-slate-300">V</code> 选择 ·{" "}
              <code className="text-slate-300">B</code> 刀片切分 ·{" "}
              <code className="text-slate-300">Del</code> 波纹删 ·{" "}
              <code className="text-slate-300">J/K/L</code> 穿梭 ·{" "}
              <code className="text-slate-300">M</code> 磁吸 ·{" "}
              <code className="text-slate-300">Ctrl+滚轮</code> 缩放 · 双击音量线加包络点
            </p>
          </div>
          <div className="flex flex-wrap items-center gap-2">
            <select
              className="studio-input py-1.5 text-xs"
              value={projectId}
              onChange={(e) => {
                const p = projects.find((item) => item.project_id === e.target.value);
                setProjectId(e.target.value);
                setEpisodeId(p?.episodes[0]?.episode_id ?? "");
              }}
            >
              {projects.map((p) => (
                <option key={p.project_id} value={p.project_id}>
                  {p.title}
                </option>
              ))}
            </select>
            <select
              className="studio-input py-1.5 text-xs"
              value={episodeId}
              onChange={(e) => setEpisodeId(e.target.value)}
            >
              {(currentProject?.episodes ?? []).map((ep) => (
                <option key={ep.episode_id} value={ep.episode_id}>
                  EP{ep.episode_number} · {ep.title}
                </option>
              ))}
            </select>
          </div>
        </div>

        {/* Transport & Tool Strip + Live VU Meter */}
        {timelinePresent && (
          <div className="studio-card flex flex-wrap items-center gap-2 px-3 py-2 text-xs">
            <button type="button" onClick={() => void togglePlay()} className="studio-btn-primary py-1.5 text-xs">
              {playing ? <Pause className="h-3.5 w-3.5" /> : <Play className="h-3.5 w-3.5" />}
              {playing ? "暂停" : "播放"}
            </button>
            <span className="rounded bg-studio-bg px-2 py-1 font-mono text-studio-accent">
              {formatTimecode(playheadMs)}
            </span>

            {/* Live Stereo-style VU Meter */}
            <div
              className="flex items-center gap-1.5 rounded border border-studio-border bg-studio-bg px-2 py-1"
              title="主输出实时电平表 (含软限幅保护)"
            >
              <div className="flex items-center gap-0.5">
                {Array.from({ length: meterSegments }).map((_, idx) => {
                  const active = idx < litSegments;
                  const color =
                    idx >= 10
                      ? active
                        ? "bg-rose-500"
                        : "bg-rose-950/60"
                      : idx >= 8
                        ? active
                          ? "bg-amber-400"
                          : "bg-amber-950/60"
                        : active
                          ? "bg-emerald-400"
                          : "bg-emerald-950/60";
                  return <span key={idx} className={`h-3 w-1 rounded-sm transition-colors ${color}`} />;
                })}
              </div>
              <span className="w-11 text-right font-mono text-[10px] text-slate-300">
                {playing ? `${meter.rmsDb.toFixed(0)}dB` : "-∞dB"}
              </span>
            </div>

            <button
              type="button"
              onClick={() => setTool("select")}
              className={`studio-btn-secondary py-1 text-xs ${tool === "select" ? "border-studio-accent text-studio-accent" : ""}`}
            >
              <MousePointer2 className="h-3.5 w-3.5" /> V
            </button>
            <button
              type="button"
              onClick={() => setTool("blade")}
              className={`studio-btn-secondary py-1 text-xs ${tool === "blade" ? "border-studio-amber text-studio-amber" : ""}`}
            >
              <Scissors className="h-3.5 w-3.5" /> B
            </button>
            <button
              type="button"
              onClick={() =>
                setTimeline({ ...timelinePresent, is_magnetic: !timelinePresent.is_magnetic }, true)
              }
              className={`studio-btn-secondary py-1 text-xs ${timelinePresent.is_magnetic ? "border-emerald-500 text-emerald-300" : ""}`}
              title="视频对口型时可关闭磁吸"
            >
              <Magnet className="h-3.5 w-3.5" />
              {timelinePresent.is_magnetic ? "磁吸开" : "自由轨"}
            </button>
            <button type="button" disabled={timelinePast.length === 0} onClick={undoTimeline} className="studio-btn-secondary py-1" title="撤销 (Ctrl+Z)">
              <Undo2 className="h-3.5 w-3.5" />
            </button>
            <button type="button" disabled={timelineFuture.length === 0} onClick={redoTimeline} className="studio-btn-secondary py-1" title="重做 (Ctrl+Shift+Z)">
              <Redo2 className="h-3.5 w-3.5" />
            </button>
            <button type="button" disabled={!selectedClip} onClick={deleteSelectedClip} className="studio-btn-secondary py-1 text-rose-300" title="删除片段 (Del)">
              <Trash2 className="h-3.5 w-3.5" />
            </button>
            <label className="flex items-center gap-1 text-[11px] text-slate-400">
              缩放
              <input
                type="range"
                min={35}
                max={360}
                value={pxPerSec}
                onChange={(e) => setPxPerSec(Number(e.target.value))}
                className="w-20 accent-sky-400"
              />
            </label>
            <select
              className="studio-input ml-auto py-1 text-[11px]"
              value={timelinePresent.loudness_preset}
              onChange={(e) =>
                setTimeline(
                  { ...timelinePresent, loudness_preset: e.target.value as LoudnessPreset },
                  true,
                )
              }
            >
              <option value="broadcast_ebu">广电 -23 LUFS</option>
              <option value="broadcast_atsc">广电 -24 LUFS</option>
              <option value="podcast_drama">播客 -18 LUFS</option>
              <option value="web_streaming">网播 -14 LUFS</option>
            </select>
            <button type="button" disabled={busy} onClick={() => void handleSave()} className="studio-btn-secondary py-1 text-xs">
              <Save className="h-3.5 w-3.5" /> 保存
            </button>
          </div>
        )}

        {compiledBanner && (
          <div className="flex items-center justify-between rounded-lg border border-sky-500/40 bg-sky-500/10 px-3 py-1.5 text-xs text-sky-200">
            <span className="inline-flex items-center gap-1.5">
              <CheckCircle2 className="h-3.5 w-3.5 text-sky-300" />
              已从无限画布完整编译导入全部对白、配乐/音效、FX 链与导演便签（黄标位于时间标尺）。
            </span>
            <button
              type="button"
              onClick={() => setCompiledBanner(false)}
              className="text-[11px] text-sky-300 hover:text-white"
            >
              关闭
            </button>
          </div>
        )}
        {notice && (
          <div className="rounded-lg border border-emerald-500/40 bg-emerald-500/10 px-3 py-1.5 text-xs text-emerald-300">
            {notice}
          </div>
        )}
        {error && (
          <div className="rounded-lg border border-rose-500/40 bg-rose-500/10 px-3 py-1.5 text-xs text-rose-200">
            {error}
          </div>
        )}

        {/* Video Strip + Quick Add Clip Bar */}
        {timelinePresent && (
          <div className="studio-card flex flex-wrap items-center justify-between gap-3 px-3 py-2 text-xs">
            <div className="flex items-center gap-2 text-slate-300">
              <Film className="h-4 w-4 text-studio-accent" />
              <span>参考视频</span>
              <label className="studio-btn-secondary cursor-pointer py-1 text-[11px]">
                绑定 MP4/WebM
                <input type="file" accept="video/mp4,video/webm" className="hidden" onChange={(e) => void handleVideoUpload(e)} />
              </label>
              {timelinePresent.video_asset_id ? (
                <video
                  ref={videoRef}
                  src={getVideoStreamUrl(timelinePresent.video_asset_id)}
                  className="h-14 rounded border border-studio-border bg-black"
                  muted
                />
              ) : (
                <span className="text-[11px] text-slate-500">未绑定（关闭磁吸可毫秒级对口型）</span>
              )}
            </div>

            <div className="flex flex-wrap items-center gap-1.5">
              <select
                className="studio-input py-1 text-[11px]"
                value={addTrackId}
                onChange={(e) => setAddTrackId(e.target.value)}
              >
                {timelinePresent.tracks.map((t) => (
                  <option key={t.track_id} value={t.track_id}>
                    {t.name}
                  </option>
                ))}
              </select>
              <select
                className="studio-input max-w-44 py-1 text-[11px]"
                value={addAssetId}
                onChange={(e) => setAddAssetId(e.target.value)}
              >
                {mediaAssets.map((m) => (
                  <option key={m.media_asset_id} value={m.media_asset_id}>
                    [{m.kind}] {m.name}
                  </option>
                ))}
              </select>
              <button type="button" onClick={handleAddClip} className="studio-btn-secondary py-1 text-[11px]">
                <Plus className="h-3 w-3" /> 快速入轨
              </button>
            </div>
          </div>
        )}

        {/* Selected Clip Inspector Strip (fixed height so Canvas never jumps on select) */}
        {timelinePresent && (
          <div className="studio-card flex min-h-[42px] flex-wrap items-center gap-3 px-3 py-2 text-[11px]">
            {selectedClip ? (
              <>
                <span className="font-mono font-medium text-sky-300">
                  {selectedClip.linked_line_id ?? selectedClip.clip_id}
                </span>
                <label className="flex items-center gap-1.5 text-slate-300">
                  <span>增益</span>
                  <input
                    type="range"
                    min={-24}
                    max={12}
                    step={0.5}
                    value={selectedClip.gain_db}
                    onPointerDown={() => {
                      beforeInspectorGainRef.current = timelinePresent;
                    }}
                    onChange={(e) => patchSelectedClip({ gain_db: Number(e.target.value) }, false)}
                    onPointerUp={() => {
                      if (beforeInspectorGainRef.current) {
                        pushTimelineHistory(beforeInspectorGainRef.current);
                        beforeInspectorGainRef.current = null;
                      }
                    }}
                    className="w-24 accent-yellow-400"
                  />
                  <span className="w-12 font-mono text-yellow-300">
                    {selectedClip.gain_db >= 0 ? "+" : ""}
                    {selectedClip.gain_db.toFixed(1)}dB
                  </span>
                </label>
                <label className="flex items-center gap-1.5 text-slate-300">
                  <span>淡入</span>
                  <input
                    type="number"
                    min={0}
                    max={Math.floor(selectedClip.duration_ms / 2)}
                    step={10}
                    value={selectedClip.fade_in_ms}
                    onChange={(e) =>
                      patchSelectedClip(
                        { fade_in_ms: Math.max(0, Math.min(Math.floor(selectedClip.duration_ms / 2), Number(e.target.value) || 0)) },
                        true,
                      )
                    }
                    className="studio-input w-16 py-0.5 font-mono text-[11px]"
                  />
                  <span className="text-slate-500">ms</span>
                </label>
                <label className="flex items-center gap-1.5 text-slate-300">
                  <span>淡出</span>
                  <input
                    type="number"
                    min={0}
                    max={Math.floor(selectedClip.duration_ms / 2)}
                    step={10}
                    value={selectedClip.fade_out_ms}
                    onChange={(e) =>
                      patchSelectedClip(
                        { fade_out_ms: Math.max(0, Math.min(Math.floor(selectedClip.duration_ms / 2), Number(e.target.value) || 0)) },
                        true,
                      )
                    }
                    className="studio-input w-16 py-0.5 font-mono text-[11px]"
                  />
                  <span className="text-slate-500">ms</span>
                </label>
                {selectedClip.volume_envelope.length > 0 && (
                  <button
                    type="button"
                    onClick={() => patchSelectedClip({ volume_envelope: [] }, true)}
                    className="inline-flex items-center gap-1 rounded border border-studio-border bg-studio-bg px-2 py-0.5 text-slate-300 hover:border-yellow-400 hover:text-yellow-200"
                  >
                    <RotateCcw className="h-3 w-3" /> 重置包络 ({selectedClip.volume_envelope.length})
                  </button>
                )}
                <div className="ml-auto flex items-center gap-1.5">
                  <button type="button" onClick={splitAtPlayhead} className="studio-btn-secondary py-0.5 text-[11px]">
                    <Scissors className="h-3 w-3" /> 在播放头切分
                  </button>
                  <button type="button" onClick={deleteSelectedClip} className="studio-btn-secondary py-0.5 text-[11px] text-rose-300">
                    <Trash2 className="h-3 w-3" /> 删除
                  </button>
                </div>
              </>
            ) : (
              <span className="text-slate-500">
                提示：点击任意音频片段可精调增益、淡入淡出与效果链；也可直接拖拽黄色音量线与左右白色淡变圆点实时预览波形。
              </span>
            )}
          </div>
        )}

        {/* Native HTML5 Canvas Multitrack Timeline with Sticky Track Headers */}
        {timelinePresent && (
          <TimelineCanvas
            timeline={timelinePresent}
            playheadMs={playheadMs}
            pxPerSec={pxPerSec}
            tool={tool}
            selectedClipId={selectedClipId}
            assetNames={assetNames}
            annotations={annotations}
            onSeek={(ms) => {
              setPlayheadMs(ms);
              syncVideo(ms);
            }}
            onSelectClip={setSelectedClip}
            onUpdateTimeline={setTimeline}
            onCommitHistory={pushTimelineHistory}
            onChangePxPerSec={setPxPerSec}
          />
        )}

        {/* Broadcast Render & DAW Export Escape Hatch */}
        {timelinePresent && (
          <div className="studio-card flex flex-wrap items-center justify-between gap-3 p-4">
            <div className="flex flex-wrap items-center gap-2">
              <button type="button" disabled={busy} onClick={() => void handleRender()} className="studio-btn-primary text-xs">
                <Sparkles className="h-3.5 w-3.5" /> 渲染广播成片
              </button>
              <button type="button" disabled={busy} onClick={() => void handleExportDaw()} className="studio-btn-secondary text-xs">
                <Download className="h-3.5 w-3.5 text-studio-amber" /> 导出 DAW 工程 (.rpp / .sesx)
              </button>
            </div>

            <div className="flex flex-wrap items-center gap-3 text-xs">
              {renderResult && (
                <div className="flex items-center gap-2 rounded bg-emerald-500/10 px-2.5 py-1 text-emerald-300">
                  <Volume2 className="h-3.5 w-3.5" />
                  <span>
                    成片：{renderResult.report.integrated_lufs} LUFS /{" "}
                    {renderResult.report.true_peak_dbtp} dBTP (48k/24bit)
                  </span>
                </div>
              )}
              {dawResult && (
                <div className="flex items-center gap-2">
                  <a
                    href={dawResult.zip_download_path}
                    className="rounded bg-amber-500/20 px-2.5 py-1 text-amber-200 hover:bg-amber-500/35"
                  >
                    下载 ZIP 包
                  </a>
                  {dawResult.rpp_download_path && (
                    <a href={dawResult.rpp_download_path} className="text-studio-accent hover:underline">
                      .rpp
                    </a>
                  )}
                  {dawResult.sesx_download_path && (
                    <a href={dawResult.sesx_download_path} className="text-studio-accent hover:underline">
                      .sesx
                    </a>
                  )}
                </div>
              )}
            </div>
          </div>
        )}
      </div>

      {/* Right Dock: Dual-Layer FX Rack */}
      <FxRackPanel
        selectedClip={selectedClip}
        projectId={projectId || null}
        onUpdateClipChain={handleUpdateClipChain}
      />
    </div>
  );
}
