# 扩展的机制（extension_mechanism）

> 2026-12-02 起本目录是说明文档，不是强制约束：和代码对不上时以代码为准，规则见 `../developer_guide.md`「文档的地位」。

三级语义：每个扩展一页，写它怎么做到承诺的事：文件分工、数据存哪、命令与事件、注册的工具和组件、关键流程和阈值、测试。从属于 `../extension_features/<id>.md`（二级），冲突以二级为准。改这里不需要请示，只要不让二级的承诺变样。

跨宿主和多个扩展的 Agent 链路（一句话怎么变成回复、工具怎么过门阀、计划怎么叫醒 Agent……）在 `../agent_mechanism/`；本目录只写扩展自己内部的事，涉及链路时指过去。更细的实现在各扩展文件夹的 README 和代码文件头注释，这里是它们的索引和摘要。

同一个扩展三份文件同名对应：`../extension_user_workflow/<id>.md`（一级）→ `../extension_features/<id>.md`（二级）→ `extension_mechanism/<id>.md`（三级）。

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
