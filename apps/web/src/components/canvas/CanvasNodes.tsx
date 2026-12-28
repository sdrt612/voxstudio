"use client";

import { Handle, Position, useViewportStore, type Edge, type Node, type NodeProps } from "@xyflow/react";
import type {
  AssetKind,
  LineTake,
  MediaAsset,
  PluginConfig,
  TrackType,
} from "@voxstudio/contracts";
import {
  ArrowRight,
  ChevronDown,
  ChevronRight,
  FileText,
  Layers,
  Lock,
  Music,
  Play,
  RotateCcw,
  Sparkles,
  StickyNote,
  Unlock,
  Users,
  Volume2,
  X,
} from "lucide-react";
import { createContext, memo, useContext } from "react";

import { SCENE_PRESET_SPECS, type ScenePresetName } from "@/lib/audio-engine/WebAudioEngine";
import { stripPromptDirective } from "@/lib/audio-engine/clipEditorUtils";

import {
  DEFAULT_CHARACTER_COLOR,
  getEffectiveNodeStatus,
  type CharacterRegistry,
  type EffectiveNodeStatus,
  type NodeViewMeta,
  type OverviewCardData,
} from "./canvasProjection";

function encodeBytesBase64(bytes: Uint8Array): string {
  const chunkSize = 0x8000;
  let binary = "";
  for (let i = 0; i < bytes.length; i += chunkSize) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunkSize));
  }
  return btoa(binary);
}

export function generateDemoWav(trackType: TrackType): {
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

export interface NodeMeta {
  locked: boolean;
  generatedBy: "ai_agent" | "human";
}

export interface CanvasActions {
  blindMode: boolean;
  ttsPlugins: PluginConfig[];
  mediaLibrary: MediaAsset[];
  episodeId: string;
  edges: Edge[];
  nodes: Node[];
  nodeMeta: Record<string, NodeMeta>;
  nodeStatuses: Record<string, string>;
  highlightedNodeId: string | null;
  activeCharacterFilter: string | null;
  inspectorNodeId: string | null;
  charRegistry: CharacterRegistry;
  jimengVoices: Array<{ voiceId: string; voiceName: string; previewAvailable?: boolean; tags?: Record<string, string> }>;
  enterScene: (groupId: string) => void;
  selectNodeForInspector: (nodeId: string) => void;
  updateNodeData: (nodeId: string, patch: Record<string, unknown>) => void;
  deleteNode: (nodeId: string) => void;
  toggleLock: (nodeId: string) => void;
  toggleSceneCollapse: (groupId: string) => void;
  auditionSelection: (targetIds: string[]) => Promise<void>;
  synthesizeNode: (
    nodeId: string,
    ttsPluginId: string,
    opts?: { scenario?: string; model?: string; voiceId?: string; params?: Record<string, unknown> },
  ) => Promise<void>;
  syncNodeToTimeline: (nodeId: string) => Promise<void>;
  auditionFxNode: (nodeId: string, preset: ScenePresetName) => Promise<void>;
  auditionAsset: (assetId: string) => Promise<void>;
  generateAndBindDemoAsset: (nodeId: string, trackType: TrackType) => Promise<void>;
  generateMusicForNode: (nodeId: string, prompt: string, durationS: number) => Promise<void>;
}

export const CanvasCtx = createContext<CanvasActions | null>(null);

function useCanvasActions(): CanvasActions {
  const ctx = useContext(CanvasCtx);
  if (!ctx) throw new Error("CanvasCtx missing");
  return ctx;
}

type ZoomLod = "bird" | "compact" | "detail";

function useZoomLod(): ZoomLod {
  const zoom = useViewportStore((s) => s.transform[2]);
  if (zoom < 0.45) return "bird";
  if (zoom <= 0.85) return "compact";
  return "detail";
}

function StatusLed({ status }: { status: EffectiveNodeStatus }) {
  const cls =
    status === "ready"
      ? "bg-emerald-400 shadow-[0_0_6px_rgba(52,211,153,0.75)]"
      : status === "generating"
        ? "bg-sky-400 animate-pulse shadow-[0_0_8px_rgba(56,189,248,0.9)]"
        : status === "error"
          ? "bg-rose-500 shadow-[0_0_6px_rgba(244,63,94,0.85)]"
          : "bg-zinc-500";
  const title =
    status === "ready" ? "已就绪" : status === "generating" ? "生成中" : status === "error" ? "失败（可重试）" : "待生成";
  return <span className={`inline-block h-2 w-2 shrink-0 rounded-full ${cls}`} title={title} />;
}

function readViewMeta(data: Record<string, unknown>): NodeViewMeta {
  const vm = data["_view"] as NodeViewMeta | undefined;
  if (vm) return vm;
  return {
    characterColor: DEFAULT_CHARACTER_COLOR,
    characterName: String(data["character_name"] ?? ""),
    mountedSceneFx: [],
    anchoredSfxCount: 0,
    anchoredStickies: [],
    dimmed: false,
    isInspectorSelected: false,
    isFxHighlighted: false,
  };
}

/**
 * L1 Scene Director Card (Overview level — replaces 160+ flat nodes with 6–10 rich scene cards).
 */
function SceneDirectorCardNodeView({ data }: NodeProps) {
  const actions = useCanvasActions();
  const card = data as OverviewCardData;
  const s = card.summary;
  const isDimmed = Boolean(card.dimmed);
  const isHi = Boolean(card.highlighted);
  const isCyanWave = isHi || s.pct === 100;
  const durLabel =
    s.totalDurationMs > 0
      ? `${String(Math.floor(s.totalDurationMs / 60000)).padStart(2, "0")}:${String(
          Math.floor((s.totalDurationMs % 60000) / 1000),
        ).padStart(2, "0")}`
      : "待配音";
  const missingCount = Math.max(0, s.totalMat - s.readyCount);

  return (
    <div
      onDoubleClick={(e) => {
        e.stopPropagation();
        actions.enterScene(s.groupId);
      }}
      className={`group relative w-[356px] cursor-pointer rounded-xl border bg-[#101724] p-4 transition-all ${
        isDimmed
          ? "opacity-35 border-[#1a2434] shadow-[0_8px_24px_rgba(0,0,0,0.4)]"
          : isHi
            ? "border-cyan-400 shadow-[0_0_28px_rgba(34,211,238,0.28)]"
            : "border-[#1f2a3d] shadow-[0_12px_36px_rgba(0,0,0,0.5)] hover:border-cyan-400/50"
      }`}
    >
      {/* 4 cyan selection corner anchor dots matching flagship mockup */}
      {isHi && !isDimmed && (
        <>
          <span className="pointer-events-none absolute -left-[3.5px] -top-[3.5px] h-[7px] w-[7px] rounded-[1px] bg-cyan-400 shadow-[0_0_8px_rgba(34,211,238,0.9)]" />
          <span className="pointer-events-none absolute -right-[3.5px] -top-[3.5px] h-[7px] w-[7px] rounded-[1px] bg-cyan-400 shadow-[0_0_8px_rgba(34,211,238,0.9)]" />
          <span className="pointer-events-none absolute -bottom-[3.5px] -left-[3.5px] h-[7px] w-[7px] rounded-[1px] bg-cyan-400 shadow-[0_0_8px_rgba(34,211,238,0.9)]" />
          <span className="pointer-events-none absolute -bottom-[3.5px] -right-[3.5px] h-[7px] w-[7px] rounded-[1px] bg-cyan-400 shadow-[0_0_8px_rgba(34,211,238,0.9)]" />
        </>
      )}

      <Handle
        id="prev"
        type="target"
        position={Position.Left}
        className="!h-2.5 !w-2.5 !rounded-full !border-2 !border-[#101724] !bg-cyan-400/80"
      />

      {/* Header Row: Title + Duration + Lock + Play + Drill-in */}
      <div className="flex items-center justify-between gap-2">
        <div className="flex min-w-0 items-center gap-1.5">
          <span className="truncate text-[14px] font-semibold text-white">
            S{s.index} · {s.title}
          </span>
          <span className="shrink-0 font-mono text-[11px] text-slate-400">• {durLabel}</span>
          <StatusLed status={s.status} />
        </div>
        <div className="flex shrink-0 items-center gap-1">
          <button
            type="button"
            onClick={(e) => {
              e.stopPropagation();
              actions.toggleLock(s.groupId);
            }}
            className={`nodrag flex h-6 w-6 items-center justify-center rounded-md border transition ${
              s.locked
                ? "border-amber-400/50 bg-amber-500/15 text-amber-300"
                : "border-transparent text-slate-500 hover:border-[#243248] hover:bg-[#172133] hover:text-slate-200"
            }`}
            title={s.locked ? "已锁定（点击解锁）" : "锁定本场防误改"}
          >
            {s.locked ? <Lock className="h-3 w-3" /> : <Unlock className="h-3 w-3" />}
          </button>
          <button
            type="button"
            onClick={(e) => {
              e.stopPropagation();
              void actions.auditionSelection([s.groupId]);
            }}
            className="nodrag flex h-6 w-6 items-center justify-center rounded-md bg-emerald-500/15 text-emerald-300 transition hover:bg-emerald-500/30"
            title="实时串听本场"
          >
            <Play className="h-3 w-3 fill-current" />
          </button>
          <button
            type="button"
            onClick={(e) => {
              e.stopPropagation();
              actions.enterScene(s.groupId);
            }}
            className="nodrag inline-flex h-6 shrink-0 items-center gap-0.5 rounded-md border border-[#243248] bg-[#162032] px-2 text-[10px] font-medium text-cyan-300 transition hover:border-cyan-400 hover:bg-cyan-500/15 hover:text-white"
          >
            精调
            <ArrowRight className="h-2.5 w-2.5" />
          </button>
        </div>
      </div>

      {/* Subtitle + status pills */}
      <div className="mt-1 flex flex-wrap items-center gap-1.5 text-[10px] text-slate-400">
        <span>
          第 {s.index} 场 · {s.dialogueCount} 句对白{s.isOmniScene ? " · 整场直出" : ""}
        </span>
        {s.pct === 100 && s.totalMat > 0 ? (
          <span className="rounded bg-emerald-500/15 px-1.5 py-0.5 text-[9px] font-medium text-emerald-300">
            已就绪
          </span>
        ) : missingCount > 0 ? (
          <span className="rounded bg-cyan-500/12 px-1.5 py-0.5 text-[9px] font-medium text-cyan-300">
            待配 {missingCount} 处
          </span>
        ) : null}
        {s.qaIssueCount > 0 && (
          <span className="rounded bg-rose-500/20 px-1.5 py-0.5 text-[9px] text-rose-300">
            质检 {s.qaIssueCount}
          </span>
        )}
        {s.openAnnotationCount > 0 && (
          <span className="rounded bg-amber-500/20 px-1.5 py-0.5 text-[9px] text-amber-300">
            批注 {s.openAnnotationCount}
          </span>
        )}
      </div>

      {/* Mini Symmetric Acoustic Waveform Strip */}
      <div
        className={`relative mt-2.5 flex h-12 items-center justify-between gap-[2px] overflow-hidden rounded-lg border px-2.5 ${
          isCyanWave
            ? "border-cyan-400/35 bg-[#091320]"
            : "border-[#1c2638] bg-[#0a101b]"
        }`}
      >
        <span
          className={`pointer-events-none absolute inset-x-0 top-1/2 h-px ${
            isCyanWave ? "bg-cyan-400/20" : "bg-slate-600/20"
          }`}
        />
        {isHi && !isDimmed && (
          <span className="pointer-events-none absolute bottom-1 top-1 left-[28%] w-[1.5px] bg-cyan-300 shadow-[0_0_8px_rgba(34,211,238,0.95)]" />
        )}
        {s.waveBars.map((amp, idx) => (
          <span
            key={idx}
            style={{ height: `${Math.max(14, Math.round(amp * 82))}%` }}
            className={`w-[2.5px] shrink-0 rounded-full ${
              isCyanWave ? "bg-cyan-400/90" : "bg-slate-600/75"
            }`}
          />
        ))}
      </div>

      {/* Wireless Character Pills Row */}
      <div className="mt-2.5 flex flex-wrap items-center gap-1.5">
        {s.characters.length === 0 ? (
          <span className="text-[10px] text-slate-500">暂无出场角色</span>
        ) : (
          s.characters.slice(0, 5).map((ch) => (
            <span
              key={ch.name}
              className="inline-flex items-center gap-1 rounded-full border px-2 py-0.5 text-[10px] font-medium"
              style={{
                borderColor: ch.color.border,
                backgroundColor: ch.color.bg,
                color: ch.color.text,
              }}
            >
              <span
                className="h-1.5 w-1.5 rounded-full"
                style={{ backgroundColor: ch.color.hex }}
              />
              {ch.name}
            </span>
          ))
        )}
        {s.atmosphereSummary.fxLabels.slice(0, 1).map((fx, i) => (
          <span
            key={`fx-${i}`}
            className="inline-flex items-center gap-0.5 rounded-full bg-purple-500/15 px-2 py-0.5 text-[10px] text-purple-300"
          >
            <Sparkles className="h-2.5 w-2.5" />
            {fx}
          </span>
        ))}
        {s.atmosphereSummary.bgmLabel && (
          <span className="inline-flex items-center gap-0.5 rounded-full bg-emerald-500/15 px-2 py-0.5 text-[10px] text-emerald-300">
            <Music className="h-2.5 w-2.5" />
            {s.atmosphereSummary.bgmLabel.replace(/^配乐[:：]\s*/, "")}
          </span>
        )}
        {s.stickyCount > 0 && (
          <span className="inline-flex items-center gap-0.5 rounded-full bg-yellow-500/15 px-1.5 py-0.5 text-[10px] text-yellow-300">
            <StickyNote className="h-2.5 w-2.5" />
            {s.stickyCount}
          </span>
        )}
      </div>

      {/* Story Excerpt: SFX cue + up to 2 dialogue lines */}
      {(s.sfxSummary || s.previewLines.length > 0) && (
        <div className="mt-2.5 space-y-1 border-t border-[#1b2435] pt-2 text-[11px] leading-relaxed text-slate-300">
          {s.sfxSummary && (
            <div className="truncate text-slate-400">
              <span className="font-medium text-amber-300/90">音效：</span>
              {s.sfxSummary}
            </div>
          )}
          {s.previewLines.slice(0, 2).map((ln, idx) => (
            <div key={idx} className="truncate">
              <span className="font-medium text-cyan-200">{ln.speaker}：</span>
              <span className="text-slate-300">“{ln.text}”</span>
            </div>
          ))}
        </div>
      )}

      <Handle
        id="next"
        type="source"
        position={Position.Right}
        className="!h-2.5 !w-2.5 !rounded-full !border-2 !border-[#101724] !bg-cyan-400/80"
      />
    </div>
  );
}

/**
 * Legacy SceneGroup container (kept registered for compatibility).
 */
function SceneGroupNodeView({ id, data }: NodeProps) {
  const actions = useCanvasActions();
  const collapsed = Boolean(data["collapsed"]);
  const width = typeof data["width"] === "number" ? data["width"] : 1080;
  const height = typeof data["height"] === "number" ? data["height"] : 520;
  const children = actions.nodes.filter((n) => n.parentId === id);
  const materializable = children.filter((n) => n.type === "take_compare_node" || n.type === "music_sfx_node");
  const readyCount = materializable.filter(
    (n) =>
      getEffectiveNodeStatus(
        n.id,
        (n.data ?? {}) as Record<string, unknown>,
        actions.nodeStatuses,
        n.type === "take_compare_node" ? "take" : "music",
      ) === "ready",
  ).length;
  const pct = materializable.length > 0 ? Math.round((readyCount / materializable.length) * 100) : 100;
  const groupStatus: EffectiveNodeStatus = pct === 100 ? "ready" : readyCount > 0 ? "generating" : "pending";

  if (collapsed) {
    return (
      <div className="w-72 rounded-xl border border-sky-400/50 bg-[#14161b]/95 p-3 shadow-xl">
        <div className="flex items-center justify-between gap-2">
          <button
            type="button"
            onClick={() => actions.toggleSceneCollapse(id)}
            className="nodrag inline-flex min-w-0 items-center gap-1.5 text-left text-xs font-semibold text-sky-200 hover:text-white"
          >
            <ChevronRight className="h-4 w-4 shrink-0" />
            <span className="truncate">{String(data["title"] ?? "场次分组")}</span>
          </button>
          <StatusLed status={groupStatus} />
        </div>
      </div>
    );
  }

  return (
    <div style={{ width, height }} className="pointer-events-none rounded-2xl border border-dashed border-sky-500/30 bg-sky-950/10">
      <div className="pointer-events-auto flex items-center justify-between gap-3 rounded-t-2xl border-b border-sky-500/20 bg-[#16181e]/90 px-4 py-2">
        <button
          type="button"
          onClick={() => actions.enterScene(id)}
          className="nodrag inline-flex items-center gap-1.5 text-xs font-semibold text-sky-200 hover:text-white"
        >
          <ChevronDown className="h-4 w-4" />
          <Layers className="h-3.5 w-3.5 text-sky-400" />
          <span>{String(data["title"] ?? "场次分组")}</span>
        </button>
        <StatusLed status={groupStatus} />
      </div>
    </div>
  );
}

/**
 * Slim Script node (compact chip).
 */
function ScriptNodeView({ id, data }: NodeProps) {
  const actions = useCanvasActions();
  const hi = actions.highlightedNodeId === id || actions.inspectorNodeId === id;
  return (
    <div
      className={`w-[220px] cursor-pointer rounded-lg border bg-[#161920] px-3 py-2 shadow-md transition ${
        hi ? "border-sky-400 ring-1 ring-sky-400/50" : "border-[#272c38] hover:border-sky-400/60"
      }`}
    >
      <div className="flex items-center justify-between gap-1.5 text-[10px] font-medium text-sky-300">
        <span className="inline-flex items-center gap-1">
          <FileText className="h-3 w-3" />
          剧本源
        </span>
        <StatusLed status="ready" />
      </div>
      <div className="mt-0.5 truncate text-xs font-semibold text-zinc-100">{String(data["title"] ?? "未命名剧集")}</div>
      <div className="text-[10px] text-zinc-500">
        {String(data["scene_count"] ?? 0)} 场 · {String(data["line_count"] ?? 0)} 句
      </div>
      <Handle id="seq" type="source" position={Position.Bottom} className="!h-2 !w-2 !bg-sky-400" />
    </div>
  );
}

/**
 * Slim Character Voice node (kept registered for compatibility / flat fallback).
 */
function CharacterVoiceNodeView({ id, data }: NodeProps) {
  const actions = useCanvasActions();
  const voiceAssetId = data["voice_asset_id"] ? String(data["voice_asset_id"]) : "";
  const voiceId = data["voice_id"] ? String(data["voice_id"]) : "";
  const status: EffectiveNodeStatus = voiceAssetId || voiceId ? "ready" : "pending";
  const hi = actions.inspectorNodeId === id;
  return (
    <div
      className={`w-[212px] cursor-pointer rounded-lg border bg-[#161920] px-3 py-2 shadow-md transition ${
        hi ? "border-amber-400 ring-1 ring-amber-400/40" : "border-[#272c38] hover:border-amber-400/60"
      }`}
    >
      <div className="flex items-center justify-between gap-1.5 text-[10px] text-amber-300">
        <span className="inline-flex items-center gap-1 font-medium">
          <Users className="h-3 w-3" />
          {String(data["name"] ?? "角色")}
        </span>
        <StatusLed status={status} />
      </div>
      <div className="mt-0.5 truncate text-[10px] text-zinc-400">
        {String(data["preferred_tts_plugin_id"] ?? "mock-tts")} · {voiceId || (voiceAssetId ? "参考音色" : "默认")}
      </div>
      <Handle id="voice" type="source" position={Position.Right} className="!h-2 !w-2 !bg-amber-400" />
    </div>
  );
}

/**
 * L2 Slim ~58px Compact Dialogue Take Chip with Semantic Zoom (LOD) and wireless character color stripe.
 * ZERO embedded <input>, <select>, <textarea>, or sliders — click opens right <NodeInspectorPanel />.
 */
function TakeCompareNodeView({ id, data }: NodeProps) {
  const actions = useCanvasActions();
  const lod = useZoomLod();
  const d = data as Record<string, unknown>;
  const view = readViewMeta(d);
  const meta = actions.nodeMeta[id] ?? { locked: false, generatedBy: "human" };

  const takes = Array.isArray(d["takes"]) ? (d["takes"] as LineTake[]) : [];
  const activeTakeId = d["active_take_id"] ? String(d["active_take_id"]) : takes[takes.length - 1]?.take_id;
  const activeIdx = Math.max(0, takes.findIndex((t) => t.take_id === activeTakeId));
  const activeTake = takes[activeIdx] ?? takes[takes.length - 1];
  const charName = view.characterName || String(d["character_name"] ?? "旁白");
  const emotionTag = String(d["emotion_tag"] ?? "neutral");
  const rawTextVal = String(d["text"] ?? "");
  const textVal = stripPromptDirective(rawTextVal) || rawTextVal;
  const isOverlap = d["track_target"] === "dialogue_overlap";
  const isOmniScene = d["generation_mode"] === "omni_scene";
  const embeddedSfx = Array.isArray(d["embedded_sfx"]) ? (d["embedded_sfx"] as string[]) : [];
  const status = getEffectiveNodeStatus(id, d, actions.nodeStatuses, "take");
  const hi = actions.highlightedNodeId === id || view.isInspectorSelected;
  const fxHi = view.isFxHighlighted;

  const borderClass = hi
    ? "border-sky-300 ring-2 ring-sky-400/50"
    : fxHi
      ? "border-purple-400 ring-1 ring-purple-400/45"
      : status === "error"
        ? "border-rose-500/75"
        : "border-[#272c38] hover:border-zinc-500";

  const sharedHandles = (
    <>
      <Handle id="seq" type="target" position={Position.Top} className="!h-2 !w-2 !border-[#161920] !bg-sky-400/85" title="播序输入 (seq)" />
      <Handle id="voice" type="target" position={Position.Left} className="pointer-events-none !h-1 !w-1 !border-0 !bg-transparent !opacity-0" />
      <Handle id="audio" type="source" position={Position.Right} style={{ top: "32%" }} className="!h-2 !w-2 !border-[#161920] !bg-purple-400" title="音频输出 → FX (audio)" />
      <Handle id="anchor" type="source" position={Position.Right} style={{ top: "68%" }} className="!h-2 !w-2 !border-[#161920] !bg-cyan-400" title="锚定输出 → SFX/便签 (anchor)" />
      <Handle id="seq" type="source" position={Position.Bottom} className="!h-2 !w-2 !border-[#161920] !bg-sky-400/85" title="播序输出 → 下一句 (seq)" />
    </>
  );

  // Bird LOD (< 0.45): crisp solid color block + speaker + snippet
  if (lod === "bird") {
    return (
      <div
        className={`relative flex h-[54px] w-[268px] cursor-pointer items-center justify-between overflow-hidden rounded-lg border bg-[#161920] pl-3 pr-2.5 shadow ${borderClass} ${
          view.dimmed ? "opacity-25" : ""
        }`}
      >
        <span
          className="absolute bottom-0 left-0 top-0 w-[6px]"
          style={{ backgroundColor: view.characterColor.hex }}
        />
        {sharedHandles}
        <div className="min-w-0">
          <div className="truncate text-[13px] font-bold" style={{ color: view.characterColor.text }}>
            {charName}
          </div>
          <div className="truncate text-[11px] text-zinc-400">{textVal.slice(0, 14) || "（空台词）"}</div>
        </div>
        <StatusLed status={status} />
      </div>
    );
  }

  return (
    <div
      title={textVal}
      className={`relative h-[58px] w-[268px] cursor-pointer overflow-hidden rounded-lg border bg-[#161920] pl-2.5 pr-2 py-1.5 shadow-[0_3px_12px_rgba(0,0,0,0.35)] transition-colors ${borderClass} ${
        view.dimmed ? "opacity-25" : ""
      }`}
    >
      {/* 4px Wireless Character Color Accent Bar */}
      <span
        className="absolute bottom-0 left-0 top-0 w-[4px]"
        style={{ backgroundColor: view.characterColor.hex }}
      />
      {sharedHandles}

      {/* Row 1: Character · Emotion · Take x/y · [▶] · Lock · Status LED */}
      <div className="flex h-[20px] items-center justify-between gap-1">
        <div className="flex min-w-0 items-center gap-1">
          <span
            className="truncate text-[11px] font-semibold"
            style={{ color: view.characterColor.text }}
          >
            {charName}
          </span>
          {isOmniScene ? (
            <span className="inline-flex shrink-0 items-center gap-0.5 rounded bg-violet-500/20 px-1 py-0 text-[9px] font-medium text-violet-200">
              <Sparkles className="h-2 w-2" />
              多角色·含音效
            </span>
          ) : (
            <span className="shrink-0 rounded bg-[#212530] px-1 py-0 text-[9px] text-zinc-400">
              {emotionTag}
            </span>
          )}
          {isOverlap && (
            <span className="shrink-0 rounded bg-amber-500/20 px-1 py-0 text-[9px] text-amber-300">
              叠声
            </span>
          )}
          {takes.length > 0 && (
            <span className="shrink-0 font-mono text-[9px] text-emerald-300/90">
              {actions.blindMode ? `方案${String.fromCharCode(65 + activeIdx)}` : `T${activeIdx + 1}/${takes.length}`}
            </span>
          )}
        </div>
        <div className="flex shrink-0 items-center gap-1">
          {lod === "detail" && meta.locked && (
            <Lock className="h-2.5 w-2.5 text-amber-400" />
          )}
          {lod === "detail" && activeTake?.media_asset_id && (
            <button
              type="button"
              onClick={(e) => {
                e.stopPropagation();
                void actions.auditionAsset(activeTake.media_asset_id);
              }}
              className="nodrag inline-flex h-4 w-4 items-center justify-center rounded bg-emerald-500/20 text-emerald-300 transition hover:bg-emerald-500/40"
              title="快速试听当前 Take"
            >
              <Play className="h-2.5 w-2.5" />
            </button>
          )}
          {status === "error" && (
            <button
              type="button"
              onClick={(e) => {
                e.stopPropagation();
                void actions.synthesizeNode(id, actions.ttsPlugins[0]?.plugin_id ?? "mock-tts");
              }}
              className="nodrag rounded p-0.5 text-rose-300 hover:bg-rose-500/20"
              title="重试合成"
            >
              <RotateCcw className="h-2.5 w-2.5" />
            </button>
          )}
          <StatusLed status={status} />
        </div>
      </div>

      {/* Row 2: Single-line truncated dialogue + micro FX / SFX / Sticky badges */}
      <div className="mt-1 flex h-[20px] items-center justify-between gap-1.5">
        <span className="min-w-0 flex-1 truncate text-[11px] text-zinc-200">
          {textVal || "（点击右侧检查器输入台词）"}
        </span>
        {lod === "detail" && (view.mountedSceneFx.length > 0 || view.anchoredSfxCount > 0 || view.anchoredStickies.length > 0) && (
          <div className="flex shrink-0 items-center gap-1">
            {view.mountedSceneFx.slice(0, 1).map((fx) => (
              <button
                key={fx.id}
                type="button"
                onClick={(e) => {
                  e.stopPropagation();
                  actions.selectNodeForInspector(fx.id);
                }}
                className="nodrag inline-flex items-center gap-0.5 rounded bg-purple-500/20 px-1 py-0 text-[9px] text-purple-300 hover:bg-purple-500/35"
                title={`继承场次 FX：${fx.label}（点击检视）`}
              >
                <Sparkles className="h-2 w-2" />
                {fx.label.replace(/预设|声场|质感/g, "").slice(0, 3)}
              </button>
            ))}
            {embeddedSfx.length > 0 && (
              <span
                className="inline-flex items-center gap-0.5 rounded bg-violet-500/15 px-1 py-0 text-[9px] text-violet-300"
                title={`内置拟音：${embeddedSfx.join("、")}`}
              >
                <Sparkles className="h-2 w-2" />
                {embeddedSfx.length}
              </span>
            )}
            {view.anchoredSfxCount > 0 && (
              <span
                className="inline-flex items-center gap-0.5 rounded bg-cyan-500/15 px-1 py-0 text-[9px] text-cyan-300"
                title={`${view.anchoredSfxCount} 个锚定音效`}
              >
                <Music className="h-2 w-2" />
                {view.anchoredSfxCount}
              </span>
            )}
            {view.anchoredStickies.length > 0 && (
              <button
                type="button"
                onClick={(e) => {
                  e.stopPropagation();
                  actions.selectNodeForInspector(view.anchoredStickies[0]!.id);
                }}
                className="nodrag inline-flex items-center rounded bg-yellow-500/20 px-1 py-0 text-[9px] text-yellow-300 hover:bg-yellow-500/35"
                title={view.anchoredStickies.map((s) => s.note).join(" | ")}
              >
                <StickyNote className="h-2.5 w-2.5" />
              </button>
            )}
          </div>
        )}
      </div>
    </div>
  );
}

/**
 * Slim ~48px Compact Audio FX Node Chip.
 */
function AudioFxNodeView({ id, data }: NodeProps) {
  const actions = useCanvasActions();
  const d = data as Record<string, unknown>;
  const preset = String(d["preset"] ?? "hall") as ScenePresetName;
  const params = (d["parameters"] as Record<string, unknown> | undefined) ?? {};
  const wetMix = typeof params["wet_dry_mix"] === "number" ? params["wet_dry_mix"] : SCENE_PRESET_SPECS[preset]?.wet ?? 0.45;
  const bypass = Boolean(d["bypass"] ?? false);
  const label = String(d["label"] ?? SCENE_PRESET_SPECS[preset]?.label ?? preset);
  const hi = actions.inspectorNodeId === id || actions.highlightedNodeId === id;

  return (
    <div
      className={`relative flex h-[48px] w-[212px] cursor-pointer items-center justify-between gap-2 rounded-lg border bg-[#161920] px-2.5 shadow transition-colors ${
        bypass ? "opacity-60 border-[#272c38]" : hi ? "border-purple-400 ring-1 ring-purple-400/50" : "border-purple-500/40 hover:border-purple-400/80"
      }`}
    >
      <Handle id="fx" type="target" position={Position.Left} className="!h-2 !w-2 !border-[#161920] !bg-purple-400" title="FX 输入 (fx)" />
      <div className="flex min-w-0 items-center gap-2">
        <span className="inline-flex h-6 w-6 shrink-0 items-center justify-center rounded-md bg-purple-500/15 text-purple-300">
          <Sparkles className="h-3.5 w-3.5" />
        </span>
        <div className="min-w-0">
          <div className="truncate text-[11px] font-medium text-purple-200">{label}</div>
          <div className="font-mono text-[9px] text-zinc-400">
            {bypass ? "BYPASS" : `${preset} · 干湿 ${Math.round(wetMix * 100)}%`}
          </div>
        </div>
      </div>
      <button
        type="button"
        onClick={(e) => {
          e.stopPropagation();
          void actions.auditionFxNode(id, preset);
        }}
        className="nodrag inline-flex h-5 w-5 shrink-0 items-center justify-center rounded bg-purple-500/20 text-purple-200 hover:bg-purple-500/40"
        title="连线 0ms 实时试听"
      >
        <Play className="h-2.5 w-2.5" />
      </button>
      <Handle id="fx" type="source" position={Position.Right} className="!h-2 !w-2 !border-[#161920] !bg-purple-400" title="串联 FX 输出" />
    </div>
  );
}

/**
 * Slim ~48px Compact Music / SFX / Room Tone Chip.
 */
function MusicSfxNodeView({ id, data }: NodeProps) {
  const actions = useCanvasActions();
  const d = data as Record<string, unknown>;
  const mediaAssetId = d["media_asset_id"] ? String(d["media_asset_id"]) : "";
  const trackType = String(d["track_type"] ?? "sfx_anchored") as TrackType;
  const gainDb = typeof d["gain_db"] === "number" ? d["gain_db"] : 0;
  const status = getEffectiveNodeStatus(id, d, actions.nodeStatuses, "music");
  const label = String(d["label"] ?? (trackType === "bgm" ? "背景配乐" : trackType === "room_tone" ? "环境底噪" : "音效"));
  const hi = actions.inspectorNodeId === id || actions.highlightedNodeId === id;
  const tagText = trackType === "bgm" ? "BGM" : trackType === "room_tone" ? "底噪" : "SFX";

  return (
    <div
      className={`relative flex h-[48px] w-[228px] cursor-pointer items-center justify-between gap-2 rounded-lg border bg-[#161920] px-2.5 shadow transition-colors ${
        status === "error"
          ? "border-rose-500/75"
          : hi
            ? "border-cyan-400 ring-1 ring-cyan-400/50"
            : "border-cyan-500/35 hover:border-cyan-400/75"
      }`}
    >
      <Handle id="anchor" type="target" position={Position.Left} className="!h-2 !w-2 !border-[#161920] !bg-cyan-400" title="锚定输入 (anchor)" />
      <div className="flex min-w-0 items-center gap-2">
        <span className="inline-flex h-6 w-6 shrink-0 items-center justify-center rounded-md bg-cyan-500/15 text-cyan-300">
          <Music className="h-3.5 w-3.5" />
        </span>
        <div className="min-w-0">
          <div className="truncate text-[11px] font-medium text-cyan-100">{label}</div>
          <div className="font-mono text-[9px] text-zinc-400">
            {tagText} · {gainDb >= 0 ? "+" : ""}{gainDb.toFixed(1)}dB
          </div>
        </div>
      </div>
      <div className="flex shrink-0 items-center gap-1">
        {mediaAssetId && (
          <button
            type="button"
            onClick={(e) => {
              e.stopPropagation();
              void actions.auditionAsset(mediaAssetId);
            }}
            className="nodrag inline-flex h-5 w-5 items-center justify-center rounded bg-cyan-500/20 text-cyan-200 hover:bg-cyan-500/40"
            title="试听预览"
          >
            <Play className="h-2.5 w-2.5" />
          </button>
        )}
        <StatusLed status={status} />
      </div>
      <Handle id="audio" type="source" position={Position.Right} className="!h-2 !w-2 !border-[#161920] !bg-purple-400" title="音频输出 → FX (audio)" />
    </div>
  );
}

/**
 * Slim ~46px Compact Review Sticky Note Chip.
 */
function ReviewStickyNodeView({ id, data }: NodeProps) {
  const actions = useCanvasActions();
  const note = String(data["note"] ?? "导演便签...");
  const hi = actions.inspectorNodeId === id || actions.highlightedNodeId === id;

  return (
    <div
      title={note}
      className={`relative flex h-[46px] w-[212px] cursor-pointer items-center gap-2 rounded-lg border bg-[#211d13] px-2.5 shadow transition-colors ${
        hi ? "border-yellow-300 ring-1 ring-yellow-400/50" : "border-yellow-500/40 hover:border-yellow-400/80"
      }`}
    >
      <Handle id="anchor" type="target" position={Position.Left} className="!h-2 !w-2 !border-[#211d13] !bg-yellow-400" title="锚定备注 (anchor)" />
      <StickyNote className="h-3.5 w-3.5 shrink-0 text-yellow-400" />
      <div className="min-w-0 flex-1 truncate text-[10px] leading-snug text-yellow-100/90">
        {note}
      </div>
      <button
        type="button"
        onClick={(e) => {
          e.stopPropagation();
          actions.deleteNode(id);
        }}
        className="nodrag rounded p-0.5 text-yellow-500/60 hover:bg-rose-500/20 hover:text-rose-300"
        title="删除便签"
      >
        <X className="h-3 w-3" />
      </button>
    </div>
  );
}

export const CANVAS_NODE_TYPES = {
  scene_director_card: memo(SceneDirectorCardNodeView),
  script_node: memo(ScriptNodeView),
  scene_group_node: memo(SceneGroupNodeView),
  character_voice_node: memo(CharacterVoiceNodeView),
  take_compare_node: memo(TakeCompareNodeView),
  audio_fx_node: memo(AudioFxNodeView),
  music_sfx_node: memo(MusicSfxNodeView),
  review_sticky_node: memo(ReviewStickyNodeView),
};
