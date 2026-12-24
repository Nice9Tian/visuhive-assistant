"""Agent 的计划任务：按时间或系统事件把所属对话叫醒。

任务存在用户数据目录的 schedules.json：
  {"id", "trigger": time/presence_away/presence_return/startup/process_start/process_stop,
   "at": "YYYY-MM-DD HH:MM", "process": "notepad.exe", "repeat", "message",
   "chat": 对话 id, "created", "status": pending/done/cancelled, "runs", "last_run",
   "expression": 计划任务表达式（可空）, "wake_on_failure": 表达式出错时是否叫醒 Agent, "last_result": 上次执行表达式的结果}

时间任务由调度线程每 15 秒检查；在席任务订阅 presence Extension，进程任务订阅 process_monitor Extension 的边沿。
触发时：
  - 只有 message：向所属对话发一条系统消息（agent.wake），Agent 按消息里的要求去做（提醒就用 speak 念出来）；
  - 只有 expression：以「计划任务」身份逐句执行组件方法（MCP 扩展的组件方法表达式 mcp.expression，经 MCP 的 Tag 门阀），不经过模型；
    没包 try 的一句出错就停止、记录、弹提示，wake_on_failure 时再叫醒 Agent 并附上错误；
  - 两者都有：先执行表达式，再把执行结果随 message 一起交给 Agent。
执行结果、错误、耗时写进 last_result。重复任务触发后算下一次时间。
程序关着的时候错过的任务，下次启动会立刻补触发一次（消息里注明原定时间）。

界面（AI 记事本侧边栏「Agent 的计划」）新建、编辑、取消、删除、立即执行：ai_schedule_* 命令，变化推 ai_schedule 事件。
列表里每条带 description（表达式的文字描述，由后台按各方法的 describe 模板生成，界面不自己拼）。
MCP 工具：schedule_create / schedule_list / schedule_update / schedule_cancel，对话 Agent 和外部 MCP 客户端都能用。
"""
from __future__ import annotations

import json
import re
import threading
import uuid
from datetime import datetime, timedelta

import events
import extensions
import registry
from paths import user_file
from registry import UserError, notify

REPEATS = ("once", "daily", "weekly", "every")
EVENT_REPEATS = ("once", "event")
REPEAT_NAMES = {"once": "一次", "daily": "每天", "weekly": "每周", "every": "每隔", "event": "每次事件"}
TRIGGERS = ("time", "presence_away", "presence_return", "startup", "process_start", "process_stop")
TRIGGER_NAMES = {"time": "到点", "presence_away": "用户离席", "presence_return": "用户回归", "startup": "程序启动",
                 "process_start": "进程启动", "process_stop": "进程停止"}
TICK = 15
FMT = "%Y-%m-%d %H:%M"

_lock = threading.RLock()
_tasks: list[dict] = []
_defaults: dict = {}
_loaded = False
_stop = threading.Event()
_thread = None
_presence_unsubscribe = None
# 「程序启动」任务每个后台进程只触发一次：记在 registry.process_state 里，运行中更新重新 import 本模块不清零
# （ai_voice 依赖的 mcp、table、presence 等更新时它也会跟着重挂，不能每次都当成程序启动）
_PROCESS_STATE = "ai_voice.scheduler"


def _process_name(value):
    name = str(value or "").strip().strip('"').lower()
    if not name or len(name) > 260 or "/" in name or "\\" in name or name in (".", ".."):
        raise UserError("进程任务必须填写可执行文件名，例如 notepad.exe，不能填写路径")
    return name if name.endswith(".exe") else name + ".exe"


def _sync_process_watch():
    """Keep the monitor limited to process names used by pending schedules."""
    with _lock:
        names = {task.get("process") for task in _tasks
                 if task.get("status") == "pending" and task.get("trigger") in ("process_start", "process_stop")
                 and task.get("process")}
    try:
        monitor = extensions.module("process_monitor")
        monitor.set_watch("ai_schedule", names, _on_process)
    except Exception:
        # Extension discovery/startup and small unit-test hosts may not have the
        # optional process service ready yet. start() retries after dependencies
        # have loaded, while time/presence schedules remain fully usable.
        return


def _file():
    return user_file("schedules.json")


def _load():
    global _tasks, _defaults, _loaded
    if _loaded:
        return
    try:
        data = json.loads(_file().read_text(encoding="utf-8"))
        _tasks = [_normalize(t) for t in data.get("tasks", []) if isinstance(t, dict) and t.get("id")]
        _defaults = dict(data.get("defaults") or {})
    except (OSError, ValueError, AttributeError):
        _tasks, _defaults = [], {}
    seeded = False
    # 一次性迁移默认计划；用户删除后 defaults 标记仍在，不会反复长回来。
    if not _defaults.get("startupPlan"):
        if not any(task.get("trigger") == "startup" for task in _tasks):
            now = datetime.now().strftime(FMT)
            _tasks.append(_normalize({"id": uuid.uuid4().hex[:8], "trigger": "startup", "at": "", "repeat": "event",
                           "every_minutes": 0,
                           "message": "读取 Agent 记忆《开机启动任务》的完整正文，并按其中要求执行。",
                           "chat": str(_agent().current_chat() or ""), "created": now, "status": "pending",
                           "runs": 0, "last_run": "", "builtin": "startup"}))
        _defaults["startupPlan"] = 1
        seeded = True
    _loaded = True
    if seeded:
        _write()


def _normalize(task):
    """旧 schedules.json 没有 trigger；读取时无损迁移成 time。"""
    task = dict(task)
    trigger = str(task.get("trigger") or "time")
    task["trigger"] = trigger if trigger in TRIGGERS else "time"
    task.setdefault("at", "")
    task.setdefault("repeat", "once")
    task.setdefault("every_minutes", 0)
    task.setdefault("process", "")
    task.setdefault("message", "")
    task.setdefault("chat", "")
    task.setdefault("created", "")
    task.setdefault("status", "pending")
    task.setdefault("runs", 0)
    task.setdefault("last_run", "")
    task.setdefault("builtin", "")
    # 旧计划没有表达式：照旧只叫醒 Agent
    task["expression"] = str(task.get("expression") or "")
    task["wake_on_failure"] = bool(task.get("wake_on_failure"))
    task.setdefault("last_result", None)
    return task


def _write():
    tmp = _file().with_suffix(".json.tmp")
    tmp.write_text(json.dumps({"version": 3, "defaults": _defaults, "tasks": _tasks}, ensure_ascii=False, indent=2), encoding="utf-8")
    tmp.replace(_file())


def _save():
    with _lock:
        _write()
    events.emit("ai_schedule", {"tasks": list_tasks()})
    _sync_process_watch()


def _agent():
    import agent
    return agent


def _mcp():
    """MCP 扩展（组件方法注册表）；没装或还没挂载时返回 None，表达式里的方法都算「尚未提供」。"""
    try:
        return extensions.module("mcp")
    except Exception:
        return None


def _expression():
    """组件方法表达式（解析、描述、执行）由 MCP 扩展提供，和托盘快捷启动同一套。"""
    return extensions.module("mcp").expression


def _statements(expression):
    """解析表达式；语法不对抛 UserError（保存时用）。"""
    engine = _expression()
    try:
        return engine.parse(expression)
    except engine.ExpressionError as error:
        raise UserError(str(error)) from None


def describe(expression) -> str:
    """表达式的文字描述（界面「执行」列、schedule_* 工具用）。存下来的表达式都校验过，万一坏了就原样显示。"""
    engine = _expression()
    try:
        return engine.describe(engine.parse(expression), _mcp())
    except engine.ExpressionError as error:
        return f"{expression}（表达式有误：{error}）"


def _public(task):
    out = {k: task.get(k) for k in ("id", "trigger", "at", "process", "repeat", "every_minutes", "message", "chat",
                                     "created", "status", "runs", "last_run", "builtin", "expression",
                                     "wake_on_failure", "last_result")}
    out["chat_title"] = _agent().chat_title(task.get("chat", "")) if task.get("chat") else ""
    out["description"] = describe(task["expression"]) if task.get("expression") else ""
    return out


def list_tasks():
    """所有任务（按时间排，等待中的在前）。"""
    with _lock:
        _load()
        pending = sorted((t for t in _tasks if t["status"] == "pending"),
                         key=lambda t: (t.get("trigger") != "time", t.get("at") or t.get("created") or ""))
        others = sorted((t for t in _tasks if t["status"] != "pending"),
                        key=lambda t: t.get("last_run") or t.get("at") or t.get("created") or "", reverse=True)
        return [_public(t) for t in pending + others]


def _find(tid):
    for t in _tasks:
        if t["id"] == str(tid):
            return t
    raise UserError(f"没有这个计划任务：{tid}")


# ---------------------------------------------------------------- 时间

def parse_at(text, now=None) -> datetime:
    """接受：2026-09-18 08:00、2026-09-18T08:00、08:00（今天，过了就明天）、+20m / +2h / +30分钟 / +1小时。"""
    now = now or datetime.now()
    s = str(text or "").strip().replace("/", "-")
    if not s:
        raise UserError("要给一个时间，比如 2026-09-18 08:00、08:00 或 +20m")
    m = re.fullmatch(r"\+\s*(\d+)\s*(m|min|分钟|分|h|小时|时)", s)
    if m:
        n = int(m.group(1))
        return (now + (timedelta(hours=n) if m.group(2) in ("h", "小时", "时") else timedelta(minutes=n))).replace(second=0, microsecond=0)
    m = re.fullmatch(r"(\d{1,2}):(\d{2})", s)
    if m:
        dt = now.replace(hour=int(m.group(1)), minute=int(m.group(2)), second=0, microsecond=0)
        if dt <= now:
            dt += timedelta(days=1)
        return dt
    for fmt in (FMT, "%Y-%m-%dT%H:%M", "%Y-%m-%d %H:%M:%S", "%Y-%m-%dT%H:%M:%S", "%Y-%m-%d"):
        try:
            return datetime.strptime(s, fmt).replace(second=0, microsecond=0)
        except ValueError:
            continue
    try:
        return datetime.fromisoformat(s).replace(second=0, microsecond=0, tzinfo=None)
    except ValueError:
        raise UserError(f"看不懂这个时间：{text}。用 2026-09-18 08:00、08:00 或 +20m 这样的写法")


def _next(task, after: datetime):
    """重复任务的下一次时间（严格晚于 after）。一次性任务返回 None。"""
    at = datetime.strptime(task["at"], FMT)
    if task["repeat"] == "daily":
        step = timedelta(days=1)
    elif task["repeat"] == "weekly":
        step = timedelta(days=7)
    elif task["repeat"] == "every":
        step = timedelta(minutes=max(1, int(task.get("every_minutes") or 1)))
    else:
        return None
    while at <= after:
        at += step
    return at


# ---------------------------------------------------------------- 增删改

def _expression_fields(expression, message):
    """校验表达式语法（晚绑定：组件 / 方法现在不存在只给提示，不拒绝）。返回 (表达式, 提示列表)。"""
    expression = str(expression or "").strip()
    if not expression and not message:
        raise UserError("要写清楚到点要做什么：填 message（叫醒 Agent 去做），或 expression（直接执行组件方法），或两者都填")
    if not expression:   # 只叫醒 Agent 的计划用不着表达式引擎
        return "", []
    statements = _statements(expression)
    return expression, _expression().warnings(statements, _mcp())


def create(at="", message="", repeat="once", every_minutes=0, chat=None, trigger="time", process="",
           expression="", wake_on_failure=False):
    """新建计划。返回的字典里 warnings 是表达式里当前还没提供的方法（已保存，提供后就能执行）。"""
    message = str(message or "").strip()
    expression, warnings = _expression_fields(expression, message)
    trigger = str(trigger or "time")
    if trigger not in TRIGGERS:
        raise UserError("trigger 只能是 time、presence_away、presence_return、startup、process_start 或 process_stop")
    repeat = str(repeat or "once")
    allowed_repeats = REPEATS if trigger == "time" else EVENT_REPEATS
    if repeat not in allowed_repeats:
        choices = "、".join(allowed_repeats)
        raise UserError(f"trigger={trigger} 时 repeat 只能是 {choices}")
    try:
        every_minutes = int(every_minutes or 0)
    except (TypeError, ValueError):
        raise UserError("every_minutes 要填数字")
    if trigger == "time" and repeat == "every" and every_minutes < 1:
        raise UserError("repeat=every 时 every_minutes 至少是 1")
    process = _process_name(process) if trigger in ("process_start", "process_stop") else ""
    when = parse_at(at) if trigger == "time" else None
    chat = str(chat or _agent().current_chat() or "")
    task = {"id": uuid.uuid4().hex[:8], "trigger": trigger, "at": when.strftime(FMT) if when else "", "process": process,
            "repeat": repeat, "every_minutes": every_minutes,
            "message": message, "chat": chat, "created": datetime.now().strftime(FMT), "status": "pending",
            "runs": 0, "last_run": "", "builtin": "", "expression": expression,
            "wake_on_failure": bool(wake_on_failure), "last_result": None}
    with _lock:
        _load()
        _tasks.append(task)
    _save()
    return {**_public(task), "warnings": warnings}


def cancel(tid):
    with _lock:
        _load()
        task = _find(tid)
        if task["status"] != "pending":
            raise UserError("这个任务已经结束了")
        task["status"] = "cancelled"
    _save()
    return _public(task)


def delete(tid):
    with _lock:
        _load()
        task = _find(tid)
        _tasks.remove(task)
    _save()
    return _public(task)


def update(tid, message=None, at=None, repeat=None, every_minutes=None, trigger=None, process=None,
           expression=None, wake_on_failure=None):
    """修改已有计划；UI 可编辑默认启动计划，MCP 也可完整调整普通计划。未提供（None）的字段保持不变，
    expression 传空字符串表示去掉表达式。返回的字典带 warnings（同 create）。"""
    with _lock:
        _load()
        task = _find(tid)
        next_trigger = str(trigger if trigger is not None else task.get("trigger") or "time")
        if next_trigger not in TRIGGERS:
            raise UserError("trigger 只能是 time、presence_away、presence_return、startup、process_start 或 process_stop")
        next_repeat = str(repeat if repeat is not None else task.get("repeat") or "once")
        allowed = REPEATS if next_trigger == "time" else EVENT_REPEATS
        if next_repeat not in allowed:
            raise UserError(f"trigger={next_trigger} 时 repeat 只能是 {'、'.join(allowed)}")
        next_message = str(message if message is not None else task.get("message") or "").strip()
        next_expression, warnings = _expression_fields(
            expression if expression is not None else task.get("expression"), next_message)
        next_wake = bool(wake_on_failure if wake_on_failure is not None else task.get("wake_on_failure"))
        try:
            next_every = int(every_minutes if every_minutes is not None else task.get("every_minutes") or 0)
        except (TypeError, ValueError):
            raise UserError("every_minutes 要填数字")
        if next_trigger == "time" and next_repeat == "every" and next_every < 1:
            raise UserError("repeat=every 时 every_minutes 至少是 1")
        if next_trigger == "time":
            raw_at = at if at is not None else task.get("at")
            next_at = parse_at(raw_at).strftime(FMT)
        else:
            next_at = ""
        next_process = _process_name(process if process is not None else task.get("process")) \
            if next_trigger in ("process_start", "process_stop") else ""
        task.update(trigger=next_trigger, repeat=next_repeat, message=next_message,
                    every_minutes=next_every, at=next_at, process=next_process,
                    expression=next_expression, wake_on_failure=next_wake)
        result = {**_public(task), "warnings": warnings}
    _save()
    return result


def run_now(tid):
    with _lock:
        _load()
        task = _find(tid)
    _fire(task, manual=True)
    return _public(task)


# ---------------------------------------------------------------- 触发

def _fire(task, manual=False, overdue=False, event_snapshot=None):
    now = datetime.now()
    with _lock:
        task["runs"] = int(task.get("runs") or 0) + 1
        task["last_run"] = now.strftime(FMT)
        trigger = task.get("trigger", "time")
        nxt = None if manual or trigger != "time" else _next(task, now)
        note = "（用户点了「立即执行」）" if manual else f"（原定 {task['at']}，程序当时没开，现在补做）" if overdue else ""
        if not manual:
            if trigger != "time" and task.get("repeat") == "event":
                pass
            elif nxt:
                task["at"] = nxt.strftime(FMT)
            else:
                task["status"] = "done"
        trigger_text = TRIGGER_NAMES.get(trigger, trigger)
        observed = ""
        if event_snapshot:
            observed = f"；观测于 {event_snapshot.get('observedAt', '')}"
            if "idleSeconds" in event_snapshot:
                observed += f"，空闲 {event_snapshot.get('idleSeconds', 0)} 秒"
            if event_snapshot.get("process"):
                observed += f"，进程 {event_snapshot['process']} {'正在运行' if event_snapshot.get('running') else '已经停止'}"
        head = f"[计划任务] {trigger_text}触发{note}"
        tail = (f"（任务 {task['id']}，{REPEAT_NAMES.get(task['repeat'], task['repeat'])}"
                f"{' ' + str(task['every_minutes']) + ' 分钟' if task['repeat'] == 'every' else ''}；"
                f"{'下一次 ' + task['at'] if trigger == 'time' and task['status'] == 'pending' and not manual else '继续监听' if task['status'] == 'pending' and not manual else '这是最后一次'}"
                f"{observed}）")
        chat = task.get("chat", "")
        expression = task.get("expression") or ""
        message = task.get("message") or ""
    _save()
    print(f"[计划任务] 触发 {task['id']}：{expression or message}")
    if not expression:
        _agent().wake(chat, f"{head}：{message}\n{tail}\n请按上面的要求去做；要提醒用户就用 speak 念出来，做完简短说明。")
        return
    # 表达式可能要跑一会儿（比如先打开播放器），不占着调度线程 / 在席、进程监视的回调线程
    _spawn(lambda: _run_expression(task, head, tail, chat, expression, message))


def _spawn(fn):
    threading.Thread(target=fn, daemon=True, name="ai-schedule-run").start()


def _run_expression(task, head, tail, chat, expression, message):
    """以计划任务的身份（所属对话）逐句执行表达式，结果写进 last_result，按规则弹提示 / 叫醒 Agent。"""
    context = {"agentId": f"ai-chat:{chat}" if chat else "schedule", "conversationId": chat, "source": "schedule"}
    engine = _expression()
    try:
        outcome = engine.run(engine.parse(expression), _mcp(), context)
    except engine.ExpressionError as error:   # 存盘里的表达式被手改坏了
        outcome = {"ok": False, "error": f"表达式有误：{error}", "steps": [], "durationMs": 0,
                   "at": datetime.now().strftime("%Y-%m-%d %H:%M:%S")}
    with _lock:
        task["last_result"] = outcome
    _save()
    report = engine.report(outcome)
    print(f"[计划任务] {task['id']} 表达式{'执行完' if outcome['ok'] else '出错：' + outcome['error']}")
    if not outcome["ok"]:
        notify(f"计划任务「{(message or expression)[:30]}」执行出错：{outcome['error']}", title="计划任务", level="warning")
    body = f"表达式：{expression}\n执行结果（{outcome['durationMs']} ms）：\n{report or '（没有执行任何一句）'}"
    if message:
        # 两者都有：执行结果随消息交给 Agent（出错也照样叫醒，错误就在结果里）
        _agent().wake(chat, f"{head}：{message}\n{body}\n{tail}\n"
                            f"请按上面的要求去做；要提醒用户就用 speak 念出来，做完简短说明。")
    elif not outcome["ok"] and task.get("wake_on_failure"):
        _agent().wake(chat, f"{head}：表达式执行出错\n{body}\n错误：{outcome['error']}\n{tail}\n"
                            f"请看看出错的原因；需要的话告诉用户，或用 schedule_update 修正这条计划。")


def _on_presence(transition, snapshot):
    trigger = {"away": "presence_away", "return": "presence_return"}.get(transition)
    if not trigger:
        return
    with _lock:
        _load()
        due = [task for task in _tasks if task["status"] == "pending" and task.get("trigger") == trigger]
    for task in due:
        try:
            _fire(task, event_snapshot=snapshot)
        except Exception as error:
            print(f"[计划任务] {TRIGGER_NAMES[trigger]}触发 {task.get('id')} 失败: {error}")
            notify(f"计划任务「{task.get('message', '')[:30]}」触发失败：{error}", title="计划任务", level="warning")


def _on_process(transition, snapshot):
    trigger = {"start": "process_start", "stop": "process_stop"}.get(transition)
    process = str(snapshot.get("process") or "").lower()
    if not trigger or not process:
        return
    with _lock:
        _load()
        due = [task for task in _tasks if task["status"] == "pending" and task.get("trigger") == trigger
               and task.get("process") == process]
    for task in due:
        try:
            _fire(task, event_snapshot=snapshot)
        except Exception as error:
            print(f"[计划任务] {process} {TRIGGER_NAMES[trigger]}触发 {task.get('id')} 失败: {error}")
            notify(f"进程计划「{task.get('message', '')[:30]}」触发失败：{error}", title="计划任务", level="warning")


def _on_startup():
    """每个后台进程只调用一次；event 任务保持等待，以便下次程序启动再次执行。"""
    with _lock:
        _load()
        due = [task for task in _tasks if task["status"] == "pending" and task.get("trigger") == "startup"]
    snapshot = {"observedAt": datetime.now().isoformat(timespec="seconds")}
    for task in due:
        try:
            _fire(task, event_snapshot=snapshot)
        except Exception as error:
            print(f"[计划任务] 程序启动触发 {task.get('id')} 失败: {error}")
            notify(f"启动计划「{task.get('message', '')[:30]}」触发失败：{error}", title="计划任务", level="warning")


def _loop():
    first = True
    while not _stop.is_set():
        now = datetime.now()
        with _lock:
            _load()
            due = [t for t in _tasks if t["status"] == "pending" and t.get("trigger", "time") == "time"
                   and t.get("at") and t["at"] <= now.strftime(FMT)]
        for task in due:
            try:
                _fire(task, overdue=first and datetime.strptime(task["at"], FMT) < now - timedelta(minutes=2))
            except Exception as e:
                print(f"[计划任务] 触发 {task.get('id')} 失败: {e}")
                notify(f"计划任务「{task.get('message', '')[:30]}」触发失败：{e}", title="计划任务", level="warning")
        first = False
        _stop.wait(TICK)


def start():
    global _thread, _presence_unsubscribe
    _load()
    if _thread and _thread.is_alive():
        return
    _stop.clear()
    if _presence_unsubscribe is None:
        _presence_unsubscribe = extensions.module("presence").subscribe(_on_presence)
    _sync_process_watch()
    _thread = threading.Thread(target=_loop, daemon=True, name="ai-schedule")
    _thread.start()
    state = registry.process_state(_PROCESS_STATE)
    if not state.get("startup_fired"):
        # stop/start 可能只是同一后台进程内的 Extension 生命周期重启或运行中更新，不是程序重新启动。
        state["startup_fired"] = True
        _on_startup()
    print(f"[计划任务] 调度线程已启动，{len([t for t in _tasks if t['status'] == 'pending'])} 个等待中")


def stop():
    global _thread, _presence_unsubscribe
    _stop.set()
    if _presence_unsubscribe is not None:
        _presence_unsubscribe()
        _presence_unsubscribe = None
    try:
        extensions.module("process_monitor").clear_watch("ai_schedule")
    except Exception:
        pass
    thread = _thread
    if thread and thread.is_alive():
        thread.join(2)
    _thread = None


# ---------------------------------------------------------------- MCP 工具

EXPRESSION_HELP = ("计划任务表达式：到点直接执行组件方法，不经过模型。写成 Component.method(参数=值)，多句用 ; 分隔；"
                   "try(Component.method(...)) 表示这一句失败就跳过；同一组件开了多个时写 Component(\"名称\").method(...)。"
                   "参数只能是字面量（字符串、数字、布尔、None、列表、字典）。先用 components_list 查有哪些组件和方法。")


def _when(task):
    if task["trigger"] == "time":
        return task["at"]
    if task.get("process"):
        return f"{task['process']} {TRIGGER_NAMES[task['trigger']]}"
    return TRIGGER_NAMES[task["trigger"]]


def _task_text(task):
    """给 Agent 看的一条计划：表达式原文 + 文字描述 + 上次结果。"""
    parts = []
    if task.get("message"):
        parts.append(f"叫醒你：{task['message']}")
    if task.get("expression"):
        parts.append(f"执行：{task['expression']}（{task['description']}）"
                     + ("；失败时叫醒你" if task.get("wake_on_failure") else ""))
    last = task.get("last_result")
    if isinstance(last, dict):
        parts.append(f"上次 {last.get('at', '')} " + ("成功" if last.get("ok") else f"出错：{last.get('error', '')}"))
    return "；".join(parts)


def _warning_text(task):
    warnings = task.get("warnings") or []
    return ("\n提示：" + "；".join(warnings)) if warnings else ""


def register_tools():
    mcp = extensions.module("mcp")

    @mcp.tool("schedule_create",
              "创建计划任务：可在到点、用户离席/回归、程序启动或指定进程启动/停止时做事。"
              "时间任务用 trigger=time 并填写 at；进程任务用 process_start/process_stop 并填写 process。"
              "message 是到时把当前对话叫醒、交给你的要求；expression 是到时直接执行的组件方法（不叫醒你）；两者都填时先执行表达式，"
              "再把结果随 message 交给你。" + EXPRESSION_HELP,
              {"at": {"type": "string", "description": "trigger=time 时必填：2026-09-18 08:00、08:00 或 +20m / +2h"},
               "message": {"type": "string", "description": "到点要做的事，写给到时候被叫醒的你自己看，要具体（比如「提醒用户 8:30 要出门，念出来」）；只填 expression 时可以不填"},
               "expression": {"type": "string", "description": "计划任务表达式，如 Music.toggle() 或 try(YouTubeMusic.play()); Speaker.say(text=\"开始播放\")"},
               "wake_on_failure": {"type": "boolean", "description": "表达式出错时是否叫醒你（默认 false：只记录并弹提示）"},
               "trigger": {"type": "string", "enum": list(TRIGGERS), "description": "time、presence_away、presence_return、startup、process_start 或 process_stop"},
               "process": {"type": "string", "description": "进程触发时必填，只写可执行文件名，例如 notepad.exe"},
               "repeat": {"type": "string", "enum": ["once", "daily", "weekly", "every", "event"], "description": "时间任务：once/daily/weekly/every；事件任务：once 或 event（每次事件）"},
               "every_minutes": {"type": "integer", "description": "repeat=every 时的间隔分钟数"}},
              [], access="write", targets=["panel:table"])
    def schedule_create(message="", at="", trigger="time", repeat="once", every_minutes=0, process="",
                        expression="", wake_on_failure=False):
        active = _agent().busy_chat() if hasattr(_agent(), "busy_chat") else ""
        task = create(at, message, repeat, every_minutes, chat=active or None, trigger=trigger, process=process,
                      expression=expression, wake_on_failure=wake_on_failure)
        return (f"已定计划任务 {task['id']}：{_when(task)} {REPEAT_NAMES[task['repeat']]}。{_task_text(task)}"
                + _warning_text(task))

    @mcp.tool("schedule_list", "列出计划任务（等待中的在前），带表达式原文、文字描述和上次执行结果", access="read", targets=["panel:table"])
    def schedule_list():
        tasks = list_tasks()
        if not tasks:
            return "还没有计划任务"
        lines = []
        for t in tasks:
            repeat = f"每隔 {t['every_minutes']} 分钟" if t["repeat"] == "every" else REPEAT_NAMES[t["repeat"]]
            status = {'pending': '等待中', 'done': '已完成', 'cancelled': '已取消'}.get(t['status'], t['status'])
            lines.append(f"- {t['id']}  {_when(t)}  {repeat}  [{status}]  {_task_text(t)}")
        return "\n".join(lines)

    @mcp.tool("schedule_cancel", "取消一个等待中的计划任务", {"id": {"type": "string", "description": "任务 id（schedule_list 里的）"}}, ["id"], access="write", targets=["panel:table"])
    def schedule_cancel(id):
        task = cancel(id)
        return f"已取消计划任务 {task['id']}：{task['message'] or task['expression']}"

    @mcp.tool("schedule_update", "修改已有计划任务；未提供的字段保持不变，expression 传空字符串表示去掉表达式。" + EXPRESSION_HELP,
              {"id": {"type": "string"}, "message": {"type": "string"}, "at": {"type": "string"},
               "expression": {"type": "string", "description": "计划任务表达式；空字符串表示去掉"},
               "wake_on_failure": {"type": "boolean", "description": "表达式出错时是否叫醒你"},
               "trigger": {"type": "string", "enum": list(TRIGGERS)},
               "process": {"type": "string", "description": "进程触发时的可执行文件名"},
               "repeat": {"type": "string", "enum": ["once", "daily", "weekly", "every", "event"]},
               "every_minutes": {"type": "integer"}}, ["id"], access="write", targets=["panel:table"])
    def schedule_update(id, message=None, at=None, trigger=None, repeat=None, every_minutes=None, process=None,
                        expression=None, wake_on_failure=None):
        task = update(id, message, at, repeat, every_minutes, trigger, process, expression, wake_on_failure)
        return f"已更新计划任务 {task['id']}：{_task_text(task)}" + _warning_text(task)
