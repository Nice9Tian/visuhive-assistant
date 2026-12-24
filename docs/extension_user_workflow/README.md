# 扩展的用户操作（extension_user_workflow）

> 2026-12-02 起本目录是说明文档，不是强制约束：和代码对不上时以代码为准，规则见 `../developer_guide.md`「文档的地位」。

一级语义的一部分：每个扩展一页，钉住用户看到什么、做什么、得到什么。从属于 `../user-workflow.md`（主线的第 9 步展开到这里），与它冲突时以它为准。这里不写怎么实现；承诺在 `../extension_features/<id>.md`（二级），机制在 `../extension_mechanism/<id>.md`（三级），三份同名对应。

**新增扩展**：不必先写这页、不必拍板。会明显改变用户用法的改动照 `../developer_guide.md`「什么时候先问用户」办。

每页固定四节：**在哪**（入口是按钮、面板还是没有界面）、**怎么用**（按用户动作顺序）、**会看到什么**（状态、提示、变化）、**边界**（用户会碰到的限制和前提）。

| 扩展 | id | 分类 | 入口 | 页 |
|---|---|---|---|---|
| AI 记事本 | table | 数据 | 面板 | `table.md` |
| Agent 记忆 | agent_memory | 数据 | 记事本「更多」 | `agent_memory.md` |
| VisuHive 账号 | visuhive_account | 数据 | 记事本顶部「登录」 | `visuhive_account.md` |
| AI 语音 | ai_voice | 语音 · AI | 五个按钮 + AI_chat 面板 | `ai_voice.md` |
| MCP | mcp | AI | 无界面 | `mcp.md` |
| 用户在席状态 | presence | Agent管理 | 无界面 | `presence.md` |
| 进程状态监听 | process_monitor | Agent管理 | 无界面 | `process_monitor.md` |
| 声音与蓝牙 | audio_control | App | 面板 | `audio_control.md` |
| 自动追踪 | auto_tracking | 系统 | 「窗口设置」分页里的控件 | `auto_tracking.md` |
| 排版策略 | layout_policy | 系统 | 无界面 | `layout_policy.md` |
| 时钟 | clock | 小组件 | 面板 | `clock.md` |
| 天气 | weather | 小组件 | 面板 | `weather.md` |
| 流光 | glow | 小组件 | 按钮 → 设置对话框 | `glow.md` |
| 视口导航 | navigation | 小组件 | 左侧常驻锚点 | `navigation.md` |
| 键鼠监控 | key_monitor | 工具 | 按钮 | `key_monitor.md` |
| 定时关机/待机 | shutdown | 工具 | 按钮 → 对话框 | `shutdown.md` |
| Video Toolkits | video | 工具 | 按钮 → 对话框 | `video.md` |
| WebView | webview | 工具 | 面板 | `webview.md` |
| 录音机 | recorder | 工具 | 按钮 → 对话框 | `recorder.md` |

「窗口设置」分页（钉住外部窗口）不是扩展，是宿主的功能，见 `../user-workflow.md` 第 3 步。
