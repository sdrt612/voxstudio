import type {
  CanvasGraph,
  EffectChainNode,
  EffectTier,
  MediaAsset,
  MediaSearchHit,
  ReviewAnnotation,
  ReviewStage,
  ReviewStatus,
  ScriptIR,
  ScriptLine,
  TimelineJSON,
} from "@voxstudio/contracts";
import type { AsyncJobDTO } from "./auth";
import { requestJson } from "./client";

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


export const studioApi = {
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


};
