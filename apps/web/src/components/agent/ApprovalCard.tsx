"use client";

import type { AgentApproval } from "@voxstudio/contracts";
import { AlertTriangle, CheckCircle2, Loader2, ShieldAlert, XCircle } from "lucide-react";
import { useState } from "react";

export function ApprovalCard({
  approval,
  onDecide,
}: {
  approval: AgentApproval;
  onDecide: (approvalId: string, decision: "approve" | "reject") => Promise<void>;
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
      className={`rounded-xl border p-3 text-xs ${
        isPending
          ? "border-amber-500/45 bg-amber-500/[0.08]"
          : approval.status === "executed" || approval.status === "approved"
            ? "border-emerald-500/35 bg-emerald-500/[0.06]"
            : approval.status === "failed"
              ? "border-rose-500/40 bg-rose-500/[0.08]"
              : "border-[#2a3040] bg-[#13161e]"
      }`}
    >
      <div className="flex items-start justify-between gap-2">
        <div className="flex items-center gap-1.5 font-semibold text-zinc-100">
          {isPending ? (
            <ShieldAlert className="h-3.5 w-3.5 shrink-0 text-amber-300" />
          ) : approval.status === "executed" || approval.status === "approved" ? (
            <CheckCircle2 className="h-3.5 w-3.5 shrink-0 text-emerald-400" />
          ) : approval.status === "failed" ? (
            <AlertTriangle className="h-3.5 w-3.5 shrink-0 text-rose-400" />
          ) : (
            <XCircle className="h-3.5 w-3.5 shrink-0 text-zinc-400" />
          )}
          <span>{approval.title}</span>
        </div>
        <span className="shrink-0 rounded bg-black/30 px-1.5 py-0.5 font-mono text-[9px] text-zinc-300">
          {approval.tool_name}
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
        <div className="mt-2.5 flex items-center gap-2">
          <button
            type="button"
            disabled={busy !== null}
            onClick={() => void handle("approve")}
            className="inline-flex flex-1 items-center justify-center gap-1 rounded-lg bg-amber-400 py-1.5 text-[11px] font-semibold text-slate-950 transition hover:bg-amber-300 disabled:opacity-60"
          >
            {busy === "approve" && <Loader2 className="h-3 w-3 animate-spin" />}
            <span>确认执行</span>
          </button>
          <button
            type="button"
            disabled={busy !== null}
            onClick={() => void handle("reject")}
            className="inline-flex items-center justify-center gap-1 rounded-lg border border-[#323848] bg-[#181c26] px-3 py-1.5 text-[11px] text-zinc-300 transition hover:border-zinc-500 hover:text-white disabled:opacity-60"
          >
            {busy === "reject" && <Loader2 className="h-3 w-3 animate-spin" />}
            <span>取消</span>
          </button>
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
