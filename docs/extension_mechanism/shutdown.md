# 定时关机/待机（shutdown）· 机制

二级：`../extension_features/shutdown.md`。

- `main.py`：`scheduled_shutdown(hours, minutes, action)`：关机走 `shutdown /s /t <秒>`（`CREATE_NO_WINDOW`）；待机先等到时间再执行休眠。总秒数 ≤ 0 或非数字抛 `UserError`。
- `dialog.html` / `ui.js`：对话框。没有持久数据；没有测试。
- MCP（`requires = mcp`，组件 `Shutdown`）：`shutdown_status`（read，`be_read`）、`shutdown_schedule`（use，`schedule`）、`shutdown_cancel`（use，`cancel`）。`main.py` 在内存里记下这次运行设的定时（动作、到点时间、待机用的 PowerShell 进程）：撤销关机发 `shutdown /a`，撤销待机结束那个等待进程；WinAuto 之外设的关机看不到，重启后也不记得。测试在 `backend/test_extension_mcp_methods.py`。
