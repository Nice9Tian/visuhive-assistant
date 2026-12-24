# 排版策略（layout_policy）· 机制

二级：`../extension_features/layout_policy.md`。

- `main.py`：`layout-policy.json` 里 `{分页 id: 是否受管}`，临时文件原子替换写入。命令 `layout_policy_get / set(widget_id, managed)`；变化推 `layout_policy` 事件；工具 `layout_participation_list`（read）。
- `ui.js`：启动读规则；收到 `layout_policy` 事件和每次 `winauto-host-snapshot` 时对有规则的分页调宿主 `layout.setLayoutParticipation(id, managed)`。坐标和避障全在 `web/layout.js`。
- 测试 `test_policy.py`。
- MCP 组件 `LayoutPolicy`：`layout_participation_list` = `be_read`，`layout_participation_set` = `be_write`（`target_arg = widget_id`）。
