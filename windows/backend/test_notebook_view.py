import json
import os
import tempfile
import unittest
from pathlib import Path
from unittest import mock

import events
import extensions
import ui
from registry import UserError


class NotebookViewMcpTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        root = Path(__file__).resolve().parent.parent
        extensions.mount([
            root / "extension" / "mcp" / "extension.ini",
            root / "extension" / "table" / "extension.ini",
        ])
        cls.table = extensions.module("table")
        cls.mcp = extensions.module("mcp")

    def setUp(self):
        self.directory = tempfile.TemporaryDirectory()
        self.environment = mock.patch.dict(os.environ, {"WINAUTO_DATA_DIR": self.directory.name})
        self.environment.start()
        self.table.notebook.load_local()

    def tearDown(self):
        self.environment.stop()
        self.directory.cleanup()

    def test_default_view_is_decided_by_the_notebook_not_the_host(self):
        self.assertEqual(ui.ui_settings_get()["notebook_view"], "", "宿主不替记事本定默认页")
        first = self.table.notebook.public()["items"][0]["id"]
        self.assertEqual(self.table.notebook_current_view()["id"], first, "还没选过时由记事本退到第一项")

    def test_show_persists_and_broadcasts_dynamic_and_agent_views(self):
        queue = events.subscribe()
        try:
            item = self.table.notebook_show("notebook.md")
            self.assertEqual(item["kind"], "doc")
            self.assertEqual(ui.ui_settings_get()["notebook_view"], "notebook.md")
            event = json.loads(queue.get(timeout=1))
            self.assertEqual(event, {"event": "notebook_view", "data": {"id": "notebook.md"}})

            item = self.table.notebook_show("authorized-folders")
            self.assertEqual(item["title"], "授权文件夹")
            self.assertEqual(self.table.notebook_current_view()["id"], "authorized-folders")
        finally:
            events.unsubscribe(queue)

    def test_unknown_view_is_rejected_without_changing_selection(self):
        self.table.notebook_show("table")
        with self.assertRaisesRegex(UserError, "没有这个记事本分页"):
            self.table.notebook_show("missing-view")
        self.assertEqual(ui.ui_settings_get()["notebook_view"], "table")

    def test_mcp_contract_and_call(self):
        tools = {tool["name"]: tool for tool in self.mcp.list_tools()}
        self.assertEqual(tools["notebook_show"]["access"], "use")
        self.assertEqual(tools["notebook_show"]["targetPageIds"], ["panel:table"])
        self.assertEqual(tools["notebook_show"]["inputSchema"]["required"], ["id"])
        self.assertEqual(tools["notebook_current_view"]["access"], "read")
        result = self.mcp.call_tool("notebook_show", {"id": "agent-memory"})
        self.assertIn("Agent 记忆", result)
        self.assertEqual(ui.ui_settings_get()["notebook_view"], "agent-memory")


if __name__ == "__main__":
    unittest.main()
