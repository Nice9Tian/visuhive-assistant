# 归档

不再使用、仅供查阅的旧版本代码。

## qt/ — PySide6 桌面版（2026-09 前）

| 文件 | 说明 |
|---|---|
| `main_windows.py` | Qt 主窗口：按钮网格、数据表格、托盘、各功能对话框 |
| `ui_config.ini` | 主窗口布局配置（Type/Row/Col/Func） |
| `launcher/` | Qt C++ 发布启动器（拉代码、装依赖、捆绑 python312） |
| `launcher_ui.inf` | 启动器界面配置 |
| `run.bat` | 本机直接启动 Qt 版的脚本 |

现行版本：`shell/`（Tauri 壳 + 安装包）、`backend/`（Python 后台）、`web/`（HTML 界面）。
根目录的业务模块（AIservice、win32_auto、win_language 等）两版共用，已去掉 Qt 依赖；
`video_toolkits.py`、`CodeX_SetUp.py`、`AI_Speaker.py`、`monitor_service.py`、`timer_reminder.py`
原来的 Qt 写法见提交 af7059d，所以这里的 `main_windows.py` 已不能直接运行。
