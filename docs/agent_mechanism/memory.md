# Agent 记忆

代码：`extension/agent_memory/main.py`；界面在 AI 记事本「更多 → Agent 记忆」。

## 分层注入

一条记忆有 `id`、`title`（≤ 100 字）、`summary`（≤ 300 字）、`content`（≤ 100000 字）。

- 系统提示末尾只注入**目录**：id、标题、短说明。正文不进上下文。
- Agent 判断某条和当前请求相关后，才用 `memory_read` 按 id 读正文。
- 这样记忆再多也不会挤占上下文；代价是 Agent 要多调一次工具。

## 工具

| 工具 | access | 作用 |
|---|---|---|
| `create_memory` | write | 新建；标题和短说明进目录 |
| `memory_list` | read | 列目录，不读正文 |
| `memory_read` | read | 按 id 读正文 |
| `memory_update` | write | 改；未提供的字段不变 |
| `memory_delete` | write | 删 |

## 存储

用户数据目录 `agent_memories.json`，扩展更新不覆盖。用户在界面上能直接编辑。删掉的记忆 id 记在同一个文件的 `deleted` 里（墓碑，最多 2000 条），跨机器同步时用（`../extension_mechanism/agent_memory.md`）。

## 默认的「开机启动任务」

首次迁移时提供一条可编辑的默认记忆：标题「开机启动任务」，正文要求 Agent 在每次启动时看时间和记事本内容、生成简短的问候和任务提示并用 `speak` 念出来，不虚构天气和日程。

配套的默认计划任务 `trigger=startup` 要求 Agent **先 `memory_read` 读这条正文再执行**，不能只凭短说明猜。这取代了代码里写死的欢迎讲述。

用户删除这条记忆后，以 `defaults` 标记记住这个选择，升级或重启不会重新生成。默认计划同理，只迁移一次。
