"use client";

import "@xyflow/react/dist/style.css";

import {
  Background,
  Controls,
  Handle,
  MiniMap,
  Position,
  ReactFlow,
  addEdge,
  useEdgesState,
  useNodesState,
  type Connection,
  type Edge,
  type Node,
  type NodeProps,
} from "@xyflow/react";
import type {
  AssetKind,
  CanvasGraph,
  CanvasNodeType,
  LineTake,
  MediaAsset,
  PluginConfig,
  Project,
  TrackType,
} from "@voxstudio/contracts";
import {
  ArrowRight,
  Eye,
  EyeOff,
  FileText,
  LayoutGrid,
  Music,
  Play,
  Plus,
  Save,
  Sparkles,
  StickyNote,
  Users,
  Volume2,
  Wand2,
  X,
} from "lucide-react";
import { useRouter, useSearchParams } from "next/navigation";
import { createContext, useCallback, useContext, useEffect, useMemo, useState } from "react";

import { api } from "@/lib/api";
import { SCENE_PRESET_SPECS, webAudioEngine, type ScenePresetName } from "@/lib/audio-engine/WebAudioEngine";

const EMOTION_OPTIONS = ["neutral", "happy", "tense", "sad", "angry", "whisper", "excited"];

function encodeBytesBase64(bytes: Uint8Array): string {
  const chunkSize = 0x8000;
  let binary = "";
  for (let i = 0; i < bytes.length; i += chunkSize) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunkSize));
  }
  return btoa(binary);
}

/** Generate a lightweight 48kHz PCM WAV sample locally for quick BGM / SFX / Room Tone binding. */
function generateDemoWav(trackType: TrackType): {
  audio_b64: string;
  name: string;
  kind: AssetKind;
  duration_ms: number;
} {
  const sr = 48000;
  const durationS = trackType === "bgm" ? 4.0 : trackType === "room_tone" ? 3.0 : 0.9;
  const numSamples = Math.floor(sr * durationS);
  const pcm = new Int16Array(numSamples);

  if (trackType === "bgm") {
    const freqs = [110, 164.81, 220, 261.63];
    for (let i = 0; i < numSamples; i++) {
      const t = i / sr;
      const env = Math.min(1, t / 0.25) * Math.min(1, (durationS - t) / 0.4);
      let s = 0;
      for (const f of freqs) s += Math.sin(2 * Math.PI * f * t);
      pcm[i] = Math.round((s / freqs.length) * 0.24 * env * 32767);
    }
  } else if (trackType === "room_tone") {
    let last = 0;
    let seed = 4242;
    for (let i = 0; i < numSamples; i++) {
      seed = (1664525 * seed + 1013904223) >>> 0;
      const white = (seed / 0xffffffff) * 2 - 1;
      last = (last + 0.03 * white) / 1.03;
      const t = i / sr;
      const env = Math.min(1, t / 0.1) * Math.min(1, (durationS - t) / 0.1);
      pcm[i] = Math.round(Math.max(-1, Math.min(1, last * 1.4 * env)) * 0.22 * 32767);
    }
  } else {
    for (let i = 0; i < numSamples; i++) {
      const t = i / sr;
      const env = Math.exp(-4.8 * t);
      const s =
        Math.sin(2 * Math.PI * 523.25 * t) * 0.55 +
        Math.sin(2 * Math.PI * 783.99 * t) * 0.3 +
        Math.sin(2 * Math.PI * 1046.5 * t) * 0.15;
      pcm[i] = Math.round(s * env * 0.45 * 32767);
    }
  }

  const dataLen = pcm.byteLength;
  const wav = new ArrayBuffer(44 + dataLen);
  const view = new DataView(wav);
  const writeStr = (off: number, str: string) => {
    for (let i = 0; i < str.length; i++) view.setUint8(off + i, str.charCodeAt(i));
  };
  writeStr(0, "RIFF");
  view.setUint32(4, 36 + dataLen, true);
  writeStr(8, "WAVE");
  writeStr(12, "fmt ");
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true);
  view.setUint16(22, 1, true);
  view.setUint32(24, sr, true);
  view.setUint32(28, sr * 2, true);
  view.setUint16(32, 2, true);
  view.setUint16(34, 16, true);
  writeStr(36, "data");
  view.setUint32(40, dataLen, true);
  new Uint8Array(wav, 44).set(new Uint8Array(pcm.buffer));

  const kind: AssetKind = trackType === "bgm" ? "bgm" : trackType === "room_tone" ? "room_tone" : "sfx";
  const label = trackType === "bgm" ? "示例悬疑铺底BGM" : trackType === "room_tone" ? "示例室内底噪" : "示例提示音效";
  return {
    audio_b64: encodeBytesBase64(new Uint8Array(wav)),
    name: `${label}_${Date.now().toString(36).slice(-4)}`,
    kind,
    duration_ms: Math.round(durationS * 1000),
  };
}

interface CanvasActions {
  blindMode: boolean;
  ttsPlugins: PluginConfig[];
  mediaLibrary: MediaAsset[];
  episodeId: string;
  edges: Edge[];
  nodes: Node[];
  updateNodeData: (nodeId: string, patch: Record<string, unknown>) => void;
  deleteNode: (nodeId: string) => void;
  synthesizeNode: (nodeId: string, ttsPluginId: string) => Promise<void>;
  auditionFxNode: (nodeId: string, preset: ScenePresetName) => Promise<void>;
  auditionAsset: (assetId: string) => Promise<void>;
  generateAndBindDemoAsset: (nodeId: string, trackType: TrackType) => Promise<void>;
}

const CanvasCtx = createContext<CanvasActions | null>(null);

function useCanvasActions(): CanvasActions {
  const ctx = useContext(CanvasCtx);
  if (!ctx) throw new Error("CanvasCtx missing");
  return ctx;
}

function NodeDeleteButton({ nodeId }: { nodeId: string }) {
  const actions = useCanvasActions();
  return (
    <button
      type="button"
      onClick={(e) => {
        e.stopPropagation();
        actions.deleteNode(nodeId);
      }}
      className="nodrag rounded p-0.5 text-slate-500 transition hover:bg-rose-500/20 hover:text-rose-300"
      title="删除节点"
    >
      <X className="h-3.5 w-3.5" />
    </button>
  );
}

function ScriptNodeView({ id, data }: NodeProps) {
  return (
    <div className="w-56 rounded-xl border border-sky-500/45 bg-studio-panel p-3 shadow-lg">
      <div className="mb-1 flex items-center justify-between text-xs font-semibold text-sky-300">
        <span className="inline-flex items-center gap-1.5">
          <FileText className="h-3.5 w-3.5" />
          剧本节点
        </span>
        <NodeDeleteButton nodeId={id} />
      </div>
      <div className="text-sm font-medium text-white">{String(data["title"] ?? "未命名剧集")}</div>
      <div className="mt-1 text-[11px] text-slate-400">
        场景 {String(data["scene_count"] ?? 0)} · 台词 {String(data["line_count"] ?? 0)} 句
      </div>
      <div className="mt-1 text-[10px] text-sky-400/80">可连线 FX 节点作为主轨全局效果</div>
      <Handle type="source" position={Position.Right} className="!bg-sky-400" />
    </div>
  );
}

function CharacterVoiceNodeView({ id, data }: NodeProps) {
  const actions = useCanvasActions();
  const voiceAssetId = data["voice_asset_id"] ? String(data["voice_asset_id"]) : "";
  const preferredTts = String(data["preferred_tts_plugin_id"] ?? "mock-tts");
  return (
    <div className="w-60 rounded-xl border border-amber-500/45 bg-studio-panel p-3 shadow-lg">
      <Handle type="target" position={Position.Left} className="!bg-amber-400" />
      <div className="mb-1.5 flex items-center justify-between text-xs font-semibold text-amber-300">
        <span className="inline-flex items-center gap-1.5">
          <Users className="h-3.5 w-3.5" />
          角色音色
        </span>
        <NodeDeleteButton nodeId={id} />
      </div>
      <div className="nodrag space-y-1.5 text-[11px]">
        <input
          className="studio-input w-full py-1 text-xs font-medium text-white"
          value={String(data["name"] ?? "")}
          onChange={(e) => actions.updateNodeData(id, { name: e.target.value })}
          placeholder="角色名"
        />
        <select
          className="studio-input w-full py-1 text-[11px]"
          value={preferredTts}
          onChange={(e) => actions.updateNodeData(id, { preferred_tts_plugin_id: e.target.value })}
        >
          {actions.ttsPlugins.map((p) => (
            <option key={p.plugin_id} value={p.plugin_id}>
              TTS：{p.plugin_id}
            </option>
          ))}
        </select>
        <select
          className="studio-input w-full py-1 text-[11px]"
          value={voiceAssetId}
          onChange={(e) => actions.updateNodeData(id, { voice_asset_id: e.target.value || null })}
        >
          <option value="">默认参考音色</option>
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
            className="inline-flex items-center gap-1 rounded bg-amber-500/20 px-2 py-0.5 text-[11px] text-amber-200 hover:bg-amber-500/35"
          >
            <Play className="h-3 w-3" /> 试听音色
          </button>
        )}
      </div>
      <Handle type="source" position={Position.Right} className="!bg-amber-400" />
    </div>
  );
}

function TakeCompareNodeView({ id, data }: NodeProps) {
  const actions = useCanvasActions();
  const [pickedTts, setPickedTts] = useState(actions.ttsPlugins[0]?.plugin_id ?? "mock-tts");
  const [busy, setBusy] = useState(false);

  const takes = Array.isArray(data["takes"]) ? (data["takes"] as LineTake[]) : [];
  const activeTakeId = data["active_take_id"] ? String(data["active_take_id"]) : takes[takes.length - 1]?.take_id;
  const trackTarget = String(data["track_target"] ?? "dialogue_main");
  const emotionTag = String(data["emotion_tag"] ?? "neutral");
  const textVal = String(data["text"] ?? "");

  const handleDrawCard = async () => {
    if (!textVal.trim()) return;
    setBusy(true);
    try {
      await actions.synthesizeNode(id, pickedTts);
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="w-76 rounded-xl border border-emerald-500/45 bg-studio-panel p-3 shadow-lg" style={{ width: 296 }}>
      <Handle type="target" position={Position.Left} className="!bg-emerald-400" />
      <div className="mb-1.5 flex items-center justify-between gap-1">
        <span className="inline-flex items-center gap-1 text-xs font-semibold text-emerald-300">
          <Volume2 className="h-3.5 w-3.5" />
          多 Take 盲听墙
        </span>
        <div className="nodrag flex items-center gap-1">
          <select
            className="rounded border border-studio-border bg-studio-bg px-1.5 py-0.5 text-[10px] text-slate-300"
            value={trackTarget}
            onChange={(e) => actions.updateNodeData(id, { track_target: e.target.value })}
          >
            <option value="dialogue_main">主对白</option>
            <option value="dialogue_overlap">抢话叠声</option>
          </select>
          <NodeDeleteButton nodeId={id} />
        </div>
      </div>

      <div className="nodrag mb-2 grid grid-cols-2 gap-1.5">
        <input
          className="rounded border border-studio-border bg-studio-bg px-1.5 py-0.5 text-[10px] text-slate-200"
          value={String(data["character_name"] ?? "旁白")}
          onChange={(e) => actions.updateNodeData(id, { character_name: e.target.value })}
          placeholder="角色名"
        />
        <select
          className="rounded border border-studio-border bg-studio-bg px-1.5 py-0.5 text-[10px] text-slate-300"
          value={emotionTag}
          onChange={(e) => actions.updateNodeData(id, { emotion_tag: e.target.value })}
        >
          {EMOTION_OPTIONS.map((em) => (
            <option key={em} value={em}>
              情绪：{em}
            </option>
          ))}
        </select>
      </div>

      <textarea
        rows={2}
        className="nodrag mb-2 w-full rounded border border-studio-border bg-studio-bg p-1.5 text-xs text-slate-200 outline-none focus:border-emerald-400"
        value={textVal}
        onChange={(e) => actions.updateNodeData(id, { text: e.target.value })}
        placeholder="输入台词内容..."
      />

      {takes.length === 0 ? (
        <div className="mb-2 rounded border border-amber-500/35 bg-amber-500/10 px-2 py-1 text-[10px] text-amber-200">
          待合成（点击下方抽卡，或编译时自动补全）
        </div>
      ) : (
        <div className="space-y-1.5">
          {takes.map((t, idx) => {
            const isActive = t.take_id === activeTakeId;
            const label = actions.blindMode
              ? `盲听方案 ${String.fromCharCode(65 + idx)}`
              : `Take ${idx + 1} · ${t.plugin_id}`;
            return (
              <div
                key={t.take_id}
                onClick={() => actions.updateNodeData(id, { active_take_id: t.take_id })}
                className={`nodrag flex cursor-pointer items-center justify-between rounded border px-2 py-1 text-[11px] ${
                  isActive
                    ? "border-emerald-400 bg-emerald-500/15 text-emerald-200"
                    : "border-studio-border bg-studio-bg/70 text-slate-300 hover:border-slate-500"
                }`}
              >
                <span className="truncate">{label}</span>
                <button
                  type="button"
                  onClick={(e) => {
                    e.stopPropagation();
                    void actions.auditionAsset(t.media_asset_id);
                  }}
                  className="ml-2 rounded bg-studio-surface p-1 text-studio-accent hover:bg-slate-700"
                  title="试听 Opus 预览"
                >
                  <Play className="h-3 w-3" />
                </button>
              </div>
            );
          })}
        </div>
      )}

      <div className="nodrag mt-2 flex items-center gap-1.5 border-t border-studio-border/60 pt-2">
        <select
          className="min-w-0 flex-1 rounded border border-studio-border bg-studio-bg px-1.5 py-1 text-[10px] text-slate-200"
          value={pickedTts}
          onChange={(e) => setPickedTts(e.target.value)}
        >
          {actions.ttsPlugins.map((p) => (
            <option key={p.plugin_id} value={p.plugin_id}>
              {p.plugin_id}
            </option>
          ))}
        </select>
        <button
          type="button"
          disabled={busy || !textVal.trim()}
          onClick={() => void handleDrawCard()}
          className="rounded bg-emerald-500/20 px-2 py-1 text-[10px] font-medium text-emerald-200 hover:bg-emerald-500/35 disabled:opacity-50"
        >
          {busy ? "合成中" : "+ 抽卡"}
        </button>
      </div>
      <Handle type="source" position={Position.Right} className="!bg-emerald-400" />
    </div>
  );
}

function AudioFxNodeView({ id, data }: NodeProps) {
  const actions = useCanvasActions();
  const preset = String(data["preset"] ?? "hall") as ScenePresetName;
  const params = (data["parameters"] as Record<string, unknown> | undefined) ?? {};
  const wetMix = typeof params["wet_dry_mix"] === "number" ? params["wet_dry_mix"] : SCENE_PRESET_SPECS[preset]?.wet ?? 0.45;
  const bypass = Boolean(data["bypass"] ?? false);

  return (
    <div className={`w-64 rounded-xl border bg-studio-panel p-3 shadow-lg ${bypass ? "border-slate-600 opacity-70" : "border-purple-500/45"}`}>
      <Handle type="target" position={Position.Left} className="!bg-purple-400" />
      <div className="mb-1.5 flex items-center justify-between text-xs font-semibold text-purple-300">
        <span className="inline-flex items-center gap-1.5">
          <Sparkles className="h-3.5 w-3.5" />
          音效 / IR 节点
        </span>
        <NodeDeleteButton nodeId={id} />
      </div>
      <div className="nodrag space-y-2">
        <select
          className="studio-input w-full py-1 text-xs"
          value={preset}
          onChange={(e) => {
            const nextPreset = e.target.value as ScenePresetName;
            actions.updateNodeData(id, {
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
        <label className="flex items-center gap-2 text-[10px] text-slate-300">
          <span>干湿比</span>
          <input
            type="range"
            min={0.05}
            max={1}
            step={0.05}
            value={wetMix}
            onChange={(e) =>
              actions.updateNodeData(id, {
                parameters: { ...params, wet_dry_mix: Number(e.target.value) },
              })
            }
            className="flex-1 accent-purple-400"
          />
          <span className="w-8 text-right font-mono">{Math.round(wetMix * 100)}%</span>
        </label>
        <label className="flex items-center gap-1.5 text-[10px] text-slate-400">
          <input
            type="checkbox"
            checked={bypass}
            onChange={(e) => actions.updateNodeData(id, { bypass: e.target.checked })}
          />
          绕过此节点 (Bypass)
        </label>
        <button
          type="button"
          onClick={() => void actions.auditionFxNode(id, preset)}
          className="inline-flex w-full items-center justify-center gap-1 rounded bg-purple-500/25 px-2 py-1 text-xs font-medium text-purple-200 hover:bg-purple-500/40"
        >
          <Play className="h-3 w-3" /> 连线 0ms 试听
        </button>
      </div>
      <div className="mt-1.5 text-[10px] text-purple-300/70">支持串联多级 FX 或接入配乐节点</div>
      <Handle type="source" position={Position.Right} className="!bg-purple-400" />
    </div>
  );
}

function MusicSfxNodeView({ id, data }: NodeProps) {
  const actions = useCanvasActions();
  const [genBusy, setGenBusy] = useState(false);
  const mediaAssetId = data["media_asset_id"] ? String(data["media_asset_id"]) : "";
  const trackType = String(data["track_type"] ?? "bgm") as TrackType;
  const autoDucking = Boolean(data["auto_ducking"] ?? true);
  const gainDb = typeof data["gain_db"] === "number" ? data["gain_db"] : 0;
  const startMs = typeof data["start_ms"] === "number" ? data["start_ms"] : 0;

  const isLinkedToTake = actions.edges.some((e) => {
    const peerId = e.source === id ? e.target : e.target === id ? e.source : null;
    if (!peerId) return false;
    return actions.nodes.some((n) => n.id === peerId && n.type === "take_compare_node");
  });

  const handleGenDemo = async () => {
    setGenBusy(true);
    try {
      await actions.generateAndBindDemoAsset(id, trackType);
    } finally {
      setGenBusy(false);
    }
  };

  return (
    <div className="w-72 rounded-xl border border-cyan-500/45 bg-studio-panel p-3 shadow-lg">
      <Handle type="target" position={Position.Left} className="!bg-cyan-400" />
      <div className="mb-1.5 flex items-center justify-between text-xs font-semibold text-cyan-300">
        <span className="inline-flex items-center gap-1.5">
          <Music className="h-3.5 w-3.5" />
          配乐 / 音效 / 底噪
        </span>
        <NodeDeleteButton nodeId={id} />
      </div>
      <div className="nodrag space-y-2 text-xs">
        <select
          className="studio-input w-full py-1 text-[11px]"
          value={trackType}
          onChange={(e) => actions.updateNodeData(id, { track_type: e.target.value })}
        >
          <option value="bgm">背景配乐 (BGM)</option>
          <option value="sfx_anchored">锚定音效 (SFX)</option>
          <option value="room_tone">环境底噪 (Room Tone)</option>
        </select>
        <div className="flex items-center gap-1.5">
          <select
            className="studio-input min-w-0 flex-1 py-1 text-[11px]"
            value={mediaAssetId}
            onChange={(e) => {
              const chosen = actions.mediaLibrary.find((m) => m.media_asset_id === e.target.value);
              actions.updateNodeData(id, {
                media_asset_id: e.target.value || null,
                media_name: chosen?.name ?? "未选择",
                duration_ms: chosen?.duration_ms ?? 5000,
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
          <button
            type="button"
            disabled={genBusy}
            onClick={() => void handleGenDemo()}
            className="shrink-0 rounded bg-cyan-500/20 px-2 py-1 text-[10px] font-medium text-cyan-200 hover:bg-cyan-500/35 disabled:opacity-50"
            title="本地生成 48kHz 示例音频并入库 RustFS"
          >
            {genBusy ? "入库中" : "+ 生成示例"}
          </button>
        </div>

        <label className="flex items-center gap-2 text-[10px] text-slate-300">
          <span>电平</span>
          <input
            type="range"
            min={-24}
            max={6}
            step={0.5}
            value={gainDb}
            onChange={(e) => actions.updateNodeData(id, { gain_db: Number(e.target.value) })}
            className="flex-1 accent-cyan-400"
          />
          <span className="w-11 text-right font-mono">{gainDb >= 0 ? "+" : ""}{gainDb.toFixed(1)}dB</span>
        </label>

        {isLinkedToTake && trackType === "sfx_anchored" ? (
          <div className="rounded bg-cyan-500/10 px-2 py-1 text-[10px] text-cyan-200">
            已连线对白：编译时自动锚定其起点
          </div>
        ) : (
          <label className="flex items-center gap-1.5 text-[10px] text-slate-400">
            <span>起点 (ms)</span>
            <input
              type="number"
              min={0}
              step={100}
              value={startMs}
              onChange={(e) => actions.updateNodeData(id, { start_ms: Math.max(0, Number(e.target.value) || 0) })}
              className="studio-input w-20 py-0.5 font-mono text-[10px]"
            />
          </label>
        )}

        {trackType === "bgm" && (
          <label className="flex items-center gap-1.5 text-[11px] text-slate-300">
            <input
              type="checkbox"
              checked={autoDucking}
              onChange={(e) => actions.updateNodeData(id, { auto_ducking: e.target.checked })}
            />
            启用 Lookahead 自动闪避
          </label>
        )}
        {mediaAssetId && (
          <button
            type="button"
            onClick={() => void actions.auditionAsset(mediaAssetId)}
            className="inline-flex items-center gap-1 rounded bg-cyan-500/20 px-2 py-0.5 text-[11px] text-cyan-200 hover:bg-cyan-500/35"
          >
            <Play className="h-3 w-3" /> 试听预览
          </button>
        )}
      </div>
      <Handle type="source" position={Position.Right} className="!bg-cyan-400" />
    </div>
  );
}

function ReviewStickyNodeView({ id, data }: NodeProps) {
  const actions = useCanvasActions();
  return (
    <div className="w-60 rounded-xl border border-yellow-500/50 bg-yellow-950/55 p-3 shadow-lg">
      <Handle type="target" position={Position.Left} className="!bg-yellow-400" />
      <div className="mb-1 flex items-center justify-between text-xs font-semibold text-yellow-300">
        <span className="inline-flex items-center gap-1.5">
          <StickyNote className="h-3.5 w-3.5" />
          导演便签
        </span>
        <NodeDeleteButton nodeId={id} />
      </div>
      <textarea
        rows={3}
        className="nodrag w-full rounded border border-yellow-500/30 bg-black/25 p-1.5 text-xs text-yellow-100 outline-none focus:border-yellow-400"
        value={String(data["note"] ?? "")}
        onChange={(e) => actions.updateNodeData(id, { note: e.target.value })}
      />
      <div className="mt-1 text-[10px] text-yellow-300/75">
        连线至盲听墙可锚定到时间轴标尺黄标
      </div>
    </div>
  );
}

const NODE_TYPES = {
  script_node: ScriptNodeView,
  character_voice_node: CharacterVoiceNodeView,
  take_compare_node: TakeCompareNodeView,
  audio_fx_node: AudioFxNodeView,
  music_sfx_node: MusicSfxNodeView,
  review_sticky_node: ReviewStickyNodeView,
};

function graphToFlow(graph: CanvasGraph): { nodes: Node[]; edges: Edge[] } {
  return {
    nodes: graph.nodes.map((n) => ({
      id: n.id,
      type: n.type,
      position: n.position,
      data: n.data,
    })),
    edges: graph.edges.map((e) => ({
      id: e.id,
      source: e.source,
      target: e.target,
      sourceHandle: e.source_handle ?? undefined,
      targetHandle: e.target_handle ?? undefined,
      label: e.label ?? undefined,
      animated: e.animated,
    })),
  };
}

function flowToGraph(episodeId: string, nodes: Node[], edges: Edge[]): CanvasGraph {
  return {
    episode_id: episodeId,
    viewport: { x: 0, y: 0, zoom: 1 },
    nodes: nodes.map((n) => ({
      id: n.id,
      type: (n.type ?? "review_sticky_node") as CanvasNodeType,
      position: { x: n.position.x, y: n.position.y },
      data: (n.data ?? {}) as Record<string, unknown>,
    })),
    edges: edges.map((e) => ({
      id: e.id,
      source: e.source,
      target: e.target,
      source_handle: e.sourceHandle ?? null,
      target_handle: e.targetHandle ?? null,
      label: typeof e.label === "string" ? e.label : null,
      animated: Boolean(e.animated),
    })),
  };
}

export function InfiniteCanvasWorkspace() {
  const router = useRouter();
  const searchParams = useSearchParams();
  const [projects, setProjects] = useState<Project[]>([]);
  const [projectId, setProjectId] = useState("");
  const [episodeId, setEpisodeId] = useState("");
  const [ttsPlugins, setTtsPlugins] = useState<PluginConfig[]>([]);
  const [mediaLibrary, setMediaLibrary] = useState<MediaAsset[]>([]);
  const [blindMode, setBlindMode] = useState(false);
  const [autoSynthMissing, setAutoSynthMissing] = useState(true);
  const [notice, setNotice] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const [nodes, setNodes, onNodesChange] = useNodesState<Node>([]);
  const [edges, setEdges, onEdgesChange] = useEdgesState<Edge>([]);

  const flash = (msg: string) => {
    setNotice(msg);
    window.setTimeout(() => setNotice(null), 3500);
  };

  useEffect(() => {
    Promise.all([api.listProjects(), api.listPlugins("tts"), api.listMedia()])
      .then(([projList, ttsList, mediaList]) => {
        setProjects(projList);
        setTtsPlugins(ttsList.filter((p) => p.enabled));
        setMediaLibrary(mediaList.filter((m) => m.kind !== "video"));
        const qpProj = searchParams.get("projectId");
        const qpEp = searchParams.get("episodeId");
        const chosenProj = projList.find((p) => p.project_id === qpProj) ?? projList[0] ?? null;
        if (chosenProj) {
          setProjectId(chosenProj.project_id);
          const chosenEp =
            chosenProj.episodes.find((e) => e.episode_id === qpEp) ?? chosenProj.episodes[0] ?? null;
          if (chosenEp) setEpisodeId(chosenEp.episode_id);
        }
      })
      .catch((err) => setError(err instanceof Error ? err.message : "初始化画布失败"));
  }, [searchParams]);

  useEffect(() => {
    if (!episodeId) return;
    api
      .getCanvas(episodeId)
      .then((g) => {
        const flow = graphToFlow(g);
        setNodes(flow.nodes);
        setEdges(flow.edges);
      })
      .catch((err) => setError(err instanceof Error ? err.message : "加载画布失败"));
  }, [episodeId, setNodes, setEdges]);

  const onConnect = useCallback(
    (conn: Connection) => {
      const srcNode = nodes.find((n) => n.id === conn.source);
      const dstNode = nodes.find((n) => n.id === conn.target);
      let label: string | undefined;
      if (dstNode?.type === "audio_fx_node") label = "FX";
      else if (srcNode?.type === "character_voice_node") label = "音色";
      else if (dstNode?.type === "music_sfx_node") label = "锚定";
      else if (dstNode?.type === "review_sticky_node") label = "备注";
      setEdges((eds) => addEdge({ ...conn, label, animated: true }, eds));
    },
    [setEdges, nodes],
  );

  const updateNodeData = useCallback(
    (nodeId: string, patch: Record<string, unknown>) => {
      setNodes((prev) =>
        prev.map((n) => (n.id === nodeId ? { ...n, data: { ...n.data, ...patch } } : n)),
      );
    },
    [setNodes],
  );

  const deleteNode = useCallback(
    (nodeId: string) => {
      setNodes((prev) => prev.filter((n) => n.id !== nodeId));
      setEdges((prev) => prev.filter((e) => e.source !== nodeId && e.target !== nodeId));
    },
    [setNodes, setEdges],
  );

  const synthesizeNode = useCallback(
    async (nodeId: string, ttsPluginId: string) => {
      if (!episodeId) return;
      const node = nodes.find((n) => n.id === nodeId);
      if (!node) return;
      try {
        const voiceEdge = edges.find((e) => {
          const peerId = e.source === nodeId ? e.target : e.target === nodeId ? e.source : null;
          return peerId && nodes.some((n) => n.id === peerId && n.type === "character_voice_node");
        });
        const voiceNode = voiceEdge
          ? nodes.find((n) => n.id === (voiceEdge.source === nodeId ? voiceEdge.target : voiceEdge.source))
          : null;
        const res = await api.synthesizeCanvasNode(episodeId, {
          node_id: nodeId,
          line_id: node.data["line_id"] ? String(node.data["line_id"]) : null,
          character_name: String(node.data["character_name"] ?? "旁白"),
          text: String(node.data["text"] ?? ""),
          emotion_tag: String(node.data["emotion_tag"] ?? "neutral"),
          tts_plugin_id: ttsPluginId,
          voice_asset_id: voiceNode?.data["voice_asset_id"]
            ? String(voiceNode.data["voice_asset_id"])
            : null,
          run_asr_qa: true,
        });
        updateNodeData(nodeId, {
          line_id: res.line_id,
          takes: res.takes,
          active_take_id: res.active_take_id,
        });
        setMediaLibrary((prev) =>
          prev.some((m) => m.media_asset_id === res.media_asset.media_asset_id)
            ? prev
            : [res.media_asset, ...prev],
        );
        flash(`已通过 ${res.plugin_id} 合成并追加 Take`);
      } catch (err) {
        setError(err instanceof Error ? err.message : "节点抽卡合成失败");
      }
    },
    [episodeId, nodes, edges, updateNodeData],
  );

  const generateAndBindDemoAsset = useCallback(
    async (nodeId: string, trackType: TrackType) => {
      try {
        const demo = generateDemoWav(trackType);
        const asset = await api.ingestMediaBase64({
          name: demo.name,
          kind: demo.kind,
          project_id: projectId || null,
          audio_b64: demo.audio_b64,
        });
        setMediaLibrary((prev) => [asset, ...prev]);
        updateNodeData(nodeId, {
          media_asset_id: asset.media_asset_id,
          media_name: asset.name,
          duration_ms: asset.duration_ms || demo.duration_ms,
        });
        flash(`已生成示例音频并入库 RustFS：${asset.name}`);
      } catch (err) {
        setError(err instanceof Error ? err.message : "生成示例音频失败");
      }
    },
    [projectId, updateNodeData],
  );

  const auditionAsset = useCallback(async (assetId: string) => {
    try {
      await webAudioEngine.auditionSingleAssetWithPreset(assetId, null);
    } catch (err) {
      setError(err instanceof Error ? err.message : "试听失败");
    }
  }, []);

  // Traverse upstream edges to support multi-hop FX chains (take -> fx1 -> fx2 or music -> fx1)
  const auditionFxNode = useCallback(
    async (fxNodeId: string, preset: ScenePresetName) => {
      const visited = new Set<string>([fxNodeId]);
      const queue: string[] = [fxNodeId];
      let assetId: string | undefined;

      while (queue.length > 0 && !assetId) {
        const cur = queue.shift()!;
        for (const e of edges) {
          const peerId = e.target === cur ? e.source : e.source === cur ? e.target : null;
          if (!peerId || visited.has(peerId)) continue;
          visited.add(peerId);
          const peer = nodes.find((n) => n.id === peerId);
          if (!peer) continue;
          if (peer.type === "take_compare_node") {
            const takes = Array.isArray(peer.data["takes"]) ? (peer.data["takes"] as LineTake[]) : [];
            const activeId = peer.data["active_take_id"] ? String(peer.data["active_take_id"]) : undefined;
            const chosen = takes.find((t) => t.take_id === activeId) ?? takes[takes.length - 1];
            if (chosen?.media_asset_id) {
              assetId = chosen.media_asset_id;
              break;
            }
          } else if (peer.type === "music_sfx_node" && peer.data["media_asset_id"]) {
            assetId = String(peer.data["media_asset_id"]);
            break;
          } else if (peer.type === "audio_fx_node") {
            queue.push(peerId);
          }
        }
      }

      if (!assetId) assetId = mediaLibrary[0]?.media_asset_id;
      if (!assetId) {
        setError("请先将「多 Take 盲听墙」或「BGM/SFX」连接到此音效节点");
        return;
      }
      try {
        await webAudioEngine.auditionSingleAssetWithPreset(assetId, preset);
        flash(`正在通过 Web Audio Convolver 实时试听「${SCENE_PRESET_SPECS[preset].label}」`);
      } catch (err) {
        setError(err instanceof Error ? err.message : "实时试听失败");
      }
    },
    [edges, nodes, mediaLibrary],
  );

  const actions = useMemo<CanvasActions>(
    () => ({
      blindMode,
      ttsPlugins,
      mediaLibrary,
      episodeId,
      edges,
      nodes,
      updateNodeData,
      deleteNode,
      synthesizeNode,
      auditionFxNode,
      auditionAsset,
      generateAndBindDemoAsset,
    }),
    [
      blindMode,
      ttsPlugins,
      mediaLibrary,
      episodeId,
      edges,
      nodes,
      updateNodeData,
      deleteNode,
      synthesizeNode,
      auditionFxNode,
      auditionAsset,
      generateAndBindDemoAsset,
    ],
  );

  const autoLayoutNodes = () => {
    const colX: Record<string, number> = {
      script_node: 40,
      character_voice_node: 40,
      take_compare_node: 360,
      audio_fx_node: 740,
      music_sfx_node: 740,
      review_sticky_node: 1080,
    };
    const rowY: Record<string, number> = {
      col0: 40,
      col1: 40,
      col2: 40,
      col3: 40,
    };
    setNodes((prev) =>
      prev.map((n) => {
        const type = n.type ?? "review_sticky_node";
        const bucket =
          type === "script_node" || type === "character_voice_node"
            ? "col0"
            : type === "take_compare_node"
              ? "col1"
              : type === "audio_fx_node" || type === "music_sfx_node"
                ? "col2"
                : "col3";
        const y = rowY[bucket]!;
        const step = type === "take_compare_node" ? 290 : type === "music_sfx_node" ? 270 : 210;
        rowY[bucket] = y + step;
        return { ...n, position: { x: colX[type] ?? 1080, y } };
      }),
    );
    flash("已自动整理画布节点布局");
  };

  const handleSeedFromScript = async () => {
    if (!episodeId) return;
    setBusy(true);
    setError(null);
    try {
      const g = await api.seedCanvasFromScript(episodeId);
      const flow = graphToFlow(g);
      setNodes(flow.nodes);
      setEdges(flow.edges);
      flash("已从剧本生成 6 类导演画布节点");
    } catch (err) {
      setError(err instanceof Error ? err.message : "生成画布失败");
    } finally {
      setBusy(false);
    }
  };

  const handleSave = async () => {
    if (!episodeId) return;
    setBusy(true);
    setError(null);
    try {
      await api.saveCanvas(episodeId, flowToGraph(episodeId, nodes, edges));
      flash("画布已保存");
    } catch (err) {
      setError(err instanceof Error ? err.message : "保存失败");
    } finally {
      setBusy(false);
    }
  };

  const handleCompile = async () => {
    if (!episodeId) return;
    setBusy(true);
    setError(null);
    try {
      await api.saveCanvas(episodeId, flowToGraph(episodeId, nodes, edges));
      await api.compileCanvasToTimeline(episodeId, {
        auto_synthesize_missing: autoSynthMissing,
        sync_review_notes: true,
      });
      router.push(
        `/timeline?projectId=${encodeURIComponent(projectId)}&episodeId=${encodeURIComponent(episodeId)}&compiled=1`,
      );
    } catch (err) {
      setError(err instanceof Error ? err.message : "编译推送入轨失败");
      setBusy(false);
    }
  };

  const addCustomNode = (type: CanvasNodeType) => {
    const id = `node-${type}-${Date.now().toString(36)}`;
    const defaults: Record<CanvasNodeType, Record<string, unknown>> = {
      script_node: { title: "新剧本片段", scene_count: 1, line_count: 0 },
      character_voice_node: { name: "新角色", preferred_tts_plugin_id: ttsPlugins[0]?.plugin_id ?? "mock-tts" },
      take_compare_node: { character_name: "旁白", text: "在此输入台词，编译时可自动合成", emotion_tag: "neutral", takes: [], track_target: "dialogue_main" },
      audio_fx_node: { label: "电话预设", preset: "phone", tier: "web_ir_preset", plugin_id: "builtin-ir", parameters: { wet_dry_mix: 0.55 }, bypass: false },
      music_sfx_node: { label: "新配乐/音效", track_type: "sfx_anchored", media_asset_id: null, auto_ducking: false, gain_db: 0, start_ms: 0 },
      review_sticky_node: { note: "审片/导演备注..." },
    };
    setNodes((prev) => [
      ...prev,
      {
        id,
        type,
        position: { x: 180 + (prev.length % 5) * 32, y: 110 + (prev.length % 4) * 55 },
        data: defaults[type],
      },
    ]);
  };

  // Live readiness summary for complete canvas -> multitrack import
  const summary = useMemo(() => {
    const takes = nodes.filter((n) => n.type === "take_compare_node");
    const missingSynth = takes.filter((n) => {
      const list = Array.isArray(n.data["takes"]) ? (n.data["takes"] as LineTake[]) : [];
      return list.length === 0;
    }).length;
    const musicTotal = nodes.filter((n) => n.type === "music_sfx_node");
    const musicBound = musicTotal.filter((n) => Boolean(n.data["media_asset_id"])).length;
    const fxCount = nodes.filter((n) => n.type === "audio_fx_node").length;
    const notesCount = nodes.filter(
      (n) => n.type === "review_sticky_node" && String(n.data["note"] ?? "").trim().length > 0,
    ).length;
    return { takes: takes.length, missingSynth, musicTotal: musicTotal.length, musicBound, fxCount, notesCount };
  }, [nodes]);

  const currentProject = projects.find((p) => p.project_id === projectId) ?? null;

  return (
    <div className="flex h-[calc(100vh-7.5rem)] flex-col gap-3">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h1 className="text-xl font-semibold text-white">无限画布 · 导演板</h1>
          <p className="text-xs text-slate-400">
            6 类专用节点 · 多级 FX 链 · 锚定音效 · 导演便签同步标尺 · 一键完整编译推送入轨
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <select
            className="studio-input py-1.5 text-xs"
            value={projectId}
            onChange={(e) => {
              const p = projects.find((item) => item.project_id === e.target.value);
              setProjectId(e.target.value);
              setEpisodeId(p?.episodes[0]?.episode_id ?? "");
            }}
          >
            {projects.map((p) => (
              <option key={p.project_id} value={p.project_id}>
                {p.title}
              </option>
            ))}
          </select>
          <select
            className="studio-input py-1.5 text-xs"
            value={episodeId}
            onChange={(e) => setEpisodeId(e.target.value)}
          >
            {(currentProject?.episodes ?? []).map((ep) => (
              <option key={ep.episode_id} value={ep.episode_id}>
                EP{ep.episode_number} · {ep.title}
              </option>
            ))}
          </select>
          <button
            type="button"
            onClick={() => setBlindMode((v) => !v)}
            className={`studio-btn-secondary py-1.5 text-xs ${blindMode ? "border-emerald-400 text-emerald-300" : ""}`}
          >
            {blindMode ? <EyeOff className="h-3.5 w-3.5" /> : <Eye className="h-3.5 w-3.5" />}
            {blindMode ? "盲听中" : "盲听模式"}
          </button>
          <button
            type="button"
            onClick={autoLayoutNodes}
            className="studio-btn-secondary py-1.5 text-xs"
          >
            <LayoutGrid className="h-3.5 w-3.5" />
            整理布局
          </button>
          <button
            type="button"
            disabled={busy || !episodeId}
            onClick={() => void handleSeedFromScript()}
            className="studio-btn-secondary py-1.5 text-xs"
          >
            <Wand2 className="h-3.5 w-3.5 text-studio-amber" />
            从剧本生成
          </button>
          <button
            type="button"
            disabled={busy || !episodeId}
            onClick={() => void handleSave()}
            className="studio-btn-secondary py-1.5 text-xs"
          >
            <Save className="h-3.5 w-3.5" />
            保存
          </button>
          <button
            type="button"
            disabled={busy || !episodeId}
            onClick={() => void handleCompile()}
            className="studio-btn-primary py-1.5 text-xs"
          >
            <span>{busy ? "编译导入中..." : "一键编译 · 推送入轨"}</span>
            <ArrowRight className="h-3.5 w-3.5" />
          </button>
        </div>
      </div>

      {/* Add-node strip + live compile readiness summary */}
      <div className="flex flex-wrap items-center gap-1.5 text-[11px]">
        <span className="mr-1 text-slate-400">添加节点：</span>
        {(
          [
            ["script_node", "剧本"],
            ["character_voice_node", "角色音色"],
            ["take_compare_node", "盲听墙"],
            ["audio_fx_node", "音效/IR"],
            ["music_sfx_node", "BGM/SFX"],
            ["review_sticky_node", "便签"],
          ] as const
        ).map(([type, label]) => (
          <button
            key={type}
            type="button"
            onClick={() => addCustomNode(type)}
            className="inline-flex items-center gap-1 rounded border border-studio-border bg-studio-panel px-2 py-1 text-slate-300 hover:border-studio-accent hover:text-white"
          >
            <Plus className="h-3 w-3" />
            {label}
          </button>
        ))}

        <div className="ml-auto flex flex-wrap items-center gap-3">
          <span className="rounded border border-studio-border bg-studio-panel/80 px-2.5 py-1 text-[11px] text-slate-300">
            待入轨：对白 <strong className="text-emerald-300">{summary.takes}</strong>
            {summary.missingSynth > 0 && (
              <span className="text-amber-300">（{summary.missingSynth} 句待自动合成）</span>
            )}
            {" · "}配乐/音效 <strong className="text-cyan-300">{summary.musicBound}/{summary.musicTotal}</strong>
            {" · "}FX <strong className="text-purple-300">{summary.fxCount}</strong>
            {" · "}便签 <strong className="text-yellow-300">{summary.notesCount}</strong>
          </span>
          <label className="inline-flex cursor-pointer items-center gap-1 text-[11px] text-slate-300">
            <input
              type="checkbox"
              checked={autoSynthMissing}
              onChange={(e) => setAutoSynthMissing(e.target.checked)}
            />
            自动合成空白节点
          </label>
        </div>
      </div>

      {(notice || error) && (
        <div
          className={`rounded-lg border px-3 py-1 text-xs ${
            error
              ? "border-rose-500/40 bg-rose-500/10 text-rose-200"
              : "border-emerald-500/40 bg-emerald-500/10 text-emerald-300"
          }`}
        >
          {error ?? notice}
        </div>
      )}

      <div className="min-h-0 flex-1 overflow-hidden rounded-xl border border-studio-border bg-[#0b1019]">
        <CanvasCtx.Provider value={actions}>
          <ReactFlow
            nodes={nodes}
            edges={edges}
            nodeTypes={NODE_TYPES}
            onNodesChange={onNodesChange}
            onEdgesChange={onEdgesChange}
            onConnect={onConnect}
            deleteKeyCode={["Delete", "Backspace"]}
            fitView
          >
            <Background color="#1e293b" gap={20} />
            <Controls />
            <MiniMap
              nodeColor={(n) => {
                if (n.type === "take_compare_node") return "#10b981";
                if (n.type === "audio_fx_node") return "#a855f7";
                if (n.type === "music_sfx_node") return "#06b6d4";
                if (n.type === "character_voice_node") return "#f59e0b";
                if (n.type === "review_sticky_node") return "#eab308";
                return "#38bdf8";
              }}
              maskColor="rgba(9, 13, 20, 0.72)"
            />
          </ReactFlow>
        </CanvasCtx.Provider>
      </div>
    </div>
  );
}
