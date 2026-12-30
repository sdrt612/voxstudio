"use client";

import type {
  CharacterBible,
  CreationSkill,
  MediaAsset,
  PluginConfig,
  Project,
  QAReport,
  QuickPromptTemplate,
  ScriptIR,
  ScriptLine,
  ScriptScene,
  SkillCategory,
} from "@voxstudio/contracts";
import {
  AlertTriangle,
  ArrowDown,
  ArrowRight,
  ArrowUp,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  Clock,
  GripVertical,
  Lock,
  Merge,
  Mic,
  Music,
  Plus,
  Redo2,
  Scissors,
  Settings,
  Sparkles,
  Trash2,
  Undo2,
  Unlock,
  Upload,
  Users,
  Wand2,
  X,
} from "lucide-react";
import Link from "next/link";
import { useRouter, useSearchParams } from "next/navigation";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";

import { MicRecordButton } from "@/components/audio/MicRecordButton";
import { MiniWaveformPlayer } from "@/components/audio/MiniWaveformPlayer";
import { EpisodeWorkflowBar } from "@/components/layout/EpisodeWorkflowBar";
import { api, type AsyncJobDTO } from "@/lib/api";
import { splitPromptAndDialogue, stripPromptDirective } from "@/lib/audio-engine/clipEditorUtils";
import {
  readStoredActiveSelection,
  resolveActiveProjectAndEpisode,
  useVoxStore,
} from "@/lib/store";
import { useAutoSave } from "@/lib/useAutoSave";
import { useEpisodeLock } from "@/lib/useEpisodeLock";

import { QuickProduceHero } from "./QuickProduceHero";
import {
  addLineToScene,
  applyQuickTemplateToScene,
  createAudioSlotScene,
  createNewScene,
  deleteLineFromScene,
  deleteScene,
  estimateSceneDurationSec,
  markSceneDirtyIfOmni,
  mergeSceneWithPrev,
  moveLineInScene,
  moveScene,
  renameScene,
  sceneHasOmniTake,
  setSceneProductionMode,
  splitSceneAtLine,
} from "./scriptSceneOps";
import { VOICE_CARDS } from "./voiceCards";

const SEGMENT_TYPES = [
  "开场片头",
  "新闻快讯",
  "脱口秀",
  "嘉宾访谈",
  "听众热线",
  "音乐进歌",
  "广告口播",
  "收尾",
];

function fmtClock(totalSec: number): string {
  const safe = Math.max(0, Math.round(totalSec));
  const m = Math.floor(safe / 60);
  const s = safe % 60;
  return `${String(m).padStart(2, "0")}:${String(s).padStart(2, "0")}`;
}

const RADIO_PROGRAM_TEMPLATES: Array<{ label: string; text: string }> = [
  {
    label: "新闻快讯 (2主播)",
    text: [
      "【片头提示音：新闻整点报时与台标 Jingle】",
      "【BGM：新闻垫乐，干净节奏稳健】",
      "男主播：各位听众早上好，欢迎收听《早间新闻快讯》，我是男主播。",
      "女主播：大家好，我是女主播。首先关注本台刚刚收到的城市交通与气象消息。",
      "男主播：今日早高峰主干道整体畅通，预计午后局地有阵雨，出行请携带雨具。",
      "女主播：接下来进入简讯速递，本市新增三座社区图书馆本周起正式向市民开放。",
    ].join("\n"),
  },
  {
    label: "脱口秀 (3主播)",
    text: [
      "【片头提示音：轻快转场音效】",
      "【BGM：轻松爵士鼓点垫乐】",
      "主理人：欢迎回到《晚间胡侃电台》，今晚的话题是——你买过最离谱的闲置好物是什么？",
      "搭档A：我先来！我去年花三百块淘了台复古胶片机，结果回来发现它其实是个蓝牙音箱！",
      "搭档B：哈哈，这不赚了吗，至少还能听我们节目。",
      "【音效：听众热线提示音】",
      "主理人：说到这儿，第一位听众热线已经接通了，你好！",
    ].join("\n"),
  },
  {
    label: "DJ 音乐台 (1主播)",
    text: [
      "【BGM：温暖城市流行前奏，轻缓铺底】",
      "DJ 小北：这里是城市之声 FM 98.6，深夜音乐陪伴时间，我是 DJ 小北。",
      "DJ 小北：刚才那首吉他前奏是不是一下就把思绪拉回了夏夜晚风里？今晚我们聊点关于老磁带和深夜通勤的故事。",
      "【音效：黑胶唱针落槽声】",
      "【BGM：舒缓独立流行歌曲切入，淡出铺底】",
      "DJ 小北：把音量稍微拧大一点，下面这首歌，送给还在路上回家的你。",
    ].join("\n"),
  },
  {
    label: "圆桌访谈 (6主播)",
    text: [
      "【片头提示音：访谈栏目开场片花】",
      "【BGM：知性温暖访谈垫乐】",
      "主持人：欢迎收听《声音圆桌》，今天演播室一共请到了五位创作者，聊聊 AI 与声音艺术。",
      "主播2：我觉得最惊喜的变化是试错成本大幅下降，导演可以更快听到不同情绪的版本。",
      "主播3：对，不过真正打动人的停顿和呼吸感，依然需要创作者逐段把关。",
      "主播4：尤其做广播剧和音乐节目的时候，节奏留白非常关键。",
      "主播5：我们团队现在会先做多版本盲听，再挑最贴合栏目的声线。",
      "主播6：而且响度和底噪标准化终于不用手动折腾半天了，非常省心！",
    ].join("\n"),
  },
];

const CHAR_DOT_COLORS = ["#38bdf8", "#34d399", "#fbbf24", "#c084fc", "#fb7185", "#22d3ee", "#fb923c", "#f472b6"];

const EMOTION_OPTIONS = ["neutral", "calm", "happy", "sad", "angry", "fearful", "tense", "surprised", "whisper"];
const EMOTION_LABELS_ZH: Record<string, string> = {
  neutral: "自然",
  calm: "沉稳",
  happy: "愉悦",
  sad: "低落",
  angry: "愤怒",
  fearful: "恐惧",
  tense: "紧张",
  surprised: "惊讶",
  whisper: "低语",
  omni_scene: "整场连演",
};

const TTS_PREF_KEY = "voxstudio.prefs.tts_plugin_id";
const LLM_PREF_KEY = "voxstudio.prefs.llm_plugin_id";

const PRESET_VOICE_OPTIONS = [
  { id: "", label: "使用插件默认音色" },
  { id: "male-qn-jingying", label: "男·沉稳精英 (male-qn-jingying)" },
  { id: "male-qn-badao", label: "男·低沉强硬 (male-qn-badao)" },
  { id: "male-qn-qingse", label: "男·青年温和 (male-qn-qingse)" },
  { id: "audiobook_male_1", label: "男·有声书旁白1 (audiobook_male_1)" },
  { id: "audiobook_male_2", label: "男·有声书苍老/沉厚 (audiobook_male_2)" },
  { id: "female-yujie", label: "女·干练冷淡 (female-yujie)" },
  { id: "female-chengshu", label: "女·成熟稳重 (female-chengshu)" },
  { id: "female-shaonv", label: "女·年轻敏锐 (female-shaonv)" },
  { id: "audiobook_female_1", label: "女·有声书旁白 (audiobook_female_1)" },
];

function DiffHighlightedText({ text, qa }: { text: string; qa: QAReport }) {
  if (qa.diffs.length === 0) return null;
  const sorted = [...qa.diffs].sort((a, b) => a.start_index - b.start_index);
  const parts: React.ReactNode[] = [];
  let cursor = 0;

  sorted.forEach((d, idx) => {
    if (d.start_index > cursor) {
      parts.push(<span key={`ok-${idx}`}>{text.slice(cursor, d.start_index)}</span>);
    }
    const seg = text.slice(d.start_index, Math.max(d.end_index, d.start_index)) || "␣";
    parts.push(
      <mark
        key={`err-${idx}`}
        title={`ASR 识别: "${d.actual || "缺失"}" (操作: ${d.op})`}
        className="rounded bg-rose-500/30 px-0.5 text-rose-200 underline decoration-rose-400 decoration-wavy"
      >
        {seg}
      </mark>,
    );
    cursor = Math.max(cursor, d.end_index);
  });

  if (cursor < text.length) {
    parts.push(<span key="tail">{text.slice(cursor)}</span>);
  }

  return (
    <div className="mt-2 rounded-lg border border-rose-500/35 bg-rose-500/10 px-3 py-2 text-xs">
      <div className="mb-1 flex items-center gap-1.5 text-rose-300">
        <AlertTriangle className="h-3.5 w-3.5" />
        <span>
          ASR 反向比对异常 (CER: {(qa.cer * 100).toFixed(1)}%) — 转写：
          <span className="text-slate-200">{qa.transcript}</span>
        </span>
      </div>
      <div className="text-sm text-slate-100">{parts}</div>
    </div>
  );
}

export function ScriptStudioWorkspace() {
  const router = useRouter();
  const searchParams = useSearchParams();
  const [projects, setProjects] = useState<Project[]>([]);
  const [projectId, setProjectId] = useState<string>("");
  const [episodeId, setEpisodeId] = useState<string>("");
  const [characters, setCharacters] = useState<CharacterBible[]>([]);
  const [ttsPlugins, setTtsPlugins] = useState<PluginConfig[]>([]);
  const [llmPlugins, setLlmPlugins] = useState<PluginConfig[]>([]);
  const [voiceAssets, setVoiceAssets] = useState<MediaAsset[]>([]);

  const [selectedTtsId, setSelectedTtsId] = useState<string>("");
  const [selectedLlmId, setSelectedLlmId] = useState<string>("");
  const [productionMode, setProductionMode] = useState<"per_line" | "seed_audio_omni">("per_line");
  const [busySceneId, setBusySceneId] = useState<string | null>(null);
  const [simulateAsrError, setSimulateAsrError] = useState(false);
  const [showCharAdvanced, setShowCharAdvanced] = useState(false);
  const [showImportAdvanced, setShowImportAdvanced] = useState(false);
  const [quickProduceModalOpen, setQuickProduceModalOpen] = useState(false);
  const [manualBypassHero, setManualBypassHero] = useState(
    () => searchParams.get("manual") === "1",
  );
  const [sfxPickerOpen, setSfxPickerOpen] = useState(false);
  const [sfxPickerQuery, setSfxPickerQuery] = useState("");
  const [sfxPickerResults, setSfxPickerResults] = useState<MediaAsset[]>([]);
  const [sfxPickerBusy, setSfxPickerBusy] = useState(false);
  const [dragOverLineId, setDragOverLineId] = useState<string | null>(null);
  const [uploadingLineId, setUploadingLineId] = useState<string | null>(null);
  const [pushingTimeline, setPushingTimeline] = useState(false);
  const [scriptHydratedVer, setScriptHydratedVer] = useState(0);

  const [rawScript, setRawScript] = useState("");
  const [suggestions, setSuggestions] = useState<string[]>([]);
  const [busyLineId, setBusyLineId] = useState<string | null>(null);
  const [busyGlobal, setBusyGlobal] = useState(false);
  const [batchJob, setBatchJob] = useState<AsyncJobDTO | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  const [newCharName, setNewCharName] = useState("");
  const [pinyinDrafts, setPinyinDrafts] = useState<Record<string, { text: string; pinyin: string }>>({});
  const [openPinyinLineIds, setOpenPinyinLineIds] = useState<Record<string, boolean>>({});
  const [openPromptIds, setOpenPromptIds] = useState<Record<string, boolean>>({});
  const [collapsedOmniLines, setCollapsedOmniLines] = useState<Record<string, boolean>>({});
  const [draggingSceneIdx, setDraggingSceneIdx] = useState<number | null>(null);

  const [skillsCatalog, setSkillsCatalog] = useState<CreationSkill[]>([]);
  const [segmentSkillIds, setSegmentSkillIds] = useState<string[]>([]);
  const [quickTemplates, setQuickTemplates] = useState<QuickPromptTemplate[]>([]);
  const [allAudioAssets, setAllAudioAssets] = useState<MediaAsset[]>([]);
  const [composeBusySceneId, setComposeBusySceneId] = useState<string | null>(null);
  const [slotUploadingId, setSlotUploadingId] = useState<string | null>(null);
  const [distillDraft, setDistillDraft] = useState<{
    sceneId: string;
    name: string;
    category: SkillCategory;
    description: string;
    tags: string[];
    content_md: string;
  } | null>(null);

  const {
    scriptPresent,
    scriptPast,
    scriptFuture,
    resetScriptHistory,
    setScript,
    updateScript,
    undoScript,
    redoScript,
    workspaceRefreshNonce,
    aiSplittingEpisodeId,
  } = useVoxStore();
  const seenRefreshRef = useRef(workspaceRefreshNonce);
  const episodeLock = useEpisodeLock(episodeId);

  const flash = (msg: string) => {
    setNotice(msg);
    window.setTimeout(() => setNotice(null), 3500);
  };

  useEffect(() => {
    Promise.all([
      api.listProjects(),
      api.listPlugins("tts"),
      api.listPlugins("llm"),
      api.listMedia(),
      api.listCreationSkills().catch(() => [] as CreationSkill[]),
      api.listQuickPromptTemplates().catch(() => [] as QuickPromptTemplate[]),
    ])
      .then(([projList, ttsList, llmList, allMedia, skillsList, tplList]) => {
        setProjects(projList);
        const enabledTts = ttsList.filter((p) => p.enabled);
        const enabledLlm = llmList.filter((p) => p.enabled);
        setTtsPlugins(enabledTts);
        setLlmPlugins(enabledLlm);
        setVoiceAssets(allMedia.filter((m) => m.kind === "voice_master"));
        setAllAudioAssets(allMedia.filter((m) => m.kind !== "video" && m.kind !== "export_master"));
        setSkillsCatalog(skillsList);
        setQuickTemplates(tplList);
        const savedTts = typeof window !== "undefined" ? window.localStorage.getItem(TTS_PREF_KEY) : null;
        const savedLlm = typeof window !== "undefined" ? window.localStorage.getItem(LLM_PREF_KEY) : null;
        const defaultTts =
          enabledTts.find((p) => p.plugin_id === savedTts)?.plugin_id ??
          enabledTts.find((p) => p.plugin_id === "minimax-tts")?.plugin_id ??
          enabledTts[0]?.plugin_id ??
          "";
        const defaultLlm =
          enabledLlm.find((p) => p.plugin_id === savedLlm)?.plugin_id ??
          enabledLlm.find((p) => p.plugin_id === "minimax-llm")?.plugin_id ??
          enabledLlm[0]?.plugin_id ??
          "";
        setSelectedTtsId(defaultTts);
        setSelectedLlmId(defaultLlm);

        const stored = readStoredActiveSelection();
        const {
          activeProjectId: memProj,
          activeEpisodeId: memEp,
          setActiveSelection,
        } = useVoxStore.getState();
        const resolved = resolveActiveProjectAndEpisode(
          projList,
          searchParams.get("projectId"),
          searchParams.get("episodeId"),
          memProj ?? stored.projectId,
          memEp ?? stored.episodeId,
        );
        if (resolved.projectId) {
          setProjectId(resolved.projectId);
          setEpisodeId(resolved.episodeId);
          setActiveSelection(resolved.projectId, resolved.episodeId || null);
        }
      })
      .catch((err) => setError(err instanceof Error ? err.message : "初始化失败"));
  }, [searchParams]);

  const loadEpisodeData = useCallback(
    async (pId: string, eId: string) => {
      if (!pId || !eId) return;
      try {
        const [chars, ir] = await Promise.all([
          api.listCharacters(pId),
          api.getScript(eId),
        ]);
        setCharacters(chars);
        resetScriptHistory(ir);
        setManualBypassHero(searchParams.get("manual") === "1");
        setScriptHydratedVer((v) => v + 1);
      } catch (err) {
        setError(err instanceof Error ? err.message : "加载剧本失败");
      }
    },
    [resetScriptHistory, searchParams],
  );

  useEffect(() => {
    void loadEpisodeData(projectId, episodeId);
  }, [projectId, episodeId, loadEpisodeData]);

  // Reload script & characters seamlessly when AI Producer commits via workspace_updated SSE
  useEffect(() => {
    if (workspaceRefreshNonce !== seenRefreshRef.current) {
      seenRefreshRef.current = workspaceRefreshNonce;
      if (projectId && episodeId) {
        void loadEpisodeData(projectId, episodeId);
      }
    }
  }, [workspaceRefreshNonce, projectId, episodeId, loadEpisodeData]);

  const currentProject = projects.find((p) => p.project_id === projectId) ?? null;

  useEffect(() => {
    if (currentProject?.default_skill_ids) {
      setSegmentSkillIds(currentProject.default_skill_ids);
    } else {
      setSegmentSkillIds([]);
    }
  }, [currentProject?.project_id]); // eslint-disable-line react-hooks/exhaustive-deps

  const handleUploadLineAudio = async (line: ScriptLine, file: File) => {
    setUploadingLineId(line.line_id);
    setError(null);
    try {
      const fd = new FormData();
      fd.append("file", file);
      fd.append("name", file.name.replace(/\.[^.]+$/, "") || line.line_id);
      fd.append("kind", "dialogue_take");
      if (projectId) fd.append("project_id", projectId);
      const asset = await api.uploadMediaFile(fd);
      setAllAudioAssets((prev) => [asset, ...prev]);
      const newTake = {
        take_id: `take-up-${Date.now().toString(36)}`,
        plugin_id: "human-upload",
        media_asset_id: asset.media_asset_id,
        duration_ms: asset.duration_ms,
        emotion_tag: line.emotion_tag,
        speed_factor: 1.0,
        params: { source: "local_upload", filename: file.name },
        created_at: new Date().toISOString(),
      };
      updateLine(line.line_id, {
        takes: [...line.takes, newTake],
        active_take_id: newTake.take_id,
      });
      flash(`已上传本地音频并存为 Take ${line.takes.length + 1}（原 Take 已保留）：${asset.name}`);
    } catch (err) {
      setError(err instanceof Error ? err.message : "上传音频失败");
    } finally {
      setUploadingLineId(null);
    }
  };

  const loadSfxLibraryPicker = useCallback(async (q: string) => {
    setSfxPickerBusy(true);
    try {
      const [sfxList, rtList] = await Promise.all([
        api.listMedia({ kind: "sfx", reusable_only: true, q: q || undefined, limit: 30 }),
        api.listMedia({ kind: "room_tone", reusable_only: true, q: q || undefined, limit: 15 }),
      ]);
      setSfxPickerResults([...sfxList, ...rtList]);
    } catch (err) {
      setError(err instanceof Error ? err.message : "检索音效库失败");
    } finally {
      setSfxPickerBusy(false);
    }
  }, []);

  useEffect(() => {
    if (!sfxPickerOpen) return;
    const t = window.setTimeout(() => void loadSfxLibraryPicker(sfxPickerQuery), 180);
    return () => window.clearTimeout(t);
  }, [sfxPickerOpen, sfxPickerQuery, loadSfxLibraryPicker]);

  const handleUploadSlotAudio = async (sceneId: string, file: File) => {
    setSlotUploadingId(sceneId);
    setError(null);
    try {
      const fd = new FormData();
      fd.append("file", file);
      fd.append("name", file.name.replace(/\.[^.]+$/, ""));
      fd.append("kind", "dialogue_take");
      if (projectId) fd.append("project_id", projectId);
      const asset = await api.uploadMediaFile(fd);
      setAllAudioAssets((prev) => [asset, ...prev]);
      updateScene(sceneId, (sc) => ({
        ...sc,
        slot_media_asset_id: asset.media_asset_id,
        slot_media_name: asset.name,
        slot_duration_ms: asset.duration_ms,
        target_duration_s: Math.round(asset.duration_ms / 1000),
      }));
      flash(`已上传音频环节素材：${asset.name}`);
    } catch (err) {
      setError(err instanceof Error ? err.message : "上传环节音频失败");
    } finally {
      setSlotUploadingId(null);
    }
  };

  const scriptFingerprint = useCallback((ir: ScriptIR) => JSON.stringify(ir), []);
  const handleAutoSaveScript = useCallback(async (ir: ScriptIR, targetEpId: string) => {
    await api.saveScript(targetEpId, ir);
  }, []);
  const scriptAutoSave = useAutoSave<ScriptIR>({
    enabled: Boolean(episodeId && scriptPresent),
    resourceKey: episodeId,
    hydratedVersion: scriptHydratedVer,
    data: scriptPresent,
    getFingerprint: scriptFingerprint,
    delayMs: 800,
    onSave: handleAutoSaveScript,
  });

  const handleSegment = async () => {
    if (!episodeId || !rawScript.trim()) return;
    setBusyGlobal(true);
    setError(null);
    try {
      const res = await api.segmentScript(episodeId, {
        raw_text: rawScript,
        llm_plugin_id: selectedLlmId || null,
        auto_create_characters: true,
        production_mode: productionMode,
        skill_ids: segmentSkillIds,
      });
      setScript(res.script_ir);
      setCharacters(res.script_ir.characters);
      setSuggestions(res.editing_suggestions);
      setScriptHydratedVer((v) => v + 1);
      flash(`AI 自动分场完成（${res.script_ir.scenes.length} 场）`);
    } catch (err) {
      setError(err instanceof Error ? err.message : "AI 分场失败");
    } finally {
      setBusyGlobal(false);
    }
  };

  const handlePushToTimeline = async () => {
    if (!episodeId) return;
    setPushingTimeline(true);
    setError(null);
    try {
      await scriptAutoSave.flushNow();
      await api.pushScriptToTimeline(episodeId, {
        apply_broadcast_packaging: true,
        auto_synthesize_missing: false,
      });
      router.push(
        `/timeline?projectId=${encodeURIComponent(projectId)}&episodeId=${encodeURIComponent(episodeId)}&compiled=1`,
      );
    } catch (err) {
      setError(err instanceof Error ? err.message : "进入剪辑台失败");
      setPushingTimeline(false);
    }
  };

  const updateLine = (lineId: string, patch: Partial<ScriptLine>) => {
    if (!scriptPresent) return;
    const isContentEdit =
      "text" in patch ||
      "character_id" in patch ||
      "emotion_tag" in patch ||
      "speed_factor" in patch ||
      "pinyin_overrides" in patch;
    const next: ScriptIR = {
      ...scriptPresent,
      scenes: scriptPresent.scenes.map((scene) => {
        if (!scene.lines.some((l) => l.line_id === lineId)) return scene;
        const updatedScene: ScriptScene = {
          ...scene,
          lines: scene.lines.map((l) => (l.line_id === lineId ? { ...l, ...patch } : l)),
        };
        return isContentEdit ? markSceneDirtyIfOmni(updatedScene) : updatedScene;
      }),
    };
    setScript(next);
  };

  const updateScene = (sceneId: string, updater: (sc: ScriptScene) => ScriptScene) => {
    if (!scriptPresent) return;
    setScript({
      ...scriptPresent,
      scenes: scriptPresent.scenes.map((sc) => (sc.scene_id === sceneId ? updater(sc) : sc)),
    });
  };

  const handleComposeScenePrompt = async (scene: ScriptScene, mode: "director" | "radio_rewrite" = "director") => {
    setComposeBusySceneId(scene.scene_id);
    setError(null);
    try {
      const effectiveSkillIds =
        scene.attached_skill_ids && scene.attached_skill_ids.length > 0
          ? scene.attached_skill_ids
          : currentProject?.default_skill_ids ?? [];
      const charNameById = Object.fromEntries(characters.map((c) => [c.character_id, c.name]));
      const uniqChars = Array.from(new Set(scene.lines.map((ln) => charNameById[ln.character_id] || "角色")));
      const res = await api.composeDirectorPrompt({
        scene_title: scene.title,
        scene_description: scene.description,
        program_type: currentProject?.mode === "radio_program" ? currentProject.program_format || "radio_program" : currentProject?.mode || "radio_drama",
        characters: uniqChars,
        lines: scene.lines.map((ln) => ({
          speaker: charNameById[ln.character_id] || "角色",
          text: stripPromptDirective(ln.text) || ln.text,
          emotion_tag: ln.emotion_tag,
          sfx_hints: ln.sfx_hints,
        })),
        skill_ids: effectiveSkillIds,
        base_prompt: scene.director_prompt || "",
        mode,
        llm_plugin_id: selectedLlmId || null,
        project_id: projectId || null,
      });
      updateScene(scene.scene_id, (sc) =>
        markSceneDirtyIfOmni({
          ...sc,
          director_prompt: res.prompt,
          attached_skill_ids: effectiveSkillIds,
        }),
      );
      setOpenPromptIds((p) => ({ ...p, [`scene:${scene.scene_id}`]: true }));
      flash(`已通过 ${res.llm_plugin_id} 润色导演 Prompt（挂载 ${res.used_skills.length} 个 Skill）`);
    } catch (err) {
      setError(err instanceof Error ? err.message : "AI 润色导演 Prompt 失败");
    } finally {
      setComposeBusySceneId(null);
    }
  };

  const handleDistillFromScene = async (scene: ScriptScene, promptText: string) => {
    if (!promptText.trim()) {
      setError("导演 Prompt 为空，请先编写或 AI 润色后再沉淀为 Skill");
      return;
    }
    setComposeBusySceneId(scene.scene_id);
    setError(null);
    try {
      const cat = currentProject?.mode === "radio_program" ? "radio_program" : "seed_audio";
      const draft = await api.distillSkillFromPrompt({
        source_prompt: promptText,
        sample_context: scene.title,
        category: cat,
        llm_plugin_id: selectedLlmId || null,
        project_id: projectId || null,
      });
      setDistillDraft({ sceneId: scene.scene_id, ...draft });
    } catch (err) {
      setError(err instanceof Error ? err.message : "AI 总结 Skill 失败");
    } finally {
      setComposeBusySceneId(null);
    }
  };

  const handleConfirmSaveDistilledSkill = async () => {
    if (!distillDraft) return;
    try {
      const created = await api.createCreationSkill({
        name: distillDraft.name.trim() || "自定义创作规范",
        category: distillDraft.category,
        description: distillDraft.description,
        tags: distillDraft.tags,
        content_md: distillDraft.content_md,
      });
      setSkillsCatalog((prev) => [...prev, created]);
      setDistillDraft(null);
      flash(`已沉淀至 Skill 库：「${created.name}」`);
    } catch (err) {
      setError(err instanceof Error ? err.message : "保存 Skill 失败");
    }
  };

  const handleUpdateProjectTargetDur = async (minutes: number) => {
    if (!currentProject) return;
    const sec = Number.isFinite(minutes) && minutes > 0 ? Math.round(minutes * 60) : null;
    try {
      const updated = await api.updateProject(currentProject.project_id, { target_duration_s: sec });
      setProjects((prev) => prev.map((p) => (p.project_id === updated.project_id ? updated : p)));
      flash(sec ? `已更新目标节目时长为 ${minutes} 分钟` : "已清除目标节目时长");
    } catch (err) {
      setError(err instanceof Error ? err.message : "更新目标时长失败");
    }
  };

  const handleSynthesizeLine = async (line: ScriptLine) => {
    if (!episodeId || !scriptPresent) return;
    setBusyLineId(line.line_id);
    setError(null);
    try {
      // Save latest local edits before synthesizing so backend uses updated text/pinyin/emotion.
      await api.saveScript(episodeId, scriptPresent);
      const res = await api.synthesizeLine(episodeId, line.line_id, {
        tts_plugin_id: selectedTtsId || null,
        run_asr_qa: true,
        simulate_asr_error: simulateAsrError,
      });
      updateLine(line.line_id, res.line);
      flash(`已由 ${res.plugin_id} 合成并完成 ASR 质检`);
    } catch (err) {
      setError(err instanceof Error ? err.message : "单句合成失败");
    } finally {
      setBusyLineId(null);
    }
  };

  const handleSynthesizeSceneOmni = async (sceneId: string) => {
    if (!episodeId || !scriptPresent) return;
    const sceneObj = scriptPresent.scenes.find((s) => s.scene_id === sceneId);
    setBusySceneId(sceneId);
    setError(null);
    try {
      await api.saveScript(episodeId, scriptPresent);
      const res = await api.synthesizeSceneOmni(episodeId, sceneId, {
        tts_plugin_id: selectedTtsId === "jimeng-seed-audio" ? selectedTtsId : "jimeng-seed-audio",
        prompt_override: sceneObj?.director_prompt?.trim() || undefined,
        omni_params: sceneObj?.omni_params ?? undefined,
      });
      setScript(res.script_ir, false);
      flash(
        `已通过 Seed Audio 1.5 整场直出（绑定参考音色：${res.character_refs.length > 0 ? res.character_refs.join("、") : "默认"}）`,
      );
    } catch (err) {
      setError(err instanceof Error ? err.message : "Seed Audio 1.5 整场直出失败");
    } finally {
      setBusySceneId(null);
    }
  };

  const handleSynthesizeAll = async () => {
    if (!episodeId || !scriptPresent) return;
    setBusyGlobal(true);
    setBatchJob(null);
    setError(null);
    try {
      await api.saveScript(episodeId, scriptPresent);
      const job = await api.submitBatchTtsJob(episodeId, {
        only_missing: true,
        tts_plugin_id: selectedTtsId || null,
        run_asr_qa: true,
      });
      setBatchJob(job);
      const done = await api.waitForJob(job.job_id, (prog) => setBatchJob(prog));
      const res = done.result as unknown as { script_ir?: ScriptIR; synthesized_count?: number };
      if (res?.script_ir) {
        setScript(res.script_ir);
      } else {
        const latest = await api.getScript(episodeId);
        setScript(latest);
      }
      flash(`已完成批量合成（新增 ${res?.synthesized_count ?? 0} 句）`);
    } catch (err) {
      setError(err instanceof Error ? err.message : "批量合成失败");
    } finally {
      setBusyGlobal(false);
    }
  };

  const handleAddPinyin = (line: ScriptLine) => {
    const draft = pinyinDrafts[line.line_id];
    if (!draft || !draft.text.trim() || !draft.pinyin.trim()) return;
    const idx = Math.max(0, line.text.indexOf(draft.text.trim()));
    updateLine(line.line_id, {
      pinyin_overrides: [
        ...line.pinyin_overrides,
        { char_index: idx, text: draft.text.trim(), pinyin: draft.pinyin.trim() },
      ],
    });
    setPinyinDrafts((prev) => ({ ...prev, [line.line_id]: { text: "", pinyin: "" } }));
  };

  const handleAddCharacter = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!projectId || !newCharName.trim()) return;
    try {
      const created = await api.createCharacter(projectId, {
        name: newCharName.trim(),
        preferred_tts_plugin_id: selectedTtsId || null,
      });
      setCharacters((prev) => [...prev, created]);
      setNewCharName("");
      flash(`已添加角色「${created.name}」`);
    } catch (err) {
      setError(err instanceof Error ? err.message : "创建角色失败");
    }
  };

  const handleUpdateChar = async (
    charId: string,
    patch: {
      voice_asset_id?: string | null;
      preferred_tts_plugin_id?: string | null;
      default_params?: Record<string, unknown>;
    },
  ) => {
    if (!projectId) return;
    try {
      const updated = await api.updateCharacter(projectId, charId, patch);
      setCharacters((prev) => prev.map((c) => (c.character_id === charId ? updated : c)));
    } catch (err) {
      setError(err instanceof Error ? err.message : "更新角色失败");
    }
  };

  const handleDeleteChar = async (charId: string) => {
    if (!projectId) return;
    try {
      await api.deleteCharacter(projectId, charId);
      setCharacters((prev) => prev.filter((c) => c.character_id !== charId));
    } catch (err) {
      setError(err instanceof Error ? err.message : "删除角色失败");
    }
  };

  const isRadioProgram = currentProject?.mode === "radio_program";
  const rundownStats = useMemo(() => {
    const scenes = scriptPresent?.scenes ?? [];
    const totalEstSec = scenes.reduce((sum, sc) => sum + estimateSceneDurationSec(sc), 0);
    const totalTargetSec = currentProject?.target_duration_s ?? null;
    const delta = totalTargetSec != null ? totalTargetSec - totalEstSec : null;
    return { totalEstSec, totalTargetSec, delta, segmentCount: scenes.length };
  }, [scriptPresent, currentProject?.target_duration_s]);

  if (projects.length === 0) {
    return (
      <div className="studio-card p-10 text-center text-sm text-slate-400">
        当前尚无项目，请先前往「项目管理」创建项目与剧集后再进入文音联动剧本台。
      </div>
    );
  }

  const isAutoSplitting =
    Boolean(episodeId) &&
    (scriptPresent?.scenes.length ?? 0) === 0 &&
    (aiSplittingEpisodeId === episodeId || searchParams.get("autostart") === "1");

  const showHeroEmpty =
    Boolean(episodeId && scriptPresent) &&
    (scriptPresent?.scenes.length ?? 0) === 0 &&
    !manualBypassHero &&
    !isAutoSplitting;

  const quickProduceComplete = (res: { project_id?: string; episode_id?: string }) => {
    const pid = res.project_id || projectId;
    const eid = res.episode_id || episodeId;
    setQuickProduceModalOpen(false);
    router.push(
      `/timeline?projectId=${encodeURIComponent(pid)}&episodeId=${encodeURIComponent(eid)}&fromQuickProduce=1`,
    );
  };

  return (
    <div className="flex h-full min-h-0 flex-col overflow-hidden bg-[#0e0f12] text-zinc-100">
      <EpisodeWorkflowBar
        activeStep="script"
        projects={projects}
        projectId={projectId}
        episodeId={episodeId}
        onSelectProject={(nextProjId, nextEpId) => {
          setProjectId(nextProjId);
          setEpisodeId(nextEpId);
          useVoxStore.getState().setActiveSelection(nextProjId, nextEpId || null);
        }}
        onSelectEpisode={(nextEpId) => {
          setEpisodeId(nextEpId);
          useVoxStore.getState().setActiveSelection(projectId || null, nextEpId || null);
        }}
        saveStatus={scriptAutoSave.status}
        saveError={scriptAutoSave.errorMessage}
        onRetrySave={() => void scriptAutoSave.flushNow()}
        onBeforeNavigate={() => scriptAutoSave.flushNow()}
        lockedByName={episodeLock.lockedByName}
        onTakeoverLock={() => episodeLock.takeoverLock()}
        rightSlot={
          <div className="flex items-center gap-1.5">
            <button
              type="button"
              disabled={busyGlobal || !episodeId}
              onClick={() => setQuickProduceModalOpen(true)}
              className="inline-flex h-7 items-center gap-1 rounded-md border border-violet-500/40 bg-violet-500/15 px-2.5 text-[11px] font-medium text-violet-200 transition hover:bg-violet-500/25 disabled:opacity-40"
              title="粘贴新稿件，一键自动完成分场、配音、配乐并排入时间轴"
            >
              <Sparkles className="h-3 w-3" />
              <span className="hidden lg:inline">一键出初版</span>
            </button>
            {!showHeroEmpty && (
              <>
                <button
                  type="button"
                  disabled={scriptPast.length === 0}
                  onClick={undoScript}
                  className="inline-flex h-7 w-7 items-center justify-center rounded-md border border-[#2a2f3b] bg-[#1b1e25] text-zinc-300 hover:text-white disabled:opacity-30"
                  title="撤销"
                >
                  <Undo2 className="h-3.5 w-3.5" />
                </button>
                <button
                  type="button"
                  disabled={scriptFuture.length === 0}
                  onClick={redoScript}
                  className="inline-flex h-7 w-7 items-center justify-center rounded-md border border-[#2a2f3b] bg-[#1b1e25] text-zinc-300 hover:text-white disabled:opacity-30"
                  title="重做"
                >
                  <Redo2 className="h-3.5 w-3.5" />
                </button>
                <button
                  type="button"
                  disabled={busyGlobal || !scriptPresent?.scenes.length}
                  onClick={() => void handleSynthesizeAll()}
                  className="inline-flex h-7 items-center gap-1 rounded-md border border-[#2a2f3b] bg-[#1b1e25] px-2.5 text-[11px] font-medium text-zinc-100 transition hover:border-sky-500/50 disabled:opacity-40"
                >
                  <Mic className="h-3.5 w-3.5 text-sky-400" />
                  <span>配音缺失台词</span>
                </button>
                <button
                  type="button"
                  disabled={pushingTimeline || !scriptPresent?.scenes.length}
                  onClick={() => void handlePushToTimeline()}
                  className="inline-flex h-7 items-center gap-1 rounded-md bg-sky-500 px-3 text-[11px] font-semibold text-slate-950 transition hover:bg-sky-400 disabled:opacity-40"
                  title="跳过画布，直接排入多轨时间轴试听与精剪"
                >
                  <span>{pushingTimeline ? "排入中…" : "直接进入剪辑台"}</span>
                  <ArrowRight className="h-3.5 w-3.5" />
                </button>
              </>
            )}
          </div>
        }
      />

      {quickProduceModalOpen && episodeId && (
        <QuickProduceHero
          isModal
          episodeId={episodeId}
          defaultMode={currentProject?.mode ?? "radio_drama"}
          skillsCatalog={skillsCatalog}
          selectedSkillIds={segmentSkillIds}
          onChangeSkillIds={setSegmentSkillIds}
          llmPlugins={llmPlugins}
          ttsPlugins={ttsPlugins}
          onClose={() => setQuickProduceModalOpen(false)}
          onComplete={quickProduceComplete}
        />
      )}

      <div className="daw-scroll min-h-0 flex-1 overflow-y-auto px-6 py-5">
      {isAutoSplitting ? (
        <div className="mx-auto max-w-4xl space-y-5 py-10">
          <div className="rounded-2xl border border-cyan-500/30 bg-[#111622] p-6 shadow-xl">
            <div className="flex items-center gap-3">
              <span className="flex h-9 w-9 shrink-0 items-center justify-center rounded-xl bg-cyan-500/15 text-cyan-300 ring-1 ring-cyan-400/30">
                <Sparkles className="h-4 w-4 animate-pulse" />
              </span>
              <div>
                <h2 className="text-sm font-semibold text-white">AI 制作人正在拆解剧本与角色…</h2>
                <p className="mt-0.5 text-xs text-slate-400">
                  正在阅读原文、按场次分离台词与音效，并通过结构自检后自动绑定默认音色与生成初始画布。
                </p>
              </div>
            </div>
            <div className="mt-5 space-y-3">
              <div className="h-3 w-1/3 animate-pulse rounded bg-slate-800" />
              <div className="grid gap-3 md:grid-cols-3">
                <div className="h-24 animate-pulse rounded-xl border border-slate-800 bg-slate-900/60" />
                <div className="h-24 animate-pulse rounded-xl border border-slate-800 bg-slate-900/60" />
                <div className="h-24 animate-pulse rounded-xl border border-slate-800 bg-slate-900/60" />
              </div>
              <div className="h-16 animate-pulse rounded-xl border border-slate-800 bg-slate-900/50" />
            </div>
          </div>
        </div>
      ) : showHeroEmpty ? (
        <QuickProduceHero
          episodeId={episodeId}
          defaultMode={currentProject?.mode ?? "radio_drama"}
          skillsCatalog={skillsCatalog}
          selectedSkillIds={segmentSkillIds}
          onChangeSkillIds={setSegmentSkillIds}
          llmPlugins={llmPlugins}
          ttsPlugins={ttsPlugins}
          onComplete={quickProduceComplete}
          onManualStart={() => setManualBypassHero(true)}
        />
      ) : (
      <div className="space-y-5">

      {notice && (
        <div className="rounded-lg border border-emerald-500/40 bg-emerald-500/10 px-4 py-2 text-xs text-emerald-300">
          {notice}
        </div>
      )}
      {batchJob && batchJob.status !== "succeeded" && (
        <div className="rounded-lg border border-sky-500/40 bg-sky-950/30 px-4 py-2 text-xs">
          <div className="flex items-center justify-between text-sky-200">
            <span>{batchJob.message}</span>
            <span className="font-mono">{batchJob.progress_pct}%</span>
          </div>
          <div className="mt-1.5 h-1.5 overflow-hidden rounded-full bg-[#252934]">
            <div
              className="h-full bg-sky-400 transition-all"
              style={{ width: `${batchJob.progress_pct}%` }}
            />
          </div>
        </div>
      )}
      {error && (
        <div className="rounded-lg border border-rose-500/40 bg-rose-500/10 px-4 py-2 text-sm text-rose-200">
          {error}
        </div>
      )}

      <div className="grid gap-5 lg:grid-cols-12">
        {/* Left: Character Bible + LLM Import */}
        <aside className="space-y-4 lg:col-span-4">
          <div className="studio-card space-y-3 p-4">
            <div className="flex items-center justify-between gap-2 text-sm font-medium text-white">
              <div className="flex items-center gap-2">
                <Users className="h-4 w-4 text-studio-amber" />
                <span>角色音色 ({characters.length})</span>
              </div>
              <button
                type="button"
                onClick={() => setShowCharAdvanced((v) => !v)}
                className="text-[10px] font-normal text-zinc-500 hover:text-zinc-200"
              >
                {showCharAdvanced ? "收起引擎设置" : "高级"}
              </button>
            </div>
            <form onSubmit={handleAddCharacter} className="flex gap-2">
              <input
                className="studio-input flex-1 py-1.5 text-xs"
                placeholder="角色名称，如：林默"
                value={newCharName}
                onChange={(e) => setNewCharName(e.target.value)}
              />
              <button type="submit" className="studio-btn-secondary py-1.5 text-xs">
                <Plus className="h-3.5 w-3.5" />
              </button>
            </form>
            <div className="space-y-1.5">
              {characters.map((ch, idx) => {
                const dotColor = CHAR_DOT_COLORS[idx % CHAR_DOT_COLORS.length]!;
                const unifiedVoiceVal = ch.voice_asset_id
                  ? `asset:${ch.voice_asset_id}`
                  : ch.default_params?.["voice_id"]
                    ? `preset:${String(ch.default_params["voice_id"])}`
                    : "";
                return (
                  <div
                    key={ch.character_id}
                    className="space-y-1.5 rounded-lg border border-studio-border bg-studio-bg px-2.5 py-2 text-xs"
                  >
                    {/* Row 1: color dot + name + voice status + delete */}
                    <div className="flex items-center justify-between gap-2">
                      <div className="flex min-w-0 items-center gap-1.5">
                        <span
                          className="h-2 w-2 shrink-0 rounded-full"
                          style={{ backgroundColor: dotColor }}
                        />
                        <span className="truncate font-medium text-slate-100">{ch.name}</span>
                        {ch.voice_asset_id && (
                          <span className="shrink-0 rounded bg-emerald-500/15 px-1 py-0 text-[9px] text-emerald-300">
                            母带
                          </span>
                        )}
                      </div>
                      <div className="flex items-center gap-1">
                        <MicRecordButton
                          kind="voice_master"
                          projectId={projectId}
                          defaultName={`参考音_${ch.name}`}
                          label="录参考"
                          onRecorded={(asset) => {
                            setVoiceAssets((prev) => [asset, ...prev]);
                            void handleUpdateChar(ch.character_id, { voice_asset_id: asset.media_asset_id });
                            flash(`已录制并绑定「${ch.name}」参考音色母带`);
                          }}
                          onError={(m) => setError(m)}
                        />
                        <button
                          type="button"
                          onClick={() => void handleDeleteChar(ch.character_id)}
                          className="shrink-0 text-slate-500 hover:text-rose-300"
                          title="删除角色"
                        >
                          <Trash2 className="h-3 w-3" />
                        </button>
                      </div>
                    </div>
                    {/* Row 2: Sensory Voice Card picker (default) + optional TTS plugin override */}
                    <div className={showCharAdvanced ? "grid grid-cols-2 gap-1.5" : ""}>
                      <select
                        className="studio-input w-full min-w-0 py-1 text-[10px]"
                        value={unifiedVoiceVal}
                        onChange={(e) => {
                          const val = e.target.value;
                          const nextParams = { ...(ch.default_params ?? {}) };
                          if (!val) {
                            delete nextParams["voice_id"];
                            void handleUpdateChar(ch.character_id, {
                              voice_asset_id: null,
                              default_params: nextParams,
                            });
                          } else if (val.startsWith("asset:")) {
                            delete nextParams["voice_id"];
                            void handleUpdateChar(ch.character_id, {
                              voice_asset_id: val.slice(6),
                              default_params: nextParams,
                            });
                          } else if (val.startsWith("preset:")) {
                            nextParams["voice_id"] = val.slice(7);
                            void handleUpdateChar(ch.character_id, {
                              voice_asset_id: null,
                              default_params: nextParams,
                            });
                          }
                        }}
                        title="按听感选择音色卡或录制参考音母带"
                      >
                        <option value="">自动匹配音色卡</option>
                        {voiceAssets.length > 0 && (
                          <optgroup label="自录/上传参考音">
                            {voiceAssets.map((v) => (
                              <option key={`asset:${v.media_asset_id}`} value={`asset:${v.media_asset_id}`}>
                                {v.voice_rights ? v.name : `⚠️ 未确权 · ${v.name}`}
                              </option>
                            ))}
                          </optgroup>
                        )}
                        <optgroup label="听感音色卡">
                          {VOICE_CARDS.map((card) => (
                            <option key={`preset:${card.voiceId}`} value={`preset:${card.voiceId}`}>
                              {card.label}
                            </option>
                          ))}
                        </optgroup>
                      </select>
                      {showCharAdvanced && (
                        <select
                          className="studio-input min-w-0 py-1 text-[10px]"
                          value={ch.preferred_tts_plugin_id ?? ""}
                          onChange={(e) =>
                            void handleUpdateChar(ch.character_id, {
                              preferred_tts_plugin_id: e.target.value || null,
                            })
                          }
                          title="指定底层语音引擎（留空则自动选择）"
                        >
                          <option value="">自动引擎</option>
                          {ttsPlugins.map((p) => (
                            <option key={p.plugin_id} value={p.plugin_id}>
                              {p.name}
                            </option>
                          ))}
                        </select>
                      )}
                    </div>
                  </div>
                );
              })}
            </div>
          </div>

          <div className="studio-card space-y-3 p-4">
            <div className="flex items-center justify-between">
              <div className="flex items-center gap-2 text-sm font-medium text-white">
                <Wand2 className="h-4 w-4 text-studio-accent" />
                <span>粘贴稿件 · AI 分场</span>
              </div>
              <button
                type="button"
                onClick={() => setShowImportAdvanced((v) => !v)}
                className="inline-flex items-center gap-0.5 text-[10px] text-zinc-500 hover:text-zinc-200"
              >
                {showImportAdvanced ? <ChevronDown className="h-3 w-3" /> : <ChevronRight className="h-3 w-3" />}
                高级引擎设置
              </button>
            </div>
            {currentProject?.mode === "radio_program" && (
              <div className="space-y-1.5">
                <div className="text-[10px] font-medium text-violet-300">广播节目串单模板（一键填充）：</div>
                <div className="flex flex-wrap gap-1.5">
                  {RADIO_PROGRAM_TEMPLATES.map((tpl) => (
                    <button
                      key={tpl.label}
                      type="button"
                      onClick={() => setRawScript(tpl.text)}
                      className="rounded-md border border-violet-500/35 bg-violet-500/10 px-2 py-0.5 text-[10px] text-violet-200 transition hover:bg-violet-500/20 hover:text-white"
                    >
                      {tpl.label}
                    </button>
                  ))}
                </div>
              </div>
            )}
            <textarea
              rows={6}
              className="studio-input w-full text-xs leading-relaxed"
              value={rawScript}
              onChange={(e) => setRawScript(e.target.value)}
              placeholder={
                currentProject?.mode === "radio_program"
                  ? "输入播报稿件，例如：\n男主播：欢迎收听早间资讯。\n女主播：先来看今天大家最关心的城市天气。"
                  : currentProject?.mode === "audiobook"
                    ? "粘贴小说正文或章节，系统将自动识别旁白与角色对话。"
                    : currentProject?.mode === "video_dubbing"
                      ? "粘贴视频解说词或对白脚本，系统将按节奏拆段。"
                      : "每行格式：角色：台词（或点击上方「填入示例」快速体验）"
              }
            />
            <div className="grid grid-cols-2 gap-1 rounded-md border border-studio-border bg-[#0b0d11] p-0.5 text-[10px]">
              {([
                ["per_line", "逐句精细配音"],
                ["seed_audio_omni", "多角色整场连演"],
              ] as const).map(([val, lbl]) => (
                <button
                  key={val}
                  type="button"
                  onClick={() => setProductionMode(val)}
                  className={`rounded py-1 font-medium transition ${
                    productionMode === val
                      ? "bg-studio-accent/20 text-studio-accent"
                      : "text-zinc-400 hover:text-white"
                  }`}
                >
                  {lbl}
                </button>
              ))}
            </div>
            {showImportAdvanced && (
              <div className="space-y-2 rounded-lg border border-studio-border bg-studio-bg p-2.5">
                <div className="grid grid-cols-2 gap-1.5">
                  <select
                    className="studio-input min-w-0 py-1 text-[10px]"
                    value={selectedLlmId}
                    onChange={(e) => {
                      setSelectedLlmId(e.target.value);
                      try { window.localStorage.setItem(LLM_PREF_KEY, e.target.value); } catch { /* ignore */ }
                    }}
                    title="分场模型"
                  >
                    {llmPlugins.map((p) => (
                      <option key={p.plugin_id} value={p.plugin_id}>
                        分场：{p.name}
                      </option>
                    ))}
                  </select>
                  <select
                    className="studio-input min-w-0 py-1 text-[10px]"
                    value={selectedTtsId}
                    onChange={(e) => {
                      setSelectedTtsId(e.target.value);
                      try { window.localStorage.setItem(TTS_PREF_KEY, e.target.value); } catch { /* ignore */ }
                    }}
                    title="默认语音引擎"
                  >
                    {ttsPlugins.map((p) => (
                      <option key={p.plugin_id} value={p.plugin_id}>
                        配音：{p.name}
                      </option>
                    ))}
                  </select>
                </div>
              </div>
            )}
            {/* In-place Skill Capsules & Layer-3 Template Picker */}
            <div className="space-y-1.5 rounded-lg border border-violet-500/25 bg-violet-500/[0.05] p-2">
              <div className="flex items-center justify-between gap-2">
                <span className="inline-flex items-center gap-1 text-[10px] font-medium text-violet-200">
                  已挂载 Skill（{segmentSkillIds.length}）
                  <Link
                    href="/prompts"
                    title="前往工作台设置编辑提示词与 Skill"
                    className="text-zinc-500 hover:text-violet-200"
                  >
                    <Settings className="h-3 w-3" />
                  </Link>
                </span>
                <select
                  className="rounded border border-[#2a2f3b] bg-[#14171e] px-1.5 py-0.5 text-[10px] text-zinc-200 outline-none"
                  value=""
                  onChange={(e) => {
                    const tpl = quickTemplates.find((t) => t.template_id === e.target.value);
                    if (!tpl) return;
                    setRawScript(tpl.template_text);
                    flash(`已载入模板「${tpl.name}」到稿件框`);
                  }}
                >
                  <option value="">套用模板...</option>
                  {quickTemplates.map((tpl) => (
                    <option key={tpl.template_id} value={tpl.template_id}>
                      {tpl.name}
                    </option>
                  ))}
                </select>
              </div>
              <div className="flex flex-wrap gap-1">
                {skillsCatalog.map((sk) => {
                  const active = segmentSkillIds.includes(sk.skill_id);
                  return (
                    <button
                      key={sk.skill_id}
                      type="button"
                      onClick={() =>
                        setSegmentSkillIds((prev) =>
                          active ? prev.filter((id) => id !== sk.skill_id) : [...prev, sk.skill_id],
                        )
                      }
                      className={`rounded-full border px-2 py-0.5 text-[9px] transition ${
                        active
                          ? "border-violet-400 bg-violet-500/25 text-white"
                          : "border-[#2a2f3b] bg-[#12151c] text-zinc-400 hover:text-zinc-200"
                      }`}
                    >
                      {sk.name}
                    </button>
                  );
                })}
              </div>
            </div>
            <button
              type="button"
              disabled={busyGlobal}
              onClick={() => void handleSegment()}
              className="studio-btn-primary w-full text-xs"
            >
              <Sparkles className="h-3.5 w-3.5" />
              <span>{busyGlobal ? "分场中..." : "AI 自动分场"}</span>
            </button>
            {suggestions.length > 0 && (
              <div className="rounded-lg border border-studio-accent/30 bg-studio-accent/5 p-2.5 text-[11px] text-slate-300">
                <div className="mb-1 font-medium text-studio-accent">剪辑节奏建议：</div>
                {suggestions.map((s, idx) => (
                  <p key={idx}>• {s}</p>
                ))}
              </div>
            )}
          </div>
        </aside>

        {/* Right: Script Lines & Takes */}
        <section className="space-y-4 lg:col-span-8">
          <div className="studio-card flex flex-wrap items-center justify-between gap-3 px-4 py-3 text-xs">
            <div className="flex flex-wrap items-center gap-2">
              <button
                type="button"
                onClick={() => {
                  const base = scriptPresent ?? {
                    episode_id: episodeId,
                    characters,
                    scenes: [],
                    version: 1,
                  };
                  setScript(createNewScene(base, isRadioProgram ? "新节目环节" : "新场次"));
                }}
                className="inline-flex items-center gap-1 rounded-md border border-sky-500/40 bg-sky-500/15 px-2.5 py-1 text-[11px] font-medium text-sky-200 hover:bg-sky-500/25"
              >
                <Plus className="h-3.5 w-3.5" />
                {isRadioProgram ? "新建环节" : "新建场次"}
              </button>
              <button
                type="button"
                onClick={() => {
                  const base = scriptPresent ?? {
                    episode_id: episodeId,
                    characters,
                    scenes: [],
                    version: 1,
                  };
                  setScript(createAudioSlotScene(base, "song", "🎵 插入歌曲/垫乐"));
                }}
                className="inline-flex items-center gap-1 rounded-md border border-emerald-500/40 bg-emerald-500/15 px-2 py-1 text-[11px] font-medium text-emerald-200 hover:bg-emerald-500/25"
              >
                <Music className="h-3 w-3" /> 插入歌曲/垫乐
              </button>
              <button
                type="button"
                onClick={() => setSfxPickerOpen((v) => !v)}
                className="inline-flex items-center gap-1 rounded-md border border-amber-500/40 bg-amber-500/15 px-2 py-1 text-[11px] font-medium text-amber-200 hover:bg-amber-500/25"
                title="从全局可复用 520 音效与底噪库搜索、试听并插入"
              >
                <Upload className="h-3 w-3 rotate-180" /> 从音效库添加
              </button>
              <button
                type="button"
                onClick={() => {
                  const base = scriptPresent ?? {
                    episode_id: episodeId,
                    characters,
                    scenes: [],
                    version: 1,
                  };
                  setScript(createAudioSlotScene(base, "field_recording", "🎙️ 现场实录/连线"));
                }}
                className="inline-flex items-center gap-1 rounded-md border border-amber-500/40 bg-amber-500/15 px-2 py-1 text-[11px] font-medium text-amber-200 hover:bg-amber-500/25"
              >
                <Mic className="h-3 w-3" /> 上传实录音频
              </button>
              {scriptPresent && scriptPresent.scenes.length > 1 && (
                <div className="inline-flex items-center gap-1 pl-1">
                  <button
                    type="button"
                    onClick={() =>
                      updateScript((cur) => ({
                        ...cur,
                        scenes: cur.scenes.map((sc) =>
                          sc.scene_kind === "audio_slot" ? sc : { ...sc, production_mode: "seed_audio_omni" },
                        ),
                      }))
                    }
                    className="rounded border border-violet-500/40 bg-violet-500/15 px-2 py-1 text-[10px] font-medium text-violet-200 hover:bg-violet-500/25"
                  >
                    全部整场直出
                  </button>
                  <button
                    type="button"
                    onClick={() =>
                      updateScript((cur) => ({
                        ...cur,
                        scenes: cur.scenes.map((sc) =>
                          sc.scene_kind === "audio_slot" ? sc : { ...sc, production_mode: "per_line" },
                        ),
                      }))
                    }
                    className="rounded border border-sky-500/35 bg-sky-500/10 px-2 py-1 text-[10px] font-medium text-sky-200 hover:bg-sky-500/20"
                  >
                    全部逐句精控
                  </button>
                </div>
              )}
            </div>
            <label className="flex cursor-pointer items-center gap-2 text-slate-300">
              <input
                type="checkbox"
                checked={simulateAsrError}
                onChange={(e) => setSimulateAsrError(e.target.checked)}
              />
              <span>模拟 ASR 错字标红演示</span>
            </label>
          </div>

          {/* Radio Program Rundown & Clock Summary Bar */}
          {isRadioProgram && (
            <div className="studio-card flex flex-wrap items-center justify-between gap-3 border-violet-500/30 bg-violet-500/[0.06] px-4 py-2.5 text-xs">
              <div className="flex flex-wrap items-center gap-3">
                <span className="inline-flex items-center gap-1.5 font-semibold text-violet-200">
                  <Clock className="h-3.5 w-3.5" />
                  节目串联单（{rundownStats.segmentCount} 环节）
                </span>
                <span className="font-mono text-zinc-200">
                  当前估算/实测：<strong className="text-sky-300">{fmtClock(rundownStats.totalEstSec)}</strong>
                </span>
                <label className="flex items-center gap-1 text-zinc-400">
                  目标总长
                  <input
                    type="number"
                    min={1}
                    max={240}
                    defaultValue={
                      rundownStats.totalTargetSec ? Math.round(rundownStats.totalTargetSec / 60) : ""
                    }
                    key={`td-${currentProject?.project_id}-${rundownStats.totalTargetSec ?? "none"}`}
                    onBlur={(e) => {
                      const val = Number(e.target.value);
                      if (e.target.value !== "") void handleUpdateProjectTargetDur(val);
                    }}
                    className="w-14 rounded border border-violet-500/35 bg-[#0e1015] px-1.5 py-0.5 font-mono text-[11px] text-white outline-none"
                    placeholder="分钟"
                  />
                  分钟
                </label>
              </div>
              {rundownStats.delta != null && (
                <span
                  className={`rounded-full border px-2.5 py-0.5 font-mono text-[11px] font-medium ${
                    rundownStats.delta >= 0
                      ? "border-emerald-500/40 bg-emerald-500/15 text-emerald-300"
                      : "border-rose-500/45 bg-rose-500/15 text-rose-300"
                  }`}
                >
                  {rundownStats.delta >= 0
                    ? `余量 ${fmtClock(rundownStats.delta)}`
                    : `超时 ${fmtClock(-rundownStats.delta)}`}
                </span>
              )}
            </div>
          )}

          {sfxPickerOpen && (
            <div className="studio-card space-y-2 border-amber-500/35 bg-[#12151d] p-3 text-xs">
              <div className="flex items-center justify-between gap-2">
                <div className="font-medium text-amber-200">从全局音效库添加（无需 AI · 一键试听与挂载）</div>
                <button
                  type="button"
                  onClick={() => setSfxPickerOpen(false)}
                  className="rounded p-1 text-zinc-400 hover:bg-[#1e222e] hover:text-white"
                >
                  <X className="h-3.5 w-3.5" />
                </button>
              </div>
              <input
                className="w-full rounded-md border border-[#2a2f3b] bg-[#0d0f14] px-2.5 py-1.5 text-xs text-zinc-100 placeholder-zinc-500 outline-none focus:border-amber-400"
                placeholder="搜索音效或底噪（如：雨声、脚步、门铃、剑、UI、雷声）…"
                value={sfxPickerQuery}
                onChange={(e) => setSfxPickerQuery(e.target.value)}
              />
              {sfxPickerBusy ? (
                <div className="py-2 text-[11px] text-zinc-400">正在检索音效库…</div>
              ) : (
                <div className="max-h-56 space-y-1.5 overflow-y-auto pr-1">
                  {sfxPickerResults.length === 0 ? (
                    <div className="py-3 text-center text-[11px] text-zinc-500">未找到匹配音效，可换个关键词重试</div>
                  ) : (
                    sfxPickerResults.map((asset) => (
                      <div
                        key={asset.media_asset_id}
                        className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-[#242936] bg-[#0e1015] px-2.5 py-1.5"
                      >
                        <div className="min-w-0 flex-1">
                          <div className="truncate text-[11px] font-medium text-zinc-100">
                            {asset.name}
                          </div>
                          <div className="flex items-center gap-1.5 text-[10px] text-zinc-500">
                            <span>{asset.kind === "room_tone" ? "底噪" : "音效"}</span>
                            <span>{(asset.duration_ms / 1000).toFixed(1)}s</span>
                            {asset.content_tags?.category && (
                              <span className="truncate text-amber-300/80">{asset.content_tags.category}</span>
                            )}
                          </div>
                        </div>
                        <div className="flex shrink-0 items-center gap-1.5">
                          <button
                            type="button"
                            onClick={() => useVoxStore.getState().playAsset(asset.media_asset_id, asset.name)}
                            className="rounded border border-[#2a2f3b] px-2 py-0.5 text-[10px] text-zinc-200 hover:border-cyan-400 hover:text-cyan-200"
                          >
                            试听
                          </button>
                          <button
                            type="button"
                            onClick={() => {
                              const base = scriptPresent ?? {
                                episode_id: episodeId,
                                characters,
                                scenes: [],
                                version: 1,
                              };
                              const withSlot = createAudioSlotScene(
                                base,
                                asset.kind === "room_tone" ? "bed_music" : "field_recording",
                                asset.name,
                              );
                              const added = withSlot.scenes[withSlot.scenes.length - 1];
                              if (added) {
                                added.slot_media_asset_id = asset.media_asset_id;
                                added.slot_media_name = asset.name;
                                added.slot_duration_ms = asset.duration_ms;
                                added.target_duration_s = Math.max(1, Math.round(asset.duration_ms / 1000));
                              }
                              setScript(withSlot);
                              flash(`已将「${asset.name}」加入剧本串联单`);
                            }}
                            className="rounded border border-amber-500/40 bg-amber-500/15 px-2 py-0.5 text-[10px] text-amber-200 hover:bg-amber-500/25"
                          >
                            + 加入环节
                          </button>
                        </div>
                      </div>
                    ))
                  )}
                </div>
              )}
            </div>
          )}

          {!scriptPresent || scriptPresent.scenes.length === 0 ? (
            <div className="studio-card flex h-44 items-center justify-center text-sm text-slate-500">
              请在左侧粘贴稿件并点击「AI 自动分场」，或点击上方「新建场次」。
            </div>
          ) : (
            scriptPresent.scenes.map((scene, sceneIdx) => {
              const firstLine = scene.lines[0] ?? null;
              const hasOmniTake = sceneHasOmniTake(scene);
              const isOmni =
                scene.production_mode === "seed_audio_omni" ||
                (scene.production_mode == null && hasOmniTake);
              const omniTake =
                firstLine?.takes.find((t) => t.take_id === firstLine.active_take_id && t.emotion_tag === "omni_scene") ??
                firstLine?.takes.find((t) => t.emotion_tag === "omni_scene") ??
                firstLine?.takes[firstLine.takes.length - 1] ??
                null;
              const sceneDirective =
                scene.director_prompt ||
                firstLine?.prompt_directive ||
                (firstLine ? splitPromptAndDialogue(firstLine.text).promptDirective : "");
              const promptExpanded = Boolean(openPromptIds[`scene:${scene.scene_id}`]);
              const linesCollapsed = Boolean(collapsedOmniLines[scene.scene_id]);
              const effectiveSkillIds =
                scene.attached_skill_ids && scene.attached_skill_ids.length > 0
                  ? scene.attached_skill_ids
                  : currentProject?.default_skill_ids ?? [];
              const omniParams = (scene.omni_params ?? {}) as {
                emotion_ref_asset_id?: string | null;
                speed_factor?: number;
                pause_style?: string;
                seed?: number | string;
                seed_locked?: boolean;
              };
              const sceneEstSec = estimateSceneDurationSec(scene);
              const charById = Object.fromEntries(
                characters.map((c, i) => [
                  c.character_id,
                  { name: c.name, color: CHAR_DOT_COLORS[i % CHAR_DOT_COLORS.length]!, voiceAssetId: c.voice_asset_id },
                ]),
              );
              const charNameById = Object.fromEntries(characters.map((c) => [c.character_id, c.name]));
              const sceneSpeakerNames = Array.from(
                new Set(scene.lines.map((ln) => charNameById[ln.character_id]).filter(Boolean)),
              );

              if (scene.scene_kind === "audio_slot") {
                return (
                  <div
                    key={scene.scene_id}
                    draggable
                    onDragStart={() => setDraggingSceneIdx(sceneIdx)}
                    onDragOver={(e) => {
                      if (draggingSceneIdx !== null && draggingSceneIdx !== sceneIdx) e.preventDefault();
                    }}
                    onDrop={() => {
                      if (draggingSceneIdx !== null && draggingSceneIdx !== sceneIdx && scriptPresent) {
                        setScript(moveScene(scriptPresent, draggingSceneIdx, sceneIdx));
                      }
                      setDraggingSceneIdx(null);
                    }}
                    onDragEnd={() => setDraggingSceneIdx(null)}
                    className="studio-card space-y-3 border-emerald-500/35 bg-emerald-950/10 p-4"
                  >
                    <div className="flex flex-wrap items-center justify-between gap-2 border-b border-emerald-500/20 pb-2.5">
                      <div className="flex flex-wrap items-center gap-2">
                        <GripVertical className="h-4 w-4 cursor-grab text-zinc-500" />
                        <span className="inline-flex items-center gap-1 rounded-full bg-emerald-500/20 px-2 py-0.5 text-[10px] font-semibold text-emerald-300">
                          <Music className="h-3 w-3" /> 非台词音频环节
                        </span>
                        <input
                          className="w-48 rounded border border-transparent bg-transparent px-1 py-0.5 text-sm font-medium text-white outline-none hover:border-[#2a2f3b] focus:border-emerald-400"
                          value={scene.title}
                          onChange={(e) => setScript(renameScene(scriptPresent, scene.scene_id, e.target.value))}
                        />
                        <span className="font-mono text-xs text-emerald-300">{sceneEstSec.toFixed(1)}s</span>
                      </div>
                      <div className="flex items-center gap-1">
                        <button
                          type="button"
                          disabled={sceneIdx === 0}
                          onClick={() => setScript(moveScene(scriptPresent, sceneIdx, sceneIdx - 1))}
                          className="rounded border border-[#2a2f3b] bg-[#161922] p-1 text-zinc-400 hover:text-white disabled:opacity-30"
                        >
                          <ArrowUp className="h-3 w-3" />
                        </button>
                        <button
                          type="button"
                          disabled={sceneIdx === scriptPresent.scenes.length - 1}
                          onClick={() => setScript(moveScene(scriptPresent, sceneIdx, sceneIdx + 1))}
                          className="rounded border border-[#2a2f3b] bg-[#161922] p-1 text-zinc-400 hover:text-white disabled:opacity-30"
                        >
                          <ArrowDown className="h-3 w-3" />
                        </button>
                        <button
                          type="button"
                          onClick={() => setScript(deleteScene(scriptPresent, scene.scene_id))}
                          className="rounded border border-[#2a2f3b] bg-[#161922] p-1 text-zinc-500 hover:text-rose-300"
                        >
                          <Trash2 className="h-3 w-3" />
                        </button>
                      </div>
                    </div>

                    <div className="grid gap-2.5 text-xs sm:grid-cols-4">
                      <label className="block text-[10px] text-zinc-400">
                        环节类型
                        <select
                          className="mt-0.5 w-full rounded border border-[#2a2f3b] bg-[#0e1015] px-2 py-1 text-[11px] text-zinc-100"
                          value={scene.slot_role ?? "song"}
                          onChange={(e) => {
                            const role = e.target.value as NonNullable<ScriptScene["slot_role"]>;
                            const defaultTr =
                              role === "song" || role === "bed_music"
                                ? "bgm"
                                : role === "jingle"
                                  ? "sfx_anchored"
                                  : "dialogue_main";
                            updateScene(scene.scene_id, (sc) => ({
                              ...sc,
                              slot_role: role,
                              slot_track_type: defaultTr,
                            }));
                          }}
                        >
                          <option value="song">🎵 整首歌曲 (Song)</option>
                          <option value="bed_music">🎼 垫乐 (Bed Music)</option>
                          <option value="jingle">✨ 片花 / 台呼 (Jingle)</option>
                          <option value="field_recording">🎙️ 记者现场实录</option>
                          <option value="hotline_clip">📞 听众连线音频</option>
                        </select>
                      </label>
                      <label className="block text-[10px] text-zinc-400">
                        入轨目标轨道
                        <select
                          className="mt-0.5 w-full rounded border border-[#2a2f3b] bg-[#0e1015] px-2 py-1 text-[11px] text-zinc-100"
                          value={scene.slot_track_type ?? "bgm"}
                          onChange={(e) =>
                            updateScene(scene.scene_id, (sc) => ({
                              ...sc,
                              slot_track_type: e.target.value as NonNullable<ScriptScene["slot_track_type"]>,
                            }))
                          }
                        >
                          <option value="bgm">背景音乐轨 (BGM)</option>
                          <option value="dialogue_main">主对白轨 (实录/连线)</option>
                          <option value="sfx_anchored">锚定音效轨 (片花/台呼)</option>
                        </select>
                      </label>
                      <label className="block text-[10px] text-zinc-400 sm:col-span-2">
                        绑定资产库音频
                        <select
                          className="mt-0.5 w-full rounded border border-[#2a2f3b] bg-[#0e1015] px-2 py-1 text-[11px] text-zinc-100"
                          value={scene.slot_media_asset_id ?? ""}
                          onChange={(e) => {
                            const found = allAudioAssets.find((a) => a.media_asset_id === e.target.value);
                            updateScene(scene.scene_id, (sc) => ({
                              ...sc,
                              slot_media_asset_id: found?.media_asset_id ?? null,
                              slot_media_name: found?.name ?? null,
                              slot_duration_ms: found?.duration_ms ?? sc.slot_duration_ms,
                              target_duration_s: found ? Math.round(found.duration_ms / 1000) : sc.target_duration_s,
                            }));
                          }}
                        >
                          <option value="">（从资产库选择或右侧上传/直录）</option>
                          {allAudioAssets.map((a) => (
                            <option key={a.media_asset_id} value={a.media_asset_id}>
                              [{a.kind}] {a.name} ({(a.duration_ms / 1000).toFixed(1)}s)
                            </option>
                          ))}
                        </select>
                      </label>
                    </div>

                    <div className="flex flex-wrap items-center gap-2 text-xs">
                      <label className="inline-flex cursor-pointer items-center gap-1 rounded border border-[#2a2f3b] bg-[#161922] px-2.5 py-1 text-[11px] text-zinc-200 hover:border-emerald-400">
                        <Upload className="h-3 w-3" />
                        <span>{slotUploadingId === scene.scene_id ? "上传中..." : "上传本地音频"}</span>
                        <input
                          type="file"
                          accept="audio/*"
                          className="hidden"
                          onChange={(e) => {
                            const f = e.target.files?.[0];
                            if (f) void handleUploadSlotAudio(scene.scene_id, f);
                            e.target.value = "";
                          }}
                        />
                      </label>
                      <MicRecordButton
                        kind="dialogue_take"
                        projectId={projectId}
                        defaultName={scene.title}
                        label="麦克风直录"
                        compact={false}
                        onRecorded={(asset) => {
                          setAllAudioAssets((prev) => [asset, ...prev]);
                          updateScene(scene.scene_id, (sc) => ({
                            ...sc,
                            slot_media_asset_id: asset.media_asset_id,
                            slot_media_name: asset.name,
                            slot_duration_ms: asset.duration_ms,
                            target_duration_s: Math.round(asset.duration_ms / 1000),
                          }));
                          flash(`已录制并绑定「${asset.name}」`);
                        }}
                        onError={(m) => setError(m)}
                      />
                      <label className="ml-auto flex items-center gap-1.5 text-[10px] text-zinc-400">
                        电平(dB)
                        <input
                          type="number"
                          step={0.5}
                          className="w-14 rounded border border-[#2a2f3b] bg-[#0e1015] px-1.5 py-0.5 font-mono text-[11px] text-zinc-100"
                          value={scene.slot_gain_db ?? 0}
                          onChange={(e) =>
                            updateScene(scene.scene_id, (sc) => ({ ...sc, slot_gain_db: Number(e.target.value) || 0 }))
                          }
                        />
                      </label>
                      <label className="flex items-center gap-1 text-[10px] text-zinc-400">
                        <input
                          type="checkbox"
                          checked={Boolean(scene.slot_auto_ducking)}
                          onChange={(e) =>
                            updateScene(scene.scene_id, (sc) => ({ ...sc, slot_auto_ducking: e.target.checked }))
                          }
                        />
                        自动闪避
                      </label>
                    </div>

                    {scene.slot_media_asset_id && (
                      <MiniWaveformPlayer
                        assetId={scene.slot_media_asset_id}
                        title={scene.slot_media_name ?? scene.title}
                        durationMs={scene.slot_duration_ms ?? 5000}
                      />
                    )}
                  </div>
                );
              }

              return (
                <div
                  key={scene.scene_id}
                  draggable
                  onDragStart={() => setDraggingSceneIdx(sceneIdx)}
                  onDragOver={(e) => {
                    if (draggingSceneIdx !== null && draggingSceneIdx !== sceneIdx) {
                      e.preventDefault();
                    }
                  }}
                  onDrop={() => {
                    if (draggingSceneIdx !== null && draggingSceneIdx !== sceneIdx && scriptPresent) {
                      setScript(moveScene(scriptPresent, draggingSceneIdx, sceneIdx));
                    }
                    setDraggingSceneIdx(null);
                  }}
                  onDragEnd={() => setDraggingSceneIdx(null)}
                  className={`studio-card space-y-3 p-4 transition ${
                    draggingSceneIdx === sceneIdx ? "opacity-60 ring-1 ring-sky-400" : ""
                  }`}
                >
                  {/* Scene Header with HITL Reorder / Rename / Merge / Dirty Flag */}
                  <div className="flex flex-wrap items-center justify-between gap-2 border-b border-studio-border pb-2.5">
                    <div className="flex flex-wrap items-center gap-2">
                      <span
                        className="cursor-grab text-zinc-500 hover:text-zinc-300"
                        title="拖拽上下调整场次/环节顺序"
                      >
                        <GripVertical className="h-4 w-4" />
                      </span>
                      <input
                        className="w-44 rounded border border-transparent bg-transparent px-1 py-0.5 text-sm font-medium text-white outline-none hover:border-[#2a2f3b] focus:border-sky-400 focus:bg-[#0e1015]"
                        value={scene.title}
                        onChange={(e) => setScript(renameScene(scriptPresent, scene.scene_id, e.target.value))}
                        title="点击重命名场次/环节"
                      />
                      {isRadioProgram && (
                        <select
                          className="rounded border border-violet-500/35 bg-[#12151c] px-1.5 py-0.5 text-[10px] text-violet-200 outline-none"
                          value={scene.segment_type ?? ""}
                          onChange={(e) =>
                            updateScene(scene.scene_id, (sc) => ({
                              ...sc,
                              segment_type: e.target.value || null,
                            }))
                          }
                        >
                          <option value="">环节类型</option>
                          {SEGMENT_TYPES.map((st) => (
                            <option key={st} value={st}>{st}</option>
                          ))}
                        </select>
                      )}
                      <span className="text-xs text-slate-500">
                        {scene.lines.length} 句 · <span className="font-mono">{sceneEstSec.toFixed(1)}s</span>
                      </span>
                      {isRadioProgram && (
                        <label className="flex items-center gap-1 text-[10px] text-zinc-400">
                          目标
                          <input
                            type="number"
                            min={0}
                            className="w-12 rounded border border-[#2a2f3b] bg-[#0e1015] px-1 py-0.5 font-mono text-[10px] text-zinc-100 outline-none"
                            placeholder="秒"
                            value={scene.target_duration_s ?? ""}
                            onChange={(e) =>
                              updateScene(scene.scene_id, (sc) => ({
                                ...sc,
                                target_duration_s: e.target.value ? Number(e.target.value) : null,
                              }))
                            }
                          />
                          s
                        </label>
                      )}

                      <div className="flex items-center overflow-hidden rounded-md border border-studio-border bg-studio-bg p-0.5 text-[10px]">
                        <button
                          type="button"
                          onClick={() =>
                            updateScript((cur) => setSceneProductionMode(cur, scene.scene_id, "per_line"))
                          }
                          className={`rounded px-2 py-0.5 font-medium transition ${
                            !isOmni ? "bg-sky-500/25 text-sky-200" : "text-zinc-400 hover:text-white"
                          }`}
                        >
                          逐句精控
                        </button>
                        <button
                          type="button"
                          onClick={() =>
                            updateScript((cur) =>
                              setSceneProductionMode(cur, scene.scene_id, "seed_audio_omni"),
                            )
                          }
                          className={`rounded px-2 py-0.5 font-medium transition ${
                            isOmni ? "bg-violet-500/25 text-violet-200" : "text-zinc-400 hover:text-white"
                          }`}
                        >
                          整场直出
                        </button>
                      </div>

                      {scene.is_dirty && (
                        <span className="inline-flex items-center gap-1 rounded-full border border-amber-500/45 bg-amber-500/15 px-2 py-0.5 text-[10px] font-medium text-amber-300">
                          <AlertTriangle className="h-3 w-3" /> 内容已修改 · 建议重抽
                        </span>
                      )}
                    </div>

                    <div className="flex flex-wrap items-center gap-1">
                      <button
                        type="button"
                        disabled={sceneIdx === 0}
                        onClick={() => updateScript((cur) => moveScene(cur, sceneIdx, sceneIdx - 1))}
                        className="rounded border border-[#2a2f3b] bg-[#161922] p-1 text-zinc-400 hover:text-white disabled:opacity-30"
                        title="上移场次"
                      >
                        <ArrowUp className="h-3 w-3" />
                      </button>
                      <button
                        type="button"
                        disabled={sceneIdx === scriptPresent.scenes.length - 1}
                        onClick={() => updateScript((cur) => moveScene(cur, sceneIdx, sceneIdx + 1))}
                        className="rounded border border-[#2a2f3b] bg-[#161922] p-1 text-zinc-400 hover:text-white disabled:opacity-30"
                        title="下移场次"
                      >
                        <ArrowDown className="h-3 w-3" />
                      </button>
                      {sceneIdx > 0 && (
                        <button
                          type="button"
                          onClick={() => setScript(mergeSceneWithPrev(scriptPresent, scene.scene_id))}
                          className="inline-flex items-center gap-1 rounded border border-[#2a2f3b] bg-[#161922] px-1.5 py-1 text-[10px] text-zinc-300 hover:border-sky-400 hover:text-white"
                          title="与上一场次/环节合并"
                        >
                          <Merge className="h-3 w-3" /> 合并上一场
                        </button>
                      )}
                      {scriptPresent.scenes.length > 1 && (
                        <button
                          type="button"
                          onClick={() => setScript(deleteScene(scriptPresent, scene.scene_id))}
                          className="rounded border border-[#2a2f3b] bg-[#161922] p-1 text-zinc-500 hover:border-rose-500/40 hover:text-rose-300"
                          title="删除此场次"
                        >
                          <Trash2 className="h-3 w-3" />
                        </button>
                      )}
                      {isOmni && (
                        <button
                          type="button"
                          disabled={busySceneId === scene.scene_id}
                          onClick={() => void handleSynthesizeSceneOmni(scene.scene_id)}
                          className="ml-1 inline-flex items-center gap-1 rounded-md border border-violet-500/45 bg-violet-500/15 px-2.5 py-1 text-[11px] font-medium text-violet-200 transition hover:bg-violet-500/30 disabled:opacity-50"
                          title="调用即梦 Seed Audio 1.5 将整场多角色对白与音效一次直出"
                        >
                          <Sparkles className="h-3 w-3" />
                          {busySceneId === scene.scene_id ? "场次直出中..." : omniTake ? "重抽整场音频" : "整场 Seed Audio 1.5 直出"}
                        </button>
                      )}
                    </div>
                  </div>

                  {/* Omni Master Panel + Expandable LIVE Director Prompt & SeedAudio Reference Controls */}
                  {isOmni && (
                    <div className="space-y-2.5 rounded-lg border border-violet-500/30 bg-violet-950/15 p-3">
                      <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
                        <div className="flex items-center gap-2">
                          <span className="inline-flex items-center gap-1 rounded bg-violet-500/20 px-1.5 py-0.5 font-medium text-violet-200">
                            <Sparkles className="h-3 w-3" />
                            整场多角色直出母带
                          </span>
                          {omniTake && (
                            <span className="font-mono text-[11px] text-emerald-300">
                              {omniTake.plugin_id} · {(omniTake.duration_ms / 1000).toFixed(2)}s
                            </span>
                          )}
                        </div>
                        <button
                          type="button"
                          onClick={() =>
                            setOpenPromptIds((p) => ({
                              ...p,
                              [`scene:${scene.scene_id}`]: !promptExpanded,
                            }))
                          }
                          className="inline-flex items-center gap-1 rounded border border-violet-500/40 bg-[#14171d] px-2.5 py-1 text-[11px] font-medium text-violet-200 hover:bg-violet-500/20"
                        >
                          {promptExpanded ? <ChevronDown className="h-3.5 w-3.5" /> : <ChevronRight className="h-3.5 w-3.5" />}
                          编辑导演 Prompt 与参考参数
                        </button>
                      </div>

                      {omniTake ? (
                        <MiniWaveformPlayer
                          assetId={omniTake.media_asset_id}
                          title={`${scene.title} · 整场直出`}
                          durationMs={omniTake.duration_ms}
                        />
                      ) : (
                        <div className="rounded border border-dashed border-violet-500/30 bg-[#101217] px-3 py-2 text-[11px] text-zinc-400">
                          尚未生成整场直出音频。下方台词可直接修改，也可展开「编辑导演 Prompt 与参考参数」挂载 Skill 精调后生成。
                        </div>
                      )}

                      {promptExpanded && (
                        <div className="space-y-3 rounded-lg border border-violet-500/25 bg-[#0e1015] p-3">
                          {/* Layer 2 Skill multi-select tags */}
                          <div className="flex flex-wrap items-center gap-1.5">
                            <span className="text-[10px] font-medium text-violet-300">挂载创作 Skill：</span>
                            {skillsCatalog.map((sk) => {
                              const on = effectiveSkillIds.includes(sk.skill_id);
                              return (
                                <button
                                  key={sk.skill_id}
                                  type="button"
                                  onClick={() => {
                                    const nextIds = on
                                      ? effectiveSkillIds.filter((id) => id !== sk.skill_id)
                                      : [...effectiveSkillIds, sk.skill_id];
                                    updateScene(scene.scene_id, (sc) =>
                                      markSceneDirtyIfOmni({ ...sc, attached_skill_ids: nextIds }),
                                    );
                                  }}
                                  className={`rounded-full border px-2 py-0.5 text-[10px] transition ${
                                    on
                                      ? "border-violet-400 bg-violet-500/25 text-white"
                                      : "border-[#2a2f3b] bg-[#14171e] text-zinc-400 hover:text-white"
                                  }`}
                                >
                                  {sk.name}
                                </button>
                              );
                            })}
                          </div>

                          {/* Action Bar: Compose / Quick Template / Distill */}
                          <div className="flex flex-wrap items-center gap-2">
                            <button
                              type="button"
                              disabled={composeBusySceneId === scene.scene_id}
                              onClick={() =>
                                void handleComposeScenePrompt(
                                  scene,
                                  isRadioProgram ? "radio_rewrite" : "director",
                                )
                              }
                              className="inline-flex h-7 items-center gap-1 rounded-md bg-violet-500/25 px-2.5 text-[11px] font-medium text-violet-100 hover:bg-violet-500/40 disabled:opacity-50"
                            >
                              <Wand2 className="h-3 w-3" />
                              {composeBusySceneId === scene.scene_id ? "润色中..." : "AI 润色导演 Prompt"}
                            </button>

                            <select
                              className="h-7 rounded-md border border-[#2a2f3b] bg-[#14171e] px-2 text-[11px] text-zinc-200 outline-none"
                              value=""
                              onChange={(e) => {
                                const tpl = quickTemplates.find((t) => t.template_id === e.target.value);
                                if (!tpl) return;
                                const rendered = applyQuickTemplateToScene(tpl, scene, charNameById);
                                updateScene(scene.scene_id, (sc) =>
                                  markSceneDirtyIfOmni({ ...sc, director_prompt: rendered }),
                                );
                                flash(`已套用模板「${tpl.name}」`);
                              }}
                            >
                              <option value="">套用变量模板...</option>
                              {quickTemplates.map((tpl) => (
                                <option key={tpl.template_id} value={tpl.template_id}>
                                  {tpl.name}
                                </option>
                              ))}
                            </select>

                            <button
                              type="button"
                              disabled={composeBusySceneId === scene.scene_id || !sceneDirective.trim()}
                              onClick={() => void handleDistillFromScene(scene, sceneDirective)}
                              className="ml-auto inline-flex h-7 items-center gap-1 rounded-md border border-amber-500/40 bg-amber-500/15 px-2.5 text-[11px] text-amber-200 hover:bg-amber-500/25 disabled:opacity-40"
                            >
                              <Sparkles className="h-3 w-3" /> AI 总结为 Skill
                            </button>
                          </div>

                          {/* Live Editable Director Prompt */}
                          <textarea
                            rows={6}
                            className="w-full rounded-lg border border-[#2a2f3b] bg-[#14171e] p-2.5 font-mono text-xs leading-relaxed text-zinc-100 outline-none focus:border-violet-400"
                            value={sceneDirective}
                            onChange={(e) =>
                              updateScene(scene.scene_id, (sc) =>
                                markSceneDirtyIfOmni({ ...sc, director_prompt: e.target.value }),
                              )
                            }
                            placeholder="直接编辑发往 SeedAudio 1.5 的导演 Prompt，或点击上方 AI 润色 / 套用模板..."
                          />

                          {/* Transparent SeedAudio 1.5 Multi-Modal Reference Parameters */}
                          <div className="space-y-2 rounded-lg border border-[#232834] bg-[#12151c] p-2.5 text-[11px]">
                            <div className="flex flex-wrap items-center justify-between gap-2">
                              <span className="font-medium text-zinc-300">SeedAudio 1.5 多形式参考参数</span>
                              <div className="flex flex-wrap gap-1">
                                {sceneSpeakerNames.map((nm) => {
                                  const ch = characters.find((c) => c.name === nm);
                                  return (
                                    <span
                                      key={nm}
                                      className={`rounded px-1.5 py-0.5 text-[10px] ${
                                        ch?.voice_asset_id
                                          ? "bg-emerald-500/20 text-emerald-300"
                                          : "bg-[#1e222e] text-zinc-400"
                                      }`}
                                    >
                                      {nm}：{ch?.voice_asset_id ? "已绑参考音色" : "默认"}
                                    </span>
                                  );
                                })}
                              </div>
                            </div>
                            <div className="grid gap-2 sm:grid-cols-4">
                              <label className="block text-[10px] text-zinc-400 sm:col-span-2">
                                情绪/风格参考音频
                                <select
                                  className="mt-0.5 w-full rounded border border-[#2a2f3b] bg-[#0e1015] px-2 py-1 text-[11px] text-zinc-100 outline-none"
                                  value={omniParams.emotion_ref_asset_id ?? ""}
                                  onChange={(e) =>
                                    updateScene(scene.scene_id, (sc) =>
                                      markSceneDirtyIfOmni({
                                        ...sc,
                                        omni_params: {
                                          ...omniParams,
                                          emotion_ref_asset_id: e.target.value || null,
                                        },
                                      }),
                                    )
                                  }
                                >
                                  <option value="">无（仅按文本与角色音色）</option>
                                  {allAudioAssets.map((a) => (
                                    <option key={a.media_asset_id} value={a.media_asset_id}>
                                      [{a.kind}] {a.name}
                                    </option>
                                  ))}
                                </select>
                              </label>
                              <label className="block text-[10px] text-zinc-400">
                                停顿节奏
                                <select
                                  className="mt-0.5 w-full rounded border border-[#2a2f3b] bg-[#0e1015] px-2 py-1 text-[11px] text-zinc-100 outline-none"
                                  value={omniParams.pause_style ?? "natural"}
                                  onChange={(e) =>
                                    updateScene(scene.scene_id, (sc) =>
                                      markSceneDirtyIfOmni({
                                        ...sc,
                                        omni_params: { ...omniParams, pause_style: e.target.value },
                                      }),
                                    )
                                  }
                                >
                                  <option value="natural">自然</option>
                                  <option value="tight">紧凑气口</option>
                                  <option value="spacious">舒缓留白</option>
                                </select>
                              </label>
                              <label className="block text-[10px] text-zinc-400">
                                语速倍率
                                <input
                                  type="number"
                                  step={0.05}
                                  min={0.7}
                                  max={1.4}
                                  className="mt-0.5 w-full rounded border border-[#2a2f3b] bg-[#0e1015] px-2 py-1 font-mono text-[11px] text-zinc-100 outline-none"
                                  value={omniParams.speed_factor ?? 1.0}
                                  onChange={(e) =>
                                    updateScene(scene.scene_id, (sc) =>
                                      markSceneDirtyIfOmni({
                                        ...sc,
                                        omni_params: {
                                          ...omniParams,
                                          speed_factor: Number(e.target.value) || 1.0,
                                        },
                                      }),
                                    )
                                  }
                                />
                              </label>
                            </div>
                            <div className="flex flex-wrap items-center gap-2">
                              <label className="flex items-center gap-1.5 text-[10px] text-zinc-400">
                                随机 Seed
                                <input
                                  type="number"
                                  className="w-28 rounded border border-[#2a2f3b] bg-[#0e1015] px-2 py-0.5 font-mono text-[11px] text-zinc-100 outline-none"
                                  placeholder="随机"
                                  value={omniParams.seed ?? ""}
                                  onChange={(e) =>
                                    updateScene(scene.scene_id, (sc) => ({
                                      ...sc,
                                      omni_params: {
                                        ...omniParams,
                                        seed: e.target.value ? Number(e.target.value) : undefined,
                                      },
                                    }))
                                  }
                                />
                              </label>
                              <button
                                type="button"
                                onClick={() =>
                                  updateScene(scene.scene_id, (sc) => ({
                                    ...sc,
                                    omni_params: {
                                      ...omniParams,
                                      seed_locked: !omniParams.seed_locked,
                                      seed:
                                        !omniParams.seed_locked && !omniParams.seed
                                          ? Math.floor(Math.random() * 999999)
                                          : omniParams.seed,
                                    },
                                  }))
                                }
                                className={`inline-flex items-center gap-1 rounded border px-2 py-0.5 text-[10px] transition ${
                                  omniParams.seed_locked
                                    ? "border-emerald-500/45 bg-emerald-500/15 text-emerald-300"
                                    : "border-[#2a2f3b] bg-[#14171e] text-zinc-400 hover:text-white"
                                }`}
                              >
                                {omniParams.seed_locked ? <Lock className="h-3 w-3" /> : <Unlock className="h-3 w-3" />}
                                {omniParams.seed_locked ? "已锁定 Seed（可复现）" : "锁定 Seed"}
                              </button>
                            </div>
                          </div>

                          {/* Inline Distilled Skill Save Confirmation */}
                          {distillDraft && distillDraft.sceneId === scene.scene_id && (
                            <div className="space-y-2 rounded-lg border border-amber-500/45 bg-amber-500/10 p-3 text-xs">
                              <div className="flex items-center justify-between">
                                <span className="font-semibold text-amber-200">AI 提炼 Skill 草稿（核对后入库）</span>
                                <button
                                  type="button"
                                  onClick={() => setDistillDraft(null)}
                                  className="text-zinc-400 hover:text-white"
                                >
                                  <X className="h-3.5 w-3.5" />
                                </button>
                              </div>
                              <input
                                className="w-full rounded border border-amber-500/35 bg-[#0e1015] px-2.5 py-1 text-xs text-white outline-none"
                                value={distillDraft.name}
                                onChange={(e) => setDistillDraft({ ...distillDraft, name: e.target.value })}
                              />
                              <textarea
                                rows={4}
                                className="w-full rounded border border-amber-500/35 bg-[#0e1015] p-2 font-mono text-[11px] text-zinc-100 outline-none"
                                value={distillDraft.content_md}
                                onChange={(e) => setDistillDraft({ ...distillDraft, content_md: e.target.value })}
                              />
                              <div className="flex justify-end gap-2">
                                <button
                                  type="button"
                                  onClick={() => setDistillDraft(null)}
                                  className="rounded border border-[#2a2f3b] px-2.5 py-1 text-[11px] text-zinc-300"
                                >
                                  取消
                                </button>
                                <button
                                  type="button"
                                  onClick={() => void handleConfirmSaveDistilledSkill()}
                                  className="rounded bg-amber-400 px-3 py-1 text-[11px] font-semibold text-zinc-950 hover:bg-amber-300"
                                >
                                  确认存入 Skill 库
                                </button>
                              </div>
                            </div>
                          )}
                        </div>
                      )}

                      <div className="flex items-center justify-between pt-1 text-[10px] text-zinc-500">
                        <span>台词随时可编辑（改动后将亮起琥珀标提示重抽，不锁只读）</span>
                        <button
                          type="button"
                          onClick={() =>
                            setCollapsedOmniLines((prev) => ({
                              ...prev,
                              [scene.scene_id]: !linesCollapsed,
                            }))
                          }
                          className="text-violet-300 hover:underline"
                        >
                          {linesCollapsed ? "展开编辑台词" : "收起台词列表"}
                        </button>
                      </div>
                    </div>
                  )}

                  {/* Always-Editable Script Lines (both per_line and seed_audio_omni!) */}
                  {!(isOmni && linesCollapsed) && (
                    <div className="space-y-2">
                      {scene.lines.map((line, lineIdx) => {
                        const activeTake =
                          line.takes.find((t) => t.take_id === line.active_take_id) ??
                          line.takes[line.takes.length - 1] ??
                          null;
                        const draft = pinyinDrafts[line.line_id] ?? { text: "", pinyin: "" };
                        const parsed = splitPromptAndDialogue(line.text);
                        const cleanDialogue = parsed.dialogue;
                        const lineDirective = line.prompt_directive || parsed.promptDirective;
                        const pinyinExpanded = Boolean(openPinyinLineIds[line.line_id]) || line.pinyin_overrides.length > 0;
                        const linePromptExpanded = Boolean(openPromptIds[line.line_id]);
                        const chMeta = charById[line.character_id];

                        return (
                          <div
                            key={line.line_id}
                            onDragOver={(e) => {
                              if (Array.from(e.dataTransfer.types).includes("Files")) {
                                e.preventDefault();
                                setDragOverLineId(line.line_id);
                              }
                            }}
                            onDragLeave={() => setDragOverLineId((cur) => (cur === line.line_id ? null : cur))}
                            onDrop={(e) => {
                              const file = e.dataTransfer.files?.[0];
                              setDragOverLineId(null);
                              if (file && /\.(wav|mp3|flac|m4a|ogg|aac)$/i.test(file.name)) {
                                e.preventDefault();
                                void handleUploadLineAudio(line, file);
                              }
                            }}
                            className={`space-y-2 rounded-lg border bg-studio-bg/80 p-3 transition ${
                              dragOverLineId === line.line_id
                                ? "border-cyan-400 ring-1 ring-cyan-400/50"
                                : "border-studio-border"
                            }`}
                          >
                            <div className="flex flex-wrap items-center gap-2">
                              {chMeta && (
                                <span
                                  className="h-2.5 w-2.5 shrink-0 rounded-full"
                                  style={{ backgroundColor: chMeta.color }}
                                />
                              )}
                              <span className="font-mono text-[10px] text-slate-500" title={`内部 ID: ${line.line_id}`}>
                                #{lineIdx + 1}
                              </span>
                              <select
                                aria-label="选择角色"
                                className="studio-input py-1 text-xs"
                                value={line.character_id}
                                onChange={(e) => updateLine(line.line_id, { character_id: e.target.value })}
                              >
                                {characters.map((ch) => (
                                  <option key={ch.character_id} value={ch.character_id}>
                                    {ch.name}
                                  </option>
                                ))}
                              </select>
                              <select
                                aria-label="选择情绪"
                                className="studio-input py-1 text-xs"
                                value={line.emotion_tag}
                                onChange={(e) => updateLine(line.line_id, { emotion_tag: e.target.value })}
                              >
                                {EMOTION_OPTIONS.map((em) => (
                                  <option key={em} value={em}>
                                    {EMOTION_LABELS_ZH[em] ?? em}
                                  </option>
                                ))}
                              </select>
                              <label className="flex items-center gap-1 text-[11px] text-slate-400">
                                语速
                                <input
                                  type="number"
                                  step={0.1}
                                  min={0.5}
                                  max={2.0}
                                  className="studio-input w-14 py-1 text-xs"
                                  value={line.speed_factor}
                                  onChange={(e) =>
                                    updateLine(line.line_id, { speed_factor: Number(e.target.value) || 1.0 })
                                  }
                                />
                              </label>
                              {!isOmni && (
                                <label className="flex items-center gap-1 text-[11px] text-slate-400">
                                  锁定ms
                                  <input
                                    type="number"
                                    min={0}
                                    className="studio-input w-16 py-1 text-xs"
                                    placeholder="自动"
                                    value={line.target_duration_ms ?? ""}
                                    onChange={(e) =>
                                      updateLine(line.line_id, {
                                        target_duration_ms: e.target.value ? Number(e.target.value) : null,
                                      })
                                    }
                                  />
                                </label>
                              )}
                              <button
                                type="button"
                                onClick={() =>
                                  setOpenPinyinLineIds((p) => ({
                                    ...p,
                                    [line.line_id]: !p[line.line_id],
                                  }))
                                }
                                className="rounded border border-amber-500/30 bg-amber-500/10 px-2 py-0.5 text-[10px] text-amber-200 hover:bg-amber-500/20"
                              >
                                + 多音字{line.pinyin_overrides.length > 0 ? ` (${line.pinyin_overrides.length})` : ""}
                              </button>
                              {lineDirective && !isOmni && (
                                <button
                                  type="button"
                                  onClick={() =>
                                    setOpenPromptIds((p) => ({
                                      ...p,
                                      [line.line_id]: !linePromptExpanded,
                                    }))
                                  }
                                  className="rounded border border-violet-500/30 bg-violet-500/10 px-2 py-0.5 text-[10px] text-violet-200 hover:bg-violet-500/20"
                                >
                                  导演指令
                                </button>
                              )}

                              {/* HITL Line Reorder / Split / Delete Controls */}
                              <div className="ml-auto flex items-center gap-1">
                                {lineIdx > 0 && (
                                  <button
                                    type="button"
                                    onClick={() =>
                                      setScript(splitSceneAtLine(scriptPresent, scene.scene_id, lineIdx))
                                    }
                                    className="inline-flex items-center gap-0.5 rounded border border-[#2a2f3b] bg-[#161922] px-1.5 py-1 text-[10px] text-zinc-300 hover:border-amber-400 hover:text-amber-200"
                                    title="从此句拆分为新的场次/环节"
                                  >
                                    <Scissors className="h-2.5 w-2.5" /> 从此句拆为新场次
                                  </button>
                                )}
                                <button
                                  type="button"
                                  disabled={lineIdx === 0}
                                  onClick={() =>
                                    setScript(moveLineInScene(scriptPresent, scene.scene_id, lineIdx, lineIdx - 1))
                                  }
                                  className="rounded border border-[#2a2f3b] bg-[#161922] p-1 text-zinc-400 hover:text-white disabled:opacity-30"
                                  aria-label="上移此句"
                                  title="上移此句"
                                >
                                  <ArrowUp className="h-3 w-3" />
                                </button>
                                <button
                                  type="button"
                                  disabled={lineIdx === scene.lines.length - 1}
                                  onClick={() =>
                                    setScript(moveLineInScene(scriptPresent, scene.scene_id, lineIdx, lineIdx + 1))
                                  }
                                  className="rounded border border-[#2a2f3b] bg-[#161922] p-1 text-zinc-400 hover:text-white disabled:opacity-30"
                                  aria-label="下移此句"
                                  title="下移此句"
                                >
                                  <ArrowDown className="h-3 w-3" />
                                </button>
                                <button
                                  type="button"
                                  onClick={() =>
                                    setScript(deleteLineFromScene(scriptPresent, scene.scene_id, line.line_id))
                                  }
                                  className="rounded border border-[#2a2f3b] bg-[#161922] p-1 text-zinc-500 hover:border-rose-500/40 hover:text-rose-300"
                                  aria-label="删除此句"
                                  title="删除此句"
                                >
                                  <Trash2 className="h-3 w-3" />
                                </button>
                                {!isOmni && (
                                  <div className="ml-1 flex items-center gap-1">
                                    <label
                                      className="inline-flex cursor-pointer items-center gap-1 rounded border border-[#2a2f3b] bg-[#161922] px-2 py-1 text-[10px] text-zinc-200 hover:border-cyan-400/60 hover:text-cyan-200"
                                      title="上传本地音频 (.wav/.mp3/.flac/.m4a) 作为新 Take，不覆盖原 Take"
                                    >
                                      <Upload className="h-3 w-3 text-cyan-400" />
                                      <span>{uploadingLineId === line.line_id ? "上传中…" : "上传音频"}</span>
                                      <input
                                        type="file"
                                        accept=".wav,.mp3,.flac,.m4a,.ogg,.aac,audio/*"
                                        className="hidden"
                                        disabled={uploadingLineId === line.line_id}
                                        onChange={(e) => {
                                          const f = e.target.files?.[0];
                                          if (f) void handleUploadLineAudio(line, f);
                                          e.target.value = "";
                                        }}
                                      />
                                    </label>
                                    <MicRecordButton
                                      kind="dialogue_take"
                                      projectId={projectId}
                                      defaultName={`${line.line_id}`}
                                      label="直录"
                                      onRecorded={(asset) => {
                                        const newTake = {
                                          take_id: `take-mic-${Date.now().toString(36)}`,
                                          plugin_id: "human-mic",
                                          media_asset_id: asset.media_asset_id,
                                          duration_ms: asset.duration_ms,
                                          emotion_tag: line.emotion_tag,
                                          speed_factor: 1.0,
                                          params: { source: "browser_mic_48k" },
                                          created_at: new Date().toISOString(),
                                        };
                                        updateLine(line.line_id, {
                                          takes: [...line.takes, newTake],
                                          active_take_id: newTake.take_id,
                                        });
                                        flash(`已直录 48kHz WAV 并设为当前 Take（${(asset.duration_ms / 1000).toFixed(1)}s）`);
                                      }}
                                      onError={(m) => setError(m)}
                                    />
                                    <button
                                      type="button"
                                      disabled={busyLineId === line.line_id}
                                      onClick={() => void handleSynthesizeLine(line)}
                                      className="studio-btn-primary py-1 text-xs"
                                    >
                                      <Mic className="h-3.5 w-3.5" />
                                      <span>
                                        {busyLineId === line.line_id
                                          ? "合成中..."
                                          : line.takes.length > 0
                                            ? "重新生成"
                                            : "合成单句"}
                                      </span>
                                    </button>
                                  </div>
                                )}
                              </div>
                            </div>

                            <textarea
                              rows={2}
                              className="studio-input w-full text-sm leading-relaxed"
                              value={cleanDialogue}
                              onChange={(e) => updateLine(line.line_id, { text: e.target.value })}
                            />

                            {linePromptExpanded && lineDirective && !isOmni && (
                              <pre className="max-h-36 overflow-auto whitespace-pre-wrap rounded border border-violet-500/25 bg-[#0e1015] p-2 font-mono text-[10px] text-zinc-400">
                                {lineDirective}
                              </pre>
                            )}

                            {/* Collapsible Pinyin Overrides */}
                            {pinyinExpanded && (
                              <div className="flex flex-wrap items-center gap-2 text-xs">
                                {line.pinyin_overrides.map((po, idx) => (
                                  <span
                                    key={`${po.text}-${idx}`}
                                    className="inline-flex items-center gap-1 rounded-full bg-amber-500/15 px-2.5 py-0.5 text-amber-200 ring-1 ring-amber-500/30"
                                  >
                                    {po.text} → {po.pinyin}
                                    <button
                                      type="button"
                                      onClick={() =>
                                        updateLine(line.line_id, {
                                          pinyin_overrides: line.pinyin_overrides.filter((_, i) => i !== idx),
                                        })
                                      }
                                    >
                                      <X className="h-3 w-3" />
                                    </button>
                                  </span>
                                ))}
                                <input
                                  className="studio-input w-16 py-0.5 text-[11px]"
                                  placeholder="多音字"
                                  value={draft.text}
                                  onChange={(e) =>
                                    setPinyinDrafts((prev) => ({
                                      ...prev,
                                      [line.line_id]: { ...draft, text: e.target.value },
                                    }))
                                  }
                                />
                                <input
                                  className="studio-input w-20 py-0.5 text-[11px]"
                                  placeholder="chong2"
                                  value={draft.pinyin}
                                  onChange={(e) =>
                                    setPinyinDrafts((prev) => ({
                                      ...prev,
                                      [line.line_id]: { ...draft, pinyin: e.target.value },
                                    }))
                                  }
                                />
                                <button
                                  type="button"
                                  onClick={() => handleAddPinyin(line)}
                                  className="studio-btn-secondary py-0.5 text-[11px]"
                                >
                                  + 拼音
                                </button>
                              </div>
                            )}

                            {/* ASR QA Status / Diff */}
                            {!isOmni &&
                              line.qa_report &&
                              (line.qa_report.status === "pass" ? (
                                <div className="flex items-center gap-1.5 text-xs text-emerald-300">
                                  <CheckCircle2 className="h-3.5 w-3.5" />
                                  <span>ASR 反向质检通过 (CER 0.0%)</span>
                                </div>
                              ) : (
                                <DiffHighlightedText text={cleanDialogue} qa={line.qa_report} />
                              ))}

                            {/* Active Take Waveform + Take Switcher (only in per_line mode) */}
                            {!isOmni && activeTake && (
                              <div className="space-y-1.5 pt-1">
                                <div className="flex flex-wrap items-center gap-1.5 text-[11px]">
                                  <span className="text-slate-400">多 Take 抽卡：</span>
                                  {line.takes.map((t, i) => (
                                    <button
                                      key={t.take_id}
                                      type="button"
                                      onClick={() => updateLine(line.line_id, { active_take_id: t.take_id })}
                                      className={`rounded px-2 py-0.5 font-mono ${
                                        t.take_id === activeTake.take_id
                                          ? "bg-studio-accent text-slate-950"
                                          : "bg-studio-surface text-slate-300 hover:bg-slate-700"
                                      }`}
                                    >
                                      Take {i + 1} · {t.plugin_id}
                                    </button>
                                  ))}
                                </div>
                                <MiniWaveformPlayer
                                  assetId={activeTake.media_asset_id}
                                  title={`${line.line_id} · ${cleanDialogue.slice(0, 12)}`}
                                  durationMs={activeTake.duration_ms}
                                />
                              </div>
                            )}
                          </div>
                        );
                      })}

                      <button
                        type="button"
                        onClick={() => setScript(addLineToScene(scriptPresent, scene.scene_id))}
                        className="flex w-full items-center justify-center gap-1 rounded-lg border border-dashed border-[#2c3140] bg-[#101218] py-1.5 text-[11px] text-zinc-400 transition hover:border-sky-500/50 hover:text-sky-300"
                      >
                        <Plus className="h-3.5 w-3.5" /> 添加一句台词
                      </button>
                    </div>
                  )}
                </div>
              );
            })
          )}
        </section>
      </div>
      </div>
      )}
      </div>
    </div>
  );
}
