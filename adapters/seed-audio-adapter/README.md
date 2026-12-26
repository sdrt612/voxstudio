# Volcengine Seed Audio 1.5 Adapter (Reference)

独立的外部 HTTP 适配层，无任何 GPU/模型权重依赖，将 VoxStudio 标准 `TTSPlugin` SPI 转为火山 Seed Audio HTTP 请求。

## 启动示例

```bash
SEED_AUDIO_APP_ID=xxx SEED_AUDIO_ACCESS_TOKEN=yyy \
  uvicorn server:app --host 0.0.0.0 --port 8101
```

在 VoxStudio 管理后台「插件中心」新增 `tts` 插件，类型选 `http`，Endpoint 填 `http://<host>:8101`。本地无密钥测试可设置 `DRY_RUN=true`。
