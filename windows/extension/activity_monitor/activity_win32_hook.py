"""Windows 前台窗口事件钩子（SetWinEventHook）。

在非 Windows 环境（如 Ubuntu 开发机）上可以安全导入，is_supported() 返回 False，
不会因缺少 ctypes.windll 或 pywin32 而报错。
"""
from __future__ import annotations

import ctypes
import sys
import threading
import time
from enum import IntEnum


class HookEvent(IntEnum):
    SYSTEM_FOREGROUND = 0x0003


WINEVENT_OUTOFCONTEXT = 0x0000
WM_QUIT = 0x0012
PM_NOREMOVE = 0x0000


def is_supported() -> bool:
    return sys.platform == "win32" and hasattr(ctypes, "windll")


_callbacks: dict[int, object] = {}
_message_loop_thread_id: int | None = None
_message_loop_lock = threading.Lock()

if is_supported():
    from ctypes import wintypes

    WinEventProcType = ctypes.WINFUNCTYPE(
        None,
        wintypes.HANDLE,
        wintypes.DWORD,
        wintypes.HWND,
        wintypes.LONG,
        wintypes.LONG,
        wintypes.DWORD,
        wintypes.DWORD,
    )

    _user32 = ctypes.windll.user32
    _ole32 = ctypes.windll.ole32
    _kernel32 = ctypes.windll.kernel32

    _user32.SetWinEventHook.argtypes = [
        wintypes.DWORD,
        wintypes.DWORD,
        wintypes.HMODULE,
        WinEventProcType,
        wintypes.DWORD,
        wintypes.DWORD,
        wintypes.DWORD,
    ]
    _user32.SetWinEventHook.restype = wintypes.HANDLE
    _user32.UnhookWinEvent.argtypes = [wintypes.HANDLE]
    _user32.UnhookWinEvent.restype = wintypes.BOOL
    _user32.GetMessageW.argtypes = [ctypes.c_void_p, wintypes.HWND, wintypes.UINT, wintypes.UINT]
    _user32.GetMessageW.restype = wintypes.BOOL
    _user32.PeekMessageW.argtypes = [ctypes.c_void_p, wintypes.HWND, wintypes.UINT, wintypes.UINT, wintypes.UINT]
    _user32.PeekMessageW.restype = wintypes.BOOL
    _user32.PostThreadMessageW.argtypes = [wintypes.DWORD, wintypes.UINT, wintypes.WPARAM, wintypes.LPARAM]
    _user32.PostThreadMessageW.restype = wintypes.BOOL
    _user32.GetForegroundWindow.argtypes = []
    _user32.GetForegroundWindow.restype = wintypes.HWND

    class MSG(ctypes.Structure):
        _fields_ = [
            ("hwnd", wintypes.HWND),
            ("message", wintypes.UINT),
            ("wParam", wintypes.WPARAM),
            ("lParam", wintypes.LPARAM),
            ("time", wintypes.DWORD),
            ("pt", wintypes.POINT),
        ]
else:
    WinEventProcType = None
    _user32 = None
    _ole32 = None
    _kernel32 = None
    MSG = None


def set_win_event_hook(callback, event=HookEvent.SYSTEM_FOREGROUND):
    """注册 WinEvent 钩子并保持 Python 回调存活。非 Windows 环境抛出 OSError。"""
    if not is_supported():
        raise OSError("当前系统不是 Windows，无法注册前台窗口钩子")
    event_id = int(event)
    proc = WinEventProcType(callback)
    handle = _user32.SetWinEventHook(
        event_id,
        event_id,
        0,
        proc,
        0,
        0,
        WINEVENT_OUTOFCONTEXT,
    )
    if not handle:
        raise ctypes.WinError(ctypes.get_last_error())
    _callbacks[int(handle)] = proc
    return handle


def unhook_win_event(handle):
    if not handle or not is_supported():
        return
    _user32.UnhookWinEvent(handle)
    _callbacks.pop(int(handle), None)


def run_message_loop(
    stop_event: threading.Event | None = None,
    ready_event: threading.Event | None = None,
):
    """运行可取消的 Windows 消息循环以分发 WinEvent 回调。

    通过 PeekMessageW(PM_NOREMOVE) 强制创建线程消息队列后再发出 ready_event，
    避免 stop() 在 GetMessageW() 之前调用时 PostThreadMessageW(WM_QUIT) 丢失导致线程泄漏。
    """
    if not is_supported():
        if ready_event is not None:
            ready_event.set()
        return
    if stop_event is not None and stop_event.is_set():
        if ready_event is not None:
            ready_event.set()
        return

    global _message_loop_thread_id
    with _message_loop_lock:
        _message_loop_thread_id = _kernel32.GetCurrentThreadId()

    _ole32.CoInitialize(None)
    msg = MSG()
    try:
        # 强制创建当前线程的消息队列，确保 PostThreadMessageW 可以立即投递
        _user32.PeekMessageW(ctypes.byref(msg), None, 0, 0, PM_NOREMOVE)
        if ready_event is not None:
            ready_event.set()
        if stop_event is not None and stop_event.is_set():
            return
        while _user32.GetMessageW(ctypes.byref(msg), None, 0, 0) > 0:
            _user32.TranslateMessage(ctypes.byref(msg))
            _user32.DispatchMessageW(ctypes.byref(msg))
            if stop_event is not None and stop_event.is_set():
                break
    finally:
        if ready_event is not None:
            ready_event.set()
        _ole32.CoUninitialize()
        with _message_loop_lock:
            _message_loop_thread_id = None


def stop_message_loop(
    stop_event: threading.Event | None = None,
    ready_event: threading.Event | None = None,
    timeout: float = 1.0,
):
    """安全停止消息循环：设置 stop_event，等待消息队列就绪，必要时短暂重试 PostThreadMessageW(WM_QUIT)。"""
    if stop_event is not None:
        stop_event.set()
    if not is_supported():
        return
    if ready_event is not None:
        ready_event.wait(timeout=min(max(0.05, float(timeout)), 0.5))

    deadline = time.monotonic() + max(0.1, float(timeout))
    while True:
        with _message_loop_lock:
            thread_id = _message_loop_thread_id
        if not thread_id:
            return
        if _user32.PostThreadMessageW(thread_id, WM_QUIT, 0, 0):
            return
        if time.monotonic() >= deadline:
            return
        time.sleep(0.02)


def get_window_info(hwnd) -> tuple[str, str] | None:
    """从窗口句柄解析 (process_name, window_title)。失败返回 None。"""
    if not is_supported() or not hwnd:
        return None
    try:
        import win32gui
        from win32_auto import WinPROCESS

        title = win32gui.GetWindowText(hwnd) or ""
        pid = WinPROCESS.get_pid_from_hwnd(hwnd)
        process_name = WinPROCESS.get_process_name_from_pid(pid) if pid else ""
        if not process_name:
            return None
        return str(process_name), str(title)
    except Exception:
        return None


def get_foreground_window_info() -> tuple[str, str] | None:
    """读取当前前台窗口的 (process_name, window_title)。非 Windows 返回 None。"""
    if not is_supported():
        return None
    try:
        hwnd = _user32.GetForegroundWindow()
        return get_window_info(hwnd)
    except Exception:
        return None
