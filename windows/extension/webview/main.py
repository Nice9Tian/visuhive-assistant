"""WebView 子分页与网址书签的持久模型；原生渲染由 Rust 宿主负责。

子插件（plugins/*/plugin.ini）：WebView 核心只认清单，不点名任何子插件。每个子插件声明一个「网页适配器」
（精确 host、注入脚本、上报字段白名单和大小上限）和一个组件（英文驼峰名 + 方法）。启动时扫描、校验：
  - 适配器交给前端，由前端 invoke webview_register_adapter 登记给壳；
  - 组件登记进 MCP 注册表：实例 = 当前网址属于该适配器的 WebView 分页，方法映射到页面脚本里的动作；
  - 前端收到壳的 webview-adapter-state 后回传 webview_adapter_state，这里保存最新状态并 state_changed 更新摘要。
"""
from __future__ import annotations

import configparser
import json
import re
import threading
import uuid
from pathlib import Path
from urllib.parse import urlsplit

import access_control
import events
import extensions
from paths import user_file
from registry import UserError

FILE = user_file("webviews.json")
_lock = threading.RLock()

# 子插件契约版本：plugin.ini 的 webview = >=1.0.0,<2.0.0 按它判断兼容
WEBVIEW_VERSION = "1.0.0"
PLUGIN_DIR = Path(__file__).resolve().parent / "plugins"
# WebView 自己的状态摘要（网页声音）登记在这个组件名下；各子插件的摘要登记在各自组件名下，按分页 id 合并进快照
AUDIO_COMPONENT = "WebView"


def _url(raw):
    value = str(raw or "").strip()
    if len(value) > 2048:
        raise UserError("网址最多 2048 个字符")
    parsed = urlsplit(value)
    if parsed.scheme not in ("http", "https") or not parsed.netloc:
        raise UserError("WebView 只允许 http 或 https 网址")
    return value


def _clean_page(raw):
    if not isinstance(raw, dict):
        raise UserError("WebView 分页格式不对")
    page_id = str(raw.get("id") or "").strip()
    if not page_id.startswith("webview:") or len(page_id) > 200:
        raise UserError("WebView page id 不对")
    title = str(raw.get("title") or "WebBrowser").strip()[:80] or "WebBrowser"
    current = _url(raw.get("url"))
    urls = []
    seen = set()
    for item in raw.get("urls") or []:
        if not isinstance(item, dict):
            raise UserError("网址列表格式不对")
        url = _url(item.get("url"))
        if url in seen:
            continue
        seen.add(url)
        urls.append({"title": str(item.get("title") or url).strip()[:100] or url, "url": url})
    if current not in seen:
        urls.insert(0, {"title": title, "url": current})
    return {"id": page_id, "title": title, "url": current, "urls": urls[:100]}


def _load():
    try:
        raw = json.loads(FILE.read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return []
    if not isinstance(raw, list):
        return []
    pages = []
    for item in raw:
        try:
            pages.append(_clean_page(item))
        except UserError:
            continue
    return pages


def _save(pages):
    FILE.parent.mkdir(parents=True, exist_ok=True)
    temporary = FILE.with_suffix(".tmp")
    temporary.write_text(json.dumps(pages, ensure_ascii=False, indent=2), encoding="utf-8")
    temporary.replace(FILE)


def webview_list():
    with _lock:
        return {"pages": _load()}


def webview_create(title="WebBrowser", url="https://example.com"):
    page = _clean_page({
        "id": f"webview:{uuid.uuid4().hex}", "title": title, "url": url,
        "urls": [{"title": title, "url": url}],
    })
    # 新网页默认只读；用户必须通过同一 Tag/机器人快捷开关显式授予 Use。
    # 先落权限再公开分页：即使分页文件写入失败，也只会留下无害的只读孤项，不能短暂产生 inherited/use 页面。
    access_control.window_permissions_set(page["id"], "read")
    try:
        with _lock:
            pages = _load()
            pages.append(page)
            _save(pages)
    except BaseException:
        access_control.remove_page(page["id"])
        raise
    events.emit("webview_changed", {"action": "created", "page": page})
    return page


def webview_update(page_id="", title=None, url=None, urls=None):
    with _lock:
        pages = _load()
        index = next((i for i, page in enumerate(pages) if page["id"] == page_id), None)
        if index is None:
            raise UserError(f"找不到 WebView 分页：{page_id}")
        updated = dict(pages[index])
        if title is not None:
            updated["title"] = title
        if url is not None:
            updated["url"] = url
        if urls is not None:
            updated["urls"] = urls
        updated = _clean_page(updated)
        pages[index] = updated
        _save(pages)
    events.emit("webview_changed", {"action": "updated", "page": updated})
    return updated


def webview_delete(page_id=""):
    with _lock:
        pages = _load()
        remaining = [page for page in pages if page["id"] != page_id]
        if len(remaining) == len(pages):
            raise UserError(f"找不到 WebView 分页：{page_id}")
        _save(remaining)
    access_control.remove_page(page_id)
    _clear_page_state(page_id)
    events.emit("webview_changed", {"action": "deleted", "pageId": page_id})
    return {"pageId": page_id, "deleted": True}


def webview_request_navigate(page_id="", url=""):
    page = webview_update(page_id, url=url)
    events.emit("webview_navigate", {"pageId": page_id, "url": page["url"]})
    return {"pageId": page_id, "url": page["url"]}


# ---------------------------------------------------------------- 子插件：扫描与校验

PLUGIN_ID = re.compile(r"[a-z0-9][a-z0-9_-]{0,39}")
FIELD_NAME = re.compile(r"[A-Za-z][A-Za-z0-9_]{0,39}")
HOST_LABEL = re.compile(r"[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?")
RESERVED_FIELDS = {"audio", "adapter"}
PARAM_TYPES = {"string", "number", "integer", "boolean"}
MAX_SCRIPT_BYTES = 256 * 1024
MAX_STATE_LIMIT = 16 * 1024

PLUGINS: dict[str, dict] = {}        # 子插件 id → 校验过的清单
PLUGIN_ERRORS: dict[str, str] = {}   # 子插件 id → 没加载的原因


class PluginError(Exception):
    pass


def _host(raw):
    host = str(raw or "").strip().rstrip(".").lower()
    if not host or len(host) > 253 or not all(HOST_LABEL.fullmatch(label) for label in host.split(".")):
        raise PluginError(f"host 必须是精确主机名（不能带通配符、端口或路径）：{raw!r}")
    return host


def url_host(url):
    """网址的 host（小写、去掉结尾的点）；和壳的精确匹配规则一致。"""
    try:
        parsed = urlsplit(str(url or ""))
    except ValueError:
        return ""
    if parsed.scheme not in ("http", "https"):
        return ""
    return (parsed.hostname or "").rstrip(".").lower()


def _file_in(base: Path, rel, suffix):
    rel = str(rel or "").strip()
    if not rel:
        raise PluginError(f"缺少 {suffix} 文件")
    target = (base / rel).resolve()
    if not target.is_relative_to(base.resolve()):
        raise PluginError(f"文件 {rel} 跑出了子插件文件夹")
    if target.suffix.lower() != suffix or not target.is_file():
        raise PluginError(f"找不到 {suffix} 文件：{rel}")
    return target


def _field(name, raw):
    if not FIELD_NAME.fullmatch(name) or name in RESERVED_FIELDS:
        raise PluginError(f"上报字段名不合法或被保留：{name}")
    kind, _, rest = str(raw).strip().partition(":")
    if kind == "text":
        try:
            size = int(rest)
        except ValueError:
            raise PluginError(f"文字字段 {name} 要写成 text:最多字符数") from None
        if not 1 <= size <= 4096:
            raise PluginError(f"文字字段 {name} 的长度要在 1–4096 之间")
        return {"type": "text", "max": size}
    if kind == "bool" and not rest:
        return {"type": "bool"}
    if kind == "number":
        spec = {"type": "number"}
        if rest:
            try:
                low, high = (float(part) for part in rest.split(":"))
            except ValueError:
                raise PluginError(f"数字字段 {name} 要写成 number:最小:最大") from None
            if low > high:
                raise PluginError(f"数字字段 {name} 的范围不对")
            spec.update(min=low, max=high)
        return spec
    raise PluginError(f"字段 {name} 的类型只能是 text:N、bool 或 number:最小:最大")


def _method(name, section):
    if not name.isidentifier():
        raise PluginError(f"方法名不合法：{name}")
    access = section.get("access", "use").strip()
    if access not in ("read", "write", "use"):
        raise PluginError(f"方法 {name} 的 access 必须是 read、write 或 use")
    if name == "be_read":
        if access != "read":
            raise PluginError("be_read 的 access 必须是 read")
        action = ""
    else:
        action = section.get("action", "").strip()
        if not action.isidentifier() or action.startswith("_"):
            raise PluginError(f"方法 {name} 要写 action（页面脚本里的动作名）")
    params = {}
    for key, value in section.items():
        if not key.startswith("param."):
            continue
        param = key[len("param."):]
        if not param.isidentifier() or param == "page_id":
            raise PluginError(f"方法 {name} 的参数名不合法：{param}")
        kind, _, text = value.partition(",")
        if kind.strip() not in PARAM_TYPES:
            raise PluginError(f"方法 {name} 的参数 {param} 类型只能是 {'、'.join(sorted(PARAM_TYPES))}")
        params[param] = {"type": kind.strip(), "description": text.strip()}
    return {"method": name, "action": action, "access": access, "params": params,
            "description": section.get("description", "").strip(), "describe": section.get("describe", "").strip()}


def parse_plugin(ini_path) -> dict:
    """读一个子插件清单并校验；不合格抛 PluginError（写明缺什么、哪里不兼容）。"""
    ini_path = Path(ini_path).resolve()
    base = ini_path.parent
    plugin_id = base.name
    if not PLUGIN_ID.fullmatch(plugin_id):
        raise PluginError(f"子插件文件夹名只能是小写字母、数字、- 或 _：{plugin_id}")
    parser = configparser.ConfigParser(interpolation=None, inline_comment_prefixes=(";", "#"))
    parser.optionxform = str
    try:
        with open(ini_path, encoding="utf-8-sig") as f:
            parser.read_file(f)
    except (OSError, configparser.Error) as e:
        raise PluginError(f"读不了 plugin.ini：{e}") from None
    if not parser.has_section("plugin"):
        raise PluginError("plugin.ini 缺少 [plugin] 段")
    meta = parser["plugin"]
    missing = [key for key in ("name", "label", "webview", "hosts", "page_script") if not meta.get(key, "").strip()]
    if missing:
        raise PluginError(f"plugin.ini 缺少 {', '.join(missing)}")
    name = meta["name"].strip()
    if not extensions.COMPONENT_NAME.fullmatch(name):
        raise PluginError(f"组件名必须是英文驼峰：{name}")
    requirement = meta["webview"].strip()
    try:
        compatible = extensions._shell_compatible(requirement, WEBVIEW_VERSION)
    except extensions.ExtensionError as e:
        raise PluginError(f"webview 版本范围写错了：{e}") from None
    if not compatible:
        raise PluginError(f"要求 WebView {requirement}，当前子插件契约版本是 {WEBVIEW_VERSION}")
    hosts = []
    for raw in meta["hosts"].split(","):
        if raw.strip():
            host = _host(raw)
            if host not in hosts:
                hosts.append(host)
    if not hosts:
        raise PluginError("hosts 不能为空")
    script_file = _file_in(base, meta["page_script"], ".js")
    script = script_file.read_text(encoding="utf-8")
    if not script.strip() or len(script.encode("utf-8")) > MAX_SCRIPT_BYTES:
        raise PluginError("page_script 不能为空，且最多 256KB")
    presenter = _file_in(base, meta["presenter"], ".js").relative_to(base).as_posix() if meta.get("presenter", "").strip() else ""
    style = _file_in(base, meta["style"], ".css").relative_to(base).as_posix() if meta.get("style", "").strip() else ""
    if not parser.has_section("state") or not parser["state"]:
        raise PluginError("plugin.ini 缺少 [state] 上报字段白名单")
    fields = {key: _field(key, value) for key, value in parser["state"].items()}
    try:
        limit = int(meta.get("state_limit", "2048"))
    except ValueError:
        raise PluginError("state_limit 必须是整数") from None
    if not 1 <= limit <= MAX_STATE_LIMIT:
        raise PluginError(f"state_limit 要在 1–{MAX_STATE_LIMIT} 之间")
    summary = [item.strip() for item in meta.get("summary", "").split(",") if item.strip()] or list(fields)
    unknown = [item for item in summary if item not in fields]
    if unknown:
        raise PluginError(f"summary 里的字段没有在 [state] 声明：{', '.join(unknown)}")
    methods = {}
    for section in parser.sections():
        if section.startswith("method."):
            method = _method(section[len("method."):], parser[section])
            methods[method["method"]] = method
    return {"id": plugin_id, "name": name, "label": meta["label"].strip(), "webview": requirement, "hosts": hosts,
            "script": script, "presenter": presenter, "style": style, "fields": fields, "limit": limit,
            "summary": summary, "methods": methods, "dir": base}


def scan_plugins(directory=None):
    """扫描 plugins/*/plugin.ini，返回 (合格的子插件, 没加载的原因)。组件名或 host 撞了的，后来的跳过。"""
    directory = Path(directory or PLUGIN_DIR)
    plugins, errors = {}, {}
    for ini in sorted(directory.glob("*/plugin.ini")) if directory.is_dir() else []:
        plugin_id = ini.parent.name
        try:
            plugin = parse_plugin(ini)
            for other in plugins.values():
                if other["name"] == plugin["name"]:
                    raise PluginError(f"组件名 {plugin['name']} 已经被子插件 {other['id']} 用了")
                shared = set(other["hosts"]) & set(plugin["hosts"])
                if shared:
                    raise PluginError(f"host {', '.join(sorted(shared))} 已经属于子插件 {other['id']}")
        except PluginError as e:
            errors[plugin_id] = str(e)
            print(f"[webview] 子插件 {plugin_id} 没有加载：{e}")
            continue
        plugins[plugin_id] = plugin
    return plugins, errors


def plugin_for_url(url, plugins=None):
    host = url_host(url)
    if not host:
        return None
    return next((p for p in (plugins if plugins is not None else PLUGINS).values() if host in p["hosts"]), None)


def webview_adapters():
    """给前端：已加载的子插件适配器（前端登记给壳、按 id 挂呈现组件），和没加载的原因。"""
    return {
        "version": WEBVIEW_VERSION,
        "adapters": [
            {"id": p["id"], "name": p["name"], "label": p["label"], "hosts": list(p["hosts"]), "script": p["script"],
             "fields": p["fields"], "limit": p["limit"],
             "presenter": f"plugins/{p['id']}/{p['presenter']}" if p["presenter"] else "",
             "style": f"plugins/{p['id']}/{p['style']}" if p["style"] else ""}
            for p in PLUGINS.values()
        ],
        "errors": dict(PLUGIN_ERRORS),
    }


# ---------------------------------------------------------------- 组件状态：适配器上报 + 网页声音

_adapter_states: dict[str, dict] = {}   # 分页 id → {"adapter": 子插件 id, "state": 完整状态}
_audio_states: dict[str, str] = {}      # 分页 id → playing / muted / silent
_state_lock = threading.Lock()


def _state_changed(component, page_id, summary):
    try:
        mcp = extensions.module("mcp")
    except UserError:
        return
    try:
        mcp.state_changed(component, page_id, summary)
    except UserError as e:
        print(f"[webview] 组件状态没有更新：{e}")


def _clean_state(plugin, state):
    """按子插件的字段白名单再清洗一遍（壳已经校验过，这里防前端传错）。"""
    if not isinstance(state, dict):
        raise UserError("适配器状态必须是对象")
    unknown = [key for key in state if key not in plugin["fields"]]
    if unknown:
        raise UserError(f"适配器 {plugin['id']} 没有声明字段：{', '.join(unknown)}")
    clean = {}
    for name, spec in plugin["fields"].items():
        value = state.get(name)
        if value is None:
            clean[name] = None
        elif spec["type"] == "text" and isinstance(value, str):
            clean[name] = value[:spec["max"]]
        elif spec["type"] == "bool" and isinstance(value, bool):
            clean[name] = value
        elif spec["type"] == "number" and isinstance(value, (int, float)) and not isinstance(value, bool):
            clean[name] = min(max(float(value), spec.get("min", float("-inf"))), spec.get("max", float("inf")))
        else:
            raise UserError(f"字段 {name} 的类型不对")
    if len(json.dumps(clean, ensure_ascii=False).encode("utf-8")) > plugin["limit"]:
        raise UserError(f"适配器上报超过 {plugin['limit']} 字节")
    return clean


def _known_page(page_id):
    page_id = str(page_id or "").strip()
    if not any(page["id"] == page_id for page in _load()):
        raise UserError(f"没有这个 WebView 分页：{page_id}")
    return page_id


def webview_adapter_state(page_id="", adapter="", state=None):
    """前端转来壳的 webview-adapter-state：保存最新状态，更新组件状态摘要。adapter 为空或 state=None 表示清空这一页。"""
    page_id = _known_page(page_id)
    adapter = str(adapter or "")
    if not adapter or state is None:
        with _state_lock:
            previous = _adapter_states.pop(page_id, None)
        if previous and previous["adapter"] in PLUGINS:
            _state_changed(PLUGINS[previous["adapter"]]["name"], page_id, None)
        return {"pageId": page_id, "active": False}
    plugin = PLUGINS.get(adapter)
    if plugin is None:
        raise UserError(f"没有这个网页适配器：{adapter}")
    clean = _clean_state(plugin, state)
    with _state_lock:
        previous = _adapter_states.get(page_id)
        _adapter_states[page_id] = {"adapter": adapter, "state": clean}
    if previous and previous["adapter"] != adapter and previous["adapter"] in PLUGINS:
        _state_changed(PLUGINS[previous["adapter"]]["name"], page_id, None)
    summary = {"adapter": plugin["name"], **{key: clean[key] for key in plugin["summary"]}}
    _state_changed(plugin["name"], page_id, summary)
    return {"pageId": page_id, "active": True}


def webview_audio_state(page_id="", playing=False, muted=False):
    """前端转来壳按网页报的声音（WebView2 IsDocumentPlayingAudio / IsMuted），并进分页状态摘要的 audio。"""
    page_id = _known_page(page_id)
    audio = "muted" if playing and muted else "playing" if playing else "silent"
    with _state_lock:
        changed = _audio_states.get(page_id) != audio
        _audio_states[page_id] = audio
    if changed:
        _state_changed(AUDIO_COMPONENT, page_id, {"audio": audio})
    return {"pageId": page_id, "audio": audio}


def _clear_page_state(page_id):
    with _state_lock:
        previous = _adapter_states.pop(page_id, None)
        audio = _audio_states.pop(page_id, None)
    if previous and previous["adapter"] in PLUGINS:
        _state_changed(PLUGINS[previous["adapter"]]["name"], page_id, None)
    if audio is not None:
        _state_changed(AUDIO_COMPONENT, page_id, None)


def page_state(page_id):
    """这一页的状态摘要：声音 + 适配器（若有）。webview_read 和 be_read 用它，不再看前端 DOM。"""
    with _state_lock:
        adapter = _adapter_states.get(page_id)
        audio = _audio_states.get(page_id)
    out = {}
    if audio:
        out["audio"] = audio
    if adapter and adapter["adapter"] in PLUGINS:
        plugin = PLUGINS[adapter["adapter"]]
        out["adapter"] = plugin["name"]
        out.update({key: adapter["state"].get(key) for key in plugin["summary"]})
    return out


# ---------------------------------------------------------------- 问前端（原生网页只活在前端的子 WebView 里）

READ_TIMEOUT = 6            # 秒；前端要让壳在子网页里跑一次快照脚本
ACTION_TIMEOUT = 8          # 秒；壳在网页里执行适配器动作最多等 5 秒
READ_RESULT_LIMIT = 200_000  # 回传结果的 JSON 字节上限
_reads: dict[str, dict] = {}
_reads_lock = threading.Lock()


def _ask_front(event, payload, timeout):
    request_id = uuid.uuid4().hex
    waiter = {"done": threading.Event(), "result": None, "error": ""}
    with _reads_lock:
        _reads[request_id] = waiter
    try:
        events.emit(event, {"requestId": request_id, **payload})
        if not waiter["done"].wait(timeout):
            raise UserError(f"网页没有在 {timeout} 秒内回应：主界面可能没开着，或这个分页还没加载出来")
    finally:
        with _reads_lock:
            _reads.pop(request_id, None)
    return waiter


def _answer(request_id, result, error):
    """同一个请求只认第一份回答；超时后迟到的丢弃。"""
    with _reads_lock:
        waiter = _reads.get(str(request_id or ""))
    if waiter is None or waiter["done"].is_set():
        return False
    if error or not isinstance(result, dict):
        waiter["error"] = str(error or "前端没有给出网页内容")[:500]
    elif len(json.dumps(result, ensure_ascii=False).encode("utf-8")) > READ_RESULT_LIMIT:
        waiter["error"] = "网页内容超过 200KB"
    else:
        waiter["result"] = result
    waiter["done"].set()
    return True


def webview_read(page_id=""):
    """读 WebView 分页里网页此刻的样子：实际网址、标题、可见文字、主要控件，以及声音和网页适配器上报的状态。

    网页只活在前端的原生子 WebView 里，后台拿不到：发 webview_read_request 给前端，
    前端让壳跑一次限额快照，再用 webview_read_result 回传；等不到就明确报错，不拿保存的网址冒充。"""
    page_id = str(page_id or "").strip()
    if not any(page["id"] == page_id for page in _load()):
        raise UserError(f"没有这个 WebView 分页：{page_id}（先用 webview_pages 查看有哪些）")
    waiter = _ask_front("webview_read_request", {"pageId": page_id}, READ_TIMEOUT)
    if waiter["error"]:
        raise UserError(f"读取网页失败：{waiter['error']}")
    result = dict(waiter["result"])
    state = page_state(page_id)
    if state:
        result["state"] = state
    # 网页快照拿不到时，适配器状态照样有用；两样都没有才算失败
    if result.get("snapshotError") and "adapter" not in state:
        raise UserError(f"读取网页失败：{result['snapshotError']}")
    return result


def webview_read_result(request_id="", result=None, error=""):
    """前端回传 webview_read 的结果。"""
    return _answer(request_id, result, error)


def webview_adapter_result(request_id="", result=None, error=""):
    """前端回传适配器动作（webview_adapter_request）的结果。"""
    return _answer(request_id, result, error)


def adapter_action(plugin_id, page_id, action, args=None):
    """在分页里执行子插件的动作：先确认这一页当前属于这个适配器，再请前端让壳执行并等结果。"""
    plugin = PLUGINS.get(plugin_id)
    if plugin is None:
        raise UserError(f"没有这个网页适配器：{plugin_id}")
    page = next((page for page in _load() if page["id"] == str(page_id or "")), None)
    if page is None:
        raise UserError(f"没有这个 WebView 分页：{page_id}")
    if plugin_for_url(page["url"]) is not plugin:
        raise UserError(f"分页「{page['title']}」现在不是 {plugin['label']}")
    waiter = _ask_front("webview_adapter_request",
                        {"pageId": page["id"], "adapter": plugin_id, "action": action, "args": dict(args or {})},
                        ACTION_TIMEOUT)
    if waiter["error"]:
        raise UserError(f"{plugin['label']}：{waiter['error']}")
    return waiter["result"]


def _instances(plugin):
    return [{"id": page["id"], "label": page["title"]} for page in _load() if plugin_for_url(page["url"]) is plugin]


def _be_read(plugin, page_id):
    page = next((page for page in _load() if page["id"] == page_id), None)
    if page is None:
        raise UserError(f"没有这个 WebView 分页：{page_id}")
    with _state_lock:
        adapter = _adapter_states.get(page_id)
        audio = _audio_states.get(page_id)
    active = bool(adapter) and adapter["adapter"] == plugin["id"]
    return {"pageId": page_id, "title": page["title"], "url": page["url"], "component": plugin["name"],
            "active": active, "state": dict(adapter["state"]) if active else None, "audio": audio or "unknown"}


def _register_plugin(mcp, plugin):
    """子插件 → 组件：实例是网址属于该适配器的分页，方法按清单映射成 MCP 工具（工具名 = 子插件id_方法名）。"""
    mcp.component(plugin["name"], plugin["label"], instances=lambda: _instances(plugin), instance_arg="page_id")
    for method in plugin["methods"].values():
        params = {"page_id": {"type": "string", "description": "WebView 分页 id（webview_pages 里的 id）"}, **method["params"]}
        required = ["page_id", *method["params"]]
        description = method["description"] or f"{plugin['label']}：{method['method']}"

        if method["method"] == "be_read":
            def fn(page_id, _plugin=plugin):
                return _be_read(_plugin, page_id)
        else:
            def fn(page_id, _plugin=plugin, _action=method["action"], **args):
                return adapter_action(_plugin["id"], page_id, _action, args)

        mcp.tool(f"{plugin['id']}_{method['method']}", description, params, required, access=method["access"],
                 target_arg="page_id", component=plugin["name"], method=method["method"],
                 describe=method["describe"] or None)(fn)


def load_plugins(directory=None):
    """扫描子插件并登记组件；重复调用会用新的扫描结果替换。"""
    plugins, errors = scan_plugins(directory)
    PLUGINS.clear()
    PLUGINS.update(plugins)
    PLUGIN_ERRORS.clear()
    PLUGIN_ERRORS.update(errors)
    try:
        mcp = extensions.module("mcp")
    except UserError:
        return plugins
    for plugin in plugins.values():
        _register_plugin(mcp, plugin)
    return plugins


def _register_tools():
    try:
        mcp = extensions.module("mcp")
    except UserError:
        return

    @mcp.tool("webview_pages", "列出 WebView 子分页和保存的网址（url 是上次整页加载时的网址，单页应用里切换内容后不会变；"
              "要看网页现在显示什么、在放什么，用 webview_read）", access="read",
              component="WebBrowser", method="be_read")
    def list_pages():
        return webview_list()

    @mcp.tool(
        "webview_read",
        "读取 WebView 分页里网页此刻的内容：实际网址、标题、可见文字、主要控件；state 里有网页是否在出声（audio），"
        "有网页适配器的网站（components_list 里列出的 WebView 子插件组件）还带适配器上报的状态，如正在播放的歌曲、歌手和是否在放。"
        "网页用的是用户自己的登录状态，不要用自带的网页抓取工具重新打开网址，那样看不到用户这里的页面。",
        {"page_id": {"type": "string", "description": "webview_pages 里的 id，如 webview:xxxx"}}, ["page_id"],
        access="read", target_arg="page_id",
        component="WebBrowser", method="read", describe="读取网页分页 {page_id}",
    )
    def read_page(page_id):
        return webview_read(page_id)

    @mcp.tool(
        "webview_open_url", "让已有 WebView 分页导航到 HTTP(S) 网址；目标分页必须有 Use 权限",
        {"page_id": {"type": "string"}, "url": {"type": "string"}}, ["page_id", "url"],
        access="use", target_arg="page_id",
        component="WebBrowser", method="open_url", describe="让网页分页 {page_id} 打开 {url}",
    )
    def open_url(page_id, url):
        return webview_request_navigate(page_id, url)


_register_tools()
load_plugins()
