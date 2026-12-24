# 会话连接 AI 记事本在线 MCP 教程（以 Google Gemini 为例）

通过在线 MCP，即使你的桌面端电脑关机，也可以在 **Google Gemini**、ChatGPT 等云端会话中直接检索、阅读或批量修改已同步到 VisuHive 保险箱的 **AI 记事本**（Markdown 文档与计划表格），且每一次在线修改都会在保险箱保留历史版本，回到桌面端右键 **「历史版本…」** 即可查看与一键恢复。

---

## 一、获取 MCP 接入链接

1. 登录 VisuHive 账号管理页面，在 **在线 MCP 密钥** 区域创建一把新密钥（有效期 90 天，仅创建时显示一次完整链接）。
2. 新生成的链接默认采用统一网关域名 `https://mcp.visuhive.com/`，你可按场景选用以下两种路由（将 `mcpk_your_token_here` 替换为你的实际密钥）：

| 接入链接格式 | 暴露的工具范围 | 适用场景 |
| --- | --- | --- |
| `https://mcp.visuhive.com/assistant/mcpk_your_token_here` | AI 记事本只读查询（`list` / `read` / `search`）、两阶段原子批量写入（`visuhive_batch_write`）及已授权的 `github_*` 工具 | **个人日常记事推荐**：专注记事本与代码仓，工具列表更精简 |
| `https://mcp.visuhive.com/mcpk_your_token_here` | 上述全部工具 + Studio 协作工作区工具（若账号已获授权） | 同一连接器需同时操作 AI 记事本与 Studio 工作区时使用 |

> **旧链接迁移提示**：早期 `https://visuhive.com/mcp/...` 旧入口已正式下线（返回 `410 Gone`），且 Gemini 自定义应用不支持原地修改网址。若你此前关联过旧网址的连接器，请在「关联应用」中将其删除后按下方步骤用新域名重新关联（同一把未过期的 `mcpk_...` 密钥可直接换上 `https://mcp.visuhive.com/` 前缀继续使用）。

---

## 二、在 Gemini 中关联自定义 MCP 应用

### 第 1 步：进入「关联应用」并点击「+ 自定义」

打开并登录 `https://gemini.google.com/`，在左侧边栏点击 **更多 → 自定义 → 关联应用**（`https://gemini.google.com/customize/connectors`），点击右上角的 **`+ 自定义`**：

![在 Gemini 关联应用页点击自定义](./images/gemini-1-connectors.png)

### 第 2 步：填入 MCP 服务器网址并确认关联

在弹出的 **「连接到 MCP 服务器」** 窗口中，填入你的 `https://mcp.visuhive.com/...` 完整接入链接（截图中以占位域名示意），点击 **「下一步」**：

![填入 MCP 服务器网址](./images/gemini-2-enter-url.png)

勾选安全与隐私风险确认框并点击 **「关联」**。Gemini 同步工具清单后会弹出保存窗口（默认名称为 **`Visuhive Mcp`**，你也可以按习惯改为 `Visuhive Notebook` 等），点击关联保存。

### 第 3 步（强烈推荐）：将「只读」操作设为「始终允许」

服务端已为 `visuhive_notebook_list`、`visuhive_notebook_read`、`visuhive_notebook_search` 等所有查询工具显式声明 `readOnlyHint: true, destructiveHint: false`，并将所有记事本修改收口至单一的 `visuhive_batch_write` 工具。因此 Gemini 会自动将操作分为 **「只读」** 与 **「写入/删除」** 两组：

1. 在「自定义应用」列表中点开刚保存的 **`Visuhive Mcp`**；
2. 在 **「可执行的操作」** 下，将 **「只读」** 右侧的权限下拉框改为 **「始终允许」**（查笔记、搜单词、看计划表时不再每次弹窗打断）；
3. 将 **「写入/删除」** 保留为 **「始终询问」**——即使一句话里同时新建文档、局部修改多处段落、追加多行表格，也会合并为单次 `VisuHive Batch Write` 确认弹窗，校验全部通过才会原子落盘。

![将只读操作设为始终允许](./images/gemini-3-permissions.png)

---

## 三、在 Gemini 对话中连接并使用（三条关键规则）

新建对话调用记事本前，请务必注意以下 Gemini 客户端机制：

1. **必须先 `@连接器名称` 才会加载工具**：在输入框键入 `@`（如 `@Visuhive`），从弹出的关联应用列表中点选 **`Visuhive Mcp`**（或你自定义的应用名）生成应用标签后再输入问题。只问「今天待办有什么」而不 `@` 连接器时，当前轮次不会挂载 MCP 工具。
2. **模型请切换为 `Carbon`**：点击输入框右下角模型选择器切换至 **`Carbon`**（默认的轻量模型 `Hydrogen` 即使 `@` 点名也可能直接回复“身为一个语言模型无法提供帮助”而不发起 `tools/call`）。
3. **保持在「对话」模式**：请使用底部的 **「对话」** 模式，不要切换到「任务」模式（任务模式未命中内置插件时常会转去检索 Google Drive）。

![选择 Carbon 模型并通过 @ 挂载连接器](./images/gemini-4-chat-mention.png)

### 记事本会话提示词示例

- **检索与阅读笔记（只读）**：
  ```text
  @Visuhive Mcp 帮我查一下记事本里的计划表格和「进行中项目.md」，看看本周还有哪些待办事项。
  ```
- **跨文档 + 跨表格单次事务更新（写入，仅触发一次确认）**：
  ```text
  @Visuhive Mcp 请把计划表格第 8 行状态改为「已完成」，并在「进行中项目.md」末尾追加一条今天的上线记录。
  ```

> **隐私与只读保护**：在桌面端侧边栏右键任意文档或表格选择 **「属性」**：设为 **「保密」** 的条目对在线 MCP 完全隐身（不列出、不可读、不可搜、不可写）；设为 **「只读」** 的条目允许 Gemini 查阅但拒绝任何写入修改。
