"""后台自带的命令：界面状态、诊断、打开路径、扩展清单。功能本身都在 extension/ 里。"""
from __future__ import annotations

import os
import sys
import threading
import time
import uuid
from copy import deepcopy
from datetime import datetime

import desktop
import events
import extensions
import native
import registry
from registry import UserError, command, get_state
from paths import user_file


_host_lock = threading.Lock()
_host_snapshot = {"pages": [], "windows": [], "viewport": {}}
_decision_lock = threading.Lock()
_decisions: dict[str, dict] = {}
_decision_subscribers: list = []
_decision_epoch = str(uuid.uuid4())
_decision_revision = 0
_hub_lock = threading.Lock()
_hub_transfers: dict[str, dict] = {}
_hub_requests_by_widget: dict[str, str] = {}
_hub_epoch = str(uuid.uuid4())
_hub_revision = 0


def _items(value, name, limit=1000):
    if value is None:
        return None
    if not isinstance(value, list):
        raise UserError(f"{name} 必须是数组")
    if len(value) > limit:
        raise UserError(f"{name} 最多 {limit} 项")
    if any(not isinstance(item, dict) for item in value):
        raise UserError(f"{name} 的每一项都必须是对象")
    return value


@command
def app_state():
    return get_state()


@command
def ping():
    return {
        "python": sys.version.split()[0],
        "executable": sys.executable,
        "cwd": os.getcwd(),
        "time": datetime.now().isoformat(sep=" ", timespec="seconds"),
    }


@command
def open_path(path=""):
    try:
        native.open_path(path)
    except FileNotFoundError as e:
        raise UserError(str(e))


@command
def desktop_wallpaper():
    """磨砂控件底下要铺的壁纸：文件版本、尺寸、契合度（fill / fit / stretch / span / center / tile）。"""
    return desktop.wallpaper_info()


@command
def extensions_list():
    return extensions.describe()


@command
def extensions_reload():
    """壳导入插件、写好清单之后调用：挂载新扩展，返回新挂载的扩展 id。"""
    return extensions.reload_new()


@command
def host_catalog():
    """Extension 使用的宿主目录：分页扩展元数据与当前 MCP 工具名称。"""
    result = extensions.describe()
    try:
        tools = extensions.module("mcp").list_tools()
    except (UserError, AttributeError):
        tools = []
    return {
        "extensions": result["extensions"],
        "mcp": [{"name": tool["name"], "description": tool.get("description", "")} for tool in tools],
    }


def _with_component_states(snapshot: dict) -> dict:
    """宿主快照里的分页带上组件的可读状态摘要（registry.set_component_state 登记的，按分页 id 合并）。"""
    states = registry.page_states()
    if states:
        snapshot["pages"] = [{**page, "state": {**page.get("state", {}), **states[page.get("id")]}}
                             if page.get("id") in states else page for page in snapshot["pages"]]
    return snapshot


@command
def component_states():
    """所有组件的可读状态摘要；页面启动时取一次，之后跟着 SSE component_state 更新。"""
    return registry.component_states()


@command
def host_snapshot_update(pages=None, windows=None, viewport=None):
    """主页面上报宿主可观察状态；扩展和 MCP 从 host_snapshot 读取同一份快照。"""
    pages = _items(pages, "pages")
    windows = _items(windows, "windows")
    if viewport is not None and not isinstance(viewport, dict):
        raise UserError("viewport 必须是对象")
    with _host_lock:
        if pages is not None:
            _host_snapshot["pages"] = pages
        if windows is not None:
            _host_snapshot["windows"] = windows
        if viewport is not None:
            _host_snapshot["viewport"] = viewport
        return _with_component_states(deepcopy(_host_snapshot))


@command
def host_snapshot():
    """返回最近一次页面/窗口/视口快照（分页带上组件状态摘要）。"""
    with _host_lock:
        return _with_component_states(deepcopy(_host_snapshot))


@command
def viewport_navigate(widget_id="", behavior="smooth"):
    """统一的纵向视口导航入口；页面、MCP 与系统功能都经由同一事件调度。"""
    widget_id = str(widget_id).strip()
    if not widget_id:
        raise UserError("widget_id 不能为空")
    if behavior not in ("smooth", "auto"):
        raise UserError("behavior 只能是 smooth 或 auto")
    with _host_lock:
        page = next((page for page in _host_snapshot["pages"] if page.get("id") == widget_id), None)
    if page is None:
        raise UserError(f"找不到分页：{widget_id}")
    if page.get("visible") is False:
        raise UserError(f"分页当前已隐藏：{widget_id}")
    events.emit("viewport_navigate", {"widgetId": widget_id, "behavior": behavior})
    return {"widgetId": widget_id, "behavior": behavior}


def _capture_hub_region(transfer_id, capture_rect):
    if not isinstance(capture_rect, dict):
        return {"available": False, "reason": "capture-rect-unavailable"}
    try:
        values = [int(round(float(capture_rect[key]))) for key in ("x", "y", "w", "h")]
        x, y, width, height = values
    except (KeyError, TypeError, ValueError, OverflowError):
        return {"available": False, "reason": "capture-rect-invalid"}
    if width < 1 or height < 1 or width > 10000 or height > 10000:
        return {"available": False, "reason": "capture-rect-invalid"}
    try:
        from PIL import ImageGrab
        target = user_file("hub_snapshots", f"{transfer_id}.png")
        target.parent.mkdir(parents=True, exist_ok=True)
        image = ImageGrab.grab(bbox=(x, y, x + width, y + height), all_screens=True)
        image.save(target, "PNG")
        return {"available": True, "path": str(target), "width": image.width, "height": image.height}
    except Exception as error:
        return {"available": False, "reason": f"capture-failed:{type(error).__name__}"}


def _hub_snapshot_locked():
    return {"epoch": _hub_epoch, "revision": _hub_revision,
            "transfers": [deepcopy(item) for item in _hub_transfers.values() if item["status"] == "active"]}


@command
def hub_snapshot():
    with _hub_lock:
        return _hub_snapshot_locked()


@command
def hub_send_request(widget_id="", transfer_id=""):
    """让可见宿主在下一帧执行一次 Send to Hub 抓取；MCP 与 UI 共用同一前端入口。"""
    widget_id = str(widget_id or "").strip()
    requested_id = str(transfer_id or "").strip()
    with _host_lock:
        page = next((item for item in _host_snapshot["pages"] if item.get("id") == widget_id), None)
    if page is None or page.get("visible") is False:
        raise UserError(f"分页不可用：{widget_id}")
    with _hub_lock:
        existing = next((item for item in _hub_transfers.values()
                         if item["widgetId"] == widget_id and item["status"] == "active"), None)
        if existing:
            return {"transferId": existing["transferId"], "widgetId": widget_id, "status": "active"}
        transfer_id = _hub_requests_by_widget.get(widget_id) or requested_id or f"hub:{uuid.uuid4()}"
        _hub_requests_by_widget[widget_id] = transfer_id
    label = str(page.get("label") or widget_id).strip()[:200]
    events.emit("hub_send_request", {"widgetId": widget_id, "label": label, "transferId": transfer_id})
    return {"transferId": transfer_id, "widgetId": widget_id, "status": "requested"}


@command
def hub_transfer_open(widget_id="", label="", semantic=None, capture_rect=None, access="inherited", transfer_id=""):
    """一次性抓取分页并把它登记为 Hub 对话上下文；不会轮询截图。"""
    widget_id, label = str(widget_id or "").strip(), str(label or "").strip()
    transfer_id = str(transfer_id or f"hub:{uuid.uuid4()}").strip()
    if not widget_id or not label:
        raise UserError("widget_id 和 label 不能为空")
    if len(widget_id) > 300 or len(label) > 200 or len(transfer_id) > 300:
        raise UserError("Hub 参数过长")
    if not isinstance(semantic, dict):
        raise UserError("semantic 必须是对象")
    with _host_lock:
        page = next((item for item in _host_snapshot["pages"] if item.get("id") == widget_id), None)
    if page is None or page.get("visible") is False:
        raise UserError(f"分页不可用：{widget_id}")
    inherited = page.get("agentAccess", "inherited")
    access = access if access in ("inherited", "read", "use") else inherited
    if access != inherited:
        raise UserError("Hub 只能继承原分页权限，不能提升权限")
    with _hub_lock:
        existing = _hub_transfers.get(transfer_id)
        if existing:
            if existing["widgetId"] != widget_id:
                raise UserError("transfer_id 已被其他分页占用")
            return deepcopy(existing)
    capture_name = uuid.uuid5(uuid.NAMESPACE_URL, transfer_id).hex
    visual = _capture_hub_region(capture_name, capture_rect)
    item = {"transferId": transfer_id, "widgetId": widget_id, "label": label, "status": "active",
            "access": access, "semantic": deepcopy(semantic), "visual": visual,
            "createdAt": round(time.time() * 1000)}
    # 场景注入和 Hub 登记属于同一动作（静默上下文，不触发模型调用）；由订阅了 Hub 场景的扩展处理，宿主不认具体扩展
    item["chatContext"] = registry.emit_hub_scene({
        "type": "open", "transferId": transfer_id, "label": label, "semantic": deepcopy(semantic),
        "screenshot": visual.get("path", ""), "access": access,
    }) or {"available": False, "reason": "没有扩展接收 Hub 场景"}
    global _hub_revision
    with _hub_lock:
        _hub_transfers[transfer_id] = item
        _hub_requests_by_widget.pop(widget_id, None)
        if len(_hub_transfers) > 500:
            for old_id, old in list(_hub_transfers.items()):
                if old["status"] != "active" and old_id != transfer_id:
                    del _hub_transfers[old_id]
                    if len(_hub_transfers) <= 500:
                        break
        _hub_revision += 1
        snapshot = _hub_snapshot_locked()
    events.emit("hub_transfers", snapshot)
    return deepcopy(item)


@command
def hub_transfer_return(transfer_id=""):
    transfer_id = str(transfer_id or "").strip()
    global _hub_revision
    with _hub_lock:
        item = _hub_transfers.get(transfer_id)
        if item is None:
            raise UserError(f"找不到 Hub 上下文：{transfer_id}")
        if item["status"] == "returned":
            return deepcopy(item)
        item["status"] = "returned"
        item["returnedAt"] = round(time.time() * 1000)
        _hub_revision += 1
        result, snapshot = deepcopy(item), _hub_snapshot_locked()
    registry.emit_hub_scene({"type": "return", "transferId": transfer_id})
    events.emit("hub_transfers", snapshot)
    return result


def _hub_reset_for_tests():
    global _hub_revision
    with _hub_lock:
        _hub_transfers.clear()
        _hub_requests_by_widget.clear()
        _hub_revision = 0


def _decision_public(item):
    return deepcopy(item)


def _pending_decisions_locked():
    return [_decision_public(item) for item in _decisions.values() if item["status"] == "pending"]


def _decision_snapshot_locked():
    return {"epoch": _decision_epoch, "revision": _decision_revision, "requests": _pending_decisions_locked()}


def _emit_decisions(snapshot):
    events.emit("decision_requests", snapshot)


@command
def decision_snapshot():
    """页面重载/SSE 重连后的权威待决策快照。"""
    with _decision_lock:
        return _decision_snapshot_locked()


@command
def decision_request(request_id="", page_id="", agent_name="Agent", prompt="", options=None):
    """创建一次异步用户决策；调用方随后用 decision_status 查询最终选择。"""
    request_id = str(request_id or f"decision:{uuid.uuid4()}").strip()
    page_id = str(page_id or "").strip()
    agent_name = str(agent_name or "Agent").strip()
    prompt = str(prompt or "").strip()
    if not request_id or len(request_id) > 200:
        raise UserError("request_id 不能为空且最多 200 个字符")
    if not prompt or len(prompt) > 2000:
        raise UserError("prompt 不能为空且最多 2000 个字符")
    if not agent_name or len(agent_name) > 100:
        raise UserError("agent_name 不能为空且最多 100 个字符")
    if page_id:
        with _host_lock:
            page = next((page for page in _host_snapshot["pages"] if page.get("id") == page_id), None)
        if page is None:
            raise UserError(f"找不到分页：{page_id}")
    if not isinstance(options, list) or not 1 <= len(options) <= 10:
        raise UserError("options 必须包含 1 到 10 个选项")
    normalized = []
    seen = set()
    for option in options:
        if not isinstance(option, dict):
            raise UserError("每个选项必须是对象")
        option_id = str(option.get("id") or "").strip()
        label = str(option.get("label") or "").strip()
        if not option_id or len(option_id) > 100 or option_id in seen:
            raise UserError("选项 id 必须唯一、非空且最多 100 个字符")
        if not label or len(label) > 200:
            raise UserError("选项 label 不能为空且最多 200 个字符")
        seen.add(option_id)
        normalized.append({"id": option_id, "label": label})
    item = {
        "requestId": request_id,
        "pageId": page_id,
        "agentName": agent_name,
        "prompt": prompt,
        "options": normalized,
        "status": "pending",
        "createdAt": round(time.time() * 1000),
    }
    global _decision_revision
    with _decision_lock:
        existing = _decisions.get(request_id)
        if existing is not None:
            comparable = {key: existing.get(key) for key in ("pageId", "agentName", "prompt", "options")}
            wanted = {key: item[key] for key in comparable}
            if comparable != wanted:
                raise UserError(f"request_id 已被不同请求占用：{request_id}")
            return _decision_public(existing)
        if sum(value["status"] == "pending" for value in _decisions.values()) >= 100:
            raise UserError("待决策请求最多 100 个")
        _decisions[request_id] = item
        # 决策是会话态，但已完成记录仍供 Agent 轮询；保留最近记录并避免长期运行无界增长。
        if len(_decisions) > 1000:
            for old_id, old in list(_decisions.items()):
                if old["status"] != "pending" and old_id != request_id:
                    del _decisions[old_id]
                    if len(_decisions) <= 1000:
                        break
        _decision_revision += 1
        snapshot = _decision_snapshot_locked()
    _emit_decisions(snapshot)
    return _decision_public(item)


@command
def decision_status(request_id=""):
    request_id = str(request_id or "").strip()
    with _decision_lock:
        item = _decisions.get(request_id)
        if item is None:
            raise UserError(f"找不到决策请求：{request_id}")
        return _decision_public(item)


def on_decision_resolved(fn):
    """订阅异步决策完成事件（status 变为 resolved 后在锁外调用 fn(result_copy)）。返回取消订阅函数。"""
    if not callable(fn):
        raise TypeError("decision resolved subscriber must be callable")
    with _decision_lock:
        if fn not in _decision_subscribers:
            _decision_subscribers.append(fn)
    return lambda: off_decision_resolved(fn)


def off_decision_resolved(fn):
    """取消订阅异步决策完成事件。"""
    with _decision_lock:
        try:
            _decision_subscribers.remove(fn)
        except ValueError:
            pass


@command
def decision_respond(request_id="", option_id=""):
    """用户界面的唯一响应入口；更新权威状态后广播新的 pending 快照。"""
    request_id, option_id = str(request_id or "").strip(), str(option_id or "").strip()
    global _decision_revision
    with _decision_lock:
        item = _decisions.get(request_id)
        if item is None:
            raise UserError(f"找不到决策请求：{request_id}")
        if item["status"] != "pending":
            if item.get("selectedOptionId") == option_id:
                return _decision_public(item)
            raise UserError("这个决策请求已经结束")
        if option_id not in {option["id"] for option in item["options"]}:
            raise UserError(f"决策请求没有选项：{option_id}")
        item["status"] = "resolved"
        item["selectedOptionId"] = option_id
        item["respondedAt"] = round(time.time() * 1000)
        _decision_revision += 1
        result, snapshot = _decision_public(item), _decision_snapshot_locked()
        subscribers = list(_decision_subscribers)
    _emit_decisions(snapshot)
    for subscriber in subscribers:
        try:
            subscriber(deepcopy(result))
        except Exception as exc:
            print(f"[decision] subscriber {getattr(subscriber, '__name__', subscriber)} failed: {exc}")
    return result


@command
def decision_cancel(request_id=""):
    request_id = str(request_id or "").strip()
    global _decision_revision
    with _decision_lock:
        item = _decisions.get(request_id)
        if item is None:
            raise UserError(f"找不到决策请求：{request_id}")
        if item["status"] == "pending":
            item["status"] = "canceled"
            item["respondedAt"] = round(time.time() * 1000)
            _decision_revision += 1
        result, snapshot = _decision_public(item), _decision_snapshot_locked()
    _emit_decisions(snapshot)
    return result


def _decision_reset_for_tests():
    global _decision_revision
    with _decision_lock:
        _decisions.clear()
        _decision_subscribers.clear()
        _decision_revision = 0
