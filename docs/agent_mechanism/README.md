# Agent 机制（agent_mechanism）

Agent 在 WinAuto 里怎么被叫醒、怎么看、怎么动手、怎么被管住。每页写一条链路的详细工作流，从属于 `../architecture.md`，与它冲突时以它为准。每个扩展自己内部的机制在 `../extension_mechanism/<id>.md`；这里只写跨宿主和多个扩展的链路。用户在这些链路上看到什么见 `../user-workflow.md` 第 5 到 8 步。

| 文件 | 链路 |
|---|---|
| `chat_routes.md` | 对话：一句话进来到回复出去；四条路线（API、Claude Code CLI、Codex CLI、Antigravity CLI）；附件；事件 |
| `mcp_tools.md` | 工具：注册、两个出口、stdio 桥、组件方法、状态摘要 |
| `online_mcp.md` | 在线 MCP：visuhive.com 上的服务凭密钥读写已同步的记事本，属性约束、写入与冲突 |
| `permissions.md` | 门阀：窗口 Tag、授权文件夹、`authorize()` 判定顺序 |
| `schedules.md` | 计划任务：五种触发器、消息与表达式、在席和进程边沿源、错过补触发 |
| `memory.md` | 记忆：分层注入、默认的「开机启动任务」 |
| `hub.md` | 发送到 Hub：一次性快照、场景注入、权限继承、占位符 |
| `decisions.md` | 异步决策：请求、气泡、响应、快照恢复 |
| `host_snapshot.md` | 宿主快照与视口导航：页面上报、组件状态摘要、遥测 |

共同的原则：

- **Agent 只经 MCP 动手。** 对话 Agent、CLI、外部客户端、计划任务表达式调的是同一个函数、同一个门阀。
- **叫醒靠系统消息。** 计划、在席、进程、启动这些触发都以「系统」身份向所属对话发一条消息，Agent 按消息里的要求做。
- **快照是一次性的。** Hub 和桌面快照是触发那一刻的静态状态，不轮询。
- **宿主不认具体扩展。** 谁订阅谁处理；没有订阅者时流程照常。
