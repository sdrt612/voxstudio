"use client";

import type { AssetKind, MediaAsset, MediaSearchHit } from "@voxstudio/contracts";
import {
  Download,
  FileAudio,
  Music,
  Search,
  ShieldCheck,
  Sparkles,
  Trash2,
  Upload,
} from "lucide-react";
import { useCallback, useEffect, useState } from "react";

import { MiniWaveformPlayer } from "@/components/audio/MiniWaveformPlayer";
import { api, mediaDownloadUrl } from "@/lib/api";

const KIND_LABELS: Partial<Record<AssetKind, string>> = {
  voice_master: "声音母带",
  dialogue_take: "对白 Take",
  bgm: "配乐 BGM",
  sfx: "音效 SFX",
  room_tone: "环境底噪",
  export_master: "混音成片",
};

export function AssetLibraryWorkspace() {
  const [tab, setTab] = useState<"voices" | "music" | "masters">("voices");
  const [assets, setAssets] = useState<MediaAsset[]>([]);
  const [searchQuery, setSearchQuery] = useState("");
  const [musicKind, setMusicKind] = useState<AssetKind | "all">("all");
  const [pluginHits, setPluginHits] = useState<MediaSearchHit[]>([]);
  const [searchPluginId, setSearchPluginId] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [uploading, setUploading] = useState(false);

  const [rightsEditing, setRightsEditing] = useState<MediaAsset | null>(null);
  const [licensor, setLicensor] = useState("");
  const [validUntil, setValidUntil] = useState("");
  const [allowedPrograms, setAllowedPrograms] = useState("audiobook,radio_drama,radio_program");
  const [rightsNotes, setRightsNotes] = useState("");

  const flash = (msg: string) => {
    setNotice(msg);
    window.setTimeout(() => setNotice(null), 3500);
  };

  const reloadVoices = useCallback(async () => {
    try {
      const list = await api.listMedia({ kind: "voice_master" });
      const takes = await api.listMedia({ kind: "dialogue_take" });
      setAssets([...list, ...takes]);
    } catch (err) {
      setError(err instanceof Error ? err.message : "加载声音资产失败");
    }
  }, []);

  const reloadMasters = useCallback(async () => {
    try {
      const list = await api.listMedia({ kind: "export_master" });
      setAssets(list);
    } catch (err) {
      setError(err instanceof Error ? err.message : "加载混音成片失败");
    }
  }, []);

  const runMusicSearch = useCallback(async () => {
    try {
      const kinds: AssetKind[] =
        musicKind === "all" ? ["bgm", "sfx", "room_tone"] : [musicKind];
      const res = await api.searchMediaUnified({
        query: searchQuery,
        kinds,
        limit: 20,
      });
      setAssets(res.local_assets);
      setPluginHits(res.plugin_hits);
      setSearchPluginId(res.plugin_id);
    } catch (err) {
      setError(err instanceof Error ? err.message : "检索曲库失败");
    }
  }, [musicKind, searchQuery]);

  useEffect(() => {
    setError(null);
    if (tab === "voices") {
      void reloadVoices();
    } else if (tab === "masters") {
      void reloadMasters();
    } else {
      void runMusicSearch();
    }
  }, [tab, reloadVoices, reloadMasters, runMusicSearch]);

  const handleUpload = async (e: React.ChangeEvent<HTMLInputElement>, targetKind: AssetKind) => {
    const file = e.target.files?.[0];
    if (!file) return;
    setUploading(true);
    setError(null);
    try {
      const form = new FormData();
      form.append("file", file);
      form.append("name", file.name.replace(/\.[^.]+$/, ""));
      form.append("kind", targetKind);
      await api.uploadMediaFile(form);
      flash(`已完成双流入库（48k/24bit + Opus + Peaks）：${file.name}`);
      if (tab === "voices") await reloadVoices();
      else await runMusicSearch();
    } catch (err) {
      setError(err instanceof Error ? err.message : "上传入库失败");
    } finally {
      setUploading(false);
      e.target.value = "";
    }
  };

  const handleGenerateMockVoice = async () => {
    setUploading(true);
    setError(null);
    try {
      const res = await api.invokePlugin("tts", {
        text: "声音资产库标准测试样音",
        target_duration_ms: 1600,
      });
      const b64 = String(res.result["audio_b64"] ?? "");
      if (!b64) throw new Error("Mock TTS 未返回音频数据");
      await api.ingestMediaBase64({
        name: `参考音色_${new Date().toLocaleTimeString()}`,
        kind: "voice_master",
        audio_b64: b64,
        voice_rights: {
          licensor: "内部测试音色",
          valid_from: new Date().toISOString(),
          valid_until: null,
          allowed_programs: ["audiobook", "radio_drama"],
          notes: "由内置 MockTTSPlugin 生成",
        },
      });
      flash("已生成并双流入库测试声音样音");
      await reloadVoices();
    } catch (err) {
      setError(err instanceof Error ? err.message : "生成失败");
    } finally {
      setUploading(false);
    }
  };

  const handleImportPluginHit = async (hit: MediaSearchHit) => {
    setUploading(true);
    setError(null);
    try {
      // For mock:// hits generate clean 48k/24bit demo audio via MockTTSPlugin so audition & render work immediately.
      const res = await api.invokePlugin("tts", {
        text: hit.title,
        emotion_tag: hit.kind === "room_tone" ? "whisper" : "calm",
        target_duration_ms: Math.min(3000, hit.duration_ms),
      });
      const b64 = String(res.result["audio_b64"] ?? "");
      await api.ingestMediaBase64({
        name: hit.title,
        kind: hit.kind,
        audio_b64: b64,
        copyright: hit.copyright,
      });
      flash(`已入库「${hit.title}」至本地媒资库`);
      await runMusicSearch();
    } catch (err) {
      setError(err instanceof Error ? err.message : "入库失败");
    } finally {
      setUploading(false);
    }
  };

  const openRights = (asset: MediaAsset) => {
    setRightsEditing(asset);
    setLicensor(asset.voice_rights?.licensor ?? "");
    setValidUntil(asset.voice_rights?.valid_until?.slice(0, 10) ?? "");
    setAllowedPrograms((asset.voice_rights?.allowed_programs ?? ["radio_drama"]).join(","));
    setRightsNotes(asset.voice_rights?.notes ?? "");
  };

  const saveRights = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!rightsEditing) return;
    try {
      await api.updateMedia(rightsEditing.media_asset_id, {
        voice_rights: {
          licensor: licensor.trim() || "未登记",
          valid_from: rightsEditing.voice_rights?.valid_from ?? new Date().toISOString(),
          valid_until: validUntil ? `${validUntil}T00:00:00Z` : null,
          allowed_programs: allowedPrograms
            .split(",")
            .map((s) => s.trim())
            .filter(Boolean),
          notes: rightsNotes.trim(),
        },
      });
      setRightsEditing(null);
      flash("声音确权元数据已保存");
      await reloadVoices();
    } catch (err) {
      setError(err instanceof Error ? err.message : "保存确权失败");
    }
  };

  const handleDelete = async (assetId: string) => {
    try {
      await api.deleteMedia(assetId);
      flash("已删除媒资");
      if (tab === "voices") await reloadVoices();
      else if (tab === "masters") await reloadMasters();
      else await runMusicSearch();
    } catch (err) {
      setError(err instanceof Error ? err.message : "删除失败");
    }
  };

  return (
    <div className="space-y-6">
      <div className="flex flex-wrap items-center justify-between gap-4">
        <div>
          <h1 className="text-2xl font-semibold tracking-tight text-white">声音与媒资资产库</h1>
          <p className="mt-1 text-sm text-slate-400">
            所有入库音频自动产出 48kHz/24-bit 母带、Opus 预览流与波形包络；支持声音确权与插件化曲库检索。
          </p>
        </div>
        {notice && (
          <div className="rounded-lg border border-emerald-500/40 bg-emerald-500/10 px-3 py-1.5 text-xs text-emerald-300">
            {notice}
          </div>
        )}
      </div>

      {error && (
        <div className="rounded-lg border border-rose-500/40 bg-rose-500/10 px-4 py-2.5 text-sm text-rose-200">
          {error}
        </div>
      )}

      {/* Tabs */}
      <div className="flex items-center gap-2 border-b border-studio-border pb-3">
        <button
          type="button"
          onClick={() => setTab("voices")}
          className={`inline-flex items-center gap-1.5 rounded-lg px-4 py-2 text-sm font-medium ${
            tab === "voices"
              ? "bg-studio-accent text-slate-950"
              : "bg-studio-panel text-slate-300 hover:bg-studio-surface"
          }`}
        >
          <ShieldCheck className="h-4 w-4" />
          声音资产与确权
        </button>
        <button
          type="button"
          onClick={() => setTab("music")}
          className={`inline-flex items-center gap-1.5 rounded-lg px-4 py-2 text-sm font-medium ${
            tab === "music"
              ? "bg-studio-accent text-slate-950"
              : "bg-studio-panel text-slate-300 hover:bg-studio-surface"
          }`}
        >
          <Music className="h-4 w-4" />
          曲库 / 音效 / 环境底噪
        </button>
        <button
          type="button"
          onClick={() => setTab("masters")}
          className={`inline-flex items-center gap-1.5 rounded-lg px-4 py-2 text-sm font-medium ${
            tab === "masters"
              ? "bg-studio-accent text-slate-950"
              : "bg-studio-panel text-slate-300 hover:bg-studio-surface"
          }`}
        >
          <FileAudio className="h-4 w-4" />
          混音成片
        </button>
      </div>

      {tab === "voices" ? (
        <div className="space-y-4">
          <div className="studio-card flex flex-wrap items-center gap-3 p-4">
            <label className="studio-btn-primary cursor-pointer">
              <Upload className="h-4 w-4" />
              <span>{uploading ? "入库处理中..." : "上传声音母带"}</span>
              <input
                type="file"
                accept="audio/*"
                className="hidden"
                disabled={uploading}
                onChange={(e) => void handleUpload(e, "voice_master")}
              />
            </label>
            <button
              type="button"
              onClick={() => void handleGenerateMockVoice()}
              disabled={uploading}
              className="studio-btn-secondary"
            >
              <Sparkles className="h-4 w-4 text-studio-amber" />
              <span>生成测试声音样音</span>
            </button>
          </div>

          <div className="grid gap-4 md:grid-cols-2">
            {assets.map((asset) => (
              <div key={asset.media_asset_id} className="studio-card space-y-3 p-4">
                <div className="flex items-start justify-between gap-2">
                  <div>
                    <div className="font-medium text-white">{asset.name}</div>
                    <div className="mt-1 flex flex-wrap gap-1.5 text-[11px] text-slate-400">
                      <span className="rounded bg-studio-surface px-1.5 py-0.5 text-studio-accent">
                        {KIND_LABELS[asset.kind] ?? asset.kind}
                      </span>
                      <span>{asset.sample_rate}Hz/{asset.bit_depth}bit</span>
                      {asset.lufs !== null && <span>{asset.lufs.toFixed(1)} LUFS</span>}
                    </div>
                  </div>
                  <div className="flex items-center gap-1">
                    <a
                      href={mediaDownloadUrl(asset.media_asset_id, "wav")}
                      download
                      title="下载 WAV 母带"
                      className="rounded p-1 text-slate-400 hover:bg-emerald-500/20 hover:text-emerald-300"
                    >
                      <Download className="h-3.5 w-3.5" />
                    </a>
                    <button
                      type="button"
                      onClick={() => void handleDelete(asset.media_asset_id)}
                      className="rounded p-1 text-slate-500 hover:bg-rose-500/20 hover:text-rose-300"
                    >
                      <Trash2 className="h-3.5 w-3.5" />
                    </button>
                  </div>
                </div>

                <MiniWaveformPlayer
                  assetId={asset.media_asset_id}
                  title={asset.name}
                  durationMs={asset.duration_ms}
                />

                <div className="flex items-center justify-between gap-2 text-[11px] text-zinc-400">
                  <span>音色可见范围：</span>
                  <select
                    className="rounded border border-[#2a2f3b] bg-[#101217] px-2 py-0.5 text-[10px] text-zinc-200 outline-none focus:border-sky-400"
                    defaultValue={String((asset as MediaAsset & { visibility?: string }).visibility ?? "group")}
                    onChange={(e) => {
                      const vis = e.target.value as "private" | "group" | "public";
                      void api
                        .updateMediaVisibility(asset.media_asset_id, { visibility: vis })
                        .then(() => setNotice(`已更新「${asset.name}」可见范围`));
                    }}
                  >
                    <option value="private">仅本人可用</option>
                    <option value="group">本组可用</option>
                    <option value="public">全站共享</option>
                  </select>
                </div>

                <div className="flex items-center justify-between border-t border-studio-border/60 pt-2 text-xs">
                  <div className="text-slate-400">
                    {asset.voice_rights ? (
                      <span>
                        授权方：<span className="text-emerald-300">{asset.voice_rights.licensor}</span>
                        {asset.voice_rights.valid_until &&
                          ` · 至 ${asset.voice_rights.valid_until.slice(0, 10)}`}
                      </span>
                    ) : (
                      <span className="text-amber-300">未登记声音确权信息</span>
                    )}
                  </div>
                  <button
                    type="button"
                    onClick={() => openRights(asset)}
                    className="text-studio-accent hover:underline"
                  >
                    确权管理
                  </button>
                </div>
              </div>
            ))}
          </div>
        </div>
      ) : tab === "masters" ? (
        <div className="space-y-4">
          <div className="studio-card flex flex-wrap items-center justify-between gap-3 p-4 text-xs text-slate-400">
            <span>共 {assets.length} 份已渲染广播级混音成片（48kHz / 24-bit 立体声母带 + Opus 预览流）。</span>
            <button
              type="button"
              onClick={() => void reloadMasters()}
              className="studio-btn-secondary py-1.5 text-xs"
            >
              刷新成片列表
            </button>
          </div>
          {assets.length === 0 ? (
            <div className="studio-card p-8 text-center text-sm text-slate-400">
              暂无已渲染的混音成片，请先在「多轨时间轴」点击右上角「渲染成片」。
            </div>
          ) : (
            <div className="grid gap-4 md:grid-cols-2">
              {assets.map((asset) => (
                <div key={asset.media_asset_id} className="studio-card space-y-3 p-4">
                  <div className="flex items-start justify-between gap-2">
                    <div className="min-w-0">
                      <div className="truncate font-medium text-white">{asset.name}</div>
                      <div className="mt-1 flex flex-wrap gap-1.5 text-[11px] text-slate-400">
                        <span className="rounded bg-emerald-500/15 px-1.5 py-0.5 text-emerald-300">
                          {KIND_LABELS[asset.kind] ?? asset.kind}
                        </span>
                        <span>{asset.sample_rate}Hz/{asset.bit_depth}bit</span>
                        {asset.lufs !== null && <span>{asset.lufs.toFixed(1)} LUFS</span>}
                        {asset.true_peak_dbtp !== null && (
                          <span>{asset.true_peak_dbtp.toFixed(1)} dBTP</span>
                        )}
                      </div>
                      <div className="mt-1 font-mono text-[10px] text-slate-500">
                        {asset.media_asset_id} · {new Date(asset.created_at).toLocaleString("zh-CN")}
                      </div>
                    </div>
                    <button
                      type="button"
                      onClick={() => void handleDelete(asset.media_asset_id)}
                      className="rounded p-1 text-slate-500 hover:bg-rose-500/20 hover:text-rose-300"
                      title="删除成片"
                    >
                      <Trash2 className="h-3.5 w-3.5" />
                    </button>
                  </div>

                  <MiniWaveformPlayer
                    assetId={asset.media_asset_id}
                    title={asset.name}
                    durationMs={asset.duration_ms}
                  />

                  <div className="flex flex-wrap items-center gap-2 border-t border-studio-border/60 pt-2.5">
                    <a
                      href={mediaDownloadUrl(asset.media_asset_id, "wav")}
                      download
                      className="studio-btn-primary inline-flex items-center gap-1.5 px-3 py-1.5 text-xs"
                    >
                      <Download className="h-3.5 w-3.5" />
                      下载 WAV 母带
                    </a>
                    {asset.preview_s3_key && (
                      <a
                        href={mediaDownloadUrl(asset.media_asset_id, "opus")}
                        download
                        className="studio-btn-secondary inline-flex items-center gap-1.5 px-3 py-1.5 text-xs"
                      >
                        <Download className="h-3.5 w-3.5" />
                        Opus
                      </a>
                    )}
                  </div>
                </div>
              ))}
            </div>
          )}
        </div>
      ) : (
        <div className="space-y-5">
          <div className="studio-card flex flex-wrap items-center gap-3 p-4">
            <div className="relative min-w-60 flex-1">
              <Search className="absolute left-3 top-2.5 h-4 w-4 text-slate-500" />
              <input
                className="studio-input w-full pl-9"
                placeholder="输入场景或情绪搜索（如：海浪、雨声、悬疑、温暖）..."
                value={searchQuery}
                onChange={(e) => setSearchQuery(e.target.value)}
                onKeyDown={(e) => e.key === "Enter" && void runMusicSearch()}
              />
            </div>
            <select
              className="studio-input"
              value={musicKind}
              onChange={(e) => setMusicKind(e.target.value as AssetKind | "all")}
            >
              <option value="all">全部类型</option>
              <option value="bgm">配乐 BGM</option>
              <option value="sfx">音效 SFX</option>
              <option value="room_tone">环境底噪</option>
            </select>
            <button type="button" onClick={() => void runMusicSearch()} className="studio-btn-primary">
              检索
            </button>
            <label className="studio-btn-secondary cursor-pointer">
              <Upload className="h-4 w-4" />
              <span>上传入库</span>
              <input
                type="file"
                accept="audio/*"
                className="hidden"
                disabled={uploading}
                onChange={(e) =>
                  void handleUpload(e, musicKind === "all" ? "sfx" : musicKind)
                }
              />
            </label>
          </div>

          <section>
            <h3 className="mb-3 text-sm font-medium text-slate-300">
              本地媒资库结果 ({assets.length})
            </h3>
            <div className="grid gap-3 md:grid-cols-2">
              {assets.map((asset) => (
                <div key={asset.media_asset_id} className="studio-card space-y-2.5 p-4">
                  <div className="flex items-center justify-between gap-2">
                    <span className="truncate font-medium text-white">{asset.name}</span>
                    <div className="flex shrink-0 items-center gap-1.5">
                      <span className="rounded bg-studio-surface px-2 py-0.5 text-[11px] text-studio-amber">
                        {KIND_LABELS[asset.kind] ?? asset.kind}
                      </span>
                      <a
                        href={mediaDownloadUrl(asset.media_asset_id, "wav")}
                        download
                        title="下载 WAV"
                        className="rounded p-1 text-slate-400 hover:bg-emerald-500/20 hover:text-emerald-300"
                      >
                        <Download className="h-3.5 w-3.5" />
                      </a>
                    </div>
                  </div>
                  <MiniWaveformPlayer
                    assetId={asset.media_asset_id}
                    title={asset.name}
                    durationMs={asset.duration_ms}
                  />
                  {asset.copyright && (
                    <div className="text-[11px] text-slate-400">
                      版权：{asset.copyright.license_type} · {asset.copyright.source}
                    </div>
                  )}
                </div>
              ))}
            </div>
          </section>

          <section>
            <h3 className="mb-3 text-sm font-medium text-slate-300">
              插件检索结果 ({pluginHits.length}){" "}
              {searchPluginId && (
                <span className="ml-1 font-mono text-xs text-studio-accent">
                  via {searchPluginId}
                </span>
              )}
            </h3>
            <div className="grid gap-3 md:grid-cols-2">
              {pluginHits.map((hit) => (
                <div
                  key={hit.asset_id}
                  className="studio-card flex items-center justify-between gap-3 p-4"
                >
                  <div className="min-w-0">
                    <div className="truncate font-medium text-white">{hit.title}</div>
                    <div className="mt-1 flex flex-wrap gap-1.5 text-[11px] text-slate-400">
                      <span className="rounded bg-studio-surface px-1.5 py-0.5 text-studio-accent">
                        {KIND_LABELS[hit.kind] ?? hit.kind}
                      </span>
                      <span>{(hit.duration_ms / 1000).toFixed(0)}s</span>
                      <span className="text-emerald-300">{hit.copyright.license_type}</span>
                    </div>
                  </div>
                  <button
                    type="button"
                    disabled={uploading}
                    onClick={() => void handleImportPluginHit(hit)}
                    className="studio-btn-secondary shrink-0 py-1.5 text-xs"
                  >
                    <Download className="h-3.5 w-3.5" />
                    入库
                  </button>
                </div>
              ))}
            </div>
          </section>
        </div>
      )}

      {/* Voice Rights Modal */}
      {rightsEditing && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/70 p-4 backdrop-blur-sm">
          <form onSubmit={saveRights} className="studio-card w-full max-w-md space-y-3 p-6">
            <h2 className="text-lg font-semibold text-white">
              声音确权管理：{rightsEditing.name}
            </h2>
            <label className="block text-xs text-slate-400">
              授权人 / 机构
              <input
                className="studio-input mt-1 w-full"
                value={licensor}
                onChange={(e) => setLicensor(e.target.value)}
                required
              />
            </label>
            <label className="block text-xs text-slate-400">
              授权截止日期
              <input
                type="date"
                className="studio-input mt-1 w-full"
                value={validUntil}
                onChange={(e) => setValidUntil(e.target.value)}
              />
            </label>
            <label className="block text-xs text-slate-400">
              适用栏目（逗号分隔）
              <input
                className="studio-input mt-1 w-full"
                value={allowedPrograms}
                onChange={(e) => setAllowedPrograms(e.target.value)}
              />
            </label>
            <label className="block text-xs text-slate-400">
              备注
              <textarea
                rows={3}
                className="studio-input mt-1 w-full"
                value={rightsNotes}
                onChange={(e) => setRightsNotes(e.target.value)}
              />
            </label>
            <div className="flex justify-end gap-2 pt-2">
              <button
                type="button"
                onClick={() => setRightsEditing(null)}
                className="studio-btn-secondary"
              >
                取消
              </button>
              <button type="submit" className="studio-btn-primary">
                保存确权
              </button>
            </div>
          </form>
        </div>
      )}
    </div>
  );
}
