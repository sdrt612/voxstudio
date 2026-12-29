"use client";

import type {
  CreationSkill,
  PromptCategory,
  QuickPromptTemplate,
  SkillCategory,
  SystemPromptTemplate,
} from "@voxstudio/contracts";
import {
  BookMarked,
  Check,
  Copy,
  FileCode2,
  Loader2,
  Plus,
  RotateCcw,
  Save,
  Sparkles,
  Trash2,
  Wand2,
} from "lucide-react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";

import { api, type ScopedSkillDTO } from "@/lib/api";
import { useVoxStore } from "@/lib/store";

const PROMPT_CATEGORY_LABELS: Record<PromptCategory, string> = {
  script_segment: "剧本拆场与分句",
  director_prompt: "SeedAudio 导演 Prompt",
  canvas_director: "无限画布 AI 导演",
  radio_rewrite: "广播节目口语改写",
  music_qa: "质检与语义配乐",
};

const SKILL_CATEGORY_LABELS: Record<SkillCategory, string> = {
  seed_audio: "SeedAudio 演播规范",
  radio_program: "普通广播节目规范",
  script: "剧本编创规范",
  music: "音乐与音效规范",
  general: "通用规范",
};

const FORMAT_OPTIONS = [
  { id: "news", label: "新闻播报" },
  { id: "talk", label: "脱口秀" },
  { id: "dj", label: "DJ 音乐" },
  { id: "interview", label: "嘉宾访谈" },
];

export function PromptSkillCenterWorkspace() {
  const { activeProjectId, setActiveSelection } = useVoxStore();
  const [projects, setProjects] = useState<Array<{ project_id: string; title: string }>>([]);
  const [selectedScopeProjectId, setSelectedScopeProjectId] = useState<string>(activeProjectId ?? "");
  const [scopeTab, setScopeTab] = useState<"project" | "user" | "system">("system");
  const [tab, setTab] = useState<"system" | "skills" | "templates">("system");
  const [prompts, setPrompts] = useState<SystemPromptTemplate[]>([]);
  const [skills, setSkills] = useState<CreationSkill[]>([]);
  const [templates, setTemplates] = useState<QuickPromptTemplate[]>([]);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  // Layer 1 state
  const [selectedPromptKey, setSelectedPromptKey] = useState<string>("");
  const [promptDraft, setPromptDraft] = useState("");
  const promptTextareaRef = useRef<HTMLTextAreaElement | null>(null);

  // Layer 2 state
  const [selectedSkillId, setSelectedSkillId] = useState<string | null>(null);
  const [isNewSkill, setIsNewSkill] = useState(false);
  const [skillName, setSkillName] = useState("");
  const [skillCategory, setSkillCategory] = useState<SkillCategory>("seed_audio");
  const [skillFormats, setSkillFormats] = useState<string[]>([]);
  const [skillDesc, setSkillDesc] = useState("");
  const [skillTagsText, setSkillTagsText] = useState("");
  const [skillContent, setSkillContent] = useState("");

  // Reverse-distill panel
  const [distillSource, setDistillSource] = useState("");
  const [distillName, setDistillName] = useState("");
  const [distillCategory, setDistillCategory] = useState<SkillCategory>("seed_audio");
  const [distillBusy, setDistillBusy] = useState(false);

  // Layer 3 state
  const [selectedTplId, setSelectedTplId] = useState<string>("");
  const [isNewTpl, setIsNewTpl] = useState(false);
  const [tplName, setTplName] = useState("");
  const [tplCategory, setTplCategory] = useState("seed_audio");
  const [tplDesc, setTplDesc] = useState("");
  const [tplText, setTplText] = useState("");
  const [tplVars, setTplVars] = useState<Record<string, string>>({
    scene: "雨夜钟表铺",
    voice_lock: "陈默音色参考{{char:陈默}}，林夏音色参考{{char:林夏}}",
    lines: "陈默（沉稳压低）：九点五十九分的语音，背景里连雨声都没有。\n林夏（惊讶）：你是说……这是早上录的？",
    bgm_mood: "低沉悬疑弦乐",
    pace: "稳健略慢，句间留白",
  });
  const [copiedId, setCopiedId] = useState<string | null>(null);

  const flash = (msg: string) => {
    setNotice(msg);
    window.setTimeout(() => setNotice(null), 3500);
  };

  const loadAll = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const [pList, sList, tList, projList] = await Promise.all([
        api.listSystemPrompts(),
        api.listCreationSkills(),
        api.listQuickPromptTemplates(),
        api.listProjects().catch(() => []),
      ]);
      setPrompts(pList);
      setSkills(sList);
      setTemplates(tList);
      setProjects(projList.map((p) => ({ project_id: p.project_id, title: p.title })));
      if (!selectedScopeProjectId && (activeProjectId || projList[0]?.project_id)) {
        setSelectedScopeProjectId(activeProjectId || projList[0]!.project_id);
      }
      if (pList.length > 0 && !selectedPromptKey) {
        setSelectedPromptKey(pList[0]!.prompt_key);
        setPromptDraft(pList[0]!.content);
      }
      if (sList.length > 0 && !selectedSkillId && !isNewSkill) {
        populateSkillForm(sList[0]!);
      }
      if (tList.length > 0 && !selectedTplId) {
        populateTemplateForm(tList[0]!);
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : "加载提示词与 Skill 中心失败");
    } finally {
      setLoading(false);
    }
  }, []); // eslint-disable-line react-hooks/exhaustive-deps

  useEffect(() => {
    void loadAll();
  }, [loadAll]);

  const populateSkillForm = (sk: CreationSkill) => {
    setIsNewSkill(false);
    setSelectedSkillId(sk.skill_id);
    setSkillName(sk.name);
    setSkillCategory(sk.category);
    setSkillFormats(sk.program_formats ?? []);
    setSkillDesc(sk.description ?? "");
    setSkillTagsText((sk.tags ?? []).join(", "));
    setSkillContent(sk.content_md);
  };

  const startNewSkill = () => {
    setIsNewSkill(true);
    setSelectedSkillId(null);
    setSkillName("");
    setSkillCategory("seed_audio");
    setSkillFormats([]);
    setSkillDesc("");
    setSkillTagsText("自定义, SeedAudio");
    setSkillContent("# 规范名称\n\n- **核心要求**：\n- **声线与节奏**：\n- **禁忌事项**：\n");
  };

  const activePrompt = prompts.find((p) => p.prompt_key === selectedPromptKey) ?? null;
  const activeSkill = skills.find((s) => s.skill_id === selectedSkillId) ?? null;
  const activeTemplate = templates.find((t) => t.template_id === selectedTplId) ?? templates[0] ?? null;

  const groupedPrompts = useMemo(() => {
    const map = new Map<PromptCategory, SystemPromptTemplate[]>();
    for (const p of prompts) {
      const list = map.get(p.category) ?? [];
      list.push(p);
      map.set(p.category, list);
    }
    return Array.from(map.entries());
  }, [prompts]);

  const handleSavePrompt = async () => {
    if (!activePrompt || !promptDraft.trim()) return;
    setBusy(true);
    setError(null);
    try {
      const updated = await api.updateSystemPrompt(activePrompt.prompt_key, promptDraft);
      setPrompts((prev) => prev.map((p) => (p.prompt_key === updated.prompt_key ? updated : p)));
      setPromptDraft(updated.content);
      flash(`已保存系统提示词「${updated.title}」`);
    } catch (err) {
      setError(err instanceof Error ? err.message : "保存系统提示词失败");
    } finally {
      setBusy(false);
    }
  };

  const handleResetPrompt = async () => {
    if (!activePrompt) return;
    setBusy(true);
    setError(null);
    try {
      const restored = await api.resetSystemPrompt(activePrompt.prompt_key);
      setPrompts((prev) => prev.map((p) => (p.prompt_key === restored.prompt_key ? restored : p)));
      setPromptDraft(restored.content);
      flash(`已恢复「${restored.title}」为系统默认`);
    } catch (err) {
      setError(err instanceof Error ? err.message : "恢复默认失败");
    } finally {
      setBusy(false);
    }
  };

  const insertVariable = (varName: string) => {
    const token = `{{${varName}}}`;
    const el = promptTextareaRef.current;
    if (!el) {
      setPromptDraft((prev) => `${prev}${token}`);
      return;
    }
    const start = el.selectionStart ?? promptDraft.length;
    const end = el.selectionEnd ?? start;
    const next = `${promptDraft.slice(0, start)}${token}${promptDraft.slice(end)}`;
    setPromptDraft(next);
    window.requestAnimationFrame(() => {
      el.focus();
      el.setSelectionRange(start + token.length, start + token.length);
    });
  };

  const handleSaveSkill = async () => {
    if (!skillName.trim() || !skillContent.trim()) {
      setError("请填写 Skill 名称与 Markdown 规范正文");
      return;
    }
    setBusy(true);
    setError(null);
    const tags = skillTagsText
      .split(/[,，]/)
      .map((s) => s.trim())
      .filter(Boolean);
    try {
      if (isNewSkill || !selectedSkillId) {
        const created = await api.createCreationSkill({
          name: skillName.trim(),
          category: skillCategory,
          program_formats: skillFormats,
          description: skillDesc.trim(),
          content_md: skillContent.trim(),
          tags,
        });
        setSkills((prev) => [...prev, created]);
        populateSkillForm(created);
        flash(`已新建创作 Skill「${created.name}」`);
      } else {
        const updated = await api.updateCreationSkill(selectedSkillId, {
          name: skillName.trim(),
          category: skillCategory,
          program_formats: skillFormats,
          description: skillDesc.trim(),
          content_md: skillContent.trim(),
          tags,
        });
        setSkills((prev) => prev.map((s) => (s.skill_id === updated.skill_id ? updated : s)));
        populateSkillForm(updated);
        flash(`已保存 Skill「${updated.name}」`);
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : "保存 Skill 失败");
    } finally {
      setBusy(false);
    }
  };

  const handleDeleteSkill = async () => {
    if (!activeSkill || activeSkill.is_builtin) return;
    setBusy(true);
    setError(null);
    try {
      await api.deleteCreationSkill(activeSkill.skill_id);
      const remaining = skills.filter((s) => s.skill_id !== activeSkill.skill_id);
      setSkills(remaining);
      if (remaining[0]) populateSkillForm(remaining[0]);
      else startNewSkill();
      flash(`已删除 Skill「${activeSkill.name}」`);
    } catch (err) {
      setError(err instanceof Error ? err.message : "删除失败");
    } finally {
      setBusy(false);
    }
  };

  const handleResetSkill = async () => {
    if (!activeSkill || !activeSkill.is_builtin) return;
    setBusy(true);
    setError(null);
    try {
      const restored = await api.resetCreationSkill(activeSkill.skill_id);
      setSkills((prev) => prev.map((s) => (s.skill_id === restored.skill_id ? restored : s)));
      populateSkillForm(restored);
      flash(`已恢复内置 Skill「${restored.name}」`);
    } catch (err) {
      setError(err instanceof Error ? err.message : "恢复内置 Skill 失败");
    } finally {
      setBusy(false);
    }
  };

  const handleDistill = async () => {
    if (!distillSource.trim()) {
      setError("请先粘贴一段效果不错的导演 Prompt");
      return;
    }
    setDistillBusy(true);
    setError(null);
    try {
      const res = await api.distillSkillFromPrompt({
        source_prompt: distillSource.trim(),
        suggested_name: distillName.trim() || null,
        category: distillCategory,
      });
      setIsNewSkill(true);
      setSelectedSkillId(null);
      setSkillName(res.name);
      setSkillCategory(res.category);
      setSkillDesc(res.description);
      setSkillTagsText((res.tags ?? []).join(", "));
      setSkillContent(res.content_md);
      flash(`已通过 ${res.llm_plugin_id} 提炼 Skill 草稿，请核对后点击「保存 Skill」入库`);
    } catch (err) {
      setError(err instanceof Error ? err.message : "AI 总结 Skill 失败");
    } finally {
      setDistillBusy(false);
    }
  };

  const populateTemplateForm = (tpl: QuickPromptTemplate) => {
    setIsNewTpl(false);
    setSelectedTplId(tpl.template_id);
    setTplName(tpl.name);
    setTplCategory(tpl.category);
    setTplDesc(tpl.description ?? "");
    setTplText(tpl.template_text);
  };

  const startNewTemplate = () => {
    setIsNewTpl(true);
    setSelectedTplId("");
    setTplName("");
    setTplCategory("radio_program");
    setTplDesc("");
    setTplText("【环节：{{scene}}｜节奏：{{pace}}】\n不要生成背景配乐，仅演绎清晰口播。\n【声线：{{voice_lock}}】\n{{lines}}\n【垫乐情绪：{{bgm_mood}}】");
  };

  const handleSaveTemplate = async () => {
    if (!tplName.trim() || !tplText.trim()) {
      setError("请填写模板名称与模板正文");
      return;
    }
    setBusy(true);
    setError(null);
    try {
      if (isNewTpl || !selectedTplId) {
        const created = await api.createQuickPromptTemplate({
          name: tplName.trim(),
          category: tplCategory,
          description: tplDesc.trim(),
          template_text: tplText.trim(),
        });
        setTemplates((prev) => [...prev, created]);
        populateTemplateForm(created);
        flash(`已新建模板「${created.name}」`);
      } else {
        const updated = await api.updateQuickPromptTemplate(selectedTplId, {
          name: tplName.trim(),
          category: tplCategory,
          description: tplDesc.trim(),
          template_text: tplText.trim(),
        });
        setTemplates((prev) => prev.map((t) => (t.template_id === updated.template_id ? updated : t)));
        populateTemplateForm(updated);
        flash(`已保存模板「${updated.name}」`);
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : "保存模板失败");
    } finally {
      setBusy(false);
    }
  };

  const handleDeleteTemplate = async () => {
    const cur = templates.find((t) => t.template_id === selectedTplId);
    if (!cur || cur.is_builtin) return;
    setBusy(true);
    setError(null);
    try {
      await api.deleteQuickPromptTemplate(cur.template_id);
      const rest = templates.filter((t) => t.template_id !== cur.template_id);
      setTemplates(rest);
      if (rest[0]) populateTemplateForm(rest[0]);
      else startNewTemplate();
      flash(`已删除模板「${cur.name}」`);
    } catch (err) {
      setError(err instanceof Error ? err.message : "删除模板失败");
    } finally {
      setBusy(false);
    }
  };

  const handleResetTemplate = async () => {
    const cur = templates.find((t) => t.template_id === selectedTplId);
    if (!cur || !cur.is_builtin) return;
    setBusy(true);
    setError(null);
    try {
      const restored = await api.resetQuickPromptTemplate(cur.template_id);
      setTemplates((prev) => prev.map((t) => (t.template_id === restored.template_id ? restored : t)));
      populateTemplateForm(restored);
      flash(`已恢复内置模板「${restored.name}」`);
    } catch (err) {
      setError(err instanceof Error ? err.message : "恢复模板失败");
    } finally {
      setBusy(false);
    }
  };

  const renderedTemplatePreview = useMemo(() => {
    const src = tplText || activeTemplate?.template_text || "";
    return src.replace(
      /\{\{([a-zA-Z_][a-zA-Z0-9_]*)\}\}/g,
      (m, key: string) => (Object.prototype.hasOwnProperty.call(tplVars, key) ? tplVars[key]! : m),
    );
  }, [activeTemplate, tplText, tplVars]);

  const detectedTplVars = useMemo(() => {
    const matches = (tplText || "").matchAll(/\{\{([a-zA-Z_][a-zA-Z0-9_]*)\}\}/g);
    const out: string[] = [];
    for (const m of matches) {
      if (m[1] && !out.includes(m[1])) out.push(m[1]);
    }
    return out;
  }, [tplText]);

  const handleCopy = async (id: string, text: string) => {
    try {
      await navigator.clipboard.writeText(text);
      setCopiedId(id);
      window.setTimeout(() => setCopiedId(null), 2000);
      flash("已复制到剪贴板");
    } catch {
      setError("复制失败，请手动选中复制");
    }
  };

  return (
    <div className="space-y-5">
      {/* Header */}
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h1 className="flex items-center gap-2 text-xl font-semibold tracking-tight text-white">
            <BookMarked className="h-5 w-5 text-violet-400" />
            三层提示词 & Skill 中心
          </h1>
          <p className="mt-0.5 text-xs text-zinc-400">
            打开 AI 黑盒：自由调优系统级 LLM 提示词、沉淀可插拔创作 Skill、管理 SeedAudio 变量模板
          </p>
        </div>
        <div className="flex items-center gap-2">
          {notice && (
            <span className="rounded-lg border border-emerald-500/40 bg-emerald-500/10 px-3 py-1 text-xs text-emerald-300">
              {notice}
            </span>
          )}
          {error && (
            <span className="rounded-lg border border-rose-500/40 bg-rose-500/10 px-3 py-1 text-xs text-rose-200">
              {error}
            </span>
          )}
        </div>
      </div>

      {/* Scope Switcher Bar: Project / User / System */}
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex flex-wrap items-center gap-2">
          <div className="flex items-center gap-1 rounded-xl border border-[#242936] bg-[#101217] p-1 text-xs">
            {([
              ["project", "当前项目"],
              ["user", "我的个人配置"],
              ["system", "系统默认"],
            ] as const).map(([key, lbl]) => (
              <button
                key={key}
                type="button"
                onClick={() => setScopeTab(key)}
                className={`rounded-lg px-3 py-1 font-medium transition ${
                  scopeTab === key
                    ? "bg-violet-500/25 text-violet-100 ring-1 ring-violet-400/40"
                    : "text-zinc-400 hover:text-zinc-200"
                }`}
              >
                {lbl}
              </button>
            ))}
          </div>
          {scopeTab === "project" && (
            <select
              aria-label="选择目标项目"
              value={selectedScopeProjectId}
              onChange={(e) => {
                setSelectedScopeProjectId(e.target.value);
                if (e.target.value) setActiveSelection(e.target.value, null);
              }}
              className="h-8 rounded-lg border border-violet-500/35 bg-[#101217] px-2.5 text-xs text-zinc-100 outline-none focus:border-violet-400"
            >
              <option value="">（请选择项目）</option>
              {projects.map((p) => (
                <option key={p.project_id} value={p.project_id}>
                  {p.title}
                </option>
              ))}
            </select>
          )}
        </div>
        <span className="text-[11px] text-zinc-500">
          优先级：项目专属 ＞ 个人默认 ＞ 部门默认 ＞ 系统出厂默认
        </span>
      </div>

      {/* Layer Tabs */}
      <div className="flex flex-wrap items-center gap-1 rounded-xl border border-[#242936] bg-[#13161d] p-1 text-xs w-fit">
        {([
          ["system", `第一层 · 系统级提示词 (${prompts.length})`, FileCode2],
          ["skills", `第二层 · 创作 Skill 库 (${skills.length})`, Sparkles],
          ["templates", `第三层 · 快捷变量模板 (${templates.length})`, Wand2],
        ] as const).map(([key, label, Icon]) => (
          <button
            key={key}
            type="button"
            onClick={() => setTab(key)}
            className={`inline-flex items-center gap-1.5 rounded-lg px-3.5 py-1.5 font-medium transition ${
              tab === key
                ? "bg-[#232836] text-white shadow"
                : "text-zinc-400 hover:text-zinc-100"
            }`}
          >
            <Icon className="h-3.5 w-3.5" />
            <span>{label}</span>
          </button>
        ))}
      </div>

      {loading ? (
        <div className="flex h-64 items-center justify-center rounded-2xl border border-[#232834] bg-[#13161d] text-xs text-zinc-500">
          <Loader2 className="mr-2 h-4 w-4 animate-spin" /> 正在加载三层提示词与 Skill 库...
        </div>
      ) : tab === "system" ? (
        <div className="grid gap-4 lg:grid-cols-12">
          {/* Category Sidebar */}
          <aside className="space-y-3 lg:col-span-4">
            {groupedPrompts.map(([cat, list]) => (
              <div key={cat} className="rounded-xl border border-[#232834] bg-[#13161d] p-2.5">
                <div className="mb-1.5 px-2 text-[10px] font-semibold uppercase tracking-wider text-zinc-500">
                  {PROMPT_CATEGORY_LABELS[cat]}
                </div>
                <div className="space-y-1">
                  {list.map((p) => {
                    const active = p.prompt_key === selectedPromptKey;
                    return (
                      <button
                        key={p.prompt_key}
                        type="button"
                        onClick={() => {
                          setSelectedPromptKey(p.prompt_key);
                          setPromptDraft(p.content);
                        }}
                        className={`flex w-full items-start justify-between gap-2 rounded-lg border px-2.5 py-2 text-left transition ${
                          active
                            ? "border-sky-500/50 bg-sky-500/12 text-white"
                            : "border-transparent bg-[#0f1116] text-zinc-300 hover:border-[#2e3444]"
                        }`}
                      >
                        <div className="min-w-0">
                          <div className="truncate text-xs font-medium">{p.title}</div>
                          <div className="mt-0.5 truncate font-mono text-[10px] text-zinc-500">
                            {p.prompt_key}
                          </div>
                        </div>
                        {p.is_customized && (
                          <span className="shrink-0 rounded bg-amber-500/20 px-1.5 py-0.5 text-[9px] font-medium text-amber-300">
                            已自定义
                          </span>
                        )}
                      </button>
                    );
                  })}
                </div>
              </div>
            ))}
          </aside>

          {/* Prompt Editor */}
          <section className="rounded-2xl border border-[#232834] bg-[#13161d] p-5 lg:col-span-8">
            {activePrompt ? (
              <div className="space-y-4">
                <div className="flex flex-wrap items-start justify-between gap-3 border-b border-[#212530] pb-3">
                  <div>
                    <div className="flex items-center gap-2">
                      <h2 className="text-base font-semibold text-white">{activePrompt.title}</h2>
                      <span className="rounded bg-[#222734] px-2 py-0.5 font-mono text-[10px] text-zinc-300">
                        {activePrompt.prompt_key}
                      </span>
                      {activePrompt.is_customized && (
                        <span className="rounded bg-amber-500/20 px-2 py-0.5 text-[10px] text-amber-300">
                          已自定义
                        </span>
                      )}
                    </div>
                    <p className="mt-1 text-xs text-zinc-400">{activePrompt.description}</p>
                  </div>
                  <div className="flex items-center gap-2">
                    <button
                      type="button"
                      disabled={busy || !activePrompt.is_customized}
                      onClick={() => void handleResetPrompt()}
                      className="inline-flex h-8 items-center gap-1 rounded-lg border border-[#2e3444] bg-[#1a1d25] px-3 text-xs text-zinc-300 hover:text-white disabled:opacity-40"
                    >
                      <RotateCcw className="h-3.5 w-3.5" /> 恢复系统默认
                    </button>
                    <button
                      type="button"
                      disabled={busy || promptDraft === activePrompt.content}
                      onClick={() => void handleSavePrompt()}
                      title={promptDraft === activePrompt.content ? "暂无未保存修改" : "保存当前系统提示词"}
                      className="inline-flex h-8 items-center gap-1 rounded-lg bg-zinc-100 px-3.5 text-xs font-semibold text-zinc-950 hover:bg-white disabled:cursor-not-allowed disabled:opacity-45"
                    >
                      <Save className="h-3.5 w-3.5" /> 保存修改
                    </button>
                  </div>
                </div>

                {/* Variable chips */}
                <div className="flex flex-wrap items-center gap-1.5 text-[11px]">
                  <span className="text-zinc-500">生效变量（点击插入光标处）：</span>
                  {activePrompt.variables.map((v) => (
                    <button
                      key={v}
                      type="button"
                      onClick={() => insertVariable(v)}
                      className="rounded-md border border-sky-500/35 bg-sky-500/10 px-2 py-0.5 font-mono text-[11px] text-sky-300 transition hover:bg-sky-500/20"
                    >
                      {`{{${v}}}`}
                    </button>
                  ))}
                  {activePrompt.variables.length === 0 && (
                    <span className="text-zinc-600">无动态变量</span>
                  )}
                </div>

                <textarea
                  ref={promptTextareaRef}
                  rows={18}
                  className="w-full rounded-xl border border-[#2a2f3b] bg-[#0e1015] p-3.5 font-mono text-xs leading-relaxed text-zinc-100 outline-none focus:border-sky-400"
                  value={promptDraft}
                  onChange={(e) => setPromptDraft(e.target.value)}
                />
                <div className="text-[10px] text-zinc-500">
                  注意：占位符如 <code className="text-zinc-400">{`{{char:角色名}}`}</code> 与{" "}
                  <code className="text-zinc-400">{`{{res:id}}`}</code> 不会被模板渲染器误替换，会原样透传给 SeedAudio 1.5。
                </div>
              </div>
            ) : (
              <div className="text-xs text-zinc-500">请从左侧选择一条系统提示词</div>
            )}
          </section>
        </div>
      ) : tab === "skills" ? (
        <div className="space-y-4">
          <div className="grid gap-4 lg:grid-cols-12">
            {/* Skill Cards List */}
            <aside className="space-y-2.5 lg:col-span-4">
              <div className="flex items-center justify-between px-1">
                <span className="text-xs font-medium text-zinc-400">Skill 规范卡 ({skills.length})</span>
                <button
                  type="button"
                  onClick={startNewSkill}
                  className="inline-flex h-7 items-center gap-1 rounded-md border border-violet-500/45 bg-violet-500/15 px-2.5 text-[11px] font-medium text-violet-200 hover:bg-violet-500/25"
                >
                  <Plus className="h-3 w-3" /> 新建 Skill
                </button>
              </div>
              <div className="space-y-2">
                {skills.map((sk) => {
                  const active = !isNewSkill && sk.skill_id === selectedSkillId;
                  return (
                    <button
                      key={sk.skill_id}
                      type="button"
                      onClick={() => populateSkillForm(sk)}
                      className={`w-full rounded-xl border p-3 text-left transition ${
                        active
                          ? "border-violet-400/60 bg-violet-500/12"
                          : "border-[#232834] bg-[#13161d] hover:border-[#32394a]"
                      }`}
                    >
                      <div className="flex items-center justify-between gap-2">
                        <span className="truncate text-xs font-semibold text-white">{sk.name}</span>
                        <span
                          className={`shrink-0 rounded px-1.5 py-0.5 text-[9px] font-medium ${
                            sk.is_builtin
                              ? "bg-sky-500/20 text-sky-300"
                              : "bg-emerald-500/20 text-emerald-300"
                          }`}
                        >
                          {sk.is_builtin ? "内置" : "自定义"}
                        </span>
                      </div>
                      <p className="mt-1 line-clamp-2 text-[11px] text-zinc-400">{sk.description}</p>
                      <div className="mt-2 flex flex-wrap gap-1">
                        {sk.program_formats.map((fmt) => (
                          <span key={fmt} className="rounded bg-violet-500/20 px-1.5 py-0.5 text-[9px] text-violet-200">
                            {FORMAT_OPTIONS.find((f) => f.id === fmt)?.label ?? fmt}
                          </span>
                        ))}
                        {sk.tags.slice(0, 3).map((tag) => (
                          <span key={tag} className="rounded bg-[#222734] px-1.5 py-0.5 text-[9px] text-zinc-300">
                            #{tag}
                          </span>
                        ))}
                      </div>
                    </button>
                  );
                })}
              </div>
            </aside>

            {/* Skill Editor + Reverse Distill */}
            <section className="space-y-4 lg:col-span-8">
              <div className="space-y-3 rounded-2xl border border-[#232834] bg-[#13161d] p-5">
                <div className="flex flex-wrap items-center justify-between gap-2 border-b border-[#212530] pb-3">
                  <h2 className="text-base font-semibold text-white">
                    {isNewSkill ? "新建 / 沉淀创作 Skill" : `编辑 Skill：${activeSkill?.name ?? ""}`}
                  </h2>
                  <div className="flex items-center gap-2">
                    {!isNewSkill && activeSkill && (
                      <>
                        {(selectedScopeProjectId || activeProjectId) && (
                          <button
                            type="button"
                            disabled={busy}
                            onClick={() =>
                              void api
                                .shareSkillToProject(activeSkill.skill_id, selectedScopeProjectId || activeProjectId!)
                                .then((cloned) => {
                                  setSkills((prev) => [cloned, ...prev]);
                                  flash("已共享副本到所选项目");
                                })
                                .catch((err) => setError(err instanceof Error ? err.message : "共享失败"))
                            }
                            className="inline-flex h-8 items-center gap-1 rounded-lg border border-violet-500/35 bg-violet-500/10 px-2.5 text-xs text-violet-200 hover:bg-violet-500/20"
                            title="克隆一份共享给当前项目全体成员"
                          >
                            ↗ 共享到当前项目
                          </button>
                        )}
                        <button
                          type="button"
                          disabled={busy}
                          onClick={() =>
                            void api
                              .bookmarkSkillToUser(activeSkill.skill_id)
                              .then((cloned) => {
                                setSkills((prev) => [cloned, ...prev]);
                                flash("已收藏至「我的私有 Skill 库」");
                              })
                              .catch((err) => setError(err instanceof Error ? err.message : "收藏失败"))
                          }
                          className="inline-flex h-8 items-center gap-1 rounded-lg border border-amber-500/35 bg-amber-500/10 px-2.5 text-xs text-amber-200 hover:bg-amber-500/20"
                          title="收藏一份到个人私有库"
                        >
                          ★ 收藏到我的库
                        </button>
                      </>
                    )}
                    {!isNewSkill && activeSkill?.is_builtin && (
                      <button
                        type="button"
                        disabled={busy}
                        onClick={() => void handleResetSkill()}
                        className="inline-flex h-8 items-center gap-1 rounded-lg border border-[#2e3444] bg-[#1a1d25] px-3 text-xs text-zinc-300 hover:text-white"
                      >
                        <RotateCcw className="h-3.5 w-3.5" /> 恢复默认
                      </button>
                    )}
                    {!isNewSkill && activeSkill && !activeSkill.is_builtin && (
                      <button
                        type="button"
                        disabled={busy}
                        onClick={() => void handleDeleteSkill()}
                        className="inline-flex h-8 items-center gap-1 rounded-lg border border-rose-500/40 bg-rose-500/10 px-3 text-xs text-rose-300 hover:bg-rose-500/20"
                      >
                        <Trash2 className="h-3.5 w-3.5" /> 删除
                      </button>
                    )}
                    <button
                      type="button"
                      disabled={busy}
                      onClick={() => void handleSaveSkill()}
                      className="inline-flex h-8 items-center gap-1 rounded-lg bg-zinc-100 px-3.5 text-xs font-semibold text-zinc-950 hover:bg-white"
                    >
                      <Save className="h-3.5 w-3.5" /> 保存 Skill
                    </button>
                  </div>
                </div>

                <div className="grid gap-3 sm:grid-cols-2">
                  <label className="block text-xs text-zinc-300">
                    Skill 名称
                    <input
                      className="mt-1 w-full rounded-lg border border-[#2a2f3b] bg-[#0e1015] px-3 py-1.5 text-xs text-white outline-none focus:border-violet-400"
                      value={skillName}
                      onChange={(e) => setSkillName(e.target.value)}
                      placeholder="如：早高峰双人新闻串场规范"
                    />
                  </label>
                  <label className="block text-xs text-zinc-300">
                    所属分类
                    <select
                      className="mt-1 w-full rounded-lg border border-[#2a2f3b] bg-[#0e1015] px-3 py-1.5 text-xs text-white outline-none focus:border-violet-400"
                      value={skillCategory}
                      onChange={(e) => setSkillCategory(e.target.value as SkillCategory)}
                    >
                      {(Object.keys(SKILL_CATEGORY_LABELS) as SkillCategory[]).map((cat) => (
                        <option key={cat} value={cat}>
                          {SKILL_CATEGORY_LABELS[cat]}
                        </option>
                      ))}
                    </select>
                  </label>
                  <label className="block text-xs text-zinc-300">
                    一句话简介
                    <input
                      className="mt-1 w-full rounded-lg border border-[#2a2f3b] bg-[#0e1015] px-3 py-1.5 text-xs text-zinc-100 outline-none focus:border-violet-400"
                      value={skillDesc}
                      onChange={(e) => setSkillDesc(e.target.value)}
                      placeholder="说明何时挂载此 Skill"
                    />
                  </label>
                  <label className="block text-xs text-zinc-300">
                    标签（逗号分隔）
                    <input
                      className="mt-1 w-full rounded-lg border border-[#2a2f3b] bg-[#0e1015] px-3 py-1.5 text-xs text-zinc-100 outline-none focus:border-violet-400"
                      value={skillTagsText}
                      onChange={(e) => setSkillTagsText(e.target.value)}
                      placeholder="防串音, 悬疑, 慢语速"
                    />
                  </label>
                </div>

                <div className="flex flex-wrap items-center gap-1.5 text-xs">
                  <span className="text-zinc-400">自动联动节目形态：</span>
                  {FORMAT_OPTIONS.map((fmt) => {
                    const checked = skillFormats.includes(fmt.id);
                    return (
                      <button
                        key={fmt.id}
                        type="button"
                        onClick={() =>
                          setSkillFormats((prev) =>
                            checked ? prev.filter((x) => x !== fmt.id) : [...prev, fmt.id],
                          )
                        }
                        className={`rounded-full border px-2.5 py-0.5 text-[11px] transition ${
                          checked
                            ? "border-violet-400 bg-violet-500/20 text-violet-100"
                            : "border-[#2a2f3b] bg-[#0e1015] text-zinc-400 hover:text-white"
                        }`}
                      >
                        {fmt.label}
                      </button>
                    );
                  })}
                </div>

                <label className="block text-xs text-zinc-300">
                  Markdown 规范正文
                  <textarea
                    rows={11}
                    className="mt-1 w-full rounded-xl border border-[#2a2f3b] bg-[#0e1015] p-3 font-mono text-xs leading-relaxed text-zinc-100 outline-none focus:border-violet-400"
                    value={skillContent}
                    onChange={(e) => setSkillContent(e.target.value)}
                  />
                </label>
              </div>

              {/* Reverse Distill Flywheel Panel */}
              <div className="space-y-3 rounded-2xl border border-violet-500/35 bg-violet-500/[0.06] p-4">
                <div className="flex items-center justify-between">
                  <div>
                    <h3 className="flex items-center gap-1.5 text-sm font-semibold text-violet-200">
                      <Sparkles className="h-4 w-4" /> AI 总结为 Skill（反向沉淀飞轮）
                    </h3>
                    <p className="mt-0.5 text-[11px] text-zinc-400">
                      粘贴一段你调出过绝佳效果的 SeedAudio / 播报导演 Prompt，自动剥离人名剧情并提炼为通用规范草稿。
                    </p>
                  </div>
                </div>
                <textarea
                  rows={4}
                  className="w-full rounded-lg border border-violet-500/30 bg-[#0e1015] p-2.5 font-mono text-xs text-zinc-100 outline-none focus:border-violet-400"
                  placeholder="粘贴高质量导演 Prompt..."
                  value={distillSource}
                  onChange={(e) => setDistillSource(e.target.value)}
                />
                <div className="flex flex-wrap items-center gap-2">
                  <input
                    className="h-8 w-56 rounded-lg border border-[#2a2f3b] bg-[#0e1015] px-2.5 text-xs text-zinc-100 outline-none focus:border-violet-400"
                    placeholder="建议 Skill 名称（可选）"
                    value={distillName}
                    onChange={(e) => setDistillName(e.target.value)}
                  />
                  <select
                    className="h-8 rounded-lg border border-[#2a2f3b] bg-[#0e1015] px-2.5 text-xs text-zinc-100 outline-none"
                    value={distillCategory}
                    onChange={(e) => setDistillCategory(e.target.value as SkillCategory)}
                  >
                    <option value="seed_audio">SeedAudio 演播规范</option>
                    <option value="radio_program">普通广播节目规范</option>
                  </select>
                  <button
                    type="button"
                    disabled={distillBusy}
                    onClick={() => void handleDistill()}
                    className="ml-auto inline-flex h-8 items-center gap-1.5 rounded-lg bg-violet-500 px-3.5 text-xs font-semibold text-white transition hover:bg-violet-400 disabled:opacity-50"
                  >
                    {distillBusy ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Sparkles className="h-3.5 w-3.5" />}
                    提炼为 Skill 草稿
                  </button>
                </div>
              </div>
            </section>
          </div>
        </div>
      ) : (
        /* Layer 3: Quick Variable Templates (Full CRUD + Live Edit) */
        <div className="grid gap-4 lg:grid-cols-12">
          <aside className="space-y-2.5 lg:col-span-4">
            <div className="flex items-center justify-between px-1">
              <span className="text-xs font-medium text-zinc-400">模板列表 ({templates.length})</span>
              <button
                type="button"
                onClick={startNewTemplate}
                className="inline-flex h-7 items-center gap-1 rounded-md border border-emerald-500/45 bg-emerald-500/15 px-2.5 text-[11px] font-medium text-emerald-200 hover:bg-emerald-500/25"
              >
                <Plus className="h-3 w-3" /> 新建模板
              </button>
            </div>
            <div className="space-y-2">
              {templates.map((tpl) => {
                const active = !isNewTpl && tpl.template_id === selectedTplId;
                return (
                  <button
                    key={tpl.template_id}
                    type="button"
                    onClick={() => populateTemplateForm(tpl)}
                    className={`w-full rounded-xl border p-3 text-left transition ${
                      active
                        ? "border-emerald-400/55 bg-emerald-500/12"
                        : "border-[#232834] bg-[#13161d] hover:border-[#32394a]"
                    }`}
                  >
                    <div className="flex items-center justify-between gap-2">
                      <span className="truncate text-xs font-semibold text-white">{tpl.name}</span>
                      <span
                        className={`shrink-0 rounded px-1.5 py-0.5 text-[9px] font-medium ${
                          tpl.is_builtin
                            ? "bg-sky-500/20 text-sky-300"
                            : "bg-emerald-500/20 text-emerald-300"
                        }`}
                      >
                        {tpl.is_builtin ? "内置" : "自定义"}
                      </span>
                    </div>
                    <p className="mt-1 text-[11px] text-zinc-400">{tpl.description}</p>
                    <div className="mt-2 flex flex-wrap gap-1">
                      {tpl.variables.map((v) => (
                        <span key={v} className="rounded bg-[#202430] px-1.5 py-0.5 font-mono text-[9px] text-emerald-300">
                          {`{{${v}}}`}
                        </span>
                      ))}
                    </div>
                  </button>
                );
              })}
            </div>
          </aside>

          <section className="space-y-4 rounded-2xl border border-[#232834] bg-[#13161d] p-5 lg:col-span-8">
            <div className="flex flex-wrap items-center justify-between gap-2 border-b border-[#212530] pb-3">
              <div>
                <h2 className="text-base font-semibold text-white">
                  {isNewTpl ? "新建变量模板" : `编辑模板：${activeTemplate?.name ?? ""}`}
                </h2>
                <p className="mt-0.5 text-[11px] text-zinc-400">
                  保存后在剧本台与导演 Prompt 编辑器中可直接「套用变量模板」，无需跨页复制。
                </p>
              </div>
              <div className="flex items-center gap-2">
                {!isNewTpl && activeTemplate?.is_builtin && (
                  <button
                    type="button"
                    disabled={busy}
                    onClick={() => void handleResetTemplate()}
                    className="inline-flex h-8 items-center gap-1 rounded-lg border border-[#2e3444] bg-[#1a1d25] px-2.5 text-xs text-zinc-300 hover:text-white"
                  >
                    <RotateCcw className="h-3.5 w-3.5" /> 恢复默认
                  </button>
                )}
                {!isNewTpl && activeTemplate && !activeTemplate.is_builtin && (
                  <button
                    type="button"
                    disabled={busy}
                    onClick={() => void handleDeleteTemplate()}
                    className="inline-flex h-8 items-center gap-1 rounded-lg border border-rose-500/40 bg-rose-500/10 px-2.5 text-xs text-rose-300 hover:bg-rose-500/20"
                  >
                    <Trash2 className="h-3.5 w-3.5" /> 删除
                  </button>
                )}
                <button
                  type="button"
                  disabled={busy}
                  onClick={() => void handleSaveTemplate()}
                  className="inline-flex h-8 items-center gap-1 rounded-lg bg-emerald-500 px-3 text-xs font-semibold text-zinc-950 hover:bg-emerald-400"
                >
                  <Save className="h-3.5 w-3.5" /> 保存模板
                </button>
                <button
                  type="button"
                  onClick={() => void handleCopy(selectedTplId || "new", renderedTemplatePreview)}
                  className="inline-flex h-8 items-center gap-1 rounded-lg border border-[#2e3444] bg-[#1a1d25] px-2.5 text-xs text-zinc-200 hover:text-white"
                >
                  {copiedId === (selectedTplId || "new") ? (
                    <Check className="h-3.5 w-3.5 text-emerald-400" />
                  ) : (
                    <Copy className="h-3.5 w-3.5" />
                  )}
                  复制预览
                </button>
              </div>
            </div>

            <div className="grid gap-3 sm:grid-cols-3">
              <label className="block text-xs text-zinc-300">
                模板名称
                <input
                  className="mt-1 w-full rounded-lg border border-[#2a2f3b] bg-[#0e1015] px-3 py-1.5 text-xs text-white outline-none focus:border-emerald-400"
                  value={tplName}
                  onChange={(e) => setTplName(e.target.value)}
                  placeholder="如：早间新闻干声模板"
                />
              </label>
              <label className="block text-xs text-zinc-300">
                分类
                <select
                  className="mt-1 w-full rounded-lg border border-[#2a2f3b] bg-[#0e1015] px-3 py-1.5 text-xs text-white outline-none"
                  value={tplCategory}
                  onChange={(e) => setTplCategory(e.target.value)}
                >
                  <option value="seed_audio">seed_audio（广播剧）</option>
                  <option value="radio_program">radio_program（广播节目）</option>
                  <option value="general">general（通用）</option>
                </select>
              </label>
              <label className="block text-xs text-zinc-300">
                适用说明
                <input
                  className="mt-1 w-full rounded-lg border border-[#2a2f3b] bg-[#0e1015] px-3 py-1.5 text-xs text-zinc-100 outline-none focus:border-emerald-400"
                  value={tplDesc}
                  onChange={(e) => setTplDesc(e.target.value)}
                  placeholder="简短适用场景说明"
                />
              </label>
            </div>

            <label className="block text-xs text-zinc-300">
              模板原文（支持 <code className="text-emerald-300">{`{{scene}} {{voice_lock}} {{lines}} {{bgm_mood}} {{pace}}`}</code>）
              <textarea
                rows={7}
                className="mt-1 w-full rounded-xl border border-[#2a2f3b] bg-[#0e1015] p-3 font-mono text-xs leading-relaxed text-zinc-100 outline-none focus:border-emerald-400"
                value={tplText}
                onChange={(e) => setTplText(e.target.value)}
              />
            </label>

            <div className="space-y-2 rounded-xl border border-[#232834] bg-[#0f1116] p-3.5">
              <div className="flex flex-wrap items-center gap-1.5 text-[11px]">
                <span className="text-zinc-400">自动识别变量：</span>
                {detectedTplVars.map((v) => (
                  <span key={v} className="rounded bg-emerald-500/15 px-1.5 py-0.5 font-mono text-[10px] text-emerald-300">
                    {`{{${v}}}`}
                  </span>
                ))}
              </div>
              <div className="grid gap-2 sm:grid-cols-2">
                {detectedTplVars.map((v) => (
                  <label key={v} className={`block text-[10px] text-zinc-400 ${v === "lines" ? "sm:col-span-2" : ""}`}>
                    {v}
                    <input
                      className="mt-0.5 w-full rounded border border-[#2a2f3b] bg-[#14171e] px-2 py-1 text-xs text-zinc-100 outline-none focus:border-emerald-400"
                      value={tplVars[v] ?? ""}
                      onChange={(e) => setTplVars((p) => ({ ...p, [v]: e.target.value }))}
                    />
                  </label>
                ))}
              </div>
              <pre className="mt-2 whitespace-pre-wrap rounded-lg border border-[#232834] bg-[#0b0d11] p-3 font-mono text-xs leading-relaxed text-zinc-200">
                {renderedTemplatePreview}
              </pre>
            </div>
          </section>
        </div>
      )}
    </div>
  );
}
