"use client";

import type { CreationSkill, Project, ProjectMode } from "@voxstudio/contracts";
import { BookOpen, Clapperboard, ImagePlus, Loader2, Mic, Radio, Sparkles, X } from "lucide-react";
import { useEffect, useRef, useState } from "react";

import { api } from "@/lib/api";

import { COVER_PRESETS, ProjectCoverArt } from "./ProjectCoverArt";

const MODE_CARDS: Array<{
  mode: ProjectMode;
  title: string;
  desc: string;
  icon: typeof Radio;
  accent: string;
}> = [
  {
    mode: "radio_drama",
    title: "精品广播剧",
    desc: "多角色合演 · 空间 FX · 拟音与配乐混音",
    icon: Radio,
    accent: "text-sky-300 border-sky-500/50 bg-sky-500/12",
  },
  {
    mode: "radio_program",
    title: "普通广播节目",
    desc: "1–6 位主播 · 新闻/脱口秀/DJ/访谈",
    icon: Mic,
    accent: "text-violet-300 border-violet-500/50 bg-violet-500/12",
  },
  {
    mode: "audiobook",
    title: "有声小说",
    desc: "长篇连载 · 角色圣经 · 统一响度规范",
    icon: BookOpen,
    accent: "text-amber-300 border-amber-500/50 bg-amber-500/12",
  },
  {
    mode: "video_dubbing",
    title: "影视/视频配音",
    desc: "参考视频对口型 · 自由关闭磁吸精剪",
    icon: Clapperboard,
    accent: "text-emerald-300 border-emerald-500/50 bg-emerald-500/12",
  },
];

const RADIO_FORMAT_PRESETS: Array<{
  id: string;
  label: string;
  hosts: string[];
}> = [
  { id: "news", label: "新闻播报", hosts: ["男主播", "女主播"] },
  { id: "talk", label: "脱口秀", hosts: ["主理人", "搭档A", "搭档B"] },
  { id: "dj", label: "DJ 音乐节目", hosts: ["DJ 小北"] },
  { id: "interview", label: "嘉宾访谈", hosts: ["主持人", "嘉宾A", "嘉宾B", "评论员"] },
];

const DEFAULT_HOST_LABELS = ["主播1", "主播2", "主播3", "主播4", "主播5", "主播6"];

export function ProjectCreateModal({
  open,
  editingProject,
  defaultMode,
  onClose,
  onSubmit,
}: {
  open: boolean;
  editingProject?: Project | null;
  defaultMode?: ProjectMode;
  onClose: () => void;
  onSubmit: (data: {
    title: string;
    mode: ProjectMode;
    description: string;
    coverPreset: string;
    initialEpisodeTitle?: string;
    initialHosts?: string[];
    programFormat?: string | null;
    defaultSkillIds?: string[];
    targetDurationS?: number | null;
    coverFile: File | null;
    clearUploadedCover: boolean;
  }) => Promise<void>;
}) {
  const [title, setTitle] = useState("");
  const [mode, setMode] = useState<ProjectMode>("radio_drama");
  const [description, setDescription] = useState("");
  const [initialEpTitle, setInitialEpTitle] = useState("第 1 集");
  const [programFormatId, setProgramFormatId] = useState("news");
  const [targetDurationMin, setTargetDurationMin] = useState<string>("5");
  const [availableSkills, setAvailableSkills] = useState<CreationSkill[]>([]);
  const [selectedSkillIds, setSelectedSkillIds] = useState<string[]>([]);
  const [hostCount, setHostCount] = useState(2);
  const [hostNames, setHostNames] = useState<string[]>([
    "男主播",
    "女主播",
    "主播3",
    "主播4",
    "主播5",
    "主播6",
  ]);
  const [coverPreset, setCoverPreset] = useState<string>(COVER_PRESETS[0]!.id);
  const [coverFile, setCoverFile] = useState<File | null>(null);
  const [previewUrl, setPreviewUrl] = useState<string | null>(null);
  const [clearUploadedCover, setClearUploadedCover] = useState(false);
  const [dragOver, setDragOver] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const fileRef = useRef<HTMLInputElement | null>(null);

  useEffect(() => {
    if (!open) return;
    setErr(null);
    setCoverFile(null);
    setClearUploadedCover(false);
    if (editingProject) {
      setTitle(editingProject.title);
      setMode(editingProject.mode);
      setDescription(editingProject.description ?? "");
      setCoverPreset(editingProject.cover_preset ?? COVER_PRESETS[0]!.id);
      setPreviewUrl(editingProject.cover_url ?? null);
    } else {
      setTitle("");
      setMode(defaultMode ?? "radio_drama");
      setDescription("");
      setInitialEpTitle("第 1 集");
      setProgramFormatId("news");
      setTargetDurationMin("5");
      setHostCount(2);
      setHostNames(["男主播", "女主播", "主播3", "主播4", "主播5", "主播6"]);
      setCoverPreset(COVER_PRESETS[0]!.id);
      setPreviewUrl(null);
      api
        .listCreationSkills()
        .then((list) => {
          setAvailableSkills(list);
          const auto = list.filter((sk) => sk.program_formats.includes("news")).map((sk) => sk.skill_id);
          setSelectedSkillIds(auto);
        })
        .catch(() => setAvailableSkills([]));
    }
  }, [open, editingProject, defaultMode]);

  useEffect(() => {
    if (!open) return;
    const onKeyDown = (ev: KeyboardEvent) => {
      if (ev.key === "Escape") onClose();
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [open, onClose]);

  useEffect(() => {
    return () => {
      if (previewUrl && previewUrl.startsWith("blob:")) URL.revokeObjectURL(previewUrl);
    };
  }, [previewUrl]);

  if (!open) return null;

  const pickFile = (file: File) => {
    if (file.size > 5 * 1024 * 1024) {
      setErr("封面图片大小不能超过 5MB");
      return;
    }
    if (!file.type.startsWith("image/")) {
      setErr("请选择 JPG / PNG / WebP / GIF 图片文件");
      return;
    }
    setErr(null);
    if (previewUrl && previewUrl.startsWith("blob:")) URL.revokeObjectURL(previewUrl);
    setCoverFile(file);
    setClearUploadedCover(false);
    setPreviewUrl(URL.createObjectURL(file));
  };

  const handleSave = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!title.trim()) {
      setErr("请输入作品名称");
      return;
    }
    setSubmitting(true);
    setErr(null);
    try {
      const preparedHosts =
        !editingProject && mode === "radio_program"
          ? hostNames
              .slice(0, hostCount)
              .map((name, idx) => name.trim() || DEFAULT_HOST_LABELS[idx]!)
          : undefined;
      const durMin = Number(targetDurationMin);
      await onSubmit({
        title: title.trim(),
        mode,
        description: description.trim(),
        coverPreset,
        initialEpisodeTitle: editingProject
          ? undefined
          : initialEpTitle.trim() || (mode === "radio_program" ? "第 1 期" : "第 1 集"),
        initialHosts: preparedHosts,
        programFormat: !editingProject && mode === "radio_program" ? programFormatId : undefined,
        defaultSkillIds:
          !editingProject && mode === "radio_program" ? selectedSkillIds : undefined,
        targetDurationS:
          !editingProject && mode === "radio_program" && Number.isFinite(durMin) && durMin > 0
            ? Math.round(durMin * 60)
            : undefined,
        coverFile,
        clearUploadedCover,
      });
      onClose();
    } catch (error) {
      setErr(error instanceof Error ? error.message : "保存失败");
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/75 p-4 backdrop-blur-sm"
      onClick={onClose}
    >
      <form
        onSubmit={(e) => void handleSave(e)}
        onClick={(e) => e.stopPropagation()}
        className="w-full max-w-3xl space-y-5 rounded-2xl border border-[#282d3a] bg-[#14171d] p-6 text-zinc-100 shadow-2xl"
      >
        <div className="flex items-center justify-between border-b border-[#222631] pb-3.5">
          <div>
            <h2 className="text-lg font-semibold text-white">
              {editingProject ? "编辑作品与封面" : "新建声音创作项目"}
            </h2>
            <p className="mt-0.5 text-xs text-zinc-400">
              配置作品封面、制作模式与基础信息，随时可在作品主页更换。
            </p>
          </div>
          <button
            type="button"
            onClick={onClose}
            className="rounded-lg p-1.5 text-zinc-400 transition hover:bg-[#1f232d] hover:text-white"
          >
            <X className="h-4 w-4" />
          </button>
        </div>

        {/* Cover Picker: Upload Preview + 6 Curated Presets */}
        <div className="grid gap-4 sm:grid-cols-12">
          <div className="sm:col-span-4">
            <div className="mb-1.5 text-xs font-medium text-zinc-300">作品封面</div>
            <div
              onDragOver={(e) => {
                e.preventDefault();
                setDragOver(true);
              }}
              onDragLeave={() => setDragOver(false)}
              onDrop={(e) => {
                e.preventDefault();
                setDragOver(false);
                const f = e.dataTransfer.files?.[0];
                if (f) pickFile(f);
              }}
              onClick={() => fileRef.current?.click()}
              className={`flex cursor-pointer flex-col items-center justify-center gap-2 rounded-xl border border-dashed p-3 transition ${
                dragOver
                  ? "border-sky-400 bg-sky-500/10"
                  : "border-[#2f3545] bg-[#0f1116] hover:border-zinc-500"
              }`}
            >
              <ProjectCoverArt
                projectId={editingProject?.project_id ?? "preview-new"}
                title={title || "新作品"}
                mode={mode}
                coverUrl={clearUploadedCover ? null : previewUrl}
                coverPreset={coverPreset}
                size="lg"
                showModeBadge
              />
              <span className="inline-flex items-center gap-1 text-[11px] text-zinc-400">
                <ImagePlus className="h-3.5 w-3.5 text-sky-400" />
                点击或拖拽上传 (≤5MB)
              </span>
              <input
                ref={fileRef}
                type="file"
                accept="image/png,image/jpeg,image/webp,image/gif"
                className="hidden"
                onChange={(e) => {
                  const f = e.target.files?.[0];
                  if (f) pickFile(f);
                  e.target.value = "";
                }}
              />
            </div>
          </div>

          <div className="space-y-3 sm:col-span-8">
            <div>
              <div className="mb-1.5 text-xs font-medium text-zinc-300">
                或一键选用艺术声波预设
              </div>
              <div className="grid grid-cols-3 gap-2">
                {COVER_PRESETS.map((p) => {
                  const active = coverPreset === p.id && (!previewUrl || clearUploadedCover);
                  return (
                    <button
                      key={p.id}
                      type="button"
                      onClick={() => {
                        setCoverPreset(p.id);
                        setCoverFile(null);
                        setClearUploadedCover(true);
                        if (previewUrl && previewUrl.startsWith("blob:")) URL.revokeObjectURL(previewUrl);
                        setPreviewUrl(null);
                      }}
                      className={`overflow-hidden rounded-xl border p-1 text-left transition ${
                        active
                          ? "border-sky-400 bg-sky-500/10 ring-1 ring-sky-400/40"
                          : "border-[#252a36] bg-[#101217] hover:border-zinc-500"
                      }`}
                    >
                      <ProjectCoverArt
                        projectId={p.id}
                        title={p.label}
                        mode={mode}
                        coverPreset={p.id}
                        size="swatch"
                      />
                      <div className="mt-1 truncate px-1 text-[10px] text-zinc-300">{p.label}</div>
                    </button>
                  );
                })}
              </div>
            </div>
          </div>
        </div>

        {/* Visual 4-Card Mode Selector */}
        <div>
          <div className="mb-2 text-xs font-medium text-zinc-300">创作模式</div>
          <div className="grid grid-cols-2 gap-2.5 sm:grid-cols-4">
            {MODE_CARDS.map((mc) => {
              const Icon = mc.icon;
              const active = mode === mc.mode;
              return (
                <button
                  key={mc.mode}
                  type="button"
                  onClick={() => {
                    setMode(mc.mode);
                    if (!editingProject) {
                      if (mc.mode === "radio_program" && initialEpTitle === "第 1 集") {
                        setInitialEpTitle("第 1 期");
                      } else if (mc.mode !== "radio_program" && initialEpTitle === "第 1 期") {
                        setInitialEpTitle("第 1 集");
                      }
                    }
                  }}
                  className={`rounded-xl border p-3 text-left transition ${
                    active
                      ? `${mc.accent} ring-1 ring-current/35`
                      : "border-[#262b36] bg-[#0f1116] text-zinc-300 hover:border-zinc-500"
                  }`}
                >
                  <div className="flex items-center gap-2 text-xs font-semibold">
                    <Icon className="h-4 w-4 shrink-0" />
                    <span>{mc.title}</span>
                  </div>
                  <p className="mt-1.5 text-[10px] leading-relaxed text-zinc-400">{mc.desc}</p>
                </button>
              );
            })}
          </div>
        </div>

        {/* 1-6 Host Broadcast Program Setup */}
        {mode === "radio_program" && !editingProject && (
          <div className="space-y-3 rounded-xl border border-violet-500/30 bg-violet-500/[0.06] p-3.5">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="flex flex-wrap items-center gap-1.5">
                <span className="mr-1 text-xs font-medium text-violet-200">节目形态</span>
                {RADIO_FORMAT_PRESETS.map((fp) => (
                  <button
                    key={fp.id}
                    type="button"
                    onClick={() => {
                      setProgramFormatId(fp.id);
                      setHostCount(fp.hosts.length);
                      setHostNames((prev) =>
                        DEFAULT_HOST_LABELS.map((def, i) => fp.hosts[i] ?? prev[i] ?? def),
                      );
                      const autoSkills = availableSkills
                        .filter((sk) => sk.program_formats.includes(fp.id))
                        .map((sk) => sk.skill_id);
                      setSelectedSkillIds(autoSkills);
                    }}
                    className={`rounded-full border px-2.5 py-0.5 text-[11px] font-medium transition ${
                      programFormatId === fp.id
                        ? "border-violet-400 bg-violet-500/25 text-white"
                        : "border-[#2d3242] bg-[#13161e] text-zinc-300 hover:border-violet-400/50"
                    }`}
                  >
                    {fp.label}
                  </button>
                ))}
              </div>
              <div className="flex items-center gap-1">
                <span className="mr-1 text-[11px] text-zinc-400">主播人数</span>
                {[1, 2, 3, 4, 5, 6].map((cnt) => (
                  <button
                    key={cnt}
                    type="button"
                    onClick={() => setHostCount(cnt)}
                    className={`h-6 w-6 rounded-md font-mono text-[11px] font-semibold transition ${
                      hostCount === cnt
                        ? "bg-violet-500 text-white shadow"
                        : "border border-[#2b3040] bg-[#12151c] text-zinc-400 hover:text-white"
                    }`}
                  >
                    {cnt}
                  </button>
                ))}
              </div>
            </div>
            <div className="grid grid-cols-2 gap-2 sm:grid-cols-3">
              {Array.from({ length: hostCount }).map((_, idx) => (
                <label key={idx} className="block text-[10px] text-zinc-400">
                  席位 {idx + 1} 主播/嘉宾
                  <input
                    className="mt-0.5 w-full rounded-md border border-[#2d3344] bg-[#0e1015] px-2.5 py-1.5 text-xs text-zinc-100 outline-none focus:border-violet-400"
                    value={hostNames[idx] ?? ""}
                    placeholder={DEFAULT_HOST_LABELS[idx]}
                    onChange={(e) => {
                      const val = e.target.value;
                      setHostNames((prev) => {
                        const next = [...prev];
                        next[idx] = val;
                        return next;
                      });
                    }}
                  />
                </label>
              ))}
            </div>

            <div className="flex flex-wrap items-center justify-between gap-2 border-t border-violet-500/20 pt-2.5">
              <div className="flex flex-wrap items-center gap-1.5">
                <span className="inline-flex items-center gap-1 text-[10px] font-medium text-violet-200">
                  <Sparkles className="h-3 w-3" /> 默认联动 Skill：
                </span>
                {availableSkills.map((sk) => {
                  const checked = selectedSkillIds.includes(sk.skill_id);
                  return (
                    <button
                      key={sk.skill_id}
                      type="button"
                      onClick={() =>
                        setSelectedSkillIds((prev) =>
                          checked ? prev.filter((id) => id !== sk.skill_id) : [...prev, sk.skill_id],
                        )
                      }
                      className={`rounded-full border px-2 py-0.5 text-[10px] transition ${
                        checked
                          ? "border-violet-400 bg-violet-500/25 text-white"
                          : "border-[#2d3242] bg-[#13161e] text-zinc-400 hover:text-zinc-200"
                      }`}
                    >
                      {sk.name}
                    </button>
                  );
                })}
                {availableSkills.length === 0 && (
                  <span className="text-[10px] text-zinc-500">将在创建时自动绑定该形态默认规范</span>
                )}
              </div>
              <label className="flex items-center gap-1.5 text-[10px] text-zinc-400">
                目标时长(分钟)
                <input
                  type="number"
                  min={1}
                  max={240}
                  className="w-16 rounded border border-[#2d3344] bg-[#0e1015] px-2 py-1 font-mono text-[11px] text-white outline-none focus:border-violet-400"
                  value={targetDurationMin}
                  onChange={(e) => setTargetDurationMin(e.target.value)}
                />
              </label>
            </div>
          </div>
        )}

        {/* Metadata inputs */}
        <div className="grid gap-3 sm:grid-cols-2">
          <label className="block text-xs text-zinc-300 sm:col-span-2">
            作品名称 <span className="text-rose-400">*</span>
            <input
              className="mt-1 w-full rounded-lg border border-[#2a2f3b] bg-[#0e1015] px-3 py-2 text-sm text-white outline-none focus:border-sky-400"
              placeholder="如：夜航灯塔第一季"
              value={title}
              onChange={(e) => setTitle(e.target.value)}
              required
            />
          </label>
          <label className={`block text-xs text-zinc-300 ${editingProject ? "sm:col-span-2" : ""}`}>
            一句话简介
            <input
              className="mt-1 w-full rounded-lg border border-[#2a2f3b] bg-[#0e1015] px-3 py-2 text-xs text-zinc-100 outline-none focus:border-sky-400"
              placeholder="题材、氛围或系列定位（可选）"
              value={description}
              onChange={(e) => setDescription(e.target.value)}
            />
          </label>
          {!editingProject && (
            <label className="block text-xs text-zinc-300">
              初始剧集标题
              <input
                className="mt-1 w-full rounded-lg border border-[#2a2f3b] bg-[#0e1015] px-3 py-2 text-xs text-zinc-100 outline-none focus:border-sky-400"
                value={initialEpTitle}
                onChange={(e) => setInitialEpTitle(e.target.value)}
              />
            </label>
          )}
        </div>

        {err && (
          <div className="rounded-lg border border-rose-500/40 bg-rose-500/10 px-3 py-2 text-xs text-rose-200">
            {err}
          </div>
        )}

        <div className="flex items-center justify-end gap-2 border-t border-[#222631] pt-3.5">
          <button
            type="button"
            onClick={onClose}
            className="rounded-lg border border-[#2a2f3b] bg-[#1a1d24] px-4 py-2 text-xs text-zinc-300 hover:text-white"
          >
            取消
          </button>
          <button
            type="submit"
            disabled={submitting}
            className="inline-flex items-center gap-1.5 rounded-lg bg-zinc-100 px-4 py-2 text-xs font-semibold text-zinc-950 transition hover:bg-white disabled:opacity-50"
          >
            {submitting && <Loader2 className="h-3.5 w-3.5 animate-spin" />}
            {editingProject ? "保存修改" : "立即创建"}
          </button>
        </div>
      </form>
    </div>
  );
}
