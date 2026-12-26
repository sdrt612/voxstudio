# Remote VST3 Host Micro-Agent (Optional Studio Script)

部署在录音室工作站（Windows/macOS/Linux）上的独立轻量化 HTTP 微代理，通过 Spotify Pedalboard 暴露商用 VST3 插件参数元数据、二进制 `raw_state_b64` 快照与音频渲染接口，供 VoxStudio 插件中心远程热插拔接入。

```bash
VST3_PLUGIN_PATH="C:/Program Files/Common Files/VST3/YourPlugin.vst3" \
  uvicorn agent:app --host 0.0.0.0 --port 8103
```
