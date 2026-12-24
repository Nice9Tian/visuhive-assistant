"""表格不再「写时间就放音乐」：改含冒号的格子不排计时器，记事本不依赖音乐扩展（到点做事统一用计划任务表达式）。"""
import inspect
import os
import tempfile
import threading
import unittest
from pathlib import Path
from unittest import mock

import extensions


class NotebookNoTimerTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.root = Path(__file__).resolve().parent.parent
        extensions.mount([
            cls.root / "extension" / "mcp" / "extension.ini",
            cls.root / "extension" / "table" / "extension.ini",
        ])
        cls.table = extensions.module("table")

    def setUp(self):
        self.directory = tempfile.TemporaryDirectory()
        self.environment = mock.patch.dict(os.environ, {"WINAUTO_DATA_DIR": self.directory.name})
        self.environment.start()
        notebook = self.table.notebook
        notebook.sheets.clear()
        notebook.docs.clear()
        notebook.load_local()
        for item in list(notebook.items):
            notebook.make(item).load_local()

    def tearDown(self):
        self.environment.stop()
        self.directory.cleanup()

    def test_cell_with_time_does_not_schedule_a_timer(self):
        sheet = self.table.notebook.sheets["table"]
        if not sheet.rows:
            sheet.insert_row(0)
        with mock.patch.object(threading, "Timer") as timer, mock.patch.object(extensions, "module",
                                                                                 wraps=extensions.module) as module:
            sheet.set_cell(0, 0, "18:30")
            sheet.set_cell(0, 1, "2099-01-01 08:00")
        timer.assert_not_called()
        self.assertNotIn(mock.call("music"), module.call_args_list, "记事本不再去找音乐扩展")
        self.assertEqual(sheet.rows[0][0], "18:30")

    def test_legacy_hook_is_gone(self):
        self.assertFalse(hasattr(self.table, "hook_man"))
        self.assertNotIn("hook", inspect.signature(self.table.TaskTable).parameters)
        self.assertFalse((self.root / "extension" / "table" / "timer_reminder.py").exists())
        source = (self.root / "extension" / "table" / "main.py").read_text(encoding="utf-8")
        self.assertNotIn('module("music")', source)
        self.assertNotIn("timer_reminder", source)


if __name__ == "__main__":
    unittest.main()
