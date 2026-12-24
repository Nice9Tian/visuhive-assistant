"""Ambient feedback preferences; operation state belongs to the MCP host.

也注册成组件 Glow（be_read / be_write）：Agent 改了设置后推 glow_settings，流光立刻按新设置显示。"""
import json
import threading

import events
import extensions
from paths import user_file
from registry import UserError

_lock = threading.RLock()


def _settings(raw):
    if not isinstance(raw, dict):
        raise UserError("流光设置格式错误")
    enabled = raw.get("enabled", True)
    if type(enabled) is not bool:
        raise UserError("流光开关必须是布尔值")
    result = {"enabled": enabled}
    for key in ("excludedPages", "excludedTools"):
        values = raw.get(key, [])
        if not isinstance(values, list) or len(values) > 1000 or any(not isinstance(v, str) or len(v) > 200 for v in values):
            raise UserError("流光筛选列表格式错误")
        result[key] = list(dict.fromkeys(values))
    return result


def settings_get():
    with _lock:
        try:
            return _settings(json.loads(user_file("glow-settings.json").read_text(encoding="utf-8")))
        except (OSError, ValueError, UserError):
            return _settings({})


def settings_set(enabled=True, excludedPages=None, excludedTools=None):
    settings = _settings({"enabled": enabled, "excludedPages": excludedPages if excludedPages is not None else [], "excludedTools": excludedTools if excludedTools is not None else []})
    with _lock:
        target = user_file("glow-settings.json")
        temp = target.with_suffix(".json.tmp")
        temp.write_text(json.dumps(settings, ensure_ascii=False), encoding="utf-8")
        temp.replace(target)
    events.emit("glow_settings", settings)
    return settings


def _register_tools():
    try:
        mcp = extensions.module("mcp")
    except UserError:   # 单独 import 本文件测试时没有 MCP
        return

    @mcp.tool("glow_settings", "读取流光设置：是否开启（enabled），不显示流光的分页 id（excludedPages）和工具名（excludedTools）",
              access="read", component="Glow", method="be_read")
    def glow_settings():
        return settings_get()

    @mcp.tool("glow_settings_set", "改流光设置，和「流光设置」对话框一样；只改传了的项，没传的保持原样。"
              "分页 id 用 desktop_snapshot 查，工具名用 desktop_catalog 查",
              {"enabled": {"type": "boolean", "description": "是否开启流光"},
               "excludedPages": {"type": "array", "items": {"type": "string"}, "description": "不显示流光的分页 id（整份替换）"},
               "excludedTools": {"type": "array", "items": {"type": "string"}, "description": "不显示流光的工具名（整份替换）"}},
              access="write", component="Glow", method="be_write", describe="修改流光设置")
    def glow_settings_set(enabled=None, excludedPages=None, excludedTools=None):
        current = settings_get()
        saved = settings_set(
            enabled=current["enabled"] if enabled is None else enabled,
            excludedPages=current["excludedPages"] if excludedPages is None else excludedPages,
            excludedTools=current["excludedTools"] if excludedTools is None else excludedTools)
        return saved


_register_tools()
