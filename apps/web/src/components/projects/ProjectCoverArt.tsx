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
    gradient: "linear-gradient(135deg, #07101d 0%, #0d1f36 52%, #081322 100%)",
    glow: "#22d3ee",
    accent: "#67e8f9",
    motif: "wave",
  },
  {
    id: "crimson_noir",
    label: "悬疑暗绯",
    gradient: "linear-gradient(135deg, #160c18 0%, #2a152a 52%, #0e0a16 100%)",
    glow: "#fb7185",
    accent: "#fda4af",
    motif: "orbit",
  },
  {
    id: "amber_vinyl",
    label: "黑胶暖金",
    gradient: "linear-gradient(135deg, #11131d 0%, #232433 52%, #0b1019 100%)",
    glow: "#38bdf8",
    accent: "#7dd3fc",
    motif: "vinyl",
  },
  {
    id: "emerald_aurora",
    label: "翡翠极光",
    gradient: "linear-gradient(135deg, #07171a 0%, #0f2f35 55%, #07111a 100%)",
    glow: "#34d399",
    accent: "#6ee7b7",
    motif: "bars",
  },
  {
    id: "violet_pulse",
    label: "霓虹紫脉",
    gradient: "linear-gradient(135deg, #0e1021 0%, #1d2244 55%, #0a0e1b 100%)",
    glow: "#818cf8",
    accent: "#a5b4fc",
    motif: "prism",
  },
  {
    id: "slate_studio",
    label: "录音室灰",
    gradient: "linear-gradient(135deg, #0c121e 0%, #182334 55%, #0a0f18 100%)",
    glow: "#22d3ee",
    accent: "#94a3b8",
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

function PresetMotif({ spec, banner = false }: { spec: CoverPresetSpec; banner?: boolean }) {
  const c = spec.accent;
  if (banner) {
    if (spec.motif === "wave") {
      // Crisp symmetric broadcast audio spectrum wave
      const bars = [
        4, 6, 10, 8, 16, 12, 24, 34, 20, 42, 54, 30, 62, 46, 26, 38, 18, 28,
        52, 68, 44, 22, 36, 48, 24, 14, 20, 10, 12, 6, 4,
      ];
      return (
        <svg viewBox="0 0 320 180" preserveAspectRatio="xMidYMid slice" className="h-full w-full">
          <defs>
            <linearGradient id={`wave-${spec.id}`} x1="0" y1="0" x2="0" y2="1">
              <stop offset="0%" stopColor={c} stopOpacity="0.95" />
              <stop offset="50%" stopColor={spec.glow} stopOpacity="0.7" />
              <stop offset="100%" stopColor={c} stopOpacity="0.95" />
            </linearGradient>
          </defs>
          <line x1="0" y1="90" x2="320" y2="90" stroke={spec.glow} strokeOpacity="0.22" strokeWidth="1" />
          <line x1="0" y1="54" x2="320" y2="54" stroke={c} strokeOpacity="0.06" strokeWidth="1" />
          <line x1="0" y1="126" x2="320" y2="126" stroke={c} strokeOpacity="0.06" strokeWidth="1" />
          {bars.map((h, i) => (
            <rect
              key={i}
              x={22 + i * 9}
              y={90 - h}
              width="3.2"
              height={h * 2}
              rx="1.6"
              fill={`url(#wave-${spec.id})`}
              fillOpacity={0.38 + (h / 68) * 0.58}
            />
          ))}
        </svg>
      );
    }
    if (spec.motif === "vinyl" || spec.motif === "orbit") {
      // Radar sonar concentric rings with sweep crosshair
      return (
        <svg viewBox="0 0 320 180" preserveAspectRatio="xMidYMid slice" className="h-full w-full">
          <circle cx="160" cy="90" r="105" fill="none" stroke={c} strokeOpacity="0.12" strokeWidth="1" />
          <circle cx="160" cy="90" r="80" fill="none" stroke={c} strokeOpacity="0.18" strokeWidth="1" />
          <circle cx="160" cy="90" r="56" fill="none" stroke={spec.glow} strokeOpacity="0.28" strokeWidth="1.2" />
          <circle cx="160" cy="90" r="34" fill="none" stroke={spec.glow} strokeOpacity="0.4" strokeWidth="1.2" strokeDasharray="6 5" />
          <line x1="160" y1="0" x2="160" y2="180" stroke={c} strokeOpacity="0.1" strokeWidth="1" />
          <line x1="40" y1="90" x2="280" y2="90" stroke={c} strokeOpacity="0.1" strokeWidth="1" />
          <line x1="160" y1="90" x2="232" y2="38" stroke={spec.glow} strokeOpacity="0.7" strokeWidth="1.4" />
          <circle cx="204" cy="58" r="3.5" fill={spec.glow} fillOpacity="0.9" />
          <circle cx="160" cy="90" r="6" fill={spec.glow} fillOpacity="0.25" stroke={spec.glow} strokeWidth="1.5" />
          <circle cx="160" cy="90" r="2.2" fill={c} />
        </svg>
      );
    }
    if (spec.motif === "bars") {
      // Dual radio transmission towers with broadcast signal arcs
      return (
        <svg viewBox="0 0 320 180" preserveAspectRatio="xMidYMid slice" className="h-full w-full">
          <path d="M0,148 Q90,122 160,136 T320,124 L320,180 L0,180 Z" fill="#050c14" fillOpacity="0.82" />
          <g stroke={c} strokeOpacity="0.38" strokeWidth="1.1" fill="none">
            <path d="M98,144 L112,62 L126,144" />
            <line x1="103" y1="118" x2="121" y2="118" />
            <line x1="106" y1="96" x2="118" y2="96" />
            <line x1="109" y1="78" x2="115" y2="78" />
            <path d="M214,138 L224,78 L234,138" />
            <line x1="217" y1="114" x2="231" y2="114" />
            <line x1="220" y1="95" x2="228" y2="95" />
          </g>
          <circle cx="112" cy="58" r="3" fill={spec.glow} />
          <circle cx="112" cy="58" r="14" fill="none" stroke={spec.glow} strokeOpacity="0.55" strokeWidth="1.2" strokeDasharray="16 8" />
          <circle cx="112" cy="58" r="28" fill="none" stroke={c} strokeOpacity="0.3" strokeWidth="1" strokeDasharray="24 14" />
          <circle cx="224" cy="74" r="2.4" fill={c} fillOpacity="0.85" />
          <circle cx="224" cy="74" r="14" fill="none" stroke={c} strokeOpacity="0.32" strokeWidth="1" strokeDasharray="12 10" />
        </svg>
      );
    }
    // prism / grid: frequency constellation & antenna silhouette
    return (
      <svg viewBox="0 0 320 180" preserveAspectRatio="xMidYMid slice" className="h-full w-full">
        <g stroke={c} strokeOpacity="0.18" strokeWidth="1">
          <line x1="36" y1="44" x2="116" y2="78" />
          <line x1="116" y1="78" x2="208" y2="38" />
          <line x1="208" y1="38" x2="288" y2="92" />
          <line x1="116" y1="78" x2="164" y2="132" />
          <line x1="208" y1="38" x2="164" y2="132" />
          <line x1="164" y1="132" x2="288" y2="92" />
          <line x1="36" y1="44" x2="88" y2="146" />
          <line x1="88" y1="146" x2="164" y2="132" />
        </g>
        <g stroke={spec.glow} strokeOpacity="0.65" strokeWidth="1.4" fill="none">
          <line x1="94" y1="170" x2="112" y2="108" />
          <line x1="78" y1="118" x2="146" y2="96" />
          <line x1="88" y1="104" x2="96" y2="128" />
          <line x1="112" y1="94" x2="120" y2="118" />
          <line x1="136" y1="84" x2="144" y2="108" />
        </g>
        {[[36, 44], [116, 78], [208, 38], [288, 92], [164, 132], [88, 146]].map(([cx, cy], i) => (
          <circle key={i} cx={cx} cy={cy} r={i % 2 === 0 ? 2.5 : 3.2} fill={i === 1 ? spec.glow : c} fillOpacity="0.7" />
        ))}
      </svg>
    );
  }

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
  size?: "sm" | "lg" | "swatch" | "banner";
  showModeBadge?: boolean;
  editable?: boolean;
  onUploadCover?: (file: File) => void;
}) {
  const [imgFailed, setImgFailed] = useState(false);
  const inputRef = useRef<HTMLInputElement | null>(null);
  const preset = resolveCoverPreset(projectId, coverPreset);

  const isBanner = size === "banner";
  const dims =
    size === "banner"
      ? "aspect-[16/9] w-full rounded-none border-0 border-b border-[#1e293b]"
      : size === "lg"
        ? "h-28 w-28 rounded-2xl border border-white/10 shadow-lg"
        : size === "swatch"
          ? "h-12 w-full rounded-lg border border-white/10 shadow-lg"
          : "h-16 w-16 rounded-xl border border-white/10 shadow-lg";

  const showImg = Boolean(coverUrl) && !imgFailed;

  return (
    <div
      className={`group relative shrink-0 overflow-hidden ${dims}`}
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
              background: `radial-gradient(circle at ${isBanner ? "50% 42%" : "30% 25%"}, ${preset.glow}30, transparent 70%)`,
            }}
          />
          <PresetMotif spec={preset} banner={isBanner} />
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
