"use client";

import type { Project, ProjectMode, ReviewStage } from "@voxstudio/contracts";
import {
  ArrowRight,
  Clock,
  FolderPlus,
  History,
  Layers,
  Plus,
  RotateCcw,
  Trash2,
} from "lucide-react";
import Link from "next/link";
import { useCallback, useEffect, useState } from "react";

import { api } from "@/lib/api";

const MODE_LABELS: Record<ProjectMode, string> = {
  audiobook: "有声小说",
  radio_drama: "精品广播剧",
  video_dubbing: "影视/新媒体视频配音",
};

const STAGE_LABELS: Record<ReviewStage, string> = {
  draft: "草稿",
  review_1: "一审",
  review_2: "二审",
  review_3: "三审",
  final: "定稿",
};

export function ProjectsWorkspace() {
  const [projects, setProjects] = useState<Project[]>([]);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  const [newTitle, setNewTitle] = useState("");
  const [newMode, setNewMode] = useState<ProjectMode>("radio_drama");
  const [newDesc, setNewDesc] = useState("");
  const [newEpTitle, setNewEpTitle] = useState("");
  const [snapLabels, setSnapLabels] = useState<Record<string, string>>({});

  const reload = useCallback(async (focusId?: string) => {
    setLoading(true);
    setError(null);
    try {
      const list = await api.listProjects();
      setProjects(list);
      setSelectedId((prev) => {
        if (focusId && list.some((p) => p.project_id === focusId)) return focusId;
        if (prev && list.some((p) => p.project_id === prev)) return prev;
        return list[0]?.project_id ?? null;
      });
    } catch (err) {
      setError(err instanceof Error ? err.message : "加载项目失败");
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void reload();
  }, [reload]);

  const selected = projects.find((p) => p.project_id === selectedId) ?? null;

  const flash = (msg: string) => {
    setNotice(msg);
    window.setTimeout(() => setNotice(null), 3500);
  };

  const handleCreateProject = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!newTitle.trim()) return;
    setError(null);
    try {
      const created = await api.createProject({
        title: newTitle.trim(),
        mode: newMode,
        description: newDesc.trim(),
      });
      setNewTitle("");
      setNewDesc("");
      flash(`已创建项目「${created.title}」`);
      await reload(created.project_id);
    } catch (err) {
      setError(err instanceof Error ? err.message : "创建项目失败");
    }
  };

  const handleDeleteProject = async (projectId: string) => {
    try {
      await api.deleteProject(projectId);
      flash("已删除项目");
      await reload();
    } catch (err) {
      setError(err instanceof Error ? err.message : "删除失败");
    }
  };

  const handleCreateEpisode = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!selected || !newEpTitle.trim()) return;
    try {
      await api.createEpisode(selected.project_id, newEpTitle.trim());
      setNewEpTitle("");
      flash("已新增剧集");
      await reload(selected.project_id);
    } catch (err) {
      setError(err instanceof Error ? err.message : "创建剧集失败");
    }
  };

  const handleStageChange = async (episodeId: string, stage: ReviewStage) => {
    if (!selected) return;
    try {
      await api.updateEpisode(selected.project_id, episodeId, { review_stage: stage });
      flash(`已更新审核状态为「${STAGE_LABELS[stage]}」`);
      await reload(selected.project_id);
    } catch (err) {
      setError(err instanceof Error ? err.message : "更新状态失败");
    }
  };

  const handleSaveSnapshot = async (episodeId: string) => {
    if (!selected) return;
    const label = (snapLabels[episodeId] ?? "").trim() || `快照 ${new Date().toLocaleTimeString()}`;
    try {
      await api.createSnapshot(selected.project_id, episodeId, label);
      setSnapLabels((prev) => ({ ...prev, [episodeId]: "" }));
      flash(`已保存版本快照「${label}」`);
      await reload(selected.project_id);
    } catch (err) {
      setError(err instanceof Error ? err.message : "保存快照失败");
    }
  };

  const handleRestoreSnapshot = async (episodeId: string, snapshotId: string, label: string) => {
    if (!selected) return;
    try {
      await api.restoreSnapshot(selected.project_id, episodeId, snapshotId);
      flash(`已无损恢复至「${label}」`);
      await reload(selected.project_id);
    } catch (err) {
      setError(err instanceof Error ? err.message : "恢复快照失败");
    }
  };

  return (
    <div className="space-y-6">
      <div className="flex flex-wrap items-center justify-between gap-4">
        <div>
          <h1 className="text-2xl font-semibold tracking-tight text-white">项目管理</h1>
          <p className="mt-1 text-sm text-slate-400">
            统一管理有声小说、精品广播剧与视频配音项目，支持剧集审核流转与无损版本快照。
          </p>
        </div>
        {notice && (
          <div className="rounded-lg border border-emerald-500/40 bg-emerald-500/10 px-3 py-1.5 text-xs text-emerald-300">
            {notice}
          </div>
        )}
      </div>

      {error && (
        <div className="rounded-lg border border-rose-500/40 bg-rose-500/10 px-4 py-2.5 text-sm text-rose-200">
          {error}
        </div>
      )}

      {/* Create Project Bar */}
      <form onSubmit={handleCreateProject} className="studio-card p-5">
        <div className="mb-3 flex items-center gap-2 text-sm font-medium text-slate-200">
          <FolderPlus className="h-4 w-4 text-studio-accent" />
          <span>新建创作项目</span>
        </div>
        <div className="grid gap-3 md:grid-cols-12">
          <input
            className="studio-input md:col-span-4"
            placeholder="项目名称，如：夜航灯塔第一季"
            value={newTitle}
            onChange={(e) => setNewTitle(e.target.value)}
            required
          />
          <select
            className="studio-input md:col-span-3"
            value={newMode}
            onChange={(e) => setNewMode(e.target.value as ProjectMode)}
          >
            <option value="audiobook">有声小说 (audiobook)</option>
            <option value="radio_drama">精品广播剧 (radio_drama)</option>
            <option value="video_dubbing">视频配音 (video_dubbing)</option>
          </select>
          <input
            className="studio-input md:col-span-3"
            placeholder="简介（可选）"
            value={newDesc}
            onChange={(e) => setNewDesc(e.target.value)}
          />
          <button type="submit" className="studio-btn-primary md:col-span-2">
            <Plus className="h-4 w-4" />
            <span>创建项目</span>
          </button>
        </div>
      </form>

      <div className="grid gap-6 lg:grid-cols-12">
        {/* Project List */}
        <section className="studio-card p-4 lg:col-span-4">
          <div className="mb-3 flex items-center justify-between text-sm font-medium text-slate-200">
            <span className="flex items-center gap-1.5">
              <Layers className="h-4 w-4 text-studio-amber" />
              项目列表 ({projects.length})
            </span>
          </div>
          {loading ? (
            <div className="py-10 text-center text-sm text-slate-500">加载中...</div>
          ) : projects.length === 0 ? (
            <div className="py-10 text-center text-sm text-slate-500">
              暂无项目，请在上方创建一个新项目。
            </div>
          ) : (
            <div className="space-y-2">
              {projects.map((proj) => {
                const active = proj.project_id === selectedId;
                return (
                  <div
                    key={proj.project_id}
                    onClick={() => setSelectedId(proj.project_id)}
                    className={`cursor-pointer rounded-lg border p-3 transition ${
                      active
                        ? "border-studio-accent/60 bg-studio-accent/10"
                        : "border-studio-border bg-studio-bg/60 hover:border-slate-600"
                    }`}
                  >
                    <div className="flex items-start justify-between gap-2">
                      <div>
                        <div className="font-medium text-white">{proj.title}</div>
                        <div className="mt-1 flex items-center gap-2 text-[11px] text-slate-400">
                          <span className="rounded bg-studio-surface px-1.5 py-0.5 text-studio-accent">
                            {MODE_LABELS[proj.mode]}
                          </span>
                          <span>{proj.episodes.length} 集</span>
                        </div>
                      </div>
                      <button
                        type="button"
                        onClick={(e) => {
                          e.stopPropagation();
                          void handleDeleteProject(proj.project_id);
                        }}
                        className="rounded p-1 text-slate-500 hover:bg-rose-500/20 hover:text-rose-300"
                        title="删除项目"
                      >
                        <Trash2 className="h-3.5 w-3.5" />
                      </button>
                    </div>
                  </div>
                );
              })}
            </div>
          )}
        </section>

        {/* Project Detail */}
        <section className="space-y-4 lg:col-span-8">
          {!selected ? (
            <div className="studio-card flex h-64 items-center justify-center text-sm text-slate-500">
              选择左侧项目查看剧集、版本快照与插件用量统计。
            </div>
          ) : (
            <>
              <div className="studio-card p-5">
                <div className="flex flex-wrap items-start justify-between gap-4">
                  <div>
                    <div className="flex items-center gap-2">
                      <h2 className="text-xl font-semibold text-white">{selected.title}</h2>
                      <span className="rounded-full bg-studio-accent/15 px-2.5 py-0.5 text-xs text-studio-accent">
                        {MODE_LABELS[selected.mode]}
                      </span>
                    </div>
                    <p className="mt-1 text-sm text-slate-400">
                      {selected.description || "暂无项目简介"} · ID:{" "}
                      <code className="text-xs text-slate-500">{selected.project_id}</code>
                    </p>
                  </div>
                </div>

                {/* Usage Metering */}
                {selected.plugin_usage.length > 0 && (
                  <div className="mt-4 grid gap-2 sm:grid-cols-3">
                    {selected.plugin_usage.map((u) => (
                      <div
                        key={`${u.plugin_id}-${u.capability}`}
                        className="rounded-lg border border-studio-border bg-studio-bg px-3 py-2 text-xs"
                      >
                        <div className="font-medium text-slate-200">{u.plugin_id}</div>
                        <div className="mt-0.5 text-slate-400">
                          调用 {u.call_count} 次 · 音频 {(u.total_duration_ms / 1000).toFixed(1)}s
                        </div>
                      </div>
                    ))}
                  </div>
                )}
              </div>

              {/* Episodes & Version Snapshots */}
              <div className="studio-card p-5">
                <div className="mb-4 flex flex-wrap items-center justify-between gap-3">
                  <h3 className="text-sm font-medium text-white">
                    剧集列表与版本快照 ({selected.episodes.length})
                  </h3>
                  <form onSubmit={handleCreateEpisode} className="flex items-center gap-2">
                    <input
                      className="studio-input w-48 py-1.5 text-xs"
                      placeholder="新增剧集标题..."
                      value={newEpTitle}
                      onChange={(e) => setNewEpTitle(e.target.value)}
                    />
                    <button type="submit" className="studio-btn-secondary py-1.5 text-xs">
                      <Plus className="h-3.5 w-3.5" />
                      新增剧集
                    </button>
                  </form>
                </div>

                <div className="space-y-4">
                  {selected.episodes.map((ep) => (
                    <div
                      key={ep.episode_id}
                      className="rounded-lg border border-studio-border bg-studio-bg/70 p-4"
                    >
                      <div className="flex flex-wrap items-center justify-between gap-3">
                        <div className="flex items-center gap-2.5">
                          <span className="rounded bg-studio-surface px-2 py-0.5 font-mono text-xs text-studio-amber">
                            EP{String(ep.episode_number).padStart(2, "0")}
                          </span>
                          <span className="font-medium text-white">{ep.title}</span>
                          <select
                            value={ep.review_stage}
                            onChange={(e) =>
                              void handleStageChange(ep.episode_id, e.target.value as ReviewStage)
                            }
                            className="rounded border border-studio-border bg-studio-surface px-2 py-0.5 text-xs text-slate-200"
                          >
                            {(Object.keys(STAGE_LABELS) as ReviewStage[]).map((stage) => (
                              <option key={stage} value={stage}>
                                {STAGE_LABELS[stage]}
                              </option>
                            ))}
                          </select>
                        </div>

                        <Link
                          href={`/script?projectId=${encodeURIComponent(selected.project_id)}&episodeId=${encodeURIComponent(ep.episode_id)}`}
                          className="studio-btn-primary py-1.5 text-xs"
                        >
                          <span>进入剧本台</span>
                          <ArrowRight className="h-3.5 w-3.5" />
                        </Link>
                      </div>

                      {/* Snapshot controls */}
                      <div className="mt-3 border-t border-studio-border/60 pt-3">
                        <div className="flex flex-wrap items-center gap-2">
                          <History className="h-3.5 w-3.5 text-slate-400" />
                          <span className="text-xs text-slate-400">版本快照：</span>
                          <input
                            className="studio-input w-52 py-1 text-xs"
                            placeholder="快照说明，如：初版台词确认"
                            value={snapLabels[ep.episode_id] ?? ""}
                            onChange={(e) =>
                              setSnapLabels((prev) => ({
                                ...prev,
                                [ep.episode_id]: e.target.value,
                              }))
                            }
                          />
                          <button
                            type="button"
                            onClick={() => void handleSaveSnapshot(ep.episode_id)}
                            className="studio-btn-secondary py-1 text-xs"
                          >
                            保存快照
                          </button>
                        </div>

                        {ep.snapshots.length > 0 && (
                          <div className="mt-2 space-y-1.5">
                            {ep.snapshots.map((snap) => (
                              <div
                                key={snap.snapshot_id}
                                className="flex items-center justify-between rounded bg-studio-surface/70 px-3 py-1.5 text-xs"
                              >
                                <div className="flex items-center gap-2">
                                  <Clock className="h-3 w-3 text-slate-500" />
                                  <span className="font-mono text-studio-accent">
                                    v{snap.version_number}
                                  </span>
                                  <span className="text-slate-200">{snap.label}</span>
                                  <span className="text-slate-500">
                                    {new Date(snap.created_at).toLocaleString()}
                                  </span>
                                </div>
                                <button
                                  type="button"
                                  onClick={() =>
                                    void handleRestoreSnapshot(
                                      ep.episode_id,
                                      snap.snapshot_id,
                                      snap.label,
                                    )
                                  }
                                  className="inline-flex items-center gap-1 text-studio-amber hover:text-amber-300"
                                >
                                  <RotateCcw className="h-3 w-3" />
                                  <span>无损恢复</span>
                                </button>
                              </div>
                            ))}
                          </div>
                        )}
                      </div>
                    </div>
                  ))}
                </div>
              </div>
            </>
          )}
        </section>
      </div>
    </div>
  );
}
