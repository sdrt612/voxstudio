"use client";

import {
  Activity,
  AudioLines,
  ClipboardCheck,
  FileText,
  FolderKanban,
  Library,
  Pause,
  Play,
  PlugZap,
  SlidersHorizontal,
  Volume2,
  Workflow,
  X,
} from "lucide-react";
import Link from "next/link";
import { usePathname } from "next/navigation";
import { useEffect, useRef, useState } from "react";

import { api, getPreviewAudioUrl, type HealthResponse } from "@/lib/api";
import { useVoxStore } from "@/lib/store";

const NAV_ITEMS = [
  { href: "/", label: "项目管理", desc: "三模式与版本快照", icon: FolderKanban },
  { href: "/script", label: "剧本工作台", desc: "文音联动与ASR质检", icon: FileText },
  { href: "/canvas", label: "无限画布", desc: "导演板与多Take盲听", icon: Workflow },
  { href: "/timeline", label: "多轨时间轴", desc: "磁吸精剪与特效机架", icon: SlidersHorizontal },
  { href: "/review", label: "三审三校", desc: "打点审片 · Agent · 计量", icon: ClipboardCheck },
  { href: "/assets", label: "资产库", desc: "声音确权与曲库音效", icon: Library },
  { href: "/plugins", label: "插件中心", desc: "6大能力热插拔配置", icon: PlugZap },
] as const;

export function AppShell({ children }: { children: React.ReactNode }) {
  const pathname = usePathname();
  const [health, setHealth] = useState<HealthResponse | null>(null);
  const audioRef = useRef<HTMLAudioElement | null>(null);
  const { playingAssetId, playingTitle, isPlaying, playRequestNonce, setIsPlaying, stopAudio } =
    useVoxStore();

  useEffect(() => {
    let active = true;
    const poll = () => {
      api
        .getHealth()
        .then((res) => {
          if (active) setHealth(res);
        })
        .catch(() => {
          if (active) setHealth(null);
        });
    };
    poll();
    const timer = window.setInterval(poll, 30000);
    return () => {
      active = false;
      window.clearInterval(timer);
    };
  }, []);

  useEffect(() => {
    const el = audioRef.current;
    if (!el || !playingAssetId) return;
    el.src = getPreviewAudioUrl(playingAssetId);
    el.play()
      .then(() => setIsPlaying(true))
      .catch(() => setIsPlaying(false));
  }, [playingAssetId, playRequestNonce, setIsPlaying]);

  const togglePlay = () => {
    const el = audioRef.current;
    if (!el || !playingAssetId) return;
    if (el.paused) {
      el.play()
        .then(() => setIsPlaying(true))
        .catch(() => setIsPlaying(false));
    } else {
      el.pause();
      setIsPlaying(false);
    }
  };

  return (
    <div className="flex min-h-screen bg-studio-bg text-slate-100">
      <audio
        ref={audioRef}
        onEnded={() => setIsPlaying(false)}
        onPause={() => setIsPlaying(false)}
        onPlay={() => setIsPlaying(true)}
        className="hidden"
      />

      {/* Sidebar */}
      <aside className="flex w-64 shrink-0 flex-col border-r border-studio-border bg-studio-panel">
        <div className="flex items-center gap-3 border-b border-studio-border px-5 py-4">
          <div className="flex h-9 w-9 items-center justify-center rounded-lg bg-studio-accent/15 text-studio-accent ring-1 ring-studio-accent/40">
            <AudioLines className="h-5 w-5" />
          </div>
          <div>
            <div className="text-base font-semibold tracking-tight text-white">VoxStudio</div>
            <div className="text-[11px] text-slate-400">广电级插件化声音平台</div>
          </div>
        </div>

        <nav className="flex-1 space-y-1 p-3">
          {NAV_ITEMS.map((item) => {
            const Icon = item.icon;
            const active =
              item.href === "/" ? pathname === "/" : pathname.startsWith(item.href);
            return (
              <Link
                key={item.href}
                href={item.href}
                className={`flex items-start gap-3 rounded-lg px-3 py-2.5 transition ${
                  active
                    ? "bg-studio-accent/15 text-studio-accent ring-1 ring-studio-accent/35"
                    : "text-slate-300 hover:bg-studio-surface hover:text-white"
                }`}
              >
                <Icon className="mt-0.5 h-4 w-4 shrink-0" />
                <div>
                  <div className="text-sm font-medium">{item.label}</div>
                  <div className="text-[11px] text-slate-400">{item.desc}</div>
                </div>
              </Link>
            );
          })}
        </nav>

        <div className="border-t border-studio-border p-4 text-xs text-slate-400">
          <div className="mb-1.5 flex items-center gap-1.5 font-medium text-slate-300">
            <Activity className="h-3.5 w-3.5 text-studio-emerald" />
            <span>双流隔离 · 零 GPU 底座</span>
          </div>
          <p className="leading-relaxed">
            浏览器试听仅拉取 <code className="text-studio-accent">preview.opus</code> 与{" "}
            <code className="text-studio-amber">peaks.json</code>，无损母带留存 RustFS。
          </p>
        </div>
      </aside>

      {/* Main Content */}
      <div className="flex min-w-0 flex-1 flex-col">
        <header className="sticky top-0 z-20 flex h-14 items-center justify-between border-b border-studio-border bg-studio-panel/85 px-6 backdrop-blur">
          <div className="flex items-center gap-3">
            <span
              className={`inline-flex items-center gap-1.5 rounded-full px-2.5 py-1 text-xs font-medium ring-1 ${
                health?.status === "ok"
                  ? "bg-emerald-500/10 text-emerald-300 ring-emerald-500/30"
                  : "bg-amber-500/10 text-amber-300 ring-amber-500/30"
              }`}
            >
              <span
                className={`h-1.5 w-1.5 rounded-full ${
                  health?.status === "ok" ? "bg-emerald-400" : "bg-amber-400"
                }`}
              />
              {health?.status === "ok" ? "后端服务在线" : "正在连接 API..."}
            </span>
            {health && (
              <div className="hidden items-center gap-2 text-[11px] text-slate-400 md:flex">
                <span>PG16: {health.components["database"]?.status ?? "?"}</span>
                <span>·</span>
                <span>Valkey: {health.components["valkey"]?.status ?? "?"}</span>
                <span>·</span>
                <span>RustFS: {health.components["rustfs"]?.status ?? "?"}</span>
              </div>
            )}
          </div>

          {playingAssetId ? (
            <div className="flex items-center gap-2 rounded-full border border-studio-accent/40 bg-studio-surface px-3 py-1">
              <Volume2 className="h-3.5 w-3.5 text-studio-accent" />
              <span className="max-w-44 truncate text-xs text-slate-200">
                {playingTitle ?? playingAssetId}
              </span>
              <span className="rounded bg-studio-accent/15 px-1.5 py-0.5 text-[10px] text-studio-accent">
                Opus
              </span>
              <button
                type="button"
                onClick={togglePlay}
                className="rounded p-1 text-slate-200 hover:bg-slate-700"
                title={isPlaying ? "暂停" : "播放"}
              >
                {isPlaying ? <Pause className="h-3.5 w-3.5" /> : <Play className="h-3.5 w-3.5" />}
              </button>
              <button
                type="button"
                onClick={() => {
                  audioRef.current?.pause();
                  stopAudio();
                }}
                className="rounded p-1 text-slate-400 hover:bg-slate-700 hover:text-white"
                title="关闭试听"
              >
                <X className="h-3.5 w-3.5" />
              </button>
            </div>
          ) : (
            <div className="text-xs text-slate-500">Phase 4 · 完整广电工作台</div>
          )}
        </header>

        <main className="flex-1 p-6">{children}</main>
      </div>
    </div>
  );
}
