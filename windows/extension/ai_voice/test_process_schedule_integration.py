"""Real Windows process edge -> schedule -> Agent wake integration test.

The probe is a uniquely named copy of Windows ping.exe created in a temporary
directory.  The test only starts and, on failure, stops that child process.
"""
import importlib.util
import os
import shutil
import subprocess
import sys
import tempfile
import time
import types
import unittest
import uuid
from pathlib import Path


class FakeMcp:
    def tool(self, *_args, **_kwargs):
        return lambda fn: fn


class FakeAgent:
    def __init__(self):
        self.wakes = []

    def current_chat(self):
        return "process-test-chat"

    def chat_title(self, _chat):
        return "进程测试"

    def wake(self, chat, text):
        self.wakes.append((chat, text))


def load_pair(schedule_file):
    root = Path(__file__).resolve().parents[2]
    fake_events = types.ModuleType("events")
    fake_events.emit = lambda *_args, **_kwargs: None
    fake_paths = types.ModuleType("paths")
    fake_paths.user_file = lambda _name: schedule_file
    fake_registry = types.ModuleType("registry")

    class UserError(Exception):
        pass

    fake_registry.UserError = UserError
    fake_registry.notify = lambda *_args, **_kwargs: None
    fake_registry.on_startup = lambda fn: fn
    fake_registry.on_shutdown = lambda fn: fn
    fake_registry.set_state = lambda **_state: None
    fake_extensions = types.ModuleType("extensions")
    modules = {"mcp": FakeMcp()}
    fake_extensions.module = lambda name: modules[name]
    names = ("events", "paths", "registry", "extensions")
    saved = {name: sys.modules.get(name) for name in names}
    sys.modules.update(events=fake_events, paths=fake_paths, registry=fake_registry, extensions=fake_extensions)
    try:
        monitor_spec = importlib.util.spec_from_file_location(
            "process_monitor_integration", root / "extension/process_monitor/main.py")
        monitor = importlib.util.module_from_spec(monitor_spec)
        monitor_spec.loader.exec_module(monitor)
        modules["process_monitor"] = monitor
        scheduler_spec = importlib.util.spec_from_file_location(
            "scheduler_process_integration", Path(__file__).with_name("scheduler.py"))
        scheduler = importlib.util.module_from_spec(scheduler_spec)
        scheduler_spec.loader.exec_module(scheduler)
        return monitor, scheduler
    finally:
        for name, value in saved.items():
            if value is None:
                sys.modules.pop(name, None)
            else:
                sys.modules[name] = value


def wait_until(predicate, timeout=6):
    deadline = time.monotonic() + timeout
    while time.monotonic() < deadline:
        if predicate():
            return True
        time.sleep(0.03)
    return False


@unittest.skipUnless(os.name == "nt", "Windows process integration")
class ProcessScheduleIntegrationTests(unittest.TestCase):
    def test_unique_process_start_and_stop_wake_the_owning_agent(self):
        with tempfile.TemporaryDirectory() as folder:
            temp = Path(folder)
            monitor, scheduler = load_pair(temp / "schedules.json")
            agent = FakeAgent()
            scheduler._agent = lambda: agent
            scheduler._loaded = True
            scheduler._tasks = []
            monitor.POLL_SECONDS = 0.05
            name = f"winauto-process-probe-{uuid.uuid4().hex[:8]}.exe"
            probe = temp / name
            shutil.copy2(Path(os.environ.get("SystemRoot", r"C:\Windows")) / "System32/ping.exe", probe)
            scheduler.create(message="启动已观测", trigger="process_start", process=name, repeat="event")
            scheduler.create(message="停止已观测", trigger="process_stop", process=name, repeat="event")
            child = None
            monitor.start()
            try:
                self.assertTrue(wait_until(
                    lambda: monitor.process_watch_list()["processes"].get(name) is False),
                    "monitor did not establish the stopped baseline")
                child = subprocess.Popen(
                    [str(probe), "-n", "2", "127.0.0.1"],
                    stdout=subprocess.DEVNULL,
                    stderr=subprocess.DEVNULL,
                    creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0),
                )
                self.assertTrue(wait_until(lambda: len(agent.wakes) >= 1), "start edge did not wake the agent")
                child.wait(timeout=5)
                self.assertTrue(wait_until(lambda: len(agent.wakes) >= 2), "stop edge did not wake the agent")
            finally:
                if child and child.poll() is None:
                    child.kill()
                    child.wait(timeout=3)
                monitor.stop()
            self.assertEqual(len(agent.wakes), 2)
            self.assertIn("进程启动触发", agent.wakes[0][1])
            self.assertIn(f"进程 {name} 正在运行", agent.wakes[0][1])
            self.assertIn("进程停止触发", agent.wakes[1][1])
            self.assertIn(f"进程 {name} 已经停止", agent.wakes[1][1])


if __name__ == "__main__":
    unittest.main()
