# 键鼠监控（key_monitor）· 机制

二级：`../extension_features/key_monitor.md`。

- `main.py`：`toggle_key_monitor` 用 `sys.executable` 另起一个进程跑 `key_monitor.py`（`CREATE_NO_WINDOW`，不弹黑窗），再点结束它；状态 `key_monitor`；退出钩子停止。
- `key_monitor.py`：Ctrl+F1 / Ctrl+F2 把鼠标移到第 1 / 第 2 块屏幕中心（`screeninfo.get_monitors()` + `pyautogui.moveTo`）。
- 没有测试。
- MCP（`requires = mcp`，组件 `KeyMonitor`）：`key_monitor_status`（read，`be_read`）、`key_monitor_start` / `key_monitor_stop`（use，`start` / `stop`，幂等：已经是目标状态就不动）。状态仍经 `set_state(key_monitor=…)` 驱动按钮。
