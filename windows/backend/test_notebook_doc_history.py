"""文档改写前留历史版本（task/history/<id>/）：误删了、被盖掉了都能找回。"""
import os
import tempfile
import unittest
from pathlib import Path
from unittest import mock

import extensions

ROOT = Path(__file__).resolve().parent.parent


class DocHistoryTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        extensions.mount([
            ROOT / "extension" / "mcp" / "extension.ini",
            ROOT / "extension" / "table" / "extension.ini",
        ])
        cls.table = extensions.module("table")

    def setUp(self):
        self.directory = tempfile.TemporaryDirectory()
        self.environment = mock.patch.dict(os.environ, {"WINAUTO_DATA_DIR": self.directory.name})
        self.environment.start()
        self.table.task_dir().mkdir(parents=True, exist_ok=True)
        self.doc = self.table.Doc("doc_hist01", "doc_hist01.md")

    def tearDown(self):
        self.environment.stop()
        self.directory.cleanup()

    def versions(self):
        folder = self.doc.history_dir()
        return [p.read_text(encoding="utf-8") for p in sorted(folder.glob("*.md"))] if folder.exists() else []

    def test_previous_text_is_kept_before_each_change(self):
        self.doc.set("第一版")
        self.doc.set("| a | b |\n| --- | --- |\n| 1 | 2 |")
        self.doc.set("|  |  |\n| --- | --- |\n|  |  |")
        self.assertEqual(self.versions(), ["第一版", "| a | b |\n| --- | --- |\n| 1 | 2 |"])
        self.assertEqual(self.doc.text(), "|  |  |\n| --- | --- |\n|  |  |")

    def test_nothing_kept_for_empty_or_unchanged_text(self):
        self.doc.set("")
        self.doc.set("内容")
        self.doc.set("内容")
        self.assertEqual(self.versions(), [])

    def test_sync_overwrite_is_kept_too(self):
        self.doc.set("本机写的")
        self.doc.replace("别的机器的")
        self.assertEqual(self.versions(), ["本机写的"])

    def test_only_the_newest_versions_are_kept(self):
        with mock.patch.object(self.table, "DOC_HISTORY_KEEP", 3):
            for i in range(6):
                self.doc.set(f"第 {i} 版")
        self.assertEqual(self.versions(), ["第 2 版", "第 3 版", "第 4 版"])


if __name__ == "__main__":
    unittest.main()
