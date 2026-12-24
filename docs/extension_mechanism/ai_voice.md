# AI 语音（ai_voice）· 机制

二级：`../extension_features/ai_voice.md`。链路：`../agent_mechanism/chat_routes.md`（对话）、`../agent_mechanism/schedules.md`（计划任务）。

## 文件

| 文件 | 管什么 |
|---|---|
| `main.py` | 讲述、定时播报、工作总结、AI 工作总结；启动时检查 AI 配置；注册 `speak` / `narrate` 工具和组件 `Speaker` |
| `ai_client.py` | 配置（路线、厂商、地址、模型、Key）；三种协议的流式调用；带工具的对话循环（最多 `MAX_ROUNDS` 轮） |
| `agent.py` | 对话：多个对话、历史存盘、系统提示、Hub 场景注入、`wake()` |
| `cli_runner.py` | Claude / Codex / agy 三条 CLI 路线：每句拉起一次，会话 id 续上一轮，MCP 经 stdio 桥 |
| `attachments.py` | 附件转成模型能看的块 |
| `scheduler.py` | 计划任务：存储、15 秒调度线程、订阅在席和进程边沿、错过补触发 |
| （表达式） | 解析、描述、执行在 `extension/mcp/component_expression.py`（和托盘快捷启动共用），`scheduler.py` 经 `extensions.module("mcp").expression` 调；`test_schedule_expression.py` 仍在本文件夹 |
| `monitor_service.py` / `win32_window_monitor.py` | 窗口使用记录，给两个总结用 |
| `AI_Speaker.py` | 语音合成与播放 |
| `ui.js` | 定时播报对话框、配置对话框、喇叭 |
| `chat.js` / `chat_panel.html` | AI_chat 分页、对话历史侧边栏、所有 `[data-chat-composer]` 输入框 |

## 数据

`ai.json`（route、各路线模型、vendor、baseUrl、model、maxTokens）；Key 用 DPAPI 加密存 `keys\api.key`；老的 `key.txt` 和 `Prompt_config.ini` 作为兜底。对话 `chats\<id>.json`（messages、sessions、log、sceneContexts）和 `chats\index.json`；附件目录；`schedules.json`。

## 状态与事件

`set_state`：`narrating`（讲述线程在跑）、`tts_speaking`（此刻真的在出声）、`broadcast`、`summary_busy`、`ai_summary_busy`、`ai_chat_busy`。事件：`ai_chat`（带 chat id 的对话过程）、`ai_chats`（对话列表）、`ai_schedule`（计划变化）。

## 关键流程与阈值

- 讲述和定时播报共用一个讲述线程；打断时声音渐弱 `FADE_MS = 600`。
- CLI：提示词走 stdin（命令行 32767 字符上限）；Claude 系统提示写临时文件；Claude 用 `--mcp-config` + `--allowedTools`，Codex 用 `-c mcp_servers.winauto.*` 只读沙箱工具自动批准，agy 全局登记 `winauto`、地址令牌经环境变量、授权写进它的 `settings.json`。
- 不闪黑窗：所有 CLI 进程都经 `_hidden_process_kwargs()`（`CREATE_NO_WINDOW` + `SW_HIDE`）启动。agy 自带的自动更新器会给更新进程单开控制台、照样闪窗，所以 Windows 下环境里设 `AGY_CLI_DISABLE_AUTO_UPDATE=true` 关掉它，改由 `_agy_update_if_due()` 每 30 分钟最多一次在后台线程无窗口地跑 `agy update`（时间戳在用户数据目录 `ai_voice/agy-update.stamp`）。做法同 agy-extension 技能的 agyx。
- 附件：20 MB 上限，图片长边 1600 转 JPEG，文本 60000 字截断。
- 计划：调度线程每 15 秒检查时间任务；表达式上限 4000 字、50 句、每句结果留 1000 字；`trigger=startup` 每个后台进程触发一次（记在 `registry.process_state("ai_voice.scheduler")`，运行中更新重新 import 不清零）。
- 系统提示末尾附记忆目录（不含正文）和活动的 Hub 场景；`on_hub_scene` 订阅把场景注入当前对话（最多留 20 条）。
- 引用：Reply 和 `document` 上的 `winauto-chat-quote {text}`（左侧任务栏发，见 `navigation.md`）共用 `insertQuote`，每行前加 `> ` 插到输入框最前面。窗口引用挑分页没隐藏的输入框，AI_chat 的优先，`layout.navigateTo` 滚过去，并 `preventDefault` 告诉发起方收下了；一个都看不见就不收。
- 组件 `Speaker` 的 `be_read` 是 `speaker_status`（read：`narrating`、`speaking`、`broadcast`，读 `registry.get_state()`）；`narrate` 工具同时是 `Speaker.narrate`。

## 测试
## 运行中更新（热重载）

本扩展 `requires` 了 `table, mcp, presence, process_monitor, agent_memory`，它们任何一个更新，本扩展都跟着卸下重挂。退出钩子 `stop_all` 用 `registry.unloading()` 分两种情况：

- 都要做的：先停定时播报的计时器、计划任务调度线程（免得之后又来叫醒 Agent），再 `agent.shutdown()`：不再开新的一轮，置停止事件停掉正在回复的一轮（API 路线在下一段流式回复处停；CLI 路线由 `cli_runner._run` 的 watch 线程 `taskkill /T /F` 连同子进程结束），最多等 `SHUTDOWN_WAIT = 5` 秒让回复线程收尾存盘，新模块读到的是存好的对话。5 秒内没停下的（等第一个字的推理模型、慢的 MCP 工具）运行中更新时把线程交给 `process_state("ai_voice.agent.straggler")`：新模块第一次读对话前等它收尾存盘（最多 `STRAGGLER_WAIT = 60` 秒，等不到只记日志），它还在跑时 `send` 按「还在回复」拒绝，计划任务的唤醒照常重试。再停讲述线程、窗口监控。
- 运行中更新（`unloading() == "ai_voice"`）：开着的定时播报 `{hours, minutes, next_at}` 和还在排队等叫醒 Agent 的计划任务 `[对话 id, 文本]` 交给新模块，分别放在 `registry.process_state("ai_voice.resume")["broadcast"]`、`process_state("ai_voice.agent.wakes")`。新模块的启动钩子 `resume_after_reload` 按原来的下次时间接着播（不立即补播一次），再把排队的叫醒重新排上。
- 程序退出（`unloading()` 是 `None`）：什么都不交，和以前一样。
- 「还没配置 AI 接口」的提醒每个后台进程只弹一次（`process_state("ai_voice.resume")["key_checked"]`）。


`test_reload.py`（运行中更新：停掉正在回复的一轮并等它存盘、停止事件结束 CLI 子进程、叫醒和定时播报的交接、程序退出不交接、配置提醒只弹一次）、`test_scheduler.py`（含运行中更新后不再触发启动任务）、`test_schedule_expression.py`、`test_process_schedule_integration.py`、`test_scene_context.py`、`test_cli_headless.py`、`test_cli_attachments.py`、`test_model_selection.py`、`test_chat_browser.cjs`。
