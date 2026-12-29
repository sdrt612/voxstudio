"use client";

import type {
  PluginCapability,
  PluginConfig,
  PluginProviderType,
} from "@voxstudio/contracts";
import {
  AlertTriangle,
  CheckCircle2,
  Cpu,
  ExternalLink,
  KeyRound,
  Mic,
  Pencil,
  Play,
  Plus,
  PlugZap,
  Sparkles,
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

const SILENT_WAV_100MS_B64 = (() => {
  // 16kHz 16-bit mono PCM silence (1600 samples = 100ms, 3244 bytes)
  const samples = 1600;
  const dataLen = samples * 2;
  const buf = new Uint8Array(44 + dataLen);
  const view = new DataView(buf.buffer);
  const writeAscii = (offset: number, s: string) => {
    for (let i = 0; i < s.length; i += 1) buf[offset + i] = s.charCodeAt(i);
  };
  writeAscii(0, "RIFF");
  view.setUint32(4, 36 + dataLen, true);
  writeAscii(8, "WAVE");
  writeAscii(12, "fmt ");
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true);
  view.setUint16(22, 1, true);
  view.setUint32(24, 16000, true);
  view.setUint32(28, 32000, true);
  view.setUint16(32, 2, true);
  view.setUint16(34, 16, true);
  writeAscii(36, "data");
  view.setUint32(40, dataLen, true);
  let bin = "";
  for (let i = 0; i < buf.length; i += 1) bin += String.fromCharCode(buf[i]!);
  return typeof btoa === "function" ? btoa(bin) : "";
})();

const SAMPLE_PAYLOADS: Record<PluginCapability, Record<string, unknown>> = {
  tts: { text: "VoxStudio 插件连通性测试", target_duration_ms: 800 },
  audio_process: { operation: "super_resolution", audio_b64: SILENT_WAV_100MS_B64 },
  asr_qa: { expected_text: "测试文本正常", audio_b64: SILENT_WAV_100MS_B64 },
  llm: { messages: [{ role: "user", content: "旁白：测试剧本拆解。" }] },
  media_search: { query: "海浪", limit: 3 },
  audio_fx: { action: "describe" },
};

function isMiniMaxPreset(p: PluginConfig): boolean {
  return p.extra_config?.["provider_group"] === "minimax";
}

function isSiliconFlowPreset(p: PluginConfig): boolean {
  return p.extra_config?.["provider_group"] === "siliconflow";
}

function isAudioProcessPreset(p: PluginConfig): boolean {
  return p.extra_config?.["provider_group"] === "cpu_audio_process";
}

function isProtectedPreset(p: PluginConfig): boolean {
  return p.provider_type === "mock" || Boolean(p.extra_config?.["builtin_preset"]);
}

export function PluginRegistryConsole() {
  const [plugins, setPlugins] = useState<PluginConfig[]>([]);
  const [allPlugins, setAllPlugins] = useState<PluginConfig[]>([]);
  const [filter, setFilter] = useState<PluginCapability | "all">("all");
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [testOutput, setTestOutput] = useState<{ title: string; json: string } | null>(null);

  const [miniMaxKeyInput, setMiniMaxKeyInput] = useState("");
  const [miniMaxBusy, setMiniMaxBusy] = useState(false);

  const [sfKeyInput, setSfKeyInput] = useState("");
  const [sfModel, setSfModel] = useState("Qwen/Qwen3-ASR-1.7B");
  const [sfBusy, setSfBusy] = useState(false);

  const [apUrl, setApUrl] = useState("http://host.docker.internal:9106");
  const [apToken, setApToken] = useState("");
  const [apBusy, setApBusy] = useState(false);
  const [apStatus, setApStatus] = useState<string | null>(null);

  const [jimengUrl, setJimengUrl] = useState("http://host.docker.internal:9105");
  const [jimengToken, setJimengToken] = useState("");
  const [jimengMaxTts, setJimengMaxTts] = useState(50);
  const [jimengMaxMusic, setJimengMaxMusic] = useState(100);
  const [jimengBusy, setJimengBusy] = useState(false);
  const [jimengInfo, setJimengInfo] = useState<{
    status?: string;
    cli_version?: string;
    voice_count?: number;
    display_name?: string;
    available_credits?: string;
    vip_level?: string;
    error?: string;
  } | null>(null);

  const [editing, setEditing] = useState<PluginConfig | null>(null);
  const [showForm, setShowForm] = useState(false);
  const [authMode, setAuthMode] = useState<string | null>(null);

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
      const fullList = await api.listPlugins();
      setAllPlugins(fullList);
      setPlugins(filter === "all" ? fullList : fullList.filter((p) => p.capability === filter));
    } catch (err) {
      setError(err instanceof Error ? err.message : "加载插件列表失败");
    }
  }, [filter]);

  useEffect(() => {
    void reload();
  }, [reload]);

  useEffect(() => {
    api
      .authStatus()
      .then((res) => setAuthMode(res.auth_mode))
      .catch(() => undefined);
  }, []);

  useEffect(() => {
    api
      .getJimengCatalog()
      .then((res) => {
        if (res.endpoint_url) setJimengUrl(res.endpoint_url);
        const ec = res.extra_config ?? {};
        if (typeof ec["max_credits_tts"] === "number") setJimengMaxTts(ec["max_credits_tts"]);
        if (typeof ec["max_credits_music"] === "number") setJimengMaxMusic(ec["max_credits_music"]);
        setJimengInfo({
          status: res.health?.status,
          cli_version: res.health?.cli_version,
          voice_count: res.catalog?.voice_count,
          display_name: res.health?.account?.display_name,
          available_credits: res.health?.account?.available_credits,
          vip_level: res.health?.account?.vip_level,
          error: res.health?.error,
        });
      })
      .catch(() => undefined);
  }, []);

  const flash = (msg: string) => {
    setNotice(msg);
    window.setTimeout(() => setNotice(null), 4000);
  };

  const jimengAudio = allPlugins.find((p) => p.plugin_id === "jimeng-seed-audio") ?? null;
  const jimengMusic = allPlugins.find((p) => p.plugin_id === "jimeng-seed-music") ?? null;

  const handleSaveJimeng = async (e: React.FormEvent) => {
    e.preventDefault();
    setJimengBusy(true);
    setError(null);
    try {
      const res = await api.configureJimengPreset({
        endpoint_url: jimengUrl.trim(),
        api_key: jimengToken.trim() || null,
        enable: true,
        max_credits_tts: jimengMaxTts,
        max_credits_music: jimengMaxMusic,
        default_scenario: "omni-dubbing",
      });
      setJimengToken("");
      const cat = await api.getJimengCatalog(true);
      setJimengInfo({
        status: cat.health?.status ?? String(res.health?.["status"] ?? "unknown"),
        cli_version: cat.health?.cli_version,
        voice_count: cat.catalog?.voice_count,
        display_name: cat.health?.account?.display_name,
        available_credits: cat.health?.account?.available_credits,
        vip_level: cat.health?.account?.vip_level,
        error: cat.health?.error,
      });
      flash(
        cat.health?.status === "ok"
          ? `即梦 CLI Bridge 已连接并启用（${cat.health.account?.display_name ?? "已登录"} · 剩余 ${cat.health.account?.available_credits ?? "?"} 积分）`
          : "已保存配置并启用插件，但宿主机 Bridge 暂未连通",
      );
      await reload();
    } catch (err) {
      setError(err instanceof Error ? err.message : "配置即梦 CLI Bridge 失败");
    } finally {
      setJimengBusy(false);
    }
  };

  const miniMaxLlm = allPlugins.find((p) => p.plugin_id === "minimax-llm") ?? null;
  const miniMaxTts = allPlugins.find((p) => p.plugin_id === "minimax-tts") ?? null;
  const miniMaxReady = Boolean(miniMaxLlm?.has_api_key && miniMaxTts?.has_api_key);

  const siliconFlowAsr = allPlugins.find((p) => p.plugin_id === "siliconflow-asr-qa") ?? null;
  const cpuAudioProcess = allPlugins.find((p) => p.plugin_id === "cpu-audio-process") ?? null;

  useEffect(() => {
    const modelVal = siliconFlowAsr?.extra_config?.["model"];
    if (typeof modelVal === "string" && modelVal.trim()) {
      setSfModel(modelVal);
    }
    if (cpuAudioProcess?.endpoint_url) {
      setApUrl(cpuAudioProcess.endpoint_url);
    }
  }, [siliconFlowAsr, cpuAudioProcess]);

  const handleSaveSiliconFlow = async (e: React.FormEvent) => {
    e.preventDefault();
    const trimmed = sfKeyInput.trim();
    if (!trimmed) {
      setError("请先填入硅基流动 API Key");
      return;
    }
    setSfBusy(true);
    setError(null);
    try {
      const res = await api.configureSiliconFlowApiKey({
        api_key: trimmed,
        model: sfModel.trim() || "Qwen/Qwen3-ASR-1.7B",
        enable: true,
      });
      setSfKeyInput("");
      const status = String(res.health?.["status"] ?? "unknown");
      flash(
        status === "ok"
          ? `硅基流动 ${res.model} 已加密保存并连通启用`
          : `已保存并启用 ${res.model}，健康检测返回：${status}`,
      );
      await reload();
    } catch (err) {
      setError(err instanceof Error ? err.message : "保存硅基流动 API Key 失败");
    } finally {
      setSfBusy(false);
    }
  };

  const handleSaveAudioProcess = async (e: React.FormEvent) => {
    e.preventDefault();
    setApBusy(true);
    setError(null);
    try {
      const res = await api.configureAudioProcessPreset({
        endpoint_url: apUrl.trim(),
        api_key: apToken.trim() || null,
        enable: true,
      });
      setApToken("");
      const status = String(res.health?.["status"] ?? "unknown");
      setApStatus(status);
      flash(
        status === "ok"
          ? "轻量 CPU 音频处理服务已连通并启用（降噪 / 人声清晰 / 轻量分轨）"
          : `已保存并启用配置，但服务状态为：${status}`,
      );
      await reload();
    } catch (err) {
      setError(err instanceof Error ? err.message : "配置 CPU 音频处理服务失败");
    } finally {
      setApBusy(false);
    }
  };

  const handleSaveMiniMaxKey = async (e: React.FormEvent) => {
    e.preventDefault();
    const trimmed = miniMaxKeyInput.trim();
    if (!trimmed) {
      setError("请先填入 MiniMax API Key");
      return;
    }
    setMiniMaxBusy(true);
    setError(null);
    try {
      await api.configureMiniMaxApiKey({ api_key: trimmed, enable: true });
      setMiniMaxKeyInput("");
      flash("MiniMax API Key 已加密保存并启用 TTS + LLM 插件");
      await reload();
    } catch (err) {
      setError(err instanceof Error ? err.message : "保存 MiniMax API Key 失败");
    } finally {
      setMiniMaxBusy(false);
    }
  };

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
    <div className="space-y-5">
      <div className="flex flex-wrap items-center justify-between gap-4">
        <div>
          <h1 className="text-2xl font-semibold tracking-tight text-white">插件注册中心</h1>
          <p className="mt-1 text-sm text-zinc-400">
            热插拔管理外部 TTS / 超分分轨 / ASR 质检 / LLM / 媒资检索 / VST 宿主服务，动态配置并发与路由权重。
          </p>
        </div>
        <button type="button" onClick={openCreate} className="studio-btn-primary">
          <Plus className="h-4 w-4" />
          <span>接入新插件</span>
        </button>
      </div>

      {authMode === "single_user" && (
        <div className="flex items-start gap-2.5 rounded-xl border border-amber-500/45 bg-amber-500/12 px-4 py-3 text-xs text-amber-100">
          <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0 text-amber-300" />
          <div className="space-y-1">
            <div className="font-semibold text-amber-200">
              当前处于单机免登模式（AUTH_MODE=single_user）—— 局域网安全提醒
            </div>
            <p className="leading-relaxed text-amber-100/90">
              局域网内任何访问本地址的浏览器都会自动拥有管理员权限，可直接修改插件配置或调用外部付费接口。若本机部署在多人内网环境，请在 <code className="rounded bg-black/30 px-1">.env</code> 中设置 <code className="rounded bg-black/30 px-1">AUTH_MODE=strict</code> 与强随机 <code className="rounded bg-black/30 px-1">PLUGIN_SECRET_KEY</code> 后重启服务。
            </p>
          </div>
        </div>
      )}

      {error && (
        <div className="rounded-lg border border-rose-500/40 bg-rose-500/10 px-4 py-2.5 text-sm text-rose-200">
          {error}
        </div>
      )}
      {notice && (
        <div className="rounded-lg border border-emerald-500/40 bg-emerald-500/10 px-4 py-2.5 text-sm text-emerald-200">
          {notice}
        </div>
      )}

      {/* Single-Key MiniMax M Plan Quick Setup Card */}
      <section className="studio-card border-sky-500/30 bg-[#14161b] p-4">
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div className="space-y-1">
            <div className="flex flex-wrap items-center gap-2">
              <Sparkles className="h-4 w-4 text-sky-400" />
              <h2 className="text-sm font-semibold text-white">
                MiniMax M Plan 快捷接入（LLM + TTS 预配置）
              </h2>
              <span
                className={`rounded-full px-2 py-0.5 text-[10px] font-medium ${
                  miniMaxLlm?.enabled && miniMaxLlm?.has_api_key
                    ? "bg-emerald-500/15 text-emerald-300 ring-1 ring-emerald-500/30"
                    : "bg-amber-500/15 text-amber-300 ring-1 ring-amber-500/30"
                }`}
              >
                LLM: {miniMaxLlm?.has_api_key ? (miniMaxLlm.enabled ? "已启用" : "已填 Key") : "待填 API Key"}
              </span>
              <span
                className={`rounded-full px-2 py-0.5 text-[10px] font-medium ${
                  miniMaxTts?.enabled && miniMaxTts?.has_api_key
                    ? "bg-emerald-500/15 text-emerald-300 ring-1 ring-emerald-500/30"
                    : "bg-amber-500/15 text-amber-300 ring-1 ring-amber-500/30"
                }`}
              >
                TTS: {miniMaxTts?.has_api_key ? (miniMaxTts.enabled ? "已启用" : "已填 Key") : "待填 API Key"}
              </span>
            </div>
            <p className="text-xs text-zinc-400">
              已按国内官方协议预配置{" "}
              <code className="text-zinc-200">api.minimax.cn</code>（
              <code className="text-zinc-200">MiniMax-M2.5</code> +{" "}
              <code className="text-zinc-200">speech-2.8-hd</code> ·{" "}
              <code className="text-zinc-200">male-qn-qingse</code>），只需填入一次 API Key，密钥以 Fernet 加密存储。
              <a
                href="https://platform.minimax.cn"
                target="_blank"
                rel="noreferrer"
                className="ml-2 inline-flex items-center gap-0.5 text-sky-400 hover:underline"
              >
                MiniMax 开放平台
                <ExternalLink className="h-3 w-3" />
              </a>
            </p>
          </div>
        </div>

        <form onSubmit={handleSaveMiniMaxKey} className="mt-3 flex flex-wrap items-center gap-2.5">
          <div className="relative min-w-[260px] flex-1">
            <KeyRound className="pointer-events-none absolute left-3 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-zinc-500" />
            <input
              type="password"
              aria-label="MiniMax API Key"
              className="studio-input w-full !pl-9 text-xs"
              value={miniMaxKeyInput}
              onChange={(e) => setMiniMaxKeyInput(e.target.value)}
              placeholder={
                miniMaxReady
                  ? "已配置密钥（输入新的 MiniMax API Key 可覆盖更新）"
                  : "填入你的 MiniMax API Key..."
              }
            />
          </div>
          <button type="submit" disabled={miniMaxBusy} className="studio-btn-primary text-xs">
            {miniMaxBusy ? "保存中..." : "保存并启用 TTS + LLM"}
          </button>
          {miniMaxLlm && (
            <button
              type="button"
              onClick={() => void handleHealth(miniMaxLlm)}
              className="studio-btn-secondary py-2 text-xs"
            >
              <CheckCircle2 className="h-3.5 w-3.5 text-emerald-400" />
              检测 LLM
            </button>
          )}
          {miniMaxTts && (
            <button
              type="button"
              onClick={() => void handleHealth(miniMaxTts)}
              className="studio-btn-secondary py-2 text-xs"
            >
              <CheckCircle2 className="h-3.5 w-3.5 text-emerald-400" />
              检测 TTS
            </button>
          )}
        </form>
      </section>

      {/* Jimeng dreamina-canvas CLI Bridge Quick Setup Card */}
      <section className="studio-card border-violet-500/35 bg-[#14161b] p-4">
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div className="space-y-1">
            <div className="flex flex-wrap items-center gap-2">
              <PlugZap className="h-4 w-4 text-violet-400" />
              <h2 className="text-sm font-semibold text-white">
                即梦 AI CLI Bridge（Seed Audio 1.5 + SeedMusic 1.0 Preview）
              </h2>
              <span
                className={`rounded-full px-2 py-0.5 text-[10px] font-medium ${
                  jimengInfo?.status === "ok"
                    ? "bg-emerald-500/15 text-emerald-300 ring-1 ring-emerald-500/30"
                    : "bg-amber-500/15 text-amber-300 ring-1 ring-amber-500/30"
                }`}
              >
                {jimengInfo?.status === "ok"
                  ? `Bridge 在线 · ${jimengInfo.display_name ?? "已登录"} · ${jimengInfo.available_credits ?? "?"} 积分`
                  : jimengInfo?.status === "auth_required"
                    ? "CLI 待授权"
                    : "Bridge 离线 / 待启"}
              </span>
              <span className="rounded-full bg-violet-500/15 px-2 py-0.5 text-[10px] font-medium text-violet-300 ring-1 ring-violet-500/30">
                Audio: {jimengAudio?.enabled ? "已启用" : "未启用"} · Music: {jimengMusic?.enabled ? "已启用" : "未启用"}
              </span>
            </div>
            <p className="text-xs text-zinc-400">
              复用宿主机已登录的 <code className="text-zinc-200">dreamina-canvas</code> CLI（v{jimengInfo?.cli_version ?? "1.6.1"}），
              支持 <code className="text-zinc-200">seed_audio_v1_5</code>（多角色场次直出 / 6 路参考音色 / 原生音效 ·{" "}
              {jimengInfo?.voice_count ?? 143} 官方音色）与 <code className="text-zinc-200">seed_music_1.0</code>（30–360s 定制配乐）。
              {jimengInfo?.error ? <span className="ml-2 text-amber-300">({jimengInfo.error})</span> : null}
            </p>
          </div>
        </div>

        <form onSubmit={handleSaveJimeng} className="mt-3 flex flex-wrap items-center gap-2.5">
          <input
            className="studio-input min-w-[240px] flex-1 font-mono text-xs"
            value={jimengUrl}
            onChange={(e) => setJimengUrl(e.target.value)}
            placeholder="http://host.docker.internal:9105"
          />
          <input
            type="password"
            className="studio-input w-40 text-xs"
            value={jimengToken}
            onChange={(e) => setJimengToken(e.target.value)}
            placeholder="Bridge Token (可选)"
          />
          <label className="inline-flex items-center gap-1 text-[11px] text-zinc-400">
            TTS上限
            <input
              type="number"
              min={1}
              max={500}
              className="studio-input w-20 py-1.5 font-mono text-xs"
              value={jimengMaxTts}
              onChange={(e) => setJimengMaxTts(Number(e.target.value) || 50)}
            />
          </label>
          <label className="inline-flex items-center gap-1 text-[11px] text-zinc-400">
            音乐上限
            <input
              type="number"
              min={1}
              max={1000}
              className="studio-input w-20 py-1.5 font-mono text-xs"
              value={jimengMaxMusic}
              onChange={(e) => setJimengMaxMusic(Number(e.target.value) || 100)}
            />
          </label>
          <button type="submit" disabled={jimengBusy} className="studio-btn-primary text-xs">
            {jimengBusy ? "检测中..." : "测试连接并启用"}
          </button>
        </form>
      </section>

      {/* SiliconFlow Qwen3-ASR-1.7B Quick Setup Card */}
      <section className="studio-card border-emerald-500/30 bg-[#14161b] p-4">
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div className="space-y-1">
            <div className="flex flex-wrap items-center gap-2">
              <Mic className="h-4 w-4 text-emerald-400" />
              <h2 className="text-sm font-semibold text-white">
                硅基流动 Qwen3-ASR-1.7B 快捷接入（ASR 质检）
              </h2>
              <span
                className={`rounded-full px-2 py-0.5 text-[10px] font-medium ${
                  siliconFlowAsr?.enabled && siliconFlowAsr?.has_api_key
                    ? "bg-emerald-500/15 text-emerald-300 ring-1 ring-emerald-500/30"
                    : "bg-amber-500/15 text-amber-300 ring-1 ring-amber-500/30"
                }`}
              >
                {siliconFlowAsr?.has_api_key
                  ? siliconFlowAsr.enabled
                    ? "已启用"
                    : "已填 Key"
                  : "待填 API Key"}
              </span>
            </div>
            <p className="text-xs text-zinc-400">
              调用 <code className="text-zinc-200">api.siliconflow.cn/v1/audio/transcriptions</code> 执行真实中文语音反查与字级 Diff 质检（标点容错 + 错字定位），密钥以 Fernet 加密存储。
            </p>
          </div>
        </div>
        <form onSubmit={handleSaveSiliconFlow} className="mt-3 flex flex-wrap items-center gap-2.5">
          <select
            aria-label="SiliconFlow ASR Model"
            className="studio-input w-56 text-xs"
            value={sfModel}
            onChange={(e) => setSfModel(e.target.value)}
          >
            <option value="Qwen/Qwen3-ASR-1.7B">Qwen/Qwen3-ASR-1.7B</option>
            <option value="FunAudioLLM/SenseVoiceSmall">FunAudioLLM/SenseVoiceSmall</option>
          </select>
          <div className="relative min-w-[240px] flex-1">
            <KeyRound className="pointer-events-none absolute left-3 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-zinc-500" />
            <input
              type="password"
              aria-label="SiliconFlow API Key"
              className="studio-input w-full !pl-9 text-xs"
              value={sfKeyInput}
              onChange={(e) => setSfKeyInput(e.target.value)}
              placeholder={
                siliconFlowAsr?.has_api_key
                  ? "已配置密钥（输入新的硅基流动 API Key 可覆盖更新）"
                  : "填入硅基流动 API Key (sk-...)..."
              }
            />
          </div>
          <button type="submit" disabled={sfBusy} className="studio-btn-primary text-xs">
            {sfBusy ? "保存中..." : "保存并启用 ASR 质检"}
          </button>
          {siliconFlowAsr && (
            <button
              type="button"
              onClick={() => void handleHealth(siliconFlowAsr)}
              className="studio-btn-secondary py-2 text-xs"
            >
              <CheckCircle2 className="h-3.5 w-3.5 text-emerald-400" />
              检测连接
            </button>
          )}
        </form>
      </section>

      {/* Lightweight CPU Audio Process Quick Setup Card */}
      <section className="studio-card border-cyan-500/30 bg-[#14161b] p-4">
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div className="space-y-1">
            <div className="flex flex-wrap items-center gap-2">
              <Cpu className="h-4 w-4 text-cyan-400" />
              <h2 className="text-sm font-semibold text-white">
                轻量 CPU 音频处理（降噪 / 人声清晰 / 轻量分轨）
              </h2>
              <span
                className={`rounded-full px-2 py-0.5 text-[10px] font-medium ${
                  cpuAudioProcess?.enabled && apStatus !== "unreachable" && apStatus !== "error"
                    ? "bg-emerald-500/15 text-emerald-300 ring-1 ring-emerald-500/30"
                    : "bg-amber-500/15 text-amber-300 ring-1 ring-amber-500/30"
                }`}
              >
                {cpuAudioProcess?.enabled ? (apStatus === "ok" ? "在线已启用" : "已启用") : "未启用"}
              </span>
            </div>
            <p className="text-xs text-zinc-400">
              宿主机零 GPU FFmpeg 独立服务（默认 <code className="text-zinc-200">:9106</code>），支持{" "}
              <code className="text-zinc-200">denoise</code>（自适应 FFT 降噪）、{" "}
              <code className="text-zinc-200">super_resolution</code>（SoX 48kHz 人声清晰修复）与{" "}
              <code className="text-zinc-200">stem_separation</code>（中置/侧边轻量分轨），输出 48kHz/24-bit WAV。
            </p>
          </div>
        </div>
        <form onSubmit={handleSaveAudioProcess} className="mt-3 flex flex-wrap items-center gap-2.5">
          <input
            aria-label="Audio Process Endpoint URL"
            className="studio-input min-w-[240px] flex-1 font-mono text-xs"
            value={apUrl}
            onChange={(e) => setApUrl(e.target.value)}
            placeholder="http://host.docker.internal:9106"
          />
          <input
            type="password"
            aria-label="Audio Process Token"
            className="studio-input w-44 text-xs"
            value={apToken}
            onChange={(e) => setApToken(e.target.value)}
            placeholder="Adapter Token (可选)"
          />
          <button type="submit" disabled={apBusy} className="studio-btn-primary text-xs">
            {apBusy ? "检测中..." : "保存并启用"}
          </button>
          {cpuAudioProcess && (
            <button
              type="button"
              onClick={() => void handleHealth(cpuAudioProcess)}
              className="studio-btn-secondary py-2 text-xs"
            >
              <CheckCircle2 className="h-3.5 w-3.5 text-emerald-400" />
              检测服务
            </button>
          )}
        </form>
      </section>

      {/* Capability Filter Tabs */}
      <div className="flex flex-wrap gap-2">
        {(Object.keys(CAP_LABELS) as Array<PluginCapability | "all">).map((cap) => (
          <button
            key={cap}
            type="button"
            onClick={() => setFilter(cap)}
            className={`rounded-full px-3.5 py-1.5 text-xs font-medium transition ${
              filter === cap
                ? "bg-studio-accent text-zinc-950"
                : "border border-studio-border bg-studio-panel text-zinc-300 hover:border-zinc-500"
            }`}
          >
            {CAP_LABELS[cap]}
          </button>
        ))}
      </div>

      {/* Plugin Cards */}
      <div className="grid gap-4 md:grid-cols-2 xl:grid-cols-3">
        {plugins.map((p) => {
          const isMm = isMiniMaxPreset(p);
          const isSf = isSiliconFlowPreset(p);
          const isAp = isAudioProcessPreset(p);
          const needsKey = (isMm || isSf) && !p.has_api_key;
          return (
            <div
              key={p.plugin_id}
              className={`studio-card flex flex-col justify-between p-4 ${
                isMm
                  ? "border-sky-500/35"
                  : isSf
                    ? "border-emerald-500/35"
                    : isAp
                      ? "border-cyan-500/35"
                      : ""
              }`}
            >
              <div>
                <div className="flex items-start justify-between gap-2">
                  <div className="flex items-center gap-2">
                    <PlugZap className="h-4 w-4 text-studio-accent" />
                    <h3 className="font-medium text-white">{p.name}</h3>
                  </div>
                  <button
                    type="button"
                    onClick={() => void handleToggle(p)}
                    className={`shrink-0 rounded-full px-2.5 py-0.5 text-[11px] font-medium ${
                      p.enabled
                        ? "bg-emerald-500/15 text-emerald-300 ring-1 ring-emerald-500/30"
                        : needsKey
                          ? "bg-amber-500/15 text-amber-300 ring-1 ring-amber-500/30"
                          : "bg-zinc-800 text-zinc-400"
                    }`}
                  >
                    {p.enabled ? "已启用" : needsKey ? "待填 API Key" : "已停用"}
                  </button>
                </div>
                <div className="mt-2 flex flex-wrap items-center gap-1.5 text-[11px]">
                  <span className="rounded bg-studio-surface px-2 py-0.5 font-mono text-studio-amber">
                    {p.capability}
                  </span>
                  <span className="rounded bg-studio-surface px-2 py-0.5 text-zinc-300">
                    {p.provider_type}
                  </span>
                  {isMm && (
                    <span className="rounded bg-sky-500/15 px-2 py-0.5 text-sky-300">
                      MiniMax M Plan
                    </span>
                  )}
                  {isSf && (
                    <span className="rounded bg-emerald-500/15 px-2 py-0.5 text-emerald-300">
                      硅基流动 ASR
                    </span>
                  )}
                  {isAp && (
                    <span className="rounded bg-cyan-500/15 px-2 py-0.5 text-cyan-300">
                      轻量 CPU FFmpeg
                    </span>
                  )}
                  {p.has_api_key && (
                    <span className="inline-flex items-center gap-1 rounded bg-emerald-500/15 px-2 py-0.5 text-emerald-300">
                      <KeyRound className="h-3 w-3" />
                      已配置密钥
                    </span>
                  )}
                </div>
                <div className="mt-3 space-y-1 text-xs text-zinc-400">
                  <div>
                    ID: <code className="text-zinc-300">{p.plugin_id}</code>
                  </div>
                  <div className="truncate">
                    Endpoint: <code className="text-zinc-300">{p.endpoint_url ?? "未配置"}</code>
                  </div>
                  {typeof p.extra_config?.["model"] === "string" && (
                    <div className="truncate">
                      模型: <code className="text-zinc-200">{p.extra_config["model"]}</code>
                      {typeof p.extra_config?.["default_voice_id"] === "string" && (
                        <>
                          {" "}· 默认音色: <code className="text-zinc-200">{p.extra_config["default_voice_id"]}</code>
                        </>
                      )}
                    </div>
                  )}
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
                {!isProtectedPreset(p) && (
                  <button
                    type="button"
                    onClick={() => void handleDelete(p.plugin_id)}
                    className="ml-auto rounded p-1.5 text-zinc-500 hover:bg-rose-500/20 hover:text-rose-300"
                    title="删除插件"
                  >
                    <Trash2 className="h-3.5 w-3.5" />
                  </button>
                )}
              </div>
            </div>
          );
        })}
      </div>

      {/* Test Output Inspector */}
      {testOutput && (
        <div className="studio-card p-4">
          <div className="mb-2 flex items-center justify-between">
            <span className="text-sm font-medium text-studio-accent">{testOutput.title}</span>
            <button
              type="button"
              onClick={() => setTestOutput(null)}
              className="text-zinc-400 hover:text-white"
            >
              <X className="h-4 w-4" />
            </button>
          </div>
          <pre className="max-h-72 overflow-auto rounded-lg bg-studio-bg p-3 font-mono text-xs text-zinc-300">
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
              <button type="button" onClick={() => setShowForm(false)} className="text-zinc-400 hover:text-white">
                <X className="h-5 w-5" />
              </button>
            </div>
            <div className="grid gap-3 sm:grid-cols-2">
              <label className="text-xs text-zinc-400">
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
              <label className="text-xs text-zinc-400">
                显示名称
                <input
                  className="studio-input mt-1 w-full"
                  value={name}
                  onChange={(e) => setName(e.target.value)}
                  placeholder="火山 Seed Audio 1.5"
                  required
                />
              </label>
              <label className="text-xs text-zinc-400">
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
              <label className="text-xs text-zinc-400">
                提供者类型
                <select
                  className="studio-input mt-1 w-full"
                  value={providerType}
                  onChange={(e) => setProviderType(e.target.value as PluginProviderType)}
                  disabled={Boolean(editing)}
                >
                  <option value="http">外部 HTTP 服务 (http)</option>
                </select>
              </label>
              <label className="text-xs text-zinc-400 sm:col-span-2">
                Endpoint URL
                <input
                  className="studio-input mt-1 w-full"
                  value={endpointUrl}
                  onChange={(e) => setEndpointUrl(e.target.value)}
                  placeholder="https://api.minimax.cn/v1/chat/completions"
                />
              </label>
              <label className="text-xs text-zinc-400">
                鉴权 Key（留空保持不变）
                <input
                  type="password"
                  className="studio-input mt-1 w-full"
                  value={apiKey}
                  onChange={(e) => setApiKey(e.target.value)}
                  placeholder="••••••••"
                />
              </label>
              <label className="text-xs text-zinc-400">
                鉴权 Header
                <input
                  className="studio-input mt-1 w-full"
                  value={authHeader}
                  onChange={(e) => setAuthHeader(e.target.value)}
                />
              </label>
              <label className="text-xs text-zinc-400">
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
              <label className="text-xs text-zinc-400">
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
              <label className="text-xs text-zinc-400 sm:col-span-2">
                扩展配置 JSON（MiniMax 可调 <code>model</code> / <code>default_voice_id</code> / <code>audio_format</code> / <code>language_boost</code>）
                <textarea
                  rows={6}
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
