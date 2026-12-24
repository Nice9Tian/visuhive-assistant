"""Windows 用户在席状态源。

只读取 GetLastInputInfo 提供的“距最后一次系统输入的时间”，不记录按键、鼠标坐标或屏幕内容。
首次采样只建立基线；只有 present→away 和 away→present 才广播 away/return 变迁。
"""
from __future__ import annotations

import ctypes
import json
import threading
import time
from ctypes import wintypes
from datetime import datetime

import extensions
from paths import user_file
from registry import UserError, on_shutdown, on_startup, set_state

DEFAULT_AWAY_SECONDS = 300
MIN_AWAY_SECONDS = 30
MAX_AWAY_SECONDS = 86400
POLL_SECONDS = 1
PUBLISH_SECONDS = 15


class LASTINPUTINFO(ctypes.Structure):
    _fields_ = (("cbSize", wintypes.UINT), ("dwTime", wintypes.DWORD))


def _supported() -> bool:
    # 只有 Windows 有 GetLastInputInfo；别的系统（Ubuntu 开发机）上 ctypes 没有 windll
    return hasattr(ctypes, "windll")


def _windows_idle_seconds() -> float:
    if not _supported():
        raise OSError("本机不是 Windows，读不到系统输入状态")
    info = LASTINPUTINFO(ctypes.sizeof(LASTINPUTINFO), 0)
    if not ctypes.windll.user32.GetLastInputInfo(ctypes.byref(info)):
        raise OSError(ctypes.get_last_error(), "GetLastInputInfo 失败")
    # dwTime 是 32 位开机毫秒；模 2^32 相减可安全跨越约 49.7 天回绕。
    now = ctypes.windll.kernel32.GetTickCount64() & 0xFFFFFFFF
    elapsed_ms = (now - int(info.dwTime)) & 0xFFFFFFFF
    return elapsed_ms / 1000.0


def _iso_now() -> str:
    return datetime.now().isoformat(timespec="seconds")


class PresenceTracker:
    """可独立测试的 present/away 状态机。"""

    def __init__(self, away_after_seconds=DEFAULT_AWAY_SECONDS):
        self.away_after_seconds = _validated_threshold(away_after_seconds)
        self.status = "unknown"
        self.changed_at = ""

    def observe(self, idle_seconds, observed_at=None):
        idle = max(0.0, float(idle_seconds))
        observed_at = observed_at or _iso_now()
        next_status = "away" if idle >= self.away_after_seconds else "present"
        previous = self.status
        transition = None
        if next_status != previous:
            self.status = next_status
            self.changed_at = observed_at
            if previous == "present" and next_status == "away":
                transition = "away"
            elif previous == "away" and next_status == "present":
                transition = "return"
        return self.snapshot(idle, observed_at), transition

    def snapshot(self, idle_seconds, observed_at=None):
        return {
            "status": self.status,
            "present": self.status == "present",
            "idleSeconds": round(max(0.0, float(idle_seconds)), 1),
            "awayAfterSeconds": self.away_after_seconds,
            "changedAt": self.changed_at,
            "observedAt": observed_at or _iso_now(),
        }


def _validated_threshold(value) -> int:
    try:
        value = int(value)
    except (TypeError, ValueError) as error:
        raise UserError("离席时间必须是秒数") from error
    if not MIN_AWAY_SECONDS <= value <= MAX_AWAY_SECONDS:
        raise UserError(f"离席时间必须在 {MIN_AWAY_SECONDS} 到 {MAX_AWAY_SECONDS} 秒之间")
    return value


def _config_file():
    return user_file("presence.json")


def _load_threshold() -> int:
    try:
        value = json.loads(_config_file().read_text(encoding="utf-8")).get("awayAfterSeconds")
        return _validated_threshold(value)
    except (OSError, ValueError, AttributeError, UserError):
        return DEFAULT_AWAY_SECONDS


_lock = threading.RLock()
_subscribers: set = set()
_tracker = PresenceTracker(_load_threshold())
_last_snapshot = _tracker.snapshot(0)
_last_publish = 0.0
_stop = threading.Event()
_thread = None


def subscribe(callback):
    """订阅状态变迁：callback("away"|"return", snapshot)。返回取消函数。"""
    if not callable(callback):
        raise TypeError("callback 必须可调用")
    with _lock:
        _subscribers.add(callback)

    def unsubscribe():
        with _lock:
            _subscribers.discard(callback)
    return unsubscribe


def _sample(force_publish=False):
    global _last_snapshot, _last_publish
    idle = _windows_idle_seconds()
    with _lock:
        snapshot, transition = _tracker.observe(idle)
        _last_snapshot = snapshot
        now = time.monotonic()
        publish = force_publish or transition is not None or now - _last_publish >= PUBLISH_SECONDS
        if publish:
            _last_publish = now
        listeners = tuple(_subscribers) if transition else ()
    if publish:
        set_state(presence=snapshot)
    for callback in listeners:
        try:
            callback(transition, dict(snapshot))
        except Exception as error:
            print(f"[presence] 订阅者处理 {transition} 失败：{error}")
    return snapshot


def presence_get():
    try:
        return _sample()
    except OSError:
        with _lock:
            return {**_last_snapshot, "status": "unknown", "present": None, "error": "系统输入状态不可用"}


def presence_set_threshold(seconds=DEFAULT_AWAY_SECONDS):
    seconds = _validated_threshold(seconds)
    with _lock:
        _tracker.away_after_seconds = seconds
        _config_file().write_text(json.dumps({"awayAfterSeconds": seconds}, ensure_ascii=False, indent=2), encoding="utf-8")
    return _sample(force_publish=True)


def _loop():
    while not _stop.wait(POLL_SECONDS):
        try:
            _sample()
        except Exception as error:
            print(f"[presence] 采样失败：{error}")


@on_startup
def start():
    global _thread
    if _thread and _thread.is_alive():
        return
    if not _supported():
        # 不起每秒采样的线程：每次都会失败，只会刷日志
        set_state(presence={**_last_snapshot, "status": "unknown", "present": None, "error": "系统输入状态不可用"})
        print("[presence] 本机不是 Windows，不监控在席状态")
        return
    _stop.clear()
    try:
        _sample(force_publish=True)
    except Exception as error:
        set_state(presence={"status": "unknown", "present": None, "error": str(error)})
    _thread = threading.Thread(target=_loop, daemon=True, name="presence-monitor")
    _thread.start()
    print(f"[presence] 在席监控已启动，{_tracker.away_after_seconds} 秒无输入判定离席")


@on_shutdown
def stop():
    _stop.set()
    thread = _thread
    if thread and thread.is_alive():
        thread.join(2)


def _register_tools():
    mcp = extensions.module("mcp")

    @mcp.tool("presence_status", "读取用户当前是在电脑前、已离席还是未知，以及空闲秒数和离席阈值。", access="read")
    def presence_status():
        state = presence_get()
        names = {"present": "在席", "away": "离席", "unknown": "未知"}
        return (f"用户状态：{names.get(state['status'], state['status'])}；"
                f"空闲 {state.get('idleSeconds', 0)} 秒；"
                f"离席阈值 {state.get('awayAfterSeconds', DEFAULT_AWAY_SECONDS)} 秒。")


_register_tools()
