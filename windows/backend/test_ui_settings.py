import unittest
import os
import tempfile
from unittest import mock

import ui
import events


class UiSettingsValidationTests(unittest.TestCase):
    def test_specialized_window_identity_survives_settings_cleaning(self):
        cleaned = ui._clean({
            "sticks": [{
                "id": "chat-alice",
                "exe": r"C:\Program Files\ExampleChat\Chat.exe",
                "title": "ExampleChat",
                "cls": "ExampleChatWindow",
                "label": "alice",
                "released": False,
                "validatorId": "chat_app",
                "stableIdentity": "alice",
                "accountName": "Alice",
                "accountState": "main",
            }]
        })
        stick = cleaned["sticks"][0]
        self.assertEqual(stick["validatorId"], "chat_app")
        self.assertEqual(stick["stableIdentity"], "alice")
        self.assertEqual(stick["accountName"], "Alice")
        self.assertEqual(stick["accountState"], "main")

    def test_window_identity_fields_are_bounded_and_state_is_normalized(self):
        stick = ui._clean({"sticks": [{
            "id": "x",
            "validatorId": " v " * 100,
            "stableIdentity": " i " * 300,
            "accountState": "forged",
        }]})["sticks"][0]
        self.assertLessEqual(len(stick["validatorId"]), 120)
        self.assertLessEqual(len(stick["stableIdentity"]), 400)
        self.assertEqual(stick["accountState"], "unknown")

    def test_empty_window_identity_fields_stay_null(self):
        stick = ui._clean({"sticks": [{"id": "generic"}]})["sticks"][0]
        self.assertIsNone(stick["validatorId"])
        self.assertIsNone(stick["stableIdentity"])
        self.assertEqual(stick["accountState"], "unknown")

    def test_pinned_layout_survives_a_real_settings_reload(self):
        with tempfile.TemporaryDirectory() as directory, mock.patch.dict(
            os.environ, {"WINAUTO_DATA_DIR": directory}
        ):
            expected = {"page:locked": {"x": 73, "y": 41, "w": 321, "h": 187}}
            ui.ui_settings_set(pinned=True, layout=expected)
            saved = ui.ui_settings_get()
            self.assertTrue(saved["pinned"])
            self.assertEqual(saved["layout"], expected)

    def test_notebook_view_set_persists_and_broadcasts(self):
        with tempfile.TemporaryDirectory() as directory, mock.patch.dict(
            os.environ, {"WINAUTO_DATA_DIR": directory}
        ):
            queue = events.subscribe()
            try:
                self.assertEqual(ui.notebook_view_set("notebook.md"), {"id": "notebook.md"})
                self.assertEqual(ui.ui_settings_get()["notebook_view"], "notebook.md")
                message = queue.get(timeout=1)
                self.assertIn('"event": "notebook_view"', message)
                self.assertIn('"id": "notebook.md"', message)
            finally:
                events.unsubscribe(queue)

    def test_theme_change_is_broadcast_to_other_windows(self):
        # 设置窗口和主窗口是两个原生窗口：在一边换皮肤，另一边靠这条事件跟着换
        with tempfile.TemporaryDirectory() as directory, mock.patch.dict(
            os.environ, {"WINAUTO_DATA_DIR": directory}
        ):
            queue = events.subscribe()
            try:
                ui.ui_settings_set(theme="C")
                message = queue.get(timeout=1)
                self.assertIn('"event": "ui_theme"', message)
                self.assertIn('"data": "C"', message)
                ui.ui_settings_set(wallpaper_fps=60)
                self.assertTrue(queue.empty(), "没改皮肤不发 ui_theme")
            finally:
                events.unsubscribe(queue)

    def test_notebook_view_set_rejects_empty_id(self):
        with self.assertRaises(ui.UserError):
            ui.notebook_view_set("  ")

    def test_notebook_collapsed_groups_survive_reload(self):
        with tempfile.TemporaryDirectory() as directory, mock.patch.dict(
            os.environ, {"WINAUTO_DATA_DIR": directory}
        ):
            self.assertEqual(ui.ui_settings_get()["notebook_collapsed"], [], "默认全部展开")
            ui.ui_settings_set(notebook_collapsed=["doc", " group_abc ", "doc", ""])
            self.assertEqual(ui.ui_settings_get()["notebook_collapsed"], ["doc", "group_abc"])

    def test_notebook_collapsed_must_be_a_list(self):
        with self.assertRaises(ui.UserError):
            ui._clean({"notebook_collapsed": "doc"})


if __name__ == "__main__":
    unittest.main()
