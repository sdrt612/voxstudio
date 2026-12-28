"use client";

import {
  AudioLines,
  ChevronDown,
  ChevronUp,
  KeyRound,
  Loader2,
  ShieldCheck,
  Sparkles,
} from "lucide-react";
import { useRouter, useSearchParams } from "next/navigation";
import { useEffect, useState } from "react";

import { api, setAuthToken, type AuthStatusDTO, type HealthResponse } from "@/lib/api";
import { useVoxStore } from "@/lib/store";

const CAPABILITY_BADGES = [
  "剧本分场",
  "导演画布",
  "多轨精剪",
  "广电三审交付",
] as const;

const WAVE_BARS = [
  16, 28, 44, 30, 56, 72, 48, 86, 62, 40, 76, 94, 58, 42, 68, 82, 52, 34, 60,
  78, 46, 26, 50, 38, 64, 40, 22, 18,
];

function sanitizeNextPath(raw: string | null): string {
  if (!raw) return "/";
  const trimmed = raw.trim();
  if (!trimmed.startsWith("/") || trimmed.startsWith("//") || trimmed.startsWith("/login")) {
    return "/";
  }
  return trimmed;
}

export function LoginPageView() {
  const router = useRouter();
  const searchParams = useSearchParams();
  const nextPath = sanitizeNextPath(searchParams.get("next"));
  const { setAuthSession, setPreferences } = useVoxStore();

  const [status, setStatus] = useState<AuthStatusDTO | null>(null);
  const [health, setHealth] = useState<HealthResponse | null>(null);
  const [loading, setLoading] = useState(true);
  const [enteringSingle, setEnteringSingle] = useState(false);
  const [showSwitchForm, setShowSwitchForm] = useState(true);

  const [username, setUsername] = useState("admin");
  const [displayName, setDisplayName] = useState("制片主任");
  const [password, setPassword] = useState("");
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let active = true;
    const loadStatus = async () => {
      try {
        const st = await api.authStatus();
        if (active) setStatus(st);
      } catch {
        if (active) {
          setStatus({
            auth_mode: "single_user",
            needs_setup: false,
            oidc_enabled: false,
            oidc_issuer_url: null,
          });
        }
      } finally {
        if (active) setLoading(false);
      }
    };
    const pollHealth = () => {
      api
        .getHealth()
        .then((res) => {
          if (active) setHealth(res);
        })
        .catch(() => {
          if (active) setHealth(null);
        });
    };
    void loadStatus();
    pollHealth();
    const timer = window.setInterval(pollHealth, 15000);
    return () => {
      active = false;
      window.clearInterval(timer);
    };
  }, []);

  const needsSetup = Boolean(status?.needs_setup);
  const isStrict = status?.auth_mode === "strict";
  const dbOk = health?.components["database"]?.status === "ok";
  const queueOk = health?.components["valkey"]?.status === "ok";
  const storageOk = health?.components["rustfs"]?.status === "ok";

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setSubmitting(true);
    setError(null);
    try {
      const res = needsSetup
        ? await api.setupAdmin({
            username: username.trim(),
            password,
            display_name: displayName.trim() || username.trim(),
          })
        : await api.login(username.trim(), password);
      setAuthToken(res.access_token);
      const me = await api.me().catch(() => res.user);
      setAuthSession(me, {
        authMode: status?.auth_mode ?? "strict",
        needsSetup: false,
      });
      if (me.preferences) {
        setPreferences(me.preferences);
      }
      router.replace(nextPath);
    } catch (err) {
      setError(err instanceof Error ? err.message : "认证失败，请重试");
    } finally {
      setSubmitting(false);
    }
  };

  const handleEnterSingleUser = async () => {
    setEnteringSingle(true);
    setError(null);
    try {
      const res = await api.enterSingleUser();
      setAuthSession(res.user, { authMode: "single_user", needsSetup: false });
      if (res.user.preferences) {
        setPreferences(res.user.preferences);
      }
      router.replace(nextPath);
    } catch (err) {
      setError(err instanceof Error ? err.message : "进入工作台失败，请重试");
    } finally {
      setEnteringSingle(false);
    }
  };

  return (
    <div className="flex min-h-dvh w-full flex-col bg-[#0e0f12] text-zinc-100 lg:flex-row">
      {/* Left 55%: Brand, Waveform Visual & Live Infra Health */}
      <section className="relative flex flex-1 flex-col justify-between overflow-hidden border-b border-[#222632] bg-[#101217] px-8 py-10 lg:w-[55%] lg:flex-none lg:border-b-0 lg:border-r lg:px-14 lg:py-12">
        <div
          className="pointer-events-none absolute inset-0 opacity-40"
          style={{
            background:
              "radial-gradient(circle at 22% 28%, rgba(56, 189, 248, 0.22), transparent 46%), radial-gradient(circle at 80% 76%, rgba(99, 102, 241, 0.16), transparent 50%)",
          }}
        />

        {/* Brand */}
        <div className="relative z-10 flex items-center gap-3">
          <span className="flex h-10 w-10 items-center justify-center rounded-xl bg-sky-500/15 text-sky-400 ring-1 ring-sky-500/40 shadow-lg shadow-sky-950/50">
            <AudioLines className="h-5 w-5" />
          </span>
          <div>
            <div className="text-lg font-semibold tracking-tight text-white">VoxStudio</div>
            <div className="text-[11px] uppercase tracking-[0.2em] text-zinc-400">
              Broadcast Audio Platform
            </div>
          </div>
        </div>

        {/* Center Tagline + Stylized Audio Waveform */}
        <div className="relative z-10 my-10 max-w-xl space-y-6 lg:my-0">
          <div className="inline-flex items-center gap-2 rounded-full border border-sky-500/30 bg-sky-500/10 px-3 py-1 text-[11px] font-medium text-sky-300">
            <Sparkles className="h-3.5 w-3.5" />
            <span>本地私有云 · 零 GPU 底座 · 插件化架构</span>
          </div>
          <h1 className="text-3xl font-semibold leading-tight tracking-tight text-white sm:text-4xl">
            纯 Web 广电级声音创作
            <br />
            与私有云协同工作台
          </h1>
          <p className="text-sm leading-relaxed text-zinc-400">
            统一支撑精品广播剧、普通广播节目、有声小说与影视配音。
            从剧本分场、导演画布到 48kHz/24bit 多轨精剪与三审三校合规交付，一站式闭环完成。
          </p>

          {/* Waveform Motif */}
          <div className="rounded-2xl border border-[#242936] bg-[#0b0d11]/80 px-5 py-5 backdrop-blur">
            <div className="flex h-20 items-center justify-between gap-1.5">
              {WAVE_BARS.map((height, idx) => (
                <span
                  key={idx}
                  className="flex-1 rounded-full transition-all"
                  style={{
                    height: `${height}%`,
                    background:
                      idx % 5 === 0
                        ? "linear-gradient(180deg, #38bdf8 0%, #0284c7 100%)"
                        : idx % 3 === 0
                          ? "linear-gradient(180deg, #818cf8 0%, #4f46e5 100%)"
                          : "linear-gradient(180deg, rgba(148,163,184,0.55) 0%, rgba(71,85,105,0.28) 100%)",
                  }}
                />
              ))}
            </div>
            <div className="mt-4 flex flex-wrap gap-2">
              {CAPABILITY_BADGES.map((label) => (
                <span
                  key={label}
                  className="rounded-md border border-[#282e3d] bg-[#151821] px-2.5 py-1 text-[11px] font-medium text-zinc-300"
                >
                  {label}
                </span>
              ))}
            </div>
          </div>
        </div>

        {/* Bottom-Left Live Infra Health Bar */}
        <div className="relative z-10 flex flex-wrap items-center gap-3 text-[11px] text-zinc-400">
          <span className="font-medium text-zinc-500">底座服务</span>
          {[
            { key: "PG", label: "PostgreSQL", ok: dbOk },
            { key: "VK", label: "Valkey", ok: queueOk },
            { key: "S3", label: "RustFS", ok: storageOk },
          ].map((svc) => (
            <span
              key={svc.key}
              className="inline-flex items-center gap-1.5 rounded-full border border-[#252a36] bg-[#14171f] px-2.5 py-1"
            >
              <span
                className={`h-1.5 w-1.5 rounded-full ${
                  health === null
                    ? "bg-zinc-500"
                    : svc.ok
                      ? "bg-emerald-400 shadow-[0_0_8px_rgba(52,211,153,0.8)]"
                      : "bg-rose-400"
                }`}
              />
              <span className="font-mono text-[10px] text-zinc-300">{svc.label}</span>
              <span className={svc.ok ? "text-emerald-400" : health ? "text-rose-400" : "text-zinc-500"}>
                {health === null ? "探测中" : svc.ok ? "在线" : "离线"}
              </span>
            </span>
          ))}
        </div>
      </section>

      {/* Right 45%: Adaptive 3-State Auth Card */}
      <section className="flex flex-1 items-center justify-center bg-[#0e0f12] px-6 py-10 lg:w-[45%] lg:flex-none lg:px-12">
        <div className="w-full max-w-md rounded-2xl border border-[#252a36] bg-[#14171e] p-7 shadow-2xl">
          {loading ? (
            <div className="flex flex-col items-center gap-3 py-12 text-zinc-400">
              <Loader2 className="h-6 w-6 animate-spin text-sky-400" />
              <span className="text-xs">正在检查工作台认证状态…</span>
            </div>
          ) : needsSetup ? (
            <form onSubmit={(e) => void handleSubmit(e)} className="space-y-4">
              <div className="space-y-1">
                <div className="inline-flex items-center gap-1.5 rounded-md bg-amber-500/10 px-2 py-0.5 text-[10px] font-medium text-amber-300 ring-1 ring-amber-500/30">
                  <ShieldCheck className="h-3 w-3" />
                  首次冷启动向导
                </div>
                <h2 className="pt-1 text-lg font-semibold text-white">初始化系统管理员</h2>
                <p className="text-xs text-zinc-400">
                  检测到当前团队尚未创建账号，请设置首位超级管理员凭据。
                </p>
              </div>
              <div className="space-y-3">
                <label className="block space-y-1">
                  <span className="text-[11px] text-zinc-400">管理员用户名</span>
                  <input
                    required
                    minLength={2}
                    className="w-full rounded-lg border border-[#2a2f3d] bg-[#0d0f13] px-3 py-2.5 text-sm text-zinc-100 outline-none transition focus:border-sky-400"
                    placeholder="admin"
                    value={username}
                    onChange={(e) => setUsername(e.target.value)}
                  />
                </label>
                <label className="block space-y-1">
                  <span className="text-[11px] text-zinc-400">显示姓名</span>
                  <input
                    required
                    className="w-full rounded-lg border border-[#2a2f3d] bg-[#0d0f13] px-3 py-2.5 text-sm text-zinc-100 outline-none transition focus:border-sky-400"
                    placeholder="制片主任"
                    value={displayName}
                    onChange={(e) => setDisplayName(e.target.value)}
                  />
                </label>
                <label className="block space-y-1">
                  <span className="text-[11px] text-zinc-400">登录密码</span>
                  <input
                    required
                    minLength={6}
                    type="password"
                    className="w-full rounded-lg border border-[#2a2f3d] bg-[#0d0f13] px-3 py-2.5 text-sm text-zinc-100 outline-none transition focus:border-sky-400"
                    placeholder="至少 6 位"
                    value={password}
                    onChange={(e) => setPassword(e.target.value)}
                  />
                </label>
              </div>
              {error && (
                <div className="rounded-lg border border-rose-500/40 bg-rose-500/10 px-3 py-2 text-xs text-rose-300">
                  {error}
                </div>
              )}
              <button
                type="submit"
                disabled={submitting}
                className="flex w-full items-center justify-center gap-2 rounded-xl bg-sky-500 py-2.5 text-sm font-semibold text-slate-950 transition hover:bg-sky-400 disabled:opacity-60"
              >
                {submitting && <Loader2 className="h-4 w-4 animate-spin" />}
                <span>创建管理员并进入工作台</span>
              </button>
            </form>
          ) : isStrict ? (
            <form onSubmit={(e) => void handleSubmit(e)} className="space-y-4">
              <div className="space-y-1">
                <div className="inline-flex items-center gap-1.5 rounded-md bg-sky-500/10 px-2 py-0.5 text-[10px] font-medium text-sky-300 ring-1 ring-sky-500/30">
                  <KeyRound className="h-3 w-3" />
                  团队严格鉴权模式
                </div>
                <h2 className="pt-1 text-lg font-semibold text-white">登录 VoxStudio 工作台</h2>
                <p className="text-xs text-zinc-400">
                  14 天免密保持登录 · HttpOnly Refresh Cookie 安全保护
                </p>
              </div>
              <div className="space-y-3">
                <label className="block space-y-1">
                  <span className="text-[11px] text-zinc-400">用户名</span>
                  <input
                    required
                    className="w-full rounded-lg border border-[#2a2f3d] bg-[#0d0f13] px-3 py-2.5 text-sm text-zinc-100 outline-none transition focus:border-sky-400"
                    placeholder="请输入用户名"
                    value={username}
                    onChange={(e) => setUsername(e.target.value)}
                  />
                </label>
                <label className="block space-y-1">
                  <span className="text-[11px] text-zinc-400">密码</span>
                  <input
                    required
                    type="password"
                    className="w-full rounded-lg border border-[#2a2f3d] bg-[#0d0f13] px-3 py-2.5 text-sm text-zinc-100 outline-none transition focus:border-sky-400"
                    placeholder="请输入登录密码"
                    value={password}
                    onChange={(e) => setPassword(e.target.value)}
                  />
                </label>
              </div>
              {error && (
                <div className="rounded-lg border border-rose-500/40 bg-rose-500/10 px-3 py-2 text-xs text-rose-300">
                  {error}
                </div>
              )}
              <button
                type="submit"
                disabled={submitting}
                className="flex w-full items-center justify-center gap-2 rounded-xl bg-sky-500 py-2.5 text-sm font-semibold text-slate-950 transition hover:bg-sky-400 disabled:opacity-60"
              >
                {submitting && <Loader2 className="h-4 w-4 animate-spin" />}
                <span>登录工作台</span>
              </button>
              {status?.oidc_enabled && (
                <a
                  href="/api/v1/auth/oidc/callback"
                  className="flex w-full items-center justify-center gap-2 rounded-xl border border-[#2c3342] bg-[#191d27] py-2.5 text-xs font-medium text-zinc-200 transition hover:border-sky-500/40 hover:text-white"
                >
                  <ShieldCheck className="h-4 w-4 text-sky-400" />
                  <span>台内 OIDC / SSO 单点登录</span>
                </a>
              )}
              <p className="border-t border-[#222734] pt-3 text-center text-[11px] text-zinc-500">
                如需账号请联系管理员发送专属一次性邀请链接
              </p>
            </form>
          ) : (
            <div className="space-y-4">
              <div className="space-y-1.5">
                <div className="inline-flex items-center gap-1.5 rounded-md bg-emerald-500/10 px-2 py-0.5 text-[10px] font-medium text-emerald-300 ring-1 ring-emerald-500/30">
                  <Sparkles className="h-3 w-3" />
                  当前为本地单人免密模式
                </div>
                <h2 className="pt-1 text-lg font-semibold text-white">欢迎进入 VoxStudio</h2>
                <p className="text-xs leading-relaxed text-zinc-400">
                  当前环境以 <code className="rounded bg-[#0d0f13] px-1 text-zinc-200">single_user</code> 模式运行，可直接免密进入创作工作台。如需在团队内网开启账号隔离，请在 <code className="rounded bg-[#0d0f13] px-1 text-zinc-200">.env</code> 中设置 <code className="rounded bg-[#0d0f13] px-1 text-zinc-200">AUTH_MODE=strict</code>。
                </p>
              </div>
              <button
                type="button"
                disabled={enteringSingle}
                onClick={() => void handleEnterSingleUser()}
                className="flex w-full items-center justify-center gap-2 rounded-xl bg-sky-500 py-2.5 text-sm font-semibold text-slate-950 transition hover:bg-sky-400 disabled:opacity-60"
              >
                {enteringSingle && <Loader2 className="h-4 w-4 animate-spin" />}
                <span>直接进入工作台</span>
              </button>

              <div className="rounded-xl border border-[#242936] bg-[#101319]">
                <button
                  type="button"
                  onClick={() => setShowSwitchForm((v) => !v)}
                  className="flex w-full items-center justify-between px-3.5 py-2.5 text-xs font-medium text-zinc-300 transition hover:text-white"
                >
                  <span>切换协作成员账号</span>
                  {showSwitchForm ? (
                    <ChevronUp className="h-4 w-4 text-zinc-500" />
                  ) : (
                    <ChevronDown className="h-4 w-4 text-zinc-500" />
                  )}
                </button>
                {showSwitchForm && (
                  <form
                    onSubmit={(e) => void handleSubmit(e)}
                    className="space-y-2.5 border-t border-[#242936] p-3.5"
                  >
                    <input
                      required
                      className="w-full rounded-lg border border-[#2a2f3d] bg-[#0d0f13] px-3 py-2 text-xs text-zinc-100 outline-none focus:border-sky-400"
                      placeholder="用户名"
                      value={username}
                      onChange={(e) => setUsername(e.target.value)}
                    />
                    <input
                      required
                      type="password"
                      className="w-full rounded-lg border border-[#2a2f3d] bg-[#0d0f13] px-3 py-2 text-xs text-zinc-100 outline-none focus:border-sky-400"
                      placeholder="密码"
                      value={password}
                      onChange={(e) => setPassword(e.target.value)}
                    />
                    {error && <div className="text-xs text-rose-300">{error}</div>}
                    <button
                      type="submit"
                      disabled={submitting}
                      className="flex w-full items-center justify-center gap-1.5 rounded-lg border border-sky-500/40 bg-sky-500/15 py-2 text-xs font-medium text-sky-300 transition hover:bg-sky-500/25"
                    >
                      {submitting && <Loader2 className="h-3.5 w-3.5 animate-spin" />}
                      <span>登录并切换账号</span>
                    </button>
                  </form>
                )}
              </div>
            </div>
          )}
        </div>
      </section>
    </div>
  );
}
