# 流光（glow）· 机制

二级：`../extension_features/glow.md`。详细：`../../extension/glow/README.md`。

## 文件

- `activity.js`：监听 SSE `mcp_activity`，以 `operationId` 为键维护并行调用；只用显式 `access` 和 `targetPageIds`，不按工具名猜。页面加载、SSE 重连、恢复可见时读 `mcp_active_operations` 快照，连接正常时每 5 秒复核；快照请求期间的事件重放，避免覆盖新结束的操作。
- `resource_view.js` / `resources.js`：消费 `winauto-process-telemetry`，按宿主快照的 `pages[].nativeWindow` 与 `windows[].pageId` 双向核对 HWND / PID，不一致就清除资源层。
- `ui.js` / `dialog.html`：设置对话框；`main.py`：设置存取（`glow-settings.json`，校验和损坏恢复）。
- AI Chat 原生生成用宿主 `ai_chat_stream` 生命周期，目标 `panel:ai_voice`。

## 阈值

- 650 ms 内完成的短操作只保留有限确认光效。
- CPU 或 GPU ≥ 1% 显示工作描边，强度按较高百分比；内存工作集按 MiB 的 log2 缩放，4 GiB 附近达上限；音频只按宿主 `playing` 布尔。
- 样本超过 4.5 秒或绑定快照超过 10 秒即标过期，停止活动表达。
- 新绑定、解绑后重绑、同 PID 换 HWND，都等绑定后的新采样再显示。
- 折叠标题栏标签不足 48 px 时省略文字，保留描边和辅助技术说明。

## 测试

`test_activity.cjs`、`test_settings.py`、`test_browser.cjs`（`qa_server.py`，真实 SSE 与 MCP HTTP 处理器）、`test_resources.cjs`、`test_resource_browser.cjs`、`test_native_resources.cjs` / `test_native_audio.cjs` / `test_native_gpu.cjs`（各自启动 `qa_load.py` / `qa_audio.py` / `qa_gpu.py`，只管理自己的子进程）。环境变量 `GLOW_PYTHON`、`GLOW_PROBE`、`GLOW_QA_DIR`、`NODE_PATH`。
- MCP（组件 `Glow`）：`glow_settings`（read，`be_read`）、`glow_settings_set`（write，`be_write`；没传的项沿用已存的，列表整份替换）。改完推 `glow_settings`，`ui.js` 收到后换用新设置重画。
