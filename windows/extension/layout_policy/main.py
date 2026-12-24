"""便当盒分页参与策略；不直接保存或修改坐标。"""
from __future__ import annotations

import json
import threading

import events
import extensions
from paths import user_file
from registry import UserError

RULE_FILE = user_file("layout-policy.json")
_lock = threading.Lock()


def _load() -> dict[str, bool]:
    try:
        raw = json.loads(RULE_FILE.read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return {}
    if not isinstance(raw, dict):
        return {}
    return {str(key): value for key, value in raw.items() if isinstance(key, str) and isinstance(value, bool)}


def _save(rules: dict[str, bool]):
    RULE_FILE.parent.mkdir(parents=True, exist_ok=True)
    temporary = RULE_FILE.with_suffix(".tmp")
    temporary.write_text(json.dumps(rules, ensure_ascii=False, indent=2), encoding="utf-8")
    temporary.replace(RULE_FILE)


def layout_policy_get():
    with _lock:
        return {"rules": _load()}


def layout_policy_set(widget_id="", managed=True):
    widget_id = str(widget_id).strip()
    if not widget_id:
        raise UserError("widget_id 不能为空")
    if not isinstance(managed, bool):
        raise UserError("managed 必须是布尔值")
    with _lock:
        rules = _load()
        rules[widget_id] = managed
        _save(rules)
    result = {"widgetId": widget_id, "managed": managed, "rules": rules}
    events.emit("layout_policy", result)
    return result


def _register_tools():
    try:
        mcp = extensions.module("mcp")
    except UserError:
        return

    @mcp.tool("layout_participation_list", "列出分页是否参与便当盒流式排版的覆盖规则", access="read",
              component="LayoutPolicy", method="be_read")
    def participation_list():
        return layout_policy_get()

    @mcp.tool(
        "layout_participation_set",
        "设置分页是否参与便当盒避障、吸附和高度联动",
        {
            "widget_id": {"type": "string", "description": "desktop_snapshot 返回的分页 id"},
            "managed": {"type": "boolean", "description": "true 参与流式排版，false 作为独立悬浮分页"},
        },
        ["widget_id", "managed"],
        access="write",
        target_arg="widget_id",
        component="LayoutPolicy",
        method="be_write",
        describe="设置分页 {widget_id} 参与排版：{managed}",
    )
    def participation_set(widget_id, managed):
        return layout_policy_set(widget_id, managed)


_register_tools()
