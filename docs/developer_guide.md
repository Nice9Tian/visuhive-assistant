# 开发指南（developer_guide）

给修改本仓库的开发者（人或 coding agent）的规则。只有本文的「硬规则」「验证」「提交与发布」是必须守的；`docs/` 里别的文档都是说明，帮你了解现状，不是开工前的关卡。

## 文档的地位

项目早期用「一级 / 二级 / 三级语义」和「用户拍板后才开工」约束整个项目。现在项目已经走上正轨，日常是增加或修改扩展，2026-12-02 起这套分级改为**说明文档，不再强制**：

- **代码为准。** 文档和代码对不上时以代码为准；顺手把文档改对，改不过来就在汇报里提一句哪份过时了。
- 产品目的、用户工作流、架构（`product_purpose.md`、`user-workflow.md`、`architecture.md`）、功能清单（`product_features.md`、`extension_features/`）、用户操作（`extension_user_workflow/`）、机制（`extension_mechanism/`、`agent_mechanism/`）都是**参考**：用来弄清这个产品是什么、某个扩展现在怎么工作。
- 不再要求：开工前编写正式施工计划、每个扩展三份同名文档、先起草二级等用户拍板、执行中标〔裁〕。觉得有用可以照旧写，不写不算违规。
- 改了扩展的行为，顺手更新它的说明（扩展文件夹的 README、`extension_mechanism/<id>.md` 里过时的那几句），别让说明越来越偏。新术语照旧进 `glossary.md`。

### 什么时候先问用户

- **先说再做**：用户会明显感到不同的改动，比如去掉或大改一个已有功能、改变用户每天的操作主线、动到整体架构（壳 / 后台 / 界面 / 扩展的分工、启动链、数据放哪）。
- **直接做**：新增扩展或功能、改进已有扩展、修 Bug。做完在汇报里说清楚用户会看到什么变化。
- 拿不准的按「先说再做」。

## 先读什么

按改动范围挑着读，不用通读 `docs/`。

| 改动范围 | 可以先看 |
|---|---|
| 新扩展、改扩展 | `../extension/README.md`（契约，必读）、`../theme/theme_exception.md`（外观规则，必读）；想了解现状再看 `extension_mechanism/<id>.md`、`extension_features/<id>.md` |
| 壳（Rust） | `../shell/README.md`（启动链、构建、打包重装）、`../shell/ISOLATED_TESTING.md`（隔离实例） |
| Agent、MCP、计划任务、权限、Hub | `agent_mechanism/` 里对应的一页 |
| 排版、钉住窗口 | `architecture.md` 的界面模块表，`web/layout.js`、`web/stick.js` 文件头注释 |
| WebView 子插件 | `../extension/README.md`「通用原生 WebView」一节 |
| 术语和界面文案 | `glossary.md` |
| 不知道产品整体是什么 | `product_purpose.md`、`user-workflow.md`、`architecture.md` |

## 硬规则

这些有测试守着，或者违反了会丢数据、出安全问题、让程序起不来，必须守。

### 归属

- **功能进扩展。** 壳、后台、界面三层不认具体扩展和网站；出现「if 扩展 id == …」「if host == …」就是放错了地方。网站专用逻辑做成 WebView 子插件。
- **共享模块留根目录。** `AIservice.py`、`win32_auto.py`、`google_excle.py`、`small_.py` 被后台和多个扩展 import，不搬、不改名。
- **程序会写回的文件放用户数据目录。** 代码目录每次启动被 `reset --hard` 覆盖。用 `paths.user_file()` / `task_dir()` / `resource()`，不用 `__file__` 定位可写文件。
- **密钥和本机信息不进仓库。** `key.txt`、`credentials.json`、扩展文件夹里的 `*.json` 都在 `.gitignore`；本机环境的怪癖写在不入库的地方。
- **验收证据不入库。** 截图和测试报告写到本地 `artifacts/`（已 gitignore）。

### 扩展

- `extension.ini` 的 `shell` 版本范围必填；缺了、格式错、不兼容都不会加载。改壳的兼容边界时同步改各扩展。
- 注册 MCP 工具的扩展写 `requires = mcp`。工具的 `access` 按真实行为填 `read / write / use`；`be_read` 必须 `read`，`be_write` 必须 `write`。`describe` 模板给用户看，执行永远按表达式本身。
- 组件名英文驼峰、全局唯一；多实例组件要提供 `instances`，不然表达式无法指明。
- 声明了界面（按钮、子窗口、面板）的扩展同时声明 MCP 调用方式：`[component]` 加 `be_read` 和至少一个动作方法，界面上能做的事 Agent 都能做；只有要用户亲手挑文件、在别的程序里确认的操作例外，用户定过只读的登记在测试的 `READ_ONLY_BY_DECISION`。`backend/test_extension_mcp_contract.py` 会点名。细则见 `../extension/README.md`「界面和 MCP 成对声明」。这条是 Issue #14 定下的。
- 界面脚本的 `dispose(reason)` 必须幂等：释放原生窗口、计时器、全局监听（运行中更新靠它就地换扩展）。持有原生资源的扩展在下一次 `init` 前恢复旧页面遗留的瞬态资源。
- 不自建桌面坐标：读宿主快照，跳转调 `viewport_navigate`，放 overlay 用 `setHostInsets`。不扫全机进程：读 `winauto-process-telemetry`。
- 账号型或多实例的原生程序必须在 `/window_matching.js` 注册验证器，不能只靠标题、exe、class。
- 需要整个界面少占资源时用 `/resource_saver.js` 声明；响应方按请求保留正在出声的。
- 复杂扩展在自己文件夹放 `README.md`，写清依赖、测试怎么跑、已知边界。

### 外观

- 扩展 CSS 只能用主题变量画颜色、阴影、线条；控件不另外画底色。写死颜色的，`backend/test_extension_theme.py` 和 `web/test_extension_theme.cjs` 会点名。
- 确实要例外：规则前写 `/* 主题例外：理由 */`，在 `web/test_extension_theme.cjs` 的 `ALLOWED` 登记，在 `../theme/theme_exception.md` 的清单加一行。
- 改任何控件都跑主题检查。这条是「关闭蓝牙」按钮发灰那次定下的。

### 权限

- Agent 能做的一切都是 MCP 工具，都经 `access_control.authorize()`。不加绕过门阀的路径，前端的权限状态只是镜像。
- 工具要写明作用的分页（`targets` 或 `target_arg`），门阀才知道该看哪个 Tag。`target_arg` 是可选参数时，在参数声明里写 `default`，没传时门阀按它看。
- 只读 Tag 和只读目录上的写操作在函数执行前拒绝，抛给模型明确的错误文字。

## 验证

进入 `main` 的代码要过下面的基线。系统 PATH 上没有 `python`，用安装版的 venv。

| 项 | 命令 | 什么时候必跑 |
|---|---|---|
| Runner 单测 | `python3 -m unittest discover -s runner/test -p "test_*.py"`（Linux、Python 3.10+） | 改 `runner/` |
| Runner 与真实 BFF 联调 | `node --test runner/test/*.e2e.test.mjs`（非 root，依赖安装见 [运行器说明](../runner/README.md)） | 改运行器或对应 BFF 桥接协议 |
| 后端单测 | `%LOCALAPPDATA%\WinAuto\venv\Scripts\python.exe -m unittest discover -s backend -p "test_*.py"` | 每次 |
| 扩展 Python 测试 | 同上，`-s extension/<id>`，`PYTHONPATH=backend` | 改到那个扩展 |
| 主题检查 | `backend/test_extension_theme.py`、`web/test_extension_theme.cjs` | 改到任何 CSS 或控件 |
| 界面浏览器测试 | `node devserver/run_browser_tests.mjs` 一次跑完 `web/test_*.cjs` 和扩展的 `test_*.cjs`（Windows 用 Edge 无头，`NODE_PATH` 指向 Playwright；Linux 设 `WINAUTO_TEST_CHROME=/usr/bin/google-chrome`；`WEATHER_PYTHON` / `GLOW_PYTHON` 指向 venv；新 worktree 里没编译壳时，流光的原生测试用 `GLOW_PROBE` 指向编好的 `telemetry_probe.exe`） | 改到界面 |
| devserver | `node --test devserver/test_devserver.mjs` | 改到 `devserver/` |
| 壳 | `cargo test`（`shell/src-tauri`） | 改到 Rust |
| 真机验证 | 按 `../shell/ISOLATED_TESTING.md` 起隔离实例，只钉自建的测试进程 | 改到钉住窗口、遥测、WebView、退出路径 |

隔离实例必须用自己的 `WINAUTO_RUNTIME_DIR\venv`，严禁复用安装版的 venv。不结束不是自己启动的进程，不钉用户正在用的窗口。

现场约束：

- 不关闭、不操作用户现有的个人应用登录会话；需要调试多实例窗口匹配时仅使用测试进程。
- 不同时跑两次 Rust 构建，不同时操作同一个桌面实例。
- 隔离 / 模拟测试只能证明回归，不能替代真实外部反馈；汇报时分清哪些是真机验过的、哪些只在测试里验过。

Ubuntu / Linux 开发环境：

- 只做 Windows 以外也成立的部分：后台纯逻辑、扩展的纯逻辑、浏览器里跑的界面。壳、Win32 调用、钉住窗口、遥测、原生 WebView 等 Windows 专用能力，开发和验证都在 Windows 上。只能在 Windows 上用的扩展在 Linux 上挂载时记为「跳过」，不算失败；扩展代码真写错了照样算失败。
- 界面用 `devserver/` 起：后台加 Vite，改了 `web/`、扩展、主题就整页刷新。用法、开发选项（`WINAUTO_PORT`、`WINAUTO_DEV_TOKEN_FILE`、`WINAUTO_VIRTUAL_DESKTOP`、`WINAUTO_VIRTUAL_WALLPAPER`，不设时和原来一样）和安全边界都在 `../devserver/README.md`。
- Linux 上的基线：Python 3.12 的 venv 装 `requirements.txt`；后台单测和扩展测试的命令同上表，只把 python 换成 venv 里的；浏览器测试设 `WINAUTO_TEST_CHROME=/usr/bin/google-chrome`；devserver 测试同上表。已知只在 Linux 上失败、和平台无关的：`extension/webview/test_browser.cjs` 点「网页设置」时偶发超时。
- 只改了 Ubuntu 能验的部分，Ubuntu 上过了对应基线就可以推 `main`；动到 Win32 相关文件、壳或启动链的，推之前要在 Windows 上过基线并能启动。

## 提交与发布

- `main` 为主开发分支，建议通过 PR 评审并跑通测试基线后合入。
- `release` 只挑（cherry-pick）验证过的提交，不推没测好的功能。安装版跟 `release`，它任何时候都要能用。选了 beta 通道的安装版直接拉 `main`，所以推 `main` 前至少要能启动、能过基线。
- 壳有改动：改 `shell/src-tauri/Cargo.toml` 和 `tauri.conf.json` 的版本，`scripts\A-编译.cmd` 打包，各台机器重装。
- 多机开发动手前先拉取最新代码，避免两边同时重构同一模块。
- 无人值守的长时间工作：不停下来问，按证据自己定，把有争议的决定和理由写进汇报。`long_time_work/` 里原来的阶段权限、解法表、〔裁〕只作参考。
