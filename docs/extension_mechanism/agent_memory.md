# Agent 记忆（agent_memory）· 机制

二级：`../extension_features/agent_memory.md`。链路：`../agent_mechanism/memory.md`。

## 文件与数据

`main.py` 一个文件。数据在用户数据目录 `agent_memories.json`，带 `defaults` 标记记录默认记忆是否被用户删过、`deleted` 记删掉的 id；扩展更新不覆盖。

上限：标题 100、短说明 300、正文 100000 字。

## 命令与工具

命令 `agent_memory_list / get / create / update / delete` 给记事本界面。工具 `create_memory`（write）、`memory_list`（read）、`memory_read`（read）、`memory_update`（write）、`memory_delete`（write）。

## 关键流程

- AI 语音扩展组装系统提示时调 `memory_list`，只把 id、标题、短说明拼进去。
- 首次迁移写入默认记忆「开机启动任务」；用户删除后置 `defaults` 标记，之后不再生成。
- 跨机器同步（`MemorySync`，登记在 visuhive_account 的同步引擎里，键 `agent_memories`，见 `visuhive_account.md`）：全部记忆、墓碑 `deleted`、`defaults` 作为一条。两边都改过时 `merge_memories`：同一条取 `updated` 较新的，任一边墓碑里的不留，「开机启动任务」两边各生成过一份时只留较新的；`defaults` 逐项取大。新装的机器上只有那条没动过的默认记忆（`is_empty`）时直接用别的机器的。启动钩子读完文件才登记（`owner="agent_memory"`：本扩展卸下时引擎撤掉这条登记，重新挂上再登记）；那个扩展没加载就只存本机。删除时把 id 记进墓碑（最多 2000 条）。

## 测试

`test_memory.py`。
