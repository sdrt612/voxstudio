"use client";

import type { AssetContentTags, AssetKind, MediaAsset, MediaSearchHit } from "@voxstudio/contracts";
import {
  ChevronLeft,
  ChevronRight,
  Download,
  FileAudio,
  Music,
  Search,
  ShieldCheck,
  Tag,
  Trash2,
  Upload,
  X,
} from "lucide-react";
import { useCallback, useEffect, useMemo, useState } from "react";

import { MiniWaveformPlayer } from "@/components/audio/MiniWaveformPlayer";
import { api, mediaDownloadUrl } from "@/lib/api";

const PAGE_SIZE = 24;

const KIND_LABELS: Partial<Record<AssetKind, string>> = {
  voice_master: "声音母带",
  dialogue_take: "对白 Take",
  bgm: "配乐 BGM",
  sfx: "音效 SFX",
  room_tone: "环境底噪",
  export_master: "混音成片",
};

function parseCsvList(raw: string): string[] {
  return raw
    .split(/[,，、\s]+/)
    .map((s) => s.trim())
    .filter(Boolean);
}

function ContentTagsView({
  asset,
  onClickTag,
  onEditTags,
}: {
  asset: MediaAsset;
  onClickTag: (tag: string) => void;
  onEditTags: (asset: MediaAsset) => void;
}) {
  const ct = asset.content_tags;
  const allChips = [
    ...(ct?.moods ?? []),
    ...(ct?.scenes ?? []),
    ...(ct?.instruments_or_elements ?? []),
    ...(ct?.keywords ?? []),
  ];
  const uniqueChips = Array.from(new Set(allChips)).slice(0, 8);
  return (
    <div className="space-y-1.5 rounded-lg border border-studio-border/60 bg-[#0d1016] px-2.5 py-2 text-[11px]">
      <div className="flex items-start justify-between gap-2">
        <div className="min-w-0 text-zinc-300">
          <span className="line-clamp-1">{ct?.summary || asset.name}</span>
        </div>
        <button
          type="button"
          onClick={() => onEditTags(asset)}
          className="inline-flex shrink-0 items-center gap-1 rounded px-1.5 py-0.5 text-[10px] text-sky-300 hover:bg-sky-500/15"
          aria-label={`编辑标签 ${asset.name}`}
          title="编辑内容标签"
        >
          <Tag className="h-3 w-3" />
          编辑标签
        </button>
      </div>
      <div className="flex flex-wrap items-center gap-1">
        {ct?.reusable !== false && (
          <span className="rounded bg-emerald-500/15 px-1.5 py-0.5 text-[9px] font-medium text-emerald-300">
            可复用
          </span>
        )}
        {ct?.source_engine && (
          <span className="rounded bg-[#1a202c] px-1.5 py-0.5 font-mono text-[9px] text-zinc-400">
            {ct.source_engine}
          </span>
        )}
        {uniqueChips.map((chip) => (
          <button
            key={chip}
            type="button"
            onClick={() => onClickTag(chip)}
            className="rounded bg-sky-500/12 px-1.5 py-0.5 text-[10px] text-sky-200 transition hover:bg-sky-500/25"
            title={`按标签「${chip}」筛选`}
          >
            #{chip}
          </button>
        ))}
        {uniqueChips.length === 0 && (
          <span className="text-[10px] text-zinc-500">暂无内容标签，点击右侧补充以便跨项目复用</span>
        )}
      </div>
    </div>
  );
}

export function AssetLibraryWorkspace() {
  const [tab, setTab] = useState<"voices" | "music" | "masters">("voices");
  const [assets, setAssets] = useState<MediaAsset[]>([]);
  const [searchQuery, setSearchQuery] = useState("");
  const [musicKind, setMusicKind] = useState<AssetKind | "all">("all");
  const [selectedTag, setSelectedTag] = useState<string>("");
  const [reusableOnly, setReusableOnly] = useState(false);
  const [tagSummary, setTagSummary] = useState<Array<{ tag: string; count: number }>>([]);
  const [page, setPage] = useState(1);

  const [pluginHits, setPluginHits] = useState<MediaSearchHit[]>([]);
  const [searchPluginId, setSearchPluginId] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [uploading, setUploading] = useState(false);

  // Upload Asset Modal (enforces explicit purpose + rich content tags)
  const [uploadModalOpen, setUploadModalOpen] = useState(false);
  const [uploadFile, setUploadFile] = useState<File | null>(null);
  const [uploadName, setUploadName] = useState("");
  const [uploadKind, setUploadKind] = useState<AssetKind>("sfx");
  const [uploadSummary, setUploadSummary] = useState("");
  const [uploadTags, setUploadTags] = useState("");
  const [uploadMoods, setUploadMoods] = useState("");
  const [uploadScenes, setUploadScenes] = useState("");
  const [uploadReusable, setUploadReusable] = useState(true);

  // Edit Tags Modal
  const [tagsEditing, setTagsEditing] = useState<MediaAsset | null>(null);
  const [editSummary, setEditSummary] = useState("");
  const [editTags, setEditTags] = useState("");
  const [editMoods, setEditMoods] = useState("");
  const [editScenes, setEditScenes] = useState("");
  const [editUsageHints, setEditUsageHints] = useState("");
  const [editReusable, setEditReusable] = useState(true);

  // Voice Rights Modal
  const [rightsEditing, setRightsEditing] = useState<MediaAsset | null>(null);
  const [licensor, setLicensor] = useState("");
  const [validUntil, setValidUntil] = useState("");
  const [allowedPrograms, setAllowedPrograms] = useState("audiobook,radio_drama,radio_program");
  const [allowAiCloning, setAllowAiCloning] = useState(true);
  const [licenseDocRef, setLicenseDocRef] = useState("");
  const [rightsNotes, setRightsNotes] = useState("");

  // Styled Delete Modal
  const [deleteTarget, setDeleteTarget] = useState<MediaAsset | null>(null);

  const flash = (msg: string) => {
    setNotice(msg);
    window.setTimeout(() => setNotice(null), 3500);
  };

  useEffect(() => {
    const onKey = (ev: KeyboardEvent) => {
      if (ev.key === "Escape") {
        setUploadModalOpen(false);
        setTagsEditing(null);
        setRightsEditing(null);
        setDeleteTarget(null);
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);

  const refreshTags = useCallback(async () => {
    try {
      const s = await api.listMediaTagsSummary({
        reusable_only: reusableOnly || undefined,
      });
      setTagSummary([...(s.tags ?? []).slice(0, 14), ...(s.moods ?? []).slice(0, 6)]);
    } catch {
      // ignore tag summary error
    }
  }, [reusableOnly]);

  const reloadVoices = useCallback(async () => {
    try {
      const [voices, takes] = await Promise.all([
        api.listMedia({
          kind: "voice_master",
          tag: selectedTag || undefined,
          reusable_only: reusableOnly || undefined,
          q: searchQuery || undefined,
          limit: 500,
        }),
        api.listMedia({
          kind: "dialogue_take",
          tag: selectedTag || undefined,
          reusable_only: reusableOnly || undefined,
          q: searchQuery || undefined,
          limit: 500,
        }),
      ]);
      setAssets([...voices, ...takes]);
      setPage(1);
    } catch (err) {
      setError(err instanceof Error ? err.message : "加载声音资产失败");
    }
  }, [selectedTag, reusableOnly, searchQuery]);

  const reloadMasters = useCallback(async () => {
    try {
      const list = await api.listMedia({
        kind: "export_master",
        tag: selectedTag || undefined,
        q: searchQuery || undefined,
        limit: 500,
      });
      setAssets(list);
      setPage(1);
    } catch (err) {
      setError(err instanceof Error ? err.message : "加载混音成片失败");
    }
  }, [selectedTag, searchQuery]);

  const runMusicSearch = useCallback(async () => {
    try {
      const kinds: AssetKind[] =
        musicKind === "all" ? ["bgm", "sfx", "room_tone"] : [musicKind];
      if (selectedTag || reusableOnly) {
        const lists = await Promise.all(
          kinds.map((k) =>
            api.listMedia({
              kind: k,
              tag: selectedTag || undefined,
              reusable_only: reusableOnly || undefined,
              q: searchQuery || undefined,
              limit: 200,
            }),
          ),
        );
        setAssets(lists.flat());
        setPluginHits([]);
        setSearchPluginId(null);
      } else {
        const res = await api.searchMediaUnified({
          query: searchQuery,
          kinds,
          limit: 100,
        });
        setAssets(res.local_assets);
        setPluginHits(res.plugin_hits);
        setSearchPluginId(res.plugin_id);
      }
      setPage(1);
    } catch (err) {
      setError(err instanceof Error ? err.message : "检索曲库失败");
    }
  }, [musicKind, searchQuery, selectedTag, reusableOnly]);

  const reloadCurrentTab = useCallback(async () => {
    await refreshTags();
    if (tab === "voices") await reloadVoices();
    else if (tab === "masters") await reloadMasters();
    else await runMusicSearch();
  }, [tab, refreshTags, reloadVoices, reloadMasters, runMusicSearch]);

  useEffect(() => {
    setError(null);
    void reloadCurrentTab();
  }, [reloadCurrentTab]);

  const totalPages = Math.max(1, Math.ceil(assets.length / PAGE_SIZE));
  const pagedAssets = useMemo(
    () => assets.slice((page - 1) * PAGE_SIZE, page * PAGE_SIZE),
    [assets, page],
  );

  const openUploadModal = (defaultKind: AssetKind) => {
    setUploadFile(null);
    setUploadName("");
    setUploadKind(defaultKind);
    setUploadSummary("");
    setUploadTags("");
    setUploadMoods("");
    setUploadScenes("");
    setUploadReusable(defaultKind !== "dialogue_take" && defaultKind !== "export_master");
    setUploadModalOpen(true);
  };

  const handleUploadSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!uploadFile) {
      setError("请选择需要上传的音频文件");
      return;
    }
    setUploading(true);
    setError(null);
    try {
      const form = new FormData();
      form.append("file", uploadFile);
      form.append("name", uploadName.trim() || uploadFile.name.replace(/\.[^.]+$/, ""));
      form.append("kind", uploadKind);
      form.append("summary", uploadSummary.trim());
      form.append("tags", uploadTags.trim());
      form.append("moods", uploadMoods.trim());
      form.append("scenes", uploadScenes.trim());
      form.append("reusable", uploadReusable ? "true" : "false");
      form.append("source_engine", "upload");
      await api.uploadMediaFile(form);
      setUploadModalOpen(false);
      flash(`已完成双流入库并自动生成内容标签：${uploadName.trim() || uploadFile.name}`);
      await reloadCurrentTab();
    } catch (err) {
      setError(err instanceof Error ? err.message : "上传入库失败");
    } finally {
      setUploading(false);
    }
  };

  const openTagsEditor = (asset: MediaAsset) => {
    const ct = asset.content_tags;
    setTagsEditing(asset);
    setEditSummary(ct?.summary ?? "");
    setEditTags(
      Array.from(new Set([...(ct?.instruments_or_elements ?? []), ...(ct?.keywords ?? [])])).join(", "),
    );
    setEditMoods((ct?.moods ?? []).join(", "));
    setEditScenes((ct?.scenes ?? []).join(", "));
    setEditUsageHints((ct?.usage_hints ?? []).join(", "));
    setEditReusable(ct?.reusable ?? true);
  };

  const saveTags = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!tagsEditing) return;
    setError(null);
    try {
      const parsedTags = parseCsvList(editTags);
      const nextTags: AssetContentTags = {
        summary: editSummary.trim(),
        category: tagsEditing.content_tags?.category ?? "",
        moods: parseCsvList(editMoods),
        scenes: parseCsvList(editScenes),
        characters: tagsEditing.content_tags?.characters ?? [],
        instruments_or_elements: tagsEditing.content_tags?.instruments_or_elements ?? parsedTags,
        usage_hints: parseCsvList(editUsageHints),
        source_engine: tagsEditing.content_tags?.source_engine ?? "",
        language: tagsEditing.content_tags?.language ?? "zh",
        keywords: parsedTags,
        reusable: editReusable,
      };
      await api.updateMedia(tagsEditing.media_asset_id, { content_tags: nextTags });
      setTagsEditing(null);
      flash("内容标签已保存并同步语义检索索引");
      await reloadCurrentTab();
    } catch (err) {
      setError(err instanceof Error ? err.message : "保存标签失败");
    }
  };

  const openRights = (asset: MediaAsset) => {
    setRightsEditing(asset);
    setLicensor(asset.voice_rights?.licensor ?? "");
    setValidUntil(asset.voice_rights?.valid_until?.slice(0, 10) ?? "");
    setAllowedPrograms((asset.voice_rights?.allowed_programs ?? ["radio_drama"]).join(","));
    setAllowAiCloning(asset.voice_rights?.allow_ai_cloning ?? true);
    setLicenseDocRef(asset.voice_rights?.license_doc_ref ?? "");
    setRightsNotes(asset.voice_rights?.notes ?? "");
  };

  const saveRights = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!rightsEditing) return;
    if (!licensor.trim()) {
      setError("请填写授权人 / 机构名称");
      return;
    }
    try {
      await api.updateMedia(rightsEditing.media_asset_id, {
        voice_rights: {
          licensor: licensor.trim(),
          valid_from: rightsEditing.voice_rights?.valid_from ?? new Date().toISOString(),
          valid_until: validUntil ? `${validUntil}T00:00:00Z` : null,
          allowed_programs: allowedPrograms
            .split(",")
            .map((s) => s.trim())
            .filter(Boolean),
          allow_ai_cloning: allowAiCloning,
          license_doc_ref: licenseDocRef.trim(),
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

  const confirmDelete = async () => {
    if (!deleteTarget) return;
    const target = deleteTarget;
    setDeleteTarget(null);
    try {
      await api.deleteMedia(target.media_asset_id);
      flash(`已删除素材「${target.name}」`);
      await reloadCurrentTab();
    } catch (err) {
      setError(err instanceof Error ? err.message : "删除失败");
    }
  };

  return (
    <div className="space-y-5">
      <div className="flex flex-wrap items-center justify-between gap-4">
        <div>
          <h1 className="text-2xl font-semibold tracking-tight text-white">声音与媒资资产库</h1>
          <p className="mt-1 text-sm text-slate-400">
            所有上传或生成素材自动提取结构化内容标签（情绪 / 场景 / 用途），支持跨项目一键检索复用；内置 Mock 素材已彻底清理。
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
      <div className="flex flex-wrap items-center justify-between gap-3 border-b border-studio-border pb-3">
        <div className="flex items-center gap-2">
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

        <button
          type="button"
          onClick={() => openUploadModal(tab === "voices" ? "voice_master" : musicKind === "all" ? "sfx" : musicKind)}
          className="studio-btn-primary text-xs"
        >
          <Upload className="h-4 w-4" />
          上传音频并打标签
        </button>
      </div>

      {/* Cross-Project Tag Filter Bar */}
      <div className="studio-card flex flex-wrap items-center gap-2 p-3 text-xs">
        <div className="relative min-w-52 flex-1">
          <Search className="absolute left-3 top-2 h-3.5 w-3.5 text-slate-500" />
          <input
            className="studio-input h-8 w-full pl-8 text-xs"
            placeholder="搜索素材名称、摘要、台词或内容标签..."
            value={searchQuery}
            onChange={(e) => setSearchQuery(e.target.value)}
            onKeyDown={(e) => e.key === "Enter" && void reloadCurrentTab()}
          />
        </div>
        {tab === "music" && (
          <select
            className="studio-input h-8 text-xs"
            value={musicKind}
            onChange={(e) => setMusicKind(e.target.value as AssetKind | "all")}
          >
            <option value="all">全部类型</option>
            <option value="bgm">配乐 BGM</option>
            <option value="sfx">音效 SFX</option>
            <option value="room_tone">环境底噪</option>
          </select>
        )}
        <label className="inline-flex cursor-pointer items-center gap-1.5 rounded-lg border border-studio-border bg-studio-bg px-2.5 py-1.5 text-[11px] text-slate-300">
          <input
            type="checkbox"
            checked={reusableOnly}
            onChange={(e) => setReusableOnly(e.target.checked)}
            className="accent-emerald-400"
          />
          仅看可跨项目复用
        </label>
        <button type="button" onClick={() => void reloadCurrentTab()} className="studio-btn-secondary h-8 py-0 text-xs">
          筛选
        </button>

        {tagSummary.length > 0 && (
          <div className="flex w-full flex-wrap items-center gap-1.5 border-t border-studio-border/50 pt-2">
            <span className="text-[10px] text-zinc-500">热门标签：</span>
            {selectedTag && (
              <button
                type="button"
                onClick={() => setSelectedTag("")}
                className="inline-flex items-center gap-1 rounded-full bg-rose-500/20 px-2 py-0.5 text-[10px] text-rose-200 hover:bg-rose-500/30"
              >
                清除 #{selectedTag}
                <X className="h-2.5 w-2.5" />
              </button>
            )}
            {Array.from(new Map(tagSummary.map((item) => [item.tag, item])).values())
              .slice(0, 16)
              .map((item) => (
                <button
                  key={item.tag}
                  type="button"
                  onClick={() => setSelectedTag((prev) => (prev === item.tag ? "" : item.tag))}
                  className={`rounded-full px-2 py-0.5 text-[10px] transition ${
                    selectedTag === item.tag
                      ? "bg-sky-500 text-slate-950 font-medium"
                      : "bg-[#1a202c] text-zinc-300 hover:bg-[#242c3c]"
                  }`}
                >
                  #{item.tag} <span className="opacity-60">{item.count}</span>
                </button>
              ))}
          </div>
        )}
      </div>

      {/* Asset Grid (paginated 24 per page — kills 106-peaks storm!) */}
      <div className="space-y-4">
        <div className="flex items-center justify-between text-xs text-slate-400">
          <span>
            共 <strong className="text-white">{assets.length}</strong> 条真实素材
            {totalPages > 1 ? ` · 第 ${page} / ${totalPages} 页（波形按需懒加载）` : ""}
          </span>
          {totalPages > 1 && (
            <div className="flex items-center gap-1.5">
              <button
                type="button"
                disabled={page <= 1}
                onClick={() => setPage((p) => Math.max(1, p - 1))}
                className="inline-flex h-7 items-center gap-1 rounded border border-studio-border bg-studio-panel px-2 text-xs disabled:opacity-40"
              >
                <ChevronLeft className="h-3.5 w-3.5" /> 上一页
              </button>
              <button
                type="button"
                disabled={page >= totalPages}
                onClick={() => setPage((p) => Math.min(totalPages, p + 1))}
                className="inline-flex h-7 items-center gap-1 rounded border border-studio-border bg-studio-panel px-2 text-xs disabled:opacity-40"
              >
                下一页 <ChevronRight className="h-3.5 w-3.5" />
              </button>
            </div>
          )}
        </div>

        {pagedAssets.length === 0 ? (
          <div className="studio-card p-10 text-center text-sm text-slate-400">
            当前筛选条件下暂无素材。你可以点击右上角「上传音频并打标签」入库真实素材。
          </div>
        ) : (
          <div className="grid gap-4 md:grid-cols-2">
            {pagedAssets.map((asset) => (
              <div key={asset.media_asset_id} className="studio-card space-y-3 p-4">
                <div className="flex items-start justify-between gap-2">
                  <div className="min-w-0">
                    <div className="truncate font-medium text-white" title={asset.name}>
                      {asset.name}
                    </div>
                    <div className="mt-1 flex flex-wrap gap-1.5 text-[11px] text-slate-400">
                      <span className="rounded bg-studio-surface px-1.5 py-0.5 text-studio-accent">
                        {KIND_LABELS[asset.kind] ?? asset.kind}
                      </span>
                      <span>
                        {asset.sample_rate}Hz/{asset.bit_depth}bit
                      </span>
                      {asset.lufs !== null && <span>{asset.lufs.toFixed(1)} LUFS</span>}
                      {asset.true_peak_dbtp !== null && tab === "masters" && (
                        <span>{asset.true_peak_dbtp.toFixed(1)} dBTP</span>
                      )}
                    </div>
                  </div>
                  <div className="flex shrink-0 items-center gap-1">
                    <a
                      href={mediaDownloadUrl(asset.media_asset_id, "wav")}
                      download
                      aria-label={`下载 ${asset.name} WAV 母带`}
                      title="下载 WAV 母带"
                      className="rounded p-1 text-slate-400 hover:bg-emerald-500/20 hover:text-emerald-300"
                    >
                      <Download className="h-3.5 w-3.5" />
                    </a>
                    <button
                      type="button"
                      onClick={() => setDeleteTarget(asset)}
                      aria-label="删除素材"
                      title="删除素材"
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

                <ContentTagsView
                  asset={asset}
                  onClickTag={(tag) => setSelectedTag(tag)}
                  onEditTags={openTagsEditor}
                />

                {tab === "voices" && (
                  <>
                    <div className="flex items-center justify-between gap-2 text-[11px] text-zinc-400">
                      <span>音色可见范围：</span>
                      <select
                        aria-label={`设置 ${asset.name} 可见范围`}
                        className="rounded border border-[#2a2f3b] bg-[#101217] px-2 py-0.5 text-[10px] text-zinc-200 outline-none focus:border-sky-400"
                        defaultValue={String((asset as MediaAsset & { visibility?: string }).visibility ?? "group")}
                        onChange={(e) => {
                          const vis = e.target.value as "private" | "group" | "public";
                          void api
                            .updateMediaVisibility(asset.media_asset_id, { visibility: vis })
                            .then(() => flash(`已更新「${asset.name}」可见范围`));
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
                            {asset.voice_rights.allow_ai_cloning === false && (
                              <span className="ml-1.5 rounded bg-rose-500/20 px-1 py-0.5 text-[10px] text-rose-200">
                                禁AI克隆
                              </span>
                            )}
                          </span>
                        ) : (
                          <span className="text-amber-300">⚠️ 未登记声音确权信息</span>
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
                  </>
                )}
              </div>
            ))}
          </div>
        )}

        {tab === "music" && pluginHits.length > 0 && (
          <section className="space-y-3 pt-2">
            <h3 className="text-sm font-medium text-slate-300">
              外部插件检索结果 ({pluginHits.length}){" "}
              {searchPluginId && (
                <span className="ml-1 font-mono text-xs text-studio-accent">via {searchPluginId}</span>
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
                </div>
              ))}
            </div>
          </section>
        )}
      </div>

      {/* Upload Asset Modal */}
      {uploadModalOpen && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center bg-black/75 p-4 backdrop-blur-sm"
          onClick={() => setUploadModalOpen(false)}
        >
          <form
            onSubmit={handleUploadSubmit}
            onClick={(e) => e.stopPropagation()}
            className="studio-card w-full max-w-lg space-y-3 p-6"
          >
            <div className="flex items-center justify-between">
              <h2 className="text-lg font-semibold text-white">上传音频素材并登记内容标签</h2>
              <button
                type="button"
                aria-label="关闭弹窗"
                onClick={() => setUploadModalOpen(false)}
                className="text-zinc-400 hover:text-white"
              >
                <X className="h-4 w-4" />
              </button>
            </div>
            <label className="block text-xs text-slate-300">
              选择音频文件 <span className="text-rose-400">*</span>
              <input
                type="file"
                accept="audio/*"
                required
                className="studio-input mt-1 w-full text-xs"
                onChange={(e) => {
                  const f = e.target.files?.[0] ?? null;
                  setUploadFile(f);
                  if (f && !uploadName.trim()) {
                    setUploadName(f.name.replace(/\.[^.]+$/, ""));
                  }
                }}
              />
            </label>
            <div className="grid gap-3 sm:grid-cols-2">
              <label className="block text-xs text-slate-300">
                素材用途 / 分类 <span className="text-rose-400">*</span>
                <select
                  required
                  className="studio-input mt-1 w-full text-xs"
                  value={uploadKind}
                  onChange={(e) => {
                    const k = e.target.value as AssetKind;
                    setUploadKind(k);
                    setUploadReusable(k !== "dialogue_take" && k !== "export_master");
                  }}
                >
                  <option value="voice_master">声音母带（参考音色）</option>
                  <option value="bgm">配乐 BGM</option>
                  <option value="sfx">音效 SFX / 片花</option>
                  <option value="room_tone">环境底噪 Room Tone</option>
                </select>
              </label>
              <label className="block text-xs text-slate-300">
                展示名称
                <input
                  className="studio-input mt-1 w-full text-xs"
                  placeholder="如：暴雨敲玻璃天窗"
                  value={uploadName}
                  onChange={(e) => setUploadName(e.target.value)}
                />
              </label>
            </div>
            <label className="block text-xs text-slate-300">
              内容摘要（便于其他项目快速辨识）
              <input
                className="studio-input mt-1 w-full text-xs"
                placeholder="如：深夜老街持续暴雨，适合悬疑/民国剧场次铺底"
                value={uploadSummary}
                onChange={(e) => setUploadSummary(e.target.value)}
              />
            </label>
            <div className="grid gap-3 sm:grid-cols-3">
              <label className="block text-xs text-slate-300">
                内容标签（逗号分隔）
                <input
                  className="studio-input mt-1 w-full text-xs"
                  placeholder="雨声, 雷鸣, 敲窗"
                  value={uploadTags}
                  onChange={(e) => setUploadTags(e.target.value)}
                />
              </label>
              <label className="block text-xs text-slate-300">
                情绪标签
                <input
                  className="studio-input mt-1 w-full text-xs"
                  placeholder="悬疑, 压抑"
                  value={uploadMoods}
                  onChange={(e) => setUploadMoods(e.target.value)}
                />
              </label>
              <label className="block text-xs text-slate-300">
                适用场景
                <input
                  className="studio-input mt-1 w-full text-xs"
                  placeholder="雨夜, 室内"
                  value={uploadScenes}
                  onChange={(e) => setUploadScenes(e.target.value)}
                />
              </label>
            </div>
            <label className="inline-flex cursor-pointer items-center gap-2 text-xs text-slate-300">
              <input
                type="checkbox"
                checked={uploadReusable}
                onChange={(e) => setUploadReusable(e.target.checked)}
                className="accent-emerald-400"
              />
              标记为可跨项目复用素材（推荐）
            </label>
            <div className="flex justify-end gap-2 pt-2">
              <button type="button" onClick={() => setUploadModalOpen(false)} className="studio-btn-secondary">
                取消
              </button>
              <button type="submit" disabled={uploading} className="studio-btn-primary">
                {uploading ? "入库打标中..." : "上传并入库"}
              </button>
            </div>
          </form>
        </div>
      )}

      {/* Edit Content Tags Modal */}
      {tagsEditing && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center bg-black/75 p-4 backdrop-blur-sm"
          onClick={() => setTagsEditing(null)}
        >
          <form
            onSubmit={saveTags}
            onClick={(e) => e.stopPropagation()}
            className="studio-card w-full max-w-lg space-y-3 p-6"
          >
            <h2 className="text-lg font-semibold text-white">编辑内容标签：{tagsEditing.name}</h2>
            <label className="block text-xs text-slate-300">
              内容摘要
              <input
                className="studio-input mt-1 w-full text-xs"
                value={editSummary}
                onChange={(e) => setEditSummary(e.target.value)}
              />
            </label>
            <div className="grid gap-3 sm:grid-cols-2">
              <label className="block text-xs text-slate-300">
                关键词标签（逗号分隔）
                <input
                  className="studio-input mt-1 w-full text-xs"
                  value={editTags}
                  onChange={(e) => setEditTags(e.target.value)}
                />
              </label>
              <label className="block text-xs text-slate-300">
                情绪标签
                <input
                  className="studio-input mt-1 w-full text-xs"
                  value={editMoods}
                  onChange={(e) => setEditMoods(e.target.value)}
                />
              </label>
              <label className="block text-xs text-slate-300">
                适用场景
                <input
                  className="studio-input mt-1 w-full text-xs"
                  value={editScenes}
                  onChange={(e) => setEditScenes(e.target.value)}
                />
              </label>
              <label className="block text-xs text-slate-300">
                用途提示
                <input
                  className="studio-input mt-1 w-full text-xs"
                  value={editUsageHints}
                  onChange={(e) => setEditUsageHints(e.target.value)}
                />
              </label>
            </div>
            <label className="inline-flex cursor-pointer items-center gap-2 text-xs text-slate-300">
              <input
                type="checkbox"
                checked={editReusable}
                onChange={(e) => setEditReusable(e.target.checked)}
                className="accent-emerald-400"
              />
              可跨项目检索复用
            </label>
            <div className="flex justify-end gap-2 pt-2">
              <button type="button" onClick={() => setTagsEditing(null)} className="studio-btn-secondary">
                取消
              </button>
              <button type="submit" className="studio-btn-primary">
                保存标签
              </button>
            </div>
          </form>
        </div>
      )}

      {/* Voice Rights Modal */}
      {rightsEditing && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center bg-black/75 p-4 backdrop-blur-sm"
          onClick={() => setRightsEditing(null)}
        >
          <form
            onSubmit={saveRights}
            onClick={(e) => e.stopPropagation()}
            className="studio-card w-full max-w-md space-y-3 p-6"
          >
            <h2 className="text-lg font-semibold text-white">声音确权管理：{rightsEditing.name}</h2>
            <label className="block text-xs text-slate-400">
              授权人 / 机构 <span className="text-rose-400">*</span>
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
              授权书编号 / 归档索引
              <input
                className="studio-input mt-1 w-full"
                placeholder="如：AUTH-2026-001"
                value={licenseDocRef}
                onChange={(e) => setLicenseDocRef(e.target.value)}
              />
            </label>
            <label className="inline-flex cursor-pointer items-center gap-2 text-xs text-slate-300">
              <input
                type="checkbox"
                checked={allowAiCloning}
                onChange={(e) => setAllowAiCloning(e.target.checked)}
                className="accent-sky-400"
              />
              允许用于 AI 音色克隆与合成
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
              <button type="button" onClick={() => setRightsEditing(null)} className="studio-btn-secondary">
                取消
              </button>
              <button type="submit" className="studio-btn-primary">
                保存确权
              </button>
            </div>
          </form>
        </div>
      )}

      {/* Styled Delete Confirmation Modal */}
      {deleteTarget && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center bg-black/75 p-4 backdrop-blur-sm"
          onClick={() => setDeleteTarget(null)}
        >
          <div
            onClick={(e) => e.stopPropagation()}
            className="w-full max-w-sm space-y-4 rounded-2xl border border-rose-500/40 bg-[#14171e] p-5 shadow-2xl"
          >
            <h3 className="text-sm font-semibold text-white">确认删除素材</h3>
            <p className="text-xs leading-relaxed text-zinc-300">
              确定从数据库和对象存储中删除「<span className="font-semibold text-white">{deleteTarget.name}</span>」吗？此操作无法撤销。
            </p>
            <div className="flex justify-end gap-2">
              <button type="button" onClick={() => setDeleteTarget(null)} className="studio-btn-secondary">
                取消
              </button>
              <button
                type="button"
                onClick={() => void confirmDelete()}
                className="rounded-lg bg-rose-500 px-3.5 py-1.5 text-xs font-semibold text-white hover:bg-rose-400"
              >
                确认删除
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
