"""activity_monitor 扩展单元测试。

覆盖：
- SQLite 存储（window_events / mode_sessions / assistant_board / assistant_notes）
- 实时统计精度（长时间停留在单个窗口不切换也能准确计入）
- 5 / 10 / 20 / 60 分钟时间线分桶与 game / away / normal / idle 模式判定
- game_mode 可选订阅（缺失时静默降级、挂载时自动联动）与 presence 离席/回归联动
- main.py 系统提示词（含完整 Board 与仅目录的 Notes）、snooze、assistant_tell、决策回调、启动自动排程与 MCP 工具
"""
from __future__ import annotations

import importlib
import sys
import tempfile
import types
import unittest
from pathlib import Path
from unittest import mock

HERE = Path(__file__).resolve().parent
ROOT = HERE.parents[1]
if str(HERE) not in sys.path:
    sys.path.insert(0, str(HERE))
if str(ROOT / "backend") not in sys.path:
    sys.path.insert(0, str(ROOT / "backend"))

from activity_storage import ActivityStorage  # noqa: E402
from activity_engine import ActivityMonitor  # noqa: E402
import activity_win32_hook  # noqa: E402


class FakeClock:
    def __init__(self, start: float = 1_760_000_000.0):
        self.t = float(start)

    def __call__(self) -> float:
        return self.t

    def advance(self, seconds: float):
        self.t += float(seconds)


class StorageTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.db_path = Path(self.tmp.name) / "activity_monitor.db"
        self.storage = ActivityStorage(self.db_path)

    def tearDown(self):
        self.storage.close()
        self.tmp.cleanup()

    def test_window_events_and_mode_sessions(self):
        self.assertIsNone(self.storage.record_window_event(100, 100, "code.exe", "empty"))
        row_id = self.storage.record_window_event(100, 220, "code.exe", "main.py")
        self.assertIsNotNone(row_id)
        rows = self.storage.query_window_events(150, 250)
        self.assertEqual(len(rows), 1)
        self.assertEqual(rows[0]["process_name"], "code.exe")

        self.storage.open_mode_session("game", 300, meta="eldenring")
        open_sessions = self.storage.get_open_mode_sessions()
        self.assertEqual(len(open_sessions), 1)
        self.assertEqual(open_sessions[0]["mode"], "game")
        closed = self.storage.close_mode_session("game", 600)
        self.assertEqual(closed, 1)
        self.assertEqual(self.storage.get_open_mode_sessions(), [])
        queried = self.storage.query_mode_sessions(0, 1000, mode="game")
        self.assertEqual(len(queried), 1)
        self.assertEqual(queried[0]["end_ts"], 600.0)

    def test_board_and_notes_crud(self):
        self.assertEqual(self.storage.board_read()["content"], "")
        updated = self.storage.board_update("上次提醒：10:00", updated_at=1234.0)
        self.assertEqual(updated["content"], "上次提醒：10:00")
        self.assertEqual(self.storage.board_read()["updated_at"], 1234.0)

        n1 = self.storage.note_write("作息习惯", "晚上 11 点后不打扰", "完整正文：用户习惯晚上 11 点后不再提醒。", updated_at=2000.0)
        self.assertTrue(n1["id"])
        listing = self.storage.note_list()
        self.assertEqual(len(listing), 1)
        self.assertEqual(listing[0]["title"], "作息习惯")
        self.assertNotIn("content", listing[0])

        full = self.storage.note_read(n1["id"])
        self.assertIn("完整正文", full["content"])

        # 更新已有笔记
        n1_updated = self.storage.note_write("作息习惯", "23:30 后不打扰", "更新后的正文", note_id=n1["id"], updated_at=2100.0)
        self.assertEqual(n1_updated["id"], n1["id"])
        self.assertEqual(self.storage.note_read(n1["id"])["summary"], "23:30 后不打扰")

        self.assertTrue(self.storage.note_delete(n1["id"]))
        self.assertFalse(self.storage.note_delete(n1["id"]))
        self.assertIsNone(self.storage.note_read(n1["id"]))


class MonitorEngineTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.storage = ActivityStorage(Path(self.tmp.name) / "activity_monitor.db")
        # 固定到一个本地整点，避免跨午夜影响 todayActiveSeconds
        self.clock = FakeClock(1_760_000_400.0)
        self.mon = ActivityMonitor(self.storage, clock=self.clock, foreground_sampler=lambda: None)

    def tearDown(self):
        self.mon.stop()
        self.storage.close()
        self.tmp.cleanup()

    def test_realtime_single_window_45_minutes_without_switch(self):
        self.mon.on_foreground_change("Code.exe", "Win_Auto - storage.py")
        self.clock.advance(45 * 60)

        st = self.mon.status()
        self.assertEqual(st["mode"], "normal")
        self.assertEqual(st["currentApp"]["process"], "Code.exe")
        self.assertAlmostEqual(st["currentApp"]["durationSeconds"], 2700.0, places=1)
        self.assertAlmostEqual(st["activeStreakSeconds"], 2700.0, places=1)
        self.assertAlmostEqual(st["todayActiveSeconds"], 2700.0, places=1)

        top = self.mon.top_apps(minutes=60)
        self.assertEqual(len(top["apps"]), 1)
        self.assertEqual(top["apps"][0]["process"], "Code.exe")
        self.assertAlmostEqual(top["apps"][0]["seconds"], 2700.0, places=1)

        snap = self.mon.get_work_records_snapshot(minutes=60)
        self.assertAlmostEqual(snap["Code.exe"]["Win_Auto - storage.py"], 2700.0, places=1)

    def test_game_mode_pauses_recording_and_records_session(self):
        self.mon.on_foreground_change("Code.exe", "monitor.py")
        self.clock.advance(600)

        self.mon.on_game_mode_change(True)
        self.assertEqual(self.mon.mode, "game")
        # 游戏模式中切换前台窗口不应被写入 window_events
        self.mon.on_foreground_change("eldenring.exe", "ELDEN RING")
        self.clock.advance(1200)

        st_game = self.mon.status()
        self.assertEqual(st_game["mode"], "game")
        self.assertIsNone(st_game["currentApp"])
        self.assertEqual(st_game["activeStreakSeconds"], 0.0)
        self.assertEqual(len(st_game["todayGameSessions"]), 1)
        self.assertTrue(st_game["todayGameSessions"][0]["active"])
        self.assertAlmostEqual(st_game["todayGameSeconds"], 1200.0, places=1)

        # 退出游戏模式后恢复正常采集
        self.mon.on_game_mode_change(False)
        self.assertEqual(self.mon.mode, "normal")
        self.mon.on_foreground_change("chrome.exe", "GitHub")
        self.clock.advance(300)

        top = self.mon.top_apps(minutes=60)
        procs = {a["process"]: a["seconds"] for a in top["apps"]}
        self.assertAlmostEqual(procs["Code.exe"], 600.0, places=1)
        self.assertAlmostEqual(procs["chrome.exe"], 300.0, places=1)
        self.assertNotIn("eldenring.exe", procs)

        st_after = self.mon.status()
        self.assertFalse(st_after["todayGameSessions"][0]["active"])
        self.assertAlmostEqual(st_after["activeStreakSeconds"], 300.0, places=1)

    def test_away_pauses_and_resumes_streak(self):
        self.mon.on_foreground_change("Code.exe", "main.py")
        self.clock.advance(900)
        self.mon.on_presence_change("away")
        self.assertEqual(self.mon.mode, "away")
        self.mon.on_foreground_change("explorer.exe", "Desktop")
        self.clock.advance(600)
        self.assertEqual(self.mon.status()["activeStreakSeconds"], 0.0)

        self.mon.on_presence_change("return")
        self.assertEqual(self.mon.mode, "normal")
        self.mon.on_foreground_change("Code.exe", "main.py")
        self.clock.advance(120)
        self.assertAlmostEqual(self.mon.status()["activeStreakSeconds"], 120.0, places=1)

        top = self.mon.top_apps(minutes=60)
        procs = {a["process"]: a["seconds"] for a in top["apps"]}
        self.assertAlmostEqual(procs["Code.exe"], 1020.0, places=1)
        self.assertNotIn("explorer.exe", procs)

    def test_timeline_bucketing_5_10_20_60(self):
        # 0-20m: Code.exe, 20-40m: game mode, 40-50m: away, 50-60m: chrome.exe
        self.mon.on_foreground_change("Code.exe", "work")
        self.clock.advance(20 * 60)
        self.mon.on_game_mode_change(True)
        self.clock.advance(20 * 60)
        self.mon.on_game_mode_change(False)
        self.mon.on_presence_change("away")
        self.clock.advance(10 * 60)
        self.mon.on_presence_change("return")
        self.mon.on_foreground_change("chrome.exe", "docs")
        self.clock.advance(10 * 60)

        for bucket_min, expected_count in ((5, 12), (10, 6), (20, 3), (60, 1)):
            tl = self.mon.timeline(minutes=60, bucket_minutes=bucket_min)
            self.assertEqual(len(tl["buckets"]), expected_count)

        tl10 = self.mon.timeline(minutes=60, bucket_minutes=10)["buckets"]
        self.assertEqual([b["mode"] for b in tl10], ["normal", "normal", "game", "game", "away", "normal"])
        self.assertEqual(tl10[0]["topApps"][0]["process"], "Code.exe")
        self.assertEqual(tl10[5]["topApps"][0]["process"], "chrome.exe")

    def test_shutdown_and_crash_restart_clean_up_open_mode_sessions(self):
        # 1. 正常 stop() 时关闭未结束的 mode_sessions 并复位内部状态
        self.mon.on_game_mode_change(True)
        self.clock.advance(600)
        self.assertEqual(len(self.storage.get_open_mode_sessions()), 1)
        self.mon.stop()
        self.assertEqual(self.storage.get_open_mode_sessions(), [])
        self.assertEqual(self.mon.mode, "normal")

        # 2. 模拟上次异常崩溃遗留未关闭的 game / away 行，重启进入正常模式时应自动收口
        self.storage.open_mode_session("game", self.clock() - 300)
        self.storage.open_mode_session("away", self.clock() - 120)
        self.assertEqual(len(self.storage.get_open_mode_sessions()), 2)

        mon2 = ActivityMonitor(self.storage, clock=self.clock, foreground_sampler=lambda: None)
        mon2.start(game_active=False, away_active=False)
        try:
            self.assertEqual(self.storage.get_open_mode_sessions(), [])
            st = mon2.status()
            self.assertEqual(st["mode"], "normal")
            self.assertTrue(all(not s["active"] for s in st["todayGameSessions"]))
        finally:
            mon2.stop()

    def test_win32_hook_stop_before_loop_does_not_leak(self):
        # 模拟 Windows 钩子线程：stop() 在消息循环真正进入前就被触发时应快速退出且释放钩子
        hook_installed = []
        hook_unhooked = []
        loop_calls = []

        def fake_set_hook(cb, event):
            hook_installed.append(event)
            return 42

        def fake_unhook(handle):
            hook_unhooked.append(handle)

        def fake_run_loop(stop_event=None, ready_event=None):
            loop_calls.append((stop_event is not None, ready_event is not None))
            if ready_event is not None:
                ready_event.set()
            if stop_event is not None:
                stop_event.wait(timeout=1.0)

        def fake_stop_loop(stop_event=None, ready_event=None, timeout=1.0):
            if stop_event is not None:
                stop_event.set()
            if ready_event is not None:
                ready_event.wait(timeout=0.5)

        with mock.patch.object(activity_win32_hook, "is_supported", return_value=True), \
             mock.patch.object(activity_win32_hook, "set_win_event_hook", side_effect=fake_set_hook), \
             mock.patch.object(activity_win32_hook, "unhook_win_event", side_effect=fake_unhook), \
             mock.patch.object(activity_win32_hook, "run_message_loop", side_effect=fake_run_loop), \
             mock.patch.object(activity_win32_hook, "stop_message_loop", side_effect=fake_stop_loop):
            mon = ActivityMonitor(self.storage, clock=self.clock, foreground_sampler=lambda: None)
            mon.start()
            mon.stop()
            self.assertIsNone(mon._hook_thread)
            self.assertFalse(mon._hook_running)
            self.assertEqual(len(hook_installed), len(hook_unhooked))
            if loop_calls:
                self.assertEqual(loop_calls[0], (True, True))


class MainIntegrationTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.data_dir = Path(self.tmp.name)
        self.patch_user_file = mock.patch("paths.user_file", side_effect=lambda name: self.data_dir / name)
        self.patch_user_file.start()

        # 准备假 ai_voice / game_mode / presence / mcp 模块
        self.wake_calls = []
        self.fixed_chat_calls = []
        self.schedules = []

        self.fake_scheduler = types.SimpleNamespace(
            list_tasks=lambda: list(self.schedules),
            create=self._fake_schedule_create,
            cancel=self._fake_schedule_cancel,
        )
        self.fake_ai_voice = types.SimpleNamespace(
            scheduler=self.fake_scheduler,
            ensure_fixed_chat=lambda *a, **kw: self.fixed_chat_calls.append((a, kw)),
            wake=lambda chat_id, text, **kw: self.wake_calls.append((chat_id, text, kw)),
            ai_chat_open=lambda cid: {"id": cid, "opened": True},
        )
        self.registered_tools = {}
        self.fake_mcp = types.SimpleNamespace(tool=self._fake_mcp_tool)
        self.game_subs = []
        self.fake_game_mode = types.SimpleNamespace(
            is_active=lambda: False,
            subscribe=lambda fn: (self.game_subs.append(fn), lambda: self.game_subs.remove(fn) if fn in self.game_subs else None)[1],
        )
        self.presence_subs = []
        self.fake_presence = types.SimpleNamespace(
            presence_get=lambda: {"status": "present"},
            subscribe=lambda fn: (self.presence_subs.append(fn), lambda: self.presence_subs.remove(fn) if fn in self.presence_subs else None)[1],
        )

        self.fake_modules = {
            "mcp": self.fake_mcp,
            "ai_voice": self.fake_ai_voice,
            "game_mode": self.fake_game_mode,
            "presence": self.fake_presence,
        }
        from registry import UserError as _UserError

        def _fake_module(name):
            if name not in self.fake_modules:
                raise _UserError(f"扩展 {name} 没有加载")
            return self.fake_modules[name]

        self.patch_ext = mock.patch("extensions.module", side_effect=_fake_module)
        self.patch_ext.start()

        # 重新加载 activity_monitor/main.py（按路径加载，避免与其他扩展的 main.py 冲突）
        import importlib.util
        spec = importlib.util.spec_from_file_location("activity_monitor_main_test", HERE / "main.py")
        am_main = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(am_main)
        self.am = am_main
        self.am.stop()

    def tearDown(self):
        self.am.stop()
        self.patch_ext.stop()
        self.patch_user_file.stop()
        self.tmp.cleanup()

    def _fake_schedule_create(self, **kw):
        tid = f"sched-{len(self.schedules) + 1}"
        task = {"id": tid, "status": "pending", **kw}
        self.schedules.append(task)
        return task

    def _fake_schedule_cancel(self, tid):
        for t in self.schedules:
            if t["id"] == tid:
                t["status"] = "cancelled"
                return t
        return None

    def _fake_mcp_tool(self, name, description, parameters=None, required=None, **kw):
        def decorator(fn):
            self.registered_tools[name] = {"fn": fn, "kw": kw}
            return fn
        return decorator

    def test_mcp_tools_registered_and_contract(self):
        expected = {
            "activity_status", "activity_timeline", "activity_top",
            "activity_board_read", "activity_board_update",
            "activity_note_list", "activity_note_read", "activity_note_write", "activity_note_delete",
            "activity_snooze", "activity_assistant_tell", "activity_settings_set",
        }
        self.assertTrue(expected.issubset(self.registered_tools.keys()))
        self.assertEqual(self.registered_tools["activity_status"]["kw"]["component"], "ActivityMonitor")
        self.assertEqual(self.registered_tools["activity_status"]["kw"]["method"], "be_read")
        self.assertEqual(self.registered_tools["activity_status"]["kw"]["access"], "read")
        # 跨扩展写/用工具必须声明 targets 以受只读 Tag 门阀保护
        self.assertEqual(self.registered_tools["activity_snooze"]["kw"].get("targets"), ["panel:table"])
        self.assertEqual(self.registered_tools["activity_settings_set"]["kw"].get("targets"), ["panel:table"])
        self.assertEqual(self.registered_tools["activity_assistant_tell"]["kw"].get("targets"), ["panel:ai_voice"])

    def test_fixed_chat_registered_at_module_load_before_startup(self):
        # 即使尚未调用 start()（早于 ai_voice 的 @on_startup 调度器），固定助手也已在模块加载期注册
        self.assertEqual(len(self.fixed_chat_calls), 1)
        args, kw = self.fixed_chat_calls[0]
        self.assertEqual(args, ("activity_assistant", "时间与活动助手"))
        self.assertTrue(kw["fresh_on_wake"])
        self.assertTrue(kw["silent_on_wake"])
        self.assertTrue(callable(kw["system_provider"]))

    def test_startup_registers_fixed_chat_and_initial_schedule(self):
        self.am.start()
        self.assertGreaterEqual(len(self.fixed_chat_calls), 1)
        args, kw = self.fixed_chat_calls[-1]
        self.assertEqual(args, ("activity_assistant", "时间与活动助手"))
        self.assertTrue(kw["fresh_on_wake"])
        self.assertTrue(kw["silent_on_wake"])
        self.assertTrue(callable(kw["system_provider"]))

        self.assertEqual(len(self.schedules), 1)
        self.assertEqual(self.schedules[0]["chat"], "activity_assistant")
        self.assertEqual(self.schedules[0]["at"], "+40m")

    def test_system_prompt_contains_full_board_and_notes_directory_only(self):
        self.am.activity_board_set("今日已完成 2 个专注块，上次提醒 14:20")
        self.am.activity_note_write("用户作息", "晚间偏好摘要", "这是非常详细的私密正文SECRET_BODY")

        prompt = self.am.build_assistant_system_prompt()
        self.assertIn("今日已完成 2 个专注块，上次提醒 14:20", prompt)
        self.assertIn("用户作息", prompt)
        self.assertIn("晚间偏好摘要", prompt)
        self.assertNotIn("SECRET_BODY", prompt)

    def test_snooze_and_assistant_tell(self):
        self.am.start()
        res = self.am.activity_snooze(minutes=60, reason="正在开会")
        self.assertTrue(res["snoozed"])
        self.assertEqual(res["minutes"], 60)

        # 旧计划被取消，新计划为 +60m
        self.assertEqual(self.schedules[0]["status"], "cancelled")
        self.assertEqual(self.schedules[-1]["status"], "pending")
        self.assertEqual(self.schedules[-1]["at"], "+60m")

        board = self.am.activity_board_get()["content"]
        self.assertIn("暂缓提醒 60 分钟", board)
        self.assertIn("正在开会", board)

        tell = self.am.activity_assistant_tell("用户说 60 分钟后再提醒")
        self.assertTrue(tell["relayed"])
        self.assertEqual(len(self.wake_calls), 1)
        self.assertEqual(self.wake_calls[0][0], "activity_assistant")
        self.assertEqual(self.wake_calls[0][2], {"silent": True, "fresh_context": True})

    def test_decision_resolved_callback_wakes_only_matching_agent(self):
        self.am._on_decision_resolved({
            "requestId": "req-other",
            "agentName": "别的助手",
            "prompt": "忽略我",
            "options": [{"id": "a", "label": "A"}],
            "selectedOptionId": "a",
        })
        self.assertEqual(self.wake_calls, [])

        self.am._on_decision_resolved({
            "requestId": "req-1",
            "agentName": "时间与活动助手",
            "prompt": "已经连续写代码 45 分钟了，要休息一下吗？",
            "options": [
                {"id": "rest_10", "label": "休息 10 分钟"},
                {"id": "snooze_30", "label": "30 分钟后再提醒"},
            ],
            "selectedOptionId": "snooze_30",
        })
        self.assertEqual(len(self.wake_calls), 1)
        chat_id, text, kw = self.wake_calls[0]
        self.assertEqual(chat_id, "activity_assistant")
        self.assertIn("30 分钟后再提醒", text)
        self.assertEqual(kw, {"silent": True, "fresh_context": True})

    def test_start_without_game_mode_is_clean_and_silent(self):
        self.fake_modules.pop("game_mode", None)
        with mock.patch("builtins.print") as mock_print:
            self.am.start()
        self.assertIsNone(self.am._unsub_game)
        self.assertEqual(self.am.activity_status()["mode"], "normal")
        printed = "\n".join(" ".join(str(a) for a in call.args) for call in mock_print.call_args_list)
        self.assertNotIn("订阅 game_mode 失败", printed)

    def test_start_with_game_mode_subscribes_and_reads_initial_state(self):
        self.fake_game_mode.is_active = lambda: True
        self.am.start()
        self.assertIsNotNone(self.am._unsub_game)
        self.assertEqual(len(self.game_subs), 1)
        self.assertEqual(self.am.activity_status()["mode"], "game")
        # 订阅回调触发退出游戏模式
        self.game_subs[0](False, {"active": False})
        self.assertEqual(self.am.activity_status()["mode"], "normal")


if __name__ == "__main__":
    unittest.main()
