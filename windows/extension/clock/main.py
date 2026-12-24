"""Clock preferences live with user data, independently of host layout.

clock.json 存一组时钟：{"clocks": [{"id", "name", "zone", "style", "icon"}, ...]}。icon 是要不要显示时区图标，缺省显示。
id "1" 是第一个时钟（分页 panel:clock），永远在、永远排第一；其余时钟的分页是 panel:clock:<id>。
zone 是 IANA 时区名，空字符串表示跟随本机时间。旧版只存 {"style": ...}，读出来当作只有时钟一。

也注册成组件 Clock（be_read / set_style）：Agent 和计划任务改样式后推 clock_settings，打开着的时钟立刻换样式。
"""
import json
import re
import threading

import events
import extensions
from paths import user_file
from registry import UserError

_lock = threading.RLock()

MAX_CLOCKS = 8
MAX_NAME = 20
_ID = re.compile(r"^[a-z0-9]{1,16}$")
# IANA 时区名的形状（Asia/Tokyo、America/Argentina/Buenos_Aires、Etc/GMT+9、UTC）；真伪由界面的 Intl 判断
_ZONE = re.compile(r"^[A-Za-z][A-Za-z0-9_+\-]*(/[A-Za-z0-9_+\-]+){0,2}$")
_NUMERALS = "一二三四五六七八九十"


def default_name(index):
    return f"时钟{_NUMERALS[index] if index < len(_NUMERALS) else index + 1}"


def _style(value):
    return "analog" if value == "analog" else "digital"


def _read():
    try:
        saved = json.loads(user_file("clock.json").read_text(encoding="utf-8"))
    except (OSError, ValueError):
        saved = {}
    return saved if isinstance(saved, dict) else {}


def _clean_saved(saved):
    """读盘容错：坏条目丢掉，缺的补默认值，时钟一保证在第一个。"""
    raw = saved.get("clocks")
    if not isinstance(raw, list):
        # 旧格式：只有一个本机时间的时钟
        return [{"id": "1", "name": default_name(0), "zone": "", "style": _style(saved.get("style")), "icon": True}]
    clocks, seen = [], set()
    for item in raw:
        if not isinstance(item, dict):
            continue
        cid = item.get("id")
        if not isinstance(cid, str) or not _ID.match(cid) or cid in seen:
            continue
        zone = item.get("zone") if isinstance(item.get("zone"), str) and _ZONE.match(item.get("zone") or "") else ""
        name = item.get("name").strip()[:MAX_NAME] if isinstance(item.get("name"), str) else ""
        seen.add(cid)
        icon = item.get("icon") if isinstance(item.get("icon"), bool) else True
        clocks.append({"id": cid, "name": name, "zone": zone, "style": _style(item.get("style")), "icon": icon})
        if len(clocks) >= MAX_CLOCKS:
            break
    first = next((c for c in clocks if c["id"] == "1"), None)
    clocks = [first or {"id": "1", "name": "", "zone": "", "style": "digital", "icon": True}] + [c for c in clocks if c["id"] != "1"]
    for index, clock in enumerate(clocks[:MAX_CLOCKS]):
        clock["name"] = clock["name"] or default_name(index)
    return clocks[:MAX_CLOCKS]


def _validate(clocks):
    """写盘严格校验：任何一处不对就整体拒绝，原来的设置不动。"""
    if not isinstance(clocks, list) or not clocks:
        raise UserError("至少要有一个时钟")
    if len(clocks) > MAX_CLOCKS:
        raise UserError(f"最多 {MAX_CLOCKS} 个时钟")
    result, seen = [], set()
    for index, item in enumerate(clocks):
        if not isinstance(item, dict):
            raise UserError("时钟设置格式不对")
        cid = item.get("id")
        if not isinstance(cid, str) or not _ID.match(cid) or cid in seen:
            raise UserError("时钟编号重复或格式不对")
        seen.add(cid)
        name = item.get("name", "")
        if not isinstance(name, str):
            raise UserError("时钟名称格式不对")
        name = name.strip() or default_name(index)
        if len(name) > MAX_NAME:
            raise UserError(f"时钟名称最多 {MAX_NAME} 个字")
        zone = item.get("zone", "")
        if not isinstance(zone, str) or (zone and not _ZONE.match(zone)):
            raise UserError(f"「{name}」的时区不对")
        style = item.get("style", "digital")
        if style not in ("digital", "analog"):
            raise UserError("请选择电子表或圆形时钟")
        icon = item.get("icon", True)
        if not isinstance(icon, bool):
            raise UserError("「显示图标」格式不对")
        result.append({"id": cid, "name": name, "zone": zone, "style": style, "icon": icon})
    if result[0]["id"] != "1":
        raise UserError("时钟一不能删除，只能在设置里隐藏")
    return result


def settings_get():
    with _lock:
        return {"clocks": _clean_saved(_read())}


def settings_set(clocks=None, style=None):
    """保存整组时钟。只传 style（旧接口）时只改时钟一的样式。"""
    with _lock:
        if clocks is None:
            if style not in ("digital", "analog"):
                raise UserError("请选择电子表或圆形时钟")
            clocks = _clean_saved(_read())
            clocks[0] = {**clocks[0], "style": style}
        clocks = _validate(clocks)
        path = user_file("clock.json")
        temporary = path.with_suffix(".json.tmp")
        temporary.write_text(json.dumps({"clocks": clocks}, ensure_ascii=False), encoding="utf-8")
        temporary.replace(path)
        saved = {"clocks": clocks}
    events.emit("clock_settings", saved)
    return saved


def clock_widget_id(clock_id):
    return "panel:clock" if clock_id == "1" else f"panel:clock:{clock_id}"


def _register_tools():
    try:
        mcp = extensions.module("mcp")
    except UserError:   # 单独 import 本文件测试时没有 MCP
        return

    @mcp.tool("clock_status",
              "读取所有时钟：每个时钟的 widget_id（分页）、名称、时区（IANA，空字符串是本机时间）、样式（digital 电子表 / analog 圆形时钟）",
              access="read", component="Clock", method="be_read")
    def clock_status():
        return {"clocks": [{**c, "widget_id": clock_widget_id(c["id"])} for c in settings_get()["clocks"]]}

    @mcp.tool("clock_set_style",
              "把一个时钟换成电子表（digital）或圆形时钟（analog），和在时钟上点选一样。widget_id 取自 clock_status，不填就是时钟一（panel:clock）",
              {"style": {"type": "string", "enum": ["digital", "analog"], "description": "digital 电子表 / analog 圆形时钟"},
               "widget_id": {"type": "string", "description": "要改的时钟分页，如 panel:clock、panel:clock:2；不填是时钟一", "default": "panel:clock"}},
              ["style"], access="write", target_arg="widget_id",
              component="Clock", method="set_style", describe="把时钟换成 {style} 样式")
    def clock_set_style(style, widget_id="panel:clock"):
        if style not in ("digital", "analog"):
            raise UserError("请选择电子表或圆形时钟")
        with _lock:
            clocks = settings_get()["clocks"]
            target = next((c for c in clocks if clock_widget_id(c["id"]) == widget_id), None)
            if target is None:
                raise UserError(f"没有分页是 {widget_id} 的时钟，先用 clock_status 看有哪些")
            saved = settings_set([{**c, "style": style} if c is target else c for c in clocks])
        return saved


_register_tools()
