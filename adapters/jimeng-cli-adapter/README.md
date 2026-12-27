# Jimeng CLI Bridge Adapter (`dreamina-canvas`)

面向 VoxStudio 的独立零 GPU 宿主机 HTTP 桥接适配器，封装即梦官方 **`dreamina-canvas`** CLI（`v1.6.1+`），为平台提供：

- **Seed Audio 1.5 (`seed_audio_v1_5`)**：
  - `omni-dubbing`：支持最多 **6 段角色参考音频**（`{{char:角色名}}` 自动替换为 `{{res:<resourceId>}}`）+ 可选 **1 段参考视频**（最长 360s）、多角色同场直出与原生动作/环境音效设计，单次 Prompt 上限 10,000 字。
  - `text-reading`：单句纯朗读（143 个官方音色，Prompt ≤ 300 字）。
- **SeedMusic 1.0 Preview (`seed_music_1.0`)**：`30–360s` 定制纯音乐/歌曲配乐生成。

## 前置准备

1. 安装并登录官方 `dreamina-canvas` CLI：
   ```bash
   curl -fsSL https://jimeng.jianying.com/canvas-cli/install.sh | bash
   dreamina-canvas auth login
   ```
2. 启动宿主机桥接服务（默认监听 `0.0.0.0:9105`，供容器内 `http://host.docker.internal:9105` 访问）：
   ```bash
   cd /home/threejs/voxstudio
   .venv/bin/uvicorn --app-dir adapters/jimeng-cli-adapter server:app --host 0.0.0.0 --port 9105
   ```

## 环境变量

| 变量 | 默认值 | 说明 |
| :--- | :--- | :--- |
| `DREAMINA_CANVAS_BIN` | `~/.local/bin/dreamina-canvas` | 官方 CLI 二进制路径 |
| `DREAMINA_PROFILE` | `default` | 登录态隔离 profile |
| `JIMENG_PROJECT_ID` | *(空，自动创建 `VoxStudio-Audio-Bridge`)* | 固定复用的即梦工作画布 UUID |
| `JIMENG_MAX_CREDITS_TTS` | `50` | 单次 TTS / 场次直出默认安全积分上限（`--credit-ceiling`） |
| `JIMENG_MAX_CREDITS_MUSIC` | `100` | 单次 SeedMusic 配乐默认安全积分上限 |
| `JIMENG_MAX_CONCURRENCY` | `2` | 并发信号量上限 |
| `JIMENG_ADAPTER_TOKEN` | *(空，可选)* | 配置后要求请求携带 `Authorization: Bearer <token>` |

## 安全机制

- 严格传 `--credit-ceiling`，退出码 `10`（超上限/需确认）直接返回 HTTP `402`，绝不盲目扣费。
- 每次提交生成唯一 `--submit-id`；退出码 `20`（等待超时）只调用 `operation wait <submitId>` 恢复，绝不重复提交。
- `POST /search` 默认不消耗积分，仅在显式传 `params.generate=true` 或调用 `POST /generate-music` 时才触发生成。
