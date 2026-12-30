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
  read_file: {
    label: "已读取工作区文件",
    running: "正在读取工作区文件…",
    category: "沙箱读取",
  },
  edit_file: {
    label: "已编辑工作区文件",
    running: "正在局部编辑文件…",
    category: "沙箱编辑",
  },
  run_bash: {
    label: "已完成沙箱音频处理",
    running: "沙箱音频处理中…",
    category: "沙箱执行",
  },
  vox_ai: {
    label: "已调用 AI / 音效库",
    running: "正在调用受控 AI 代理…",
    category: "受控算力",
  },
  inspect_audio: {
    label: "已完成音频质检测试",
    running: "正在检测静音/响度/错字…",
    category: "音频质检",
  },
  validate_script_structure: {
    label: "已校验剧本分场与角色",
    running: "正在自检剧本分场与角色结构…",
    category: "剧本校验",
  },
  apply_to_studio: {
    label: "已原子回写工程",
    running: "正在校验并落库工程…",
    category: "双向同步",
  },
  request_approval: {
    label: "等待人工审批确认",
    running: "正在生成审批确认卡…",
    category: "安全门禁",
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
