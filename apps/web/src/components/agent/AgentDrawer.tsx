"use client";

import type {
  AgentApproval,
  AgentMessage,
  AgentSession,
  AgentSessionMode,
} from "@voxstudio/contracts";
import {
  Bot,
  Check,
  ChevronDown,
  ChevronRight,
  GitBranch,
  HardDrive,
  Loader2,
  Paperclip,
  Plug,
  Plus,
  RotateCcw,
  Send,
  Sparkles,
  Square,
  Terminal,
  Undo2,
  X,
} from "lucide-react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";

import { MiniWaveformPlayer } from "@/components/audio/MiniWaveformPlayer";
import { api, type AsyncJobDTO } from "@/lib/api";
import { useVoxStore } from "@/lib/store";
import type { SandboxStatus } from "@voxstudio/contracts";

import { ApprovalCard } from "./ApprovalCard";
import { PlanCard, type PlanCardData } from "./PlanCard";
import { getToolHumanMeta } from "./toolLabels";

interface AudioOutputCardData {
  media_asset_id: string;
  preview_url: string;
  duration_ms: number;
  output_path?: string | null;
  label?: string;
}

interface SandboxRunItem {
  run_id: string;
  background?: boolean;
  status: string;
  command?: string;
}

export interface SelectedNodeChip {
  id: string;
  label: string;
  locked?: boolean;
}

interface SuggestedAction {
  label: string;
  prompt: string;
  mode?: AgentSessionMode;
}

const QUICK_PROMPTS = [
  "一键铺开全剧画布",
  "补齐本集缺失配音",
  "查一首悬疑配乐挂到第 1 场",
  "语气压低一点，加远处警笛声",
  "同步进多轨时间轴",
] as const;

export function AgentDrawer({
  open,
  onClose,
  projectId,
  episodeId,
  initialSessionId,
  selectedNodes,
  selectedClipIds = [],
  playheadMs,
  activeRoute,
  onCanvasPatched,
  onEpisodeRestored,
  onActiveJobsChange,
  onAuditionSelection,
}: {
  open: boolean;
  onClose: () => void;
  projectId: string;
  episodeId: string;
  initialSessionId?: string | null;
  selectedNodes: SelectedNodeChip[];
  selectedClipIds?: string[];
  playheadMs?: number;
  activeRoute?: string;
  onCanvasPatched: (changedNodeIds: string[], skippedLocked: string[]) => void;
  onEpisodeRestored: () => Promise<void> | void;
  onActiveJobsChange?: (jobs: AsyncJobDTO[]) => void;
  onAuditionSelection?: () => void;
}) {
  const {
    notifyWorkspaceUpdated,
    pendingAutoStart,
    setPendingAutoStart,
    setAiSplittingEpisodeId,
  } = useVoxStore();
  const autoStartedRef = useRef<Set<string>>(new Set());
  const [sandboxStatus, setSandboxStatus] = useState<SandboxStatus | null>(null);
  const [attachedAssets, setAttachedAssets] = useState<Array<{ id: string; name: string }>>([]);
  const [dragActive, setDragActive] = useState(false);
  const [expandedRuns, setExpandedRuns] = useState<Set<string>>(() => new Set());
  const [runLogs, setRunLogs] = useState<Record<string, { lines: string[]; status: string; progress: number }>>({});
  const [applyingAssetId, setApplyingAssetId] = useState<string | null>(null);
  const [applyNotice, setApplyNotice] = useState<string | null>(null);
  const [sessions, setSessions] = useState<AgentSession[]>([]);
  const [activeSession, setActiveSession] = useState<AgentSession | null>(null);
  const [branchMessages, setBranchMessages] = useState<AgentMessage[]>([]);
  const [allMessages, setAllMessages] = useState<AgentMessage[]>([]);
  const [approvals, setApprovals] = useState<AgentApproval[]>([]);
  const [jobs, setJobs] = useState<AsyncJobDTO[]>([]);

  const [mode, setMode] = useState<AgentSessionMode>("plan");
  const [input, setInput] = useState("");
  const [steerInput, setSteerInput] = useState("");
  const [running, setRunning] = useState(false);
  const [streamingNote, setStreamingNote] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [mcpInfoOpen, setMcpInfoOpen] = useState(false);
  const [forkParentId, setForkParentId] = useState<string | null>(null);
  const [expandedDetails, setExpandedDetails] = useState<Set<string>>(() => new Set());

  const feedEndRef = useRef<HTMLDivElement | null>(null);
  const abortRef = useRef<AbortController | null>(null);

  const loadSessionDetail = useCallback(
    async (sessionId: string) => {
      const detail = await api.getAgentSessionDetail(sessionId);
      setActiveSession(detail.session);
      setMode(detail.session.mode);
      setAllMessages(detail.messages);
      setBranchMessages(detail.branch_messages);
      setApprovals(detail.approvals);
      const jobList = (detail.active_jobs ?? []) as unknown as AsyncJobDTO[];
      setJobs(jobList);
      onActiveJobsChange?.(jobList);
    },
    [onActiveJobsChange],
  );

  const bootstrapSessions = useCallback(async () => {
    if (!episodeId) return;
    setError(null);
    try {
      const list = await api.listAgentSessions({ project_id: projectId, episode_id: episodeId, limit: 20 });
      setSessions(list);
      const preferred =
        (initialSessionId && list.find((s) => s.session_id === initialSessionId)) || list[0];
      if (preferred) {
        await loadSessionDetail(preferred.session_id);
      } else {
        const created = await api.createAgentSession({
          project_id: projectId,
          episode_id: episodeId,
          title: "AI 副导演会话",
          mode: "plan",
        });
        setSessions([created]);
        await loadSessionDetail(created.session_id);
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : "加载 AI 会话失败");
    }
  }, [episodeId, projectId, initialSessionId, loadSessionDetail]);

  useEffect(() => {
    if (open && episodeId) {
      void bootstrapSessions();
    }
    if (open) {
      void api.getSandboxStatus().then(setSandboxStatus).catch(() => undefined);
    }
  }, [open, episodeId, bootstrapSessions]);

  const subscribeRunLogs = useCallback(
    (runId: string) => {
      if (!activeSession) return;
      setRunLogs((prev) => ({
        ...prev,
        [runId]: prev[runId] ?? { lines: [], status: "running", progress: 10 },
      }));
      void api.streamSandboxRunLogs(activeSession.session_id, runId, (evt, data) => {
        setRunLogs((prev) => {
          const cur = prev[runId] ?? { lines: [], status: "running", progress: 10 };
          if (evt === "done") {
            return {
              ...prev,
              [runId]: {
                lines: cur.lines,
                status: String(data.status || "succeeded"),
                progress: 100,
              },
            };
          }
          const line = String(data.line || "").trim();
          return {
            ...prev,
            [runId]: {
              lines: line ? [...cur.lines.slice(-120), line] : cur.lines,
              status: String(data.status || cur.status),
              progress: Number(data.progress_pct ?? cur.progress),
            },
          };
        });
      });
    },
    [activeSession],
  );

  const handleApplyOutput = async (
    assetId: string,
    applyMode: "replace_clip" | "new_take" | "new_track",
  ) => {
    if (!activeSession || !episodeId) return;
    setApplyingAssetId(assetId);
    setApplyNotice(null);
    setError(null);
    try {
      const res = await api.applyAgentOutput(activeSession.session_id, {
        episode_id: episodeId,
        asset_id: assetId,
        mode: applyMode,
        target_node_id: selectedNodes[0]?.id ?? null,
        target_clip_id: selectedClipIds[0] ?? null,
        start_ms: typeof playheadMs === "number" ? Math.max(0, Math.round(playheadMs)) : 0,
      });
      notifyWorkspaceUpdated({
        changedNodeIds: res.changed_node_ids,
        changedClipIds: res.changed_clip_ids,
      });
      const label =
        applyMode === "new_take"
          ? "已存为新 Take（原 Take 1 已保留）"
          : applyMode === "replace_clip"
            ? "已替换当前片段（可一键撤销）"
            : "已作为新轨插入（可一键撤销）";
      setApplyNotice(label);
      window.setTimeout(() => setApplyNotice(null), 3500);
      await onEpisodeRestored();
    } catch (err) {
      setError(err instanceof Error ? err.message : "落轨失败");
    } finally {
      setApplyingAssetId(null);
    }
  };

  const handleDropIntoChat = async (files: FileList) => {
    const list = Array.from(files);
    for (const file of list) {
      if (/\.(wav|mp3|flac|m4a|ogg|aac)$/i.test(file.name)) {
        try {
          const fd = new FormData();
          fd.append("file", file);
          fd.append("name", file.name.replace(/\.[^.]+$/, "") || "附件音频");
          fd.append("kind", "dialogue_take");
          if (projectId) fd.append("project_id", projectId);
          const asset = await api.uploadMediaFile(fd);
          setAttachedAssets((prev) => [...prev, { id: asset.media_asset_id, name: asset.name }]);
        } catch (err) {
          setError(err instanceof Error ? err.message : "附件上传失败");
        }
      } else if (/\.(txt|md)$/i.test(file.name)) {
        const text = await file.text();
        setInput((prev) => (prev ? `${prev}\n${text.slice(0, 2000)}` : text.slice(0, 2000)));
      }
    }
  };

  useEffect(() => {
    feedEndRef.current?.scrollIntoView({ behavior: "smooth" });
  }, [branchMessages.length, streamingNote, approvals.length]);

  // Poll running background jobs non-blockingly so chat box stays usable
  useEffect(() => {
    const runningJobs = jobs.filter((j) => j.status === "queued" || j.status === "running");
    if (!open || runningJobs.length === 0) return;
    const timer = window.setInterval(() => {
      void Promise.all(
        runningJobs.map((j) => api.getJob(j.job_id).catch(() => j)),
      ).then((updated) => {
        const byId = new Map(updated.map((u) => [u.job_id, u]));
        let justFinished = false;
        setJobs((prev) => {
          const next = prev.map((item) => {
            const u = byId.get(item.job_id);
            if (u && (item.status === "queued" || item.status === "running") && (u.status === "succeeded" || u.status === "failed")) {
              justFinished = true;
            }
            return u ?? item;
          });
          onActiveJobsChange?.(next);
          return next;
        });
        if (justFinished) {
          void onEpisodeRestored();
        }
      });
    }, 1500);
    return () => window.clearInterval(timer);
  }, [jobs, open, onActiveJobsChange, onEpisodeRestored]);

  const approvalById = useMemo(
    () => new Map(approvals.map((a) => [a.approval_id, a])),
    [approvals],
  );

  const branchChildCounts = useMemo(() => {
    const counts = new Map<string, number>();
    for (const m of allMessages) {
      if (m.parent_id) {
        counts.set(m.parent_id, (counts.get(m.parent_id) ?? 0) + 1);
      }
    }
    return counts;
  }, [allMessages]);

  const toggleDetails = (messageId: string) => {
    setExpandedDetails((prev) => {
      const next = new Set(prev);
      if (next.has(messageId)) next.delete(messageId);
      else next.add(messageId);
      return next;
    });
  };

  const handleNewSession = async () => {
    if (!episodeId) return;
    setError(null);
    const created = await api.createAgentSession({
      project_id: projectId,
      episode_id: episodeId,
      title: `AI 副导演会话 #${sessions.length + 1}`,
      mode,
    });
    setSessions((prev) => [created, ...prev]);
    setForkParentId(null);
    await loadSessionDetail(created.session_id);
  };

  const handleModeSwitch = async (nextMode: AgentSessionMode) => {
    setMode(nextMode);
    if (!activeSession) return;
    try {
      const updated = await api.updateAgentSession(activeSession.session_id, { mode: nextMode });
      setActiveSession(updated);
    } catch {
      // keep optimistic mode for next request
    }
  };

  const sendMessage = async (textOverride?: string, modeOverride?: AgentSessionMode) => {
    const content = (textOverride ?? input).trim();
    if (!content || !activeSession || running) return;
    const effMode = modeOverride ?? mode;
    if (modeOverride) {
      setMode(modeOverride);
    }
    setInput("");
    setError(null);
    setRunning(true);
    setStreamingNote("正在思考…");

    const ctrl = new AbortController();
    abortRef.current = ctrl;
    const parentToSend = forkParentId ?? undefined;
    const attachmentsToSend = attachedAssets.map((a) => a.id);
    setForkParentId(null);
    setAttachedAssets([]);

    try {
      await api.streamAgentMessage(
        activeSession.session_id,
        {
          content,
          parent_id: parentToSend,
          selected_node_ids: selectedNodes.map((n) => n.id),
          selected_clip_ids: selectedClipIds,
          playhead_ms: typeof playheadMs === "number" ? Math.round(playheadMs) : null,
          active_route: activeRoute ?? null,
          attached_asset_ids: attachmentsToSend,
          mode: effMode,
        },
        (evt, data) => {
          if (evt === "turn_started" && data.user_message) {
            const um = data.user_message as unknown as AgentMessage;
            setBranchMessages((prev) => [...prev, um]);
          } else if (evt === "thinking") {
            setStreamingNote(effMode === "plan" ? "正在思考并整理方案…" : "正在思考并规划步骤…");
          } else if (evt === "tool_start") {
            setStreamingNote(getToolHumanMeta(String(data.name || "")).running);
          } else if (evt === "sandbox_log" && data.run_id) {
            const rid = String(data.run_id);
            if (data.background) subscribeRunLogs(rid);
          } else if (evt === "workspace_updated") {
            const cNodes = Array.isArray(data.changed_node_ids) ? (data.changed_node_ids as string[]) : [];
            const cClips = Array.isArray(data.changed_clip_ids) ? (data.changed_clip_ids as string[]) : [];
            setAiSplittingEpisodeId(null);
            notifyWorkspaceUpdated({
              changedNodeIds: cNodes,
              changedClipIds: cClips,
              planMd: typeof data.plan_md === "string" ? data.plan_md : undefined,
            });
          } else if (evt === "canvas_patch") {
            const changed = Array.isArray(data.changed_node_ids)
              ? (data.changed_node_ids as string[])
              : [];
            const skipped = Array.isArray(data.skipped_locked)
              ? (data.skipped_locked as string[])
              : [];
            if (changed.length > 0) {
              onCanvasPatched(changed, skipped);
            }
          } else if (evt === "approval_required") {
            const ap = data as unknown as AgentApproval;
            setApprovals((prev) => [...prev, ap]);
          } else if (evt === "job_started" && data.job_id) {
            void api.getJob(String(data.job_id)).then((j) => {
              setJobs((prev) => {
                const next = [j, ...prev.filter((x) => x.job_id !== j.job_id)];
                onActiveJobsChange?.(next);
                return next;
              });
            }).catch(() => undefined);
          } else if (evt === "error") {
            setError(String(data.detail || "对话执行异常"));
          }
        },
        ctrl.signal,
      );
      await loadSessionDetail(activeSession.session_id);
    } catch (err) {
      if ((err as Error)?.name !== "AbortError") {
        setError(err instanceof Error ? err.message : "发送失败");
      }
    } finally {
      abortRef.current = null;
      setRunning(false);
      setStreamingNote(null);
      setAiSplittingEpisodeId(null);
    }
  };

  // Auto-fire quick-start streaming script segmentation ONCE when landing with autostart=1
  const sendMessageRef = useRef(sendMessage);
  sendMessageRef.current = sendMessage;

  useEffect(() => {
    if (!open || !activeSession || running) return;
    const sid = activeSession.session_id;
    if (autoStartedRef.current.has(sid)) return;

    let promptToFire: string | null = null;
    if (pendingAutoStart && pendingAutoStart.sessionId === sid) {
      promptToFire = pendingAutoStart.prompt;
    } else if (typeof window !== "undefined") {
      try {
        const storedRaw = window.sessionStorage.getItem(`voxstudio.autostart.${sid}`);
        if (storedRaw) {
          const parsed = JSON.parse(storedRaw) as { prompt?: string };
          if (parsed?.prompt) promptToFire = parsed.prompt;
        }
      } catch {
        // ignore storage errors
      }
      if (!promptToFire) {
        const sp = new URLSearchParams(window.location.search);
        const urlSid = sp.get("agent_session") || sp.get("agentSessionId");
        if (sp.get("autostart") === "1" && (!urlSid || urlSid === sid)) {
          promptToFire =
            "请读取 raw_input.txt，按当前节目形态完成分场拆本与角色表提取，" +
            "严禁把剧名/时长/时间戳/音效标记拆成角色。" +
            "拆完后必须调用 validate_script_structure 自检，如有问题自行修正直至通过，" +
            "然后调用 apply_to_studio 落库并完成默认音色绑定与初始画布生成。";
        }
      }
    }

    if (!promptToFire) return;
    autoStartedRef.current.add(sid);
    setPendingAutoStart(null);
    setAiSplittingEpisodeId(episodeId || activeSession.episode_id || null);
    if (typeof window !== "undefined") {
      try {
        window.sessionStorage.removeItem(`voxstudio.autostart.${sid}`);
        const url = new URL(window.location.href);
        if (url.searchParams.has("autostart")) {
          url.searchParams.delete("autostart");
          window.history.replaceState({}, "", url.pathname + url.search + url.hash);
        }
      } catch {
        // ignore history errors
      }
    }
    void sendMessageRef.current(promptToFire, "execute");
  }, [open, activeSession, running, pendingAutoStart, setPendingAutoStart, setAiSplittingEpisodeId, episodeId]);

  const handleSteer = async (action: "steer" | "stop") => {
    if (!activeSession) return;
    if (action === "stop") {
      await api.steerAgentRun(activeSession.session_id, { action: "stop" }).catch(() => undefined);
      setStreamingNote("正在中止当前步骤…");
      return;
    }
    const msg = steerInput.trim();
    if (!msg) return;
    setSteerInput("");
    await api.steerAgentRun(activeSession.session_id, { action: "steer", message: msg }).catch(() => undefined);
    setStreamingNote(`已补充指令：「${msg.slice(0, 20)}」`);
  };

  const handleApprove = async (approvalId: string, decision: "approve" | "reject") => {
    if (!activeSession) return;
    setError(null);
    try {
      const res = await api.decideAgentApproval(approvalId, { decision });
      if (res.active_jobs && res.active_jobs.length > 0) {
        const jids = res.active_jobs.map((j) => String(j.job_id || "")).filter(Boolean);
        for (const jid of jids) {
          void api.getJob(jid).then((j) => {
            setJobs((prev) => {
              const next = [j, ...prev.filter((x) => x.job_id !== j.job_id)];
              onActiveJobsChange?.(next);
              return next;
            });
          }).catch(() => undefined);
        }
      }
      await loadSessionDetail(activeSession.session_id);
      if (decision === "approve") {
        await onEpisodeRestored();
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : "审批操作失败");
    }
  };

  const handleUndo = async (messageId: string) => {
    if (!activeSession) return;
    setError(null);
    try {
      await api.undoAgentTurn(activeSession.session_id, messageId);
      await onEpisodeRestored();
    } catch (err) {
      setError(err instanceof Error ? err.message : "撤销失败");
    }
  };

  const handleFork = async (messageId: string) => {
    if (!activeSession) return;
    setForkParentId(messageId);
    const res = await api.forkAgentSession(activeSession.session_id, messageId);
    setActiveSession(res.session);
    await loadSessionDetail(activeSession.session_id);
  };

  if (!open) return null;

  const lockedSelCount = selectedNodes.filter((n) => n.locked).length;
  const visibleJobs = jobs.filter((j) => j.status === "queued" || j.status === "running").slice(0, 3);

  return (
    <aside
      onDragOver={(e) => {
        if (Array.from(e.dataTransfer.types).includes("Files")) {
          e.preventDefault();
          setDragActive(true);
        }
      }}
      onDragLeave={() => setDragActive(false)}
      onDrop={(e) => {
        setDragActive(false);
        if (e.dataTransfer.files && e.dataTransfer.files.length > 0) {
          e.preventDefault();
          void handleDropIntoChat(e.dataTransfer.files);
        }
      }}
      className={`flex h-full w-[360px] shrink-0 flex-col border-l bg-[#0d131f] text-slate-100 transition ${
        dragActive ? "border-cyan-400 ring-1 ring-cyan-400/50" : "border-[#1e293b]"
      }`}
    >
      {/* Header */}
      <div className="flex h-11 shrink-0 items-center justify-between gap-2 border-b border-[#252a36] px-3">
        <div className="flex min-w-0 items-center gap-2">
          <span className="flex h-6 w-6 shrink-0 items-center justify-center rounded-lg bg-violet-500/20 text-violet-300 ring-1 ring-violet-500/35">
            <Bot className="h-3.5 w-3.5" />
          </span>
          <span className="truncate text-xs font-semibold text-white">AI 制作人</span>
          {sandboxStatus && (
            <span
              className="inline-flex shrink-0 items-center gap-1 rounded bg-[#161c28] px-1.5 py-0.5 font-mono text-[9px] text-emerald-300"
              title={`沙箱后端：${sandboxStatus.backend} · 磁盘：${sandboxStatus.disk_used_mb.toFixed(1)} MB`}
            >
              <HardDrive className="h-2.5 w-2.5" />
              {sandboxStatus.active_count}/{sandboxStatus.max_concurrent}
            </span>
          )}
        </div>
        <div className="flex items-center gap-1">
          {sandboxStatus && (
            <button
              type="button"
              onClick={() => {
                void api.resetSandbox().then((st) => {
                  setSandboxStatus(st);
                  setApplyNotice("已重置个人音频沙箱");
                  window.setTimeout(() => setApplyNotice(null), 2000);
                }).catch(() => undefined);
              }}
              className="rounded p-1 text-zinc-400 hover:bg-[#1d222d] hover:text-amber-300"
              title="重置个人沙箱缓存"
            >
              <RotateCcw className="h-3 w-3" />
            </button>
          )}
          <button
            type="button"
            onClick={() => setMcpInfoOpen((v) => !v)}
            className={`rounded p-1 transition ${
              mcpInfoOpen ? "bg-sky-500/20 text-sky-300" : "text-zinc-400 hover:bg-[#1d222d] hover:text-zinc-100"
            }`}
            title="外部工具接入地址"
          >
            <Plug className="h-3.5 w-3.5" />
          </button>
          <button
            type="button"
            onClick={() => void handleNewSession()}
            className="rounded p-1 text-zinc-400 hover:bg-[#1d222d] hover:text-zinc-100"
            title="新建对话"
          >
            <Plus className="h-3.5 w-3.5" />
          </button>
          <button
            type="button"
            onClick={onClose}
            className="rounded p-1 text-zinc-400 hover:bg-[#1d222d] hover:text-zinc-100"
            title="收起 AI 副导演"
          >
            <X className="h-3.5 w-3.5" />
          </button>
        </div>
      </div>

      {/* MCP Popover */}
      {mcpInfoOpen && (
        <div className="border-b border-[#252a36] bg-[#0e1117] px-3 py-2 text-[10px] text-zinc-300">
          <div className="font-semibold text-sky-300">外部 MCP 接入地址</div>
          <code className="mt-1 block rounded bg-[#181d27] px-2 py-1 text-[10px] text-zinc-200">
            POST /api/v1/agent/mcp
          </code>
          <p className="mt-1 text-zinc-500">支持外部助理携带登录令牌调用，涉及付费或覆盖操作会自动生成确认卡。</p>
        </div>
      )}

      {/* Session Picker + Mode Toggle */}
      <div className="space-y-2 border-b border-[#222734] bg-[#101319] px-3 py-2">
        <div className="flex items-center gap-1.5">
          <select
            aria-label="切换 AI 会话"
            className="h-7 min-w-0 flex-1 rounded-md border border-[#2a2f3d] bg-[#161a24] px-2 text-[11px] text-zinc-200 outline-none focus:border-sky-400"
            value={activeSession?.session_id ?? ""}
            onChange={(e) => {
              if (e.target.value) void loadSessionDetail(e.target.value);
            }}
          >
            {sessions.map((s) => (
              <option key={s.session_id} value={s.session_id} className="bg-[#161a24]">
                {s.title}
              </option>
            ))}
          </select>
        </div>

        <div className="grid grid-cols-2 rounded-lg border border-[#272c3a] bg-[#0d1016] p-0.5 text-[11px]">
          <button
            type="button"
            onClick={() => void handleModeSwitch("plan")}
            className={`rounded-md py-1 font-medium transition ${
              mode === "plan"
                ? "bg-sky-500/20 text-sky-300 ring-1 ring-sky-500/40"
                : "text-zinc-400 hover:text-zinc-200"
            }`}
          >
            仅出方案
          </button>
          <button
            type="button"
            onClick={() => void handleModeSwitch("execute")}
            className={`rounded-md py-1 font-medium transition ${
              mode === "execute"
                ? "bg-emerald-500/20 text-emerald-300 ring-1 ring-emerald-500/40"
                : "text-zinc-400 hover:text-zinc-200"
            }`}
          >
            直接帮我改
          </button>
        </div>

        {/* Selected Canvas Context Chip */}
        <div className="flex flex-wrap items-center gap-1 text-[10px]">
          {selectedNodes.length > 0 ? (
            <span className="inline-flex items-center gap-1 rounded-md border border-violet-500/35 bg-violet-500/12 px-2 py-0.5 text-violet-200">
              <Sparkles className="h-3 w-3" />
              已选中 {selectedNodes.length} 张卡片
              {lockedSelCount > 0 ? `（含 ${lockedSelCount} 张锁定保护）` : ""}
            </span>
          ) : (
            <span className="text-zinc-500">点选或框选卡片，可针对性调整语气、音效与混响</span>
          )}
          {forkParentId && (
            <button
              type="button"
              onClick={() => setForkParentId(null)}
              className="rounded border border-amber-500/40 bg-amber-500/15 px-1.5 py-0.5 text-amber-200"
            >
              分叉模式 ×
            </button>
          )}
        </div>
      </div>

      {/* Live Background Celery Jobs */}
      {visibleJobs.length > 0 && (
        <div className="space-y-1.5 border-b border-[#222734] bg-[#0e1218] px-3 py-2">
          {visibleJobs.map((j) => (
            <div key={j.job_id} className="space-y-1 text-[10px]">
              <div className="flex items-center justify-between text-sky-300">
                <span className="flex items-center gap-1 truncate">
                  <Loader2 className="h-3 w-3 animate-spin" />
                  {j.message || "后台生成中…"}
                </span>
                <span className="font-mono">{j.progress_pct}%</span>
              </div>
              <div className="h-1 w-full overflow-hidden rounded-full bg-[#1e2432]">
                <div
                  className="h-full rounded-full bg-sky-400 transition-all"
                  style={{ width: `${Math.max(6, j.progress_pct)}%` }}
                />
              </div>
            </div>
          ))}
        </div>
      )}

      {/* Message Feed */}
      <div className="daw-scroll min-h-0 flex-1 space-y-3 overflow-y-auto px-3 py-3">
        {branchMessages.map((msg) => {
          const isUser = msg.role === "user";
          const toolRes = (msg.tool_result ?? {}) as {
            plan_card?: PlanCardData | null;
            approval_ids?: string[];
            suggested_actions?: SuggestedAction[];
            audio_outputs?: AudioOutputCardData[];
            sandbox_runs?: SandboxRunItem[];
          };
          const planCard = toolRes.plan_card ?? null;
          const audioOutputs = Array.isArray(toolRes.audio_outputs) ? toolRes.audio_outputs : [];
          const sandboxRuns = Array.isArray(toolRes.sandbox_runs) ? toolRes.sandbox_runs : [];
          const linkedApprovals = (toolRes.approval_ids ?? [])
            .map((id) => approvalById.get(id))
            .filter((x): x is AgentApproval => Boolean(x));
          const suggestedActions = Array.isArray(toolRes.suggested_actions)
            ? toolRes.suggested_actions.filter((a) => a && a.label && a.prompt)
            : [];
          const childCount = branchChildCounts.get(msg.message_id) ?? 0;
          const detailsOpen = expandedDetails.has(msg.message_id);

          return (
            <div key={msg.message_id} className={`flex flex-col ${isUser ? "items-end" : "items-start"}`}>
              <div
                className={`max-w-[94%] rounded-xl px-3 py-2 text-xs leading-relaxed ${
                  isUser
                    ? "bg-sky-500/20 text-sky-50 ring-1 ring-sky-500/35"
                    : "border border-[#242a37] bg-[#171b24] text-zinc-200"
                }`}
              >
                {msg.selected_node_ids.length > 0 && isUser && (
                  <div className="mb-1 text-[9px] text-sky-300/80">
                    上下文：{msg.selected_node_ids.length} 张画布卡片
                  </div>
                )}
                <div className="whitespace-pre-wrap break-words">{msg.content}</div>

                {/* Collapsed-by-default human-friendly execution details */}
                {!isUser && msg.tool_calls.length > 0 && (
                  <div className="mt-2">
                    <button
                      type="button"
                      onClick={() => toggleDetails(msg.message_id)}
                      className="inline-flex items-center gap-1 rounded bg-[#10141c] px-1.5 py-0.5 text-[10px] text-zinc-400 transition hover:text-zinc-200"
                    >
                      {detailsOpen ? (
                        <ChevronDown className="h-3 w-3" />
                      ) : (
                        <ChevronRight className="h-3 w-3" />
                      )}
                      <span>查看执行细节 ({msg.tool_calls.length} 步)</span>
                    </button>
                    {detailsOpen && (
                      <ul className="mt-1.5 space-y-1 rounded-lg border border-[#222836] bg-[#10141c] px-2.5 py-1.5 text-[10px] text-zinc-300">
                        {msg.tool_calls.map((tc, idx) => {
                          const meta = getToolHumanMeta(String(tc.name || ""));
                          const ok = tc.ok !== false;
                          return (
                            <li key={idx} className="flex items-start gap-1.5">
                              {ok ? (
                                <Check className="mt-0.5 h-3 w-3 shrink-0 text-emerald-400" />
                              ) : (
                                <X className="mt-0.5 h-3 w-3 shrink-0 text-rose-400" />
                              )}
                              <div className="min-w-0">
                                <span className="font-medium text-zinc-200">{meta.label}</span>
                                {Boolean(tc.summary) && (
                                  <span className="ml-1 text-zinc-400">· {String(tc.summary)}</span>
                                )}
                              </div>
                            </li>
                          );
                        })}
                      </ul>
                    )}
                  </div>
                )}

                {/* Inline Sandbox Terminal Progress Bars (collapsed by default) */}
                {!isUser && sandboxRuns.length > 0 && (
                  <div className="mt-2 space-y-1.5">
                    {sandboxRuns.map((sr) => {
                      const live = runLogs[sr.run_id];
                      const st = live?.status ?? sr.status;
                      const pct = live?.progress ?? (st === "running" ? 30 : 100);
                      const isExp = expandedRuns.has(sr.run_id);
                      return (
                        <div key={sr.run_id} className="overflow-hidden rounded-lg border border-[#242c3b] bg-[#0d1118] text-[10px]">
                          <button
                            type="button"
                            onClick={() => {
                              setExpandedRuns((prev) => {
                                const next = new Set(prev);
                                if (next.has(sr.run_id)) next.delete(sr.run_id);
                                else {
                                  next.add(sr.run_id);
                                  if (!runLogs[sr.run_id]) subscribeRunLogs(sr.run_id);
                                }
                                return next;
                              });
                            }}
                            className="flex w-full items-center justify-between gap-2 px-2.5 py-1.5 text-left hover:bg-[#141a24]"
                          >
                            <span className="flex items-center gap-1.5 truncate text-zinc-300">
                              <Terminal className="h-3 w-3 shrink-0 text-cyan-400" />
                              <span className="truncate">
                                沙箱处理{st === "running" ? "中" : st === "succeeded" ? "完成" : "异常"} · 点击展开日志
                              </span>
                            </span>
                            <span className="shrink-0 font-mono text-cyan-300">{pct}%</span>
                          </button>
                          <div className="h-0.5 w-full bg-[#1a2230]">
                            <div
                              className={`h-full transition-all ${st === "failed" ? "bg-rose-400" : "bg-cyan-400"}`}
                              style={{ width: `${Math.max(5, pct)}%` }}
                            />
                          </div>
                          {isExp && (
                            <pre className="max-h-40 overflow-auto bg-[#080b10] p-2 font-mono text-[10px] leading-relaxed text-zinc-300">
                              {(live?.lines ?? []).length > 0
                                ? live!.lines.join("\n")
                                : sr.command || "（暂无输出）"}
                            </pre>
                          )}
                        </div>
                      );
                    })}
                  </div>
                )}

                {/* Inline Audio Output Audition + One-Click Apply Cards */}
                {!isUser && audioOutputs.length > 0 && (
                  <div className="mt-2.5 space-y-2">
                    {audioOutputs.map((out) => (
                      <div
                        key={out.media_asset_id}
                        className="space-y-2 rounded-lg border border-cyan-500/30 bg-[#0e1522] p-2.5"
                      >
                        <div className="flex items-center justify-between gap-2 text-[10px]">
                          <span className="truncate font-medium text-cyan-200">{out.label || "沙箱成品音频"}</span>
                          <span className="shrink-0 font-mono text-zinc-400">
                            {(out.duration_ms / 1000).toFixed(1)}s
                          </span>
                        </div>
                        <MiniWaveformPlayer
                          assetId={out.media_asset_id}
                          durationMs={out.duration_ms}
                          title={out.label || "沙箱成品音频"}
                        />
                        <div className="grid grid-cols-3 gap-1">
                          <button
                            type="button"
                            disabled={applyingAssetId === out.media_asset_id}
                            onClick={() => void handleApplyOutput(out.media_asset_id, "replace_clip")}
                            className="rounded border border-[#2a3345] bg-[#161e2e] py-1 text-[10px] text-zinc-200 hover:border-cyan-400 hover:text-cyan-200 disabled:opacity-45"
                          >
                            替换当前片段
                          </button>
                          <button
                            type="button"
                            disabled={applyingAssetId === out.media_asset_id}
                            onClick={() => void handleApplyOutput(out.media_asset_id, "new_take")}
                            className="rounded border border-emerald-500/40 bg-emerald-500/15 py-1 text-[10px] font-medium text-emerald-200 hover:bg-emerald-500/25 disabled:opacity-45"
                          >
                            存为新 Take
                          </button>
                          <button
                            type="button"
                            disabled={applyingAssetId === out.media_asset_id}
                            onClick={() => void handleApplyOutput(out.media_asset_id, "new_track")}
                            className="rounded border border-amber-500/40 bg-amber-500/15 py-1 text-[10px] text-amber-200 hover:bg-amber-500/25 disabled:opacity-45"
                          >
                            作为新轨插入
                          </button>
                        </div>
                      </div>
                    ))}
                  </div>
                )}

                {/* Plan Card */}
                {planCard && (
                  <div className="mt-2.5">
                    <PlanCard
                      plan={planCard}
                      disabled={running}
                      onAudition={onAuditionSelection}
                      onExecutePlan={() => {
                        const prevUser = [...branchMessages]
                          .reverse()
                          .find((m) => m.role === "user");
                        void sendMessage(prevUser?.content || "按上述方案执行", "execute");
                      }}
                    />
                  </div>
                )}

                {/* Linked Approval Cards */}
                {linkedApprovals.length > 0 && (
                  <div className="mt-2.5 space-y-2">
                    {linkedApprovals.map((ap) => (
                      <ApprovalCard
                        key={ap.approval_id}
                        approval={ap}
                        onDecide={handleApprove}
                        onAudition={onAuditionSelection}
                      />
                    ))}
                  </div>
                )}

                {/* Clickable Proactive Next-Step Guidance Chips */}
                {!isUser && suggestedActions.length > 0 && (
                  <div className="mt-2.5 flex flex-wrap gap-1.5">
                    {suggestedActions.map((act, idx) => (
                      <button
                        key={idx}
                        type="button"
                        disabled={running}
                        onClick={() => void sendMessage(act.prompt, act.mode)}
                        className="rounded-lg border border-sky-500/35 bg-sky-500/10 px-2.5 py-1 text-[10px] font-medium text-sky-200 transition hover:border-sky-400/65 hover:bg-sky-500/20 disabled:opacity-45"
                      >
                        {act.label}
                      </button>
                    ))}
                  </div>
                )}

                {/* Action strip */}
                <div className="mt-1.5 flex items-center gap-2 text-[9px] text-zinc-500">
                  {msg.undo_snapshot_id && (
                    <button
                      type="button"
                      onClick={() => void handleUndo(msg.message_id)}
                      className="inline-flex items-center gap-0.5 text-amber-300/90 hover:text-amber-200"
                      title="回滚本次 AI 修改前的剧集快照"
                    >
                      <Undo2 className="h-2.5 w-2.5" />
                      撤销本轮修改
                    </button>
                  )}
                  <button
                    type="button"
                    onClick={() => void handleFork(msg.message_id)}
                    className="inline-flex items-center gap-0.5 hover:text-sky-300"
                    title="从这一步分叉重试"
                  >
                    <GitBranch className="h-2.5 w-2.5" />
                    分叉重试{childCount > 1 ? ` (${childCount})` : ""}
                  </button>
                  {msg.changed_node_ids.length > 0 && (
                    <span className="text-teal-400/90">改动 {msg.changed_node_ids.length} 卡</span>
                  )}
                </div>
              </div>
            </div>
          );
        })}

        {/* Pending approvals created before assistant message settled */}
        {approvals
          .filter((a) => a.status === "pending" && !a.message_id)
          .map((ap) => (
            <ApprovalCard key={ap.approval_id} approval={ap} onDecide={handleApprove} />
          ))}

        {streamingNote && (
          <div className="flex items-center gap-2 rounded-lg border border-sky-500/25 bg-sky-500/[0.06] px-2.5 py-2 text-[11px] text-sky-300">
            <Loader2 className="h-3.5 w-3.5 shrink-0 animate-spin" />
            <span className="truncate">{streamingNote}</span>
          </div>
        )}
        {applyNotice && (
          <div className="rounded-lg border border-emerald-500/40 bg-emerald-500/10 px-2.5 py-1.5 text-[11px] text-emerald-200">
            {applyNotice}
          </div>
        )}
        {error && (
          <div className="rounded-lg border border-rose-500/40 bg-rose-500/10 px-2.5 py-2 text-[11px] text-rose-300">
            {error}
          </div>
        )}
        <div ref={feedEndRef} />
      </div>

      {/* Attached Dropped Files Chips */}
      {attachedAssets.length > 0 && (
        <div className="flex flex-wrap gap-1 border-t border-[#1e232e] bg-[#0e1218] px-3 py-1.5">
          {attachedAssets.map((a) => (
            <span
              key={a.id}
              className="inline-flex items-center gap-1 rounded bg-cyan-500/15 px-2 py-0.5 text-[10px] text-cyan-200"
            >
              <Paperclip className="h-2.5 w-2.5" />
              <span className="max-w-[140px] truncate">{a.name}</span>
              <button
                type="button"
                onClick={() => setAttachedAssets((prev) => prev.filter((x) => x.id !== a.id))}
                className="text-cyan-300/70 hover:text-white"
              >
                ×
              </button>
            </span>
          ))}
        </div>
      )}

      {/* Quick Prompts */}
      <div className="flex gap-1.5 overflow-x-auto border-t border-[#1e232e] px-3 py-1.5">
        {QUICK_PROMPTS.map((q) => (
          <button
            key={q}
            type="button"
            disabled={running}
            onClick={() => setInput(q)}
            className="shrink-0 rounded-full border border-[#2a3040] bg-[#171b24] px-2 py-0.5 text-[10px] text-zinc-300 transition hover:border-sky-400/50 hover:text-white disabled:opacity-40"
          >
            {q}
          </button>
        ))}
      </div>

      {/* Composer / Mid-Run Steer */}
      <div className="border-t border-[#252a36] bg-[#0f1218] p-2.5">
        {running ? (
          <div className="flex items-center gap-1.5">
            <input
              className="h-8 min-w-0 flex-1 rounded-lg border border-sky-500/40 bg-[#151923] px-2.5 text-xs text-zinc-100 outline-none"
              placeholder="运行中可补充新要求…"
              value={steerInput}
              onChange={(e) => setSteerInput(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Enter") {
                  e.preventDefault();
                  void handleSteer("steer");
                }
              }}
            />
            <button
              type="button"
              onClick={() => void handleSteer("steer")}
              className="h-8 rounded-lg bg-sky-500/20 px-2.5 text-[11px] font-medium text-sky-200 ring-1 ring-sky-500/35 hover:bg-sky-500/30"
            >
              补充
            </button>
            <button
              type="button"
              onClick={() => void handleSteer("stop")}
              className="flex h-8 w-8 items-center justify-center rounded-lg bg-rose-500/20 text-rose-300 ring-1 ring-rose-500/40 hover:bg-rose-500/30"
              title="停止当前执行"
            >
              <Square className="h-3.5 w-3.5 fill-current" />
            </button>
          </div>
        ) : (
          <div className="flex items-end gap-1.5">
            <textarea
              rows={2}
              className="min-w-0 flex-1 resize-none rounded-lg border border-[#2a3040] bg-[#151923] px-2.5 py-1.5 text-xs text-zinc-100 outline-none transition focus:border-sky-400"
              placeholder={
                mode === "plan"
                  ? "告诉我你想怎么调整，我先帮你理一套方案…"
                  : "直接说说你想改什么，比如语气、配乐或音效…"
              }
              value={input}
              onChange={(e) => setInput(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Enter" && !e.shiftKey) {
                  e.preventDefault();
                  void sendMessage();
                }
              }}
            />
            <button
              type="button"
              disabled={!input.trim() || !activeSession}
              onClick={() => void sendMessage()}
              className="flex h-9 w-9 shrink-0 items-center justify-center rounded-lg bg-sky-500 text-slate-950 transition hover:bg-sky-400 disabled:opacity-45"
              title="发送给 AI 副导演"
            >
              <Send className="h-4 w-4" />
            </button>
          </div>
        )}
      </div>
    </aside>
  );
}
