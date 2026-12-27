"use client";

import type { Edge, Node } from "@xyflow/react";
import {
  ChevronDown,
  ChevronRight,
  Crosshair,
  Loader2,
  Lock,
  Music,
  Play,
  Search,
  Sparkles,
  StickyNote,
  X,
} from "lucide-react";
import { useMemo, useState } from "react";

import type { CanvasActions, NodeMeta } from "./CanvasNodes";
import {
  buildStoryboardRows,
  type CharacterRegistry,
  type EffectiveNodeStatus,
} from "./canvasProjection";
import { EMOTION_OPTIONS } from "./NodeInspectorPanel";

export function StoryboardTableView({
  nodes,
  edges,
  nodeStatuses,
  nodeMeta,
  charRegistry,
  actions,
  activeCharacterFilter,
  inspectorNodeId,
  onClearCharacterFilter,
  onToggleCharacterFilter,
  onSelectNode,
  onJumpToCanvasNode,
  onOpenSceneInCanvas,
}: {
  nodes: readonly Node[];
  edges: readonly Edge[];
  nodeStatuses: Record<string, string>;
  nodeMeta: Record<string, NodeMeta>;
  charRegistry: CharacterRegistry;
  actions: CanvasActions;
  activeCharacterFilter: string | null;
  inspectorNodeId: string | null;
  onClearCharacterFilter: () => void;
  onToggleCharacterFilter: (charName: string) => void;
  onSelectNode: (nodeId: string) => void;
  onJumpToCanvasNode: (sceneGroupId: string, nodeId: string) => void;
  onOpenSceneInCanvas: (sceneGroupId: string) => void;
}) {
  const [search, setSearch] = useState("");
  const [statusFilter, setStatusFilter] = useState<"all" | EffectiveNodeStatus>("all");
  const [collapsedScenes, setCollapsedScenes] = useState<Set<string>>(() => new Set());
  const [busyRowId, setBusyRowId] = useState<string | null>(null);

  const sceneGroups = useMemo(
    () => buildStoryboardRows(nodes, edges, nodeStatuses, charRegistry, nodeMeta),
    [nodes, edges, nodeStatuses, charRegistry, nodeMeta],
  );

  const totalCount = useMemo(
    () => sceneGroups.reduce((acc, g) => acc + g.rows.length, 0),
    [sceneGroups],
  );

  const filteredGroups = useMemo(() => {
    const q = search.trim().toLowerCase();
    return sceneGroups
      .map((g) => {
        const rows = g.rows.filter((r) => {
          if (activeCharacterFilter && r.characterName !== activeCharacterFilter) return false;
          if (statusFilter !== "all" && r.status !== statusFilter) return false;
          if (q) {
            const hay = [
              r.characterName,
              r.text,
              r.emotionTag,
              ...r.sfxItems.map((s) => s.label),
              ...r.fxItems.map((f) => f.label),
            ]
              .join(" ")
              .toLowerCase();
            if (!hay.includes(q)) return false;
          }
          return true;
        });
        return { ...g, rows };
      })
      .filter((g) => g.rows.length > 0);
  }, [sceneGroups, search, statusFilter, activeCharacterFilter]);

  const matchCount = useMemo(
    () => filteredGroups.reduce((acc, g) => acc + g.rows.length, 0),
    [filteredGroups],
  );

  const toggleScene = (groupId: string) => {
    setCollapsedScenes((prev) => {
      const next = new Set(prev);
      if (next.has(groupId)) next.delete(groupId);
      else next.add(groupId);
      return next;
    });
  };

  const handleDrawRow = async (nodeId: string) => {
    setBusyRowId(nodeId);
    try {
      await actions.synthesizeNode(nodeId, actions.ttsPlugins[0]?.plugin_id ?? "mock-tts");
    } finally {
      setBusyRowId(null);
    }
  };

  return (
    <div className="flex min-h-0 flex-1 flex-col bg-[#0e0f12]">
      {/* Filter Toolbar */}
      <div className="flex h-10 shrink-0 items-center justify-between gap-2 border-b border-[#222631] bg-[#13151b] px-3 text-xs">
        <div className="flex items-center gap-2">
          <div className="relative">
            <Search className="pointer-events-none absolute left-2 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-zinc-500" />
            <input
              value={search}
              onChange={(e) => setSearch(e.target.value)}
              placeholder="搜台词 / 角色 / 音效..."
              className="h-7 w-56 rounded-md border border-[#2a2f3b] bg-[#0e0f12] pl-7 pr-6 text-[11px] text-zinc-100 outline-none placeholder:text-zinc-500 focus:border-sky-400/70"
            />
            {search && (
              <button
                type="button"
                onClick={() => setSearch("")}
                className="absolute right-1.5 top-1/2 -translate-y-1/2 text-zinc-500 hover:text-white"
              >
                <X className="h-3 w-3" />
              </button>
            )}
          </div>

          <div className="flex items-center rounded-md border border-[#252934] bg-[#0e0f12] p-0.5 text-[10px]">
            {([
              ["all", "全部"],
              ["ready", "就绪"],
              ["pending", "待生成"],
              ["error", "失败"],
            ] as const).map(([val, lbl]) => (
              <button
                key={val}
                type="button"
                onClick={() => setStatusFilter(val)}
                className={`rounded px-2 py-0.5 font-medium transition ${
                  statusFilter === val ? "bg-[#222733] text-white" : "text-zinc-500 hover:text-zinc-200"
                }`}
              >
                {lbl}
              </button>
            ))}
          </div>

          {activeCharacterFilter && (
            <button
              type="button"
              onClick={onClearCharacterFilter}
              className="inline-flex items-center gap-1 rounded-full border border-sky-500/40 bg-sky-500/15 px-2 py-0.5 text-[10px] text-sky-200 hover:bg-sky-500/25"
            >
              筛选：{activeCharacterFilter}
              <X className="h-2.5 w-2.5" />
            </button>
          )}
        </div>

        <div className="font-mono text-[10px] text-zinc-400">
          显示 {matchCount} / {totalCount} 句
        </div>
      </div>

      {/* Scrollable Grouped Table */}
      <div className="min-h-0 flex-1 overflow-y-auto">
        {filteredGroups.length === 0 ? (
          <div className="flex h-48 items-center justify-center text-xs text-zinc-500">
            没有匹配的台词记录
          </div>
        ) : (
          <table className="w-full border-collapse text-left text-xs">
            <thead className="sticky top-0 z-10 border-b border-[#252934] bg-[#14161b] text-[10px] font-medium text-zinc-400">
              <tr>
                <th className="w-10 px-3 py-2">#</th>
                <th className="w-24 px-2 py-2">角色</th>
                <th className="px-2 py-2">台词</th>
                <th className="w-24 px-2 py-2">情绪</th>
                <th className="w-28 px-2 py-2">空间 FX</th>
                <th className="w-40 px-2 py-2">锚定 SFX</th>
                <th className="w-40 px-2 py-2">Take 盲听</th>
                <th className="w-16 px-2 py-2 text-center">状态</th>
              </tr>
            </thead>
            {filteredGroups.map((group) => {
              const collapsed = collapsedScenes.has(group.groupId);
              return (
                <tbody key={group.groupId}>
                  <tr className="border-y border-[#222631] bg-[#14161b]/95">
                    <td colSpan={8} className="px-3 py-1.5">
                      <div className="flex items-center justify-between gap-2">
                        <button
                          type="button"
                          onClick={() => toggleScene(group.groupId)}
                          className="inline-flex items-center gap-1.5 text-xs font-semibold text-sky-200 hover:text-white"
                        >
                          {collapsed ? (
                            <ChevronRight className="h-3.5 w-3.5" />
                          ) : (
                            <ChevronDown className="h-3.5 w-3.5" />
                          )}
                          <span className="rounded bg-sky-500/20 px-1.5 py-0.5 font-mono text-[10px] text-sky-300">
                            S{group.index}
                          </span>
                          <span>{group.title}</span>
                          <span className="font-mono text-[10px] font-normal text-zinc-400">
                            {group.readyCount}/{group.totalCount} 就绪
                          </span>
                        </button>
                        <div className="flex items-center gap-1.5">
                          <button
                            type="button"
                            onClick={() => void actions.auditionSelection([group.groupId])}
                            className="inline-flex items-center gap-1 rounded bg-emerald-500/15 px-2 py-0.5 text-[10px] text-emerald-300 hover:bg-emerald-500/30"
                          >
                            <Play className="h-2.5 w-2.5" /> 试听本场
                          </button>
                          <button
                            type="button"
                            onClick={() => onOpenSceneInCanvas(group.groupId)}
                            className="inline-flex items-center gap-1 rounded border border-[#2f3545] bg-[#1b1e25] px-2 py-0.5 text-[10px] text-zinc-300 hover:border-sky-400 hover:text-white"
                          >
                            在画布打开 →
                          </button>
                        </div>
                      </div>
                    </td>
                  </tr>

                  {!collapsed &&
                    group.rows.map((row) => {
                      const activeIdx = Math.max(
                        0,
                        row.takes.findIndex((t) => t.take_id === row.activeTakeId),
                      );
                      const activeTake = row.takes[activeIdx] ?? row.takes[row.takes.length - 1];
                      const selected = inspectorNodeId === row.nodeId;
                      const ledCls =
                        row.status === "ready"
                          ? "bg-emerald-400"
                          : row.status === "generating"
                            ? "bg-sky-400 animate-pulse"
                            : row.status === "error"
                              ? "bg-rose-500"
                              : "bg-zinc-500";

                      return (
                        <tr
                          key={row.nodeId}
                          onClick={() => onSelectNode(row.nodeId)}
                          className={`cursor-pointer border-b border-[#1a1d24] transition ${
                            selected
                              ? "bg-sky-500/10"
                              : "hover:bg-[#161920]"
                          }`}
                        >
                          <td className="px-3 py-2 font-mono text-[10px] text-zinc-500">
                            {row.seqIndex}
                          </td>
                          <td className="px-2 py-2">
                            <button
                              type="button"
                              onClick={(e) => {
                                e.stopPropagation();
                                onToggleCharacterFilter(row.characterName);
                              }}
                              className="inline-flex items-center gap-1.5 rounded-full border px-2 py-0.5 text-[10px] font-medium transition hover:brightness-110"
                              style={{
                                borderColor: row.characterColor.border,
                                backgroundColor: row.characterColor.bg,
                                color: row.characterColor.text,
                              }}
                              title="点击按此角色筛选"
                            >
                              <span
                                className="h-1.5 w-1.5 rounded-full"
                                style={{ backgroundColor: row.characterColor.hex }}
                              />
                              <span className="max-w-[68px] truncate">{row.characterName}</span>
                            </button>
                          </td>
                          <td className="px-2 py-2 text-[11px] leading-snug text-zinc-200">
                            <div className="flex items-start gap-1.5">
                              {row.locked && <Lock className="mt-0.5 h-3 w-3 shrink-0 text-amber-400" />}
                              <span className="line-clamp-2">{row.text}</span>
                              {row.stickyItems.length > 0 && (
                                <button
                                  type="button"
                                  onClick={(e) => {
                                    e.stopPropagation();
                                    onSelectNode(row.stickyItems[0]!.id);
                                  }}
                                  className="shrink-0 rounded bg-yellow-500/15 p-0.5 text-yellow-300 hover:bg-yellow-500/30"
                                  title={row.stickyItems.map((s) => s.note).join(" | ")}
                                >
                                  <StickyNote className="h-3 w-3" />
                                </button>
                              )}
                            </div>
                          </td>
                          <td className="px-2 py-2" onClick={(e) => e.stopPropagation()}>
                            <select
                              value={row.emotionTag}
                              onChange={(e) => actions.updateNodeData(row.nodeId, { emotion_tag: e.target.value })}
                              className="h-6 w-full rounded border border-[#2a2f3b] bg-[#0e0f12] px-1 text-[10px] text-zinc-200 outline-none focus:border-sky-400"
                            >
                              {!EMOTION_OPTIONS.includes(row.emotionTag) && (
                                <option value={row.emotionTag}>{row.emotionTag}</option>
                              )}
                              {EMOTION_OPTIONS.map((em) => (
                                <option key={em} value={em}>{em}</option>
                              ))}
                            </select>
                          </td>
                          <td className="px-2 py-2">
                            <div className="flex flex-wrap gap-1">
                              {row.fxItems.length === 0 ? (
                                <span className="text-[10px] text-zinc-600">—</span>
                              ) : (
                                row.fxItems.map((fx) => (
                                  <button
                                    key={fx.id}
                                    type="button"
                                    onClick={(e) => {
                                      e.stopPropagation();
                                      onSelectNode(fx.id);
                                    }}
                                    className="inline-flex items-center gap-0.5 rounded bg-purple-500/15 px-1.5 py-0.5 text-[10px] text-purple-300 hover:bg-purple-500/30"
                                  >
                                    <Sparkles className="h-2.5 w-2.5" />
                                    <span className="max-w-[70px] truncate">{fx.label.replace(/预设|声场|质感/g, "")}</span>
                                  </button>
                                ))
                              )}
                            </div>
                          </td>
                          <td className="px-2 py-2">
                            <div className="flex flex-wrap gap-1">
                              {row.sfxItems.length === 0 ? (
                                <span className="text-[10px] text-zinc-600">—</span>
                              ) : (
                                row.sfxItems.map((sfx) => (
                                  <span
                                    key={sfx.id}
                                    className="inline-flex items-center gap-1 rounded bg-cyan-500/15 px-1.5 py-0.5 text-[10px] text-cyan-200"
                                  >
                                    <button
                                      type="button"
                                      onClick={(e) => {
                                        e.stopPropagation();
                                        onSelectNode(sfx.id);
                                      }}
                                      className="inline-flex items-center gap-0.5 hover:text-white"
                                    >
                                      <Music className="h-2.5 w-2.5" />
                                      <span className="max-w-[82px] truncate">
                                        {sfx.label.replace(/^音效[:：]\s*/, "")}
                                      </span>
                                    </button>
                                    {sfx.assetId && (
                                      <button
                                        type="button"
                                        onClick={(e) => {
                                          e.stopPropagation();
                                          void actions.auditionAsset(sfx.assetId!);
                                        }}
                                        className="text-cyan-300 hover:text-white"
                                        title="试听音效"
                                      >
                                        <Play className="h-2.5 w-2.5" />
                                      </button>
                                    )}
                                  </span>
                                ))
                              )}
                            </div>
                          </td>
                          <td className="px-2 py-2">
                            <div className="flex items-center gap-1.5">
                              <span className="shrink-0 font-mono text-[10px] text-zinc-300">
                                {row.takes.length === 0
                                  ? "0"
                                  : actions.blindMode
                                    ? `方案${String.fromCharCode(65 + activeIdx)}`
                                    : `T${activeIdx + 1}/${row.takes.length}`}
                              </span>
                              {activeTake?.media_asset_id && (
                                <button
                                  type="button"
                                  onClick={(e) => {
                                    e.stopPropagation();
                                    void actions.auditionAsset(activeTake.media_asset_id);
                                  }}
                                  className="inline-flex h-5 w-5 shrink-0 items-center justify-center rounded bg-emerald-500/20 text-emerald-300 hover:bg-emerald-500/35"
                                  title="试听当前 Take"
                                >
                                  <Play className="h-2.5 w-2.5" />
                                </button>
                              )}
                              <button
                                type="button"
                                disabled={busyRowId === row.nodeId}
                                onClick={(e) => {
                                  e.stopPropagation();
                                  void handleDrawRow(row.nodeId);
                                }}
                                className="shrink-0 rounded bg-[#1f2430] px-1.5 py-0.5 text-[10px] text-zinc-200 hover:bg-emerald-500/25 hover:text-emerald-200 disabled:opacity-50"
                              >
                                {busyRowId === row.nodeId ? (
                                  <Loader2 className="h-3 w-3 animate-spin" />
                                ) : (
                                  "+ 抽卡"
                                )}
                              </button>
                            </div>
                          </td>
                          <td className="px-2 py-2">
                            <div className="flex items-center justify-center gap-2">
                              <span className={`h-2 w-2 rounded-full ${ledCls}`} />
                              <button
                                type="button"
                                onClick={(e) => {
                                  e.stopPropagation();
                                  onJumpToCanvasNode(group.groupId, row.nodeId);
                                }}
                                className="rounded p-0.5 text-zinc-500 hover:bg-[#222733] hover:text-sky-300"
                                title="在 L2 画布中定位此节点"
                              >
                                <Crosshair className="h-3.5 w-3.5" />
                              </button>
                            </div>
                          </td>
                        </tr>
                      );
                    })}
                </tbody>
              );
            })}
          </table>
        )}
      </div>
    </div>
  );
}
