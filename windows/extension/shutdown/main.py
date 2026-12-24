"""定时关机 / 待机。

也注册成组件 Shutdown（be_read / schedule / cancel）：Agent 和计划任务能定时、能看还剩多久、能撤销。"""
from __future__ import annotations

import subprocess
import threading
import time

import extensions
from registry import UserError

CREATE_NO_WINDOW = 0x08000000   # 后台没有控制台，子进程不加这个会弹黑窗
ACTION_LABELS = {"Shutdown": "关机", "Sleep": "待机"}

_lock = threading.Lock()
# 这次运行里设下、还没撤销的定时：{"action", "at"（到点的 epoch 秒）, "process"（待机的等待进程）}
_pending: dict | None = None


def scheduled_shutdown(hours="0", minutes="0", action="Shutdown"):
    global _pending
    try:
        hours, minutes = int(hours), int(minutes)
    except (TypeError, ValueError):
        raise UserError("请输入有效的数字")
    total_seconds = hours * 3600 + minutes * 60
    if total_seconds <= 0:
        raise UserError("时间必须大于0")

    if action == "Shutdown":
        subprocess.Popen(["shutdown", "/s", "/t", str(total_seconds)], creationflags=CREATE_NO_WINDOW)
        with _lock:
            _pending = {"action": action, "at": time.time() + total_seconds, "process": None}
        return f"将在 {hours}小时{minutes}分钟 后关机"
    # Sleep 需要先等待，再执行休眠
    process = subprocess.Popen(
        ["powershell", "-NoProfile", "-Command",
         f"Start-Sleep -Seconds {total_seconds}; rundll32.exe powrprof.dll,SetSuspendState 0,1,0"],
        creationflags=CREATE_NO_WINDOW)
    with _lock:
        _pending = {"action": "Sleep", "at": time.time() + total_seconds, "process": process}
    return f"将在 {hours}小时{minutes}分钟 后待机"


def shutdown_status():
    """这次运行里设下的定时；到点或撤销后为 None。在 WinAuto 之外设的关机看不到。"""
    with _lock:
        pending = _pending
        if pending is None:
            return {"pending": None}
        remaining = int(pending["at"] - time.time())
        if remaining <= 0 or (pending["process"] is not None and pending["process"].poll() is not None):
            return {"pending": None}
        return {"pending": {"action": pending["action"], "label": ACTION_LABELS[pending["action"]],
                            "remainingSeconds": remaining}}


def shutdown_cancel():
    global _pending
    with _lock:
        pending, _pending = _pending, None
    if pending is None:
        raise UserError("没有用 WinAuto 设下的定时关机/待机")
    if pending["process"] is not None:
        pending["process"].terminate()
    else:
        subprocess.Popen(["shutdown", "/a"], creationflags=CREATE_NO_WINDOW)
    return f"已撤销定时{ACTION_LABELS[pending['action']]}"


def _register_tools():
    try:
        mcp = extensions.module("mcp")
    except UserError:   # 单独 import 本文件测试时没有 MCP
        return

    @mcp.tool("shutdown_status", "读取用 WinAuto 设下、还没到点的定时关机/待机（action、还剩多少秒）；pending 为空表示没有",
              access="read", component="Shutdown", method="be_read")
    def tool_status():
        return shutdown_status()

    @mcp.tool("shutdown_schedule", "定时关机或待机，和「定时关机/待机」对话框一样；到点电脑会关机或睡眠，没保存的工作会丢，先和用户确认",
              {"hours": {"type": "integer", "description": "几小时后"},
               "minutes": {"type": "integer", "description": "再加几分钟"},
               "action": {"type": "string", "enum": ["Shutdown", "Sleep"], "description": "Shutdown 关机 / Sleep 待机"}},
              ["action"], access="use",
              component="Shutdown", method="schedule", describe="{hours} 小时 {minutes} 分钟后 {action}")
    def tool_schedule(action, hours=0, minutes=0):
        return scheduled_shutdown(hours, minutes, action)

    @mcp.tool("shutdown_cancel", "撤销用 WinAuto 设下的定时关机/待机", access="use",
              component="Shutdown", method="cancel", describe="撤销定时关机/待机")
    def tool_cancel():
        return shutdown_cancel()


_register_tools()
