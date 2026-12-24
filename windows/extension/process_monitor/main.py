"""Low-overhead Windows process edge source for Agent schedules.

Only executable basenames explicitly registered by consumers are retained.  The
first observation establishes a baseline; callbacks run only for later
stopped→running or running→stopped edges, so starting WinAuto cannot create a
false "process started" wake-up.
"""
from __future__ import annotations

import ctypes
import threading
from ctypes import wintypes
from datetime import datetime

import extensions
from registry import UserError, on_shutdown, on_startup, set_state

POLL_SECONDS = 2
TH32CS_SNAPPROCESS = 0x00000002
MAX_PATH = 260


class PROCESSENTRY32W(ctypes.Structure):
    _fields_ = (
        ("dwSize", wintypes.DWORD), ("cntUsage", wintypes.DWORD),
        ("th32ProcessID", wintypes.DWORD), ("th32DefaultHeapID", ctypes.c_size_t),
        ("th32ModuleID", wintypes.DWORD), ("cntThreads", wintypes.DWORD),
        ("th32ParentProcessID", wintypes.DWORD), ("pcPriClassBase", wintypes.LONG),
        ("dwFlags", wintypes.DWORD), ("szExeFile", wintypes.WCHAR * MAX_PATH),
    )


def normalize_process_name(value) -> str:
    name = str(value or "").strip().strip('"').lower()
    if not name or len(name) > MAX_PATH or "/" in name or "\\" in name or name in (".", ".."):
        raise UserError("进程名只能填写可执行文件名，例如 notepad.exe，不能填写路径")
    if not name.endswith(".exe"):
        name += ".exe"
    return name


def _windows_process_names() -> set[str]:
    kernel32 = ctypes.windll.kernel32
    kernel32.CreateToolhelp32Snapshot.argtypes = (wintypes.DWORD, wintypes.DWORD)
    kernel32.CreateToolhelp32Snapshot.restype = wintypes.HANDLE
    kernel32.Process32FirstW.argtypes = (wintypes.HANDLE, ctypes.POINTER(PROCESSENTRY32W))
    kernel32.Process32FirstW.restype = wintypes.BOOL
    kernel32.Process32NextW.argtypes = (wintypes.HANDLE, ctypes.POINTER(PROCESSENTRY32W))
    kernel32.Process32NextW.restype = wintypes.BOOL
    kernel32.CloseHandle.argtypes = (wintypes.HANDLE,)
    kernel32.CloseHandle.restype = wintypes.BOOL
    snapshot = kernel32.CreateToolhelp32Snapshot(TH32CS_SNAPPROCESS, 0)
    invalid = wintypes.HANDLE(-1).value
    if snapshot == invalid:
        raise OSError(ctypes.get_last_error(), "CreateToolhelp32Snapshot 失败")
    entry = PROCESSENTRY32W()
    entry.dwSize = ctypes.sizeof(entry)
    names = set()
    try:
        ok = kernel32.Process32FirstW(snapshot, ctypes.byref(entry))
        while ok:
            try:
                names.add(normalize_process_name(entry.szExeFile))
            except UserError:
                pass
            ok = kernel32.Process32NextW(snapshot, ctypes.byref(entry))
    finally:
        kernel32.CloseHandle(snapshot)
    return names


class ProcessEdgeTracker:
    """Pure edge detector used by the polling service and deterministic tests."""

    def __init__(self):
        self.watched: set[str] = set()
        self.state: dict[str, bool | None] = {}

    def set_watched(self, names):
        watched = {normalize_process_name(name) for name in names}
        self.watched = watched
        self.state = {name: self.state.get(name) for name in watched}

    def observe(self, running):
        running = {normalize_process_name(name) for name in running}
        edges = []
        for name in sorted(self.watched):
            current = name in running
            previous = self.state.get(name)
            self.state[name] = current
            if previous is None or previous == current:
                continue
            edges.append(("start" if current else "stop", name))
        return edges

    def snapshot(self):
        return {name: state for name, state in sorted(self.state.items()) if state is not None}


_lock = threading.RLock()
_owners: dict[str, dict] = {}
_tracker = ProcessEdgeTracker()
_stop = threading.Event()
_thread = None
_observed_at = ""


def _iso_now():
    return datetime.now().isoformat(timespec="seconds")


def set_watch(owner, names, callback):
    """Replace one consumer's watch set. New names establish a baseline first."""
    owner = str(owner or "").strip()
    if not owner or not callable(callback):
        raise TypeError("owner 和 callback 必须有效")
    normalized = {normalize_process_name(name) for name in names}
    with _lock:
        _owners[owner] = {"names": normalized, "callback": callback}
        _tracker.set_watched(name for item in _owners.values() for name in item["names"])
    return process_watch_list()


def clear_watch(owner):
    with _lock:
        _owners.pop(str(owner or ""), None)
        _tracker.set_watched(name for item in _owners.values() for name in item["names"])


def _sample(processes=None):
    global _observed_at
    running = _windows_process_names() if processes is None else {normalize_process_name(name) for name in processes}
    observed_at = _iso_now()
    with _lock:
        edges = _tracker.observe(running)
        _observed_at = observed_at
        owners = tuple((set(item["names"]), item["callback"]) for item in _owners.values())
        state = _tracker.snapshot()
    set_state(processMonitor={"watched": state, "observedAt": observed_at})
    for transition, name in edges:
        snapshot = {"process": name, "running": transition == "start", "observedAt": observed_at}
        for names, callback in owners:
            if name not in names:
                continue
            try:
                callback(transition, dict(snapshot))
            except Exception as error:
                print(f"[process-monitor] 订阅者处理 {name} {transition} 失败：{error}")
    return state, edges


def process_status(name=""):
    name = normalize_process_name(name)
    running = name in _windows_process_names()
    return {"process": name, "running": running, "observedAt": _iso_now()}


def process_watch_list():
    with _lock:
        return {"processes": _tracker.snapshot(), "observedAt": _observed_at}


def _loop():
    while not _stop.wait(POLL_SECONDS):
        with _lock:
            active = bool(_tracker.watched)
        if not active:
            continue
        try:
            _sample()
        except Exception as error:
            print(f"[process-monitor] 采样失败：{error}")


@on_startup
def start():
    global _thread
    if _thread and _thread.is_alive():
        return
    _stop.clear()
    _thread = threading.Thread(target=_loop, daemon=True, name="process-monitor")
    _thread.start()
    print("[process-monitor] 进程边沿监听已启动")


@on_shutdown
def stop():
    global _thread
    _stop.set()
    thread = _thread
    if thread and thread.is_alive():
        thread.join(3)
    _thread = None


def _register_tools():
    mcp = extensions.module("mcp")

    @mcp.tool("process_status", "读取一个 Windows 进程当前是否运行，只填写可执行文件名。",
              {"name": {"type": "string", "description": "例如 notepad.exe"}}, ["name"],
              access="read", targets=["panel:table"])
    def tool_process_status(name):
        state = process_status(name)
        return f"{state['process']} 当前{'正在运行' if state['running'] else '没有运行'}（观测于 {state['observedAt']}）"


_register_tools()
