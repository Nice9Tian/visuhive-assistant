# VisuHive Assistant / WinAuto（AI Desk）

个人 AI 桌面工作台与多端同步记事本：覆盖跨端公共核心层、公网多租户 Web 版（`https://visuhive.com/ai-desk/`）、Windows 桌面端（Rust/Tauri 壳 + Python 后台 + 扩展体系）、个人端在线 MCP 插件及自托管出站运行器。

## 顶层目录（五层架构）

| 目录 | 内容 |
|---|---|
| `assistant/` | 跨端 TypeScript 公共核心包（协议类型与路由、RFC 4180 CSV / 文档纯文本编解码、安全离线 Markdown + KaTeX 渲染） |
| `web/` | 公网多租户 AI Desk 网页版（同域 BFF + 响应式前端，挂载于 `https://visuhive.com/ai-desk/`） |
| `windows/` | Windows 桌面端完整工程：`shell/`（Tauri 壳）、`backend/`（Python 后台）、`web/`（桌面界面）、`extension/`（扩展体系）、`theme/`、`wallpaper/`、`devserver/`、`task/`、`scripts/`、`tools/`、`archive/` 及桌面共享 Python 模块 |
| `mcp/` | 个人端 AI 记事本在线 MCP 插件（**固定位于仓库根目录**，供 `visuhive-mcp` 统一网关稀疏拉取并挂载）。架构见 `mcp/README.md`，会话接入教程见 `docs/gemini-mcp-guide.md` |
| `runner/` | 出站运行器（Linux / Python）：多 CLI 助手、计划任务、上下文压缩及本地源云盘守护进程。配置、部署和联调见 [runner/README.md](runner/README.md) |
| `docs/` | 产品目的、用户工作流、架构、开发指南、术语表、Agent 机制与接口契约 |

## 从哪开始

- 想知道它是什么、给谁用：`docs/product_purpose.md`
- 想知道用户怎么用：`docs/user-workflow.md`
- 想把 AI 记事本连进 Gemini 等云端会话（图文教程）：`docs/gemini-mcp-guide.md`
- 要改代码：先读 `docs/developer_guide.md`，再按改动范围读它指的文件
- 术语：`docs/glossary.md`

## 开发与测试

```bash
# 1. 跨端公共层（assistant/）
npm --prefix assistant run typecheck
npm --prefix assistant test

# 2. 在线 MCP 插件（mcp/）
for f in mcp/*.mjs; do node --check "$f"; done
node --test mcp/test/*.test.mjs

# 3. Windows 桌面端（windows/）
python windows/backend/server.py                           # 只改桌面前端或 Python 时直接启后台
python -m unittest discover -s windows/backend -p "test_*.py"
node windows/devserver/run_browser_tests.mjs

# 4. Web 服务与出站运行器（Linux / 非 root，Node.js 24+、Python 3.10+）
npm --prefix assistant ci --prefer-offline && npm --prefix web ci --prefer-offline
npm --prefix web run test:server
python3 -m unittest discover -s runner/test -p "test_*.py"
node --test runner/test/*.e2e.test.mjs
```

带壳调试、隔离测试实例、打包重装见 `windows/shell/README.md` 和 `windows/shell/ISOLATED_TESTING.md`。测试基线见 `docs/developer_guide.md`「验证」。

## 分支

`main` 开发；`release` 是安装版每次启动拉的分支，只挑验证过的提交。

## 安全与加密模型（Security & Encryption Boundaries）

- **服务端托管密钥的落盘加密（Server-Managed Encryption at Rest）**：账号数据密钥（`dataKey`）由 VisuHive Account 服务生成与托管，经已认证会话下发（支持用户重置密码后恢复云端数据）。AI Desk BFF（`web/server/`）、在线 MCP 网关（`mcp/`）及已登录的桌面同步客户端在内存中解密数据，并以 AES-256-GCM 密文落盘存储于 VisuHive Vault。该架构属于服务端托管密钥的落盘加密，**并非**客户端独占密钥的零知识 E2EE（not client-only zero-knowledge E2EE）。
- **AI 工具层访问门阀（AI Tool-Layer Access Gate）**：记事本条目标签（`write` / `read` / `secret`）与桌面窗口/授权目录标签（`windows/backend/access_control.py`）用于约束大模型 / MCP 工具的访问边界并限制提示词注入影响范围；它们属于应用层 AI 护栏，而非操作系统级文件系统 ACL。
- **上游服务依赖与端点配置（Upstream Service Dependencies）**：自托管 `web/`（AI Desk BFF）或 `mcp/` 需配合兼容接口的 VisuHive Account（`/api/account/...`）与 VisuHive Vault（`/api/vault/...`）上游服务；所有服务端点均可通过环境变量覆盖，包括 `VISUHIVE_ACCOUNT_URL`、`VISUHIVE_VAULT_URL`、`VAULT_ORIGIN`、`AIDESK_PUBLIC_ORIGIN`、`AIDESK_ALLOWED_ORIGINS`、`WINAUTO_VISUHIVE_ORIGIN`（或 `VISUHIVE_ORIGIN`）、`VISUHIVE_MCP_ORIGIN`、`WINAUTO_REPO_URL`。

## 开源许可与第三方依赖合规说明（License & Third-Party Dependencies）

- 本仓库源代码采用 **[MIT License](LICENSE)** 许可；`windows/extension/clock/icons/` 下的时区 Emoji 图标素材来自 Microsoft Fluent Emoji（MIT License）。
- `pygame`（LGPL-2.1）与 `imageio-ffmpeg`（BSD-2-Clause，在 `windows/extension/video/video_toolkits.py` 中以独立 CLI 子进程方式调用 `ffmpeg`）仅声明于 `windows/requirements.txt`，在用户首次运行时由 `pip` 动态安装至本机 Python 虚拟环境，既未静态链接，也未打包进本仓库或 Tauri 桌面壳安装包。
