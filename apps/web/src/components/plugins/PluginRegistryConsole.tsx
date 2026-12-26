"use client";

import type {
  PluginCapability,
  PluginConfig,
  PluginProviderType,
} from "@voxstudio/contracts";
import {
  CheckCircle2,
  KeyRound,
  Pencil,
  Play,
  Plus,
  PlugZap,
  Trash2,
  X,
} from "lucide-react";
import { useCallback, useEffect, useState } from "react";

import { api } from "@/lib/api";

const CAP_LABELS: Record<PluginCapability | "all", string> = {
  all: "全部能力",
  tts: "TTS 语音合成",
  audio_process: "音频处理/超分/分轨",
  asr_qa: "ASR 质检",
  llm: "LLM 剧本/Agent",
  media_search: "媒资/曲库检索",
  audio_fx: "音频特效/VST",
};

const SAMPLE_PAYLOADS: Record<PluginCapability, Record<string, unknown>> = {
  tts: { text: "VoxStudio 插件连通性测试", target_duration_ms: 800 },
  audio_process: { operation: "super_resolution" },
  asr_qa: { expected_text: "测试文本正常" },
  llm: { messages: [{ role: "user", content: "旁白：测试剧本拆解。" }] },
  media_search: { query: "海浪", limit: 3 },
  audio_fx: { action: "describe" },
};

export function PluginRegistryConsole() {
  const [plugins, setPlugins] = useState<PluginConfig[]>([]);
  const [filter, setFilter] = useState<PluginCapability | "all">("all");
  const [error, setError] = useState<string | null>(null);
  const [testOutput, setTestOutput] = useState<{ title: string; json: string } | null>(null);

  const [editing, setEditing] = useState<PluginConfig | null>(null);
  const [showForm, setShowForm] = useState(false);

  const [pluginId, setPluginId] = useState("");
  const [name, setName] = useState("");
  const [capability, setCapability] = useState<PluginCapability>("tts");
  const [providerType, setProviderType] = useState<PluginProviderType>("http");
  const [endpointUrl, setEndpointUrl] = useState("");
  const [apiKey, setApiKey] = useState("");
  const [authHeader, setAuthHeader] = useState("Authorization");
  const [maxConcurrency, setMaxConcurrency] = useState(4);
  const [routingWeight, setRoutingWeight] = useState(100);
  const [timeoutS, setTimeoutS] = useState(60);
  const [extraConfigText, setExtraConfigText] = useState("{}");

  const reload = useCallback(async () => {
    try {
      const list = await api.listPlugins(filter === "all" ? undefined : filter);
      setPlugins(list);
    } catch (err) {
      setError(err instanceof Error ? err.message : "加载插件列表失败");
    }
  }, [filter]);

  useEffect(() => {
    void reload();
  }, [reload]);

  const openCreate = () => {
    setEditing(null);
    setPluginId("");
    setName("");
    setCapability(filter === "all" ? "tts" : filter);
    setProviderType("http");
    setEndpointUrl("");
    setApiKey("");
    setAuthHeader("Authorization");
    setMaxConcurrency(4);
    setRoutingWeight(100);
    setTimeoutS(60);
    setExtraConfigText("{}");
    setShowForm(true);
  };

  const openEdit = (p: PluginConfig) => {
    setEditing(p);
    setPluginId(p.plugin_id);
    setName(p.name);
    setCapability(p.capability);
    setProviderType(p.provider_type);
    setEndpointUrl(p.endpoint_url ?? "");
    setApiKey("");
    setAuthHeader(p.auth_header);
    setMaxConcurrency(p.max_concurrency);
    setRoutingWeight(p.routing_weight);
    setTimeoutS(p.timeout_s);
    setExtraConfigText(JSON.stringify(p.extra_config ?? {}, null, 2));
    setShowForm(true);
  };

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setError(null);
    let parsedExtra: Record<string, unknown> = {};
    try {
      parsedExtra = JSON.parse(extraConfigText || "{}") as Record<string, unknown>;
    } catch {
      setError("extra_config 必须是合法 JSON");
      return;
    }

    try {
      if (editing) {
        await api.updatePlugin(editing.plugin_id, {
          name: name.trim(),
          endpoint_url: endpointUrl.trim() || null,
          ...(apiKey.trim() ? { api_key: apiKey.trim() } : {}),
          auth_header: authHeader.trim() || "Authorization",
          max_concurrency: maxConcurrency,
          routing_weight: routingWeight,
          timeout_s: timeoutS,
          extra_config: parsedExtra,
        });
      } else {
        await api.createPlugin({
          plugin_id: pluginId.trim(),
          name: name.trim(),
          capability,
          provider_type: providerType,
          endpoint_url: endpointUrl.trim() || null,
          api_key: apiKey.trim() || null,
          auth_header: authHeader.trim() || "Authorization",
          max_concurrency: maxConcurrency,
          routing_weight: routingWeight,
          timeout_s: timeoutS,
          extra_config: parsedExtra,
        });
      }
      setShowForm(false);
      await reload();
    } catch (err) {
      setError(err instanceof Error ? err.message : "保存插件配置失败");
    }
  };

  const handleToggle = async (p: PluginConfig) => {
    try {
      await api.updatePlugin(p.plugin_id, { enabled: !p.enabled });
      await reload();
    } catch (err) {
      setError(err instanceof Error ? err.message : "切换状态失败");
    }
  };

  const handleHealth = async (p: PluginConfig) => {
    setError(null);
    try {
      const res = await api.checkPluginHealth(p.plugin_id);
      setTestOutput({ title: `${p.plugin_id} 健康检测`, json: JSON.stringify(res, null, 2) });
    } catch (err) {
      setError(err instanceof Error ? err.message : "健康检测失败");
    }
  };

  const handleTestInvoke = async (p: PluginConfig) => {
    setError(null);
    try {
      const res = await api.invokePlugin(
        p.capability,
        SAMPLE_PAYLOADS[p.capability],
        p.plugin_id,
      );
      setTestOutput({
        title: `${p.plugin_id} 测试调用结果`,
        json: JSON.stringify(res, null, 2).slice(0, 2400),
      });
    } catch (err) {
      setError(err instanceof Error ? err.message : "测试调用失败");
    }
  };

  const handleDelete = async (pluginIdToDel: string) => {
    try {
      await api.deletePlugin(pluginIdToDel);
      await reload();
    } catch (err) {
      setError(err instanceof Error ? err.message : "删除失败");
    }
  };

  return (
    <div className="space-y-6">
      <div className="flex flex-wrap items-center justify-between gap-4">
        <div>
          <h1 className="text-2xl font-semibold tracking-tight text-white">插件注册中心</h1>
          <p className="mt-1 text-sm text-slate-400">
            热插拔管理外部 TTS / 超分分轨 / ASR 质检 / LLM / 媒资检索 / VST 宿主服务，动态配置并发与路由权重。
          </p>
        </div>
        <button type="button" onClick={openCreate} className="studio-btn-primary">
          <Plus className="h-4 w-4" />
          <span>接入新插件</span>
        </button>
      </div>

      {error && (
        <div className="rounded-lg border border-rose-500/40 bg-rose-500/10 px-4 py-2.5 text-sm text-rose-200">
          {error}
        </div>
      )}

      {/* Capability Filter Tabs */}
      <div className="flex flex-wrap gap-2">
        {(Object.keys(CAP_LABELS) as Array<PluginCapability | "all">).map((cap) => (
          <button
            key={cap}
            type="button"
            onClick={() => setFilter(cap)}
            className={`rounded-full px-3.5 py-1.5 text-xs font-medium transition ${
              filter === cap
                ? "bg-studio-accent text-slate-950"
                : "border border-studio-border bg-studio-panel text-slate-300 hover:border-slate-500"
            }`}
          >
            {CAP_LABELS[cap]}
          </button>
        ))}
      </div>

      {/* Plugin Cards */}
      <div className="grid gap-4 md:grid-cols-2 xl:grid-cols-3">
        {plugins.map((p) => (
          <div key={p.plugin_id} className="studio-card flex flex-col justify-between p-4">
            <div>
              <div className="flex items-start justify-between gap-2">
                <div className="flex items-center gap-2">
                  <PlugZap className="h-4 w-4 text-studio-accent" />
                  <h3 className="font-medium text-white">{p.name}</h3>
                </div>
                <button
                  type="button"
                  onClick={() => void handleToggle(p)}
                  className={`rounded-full px-2.5 py-0.5 text-[11px] font-medium ${
                    p.enabled
                      ? "bg-emerald-500/15 text-emerald-300 ring-1 ring-emerald-500/30"
                      : "bg-slate-700/50 text-slate-400"
                  }`}
                >
                  {p.enabled ? "已启用" : "已停用"}
                </button>
              </div>
              <div className="mt-2 flex flex-wrap items-center gap-1.5 text-[11px]">
                <span className="rounded bg-studio-surface px-2 py-0.5 font-mono text-studio-amber">
                  {p.capability}
                </span>
                <span className="rounded bg-studio-surface px-2 py-0.5 text-slate-300">
                  {p.provider_type}
                </span>
                {p.has_api_key && (
                  <span className="inline-flex items-center gap-1 rounded bg-sky-500/15 px-2 py-0.5 text-sky-300">
                    <KeyRound className="h-3 w-3" />
                    已配置密钥
                  </span>
                )}
              </div>
              <div className="mt-3 space-y-1 text-xs text-slate-400">
                <div>
                  ID: <code className="text-slate-300">{p.plugin_id}</code>
                </div>
                <div className="truncate">
                  Endpoint: <code className="text-slate-300">{p.endpoint_url ?? "内置本地 Mock"}</code>
                </div>
                <div>
                  并发上限: <span className="text-white">{p.max_concurrency}</span> · 权重:{" "}
                  <span className="text-white">{p.routing_weight}</span> · 超时:{" "}
                  <span className="text-white">{p.timeout_s}s</span>
                </div>
              </div>
            </div>

            <div className="mt-4 flex flex-wrap items-center gap-2 border-t border-studio-border/60 pt-3">
              <button
                type="button"
                onClick={() => void handleHealth(p)}
                className="studio-btn-secondary py-1 text-xs"
              >
                <CheckCircle2 className="h-3.5 w-3.5 text-emerald-400" />
                检测
              </button>
              <button
                type="button"
                onClick={() => void handleTestInvoke(p)}
                className="studio-btn-secondary py-1 text-xs"
              >
                <Play className="h-3.5 w-3.5 text-studio-accent" />
                测试
              </button>
              <button
                type="button"
                onClick={() => openEdit(p)}
                className="studio-btn-secondary py-1 text-xs"
              >
                <Pencil className="h-3.5 w-3.5" />
                配置
              </button>
              {p.provider_type !== "mock" && (
                <button
                  type="button"
                  onClick={() => void handleDelete(p.plugin_id)}
                  className="ml-auto rounded p-1.5 text-slate-500 hover:bg-rose-500/20 hover:text-rose-300"
                  title="删除插件"
                >
                  <Trash2 className="h-3.5 w-3.5" />
                </button>
              )}
            </div>
          </div>
        ))}
      </div>

      {/* Test Output Inspector */}
      {testOutput && (
        <div className="studio-card p-4">
          <div className="mb-2 flex items-center justify-between">
            <span className="text-sm font-medium text-studio-accent">{testOutput.title}</span>
            <button
              type="button"
              onClick={() => setTestOutput(null)}
              className="text-slate-400 hover:text-white"
            >
              <X className="h-4 w-4" />
            </button>
          </div>
          <pre className="max-h-72 overflow-auto rounded-lg bg-studio-bg p-3 font-mono text-xs text-slate-300">
            {testOutput.json}
          </pre>
        </div>
      )}

      {/* Modal Form */}
      {showForm && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/70 p-4 backdrop-blur-sm">
          <form onSubmit={handleSubmit} className="studio-card w-full max-w-xl p-6">
            <div className="mb-4 flex items-center justify-between">
              <h2 className="text-lg font-semibold text-white">
                {editing ? `编辑插件：${editing.plugin_id}` : "接入新插件"}
              </h2>
              <button type="button" onClick={() => setShowForm(false)} className="text-slate-400 hover:text-white">
                <X className="h-5 w-5" />
              </button>
            </div>
            <div className="grid gap-3 sm:grid-cols-2">
              <label className="text-xs text-slate-400">
                插件 ID
                <input
                  className="studio-input mt-1 w-full"
                  value={pluginId}
                  onChange={(e) => setPluginId(e.target.value)}
                  disabled={Boolean(editing)}
                  placeholder="ext-seed-tts"
                  required
                />
              </label>
              <label className="text-xs text-slate-400">
                显示名称
                <input
                  className="studio-input mt-1 w-full"
                  value={name}
                  onChange={(e) => setName(e.target.value)}
                  placeholder="火山 Seed Audio 1.5"
                  required
                />
              </label>
              <label className="text-xs text-slate-400">
                能力槽位
                <select
                  className="studio-input mt-1 w-full"
                  value={capability}
                  onChange={(e) => setCapability(e.target.value as PluginCapability)}
                  disabled={Boolean(editing)}
                >
                  {(Object.keys(CAP_LABELS) as Array<PluginCapability | "all">)
                    .filter((k) => k !== "all")
                    .map((cap) => (
                      <option key={cap} value={cap}>
                        {CAP_LABELS[cap]}
                      </option>
                    ))}
                </select>
              </label>
              <label className="text-xs text-slate-400">
                提供者类型
                <select
                  className="studio-input mt-1 w-full"
                  value={providerType}
                  onChange={(e) => setProviderType(e.target.value as PluginProviderType)}
                  disabled={Boolean(editing)}
                >
                  <option value="http">外部 HTTP 服务 (http)</option>
                  <option value="mock">离线模拟 (mock)</option>
                </select>
              </label>
              <label className="text-xs text-slate-400 sm:col-span-2">
                Endpoint URL
                <input
                  className="studio-input mt-1 w-full"
                  value={endpointUrl}
                  onChange={(e) => setEndpointUrl(e.target.value)}
                  placeholder="https://your-plugin-service.example.com"
                />
              </label>
              <label className="text-xs text-slate-400">
                鉴权 Key（留空保持不变）
                <input
                  type="password"
                  className="studio-input mt-1 w-full"
                  value={apiKey}
                  onChange={(e) => setApiKey(e.target.value)}
                  placeholder="••••••••"
                />
              </label>
              <label className="text-xs text-slate-400">
                鉴权 Header
                <input
                  className="studio-input mt-1 w-full"
                  value={authHeader}
                  onChange={(e) => setAuthHeader(e.target.value)}
                />
              </label>
              <label className="text-xs text-slate-400">
                并发上限 (Valkey 信号量)
                <input
                  type="number"
                  min={1}
                  max={256}
                  className="studio-input mt-1 w-full"
                  value={maxConcurrency}
                  onChange={(e) => setMaxConcurrency(Number(e.target.value))}
                />
              </label>
              <label className="text-xs text-slate-400">
                路由权重
                <input
                  type="number"
                  min={1}
                  max={1000}
                  className="studio-input mt-1 w-full"
                  value={routingWeight}
                  onChange={(e) => setRoutingWeight(Number(e.target.value))}
                />
              </label>
              <label className="text-xs text-slate-400 sm:col-span-2">
                扩展配置 JSON（可配置 <code>post_process_hooks</code>）
                <textarea
                  rows={4}
                  className="studio-input mt-1 w-full font-mono text-xs"
                  value={extraConfigText}
                  onChange={(e) => setExtraConfigText(e.target.value)}
                />
              </label>
            </div>
            <div className="mt-5 flex justify-end gap-2">
              <button type="button" onClick={() => setShowForm(false)} className="studio-btn-secondary">
                取消
              </button>
              <button type="submit" className="studio-btn-primary">
                保存配置
              </button>
            </div>
          </form>
        </div>
      )}
    </div>
  );
}
