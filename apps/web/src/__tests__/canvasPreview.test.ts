import type { Edge, Node } from "@xyflow/react";
import { describe, expect, it } from "vitest";

import {
  BUILTIN_SOUND_RECIPES,
  buildPreviewTimelineFromCanvas,
  recipeFromSelection,
} from "../components/canvas/canvasPreview";

describe("canvasPreview helpers", () => {
  it("builds an ephemeral TimelineJSON when previewing a scene group with FX and anchored SFX", () => {
    const nodes: Node[] = [
      { id: "grp-1", type: "scene_group_node", position: { x: 0, y: 0 }, data: { title: "场次1" } },
      {
        id: "t-1",
        type: "take_compare_node",
        parentId: "grp-1",
        position: { x: 20, y: 80 },
        data: {
          line_id: "l1",
          track_target: "dialogue_main",
          pan: -0.3,
          active_take_id: "tk1",
          takes: [{ take_id: "tk1", plugin_id: "mock-tts", media_asset_id: "a1", duration_ms: 800, emotion_tag: "neutral", speed_factor: 1, params: {} }],
        },
      },
      {
        id: "fx-1",
        type: "audio_fx_node",
        parentId: "grp-1",
        position: { x: 350, y: 80 },
        data: { preset: "phone", tier: "web_ir_preset", plugin_id: "builtin-ir", parameters: { wet_dry_mix: 0.6 }, bypass: false },
      },
      {
        id: "sfx-1",
        type: "music_sfx_node",
        parentId: "grp-1",
        position: { x: 650, y: 80 },
        data: { track_type: "sfx_anchored", media_asset_id: "s1", duration_ms: 500, gain_db: -2 },
      },
    ];
    const edges: Edge[] = [
      { id: "e1", source: "t-1", target: "fx-1", label: "FX" },
      { id: "e2", source: "t-1", target: "sfx-1", label: "锚定" },
    ];

    const tl = buildPreviewTimelineFromCanvas("ep-1", nodes, edges, ["grp-1"]);
    expect(tl).not.toBeNull();
    const main = tl!.tracks.find((t) => t.track_type === "dialogue_main")!;
    const sfx = tl!.tracks.find((t) => t.track_type === "sfx_anchored")!;
    expect(main.clips).toHaveLength(1);
    expect(main.clips[0]!.effect_chain[0]!.effect_name).toBe("phone");
    expect(main.clips[0]!.pan).toBe(-0.3);
    expect(sfx.clips).toHaveLength(1);
    expect(sfx.clips[0]!.start_ms).toBe(main.clips[0]!.start_ms);
  });

  it("extracts reusable custom recipes and ships built-in sound recipes", () => {
    expect(BUILTIN_SOUND_RECIPES.length).toBeGreaterThanOrEqual(3);
    const nodes: Node[] = [
      { id: "n1", type: "take_compare_node", position: { x: 100, y: 100 }, data: { text: "hi" } },
      { id: "n2", type: "audio_fx_node", position: { x: 400, y: 120 }, data: { preset: "hall" } },
    ];
    const edges: Edge[] = [{ id: "e1", source: "n1", target: "n2", label: "FX" }];
    const recipe = recipeFromSelection("我的套组", nodes, edges);
    expect(recipe).not.toBeNull();
    expect(recipe!.nodes).toHaveLength(2);
    expect(recipe!.edges).toHaveLength(1);
    expect(recipe!.nodes[0]!.dx).toBe(0);
    expect(recipe!.nodes[1]!.dx).toBe(300);
  });
});
