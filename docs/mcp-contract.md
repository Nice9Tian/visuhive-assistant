# 在线 MCP × VisuHive 记事本：接口约定（三方共用，改动先改这里）

目标（用户 2026-12-01）：Gemini 等大模型应用通过在线 MCP 读写 VisuHive 里同步的 AI 记事本；
内容要有 Git 式历史，能撤销某一次改动；每篇文档/表格有属性：读写（缺省）、只读、保密。
统一网关与公共 SDK 托管在独立仓库 `Nice9Tian/visuhive-mcp`，个人端 AI 记事本插件位于本仓库 `mcp/`（原 `mcp_service/` 已迁移整合），服务器自动拉取并挂载运行。

已验证（2026-12-01，2026-12-13 切流至独立子域名）：Gemini 能连 `https://mcp.visuhive.com/...`（旧路径 `https://visuhive.com/mcp/*` 已下线返回 `410 Gone`）的自定义 MCP（Streamable HTTP，
无状态 JSON 回复，不带认证），initialize → notifications/initialized → tools/list → tools/call 都通。
它还会 HEAD/GET 同一地址（回 405 即可）、探 `/.well-known/oauth-protected-resource/...`（找不到就当无认证）。
所以认证用「地址里带密钥」：`https://mcp.visuhive.com/<密钥>`（或分路由 `https://mcp.visuhive.com/assistant/<密钥>`）。

## 1. 账号服务（VisuHive account/）

### MCP 密钥
- 存法：`logins` 一行 `kind='mcp'`（`device_name` = 用户起的名字），`login_credentials` 一行 `kind='mcp-key'`，
  有效期 90 天，不轮换。每个账号最多 10 把有效的。另建表 `mcp_key_usage(login_id PK, last_used_at)`（只加表）。
- 改密码选「退出已登录设备」、删账号、单独撤销，都通过撤销这个 login 生效。
- 网站接口（同其它网站接口：cookie 会话 + Origin + CSRF）：
  - `GET /api/account/mcp/keys` → `{ keys: [{ id, name, createdAt, expiresAt, lastUsedAt|null }] }`（id = loginId，只列有效的）
  - `POST /api/account/mcp/keys` `{ name, password?, requestId }` → `{ key: {id,name,createdAt,expiresAt}, secret: "mcpk_…", url }`
    账号设过密码的必须带对 `password`。`url` = `${MCP_PUBLIC_BASE}${secret}`，`MCP_PUBLIC_BASE` 缺省 `https://mcp.visuhive.com/`。secret 只在这一次回。
  - `POST /api/account/mcp/keys/revoke` `{ id }` → `{}`
- 内部接口（给 MCP 服务用）：`POST /api/account/internal/mcp/resolve`
  - 要求请求头 `x-visuhive-internal: <内部密钥>`（`ACCOUNT_INTERNAL_SECRET_FILE` 读，32 字节以上的文件，比较用 timingSafeEqual），
    并且**没有** `x-real-ip` 头（nginx 转来的公网请求都有；另外 nginx 对 `/api/account/internal/` 直接回 404）。没配密钥文件就整个 404。
  - 请求 `{ secret }` → 200 `{ account:{id,name}, keyId, keyName, accessToken, accessExpiresAt, dataKey:{ keyId, key } }`
    （accessToken：给这个 mcp login 新签一张 2 分钟的 `access` 凭证；key 是 base64url 的 32 字节数据钥匙）；无效/过期/撤销 → 401。顺手记 last_used_at。
- `GET /api/account/notebook/me` 认 `notebook` 和 `mcp` 两种登录，回包加 `kind`、`deviceName`。`/notebook/data-key` 仍只认 `notebook`。
- `internal.mjs` 给文档服务的核对，`mcp` 和 `notebook` 一样拒收。

## 2. 保险箱（VisuHive vault/）

- 认人：`/notebook/me` 回的 `kind` 是 notebook 或 mcp 都收；记下写入者 `writer = { kind, loginId, name: deviceName }`。
- 历史：每次写（PUT、DELETE）都把这一版存进 `item_versions(account_id, key, version, data, size, updated_at, deleted, writer_kind, writer_login, writer_name)`；
  每条只留最新 50 版。现有 `items` 行也加 writer 三列（ALTER 加列，旧行为空）。
- `GET /api/vault/items`（可选 `?ifHead=<seq>`）→ `{ changed, head, items: [{ key, version, seq, size, updatedAt, deleted, writer }] }`（纯只读元数据列表，不含 `data`）。
- `GET /api/vault/versions`（`?limit=1..500`，可选 `&keys=k1,k2,...` 或 `&key=...`）→ `{ versions: [{ key, version, size, updatedAt, deleted, writer }] }`（跨条目最近版本元数据列表，按 `updatedAt DESC, version DESC, key ASC` 排序，不含 `data`；客户端在旧版 Vault 返回 404 时自动回退到 `GET /api/vault/items` + 按 `updatedAt` 降序剪枝拉取 `GET /api/vault/items/<key>/versions`）。
- `GET /api/vault/items/<key>/versions` → `{ versions: [{ version, size, updatedAt, deleted, writer:{kind,loginId,name}|null }] }`，新的在前。
- `GET /api/vault/items/<key>/versions/<n>` → `{ item: { key, version, updatedAt, deleted, writer, data|null } }`；没有（被裁掉）→ 404 `no-version`。
- 撤销 = 客户端取旧版、当新版本写回去（历史本身不改，撤销也能再撤销）。

## 3. 清单里的属性与归档状态

- `notebook.json` 的 `items[]` 加 `access`：`"write"`（读写，缺省，没写就是它）、`"read"`（只读）、`"secret"`（保密）。
  两台合并时和 title 一样取较新的一边。约束对象是**大模型**（在线 MCP 和本机 Agent 的工具、系统提示），用户自己在界面上照常编辑：
  - secret：不列出、不搜索、不查历史、不对比 Diff、所有写操作一律拒绝；本机 Agent 系统提示里的清单也不出现。在线 MCP 仅允许精确点名 `visuhive_notebook_read(id)`（精确 `id` 或唯一精确标题）触发限时只读审批门阀：
    - 未获批时绝不读取或返回正文，向 Vault 加密伴随账本 `secret_access.json`（使用账号 `dataKey` + `AAD = winauto-vault/v1|<accountId>|secret_access.json`，绝不写入 `notebook.json`）按 `(itemId, ctx.auth.keyId)` 幂等写入/刷新 `pending` 申请（`keyId` 缺失时 Fail-Closed 直接拒绝，绝不误绑 `dataKey.keyId`）；
    - 用户在 AI Desk Web 批准后签发严格绑定 `(itemId, keyId, expiresAt = now + 5 min)` 的 5 分钟限时只读票据（支持 `start_line`/`end_line` 分片多次只读，支持一键「立即锁回」置为 `revoked`）；票据生效期间 `list`/`search`/`history`/`diff` 与 `visuhive_batch_write` 全部 12 种写操作依然 100% 隐藏或硬拒。
  - read：能列能读，写一律拒绝（「这一项是只读的」）。
  - write：都行。
- `notebook.json` 的 `items[]` 加归档状态字段：`archived?: boolean`（缺省或 `false` 为活跃项；仅 `true` 时写入清单）与 `archived_at?: string`（归档时的 ISO-8601 时间戳；取消归档时移除）。
  - 归档**严禁**写入 `deleted` 删除墓碑，底层密文、本地文件与 `item_versions` 历史版本保持原样；同时保留原 `group`，取消归档时恢复回原分组（原自定义分组若已被删除，回退至 `doc` / `sheet`）。
  - 内置核心单例计划表 `id === "plan"`（或 `kind === "plan"`）三端统一禁止归档。
- 跨端 `update_time` 兼容与单调推进：
  - Python 桌面端 `parse_update_time` 同时兼容带 `Z`、带 `±HH:MM` 偏移量及历史无时区本地字符串（无时区按本机时区补齐再转 UTC aware `datetime`），`current_update_time()` 输出带时区的 ISO-8601 字符串。
  - Node 端（在线 MCP 与 AI Desk BFF）凡修改 `notebook.json` 清单元数据（归档、取消归档、移动分组、重命名、新建分组），将 `manifest.update_time` 严格单调推进（若原时间 >= `Date.now()` 则取 `原时间 + 1000ms` 的 ISO 字符串）。

## 4. 加密格式（Python vh_crypto 已有，Node 版要逐字节兼容到能互解）

`data` = JSON 文本 `{"v":1,"alg":"A256GCM","kid":<钥匙编号>,"z":1,"iv":<12字节 b64url 无填充>,"ct":<密文+16字节tag b64url 无填充>}`；
明文 = 内容 JSON（键排序、`(",",":")` 分隔、非 ASCII 原样）→ zlib 压缩（z=1）；AAD = `winauto-vault/v1|<账号编号>|<键>`。
内容：表 `{"cols":[...],"rows":[[...]]}`；文档 `{"text":"..."}`；清单 = notebook.json 的结构（update_time/items/groups/deleted/deleted_groups）。

## 5. 在线 MCP 插件（`visuhive-assistant/mcp/`，单向引用 `visuhive-mcp`，Node ≥24）

- 公共网关由 `Nice9Tian/visuhive-mcp` 提供（Streamable HTTP、路由 `/<token>` / `/assistant/<token>` / `/studio/<token>`、账号/静态 Token 鉴权、限流 120/min、日志脱敏、`visuhive_batch_write` 两阶段引擎）；本仓库 `mcp/` 仅导出 `createAssistantPlugin(options)` 供网关挂载（`namespace: 'assistant'`）。
- 环境变量：`VAULT_ORIGIN`（缺省 `http://127.0.0.1:8850`）；网关侧另有 `MCP_PORT`（8862）、`MCP_HOST`（127.0.0.1）、`ACCOUNT_ORIGIN`（http://127.0.0.1:8790）、`MCP_INTERNAL_SECRET_FILE`、`ASSISTANT_PLUGIN_MODULE`。
- 认人：网关拿 `mcpk_...` 调内部 resolve（结果缓存到 accessToken 过期前 20 秒），经 `ctx.auth` 传给插件构造 `vaultSession`（401 自动触发 `ctx.auth.reauth()` 重试一次）；纯本地静态 `sec_...` Token 模式下记事本工具与批量处理器自动隐藏。
- 只读工具（均由 `defineTool({ mode: 'read' })` 强制输出 `readOnlyHint: true, destructiveHint: false`）：
  - `visuhive_notebook_list(include_archived?, archived_only?)`（默认仅列活跃未归档项；支持按需查看或仅看归档箱，已归档项标注 `[已归档]` 及原分组）
  - `visuhive_notebook_read(id, start_line?, end_line?)`（按 `id` 或唯一标题读取，允许直接读取非 `secret` 的已归档条目并在头部标注 `[已归档]`）
  - `visuhive_notebook_search(query, include_archived?, archived_only?)`（默认仅检索活跃未归档项）
  - `visuhive_notebook_history(id, limit?)`（合并 `hist_<id>` 增量账本与 Vault 历史，列出单条目整数版本号、时间、写入来源与加密变更摘要）
  - `visuhive_notebook_diff(id, from_version, to_version?, context_lines?)`（对比单条目任意两版内容差异，省略 `to_version` 对比 HEAD）
  - `visuhive_notebook_recent_changes(limit?, kind?, include_diff?, context_lines?, include_archived?, archived_only?)`（类似 `git log -n N -p` / `--stat`，一次调用跨所有非保密记事本条目拉取最近 N 次改动，返回时间、条目、版本区间、零上下文精确改动行号/表格行范围、增删统计、修改来源、变更摘要及可选精简 Diff 片段；单次 Diff 超过 80 行自动截断；严格排除 `secret` 条目）
- 写入统一收口至公共网关暴露的 `visuhive_batch_write({ operations })`（旧的 5 个单步写工具已下线），由 `notebookBatchHandler` 注册 11 种 `op`：
  - 内容操作：`doc_create(title, content, group?, ref_id?)`、`doc_write(id, content)`、`doc_append(id, text)`、`doc_patch(id, old_text, new_text, heading?)`、`table_update_row(id, cells, row?, where?)`、`table_append_rows(id, rows)`。
  - 目录与清单元数据操作：`item_archive(id)`、`item_unarchive(id)`、`item_move_group(id, group)`、`item_rename(id, new_title)`、`group_create(title, id?)`（支持同批次先建分组再移入或新建文档；严守 `plan` 防归档及 `read`/`secret` 权限硬拦截；写入清单时单调推进 `update_time`）。
  Phase 1 全量快照预演校验（任一项失败整批零落盘）；Phase 2 按条目 `id` 归并单次带 `baseVersion` 写入（首笔 409 自动整批重试一次，中途 409 补偿回滚已写既有条目；清单写撞 409 自动重读并重试）。

## 6. 桌面（Win_Auto）

- 清单 `access` 与 `archived` / `archived_at` 字段：读本机/合并/同步都保留；侧边栏右键「属性」→ 读写 / 只读 / 保密，侧边栏项上有标记；侧边栏常规分组默认隐藏已归档条目并在末尾提供独立的「归档箱」折叠分组，右键菜单支持「归档」（`plan` 除外）与「取消归档（恢复至原分组）」。
- 本机 Agent 工具（notebook_* / table_* / doc_* / 组件 Notebook）和 ai_voice 系统提示里的清单照第 3 节约束，默认排除已归档条目。
- 历史：侧边栏右键「历史版本…」（登录了才有）：列 vault 的版本（时间、谁改的：这台电脑 / 别的设备名 / 在线 MCP·密钥名），
  选一版看内容，「恢复到这一版」= 当新版本写回（经同步引擎）。`visuhive_account` 加 `visuhive_versions(key)`、`visuhive_version(key, version)`、`visuhive_restore(key, version)`。
