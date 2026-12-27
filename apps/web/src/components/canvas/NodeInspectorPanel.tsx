"use client";

import type { Edge, Node } from "@xyflow/react";
import type { CreationSkill, LineTake, TrackType } from "@voxstudio/contracts";
import {
  FileText,
  Filter,
  Loader2,
  Lock,
  Music,
  Play,
  RefreshCw,
  Sparkles,
  StickyNote,
  Trash2,
  Unlock,
  Users,
  Volume2,
  Wand2,
  X,
} from "lucide-react";
import { useEffect, useState } from "react";

import { AudioFader } from "@/components/audio-ui/AudioFader";
import { RotaryKnob } from "@/components/audio-ui/RotaryKnob";
import { api } from "@/lib/api";
import { SCENE_PRESET_SPECS, type ScenePresetName } from "@/lib/audio-engine/WebAudioEngine";

import type { CanvasActions } from "./CanvasNodes";
import {
  DEFAULT_CHARACTER_COLOR,
  getEffectiveNodeStatus,
  resolveTakeCharacter,
} from "./canvasProjection";

export const EMOTION_OPTIONS = [
  "neutral",
  "calm",
  "happy",
  "tense",
  "sad",
  "angry",
  "fearful",
  "surprised",
  "whisper",
  "excited",
];

export const PRESET_VOICE_OPTIONS = [
  { id: "", label: "使用插件默认音色" },
  { id: "male-qn-jingying", label: "男·沉稳精英 (male-qn-jingying)" },
  { id: "male-qn-badao", label: "男·低沉强硬 (male-qn-badao)" },
  { id: "male-qn-qingse", label: "男·青年温和 (male-qn-qingse)" },
  { id: "audiobook_male_1", label: "男·有声书旁白1 (audiobook_male_1)" },
  { id: "audiobook_male_2", label: "男·有声书苍老/沉厚 (audiobook_male_2)" },
  { id: "female-yujie", label: "女·干练冷淡 (female-yujie)" },
  { id: "female-chengshu", label: "女·成熟稳重 (female-chengshu)" },
  { id: "female-shaonv", label: "女·年轻敏锐 (female-shaonv)" },
  { id: "audiobook_female_1", label: "女·有声书旁白 (audiobook_female_1)" },
];

export function NodeInspectorPanel({
  nodeId,
  nodes,
  edges,
  actions,
  onSelectNode,
  onToggleCharacterFilter,
  onClose,
}: {
  nodeId: string;
  nodes: readonly Node[];
  edges: readonly Edge[];
  actions: CanvasActions;
  onSelectNode: (id: string) => void;
  onToggleCharacterFilter: (charName: string) => void;
  onClose: () => void;
}) {
  const node = nodes.find((n) => n.id === nodeId);
  const [pickedTts, setPickedTts] = useState(actions.ttsPlugins[0]?.plugin_id ?? "mock-tts");
  const [pickedScenario, setPickedScenario] = useState<"omni-dubbing" | "text-reading">("omni-dubbing");
  const [synthBusy, setSynthBusy] = useState(false);
  const [genAssetBusy, setGenAssetBusy] = useState(false);
  const [genMusicBusy, setGenMusicBusy] = useState(false);
  const [skills, setSkills] = useState<CreationSkill[]>([]);
  const [pickedSkillIds, setPickedSkillIds] = useState<string[]>([]);
  const [composeBusy, setComposeBusy] = useState(false);
  const [distillMsg, setDistillMsg] = useState<string | null>(null);

  useEffect(() => {
    api.listCreationSkills().then(setSkills).catch(() => undefined);
  }, []);

  useEffect(() => {
    if (!node) return;
    const d = (node.data ?? {}) as Record<string, unknown>;
    const preferred = d["preferred_tts_plugin_id"]
      ? String(d["preferred_tts_plugin_id"])
      : actions.ttsPlugins[0]?.plugin_id ?? "mock-tts";
    if (actions.ttsPlugins.some((p) => p.plugin_id === preferred)) {
      setPickedTts(preferred);
    } else if (actions.ttsPlugins[0]) {
      setPickedTts(actions.ttsPlugins[0].plugin_id);
    }
    setPickedScenario(d["scenario"] === "text-reading" ? "text-reading" : "omni-dubbing");
  }, [nodeId, node?.type, actions.ttsPlugins]); // eslint-disable-line react-hooks/exhaustive-deps

  if (!node) return null;

  const d = (node.data ?? {}) as Record<string, unknown>;
  const meta = actions.nodeMeta[node.id] ?? { locked: false, generatedBy: "human" };
  const kind = node.type === "take_compare_node" ? "take" : node.type === "music_sfx_node" ? "music" : "other";
  const status = getEffectiveNodeStatus(node.id, d, actions.nodeStatuses, kind);

  const typeMeta = (() => {
    switch (node.type) {
      case "take_compare_node":
        return { label: "对白盲听墙", icon: Volume2, color: "text-emerald-300" };
      case "character_voice_node":
        return { label: "角色音色", icon: Users, color: "text-amber-300" };
      case "audio_fx_node":
        return { label: "空间 / IR 效果", icon: Sparkles, color: "text-purple-300" };
      case "music_sfx_node":
        return { label: "配乐 / 音效 / 底噪", icon: Music, color: "text-cyan-300" };
      case "review_sticky_node":
        return { label: "导演便签", icon: StickyNote, color: "text-yellow-300" };
      case "script_node":
        return { label: "剧本源", icon: FileText, color: "text-sky-300" };
      default:
        return { label: "节点检查器", icon: FileText, color: "text-zinc-300" };
    }
  })();
  const TypeIcon = typeMeta.icon;

  // Connected peers lookup
  const peerNodes = (() => {
    const ids = new Set<string>();
    for (const e of edges) {
      if (e.source === node.id) ids.add(e.target);
      else if (e.target === node.id) ids.add(e.source);
    }
    return [...ids]
      .map((pid) => nodes.find((n) => n.id === pid))
      .filter((n): n is Node => Boolean(n));
  })();

  const ledClass =
    status === "ready"
      ? "bg-emerald-400"
      : status === "generating"
        ? "bg-sky-400 animate-pulse"
        : status === "error"
          ? "bg-rose-500"
          : "bg-zinc-500";

  return (
    <aside className="flex w-[320px] shrink-0 flex-col border-l border-[#252934] bg-[#14161b] text-zinc-100">
      {/* Header */}
      <div className="flex h-11 shrink-0 items-center justify-between border-b border-[#252934] px-3">
        <div className="flex min-w-0 items-center gap-2">
          <TypeIcon className={`h-4 w-4 shrink-0 ${typeMeta.color}`} />
          <span className="truncate text-xs font-semibold text-white">{typeMeta.label}</span>
          <span className={`h-2 w-2 shrink-0 rounded-full ${ledClass}`} />
          {meta.generatedBy === "ai_agent" && (
            <span className="rounded bg-violet-500/20 px-1 text-[9px] font-semibold text-violet-300">
              AI
            </span>
          )}
        </div>
        <div className="flex items-center gap-1">
          <button
            type="button"
            onClick={() => actions.toggleLock(node.id)}
            className={`rounded p-1 transition ${
              meta.locked
                ? "bg-amber-500/15 text-amber-300"
                : "text-zinc-500 hover:bg-[#222631] hover:text-zinc-200"
            }`}
            title={meta.locked ? "已锁定（AI 重跑不覆盖）" : "锁定节点"}
          >
            {meta.locked ? <Lock className="h-3.5 w-3.5" /> : <Unlock className="h-3.5 w-3.5" />}
          </button>
          <button
            type="button"
            onClick={() => {
              actions.deleteNode(node.id);
              onClose();
            }}
            className="rounded p-1 text-zinc-500 transition hover:bg-rose-500/20 hover:text-rose-300"
            title="删除节点"
          >
            <Trash2 className="h-3.5 w-3.5" />
          </button>
          <button
            type="button"
            onClick={onClose}
            className="rounded p-1 text-zinc-500 transition hover:bg-[#222631] hover:text-white"
            title="关闭检查器"
          >
            <X className="h-3.5 w-3.5" />
          </button>
        </div>
      </div>

      {/* Scrollable Inspector Body */}
      <div className="min-h-0 flex-1 space-y-4 overflow-y-auto p-3 text-xs">
        {node.type === "take_compare_node" && (() => {
          const ch = resolveTakeCharacter(node, actions.charRegistry, edges);
          const takes = Array.isArray(d["takes"]) ? (d["takes"] as LineTake[]) : [];
          const activeTakeId = d["active_take_id"] ? String(d["active_take_id"]) : takes[takes.length - 1]?.take_id;
          const trackTarget = String(d["track_target"] ?? "dialogue_main");
          const emotionTag = String(d["emotion_tag"] ?? "neutral");
          const textVal = String(d["text"] ?? "");
          const pan = typeof d["pan"] === "number" ? d["pan"] : 0;
          const gainDb = typeof d["gain_db"] === "number" ? d["gain_db"] : 0;
          const fxPeers = peerNodes.filter((p) => p.type === "audio_fx_node");
          const sfxPeers = peerNodes.filter((p) => p.type === "music_sfx_node");
          const stickyPeers = peerNodes.filter((p) => p.type === "review_sticky_node");

          const isOmniScene = d["generation_mode"] === "omni_scene";
          const charNames = Array.isArray(d["character_names"]) ? (d["character_names"] as string[]) : [];
          const embeddedSfx = Array.isArray(d["embedded_sfx"]) ? (d["embedded_sfx"] as string[]) : [];
          const isJimengSelected = pickedTts === "jimeng-seed-audio" || isOmniScene;

          const handleDraw = async () => {
            if (!textVal.trim()) return;
            setSynthBusy(true);
            try {
              await actions.synthesizeNode(
                node.id,
                pickedTts,
                isJimengSelected
                  ? {
                      scenario: isOmniScene ? "omni-dubbing" : pickedScenario,
                      model: "seed_audio_v1_5",
                      params: isOmniScene ? { mode: "omni_scene" } : {},
                    }
                  : undefined,
              );
            } finally {
              setSynthBusy(false);
            }
          };

          return (
            <>
              {/* Character & Emotion */}
              <div className="space-y-2">
                <div className="flex items-center gap-2">
                  <span
                    className="h-3 w-3 shrink-0 rounded-full"
                    style={{ backgroundColor: ch.color.hex ?? DEFAULT_CHARACTER_COLOR.hex }}
                  />
                  <input
                    className="studio-input flex-1 py-1 text-xs font-medium"
                    value={String(d["character_name"] ?? ch.name)}
                    onChange={(e) => actions.updateNodeData(node.id, { character_name: e.target.value })}
                    placeholder="角色名"
                  />
                  <select
                    className="studio-input w-24 py-1 text-[11px]"
                    value={emotionTag}
                    onChange={(e) => actions.updateNodeData(node.id, { emotion_tag: e.target.value })}
                  >
                    {!EMOTION_OPTIONS.includes(emotionTag) && (
                      <option value={emotionTag}>{emotionTag}</option>
                    )}
                    {EMOTION_OPTIONS.map((em) => (
                      <option key={em} value={em}>{em}</option>
                    ))}
                  </select>
                </div>

                {/* Track target segmented buttons */}
                <div className="grid grid-cols-2 gap-1 rounded-lg border border-[#252934] bg-[#0e0f12] p-0.5">
                  {([
                    ["dialogue_main", "主对白轨"],
                    ["dialogue_overlap", "抢话叠声轨"],
                  ] as const).map(([val, lbl]) => (
                    <button
                      key={val}
                      type="button"
                      onClick={() => actions.updateNodeData(node.id, { track_target: val })}
                      className={`rounded-md py-1 text-[11px] font-medium transition ${
                        trackTarget === val
                          ? "bg-[#222733] text-white shadow"
                          : "text-zinc-500 hover:text-zinc-200"
                      }`}
                    >
                      {lbl}
                    </button>
                  ))}
                </div>
              </div>

              {/* Dialogue Text */}
              {isOmniScene && (charNames.length > 0 || embeddedSfx.length > 0) && (
                <div className="space-y-1.5 rounded-lg border border-violet-500/35 bg-violet-950/20 p-2">
                  <div className="flex items-center gap-1 text-[10px] font-semibold text-violet-200">
                    <Sparkles className="h-3 w-3" />
                    Seed Audio 1.5 多角色场次直出
                  </div>
                  {charNames.length > 0 && (
                    <div className="flex flex-wrap gap-1">
                      {charNames.map((cn) => (
                        <span key={cn} className="rounded bg-violet-500/20 px-1.5 py-0.5 text-[9px] text-violet-200">
                          {cn}
                        </span>
                      ))}
                    </div>
                  )}
                  {embeddedSfx.length > 0 && (
                    <div className="text-[9px] text-zinc-400">
                      内置拟音：{embeddedSfx.join("、")}
                    </div>
                  )}
                </div>
              )}

              <div className="space-y-1.5">
                <div className="flex flex-wrap items-center justify-between gap-1">
                  <label className="text-[10px] font-medium uppercase tracking-wider text-zinc-400">
                    {isOmniScene ? "场次合演导演 Prompt" : "台词正文"}
                  </label>
                  {isOmniScene && (
                    <div className="flex items-center gap-1">
                      <button
                        type="button"
                        disabled={composeBusy}
                        onClick={async () => {
                          setComposeBusy(true);
                          setDistillMsg(null);
                          try {
                            const dlgLines = Array.isArray(d["dialogue_lines"])
                              ? (d["dialogue_lines"] as Array<{ speaker: string; text: string; emotion_tag?: string }>)
                              : [{ speaker: String(d["character_name"] ?? "角色"), text: textVal, emotion_tag: emotionTag }];
                            const res = await api.composeDirectorPrompt({
                              scene_title: String(d["character_name"] ?? "场次合演"),
                              characters: charNames,
                              lines: dlgLines,
                              skill_ids: pickedSkillIds,
                              base_prompt: String(d["prompt_directive"] ?? textVal),
                            });
                            actions.updateNodeData(node.id, {
                              prompt_directive: res.prompt,
                              text: res.prompt,
                              attached_skill_ids: pickedSkillIds,
                            });
                            setDistillMsg(`已按 ${res.used_skills.length} 个 Skill 润色`);
                          } catch (err) {
                            setDistillMsg(err instanceof Error ? err.message : "润色失败");
                          } finally {
                            setComposeBusy(false);
                          }
                        }}
                        className="inline-flex items-center gap-1 rounded bg-violet-500/20 px-1.5 py-0.5 text-[9px] text-violet-200 hover:bg-violet-500/35 disabled:opacity-50"
                      >
                        <Wand2 className="h-2.5 w-2.5" />
                        {composeBusy ? "润色中..." : "AI 润色"}
                      </button>
                      <button
                        type="button"
                        disabled={composeBusy || !String(d["prompt_directive"] ?? textVal).trim()}
                        onClick={async () => {
                          setComposeBusy(true);
                          setDistillMsg(null);
                          try {
                            const draft = await api.distillSkillFromPrompt({
                              source_prompt: String(d["prompt_directive"] ?? textVal),
                              category: "seed_audio",
                            });
                            await api.createCreationSkill({
                              name: draft.name,
                              category: draft.category,
                              description: draft.description,
                              tags: draft.tags,
                              content_md: draft.content_md,
                            });
                            setDistillMsg(`已沉淀 Skill「${draft.name}」`);
                          } catch (err) {
                            setDistillMsg(err instanceof Error ? err.message : "提炼失败");
                          } finally {
                            setComposeBusy(false);
                          }
                        }}
                        className="inline-flex items-center gap-1 rounded bg-amber-500/15 px-1.5 py-0.5 text-[9px] text-amber-200 hover:bg-amber-500/30 disabled:opacity-50"
                      >
                        <Sparkles className="h-2.5 w-2.5" />
                        总结为 Skill
                      </button>
                    </div>
                  )}
                </div>
                {isOmniScene && skills.length > 0 && (
                  <div className="flex flex-wrap gap-1">
                    {skills.slice(0, 6).map((sk) => {
                      const active = pickedSkillIds.includes(sk.skill_id);
                      return (
                        <button
                          key={sk.skill_id}
                          type="button"
                          onClick={() =>
                            setPickedSkillIds((prev) =>
                              active ? prev.filter((id) => id !== sk.skill_id) : [...prev, sk.skill_id],
                            )
                          }
                          className={`rounded-full border px-1.5 py-0.5 text-[9px] transition ${
                            active
                              ? "border-violet-400 bg-violet-500/25 text-white"
                              : "border-[#2a2f3b] bg-[#0e0f12] text-zinc-400 hover:text-zinc-200"
                          }`}
                        >
                          {sk.name}
                        </button>
                      );
                    })}
                  </div>
                )}
                {distillMsg && (
                  <div className="text-[10px] text-emerald-300">{distillMsg}</div>
                )}
                <textarea
                  rows={isOmniScene ? 6 : 3}
                  className="w-full rounded-lg border border-[#2a2f3b] bg-[#0e0f12] p-2 text-xs leading-relaxed text-zinc-100 outline-none focus:border-emerald-400/70"
                  value={textVal}
                  onChange={(e) => actions.updateNodeData(node.id, { text: e.target.value })}
                  placeholder={isOmniScene ? "编辑多角色对话与音效提示..." : "输入台词内容..."}
                />
              </div>

              {/* Hardware Mixing Controls (RotaryKnob + AudioFader) */}
              <div className="rounded-lg border border-[#252934] bg-[#111317] p-2.5">
                <div className="mb-2 text-[10px] font-medium text-zinc-400">空间声像与电平</div>
                <div className="flex items-center gap-3">
                  <div className="flex flex-col items-center">
                    <RotaryKnob
                      value={pan}
                      min={-1}
                      max={1}
                      step={0.05}
                      defaultValue={0}
                      bipolar
                      size={36}
                      accentColor="#22d3ee"
                      label="PAN"
                      formatValue={(v) =>
                        Math.abs(v) < 0.03 ? "C" : v < 0 ? `L${Math.round(-v * 100)}` : `R${Math.round(v * 100)}`
                      }
                      onChange={(next) => actions.updateNodeData(node.id, { pan: next })}
                    />
                    <span className="mt-0.5 font-mono text-[10px] text-cyan-300">
                      {Math.abs(pan) < 0.03 ? "C" : pan < 0 ? `L${Math.round(-pan * 100)}` : `R${Math.round(pan * 100)}`}
                    </span>
                  </div>
                  <div className="flex-1 space-y-1.5">
                    <div className="flex items-center justify-between text-[10px]">
                      <span className="text-zinc-400">GAIN</span>
                      <span className="font-mono text-sky-300">
                        {gainDb >= 0 ? "+" : ""}{gainDb.toFixed(1)} dB
                      </span>
                    </div>
                    <AudioFader
                      orientation="horizontal"
                      value={gainDb}
                      min={-24}
                      max={12}
                      step={0.5}
                      defaultValue={0}
                      accentColor="#38bdf8"
                      title="片段增益 (dB)，双击归零"
                      onChange={(next) => actions.updateNodeData(node.id, { gain_db: next })}
                    />
                  </div>
                </div>
              </div>

              {/* Blind-Audition Takes */}
              <div className="space-y-1.5">
                <div className="flex items-center justify-between">
                  <span className="text-[10px] font-medium text-zinc-400">
                    Take 盲听版本 ({takes.length})
                  </span>
                  {takes.length > 0 && (
                    <button
                      type="button"
                      onClick={() => void actions.syncNodeToTimeline(node.id)}
                      className="inline-flex items-center gap-1 rounded bg-sky-500/15 px-1.5 py-0.5 text-[10px] text-sky-300 hover:bg-sky-500/30"
                      title="热更新当前 Take 到时间轴（保留精剪）"
                    >
                      <RefreshCw className="h-2.5 w-2.5" /> 热更新入轨
                    </button>
                  )}
                </div>

                {takes.length === 0 ? (
                  <div className="rounded-lg border border-amber-500/30 bg-amber-500/10 px-2.5 py-2 text-[11px] text-amber-200">
                    待合成：选择下方 TTS 插件并点击「+ 抽卡」
                  </div>
                ) : (
                  <div className="space-y-1">
                    {takes.map((t, idx) => {
                      const isActive = t.take_id === activeTakeId;
                      const label = actions.blindMode
                        ? `盲听方案 ${String.fromCharCode(65 + idx)}`
                        : `Take ${idx + 1} · ${t.plugin_id}`;
                      return (
                        <div
                          key={t.take_id}
                          onClick={() => actions.updateNodeData(node.id, { active_take_id: t.take_id })}
                          className={`flex cursor-pointer items-center justify-between rounded-lg border px-2 py-1.5 text-[11px] transition ${
                            isActive
                              ? "border-emerald-400/75 bg-emerald-500/15 text-emerald-200"
                              : "border-[#252934] bg-[#0e0f12] text-zinc-300 hover:border-zinc-500"
                          }`}
                        >
                          <div className="min-w-0">
                            <div className="truncate font-medium">{label}</div>
                            {t.duration_ms > 0 && (
                              <div className="font-mono text-[9px] text-zinc-400">
                                {(t.duration_ms / 1000).toFixed(2)}s
                              </div>
                            )}
                          </div>
                          <button
                            type="button"
                            onClick={(e) => {
                              e.stopPropagation();
                              void actions.auditionAsset(t.media_asset_id);
                            }}
                            className="ml-2 inline-flex h-6 w-6 shrink-0 items-center justify-center rounded bg-[#222733] text-emerald-300 hover:bg-emerald-500/25"
                            title="试听 Opus 预览"
                          >
                            <Play className="h-3 w-3" />
                          </button>
                        </div>
                      );
                    })}
                  </div>
                )}

                {isJimengSelected && !isOmniScene && (
                  <div className="grid grid-cols-2 gap-1 rounded-md border border-violet-500/30 bg-[#0e0f12] p-0.5 pt-0.5">
                    {([
                      ["omni-dubbing", "全能配音 / 拟音"],
                      ["text-reading", "纯朗读 (≤300字)"],
                    ] as const).map(([val, lbl]) => (
                      <button
                        key={val}
                        type="button"
                        onClick={() => {
                          setPickedScenario(val);
                          actions.updateNodeData(node.id, { scenario: val });
                        }}
                        className={`rounded py-1 text-[10px] font-medium transition ${
                          pickedScenario === val ? "bg-violet-500/25 text-violet-200" : "text-zinc-500 hover:text-zinc-200"
                        }`}
                      >
                        {lbl}
                      </button>
                    ))}
                  </div>
                )}

                <div className="flex items-center gap-1.5 pt-1">
                  <select
                    className="studio-input min-w-0 flex-1 py-1 text-[11px]"
                    value={pickedTts}
                    onChange={(e) => setPickedTts(e.target.value)}
                  >
                    {actions.ttsPlugins.map((p) => (
                      <option key={p.plugin_id} value={p.plugin_id}>{p.plugin_id}</option>
                    ))}
                  </select>
                  <button
                    type="button"
                    disabled={synthBusy || !textVal.trim()}
                    onClick={() => void handleDraw()}
                    className="inline-flex shrink-0 items-center gap-1 rounded-md bg-emerald-500/20 px-2.5 py-1.5 text-[11px] font-medium text-emerald-200 hover:bg-emerald-500/35 disabled:opacity-50"
                  >
                    {synthBusy && <Loader2 className="h-3 w-3 animate-spin" />}
                    {synthBusy ? "合成中" : "+ 抽卡"}
                  </button>
                </div>
              </div>

              {/* Linked Nodes */}
              {(fxPeers.length > 0 || sfxPeers.length > 0 || stickyPeers.length > 0) && (
                <div className="space-y-1.5 border-t border-[#252934] pt-3">
                  <div className="text-[10px] font-medium text-zinc-400">关联节点</div>
                  <div className="flex flex-wrap gap-1.5">
                    {fxPeers.map((fp) => (
                      <button
                        key={fp.id}
                        type="button"
                        onClick={() => onSelectNode(fp.id)}
                        className="inline-flex items-center gap-1 rounded bg-purple-500/15 px-2 py-1 text-[10px] text-purple-200 hover:bg-purple-500/30"
                      >
                        <Sparkles className="h-2.5 w-2.5" />
                        {String((fp.data ?? {})["label"] ?? "FX")}
                      </button>
                    ))}
                    {sfxPeers.map((sp) => (
                      <button
                        key={sp.id}
                        type="button"
                        onClick={() => onSelectNode(sp.id)}
                        className="inline-flex items-center gap-1 rounded bg-cyan-500/15 px-2 py-1 text-[10px] text-cyan-200 hover:bg-cyan-500/30"
                      >
                        <Music className="h-2.5 w-2.5" />
                        {String((sp.data ?? {})["label"] ?? "SFX")}
                      </button>
                    ))}
                    {stickyPeers.map((st) => (
                      <button
                        key={st.id}
                        type="button"
                        onClick={() => onSelectNode(st.id)}
                        className="inline-flex items-center gap-1 rounded bg-yellow-500/15 px-2 py-1 text-[10px] text-yellow-200 hover:bg-yellow-500/30"
                      >
                        <StickyNote className="h-2.5 w-2.5" />
                        导演便签
                      </button>
                    ))}
                  </div>
                </div>
              )}
            </>
          );
        })()}

        {node.type === "character_voice_node" && (() => {
          const name = String(d["name"] ?? "角色");
          const entry = actions.charRegistry.byNodeId[node.id] ?? actions.charRegistry.byName[name];
          const color = entry?.color ?? DEFAULT_CHARACTER_COLOR;
          const voiceAssetId = d["voice_asset_id"] ? String(d["voice_asset_id"]) : "";
          const voiceId = d["voice_id"] ? String(d["voice_id"]) : "";
          const preferredTts = String(d["preferred_tts_plugin_id"] ?? actions.ttsPlugins[0]?.plugin_id ?? "mock-tts");
          const isFiltered = actions.activeCharacterFilter === name;

          return (
            <div className="space-y-3">
              <div className="flex items-center justify-between rounded-lg border p-2.5" style={{ borderColor: color.border, backgroundColor: color.bg }}>
                <div className="flex items-center gap-2">
                  <span className="h-3 w-3 rounded-full" style={{ backgroundColor: color.hex }} />
                  <div>
                    <div className="text-xs font-semibold text-white">{name}</div>
                    <div className="text-[10px] text-zinc-300">本剧共 {entry?.lineCount ?? 0} 句对白</div>
                  </div>
                </div>
                <button
                  type="button"
                  onClick={() => onToggleCharacterFilter(name)}
                  className={`inline-flex items-center gap-1 rounded px-2 py-1 text-[10px] font-medium transition ${
                    isFiltered ? "bg-sky-500 text-slate-950" : "bg-[#181b21] text-zinc-200 hover:bg-[#252934]"
                  }`}
                >
                  <Filter className="h-2.5 w-2.5" />
                  {isFiltered ? "取消高亮" : "高亮台词"}
                </button>
              </div>

              <div className="space-y-1">
                <label className="text-[10px] text-zinc-400">角色名称</label>
                <input
                  className="studio-input w-full py-1.5 text-xs"
                  value={name}
                  onChange={(e) => actions.updateNodeData(node.id, { name: e.target.value })}
                />
              </div>

              <div className="space-y-1">
                <label className="text-[10px] text-zinc-400">默认 TTS 插件</label>
                <select
                  className="studio-input w-full py-1.5 text-xs"
                  value={preferredTts}
                  onChange={(e) => actions.updateNodeData(node.id, { preferred_tts_plugin_id: e.target.value })}
                >
                  {actions.ttsPlugins.map((p) => (
                    <option key={p.plugin_id} value={p.plugin_id}>{p.plugin_id}</option>
                  ))}
                </select>
              </div>

              <div className="space-y-1">
                <label className="text-[10px] text-zinc-400">
                  {preferredTts === "jimeng-seed-audio"
                    ? `即梦官方音色 (${actions.jimengVoices.length || 143})`
                    : "MiniMax / 预设音色 (voice_id)"}
                </label>
                {preferredTts === "jimeng-seed-audio" && actions.jimengVoices.length > 0 ? (
                  <select
                    className="studio-input w-full py-1.5 text-xs"
                    value={actions.jimengVoices.some((v) => v.voiceId === voiceId) ? voiceId : ""}
                    onChange={(e) => actions.updateNodeData(node.id, { voice_id: e.target.value || null })}
                  >
                    <option value="">自动 / 不指定音色</option>
                    {actions.jimengVoices.map((v) => (
                      <option key={v.voiceId} value={v.voiceId}>
                        {v.voiceName} ({v.voiceId})
                      </option>
                    ))}
                  </select>
                ) : (
                  <select
                    className="studio-input w-full py-1.5 text-xs"
                    value={PRESET_VOICE_OPTIONS.some((v) => v.id === voiceId) ? voiceId : ""}
                    onChange={(e) => actions.updateNodeData(node.id, { voice_id: e.target.value || null })}
                  >
                    {PRESET_VOICE_OPTIONS.map((opt) => (
                      <option key={opt.id || "default"} value={opt.id}>{opt.label}</option>
                    ))}
                  </select>
                )}
                <input
                  className="studio-input w-full py-1 font-mono text-[11px]"
                  value={voiceId}
                  onChange={(e) => actions.updateNodeData(node.id, { voice_id: e.target.value || null })}
                  placeholder="自定义 voice_id..."
                />
              </div>

              <div className="space-y-1">
                <label className="text-[10px] text-zinc-400">参考音频资产</label>
                <select
                  className="studio-input w-full py-1.5 text-xs"
                  value={voiceAssetId}
                  onChange={(e) => actions.updateNodeData(node.id, { voice_asset_id: e.target.value || null })}
                >
                  <option value="">无参考音频</option>
                  {actions.mediaLibrary.map((m) => (
                    <option key={m.media_asset_id} value={m.media_asset_id}>
                      [{m.kind}] {m.name}
                    </option>
                  ))}
                </select>
                {voiceAssetId && (
                  <button
                    type="button"
                    onClick={() => void actions.auditionAsset(voiceAssetId)}
                    className="mt-1 inline-flex w-full items-center justify-center gap-1.5 rounded-md bg-amber-500/20 py-1.5 text-[11px] font-medium text-amber-200 hover:bg-amber-500/35"
                  >
                    <Play className="h-3 w-3" /> 试听参考音色
                  </button>
                )}
              </div>
              <div className="rounded-lg border border-[#252934] bg-[#0e0f12] p-2 text-[10px] leading-relaxed text-zinc-400">
                无线绑定模式：无需拉满屏斜线，左侧台词色条自动继承此角色音色与颜色；完整连线关系已无损保留于工程数据中。
              </div>
            </div>
          );
        })()}

        {node.type === "audio_fx_node" && (() => {
          const preset = String(d["preset"] ?? "hall") as ScenePresetName;
          const params = (d["parameters"] as Record<string, unknown> | undefined) ?? {};
          const wetMix = typeof params["wet_dry_mix"] === "number" ? params["wet_dry_mix"] : SCENE_PRESET_SPECS[preset]?.wet ?? 0.45;
          const bypass = Boolean(d["bypass"] ?? false);
          const mountedTakes = peerNodes.filter((p) => p.type === "take_compare_node");

          return (
            <div className="space-y-3">
              <div className="space-y-1">
                <label className="text-[10px] text-zinc-400">声场 IR 预设</label>
                <select
                  className="studio-input w-full py-1.5 text-xs"
                  value={preset}
                  onChange={(e) => {
                    const nextPreset = e.target.value as ScenePresetName;
                    actions.updateNodeData(node.id, {
                      preset: nextPreset,
                      label: `${SCENE_PRESET_SPECS[nextPreset].label}预设`,
                      tier: "web_ir_preset",
                      plugin_id: "builtin-ir",
                      parameters: { ...params, wet_dry_mix: SCENE_PRESET_SPECS[nextPreset].wet },
                    });
                  }}
                >
                  {(Object.keys(SCENE_PRESET_SPECS) as ScenePresetName[]).map((key) => (
                    <option key={key} value={key}>
                      {SCENE_PRESET_SPECS[key].label} ({key})
                    </option>
                  ))}
                </select>
              </div>

              <div className="flex items-center justify-between rounded-lg border border-[#252934] bg-[#111317] p-3">
                <div className="flex items-center gap-3">
                  <RotaryKnob
                    value={wetMix}
                    min={0.05}
                    max={1}
                    step={0.05}
                    defaultValue={SCENE_PRESET_SPECS[preset]?.wet ?? 0.45}
                    size={42}
                    accentColor="#c084fc"
                    label="干湿比"
                    formatValue={(v) => `${Math.round(v * 100)}%`}
                    disabled={bypass}
                    onChange={(next) => actions.updateNodeData(node.id, { parameters: { ...params, wet_dry_mix: next } })}
                  />
                  <div className="font-mono text-xs text-purple-300">
                    {Math.round(wetMix * 100)}%
                  </div>
                </div>
                <button
                  type="button"
                  onClick={() => actions.updateNodeData(node.id, { bypass: !bypass })}
                  className={`rounded-md border px-2.5 py-1.5 text-[11px] font-medium transition ${
                    bypass
                      ? "border-amber-500/60 bg-amber-500/20 text-amber-200"
                      : "border-[#2f3545] bg-[#1d212b] text-zinc-300 hover:text-white"
                  }`}
                >
                  {bypass ? "已绕过 (BYPASS)" : "启用中 (ACTIVE)"}
                </button>
              </div>

              <button
                type="button"
                onClick={() => void actions.auditionFxNode(node.id, preset)}
                className="inline-flex w-full items-center justify-center gap-1.5 rounded-md bg-purple-500/25 py-2 text-xs font-medium text-purple-200 hover:bg-purple-500/40"
              >
                <Play className="h-3.5 w-3.5" /> 连线 0ms 实时试听
              </button>

              {mountedTakes.length > 0 && (
                <div className="space-y-1.5 border-t border-[#252934] pt-3">
                  <div className="text-[10px] font-medium text-zinc-400">
                    挂载台词 ({mountedTakes.length} 句)
                  </div>
                  <div className="max-h-52 space-y-1 overflow-y-auto">
                    {mountedTakes.map((tn) => (
                      <button
                        key={tn.id}
                        type="button"
                        onClick={() => onSelectNode(tn.id)}
                        className="w-full rounded border border-[#252934] bg-[#0e0f12] px-2 py-1.5 text-left text-[11px] hover:border-purple-400/60"
                      >
                        <div className="font-medium text-zinc-200">{String((tn.data ?? {})["character_name"] ?? "旁白")}</div>
                        <div className="truncate text-[10px] text-zinc-400">{String((tn.data ?? {})["text"] ?? "")}</div>
                      </button>
                    ))}
                  </div>
                </div>
              )}
            </div>
          );
        })()}

        {node.type === "music_sfx_node" && (() => {
          const mediaAssetId = d["media_asset_id"] ? String(d["media_asset_id"]) : "";
          const trackType = String(d["track_type"] ?? "sfx_anchored") as TrackType;
          const autoDucking = Boolean(d["auto_ducking"] ?? true);
          const gainDb = typeof d["gain_db"] === "number" ? d["gain_db"] : 0;
          const startMs = typeof d["start_ms"] === "number" ? d["start_ms"] : 0;
          const isLinkedToTake = peerNodes.some((p) => p.type === "take_compare_node");

          return (
            <div className="space-y-3">
              <div className="space-y-1">
                <label className="text-[10px] text-zinc-400">名称标签</label>
                <input
                  className="studio-input w-full py-1.5 text-xs"
                  value={String(d["label"] ?? "")}
                  onChange={(e) => actions.updateNodeData(node.id, { label: e.target.value })}
                />
              </div>

              <div className="space-y-1">
                <label className="text-[10px] text-zinc-400">目标轨道类型</label>
                <select
                  className="studio-input w-full py-1.5 text-xs"
                  value={trackType}
                  onChange={(e) => actions.updateNodeData(node.id, { track_type: e.target.value })}
                >
                  <option value="bgm">背景配乐 (BGM)</option>
                  <option value="sfx_anchored">锚定音效 (SFX)</option>
                  <option value="room_tone">环境底噪 (Room Tone)</option>
                </select>
              </div>

              <div className="space-y-1.5">
                <label className="text-[10px] text-zinc-400">绑定媒资</label>
                <select
                  className="studio-input w-full py-1.5 text-xs"
                  value={mediaAssetId}
                  onChange={(e) => {
                    const chosen = actions.mediaLibrary.find((m) => m.media_asset_id === e.target.value);
                    actions.updateNodeData(node.id, {
                      media_asset_id: e.target.value || null,
                      media_name: chosen?.name ?? "未选择",
                      duration_ms: chosen?.duration_ms ?? 5000,
                      status: e.target.value ? "ready" : "pending",
                    });
                  }}
                >
                  <option value="">选择本地媒资...</option>
                  {actions.mediaLibrary.map((m) => (
                    <option key={m.media_asset_id} value={m.media_asset_id}>
                      [{m.kind}] {m.name}
                    </option>
                  ))}
                </select>
                <div className="flex gap-1.5">
                  <button
                    type="button"
                    disabled={genAssetBusy}
                    onClick={() => {
                      setGenAssetBusy(true);
                      void actions.generateAndBindDemoAsset(node.id, trackType).finally(() => setGenAssetBusy(false));
                    }}
                    className="flex-1 rounded-md bg-cyan-500/20 py-1.5 text-[11px] font-medium text-cyan-200 hover:bg-cyan-500/35 disabled:opacity-50"
                  >
                    {genAssetBusy ? "入库中..." : "+ 生成示例音频"}
                  </button>
                  {mediaAssetId && (
                    <button
                      type="button"
                      onClick={() => void actions.auditionAsset(mediaAssetId)}
                      className="inline-flex items-center gap-1 rounded-md bg-[#222733] px-3 py-1.5 text-[11px] text-cyan-300 hover:bg-[#2d3444]"
                    >
                      <Play className="h-3 w-3" /> 试听
                    </button>
                  )}
                </div>
              </div>

              <div className="rounded-lg border border-[#252934] bg-[#111317] p-2.5 space-y-1.5">
                <div className="flex items-center justify-between text-[10px]">
                  <span className="text-zinc-400">输出电平 (dB)</span>
                  <span className="font-mono text-cyan-300">
                    {gainDb >= 0 ? "+" : ""}{gainDb.toFixed(1)} dB
                  </span>
                </div>
                <AudioFader
                  orientation="horizontal"
                  value={gainDb}
                  min={-24}
                  max={6}
                  step={0.5}
                  defaultValue={-2}
                  accentColor="#22d3ee"
                  title="电平增益 (dB)，双击复位"
                  onChange={(next) => actions.updateNodeData(node.id, { gain_db: next })}
                />
              </div>

              {isLinkedToTake && trackType === "sfx_anchored" ? (
                <div className="rounded-lg border border-cyan-500/30 bg-cyan-500/10 px-2.5 py-2 text-[10px] text-cyan-200">
                  已锚定对白：在时间轴上拖动对白片段时自动跟随偏移。
                </div>
              ) : (
                <div className="flex items-center justify-between text-[11px]">
                  <span className="text-zinc-400">相对起点 (ms)</span>
                  <input
                    type="number"
                    min={0}
                    step={100}
                    value={startMs}
                    onChange={(e) => actions.updateNodeData(node.id, { start_ms: Math.max(0, Number(e.target.value) || 0) })}
                    className="studio-input w-24 py-1 font-mono text-[11px]"
                  />
                </div>
              )}

              {trackType === "bgm" && (
                <>
                  <div className="space-y-2 rounded-lg border border-violet-500/35 bg-violet-950/20 p-2.5">
                    <div className="flex items-center gap-1 text-[10px] font-semibold text-violet-200">
                      <Sparkles className="h-3 w-3" />
                      SeedMusic 1.0 Preview 定制配乐
                    </div>
                    <textarea
                      rows={3}
                      className="w-full rounded border border-[#2a2f3b] bg-[#0e0f12] p-1.5 text-[11px] text-zinc-100 outline-none focus:border-violet-400"
                      value={String(d["music_prompt"] ?? d["search_query"] ?? "")}
                      onChange={(e) => actions.updateNodeData(node.id, { music_prompt: e.target.value })}
                      placeholder="描述风格、乐器、情绪与节奏（如：悬疑大提琴与极简钢琴，纯音乐）"
                    />
                    <div className="flex items-center justify-between gap-2 text-[10px] text-zinc-400">
                      <label className="inline-flex items-center gap-1">
                        时长(秒)
                        <input
                          type="number"
                          min={30}
                          max={360}
                          className="studio-input w-16 py-0.5 font-mono text-[11px]"
                          value={Number(d["music_duration_s"] ?? 60)}
                          onChange={(e) =>
                            actions.updateNodeData(node.id, {
                              music_duration_s: Math.max(30, Math.min(360, Number(e.target.value) || 60)),
                            })
                          }
                        />
                      </label>
                      <button
                        type="button"
                        disabled={genMusicBusy}
                        onClick={() => {
                          const pText = String(d["music_prompt"] ?? d["search_query"] ?? d["label"] ?? "").trim();
                          if (!pText) return;
                          setGenMusicBusy(true);
                          void actions
                            .generateMusicForNode(node.id, pText, Number(d["music_duration_s"] ?? 60))
                            .finally(() => setGenMusicBusy(false));
                        }}
                        className="inline-flex items-center gap-1 rounded bg-violet-500/30 px-2.5 py-1 text-[10px] font-medium text-violet-100 hover:bg-violet-500/45 disabled:opacity-50"
                      >
                        {genMusicBusy && <Loader2 className="h-3 w-3 animate-spin" />}
                        {genMusicBusy ? "生成中..." : "生成并绑定 BGM"}
                      </button>
                    </div>
                  </div>
                  <label className="flex cursor-pointer items-center gap-2 text-[11px] text-zinc-300">
                    <input
                      type="checkbox"
                      checked={autoDucking}
                      onChange={(e) => actions.updateNodeData(node.id, { auto_ducking: e.target.checked })}
                    />
                    启用 Lookahead 自动闪避
                  </label>
                </>
              )}
            </div>
          );
        })()}

        {node.type === "review_sticky_node" && (
          <div className="space-y-2">
            <label className="text-[10px] font-medium text-yellow-300/90">导演便签内容</label>
            <textarea
              rows={5}
              className="w-full rounded-lg border border-yellow-500/35 bg-[#1b170e] p-2.5 text-xs leading-relaxed text-yellow-100 outline-none focus:border-yellow-400"
              value={String(d["note"] ?? "")}
              onChange={(e) => actions.updateNodeData(node.id, { note: e.target.value })}
            />
            <div className="text-[10px] text-yellow-300/70">
              增量同步时自动转为时间轴标尺黄标
            </div>
          </div>
        )}

        {node.type === "script_node" && (
          <div className="space-y-2 rounded-lg border border-[#252934] bg-[#111317] p-3">
            <div className="text-sm font-semibold text-white">{String(d["title"] ?? "未命名剧集")}</div>
            <div className="text-xs text-zinc-400">
              共 {String(d["scene_count"] ?? 0)} 场 · {String(d["line_count"] ?? 0)} 句对白
            </div>
          </div>
        )}
      </div>
    </aside>
  );
}
