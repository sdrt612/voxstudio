"use client";

import {
  AudioLines,
  BookMarked,
  ClipboardCheck,
  FileText,
  FolderKanban,
  Library,
  LogOut,
  PanelLeftClose,
  PanelLeftOpen,
  Pause,
  Play,
  PlugZap,
  ShieldCheck,
  SlidersHorizontal,
  User,
  Volume2,
  Workflow,
  X,
} from "lucide-react";
import Link from "next/link";
import { usePathname } from "next/navigation";
import { useEffect, useRef, useState } from "react";

import {
  api,
  getAuthToken,
  getPreviewAudioUrl,
  setAuthToken,
  type AuthUserDTO,
  type HealthResponse,
} from "@/lib/api";
import { useVoxStore } from "@/lib/store";

const SIDEBAR_STORAGE_KEY = "voxstudio.sidebar.expanded";

const LINKED_ROUTES = new Set(["/script", "/canvas", "/timeline", "/review"]);

const NAV_ITEMS = [
  { href: "/", label: "项目管理", desc: "四模式与版本快照", icon: FolderKanban },
  { href: "/script", label: "剧本工作台", desc: "文音联动与ASR质检", icon: FileText },
  { href: "/canvas", label: "无限画布", desc: "导演板与多Take盲听", icon: Workflow },
  { href: "/timeline", label: "多轨时间轴", desc: "磁吸精剪与特效机架", icon: SlidersHorizontal },
  { href: "/review", label: "三审三校", desc: "打点审片 · Agent · 计量", icon: ClipboardCheck },
  { href: "/assets", label: "资产库", desc: "声音确权与曲库音效", icon: Library },
  { href: "/prompts", label: "提示词与 Skill", desc: "三层 Prompt · 创作经验库", icon: BookMarked },
  { href: "/plugins", label: "插件中心", desc: "6大能力热插拔配置", icon: PlugZap },
] as const;

export function AppShell({ children }: { children: React.ReactNode }) {
  const pathname = usePathname();
  const [sidebarExpanded, setSidebarExpanded] = useState(false);
  const [health, setHealth] = useState<HealthResponse | null>(null);
  const [authUser, setAuthUser] = useState<AuthUserDTO | null>(null);
  const [loginOpen, setLoginOpen] = useState(false);
  const [authUsername, setAuthUsername] = useState("admin");
  const [authPassword, setAuthPassword] = useState("");
  const [authError, setAuthError] = useState<string | null>(null);
  const audioRef = useRef<HTMLAudioElement | null>(null);
  const {
    activeProjectId,
    activeEpisodeId,
    hydrateActiveSelection,
    playingAssetId,
    playingTitle,
    isPlaying,
    playRequestNonce,
    setIsPlaying,
    stopAudio,
  } = useVoxStore();

  useEffect(() => {
    hydrateActiveSelection();
  }, [hydrateActiveSelection]);

  const buildNavHref = (baseHref: string) => {
    if (!LINKED_ROUTES.has(baseHref) || !activeProjectId) return baseHref;
    const qs = new URLSearchParams();
    qs.set("projectId", activeProjectId);
    if (activeEpisodeId) qs.set("episodeId", activeEpisodeId);
    return `${baseHref}?${qs.toString()}`;
  };

  const isFullBleed = pathname.startsWith("/timeline") || pathname.startsWith("/canvas");

  useEffect(() => {
    if (isFullBleed) {
      setSidebarExpanded(false);
      return;
    }
    try {
      setSidebarExpanded(window.localStorage.getItem(SIDEBAR_STORAGE_KEY) === "1");
    } catch {
      // Ignore storage access errors in restricted contexts
    }
  }, [isFullBleed, pathname]);

  const toggleSidebar = () => {
    setSidebarExpanded((prev) => {
      const next = !prev;
      try {
        window.localStorage.setItem(SIDEBAR_STORAGE_KEY, next ? "1" : "0");
      } catch {
        // Ignore storage write errors
      }
      return next;
    });
  };

  useEffect(() => {
    if (getAuthToken()) {
      api.me().then(setAuthUser).catch(() => setAuthToken(null));
    }
  }, []);

  const handleLogin = async (e: React.FormEvent) => {
    e.preventDefault();
    setAuthError(null);
    try {
      const res = await api.login(authUsername, authPassword);
      setAuthToken(res.access_token);
      setAuthUser(res.user);
      setLoginOpen(false);
      setAuthPassword("");
    } catch (err) {
      setAuthError(err instanceof Error ? err.message : "登录失败");
    }
  };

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

  const healthOk = health?.status === "ok";
  const healthTooltip = healthOk
    ? `API 在线 · PG16:${health.components["database"]?.status ?? "?"} · Valkey:${health.components["valkey"]?.status ?? "?"} · RustFS:${health.components["rustfs"]?.status ?? "?"}`
    : "正在连接后端 API...";

  return (
    <div className="flex h-dvh min-h-0 overflow-hidden bg-[#0e0f12] text-zinc-100">
      <audio
        ref={audioRef}
        onEnded={() => setIsPlaying(false)}
        onPause={() => setIsPlaying(false)}
        onPlay={() => setIsPlaying(true)}
        className="hidden"
      />

      {/* Unified Collapsible / Expandable Neutral-Graphite Studio Sidebar */}
      <aside
        className={`relative z-40 flex shrink-0 flex-col border-r border-[#22252f] bg-[#111317] transition-[width] duration-200 ease-out ${
          sidebarExpanded ? "w-[220px]" : "w-[52px]"
        }`}
      >
        {/* Brand Header + Toggle */}
        {sidebarExpanded ? (
          <div className="flex items-center justify-between gap-2 border-b border-[#22252f]/80 px-3 py-2.5">
            <Link href="/" className="flex min-w-0 items-center gap-2.5">
              <span className="flex h-8 w-8 shrink-0 items-center justify-center rounded-lg bg-sky-500/15 text-sky-400 ring-1 ring-sky-500/35">
                <AudioLines className="h-4 w-4" />
              </span>
              <span className="min-w-0">
                <span className="block truncate text-sm font-semibold tracking-tight text-zinc-100">
                  VoxStudio
                </span>
                <span className="block truncate text-[10px] text-zinc-500">
                  广电声音创作台
                </span>
              </span>
            </Link>
            <button
              type="button"
              onClick={toggleSidebar}
              aria-label="收起侧边栏"
              title="收起侧边栏"
              className="flex h-7 w-7 shrink-0 items-center justify-center rounded-md text-zinc-400 transition hover:bg-[#1e2129] hover:text-zinc-100"
            >
              <PanelLeftClose className="h-4 w-4" />
            </button>
          </div>
        ) : (
          <div className="flex flex-col items-center gap-2 border-b border-[#22252f]/60 py-2.5">
            <Link
              href="/"
              className="flex h-8 w-8 items-center justify-center rounded-lg bg-sky-500/15 text-sky-400 ring-1 ring-sky-500/35 transition hover:bg-sky-500/25"
              title="VoxStudio 工作台"
            >
              <AudioLines className="h-4 w-4" />
            </Link>
            <button
              type="button"
              onClick={toggleSidebar}
              aria-label="展开侧边栏"
              title="展开侧边栏"
              className="flex h-7 w-7 items-center justify-center rounded-md text-zinc-500 transition hover:bg-zinc-800/70 hover:text-zinc-200"
            >
              <PanelLeftOpen className="h-3.5 w-3.5" />
            </button>
          </div>
        )}

        {/* Navigation Links */}
        <nav
          className={`flex flex-1 flex-col gap-1 py-2.5 ${
            sidebarExpanded ? "px-2.5" : "items-center"
          }`}
        >
          {NAV_ITEMS.map((item) => {
            const Icon = item.icon;
            const active =
              item.href === "/" ? pathname === "/" : pathname.startsWith(item.href);
            const targetHref = buildNavHref(item.href);

            if (sidebarExpanded) {
              return (
                <Link
                  key={item.href}
                  href={targetHref}
                  className={`flex items-center gap-2.5 rounded-lg px-2.5 py-2 transition ${
                    active
                      ? "bg-zinc-100/10 text-sky-400 ring-1 ring-sky-400/35"
                      : "text-zinc-400 hover:bg-zinc-800/60 hover:text-zinc-100"
                  }`}
                >
                  <Icon className="h-4 w-4 shrink-0" />
                  <span className="min-w-0 flex-1">
                    <span className="block whitespace-nowrap text-xs font-medium leading-tight">
                      {item.label}
                    </span>
                    <span className="block truncate text-[10px] text-zinc-500">
                      {item.desc}
                    </span>
                  </span>
                </Link>
              );
            }

            return (
              <Link
                key={item.href}
                href={targetHref}
                className={`group relative flex h-9 w-9 items-center justify-center rounded-lg transition ${
                  active
                    ? "bg-zinc-100/12 text-sky-400 ring-1 ring-sky-400/35"
                    : "text-zinc-500 hover:bg-zinc-800/70 hover:text-zinc-200"
                }`}
              >
                <Icon className="h-4 w-4" />
                <span className="pointer-events-none absolute left-[46px] top-1/2 z-50 -translate-y-1/2 whitespace-nowrap rounded-md border border-[#2b2f3b] bg-[#1a1d24] px-2.5 py-1 text-[11px] font-medium text-zinc-100 opacity-0 shadow-xl transition-opacity group-hover:opacity-100">
                  {item.label}
                  <span className="ml-1.5 text-[10px] font-normal text-zinc-400">
                    {item.desc}
                  </span>
                </span>
              </Link>
            );
          })}
        </nav>

        {/* Footer: Service Health + Auth/RBAC */}
        {sidebarExpanded ? (
          <div className="space-y-2 border-t border-[#22252f]/80 p-2.5">
            <div
              className="flex items-center justify-between gap-2 rounded-lg border border-[#252934] bg-[#14161b] px-2.5 py-1.5 text-[10px]"
              title={healthTooltip}
            >
              <span className="flex items-center gap-1.5 font-medium text-zinc-300">
                <span
                  className={`h-2 w-2 shrink-0 rounded-full ${
                    healthOk
                      ? "bg-emerald-400 shadow-[0_0_6px_rgba(52,211,153,0.85)]"
                      : "bg-amber-400"
                  }`}
                />
                <span>{healthOk ? "后端在线" : "连接中..."}</span>
              </span>
              <span className="font-mono text-[9px] text-zinc-500">
                PG · VK · S3
              </span>
            </div>

            {authUser ? (
              <div className="flex items-center justify-between gap-2 rounded-lg border border-emerald-500/30 bg-emerald-500/10 px-2.5 py-1.5 text-[11px] text-emerald-200">
                <div className="flex min-w-0 items-center gap-1.5">
                  <ShieldCheck className="h-3.5 w-3.5 shrink-0 text-emerald-300" />
                  <span className="truncate font-medium">{authUser.display_name}</span>
                  <span className="shrink-0 rounded bg-emerald-500/20 px-1 py-0.5 font-mono text-[9px]">
                    {authUser.role}
                  </span>
                </div>
                <button
                  type="button"
                  onClick={() => {
                    setAuthToken(null);
                    setAuthUser(null);
                  }}
                  className="shrink-0 text-zinc-400 hover:text-rose-300"
                  title="退出登录"
                >
                  <LogOut className="h-3.5 w-3.5" />
                </button>
              </div>
            ) : (
              <button
                type="button"
                onClick={() => setLoginOpen(true)}
                className="flex w-full items-center justify-center gap-1.5 rounded-lg border border-[#252934] bg-[#14161b] px-2.5 py-1.5 text-[11px] text-zinc-300 transition hover:border-sky-500/40 hover:text-white"
              >
                <User className="h-3.5 w-3.5" />
                <span>登录 / RBAC</span>
              </button>
            )}
          </div>
        ) : (
          <div className="flex flex-col items-center gap-2 border-t border-[#22252f]/60 py-2.5">
            <span
              className={`h-2 w-2 rounded-full ${
                healthOk
                  ? "bg-emerald-400 shadow-[0_0_6px_rgba(52,211,153,0.85)]"
                  : "bg-amber-400"
              }`}
              title={healthTooltip}
            />
            {authUser ? (
              <button
                type="button"
                onClick={() => {
                  setAuthToken(null);
                  setAuthUser(null);
                }}
                className="flex h-8 w-8 items-center justify-center rounded-lg bg-emerald-500/15 text-emerald-300 ring-1 ring-emerald-500/35 transition hover:bg-rose-500/20 hover:text-rose-300"
                title={`${authUser.display_name} (${authUser.role}) — 点击退出`}
              >
                <ShieldCheck className="h-4 w-4" />
              </button>
            ) : (
              <button
                type="button"
                onClick={() => setLoginOpen(true)}
                className="flex h-8 w-8 items-center justify-center rounded-lg text-zinc-500 transition hover:bg-zinc-800/70 hover:text-zinc-200"
                title="登录 / RBAC"
              >
                <User className="h-4 w-4" />
              </button>
            )}
          </div>
        )}
      </aside>

      {/* Main Content Area */}
      <main
        className={
          isFullBleed
            ? "h-dvh min-h-0 min-w-0 flex-1 overflow-hidden bg-[#0e0f12] p-0"
            : "daw-scroll h-dvh min-h-0 min-w-0 flex-1 overflow-y-auto bg-[#0e0f12] px-6 py-5"
        }
      >
        {children}
      </main>

      {/* Floating Global Opus Preview Pill */}
      {playingAssetId && (
        <div className="fixed bottom-4 right-5 z-50 flex items-center gap-2 rounded-full border border-sky-500/40 bg-[#181b21]/95 px-3 py-1.5 shadow-2xl backdrop-blur">
          <Volume2 className="h-3.5 w-3.5 text-sky-400" />
          <span className="max-w-48 truncate text-xs text-zinc-200">
            {playingTitle ?? playingAssetId}
          </span>
          <span className="rounded bg-sky-500/15 px-1.5 py-0.5 text-[10px] text-sky-400">
            Opus
          </span>
          <button
            type="button"
            onClick={togglePlay}
            className="rounded p-1 text-zinc-200 hover:bg-[#252934]"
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
            className="rounded p-1 text-zinc-400 hover:bg-[#252934] hover:text-white"
            title="关闭试听"
          >
            <X className="h-3.5 w-3.5" />
          </button>
        </div>
      )}

      {/* Unified Graphite Login / RBAC Modal */}
      {loginOpen && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/70 backdrop-blur-sm">
          <form
            onSubmit={(e) => void handleLogin(e)}
            className="w-80 space-y-3 rounded-xl border border-[#2a2e39] bg-[#181b21] p-5 shadow-2xl"
          >
            <div className="flex items-center justify-between">
              <h2 className="text-sm font-semibold text-white">广电协同登录 (JWT / RBAC)</h2>
              <button
                type="button"
                onClick={() => setLoginOpen(false)}
                className="text-zinc-400 hover:text-white"
              >
                <X className="h-4 w-4" />
              </button>
            </div>
            <input
              className="w-full rounded-lg border border-[#2a2e39] bg-[#0e0f12] px-3 py-2 text-xs text-zinc-100 outline-none focus:border-sky-400"
              placeholder="用户名"
              value={authUsername}
              onChange={(e) => setAuthUsername(e.target.value)}
            />
            <input
              className="w-full rounded-lg border border-[#2a2e39] bg-[#0e0f12] px-3 py-2 text-xs text-zinc-100 outline-none focus:border-sky-400"
              type="password"
              placeholder="密码"
              value={authPassword}
              onChange={(e) => setAuthPassword(e.target.value)}
            />
            {authError && <div className="text-xs text-rose-300">{authError}</div>}
            <button type="submit" className="studio-btn-primary w-full text-xs">
              登录
            </button>
            <p className="text-[10px] text-zinc-500">默认开发管理员：admin / voxstudio_admin_dev</p>
          </form>
        </div>
      )}
    </div>
  );
}
