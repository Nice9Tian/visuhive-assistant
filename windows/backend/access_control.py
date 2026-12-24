"""窗口 Tag 与授权文件夹的统一权限源，以及 MCP 调用前置门阀。

权限只控制 WinAuto/MCP 代理能力，不修改 Windows ACL。未显式标记的既有分页保持兼容；
一旦标为 read，任何 write/use 工具在函数执行前都会被拒绝。
"""
from __future__ import annotations

import json
import os
import threading
from pathlib import Path

import events
from paths import user_file
from registry import UserError, command

_FILE = "access-control.json"
_lock = threading.RLock()
_ACCESS = {"read", "use"}
_FOLDER_ACCESS = {"read", "write"}


def _empty():
    return {"pages": {}, "folders": {}}


def _load():
    try:
        value = json.loads(user_file(_FILE).read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return _empty()
    if not isinstance(value, dict):
        return _empty()
    pages = value.get("pages") if isinstance(value.get("pages"), dict) else {}
    folders = value.get("folders") if isinstance(value.get("folders"), dict) else {}
    return {"pages": pages, "folders": folders}


def _save(value):
    target = user_file(_FILE)
    temporary = target.with_suffix(".json.tmp")
    temporary.write_text(json.dumps(value, ensure_ascii=False, indent=2), encoding="utf-8")
    os.replace(temporary, target)


def _page_id(value):
    value = str(value or "").strip()
    if not value or len(value) > 200:
        raise UserError("page_id 不能为空且最多 200 个字符")
    return value


def _folder(value):
    raw = str(value or "").strip()
    if not raw:
        raise UserError("授权目录不能为空")
    path = Path(raw).expanduser()
    if not path.is_absolute():
        raise UserError("授权目录必须是绝对路径")
    display = os.path.abspath(str(path))
    return os.path.normcase(display), display


def _snapshot(value):
    return json.loads(json.dumps(value, ensure_ascii=False))


@command
def window_permissions_get(page_id=""):
    """读取全部权限，或读取一个分页的显式权限；未标记分页返回 inherited。"""
    with _lock:
        state = _load()
    if not str(page_id or "").strip():
        return _snapshot(state)
    page_id = _page_id(page_id)
    entry = state["pages"].get(page_id)
    return {"pageId": page_id, "access": entry.get("access") if isinstance(entry, dict) else "inherited",
            "folders": list(entry.get("folders", [])) if isinstance(entry, dict) else []}


@command
def window_permissions_set(page_id="", access="read", folders=None):
    """设置窗口 Tag。read/use 与授权文件夹 read/write 一一映射。"""
    page_id = _page_id(page_id)
    if access not in _ACCESS:
        raise UserError("窗口权限只能是 read 或 use")
    with _lock:
        state = _load()
        old = state["pages"].get(page_id, {})
        linked = list(old.get("folders", [])) if folders is None and isinstance(old, dict) else []
        if folders is not None:
            if not isinstance(folders, list) or len(folders) > 100:
                raise UserError("folders 必须是最多 100 项的数组")
            linked = []
            for raw in folders:
                key, display = _folder(raw)
                if key not in linked:
                    linked.append(key)
                folder = state["folders"].setdefault(key, {"path": display, "access": "read", "pageIds": []})
                folder["path"] = display
                if page_id not in folder["pageIds"]:
                    folder["pageIds"].append(page_id)
        previous = set(old.get("folders", [])) if isinstance(old, dict) else set()
        for key in previous - set(linked):
            folder = state["folders"].get(key)
            if isinstance(folder, dict):
                folder["pageIds"] = [item for item in folder.get("pageIds", []) if item != page_id]
        state["pages"][page_id] = {"access": access, "folders": linked}
        folder_access = "write" if access == "use" else "read"
        for key in linked:
            if key in state["folders"]:
                state["folders"][key]["access"] = folder_access
        _save(state)
        result = {"pageId": page_id, "access": access, "folders": linked, "state": _snapshot(state)}
    events.emit("window_permission", result)
    return result


@command
def window_permissions_clear(page_id=""):
    """恢复为 inherited，并解除该分页与授权目录的反向关联。"""
    page_id = _page_id(page_id)
    with _lock:
        state = _load()
        old = state["pages"].pop(page_id, None)
        if isinstance(old, dict):
            for key in old.get("folders", []):
                folder = state["folders"].get(key)
                if isinstance(folder, dict):
                    folder["pageIds"] = [item for item in folder.get("pageIds", []) if item != page_id]
        _save(state)
        result = {"pageId": page_id, "access": "inherited", "folders": [], "state": _snapshot(state)}
    events.emit("window_permission", result)
    return result


@command
def folder_permissions_set(path="", access="read"):
    """集中审计表修改目录权限时，同步所有关联窗口的 Tag。"""
    if access not in _FOLDER_ACCESS:
        raise UserError("目录权限只能是 read 或 write")
    key, display = _folder(path)
    with _lock:
        state = _load()
        folder = state["folders"].setdefault(key, {"path": display, "access": access, "pageIds": []})
        folder["path"] = display
        folder["access"] = access
        page_access = "use" if access == "write" else "read"
        for page_id in folder.get("pageIds", []):
            entry = state["pages"].setdefault(page_id, {"access": page_access, "folders": [key]})
            entry["access"] = page_access
            if key not in entry.setdefault("folders", []):
                entry["folders"].append(key)
        _save(state)
        result = {"path": display, "access": access, "pageIds": list(folder.get("pageIds", [])), "state": _snapshot(state)}
    events.emit("window_permission", result)
    return result


def remove_page(page_id):
    """删除动态分页时清理它的显式权限和目录反向关联。"""
    page_id = _page_id(page_id)
    with _lock:
        state = _load()
        old = state["pages"].pop(page_id, None)
        if not isinstance(old, dict):
            return False
        for key in old.get("folders", []):
            folder = state["folders"].get(key)
            if isinstance(folder, dict):
                folder["pageIds"] = [item for item in folder.get("pageIds", []) if item != page_id]
        _save(state)
        result = {"pageId": page_id, "removed": True, "state": _snapshot(state)}
    events.emit("window_permission", result)
    return True


def authorize(tool_name, access, page_ids):
    """MCP 工具执行前调用；只读工具永远可读，写入/使用受显式 Tag 限制。"""
    if access == "read":
        return
    with _lock:
        pages = _load()["pages"]
    denied = [page_id for page_id in page_ids if isinstance(pages.get(page_id), dict)
              and pages[page_id].get("access") == "read"]
    if denied:
        raise UserError(f"MCP 权限拒绝：工具 {tool_name} 不能操作只读窗口：{', '.join(denied)}")
