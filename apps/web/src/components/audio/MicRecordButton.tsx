"use client";

import type { AssetKind, MediaAsset } from "@voxstudio/contracts";
import { Loader2, Mic, Square } from "lucide-react";
import { useEffect, useRef, useState } from "react";

import { api } from "@/lib/api";
import { MicRecorder } from "@/lib/audio-engine/micRecorder";

function fmtSec(sec: number): string {
  const s = Math.max(0, Math.floor(sec));
  return `${String(Math.floor(s / 60)).padStart(2, "0")}:${String(s % 60).padStart(2, "0")}`;
}

export function MicRecordButton({
  kind = "dialogue_take",
  projectId,
  defaultName = "真人直录",
  label = "直录",
  compact = true,
  onRecorded,
  onError,
}: {
  kind?: AssetKind;
  projectId?: string | null;
  defaultName?: string;
  label?: string;
  compact?: boolean;
  onRecorded: (asset: MediaAsset) => void;
  onError?: (message: string) => void;
}) {
  const recorderRef = useRef<MicRecorder | null>(null);
  const [state, setState] = useState<"idle" | "recording" | "uploading">("idle");
  const [level, setLevel] = useState(0);
  const [elapsed, setElapsed] = useState(0);

  useEffect(() => {
    return () => {
      if (recorderRef.current) {
        void recorderRef.current.stop().catch(() => undefined);
        recorderRef.current = null;
      }
    };
  }, []);

  const handleToggle = async () => {
    if (state === "uploading") return;
    if (state === "idle") {
      try {
        const rec = new MicRecorder();
        recorderRef.current = rec;
        setElapsed(0);
        setLevel(0);
        await rec.start((rms, sec) => {
          setLevel(rms);
          setElapsed(sec);
        });
        setState("recording");
      } catch (err) {
        recorderRef.current = null;
        onError?.(err instanceof Error ? err.message : "无法开启麦克风");
      }
      return;
    }

    const rec = recorderRef.current;
    recorderRef.current = null;
    if (!rec) return;
    setState("uploading");
    try {
      const { blob } = await rec.stop();
      const stamp = new Date().toISOString().replace(/[:.]/g, "-").slice(11, 19);
      const filename = `${defaultName}_${stamp}.wav`;
      const fd = new FormData();
      fd.append("file", blob, filename);
      fd.append("name", `${defaultName} ${stamp}`);
      fd.append("kind", kind);
      if (projectId) fd.append("project_id", projectId);
      const asset = await api.uploadMediaFile(fd);
      onRecorded(asset);
    } catch (err) {
      onError?.(err instanceof Error ? err.message : "录音上传入库失败");
    } finally {
      setState("idle");
      setLevel(0);
      setElapsed(0);
    }
  };

  if (state === "recording") {
    return (
      <button
        type="button"
        onClick={() => void handleToggle()}
        className="inline-flex items-center gap-1.5 rounded-md border border-rose-500/60 bg-rose-500/20 px-2 py-0.5 text-[10px] font-medium text-rose-100 shadow-[0_0_10px_rgba(244,63,94,0.3)]"
        title="点击停止并自动 48kHz WAV 入库 RustFS"
      >
        <span className="h-2 w-2 animate-pulse rounded-full bg-rose-400" />
        <span className="font-mono">{fmtSec(elapsed)}</span>
        <span className="h-1.5 w-8 overflow-hidden rounded-full bg-black/50">
          <span
            className="block h-full bg-emerald-400 transition-[width] duration-75"
            style={{ width: `${Math.max(4, Math.round(level * 100))}%` }}
          />
        </span>
        <Square className="h-2.5 w-2.5 fill-current" />
        <span>停止</span>
      </button>
    );
  }

  return (
    <button
      type="button"
      disabled={state === "uploading"}
      onClick={() => void handleToggle()}
      className={`inline-flex items-center gap-1 rounded border border-rose-500/35 bg-rose-500/10 font-medium text-rose-200 transition hover:border-rose-400 hover:bg-rose-500/20 disabled:opacity-50 ${
        compact ? "px-1.5 py-0.5 text-[10px]" : "h-7 px-2.5 text-[11px]"
      }`}
      title="使用浏览器麦克风直录 48kHz WAV 并入库 RustFS"
    >
      {state === "uploading" ? (
        <Loader2 className="h-3 w-3 animate-spin" />
      ) : (
        <Mic className="h-3 w-3" />
      )}
      <span>{state === "uploading" ? "入库中..." : label}</span>
    </button>
  );
}
