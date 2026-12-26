import type {
  AssetKind,
  CanvasGraph,
  CharacterBible,
  CopyrightMetadata,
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
  ReviewAnnotation,
  ReviewStage,
  ReviewStatus,
  ScriptIR,
  ScriptLine,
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
    target_lufs: number;
    target_true_peak_dbtp: number;
    measured_lufs: number;
    measured_true_peak_dbtp: number;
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
    search_plugin_id: string;
    hits: MediaSearchHit[];
  }>;
}

async function requestJson<T>(url: string, init?: RequestInit): Promise<T> {
  const resp = await fetch(url, {
    ...init,
    headers: {
      ...(init?.body instanceof FormData ? {} : { "Content-Type": "application/json" }),
      ...(init?.headers ?? {}),
    },
    cache: "no-store",
  });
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

export function getVideoStreamUrl(assetId: string): string {
  return `/api/v1/media/${encodeURIComponent(assetId)}/stream/video`;
}

export const api = {
  getHealth: () => requestJson<HealthResponse>("/api/health"),

  // Projects
  listProjects: () => requestJson<Project[]>("/api/v1/projects"),
  getProject: (projectId: string) =>
    requestJson<Project>(`/api/v1/projects/${encodeURIComponent(projectId)}`),
  createProject: (payload: {
    title: string;
    mode: ProjectMode;
    description?: string;
    initial_episode_title?: string;
  }) =>
    requestJson<Project>("/api/v1/projects", {
      method: "POST",
      body: JSON.stringify(payload),
    }),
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
    payload: { raw_text: string; llm_plugin_id?: string | null; auto_create_characters?: boolean },
  ) =>
    requestJson<{
      script_ir: ScriptIR;
      llm_plugin_id: string;
      editing_suggestions: string[];
    }>(`/api/v1/episodes/${encodeURIComponent(episodeId)}/script/segment`, {
      method: "POST",
      body: JSON.stringify(payload),
    }),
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
  compileCanvasToTimeline: (
    episodeId: string,
    options?: {
      auto_synthesize_missing?: boolean;
      sync_review_notes?: boolean;
      default_gap_ms?: number;
      overlap_lead_ms?: number;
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
      emotion_tag?: string;
      tts_plugin_id?: string | null;
      voice_asset_id?: string | null;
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

  // Render & DAW Export
  renderTimeline: (payload: {
    timeline: TimelineJSON;
    project_id?: string | null;
    output_name?: string;
  }) =>
    requestJson<RenderResult>("/api/v1/render/timeline", {
      method: "POST",
      body: JSON.stringify(payload),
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
  runBroadcastQaAgent: (episodeId: string, measureLoudness = true) =>
    requestJson<BroadcastQAReport>(
      `/api/v1/agents/episodes/${encodeURIComponent(episodeId)}/qa-report`,
      { method: "POST", body: JSON.stringify({ measure_loudness: measureLoudness }) },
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
};
