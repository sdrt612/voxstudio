import type {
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
