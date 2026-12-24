# 排版策略（layout_policy）

分类：系统。没有按钮、没有面板。

## 在哪

看不见。它记住哪些分页不参与便当盒的流式排版（浮动），启动和每次快照更新时按规则套用。

## 怎么用

- 目前没有界面入口。规则由扩展或 Agent 改：Agent 用 `layout_participation_list` 查；改动经后台命令 `layout_policy_set(widget_id, managed)`。
- 一个分页被设成浮动后：还能显示、拖动、拉伸、保存位置，但不会挤压或吸附别的分页；重新纳入时如果和别的分页重叠，会被顺延到受管布局的底部。

## 边界

- 只存规则，不存坐标；坐标和避障始终由宿主的排版算。
- 规则存用户数据目录 `layout-policy.json`。

机制：`../extension_mechanism/layout_policy.md`。
