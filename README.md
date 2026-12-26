# VoxStudio（专业声音创作平台 · 纯平台本体 · 插件化版）

VoxStudio 是一套面向**有声小说、精品广播剧、影视/新媒体视频配音**的广电级声音创作与协同平台。平台本体严格与 AI 算力解耦，所有外部生成与质检能力均通过标准化 **Capability Provider SPI（插件注册中心）** 热插拔接入。

## 核心设计铁律

1. **算力与平台彻底解耦（零 GPU 依赖）**：本仓库不包含任何模型训练、权重加载、vLLM 或深度学习推理代码；所有 AI 能力均视为外部 HTTP/Webhook 服务插件。
2. **契约优先（Contract-First）**：所有数据模型、画布状态、时间轴工程、插件输入输出均在 `packages/contracts/` 中维护（Pydantic v2 + TypeScript Strict），并通过自动化同步测试校验。
3. **双流媒资隔离**：所有音频入库 RustFS 时自动生成三件套：
   - `master.wav`（48kHz/24-bit PCM WAV，仅供后端无损混音与 DAW 导出）
   - `preview.opus`（轻量预览流，供浏览器 `/api/v1/media/{id}/stream/preview` 与 Web Audio 实时试听）
   - `peaks.json`（极简波形包络，供 Canvas 秒画波形）
4. **广电声学品质底线**：统一 48kHz/24-bit 输出；切片拼接默认施加 5~15ms Zero-crossing 余弦微淡入淡出消除爆音；内置 Room Tone 环境底噪轨与 Lookahead BGM 自动闪避；支持 `-23/-24 LUFS (≤ -1.5 dBTP)` / `-18 LUFS` / `-14 LUFS` 响度标准化。
5. **内置 Mock 插件自闭环**：自带 6 大能力离线 `MockPlugin`，无需外部算力即可跑通全部流程与测试。
6. **严禁越级开发**：严格按 Phase 0 → Phase 4 逐阶段交付验收（**现已全部完成**）。

## 目录结构

```text
voxstudio/
├── MASTER_SPEC.md                     # 项目设计宪法与分阶段规范
├── README.md                          # 本文档
├── docker-compose.yml                 # pgvector(PG16) + RustFS + Valkey9 + API + MediaWorker + Web
├── .dockerignore                      # Docker 构建上下文瘦身忽略配置
├── .env.example                       # 环境变量模板（容器内网地址）
├── packages/
│   ├── contracts/                     # 核心契约层（Pydantic v2 + TypeScript Strict）
│   └── plugin-sdk/                    # 6 大能力 SPI 基类、HTTP 适配器、Webhook 验签与内置 Mock 插件
├── apps/
│   ├── api/                           # FastAPI 核心服务、SQLModel、Alembic、RustFS、插件管线、DAW 导出器
│   │   └── app/agents/                # 内建 Agent 编排（剪辑节奏指导 / 广播质检 / 语义配乐推荐）
│   └── web/                           # Next.js 15 (App Router, PWA) 前端工作台
│       └── src/
│           ├── components/projects/   # 项目管理与无损版本快照 (/)
│           ├── components/script/     # 文音联动剧本台 (/script)
│           ├── components/canvas/     # @xyflow/react 无限画布 (/canvas)
│           ├── components/timeline/   # HTML5 Canvas 磁吸多轨时间轴 (/timeline)
│           ├── components/fx-rack/    # 双层特效机架（IR + 动态 VST + 5-8s Loop）
│           ├── components/review/     # 广电三审三校 / Agent / 插件计量看板 (/review)
│           ├── components/assets/     # 声音确权与曲库音效资产库 (/assets)
│           ├── components/plugins/    # 插件注册中心配置台 (/plugins)
│           └── lib/audio-engine/      # 纯 Web Audio API 多轨播放与 IR Convolver 引擎
├── workers/
│   └── media/                         # 纯 CPU 音频工程引擎（FFmpeg + Pedalboard + pyloudnorm + soundfile + Celery）
├── adapters/                          # 可选外部真实插件 HTTP 参考适配器（零 GPU 依赖）
│   ├── seed-audio-adapter/            # 火山 Seed Audio 1.5 HTTP Adapter
│   ├── indextts-adapter/              # 独立 IndexTTS HTTP Adapter
│   └── vst-agent/                     # 独立录音室远程 VST3 宿主微代理
└── tests/                             # 契约同步、Mock 插件、Phase 0–4 API 与黄金端到端测试
```

## 快速启动（Docker Compose）

1. 复制环境变量模板（宿主机 CLI 建议将地址改为 `localhost`，参见 `.env.example`）：
   ```bash
   cp .env.example .env
   ```
2. 启动全套服务：
   ```bash
   docker compose up -d --build
   ```
3. 访问入口：

| 服务 | 容器名 | 地址 | 说明 |
| :--- | :--- | :--- | :--- |
| Web 前端工作台 (PWA) | `voxstudio-web` | `http://localhost:3000`（冲突可设 `WEB_PORT`，本机当前为 `3100`） | `/`、`/script`、`/canvas`、`/timeline`、`/review`、`/assets`、`/plugins` |
| FastAPI 核心服务 | `voxstudio-api` | `http://localhost:8000` | 健康检查 `/health`，Swagger 文档 `/docs` |
| PostgreSQL 16 + pgvector | `voxstudio-postgres` | `localhost:5432` | `JSONB` 工程存储 + `vector` 扩展 |
| RustFS S3 API | `voxstudio-rustfs` | `http://localhost:9000` | Path-Style S3 对象存储（默认桶 `voxstudio-media`） |
| RustFS Console | `voxstudio-rustfs` | `http://localhost:9001/rustfs/console/` | 存储管理控制台（开发默认 `rustfsadmin` / `rustfsadmin`） |
| Valkey 9 | `voxstudio-valkey` | `localhost:6379` | Celery 队列与分布式插件并发限流 |
| Celery Media Worker | `voxstudio-media-worker` | 消费 `valkey:6379/0` | 异步双流媒资入库与多轨混音渲染 |

> **安全提醒**：`rustfsadmin` 与 `PLUGIN_SECRET_KEY` 仅限本地开发，生产部署请务必更换凭据；若将 RustFS 的 Named Volume 改为宿主机 bind mount，请确保目录归属 UID:GID `10001:10001`。

## 核心 REST API 总览（Phase 0–4）

- **项目管理与快照 (`/api/v1/projects`)**：三模式项目 CRUD、剧集管理、无损版本快照保存/恢复、全局角色圣经。
- **文音联动剧本台 (`/api/v1/episodes/{id}/script`)**：`ScriptIR` 读写、`LLMPlugin` 画本拆解、单句/批量合成与 ASR 反向比对。
- **无限画布与时间轴 (`/api/v1/episodes/{id}/canvas|timeline`)**：6 类节点画布读写、`seed-from-script`、任意画布节点合成（`/canvas/synthesize-node`，含手动新增节点）、完整一键编译（支持自动补全空白节点、多级 FX 链、锚定 SFX 起点、配乐 FX、导演便签同步至时间标尺黄标）、时间轴持久化。
- **双层特效机架 (`/api/v1/fx/*`)**：团队预设 CRUD（含 `raw_state_b64`）、5~8s Loop Audition 极速试听（Opus 输出）。
- **广电三审三校与计量 (`/api/v1/review/*`)**：时间轴打点批注 CRUD（自动关联台词/片段）、阶段流转门禁（存在未解决批注时返回 `409`）、外部插件调用计量聚合看板（`/api/v1/review/metering`）。
- **内建 Agent 编排 (`/api/v1/agents/*`)**：剪辑节奏指导与自动收紧长停顿（`/editing-advice`）、全剧广播质检报告（`/qa-report`：ASR + `-23 LUFS` 实测 + 防爆音检测）、场景配乐/音效语义推荐（`/recommend-music`）。
- **插件注册中心 (`/api/v1/plugins/*`)**：6 大能力热插拔 CRUD、Valkey 限流调度、外链回拉、后处理钩子、异步轮询与 HMAC Webhook。
- **双流媒资库 (`/api/v1/media/*`)**：双流入库（JSON/上传）、声音确权、统一检索、Opus 预览流代理、波形 `peaks.json`、视频参考轨上传与流式播放。
- **混音渲染与 DAW 导出 (`/api/v1/render/*`)**：无损广播级成片渲染、`.rpp` / `.sesx` / `.zip` 打包导出与安全下载代理。

## 外部真实插件参考适配器 (`adapters/`)

平台自带三套独立可运行的零 GPU 参考适配器，可在管理后台「插件中心」以 `http` 类型热插拔接入：
- [adapters/seed-audio-adapter/](file:///home/threejs/voxstudio/adapters/seed-audio-adapter/README.md)：火山 Seed Audio 1.5 HTTP Adapter（支持 `DRY_RUN=true`）
- [adapters/indextts-adapter/](file:///home/threejs/voxstudio/adapters/indextts-adapter/README.md)：独立 IndexTTS HTTP Adapter
- [adapters/vst-agent/](file:///home/threejs/voxstudio/adapters/vst-agent/README.md)：可选远程 VST3 宿主微代理（支持 `raw_state_b64` 快照）

## 专业时间轴与无限画布体验升级

- **实时响应双层波形（`/timeline`）**：拖拽黄色音量线、淡入/淡出圆点、音量包络关键帧、或调节轨道增益滑块时，Canvas 按真实 `[source_offset_ms, source_offset_ms + duration_ms]` 切片并实时重算波形振幅与余弦渐变曲线（淡底显示原始波形、超过 `0 dBFS` 削波尖峰以琥珀/红高亮提示）。
- **零爆音 Web Audio 实时引擎**：异步等待 `AudioContext.resume()`；常驻软限幅保护与电平分析总线（`DynamicsCompressorNode + AnalyserNode`）驱动传输栏实时 VU 表；切片起播（含片段中间起播）与停播全程施加 `15ms` Raised-Cosine 微淡入/淡出斜坡，彻底消除起止爆音；支持播放中实时调节轨道 `M / S / 增益`。
- **剪映 / Final Cut 级操控**：左侧固定交互轨头（`M / S / DUCK / 增益滑块`）、片段头尾边缘拖拽裁剪、跨轨拖拽、磁性吸附辅助线、动态鼠标光标、实时拖拽 HUD（`dB / ms / 时间码`）、`Ctrl/Cmd + 滚轮` 指针锚点缩放、`Shift + 滚轮` 横向平移、双击音量线插入包络关键帧（`Alt+点击` 删除），拖拽结束自动写入单次 Undo/Redo 快照。
- **无限画布完整编译入轨（`/canvas`）**：深色原生 React Flow 控件与小地图；节点删除、内联台词/情绪编辑、自动整理布局、实时待入轨计数；内置一键生成 48kHz 示例 BGM/SFX/Room Tone 入库 RustFS；编译时完整导入全部对白节点（可选自动合成空白节点）、多级串联 FX 链（对白与配乐均支持）、连线锚定 SFX 起点、以及导演便签同步至时间轴标尺黄标（幂等不重复）。

## 时间轴单键快捷键（`/timeline`）

`Space` 播放/暂停 · `V` 选择 · `B` 刀片切分（`≥8ms` 微淡入淡出） · `Delete/Backspace` 波纹删除 · `J/K/L` 穿梭 · `M` 磁吸开关 · `Ctrl/Cmd + 滚轮` 缩放 · `Shift + 滚轮` 平移 · `Ctrl+Z` / `Ctrl+Shift+Z` 撤销/重做。

## 本地开发与验收命令

```bash
uv sync --all-packages && npm install
npm run dev:web
npm run build:web
.venv/bin/python packages/contracts/scripts/export_schemas.py
.venv/bin/pytest -v
npm run typecheck:ts && npm run test:contracts
cd apps/api && ../../.venv/bin/alembic upgrade head
```

## 分阶段进度

- [x] **Phase 0**：Monorepo、`docker-compose.yml`、`packages/contracts/`、`packages/plugin-sdk/`（6 大 Mock 插件）、FastAPI 骨架、SQLModel + Alembic、RustFS 客户端、Valkey 限流与真实容器底座联调。
- [x] **Phase 1**：双流媒资入库管线（`master.wav` + `preview.opus` + `peaks.json`）、Pedalboard/FFmpeg/pyloudnorm 无损多轨混音渲染器、`.rpp`/`.sesx` DAW 导出器、可配置插件管线。
- [x] **Phase 2**：Next.js 15 PWA 前端工作台、三模式项目管理与无损版本快照、插件注册中心配置台、声音确权与曲库/音效双流资产库、文音联动剧本台。
- [x] **Phase 3**：`@xyflow/react` 无限画布（6 类节点 / 盲听抽卡 / 连线 0ms 试听 / 一键编译入轨）、HTML5 Canvas + Web Audio API 剪映式磁吸多轨时间轴、双层特效机架（一键 IR 场景 + 动态 VST + 5~8s Loop Audition）。
- [x] **Phase 4**：广电三审三校时间轴打点审核闭环（含门禁校验）、外部插件调用计量看板、剪辑指导/广播质检/配乐推荐 Agent、三大独立外部插件参考适配器（`seed-audio-adapter` / `indextts-adapter` / `vst-agent`）与 `.dockerignore` 构建优化。
