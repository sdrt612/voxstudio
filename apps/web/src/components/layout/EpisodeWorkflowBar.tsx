"use client";

import type { Project } from "@voxstudio/contracts";
import {
  AlertCircle,
  ArrowLeft,
  Bot,
  Check,
  ClipboardCheck,
  FileText,
  ListChecks,
  Loader2,
  Lock,
  SlidersHorizontal,
  Workflow,
} from "lucide-react";
import { useRouter } from "next/navigation";
import { useState } from "react";

import { PlanMarkdownView } from "@/components/agent/PlanMarkdownView";
import { useVoxStore } from "@/lib/store";
import type { AutoSaveStatus } from "@/lib/useAutoSave";

export type EpisodeStepKey = "script" | "canvas" | "timeline" | "review";

interface StepDef {
  id: "write" | "timeline" | "review";
  num: string;
  label: string;
  path: string;
  match: EpisodeStepKey[];
  icon: typeof FileText;
}

const STEPS: StepDef[] = [
  { id: "write", num: "①", label: "写稿与配音", path: "/script", match: ["script", "canvas"], icon: FileText },
  { id: "timeline", num: "②", label: "多轨精剪", path: "/timeline", match: ["timeline"], icon: SlidersHorizontal },
  { id: "review", num: "③", label: "审片与导出", path: "/review", match: ["review"], icon: ClipboardCheck },
];

export interface EpisodeWorkflowBarProps {
  activeStep: EpisodeStepKey;
  projects: Project[];
  projectId: string;
  episodeId: string;
  onSelectProject: (projectId: string, nextEpisodeId: string) => void;
  onSelectEpisode: (episodeId: string) => void;
  saveStatus?: AutoSaveStatus;
  saveError?: string | null;
  onRetrySave?: () => void;
  onBeforeNavigate?: () => Promise<unknown> | unknown;
  lockedByName?: string | null;
  onTakeoverLock?: () => Promise<unknown> | unknown;
  rightSlot?: React.ReactNode;
}

export function EpisodeWorkflowBar({
  activeStep,
  projects,
  projectId,
  episodeId,
  onSelectProject,
  onSelectEpisode,
  saveStatus = "idle",
  saveError,
  onRetrySave,
  onBeforeNavigate,
  lockedByName,
  onTakeoverLock,
  rightSlot,
}: EpisodeWorkflowBarProps) {
  const router = useRouter();
  const [planOpen, setPlanOpen] = useState(false);
  const aiPanelOpen = useVoxStore((s) => s.aiPanelOpen);
  const setAiPanelOpen = useVoxStore((s) => s.setAiPanelOpen);
  const currentProject = projects.find((p) => p.project_id === projectId) ?? null;

  const navigate = async (href: string) => {
    try {
      await onBeforeNavigate?.();
    } catch {
      // Allow navigation even if flush surfaced a retryable warning
    }
    router.push(href);
  };

  const buildStepHref = (path: string) => {
    if (!projectId) return path;
    const qs = new URLSearchParams();
    qs.set("projectId", projectId);
    if (episodeId) qs.set("episodeId", episodeId);
    return `${path}?${qs.toString()}`;
  };

  return (
    <header className="flex h-11 shrink-0 items-center justify-between gap-2 overflow-x-auto border-b border-[#1e293b] bg-[#0c121d] px-3 [scrollbar-width:none] [&::-webkit-scrollbar]:hidden">
      {/* Left: Back to Portfolio + Compact Project / Episode Pill */}
      <div className="flex min-w-0 shrink-0 items-center gap-2">
        <button
          type="button"
          onClick={() => void navigate("/projects")}
          className="inline-flex h-7 shrink-0 items-center gap-1 rounded-md px-2 text-[11px] font-medium text-zinc-400 transition hover:bg-[#1e2129] hover:text-zinc-100"
          title="返回作品集"
        >
          <ArrowLeft className="h-3.5 w-3.5" />
          <span className="hidden xl:inline">作品集</span>
        </button>

        {projects.length > 0 && (
          <div className="flex min-w-0 items-center gap-1 rounded-md border border-[#252934] bg-[#0e0f12] px-1.5 py-0.5">
            <select
              aria-label="切换项目"
              className="max-w-[116px] truncate bg-transparent text-[11px] font-medium text-zinc-200 outline-none"
              value={projectId}
              onChange={(e) => {
                const nextProj = projects.find((item) => item.project_id === e.target.value);
                onSelectProject(e.target.value, nextProj?.episodes[0]?.episode_id ?? "");
              }}
            >
              {projects.map((p) => (
                <option key={p.project_id} value={p.project_id} className="bg-[#14161b]">
                  {p.title}
                </option>
              ))}
            </select>
            <span className="text-zinc-600">/</span>
            <select
              aria-label="切换剧集"
              className="max-w-[112px] truncate bg-transparent text-[11px] text-zinc-400 outline-none"
              value={episodeId}
              onChange={(e) => onSelectEpisode(e.target.value)}
            >
              {(currentProject?.episodes ?? []).map((ep) => (
                <option key={ep.episode_id} value={ep.episode_id} className="bg-[#14161b]">
                  EP{ep.episode_number} · {ep.title}
                </option>
              ))}
            </select>
          </div>
        )}
      </div>

      {/* Center: Single-Episode 3-Step Workflow Strip + Step 1 View Switcher */}
      <div className="flex shrink-0 items-center gap-2">
        <nav aria-label="单集创作流程" className="flex shrink-0 items-center gap-0.5 rounded-lg border border-[#252934] bg-[#0e0f12] p-0.5">
          {STEPS.map((st, idx) => {
            const Icon = st.icon;
            const isActive = st.match.includes(activeStep);
            return (
              <div key={st.id} className="flex items-center">
                <button
                  type="button"
                  onClick={() => {
                    if (!isActive) void navigate(buildStepHref(st.path));
                  }}
                  className={`inline-flex h-7 items-center gap-1 rounded-md px-2.5 text-[11px] font-medium transition whitespace-nowrap ${
                    isActive
                      ? "bg-cyan-500/15 text-cyan-300 ring-1 ring-cyan-400/40"
                      : "text-slate-400 hover:bg-[#141d2e] hover:text-slate-100"
                  }`}
                >
                  <span className={isActive ? "text-sky-300" : "text-zinc-500"}>{st.num}</span>
                  <Icon className="hidden h-3 w-3 sm:inline" />
                  <span>{st.label}</span>
                </button>
                {idx < STEPS.length - 1 && (
                  <span className="px-0.5 text-[10px] text-zinc-700">›</span>
                )}
              </div>
            );
          })}
        </nav>

        {(activeStep === "script" || activeStep === "canvas") && (
          <div
            role="group"
            aria-label="切换写稿视图"
            className="flex shrink-0 items-center rounded-lg border border-[#252934] bg-[#0e0f12] p-0.5 text-[11px]"
          >
            <button
              type="button"
              onClick={() => {
                if (activeStep !== "script") void navigate(buildStepHref("/script"));
              }}
              className={`inline-flex h-7 items-center gap-1 rounded-md px-2 font-medium transition whitespace-nowrap ${
                activeStep === "script"
                  ? "bg-[#232836] text-white shadow-sm"
                  : "text-zinc-400 hover:text-zinc-200"
              }`}
            >
              <FileText className="h-3 w-3" />
              <span>文字视图</span>
            </button>
            <button
              type="button"
              onClick={() => {
                if (activeStep !== "canvas") void navigate(buildStepHref("/canvas"));
              }}
              className={`inline-flex h-7 items-center gap-1 rounded-md px-2 font-medium transition whitespace-nowrap ${
                activeStep === "canvas"
                  ? "bg-[#232836] text-white shadow-sm"
                  : "text-zinc-400 hover:text-zinc-200"
              }`}
            >
              <Workflow className="h-3 w-3" />
              <span>画布视图</span>
            </button>
          </div>
        )}
      </div>

      {/* Right: Soft Lock / Subtle Auto-Save Status + Page-Specific Primary Actions */}
      <div className="flex min-w-0 shrink-0 items-center gap-2">
        {lockedByName && (
          <div className="inline-flex items-center gap-1.5 rounded-md border border-amber-500/45 bg-amber-500/15 px-2 py-0.5 text-[10px] text-amber-200">
            <Lock className="h-3 w-3 shrink-0" />
            <span className="whitespace-nowrap">{lockedByName}正在编辑 · 只读</span>
            {onTakeoverLock && (
              <button
                type="button"
                onClick={() => void onTakeoverLock()}
                className="rounded bg-amber-400/25 px-1.5 py-0.5 font-medium text-amber-100 hover:bg-amber-400/40"
              >
                申请接管
              </button>
            )}
          </div>
        )}
        {!lockedByName && saveStatus === "saving" && (
          <span className="hidden items-center gap-1 text-[10px] text-zinc-400 md:inline-flex">
            <Loader2 className="h-3 w-3 animate-spin" />
            保存中…
          </span>
        )}
        {saveStatus === "dirty" && (
          <span className="hidden text-[10px] text-zinc-500 md:inline">待保存…</span>
        )}
        {saveStatus === "saved" && (
          <span className="hidden items-center gap-0.5 text-[10px] text-zinc-500 md:inline-flex">
            <Check className="h-3 w-3 text-emerald-500/80" />
            已保存
          </span>
        )}
        {saveStatus === "error" && (
          <button
            type="button"
            onClick={onRetrySave}
            title={saveError ?? "自动保存失败，点击重试"}
            className="inline-flex items-center gap-1 rounded border border-rose-500/40 bg-rose-500/15 px-1.5 py-0.5 text-[10px] text-rose-300 hover:bg-rose-500/25"
          >
            <AlertCircle className="h-3 w-3" />
            重试保存
          </button>
        )}
        {episodeId && (
          <button
            type="button"
            onClick={() => setPlanOpen((v) => !v)}
            className={`inline-flex h-7 shrink-0 items-center gap-1 rounded-md border px-2 text-[11px] font-medium transition ${
              planOpen
                ? "border-cyan-400/50 bg-cyan-500/15 text-cyan-200"
                : "border-[#252934] bg-[#0e0f12] text-zinc-300 hover:border-cyan-500/40 hover:text-white"
            }`}
            title="打开或编辑本集制作清单 (plan.md)"
          >
            <ListChecks className="h-3.5 w-3.5" />
            <span className="hidden lg:inline">制作清单</span>
          </button>
        )}
        <button
          type="button"
          onClick={() => setAiPanelOpen(!aiPanelOpen)}
          className={`inline-flex h-7 shrink-0 items-center gap-1 rounded-md border px-2 text-[11px] font-medium transition ${
            aiPanelOpen
              ? "border-violet-400/60 bg-violet-500/20 text-violet-100"
              : "border-[#252934] bg-[#0e0f12] text-zinc-300 hover:border-violet-500/40 hover:text-white"
          }`}
          title="打开/收起 AI 制作人面板 (Ctrl/Cmd + K)"
        >
          <Bot className="h-3.5 w-3.5 text-cyan-400" />
          <span className="hidden lg:inline">AI 制作人</span>
        </button>
        {rightSlot}
      </div>
      {planOpen && episodeId && (
        <div className="fixed bottom-0 right-0 top-11 z-40 w-[340px] shadow-2xl">
          <PlanMarkdownView episodeId={episodeId} onClose={() => setPlanOpen(false)} />
        </div>
      )}
    </header>
  );
}
