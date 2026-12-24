# 扩展（extension）

主界面上的每个功能都是这里的一个子文件夹。启动时 Rust 壳把所有子文件夹的 `extension.ini` 登记进扩展清单，后台按清单逐个挂载：注册 python 函数、生成按钮、加载子窗口网页。

也可以挂载仓库外的插件。桌面壳里点界面顶栏的「导入插件」（或托盘菜单「导入插件…」），选中插件文件夹，或者选中包含多个插件子文件夹的上一级文件夹。

无头后台或 `devserver` 下没有桌面壳（未设 `WINAUTO_EXT_REGISTRY`）时，除了仓库内置的 `extension/*/extension.ini`，后台还会按顺序自动发现：

1. 用户数据目录（`WINAUTO_DATA_DIR` / `%APPDATA%\WinAuto`）下 `extensions.ini` 的 `[imported]` 节登记的外部扩展路径（目录或 `extension.ini` 文件）；
2. 环境变量 `WINAUTO_EXTRA_EXT_DIRS` 指定的外部扩展目录（多个路径用系统路径分隔符 `:` / `;` 分隔；既支持单个扩展目录，也支持包含 `*/extension.ini` 的根目录）；
3. 启动 `devserver/start.sh` 时可直接传可重复的 `--ext-dir <dir>` 选项（如 `devserver/start.sh --ext-dir /path/to/my-winauto-toolkits/extensions`），脚本会在切换工作目录前将其规范化为绝对路径并合并到 `WINAUTO_EXTRA_EXT_DIRS`。

所有来源按解析后的路径去重，同名扩展 id 以内置扩展优先；`changed_extensions()`、`reload_new()` 与 `reload()` 同样跨内置与外部扩展目录生效。

## 文件夹结构

```
extension/
  video/
    extension.ini      声明：分类、按钮、界面能调用哪些 python 函数
    main.py            入口模块，[functions] 里的函数都在这里
    video_toolkits.py  只有这个扩展用的模块，可以直接 import（扩展文件夹在 sys.path 里）
    dialog.html        子窗口片段（<dialog>）
    ui.js              子窗口交互
    credentials.json   密钥之类的文件（已 gitignore）
    requirements.txt   这个扩展额外需要的 pip 依赖（可选）
```

扩展文件夹内的所有路径都写相对路径。多个扩展共用的模块（`AIservice.py`、`win32_auto.py`）留在仓库根目录。

## extension.ini

```ini
[extension]
id = video                 ; 字母、数字、下划线；全局唯一
shell = >=0.1.0,<0.2.0     ; 必填：兼容的 WinAuto 壳版本范围
name = Video Toolkits
category = 工具            ; 主界面分组名，同名的扩展按钮排在一组
order = 65                 ; 越小越靠前，也决定挂载顺序
module = main.py           ; 入口，默认 main.py
requires = table           ; 依赖的其他扩展，逗号分隔（可选）
requirements = requirements.txt   ; pip 依赖清单（可选）

[component]
; 可选：对外的组件名（英文驼峰、全局唯一，表达式和 components_list 用）和界面显示名
name = VideoToolkit
label = Video Toolkits

[functions]
; 界面调用名 = 入口模块里的函数名。只有列在这里的函数能被界面调用。
video_start = video_start
video_stop = video_stop

[web]
html = dialog.html         ; 子窗口片段，挂到页面上（可选）
panel = panel.html         ; 按钮区下方的一整块面板（可选，如数据表格）
script = ui.js             ; ES 模块（可选）
style = style.css          ; 额外样式（可选）
appearance = bare          ; 分页面板外观：glass（默认）或 bare（无宿主外框/阴影）
layout = managed           ; 排版参与：managed（默认）或 floating

; 一个 ini 可以声明多个按钮，每个按钮一节
[button.video]
label = Video Toolkits
dialog = video             ; 点击时调用 ui.js 的 open("video")
detached = true             ; 可选：改用独立、可拖动、始终置顶的 Windows 顶层窗口
window_width = 560          ; 可选：独立窗口初始客户区宽度（280–1600）
window_height = 500         ; 可选：独立窗口初始客户区高度（200–1200）

[button.narrate]
label = 讲述
call = narrate             ; 点击时直接调用 [functions] 里的 narrate，返回文字会弹提示条
active_state = narrating   ; 后台状态 narrating 为真时按钮高亮……
active_label = 正在讲述    ; ……并换成这个文字
busy_state = summary_busy  ; 为真时按钮显示 busy_label 并禁用（可选）
busy_label = 生成中...
lock_state = summary_busy   ; 为真时按钮禁用（可选）
```

`detached = true` 只适用于 `dialog` 按钮。宿主用无 owner 的标准顶层窗口承载同一份扩展 HTML/脚本，因此窗口能独立移动、出现在任务栏并稳定置顶；它只获得关闭自身的 IPC 权限，不继承主窗口的原生控制权限。窗口关闭或页面卸载仍会调用扩展的 `dispose(reason)`。

`shell` 是必填的兼容契约。版本必须写成三段数字 `major.minor.patch`；可以写精确版本（如 `0.1.0`），也可以用逗号连接 `>=`、`>`、`<=`、`<`、`=` 条件，逗号表示同时满足。Rust 壳在登记和导入时先校验，Python 后台在实际挂载前会用壳传入的当前版本再次校验。缺少声明、范围格式错误或版本不兼容的扩展都不会加载。

壳的当前版本由 `shell/src-tauri/Cargo.toml` 的 `package.version` 声明，并与 `shell/src-tauri/tauri.conf.json` 的 `version` 保持一致。修改兼容边界时应同步调整各扩展的 `shell` 范围。

`appearance` 只影响带 `panel` 的分页根节点。`glass` 使用宿主的玻璃外框；`bare` 移除宿主背景、边框、阴影、伪元素表面和直属通用标题，适合时钟等轻量组件。两种外观都保留宿主的拖动、缩放、关闭/隐藏、位置保存和防重叠能力。扩展自己的悬浮设置或关闭控件仍由扩展 HTML/CSS/JS 提供。

`layout` 控制分页是否参与便当盒流式约束。`managed` 会参与避障、吸附、展开/收起高度联动；`floating` 仍可显示、拖动、缩放和保存位置，但不会挤压或吸附其它分页。排版控制 Extension 可以导入 `/layout.js`，运行时调用 `setLayoutParticipation(widgetId, managed)`；重新纳入时若当前位置与受管分页重叠，宿主会把它安全顺延到受管布局底部。

## python 入口

函数不需要装饰器，`[functions]` 里声明即可。可以用后台提供的工具：

```python
from pathlib import Path
from registry import UserError, notify, on_shutdown, on_startup, set_state
from paths import resource, task_dir, user_data_dir
import extensions

HERE = Path(__file__).resolve().parent

set_state(video_running=False)          # 界面状态，按钮和 ui.js 都能拿到

@on_startup                             # 后台启动后执行；导入插件后、运行中更新重新挂载后立即执行
def load(): ...

@on_shutdown                            # 退出时执行；运行中更新卸下这个扩展前也执行
def stop(): ...

def video_start(src=""):
    if not src:
        raise UserError("请先导入视频")   # 界面只弹消息，不打印堆栈
    creds = resource(HERE, "credentials.json")  # 先找扩展文件夹，再找用户数据目录
    table = extensions.module("table").table    # 其他扩展的对象（ini 里写 requires）
```

### 运行中更新（热重载）

顶栏「更新」只改了某个扩展时，宿主不重启，只把这个扩展（和 `requires` 了它的扩展）换成新版本：

1. 后台：依赖者先卸。卸下 = 执行这个扩展的 `on_shutdown` 钩子 → 撤掉它的命令、启动 / 退出钩子、Hub 订阅、`registry.route` 地址，
   以及共享表里它登记的东西（MCP 工具和组件）→ 把它文件夹里的 python 模块从 `sys.modules` 拿掉。然后重新 import、执行 `on_startup`。
2. 页面：先加载新样式表（地址带代次、没有缓存，等它加载完，最多 3 秒）→ 调旧脚本的 `dispose("extension-update")` → 撤旧样式表，
   换子窗口 HTML、分页根元素和按钮（分页位置大小、用户拖过的按钮位置不变）→ import 新脚本（地址多一段 `~<代次>/`，
   相对 import 也跟着拿新文件）→ `init()` → 新分页根元素装上宿主控件（拖动条、拉伸边、「…」「↗」「×」）。
   和启动时一样，`init()` 看到的分页根元素还没有宿主控件，拿它当模板复制分页不会带上死控件。
   下面几种情况不就地换，改成整页重新加载（后台不动）：分页数量变了、按钮换了分类、排版方式变了，
   正在跑的旧脚本**没有导出 `dispose`**（它挂的监听、计时器、`on()` 订阅、往页面里加的节点没法释放，就地换会和新版本叠成两份），
   或者新脚本的 `init()` 出错。
   换的是 Hub 所在的分页（带 `[data-hub-host]`）时，发送到 Hub 的分页先全部拉回原位。

所以：

- 想就地换、不整页重新加载，界面脚本就要导出 `dispose(reason)`，并且把 `init()` 里挂上的东西都撤干净：`addEventListener` 用 `AbortController` 的 `signal`，
  计时器、`MutationObserver` / `ResizeObserver` 记下来清掉，`/api.js` 的 `on()` 和 `/layout.js` 的 `onApply(cb)`、`onClose(cb)`、
  `onPresetChange(cb)` 都返回退订函数，在 `dispose` 里调；自己往页面里加的节点（不在面板片段里的）自己删。
- `on_shutdown` 要停干净自己起的线程、计时器、监听和原生资源；它之后可能紧跟一次 `on_startup`（同一个进程里），两个都要能重复执行。
- 模块级的可变状态会随重新 import 清零。只在这个进程里要接着用的（令牌、「这次启动已经跑过」的标记、正在开着的定时任务）放
  `registry.process_state("<扩展id>.<名字>", factory)`：整个后台进程里是同一个对象，重新 import 也不变，重启后从头来；要跨重启保留的放用户数据目录。
- `on_shutdown` 里用 `registry.unloading()` 分辨两种情况：返回自己的 id 是运行中更新（马上会重新挂载），返回 None 是程序退出。
  正在开着的模式、改过的系统设置（输入法、内存限制），更新时可以不还原，把要接着用的状态放进 `process_state`，新模块的 `on_startup` 接手；
  退出时照旧全部还原。例子见 `ai_voice`（定时播报、排队的唤醒）、`activity_monitor`。
  扩展被删了，或者按更新卸下后新版本没挂上（import 出错、依赖不可用），宿主按程序退出把旧模块的退出钩子再跑一遍（`unloading()` 是 None），
  并清掉 `process_state` 里以 `<扩展id>.` 开头的交接状态，所以为交接而没还原的东西最后总会还原。
- 别的扩展的对象用的时候再 `extensions.module(id)` 取，不要在 import 时存一份长期拿着（不然对方更新后你还拿着旧的；声明了 `requires` 的会跟着重挂，可以放心）。
- 收别的扩展登记项的共享模块（像 MCP）用 `registry.on_extension_unload(fn)`：某个扩展被卸下时调 `fn(ext_id)`，撤掉它登记的东西。登记时 `registry.mounting` 就是登记者的扩展 id。
- `[extension] requirements` 的依赖清单变了要重启才装得上，宿主会自动走重启。

### 订阅宿主事件：Hub 场景

窗口「发送到 Hub」和「拉回原位」时，宿主广播 Hub 场景；需要知道的扩展自己订阅，宿主不点名任何扩展：

```python
from registry import on_hub_scene

@on_hub_scene
def scene(event):
    # event["type"] == "open"：还有 transferId、label、semantic（可见文字与结构）、screenshot（截图路径）、access
    # event["type"] == "return"：只有 transferId
    # open 时可以返回一个 dict，宿主把它记成这次传送的 chatContext（第一个非空返回值生效）
    ...
```

没有订阅者时传送照常进行（`chatContext.available = false`）；某个订阅者出错不影响别的订阅者和传送本身。AI 对话扩展就是用它把窗口场景静默注入当前对话的。

### 给 AI 用的工具（MCP）

`extension/mcp` 管理所有 AI 工具。扩展在 ini 里写 `requires = mcp`，然后注册：

```python
mcp = extensions.module("mcp")

@mcp.tool("doc_append", "在文档末尾追加内容", {"text": {"type": "string", "description": "要追加的 Markdown"}}, ["text"])
def doc_append(text):
    return "已追加"            # 返回给模型看的文字；参数不对就抛 UserError
```

AI_chat 的对话 Agent（`ai_voice/agent.py`）直接用这些工具；外部 MCP 客户端连 `POST /mcp`，地址和令牌在 `%APPDATA%\WinAuto\mcp.json`（端口每次启动都变）。
AI 对话的路线在「配置」里选：直接调 API、Claude Code CLI、Codex CLI、Antigravity CLI（agy）；CLI 路线通过 `mcp/stdio_bridge.py` 拿到同一套工具（`ai_voice/cli_runner.py`）。
同一路线配置多个模型时用 `|` 分隔，AI_chat 与 AI 记事本输入框会显示同一模型下拉列表，并把本次选择随消息发送；只有一个模型时隐藏下拉框。聊天记录中选中文字后右键 `Reply`，会把选择内容以 Markdown 引用插入 AI_chat 输入框，不会直接发送。

现有工具：AI 记事本的 `notebook_list` / `notebook_read_all` / `notebook_create` / `table_*` / `doc_*`（`table/main.py`），讲述的 `speak` / `narrate`（`ai_voice/main.py`），
Agent 的计划任务 `schedule_create` / `schedule_list` / `schedule_update` / `schedule_cancel`（`ai_voice/scheduler.py`：时间或系统事件触发后向所属对话发一条系统消息把 Agent 叫醒，或直接执行计划任务表达式，见下文），分层记忆的 `create_memory` / `memory_list` / `memory_read` / `memory_update` / `memory_delete`（`agent_memory/main.py`），以及当前记事本分页的 `notebook_show` / `notebook_current_view`（`table/main.py`）。`notebook_show`先校验表、文档或Agent管理虚拟页id，再由宿主持久化`notebook_view`并以SSE同步所有打开页面。前端收到远程切页事件时，会先显式提交当前文档或表格的焦点内编辑，再隐藏旧视图，避免MCP切页绕过鼠标`focusout`保存路径。
#### 界面和 MCP 成对声明

声明了界面的扩展（ini 里有 `[button.*]`，或 `[web]` 里有 `html` / `panel` / `script`），必须同时声明一套 MCP 调用方式，让 Agent 和计划任务能做用户在界面上做的事：

- `requires` 里写 `mcp`，`[component]` 声明组件名；
- 把工具登记成这个组件的方法：`be_read`（`access="read"`，返回界面上看得到的状态）加至少一个动作方法；界面上每个按钮、子窗口里的主要操作都要有对应的方法；
- 工具改了界面显示的数据时 `events.emit(...)` 一个事件，`ui.js` 用 `on(...)` 收到后马上换显示，不要等用户重新打开；
- 例外只有要用户亲手做的事：弹系统选文件 / 选目录框（MCP 版改成直接收路径，做不到就不进 MCP）、要用户在别的程序里确认的操作（如钉住微信账号）。例外写在扩展机制页里；
- 用户拍板过「Agent 只能读」的扩展只要 `be_read`，不要动作方法，登记在测试的 `READ_ONLY_BY_DECISION` 并写明理由（现在只有录音机）；
- 注册时 `try: mcp = extensions.module("mcp") except UserError: return`，扩展自己的单测单独 import `main.py` 时不受影响。

`backend/test_extension_mcp_contract.py` 静态扫描所有内置扩展，不满足就点名。没有界面的扩展（`mcp`、`presence`、`process_monitor`、`agent_memory`）不受这条约束。

#### 组件：方法、be_read / be_write、状态摘要

扩展在 ini 的 `[component]` 里声明组件名后，可以把工具同时登记成组件方法。方法就是工具的别名：Agent 按工具名调、计划任务表达式按 `组件.方法(...)` 调，走同一个函数、同一个 Tag 门阀。

```python
@mcp.tool("music_toggle", "切换音乐播放 / 暂停", access="use",
          component="Music", method="toggle", describe="切换音乐播放 / 暂停")
def music_toggle(): ...

@mcp.tool("speak", "念一段话", {"text": {"type": "string"}}, ["text"], access="use",
          component="Speaker", method="say", describe="念出「{text}」")
def speak(text): ...
```

- `describe` 是给用户看的文字模板，用参数填空（`mcp.describe_call(组件, 方法, 参数)`）；没写模板时退回显示「组件.方法（参数）」。描述只用于显示，执行永远按表达式本身。
- 标准方法：`be_read`（必须 `access="read"`，返回别人能从我这里读到的状态，JSON，上限 32KB）、`be_write`（必须 `access="write"`，参数由组件自己定义）。都是可选的。
- 多实例：`mcp.component("YouTubeMusic", instances=lambda: [{"id": pageId, "label": 分页名}, ...], instance_arg="pageId")`。只有一个实例就直接用；有多个时表达式必须写 `YouTubeMusic("分页名或 pageId").play()`，否则报错「请指明」；解析出的实例 id 通过 `instance_arg` 参数传给工具，这个参数不出现在 `components_list` 的方法参数里。
- `components_list`（read）列出所有组件、实例、方法（参数、access、说明、描述模板）；`mcp.call_method(组件, 方法, 参数, instance=)` 是表达式执行用的入口。
- 状态摘要：组件状态变化时调 `mcp.state_changed(组件, 实例 id, {"audio": "playing"})`（即 `registry.set_component_state`，`None` 表示清掉；摘要上限 4KB）。宿主保存最新摘要、广播 SSE `component_state`，实例 id 等于某个分页 id 时并进宿主快照的 `pages[].state`（`host_snapshot` / `desktop_snapshot` / 前端 `winauto-host-snapshot` 都能看到）。流光等消费方只读快照，不读别的扩展写在 DOM 上的属性。

现有内置组件：`Notebook`（`be_read` / `list` / `show` / `current_view` / `read_table` / `read_doc` / `append_doc`）、`Speaker`（`be_read` / `say` / `narrate`）、`Clock`、`Weather`、`Glow`、`AutoTracking`、`Shutdown`、`KeyMonitor`、`VideoToolkit`、`Navigation`、`AudioControl`、`LayoutPolicy`、`ActivityMonitor`、`Recorder`、`WebBrowser`（各自的方法见 `components_list` 或 `../docs/extension_mechanism/<id>.md`），以及 WebView 子插件登记的组件（如 `YouTubeMusic`：`be_read` / `play` / `pause` / `toggle` / `next` / `previous` / `set_volume`，见下文「WebView 子插件」）和外部扩展挂载后登记的组件。

#### 计划任务表达式

Agent 的计划任务（`ai_voice/scheduler.py`）除了 `message`（到点叫醒 Agent 去做）还可以带 `expression`：到点直接执行组件方法，不经过模型。解析在 `mcp/component_expression.py`（托盘快捷启动的「调用组件方法」步骤也用它），用 `ast` 白名单，不用 `eval`：

```
Music.toggle()
try(YouTubeMusic.play()); Speaker.say(text="开始播放")
YouTubeMusic("工作歌单").play()          同一组件开了多个时指明实例
```

- 每句是 `组件.方法(名字=字面量, ...)`、`组件("实例").方法(...)` 或 `try(<调用>)`，多句用 `;`（或换行）分隔。字面量只收字符串、数字、布尔、`None`、列表 / 字典字面量；变量、运算、属性链、import、嵌套调用、位置参数一律拒绝。
- 执行：逐句 `mcp.call_method(...)`，身份是计划所属对话（`context = {"agentId": "ai-chat:<对话>", "conversationId", "source": "schedule"}`），和 Agent 按工具名调用走同一个 Tag 门阀（只读分页上的 write/use 方法照样被拒）。`try(...)` 的一句出错（包括组件 / 方法还没注册）就跳过；没包 `try` 的一句出错就停止、记录、弹提示；`wake_on_failure=true` 时再叫醒 Agent 并附上错误。
- 只有 `expression`：不叫醒 Agent；只有 `message`：和以前一样叫醒 Agent；两者都有：先执行表达式，再把执行结果随 `message` 交给 Agent（出错也照样叫醒，错误在结果里）。
- 每次执行的结果、错误、耗时写进这条计划的 `last_result`。
- 保存（`schedule_create` / `schedule_update`、界面「Agent 的计划」）只检查语法；组件 / 方法当前不存在时返回 `warnings` 但照样保存（晚绑定：扩展以后补上方法，旧计划不用改就能执行）。没有 `expression` 字段的旧计划照旧只叫醒 Agent。
- 显示：`ai_schedule_list` / `schedule_list` 的每条计划带 `description`——每句按方法的 `describe` 模板填参数，多句用「，然后」连起来；`try` 的一句加「（失败就跳过）」；还没注册的方法照原文显示并标「（尚未提供）」。描述由后台生成，界面不自己拼模板。「Agent 的计划」的「执行」列平时显示描述和上次结果，点「编辑」才显示表达式原文；Agent 用 `schedule_*` 工具看到的是原文加描述。
- 表格不再「写时间就放音乐」（旧的 `hook_man` / `timer_reminder` 已删除，记事本不依赖音乐扩展）；到点做事统一用计划任务表达式，比如「每天 18:30 `Music.toggle()`」。

扩展要提供不走页面 Cookie 的 HTTP 接口时用 `registry.route("/路径")`，鉴权自己做。

每个 MCP 工具注册时应显式填写 `access="read"`、`"write"` 或 `"use"`（缺省为 `use`），并用 `targets=["panel:table"]` 声明受影响分页。宿主会为实际调用广播 `mcp_activity`：载荷包含唯一 `operationId`、`name`、`access`、`targetPageIds`、`agentId`、`conversationId`、`source`、`phase`（`start/end`）、开始时间，以及结束时的 `success` 与 `durationMs`。并发操作必须按 `operationId` 独立计数。

SSE 可能断线并自动重连。界面扩展应监听 `api_connection`（或窗口事件 `winauto-api-connection`）；连接恢复后调用 `mcp_active_operations` 获取仍在运行的权威快照，再继续处理增量事件。AI Chat 自身流式输出也以 `ai_chat_stream`、`write`、`targetPageIds=["panel:ai_voice"]` 进入同一活动生命周期。流光、审计与权限网关不得只靠本地 start/end 计数，也不要根据工具名字猜测读写类型。

程序写回的数据（表格、使用记录等）要放 `user_data_dir()` / `task_dir()`，不能放扩展文件夹：内置扩展的文件夹在代码目录里，每次更新都会被覆盖。

AI 记事本与 AI_CHAT 保持单向可选集成：`ai_voice` 可以声明依赖 `table` 以读取当前记事本上下文，`table` 不得反向依赖或导入 `ai_voice`。记事本 panel 只提供一个默认隐藏的 `[data-chat-composer]` 插槽，由聊天扩展挂载后认领；缺少聊天扩展时记事本仍须独立加载。Rust 壳只消费通用 Extension 元数据，不能硬编码这两个扩展或页面 id。

密钥同理：导入的插件可以把密钥放在自己文件夹里；**内置扩展的密钥放 `%APPDATA%\WinAuto`**，放进代码目录下的扩展文件夹会在下次更新时丢失。`resource()` 两处都找不到时返回用户数据目录的路径，报错提示也会指向那里。

## 外观：只用主题

外观（颜色、玻璃表面、阴影）由壳的主题统一声明：`theme/<主题名>/theme.css`，现在是 `theme/default_glass/`；`web/style.css` 只管排版，开头引入主题。扩展的 CSS：

- 颜色、阴影、线条只写主题变量（`var(--text)`、`var(--divider)`、`var(--edge)`、`var(--popover)`、`var(--activity-read)` ……），要透明度用 `color-mix(in srgb, var(--主题变量) 30%, transparent)`；
- 分页根元素不用自己画玻璃（没带玻璃类时宿主补 `.widget-glass`），自己的小浮层加 `.popover-surface`；
- 按钮、输入框等控件不改底色、阴影、边框、透明度，也不在它们底下另外铺底色；文字、图标可以用主题色。
- 子窗口片段（`dialog.html`）的 `<dialog>` 加宿主的 `dlg` 类就有玻璃、能按住标题拖动；内容可能很长的，把标题和 `footer` 之间的内容包进 `<div class="dlg-body">`：由它滚动，标题和底部按钮固定，玻璃铺满整个框、不跟着内容滚走（对话框自己滚会露出没有玻璃的桌面）。

`backend/test_extension_theme.py`（写死颜色、用了不存在的变量）和 `web/test_extension_theme.cjs`（逐个控件对比「加载 / 不加载扩展 CSS」的渲染）会点名违规。确需例外按 [`theme/theme_exception.md`](../theme/theme_exception.md) 登记。

## ui.js

```js
import { call, on } from "/api.js";
import { $, bind, extensionButton, setLocked, showMessage, toast, topbarChip } from "/ui.js";

export function init() {}              // 页面挂载完成后调用一次
export async function dispose(reason) {} // 页面重载/关闭、运行中更新换掉本扩展（reason = "extension-update"）前释放计时器、全局监听和原生资源
export function open(dialogKey) {}     // 点击 dialog = xxx 的按钮
export function onState(state) {}      // 后台状态变化
```

宿主通过统一 `disposeExtensions(reason)` 逆挂载顺序调用所有脚本的 `dispose`，单个失败不会跳过其他扩展；导入插件触发重载时会等待清理完成，普通刷新/关闭以 `pagehide` 兜底；运行中更新只换一个扩展时单独调它的 `dispose("extension-update")`，之后在同一个页面里 `init` 新版本；没有导出 `dispose` 的扩展不就地换，整页重新加载（见上面「运行中更新」）。`/layout.js` 的 `onApply`、`onClose`、`onPresetChange` 和 `/api.js` 的 `on` 都返回退订函数，`dispose` 里调它们，换成新版本后不留旧回调。持有原生窗口、全局事件或后台计时器的扩展必须实现幂等 `dispose`，并在下一次 `init` 开始前恢复同一宿主上可能由旧页面遗留的瞬态资源。

### 宿主分页、窗口与视口接口

扩展不要自行维护另一套桌面坐标。宿主会在分页排版、滚动、窗口变化时广播统一快照；界面脚本可监听：

```js
window.addEventListener("winauto-host-snapshot", (event) => {
  const { pages, windows, viewport } = event.detail;
});
```

一个扩展要显示多个同类分页（如多个时钟）时，界面脚本在 `init` 里把自己的分页片段复制出来，分页 id 用 `panel:<ext>:<实例>`，插在原分页后面；`init` 可以是 async，宿主等它完成后才接管排版，这时插进页面的分页会和别的分页一起登记、恢复保存的位置。之后再新增或删除的，调用 `/layout.js` 的 `addWidget({ id, label, el }, size, "free")` / `removeWidget(id)`，分页名变了调 `setLabel(id, label)`。

分页名由扩展自己管（比如时钟的「名称 · 时区」）时，在分页根元素上监听 `winauto-widget-rename`（detail：`{ id, title }`）并 `preventDefault()`：用户在设置 → 显示分页里双击改名，宿主先派发这个事件，被接手就不另记宿主标题。

Python 扩展可通过后台命令对应的公共函数读取相同数据；Agent/MCP 使用 `desktop_catalog`、`desktop_snapshot` 和 `desktop_navigate`。`pages[].id` 是导航与后续权限绑定使用的稳定分页标识，`rect` 是主画布内 CSS 像素；`windows` 来自 Rust 壳的只读系统窗口枚举；`viewport` 包含当前纵向滚动位置与可视区域。系统级跳转统一调用 `viewport_navigate(widget_id, behavior)`，不要直接复制滚动坐标。

需要在桌面边缘放置固定导航、状态条等宿主 overlay 时，从 `/layout.js` 调用 `setHostInsets(source, { left, top, right, bottom })`，卸载时以同一 source 传 `null` 释放；多个来源按每个方向的最大值合并。overlay 根节点标记 `data-host-overlay`，使原生命中区包含它。受管分页会在默认生成、旧布局恢复、拖动和吸附时避开有效 inset，扩展不得直接批量改写分页坐标。

`navigateTo(id, behavior)` 会在目标分页上依次冒泡 `winauto-navigation-start` 与 `winauto-navigation-end`。事件 detail 包含 `navigationId`、`id`、实际 `behavior` 和 `targetY`；结束事件另含 `status`（`completed|canceled`）与取消时的 `reason`。滚轮、触摸或滚动键会取消正在进行的平滑导航；减少动态效果开启时实际 behavior 为 `auto`。新消费者应依赖 start/end 生命周期，`winauto-navigated` 仅作为完成后的旧接口兼容事件。

钉住原生窗口的资源遥测由宿主统一采样，扩展不要各自扫描全机进程。页面每秒广播 `winauto-process-telemetry`，detail 为 `{ sampledAtMs, processes }`；每个进程含 `pid/alive`，以及 CPU、工作集内存、GPU、音频对象。每个维度都有 `available` 与 `reason`，第一次 CPU/GPU 采样为 `warming-up`，不可用不能当作零。音频同时提供 `hasSession`、`sessionActive`、`peak` 与 `playing`，用于区分“存在会话”和“实际有输出”。同一对象也会合并进 `winauto-host-snapshot` 中对应 `managed` 窗口的 `resources` 字段；折叠或后台隐藏的已钉窗口仍参与采样。

账号型或多实例原生应用必须从 `/window_matching.js` 注册候选验证器，不能只靠标题、exe 或 class 认窗口：

```js
import { registerWindowCandidateValidator } from "/window_matching.js";

registerWindowCandidateValidator("my-app", {
  matches: (candidate) => candidate.exe.toLowerCase().endsWith("my-app.exe"),
  validate: async ({ candidate, binding, context }) => ({
    accept: true,
    accountState: "main",       // login | main | unknown
    stableIdentity: "account-id",
    reason: "verified",
  }),
});
```

宿主在首次钉住、启动恢复、贴回、激活新窗口和显示旧句柄前都会验证，并保存 `validatorId/stableIdentity`。专项候选只有 `accountState=main`、身份非空且与已有绑定一致才接受；登录页、未知态、身份不符、验证器缺失/异常一律拒绝，不会降级回 generic。宿主快照以 stick 状态机的真实关系提供 `pages[].nativeWindow={hwnd,pid}` 和对应 `windows[].pageId`；解绑或进程销毁后清空，消费者不得用标题/exe 自行猜映射。

原生资源端到端测试可在 `shell/src-tauri` 下运行 `cargo run --bin telemetry_probe -- --samples 3 --interval-ms 1000 PID`。探针只对指定 PID 调用与宿主完全相同的采样器，每次输出一行 JSON，不启动桌面壳，也不枚举、移动或关闭窗口；第一条 CPU/GPU 结果可能按契约返回 `warming-up`。

`extension/presence` 是系统在席状态的单一来源：它只读取 Windows `GetLastInputInfo` 的空闲时长，不记录按键、鼠标位置或屏幕内容。首次采样建立基线，不伪造回归事件；之后仅在 `present → away` 和 `away → present` 边沿通知订阅者。Agent 计划任务使用 `presence_away` / `presence_return` 触发器消费这份状态，`repeat=once` 只执行一次，`repeat=event` 在每次相应变迁时执行。

`extension/process_monitor` 是进程启动/停止边沿的共享来源：消费者按 owner 登记需要观察的可执行文件基名（例如 `notepad.exe`），扩展只保存这些名称的布尔状态，每两秒通过 Windows Toolhelp 快照取样，不读取命令行、文件内容或窗口内容。新登记的名称先建立基线，不把 WinAuto 启动前已经运行的程序误报成启动事件；之后只在停止→运行或运行→停止时回调。Agent 计划任务使用 `process_start` / `process_stop` 和 `process` 字段消费边沿，取消、删除或完成任务后会同步缩小观察集合；进程名不接受路径。

需要请整个界面少占资源时，扩展从 `/resource_saver.js` 调 `setResourceSaver(source, { keepAudible })` 声明、`setResourceSaver(source, null)` 撤销；多个来源叠加，任一来源开着就算开，`keepAudible`（正在出声的保留）要所有来源都允许。想响应的扩展用 `resourceSaver()` 读当前状态、`onResourceSaver(fn)` 订阅变化（也会发窗口事件 `winauto-resource-saver`）。状态只在当前页面里，声明方负责页面重载后按自己的后台状态重新声明。WebBrowser 分页据此关掉原生网页（分页和网址都留着，正在出声的按请求保留，Agent 调它的方法会得到明确的错误），撤销后看得见的马上建回来、原来在后台跑着的在窗口外面建回来。外部扩展（如游戏模式）还可结合壳的 `live_wallpaper_enabled` / `set_live_wallpaper` 暂停与恢复动态壁纸。

`extension/audio_control` 把当前可用的 Core Audio 输出/输入端点组合保存为快捷预设。应用预设时会设置 console、multimedia、communications 三个 Windows 角色并逐一回读；输出成功但输入失败时会按切换前的角色映射尽力回滚，绝不只凭 COM 返回值显示成功。蓝牙总开关通过 Windows Runtime `Radio` API 请求权限并等待实际状态变化，隐藏启动固定的 Windows PowerShell 5.1 脚本，不拼接用户输入。MCP 的 `audio_device_status` 是只读，`audio_preset_apply` 和 `bluetooth_set` 是 `use` 权限，均绑定声音分页。

NVIDIA Broadcast 的虚拟扬声器/麦克风会作为普通音频端点列出，可进入预设。NVIDIA 公开指南只支持在 Broadcast 应用内选择物理源，或把内部源设为 `(Default device)`；当前没有公开的外部源切换 API。因此扩展不会修改 Broadcast 私有二进制配置，也不会把“切换 Windows 默认虚拟端点”误报成“已修改 Broadcast 内部物理源”。同理，蓝牙 Radio 总开关不等于连接某个已配对但当前离线的音频设备；只有进入 Active 状态的蓝牙音频端点才可保存和应用。

`extension/agent_memory` 是 Agent 记忆的唯一持久化来源。`agent_memories.json` 存在用户数据目录；系统提示只注入 id、标题与短说明，绝不把正文整批塞入上下文。Agent 判断某条记忆与当前请求相关后，才用 `memory_read` 读取正文；新增、修改、删除分别使用 `create_memory`、`memory_update`、`memory_delete`。扩展首次迁移会提供可编辑的“开机启动任务”默认记忆，用户删除后以 defaults 标记记住该选择，不会每次升级或启动时重新生成。

计划任务的 `trigger=startup` 在每个后台调度器首次启动时触发一次；`repeat=event` 会保持等待，在下次程序启动再触发。默认启动计划要求 Agent 先读取“开机启动任务”记忆再执行，取代代码里的固定欢迎讲述。默认计划同样只迁移一次，用户可以编辑、取消或删除；删除后不会反复重建。

`extension/auto_tracking` 是非持久原生窗口追踪的参考消费者。它只保存用户明确选择的 `exe/class` 规则和黑名单，不保存临时框坐标、窗口句柄或进程号；实例同步时必须把 `window_list` 返回的 `hwnd/pid/createdAt` 原样交给 `tracking_apply/release/close`。宿主会复核三元组并拒绝已钉住、已退出或已换代的窗口，且只改变位置、大小和由该追踪器负责的显隐状态，不修改 owner、任务栏或 Z 序。Extension 停用或卸载时必须调用 `tracking_release_all`，以恢复由它临时收起的窗口。

窗口 Tag 权限由 `/permissions.js` 提供统一前端接口：`get(pageId)`、`set(pageId, "read"|"use", folders?)`、`toggle(pageId)` 和 `setFolder(path, "read"|"write")`。页面快照同时带 `agentAccess`。机器人图标只是这份状态的快捷展示；真正的安全边界在 MCP 网关，显式标为 `read` 的目标分页会在任何 `write/use` 工具函数运行前被拒绝。关联目录与窗口权限双向同步，但这里只控制 MCP 代理，不修改 Windows 文件 ACL。

AI记事本的“更多 → 授权文件夹”是同一权限源的集中入口，而不是另一份配置。它以“目录 / 只读或读写”两列表格展示`permissions.snapshot().folders`；新增和修改都调用`permissions.setFolder()`，因此全局设置表、分页`…`权限菜单与Agent管理页会由同一个`window_permission`事件同步，关联分页的read/use Tag也随之反向更新。

### 通用原生 WebView

`extension/webview` 是 WebBrowser 子分页的唯一持久模型。扩展或 MCP 不应自行创建任意远端 capability，而应调用 `webview_create/update/delete/request_navigate`；原生壳命令 `webview_page_layout/navigate/close/pages` 只供主界面适配层使用。pageId 是公开稳定身份，Rust 内部原生 label 为不可逆使用的哈希实现细节。初始和后续导航都只接受带 host 的 HTTP(S)，新窗口请求一律拒绝，远端网页不继承主界面 capability。

WebView 核心（`extension/webview` 的 `main.py` / `ui.js`）和 Rust 壳都不认识任何具体网站。网站专用的东西做成 **WebView 子插件**，放在 `extension/webview/plugins/<id>/`，核心只按清单挂载（目前只有 `plugins/ytmusic`）。

#### WebView 子插件

```
extension/webview/plugins/<id>/     文件夹名就是适配器 id（小写字母、数字、- 或 _）
  plugin.ini                        子插件清单
  page.js                           注入匹配网页的适配脚本
  mini.js, mini.css                 折叠态呈现组件和样式（可选）
```

`plugin.ini`：

```ini
[plugin]
name = YouTubeMusic                 ; 组件名（英文驼峰，表达式 YouTubeMusic.play()）
label = YouTube Music               ; 界面显示名
webview = >=1.0.0,<2.0.0            ; 兼容的子插件契约版本（WebView 扩展的 WEBVIEW_VERSION，现为 1.0.0）
hosts = music.youtube.com           ; 精确 host，逗号分隔；不收通配符、端口、路径，仿冒后缀不算
page_script = page.js
presenter = mini.js                 ; 可选
style = mini.css                    ; 可选
state_limit = 4096                  ; 一次上报序列化后的字节上限（1–16384）
summary = title, artist, playing    ; 并进宿主快照 pages[].state 的字段；不写就是全部

[state]                             ; 上报字段白名单：text:最多字符数 / bool / number:最小:最大
title = text:300
playing = bool
volume = number:0:100

[method.be_read]                    ; be_read 由 WebView 扩展直接返回最新状态，不进网页；access 必须是 read
access = read

[method.set_volume]
action = set_volume                 ; 页面脚本里的动作名
access = use                        ; read / write / use，走同一个 Tag 门阀
description = 设置音量               ; 给 Agent 看的说明
describe = 把「{instance}」的音量调到 {volume}   ; 给用户看的文字模板
param.volume = number, 音量 0–100   ; 参数：类型（string/number/integer/boolean）, 说明；都是必填
```

WebView 扩展启动时扫描 `plugins/*/plugin.ini`：版本不兼容、缺字段、host 不是精确主机名、文件跑出子插件文件夹、组件名或 host 与已加载的子插件重复，都拒绝加载并在日志写明原因（`webview_adapters` 的 `errors` 也能看到）。合格的子插件：

- **组件**：用上文的组件注册表登记组件 `name`，实例 = 保存的网址精确属于该适配器的 WebView 分页（`instance_arg = page_id`）；每个 `[method.*]` 登记成 MCP 工具 `<id>_<方法>`（如 `ytmusic_play`），同时是组件方法 `YouTubeMusic.play()`，`target_arg = page_id` 走 Tag 门阀。动作类方法经前端让壳执行，分页当前网址不属于该适配器时直接拒绝。
- **适配器**：前端 `init` 时先 `call("webview_adapters")` 拿到清单和脚本内容，逐个 `invoke("webview_register_adapter", {id, hosts, script, fields, limit})` 登记给壳，再创建子网页（适配脚本只注入之后新建的子网页）。旧壳没有这个命令：调用失败静默降级为「没有适配器」，网站仍能当普通网页用，只是没有呈现组件和组件方法。
- **呈现组件**：页面状态的 `adapter` 等于某个适配器 id 时，核心动态 import 该子插件的 `presenter` 并调用 `mount({host, pageId, adapter, send(action, args), onError})`，返回 `{element, setPageState({pageId, url, adapter, phase}), update({pageId, adapter, active, state}), dispose()}`；`element` 标 `data-widget-fold-content` 就能决定折叠高度。同一分页同一适配器只挂一次，分页删除时核心调用 `dispose()`。呈现组件不要自己监听壳的事件或判断网址。

壳的通用「网页适配器」通道：

- `webview_register_adapter(id, hosts, script, fields, limit)`：校验并登记；同 id 重登记替换，一个 host 只能属于一个适配器。创建子网页时，壳把通用离站确认守卫和每个适配器脚本（各包一层「`location.hostname` 精确等于声明的 host 才运行」的外壳）作为 initialization script 注入。
- 页面脚本在外壳里拿到 `adapter`：`adapter.report(state)` 上报状态；`adapter.handle((action, args) => 结果)` 登记动作；`adapter.onReport(fn)` 响应宿主主动要状态（核心每 2 秒对有适配器的分页发一次 `__report`，折叠隐藏时 Chromium 可能节流页面定时器）。
- `webview_adapter_report`：远端页面唯一能调的命令（capability `webview-adapter.json` 只对 `webview-*` 开放它，不写死网址）。壳按原生 label 反查 pageId，复核当前网址属于该适配器、文档代次（旧页面迟到的上报拒绝）、字段白名单（未声明字段或类型不对拒绝，文字截断、数字夹到范围）和大小上限，再发 `webview-adapter-state {pageId, adapter, active: true, state}` 给主页面。导航开始和关闭分页时壳发 `{pageId, adapter: "", active: false, state: null}` 清空。
- `webview_adapter_action(pageId, action, args)`：壳复核当前网址属于某个适配器后，在页面里执行 `window.__winautoAdapter.invoke(...)`，等页面经 `webview_adapter_report` 回话（5 秒超时）。
- `webview-page-state` 的 `adapter` 字段是当前网址匹配到的适配器 id（没有就是空字符串），取代旧的 `kind`。

状态摘要：前端收到 `webview-adapter-state` 后调 `webview_adapter_state`，后台再按白名单清洗一遍、保存完整状态（`be_read` 用），并 `state_changed(组件名, pageId, {adapter, …summary 字段})`；WebView2 按网页报的声音（`webview-page-audio`）经 `webview_audio_state` 登记为 `state_changed("WebView", pageId, {audio: "playing" | "muted" | "silent"})`。两者按分页 id 合并进宿主快照 `pages[].state`；`webview_read` 的结果也附带同一份 `state`。流光只读 `pages[].state.audio`，WebView 不再往分页 DOM 写声音属性。

每个 WebBrowser 标题栏左上角的“…”先打开宿主级浮层，列出该分页保存的网址并提供“网页设置”；保存网址可直接导航，设置对话框负责增删和编辑。浮层挂在 `body` 且带 `data-host-overlay`，所以分页收起到标题栏时不会被分页的裁剪区域截断，也会进入原生命中区。

后台只把 html、js、css 和图片发给页面，`extension.ini`、`.py`、`.json`（密钥）、`.txt` 一律不出后台。
