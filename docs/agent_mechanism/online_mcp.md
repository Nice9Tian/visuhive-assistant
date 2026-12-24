# 在线 MCP（`https://mcp.visuhive.com/`）

代码：`mcp/`（原 `mcp_service/` 已迁移为 `visuhive-mcp` 个人端插件，单向引用 `visuhive-mcp` 公共 SDK，README 写了环境变量与本地测试）。三方接口约定：`../mcp-contract.md`。用户侧会话连接图文教程（以 Gemini 为例）：[`../gemini-mcp-guide.md`](../gemini-mcp-guide.md)。

和 `mcp_tools.md` 里的本机 MCP 是两条路：本机那条走桌面后台的 `POST /mcp` 和门阀 `authorize()`；在线这条不经过用户电脑，
经 `visuhive-mcp` 统一网关与本仓 `mcp/` 插件直接读写保险箱里已同步的记事本，所以用户电脑关着也能用，但只看得到同步上去的内容。

## 一次请求

```
大模型应用 ── POST https://mcp.visuhive.com/[assistant/]<密钥> ──► visuhive-mcp 网关
                                                                     │ 1. 每把密钥每分钟限次
                                                                     │ 2. 密钥 → 账号服务 internal/mcp/resolve → 账号、2 分钟访问凭证、数据钥匙（缓存到过期前 20 秒）
                                                                     │ 3. 个人端插件 mcp/ 按工具读写保险箱 /api/vault/items/<键>（Bearer 访问凭证），插件内加密解密
                                                                     ▼
                                                              JSON-RPC 回复（无状态，只回 JSON）
```

- 密钥只在地址里：Gemini 桌面应用的自定义 MCP 不带认证头，所以认证就是这把 `mcpk_…`。错的、过期的、撤销的回 HTTP 401。
- 保险箱说访问凭证失效（别处刚撤销、刚过期）时扔掉缓存重认一次；密钥也失效了就 401。
- `GET`/`HEAD` 回 405；全是通知的请求回 202；批量请求逐条回。`initialize` 照回客户端给的协议版本。

## 工具与属性

| 工具 | 注解 | 做什么 |
|---|---|---|
| `visuhive_notebook_list` | `readOnlyHint: true, destructiveHint: false` | 列 id、类型、名字、分组、读写/只读 |
| `visuhive_notebook_read(id, start_line?, end_line?)` | `readOnlyHint: true, destructiveHint: false` | 文档给原文（支持按行切片）；表格给 Markdown 表格（第一列为 1-based 行号、列名前标列号，支持按行区间过滤） |
| `visuhive_notebook_search(query)` | `readOnlyHint: true, destructiveHint: false` | 搜名字和内容，回第几行（表格加第几列） |
| `visuhive_batch_write({ operations })` | `readOnlyHint: false, destructiveHint: true` | 统一两阶段批量写入（替代旧的 5 个单步写工具），支持 `doc_create` / `doc_write` / `doc_append` / `doc_patch` / `table_update_row` / `table_append_rows` |

日志里 Gemini 后台同步只发 `tools/list`，关联应用和对话里真用到它时才发 `initialize`；推测工具说明在关联时存下，改了说明要删掉应用重加才算数（未证实）。
2026-12-02 试过把说明改成「问到用户自己的信息，即使没提记事本也先查这里，查不到再去日历、邮件、Drive」，并写进 `serverInfo.description`：
重加以后，连点名这个应用的问题 Gemini 都回「身为一个语言模型，我没办法提供这方面的帮助」，服务器上没有一条 `tools/call`。已退回现在这版（推测被 Gemini 当成提示注入拦了，未证实）。
Gemini 网页版（2026-12-02 实测，看服务器日志里有没有 `tools/call`）：
- 一句话里**写出应用名**（「Visuhive Notebook」）或 @ 它，这一轮才会接入这个应用；只说「我单词本里有没有…」「今天该做什么」不会接入。
  工具说明、`initialize` 的 instructions、「给 Gemini 的指令」、Gemini 技能（skill，连 @ 技能）都绕不过这一层：模型知道该查哪，但会回「当前会话未接入，请 @Visuhive Notebook」。
- 默认的 Hydrogen（日常帮助）即使点名也拒答（「身为一个语言模型…」），没有 `tools/call`；Carbon 点名能正常列、读、答对。
- 任务模式不点名时会去 Google Drive 找，不走这个应用。
改说明前后可在 Gemini 网页版跑冒烟测试，并看服务器日志里有没有 `tools/call`。


清单每项的 `access`：`secret` 当它不存在（列表、读、写、搜索都看不到，内容也不去取）；`read` 能列能读，写回「只读」；
`write` 或没写都能读写；认不得的值按只读算。

## 写入

- 全部记事本写入统一经 `visuhive_batch_write` 的两阶段事务执行：
  - Phase 1（`prepare`）：拉取清单与相关条目快照并在内存沙箱顺序校验与预演，任一项失败（越界、只读、保密、`old_text` 不唯一等）整批零写入拒绝。
  - Phase 2（`commit`）：同一条目 `id` 的多次变更归并成单次带 `baseVersion` 写入；首笔遇 409 自动整批重试一次，中途遇 409 对已写既有条目执行补偿回滚。
- 解不开的一项（另一把钥匙、内容损坏）读报错，写也不做，免得盖掉用户的内容。
- `doc_create`：id 是 `doc_` 加 6 位十六进制（支持 `ref_id` 同批被后续操作引用）；先写文档本身，最后往清单 `items` 末尾追加 `{id, kind:"doc", title, group, access:"write"}`。
  清单的 `update_time` 和其它内容原样保留：合并时标题以较新的一边为准，在线新建不该让云端清单显得比桌面上的新。
- 保险箱每次写都会留历史版本，写入者记成这把密钥，桌面「历史版本…」里看得到、能恢复。
