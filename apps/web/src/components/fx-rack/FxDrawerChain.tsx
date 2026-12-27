"use client";

import type {
  AudioClip,
  EffectChainNode,
  EffectParameterSpec,
  PluginConfig,
} from "@voxstudio/contracts";
import {
  ArrowRight,
  BookmarkPlus,
  Play,
  Plus,
  Power,
  Square,
  Trash2,
  VolumeX,
  X,
} from "lucide-react";
import { useCallback, useEffect, useRef, useState } from "react";

import { RotaryKnob } from "@/components/audio-ui/RotaryKnob";
import { api, type EffectPresetDTO } from "@/lib/api";
import {
  SCENE_PRESET_SPECS,
  webAudioEngine,
  type ScenePresetName,
} from "@/lib/audio-engine/WebAudioEngine";

export function FxDrawerChain({
  selectedClip,
  projectId,
  clipDisplayName,
  onUpdateClipChain,
  onClose,
}: {
  selectedClip: AudioClip | null;
  projectId: string | null;
  clipDisplayName: string;
  onUpdateClipChain: (nextChain: EffectChainNode[]) => void;
  onClose: () => void;
}) {
  const [fxPlugins, setFxPlugins] = useState<PluginConfig[]>([]);
  const [selectedPluginId, setSelectedPluginId] = useState("");
  const [paramSpecsByPlugin, setParamSpecsByPlugin] = useState<Record<string, EffectParameterSpec[]>>({});
  const [presets, setPresets] = useState<EffectPresetDTO[]>([]);
  const [presetTitle, setPresetTitle] = useState("");
  const [auditionDurS, setAuditionDurS] = useState(6);
  const [auditioning, setAuditioning] = useState(false);
  const [loopPlaying, setLoopPlaying] = useState(false);
  const [status, setStatus] = useState<string | null>(null);
  const loopAudioRef = useRef<HTMLAudioElement | null>(null);
  const loopBlobUrlRef = useRef<string | null>(null);

  const loadPresets = useCallback(async () => {
    try {
      setPresets(await api.listFxPresets());
    } catch {
      // ignore
    }
  }, []);

  useEffect(() => {
    api
      .listPlugins("audio_fx")
      .then((list) => {
        const enabled = list.filter((p) => p.enabled);
        setFxPlugins(enabled);
        setSelectedPluginId(enabled[0]?.plugin_id ?? "");
      })
      .catch(() => undefined);
    void loadPresets();
    return () => {
      if (loopBlobUrlRef.current) URL.revokeObjectURL(loopBlobUrlRef.current);
    };
  }, [loadPresets]);

  const fetchPluginSpecs = useCallback(
    async (pluginId: string): Promise<EffectParameterSpec[]> => {
      if (paramSpecsByPlugin[pluginId]) return paramSpecsByPlugin[pluginId]!;
      try {
        const res = await api.invokePlugin("audio_fx", { action: "describe" }, pluginId);
        const specs = (res.result["parameters"] as EffectParameterSpec[] | undefined) ?? [];
        setParamSpecsByPlugin((prev) => ({ ...prev, [pluginId]: specs }));
        return specs;
      } catch {
        return [];
      }
    },
    [paramSpecsByPlugin],
  );

  // Preload specs for any VST node currently mounted
  useEffect(() => {
    if (!selectedClip) return;
    for (const node of selectedClip.effect_chain) {
      if (node.tier === "external_vst" && node.plugin_id && !paramSpecsByPlugin[node.plugin_id]) {
        void fetchPluginSpecs(node.plugin_id);
      }
    }
  }, [selectedClip, paramSpecsByPlugin, fetchPluginSpecs]);

  const activeIrNode = selectedClip?.effect_chain.find((n) => n.tier === "web_ir_preset") ?? null;

  const applyScenePreset = async (preset: ScenePresetName | null) => {
    if (!selectedClip) return;
    const withoutIr = selectedClip.effect_chain.filter((n) => n.tier !== "web_ir_preset");
    const nextChain: EffectChainNode[] = preset
      ? [
          {
            node_id: `ir-${preset}-${Date.now().toString(36).slice(-4)}`,
            plugin_id: "builtin-ir",
            effect_name: preset,
            tier: "web_ir_preset",
            bypass: false,
            parameters: { wet_dry_mix: SCENE_PRESET_SPECS[preset].wet, gain_db: SCENE_PRESET_SPECS[preset].gainDb },
            raw_state_b64: null,
          },
          ...withoutIr,
        ]
      : withoutIr;
    onUpdateClipChain(nextChain);
    try {
      await webAudioEngine.auditionSingleAssetWithPreset(selectedClip.media_asset_id, preset);
      setStatus(preset ? `0ms 实时预览：${SCENE_PRESET_SPECS[preset].label}` : "已切回原声直通");
    } catch {
      setStatus("预览流尚未就绪");
    }
  };

  const addPluginStompbox = async () => {
    if (!selectedClip || !selectedPluginId) return;
    const specs = await fetchPluginSpecs(selectedPluginId);
    const params: Record<string, number | string | boolean> = {};
    for (const s of specs) params[s.name] = s.default;
    const plugin = fxPlugins.find((p) => p.plugin_id === selectedPluginId);
    const node: EffectChainNode = {
      node_id: `vst-${selectedPluginId}-${Date.now().toString(36).slice(-4)}`,
      plugin_id: selectedPluginId,
      effect_name: plugin?.name ?? selectedPluginId,
      tier: "external_vst",
      bypass: false,
      parameters: params,
      raw_state_b64: btoa(JSON.stringify({ plugin_id: selectedPluginId, parameters: params })),
    };
    onUpdateClipChain([...selectedClip.effect_chain, node]);
    setStatus(`已添加效果块：${node.effect_name}`);
  };

  const patchChainNode = (nodeId: string, patch: Partial<EffectChainNode>) => {
    if (!selectedClip) return;
    onUpdateClipChain(
      selectedClip.effect_chain.map((n) => (n.node_id === nodeId ? { ...n, ...patch } : n)),
    );
  };

  const updateNodeParam = (nodeId: string, key: string, value: number | string | boolean) => {
    if (!selectedClip) return;
    onUpdateClipChain(
      selectedClip.effect_chain.map((n) =>
        n.node_id === nodeId ? { ...n, parameters: { ...n.parameters, [key]: value } } : n,
      ),
    );
  };

  const removeChainNode = (nodeId: string) => {
    if (!selectedClip) return;
    onUpdateClipChain(selectedClip.effect_chain.filter((n) => n.node_id !== nodeId));
  };

  const handleLoopAudition = async () => {
    if (!selectedClip) return;
    if (loopPlaying) {
      loopAudioRef.current?.pause();
      setLoopPlaying(false);
      return;
    }
    setAuditioning(true);
    setStatus("正在渲染 Loop 试听...");
    try {
      const blob = await api.auditionFxLoop({
        media_asset_id: selectedClip.media_asset_id,
        start_ms: selectedClip.source_offset_ms,
        duration_ms: Math.min(8000, Math.max(5000, auditionDurS * 1000)),
        effect_chain: selectedClip.effect_chain,
        project_id: projectId,
      });
      if (loopBlobUrlRef.current) URL.revokeObjectURL(loopBlobUrlRef.current);
      const url = URL.createObjectURL(blob);
      loopBlobUrlRef.current = url;
      if (loopAudioRef.current) {
        loopAudioRef.current.src = url;
        loopAudioRef.current.loop = true;
        await loopAudioRef.current.play();
        setLoopPlaying(true);
        setStatus(`正在循环试听 (${auditionDurS}s Opus)`);
      }
    } catch (err) {
      setStatus(err instanceof Error ? err.message : "试听失败");
    } finally {
      setAuditioning(false);
    }
  };

  const handleSavePreset = async () => {
    if (!selectedClip || !presetTitle.trim()) return;
    try {
      await api.createFxPreset({
        name: presetTitle.trim(),
        category: "custom",
        tier: selectedClip.effect_chain[0]?.tier ?? "builtin_dsp",
        is_public: true,
        chain: selectedClip.effect_chain,
      });
      setPresetTitle("");
      await loadPresets();
      setStatus("已保存为团队一键预设");
    } catch (err) {
      setStatus(err instanceof Error ? err.message : "保存预设失败");
    }
  };

  return (
    <div className="flex h-[228px] shrink-0 flex-col border-t border-[#252934] bg-[#13151a]">
      <audio ref={loopAudioRef} className="hidden" />

      {/* Header bar: Scene IR pills + Loop Audition + Presets */}
      <div className="flex h-9 shrink-0 items-center justify-between gap-2 border-b border-[#22252f] bg-[#17191f] px-3 text-[11px]">
        <div className="flex min-w-0 items-center gap-2">
          <span className="truncate font-medium text-zinc-200">
            效果链 · <span className="text-sky-400">{selectedClip ? clipDisplayName : "未选中片段"}</span>
          </span>
          <span className="h-3.5 w-px bg-[#2a2e39]" />
          <div className="flex items-center gap-1">
            {(Object.keys(SCENE_PRESET_SPECS) as ScenePresetName[]).map((key) => {
              const active = activeIrNode?.effect_name === key;
              return (
                <button
                  key={key}
                  type="button"
                  disabled={!selectedClip}
                  onClick={() => void applyScenePreset(key)}
                  className={`rounded px-2 py-0.5 text-[10px] font-medium transition disabled:opacity-35 ${
                    active
                      ? "bg-purple-500/30 text-purple-200 ring-1 ring-purple-400/60"
                      : "bg-[#1e2129] text-zinc-400 hover:bg-[#252934] hover:text-zinc-100"
                  }`}
                >
                  {SCENE_PRESET_SPECS[key].label}
                </button>
              );
            })}
            <button
              type="button"
              disabled={!selectedClip}
              onClick={() => void applyScenePreset(null)}
              className="inline-flex items-center gap-0.5 rounded bg-[#1e2129] px-1.5 py-0.5 text-[10px] text-zinc-400 hover:text-zinc-100 disabled:opacity-35"
              title="移除 IR 场景预设"
            >
              <VolumeX className="h-3 w-3" /> 直通
            </button>
          </div>
        </div>

        <div className="flex shrink-0 items-center gap-2">
          {status && <span className="hidden text-[10px] text-sky-300 xl:inline">{status}</span>}
          <select
            className="rounded border border-[#2a2e39] bg-[#0e0f12] px-1.5 py-0.5 text-[10px] text-zinc-200 outline-none"
            value=""
            onChange={(e) => {
              const p = presets.find((item) => item.preset_id === e.target.value);
              if (p && selectedClip) {
                onUpdateClipChain(p.chain);
                setStatus(`已应用预设「${p.name}」`);
              }
            }}
          >
            <option value="">团队预设 ({presets.length})</option>
            {presets.map((p) => (
              <option key={p.preset_id} value={p.preset_id}>{p.name}</option>
            ))}
          </select>

          <div className="flex items-center gap-1 rounded border border-[#2a2e39] bg-[#0e0f12] px-1 py-0.5">
            <select
              className="bg-transparent text-[10px] text-zinc-300 outline-none"
              value={auditionDurS}
              onChange={(e) => setAuditionDurS(Number(e.target.value))}
            >
              <option value={5} className="bg-[#14161b]">5s</option>
              <option value={6} className="bg-[#14161b]">6s</option>
              <option value={8} className="bg-[#14161b]">8s</option>
            </select>
            <button
              type="button"
              disabled={!selectedClip || auditioning}
              onClick={() => void handleLoopAudition()}
              className={`inline-flex items-center gap-1 rounded px-2 py-0.5 text-[10px] font-medium transition disabled:opacity-40 ${
                loopPlaying ? "bg-rose-500/25 text-rose-200" : "bg-sky-500/20 text-sky-200 hover:bg-sky-500/35"
              }`}
            >
              {loopPlaying ? <Square className="h-2.5 w-2.5" /> : <Play className="h-2.5 w-2.5" />}
              {loopPlaying ? "停止" : auditioning ? "渲染中" : "Loop 试听"}
            </button>
          </div>

          <button type="button" onClick={onClose} className="rounded p-1 text-zinc-500 hover:bg-zinc-800 hover:text-zinc-100">
            <X className="h-3.5 w-3.5" />
          </button>
        </div>
      </div>

      {/* Horizontal Stompbox Signal Flow */}
      <div className="daw-scroll flex flex-1 items-center gap-2.5 overflow-x-auto px-4 py-3">
        {!selectedClip ? (
          <div className="flex w-full items-center justify-center text-xs text-zinc-500">
            在时间轴中点击任意音频片段，即可在此横向串联 IR 场景与 VST/DSP 效果器单块。
          </div>
        ) : (
          <>
            {/* INPUT Node */}
            <div className="flex h-[138px] w-[68px] shrink-0 flex-col items-center justify-center rounded-xl border border-[#2a2e39] bg-[#181b21] text-[10px] font-mono text-zinc-400">
              <span className="mb-1 h-2 w-2 rounded-full bg-emerald-400 shadow-[0_0_6px_rgba(52,211,153,0.8)]" />
              IN
              <span className="mt-1 text-[8px] text-zinc-600">48k/24b</span>
            </div>

            {selectedClip.effect_chain.map((node) => {
              const isIr = node.tier === "web_ir_preset";
              const accent = isIr ? "#a855f7" : node.tier === "external_vst" ? "#38bdf8" : "#10b981";
              const specs = paramSpecsByPlugin[node.plugin_id] ?? [];
              const irLabel = isIr
                ? SCENE_PRESET_SPECS[node.effect_name as ScenePresetName]?.label ?? node.effect_name
                : node.effect_name;

              const knobParams: Array<{ key: string; label: string; min: number; max: number; step: number; defaultVal: number; unit?: string }> =
                isIr
                  ? [
                      { key: "wet_dry_mix", label: "干湿比", min: 0, max: 1, step: 0.05, defaultVal: 0.45, unit: "" },
                      { key: "gain_db", label: "增益", min: -12, max: 12, step: 0.5, defaultVal: 0, unit: "dB" },
                    ]
                  : specs.length > 0
                    ? specs.slice(0, 4).map((sp) => ({
                        key: sp.name,
                        label: sp.label,
                        min: sp.min_value ?? 0,
                        max: sp.max_value ?? 100,
                        step: (sp.max_value ?? 100) <= 5 ? 0.05 : 1,
                        defaultVal: Number(sp.default) || 0,
                        unit: sp.unit ?? "",
                      }))
                    : Object.entries(node.parameters)
                        .filter(([, v]) => typeof v === "number")
                        .slice(0, 4)
                        .map(([k, v]) => ({
                          key: k,
                          label: k,
                          min: k.includes("hz") ? 20 : k.includes("db") ? -24 : 0,
                          max: k.includes("hz") ? 18000 : k.includes("db") ? 12 : 1,
                          step: k.includes("hz") ? 10 : k.includes("db") ? 0.5 : 0.05,
                          defaultVal: Number(v) || 0,
                        }));

              return (
                <div key={node.node_id} className="flex items-center gap-2">
                  <ArrowRight className="h-3.5 w-3.5 shrink-0 text-zinc-600" />
                  <div
                    style={{ borderTopColor: node.bypass ? "#3f3f46" : accent }}
                    className={`flex h-[138px] min-w-[186px] shrink-0 flex-col rounded-xl border border-t-2 border-[#2b2f3b] bg-[#191c23] p-2.5 shadow-lg transition ${
                      node.bypass ? "opacity-55" : ""
                    }`}
                  >
                    <div className="mb-2 flex items-center justify-between gap-2">
                      <button
                        type="button"
                        onClick={() => patchChainNode(node.node_id, { bypass: !node.bypass })}
                        className="inline-flex items-center gap-1.5 text-left"
                        title={node.bypass ? "启用此效果器" : "旁路 (Bypass)"}
                      >
                        <Power
                          className="h-3 w-3"
                          style={{ color: node.bypass ? "#71717a" : accent }}
                        />
                        <span className="max-w-[120px] truncate text-[11px] font-semibold text-zinc-100">
                          {irLabel}
                        </span>
                      </button>
                      <button
                        type="button"
                        onClick={() => removeChainNode(node.node_id)}
                        className="rounded p-0.5 text-zinc-600 hover:bg-rose-500/20 hover:text-rose-300"
                        title="移除效果器"
                      >
                        <Trash2 className="h-3 w-3" />
                      </button>
                    </div>

                    <div className="flex flex-1 flex-wrap items-center justify-around gap-3 px-1">
                      {knobParams.map((kp) => {
                        const rawVal = Number(node.parameters[kp.key] ?? kp.defaultVal);
                        return (
                          <div key={kp.key} className="flex flex-col items-center">
                            <RotaryKnob
                              value={rawVal}
                              min={kp.min}
                              max={kp.max}
                              step={kp.step}
                              defaultValue={kp.defaultVal}
                              bipolar={kp.key.includes("gain_db")}
                              size={36}
                              accentColor={node.bypass ? "#71717a" : accent}
                              label={kp.label}
                              formatValue={(v) =>
                                kp.max <= 1 ? `${Math.round(v * 100)}%` : `${v}${kp.unit ?? ""}`
                              }
                              onChange={(next) => updateNodeParam(node.node_id, kp.key, next)}
                            />
                            <span className="mt-0.5 font-mono text-[8px] text-zinc-500">
                              {kp.max <= 1 ? `${Math.round(rawVal * 100)}%` : `${rawVal}${kp.unit ?? ""}`}
                            </span>
                          </div>
                        );
                      })}
                    </div>
                  </div>
                </div>
              );
            })}

            {/* Add VST/DSP Plugin Card */}
            <ArrowRight className="h-3.5 w-3.5 shrink-0 text-zinc-600" />
            <div className="flex h-[138px] w-[184px] shrink-0 flex-col justify-between rounded-xl border border-dashed border-[#343946] bg-[#14161b] p-3">
              <div className="text-[10px] font-medium text-zinc-400">添加 VST / DSP 效果块</div>
              <select
                className="w-full rounded border border-[#2a2e39] bg-[#0e0f12] px-2 py-1 text-[10px] text-zinc-200 outline-none"
                value={selectedPluginId}
                onChange={(e) => setSelectedPluginId(e.target.value)}
              >
                {fxPlugins.map((p) => (
                  <option key={p.plugin_id} value={p.plugin_id}>{p.name}</option>
                ))}
              </select>
              <button
                type="button"
                disabled={!selectedPluginId}
                onClick={() => void addPluginStompbox()}
                className="inline-flex w-full items-center justify-center gap-1 rounded-lg bg-sky-500/20 py-1.5 text-[11px] font-medium text-sky-200 ring-1 ring-sky-500/35 hover:bg-sky-500/35 disabled:opacity-40"
              >
                <Plus className="h-3.5 w-3.5" /> 串联挂载
              </button>
            </div>

            {/* Save as Team Preset card */}
            {selectedClip.effect_chain.length > 0 && (
              <div className="flex h-[138px] w-[160px] shrink-0 flex-col justify-between rounded-xl border border-[#252934] bg-[#17191f] p-3">
                <div className="text-[10px] font-medium text-zinc-400">发布为团队一键预设</div>
                <input
                  className="w-full rounded border border-[#2a2e39] bg-[#0e0f12] px-2 py-1 text-[10px] text-zinc-100 outline-none focus:border-amber-400"
                  placeholder="预设名称..."
                  value={presetTitle}
                  onChange={(e) => setPresetTitle(e.target.value)}
                />
                <button
                  type="button"
                  disabled={!presetTitle.trim()}
                  onClick={() => void handleSavePreset()}
                  className="inline-flex w-full items-center justify-center gap-1 rounded-lg border border-amber-500/40 bg-amber-500/15 py-1.5 text-[10px] font-medium text-amber-200 hover:bg-amber-500/25 disabled:opacity-35"
                >
                  <BookmarkPlus className="h-3 w-3" /> 保存预设
                </button>
              </div>
            )}
          </>
        )}
      </div>
    </div>
  );
}
