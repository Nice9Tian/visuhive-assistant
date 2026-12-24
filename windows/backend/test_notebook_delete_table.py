"""默认的「表格」和别的表一样可以删除：开机启动播报读的是 Agent 记忆，不读它。"""
import os
import tempfile
import unittest
from pathlib import Path
from unittest import mock

import extensions


class DeleteDefaultTableTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        root = Path(__file__).resolve().parent.parent
        extensions.mount([
            root / "extension" / "mcp" / "extension.ini",
            root / "extension" / "table" / "extension.ini",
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
        self.table.table = notebook.sheets.get("table")
        self.table.plan = notebook.sheets.get("plan")

    def tearDown(self):
        self.environment.stop()
        self.directory.cleanup()

    def test_default_table_can_be_deleted_and_stays_deleted(self):
        notebook = self.table.notebook
        self.assertIsNotNone(self.table.table)
        self.table.table.save_to_file()
        content = Path(self.table.table.content_file)
        self.assertTrue(content.exists())

        removed = self.table.notebook_delete("table")

        self.assertEqual(removed["id"], "table")
        self.assertNotIn("table", [item["id"] for item in notebook.public()["items"]])
        self.assertIn("table", notebook.deleted, "删掉的表要记墓碑，别的机器同步时不会再认领回来")
        self.assertIsNone(self.table.table, "讲述拿到的是 None，照常讲、只是没有表格数据")
        self.assertFalse(content.exists())
        self.assertTrue(Path(str(content) + ".bak").exists(), "删除前留一份 .bak")

        # 重启：从磁盘读回清单，不能把「表格」补回来
        notebook.sheets.clear()
        notebook.load_local()
        self.assertNotIn("table", [item["id"] for item in notebook.items])
        self.assertIsNone(notebook.sheets.get("table"))

    def test_current_view_falls_back_when_the_remembered_table_is_gone(self):
        self.table.notebook_show("table")
        self.table.notebook_delete("table")
        view = self.table.notebook_current_view()
        self.assertNotEqual(view["id"], "table")
        self.assertIn(view["id"], [item["id"] for item in self.table.notebook.public()["items"]] + ["schedule"])


if __name__ == "__main__":
    unittest.main()
