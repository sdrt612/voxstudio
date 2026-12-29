import type { AssetKind } from "./common";

export interface VoiceRightsMetadata {
  licensor: string;
  valid_from: string | null;
  valid_until: string | null;
  allowed_programs: string[];
  allow_ai_cloning?: boolean;
  license_doc_ref?: string;
  notes: string;
}

export interface CopyrightMetadata {
  source: string;
  license_type: string;
  attribution: string;
  commercial_allowed: boolean;
  tags: string[];
}

export interface AssetContentTags {
  summary: string;
  category: string;
  moods: string[];
  scenes: string[];
  characters: string[];
  instruments_or_elements: string[];
  usage_hints: string[];
  source_engine: string;
  language: string;
  keywords: string[];
  reusable: boolean;
}

export interface PeaksData {
  sample_rate: number;
  channels: number;
  samples_per_pixel: number;
  duration_ms: number;
  min_peaks: number[];
  max_peaks: number[];
}

export interface MediaAsset {
  media_asset_id: string;
  project_id: string | null;
  name: string;
  kind: AssetKind;
  master_s3_key: string;
  preview_s3_key: string | null;
  peaks_s3_key: string | null;
  duration_ms: number;
  sample_rate: number;
  bit_depth: number;
  channels: number;
  lufs: number | null;
  true_peak_dbtp: number | null;
  voice_rights: VoiceRightsMetadata | null;
  copyright: CopyrightMetadata | null;
  content_tags?: AssetContentTags | null;
  embedding_model: string | null;
  created_at: string;
}
