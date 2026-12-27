import type {
  AssetKind,
  BroadcastPackaging,
  CanvasGraph,
  CharacterBible,
  CopyrightMetadata,
  CreationSkill,
  EffectChainNode,
  EffectTier,
  Episode,
  MediaAsset,
  MediaSearchHit,
  PeaksData,
  PluginCapability,
  PluginConfig,
  PluginConfigCreate,
  PluginConfigUpdate,
  Project,
  ProjectMode,
  QuickPromptTemplate,
  ReviewAnnotation,
  ReviewStage,
  ReviewStatus,
  ScriptIR,
  ScriptLine,
  SkillCategory,
  SystemPromptTemplate,
  TimelineJSON,
  VersionSnapshot,
  VoiceRightsMetadata,
} from "@voxstudio/contracts";

export interface HealthResponse {
  status: string;
  service: string;
  contract_version: string;
  components: Record<string, { status: string; [key: string]: unknown }>;
}

export interface EffectPresetDTO {
  preset_id: string;
  name: string;
  category: string;
  tier: EffectTier;
  is_public: boolean;
  chain: EffectChainNode[];
  created_by: string | null;
  created_at: string;
}

export interface RenderResult {
  render_id: string;
  media_asset: MediaAsset;
  wav_download_path?: string;
  opus_download_path?: string | null;
  report: {
    duration_ms: number;
    sample_rate: number;
    bit_depth: number;
    channels: number;
    integrated_lufs: number;
    true_peak_dbtp: number;
    loudness_preset: string;
    tracks_rendered: number;
    clips_rendered: number;
  };
}

export interface EpisodeRenderRecord {
  render_id: string;
  episode_id: string;
  project_id: string | null;
  loudness_preset: string;
  status: string;
  created_at: string;
  updated_at: string;
  error_message: string | null;
  report: RenderResult["report"] | null;
  media_asset: MediaAsset | null;
  wav_download_path: string | null;
  opus_download_path: string | null;
  preview_stream_path: string | null;
}

export interface ExportDAWResult {
  export_id: string;
  zip_s3_key: string;
  zip_url: string;
  zip_download_path: string;
  rpp_s3_key: string | null;
  rpp_download_path: string | null;
  sesx_s3_key: string | null;
  sesx_download_path: string | null;
  rpp_content: string | null;
  sesx_content: string | null;
}

export interface MeteringResponse {
  totals: {
    total_calls: number;
    succeeded_calls: number;
    failed_calls: number;
    avg_latency_ms: number;
    total_audio_duration_ms: number;
    estimated_cost_usd: number;
  };
  by_plugin: Array<{
    plugin_id: string;
    capability: string;
    call_count: number;
    avg_latency_ms: number;
    total_audio_duration_ms: number;
    estimated_cost_usd: number;
  }>;
  recent_logs: Array<{
    id: number;
    plugin_id: string;
    capability: string;
    project_id: string | null;
    status: string;
    latency_ms: number;
    audio_duration_ms: number;
    estimated_cost_usd: number;
    error_message: string | null;
    created_at: string;
  }>;
}

export interface BroadcastQAReport {
  episode_id: string;
  overall_status: "pass" | "warning" | "fail";
  score: number;
  asr_summary: { checked: number; passed: number; warning: number; failed: number };
  asr_issues: Array<{
    line_id: string;
    status: string;
    cer: number;
    text: string;
    transcript: string;
  }>;
  splice_warnings: Array<{
    track_id: string;
    clip_id: string;
    fade_in_ms: number;
    fade_out_ms: number;
    message: string;
  }>;
  has_room_tone: boolean;
  loudness: {
    preset: string;
    source?: "latest_master" | "raw_mix" | "simulated_master" | string;
    master_asset_id?: string;
    target_lufs: number;
    target_true_peak_dbtp: number;
    measured_lufs: number;
    measured_true_peak_dbtp: number;
    raw_mix_lufs?: number | null;
    raw_mix_true_peak_dbtp?: number | null;
    passed: boolean;
  } | null;
  open_annotations: number;
  recommendations: string[];
}

export interface EditingAdviceReport {
  episode_id: string;
  llm_plugin_id: string;
  stats: {
    long_gaps: number;
    has_bgm: boolean;
    has_room_tone: boolean;
    overlap_clips: number;
  };
  suggestions: string[];
  proposed_adjustments: Array<{
    clip_id: string;
    action: string;
    from_gap_ms: number;
    target_gap_ms: number;
    reason: string;
  }>;
  adjustments_applied: boolean;
}

export interface MusicRecommendReport {
  episode_id: string;
  scenes: Array<{
    scene_id: string;
    scene_title: string;
    query: string;
    expanded_query?: string;
    expanded_keywords?: string[];
    llm_plugin_id?: string;
    search_plugin_id: string;
    local_semantic_hits?: Array<MediaAsset & { similarity_score?: number }>;
    hits: MediaSearchHit[];
  }>;
}

export interface CanvasDiffSummary {
  added_clips: Array<{ clip_id: string; source_node_id: string | null; track_type: string; start_ms: number }>;
  updated_takes: Array<{ clip_id: string; source_node_id: string | null; old_asset_id: string; new_asset_id: string }>;
  updated_fx: number;
  removed_clips: number;
  preserved_manual_edits: number;
  summary_lines: string[];
}

export interface AIGenerateCanvasResult {
  canvas: CanvasGraph;
  stats: {
    scenes: number;
    takes: number;
    fx_nodes: number;
    sfx_nodes: number;
    bgm_nodes: number;
    room_tone_nodes: number;
    sticky_notes: number;
    preserved_locked: number;
  };
  llm_plugin_id: string | null;
}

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

export function getAuthToken(): string | null {
  if (_inMemoryAccessToken) return _inMemoryAccessToken;
  if (typeof window === "undefined") return null;
  return window.localStorage.getItem(JWT_STORAGE_KEY);
}

export function setAuthToken(token: string | null): void {
  _inMemoryAccessToken = token;
  if (typeof window === "undefined") return;
  if (token) window.localStorage.setItem(JWT_STORAGE_KEY, token);
  else window.localStorage.removeItem(JWT_STORAGE_KEY);
}

let _refreshingPromise: Promise<boolean> | null = null;

async function tryRefreshAccessToken(): Promise<boolean> {
  if (_refreshingPromise) return _refreshingPromise;
  _refreshingPromise = (async () => {
    try {
      const resp = await fetch("/api/v1/auth/refresh", {
        method: "POST",
        credentials: "include",
        cache: "no-store",
      });
      if (!resp.ok) return false;
      const data = (await resp.json()) as { access_token?: string };
      if (data.access_token) {
        setAuthToken(data.access_token);
        return true;
      }
      return false;
    } catch {
      return false;
    } finally {
      _refreshingPromise = null;
    }
  })();
  return _refreshingPromise;
}

async function requestJson<T>(url: string, init?: RequestInit, _retried = false): Promise<T> {
  const token = getAuthToken();
  const resp = await fetch(url, {
    ...init,
    credentials: "include",
    headers: {
      ...(init?.body instanceof FormData ? {} : { "Content-Type": "application/json" }),
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
      ...(init?.headers ?? {}),
    },
    cache: "no-store",
  });
  if (resp.status === 401 && !_retried && !url.includes("/api/v1/auth/")) {
    const refreshed = await tryRefreshAccessToken();
    if (refreshed) return requestJson<T>(url, init, true);
  }
  if (!resp.ok) {
    let detail = `${resp.status} ${resp.statusText}`;
    try {
      const body = (await resp.json()) as { detail?: string };
      if (body.detail) detail = body.detail;
    } catch {
      // ignore non-json error body
    }
    throw new Error(detail);
  }
  if (resp.status === 204) {
    return undefined as T;
  }
  return (await resp.json()) as T;
}

export function getPreviewAudioUrl(assetId: string): string {
  return `/api/v1/media/${encodeURIComponent(assetId)}/stream/preview`;
}

export function mediaDownloadUrl(assetId: string, format: "wav" | "opus" = "wav"): string {
  return `/api/v1/media/${encodeURIComponent(assetId)}/download?format=${format}`;
}

export function getVideoStreamUrl(assetId: string): string {
  return `/api/v1/media/${encodeURIComponent(assetId)}/stream/video`;
}

export const api = {
  getHealth: () => requestJson<HealthResponse>("/api/health"),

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
  listJobs: (params?: { project_id?: string; episode_id?: string }) => {
    const qs = new URLSearchParams();
    if (params?.project_id) qs.set("project_id", params.project_id);
    if (params?.episode_id) qs.set("episode_id", params.episode_id);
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

  // Projects
  listProjects: () => requestJson<Project[]>("/api/v1/projects"),
  getProject: (projectId: string) =>
    requestJson<Project>(`/api/v1/projects/${encodeURIComponent(projectId)}`),
  createProject: (payload: {
    title: string;
    mode: ProjectMode;
    description?: string;
    cover_preset?: string | null;
    initial_episode_title?: string;
    initial_hosts?: string[];
    program_format?: string | null;
    default_skill_ids?: string[] | null;
    target_duration_s?: number | null;
    broadcast_packaging?: BroadcastPackaging | null;
  }) =>
    requestJson<Project>("/api/v1/projects", {
      method: "POST",
      body: JSON.stringify(payload),
    }),
  updateProject: (
    projectId: string,
    payload: {
      title?: string;
      mode?: ProjectMode;
      description?: string;
      cover_preset?: string | null;
      clear_cover?: boolean;
      program_format?: string | null;
      default_skill_ids?: string[] | null;
      target_duration_s?: number | null;
      broadcast_packaging?: BroadcastPackaging | null;
    },
  ) =>
    requestJson<Project>(`/api/v1/projects/${encodeURIComponent(projectId)}`, {
      method: "PATCH",
      body: JSON.stringify(payload),
    }),
  uploadProjectCover: (projectId: string, file: File) => {
    const fd = new FormData();
    fd.append("file", file);
    return requestJson<Project>(`/api/v1/projects/${encodeURIComponent(projectId)}/cover`, {
      method: "POST",
      body: fd,
    });
  },
  deleteProject: (projectId: string) =>
    requestJson<void>(`/api/v1/projects/${encodeURIComponent(projectId)}`, {
      method: "DELETE",
    }),

  // Episodes
  createEpisode: (projectId: string, title: string) =>
    requestJson<Episode>(`/api/v1/projects/${encodeURIComponent(projectId)}/episodes`, {
      method: "POST",
      body: JSON.stringify({ title }),
    }),
  setEpisodeTemplate: (projectId: string, episodeId: string) =>
    requestJson<Project>(
      `/api/v1/projects/${encodeURIComponent(projectId)}/episodes/${encodeURIComponent(episodeId)}/set-template`,
      { method: "POST" },
    ),
  cloneEpisode: (
    projectId: string,
    payload: {
      title: string;
      source_episode_id?: string | null;
      inherit_script_structure?: boolean;
      clear_dialogue_takes?: boolean;
      inherit_packaging_tracks?: boolean;
    },
  ) =>
    requestJson<{
      episode: Episode;
      cloned_from_episode_id: string;
      inherited_summary: string[];
    }>(`/api/v1/projects/${encodeURIComponent(projectId)}/episodes/clone`, {
      method: "POST",
      body: JSON.stringify(payload),
    }),
  updateEpisode: (
    projectId: string,
    episodeId: string,
    payload: { title?: string; review_stage?: ReviewStage },
  ) =>
    requestJson<Episode>(
      `/api/v1/projects/${encodeURIComponent(projectId)}/episodes/${encodeURIComponent(episodeId)}`,
      { method: "PATCH", body: JSON.stringify(payload) },
    ),
  deleteEpisode: (projectId: string, episodeId: string) =>
    requestJson<void>(
      `/api/v1/projects/${encodeURIComponent(projectId)}/episodes/${encodeURIComponent(episodeId)}`,
      { method: "DELETE" },
    ),

  // Snapshots
  createSnapshot: (projectId: string, episodeId: string, label: string) =>
    requestJson<VersionSnapshot>(
      `/api/v1/projects/${encodeURIComponent(projectId)}/episodes/${encodeURIComponent(episodeId)}/snapshots`,
      { method: "POST", body: JSON.stringify({ label, created_by: "director" }) },
    ),
  restoreSnapshot: (projectId: string, episodeId: string, snapshotId: string) =>
    requestJson<Episode>(
      `/api/v1/projects/${encodeURIComponent(projectId)}/episodes/${encodeURIComponent(episodeId)}/snapshots/${encodeURIComponent(snapshotId)}/restore`,
      { method: "POST" },
    ),

  // Characters
  listCharacters: (projectId: string) =>
    requestJson<CharacterBible[]>(
      `/api/v1/projects/${encodeURIComponent(projectId)}/characters`,
    ),
  createCharacter: (
    projectId: string,
    payload: {
      name: string;
      aliases?: string[];
      voice_asset_id?: string | null;
      preferred_tts_plugin_id?: string | null;
    },
  ) =>
    requestJson<CharacterBible>(
      `/api/v1/projects/${encodeURIComponent(projectId)}/characters`,
      { method: "POST", body: JSON.stringify(payload) },
    ),
  updateCharacter: (
    projectId: string,
    characterId: string,
    payload: {
      name?: string;
      aliases?: string[];
      voice_asset_id?: string | null;
      preferred_tts_plugin_id?: string | null;
      default_params?: Record<string, unknown>;
    },
  ) =>
    requestJson<CharacterBible>(
      `/api/v1/projects/${encodeURIComponent(projectId)}/characters/${encodeURIComponent(characterId)}`,
      { method: "PATCH", body: JSON.stringify(payload) },
    ),
  deleteCharacter: (projectId: string, characterId: string) =>
    requestJson<void>(
      `/api/v1/projects/${encodeURIComponent(projectId)}/characters/${encodeURIComponent(characterId)}`,
      { method: "DELETE" },
    ),

  // Script Studio
  getScript: (episodeId: string) =>
    requestJson<ScriptIR>(`/api/v1/episodes/${encodeURIComponent(episodeId)}/script`),
  saveScript: (episodeId: string, script: ScriptIR) =>
    requestJson<ScriptIR>(`/api/v1/episodes/${encodeURIComponent(episodeId)}/script`, {
      method: "PUT",
      body: JSON.stringify(script),
    }),
  segmentScript: (
    episodeId: string,
    payload: {
      raw_text: string;
      llm_plugin_id?: string | null;
      auto_create_characters?: boolean;
      production_mode?: "per_line" | "seed_audio_omni";
      skill_ids?: string[];
      style_preset?: "auto" | "radio_drama" | "radio_program" | "audiobook" | "video_dubbing";
    },
  ) =>
    requestJson<{
      script_ir: ScriptIR;
      llm_plugin_id: string;
      editing_suggestions: string[];
    }>(`/api/v1/episodes/${encodeURIComponent(episodeId)}/script/segment`, {
      method: "POST",
      body: JSON.stringify(payload),
    }),
  pushScriptToTimeline: (
    episodeId: string,
    payload?: { apply_broadcast_packaging?: boolean; auto_synthesize_missing?: boolean },
  ) =>
    requestJson<{
      timeline: TimelineJSON;
      clip_count: number;
      scene_count: number;
    }>(`/api/v1/episodes/${encodeURIComponent(episodeId)}/script/push-to-timeline`, {
      method: "POST",
      body: JSON.stringify(payload ?? {}),
    }),
  quickProduceEpisode: (
    episodeId: string,
    payload: {
      raw_text: string;
      style_preset?: "auto" | "radio_drama" | "radio_program" | "audiobook" | "video_dubbing";
      production_mode?: "auto" | "per_line" | "seed_audio_omni";
      skill_ids?: string[];
      llm_plugin_id?: string | null;
      tts_plugin_id?: string | null;
      apply_broadcast_packaging?: boolean;
      async_mode?: boolean;
    },
  ) =>
    requestJson<AsyncJobDTO>(`/api/v1/episodes/${encodeURIComponent(episodeId)}/quick-produce`, {
      method: "POST",
      body: JSON.stringify({ async_mode: true, ...payload }),
    }),
  synthesizeSceneOmni: (
    episodeId: string,
    sceneId: string,
    payload?: {
      tts_plugin_id?: string | null;
      prompt_override?: string | null;
      credit_ceiling?: number | null;
      reference_video_url?: string | null;
      omni_params?: Record<string, unknown> | null;
    },
  ) =>
    requestJson<{
      scene_id: string;
      prompt: string;
      character_refs: string[];
      take: Record<string, unknown>;
      media_asset: MediaAsset;
      plugin_id: string;
      script_ir: ScriptIR;
    }>(
      `/api/v1/episodes/${encodeURIComponent(episodeId)}/script/scenes/${encodeURIComponent(sceneId)}/synthesize-omni`,
      { method: "POST", body: JSON.stringify(payload ?? {}) },
    ),
  synthesizeLine: (
    episodeId: string,
    lineId: string,
    payload: {
      tts_plugin_id?: string | null;
      voice_asset_id?: string | null;
      run_asr_qa?: boolean;
      simulate_asr_error?: boolean;
    },
  ) =>
    requestJson<{
      line: ScriptLine;
      media_asset: MediaAsset;
      qa_report: ScriptLine["qa_report"];
      plugin_id: string;
    }>(
      `/api/v1/episodes/${encodeURIComponent(episodeId)}/script/lines/${encodeURIComponent(lineId)}/synthesize`,
      { method: "POST", body: JSON.stringify(payload) },
    ),
  synthesizeAllLines: (
    episodeId: string,
    payload: { only_missing?: boolean; tts_plugin_id?: string | null; run_asr_qa?: boolean },
  ) =>
    requestJson<{ script_ir: ScriptIR; synthesized_count: number }>(
      `/api/v1/episodes/${encodeURIComponent(episodeId)}/script/synthesize-all`,
      { method: "POST", body: JSON.stringify(payload) },
    ),
  submitBatchTtsJob: (
    episodeId: string,
    payload: { only_missing?: boolean; tts_plugin_id?: string | null; run_asr_qa?: boolean },
  ) =>
    requestJson<AsyncJobDTO>(
      `/api/v1/episodes/${encodeURIComponent(episodeId)}/script/synthesize-all`,
      { method: "POST", body: JSON.stringify({ ...payload, async_mode: true }) },
    ),

  // Canvas & Timeline (Phase 3)
  getCanvas: (episodeId: string) =>
    requestJson<CanvasGraph>(`/api/v1/episodes/${encodeURIComponent(episodeId)}/canvas`),
  saveCanvas: (episodeId: string, canvas: CanvasGraph) =>
    requestJson<CanvasGraph>(`/api/v1/episodes/${encodeURIComponent(episodeId)}/canvas`, {
      method: "PUT",
      body: JSON.stringify(canvas),
    }),
  seedCanvasFromScript: (episodeId: string) =>
    requestJson<CanvasGraph>(
      `/api/v1/episodes/${encodeURIComponent(episodeId)}/canvas/seed-from-script`,
      { method: "POST" },
    ),
  aiGenerateCanvas: (
    episodeId: string,
    options?: {
      llm_plugin_id?: string | null;
      search_plugin_id?: string | null;
      preserve_locked?: boolean;
      auto_bind_assets?: boolean;
      generation_mode?: "per_line" | "seed_audio_omni" | "hybrid";
    },
  ) =>
    requestJson<AIGenerateCanvasResult>(
      `/api/v1/episodes/${encodeURIComponent(episodeId)}/canvas/ai-generate`,
      { method: "POST", body: JSON.stringify(options ?? {}) },
    ),
  submitCanvasMaterializeJob: (
    episodeId: string,
    options?: {
      auto_generate_music_fallback?: boolean;
      run_asr_qa?: boolean;
      concurrency?: number;
    },
  ) =>
    requestJson<AsyncJobDTO>(
      `/api/v1/episodes/${encodeURIComponent(episodeId)}/canvas/materialize`,
      { method: "POST", body: JSON.stringify({ ...(options ?? {}), async_mode: true }) },
    ),
  diffCanvasToTimeline: (
    episodeId: string,
    options?: {
      auto_synthesize_missing?: boolean;
      ripple_on_take_change?: boolean;
    },
  ) =>
    requestJson<CanvasDiffSummary>(
      `/api/v1/episodes/${encodeURIComponent(episodeId)}/canvas/diff`,
      { method: "POST", body: JSON.stringify({ ...(options ?? {}), mode: "incremental" }) },
    ),
  syncCanvasNodeToTimeline: (
    episodeId: string,
    nodeId: string,
    options?: { preserve_trim?: boolean; ripple_following?: boolean },
  ) =>
    requestJson<{ updated_clip_ids: string[]; timeline: TimelineJSON }>(
      `/api/v1/episodes/${encodeURIComponent(episodeId)}/canvas/nodes/${encodeURIComponent(nodeId)}/sync-to-timeline`,
      { method: "POST", body: JSON.stringify(options ?? {}) },
    ),
  compileCanvasToTimeline: (
    episodeId: string,
    options?: {
      auto_synthesize_missing?: boolean;
      sync_review_notes?: boolean;
      default_gap_ms?: number;
      overlap_lead_ms?: number;
      mode?: "replace" | "incremental";
      ripple_on_take_change?: boolean;
      apply_broadcast_packaging?: boolean;
    },
  ) =>
    requestJson<TimelineJSON>(
      `/api/v1/episodes/${encodeURIComponent(episodeId)}/canvas/compile`,
      {
        method: "POST",
        ...(options ? { body: JSON.stringify(options) } : {}),
      },
    ),
  synthesizeCanvasNode: (
    episodeId: string,
    payload: {
      node_id: string;
      line_id?: string | null;
      character_name?: string;
      text: string;
      prompt_directive?: string | null;
      emotion_tag?: string;
      tts_plugin_id?: string | null;
      voice_asset_id?: string | null;
      voice_id?: string | null;
      scenario?: string | null;
      model?: string | null;
      params?: Record<string, unknown>;
      run_asr_qa?: boolean;
    },
  ) =>
    requestJson<{
      line_id: string;
      take: Record<string, unknown>;
      takes: Record<string, unknown>[];
      active_take_id: string;
      media_asset: MediaAsset;
      plugin_id: string;
    }>(`/api/v1/episodes/${encodeURIComponent(episodeId)}/canvas/synthesize-node`, {
      method: "POST",
      body: JSON.stringify(payload),
    }),
  getTimeline: (episodeId: string) =>
    requestJson<TimelineJSON>(`/api/v1/episodes/${encodeURIComponent(episodeId)}/timeline`),
  saveTimeline: (episodeId: string, timeline: TimelineJSON) =>
    requestJson<TimelineJSON>(`/api/v1/episodes/${encodeURIComponent(episodeId)}/timeline`, {
      method: "PUT",
      body: JSON.stringify(timeline),
    }),
  patchTimelineClip: (
    episodeId: string,
    payload: {
      text: string;
      tts_plugin_id?: string | null;
      character_id?: string | null;
      emotion_tag?: string;
      speed_factor?: number;
      target_duration_ms?: number | null;
      voice_id?: string | null;
    },
  ) =>
    requestJson<{ media_asset: MediaAsset; plugin_id: string }>(
      `/api/v1/episodes/${encodeURIComponent(episodeId)}/timeline/patch-clip`,
      {
        method: "POST",
        body: JSON.stringify(payload),
      },
    ),

  // FX Presets & Loop Audition (Phase 3)
  listFxPresets: () => requestJson<EffectPresetDTO[]>("/api/v1/fx/presets"),
  createFxPreset: (payload: {
    name: string;
    category?: string;
    tier?: EffectTier;
    is_public?: boolean;
    chain: EffectChainNode[];
  }) =>
    requestJson<EffectPresetDTO>("/api/v1/fx/presets", {
      method: "POST",
      body: JSON.stringify(payload),
    }),
  deleteFxPreset: (presetId: string) =>
    requestJson<void>(`/api/v1/fx/presets/${encodeURIComponent(presetId)}`, {
      method: "DELETE",
    }),
  auditionFxLoop: async (payload: {
    media_asset_id: string;
    start_ms: number;
    duration_ms: number;
    effect_chain: EffectChainNode[];
    project_id?: string | null;
  }): Promise<Blob> => {
    const resp = await fetch("/api/v1/fx/audition", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload),
    });
    if (!resp.ok) {
      throw new Error(`试听渲染失败 (${resp.status})`);
    }
    return resp.blob();
  },

  // Render & DAW Export (sync or async job)
  renderTimeline: (payload: {
    timeline: TimelineJSON;
    project_id?: string | null;
    output_name?: string;
    async_mode?: boolean;
  }) =>
    requestJson<RenderResult>("/api/v1/render/timeline", {
      method: "POST",
      body: JSON.stringify(payload),
    }),
  submitRenderTimelineJob: (payload: {
    timeline: TimelineJSON;
    project_id?: string | null;
    output_name?: string;
  }) =>
    requestJson<AsyncJobDTO>("/api/v1/render/timeline", {
      method: "POST",
      body: JSON.stringify({ ...payload, async_mode: true }),
    }),
  listEpisodeRenders: (episodeId: string) =>
    requestJson<EpisodeRenderRecord[]>(
      `/api/v1/render/episodes/${encodeURIComponent(episodeId)}/renders`,
    ),
  submitExportDawJob: (payload: {
    timeline: TimelineJSON;
    project_title?: string;
    project_id?: string | null;
    formats?: string[];
  }) =>
    requestJson<AsyncJobDTO>("/api/v1/render/export-daw", {
      method: "POST",
      body: JSON.stringify({ ...payload, async_mode: true }),
    }),

  // Review Annotations & Metering (Phase 4)
  listAnnotations: (episodeId: string) =>
    requestJson<ReviewAnnotation[]>(
      `/api/v1/review/episodes/${encodeURIComponent(episodeId)}/annotations`,
    ),
  createAnnotation: (
    episodeId: string,
    payload: {
      reviewer_id?: string;
      reviewer_name?: string;
      stage: ReviewStage;
      timestamp_ms: number;
      linked_line_id?: string | null;
      linked_clip_id?: string | null;
      comment: string;
    },
  ) =>
    requestJson<ReviewAnnotation>(
      `/api/v1/review/episodes/${encodeURIComponent(episodeId)}/annotations`,
      { method: "POST", body: JSON.stringify(payload) },
    ),
  updateAnnotation: (
    episodeId: string,
    annotationId: string,
    payload: { comment?: string; stage?: ReviewStage; status?: ReviewStatus },
  ) =>
    requestJson<ReviewAnnotation>(
      `/api/v1/review/episodes/${encodeURIComponent(episodeId)}/annotations/${encodeURIComponent(annotationId)}`,
      { method: "PATCH", body: JSON.stringify(payload) },
    ),
  deleteAnnotation: (episodeId: string, annotationId: string) =>
    requestJson<void>(
      `/api/v1/review/episodes/${encodeURIComponent(episodeId)}/annotations/${encodeURIComponent(annotationId)}`,
      { method: "DELETE" },
    ),
  advanceReviewStage: (
    episodeId: string,
    payload: { target_stage?: ReviewStage; require_all_resolved?: boolean },
  ) =>
    requestJson<{ episode_id: string; previous_stage: ReviewStage; review_stage: ReviewStage }>(
      `/api/v1/review/episodes/${encodeURIComponent(episodeId)}/advance-stage`,
      { method: "POST", body: JSON.stringify(payload) },
    ),
  getPluginMetering: (projectId?: string) =>
    requestJson<MeteringResponse>(
      projectId
        ? `/api/v1/review/metering?project_id=${encodeURIComponent(projectId)}`
        : "/api/v1/review/metering",
    ),

  // Built-in Agents (Phase 4)
  runEditingAdviceAgent: (episodeId: string, applyAdjustments = false) =>
    requestJson<EditingAdviceReport>(
      `/api/v1/agents/episodes/${encodeURIComponent(episodeId)}/editing-advice`,
      { method: "POST", body: JSON.stringify({ apply_adjustments: applyAdjustments }) },
    ),
  runBroadcastQaAgent: (episodeId: string, measureLoudness = true, checkRawMix = false) =>
    requestJson<BroadcastQAReport>(
      `/api/v1/agents/episodes/${encodeURIComponent(episodeId)}/qa-report`,
      { method: "POST", body: JSON.stringify({ measure_loudness: measureLoudness, check_raw_mix: checkRawMix }) },
    ),
  submitBroadcastQaJob: (episodeId: string, measureLoudness = true, checkRawMix = false) =>
    requestJson<AsyncJobDTO>(
      `/api/v1/agents/episodes/${encodeURIComponent(episodeId)}/qa-report`,
      {
        method: "POST",
        body: JSON.stringify({ measure_loudness: measureLoudness, check_raw_mix: checkRawMix, async_mode: true }),
      },
    ),
  runMusicRecommendAgent: (episodeId: string) =>
    requestJson<MusicRecommendReport>(
      `/api/v1/agents/episodes/${encodeURIComponent(episodeId)}/recommend-music`,
      { method: "POST", body: JSON.stringify({}) },
    ),
  exportDaw: (payload: {
    timeline: TimelineJSON;
    project_title?: string;
    project_id?: string | null;
    formats?: string[];
  }) =>
    requestJson<ExportDAWResult>("/api/v1/render/export-daw", {
      method: "POST",
      body: JSON.stringify(payload),
    }),

  // Plugins
  listPlugins: (capability?: PluginCapability) =>
    requestJson<PluginConfig[]>(
      capability
        ? `/api/v1/plugins?capability=${encodeURIComponent(capability)}`
        : "/api/v1/plugins",
    ),
  createPlugin: (payload: PluginConfigCreate) =>
    requestJson<PluginConfig>("/api/v1/plugins", {
      method: "POST",
      body: JSON.stringify(payload),
    }),
  updatePlugin: (pluginId: string, payload: PluginConfigUpdate) =>
    requestJson<PluginConfig>(`/api/v1/plugins/${encodeURIComponent(pluginId)}`, {
      method: "PATCH",
      body: JSON.stringify(payload),
    }),
  deletePlugin: (pluginId: string) =>
    requestJson<void>(`/api/v1/plugins/${encodeURIComponent(pluginId)}`, {
      method: "DELETE",
    }),
  checkPluginHealth: (pluginId: string) =>
    requestJson<Record<string, unknown>>(
      `/api/v1/plugins/${encodeURIComponent(pluginId)}/health`,
      { method: "POST" },
    ),
  invokePlugin: (
    capability: PluginCapability,
    body: Record<string, unknown>,
    pluginId?: string,
  ) =>
    requestJson<{ plugin_id: string; capability: string; result: Record<string, unknown> }>(
      `/api/v1/plugins/invoke/${encodeURIComponent(capability)}${pluginId ? `?plugin_id=${encodeURIComponent(pluginId)}` : ""}`,
      { method: "POST", body: JSON.stringify(body) },
    ),
  configureMiniMaxApiKey: (payload: { api_key: string; enable?: boolean }) =>
    requestJson<{ configured: boolean; enabled: boolean; plugins: PluginConfig[] }>(
      "/api/v1/plugins/presets/minimax/api-key",
      { method: "POST", body: JSON.stringify({ api_key: payload.api_key, enable: payload.enable ?? true }) },
    ),
  configureJimengPreset: (payload: {
    endpoint_url: string;
    api_key?: string | null;
    enable?: boolean;
    max_credits_tts?: number;
    max_credits_music?: number;
    default_scenario?: "omni-dubbing" | "text-reading";
  }) =>
    requestJson<{
      configured: boolean;
      enabled: boolean;
      endpoint_url: string;
      health: Record<string, unknown>;
      plugins: PluginConfig[];
    }>("/api/v1/plugins/presets/jimeng/configure", {
      method: "POST",
      body: JSON.stringify(payload),
    }),
  getJimengCatalog: (refresh = false) =>
    requestJson<{
      configured: boolean;
      enabled: boolean;
      endpoint_url: string | null;
      extra_config?: Record<string, unknown>;
      health: {
        status?: string;
        cli_version?: string;
        account?: {
          display_name?: string;
          available_credits?: string;
          vip_level?: string;
          is_vip?: boolean;
        };
        error?: string;
      } | null;
      catalog: {
        models?: Array<Record<string, unknown>>;
        voices?: Array<{ voiceId: string; voiceName: string; previewAvailable?: boolean; tags?: Record<string, string> }>;
        voice_count?: number;
        default_tts_model?: string;
        default_music_model?: string;
      } | null;
    }>(`/api/v1/plugins/presets/jimeng/catalog${refresh ? "?refresh=true" : ""}`),
  generateMusicAsset: (payload: {
    prompt: string;
    duration_s: number;
    name?: string;
    project_id?: string | null;
    episode_id?: string | null;
    plugin_id?: string;
    credit_ceiling?: number | null;
  }) =>
    requestJson<MediaAsset>("/api/v1/media/generate-music", {
      method: "POST",
      body: JSON.stringify(payload),
    }),

  // Media Assets
  listMedia: (params?: { kind?: AssetKind; project_id?: string; q?: string }) => {
    const qs = new URLSearchParams();
    if (params?.kind) qs.set("kind", params.kind);
    if (params?.project_id) qs.set("project_id", params.project_id);
    if (params?.q) qs.set("q", params.q);
    const suffix = qs.toString() ? `?${qs.toString()}` : "";
    return requestJson<MediaAsset[]>(`/api/v1/media${suffix}`);
  },
  getMediaPeaks: (assetId: string) =>
    requestJson<PeaksData>(`/api/v1/media/${encodeURIComponent(assetId)}/peaks`),
  uploadMediaFile: (formData: FormData) =>
    requestJson<MediaAsset>("/api/v1/media/ingest/upload", {
      method: "POST",
      body: formData,
    }),
  uploadVideoFile: (formData: FormData) =>
    requestJson<MediaAsset>("/api/v1/media/ingest/video", {
      method: "POST",
      body: formData,
    }),
  ingestMediaBase64: (payload: {
    name: string;
    kind: AssetKind;
    project_id?: string | null;
    audio_b64: string;
    copyright?: CopyrightMetadata | null;
    voice_rights?: VoiceRightsMetadata | null;
  }) =>
    requestJson<MediaAsset>("/api/v1/media/ingest", {
      method: "POST",
      body: JSON.stringify(payload),
    }),
  updateMedia: (
    assetId: string,
    payload: {
      name?: string;
      voice_rights?: VoiceRightsMetadata | null;
      copyright?: CopyrightMetadata | null;
    },
  ) =>
    requestJson<MediaAsset>(`/api/v1/media/${encodeURIComponent(assetId)}`, {
      method: "PATCH",
      body: JSON.stringify(payload),
    }),
  deleteMedia: (assetId: string) =>
    requestJson<void>(`/api/v1/media/${encodeURIComponent(assetId)}`, {
      method: "DELETE",
    }),
  searchMediaUnified: (payload: {
    query: string;
    kinds?: AssetKind[];
    mood?: string | null;
    limit?: number;
    plugin_id?: string | null;
    include_local?: boolean;
  }) =>
    requestJson<{
      local_assets: MediaAsset[];
      plugin_hits: MediaSearchHit[];
      plugin_id: string | null;
    }>("/api/v1/media/search", {
      method: "POST",
      body: JSON.stringify(payload),
    }),

  // Three-Layer Prompts & Creation Skills
  listSystemPrompts: () =>
    requestJson<SystemPromptTemplate[]>("/api/v1/prompts/system"),
  updateSystemPrompt: (promptKey: string, content: string) =>
    requestJson<SystemPromptTemplate>(
      `/api/v1/prompts/system/${encodeURIComponent(promptKey)}`,
      { method: "PUT", body: JSON.stringify({ content }) },
    ),
  resetSystemPrompt: (promptKey: string) =>
    requestJson<SystemPromptTemplate>(
      `/api/v1/prompts/system/${encodeURIComponent(promptKey)}/reset`,
      { method: "POST" },
    ),
  listCreationSkills: (params?: { category?: string; program_format?: string }) => {
    const qs = new URLSearchParams();
    if (params?.category) qs.set("category", params.category);
    if (params?.program_format) qs.set("program_format", params.program_format);
    const suffix = qs.toString() ? `?${qs.toString()}` : "";
    return requestJson<CreationSkill[]>(`/api/v1/prompts/skills${suffix}`);
  },
  createCreationSkill: (payload: {
    name: string;
    category: SkillCategory;
    program_formats?: string[];
    description?: string;
    content_md: string;
    tags?: string[];
  }) =>
    requestJson<CreationSkill>("/api/v1/prompts/skills", {
      method: "POST",
      body: JSON.stringify(payload),
    }),
  updateCreationSkill: (
    skillId: string,
    payload: {
      name?: string;
      category?: SkillCategory;
      program_formats?: string[];
      description?: string;
      content_md?: string;
      tags?: string[];
    },
  ) =>
    requestJson<CreationSkill>(`/api/v1/prompts/skills/${encodeURIComponent(skillId)}`, {
      method: "PATCH",
      body: JSON.stringify(payload),
    }),
  deleteCreationSkill: (skillId: string) =>
    requestJson<void>(`/api/v1/prompts/skills/${encodeURIComponent(skillId)}`, {
      method: "DELETE",
    }),
  resetCreationSkill: (skillId: string) =>
    requestJson<CreationSkill>(
      `/api/v1/prompts/skills/${encodeURIComponent(skillId)}/reset`,
      { method: "POST" },
    ),
  listQuickPromptTemplates: () =>
    requestJson<QuickPromptTemplate[]>("/api/v1/prompts/quick-templates"),
  createQuickPromptTemplate: (payload: {
    name: string;
    category: string;
    description?: string;
    template_text: string;
  }) =>
    requestJson<QuickPromptTemplate>("/api/v1/prompts/quick-templates", {
      method: "POST",
      body: JSON.stringify(payload),
    }),
  updateQuickPromptTemplate: (
    templateId: string,
    payload: {
      name?: string;
      category?: string;
      description?: string;
      template_text?: string;
    },
  ) =>
    requestJson<QuickPromptTemplate>(
      `/api/v1/prompts/quick-templates/${encodeURIComponent(templateId)}`,
      { method: "PATCH", body: JSON.stringify(payload) },
    ),
  deleteQuickPromptTemplate: (templateId: string) =>
    requestJson<void>(
      `/api/v1/prompts/quick-templates/${encodeURIComponent(templateId)}`,
      { method: "DELETE" },
    ),
  resetQuickPromptTemplate: (templateId: string) =>
    requestJson<QuickPromptTemplate>(
      `/api/v1/prompts/quick-templates/${encodeURIComponent(templateId)}/reset`,
      { method: "POST" },
    ),
  buildDeliveryPackage: (episodeId: string) =>
    requestJson<{
      delivery_id: string;
      filename: string;
      size_bytes: number;
      manifest: Record<string, unknown>;
      download_path: string;
    }>(`/api/v1/render/episodes/${encodeURIComponent(episodeId)}/delivery-package`, {
      method: "POST",
    }),
  clockFitEpisode: (
    episodeId: string,
    payload: {
      target_duration_s: number;
      apply?: boolean;
      strategy?: "auto" | "adjust_gaps" | "trim_bed_outro" | "rate_stretch";
    },
  ) =>
    requestJson<{
      plan: {
        actual_s: number;
        target_s: number;
        delta_s: number;
        status: "on_target" | "overtime" | "undertime";
        strategies: Array<{
          id: "adjust_gaps" | "trim_bed_outro" | "rate_stretch" | "auto";
          label: string;
          description: string;
          estimated_delta_s?: number;
          recommended_rate?: number;
        }>;
      };
      applied: boolean;
      new_duration_s?: number;
      outcome?: { strategy: string; actions_taken: string[]; new_duration_s: number; remaining_delta_s: number };
      timeline?: TimelineJSON;
    }>(`/api/v1/render/episodes/${encodeURIComponent(episodeId)}/clock-fit`, {
      method: "POST",
      body: JSON.stringify(payload),
    }),
  composeDirectorPrompt: (payload: {
    scene_title: string;
    scene_description?: string;
    program_type?: string;
    characters?: string[];
    lines: Array<{
      speaker: string;
      text: string;
      emotion_tag?: string;
      sfx_hints?: string[];
    }>;
    skill_ids?: string[];
    base_prompt?: string;
    mode?: "director" | "radio_rewrite";
    llm_plugin_id?: string | null;
    project_id?: string | null;
  }) =>
    requestJson<{
      prompt: string;
      used_skills: Array<{ skill_id: string; name: string }>;
      llm_plugin_id: string;
    }>("/api/v1/prompts/compose-director", {
      method: "POST",
      body: JSON.stringify(payload),
    }),
  distillSkillFromPrompt: (payload: {
    source_prompt: string;
    sample_context?: string;
    suggested_name?: string | null;
    category?: SkillCategory;
    llm_plugin_id?: string | null;
    project_id?: string | null;
  }) =>
    requestJson<{
      name: string;
      category: SkillCategory;
      description: string;
      tags: string[];
      content_md: string;
      llm_plugin_id: string;
    }>("/api/v1/prompts/distill-skill", {
      method: "POST",
      body: JSON.stringify(payload),
    }),
};
