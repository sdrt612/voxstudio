import { describe, expect, it } from "vitest";

import {
  findKeyConflicts,
  formatKeyCode,
  KEYBINDING_PRESETS,
  matchKeyEvent,
  resolveKeybindings,
} from "@/lib/keybindings";

describe("keybindings presets & conflict detection", () => {
  it("resolves default, premiere, and reaper presets cleanly", () => {
    expect(resolveKeybindings("default").tool_blade).toBe("KeyB");
    expect(resolveKeybindings("premiere").tool_blade).toBe("KeyC");
    expect(resolveKeybindings("reaper").tool_blade).toBe("KeyS");
  });

  it("applies user overrides without mutating preset", () => {
    const map = resolveKeybindings("default", { tool_blade: "KeyX" });
    expect(map.tool_blade).toBe("KeyX");
    expect(KEYBINDING_PRESETS.default.map.tool_blade).toBe("KeyB");
  });

  it("detects duplicate bindings across actions", () => {
    const map = resolveKeybindings("default", { tool_select: "KeyB" });
    const conflicts = findKeyConflicts(map);
    expect(conflicts.KeyB).toEqual(expect.arrayContaining(["tool_select", "tool_blade"]));
  });

  it("formats and matches KeyboardEvent codes", () => {
    expect(formatKeyCode("KeyC")).toBe("C");
    expect(formatKeyCode("Space")).toBe("Space");
    expect(matchKeyEvent({ code: "KeyC" }, "KeyC")).toBe(true);
    expect(matchKeyEvent({ code: "KeyB" }, "KeyC")).toBe(false);
    expect(matchKeyEvent({ code: "Backspace", key: "Backspace" }, "Delete")).toBe(true);
  });
});
