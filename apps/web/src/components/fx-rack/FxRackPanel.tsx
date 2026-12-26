"use client";

import type {
  AudioClip,
  EffectChainNode,
  EffectParameterSpec,
  PluginConfig,
} from "@voxstudio/contracts";
import { BookmarkPlus, Play, Sliders, Sparkles, Square, Trash2, VolumeX } from "lucide-react";
import { useCallback, useEffect, useRef, useState } from "react";

import { api, type EffectPresetDTO } from "@/lib/api";
import {
  SCENE_PRESET_SPECS,
  webAudioEngine,
  type ScenePresetName,
} from "@/lib/audio-engine/WebAudioEngine";

export function FxRackPanel({
  selectedClip,
  projectId,
  onUpdateClipChain,
}: {
  selectedClip: AudioClip | null;
  projectId: string | null;
  onUpdateClipChain: (nextChain: EffectChainNode[]) => void;
}) {
  const [fxPlugins, setFxPlugins] = useState<PluginConfig[]>([]);
  const [selectedPluginId, setSelectedPluginId] = useState("");
  const [paramSpecs, setParamSpecs] = useState<EffectParameterSpec[]>([]);
  const [paramValues, setParamValues] = useState<Record<string, number | string | boolean>>({});
  const [effectName, setEffectName] = useState("hall");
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

  useEffect(() => {
    if (!selectedPluginId) return;
    api
      .invokePlugin("audio_fx", { action: "describe" }, selectedPluginId)
      .then((res) => {
        const specs = (res.result["parameters"] as EffectParameterSpec[] | undefined) ?? [];
        setParamSpecs(specs);
        setEffectName(String(res.result["effect_name"] ?? "fx_rack"));
        const defaults: Record<string, number | string | boolean> = {};
        for (const s of specs) defaults[s.name] = s.default;
        setParamValues(defaults);
      })
      .catch(() => undefined);
  }, [selectedPluginId]);

  const activeIrNode = selectedClip?.effect_chain.find((n) => n.tier === "web_ir_preset") ?? null;

  const applyScenePreset = async (preset: ScenePresetName | null) => {
    if (!selectedClip) return;
    const withoutIr = selectedClip.effect_chain.filter((n) => n.tier !== "web_ir_preset");
    const nextChain: EffectChainNode[] = preset
      ? [
          ...withoutIr,
          {
            node_id: `ir-${preset}`,
            plugin_id: "builtin-ir",
            effect_name: preset,
            tier: "web_ir_preset",
            bypass: false,
            parameters: { wet_dry_mix: SCENE_PRESET_SPECS[preset].wet },
            raw_state_b64: null,
          },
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

  const applyRackNode = () => {
    if (!selectedClip || !selectedPluginId) return;
    const rawState = btoa(
      JSON.stringify({ plugin_id: selectedPluginId, effect_name: effectName, parameters: paramValues }),
    );
    const node: EffectChainNode = {
      node_id: `vst-${selectedPluginId}`,
      plugin_id: selectedPluginId,
      effect_name: effectName,
      tier: "external_vst",
      bypass: false,
      parameters: { ...paramValues },
      raw_state_b64: rawState,
    };
    const nextChain = [
      ...selectedClip.effect_chain.filter((n) => n.node_id !== node.node_id),
      node,
    ];
    onUpdateClipChain(nextChain);
    setStatus(`已挂载机架节点：${selectedPluginId}`);
  };

  const stopLoopAudition = () => {
    loopAudioRef.current?.pause();
    setLoopPlaying(false);
  };

  const handleLoopAudition = async () => {
    if (!selectedClip) return;
    setAuditioning(true);
    setStatus("正在渲染 5~8s Loop 试听片段...");
    try {
      const chain: EffectChainNode[] = [
        ...selectedClip.effect_chain,
        ...(selectedPluginId
          ? [
              {
                node_id: `preview-${selectedPluginId}`,
                plugin_id: selectedPluginId,
                effect_name: effectName,
                tier: "external_vst" as const,
                bypass: false,
                parameters: { ...paramValues },
                raw_state_b64: null,
              },
            ]
          : []),
      ];
      const blob = await api.auditionFxLoop({
        media_asset_id: selectedClip.media_asset_id,
        start_ms: selectedClip.source_offset_ms,
        duration_ms: Math.min(8000, Math.max(5000, auditionDurS * 1000)),
        effect_chain: chain,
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
      setStatus("已发布为团队一键预设");
    } catch (err) {
      setStatus(err instanceof Error ? err.message : "保存预设失败");
    }
  };

  return (
    <aside className="studio-card flex w-80 shrink-0 flex-col gap-4 overflow-y-auto p-4">
      <audio ref={loopAudioRef} className="hidden" />
      <div className="border-b border-studio-border pb-2">
        <h2 className="flex items-center gap-1.5 text-sm font-semibold text-white">
          <Sparkles className="h-4 w-4 text-studio-amber" />
          双层特效机架
        </h2>
        <p className="mt-0.5 text-[11px] text-slate-400">
          {selectedClip
            ? `当前片段：${selectedClip.linked_line_id ?? selectedClip.clip_id}`
            : "点击时间轴中的任意音频片段以挂载特效"}
        </p>
      </div>

      {/* Layer 1: One-click Scene IR Presets */}
      <div className="space-y-2">
        <div className="text-xs font-medium text-slate-200">一键场景栏（Web Audio 0ms 试听）</div>
        <div className="grid grid-cols-2 gap-1.5">
          {(Object.keys(SCENE_PRESET_SPECS) as ScenePresetName[]).map((key) => {
            const active = activeIrNode?.effect_name === key;
            return (
              <button
                key={key}
                type="button"
                disabled={!selectedClip}
                onClick={() => void applyScenePreset(key)}
                className={`rounded-lg border px-2.5 py-1.5 text-xs transition disabled:opacity-40 ${
                  active
                    ? "border-studio-accent bg-studio-accent/20 text-studio-accent"
                    : "border-studio-border bg-studio-bg text-slate-300 hover:border-slate-500"
                }`}
              >
                {SCENE_PRESET_SPECS[key].label}
              </button>
            );
          })}
        </div>
        <button
          type="button"
          disabled={!selectedClip}
          onClick={() => void applyScenePreset(null)}
          className="studio-btn-secondary w-full py-1 text-xs"
        >
          <VolumeX className="h-3.5 w-3.5" /> 原声直通
        </button>
      </div>

      {/* Layer 2: Dynamic VST / DSP Parameter Rack */}
      <div className="space-y-2.5 border-t border-studio-border pt-3">
        <div className="flex items-center gap-1.5 text-xs font-medium text-slate-200">
          <Sliders className="h-3.5 w-3.5 text-purple-300" />
          专业动态效果机架 (VST/DSP)
        </div>
        <select
          className="studio-input w-full py-1 text-xs"
          value={selectedPluginId}
          onChange={(e) => setSelectedPluginId(e.target.value)}
        >
          {fxPlugins.map((p) => (
            <option key={p.plugin_id} value={p.plugin_id}>
              {p.name} ({p.plugin_id})
            </option>
          ))}
        </select>

        <div className="space-y-2">
          {paramSpecs.map((spec) => (
            <div key={spec.name} className="space-y-0.5 text-[11px]">
              <div className="flex justify-between text-slate-300">
                <span>{spec.label}</span>
                <span className="font-mono text-studio-accent">
                  {String(paramValues[spec.name] ?? spec.default)} {spec.unit ?? ""}
                </span>
              </div>
              {spec.param_type === "bool" ? (
                <input
                  type="checkbox"
                  checked={Boolean(paramValues[spec.name] ?? spec.default)}
                  onChange={(e) =>
                    setParamValues((prev) => ({ ...prev, [spec.name]: e.target.checked }))
                  }
                />
              ) : (
                <input
                  type="range"
                  min={spec.min_value ?? 0}
                  max={spec.max_value ?? 100}
                  step={(spec.max_value ?? 100) <= 5 ? 0.05 : 1}
                  value={Number(paramValues[spec.name] ?? spec.default)}
                  onChange={(e) =>
                    setParamValues((prev) => ({ ...prev, [spec.name]: Number(e.target.value) }))
                  }
                  className="w-full accent-sky-400"
                />
              )}
            </div>
          ))}
        </div>

        <div className="flex items-center gap-2">
          <label className="flex items-center gap-1 text-[11px] text-slate-400">
            Loop
            <select
              className="studio-input py-1 text-[11px]"
              value={auditionDurS}
              onChange={(e) => setAuditionDurS(Number(e.target.value))}
            >
              <option value={5}>5s</option>
              <option value={6}>6s</option>
              <option value={7}>7s</option>
              <option value={8}>8s</option>
            </select>
          </label>
          <button
            type="button"
            disabled={!selectedClip || auditioning}
            onClick={() => (loopPlaying ? stopLoopAudition() : void handleLoopAudition())}
            className="studio-btn-secondary flex-1 py-1 text-xs"
          >
            {loopPlaying ? <Square className="h-3 w-3 text-rose-400" /> : <Play className="h-3 w-3" />}
            {loopPlaying ? "停止循环" : auditioning ? "渲染中" : "Loop 试听"}
          </button>
        </div>

        <button
          type="button"
          disabled={!selectedClip}
          onClick={applyRackNode}
          className="studio-btn-primary w-full py-1.5 text-xs"
        >
          挂载到当前片段效果链
        </button>
      </div>

      {/* Active Chain */}
      {selectedClip && selectedClip.effect_chain.length > 0 && (
        <div className="space-y-1.5 border-t border-studio-border pt-3">
          <div className="text-xs font-medium text-slate-300">已挂载效果链</div>
          {selectedClip.effect_chain.map((node) => (
            <div
              key={node.node_id}
              className="flex items-center justify-between rounded bg-studio-bg px-2.5 py-1.5 text-[11px]"
            >
              <div className="min-w-0 truncate">
                <span className="text-purple-300">{node.effect_name}</span>
                <span className="ml-1 text-slate-500">({node.tier})</span>
              </div>
              <button
                type="button"
                onClick={() =>
                  onUpdateClipChain(
                    selectedClip.effect_chain.filter((n) => n.node_id !== node.node_id),
                  )
                }
                className="text-slate-500 hover:text-rose-300"
              >
                <Trash2 className="h-3 w-3" />
              </button>
            </div>
          ))}
        </div>
      )}

      {/* Published Team Presets */}
      <div className="space-y-2 border-t border-studio-border pt-3">
        <div className="text-xs font-medium text-slate-200">团队一键预设库</div>
        <div className="flex gap-1.5">
          <input
            className="studio-input min-w-0 flex-1 py-1 text-[11px]"
            placeholder="预设名称..."
            value={presetTitle}
            onChange={(e) => setPresetTitle(e.target.value)}
          />
          <button
            type="button"
            disabled={!selectedClip || !presetTitle.trim()}
            onClick={() => void handleSavePreset()}
            className="studio-btn-secondary py-1 text-[11px]"
            title="保存并发布预设"
          >
            <BookmarkPlus className="h-3.5 w-3.5" />
          </button>
        </div>
        <div className="space-y-1">
          {presets.map((p) => (
            <div
              key={p.preset_id}
              className="flex items-center justify-between rounded bg-studio-bg/70 px-2.5 py-1.5 text-[11px]"
            >
              <button
                type="button"
                disabled={!selectedClip}
                onClick={() => {
                  onUpdateClipChain(p.chain);
                  setStatus(`已应用预设「${p.name}」`);
                }}
                className="truncate text-left text-slate-200 hover:text-studio-accent disabled:opacity-40"
              >
                {p.name}
              </button>
              <button
                type="button"
                onClick={() => void api.deleteFxPreset(p.preset_id).then(loadPresets)}
                className="ml-2 text-slate-500 hover:text-rose-300"
              >
                <Trash2 className="h-3 w-3" />
              </button>
            </div>
          ))}
        </div>
      </div>

      {status && (
        <div className="rounded bg-studio-bg px-2.5 py-1.5 text-[11px] text-studio-accent">
          {status}
        </div>
      )}
    </aside>
  );
}
