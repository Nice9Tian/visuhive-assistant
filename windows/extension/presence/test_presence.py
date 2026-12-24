import importlib.util
import sys
import types
import unittest
from pathlib import Path


def load_module():
    fake_registry = types.ModuleType("registry")
    class UserError(Exception):
        pass
    fake_registry.UserError = UserError
    fake_registry.on_startup = fake_registry.on_shutdown = lambda fn: fn
    fake_registry.set_state = lambda **changes: None
    fake_paths = types.ModuleType("paths")
    fake_paths.user_file = lambda name: Path(__file__).with_name(name)
    fake_extensions = types.ModuleType("extensions")
    fake_extensions.module = lambda ext: types.SimpleNamespace(tool=lambda *a, **k: (lambda fn: fn))
    saved = {name: sys.modules.get(name) for name in ("registry", "paths", "extensions")}
    sys.modules.update(registry=fake_registry, paths=fake_paths, extensions=fake_extensions)
    try:
        spec = importlib.util.spec_from_file_location("presence_under_test", Path(__file__).with_name("main.py"))
        module = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(module)
        return module
    finally:
        for name, value in saved.items():
            if value is None:
                sys.modules.pop(name, None)
            else:
                sys.modules[name] = value


class PresenceTrackerTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.module = load_module()

    def test_initial_sample_sets_baseline_without_false_transition(self):
        tracker = self.module.PresenceTracker(60)
        snapshot, transition = tracker.observe(5, "2026-09-20T10:00:00")
        self.assertEqual(snapshot["status"], "present")
        self.assertIsNone(transition)

    def test_away_and_return_are_edge_triggered_once(self):
        tracker = self.module.PresenceTracker(60)
        tracker.observe(1, "t0")
        self.assertEqual(tracker.observe(60, "t1")[1], "away")
        self.assertIsNone(tracker.observe(90, "t2")[1])
        snapshot, transition = tracker.observe(0.2, "t3")
        self.assertEqual(transition, "return")
        self.assertTrue(snapshot["present"])
        self.assertEqual(snapshot["changedAt"], "t3")
        self.assertIsNone(tracker.observe(1, "t4")[1])

    def test_threshold_is_bounded(self):
        for value in (29, 86401, "bad"):
            with self.subTest(value=value), self.assertRaises(self.module.UserError):
                self.module.PresenceTracker(value)
        self.assertEqual(self.module.PresenceTracker(300).away_after_seconds, 300)

    def test_runtime_notifies_only_real_edges(self):
        module = self.module
        seen = []
        old_tracker, old_reader = module._tracker, module._windows_idle_seconds
        try:
            module._tracker = module.PresenceTracker(60)
            idle = iter((1, 61, 80, 0.5))
            module._windows_idle_seconds = lambda: next(idle)
            off = module.subscribe(lambda event, snapshot: seen.append((event, snapshot["status"])))
            for _ in range(4):
                module._sample(force_publish=True)
            off()
            self.assertEqual(seen, [("away", "away"), ("return", "present")])
        finally:
            module._tracker, module._windows_idle_seconds = old_tracker, old_reader

    def test_off_windows_reports_unknown_without_polling(self):
        # Ubuntu 开发机：ctypes 没有 windll。启动钩子不起每秒采样的线程，读状态给「未知」而不是抛 AttributeError
        module = self.module
        states = []
        old_supported, old_set_state, old_thread = module._supported, module.set_state, module._thread
        try:
            module._supported = lambda: False
            module.set_state = lambda **changes: states.append(changes)
            module._thread = None
            module.start()
            self.assertIsNone(module._thread)
            self.assertEqual(states[-1]["presence"]["status"], "unknown")
            with self.assertRaises(OSError):
                module._windows_idle_seconds()
            state = module.presence_get()
            self.assertEqual(state["status"], "unknown")
            self.assertIsNone(state["present"])
        finally:
            module._supported, module.set_state, module._thread = old_supported, old_set_state, old_thread


if __name__ == "__main__":
    unittest.main()
