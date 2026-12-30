"use client";

import type { Project, ProjectMode } from "@voxstudio/contracts";
import {
  Activity,
  ArrowRight,
  BookOpen,
  Clapperboard,
  ClipboardCheck,
  Clock,
  Lock,
  Mic,
  Play,
  Radio,
  SlidersHorizontal,
  Sparkles,
  Zap,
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
  { label: string; desc: string; placeholder: string; icon: typeof Radio }
> = {
  radio_drama: {
    label: "精品广播剧",
    desc: "多角色合演 · 空间声场 · 拟音混音",
    placeholder:
      "【第 1 场 · 午夜钟表铺】雨夜，室外暴雨。\n[音效：低沉的风声、落地大摆钟滴答作响]\n旁白（沉稳）：雨夜里，整条老街只剩下这间铺子还亮着灯。\n陈默（压低）：门锁是从里面反锁的……林夏，你来听听这声响。",
    icon: Radio,
  },
  radio_program: {
    label: "广播节目",
    desc: "1–6 位主播 · 新闻 / 脱口秀 / DJ / 访谈",
    placeholder:
      "输入节目主题，或直接粘贴口播稿…\n例如：晚高峰双人交通台脱口秀，聊聊最近有趣的城市新闻，节奏轻松自然带笑声。",
    icon: Mic,
  },
  audiobook: {
    label: "有声小说",
    desc: "长篇连载 · 统一音色 · 广播级响度",
    placeholder:
      "粘贴一章小说正文，或写一段开篇梗概…\n例如：江南古镇雨夜，旧书店推门进来一位撑油纸伞的陌生客人。",
    icon: BookOpen,
  },
  video_dubbing: {
    label: "视频配音",
    desc: "解说口播 · 参考视频对口型精剪",
    placeholder:
      "粘贴解说词或脚本，或描述要配的视频风格…\n例如：30 秒科技新品开箱旁白，干脆利落有节奏感。",
    icon: Clapperboard,
  },
};

const SAMPLE_BRIEFS: Record<ProjectMode, string> = {
  radio_drama:
    "【雨夜钟表铺】\n林夏：陈队，茶水凉透了，死亡时间绝不会晚于九点四十五分。\n陈默：有意思，那九点五十九分的语音是谁发的？",
  radio_program:
    "【晚高峰城市资讯】\n主播：各位听众早上好，欢迎收听今天的早间资讯。\n搭档：先来看今天大家最关心的地铁新线和周末天气。",
  audiobook:
    "旁白：深夜的海风吹过迷雾灯塔，远方传来低沉的汽笛声。\n林默：快把舱门锁好，风暴比预报来得更快！",
  video_dubbing:
    "旁白：三十秒带你掌握广播级声音制作流程，从稿件到成片一气呵成。",
};

const STYLE_OPTIONS = [
  { value: "", label: "自动识别风格" },
  { value: "悬疑紧张", label: "悬疑 / 紧张" },
  { value: "沉稳新闻", label: "沉稳 / 新闻" },
  { value: "轻松脱口秀", label: "轻松 / 脱口秀" },
  { value: "温情治愈", label: "温情 / 治愈" },
] as const;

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

function estimateDurationLabel(raw: string): string {
  const chars = raw.replace(/\s+/g, "").length;
  if (chars === 0) return "预估 02:30";
  const sec = Math.max(8, Math.round(chars / 4.2));
  const mm = String(Math.floor(sec / 60)).padStart(2, "0");
  const ss = String(sec % 60).padStart(2, "0");
  return `预估 ${mm}:${ss}`;
}

function deriveProjectProgress(proj: Project): {
  pct: number;
  statusLabel: string;
  barCls: string;
} {
  const stage = proj.latest_stage ?? "draft";
  const latestEp = proj.episodes[proj.episodes.length - 1] ?? proj.episodes[0];
  if (stage === "final") {
    return { pct: 100, statusLabel: "已定稿 · 可交付", barCls: "bg-emerald-400" };
  }
  if (stage === "review_1" || stage === "review_2" || stage === "review_3") {
    return { pct: 82, statusLabel: "三审流转中", barCls: "bg-cyan-400" };
  }
  if (latestEp?.has_timeline) {
    return { pct: 64, statusLabel: "可进入多轨精剪", barCls: "bg-cyan-400" };
  }
  return { pct: 28, statusLabel: "草稿制作中", barCls: "bg-cyan-400/80" };
}

export function StudioHomeWorkspace() {
  const router = useRouter();
  const { currentUser: authUser, activeProjectId, activeEpisodeId, setActiveSelection } = useVoxStore();

  const [projects, setProjects] = useState<Project[]>([]);
  const [jobs, setJobs] = useState<AsyncJobDTO[]>([]);
  const [lockMap, setLockMap] = useState<Record<string, EpisodeLockInfo>>({});
  const [loading, setLoading] = useState(true);

  const [selectedMode, setSelectedMode] = useState<ProjectMode>("radio_drama");
  const [styleMood, setStyleMood] = useState("");
  const [briefInput, setBriefInput] = useState("");
  const [briefBusy, setBriefBusy] = useState(false);
  const [briefError, setBriefError] = useState<string | null>(null);
  const [createOpen, setCreateOpen] = useState(false);

  const loadData = useCallback(async () => {
    setLoading(true);
    try {
      const [projList, jobList] = await Promise.all([
        api.listProjects().catch(() => [] as Project[]),
        api.listJobs({ limit: 6 }).catch(() => [] as AsyncJobDTO[]),
      ]);
      setProjects(projList);
      setJobs(jobList);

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

  const activeJobs = useMemo(
    () => jobs.filter((j) => j.status === "queued" || j.status === "running"),
    [jobs],
  );

  const lineCount = useMemo(() => Math.max(5, briefInput.split("\n").length), [briefInput]);
  const detectLabel = useMemo(() => {
    const trimmed = briefInput.trim();
    if (!trimmed) return "";
    const lines = trimmed.split("\n").length;
    if (lines === 1 && trimmed.length <= 40) return "一句话灵感";
    return `现成稿件 · ${lines} 行`;
  }, [briefInput]);

  const roleLabel = ROLE_LABELS[authUser?.role ?? "super_admin"] ?? authUser?.role ?? "成员";
  const activeModeMeta = MODE_META[selectedMode];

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

  const handleCreateBlankManual = async () => {
    if (briefBusy) return;
    setBriefBusy(true);
    setBriefError(null);
    try {
      const d = new Date();
      const stamp = `${String(d.getMonth() + 1).padStart(2, "0")}/${String(d.getDate()).padStart(2, "0")}`;
      const label = MODE_META[selectedMode].label;
      const created = await api.createProject({
        title: `未命名${label} ${stamp}`,
        mode: selectedMode,
        description: "手动创建空白工程（支持纯人工全流程，也可随时在中途调用 AI 能力）",
        initial_episode_title: "第 1 集",
      });
      const epId = created.episodes[0]?.episode_id ?? "";
      setActiveSelection(created.project_id, epId);
      router.push(
        epId
          ? `/script?projectId=${encodeURIComponent(created.project_id)}&episodeId=${encodeURIComponent(epId)}&manual=1`
          : "/projects",
      );
    } catch (err) {
      setBriefError(err instanceof Error ? err.message : "创建空白剧集失败");
    } finally {
      setBriefBusy(false);
    }
  };

  const handleStartCreation = async (e: React.FormEvent) => {
    e.preventDefault();
    const raw = briefInput.trim();
    if (!raw || briefBusy) return;
    setBriefBusy(true);
    setBriefError(null);
    const promptToSend = styleMood ? `【风格氛围：${styleMood}】\n${raw}` : raw;
    try {
      const res = await api.agentQuickStart({
        prompt: promptToSend,
        mode: selectedMode,
        auto_generate_canvas: true,
      });
      const st = useVoxStore.getState();
      setActiveSelection(res.project_id, res.episode_id);
      if (res.auto_start && res.auto_start_prompt) {
        st.setActiveAgentSessionId(res.session_id);
        st.setPendingAutoStart({
          sessionId: res.session_id,
          episodeId: res.episode_id,
          prompt: res.auto_start_prompt,
        });
        st.setAiSplittingEpisodeId(res.episode_id);
        st.setAiPanelOpen(true);
        try {
          window.sessionStorage.setItem(
            `voxstudio.autostart.${res.session_id}`,
            JSON.stringify({ episodeId: res.episode_id, prompt: res.auto_start_prompt }),
          );
        } catch {
          // ignore storage errors
        }
        router.push(res.script_url);
      } else {
        router.push(res.canvas_url);
      }
    } catch (err) {
      setBriefError(err instanceof Error ? err.message : "启动失败，请稍后重试");
    } finally {
      setBriefBusy(false);
    }
  };

  const hasAlerts = reviewItems.length > 0 || lockedEntries.length > 0;

  return (
    <div className="mx-auto max-w-5xl space-y-7 pb-10">
      {/* Studio Page Header */}
      <header className="flex flex-wrap items-end justify-between gap-4 pt-1">
        <div className="space-y-1">
          <div className="flex items-center gap-2.5">
            <h1 className="text-2xl font-bold tracking-tight text-white">声音创作台</h1>
            <span className="rounded-md bg-cyan-500/12 px-2 py-0.5 text-[10px] font-medium text-cyan-300 ring-1 ring-cyan-400/25">
              {roleLabel}
            </span>
          </div>
          <p className="text-xs text-slate-400">
            广播剧 · 广播节目 · 有声小说 · 视频配音 · AI 辅助制作与多轨精剪
          </p>
        </div>

        {resumeTarget && (
          <button
            type="button"
            onClick={handleContinueLast}
            className="inline-flex h-8 items-center gap-1.5 rounded-lg border border-[#243248] bg-[#101724] px-3 text-xs font-medium text-slate-200 transition hover:border-cyan-400/50 hover:text-white"
          >
            <Play className="h-3 w-3 fill-current text-cyan-400" />
            <span className="max-w-[220px] truncate">继续上次：《{resumeTarget.project.title}》</span>
          </button>
        )}
      </header>

      {/* Hero Broadcast Creation Console (Line-Numbered Script / Idea Box) */}
      <section className="relative overflow-hidden rounded-2xl border border-[#1e293b] bg-[#101724] p-5 shadow-[0_18px_50px_rgba(0,0,0,0.45)]">
        <div
          className="pointer-events-none absolute -top-24 left-1/3 h-48 w-[460px] opacity-20"
          style={{
            background: "radial-gradient(circle, rgba(34, 211, 238, 0.5), transparent 70%)",
          }}
        />
        <form onSubmit={(e) => void handleStartCreation(e)} className="relative space-y-4">
          {/* Segmented Mode Bar */}
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div
              role="tablist"
              aria-label="选择创作形态"
              className="flex flex-wrap items-center gap-1 rounded-xl border border-[#1e293b] bg-[#0a0f18] p-1"
            >
              {(Object.keys(MODE_META) as ProjectMode[]).map((mode) => {
                const meta = MODE_META[mode];
                const Icon = meta.icon;
                const active = selectedMode === mode;
                return (
                  <button
                    key={mode}
                    type="button"
                    role="tab"
                    aria-selected={active}
                    onClick={() => setSelectedMode(mode)}
                    className={`inline-flex h-8 items-center gap-1.5 rounded-lg px-3.5 text-xs font-medium transition ${
                      active
                        ? "bg-cyan-500/15 text-cyan-300 ring-1 ring-cyan-400/45 shadow-[0_0_12px_rgba(34,211,238,0.14)]"
                        : "text-slate-400 hover:bg-[#141c2c] hover:text-slate-100"
                    }`}
                  >
                    <Icon className="h-3.5 w-3.5" />
                    <span>{meta.label}</span>
                  </button>
                );
              })}
            </div>
            <span className="hidden text-[11px] text-slate-500 sm:inline">{activeModeMeta.desc}</span>
          </div>

          {/* Line-Numbered Script / Idea Editor Pane */}
          <div className="relative overflow-hidden rounded-xl border border-[#1c2638] bg-[#090e17] transition focus-within:border-cyan-400/60 focus-within:shadow-[0_0_0_1px_rgba(34,211,238,0.2)]">
            {detectLabel && (
              <span className="pointer-events-none absolute right-3 top-2.5 z-10 rounded bg-cyan-500/12 px-2 py-0.5 text-[10px] font-medium text-cyan-300 ring-1 ring-cyan-400/25">
                {detectLabel}
              </span>
            )}
            <div className="flex">
              <div
                aria-hidden="true"
                className="select-none border-r border-[#172030] bg-[#080c14] px-3 py-3 text-right font-mono text-[12px] leading-[1.7] text-slate-600"
              >
                {Array.from({ length: Math.min(lineCount, 12) }).map((_, i) => (
                  <div key={i}>{String(i + 1).padStart(2, "0")}</div>
                ))}
              </div>
              <textarea
                rows={5}
                value={briefInput}
                onChange={(e) => setBriefInput(e.target.value)}
                onKeyDown={(e) => {
                  if ((e.metaKey || e.ctrlKey) && e.key === "Enter") {
                    e.preventDefault();
                    void handleStartCreation(e);
                  }
                }}
                placeholder={activeModeMeta.placeholder}
                className="w-full resize-none bg-transparent px-3.5 py-3 font-sans text-[13px] leading-[1.7] text-slate-100 placeholder:text-slate-600 outline-none"
              />
            </div>
          </div>

          {/* Bottom Studio Quick-Param Bar */}
          <div className="flex flex-wrap items-center justify-between gap-2.5">
            <div className="flex flex-wrap items-center gap-2 text-[11px]">
              <select
                aria-label="风格氛围"
                value={styleMood}
                onChange={(e) => setStyleMood(e.target.value)}
                className="h-8 rounded-lg border border-[#243248] bg-[#0c1320] px-2.5 text-[11px] text-slate-200 outline-none transition hover:border-slate-500 focus:border-cyan-400"
              >
                {STYLE_OPTIONS.map((opt) => (
                  <option key={opt.value} value={opt.value} className="bg-[#0c1320]">
                    {opt.label}
                  </option>
                ))}
              </select>

              <span className="inline-flex h-8 items-center gap-1.5 rounded-lg border border-[#243248] bg-[#0c1320] px-2.5 font-mono text-[11px] text-slate-300">
                <Clock className="h-3.5 w-3.5 text-cyan-400/80" />
                {estimateDurationLabel(briefInput)}
              </span>

              <span className="hidden h-8 items-center gap-1 rounded-lg border border-[#243248] bg-[#0c1320] px-2.5 font-mono text-[10px] text-emerald-300/90 sm:inline-flex">
                <Zap className="h-3 w-3" />
                48kHz · 24bit
              </span>

              <button
                type="button"
                onClick={() => setBriefInput(SAMPLE_BRIEFS[selectedMode])}
                className="inline-flex h-8 items-center gap-1 rounded-lg border border-[#243248] bg-[#0c1320] px-2.5 text-[11px] text-cyan-300 transition hover:border-cyan-400/50 hover:text-cyan-200"
              >
                <Sparkles className="h-3 w-3" />
                <span>填入示例试跑</span>
              </button>

              <button
                type="button"
                onClick={() => {
                  try {
                    if (briefInput.trim()) {
                      window.sessionStorage.setItem("voxstudio.pending.brief", briefInput.trim());
                    }
                  } catch {
                    // ignore storage errors
                  }
                  setCreateOpen(true);
                }}
                className="inline-flex h-8 items-center gap-1.5 rounded-lg border border-transparent px-2 text-[11px] text-slate-400 transition hover:border-[#243248] hover:bg-[#0c1320] hover:text-slate-100"
              >
                <SlidersHorizontal className="h-3.5 w-3.5" />
                <span>更多设置</span>
              </button>
            </div>

            <div className="flex flex-wrap items-center gap-2">
              <button
                type="button"
                disabled={briefBusy}
                onClick={() => void handleCreateBlankManual()}
                className="inline-flex h-9 items-center gap-1.5 rounded-lg border border-[#243248] bg-[#0c1320] px-3.5 text-xs font-medium text-slate-200 transition hover:border-cyan-400/50 hover:text-white disabled:opacity-45"
                title="直接创建空白工程并手动写稿、上传、录音或拖拽音效；全程不强制 AI，中途随时可按需调用 AI 制作人或配音"
              >
                <SlidersHorizontal className="h-3.5 w-3.5 text-slate-400" />
                <span>新建空白剧集（手动起步）</span>
              </button>
              <button
                type="submit"
                disabled={!briefInput.trim() || briefBusy}
                className="inline-flex h-9 items-center gap-1.5 rounded-lg bg-cyan-400 px-5 text-xs font-semibold text-slate-950 shadow-[0_0_20px_rgba(34,211,238,0.28)] transition hover:bg-cyan-300 disabled:opacity-45 disabled:shadow-none"
              >
                <Sparkles className="h-3.5 w-3.5" />
                <span>{briefBusy ? "正在排布初版…" : "开始创作"}</span>
              </button>
            </div>
          </div>

          {briefError && <div className="text-[11px] text-rose-300">{briefError}</div>}
        </form>
      </section>

      {/* Active Background Jobs Strip (ONLY visible when running/queued) */}
      {activeJobs.length > 0 && (
        <section className="rounded-xl border border-cyan-500/25 bg-cyan-500/[0.06] px-4 py-3">
          <div className="mb-2 flex items-center gap-1.5 text-xs font-medium text-cyan-200">
            <Activity className="h-3.5 w-3.5 animate-pulse" />
            <span>正在后台处理 ({activeJobs.length})</span>
          </div>
          <div className="space-y-2">
            {activeJobs.map((job) => (
              <div key={job.job_id} className="space-y-1 text-[11px]">
                <div className="flex items-center justify-between text-slate-200">
                  <span>{JOB_TYPE_LABEL[job.job_type] ?? job.job_type}</span>
                  <span className="font-mono text-cyan-300">{job.progress_pct}%</span>
                </div>
                <div className="h-1 w-full overflow-hidden rounded-full bg-[#1a2434]">
                  <div
                    className="h-full rounded-full bg-cyan-400 transition-all"
                    style={{ width: `${Math.max(5, Math.min(100, job.progress_pct))}%` }}
                  />
                </div>
              </div>
            ))}
          </div>
        </section>
      )}

      {/* Poster-Style Recent Projects Grid */}
      <section className="space-y-3.5">
        <div className="flex items-center justify-between">
          <h2 className="text-xs font-semibold tracking-wider text-slate-400">
            最近作品{recentProjects.length > 0 ? ` · ${recentProjects.length} 个活跃` : ""}
          </h2>
          <Link
            href="/projects"
            className="inline-flex items-center gap-1 text-xs font-medium text-cyan-400 transition hover:text-cyan-300"
          >
            <span>查看全部</span>
            <ArrowRight className="h-3.5 w-3.5" />
          </Link>
        </div>

        {loading && recentProjects.length === 0 ? (
          <div className="grid grid-cols-1 gap-4 sm:grid-cols-2 lg:grid-cols-4">
            {[0, 1, 2, 3].map((idx) => (
              <div
                key={idx}
                className="h-52 animate-pulse rounded-xl border border-[#1e293b] bg-[#101724]"
              />
            ))}
          </div>
        ) : recentProjects.length === 0 ? (
          <div className="rounded-xl border border-dashed border-[#243248] bg-[#0e1420] py-10 text-center text-xs text-slate-500">
            暂无作品，在上方输入一句灵感或粘贴稿件即可开始。
          </div>
        ) : (
          <div className="grid grid-cols-1 gap-4 sm:grid-cols-2 lg:grid-cols-4">
            {recentProjects.map((proj) => {
              const modeMeta = MODE_META[proj.mode];
              const latestEp = proj.episodes[proj.episodes.length - 1] ?? proj.episodes[0];
              const epId = latestEp?.episode_id ?? "";
              const targetPath = latestEp?.has_timeline ? "/timeline" : "/script";
              const prog = deriveProjectProgress(proj);
              return (
                <button
                  key={proj.project_id}
                  type="button"
                  onClick={() => {
                    setActiveSelection(proj.project_id, epId);
                    router.push(
                      epId
                        ? `${targetPath}?projectId=${encodeURIComponent(proj.project_id)}&episodeId=${encodeURIComponent(epId)}`
                        : "/projects",
                    );
                  }}
                  className="group overflow-hidden rounded-xl border border-[#1e293b] bg-[#101724] text-left shadow-lg transition hover:-translate-y-0.5 hover:border-cyan-400/55 hover:shadow-[0_12px_30px_rgba(0,0,0,0.45)]"
                >
                  <ProjectCoverArt
                    projectId={proj.project_id}
                    title={proj.title}
                    mode={proj.mode}
                    coverUrl={proj.cover_url}
                    coverPreset={proj.cover_preset}
                    size="banner"
                  />
                  <div className="space-y-2 p-3.5">
                    <div>
                      <div className="truncate text-sm font-semibold text-white group-hover:text-cyan-100">
                        {proj.title}
                      </div>
                      <div className="mt-0.5 truncate text-[11px] text-slate-400">
                        {latestEp ? `EP${latestEp.episode_number} · ` : ""}
                        {modeMeta.label}
                        {proj.episode_count && proj.episode_count > 1 ? ` · ${proj.episode_count} 集` : ""}
                      </div>
                    </div>

                    <div className="space-y-1.5 pt-0.5">
                      <div className="h-1.5 w-full overflow-hidden rounded-full bg-[#1a2434]">
                        <div
                          className={`h-full rounded-full transition-all ${prog.barCls}`}
                          style={{ width: `${prog.pct}%` }}
                        />
                      </div>
                      <div className="flex items-center justify-between gap-2 text-[10px] text-slate-400">
                        <span className="truncate">{prog.statusLabel}</span>
                        <span className="shrink-0 font-mono text-slate-500">
                          {formatDateShort(proj.updated_at).split(" ")[0]}
                        </span>
                      </div>
                    </div>
                  </div>
                </button>
              );
            })}
          </div>
        )}
      </section>

      {/* Conditional Pending Reviews & Edit Locks (hidden when empty) */}
      {hasAlerts && (
        <section className="rounded-xl border border-[#1e293b] bg-[#101724] p-4">
          <div className="mb-3 flex items-center justify-between">
            <h3 className="flex items-center gap-1.5 text-xs font-semibold text-slate-200">
              <ClipboardCheck className="h-4 w-4 text-cyan-400" />
              <span>待我审核与协作中</span>
            </h3>
            <span className="text-[10px] text-slate-500">
              {reviewItems.length} 待审 · {lockedEntries.length} 编辑中
            </span>
          </div>
          <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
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
                    <div className="truncate font-medium text-slate-200">
                      {project.title} · {episodeTitle}
                    </div>
                    <div className="text-[10px] text-amber-300/90">
                      {lock.display_name} 正在编辑
                    </div>
                  </div>
                </div>
                <ArrowRight className="h-3.5 w-3.5 shrink-0 text-slate-500" />
              </Link>
            ))}

            {reviewItems.slice(0, 6).map(({ project, episode }) => {
              const isMine = authUser?.role === episode.review_stage;
              return (
                <Link
                  key={`rev-${episode.episode_id}`}
                  href={`/review?projectId=${encodeURIComponent(project.project_id)}&episodeId=${encodeURIComponent(episode.episode_id)}`}
                  onClick={() => setActiveSelection(project.project_id, episode.episode_id)}
                  className={`flex items-center justify-between gap-2 rounded-lg border px-3 py-2 text-xs transition ${
                    isMine
                      ? "border-cyan-500/35 bg-cyan-500/[0.08] hover:border-cyan-400/55"
                      : "border-[#1e293b] bg-[#0b111c] hover:border-[#2e3d56]"
                  }`}
                >
                  <div className="min-w-0">
                    <div className="truncate font-medium text-slate-200">
                      {project.title} · {episode.title}
                    </div>
                    <div className="text-[10px] text-slate-500">
                      更新于 {formatDateShort(episode.updated_at)}
                    </div>
                  </div>
                  <span className="shrink-0 rounded bg-cyan-500/15 px-2 py-0.5 text-[10px] text-cyan-300">
                    待审核
                  </span>
                </Link>
              );
            })}
          </div>
        </section>
      )}

      <ProjectCreateModal
        open={createOpen}
        defaultMode={selectedMode}
        onClose={() => setCreateOpen(false)}
        onSubmit={handleCreateSubmit}
      />
    </div>
  );
}
