"use client";

import type { CreationSkill, PluginConfig, ProjectMode } from "@voxstudio/contracts";
import {
  ChevronDown,
  ChevronRight,
  Headphones,
  Loader2,
  Mic,
  Radio,
  Settings,
  Sparkles,
  Video,
  X,
} from "lucide-react";
import Link from "next/link";
import { useState } from "react";

import { api, type AsyncJobDTO } from "@/lib/api";

const STYLE_OPTIONS: Array<{ key: ProjectMode; label: string; desc: string; icon: typeof Radio }> = [
  { key: "radio_drama", label: "精品广播剧", desc: "多角色对话 · 氛围音效", icon: Headphones },
  { key: "radio_program", label: "电台广播节目", desc: "新闻 / 脱口秀 / 访谈 / DJ", icon: Radio },
  { key: "audiobook", label: "有声小说", desc: "旁白叙事 · 角色穿插", icon: Mic },
  { key: "video_dubbing", label: "视频配音", desc: "节奏紧凑 · 精准卡点", icon: Video },
];

const SAMPLE_SCRIPTS: Record<ProjectMode, string> = {
  radio_drama:
    "【雨夜钟表铺，钟表滴答声密集】\n林夏：陈队，茶水彻底凉透了，死亡时间绝不会晚于九点四十五分。\n陈默：有意思。可九点五十九分，死者给侄女发了条语音。\n林夏：我把底噪放大听到了——晚上十点下暴雨，背景里居然有麻雀叫声！\n陈默：这条语音，是今天早上十点偷录的。",
  radio_program:
    "【轻快转场音效，背景音乐轻铺】\n主理人：欢迎回到《晚间轻松电台》，今晚聊聊你买过最离谱的闲置好物。\n搭档：我去年淘了台复古胶片机，结果回来发现它其实是个蓝牙音箱！\n主理人：哈哈，这不赚了吗，至少还能听我们节目。",
  audiobook:
    "旁白：深夜的海风吹过迷雾灯塔，远方传来低沉的汽笛声。\n林默：快把舱门锁好，风暴比预报来得更快！\n旁白：铁门刚扣上，一道闪电便劈开了漆黑的海面。",
  video_dubbing:
    "旁白：三秒钟带你看完本期最值得升级的声音工作流。\n主播：把稿子贴进来，点一下一键生成初版，马上就能听见成品！",
};

const PIPELINE_STAGES = [
  { key: "segment", label: "智能分场" },
  { key: "voices", label: "匹配音色" },
  { key: "audio", label: "角色配音" },
  { key: "music", label: "铺设配乐" },
  { key: "compile", label: "排入剪辑台" },
] as const;

function stageOrder(stage?: string): number {
  if (!stage) return 0;
  if (stage === "segment") return 0;
  if (stage === "voices" || stage === "direct") return 1;
  if (stage === "audio") return 2;
  if (stage === "music") return 3;
  if (stage === "compile") return 4;
  if (stage === "done") return 5;
  return 0;
}

export interface QuickProduceHeroProps {
  episodeId: string;
  defaultMode: ProjectMode;
  skillsCatalog: CreationSkill[];
  selectedSkillIds: string[];
  onChangeSkillIds: (ids: string[]) => void;
  llmPlugins: PluginConfig[];
  ttsPlugins: PluginConfig[];
  onComplete: (result: { project_id?: string; episode_id?: string }) => void;
  onManualStart?: () => void;
  onClose?: () => void;
  isModal?: boolean;
}

export function QuickProduceHero({
  episodeId,
  defaultMode,
  skillsCatalog,
  selectedSkillIds,
  onChangeSkillIds,
  llmPlugins,
  ttsPlugins,
  onComplete,
  onManualStart,
  onClose,
  isModal = false,
}: QuickProduceHeroProps) {
  const [stylePreset, setStylePreset] = useState<ProjectMode>(defaultMode || "radio_drama");
  const [rawText, setRawText] = useState(() => {
    if (typeof window === "undefined") return "";
    try {
      const pending = window.sessionStorage.getItem("voxstudio.pending.brief");
      if (pending) {
        window.sessionStorage.removeItem("voxstudio.pending.brief");
        return pending;
      }
    } catch {
      // ignore storage errors
    }
    return "";
  });
  const [advOpen, setAdvOpen] = useState(false);
  const [productionMode, setProductionMode] = useState<"auto" | "per_line" | "seed_audio_omni">("auto");
  const [llmId, setLlmId] = useState("");
  const [ttsId, setTtsId] = useState("");

  const [running, setRunning] = useState(false);
  const [job, setJob] = useState<AsyncJobDTO | null>(null);
  const [partialResult, setPartialResult] = useState<{
    message: string;
    result: { project_id?: string; episode_id?: string; dialogue_succeeded?: number; failed_audio_count?: number };
  } | null>(null);
  const [error, setError] = useState<string | null>(null);

  const currentStage = String(job?.result?.["stage"] ?? (running ? "segment" : ""));
  const currentStageIdx = stageOrder(currentStage);

  const handleStart = async () => {
    if (!episodeId || !rawText.trim()) {
      setError("请先粘贴一段稿件或台词再生成");
      return;
    }
    setRunning(true);
    setError(null);
    setPartialResult(null);
    setJob(null);
    try {
      const created = await api.quickProduceEpisode(episodeId, {
        raw_text: rawText.trim(),
        style_preset: stylePreset,
        production_mode: productionMode,
        skill_ids: selectedSkillIds.length > 0 ? selectedSkillIds : undefined,
        llm_plugin_id: llmId || null,
        tts_plugin_id: ttsId || null,
        apply_broadcast_packaging: true,
        async_mode: true,
      });
      setJob(created);
      const done = await api.waitForJob(created.job_id, (snap) => setJob(snap));
      const res = (done.result ?? {}) as {
        project_id?: string;
        episode_id?: string;
        partial_failure?: boolean;
        dialogue_succeeded?: number;
        dialogue_failed?: number;
        failed_audio_count?: number;
      };
      if (done.status === "failed") {
        setError(done.message || done.error_message || "对白配音全部失败，请检查 TTS 插件配置或额度。");
        setRunning(false);
        return;
      }
      if (res.partial_failure || (res.failed_audio_count ?? 0) > 0) {
        setPartialResult({
          message:
            done.message ||
            `初版部分就绪：对白成功 ${res.dialogue_succeeded ?? 0} 句，失败或待补素材 ${res.failed_audio_count ?? 0} 项。`,
          result: res,
        });
        setRunning(false);
        return;
      }
      onComplete(res);
    } catch (err) {
      setError(err instanceof Error ? err.message : "一键出初版失败，请稍后重试");
      setRunning(false);
    }
  };

  const card = (
    <div className={`w-full max-w-2xl rounded-2xl border border-[#2a2f3c] bg-[#14171e] p-6 shadow-2xl ${isModal ? "relative" : ""}`}>
      {onClose && (
        <button
          type="button"
          onClick={onClose}
          disabled={running}
          className="absolute right-4 top-4 rounded-lg p-1.5 text-zinc-400 hover:bg-[#222630] hover:text-white disabled:opacity-30"
          aria-label="关闭"
        >
          <X className="h-4 w-4" />
        </button>
      )}

      <div className="space-y-1">
        <div className="inline-flex items-center gap-1.5 rounded-full border border-sky-500/35 bg-sky-500/10 px-2.5 py-0.5 text-[11px] font-medium text-sky-300">
          <Sparkles className="h-3 w-3" />
          先听见声音，再慢慢精修
        </div>
        <h2 className="text-xl font-semibold tracking-tight text-white">
          粘贴稿件，一键生成初版节目
        </h2>
        <p className="text-xs text-zinc-400">
          自动完成分场、匹配音色、角色配音、配乐铺底并排入时间轴，完成后直接按下空格试听。
        </p>
      </div>

      {/* Style Preset Pills */}
      <div className="mt-4 grid grid-cols-2 gap-2 sm:grid-cols-4">
        {STYLE_OPTIONS.map((opt) => {
          const Icon = opt.icon;
          const active = stylePreset === opt.key;
          return (
            <button
              key={opt.key}
              type="button"
              disabled={running}
              onClick={() => setStylePreset(opt.key)}
              className={`flex flex-col items-start gap-1 rounded-xl border px-3 py-2 text-left transition ${
                active
                  ? "border-sky-400/60 bg-sky-500/15 text-white"
                  : "border-[#262b36] bg-[#101217] text-zinc-400 hover:border-[#363c4d] hover:text-zinc-200"
              }`}
            >
              <Icon className={`h-4 w-4 ${active ? "text-sky-300" : "text-zinc-500"}`} />
              <span className="text-xs font-medium">{opt.label}</span>
              <span className="text-[10px] text-zinc-500">{opt.desc}</span>
            </button>
          );
        })}
      </div>

      {/* Script Input */}
      <div className="mt-4 space-y-1.5">
        <div className="flex items-center justify-between text-[11px]">
          <span className="font-medium text-zinc-300">节目稿件 / 对白</span>
          <button
            type="button"
            disabled={running}
            onClick={() => setRawText(SAMPLE_SCRIPTS[stylePreset])}
            className="text-sky-400 hover:text-sky-300"
          >
            填入示例稿件
          </button>
        </div>
        <textarea
          rows={6}
          disabled={running}
          value={rawText}
          onChange={(e) => setRawText(e.target.value)}
          placeholder="直接粘贴文本或对话，如：&#10;主播：各位听众晚上好……&#10;嘉宾：很高兴来到今天的节目……"
          className="w-full rounded-xl border border-[#2a2f3c] bg-[#0e1015] px-3.5 py-2.5 text-sm leading-relaxed text-zinc-100 outline-none placeholder:text-zinc-600 focus:border-sky-400"
        />
      </div>

      {/* Lightweight Skill pills */}
      {skillsCatalog.length > 0 && (
        <div className="mt-3 flex flex-wrap items-center gap-1.5">
          <span className="text-[10px] text-zinc-500">创作风格规范：</span>
          {skillsCatalog.map((sk) => {
            const active = selectedSkillIds.includes(sk.skill_id);
            return (
              <button
                key={sk.skill_id}
                type="button"
                disabled={running}
                onClick={() =>
                  onChangeSkillIds(
                    active
                      ? selectedSkillIds.filter((id) => id !== sk.skill_id)
                      : [...selectedSkillIds, sk.skill_id],
                  )
                }
                className={`rounded-full border px-2 py-0.5 text-[10px] transition ${
                  active
                    ? "border-violet-400/70 bg-violet-500/20 text-violet-100"
                    : "border-[#2a2f3c] bg-[#101217] text-zinc-400 hover:text-zinc-200"
                }`}
              >
                {sk.name}
              </button>
            );
          })}
          <Link
            href="/prompts"
            title="在工作台设置中编辑提示词与创作规范"
            className="inline-flex h-5 w-5 items-center justify-center rounded-full text-zinc-500 hover:bg-[#222630] hover:text-zinc-200"
          >
            <Settings className="h-3 w-3" />
          </Link>
        </div>
      )}

      {/* Collapsible Advanced Options (default closed!) */}
      <div className="mt-3">
        <button
          type="button"
          onClick={() => setAdvOpen((v) => !v)}
          className="inline-flex items-center gap-1 text-[11px] text-zinc-500 hover:text-zinc-300"
        >
          {advOpen ? <ChevronDown className="h-3.5 w-3.5" /> : <ChevronRight className="h-3.5 w-3.5" />}
          高级选项（默认自动选择最优引擎）
        </button>
        {advOpen && (
          <div className="mt-2 grid gap-2 rounded-xl border border-[#252a36] bg-[#101217] p-3 text-xs sm:grid-cols-3">
            <label className="space-y-1">
              <span className="text-[10px] text-zinc-500">配音方式</span>
              <select
                className="studio-input w-full py-1 text-[11px]"
                value={productionMode}
                onChange={(e) => setProductionMode(e.target.value as "auto" | "per_line" | "seed_audio_omni")}
              >
                <option value="auto">自动推荐（推荐）</option>
                <option value="per_line">逐句精细配音</option>
                <option value="seed_audio_omni">多角色整场连演</option>
              </select>
            </label>
            <label className="space-y-1">
              <span className="text-[10px] text-zinc-500">分场模型</span>
              <select
                className="studio-input w-full py-1 text-[11px]"
                value={llmId}
                onChange={(e) => setLlmId(e.target.value)}
              >
                <option value="">自动选择</option>
                {llmPlugins.map((p) => (
                  <option key={p.plugin_id} value={p.plugin_id}>{p.name}</option>
                ))}
              </select>
            </label>
            <label className="space-y-1">
              <span className="text-[10px] text-zinc-500">默认语音引擎</span>
              <select
                className="studio-input w-full py-1 text-[11px]"
                value={ttsId}
                onChange={(e) => setTtsId(e.target.value)}
              >
                <option value="">自动选择</option>
                {ttsPlugins.map((p) => (
                  <option key={p.plugin_id} value={p.plugin_id}>{p.name}</option>
                ))}
              </select>
            </label>
          </div>
        )}
      </div>

      {/* Unified Live Progress */}
      {running && (
        <div className="mt-4 space-y-2.5 rounded-xl border border-sky-500/35 bg-sky-950/20 p-3.5">
          <div className="flex items-center justify-between text-xs">
            <span className="inline-flex items-center gap-2 font-medium text-sky-200">
              <Loader2 className="h-3.5 w-3.5 animate-spin text-sky-400" />
              {job?.message || "正在启动初版制作流水线..."}
            </span>
            <span className="font-mono text-sky-300">{job?.progress_pct ?? 5}%</span>
          </div>
          <div className="h-1.5 overflow-hidden rounded-full bg-[#222733]">
            <div
              className="h-full bg-gradient-to-r from-sky-500 to-emerald-400 transition-all duration-300"
              style={{ width: `${Math.max(5, job?.progress_pct ?? 5)}%` }}
            />
          </div>
          <div className="flex flex-wrap items-center justify-between gap-1 text-[10px]">
            {PIPELINE_STAGES.map((st, idx) => {
              const done = currentStageIdx > idx;
              const active = currentStageIdx === idx;
              return (
                <span
                  key={st.key}
                  className={
                    done
                      ? "text-emerald-300"
                      : active
                        ? "font-medium text-sky-300"
                        : "text-zinc-600"
                  }
                >
                  {done ? "✓ " : active ? "● " : "○ "}
                  {st.label}
                </span>
              );
            })}
          </div>
        </div>
      )}

      {partialResult && (
        <div className="mt-3 space-y-2 rounded-lg border border-amber-500/45 bg-amber-500/12 px-3 py-2.5 text-xs text-amber-100">
          <div>{partialResult.message}</div>
          <div className="flex flex-wrap items-center gap-2">
            <button
              type="button"
              onClick={() => onComplete(partialResult.result)}
              className="rounded-md bg-amber-400 px-3 py-1 text-[11px] font-semibold text-slate-950 hover:bg-amber-300"
            >
              进入剪辑台查看已就绪部分
            </button>
            <button
              type="button"
              onClick={() => setPartialResult(null)}
              className="rounded-md border border-amber-400/40 px-3 py-1 text-[11px] text-amber-100 hover:bg-amber-500/20"
            >
              留在当前页排查
            </button>
          </div>
        </div>
      )}

      {error && (
        <div className="mt-3 rounded-lg border border-rose-500/40 bg-rose-500/10 px-3 py-2 text-xs text-rose-200">
          {error}
        </div>
      )}

      {/* Primary Action */}
      <div className="mt-5 flex flex-wrap items-center justify-between gap-3">
        {onManualStart ? (
          <button
            type="button"
            disabled={running}
            onClick={onManualStart}
            className="text-xs text-zinc-500 transition hover:text-zinc-200 disabled:opacity-40"
          >
            或手动新建空白场次，自己逐句编排 →
          </button>
        ) : (
          <span />
        )}
        <button
          type="button"
          disabled={running || !rawText.trim()}
          onClick={() => void handleStart()}
          className="inline-flex h-10 items-center gap-2 rounded-xl bg-gradient-to-r from-sky-500 to-cyan-400 px-6 text-sm font-semibold text-slate-950 shadow-[0_0_24px_rgba(14,165,233,0.35)] transition hover:brightness-110 disabled:opacity-50"
        >
          {running ? (
            <>
              <Loader2 className="h-4 w-4 animate-spin" />
              正在制作初版…
            </>
          ) : (
            <>
              <Sparkles className="h-4 w-4" />
              一键生成初版节目
            </>
          )}
        </button>
      </div>
    </div>
  );

  if (isModal) {
    return (
      <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/75 p-4 backdrop-blur-sm">
        {card}
      </div>
    );
  }

  return <div className="flex min-h-[calc(100vh-88px)] items-center justify-center p-6">{card}</div>;
}
