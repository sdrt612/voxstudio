import type {
  AgentApproval,
  AgentSession,
  AgentSessionDetail,
  AgentSessionMode,
  AgentToolSpec,
  CreationSkill,
  MediaAsset,
  PluginCapability,
  PluginConfig,
  PluginConfigCreate,
  PluginConfigUpdate,
  ProjectMode,
  QuickPromptTemplate,
  SandboxStatus,
  SkillCategory,
  SystemPromptTemplate,
  TimelineJSON,
} from "@voxstudio/contracts";
import { requestJson, streamPostSSE } from "./client";

export const agentApi = {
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
  configureSiliconFlowApiKey: (payload: { api_key: string; model?: string; enable?: boolean }) =>
    requestJson<{
      configured: boolean;
      enabled: boolean;
      model: string;
      health: Record<string, unknown>;
      plugin: PluginConfig;
    }>("/api/v1/plugins/presets/siliconflow/api-key", {
      method: "POST",
      body: JSON.stringify({
        api_key: payload.api_key,
        model: payload.model ?? "Qwen/Qwen3-ASR-1.7B",
        enable: payload.enable ?? true,
      }),
    }),
  configureAudioProcessPreset: (payload: {
    endpoint_url: string;
    api_key?: string | null;
    enable?: boolean;
  }) =>
    requestJson<{
      configured: boolean;
      enabled: boolean;
      endpoint_url: string;
      health: Record<string, unknown>;
      plugin: PluginConfig;
    }>("/api/v1/plugins/presets/audio-process/configure", {
      method: "POST",
      body: JSON.stringify(payload),
    }),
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


  // v3.0 Lightweight Python Agent Harness
  listAgentTools: () => requestJson<AgentToolSpec[]>("/api/v1/agent/tools"),
  listAgentSessions: (params?: { project_id?: string; episode_id?: string; limit?: number }) => {
    const qs = new URLSearchParams();
    if (params?.project_id) qs.set("project_id", params.project_id);
    if (params?.episode_id) qs.set("episode_id", params.episode_id);
    if (params?.limit) qs.set("limit", String(params.limit));
    const suffix = qs.toString() ? `?${qs.toString()}` : "";
    return requestJson<AgentSession[]>(`/api/v1/agent/sessions${suffix}`);
  },
  createAgentSession: (payload: {
    project_id?: string | null;
    episode_id?: string | null;
    title?: string;
    mode?: AgentSessionMode;
  }) =>
    requestJson<AgentSession>("/api/v1/agent/sessions", {
      method: "POST",
      body: JSON.stringify(payload),
    }),
  getAgentSessionDetail: (sessionId: string) =>
    requestJson<AgentSessionDetail>(
      `/api/v1/agent/sessions/${encodeURIComponent(sessionId)}`,
    ),
  updateAgentSession: (
    sessionId: string,
    payload: { title?: string; mode?: AgentSessionMode; active_leaf_message_id?: string | null },
  ) =>
    requestJson<AgentSession>(
      `/api/v1/agent/sessions/${encodeURIComponent(sessionId)}`,
      { method: "PATCH", body: JSON.stringify(payload) },
    ),
  deleteAgentSession: (sessionId: string) =>
    requestJson<void>(`/api/v1/agent/sessions/${encodeURIComponent(sessionId)}`, {
      method: "DELETE",
    }),
  streamAgentMessage: (
    sessionId: string,
    payload: {
      content: string;
      parent_id?: string | null;
      selected_node_ids?: string[];
      selected_clip_ids?: string[];
      playhead_ms?: number | null;
      active_route?: string | null;
      attached_asset_ids?: string[];
      mode?: AgentSessionMode;
      llm_plugin_id?: string | null;
    },
    onEvent: (event: string, data: Record<string, unknown>) => void,
    signal?: AbortSignal,
  ) =>
    streamPostSSE(
      `/api/v1/agent/sessions/${encodeURIComponent(sessionId)}/messages`,
      payload,
      onEvent,
      signal,
    ),
  getSandboxStatus: () => requestJson<SandboxStatus>("/api/v1/sandbox/status"),
  resetSandbox: () =>
    requestJson<SandboxStatus>("/api/v1/sandbox/reset", { method: "POST" }),
  getEpisodePlan: (episodeId: string) =>
    requestJson<{
      episode_id: string;
      workspace_revision: number;
      plan_md: string;
    }>(`/api/v1/episodes/${encodeURIComponent(episodeId)}/plan`),
  updateEpisodePlan: (episodeId: string, planMd: string) =>
    requestJson<{
      episode_id: string;
      workspace_revision: number;
      plan_md: string;
    }>(`/api/v1/episodes/${encodeURIComponent(episodeId)}/plan`, {
      method: "PUT",
      body: JSON.stringify({ plan_md: planMd }),
    }),
  applyAgentOutput: (
    sessionId: string,
    payload: {
      episode_id: string;
      asset_id: string;
      mode: "replace_clip" | "new_take" | "new_track";
      target_node_id?: string | null;
      target_clip_id?: string | null;
      track_type?: "dialogue_main" | "dialogue_overlap" | "sfx_anchored" | "bgm" | "room_tone";
      start_ms?: number;
    },
  ) =>
    requestJson<{
      ok: boolean;
      mode: string;
      episode_id: string;
      workspace_revision: number;
      snapshot_id: string;
      changed_node_ids: string[];
      changed_clip_ids: string[];
    }>(`/api/v1/agent/sessions/${encodeURIComponent(sessionId)}/apply-output`, {
      method: "POST",
      body: JSON.stringify(payload),
    }),
  streamSandboxRunLogs: async (
    sessionId: string,
    runId: string,
    onEvent: (event: string, data: Record<string, unknown>) => void,
    signal?: AbortSignal,
  ) => {
    const resp = await fetch(
      `/api/v1/agent/sessions/${encodeURIComponent(sessionId)}/runs/${encodeURIComponent(runId)}/logs`,
      { method: "GET", credentials: "include", signal },
    );
    if (!resp.ok || !resp.body) return;
    const reader = resp.body.getReader();
    const decoder = new TextDecoder();
    let buffer = "";
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      const blocks = buffer.split("\n\n");
      buffer = blocks.pop() ?? "";
      for (const blk of blocks) {
        const lines = blk.split("\n");
        let evtName = "log";
        let dataLine = "";
        for (const ln of lines) {
          if (ln.startsWith("event:")) evtName = ln.slice(6).trim();
          else if (ln.startsWith("data:")) dataLine += ln.slice(5).trim();
        }
        if (dataLine) {
          try {
            onEvent(evtName, JSON.parse(dataLine) as Record<string, unknown>);
          } catch {
            // ignore malformed sse frame
          }
        }
      }
    }
  },
  steerAgentRun: (sessionId: string, payload: { action: "steer" | "stop"; message?: string }) =>
    requestJson<{ ok: boolean; action: string }>(
      `/api/v1/agent/sessions/${encodeURIComponent(sessionId)}/steer`,
      { method: "POST", body: JSON.stringify(payload) },
    ),
  forkAgentSession: (sessionId: string, messageId: string | null) =>
    requestJson<{ session: AgentSession }>(
      `/api/v1/agent/sessions/${encodeURIComponent(sessionId)}/fork`,
      { method: "POST", body: JSON.stringify({ message_id: messageId }) },
    ),
  undoAgentTurn: (sessionId: string, messageId: string) =>
    requestJson<{
      ok: boolean;
      episode_id: string;
      restored_snapshot_id: string;
      version: number;
      canvas_graph: Record<string, unknown> | null;
      script_ir: Record<string, unknown> | null;
    }>(`/api/v1/agent/sessions/${encodeURIComponent(sessionId)}/undo`, {
      method: "POST",
      body: JSON.stringify({ message_id: messageId }),
    }),
  decideAgentApproval: (
    approvalId: string,
    payload: { decision: "approve" | "reject"; decision_note?: string | null },
  ) =>
    requestJson<{
      approval: AgentApproval;
      session: AgentSession;
      message?: Record<string, unknown>;
      active_jobs?: Array<Record<string, unknown>>;
    }>(`/api/v1/agent/approvals/${encodeURIComponent(approvalId)}/decide`, {
      method: "POST",
      body: JSON.stringify(payload),
    }),
  agentQuickStart: (payload: {
    prompt: string;
    mode?: ProjectMode | null;
    title?: string | null;
    auto_generate_canvas?: boolean;
  }) =>
    requestJson<{
      project_id: string;
      episode_id: string;
      mode: ProjectMode;
      title: string;
      session_id: string;
      auto_start?: boolean;
      auto_start_prompt?: string;
      canvas_url: string;
      script_url: string;
    }>("/api/v1/agent/quick-start", {
      method: "POST",
      body: JSON.stringify(payload),
    }),
};
