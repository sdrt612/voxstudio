"use client";

import {
  AudioLines,
  BookMarked,
  Bot,
  FolderKanban,
  Home,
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
import { usePathname, useRouter } from "next/navigation";
import { useEffect, useRef, useState } from "react";

import { AgentDrawer } from "@/components/agent/AgentDrawer";
import {
  api,
  getPreviewAudioUrl,
  setAuthToken,
  type HealthResponse,
} from "@/lib/api";
import { useVoxStore } from "@/lib/store";

const SIDEBAR_STORAGE_KEY = "voxstudio.sidebar.expanded";

const STUDIO_ROUTES = ["/script", "/canvas", "/timeline", "/review"];
const SETTINGS_ROUTES = ["/prompts", "/plugins", "/team", "/preferences"];

const NAV_ITEMS = [
  { href: "/", label: "首页", desc: "工作室总控台", icon: Home, match: (p: string) => p === "/" },
  {
    href: "/projects",
    label: "作品集",
    desc: "项目管理与剧集",
    icon: FolderKanban,
    match: (p: string) => p.startsWith("/projects"),
  },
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
  const router = useRouter();
  const [sidebarExpanded, setSidebarExpanded] = useState(false);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [health, setHealth] = useState<HealthResponse | null>(null);
  const [authReady, setAuthReady] = useState(false);
  const [loginOpen, setLoginOpen] = useState(false);
  const [authUsername, setAuthUsername] = useState("admin");
  const [authDisplayName] = useState("超级管理员");
  const [authPassword, setAuthPassword] = useState("");
  const [authError, setAuthError] = useState<string | null>(null);
  const audioRef = useRef<HTMLAudioElement | null>(null);
  const {
    activeProjectId,
    activeEpisodeId,
    hydrateActiveSelection,
    aiPanelOpen,
    setAiPanelOpen,
    activeAgentSessionId,
    setActiveAgentSessionId,
    setAiSplittingEpisodeId,
    selectedCanvasNodes,
    selectedClipIds,
    timelinePlayheadMs,
    notifyWorkspaceUpdated,
    preferences,
    currentUser: authUser,
    authMode,
    needsSetup,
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

  // Auto-open AI Producer panel when landing with autostart=1 from Studio Home async quick-start
  useEffect(() => {
    if (typeof window === "undefined") return;
    const sp = new URLSearchParams(window.location.search);
    if (sp.get("autostart") === "1") {
      const sid = sp.get("agent_session") || sp.get("agentSessionId");
      const eid = sp.get("episode_id") || sp.get("episodeId");
      if (sid) setActiveAgentSessionId(sid);
      if (eid) setAiSplittingEpisodeId(eid);
      setAiPanelOpen(true);
    }
  }, [pathname, setActiveAgentSessionId, setAiPanelOpen, setAiSplittingEpisodeId]);

  // Hydrate sidebar & AI panel preference ONCE on mount (default AI panel hidden for zero-AI 100% width)
  useEffect(() => {
    try {
      const saved = window.localStorage.getItem(SIDEBAR_STORAGE_KEY);
      if (saved === "1") setSidebarExpanded(true);
      else if (saved === "0") setSidebarExpanded(false);
      const savedAi = window.localStorage.getItem("voxstudio.ai_panel.open");
      if (savedAi === "1") setAiPanelOpen(true);
      else if (savedAi === "0") setAiPanelOpen(false);
    } catch {
      // Ignore storage access errors
    }
  }, [setAiPanelOpen]);

  const toggleAiPanel = () => {
    const next = !aiPanelOpen;
    setAiPanelOpen(next);
    if (authUser) {
      void api
        .updateMyPreferences({
          keybindings_preset: preferences.keybindings_preset,
          keybindings: preferences.keybindings,
          editor_prefs: {
            ...preferences.editor_prefs,
            ai_panel_open: next,
          },
        })
        .catch(() => undefined);
    }
  };

  // Global Ctrl/Cmd + K shortcut to toggle right AI panel
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "k") {
        e.preventDefault();
        const cur = useVoxStore.getState().aiPanelOpen;
        const next = !cur;
        setAiPanelOpen(next);
        if (authUser) {
          void api
            .updateMyPreferences({
              keybindings_preset: preferences.keybindings_preset,
              keybindings: preferences.keybindings,
              editor_prefs: {
                ...preferences.editor_prefs,
                ai_panel_open: next,
              },
            })
            .catch(() => undefined);
        }
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [authUser, preferences, setAiPanelOpen]);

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
        if (!st.needs_setup) {
          try {
            const me = await api.me();
            if (!active) return;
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
                if (
                  window.localStorage.getItem("voxstudio.ai_panel.open") === null &&
                  typeof me.preferences.editor_prefs?.ai_panel_open === "boolean"
                ) {
                  setAiPanelOpen(me.preferences.editor_prefs.ai_panel_open);
                }
              } catch {
                // ignore
              }
            }
          } catch {
            if (!active) return;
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
  const isStandaloneRoute = pathname === "/login" || pathname.startsWith("/invite/");
  const isAdmin = Boolean(
    authUser &&
      (authUser.is_system_admin ||
        authUser.role === "super_admin" ||
        authUser.role === "admin"),
  );
  const mustRedirectLogin = authReady && !isStandaloneRoute && (needsSetup || !authUser);

  useEffect(() => {
    if (!mustRedirectLogin) return;
    const nextParam = encodeURIComponent(pathname || "/");
    router.replace(`/login?next=${nextParam}`);
  }, [mustRedirectLogin, pathname, router]);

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
      const me = await api.me().catch(() => res.user);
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
    setAuthSession(null);
    setSettingsOpen(false);
    router.replace("/login");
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

  // Dedicated standalone layout for /login and one-time intranet invite acceptance
  if (isStandaloneRoute) {
    if (pathname === "/login") {
      return <div className="min-h-dvh bg-[#0e0f12] text-zinc-100">{children}</div>;
    }
    return (
      <div className="flex min-h-dvh items-center justify-center bg-[#0e0f12] p-6 text-zinc-100">
        {children}
      </div>
    );
  }

  // Zero-flash dark loading shell while checking auth or redirecting to /login
  if (!authReady || mustRedirectLogin) {
    return (
      <div className="flex min-h-dvh items-center justify-center bg-[#0e0f12] text-zinc-400">
        <div className="flex items-center gap-2.5 text-xs">
          <span className="flex h-8 w-8 items-center justify-center rounded-lg bg-sky-500/15 text-sky-400 ring-1 ring-sky-500/35">
            <AudioLines className="h-4 w-4 animate-pulse" />
          </span>
          <span>正在加载 VoxStudio 工作台…</span>
        </div>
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
    <div className="flex h-dvh min-h-0 overflow-hidden bg-[#0a0f18] text-slate-100">
      <audio
        ref={audioRef}
        onEnded={() => setIsPlaying(false)}
        onPause={() => setIsPlaying(false)}
        onPlay={() => setIsPlaying(true)}
        className="hidden"
      />

      {/* Unified Collapsible / Expandable Sidebar — Consistent across ALL routes */}
      <aside
        className={`relative z-40 flex shrink-0 flex-col border-r border-[#1e293b] bg-[#0c121d] transition-[width] duration-200 ease-out ${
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

        {/* 4 Core Top-Level Navigation Links */}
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

      {/* Main Content Area (100% width when AI panel is collapsed!) */}
      <main
        className={
          isFullBleed
            ? "h-dvh min-h-0 min-w-0 flex-1 overflow-hidden bg-[#0e0f12] p-0"
            : "daw-scroll h-dvh min-h-0 min-w-0 flex-1 overflow-y-auto bg-[#0e0f12] px-6 py-5"
        }
      >
        {children}
      </main>

      {/* Single Global Collapsible Right AI Producer Panel (Ctrl/Cmd + K) */}
      {!isStandaloneRoute && aiPanelOpen && (
        <div className="h-dvh shrink-0">
          <AgentDrawer
            open={aiPanelOpen}
            onClose={() => toggleAiPanel()}
            projectId={activeProjectId ?? ""}
            episodeId={activeEpisodeId ?? ""}
            initialSessionId={activeAgentSessionId}
            selectedNodes={selectedCanvasNodes}
            selectedClipIds={selectedClipIds}
            playheadMs={timelinePlayheadMs}
            activeRoute={pathname}
            onCanvasPatched={(changedIds) => {
              notifyWorkspaceUpdated({ changedNodeIds: changedIds });
            }}
            onEpisodeRestored={() => {
              notifyWorkspaceUpdated({});
            }}
          />
        </div>
      )}

      {/* Floating AI Panel Toggle Pill (when collapsed) */}
      {!isStandaloneRoute && !aiPanelOpen && (
        <button
          type="button"
          onClick={() => toggleAiPanel()}
          className={`fixed right-5 z-40 inline-flex items-center gap-1.5 rounded-full border border-violet-500/40 bg-[#151a26]/95 px-3 py-1.5 text-[11px] font-medium text-violet-200 shadow-xl backdrop-blur transition hover:border-cyan-400/60 hover:text-white ${
            playingAssetId ? "bottom-16" : "bottom-4"
          }`}
          title="打开 AI 制作人面板 (Ctrl/Cmd + K)"
        >
          <Bot className="h-3.5 w-3.5 text-cyan-400" />
          <span>AI 制作人</span>
          <span className="rounded bg-[#0d111a] px-1 py-0.5 font-mono text-[9px] text-zinc-400">
            ⌘K
          </span>
        </button>
      )}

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
              使用用户名与密码登录；14 天 HttpOnly 会话保护
            </p>
          </form>
        </div>
      )}
    </div>
  );
}
