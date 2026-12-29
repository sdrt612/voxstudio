import { describe, expect, it } from "vitest";

import { parsePlanMarkdown, togglePlanCheckbox } from "@/components/agent/PlanMarkdownView";
import { getToolHumanMeta, TOOL_HUMAN_LABELS } from "@/components/agent/toolLabels";
import { useVoxStore } from "@/lib/store";

describe("VoxStudio v5.0 Audio AI IDE collaboration layer", () => {
  it("provides Chinese human labels for all 7 v5 atomic tools", () => {
    const required = [
      "read_file",
      "edit_file",
      "run_bash",
      "vox_ai",
      "inspect_audio",
      "apply_to_studio",
      "request_approval",
    ];
    for (const name of required) {
      expect(TOOL_HUMAN_LABELS[name]).toBeDefined();
      const meta = getToolHumanMeta(name);
      expect(meta.label.length).toBeGreaterThan(2);
      expect(meta.running.length).toBeGreaterThan(2);
    }
  });

  it("manages AI panel collapse state, context injection, and workspace refresh nonce", () => {
    const store = useVoxStore.getState();
    const initialNonce = store.workspaceRefreshNonce;

    store.setAiPanelOpen(false);
    expect(useVoxStore.getState().aiPanelOpen).toBe(false);
    expect(useVoxStore.getState().preferences.editor_prefs.ai_panel_open).toBe(false);

    store.setAiPanelOpen(true);
    expect(useVoxStore.getState().aiPanelOpen).toBe(true);

    store.setSelectedCanvasNodes([{ id: "node-1", label: "开场独白", locked: false }]);
    expect(useVoxStore.getState().selectedCanvasNodes).toHaveLength(1);

    store.setTimelinePlayheadMs(12500);
    expect(useVoxStore.getState().timelinePlayheadMs).toBe(12500);

    store.notifyWorkspaceUpdated({
      changedNodeIds: ["node-1"],
      changedClipIds: ["clip-9"],
      planMd: "# 制作清单\n- [x] 已完成",
    });
    const after = useVoxStore.getState();
    expect(after.workspaceRefreshNonce).toBe(initialNonce + 1);
    expect(after.lastChangedNodeIds).toEqual(["node-1"]);
    expect(after.lastChangedClipIds).toEqual(["clip-9"]);
    expect(after.activePlanMd).toContain("已完成");
  });

  it("parses and toggles plan.md checkboxes and flags 需人工听检 items", () => {
    const md = [
      "# 制作清单 · EP01",
      "- [ ] 剧本定稿",
      "- [x] 音效铺轨",
      "- [ ] 需人工听检 · node-3：ASR 专有名词偏差",
    ].join("\n");

    const parsed = parsePlanMarkdown(md);
    const cbs = parsed.filter((l) => l.type === "checkbox");
    expect(cbs).toHaveLength(3);
    expect(cbs[0]?.checked).toBe(false);
    expect(cbs[1]?.checked).toBe(true);
    expect(cbs[2]?.needsHumanReview).toBe(true);

    const toggled = togglePlanCheckbox(md, 1);
    expect(toggled).toContain("- [x] 剧本定稿");
  });
});
