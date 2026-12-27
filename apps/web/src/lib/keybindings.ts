export type KeyAction =
  | "play_pause"
  | "tool_select"
  | "tool_blade"
  | "tool_track_forward"
  | "tool_rate_stretch"
  | "toggle_clip_editor"
  | "toggle_magnetic"
  | "set_loop_in"
  | "set_loop_out"
  | "shuttle_rev"
  | "shuttle_stop"
  | "shuttle_fwd"
  | "delete_clip";

export type KeybindingsPresetId = "default" | "premiere" | "reaper" | "custom";
export type KeybindingMap = Record<KeyAction, string>;

export interface KeyActionMeta {
  action: KeyAction;
  label: string;
  group: "播控" | "工具" | "编辑";
}

export const KEY_ACTION_LIST: KeyActionMeta[] = [
  { action: "play_pause", label: "播放 / 暂停", group: "播控" },
  { action: "shuttle_rev", label: "倒退穿梭", group: "播控" },
  { action: "shuttle_stop", label: "停止穿梭", group: "播控" },
  { action: "shuttle_fwd", label: "快进穿梭", group: "播控" },
  { action: "set_loop_in", label: "设定循环入点", group: "播控" },
  { action: "set_loop_out", label: "设定循环出点", group: "播控" },
  { action: "tool_select", label: "选择 / 框选工具", group: "工具" },
  { action: "tool_blade", label: "刀片切分工具", group: "工具" },
  { action: "tool_track_forward", label: "向后全选工具", group: "工具" },
  { action: "tool_rate_stretch", label: "变速对口型工具", group: "工具" },
  { action: "toggle_clip_editor", label: "开关单轨精修面板", group: "编辑" },
  { action: "toggle_magnetic", label: "开关主轨磁吸", group: "编辑" },
  { action: "delete_clip", label: "删除选中片段", group: "编辑" },
];

export const KEYBINDING_PRESETS: Record<
  Exclude<KeybindingsPresetId, "custom">,
  { label: string; desc: string; map: KeybindingMap }
> = {
  default: {
    label: "VoxStudio 默认（剪映风）",
    desc: "B 刀片 / V 选择 / A 向后全选 / E 单轨精修",
    map: {
      play_pause: "Space",
      tool_select: "KeyV",
      tool_blade: "KeyB",
      tool_track_forward: "KeyA",
      tool_rate_stretch: "KeyR",
      toggle_clip_editor: "KeyE",
      toggle_magnetic: "KeyM",
      set_loop_in: "KeyI",
      set_loop_out: "KeyO",
      shuttle_rev: "KeyJ",
      shuttle_stop: "KeyK",
      shuttle_fwd: "KeyL",
      delete_clip: "Delete",
    },
  },
  premiere: {
    label: "Premiere · Audition 风格",
    desc: "C 剃刀 / V 选择 / A 轨道选择 / R 速度伸展",
    map: {
      play_pause: "Space",
      tool_select: "KeyV",
      tool_blade: "KeyC",
      tool_track_forward: "KeyA",
      tool_rate_stretch: "KeyR",
      toggle_clip_editor: "KeyE",
      toggle_magnetic: "KeyS",
      set_loop_in: "KeyI",
      set_loop_out: "KeyO",
      shuttle_rev: "KeyJ",
      shuttle_stop: "KeyK",
      shuttle_fwd: "KeyL",
      delete_clip: "Backspace",
    },
  },
  reaper: {
    label: "REAPER 风格",
    desc: "S 切分 / V 选择 / M 吸附 / E 单轨编辑",
    map: {
      play_pause: "Space",
      tool_select: "KeyV",
      tool_blade: "KeyS",
      tool_track_forward: "KeyA",
      tool_rate_stretch: "KeyR",
      toggle_clip_editor: "KeyE",
      toggle_magnetic: "KeyM",
      set_loop_in: "BracketLeft",
      set_loop_out: "BracketRight",
      shuttle_rev: "KeyJ",
      shuttle_stop: "KeyK",
      shuttle_fwd: "KeyL",
      delete_clip: "Delete",
    },
  },
};

export function resolveKeybindings(
  preset: string | null | undefined,
  overrides?: Partial<Record<string, string>> | null,
): KeybindingMap {
  const baseKey: Exclude<KeybindingsPresetId, "custom"> =
    preset === "premiere" || preset === "reaper" ? preset : "default";
  const base = { ...KEYBINDING_PRESETS[baseKey].map };
  if (overrides) {
    for (const { action } of KEY_ACTION_LIST) {
      const val = overrides[action];
      if (typeof val === "string" && val.trim()) {
        base[action] = val.trim();
      }
    }
  }
  return base;
}

export function findKeyConflicts(map: KeybindingMap): Record<string, KeyAction[]> {
  const byCode: Record<string, KeyAction[]> = {};
  for (const { action } of KEY_ACTION_LIST) {
    const code = map[action];
    if (!code) continue;
    (byCode[code] ??= []).push(action);
  }
  const conflicts: Record<string, KeyAction[]> = {};
  for (const [code, actions] of Object.entries(byCode)) {
    if (actions.length > 1) conflicts[code] = actions;
  }
  return conflicts;
}

export function formatKeyCode(code: string): string {
  if (!code) return "未绑定";
  if (code === "Space") return "Space";
  if (code === "Delete") return "Del";
  if (code === "Backspace") return "Backspace";
  if (code === "BracketLeft") return "[";
  if (code === "BracketRight") return "]";
  if (code.startsWith("Key")) return code.slice(3);
  if (code.startsWith("Digit")) return code.slice(5);
  return code;
}

export function matchKeyEvent(e: { code?: string; key?: string }, boundCode: string): boolean {
  if (!boundCode) return false;
  if (e.code === boundCode) return true;
  if (boundCode === "Delete" && (e.key === "Delete" || e.key === "Backspace")) return true;
  if (boundCode === "Backspace" && (e.key === "Backspace" || e.key === "Delete")) return true;
  return false;
}
