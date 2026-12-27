"use client";

import type { TimelineJSON, TimelineTrack } from "@voxstudio/contracts";
import { X } from "lucide-react";
import { useRef } from "react";

import { AudioFader } from "@/components/audio-ui/AudioFader";
import { ChannelMeter } from "@/components/audio-ui/LevelMeter";
import { RotaryKnob } from "@/components/audio-ui/RotaryKnob";
import type { StereoMeterReading } from "@/lib/audio-engine/WebAudioEngine";

import { DEFAULT_TRACK_GAIN, TRACK_COLORS } from "./timelineGeometry";

export function MixerDrawer({
  timeline,
  trackMeters,
  stereoMeter,
  onUpdateTimeline,
  onCommitHistory,
  onClose,
}: {
  timeline: TimelineJSON;
  trackMeters: Record<string, number>;
  stereoMeter: StereoMeterReading;
  onUpdateTimeline: (next: TimelineJSON, pushHistory?: boolean) => void;
  onCommitHistory: (beforeSnapshot: TimelineJSON) => void;
  onClose: () => void;
}) {
  const beforeDragRef = useRef<TimelineJSON | null>(null);
  const anySolo = timeline.tracks.some((t) => t.solo);

  const updateTrack = (trackId: string, patch: Partial<TimelineTrack>, push = true) => {
    onUpdateTimeline(
      {
        ...timeline,
        tracks: timeline.tracks.map((t) => (t.track_id === trackId ? { ...t, ...patch } : t)),
      },
      push,
    );
  };

  return (
    <div className="flex h-[246px] shrink-0 flex-col border-t border-[#252934] bg-[#13151a]">
      <div className="flex h-8 shrink-0 items-center justify-between border-b border-[#22252f] bg-[#17191f] px-3 text-[11px]">
        <span className="font-semibold text-zinc-200">
          调音台 Mixer <span className="ml-1.5 font-normal text-zinc-500">{timeline.tracks.length} 轨 + Master 总线</span>
        </span>
        <button type="button" onClick={onClose} className="rounded p-1 text-zinc-500 hover:bg-zinc-800 hover:text-zinc-100">
          <X className="h-3.5 w-3.5" />
        </button>
      </div>

      <div className="daw-scroll flex flex-1 items-stretch gap-1.5 overflow-x-auto px-3 py-2">
        {timeline.tracks.map((track) => {
          const accent = TRACK_COLORS[track.track_type] ?? "#0ea5e9";
          const isAudible = anySolo ? track.solo : !track.muted;
          const defGain = DEFAULT_TRACK_GAIN[track.track_type] ?? 0;

          return (
            <div
              key={track.track_id}
              style={{ borderTopColor: isAudible ? accent : "#3f3f46" }}
              className={`flex w-[98px] shrink-0 flex-col items-center justify-between rounded-lg border border-t-2 border-[#252934] bg-[#181b21] px-2 py-2 ${
                isAudible ? "" : "opacity-60"
              }`}
            >
              <span className="w-full truncate text-center text-[10px] font-medium text-zinc-200">
                {track.name}
              </span>

              <RotaryKnob
                value={track.pan ?? 0}
                min={-1}
                max={1}
                step={0.05}
                defaultValue={0}
                bipolar
                size={26}
                accentColor="#22d3ee"
                formatValue={(v) => (Math.abs(v) < 0.03 ? "C" : v < 0 ? `L${Math.round(-v * 100)}` : `R${Math.round(v * 100)}`)}
                onDragStart={() => { beforeDragRef.current = timeline; }}
                onDragEnd={() => {
                  if (beforeDragRef.current) {
                    onCommitHistory(beforeDragRef.current);
                    beforeDragRef.current = null;
                  }
                }}
                onChange={(next) => updateTrack(track.track_id, { pan: next }, false)}
              />

              <div className="flex items-center gap-1">
                <button
                  type="button"
                  onClick={() => updateTrack(track.track_id, { muted: !track.muted })}
                  className={`h-4 w-5 rounded-[3px] text-[9px] font-bold ${
                    track.muted ? "bg-rose-500 text-white" : "bg-[#222630] text-zinc-400"
                  }`}
                >
                  M
                </button>
                <button
                  type="button"
                  onClick={() => updateTrack(track.track_id, { solo: !track.solo })}
                  className={`h-4 w-5 rounded-[3px] text-[9px] font-bold ${
                    track.solo ? "bg-amber-400 text-zinc-950" : "bg-[#222630] text-zinc-400"
                  }`}
                >
                  S
                </button>
              </div>

              <div className="flex items-center justify-center gap-1.5">
                <AudioFader
                  orientation="vertical"
                  length={92}
                  showTicks
                  min={-30}
                  max={6}
                  step={0.5}
                  defaultValue={defGain}
                  value={track.gain_db}
                  accentColor={isAudible ? accent : "#71717a"}
                  onDragStart={() => { beforeDragRef.current = timeline; }}
                  onDragEnd={() => {
                    if (beforeDragRef.current) {
                      onCommitHistory(beforeDragRef.current);
                      beforeDragRef.current = null;
                    }
                  }}
                  onChange={(next) => updateTrack(track.track_id, { gain_db: next }, false)}
                />
                <ChannelMeter height={92} level={isAudible ? (trackMeters[track.track_id] ?? 0) : 0} />
              </div>

              <span className="font-mono text-[9px] text-zinc-300">
                {track.gain_db >= 0 ? "+" : ""}
                {track.gain_db.toFixed(1)} dB
              </span>
            </div>
          );
        })}

        {/* Dedicated Master Stereo Bus Strip */}
        <div className="ml-auto flex w-[118px] shrink-0 flex-col items-center justify-between rounded-lg border border-t-2 border-[#303543] border-t-rose-500 bg-[#1c1f27] px-2.5 py-2">
          <span className="text-[10px] font-bold tracking-wider text-zinc-100">MASTER</span>
          <div className="font-mono text-[9px] text-zinc-400">
            {stereoMeter.truePeakDbtp > -59 ? `${stereoMeter.truePeakDbtp.toFixed(1)} dBTP` : "-∞ dBTP"}
          </div>
          <div className="flex items-center justify-center gap-2">
            <ChannelMeter height={106} level={stereoMeter.peakL} />
            <ChannelMeter height={106} level={stereoMeter.peakR} />
          </div>
          <div className="flex w-full justify-between font-mono text-[8px] text-zinc-400">
            <span>ST {stereoMeter.shortTermLufs > -59 ? stereoMeter.shortTermLufs.toFixed(1) : "-∞"}</span>
            <span>L/R</span>
          </div>
        </div>
      </div>
    </div>
  );
}
