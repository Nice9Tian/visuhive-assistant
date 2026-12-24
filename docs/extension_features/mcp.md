# MCP（mcp）· 产品功能

一级：`../extension_user_workflow/mcp.md`。三级：`../extension_mechanism/mcp.md`。

- 别的扩展登记的功能统一成一套工具；对话 Agent、三条 CLI、外部 MCP 客户端、计划任务表达式用的是同一套、同一个门阀。现有。
- 外部客户端可连 `POST /mcp`，地址和令牌在 `mcp.json`，每次启动都变。现有。
- 工具可同时登记为组件方法，支持多实例；`components_list` 列出全部。现有。
- 宿主级工具：桌面目录与快照、视口导航、发送到 Hub、异步决策。现有。
- 正在执行的操作可查（`mcp_active_operations`），流光据此显示。现有。
