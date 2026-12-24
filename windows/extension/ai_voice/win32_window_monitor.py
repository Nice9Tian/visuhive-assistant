import ctypes
from ctypes import wintypes
from enum import IntEnum
import threading


class HookEvent(IntEnum):
    SYSTEM_FOREGROUND = 0x0003


WINEVENT_OUTOFCONTEXT = 0x0000
WM_QUIT = 0x0012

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

user32 = ctypes.windll.user32
ole32 = ctypes.windll.ole32

user32.SetWinEventHook.argtypes = [
    wintypes.DWORD,
    wintypes.DWORD,
    wintypes.HMODULE,
    WinEventProcType,
    wintypes.DWORD,
    wintypes.DWORD,
    wintypes.DWORD,
]
user32.SetWinEventHook.restype = wintypes.HANDLE
user32.UnhookWinEvent.argtypes = [wintypes.HANDLE]
user32.UnhookWinEvent.restype = wintypes.BOOL
user32.GetMessageW.argtypes = [ctypes.c_void_p, wintypes.HWND, wintypes.UINT, wintypes.UINT]
user32.GetMessageW.restype = wintypes.BOOL
user32.PostThreadMessageW.argtypes = [wintypes.DWORD, wintypes.UINT, wintypes.WPARAM, wintypes.LPARAM]
user32.PostThreadMessageW.restype = wintypes.BOOL

_callbacks = {}
_message_loop_thread_id = None
_message_loop_lock = threading.Lock()


class MSG(ctypes.Structure):
    _fields_ = [
        ("hwnd", wintypes.HWND),
        ("message", wintypes.UINT),
        ("wParam", wintypes.WPARAM),
        ("lParam", wintypes.LPARAM),
        ("time", wintypes.DWORD),
        ("pt", wintypes.POINT),
    ]


def set_win_event_hook(callback, event=HookEvent.SYSTEM_FOREGROUND):
    """Register a WinEvent hook and keep the Python callback alive."""
    event_id = int(event)
    proc = WinEventProcType(callback)
    handle = user32.SetWinEventHook(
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
    if not handle:
        return
    user32.UnhookWinEvent(handle)
    _callbacks.pop(int(handle), None)


def run_message_loop():
    """Run a cancellable message loop for WinEvent callbacks."""
    global _message_loop_thread_id
    with _message_loop_lock:
        _message_loop_thread_id = ctypes.windll.kernel32.GetCurrentThreadId()

    ole32.CoInitialize(None)
    msg = MSG()
    try:
        while user32.GetMessageW(ctypes.byref(msg), None, 0, 0) > 0:
            user32.TranslateMessage(ctypes.byref(msg))
            user32.DispatchMessageW(ctypes.byref(msg))
    finally:
        ole32.CoUninitialize()
        with _message_loop_lock:
            _message_loop_thread_id = None


def stop_message_loop():
    with _message_loop_lock:
        thread_id = _message_loop_thread_id
    if thread_id:
        user32.PostThreadMessageW(thread_id, WM_QUIT, 0, 0)
