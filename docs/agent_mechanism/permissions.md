# 窗口 Tag 与授权文件夹

代码：`backend/access_control.py`（单一状态源和门阀）、`web/permissions.js`（前端镜像）、`web/window_permissions_ui.js`（「…」菜单和审计表）、`extension/table`（「更多 → 授权文件夹」）。

## 两种权限

| 对象 | 取值 | 含义 |
|---|---|---|
| 分页（窗口）Tag | `read` / `use`，未标记则 `inherited` | `read`：Agent 只能读这个分页；`use`：可以点、可以写。未显式标记的既有分页保持兼容 |
| 授权文件夹 | `read` / `write` | Agent 能读或能读写这个目录 |

分页可以关联目录：分页标 `read` 时关联目录映射为只读，标 `use` 时允许读写；反过来改目录也会更新关联分页的 Tag。两处双向同步。

这些权限只控制 WinAuto 的 MCP 代理能力，**不修改 Windows 文件 ACL**。

## 状态存哪、谁能改

- 持久化在用户数据目录 `access-control.json`：`{"pages": {分页 id: {access, folders}}, "folders": {路径: access}}`。
- 后台命令：`window_permissions_get / set / clear`、`folder_permissions_set`。每次改动广播 `window_permission` 事件，所有页面同步。
- 三个入口改的是同一份状态：分页右上角「…」菜单、设置里的目录审计表、AI 记事本「更多 → 授权文件夹」。前端的 `permissions.js` 只是镜像，`get / set / toggle / setFolder` 都是调后台。
- 分页删除时 `remove_page()` 清掉它的条目。

## 门阀怎么判

`authorize(tool_name, access, page_ids)` 在每个 MCP 工具函数执行前调用（`mcp/main.py` 的 `call_tool`）：

1. 工具 `access` 是 `read` 的直接放行。
2. `write / use` 的，看工具声明的目标分页（`targets` 固定列表，或 `target_arg` 指的参数里的分页 id）。
3. 任何一个目标分页显式标为 `read`，拒绝，抛 `UserError`，模型收到明确的文字。
4. 没有目标分页的写类工具（如说话、定计划）不受分页 Tag 限制。

计划任务表达式执行 `Component.method(...)` 时走同一条路：身份是计划所属对话，`source = "schedule"`，只读分页上的 `write / use` 方法照样被拒。

## 权限继承

- **Send to Hub**：分页进 Hub 时带着原来的 Tag（`access` 字段随 `hub_transfer_open` 一起记下），Agent 对它的写类调用照旧被拦。进了 Hub 不会自动升为可写。
- **附件**：用户发给 Agent 的文件复制到 Agent 的附件目录，Agent 读写副本，所谓「自动授权」只是允许复制。

## 前端只做展示

机器人图标、「…」菜单里的只读 / 使用开关、审计表都是这份状态的展示和编辑入口。真正的拒绝只发生在后端门阀，前端状态不能绕过。新加的入口也要遵守这一点：调 `permissions.js`，不自己存一份。
