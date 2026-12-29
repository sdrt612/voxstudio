# Lightweight CPU Audio Process Adapter (`cpu-audio-process`)

面向 VoxStudio 的零 GPU 纯 CPU 音频处理独立 HTTP 适配器，基于宿主机 `FFmpeg` 实现标准 `AudioProcessPlugin` 契约（`GET /health` + `POST /process`），输出统一对齐 `48kHz / 24-bit PCM WAV`：

- **`denoise`（降噪）**：`highpass=f=75` 消除低频喷麦/震动 + `afftdn` 自适应 FFT 宽带降噪 + 峰值限幅。
- **`super_resolution`（人声清晰度/广电修复）**：低切 + 自适应降噪 + `3.2kHz` 存在感 / `9.5kHz` 空气感均衡 + 轻压缩 + SoX 重采样至目标采样率（48kHz）。
- **`stem_separation`（轻量人声/伴奏分离）**：纯 CPU 中置（Mid）人声频段提取 + 侧边（Side）立体声差分提取伴奏；单声道素材自动回退低频残差轨以保证有效分轨。

## 启动方式

```bash
cd /home/threejs/voxstudio
.venv/bin/uvicorn --app-dir adapters/audio-process-adapter server:app --host 0.0.0.0 --port 9106
```

或使用 `systemd --user` 守护：

```bash
systemctl --user enable --now voxstudio-audio-process.service
```

## 环境变量

| 变量 | 默认值 | 说明 |
| :--- | :--- | :--- |
| `FFMPEG_BIN` | 自动探测 `ffmpeg` | FFmpeg 可执行文件路径 |
| `AUDIO_PROCESS_TOKEN` | *(空，可选)* | 配置后要求请求携带 `Authorization: Bearer <token>` |
| `AUDIO_PROCESS_MAX_CONCURRENCY` | `4` | 单进程并发处理上限 |
