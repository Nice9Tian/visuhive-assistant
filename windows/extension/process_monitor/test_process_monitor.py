import importlib.util
import os
import sys
import types
import unittest
from pathlib import Path


def load_module():
    class FakeMcp:
        def tool(self, *_args, **_kwargs):
            return lambda fn: fn

    fake_extensions = types.ModuleType("extensions")
    fake_extensions.module = lambda _name: FakeMcp()
    fake_registry = types.ModuleType("registry")

    class UserError(Exception):
        pass

    fake_registry.UserError = UserError
    fake_registry.on_startup = lambda fn: fn
    fake_registry.on_shutdown = lambda fn: fn
    fake_registry.states = []
    fake_registry.set_state = lambda **state: fake_registry.states.append(state)
    saved = {name: sys.modules.get(name) for name in ("extensions", "registry")}
    sys.modules.update(extensions=fake_extensions, registry=fake_registry)
    try:
        spec = importlib.util.spec_from_file_location("process_monitor_under_test", Path(__file__).with_name("main.py"))
        module = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(module)
        return module, fake_registry
    finally:
        for name, value in saved.items():
            if value is None:
                sys.modules.pop(name, None)
            else:
                sys.modules[name] = value


class ProcessMonitorTests(unittest.TestCase):
    def setUp(self):
        self.monitor, self.registry = load_module()

    def test_name_normalization_accepts_basename_and_rejects_paths(self):
        self.assertEqual(self.monitor.normalize_process_name(" Notepad "), "notepad.exe")
        self.assertEqual(self.monitor.normalize_process_name("APP.EXE"), "app.exe")
        for value in ("", "C:\\Windows\\notepad.exe", "../app.exe", "."):
            with self.subTest(value=value), self.assertRaises(self.monitor.UserError):
                self.monitor.normalize_process_name(value)

    def test_tracker_baselines_then_emits_exact_start_and_stop_edges(self):
        tracker = self.monitor.ProcessEdgeTracker()
        tracker.set_watched(["alpha.exe"])
        self.assertEqual(tracker.observe([]), [])
        self.assertEqual(tracker.observe(["alpha.exe"]), [("start", "alpha.exe")])
        self.assertEqual(tracker.observe(["alpha.exe"]), [])
        self.assertEqual(tracker.observe([]), [("stop", "alpha.exe")])
        tracker.set_watched(["alpha.exe", "beta.exe"])
        self.assertEqual(tracker.observe(["beta.exe"]), [], "a newly watched running process starts with a baseline, not a false edge")

    def test_owner_watch_filters_callbacks_and_publishes_only_watched_state(self):
        first, second = [], []
        self.monitor.set_watch("first", ["alpha"], lambda edge, state: first.append((edge, state)))
        self.monitor.set_watch("second", ["beta.exe"], lambda edge, state: second.append((edge, state)))
        self.monitor._sample([])
        state, edges = self.monitor._sample(["alpha.exe"])
        self.assertEqual(edges, [("start", "alpha.exe")])
        self.assertEqual(len(first), 1)
        self.assertEqual(second, [])
        self.assertEqual(state, {"alpha.exe": True, "beta.exe": False})
        self.assertEqual(set(self.registry.states[-1]["processMonitor"]["watched"]), {"alpha.exe", "beta.exe"})
        self.monitor.clear_watch("first")
        self.assertEqual(self.monitor.process_watch_list()["processes"], {"beta.exe": False})

    @unittest.skipUnless(os.name == "nt", "Windows Toolhelp integration")
    def test_real_snapshot_returns_executable_basenames(self):
        names = self.monitor._windows_process_names()
        self.assertTrue(names)
        self.assertTrue(all("\\" not in name and "/" not in name for name in names))
        self.assertTrue(any(name.endswith(".exe") for name in names))


if __name__ == "__main__":
    unittest.main()
