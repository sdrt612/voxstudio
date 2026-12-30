"use client";

import type { Project, ScriptIR, TimelineJSON } from "@voxstudio/contracts";
import { create } from "zustand";

import {
  resolveKeybindings,
  type KeybindingMap,
  type KeybindingsPresetId,
} from "@/lib/keybindings";

export interface StoreUserPreferences {
  user_id?: string;
  keybindings_preset: KeybindingsPresetId | string;
  keybindings: Record<string, string>;
  editor_prefs: {
    sidebar_expanded?: boolean;
    ai_panel_open?: boolean;
    default_magnetic?: boolean;
    default_playback_rate?: number;
    clip_editor_height?: number;
    [key: string]: unknown;
  };
}

export interface StoreAuthUser {
  user_id: string;
  username: string;
  display_name: string;
  role: string;
  is_system_admin?: boolean;
  groups?: Array<{ group_id: string; name: string; group_role: string }>;
}

export const ACTIVE_SELECTION_STORAGE_KEY = "voxstudio.active.selection";

export interface StoredActiveSelection {
  projectId: string | null;
  episodeId: string | null;
}

export function readStoredActiveSelection(): StoredActiveSelection {
  if (typeof window === "undefined") return { projectId: null, episodeId: null };
  try {
    const raw = window.localStorage.getItem(ACTIVE_SELECTION_STORAGE_KEY);
    if (!raw) return { projectId: null, episodeId: null };
    const parsed = JSON.parse(raw) as Partial<StoredActiveSelection>;
    return {
      projectId: typeof parsed.projectId === "string" && parsed.projectId ? parsed.projectId : null,
      episodeId: typeof parsed.episodeId === "string" && parsed.episodeId ? parsed.episodeId : null,
    };
  } catch {
    return { projectId: null, episodeId: null };
  }
}

export function resolveActiveProjectAndEpisode(
  projects: Project[],
  urlProjectId?: string | null,
  urlEpisodeId?: string | null,
  storedProjectId?: string | null,
  storedEpisodeId?: string | null,
): { projectId: string; episodeId: string; project: Project | null } {
  if (projects.length === 0) {
    return { projectId: "", episodeId: "", project: null };
  }
  const urlProj = urlProjectId ? projects.find((p) => p.project_id === urlProjectId) : undefined;
  const storedProj = storedProjectId
    ? projects.find((p) => p.project_id === storedProjectId)
    : undefined;
  const chosenProj = urlProj ?? storedProj ?? projects[0]!;
  const eps = chosenProj.episodes ?? [];
  if (eps.length === 0) {
    return { projectId: chosenProj.project_id, episodeId: "", project: chosenProj };
  }
  const allowUrlEp = Boolean(urlEpisodeId && (!urlProjectId || urlProj));
  const urlEp = allowUrlEp ? eps.find((e) => e.episode_id === urlEpisodeId) : undefined;
  const storedEp = storedEpisodeId ? eps.find((e) => e.episode_id === storedEpisodeId) : undefined;
  const chosenEp = urlEp ?? (urlProj && !urlEpisodeId ? eps[0]! : storedEp ?? eps[0]!);
  return {
    projectId: chosenProj.project_id,
    episodeId: chosenEp.episode_id,
    project: chosenProj,
  };
}

interface VoxStudioState {
  activeProjectId: string | null;
  activeEpisodeId: string | null;
  setActiveSelection: (projectId: string | null, episodeId: string | null) => void;
  hydrateActiveSelection: () => void;

  // v5 Audio AI IDE global collaboration slice
  aiPanelOpen: boolean;
  setAiPanelOpen: (open: boolean) => void;
  activeAgentSessionId: string | null;
  setActiveAgentSessionId: (sessionId: string | null) => void;
  pendingAutoStart: { sessionId: string; episodeId: string; prompt: string } | null;
  setPendingAutoStart: (payload: { sessionId: string; episodeId: string; prompt: string } | null) => void;
  aiSplittingEpisodeId: string | null;
  setAiSplittingEpisodeId: (episodeId: string | null) => void;
  selectedCanvasNodes: Array<{ id: string; label: string; locked?: boolean }>;
  setSelectedCanvasNodes: (nodes: Array<{ id: string; label: string; locked?: boolean }>) => void;
  timelinePlayheadMs: number;
  setTimelinePlayheadMs: (ms: number) => void;
  activePlanMd: string | null;
  setActivePlanMd: (md: string | null) => void;
  workspaceRefreshNonce: number;
  lastChangedNodeIds: string[];
  lastChangedClipIds: string[];
  notifyWorkspaceUpdated: (payload: {
    changedNodeIds?: string[];
    changedClipIds?: string[];
    planMd?: string | null;
  }) => void;

  // Private-Cloud Auth & Cloud-Roamed Personal Preferences
  currentUser: StoreAuthUser | null;
  authMode: "single_user" | "strict";
  needsSetup: boolean;
  preferences: StoreUserPreferences;
  keybindings: KeybindingMap;
  setAuthSession: (
    user: StoreAuthUser | null,
    meta?: { authMode?: "single_user" | "strict"; needsSetup?: boolean },
  ) => void;
  setPreferences: (prefs: StoreUserPreferences) => void;

  // Global Opus preview audition player
  playingAssetId: string | null;
  playingTitle: string | null;
  isPlaying: boolean;
  playRequestNonce: number;
  playAsset: (assetId: string, title: string) => void;
  setIsPlaying: (playing: boolean) => void;
  stopAudio: () => void;

  // ScriptIR Undo / Redo history stack
  scriptPresent: ScriptIR | null;
  scriptPast: ScriptIR[];
  scriptFuture: ScriptIR[];
  resetScriptHistory: (script: ScriptIR | null) => void;
  setScript: (script: ScriptIR, pushHistory?: boolean) => void;
  updateScript: (updater: (current: ScriptIR) => ScriptIR, pushHistory?: boolean) => void;
  undoScript: () => void;
  redoScript: () => void;

  // Timeline Undo / Redo history stack (Phase 3)
  timelinePresent: TimelineJSON | null;
  timelinePast: TimelineJSON[];
  timelineFuture: TimelineJSON[];
  selectedClipId: string | null;
  selectedClipIds: string[];
  selectedTrackId: string | null;
  setSelectedClip: (trackId: string | null, clipId: string | null) => void;
  setSelectedClips: (trackId: string | null, clipIds: string[]) => void;
  toggleClipSelection: (trackId: string, clipId: string) => void;
  resetTimelineHistory: (timeline: TimelineJSON | null) => void;
  setTimeline: (timeline: TimelineJSON, pushHistory?: boolean) => void;
  pushTimelineHistory: (beforeSnapshot: TimelineJSON) => void;
  undoTimeline: () => void;
  redoTimeline: () => void;
}

const MAX_HISTORY = 30;

export const useVoxStore = create<VoxStudioState>((set) => ({
  activeProjectId: null,
  activeEpisodeId: null,
  aiPanelOpen: false,
  setAiPanelOpen: (open) => {
    if (typeof window !== "undefined") {
      try {
        window.localStorage.setItem("voxstudio.ai_panel.open", open ? "1" : "0");
      } catch {
        // ignore storage errors
      }
    }
    set((s) => ({
      aiPanelOpen: open,
      preferences: {
        ...s.preferences,
        editor_prefs: {
          ...s.preferences.editor_prefs,
          ai_panel_open: open,
        },
      },
    }));
  },
  activeAgentSessionId: null,
  setActiveAgentSessionId: (sessionId) => set({ activeAgentSessionId: sessionId }),
  pendingAutoStart: null,
  setPendingAutoStart: (payload) => set({ pendingAutoStart: payload }),
  aiSplittingEpisodeId: null,
  setAiSplittingEpisodeId: (episodeId) => set({ aiSplittingEpisodeId: episodeId }),
  selectedCanvasNodes: [],
  setSelectedCanvasNodes: (nodes) => set({ selectedCanvasNodes: nodes }),
  timelinePlayheadMs: 0,
  setTimelinePlayheadMs: (ms) => set({ timelinePlayheadMs: ms }),
  activePlanMd: null,
  setActivePlanMd: (md) => set({ activePlanMd: md }),
  workspaceRefreshNonce: 0,
  lastChangedNodeIds: [],
  lastChangedClipIds: [],
  notifyWorkspaceUpdated: ({ changedNodeIds = [], changedClipIds = [], planMd }) =>
    set((s) => ({
      workspaceRefreshNonce: s.workspaceRefreshNonce + 1,
      lastChangedNodeIds: changedNodeIds,
      lastChangedClipIds: changedClipIds,
      activePlanMd: planMd !== undefined ? planMd : s.activePlanMd,
    })),
  currentUser: null,
  authMode: "strict",
  needsSetup: false,
  preferences: {
    keybindings_preset: "default",
    keybindings: {},
    editor_prefs: {
      sidebar_expanded: false,
      default_magnetic: true,
      default_playback_rate: 1.0,
      clip_editor_height: 320,
    },
  },
  keybindings: resolveKeybindings("default", {}),
  setAuthSession: (user, meta) =>
    set((s) => ({
      currentUser: user,
      authMode: meta?.authMode ?? s.authMode,
      needsSetup: meta?.needsSetup ?? s.needsSetup,
    })),
  setPreferences: (prefs) =>
    set({
      preferences: prefs,
      keybindings: resolveKeybindings(prefs.keybindings_preset, prefs.keybindings),
    }),
  setActiveSelection: (projectId, episodeId) => {
    if (typeof window !== "undefined") {
      try {
        window.localStorage.setItem(
          ACTIVE_SELECTION_STORAGE_KEY,
          JSON.stringify({ projectId, episodeId }),
        );
      } catch {
        // Ignore storage write errors in restricted contexts
      }
    }
    set({ activeProjectId: projectId, activeEpisodeId: episodeId });
  },
  hydrateActiveSelection: () => {
    const stored = readStoredActiveSelection();
    set((state) => ({
      activeProjectId: state.activeProjectId ?? stored.projectId,
      activeEpisodeId: state.activeEpisodeId ?? stored.episodeId,
    }));
  },

  playingAssetId: null,
  playingTitle: null,
  isPlaying: false,
  playRequestNonce: 0,
  playAsset: (assetId, title) =>
    set((s) => ({
      playingAssetId: assetId,
      playingTitle: title,
      isPlaying: true,
      playRequestNonce: s.playRequestNonce + 1,
    })),
  setIsPlaying: (playing) => set({ isPlaying: playing }),
  stopAudio: () => set({ playingAssetId: null, playingTitle: null, isPlaying: false }),

  scriptPresent: null,
  scriptPast: [],
  scriptFuture: [],
  resetScriptHistory: (script) =>
    set({ scriptPresent: script, scriptPast: [], scriptFuture: [] }),
  setScript: (script, pushHistory = true) =>
    set((state) => {
      if (!pushHistory || !state.scriptPresent) {
        return { scriptPresent: script, scriptFuture: [] };
      }
      return {
        scriptPresent: script,
        scriptPast: [...state.scriptPast, state.scriptPresent].slice(-MAX_HISTORY),
        scriptFuture: [],
      };
    }),
  updateScript: (updater, pushHistory = true) =>
    set((state) => {
      if (!state.scriptPresent) return state;
      const next = updater(state.scriptPresent);
      if (next === state.scriptPresent) return state;
      if (!pushHistory) {
        return { scriptPresent: next, scriptFuture: [] };
      }
      return {
        scriptPresent: next,
        scriptPast: [...state.scriptPast, state.scriptPresent].slice(-MAX_HISTORY),
        scriptFuture: [],
      };
    }),
  undoScript: () =>
    set((state) => {
      if (state.scriptPast.length === 0 || !state.scriptPresent) return state;
      const previous = state.scriptPast[state.scriptPast.length - 1]!;
      return {
        scriptPast: state.scriptPast.slice(0, -1),
        scriptPresent: previous,
        scriptFuture: [state.scriptPresent, ...state.scriptFuture].slice(0, MAX_HISTORY),
      };
    }),
  redoScript: () =>
    set((state) => {
      if (state.scriptFuture.length === 0 || !state.scriptPresent) return state;
      const next = state.scriptFuture[0]!;
      return {
        scriptPast: [...state.scriptPast, state.scriptPresent].slice(-MAX_HISTORY),
        scriptPresent: next,
        scriptFuture: state.scriptFuture.slice(1),
      };
    }),

  timelinePresent: null,
  timelinePast: [],
  timelineFuture: [],
  selectedClipId: null,
  selectedClipIds: [],
  selectedTrackId: null,
  setSelectedClip: (trackId, clipId) =>
    set({
      selectedTrackId: trackId,
      selectedClipId: clipId,
      selectedClipIds: clipId ? [clipId] : [],
    }),
  setSelectedClips: (trackId, clipIds) =>
    set({
      selectedTrackId: trackId,
      selectedClipId: clipIds[0] ?? null,
      selectedClipIds: Array.from(new Set(clipIds)),
    }),
  toggleClipSelection: (trackId, clipId) =>
    set((state) => {
      const exists = state.selectedClipIds.includes(clipId);
      const next = exists
        ? state.selectedClipIds.filter((id) => id !== clipId)
        : [...state.selectedClipIds, clipId];
      return {
        selectedTrackId: exists ? state.selectedTrackId : trackId,
        selectedClipIds: next,
        selectedClipId: next[0] ?? null,
      };
    }),
  resetTimelineHistory: (timeline) =>
    set({
      timelinePresent: timeline,
      timelinePast: [],
      timelineFuture: [],
      selectedClipId: null,
      selectedClipIds: [],
      selectedTrackId: null,
    }),
  setTimeline: (timeline, pushHistory = true) =>
    set((state) => {
      if (!pushHistory || !state.timelinePresent) {
        return { timelinePresent: timeline, timelineFuture: [] };
      }
      return {
        timelinePresent: timeline,
        timelinePast: [...state.timelinePast, state.timelinePresent].slice(-MAX_HISTORY),
        timelineFuture: [],
      };
    }),
  pushTimelineHistory: (beforeSnapshot) =>
    set((state) => ({
      timelinePast: [...state.timelinePast, beforeSnapshot].slice(-MAX_HISTORY),
      timelineFuture: [],
    })),
  undoTimeline: () =>
    set((state) => {
      if (state.timelinePast.length === 0 || !state.timelinePresent) return state;
      const previous = state.timelinePast[state.timelinePast.length - 1]!;
      return {
        timelinePast: state.timelinePast.slice(0, -1),
        timelinePresent: previous,
        timelineFuture: [state.timelinePresent, ...state.timelineFuture].slice(0, MAX_HISTORY),
      };
    }),
  redoTimeline: () =>
    set((state) => {
      if (state.timelineFuture.length === 0 || !state.timelinePresent) return state;
      const next = state.timelineFuture[0]!;
      return {
        timelinePast: [...state.timelinePast, state.timelinePresent].slice(-MAX_HISTORY),
        timelinePresent: next,
        timelineFuture: state.timelineFuture.slice(1),
      };
    }),
}));
