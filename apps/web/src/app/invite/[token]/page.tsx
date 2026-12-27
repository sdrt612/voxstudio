"use client";

import { AudioLines, CheckCircle2, Loader2, ShieldCheck } from "lucide-react";
import { useParams, useRouter } from "next/navigation";
import { useEffect, useState } from "react";

import { api, setAuthToken, type InviteDTO } from "@/lib/api";

export default function AcceptInvitePage() {
  const params = useParams<{ token: string }>();
  const router = useRouter();
  const token = String(params?.token ?? "");

  const [invite, setInvite] = useState<InviteDTO | null>(null);
  const [loading, setLoading] = useState(true);
  const [username, setUsername] = useState("");
  const [displayName, setDisplayName] = useState("");
  const [password, setPassword] = useState("");
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (!token) return;
    api
      .previewInvite(token)
      .then((res) => setInvite(res))
      .catch((err) => setError(err instanceof Error ? err.message : "邀请链接无效"))
      .finally(() => setLoading(false));
  }, [token]);

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setSubmitting(true);
    setError(null);
    try {
      const res = await api.acceptInvite(token, {
        username: username.trim(),
        display_name: displayName.trim(),
        password,
      });
      setAuthToken(res.access_token);
      router.push("/");
    } catch (err) {
      setError(err instanceof Error ? err.message : "加入团队失败");
      setSubmitting(false);
    }
  };

  if (loading) {
    return (
      <div className="flex items-center gap-2 text-sm text-zinc-400">
        <Loader2 className="h-4 w-4 animate-spin" />
        正在核验邀请链接...
      </div>
    );
  }

  if (!invite || invite.expired || invite.used) {
    return (
      <div className="w-full max-w-sm space-y-3 rounded-2xl border border-rose-500/35 bg-[#14171e] p-6 text-center shadow-2xl">
        <h1 className="text-base font-semibold text-white">
          {invite?.used ? "该邀请链接已被使用" : invite?.expired ? "该邀请链接已过期" : "邀请链接无效"}
        </h1>
        <p className="text-xs text-zinc-400">{error ?? "请联系团队管理员重新生成内网邀请链接。"}</p>
      </div>
    );
  }

  return (
    <form
      onSubmit={(e) => void handleSubmit(e)}
      className="w-full max-w-sm space-y-4 rounded-2xl border border-[#2a2f3c] bg-[#14171e] p-6 shadow-2xl"
    >
      <div className="flex items-center gap-3">
        <span className="flex h-10 w-10 items-center justify-center rounded-xl bg-sky-500/15 text-sky-400 ring-1 ring-sky-500/35">
          <AudioLines className="h-5 w-5" />
        </span>
        <div>
          <h1 className="text-base font-semibold text-white">受邀加入 VoxStudio 团队</h1>
          <p className="text-[11px] text-zinc-400">设置账号与密码即可直接入驻（无需邮件）</p>
        </div>
      </div>

      <div className="rounded-xl border border-[#252934] bg-[#0e1015] p-3 text-xs text-zinc-300 space-y-1">
        <div className="flex items-center gap-1.5 text-emerald-300">
          <ShieldCheck className="h-3.5 w-3.5" />
          <span>预设部门：{invite.group_name || "默认制作组"}</span>
        </div>
        {invite.project_title && (
          <div className="text-zinc-400">
            同时加入项目：<strong className="text-zinc-200">{invite.project_title}</strong>（{invite.project_role || "editor"}）
          </div>
        )}
      </div>

      <div className="space-y-2.5">
        <input
          required
          className="w-full rounded-lg border border-[#2a2e39] bg-[#0e0f12] px-3 py-2 text-xs text-zinc-100 outline-none focus:border-sky-400"
          placeholder="登录账号（英文/数字，如 zhangsan）"
          value={username}
          onChange={(e) => setUsername(e.target.value)}
        />
        <input
          required
          className="w-full rounded-lg border border-[#2a2e39] bg-[#0e0f12] px-3 py-2 text-xs text-zinc-100 outline-none focus:border-sky-400"
          placeholder="真实姓名 / 昵称（如 张三）"
          value={displayName}
          onChange={(e) => setDisplayName(e.target.value)}
        />
        <input
          required
          minLength={6}
          type="password"
          className="w-full rounded-lg border border-[#2a2e39] bg-[#0e0f12] px-3 py-2 text-xs text-zinc-100 outline-none focus:border-sky-400"
          placeholder="设置密码（至少 6 位）"
          value={password}
          onChange={(e) => setPassword(e.target.value)}
        />
      </div>

      {error && (
        <div className="rounded-lg border border-rose-500/40 bg-rose-500/10 px-3 py-1.5 text-xs text-rose-300">
          {error}
        </div>
      )}

      <button
        type="submit"
        disabled={submitting}
        className="flex w-full items-center justify-center gap-1.5 rounded-xl bg-sky-500 py-2 text-xs font-semibold text-slate-950 transition hover:bg-sky-400 disabled:opacity-50"
      >
        {submitting ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <CheckCircle2 className="h-3.5 w-3.5" />}
        <span>激活账号并进入工作台</span>
      </button>
    </form>
  );
}
