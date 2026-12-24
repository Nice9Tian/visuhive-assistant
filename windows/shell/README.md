# WinAuto 壳（Tauri）

用户安装的只有这个壳。界面（`web/`）和业务逻辑（`backend/`）每次启动时从 GitHub 拉取：默认拉 **`release` 分支**，
设置里「更新通道」选了 beta 的拉 **`main`**（见下面「更新通道」）。改界面或功能只需把验证过的版本推到 `release`，
不用重新发安装包。`main` 是开发分支，只有选了 beta 的安装版会拉它。
壳本身（Rust）有改动时，`release` 上的代码可能依赖新壳，这时要重新打包并在各台机器上重装。

```
WinAuto.exe 启动
 1. 把老版本留在代码目录里的用户文件迁到用户数据目录（只做一次，不覆盖已有文件）
 2. 按更新通道拉 release（默认）或 main（beta）分支代码到 %LOCALAPPDATA%\WinAuto\app
    （git clone/fetch + reset --hard；失败用本地旧版本）
 3. 用仓库里的 .default 模板补齐缺的用户文件
 4. 用内置 python312 创建 %LOCALAPPDATA%\WinAuto\venv
 5. requirements.txt 变化时 pip install
 6. 启动 backend/server.py（仅监听 127.0.0.1，token 换 Cookie 鉴权）
 7. 窗口从进度页（bootstrap/index.html）切到后台提供的 web/index.html
```

界面起来后关闭窗口只缩到托盘，托盘左键显示、右键菜单「退出」。退出时壳关闭后台的 stdin，
Python 执行退出钩子（恢复中文输入法、停止监控等）后退出，最多等 20 秒。

## 目录分工

| 位置 | 内容 | 更新时 |
| --- | --- | --- |
| `%LOCALAPPDATA%\Programs\WinAuto` | 安装的程序：winauto.exe、python312 | 重装时替换 |
| `%LOCALAPPDATA%\WinAuto\app` | 从 GitHub 拉取的代码 | **每次 `reset --hard` 覆盖** |
| `%LOCALAPPDATA%\WinAuto\` | venv、logs、tools（便携版 git） | 保留 |
| `%APPDATA%\WinAuto\` | 用户数据：config.ini、key.txt、credentials.json、<br>Prompt_config.ini、audio_device_config.ini、task\ | **不动** |
| `%APPDATA%\WinAuto\update-channel` | 壳自己记的更新通道标记文件：内容是 `beta` 就拉 `main`，没有这个文件就拉 `release` | 设置里切换时写 / 删 |
| `%APPDATA%\WinAuto\wallpaper-off` | 壳自己记的「动态壁纸已关」标记文件 | 开关动态壁纸时删 / 写 |

程序会写回的文件一律放用户数据目录 —— 代码目录每次更新都会被 `git reset --hard` 覆盖，
放那里的用户设置和任务数据会丢。后台的工作目录就是用户数据目录，所以按相对路径读写的代码
不用改；用 `__file__` 定位的地方走 `backend/paths.py` 的 `user_file()` / `task_dir()`。

仓库里的 `*.default.*` 是模板，**只在用户数据目录缺对应文件时**才复制过去，不会覆盖。

日志：`%LOCALAPPDATA%\WinAuto\logs\winauto.log`（每次启动覆盖）。

WebView2 的数据（Cookie、登录状态）在 `%LOCALAPPDATA%\com.nice9tian.winauto\EBWebView`。
开机自启时这些文件可能正被别的程序扫着，WebView2 打不开就会整个退到内存模式（页面照常、登录不保存），
所以壳建窗口前先等它们空出来（最多 30 秒），界面起来 20 秒后再确认一次，没挂上就自动重启一次；
两种情况日志里都有 `[start]` / `[webview]` 记录。

主窗口的 WebView2 权限请求：只有麦克风、且请求来自壳打开的后台地址（`http://127.0.0.1:<后台端口>`，协议主机端口都相同）时直接允许，不弹框（`src/media_permission.rs`，录音机扩展用）。别的网站、别的权限照 WebView2 默认处理。后台端口每次启动都变，WebView2 记住的「允许」按网址算，所以要壳来接管，不能靠用户点一次。

### 新装的机器要手动放两个文件

`key.txt` 和 `credentials.json` 在 `.gitignore` 里，**不会出现在拉取下来的代码目录中**，
所以自动迁移也搬不到它们（只有以前手动放在旧代码目录里的那份能被搬走）。
新机器上必须自己放进 `%APPDATA%\WinAuto\`：

| 文件 | 缺了会怎样 |
| --- | --- |
| `key.txt` | AI 相关全部不可用：讲述、定时播报、AI 工作总结 |
| `credentials.json` | Google Sheets 云端同步不可用，表格退回「仅本地」 |

`key.txt` 的格式：

```
base_url="https://api.example.com/v1"
api_key="sk-..."
google_key="..."
```

注意 `base_url` 要指向当前有效的服务地址 —— 服务商迁移站点后老地址会返回 403，
而这个失败目前只写日志、界面上看不出来。

## 更新通道

设置里的「更新通道」二选一：release（默认）拉 `release` 分支，beta 拉 `main` 分支，下次启动生效，不自动重启。

* **记在哪**：壳自己记，不进后台的 `ui.json`（这个设置由壳执行；分层是「壳 ← 后台 ← 界面，下层不认上层」）。
  用户数据目录（安装版 `%APPDATA%\WinAuto`，隔离实例是 `WINAUTO_DATA_DIR`）里的标记文件 `update-channel`：
  内容去掉首尾空白后正好是 `beta` → 拉 `main`；文件不存在、读不到、别的内容（包括大写 `BETA`）→ 拉 `release`。
  和 `wallpaper-off` 同一套写法（`main.rs` 的 `update_channel` / `branch_for_channel`）。
* **两个命令**：`update_channel_get() -> "release" | "beta"`；`set_update_channel(channel)` 只收 `release` / `beta`，
  beta 写标记文件，release 删掉它，别的值报错、不动原来的选择。`capabilities/main.json` 里是
  `allow-update-channel-get`、`allow-set-update-channel`。
* **拉取**：`git_sync` 的 clone（`--branch <分支>`）和 fetch（`fetch --depth 1 origin <分支>` + `reset --hard FETCH_HEAD`）
  都用通道对应的分支。已有的浅克隆是单分支的，但 fetch 显式写分支名不受 refspec 限制，所以 release ↔ main 两个方向切换
  都不用重新 clone。拉不到照旧用本地旧版本。启动进度页显示「正在检查更新（beta）…」，日志 `winauto.log` 有一行
  `[sync] 更新通道 beta：拉取 main 分支`；在设置里切换时记一行 `[update] 更新通道改为 …，下次启动生效`。
* **界面**：设置对话框「动态壁纸帧率」之后一行（`web/update_channel.js`，`setupUiSettings` 调它）。
  有 `window.__TAURI__` 且 `update_channel_get` 调得通才显示；老壳（0.1.0 没有这个命令）和纯浏览器里整行藏着、不报错——
  改动进了 `release` 后，还没重装壳的机器会先拉到新界面。点另一个按钮先调 `set_update_channel`，成功才切高亮，失败弹提示。
  浏览器测试：`web/test_update_channel.cjs`。

## 运行中更新

顶栏「更新」按钮（`web/code_update.js`）：不关 WinAuto 就能用上新版本，只重新加载变了的部分。壳只管 git，三个命令在
`src/code_update.rs`，`capabilities/main.json` 里是 `allow-code-update-check`、`allow-code-update-apply`、`allow-restart-app`（壳 0.1.4 起；
老壳没有这三个命令，界面只看后台报的本地改动）。

* **`code_update_check()`**：`git fetch --depth 1 origin <通道分支>`（通道是这次启动时拉的那条，设置里切通道照旧下次启动才生效），回 `{mode: "git", channel, branch, current, latest, files}`；
  `files` 是 `git diff --name-only HEAD FETCH_HEAD`（两个提交都在本地，浅克隆也能比）。带 `GIT_TERMINAL_PROMPT=0`、`GCM_INTERACTIVE=never`，
  凭据不在就失败、不弹登录框，超时 60 秒。开发模式（`WINAUTO_DEV_DIR`）不 fetch，只回 `{mode: "dev", channel, branch}`。
  查成功就记下这次的分支和 `latest`，查失败（断网、没凭据）就清掉——git fetch 失败会把 `FETCH_HEAD` 清成空文件，所以 apply 不读它。界面启动 15 秒后查一次，之后每 30 分钟。
* **`code_update_apply(latest)`**：只收 40 位提交号，并且必须等于上一次查成功时记下的 `latest`（上一次查失败、或中间又查到更新的版本，
  回「要更新的版本已经变了，请重新检查更新」）；再用 `git cat-file -e <latest>^{commit}` 确认提交还在本地，然后
  `reset --hard <latest>`，再 `extensions::refresh` 刷新扩展清单（新版本可能多了、少了内置扩展）。不重启，日志记一行 `[update] 运行中更新到 …`。
* **`restart_app()`**：后台代码或依赖变了时用。从另开的线程调 `app.restart()`，这样会走 `RunEvent::Exit`（还原贴住的窗口、关后台 stdin 跑退出钩子），
  重启后照常拉代码、装依赖。
* 查和应用共用一把锁（锁里放的就是上一次查成功的结果），不会两个 fetch 抢 `FETCH_HEAD`。`boot()` 拉好代码后用 `code_update::set_code_dir`
  登记代码目录、用户数据目录、是否开发模式和这次启动的更新通道。

拉下来以后怎么生效不归壳管：界面问后台 `code_changes`（`backend/code_update.py` 比文件指纹）决定只换几个扩展、重新加载页面，还是调 `restart_app`。
分档见 `../docs/plan/2026-12-01-运行中更新.md`，扩展这边的契约见 `../extension/README.md`「运行中更新」。

## 托盘快捷启动

托盘右键菜单在固定项（`显示窗口`、`导入插件…`、`动态壁纸`、`退出`）之上动态列出用户在设置里配置的快捷启动项；列表非空时下方加一条分隔线。

* **数据格式与持久化**：存在用户数据目录（`backend/paths.py` 的 `user_data_dir()`）下 `ui.json` 的 `quick_launch` 字段（由 `backend/ui.py` 统一校验与读写）。结构为数组：
  ```json
  [
    {
      "id": "ql_1",
      "name": "快捷项名称",
      "steps": [
        { "type": "open", "ext": "<扩展 id>" },
        { "type": "click", "ext": "<扩展 id>", "text": "<按钮文字>" },
        { "type": "call", "expression": "KeyMonitor.start()" }
      ]
    }
  ]
  ```
  其中 `text` 为去首尾空白后非空、长度不超过 80 的字符串；`expression` 是组件方法表达式（和计划任务同一套语法），去首尾空白后非空、不超过 1000 字，宿主只存原文、不解析。旧格式（`page`、不带 `expression` 的 `call`）与损坏数据在读写时自动丢弃，保证不崩。
* **后端接口（均走 `POST /api/call`）**：
  * `quick_launch_options()`：只读，动态返回当前已挂载扩展列表 `extensions: [{"id", "name", "category", "panel", "dialog", "detached"}, ...]`（壳、后台、界面三层均不写死任何扩展 id），以及可调用的组件方法 `components`（表达式引擎的 `catalog()`，即 `components_list`；没有引擎时为空）。
  * `quick_launch_expression_check(expression)`：编排器用，只查语法，返回 `{description, warnings}`；方法暂时不存在只给提示（晚绑定），语法错抛 `UserError`。
  * `quick_launch_run_step(item_id, step)`：执行已保存的第 `step` 步（从 1 开始，必须是 `call`）。只跑 `ui.json` 里存的表达式，不收页面传来的原文；身份 `{agentId: "quick-launch", source: "quick_launch"}`，经 MCP 的 Tag 门阀，出错抛 `UserError`。
  * 表达式引擎：宿主不认具体扩展，`registry.provide_expression_engine(engine)` 由管组件的扩展（`extension/mcp`）登记，`registry.expression_engine()` 取用；没有提供者时上面两个命令报「MCP 扩展没加载」。
  * `quick_launch_list()`：只读，返回清洗后的快捷启动项列表 `[{"id", "name", "steps"}, ...]`。
  * `ui_settings_get()` / `ui_settings_set({ quick_launch })`（及 `quick_launch_set(items)`）：读取或保存快捷启动配置，变更时通过 `backend/events.py` 广播 `"quick_launch"` SSE 事件。
* **界面与壳通信（`shell/src-tauri/src/quick_launch.rs`、`web/quick_launch.js`、`web/main.js`）**：
  * **推送菜单（界面 → 壳）**：页面启动时以及收到 `"quick_launch"` 设置变更事件后，界面调用 Tauri 命令 `set_tray_quick_launch({ items: [{ id, name }] })`（权限 `allow-set-tray-quick-launch`；纯浏览器无 `window.__TAURI__` 时自动跳过）。壳对 `id`/`name` 做去空白、空值跳过、长度与条数上限校验，并在主线程重建托盘菜单（动态项 ID 形如 `quick_launch:<id>`，下方复用 `create_tray` 创建的 `show` / `import` / `live_wallpaper` / `quit` 句柄，保证「动态壁纸」勾选框句柄不失效）。
  * **触发执行（壳 → 界面）**：用户在托盘点击 `quick_launch:<id>` 菜单项时，壳先调用 `show_main` 唤醒主窗口，再往主窗口派发 `winauto-quick-launch` 事件（载荷 `{ "id": "<id>" }`）。
  * **步骤执行引擎（`web/quick_launch.js`）**：界面收到 `winauto-quick-launch` 后按顺序执行对应条目的 `steps`：
    * `{ "type": "open", "ext": "<扩展 id>" }`：复用 `web/main.js` 的 `buttons` / `onButton`，若扩展有 `dialog` 按钮则打开其子窗口；若仅有 `panel` 分页则调用 `layout.setVisible("panel:<ext>", true)` 并 `layout.navigateTo("panel:<ext>", "smooth")` 跳过去。
    * `{ "type": "click", "ext": "<扩展 id>", "text": "<按钮文字>" }`：在当前打开的 `<dialog open>`（含上一步打开的子窗口）及 `panel:<ext>` 分页里查找可见、未禁用、`textContent` 去首尾空白后等于 `text` 的 `<button>` 并调用 `.click()`；未找到时每 100ms 重试一次，最多等待 5 秒。若该扩展的子窗口为独立窗口（`detached = true`），直接报错「独立窗口里的按钮暂不支持」。
    * `{ "type": "call", "expression": "<组件方法表达式>" }`：调 `quick_launch_run_step(id, 第几步)` 交给后台执行（`deps.runCall`）。设置编排器的这类步骤：下拉选组件方法（填好必填参数占位值的模板，同一组件多个实例时带第一个实例名），输入框可改表达式，下面显示后台 `quick_launch_expression_check` 给的描述 / 提示 / 语法错误。
    * 任一步骤失败立即停止后续步骤，并通过 `showMessage` 提示第几步及失败原因。

## 拉取需要 GitHub 凭据

仓库是私有的，匿名访问一律 404（所以没有 zip 兜底 —— 留一条永远走不通的路径只会把认证
失败伪装成「没有更新」）。壳只用 git 拉取，凭据走 Git Credential Manager：

* 机器上没有 git 时，壳会自动下载便携版 Git（自解压包，免安装、免管理员，自带凭据管理器）
  到 `%LOCALAPPDATA%\WinAuto\tools\git`；
* 首次拉取可能弹出 GitHub 登录窗口，登录一次后凭据存进 Windows 凭据管理器；
* 所有 git 操作有 180 秒超时，不会因为无人应答的登录框把启动卡死；
* 拉取失败且本地已有代码时，用本地旧版本继续启动。

手动预先登录：在任意终端执行一次
`git ls-remote https://github.com/Nice9Tian/visuhive-assistant.git`。

## 构建

一键脚本（会自动准备工具链，全部免管理员）：

```bat
scripts\A-编译.cmd       ::  出 build\WinAuto-Setup-<版本>.exe
scripts\B-安装.cmd       ::  静默安装 + 创建桌面快捷方式
```

手动构建：

```powershell
npm install
npm run prepare-python          # 不给 -Source 就自动从 NuGet 拉官方 CPython 3.12.10
npm run build                   # 产物：src-tauri\target\release\bundle\nsis\WinAuto_*_x64-setup.exe
```

工具链说明：

* Rust **MSVC 和 GNU 工具链都能编**。官方推荐 MSVC；没有 Visual Studio 又拿不到管理员
  权限时，用 `x86_64-pc-windows-gnu` + [w64devkit](https://github.com/skeeto/w64devkit)
  同样能编出来，`A-build.ps1` 会自动挑。
  GNU 目标有两个坑脚本已处理：w64devkit 没有独立的 `libgcc_eh.a`（放空归档占位）；
  链接不了 MSVC 格式的 `WebView2LoaderStatic.lib`，需要随包分发 `WebView2Loader.dll`。
* `prepare-python.ps1` 不再依赖某台机器上的本地目录，任何机器 clone 下来都能打包。
* tauri 的 NSIS 打包器会把 NSIS 下载到 `%LOCALAPPDATA%\tauri`，在受限或离线环境可能失败；
  这时 `A-build.ps1` 会回退到 `shell\installer\winauto.nsi` 自己打包，产物等价。

## 开发

```powershell
npx tauri build --debug --no-bundle
$env:WINAUTO_DEV_DIR = "C:\path\to\Win_Auto"   # 用本地仓库，不从 GitHub 拉
src-tauri\target\debug\winauto.exe
```

环境变量：

| 变量 | 作用 |
| --- | --- |
| `WINAUTO_DEV_DIR` | 直接用本地仓库目录，跳过拉取 |
| `WINAUTO_PYTHON` | 指定基础 python.exe，不用内置的 python312 |
| `WINAUTO_DATA_DIR` | 用户数据目录，默认 `%APPDATA%\WinAuto` |
| `WINAUTO_NO_STARTUP` | 只起服务，不执行启动任务（加载表格、欢迎讲述、窗口监控） |

只改前端或 Python 时不用壳：`python backend/server.py`，浏览器打开它打印的地址。

新功能：在 `backend/features/` 里用 `registry.command` 注册命令，界面状态用 `set_state()` 推送、
消息框用 `notify()`；前端用 `web/api.js` 的 `call()` / `on()` 调用。
