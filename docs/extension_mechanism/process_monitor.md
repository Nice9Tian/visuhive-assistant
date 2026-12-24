# 进程状态监听（process_monitor）· 机制

二级：`../extension_features/process_monitor.md`。链路：`../agent_mechanism/schedules.md`「边沿源」。

- `main.py`：消费者按 owner 登记可执行文件基名（`normalize_process_name`：小写、不含路径、必须 `.exe`）；每 `POLL_SECONDS = 2` 用 Toolhelp `CreateToolhelp32Snapshot` 取样，只保存登记名字的布尔状态。
- 新登记先建基线；之后只在停止 → 运行、运行 → 停止时回调；计划取消、删除、完成后缩小观察集合。
- 命令 `process_status`、`process_watch_list`；工具 `process_status`（read）。
- 测试 `test_process_monitor.py`；和计划任务的集成在 `ai_voice/test_process_schedule_integration.py`。
