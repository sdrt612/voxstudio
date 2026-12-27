"use client";

import type { ProjectMode } from "@voxstudio/contracts";
import { BookOpen, Camera, Clapperboard, Mic, Radio } from "lucide-react";
import { useRef, useState } from "react";

export interface CoverPresetSpec {
  id: string;
  label: string;
  gradient: string;
  glow: string;
  accent: string;
  motif: "wave" | "vinyl" | "bars" | "orbit" | "grid" | "prism";
}

export const COVER_PRESETS: readonly CoverPresetSpec[] = [
  {
    id: "midnight_wave",
    label: "午夜声波",
    gradient: "linear-gradient(135deg, #0c192c 0%, #16324f 52%, #0d2137 100%)",
    glow: "#38bdf8",
    accent: "#7dd3fc",
    motif: "wave",
  },
  {
    id: "crimson_noir",
    label: "悬疑暗绯",
    gradient: "linear-gradient(135deg, #241016 0%, #4b1826 52%, #190d14 100%)",
    glow: "#fb7185",
    accent: "#fda4af",
    motif: "orbit",
  },
  {
    id: "amber_vinyl",
    label: "黑胶暖金",
    gradient: "linear-gradient(135deg, #23190c 0%, #4e3413 55%, #18120b 100%)",
    glow: "#f59e0b",
    accent: "#fcd34d",
    motif: "vinyl",
  },
  {
    id: "emerald_aurora",
    label: "翡翠极光",
    gradient: "linear-gradient(135deg, #09201c 0%, #13443a 55%, #0c191a 100%)",
    glow: "#34d399",
    accent: "#6ee7b7",
    motif: "bars",
  },
  {
    id: "violet_pulse",
    label: "霓虹紫脉",
    gradient: "linear-gradient(135deg, #1b1130 0%, #3a1f66 55%, #130d21 100%)",
    glow: "#a78bfa",
    accent: "#ddd6fe",
    motif: "prism",
  },
  {
    id: "slate_studio",
    label: "录音室灰",
    gradient: "linear-gradient(135deg, #171b24 0%, #2b3240 55%, #12151c 100%)",
    glow: "#94a3b8",
    accent: "#e2e8f0",
    motif: "grid",
  },
] as const;

export function resolveCoverPreset(projectId: string, presetId?: string | null): CoverPresetSpec {
  if (presetId) {
    const found = COVER_PRESETS.find((p) => p.id === presetId);
    if (found) return found;
  }
  let hash = 0;
  for (let i = 0; i < projectId.length; i++) {
    hash = (hash * 31 + projectId.charCodeAt(i)) >>> 0;
  }
  return COVER_PRESETS[hash % COVER_PRESETS.length]!;
}

function PresetMotif({ spec }: { spec: CoverPresetSpec }) {
  const c = spec.accent;
  if (spec.motif === "vinyl") {
    return (
      <svg viewBox="0 0 100 100" className="h-full w-full opacity-75">
        <circle cx="50" cy="50" r="36" fill="none" stroke={c} strokeOpacity="0.28" strokeWidth="1.5" />
        <circle cx="50" cy="50" r="27" fill="none" stroke={c} strokeOpacity="0.22" strokeWidth="1" />
        <circle cx="50" cy="50" r="18" fill="none" stroke={c} strokeOpacity="0.35" strokeWidth="1.5" />
        <circle cx="50" cy="50" r="8" fill={spec.glow} fillOpacity="0.4" />
        <circle cx="50" cy="50" r="2.8" fill="#0d0f13" />
      </svg>
    );
  }
  if (spec.motif === "orbit") {
    return (
      <svg viewBox="0 0 100 100" className="h-full w-full opacity-80">
        <circle cx="50" cy="50" r="30" fill="none" stroke={c} strokeOpacity="0.32" strokeWidth="1.2" strokeDasharray="4 4" />
        <ellipse cx="50" cy="50" rx="38" ry="16" transform="rotate(-28 50 50)" fill="none" stroke={spec.glow} strokeOpacity="0.5" strokeWidth="1.5" />
        <ellipse cx="50" cy="50" rx="38" ry="16" transform="rotate(34 50 50)" fill="none" stroke={c} strokeOpacity="0.25" strokeWidth="1.2" />
        <circle cx="50" cy="50" r="6" fill={spec.glow} fillOpacity="0.65" />
      </svg>
    );
  }
  if (spec.motif === "bars") {
    const heights = [20, 42, 60, 34, 72, 50, 64, 28, 46];
    return (
      <svg viewBox="0 0 100 100" className="h-full w-full opacity-85">
        {heights.map((h, i) => (
          <rect
            key={i}
            x={13 + i * 8.6}
            y={50 - h / 2}
            width="4.8"
            height={h}
            rx="2.4"
            fill={i % 2 === 0 ? spec.glow : c}
            fillOpacity={i === 4 ? 0.9 : 0.55}
          />
        ))}
      </svg>
    );
  }
  if (spec.motif === "prism") {
    return (
      <svg viewBox="0 0 100 100" className="h-full w-full opacity-80">
        <polygon points="50,14 82,72 18,72" fill={spec.glow} fillOpacity="0.18" stroke={c} strokeOpacity="0.6" strokeWidth="1.5" />
        <polygon points="50,28 70,66 30,66" fill="none" stroke={spec.glow} strokeOpacity="0.55" strokeWidth="1.2" />
        <line x1="12" y1="54" x2="88" y2="54" stroke={c} strokeOpacity="0.35" strokeWidth="1" />
      </svg>
    );
  }
  if (spec.motif === "grid") {
    return (
      <svg viewBox="0 0 100 100" className="h-full w-full opacity-70">
        {[24, 42, 60, 78].map((pos) => (
          <g key={pos}>
            <line x1={pos} y1="16" x2={pos} y2="84" stroke={c} strokeOpacity="0.18" strokeWidth="1" />
            <line x1="16" y1={pos} x2="84" y2={pos} stroke={c} strokeOpacity="0.18" strokeWidth="1" />
          </g>
        ))}
        <circle cx="50" cy="50" r="16" fill={spec.glow} fillOpacity="0.22" stroke={c} strokeOpacity="0.55" strokeWidth="1.5" />
        <circle cx="50" cy="50" r="5" fill={c} fillOpacity="0.7" />
      </svg>
    );
  }
  return (
    <svg viewBox="0 0 100 100" className="h-full w-full opacity-85">
      <path d="M 6 52 Q 20 22, 34 52 T 62 52 T 94 52" fill="none" stroke={spec.glow} strokeWidth="2.6" strokeOpacity="0.75" />
      <path d="M 6 52 Q 20 76, 34 52 T 62 52 T 94 52" fill="none" stroke={c} strokeWidth="1.6" strokeOpacity="0.5" />
      <path d="M 6 52 Q 26 36, 50 52 T 94 52" fill="none" stroke={c} strokeWidth="1.2" strokeOpacity="0.35" />
    </svg>
  );
}

function ModeIcon({ mode, className }: { mode: ProjectMode; className?: string }) {
  if (mode === "audiobook") return <BookOpen className={className} />;
  if (mode === "video_dubbing") return <Clapperboard className={className} />;
  if (mode === "radio_program") return <Mic className={className} />;
  return <Radio className={className} />;
}

export function ProjectCoverArt({
  projectId,
  title,
  mode,
  coverUrl,
  coverPreset,
  size = "sm",
  showModeBadge = false,
  editable = false,
  onUploadCover,
}: {
  projectId: string;
  title: string;
  mode: ProjectMode;
  coverUrl?: string | null;
  coverPreset?: string | null;
  size?: "sm" | "lg" | "swatch";
  showModeBadge?: boolean;
  editable?: boolean;
  onUploadCover?: (file: File) => void;
}) {
  const [imgFailed, setImgFailed] = useState(false);
  const inputRef = useRef<HTMLInputElement | null>(null);
  const preset = resolveCoverPreset(projectId, coverPreset);

  const dims =
    size === "lg"
      ? "h-28 w-28 rounded-2xl"
      : size === "swatch"
        ? "h-12 w-full rounded-lg"
        : "h-16 w-16 rounded-xl";

  const showImg = Boolean(coverUrl) && !imgFailed;

  return (
    <div
      className={`group relative shrink-0 overflow-hidden border border-white/10 shadow-lg ${dims}`}
      style={showImg ? undefined : { background: preset.gradient }}
    >
      {showImg ? (
        <img
          src={coverUrl!}
          alt={title}
          onError={() => setImgFailed(true)}
          className="h-full w-full object-cover"
        />
      ) : (
        <>
          <div
            className="pointer-events-none absolute inset-0"
            style={{
              background: `radial-gradient(circle at 30% 25%, ${preset.glow}38, transparent 68%)`,
            }}
          />
          <PresetMotif spec={preset} />
        </>
      )}

      {showModeBadge && (
        <span
          className="absolute bottom-1 right-1 flex h-5 w-5 items-center justify-center rounded-md border border-white/15 bg-black/70 text-zinc-100 backdrop-blur"
          title={
            mode === "audiobook"
              ? "有声小说"
              : mode === "video_dubbing"
                ? "视频配音"
                : mode === "radio_program"
                  ? "普通广播节目"
                  : "精品广播剧"
          }
        >
          <ModeIcon mode={mode} className="h-2.5 w-2.5" />
        </span>
      )}

      {editable && onUploadCover && (
        <>
          <button
            type="button"
            onClick={(e) => {
              e.stopPropagation();
              inputRef.current?.click();
            }}
            className="absolute inset-0 flex flex-col items-center justify-center gap-1 bg-black/60 text-[11px] font-medium text-white opacity-0 backdrop-blur-[2px] transition-opacity group-hover:opacity-100"
          >
            <Camera className="h-5 w-5" />
            <span>更换封面</span>
          </button>
          <input
            ref={inputRef}
            type="file"
            accept="image/png,image/jpeg,image/webp,image/gif"
            className="hidden"
            onChange={(e) => {
              const f = e.target.files?.[0];
              if (f) onUploadCover(f);
              e.target.value = "";
            }}
          />
        </>
      )}
    </div>
  );
}
