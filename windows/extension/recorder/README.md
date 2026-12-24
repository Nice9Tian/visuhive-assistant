# 录音机（recorder）

「工具」组里的「录音机」按钮打开对话框：用默认麦克风录音（暂停 / 继续 / 停止，计时和实时音量），录音列表（播放、拖进度、双击改名），每条右侧「引用」「编辑」「删除」。修剪把框住的一段存成新录音「原名称（剪辑）」，原录音不动。

- 一级：`../../docs/extension_user_workflow/recorder.md`
- 二级：`../../docs/extension_features/recorder.md`
- 三级（机制、参数、文件格式）：`../../docs/extension_mechanism/recorder.md`

## 文件

| 文件 | 作用 |
|---|---|
| `extension.ini` | 按钮 `[button.recorder]`（`dialog = recorder`，`active_state = recorder_recording`），`requires = mcp` |
| `main.py` | 索引、分块接收（`POST /recorder/chunk`）、取文件（`POST /recorder/file`）、转码、未完成收尾、改名、修剪、删除、复制路径、MCP `recorder_list` |
| `dialog.html` / `ui.js` / `style.css` | 对话框：录音区、列表、播放、修剪编辑器 |
| `test_recorder.py` | 后台单测（有 ffmpeg 时真转码） |
| `test_browser.cjs` + `qa_server.py` | 浏览器验收：无头 Edge + 假麦克风，后台是真 `main.py`（临时用户目录、剪贴板换成记录器） |

录音存在 `%APPDATA%\WinAuto\recordings\<id>.m4a`，索引 `recordings\index.json`，录音中的分块 `recordings\.parts\<id>.webm`。

## 依赖

- `imageio-ffmpeg`（仓库根 `requirements.txt` 里已有）：转码、读时长、修剪。找不到 ffmpeg 时停止录音会报「找不到 ffmpeg」，分块保留，装好后下次启动自动收尾。
- 界面的 `MediaRecorder`（`audio/webm;codecs=opus`）和 WebView2。
- 壳 0.1.3 起主窗口自动允许自家后台页面用麦克风（`shell/src-tauri/src/media_permission.rs`），不弹框；旧壳会弹 WebView2 的权限框，点「允许」照样能录。
- `backend/native.py` 的 `set_clipboard()`（pywin32）。

## 测试

```powershell
$env:PYTHONPATH = "backend"; & "$env:LOCALAPPDATA\WinAuto\venv\Scripts\python.exe" -m unittest discover -s extension/recorder -p "test_*.py"
```

```powershell
$env:NODE_PATH = "<含 playwright 的 node_modules>"; $env:RECORDER_PYTHON = "$env:LOCALAPPDATA\WinAuto\venv\Scripts\python.exe"; $env:RECORDER_QA_DIR = "artifacts\recorder"; node extension/recorder/test_browser.cjs
```

浏览器验收会在 `RECORDER_QA_DIR` 写截图和 `report.txt`（本地，不入库）。

## 已知边界

- 只录 Windows 默认录音设备；不能选设备。
- 同一时间只录一条；正在录的那条不在列表里，不能删、不能剪。
- 录音中重载或退出时，最后不到 1 秒可能没送到后台（分块每秒一块）；崩溃时最后一块可能只写了一半，ffmpeg 解码到断点为止。
- 修剪重新编码一次 AAC，有极小的音质损失；精度 0.1 秒。
- 整个文件读进内存再交给界面播放（`/recorder/file`），很长的录音（一小时约 60 MB）打开会慢一点。
- 「录音机」按钮拖到别的分页后，`recorder_list` 的 `targets` 仍是 `group:工具`（只读工具，不影响门阀判断）。
- 删除不进回收站，不能撤回。
