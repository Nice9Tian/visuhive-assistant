"""自动追踪规则。窗口和临时框本身完全由前端/原生宿主管理，不持久化坐标。

也注册成组件 AutoTracking（be_read / be_write）：Agent 改了规则后推 auto_tracking_rules，界面换用新规则。"""
from __future__ import annotations

import json
import os
import threading

import events
import extensions
from paths import user_file
from registry import UserError

_FILE = "auto-tracking.json"
_lock = threading.RLock()


def _fingerprint(value):
    if not isinstance(value, dict):
        raise UserError("窗口规则必须是对象")
    exe = str(value.get("exe") or "").strip()[:1000]
    cls = str(value.get("class") or value.get("cls") or "").strip()[:400]
    if not exe or not cls:
        raise UserError("窗口规则必须包含 exe 和 class")
    return {"exe": exe, "class": cls}


def _unique(values, limit=200):
    if not isinstance(values, list) or len(values) > limit:
        raise UserError(f"窗口规则必须是最多 {limit} 项的数组")
    result, seen = [], set()
    for value in values:
        item = _fingerprint(value)
        key = (os.path.normcase(item["exe"]), item["class"])
        if key not in seen:
            seen.add(key)
            result.append(item)
    return result


def _default():
    return {"autoAdd": False, "targets": [], "blocked": []}


def _load():
    try:
        value = json.loads(user_file(_FILE).read_text(encoding="utf-8"))
        return {"autoAdd": bool(value.get("autoAdd")), "targets": _unique(value.get("targets", [])),
                "blocked": _unique(value.get("blocked", []))}
    except (OSError, ValueError, UserError, AttributeError):
        return _default()


def _save(value):
    target = user_file(_FILE)
    temporary = target.with_suffix(".tmp")
    temporary.write_text(json.dumps(value, ensure_ascii=False, indent=2), encoding="utf-8")
    os.replace(temporary, target)


def auto_tracking_get():
    with _lock:
        return _load()


def auto_tracking_set(autoAdd=False, targets=None, blocked=None):
    if not isinstance(autoAdd, bool):
        raise UserError("autoAdd 必须是布尔值")
    value = {"autoAdd": autoAdd, "targets": _unique(targets or []), "blocked": _unique(blocked or [])}
    target_keys = {(os.path.normcase(item["exe"]), item["class"]) for item in value["targets"]}
    value["blocked"] = [item for item in value["blocked"]
                        if (os.path.normcase(item["exe"]), item["class"]) not in target_keys]
    with _lock:
        _save(value)
    return value


def _register_tools():
    try:
        mcp = extensions.module("mcp")
    except UserError:   # 单独 import 本文件测试时没有 MCP
        return

    @mcp.tool("auto_tracking_rules", "读取自动追踪规则：autoAdd（新出现的独立窗口自动追踪）、targets（要追踪的窗口）、"
              "blocked（不再追踪的窗口）；窗口用 exe 完整路径和 class 认", access="read",
              component="AutoTracking", method="be_read")
    def auto_tracking_rules():
        return auto_tracking_get()

    @mcp.tool("auto_tracking_rules_set", "改自动追踪规则，和「追踪设置」对话框一样；只改传了的项，没传的保持原样。"
              "同一个窗口同时在 targets 和 blocked 里时以 targets 为准",
              {"autoAdd": {"type": "boolean", "description": "新出现的独立窗口是否自动追踪"},
               "targets": {"type": "array", "description": "要追踪的窗口（整份替换）",
                           "items": {"type": "object", "properties": {"exe": {"type": "string"}, "class": {"type": "string"}}}},
               "blocked": {"type": "array", "description": "不再追踪的窗口（整份替换）",
                           "items": {"type": "object", "properties": {"exe": {"type": "string"}, "class": {"type": "string"}}}}},
              access="write", component="AutoTracking", method="be_write", describe="修改自动追踪规则")
    def auto_tracking_rules_set(autoAdd=None, targets=None, blocked=None):
        current = auto_tracking_get()
        saved = auto_tracking_set(
            autoAdd=current["autoAdd"] if autoAdd is None else autoAdd,
            targets=current["targets"] if targets is None else targets,
            blocked=current["blocked"] if blocked is None else blocked)
        events.emit("auto_tracking_rules", saved)
        return saved


_register_tools()
