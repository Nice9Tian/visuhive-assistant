"""AI 记事本：Agent 用 MCP 工具整理分组（列出、新建、改名、删除、移动文件、新建时指定分组），以及「更多」分组的旧名迁移。"""
import json
import os
import tempfile
import unittest
from pathlib import Path
from unittest import mock

import access_control
import core
import extensions
from registry import UserError

ROOT = Path(__file__).resolve().parents[1]


class NotebookAgentGroupsTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        extensions.mount([
            ROOT / "extension" / "mcp" / "extension.ini",
            ROOT / "extension" / "table" / "extension.ini",
        ])
        cls.table = extensions.module("table")
        cls.mcp = extensions.module("mcp")

    def setUp(self):
        self.directory = tempfile.TemporaryDirectory()
        self.environment = mock.patch.dict(os.environ, {"WINAUTO_DATA_DIR": self.directory.name})
        self.environment.start()
        core.host_snapshot_update(pages=[], windows=[], viewport={})
        nb = self.table.notebook
        with nb.lock:
            nb.items, nb.groups, nb.deleted, nb.deleted_groups = [], [], [], []
            nb.builtin_titles = dict(self.table.BUILTIN_GROUP_TITLES)
            nb.sheets.clear()
            nb.docs.clear()
        nb.load_local()
        for item in list(nb.items):
            nb.make(item).load_local()
        nb.save()

    def tearDown(self):
        core.host_snapshot_update(pages=[], windows=[], viewport={})
        self.environment.stop()
        self.directory.cleanup()

    def call(self, name, **arguments):
        return self.mcp.call_tool(name, arguments)

    def groups(self):
        return self.table.notebook.public()["groups"]

    def group_of(self, item_id):
        return next(i["group"] for i in self.table.notebook.public()["items"] if i["id"] == item_id)

    def test_tool_declarations(self):
        tools = {tool["name"]: tool for tool in self.mcp.list_tools()}
        expected = {
            "notebook_groups": "read",
            "notebook_group_create": "write",
            "notebook_group_rename": "write",
            "notebook_group_delete": "write",
            "notebook_move": "write",
        }
        for name, access in expected.items():
            self.assertIn(name, tools)
            self.assertEqual(tools[name]["access"], access, name)
            self.assertEqual(tools[name]["targetPageIds"], ["panel:table"], name)
        self.assertIn("group", tools["notebook_create"]["inputSchema"]["properties"])
        self.assertEqual(tools["notebook_create"]["inputSchema"]["required"], ["kind", "title"])

    def test_agent_organizes_groups_end_to_end(self):
        listing = self.call("notebook_groups")
        self.assertIn("表格（id=sheet，内置）：表格（table）、计划表格（plan）", listing)
        self.assertIn("MD（id=doc，内置）：文档（notebook.md）", listing)
        self.assertIn("更多（id=schedule，内置，固定在最后", listing)

        created = self.call("notebook_group_create", title="工作")
        work = next(g for g in self.groups() if g["title"] == "工作")
        self.assertIn(work["id"], created)
        self.assertEqual([g["id"] for g in self.groups()], ["sheet", "doc", work["id"], "schedule"])

        # 分组可以按名字给，也可以按 id 给
        self.assertIn("移到分组「工作」", self.call("notebook_move", id="table", group="工作"))
        self.assertEqual(self.group_of("table"), work["id"])
        self.call("notebook_move", id="notebook.md", group=work["id"])
        self.assertEqual(self.group_of("notebook.md"), work["id"])

        made = self.call("notebook_create", kind="doc", title="周报", group="工作")
        self.assertIn("分组「工作」", made)
        doc_id = next(i["id"] for i in self.table.notebook.public()["items"] if i["title"] == "周报")
        self.assertEqual(self.group_of(doc_id), work["id"])
        self.assertIn("周报", self.call("notebook_groups"))
        self.assertIn("分组「工作」", self.call("notebook_list"))

        self.assertIn("已改名为「项目」", self.call("notebook_group_rename", group="工作", title="项目"))
        self.assertEqual(next(g for g in self.groups() if g["id"] == work["id"])["title"], "项目")

        deleted = self.call("notebook_group_delete", group="项目")
        self.assertIn("3 项回到默认分组", deleted)
        self.assertNotIn(work["id"], [g["id"] for g in self.groups()])
        self.assertEqual(self.group_of("table"), "sheet")
        self.assertEqual(self.group_of("notebook.md"), "doc")
        self.assertEqual(self.group_of(doc_id), "doc")
        # 删分组不删文件
        self.assertEqual(self.table.notebook.doc(doc_id).text(), "")
        self.assertIn(doc_id, [i["id"] for i in self.table.notebook.public()["items"]])

        # 改动写进清单，重新读出来还在
        saved = json.loads(self.table.notebook.path.read_text(encoding="utf-8"))
        self.assertIn(work["id"], saved["deleted_groups"])

    def test_agent_errors_are_explained(self):
        with self.assertRaisesRegex(UserError, "没有这个分组：不存在.*可选：表格（sheet）"):
            self.call("notebook_move", id="table", group="不存在")
        with self.assertRaisesRegex(UserError, "不能把文件移到这个分组"):
            self.call("notebook_move", id="table", group="更多")
        with self.assertRaisesRegex(UserError, "内置分组不能删除"):
            self.call("notebook_group_delete", group="表格")
        with self.assertRaisesRegex(UserError, "已存在"):
            self.call("notebook_group_create", title="MD")
        with self.assertRaisesRegex(UserError, "没有这个分组"):
            self.call("notebook_create", kind="sheet", title="x", group="更多")

    def test_read_only_notebook_blocks_group_writes(self):
        self.call("notebook_group_create", title="工作")
        access_control.window_permissions_set("panel:table", "read")
        try:
            self.assertIn("工作", self.call("notebook_groups"))
            for name, args in (
                ("notebook_group_create", {"title": "学习"}),
                ("notebook_group_rename", {"group": "工作", "title": "项目"}),
                ("notebook_group_delete", {"group": "工作"}),
                ("notebook_move", {"id": "table", "group": "工作"}),
            ):
                with self.assertRaisesRegex(UserError, "MCP 权限拒绝"):
                    self.mcp.call_tool(name, args)
            self.assertEqual(self.group_of("table"), "sheet")
        finally:
            access_control.window_permissions_set("panel:table", "use")

    def test_more_group_replaces_old_default_title(self):
        nb = self.table.notebook
        legacy = {
            "update_time": "2026-10-01T10:00:00",
            "items": [{"id": "table", "kind": "sheet", "title": "表格", "group": "sheet"}],
            "groups": [
                {"id": "sheet", "title": "表格", "builtin": True},
                {"id": "doc", "title": "笔记", "builtin": True},
                {"id": "schedule", "title": "Agent管理", "builtin": True},
            ],
            "deleted": [],
        }
        nb.path.write_text(json.dumps(legacy, ensure_ascii=False), encoding="utf-8")
        reloaded = self.table.Notebook()
        reloaded.load_local()
        titles = {g["id"]: g["title"] for g in reloaded.public()["groups"]}
        self.assertEqual(titles["schedule"], "更多")
        self.assertEqual(titles["doc"], "笔记")

        # 用户自己改过的名字不动
        legacy["groups"][2]["title"] = "智能体"
        nb.path.write_text(json.dumps(legacy, ensure_ascii=False), encoding="utf-8")
        reloaded = self.table.Notebook()
        reloaded.load_local()
        self.assertEqual({g["id"]: g["title"] for g in reloaded.public()["groups"]}["schedule"], "智能体")


if __name__ == "__main__":
    unittest.main()
