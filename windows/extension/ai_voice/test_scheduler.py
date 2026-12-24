import importlib.util
import json
import sys
import tempfile
import types
import unittest
from datetime import datetime, timedelta
from pathlib import Path


def load_scheduler(process_states=None):
    """process_states 传同一个 dict 表示同一个后台进程（模拟运行中更新重新 import），默认是新进程。"""
    process_states = {} if process_states is None else process_states
    fake_events = types.ModuleType("events")
    fake_events.emitted = []
    fake_events.emit = lambda name, data=None: fake_events.emitted.append((name, data))
    fake_extensions = types.ModuleType("extensions")
    fake_extensions.module = lambda ext: None
    fake_paths = types.ModuleType("paths")
    fake_paths.user_file = lambda name: Path(name)
    fake_registry = types.ModuleType("registry")
    class UserError(Exception):
        pass
    fake_registry.UserError = UserError
    fake_registry.notify = lambda *args, **kwargs: None
    fake_registry.process_state = lambda key, factory=dict: process_states.setdefault(key, factory())
    names = ("events", "extensions", "paths", "registry")
    saved = {name: sys.modules.get(name) for name in names}
    sys.modules.update(events=fake_events, extensions=fake_extensions, paths=fake_paths, registry=fake_registry)
    try:
        spec = importlib.util.spec_from_file_location("scheduler_under_test", Path(__file__).with_name("scheduler.py"))
        module = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(module)
        return module, fake_events
    finally:
        for name, value in saved.items():
            if value is None:
                sys.modules.pop(name, None)
            else:
                sys.modules[name] = value


class FakeAgent:
    def __init__(self):
        self.wakes = []

    def current_chat(self):
        return "chat-1"

    def chat_title(self, chat):
        return "测试对话" if chat else ""

    def wake(self, chat, text):
        self.wakes.append((chat, text))


class SchedulerEventTests(unittest.TestCase):
    def setUp(self):
        self.scheduler, self.events = load_scheduler()
        self.temp = tempfile.TemporaryDirectory()
        self.path = Path(self.temp.name) / "schedules.json"
        self.agent = FakeAgent()
        self.scheduler._file = lambda: self.path
        self.scheduler._agent = lambda: self.agent
        self.scheduler._tasks = []
        self.scheduler._loaded = True

    def tearDown(self):
        self.temp.cleanup()

    def test_presence_once_and_every_event_are_edge_driven(self):
        once = self.scheduler.create(message="回来提醒", trigger="presence_return")
        every = self.scheduler.create(message="每次回来同步", trigger="presence_return", repeat="event")
        self.scheduler._on_presence("away", {"observedAt": "t0", "idleSeconds": 60})
        self.assertEqual(self.agent.wakes, [])

        snapshot = {"observedAt": "t1", "idleSeconds": 0.2}
        self.scheduler._on_presence("return", snapshot)
        self.assertEqual(len(self.agent.wakes), 2)
        tasks = {task["id"]: task for task in self.scheduler.list_tasks()}
        self.assertEqual(tasks[once["id"]]["status"], "done")
        self.assertEqual(tasks[every["id"]]["status"], "pending")
        self.assertIn("用户回归触发", self.agent.wakes[0][1])
        self.assertIn("空闲 0.2 秒", self.agent.wakes[0][1])

        self.scheduler._on_presence("return", {"observedAt": "t2", "idleSeconds": 0})
        self.assertEqual(len(self.agent.wakes), 3, "once 不应重跑，event 应再次触发")
        tasks = {task["id"]: task for task in self.scheduler.list_tasks()}
        self.assertEqual(tasks[every["id"]]["runs"], 2)

    def test_trigger_specific_validation(self):
        with self.assertRaises(self.scheduler.UserError):
            self.scheduler.create(message="缺时间")
        with self.assertRaises(self.scheduler.UserError):
            self.scheduler.create(message="错误重复", trigger="presence_away", repeat="daily")
        with self.assertRaises(self.scheduler.UserError):
            self.scheduler.create(message="未知", trigger="screen_off")
        with self.assertRaises(self.scheduler.UserError):
            self.scheduler.create(message="缺少进程", trigger="process_start")
        with self.assertRaises(self.scheduler.UserError):
            self.scheduler.create(message="路径不允许", trigger="process_stop", process="C:\\Windows\\notepad.exe")

    def test_process_start_and_stop_wake_only_the_exact_process(self):
        started = self.scheduler.create(message="打开后处理", trigger="process_start", process="Demo", repeat="event")
        stopped = self.scheduler.create(message="关闭后处理", trigger="process_stop", process="demo.exe", repeat="event")
        self.assertEqual(started["process"], "demo.exe")
        self.scheduler._on_process("start", {"process": "other.exe", "running": True, "observedAt": "t0"})
        self.assertEqual(self.agent.wakes, [])

        self.scheduler._on_process("start", {"process": "demo.exe", "running": True, "observedAt": "t1"})
        self.assertEqual(len(self.agent.wakes), 1)
        self.assertIn("进程启动触发", self.agent.wakes[0][1])
        self.assertIn("进程 demo.exe 正在运行", self.agent.wakes[0][1])

        self.scheduler._on_process("stop", {"process": "demo.exe", "running": False, "observedAt": "t2"})
        self.assertEqual(len(self.agent.wakes), 2)
        self.assertIn("进程停止触发", self.agent.wakes[1][1])
        self.assertIn("进程 demo.exe 已经停止", self.agent.wakes[1][1])
        current = {item["id"]: item for item in self.scheduler.list_tasks()}
        self.assertEqual(current[started["id"]]["runs"], 1)
        self.assertEqual(current[stopped["id"]]["runs"], 1)
        self.assertEqual(current[started["id"]]["status"], "pending")
        self.assertEqual(current[stopped["id"]]["status"], "pending")

    def test_process_once_is_consumed_by_only_the_first_matching_edge(self):
        task = self.scheduler.create(message="只处理一次", trigger="process_start", process="single.exe")
        snapshot = {"process": "single.exe", "running": True, "observedAt": "t1"}
        self.scheduler._on_process("start", snapshot)
        self.scheduler._on_process("start", {**snapshot, "observedAt": "t2"})
        current = {item["id"]: item for item in self.scheduler.list_tasks()}[task["id"]]
        self.assertEqual(len(self.agent.wakes), 1)
        self.assertEqual(current["runs"], 1)
        self.assertEqual(current["status"], "done")

    def test_pending_process_names_are_synchronized_with_monitor(self):
        calls = []
        monitor = types.SimpleNamespace(
            set_watch=lambda owner, names, callback: calls.append((owner, set(names), callback)),
            clear_watch=lambda owner: None,
        )
        self.scheduler.extensions.module = lambda ext: monitor if ext == "process_monitor" else None
        task = self.scheduler.create(message="观察启动", trigger="process_start", process="Probe")
        self.assertEqual(calls[-1][:2], ("ai_schedule", {"probe.exe"}))
        self.assertIs(calls[-1][2], self.scheduler._on_process)
        self.scheduler.cancel(task["id"])
        self.assertEqual(calls[-1][1], set())

    def test_old_file_migrates_to_time_trigger(self):
        self.scheduler._loaded = False
        self.path.write_text(json.dumps({"tasks": [{
            "id": "old", "at": "2099-01-01 08:00", "repeat": "once", "message": "旧任务",
            "chat": "chat-1", "created": "2026-01-01 00:00", "status": "pending", "runs": 0, "last_run": ""
        }]}), encoding="utf-8")
        tasks = self.scheduler.list_tasks()
        self.assertEqual(tasks[0]["trigger"], "time")
        self.assertEqual(tasks[0]["at"], "2099-01-01 08:00")

    def test_manual_run_does_not_consume_event_subscription(self):
        task = self.scheduler.create(message="离席处理", trigger="presence_away", repeat="event")
        self.scheduler.run_now(task["id"])
        current = {item["id"]: item for item in self.scheduler.list_tasks()}[task["id"]]
        self.assertEqual(current["status"], "pending")
        self.assertEqual(current["runs"], 1)
        self.assertIn("用户点了「立即执行」", self.agent.wakes[0][1])

    def test_start_and_stop_manage_presence_subscription(self):
        callbacks = []
        unsubscribed = []
        presence = types.SimpleNamespace(subscribe=lambda callback: (
            callbacks.append(callback) or (lambda: unsubscribed.append(True))))
        self.scheduler.extensions.module = lambda ext: presence
        self.scheduler.start()
        try:
            self.assertEqual(callbacks, [self.scheduler._on_presence])
            self.assertTrue(self.scheduler._thread.is_alive())
        finally:
            self.scheduler.stop()
        self.assertEqual(unsubscribed, [True])
        self.assertIsNone(self.scheduler._thread)

    def test_startup_event_fires_once_per_running_scheduler(self):
        task = self.scheduler.create(message="读取启动记忆", trigger="startup", repeat="event")
        callbacks = []
        presence = types.SimpleNamespace(subscribe=lambda callback: (callbacks.append(callback) or (lambda: None)))
        self.scheduler.extensions.module = lambda ext: presence
        self.scheduler.start()
        try:
            self.scheduler.start()  # 已在运行时不得重复触发
            self.assertEqual(len(self.agent.wakes), 1)
            current = {item["id"]: item for item in self.scheduler.list_tasks()}[task["id"]]
            self.assertEqual(current["status"], "pending")
            self.assertEqual(current["runs"], 1)
            self.assertIn("程序启动触发", self.agent.wakes[0][1])
            self.assertNotIn("空闲 0 秒", self.agent.wakes[0][1])
        finally:
            self.scheduler.stop()
        self.scheduler.start()
        try:
            self.assertEqual(len(self.agent.wakes), 1, "同一进程 stop/start 不是新的程序启动")
        finally:
            self.scheduler.stop()

    def test_startup_event_not_refired_after_hot_reload(self):
        states = {}
        self.scheduler, self.events = load_scheduler(states)
        self.scheduler._file = lambda: self.path
        self.scheduler._agent = lambda: self.agent   # 不能碰到真的 agent 模块（会读写用户的对话）
        self.scheduler.extensions.module = lambda ext: (
            types.SimpleNamespace(subscribe=lambda callback: (lambda: None)) if ext == "presence"
            else self.agent if ext == "ai_voice" else None)
        self.scheduler.create(message="读取启动记忆", trigger="startup", repeat="event")
        self.scheduler.start()
        self.scheduler.stop()
        fired = len(self.agent.wakes)   # 新文件会先种下默认的启动计划，所以不止一条
        self.assertGreaterEqual(fired, 1)
        self.assertTrue(any("读取启动记忆" in text for _, text in self.agent.wakes))
        # 运行中更新：同一进程里重新 import 一份新模块（模块级变量清零），再启动
        reloaded, _ = load_scheduler(states)
        reloaded._file = lambda: self.path
        reloaded._agent = lambda: self.agent
        reloaded.extensions.module = self.scheduler.extensions.module
        reloaded.start()
        try:
            self.assertEqual(len(self.agent.wakes), fired, "运行中更新重挂不是程序启动，不能再触发启动任务")
        finally:
            reloaded.stop()
        # 新进程（程序重启）照常触发
        fresh, _ = load_scheduler()
        fresh._file = lambda: self.path
        fresh._agent = lambda: self.agent
        fresh.extensions.module = self.scheduler.extensions.module
        fresh.start()
        try:
            self.assertEqual(len(self.agent.wakes), 2 * fired)
        finally:
            fresh.stop()

    def test_default_startup_plan_is_seeded_once_and_editable(self):
        self.scheduler._loaded = False
        self.scheduler._tasks = []
        tasks = self.scheduler.list_tasks()
        startup = next(task for task in tasks if task["trigger"] == "startup")
        self.assertEqual(startup["repeat"], "event")
        self.assertEqual(startup["builtin"], "startup")
        changed = self.scheduler.update(startup["id"], message="读取我修改后的开机记忆")
        self.assertEqual(changed["message"], "读取我修改后的开机记忆")
        self.scheduler.delete(startup["id"])
        self.scheduler._loaded = False
        self.scheduler._tasks = []
        self.scheduler._defaults = {}
        self.assertFalse(any(task["trigger"] == "startup" for task in self.scheduler.list_tasks()))

    def test_every_interval_advances_to_first_future_slot(self):
        task = self.scheduler.create(at="+1m", message="每半小时轮询", repeat="every", every_minutes=30)
        internal = self.scheduler._find(task["id"])
        internal["at"] = (datetime.now() - timedelta(minutes=61)).strftime(self.scheduler.FMT)
        self.scheduler._fire(internal)
        current = {item["id"]: item for item in self.scheduler.list_tasks()}[task["id"]]
        self.assertEqual(current["status"], "pending")
        self.assertEqual(current["runs"], 1)
        self.assertGreater(datetime.strptime(current["at"], self.scheduler.FMT), datetime.now())
        self.assertIn("每隔 30 分钟", self.agent.wakes[0][1])


if __name__ == "__main__":
    unittest.main()
