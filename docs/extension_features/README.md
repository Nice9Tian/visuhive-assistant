# 扩展的产品功能（extension_features）

> 2026-12-02 起本目录是说明文档，不是强制约束：和代码对不上时以代码为准，规则见 `../developer_guide.md`「文档的地位」。

二级语义：每个扩展一页，写它对用户承诺什么。从属于一级（`../product_purpose.md`、`../user-workflow.md`、`../architecture.md` 和 `../extension_user_workflow/<id>.md`），冲突以一级为准；机制在 `../extension_mechanism/<id>.md`（三级），冲突以本页为准。宿主自己的功能在 `../product_features.md`，这里不重复。

同一个扩展三份文件同名对应：

| 级 | 文件 | 写什么 |
|---|---|---|
| 一级 | `../extension_user_workflow/<id>.md` | 用户在哪、怎么用、看到什么 |
| 二级 | `extension_features/<id>.md` | 承诺什么，改了用户看得出 |
| 三级 | `../extension_mechanism/<id>.md` | 怎么做到 |

**新增扩展**：不必先写这页、不必拍板；写了就当说明。

标记：**现有** 已实现；**规划** 尚未实现；**待核** 整理时待复核。

| 扩展 | 页 |
|---|---|
| AI 记事本 | `table.md` |
| Agent 记忆 | `agent_memory.md` |
| VisuHive 账号 | `visuhive_account.md` |
| AI 语音 | `ai_voice.md` |
| MCP | `mcp.md` |
| 用户在席状态 | `presence.md` |
| 进程状态监听 | `process_monitor.md` |
| 声音与蓝牙 | `audio_control.md` |
| 自动追踪 | `auto_tracking.md` |
| 排版策略 | `layout_policy.md` |
| 时钟 | `clock.md` |
| 天气 | `weather.md` |
| 流光 | `glow.md` |
| 视口导航 | `navigation.md` |
| 键鼠监控 | `key_monitor.md` |
| 定时关机/待机 | `shutdown.md` |
| Video Toolkits | `video.md` |
| WebView | `webview.md` |
| 录音机 | `recorder.md` |
