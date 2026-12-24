# 自动追踪（auto_tracking）· 机制

二级：`../extension_features/auto_tracking.md`。

- `main.py`：规则存 `auto-tracking.json`：目标指纹 `{exe, class}`（最多 200 条）、`autoAdd`、黑名单；不存坐标、句柄、进程号。命令 `auto_tracking_get / set`。
- `ui.js`：把「自动追踪」和「▾ 追踪设置」注入 `.stick-home .stick-actions`；每秒 `reconcile()`：用宿主 `window_list` 返回的 `hwnd / pid / createdAt` 原样交给壳的 `tracking_apply / release / close`；宿主复核三元组，拒绝已钉住、已退出、已换代的窗口，只改位置、大小和由它负责的显隐。
- 页面重载可能先丢掉旧 JS 上下文：只恢复登记在本宿主临时追踪器里的窗口；`dispose` 时调 `tracking_release_all` 恢复被临时收起的窗口。
- 测试：`test_settings.py`、`test_browser.cjs`、`test_lifecycle.cjs`、`test_visual.cjs`（截图写到本地 `artifacts/auto-tracking-qa`，不入库）。
- MCP（`requires = mcp`，组件 `AutoTracking`）：`auto_tracking_rules`（read，`be_read`）、`auto_tracking_rules_set`（write，`be_write`；没传的项沿用已存的，列表整份替换，校验和去重同 `auto_tracking_set`）。改完推 `auto_tracking_rules`，`ui.js` 换用新规则，追踪开着时立刻 `reconcile()`；订阅随 `dispose` 的 AbortSignal 取消。追踪开关本身只在前端，不进 MCP。
