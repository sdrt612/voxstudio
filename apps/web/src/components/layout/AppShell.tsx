"use client";

import {
  AudioLines,
  BookMarked,
  FolderKanban,
  Keyboard,
  Library,
  LogOut,
  PanelLeftClose,
  PanelLeftOpen,
  Pause,
  Play,
  PlugZap,
  Settings,
  ShieldCheck,
  SlidersHorizontal,
  User,
  Users,
  Volume2,
  X,
} from "lucide-react";
import Link from "next/link";
import { usePathname } from "next/navigation";
import { useEffect, useRef, useState } from "react";

import {
  api,
  getPreviewAudioUrl,
  setAuthToken,
  type AuthUserDTO,
  type HealthResponse,
} from "@/lib/api";
import { useVoxStore } from "@/lib/store";

const SIDEBAR_STORAGE_KEY = "voxstudio.sidebar.expanded";

const STUDIO_ROUTES = ["/script", "/canvas", "/timeline", "/review"];
const SETTINGS_ROUTES = ["/prompts", "/plugins", "/team", "/preferences"];

const NAV_ITEMS = [
  { href: "/", label: "作品集", desc: "项目管理与剧集", icon: FolderKanban, match: (p: string) => p === "/" },
  {
    href: "/script",
    label: "当前创作台",
    desc: "剧本 · 画布 · 剪辑 · 导出",
    icon: SlidersHorizontal,
    match: (p: string) => STUDIO_ROUTES.some((r) => p.startsWith(r)),
  },
  {
    href: "/assets",
    label: "素材资产库",
    desc: "声音与曲库素材",
    icon: Library,
    match: (p: string) => p.startsWith("/assets"),
  },
] as const;

export function AppShell({ children }: { children: React.ReactNode }) {
  const pathname = usePathname();
  const [sidebarExpanded, setSidebarExpanded] = useState(false);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [health, setHealth] = useState<HealthResponse | null>(null);
  const [authReady, setAuthReady] = useState(false);
  const [authMode, setAuthMode] = useState<"single_user" | "strict">("single_user");
  const [needsSetup, setNeedsSetup] = useState(false);
  const [authUser, setAuthUser] = useState<AuthUserDTO | null>(null);
  const [loginOpen, setLoginOpen] = useState(false);
  const [authUsername, setAuthUsername] = useState("admin");
  const [authDisplayName, setAuthDisplayName] = useState("超级管理员");
  const [authPassword, setAuthPassword] = useState("");
  const [authError, setAuthError] = useState<string | null>(null);
  const audioRef = useRef<HTMLAudioElement | null>(null);
  const {
    activeProjectId,
    activeEpisodeId,
    hydrateActiveSelection,
    setAuthSession,
    setPreferences,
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

  // FIX: Read sidebar expanded state ONCE on mount and keep it consistent across ALL routes!
  useEffect(() => {
    try {
      const saved = window.localStorage.getItem(SIDEBAR_STORAGE_KEY);
      if (saved === "1") setSidebarExpanded(true);
      else if (saved === "0") setSidebarExpanded(false);
    } catch {
      // Ignore storage access errors
    }
  }, []);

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

  // Bootstrap auth status, current user, and cloud-roamed personal preferences
  useEffect(() => {
    let active = true;
    const bootstrap = async () => {
      try {
        const st = await api.authStatus();
        if (!active) return;
        setAuthMode(st.auth_mode);
        setNeedsSetup(st.needs_setup);
        if (!st.needs_setup) {
          try {
            const me = await api.me();
            if (!active) return;
            setAuthUser(me);
            setAuthSession(me, { authMode: st.auth_mode, needsSetup: false });
            if (me.preferences) {
              setPreferences(me.preferences);
              try {
                if (
                  window.localStorage.getItem(SIDEBAR_STORAGE_KEY) === null &&
                  typeof me.preferences.editor_prefs?.sidebar_expanded === "boolean"
                ) {
                  setSidebarExpanded(me.preferences.editor_prefs.sidebar_expanded);
                }
              } catch {
                // ignore
              }
            }
          } catch {
            if (!active) return;
            setAuthUser(null);
            setAuthSession(null, { authMode: st.auth_mode, needsSetup: false });
          }
        } else {
          setAuthSession(null, { authMode: st.auth_mode, needsSetup: true });
        }
      } catch {
        // Backend starting up — fall back cleanly
      } finally {
        if (active) setAuthReady(true);
      }
    };
    void bootstrap();
    return () => {
      active = false;
    };
  }, [setAuthSession, setPreferences]);

  const buildNavHref = (baseHref: string) => {
    if (baseHref !== "/script" || !activeProjectId) return baseHref;
    const qs = new URLSearchParams();
    qs.set("projectId", activeProjectId);
    if (activeEpisodeId) qs.set("episodeId", activeEpisodeId);
    return `${baseHref}?${qs.toString()}`;
  };

  const isFullBleed =
    pathname.startsWith("/timeline") ||
    pathname.startsWith("/canvas") ||
    pathname.startsWith("/script") ||
    pathname.startsWith("/review");
  const isSettingsActive = SETTINGS_ROUTES.some((r) => pathname.startsWith(r));
  const isInviteRoute = pathname.startsWith("/invite/");
  const isAdmin = Boolean(
    !authUser ||
      authUser.is_system_admin ||
      authUser.role === "super_admin" ||
      authUser.role === "admin",
  );

  const handleLogin = async (e: React.FormEvent) => {
    e.preventDefault();
    setAuthError(null);
    try {
      const res = needsSetup
        ? await api.setupAdmin({
            username: authUsername,
            password: authPassword,
            display_name: authDisplayName || "超级管理员",
          })
        : await api.login(authUsername, authPassword);
      setAuthToken(res.access_token);
      setNeedsSetup(false);
      const me = await api.me().catch(() => res.user);
      setAuthUser(me);
      setAuthSession(me, { authMode, needsSetup: false });
      if (me.preferences) setPreferences(me.preferences);
      setLoginOpen(false);
      setAuthPassword("");
    } catch (err) {
      setAuthError(err instanceof Error ? err.message : "操作失败");
    }
  };

  const handleLogout = async () => {
    await api.logout().catch(() => undefined);
    setAuthToken(null);
    setAuthUser(null);
    setAuthSession(null);
    setSettingsOpen(false);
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
  const dbOk = health?.components["database"]?.status === "ok";
  const queueOk = health?.components["valkey"]?.status === "ok";
  const storageOk = health?.components["rustfs"]?.status === "ok";

  // Dedicated centered First-Admin Setup / Strict Login Gate
  if (authReady && !isInviteRoute && (needsSetup || (authMode === "strict" && !authUser))) {
    return (
      <div className="flex min-h-dvh items-center justify-center bg-[#0e0f12] p-6 text-zinc-100">
        <form
          onSubmit={(e) => void handleLogin(e)}
          className="w-full max-w-sm space-y-4 rounded-2xl border border-[#2a2f3c] bg-[#14171e] p-6 shadow-2xl"
        >
          <div className="flex items-center gap-3">
            <span className="flex h-10 w-10 items-center justify-center rounded-xl bg-sky-500/15 text-sky-400 ring-1 ring-sky-500/35">
              <AudioLines className="h-5 w-5" />
            </span>
            <div>
              <h1 className="text-base font-semibold text-white">
                {needsSetup ? "初始化 VoxStudio 管理员" : "登录 VoxStudio 工作台"}
              </h1>
              <p className="text-[11px] text-zinc-400">
                {needsSetup
                  ? "检测到团队尚未创建账号，请设置首位超级管理员"
                  : "本地私有云剪辑台 · 团队协作鉴权已启用"}
              </p>
            </div>
          </div>
          <div className="space-y-2.5">
            <input
              required
              className="w-full rounded-lg border border-[#2a2e39] bg-[#0e0f12] px-3 py-2 text-xs text-zinc-100 outline-none focus:border-sky-400"
              placeholder="用户名（如 admin）"
              value={authUsername}
              onChange={(e) => setAuthUsername(e.target.value)}
            />
            {needsSetup && (
              <input
                required
                className="w-full rounded-lg border border-[#2a2e39] bg-[#0e0f12] px-3 py-2 text-xs text-zinc-100 outline-none focus:border-sky-400"
                placeholder="显示姓名（如 制片主任）"
                value={authDisplayName}
                onChange={(e) => setAuthDisplayName(e.target.value)}
              />
            )}
            <input
              required
              className="w-full rounded-lg border border-[#2a2e39] bg-[#0e0f12] px-3 py-2 text-xs text-zinc-100 outline-none focus:border-sky-400"
              type="password"
              placeholder={needsSetup ? "设置密码（至少 6 位）" : "登录密码"}
              value={authPassword}
              onChange={(e) => setAuthPassword(e.target.value)}
            />
          </div>
          {authError && (
            <div className="rounded-lg border border-rose-500/40 bg-rose-500/10 px-3 py-1.5 text-xs text-rose-300">
              {authError}
            </div>
          )}
          <button
            type="submit"
            className="w-full rounded-xl bg-sky-500 py-2 text-xs font-semibold text-slate-950 transition hover:bg-sky-400"
          >
            {needsSetup ? "创建管理员并进入工作台" : "登录"}
          </button>
          <p className="text-center text-[10px] text-zinc-500">
            纯内网离线部署 · 支持一次性邀请链接免邮件入驻
          </p>
        </form>
      </div>
    );
  }

  // Dedicated clean view for one-time intranet invite acceptance
  if (isInviteRoute) {
    return (
      <div className="flex min-h-dvh items-center justify-center bg-[#0e0f12] p-6 text-zinc-100">
        {children}
      </div>
    );
  }

  const userInitial = (authUser?.display_name || authUser?.username || "管").slice(0, 1);
  const roleLabel =
    authUser?.role === "super_admin" || authUser?.role === "admin"
      ? "平台管理员"
      : authUser?.role === "producer"
        ? "制片人"
        : authUser?.role === "reviewer_1"
          ? "初审"
          : authUser?.role === "reviewer_2"
            ? "复审"
            : authUser?.role === "reviewer_3"
              ? "终审"
              : "成员";

  return (
    <div className="flex h-dvh min-h-0 overflow-hidden bg-[#0e0f12] text-zinc-100">
      <audio
        ref={audioRef}
        onEnded={() => setIsPlaying(false)}
        onPause={() => setIsPlaying(false)}
        onPlay={() => setIsPlaying(true)}
        className="hidden"
      />

      {/* Unified Collapsible / Expandable Sidebar — Consistent across ALL routes */}
      <aside
        className={`relative z-40 flex shrink-0 flex-col border-r border-[#22252f] bg-[#111317] transition-[width] duration-200 ease-out ${
          sidebarExpanded ? "w-[220px]" : "w-[52px]"
        }`}
      >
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

        {/* 3 Core Top-Level Navigation Links */}
        <nav
          className={`flex flex-1 flex-col gap-1 py-2.5 ${
            sidebarExpanded ? "px-2.5" : "items-center"
          }`}
        >
          {NAV_ITEMS.map((item) => {
            const Icon = item.icon;
            const active = item.match(pathname);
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

        {/* Bottom-Left Workspace Settings Gear */}
        <div className="relative border-t border-[#22252f]/80 p-2">
          {sidebarExpanded ? (
            <button
              type="button"
              onClick={() => setSettingsOpen((v) => !v)}
              className={`flex w-full items-center gap-2.5 rounded-lg px-2.5 py-2 text-left transition ${
                isSettingsActive || settingsOpen
                  ? "bg-zinc-100/10 text-sky-400 ring-1 ring-sky-400/35"
                  : "text-zinc-400 hover:bg-zinc-800/60 hover:text-zinc-100"
              }`}
            >
              <span className="relative flex h-4 w-4 shrink-0 items-center justify-center">
                <Settings className="h-4 w-4" />
                <span
                  className={`absolute -right-0.5 -top-0.5 h-1.5 w-1.5 rounded-full ${
                    healthOk ? "bg-emerald-400" : "bg-amber-400"
                  }`}
                />
              </span>
              <span className="min-w-0 flex-1">
                <span className="block whitespace-nowrap text-xs font-medium leading-tight">
                  工作台设置
                </span>
                <span className="block truncate text-[10px] text-zinc-500">
                  {authUser ? `${authUser.display_name} · ${roleLabel}` : "规范 · 快捷键 · 团队"}
                </span>
              </span>
            </button>
          ) : (
            <div className="flex justify-center">
              <button
                type="button"
                onClick={() => setSettingsOpen((v) => !v)}
                aria-label="工作台设置"
                title="工作台设置"
                className={`group relative flex h-9 w-9 items-center justify-center rounded-lg transition ${
                  isSettingsActive || settingsOpen
                    ? "bg-zinc-100/12 text-sky-400 ring-1 ring-sky-400/35"
                    : "text-zinc-500 hover:bg-zinc-800/70 hover:text-zinc-200"
                }`}
              >
                <Settings className="h-4 w-4" />
                <span
                  className={`absolute right-1.5 top-1.5 h-1.5 w-1.5 rounded-full ${
                    healthOk ? "bg-emerald-400" : "bg-amber-400"
                  }`}
                />
                {!settingsOpen && (
                  <span className="pointer-events-none absolute left-[46px] top-1/2 z-50 -translate-y-1/2 whitespace-nowrap rounded-md border border-[#2b2f3b] bg-[#1a1d24] px-2.5 py-1 text-[11px] font-medium text-zinc-100 opacity-0 shadow-xl transition-opacity group-hover:opacity-100">
                    工作台设置
                  </span>
                )}
              </button>
            </div>
          )}

          {/* Slide-over Settings Popover Drawer */}
          {settingsOpen && (
            <>
              <div className="fixed inset-0 z-40" onClick={() => setSettingsOpen(false)} />
              <div
                className="fixed bottom-3 z-50 w-76 space-y-3 rounded-xl border border-[#2b2f3b] bg-[#161920]/98 p-3.5 shadow-2xl backdrop-blur"
                style={{ left: sidebarExpanded ? 228 : 60, width: 296 }}
              >
                <div className="flex items-center justify-between border-b border-[#252934] pb-2">
                  <div className="flex items-center gap-2 text-xs font-semibold text-zinc-100">
                    <Settings className="h-3.5 w-3.5 text-sky-400" />
                    <span>工作台设置</span>
                  </div>
                  <button
                    type="button"
                    onClick={() => setSettingsOpen(false)}
                    className="rounded p-0.5 text-zinc-500 hover:bg-[#222630] hover:text-white"
                  >
                    <X className="h-3.5 w-3.5" />
                  </button>
                </div>

                <div className="space-y-1">
                  <Link
                    href="/prompts"
                    onClick={() => setSettingsOpen(false)}
                    className={`flex items-center gap-2.5 rounded-lg px-2.5 py-2 text-xs transition ${
                      pathname.startsWith("/prompts")
                        ? "bg-sky-500/15 text-sky-300 ring-1 ring-sky-500/35"
                        : "text-zinc-200 hover:bg-[#20242e]"
                    }`}
                  >
                    <BookMarked className="h-4 w-4 shrink-0 text-violet-400" />
                    <div className="min-w-0 flex-1">
                      <div className="font-medium">提示词与创作规范 (Skill)</div>
                      <div className="text-[10px] text-zinc-500">项目 / 个人 / 系统分层管理</div>
                    </div>
                  </Link>
                  <Link
                    href="/preferences"
                    onClick={() => setSettingsOpen(false)}
                    className={`flex items-center gap-2.5 rounded-lg px-2.5 py-2 text-xs transition ${
                      pathname.startsWith("/preferences")
                        ? "bg-sky-500/15 text-sky-300 ring-1 ring-sky-500/35"
                        : "text-zinc-200 hover:bg-[#20242e]"
                    }`}
                  >
                    <Keyboard className="h-4 w-4 shrink-0 text-sky-400" />
                    <div className="min-w-0 flex-1">
                      <div className="font-medium">快捷键与偏好</div>
                      <div className="text-[10px] text-zinc-500">剪映 / Premiere / Reaper 随账号漫游</div>
                    </div>
                  </Link>
                  {isAdmin && (
                    <>
                      <Link
                        href="/team"
                        onClick={() => setSettingsOpen(false)}
                        className={`flex items-center gap-2.5 rounded-lg px-2.5 py-2 text-xs transition ${
                          pathname.startsWith("/team")
                            ? "bg-sky-500/15 text-sky-300 ring-1 ring-sky-500/35"
                            : "text-zinc-200 hover:bg-[#20242e]"
                        }`}
                      >
                        <Users className="h-4 w-4 shrink-0 text-emerald-400" />
                        <div className="min-w-0 flex-1">
                          <div className="font-medium">成员与用户组</div>
                          <div className="text-[10px] text-zinc-500">内部账号、邀请链接、配额与审计</div>
                        </div>
                      </Link>
                      <Link
                        href="/plugins"
                        onClick={() => setSettingsOpen(false)}
                        className={`flex items-center gap-2.5 rounded-lg px-2.5 py-2 text-xs transition ${
                          pathname.startsWith("/plugins")
                            ? "bg-sky-500/15 text-sky-300 ring-1 ring-sky-500/35"
                            : "text-zinc-200 hover:bg-[#20242e]"
                        }`}
                      >
                        <PlugZap className="h-4 w-4 shrink-0 text-amber-400" />
                        <div className="min-w-0 flex-1">
                          <div className="font-medium">AI 引擎与插件配置</div>
                          <div className="text-[10px] text-zinc-500">配置语音、大模型与音效服务</div>
                        </div>
                      </Link>
                    </>
                  )}
                </div>

                {/* Account Card */}
                <div className="space-y-1.5 border-t border-[#252934] pt-2.5">
                  <div className="text-[10px] font-medium text-zinc-500">协作成员账号</div>
                  {authUser ? (
                    <div className="flex items-center justify-between gap-2 rounded-lg border border-emerald-500/30 bg-emerald-500/10 px-2.5 py-2 text-[11px] text-emerald-200">
                      <div className="flex min-w-0 items-center gap-2">
                        <span className="flex h-6 w-6 shrink-0 items-center justify-center rounded-full bg-emerald-500/25 text-[11px] font-semibold text-emerald-200">
                          {userInitial}
                        </span>
                        <div className="min-w-0">
                          <div className="flex items-center gap-1.5">
                            <span className="truncate font-medium">{authUser.display_name}</span>
                            <span className="shrink-0 rounded bg-emerald-500/20 px-1 py-0 text-[9px]">
                              {roleLabel}
                            </span>
                          </div>
                          {authUser.groups && authUser.groups.length > 0 && (
                            <div className="truncate text-[9px] text-emerald-300/70">
                              {authUser.groups[0]!.name}
                            </div>
                          )}
                        </div>
                      </div>
                      <button
                        type="button"
                        onClick={() => void handleLogout()}
                        className="shrink-0 text-zinc-400 hover:text-rose-300"
                        title="退出登录"
                      >
                        <LogOut className="h-3.5 w-3.5" />
                      </button>
                    </div>
                  ) : (
                    <button
                      type="button"
                      onClick={() => {
                        setSettingsOpen(false);
                        setLoginOpen(true);
                      }}
                      className="flex w-full items-center justify-center gap-1.5 rounded-lg border border-[#2a2f3b] bg-[#111317] px-2.5 py-1.5 text-[11px] text-zinc-200 transition hover:border-sky-500/40 hover:text-white"
                    >
                      <User className="h-3.5 w-3.5" />
                      <span>登录协同账号</span>
                    </button>
                  )}
                </div>

                {/* Human-readable system status */}
                <div className="space-y-1.5 border-t border-[#252934] pt-2.5">
                  <div className="text-[10px] font-medium text-zinc-500">系统运行状态</div>
                  <div className="grid grid-cols-2 gap-1.5 text-[10px]">
                    {[
                      ["后端服务", healthOk],
                      ["数据库", dbOk],
                      ["任务队列", queueOk],
                      ["媒资存储", storageOk],
                    ].map(([label, ok]) => (
                      <div
                        key={String(label)}
                        className="flex items-center justify-between rounded-md border border-[#232732] bg-[#101216] px-2 py-1 text-zinc-300"
                      >
                        <span>{label}</span>
                        <span
                          className={`inline-flex items-center gap-1 ${
                            ok ? "text-emerald-400" : "text-amber-400"
                          }`}
                        >
                          <span
                            className={`h-1.5 w-1.5 rounded-full ${
                              ok ? "bg-emerald-400" : "bg-amber-400"
                            }`}
                          />
                          {ok ? "正常" : "待连接"}
                        </span>
                      </div>
                    ))}
                  </div>
                </div>
              </div>
            </>
          )}
        </div>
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

      {/* Switch Account / Login Modal (in single_user mode) */}
      {loginOpen && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/70 backdrop-blur-sm">
          <form
            onSubmit={(e) => void handleLogin(e)}
            className="w-80 space-y-3 rounded-xl border border-[#2a2e39] bg-[#181b21] p-5 shadow-2xl"
          >
            <div className="flex items-center justify-between">
              <h2 className="flex items-center gap-1.5 text-sm font-semibold text-white">
                <ShieldCheck className="h-4 w-4 text-sky-400" />
                登录协同账号
              </h2>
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
            <p className="text-[10px] text-zinc-500">
              当前为单机免登模式；生产环境可设 AUTH_MODE=strict 强制登录
            </p>
          </form>
        </div>
      )}
    </div>
  );
}
