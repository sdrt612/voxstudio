# VoxStudio v5.0 技术规格书：纯人工可控工作站 × 每用户音频沙箱 AI IDE

> **文档定位**：面向 AI 编程代理（Antigravity / Codex / Claude Code）与核心开发者的直接施工规格书。  
> **基线版本**：VoxStudio v4.0（commit `9747c125`，Alembic Head `0006_asset_content_tags.py`，已具备 26 张业务表、520 条全局音效库、SiliconFlow ASR、全站 401 门禁、三步导演工作流及 ReAct Agent 底座）。  
> **目标形态**：将 VoxStudio 升级为 **“纯人工零 AI 即可独立成片的云端广播剧工作站（Web DAW）+ 每用户独立受控音频沙箱与 6 大原子工具自愈 AI 副驾驶”**。

---

## 1. 核心架构铁律（不可违背）

在继承 `MASTER_SPEC.md` 原有铁律（零 GPU 插件解耦、契约优先 `packages/contracts/`、RustFS 双流媒资隔离 `master.wav / preview.opus / peaks.json`、广电 48kHz/24-bit 声学底线）的基础上，v5.0 强制确立以下 4 条新铁律：

1. **纯人工零 AI 可独立成片（Manual-First, AI-Accelerated）**
   - 即使关闭所有外部 LLM/TTS 插件、彻底收起右侧 AI 面板，用户仍必须能通过**手动建场写稿 + 上传本地素材 / 麦克风现场直录 / 拖拽 520 条素材库 + 手动画布/多轨/单轨精剪 + 三审与本地 FFmpeg 混音导出**完成一整部广播剧的生产交付。
   - 界面任何主干流程不得强制要求用户输入 Prompt 或调用大模型才能进入下一步。
2. **项目即文件系统（Project-as-Filesystem）双向镜像**
   - 每个活跃用户在沙箱内获得当前剧集的真实结构化工作目录（`script.md`、`cast.yaml`、`canvas.json`、`timeline.json`、`plan.md`、`assets/`、`outputs/`），与 PostgreSQL/RustFS 保持严格契约一致。
   - 人工编辑与 AI 沙箱编辑平权读写同一份数据，通过乐观锁版本号防冲突。
3. **非破坏性落盘与锁定硬禁区**
   - 凡是用户标记 `locked: true` 的画布卡片、场次、时间轴轨道或音频块，服务端回写引擎**硬性拒绝** AI 沙箱的任何修改。
   - AI 对已有台词或录音的重新生成与加工，默认追加为新版本（新 Take），绝不删除或覆盖用户上传或现场录制的原声（Take 1）；每轮 AI 落盘自动创建 `EpisodeSnapshotRow`，支持一键撤销。
4. **沙箱权限锁死与密钥零泄露**
   - 沙箱容器仅用于音频节目生产，强制断外网（`network_mode: none`）、禁止提权、限制 CPU/内存/磁盘与全局并发总量。
   - 所有外部 AI 引擎密钥（MiniMax、即梦、SiliconFlow）严禁进入沙箱环境变量或文件系统；沙箱只能通过受控本地 Unix Socket 代理调用主后端接口，天然继承当前登录用户的项目 RBAC 权限、计量统计与付费审批卡。

---

## 2. 模块一：纯人工零 AI 全链路保障与补齐

在接入沙箱前，先确保“零 AI 模式”在 v4.0 现有代码上 100% 畅通无阻。AI 施工时需逐项核查并补齐以下交互与接口：

| 生产环节 | 现有基础 | v5.0 必须保证的纯人工能力 | 对应文件 |
| :--- | :--- | :--- | :--- |
| **立项与冷启动** | `StudioHomeWorkspace.tsx` 居中创作框 | 新增显式次级入口「新建空白剧集（不使用 AI）」，直接创建空项目与 EP01 并进入「① 写稿与配音」。 | `apps/web/src/components/home/StudioHomeWorkspace.tsx` |
| **剧本与角色** | `ScriptStudioWorkspace.tsx` | 支持无 LLM 手动新增/排序/删除场次与台词行、手动创建角色并绑定本地参考音或跳过音色卡。 | `apps/web/src/components/script/ScriptStudioWorkspace.tsx` |
| **3 种零 AI 音源** | `micRecorder.ts` + `media.py` + 520 音效库 | 1) **本地上传**：任意台词行、画布卡、时间轴轨均支持直接拖入 `.wav/.mp3/.flac/.m4a` 上传并立即绑定为 Take；2) **现场直录**：台词行与时间轴轨一键开启浏览器麦克风直录并保存为新 Take；3) **素材库直用**：侧边素材抽屉支持搜索 520 条全局音效库，试听后一键添加到当前场次或时间轴光标处。 | `apps/web/src/components/script/ScriptStudioWorkspace.tsx`, `TimelineWorkspace.tsx`, `AssetLibraryWorkspace.tsx` |
| **画布与多轨精剪** | `InfiniteCanvasWorkspace.tsx`, `ClipDetailEditor.tsx` | 支持纯手工新建/连线/锁定画布卡、手工同步入轨、在底部单轨精剪器修气口/淡入淡出/增益/切 Take。 | `apps/web/src/components/canvas/InfiniteCanvasWorkspace.tsx`, `ClipDetailEditor.tsx` |
| **审片与广电交付** | `ReviewWorkspace.tsx`, `render.py` | 零 AI 状态下支持人工波形打点审片、三审流转、纯本地 FFmpeg 混音渲染与 `-23 LUFS` 合规包导出。 | `apps/web/src/components/review/ReviewWorkspace.tsx`, `apps/api/app/routers/render.py` |
| **AI 面板隐身** | `AgentDrawer.tsx` | 右侧 AI 面板默认可一键收起/关闭（并记忆用户偏好到 `UserPreferenceRow`），收起后主工作区占满 100% 宽度。 | `apps/web/src/components/layout/AppShell.tsx`, `AgentDrawer.tsx` |

---

## 3. 模块二：每用户隔离音频沙箱池（Audio Sandbox Pool）

### 3.1 沙箱专用镜像（`docker/sandbox/Dockerfile`）

构建轻量纯 CPU 音频处理镜像 `voxstudio/audio-sandbox:v5`：
- **基础镜像**：`python:3.12-slim-bookworm`
- **系统音频工具**：`ffmpeg`, `sox`, `libsox-fmt-all`, `libsndfile1`
- **Python 音频库**：`numpy`, `scipy`, `soundfile`, `pydub`, `pyloudnorm`, `pyyaml`, `httpx`
- **内置命令行工具**：`/usr/local/bin/vox`（即 `vox_cli.py`，只通过 Unix Socket `/run/vox/proxy.sock` 与主后端通信，不直连数据库、不直连 RustFS、不含任何外部密钥）
- **运行身份**：非 root 用户 `voxsbx`（UID/GID `10001:10001`）

### 3.2 沙箱生命周期与安全管理器（`apps/api/app/harness/sandbox_manager.py`）

新增配置项至 `apps/api/app/core/config.py` 与 `.env.example`：

| 环境变量 | 默认值 | 说明 |
| :--- | :--- | :--- |
| `SANDBOX_ENABLED` | `true` | 是否启用每用户独立音频沙箱（关闭时自动退化为仅固定工具模式） |
| `SANDBOX_IMAGE` | `voxstudio/audio-sandbox:v5` | 沙箱镜像名 |
| `SANDBOX_MAX_CONCURRENT` | `12` | 全局同时运行的最大活跃沙箱数（控制用户总量） |
| `SANDBOX_CPU_LIMIT` | `2.0` | 单沙箱 CPU 核数上限 |
| `SANDBOX_MEMORY_LIMIT` | `2g` | 单沙箱内存硬上限（禁止 swap 溢出） |
| `SANDBOX_DISK_QUOTA_MB` | `10240` | 单沙箱工作目录磁盘上限（10 GB） |
| `SANDBOX_IDLE_TTL_SECONDS` | `900` | 闲置 15 分钟自动销毁容器（保留宿主机剧集镜像卷，下次开口秒恢复） |
| `SANDBOX_CMD_TIMEOUT_SECONDS` | `120` | 单次同步 bash 执行超时；超过 10 秒支持自动转后台长任务 |
| `SANDBOX_ROOT_DIR` | `/var/lib/voxstudio/sandboxes` | 宿主机沙箱工作目录与 Unix Socket 挂载根路径 |

**容器启动硬性安全参数**：
- `network_mode="none"`（彻底断外网、禁扫台内网）
- `read_only=True`（根文件系统只读，仅 `/workspace` 与 `/tmp` 可写）
- `cap_drop=["ALL"]`、`security_opt=["no-new-privileges:true"]`
- `pids_limit=128`（防 Fork 炸弹）
- 挂载卷仅限当前用户目录：
  - `{SANDBOX_ROOT_DIR}/{user_id}/workspace:/workspace:rw`
  - `{SANDBOX_ROOT_DIR}/{user_id}/proxy.sock:/run/vox/proxy.sock:rw`

### 3.3 受控本地代理（`apps/api/app/routers/sandbox_proxy.py`）

主后端为每个活跃沙箱在宿主机侧监听一个 Unix Domain Socket（或挂载独立内部代理进程转发到 FastAPI 内部路由），实现：
1. 绑定 `user_id` 与当前活跃 `session_id`（由主后端按容器 Socket 物理隔离识别身份，沙箱内无法伪造他人身份）。
2. 仅暴露 4 个受控音频操作接口给容器内 `vox` CLI：
   - `POST /proxy/ai/invoke`：代调用 TTS / 即梦 SeedAudio 1.5 / SiliconFlow ASR / 520 音效库检索（走现有 `PluginRegistry`，自动扣减计量、校验预算与审批状态）。
   - `POST /proxy/assets/fetch`：按 `asset_id` 将当前项目有权限访问的音频或全局 520 音效库文件拉取到 `/workspace/<ep>/assets/`。
   - `POST /proxy/audio/inspect`：触发服务端 `ffprobe` + `pyloudnorm` + SiliconFlow ASR 质检。
   - `POST /proxy/workspace/apply`：触发沙箱变更校验与原子回写数据库。

---

## 4. 模块三：双向镜像工作区与防冲突同步协议

### 4.1 剧集工作区标准目录结构

每次进入或唤醒会话时，`apps/api/app/harness/workspace_mirror.py` 将指定剧集展开至 `/workspace/{episode_id}/`：

```text
/workspace/{episode_id}/
├── .vox_state.json       # 元数据：project_id, episode_id, base_revision, locked_node_ids, locked_track_ids
├── script.md             # 人类与 AI 均可直接读写的分场剧本（含 scene_id、line_id、speaker、emotion）
├── cast.yaml             # 角色表、音色锚点、参考音 asset_id 映射
├── canvas.json           # 严格遵循 packages/contracts CanvasGraph Schema
├── timeline.json         # 严格遵循 packages/contracts TimelineProject Schema
├── plan.md               # 当前制作清单与分批执行进度表（前端中栏同步渲染）
├── assets/               # 本集已有音频（48kHz master.wav）与 sfx_catalog_index.json（520 条音效索引）
└── outputs/              # AI 脚本生成的待入库新音频、特效加工件与临时混音文件
```

### 4.2 双向原子同步与防冲突规则（`apply_to_studio`）

当 AI 调用 `apply_to_studio`（或用户点击审批卡确认执行）时，后端执行严格 6 步原子提交：

1. **契约校验**：使用 `packages/contracts/` 的 Pydantic 模型校验 `canvas.json`、`timeline.json` 与 `script.md` 解析结果；格式不合法直接返回精确字段错误给 AI 自修，不碰数据库。
2. **乐观锁冲突检测**：比对 `.vox_state.json` 中的 `base_revision` 与数据库 `EpisodeRow.workspace_revision`。若期间人工在前端修改了同一场次/轨道，返回冲突明细（标出人工改了哪几行/哪几轨），由 AI 增量合并后再提交，**绝不静默覆盖人工编辑**。
3. **锁定节点与轨道硬拦截**：对比修改前后的 diff，只要触及任何 `locked: true` 的画布节点、时间轴轨道或音频块，立刻拦截拒绝并列出被锁 ID。
4. **音频自动双流入库**：扫描 `outputs/` 中被引用的新音频文件，逐一验证非空且可解码，通过现有 `media_ingest` 管线生成 48kHz/24-bit `master.wav` + `preview.opus` + `peaks.json` 并上传 RustFS，自动替换为正式 `asset_id`。
5. **非破坏性 Take 追加与快照备份**：
   - 修改前自动写入一条 `EpisodeSnapshotRow`（标记 `source="agent_pre_apply"`，前端支持一键撤销）。
   - 若某台词/音频块已有原音频（特别是人工上传或现场录音），AI 新生成的音频默认追加到该节点的 `takes[]` 列表并可切换为激活项，**严禁删除原 Take 1**。
6. **原子落库与 SSE 实时广播**：更新 `EpisodeRow` 并递增 `workspace_revision`，通过 SSE 推送 `workspace_updated` 事件（含 `changed_node_ids`、`changed_clip_ids`、`plan_md`），前端画布与时间轴无刷新高亮更新。

---

## 5. 模块四：6 大原子工具与音频自愈 Agent 底座

### 5.1 升级执行循环（`apps/api/app/harness/loop.py`）

- **原生 Tool Calling 替代正则抠 JSON**：升级 `PluginRegistry` 的 LLM 调用层，优先使用 OpenAI/MiniMax/DeepSeek 标准 `tools` + `tool_calls` 协议；仅在旧模型不支持原生工具调用时降级回 JSON Schema 解析。
- **可控多步循环与长任务接管**：
  - 单轮默认上限 `MAX_REACT_STEPS = 12`（环境变量可配），单轮软超时 `120s`；保留 `should_stop` 随时急停与 `pop_steers` 中途插话纠偏。
  - 当 `run_bash` 触发批量长任务（例如批量生成 50+ 条音效、长录音切片）运行超过 10 秒时，自动转为**后台驻留任务（Background Run）**，释放对话框允许用户继续聊天或关闭网页，日志通过 SSE 持续流式回传并支持断点续跑。
- **保留现有问候快通道与中文标签**：延续 v3.1/v4.0 的 `_is_chitchat_or_guidance`（问候/闲聊零工具调用）与前端大白话中文状态映射。

### 5.2 6 大原子工具契约（`apps/api/app/harness/atomic_tools.py`）

| 工具名 | 风险级别 | 输入参数概要 | 核心职责与行为 |
| :--- | :--- | :--- | :--- |
| `read_file` | 只读 | `path`, `start_line?`, `end_line?` | 读取 `/workspace/{episode_id}/` 内文件（如 `script.md`、`plan.md`、`canvas.json`、`sfx_catalog_index.json`）。 |
| `edit_file` | 沙箱写 | `path`, `old_str`, `new_str` (或 `create_content`) | 精准局部编辑工作区文件，避免整文件重写破坏布局。 |
| `run_bash` | 沙箱执行 | `command`, `background?: bool`, `timeout?: int` | 在用户隔离音频沙箱内执行 Python / FFmpeg / SoX / `vox` 批处理命令；捕获 `stdout/stderr/exit_code` 供自愈循环排查。 |
| `vox_ai` | 受控/付费 | `action` (`tts` / `seed_audio` / `sfx_search` / `asr`), `params` | 通过本地代理调用主后端真实 AI 插件或 520 音效库；单次批量消耗超过阈值自动转 `request_approval`。 |
| `inspect_audio` | 只读质检 | `file_path`, `expected_text?`, `target_lufs?`, `target_duration_sec?` | **音频版单元测试**：自动执行静音/截断检测、响度/削波检测、时长核对及 SiliconFlow ASR 错字比对，输出结构化 PASS/FAIL 报告与修复建议。 |
| `apply_to_studio` | 正式落库 | `summary`, `changed_files[]`, `create_snapshot?: true` | 将沙箱内验证通过的改动按 4.2 节 6 步协议原子写回正式工程并实时刷新前端。 |
| `request_approval` | 门禁暂停 | `title`, `summary`, `estimated_cost`, `plan_excerpt?` | 涉及大额积分消耗（如批量生成 > 10 条）或覆盖非锁定关键轨道前暂停，在前端弹出确认执行卡。 |

> **向后兼容**：现有 MCP 外部插座（`apps/api/app/harness/mcp_server.py`）保留高风险审批拦截，并可按配置暴露上述原子工具给外部 OpenCode / DeepSeek Harness 调用。

### 5.3 `inspect_audio` 音频自动质检与自愈闭环规则

为确保 AI 真正能“自己修错”且不陷入死循环，规定以下硬性判定阈值与重试上限：

| 检测项 | 检测工具 | 不合格判定阈值（触发自愈） | AI 自动修复策略 |
| :--- | :--- | :--- | :--- |
| **死静音 / 截断** | `ffprobe` + `ffmpeg silencedetect` | 全片 RMS < `-55 dBFS`，或开头/结尾死静音 > `0.8s` | 全片静音直接重抽；头尾静音过长自动用 FFmpeg `silenceremove` + 10ms Zero-crossing 淡入淡出裁切。 |
| **响度与爆音** | `pyloudnorm` + `ebur128` | 偏离目标响度（默认 `-23 LUFS`）超过 `±2.0 LU`，或 True Peak > `-1.5 dBTP` | 沙箱内自动用 FFmpeg `loudnorm` 双遍标准化修复，无需重花 TTS 积分。 |
| **配音错字 / 漏字** | SiliconFlow ASR（`asr_qa`） | 当传入 `expected_text` 时，去除标点后字错误率（CER）> `8%` 或漏读关键专有名词 | 调整多音字标注、断句停顿或语速参数后自动重抽该句。 |
| **时长偏差** | `ffprobe` | 当指定 `target_duration_sec`（如视频配音/广告口播）时偏差 > `15%` | 轻微偏差用 `atempo` 变速微调；大幅偏差调整台词或语速重抽。 |

**防死循环熔断**：
- 同一句台词 / 同一条素材的自动重抽（消耗外部付费 API）上限严格封顶 **3 次**；
- FFmpeg 纯本地修复上限 **2 次**；
- 达到上限仍未全绿时，自动在 `plan.md` 中标记为 `需人工听检` 并附具体原因（如“ASR 疑似将专有名词识别偏差，请人耳试听确认”），绝不无限烧积分。

---

## 6. 模块五：数据库迁移与接口变更

### 6.1 新增 Alembic 迁移：`0007_v5_sandbox_and_workspace_sync.py`

基于当前 Head `0006_asset_content_tags.py` 新增迁移：
1. **`episodes` 表新增字段**：
   - `workspace_revision: int`（默认 `1`，乐观锁递增版本号，人工编辑与 AI 回写均递增）
   - `active_plan_md: text`（持久化当前剧集的 `plan.md` 制作清单）
2. **新增 `sandbox_instances` 表（`SandboxInstanceRow`）**：
   - `sandbox_id`, `user_id`（唯一索引）, `container_id`, `status` (`starting` / `running` / `idle` / `stopped`), `active_episode_id`, `cpu_limit`, `memory_limit_mb`, `disk_used_mb`, `last_active_at`, `created_at`
3. **新增 `audio_qa_reports` 表（`AudioQAReportRow`）**：
   - `report_id`, `episode_id`, `asset_id`, `node_id`, `passed: bool`, `lufs`, `true_peak_dbtp`, `duration_sec`, `asr_text`, `cer_ratio`, `issues_json`, `auto_fix_attempts`, `created_at`

### 6.2 新增与升级接口（全部受全站默认鉴权与项目级 RBAC 保护）

| 接口 | 方法 | 说明 |
| :--- | :--- | :--- |
| `/api/v1/sandbox/status` | `GET` | 查看当前用户的沙箱状态、全局并发占用（如 `3 / 12`）与工作区磁盘用量 |
| `/api/v1/sandbox/reset` | `POST` | 重置当前用户的沙箱容器（清空临时缓存，保留数据库正式工程） |
| `/api/v1/episodes/{episode_id}/plan` | `GET / PUT` | 读取或人工直接编辑当前剧集的 `plan.md` 制作清单 |
| `/api/v1/agent/sessions/{session_id}/runs/{run_id}/logs` | `GET (SSE)` | 实时订阅后台长任务（如 400 条音效批处理）的终端日志与进度百分比 |
| `/api/v1/agent/sessions/{session_id}/apply-output` | `POST` | 前端一键将对话气泡中试听满意的沙箱成品音频「替换当前片段 / 新增 Take / 插入新轨」 |

---

## 7. 模块六：前端“音频版 AI IDE”三栏人机协同升级

保留并强化 v3.1/v4.0 已完成的极简暗色广电界面，只做高回报的人机协作升级：

1. **全站统一右侧 AI 制作人面板（提升至 `AppShell.tsx`）**
   - 不论用户在剧本、画布、多轨时间轴还是素材库，按 `Ctrl/Cmd + K` 或点击右下角按钮即可滑出/收起右侧面板；**纯人工创作时可完全隐藏**。
   - **自动上下文感知**：
     - 在画布：自动带上当前框选的卡片 ID；
     - 在时间轴：自动带上当前选中的音频块与播放头时间点；
     - 支持直接把本地音频/剧本文档拖进对话框。
2. **中栏增加「制作清单（`plan.md`）」标签视图**
   - 当 AI 面对模糊或批量需求（如“补齐本集 20 条拟音”或“按 12 类生成 400 条音效”）先产出 `plan.md` 时，中栏自动渲染美观的勾选表格，用户可直接修改条目或点「按此清单开始执行」。
3. **对话气泡内置“成品试听 + 一键落轨”卡与折叠日志**
   - AI 在沙箱里跑出的新音频或特效处理结果，直接在气泡里渲染迷你波形播放器，附三个清晰按钮：**「替换当前片段」**、**「存为新 Take」**、**「作为新轨插入」**。
   - 沙箱 `run_bash` 终端输出默认折叠为一行中文进度条（如 `沙箱处理中：第 4/12 组已完成 35/35`），点击展开才显示详细日志。
4. **纯人工快捷操作强化**
   - 在台词行、画布卡与时间轴轨头上统一提供「上传音频」「现场录音」「从 520 音效库添加」三个零 AI 直达图标，确保不碰右侧 AI 同样丝滑。

---

## 8. 施工阶段与自动化验收测试矩阵

建议按以下 4 个阶段依次施工，每阶段均需通过对应自动化测试后方可进入下一阶段：

| 施工阶段 | 核心交付模块 | 必过自动化验收标准（Pytest + Vitest） |
| :--- | :--- | :--- |
| **Phase A：纯人工零 AI 闭环加固** | 首页「空白剧集」入口、全链路上传/直录/520 音效直拖、右侧面板一键隐身与偏好持久化 | E2E 测试：在**禁用全部外部 AI 插件**配置下，完整跑通建剧 → 写稿 → 上传/模拟录音 → 拖音效入轨 → 单轨修剪 → 导出 `-23 LUFS` WAV 交付包。 |
| **Phase B：隔离沙箱池与双向镜像** | `docker/sandbox/Dockerfile`、`sandbox_manager.py`、`sandbox_proxy.py`、`workspace_mirror.py`、迁移 `0007` | 1) 沙箱断网测试（容器内 `curl` 外网与内网 IP 均失败）；2) 超出 `SANDBOX_MAX_CONCURRENT` 返回 `429`；3) 闲置超时自动回收；4) 锁定节点修改被服务端硬拒绝（403/409）；5) 乐观锁并发冲突被准确拦截不覆盖人工修改。 |
| **Phase C：6 大原子工具与 ASR 自愈循环** | `atomic_tools.py`、`inspect_audio`、原生 Tool Calling `loop.py`、后台长任务 SSE 日志流 | 1) 模拟静音/爆音/低响度音频，`inspect_audio` 触发 FFmpeg 自动修复并复检通过；2) 模拟 ASR 错字率 > 8%，触发重抽且在第 3 次失败后熔断停止不死循环；3) 批量付费任务正确弹出审批卡，未确认不扣费；4) 全站路由 `strict` 模式 401 回归测试全绿。 |
| **Phase D：前端三栏 AI IDE 协同界面** | `AppShell.tsx` 全局抽屉、`PlanMarkdownView.tsx`、沙箱成品试听落轨卡、折叠终端进度条 | 前端 Vitest + 实机演练：1) 画布框选与时间轴选中片段自动注入上下文；2) 沙箱新生成音频在气泡内试听并一键追加为 Take 2（Take 1 原声完好保留）；3) 一键撤销可完整回退至快照状态。 |
