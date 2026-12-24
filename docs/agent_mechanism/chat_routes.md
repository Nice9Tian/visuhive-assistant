# 对话与路线

代码：`extension/ai_voice/agent.py`（对话）、`ai_client.py`（配置和 API 路线）、`cli_runner.py`（三条 CLI 路线）、`attachments.py`（附件）、`chat.js` / `chat_panel.html`（界面）。

## 一句话的旅程

1. 用户在 AI_chat 分页或 AI 记事本底下的输入框发一句话，可带附件和本次选的模型。两处共用「当前对话」。
2. 后台组装系统提示：固定的行为规则 + Agent 记忆目录（只有 id、标题、短说明）+ 当前对话里活动的 Hub 场景说明。
3. 按 `ai.json` 的 `route` 走一条路线（见下）。同一时间只跑一轮，不分对话；`ai_chat_stop` 中止。
4. 过程以 `ai_chat` 事件推给页面，都带对话 id，页面只画当前对话的：`user`（用户或系统这句）、`text`（流式片段）、`tool` / `tool_result`（工具调用）、`done` / `error` / `cleared` / `switched`。
5. 对话存在用户数据目录 `chats\<id>.json`：`messages`（API 路线的消息历史）、`sessions`（各 CLI 的会话 id）、`log`（界面显示用）、`sceneContexts`（Hub 场景）。当前对话 id 在 `chats\index.json`。

## 四条路线

| 路线 | 怎么跑 | 上下文怎么接 | 工具怎么给 |
|---|---|---|---|
| `api` | 直接调接口（OpenAI 兼容 / Anthropic / Gemini 三种协议） | 自己维护 `messages` | 模型要调工具 → 执行 → 结果交回再问，最多 `MAX_ROUNDS` 轮 |
| `claude` | 每句话拉起一次 Claude Code CLI，`--resume` 接上一轮 | CLI 会话 id | `--mcp-config` 指向 stdio 桥，`--allowedTools` 只放行这些工具 |
| `codex` | Codex CLI，`codex exec resume` | CLI 会话 id | `-c mcp_servers.winauto.*` 覆盖配置，只读沙箱，工具自动批准 |
| `agy` | Antigravity CLI，`--conversation` | CLI 会话 id | MCP 登记是全局的（`agy mcp add winauto`），地址和令牌每次经环境变量带；工具授权写进它的 `settings.json` |

- 换路线后新路线从头开始，上下文不带过去，界面记录照常保留。
- 提示词一律走 stdin（Windows 命令行 32767 字符上限）；Claude 的系统提示写临时文件。
- CLI 用它自己登录的账号；API 路线的 Key 用 DPAPI 加密存 `keys\api.key`，`ai.json` 里不存。没配置过时沿用老的 `key.txt` 和 `Prompt_config.ini`。
- 同一路线多个模型用 `|` 分隔，界面出下拉；本次选择随消息发送。

## 附件

页面上传、粘贴截图、拖文件进来，存到用户数据目录。发消息时转成模型能看的块：

- 图片（png / jpg / gif / webp / bmp）→ 图片块，长边超过 1600 先缩、转 JPEG；
- 文本类（代码、markdown、csv、json……）→ 文字块放代码块里，超过 60000 字截断；
- 其他（pdf、压缩包）→ 只告诉模型文件名、大小、位置。

单个附件上限 20 MB。Agent 读的是副本，不碰用户原文件。

## 叫醒

`wake(chat, text)`：切到那个对话，以「系统」身份发一条消息。计划任务到点、Hub 场景变化、进程和在席边沿都走这一条。消息以「[计划任务]」等前缀开头，Agent 按消息里的要求做；提醒就用 `speak` 念出来。

## 系统提示里的固定规则（摘要）

- 记事本工具改之前先读；用户让念出来就用 `speak`，内容不带 Markdown 符号。
- 到点做事用 `schedule_create`：提醒类用 `time`，离开 / 回来用 `presence_away` / `presence_return`，开机用 `startup`；只是固定操作组件的用 `expression`，不叫醒模型。
- 记忆目录只是标题和短说明，相关时才 `memory_read`；默认启动计划要求先读《开机启动任务》正文再执行。
- 用户自己的日程在「计划表格」里，那是用户的表，不是 Agent 的计划任务。
