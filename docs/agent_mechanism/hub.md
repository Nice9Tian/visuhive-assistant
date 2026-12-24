# 发送到 Hub

代码：`web/hub.js`（截图与语义结构）、`web/layout.js`（实体迁移与占位符）、`backend/core.py`（`hub_*` 命令）、`backend/registry.py`（`on_hub_scene`）、`extension/ai_voice/agent.py`（场景注入）、`extension/table`（「Hub」大类）。

## 从点击到对话

1. 用户点分页上的「发送到 Hub」，或 Agent 调 `desktop_hub_send(widget_id)`。后者只是让可见宿主在下一帧执行同一段前端逻辑（`hub_send_request`），两个入口共用。
2. 前端 `hub.js` 一次性抓取：分页区域的截图（壳截屏），以及可见文字和结构（DOM 走到 5 层、300 个节点、50000 字以内；宿主自己的控件不算）。同一分页在首次快照完成前不会创建第二份。
3. `hub_transfer_open(widget_id, label, semantic, capture_rect, access, transfer_id)` 登记这次传送：截图存文件，`access` 记下分页原来的 Tag。
4. 后台 `emit_hub_scene({type: "open", transferId, label, semantic, screenshot, access})` 通知所有订阅者。AI 对话扩展订阅了它：把场景静默注入当前对话的 `sceneContexts`（最多留 20 条），系统提示里多一段「用户已将窗口 X 聚焦至 Hub」，下一句发给模型时附上截图和文字结构。订阅者可返回一个 dict 作为这次传送的 `chatContext`。
5. `layout.js` 把分页实体搬到顶部记事本的「Hub」大类，视口平移过去；原位留一个同高的半透明占位符，下面的分页不上移。
6. 用户就着这个窗口和 Agent 对话。

## 拉回

点占位符的「拉回原位」或 Hub 里的返回图标：`hub_transfer_return(transfer_id)` → `emit_hub_scene({type: "return"})` → 对话扩展把对应场景标为不活动 → 分页回到占位符位置，占位符消失。

## 边界

- **一次性快照。** 只在到达 Hub 那一刻抓一次；之后窗口内容变了、用户没说，Agent 不会轮询。`desktop_hub_snapshot` 读的是当前活动上下文和它的快照状态。
- **权限继承。** 分页带着原 Tag 进 Hub。原来只读的，Agent 对它的写类调用照旧被门阀拦。
- **宿主不认扩展。** 没有订阅者时传送照常进行（`chatContext.available = false`）；某个订阅者出错不影响别的订阅者和传送本身。
- 截图和语义结构是「视觉 + 文本」两组结构化数据，不是窗口内存的整体导出。
