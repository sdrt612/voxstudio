"use client";

import type { Edge, Node } from "@xyflow/react";
import type { CanvasGraph } from "@voxstudio/contracts";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";

import type { SelectedNodeChip } from "@/components/agent/AgentDrawer";
import { api, type AsyncJobDTO } from "@/lib/api";
import { useVoxStore } from "@/lib/store";

import type { NodeMeta } from "./CanvasNodes";

export interface UseCanvasAgentBridgeOptions {
  episodeId: string;
  nodes: Node[];
  nodeMeta: Record<string, NodeMeta>;
  isOverviewMode: boolean;
  selectedSceneCardId: string | null;
  selectedIds: Set<string>;
  inspectorNodeId: string | null;
  initialSessionId: string | null;
  graphToFlow: (graph: CanvasGraph) => {
    nodes: Node[];
    edges: Edge[];
    nodeMeta: Record<string, NodeMeta>;
  };
  onGraphLoaded: (flow: {
    nodes: Node[];
    edges: Edge[];
    nodeMeta: Record<string, NodeMeta>;
  }) => void;
  onNodeStatusesMerged: (statuses: Record<string, string>) => void;
  onFlash: (msg: string) => void;
  onError: (msg: string) => void;
}

export function useCanvasAgentBridge({
  episodeId,
  nodes,
  nodeMeta,
  isOverviewMode,
  selectedSceneCardId,
  selectedIds,
  inspectorNodeId,
  initialSessionId,
  graphToFlow,
  onGraphLoaded,
  onNodeStatusesMerged,
  onFlash,
  onError,
}: UseCanvasAgentBridgeOptions) {
  const agentOpen = useVoxStore((s) => s.aiPanelOpen);
  const setAgentOpen = useVoxStore((s) => s.setAiPanelOpen);
  const setSelectedCanvasNodes = useVoxStore((s) => s.setSelectedCanvasNodes);
  const workspaceRefreshNonce = useVoxStore((s) => s.workspaceRefreshNonce);
  const lastChangedNodeIds = useVoxStore((s) => s.lastChangedNodeIds);
  const [aiHighlightIds, setAiHighlightIds] = useState<Set<string>>(() => new Set());
  const [highlightedNodeId, setHighlightedNodeId] = useState<string | null>(null);
  const highlightTimerRef = useRef<number | null>(null);
  const seenRefreshRef = useRef(workspaceRefreshNonce);

  useEffect(() => {
    if (initialSessionId) setAgentOpen(true);
  }, [initialSessionId, setAgentOpen]);

  useEffect(() => {
    return () => {
      if (highlightTimerRef.current !== null) {
        window.clearTimeout(highlightTimerRef.current);
      }
    };
  }, []);

  const applyHighlightToNodes = useCallback((ids: string[], durationMs = 4500) => {
    if (highlightTimerRef.current !== null) {
      window.clearTimeout(highlightTimerRef.current);
      highlightTimerRef.current = null;
    }
    if (ids.length === 0) {
      setAiHighlightIds(new Set());
      setHighlightedNodeId(null);
      return;
    }
    setAiHighlightIds(new Set(ids));
    setHighlightedNodeId(ids[0] ?? null);
    highlightTimerRef.current = window.setTimeout(() => {
      setAiHighlightIds(new Set());
      setHighlightedNodeId(null);
      highlightTimerRef.current = null;
    }, durationMs);
  }, []);

  const reloadCanvasInPlace = useCallback(
    async (changedIds?: string[]) => {
      if (!episodeId) return;
      try {
        const g = await api.getCanvas(episodeId);
        onGraphLoaded(graphToFlow(g));
        if (changedIds && changedIds.length > 0) {
          applyHighlightToNodes(changedIds);
        }
      } catch (err) {
        onError(err instanceof Error ? err.message : "刷新画布失败");
      }
    },
    [episodeId, graphToFlow, onGraphLoaded, applyHighlightToNodes, onError],
  );

  const selectedAgentNodes = useMemo<SelectedNodeChip[]>(() => {
    const chosen = isOverviewMode
      ? selectedSceneCardId
        ? [selectedSceneCardId]
        : []
      : selectedIds.size > 0
        ? [...selectedIds]
        : inspectorNodeId
          ? [inspectorNodeId]
          : [];
    return chosen
      .map((id): SelectedNodeChip | null => {
        const found = nodes.find((n) => n.id === id);
        if (!found) return null;
        const d = (found.data ?? {}) as Record<string, unknown>;
        return {
          id,
          label: String(d.title || d.label || d.character_name || id),
          locked: Boolean(nodeMeta[id]?.locked),
        };
      })
      .filter((x): x is SelectedNodeChip => x !== null);
  }, [isOverviewMode, selectedSceneCardId, selectedIds, inspectorNodeId, nodes, nodeMeta]);

  // Publish canvas selection into global store for AppShell's unified AI Producer panel
  useEffect(() => {
    setSelectedCanvasNodes(selectedAgentNodes);
  }, [selectedAgentNodes, setSelectedCanvasNodes]);

  // Reload canvas automatically when global AI panel updates workspace
  useEffect(() => {
    if (workspaceRefreshNonce !== seenRefreshRef.current) {
      seenRefreshRef.current = workspaceRefreshNonce;
      void reloadCanvasInPlace(lastChangedNodeIds);
    }
  }, [workspaceRefreshNonce, lastChangedNodeIds, reloadCanvasInPlace]);

  const handleCanvasPatched = useCallback(
    (changedIds: string[], skippedLocked: string[]) => {
      void reloadCanvasInPlace(changedIds);
      onFlash(
        `AI 副导演已局部更新 ${changedIds.length} 张卡片` +
          (skippedLocked.length > 0 ? `（已跳过 ${skippedLocked.length} 张锁定卡）` : ""),
      );
    },
    [reloadCanvasInPlace, onFlash],
  );

  const handleActiveJobsChange = useCallback(
    (jobList: AsyncJobDTO[]) => {
      const nextStatuses: Record<string, string> = {};
      for (const j of jobList) {
        const stMap = (j.result?.node_statuses ?? {}) as Record<string, string>;
        Object.assign(nextStatuses, stMap);
      }
      if (Object.keys(nextStatuses).length > 0) {
        onNodeStatusesMerged(nextStatuses);
      }
    },
    [onNodeStatusesMerged],
  );

  return {
    agentOpen,
    setAgentOpen,
    aiHighlightIds,
    highlightedNodeId,
    setHighlightedNodeId,
    applyHighlightToNodes,
    reloadCanvasInPlace,
    selectedAgentNodes,
    handleCanvasPatched,
    handleActiveJobsChange,
  };
}
