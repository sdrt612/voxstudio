"use client";

import {
  AlertTriangle,
  CheckSquare,
  Edit3,
  Eye,
  ListChecks,
  Play,
  Save,
  Square,
  X,
} from "lucide-react";
import { useCallback, useEffect, useMemo, useState } from "react";

import { api } from "@/lib/api";
import { useVoxStore } from "@/lib/store";

export interface PlanChecklistLine {
  lineIndex: number;
  raw: string;
  type: "checkbox" | "heading" | "text";
  checked?: boolean;
  text: string;
  needsHumanReview?: boolean;
}

export function parsePlanMarkdown(md: string): PlanChecklistLine[] {
  return (md || "").split("\n").map((raw, idx) => {
    const trimmed = raw.trim();
    const cbMatch = /^-\s+\[([ xX])\]\s+(.*)$/.exec(trimmed);
    if (cbMatch) {
      const content = cbMatch[2] ?? "";
      return {
        lineIndex: idx,
        raw,
        type: "checkbox",
        checked: cbMatch[1]?.toLowerCase() === "x",
        text: content,
        needsHumanReview: content.includes("需人工听检"),
      };
    }
    if (/^#{1,3}\s+/.test(trimmed)) {
      return {
        lineIndex: idx,
        raw,
        type: "heading",
        text: trimmed.replace(/^#{1,3}\s+/, ""),
      };
    }
    return {
      lineIndex: idx,
      raw,
      type: "text",
      text: raw,
      needsHumanReview: raw.includes("需人工听检"),
    };
  });
}

export function togglePlanCheckbox(md: string, lineIndex: number): string {
  const lines = (md || "").split("\n");
  const cur = lines[lineIndex];
  if (cur === undefined) return md;
  if (/^(\s*-\s+)\[ \]/.test(cur)) {
    lines[lineIndex] = cur.replace(/^(\s*-\s+)\[ \]/, "$1[x]");
  } else if (/^(\s*-\s+)\[[xX]\]/.test(cur)) {
    lines[lineIndex] = cur.replace(/^(\s*-\s+)\[[xX]\]/, "$1[ ]");
  }
  return lines.join("\n");
}

export function PlanMarkdownView({
  episodeId,
  onClose,
  onExecutePlan,
}: {
  episodeId: string;
  onClose?: () => void;
  onExecutePlan?: (planMd: string) => void;
}) {
  const { activePlanMd, setActivePlanMd, setAiPanelOpen } = useVoxStore();
  const [content, setContent] = useState<string>(activePlanMd ?? "");
  const [editingRaw, setEditingRaw] = useState(false);
  const [saving, setSaving] = useState(false);
  const [loading, setLoading] = useState(false);
  const [revision, setRevision] = useState<number>(1);
  const [notice, setNotice] = useState<string | null>(null);

  const loadPlan = useCallback(async () => {
    if (!episodeId) return;
    setLoading(true);
    try {
      const res = await api.getEpisodePlan(episodeId);
      setContent(res.plan_md);
      setRevision(res.workspace_revision);
      setActivePlanMd(res.plan_md);
    } catch {
      // ignore if offline
    } finally {
      setLoading(false);
    }
  }, [episodeId, setActivePlanMd]);

  useEffect(() => {
    void loadPlan();
  }, [loadPlan]);

  useEffect(() => {
    if (activePlanMd !== null && activePlanMd !== content && !editingRaw) {
      setContent(activePlanMd);
    }
  }, [activePlanMd]); // eslint-disable-line react-hooks/exhaustive-deps

  const persistPlan = async (nextMd: string) => {
    if (!episodeId) return;
    setSaving(true);
    try {
      const res = await api.updateEpisodePlan(episodeId, nextMd);
      setContent(res.plan_md);
      setActivePlanMd(res.plan_md);
      setRevision(res.workspace_revision);
      setNotice("已保存制作清单");
      window.setTimeout(() => setNotice(null), 2000);
    } catch (err) {
      setNotice(err instanceof Error ? err.message : "保存失败");
    } finally {
      setSaving(false);
    }
  };

  const parsed = useMemo(() => parsePlanMarkdown(content), [content]);
  const checkboxes = parsed.filter((l) => l.type === "checkbox");
  const doneCnt = checkboxes.filter((l) => l.checked).length;
  const reviewCnt = parsed.filter((l) => l.needsHumanReview).length;

  return (
    <div className="flex h-full flex-col border-l border-[#252934] bg-[#11151d] text-xs text-zinc-100">
      <div className="flex h-11 shrink-0 items-center justify-between border-b border-[#252934] bg-[#141821] px-3">
        <div className="flex items-center gap-2">
          <ListChecks className="h-4 w-4 text-cyan-400" />
          <span className="font-semibold text-white">制作清单</span>
          <span className="rounded bg-[#1e2433] px-1.5 py-0.5 font-mono text-[10px] text-zinc-300">
            plan.md · v{revision}
          </span>
        </div>
        <div className="flex items-center gap-1">
          <button
            type="button"
            onClick={() => setEditingRaw((v) => !v)}
            className="inline-flex items-center gap-1 rounded px-2 py-1 text-[10px] text-zinc-300 hover:bg-[#222836] hover:text-white"
          >
            {editingRaw ? <Eye className="h-3 w-3" /> : <Edit3 className="h-3 w-3" />}
            {editingRaw ? "预览" : "编辑原文"}
          </button>
          {onClose && (
            <button
              type="button"
              onClick={onClose}
              className="rounded p-1 text-zinc-400 hover:bg-[#222836] hover:text-white"
              aria-label="关闭制作清单"
            >
              <X className="h-3.5 w-3.5" />
            </button>
          )}
        </div>
      </div>

      {/* Progress Strip */}
      <div className="flex items-center justify-between border-b border-[#1d2230] bg-[#0e1219] px-3 py-2 text-[10px]">
        <div className="flex items-center gap-2 text-zinc-400">
          <span>
            进度 <strong className="font-mono text-cyan-300">{doneCnt}/{checkboxes.length}</strong>
          </span>
          {reviewCnt > 0 && (
            <span className="inline-flex items-center gap-1 rounded border border-amber-500/40 bg-amber-500/15 px-1.5 py-0.5 text-amber-200">
              <AlertTriangle className="h-3 w-3" /> 需人工听检 {reviewCnt}
            </span>
          )}
        </div>
        {notice && <span className="text-emerald-300">{notice}</span>}
      </div>

      <div className="daw-scroll flex-1 overflow-y-auto p-3">
        {loading ? (
          <div className="py-6 text-center text-zinc-500">正在加载 plan.md…</div>
        ) : editingRaw ? (
          <div className="space-y-2">
            <textarea
              rows={18}
              value={content}
              onChange={(e) => setContent(e.target.value)}
              className="w-full rounded-lg border border-[#2a3142] bg-[#0a0d13] p-2.5 font-mono text-[11px] leading-relaxed text-zinc-100 outline-none focus:border-cyan-400"
            />
            <div className="flex justify-end">
              <button
                type="button"
                disabled={saving}
                onClick={() => void persistPlan(content)}
                className="inline-flex items-center gap-1 rounded-lg bg-cyan-400 px-3 py-1.5 text-[11px] font-semibold text-slate-950 hover:bg-cyan-300 disabled:opacity-50"
              >
                <Save className="h-3 w-3" />
                {saving ? "保存中…" : "保存清单"}
              </button>
            </div>
          </div>
        ) : (
          <div className="space-y-1.5">
            {parsed.map((line) => {
              if (line.type === "heading") {
                return (
                  <div key={line.lineIndex} className="pt-2 text-xs font-semibold text-white">
                    {line.text}
                  </div>
                );
              }
              if (line.type === "checkbox") {
                return (
                  <button
                    key={line.lineIndex}
                    type="button"
                    onClick={() => {
                      const next = togglePlanCheckbox(content, line.lineIndex);
                      setContent(next);
                      void persistPlan(next);
                    }}
                    className={`flex w-full items-start gap-2 rounded-lg border px-2.5 py-2 text-left text-[11px] transition ${
                      line.needsHumanReview
                        ? "border-amber-500/40 bg-amber-500/10 text-amber-100"
                        : line.checked
                          ? "border-emerald-500/25 bg-emerald-500/[0.06] text-zinc-400 line-through"
                          : "border-[#232938] bg-[#151a24] text-zinc-200 hover:border-cyan-500/40"
                    }`}
                  >
                    {line.checked ? (
                      <CheckSquare className="mt-0.5 h-3.5 w-3.5 shrink-0 text-emerald-400" />
                    ) : (
                      <Square className="mt-0.5 h-3.5 w-3.5 shrink-0 text-zinc-500" />
                    )}
                    <span className="flex-1">{line.text}</span>
                    {line.needsHumanReview && (
                      <span className="shrink-0 rounded bg-amber-500/25 px-1.5 py-0.5 text-[9px] text-amber-200">
                        需人工听检
                      </span>
                    )}
                  </button>
                );
              }
              if (!line.text.trim()) return null;
              return (
                <p key={line.lineIndex} className="px-1 text-[11px] text-zinc-400">
                  {line.text}
                </p>
              );
            })}
          </div>
        )}
      </div>

      <div className="shrink-0 border-t border-[#252934] bg-[#141821] p-3">
        <button
          type="button"
          onClick={() => {
            setAiPanelOpen(true);
            onExecutePlan?.(content);
          }}
          className="flex w-full items-center justify-center gap-1.5 rounded-lg bg-emerald-500 px-3 py-2 text-xs font-semibold text-slate-950 transition hover:bg-emerald-400"
        >
          <Play className="h-3.5 w-3.5 fill-current" />
          <span>按此清单开始执行</span>
        </button>
      </div>
    </div>
  );
}
