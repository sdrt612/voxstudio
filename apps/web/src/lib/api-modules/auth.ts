import type { CreationSkill, SystemPromptTemplate } from "@voxstudio/contracts";
import { requestJson } from "./client";

export interface AuthUserDTO {
  user_id: string;
  username: string;
  display_name: string;
  role: string;
  is_system_admin?: boolean;
  is_active: boolean;
  created_at?: string;
  groups?: Array<{ group_id: string; name: string; group_role: string; monthly_ai_quota_usd?: number | null }>;
  preferences?: UserPreferencesDTO;
}

export interface AuthStatusDTO {
  auth_mode: "single_user" | "strict";
  needs_setup: boolean;
  oidc_enabled: boolean;
  oidc_issuer_url: string | null;
}

export interface UserGroupDTO {
  group_id: string;
  name: string;
  description: string;
  monthly_ai_quota_usd: number | null;
  monthly_tts_chars_limit: number | null;
  member_count?: number;
  members?: Array<{ user_id: string; username: string; display_name: string; group_role: string }>;
  created_at: string;
}

export interface InviteDTO {
  token: string;
  group_id: string | null;
  system_role: string;
  project_id: string | null;
  project_role: string | null;
  created_by: string;
  expires_at: string;
  used_by: string | null;
  used_at: string | null;
  created_at: string;
  expired?: boolean;
  used?: boolean;
  group_name?: string | null;
  project_title?: string | null;
}

export interface UserPreferencesDTO {
  user_id?: string;
  keybindings_preset: string;
  keybindings: Record<string, string>;
  editor_prefs: {
    sidebar_expanded?: boolean;
    default_magnetic?: boolean;
    default_playback_rate?: number;
    clip_editor_height?: number;
    [key: string]: unknown;
  };
  updated_at?: string;
}

export interface ProjectMemberDTO {
  user_id: string;
  username: string;
  display_name: string;
  system_role?: string;
  project_role: string;
  added_by?: string | null;
  created_at?: string;
}

export interface EpisodeLockInfo {
  episode_id: string;
  user_id: string;
  username: string;
  display_name: string;
  role: string;
  acquired_at: string;
  expires_at: string;
}

export interface AuditLogDTO {
  id: number;
  user_id: string;
  username: string;
  role: string;
  action: string;
  resource_type: string;
  resource_id: string;
  detail: Record<string, unknown>;
  created_at: string;
}

export type ScopedSystemPromptDTO = SystemPromptTemplate & {
  effective_scope?: "system" | "group" | "project" | "user";
  effective_scope_id?: string | null;
  has_override?: boolean;
};

export type ScopedSkillDTO = CreationSkill & {
  scope_type?: "system" | "group" | "project" | "user";
  scope_id?: string | null;
  created_by?: string | null;
  can_edit?: boolean;
};

export interface AsyncJobDTO {
  job_id: string;
  job_type: string;
  celery_task_id: string | null;
  project_id: string | null;
  episode_id: string | null;
  status: "queued" | "running" | "succeeded" | "failed";
  progress_pct: number;
  message: string;
  result: Record<string, unknown>;
  error_message: string | null;
  created_by: string | null;
  poll_url: string;
  events_url: string;
  created_at: string;
  updated_at: string;
}

let _inMemoryAccessToken: string | null = null;
const JWT_STORAGE_KEY = "voxstudio_jwt";

export const authApi = {
  // Auth, Groups, Invites, Preferences & Audit Logs
  authStatus: () => requestJson<AuthStatusDTO>("/api/v1/auth/status"),
  setupAdmin: (payload: { username: string; password: string; display_name: string }) =>
    requestJson<{ access_token: string; token_type: string; user: AuthUserDTO }>(
      "/api/v1/auth/setup-admin",
      { method: "POST", body: JSON.stringify(payload) },
    ),
  login: (username: string, password: string) =>
    requestJson<{ access_token: string; token_type: string; user: AuthUserDTO }>(
      "/api/v1/auth/login",
      { method: "POST", body: JSON.stringify({ username, password }) },
    ),
  logout: () =>
    requestJson<{ ok: boolean }>("/api/v1/auth/logout", { method: "POST" }),
  enterSingleUser: () =>
    requestJson<{ ok: boolean; user: AuthUserDTO }>("/api/v1/auth/enter-single-user", {
      method: "POST",
    }),
  register: (payload: { username: string; password: string; display_name?: string; role?: string }) =>
    requestJson<{ access_token: string; token_type: string; user: AuthUserDTO }>(
      "/api/v1/auth/register",
      { method: "POST", body: JSON.stringify(payload) },
    ),
  me: () => requestJson<AuthUserDTO>("/api/v1/auth/me"),
  listUsers: () => requestJson<AuthUserDTO[]>("/api/v1/auth/users"),
  createInternalUser: (payload: {
    username: string;
    password: string;
    display_name: string;
    role: string;
    group_id?: string | null;
  }) =>
    requestJson<AuthUserDTO>("/api/v1/auth/users", {
      method: "POST",
      body: JSON.stringify(payload),
    }),
  updateUser: (
    userId: string,
    payload: { display_name?: string; role?: string; is_active?: boolean; password?: string },
  ) =>
    requestJson<AuthUserDTO>(`/api/v1/auth/users/${encodeURIComponent(userId)}`, {
      method: "PATCH",
      body: JSON.stringify(payload),
    }),
  listGroups: () => requestJson<UserGroupDTO[]>("/api/v1/auth/groups"),
  createGroup: (payload: {
    name: string;
    description?: string;
    monthly_ai_quota_usd?: number | null;
    monthly_tts_chars_limit?: number | null;
  }) =>
    requestJson<UserGroupDTO>("/api/v1/auth/groups", {
      method: "POST",
      body: JSON.stringify(payload),
    }),
  updateGroup: (
    groupId: string,
    payload: {
      name?: string;
      description?: string;
      monthly_ai_quota_usd?: number | null;
      monthly_tts_chars_limit?: number | null;
    },
  ) =>
    requestJson<UserGroupDTO>(`/api/v1/auth/groups/${encodeURIComponent(groupId)}`, {
      method: "PATCH",
      body: JSON.stringify(payload),
    }),
  deleteGroup: (groupId: string) =>
    requestJson<void>(`/api/v1/auth/groups/${encodeURIComponent(groupId)}`, { method: "DELETE" }),
  addGroupMember: (groupId: string, userId: string, groupRole = "member") =>
    requestJson<{ ok: boolean }>(
      `/api/v1/auth/groups/${encodeURIComponent(groupId)}/members`,
      { method: "POST", body: JSON.stringify({ user_id: userId, group_role: groupRole }) },
    ),
  removeGroupMember: (groupId: string, userId: string) =>
    requestJson<void>(
      `/api/v1/auth/groups/${encodeURIComponent(groupId)}/members/${encodeURIComponent(userId)}`,
      { method: "DELETE" },
    ),
  listInvites: () => requestJson<InviteDTO[]>("/api/v1/auth/invites"),
  createInvite: (payload: {
    group_id?: string | null;
    system_role?: string;
    project_id?: string | null;
    project_role?: string | null;
    expires_hours?: number;
  }) =>
    requestJson<InviteDTO>("/api/v1/auth/invites", {
      method: "POST",
      body: JSON.stringify(payload),
    }),
  previewInvite: (token: string) =>
    requestJson<InviteDTO>(`/api/v1/auth/invites/${encodeURIComponent(token)}`),
  acceptInvite: (
    token: string,
    payload: { username: string; password: string; display_name: string },
  ) =>
    requestJson<{ access_token: string; token_type: string; user: AuthUserDTO }>(
      `/api/v1/auth/invites/${encodeURIComponent(token)}/accept`,
      { method: "POST", body: JSON.stringify(payload) },
    ),
  getMyPreferences: () => requestJson<UserPreferencesDTO>("/api/v1/auth/preferences"),
  updateMyPreferences: (payload: {
    keybindings_preset: string;
    keybindings: Record<string, string>;
    editor_prefs: Record<string, unknown>;
  }) =>
    requestJson<UserPreferencesDTO>("/api/v1/auth/preferences", {
      method: "PUT",
      body: JSON.stringify(payload),
    }),
  listAuditLogs: (limit = 80, action?: string) => {
    const qs = new URLSearchParams({ limit: String(limit) });
    if (action) qs.set("action", action);
    return requestJson<AuditLogDTO[]>(`/api/v1/auth/audit-logs?${qs.toString()}`);
  },

  // Project Members
  listProjectMembers: (projectId: string) =>
    requestJson<ProjectMemberDTO[]>(
      `/api/v1/projects/${encodeURIComponent(projectId)}/members`,
    ),
  upsertProjectMember: (projectId: string, userId: string, projectRole: string) =>
    requestJson<ProjectMemberDTO>(
      `/api/v1/projects/${encodeURIComponent(projectId)}/members`,
      { method: "POST", body: JSON.stringify({ user_id: userId, project_role: projectRole }) },
    ),
  removeProjectMember: (projectId: string, userId: string) =>
    requestJson<void>(
      `/api/v1/projects/${encodeURIComponent(projectId)}/members/${encodeURIComponent(userId)}`,
      { method: "DELETE" },
    ),

  // Episode Soft Edit Locks
  getEpisodeLock: (episodeId: string) =>
    requestJson<{ episode_id: string; version: number; locked: boolean; lock: EpisodeLockInfo | null }>(
      `/api/v1/episodes/${encodeURIComponent(episodeId)}/lock`,
    ),
  acquireEpisodeLock: (episodeId: string) =>
    requestJson<{ acquired: boolean; is_owner: boolean; version: number; lock: EpisodeLockInfo }>(
      `/api/v1/episodes/${encodeURIComponent(episodeId)}/lock/acquire`,
      { method: "POST" },
    ),
  releaseEpisodeLock: (episodeId: string) =>
    requestJson<{ released: boolean }>(
      `/api/v1/episodes/${encodeURIComponent(episodeId)}/lock/release`,
      { method: "POST" },
    ),
  takeoverEpisodeLock: (episodeId: string) =>
    requestJson<{
      acquired: boolean;
      is_owner: boolean;
      version: number;
      safety_snapshot_id: string | null;
      lock: EpisodeLockInfo;
    }>(`/api/v1/episodes/${encodeURIComponent(episodeId)}/lock/takeover`, { method: "POST" }),

  // Media Visibility
  updateMediaVisibility: (
    assetId: string,
    payload: { visibility: "private" | "group" | "public"; group_id?: string | null },
  ) =>
    requestJson<{ media_asset_id: string; visibility: string; owner_id: string | null; group_id: string | null }>(
      `/api/v1/media/${encodeURIComponent(assetId)}/visibility`,
      { method: "PATCH", body: JSON.stringify(payload) },
    ),

  // Scoped Prompt & Skill helpers
  shareSkillToProject: (skillId: string, projectId: string) =>
    requestJson<ScopedSkillDTO>(
      `/api/v1/prompts/skills/${encodeURIComponent(skillId)}/share-to-project`,
      { method: "POST", body: JSON.stringify({ project_id: projectId }) },
    ),
  bookmarkSkillToUser: (skillId: string) =>
    requestJson<ScopedSkillDTO>(
      `/api/v1/prompts/skills/${encodeURIComponent(skillId)}/bookmark`,
      { method: "POST" },
    ),

  // Async Jobs & SSE Progress
  getJob: (jobId: string) =>
    requestJson<AsyncJobDTO>(`/api/v1/jobs/${encodeURIComponent(jobId)}`),
  listJobs: (params?: { project_id?: string; episode_id?: string; limit?: number }) => {
    const qs = new URLSearchParams();
    if (params?.project_id) qs.set("project_id", params.project_id);
    if (params?.episode_id) qs.set("episode_id", params.episode_id);
    if (params?.limit) qs.set("limit", String(params.limit));
    const suffix = qs.toString() ? `?${qs.toString()}` : "";
    return requestJson<AsyncJobDTO[]>(`/api/v1/jobs${suffix}`);
  },
  waitForJob: (jobId: string, onProgress?: (job: AsyncJobDTO) => void): Promise<AsyncJobDTO> =>
    new Promise((resolve, reject) => {
      let settled = false;
      let timer: number | undefined;
      let consecutiveErrors = 0;

      const finish = (job: AsyncJobDTO) => {
        if (settled) return;
        settled = true;
        if (timer !== undefined) window.clearInterval(timer);
        onProgress?.(job);
        if (job.status === "succeeded") resolve(job);
        else reject(new Error(job.error_message || job.message || "任务失败"));
      };

      const pollOnce = async () => {
        if (settled) return;
        try {
          const job = await requestJson<AsyncJobDTO>(`/api/v1/jobs/${encodeURIComponent(jobId)}`);
          consecutiveErrors = 0;
          onProgress?.(job);
          if (job.status === "succeeded" || job.status === "failed") {
            finish(job);
          }
        } catch (err) {
          consecutiveErrors += 1;
          if (consecutiveErrors >= 3 && !settled) {
            settled = true;
            if (timer !== undefined) window.clearInterval(timer);
            reject(err);
          }
        }
      };

      // Use immediate + interval HTTP polling rather than EventSource, which stalls behind Next.js proxy buffering.
      void pollOnce();
      timer = window.setInterval(() => {
        void pollOnce();
      }, 600);
    }),


};
