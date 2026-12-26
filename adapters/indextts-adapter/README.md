# IndexTTS HTTP Adapter (Reference)

独立的轻量化 HTTP 适配脚本，将 VoxStudio 的 `TTSPlugin` 协议转发至外部自建 IndexTTS 服务，不包含任何深度学习依赖或权重加载代码。

```bash
INDEXTTS_UPSTREAM_URL=http://<your-indextts-server>:9880 \
  uvicorn server:app --host 0.0.0.0 --port 8102
```
