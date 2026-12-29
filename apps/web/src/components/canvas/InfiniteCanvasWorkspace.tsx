"use client";

import "@xyflow/react/dist/style.css";

import {
  Background,
  Controls,
  MiniMap,
  ReactFlow,
  ReactFlowProvider,
  addEdge,
  useReactFlow,
  type Connection,
  type Edge,
  type Node,
  type OnConnectEnd,
  type OnConnectStartParams,
  type OnEdgesChange,
  type OnNodesChange,
} from "@xyflow/react";
import type {
  CanvasGraph,
  CanvasNodeType,
  LineTake,
  MediaAsset,
  PluginConfig,
  Project,
  ReviewAnnotation,
  ScriptIR,
  TrackType,
} from "@voxstudio/contracts";
import {
  ArrowLeft,
  ArrowRight,
  Bot,
  ChevronDown,
  GitCompare,
  Layers,
  LayoutGrid,
  MessageSquare,
  Music,
  PackagePlus,
  Play,
  Plus,
  Redo2,
  SlidersHorizontal,
  Sparkles,
  Square,
  StickyNote,
  Table2,
  Undo2,
  Users,
  X,
} from "lucide-react";
import { useRouter, useSearchParams } from "next/navigation";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";

import { EpisodeWorkflowBar } from "@/components/layout/EpisodeWorkflowBar";
import { api, type AsyncJobDTO, type CanvasDiffSummary } from "@/lib/api";
import { SCENE_PRESET_SPECS, webAudioEngine, type ScenePresetName } from "@/lib/audio-engine/WebAudioEngine";
import {
  readStoredActiveSelection,
  resolveActiveProjectAndEpisode,
  useVoxStore,
} from "@/lib/store";
import { useAutoSave } from "@/lib/useAutoSave";
import { useEpisodeLock } from "@/lib/useEpisodeLock";

import {
  CANVAS_NODE_TYPES,
  CanvasCtx,
  type CanvasActions,
  type NodeMeta,
} from "./CanvasNodes";
import {
  BUILTIN_SOUND_RECIPES,
  buildPreviewTimelineFromCanvas,
  loadCustomRecipes,
  recipeFromSelection,
  saveCustomRecipe,
  type SoundRecipe,
} from "./canvasPreview";
import {
  buildCharacterRegistry,
  buildSceneSummaries,
  projectOverviewFlow,
  projectSceneDetailFlow,
} from "./canvasProjection";
import { NodeInspectorPanel } from "./NodeInspectorPanel";
import { StoryboardTableView } from "./StoryboardTableView";
import { useCanvasAgentBridge } from "./useCanvasAgentBridge";

interface CanvasSnapshot {
  nodes: Node[];
  edges: Edge[];
  nodeMeta: Record<string, NodeMeta>;
}

function graphToFlow(graph: CanvasGraph): {
  nodes: Node[];
  edges: Edge[];
  nodeMeta: Record<string, NodeMeta>;
} {
  const groups = graph.nodes.filter((n) => n.type === "scene_group_node");
  const others = graph.nodes.filter((n) => n.type !== "scene_group_node");
  const ordered = [...groups, ...others];
  const nodeMeta: Record<string, NodeMeta> = {};

  const nodes: Node[] = ordered.map((n) => {
    nodeMeta[n.id] = {
      locked: Boolean(n.locked),
      generatedBy: n.generated_by === "ai_agent" ? "ai_agent" : "human",
    };
    return {
      id: n.id,
      type: n.type,
      position: n.position,
      data: n.data,
      parentId: n.parent_id ?? undefined,
      zIndex: n.type === "scene_group_node" ? -1 : 1,
    };
  });

  const edges: Edge[] = graph.edges.map((e) => ({
    id: e.id,
    source: e.source,
    target: e.target,
    sourceHandle: e.source_handle ?? undefined,
    targetHandle: e.target_handle ?? undefined,
    label: e.label ?? undefined,
    animated: e.animated,
  }));

  return { nodes, edges, nodeMeta };
}

function flowToGraph(
  episodeId: string,
  nodes: Node[],
  edges: Edge[],
  nodeMeta: Record<string, NodeMeta>,
): CanvasGraph {
  const groups = nodes.filter((n) => n.type === "scene_group_node");
  const others = nodes.filter((n) => n.type !== "scene_group_node");
  return {
    episode_id: episodeId,
    viewport: { x: 0, y: 0, zoom: 1 },
    nodes: [...groups, ...others].map((n) => ({
      id: n.id,
      type: (n.type ?? "review_sticky_node") as CanvasNodeType,
      position: { x: n.position.x, y: n.position.y },
      data: (n.data ?? {}) as Record<string, unknown>,
      parent_id: n.parentId ?? null,
      generated_by: nodeMeta[n.id]?.generatedBy ?? "human",
      locked: Boolean(nodeMeta[n.id]?.locked),
    })),
    edges: edges.map((e) => ({
      id: e.id,
      source: e.source,
      target: e.target,
      source_handle: e.sourceHandle ?? null,
      target_handle: e.targetHandle ?? null,
      label: typeof e.label === "string" ? e.label : null,
      animated: Boolean(e.animated),
    })),
  };
}

const MAX_CANVAS_HISTORY = 30;

function legalDropTargetsForHandle(
  handleId: string | null | undefined,
  sourceType?: string,
): Array<{ type: CanvasNodeType; label: string; targetHandle?: string }> {
  if (handleId === "voice" || sourceType === "character_voice_node") {
    return [{ type: "take_compare_node", label: "多 Take 盲听墙", targetHandle: "voice" }];
  }
  if (handleId === "audio") {
    return [{ type: "audio_fx_node", label: "空间 / IR 效果", targetHandle: "fx" }];
  }
  if (handleId === "fx" || sourceType === "audio_fx_node") {
    return [{ type: "audio_fx_node", label: "串联下一级 FX", targetHandle: "fx" }];
  }
  if (handleId === "anchor") {
    return [
      { type: "music_sfx_node", label: "锚定音效 (SFX)", targetHandle: "anchor" },
      { type: "review_sticky_node", label: "导演便签", targetHandle: "anchor" },
    ];
  }
  return [
    { type: "take_compare_node", label: "多 Take 盲听墙", targetHandle: "seq" },
    { type: "audio_fx_node", label: "空间 / IR 效果", targetHandle: "fx" },
    { type: "music_sfx_node", label: "锚定音效 (SFX)", targetHandle: "anchor" },
    { type: "review_sticky_node", label: "导演便签", targetHandle: "anchor" },
  ];
}

function InfiniteCanvasInner() {
  const router = useRouter();
  const searchParams = useSearchParams();
  const rf = useReactFlow();

  const [projects, setProjects] = useState<Project[]>([]);
  const [projectId, setProjectId] = useState("");
  const [episodeId, setEpisodeId] = useState("");
  const [scriptIr, setScriptIr] = useState<ScriptIR | null>(null);
  const [annotations, setAnnotations] = useState<ReviewAnnotation[]>([]);
  const [ttsPlugins, setTtsPlugins] = useState<PluginConfig[]>([]);
  const [mediaLibrary, setMediaLibrary] = useState<MediaAsset[]>([]);
  const [blindMode, setBlindMode] = useState(false);
  const [autoSynthMissing, setAutoSynthMissing] = useState(true);
  const [notice, setNotice] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  // Canonical lossless graph state (single source of truth for Save/Compile/Materialize)
  const [nodes, setNodes] = useState<Node[]>([]);
  const [edges, setEdges] = useState<Edge[]>([]);
  const [nodeMeta, setNodeMeta] = useState<Record<string, NodeMeta>>({});
  const [nodeStatuses, setNodeStatuses] = useState<Record<string, string>>({});
  const [canvasHydratedVer, setCanvasHydratedVer] = useState(0);
  const episodeLock = useEpisodeLock(episodeId);
  const [materializeJob, setMaterializeJob] = useState<AsyncJobDTO | null>(null);
  const [auditioning, setAuditioning] = useState(false);
  const [aiGenMode, setAiGenMode] = useState<"per_line" | "seed_audio_omni" | "hybrid">("per_line");
  const [applyPackaging, setApplyPackaging] = useState(true);
  const [jimengVoices, setJimengVoices] = useState<
    Array<{ voiceId: string; voiceName: string; previewAvailable?: boolean; tags?: Record<string, string> }>
  >([]);

  // View projection state (never mutates canonical nodes/edges)
  const [viewMode, setViewMode] = useState<"canvas" | "table">("canvas");
  const [activeSceneGroupId, setActiveSceneGroupId] = useState<string | null>(null);
  const [selectedSceneCardId, setSelectedSceneCardId] = useState<string | null>(null);
  const [inspectorNodeId, setInspectorNodeId] = useState<string | null>(null);
  const [selectedIds, setSelectedIds] = useState<Set<string>>(() => new Set());
  const [activeCharacterFilter, setActiveCharacterFilter] = useState<string | null>(null);
  const [highlightFxId, setHighlightFxId] = useState<string | null>(null);
  const [showStickyNodes, setShowStickyNodes] = useState(false);
  const [l2ManualPositions, setL2ManualPositions] = useState<Record<string, { x: number; y: number }>>({});
  const [zoomPct, setZoomPct] = useState(100);
  const pendingFocusNodeRef = useRef<string | null>(null);
  const skipNextAutoViewportRef = useRef(false);
  const autoSeededEpisodeRef = useRef<Set<string>>(new Set());

  // Menus & popovers
  const [addMenuOpen, setAddMenuOpen] = useState(false);
  const [recipesOpen, setRecipesOpen] = useState(false);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [customRecipes, setCustomRecipes] = useState<SoundRecipe[]>([]);
  const [newRecipeName, setNewRecipeName] = useState("");

  // Undo / Redo stacks (canonical graph)
  const [past, setPast] = useState<CanvasSnapshot[]>([]);
  const [future, setFuture] = useState<CanvasSnapshot[]>([]);

  // Drag-from-handle drop menu
  const pendingConnectRef = useRef<{ nodeId: string; handleId: string | null; nodeType?: string } | null>(null);
  const [dropMenu, setDropMenu] = useState<{
    screenX: number;
    screenY: number;
    flowX: number;
    flowY: number;
    sourceId: string;
    sourceHandle: string | null;
    options: Array<{ type: CanvasNodeType; label: string; targetHandle?: string }>;
  } | null>(null);

  // Incremental diff sync modal
  const [diffModal, setDiffModal] = useState<CanvasDiffSummary | null>(null);

  const flash = useCallback((msg: string) => {
    setNotice(msg);
    window.setTimeout(() => setNotice(null), 3800);
  }, []);

  // v3.0 AI Co-Director bridge hook (drawer state, URL sync, highlights & live patch reload)
  const agentSessionIdParam = searchParams.get("agentSessionId");
  const hasSceneGroups = useMemo(
    () => nodes.some((n) => n.type === "scene_group_node"),
    [nodes],
  );
  const handleGraphLoadedFromAgent = useCallback(
    (flow: { nodes: Node[]; edges: Edge[]; nodeMeta: Record<string, NodeMeta> }) => {
      setNodes(flow.nodes);
      setEdges(flow.edges);
      setNodeMeta(flow.nodeMeta);
    },
    [],
  );
  const handleNodeStatusesMerged = useCallback((statuses: Record<string, string>) => {
    setNodeStatuses((prev) => ({ ...prev, ...statuses }));
  }, []);
  const {
    agentOpen,
    setAgentOpen,
    aiHighlightIds,
    highlightedNodeId,
    setHighlightedNodeId,
    reloadCanvasInPlace,
    selectedAgentNodes,
    handleCanvasPatched,
    handleActiveJobsChange,
  } = useCanvasAgentBridge({
    episodeId,
    nodes,
    nodeMeta,
    isOverviewMode: activeSceneGroupId === null && hasSceneGroups,
    selectedSceneCardId,
    selectedIds,
    inspectorNodeId,
    initialSessionId: agentSessionIdParam,
    graphToFlow,
    onGraphLoaded: handleGraphLoadedFromAgent,
    onNodeStatusesMerged: handleNodeStatusesMerged,
    onFlash: flash,
    onError: setError,
  });

  const [rippleOnTakeChange, setRippleOnTakeChange] = useState(false);

  const pushHistory = useCallback(() => {
    setPast((prev) => [...prev, { nodes, edges, nodeMeta }].slice(-MAX_CANVAS_HISTORY));
    setFuture([]);
  }, [nodes, edges, nodeMeta]);

  const undo = useCallback(() => {
    if (past.length === 0) return;
    const prevSnap = past[past.length - 1]!;
    setFuture((f) => [{ nodes, edges, nodeMeta }, ...f].slice(0, MAX_CANVAS_HISTORY));
    setPast((p) => p.slice(0, -1));
    setNodes(prevSnap.nodes);
    setEdges(prevSnap.edges);
    setNodeMeta(prevSnap.nodeMeta);
  }, [past, nodes, edges, nodeMeta]);

  const redo = useCallback(() => {
    if (future.length === 0) return;
    const nextSnap = future[0]!;
    setPast((p) => [...p, { nodes, edges, nodeMeta }].slice(-MAX_CANVAS_HISTORY));
    setFuture((f) => f.slice(1));
    setNodes(nextSnap.nodes);
    setEdges(nextSnap.edges);
    setNodeMeta(nextSnap.nodeMeta);
  }, [future, nodes, edges, nodeMeta]);

  // Initial load of projects, TTS plugins, and media assets
  useEffect(() => {
    setCustomRecipes(loadCustomRecipes());
    Promise.all([api.listProjects(), api.listPlugins("tts"), api.listMedia()])
      .then(([projList, ttsList, mediaList]) => {
        setProjects(projList);
        setTtsPlugins(ttsList.filter((p) => p.enabled));
        setMediaLibrary(mediaList.filter((m) => m.kind !== "video"));
        const stored = readStoredActiveSelection();
        const {
          activeProjectId: memProj,
          activeEpisodeId: memEp,
          setActiveSelection,
        } = useVoxStore.getState();
        const resolved = resolveActiveProjectAndEpisode(
          projList,
          searchParams.get("projectId"),
          searchParams.get("episodeId"),
          memProj ?? stored.projectId,
          memEp ?? stored.episodeId,
        );
        if (resolved.projectId) {
          setProjectId(resolved.projectId);
          setEpisodeId(resolved.episodeId);
          setActiveSelection(resolved.projectId, resolved.episodeId || null);
        }
      })
      .catch((err) => setError(err instanceof Error ? err.message : "初始化画布失败"));
    api
      .getJimengCatalog()
      .then((res) => {
        if (res.catalog?.voices && Array.isArray(res.catalog.voices)) {
          setJimengVoices(res.catalog.voices);
        }
      })
      .catch(() => undefined);
  }, [searchParams]);

  // Load canonical canvas graph + ScriptIR + annotations when episode changes
  useEffect(() => {
    if (!episodeId) return;
    Promise.all([
      api.getCanvas(episodeId),
      api.getScript(episodeId).catch(() => null),
      api.listAnnotations(episodeId).catch(() => [] as ReviewAnnotation[]),
    ])
      .then(async ([rawGraph, ir, anns]) => {
        let g = rawGraph;
        if (
          g.nodes.length === 0 &&
          ir &&
          ir.scenes.length > 0 &&
          !autoSeededEpisodeRef.current.has(episodeId)
        ) {
          autoSeededEpisodeRef.current.add(episodeId);
          try {
            g = await api.seedCanvasFromScript(episodeId);
          } catch {
            g = rawGraph;
          }
        }
        const flow = graphToFlow(g);
        setNodes(flow.nodes);
        setEdges(flow.edges);
        setNodeMeta(flow.nodeMeta);
        setCanvasHydratedVer((v) => v + 1);
        setScriptIr(ir);
        setAnnotations(anns);
        const hasOmniScene = Boolean(
          ir?.scenes.some((sc) => sc.production_mode === "seed_audio_omni"),
        );
        const hasPerLineScene = Boolean(
          ir?.scenes.some((sc) => sc.production_mode !== "seed_audio_omni"),
        );
        const hasOmniNode = flow.nodes.some((n) => (n.data ?? {})["generation_mode"] === "omni_scene");
        setAiGenMode(
          hasOmniScene && hasPerLineScene
            ? "hybrid"
            : hasOmniNode || hasOmniScene
              ? "seed_audio_omni"
              : "per_line",
        );
        setPast([]);
        setFuture([]);
        setL2ManualPositions({});
        setSelectedIds(new Set());
        setActiveCharacterFilter(null);
        setHighlightFxId(null);
        setInspectorNodeId(null);
        setSelectedSceneCardId(null);

        const focusId = searchParams.get("focusNodeId");
        if (focusId) {
          const target = flow.nodes.find((n) => n.id === focusId);
          if (target) {
            setViewMode("canvas");
            setActiveSceneGroupId(target.parentId ?? null);
            setInspectorNodeId(focusId);
            setHighlightedNodeId(focusId);
            skipNextAutoViewportRef.current = true;
            pendingFocusNodeRef.current = focusId;
            window.setTimeout(() => setHighlightedNodeId(null), 5000);
            return;
          }
        }
        setActiveSceneGroupId(null);
      })
      .catch((err) => setError(err instanceof Error ? err.message : "加载画布失败"));
  }, [episodeId, searchParams]);

  // Pure View-Projection derivations
  const charRegistry = useMemo(() => buildCharacterRegistry(nodes, edges, scriptIr), [nodes, edges, scriptIr]);
  const { scenes: sceneSummaries, ungroupedCount } = useMemo(
    () => buildSceneSummaries(nodes, edges, nodeStatuses, charRegistry, scriptIr, annotations, nodeMeta),
    [nodes, edges, nodeStatuses, charRegistry, scriptIr, annotations, nodeMeta],
  );

  const isOverviewMode = activeSceneGroupId === null && sceneSummaries.length > 0;

  const overviewFlow = useMemo(
    () => projectOverviewFlow(sceneSummaries, activeCharacterFilter, selectedSceneCardId),
    [sceneSummaries, activeCharacterFilter, selectedSceneCardId],
  );

  const detailFlow = useMemo(
    () =>
      projectSceneDetailFlow(nodes, edges, activeSceneGroupId, charRegistry, nodeStatuses, {
        manualPositions: l2ManualPositions,
        showStickyNodes,
        activeCharacterName: activeCharacterFilter,
        selectedIds,
        inspectorNodeId,
        highlightFxId,
      }),
    [
      nodes,
      edges,
      activeSceneGroupId,
      charRegistry,
      nodeStatuses,
      l2ManualPositions,
      showStickyNodes,
      activeCharacterFilter,
      selectedIds,
      inspectorNodeId,
      highlightFxId,
    ],
  );

  const displayNodes = isOverviewMode ? overviewFlow.displayNodes : detailFlow.displayNodes;
  const displayEdges = isOverviewMode ? overviewFlow.displayEdges : detailFlow.displayEdges;

  // Dedicated React Flow node state so 60fps dragging never re-triggers full projection or node re-mounts
  const [rfNodes, setRfNodes] = useState<Node[]>([]);
  const draggingIdsRef = useRef<Set<string>>(new Set());

  useEffect(() => {
    setRfNodes((prev) => {
      const prevMap = new Map(prev.map((n) => [n.id, n]));
      return displayNodes.map((pn) => {
        const old = prevMap.get(pn.id);
        if (!old) return pn;
        return {
          ...pn,
          measured: old.measured,
          dragging: draggingIdsRef.current.has(pn.id) ? old.dragging : undefined,
          position: draggingIdsRef.current.has(pn.id) ? old.position : pn.position,
        };
      });
    });
  }, [displayNodes]);

  const activeSceneSummary = useMemo(
    () => sceneSummaries.find((s) => s.groupId === activeSceneGroupId) ?? null,
    [sceneSummaries, activeSceneGroupId],
  );

  // Camera framing when entering L1, entering L2, or deep-linking a node
  useEffect(() => {
    if (viewMode !== "canvas") return;
    const focusId = pendingFocusNodeRef.current;
    if (focusId) {
      const target = displayNodes.find((n) => n.id === focusId);
      if (target) {
        pendingFocusNodeRef.current = null;
        window.setTimeout(() => {
          void rf.setCenter(target.position.x + 140, target.position.y + 32, { zoom: 1.0, duration: 320 });
        }, 120);
        return;
      }
    }
    if (skipNextAutoViewportRef.current) {
      skipNextAutoViewportRef.current = false;
      return;
    }
    if (displayNodes.length === 0) return;

    const timer = window.setTimeout(() => {
      if (isOverviewMode || displayNodes.length <= 8) {
        void rf.fitView({ padding: 0.14, maxZoom: 1.05, duration: 220 });
      } else {
        // Long scene in L2: frame top lines at crisp Detail LOD (> 0.85) instead of shrinking to ants
        void rf.setViewport({ x: 36, y: 20, zoom: 0.96 }, { duration: 220 });
      }
    }, 80);
    return () => window.clearTimeout(timer);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [activeSceneGroupId, isOverviewMode, viewMode, sceneSummaries.length]);

  const enterScene = useCallback((groupId: string) => {
    setViewMode("canvas");
    setActiveSceneGroupId(groupId);
    setSelectedIds(new Set());
    setHighlightFxId(null);
    setInspectorNodeId(null);
  }, []);

  const backToOverview = useCallback(() => {
    setActiveSceneGroupId(null);
    setSelectedIds(new Set());
    setHighlightFxId(null);
    setInspectorNodeId(null);
  }, []);

  const selectNodeForInspector = useCallback((nodeId: string) => {
    const target = nodes.find((n) => n.id === nodeId);
    setInspectorNodeId(nodeId);
    setHighlightFxId(target?.type === "audio_fx_node" ? nodeId : null);
  }, [nodes]);

  const toggleCharacterFilter = useCallback(
    (charName: string) => {
      setActiveCharacterFilter((prev) => {
        if (prev === charName) return null;
        const entry = charRegistry.byName[charName];
        if (entry?.nodeId) setInspectorNodeId(entry.nodeId);
        return charName;
      });
    },
    [charRegistry],
  );

  // Canonical-safe React Flow change handlers
  const onProjectedNodesChange = useCallback<OnNodesChange<Node>>(
    (changeset) => {
      const changes = changeset.toArray();
      if (isOverviewMode) {
        for (const ch of changes) {
          if (ch.type === "select" && ch.selected) {
            setSelectedSceneCardId(ch.id);
          }
        }
        return;
      }

      // Apply position, dimensions, select, and remove directly on rfNodes at 60fps
      // without triggering full view projection or node re-mounts during drag
      setRfNodes((prev) => {
        const next = prev.slice();
        const remSet = new Set<string>();
        const idxById = new Map<string, number>();
        for (let i = 0; i < next.length; i++) idxById.set(next[i]!.id, i);
        for (const ch of changes) {
          if (ch.type === "remove") {
            remSet.add(ch.id);
            continue;
          }
          if (ch.type === "add") {
            if (!idxById.has(ch.item.id)) {
              idxById.set(ch.item.id, next.length);
              next.push(ch.item);
            }
            continue;
          }
          const idx = idxById.get(ch.id);
          if (idx === undefined) continue;
          const cur = next[idx]!;
          if (ch.type === "position") {
            next[idx] = {
              ...cur,
              position: ch.position ?? cur.position,
              dragging: ch.dragging ?? cur.dragging,
            };
          } else if (ch.type === "dimensions" && ch.dimensions) {
            next[idx] = {
              ...cur,
              measured: {
                width: ch.dimensions.width,
                height: ch.dimensions.height,
              },
            };
          } else if (ch.type === "select") {
            next[idx] = { ...cur, selected: ch.selected };
          } else if (ch.type === "replace") {
            next[idx] = ch.item;
          }
        }
        return remSet.size > 0 ? next.filter((n) => !remSet.has(n.id)) : next;
      });

      const finalPosUpdates: Record<string, { x: number; y: number }> = {};
      let hasFinalPos = false;
      const selectUpdates: Array<{ id: string; selected: boolean }> = [];
      const removals: string[] = [];

      for (const ch of changes) {
        if (ch.type === "position") {
          if (ch.dragging === true) {
            draggingIdsRef.current.add(ch.id);
          } else if (ch.dragging === false) {
            draggingIdsRef.current.delete(ch.id);
            if (ch.position) {
              finalPosUpdates[ch.id] = { x: ch.position.x, y: ch.position.y };
              hasFinalPos = true;
            }
          }
        } else if (ch.type === "select") {
          selectUpdates.push({ id: ch.id, selected: ch.selected });
        } else if (ch.type === "remove") {
          draggingIdsRef.current.delete(ch.id);
          removals.push(ch.id);
        }
      }

      if (hasFinalPos) {
        setL2ManualPositions((prev) => ({ ...prev, ...finalPosUpdates }));
      }
      if (selectUpdates.length > 0) {
        setSelectedIds((prev) => {
          let changed = false;
          const next = new Set(prev);
          for (const u of selectUpdates) {
            if (u.selected && !next.has(u.id)) {
              next.add(u.id);
              changed = true;
            } else if (!u.selected && next.has(u.id)) {
              next.delete(u.id);
              changed = true;
            }
          }
          return changed ? next : prev;
        });
      }
      if (removals.length > 0) {
        pushHistory();
        const remSet = new Set(removals);
        setNodes((prev) => prev.filter((n) => !remSet.has(n.id) && !(n.parentId && remSet.has(n.parentId))));
        setEdges((prev) => prev.filter((e) => !remSet.has(e.source) && !remSet.has(e.target)));
        setInspectorNodeId((cur) => (cur && remSet.has(cur) ? null : cur));
      }
    },
    [isOverviewMode, pushHistory],
  );

  const onProjectedEdgesChange = useCallback<OnEdgesChange<Edge>>(
    (changeset) => {
      if (isOverviewMode) return;
      const remIds = new Set<string>();
      for (const ch of changeset.toArray()) {
        if (ch.type === "remove") remIds.add(ch.id);
      }
      if (remIds.size > 0) {
        pushHistory();
        setEdges((prev) => prev.filter((e) => !remIds.has(e.id)));
      }
    },
    [isOverviewMode, pushHistory],
  );

  const isValidConnection = useCallback(
    (conn: Edge | Connection) => {
      if (isOverviewMode) return false;
      if (!conn.source || !conn.target || conn.source === conn.target) return false;
      const src = nodes.find((n) => n.id === conn.source);
      const dst = nodes.find((n) => n.id === conn.target);
      if (!src || !dst) return false;
      if (src.type === "scene_group_node" || dst.type === "scene_group_node") return false;
      if (dst.type === "review_sticky_node") return true;
      if (src.type === "character_voice_node") return dst.type === "take_compare_node";
      if (dst.type === "audio_fx_node") {
        return ["take_compare_node", "audio_fx_node", "music_sfx_node", "script_node"].includes(src.type ?? "");
      }
      if (dst.type === "music_sfx_node") return src.type === "take_compare_node";
      return true;
    },
    [isOverviewMode, nodes],
  );

  const onConnect = useCallback(
    (conn: Connection) => {
      pushHistory();
      const srcNode = nodes.find((n) => n.id === conn.source);
      const dstNode = nodes.find((n) => n.id === conn.target);
      const label =
        dstNode?.type === "audio_fx_node"
          ? "FX"
          : srcNode?.type === "character_voice_node"
            ? "音色"
            : dstNode?.type === "music_sfx_node"
              ? "锚定"
              : dstNode?.type === "review_sticky_node"
                ? "备注"
                : conn.sourceHandle === "seq"
                  ? "播序"
                  : undefined;
      setEdges((eds) => addEdge({ ...conn, label, animated: label === "FX" || label === "锚定" }, eds));
    },
    [nodes, pushHistory],
  );

  const onConnectStart = useCallback(
    (_: MouseEvent | TouchEvent, params: OnConnectStartParams) => {
      if (isOverviewMode) return;
      const node = nodes.find((n) => n.id === params.nodeId);
      pendingConnectRef.current = {
        nodeId: params.nodeId ?? "",
        handleId: params.handleId ?? null,
        nodeType: node?.type,
      };
    },
    [isOverviewMode, nodes],
  );

  const onConnectEnd: OnConnectEnd = useCallback(
    (event, connectionState) => {
      if (isOverviewMode || connectionState.isValid || !pendingConnectRef.current?.nodeId) {
        pendingConnectRef.current = null;
        return;
      }
      const target = event.target as HTMLElement | null;
      if (!target?.classList.contains("react-flow__pane")) {
        pendingConnectRef.current = null;
        return;
      }
      const ev = "changedTouches" in event ? event.changedTouches[0]! : event;
      const flowPos = rf.screenToFlowPosition({ x: ev.clientX, y: ev.clientY });
      const pending = pendingConnectRef.current;
      pendingConnectRef.current = null;
      setDropMenu({
        screenX: ev.clientX,
        screenY: ev.clientY,
        flowX: flowPos.x,
        flowY: flowPos.y,
        sourceId: pending.nodeId,
        sourceHandle: pending.handleId,
        options: legalDropTargetsForHandle(pending.handleId, pending.nodeType),
      });
    },
    [isOverviewMode, rf],
  );

  const updateNodeData = useCallback((nodeId: string, patch: Record<string, unknown>) => {
    setNodes((prev) => prev.map((n) => (n.id === nodeId ? { ...n, data: { ...n.data, ...patch } } : n)));
  }, []);

  const deleteNode = useCallback(
    (nodeId: string) => {
      pushHistory();
      setNodes((prev) => prev.filter((n) => n.id !== nodeId && n.parentId !== nodeId));
      setEdges((prev) => prev.filter((e) => e.source !== nodeId && e.target !== nodeId));
      setInspectorNodeId((cur) => (cur === nodeId ? null : cur));
    },
    [pushHistory],
  );

  const toggleLock = useCallback(
    (nodeId: string) => {
      pushHistory();
      setNodeMeta((prev) => {
        const cur = prev[nodeId] ?? { locked: false, generatedBy: "human" };
        return { ...prev, [nodeId]: { ...cur, locked: !cur.locked } };
      });
    },
    [pushHistory],
  );

  const toggleSceneCollapse = useCallback((groupId: string) => {
    setNodes((prev) =>
      prev.map((n) =>
        n.id === groupId ? { ...n, data: { ...n.data, collapsed: !Boolean(n.data["collapsed"]) } } : n,
      ),
    );
  }, []);

  const auditionSelection = useCallback(
    async (explicitIds?: string[]) => {
      if (auditioning) {
        webAudioEngine.stop();
        setAuditioning(false);
        return;
      }
      const targetIds =
        explicitIds && explicitIds.length > 0
          ? explicitIds
          : selectedIds.size > 0
            ? [...selectedIds]
            : activeSceneGroupId && activeSceneGroupId !== "__ungrouped__"
              ? [activeSceneGroupId]
              : [];
      const previewTl = buildPreviewTimelineFromCanvas(episodeId || "preview", nodes, edges, targetIds);
      if (!previewTl) {
        setError("所选区域暂无已合成音频，请先抽卡或点击「生成全部音频」");
        return;
      }
      setAuditioning(true);
      flash(targetIds.length > 0 ? "正在画布内实时串听选中场次/节点（含 IR FX 与锚定音效）" : "正在画布内串听全部就绪节点");
      try {
        await webAudioEngine.play(
          previewTl,
          0,
          () => undefined,
          () => setAuditioning(false),
        );
      } catch (err) {
        setAuditioning(false);
        setError(err instanceof Error ? err.message : "画布串听失败");
      }
    },
    [auditioning, selectedIds, activeSceneGroupId, nodes, edges, episodeId, flash],
  );

  // Keyboard shortcuts: Ctrl+Z / Ctrl+Shift+Z / Space (audition) / Escape (close menu or go back)
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      const tag = (e.target as HTMLElement | null)?.tagName;
      if (tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT") return;
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "z") {
        e.preventDefault();
        if (e.shiftKey) redo();
        else undo();
      } else if (e.code === "Space") {
        e.preventDefault();
        void auditionSelection();
      } else if (e.key === "Escape") {
        setDropMenu(null);
        setAddMenuOpen(false);
        setRecipesOpen(false);
        if (inspectorNodeId) {
          setInspectorNodeId(null);
          setHighlightFxId(null);
        }
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [undo, redo, auditionSelection, inspectorNodeId]);

  const synthesizeNode = useCallback(
    async (
      nodeId: string,
      ttsPluginId: string,
      opts?: { scenario?: string; model?: string; voiceId?: string; params?: Record<string, unknown> },
    ) => {
      if (!episodeId) return;
      const node = nodes.find((n) => n.id === nodeId);
      if (!node) return;
      setNodeStatuses((prev) => ({ ...prev, [nodeId]: "generating" }));
      try {
        const voiceEdge = edges.find((e) => {
          const peerId = e.source === nodeId ? e.target : e.target === nodeId ? e.source : null;
          return peerId && nodes.some((n) => n.id === peerId && n.type === "character_voice_node");
        });
        const voiceNode = voiceEdge
          ? nodes.find((n) => n.id === (voiceEdge.source === nodeId ? voiceEdge.target : voiceEdge.source))
          : null;
        const res = await api.synthesizeCanvasNode(episodeId, {
          node_id: nodeId,
          line_id: node.data["line_id"] ? String(node.data["line_id"]) : null,
          character_name: String(node.data["character_name"] ?? "旁白"),
          text: String(node.data["text"] ?? ""),
          prompt_directive: node.data["prompt_directive"] ? String(node.data["prompt_directive"]) : null,
          emotion_tag: String(node.data["emotion_tag"] ?? "neutral"),
          tts_plugin_id: ttsPluginId,
          voice_asset_id: voiceNode?.data["voice_asset_id"] ? String(voiceNode.data["voice_asset_id"]) : null,
          voice_id: opts?.voiceId ?? (voiceNode?.data["voice_id"] ? String(voiceNode.data["voice_id"]) : null),
          scenario: opts?.scenario ?? (node.data["scenario"] ? String(node.data["scenario"]) : null),
          model: opts?.model ?? (node.data["model"] ? String(node.data["model"]) : null),
          params: opts?.params ?? {},
          run_asr_qa: node.data["generation_mode"] !== "omni_scene",
        });
        updateNodeData(nodeId, { line_id: res.line_id, takes: res.takes, active_take_id: res.active_take_id, status: "ready" });
        setNodeStatuses((prev) => ({ ...prev, [nodeId]: "ready" }));
        setMediaLibrary((prev) =>
          prev.some((m) => m.media_asset_id === res.media_asset.media_asset_id) ? prev : [res.media_asset, ...prev],
        );
        flash(`已通过 ${res.plugin_id} 合成并追加 Take`);
      } catch (err) {
        setNodeStatuses((prev) => ({ ...prev, [nodeId]: "error" }));
        setError(err instanceof Error ? err.message : "节点抽卡合成失败");
      }
    },
    [episodeId, nodes, edges, updateNodeData, flash],
  );

  const generateMusicForNode = useCallback(
    async (nodeId: string, prompt: string, durationS: number) => {
      const node = nodes.find((n) => n.id === nodeId);
      setNodeStatuses((prev) => ({ ...prev, [nodeId]: "generating" }));
      try {
        const asset = await api.generateMusicAsset({
          prompt,
          duration_s: durationS,
          name: String(node?.data["label"] ?? `SeedMusic_${durationS}s`),
          project_id: projectId || null,
          episode_id: episodeId || null,
        });
        setMediaLibrary((prev) => [asset, ...prev]);
        updateNodeData(nodeId, {
          media_asset_id: asset.media_asset_id,
          media_name: asset.name,
          duration_ms: asset.duration_ms || durationS * 1000,
          status: "ready",
        });
        setNodeStatuses((prev) => ({ ...prev, [nodeId]: "ready" }));
        flash(`SeedMusic 1.0 已生成并绑定配乐：${asset.name}`);
      } catch (err) {
        setNodeStatuses((prev) => ({ ...prev, [nodeId]: "error" }));
        setError(err instanceof Error ? err.message : "SeedMusic 配乐生成失败（请确认 /plugins 已启用即梦 Bridge）");
      }
    },
    [nodes, projectId, episodeId, updateNodeData, flash],
  );

  const syncNodeToTimeline = useCallback(
    async (nodeId: string) => {
      if (!episodeId) return;
      try {
        await api.saveCanvas(episodeId, flowToGraph(episodeId, nodes, edges, nodeMeta));
        const res = await api.syncCanvasNodeToTimeline(episodeId, nodeId, { preserve_trim: true });
        flash(`已热更新时间轴片段 (${res.updated_clip_ids.join(", ")})，原有精剪已保留`);
      } catch (err) {
        setError(err instanceof Error ? err.message : "热更新失败（请先同步入轨）");
      }
    },
    [episodeId, nodes, edges, nodeMeta, flash],
  );

  const auditionAsset = useCallback(async (assetId: string) => {
    try {
      await webAudioEngine.auditionSingleAssetWithPreset(assetId, null);
    } catch (err) {
      setError(err instanceof Error ? err.message : "试听失败");
    }
  }, []);

  const auditionFxNode = useCallback(
    async (fxNodeId: string, preset: ScenePresetName) => {
      const visited = new Set<string>([fxNodeId]);
      const queue: string[] = [fxNodeId];
      let assetId: string | undefined;
      while (queue.length > 0 && !assetId) {
        const cur = queue.shift()!;
        for (const e of edges) {
          const peerId = e.target === cur ? e.source : e.source === cur ? e.target : null;
          if (!peerId || visited.has(peerId)) continue;
          visited.add(peerId);
          const peer = nodes.find((n) => n.id === peerId);
          if (!peer) continue;
          if (peer.type === "take_compare_node") {
            const takes = Array.isArray(peer.data["takes"]) ? (peer.data["takes"] as LineTake[]) : [];
            const activeId = peer.data["active_take_id"] ? String(peer.data["active_take_id"]) : undefined;
            const chosen = takes.find((t) => t.take_id === activeId) ?? takes[takes.length - 1];
            if (chosen?.media_asset_id) {
              assetId = chosen.media_asset_id;
              break;
            }
          } else if (peer.type === "music_sfx_node" && peer.data["media_asset_id"]) {
            assetId = String(peer.data["media_asset_id"]);
            break;
          } else if (peer.type === "audio_fx_node") {
            queue.push(peerId);
          }
        }
      }
      if (!assetId) assetId = mediaLibrary[0]?.media_asset_id;
      if (!assetId) {
        setError("请先将「对白盲听墙」或「BGM/SFX」连接到此音效节点");
        return;
      }
      try {
        await webAudioEngine.auditionSingleAssetWithPreset(assetId, preset);
        flash(`正在通过 Web Audio Convolver 实时试听「${SCENE_PRESET_SPECS[preset].label}」`);
      } catch (err) {
        setError(err instanceof Error ? err.message : "实时试听失败");
      }
    },
    [edges, nodes, mediaLibrary, flash],
  );

  const actions = useMemo<CanvasActions>(
    () => ({
      blindMode,
      ttsPlugins,
      mediaLibrary,
      episodeId,
      edges,
      nodes,
      nodeMeta,
      nodeStatuses,
      highlightedNodeId,
      activeCharacterFilter,
      inspectorNodeId,
      charRegistry,
      jimengVoices,
      enterScene,
      selectNodeForInspector,
      updateNodeData,
      deleteNode,
      toggleLock,
      toggleSceneCollapse,
      auditionSelection,
      synthesizeNode,
      syncNodeToTimeline,
      auditionFxNode,
      auditionAsset,
      generateMusicForNode,
    }),
    [
      blindMode,
      ttsPlugins,
      mediaLibrary,
      episodeId,
      edges,
      nodes,
      nodeMeta,
      nodeStatuses,
      highlightedNodeId,
      activeCharacterFilter,
      inspectorNodeId,
      charRegistry,
      jimengVoices,
      enterScene,
      selectNodeForInspector,
      updateNodeData,
      deleteNode,
      toggleLock,
      toggleSceneCollapse,
      auditionSelection,
      synthesizeNode,
      syncNodeToTimeline,
      auditionFxNode,
      auditionAsset,
      generateMusicForNode,
    ],
  );

  const canvasState = useMemo(() => ({ nodes, edges, nodeMeta }), [nodes, edges, nodeMeta]);
  const canvasFingerprint = useCallback(
    (st: { nodes: Node[]; edges: Edge[]; nodeMeta: Record<string, NodeMeta> }) =>
      JSON.stringify({
        nodes: st.nodes.map((n) => ({
          id: n.id,
          type: n.type,
          x: Math.round(n.position.x),
          y: Math.round(n.position.y),
          parentId: n.parentId ?? null,
          data: n.data,
        })),
        edges: st.edges.map((e) => ({
          id: e.id,
          source: e.source,
          target: e.target,
          sourceHandle: e.sourceHandle ?? null,
          targetHandle: e.targetHandle ?? null,
          label: e.label ?? null,
        })),
        nodeMeta: st.nodeMeta,
      }),
    [],
  );
  const handleAutoSaveCanvas = useCallback(
    async (st: { nodes: Node[]; edges: Edge[]; nodeMeta: Record<string, NodeMeta> }, targetEpId: string) => {
      await api.saveCanvas(targetEpId, flowToGraph(targetEpId, st.nodes, st.edges, st.nodeMeta));
    },
    [],
  );
  const canvasAutoSave = useAutoSave({
    enabled: Boolean(episodeId && canvasHydratedVer > 0),
    resourceKey: episodeId,
    hydratedVersion: canvasHydratedVer,
    data: canvasState,
    getFingerprint: canvasFingerprint,
    delayMs: 800,
    onSave: handleAutoSaveCanvas,
  });

  const handleMaterialize = async () => {
    if (!episodeId) return;
    setBusy(true);
    setError(null);
    try {
      await canvasAutoSave.flushNow();
      const job = await api.submitCanvasMaterializeJob(episodeId, {
        auto_generate_music_fallback: true,
        concurrency: 4,
      });
      setMaterializeJob(job);
      const done = await api.waitForJob(job.job_id, (updated) => {
        setMaterializeJob(updated);
        const statuses = updated.result["node_statuses"] as Record<string, string> | undefined;
        if (statuses) setNodeStatuses(statuses);
      });
      const updatedCanvas = done.result["canvas"] as CanvasGraph | undefined;
      if (updatedCanvas) {
        const flow = graphToFlow(updatedCanvas);
        setNodes(flow.nodes);
        setEdges(flow.edges);
        setNodeMeta(flow.nodeMeta);
        setCanvasHydratedVer((v) => v + 1);
      }
      const mediaList = await api.listMedia();
      setMediaLibrary(mediaList.filter((m) => m.kind !== "video"));
      flash(done.message);
    } catch (err) {
      setError(err instanceof Error ? err.message : "生成音频失败");
    } finally {
      setBusy(false);
    }
  };

  const handleOpenDiffModal = async () => {
    if (!episodeId) return;
    setBusy(true);
    setError(null);
    try {
      await canvasAutoSave.flushNow();
      const diff = await api.diffCanvasToTimeline(episodeId, {
        auto_synthesize_missing: false,
        ripple_on_take_change: rippleOnTakeChange,
      });
      setDiffModal(diff);
    } catch (err) {
      setError(err instanceof Error ? err.message : "计算同步预览失败");
    } finally {
      setBusy(false);
    }
  };

  const handleConfirmCompile = async (mode: "incremental" | "replace") => {
    if (!episodeId) return;
    setDiffModal(null);
    setBusy(true);
    setError(null);
    try {
      await canvasAutoSave.flushNow();
      await api.compileCanvasToTimeline(episodeId, {
        auto_synthesize_missing: autoSynthMissing,
        sync_review_notes: true,
        mode,
        ripple_on_take_change: rippleOnTakeChange,
        apply_broadcast_packaging: applyPackaging,
      });
      router.push(
        `/timeline?projectId=${encodeURIComponent(projectId)}&episodeId=${encodeURIComponent(episodeId)}&compiled=1`,
      );
    } catch (err) {
      setError(err instanceof Error ? err.message : "推送入轨失败");
      setBusy(false);
    }
  };

  const addCustomNode = (type: CanvasNodeType, pos?: { x: number; y: number }): string => {
    pushHistory();
    const id = `node-${type}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 5)}`;
    const defaults: Record<CanvasNodeType, Record<string, unknown>> = {
      script_node: { title: "新剧本片段", scene_count: 1, line_count: 0, status: "ready" },
      scene_group_node: {
        title: `新场次 ${sceneSummaries.length + 1}`,
        summary: "0 句对白",
        collapsed: false,
        width: 1080,
        height: 520,
        status: "pending",
      },
      character_voice_node: { name: "新角色", preferred_tts_plugin_id: ttsPlugins[0]?.plugin_id ?? "" },
      take_compare_node: {
        character_name: activeCharacterFilter ?? "旁白",
        text: "在此输入台词",
        emotion_tag: "neutral",
        takes: [],
        track_target: "dialogue_main",
        pan: 0,
        status: "pending",
      },
      audio_fx_node: {
        label: "电话预设",
        preset: "phone",
        tier: "web_ir_preset",
        plugin_id: "builtin-ir",
        parameters: { wet_dry_mix: 0.55 },
        bypass: false,
        status: "ready",
      },
      music_sfx_node: {
        label: "新配乐/音效",
        track_type: "sfx_anchored",
        media_asset_id: null,
        auto_ducking: false,
        gain_db: -2,
        start_ms: 0,
        status: "pending",
      },
      review_sticky_node: { note: "审片/导演备注...", status: "ready" },
    };

    const inRealScene = Boolean(
      activeSceneGroupId && activeSceneGroupId !== "__ungrouped__" && type !== "scene_group_node" && type !== "character_voice_node" && type !== "script_node",
    );
    const parentId = inRealScene ? activeSceneGroupId! : undefined;
    const maxGroupX = sceneSummaries.reduce((m, s) => Math.max(m, nodes.find((n) => n.id === s.groupId)?.position.x ?? 0), 0);
    const canonicalPos =
      type === "scene_group_node"
        ? { x: maxGroupX + 1360, y: 40 }
        : pos ?? { x: 40 + (nodes.length % 4) * 32, y: 60 + (nodes.length % 5) * 60 };

    setNodes((prev) => [
      ...(type === "scene_group_node"
        ? [{ id, type, position: canonicalPos, data: defaults[type], zIndex: -1 }]
        : []),
      ...prev,
      ...(type !== "scene_group_node"
        ? [{ id, type, position: canonicalPos, parentId, data: defaults[type], zIndex: 1 }]
        : []),
    ]);

    if (pos && type !== "scene_group_node" && type !== "character_voice_node") {
      setL2ManualPositions((prev) => ({ ...prev, [id]: pos }));
    }
    setAddMenuOpen(false);
    if (type !== "scene_group_node") {
      setInspectorNodeId(id);
    }
    return id;
  };

  const insertRecipe = (recipe: SoundRecipe) => {
    pushHistory();
    const base = { x: 380, y: 120 + (nodes.length % 4) * 60 };
    const inRealScene = Boolean(activeSceneGroupId && activeSceneGroupId !== "__ungrouped__");
    const parentId = inRealScene ? activeSceneGroupId! : undefined;
    const idMap = new Map<string, string>();
    const newPositions: Record<string, { x: number; y: number }> = {};

    const newNodes: Node[] = recipe.nodes.map((rn) => {
      const nid = `node-${rn.type}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 5)}`;
      idMap.set(rn.tempKey, nid);
      const pos = { x: base.x + rn.dx, y: base.y + rn.dy };
      if (inRealScene) newPositions[nid] = pos;
      return {
        id: nid,
        type: rn.type,
        position: pos,
        parentId,
        data: { ...rn.data },
        zIndex: 1,
      };
    });
    const newEdges: Edge[] = recipe.edges.map((re) => ({
      id: `e-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 5)}`,
      source: idMap.get(re.sourceKey)!,
      target: idMap.get(re.targetKey)!,
      sourceHandle: re.sourceHandle,
      targetHandle: re.targetHandle,
      label: re.label,
      animated: re.label === "FX" || re.label === "锚定",
    }));
    setNodes((prev) => [...prev, ...newNodes]);
    setEdges((prev) => [...prev, ...newEdges]);
    if (inRealScene) {
      setL2ManualPositions((prev) => ({ ...prev, ...newPositions }));
    }
    setRecipesOpen(false);
    flash(`已插入声音配方「${recipe.name}」`);
  };

  const handleSaveSelectionRecipe = () => {
    const selected = nodes.filter((n) => selectedIds.has(n.id));
    const rec = recipeFromSelection(newRecipeName, selected, edges);
    if (!rec) {
      setError("请先框选至少 1 个非分组节点再保存为配方");
      return;
    }
    setCustomRecipes(saveCustomRecipe(rec));
    setNewRecipeName("");
    flash(`已保存自定义配方「${rec.name}」`);
  };

  const resetL2Layout = () => {
    setL2ManualPositions({});
    flash("已重置当前场次正交紧凑布局");
    window.setTimeout(() => void rf.setViewport({ x: 36, y: 20, zoom: 0.96 }, { duration: 220 }), 60);
  };

  const summary = useMemo(() => {
    const takes = nodes.filter((n) => n.type === "take_compare_node");
    const readyTakes = takes.filter((n) => Array.isArray(n.data["takes"]) && n.data["takes"].length > 0).length;
    const musicTotal = nodes.filter((n) => n.type === "music_sfx_node");
    const musicBound = musicTotal.filter((n) => Boolean(n.data["media_asset_id"])).length;
    const totalMat = takes.length + musicTotal.length;
    const readyMat = readyTakes + musicBound;
    const pct = totalMat > 0 ? Math.round((readyMat / totalMat) * 100) : 100;
    return {
      takes: takes.length,
      readyTakes,
      missingSynth: takes.length - readyTakes,
      musicTotal: musicTotal.length,
      musicBound,
      totalMat,
      readyMat,
      pct,
      allGreen: totalMat > 0 && readyMat === totalMat,
    };
  }, [nodes]);

  const totalVoiceEdgeCount = useMemo(
    () =>
      edges.filter(
        (e) =>
          e.sourceHandle === "voice" ||
          e.targetHandle === "voice" ||
          nodes.some(
            (n) =>
              n.type === "character_voice_node" && (n.id === e.source || n.id === e.target),
          ),
      ).length,
    [edges, nodes],
  );

  const currentProject = projects.find((p) => p.project_id === projectId) ?? null;
  const hasAtmosphere =
    viewMode === "canvas" &&
    !isOverviewMode &&
    (detailFlow.atmosphere.bgm.length > 0 ||
      detailFlow.atmosphere.roomTone.length > 0 ||
      detailFlow.atmosphere.sceneFx.length > 0);

    return (
      <div className="flex h-dvh flex-col overflow-hidden bg-[#0e0f12] text-zinc-100">
        <EpisodeWorkflowBar
          activeStep="canvas"
          projects={projects}
          projectId={projectId}
          episodeId={episodeId}
          onSelectProject={(nextProjId, nextEpId) => {
            setProjectId(nextProjId);
            setEpisodeId(nextEpId);
            useVoxStore.getState().setActiveSelection(nextProjId, nextEpId || null);
          }}
          onSelectEpisode={(nextEpId) => {
            setEpisodeId(nextEpId);
            useVoxStore.getState().setActiveSelection(projectId || null, nextEpId || null);
          }}
          saveStatus={canvasAutoSave.status}
          saveError={canvasAutoSave.errorMessage}
          onRetrySave={() => void canvasAutoSave.flushNow()}
          onBeforeNavigate={() => canvasAutoSave.flushNow()}
          lockedByName={episodeLock.lockedByName}
          onTakeoverLock={() => episodeLock.takeoverLock()}
          rightSlot={
            <div className="flex items-center gap-1.5">
              <div className="hidden items-center gap-1.5 rounded-md border border-[#252934] bg-[#0e0f12] px-2 py-1 lg:flex">
                <div className="h-1.5 w-10 overflow-hidden rounded-full bg-[#252934]">
                  <div
                    className={`h-full transition-all ${summary.allGreen ? "bg-emerald-400" : "bg-sky-400"}`}
                    style={{ width: `${summary.pct}%` }}
                  />
                </div>
                <span className="font-mono text-[10px] text-emerald-300">
                  {summary.readyMat}/{summary.totalMat}
                </span>
              </div>
              <button
                type="button"
                disabled={busy || !episodeId}
                onClick={() => void handleOpenDiffModal()}
                className={`inline-flex h-7 items-center gap-1.5 rounded-md px-3 text-[11px] font-semibold transition disabled:opacity-50 ${
                  summary.allGreen
                    ? "bg-emerald-500 text-slate-950 shadow-[0_0_12px_rgba(16,185,129,0.45)] hover:bg-emerald-400"
                    : "bg-sky-500 text-slate-950 hover:bg-sky-400"
                }`}
              >
                <GitCompare className="h-3.5 w-3.5" />
                <span>进入多轨精剪</span>
                <ArrowRight className="h-3.5 w-3.5" />
              </button>
            </div>
          }
        />

        {/* Single Clean 40px Canvas Toolbar */}
        <div className="relative flex h-10 shrink-0 items-center justify-between gap-2 border-b border-[#252934] bg-[#111317] px-3 text-[11px]">
          {/* Left: L1/L2 nav + Storyboard + Audition + Undo/Redo */}
          <div className="flex min-w-0 items-center gap-1.5">
            {viewMode === "canvas" && isOverviewMode ? (
              <>
                <span className="inline-flex h-7 shrink-0 items-center gap-1 rounded-md bg-sky-500/15 px-2 font-medium text-sky-300">
                  <Layers className="h-3 w-3" />
                  总览 ({sceneSummaries.length}场)
                </span>
                {ungroupedCount > 0 && (
                  <button
                    type="button"
                    onClick={() => enterScene("__ungrouped__")}
                    className="h-7 shrink-0 rounded-md border border-[#2a2f3b] bg-[#181b21] px-2 text-[10px] text-zinc-300 hover:border-sky-400"
                  >
                    未分组 ({ungroupedCount})
                  </button>
                )}
              </>
            ) : viewMode === "canvas" && sceneSummaries.length > 0 ? (
              <>
                <button
                  type="button"
                  onClick={backToOverview}
                  className="inline-flex h-7 shrink-0 items-center gap-1 rounded-md border border-[#2a2f3b] bg-[#181b21] px-2 text-[11px] font-medium text-zinc-200 hover:border-sky-400 hover:text-white"
                >
                  <ArrowLeft className="h-3 w-3" />
                  <span>总览</span>
                </button>
                <select
                  aria-label="切换场次"
                  className="h-7 max-w-[170px] rounded-md border border-[#2a2f3b] bg-[#181b21] px-1.5 text-[11px] font-medium text-sky-200 outline-none focus:border-sky-400"
                  value={activeSceneGroupId ?? ""}
                  onChange={(e) => {
                    if (e.target.value) enterScene(e.target.value);
                  }}
                >
                  {sceneSummaries.map((sc) => (
                    <option key={sc.groupId} value={sc.groupId}>
                      S{sc.index} · {sc.title} ({sc.dialogueCount}句)
                    </option>
                  ))}
                  {ungroupedCount > 0 && (
                    <option value="__ungrouped__">未分组 ({ungroupedCount})</option>
                  )}
                </select>
              </>
            ) : null}

            <button
              type="button"
              onClick={() => setViewMode((v) => (v === "canvas" ? "table" : "canvas"))}
              className={`inline-flex h-7 shrink-0 items-center gap-1 rounded-md border px-2 font-medium transition ${
                viewMode === "table"
                  ? "border-emerald-500/50 bg-emerald-500/15 text-emerald-300"
                  : "border-[#2a2f3b] bg-[#181b21] text-zinc-300 hover:border-zinc-500 hover:text-white"
              }`}
              title="在画布与分镜表之间切换"
            >
              <Table2 className="h-3.5 w-3.5" />
              <span>分镜表</span>
            </button>

            <button
              type="button"
              onClick={() =>
                void (activeSceneSummary && viewMode === "canvas" && !isOverviewMode
                  ? auditionSelection([activeSceneSummary.groupId])
                  : auditionSelection())
              }
              className={`inline-flex h-7 shrink-0 items-center gap-1 rounded-md border px-2 font-medium transition ${
                auditioning
                  ? "border-rose-500/60 bg-rose-500/20 text-rose-200"
                  : "border-[#2a2f3b] bg-[#181b21] text-emerald-300 hover:border-emerald-500/50"
              }`}
              title="实时串听当前场次或选中卡片 (Space)"
            >
              {auditioning ? <Square className="h-3 w-3" /> : <Play className="h-3 w-3" />}
              <span>{auditioning ? "停止" : "串听"}</span>
            </button>

            <div className="flex items-center rounded-md border border-[#2a2f3b] bg-[#181b21]">
              <button
                type="button"
                disabled={past.length === 0}
                onClick={undo}
                className="inline-flex h-7 w-7 items-center justify-center text-zinc-300 hover:text-white disabled:opacity-35"
                title="撤销 (Ctrl+Z)"
              >
                <Undo2 className="h-3.5 w-3.5" />
              </button>
              <button
                type="button"
                disabled={future.length === 0}
                onClick={redo}
                className="inline-flex h-7 w-7 items-center justify-center border-l border-[#2a2f3b] text-zinc-300 hover:text-white disabled:opacity-35"
                title="重做 (Ctrl+Shift+Z)"
              >
                <Redo2 className="h-3.5 w-3.5" />
              </button>
            </div>
          </div>

          {/* Center: + 添加 dropdown & 角色与声场 popover */}
          <div className="flex shrink-0 items-center gap-1.5">
            <div className="relative">
              <button
                type="button"
                onClick={() => {
                  setSettingsOpen(false);
                  setAddMenuOpen((v) => !v);
                }}
                className="inline-flex h-7 items-center gap-1 rounded-md border border-[#2a2f3b] bg-[#181b21] px-2.5 text-[11px] font-medium text-zinc-200 hover:border-sky-400"
              >
                <Plus className="h-3.5 w-3.5" />
                <span>添加</span>
                <ChevronDown className="h-3 w-3 opacity-70" />
              </button>
              {addMenuOpen && (
                <div className="absolute left-0 top-8 z-40 w-40 rounded-lg border border-[#2a2f3b] bg-[#181b21] p-1 shadow-2xl">
                  {([
                    ["scene_group_node", "场次框"],
                    ["take_compare_node", "对白盲听墙"],
                    ["audio_fx_node", "空间 / IR FX"],
                    ["music_sfx_node", "BGM / SFX"],
                    ["character_voice_node", "角色音色"],
                    ["review_sticky_node", "导演便签"],
                  ] as const).map(([t, lbl]) => (
                    <button
                      key={t}
                      type="button"
                      onClick={() => {
                        setAddMenuOpen(false);
                        addCustomNode(t);
                      }}
                      className="w-full rounded px-2 py-1.5 text-left text-[11px] text-zinc-200 hover:bg-[#252a36] hover:text-white"
                    >
                      + {lbl}
                    </button>
                  ))}
                  <button
                    type="button"
                    onClick={() => {
                      setAddMenuOpen(false);
                      setRecipesOpen(true);
                    }}
                    className="mt-0.5 w-full rounded border-t border-[#252934] px-2 py-1.5 text-left text-[11px] text-amber-300 hover:bg-[#252a36]"
                  >
                    <PackagePlus className="mr-1 inline h-3 w-3" /> 声音配方库
                  </button>
                </div>
              )}
            </div>

            <div className="relative">
              <button
                type="button"
                onClick={() => {
                  setAddMenuOpen(false);
                  setSettingsOpen((v) => !v);
                }}
                className={`inline-flex h-7 items-center gap-1 rounded-md border px-2.5 text-[11px] font-medium transition ${
                  settingsOpen || activeCharacterFilter
                    ? "border-sky-400/60 bg-sky-500/15 text-sky-200"
                    : "border-[#2a2f3b] bg-[#181b21] text-zinc-300 hover:border-zinc-500 hover:text-white"
                }`}
                title="管理全局角色音色、当前场次声场、盲听与排版选项"
              >
                <Users className="h-3.5 w-3.5" />
                <span>角色与声场</span>
                <span className="rounded bg-[#0e0f12]/70 px-1 py-0 text-[9px] text-zinc-400">
                  {charRegistry.list.length}
                </span>
                {hasAtmosphere && <span className="h-1.5 w-1.5 rounded-full bg-cyan-400" />}
              </button>

              {settingsOpen && (
                <div className="absolute left-1/2 top-8 z-40 w-[340px] -translate-x-1/2 space-y-3 rounded-xl border border-[#2a2f3b] bg-[#161a22] p-3 shadow-2xl">
                  <div className="flex items-center justify-between text-xs font-semibold text-white">
                    <span>角色音色与画布设置</span>
                    <button
                      type="button"
                      onClick={() => setSettingsOpen(false)}
                      className="text-zinc-400 hover:text-white"
                    >
                      <X className="h-3.5 w-3.5" />
                    </button>
                  </div>

                  {/* Character Voices */}
                  <div className="space-y-1.5">
                    <div className="flex items-center justify-between text-[10px] text-zinc-400">
                      <span>角色音色（点击高亮全剧台词）</span>
                      <button
                        type="button"
                        onClick={() => addCustomNode("character_voice_node")}
                        className="text-sky-400 hover:text-sky-300"
                      >
                        + 新增音色
                      </button>
                    </div>
                    <div className="flex flex-wrap gap-1.5">
                      {charRegistry.list.map((ch) => {
                        const active = activeCharacterFilter === ch.name;
                        return (
                          <button
                            key={ch.key}
                            type="button"
                            onClick={() => toggleCharacterFilter(ch.name)}
                            style={{
                              borderColor: active ? ch.color.hex : ch.color.border,
                              backgroundColor: active ? ch.color.bg : "rgba(24,27,33,0.9)",
                              color: active ? "#ffffff" : ch.color.text,
                            }}
                            className={`inline-flex items-center gap-1 rounded-full border px-2 py-0.5 text-[10px] font-medium transition ${
                              active ? "ring-1 ring-white/40" : "hover:brightness-125"
                            }`}
                          >
                            <span
                              className="h-1.5 w-1.5 rounded-full"
                              style={{ backgroundColor: ch.color.hex }}
                            />
                            <span>{ch.name}</span>
                            <span className="font-mono text-[9px] opacity-70">{ch.lineCount}</span>
                          </button>
                        );
                      })}
                      {charRegistry.list.length === 0 && (
                        <span className="text-[10px] text-zinc-500">暂无角色音色卡片</span>
                      )}
                    </div>
                  </div>

                  {/* Scene Atmosphere (when drilled into L2) */}
                  {hasAtmosphere && (
                    <div className="space-y-1.5 border-t border-[#232836] pt-2.5">
                      <div className="text-[10px] text-zinc-400">本场默认声场</div>
                      <div className="flex flex-wrap gap-1.5">
                        {detailFlow.atmosphere.bgm.map((bgm) => {
                          const d = (bgm.data ?? {}) as Record<string, unknown>;
                          const assetId = d["media_asset_id"] ? String(d["media_asset_id"]) : null;
                          return (
                            <span
                              key={bgm.id}
                              className="inline-flex items-center gap-1 rounded-md border border-cyan-500/35 bg-cyan-500/10 px-2 py-0.5 text-[10px] text-cyan-200"
                            >
                              <button
                                type="button"
                                onClick={() => {
                                  selectNodeForInspector(bgm.id);
                                  setSettingsOpen(false);
                                }}
                                className="inline-flex items-center gap-1"
                              >
                                <Music className="h-2.5 w-2.5" />
                                {String(d["label"] ?? "配乐")}
                              </button>
                              {assetId && (
                                <button
                                  type="button"
                                  onClick={() => void auditionAsset(assetId)}
                                  className="text-cyan-300 hover:text-white"
                                  title="试听本场 BGM"
                                >
                                  <Play className="h-2.5 w-2.5" />
                                </button>
                              )}
                            </span>
                          );
                        })}
                        {detailFlow.atmosphere.roomTone.map((rt) => {
                          const d = (rt.data ?? {}) as Record<string, unknown>;
                          const assetId = d["media_asset_id"] ? String(d["media_asset_id"]) : null;
                          return (
                            <span
                              key={rt.id}
                              className="inline-flex items-center gap-1 rounded-md border border-zinc-600/50 bg-zinc-800/70 px-2 py-0.5 text-[10px] text-zinc-300"
                            >
                              <button
                                type="button"
                                onClick={() => {
                                  selectNodeForInspector(rt.id);
                                  setSettingsOpen(false);
                                }}
                              >
                                {String(d["label"] ?? "环境底噪")}
                              </button>
                              {assetId && (
                                <button
                                  type="button"
                                  onClick={() => void auditionAsset(assetId)}
                                  className="text-zinc-300 hover:text-white"
                                  title="试听环境底噪"
                                >
                                  <Play className="h-2.5 w-2.5" />
                                </button>
                              )}
                            </span>
                          );
                        })}
                        {detailFlow.atmosphere.sceneFx.map((fx) => (
                          <span
                            key={fx.nodeId}
                            className="inline-flex items-center gap-1 rounded-md border border-purple-500/40 bg-purple-500/12 px-2 py-0.5 text-[10px] text-purple-200"
                          >
                            <button
                              type="button"
                              onClick={() => {
                                setInspectorNodeId(fx.nodeId);
                                setHighlightFxId((prev) => (prev === fx.nodeId ? null : fx.nodeId));
                                setSettingsOpen(false);
                              }}
                              className="inline-flex items-center gap-1"
                            >
                              <Sparkles className="h-2.5 w-2.5" />
                              {fx.label}
                            </button>
                            <button
                              type="button"
                              onClick={() => void auditionFxNode(fx.nodeId, fx.preset as ScenePresetName)}
                              className="text-purple-300 hover:text-white"
                              title="试听空间预设"
                            >
                              <Play className="h-2.5 w-2.5" />
                            </button>
                          </span>
                        ))}
                      </div>
                    </div>
                  )}

                  {/* Compact Options */}
                  <div className="space-y-2 border-t border-[#232836] pt-2.5 text-[11px]">
                    <div className="flex items-center justify-between gap-2">
                      <span className="text-zinc-400">配音编排模式</span>
                      <select
                        className="h-6 rounded border border-[#2a2f3b] bg-[#101319] px-1.5 text-[10px] text-zinc-200 outline-none"
                        value={aiGenMode}
                        onChange={(e) =>
                          setAiGenMode(e.target.value as "per_line" | "seed_audio_omni" | "hybrid")
                        }
                      >
                        <option value="per_line">逐句精细配音</option>
                        <option value="seed_audio_omni">多角色整场连演</option>
                        <option value="hybrid">混合 (按场次)</option>
                      </select>
                    </div>
                    <div className="flex flex-wrap items-center gap-2">
                      <button
                        type="button"
                        onClick={() => setBlindMode((v) => !v)}
                        className={`inline-flex items-center gap-1 rounded border px-2 py-1 text-[10px] transition ${
                          blindMode
                            ? "border-emerald-400/70 bg-emerald-500/15 text-emerald-300"
                            : "border-[#2a2f3b] bg-[#101319] text-zinc-300"
                        }`}
                      >
                        <SlidersHorizontal className="h-3 w-3" />
                        盲听模式：{blindMode ? "开" : "关"}
                      </button>
                      {!isOverviewMode && viewMode === "canvas" && (
                        <button
                          type="button"
                          onClick={() => {
                            resetL2Layout();
                            setSettingsOpen(false);
                          }}
                          className="inline-flex items-center gap-1 rounded border border-[#2a2f3b] bg-[#101319] px-2 py-1 text-[10px] text-zinc-300 hover:text-white"
                        >
                          <LayoutGrid className="h-3 w-3" />
                          整理布局
                        </button>
                      )}
                      {detailFlow.stickyCount > 0 && (
                        <button
                          type="button"
                          onClick={() => setShowStickyNodes((v) => !v)}
                          className={`inline-flex items-center gap-1 rounded border px-2 py-1 text-[10px] transition ${
                            showStickyNodes
                              ? "border-yellow-400/60 bg-yellow-500/20 text-yellow-200"
                              : "border-[#2a2f3b] bg-[#101319] text-zinc-400"
                          }`}
                        >
                          <StickyNote className="h-3 w-3" />
                          便签 ({detailFlow.stickyCount})
                        </button>
                      )}
                      {Boolean(
                        currentProject?.broadcast_packaging?.intro_jingle_asset_id ||
                          currentProject?.broadcast_packaging?.bed_music_asset_id ||
                          currentProject?.broadcast_packaging?.stinger_asset_id ||
                          currentProject?.broadcast_packaging?.outro_jingle_asset_id,
                      ) && (
                        <label className="inline-flex items-center gap-1 text-[10px] text-amber-200">
                          <input
                            type="checkbox"
                            checked={applyPackaging}
                            onChange={(e) => setApplyPackaging(e.target.checked)}
                          />
                          自动铺包装
                        </label>
                      )}
                    </div>
                  </div>
                </div>
              )}
            </div>
          </div>

          {/* Right: Generate Missing Audio + ONE Unified AI 副导演 Button */}
          <div className="flex shrink-0 items-center gap-1.5">
            <button
              type="button"
              disabled={busy || !episodeId}
              onClick={() => void handleMaterialize()}
              className="inline-flex h-7 items-center gap-1 rounded-md border border-sky-500/45 bg-sky-500/10 px-2.5 text-[11px] font-medium text-sky-200 transition hover:bg-sky-500/20 disabled:opacity-50"
            >
              <Sparkles className="h-3.5 w-3.5" />
              <span>生成缺失音频</span>
            </button>
            <button
              type="button"
              onClick={() => setAgentOpen(!agentOpen)}
              className={`inline-flex h-7 items-center gap-1 rounded-md border px-2.5 text-[11px] font-medium transition ${
                agentOpen
                  ? "border-teal-400/70 bg-teal-500/20 text-teal-200"
                  : "border-teal-500/40 bg-teal-500/10 text-teal-300 hover:bg-teal-500/20"
              }`}
              title="打开右侧 AI 副导演对话抽屉（框选节点局部精修、一键铺开画布）"
            >
              <MessageSquare className="h-3.5 w-3.5" />
              <span>AI 副导演</span>
            </button>
          </div>

          {/* Recipes Popover */}
          {recipesOpen && (
            <div className="absolute left-1/2 top-10 z-40 w-80 -translate-x-1/2 space-y-2 rounded-xl border border-[#2a2f3b] bg-[#181b21] p-3 shadow-2xl">
              <div className="flex items-center justify-between text-xs font-semibold text-white">
                <span>声音配方（子图模板）</span>
                <button type="button" onClick={() => setRecipesOpen(false)} className="text-zinc-400 hover:text-white">
                  <X className="h-3.5 w-3.5" />
                </button>
              </div>
              <div className="max-h-56 space-y-1.5 overflow-y-auto">
                {[...BUILTIN_SOUND_RECIPES, ...customRecipes].map((r) => (
                  <button
                    key={r.id}
                    type="button"
                    onClick={() => insertRecipe(r)}
                    className="w-full rounded-lg border border-[#2a2f3b] bg-[#111317] p-2 text-left transition hover:border-amber-400"
                  >
                    <div className="text-xs font-medium text-amber-200">{r.name}</div>
                    <div className="text-[10px] text-zinc-400">{r.description}</div>
                  </button>
                ))}
              </div>
              <div className="flex gap-1.5 border-t border-[#252934] pt-2">
                <input
                  className="studio-input flex-1 py-1 text-[11px]"
                  placeholder="框选节点保存为新配方名..."
                  value={newRecipeName}
                  onChange={(e) => setNewRecipeName(e.target.value)}
                />
                <button type="button" onClick={handleSaveSelectionRecipe} className="studio-btn-secondary py-1 text-[10px]">
                  保存
                </button>
              </div>
            </div>
          )}
        </div>

      {/* Materialize progress bar / Toast notice / error */}
      {materializeJob && materializeJob.status !== "succeeded" && (
        <div className="shrink-0 border-b border-sky-500/35 bg-sky-950/30 px-3 py-1.5 text-[11px]">
          <div className="flex items-center justify-between text-sky-200">
            <span>{materializeJob.message}</span>
            <span className="font-mono">{materializeJob.progress_pct}%</span>
          </div>
          <div className="mt-1 h-1 overflow-hidden rounded-full bg-[#252934]">
            <div className="h-full bg-sky-400 transition-all" style={{ width: `${materializeJob.progress_pct}%` }} />
          </div>
        </div>
      )}
      {(notice || error) && (
        <div
          className={`flex shrink-0 items-center justify-between border-b px-3 py-1 text-[11px] ${
            error
              ? "border-rose-500/40 bg-rose-950/40 text-rose-200"
              : "border-emerald-500/35 bg-emerald-950/35 text-emerald-300"
          }`}
        >
          <span>{error ?? notice}</span>
          <button
            type="button"
            onClick={() => {
              setError(null);
              setNotice(null);
            }}
            className="text-current opacity-70 hover:opacity-100"
          >
            <X className="h-3 w-3" />
          </button>
        </div>
      )}

      {/* 4) Main Stage + Collapsible Right Node Inspector */}
      <div className="flex min-h-0 flex-1 overflow-hidden">
        <CanvasCtx.Provider value={actions}>
          {viewMode === "table" ? (
            <StoryboardTableView
              nodes={nodes}
              edges={edges}
              nodeStatuses={nodeStatuses}
              nodeMeta={nodeMeta}
              charRegistry={charRegistry}
              actions={actions}
              activeCharacterFilter={activeCharacterFilter}
              inspectorNodeId={inspectorNodeId}
              onClearCharacterFilter={() => setActiveCharacterFilter(null)}
              onToggleCharacterFilter={toggleCharacterFilter}
              onSelectNode={(id) => selectNodeForInspector(id)}
              onOpenSceneInCanvas={(groupId) => enterScene(groupId)}
              onJumpToCanvasNode={(groupId, nodeId) => {
                setViewMode("canvas");
                setActiveSceneGroupId(groupId);
                setInspectorNodeId(nodeId);
                setHighlightedNodeId(nodeId);
                skipNextAutoViewportRef.current = true;
                pendingFocusNodeRef.current = nodeId;
                window.setTimeout(() => setHighlightedNodeId(null), 4000);
              }}
            />
          ) : (
            <div
              className="relative min-w-0 flex-1 bg-[#0a0f18]"
              onDragOver={(e) => {
                if (Array.from(e.dataTransfer.types).includes("Files")) {
                  e.preventDefault();
                }
              }}
              onDrop={(e) => {
                const file = e.dataTransfer.files?.[0];
                if (!file || !/\.(wav|mp3|flac|m4a|ogg|aac)$/i.test(file.name) || !projectId) return;
                e.preventDefault();
                void (async () => {
                  try {
                    const fd = new FormData();
                    fd.append("file", file);
                    fd.append("name", file.name.replace(/\.[^.]+$/, "") || "本地音频");
                    fd.append("kind", "sfx");
                    fd.append("project_id", projectId);
                    const asset = await api.uploadMediaFile(fd);
                    const pos = rf.screenToFlowPosition({ x: e.clientX, y: e.clientY });
                    const targetTake = inspectorNodeId
                      ? nodes.find((n) => n.id === inspectorNodeId && n.type === "take_compare_node")
                      : undefined;
                    if (targetTake) {
                      const prevData = (targetTake.data ?? {}) as Record<string, unknown>;
                      const prevTakes = Array.isArray(prevData.takes)
                        ? (prevData.takes as Array<Record<string, unknown>>)
                        : [];
                      const newTake = {
                        take_id: `take-up-${Date.now().toString(36)}`,
                        plugin_id: "human-upload",
                        media_asset_id: asset.media_asset_id,
                        duration_ms: asset.duration_ms,
                        emotion_tag: String(prevData.emotion_tag ?? "neutral"),
                        speed_factor: 1.0,
                        params: { source: "local_upload", filename: file.name },
                        created_at: new Date().toISOString(),
                      };
                      pushHistory();
                      setNodes((nds) =>
                        nds.map((n) =>
                          n.id === targetTake.id
                            ? {
                                ...n,
                                data: {
                                  ...prevData,
                                  takes: [...prevTakes, newTake],
                                  active_take_id: newTake.take_id,
                                  media_asset_id: asset.media_asset_id,
                                  duration_ms: asset.duration_ms,
                                },
                              }
                            : n,
                        ),
                      );
                      setNodeStatuses((prev) => ({ ...prev, [targetTake.id]: "ready" }));
                      flash(`已上传本地音频并追加为新 Take（原 Take 已保留）：${asset.name}`);
                    } else {
                      const newId = `sfx-up-${Date.now().toString(36)}`;
                      pushHistory();
                      setNodes((nds) => [
                        ...nds,
                        {
                          id: newId,
                          type: "music_sfx_node",
                          position: pos,
                          data: {
                            label: asset.name,
                            title: asset.name,
                            track_type: "sfx_anchored",
                            media_asset_id: asset.media_asset_id,
                            media_name: asset.name,
                            duration_ms: asset.duration_ms,
                            gain_db: -3.0,
                            generated_by: "human",
                            parent_id: activeSceneGroupId ?? null,
                          },
                        },
                      ]);
                      setNodeStatuses((prev) => ({ ...prev, [newId]: "ready" }));
                      flash(`已拖入本地音频素材节点：${asset.name}`);
                    }
                  } catch (err) {
                    setError(err instanceof Error ? err.message : "拖拽上传音频失败");
                  }
                })();
              }}
            >
              <ReactFlow
                nodes={
                  aiHighlightIds.size > 0
                    ? rfNodes.map((n) =>
                        aiHighlightIds.has(n.id)
                          ? {
                              ...n,
                              style: {
                                ...(n.style ?? {}),
                                boxShadow: "0 0 0 2px #2dd4bf, 0 0 18px rgba(45,212,191,0.45)",
                                borderRadius: "10px",
                              },
                            }
                          : n,
                      )
                    : rfNodes
                }
                edges={displayEdges}
                nodeTypes={CANVAS_NODE_TYPES}
                onNodesChange={onProjectedNodesChange}
                onEdgesChange={onProjectedEdgesChange}
                onNodeDragStart={(_, node) => {
                  if (!isOverviewMode) draggingIdsRef.current.add(node.id);
                }}
                onNodeDragStop={(_, node) => {
                  if (isOverviewMode) return;
                  draggingIdsRef.current.delete(node.id);
                  setL2ManualPositions((prev) => ({
                    ...prev,
                    [node.id]: { x: node.position.x, y: node.position.y },
                  }));
                }}
                onConnect={onConnect}
                onConnectStart={onConnectStart}
                onConnectEnd={onConnectEnd}
                isValidConnection={isValidConnection}
                onNodeClick={(_, node) => {
                  if (isOverviewMode) {
                    setSelectedSceneCardId(node.id);
                    return;
                  }
                  selectNodeForInspector(node.id);
                }}
                onNodeDoubleClick={(_, node) => {
                  if (isOverviewMode) {
                    enterScene(node.id);
                  }
                }}
                onPaneClick={() => {
                  setDropMenu(null);
                  setAddMenuOpen(false);
                  setRecipesOpen(false);
                  setSettingsOpen(false);
                  setHighlightFxId(null);
                  if (isOverviewMode) setSelectedSceneCardId(null);
                }}
                onMoveEnd={(_, vp) => setZoomPct(Math.round(vp.zoom * 100))}
                minZoom={0.25}
                maxZoom={1.75}
                deleteKeyCode={isOverviewMode ? [] : ["Delete", "Backspace"]}
              >
                <Background color="#1d283a" gap={22} size={1.2} />
                <Controls showInteractive={false} />
                <MiniMap
                  pannable
                  zoomable
                  nodeColor={(n) => {
                    if (n.type === "scene_director_card") return "#22d3ee";
                    if (n.type === "take_compare_node") return "#34d399";
                    if (n.type === "audio_fx_node") return "#c084fc";
                    if (n.type === "music_sfx_node") return "#f59e0b";
                    if (n.type === "review_sticky_node") return "#fbbf24";
                    return "#71717a";
                  }}
                  style={{ backgroundColor: "#0e1420", border: "1px solid #1e293b" }}
                  maskColor="rgba(10, 15, 24, 0.72)"
                />
              </ReactFlow>

              {/* Bottom-left studio canvas HUD pill */}
              <div className="pointer-events-none absolute bottom-3 left-14 z-10 flex items-center gap-2 rounded-lg border border-[#1e293b] bg-[#0e1420]/90 px-2.5 py-1 font-mono text-[10px] text-slate-400 shadow-lg backdrop-blur">
                <span>平移: 拖拽画布</span>
                <span className="text-slate-700">|</span>
                <span>缩放: {zoomPct}%</span>
                <span className="text-slate-700">|</span>
                <span className="text-cyan-300/90">{sceneSummaries.length} 个场次</span>
              </div>

              {/* Empty-canvas friendly guidance overlay */}
              {nodes.length === 0 && (
                <div className="pointer-events-none absolute inset-0 z-20 flex items-center justify-center p-6">
                  <div className="pointer-events-auto flex max-w-sm flex-col items-center gap-3 rounded-2xl border border-[#283042] bg-[#141822]/95 px-6 py-6 text-center shadow-2xl backdrop-blur">
                    <span className="flex h-10 w-10 items-center justify-center rounded-xl bg-teal-500/15 text-teal-300 ring-1 ring-teal-500/35">
                      <Bot className="h-5 w-5" />
                    </span>
                    <div className="space-y-1">
                      <div className="text-sm font-semibold text-white">当前画布暂无场次卡片</div>
                      <p className="text-[11px] text-zinc-400">
                        打开 AI 副导演即可根据剧本一键铺开全场次卡片，或先切回文字视图补充内容。
                      </p>
                    </div>
                    <div className="flex flex-wrap items-center justify-center gap-2 pt-1">
                      <button
                        type="button"
                        onClick={() => setAgentOpen(true)}
                        className="inline-flex h-8 items-center gap-1.5 rounded-lg bg-teal-400 px-3.5 text-xs font-semibold text-slate-950 transition hover:bg-teal-300"
                      >
                        <Sparkles className="h-3.5 w-3.5" />
                        <span>打开 AI 副导演一键铺开</span>
                      </button>
                      <button
                        type="button"
                        onClick={() => addCustomNode("scene_group_node")}
                        className="inline-flex h-8 items-center gap-1 rounded-lg border border-[#2d3548] bg-[#1a1f2b] px-3 text-xs text-zinc-200 hover:border-sky-400"
                      >
                        <Plus className="h-3.5 w-3.5" />
                        <span>手动添加场次框</span>
                      </button>
                    </div>
                  </div>
                </div>
              )}

              {/* Drop-on-pane quick-add legal node menu */}
              {dropMenu && (
                <div
                  style={{ position: "fixed", left: dropMenu.screenX, top: dropMenu.screenY }}
                  className="z-50 w-44 rounded-xl border border-[#2a2f3b] bg-[#181b21] p-1.5 shadow-2xl"
                >
                  <div className="mb-1 flex items-center justify-between px-2 text-[10px] font-medium text-zinc-400">
                    <span>创建并连接合法节点</span>
                    <button type="button" onClick={() => setDropMenu(null)}>
                      <X className="h-3 w-3" />
                    </button>
                  </div>
                  {dropMenu.options.map((opt) => (
                    <button
                      key={`${opt.type}-${opt.targetHandle ?? ""}`}
                      type="button"
                      onClick={() => {
                        const newId = addCustomNode(opt.type, { x: dropMenu.flowX, y: dropMenu.flowY });
                        setEdges((eds) =>
                          addEdge(
                            {
                              id: `e-drop-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 5)}`,
                              source: dropMenu.sourceId,
                              sourceHandle: dropMenu.sourceHandle ?? undefined,
                              target: newId,
                              targetHandle: opt.targetHandle,
                              label:
                                opt.type === "audio_fx_node"
                                  ? "FX"
                                  : opt.type === "music_sfx_node"
                                    ? "锚定"
                                    : opt.type === "review_sticky_node"
                                      ? "备注"
                                      : "播序",
                              animated: opt.type === "audio_fx_node" || opt.type === "music_sfx_node",
                            },
                            eds,
                          ),
                        );
                        setDropMenu(null);
                      }}
                      className="w-full rounded-lg px-2 py-1.5 text-left text-xs text-zinc-200 hover:bg-[#242936] hover:text-white"
                    >
                      + {opt.label}
                    </button>
                  ))}
                </div>
              )}
            </div>
          )}

          {inspectorNodeId && !agentOpen && (
            <NodeInspectorPanel
              nodeId={inspectorNodeId}
              nodes={nodes}
              edges={edges}
              actions={actions}
              onSelectNode={(id) => selectNodeForInspector(id)}
              onToggleCharacterFilter={toggleCharacterFilter}
              onClose={() => {
                setInspectorNodeId(null);
                setHighlightFxId(null);
              }}
            />
          )}
        </CanvasCtx.Provider>
      </div>

      {/* 5) 24px Dynamic Studio Status Bar */}
      <footer className="flex h-6 shrink-0 items-center justify-between border-t border-[#1e2128] bg-[#111317] px-3 text-[10px] text-zinc-500">
        <div className="truncate">
          {viewMode === "table"
            ? `分镜表视图 · ${sceneSummaries.length} 场次 · ${summary.takes} 句对白 · 点击任意行打开右侧检查器`
            : isOverviewMode
              ? `L1 总览 · ${sceneSummaries.length} 场次 · 已隐藏 ${totalVoiceEdgeCount} 条角色音色斜线（上方角色条无线管理）`
              : `L2 精调 · ${activeSceneSummary ? `S${activeSceneSummary.index} ${activeSceneSummary.title} · ` : ""}${detailFlow.displayNodes.length} 个可见节点 · 已隐藏 ${detailFlow.hiddenVoiceEdgeCount} 条音色斜线 · Space 串听 · 滚轮缩放切换 LOD`}
        </div>
        <div className="shrink-0 font-mono text-zinc-600">
          {nodes.length} 节点 / {edges.length} 连线（无损保存）
        </div>
      </footer>

      {/* Incremental Diff Confirmation Modal */}
      {diffModal && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/65 p-4">
          <div className="w-full max-w-md space-y-4 rounded-2xl border border-[#2a2f3b] bg-[#181b21] p-5 shadow-2xl">
            <div className="flex items-center justify-between">
              <h2 className="flex items-center gap-2 text-base font-semibold text-white">
                <GitCompare className="h-4 w-4 text-emerald-400" />
                画布 → 时间轴 增量同步确认
              </h2>
              <button type="button" onClick={() => setDiffModal(null)} className="text-zinc-400 hover:text-white">
                <X className="h-4 w-4" />
              </button>
            </div>
            <div className="space-y-1.5 rounded-xl border border-[#252934] bg-[#0e0f12] p-3 text-xs text-zinc-200">
              {diffModal.summary_lines.map((line, i) => (
                <div key={i} className="flex items-center gap-2">
                  <span className="h-1.5 w-1.5 rounded-full bg-emerald-400" />
                  <span>{line}</span>
                </div>
              ))}
            </div>
            <div className="space-y-2">
              <label className="flex cursor-pointer items-center gap-2 text-xs text-zinc-300">
                <input
                  type="checkbox"
                  checked={autoSynthMissing}
                  onChange={(e) => setAutoSynthMissing(e.target.checked)}
                />
                同步时自动补全空白对白素材
              </label>
              <label className="flex cursor-pointer items-center gap-2 text-xs text-zinc-300">
                <input
                  type="checkbox"
                  checked={rippleOnTakeChange}
                  onChange={(e) => setRippleOnTakeChange(e.target.checked)}
                />
                换 Take 时按新素材长度波纹顺延后续对白与锚定 SFX
              </label>
            </div>
            <div className="flex items-center justify-end gap-2">
              <button type="button" onClick={() => void handleConfirmCompile("replace")} className="studio-btn-secondary py-1.5 text-xs text-amber-200">
                全量覆盖
              </button>
              <button type="button" onClick={() => void handleConfirmCompile("incremental")} className="studio-btn-primary py-1.5 text-xs">
                增量同步（保留精剪）
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}

export function InfiniteCanvasWorkspace() {
  return (
    <ReactFlowProvider>
      <InfiniteCanvasInner />
    </ReactFlowProvider>
  );
}
