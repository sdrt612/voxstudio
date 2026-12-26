"use client";

import type {
  CharacterBible,
  MediaAsset,
  PluginConfig,
  Project,
  QAReport,
  ScriptIR,
  ScriptLine,
} from "@voxstudio/contracts";
import {
  AlertTriangle,
  CheckCircle2,
  Mic,
  Plus,
  Redo2,
  Save,
  Sparkles,
  Trash2,
  Undo2,
  Users,
  Wand2,
  X,
} from "lucide-react";
import { useSearchParams } from "next/navigation";
import { useCallback, useEffect, useState } from "react";

import { MiniWaveformPlayer } from "@/components/audio/MiniWaveformPlayer";
import { api } from "@/lib/api";
import { useVoxStore } from "@/lib/store";

const EMOTION_OPTIONS = ["neutral", "calm", "happy", "sad", "angry", "tense", "whisper"];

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
  const [simulateAsrError, setSimulateAsrError] = useState(false);

  const [rawScript, setRawScript] = useState(
    "旁白：深夜的海风吹过迷雾灯塔，远方传来低沉的汽笛声。\n陈默：快把舱门锁好，风暴比预报来得更快！",
  );
  const [suggestions, setSuggestions] = useState<string[]>([]);
  const [busyLineId, setBusyLineId] = useState<string | null>(null);
  const [busyGlobal, setBusyGlobal] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  const [newCharName, setNewCharName] = useState("");
  const [pinyinDrafts, setPinyinDrafts] = useState<Record<string, { text: string; pinyin: string }>>({});

  const { scriptPresent, scriptPast, scriptFuture, resetScriptHistory, setScript, undoScript, redoScript } =
    useVoxStore();

  const flash = (msg: string) => {
    setNotice(msg);
    window.setTimeout(() => setNotice(null), 3500);
  };

  useEffect(() => {
    Promise.all([
      api.listProjects(),
      api.listPlugins("tts"),
      api.listPlugins("llm"),
      api.listMedia({ kind: "voice_master" }),
    ])
      .then(([projList, ttsList, llmList, voices]) => {
        setProjects(projList);
        const enabledTts = ttsList.filter((p) => p.enabled);
        const enabledLlm = llmList.filter((p) => p.enabled);
        setTtsPlugins(enabledTts);
        setLlmPlugins(enabledLlm);
        setVoiceAssets(voices);
        setSelectedTtsId(enabledTts[0]?.plugin_id ?? "");
        setSelectedLlmId(enabledLlm[0]?.plugin_id ?? "");

        const qpProj = searchParams.get("projectId");
        const qpEp = searchParams.get("episodeId");
        const chosenProj =
          projList.find((p) => p.project_id === qpProj) ?? projList[0] ?? null;
        if (chosenProj) {
          setProjectId(chosenProj.project_id);
          const chosenEp =
            chosenProj.episodes.find((e) => e.episode_id === qpEp) ??
            chosenProj.episodes[0] ??
            null;
          if (chosenEp) setEpisodeId(chosenEp.episode_id);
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
      } catch (err) {
        setError(err instanceof Error ? err.message : "加载剧本失败");
      }
    },
    [resetScriptHistory],
  );

  useEffect(() => {
    void loadEpisodeData(projectId, episodeId);
  }, [projectId, episodeId, loadEpisodeData]);

  const currentProject = projects.find((p) => p.project_id === projectId) ?? null;

  const handleSegment = async () => {
    if (!episodeId || !rawScript.trim()) return;
    setBusyGlobal(true);
    setError(null);
    try {
      const res = await api.segmentScript(episodeId, {
        raw_text: rawScript,
        llm_plugin_id: selectedLlmId || null,
        auto_create_characters: true,
      });
      setScript(res.script_ir);
      setCharacters(res.script_ir.characters);
      setSuggestions(res.editing_suggestions);
      flash(`已通过 ${res.llm_plugin_id} 完成画本拆解`);
    } catch (err) {
      setError(err instanceof Error ? err.message : "LLM 拆解失败");
    } finally {
      setBusyGlobal(false);
    }
  };

  const handleSave = async () => {
    if (!episodeId || !scriptPresent) return;
    setBusyGlobal(true);
    setError(null);
    try {
      const saved = await api.saveScript(episodeId, scriptPresent);
      setScript(saved, false);
      flash("剧本已保存至 PostgreSQL");
    } catch (err) {
      setError(err instanceof Error ? err.message : "保存剧本失败");
    } finally {
      setBusyGlobal(false);
    }
  };

  const updateLine = (lineId: string, patch: Partial<ScriptLine>) => {
    if (!scriptPresent) return;
    const next: ScriptIR = {
      ...scriptPresent,
      scenes: scriptPresent.scenes.map((scene) => ({
        ...scene,
        lines: scene.lines.map((l) => (l.line_id === lineId ? { ...l, ...patch } : l)),
      })),
    };
    setScript(next);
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

  const handleSynthesizeAll = async () => {
    if (!episodeId || !scriptPresent) return;
    setBusyGlobal(true);
    setError(null);
    try {
      await api.saveScript(episodeId, scriptPresent);
      const res = await api.synthesizeAllLines(episodeId, {
        only_missing: true,
        tts_plugin_id: selectedTtsId || null,
        run_asr_qa: true,
      });
      setScript(res.script_ir);
      flash(`已完成批量合成（新增 ${res.synthesized_count} 句）`);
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
    patch: { voice_asset_id?: string | null; preferred_tts_plugin_id?: string | null },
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

  if (projects.length === 0) {
    return (
      <div className="studio-card p-10 text-center text-sm text-slate-400">
        当前尚无项目，请先前往「项目管理」创建项目与剧集后再进入文音联动剧本台。
      </div>
    );
  }

  return (
    <div className="space-y-5">
      {/* Top Toolbar */}
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h1 className="text-2xl font-semibold tracking-tight text-white">文音联动剧本台</h1>
          <p className="mt-0.5 text-sm text-slate-400">
            LLM 智能拆解画本 · 全局角色圣经 · 多音字覆写 · 任意 TTS 插件合成 · ASR 错漏字标红
          </p>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <select
            className="studio-input py-1.5 text-xs"
            value={projectId}
            onChange={(e) => {
              const p = projects.find((item) => item.project_id === e.target.value);
              setProjectId(e.target.value);
              setEpisodeId(p?.episodes[0]?.episode_id ?? "");
            }}
          >
            {projects.map((p) => (
              <option key={p.project_id} value={p.project_id}>
                {p.title}
              </option>
            ))}
          </select>
          <select
            className="studio-input py-1.5 text-xs"
            value={episodeId}
            onChange={(e) => setEpisodeId(e.target.value)}
          >
            {(currentProject?.episodes ?? []).map((ep) => (
              <option key={ep.episode_id} value={ep.episode_id}>
                EP{ep.episode_number} · {ep.title}
              </option>
            ))}
          </select>
          <button
            type="button"
            disabled={scriptPast.length === 0}
            onClick={undoScript}
            className="studio-btn-secondary py-1.5 text-xs"
            title="撤销"
          >
            <Undo2 className="h-3.5 w-3.5" />
          </button>
          <button
            type="button"
            disabled={scriptFuture.length === 0}
            onClick={redoScript}
            className="studio-btn-secondary py-1.5 text-xs"
            title="重做"
          >
            <Redo2 className="h-3.5 w-3.5" />
          </button>
          <button
            type="button"
            disabled={busyGlobal}
            onClick={() => void handleSave()}
            className="studio-btn-secondary py-1.5 text-xs"
          >
            <Save className="h-3.5 w-3.5" />
            保存剧本
          </button>
          <button
            type="button"
            disabled={busyGlobal || !scriptPresent?.scenes.length}
            onClick={() => void handleSynthesizeAll()}
            className="studio-btn-primary py-1.5 text-xs"
          >
            <Mic className="h-3.5 w-3.5" />
            批量合成缺失句
          </button>
        </div>
      </div>

      {notice && (
        <div className="rounded-lg border border-emerald-500/40 bg-emerald-500/10 px-4 py-2 text-xs text-emerald-300">
          {notice}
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
            <div className="flex items-center gap-2 text-sm font-medium text-white">
              <Users className="h-4 w-4 text-studio-amber" />
              <span>全局角色圣经 ({characters.length})</span>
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
            <div className="space-y-2">
              {characters.map((ch) => (
                <div
                  key={ch.character_id}
                  className="space-y-2 rounded-lg border border-studio-border bg-studio-bg p-2.5 text-xs"
                >
                  <div className="flex items-center justify-between">
                    <span className="font-medium text-slate-100">{ch.name}</span>
                    <button
                      type="button"
                      onClick={() => void handleDeleteChar(ch.character_id)}
                      className="text-slate-500 hover:text-rose-300"
                    >
                      <Trash2 className="h-3 w-3" />
                    </button>
                  </div>
                  <select
                    className="studio-input w-full py-1 text-[11px]"
                    value={ch.preferred_tts_plugin_id ?? ""}
                    onChange={(e) =>
                      void handleUpdateChar(ch.character_id, {
                        preferred_tts_plugin_id: e.target.value || null,
                      })
                    }
                  >
                    <option value="">默认 TTS 插件</option>
                    {ttsPlugins.map((p) => (
                      <option key={p.plugin_id} value={p.plugin_id}>
                        {p.name} ({p.plugin_id})
                      </option>
                    ))}
                  </select>
                  <select
                    className="studio-input w-full py-1 text-[11px]"
                    value={ch.voice_asset_id ?? ""}
                    onChange={(e) =>
                      void handleUpdateChar(ch.character_id, {
                        voice_asset_id: e.target.value || null,
                      })
                    }
                  >
                    <option value="">未绑定参考音色</option>
                    {voiceAssets.map((v) => (
                      <option key={v.media_asset_id} value={v.media_asset_id}>
                        {v.name}
                      </option>
                    ))}
                  </select>
                </div>
              ))}
            </div>
          </div>

          <div className="studio-card space-y-3 p-4">
            <div className="flex items-center justify-between">
              <div className="flex items-center gap-2 text-sm font-medium text-white">
                <Wand2 className="h-4 w-4 text-studio-accent" />
                <span>导入剧本 · LLM 拆解</span>
              </div>
              <select
                className="studio-input py-1 text-[11px]"
                value={selectedLlmId}
                onChange={(e) => setSelectedLlmId(e.target.value)}
              >
                {llmPlugins.map((p) => (
                  <option key={p.plugin_id} value={p.plugin_id}>
                    {p.plugin_id}
                  </option>
                ))}
              </select>
            </div>
            <textarea
              rows={6}
              className="studio-input w-full text-xs leading-relaxed"
              value={rawScript}
              onChange={(e) => setRawScript(e.target.value)}
              placeholder="每行格式：角色：台词"
            />
            <button
              type="button"
              disabled={busyGlobal}
              onClick={() => void handleSegment()}
              className="studio-btn-primary w-full text-xs"
            >
              <Sparkles className="h-3.5 w-3.5" />
              <span>{busyGlobal ? "拆解中..." : "调用 LLM 分割画本"}</span>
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
            <div className="flex items-center gap-2">
              <span className="text-slate-400">当前合成 TTS 插件：</span>
              <select
                className="studio-input py-1 text-xs"
                value={selectedTtsId}
                onChange={(e) => setSelectedTtsId(e.target.value)}
              >
                {ttsPlugins.map((p) => (
                  <option key={p.plugin_id} value={p.plugin_id}>
                    {p.name} ({p.plugin_id})
                  </option>
                ))}
              </select>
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

          {!scriptPresent || scriptPresent.scenes.length === 0 ? (
            <div className="studio-card flex h-64 items-center justify-center text-sm text-slate-500">
              请在左侧粘贴剧本并点击「调用 LLM 分割画本」。
            </div>
          ) : (
            scriptPresent.scenes.map((scene) => (
              <div key={scene.scene_id} className="studio-card space-y-3 p-4">
                <div className="flex items-center justify-between border-b border-studio-border pb-2">
                  <h2 className="font-medium text-white">{scene.title}</h2>
                  <span className="text-xs text-slate-500">{scene.lines.length} 句台词</span>
                </div>

                {scene.lines.map((line) => {
                  const activeTake =
                    line.takes.find((t) => t.take_id === line.active_take_id) ??
                    line.takes[line.takes.length - 1] ??
                    null;
                  const draft = pinyinDrafts[line.line_id] ?? { text: "", pinyin: "" };

                  return (
                    <div
                      key={line.line_id}
                      className="space-y-3 rounded-lg border border-studio-border bg-studio-bg/80 p-3.5"
                    >
                      <div className="flex flex-wrap items-center gap-2">
                        <span className="font-mono text-[11px] text-slate-500">{line.line_id}</span>
                        <select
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
                          className="studio-input py-1 text-xs"
                          value={line.emotion_tag}
                          onChange={(e) => updateLine(line.line_id, { emotion_tag: e.target.value })}
                        >
                          {EMOTION_OPTIONS.map((em) => (
                            <option key={em} value={em}>
                              {em}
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
                            className="studio-input w-16 py-1 text-xs"
                            value={line.speed_factor}
                            onChange={(e) =>
                              updateLine(line.line_id, { speed_factor: Number(e.target.value) || 1.0 })
                            }
                          />
                        </label>
                        <label className="flex items-center gap-1 text-[11px] text-slate-400">
                          锁定ms
                          <input
                            type="number"
                            min={0}
                            className="studio-input w-20 py-1 text-xs"
                            placeholder="自动"
                            value={line.target_duration_ms ?? ""}
                            onChange={(e) =>
                              updateLine(line.line_id, {
                                target_duration_ms: e.target.value ? Number(e.target.value) : null,
                              })
                            }
                          />
                        </label>
                        <button
                          type="button"
                          disabled={busyLineId === line.line_id}
                          onClick={() => void handleSynthesizeLine(line)}
                          className="studio-btn-primary ml-auto py-1 text-xs"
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

                      <textarea
                        rows={2}
                        className="studio-input w-full text-sm leading-relaxed"
                        value={line.text}
                        onChange={(e) => updateLine(line.line_id, { text: e.target.value })}
                      />

                      {/* Pinyin Overrides */}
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

                      {/* ASR QA Status / Diff */}
                      {line.qa_report &&
                        (line.qa_report.status === "pass" ? (
                          <div className="flex items-center gap-1.5 text-xs text-emerald-300">
                            <CheckCircle2 className="h-3.5 w-3.5" />
                            <span>ASR 反向质检通过 (CER 0.0%)</span>
                          </div>
                        ) : (
                          <DiffHighlightedText text={line.text} qa={line.qa_report} />
                        ))}

                      {/* Active Take Waveform + Take Switcher */}
                      {activeTake && (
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
                            title={`${line.line_id} · ${line.text.slice(0, 12)}`}
                            durationMs={activeTake.duration_ms}
                          />
                        </div>
                      )}
                    </div>
                  );
                })}
              </div>
            ))
          )}
        </section>
      </div>
    </div>
  );
}
