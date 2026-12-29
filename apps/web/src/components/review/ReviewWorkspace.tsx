"use client";

import type {
  Project,
  ReviewAnnotation,
  ReviewStage,
  TimelineJSON,
} from "@voxstudio/contracts";
import {
  AlertTriangle,
  BarChart3,
  Bot,
  CheckCircle2,
  ClipboardCheck,
  Music,
  Pause,
  Play,
  Plus,
  RotateCcw,
  ShieldCheck,
  Trash2,
} from "lucide-react";
import Link from "next/link";
import { useSearchParams } from "next/navigation";
import { useCallback, useEffect, useRef, useState } from "react";

import { EpisodeWorkflowBar } from "@/components/layout/EpisodeWorkflowBar";
import {
  api,
  getVideoStreamUrl,
  type AsyncJobDTO,
  type BroadcastQAReport,
  type EditingAdviceReport,
  type MeteringResponse,
  type MusicRecommendReport,
} from "@/lib/api";
import { webAudioEngine } from "@/lib/audio-engine/WebAudioEngine";
import {
  readStoredActiveSelection,
  resolveActiveProjectAndEpisode,
  useVoxStore,
} from "@/lib/store";

const STAGES: Array<{ key: ReviewStage; label: string }> = [
  { key: "draft", label: "草稿" },
  { key: "review_1", label: "一审" },
  { key: "review_2", label: "二审" },
  { key: "review_3", label: "三审" },
  { key: "final", label: "定稿" },
];

export function ReviewWorkspace() {
  const searchParams = useSearchParams();
  const [tab, setTab] = useState<"review" | "agents" | "metering">("review");
  const [projects, setProjects] = useState<Project[]>([]);
  const [projectId, setProjectId] = useState("");
  const [episodeId, setEpisodeId] = useState("");
  const [timeline, setTimeline] = useState<TimelineJSON | null>(null);
  const [annotations, setAnnotations] = useState<ReviewAnnotation[]>([]);
  const [metering, setMetering] = useState<MeteringResponse | null>(null);

  const [qaReport, setQaReport] = useState<BroadcastQAReport | null>(null);
  const [qaJob, setQaJob] = useState<AsyncJobDTO | null>(null);
  const [checkRawMix, setCheckRawMix] = useState(false);
  const [editingReport, setEditingReport] = useState<EditingAdviceReport | null>(null);
  const [musicReport, setMusicReport] = useState<MusicRecommendReport | null>(null);

  const [playheadMs, setPlayheadMs] = useState(0);
  const [playing, setPlaying] = useState(false);
  const [listenMode, setListenMode] = useState<"master" | "timeline">("timeline");
  const [playbackRate, setPlaybackRate] = useState(1.0);
  const [comment, setComment] = useState("");
  const [reviewerName, setReviewerName] = useState("审片员");
  const [busy, setBusy] = useState(false);
  const [confirmDraftReset, setConfirmDraftReset] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const videoRef = useRef<HTMLVideoElement | null>(null);
  const masterAudioRef = useRef<HTMLAudioElement | null>(null);

  const stageLabelOf = (stage: string) => STAGES.find((s) => s.key === stage)?.label ?? stage;

  const flash = (msg: string) => {
    setNotice(msg);
    window.setTimeout(() => setNotice(null), 3500);
  };

  const loadProjects = useCallback(async (focusProj?: string, focusEp?: string) => {
    const list = await api.listProjects();
    setProjects(list);
    const stored = readStoredActiveSelection();
    const {
      activeProjectId: memProj,
      activeEpisodeId: memEp,
      setActiveSelection,
    } = useVoxStore.getState();
    const resolved = resolveActiveProjectAndEpisode(
      list,
      focusProj ?? null,
      focusEp ?? null,
      memProj ?? stored.projectId,
      memEp ?? stored.episodeId,
    );
    if (resolved.projectId) {
      setProjectId(resolved.projectId);
      setEpisodeId(resolved.episodeId);
      setActiveSelection(resolved.projectId, resolved.episodeId || null);
    }
  }, []);

  useEffect(() => {
    loadProjects(
      searchParams.get("projectId") ?? undefined,
      searchParams.get("episodeId") ?? undefined,
    ).catch((err) => setError(err instanceof Error ? err.message : "加载项目失败"));
  }, [searchParams, loadProjects]);

  const reloadEpisode = useCallback(async () => {
    if (!episodeId) return;
    try {
      const [tl, anns] = await Promise.all([
        api.getTimeline(episodeId),
        api.listAnnotations(episodeId),
      ]);
      setTimeline(tl);
      setAnnotations(anns);
    } catch (err) {
      setError(err instanceof Error ? err.message : "加载审片数据失败");
    }
  }, [episodeId]);

  const reloadMetering = useCallback(async () => {
    try {
      setMetering(await api.getPluginMetering(projectId || undefined));
    } catch (err) {
      setError(err instanceof Error ? err.message : "加载计量数据失败");
    }
  }, [projectId]);

  useEffect(() => {
    webAudioEngine.stop();
    webAudioEngine.clearCache();
    setPlaying(false);
    setPlayheadMs(0);
    void reloadEpisode();
  }, [reloadEpisode]);

  useEffect(() => {
    if (videoRef.current) videoRef.current.playbackRate = playbackRate;
  }, [playbackRate]);

  useEffect(() => {
    return () => {
      webAudioEngine.stop();
    };
  }, []);

  useEffect(() => {
    if (tab === "metering") void reloadMetering();
  }, [tab, reloadMetering]);

  const currentProject = projects.find((p) => p.project_id === projectId) ?? null;
  const currentEpisode = currentProject?.episodes.find((e) => e.episode_id === episodeId) ?? null;
  const latestMasterAssetId = currentEpisode?.latest_master_asset_id ?? null;

  useEffect(() => {
    setListenMode(latestMasterAssetId ? "master" : "timeline");
  }, [latestMasterAssetId]);

  const totalDurationMs = Math.max(
    10000,
    currentEpisode?.duration_ms ?? 0,
    ...(timeline?.tracks.flatMap((t) => t.clips.map((c) => c.start_ms + c.duration_ms)) ?? [10000]),
  );

  const togglePlay = async () => {
    if (listenMode === "master" && latestMasterAssetId && masterAudioRef.current) {
      if (playing) {
        masterAudioRef.current.pause();
        setPlaying(false);
      } else {
        webAudioEngine.stop();
        masterAudioRef.current.playbackRate = playbackRate;
        masterAudioRef.current.currentTime = playheadMs / 1000;
        await masterAudioRef.current.play().catch((err) => {
          setError(err instanceof Error ? err.message : "成片母带播放失败");
          setPlaying(false);
        });
        setPlaying(true);
      }
      return;
    }
    if (!timeline) return;
    if (playing) {
      webAudioEngine.stop();
      setPlaying(false);
      videoRef.current?.pause();
      return;
    }
    setPlaying(true);
    if (videoRef.current) {
      videoRef.current.playbackRate = playbackRate;
      videoRef.current.currentTime = playheadMs / 1000;
      void videoRef.current.play().catch(() => undefined);
    }
    try {
      await webAudioEngine.play(
        timeline,
        playheadMs,
        (ms) => {
          setPlayheadMs(ms);
          if (videoRef.current && Math.abs(videoRef.current.currentTime - ms / 1000) > 0.1) {
            videoRef.current.currentTime = ms / 1000;
          }
        },
        () => {
          setPlaying(false);
          videoRef.current?.pause();
        },
        { playbackRate },
      );
    } catch (err) {
      setPlaying(false);
      setError(err instanceof Error ? err.message : "播放失败");
    }
  };

  const handlePlaybackRateChange = (nextRate: number) => {
    setPlaybackRate(nextRate);
    if (videoRef.current) videoRef.current.playbackRate = nextRate;
    if (playing && timeline) {
      void webAudioEngine
        .play(
          timeline,
          playheadMs,
          (ms) => {
            setPlayheadMs(ms);
            if (videoRef.current && Math.abs(videoRef.current.currentTime - ms / 1000) > 0.1) {
              videoRef.current.currentTime = ms / 1000;
            }
          },
          () => {
            setPlaying(false);
            videoRef.current?.pause();
          },
          { playbackRate: nextRate },
        )
        .catch((err) => {
          setPlaying(false);
          setError(err instanceof Error ? err.message : "倍速播放失败");
        });
    }
  };

  const handleAddAnnotation = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!episodeId || !comment.trim()) return;
    setError(null);
    try {
      await api.createAnnotation(episodeId, {
        reviewer_name: reviewerName.trim() || "审片员",
        stage: currentEpisode?.review_stage ?? "review_1",
        timestamp_ms: Math.round(playheadMs),
        comment: comment.trim(),
      });
      setComment("");
      flash("已添加时间轴打点批注（已自动关联台词与片段）");
      await reloadEpisode();
    } catch (err) {
      setError(err instanceof Error ? err.message : "添加批注失败");
    }
  };

  const handleToggleStatus = async (ann: ReviewAnnotation) => {
    if (!episodeId) return;
    const next = ann.status === "open" ? "resolved" : "open";
    await api.updateAnnotation(episodeId, ann.annotation_id, { status: next });
    await reloadEpisode();
  };

  const handleAdvanceStage = async (target?: ReviewStage) => {
    if (!episodeId) return;
    setError(null);
    try {
      const res = await api.advanceReviewStage(episodeId, {
        target_stage: target,
        require_all_resolved: target !== "draft",
      });
      flash(`审核状态已流转至：「${stageLabelOf(res.review_stage)}」`);
      setConfirmDraftReset(false);
      await loadProjects(projectId, episodeId);
    } catch (err) {
      setError(err instanceof Error ? err.message : "阶段流转受阻");
    }
  };

  const runQa = async () => {
    if (!episodeId) return;
    setBusy(true);
    setError(null);
    setQaJob(null);
    try {
      const job = await api.submitBroadcastQaJob(episodeId, true, checkRawMix);
      setQaJob(job);
      const done = await api.waitForJob(job.job_id, (updated) => setQaJob(updated));
      setQaReport(done.result as unknown as BroadcastQAReport);
      flash(
        checkRawMix
          ? "已完成原始混音未拉平响度与 ASR 质检"
          : "已完成全剧广播质检（优先检测最新成片母带响度）",
      );
    } catch (err) {
      setError(err instanceof Error ? err.message : "质检 Agent 执行失败");
    } finally {
      setBusy(false);
    }
  };

  const runEditing = async (apply: boolean) => {
    if (!episodeId) return;
    setBusy(true);
    setError(null);
    try {
      setEditingReport(await api.runEditingAdviceAgent(episodeId, apply));
      if (apply) await reloadEpisode();
      flash(apply ? "已应用停顿优化建议" : "已生成剪辑节奏指导建议");
    } catch (err) {
      setError(err instanceof Error ? err.message : "剪辑指导 Agent 失败");
    } finally {
      setBusy(false);
    }
  };

  const runMusic = async () => {
    if (!episodeId) return;
    setBusy(true);
    setError(null);
    try {
      setMusicReport(await api.runMusicRecommendAgent(episodeId));
      flash("已生成场景配乐与音效语义推荐");
    } catch (err) {
      setError(err instanceof Error ? err.message : "配乐推荐 Agent 失败");
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="flex h-full min-h-0 flex-col overflow-hidden bg-[#0e0f12] text-zinc-100">
      <EpisodeWorkflowBar
        activeStep="review"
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
      />
      <div className="daw-scroll min-h-0 flex-1 space-y-5 overflow-y-auto px-6 py-5">
      {/* Header */}
      <div>
        <h1 className="text-xl font-semibold text-white">审片与导出</h1>
        <p className="text-xs text-slate-400">
          时间轴打点审校 · 广播响度与节奏体检 · 外部服务用量统计
        </p>
      </div>

      {/* 5-Stage Broadcast Stepper */}
      {currentEpisode && (
        <div className="studio-card flex flex-wrap items-center justify-between gap-3 p-4">
          <div className="flex flex-wrap items-center gap-2">
            {STAGES.map((st, idx) => {
              const active = currentEpisode.review_stage === st.key;
              return (
                <div key={st.key} className="flex items-center gap-2">
                  <span
                    className={`rounded-full px-3 py-1 text-xs font-medium ${
                      active
                        ? "bg-studio-accent text-slate-950"
                        : "bg-studio-bg text-slate-400 ring-1 ring-studio-border"
                    }`}
                  >
                    {idx + 1}. {st.label}
                  </span>
                  {idx < STAGES.length - 1 && <span className="text-slate-600">→</span>}
                </div>
              );
            })}
          </div>
          <div className="flex items-center gap-2">
            <button
              type="button"
              disabled={currentEpisode.review_stage === "draft"}
              onClick={() => setConfirmDraftReset(true)}
              className="studio-btn-secondary py-1 text-xs disabled:opacity-40"
            >
              <RotateCcw className="h-3.5 w-3.5" /> 退回草稿
            </button>
            <button
              type="button"
              disabled={currentEpisode.review_stage === "final"}
              onClick={() => void handleAdvanceStage()}
              className="studio-btn-primary py-1 text-xs"
            >
              <CheckCircle2 className="h-3.5 w-3.5" /> 推进下一审核阶段
            </button>
          </div>
        </div>
      )}

      {notice && (
        <div className="rounded-lg border border-emerald-500/40 bg-emerald-500/10 px-4 py-2 text-xs text-emerald-300">
          {notice}
        </div>
      )}
      {error && (
        <div className="rounded-lg border border-rose-500/40 bg-rose-500/10 px-4 py-2 text-sm text-rose-200">
          {error}
        </div>
      )}

      {/* Tabs */}
      <div className="flex flex-wrap gap-2 border-b border-studio-border pb-3">
        <button
          type="button"
          onClick={() => setTab("review")}
          className={`inline-flex items-center gap-1.5 rounded-lg px-4 py-2 text-sm font-medium ${
            tab === "review" ? "bg-studio-accent text-slate-950" : "bg-studio-panel text-slate-300"
          }`}
        >
          <ClipboardCheck className="h-4 w-4" /> 打点审片 ({annotations.length})
        </button>
        <button
          type="button"
          onClick={() => setTab("agents")}
          className={`inline-flex items-center gap-1.5 rounded-lg px-4 py-2 text-sm font-medium ${
            tab === "agents" ? "bg-studio-accent text-slate-950" : "bg-studio-panel text-slate-300"
          }`}
        >
          <Bot className="h-4 w-4" /> AI 质检与节奏建议
        </button>
        <button
          type="button"
          onClick={() => setTab("metering")}
          className={`inline-flex items-center gap-1.5 rounded-lg px-4 py-2 text-sm font-medium ${
            tab === "metering" ? "bg-studio-accent text-slate-950" : "bg-studio-panel text-slate-300"
          }`}
        >
          <BarChart3 className="h-4 w-4" /> 用量统计
        </button>
      </div>

      {/* Tab 1: Review Annotations */}
      {tab === "review" && (
        <div className="space-y-4">
          <div className="studio-card space-y-3 p-4">
            <div className="flex flex-wrap items-center gap-3">
              <div className="inline-flex rounded-lg border border-studio-border bg-studio-bg p-0.5 text-[11px]">
                <button
                  type="button"
                  disabled={!latestMasterAssetId}
                  onClick={() => {
                    webAudioEngine.stop();
                    masterAudioRef.current?.pause();
                    setPlaying(false);
                    setListenMode("master");
                  }}
                  className={`rounded-md px-2.5 py-1 transition disabled:opacity-35 ${
                    listenMode === "master"
                      ? "bg-emerald-500/20 font-medium text-emerald-200"
                      : "text-slate-400 hover:text-white"
                  }`}
                >
                  成片母带审听
                </button>
                <button
                  type="button"
                  onClick={() => {
                    webAudioEngine.stop();
                    masterAudioRef.current?.pause();
                    setPlaying(false);
                    setListenMode("timeline");
                  }}
                  className={`rounded-md px-2.5 py-1 transition ${
                    listenMode === "timeline"
                      ? "bg-sky-500/20 font-medium text-sky-200"
                      : "text-slate-400 hover:text-white"
                  }`}
                >
                  时间轴实时预听
                </button>
              </div>
              {latestMasterAssetId && (
                <audio
                  ref={masterAudioRef}
                  src={`/api/v1/media/${encodeURIComponent(latestMasterAssetId)}/stream/preview`}
                  className="hidden"
                  onTimeUpdate={(e) => setPlayheadMs(Math.round(e.currentTarget.currentTime * 1000))}
                  onEnded={() => setPlaying(false)}
                />
              )}
              <button type="button" onClick={() => void togglePlay()} className="studio-btn-primary py-1.5 text-xs">
                {playing ? <Pause className="h-3.5 w-3.5" /> : <Play className="h-3.5 w-3.5" />}
                {playing ? "暂停" : listenMode === "master" ? "播放成片母带" : "播放时间轴预听"}
              </button>
              <span className="font-mono text-xs text-studio-accent">
                {(playheadMs / 1000).toFixed(2)}s / {(totalDurationMs / 1000).toFixed(2)}s
              </span>
              <select
                aria-label="审听倍速"
                className="studio-input py-1 font-mono text-xs"
                value={playbackRate}
                onChange={(e) => handlePlaybackRateChange(Number(e.target.value))}
              >
                <option value={1}>1.0x</option>
                <option value={1.25}>1.25x</option>
                <option value={1.5}>1.5x</option>
                <option value={2}>2.0x</option>
              </select>
              {timeline?.video_asset_id && (
                <video
                  ref={videoRef}
                  src={getVideoStreamUrl(timeline.video_asset_id)}
                  className="ml-auto h-16 rounded border border-studio-border bg-black"
                  muted
                />
              )}
            </div>

            {/* Scrubber with marker pins */}
            <div className="relative pt-4">
              <input
                type="range"
                min={0}
                max={totalDurationMs}
                value={playheadMs}
                onChange={(e) => {
                  const ms = Number(e.target.value);
                  setPlayheadMs(ms);
                  if (videoRef.current) videoRef.current.currentTime = ms / 1000;
                }}
                className="w-full accent-sky-400"
              />
              {annotations.map((ann) => {
                const pct = Math.min(100, Math.max(0, (ann.timestamp_ms / totalDurationMs) * 100));
                return (
                  <button
                    key={ann.annotation_id}
                    type="button"
                    style={{ left: `${pct}%` }}
                    onClick={() => setPlayheadMs(ann.timestamp_ms)}
                    title={`${(ann.timestamp_ms / 1000).toFixed(2)}s: ${ann.comment}`}
                    className={`absolute top-0 h-3 w-3 -translate-x-1/2 rounded-full ring-2 ring-studio-bg ${
                      ann.status === "open" ? "bg-amber-400" : "bg-emerald-400"
                    }`}
                  />
                );
              })}
            </div>

            <form onSubmit={handleAddAnnotation} className="grid gap-2 sm:grid-cols-12">
              <input
                className="studio-input sm:col-span-2"
                placeholder="审片员"
                value={reviewerName}
                onChange={(e) => setReviewerName(e.target.value)}
              />
              <input
                className="studio-input sm:col-span-8"
                placeholder={`在 ${(playheadMs / 1000).toFixed(2)}s 处添加批注意见...`}
                value={comment}
                onChange={(e) => setComment(e.target.value)}
                required
              />
              <button type="submit" className="studio-btn-primary sm:col-span-2">
                <Plus className="h-4 w-4" /> 打点批注
              </button>
            </form>
          </div>

          <div className="space-y-2">
            {annotations.map((ann) => (
              <div
                key={ann.annotation_id}
                className="studio-card flex flex-wrap items-center justify-between gap-3 p-3.5 text-xs"
              >
                <div className="space-y-1">
                  <div className="flex flex-wrap items-center gap-2">
                    <button
                      type="button"
                      onClick={() => setPlayheadMs(ann.timestamp_ms)}
                      className="rounded bg-studio-bg px-2 py-0.5 font-mono text-studio-accent hover:underline"
                    >
                      {(ann.timestamp_ms / 1000).toFixed(2)}s
                    </button>
                    <span className="rounded bg-studio-surface px-1.5 py-0.5 text-slate-300">
                      {stageLabelOf(ann.stage)}
                    </span>
                    <span className="text-slate-400">{ann.reviewer_name ?? ann.reviewer_id}</span>
                    {ann.linked_line_id && (
                      <Link
                        href={`/script?projectId=${encodeURIComponent(projectId)}&episodeId=${encodeURIComponent(episodeId)}`}
                        className="text-sky-300 hover:underline"
                      >
                        定位剧本 ({ann.linked_line_id})
                      </Link>
                    )}
                    {ann.linked_clip_id && (
                      <Link
                        href={`/timeline?projectId=${encodeURIComponent(projectId)}&episodeId=${encodeURIComponent(episodeId)}`}
                        className="text-amber-300 hover:underline"
                      >
                        定位轨道 ({ann.linked_clip_id})
                      </Link>
                    )}
                  </div>
                  <p className="text-sm text-slate-100">{ann.comment}</p>
                </div>
                <div className="flex items-center gap-2">
                  <button
                    type="button"
                    onClick={() => void handleToggleStatus(ann)}
                    className={`rounded-full px-3 py-1 font-medium ${
                      ann.status === "open"
                        ? "bg-amber-500/20 text-amber-200 hover:bg-amber-500/35"
                        : "bg-emerald-500/20 text-emerald-200 hover:bg-emerald-500/35"
                    }`}
                  >
                    {ann.status === "open" ? "标记已解决" : "已解决 (重开)"}
                  </button>
                  <button
                    type="button"
                    onClick={() =>
                      void api.deleteAnnotation(episodeId, ann.annotation_id).then(reloadEpisode)
                    }
                    className="rounded p-1.5 text-slate-500 hover:bg-rose-500/20 hover:text-rose-300"
                  >
                    <Trash2 className="h-3.5 w-3.5" />
                  </button>
                </div>
              </div>
            ))}
          </div>
        </div>
      )}

      {/* Tab 2: Built-in Agents */}
      {tab === "agents" && (
        <div className="grid gap-4 lg:grid-cols-2">
          <div className="studio-card space-y-3 p-5">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <h2 className="flex items-center gap-2 font-semibold text-white">
                <ShieldCheck className="h-4 w-4 text-studio-emerald" /> 广播质检报告 Agent
              </h2>
              <div className="flex items-center gap-2">
                <label className="flex cursor-pointer items-center gap-1 text-[11px] text-slate-400">
                  <input
                    type="checkbox"
                    checked={checkRawMix}
                    onChange={(e) => setCheckRawMix(e.target.checked)}
                    className="accent-sky-400"
                  />
                  测原始未拉平混音
                </label>
                <button type="button" disabled={busy} onClick={() => void runQa()} className="studio-btn-primary py-1.5 text-xs">
                  运行全剧质检
                </button>
              </div>
            </div>
            {qaJob && (
              <div className="space-y-1 rounded bg-studio-bg p-2 text-[11px]">
                <div className="flex justify-between text-slate-300">
                  <span>{qaJob.message}</span>
                  <span className="font-mono text-studio-accent">{qaJob.progress_pct}%</span>
                </div>
                <div className="h-1.5 overflow-hidden rounded-full bg-studio-surface">
                  <div
                    className="h-full bg-sky-400 transition-all"
                    style={{ width: `${qaJob.progress_pct}%` }}
                  />
                </div>
              </div>
            )}
            {qaReport && (
              <div className="space-y-2 text-xs">
                <div className="flex items-center justify-between rounded bg-studio-bg p-3">
                  <span>就绪评分：<strong className="text-lg text-white">{qaReport.score}</strong> / 100</span>
                  <span className={`rounded-full px-2.5 py-0.5 font-medium ${qaReport.overall_status === "pass" ? "bg-emerald-500/20 text-emerald-300" : qaReport.overall_status === "fail" ? "bg-rose-500/25 text-rose-200" : "bg-amber-500/20 text-amber-200"}`}>
                    {qaReport.overall_status === "pass" ? "通过" : qaReport.overall_status === "fail" ? "未通过（阻断）" : "存在警告"}
                  </span>
                </div>
                {((qaReport as unknown as { structural_issues?: Array<{ severity: string; message: string }> }).structural_issues ?? []).map((si, idx) => (
                  <div
                    key={idx}
                    className={`flex items-start gap-1.5 rounded px-2.5 py-1.5 ${
                      si.severity === "fail"
                        ? "border border-rose-500/40 bg-rose-500/15 text-rose-200"
                        : "border border-amber-500/35 bg-amber-500/10 text-amber-200"
                    }`}
                  >
                    <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0" />
                    <span>{si.message}</span>
                  </div>
                ))}
                {qaReport.loudness && (
                  <div className="rounded bg-studio-bg p-2.5 text-slate-300">
                    <div>
                      响度实测：<code>{qaReport.loudness.measured_lufs} LUFS</code>（目标 {qaReport.loudness.target_lufs}）/ 真峰值：<code>{qaReport.loudness.measured_true_peak_dbtp} dBTP</code>
                      {qaReport.loudness.source && (
                        <span className="ml-2 inline-block rounded bg-studio-surface px-1.5 py-0.5 text-[10px] text-sky-300">
                          {qaReport.loudness.source === "latest_master"
                            ? "最新母带"
                            : qaReport.loudness.source === "simulated_master"
                              ? "模拟母带"
                              : qaReport.loudness.source === "raw_mix"
                                ? "原始混音"
                                : qaReport.loudness.source}
                        </span>
                      )}
                    </div>
                    {qaReport.loudness.raw_mix_lufs != null && (
                      <div className="mt-1 text-[11px] text-slate-400">
                        原始未标准化混音：<code>{qaReport.loudness.raw_mix_lufs} LUFS</code> /{" "}
                        <code>{qaReport.loudness.raw_mix_true_peak_dbtp} dBTP</code>
                      </div>
                    )}
                  </div>
                )}
                <div className="text-slate-400">
                  ASR 质检：通过 {qaReport.asr_summary.passed} · 警告 {qaReport.asr_summary.warning} · 失败 {qaReport.asr_summary.failed} · 未决批注 {qaReport.open_annotations}
                </div>
                {qaReport.recommendations.map((rec, i) => (
                  <div key={i} className="flex items-start gap-1.5 text-amber-200">
                    <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0" />
                    <span>{rec}</span>
                  </div>
                ))}
              </div>
            )}
          </div>

          <div className="studio-card space-y-3 p-5">
            <div className="flex items-center justify-between gap-2">
              <h2 className="flex items-center gap-2 font-semibold text-white">
                <Bot className="h-4 w-4 text-studio-accent" /> 剪辑节奏指导 Agent
              </h2>
              <div className="flex gap-1.5">
                <button type="button" disabled={busy} onClick={() => void runEditing(false)} className="studio-btn-secondary py-1 text-xs">
                  生成建议
                </button>
                <button type="button" disabled={busy} onClick={() => void runEditing(true)} className="studio-btn-primary py-1 text-xs">
                  自动收紧长停顿
                </button>
              </div>
            </div>
            {editingReport && (
              <div className="space-y-2 text-xs text-slate-300">
                <div>长停顿(&gt;800ms)：{editingReport.stats.long_gaps} · 叠声片段：{editingReport.stats.overlap_clips} · Room Tone：{editingReport.stats.has_room_tone ? "已铺设" : "缺失"}</div>
                {editingReport.suggestions.map((s, i) => (
                  <p key={i} className="rounded bg-studio-bg p-2">• {s}</p>
                ))}
              </div>
            )}
          </div>

          <div className="studio-card space-y-3 p-5 lg:col-span-2">
            <div className="flex items-center justify-between">
              <h2 className="flex items-center gap-2 font-semibold text-white">
                <Music className="h-4 w-4 text-studio-amber" /> 场景配乐与音效语义推荐 Agent
              </h2>
              <button type="button" disabled={busy} onClick={() => void runMusic()} className="studio-btn-secondary py-1.5 text-xs">
                匹配场景配乐
              </button>
            </div>
            {musicReport && (
              <div className="grid gap-3 md:grid-cols-2">
                {musicReport.scenes.map((sc) => (
                  <div key={sc.scene_id} className="space-y-2 rounded-lg border border-studio-border bg-studio-bg p-3 text-xs">
                    <div className="font-medium text-white">{sc.scene_title}</div>
                    <div className="text-[11px] text-slate-400">
                      原始词：<code>{sc.query}</code>
                      {sc.expanded_query && sc.expanded_query !== sc.query && (
                        <>
                          {" "}→ LLM 扩展：<code className="text-sky-300">{sc.expanded_query}</code>
                        </>
                      )}
                    </div>
                    {sc.local_semantic_hits && sc.local_semantic_hits.length > 0 && (
                      <div className="space-y-1 border-t border-studio-border/50 pt-1.5">
                        <div className="text-[10px] font-medium text-emerald-300">本地 pgvector 语义匹配</div>
                        {sc.local_semantic_hits.map((lh) => (
                          <div key={lh.media_asset_id} className="flex justify-between text-slate-300">
                            <span>{lh.name}</span>
                            <span className="font-mono text-emerald-300">
                              {lh.similarity_score != null ? `${(lh.similarity_score * 100).toFixed(0)}%` : lh.kind}
                            </span>
                          </div>
                        ))}
                      </div>
                    )}
                    <div className="space-y-1 border-t border-studio-border/50 pt-1.5 text-slate-300">
                      <div className="text-[10px] font-medium text-studio-accent">插件库检索 ({sc.search_plugin_id})</div>
                      {sc.hits.map((h) => (
                        <div key={h.asset_id} className="flex justify-between">
                          <span>{h.title}</span>
                          <span className="text-studio-accent">{h.kind}</span>
                        </div>
                      ))}
                    </div>
                  </div>
                ))}
              </div>
            )}
          </div>
        </div>
      )}

      {/* Tab 3: Metering Dashboard */}
      {tab === "metering" && metering && (
        <div className="space-y-4">
          <div className="grid gap-3 sm:grid-cols-5">
            <div className="studio-card p-4">
              <div className="text-xs text-slate-400">总调用次数</div>
              <div className="mt-1 text-2xl font-semibold text-white">{metering.totals.total_calls}</div>
            </div>
            <div className="studio-card p-4">
              <div className="text-xs text-slate-400">成功率</div>
              <div className="mt-1 text-2xl font-semibold text-emerald-300">
                {metering.totals.total_calls > 0
                  ? `${((metering.totals.succeeded_calls / metering.totals.total_calls) * 100).toFixed(1)}%`
                  : "100%"}
              </div>
            </div>
            <div className="studio-card p-4">
              <div className="text-xs text-slate-400">平均延迟</div>
              <div className="mt-1 text-2xl font-semibold text-studio-accent">
                {metering.totals.avg_latency_ms} ms
              </div>
            </div>
            <div className="studio-card p-4">
              <div className="text-xs text-slate-400">累计音频时长</div>
              <div className="mt-1 text-2xl font-semibold text-studio-amber">
                {(metering.totals.total_audio_duration_ms / 1000).toFixed(1)} s
              </div>
            </div>
            <div className="studio-card p-4">
              <div className="text-xs text-slate-400">估算成本 (USD)</div>
              <div className="mt-1 text-2xl font-semibold text-sky-300">
                ${metering.totals.estimated_cost_usd.toFixed(4)}
              </div>
            </div>
          </div>

          <div className="studio-card overflow-x-auto p-4">
            <h3 className="mb-3 text-sm font-medium text-white">按插件维度统计</h3>
            <table className="w-full text-left text-xs">
              <thead className="border-b border-studio-border text-slate-400">
                <tr>
                  <th className="py-2">插件 ID</th>
                  <th className="py-2">能力槽位</th>
                  <th className="py-2">调用数</th>
                  <th className="py-2">平均延迟</th>
                  <th className="py-2">音频时长</th>
                  <th className="py-2">估算成本</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-studio-border/50 text-slate-200">
                {metering.by_plugin.map((row) => (
                  <tr key={`${row.plugin_id}-${row.capability}`}>
                    <td className="py-2 font-mono text-studio-accent">{row.plugin_id}</td>
                    <td className="py-2">{row.capability}</td>
                    <td className="py-2">{row.call_count}</td>
                    <td className="py-2">{row.avg_latency_ms} ms</td>
                    <td className="py-2">{(row.total_audio_duration_ms / 1000).toFixed(1)} s</td>
                    <td className="py-2 font-mono text-sky-300">${row.estimated_cost_usd.toFixed(4)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>
      )}
      </div>
      {confirmDraftReset && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center bg-black/75 p-4 backdrop-blur-sm"
          onClick={() => setConfirmDraftReset(false)}
        >
          <div
            onClick={(e) => e.stopPropagation()}
            className="w-full max-w-sm space-y-4 rounded-2xl border border-amber-500/40 bg-[#14171e] p-5 shadow-2xl"
          >
            <h3 className="text-sm font-semibold text-white">确认退回草稿</h3>
            <p className="text-xs leading-relaxed text-zinc-300">
              确定将当前剧集审核状态退回至「草稿」吗？退回后需要重新走三审三校流程。
            </p>
            <div className="flex justify-end gap-2">
              <button type="button" onClick={() => setConfirmDraftReset(false)} className="studio-btn-secondary">
                取消
              </button>
              <button
                type="button"
                onClick={() => void handleAdvanceStage("draft")}
                className="rounded-lg bg-amber-500 px-3.5 py-1.5 text-xs font-semibold text-zinc-950 hover:bg-amber-400"
              >
                确认退回草稿
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
