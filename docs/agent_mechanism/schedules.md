# 计划任务

代码：`extension/ai_voice/scheduler.py`（调度）、`extension/mcp/component_expression.py`（表达式，和托盘快捷启动共用，调度器经 `extensions.module("mcp").expression` 拿）、`extension/presence`（在席边沿）、`extension/process_monitor`（进程边沿）、`extension/table`（「Agent 的计划」表）。

## 一条计划长什么样

存在用户数据目录 `schedules.json`：

```
id, trigger, at, process, repeat, message, expression, wake_on_failure,
chat（所属对话）, created, status（pending / done / cancelled）, runs, last_run, last_result
```

## 五种触发器

| trigger | 什么时候 | 来源 |
|---|---|---|
| `time` | `at` 指定的时刻；`repeat` 可重复；`every_minutes` 轮询 | 调度线程每 15 秒检查 |
| `presence_away` / `presence_return` | 用户离席 / 回来 | 订阅 `presence` 扩展的边沿 |
| `process_start` / `process_stop` | `process` 指定的可执行文件启动 / 停止 | 订阅 `process_monitor` 扩展的边沿 |
| `startup` | 每次后台调度器首次启动 | 调度器自己 |

`repeat=once` 只执行一次；`repeat=event` 每次相应变迁都执行，`startup` 的 `event` 下次程序启动再触发。程序关着时错过的时间任务，下次启动立刻补触发一次，消息里注明原定时间。

## 触发后做什么

- **只有 `message`**：向所属对话发一条系统消息（`agent.wake`），Agent 按消息里的要求做。提醒就用 `speak` 念出来。
- **只有 `expression`**：以「计划任务」身份逐句执行组件方法，不经过模型。
- **两者都有**：先执行表达式，再把执行结果随 `message` 交给 Agent。

执行结果、错误、耗时写进 `last_result`。重复任务触发后算下一次时间。

## 表达式

```
Music.toggle()
try(YouTubeMusic.play()); Speaker.say(text="开始播放")
YouTubeMusic("工作歌单").play()
```

- 语法只接受：`组件.方法(名字=字面量, ...)`、`组件("实例").方法(...)`、`try(<调用>)`；多句用 `;` 或换行。字面量只收字符串、数字、布尔、`None`、列表 / 字典字面量。变量、运算、属性链、import、嵌套调用、位置参数一律拒绝。用 `ast` 白名单解析，不用 `eval`。上限 4000 字、50 句。
- 执行走 `mcp.call_method` → `call_tool` → Tag 门阀，和 Agent 按工具名调用完全一样。只读分页上的写类方法照样被拒。
- `try(...)` 的一句出错（包括组件还没注册）就跳过；没包 `try` 的一句出错就停止、记录、弹提示；`wake_on_failure=true` 时再叫醒 Agent 并附上错误。
- 列表里每条带 `description`：后台按各方法的 `describe` 模板生成的文字，界面不自己拼。

## 边沿源

**在席（presence）**：只读 Windows `GetLastInputInfo` 的空闲秒数，不记按键、坐标、屏幕内容。每秒采样、每 15 秒发布；离席阈值默认 300 秒（30 到 86400 可调，存 `presence.json`）。首次采样只建基线，之后只在 `present → away` 和 `away → present` 边沿广播。MCP 工具 `presence_status` 读当前状态。

**进程（process_monitor）**：消费者按 owner 登记要观察的可执行文件基名（`notepad.exe`，不收路径）。每 2 秒用 Toolhelp 快照取样，只存这些名字的布尔状态。新登记先建基线，WinAuto 启动前已经在跑的程序不会误报「启动」；之后只在停止 → 运行、运行 → 停止时回调。计划取消、删除、完成后同步缩小观察集合。MCP 工具 `process_status` 读一个进程当前在不在。

## 界面与工具

- 用户在 AI 记事本「更多 → Agent 的计划」里看到所有计划：新建、编辑、取消、删除、立即执行，走 `ai_schedule_*` 命令，变化推 `ai_schedule` 事件。
- Agent 用 `schedule_create / list / update / cancel`。`schedule_update` 未提供的字段不变，`expression` 传空字符串表示去掉。
- 典型组合：`process_start` 某个游戏 → `GameMode.enter()`；`process_stop` → `GameMode.exit()`；`presence_away` → 让 Agent 整理记事本；`startup` → 读《开机启动任务》记忆再播报。
