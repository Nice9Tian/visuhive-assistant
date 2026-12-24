# 排版策略（layout_policy）· 产品功能

一级：`../extension_user_workflow/layout_policy.md`。三级：`../extension_mechanism/layout_policy.md`。

- 记住哪些分页不参与流式排版（浮动），启动和快照更新时套用。现有。
- 只存规则，坐标和避障由宿主算；重新纳入时重叠的分页顺延到底部。现有。
- Agent 能查、改哪些分页参与流式排版（组件 `LayoutPolicy`：`be_read`、`be_write`）。现有。
