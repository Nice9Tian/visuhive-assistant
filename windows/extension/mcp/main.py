"""MCP：别的扩展把能给 AI 用的功能注册成工具，这里统一管理并对外提供。

同一套工具有两个出口：
  - AI 语音扩展的对话 Agent 把它们当 function calling 的工具用（extension/ai_voice/agent.py）；
  - Claude / Codex CLI 按 stdio 拉起 stdio_bridge.py（stdio_server() 给出命令），它再转发到 POST /mcp；
  - POST /mcp 是标准 MCP（JSON-RPC，streamable HTTP 的无状态子集），外部 MCP 客户端也能连。
    端口每次启动都变，地址和令牌写在用户数据目录的 mcp.json 里，请求头带 Authorization: Bearer <令牌>。

别的扩展注册工具（extension.ini 里写 requires = mcp）：

    import extensions
    mcp = extensions.module("mcp")

    @mcp.tool("doc_read", "读取 Markdown 文档全文")
    def doc_read():
        return text

    @mcp.tool("table_set_cell", "改一个单元格",
              params={"row": {"type": "integer", "description": "行号，从 0 开始"}, ...}, required=["row", ...])
    def set_cell(row, col, value): ...

工具函数返回字符串（或能 json 序列化的对象）；抛 UserError 表示参数或前置条件不对，模型会看到这句话。
"""
from __future__ import annotations

import json
import secrets
import sys
import threading
import time
import traceback
import types
import uuid
from http import HTTPStatus
from pathlib import Path

import registry
import core
import events
import access_control
from paths import user_file
from registry import UserError, on_startup
import assistant_peers
import component_expression as expression   # 组件方法表达式：计划任务（ai_voice）和托盘快捷启动共用

PROTOCOL_VERSION = "2025-06-18"
TOOLS: dict[str, dict] = {}
# 组件：name → {"label", "methods": {方法名: 工具名}, "instances": 实例列表函数或 None, "instanceArg": 参数名}
COMPONENTS: dict[str, dict] = {}
BE_READ_LIMIT = 32 * 1024
ACTIVE_OPERATIONS: dict[str, dict] = {}
# 工具名 / 组件名 → 登记它的扩展 id：那个扩展被卸下（运行中更新）时一起撤掉，见 _forget_extension
_TOOL_OWNERS: dict[str, str | None] = {}
_COMPONENT_OWNERS: dict[str, str | None] = {}
# 运行中更新重新 import 本模块时令牌不换：已经连着的 MCP 客户端（CLI 桥、外部客户端）不会突然 401
TOKEN = registry.process_state("mcp.token", lambda: secrets.token_urlsafe(24))
_lock = threading.Lock()


def tool(name, description, params=None, required=None, access="use", targets=None, target_arg=None,
         component=None, method=None, describe=None):
    """注册工具。access 是 read/write/use，供权限网关和状态反馈插件判定行为类型。

    component / method：同时把这个工具登记成组件方法（表达式里写 Component.method(...)，和按工具名调用是同一个函数、
    同一个 Tag 门阀）。describe：给用户看的文字描述模板，用参数填空，如 "念出「{text}」"。
    约定：be_read（access=read）返回「别人能从我这里读到什么」，be_write（access=write）接受写入。"""
    if access not in ("read", "write", "use"):
        raise ValueError(f"MCP 工具 {name} 的 access 必须是 read、write 或 use")
    if component is not None:
        _check_component_name(component)
        if not method or not str(method).isidentifier():
            raise ValueError(f"MCP 工具 {name} 的组件方法名不合法：{method!r}")
        if method == "be_read" and access != "read":
            raise ValueError(f"{component}.be_read 的 access 必须是 read")
        if method == "be_write" and access != "write":
            raise ValueError(f"{component}.be_write 的 access 必须是 write")

    def register(fn):
        with _lock:
            TOOLS[name] = {
                "name": name,
                "description": description,
                "access": access,
                "targetPageIds": list(targets or []),
                "targetPageArg": str(target_arg or ""),
                "inputSchema": {"type": "object", "properties": params or {}, "required": list(required or [])},
                "fn": fn,
                "component": component or "",
                "method": method or "",
                "describe": describe or "",
            }
            _TOOL_OWNERS[name] = registry.mounting
            if component is not None:
                entry = COMPONENTS.setdefault(component, {"label": "", "methods": {}, "instances": None, "instanceArg": ""})
                entry["methods"][method] = name
        return fn
    return register


# ---------------------------------------------------------------- 组件

# 组件状态变了就调它（宿主的通用入口）：存最新摘要、广播 SSE component_state、并进宿主快照 pages[].state
state_changed = registry.set_component_state

COMPONENT_NAME_PATTERN = r"[A-Z][A-Za-z0-9]{0,63}"


def _check_component_name(name):
    import re
    if not isinstance(name, str) or not re.fullmatch(COMPONENT_NAME_PATTERN, name):
        raise ValueError(f"组件名必须是英文驼峰（如 YouTubeMusic）：{name!r}")


def component(name, label="", instances=None, instance_arg=""):
    """登记组件本身：界面显示名，以及（可选）实例来源。instances() 返回 [{"id", "label"}]，
    调用方法时解析出的实例 id 通过 instance_arg 这个参数传给工具。没有实例来源的组件只有一个隐含实例。"""
    _check_component_name(name)
    with _lock:
        entry = COMPONENTS.setdefault(name, {"label": "", "methods": {}, "instances": None, "instanceArg": ""})
        _COMPONENT_OWNERS.setdefault(name, registry.mounting)
        if label:
            entry["label"] = str(label)
        if instances is not None:
            entry["instances"] = instances
            entry["instanceArg"] = str(instance_arg or "")
    return name


@registry.on_extension_unload
def _forget_extension(ext_id):
    """扩展被卸下：撤掉它注册的工具、它登记的组件，以及别的组件里指向这些工具的方法。"""
    with _lock:
        gone = {name for name, owner in _TOOL_OWNERS.items() if owner == ext_id}
        for name in gone:
            TOOLS.pop(name, None)
            _TOOL_OWNERS.pop(name, None)
        for name, entry in list(COMPONENTS.items()):
            had_methods = bool(entry["methods"])
            entry["methods"] = {m: t for m, t in entry["methods"].items() if t not in gone}
            if _COMPONENT_OWNERS.get(name) == ext_id or (had_methods and not entry["methods"]):
                COMPONENTS.pop(name, None)
                _COMPONENT_OWNERS.pop(name, None)


def _label(name, entry):
    import extensions
    return entry.get("label") or extensions.component_label(name) or name


def _instances(entry):
    provider = entry.get("instances")
    if provider is None:
        return None
    try:
        items = provider() or []
    except Exception:
        traceback.print_exc()
        items = []
    return [{"id": str(item.get("id", "")), "label": str(item.get("label") or item.get("id") or "")} for item in items]


def list_components() -> list:
    """所有组件、实例和方法（参数、access、说明、描述模板），给 Agent 写表达式、给界面显示用。"""
    with _lock:
        snapshot = {name: {**entry, "methods": dict(entry["methods"])} for name, entry in COMPONENTS.items()}
        tools = {name: dict(t) for name, t in TOOLS.items()}
    out = []
    for name in sorted(snapshot):
        entry = snapshot[name]
        methods = []
        for method, tool_name in sorted(entry["methods"].items()):
            t = tools.get(tool_name)
            if t is None:
                continue
            params = {k: v for k, v in t["inputSchema"]["properties"].items() if k != entry["instanceArg"]}
            methods.append({"method": method, "tool": tool_name, "access": t["access"], "description": t["description"],
                            "describe": t["describe"], "params": params,
                            "required": [k for k in t["inputSchema"]["required"] if k != entry["instanceArg"]]})
        out.append({"component": name, "label": _label(name, entry), "instances": _instances(entry), "methods": methods})
    return out


def has_method(component_name, method) -> bool:
    with _lock:
        entry = COMPONENTS.get(component_name)
        return bool(entry) and entry["methods"].get(method) in TOOLS


def _resolve(component_name, method, instance=None):
    """组件方法 → (工具名, 实例参数名, 实例 id)；找不到就抛 UserError。"""
    with _lock:
        entry = COMPONENTS.get(component_name)
        entry = {**entry, "methods": dict(entry["methods"])} if entry else None
        tool_name = entry["methods"].get(method) if entry else None
        known = tool_name in TOOLS
    if entry is None:
        raise UserError(f"没有组件 {component_name}")
    if not known:
        raise UserError(f"没有 {component_name}.{method}")
    items = _instances(entry)
    if items is None:
        if instance not in (None, ""):
            raise UserError(f"{component_name} 只有一个，不用指明实例")
        return tool_name, "", ""
    if instance in (None, ""):
        if not items:
            raise UserError(f"{component_name} 现在没有打开的实例")
        if len(items) > 1:
            names = "、".join(item["label"] for item in items)
            raise UserError(f'{component_name} 有多个（{names}），请写成 {component_name}("名称").{method}(...) 指明')
        chosen = items[0]
    else:
        chosen = next((item for item in items if instance in (item["id"], item["label"])), None)
        if chosen is None:
            raise UserError(f"{component_name} 没有叫「{instance}」的实例")
    return tool_name, entry["instanceArg"], chosen["id"]


def call_method(component_name, method, arguments=None, instance=None, context=None) -> str:
    """按组件方法调用（表达式、计划任务用）：解析实例后走 call_tool，同一个 Tag 门阀。be_read 的结果有大小上限。"""
    tool_name, instance_arg, instance_id = _resolve(component_name, method, instance)
    arguments = dict(arguments or {})
    if instance_arg:
        arguments[instance_arg] = instance_id
    result = call_tool(tool_name, arguments, context)
    if method == "be_read" and len(result.encode("utf-8")) > BE_READ_LIMIT:
        raise UserError(f"{component_name}.be_read 返回超过 {BE_READ_LIMIT // 1024}KB")
    return result


def describe_call(component_name, method, arguments=None, instance=None) -> str:
    """给用户看的文字：按方法的 describe 模板填参数；没有模板或方法还没注册时退回「组件.方法（参数）」。"""
    arguments = dict(arguments or {})
    args_text = "，".join(f"{k}={v!r}" for k, v in arguments.items())
    target = f'{component_name}("{instance}")' if instance not in (None, "") else component_name
    fallback = f"{target}.{method}（{args_text}）" if args_text else f"{target}.{method}"
    with _lock:
        entry = COMPONENTS.get(component_name)
        tool_name = entry["methods"].get(method) if entry else None
        template = TOOLS[tool_name]["describe"] if tool_name in TOOLS else ""
        entry = dict(entry) if entry else None
    if not template:
        return fallback
    if instance in (None, "") and entry and "{instance}" in template:
        # 没指明实例、现在只开了一个时，描述里用那一个的名字（执行时也会解析到它）
        items = _instances(entry) or []
        instance = items[0]["label"] if len(items) == 1 else ""
    try:
        return template.format(**arguments, instance=instance or "")
    except (KeyError, IndexError, ValueError):
        return fallback


# ---------------------------------------------------------------- 表达式（计划任务、托盘快捷启动共用）

def expression_check(text) -> dict:
    """只查语法，返回给用户看的描述；方法暂时不存在只给提示（晚绑定）。语法错抛 UserError。"""
    try:
        statements = expression.parse(text)
    except expression.ExpressionError as error:
        raise UserError(str(error)) from None
    return {"description": expression.describe(statements, sys.modules[__name__]),
            "warnings": expression.warnings(statements, sys.modules[__name__])}


def expression_run(text, context=None) -> dict:
    """逐句执行表达式（经 call_method → Tag 门阀）；结果里多一个 report（文字版）。语法错抛 UserError。"""
    try:
        statements = expression.parse(text)
    except expression.ExpressionError as error:
        raise UserError(str(error)) from None
    outcome = expression.run(statements, sys.modules[__name__], context)
    return {**outcome, "report": expression.report(outcome)}


def expression_catalog() -> list[dict]:
    """编排器用的组件和方法清单（不含实例列表函数，能直接 JSON 化）。"""
    return list_components()


def list_tools() -> list[dict]:
    with _lock:
        return [{k: v for k, v in t.items() if k != "fn"} for t in TOOLS.values()]


def begin_activity(name, access="use", targets=None, context=None) -> str:
    """开始一个可恢复的活动生命周期；返回并发安全的唯一 operationId。"""
    if access not in ("read", "write", "use"):
        raise ValueError(f"活动 {name} 的 access 必须是 read、write 或 use")
    context = context if isinstance(context, dict) else {}
    operation_id = str(uuid.uuid4())
    payload = {
        "operationId": operation_id,
        "name": str(name),
        "access": access,
        "targetPageIds": list(targets or []),
        "agentId": str(context.get("agentId") or "external-mcp"),
        "conversationId": str(context.get("conversationId") or ""),
        "source": str(context.get("source") or "http"),
        "phase": "start",
        "startedAt": round(time.time() * 1000),
    }
    with _lock:
        ACTIVE_OPERATIONS[operation_id] = payload
    events.emit("mcp_activity", dict(payload))
    return operation_id


def end_activity(operation_id, success=True):
    """结束活动；若已结束则返回 False，避免重复 end 让监听器计数失真。"""
    with _lock:
        started = ACTIVE_OPERATIONS.pop(operation_id, None)
    if started is None:
        return False
    ended = {
        **started,
        "phase": "end",
        "success": bool(success),
        "durationMs": max(0, round(time.time() * 1000) - started["startedAt"]),
    }
    events.emit("mcp_activity", ended)
    return True


def active_operations():
    """SSE 断线或页面重载后的权威恢复快照。"""
    with _lock:
        return [dict(operation) for operation in ACTIVE_OPERATIONS.values()]


def call_tool(name, arguments=None, context=None) -> str:
    """执行工具，返回给模型看的文字。参数问题抛 UserError，其余异常原样抛出。"""
    with _lock:
        entry = TOOLS.get(name)
    if entry is None:
        raise UserError(f"没有这个工具：{name}")
    arguments = arguments or {}
    if not isinstance(arguments, dict):
        raise UserError("工具参数必须是对象")
    unknown = set(arguments) - set(entry["inputSchema"]["properties"])
    if unknown:
        raise UserError(f"工具 {name} 没有参数：{', '.join(sorted(unknown))}")
    missing = [k for k in entry["inputSchema"]["required"] if k not in arguments]
    if missing:
        raise UserError(f"工具 {name} 缺少参数：{', '.join(missing)}")
    target_pages = list(entry["targetPageIds"])
    dynamic_target = None
    if entry["targetPageArg"]:
        # 没传就看参数声明的 default（如时钟缺省改时钟一）：门阀照样要看那个分页的 Tag
        dynamic_target = arguments.get(entry["targetPageArg"],
                                       entry["inputSchema"]["properties"].get(entry["targetPageArg"], {}).get("default"))
    if isinstance(dynamic_target, str) and dynamic_target and dynamic_target not in target_pages:
        target_pages.append(dynamic_target)
    access_control.authorize(name, entry["access"], target_pages)
    operation_id = begin_activity(name, entry["access"], target_pages, context)
    try:
        result = entry["fn"](**arguments)
    except BaseException:
        end_activity(operation_id, False)
        raise
    end_activity(operation_id, True)
    if result is None:
        return "完成"
    return result if isinstance(result, str) else json.dumps(result, ensure_ascii=False, default=str)


def execute(name, arguments, context=None) -> tuple[str, bool]:
    """给 Agent 用：返回 (文字, 是否出错)，不抛异常。"""
    try:
        return call_tool(name, arguments, context), False
    except UserError as e:
        return str(e), True
    except Exception as e:
        traceback.print_exc()
        return f"{type(e).__name__}: {e}", True


registry.provide_expression_engine(types.SimpleNamespace(
    check=expression_check, run=expression_run, catalog=expression_catalog))


@tool("components_list", "列出所有组件、它们打开的实例和可调用的方法（参数、read/write/use、说明）。"
      '计划任务的表达式写成 Component.method(参数=值)；同一组件开了多个时写 Component("名称").method(...)', access="read")
def components_list():
    return list_components()


@tool("desktop_catalog", "列出 WinAuto 的 Extension 分页与 MCP 工具", access="read")
def desktop_catalog():
    return core.host_catalog()


@tool("desktop_snapshot", "读取 WinAuto 当前分页、系统窗口和纵向视口快照", access="read")
def desktop_snapshot():
    return core.host_snapshot()


@tool(
    "desktop_hub_send",
    "将指定 WinAuto 分页一次性截图并提取语义结构，临时发送到 Hub 作为 AI 对话上下文",
    {"widget_id": {"type": "string", "description": "desktop_snapshot 返回的可见分页 id"}},
    ["widget_id"],
    access="use",
    target_arg="widget_id",
)
def desktop_hub_send(widget_id):
    return core.hub_send_request(widget_id)


@tool("desktop_hub_snapshot", "读取当前活动的 Send to Hub 上下文及其一次性快照状态", access="read")
def desktop_hub_snapshot():
    return core.hub_snapshot()


@tool(
    "desktop_navigate",
    "将 WinAuto 纵向视口平滑对齐到指定分页",
    {"widget_id": {"type": "string", "description": "desktop_snapshot 返回的分页 id"}},
    ["widget_id"],
    access="use",
    target_arg="widget_id",
)
def desktop_navigate(widget_id):
    return core.viewport_navigate(widget_id=widget_id, behavior="smooth")


def _mounted_extensions() -> list[dict]:
    import extensions
    desc = extensions.describe()
    buttons_by_ext: dict[str, list[dict]] = {}
    for cat in desc.get("categories") or []:
        for btn in cat.get("buttons") or []:
            ext_id = btn.get("ext")
            if ext_id:
                buttons_by_ext.setdefault(ext_id, []).append(dict(btn))
    return [
        {**ext, "buttons": buttons_by_ext.get(ext["id"], [])}
        for ext in (desc.get("extensions") or [])
        if ext.get("id") and ext.get("status") == "mounted"
    ]


def _match_mounted_extension(query: str, mounted: list[dict]) -> dict | None:
    raw = str(query or "").strip()
    if not raw:
        return None
    bare = raw[len("panel:"):].strip() if raw.lower().startswith("panel:") else raw
    raw_lower = raw.lower()
    bare_lower = bare.lower()

    for ext in mounted:
        if ext["id"] == bare or f"panel:{ext['id']}" == raw:
            return ext
    for ext in mounted:
        comp = ext.get("component") or {}
        btn_labels = [b.get("label", "") for b in ext.get("buttons") or []]
        if raw in (ext.get("name"), comp.get("label"), comp.get("name")) or raw in btn_labels:
            return ext
    for ext in mounted:
        comp = ext.get("component") or {}
        names = {
            str(ext.get("id") or "").lower(),
            f"panel:{ext.get('id', '')}".lower(),
            str(ext.get("name") or "").lower(),
            str(comp.get("label") or "").lower(),
            str(comp.get("name") or "").lower(),
            *(str(b.get("label") or "").lower() for b in ext.get("buttons") or []),
        }
        names.discard("")
        if raw_lower in names or bare_lower in names:
            return ext
    return None


def _resolve_extension_widget_id(ext: dict, pages: list[dict]) -> str | None:
    import ui as host_ui
    ext_id = ext["id"]
    panel_id = f"panel:{ext_id}"
    for page in pages:
        pid = str(page.get("id") or "")
        if pid in (panel_id, ext_id):
            return pid
    saved_buttons = host_ui.ui_settings_get().get("buttons") or {}
    if isinstance(saved_buttons, dict):
        for btn in ext.get("buttons") or []:
            bkey = f"ext:{ext_id}:{btn.get('key', '')}"
            for page_id, btn_list in saved_buttons.items():
                if isinstance(btn_list, list) and bkey in btn_list and any(p.get("id") == page_id for p in pages):
                    return str(page_id)
            custom_page = saved_buttons.get(bkey)
            if isinstance(custom_page, str) and custom_page and any(p.get("id") == custom_page for p in pages):
                return custom_page
    if ext.get("buttons") or not (ext.get("web") or {}).get("panel"):
        group_id = f"group:{ext.get('category') or '其他'}"
        if any(p.get("id") == group_id for p in pages):
            return group_id
    return None


@tool(
    "desktop_open_extension",
    "按扩展 id 或显示名称查找已挂载扩展，并将纵向视口平滑跳转到其所在分页",
    {"query": {"type": "string", "description": "要打开的扩展 id 或显示名称（如 video、Video Toolkits、audio_control、声音与蓝牙）"}},
    ["query"],
    access="use",
)
def desktop_open_extension(query):
    raw = str(query or "").strip()
    if not raw:
        raise UserError("请提供要打开的扩展 id 或显示名称")
    mounted = _mounted_extensions()
    ext = _match_mounted_extension(raw, mounted)
    if ext is None:
        available = "、".join(
            f"{e.get('name')}（{e['id']}）" if e.get("name") and e.get("name") != e["id"] else e["id"]
            for e in mounted
        ) or "（无已挂载扩展）"
        raise UserError(f"找不到扩展：{raw}。可用扩展：{available}")
    pages = core.host_snapshot().get("pages") or []
    widget_id = _resolve_extension_widget_id(ext, pages)
    if widget_id is None:
        expected = f"panel:{ext['id']}" if (ext.get("web") or {}).get("panel") else f"group:{ext.get('category') or '其他'}"
        raise UserError(f"找不到扩展「{ext.get('name') or ext['id']}」（{ext['id']}）所在的分页：{expected}")
    access_control.authorize("desktop_open_extension", "use", [widget_id])
    nav = core.viewport_navigate(widget_id=widget_id, behavior="smooth")
    result = {**nav, "id": ext["id"], "name": ext.get("name") or ext["id"]}
    # 有子窗口按钮（dialog = xxx）的扩展顺带把子窗口打开，和用户点按钮一样；call 按钮会直接执行动作，不替用户点
    dialogs = [b for b in ext.get("buttons") or [] if b.get("dialog")]
    hit = next((b for b in dialogs if raw in (b.get("label"), b.get("key"))), None) or (dialogs[0] if dialogs else None)
    if hit:
        events.emit("extension_open", {"ext": ext["id"], "key": hit.get("key", "")})
        result["opened"] = hit.get("label") or hit.get("key")
    return result


# ---------------------------------------------------------------- 托盘快捷启动
# 数据和保存都在宿主 ui.py（ui.json 的 quick_launch），保存后推 quick_launch 事件，前端据此同步托盘菜单。

def _quick_launch_step_text(step: dict, names: dict) -> str:
    if step["type"] == "call":
        try:
            return expression_check(step["expression"])["description"]
        except UserError:
            return f"{step['expression']}（表达式有误）"
    ext = names.get(step["ext"], step["ext"])
    if step["type"] == "open":
        return f"打开「{ext}」"
    return f"点「{ext}」里的「{step['text']}」按钮"


def _quick_launch_find(items: list[dict], ref) -> dict:
    raw = str(ref or "").strip()
    if not raw:
        raise UserError("请提供快捷启动项的 id 或名字")
    hit = next((i for i in items if i["id"] == raw), None)
    if hit is None:
        named = [i for i in items if i["name"] == raw]
        if len(named) > 1:
            raise UserError(f"有 {len(named)} 个快捷启动项都叫「{raw}」，请用 id：{'、'.join(i['id'] for i in named)}")
        hit = named[0] if named else None
    if hit is None:
        choices = "、".join(f"{i['name']}（{i['id']}）" for i in items) or "（还没有快捷启动项）"
        raise UserError(f"找不到快捷启动项：{raw}。现有：{choices}")
    return hit


@tool(
    "quick_launch_list",
    "列出托盘右键菜单里的快捷启动项（id、名字、按顺序执行的步骤），以及可以编排进步骤的已挂载扩展",
    access="read",
)
def quick_launch_list():
    import ui as host_ui
    mounted = _mounted_extensions()
    names = {e["id"]: e.get("name") or e["id"] for e in mounted}
    lines = []
    for n, item in enumerate(host_ui.quick_launch_list(), 1):
        steps = " → ".join(_quick_launch_step_text(s, names) for s in item["steps"])
        lines.append(f"{n}. {item['name']}（id={item['id']}）：{steps}")
    exts = "、".join(f"{e.get('name') or e['id']}（{e['id']}）" for e in mounted) or "（无）"
    return ("\n".join(lines) or "（托盘里还没有快捷启动项）") + f"\n\n可用扩展：{exts}"


@tool(
    "quick_launch_add",
    "在托盘右键菜单加一个快捷启动项：用户点它时按顺序执行 steps。"
    "步骤有三种：{type: \"open\", ext} 打开扩展；{type: \"click\", ext, text} 点这个扩展里文字等于 text 的按钮；"
    "{type: \"call\", expression} 直接调用组件方法（写法和计划任务的 expression 一样，如 KeyMonitor.start()，"
    "组件和方法用 components_list 查）。能用 call 就用 call：不依赖按钮文字，也不用开界面。"
    "加之前先用 quick_launch_list 看可用扩展",
    {
        "name": {"type": "string", "description": "托盘菜单里显示的名字（最多 40 字）"},
        "steps": {
            "type": "array",
            "description": "按顺序执行的步骤（1 到 32 步）",
            "items": {
                "type": "object",
                "properties": {
                    "type": {"type": "string", "enum": ["open", "click", "call"]},
                    "ext": {"type": "string", "description": "open / click 步骤的扩展 id 或显示名称"},
                    "text": {"type": "string", "description": "click 步骤要点的按钮上的文字（最多 80 字）"},
                    "expression": {"type": "string", "description": "call 步骤的组件方法表达式，如 Shutdown.cancel()"},
                },
                "required": ["type"],
            },
        },
        "position": {"type": "integer", "description": "可选：放在第几项（从 1 开始）；不填放在最后"},
    },
    ["name", "steps"],
    access="write",
)
def quick_launch_add(name, steps, position=None):
    import ui as host_ui
    title = str(name or "").strip()
    if not title:
        raise UserError("快捷启动项的名字不能为空")
    if len(title) > 40:
        raise UserError("快捷启动项的名字最多 40 字")
    if not isinstance(steps, list) or not steps:
        raise UserError("steps 至少要有一步")
    if len(steps) > 32:
        raise UserError("steps 最多 32 步")
    mounted = _mounted_extensions()
    clean = []
    notes = []
    for n, step in enumerate(steps, 1):
        if not isinstance(step, dict):
            raise UserError(f"第 {n} 步要是对象：{{type, ext, text}} 或 {{type, expression}}")
        stype = str(step.get("type") or "").strip()
        if stype not in ("open", "click", "call"):
            raise UserError(f"第 {n} 步的 type 只能是 open、click 或 call")
        if stype == "call":
            text = str(step.get("expression") or "").strip()
            if not text:
                raise UserError(f"第 {n} 步是 call，要给组件方法表达式 expression，如 KeyMonitor.start()")
            if len(text) > host_ui.QUICK_LAUNCH_EXPRESSION_LIMIT:
                raise UserError(f"第 {n} 步的表达式最多 {host_ui.QUICK_LAUNCH_EXPRESSION_LIMIT} 字")
            try:
                checked = expression_check(text)
            except UserError as error:
                raise UserError(f"第 {n} 步的表达式有误：{error}") from None
            notes += [f"第 {n} 步：{warning}" for warning in checked["warnings"]]
            clean.append({"type": "call", "expression": text})
            continue
        ext = _match_mounted_extension(str(step.get("ext") or ""), mounted)
        if ext is None:
            raise UserError(f"第 {n} 步找不到扩展：{step.get('ext')}。用 quick_launch_list 看可用扩展")
        if stype == "open":
            clean.append({"type": "open", "ext": ext["id"]})
            continue
        text = str(step.get("text") or "").strip()
        if not text:
            raise UserError(f"第 {n} 步是 click，要给按钮文字 text")
        if len(text) > 80:
            raise UserError(f"第 {n} 步的按钮文字最多 80 字")
        clean.append({"type": "click", "ext": ext["id"], "text": text})
    items = host_ui.quick_launch_list()
    if len(items) >= 64:
        raise UserError("快捷启动项最多 64 个，先删掉一些")
    taken = {i["id"] for i in items}
    new_id = f"ql_{uuid.uuid4().hex[:8]}"
    while new_id in taken:
        new_id = f"ql_{uuid.uuid4().hex[:8]}"
    index = len(items)
    if position is not None:
        try:
            index = min(max(int(position), 1), len(items) + 1) - 1
        except (TypeError, ValueError):
            raise UserError("position 要填数字（从 1 开始）")
    items.insert(index, {"id": new_id, "name": title, "steps": clean})
    host_ui.quick_launch_set(items)
    names = {e["id"]: e.get("name") or e["id"] for e in mounted}
    flow = " → ".join(_quick_launch_step_text(s, names) for s in clean)
    tail = "".join(f"\n提示：{note}" for note in notes)
    return f"已在托盘加上快捷启动「{title}」（id={new_id}，第 {index + 1} 项）：{flow}{tail}"


@tool(
    "quick_launch_delete",
    "从托盘右键菜单删掉一个快捷启动项",
    {"item": {"type": "string", "description": "快捷启动项的 id 或名字（quick_launch_list 能看到）"}},
    ["item"],
    access="write",
)
def quick_launch_delete(item):
    import ui as host_ui
    items = host_ui.quick_launch_list()
    hit = _quick_launch_find(items, item)
    host_ui.quick_launch_set([i for i in items if i["id"] != hit["id"]])
    return f"已从托盘删掉快捷启动「{hit['name']}」（id={hit['id']}）"


@tool(
    "desktop_decision_request",
    "在 WinAuto 显示非模态决策气泡，并返回 requestId；稍后用 desktop_decision_status 查询用户选择",
    {
        "request_id": {"type": "string", "description": "可选的幂等请求 id；留空由宿主生成"},
        "page_id": {"type": "string", "description": "可选的关联分页 id，气泡可跳转到这里"},
        "agent_name": {"type": "string", "description": "气泡显示的 Agent 名称"},
        "prompt": {"type": "string", "description": "需要用户决定的问题"},
        "options": {"type": "array", "items": {"type": "object"}, "description": "选项数组，每项含唯一 id 与 label"},
    },
    ["prompt", "options"],
    access="use",
    target_arg="page_id",
)
def desktop_decision_request(prompt, options, request_id="", page_id="", agent_name="Agent"):
    return core.decision_request(request_id, page_id, agent_name, prompt, options)


@tool(
    "desktop_decision_status",
    "查询异步决策请求状态；resolved 时 selectedOptionId 是用户的选择",
    {"request_id": {"type": "string", "description": "desktop_decision_request 返回的 requestId"}},
    ["request_id"],
    access="read",
)
def desktop_decision_status(request_id):
    return core.decision_status(request_id)


@tool(
    "desktop_decision_cancel",
    "取消尚未响应的 WinAuto 决策请求",
    {"request_id": {"type": "string", "description": "要取消的 requestId"}},
    ["request_id"],
    access="use",
)
def desktop_decision_cancel(request_id):
    return core.decision_cancel(request_id)


assistant_peers.register_peer_tools(tool)


def mcp_active_operations():
    return active_operations()


def stdio_server(context=None) -> dict:
    """给 Claude / Codex CLI 用的 stdio MCP 服务：{command, args, env}，拉起 stdio_bridge.py 转发到 POST /mcp。"""
    if not registry.server_port:
        raise UserError("后台 HTTP 服务还没起来")
    context = context if isinstance(context, dict) else {}
    return {
        "command": sys.executable,
        "args": [str(Path(__file__).resolve().parent / "stdio_bridge.py")],
        "env": {
            "WINAUTO_MCP_URL": f"http://127.0.0.1:{registry.server_port}/mcp",
            "WINAUTO_MCP_TOKEN": TOKEN,
            "WINAUTO_MCP_AGENT_ID": str(context.get("agentId") or "external-cli"),
            "WINAUTO_MCP_CONVERSATION_ID": str(context.get("conversationId") or ""),
        },
    }


# ---------------------------------------------------------------- 对外：POST /mcp

@on_startup
def publish_endpoint():
    """把 /mcp 的地址和令牌写到用户数据目录，外部 MCP 客户端从这里读。"""
    if not registry.server_port:
        return
    info = {"url": f"http://127.0.0.1:{registry.server_port}/mcp", "headers": {"Authorization": f"Bearer {TOKEN}"}}
    try:
        user_file("mcp.json").write_text(json.dumps(info, ensure_ascii=False, indent=2), encoding="utf-8")
    except OSError as e:
        print(f"[mcp] 写 mcp.json 失败: {e}")


@registry.route("/mcp")
def http_endpoint(headers, body: bytes):
    scheme, _, token = (headers.get("Authorization") or "").partition(" ")
    if scheme.lower() != "bearer" or not secrets.compare_digest(token.strip(), TOKEN):
        return HTTPStatus.UNAUTHORIZED, b"unauthorized", "text/plain"
    try:
        reply = handle(json.loads(body or b"null"))
    except ValueError:
        reply = _error(None, -32700, "Parse error")
    if reply is None:
        return HTTPStatus.ACCEPTED, b"", "text/plain"
    return HTTPStatus.OK, json.dumps(reply, ensure_ascii=False, default=str).encode(), "application/json; charset=utf-8"


def handle(message):
    """处理一条 JSON-RPC 消息（或批量），返回响应；全是通知时返回 None。"""
    if isinstance(message, list):
        replies = [r for r in (handle(m) for m in message) if r is not None]
        return replies or None
    if not isinstance(message, dict):
        return _error(None, -32600, "Invalid Request")
    mid = message.get("id")
    if mid is None:   # 通知（notifications/initialized 之类）不用回
        return None
    method = message.get("method")
    params = message.get("params") or {}
    if method == "initialize":
        return _result(mid, {
            "protocolVersion": params.get("protocolVersion") or PROTOCOL_VERSION,
            "capabilities": {"tools": {"listChanged": False}},
            "serverInfo": {"name": "winauto", "version": "0.1.0"},
            "instructions": "WinAuto 桌面组件：AI 记事本（表格、Markdown 文档、计划任务）和讲述说话。",
        })
    if method == "ping":
        return _result(mid, {})
    if method == "tools/list":
        return _result(mid, {"tools": list_tools()})
    if method == "tools/call":
        context = params.get("_meta") if isinstance(params.get("_meta"), dict) else {}
        text, error = execute(params.get("name"), params.get("arguments"), context)
        return _result(mid, {"content": [{"type": "text", "text": text}], "isError": error})
    return _error(mid, -32601, f"Method not found: {method}")


def _result(mid, result):
    return {"jsonrpc": "2.0", "id": mid, "result": result}


def _error(mid, code, message):
    return {"jsonrpc": "2.0", "id": mid, "error": {"code": code, "message": message}}
