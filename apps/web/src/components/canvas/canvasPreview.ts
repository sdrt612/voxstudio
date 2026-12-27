import type { Edge, Node } from "@xyflow/react";
import type {
  AudioClip,
  CanvasNodeType,
  EffectChainNode,
  EffectTier,
  LineTake,
  TimelineJSON,
  TrackType,
} from "@voxstudio/contracts";

export interface SoundRecipeNodeTemplate {
  tempKey: string;
  type: CanvasNodeType;
  dx: number;
  dy: number;
  data: Record<string, unknown>;
}

export interface SoundRecipeEdgeTemplate {
  sourceKey: string;
  targetKey: string;
  sourceHandle?: string;
  targetHandle?: string;
  label?: string;
}

export interface SoundRecipe {
  id: string;
  name: string;
  description: string;
  isBuiltin?: boolean;
  nodes: SoundRecipeNodeTemplate[];
  edges: SoundRecipeEdgeTemplate[];
}

export const BUILTIN_SOUND_RECIPES: SoundRecipe[] = [
  {
    id: "recipe-phone-call",
    name: "电话对白套组",
    description: "对白抽卡墙 + 电话带通 IR 效果节点 + 导演备注",
    isBuiltin: true,
    nodes: [
      {
        tempKey: "dlg",
        type: "take_compare_node",
        dx: 0,
        dy: 0,
        data: { character_name: "神秘来电者", text: "喂？你现在方便说话吗？", emotion_tag: "tense", takes: [], track_target: "dialogue_main", status: "pending" },
      },
      {
        tempKey: "fx",
        type: "audio_fx_node",
        dx: 340,
        dy: 10,
        data: { label: "电话通话质感", preset: "phone", tier: "web_ir_preset", plugin_id: "builtin-ir", parameters: { wet_dry_mix: 0.65 }, bypass: false, status: "ready" },
      },
    ],
    edges: [{ sourceKey: "dlg", targetKey: "fx", sourceHandle: "audio", targetHandle: "fx", label: "FX" }],
  },
  {
    id: "recipe-memory-flashback",
    name: "回忆闪回套组",
    description: "回忆独白 + 回声混响 IR + 轻声氛围 BGM",
    isBuiltin: true,
    nodes: [
      {
        tempKey: "dlg",
        type: "take_compare_node",
        dx: 0,
        dy: 0,
        data: { character_name: "主角(回忆)", text: "三年前的那个雨夜，我们曾在这里道别。", emotion_tag: "whisper", takes: [], track_target: "dialogue_main", gain_db: -1.5, status: "pending" },
      },
      {
        tempKey: "fx",
        type: "audio_fx_node",
        dx: 340,
        dy: 0,
        data: { label: "回忆闪回回声", preset: "memory_echo", tier: "web_ir_preset", plugin_id: "builtin-ir", parameters: { wet_dry_mix: 0.55 }, bypass: false, status: "ready" },
      },
      {
        tempKey: "bgm",
        type: "music_sfx_node",
        dx: 340,
        dy: 210,
        data: { label: "回忆钢琴铺底", search_query: "忧伤 回忆 氛围", track_type: "bgm", media_asset_id: null, auto_ducking: true, gain_db: -8, status: "pending" },
      },
    ],
    edges: [{ sourceKey: "dlg", targetKey: "fx", sourceHandle: "audio", targetHandle: "fx", label: "FX" }],
  },
  {
    id: "recipe-dialogue-sfx",
    name: "对白 + 锚定音效套组",
    description: "主对白与锚定动效自动联动推送时间轴",
    isBuiltin: true,
    nodes: [
      {
        tempKey: "dlg",
        type: "take_compare_node",
        dx: 0,
        dy: 0,
        data: { character_name: "林默", text: "是谁在敲门？", emotion_tag: "tense", takes: [], track_target: "dialogue_main", status: "pending" },
      },
      {
        tempKey: "sfx",
        type: "music_sfx_node",
        dx: 340,
        dy: 0,
        data: { label: "敲门音效", search_query: "敲门 knock", track_type: "sfx_anchored", media_asset_id: null, auto_ducking: false, gain_db: -2, start_ms: 0, status: "pending" },
      },
    ],
    edges: [{ sourceKey: "dlg", targetKey: "sfx", sourceHandle: "anchor", targetHandle: "anchor", label: "锚定" }],
  },
];

const RECIPES_STORAGE_KEY = "voxstudio_canvas_recipes_v1";

export function loadCustomRecipes(): SoundRecipe[] {
  if (typeof window === "undefined") return [];
  try {
    const raw = window.localStorage.getItem(RECIPES_STORAGE_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? (parsed as SoundRecipe[]) : [];
  } catch {
    return [];
  }
}

export function saveCustomRecipe(recipe: SoundRecipe): SoundRecipe[] {
  const existing = loadCustomRecipes().filter((r) => r.id !== recipe.id);
  const next = [recipe, ...existing].slice(0, 20);
  if (typeof window !== "undefined") {
    window.localStorage.setItem(RECIPES_STORAGE_KEY, JSON.stringify(next));
  }
  return next;
}

export function recipeFromSelection(name: string, nodes: Node[], edges: Edge[]): SoundRecipe | null {
  const usable = nodes.filter((n) => n.type !== "scene_group_node");
  if (usable.length === 0) return null;
  const minX = Math.min(...usable.map((n) => n.position.x));
  const minY = Math.min(...usable.map((n) => n.position.y));
  const idSet = new Set(usable.map((n) => n.id));
  const keyMap = new Map<string, string>();
  usable.forEach((n, idx) => keyMap.set(n.id, `n${idx}`));

  return {
    id: `recipe-custom-${Date.now().toString(36)}`,
    name: name.trim() || "自定义配方",
    description: `包含 ${usable.length} 个节点的自定义声音配方`,
    nodes: usable.map((n) => ({
      tempKey: keyMap.get(n.id)!,
      type: (n.type ?? "review_sticky_node") as CanvasNodeType,
      dx: Math.round(n.position.x - minX),
      dy: Math.round(n.position.y - minY),
      data: { ...(n.data as Record<string, unknown>) },
    })),
    edges: edges
      .filter((e) => idSet.has(e.source) && idSet.has(e.target))
      .map((e) => ({
        sourceKey: keyMap.get(e.source)!,
        targetKey: keyMap.get(e.target)!,
        sourceHandle: e.sourceHandle ?? undefined,
        targetHandle: e.targetHandle ?? undefined,
        label: typeof e.label === "string" ? e.label : undefined,
      })),
  };
}

function fxChainForNode(nodeId: string, nodeMap: Map<string, Node>, edges: Edge[]): EffectChainNode[] {
  const visited = new Set<string>();
  const queue: string[] = [];
  for (const e of edges) {
    const peerId = e.source === nodeId ? e.target : e.target === nodeId ? e.source : null;
    if (!peerId || visited.has(peerId)) continue;
    const peer = nodeMap.get(peerId);
    if (peer?.type === "audio_fx_node") {
      visited.add(peerId);
      queue.push(peerId);
    }
  }
  const chain: EffectChainNode[] = [];
  while (queue.length > 0) {
    const fxId = queue.shift()!;
    const fx = nodeMap.get(fxId);
    if (!fx) continue;
    const d = (fx.data ?? {}) as Record<string, unknown>;
    chain.push({
      node_id: `fx-${fx.id}`,
      plugin_id: String(d["plugin_id"] ?? "builtin-ir"),
      effect_name: String(d["preset"] ?? d["effect_name"] ?? "hall"),
      tier: (d["tier"] ?? "web_ir_preset") as EffectTier,
      bypass: Boolean(d["bypass"] ?? false),
      parameters: ((d["parameters"] as Record<string, number | string | boolean>) ?? {}),
      raw_state_b64: d["raw_state_b64"] ? String(d["raw_state_b64"]) : null,
    });
    for (const e of edges) {
      if (e.source === fxId && !visited.has(e.target)) {
        const nxt = nodeMap.get(e.target);
        if (nxt?.type === "audio_fx_node") {
          visited.add(e.target);
          queue.push(e.target);
        }
      }
    }
  }
  return chain;
}

/**
 * Compile a scene group or selected set of canvas nodes into an ephemeral TimelineJSON
 * for instant in-canvas serial audition (including IR FX, anchored SFX, BGM & Room Tone).
 */
export function buildPreviewTimelineFromCanvas(
  episodeId: string,
  nodes: Node[],
  edges: Edge[],
  selectedIds: readonly string[],
): TimelineJSON | null {
  const nodeMap = new Map(nodes.map((n) => [n.id, n]));
  const expandedIds = new Set<string>();

  for (const id of selectedIds) {
    const node = nodeMap.get(id);
    if (!node) continue;
    if (node.type === "scene_group_node") {
      for (const cand of nodes) {
        if (cand.parentId === node.id) expandedIds.add(cand.id);
      }
    } else {
      expandedIds.add(id);
    }
  }

  // If nothing specific was selected, preview all ready nodes
  if (expandedIds.size === 0) {
    for (const n of nodes) {
      if (n.type === "take_compare_node" || n.type === "music_sfx_node") {
        expandedIds.add(n.id);
      }
    }
  }

  const takeNodes = nodes
    .filter((n) => expandedIds.has(n.id) && n.type === "take_compare_node")
    .sort((a, b) => a.position.y - b.position.y || a.position.x - b.position.x);

  const mainClips: AudioClip[] = [];
  const overlapClips: AudioClip[] = [];
  const sfxClips: AudioClip[] = [];
  const bgmClips: AudioClip[] = [];
  const rtClips: AudioClip[] = [];
  const clipStartByNode = new Map<string, number>();

  let cursorMs = 0;
  for (const tn of takeNodes) {
    const d = (tn.data ?? {}) as Record<string, unknown>;
    const takes = Array.isArray(d["takes"]) ? (d["takes"] as LineTake[]) : [];
    const activeId = d["active_take_id"] ? String(d["active_take_id"]) : undefined;
    const chosen = takes.find((t) => t.take_id === activeId) ?? takes[takes.length - 1];
    if (!chosen?.media_asset_id) continue;

    const durMs = Math.max(200, chosen.duration_ms || 1000);
    const isOverlap = d["track_target"] === "dialogue_overlap";
    const startMs = isOverlap ? Math.max(0, cursorMs - 300) : cursorMs;
    const clip: AudioClip = {
      clip_id: `prev-${tn.id}`,
      media_asset_id: chosen.media_asset_id,
      linked_line_id: d["line_id"] ? String(d["line_id"]) : null,
      start_ms: startMs,
      duration_ms: durMs,
      source_offset_ms: 0,
      gain_db: typeof d["gain_db"] === "number" ? d["gain_db"] : 0,
      pan: typeof d["pan"] === "number" ? d["pan"] : 0,
      playback_rate: 1.0,
      fade_in_ms: 10,
      fade_out_ms: 10,
      volume_envelope: [],
      effect_chain: fxChainForNode(tn.id, nodeMap, edges),
      source_node_id: tn.id,
    };
    clipStartByNode.set(tn.id, startMs);
    if (isOverlap) {
      overlapClips.push(clip);
    } else {
      mainClips.push(clip);
      cursorMs += durMs + 220;
    }
  }

  const totalSpan = Math.max(1500, cursorMs || 3000);
  const musicNodes = nodes.filter((n) => expandedIds.has(n.id) && n.type === "music_sfx_node");
  for (const mn of musicNodes) {
    const d = (mn.data ?? {}) as Record<string, unknown>;
    const assetId = d["media_asset_id"] ? String(d["media_asset_id"]) : "";
    if (!assetId) continue;
    const tt = (String(d["track_type"] ?? "bgm") as TrackType);
    let startMs = typeof d["start_ms"] === "number" ? d["start_ms"] : 0;
    for (const e of edges) {
      const peer = e.source === mn.id ? e.target : e.target === mn.id ? e.source : null;
      if (peer && clipStartByNode.has(peer)) {
        startMs = clipStartByNode.get(peer)!;
        break;
      }
    }
    const rawDur = typeof d["duration_ms"] === "number" && d["duration_ms"] > 0 ? d["duration_ms"] : totalSpan;
    const clip: AudioClip = {
      clip_id: `prev-${mn.id}`,
      media_asset_id: assetId,
      linked_line_id: null,
      start_ms: tt === "sfx_anchored" ? startMs : 0,
      duration_ms: tt === "bgm" || tt === "room_tone" ? totalSpan : rawDur,
      source_offset_ms: 0,
      gain_db: typeof d["gain_db"] === "number" ? d["gain_db"] : 0,
      pan: typeof d["pan"] === "number" ? d["pan"] : 0,
      playback_rate: 1.0,
      fade_in_ms: 15,
      fade_out_ms: 30,
      volume_envelope: [],
      effect_chain: fxChainForNode(mn.id, nodeMap, edges),
      source_node_id: mn.id,
    };
    if (tt === "sfx_anchored") sfxClips.push(clip);
    else if (tt === "room_tone") rtClips.push(clip);
    else bgmClips.push(clip);
  }

  if (
    mainClips.length === 0 &&
    overlapClips.length === 0 &&
    sfxClips.length === 0 &&
    bgmClips.length === 0 &&
    rtClips.length === 0
  ) {
    return null;
  }

  return {
    episode_id: episodeId,
    sample_rate: 48000,
    bit_depth: 24,
    is_magnetic: true,
    video_asset_id: null,
    loudness_preset: "broadcast_ebu",
    tracks: [
      { track_id: "trk-main", name: "主对白", track_type: "dialogue_main", muted: false, solo: false, gain_db: 0, pan: 0, collapsed: false, auto_ducking: null, clips: mainClips, effect_chain: [] },
      { track_id: "trk-overlap", name: "抢话叠声", track_type: "dialogue_overlap", muted: false, solo: false, gain_db: 0, pan: 0, collapsed: false, auto_ducking: null, clips: overlapClips, effect_chain: [] },
      { track_id: "trk-sfx", name: "锚定音效", track_type: "sfx_anchored", muted: false, solo: false, gain_db: 0, pan: 0, collapsed: false, auto_ducking: null, clips: sfxClips, effect_chain: [] },
      {
        track_id: "trk-bgm",
        name: "背景配乐",
        track_type: "bgm",
        muted: false,
        solo: false,
        gain_db: -6,
        pan: 0,
        collapsed: false,
        auto_ducking: { enabled: true, trigger_track_ids: ["trk-main", "trk-overlap"], lookahead_ms: 120, duck_db: -12, attack_ms: 80, release_ms: 350 },
        clips: bgmClips,
        effect_chain: [],
      },
      { track_id: "trk-rt", name: "环境底噪", track_type: "room_tone", muted: false, solo: false, gain_db: -18, pan: 0, collapsed: false, auto_ducking: null, clips: rtClips, effect_chain: [] },
    ],
  };
}
