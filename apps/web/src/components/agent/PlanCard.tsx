"use client";

import { ListChecks, Volume2 } from "lucide-react";

import { getToolHumanMeta } from "./toolLabels";

export interface PlanCardData {
  title?: string;
  summary?: string;
  steps?: Array<{ label?: string; detail?: string; tool?: string }>;
}

export function PlanCard({
  plan,
  onExecutePlan,
  onAudition,
  disabled,
}: {
  plan: PlanCardData;
  onExecutePlan?: () => void;
  onAudition?: () => void;
  disabled?: boolean;
}) {
  const steps = plan.steps ?? [];
  return (
    <div className="rounded-xl border border-emerald-400/45 bg-[#0c1a1d] p-3.5 text-xs shadow-[0_0_20px_rgba(16,185,129,0.12)]">
      <div className="flex items-center gap-1.5 font-semibold text-emerald-200">
        <ListChecks className="h-3.5 w-3.5 shrink-0" />
        <span>{plan.title || "导演执行方案"}</span>
      </div>
      {plan.summary && (
        <p className="mt-1 text-[11px] leading-relaxed text-slate-300">{plan.summary}</p>
      )}
      {steps.length > 0 && (
        <ol className="mt-2 space-y-1.5">
          {steps.map((step, idx) => (
            <li
              key={idx}
              className="rounded-lg border border-emerald-500/15 bg-[#081217]/85 px-2.5 py-1.5"
            >
              <div className="flex items-center justify-between gap-2 text-[11px] font-medium text-slate-100">
                <span>
                  {idx + 1}. {step.label || "步骤"}
                </span>
                {step.tool && (
                  <span className="shrink-0 rounded bg-emerald-500/12 px-1.5 py-0.5 text-[9px] text-emerald-300/90">
                    {getToolHumanMeta(step.tool).category}
                  </span>
                )}
              </div>
              {step.detail && (
                <div className="mt-0.5 text-[10px] text-slate-400">{step.detail}</div>
              )}
            </li>
          ))}
        </ol>
      )}
      {onExecutePlan && (
        <div className="mt-3 space-y-1.5">
          <button
            type="button"
            disabled={disabled}
            onClick={onExecutePlan}
            className="inline-flex w-full items-center justify-center gap-1.5 rounded-lg bg-emerald-400 py-1.5 text-[11px] font-semibold text-slate-950 transition hover:bg-emerald-300 disabled:opacity-50"
          >
            <span>应用到画布</span>
          </button>
          {onAudition && (
            <button
              type="button"
              onClick={onAudition}
              className="inline-flex w-full items-center justify-center gap-1 rounded-lg border border-emerald-400/35 bg-[#102226] py-1 text-[11px] text-emerald-200 transition hover:border-emerald-300/60"
            >
              <Volume2 className="h-3 w-3" />
              <span>试听预览</span>
            </button>
          )}
        </div>
      )}
    </div>
  );
}
