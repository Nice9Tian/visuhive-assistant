# AI Desk Web（`web/`）

公网多租户 AI Desk：零第三方运行时依赖的 Node 24 同域 BFF（`web/server/`）+ 手机优先 React 19 + TypeScript + Vite 前端（`web/app/`，构建至 `web/dist/`）。

## 目录结构

| 路径 | 职责 |
|---|---|
| `web/server/` | 原生 Node 24 BFF（直接复用根目录 `mcp/crypto.mjs` 与 `assistant/src/protocol/index.ts`，零外部运行时依赖） |
| `web/app/` | 手机优先前端应用（`base: '/ai-desk/'`，底栏「空间 / 助手」，查看与编辑是空间子页面，完整表格渲染、离线 KaTeX Markdown、纯文本 CSV/Markdown 编辑） |
| `web/test/` | BFF 单元测试（`server.test.mjs`）与 Playwright `320px` / `390px` 手机视口真实浏览器 E2E 测试（`e2e.test.mjs`） |

## 生产构建与启动

### 1. 构建前端静态产物（输出至 `web/dist/`）

```bash
npm --prefix assistant ci
npm --prefix web ci
npm --prefix web run build
```

部署时将 `web/dist/` 内容同步至 nginx 静态目录（如 `/opt/visuhive-aidesk/web/ai-desk/`）；所有资源与 KaTeX 字体均离线打包在 `/ai-desk/assets/*`，零外部 CDN 请求。

### 2. 启动 Node 24 BFF（无需安装 `web/node_modules` 或任何 devDependencies）

```bash
ACCOUNT_INTERNAL_SECRET_FILE=/etc/visuhive/internal.secret \
AIDESK_LISTEN_HOST=127.0.0.1 \
AIDESK_LISTEN_PORT=8865 \
VISUHIVE_ACCOUNT_URL=http://127.0.0.1:8790 \
VISUHIVE_VAULT_URL=http://127.0.0.1:8850 \
AIDESK_ALLOWED_ORIGINS=https://visuhive.com \
node web/server/index.mjs
```

查看全部环境变量帮助：`node web/server/index.mjs --help`（`web/server/server.mjs` 为等价入口别名）。

## 本地开发与测试

```bash
npm --prefix web run typecheck
npm --prefix web run build
npm --prefix web test              # 运行 BFF 单测 + Playwright 390×844 E2E
```

测试脚本默认自动探测 `CHROME_BIN` / `WINAUTO_TEST_CHROME` / `/usr/bin/google-chrome`，无需额外下载浏览器二进制。

## 空间和助手

- 空间默认显示记事本；排序菜单内有筛选、账号与刷新。文件夹「＋」直接在该组创建笔记；更多菜单创建表格或固定列表头的计划表。`POST /api/ai-desk/items` 接受 `{kind, group, title}`，由服务端分配 ID，先写加密空内容及历史，再 CAS 发布清单，重试时重查目标与重名。跨键写入不是事务：发布失败可能留下未引用的加密空条目，不无条件删除，也不覆盖并发修改。`PATCH /api/ai-desk/groups` 使用旧名称校验重命名。
- 助手的 CLI、模型、思考强度用 Runner 上报的实际 route ID 选择。只过滤新选择，不重写旧对话和计划任务；未上报档位不生成新路由。默认是 OpenCode DeepSeek V4 Flash 高强度。未授权或被禁用的路由灰显；仅在当前 CLI 为 agy 时，输入栏和设置才展示 Gemini 额度。运行器上报实际来源时随消息保存，旧消息缺失的信息显示为未记录。
- 临时锁使用 `POST .../assistant/messages` 的 `secret: true, oneShot: true`，不启用 `includeSecret`。普通 SSE 和分页仍只发占位。`POST .../assistant/preview` 用 CSRF、登录会话与内存凭证查询本轮回复（`hide: true` 撤销），自发送起最多 5 分钟，不续期。浏览器不持久化凭证，退出页面、锁回或后台时清除。预览依赖同一个 BFF 进程，重启或跨实例未命中时关闭预览，不回退到全局私密查询。
- 单轮任务仍使用内部 Runner、新 CLI 会话和本轮附件授权，但只传普通历史、普通板与当前输入，不授权私密历史回查、不写两种板。全局私密模式保留独立的历史与私密板权限。

## Assistant 分片与 ShareBoard

`/api/ai-desk/assistant/*` 的查询串或 JSON 可选 `agentId`（缺省 `cloud-main`，两处同时指定须一致）。浏览器写入沿用 Cookie + CSRF，Runner 沿用 MCP Bearer。首次访问默认助手自动复制旧会话和态势板，保留两个旧键作为只读备份。默认日程仍使用 `assistant_schedules.json`，其他助手使用 `assistant_schedules_<agentId>.json`。

- `GET /api/ai-desk/assistant/board` 返回 `board`（`text`、旧别名 `content`、Vault `version`、修改信息）。`PUT` 接受 `{ text, summary?, ifVersion? }`，也接受 `content`。新编辑最多 4000 字符；迁移和恢复不截断旧板。版本冲突返回 409。
- `GET /api/ai-desk/assistant/board/history` 返回 `{ ok, version, ledger }`，`ledger` 是 `hist_assistant_shareboard_<agentId>` 的 `vh-hist-v1` 账本。`POST /api/ai-desk/assistant/board/restore` 传 `{ version, ifVersion?, summary? }`，将历史正文作为新版本写回。
- Runner 在回复末尾独立输出 `<board_update summary="简短原因">完整正文</board_update>`（可省略属性）。`poll` 下发的 `boardExternalChanges` 在热续聊时也注入当前输入之前。只有成功完结才确认已下发版本；若生成期间又有外部修改，则保留外部版本，`complete` 返回 `boardSkipped: "board-conflict"`，下轮再次通知。

## 安全模型与许可说明

- **加密与上游依赖**：AI Desk BFF 通过认证会话从 VisuHive Account 获取服务端托管的 `dataKey` 在内存中加解密，并以 AES-256-GCM 密文存取于 VisuHive Vault（**服务端托管密钥的落盘加密 / Server-Managed Encryption at Rest**，非客户端零知识方案）。自托管时需配置兼容的 `VISUHIVE_ACCOUNT_URL`、`VISUHIVE_VAULT_URL`、`AIDESK_PUBLIC_ORIGIN` 与 `AIDESK_ALLOWED_ORIGINS`。
- **许可**：本目录代码采用根目录 [`LICENSE`](../LICENSE) 的 **MIT License**。
