# 隔离宿主测试实例

调试实例可与安装版 WinAuto 同时运行，且不会读取安装版的窗口绑定、用户设置或 WebView2 登录 profile。必须同时设置以下变量，不能只设置其中一部分：

```powershell
$testRoot = Join-Path ([System.IO.Path]::GetTempPath()) ("winauto-test-" + [guid]::NewGuid().ToString("N"))
$env:WINAUTO_TEST_INSTANCE = "astra-glow"
$env:WINAUTO_DEV_DIR = "C:\Projects\visuhive-assistant\windows"
$env:WINAUTO_DATA_DIR = Join-Path $testRoot "user"
$env:WINAUTO_RUNTIME_DIR = Join-Path $testRoot "runtime"
$env:WINAUTO_NO_STARTUP = "1"
$env:WINAUTO_TEST_STARTUP_EXTENSIONS = "mcp" # 可选：只运行列出的无副作用扩展启动钩子
$env:WINAUTO_TEST_WINDOWED = "1"
New-Item -ItemType Directory -Force -Path $env:WINAUTO_DATA_DIR,$env:WINAUTO_RUNTIME_DIR | Out-Null
& "C:\Projects\visuhive-assistant\windows\shell\src-tauri\target\debug\winauto.exe"
```

`WINAUTO_TEST_INSTANCE` 只能包含小写字母、数字和连字符，最长 40 个字符。宿主会把它转换为独立应用标识 `com.nice9tian.winauto.test.<name>`，因此 single-instance 隐藏窗口、WebView2 profile 和窗口状态文件均不会与安装版冲突。`WINAUTO_DATA_DIR` 隔离 `ui.json`、窗口绑定和扩展数据；`WINAUTO_RUNTIME_DIR` 隔离日志与 venv。测试实例必须在自己的 runtime 内创建 venv，严禁复用 `%LOCALAPPDATA%\WinAuto\venv` 等安装版目录。

`WINAUTO_TEST_STARTUP_EXTENSIONS` 仅在同时设置 `WINAUTO_NO_STARTUP` 时使用，按逗号分隔扩展 id；它让测试只启用所需服务元数据发布（例如 `mcp`），不启动欢迎讲述、窗口监控等无关自动化。

`WINAUTO_TEST_WINDOWED=1` 只是自动化测试模式，不代表正常透明桌面模式存在黑屏问题。它把宿主改为普通不透明、有边框、任务栏可见的窗口，跳过桌面层附着与点击穿透，并允许右上角关闭按钮走正常退出路径；原生 stick 附着与进程遥测仍保留。

测试实例启动时没有任何保存过的钉住窗口。只应钉住测试进程；不要选择用户现有的常用应用窗口。关闭测试实例后，壳会按正常退出路径释放由该实例钉住的测试窗口并关闭自己的后台进程。临时目录可以在确认实例已经退出后删除。

2026-09-20 已执行两类真实隔离冒烟：一类用窗口化宿主钉入自建测试进程，验证资源遥测和正常退出；另一类使用预置 `webviews.json` 启动通用原生 WebView/YouTube Music。首次试验曾误把安装版 venv 当作可复用测试环境，发现后立即停止进程并恢复原安装 venv；调试重建副本保留为 `venv.debug-1789862728`。当前实现已删除可外指 venv 的配置入口，测试实例只能使用自己的 `WINAUTO_RUNTIME_DIR\venv`，避免再次影响安装版。
