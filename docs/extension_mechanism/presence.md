# 用户在席状态（presence）· 机制

二级：`../extension_features/presence.md`。链路：`../agent_mechanism/schedules.md`「边沿源」。

- `main.py`：读 `GetLastInputInfo` 的 32 位开机毫秒，模 2^32 相减跨越 49.7 天回绕；每 `POLL_SECONDS = 1` 采样，每 `PUBLISH_SECONDS = 15` 发布；阈值 `DEFAULT_AWAY_SECONDS = 300`，范围 30 到 86400，存 `presence.json`。
- 首次采样只建基线；只在 `present → away`、`away → present` 广播 `away` / `return` 变迁给订阅者（计划任务调度器）。
- 命令 `presence_get`、`presence_set_threshold`；工具 `presence_status`（read）。
- 测试 `test_presence.py`。
