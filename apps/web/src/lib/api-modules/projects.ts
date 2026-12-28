import type {
  BroadcastPackaging,
  CharacterBible,
  Episode,
  Project,
  ProjectMode,
  ReviewStage,
  VersionSnapshot,
} from "@voxstudio/contracts";
import { requestJson } from "./client";

export const projectsApi = {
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


};
