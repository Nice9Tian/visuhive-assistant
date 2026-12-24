"""活动监控核心引擎。

负责：
- 通过 Win32 SetWinEventHook（在 Windows 上）捕获前台窗口切换；非 Windows 环境自动跳过钩子；
- 响应 game_mode（游戏模式）与 presence（在席/离席）变迁，自动结算当前窗口片段并记录 mode_sessions；
- 所有查询都把内存中尚未落盘的「当前前台窗口片段」(now - focus_start) 实时计入，确保长时间停留在同一窗口时时长准确；
- 提供分桶时间线、热门应用/标题统计、状态摘要，以及兼容 ai_voice 的 get_work_records_snapshot()。
"""
from __future__ import annotations

import threading
import time
from datetime import datetime
from typing import Callable

from activity_storage import ActivityStorage
import activity_win32_hook as winhook


def _fmt_iso(ts: float | None) -> str:
    if not ts:
        return ""
    return datetime.fromtimestamp(float(ts)).isoformat(timespec="seconds")


def _fmt_hm(ts: float) -> str:
    return datetime.fromtimestamp(float(ts)).strftime("%H:%M")


def _today_start_ts(now: float) -> float:
    dt = datetime.fromtimestamp(now).replace(hour=0, minute=0, second=0, microsecond=0)
    return dt.timestamp()


def _overlap(a_start: float, a_end: float, b_start: float, b_end: float) -> float:
    lo = max(a_start, b_start)
    hi = min(a_end, b_end)
    return max(0.0, hi - lo)


class ActivityMonitor:
    """活动采集与聚合引擎（可注入 clock 与 foreground_sampler 以便单元测试）。"""

    def __init__(
        self,
        storage: ActivityStorage,
        *,
        collection_enabled: bool = True,
        clock: Callable[[], float] | None = None,
        foreground_sampler: Callable[[], tuple[str, str] | None] | None = None,
    ):
        self.storage = storage
        self._clock = clock or time.time
        self._sampler = foreground_sampler if foreground_sampler is not None else winhook.get_foreground_window_info
        self._lock = threading.RLock()

        self._collection_enabled = bool(collection_enabled)
        self._game_active = False
        self._away_active = False

        # 当前未落盘的前台窗口片段: (start_ts, process_name, window_title)
        self._current_focus: tuple[float, str, str] | None = None
        # 自上次离席 / 游戏模式 / 启动以来的连续活跃起点
        self._streak_start_ts: float | None = None

        # Win32 钩子线程状态
        self._hook_thread: threading.Thread | None = None
        self._hook_handle = None
        self._hook_running = False
        self._hook_stop_event = threading.Event()
        self._hook_ready_event = threading.Event()

    # ---------------------------------------------------------------- 基础状态

    def now(self) -> float:
        return float(self._clock())

    @property
    def mode(self) -> str:
        with self._lock:
            if self._game_active:
                return "game"
            if self._away_active:
                return "away"
            return "normal"

    @property
    def collection_enabled(self) -> bool:
        with self._lock:
            return self._collection_enabled

    def is_monitoring(self) -> bool:
        with self._lock:
            return bool(self._collection_enabled and (self._hook_running or self._current_focus is not None))

    def set_collection_enabled(self, enabled: bool, ts: float | None = None):
        now = self.now() if ts is None else float(ts)
        with self._lock:
            enabled = bool(enabled)
            if enabled == self._collection_enabled:
                return
            if not enabled:
                self._flush_focus_locked(now, clear=True)
                self._collection_enabled = False
                self._streak_start_ts = None
            else:
                self._collection_enabled = True
                if not self._game_active and not self._away_active:
                    self._streak_start_ts = now
                    self._capture_foreground_locked(now)

    # ---------------------------------------------------------------- 前台窗口与模式切换

    def _flush_focus_locked(self, now: float, *, clear: bool = False):
        if self._current_focus is None:
            return
        start_ts, proc, title = self._current_focus
        if now > start_ts:
            self.storage.record_window_event(start_ts, now, proc, title)
        if clear:
            self._current_focus = None
        else:
            self._current_focus = (now, proc, title)

    def _capture_foreground_locked(self, now: float):
        if not self._collection_enabled or self._game_active or self._away_active:
            return
        try:
            info = self._sampler()
        except Exception:
            info = None
        if info:
            proc, title = info
            if proc:
                self._current_focus = (now, str(proc), str(title or ""))
                if self._streak_start_ts is None:
                    self._streak_start_ts = now

    def flush(self, ts: float | None = None):
        now = self.now() if ts is None else float(ts)
        with self._lock:
            self._flush_focus_locked(now, clear=False)

    def on_foreground_change(self, process_name: str, window_title: str = "", ts: float | None = None):
        """记录一次前台窗口切换。游戏模式、离席或暂停采集时静默忽略。"""
        now = self.now() if ts is None else float(ts)
        proc = str(process_name or "").strip()
        if not proc:
            return
        title = str(window_title or "")
        with self._lock:
            if not self._collection_enabled or self._game_active or self._away_active:
                return
            if self._current_focus is not None:
                start_ts, last_proc, last_title = self._current_focus
                if last_proc == proc and last_title == title:
                    return
                if now > start_ts:
                    self.storage.record_window_event(start_ts, now, last_proc, last_title)
            self._current_focus = (now, proc, title)
            if self._streak_start_ts is None:
                self._streak_start_ts = now

    def on_game_mode_change(self, active: bool, ts: float | None = None, meta: str = ""):
        now = self.now() if ts is None else float(ts)
        active = bool(active)
        with self._lock:
            if active:
                if self._game_active:
                    return
                self._flush_focus_locked(now, clear=True)
                self._streak_start_ts = None
                self._game_active = True
                self.storage.open_mode_session("game", now, meta=meta)
            else:
                if not self._game_active:
                    return
                self._game_active = False
                self.storage.close_mode_session("game", now)
                if not self._away_active and self._collection_enabled:
                    self._streak_start_ts = now
                    self._capture_foreground_locked(now)

    def on_presence_change(self, transition: str, snapshot: dict | None = None, ts: float | None = None):
        now = self.now() if ts is None else float(ts)
        kind = str(transition or "").strip().lower()
        with self._lock:
            if kind == "away":
                if self._away_active:
                    return
                self._flush_focus_locked(now, clear=True)
                self._streak_start_ts = None
                self._away_active = True
                self.storage.open_mode_session("away", now)
            elif kind in ("return", "present"):
                if not self._away_active:
                    return
                self._away_active = False
                self.storage.close_mode_session("away", now)
                if not self._game_active and self._collection_enabled:
                    self._streak_start_ts = now
                    self._capture_foreground_locked(now)

    # ---------------------------------------------------------------- Win32 钩子生命周期

    def _win_event_callback(self, hWinEventHook, event, hwnd, idObject, idChild, dwEventThread, dwmsEventTime):
        try:
            info = winhook.get_window_info(hwnd)
            if info:
                proc, title = info
                self.on_foreground_change(proc, title)
        except Exception:
            pass

    def _hook_loop(self):
        try:
            if self._hook_stop_event.is_set():
                return
            self._hook_handle = winhook.set_win_event_hook(
                self._win_event_callback,
                winhook.HookEvent.SYSTEM_FOREGROUND,
            )
            with self._lock:
                self._hook_running = True
            winhook.run_message_loop(
                stop_event=self._hook_stop_event,
                ready_event=self._hook_ready_event,
            )
        except Exception as error:
            print(f"[activity-monitor] 前台窗口钩子异常：{error}")
        finally:
            self._hook_ready_event.set()
            if self._hook_handle:
                try:
                    winhook.unhook_win_event(self._hook_handle)
                except Exception:
                    pass
                self._hook_handle = None
            with self._lock:
                self._hook_running = False

    def start(self, *, game_active: bool = False, away_active: bool = False):
        now = self.now()
        with self._lock:
            if game_active:
                if not self._game_active:
                    self._game_active = True
                    self.storage.open_mode_session("game", now)
            else:
                self._game_active = False
                self.storage.close_mode_session("game", now)

            if away_active:
                if not self._away_active:
                    self._away_active = True
                    self.storage.open_mode_session("away", now)
            else:
                self._away_active = False
                self.storage.close_mode_session("away", now)

            if self._collection_enabled and not self._game_active and not self._away_active:
                if self._streak_start_ts is None:
                    self._streak_start_ts = now
                self._capture_foreground_locked(now)

        if not winhook.is_supported():
            print("[activity-monitor] 本机不是 Windows，跳过 Win32 前台窗口钩子")
            return
        with self._lock:
            if self._hook_thread and self._hook_thread.is_alive():
                return
            self._hook_stop_event.clear()
            self._hook_ready_event.clear()
            self._hook_thread = threading.Thread(
                target=self._hook_loop,
                daemon=True,
                name="activity-monitor-hook",
            )
            self._hook_thread.start()

    def stop(self):
        now = self.now()
        self._hook_stop_event.set()
        if winhook.is_supported():
            try:
                winhook.stop_message_loop(
                    stop_event=self._hook_stop_event,
                    ready_event=self._hook_ready_event,
                )
            except Exception:
                pass
            thread = self._hook_thread
            if thread and thread.is_alive():
                thread.join(timeout=2.0)
            self._hook_thread = None
        with self._lock:
            self._flush_focus_locked(now, clear=True)
            self.storage.close_all_open_mode_sessions(now)
            self._game_active = False
            self._away_active = False
            self._streak_start_ts = None
            self._hook_running = False

    # ---------------------------------------------------------------- 实时查询

    def _window_segments_locked(self, since_ts: float, until_ts: float) -> list[dict]:
        rows = self.storage.query_window_events(since_ts, until_ts)
        if self._current_focus is not None:
            start_ts, proc, title = self._current_focus
            if start_ts < until_ts and until_ts > since_ts:
                rows.append({
                    "id": None,
                    "start_ts": start_ts,
                    "end_ts": until_ts,
                    "process_name": proc,
                    "window_title": title,
                })
        return rows

    def get_work_records_snapshot(self, minutes: int = 60, now: float | None = None) -> dict[str, dict[str, float]]:
        """返回 {process_name: {window_title: seconds}}，兼容 ai_voice 的工作总结。"""
        until_ts = self.now() if now is None else float(now)
        since_ts = until_ts - max(1, int(minutes)) * 60.0
        with self._lock:
            segments = self._window_segments_locked(since_ts, until_ts)
        records: dict[str, dict[str, float]] = {}
        for seg in segments:
            dur = _overlap(seg["start_ts"], seg["end_ts"], since_ts, until_ts)
            if dur <= 0:
                continue
            proc = seg["process_name"]
            title = seg["window_title"]
            proc_map = records.setdefault(proc, {})
            proc_map[title] = proc_map.get(title, 0.0) + dur
        return records

    def top_apps(self, minutes: int = 60, limit: int = 10, now: float | None = None) -> dict:
        minutes = max(1, min(1440, int(minutes)))
        limit = max(1, min(50, int(limit)))
        until_ts = self.now() if now is None else float(now)
        since_ts = until_ts - minutes * 60.0
        with self._lock:
            segments = self._window_segments_locked(since_ts, until_ts)

        by_proc: dict[str, dict[str, float]] = {}
        total_active = 0.0
        for seg in segments:
            dur = _overlap(seg["start_ts"], seg["end_ts"], since_ts, until_ts)
            if dur <= 0:
                continue
            total_active += dur
            tmap = by_proc.setdefault(seg["process_name"], {})
            tmap[seg["window_title"]] = tmap.get(seg["window_title"], 0.0) + dur

        ranked = sorted(
            by_proc.items(),
            key=lambda kv: sum(kv[1].values()),
            reverse=True,
        )[:limit]

        apps = []
        for proc, titles in ranked:
            proc_total = sum(titles.values())
            top_titles = sorted(titles.items(), key=lambda x: x[1], reverse=True)[:5]
            apps.append({
                "process": proc,
                "seconds": round(proc_total, 1),
                "titles": [{"title": t, "seconds": round(s, 1)} for t, s in top_titles],
            })

        return {
            "minutes": minutes,
            "since": _fmt_iso(since_ts),
            "until": _fmt_iso(until_ts),
            "totalActiveSeconds": round(total_active, 1),
            "apps": apps,
        }

    def timeline(self, minutes: int = 60, bucket_minutes: int = 5, now: float | None = None) -> dict:
        minutes = max(1, min(1440, int(minutes)))
        bucket_minutes = max(1, min(120, int(bucket_minutes)))
        until_ts = self.now() if now is None else float(now)
        since_ts = until_ts - minutes * 60.0
        step = bucket_minutes * 60.0

        with self._lock:
            segments = self._window_segments_locked(since_ts, until_ts)
            sessions = self.storage.query_mode_sessions(since_ts, until_ts)

        buckets = []
        cursor = since_ts
        while cursor < until_ts - 1e-6:
            b_end = min(until_ts, cursor + step)
            game_sec = 0.0
            away_sec = 0.0
            for sess in sessions:
                s_end = until_ts if sess["end_ts"] is None else float(sess["end_ts"])
                ov = _overlap(float(sess["start_ts"]), s_end, cursor, b_end)
                if ov <= 0:
                    continue
                if sess["mode"] == "game":
                    game_sec += ov
                elif sess["mode"] == "away":
                    away_sec += ov

            proc_totals: dict[str, float] = {}
            proc_titles: dict[str, dict[str, float]] = {}
            active_sec = 0.0
            for seg in segments:
                ov = _overlap(float(seg["start_ts"]), float(seg["end_ts"]), cursor, b_end)
                if ov <= 0:
                    continue
                active_sec += ov
                proc = seg["process_name"]
                title = seg["window_title"]
                proc_totals[proc] = proc_totals.get(proc, 0.0) + ov
                tmap = proc_titles.setdefault(proc, {})
                tmap[title] = tmap.get(title, 0.0) + ov

            if game_sec > 0 and game_sec >= active_sec and game_sec >= away_sec:
                dominant_mode = "game"
            elif away_sec > 0 and away_sec >= active_sec and away_sec > game_sec:
                dominant_mode = "away"
            elif active_sec > 0:
                dominant_mode = "normal"
            else:
                dominant_mode = "idle"

            top_list = []
            for proc, sec in sorted(proc_totals.items(), key=lambda x: x[1], reverse=True)[:3]:
                titles = [
                    t for t, _ in sorted(proc_titles[proc].items(), key=lambda x: x[1], reverse=True)[:2] if t
                ]
                top_list.append({"process": proc, "seconds": round(sec, 1), "titles": titles})

            if dominant_mode == "game":
                summary = f"游戏模式 ({round(game_sec / 60, 1)}m)"
            elif dominant_mode == "away":
                summary = f"离席 ({round(away_sec / 60, 1)}m)"
            elif top_list:
                parts = [f"{item['process']}({round(item['seconds'] / 60, 1)}m)" for item in top_list[:2]]
                summary = "、".join(parts)
            else:
                summary = "无记录"

            buckets.append({
                "start": _fmt_hm(cursor),
                "end": _fmt_hm(b_end),
                "startTs": round(cursor, 1),
                "endTs": round(b_end, 1),
                "mode": dominant_mode,
                "activeSeconds": round(active_sec, 1),
                "gameSeconds": round(game_sec, 1),
                "awaySeconds": round(away_sec, 1),
                "topApps": top_list,
                "summary": summary,
            })
            cursor = b_end

        return {
            "minutes": minutes,
            "bucketMinutes": bucket_minutes,
            "since": _fmt_iso(since_ts),
            "until": _fmt_iso(until_ts),
            "buckets": buckets,
        }

    def status(self, now: float | None = None, assistant_info: dict | None = None) -> dict:
        ts = self.now() if now is None else float(now)
        day_start = _today_start_ts(ts)
        with self._lock:
            current_mode = self.mode
            current_app = None
            if self._current_focus is not None and current_mode == "normal":
                f_start, f_proc, f_title = self._current_focus
                current_app = {
                    "process": f_proc,
                    "title": f_title,
                    "startedAt": _fmt_iso(f_start),
                    "durationSeconds": round(max(0.0, ts - f_start), 1),
                }
            if current_mode == "normal" and self._streak_start_ts is not None:
                streak_sec = max(0.0, ts - self._streak_start_ts)
            else:
                streak_sec = 0.0

            game_rows = self.storage.query_mode_sessions(day_start, ts, mode="game")
            today_segments = self._window_segments_locked(day_start, ts)
            collection_enabled = self._collection_enabled
            monitoring = self.is_monitoring()

        today_game_sessions = []
        today_game_sec = 0.0
        for row in game_rows:
            s_start = max(day_start, float(row["start_ts"]))
            s_end = ts if row["end_ts"] is None else min(ts, float(row["end_ts"]))
            dur = max(0.0, s_end - s_start)
            today_game_sec += dur
            today_game_sessions.append({
                "start": _fmt_iso(row["start_ts"]),
                "end": "" if row["end_ts"] is None else _fmt_iso(row["end_ts"]),
                "durationSeconds": round(dur, 1),
                "active": row["end_ts"] is None,
            })

        today_active_sec = sum(
            _overlap(float(seg["start_ts"]), float(seg["end_ts"]), day_start, ts)
            for seg in today_segments
        )

        return {
            "mode": current_mode,
            "collectionEnabled": collection_enabled,
            "monitoring": monitoring,
            "win32Supported": winhook.is_supported(),
            "currentApp": current_app,
            "activeStreakSeconds": round(streak_sec, 1),
            "todayActiveSeconds": round(today_active_sec, 1),
            "todayGameSeconds": round(today_game_sec, 1),
            "todayGameSessions": today_game_sessions,
            "assistant": dict(assistant_info) if assistant_info else {},
        }
