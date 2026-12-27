import type { Edge, Node } from "@xyflow/react";
import { describe, expect, it } from "vitest";

import {
  buildCharacterRegistry,
  buildSceneSummaries,
  buildStoryboardRows,
  projectOverviewFlow,
  projectSceneDetailFlow,
  type NodeViewMeta,
} from "../components/canvas/canvasProjection";

function makeDramaFixture(): { nodes: Node[]; edges: Edge[] } {
  const nodes: Node[] = [
    { id: "script-1", type: "script_node", position: { x: 20, y: 20 }, data: { title: "测试剧" } },
    { id: "grp-2", type: "scene_group_node", position: { x: 1700, y: 40 }, data: { title: "第二场 · 密室" } },
    { id: "grp-1", type: "scene_group_node", position: { x: 340, y: 40 }, data: { title: "第一场 · 雨夜" } },
    {
      id: "char-a",
      type: "character_voice_node",
      position: { x: 20, y: 200 },
      data: { character_id: "c1", name: "陈默", voice_id: "male-qn-jingying", preferred_tts_plugin_id: "minimax-tts" },
    },
    {
      id: "char-b",
      type: "character_voice_node",
      position: { x: 20, y: 420 },
      data: { character_id: "c2", name: "林夏", voice_id: "female-shaonv", preferred_tts_plugin_id: "minimax-tts" },
    },
    // Scene 1: 1 dialogue + 1 single-line FX + 1 BGM + 1 Room Tone
    {
      id: "t1",
      type: "take_compare_node",
      parentId: "grp-1",
      position: { x: 28, y: 72 },
      data: {
        line_id: "l1",
        character_id: "c1",
        character_name: "陈默",
        text: "这是第一场台词。",
        emotion_tag: "tense",
        takes: [{ take_id: "tk1", plugin_id: "minimax-tts", media_asset_id: "a1", duration_ms: 1200, emotion_tag: "tense", speed_factor: 1, params: {} }],
        active_take_id: "tk1",
      },
    },
    {
      id: "fx-single",
      type: "audio_fx_node",
      parentId: "grp-1",
      position: { x: 380, y: 80 },
      data: { label: "大厅混响", preset: "hall", parameters: { wet_dry_mix: 0.42 } },
    },
    {
      id: "bgm-1",
      type: "music_sfx_node",
      parentId: "grp-1",
      position: { x: 688, y: 240 },
      data: { label: "配乐：悬疑", track_type: "bgm", media_asset_id: "m-bgm-1", gain_db: -6 },
    },
    {
      id: "rt-1",
      type: "music_sfx_node",
      parentId: "grp-1",
      position: { x: 688, y: 460 },
      data: { label: "底噪：雨夜", track_type: "room_tone", media_asset_id: "m-rt-1", gain_db: -18 },
    },
    // Scene 2: 2 dialogues sharing 1 scene-wide FX + 1 anchored SFX + 1 anchored sticky
    {
      id: "t2",
      type: "take_compare_node",
      parentId: "grp-2",
      position: { x: 28, y: 72 },
      data: {
        line_id: "l2",
        character_id: "c1",
        character_name: "陈默",
        text: "电话那头有雷声。",
        emotion_tag: "tense",
        takes: [{ take_id: "tk2", plugin_id: "minimax-tts", media_asset_id: "a2", duration_ms: 900, emotion_tag: "tense", speed_factor: 1, params: {} }],
        active_take_id: "tk2",
      },
    },
    {
      id: "t3",
      type: "take_compare_node",
      parentId: "grp-2",
      position: { x: 28, y: 364 },
      data: {
        line_id: "l3",
        character_id: "c2",
        character_name: "林夏",
        text: "这是早上录的！",
        emotion_tag: "excited",
        takes: [],
      },
    },
    {
      id: "fx-scene",
      type: "audio_fx_node",
      parentId: "grp-2",
      position: { x: 380, y: 80 },
      data: { label: "电话通话质感", preset: "phone", parameters: { wet_dry_mix: 0.6 } },
    },
    {
      id: "sfx-1",
      type: "music_sfx_node",
      parentId: "grp-2",
      position: { x: 688, y: 72 },
      data: { label: "音效：雷声", track_type: "sfx_anchored", media_asset_id: "m-sfx-1", gain_db: -2 },
    },
    {
      id: "sticky-1",
      type: "review_sticky_node",
      parentId: "grp-2",
      position: { x: 996, y: 72 },
      data: { note: "重点多抽 Take" },
    },
  ];

  const edges: Edge[] = [
    { id: "ev1", source: "char-a", target: "t1", sourceHandle: "voice", targetHandle: "voice", label: "音色" },
    { id: "ev2", source: "char-a", target: "t2", sourceHandle: "voice", targetHandle: "voice", label: "音色" },
    { id: "ev3", source: "char-b", target: "t3", sourceHandle: "voice", targetHandle: "voice", label: "音色" },
    { id: "es1", source: "t2", target: "t3", sourceHandle: "seq", targetHandle: "seq", label: "播序" },
    { id: "ef1", source: "t1", target: "fx-single", sourceHandle: "audio", targetHandle: "fx", label: "FX" },
    { id: "ef2", source: "t2", target: "fx-scene", sourceHandle: "audio", targetHandle: "fx", label: "FX" },
    { id: "ef3", source: "t3", target: "fx-scene", sourceHandle: "audio", targetHandle: "fx", label: "FX" },
    { id: "ea1", source: "t2", target: "sfx-1", sourceHandle: "anchor", targetHandle: "anchor", label: "锚定" },
    { id: "en1", source: "t2", target: "sticky-1", sourceHandle: "anchor", targetHandle: "anchor", label: "备注" },
  ];

  return { nodes, edges };
}

describe("canvasProjection", () => {
  it("assigns deterministic distinct character colors and counts lines", () => {
    const { nodes, edges } = makeDramaFixture();
    const reg = buildCharacterRegistry(nodes, edges);
    expect(reg.list).toHaveLength(2);
    expect(reg.byName["陈默"]!.lineCount).toBe(2);
    expect(reg.byName["林夏"]!.lineCount).toBe(1);
    expect(reg.byName["陈默"]!.color.hex).not.toBe(reg.byName["林夏"]!.color.hex);
  });

  it("orders scenes by position.x and builds clean L1 overview cards with zero voice edges", () => {
    const { nodes, edges } = makeDramaFixture();
    const reg = buildCharacterRegistry(nodes, edges);
    const { scenes, ungroupedCount } = buildSceneSummaries(nodes, edges, {}, reg);

    expect(ungroupedCount).toBe(0);
    expect(scenes).toHaveLength(2);
    expect(scenes[0]!.groupId).toBe("grp-1");
    expect(scenes[1]!.groupId).toBe("grp-2");
    expect(scenes[0]!.readyCount).toBe(3); // t1 + bgm-1 + rt-1
    expect(scenes[1]!.totalMat).toBe(3); // t2 + t3 + sfx-1
    expect(scenes[1]!.readyCount).toBe(2); // t2 + sfx-1

    const overview = projectOverviewFlow(scenes, "林夏", null);
    expect(overview.displayNodes).toHaveLength(2);
    expect(overview.displayNodes.every((n) => n.type === "scene_director_card")).toBe(true);
    expect(overview.displayEdges).toHaveLength(1);
    expect(overview.displayEdges[0]!.type).toBe("smoothstep");
    // Scene 1 does not contain 林夏 so it should be dimmed
    expect(overview.displayNodes[0]!.data["dimmed"]).toBe(true);
    expect(overview.displayNodes[1]!.data["dimmed"]).toBe(false);
  });

  it("projects L2 detail view without voice spaghetti, promoting scene-wide FX/BGM/RoomTone while preserving canonical state", () => {
    const { nodes, edges } = makeDramaFixture();
    const originalSnapshot = JSON.stringify({ nodes, edges });
    const reg = buildCharacterRegistry(nodes, edges);

    // Scene 1: single-line FX stays ON canvas; BGM & Room Tone are promoted
    const s1 = projectSceneDetailFlow(nodes, edges, "grp-1", reg, {}, {
      manualPositions: {},
      showStickyNodes: false,
      activeCharacterName: null,
      selectedIds: new Set(),
      inspectorNodeId: null,
      highlightFxId: null,
    });
    expect(s1.atmosphere.bgm).toHaveLength(1);
    expect(s1.atmosphere.roomTone).toHaveLength(1);
    expect(s1.atmosphere.sceneFx).toHaveLength(0);
    expect(s1.displayNodes.map((n) => n.id).sort()).toEqual(["fx-single", "t1"]);
    expect(s1.displayEdges).toHaveLength(1);
    expect(s1.displayEdges[0]!.type).toBe("smoothstep");
    expect(s1.hiddenVoiceEdgeCount).toBe(1);

    // Scene 2: shared FX (>=2 takes) promoted to atmosphere; anchored sticky hidden when showStickyNodes=false
    const s2 = projectSceneDetailFlow(nodes, edges, "grp-2", reg, {}, {
      manualPositions: { "sfx-1": { x: 420, y: 120 } },
      showStickyNodes: false,
      activeCharacterName: "陈默",
      selectedIds: new Set(),
      inspectorNodeId: "t2",
      highlightFxId: "fx-scene",
    });
    expect(s2.atmosphere.sceneFx).toHaveLength(1);
    expect(s2.atmosphere.sceneFx[0]!.nodeId).toBe("fx-scene");
    expect(s2.atmosphere.sceneFx[0]!.mountedTakeIds).toHaveLength(2);
    expect(s2.displayNodes.map((n) => n.id).sort()).toEqual(["sfx-1", "t2", "t3"]);
    expect(s2.hiddenVoiceEdgeCount).toBe(2);
    expect(s2.stickyCount).toBe(1);
    // Manual position override honored
    const sfxProj = s2.displayNodes.find((n) => n.id === "sfx-1")!;
    expect(sfxProj.position).toEqual({ x: 420, y: 120 });
    // Wireless metadata attached on take chip
    const t2Proj = s2.displayNodes.find((n) => n.id === "t2")!;
    const t2View = t2Proj.data["_view"] as NodeViewMeta;
    expect(t2View.mountedSceneFx).toHaveLength(1);
    expect(t2View.anchoredSfxCount).toBe(1);
    expect(t2View.anchoredStickies).toHaveLength(1);
    expect(t2View.dimmed).toBe(false);
    expect(t2View.isFxHighlighted).toBe(true);

    const t3Proj = s2.displayNodes.find((n) => n.id === "t3")!;
    const t3View = t3Proj.data["_view"] as NodeViewMeta;
    expect(t3View.dimmed).toBe(true);

    // No voice edges anywhere in displayEdges, and all edges are smoothstep
    expect(s2.displayEdges.every((e) => e.type === "smoothstep")).toBe(true);
    expect(s2.displayEdges.some((e) => e.sourceHandle === "voice" || e.targetHandle === "voice")).toBe(false);

    // Canonical nodes/edges MUST remain 100% untouched
    expect(JSON.stringify({ nodes, edges })).toBe(originalSnapshot);
  });

  it("builds grouped storyboard table rows with linked FX/SFX/sticky items", () => {
    const { nodes, edges } = makeDramaFixture();
    const reg = buildCharacterRegistry(nodes, edges);
    const groups = buildStoryboardRows(nodes, edges, {}, reg, { t2: { locked: true } });

    expect(groups).toHaveLength(2);
    expect(groups[0]!.rows).toHaveLength(1);
    expect(groups[1]!.rows).toHaveLength(2);

    const t2Row = groups[1]!.rows[0]!;
    expect(t2Row.seqIndex).toBe(2);
    expect(t2Row.locked).toBe(true);
    expect(t2Row.fxItems).toHaveLength(1);
    expect(t2Row.sfxItems).toHaveLength(1);
    expect(t2Row.stickyItems).toHaveLength(1);
    expect(t2Row.status).toBe("ready");

    const t3Row = groups[1]!.rows[1]!;
    expect(t3Row.status).toBe("pending");
  });
});
