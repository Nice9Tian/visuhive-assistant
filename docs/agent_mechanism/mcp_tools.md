# MCP 工具、组件与状态摘要

代码：`extension/mcp/main.py`（注册表、门阀入口、`POST /mcp`）、`stdio_bridge.py`（CLI 的桥）、`backend/registry.py`（组件状态摘要）。

## 注册

扩展在 `extension.ini` 写 `requires = mcp`，然后：

```python
mcp = extensions.module("mcp")

@mcp.tool("doc_append", "在文档末尾追加内容",
          {"text": {"type": "string", "description": "要追加的 Markdown"}}, ["text"],
          access="write", targets=["panel:table"])
def doc_append(text):
    return "已追加"          # 返回给模型看的文字；参数不对就抛 UserError
```

- `access` 是 `read / write / use`，供门阀判定行为类型，也供流光这类反馈插件区分读写。
- `targets`（固定分页）或 `target_arg`（哪个参数是分页 id）告诉门阀这个工具作用于哪个分页。
- 返回字符串或能 JSON 序列化的对象；`UserError` 的文字会原样给模型看。

## 两个出口，一个门阀

```
对话 Agent（api 路线）  ──┐
CLI（claude/codex/agy） ──┤ stdio_bridge.py ──► POST /mcp ──┐
外部 MCP 客户端          ──┘                                  ├──► call_tool ──► authorize() ──► 工具函数
计划任务表达式            ──► mcp.call_method ─────────────────┘
```

- `POST /mcp` 是标准 MCP（JSON-RPC，streamable HTTP 的无状态子集）。端口每次启动都变，地址和令牌写在用户数据目录 `mcp.json`，请求头 `Authorization: Bearer <令牌>`。
- CLI 只认 stdio 的 MCP 服务最稳，所以拉起 `stdio_bridge.py` 转发；地址和令牌经 `WINAUTO_MCP_URL` / `WINAUTO_MCP_TOKEN` 传入，调用方身份经 `WINAUTO_MCP_AGENT_ID` / `WINAUTO_MCP_CONVERSATION_ID`。桥只用标准库。
- 不管从哪个出口进来，都在同一个 `call_tool` 里过 `authorize()`（见 `permissions.md`）。正在执行的工具记在 `ACTIVE_OPERATIONS`，界面据此显示流光。

## 组件与方法

在 ini 的 `[component]` 声明组件名（英文驼峰）后，工具可以同时登记成组件方法：

```python
@mcp.tool("clock_status", "读取当前时钟状态", access="read",
          component="Clock", method="be_read", describe="读取时钟状态")
```

- 方法是工具的别名：Agent 按工具名调、计划任务表达式按 `Clock.be_read()` 调，同一个函数、同一个门阀。
- 标准方法：`be_read`（必须 `read`，返回「别人能从我这里读到的状态」，JSON，上限 32 KB）、`be_write`（必须 `write`）。都可选。
- 多实例：`mcp.component("YouTubeMusic", instances=lambda: [...], instance_arg="pageId")`。只有一个实例直接用；多个时表达式必须写 `YouTubeMusic("分页名").play()`，否则报「请指明」。
- `describe` 是给用户看的文字模板（`mcp.describe_call()` 填空），计划列表里显示；没写就显示「组件.方法（参数）」。
- `components_list` 列出所有组件、实例、方法；`mcp.call_method(组件, 方法, 参数, instance=)` 是表达式执行入口。

组件方法表达式（`Component.method(...)`、`try(...)`、多句）由本扩展的 `component_expression.py` 解析和执行，`mcp.expression` 是这个模块，`mcp.expression_check / expression_run / expression_catalog` 是包好的入口；启动时登记成宿主的表达式引擎（`registry.provide_expression_engine`），计划任务（`ai_voice/scheduler.py` 经 `extensions.module("mcp").expression`）和托盘快捷启动的 `call` 步骤共用。

现有组件：`Notebook`（AI 记事本）、`Speaker`（讲述）、`Clock`、`Weather`、`Glow`、`AutoTracking`、`Shutdown`、`KeyMonitor`、`VideoToolkit`、`Navigation`、`AudioControl`、`LayoutPolicy`、`WebBrowser`、`Recorder`，以及 WebView 子插件登记的（如 `YouTubeMusic`）。

**界面和 MCP 成对声明**（Issue #14）：声明了界面的扩展（`[button.*]` 或 `[web]` 的 `html` / `panel` / `script`）必须 `requires = mcp`、声明 `[component]`，并至少登记 `be_read`（read）和一个动作方法；工具改了界面显示的数据就推事件，`ui.js` 收到马上换显示。例外只有要用户亲手做的事（系统选文件框、在别的程序里确认）。规则全文在 `../../extension/README.md`「界面和 MCP 成对声明」，`backend/test_extension_mcp_contract.py` 静态检查，`backend/test_extension_mcp_methods.py` 挂载真实扩展跑一遍。

## 状态摘要

组件状态变了调 `mcp.state_changed(组件, 实例 id, {"audio": "playing"})`（即 `registry.set_component_state`，`None` 清掉，上限 4 KB）。宿主存最新摘要、广播 SSE `component_state`；实例 id 等于某个分页 id 时并进宿主快照的 `pages[].state`。流光等消费方只读快照，不读别的扩展写在 DOM 上的属性。

## 宿主级工具

`extension/mcp` 自己注册的、面向整张桌面的工具：

| 工具 | access | 作用 |
|---|---|---|
| `components_list` | read | 组件、实例、方法清单 |
| `desktop_catalog` | read | 分页与工具目录 |
| `desktop_snapshot` | read | 分页、系统窗口、视口快照 |
| `desktop_navigate` | use | 视口平移到某个分页 |
| `desktop_open_extension` | use | 按扩展 id 或显示名查找已挂载扩展并平滑跳转到其所在分页；扩展有子窗口按钮（`dialog = …`）时再发 `extension_open {ext, key}`，`web/main.js` 像用户点按钮一样打开子窗口。直接执行动作的 `call` 按钮不替用户点 |
| `desktop_hub_send` / `desktop_hub_snapshot` | use / read | 发起 Send to Hub；读当前 Hub 上下文 |
| `desktop_decision_request` / `_status` / `_cancel` | use / read / use | 异步决策气泡 |
| `quick_launch_list` / `quick_launch_add` / `quick_launch_delete` | read / write / write | 托盘快捷启动项：列出（含可编排的已挂载扩展）、加一项、按 id 或名字删一项。数据和保存在宿主 `backend/ui.py`（`ui.json` 的 `quick_launch`，`quick_launch_list` / `quick_launch_set`），保存后推 `quick_launch` 事件，`web/main.js` 收到后调壳的 `set_tray_quick_launch` 刷新托盘菜单。`quick_launch_add` 先逐步校验（类型 `open` / `click` / `call`；扩展按 id 或显示名匹配已挂载扩展并存成 id，`click` 要按钮文字，`call` 要组件方法表达式并查语法，方法暂时不存在只在结果里提示），错了按第几步报错、不保存；名字重复时删除要用 id。增删本身不针对任何分页，所以不受分页 Tag 限制；`call` 步骤点托盘执行时照样过 Tag 门阀（见 `../../shell/README.md`「托盘快捷启动」） |

其他工具按扩展分布：记事本（`notebook_*` 含切页滚行置顶 `notebook_show`、内容选中高亮 `notebook_select`、整理分组 `notebook_groups` / `notebook_group_create` / `notebook_group_rename` / `notebook_group_delete` / `notebook_move`，以及 `table_*`、`doc_*`）、讲述（`speak`、`narrate`）、计划（`schedule_*`）、记忆（`create_memory`、`memory_*`）、在席（`presence_status`）、进程（`process_status`）、声音（`audio_*`、`bluetooth_set`）、排版（`layout_participation_list` / `_set`）、WebView（`webview_pages` / `webview_read` / `webview_open_url` 和子插件的 `<id>_<方法>`）、时钟（`clock_*`）、天气（`weather_*`）、流光（`glow_settings*`）、自动追踪（`auto_tracking_rules*`）、定时关机（`shutdown_*`）、键鼠监控（`key_monitor_*`）、Video Toolkits（`video_*`）、视口导航（`navigation_*`）、录音机（`recorder_*`）、讲述状态（`speaker_status`）。完整清单用 `desktop_catalog` 或 `grep 'mcp.tool('`。
