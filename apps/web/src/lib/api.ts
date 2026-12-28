export {
  getAuthToken,
  getPreviewAudioUrl,
  getVideoStreamUrl,
  mediaDownloadUrl,
  requestJson,
  setAuthToken,
  streamPostSSE,
  type HealthResponse,
} from "./api-modules/client";
export type {
  AsyncJobDTO,
  AuditLogDTO,
  AuthStatusDTO,
  AuthUserDTO,
  EpisodeLockInfo,
  InviteDTO,
  ProjectMemberDTO,
  ScopedSkillDTO,
  ScopedSystemPromptDTO,
  UserGroupDTO,
  UserPreferencesDTO,
} from "./api-modules/auth";
export type {
  AIGenerateCanvasResult,
  BroadcastQAReport,
  CanvasDiffSummary,
  EditingAdviceReport,
  EffectPresetDTO,
  EpisodeRenderRecord,
  ExportDAWResult,
  MeteringResponse,
  MusicRecommendReport,
  RenderResult,
} from "./api-modules/studio";

import { agentApi } from "./api-modules/agent";
import { authApi } from "./api-modules/auth";
import { requestJson, type HealthResponse } from "./api-modules/client";
import { mediaApi } from "./api-modules/media";
import { projectsApi } from "./api-modules/projects";
import { studioApi } from "./api-modules/studio";

export const api = {
  getHealth: () => requestJson<HealthResponse>("/api/health"),
  ...authApi,
  ...projectsApi,
  ...mediaApi,
  ...studioApi,
  ...agentApi,
};
