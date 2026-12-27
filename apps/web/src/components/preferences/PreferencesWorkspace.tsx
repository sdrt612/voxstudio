"use client";

import { AlertTriangle, Check, Keyboard, RotateCcw, Save } from "lucide-react";
import { useEffect, useMemo, useState } from "react";

import { api } from "@/lib/api";
import {
  findKeyConflicts,
  formatKeyCode,
  KEY_ACTION_LIST,
  KEYBINDING_PRESETS,
  resolveKeybindings,
  type KeyAction,
  type KeybindingsPresetId,
} from "@/lib/keybindings";
import { useVoxStore } from "@/lib/store";

export function PreferencesWorkspace() {
  const { preferences, setPreferences } = useVoxStore();
  const [preset, setPreset] = useState<KeybindingsPresetId>("default");
  const [overrides, setOverrides] = useState<Record<string, string>>({});
  const [editorPrefs, setEditorPrefs] = useState({
    sidebar_expanded: false,
    default_magnetic: true,
    default_playback_rate: 1.0,
    clip_editor_height: 320,
  });
  const [recordingAction, setRecordingAction] = useState<KeyAction | null>(null);
  const [saving, setSaving] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);

  useEffect(() => {
    api
      .getMyPreferences()
      .then((res) => {
        setPreferences(res);
        setPreset((res.keybindings_preset as KeybindingsPresetId) || "default");
        setOverrides(res.keybindings || {});
        setEditorPrefs({
          sidebar_expanded: Boolean(res.editor_prefs?.sidebar_expanded),
          default_magnetic: res.editor_prefs?.default_magnetic !== false,
          default_playback_rate: Number(res.editor_prefs?.default_playback_rate ?? 1.0),
          clip_editor_height: Number(res.editor_prefs?.clip_editor_height ?? 320),
        });
      })
      .catch(() => {
        setPreset((preferences.keybindings_preset as KeybindingsPresetId) || "default");
      });
  }, []); // eslint-disable-line react-hooks/exhaustive-deps

  const effectiveMap = useMemo(
    () => resolveKeybindings(preset, overrides),
    [preset, overrides],
  );
  const conflicts = useMemo(() => findKeyConflicts(effectiveMap), [effectiveMap]);

  useEffect(() => {
    if (!recordingAction) return;
    const onKey = (e: KeyboardEvent) => {
      e.preventDefault();
      e.stopPropagation();
      if (e.key === "Escape") {
        setRecordingAction(null);
        return;
      }
      setPreset("custom");
      setOverrides((prev) => ({ ...prev, [recordingAction]: e.code }));
      setRecordingAction(null);
    };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, [recordingAction]);

  const applyPreset = (id: Exclude<KeybindingsPresetId, "custom">) => {
    setPreset(id);
    setOverrides({ ...KEYBINDING_PRESETS[id].map });
  };

  const handleSave = async () => {
    setSaving(true);
    try {
      const saved = await api.updateMyPreferences({
        keybindings_preset: preset,
        keybindings: effectiveMap,
        editor_prefs: editorPrefs,
      });
      setPreferences(saved);
      setNotice("个人快捷键与偏好已保存，换设备登录自动漫游生效");
      window.setTimeout(() => setNotice(null), 3200);
    } finally {
      setSaving(false);
    }
  };

  return (
    <div className="space-y-5">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h1 className="flex items-center gap-2 text-2xl font-semibold tracking-tight text-white">
            <Keyboard className="h-6 w-6 text-sky-400" />
            快捷键与个人偏好
          </h1>
          <p className="mt-0.5 text-sm text-zinc-400">
            操作手感永远归属个人账号，不会被项目覆盖；换电脑登录自动同步
          </p>
        </div>
        <div className="flex items-center gap-2">
          <button type="button" onClick={() => applyPreset("default")} className="studio-btn-secondary text-xs">
            <RotateCcw className="h-3.5 w-3.5" /> 恢复默认
          </button>
          <button type="button" disabled={saving} onClick={() => void handleSave()} className="studio-btn-primary text-xs">
            <Save className="h-3.5 w-3.5" /> {saving ? "保存中…" : "保存并云端同步"}
          </button>
        </div>
      </div>

      {notice && (
        <div className="flex items-center gap-1.5 rounded-lg border border-emerald-500/40 bg-emerald-500/10 px-4 py-2 text-xs text-emerald-300">
          <Check className="h-3.5 w-3.5" /> {notice}
        </div>
      )}

      {Object.keys(conflicts).length > 0 && (
        <div className="flex items-center gap-2 rounded-lg border border-amber-500/45 bg-amber-500/10 px-4 py-2 text-xs text-amber-200">
          <AlertTriangle className="h-4 w-4 shrink-0" />
          <span>
            检测到快捷键冲突：{Object.keys(conflicts).map((c) => formatKeyCode(c)).join("、")}，建议调整后再保存
          </span>
        </div>
      )}

      {/* 3 One-Click Presets */}
      <div className="grid gap-3 md:grid-cols-3">
        {(["default", "premiere", "reaper"] as const).map((id) => {
          const item = KEYBINDING_PRESETS[id];
          const active = preset === id;
          return (
            <button
              key={id}
              type="button"
              onClick={() => applyPreset(id)}
              className={`rounded-xl border p-4 text-left transition ${
                active
                  ? "border-sky-400/70 bg-sky-500/15 text-white"
                  : "border-[#252934] bg-[#14161b] text-zinc-300 hover:border-[#363c4d]"
              }`}
            >
              <div className="text-sm font-semibold">{item.label}</div>
              <div className="mt-1 text-xs text-zinc-400">{item.desc}</div>
            </button>
          );
        })}
      </div>

      {/* Keybindings Table */}
      <div className="studio-card p-4">
        <h2 className="mb-3 text-sm font-semibold text-white">点击右侧键帽即可录键自定义</h2>
        <div className="grid gap-2 md:grid-cols-2">
          {KEY_ACTION_LIST.map((item) => {
            const code = effectiveMap[item.action];
            const isConf = Boolean(conflicts[code]);
            const isRec = recordingAction === item.action;
            return (
              <div
                key={item.action}
                className="flex items-center justify-between rounded-lg border border-[#232732] bg-[#0e1015] px-3 py-2 text-xs"
              >
                <div>
                  <span className="mr-2 rounded bg-[#1d212b] px-1.5 py-0.5 text-[10px] text-zinc-400">
                    {item.group}
                  </span>
                  <span className="text-zinc-200">{item.label}</span>
                </div>
                <button
                  type="button"
                  onClick={() => setRecordingAction(isRec ? null : item.action)}
                  className={`min-w-20 rounded-md border px-2.5 py-1 font-mono text-[11px] transition ${
                    isRec
                      ? "border-sky-400 bg-sky-500/20 text-sky-200 animate-pulse"
                      : isConf
                        ? "border-amber-500/60 bg-amber-500/15 text-amber-200"
                        : "border-[#2f3545] bg-[#171a22] text-zinc-200 hover:border-sky-400"
                  }`}
                >
                  {isRec ? "请按键…" : formatKeyCode(code)}
                </button>
              </div>
            );
          })}
        </div>
      </div>

      {/* Editor Preferences */}
      <div className="studio-card grid gap-4 p-4 sm:grid-cols-3 text-xs">
        <label className="flex items-center justify-between rounded-lg border border-[#232732] bg-[#0e1015] px-3 py-2.5">
          <span className="text-zinc-200">新开时间轴默认磁吸</span>
          <input
            type="checkbox"
            checked={editorPrefs.default_magnetic}
            onChange={(e) => setEditorPrefs((p) => ({ ...p, default_magnetic: e.target.checked }))}
          />
        </label>
        <label className="flex items-center justify-between rounded-lg border border-[#232732] bg-[#0e1015] px-3 py-2.5">
          <span className="text-zinc-200">默认审听倍速</span>
          <select
            className="rounded bg-[#1a1d24] px-2 py-0.5 text-zinc-100 outline-none"
            value={editorPrefs.default_playback_rate}
            onChange={(e) => setEditorPrefs((p) => ({ ...p, default_playback_rate: Number(e.target.value) }))}
          >
            <option value={1}>1.0x</option>
            <option value={1.25}>1.25x</option>
            <option value={1.5}>1.5x</option>
            <option value={2}>2.0x</option>
          </select>
        </label>
        <label className="flex items-center justify-between rounded-lg border border-[#232732] bg-[#0e1015] px-3 py-2.5">
          <span className="text-zinc-200">单轨精修面板默认高度</span>
          <input
            type="number"
            min={200}
            max={600}
            className="w-20 rounded bg-[#1a1d24] px-2 py-0.5 font-mono text-zinc-100 outline-none"
            value={editorPrefs.clip_editor_height}
            onChange={(e) => setEditorPrefs((p) => ({ ...p, clip_editor_height: Number(e.target.value) || 320 }))}
          />
        </label>
      </div>
    </div>
  );
}
