"use client";

import type {
  BroadcastPackaging,
  CharacterBible,
  CreationSkill,
  MediaAsset,
  Project,
  ProjectMode,
  ReviewStage,
} from "@voxstudio/contracts";
import {
  Activity,
  ArrowRight,
  Check,
  ClipboardCheck,
  Clock,
  Copy,
  Edit3,
  FileText,
  History,
  MoreHorizontal,
  Pause,
  Play,
  Plus,
  Radio,
  RotateCcw,
  Save,
  Search,
  SlidersHorizontal,
  Sparkles,
  Star,
  Trash2,
  Users,
  Workflow,
  X,
} from "lucide-react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";

import { api, type AuthUserDTO, type ProjectMemberDTO } from "@/lib/api";
import { readStoredActiveSelection, useVoxStore } from "@/lib/store";

import { ProjectCoverArt, resolveCoverPreset } from "./ProjectCoverArt";
import { ProjectCreateModal } from "./ProjectCreateModal";

const MODE_LABELS: Record<ProjectMode, string> = {
  audiobook: "有声小说",
  radio_drama: "精品广播剧",
  radio_program: "普通广播节目",
  video_dubbing: "视频配音",
};

const STAGE_LABELS: Record<ReviewStage, string> = {
  draft: "草稿",
  review_1: "一审",
  review_2: "二审",
  review_3: "三审",
  final: "定稿",
};

const STAGE_STYLES: Record<ReviewStage, string> = {
  draft: "border-zinc-600/50 bg-zinc-800/80 text-zinc-300",
  review_1: "border-sky-500/45 bg-sky-500/15 text-sky-300",
  review_2: "border-amber-500/45 bg-amber-500/15 text-amber-300",
  review_3: "border-violet-500/45 bg-violet-500/15 text-violet-300",
  final: "border-emerald-500/45 bg-emerald-500/15 text-emerald-300",
};

const STAGE_ORDER: Record<ReviewStage, number> = {
  draft: 0.15,
  review_1: 0.4,
  review_2: 0.62,
  review_3: 0.82,
  final: 1.0,
};

const CAST_COLORS = ["#38bdf8", "#34d399", "#fbbf24", "#c084fc", "#fb7185", "#22d3ee", "#fb923c", "#f472b6"];

function formatDurationShort(ms: number | undefined | null): string {
  const safe = Math.max(0, Math.round((ms ?? 0) / 1000));
  if (safe === 0) return "00:00";
  const h = Math.floor(safe / 3600);
  const m = Math.floor((safe % 3600) / 60);
  const s = safe % 60;
  if (h > 0) return `${h}:${String(m).padStart(2, "0")}:${String(s).padStart(2, "0")}`;
  return `${String(m).padStart(2, "0")}:${String(s).padStart(2, "0")}`;
}

export function ProjectsWorkspace() {
  const router = useRouter();
  const [projects, setProjects] = useState<Project[]>([]);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const selectedIdRef = useRef<string | null>(null);
  const [activeTab, setActiveTab] = useState<"episodes" | "cast" | "packaging" | "metering">("episodes");
  const [skillsCatalog, setSkillsCatalog] = useState<CreationSkill[]>([]);
  const [audioAssets, setAudioAssets] = useState<MediaAsset[]>([]);
  const [pkgDraft, setPkgDraft] = useState<BroadcastPackaging>({
    intro_jingle_asset_id: null,
    outro_jingle_asset_id: null,
    stinger_asset_id: null,
    bed_music_asset_id: null,
    bed_music_gain_db: -8.0,
    bed_music_auto_ducking: true,
  });
  const [defaultSkillsDraft, setDefaultSkillsDraft] = useState<string[]>([]);
  const [targetDurMinDraft, setTargetDurMinDraft] = useState<string>("");
  const [savingPkg, setSavingPkg] = useState(false);
  const [searchQuery, setSearchQuery] = useState("");
  const [modeFilter, setModeFilter] = useState<ProjectMode | "all">("all");
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  const [modalOpen, setModalOpen] = useState(false);
  const [editingProject, setEditingProject] = useState<Project | null>(null);
  const [openMenuProjectId, setOpenMenuProjectId] = useState<string | null>(null);
  const [membersModalOpen, setMembersModalOpen] = useState(false);
  const [projMembers, setProjMembers] = useState<ProjectMemberDTO[]>([]);
  const [allUsers, setAllUsers] = useState<AuthUserDTO[]>([]);
  const [addMemberUserId, setAddMemberUserId] = useState("");
  const [addMemberRole, setAddMemberRole] = useState("editor");

  const openMembersModal = async (projId: string) => {
    setMembersModalOpen(true);
    try {
      const [pm, ul] = await Promise.all([
        api.listProjectMembers(projId),
        api.listUsers().catch(() => [] as AuthUserDTO[]),
      ]);
      setProjMembers(pm);
      setAllUsers(ul);
      if (ul.length > 0 && !addMemberUserId) setAddMemberUserId(ul[0]!.user_id);
    } catch {
      setProjMembers([]);
    }
  };
  const [openSnapshotEpIds, setOpenSnapshotEpIds] = useState<Record<string, boolean>>({});
  const [castList, setCastList] = useState<CharacterBible[]>([]);
  const [loadingCast, setLoadingCast] = useState(false);
  const [deleteTarget, setDeleteTarget] = useState<{ projectId: string; title: string } | null>(null);

  const [newEpTitle, setNewEpTitle] = useState("");
  const [snapLabels, setSnapLabels] = useState<Record<string, string>>({});

  const { playingAssetId, isPlaying, playAsset, stopAudio, setActiveSelection } = useVoxStore();

  const flash = (msg: string) => {
    setNotice(msg);
    window.setTimeout(() => setNotice(null), 3500);
  };

  const syncProjectSelection = useCallback(
    (proj: Project | null) => {
      if (!proj) {
        setActiveSelection(null, null);
        return;
      }
      const prevEpId = useVoxStore.getState().activeEpisodeId ?? readStoredActiveSelection().episodeId;
      const matchedEp = proj.episodes.find((e) => e.episode_id === prevEpId) ?? proj.episodes[0] ?? null;
      setActiveSelection(proj.project_id, matchedEp?.episode_id ?? null);
    },
    [setActiveSelection],
  );

  const reload = useCallback(
    async (focusId?: string) => {
      setLoading(true);
      setError(null);
      try {
        const list = await api.listProjects();
        setProjects(list);
        const prevId = selectedIdRef.current;
        const storedProjId = useVoxStore.getState().activeProjectId ?? readStoredActiveSelection().projectId;
        const nextId =
          (focusId && list.some((p) => p.project_id === focusId) && focusId) ||
          (prevId && list.some((p) => p.project_id === prevId) && prevId) ||
          (storedProjId && list.some((p) => p.project_id === storedProjId) && storedProjId) ||
          list[0]?.project_id ||
          null;
        const nextProj = list.find((p) => p.project_id === nextId) ?? null;
        selectedIdRef.current = nextId;
        setSelectedId(nextId);
        syncProjectSelection(nextProj);
      } catch (err) {
        setError(err instanceof Error ? err.message : "加载项目失败");
      } finally {
        setLoading(false);
      }
    },
    [syncProjectSelection],
  );

  useEffect(() => {
    void reload();
  }, [reload]);

  const selected = projects.find((p) => p.project_id === selectedId) ?? null;

  useEffect(() => {
    if (!selected || activeTab !== "cast") return;
    setLoadingCast(true);
    api
      .listCharacters(selected.project_id)
      .then(setCastList)
      .catch(() => setCastList([]))
      .finally(() => setLoadingCast(false));
  }, [selected?.project_id, activeTab]);

  useEffect(() => {
    if (!selected || activeTab !== "packaging") return;
    setPkgDraft({
      intro_jingle_asset_id: selected.broadcast_packaging?.intro_jingle_asset_id ?? null,
      outro_jingle_asset_id: selected.broadcast_packaging?.outro_jingle_asset_id ?? null,
      stinger_asset_id: selected.broadcast_packaging?.stinger_asset_id ?? null,
      bed_music_asset_id: selected.broadcast_packaging?.bed_music_asset_id ?? null,
      bed_music_gain_db: selected.broadcast_packaging?.bed_music_gain_db ?? -8.0,
      bed_music_auto_ducking: selected.broadcast_packaging?.bed_music_auto_ducking ?? true,
    });
    setDefaultSkillsDraft(selected.default_skill_ids ?? []);
    setTargetDurMinDraft(
      selected.target_duration_s ? String(Math.round(selected.target_duration_s / 60)) : "",
    );
    Promise.all([api.listCreationSkills(), api.listMedia()])
      .then(([sk, md]) => {
        setSkillsCatalog(sk);
        setAudioAssets(md.filter((m) => m.kind === "bgm" || m.kind === "sfx" || m.kind === "room_tone"));
      })
      .catch(() => undefined);
  }, [selected?.project_id, activeTab]); // eslint-disable-line react-hooks/exhaustive-deps

  const handleSavePackaging = async () => {
    if (!selected) return;
    setSavingPkg(true);
    setError(null);
    try {
      const durMin = Number(targetDurMinDraft);
      const updated = await api.updateProject(selected.project_id, {
        default_skill_ids: defaultSkillsDraft,
        target_duration_s: Number.isFinite(durMin) && durMin > 0 ? Math.round(durMin * 60) : null,
        broadcast_packaging: pkgDraft,
      });
      setProjects((prev) => prev.map((p) => (p.project_id === updated.project_id ? updated : p)));
      flash("已保存默认 Skill 与电台包装配置");
    } catch (err) {
      setError(err instanceof Error ? err.message : "保存包装配置失败");
    } finally {
      setSavingPkg(false);
    }
  };

  const filteredProjects = useMemo(() => {
    const needle = searchQuery.trim().toLowerCase();
    return projects.filter((p) => {
      if (modeFilter !== "all" && p.mode !== modeFilter) return false;
      if (needle && !p.title.toLowerCase().includes(needle) && !(p.description ?? "").toLowerCase().includes(needle)) {
        return false;
      }
      return true;
    });
  }, [projects, searchQuery, modeFilter]);

  useEffect(() => {
    if (filteredProjects.length === 0) {
      if (selectedId !== null) {
        selectedIdRef.current = null;
        setSelectedId(null);
      }
      return;
    }
    if (!selectedId || !filteredProjects.some((p) => p.project_id === selectedId)) {
      const first = filteredProjects[0]!;
      selectedIdRef.current = first.project_id;
      setSelectedId(first.project_id);
      syncProjectSelection(first);
    }
  }, [filteredProjects, selectedId, syncProjectSelection]);

  useEffect(() => {
    const onKeyDown = (ev: KeyboardEvent) => {
      if (ev.key === "Escape") {
        setDeleteTarget(null);
        setMembersModalOpen(false);
        setOpenMenuProjectId(null);
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, []);

  const handleModalSubmit = async (data: {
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
  }) => {
    if (editingProject) {
      let updated = await api.updateProject(editingProject.project_id, {
        title: data.title,
        mode: data.mode,
        description: data.description,
        cover_preset: data.coverPreset,
        clear_cover: data.clearUploadedCover && !data.coverFile,
      });
      if (data.coverFile) {
        updated = await api.uploadProjectCover(editingProject.project_id, data.coverFile);
      }
      flash(`已更新作品「${updated.title}」`);
      await reload(updated.project_id);
    } else {
      let created = await api.createProject({
        title: data.title,
        mode: data.mode,
        description: data.description,
        cover_preset: data.coverPreset,
        initial_episode_title: data.initialEpisodeTitle,
        initial_hosts: data.initialHosts,
        program_format: data.programFormat,
        default_skill_ids: data.defaultSkillIds,
        target_duration_s: data.targetDurationS,
      });
      if (data.coverFile) {
        created = await api.uploadProjectCover(created.project_id, data.coverFile);
      }
      const firstEpId = created.episodes[0]?.episode_id ?? "";
      setActiveSelection(created.project_id, firstEpId || null);
      if (firstEpId) {
        flash(`已创建作品「${created.title}」，正在进入剧本工作台`);
        router.push(
          `/script?projectId=${encodeURIComponent(created.project_id)}&episodeId=${encodeURIComponent(firstEpId)}`,
        );
        return;
      }
      flash(`已创建作品「${created.title}」`);
      await reload(created.project_id);
    }
  };

  const handleHeroCoverUpload = async (file: File) => {
    if (!selected) return;
    setError(null);
    try {
      const updated = await api.uploadProjectCover(selected.project_id, file);
      setProjects((prev) => prev.map((p) => (p.project_id === updated.project_id ? updated : p)));
      flash("已更新作品封面");
    } catch (err) {
      setError(err instanceof Error ? err.message : "上传封面失败");
    }
  };

  const handleDeleteProject = (projectId: string, title: string) => {
    setOpenMenuProjectId(null);
    setDeleteTarget({ projectId, title });
  };

  const confirmDeleteProject = async () => {
    if (!deleteTarget) return;
    const { projectId } = deleteTarget;
    setDeleteTarget(null);
    try {
      await api.deleteProject(projectId);
      flash("已删除作品");
      await reload();
    } catch (err) {
      setError(err instanceof Error ? err.message : "删除失败");
    }
  };

  const handleSetTemplateEpisode = async (episodeId: string) => {
    if (!selected) return;
    try {
      const updated = await api.setEpisodeTemplate(selected.project_id, episodeId);
      setProjects((prev) => prev.map((p) => (p.project_id === updated.project_id ? updated : p)));
      flash("已设为栏目默认模板（新建克隆将自动继承结构、Skill 与包装轨）");
    } catch (err) {
      setError(err instanceof Error ? err.message : "设置栏目模板失败");
    }
  };

  const handleCloneEpisode = async () => {
    if (!selected) return;
    const nextNum = selected.episodes.length + 1;
    const title = newEpTitle.trim() || (selected.mode === "radio_program" ? `第 ${nextNum} 期` : `第 ${nextNum} 集`);
    try {
      const res = await api.cloneEpisode(selected.project_id, {
        title,
        inherit_script_structure: true,
        clear_dialogue_takes: true,
        inherit_packaging_tracks: true,
      });
      setNewEpTitle("");
      flash(`已克隆生成「${res.episode.title}」：${res.inherited_summary.join(" · ")}`);
      await reload(selected.project_id);
    } catch (err) {
      setError(err instanceof Error ? err.message : "克隆剧集失败");
    }
  };

  const handleCreateEpisode = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!selected || !newEpTitle.trim()) return;
    try {
      await api.createEpisode(selected.project_id, newEpTitle.trim());
      setNewEpTitle("");
      flash("已新增剧集");
      await reload(selected.project_id);
    } catch (err) {
      setError(err instanceof Error ? err.message : "创建剧集失败");
    }
  };

  const handleStageChange = async (episodeId: string, stage: ReviewStage) => {
    if (!selected) return;
    try {
      await api.updateEpisode(selected.project_id, episodeId, { review_stage: stage });
      flash(`已更新审核状态为「${STAGE_LABELS[stage]}」`);
      await reload(selected.project_id);
    } catch (err) {
      setError(err instanceof Error ? err.message : "更新状态失败");
    }
  };

  const handleSaveSnapshot = async (episodeId: string) => {
    if (!selected) return;
    const label = (snapLabels[episodeId] ?? "").trim() || `快照 ${new Date().toLocaleTimeString()}`;
    try {
      await api.createSnapshot(selected.project_id, episodeId, label);
      setSnapLabels((prev) => ({ ...prev, [episodeId]: "" }));
      flash(`已保存版本快照「${label}」`);
      await reload(selected.project_id);
    } catch (err) {
      setError(err instanceof Error ? err.message : "保存快照失败");
    }
  };

  const handleRestoreSnapshot = async (episodeId: string, snapshotId: string, label: string) => {
    if (!selected) return;
    try {
      await api.restoreSnapshot(selected.project_id, episodeId, snapshotId);
      flash(`已无损恢复至「${label}」`);
      await reload(selected.project_id);
    } catch (err) {
      setError(err instanceof Error ? err.message : "恢复快照失败");
    }
  };

  const selectedPreset = selected ? resolveCoverPreset(selected.project_id, selected.cover_preset) : null;
  const continueHref = useMemo(() => {
    if (!selected || selected.episodes.length === 0) return "/script";
    const latestEp = selected.episodes[selected.episodes.length - 1]!;
    const route = latestEp.has_timeline ? "/timeline" : latestEp.has_canvas ? "/canvas" : "/script";
    return `${route}?projectId=${encodeURIComponent(selected.project_id)}&episodeId=${encodeURIComponent(latestEp.episode_id)}`;
  }, [selected]);

  const usageTotals = useMemo(() => {
    const list = selected?.plugin_usage ?? [];
    return {
      calls: list.reduce((s, u) => s + u.call_count, 0),
      durS: list.reduce((s, u) => s + u.total_duration_ms, 0) / 1000,
      costUsd: list.reduce((s, u) => s + u.estimated_cost_usd, 0),
    };
  }, [selected]);

  return (
    <div className="space-y-5" onClick={() => setOpenMenuProjectId(null)}>
      {/* 1) Clean Single-Row Studio Header (No bulky permanent create form!) */}
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="flex flex-wrap items-center gap-3">
          <h1 className="text-xl font-semibold tracking-tight text-white">项目管理</h1>
          <div className="relative">
            <Search className="pointer-events-none absolute left-2.5 top-2 h-3.5 w-3.5 text-zinc-500" />
            <input
              value={searchQuery}
              onChange={(e) => setSearchQuery(e.target.value)}
              placeholder="搜索作品..."
              className="h-7.5 w-44 rounded-lg border border-[#252a36] bg-[#14171e] pl-8 pr-2.5 text-xs text-zinc-100 outline-none transition focus:border-sky-500/60"
            />
          </div>
          <div className="hidden items-center gap-1 rounded-lg border border-[#232834] bg-[#13161d] p-0.5 text-[11px] sm:flex">
            {([
              ["all", "全部"],
              ["radio_drama", "精品广播剧"],
              ["radio_program", "普通广播节目"],
              ["audiobook", "有声小说"],
              ["video_dubbing", "视频配音"],
            ] as const).map(([val, lbl]) => (
              <button
                key={val}
                type="button"
                onClick={() => setModeFilter(val)}
                className={`rounded-md px-2.5 py-1 font-medium transition ${
                  modeFilter === val
                    ? "bg-[#232836] text-white shadow"
                    : "text-zinc-400 hover:text-zinc-200"
                }`}
              >
                {lbl}
              </button>
            ))}
          </div>
        </div>

        <div className="flex items-center gap-2.5">
          {notice && (
            <span className="rounded-lg border border-emerald-500/40 bg-emerald-500/10 px-3 py-1 text-xs text-emerald-300">
              {notice}
            </span>
          )}
          <button
            type="button"
            onClick={() => {
              setEditingProject(null);
              setModalOpen(true);
            }}
            className="inline-flex h-8 items-center gap-1.5 rounded-lg bg-zinc-100 px-3.5 text-xs font-semibold text-zinc-950 shadow transition hover:bg-white"
          >
            <Plus className="h-3.5 w-3.5" />
            <span>新建项目</span>
          </button>
        </div>
      </div>

      {error && (
        <div className="rounded-xl border border-rose-500/40 bg-rose-500/10 px-4 py-2.5 text-xs text-rose-200">
          {error}
        </div>
      )}

      {/* 2) Portfolio Grid: Left Cover Cards + Right Spotify Hero & 3-Tab Panel */}
      <div className="flex flex-col gap-5 lg:flex-row">
        {/* Left Portfolio Column */}
        <aside className="shrink-0 space-y-2 lg:w-[336px]">
          <div className="flex items-center justify-between px-1 text-[11px] font-medium text-zinc-500">
            <span>作品集 ({filteredProjects.length})</span>
            <span>按最近更新</span>
          </div>

          {loading ? (
            <div className="rounded-xl border border-[#222631] bg-[#13161d] py-14 text-center text-xs text-zinc-500">
              加载作品集中...
            </div>
          ) : filteredProjects.length === 0 ? (
            <div className="rounded-xl border border-dashed border-[#2a2f3d] bg-[#13161d] px-4 py-12 text-center">
              <p className="text-xs text-zinc-400">暂无匹配的声音作品</p>
              <button
                type="button"
                onClick={() => {
                  setEditingProject(null);
                  setModalOpen(true);
                }}
                className="mt-3 inline-flex items-center gap-1 rounded-lg border border-sky-500/40 bg-sky-500/15 px-3 py-1.5 text-xs text-sky-300 hover:bg-sky-500/25"
              >
                <Plus className="h-3.5 w-3.5" /> 新建首个项目
              </button>
            </div>
          ) : (
            <div className="space-y-2">
              {filteredProjects.map((proj) => {
                const active = proj.project_id === selectedId;
                const stage = proj.latest_stage ?? proj.episodes[0]?.review_stage ?? "draft";
                const progressPct = Math.round((STAGE_ORDER[stage] ?? 0.15) * 100);
                const epCount = proj.episode_count ?? proj.episodes.length;
                const preset = resolveCoverPreset(proj.project_id, proj.cover_preset);
                const menuOpen = openMenuProjectId === proj.project_id;

                return (
                  <div
                    key={proj.project_id}
                    onClick={() => {
                      selectedIdRef.current = proj.project_id;
                      setSelectedId(proj.project_id);
                      syncProjectSelection(proj);
                    }}
                    className={`group relative flex cursor-pointer items-center gap-3 rounded-xl border p-2.5 transition-colors ${
                      active
                        ? "border-sky-400/50 bg-[#181c24] shadow-[0_6px_24px_rgba(0,0,0,0.4)]"
                        : "border-[#222631] bg-[#13161d] hover:border-[#32394a] hover:bg-[#161a22]"
                    }`}
                  >
                    {/* Active 3px glowing left indicator bar */}
                    {active && (
                      <span
                        className="absolute bottom-2.5 left-0 top-2.5 w-[3px] rounded-r-full"
                        style={{
                          backgroundColor: preset.glow,
                          boxShadow: `0 0 10px ${preset.glow}`,
                        }}
                      />
                    )}

                    <ProjectCoverArt
                      projectId={proj.project_id}
                      title={proj.title}
                      mode={proj.mode}
                      coverUrl={proj.cover_url}
                      coverPreset={proj.cover_preset}
                      size="sm"
                      showModeBadge
                    />

                    <div className="min-w-0 flex-1 space-y-1.5">
                      {/* Row 1: Title + hover-only ··· menu */}
                      <div className="flex items-center justify-between gap-1">
                        <div className="truncate text-[13px] font-semibold text-zinc-100">
                          {proj.title}
                        </div>
                        <div className="relative shrink-0">
                          <button
                            type="button"
                            onClick={(e) => {
                              e.stopPropagation();
                              setOpenMenuProjectId(menuOpen ? null : proj.project_id);
                            }}
                            className={`rounded p-1 text-zinc-400 transition hover:bg-[#252b38] hover:text-white ${
                              menuOpen ? "opacity-100" : "opacity-0 group-hover:opacity-100"
                            }`}
                            title="更多操作"
                          >
                            <MoreHorizontal className="h-3.5 w-3.5" />
                          </button>
                          {menuOpen && (
                            <div
                              onClick={(e) => e.stopPropagation()}
                              className="absolute right-0 top-6 z-30 w-32 rounded-xl border border-[#2d3342] bg-[#171a22] p-1 text-xs shadow-2xl"
                            >
                              <button
                                type="button"
                                onClick={() => {
                                  setOpenMenuProjectId(null);
                                  setEditingProject(proj);
                                  setModalOpen(true);
                                }}
                                className="flex w-full items-center gap-2 rounded-lg px-2.5 py-1.5 text-left text-zinc-200 hover:bg-[#232836]"
                              >
                                <Edit3 className="h-3 w-3" /> 编辑/换封面
                              </button>
                              <button
                                type="button"
                                onClick={() => void handleDeleteProject(proj.project_id, proj.title)}
                                className="flex w-full items-center gap-2 rounded-lg px-2.5 py-1.5 text-left text-rose-300 hover:bg-rose-500/20"
                              >
                                <Trash2 className="h-3 w-3" /> 删除项目
                              </button>
                            </div>
                          )}
                        </div>
                      </div>

                      {/* Row 2: Mode · Episodes · Total duration */}
                      <div className="flex items-center gap-1.5 text-[10px] text-zinc-400">
                        <span className="rounded bg-[#222734] px-1.5 py-0.5 text-zinc-200">
                          {MODE_LABELS[proj.mode]}
                        </span>
                        <span>{epCount} 集</span>
                        <span>·</span>
                        <span className="font-mono">{formatDurationShort(proj.total_duration_ms)}</span>
                      </div>

                      {/* Row 3: 2px thin progress bar + updated date */}
                      <div className="flex items-center gap-2">
                        <div className="h-[2px] flex-1 overflow-hidden rounded-full bg-[#252a36]">
                          <div
                            className="h-full rounded-full transition-all"
                            style={{
                              width: `${progressPct}%`,
                              backgroundColor: stage === "final" ? "#34d399" : preset.glow,
                            }}
                          />
                        </div>
                        <span className="shrink-0 font-mono text-[9px] text-zinc-500">
                          {new Date(proj.updated_at).toLocaleDateString("zh-CN", { month: "2-digit", day: "2-digit" })}
                        </span>
                      </div>
                    </div>
                  </div>
                );
              })}
            </div>
          )}
        </aside>

        {/* Right Detail Stage */}
        <section className="min-w-0 flex-1 space-y-4">
          {!selected ? (
            <div className="flex h-72 items-center justify-center rounded-2xl border border-[#222631] bg-[#13161d] text-xs text-zinc-500">
              选择左侧作品，查看剧集进度、角色阵容与算力计量。
            </div>
          ) : (
            <>
              {/* Spotify-Style Album Hero Card with Cover Ambient Glow */}
              <div
                className="relative overflow-hidden rounded-2xl border border-[#262b38] bg-[#13161d] p-5"
                style={{
                  backgroundImage: selectedPreset
                    ? `radial-gradient(circle at 12% 20%, ${selectedPreset.glow}24 0%, transparent 54%)`
                    : undefined,
                }}
              >
                <div className="flex flex-col gap-5 sm:flex-row sm:items-center">
                  <ProjectCoverArt
                    projectId={selected.project_id}
                    title={selected.title}
                    mode={selected.mode}
                    coverUrl={selected.cover_url}
                    coverPreset={selected.cover_preset}
                    size="lg"
                    editable
                    onUploadCover={(f) => void handleHeroCoverUpload(f)}
                  />

                  <div className="min-w-0 flex-1 space-y-3">
                    <div className="flex flex-wrap items-start justify-between gap-3">
                      <div className="min-w-0">
                        <div className="flex flex-wrap items-center gap-2">
                          <h2
                            className="truncate text-2xl font-bold tracking-tight text-white"
                            title={`项目 ID: ${selected.project_id}`}
                          >
                            {selected.title}
                          </h2>
                          <span className="rounded-full border border-white/10 bg-white/5 px-2.5 py-0.5 text-[11px] font-medium text-zinc-200">
                            {MODE_LABELS[selected.mode]}
                          </span>
                          <span
                            className={`rounded-full border px-2 py-0.5 text-[10px] font-medium ${
                              STAGE_STYLES[selected.latest_stage ?? "draft"]
                            }`}
                          >
                            {STAGE_LABELS[selected.latest_stage ?? "draft"]}
                          </span>
                        </div>
                        <p className="mt-1 truncate text-xs text-zinc-400">
                          {selected.description || "悬停左侧封面可上传自定义海报，或在右上角进入最近编辑的剧集继续创作。"}
                        </p>
                      </div>

                      <div className="flex shrink-0 items-center gap-2">
                        <button
                          type="button"
                          onClick={() => void openMembersModal(selected.project_id)}
                          className="inline-flex h-8 items-center gap-1 rounded-lg border border-white/10 bg-black/30 px-2.5 text-xs text-zinc-300 transition hover:border-sky-400/50 hover:text-white"
                          title="管理本项目成员与三审三校角色"
                        >
                          <Users className="h-3 w-3 text-sky-400" /> + 成员
                        </button>
                        <button
                          type="button"
                          onClick={() => {
                            setEditingProject(selected);
                            setModalOpen(true);
                          }}
                          className="inline-flex h-8 items-center gap-1 rounded-lg border border-white/10 bg-black/30 px-2.5 text-xs text-zinc-300 transition hover:border-white/25 hover:text-white"
                        >
                          <Edit3 className="h-3 w-3" /> 编辑
                        </button>
                        <Link
                          href={continueHref}
                          className="inline-flex h-8 items-center gap-1.5 rounded-lg bg-zinc-100 px-3.5 text-xs font-semibold text-zinc-950 shadow transition hover:bg-white"
                        >
                          <span>继续剪辑</span>
                          <ArrowRight className="h-3.5 w-3.5" />
                        </Link>
                      </div>
                    </div>

                    {/* 4 Creative Metric Micro-Cards */}
                    <div className="grid grid-cols-2 gap-2.5 sm:grid-cols-4">
                      <div className="rounded-xl border border-white/5 bg-black/25 px-3 py-2">
                        <div className="text-[10px] text-zinc-500">剧集数</div>
                        <div className="mt-0.5 font-mono text-base font-semibold text-white">
                          {selected.episode_count ?? selected.episodes.length}
                        </div>
                      </div>
                      <div className="rounded-xl border border-white/5 bg-black/25 px-3 py-2">
                        <div className="text-[10px] text-zinc-500">成片时长</div>
                        <div className="mt-0.5 font-mono text-base font-semibold text-sky-300">
                          {formatDurationShort(selected.total_duration_ms)}
                        </div>
                      </div>
                      <div className="rounded-xl border border-white/5 bg-black/25 px-3 py-2">
                        <div className="text-[10px] text-zinc-500">角色卡司</div>
                        <div className="mt-0.5 font-mono text-base font-semibold text-amber-300">
                          {selected.character_count ?? 0}
                        </div>
                      </div>
                      <div className="rounded-xl border border-white/5 bg-black/25 px-3 py-2">
                        <div className="text-[10px] text-zinc-500">审核状态</div>
                        <div className="mt-0.5 text-sm font-semibold text-emerald-300">
                          {STAGE_LABELS[selected.latest_stage ?? "draft"]}
                        </div>
                      </div>
                    </div>
                  </div>
                </div>
              </div>

              {/* 3-Tab Detail Panel */}
              <div className="rounded-2xl border border-[#242936] bg-[#13161d] p-5">
                <div className="mb-4 flex flex-wrap items-center justify-between gap-3 border-b border-[#212530] pb-3">
                  <div className="flex items-center gap-1">
                    {([
                      ["episodes", `剧集与制作 (${selected.episodes.length})`, SlidersHorizontal],
                      ["cast", `角色阵容 (${selected.character_count ?? 0})`, Users],
                      ["packaging", `节目包装 & Skill`, Radio],
                      ["metering", `算力与计量`, Activity],
                    ] as const).map(([key, label, Icon]) => (
                      <button
                        key={key}
                        type="button"
                        onClick={() => setActiveTab(key)}
                        className={`inline-flex items-center gap-1.5 rounded-lg px-3 py-1.5 text-xs font-medium transition ${
                          activeTab === key
                            ? "bg-[#232836] text-white shadow"
                            : "text-zinc-400 hover:bg-[#1a1e27] hover:text-zinc-200"
                        }`}
                      >
                        <Icon className="h-3.5 w-3.5" />
                        <span>{label}</span>
                      </button>
                    ))}
                  </div>

                  {activeTab === "episodes" && (
                    <form onSubmit={handleCreateEpisode} className="flex flex-wrap items-center gap-1.5">
                      <input
                        className="h-7.5 w-44 rounded-lg border border-[#2a2f3b] bg-[#0e1015] px-2.5 text-xs text-zinc-100 outline-none focus:border-sky-400"
                        placeholder="新增/克隆剧集标题..."
                        value={newEpTitle}
                        onChange={(e) => setNewEpTitle(e.target.value)}
                      />
                      <button
                        type="submit"
                        className="inline-flex h-7.5 items-center gap-1 rounded-lg border border-[#2e3444] bg-[#1c202a] px-2.5 text-xs text-zinc-200 hover:border-zinc-500 hover:text-white"
                      >
                        <Plus className="h-3.5 w-3.5" />
                        <span>新增剧集</span>
                      </button>
                      {selected.episodes.length > 0 && (
                        <button
                          type="button"
                          onClick={() => void handleCloneEpisode()}
                          className="inline-flex h-7.5 items-center gap-1 rounded-lg border border-amber-500/40 bg-amber-500/15 px-2.5 text-xs font-medium text-amber-200 hover:bg-amber-500/25"
                          title="从已设为栏目模板的剧集（或最新一期）继承角色圣经、Skill 套装、固定音频环节与包装垫乐轨"
                        >
                          <Copy className="h-3 w-3" />
                          <span>从模板/上期克隆</span>
                        </button>
                      )}
                    </form>
                  )}
                </div>

                {/* Tab 1: Episodes & Pipeline */}
                {activeTab === "episodes" && (
                  <div className="space-y-2.5">
                    {selected.episodes.map((ep) => {
                      const hasMaster = Boolean(ep.latest_master_asset_id);
                      const isThisPlaying = hasMaster && playingAssetId === ep.latest_master_asset_id && isPlaying;
                      const snapOpen = Boolean(openSnapshotEpIds[ep.episode_id]);

                      return (
                        <div
                          key={ep.episode_id}
                          className="rounded-xl border border-[#232834] bg-[#0f1116] p-3.5 transition hover:border-[#303747]"
                        >
                          <div className="flex flex-wrap items-center justify-between gap-3">
                            {/* Left: EP Badge + Master Mini-Play */}
                            <div className="flex min-w-0 items-center gap-3">
                              <div className="flex items-center gap-2">
                                <span className="rounded-md bg-[#1d222e] px-2 py-1 font-mono text-[11px] font-semibold text-amber-300">
                                  EP{String(ep.episode_number).padStart(2, "0")}
                                </span>
                                {hasMaster && (
                                  <button
                                    type="button"
                                    onClick={() => {
                                      if (isThisPlaying) stopAudio();
                                      else playAsset(ep.latest_master_asset_id!, `${selected.title} · ${ep.title}`);
                                    }}
                                    className="flex h-7 w-7 items-center justify-center rounded-full bg-emerald-500/20 text-emerald-300 ring-1 ring-emerald-500/40 transition hover:bg-emerald-500 hover:text-zinc-950"
                                    title={isThisPlaying ? "暂停成片预览" : "试听最新渲染成片 (Opus)"}
                                  >
                                    {isThisPlaying ? <Pause className="h-3 w-3" /> : <Play className="ml-0.5 h-3 w-3" />}
                                  </button>
                                )}
                              </div>

                              <div className="min-w-0">
                                <div className="flex items-center gap-2">
                                  <span className="truncate text-sm font-medium text-white">{ep.title}</span>
                                  {selected.template_episode_id === ep.episode_id && (
                                    <span className="inline-flex shrink-0 items-center gap-0.5 rounded-full border border-amber-500/45 bg-amber-500/15 px-2 py-0.5 text-[9px] font-medium text-amber-200">
                                      <Star className="h-2.5 w-2.5 fill-current" /> 栏目模板
                                    </span>
                                  )}
                                  <span className="shrink-0 font-mono text-[11px] text-zinc-500">
                                    {formatDurationShort(ep.duration_ms)}
                                  </span>
                                </div>
                                {/* 4-Stage Pipeline Dots */}
                                <div className="mt-1 flex flex-wrap items-center gap-2 text-[10px]">
                                  {[
                                    { label: "剧本", done: Boolean(ep.has_script) },
                                    { label: "画布", done: Boolean(ep.has_canvas) },
                                    { label: "时间轴", done: Boolean(ep.has_timeline) },
                                    { label: "三审", done: ep.review_stage === "final" },
                                  ].map((step) => (
                                    <span
                                      key={step.label}
                                      className={`inline-flex items-center gap-0.5 ${
                                        step.done ? "text-emerald-400" : "text-zinc-600"
                                      }`}
                                    >
                                      {step.done ? (
                                        <Check className="h-2.5 w-2.5" />
                                      ) : (
                                        <span className="h-1.5 w-1.5 rounded-full bg-zinc-700" />
                                      )}
                                      {step.label}
                                    </span>
                                  ))}
                                </div>
                              </div>
                            </div>

                            {/* Right: Stage Pill + 4 Quick Links + Snapshot Toggle */}
                            <div className="flex flex-wrap items-center gap-1.5">
                              <select
                                value={ep.review_stage}
                                onChange={(e) => void handleStageChange(ep.episode_id, e.target.value as ReviewStage)}
                                className={`h-7 rounded-full border px-2.5 text-[10px] font-medium outline-none ${STAGE_STYLES[ep.review_stage]}`}
                              >
                                {(Object.keys(STAGE_LABELS) as ReviewStage[]).map((stage) => (
                                  <option key={stage} value={stage} className="bg-[#14171d] text-zinc-100">
                                    {STAGE_LABELS[stage]}
                                  </option>
                                ))}
                              </select>

                              <div className="mx-1 h-4 w-px bg-[#242936]" />

                              <Link
                                href={`/script?projectId=${encodeURIComponent(selected.project_id)}&episodeId=${encodeURIComponent(ep.episode_id)}`}
                                className="inline-flex h-7 items-center gap-1 rounded-md border border-[#2a2f3b] bg-[#171a22] px-2 text-[11px] text-zinc-200 transition hover:border-sky-500/50 hover:text-sky-300"
                              >
                                <FileText className="h-3 w-3" /> 剧本
                              </Link>
                              <Link
                                href={`/canvas?projectId=${encodeURIComponent(selected.project_id)}&episodeId=${encodeURIComponent(ep.episode_id)}`}
                                className="inline-flex h-7 items-center gap-1 rounded-md border border-[#2a2f3b] bg-[#171a22] px-2 text-[11px] text-zinc-200 transition hover:border-violet-500/50 hover:text-violet-300"
                              >
                                <Workflow className="h-3 w-3" /> 画布
                              </Link>
                              <Link
                                href={`/timeline?projectId=${encodeURIComponent(selected.project_id)}&episodeId=${encodeURIComponent(ep.episode_id)}`}
                                className="inline-flex h-7 items-center gap-1 rounded-md border border-sky-500/40 bg-sky-500/15 px-2 text-[11px] font-semibold text-sky-300 transition hover:bg-sky-500/25 hover:text-white"
                              >
                                <SlidersHorizontal className="h-3 w-3" /> 时间轴
                              </Link>
                              <Link
                                href={`/review?projectId=${encodeURIComponent(selected.project_id)}&episodeId=${encodeURIComponent(ep.episode_id)}`}
                                className="inline-flex h-7 items-center gap-1 rounded-md border border-[#2a2f3b] bg-[#171a22] px-2 text-[11px] text-zinc-200 transition hover:border-emerald-500/50 hover:text-emerald-300"
                              >
                                <ClipboardCheck className="h-3 w-3" /> 三审
                              </Link>

                              <button
                                type="button"
                                onClick={() => void handleSetTemplateEpisode(ep.episode_id)}
                                className={`inline-flex h-7 items-center gap-1 rounded-md border px-2 text-[11px] transition ${
                                  selected.template_episode_id === ep.episode_id
                                    ? "border-amber-500/50 bg-amber-500/20 text-amber-200"
                                    : "border-[#2a2f3b] bg-[#171a22] text-zinc-400 hover:border-amber-500/40 hover:text-amber-200"
                                }`}
                                title="设为栏目模板（日更克隆自动继承）"
                              >
                                <Star className={`h-3 w-3 ${selected.template_episode_id === ep.episode_id ? "fill-current" : ""}`} />
                                <span className="hidden xl:inline">设为栏目模板</span>
                              </button>

                              <button
                                type="button"
                                onClick={() =>
                                  setOpenSnapshotEpIds((prev) => ({
                                    ...prev,
                                    [ep.episode_id]: !snapOpen,
                                  }))
                                }
                                className={`inline-flex h-7 items-center gap-1 rounded-md border px-2 text-[11px] transition ${
                                  snapOpen
                                    ? "border-amber-500/45 bg-amber-500/15 text-amber-200"
                                    : "border-[#2a2f3b] bg-[#171a22] text-zinc-400 hover:text-white"
                                }`}
                                title="展开/收起版本快照"
                              >
                                <History className="h-3 w-3" />
                                {ep.snapshots.length > 0 && <span className="font-mono text-[9px]">{ep.snapshots.length}</span>}
                              </button>
                            </div>
                          </div>

                          {/* Collapsible Version Snapshot Drawer */}
                          {snapOpen && (
                            <div className="mt-3 space-y-2 border-t border-[#202430] pt-3">
                              <div className="flex flex-wrap items-center gap-2">
                                <input
                                  className="h-7 w-56 rounded-md border border-[#2a2f3b] bg-[#14171e] px-2.5 text-xs text-zinc-100 outline-none focus:border-amber-400"
                                  placeholder="快照备注，如：初版混音定稿"
                                  value={snapLabels[ep.episode_id] ?? ""}
                                  onChange={(e) =>
                                    setSnapLabels((prev) => ({ ...prev, [ep.episode_id]: e.target.value }))
                                  }
                                />
                                <button
                                  type="button"
                                  onClick={() => void handleSaveSnapshot(ep.episode_id)}
                                  className="inline-flex h-7 items-center gap-1 rounded-md border border-amber-500/40 bg-amber-500/15 px-2.5 text-[11px] text-amber-200 hover:bg-amber-500/25"
                                >
                                  保存当前版本快照
                                </button>
                              </div>
                              {ep.snapshots.length === 0 ? (
                                <div className="text-[11px] text-zinc-500">暂无历史快照</div>
                              ) : (
                                <div className="space-y-1.5">
                                  {ep.snapshots.map((snap) => (
                                    <div
                                      key={snap.snapshot_id}
                                      className="flex items-center justify-between rounded-lg bg-[#161922] px-3 py-1.5 text-xs"
                                    >
                                      <div className="flex items-center gap-2">
                                        <Clock className="h-3 w-3 text-zinc-500" />
                                        <span className="font-mono text-sky-300">v{snap.version_number}</span>
                                        <span className="text-zinc-200">{snap.label}</span>
                                        <span className="text-[10px] text-zinc-500">
                                          {new Date(snap.created_at).toLocaleString("zh-CN")}
                                        </span>
                                      </div>
                                      <button
                                        type="button"
                                        onClick={() =>
                                          void handleRestoreSnapshot(ep.episode_id, snap.snapshot_id, snap.label)
                                        }
                                        className="inline-flex items-center gap-1 text-[11px] text-amber-300 hover:text-amber-200"
                                      >
                                        <RotateCcw className="h-3 w-3" /> 无损恢复
                                      </button>
                                    </div>
                                  ))}
                                </div>
                              )}
                            </div>
                          )}
                        </div>
                      );
                    })}
                  </div>
                )}

                {/* Tab 2: Character Cast Bible */}
                {activeTab === "cast" && (
                  <div>
                    {loadingCast ? (
                      <div className="py-10 text-center text-xs text-zinc-500">加载角色阵容中...</div>
                    ) : castList.length === 0 ? (
                      <div className="rounded-xl border border-dashed border-[#2a2f3b] py-10 text-center text-xs text-zinc-400">
                        暂无角色圣经记录，前往剧本工作台导入剧本后自动生成角色卡司。
                      </div>
                    ) : (
                      <div className="grid gap-3 sm:grid-cols-2 xl:grid-cols-3">
                        {castList.map((ch, idx) => {
                          const dot = CAST_COLORS[idx % CAST_COLORS.length]!;
                          const hasVoice = Boolean(ch.voice_asset_id);
                          const isPlayingVoice = hasVoice && playingAssetId === ch.voice_asset_id && isPlaying;
                          return (
                            <div
                              key={ch.character_id}
                              className="flex items-center justify-between gap-3 rounded-xl border border-[#232834] bg-[#0f1116] p-3"
                            >
                              <div className="flex min-w-0 items-center gap-2.5">
                                <span
                                  className="flex h-9 w-9 shrink-0 items-center justify-center rounded-full text-xs font-bold"
                                  style={{ backgroundColor: `${dot}22`, color: dot, border: `1px solid ${dot}55` }}
                                >
                                  {ch.name.slice(0, 1)}
                                </span>
                                <div className="min-w-0">
                                  <div className="truncate text-sm font-medium text-white">{ch.name}</div>
                                  <div className="truncate text-[10px] text-zinc-400">
                                    {ch.preferred_tts_plugin_id || "默认 TTS 引擎"}
                                    {ch.default_params?.["voice_id"] ? ` · ${String(ch.default_params["voice_id"])}` : ""}
                                  </div>
                                </div>
                              </div>
                              {hasVoice ? (
                                <button
                                  type="button"
                                  onClick={() => {
                                    if (isPlayingVoice) stopAudio();
                                    else playAsset(ch.voice_asset_id!, `${ch.name} · 参考音色`);
                                  }}
                                  className="flex h-7 w-7 shrink-0 items-center justify-center rounded-full bg-sky-500/20 text-sky-300 hover:bg-sky-500 hover:text-zinc-950"
                                  title="试听角色参考音色"
                                >
                                  {isPlayingVoice ? <Pause className="h-3 w-3" /> : <Play className="ml-0.5 h-3 w-3" />}
                                </button>
                              ) : (
                                <span className="shrink-0 rounded bg-[#1d212b] px-1.5 py-0.5 text-[9px] text-zinc-500">
                                  未绑母带
                                </span>
                              )}
                            </div>
                          );
                        })}
                      </div>
                    )}
                  </div>
                )}

                {/* Tab 3: Broadcast Packaging & Default Skills */}
                {activeTab === "packaging" && (
                  <div className="space-y-4">
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <div>
                        <h3 className="text-sm font-semibold text-white">默认挂载创作 Skill 与电台包装资产</h3>
                        <p className="mt-0.5 text-[11px] text-zinc-400">
                          推送画布入轨时自动铺好片头/片尾 Jingle、转场片花与带自动闪避的新闻/节目垫乐。
                        </p>
                      </div>
                      <button
                        type="button"
                        disabled={savingPkg}
                        onClick={() => void handleSavePackaging()}
                        className="inline-flex h-8 items-center gap-1.5 rounded-lg bg-zinc-100 px-3.5 text-xs font-semibold text-zinc-950 hover:bg-white disabled:opacity-50"
                      >
                        <Save className="h-3.5 w-3.5" /> {savingPkg ? "保存中..." : "保存配置"}
                      </button>
                    </div>

                    <div className="space-y-2 rounded-xl border border-[#232834] bg-[#0f1116] p-3.5">
                      <div className="flex items-center justify-between">
                        <span className="flex items-center gap-1.5 text-xs font-medium text-violet-200">
                          <Sparkles className="h-3.5 w-3.5" /> 项目默认 Skill 套装
                        </span>
                        <label className="flex items-center gap-1.5 text-[11px] text-zinc-400">
                          单期目标时长 (分钟)
                          <input
                            type="number"
                            min={1}
                            max={240}
                            placeholder="可选"
                            className="w-16 rounded border border-[#2a2f3b] bg-[#14171e] px-2 py-0.5 font-mono text-xs text-white outline-none focus:border-violet-400"
                            value={targetDurMinDraft}
                            onChange={(e) => setTargetDurMinDraft(e.target.value)}
                          />
                        </label>
                      </div>
                      <div className="flex flex-wrap gap-1.5">
                        {skillsCatalog.map((sk) => {
                          const on = defaultSkillsDraft.includes(sk.skill_id);
                          return (
                            <button
                              key={sk.skill_id}
                              type="button"
                              onClick={() =>
                                setDefaultSkillsDraft((prev) =>
                                  on ? prev.filter((id) => id !== sk.skill_id) : [...prev, sk.skill_id],
                                )
                              }
                              className={`rounded-full border px-2.5 py-1 text-[11px] transition ${
                                on
                                  ? "border-violet-400 bg-violet-500/20 text-white"
                                  : "border-[#2a2f3b] bg-[#14171e] text-zinc-400 hover:text-white"
                              }`}
                            >
                              {sk.name}
                            </button>
                          );
                        })}
                        {skillsCatalog.length === 0 && (
                          <span className="text-[11px] text-zinc-500">暂无可用 Skill</span>
                        )}
                      </div>
                    </div>

                    <div className="grid gap-3 sm:grid-cols-2">
                      {([
                        ["intro_jingle_asset_id", "默认片头 Jingle", "入轨时置顶在 0:00 并自动顺延开场口播"],
                        ["stinger_asset_id", "转场片花 Stinger", "自动插在每个相邻环节/场次之间"],
                        ["bed_music_asset_id", "节目/新闻垫乐 Bed Music", "铺满全集，默认开启自动闪避 (Auto-Ducking)"],
                        ["outro_jingle_asset_id", "默认片尾 Jingle", "自动衔接在最后一句口播之后"],
                      ] as const).map(([field, label, hint]) => (
                        <div key={field} className="rounded-xl border border-[#232834] bg-[#0f1116] p-3">
                          <div className="text-xs font-medium text-zinc-200">{label}</div>
                          <div className="mt-0.5 text-[10px] text-zinc-500">{hint}</div>
                          <select
                            className="mt-2 w-full rounded-lg border border-[#2a2f3b] bg-[#14171e] px-2.5 py-1.5 text-xs text-zinc-100 outline-none focus:border-sky-400"
                            value={pkgDraft[field] ?? ""}
                            onChange={(e) =>
                              setPkgDraft((prev) => ({
                                ...prev,
                                [field]: e.target.value || null,
                              }))
                            }
                          >
                            <option value="">（不自动铺设）</option>
                            {audioAssets
                              .filter((a) =>
                                field === "bed_music_asset_id"
                                  ? a.kind === "bgm"
                                  : a.kind === "sfx" || a.kind === "bgm",
                              )
                              .map((a) => (
                                <option key={a.media_asset_id} value={a.media_asset_id}>
                                  [{a.kind === "bgm" ? "配乐" : "音效/片花"}] {a.name} ({(a.duration_ms / 1000).toFixed(1)}s)
                                </option>
                              ))}
                          </select>
                        </div>
                      ))}
                    </div>

                    <div className="flex flex-wrap items-center gap-4 rounded-xl border border-[#232834] bg-[#0f1116] px-4 py-2.5 text-xs text-zinc-300">
                      <label className="flex items-center gap-2">
                        <input
                          type="checkbox"
                          checked={pkgDraft.bed_music_auto_ducking ?? true}
                          onChange={(e) =>
                            setPkgDraft((prev) => ({ ...prev, bed_music_auto_ducking: e.target.checked }))
                          }
                        />
                        垫乐自动闪避 (Auto-Ducking)
                      </label>
                      <label className="flex items-center gap-2">
                        垫乐基础电平
                        <input
                          type="number"
                          step={0.5}
                          min={-24}
                          max={6}
                          className="w-16 rounded border border-[#2a2f3b] bg-[#14171e] px-2 py-0.5 font-mono text-xs text-white"
                          value={pkgDraft.bed_music_gain_db ?? -8}
                          onChange={(e) =>
                            setPkgDraft((prev) => ({ ...prev, bed_music_gain_db: Number(e.target.value) || -8 }))
                          }
                        />
                        dB
                      </label>
                    </div>
                  </div>
                )}

                {/* Tab 4: Compute & Plugin Metering (Moved off main Hero!) */}
                {activeTab === "metering" && (
                  <div className="space-y-4">
                    <div className="grid grid-cols-3 gap-3">
                      <div className="rounded-xl border border-[#232834] bg-[#0f1116] p-3">
                        <div className="text-[10px] text-zinc-500">累计插件调用</div>
                        <div className="mt-1 font-mono text-lg font-semibold text-white">{usageTotals.calls}</div>
                      </div>
                      <div className="rounded-xl border border-[#232834] bg-[#0f1116] p-3">
                        <div className="text-[10px] text-zinc-500">累计生成音频</div>
                        <div className="mt-1 font-mono text-lg font-semibold text-sky-300">
                          {usageTotals.durS.toFixed(1)}s
                        </div>
                      </div>
                      <div className="rounded-xl border border-[#232834] bg-[#0f1116] p-3">
                        <div className="text-[10px] text-zinc-500">估算外部费用</div>
                        <div className="mt-1 font-mono text-lg font-semibold text-emerald-300">
                          ${usageTotals.costUsd.toFixed(3)}
                        </div>
                      </div>
                    </div>

                    {selected.plugin_usage.length === 0 ? (
                      <div className="rounded-xl border border-dashed border-[#2a2f3b] py-8 text-center text-xs text-zinc-500">
                        该项目暂无外部插件调用记录
                      </div>
                    ) : (
                      <div className="grid gap-2.5 sm:grid-cols-2 lg:grid-cols-3">
                        {selected.plugin_usage.map((u) => (
                          <div
                            key={`${u.plugin_id}-${u.capability}`}
                            className="rounded-xl border border-[#232834] bg-[#0f1116] px-3.5 py-3 text-xs"
                          >
                            <div className="flex items-center justify-between gap-2">
                              <span className="truncate font-mono font-medium text-zinc-100">{u.plugin_id}</span>
                              <span className="shrink-0 rounded bg-[#1d222e] px-1.5 py-0.5 font-mono text-[9px] text-zinc-400">
                                {u.capability}
                              </span>
                            </div>
                            <div className="mt-2 flex items-center justify-between text-[11px] text-zinc-400">
                              <span>调用 {u.call_count} 次</span>
                              <span className="font-mono text-sky-300">{(u.total_duration_ms / 1000).toFixed(1)}s</span>
                            </div>
                          </div>
                        ))}
                      </div>
                    )}
                  </div>
                )}
              </div>
            </>
          )}
        </section>
      </div>

      {/* Create / Edit Project Modal */}
      <ProjectCreateModal
        open={modalOpen}
        editingProject={editingProject}
        onClose={() => {
          setModalOpen(false);
          setEditingProject(null);
        }}
        onSubmit={handleModalSubmit}
      />

      {/* Project Members & 3-Stage Review Roles Modal */}
      {membersModalOpen && selected && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/75 p-4 backdrop-blur-sm">
          <div className="w-full max-w-lg space-y-4 rounded-2xl border border-[#2a2f3c] bg-[#14171e] p-5 shadow-2xl">
            <div className="flex items-center justify-between border-b border-[#252934] pb-3">
              <div>
                <h3 className="text-sm font-semibold text-white">协作成员 · {selected.title}</h3>
                <p className="text-[11px] text-zinc-400">按制作与广电三审三校角色分配项目权限</p>
              </div>
              <button
                type="button"
                onClick={() => setMembersModalOpen(false)}
                className="rounded p-1 text-zinc-400 hover:bg-[#222630] hover:text-white"
              >
                <X className="h-4 w-4" />
              </button>
            </div>

            <form
              onSubmit={(e) => {
                e.preventDefault();
                if (!addMemberUserId) return;
                void api
                  .upsertProjectMember(selected.project_id, addMemberUserId, addMemberRole)
                  .then(() => openMembersModal(selected.project_id))
                  .catch((err) => setError(err instanceof Error ? err.message : "添加成员失败"));
              }}
              className="flex flex-wrap gap-2"
            >
              <select
                className="studio-input min-w-0 flex-1 py-1.5 text-xs"
                value={addMemberUserId}
                onChange={(e) => setAddMemberUserId(e.target.value)}
              >
                {allUsers.map((u) => (
                  <option key={u.user_id} value={u.user_id}>
                    {u.display_name} ({u.username})
                  </option>
                ))}
              </select>
              <select
                className="studio-input py-1.5 text-xs"
                value={addMemberRole}
                onChange={(e) => setAddMemberRole(e.target.value)}
              >
                <option value="producer">制片人</option>
                <option value="editor">制作 / 剪辑</option>
                <option value="reviewer_1">初审</option>
                <option value="reviewer_2">复审</option>
                <option value="reviewer_3">终审</option>
                <option value="viewer">旁听 / 嘉宾</option>
              </select>
              <button type="submit" className="studio-btn-primary py-1.5 text-xs">
                <Plus className="h-3.5 w-3.5" /> 添加
              </button>
            </form>

            <div className="max-h-64 space-y-1.5 overflow-y-auto">
              {projMembers.length === 0 ? (
                <div className="py-6 text-center text-xs text-zinc-500">
                  暂无独立成员记录（创建者与所属部门成员默认可协作）
                </div>
              ) : (
                projMembers.map((pm) => (
                  <div
                    key={pm.user_id}
                    className="flex items-center justify-between rounded-lg border border-[#252934] bg-[#0e1015] px-3 py-2 text-xs"
                  >
                    <div>
                      <span className="font-medium text-white">{pm.display_name}</span>
                      <span className="ml-2 font-mono text-[10px] text-zinc-500">{pm.username}</span>
                    </div>
                    <div className="flex items-center gap-2">
                      <select
                        className="rounded bg-[#1a1d24] px-2 py-0.5 text-[11px] text-zinc-200 outline-none"
                        value={pm.project_role}
                        onChange={(e) =>
                          void api
                            .upsertProjectMember(selected.project_id, pm.user_id, e.target.value)
                            .then(() => openMembersModal(selected.project_id))
                        }
                      >
                        <option value="producer">制片人</option>
                        <option value="editor">制作 / 剪辑</option>
                        <option value="reviewer_1">初审</option>
                        <option value="reviewer_2">复审</option>
                        <option value="reviewer_3">终审</option>
                        <option value="viewer">旁听 / 嘉宾</option>
                      </select>
                      <button
                        type="button"
                        onClick={() =>
                          void api
                            .removeProjectMember(selected.project_id, pm.user_id)
                            .then(() => openMembersModal(selected.project_id))
                        }
                        className="text-zinc-500 hover:text-rose-300"
                        title="移出项目"
                      >
                        <Trash2 className="h-3.5 w-3.5" />
                      </button>
                    </div>
                  </div>
                ))
              )}
            </div>
          </div>
        </div>
      )}
      {/* Styled Delete Confirmation Modal (replaces browser window.confirm) */}
      {deleteTarget && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center bg-black/75 p-4 backdrop-blur-sm"
          onClick={() => setDeleteTarget(null)}
        >
          <div
            onClick={(e) => e.stopPropagation()}
            className="w-full max-w-sm space-y-4 rounded-2xl border border-rose-500/40 bg-[#14171e] p-5 shadow-2xl"
          >
            <h3 className="text-sm font-semibold text-white">确认删除作品</h3>
            <p className="text-xs leading-relaxed text-zinc-300">
              确定删除作品「<span className="font-semibold text-white">{deleteTarget.title}</span>」及其全部剧集、剧本与时间轴吗？此操作无法撤销。
            </p>
            <div className="flex justify-end gap-2">
              <button
                type="button"
                onClick={() => setDeleteTarget(null)}
                className="rounded-lg border border-[#2a2f3b] bg-[#1a1d24] px-3.5 py-1.5 text-xs text-zinc-300 hover:text-white"
              >
                取消
              </button>
              <button
                type="button"
                onClick={() => void confirmDeleteProject()}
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
