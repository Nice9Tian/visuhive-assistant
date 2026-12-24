# 用户在席状态（presence）· 产品功能

一级：`../extension_user_workflow/presence.md`。三级：`../extension_mechanism/presence.md`。

- 只读系统空闲时长判断在席 / 离席，不记录任何输入内容。现有。
- 只在状态变化的边沿通知；启动时不误报回归。现有。
- 离席阈值可调（30 秒到 1 天，默认 5 分钟）。现有，无界面入口。
- 计划任务的「用户离席 / 用户回归」触发器和 `presence_status` 工具由它提供。现有。
