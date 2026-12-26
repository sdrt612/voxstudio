"use client";

import type { ScriptIR, TimelineJSON } from "@voxstudio/contracts";
import { create } from "zustand";

interface VoxStudioState {
  activeProjectId: string | null;
  activeEpisodeId: string | null;
  setActiveSelection: (projectId: string | null, episodeId: string | null) => void;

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
  undoScript: () => void;
  redoScript: () => void;

  // Timeline Undo / Redo history stack (Phase 3)
  timelinePresent: TimelineJSON | null;
  timelinePast: TimelineJSON[];
  timelineFuture: TimelineJSON[];
  selectedClipId: string | null;
  selectedTrackId: string | null;
  setSelectedClip: (trackId: string | null, clipId: string | null) => void;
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
  setActiveSelection: (projectId, episodeId) =>
    set({ activeProjectId: projectId, activeEpisodeId: episodeId }),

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
  selectedTrackId: null,
  setSelectedClip: (trackId, clipId) =>
    set({ selectedTrackId: trackId, selectedClipId: clipId }),
  resetTimelineHistory: (timeline) =>
    set({
      timelinePresent: timeline,
      timelinePast: [],
      timelineFuture: [],
      selectedClipId: null,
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
