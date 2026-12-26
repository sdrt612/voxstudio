# VoxStudio Master Specification

纯 Web（支持 PWA）广电级专业声音创作与协同平台（纯平台本体 · 插件化版），统一支撑**有声小说**、**精品广播剧**、**影视/新媒体视频配音**三类创作。

## 核心设计铁律（不可违背）

1. **算力与平台彻底解耦（一切外部能力皆插件）**：本仓库严禁包含任何 GPU 模型训练、权重加载、vLLM 或深度学习推理部署代码。所有 AI 能力均作为外部 HTTP/Webhook 服务，通过 `Plugin Registry` 热插拔接入。
2. **契约优先（Contract-First）**：所有前后端通信、画布状态、时间轴工程、插件输入输出协议均在 `packages/contracts/` 中定义唯一可信源（Pydantic v2 + TypeScript Strict）。
3. **双流媒资隔离**：入库 `RustFS` 自动产出 `master.wav`（48kHz/24bit，仅供后端混音与导出）、`preview.opus`（浏览器实时试听）、`peaks.json`（Canvas 秒画波形）。
4. **广电声学品质底线**：统一 48kHz/24bit；切片拼接默认 5~15ms Zero-crossing 微淡入淡出；支持 Room Tone 环境底噪轨；支持 `-23/-24 LUFS (≤ -1.5 dBTP)` / `-18 LUFS` / `-14 LUFS` 响度标准化导出。
5. **内置 Mock 插件自闭环**：自带 6 大能力可运行的内置 `MockPlugin`，无外部真实算力即可完整跑通、测试与演示。
6. **严禁越级开发**：严格按 Phase 0 → Phase 4 逐阶段交付验收。

## 6 大插件能力槽位（Capability Provider SPI）

| 槽位 | 契约职责 |
| :--- | :--- |
| `TTSPlugin` (`tts`) | 文本/多音字/情绪/参考音色/参考视频/目标时长 → 音频或分轨 |
| `AudioProcessPlugin` (`audio_process`) | 超分/降噪/人声伴奏分离 |
| `ASRQAPlugin` (`asr_qa`) | 音频 + 原台词 → 转写与字级 Diff 报告 |
| `LLMPlugin` (`llm`) | 兼容 OpenAI Chat/JSON-Schema 接口，驱动内建 Agent |
| `MediaSearchPlugin` (`media_search`) | 场景/情绪描述 → 合规 BGM / SFX / Room Tone 检索 |
| `AudioFXPlugin` (`audio_fx`) | 参数元数据 Schema、状态快照 `raw_state_b64`、音频渲染与 Loop Audition |

## 分阶段路线图

- **Phase 0（当前）**：Monorepo、`docker-compose.yml`、`packages/contracts/`、`packages/plugin-sdk/`（含全套 MockPlugin）、FastAPI 骨架、SQLModel + Alembic、RustFS 客户端、Valkey 并发限流与 Plugin Registry CRUD。
- **Phase 1**：双流媒资入库管线、Pedalboard/FFmpeg/pyloudnorm 多轨混音渲染器、`.rpp`/`.sesx` DAW 导出器、外部插件异步回调管线。
- **Phase 2**：Next.js PWA 前端工作台、项目管理、插件配置台、声音/曲库资产库、文音联动剧本台。
- **Phase 3**：`@xyflow/react` 无限画布 + HTML5 Canvas/Web Audio API 剪映式时间轴 + 双层特效机架。
- **Phase 4**：广电三审三校时间轴打点审核、剪辑校验 Agent、外部真实插件参考适配器。
