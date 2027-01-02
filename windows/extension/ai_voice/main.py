"""AI 语音：讲述、定时播报、工作总结、AI-当前工作总结，以及配置、AI 记事本的对话。

四个按钮走同一条路线：读表格 / 窗口使用记录 → 调 AI 接口（ai_client.py）→ 朗读或弹窗。
讲述和定时播报共用一个讲述线程；两个总结共用窗口监控线程（monitor_service.py）。
配置 的对话框和 AI 接口调用在 ai_client.py（路线：API / Claude CLI / Codex CLI / Antigravity CLI），
AI_chat 的对话（多个对话、历史存盘）在 agent.py，Agent 的计划任务（到点把对话叫醒）在 scheduler.py。
讲述说话注册成 MCP 工具 speak，对话 Agent 和外部 MCP 客户端都能让它开口。
真正出声时（tts_speaking）AI 记事本标题栏会出现一个喇叭，点一下声音渐弱、停止这一次播报（narrate_stop）；平时没有喇叭，也没有静音状态。
"""
from __future__ import annotations

import configparser
import threading
import time
from pathlib import Path

import agent
import ai_client
import assistant_sync
import attachments
import events
import extensions
import registry
import scheduler
from registry import UserError, get_state, notify, on_hub_scene, on_shutdown, on_startup, set_state

HERE = Path(__file__).resolve().parent

_lock = threading.Lock()
_welcome_thread = None
_broadcast_stop: threading.Event | None = None
_broadcast: dict | None = None   # 正在跑的定时播报 {"hours", "minutes", "next_at"(秒)}；运行中更新卸下时交给新模块
_RESUME = "ai_voice.resume"      # 运行中更新卸下时要接着做的事（registry.process_state，重新 import 不清零）
_monitor = None
FADE_MS = 600   # 打断播报时声音渐弱的时长
# narrating：讲述线程在跑（包括等 AI 生成讲稿、合成语音）；tts_speaking：此刻真的在出声
set_state(narrating=False, tts_speaking=False, broadcast={"active": False}, summary_busy=False, ai_summary_busy=False)


@on_startup
def check_key():
    # 没配置 AI 接口时讲述、总结、对话都用不了，启动时说清楚去哪配。
    # 每个后台进程只提醒一次：依赖的扩展更新时本扩展也跟着重挂，那不是程序启动
    state = registry.process_state(_RESUME)
    if state.get("key_checked"):
        return
    state["key_checked"] = True
    config = ai_client.load()
    if not config["apiKey"] or not config["baseUrl"]:
        notify("还没配置 AI 接口，讲述、定时播报、AI 工作总结和记事本对话都用不了。\n点「语音 · AI」里的「配置」填写地址、模型和 Key。",
               title="AI 语音", level="warning")


# ---------- 讲述 ----------

def _welcome_running():
    with _lock:
        return _welcome_thread is not None and _welcome_thread.is_alive()


def _start_welcome(finished_log="[讲述] 线程退出", make=None):
    """启动讲述线程。make(on_finished, on_error) 返回要跑的线程，不给就是按表格生成讲述（AI_Speaker.Welcome）。"""
    global _welcome_thread
    import AI_Speaker

    if make is None:
        # 默认「表格」标了保密就不交给大模型讲（ai_table() 回 None，讲述照常、只是没有表格数据）
        table = extensions.module("table").ai_table()
        make = lambda on_finished, on_error: AI_Speaker.Welcome(table, on_finished=on_finished, on_error=on_error)

    def finished(thread):
        global _welcome_thread
        print(finished_log)
        with _lock:
            if _welcome_thread is thread:
                _welcome_thread = None
                set_state(narrating=False, tts_speaking=False)

    def failed(text):
        notify(text, title="讲述", level="warning")

    with _lock:
        if _welcome_thread is not None and _welcome_thread.is_alive():
            return None
        _welcome_thread = make(finished, failed)
        _welcome_thread.on_playing = lambda playing: set_state(tts_speaking=bool(playing))
        set_state(narrating=True)
        _welcome_thread.start()
        return _welcome_thread


def narrate():
    """执行 Welcome 讲述；正在讲述时再点一次就停止（声音渐弱）。"""
    if narrate_stop():
        return
    _start_welcome()


def narrate_stop():
    """打断正在进行的播报：声音在 FADE_MS 内渐弱，线程随后退出（退出时 narrating 变回 False）。没在播报返回 False。"""
    with _lock:
        thread = _welcome_thread
    if thread is None or not thread.is_alive():
        return False
    thread.request_fade_stop(FADE_MS)
    return True


# ---------- 定时播报 ----------

def _do_broadcast():
    if _welcome_running():
        print("[定时播报] 上一次播报仍在运行，跳过本次")
        return
    _start_welcome(finished_log="[定时播报] 播报完成")


def _stop_broadcast_timer():
    global _broadcast_stop, _broadcast
    if _broadcast_stop is not None:
        _broadcast_stop.set()
        _broadcast_stop = None
    _broadcast = None


def _start_broadcast_timer(hours, minutes, next_at):
    """按间隔播报，第一次在 next_at（秒）。开始播报和运行中更新后接着播都走这里。"""
    global _broadcast_stop, _broadcast
    interval = hours * 3600 + minutes * 60
    _stop_broadcast_timer()
    stop = threading.Event()
    plan = {"hours": hours, "minutes": minutes, "next_at": next_at}
    _broadcast_stop, _broadcast = stop, plan

    def publish():
        # next_at 用毫秒时间戳，界面据此显示距离下次播报的分钟数
        set_state(broadcast={"active": True, "hours": hours, "minutes": minutes, "next_at": plan["next_at"] * 1000})

    def loop():
        while not stop.wait(max(0.0, plan["next_at"] - time.time())):
            plan["next_at"] += interval
            publish()
            _do_broadcast()

    publish()
    threading.Thread(target=loop, daemon=True, name="broadcast").start()


def broadcast_start(hours="0", minutes="30"):
    try:
        hours, minutes = int(hours), int(minutes)
    except (TypeError, ValueError):
        raise UserError("请输入有效的数字")
    interval = hours * 3600 + minutes * 60
    if interval <= 0:
        raise UserError("间隔时间必须大于0")
    _start_broadcast_timer(hours, minutes, time.time() + interval)
    _do_broadcast()   # 立即执行一次播报
    return f"每 {hours}小时{minutes}分钟 播报一次"


def broadcast_stop():
    _stop_broadcast_timer()
    set_state(broadcast={"active": False})
    return "定时播报已停止"


# ---------- 工作总结 ----------

def _activity_monitor_module():
    try:
        mod = extensions.module("activity_monitor")
    except Exception:
        return None
    if mod is not None and callable(getattr(mod, "get_work_records_snapshot", None)):
        return mod
    return None


def _format_duration(seconds):
    if seconds < 60:
        return f"{seconds:.0f}秒"
    if seconds < 3600:
        return f"{seconds / 60:.1f}分钟"
    return f"{seconds / 3600:.1f}小时"


def _format_work_summary(work_records):
    if not work_records:
        return "没有记录"
    lines = []
    for process_name, titles_dict in work_records.items():
        lines.append(f"【{process_name}】")
        sorted_titles = sorted(titles_dict.items(), key=lambda x: x[1], reverse=True)
        for title, duration in sorted_titles:
            display_title = title[:50] + "..." if len(title) > 50 else title
            lines.append(f"  - {display_title}: {_format_duration(duration)}")
    return "\n".join(lines)


@on_startup
def start_monitor():
    global _monitor
    if _activity_monitor_module() is not None:
        print("[Monitor] 检测到 activity_monitor 扩展，跳过旧版窗口监控线程")
        return
    try:
        import monitor_service
        _monitor = monitor_service.MonitorThread()
        _monitor.start()
        print("[Monitor] 窗口监控线程已启动")
    except Exception as e:
        print(f"[Monitor] 启动监控线程失败: {e}")


def _run_summary(busy_key, title, build):
    activity_mod = _activity_monitor_module()
    if activity_mod is None and _monitor is None:
        raise UserError("监控线程未运行")
    if get_state().get(busy_key):
        return

    def run():
        try:
            if activity_mod is not None:
                snapshot = activity_mod.get_work_records_snapshot()
            else:
                snapshot = _monitor.get_work_records_snapshot()
            summary = build(snapshot) if snapshot else "当前没有记录数据"
        except Exception as e:
            summary = f"生成总结出错: {e}"
        set_state(**{busy_key: False})
        notify(summary, title=title)

    set_state(**{busy_key: True})
    threading.Thread(target=run, daemon=True, name=busy_key).start()


def work_summary():
    """生成并显示工作总结"""
    _run_summary("summary_busy", "工作状态总结", _format_work_summary)


def ai_work_summary():
    _run_summary("ai_summary_busy", "AI-当前工作总结", _ai_summary)


def _ai_summary(snapshot):
    stats_text = _format_work_summary(snapshot)

    config = configparser.ConfigParser(interpolation=None)
    config.read('Prompt_config.ini', encoding='utf-8')
    work_summary_text = config['WorkMonitor'].get(
        'workSummaryText', '请根据下面的窗口使用时间统计，文本化总结用户当前在做什么。语言冷静具体。结果使用%a%包裹起来。')
    token_marker = config['Welcome'].get('tokenMarker', '%a%')

    full_prompt = f"{work_summary_text}\n\n{stats_text}"

    try:
        response = ai_client.complete(full_prompt)
    except ai_client.AiError as e:
        return f"AI 接口请求失败：{e}"
    if token_marker in response:
        parts = response.split(token_marker)
        return parts[1].strip() if len(parts) >= 2 else response
    return response


# ---------- 讲述说话（MCP 工具） ----------

def _speak(text):
    import AI_Speaker

    text = str(text).strip()
    if not text:
        raise UserError("要说的内容是空的")
    if _welcome_running():
        raise UserError("正在讲述，等这段说完再说（或者让用户点「正在讲述」停止）")
    thread = _start_welcome("[讲述] 说话完成", lambda on_finished, on_error: AI_Speaker.Say(text, on_finished, on_error))
    if thread is None:
        raise UserError("正在讲述，等这段说完再说")
    return "已开始朗读（用户点 AI 记事本上的喇叭可以打断）"


def _register_tools():
    mcp = extensions.module("mcp")
    scheduler.register_tools()

    @mcp.tool("speak", "用讲述的声音把一段话念出来（和「讲述」按钮同一个朗读功能）。不要带 Markdown 符号。",
              {"text": {"type": "string", "description": "要念的话，中文口语"}}, ["text"], access="use", targets=["panel:ai_voice"],
              component="Speaker", method="say", describe="念出「{text}」")
    def speak(text):
        return _speak(text)

    @mcp.tool("speaker_status", "读取讲述现在的状态：是否在讲述（narrating）、是否正在出声（speaking）、定时播报（broadcast）",
              access="read", component="Speaker", method="be_read")
    def speaker_status():
        state = get_state()
        return {"narrating": bool(state.get("narrating")), "speaking": bool(state.get("tts_speaking")),
                "broadcast": state.get("broadcast", {"active": False})}

    @mcp.tool("narrate", "按表格内容生成一段讲述并念出来（等于点一下「讲述」按钮）", access="use", targets=["panel:ai_voice", "panel:table"],
              component="Speaker", method="narrate", describe="讲述一段")
    def narrate_tool():
        if _welcome_running():
            raise UserError("正在讲述")
        _start_welcome()
        return "已开始讲述"


_register_tools()


# ---------- 配置、记事本对话 ----------

def ai_config_get():
    return ai_client.ai_config_get()


def ai_config_set(vendor="openai", baseUrl="", model="", maxTokens=4096, apiKey=None, route="api", claudeModel="", codexModel="", agyModel=""):
    config = ai_client.ai_config_set(vendor, baseUrl, model, maxTokens, apiKey, route, claudeModel, codexModel, agyModel)
    events.emit("ai_config", config)   # 记事本对话框旁边的模型下拉框跟着刷新
    return config


def ai_config_clear_key():
    config = ai_client.ai_config_clear_key()
    events.emit("ai_config", config)
    return config


def ai_cli_status(route="claude"):
    return ai_client.ai_cli_status(route)


def ai_cli_models(route="agy"):
    return ai_client.ai_cli_models(route)


def ai_models_fetch(vendor="openai", baseUrl="", apiKey=""):
    return ai_client.ai_models_fetch(vendor, baseUrl, apiKey)


def ai_chat_send(text="", view="table", model="", attachments=None):
    agent.send(text, view, model, attachments)


def ai_attach_upload(name="", mime="", data=""):
    return attachments.upload(name, mime, data)


def ai_attach_path(path=""):
    return attachments.from_path(path)


def ai_chat_stop():
    agent.stop()


def ai_chat_clear():
    agent.clear()


def ai_chat_history():
    return agent.history()


# ---------- 对话历史 ----------

def ai_chat_list():
    return agent.list_chats()


def ai_chat_open(id=""):
    return agent.open_chat(id)


def ai_chat_new():
    return agent.new_chat()


def ai_chat_delete(id=""):
    return agent.delete_chat(id)


def ai_chat_rename(id="", title=""):
    return agent.rename_chat(id, title)


def ai_chat_set_secret(run_id="", message_id="", secret=True, topic="", chat=None):
    return agent.set_turn_secret(run_id=run_id, message_id=message_id, secret=secret, topic=topic, chat=chat)


def ai_chat_compact(summary="", snapshot_msg_id=None, chat=None):
    return agent.compact_sync_chat(summary=summary, snapshot_msg_id=snapshot_msg_id, chat=chat)


def ensure_fixed_chat(chat_id, title, *, system_provider=None, fresh_on_wake=False, silent_on_wake=False, pinned=False):
    return agent.ensure_fixed_chat(
        chat_id,
        title,
        system_provider=system_provider,
        fresh_on_wake=fresh_on_wake,
        silent_on_wake=silent_on_wake,
        pinned=pinned,
    )


def wake(chat, text, *, silent=None, fresh_context=None):
    return agent.wake(chat, text, silent=silent, fresh_context=fresh_context)


def ai_scene_inject(window_name="", transfer_id="", semantic=None, screenshot="", access="inherited", chat=None):
    """Send to Hub 的内部入口：只挂载上下文，不触发一次 AI 回复。"""
    return agent.inject_scene(window_name, transfer_id, semantic, screenshot, access, chat)


def ai_scene_release(transfer_id="", chat=None):
    return agent.release_scene(transfer_id, chat)


@on_hub_scene
def _hub_scene(event):
    """宿主广播的 Hub 场景：发送时把窗口场景静默注入当前对话，拉回时停用。"""
    if event.get("type") == "open":
        return ai_scene_inject(event.get("label", ""), event.get("transferId", ""), event.get("semantic"),
                               event.get("screenshot", ""), event.get("access", "inherited"))
    if event.get("type") == "return":
        ai_scene_release(event.get("transferId", ""))
    return None


# ---------- Agent 的计划任务 ----------

@on_startup
def start_primary_sync_chat():
    """设立置顶常驻同步主会话（win-desktop），并在已挂载 visuhive_account 时登记直连 Vault 加密同步。"""
    mgr = assistant_sync.default_manager()
    agent.ensure_primary_sync_chat(mgr)
    mgr.register_with_sync_engine()


@on_startup
def start_scheduler():
    scheduler.start()


@on_startup
def resume_after_reload():
    """运行中更新重挂本扩展后：接着跑卸下前开着的定时播报（按原来的下次时间，不立即补播），接着叫醒没叫醒的计划任务。"""
    plan = registry.process_state(_RESUME).pop("broadcast", None)
    if plan:
        _start_broadcast_timer(plan["hours"], plan["minutes"], plan["next_at"])
        print(f"[定时播报] 运行中更新后接着播：每 {plan['hours']}小时{plan['minutes']}分钟")
    agent.resume_wakes()


def ai_schedule_list():
    return {"tasks": scheduler.list_tasks()}


def ai_schedule_cancel(id=""):
    return scheduler.cancel(id)


def ai_schedule_delete(id=""):
    return scheduler.delete(id)


def ai_schedule_run(id=""):
    return scheduler.run_now(id)


def ai_schedule_update(id="", message=None, at=None, trigger=None, repeat=None, every_minutes=None, process=None,
                       expression=None, wake_on_failure=None):
    """界面编辑：返回的 warnings 是表达式里当前还没提供的方法（已保存，晚绑定）。"""
    return scheduler.update(id, message, at, repeat, every_minutes, trigger, process, expression, wake_on_failure)


def ai_schedule_create(message="", at="", trigger="time", repeat="once", every_minutes=0, process="",
                       expression="", wake_on_failure=False):
    """界面新建：归属当前对话（和 Agent 用 schedule_create 建的一样）。"""
    return scheduler.create(at, message, repeat, every_minutes, trigger=trigger, process=process,
                            expression=expression, wake_on_failure=wake_on_failure)


# ---------- 退出 ----------

@on_shutdown
def stop_all():
    # 运行中更新只卸下本扩展（马上重挂）：开着的定时播报、等着叫醒 Agent 的计划任务交给新模块；程序退出时都不留
    reloading = registry.unloading() == "ai_voice"
    plan = _broadcast
    _stop_broadcast_timer()
    if reloading and plan:
        registry.process_state(_RESUME)["broadcast"] = dict(plan)
    scheduler.stop()   # 先停计划任务，免得停对话之后它又来叫醒
    try:
        agent.shutdown(handover=reloading)   # 停掉正在回复的一轮（CLI 路线连子进程），等它存盘
    except Exception as e:
        print(f"[AI 对话] shutdown failed: {e}")
    with _lock:
        thread = _welcome_thread
    if thread is not None and thread.is_alive():
        try:
            thread.request_stop()
            thread.join(2)
        except Exception as e:
            print(f"[讲述] shutdown failed: {e}")
    if _monitor is not None:
        try:
            _monitor.stop()
            _monitor.join(2)
        except Exception as e:
            print(f"[Monitor] stop failed: {e}")
