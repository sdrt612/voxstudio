"use client";

import type { Project } from "@voxstudio/contracts";
import {
  Check,
  Copy,
  Link2,
  Plus,
  ScrollText,
  ShieldCheck,
  Trash2,
  UserPlus,
  Users,
} from "lucide-react";
import { useCallback, useEffect, useState } from "react";

import {
  api,
  type AuditLogDTO,
  type AuthUserDTO,
  type InviteDTO,
  type UserGroupDTO,
} from "@/lib/api";

const SYS_ROLE_LABELS: Record<string, string> = {
  super_admin: "平台管理员",
  admin: "平台管理员",
  member: "普通成员",
  producer: "制片人(旧)",
  writer: "编剧/剪辑(旧)",
  reviewer_1: "初审(旧)",
  reviewer_2: "复审(旧)",
  reviewer_3: "终审(旧)",
};

const PROJECT_ROLES = [
  ["producer", "制片人"],
  ["editor", "制作 / 剪辑"],
  ["reviewer_1", "初审"],
  ["reviewer_2", "复审"],
  ["reviewer_3", "终审"],
  ["viewer", "旁听 / 嘉宾"],
] as const;

export function TeamAdminWorkspace() {
  const [tab, setTab] = useState<"users" | "invites" | "groups" | "audit">("users");
  const [users, setUsers] = useState<AuthUserDTO[]>([]);
  const [groups, setGroups] = useState<UserGroupDTO[]>([]);
  const [invites, setInvites] = useState<InviteDTO[]>([]);
  const [projects, setProjects] = useState<Project[]>([]);
  const [logs, setLogs] = useState<AuditLogDTO[]>([]);
  const [notice, setNotice] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [copiedToken, setCopiedToken] = useState<string | null>(null);

  // Create user form
  const [newUsername, setNewUsername] = useState("");
  const [newDisplay, setNewDisplay] = useState("");
  const [newPass, setNewPass] = useState("");
  const [newRole, setNewRole] = useState("member");
  const [newGroupId, setNewGroupId] = useState("grp-default");

  // Create invite form
  const [invGroupId, setInvGroupId] = useState("grp-default");
  const [invSysRole, setInvSysRole] = useState("member");
  const [invProjId, setInvProjId] = useState("");
  const [invProjRole, setInvProjRole] = useState("editor");
  const [invHours, setInvHours] = useState("72");

  // Create group form
  const [grpName, setGrpName] = useState("");
  const [grpDesc, setGrpDesc] = useState("");
  const [grpQuota, setGrpQuota] = useState("");

  const flash = (msg: string) => {
    setNotice(msg);
    window.setTimeout(() => setNotice(null), 3200);
  };

  const loadAll = useCallback(async () => {
    setError(null);
    try {
      const [u, g, p] = await Promise.all([
        api.listUsers(),
        api.listGroups(),
        api.listProjects(),
      ]);
      setUsers(u);
      setGroups(g);
      setProjects(p);
      const [inv, aud] = await Promise.all([
        api.listInvites().catch(() => [] as InviteDTO[]),
        api.listAuditLogs(100).catch(() => [] as AuditLogDTO[]),
      ]);
      setInvites(inv);
      setLogs(aud);
    } catch (err) {
      setError(err instanceof Error ? err.message : "加载团队数据失败（需要管理员权限）");
    }
  }, []);

  useEffect(() => {
    void loadAll();
  }, [loadAll]);

  const handleCreateUser = async (e: React.FormEvent) => {
    e.preventDefault();
    setError(null);
    try {
      await api.createInternalUser({
        username: newUsername,
        display_name: newDisplay || newUsername,
        password: newPass,
        role: newRole,
        group_id: newGroupId || "grp-default",
      });
      setNewUsername("");
      setNewDisplay("");
      setNewPass("");
      flash("已创建内部成员账号");
      await loadAll();
    } catch (err) {
      setError(err instanceof Error ? err.message : "创建账号失败");
    }
  };

  const handleCreateInvite = async (e: React.FormEvent) => {
    e.preventDefault();
    setError(null);
    try {
      const created = await api.createInvite({
        group_id: invGroupId || "grp-default",
        system_role: invSysRole,
        project_id: invProjId || null,
        project_role: invProjId ? invProjRole : null,
        expires_hours: Math.max(1, Number(invHours) || 72),
      });
      setInvites((prev) => [created, ...prev]);
      flash("已生成一次性内网邀请链接");
    } catch (err) {
      setError(err instanceof Error ? err.message : "生成邀请失败");
    }
  };

  const copyInviteUrl = (token: string) => {
    const url = `${window.location.origin}/invite/${token}`;
    void navigator.clipboard?.writeText(url);
    setCopiedToken(token);
    window.setTimeout(() => setCopiedToken(null), 1800);
    flash("邀请链接已复制，可直接发至微信/钉钉群");
  };

  const handleCreateGroup = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!grpName.trim()) return;
    setError(null);
    try {
      await api.createGroup({
        name: grpName.trim(),
        description: grpDesc.trim(),
        monthly_ai_quota_usd: grpQuota.trim() === "" ? null : Number(grpQuota),
      });
      setGrpName("");
      setGrpDesc("");
      setGrpQuota("");
      flash("已创建部门/用户组");
      await loadAll();
    } catch (err) {
      setError(err instanceof Error ? err.message : "创建用户组失败");
    }
  };

  return (
    <div className="space-y-5">
      <div>
        <h1 className="flex items-center gap-2 text-2xl font-semibold tracking-tight text-white">
          <Users className="h-6 w-6 text-emerald-400" />
          成员与用户组
        </h1>
        <p className="mt-0.5 text-sm text-zinc-400">
          本地私有云团队管理：内部账号直建、一次性邀请链接（免邮件）、部门 AI 配额与全链路操作审计
        </p>
      </div>

      {notice && (
        <div className="rounded-lg border border-emerald-500/40 bg-emerald-500/10 px-4 py-2 text-xs text-emerald-300">
          {notice}
        </div>
      )}
      {error && (
        <div className="rounded-lg border border-rose-500/40 bg-rose-500/10 px-4 py-2 text-xs text-rose-200">
          {error}
        </div>
      )}

      <div className="flex flex-wrap gap-2 border-b border-[#252934] pb-3">
        {([
          ["users", `成员管理 (${users.length})`, UserPlus],
          ["invites", `邀请链接 (${invites.length})`, Link2],
          ["groups", `用户组与配额 (${groups.length})`, ShieldCheck],
          ["audit", `操作审计日志 (${logs.length})`, ScrollText],
        ] as const).map(([key, label, Icon]) => (
          <button
            key={key}
            type="button"
            onClick={() => setTab(key)}
            className={`inline-flex items-center gap-1.5 rounded-lg px-3.5 py-1.5 text-xs font-medium transition ${
              tab === key
                ? "bg-sky-500 text-slate-950"
                : "border border-[#262b36] bg-[#14161b] text-zinc-300 hover:text-white"
            }`}
          >
            <Icon className="h-3.5 w-3.5" />
            {label}
          </button>
        ))}
      </div>

      {tab === "users" && (
        <div className="grid gap-5 lg:grid-cols-12">
          <form onSubmit={(e) => void handleCreateUser(e)} className="studio-card space-y-3 p-4 lg:col-span-4">
            <h2 className="text-sm font-semibold text-white">直接创建内部账号</h2>
            <input required className="studio-input w-full text-xs" placeholder="用户名（如 lisi）" value={newUsername} onChange={(e) => setNewUsername(e.target.value)} />
            <input required className="studio-input w-full text-xs" placeholder="显示姓名（如 李四）" value={newDisplay} onChange={(e) => setNewDisplay(e.target.value)} />
            <input required minLength={6} type="password" className="studio-input w-full text-xs" placeholder="初始密码（至少 6 位）" value={newPass} onChange={(e) => setNewPass(e.target.value)} />
            <div className="grid grid-cols-2 gap-2">
              <select className="studio-input text-xs" value={newRole} onChange={(e) => setNewRole(e.target.value)}>
                <option value="member">普通成员</option>
                <option value="super_admin">平台管理员</option>
              </select>
              <select className="studio-input text-xs" value={newGroupId} onChange={(e) => setNewGroupId(e.target.value)}>
                {groups.map((g) => (
                  <option key={g.group_id} value={g.group_id}>{g.name}</option>
                ))}
              </select>
            </div>
            <button type="submit" className="studio-btn-primary w-full text-xs">
              <Plus className="h-3.5 w-3.5" /> 创建账号
            </button>
          </form>

          <div className="studio-card overflow-x-auto p-4 lg:col-span-8">
            <table className="w-full text-left text-xs">
              <thead className="border-b border-[#252934] text-zinc-500">
                <tr>
                  <th className="py-2">姓名 / 账号</th>
                  <th className="py-2">系统角色</th>
                  <th className="py-2">所属部门</th>
                  <th className="py-2">状态</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-[#1f232d] text-zinc-200">
                {users.map((u) => (
                  <tr key={u.user_id}>
                    <td className="py-2.5">
                      <div className="font-medium text-white">{u.display_name}</div>
                      <div className="font-mono text-[10px] text-zinc-500">{u.username}</div>
                    </td>
                    <td className="py-2.5">
                      <span className="rounded bg-[#222633] px-2 py-0.5 text-[10px]">
                        {SYS_ROLE_LABELS[u.role] ?? u.role}
                      </span>
                    </td>
                    <td className="py-2.5 text-zinc-400">
                      {(u.groups ?? []).map((g) => g.name).join("、") || "—"}
                    </td>
                    <td className="py-2.5">
                      <span className={u.is_active ? "text-emerald-400" : "text-rose-400"}>
                        {u.is_active ? "正常" : "已停用"}
                      </span>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>
      )}

      {tab === "invites" && (
        <div className="grid gap-5 lg:grid-cols-12">
          <form onSubmit={(e) => void handleCreateInvite(e)} className="studio-card space-y-3 p-4 lg:col-span-4">
            <h2 className="text-sm font-semibold text-white">生成一次性邀请链接</h2>
            <p className="text-[11px] text-zinc-500">内网免邮件入驻，发到微信/钉钉群即可点开加入。</p>
            <select className="studio-input w-full text-xs" value={invGroupId} onChange={(e) => setInvGroupId(e.target.value)}>
              {groups.map((g) => (
                <option key={g.group_id} value={g.group_id}>部门：{g.name}</option>
              ))}
            </select>
            <select className="studio-input w-full text-xs" value={invSysRole} onChange={(e) => setInvSysRole(e.target.value)}>
              <option value="member">系统角色：普通成员</option>
              <option value="super_admin">系统角色：平台管理员</option>
            </select>
            <select className="studio-input w-full text-xs" value={invProjId} onChange={(e) => setInvProjId(e.target.value)}>
              <option value="">（可选）同时拉入指定项目</option>
              {projects.map((p) => (
                <option key={p.project_id} value={p.project_id}>{p.title}</option>
              ))}
            </select>
            {invProjId && (
              <select className="studio-input w-full text-xs" value={invProjRole} onChange={(e) => setInvProjRole(e.target.value)}>
                {PROJECT_ROLES.map(([k, lbl]) => (
                  <option key={k} value={k}>项目角色：{lbl}</option>
                ))}
              </select>
            )}
            <label className="flex items-center gap-2 text-xs text-zinc-400">
              <span>有效期</span>
              <input className="studio-input w-20 py-1 text-xs" type="number" min={1} max={720} value={invHours} onChange={(e) => setInvHours(e.target.value)} />
              <span>小时</span>
            </label>
            <button type="submit" className="studio-btn-primary w-full text-xs">
              <Link2 className="h-3.5 w-3.5" /> 生成邀请链接
            </button>
          </form>

          <div className="studio-card space-y-2 p-4 lg:col-span-8">
            {invites.length === 0 ? (
              <div className="py-10 text-center text-xs text-zinc-500">暂无邀请记录</div>
            ) : (
              invites.map((inv) => (
                <div key={inv.token} className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-[#252934] bg-[#0e1015] px-3 py-2 text-xs">
                  <div className="min-w-0">
                    <div className="truncate font-mono text-[11px] text-sky-300">/invite/{inv.token}</div>
                    <div className="text-[10px] text-zinc-500">
                      {inv.used_by ? "已使用" : `有效至 ${new Date(inv.expires_at).toLocaleString("zh-CN")}`} · {inv.system_role}
                    </div>
                  </div>
                  {!inv.used_by && (
                    <button
                      type="button"
                      onClick={() => copyInviteUrl(inv.token)}
                      className="inline-flex items-center gap-1 rounded border border-sky-500/40 bg-sky-500/15 px-2.5 py-1 text-[11px] text-sky-200 hover:bg-sky-500/25"
                    >
                      {copiedToken === inv.token ? <Check className="h-3 w-3" /> : <Copy className="h-3 w-3" />}
                      复制链接
                    </button>
                  )}
                </div>
              ))
            )}
          </div>
        </div>
      )}

      {tab === "groups" && (
        <div className="grid gap-5 lg:grid-cols-12">
          <form onSubmit={(e) => void handleCreateGroup(e)} className="studio-card space-y-3 p-4 lg:col-span-4">
            <h2 className="text-sm font-semibold text-white">新建用户组（部门/栏目）</h2>
            <input required className="studio-input w-full text-xs" placeholder="如：交通台制作组" value={grpName} onChange={(e) => setGrpName(e.target.value)} />
            <input className="studio-input w-full text-xs" placeholder="描述说明" value={grpDesc} onChange={(e) => setGrpDesc(e.target.value)} />
            <input className="studio-input w-full text-xs" type="number" step="0.5" min="0" placeholder="每月 AI 额度上限（USD，留空不限）" value={grpQuota} onChange={(e) => setGrpQuota(e.target.value)} />
            <button type="submit" className="studio-btn-primary w-full text-xs">
              <Plus className="h-3.5 w-3.5" /> 创建用户组
            </button>
          </form>

          <div className="space-y-2.5 lg:col-span-8">
            {groups.map((g) => (
              <div key={g.group_id} className="studio-card flex flex-wrap items-center justify-between gap-3 p-4">
                <div>
                  <div className="flex items-center gap-2">
                    <span className="text-sm font-semibold text-white">{g.name}</span>
                    <span className="rounded bg-[#222633] px-1.5 py-0.5 text-[10px] text-zinc-300">
                      {g.member_count ?? 0} 人
                    </span>
                  </div>
                  <p className="mt-0.5 text-xs text-zinc-400">{g.description || "部门/栏目资产隔离与配额组"}</p>
                </div>
                <div className="flex items-center gap-3 text-xs">
                  <span className="rounded border border-amber-500/35 bg-amber-500/10 px-2.5 py-1 font-mono text-[11px] text-amber-200">
                    月配额：{g.monthly_ai_quota_usd != null ? `$${g.monthly_ai_quota_usd}` : "不限"}
                  </span>
                  {g.group_id !== "grp-default" && (
                    <button
                      type="button"
                      onClick={() => void api.deleteGroup(g.group_id).then(loadAll)}
                      className="text-zinc-500 hover:text-rose-300"
                    >
                      <Trash2 className="h-4 w-4" />
                    </button>
                  )}
                </div>
              </div>
            ))}
          </div>
        </div>
      )}

      {tab === "audit" && (
        <div className="studio-card overflow-x-auto p-4">
          <table className="w-full text-left text-xs">
            <thead className="border-b border-[#252934] text-zinc-500">
              <tr>
                <th className="py-2">时间</th>
                <th className="py-2">操作人</th>
                <th className="py-2">动作</th>
                <th className="py-2">资源</th>
                <th className="py-2">详情</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-[#1f232d] text-zinc-300">
              {logs.map((l) => (
                <tr key={l.id}>
                  <td className="py-2 font-mono text-[10px] text-zinc-500">
                    {new Date(l.created_at).toLocaleString("zh-CN")}
                  </td>
                  <td className="py-2">{l.username} ({l.role})</td>
                  <td className="py-2 font-mono text-[11px] text-sky-300">{l.action}</td>
                  <td className="py-2 font-mono text-[10px] text-zinc-400">{l.resource_type}:{l.resource_id}</td>
                  <td className="py-2 font-mono text-[10px] text-zinc-500">{JSON.stringify(l.detail)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </div>
  );
}
