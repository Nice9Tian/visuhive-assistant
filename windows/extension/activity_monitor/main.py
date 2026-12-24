"""活动监控扩展入口。

- 持久化前台窗口活跃片段与游戏模式 / 离席时段到用户数据目录的 SQLite（activity_monitor.db）；
- 订阅 game_mode 与 presence 状态变迁；
- 维护固定「时间与活动助手」对话（activity_assistant），向其系统提示注入完整 Board 与 Notes 目录；
- 订阅 core.on_decision_resolved，用户点击任务栏决策选项后立即叫醒时间助手更新 Board 与下次检查计划；
- 暴露 MCP 工具（ActivityMonitor 组件）及兼容 ai_voice 的 get_work_records_snapshot() / is_monitoring()。
"""
from __future__ import annotations

import json
import threading
import time
from datetime import datetime, timedelta

import core
import events
import extensions
from activity_engine import ActivityMonitor
from paths import user_file
from registry import UserError, on_shutdown, on_startup, set_state
from activity_storage import ActivityStorage

SETTINGS_FILE = "activity-monitor.json"
DB_FILE = "activity_monitor.db"
ASSISTANT_CHAT_ID = "activity_assistant"
ASSISTANT_CHAT_TITLE = "时间与活动助手"

DEFAULT_CHECK_MINUTES = 40
MIN_CHECK_MINUTES = 5
MAX_CHECK_MINUTES = 240
MAX_SNOOZE_MINUTES = 1440

_lock = threading.RLock()
_storage: ActivityStorage | None = None
_monitor: ActivityMonitor | None = None
_unsub_game = None
_unsub_presence = None
_decision_subscribed = False
_tracked_decision_ids: set[str] = set()


# ---------------------------------------------------------------- 设置读写

def _read_settings() -> dict:
    try:
        raw = json.loads(user_file(SETTINGS_FILE).read_text(encoding="utf-8"))
        if not isinstance(raw, dict):
            raw = {}
    except (OSError, ValueError, TypeError):
        raw = {}
    check_min = raw.get("defaultCheckMinutes", DEFAULT_CHECK_MINUTES)
    try:
        check_min = int(check_min)
    except (TypeError, ValueError):
        check_min = DEFAULT_CHECK_MINUTES
    check_min = max(MIN_CHECK_MINUTES, min(MAX_CHECK_MINUTES, check_min))
    try:
        snooze_until = float(raw.get("snoozeUntil") or 0.0)
    except (TypeError, ValueError):
        snooze_until = 0.0
    return {
        "collectionEnabled": raw.get("collectionEnabled") is not False,
        "assistantEnabled": raw.get("assistantEnabled") is not False,
        "defaultCheckMinutes": check_min,
        "snoozeUntil": snooze_until,
        "snoozeReason": str(raw.get("snoozeReason") or "")[:200],
    }


def _write_settings(settings: dict):
    target = user_file(SETTINGS_FILE)
    tmp = target.with_suffix(target.suffix + ".tmp")
    tmp.write_text(json.dumps({"version": 1, **settings}, ensure_ascii=False, indent=2), encoding="utf-8")
    tmp.replace(target)


# ---------------------------------------------------------------- 懒初始化

def _ensure_engine() -> tuple[ActivityStorage, ActivityMonitor]:
    global _storage, _monitor
    with _lock:
        if _storage is None:
            _storage = ActivityStorage(user_file(DB_FILE))
        if _monitor is None:
            settings = _read_settings()
            _monitor = ActivityMonitor(_storage, collection_enabled=settings["collectionEnabled"])
        return _storage, _monitor


def _ai_voice_module():
    try:
        return extensions.module("ai_voice")
    except Exception:
        return None


def _assistant_info(now: float | None = None) -> dict:
    settings = _read_settings()
    ts = time.time() if now is None else float(now)
    snooze_until = float(settings.get("snoozeUntil") or 0.0)
    snoozed = snooze_until > ts
    next_check_at = ""
    ai_voice = _ai_voice_module()
    if ai_voice is not None and hasattr(ai_voice, "scheduler"):
        try:
            tasks = ai_voice.scheduler.list_tasks()
            pending = [
                t for t in tasks
                if t.get("status") == "pending"
                and t.get("chat") == ASSISTANT_CHAT_ID
                and t.get("trigger") == "time"
                and t.get("at")
            ]
            if pending:
                next_check_at = str(pending[0].get("at") or "")
        except Exception:
            pass
    return {
        "enabled": settings["assistantEnabled"],
        "chatId": ASSISTANT_CHAT_ID,
        "chatTitle": ASSISTANT_CHAT_TITLE,
        "defaultCheckMinutes": settings["defaultCheckMinutes"],
        "snoozed": snoozed,
        "snoozeUntil": datetime.fromtimestamp(snooze_until).isoformat(timespec="seconds") if snoozed else "",
        "snoozeReason": settings["snoozeReason"] if snoozed else "",
        "nextCheckAt": next_check_at,
    }


def _publish():
    status = activity_status()
    set_state(activityMonitor=status)
    events.emit("activity_monitor", status)
    return status


# ---------------------------------------------------------------- 时间助手系统提示词

def build_assistant_system_prompt() -> str:
    """构造固定「时间与活动助手」的系统提示：职责规范 + 完整 Board + Notes 目录（不含正文）。"""
    storage, _ = _ensure_engine()
    board = storage.board_read()
    notes = storage.note_list()

    board_text = board["content"].strip() or "（当前工作板为空，请在本次唤醒结束前用 activity_board_update 记录当前状态与下次计划）"
    if notes:
        note_lines = [
            f"- [{n['id']}] {n['title']}：{n['summary'] or '（无摘要）'}"
            for n in notes
        ]
        notes_block = "\n".join(note_lines)
    else:
        notes_block = "（暂无笔记）"

    return (
        "你是 WinAuto 的固定后台助手「时间与活动助手」。你的职责是温和、克制地帮用户保持时间感与节奏，而不是监视或说教。\n\n"
        "## 工作原则\n"
        "1. 每次被唤醒时，先调用 `activity_status`、`activity_timeline` 或 `activity_top` 了解用户最近的真实活动。\n"
        "2. **正常模式（normal）**：\n"
        "   - 连续编程 / 高专注约 40 分钟左右时，温和提醒用户短暂休息（起身活动、喝水、远眺）。\n"
        "   - 连续约 3 个 45 分钟专注块后，建议切换活动或进行一次较长休息。\n"
        "3. **游戏模式（game）**：不要催促或打扰，不要出声说教；只在 Board 静默记录本次游戏时段，并把下次检查间隔设长一些。\n"
        "4. **离席模式（away）**：用户已离开电脑，不要出声打扰，只在 Board 记录休息/离席情况。\n"
        "5. **需要提醒用户时**：\n"
        "   - 用 `speak` 简短温和地语音提醒（1~2 句话）。\n"
        "   - 同时调用 `desktop_decision_request`（`agent_name=\"时间与活动助手\"`），提供可点击选项，例如：\n"
        "     - `rest_10`: \"休息 10 分钟\"\n"
        "     - `snooze_30`: \"30 分钟后再提醒\"\n"
        "     - `snooze_60`: \"60 分钟后再提醒\"\n"
        "     - `mute_today`: \"今天不再提醒\"\n"
        "6. **每次唤醒结束前必须做两件事**：\n"
        "   - 调用 `activity_board_update` 更新工作板（Board），写清当前节奏、上次提醒时间、用户反馈、下次检查计划。\n"
        "   - 若需要下一次检查，调用 `schedule_create`（或 `activity_snooze`）安排下一次唤醒。\n"
        "7. **按需笔记（Notes）**：长期偏好或专题规律用 `activity_note_write` 存进 Notes；下方只展示目录，需要细节时再调用 `activity_note_read(note_id)`。\n\n"
        "## 当前工作板（Board）\n"
        f"{board_text}\n\n"
        "## 笔记目录（Notes Directory，按需 activity_note_read）\n"
        f"{notes_block}\n"
    )


# ---------------------------------------------------------------- 计划任务与唤醒辅助

def _cancel_pending_assistant_schedules(ai_voice) -> int:
    if ai_voice is None or not hasattr(ai_voice, "scheduler"):
        return 0
    cancelled = 0
    try:
        for task in ai_voice.scheduler.list_tasks():
            if (
                task.get("status") == "pending"
                and task.get("chat") == ASSISTANT_CHAT_ID
                and task.get("trigger") == "time"
            ):
                try:
                    ai_voice.scheduler.cancel(task["id"])
                    cancelled += 1
                except Exception:
                    pass
    except Exception:
        pass
    return cancelled


def _ensure_initial_schedule(ai_voice, default_minutes: int):
    if ai_voice is None or not hasattr(ai_voice, "scheduler"):
        return
    try:
        tasks = ai_voice.scheduler.list_tasks()
        has_pending = any(
            t.get("status") == "pending" and t.get("chat") == ASSISTANT_CHAT_ID
            for t in tasks
        )
        if not has_pending:
            ai_voice.scheduler.create(
                at=f"+{int(default_minutes)}m",
                message="例行检查用户活动状态与专注时长，按需温和提醒，并更新工作板（Board）与下一次检查计划。",
                repeat="once",
                chat=ASSISTANT_CHAT_ID,
                trigger="time",
            )
    except Exception as error:
        print(f"[activity-monitor] 自动安排初始时间助手唤醒失败：{error}")


def _wake_assistant(message: str):
    ai_voice = _ai_voice_module()
    if ai_voice is None or not hasattr(ai_voice, "wake"):
        raise UserError("AI 语音扩展未就绪，无法唤醒时间与活动助手")
    ai_voice.wake(ASSISTANT_CHAT_ID, str(message or "").strip(), silent=True, fresh_context=True)


def _on_decision_resolved(result: dict):
    """用户点击任务栏决策选项后立即回调。"""
    if not isinstance(result, dict):
        return
    agent_name = str(result.get("agentName") or "").strip()
    req_id = str(result.get("requestId") or "").strip()
    with _lock:
        tracked = req_id in _tracked_decision_ids
        if tracked:
            _tracked_decision_ids.discard(req_id)
    if agent_name != ASSISTANT_CHAT_TITLE and not tracked:
        return

    selected_id = str(result.get("selectedOptionId") or "").strip()
    selected_label = selected_id
    for opt in result.get("options") or []:
        if isinstance(opt, dict) and str(opt.get("id") or "") == selected_id:
            selected_label = str(opt.get("label") or selected_id)
            break
    prompt = str(result.get("prompt") or "").strip()

    msg = (
        f"用户已响应你的提醒决策（requestId={req_id}）。\n"
        f"原提示：{prompt}\n"
        f"用户选择：{selected_label}（option_id={selected_id}）。\n"
        "请根据用户选择立即处理（如调整下次提醒时间 / 调用 activity_snooze），并更新工作板（Board）。"
    )
    try:
        _wake_assistant(msg)
    except Exception as error:
        print(f"[activity-monitor] 决策回调唤醒时间助手失败：{error}")


# ---------------------------------------------------------------- 兼容 ai_voice 的导出

def get_work_records_snapshot(minutes: int = 60) -> dict[str, dict[str, float]]:
    _, mon = _ensure_engine()
    return mon.get_work_records_snapshot(minutes=minutes)


def is_monitoring() -> bool:
    _, mon = _ensure_engine()
    return mon.is_monitoring()


# ---------------------------------------------------------------- 对外命令与 MCP 逻辑

def activity_status() -> dict:
    _, mon = _ensure_engine()
    return mon.status(assistant_info=_assistant_info())


def activity_timeline(minutes: int = 60, bucket_minutes: int = 5) -> dict:
    _, mon = _ensure_engine()
    try:
        minutes = int(minutes)
        bucket_minutes = int(bucket_minutes)
    except (TypeError, ValueError):
        raise UserError("minutes 和 bucket_minutes 必须是整数")
    return mon.timeline(minutes=minutes, bucket_minutes=bucket_minutes)


def activity_top(minutes: int = 60, limit: int = 10) -> dict:
    _, mon = _ensure_engine()
    try:
        minutes = int(minutes)
        limit = int(limit)
    except (TypeError, ValueError):
        raise UserError("minutes 和 limit 必须是整数")
    return mon.top_apps(minutes=minutes, limit=limit)


def activity_board_get() -> dict:
    storage, _ = _ensure_engine()
    return storage.board_read()


def activity_board_set(content: str = "") -> dict:
    storage, _ = _ensure_engine()
    res = storage.board_update(str(content or ""))
    events.emit("activity_monitor_board", res)
    return res


def activity_note_list() -> list[dict]:
    storage, _ = _ensure_engine()
    return storage.note_list()


def activity_note_read(note_id: str = "") -> dict:
    storage, _ = _ensure_engine()
    note = storage.note_read(note_id)
    if note is None:
        raise UserError(f"找不到笔记：{note_id}")
    return note


def activity_note_write(title: str = "", summary: str = "", content: str = "", note_id: str = "") -> dict:
    title = str(title or "").strip()
    if not title:
        raise UserError("笔记标题不能为空")
    storage, _ = _ensure_engine()
    return storage.note_write(title=title, summary=str(summary or ""), content=str(content or ""), note_id=str(note_id or ""))


def activity_note_delete(note_id: str = "") -> dict:
    storage, _ = _ensure_engine()
    ok = storage.note_delete(note_id)
    if not ok:
        raise UserError(f"找不到笔记：{note_id}")
    return {"deleted": True, "id": str(note_id)}


def activity_snooze(minutes: int = 30, reason: str = "") -> dict:
    try:
        minutes = int(minutes)
    except (TypeError, ValueError):
        raise UserError("minutes 必须是整数")
    if not 1 <= minutes <= MAX_SNOOZE_MINUTES:
        raise UserError(f"minutes 必须在 1 到 {MAX_SNOOZE_MINUTES} 之间")
    reason = str(reason or "").strip()[:200]
    now = time.time()
    until = now + minutes * 60.0

    with _lock:
        settings = _read_settings()
        settings["snoozeUntil"] = until
        settings["snoozeReason"] = reason
        _write_settings(settings)

    ai_voice = _ai_voice_module()
    if ai_voice is not None and hasattr(ai_voice, "scheduler"):
        _cancel_pending_assistant_schedules(ai_voice)
        try:
            ai_voice.scheduler.create(
                at=f"+{minutes}m",
                message=f"暂缓期（{minutes} 分钟{('，原因：' + reason) if reason else ''}）结束，检查用户当前活动状态并决定是否提醒。",
                repeat="once",
                chat=ASSISTANT_CHAT_ID,
                trigger="time",
            )
        except Exception as error:
            print(f"[activity-monitor] 安排 snooze 计划失败：{error}")

    # 在 Board 追加一条简短记录
    storage, _ = _ensure_engine()
    board = storage.board_read()
    stamp = datetime.fromtimestamp(now).strftime("%H:%M")
    until_str = datetime.fromtimestamp(until).strftime("%H:%M")
    note_line = f"- [{stamp}] 暂缓提醒 {minutes} 分钟（至 {until_str}）" + (f"：{reason}" if reason else "")
    new_content = (board["content"].rstrip() + "\n" + note_line).lstrip("\n")
    updated_board = storage.board_update(new_content, updated_at=now)
    events.emit("activity_monitor_board", updated_board)
    _publish()
    return {
        "snoozed": True,
        "minutes": minutes,
        "until": datetime.fromtimestamp(until).isoformat(timespec="seconds"),
        "reason": reason,
    }


def activity_assistant_tell(message: str = "") -> dict:
    text = str(message or "").strip()
    if not text:
        raise UserError("message 不能为空")
    _wake_assistant(
        f"来自其他对话的转达消息：\n{text}\n\n"
        "请据此更新工作板（Board）并按需调整下一次检查计划（如调用 activity_snooze 或 schedule_create）。"
    )
    return {"relayed": True, "chatId": ASSISTANT_CHAT_ID}


def activity_settings_set(
    collection_enabled=None,
    assistant_enabled=None,
    default_check_minutes=None,
) -> dict:
    _, mon = _ensure_engine()
    with _lock:
        settings = _read_settings()
        if collection_enabled is not None:
            if not isinstance(collection_enabled, bool):
                raise UserError("collection_enabled 必须是 true 或 false")
            settings["collectionEnabled"] = collection_enabled
            mon.set_collection_enabled(collection_enabled)
        if assistant_enabled is not None:
            if not isinstance(assistant_enabled, bool):
                raise UserError("assistant_enabled 必须是 true 或 false")
            settings["assistantEnabled"] = assistant_enabled
        if default_check_minutes is not None:
            try:
                val = int(default_check_minutes)
            except (TypeError, ValueError):
                raise UserError("default_check_minutes 必须是整数")
            if not MIN_CHECK_MINUTES <= val <= MAX_CHECK_MINUTES:
                raise UserError(f"default_check_minutes 必须在 {MIN_CHECK_MINUTES} 到 {MAX_CHECK_MINUTES} 之间")
            settings["defaultCheckMinutes"] = val
        _write_settings(settings)

    ai_voice = _ai_voice_module()
    if assistant_enabled is True:
        _ensure_initial_schedule(ai_voice, settings["defaultCheckMinutes"])
    elif assistant_enabled is False:
        _cancel_pending_assistant_schedules(ai_voice)

    _publish()
    return settings


def activity_assistant_check_now() -> dict:
    _wake_assistant("用户主动触发了一次立即检查：请查看当前活动状态、专注时长与今日节奏，给出简短反馈并更新工作板（Board）。")
    return {"triggered": True, "chatId": ASSISTANT_CHAT_ID}


def activity_assistant_open_chat() -> dict:
    ai_voice = _ai_voice_module()
    if ai_voice is None or not hasattr(ai_voice, "ai_chat_open"):
        raise UserError("AI 语音扩展未就绪，无法打开助手对话")
    return ai_voice.ai_chat_open(ASSISTANT_CHAT_ID)


def activity_summary(minutes: int = 60, bucket_minutes: int = 10) -> dict:
    """给界面对话框一次性拉取的状态汇总。"""
    return {
        "status": activity_status(),
        "top": activity_top(minutes=minutes, limit=8),
        "timeline": activity_timeline(minutes=minutes, bucket_minutes=bucket_minutes),
        "board": activity_board_get(),
        "notes": activity_note_list(),
        "settings": _read_settings(),
    }


# ---------------------------------------------------------------- 生命周期

def _on_game_mode(active: bool, view: dict):
    _, mon = _ensure_engine()
    mon.on_game_mode_change(bool(active))
    _publish()


def _on_presence(transition: str, snapshot: dict):
    _, mon = _ensure_engine()
    mon.on_presence_change(transition, snapshot)
    _publish()


def _register_fixed_chat() -> bool:
    """注册固定「时间与活动助手」对话及运行时配置（模块加载期调用，早于 ai_voice 调度器启动）。"""
    ai_voice = _ai_voice_module()
    if ai_voice is None or not hasattr(ai_voice, "ensure_fixed_chat"):
        return False
    try:
        ai_voice.ensure_fixed_chat(
            ASSISTANT_CHAT_ID,
            ASSISTANT_CHAT_TITLE,
            system_provider=build_assistant_system_prompt,
            fresh_on_wake=True,
            silent_on_wake=True,
        )
        return True
    except Exception as error:
        print(f"[activity-monitor] 初始化固定时间助手对话失败：{error}")
        return False


@on_startup
def start():
    global _unsub_game, _unsub_presence, _decision_subscribed
    _, mon = _ensure_engine()
    settings = _read_settings()
    mon.set_collection_enabled(settings["collectionEnabled"])

    game_active = False
    try:
        gm = extensions.module("game_mode")
    except UserError:
        gm = None
    if gm is not None:
        try:
            if hasattr(gm, "is_active"):
                game_active = bool(gm.is_active())
            if hasattr(gm, "subscribe"):
                _unsub_game = gm.subscribe(_on_game_mode)
        except Exception as error:
            print(f"[activity-monitor] 订阅 game_mode 失败：{error}")

    away_active = False
    try:
        pres = extensions.module("presence")
        if hasattr(pres, "presence_get"):
            snap = pres.presence_get()
            away_active = snap.get("status") == "away"
        if hasattr(pres, "subscribe"):
            _unsub_presence = pres.subscribe(_on_presence)
    except Exception as error:
        print(f"[activity-monitor] 订阅 presence 失败：{error}")

    if hasattr(core, "on_decision_resolved") and not _decision_subscribed:
        try:
            core.on_decision_resolved(_on_decision_resolved)
            _decision_subscribed = True
        except Exception as error:
            print(f"[activity-monitor] 订阅 decision_resolved 失败：{error}")

    ai_voice = _ai_voice_module()
    if _register_fixed_chat() and settings["assistantEnabled"]:
        _ensure_initial_schedule(ai_voice, settings["defaultCheckMinutes"])

    mon.start(game_active=game_active, away_active=away_active)
    _publish()


@on_shutdown
def stop():
    global _storage, _monitor, _unsub_game, _unsub_presence, _decision_subscribed
    if _unsub_game is not None:
        try:
            _unsub_game()
        except Exception:
            pass
        _unsub_game = None
    if _unsub_presence is not None:
        try:
            _unsub_presence()
        except Exception:
            pass
        _unsub_presence = None
    if _decision_subscribed and hasattr(core, "off_decision_resolved"):
        try:
            core.off_decision_resolved(_on_decision_resolved)
        except Exception:
            pass
        _decision_subscribed = False
    with _lock:
        if _monitor is not None:
            _monitor.stop()
            _monitor = None
        if _storage is not None:
            _storage.close()
            _storage = None


# ---------------------------------------------------------------- MCP 工具注册

def _register_tools():
    try:
        mcp = extensions.module("mcp")
    except UserError:
        return

    @mcp.tool(
        "activity_status",
        "读取当前活动监控状态：模式（normal/game/away）、当前前台应用及连续时长、自上次休息/离席以来的连续活跃时长、今日游戏模式时段、时间助手开关与暂缓状态。",
        access="read",
        component="ActivityMonitor",
        method="be_read",
    )
    def tool_status():
        return activity_status()

    @mcp.tool(
        "activity_timeline",
        "按时间桶查看最近一段时间的活动时间线（支持 5/10/20/60 分钟等桶粒度，包含主要应用/窗口标题以及 game/away 模式时段）。",
        {
            "minutes": {"type": "integer", "description": "回顾过去多少分钟（默认 60）", "default": 60},
            "bucket_minutes": {"type": "integer", "description": "每个时间桶的分钟数（如 5、10、20、60，默认 5）", "default": 5},
        },
        access="read",
        component="ActivityMonitor",
        method="timeline",
    )
    def tool_timeline(minutes=60, bucket_minutes=5):
        return activity_timeline(minutes=minutes, bucket_minutes=bucket_minutes)

    @mcp.tool(
        "activity_top",
        "查看最近 N 分钟内使用时间最多的应用及窗口标题排行。",
        {
            "minutes": {"type": "integer", "description": "统计过去多少分钟（默认 60）", "default": 60},
            "limit": {"type": "integer", "description": "最多返回多少个应用（默认 10）", "default": 10},
        },
        access="read",
        component="ActivityMonitor",
        method="top",
    )
    def tool_top(minutes=60, limit=10):
        return activity_top(minutes=minutes, limit=limit)

    @mcp.tool(
        "activity_board_read",
        "读取「时间与活动助手」的工作板（Board）全文。",
        access="read",
        component="ActivityMonitor",
        method="board_read",
    )
    def tool_board_read():
        return activity_board_get()

    @mcp.tool(
        "activity_board_update",
        "覆写更新「时间与活动助手」的工作板（Board）全文，用于记录当前节奏、提醒历史与下次计划。",
        {
            "content": {"type": "string", "description": "新的工作板 Markdown / 文本内容"},
        },
        ["content"],
        access="write",
        component="ActivityMonitor",
        method="board_update",
        describe="更新活动助手工作板",
    )
    def tool_board_update(content):
        return activity_board_set(content)

    @mcp.tool(
        "activity_note_list",
        "列出「时间与活动助手」的所有按需笔记目录（仅 id、title、summary、updated_at，不含正文）。",
        access="read",
        component="ActivityMonitor",
        method="note_list",
    )
    def tool_note_list():
        return activity_note_list()

    @mcp.tool(
        "activity_note_read",
        "按 note_id 读取「时间与活动助手」某条笔记的完整正文。",
        {
            "note_id": {"type": "string", "description": "笔记 id"},
        },
        ["note_id"],
        access="read",
        component="ActivityMonitor",
        method="note_read",
    )
    def tool_note_read(note_id):
        return activity_note_read(note_id)

    @mcp.tool(
        "activity_note_write",
        "新建或更新一条「时间与活动助手」的按需笔记（传 note_id 更新已有笔记，留空新建）。",
        {
            "title": {"type": "string", "description": "笔记标题"},
            "summary": {"type": "string", "description": "一句话摘要（会展示在目录中）"},
            "content": {"type": "string", "description": "完整正文"},
            "note_id": {"type": "string", "description": "可选：要更新的笔记 id，留空则新建", "default": ""},
        },
        ["title", "summary", "content"],
        access="write",
        component="ActivityMonitor",
        method="note_write",
        describe="保存活动助手笔记「{title}」",
    )
    def tool_note_write(title, summary, content, note_id=""):
        return activity_note_write(title=title, summary=summary, content=content, note_id=note_id)

    @mcp.tool(
        "activity_note_delete",
        "删除一条「时间与活动助手」的笔记。",
        {
            "note_id": {"type": "string", "description": "要删除的笔记 id"},
        },
        ["note_id"],
        access="write",
        component="ActivityMonitor",
        method="note_delete",
        describe="删除活动助手笔记 {note_id}",
    )
    def tool_note_delete(note_id):
        return activity_note_delete(note_id)

    @mcp.tool(
        "activity_snooze",
        "暂缓「时间与活动助手」的提醒 N 分钟，重新安排下次检查时间并在工作板记录原因。",
        {
            "minutes": {"type": "integer", "description": "暂缓多少分钟（1~1440）"},
            "reason": {"type": "string", "description": "可选：暂缓原因", "default": ""},
        },
        ["minutes"],
        access="use",
        targets=["panel:table"],
        component="ActivityMonitor",
        method="snooze",
        describe="暂停活动提醒 {minutes} 分钟",
    )
    def tool_snooze(minutes, reason=""):
        return activity_snooze(minutes=minutes, reason=reason)

    @mcp.tool(
        "activity_assistant_tell",
        "从任意对话向固定的「时间与活动助手」转达一条用户消息或指示，并静默唤醒它以新上下文处理。",
        {
            "message": {"type": "string", "description": "要转达给时间与活动助手的内容"},
        },
        ["message"],
        access="use",
        targets=["panel:ai_voice"],
        component="ActivityMonitor",
        method="tell",
        describe="转达消息给时间与活动助手",
    )
    def tool_assistant_tell(message):
        return activity_assistant_tell(message=message)

    @mcp.tool(
        "activity_settings_set",
        "更新活动监控的采集开关、时间助手开关或默认检查间隔分钟数。",
        {
            "collection_enabled": {"type": "boolean", "description": "是否开启前台窗口数据采集"},
            "assistant_enabled": {"type": "boolean", "description": "是否开启时间助手自动提醒"},
            "default_check_minutes": {"type": "integer", "description": "默认检查间隔分钟数（5~240）"},
        },
        access="write",
        targets=["panel:table"],
        component="ActivityMonitor",
        method="set_settings",
        describe="更新活动监控设置",
    )
    def tool_settings_set(collection_enabled=None, assistant_enabled=None, default_check_minutes=None):
        return activity_settings_set(
            collection_enabled=collection_enabled,
            assistant_enabled=assistant_enabled,
            default_check_minutes=default_check_minutes,
        )


_register_tools()
_register_fixed_chat()
