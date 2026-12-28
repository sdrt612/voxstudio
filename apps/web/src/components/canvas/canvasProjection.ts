import type { Edge, Node } from "@xyflow/react";
import type { LineTake, ReviewAnnotation, ScriptIR } from "@voxstudio/contracts";

import { stripPromptDirective } from "@/lib/audio-engine/clipEditorUtils";

function buildDeterministicWaveBars(seedText: string, barCount = 40): number[] {
  let seed = 2166136261;
  for (let i = 0; i < seedText.length; i++) {
    seed ^= seedText.charCodeAt(i);
    seed = Math.imul(seed, 16777619);
  }
  const bars: number[] = [];
  for (let i = 0; i < barCount; i++) {
    seed = Math.imul(seed ^ (i + 17), 16777619);
    const n = ((seed >>> 0) % 1000) / 1000;
    // Envelope shapes peaks realistically toward speech phrases (quieter ends, rhythmic pauses)
    const edge = Math.sin((Math.PI * (i + 0.5)) / barCount);
    const phrase = 0.55 + 0.45 * Math.abs(Math.sin(i * 0.42 + (seed % 7) * 0.1));
    const amp = Math.max(0.14, Math.min(1.0, (0.2 + 0.8 * n) * edge * phrase * 1.35));
    bars.push(Number(amp.toFixed(2)));
  }
  return bars;
}

export interface CharacterColorToken {
  hex: string;
  bg: string;
  border: string;
  text: string;
}

export const CHARACTER_PALETTE: readonly CharacterColorToken[] = [
  { hex: "#38bdf8", bg: "rgba(56, 189, 248, 0.14)", border: "rgba(56, 189, 248, 0.45)", text: "#7dd3fc" },
  { hex: "#34d399", bg: "rgba(52, 211, 153, 0.14)", border: "rgba(52, 211, 153, 0.45)", text: "#6ee7b7" },
  { hex: "#fbbf24", bg: "rgba(251, 191, 36, 0.14)", border: "rgba(251, 191, 36, 0.45)", text: "#fcd34d" },
  { hex: "#c084fc", bg: "rgba(192, 132, 252, 0.14)", border: "rgba(192, 132, 252, 0.45)", text: "#d8b4fe" },
  { hex: "#fb7185", bg: "rgba(251, 113, 133, 0.14)", border: "rgba(251, 113, 133, 0.45)", text: "#fda4af" },
  { hex: "#22d3ee", bg: "rgba(34, 211, 238, 0.14)", border: "rgba(34, 211, 238, 0.45)", text: "#67e8f9" },
  { hex: "#fb923c", bg: "rgba(251, 146, 60, 0.14)", border: "rgba(251, 146, 60, 0.45)", text: "#fdba74" },
  { hex: "#f472b6", bg: "rgba(244, 114, 182, 0.14)", border: "rgba(244, 114, 182, 0.45)", text: "#f9a8d4" },
] as const;

export const DEFAULT_CHARACTER_COLOR: CharacterColorToken = CHARACTER_PALETTE[0]!;

export type EffectiveNodeStatus = "pending" | "generating" | "ready" | "error";

export function getEffectiveNodeStatus(
  id: string,
  data: Record<string, unknown>,
  nodeStatuses: Record<string, string>,
  kind: "take" | "music" | "other",
): EffectiveNodeStatus {
  const live = nodeStatuses[id];
  if (live === "generating" || live === "ready" || live === "error" || live === "pending") return live;
  const stored = String(data["status"] ?? "");
  if (stored === "generating" || stored === "error") return stored;
  if (kind === "take") {
    const takes = Array.isArray(data["takes"]) ? data["takes"] : [];
    return takes.length > 0 ? "ready" : "pending";
  }
  if (kind === "music") {
    return data["media_asset_id"] ? "ready" : "pending";
  }
  return "ready";
}

export interface CharacterEntry {
  key: string;
  nodeId: string | null;
  characterId: string | null;
  name: string;
  color: CharacterColorToken;
  voiceId: string | null;
  voiceAssetId: string | null;
  preferredTtsPluginId: string;
  lineCount: number;
  readyLineCount: number;
}

export interface CharacterRegistry {
  list: CharacterEntry[];
  byCharacterId: Record<string, CharacterEntry>;
  byName: Record<string, CharacterEntry>;
  byNodeId: Record<string, CharacterEntry>;
}

export function buildCharacterRegistry(
  nodes: readonly Node[],
  edges: readonly Edge[],
  scriptIr?: ScriptIR | null,
): CharacterRegistry {
  const list: CharacterEntry[] = [];
  const byCharacterId: Record<string, CharacterEntry> = {};
  const byName: Record<string, CharacterEntry> = {};
  const byNodeId: Record<string, CharacterEntry> = {};

  const register = (entry: Omit<CharacterEntry, "color" | "lineCount" | "readyLineCount">): CharacterEntry => {
    const existing =
      (entry.characterId && byCharacterId[entry.characterId]) ||
      byName[entry.name] ||
      (entry.nodeId && byNodeId[entry.nodeId]);
    if (existing) {
      if (!existing.nodeId && entry.nodeId) {
        existing.nodeId = entry.nodeId;
        byNodeId[entry.nodeId] = existing;
      }
      if (!existing.characterId && entry.characterId) {
        existing.characterId = entry.characterId;
        byCharacterId[entry.characterId] = existing;
      }
      return existing;
    }
    const color = CHARACTER_PALETTE[list.length % CHARACTER_PALETTE.length]!;
    const created: CharacterEntry = {
      ...entry,
      color,
      lineCount: 0,
      readyLineCount: 0,
    };
    list.push(created);
    byName[created.name] = created;
    if (created.characterId) byCharacterId[created.characterId] = created;
    if (created.nodeId) byNodeId[created.nodeId] = created;
    return created;
  };

  for (const n of nodes) {
    if (n.type !== "character_voice_node") continue;
    const d = (n.data ?? {}) as Record<string, unknown>;
    const name = String(d["name"] ?? "未命名角色").trim() || "未命名角色";
    const characterId = d["character_id"] ? String(d["character_id"]) : null;
    register({
      key: characterId ?? n.id,
      nodeId: n.id,
      characterId,
      name,
      voiceId: d["voice_id"] ? String(d["voice_id"]) : null,
      voiceAssetId: d["voice_asset_id"] ? String(d["voice_asset_id"]) : null,
      preferredTtsPluginId: String(d["preferred_tts_plugin_id"] ?? "mock-tts"),
    });
  }

  // Count lines per character and register fallback characters found on take nodes
  const voicePeerByTake = new Map<string, string>();
  const nodeById = new Map(nodes.map((n) => [n.id, n]));
  for (const e of edges) {
    const src = nodeById.get(e.source);
    const dst = nodeById.get(e.target);
    if (src?.type === "character_voice_node" && dst?.type === "take_compare_node") {
      voicePeerByTake.set(dst.id, src.id);
    } else if (dst?.type === "character_voice_node" && src?.type === "take_compare_node") {
      voicePeerByTake.set(src.id, dst.id);
    }
  }

  // Build authoritative character line counts from ScriptIR when available (accurate for omni scenes!)
  const scriptCharCounts = new Map<string, number>();
  const scriptCharReadyCounts = new Map<string, number>();
  const scriptCharNameById = new Map<string, string>();
  if (scriptIr) {
    for (const ch of scriptIr.characters) {
      scriptCharNameById.set(ch.character_id, ch.name);
      register({
        key: ch.character_id,
        nodeId: null,
        characterId: ch.character_id,
        name: ch.name,
        voiceId: ch.default_params?.["voice_id"] ? String(ch.default_params["voice_id"]) : null,
        voiceAssetId: ch.voice_asset_id ?? null,
        preferredTtsPluginId: ch.preferred_tts_plugin_id ?? "mock-tts",
      });
    }
    for (const sc of scriptIr.scenes) {
      const omniReady =
        sc.production_mode === "seed_audio_omni" &&
        sc.lines.some((ln) => ln.takes.length > 0);
      for (const ln of sc.lines) {
        scriptCharCounts.set(ln.character_id, (scriptCharCounts.get(ln.character_id) ?? 0) + 1);
        if (ln.takes.length > 0 || omniReady) {
          scriptCharReadyCounts.set(ln.character_id, (scriptCharReadyCounts.get(ln.character_id) ?? 0) + 1);
        }
      }
    }
  }

  for (const n of nodes) {
    if (n.type !== "take_compare_node") continue;
    const d = (n.data ?? {}) as Record<string, unknown>;
    const takes = Array.isArray(d["takes"]) ? d["takes"] : [];
    const isOmni = d["generation_mode"] === "omni_scene";
    if (isOmni && Array.isArray(d["character_ids"]) && (d["character_ids"] as unknown[]).length > 0) {
      const ids = (d["character_ids"] as unknown[]).map(String);
      const names = Array.isArray(d["character_names"]) ? (d["character_names"] as unknown[]).map(String) : [];
      ids.forEach((cid, i) => {
        const nm = names[i] || scriptCharNameById.get(cid) || "角色";
        const entry =
          byCharacterId[cid] ??
          byName[nm] ??
          register({
            key: cid,
            nodeId: null,
            characterId: cid,
            name: nm,
            voiceId: null,
            voiceAssetId: null,
            preferredTtsPluginId: String(d["preferred_tts_plugin_id"] ?? "jimeng-seed-audio"),
          });
        if (!scriptIr) {
          entry.lineCount += 1;
          if (takes.length > 0) entry.readyLineCount += 1;
        }
      });
      continue;
    }

    const charId = d["character_id"] ? String(d["character_id"]) : null;
    const voiceNodeId = voicePeerByTake.get(n.id) ?? null;
    const name = String(d["character_name"] ?? "旁白").trim() || "旁白";
    let entry =
      (charId ? byCharacterId[charId] : undefined) ??
      (voiceNodeId ? byNodeId[voiceNodeId] : undefined) ??
      byName[name];
    if (!entry) {
      entry = register({
        key: charId ?? `name:${name}`,
        nodeId: null,
        characterId: charId,
        name,
        voiceId: null,
        voiceAssetId: null,
        preferredTtsPluginId: "mock-tts",
      });
    }
    if (!scriptIr) {
      entry.lineCount += 1;
      if (takes.length > 0) entry.readyLineCount += 1;
    }
  }

  if (scriptIr) {
    for (const entry of list) {
      if (entry.characterId && scriptCharCounts.has(entry.characterId)) {
        entry.lineCount = scriptCharCounts.get(entry.characterId) ?? 0;
        entry.readyLineCount = scriptCharReadyCounts.get(entry.characterId) ?? 0;
      }
    }
  }

  return { list, byCharacterId, byName, byNodeId };
}

export function resolveTakeCharacter(
  takeNode: Node,
  registry: CharacterRegistry,
  edges?: readonly Edge[],
): CharacterEntry {
  const d = (takeNode.data ?? {}) as Record<string, unknown>;
  const charId = d["character_id"] ? String(d["character_id"]) : null;
  if (charId && registry.byCharacterId[charId]) return registry.byCharacterId[charId]!;
  if (edges) {
    for (const e of edges) {
      const peerId = e.target === takeNode.id ? e.source : e.source === takeNode.id ? e.target : null;
      if (peerId && registry.byNodeId[peerId]) return registry.byNodeId[peerId]!;
    }
  }
  const name = String(d["character_name"] ?? "旁白").trim() || "旁白";
  if (registry.byName[name]) return registry.byName[name]!;
  return {
    key: `fallback:${name}`,
    nodeId: null,
    characterId: charId,
    name,
    color: DEFAULT_CHARACTER_COLOR,
    voiceId: null,
    voiceAssetId: null,
    preferredTtsPluginId: "mock-tts",
    lineCount: 0,
    readyLineCount: 0,
  };
}

export interface SceneCharacterChip {
  name: string;
  color: CharacterColorToken;
  count: number;
}

export interface SceneSummary {
  groupId: string;
  index: number;
  title: string;
  summary: string;
  spacePreset: string | null;
  bgmMood: string | null;
  takeNodes: Node[];
  sfxNodes: Node[];
  bgmNodes: Node[];
  roomToneNodes: Node[];
  fxNodes: Node[];
  stickyNodes: Node[];
  dialogueCount: number;
  isOmniScene: boolean;
  totalDurationMs: number;
  qaIssueCount: number;
  openAnnotationCount: number;
  sfxCount: number;
  stickyCount: number;
  readyCount: number;
  totalMat: number;
  pct: number;
  status: EffectiveNodeStatus;
  locked: boolean;
  previewLines: Array<{ speaker: string; text: string }>;
  sfxSummary: string | null;
  waveBars: number[];
  characters: SceneCharacterChip[];
  atmosphereSummary: {
    bgmLabel?: string;
    roomToneLabel?: string;
    fxLabels: string[];
  };
}

export function buildSceneSummaries(
  nodes: readonly Node[],
  edges: readonly Edge[],
  nodeStatuses: Record<string, string>,
  charRegistry: CharacterRegistry,
  scriptIr?: ScriptIR | null,
  annotations?: readonly ReviewAnnotation[] | null,
  nodeMeta?: Record<string, { locked?: boolean }>,
): { scenes: SceneSummary[]; ungroupedCount: number } {
  const groups = nodes
    .filter((n) => n.type === "scene_group_node")
    .slice()
    .sort((a, b) => a.position.x - b.position.x || a.position.y - b.position.y);

  const childrenByGroup = new Map<string, Node[]>();
  let ungroupedCount = 0;

  for (const n of nodes) {
    if (n.type === "scene_group_node" || n.type === "character_voice_node" || n.type === "script_node") {
      continue;
    }
    if (n.parentId) {
      const list = childrenByGroup.get(n.parentId) ?? [];
      list.push(n);
      childrenByGroup.set(n.parentId, list);
    } else {
      ungroupedCount += 1;
    }
  }

  const scenes: SceneSummary[] = groups.map((grp, idx) => {
    const d = (grp.data ?? {}) as Record<string, unknown>;
    const children = childrenByGroup.get(grp.id) ?? [];
    const takeNodes = children
      .filter((n) => n.type === "take_compare_node")
      .sort((a, b) => a.position.y - b.position.y || a.position.x - b.position.x);
    const musicNodes = children.filter((n) => n.type === "music_sfx_node");
    const sfxNodes = musicNodes.filter((n) => String((n.data ?? {})["track_type"] ?? "sfx_anchored") === "sfx_anchored");
    const bgmNodes = musicNodes.filter((n) => String((n.data ?? {})["track_type"] ?? "") === "bgm");
    const roomToneNodes = musicNodes.filter((n) => String((n.data ?? {})["track_type"] ?? "") === "room_tone");
    const fxNodes = children.filter((n) => n.type === "audio_fx_node");
    const stickyNodes = children.filter((n) => n.type === "review_sticky_node");

    const isOmniScene = takeNodes.some((tn) => (tn.data ?? {})["generation_mode"] === "omni_scene");
    const sceneIdRaw = String(d["scene_id"] ?? grp.id.replace(/^group-/, ""));
    const scriptScene = scriptIr?.scenes.find((sc) => sc.scene_id === sceneIdRaw) ?? null;

    // Exclude unbound placeholder room_tone nodes from omni readiness denominator (ambient audio is embedded!)
    const requiredRoomTones = isOmniScene
      ? roomToneNodes.filter((rt) => Boolean((rt.data ?? {})["media_asset_id"]))
      : roomToneNodes;
    const matNodes = [...takeNodes, ...sfxNodes, ...bgmNodes, ...requiredRoomTones];
    let readyCount = 0;
    let hasError = false;
    let hasGenerating = false;
    for (const mn of matNodes) {
      const st = getEffectiveNodeStatus(
        mn.id,
        (mn.data ?? {}) as Record<string, unknown>,
        nodeStatuses,
        mn.type === "take_compare_node" ? "take" : "music",
      );
      if (st === "ready") readyCount += 1;
      else if (st === "error") hasError = true;
      else if (st === "generating") hasGenerating = true;
    }
    const totalMat = matNodes.length;
    const pct = totalMat > 0 ? Math.round((readyCount / totalMat) * 100) : 100;
    const status: EffectiveNodeStatus = hasError
      ? "error"
      : hasGenerating
        ? "generating"
        : pct === 100
          ? "ready"
          : "pending";

    // Total active audio duration of the scene
    let totalDurationMs = 0;
    for (const tn of takeNodes) {
      const td = (tn.data ?? {}) as Record<string, unknown>;
      const takes = Array.isArray(td["takes"]) ? (td["takes"] as LineTake[]) : [];
      const activeId = td["active_take_id"] ? String(td["active_take_id"]) : undefined;
      const chosen = takes.find((t) => t.take_id === activeId) ?? takes[takes.length - 1];
      if (chosen?.duration_ms) totalDurationMs += Number(chosen.duration_ms);
    }

    // True dialogue count & character distribution (never collapses omni scenes to 1 speaker / 1 line!)
    const sceneLineIds = new Set<string>();
    const charCounts = new Map<string, SceneCharacterChip>();
    if (scriptScene && scriptScene.lines.length > 0) {
      for (const ln of scriptScene.lines) {
        sceneLineIds.add(ln.line_id);
        const entry = charRegistry.byCharacterId[ln.character_id];
        const cname = entry?.name ?? "角色";
        const color = entry?.color ?? DEFAULT_CHARACTER_COLOR;
        const prev = charCounts.get(cname);
        if (prev) prev.count += 1;
        else charCounts.set(cname, { name: cname, color, count: 1 });
      }
    } else {
      for (const tn of takeNodes) {
        const td = (tn.data ?? {}) as Record<string, unknown>;
        if (Array.isArray(td["included_line_ids"])) {
          for (const lid of td["included_line_ids"] as unknown[]) sceneLineIds.add(String(lid));
        } else if (td["line_id"]) {
          sceneLineIds.add(String(td["line_id"]));
        }
        if (Array.isArray(td["character_names"]) && (td["character_names"] as unknown[]).length > 0) {
          for (const rawName of td["character_names"] as unknown[]) {
            const cname = String(rawName);
            const entry = charRegistry.byName[cname];
            const prev = charCounts.get(cname);
            if (prev) prev.count += 1;
            else charCounts.set(cname, { name: cname, color: entry?.color ?? DEFAULT_CHARACTER_COLOR, count: 1 });
          }
        } else {
          const ch = resolveTakeCharacter(tn, charRegistry, edges);
          const prev = charCounts.get(ch.name);
          if (prev) prev.count += 1;
          else charCounts.set(ch.name, { name: ch.name, color: ch.color, count: 1 });
        }
      }
    }
    const characters = [...charCounts.values()].sort((a, b) => b.count - a.count);
    const dialogueCount = scriptScene ? scriptScene.lines.length : Math.max(takeNodes.length, sceneLineIds.size);

    const qaIssueCount = scriptScene
      ? scriptScene.lines.filter((ln) => ln.qa_report && (ln.qa_report.status === "warning" || ln.qa_report.status === "fail")).length
      : 0;
    const openAnnotationCount = annotations
      ? annotations.filter((a) => a.status === "open" && a.linked_line_id && sceneLineIds.has(a.linked_line_id)).length
      : 0;

    const bgmLabel = bgmNodes[0] ? String((bgmNodes[0].data ?? {})["label"] ?? "配乐") : undefined;
    const roomToneLabel = roomToneNodes[0] && (roomToneNodes[0].data ?? {})["media_asset_id"]
      ? String((roomToneNodes[0].data ?? {})["label"] ?? "底噪")
      : undefined;
    const fxLabels = fxNodes.map((fn) => String((fn.data ?? {})["label"] ?? (fn.data ?? {})["preset"] ?? "FX"));

    const locked = Boolean(
      nodeMeta?.[grp.id]?.locked ||
        d["locked"] ||
        (takeNodes.length > 0 && takeNodes.every((tn) => Boolean(nodeMeta?.[tn.id]?.locked))),
    );

    const previewLines: Array<{ speaker: string; text: string }> = [];
    if (scriptScene && scriptScene.lines.length > 0) {
      for (const ln of scriptScene.lines) {
        if (previewLines.length >= 2) break;
        const clean = stripPromptDirective(ln.text).trim();
        if (!clean) continue;
        const entry = charRegistry.byCharacterId[ln.character_id];
        previewLines.push({
          speaker: entry?.name ?? "角色",
          text: clean.slice(0, 68),
        });
      }
    } else {
      for (const tn of takeNodes) {
        if (previewLines.length >= 2) break;
        const td = (tn.data ?? {}) as Record<string, unknown>;
        const clean = stripPromptDirective(String(td["text"] ?? "")).trim();
        if (!clean) continue;
        const ch = resolveTakeCharacter(tn, charRegistry, edges);
        previewLines.push({ speaker: ch.name, text: clean.slice(0, 68) });
      }
    }

    const cueLabels: string[] = [];
    for (const sn of sfxNodes.slice(0, 3)) {
      const sd = (sn.data ?? {}) as Record<string, unknown>;
      const lbl = String(sd["label"] ?? sd["media_name"] ?? sd["query"] ?? "").replace(/^(音效|SFX)[:：]\s*/i, "").trim();
      if (lbl && !cueLabels.includes(lbl)) cueLabels.push(lbl);
    }
    if (cueLabels.length === 0 && roomToneLabel) {
      cueLabels.push(roomToneLabel.replace(/^(底噪|Room\s*Tone)[:：]\s*/i, "").trim());
    }
    const sfxSummary = cueLabels.length > 0 ? cueLabels.join("、") : null;
    const waveBars = buildDeterministicWaveBars(
      `${grp.id}:${d["title"] ?? ""}:${previewLines.map((p) => p.text).join("|")}:${totalDurationMs}`,
      40,
    );

    return {
      groupId: grp.id,
      index: idx + 1,
      title: String(d["title"] ?? `场次 ${idx + 1}`),
      summary: String(d["summary"] ?? `${dialogueCount} 句对白`),
      spacePreset: d["space_preset"] ? String(d["space_preset"]) : null,
      bgmMood: d["bgm_mood"] ? String(d["bgm_mood"]) : null,
      takeNodes,
      sfxNodes,
      bgmNodes,
      roomToneNodes,
      fxNodes,
      stickyNodes,
      dialogueCount,
      isOmniScene,
      totalDurationMs,
      qaIssueCount,
      openAnnotationCount,
      sfxCount: sfxNodes.length,
      stickyCount: stickyNodes.length,
      readyCount,
      totalMat,
      pct,
      status,
      locked,
      previewLines,
      sfxSummary,
      waveBars,
      characters,
      atmosphereSummary: {
        bgmLabel,
        roomToneLabel,
        fxLabels,
      },
    };
  });

  return { scenes, ungroupedCount };
}

export interface OverviewCardData extends Record<string, unknown> {
  summary: SceneSummary;
  dimmed: boolean;
  highlighted: boolean;
}

export function projectOverviewFlow(
  sceneSummaries: readonly SceneSummary[],
  activeCharacterName: string | null,
  selectedSceneId: string | null,
): { displayNodes: Node[]; displayEdges: Edge[] } {
  const displayNodes: Node[] = sceneSummaries.map((summary, idx) => {
    const col = idx % 3;
    const row = Math.floor(idx / 3);
    const hasActiveChar = Boolean(
      activeCharacterName && summary.characters.some((c) => c.name === activeCharacterName),
    );
    const dimmed = Boolean(activeCharacterName && !hasActiveChar);
    const highlighted = Boolean(hasActiveChar || selectedSceneId === summary.groupId);
    const data: OverviewCardData = {
      summary,
      dimmed,
      highlighted,
    };
    return {
      id: summary.groupId,
      type: "scene_director_card",
      position: { x: 60 + col * 410, y: 56 + row * 310 },
      data,
      selected: selectedSceneId === summary.groupId,
      draggable: false,
      selectable: true,
    };
  });

  const displayEdges: Edge[] = [];
  for (let i = 0; i < sceneSummaries.length - 1; i++) {
    const src = sceneSummaries[i]!;
    const dst = sceneSummaries[i + 1]!;
    displayEdges.push({
      id: `e-overview-${src.groupId}-${dst.groupId}`,
      source: src.groupId,
      target: dst.groupId,
      sourceHandle: "next",
      targetHandle: "prev",
      type: "default",
      animated: false,
      style: { stroke: "#38bdf8", strokeWidth: 1.75, strokeOpacity: 0.45 },
    });
  }

  return { displayNodes, displayEdges };
}

export interface AtmosphereFxEntry {
  node: Node;
  nodeId: string;
  label: string;
  preset: string;
  mountedTakeIds: string[];
  bypass: boolean;
}

export interface SceneAtmosphere {
  bgm: Node[];
  roomTone: Node[];
  sceneFx: AtmosphereFxEntry[];
}

export interface NodeViewMeta {
  characterColor: CharacterColorToken;
  characterName: string;
  mountedSceneFx: Array<{ id: string; label: string; preset: string }>;
  anchoredSfxCount: number;
  anchoredStickies: Array<{ id: string; note: string }>;
  dimmed: boolean;
  isInspectorSelected: boolean;
  isFxHighlighted: boolean;
}

export interface SceneDetailProjectionOptions {
  manualPositions: Record<string, { x: number; y: number }>;
  showStickyNodes: boolean;
  activeCharacterName: string | null;
  selectedIds: Set<string>;
  inspectorNodeId: string | null;
  highlightFxId: string | null;
}

export interface SceneDetailProjectionResult {
  displayNodes: Node[];
  displayEdges: Edge[];
  atmosphere: SceneAtmosphere;
  hiddenVoiceEdgeCount: number;
  stickyCount: number;
}

function isVoiceEdge(e: Edge, nodeById: Map<string, Node>): boolean {
  if (e.sourceHandle === "voice" || e.targetHandle === "voice") return true;
  const src = nodeById.get(e.source);
  const dst = nodeById.get(e.target);
  return src?.type === "character_voice_node" || dst?.type === "character_voice_node";
}

function isFxEdge(e: Edge, nodeById: Map<string, Node>): boolean {
  if (e.label === "FX" || e.targetHandle === "fx" || e.sourceHandle === "audio") {
    const dst = nodeById.get(e.target);
    const src = nodeById.get(e.source);
    return dst?.type === "audio_fx_node" || src?.type === "audio_fx_node";
  }
  return nodeById.get(e.target)?.type === "audio_fx_node" || nodeById.get(e.source)?.type === "audio_fx_node";
}

function isStickyEdge(e: Edge, nodeById: Map<string, Node>): boolean {
  if (e.label === "备注") return true;
  return nodeById.get(e.target)?.type === "review_sticky_node" || nodeById.get(e.source)?.type === "review_sticky_node";
}

function isAnchorEdge(e: Edge, nodeById: Map<string, Node>): boolean {
  if (e.label === "锚定" || e.sourceHandle === "anchor" || e.targetHandle === "anchor") {
    const src = nodeById.get(e.source);
    const dst = nodeById.get(e.target);
    return src?.type === "music_sfx_node" || dst?.type === "music_sfx_node";
  }
  return false;
}

export function projectSceneDetailFlow(
  nodes: readonly Node[],
  edges: readonly Edge[],
  sceneGroupId: string | null,
  charRegistry: CharacterRegistry,
  _nodeStatuses: Record<string, string>,
  options: SceneDetailProjectionOptions,
): SceneDetailProjectionResult {
  const nodeById = new Map(nodes.map((n) => [n.id, n]));

  const scopedNodes = nodes.filter((n) => {
    if (n.type === "scene_group_node" || n.type === "character_voice_node") return false;
    if (sceneGroupId === "__ungrouped__") return !n.parentId;
    if (sceneGroupId === null) return true;
    return n.parentId === sceneGroupId;
  });

  const scopedIdSet = new Set(scopedNodes.map((n) => n.id));
  const takeNodes = scopedNodes
    .filter((n) => n.type === "take_compare_node")
    .sort((a, b) => a.position.y - b.position.y || a.position.x - b.position.x || a.id.localeCompare(b.id));
  const takeIdSet = new Set(takeNodes.map((n) => n.id));

  // Count voice edges touching nodes in this scope (for clean status bar feedback)
  let hiddenVoiceEdgeCount = 0;
  for (const e of edges) {
    if (isVoiceEdge(e, nodeById) && (scopedIdSet.has(e.source) || scopedIdSet.has(e.target))) {
      hiddenVoiceEdgeCount += 1;
    }
  }

  // Detect anchored take links for music/sfx nodes
  const anchoredTakesByMusic = new Map<string, Set<string>>();
  for (const e of edges) {
    if (isAnchorEdge(e, nodeById) || (e.sourceHandle === "anchor" && e.targetHandle === "anchor")) {
      if (takeIdSet.has(e.source) && scopedIdSet.has(e.target)) {
        const mn = nodeById.get(e.target);
        if (mn?.type === "music_sfx_node") {
          const set = anchoredTakesByMusic.get(mn.id) ?? new Set<string>();
          set.add(e.source);
          anchoredTakesByMusic.set(mn.id, set);
        }
      } else if (takeIdSet.has(e.target) && scopedIdSet.has(e.source)) {
        const mn = nodeById.get(e.source);
        if (mn?.type === "music_sfx_node") {
          const set = anchoredTakesByMusic.get(mn.id) ?? new Set<string>();
          set.add(e.target);
          anchoredTakesByMusic.set(mn.id, set);
        }
      }
    }
  }

  // Promote scene-level BGM (not anchored to a single take) and Room Tone
  const atmosphereBgm: Node[] = [];
  const atmosphereRoomTone: Node[] = [];
  const promotedIds = new Set<string>();

  for (const n of scopedNodes) {
    if (n.type !== "music_sfx_node") continue;
    const tt = String((n.data ?? {})["track_type"] ?? "sfx_anchored");
    const isSingleAnchored = anchoredTakesByMusic.has(n.id);
    if (tt === "bgm" && !isSingleAnchored) {
      atmosphereBgm.push(n);
      promotedIds.add(n.id);
    } else if (tt === "room_tone") {
      atmosphereRoomTone.push(n);
      promotedIds.add(n.id);
    }
  }

  // Promote scene-wide FX nodes (>=2 connected takes in this scene, and NOT part of an FX->FX chain)
  const fxChainParticipants = new Set<string>();
  const takesByFx = new Map<string, string[]>();
  for (const e of edges) {
    const src = nodeById.get(e.source);
    const dst = nodeById.get(e.target);
    if (!src || !dst) continue;
    if (src.type === "audio_fx_node" && dst.type === "audio_fx_node") {
      fxChainParticipants.add(src.id);
      fxChainParticipants.add(dst.id);
      continue;
    }
    if (src.type === "take_compare_node" && dst.type === "audio_fx_node" && scopedIdSet.has(src.id) && scopedIdSet.has(dst.id)) {
      const list = takesByFx.get(dst.id) ?? [];
      if (!list.includes(src.id)) list.push(src.id);
      takesByFx.set(dst.id, list);
    } else if (dst.type === "take_compare_node" && src.type === "audio_fx_node" && scopedIdSet.has(dst.id) && scopedIdSet.has(src.id)) {
      const list = takesByFx.get(src.id) ?? [];
      if (!list.includes(dst.id)) list.push(dst.id);
      takesByFx.set(src.id, list);
    }
  }

  const atmosphereSceneFx: AtmosphereFxEntry[] = [];
  const mountedSceneFxByTake = new Map<string, Array<{ id: string; label: string; preset: string }>>();
  for (const n of scopedNodes) {
    if (n.type !== "audio_fx_node") continue;
    const mountedTakeIds = takesByFx.get(n.id) ?? [];
    if (mountedTakeIds.length >= 2 && !fxChainParticipants.has(n.id)) {
      const d = (n.data ?? {}) as Record<string, unknown>;
      const preset = String(d["preset"] ?? "hall");
      const label = String(d["label"] ?? preset);
      atmosphereSceneFx.push({
        node: n,
        nodeId: n.id,
        label,
        preset,
        mountedTakeIds,
        bypass: Boolean(d["bypass"]),
      });
      promotedIds.add(n.id);
      for (const tid of mountedTakeIds) {
        const list = mountedSceneFxByTake.get(tid) ?? [];
        list.push({ id: n.id, label, preset });
        mountedSceneFxByTake.set(tid, list);
      }
    }
  }

  // Group anchored sticky notes and hide them when !showStickyNodes
  const anchoredStickiesByTake = new Map<string, Node[]>();
  const hiddenStickyIds = new Set<string>();
  const anchoredStickyIds = new Set<string>();
  const stickyNodesInScope = scopedNodes.filter((n) => n.type === "review_sticky_node");

  for (const e of edges) {
    const src = nodeById.get(e.source);
    const dst = nodeById.get(e.target);
    if (!src || !dst) continue;
    if (src.type === "take_compare_node" && dst.type === "review_sticky_node" && scopedIdSet.has(src.id) && scopedIdSet.has(dst.id)) {
      const list = anchoredStickiesByTake.get(src.id) ?? [];
      if (!list.some((x) => x.id === dst.id)) list.push(dst);
      anchoredStickiesByTake.set(src.id, list);
      anchoredStickyIds.add(dst.id);
    } else if (dst.type === "take_compare_node" && src.type === "review_sticky_node" && scopedIdSet.has(dst.id) && scopedIdSet.has(src.id)) {
      const list = anchoredStickiesByTake.get(dst.id) ?? [];
      if (!list.some((x) => x.id === src.id)) list.push(src);
      anchoredStickiesByTake.set(dst.id, list);
      anchoredStickyIds.add(src.id);
    }
  }
  if (!options.showStickyNodes) {
    for (const sid of anchoredStickyIds) hiddenStickyIds.add(sid);
  }

  const onCanvasNodes = scopedNodes.filter((n) => !promotedIds.has(n.id) && !hiddenStickyIds.has(n.id));
  const onCanvasIdSet = new Set(onCanvasNodes.map((n) => n.id));

  // Build adjacency for SFX / local FX / sticky nodes attached to takes
  const sfxByTake = new Map<string, Node[]>();
  const localFxByTake = new Map<string, Node[]>();
  const fxNextByFx = new Map<string, Node[]>();
  for (const e of edges) {
    if (!onCanvasIdSet.has(e.source) || !onCanvasIdSet.has(e.target)) continue;
    const src = nodeById.get(e.source)!;
    const dst = nodeById.get(e.target)!;
    if (src.type === "take_compare_node" && dst.type === "music_sfx_node") {
      const list = sfxByTake.get(src.id) ?? [];
      if (!list.some((x) => x.id === dst.id)) list.push(dst);
      sfxByTake.set(src.id, list);
    } else if (dst.type === "take_compare_node" && src.type === "music_sfx_node") {
      const list = sfxByTake.get(dst.id) ?? [];
      if (!list.some((x) => x.id === src.id)) list.push(src);
      sfxByTake.set(dst.id, list);
    } else if (src.type === "take_compare_node" && dst.type === "audio_fx_node") {
      const list = localFxByTake.get(src.id) ?? [];
      if (!list.some((x) => x.id === dst.id)) list.push(dst);
      localFxByTake.set(src.id, list);
    } else if (dst.type === "take_compare_node" && src.type === "audio_fx_node") {
      const list = localFxByTake.get(dst.id) ?? [];
      if (!list.some((x) => x.id === src.id)) list.push(src);
      localFxByTake.set(dst.id, list);
    } else if (src.type === "audio_fx_node" && dst.type === "audio_fx_node") {
      const list = fxNextByFx.get(src.id) ?? [];
      if (!list.some((x) => x.id === dst.id)) list.push(dst);
      fxNextByFx.set(src.id, list);
    }
  }

  // Compute clean zero-overlap compact coordinates
  const computedPos = new Map<string, { x: number; y: number }>();
  const placedIds = new Set<string>();
  const useCompactAutoLayout = sceneGroupId !== null;

  if (useCompactAutoLayout) {
    let curY = 28;
    for (const tn of takeNodes) {
      if (!onCanvasIdSet.has(tn.id)) continue;
      computedPos.set(tn.id, { x: 40, y: curY });
      placedIds.add(tn.id);

      const sfxList = (sfxByTake.get(tn.id) ?? []).filter((n) => !placedIds.has(n.id));
      sfxList.forEach((sn, idx) => {
        computedPos.set(sn.id, { x: 376, y: curY + idx * 60 });
        placedIds.add(sn.id);
      });

      const fxList = (localFxByTake.get(tn.id) ?? []).filter((n) => !placedIds.has(n.id));
      const fxBaseX = sfxList.length === 0 ? 376 : 648;
      let maxFxRight = sfxList.length > 0 ? 376 + 228 : 40 + 268;
      fxList.forEach((fn, idx) => {
        const y = curY + idx * 60;
        computedPos.set(fn.id, { x: fxBaseX, y });
        placedIds.add(fn.id);
        maxFxRight = Math.max(maxFxRight, fxBaseX + 212);

        // Traverse downstream FX->FX hops horizontally
        let hop = 1;
        let queue = (fxNextByFx.get(fn.id) ?? []).filter((nx) => !placedIds.has(nx.id));
        const visited = new Set<string>([fn.id]);
        while (queue.length > 0) {
          const nextQueue: Node[] = [];
          for (const hopNode of queue) {
            if (visited.has(hopNode.id) || placedIds.has(hopNode.id)) continue;
            visited.add(hopNode.id);
            const hx = fxBaseX + hop * 244;
            computedPos.set(hopNode.id, { x: hx, y });
            placedIds.add(hopNode.id);
            maxFxRight = Math.max(maxFxRight, hx + 212);
            for (const nxt of fxNextByFx.get(hopNode.id) ?? []) {
              if (!visited.has(nxt.id) && !placedIds.has(nxt.id)) nextQueue.push(nxt);
            }
          }
          queue = nextQueue;
          hop += 1;
        }
      });

      const visibleStickies = options.showStickyNodes
        ? (anchoredStickiesByTake.get(tn.id) ?? []).filter((n) => !placedIds.has(n.id))
        : [];
      const stickyX = maxFxRight + 40;
      visibleStickies.forEach((stNode, idx) => {
        computedPos.set(stNode.id, { x: stickyX, y: curY + idx * 54 });
        placedIds.add(stNode.id);
      });

      const rowUnits = Math.max(1, sfxList.length, fxList.length, visibleStickies.length);
      curY += rowUnits * 68 + 14;
    }

    // Stack any remaining unanchored on-canvas nodes neatly below
    let extraIdx = 0;
    for (const n of onCanvasNodes) {
      if (placedIds.has(n.id)) continue;
      const col = extraIdx % 3;
      const row = Math.floor(extraIdx / 3);
      computedPos.set(n.id, { x: 40 + col * 280, y: curY + 24 + row * 78 });
      placedIds.add(n.id);
      extraIdx += 1;
    }
  }

  // Highlight set when clicking a promoted Atmosphere FX chip
  const highlightedFxTakes = new Set<string>();
  if (options.highlightFxId) {
    const entry = atmosphereSceneFx.find((item) => item.nodeId === options.highlightFxId);
    if (entry) {
      for (const tid of entry.mountedTakeIds) highlightedFxTakes.add(tid);
    }
  }

  // Build projected displayNodes WITHOUT mutating canonical nodes
  const displayNodes: Node[] = onCanvasNodes.map((n) => {
    const basePos = computedPos.get(n.id) ?? { x: n.position.x, y: n.position.y };
    const pos = options.manualPositions[n.id] ?? basePos;
    const isTake = n.type === "take_compare_node";
    const ch = isTake ? resolveTakeCharacter(n, charRegistry, edges) : null;
    const dimmed = Boolean(
      options.activeCharacterName &&
        isTake &&
        ch &&
        ch.name !== options.activeCharacterName,
    );
    const viewMeta: NodeViewMeta = {
      characterColor: ch?.color ?? DEFAULT_CHARACTER_COLOR,
      characterName: ch?.name ?? "",
      mountedSceneFx: isTake ? mountedSceneFxByTake.get(n.id) ?? [] : [],
      anchoredSfxCount: isTake ? (sfxByTake.get(n.id) ?? []).length : 0,
      anchoredStickies: isTake
        ? (anchoredStickiesByTake.get(n.id) ?? []).map((sn) => ({
            id: sn.id,
            note: String((sn.data ?? {})["note"] ?? ""),
          }))
        : [],
      dimmed,
      isInspectorSelected: options.inspectorNodeId === n.id,
      isFxHighlighted: highlightedFxTakes.has(n.id),
    };
    return {
      ...n,
      position: { x: pos.x, y: pos.y },
      parentId: undefined,
      hidden: false,
      selected: options.selectedIds.has(n.id) || options.inspectorNodeId === n.id,
      data: {
        ...(n.data ?? {}),
        _view: viewMeta,
      },
      zIndex: options.inspectorNodeId === n.id ? 20 : 1,
    };
  });

  // Build clean orthogonal smoothstep edges (NO voice spaghetti, NO promoted edges)
  const displayEdges: Edge[] = [];
  for (const e of edges) {
    if (!onCanvasIdSet.has(e.source) || !onCanvasIdSet.has(e.target)) continue;
    if (isVoiceEdge(e, nodeById)) continue;

    if (isFxEdge(e, nodeById)) {
      displayEdges.push({
        ...e,
        type: "smoothstep",
        label: "FX",
        animated: true,
        hidden: false,
        style: { stroke: "#c084fc", strokeWidth: 1.75 },
        labelStyle: { fill: "#d8b4fe", fontSize: 10, fontWeight: 600 },
        labelBgStyle: { fill: "#14161b", fillOpacity: 0.92 },
        labelBgPadding: [4, 2],
        labelBgBorderRadius: 4,
      });
    } else if (isStickyEdge(e, nodeById)) {
      displayEdges.push({
        ...e,
        type: "smoothstep",
        label: undefined,
        animated: false,
        hidden: false,
        style: { stroke: "#eab308", strokeWidth: 1.25, strokeDasharray: "3 3" },
      });
    } else if (isAnchorEdge(e, nodeById)) {
      displayEdges.push({
        ...e,
        type: "smoothstep",
        label: undefined,
        animated: false,
        hidden: false,
        style: { stroke: "#22d3ee", strokeWidth: 1.5, strokeDasharray: "5 4" },
      });
    } else {
      // Sequential dialogue / script flow
      displayEdges.push({
        ...e,
        type: "smoothstep",
        label: undefined,
        animated: false,
        hidden: false,
        style: { stroke: "#3b4254", strokeWidth: 1.5 },
      });
    }
  }

  return {
    displayNodes,
    displayEdges,
    atmosphere: {
      bgm: atmosphereBgm,
      roomTone: atmosphereRoomTone,
      sceneFx: atmosphereSceneFx,
    },
    hiddenVoiceEdgeCount,
    stickyCount: stickyNodesInScope.length,
  };
}

export interface StoryboardRow {
  seqIndex: number;
  nodeId: string;
  lineId: string | null;
  characterName: string;
  characterColor: CharacterColorToken;
  text: string;
  emotionTag: string;
  trackTarget: string;
  pan: number;
  gainDb: number;
  takes: LineTake[];
  activeTakeId: string | null;
  fxItems: Array<{ id: string; label: string; preset: string }>;
  sfxItems: Array<{ id: string; label: string; ready: boolean; assetId: string | null }>;
  stickyItems: Array<{ id: string; note: string }>;
  status: EffectiveNodeStatus;
  locked: boolean;
}

export interface StoryboardSceneGroup {
  groupId: string;
  index: number;
  title: string;
  readyCount: number;
  totalCount: number;
  rows: StoryboardRow[];
}

export function buildStoryboardRows(
  nodes: readonly Node[],
  edges: readonly Edge[],
  nodeStatuses: Record<string, string>,
  charRegistry: CharacterRegistry,
  lockedMap?: Record<string, { locked: boolean }>,
): StoryboardSceneGroup[] {
  const nodeById = new Map(nodes.map((n) => [n.id, n]));
  const fxByTake = new Map<string, Array<{ id: string; label: string; preset: string }>>();
  const sfxByTake = new Map<string, Array<{ id: string; label: string; ready: boolean; assetId: string | null }>>();
  const stickyByTake = new Map<string, Array<{ id: string; note: string }>>();

  const addUnique = <T extends { id: string }>(map: Map<string, T[]>, key: string, item: T) => {
    const list = map.get(key) ?? [];
    if (!list.some((x) => x.id === item.id)) list.push(item);
    map.set(key, list);
  };

  for (const e of edges) {
    const src = nodeById.get(e.source);
    const dst = nodeById.get(e.target);
    if (!src || !dst) continue;
    const takeNode = src.type === "take_compare_node" ? src : dst.type === "take_compare_node" ? dst : null;
    const other = takeNode === src ? dst : src;
    if (!takeNode) continue;
    const od = (other.data ?? {}) as Record<string, unknown>;
    if (other.type === "audio_fx_node") {
      const preset = String(od["preset"] ?? "hall");
      addUnique(fxByTake, takeNode.id, {
        id: other.id,
        label: String(od["label"] ?? preset),
        preset,
      });
    } else if (other.type === "music_sfx_node") {
      const assetId = od["media_asset_id"] ? String(od["media_asset_id"]) : null;
      addUnique(sfxByTake, takeNode.id, {
        id: other.id,
        label: String(od["label"] ?? "音效"),
        ready: Boolean(assetId),
        assetId,
      });
    } else if (other.type === "review_sticky_node") {
      addUnique(stickyByTake, takeNode.id, {
        id: other.id,
        note: String(od["note"] ?? ""),
      });
    }
  }

  const { scenes } = buildSceneSummaries(nodes, edges, nodeStatuses, charRegistry);
  const groupedTakes = new Set<string>();
  let globalSeq = 1;

  const toRow = (tn: Node): StoryboardRow => {
    const d = (tn.data ?? {}) as Record<string, unknown>;
    const ch = resolveTakeCharacter(tn, charRegistry, edges);
    const takes = Array.isArray(d["takes"]) ? (d["takes"] as LineTake[]) : [];
    const activeTakeId = d["active_take_id"]
      ? String(d["active_take_id"])
      : takes[takes.length - 1]?.take_id ?? null;
    const row: StoryboardRow = {
      seqIndex: globalSeq++,
      nodeId: tn.id,
      lineId: d["line_id"] ? String(d["line_id"]) : null,
      characterName: ch.name,
      characterColor: ch.color,
      text: String(d["text"] ?? ""),
      emotionTag: String(d["emotion_tag"] ?? "neutral"),
      trackTarget: String(d["track_target"] ?? "dialogue_main"),
      pan: typeof d["pan"] === "number" ? d["pan"] : 0,
      gainDb: typeof d["gain_db"] === "number" ? d["gain_db"] : 0,
      takes,
      activeTakeId,
      fxItems: fxByTake.get(tn.id) ?? [],
      sfxItems: sfxByTake.get(tn.id) ?? [],
      stickyItems: stickyByTake.get(tn.id) ?? [],
      status: getEffectiveNodeStatus(tn.id, d, nodeStatuses, "take"),
      locked: Boolean(lockedMap?.[tn.id]?.locked),
    };
    return row;
  };

  const result: StoryboardSceneGroup[] = scenes.map((sc) => {
    const rows = sc.takeNodes.map((tn) => {
      groupedTakes.add(tn.id);
      return toRow(tn);
    });
    return {
      groupId: sc.groupId,
      index: sc.index,
      title: sc.title,
      readyCount: rows.filter((r) => r.status === "ready").length,
      totalCount: rows.length,
      rows,
    };
  });

  const ungroupedTakes = nodes
    .filter((n) => n.type === "take_compare_node" && !groupedTakes.has(n.id))
    .sort((a, b) => a.position.y - b.position.y || a.position.x - b.position.x);
  if (ungroupedTakes.length > 0) {
    const rows = ungroupedTakes.map(toRow);
    result.push({
      groupId: "__ungrouped__",
      index: result.length + 1,
      title: "未分组对白",
      readyCount: rows.filter((r) => r.status === "ready").length,
      totalCount: rows.length,
      rows,
    });
  }

  return result;
}
