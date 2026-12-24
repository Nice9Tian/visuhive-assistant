# 异步决策

代码：`backend/core.py`（`decision_*` 命令）、`extension/mcp/main.py`（`desktop_decision_*` 工具）、`extension/navigation`（气泡与跳转）。

## 为什么

Agent 需要用户在几个选项里选一个时，不该阻塞对话、也不该弹模态框打断心流。设计里这叫「弱打扰的异步决策」：气泡出现在 Task Bar，用户直接选，或跳转到相关分页再选。

## 流程

1. Agent 调 `desktop_decision_request(prompt, options, request_id?, page_id?, agent_name?)`。后台登记一条待决策，广播 `pending` 快照，返回 `request_id`。
2. 界面画气泡：提示语、选项、Agent 名；带 `page_id` 的有「跳转」，调统一的 `viewport_navigate` 平移到那个分页。
3. 用户选一个：`decision_respond(request_id, option_id)`，这是界面唯一的响应入口。后台更新权威状态，再广播新的 `pending` 快照。
4. Agent 用 `desktop_decision_status(request_id)` 查最终选择；不要了就 `desktop_decision_cancel`。

## 一致性

- 后台是权威：`decision_snapshot` 给页面重载或 SSE 重连后恢复待决策列表，`epoch` 和 `revision` 让页面丢弃过期快照。
- 同一 `request_id` 重复请求去重；目标分页失效、请求被取消、用户已选过，状态都能查到。
- 带 `page_id` 的请求出现后，界面不抢焦点、不清空用户正在打的字。
