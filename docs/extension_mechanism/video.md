# Video Toolkits（video）· 机制

二级：`../extension_features/video.md`。

- `video_toolkits.py`：ffmpeg 流复制（`-c copy`）按分钟分段，支持段间重叠回退；不重新编码，所以切点只能落在关键帧上，每段实际起点可能比指定时间早零点几秒到几秒。`find_ffmpeg()` 探测本机 ffmpeg。
- `main.py`：`video_info`（有没有 ffmpeg）、`video_pick_file / pick_folder`（Win32 选择框）、`video_plan`（预览分段）、`video_start / stop`（后台线程，`stop` 标志）；进度经 `video_log` 事件；状态 `video_running`。
- `ui.js` / `dialog.html`：对话框。没有持久数据；没有测试。
- MCP（`requires = mcp`，组件 `VideoToolkit`）：`video_status`（read，`be_read`：ffmpeg、是否在切、输出目录、最近 20 条进度文字）、`video_probe`（read，`probe`：读时长，给了分段就带 `video_plan` 预估）、`video_cut`（use，`cut`：先读时长再走 `video_start`）、`video_stop`（use，`stop`）。MCP 直接收路径，不弹 `native.pick_file`；`_probe()` 是选文件和 MCP 共用的读时长逻辑。
