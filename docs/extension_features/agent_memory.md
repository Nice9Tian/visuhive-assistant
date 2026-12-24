# Agent 记忆（agent_memory）· 产品功能

一级：`../extension_user_workflow/agent_memory.md`。三级：`../extension_mechanism/agent_memory.md`。

- 记忆分标题、短说明、正文三层；系统提示只带标题和短说明，正文由 Agent 判断相关后再读。现有。
- 用户在记事本「更多 → Agent 记忆」里新建、编辑、删除；Agent 用 `create_memory`、`memory_list`、`memory_read`、`memory_update`、`memory_delete`。现有。
- 默认提供一条可编辑的「开机启动任务」，配合启动计划代替写死的欢迎讲述；用户删掉后不再重新生成。现有。
- 存在用户数据目录，程序更新不覆盖。现有。
- 登录 VisuHive 账号后跨机器同步，两边都改过时按条合并、删除不复活。现有（Issue #7）。
