# 软件架构（architecture）

WinAuto 是「Rust 壳 + Python 后台 + Web 界面」三层宿主，所有功能都是挂在宿主上的扩展。本文讲各角色是谁、边界在哪、怎么通信、数据放哪。扩展的开发契约在 `../extension/README.md`，壳的构建和部署在 `../shell/README.md`，Agent 相关机制在 `agent_mechanism/`。

## 角色

| 角色 | 位置 | 管什么 | 不管什么 |
|---|---|---|---|
| **壳** | `shell/src-tauri/` | 拉代码、准备 Python、起后台；透明主窗口沉到桌面层；Win32 能力：钉住外部窗口、原生 WebView、动态壁纸窗口、进程遥测、触控板、独立工具窗、扩展清单与导入插件 | 任何业务逻辑；不认具体扩展和网站 |
| **后台** | `backend/` | 本地 HTTP 服务；扩展加载；命令注册、状态推送、事件流；权限门阀；界面偏好存盘；壁纸信息；Win32 对话框 | 界面排版；具体功能 |
| **界面** | `web/` | 页面外框、分页排版、按钮、钉住窗口的底板、Hub 传送、权限 UI、扩展生命周期；动态壁纸页 | 具体功能；不认具体扩展 |
| **扩展** | `extension/<id>/` | 一个功能：Python 函数、按钮、子窗口 / 面板，以及与界面成对的 MCP 组件和工具（界面上能做的事 Agent 都能做） | 别的扩展的内部；桌面坐标 |
| **主题** | `theme/<名>/theme.css` | 颜色、表面、控件外观的唯一声明 | 排版（在 `web/style.css`） |
| **动态壁纸渲染器** | `wallpaper/` → 打包成 `web/wallpaper/renderer.js` | three/webgpu 场景、物理；SharedWorker 唯一渲染器 | 窗口本身（在壳） |
| **共享模块** | 根目录 `AIservice.py`、`win32_auto.py`、`google_excle.py`、`small_.py` | 多个扩展共用的 AI 接口、Win32、Google Sheets、辅助函数 | 不是遗留物，搬不得 |

分层规则：**壳 ← 后台 ← 界面**，下层不认上层；**宿主三层都不认具体扩展**，只按清单挂载。扩展之间靠 `requires` 声明依赖、`extensions.module(id)` 取模块。

## 启动链

```
WinAuto.exe
 1. 迁移老版本留在代码目录的用户文件（只做一次）
 2. 按更新通道拉 release（默认）或 main（beta）到 %LOCALAPPDATA%\WinAuto\app（clone/fetch + reset --hard；失败用本地旧版）
 3. 用 *.default.* 模板补齐缺的用户文件
 4. 内置 python312 建 %LOCALAPPDATA%\WinAuto\venv；requirements.txt 变了才 pip install
 5. 起 backend/server.py（只监听 127.0.0.1，token 换 Cookie）；读到 stdout 的 WINAUTO_READY 行
 6. 窗口从 bootstrap/index.html 切到后台提供的 web/index.html
```

后台的工作目录是用户数据目录；扩展清单由壳经 `WINAUTO_EXT_REGISTRY` 传入，壳版本经 `WINAUTO_SHELL_VERSION` 传入。直接 `python backend/server.py` 调试时没有清单，就遍历仓库的 `extension/`。

退出：壳关闭后台的 stdin，后台读到 EOF 执行退出钩子再退出，最多等 20 秒。

## 壳的模块

| 文件 | 职责 |
|---|---|
| `main.rs` | 启动链、托盘、主窗口、命中区、钉在桌面、设置项的原生部分 |
| `extensions.rs` | 扩展清单 `%APPDATA%\WinAuto\extensions.ini`（`[builtin]`、`[imported]`）、导入插件、版本校验 |
| `stick.rs` | 钉住外部窗口：贴到底板正下方，跟着滚动、拖动、拉伸、收起；低级鼠标钩子截滚轮；候选窗口验证 |
| `webview_host.rs` | 通用 WebView 分页：稳定 pageId，只允许 HTTP(S)，远端页不继承 capability；网页适配器通道 |
| `wallpaper.rs` | 动态壁纸窗口：铺满显示器、归 Progman、点击穿透、最底层 |
| `telemetry.rs` | 钉住窗口的进程遥测：CPU、工作集、GPU、Core Audio；每个维度带 available/reason |
| `touchpad.rs` | 精确式触控板双指滚动画布 |
| `detached_dialog.rs` | 扩展声明的独立工具窗：无 owner、置顶、只有关闭自身的 IPC 权限 |
| `code_update.rs` | 运行中更新：查更新通道的新提交（fetch + diff，不弹登录框）、把代码目录更新到查到的提交、重启 |

## 后台的模块

| 文件 | 职责 |
|---|---|
| `server.py` | HTTP 服务：`POST /api/call`、`GET /api/events`（SSE）、静态文件、`/theme/`、扩展登记的 `POST` 路由（如 `/mcp`） |
| `registry.py` | 命令注册、`set_state()`、`notify()`、启动 / 退出钩子、Hub 场景订阅、组件状态摘要 |
| `extensions.py` | 读 `extension.ini`，校验壳版本范围，按 `order` 和 `requires` 挂载；只把 html/js/css/图片发给页面 |
| `core.py` | 宿主自带命令：扩展清单、宿主快照、视口导航、Hub 传送、异步决策、壁纸信息 |
| `code_update.py` | 运行中更新：比磁盘上的代码和正在运行的版本（文件指纹），按扩展重新挂载（`extensions.reload`，连同依赖者） |
| `access_control.py` | 窗口 Tag 与授权文件夹的单一状态源；MCP 调用前置门阀 `authorize()` |
| `ui.py` | 界面偏好 `ui.json`：排版、分页、按钮、快捷方式、皮肤 |
| `events.py` | 后台到页面的事件推送，任何线程可调 |
| `desktop.py` | 当前桌面壁纸和铺法，给磨砂控件对齐用 |
| `native.py` | 文件 / 文件夹选择框、另存为、剪贴板、默认程序打开 |
| `paths.py` | 用户数据目录：`user_file()`、`task_dir()`、`resource()` |

## 界面的宿主模块

| 文件 | 职责 |
|---|---|
| `main.js` | 页面外框：设置、导入插件、钉在桌面、磨砂对齐、宿主快照 |
| `extension_host.js` | 按扩展清单生成按钮组，挂载子窗口、面板、脚本，分发后台状态；运行中更新时就地换掉单个扩展（`remount`） |
| `code_update.js` | 顶栏「更新」：定时查远端和本地改动，按最小范围生效（换扩展 / 重新加载页面 / 重启） |
| `layout.js` | 分页自由排版：拖动、拉伸、吸附、折叠、推挤；`setHostInsets()`、`setLayoutParticipation()`、`navigateTo()` |
| `pages.js` | 分页里的内容：卡片、按钮拖动换位、快捷方式 |
| `stick.js` | 钉住窗口的底板和状态机（Win32 那半边在壳） |
| `hub.js` | Send to Hub：一次性截图和语义结构，继承 Tag，交给 layout 做实体迁移 |
| `permissions.js` / `window_permissions_ui.js` | Tag 权限的前端镜像和「…」菜单、集中审计表；真正的拒绝在后端门阀 |
| `window_matching.js` | 账号型 / 多实例原生窗口的候选验证注册表 |
| `interaction.js` | 编辑区内部滚动不穿透到画布 |
| `resource_saver.js` | 「省资源」状态：游戏模式这类扩展声明，WebView 这类扩展响应 |
| `extension_lifecycle.js` | 扩展脚本的逆序、幂等、失败隔离卸载 |
| `api.js` | `call(cmd, args)` 和 `on(event, fn)` |
| `wallpaper.html` + `wallpaper/` | 动态壁纸底图页和打包好的渲染器 |

## 扩展契约（摘要）

一个扩展是 `extension/<id>/` 下的文件夹，`extension.ini` 声明：`[extension]`（id、必填的 `shell` 版本范围、分类、顺序、依赖）、`[functions]`（界面能调的 Python 函数）、`[web]`（html / panel / script / style、外观 glass|bare、排版 managed|floating）、`[button.*]`（按钮、对话框、状态绑定、独立窗口）、`[component]`（组件名，英文驼峰）。

扩展脚本是 ES 模块，导出 `init` / `dispose` / `open` / `onState`。Python 侧用 `registry` 的 `set_state`、`notify`、`on_startup`、`on_shutdown`、`on_hub_scene`，用 `paths` 定位文件，用 `extensions.module("mcp")` 注册工具。完整规范见 `../extension/README.md`。

WebView 下的网站专用逻辑是**子插件**：`extension/webview/plugins/<id>/plugin.ini`，声明 host、适配脚本、状态白名单、方法；核心和壳都不认具体网站。

## 通信

| 谁 ↔ 谁 | 方式 |
|---|---|
| 界面 ↔ 后台 | `POST /api/call {cmd, args}`；`GET /api/events` 的 SSE（`state`、`notify`、`component_state`、扩展自定义事件）；Cookie 鉴权 |
| 界面 ↔ 壳 | Tauri `invoke`（钉住窗口、WebView 分页、命中区、壁纸开关）和壳发出的窗口事件（`winauto-wheel`、`webview-page-state`、`winauto-extensions-imported`） |
| 后台 ↔ 壳 | 启动时的环境变量和 stdout 就绪行；退出时 stdin EOF |
| Agent ↔ 后台 | MCP：对话 Agent 直接调工具函数；CLI 经 `mcp/stdio_bridge.py` 转发到 `POST /mcp`（Bearer 令牌，地址在 `mcp.json`）；外部 MCP 客户端直连 `POST /mcp` |
| 扩展 ↔ 扩展 | `requires` 声明依赖，`extensions.module(id)` 取模块；界面侧经 `/layout.js`、`/permissions.js`、`/resource_saver.js`、`/window_matching.js` 这些宿主接口，不直接读对方 DOM |
| 底图窗口 ↔ 主界面 | 动态壁纸的 SharedWorker 画底图窗口的画布，主界面经 BroadcastChannel 每秒收一张截图做磨砂玻璃 |

## 横切机制

- **宿主快照**：页面在排版、滚动、窗口变化时上报 `pages / windows / viewport`，后台并上组件状态摘要，广播 `winauto-host-snapshot`；扩展和 Agent 读同一份，不自己维护坐标。见 `agent_mechanism/host_snapshot.md`。
- **权限门阀**：Tag（read / use）和授权文件夹（read / write）在 `access_control.py`，`authorize()` 在每个 MCP 工具函数执行前判定。见 `agent_mechanism/permissions.md`。
- **组件与表达式**：MCP 工具可同时登记为组件方法 `Component.method(...)`，计划任务表达式按此直接执行，不经过模型。见 `agent_mechanism/mcp_tools.md`。
- **主题**：扩展 CSS 只能用主题变量，两道测试点名违规；例外要登记。见 `../theme/theme_exception.md`。
- **省资源**：任一来源声明后整个界面少占资源，正在出声的按请求保留。
- **运行中更新**：壳查和拉代码，后台比文件指纹、按扩展卸下重挂（复用 `on_shutdown` / `on_startup`、`dispose` / `init`），界面就地换分页；改了后台才重启。见 `../shell/README.md`「运行中更新」。
- **版本契约**：壳版本在 `shell/src-tauri/Cargo.toml` 和 `tauri.conf.json`（现为 0.1.4），扩展的 `shell` 范围必填；WebView 子插件另有 `webview` 契约版本（1.0.0）。

## 数据放哪

| 位置 | 内容 | 更新时 |
|---|---|---|
| `%LOCALAPPDATA%\Programs\WinAuto` | 安装的壳、内置 python312 | 重装时替换 |
| `%LOCALAPPDATA%\WinAuto\app` | 从 GitHub 拉的代码 | 每次启动 reset --hard |
| `%LOCALAPPDATA%\WinAuto\` | venv、logs、tools（便携 git） | 保留 |
| `%APPDATA%\WinAuto\` | 用户数据（后台工作目录） | 不动 |

用户数据目录里的主要文件：`config.ini`、`key.txt`、`credentials.json`、`ui.json`（界面偏好）、`access-control.json`（权限）、`ai.json` 和 `keys\api.key`（AI 配置，Key 用 DPAPI 加密）、`chats\`（对话）、`schedules.json`、`agent_memories.json`、`keysisuhive.bin`（VisuHive 登录凭证和记事本数据钥匙，DPAPI 加密）、`visuhive-sync.json`（记事本同步的对账记录）、`mcp.json`（MCP 地址和令牌）、`webviews.json`、`game-mode.json`、`layout-policy.json`、`auto-tracking.json`、`presence.json`、`task\`（表格和文档）。程序会写回的文件一律在这里，代码目录会被覆盖。

## 分支与部署

- `main` 是开发分支，直接推，不走 PR。
- `release` 是安装版默认每次启动拉的分支，只挑验证过的提交过去；任何时候都要能构建、能运行。设置里选了 beta 的安装版改拉 `main`。
- 壳有改动时要重新打包（`scripts\A-编译.cmd`）并在各台机器重装；纯界面和 Python 改动推 `release` 即生效。
