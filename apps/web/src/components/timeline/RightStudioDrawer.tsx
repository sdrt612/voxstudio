"use client";

import type {
  AudioClip,
  LineTake,
  MediaAsset,
  ReviewAnnotation,
  ScriptIR,
  TimelineJSON,
  TimelineTrack,
} from "@voxstudio/contracts";
import {
  Compass,
  FileText,
  GripVertical,
  Library,
  Play,
  Plus,
  RotateCcw,
  Sliders,
  Upload,
  X,
} from "lucide-react";
import { useState } from "react";

import { AudioFader } from "@/components/audio-ui/AudioFader";
import { RotaryKnob } from "@/components/audio-ui/RotaryKnob";
import { webAudioEngine } from "@/lib/audio-engine/WebAudioEngine";
import { formatTimecode } from "@/lib/audio-engine/envelope";

import { cleanDisplayName } from "./timelineGeometry";

export type RightDrawerTab = "library" | "inspector" | "script";

export function RightStudioDrawer({
  tab,
  onChangeTab,
  onClose,
  mediaAssets,
  timeline,
  selectedTrack,
  selectedClip,
  scriptIr,
  annotations,
  onAddAssetToActiveTrack,
  onUpdateClip,
  onUpdateTrack,
  onUploadAudio,
  onUploadVideo,
  onSwitchTake,
  onExpandTakeToOverlap,
  onJumpToCanvasNode,
  onSeekToLine,
  onSeek,
}: {
  tab: RightDrawerTab;
  onChangeTab: (next: RightDrawerTab) => void;
  onClose: () => void;
  mediaAssets: MediaAsset[];
  timeline: TimelineJSON;
  selectedTrack: TimelineTrack | null;
  selectedClip: AudioClip | null;
  scriptIr: ScriptIR | null;
  annotations: ReviewAnnotation[];
  onAddAssetToActiveTrack: (asset: MediaAsset) => void;
  onUpdateClip: (patch: Partial<AudioClip>, push?: boolean) => void;
  onUpdateTrack: (trackId: string, patch: Partial<TimelineTrack>, push?: boolean) => void;
  onUploadAudio: (file: File) => void;
  onUploadVideo: (file: File) => void;
  onSwitchTake: (lineId: string, take: LineTake) => void;
  onExpandTakeToOverlap: (take: LineTake) => void;
  onJumpToCanvasNode: (clip: AudioClip) => void;
  onSeekToLine: (lineId: string) => void;
  onSeek: (ms: number) => void;
}) {
  const [filterKind, setFilterKind] = useState<string>("library");
  const [assetSearch, setAssetSearch] = useState("");

  const filteredAssets = mediaAssets.filter((m) => {
    if (filterKind === "library") {
      if (m.kind === "dialogue_take" || m.kind === "export_master") return false;
    } else if (filterKind !== "all" && m.kind !== filterKind) {
      return false;
    }
    const q = assetSearch.trim().toLowerCase();
    if (q) {
      const hay = [
        m.name,
        m.content_tags?.summary ?? "",
        ...(m.content_tags?.keywords ?? []),
        ...(m.content_tags?.moods ?? []),
        ...(m.content_tags?.scenes ?? []),
      ]
        .join(" ")
        .toLowerCase();
      if (!hay.includes(q)) return false;
    }
    return true;
  });

  const activeLine = selectedClip?.linked_line_id
    ? scriptIr?.scenes.flatMap((s) => s.lines).find((l) => l.line_id === selectedClip.linked_line_id) ?? null
    : null;

  return (
    <aside className="flex w-[284px] shrink-0 flex-col border-l border-[#252934] bg-[#14161b]">
      {/* Tab Header */}
      <div className="flex h-9 shrink-0 items-center justify-between border-b border-[#252934] bg-[#17191f] px-2">
        <div className="flex items-center gap-0.5">
          {([
            ["library", "素材库", Library],
            ["inspector", "检查器", Sliders],
            ["script", "剧本/批注", FileText],
          ] as const).map(([key, label, Icon]) => (
            <button
              key={key}
              type="button"
              onClick={() => onChangeTab(key)}
              className={`inline-flex items-center gap-1 rounded px-2 py-1 text-[10px] font-medium transition ${
                tab === key
                  ? "bg-[#252934] text-zinc-100"
                  : "text-zinc-500 hover:text-zinc-200"
              }`}
            >
              <Icon className="h-3 w-3" />
              {label}
            </button>
          ))}
        </div>
        <button type="button" onClick={onClose} className="rounded p-1 text-zinc-500 hover:bg-zinc-800 hover:text-zinc-100">
          <X className="h-3.5 w-3.5" />
        </button>
      </div>

      {/* Tab Body */}
      <div className="daw-scroll flex-1 overflow-y-auto p-3 text-xs">
        {tab === "library" && (
          <div className="space-y-2.5">
            <div className="grid grid-cols-2 gap-1.5">
              <label className="flex cursor-pointer items-center justify-center gap-1 rounded-md border border-[#2a2f3b] bg-[#1b1e25] py-1.5 text-[10px] text-zinc-200 hover:border-sky-500/50">
                <Upload className="h-3 w-3 text-sky-400" /> 上传音频
                <input
                  type="file"
                  accept="audio/*"
                  className="hidden"
                  onChange={(e) => {
                    const f = e.target.files?.[0];
                    if (f) onUploadAudio(f);
                    e.target.value = "";
                  }}
                />
              </label>
              <label className="flex cursor-pointer items-center justify-center gap-1 rounded-md border border-[#2a2f3b] bg-[#1b1e25] py-1.5 text-[10px] text-zinc-200 hover:border-amber-500/50">
                <Upload className="h-3 w-3 text-amber-400" /> 参考视频
                <input
                  type="file"
                  accept="video/mp4,video/webm"
                  className="hidden"
                  onChange={(e) => {
                    const f = e.target.files?.[0];
                    if (f) onUploadVideo(f);
                    e.target.value = "";
                  }}
                />
              </label>
            </div>

            <input
              className="w-full rounded-md border border-[#2a2f3b] bg-[#0e0f12] px-2.5 py-1.5 text-[11px] text-zinc-100 placeholder-zinc-600 outline-none focus:border-sky-500"
              placeholder="搜索 BGM / SFX / 配音..."
              value={assetSearch}
              onChange={(e) => setAssetSearch(e.target.value)}
            />

            <div className="flex flex-wrap gap-1">
              {([
                ["library", "曲库/音效"],
                ["bgm", "BGM"],
                ["sfx", "SFX"],
                ["room_tone", "底噪"],
                ["dialogue_take", "对白"],
                ["all", "全部"],
              ] as const).map(([k, lbl]) => (
                <button
                  key={k}
                  type="button"
                  onClick={() => setFilterKind(k)}
                  className={`rounded px-2 py-0.5 text-[10px] ${
                    filterKind === k
                      ? "bg-sky-500/25 text-sky-300 ring-1 ring-sky-500/40"
                      : "bg-[#1b1e25] text-zinc-400 hover:text-zinc-200"
                  }`}
                >
                  {lbl}
                </button>
              ))}
            </div>

            <div className="space-y-1.5">
              {filteredAssets.length === 0 ? (
                <div className="py-8 text-center text-[11px] text-zinc-600">暂无匹配素材</div>
              ) : (
                filteredAssets.map((m) => (
                  <div
                    key={m.media_asset_id}
                    draggable
                    onDragStart={(e) => {
                      e.dataTransfer.setData(
                        "application/x-vox-asset",
                        JSON.stringify({
                          media_asset_id: m.media_asset_id,
                          name: m.name,
                          duration_ms: m.duration_ms || 3000,
                        }),
                      );
                      e.dataTransfer.effectAllowed = "copy";
                    }}
                    className="group flex cursor-grab items-center gap-2 rounded-lg border border-[#232731] bg-[#181b21] px-2 py-1.5 transition hover:border-sky-500/50 active:cursor-grabbing"
                  >
                    <GripVertical className="h-3.5 w-3.5 shrink-0 text-zinc-600 group-hover:text-zinc-400" />
                    <div className="min-w-0 flex-1">
                      <div className="truncate text-[11px] font-medium text-zinc-200">
                        {m.content_tags?.summary || cleanDisplayName(m.name, m.kind)}
                      </div>
                      <div className="flex flex-wrap items-center gap-1 font-mono text-[9px] text-zinc-500">
                        <span>{m.kind} · {(Math.max(0, m.duration_ms) / 1000).toFixed(1)}s</span>
                        {(m.content_tags?.keywords ?? []).slice(0, 2).map((t: string) => (
                          <span key={t} className="rounded bg-sky-500/10 px-1 text-sky-300">#{t}</span>
                        ))}
                      </div>
                    </div>
                    <button
                      type="button"
                      onClick={() => void webAudioEngine.auditionSingleAssetWithPreset(m.media_asset_id, null)}
                      className="rounded bg-[#252934] p-1 text-zinc-300 hover:text-sky-300"
                      aria-label={`试听 ${m.name}`}
                      title="试听预览"
                    >
                      <Play className="h-2.5 w-2.5" />
                    </button>
                    <button
                      type="button"
                      onClick={() => onAddAssetToActiveTrack(m)}
                      className="rounded bg-sky-500/20 p-1 text-sky-300 hover:bg-sky-500/35"
                      aria-label={`添加 ${m.name} 到当前轨道`}
                      title="快速添加到当前轨道"
                    >
                      <Plus className="h-2.5 w-2.5" />
                    </button>
                  </div>
                ))
              )}
            </div>
            <p className="pt-1 text-[10px] text-zinc-600">提示：可直接将素材卡片拖拽到左侧任意轨道时间点。</p>
          </div>
        )}

        {tab === "inspector" && (
          <div className="space-y-4">
            {selectedClip ? (
              <>
                <div className="rounded-lg border border-[#252934] bg-[#181b21] p-3">
                  <div className="text-[10px] font-medium uppercase tracking-wider text-zinc-500">选中片段</div>
                  <div className="mt-1 text-xs font-semibold text-zinc-100">
                    {activeLine ? activeLine.text : cleanDisplayName(selectedClip.clip_id, "音频片段")}
                  </div>
                  <div className="mt-2 flex items-center justify-between font-mono text-[10px] text-zinc-400">
                    <span>入点 {formatTimecode(selectedClip.start_ms)}</span>
                    <span>时长 {(selectedClip.duration_ms / 1000).toFixed(2)}s</span>
                  </div>
                </div>

                <div className="flex items-center justify-around rounded-lg border border-[#252934] bg-[#181b21] py-3">
                  <RotaryKnob
                    value={selectedClip.gain_db}
                    min={-24}
                    max={12}
                    step={0.5}
                    defaultValue={0}
                    bipolar
                    size={42}
                    accentColor="#facc15"
                    label={`增益 ${selectedClip.gain_db >= 0 ? "+" : ""}${selectedClip.gain_db.toFixed(1)}dB`}
                    onChange={(v) => onUpdateClip({ gain_db: v }, false)}
                  />
                  <RotaryKnob
                    value={selectedClip.pan ?? 0}
                    min={-1}
                    max={1}
                    step={0.05}
                    defaultValue={0}
                    bipolar
                    size={42}
                    accentColor="#22d3ee"
                    label={`声像 ${Math.abs(selectedClip.pan ?? 0) < 0.03 ? "C" : (selectedClip.pan ?? 0) < 0 ? `L${Math.round(-(selectedClip.pan ?? 0) * 100)}` : `R${Math.round((selectedClip.pan ?? 0) * 100)}`}`}
                    onChange={(v) => onUpdateClip({ pan: v }, false)}
                  />
                  <RotaryKnob
                    value={selectedClip.playback_rate ?? 1}
                    min={0.85}
                    max={1.25}
                    step={0.01}
                    defaultValue={1}
                    size={42}
                    accentColor="#a855f7"
                    label={`语速 ${(selectedClip.playback_rate ?? 1).toFixed(2)}x`}
                    onChange={(v) => onUpdateClip({ playback_rate: v }, false)}
                  />
                </div>

                <div className="space-y-2 rounded-lg border border-[#252934] bg-[#181b21] p-3">
                  <div className="flex items-center justify-between text-[10px] text-zinc-400">
                    <span>淡入 (ms)</span>
                    <span className="font-mono text-zinc-200">{selectedClip.fade_in_ms} ms</span>
                  </div>
                  <AudioFader
                    min={0}
                    max={Math.max(10, Math.floor(selectedClip.duration_ms / 2))}
                    step={10}
                    defaultValue={10}
                    value={selectedClip.fade_in_ms}
                    accentColor="#e4e4e7"
                    onChange={(v) => onUpdateClip({ fade_in_ms: v }, false)}
                  />
                  <div className="flex items-center justify-between pt-1 text-[10px] text-zinc-400">
                    <span>淡出 (ms)</span>
                    <span className="font-mono text-zinc-200">{selectedClip.fade_out_ms} ms</span>
                  </div>
                  <AudioFader
                    min={0}
                    max={Math.max(10, Math.floor(selectedClip.duration_ms / 2))}
                    step={10}
                    defaultValue={10}
                    value={selectedClip.fade_out_ms}
                    accentColor="#e4e4e7"
                    onChange={(v) => onUpdateClip({ fade_out_ms: v }, false)}
                  />
                </div>

                {activeLine && activeLine.takes.length > 0 && (
                  <div className="space-y-1.5 rounded-lg border border-[#252934] bg-[#181b21] p-3">
                    <div className="text-[10px] font-medium text-emerald-300">多 Take 版本 ({activeLine.takes.length})</div>
                    {activeLine.takes.map((t, idx) => {
                      const active = t.take_id === activeLine.active_take_id;
                      return (
                        <div
                          key={t.take_id}
                          className={`flex items-center justify-between gap-1 rounded px-2 py-1 text-[10px] ${
                            active ? "bg-emerald-500/15 text-emerald-200 ring-1 ring-emerald-500/40" : "bg-[#0e0f12] text-zinc-300"
                          }`}
                        >
                          <button
                            type="button"
                            onClick={() => onSwitchTake(activeLine.line_id, t)}
                            className="flex-1 truncate text-left hover:text-white"
                          >
                            Take {idx + 1} · {(t.duration_ms / 1000).toFixed(2)}s
                          </button>
                          <button
                            type="button"
                            onClick={() => void webAudioEngine.auditionSingleAssetWithPreset(t.media_asset_id, null)}
                            className="rounded bg-[#252934] p-1 text-zinc-300 hover:text-sky-300"
                          >
                            <Play className="h-2.5 w-2.5" />
                          </button>
                          <button
                            type="button"
                            onClick={() => onExpandTakeToOverlap(t)}
                            className="rounded bg-indigo-500/20 px-1 py-0.5 text-[9px] text-indigo-200"
                            title="展开到叠声轨拼接"
                          >
                            叠轨
                          </button>
                        </div>
                      );
                    })}
                  </div>
                )}

                <div className="flex gap-1.5">
                  <button
                    type="button"
                    onClick={() => onJumpToCanvasNode(selectedClip)}
                    className="inline-flex flex-1 items-center justify-center gap-1 rounded-md border border-violet-500/40 bg-violet-500/15 py-1.5 text-[10px] font-medium text-violet-200 hover:bg-violet-500/25"
                  >
                    <Compass className="h-3 w-3" /> 回画布重抽
                  </button>
                  <button
                    type="button"
                    onClick={() => onUpdateClip({ pan: 0, gain_db: 0, playback_rate: 1, volume_envelope: [], pan_envelope: [] }, true)}
                    className="inline-flex items-center justify-center gap-1 rounded-md border border-[#2a2f3b] bg-[#1b1e25] px-2.5 py-1.5 text-[10px] text-zinc-300 hover:text-white"
                  >
                    <RotateCcw className="h-3 w-3" /> 重置
                  </button>
                </div>
              </>
            ) : selectedTrack ? (
              <div className="space-y-3 rounded-lg border border-[#252934] bg-[#181b21] p-3">
                <div className="text-[10px] uppercase tracking-wider text-zinc-500">轨道检查器</div>
                <input
                  className="w-full rounded border border-[#2a2f3b] bg-[#0e0f12] px-2 py-1 text-xs text-zinc-100 outline-none focus:border-sky-500"
                  value={selectedTrack.name}
                  onChange={(e) => onUpdateTrack(selectedTrack.track_id, { name: e.target.value }, false)}
                />
                {selectedTrack.track_type === "bgm" && selectedTrack.auto_ducking && (
                  <div className="space-y-2 border-t border-[#252934] pt-2.5">
                    <div className="flex items-center justify-between text-[10px]">
                      <span className="text-emerald-300">Lookahead 自动闪避</span>
                      <span className="font-mono text-zinc-300">{selectedTrack.auto_ducking.duck_db} dB</span>
                    </div>
                    <AudioFader
                      min={-30}
                      max={0}
                      step={1}
                      defaultValue={-12}
                      value={selectedTrack.auto_ducking.duck_db}
                      accentColor="#10b981"
                      onChange={(v) =>
                        onUpdateTrack(selectedTrack.track_id, {
                          auto_ducking: { ...selectedTrack.auto_ducking!, duck_db: v },
                        })
                      }
                    />
                    <div className="flex items-center justify-between text-[10px] text-zinc-400">
                      <span>预判提前量</span>
                      <span className="font-mono">{selectedTrack.auto_ducking.lookahead_ms} ms</span>
                    </div>
                    <AudioFader
                      min={0}
                      max={400}
                      step={10}
                      defaultValue={120}
                      value={selectedTrack.auto_ducking.lookahead_ms}
                      accentColor="#10b981"
                      onChange={(v) =>
                        onUpdateTrack(selectedTrack.track_id, {
                          auto_ducking: { ...selectedTrack.auto_ducking!, lookahead_ms: v },
                        })
                      }
                    />
                  </div>
                )}
              </div>
            ) : (
              <div className="py-10 text-center text-[11px] text-zinc-600">
                请选择时间轴上的片段或轨道查看参数。
              </div>
            )}
          </div>
        )}

        {tab === "script" && (
          <div className="space-y-3">
            <div className="space-y-1.5">
              <div className="text-[10px] font-medium uppercase tracking-wider text-zinc-500">剧本台词联动</div>
              {(scriptIr?.scenes ?? []).flatMap((sc) => sc.lines).map((ln) => (
                <button
                  key={ln.line_id}
                  type="button"
                  onClick={() => onSeekToLine(ln.line_id)}
                  className="w-full rounded-lg border border-[#232731] bg-[#181b21] p-2 text-left transition hover:border-sky-500/50"
                >
                  <div className="text-[11px] leading-snug text-zinc-200">{ln.text}</div>
                  <div className="mt-1 flex items-center justify-between font-mono text-[9px] text-zinc-500">
                    <span>{ln.emotion_tag}</span>
                    {ln.takes.length > 0 && <span className="text-emerald-400">{ln.takes.length} Takes</span>}
                  </div>
                </button>
              ))}
              {(!scriptIr || scriptIr.scenes.every((s) => s.lines.length === 0)) && (
                <div className="text-[11px] text-zinc-600">当前剧集暂无剧本台词</div>
              )}
            </div>

            {annotations.length > 0 && (
              <div className="space-y-1.5 border-t border-[#252934] pt-2.5">
                <div className="text-[10px] font-medium uppercase tracking-wider text-yellow-400">审片批注 ({annotations.length})</div>
                {annotations.map((ann) => (
                  <button
                    key={ann.annotation_id}
                    type="button"
                    onClick={() => onSeek(ann.timestamp_ms)}
                    className="w-full rounded-lg border border-yellow-500/25 bg-yellow-950/20 p-2 text-left hover:border-yellow-400/50"
                  >
                    <div className="font-mono text-[9px] text-yellow-300">{formatTimecode(ann.timestamp_ms)} · {ann.stage}</div>
                    <div className="mt-0.5 text-[11px] text-yellow-100">{ann.comment}</div>
                  </button>
                ))}
              </div>
            )}
          </div>
        )}
      </div>

      {/* Tiny summary footer matching studio aesthetic */}
      <div className="flex h-6 shrink-0 items-center justify-between border-t border-[#22252f] bg-[#111317] px-3 font-mono text-[9px] text-zinc-500">
        <span>{timeline.sample_rate / 1000}kHz / {timeline.bit_depth}bit</span>
        <span>{mediaAssets.length} 素材</span>
      </div>
    </aside>
  );
}
