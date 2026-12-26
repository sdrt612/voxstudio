import type { ReviewStage, ReviewStatus } from "./common";

export interface ReviewAnnotation {
  annotation_id: string;
  episode_id: string;
  reviewer_id: string;
  reviewer_name: string | null;
  stage: ReviewStage;
  timestamp_ms: number;
  linked_line_id: string | null;
  linked_clip_id: string | null;
  comment: string;
  status: ReviewStatus;
  created_at: string;
  resolved_at: string | null;
}
