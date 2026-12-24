"""Win32 原生能力：文件/文件夹选择框、另存为对话框、剪贴板、用默认程序打开。

选择框在 HTTP 处理线程里同步弹出，以当前前台窗口（刚点了按钮的 WinAuto 窗口）为父窗口，
选完请求才返回；取消返回 None。

不是 Windows 时（Ubuntu 开发机）模块照样能导入，这些函数抛 UserError「本机不支持：…」。
"""
from __future__ import annotations

import os
import sys
import time

from registry import UserError

IS_WINDOWS = sys.platform == "win32"

if IS_WINDOWS:
    import pythoncom
    import pywintypes
    import win32clipboard
    import win32con
    import win32gui
    from win32com.shell import shell, shellcon

_BIF_NEWDIALOGSTYLE = 0x40


def _require_windows(what: str):
    if not IS_WINDOWS:
        raise UserError(f"本机不支持：{what}（只在 Windows 上可用）")


def _owner():
    try:
        return win32gui.GetForegroundWindow()
    except pywintypes.error:
        return 0


def pick_file(title="选择文件", filters=(("所有文件", "*.*"),)):
    _require_windows("文件选择框")
    filter_str = "".join(f"{name} ({pattern})\0{pattern}\0" for name, pattern in filters)
    try:
        path, _, _ = win32gui.GetOpenFileNameW(
            hwndOwner=_owner(),
            Title=title,
            Filter=filter_str,
            # OFN_NOCHANGEDIR：不改工作目录，config.ini 等相对路径才不会失效
            Flags=win32con.OFN_EXPLORER | win32con.OFN_FILEMUSTEXIST
            | win32con.OFN_PATHMUSTEXIST | win32con.OFN_NOCHANGEDIR,
        )
    except pywintypes.error as e:
        if e.winerror == 0:   # 用户取消
            return None
        raise
    return path


def save_file(title="另存为", filename="", filters=(("所有文件", "*.*"),), default_ext=""):
    """另存为对话框：返回选中的路径（已存在会先问要不要覆盖），取消返回 None。"""
    _require_windows("另存为对话框")
    filter_str = "".join(f"{name} ({pattern})\0{pattern}\0" for name, pattern in filters)
    try:
        path, _, _ = win32gui.GetSaveFileNameW(
            hwndOwner=_owner(),
            Title=title,
            File=filename,
            Filter=filter_str,
            DefExt=default_ext or None,
            Flags=win32con.OFN_EXPLORER | win32con.OFN_OVERWRITEPROMPT
            | win32con.OFN_PATHMUSTEXIST | win32con.OFN_NOCHANGEDIR,
        )
    except pywintypes.error as e:
        if e.winerror == 0:   # 用户取消
            return None
        raise
    return path


def pick_folder(title="选择文件夹"):
    _require_windows("文件夹选择框")
    # pywin32 没有封装 IFileOpenDialog，用 SHBrowseForFolder（新式样式 + 可输入路径）
    pythoncom.CoInitialize()
    try:
        pidl, _, _ = shell.SHBrowseForFolder(
            _owner(), None, title,
            shellcon.BIF_RETURNONLYFSDIRS | _BIF_NEWDIALOGSTYLE | shellcon.BIF_EDITBOX, None, None)
        if pidl is None:
            return None
        path = shell.SHGetPathFromIDList(pidl)
        return path.decode("mbcs") if isinstance(path, bytes) else path
    finally:
        pythoncom.CoUninitialize()


def set_clipboard(text):
    _require_windows("写剪贴板")
    for attempt in range(10):   # 别的程序可能正占着剪贴板
        try:
            win32clipboard.OpenClipboard()
            break
        except pywintypes.error:
            if attempt == 9:
                raise
            time.sleep(0.05)
    try:
        win32clipboard.EmptyClipboard()
        win32clipboard.SetClipboardText(text, win32con.CF_UNICODETEXT)
    finally:
        win32clipboard.CloseClipboard()


def open_path(path):
    if not path or not os.path.exists(path):
        raise FileNotFoundError(f"路径不存在: {path}")
    _require_windows("用默认程序打开")
    os.startfile(path)
