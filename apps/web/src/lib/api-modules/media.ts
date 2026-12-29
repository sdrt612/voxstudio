import type {
  AssetContentTags,
  AssetKind,
  CopyrightMetadata,
  MediaAsset,
  MediaSearchHit,
  PeaksData,
  VoiceRightsMetadata,
} from "@voxstudio/contracts";
import { requestJson } from "./client";

export const mediaApi = {
  // Media Assets
  listMedia: (params?: {
    kind?: AssetKind;
    project_id?: string;
    q?: string;
    tag?: string;
    reusable_only?: boolean;
    offset?: number;
    limit?: number;
  }) => {
    const qs = new URLSearchParams();
    if (params?.kind) qs.set("kind", params.kind);
    if (params?.project_id) qs.set("project_id", params.project_id);
    if (params?.q) qs.set("q", params.q);
    if (params?.tag) qs.set("tag", params.tag);
    if (params?.reusable_only) qs.set("reusable_only", "true");
    if (params?.offset !== undefined) qs.set("offset", String(params.offset));
    if (params?.limit !== undefined) qs.set("limit", String(params.limit));
    const suffix = qs.toString() ? `?${qs.toString()}` : "";
    return requestJson<MediaAsset[]>(`/api/v1/media${suffix}`);
  },
  listMediaTagsSummary: (params?: { kind?: AssetKind; project_id?: string; reusable_only?: boolean }) => {
    const qs = new URLSearchParams();
    if (params?.kind) qs.set("kind", params.kind);
    if (params?.project_id) qs.set("project_id", params.project_id);
    if (params?.reusable_only) qs.set("reusable_only", "true");
    const suffix = qs.toString() ? `?${qs.toString()}` : "";
    return requestJson<{
      tags: Array<{ tag: string; count: number }>;
      moods: Array<{ tag: string; count: number }>;
      scenes: Array<{ tag: string; count: number }>;
      usage_hints: Array<{ tag: string; count: number }>;
      total_assets: number;
      reusable_assets: number;
    }>(`/api/v1/media/tags/summary${suffix}`);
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
    content_tags?: AssetContentTags | null;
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
      content_tags?: AssetContentTags | null;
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
