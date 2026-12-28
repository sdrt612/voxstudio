"use client";

import type { TimelineJSON, TimelineTrack, TrackType } from "@voxstudio/contracts";
import {
  ArrowDown,
  ArrowUp,
  ChevronDown,
  ChevronRight,
  Mic,
  Music,
  Plus,
  Trash2,
  Users,
  Waves,
  Zap,
} from "lucide-react";
import { useRef } from "react";

import { AudioFader } from "@/components/audio-ui/AudioFader";
import { MiniTrackMeter } from "@/components/audio-ui/LevelMeter";
import { RotaryKnob } from "@/components/audio-ui/RotaryKnob";

import { DEFAULT_TRACK_GAIN, RULER_H, TRACK_COLORS, getTrackLayout } from "./timelineGeometry";

function TrackIcon({ trackType, color }: { trackType: TrackType; color: string }) {
  const cls = "h-3 w-3 shrink-0";
  if (trackType === "dialogue_main") return <Mic className={cls} style={{ color }} />;
  if (trackType === "dialogue_overlap") return <Users className={cls} style={{ color }} />;
  if (trackType === "sfx_anchored") return <Zap className={cls} style={{ color }} />;
  if (trackType === "bgm") return <Music className={cls} style={{ color }} />;
  return <Waves className={cls} style={{ color }} />;
}

export function TrackHeaderList({
  timeline,
  anySolo,
  selectedTrackId,
  trackMeters,
  onSelectTrack,
  onUpdateTimeline,
  onCommitHistory,
}: {
  timeline: TimelineJSON;
  anySolo: boolean;
  selectedTrackId: string | null;
  trackMeters: Record<string, number>;
  onSelectTrack: (trackId: string) => void;
  onUpdateTimeline: (next: TimelineJSON, pushHistory?: boolean) => void;
  onCommitHistory: (beforeSnapshot: TimelineJSON) => void;
}) {
  const beforeDragRef = useRef<TimelineJSON | null>(null);
  const layouts = getTrackLayout(timeline.tracks);

  const updateTrack = (trackId: string, patch: Partial<TimelineTrack>, push = true) => {
    onUpdateTimeline(
      {
        ...timeline,
        tracks: timeline.tracks.map((t) => (t.track_id === trackId ? { ...t, ...patch } : t)),
      },
      push,
    );
  };

  const toggleDucking = (track: TimelineTrack) => {
    const cur = track.auto_ducking ?? {
      enabled: true,
      trigger_track_ids: ["trk-main", "trk-overlap"],
      lookahead_ms: 120,
      duck_db: -12,
      attack_ms: 80,
      release_ms: 350,
    };
    updateTrack(track.track_id, {
      auto_ducking: { ...cur, enabled: !cur.enabled },
    });
  };

  const moveTrack = (idx: number, dir: -1 | 1) => {
    const target = idx + dir;
    if (target < 0 || target >= timeline.tracks.length) return;
    const copy = [...timeline.tracks];
    const [item] = copy.splice(idx, 1);
    copy.splice(target, 0, item!);
    onUpdateTimeline({ ...timeline, tracks: copy }, true);
  };

  const removeTrack = (trackId: string) => {
    if (timeline.tracks.length <= 1) return;
    onUpdateTimeline({ ...timeline, tracks: timeline.tracks.filter((t) => t.track_id !== trackId) }, true);
  };

  const addTrack = (trackType: TrackType = "sfx_anchored") => {
    const id = `trk-${Date.now().toString(36)}`;
    const names: Record<TrackType, string> = {
      dialogue_main: "对白轨",
      dialogue_overlap: "叠声轨",
      sfx_anchored: "音效轨",
      bgm: "配乐轨",
      room_tone: "底噪轨",
    };
    onUpdateTimeline(
      {
        ...timeline,
        tracks: [
          ...timeline.tracks,
          {
            track_id: id,
            name: `${names[trackType]} ${timeline.tracks.length + 1}`,
            track_type: trackType,
            muted: false,
            solo: false,
            gain_db: DEFAULT_TRACK_GAIN[trackType] ?? 0,
            pan: 0,
            collapsed: false,
            auto_ducking: null,
            clips: [],
            effect_chain: [],
          },
        ],
      },
      true,
    );
  };

  return (
    <div className="flex w-[228px] shrink-0 flex-col border-r border-[#1e293b] bg-[#0e1420]">
      {/* Ruler corner header */}
      <div
        style={{ height: RULER_H }}
        className="flex items-center justify-between border-b border-[#1e293b] bg-[#0f1520] px-2.5"
      >
        <button
          type="button"
          onClick={() => addTrack("sfx_anchored")}
          className="inline-flex items-center gap-1 rounded border border-[#2a2f3b] bg-[#1d2028] px-2 py-0.5 text-[10px] font-medium text-zinc-200 transition hover:border-sky-500/60 hover:text-white"
        >
          <Plus className="h-3 w-3 text-sky-400" />
          新增轨道
        </button>
        <span className="font-mono text-[10px] text-zinc-500">{timeline.tracks.length} 轨</span>
      </div>

      {timeline.tracks.map((track, idx) => {
        const layout = layouts[idx]!;
        const accent = TRACK_COLORS[track.track_type] ?? "#0ea5e9";
        const isAudible = anySolo ? track.solo : !track.muted;
        const isSelected = selectedTrackId === track.track_id;
        const defaultGain = DEFAULT_TRACK_GAIN[track.track_type] ?? 0;
        const panVal = track.pan ?? 0;

        return (
          <div
            key={track.track_id}
            style={{ height: layout.height }}
            onClick={() => onSelectTrack(track.track_id)}
            className={`group relative flex flex-col justify-between border-b border-[#1e293b] px-2.5 ${
              layout.collapsed ? "py-1" : "py-1.5"
            } cursor-pointer transition ${
              isSelected ? "bg-[#151e30]" : isAudible ? "bg-[#0e1420] hover:bg-[#131b2b]" : "bg-[#0b1019] opacity-60"
            }`}
          >
            {/* Accent left rail (3-color broadcast hierarchy) */}
            <span
              className="absolute bottom-0 left-0 top-0 w-[3.5px]"
              style={{ backgroundColor: isAudible ? accent : "#3f3f46" }}
            />

            {/* Row 1: Icon, Name, Backlit Tactile M / S / DUCK */}
            <div className="flex items-center justify-between gap-1 pl-1">
              <div className="flex min-w-0 items-center gap-1">
                <button
                  type="button"
                  onClick={(e) => {
                    e.stopPropagation();
                    updateTrack(track.track_id, { collapsed: !layout.collapsed });
                  }}
                  className="text-zinc-600 hover:text-zinc-200"
                  title={layout.collapsed ? "展开轨道" : "折叠轨道"}
                >
                  {layout.collapsed ? <ChevronRight className="h-3 w-3" /> : <ChevronDown className="h-3 w-3" />}
                </button>
                <TrackIcon trackType={track.track_type} color={isAudible ? accent : "#71717a"} />
                <span className="truncate text-[11px] font-medium text-zinc-100">{track.name}</span>
              </div>

              <div className="flex shrink-0 items-center gap-[3px]">
                {/* Hover reorder / delete actions */}
                <div className="mr-0.5 hidden items-center gap-0.5 group-hover:flex">
                  <button
                    type="button"
                    disabled={idx === 0}
                    onClick={(e) => { e.stopPropagation(); moveTrack(idx, -1); }}
                    className="rounded p-0.5 text-zinc-500 hover:text-zinc-100 disabled:opacity-25"
                    title="上移"
                  >
                    <ArrowUp className="h-2.5 w-2.5" />
                  </button>
                  <button
                    type="button"
                    disabled={idx === timeline.tracks.length - 1}
                    onClick={(e) => { e.stopPropagation(); moveTrack(idx, 1); }}
                    className="rounded p-0.5 text-zinc-500 hover:text-zinc-100 disabled:opacity-25"
                    title="下移"
                  >
                    <ArrowDown className="h-2.5 w-2.5" />
                  </button>
                  {timeline.tracks.length > 1 && (
                    <button
                      type="button"
                      onClick={(e) => { e.stopPropagation(); removeTrack(track.track_id); }}
                      className="rounded p-0.5 text-zinc-500 hover:text-rose-400"
                      title="删除轨道"
                    >
                      <Trash2 className="h-2.5 w-2.5" />
                    </button>
                  )}
                </div>

                {track.track_type === "bgm" && (
                  <button
                    type="button"
                    onClick={(e) => { e.stopPropagation(); toggleDucking(track); }}
                    title="Lookahead 自动闪避"
                    className={`rounded-[3px] px-1 py-[1px] text-[8px] font-bold transition ${
                      track.auto_ducking?.enabled
                        ? "bg-emerald-500/25 text-emerald-300 ring-1 ring-emerald-400/60 shadow-[0_0_6px_rgba(16,185,129,0.45)]"
                        : "bg-[#1e2129] text-zinc-500 ring-1 ring-[#2a2f3b] hover:text-zinc-300"
                    }`}
                  >
                    DK
                  </button>
                )}
                <button
                  type="button"
                  onClick={(e) => { e.stopPropagation(); updateTrack(track.track_id, { muted: !track.muted }); }}
                  className={`flex h-[18px] w-[18px] items-center justify-center rounded-[3px] text-[9px] font-bold transition ${
                    track.muted
                      ? "bg-rose-500 text-white shadow-[0_0_7px_rgba(244,63,94,0.65)]"
                      : "bg-[#1e2129] text-zinc-400 ring-1 ring-[#2a2f3b] hover:text-zinc-100"
                  }`}
                  title="静音 (Mute)"
                >
                  M
                </button>
                <button
                  type="button"
                  onClick={(e) => { e.stopPropagation(); updateTrack(track.track_id, { solo: !track.solo }); }}
                  className={`flex h-[18px] w-[18px] items-center justify-center rounded-[3px] text-[9px] font-bold transition ${
                    track.solo
                      ? "bg-amber-400 text-zinc-950 shadow-[0_0_7px_rgba(251,191,36,0.65)]"
                      : "bg-[#1e2129] text-zinc-400 ring-1 ring-[#2a2f3b] hover:text-zinc-100"
                  }`}
                  title="独奏 (Solo)"
                >
                  S
                </button>
              </div>
            </div>

            {/* Row 2: Custom Audio Fader + Live Mini Meter + Rotary Pan Knob */}
            {!layout.collapsed && (
              <div className="flex items-center gap-2 pl-1">
                <div className="flex min-w-0 flex-1 flex-col gap-0.5">
                  <div className="flex items-center gap-1.5">
                    <AudioFader
                      orientation="horizontal"
                      min={-30}
                      max={6}
                      step={0.5}
                      defaultValue={defaultGain}
                      value={track.gain_db}
                      accentColor={isAudible ? accent : "#71717a"}
                      title="轨道音量推子（双击恢复默认）"
                      onDragStart={() => {
                        beforeDragRef.current = timeline;
                      }}
                      onDragEnd={() => {
                        if (beforeDragRef.current) {
                          onCommitHistory(beforeDragRef.current);
                          beforeDragRef.current = null;
                        }
                      }}
                      onChange={(next) => updateTrack(track.track_id, { gain_db: next }, false)}
                    />
                    <span className="w-[34px] text-right font-mono text-[9px] text-zinc-400">
                      {track.gain_db >= 0 ? "+" : ""}
                      {track.gain_db.toFixed(1)}
                    </span>
                  </div>
                  <MiniTrackMeter level={isAudible ? (trackMeters[track.track_id] ?? 0) : 0} />
                </div>

                <RotaryKnob
                  value={panVal}
                  min={-1}
                  max={1}
                  step={0.05}
                  defaultValue={0}
                  bipolar
                  size={26}
                  accentColor={isAudible ? "#22d3ee" : "#71717a"}
                  formatValue={(v) => (Math.abs(v) < 0.03 ? "C" : v < 0 ? `L${Math.round(-v * 100)}` : `R${Math.round(v * 100)}`)}
                  onDragStart={() => {
                    beforeDragRef.current = timeline;
                  }}
                  onDragEnd={() => {
                    if (beforeDragRef.current) {
                      onCommitHistory(beforeDragRef.current);
                      beforeDragRef.current = null;
                    }
                  }}
                  onChange={(next) => updateTrack(track.track_id, { pan: next }, false)}
                />
              </div>
            )}
          </div>
        );
      })}
      <div className="h-[12px]" />
    </div>
  );
}
