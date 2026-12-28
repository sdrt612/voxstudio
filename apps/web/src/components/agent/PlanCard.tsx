"use client";

import { ListChecks, Play } from "lucide-react";

export interface PlanCardData {
  title?: string;
  summary?: string;
  steps?: Array<{ label?: string; detail?: string; tool?: string }>;
}

export function PlanCard({
  plan,
  onExecutePlan,
  disabled,
}: {
  plan: PlanCardData;
  onExecutePlan?: () => void;
  disabled?: boolean;
}) {
  const steps = plan.steps ?? [];
  return (
    <div className="rounded-xl border border-sky-500/35 bg-sky-500/[0.06] p-3 text-xs">
      <div className="flex items-center gap-1.5 font-semibold text-sky-200">
        <ListChecks className="h-3.5 w-3.5 shrink-0" />
        <span>{plan.title || "导演执行方案"}</span>
      </div>
      {plan.summary && (
        <p className="mt-1 text-[11px] leading-relaxed text-zinc-300">{plan.summary}</p>
      )}
      {steps.length > 0 && (
        <ol className="mt-2 space-y-1.5">
          {steps.map((step, idx) => (
            <li
              key={idx}
              className="rounded-lg border border-sky-500/15 bg-[#0f131b]/80 px-2.5 py-1.5"
            >
              <div className="flex items-center justify-between gap-2 text-[11px] font-medium text-zinc-100">
                <span>
                  {idx + 1}. {step.label || "步骤"}
                </span>
                {step.tool && (
                  <span className="font-mono text-[9px] text-sky-300/80">{step.tool}</span>
                )}
              </div>
              {step.detail && (
                <div className="mt-0.5 text-[10px] text-zinc-400">{step.detail}</div>
              )}
            </li>
          ))}
        </ol>
      )}
      {onExecutePlan && (
        <button
          type="button"
          disabled={disabled}
          onClick={onExecutePlan}
          className="mt-2.5 inline-flex w-full items-center justify-center gap-1.5 rounded-lg bg-sky-500 py-1.5 text-[11px] font-semibold text-slate-950 transition hover:bg-sky-400 disabled:opacity-50"
        >
          <Play className="h-3 w-3 fill-current" />
          <span>切换到执行模式并按此方案执行</span>
        </button>
      )}
    </div>
  );
}
