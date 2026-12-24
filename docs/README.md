# 文档（docs）

项目的设计与规划文档。代码怎么写看各目录自己的 README（`shell/`、`backend/`、`extension/`、`theme/`、`wallpaper/`），这里放的是"为什么这么做"和"接下来做什么"。修改代码的人从 `developer_guide.md` 进入。

2026-12-02 起，下表的一级 / 二级 / 三级只是文档分类的旧叫法，**都是说明文档，不再强制**：和代码对不上时以代码为准，必须守的只有 `developer_guide.md` 的硬规则、验证和提交发布。

## 总纲

原来按三级语义组织（上级优先、用户拍板），现在只作分类：一级讲产品是什么、怎么用、怎么搭；二级讲功能清单；三级讲实现细节。

| 级 | 文件 | 说明 |
|---|---|---|
| 一级 | `product_purpose.md` | 产品目的：要解决什么、给谁用、对用户的承诺、不做什么 |
| 一级 | `user-workflow.md` | 用户体验：从安装到每天用的主线，每一步用户看到什么、做什么 |
| 一级 | `architecture.md` | 软件架构：壳 / 后台 / 界面 / 扩展的角色和边界、启动链、通信、数据放哪 |
| 一级 | `extension_user_workflow/<id>.md` | 每个扩展的用户操作：在哪、怎么用、看到什么、边界 |
| 二级 | `product_features.md` | 宿主的产品功能：承诺什么，标现有 / 规划 |
| 二级 | `extension_features/<id>.md` | 每个扩展的产品功能 |
| 三级 | `extension_mechanism/<id>.md` | 每个扩展的机制：文件、数据、命令与事件、工具、阈值、测试 |
| 三级 | `agent_mechanism/`、各目录 README | 跨宿主和扩展的 Agent 链路；壳、扩展契约、主题的实现细节 |
| 规则 | `developer_guide.md` | 开发指南：文档的地位、什么时候先问用户、硬规则、按改动范围读什么、验证基线、提交与发布（唯一强制的一份） |
| 参考 | `long_time_work/` | 无人值守长时间工作的旧规矩（阶段权限、解法表、〔裁〕、开工指令模板），现在只作参考 |
| 术语 | `glossary.md` | 名词表：中英文与代码标识对照，写文案、命名前查这个 |

## extension_user_workflow/ · extension_features/ · extension_mechanism/ — 每个扩展三份

`<id>` 是 `extension/<id>/` 的文件夹名，三个目录里同名文件一级、二级、三级对应。索引各在自己的 README。新增扩展不必三份都写；写了就当说明，和代码对不上以代码为准。

## agent_mechanism/ — Agent 机制

Agent 怎么被叫醒、怎么看、怎么动手、怎么被管住，每页一条链路。索引在 `agent_mechanism/README.md`。

## archive/ — 已归档

| 文件 | 说明 |
|---|---|
| `archive/设计哲学-Panning-Desktop-Design.md` | 纵向平移桌面的原始设计研究。内容已吸收进一级三份，2026-09-28 归档，只作出处 |
