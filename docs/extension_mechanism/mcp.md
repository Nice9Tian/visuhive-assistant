# MCP（mcp）· 机制

二级：`../extension_features/mcp.md`。链路：`../agent_mechanism/mcp_tools.md`、`../agent_mechanism/permissions.md`。

## 文件

- `main.py`：`TOOLS`、`COMPONENTS` 注册表；`tool()` 装饰器（name、description、params、required、access、targets、target_arg、component、method、describe）；`component()` 登记实例来源；`call_tool` 过门阀；`call_method` 供表达式；`POST /mcp` 路由；宿主级工具；`stdio_server()` 给 CLI 生成拉起命令。
- `stdio_bridge.py`：只用标准库；把 stdin 的每条 JSON-RPC 转发到 `WINAUTO_MCP_URL`，带 `WINAUTO_MCP_TOKEN`、`WINAUTO_MCP_AGENT_ID`、`WINAUTO_MCP_CONVERSATION_ID`；本机地址不走系统代理。

## 数据

`mcp.json`：地址和令牌。令牌 `secrets.token_urlsafe(24)` 每次启动生成；协议版本 `2025-06-18`。

## 阈值

`be_read` 返回上限 32 KB；组件状态摘要上限 4 KB（`registry`）。`be_read` 必须 `access=read`，`be_write` 必须 `write`；组件名正则 `[A-Z][A-Za-z0-9]{0,63}`。

## 宿主级工具

`components_list`、`desktop_catalog`、`desktop_snapshot`（read）；`desktop_navigate`、`desktop_hub_send`（use）；`desktop_hub_snapshot`（read）；`desktop_decision_request / cancel`（use）、`desktop_decision_status`（read）。命令 `mcp_active_operations` 返回正在执行的操作（流光用）。

## 组件方法表达式

`component_expression.py`：表达式解析（ast 白名单）、文字描述、逐句执行，不依赖宿主。`main.py` 以 `expression` 名字导入，对外有 `expression_check`（只查语法，返回描述和晚绑定提示）、`expression_run`（经 `call_method` 逐句执行，结果附 `report`）、`expression_catalog`（`components_list`）；导入时 `registry.provide_expression_engine(...)` 把这三个登记成宿主的表达式引擎，托盘快捷启动的 `call` 步骤经它执行。计划任务（`ai_voice`）直接用 `mcp.expression`。

## 测试

没有自己的测试文件；由 `backend/test_mcp_components.py`、`backend/test_mcp_activity.py`、`backend/test_quick_launch_call.py` 和 `ai_voice/test_schedule_expression.py`（表达式本身）覆盖。
