# VoxStudio（专业声音创作平台 · 纯平台本体 · 插件化版）

VoxStudio 是一套面向**有声小说、精品广播剧、普通广播节目（1–6 主播）、影视/新媒体视频配音**的广电级声音创作与协同平台。平台本体严格与 AI 算力解耦，所有外部生成与质检能力均通过标准化 **Capability Provider SPI（插件注册中心）** 热插拔接入。

## 核心设计铁律

1. **算力与平台彻底解耦（零 GPU 依赖）**：本仓库不包含任何模型训练、权重加载、vLLM 或深度学习推理代码；所有 AI 能力均视为外部 HTTP/Webhook 服务插件。
2. **契约优先（Contract-First）**：所有数据模型、画布状态、时间轴工程、插件输入输出均在 `packages/contracts/` 中维护（Pydantic v2 + TypeScript Strict），并通过自动化同步测试校验。
3. **双流媒资隔离**：所有音频入库 RustFS 时自动生成三件套：
   - `master.wav`（48kHz/24-bit PCM WAV，仅供后端无损混音与 DAW 导出）
   - `preview.opus`（轻量预览流，供浏览器 `/api/v1/media/{id}/stream/preview` 与 Web Audio 实时试听）
   - `peaks.json`（极简波形包络，供 Canvas 秒画波形）
4. **广电声学品质底线**：统一 48kHz/24-bit 输出；切片拼接默认施加 5~15ms Zero-crossing 余弦微淡入淡出消除爆音；内置 Room Tone 环境底噪轨与 Lookahead BGM 自动闪避；支持 `-23/-24 LUFS (≤ -1.5 dBTP)` / `-18 LUFS` / `-14 LUFS` 响度标准化。
5. **真实插件优先，零 Mock 污染生产库**：`ENABLE_BUILTIN_MOCKS` 默认关闭（`false`），避免测试正弦波/假数据混入正式资产库；开发/CI 单测仍可显式开启内置 Mock 插件。
6. **严禁越级开发**：严格按 Phase 0 → Phase 4 逐阶段交付验收（**现已全部完成**）。

## 目录结构

```text
voxstudio/
├── MASTER_SPEC.md                     # 项目设计宪法与分阶段规范
├── README.md                          # 本文档
├── docker-compose.yml                 # pgvector(PG16) + RustFS + Valkey9 + API(挂载 docker.sock) + MediaWorker + Web
├── docker/sandbox/                    # v6.0 独立音频沙盒镜像 (Dockerfile / vox_cli.py，--network none + 只读根 + UID 10001)
├── voxstudio_v5_sandbox_agent_spec.md # Agent-Native 沙盒与三栏 IDE 架构规范
├── .dockerignore                      # Docker 构建上下文瘦身忽略配置
├── .env.example                       # 环境变量模板（默认 strict 鉴权与局域网 CORS 示例）
├── packages/
│   ├── contracts/                     # 核心契约层（Pydantic v2 + TypeScript Strict）
│   └── plugin-sdk/                    # 6 大能力 SPI 基类、HTTP 适配器、原生 Tool Calling（MiniMax）与 Webhook 验签
├── apps/
│   ├── api/                           # FastAPI 核心服务、SQLModel、Alembic(0007)、RustFS、插件管线、DAW 导出器
│   │   └── app/
│   │       ├── agents/                # 内建 Agent 编排（AI 声音导演 canvas_director_agent / 剪辑节奏 / 广播质检 / 语义配乐）
│   │       ├── harness/               # Agent Harness（loop.py 原生 Tool Calling / atomic_tools.py 6+1 原子工具 / sandbox_manager.py 沙盒池 / workspace_mirror.py 双向镜像 / mcp_server.py）
│   │       ├── routers/               # REST & SSE 路由（含 agent_chat.py、sandbox_proxy.py UDS 代理、prompts.py 三层提示词中心）
│   │       └── services/              # RustFS 存储、edit_locks.py、prompt_registry.py、canvas_compiler.py、delivery_package.py、DAW 导出
│   └── web/                           # Next.js 15 (App Router, PWA) 前端工作台
│       └── src/
│           ├── app/invite/[token]/    # 内网免邮件一次性邀请链接入驻页 (/invite/[token])
│           ├── app/login/             # 独立账号密码登录 / 首次管理员初始化页 (/login)
│           ├── components/layout/     # AppShell（4 项精简导航 + 全局唯一可折叠 AI 制作人面板 ⌘K）与 3 步 EpisodeWorkflowBar（含制作清单与 AI 开关）
│           ├── components/home/       # StudioHomeWorkspace 声音创作台（三合一居中开工框 + 手动起步入口 / 16:9 海报卡片）(/)
│           ├── components/agent/      # AI 制作人三栏 IDE 抽屉（AgentDrawer / PlanMarkdownView / ApprovalCard / PlanCard / toolLabels.ts）
│           ├── components/projects/   # 专辑级项目管理、ProjectCoverArt（含 16:9 氛围海报封面）、+ 成员弹窗与栏目模板克隆 (/projects)
│           ├── components/script/     # QuickProduceHero 一键初版、voiceCards 听感音色卡与剧本台 (/script)
│           ├── components/canvas/     # @xyflow/react L1/L2 两级无限画布（L1 分镜卡 / 声波条 / 锁卡 / 贝塞尔连线 / 单行工具栏 / useCanvasAgentBridge.ts）(/canvas)
│           ├── components/timeline/   # 三色语义 Web DAW 多轨时间轴（人声青 / 音效琥珀 / 配乐翠绿）、自动展开双栏 ClipDetailEditor 精剪器 (/timeline)
│           ├── components/prompts/    # 三层四作用域可编辑提示词 & Skill 中心 (/prompts)
│           ├── components/team/       # 私有云成员、邀请链接、用户组与配额、审计日志管理台 (/team)
│           ├── components/preferences/# 个人快捷键预设与云端偏好漫游 (/preferences)
│           ├── components/audio/      # 浏览器 48kHz WAV 麦克风直录组件 MicRecordButton
│           ├── components/fx-rack/    # 底部横向单块效果器链（IR + 动态 VST + 5-8s Loop 试听）
│           ├── components/audio-ui/   # 硬件级 SVG 旋钮 (RotaryKnob)、推子 (AudioFader) 与双声道真峰值/LUFS 表
│           ├── components/review/     # 广电三审三校 / Agent / 插件计量看板 (/review)
│           ├── components/assets/     # 声音确权、可见性隔离与曲库音效资产库 (/assets)
│           ├── components/plugins/    # 插件注册中心配置台 (/plugins)
│           └── lib/                   # api-modules/（6 域模块化 API 客户端）、api.ts、useAutoSave、useEpisodeLock、keybindings 与 audio-engine/
├── workers/
│   └── media/                         # 纯 CPU 音频工程引擎（FFmpeg + Pedalboard + pyloudnorm + soundfile + Celery）
├── adapters/                          # 可选外部真实插件 HTTP 参考适配器（零 GPU 依赖）
│   ├── seed-audio-adapter/            # 火山 Seed Audio 1.5 HTTP Adapter
│   ├── indextts-adapter/              # 独立 IndexTTS HTTP Adapter
│   ├── vst-agent/                     # 独立录音室远程 VST3 宿主微代理
│   ├── audio-process-adapter/         # 纯 CPU 音频降噪/响度/分离微代理（:9106）
│   └── jimeng-cli-adapter/            # 即梦 dreamina-canvas CLI 桥接适配器（Seed Audio 1.5 / SeedMusic 1.0）
└── tests/                             # 契约同步、Mock 插件、Phase 0–4 API 与黄金端到端测试
```

## 快速启动与局域网访问（Docker Compose）

1. 复制环境变量模板并替换为强随机 `PLUGIN_SECRET_KEY`（`AUTH_MODE=strict` 下默认值会拒绝启动）：
   ```bash
   cp .env.example .env
   ```
   - 默认强制开启用户名/密码登录（已取消单机免密进入），初始管理员账号：`admin`，初始密码：`zyjs`（可通过 `DEFAULT_ADMIN_PASSWORD` 覆盖，**正式上线后请立即修改管理员密码**）。
   - 若需通过局域网 IP 访问（例如 `http://10.31.51.232:3100`），请在 `.env` 中将对应来源加入 `CORS_ORIGINS`，并在纯 HTTP 内网环境下保持 `COOKIE_SECURE=false`（挂载 HTTPS 反向代理后再设为 `true`）。
2. 构建独立音频沙盒镜像并准备宿主机沙盒目录（供 `voxstudio-api` 跨容器拉起 `--network none` 隔离沙盒）：
   ```bash
   docker build -t voxstudio/audio-sandbox:v5 docker/sandbox
   sudo mkdir -p /var/lib/voxstudio/sandboxes && sudo chown -R 10001:10001 /var/lib/voxstudio/sandboxes && sudo chmod 777 /var/lib/voxstudio/sandboxes
   ```
3. 启动全套服务：
   ```bash
   docker compose up -d --build
   ```
4. 访问入口：

| 服务 | 容器名 | 地址 | 说明 |
| :--- | :--- | :--- | :--- |
| Web 前端工作台 (PWA) | `voxstudio-web` | `http://localhost:3100`（局域网：`http://10.31.51.232:3100`，默认模板端口 `3000`） | `/login`（强制登录）、`/`、`/projects`、`/script`、`/canvas`、`/timeline`、`/prompts`、`/review`、`/assets`、`/plugins`、`/team`、`/preferences`、`/invite/[token]` |
| FastAPI 核心服务 | `voxstudio-api` | `http://localhost:8000`（局域网：`http://10.31.51.232:8000`） | 健康检查 `/health`，Swagger 文档 `/docs`，挂载 `/var/run/docker.sock` 与沙盒目录 |
| PostgreSQL 16 + pgvector | `voxstudio-postgres` | `localhost:5432` | `JSONB` 工程存储 + `vector` 扩展 + Alembic `0007_v5_sandbox_workspace` |
| RustFS S3 API | `voxstudio-rustfs` | `http://localhost:9000` | Path-Style S3 对象存储（默认桶 `voxstudio-media`） |
| RustFS Console | `voxstudio-rustfs` | `http://localhost:9001/rustfs/console/` | 存储管理控制台（开发默认 `rustfsadmin` / `rustfsadmin`） |
| Valkey 9 | `voxstudio-valkey` | `localhost:6379` | Celery 队列与分布式插件并发限流 |
| Celery Media Worker | `voxstudio-media-worker` | 消费 `valkey:6379/0` | 异步双流媒资入库与多轨混音渲染 |

> **安全提醒**：`rustfsadmin`、初始密码 `zyjs` 与 `PLUGIN_SECRET_KEY` 仅用于初始部署，生产使用前请务必修改管理员密码并轮换密钥；若将 RustFS 的 Named Volume 改为宿主机 bind mount，请确保目录归属 UID:GID `10001:10001`。

## 核心 REST API 总览（Phase 0–4）

- **认证鉴权与审计 (`/api/v1/auth/*`)**：轻量级 JWT + RBAC（`admin` / `producer` / `writer` / `reviewer_1..3`）、插件凭据 Fernet (`enc:v1:`) 加密落库、SSRF 内网主机/私网 IP 防护与 `audit_logs` 审计日志；`REQUIRE_AUTH=true` 时对全部业务路由强制鉴权。
- **异步任务队列与进度推送 (`/api/v1/jobs/*`)**：混音渲染、DAW 工程导出、批量 TTS 合成与全剧广播质检均支持 `async_mode: true` 返回 `202 Accepted` + `job_id`，由 Celery `voxstudio-media-worker` 真实消费，支持 SSE 进度流（`/api/v1/jobs/{id}/events`）与轮询兜底；音频入库任务通过 RustFS 临时键 `raw_s3_key` 传递，避免大 WAV 撑爆 Valkey。
- **项目管理与快照 (`/api/v1/projects`)**：四模式（`audiobook` / `radio_drama` / `radio_program` 1–6 主播 / `video_dubbing`）项目 CRUD、封面上传/代理（`POST/GET /{id}/cover` + 6 套预设渐变封面）、列表聚合指标（集数/总时长/角色数/审片阶段）、节目包装与默认 Skill 配置、剧集管理、栏目模板与克隆（`POST /{id}/episodes/{ep_id}/set-template`、`POST /{id}/episodes/clone` 继承角色圣经/Skill/音频环节与包装轨）、无损版本快照保存/恢复、全局角色圣经。
- **文音联动剧本台 (`/api/v1/episodes/{id}/script`)**：`ScriptIR` 读写、`LLMPlugin` 画本拆解（透传 `skill_ids` 挂载创作 Skill）、HITL 自由场次编排（新建/重命名/拖拽排序/拆分/合并，整场直出下保持可编辑并亮起脏标记，支持同集 `seed_audio_omni` + `per_line` 混排）、`prompt_directive` 与纯净 `text` 彻底分离、广播节目非台词音频环节（`scene_kind: "audio_slot"`，支持 `song`/`bed_music`/`jingle`/`field_recording`/`hotline_clip`，批量合成自动跳过）、单句/批量合成（支持异步任务）与 ASR 反向比对。
- **三层提示词 & Skill 中心 (`/api/v1/prompts/*`)**：第一层系统级 LLM 提示词（默认预置 8 条，支持修改与恢复默认）、第二层可插拔创作 Skill 库（默认预置 5 条，支持 CRUD、`/distill-skill` AI 反向总结沉淀与 `/compose-director` 组合生成导演 Prompt）、第三层快捷变量模板（`/quick-templates` 完整数据库 CRUD 与恢复默认，自动识别 `{{var}}` 变量并支持剧本台就地套用）。
- **无限画布与 AI 声音导演 (`/api/v1/episodes/{id}/canvas/*`)**：
  - `POST /canvas/ai-generate`：基于 `LLMPlugin` + `MediaSearchPlugin` + `CharacterBible` 将 `ScriptIR` 自动编排为按 `scene_group_node` 横向分场、自左向右分层排版的 80 分初稿（自动识别空间声学 `phone`/`walkie_talkie`/`car`/`behind_wall`/`memory_echo`/`hall`、提取动作 SFX 并锚定到对白、为每场配齐 Room Tone 与 BGM、识别抢话叠词与左右声像方位、挂导演便签；重跑时严格保护 `locked: true` 节点）。
  - `POST /canvas/materialize`：基于异步任务并发（`Semaphore(4)`）批量物化空白对白并绑定/生成缺失配乐音效，实时通过 SSE 回传逐节点状态灯（灰/蓝脉冲/绿/红）。
  - `POST /canvas/diff` 与 `POST /canvas/compile`（`mode: "incremental"`）：基于 `source_node_id` 无损增量 Diff 同步，保留时间轴已有手动裁剪、偏移、音量/声像包络、语速与手动素材；支持单节点 `POST /canvas/nodes/{node_id}/sync-to-timeline` 热更新。
  - 兼容保留 `seed-from-script`、`/canvas/synthesize-node` 与全量覆盖编译。
- **双层特效机架 (`/api/v1/fx/*`)**：团队预设 CRUD（含 `raw_state_b64`）、5~8s Loop Audition 极速试听（Opus 输出）。
- **广电三审三校与计量 (`/api/v1/review/*`)**：时间轴打点批注 CRUD（自动关联台词/片段）、基于角色的阶段流转门禁（存在未解决批注时返回 `409`，越权返回 `403`）、基于 `extra_config.pricing` 单价模型的真实成本计量看板（`/api/v1/review/metering`）。
- **内建 Agent 编排 (`/api/v1/agents/*`)**：剪辑节奏指导与自动收紧长停顿（`/editing-advice`）、全剧广播质检报告（`/qa-report`：优先检测最新成片母带响度 `latest_master`，支持 `check_raw_mix=true` 跳过响度拉平检测真实原始混音）、场景配乐/音效语义推荐（`/recommend-music`：解析 `LLMPlugin` 扩展关键词并融合 `pgvector` 本地语义检索）。
- **插件注册中心 (`/api/v1/plugins/*`)**：6 大能力热插拔 CRUD（受 `admin`/`producer` 权限保护）、Valkey 限流调度、SSRF 安全外链回拉、后处理钩子、异步轮询与 HMAC Webhook；**内置预配置 MiniMax M Plan 插件（`minimax-llm` + `minimax-tts`）**，支持在 `/plugins` 顶部单输入框填入 API Key（`POST /api/v1/plugins/presets/minimax/api-key`）一键 Fernet 加密保存并同时启用（默认 `api.minimax.cn`，`MiniMax-M2.5` OpenAI 兼容协议 + `speech-2.8-hd` T2A V2 协议，自动剥离 `<think>` 标签、转换多音字 `pronunciation_dict.tone`、解码 Hex 无损 WAV 入库）。
- **双流媒资库 (`/api/v1/media/*`)**：双流入库（JSON/上传）、声音确权、PostgreSQL `pgvector` HNSW 双语语义向量检索（`vox-bilingual-hash-128`，SQLite 自动降级兼容）、Opus 预览流代理、波形 `peaks.json`、视频参考轨上传与**真 HTTP 206 Partial Content 分片流式播放**。
- **AI 副导演与标准 MCP 端点 (`/api/v1/agent/*`)**：
  - `POST /api/v1/agent/quick-start`：支持一句灵感或粘贴整篇现成稿件自动建项、拆场、铺画布并创建配对 Agent 会话，首条欢迎消息直接汇报场次数并附带可点击的下一步引导按钮。
  - `/sessions` 与 SSE `/sessions/{id}/messages`：基于 PostgreSQL 树状消息与快照的 **20 步多轮 ReAct 循环（“先查再改”）**，只读工具返回的真实 `media_asset_id`/`scene_group_id`/`node_id` 自动回灌下一轮推理；问候/新手引导走零工具快路径并结合缺音进度主动带路；支持 `/steer` 插话/中止、`/fork` 树状分叉、`/undo` 一键快照回滚与对话指令直接锁定/解锁场次（`set_lock`）。
  - `/approvals/{id}/decide`：付费批量生成、时间轴覆盖同步、三审阶段推进与交付包打包统一暂停生成网页审批卡（支持「确认执行 / 试听预览 / 取消」）。
  - `POST /api/v1/agent/mcp`：标准 JSON-RPC 2.0 端点暴露 10 大导演工具；高风险/付费工具（`run_audio_synthesis`、`sync_canvas_to_timeline`、`trigger_review_or_export`）内置审批门禁，未传 `confirm: true` 时强制拦截执行并创建待审批 `AgentApprovalRow` 推送至画布右侧「AI 副导演」审批卡。
- **混音渲染、交付与 DAW 导出 (`/api/v1/render/*`)**：基于 `numpy.memmap` + 30s 分块混合 + LRU 资产缓存的低内存无损广播级成片渲染（支持 `skip_loudness_norm` 与 `isolate_dsp`）、广电与新媒体一键合规交付包 ZIP（`POST /episodes/{id}/delivery-package`、`GET .../delivery-package/{delivery_id}`：内含 `-23 LUFS` 48kHz/24-bit 母带 WAV、`-16 LUFS` 192k AAC M4A 播客版含封面与 `FFMETADATA1` 章节标记、`.srt`/`.lrc` 字幕、纯 Python `%PDF-1.4` 签字质检报告、UTF-8 中文 `.html` 报告与 `manifest.json`）、智能卡时长助手（`POST /episodes/{id}/clock-fit`：自动测算偏差并给出气口/垫乐/无损变速策略）、`.rpp` / `.sesx` / `.zip` 打包导出（支持 Celery 异步 `export_daw_task`）与安全下载代理。

## 外部真实插件参考适配器 (`adapters/`)

平台自带三套独立可运行的零 GPU 参考适配器，可在管理后台「插件中心」以 `http` 类型热插拔接入：
- [adapters/seed-audio-adapter/](file:///home/threejs/voxstudio/adapters/seed-audio-adapter/README.md)：火山 Seed Audio 1.5 HTTP Adapter（缺凭据默认返回 `503`，需显式开启 `DRY_RUN=true`；支持 `pinyin_overrides` 按 `char_index` 精确转换 SSML `<phoneme>` 与 `reference_audio_url` 透传）
- [adapters/indextts-adapter/](file:///home/threejs/voxstudio/adapters/indextts-adapter/README.md)：独立 IndexTTS HTTP Adapter（缺上游默认返回 `503`；二进制 `audio/*` 响应通过 `soundfile`/`wave` 读取真实时长与采样率）
- [adapters/vst-agent/](file:///home/threejs/voxstudio/adapters/vst-agent/README.md)：可选远程 VST3 宿主微代理（`_VSTPluginPool` 多插件注册、每插件 `asyncio.Lock` 并发互斥、`VST_ISOLATE_PROCESS=true` 进程隔离与 `raw_state_b64` 快照）
- [adapters/jimeng-cli-adapter/](file:///home/threejs/voxstudio/adapters/jimeng-cli-adapter/README.md)：**即梦 `dreamina-canvas` CLI 桥接适配器**（零逆向、零 GPU，复用宿主机 OAuth 登录态暴露 **Seed Audio 1.5** `omni-dubbing`/`text-reading` 与 **SeedMusic 1.0 Preview** `30–360s` 音乐生成；内置 `--credit-ceiling` 积分安全上限与退出码 `20` 幂等恢复；支持 `per_line` 逐句精配与 `seed_audio_omni` 多角色含音效场次直出双模式编排）

## 3 步极简创作主线与旗舰工作台（v3.1）

从广播剧导演与后期剪辑师的真实心智出发，v3.1 将全站工作流收束为 **3 步极简主线 + 3 大高颜值核心界面**（深海暗色板 `#0a0f18` / `#101724` / `#1e293b` + Studio Cyan `#22d3ee`）：

```text
① 写稿与配音（文字视图 ⇄ 画布视图）  →  ② 多轨精剪（三色分层 + 自动展开单轨精剪器）  →  ③ 审片与广电交付
```

- **工作室首页（`/` · 声音创作台）**：合并打架入口为唯一居中创作框——顶部 4 形态标签切换（精品广播剧 / 广播节目 / 有声小说 / 视频配音）+ 带行号（`01`–`05`…）的灵感/剧本一体化编辑区（自动识别一句话灵感或现成稿件行数）+ 风格氛围/实时预估时长/`48kHz · 24bit`/更多设置快捷栏 + 单一青色主按钮「开始创作」；下方 16:9 氛围海报最近作品卡附带制作进度条，整卡点击直达上次位置，彻底隐藏运维/Mock LLM 监控与零待办提示。
- **导演画布 × AI 副导演（`/canvas`）**：顶栏收束为 **3 步导航 + `文字视图 | 画布视图` 切换**；画布上方压缩为 **1 条 40px 极简工具栏**（无线角色音色与本场声场收进「角色与声场」浮层），移除重复「AI 自动导演」并统一为右侧「AI 副导演」；L1 分镜导演卡展示时长、对称声波条、角色色点、FX/BGM 标签、音效线索与前 2 句台词摘录，支持卡片级加锁/解锁与快速试听，采用柔和贝塞尔连线与左下角缩放 HUD；AI 副导演全面去代码化（英文工具名折叠进默认收起的「查看执行细节」），方案卡与审批卡升级为祖母绿确认卡（含「应用到画布 / 确认执行 / 试听预览」）。
- **三色语义多轨 + 自动展开双栏单轨精剪器（`/timeline`）**：严格执行三色视觉层级——**人声青（`#22d3ee` / `#38bdf8`）、音效与底噪琥珀（`#f59e0b` / `#d97706`）、背景配乐翠绿（`#10b981`）**，轨道头左侧加粗 `3.5px` 色条，播放头统一 Studio Cyan；点击任意片段自动展开双栏「单轨精剪器」（左控：Take 胶囊切换、`RotaryKnob` 增益旋钮、起止时间码、淡入/淡出滑块与曲线、语速滑块；右波：随轨道语义着色的高清波形/频谱与圆形肩点手柄淡入淡出曲线），点击空白处或按 `Esc` 自动收起。

## 完整创作闭环升级（四大模块）

```text
剧本 (ScriptIR)
   │  ▼ [AI 声音导演 Agent：自动拆场、配音色、挂空间FX、锚定SFX、选BGM/底噪]
无限画布（80 分初稿：scene_group_node 按场次分组折叠、锁定保护）
   │  ├─ 人工微调（语义端口拖线快建 / 声音配方模板 / 盲听抽卡 / Space 局部串听 / Undo/Redo）
   │  ├─ 一键批量物化素材（异步并发 TTS + 曲库绑定 + 逐节点状态灯实时反馈）
   │  ▼ [增量 Diff 同步：绝不覆盖时间轴已有精剪]
多轨剪辑台（精剪：框选/向后全选/编组、SFX 磁性连杆、自动交叉淡化、声像包络、原地换 Take、气口收紧、无损变速对口型）
   │  ▼ [48kHz/24bit 等功率声像 + 响度标准化渲染 / DAW 工程导出]
广播级成片
```

- **无限画布体验（`/canvas` v2：L1/L2 两级下钻 + 无线绑定 + 56px LOD 精简节点 + 分镜表）**：
  - **两级画布下钻（L1「全剧总览」⇄ L2「单场次精调」）**：前端无损视图投影层（`canvasProjection.ts`），默认进入 L1 仅渲染 6–10 张高密度「场次导演卡」（氛围/FX/BGM/底噪/出场角色色点/就绪度/`▶ 试听本场`），双击下钻进入 L2 仅渲染该场次正交紧凑排版（`smoothstep` 连线），底层 200+ 节点/连线规范数据 100% 无损保留。
  - **消灭蜘蛛网连线（无线绑定 vs 有线信号流）**：隐藏 `character_voice_node → take_compare_node` 斜线，顶栏提供**全局角色音色条**（点击筛选高亮全剧台词并编辑音色），台词左侧以 4px 角色专属色条标识；场次级 BGM / 底噪 / 共享空间 FX（挂载 `≥2` 句且非串联）自动提升至 L2「本场默认声场」顶栏，仅保留播序流、虚线 SFX 锚定与单句/串联 FX 连线。
  - **56px 紧凑芯片 + 语义缩放（LOD）+ 右侧硬件检查器**：节点彻底移除内嵌表单与原生滑块，按 `zoom` 自动切换鸟瞰色块（`<0.45`）/ 紧凑条（`0.45–0.85`）/ 完整徽章与快捷试听（`>0.85`）；点击节点打开右侧 `NodeInspectorPanel`（集成 `RotaryKnob` 声像/干湿比与 `AudioFader` 电平、Blind Take 抽卡切换、关联节点跳转、锁定/删除）。
  - **画布 / 分镜表双视图无缝切换**：顶栏一键切换 `StoryboardTableView`，按场次分组表格化通览、搜索/筛选角色与状态、内联改情绪/试听/抽卡，并支持一键定位跳回 L2 画布节点；保留语义端口拖线快建、声音配方库、本地 `Space` 实时串听、`Ctrl+Z`/`Ctrl+Shift+Z` Undo/Redo 与增量 Diff 无损同步。
- **多轨剪辑台精剪（`/timeline`）**：
  - **批量操作与磁性锚定**：框选多选、`Shift+点击` 多选、向后全选（`A` 键）、自由编组/解组（`Ctrl+G` / `Ctrl+Shift+G`）；画布编译生成的锚定 SFX 与对白显示青色连杆，拖动对白自动跟随（按住 `Alt` 独立微调偏移）。
  - **自动交叉淡化（Auto Crossfade）**：同轨片段拉到重叠时，前端预览与后端 `renderer.py` 自动生成 X 形等功率（`sin`/`cos`）交叉淡化曲线。
  - **立体声声像与自动化**：轨头 L/C/R Pan 旋钮（双击归中），片段支持切换「音量 dB / 声像 L/R」包络视图；前端 `StereoPannerNode` 与后端 W3C 等功率声像算法 1:1 对齐。
  - **文音直显与原地换 Take**：片段内叠加显示台词原文，支持搜台词定位播放头；点击右上角 `Take x/y` 角标可原地试听、切换版本或「展开到叠声轨」做半句拼接；右键菜单支持「回到画布定位重新抽卡」。
  - **配音效率工具**：`Strip Silence` 一键高亮并收紧过长气口（锚定 SFX 同步跟随）；`R` 键无损变速对口型（`0.85x–1.25x`，后端 FFmpeg `atempo` 保音高伸缩）；`I/O` 区间循环播放；BGM 自动闪避虚线包络实时预览；轨道自由增删、排序与高度折叠。

## 专业时间轴与无限画布体验升级

- **实时响应双层波形（`/timeline`）**：拖拽黄色音量线、淡入/淡出圆点、音量包络关键帧、或调节轨道增益滑块时，Canvas 按真实 `[source_offset_ms, source_offset_ms + duration_ms]` 切片并实时重算波形振幅与余弦渐变曲线（淡底显示原始波形、超过 `0 dBFS` 削波尖峰以琥珀/红高亮提示）。
- **零爆音 Web Audio 实时引擎（含窗口滚动调度 / LRU / 倍速 / 实时闪避）**：异步等待 `AudioContext.resume()`；常驻软限幅保护与电平分析总线（`DynamicsCompressorNode + AnalyserNode`）驱动传输栏实时 VU 表；采用 `35s` 滚动预加载窗口与并发限流（`6` 并发 + `inflight` 去重 + 直持 `AudioBuffer` 引用），彻底解决百级以上片段长剧因一次性全量拉取触发 `LRUBufferCache` 淘汰导致对白随机丢失的问题（缓存上限同步扩充至 `256` 条 / `256MB`）；支持 `0.75x–2.0x` 倍速审听与参考视频同步；支持 BGM Lookahead 自动闪避的浏览器端实时预览；切片起播与停播全程施加 `15ms` Raised-Cosine 微淡入/淡出斜坡，彻底消除起止爆音。
- **工程可维护性与 CI 质量防线**：已拆分超大模块（`services/canvas_compiler.py`、`timelineGeometry.ts` / `timelineRenderer.ts` / `TrackHeaderList.tsx` / `CanvasNodes.tsx`）；新增前端 Vitest 单元测试与 `.github/workflows/ci.yml` 合并门禁。
- **剪映 / Final Cut 级操控**：左侧固定交互轨头（`M / S / DUCK / 推子 / Pan 旋钮`）、片段头尾边缘拖拽裁剪、跨轨拖拽、磁性吸附辅助线、动态鼠标光标、实时拖拽 HUD（`dB / ms / 时间码`）、`Ctrl/Cmd + 滚轮` 指针锚点缩放、`Shift + 滚轮` 横向平移、双击音量线插入包络关键帧（`Alt+点击` 删除），拖拽结束自动写入单次 Undo/Redo 快照。

## 专业广电级 Web DAW 视觉重构（对标 BandLab / Soundtrap / Descript / Audition）

- **全站统一可折叠石墨暗黑工作台**：全部 8 个页面（`/`、`/script`、`/canvas`、`/timeline`、`/prompts`、`/review`、`/assets`、`/plugins`）统一采用中性石墨暗黑系（`#0e0f12` 背景 / `#111317` 侧栏 / `#14161b` 卡片面板 / `#1a1d24` 交互表层 / `#252934` 细边框），并彻底移除旧版蓝灰后台顶栏；左侧导航栏支持一键 **收起/展开（`52px` 图标栏 ↔ `220px` 完整侧栏）**，`localStorage` 持久化记忆展开状态，底部集成服务健康状态灯、JWT/RBAC 登录按钮及右下角悬浮全局 Opus 试听胶囊。`/timeline` 顶部压缩为 `48px` 单行播控主栏 + `36px` 精简子工具栏，底部收敛为 `26px` 动态微提示状态栏。
- **零原生 `<input type="range">` 硬件级音频微控件 (`components/audio-ui/`)**：
  - `RotaryKnob`：SVG 圆形精密旋钮（`270°` 弧轨、双极中心刻度、垂直拖曳、`Shift` 微调、滚轮与双击归零），用于轨头声像与单块效果器旋钮。
  - `AudioFader`：自定义水平/竖向凹槽推子（带 dB 刻度与指针捕获），双击归 `0.0 dB`。
  - `LevelMeter`：含 `MiniTrackMeter`（分轨迷你条）、`ChannelMeter`（调音台通道条）、`CompactStereoMeter`（顶栏立体声迷你表）与 `BroadcastStereoMeter`（广电双声道真峰值表 + `ST LUFS` / `INT LUFS` / `-1.5 dBTP` 超限红色告警）。
- **片段视觉精修与全局概览条**：时间标尺上方新增 `24px` `TimelineOverviewBar` 全集波形缩略导航条（拖拽视窗平移、拉左右边缘缩放）；片段去除内部机器 ID，采用顶栏角色/台词色带 + 右侧紧凑胶囊徽章（`Take` / `FX`）+ 居中对称渐层填充波形。
- **按需展开的三大专业抽屉**：
  - **右侧多功能侧栏 (`RightStudioDrawer`)**：Tab 切换「素材库」（支持拖拽素材卡片直入任意轨道时间点）、「检查器」（精准数值、Take 切换、闪避参数）、「剧本/批注」（点击联动定位播放头）。
  - **底部横向单块效果链 (`FxDrawerChain`)**：`IN` → 效果器单块卡片（Bypass 指示灯 + `RotaryKnob`）→ `+ 串联挂载` → `保存预设`，内置一键 IR 场景与 `5–8s Loop` 试听。
  - **底部竖向调音台 (`MixerDrawer`)**：全部音轨呈经典竖向 Channel Strip 排列，右侧常驻 `MASTER` 立体声总线通道条。
- **真实立体声 L/R 与分轨实时电平**：`WebAudioEngine` 内置 `ChannelSplitterNode(2)` 驱动独立 L/R 峰值、3s 滑动窗口 `ST LUFS`、积分 `INT LUFS` 与分轨分析器总线。
- **无限画布完整编译入轨（`/canvas`）**：深色原生 React Flow 控件与小地图；节点删除、内联台词/情绪编辑、自动整理布局、实时待入轨计数；内置一键生成 48kHz 示例 BGM/SFX/Room Tone 入库 RustFS；编译时完整导入全部对白节点（可选自动合成空白节点）、多级串联 FX 链（对白与配乐均支持）、连线锚定 SFX 起点、以及导演便签同步至时间轴标尺黄标（幂等不重复）。

## 时间轴单键快捷键（`/timeline`）

`Space` 播放/暂停 · `E` 开关底部单轨精细编辑器 (`ClipDetailEditor`) · `V` 选择/框选 · `B` 刀片切分（`≥8ms` 微淡入淡出） · `A` 向后全选 · `R` 无损变速对口型 · `I`/`O` 设定循环出入点 · `Delete/Backspace` 波纹删除 · `J/K/L` 穿梭 · `M` 磁吸开关 · `Ctrl+G`/`Ctrl+Shift+G` 编组/解组 · `Alt+拖` 独立微调锚定 SFX · `Ctrl/Cmd + 滚轮` 缩放 · `Shift + 滚轮` 平移 · `Ctrl+Z` / `Ctrl+Shift+Z` 撤销/重做。

## 本地开发与验收命令

```bash
uv sync --all-packages && npm install
npm run dev:web
npm run build:web
.venv/bin/python packages/contracts/scripts/export_schemas.py
.venv/bin/pytest -v
npm run typecheck:ts && npm run test:contracts
cd apps/web && ../../node_modules/.bin/vitest run
cd apps/api && ../../.venv/bin/alembic upgrade head
```

## 分阶段进度

- [x] **Phase 0**：Monorepo、`docker-compose.yml`、`packages/contracts/`、`packages/plugin-sdk/`（6 大 Mock 插件）、FastAPI 骨架、SQLModel + Alembic、RustFS 客户端、Valkey 限流与真实容器底座联调。
- [x] **Phase 1**：双流媒资入库管线（`master.wav` + `preview.opus` + `peaks.json`）、Pedalboard/FFmpeg/pyloudnorm 无损多轨混音渲染器、`.rpp`/`.sesx` DAW 导出器、可配置插件管线。
- [x] **Phase 2**：Next.js 15 PWA 前端工作台、三模式项目管理与无损版本快照、插件注册中心配置台、声音确权与曲库/音效双流资产库、文音联动剧本台。
- [x] **Phase 3**：`@xyflow/react` 无限画布（6 类节点 / 盲听抽卡 / 连线 0ms 试听 / 一键编译入轨）、HTML5 Canvas + Web Audio API 剪映式磁吸多轨时间轴、双层特效机架（一键 IR 场景 + 动态 VST + 5~8s Loop Audition）。
- [x] **Phase 4**：广电三审三校时间轴打点审核闭环（含门禁校验）、外部插件调用计量看板、剪辑指导/广播质检/配乐推荐 Agent、三大独立外部插件参考适配器（`seed-audio-adapter` / `indextts-adapter` / `vst-agent`）与 `.dockerignore` 构建优化。
- [x] **P0/P1/P2 生产级加固**：Celery 真实异步管线 + SSE `/api/v1/jobs/*`、`numpy.memmap` 分块混音与 LRU 缓存、HTTP 206 Range 视频分片流、JWT/RBAC + Fernet 凭据加密 + SSRF 防护 + 审计日志、`pgvector` HNSW 双语语义检索、真实成本计量、`music_agent`/`qa_agent` 闭环修复、适配器并发/生产报错加固、前端 Web Audio LRU/倍速/实时闪避、超大文件模块化拆分、Vitest 单测与 GitHub Actions CI。
- [x] **完整创作闭环升级（四大模块）**：契约扩展（`scene_group_node`、`parent_id`、`locked`、`generated_by`、`pan`、`pan_envelope`、`playback_rate`、`anchor_clip_id`、`source_node_id`、`group_id`、`collapsed`）、AI 声音导演 Agent（`/canvas/ai-generate`）、一键并发物化素材流水线（`/canvas/materialize`）、双向无损增量 Diff 同步与单节点热更新、无限画布分场折叠/语义端口/拖线菜单/局部串听/配方库/Undo/Redo、多轨剪辑台多选编组/磁性连杆/等功率交叉淡化/声像包络/原地换 Take/气口收紧/保音高变速/I-O 循环与右键双向定位。
- [x] **专业广电级 Web DAW 视觉重构与全站外壳统一**：全部 7 个页面统一为中性石墨暗黑系与可持久化展开/收起的侧边栏（`52px` ↔ `220px`）、零原生滑块硬件级 SVG 控件（`RotaryKnob` / `AudioFader` / `LevelMeter`）、`TimelineOverviewBar` 全集缩略导航、去机器 ID 片段视觉与渐层对称波形、横向单块 `FxDrawerChain`、竖向 `MixerDrawer`、可拖拽入轨 `RightStudioDrawer`、可折叠参考视频与 `BroadcastStereoMeter`（`ST`/`INT LUFS` + `-1.5 dBTP` 告警）及 `WebAudioEngine` 真 L/R 与分轨电平分析。
- [x] **MiniMax M Plan（LLM + TTS）原生插件预配置与 15 分钟全流程实测加固**：在 `packages/plugin-sdk/vox_plugin_sdk/minimax.py` 实现 `MiniMaxLLMPlugin`（OpenAI 兼容 `/v1/chat/completions`、默认 `reasoning_effort="low"`、`<think>` 剥离、JSON 提取、`temperature` 钳位）与 `MiniMaxTTSPlugin`（`/v1/t2a_v2`、`pronunciation_dict` 多音字转换、情绪映射、Hex WAV 解码、`1002/1039/429` 指数退避重试）；启动自动预置 `minimax-llm` / `minimax-tts` 并在 `/plugins` 提供单输入框一键填写 API Key。经 15 分钟悬疑广播剧《听不见的十点钟》端到端实测，集中修复了 Next.js 代理 `proxyTimeout: 180_000`、专业广播剧拆解 Prompt/Schema、角色 `default_params.voice_id` 实时绑定与优先高权重 TTS、异步批量合成进度条、`canvas_compiler` 分场绝对坐标排序与按场次铺设 BGM/Room Tone（零 `0:00` 堆叠）、`editing_agent` 结构化建议解析、`qa_agent` 自动导演便签防误扣分，以及 `TimelineCanvas` 虚拟视口渲染（突破 Chromium `~32,767px` 画布宽度上限，支撑 10+ 分钟乃至小时级长剧）。
- [x] **无限画布 v2 架构级减压升级**：基于前端无损视图投影（`canvasProjection.ts`），零后端契约改动实现 L1「全剧场次总览」⇄ L2「单场次精调画布」两级下钻、全局角色音色条无线绑定与 4px 角色色条、场次级 BGM/底噪/共享 FX 顶栏继承、56px 紧凑芯片与三档语义缩放（LOD）、右侧硬件级 `NodeInspectorPanel`（零原生滑块）以及一键切换的 `StoryboardTableView` 分镜表视图。
- [x] **即梦 `dreamina-canvas` CLI（Seed Audio 1.5 + SeedMusic 1.0 Preview）双模式接入**：新增宿主机桥接适配器 `adapters/jimeng-cli-adapter/`、内置预设 `jimeng-seed-audio` / `jimeng-seed-music`、`/api/v1/media/generate-music` 定制配乐入库端点，并在剧本拆解、AI 声音导演与画布检查器完整打通 **`per_line`（逐句精配）** 与 **`seed_audio_omni`（最多 6 角色参考音频 + 原生音效场次直出 + SeedMusic 定制 BGM）** 双范式工作流。
- [x] **底部单轨精细编辑器（`ClipDetailEditor`）与导演 Prompt/台词彻底分离**：`/timeline` 底部升级为三合一可拖拽调高抽屉（单轨精修 `E` / FX 效果链 / 调音台 Mixer），支持波形与频谱视图切换、选区级非破坏性精修（压低气口/静音/波纹切除/区间增益）；契约层彻底分离 `prompt_directive` 与纯净 `text`，消除长 Prompt 污染片段标题与 ASR 比对失真，并修复 `/timeline` 与 `/canvas` 左侧栏自动折叠与 `h-dvh` 底部防裁切。
- [x] **项目管理专辑级重构、`radio_program` 普通广播节目模式（1–6 主播）与全站选集联动**：新增封面上传/代理接口与 6 套预设渐变封面、Hero 详情头 + 分 Tab 视图（剧集/角色/节目包装 & Skill/算力计量）；扩展 `ProjectMode.RADIO_PROGRAM` 支持新闻/脱口秀/DJ 音乐/访谈及 1–6 位主播席位；`useVoxStore` 持久化选集状态并配合 URL 查询参数实现全站跨页面项目/剧集动态联动。
- [x] **三层可编辑提示词 & Skill 中心（`/prompts`）与 HITL 自由编排剧本台**：系统级 LLM 提示词（8 条）、可插拔创作 Skill（5 条，支持 AI 总结沉淀）与第三层变量模板全面入库；剧本台解除整场直出只读锁，支持新建/重命名/拖拽排序/拆分/合并场次、脏标记提醒、同集整场直出与逐句精控混排、广播节目串联单目标时长统计及电台包装资产自动铺轨。
- [x] **VoxStudio v2.0 生产套件**：剧本台就地嵌入已挂载 Skill 胶囊与 `套用模板` 下拉（第三层模板补齐数据库 CRUD 与恢复默认）；广播节目串联单支持非台词音频环节（歌曲/垫乐/片花/实录/连线）；新增浏览器 48kHz WAV 麦克风直录组件（`MicRecordButton`，覆盖角色参考音、音频环节、单句直录与多轨 `直录入轨`）；支持「设为栏目模板 / 从模板或上期克隆」；落地广电与新媒体一键合规交付包 ZIP（`-23 LUFS` WAV + `-16 LUFS` 含封面/章节 M4A + SRT/LRC + `%PDF-1.4`/HTML 签字报告）及智能卡时长助手。
- [x] **v2.1 体验减法与「自动挡 + 手动挡」工作流**：空白剧集「一键生成初版节目」快车道（`/quick-produce`）、单集顶部 4 步步骤条（`EpisodeWorkflowBar`）、剧本直推剪辑台（`/script/push-to-timeline`）、全站 800ms 防抖静默自动保存（`useAutoSave`，移除全部手动保存按钮）、左侧 3 项极简主导航 + 左下角 `工作台设置` 抽屉、9 套听感音色卡、技术参数折叠与全站文案去技术化。
- [x] **v2.1 本地私有云协作、四层配置与手感漫游**：`AUTH_MODE` 双模式（`single_user` / `strict`）、HttpOnly Refresh Cookie + 30m Access JWT、首次管理员初始化向导、免邮件一次性邀请链接（`/invite/[token]`）、OIDC 扩展口、用户组隔离与月度 AI 额度、6 档广电项目角色、Valkey 30s 软编辑锁 + 接管自动保护快照 + `EpisodeRow.version` 409 乐观锁、克隆音色可见性隔离（`private`/`group`/`public`）、四层作用域提示词/Skill（`project > user > group > system`）、个人快捷键预设与云端漫游（`/preferences`：剪映/Premiere/REAPER）以及修复侧栏跨页收起/展开一致性。
- [x] **v3.0 登录首页重构、P0 全站安全收口与无限画布 Agent 底座**：
  - **P0 全站鉴权与部署加固**：补齐全部 10 个业务路由的显式项目/角色权限校验（OpenAPI 121 条路径自动遍历 401 审计零漏网）；HMAC `/webhooks/{plugin_id}` 独立挂载；`COOKIE_SECURE` 环境变量控制 Cookie 安全位；`strict` 生产模式下默认 `PLUGIN_SECRET_KEY` 拒绝启动；补齐 Alembic `0004_prompts_rbac_and_prefs` 与 `0005_agent_harness` 正式迁移并完成在线 PostgreSQL 升级。
  - **三层入口与真实登出修复**：拆分独立三态登录/初始化页 `/login`、制作人开工驾驶舱 `/`（含「一句需求，直接开工」大对话框、4 形态快捷卡片、最近作品、待审与编辑锁、后台任务与引擎状态）与作品集 `/projects`；侧边栏升级为 4 项（首页 / 作品集 / 当前创作台 / 素材资产库）；新增 `vox_logged_out` Cookie 与 `/api/v1/auth/enter-single-user`，彻底统一前后端会话状态并修复退出登录幽灵复活为管理员的问题。
  - **轻量 Python Agent Harness 与无限画布副导演**：新增 `agent_sessions`、`agent_messages`（`parent_id` 树状分叉）、`agent_approvals` 三表及双端契约；内置 `apps/api/app/harness/`（上下文自动压缩、运行中插话纠偏/中止、轻重模型路由）与 **10 个核心导演工具**（5 读 + 5 受控写，硬跳过锁定节点、修改前自动留快照支持一键撤销、付费批量与覆盖同步必弹确认卡、耗时任务丢后台队列不卡聊）；`api.ts` 按域拆分为 6 个模块（`apps/web/src/lib/api-modules/`）；无限画布接入右侧可折叠 `AgentDrawer`（Plan/Execute 双模式、框选上下文、高亮变动卡片、`ApprovalCard` / `PlanCard`）；暴露标准 MCP JSON-RPC 2.0 端点 `POST /api/v1/agent/mcp` 供外部 OpenCode / DeepSeek Harness 远程调用。
- [x] **v3.1 广播剧导演视角重构、20 步多轮 ReAct 循环与 MCP 审批加固**：
  - **20 步多轮 ReAct 循环与“先查再改”**：`loop.py` 升级为 `MAX_REACT_STEPS = 20` 的多轮推理循环，只读工具观测结果（含真实 `media_asset_id`/`scene_group_id`）实时回灌下一轮；离线兜底分支同样支持两步检索并挂载曲库 BGM/音效；`tools.py` 新增 `add_bgm_node`、`auto_layout`（一键铺开全剧画布并保留锁卡）与 `set_lock`（对话直接锁定/解锁场次与子卡片）。
  - **外部 MCP 高风险工具审批门禁**：`mcp_server.py` 为 `run_audio_synthesis`、`sync_canvas_to_timeline`、`trigger_review_or_export` 声明 `confirm` 参数；未传 `confirm: true` 时先校验 RBAC，拦截执行并落库待审批 `AgentApprovalRow` 推送至画布右侧「AI 副导演」审批卡。
  - **画布 ↔ 副导演联动 Hook 解耦与「4 刀减法」**：抽离 `useCanvasAgentBridge.ts` 独立管理抽屉状态、URL 同步、高亮计时与任务回填；首页合并为单一三合一居中创作框；顶栏 4 步收束为 3 步并在 Step 1 提供 `文字视图 | 画布视图` 无缝切换；画布 4 排按钮压成 1 行 40px 工具栏并删除重名「AI 自动导演」；AI 副导演增设问候/引导零工具快路径、中文执行细节默认折叠（`toolLabels.ts`）与主动下一步建议按钮。
  - **三大核心界面旗舰视觉与效率升级（对标广播剧导演工作台）**：首页落地行号剧本编辑区、实时预估时长与 16:9 氛围海报封面卡（`ProjectCoverArt size="banner"`）；画布 L1 分镜卡升级声波条、角色色点、音效线索/台词摘录、加锁按钮、贝塞尔连线与缩放 HUD，审批/方案卡升级祖母绿确认卡并带「试听预览」；多轨台统一青/琥珀/翠绿三色分层与 `3.5px` 轨头色条，点选片段自动展开双栏 `ClipDetailEditor` 单轨精剪器（Take 切换、`RotaryKnob` 增益旋钮、淡入淡出曲线手柄、语速滑块），点击空白或按 `Esc` 自动收起；通过 pytest（`test_v3_agent_harness_and_security.py` 7/7）、Vitest（48/48）、`tsc`/`next build`（15/15 路由）及 Playwright 1440×900 真机截图验收。
- [x] **v4.0 实测评估全面整改、去 Mock 化、资产标签体系与 520 款真实音效库**：
  - **真实外部算力全链路接通**：新增硅基流动 **`Qwen/Qwen3-ASR-1.7B`** ASR 质检插件（`packages/plugin-sdk/vox_plugin_sdk/siliconflow.py`）与纯 CPU 音频处理微代理（`adapters/audio-process-adapter/`）；配合 MiniMax M Plan（LLM/TTS）与即梦 CLI 桥接（Seed Audio 1.5 / SeedMusic 1.0 Preview），6 大核心能力全面切换到真实可用插件。
  - **内网实测 26 项问题全量整改**：对照《VoxStudio 平台实测评估报告》完成修复——合规交付包升级真实中文字体 PDF（零乱码 `??`）、`-16.01 LUFS / -1.64 dBTP` 播客 M4A（含封面与章节）与真实 SRT 字幕；修复 `AUTH_MODE=single_user` 显式警示、资产页 `peaks` 请求风暴收敛（`106 → 2`）、中文情绪与编号显示、母带/预览切换、删除按钮明确标签与无变更保存禁用态。
  - **彻底清除 Mock 污染与结构化跨项目标签**：`ENABLE_BUILTIN_MOCKS` 默认设为 `false`，清退全部 6 个模拟插件与 42 条历史 Mock/烟测音频；新增 Alembic `0006_asset_content_tags`、`AssetContentTags` 双端契约与 `services/media_tagging.py`（分类 / 情绪 / 场景 / 声学要素 / 使用建议 / 关键词 / 来源引擎 / `reusable`），自动回填 `pgvector` 向量索引支持跨项目复用检索。
  - **即梦 Seed Audio 1.5 打造 520 款 48kHz/24-bit 通用音效库**：通过即梦画布无参考音色纯音效提示词管线分批入库（首批高频 20 条 + 广播剧/广播节目/有声小说 12 大品类 **400 条** + 游戏近远程打击/魔法/物品动作/UI 点击 2 批 **100 条**），全部统一转码为 `48kHz/24-bit` 立体声 `master.wav` + `preview.opus` + `peaks.json` 三件套并写入全局跨项目资产库（全站资产达 **639 条** / 可复用 **527 条**）。
- [x] **v6.0 Agent-Native 隔离音频沙盒池、三栏 AI 制作人 IDE、严格登录与局域网部署**：
  - **手动起步 + 中途随时调用 AI**：首页「新建空白剧集（手动起步）」支持纯手工零 AI 完成上传/录音/520 音效库检索/剪辑/渲染/合规交付，且无任何禁用 AI 锁定标记；`EpisodeWorkflowBar` 与全局右下角按钮（避让试听条）支持任意阶段一键唤起 AI 制作人与配音。
  - **独立硬化音频沙盒与双向工程镜像**：新增 `docker/sandbox/`（`voxstudio/audio-sandbox:v5`，`--network none`、只读根文件系统、UID `10001`、`/usr/local/bin/vox`）、`sandbox_manager.py`（并发上限 `429`、配额 `507`、空闲 TTL 回收）、每用户宿主 Unix Domain Socket 代理（`sandbox_proxy.py`）、`workspace_mirror.py` 双向镜像与 6 步安全回写（校验、`409` 乐观锁、`403` 锁定保护、双流自动入库、保留 Take 1 与 `[agent_pre_apply]` 快照、原子提交）及 Alembic `0007_v5_sandbox_workspace`；`voxstudio-api` 集成 `docker-cli` 与 `/var/run/docker.sock` 跨容器拉起沙盒。
  - **6+1 原子工具、原生 Tool Calling 与质检自愈**：`minimax.py` 支持原生 `tools`/`tool_calls`（400 自动降级）；新增 `atomic_tools.py`（`read_file` / `edit_file` / `run_bash` / `vox_ai` / `inspect_audio` / `apply_to_studio` / `request_approval`），支持 `run_bash` 超 10s 自动转后台 SSE 日志流、`inspect_audio` 响度/真峰值/时长/可选 ASR CER 质检及自愈熔断（2 次本地 FFmpeg 修复 / 3 次付费重试，失败写入 `plan.md` 标为 `需人工听检`）；`mcp_server.py` 支持 `SANDBOX_EXPOSE_MCP` 按需暴露原子工具并对高风险动作要求 `confirm: true`。
  - **前端三栏「AI 制作人」IDE**：`AppShell` 挂载全局唯一可折叠 `AgentDrawer`（默认收起保持 100% 纯手工宽度，支持 `Ctrl/Cmd+K`），内置 `PlanMarkdownView`（`plan.md` 制作清单交互编辑）、拖拽上传音频/剧本、单行折叠终端日志 SSE、内联波形试听与一键应用（替换当前片段 / 存为新 Take / 作为新轨插入）。
  - **取消单机免登录与局域网部署收口**：后端与前端默认统一切换为 `AUTH_MODE=strict` / `REQUIRE_AUTH=true`，移除登录页免密直入入口；默认初始管理员密码调整为 `zyjs`（`admin`），线上无损轮换强随机 `PLUGIN_SECRET_KEY` 并重加密全部插件凭据；配置 `CORS_ORIGINS` 与 `COOKIE_SECURE=false` 打通 `http://10.31.51.232:3100` 局域网全功能访问。
