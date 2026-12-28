"use client";

import type { PluginConfig, Project, ProjectMode, ReviewStage } from "@voxstudio/contracts";
import {
  Activity,
  ArrowRight,
  BookOpen,
  Clapperboard,
  ClipboardCheck,
  Cpu,
  Lock,
  Mic,
  Play,
  Plus,
  Radio,
  Sparkles,
} from "lucide-react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { useCallback, useEffect, useMemo, useState } from "react";

import { ProjectCreateModal } from "@/components/projects/ProjectCreateModal";
import { ProjectCoverArt } from "@/components/projects/ProjectCoverArt";
import { api, type AsyncJobDTO, type EpisodeLockInfo } from "@/lib/api";
import { useVoxStore } from "@/lib/store";

const MODE_META: Record<
  ProjectMode,
  { label: string; desc: string; icon: typeof Radio; cardCls: string; iconCls: string }
> = {
  radio_drama: {
    label: "精品广播剧",
    desc: "多角色合演 · 空间声场 · 拟音混音",
    icon: Radio,
    cardCls: "hover:border-sky-500/45 hover:bg-sky-500/[0.06]",
    iconCls: "bg-sky-500/15 text-sky-300 ring-sky-500/30",
  },
  radio_program: {
    label: "普通广播节目",
    desc: "1–6 位主播 · 新闻/脱口秀/DJ/访谈",
    icon: Mic,
    cardCls: "hover:border-violet-500/45 hover:bg-violet-500/[0.06]",
    iconCls: "bg-violet-500/15 text-violet-300 ring-violet-500/30",
  },
  audiobook: {
    label: "有声小说",
    desc: "长篇连载 · 角色圣经 · 统一响度",
    icon: BookOpen,
    cardCls: "hover:border-amber-500/45 hover:bg-amber-500/[0.06]",
    iconCls: "bg-amber-500/15 text-amber-300 ring-amber-500/30",
  },
  video_dubbing: {
    label: "影视/视频配音",
    desc: "参考视频对口型 · 自由精剪",
    icon: Clapperboard,
    cardCls: "hover:border-emerald-500/45 hover:bg-emerald-500/[0.06]",
    iconCls: "bg-emerald-500/15 text-emerald-300 ring-emerald-500/30",
  },
};

const STAGE_LABEL: Record<ReviewStage, { label: string; cls: string }> = {
  draft: { label: "草稿", cls: "bg-zinc-700/40 text-zinc-300" },
  review_1: { label: "初审中", cls: "bg-sky-500/15 text-sky-300" },
  review_2: { label: "复审中", cls: "bg-amber-500/15 text-amber-300" },
  review_3: { label: "终审中", cls: "bg-violet-500/15 text-violet-300" },
  final: { label: "定稿", cls: "bg-emerald-500/15 text-emerald-300" },
};

const ROLE_LABELS: Record<string, string> = {
  super_admin: "超级管理员",
  admin: "平台管理员",
  producer: "制片人",
  editor: "制作/剪辑",
  writer: "编剧",
  reviewer_1: "初审员",
  reviewer_2: "复审员",
  reviewer_3: "终审员",
  viewer: "旁听",
  member: "成员",
};

const JOB_STATUS_META: Record<string, { label: string; cls: string }> = {
  queued: { label: "排队中", cls: "bg-zinc-700/40 text-zinc-300" },
  running: { label: "执行中", cls: "bg-sky-500/15 text-sky-300" },
  succeeded: { label: "已完成", cls: "bg-emerald-500/15 text-emerald-300" },
  failed: { label: "失败", cls: "bg-rose-500/15 text-rose-300" },
};

const JOB_TYPE_LABEL: Record<string, string> = {
  render: "成片渲染",
  export_daw: "DAW 导出",
  batch_tts: "批量配音",
  qa: "广电质检",
  canvas_materialize: "画布生成",
  quick_produce: "一键出初版",
};

function formatDateShort(iso: string): string {
  try {
    const d = new Date(iso);
    return `${d.getMonth() + 1}/${d.getDate()} ${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;
  } catch {
    return iso.slice(0, 10);
  }
}

export function StudioHomeWorkspace() {
  const router = useRouter();
  const { currentUser: authUser, activeProjectId, activeEpisodeId, setActiveSelection } = useVoxStore();

  const [projects, setProjects] = useState<Project[]>([]);
  const [jobs, setJobs] = useState<AsyncJobDTO[]>([]);
  const [plugins, setPlugins] = useState<PluginConfig[]>([]);
  const [lockMap, setLockMap] = useState<Record<string, EpisodeLockInfo>>({});
  const [loading, setLoading] = useState(true);
  const [quickBusy, setQuickBusy] = useState(false);
  const [briefInput, setBriefInput] = useState("");
  const [briefBusy, setBriefBusy] = useState(false);
  const [briefError, setBriefError] = useState<string | null>(null);

  const [createOpen, setCreateOpen] = useState(false);
  const [createDefaultMode, setCreateDefaultMode] = useState<ProjectMode>("radio_drama");

  const loadData = useCallback(async () => {
    setLoading(true);
    try {
      const [projList, jobList, pluginList] = await Promise.all([
        api.listProjects().catch(() => [] as Project[]),
        api.listJobs({ limit: 6 }).catch(() => [] as AsyncJobDTO[]),
        api.listPlugins().catch(() => [] as PluginConfig[]),
      ]);
      setProjects(projList);
      setJobs(jobList);
      setPlugins(pluginList);

      // Probe live edit locks on up to 5 most recent episodes
      const recentEps = projList
        .flatMap((p) => p.episodes.map((ep) => ({ ep, projectTitle: p.title })))
        .sort((a, b) => (b.ep.updated_at || "").localeCompare(a.ep.updated_at || ""))
        .slice(0, 5);
      const locks: Record<string, EpisodeLockInfo> = {};
      await Promise.all(
        recentEps.map(async ({ ep }) => {
          try {
            const res = await api.getEpisodeLock(ep.episode_id);
            if (res.locked && res.lock) {
              locks[ep.episode_id] = res.lock;
            }
          } catch {
            // ignore lock probe failure
          }
        }),
      );
      setLockMap(locks);
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void loadData();
  }, [loadData]);

  const resumeTarget = useMemo(() => {
    if (projects.length === 0) return null;
    if (activeProjectId) {
      const proj = projects.find((p) => p.project_id === activeProjectId);
      if (proj && proj.episodes.length > 0) {
        const ep =
          proj.episodes.find((item) => item.episode_id === activeEpisodeId) ?? proj.episodes[0]!;
        return { project: proj, episode: ep };
      }
    }
    const withEps = projects.find((p) => p.episodes.length > 0);
    if (!withEps) return null;
    return { project: withEps, episode: withEps.episodes[0]! };
  }, [projects, activeProjectId, activeEpisodeId]);

  const recentProjects = useMemo(() => projects.slice(0, 4), [projects]);

  const reviewItems = useMemo(() => {
    const items = projects.flatMap((p) =>
      p.episodes
        .filter((ep) => ep.review_stage !== "draft" && ep.review_stage !== "final")
        .map((ep) => ({ project: p, episode: ep })),
    );
    const userRole = authUser?.role ?? "super_admin";
    return items.sort((a, b) => {
      const aMatch = a.episode.review_stage === userRole ? 1 : 0;
      const bMatch = b.episode.review_stage === userRole ? 1 : 0;
      if (aMatch !== bMatch) return bMatch - aMatch;
      return (b.episode.updated_at || "").localeCompare(a.episode.updated_at || "");
    });
  }, [projects, authUser?.role]);

  const lockedEntries = useMemo(() => {
    const epLookup = new Map<string, { project: Project; episodeTitle: string }>();
    for (const p of projects) {
      for (const ep of p.episodes) {
        epLookup.set(ep.episode_id, { project: p, episodeTitle: ep.title });
      }
    }
    return Object.entries(lockMap)
      .map(([episodeId, lock]) => {
        const meta = epLookup.get(episodeId);
        return meta ? { episodeId, lock, ...meta } : null;
      })
      .filter((x): x is NonNullable<typeof x> => x !== null);
  }, [lockMap, projects]);

  const enabledCorePlugins = useMemo(
    () =>
      plugins.filter(
        (pl) => pl.enabled && (pl.capability === "tts" || pl.capability === "llm" || pl.capability === "media_search"),
      ),
    [plugins],
  );

  const isAdmin = Boolean(
    !authUser ||
      authUser.is_system_admin ||
      authUser.role === "super_admin" ||
      authUser.role === "admin",
  );

  const displayName = authUser?.display_name || "创作者";
  const groupName = authUser?.groups?.[0]?.name;
  const roleLabel = ROLE_LABELS[authUser?.role ?? "super_admin"] ?? authUser?.role ?? "成员";

  const handleOpenCreate = (mode: ProjectMode) => {
    setCreateDefaultMode(mode);
    setCreateOpen(true);
  };

  const handleCreateSubmit = async (data: {
    title: string;
    mode: ProjectMode;
    description: string;
    coverPreset: string;
    initialEpisodeTitle?: string;
    initialHosts?: string[];
    programFormat?: string | null;
    defaultSkillIds?: string[];
    targetDurationS?: number | null;
    coverFile: File | null;
    clearUploadedCover: boolean;
  }) => {
    const created = await api.createProject({
      title: data.title,
      mode: data.mode,
      description: data.description,
      cover_preset: data.coverPreset,
      initial_episode_title: data.initialEpisodeTitle || "第 1 集",
      initial_hosts: data.initialHosts ?? [],
      program_format: data.programFormat ?? undefined,
      default_skill_ids: data.defaultSkillIds ?? undefined,
      target_duration_s: data.targetDurationS ?? undefined,
    });
    if (data.coverFile) {
      await api.uploadProjectCover(created.project_id, data.coverFile).catch(() => undefined);
    }
    const epId = created.episodes[0]?.episode_id ?? "";
    setActiveSelection(created.project_id, epId);
    setCreateOpen(false);
    router.push(
      epId
        ? `/script?projectId=${encodeURIComponent(created.project_id)}&episodeId=${encodeURIComponent(epId)}`
        : `/projects`,
    );
  };

  const handleContinueLast = () => {
    if (!resumeTarget) {
      router.push("/projects");
      return;
    }
    const { project, episode } = resumeTarget;
    setActiveSelection(project.project_id, episode.episode_id);
    const dest = episode.has_timeline ? "/timeline" : "/script";
    router.push(
      `${dest}?projectId=${encodeURIComponent(project.project_id)}&episodeId=${encodeURIComponent(episode.episode_id)}`,
    );
  };

  const handleQuickProduceCta = async () => {
    if (!resumeTarget) {
      handleOpenCreate("radio_drama");
      return;
    }
    setQuickBusy(true);
    try {
      const nextNum = resumeTarget.project.episodes.length + 1;
      const newEp = await api.createEpisode(
        resumeTarget.project.project_id,
        `第 ${nextNum} 期 · 快速稿件`,
      );
      setActiveSelection(resumeTarget.project.project_id, newEp.episode_id);
      router.push(
        `/script?projectId=${encodeURIComponent(resumeTarget.project.project_id)}&episodeId=${encodeURIComponent(newEp.episode_id)}`,
      );
    } catch {
      router.push(
        `/script?projectId=${encodeURIComponent(resumeTarget.project.project_id)}&episodeId=${encodeURIComponent(resumeTarget.episode.episode_id)}`,
      );
    } finally {
      setQuickBusy(false);
    }
  };

  const handleBriefQuickStart = async (e: React.FormEvent) => {
    e.preventDefault();
    const text = briefInput.trim();
    if (!text || briefBusy) return;
    setBriefBusy(true);
    setBriefError(null);
    try {
      const res = await api.agentQuickStart({
        prompt: text,
        auto_generate_canvas: true,
      });
      setActiveSelection(res.project_id, res.episode_id);
      router.push(res.canvas_url);
    } catch (err) {
      setBriefError(err instanceof Error ? err.message : "启动失败，请稍后重试");
    } finally {
      setBriefBusy(false);
    }
  };

  return (
    <div className="mx-auto max-w-6xl space-y-6 pb-8">
      {/* Section 1: Top Hero Action Bar */}
      <section className="relative overflow-hidden rounded-2xl border border-[#252a36] bg-gradient-to-br from-[#141822] via-[#12151c] to-[#0f1116] px-6 py-5">
        <div
          className="pointer-events-none absolute right-0 top-0 h-48 w-96 opacity-30"
          style={{
            background: "radial-gradient(circle at 75% 20%, rgba(56, 189, 248, 0.35), transparent 65%)",
          }}
        />
        <div className="relative flex flex-col justify-between gap-4 md:flex-row md:items-center">
          <div className="space-y-1.5">
            <div className="flex flex-wrap items-center gap-2">
              <span className="rounded-md bg-sky-500/15 px-2 py-0.5 text-[10px] font-medium text-sky-300 ring-1 ring-sky-500/30">
                {roleLabel}
              </span>
              {groupName && (
                <span className="rounded-md border border-[#2b3040] bg-[#191d27] px-2 py-0.5 text-[10px] text-zinc-300">
                  {groupName}
                </span>
              )}
              <span className="text-[11px] text-zinc-500">工作室总控台</span>
            </div>
            <h1 className="text-xl font-semibold tracking-tight text-white">
              欢迎回来，{displayName}
            </h1>
            <p className="text-xs text-zinc-400">
              {resumeTarget
                ? `上次编辑：《${resumeTarget.project.title}》 · ${resumeTarget.episode.title}`
                : "选择节目形态新建首个声音作品，或粘贴稿件一键生成初版。"}
            </p>
          </div>

          <div className="flex flex-wrap items-center gap-2.5">
            {resumeTarget && (
              <button
                type="button"
                onClick={handleContinueLast}
                className="inline-flex h-9 items-center gap-1.5 rounded-xl border border-[#2f3546] bg-[#1a1e28] px-4 text-xs font-medium text-zinc-100 transition hover:border-sky-400/50 hover:text-white"
              >
                <Play className="h-3.5 w-3.5 fill-current text-sky-400" />
                <span>继续上次剪辑</span>
              </button>
            )}
            <button
              type="button"
              disabled={quickBusy}
              onClick={() => void handleQuickProduceCta()}
              className="inline-flex h-9 items-center gap-1.5 rounded-xl bg-sky-500 px-4 text-xs font-semibold text-slate-950 transition hover:bg-sky-400 disabled:opacity-60"
            >
              <Sparkles className="h-3.5 w-3.5" />
              <span>{quickBusy ? "正在创建…" : "粘贴稿件，一键出初版"}</span>
            </button>
          </div>
        </div>

        {/* v3.0 One-Sentence Quick-Start Dialog Box */}
        <form onSubmit={(e) => void handleBriefQuickStart(e)} className="relative mt-4 space-y-2">
          <div className="flex flex-col gap-2 rounded-xl border border-[#2c3345] bg-[#0c0e13]/90 p-2 sm:flex-row sm:items-center">
            <input
              type="text"
              className="min-w-0 flex-1 bg-transparent px-2.5 py-1.5 text-xs text-zinc-100 placeholder:text-zinc-500 outline-none"
              placeholder="一句需求，直接开工：例如「做一段深夜钟表铺悬疑广播剧，陈默与林夏对话，加暴雨与钟声」…"
              value={briefInput}
              onChange={(e) => setBriefInput(e.target.value)}
            />
            <button
              type="submit"
              disabled={!briefInput.trim() || briefBusy}
              className="inline-flex h-8 shrink-0 items-center justify-center gap-1.5 rounded-lg bg-gradient-to-r from-sky-400 to-teal-400 px-4 text-xs font-semibold text-slate-950 transition hover:brightness-110 disabled:opacity-50"
            >
              <Sparkles className="h-3.5 w-3.5" />
              <span>{briefBusy ? "正在创建画布…" : "开工并打开 AI 画布"}</span>
            </button>
          </div>
          {briefError && <div className="text-[11px] text-rose-300">{briefError}</div>}
        </form>
      </section>

      {/* Section 2: 4 Program Mode Quick-Start Cards */}
      <section className="space-y-3">
        <div className="flex items-center justify-between">
          <h2 className="text-xs font-semibold uppercase tracking-wider text-zinc-400">
            快速新建创作
          </h2>
          <span className="text-[11px] text-zinc-500">点击卡片直接启动对应形态工作流</span>
        </div>
        <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-4">
          {(Object.keys(MODE_META) as ProjectMode[]).map((mode) => {
            const meta = MODE_META[mode];
            const Icon = meta.icon;
            return (
              <button
                key={mode}
                type="button"
                onClick={() => handleOpenCreate(mode)}
                className={`group flex flex-col justify-between gap-3 rounded-xl border border-[#232834] bg-[#13161d] p-4 text-left transition ${meta.cardCls}`}
              >
                <div className="flex items-start justify-between">
                  <span
                    className={`flex h-9 w-9 items-center justify-center rounded-lg ring-1 ${meta.iconCls}`}
                  >
                    <Icon className="h-4 w-4" />
                  </span>
                  <Plus className="h-4 w-4 text-zinc-600 transition group-hover:text-zinc-200" />
                </div>
                <div className="space-y-1">
                  <div className="text-sm font-medium text-zinc-100">{meta.label}</div>
                  <div className="text-[11px] text-zinc-500">{meta.desc}</div>
                </div>
              </button>
            );
          })}
        </div>
      </section>

      {/* Section 3: Recent Projects Row */}
      <section className="space-y-3">
        <div className="flex items-center justify-between">
          <h2 className="text-xs font-semibold uppercase tracking-wider text-zinc-400">
            最近作品
          </h2>
          <Link
            href="/projects"
            className="inline-flex items-center gap-1 text-xs font-medium text-sky-400 transition hover:text-sky-300"
          >
            <span>查看全部作品</span>
            <ArrowRight className="h-3.5 w-3.5" />
          </Link>
        </div>

        {loading && recentProjects.length === 0 ? (
          <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-4">
            {[0, 1, 2, 3].map((idx) => (
              <div
                key={idx}
                className="h-44 animate-pulse rounded-xl border border-[#222632] bg-[#13161d]"
              />
            ))}
          </div>
        ) : recentProjects.length === 0 ? (
          <div className="flex flex-col items-center justify-center gap-2 rounded-xl border border-dashed border-[#2a3040] bg-[#12151b] py-10 text-center">
            <p className="text-xs text-zinc-400">还没有创作项目，从上方选择一种节目形态开始吧。</p>
            <button
              type="button"
              onClick={() => handleOpenCreate("radio_drama")}
              className="mt-1 inline-flex items-center gap-1.5 rounded-lg bg-sky-500/15 px-3 py-1.5 text-xs font-medium text-sky-300 ring-1 ring-sky-500/30 hover:bg-sky-500/25"
            >
              <Plus className="h-3.5 w-3.5" />
              <span>新建第一个作品</span>
            </button>
          </div>
        ) : (
          <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-4">
            {recentProjects.map((proj) => {
              const stageMeta = STAGE_LABEL[proj.latest_stage ?? "draft"];
              const modeMeta = MODE_META[proj.mode];
              const firstEpId = proj.episodes[0]?.episode_id ?? "";
              return (
                <div
                  key={proj.project_id}
                  className="flex flex-col justify-between gap-3 rounded-xl border border-[#232834] bg-[#13161d] p-3.5 transition hover:border-[#343b4d]"
                >
                  <button
                    type="button"
                    onClick={() => {
                      setActiveSelection(proj.project_id, firstEpId);
                      router.push(
                        firstEpId
                          ? `/script?projectId=${encodeURIComponent(proj.project_id)}&episodeId=${encodeURIComponent(firstEpId)}`
                          : "/projects",
                      );
                    }}
                    className="flex items-start gap-3 text-left"
                  >
                    <ProjectCoverArt
                      projectId={proj.project_id}
                      title={proj.title}
                      mode={proj.mode}
                      coverUrl={proj.cover_url}
                      coverPreset={proj.cover_preset}
                      size="sm"
                    />
                    <div className="min-w-0 flex-1 space-y-1">
                      <div className="truncate text-xs font-semibold text-zinc-100">
                        {proj.title}
                      </div>
                      <div className="flex flex-wrap items-center gap-1">
                        <span className="rounded bg-[#1f2430] px-1.5 py-0.5 text-[10px] text-zinc-400">
                          {modeMeta.label}
                        </span>
                        <span className={`rounded px-1.5 py-0.5 text-[10px] ${stageMeta.cls}`}>
                          {stageMeta.label}
                        </span>
                      </div>
                      <div className="text-[10px] text-zinc-500">
                        {proj.episode_count ?? proj.episodes.length} 集 · {formatDateShort(proj.updated_at)}
                      </div>
                    </div>
                  </button>

                  <div className="flex items-center gap-1.5 border-t border-[#202430] pt-2.5">
                    <Link
                      href={
                        firstEpId
                          ? `/script?projectId=${encodeURIComponent(proj.project_id)}&episodeId=${encodeURIComponent(firstEpId)}`
                          : "/projects"
                      }
                      onClick={() => setActiveSelection(proj.project_id, firstEpId)}
                      className="flex-1 rounded-md border border-[#2a3040] bg-[#191c25] py-1 text-center text-[10px] font-medium text-zinc-300 transition hover:border-sky-500/40 hover:text-white"
                    >
                      剧本
                    </Link>
                    <Link
                      href={
                        firstEpId
                          ? `/timeline?projectId=${encodeURIComponent(proj.project_id)}&episodeId=${encodeURIComponent(firstEpId)}`
                          : "/projects"
                      }
                      onClick={() => setActiveSelection(proj.project_id, firstEpId)}
                      className="flex-1 rounded-md border border-[#2a3040] bg-[#191c25] py-1 text-center text-[10px] font-medium text-zinc-300 transition hover:border-sky-500/40 hover:text-white"
                    >
                      时间轴
                    </Link>
                  </div>
                </div>
              );
            })}
          </div>
        )}
      </section>

      {/* Section 4: Bottom 2-Column Live Collaboration & Engine Panel */}
      <section className="grid grid-cols-1 gap-4 lg:grid-cols-2">
        {/* Left: Pending Reviews & Live Edit Locks */}
        <div className="rounded-xl border border-[#232834] bg-[#13161d] p-4">
          <div className="mb-3 flex items-center justify-between">
            <h3 className="flex items-center gap-1.5 text-xs font-semibold text-zinc-200">
              <ClipboardCheck className="h-4 w-4 text-sky-400" />
              <span>待我审核 / 协作锁状态</span>
            </h3>
            <span className="text-[10px] text-zinc-500">
              {reviewItems.length} 待审 · {lockedEntries.length} 编辑中
            </span>
          </div>

          <div className="space-y-2">
            {lockedEntries.map(({ episodeId, lock, project, episodeTitle }) => (
              <Link
                key={`lock-${episodeId}`}
                href={`/timeline?projectId=${encodeURIComponent(project.project_id)}&episodeId=${encodeURIComponent(episodeId)}`}
                onClick={() => setActiveSelection(project.project_id, episodeId)}
                className="flex items-center justify-between gap-2 rounded-lg border border-amber-500/25 bg-amber-500/[0.06] px-3 py-2 text-xs transition hover:border-amber-500/45"
              >
                <div className="flex min-w-0 items-center gap-2">
                  <Lock className="h-3.5 w-3.5 shrink-0 text-amber-300" />
                  <div className="min-w-0">
                    <div className="truncate font-medium text-zinc-200">
                      {project.title} · {episodeTitle}
                    </div>
                    <div className="text-[10px] text-amber-300/90">
                      {lock.display_name} 正在编辑本集
                    </div>
                  </div>
                </div>
                <ArrowRight className="h-3.5 w-3.5 shrink-0 text-zinc-500" />
              </Link>
            ))}

            {reviewItems.slice(0, 5).map(({ project, episode }) => {
              const stageMeta = STAGE_LABEL[episode.review_stage];
              const isMine = authUser?.role === episode.review_stage;
              return (
                <Link
                  key={`rev-${episode.episode_id}`}
                  href={`/review?projectId=${encodeURIComponent(project.project_id)}&episodeId=${encodeURIComponent(episode.episode_id)}`}
                  onClick={() => setActiveSelection(project.project_id, episode.episode_id)}
                  className={`flex items-center justify-between gap-2 rounded-lg border px-3 py-2 text-xs transition ${
                    isMine
                      ? "border-sky-500/35 bg-sky-500/[0.08] hover:border-sky-400/55"
                      : "border-[#222733] bg-[#101218] hover:border-[#343b4d]"
                  }`}
                >
                  <div className="min-w-0">
                    <div className="truncate font-medium text-zinc-200">
                      {project.title} · {episode.title}
                    </div>
                    <div className="text-[10px] text-zinc-500">
                      更新于 {formatDateShort(episode.updated_at)}
                    </div>
                  </div>
                  <span className={`shrink-0 rounded px-2 py-0.5 text-[10px] ${stageMeta.cls}`}>
                    {stageMeta.label}
                  </span>
                </Link>
              );
            })}

            {reviewItems.length === 0 && lockedEntries.length === 0 && (
              <div className="rounded-lg border border-dashed border-[#242936] py-6 text-center text-[11px] text-zinc-500">
                当前没有待审核剧集或冲突编辑锁，一切就绪。
              </div>
            )}
          </div>
        </div>

        {/* Right: Background Jobs & AI Engines */}
        <div className="rounded-xl border border-[#232834] bg-[#13161d] p-4">
          <div className="mb-3 flex items-center justify-between">
            <h3 className="flex items-center gap-1.5 text-xs font-semibold text-zinc-200">
              <Activity className="h-4 w-4 text-emerald-400" />
              <span>后台任务与 AI 引擎</span>
            </h3>
            {isAdmin && (
              <Link href="/plugins" className="text-[10px] text-sky-400 hover:text-sky-300">
                管理引擎 →
              </Link>
            )}
          </div>

          <div className="space-y-3">
            {/* Enabled AI Engines */}
            <div className="flex flex-wrap gap-1.5">
              {enabledCorePlugins.length > 0 ? (
                enabledCorePlugins.slice(0, 6).map((pl) => (
                  <span
                    key={pl.plugin_id}
                    className="inline-flex items-center gap-1.5 rounded-full border border-[#272d3b] bg-[#101218] px-2.5 py-1 text-[10px] text-zinc-300"
                  >
                    <Cpu className="h-3 w-3 text-sky-400" />
                    <span className="max-w-28 truncate">{pl.name}</span>
                    <span className="text-zinc-500">{pl.capability.toUpperCase()}</span>
                  </span>
                ))
              ) : (
                <span className="text-[11px] text-zinc-500">正在加载引擎状态…</span>
              )}
            </div>

            {/* Recent Async Jobs */}
            <div className="space-y-1.5 border-t border-[#202430] pt-3">
              {jobs.length > 0 ? (
                jobs.map((job) => {
                  const st = JOB_STATUS_META[job.status] ?? {
                    label: job.status,
                    cls: "bg-zinc-700/40 text-zinc-300",
                  };
                  return (
                    <div
                      key={job.job_id}
                      className="space-y-1 rounded-lg border border-[#222733] bg-[#101218] px-3 py-2"
                    >
                      <div className="flex items-center justify-between gap-2 text-[11px]">
                        <span className="truncate font-medium text-zinc-200">
                          {JOB_TYPE_LABEL[job.job_type] ?? job.job_type}
                        </span>
                        <span className={`shrink-0 rounded px-1.5 py-0.5 text-[10px] ${st.cls}`}>
                          {st.label} · {job.progress_pct}%
                        </span>
                      </div>
                      <div className="h-1 w-full overflow-hidden rounded-full bg-[#222733]">
                        <div
                          className={`h-full rounded-full transition-all ${
                            job.status === "failed"
                              ? "bg-rose-400"
                              : job.status === "succeeded"
                                ? "bg-emerald-400"
                                : "bg-sky-400"
                          }`}
                          style={{ width: `${Math.max(4, Math.min(100, job.progress_pct))}%` }}
                        />
                      </div>
                      {job.message && (
                        <div className="truncate text-[10px] text-zinc-500">{job.message}</div>
                      )}
                    </div>
                  );
                })
              ) : (
                <div className="rounded-lg border border-dashed border-[#242936] py-5 text-center text-[11px] text-zinc-500">
                  暂无近期后台渲染或批量配音任务
                </div>
              )}
            </div>
          </div>
        </div>
      </section>

      <ProjectCreateModal
        open={createOpen}
        defaultMode={createDefaultMode}
        onClose={() => setCreateOpen(false)}
        onSubmit={handleCreateSubmit}
      />
    </div>
  );
}
