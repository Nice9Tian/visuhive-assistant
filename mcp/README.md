# 个人端在线 MCP 插件（`mcp/`）

为统一网关 [`visuhive-mcp`](https://github.com/Nice9Tian/visuhive-mcp) 提供个人端 AI 记事本插件（`namespace: "assistant"`），让 Gemini / ChatGPT / Claude 等大模型应用通过 `https://mcp.visuhive.com/<密钥>` 或 `https://mcp.visuhive.com/assistant/<密钥>` 读写用户在 VisuHive 同步的表格与 Markdown 文档。

- **单向依赖**：仅通过裸包名 `import ... from 'visuhive-mcp'` 引用公共 SDK（`defineTool`、`ToolError`、`AuthError`、`UpstreamError`），自身零第三方运行时依赖（Node ≥ 24）。
- **优雅降级**：依赖账号鉴权（`mcpk_...`）解出的 `accessToken` 与 32 字节 `dataKey`；在无账号服务的本地静态 Token（`sec_...`）模式下自动隐藏记事本工具与记事本批量写入处理器，不报错。
- **用户会话接入教程（以 Google Gemini 为例，含截图）**：见 **[`../docs/gemini-mcp-guide.md`](../docs/gemini-mcp-guide.md)**。
- 接口约定见 [`../docs/mcp-contract.md`](../docs/mcp-contract.md)，机制说明见 [`../docs/agent_mechanism/online_mcp.md`](../docs/agent_mechanism/online_mcp.md)。

## 文件结构

| 文件 | 职责 |
|---|---|
| `index.mjs` | 导出 `createAssistantPlugin(options)`，按请求构造 `ctx.vault` 并注册插件（`namespace: 'assistant'`） |
| `crypto.mjs` | 与桌面 Python `windows/extension/visuhive_account/vh_crypto.py` 逐字节兼容的 AES-256-GCM + zlib 加解密（AAD: `winauto-vault/v1|<accountId>|<key>`） |
| `vault.mjs` | VisuHive 保险箱客户端（`createVaultClient` / `vaultSession` / `VaultError` / `Conflict` / `Unreadable`；含 `listItems` / `recentVersions`（超 100 键分片与旧版 404 优雅降级）/ `versions` / `version` 历史版本读写与 401 自动 `reauth()` 重试） |
| `history.mjs` | 零外部依赖、零跨目录导入的客户端加密增量历史账本（`vh-hist-v1` Checkpoint/Delta、`hist_<id>` 读写与 409 合并重试、Markdown Unified Diff / 表格单元格 Diff、零上下文精确改动行号/行范围提取与自动变更摘要） |
| `secret-access.mjs` | 零外部依赖、零跨目录导入的保密条目临时只读授权账本（`secret_access.json`、`vh-secret-access-v1`、幂等请求合并、严格绑定 `ctx.auth.keyId` 的 5 分钟 TTL 票据校验与一键吊销） |
| `notebook-tools.mjs` | 6 个只读工具（`mode: 'read'`）与两阶段原子批量写入处理器 `notebookBatchHandler`（12 种 `op`） |
| `test/` | `node:test` 单元测试与挂载进 `createMcpGateway` 的端到端 HTTP JSON-RPC 测试 |

## 暴露的工具与批量写操作

### 只读工具（均强制标注 `readOnlyHint: true, destructiveHint: false`）
1. `visuhive_notebook_list(include_archived?, archived_only?)`：默认列出未归档且非保密条目的 `id`、类型、名字、分组与读写权限；支持按需查看或仅列归档箱。
2. `visuhive_notebook_read(id, start_line?, end_line?)`：读取文档或表格（支持按 `id` 或唯一标题查找；允许直接读取非保密已归档项并在头部标注 `[已归档]`；精确点名 `secret` 条目时校验当前 `keyId` 是否持有有效 5 分钟只读票据，无有效票据则零正文泄露并向 `secret_access.json` 幂等发送 AI Desk 授权申请；传 `start_line` / `end_line` 可按文本行或数据行切片）。
3. `visuhive_notebook_search(query, include_archived?, archived_only?)`：大小写不敏感检索非保密文档与表格（默认仅检索活跃项，最多 50 条命中）。
4. `visuhive_notebook_history(id, limit?)`：合并 `hist_<id>` 客户端加密增量账本与 Vault 历史记录，列出统一整数版本号、时间、写入来源与变更摘要（超过 Vault 50 版后仍保留完整早期历史）。
5. `visuhive_notebook_diff(id, from_version, to_version?, context_lines?)`：跨任意两个历史版本（省略 `to_version` 对比 `HEAD`）输出 Markdown Unified Diff 或表格表头/行列单元格 Diff。
6. `visuhive_notebook_recent_changes(limit?, kind?, include_diff?, context_lines?, include_archived?, archived_only?)`：跨所有非保密记事本条目像 `git log -n N -p` 一样一次调用查看最近 `1..50` 次改动，返回总览表（时间、条目、类型、版本区间、精确改动行号/表格行范围、增删统计、修改来源、变更摘要）及可选精简 Diff 详情（单次 Diff 超过 80 行自动截断并提示调用 `visuhive_notebook_diff`）；支持 `kind` / 归档筛选，自动兼容旧版 Vault 404 回退，严格排除 `secret` 条目。

### 统一批量写入（通过公共网关 `visuhive_batch_write` 的 `operations` 提交）
旧的 5 个单步写工具已下线，全部记事本写入统一收口至两阶段 `visuhive_batch_write`：
- **Phase 1（`prepare`）**：读取 `notebook.json` 与相关条目快照并在内存沙箱顺序校验与预演，任一项失败（如找不到项、只读、保密、`plan` 防归档、`old_text` 不唯一、列越界、计划状态非法）整批拒绝且 `vault.write` 调用次数严格为 **0**。
- **Phase 2（`commit`）**：同一条目 `id` 的多次修改归并为单次 `vault.write`；首笔遇到 409 自动整批重试一次，中途遇到 409 对已写既有条目执行补偿回滚，`notebook.json` 撞 409 自动重读最新清单重演（修改清单元数据时严格单调推进 `update_time`）。

支持 12 种 `op`（正文与表格修改均支持可选 `summary` 加密变更摘要，落盘后自动维护 `hist_<id>`）：
- `doc_create`（`title`, `content`, `group?`, `ref_id?`, `summary?`）— 支持同批 `ref_id` 被后续操作直接引用，也支持引用同批 `group_create` 新建的分组
- `doc_write`（`id`, `content`, `summary?`）
- `doc_append`（`id`, `text`, `summary?`）
- `doc_patch`（`id`, `old_text`, `new_text`, `heading?`, `summary?`）— 唯一匹配校验，支持按 Markdown 标题限定章节区间
- `table_update_row`（`id`, `cells`, `row?`, `where?`, `summary?`）— 支持 1-based 列号或表头列名，`plan` 表校验第一列状态
- `table_append_rows`（`id`, `rows`, `summary?`）— 批量追加二维数组行并补齐空列
- `item_archive`（`id`）— 归档文档或普通表格（保留原分组，`plan` 禁止归档，幂等）
- `item_unarchive`（`id`）— 取消归档并恢复至原分组（原分组已删则回退默认分组，幂等）
- `item_move_group`（`id`, `group`）— 移动到目标文件分组（支持分组 id 或标题，禁止非文件分组）
- `item_rename`（`id`, `new_title`）— 重命名条目（非空且不超过 40 字符）
- `group_create`（`title`, `id?`）— 新建自定义分组（支持同批原子联动）
- `item_rollback`（`id`, `target_version`, `summary?`）— 无损回滚至任意指定整数版本作为新版本写回（支持从 `hist_<id>` 还原超过 50 版的早期版本，严格拒绝 `read`/`secret`/删除墓碑）

## 环境变量

| 变量 | 缺省 | 说明 |
|---|---|---|
| `VAULT_ORIGIN` | `http://127.0.0.1:8850` | VisuHive 保险箱上游地址（也可通过 `createAssistantPlugin({ vaultOrigin })` 传入） |
| `AIDESK_PUBLIC_BASE` | `https://visuhive.com/ai-desk` | AI Desk 在线深链基址（生成 `${base}/item/${encodeURIComponent(id)}`；也可通过 `createAssistantPlugin({ aideskPublicBase })` 传入） |
| `VISUHIVE_MCP_ORIGIN` | `https://mcp.visuhive.com` | `local-bridge.mjs` 默认远端网关域名（默认向 `${VISUHIVE_MCP_ORIGIN}/assistant` 发送 `Authorization: Bearer <mcpKey>`，不将密钥拼入 URL） |
| `VISUHIVE_AIDESK_ORIGIN` / `AIDESK_PUBLIC_ORIGIN` | `https://visuhive.com` | `local-bridge.mjs` 文件分块与记事本导出接口的默认 AI Desk 域名 |

## 本地测试

本地开发时将相邻仓库 `visuhive-mcp` 链接至 gitignored 的 `mcp/node_modules/visuhive-mcp`：

```bash
mkdir -p mcp/node_modules
ln -sfn ../../../visuhive-mcp mcp/node_modules/visuhive-mcp
node --test mcp/test/*.test.mjs
```

设置了 `WINAUTO_PYTHON`（或 Windows 下存在 `%LOCALAPPDATA%\WinAuto\venv\Scripts\python.exe`）时，`crypto.test.mjs` 会自动运行与 Python `vh_crypto.py` 的双向加解密互验测试。

## 安全模型与许可说明

- **加密边界与工具门阀**：在线 MCP 插件使用 VisuHive Account 下发的服务端托管 `dataKey` 在内存加解密，并以 AES-256-GCM 密文读写 VisuHive Vault（**服务端托管密钥的落盘加密 / Server-Managed Encryption at Rest**）；记事本条目 `write` / `read` / `secret` 属于 AI 工具层访问门阀。
- **许可**：本目录代码采用根目录 [`LICENSE`](../LICENSE) 的 **MIT License**。
