"""命令注册、界面状态、消息弹窗和启动/退出钩子。extension/ 下的扩展和 core.py 都经由这里接入后台。"""
from __future__ import annotations

import threading
import traceback

import events

COMMANDS: dict = {}
# 扩展注册的 POST 地址 → handler(headers, body) -> (状态码, 内容, Content-Type)。不走页面的 Cookie 鉴权，handler 自己鉴权
ROUTES: dict = {}
_route_owners: dict = {}   # 地址 → 注册它的扩展 id（运行中更新卸下扩展时一起撤掉）
# 后台 HTTP 服务的端口，启动钩子执行前由 server.py 设好
server_port: int = 0
_state: dict = {}
_state_lock = threading.Lock()
# (所属扩展 id, 函数)；core.py 注册的钩子扩展 id 为 None
_startup_hooks: list = []
_shutdown_hooks: list = []
_shutdown_lock = threading.Lock()
# 组件的可读状态摘要：(组件名, 实例 id) → dict。扩展状态变了就更新，宿主快照按分页 id 并进 pages[].state
_component_states: dict = {}
_component_lock = threading.Lock()
COMPONENT_STATE_LIMIT = 4096
# (所属扩展 id, 函数)：发送到 Hub / 拉回时要知道的扩展（如 AI 对话把窗口场景注入当前对话）
_hub_scene_handlers: list = []
# (所属扩展 id, 函数 fn(ext_id))：某个扩展被卸下（运行中更新、扩展被删）时调用，让共享表（如 MCP 工具表）撤掉它登记的东西
_unload_listeners: list = []
# 组件方法表达式引擎：管组件的扩展登记一个，托盘快捷启动的「调用组件方法」步骤靠它执行；没有就是 None
_expression_engine = None
_expression_engine_owner: str | None = None
_shutdown_done = False
# extensions.py 执行某个扩展的 python 模块期间，钩子记到这个扩展名下
mounting: str | None = None
# 运行中更新正在卸下的扩展 id：它的退出钩子执行期间不是 None（见 unloading()）
_unloading: str | None = None
# 跨运行中更新保留的进程级对象（见 process_state）
_process_state: dict = {}
_process_state_lock = threading.Lock()


def unloading() -> str | None:
    """退出钩子里用：现在是运行中更新只卸下这个扩展（返回它的 id，之后会马上重新挂载），还是整个程序退出（None）。
    重新挂载后还要接着用的东西（正在开着的模式、改过的系统设置）在卸下时可以不还原，交给新模块接手。"""
    return _unloading


def process_state(key: str, factory=dict):
    """这个后台进程里一直是同一个对象，运行中更新重新 import 扩展也不变（模块级变量会被清零）。
    key 要带上扩展 id 免得撞名，比如 "mcp.token"。第一次取时用 factory() 建。程序重启后从头来。"""
    with _process_state_lock:
        if key not in _process_state:
            _process_state[key] = factory()
        return _process_state[key]


class UserError(Exception):
    """可预期的错误（输入不合法、前置条件不满足）：界面只显示消息，不打印堆栈。"""


def command(fn):
    """注册为界面可调用的命令，函数名即命令名。扩展不用它，扩展的命令在 extension.ini 的 [functions] 里声明。"""
    COMMANDS[fn.__name__] = fn
    return fn


def route(path):
    """注册一个 POST 地址（如 MCP 的 /mcp）。Host 由 server.py 校验，身份由 handler 自己校验。"""
    def register(fn):
        ROUTES[path] = fn
        _route_owners[path] = mounting
        return fn
    return register


def on_startup(fn):
    """后台启动后，在一个后台线程里按注册顺序依次执行。导入插件后新挂载的扩展会立即执行自己的钩子。"""
    _startup_hooks.append((mounting, fn))
    return fn


def on_shutdown(fn):
    """退出时按注册顺序依次执行。壳关闭、壳进程消失、Ctrl+C 都会触发，只执行一次。"""
    _shutdown_hooks.append((mounting, fn))
    return fn


def on_extension_unload(fn):
    """别的扩展被卸下（运行中更新、扩展被删）时调用 fn(ext_id)。
    给收别的扩展登记项的共享模块用（如 MCP 撤掉那个扩展注册的工具）；登记者自己被卸下时，它的监听也一起撤掉。"""
    _unload_listeners.append((mounting, fn))
    return fn


def on_hub_scene(fn):
    """订阅 Hub 场景：窗口发送到 Hub（type=open）或拉回（type=return）时调用 fn(event)。
    event 含 type、transferId，open 时还有 label、semantic、screenshot、access。
    open 时 fn 可返回一个 dict，作为这次传送的 chatContext 记下（第一个非空返回值生效）。
    宿主不认具体扩展：谁订阅谁处理，没有订阅者时传送照常进行。同一扩展重复挂载时替换旧的同名处理函数。"""
    _hub_scene_handlers[:] = [(owner, old) for owner, old in _hub_scene_handlers
                              if not (owner == mounting and old.__name__ == fn.__name__)]
    _hub_scene_handlers.append((mounting, fn))
    return fn


def emit_hub_scene(event: dict):
    """通知所有 Hub 场景订阅者，返回第一个非空的 dict 返回值（没有就是 None）。单个订阅者出错不影响别的。"""
    result = None
    for _, fn in list(_hub_scene_handlers):
        try:
            value = fn(dict(event))
        except Exception:
            traceback.print_exc()
            continue
        if result is None and isinstance(value, dict):
            result = value
    return result


def provide_expression_engine(engine):
    """管组件的扩展登记表达式引擎（宿主不认具体扩展，谁提供谁负责）。engine 要有：
      check(text) -> {"description", "warnings"}   只查语法；语法错抛 UserError，方法暂时不存在只给提示
      run(text, context) -> {"ok", "error", "steps", ...}   逐句执行，经 MCP 的 Tag 门阀
      catalog() -> [{"component", "label", "methods": [...]}]   编排器选方法用
    后登记的替换先登记的。"""
    global _expression_engine, _expression_engine_owner
    _expression_engine = engine
    _expression_engine_owner = mounting
    return engine


def expression_engine():
    """当前的表达式引擎；没有提供者时抛 UserError。"""
    if _expression_engine is None:
        raise UserError("没有可用的组件方法：MCP 扩展没加载")
    return _expression_engine


def set_component_state(component, instance=None, state=None):
    """组件的可读状态变了：登记新的摘要（state=None 表示清掉），并推给所有页面（SSE component_state）。
    instance 是实例 id（如分页 id）；这个 id 和某个分页的 id 相同时，宿主快照把 state 并进那个分页。
    这里只放小摘要（如 {"audio": "playing"}），完整内容由组件的 be_read() 提供。"""
    import json
    component = str(component or "").strip()
    if not component:
        raise UserError("组件名不能为空")
    instance = str(instance or "")
    if state is not None:
        if not isinstance(state, dict):
            raise UserError("组件状态必须是对象")
        if len(json.dumps(state, ensure_ascii=False).encode("utf-8")) > COMPONENT_STATE_LIMIT:
            raise UserError(f"组件状态摘要超过 {COMPONENT_STATE_LIMIT} 字节")
    with _component_lock:
        if state is None:
            _component_states.pop((component, instance), None)
        else:
            _component_states[(component, instance)] = dict(state)
    events.emit("component_state", {"component": component, "instance": instance, "state": state})


def component_states() -> list:
    with _component_lock:
        return [{"component": c, "instance": i, "state": dict(s)} for (c, i), s in _component_states.items()]


def page_states() -> dict:
    """分页 id → 并好的状态摘要（同一分页上多个组件的摘要合在一起）。"""
    merged: dict = {}
    for item in component_states():
        if item["instance"]:
            merged.setdefault(item["instance"], {}).update(item["state"])
    return merged


def set_state(**changes):
    """更新界面状态并推送给所有页面；按钮文字、开关、忙碌状态都由它驱动。"""
    with _state_lock:
        _state.update(changes)
    events.emit("state", changes)


def get_state() -> dict:
    with _state_lock:
        return dict(_state)


def notify(text, title="提示", level="info", details=None):
    """在界面弹出消息框（取代原来的 QMessageBox）。level: info / warning / error"""
    events.emit("notify", {"title": title, "text": text, "level": level, "details": details})


def run_startup(ext_ids=None):
    """ext_ids 为 None 时执行全部钩子，否则只执行这些扩展的。
    执行到某个钩子时它已经不在表里（运行中更新在这期间卸下了那个扩展），就跳过：旧模块的钩子不能在卸下后再起东西。"""
    for owner, fn in list(_startup_hooks):
        if (ext_ids is None or owner in ext_ids) and (owner, fn) in _startup_hooks:
            _call_safely(fn)


def run_extension_shutdown(ext_id, reloading=True) -> list:
    """卸下扩展前：只执行这个扩展的退出钩子（停线程、计时器）。reloading=True（运行中更新，马上重新挂载）时
    钩子里 unloading() 返回 ext_id；扩展被删了这类不再挂回来的，按程序退出执行（unloading() 是 None）。
    返回执行过的钩子：重新挂载失败时交给 finish_abandoned_reload 按退出再跑一遍。"""
    global _unloading
    hooks = [fn for owner, fn in list(_shutdown_hooks) if owner == ext_id]
    _unloading = ext_id if reloading else None
    try:
        for fn in hooks:
            _call_safely(fn)
    finally:
        _unloading = None
    return hooks


def finish_abandoned_reload(ext_id, hooks):
    """运行中更新卸下了扩展、新版本却没挂上（import 出错、依赖不可用）：没有新模块来接手了，
    把旧模块的退出钩子按程序退出再跑一遍（还原为了交接而没还原的东西，比如输入法），并清掉它留在 process_state 里的交接状态。"""
    for fn in hooks:
        _call_safely(fn)
    with _process_state_lock:
        for key in [k for k in _process_state if k.startswith(f"{ext_id}.")]:
            del _process_state[key]


def forget_extension(ext_id):
    """撤掉一个扩展登记在宿主里的东西：钩子、Hub 订阅、POST 地址，并通知共享表撤掉它的登记。
    命令由 extensions.py 按扩展记下的命令名撤（core.py 的命令不归扩展）。"""
    global _expression_engine, _expression_engine_owner
    for owner, fn in list(_unload_listeners):
        if owner != ext_id:
            _call_safely(lambda fn=fn: fn(ext_id))
    _startup_hooks[:] = [(owner, fn) for owner, fn in _startup_hooks if owner != ext_id]
    _shutdown_hooks[:] = [(owner, fn) for owner, fn in _shutdown_hooks if owner != ext_id]
    _hub_scene_handlers[:] = [(owner, fn) for owner, fn in _hub_scene_handlers if owner != ext_id]
    _unload_listeners[:] = [(owner, fn) for owner, fn in _unload_listeners if owner != ext_id]
    if _expression_engine_owner == ext_id:   # 提供表达式引擎的扩展（MCP）卸下：重挂时会再登记
        _expression_engine = _expression_engine_owner = None
    for path in [path for path, owner in _route_owners.items() if owner == ext_id]:
        ROUTES.pop(path, None)
        _route_owners.pop(path, None)


def run_shutdown():
    global _shutdown_done
    with _shutdown_lock:
        if _shutdown_done:
            return
        _shutdown_done = True
        for _, fn in list(_shutdown_hooks):
            _call_safely(fn)


def _call_safely(fn):
    try:
        fn()
    except Exception:
        traceback.print_exc()
