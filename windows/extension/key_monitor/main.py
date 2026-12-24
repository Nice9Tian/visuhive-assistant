"""键鼠监控：另起一个进程运行本文件夹里的 key_monitor.py（Ctrl+F1/F2 把鼠标移到指定屏幕）。

也注册成组件 KeyMonitor（be_read / start / stop）。"""
from __future__ import annotations

import subprocess
import sys
from pathlib import Path

import extensions
from registry import UserError, on_shutdown, set_state

HERE = Path(__file__).resolve().parent
CREATE_NO_WINDOW = 0x08000000   # 后台没有控制台，子进程不加这个会弹黑窗

_process = None
set_state(key_monitor=False)


def toggle_key_monitor():
    """启动或停止 key_monitor.py"""
    global _process

    if _process is None:
        try:
            _process = subprocess.Popen(
                [sys.executable, str(HERE / "key_monitor.py")], creationflags=CREATE_NO_WINDOW)
        except Exception as e:
            print(f"[key_monitor] 启动失败: {e}")
            raise UserError(f"启动键鼠监控失败: {e}")
        print(f"[key_monitor] 已启动，PID: {_process.pid}")
        set_state(key_monitor=True)
    else:
        _stop()


def _stop():
    global _process
    if _process is None:
        return
    try:
        _process.terminate()
        _process.wait(timeout=2)
    except Exception as e:
        print(f"[key_monitor] 停止失败: {e}，尝试强制结束")
        try:
            _process.kill()
            _process.wait(timeout=2)
        except Exception:
            raise UserError(f"停止键鼠监控失败: {e}")
    print("[key_monitor] 已停止")
    _process = None
    set_state(key_monitor=False)


@on_shutdown
def stop_on_exit():
    _stop()


def _register_tools():
    try:
        mcp = extensions.module("mcp")
    except UserError:   # 单独 import 本文件测试时没有 MCP
        return

    @mcp.tool("key_monitor_status", "读取键鼠监控（Ctrl+F1/F2 把鼠标移到指定屏幕）是否在运行", access="read",
              component="KeyMonitor", method="be_read")
    def tool_status():
        return {"running": _process is not None}

    @mcp.tool("key_monitor_start", "开启键鼠监控（和点「键鼠监控」按钮一样）；已经开着就不动", access="use",
              component="KeyMonitor", method="start", describe="开启键鼠监控")
    def tool_start():
        if _process is not None:
            return "键鼠监控已经开着"
        toggle_key_monitor()
        return "已开启键鼠监控"

    @mcp.tool("key_monitor_stop", "停止键鼠监控（和点「停止监控」按钮一样）；没开就不动", access="use",
              component="KeyMonitor", method="stop", describe="停止键鼠监控")
    def tool_stop():
        if _process is None:
            return "键鼠监控没有开"
        _stop()
        return "已停止键鼠监控"


_register_tools()
