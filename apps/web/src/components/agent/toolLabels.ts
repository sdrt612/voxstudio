export interface ToolHumanMeta {
  label: string;
  running: string;
  category: string;
}

export const TOOL_HUMAN_LABELS: Record<string, ToolHumanMeta> = {
  inspect_episode_state: {
    label: "已查看本集进度",
    running: "正在查看本集进度…",
    category: "剧集诊断",
  },
  read_canvas_selection: {
    label: "已读取选中卡片",
    running: "正在读取选中卡片…",
    category: "画布读取",
  },
  load_creation_skill: {
    label: "已参考创作规范",
    running: "正在参考创作规范…",
    category: "创作规范",
  },
  search_audio_assets: {
    label: "已检索曲库素材",
    running: "正在检索曲库与音效…",
    category: "曲库检索",
  },
  propose_director_plan: {
    label: "已整理导演方案",
    running: "正在整理导演方案…",
    category: "方案规划",
  },
  patch_script_scenes: {
    label: "已更新剧本场次",
    running: "正在更新剧本场次…",
    category: "剧本编辑",
  },
  patch_canvas_nodes: {
    label: "已调整画布卡片",
    running: "正在调整画布卡片…",
    category: "画布精修",
  },
  run_audio_synthesis: {
    label: "已提交音频生成",
    running: "正在提交配音生成…",
    category: "音频生成",
  },
  sync_canvas_to_timeline: {
    label: "已同步至时间轴",
    running: "正在同步至多轨时间轴…",
    category: "同步时间轴",
  },
  trigger_review_or_export: {
    label: "已执行质检与交付",
    running: "正在执行质检与交付…",
    category: "审片交付",
  },
};

export function getToolHumanMeta(toolName?: string): ToolHumanMeta {
  if (!toolName) {
    return { label: "已完成步骤", running: "正在处理…", category: "执行确认" };
  }
  return (
    TOOL_HUMAN_LABELS[toolName] ?? {
      label: "已完成步骤",
      running: "正在处理…",
      category: "执行确认",
    }
  );
}
