# 活动监控（activity_monitor）

记录前台窗口活跃时长、游戏模式与离席时段，并维护固定「时间与活动助手」对话的工作板（Board）与按需笔记（Notes）。

## 依赖与数据路径

- 扩展依赖：`mcp`、`presence`、`game_mode`、`ai_voice`
- 数据文件（均位于用户数据目录，通过 `paths.user_file()` 获取）：
  - `activity_monitor.db`：SQLite 数据库（`window_events`、`mode_sessions`、`assistant_board`、`assistant_notes`）
  - `activity-monitor.json`：设置文件（`collectionEnabled`、`assistantEnabled`、`defaultCheckMinutes`、`snoozeUntil`、`snoozeReason`）

## MCP 组件与工具（`ActivityMonitor`）

- `activity_status`（`be_read` / `read`）：当前模式、前台应用及连续时长、连续活跃时长、今日游戏模式时段、助手状态
- `activity_timeline(minutes=60, bucket_minutes=5)`（`read`）：分桶活动时间线
- `activity_top(minutes=60, limit=10)`（`read`）：热门应用与窗口标题排行
- `activity_board_read` / `activity_board_update(content)`：读写助手工作板
- `activity_note_list` / `activity_note_read` / `activity_note_write` / `activity_note_delete`：按需笔记目录与正文 CRUD
- `activity_snooze(minutes, reason="")`（`use`）：暂缓提醒并重新安排下次唤醒
- `activity_assistant_tell(message)`（`use`）：从其他对话向固定时间助手静默转达消息
- `activity_settings_set(...)`（`write`）：修改采集与助手开关及默认检查间隔

## 运行测试

```bash
# Python 单元测试（Ubuntu / Windows 均可）
PYTHONPATH=backend $WINAUTO_PYTHON -m unittest discover -s extension/activity_monitor -p "test_*.py"

# 浏览器 UI 测试
node devserver/run_browser_tests.mjs activity_monitor
```

## 已知边界

- `SetWinEventHook(EVENT_SYSTEM_FOREGROUND)` 仅在 Windows 上生效；在 Linux（Ubuntu 开发机）上导入与启动会自动跳过 Win32 钩子，不影响单测和界面测试。
