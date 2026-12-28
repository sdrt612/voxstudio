"use client";

import type { AgentApproval } from "@voxstudio/contracts";
import { AlertTriangle, CheckCircle2, Loader2, ShieldAlert, Volume2, XCircle } from "lucide-react";
import { useState } from "react";

import { getToolHumanMeta } from "./toolLabels";

export function ApprovalCard({
  approval,
  onDecide,
  onAudition,
}: {
  approval: AgentApproval;
  onDecide: (approvalId: string, decision: "approve" | "reject") => Promise<void>;
  onAudition?: () => void;
}) {
  const [busy, setBusy] = useState<"approve" | "reject" | null>(null);
  const cost = approval.estimated_cost ?? {};
  const lockedSkipped = Array.isArray(cost.locked_skipped)
    ? (cost.locked_skipped as string[])
    : [];
  const lockedTracks = Array.isArray(cost.locked_tracks)
    ? (cost.locked_tracks as string[])
    : [];

  const handle = async (decision: "approve" | "reject") => {
    setBusy(decision);
    try {
      await onDecide(approval.approval_id, decision);
    } finally {
      setBusy(null);
    }
  };

  const isPending = approval.status === "pending";

  return (
    <div
      className={`rounded-xl border p-3.5 text-xs ${
        isPending
          ? "border-emerald-400/45 bg-[#0c1a1d] shadow-[0_0_20px_rgba(16,185,129,0.12)]"
          : approval.status === "executed" || approval.status === "approved"
            ? "border-emerald-500/35 bg-emerald-500/[0.06]"
            : approval.status === "failed"
              ? "border-rose-500/40 bg-rose-500/[0.08]"
              : "border-[#1e293b] bg-[#101724]"
      }`}
    >
      <div className="flex items-start justify-between gap-2">
        <div className="flex items-center gap-1.5 font-semibold text-white">
          {isPending ? (
            <ShieldAlert className="h-3.5 w-3.5 shrink-0 text-emerald-300" />
          ) : approval.status === "executed" || approval.status === "approved" ? (
            <CheckCircle2 className="h-3.5 w-3.5 shrink-0 text-emerald-400" />
          ) : approval.status === "failed" ? (
            <AlertTriangle className="h-3.5 w-3.5 shrink-0 text-rose-400" />
          ) : (
            <XCircle className="h-3.5 w-3.5 shrink-0 text-slate-400" />
          )}
          <span>{approval.title}</span>
        </div>
        <span className="shrink-0 rounded bg-emerald-500/15 px-1.5 py-0.5 text-[9px] text-emerald-200">
          {getToolHumanMeta(approval.tool_name).category}
        </span>
      </div>

      <p className="mt-1.5 text-[11px] leading-relaxed text-zinc-300">{approval.summary}</p>

      {/* Estimated cost / protection badges */}
      <div className="mt-2 flex flex-wrap gap-1.5 text-[10px]">
        {typeof cost.estimated_calls === "number" && (
          <span className="rounded bg-black/30 px-1.5 py-0.5 text-zinc-300">
            调用 {cost.estimated_calls} 次
          </span>
        )}
        {typeof cost.estimated_chars === "number" && cost.estimated_chars > 0 && (
          <span className="rounded bg-black/30 px-1.5 py-0.5 text-zinc-300">
            约 {cost.estimated_chars} 字
          </span>
        )}
        {typeof cost.estimated_usd === "number" && cost.estimated_usd > 0 && (
          <span className="rounded bg-amber-500/20 px-1.5 py-0.5 text-amber-200">
            预估 ${cost.estimated_usd.toFixed(4)}
          </span>
        )}
        {lockedSkipped.length > 0 && (
          <span className="rounded bg-teal-500/20 px-1.5 py-0.5 text-teal-200">
            保护跳过 {lockedSkipped.length} 张锁卡
          </span>
        )}
        {lockedTracks.length > 0 && (
          <span className="rounded bg-teal-500/20 px-1.5 py-0.5 text-teal-200">
            保护轨道：{lockedTracks.join("、")}
          </span>
        )}
      </div>

      {isPending ? (
        <div className="mt-3 space-y-1.5">
          <button
            type="button"
            disabled={busy !== null}
            onClick={() => void handle("approve")}
            className="inline-flex w-full items-center justify-center gap-1 rounded-lg bg-emerald-400 py-1.5 text-[11px] font-semibold text-slate-950 transition hover:bg-emerald-300 disabled:opacity-60"
          >
            {busy === "approve" && <Loader2 className="h-3 w-3 animate-spin" />}
            <span>确认执行</span>
          </button>
          <div className="flex items-center gap-1.5">
            {onAudition && (
              <button
                type="button"
                onClick={onAudition}
                className="inline-flex flex-1 items-center justify-center gap-1 rounded-lg border border-emerald-400/35 bg-[#102226] py-1 text-[11px] text-emerald-200 transition hover:border-emerald-300/60"
              >
                <Volume2 className="h-3 w-3" />
                <span>试听预览</span>
              </button>
            )}
            <button
              type="button"
              disabled={busy !== null}
              onClick={() => void handle("reject")}
              className="inline-flex flex-1 items-center justify-center gap-1 rounded-lg border border-[#243248] bg-[#101724] py-1 text-[11px] text-slate-300 transition hover:border-slate-500 hover:text-white disabled:opacity-60"
            >
              {busy === "reject" && <Loader2 className="h-3 w-3 animate-spin" />}
              <span>取消</span>
            </button>
          </div>
        </div>
      ) : (
        <div className="mt-2 text-[10px] text-zinc-400">
          状态：
          {approval.status === "executed"
            ? "已确认并执行"
            : approval.status === "rejected"
              ? "已取消"
              : approval.status === "failed"
                ? "执行失败"
                : approval.status}
        </div>
      )}
    </div>
  );
}
