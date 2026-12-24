import json
import os
import sys
import tempfile
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
BACKEND = ROOT / "backend"
if str(BACKEND) not in sys.path:
    sys.path.insert(0, str(BACKEND))

import extensions
import paths
import registry
from registry import UserError


class NotebookGroupsTests(unittest.TestCase):
    def setUp(self):
        self._old_user_data = os.environ.get("WINAUTO_DATA_DIR")
        self.temp_dir = tempfile.TemporaryDirectory()
        os.environ["WINAUTO_DATA_DIR"] = self.temp_dir.name
        extensions.mount([
            ROOT / "extension" / "mcp" / "extension.ini",
            ROOT / "extension" / "table" / "extension.ini",
        ])
        self.table_module = extensions.module("table")
        self.nb = self.table_module.notebook
        self._reset_notebook()

    def tearDown(self):
        if self._old_user_data is None:
            os.environ.pop("WINAUTO_DATA_DIR", None)
        else:
            os.environ["WINAUTO_DATA_DIR"] = self._old_user_data
        self.temp_dir.cleanup()

    def _reset_notebook(self):
        with self.nb.lock:
            self.nb.items = []
            self.nb.groups = []
            self.nb.deleted = []
            self.nb.deleted_groups = []
            self.nb.sheets.clear()
            self.nb.docs.clear()
        self.nb.load_local()
        for item in list(self.nb.items):
            obj = self.nb.make(item)
            if hasattr(obj, "load_local"):
                obj.load_local()
                if hasattr(obj, "save_to_file"):
                    obj.save_to_file()
        self.nb.save()

    def test_default_groups_and_persistence_path(self):
        pub = self.table_module.notebook_items()
        groups = pub["groups"]
        self.assertEqual([g["id"] for g in groups], ["sheet", "doc", "schedule"])
        self.assertEqual([g["title"] for g in groups], ["表格", "MD", "更多"])
        self.assertTrue(all(g["builtin"] for g in groups))
        self.assertEqual(groups[-1]["id"], "schedule")

        by_id = {i["id"]: i for i in pub["items"]}
        self.assertEqual(by_id["table"]["group"], "sheet")
        self.assertEqual(by_id["plan"]["group"], "sheet")
        self.assertEqual(by_id["notebook.md"]["group"], "doc")

        expected_manifest = paths.user_file("task", "notebook.json")
        self.assertEqual(self.nb.path, expected_manifest)
        self.assertTrue(expected_manifest.is_file())
        self.assertTrue(str(expected_manifest).startswith(self.temp_dir.name))

    def test_add_rename_delete_custom_group_and_agent_stays_last(self):
        g1 = registry.COMMANDS["notebook_group_add"](title="项目A")
        self.assertTrue(g1["id"].startswith("group_"))
        self.assertEqual(g1["title"], "项目A")
        self.assertFalse(g1["builtin"])

        g2 = self.table_module.notebook_group_add("项目B")
        groups = self.table_module.notebook_items()["groups"]
        self.assertEqual([g["id"] for g in groups], ["sheet", "doc", g1["id"], g2["id"], "schedule"])
        self.assertEqual(groups[-1]["id"], "schedule")

        renamed = registry.COMMANDS["notebook_group_rename"](id=g1["id"], title="项目Alpha")
        self.assertEqual(renamed["title"], "项目Alpha")
        groups = self.table_module.notebook_items()["groups"]
        self.assertEqual(
            [(g["id"], g["title"]) for g in groups],
            [("sheet", "表格"), ("doc", "MD"), (g1["id"], "项目Alpha"), (g2["id"], "项目B"), ("schedule", "更多")],
        )

        # 内置分组可重命名展示名，但内部 id 与顺序不变，Agent 分组仍在最后
        renamed_builtin = self.table_module.notebook_group_rename("schedule", "Agent 中心")
        self.assertEqual(renamed_builtin, {"id": "schedule", "title": "Agent 中心", "builtin": True})
        groups = self.table_module.notebook_items()["groups"]
        self.assertEqual(groups[-1], {"id": "schedule", "title": "Agent 中心", "builtin": True})

        removed = registry.COMMANDS["notebook_group_delete"](id=g1["id"])
        self.assertEqual(removed["id"], g1["id"])
        groups = self.table_module.notebook_items()["groups"]
        self.assertEqual([g["id"] for g in groups], ["sheet", "doc", g2["id"], "schedule"])

    def test_builtin_and_agent_groups_cannot_be_deleted(self):
        for builtin_id in ("schedule", "agent", "sheet", "doc", "hub"):
            with self.subTest(builtin_id=builtin_id):
                with self.assertRaises(UserError):
                    self.table_module.notebook_group_delete(builtin_id)

        groups = self.table_module.notebook_items()["groups"]
        self.assertIn("schedule", [g["id"] for g in groups])
        self.assertEqual(groups[-1]["id"], "schedule")

    def test_move_items_and_delete_group_restores_default_group_without_deleting_files(self):
        custom = self.table_module.notebook_group_add("归档")
        gid = custom["id"]

        sheet_item = self.table_module.notebook_add("sheet", "周报")
        plan_item = self.table_module.notebook_add("plan", "冲刺计划")
        doc_item = self.table_module.notebook_add("doc", "会议纪要")

        self.table_module.table_insert_row(sheet=sheet_item["id"])
        self.table_module.table_set_cell(0, 1, "写单测", sheet=sheet_item["id"])
        self.table_module.table_insert_row(sheet=plan_item["id"])
        self.table_module.table_set_cell(0, 1, "发布版本", sheet=plan_item["id"])
        self.table_module.doc_set("纪要正文内容", doc=doc_item["id"])

        sheet_path = Path(self.nb.sheet(sheet_item["id"]).content_file)
        plan_path = Path(self.nb.sheet(plan_item["id"]).content_file)
        doc_path = Path(self.nb.doc(doc_item["id"]).path)
        self.assertTrue(sheet_path.is_file())
        self.assertTrue(plan_path.is_file())
        self.assertTrue(doc_path.is_file())

        moved_sheet = registry.COMMANDS["notebook_move"](id=sheet_item["id"], group=gid)
        moved_plan = self.table_module.notebook_move(plan_item["id"], gid)
        moved_doc = self.table_module.notebook_move(doc_item["id"], gid)
        self.assertEqual(moved_sheet["group"], gid)
        self.assertEqual(moved_plan["group"], gid)
        self.assertEqual(moved_doc["group"], gid)

        # 删除自定义分组：组内文件回到各自默认分组（sheet/plan -> sheet，doc -> doc），且磁盘文件与内容完好
        self.table_module.notebook_group_delete(gid)
        by_id = {i["id"]: i for i in self.table_module.notebook_items()["items"]}
        self.assertIn(sheet_item["id"], by_id)
        self.assertIn(plan_item["id"], by_id)
        self.assertIn(doc_item["id"], by_id)
        self.assertEqual(by_id[sheet_item["id"]]["group"], "sheet")
        self.assertEqual(by_id[plan_item["id"]]["group"], "sheet")
        self.assertEqual(by_id[doc_item["id"]]["group"], "doc")

        self.assertTrue(sheet_path.is_file())
        self.assertTrue(plan_path.is_file())
        self.assertTrue(doc_path.is_file())
        self.assertEqual(self.table_module.table_get(sheet_item["id"])["rows"][0][1], "写单测")
        self.assertEqual(self.table_module.table_get(plan_item["id"])["rows"][0][1], "发布版本")
        self.assertEqual(self.table_module.doc_get(doc_item["id"])["text"], "纪要正文内容")

    def test_persistence_reload_preserves_groups_and_item_assignments(self):
        g_work = self.table_module.notebook_group_add("工作")
        g_study = self.table_module.notebook_group_add("学习")
        self.table_module.notebook_group_rename("doc", "笔记")

        doc_item = self.table_module.notebook_add("doc", "读书笔记")
        self.table_module.notebook_move("table", g_work["id"])
        self.table_module.notebook_move(doc_item["id"], g_study["id"])

        reloaded = self.table_module.Notebook()
        reloaded.load_local()
        pub = reloaded.public()

        self.assertEqual(
            [(g["id"], g["title"], g["builtin"]) for g in pub["groups"]],
            [
                ("sheet", "表格", True),
                ("doc", "笔记", True),
                (g_work["id"], "工作", False),
                (g_study["id"], "学习", False),
                ("schedule", "更多", True),
            ],
        )
        by_id = {i["id"]: i for i in pub["items"]}
        self.assertEqual(by_id["table"]["group"], g_work["id"])
        self.assertEqual(by_id["plan"]["group"], "sheet")
        self.assertEqual(by_id["notebook.md"]["group"], "doc")
        self.assertEqual(by_id[doc_item["id"]]["group"], g_study["id"])

    def test_legacy_manifest_without_groups_is_compatible(self):
        legacy_data = {
            "update_time": "2026-10-01T10:00:00",
            "items": [
                {"id": "table", "kind": "sheet", "title": "旧表格"},
                {"id": "plan", "kind": "plan", "title": "旧计划"},
                {"id": "notebook.md", "kind": "doc", "title": "旧文档"},
                {"id": "sheet_legacy", "kind": "sheet", "title": "孤儿分组表", "group": "group_missing"},
            ],
            "deleted": [],
        }
        self.nb.path.write_text(json.dumps(legacy_data, ensure_ascii=False), encoding="utf-8")

        reloaded = self.table_module.Notebook()
        reloaded.load_local()
        pub = reloaded.public()

        self.assertEqual([g["id"] for g in pub["groups"]], ["sheet", "doc", "schedule"])
        by_id = {i["id"]: i for i in pub["items"]}
        self.assertEqual(by_id["table"]["group"], "sheet")
        self.assertEqual(by_id["plan"]["group"], "sheet")
        self.assertEqual(by_id["notebook.md"]["group"], "doc")
        self.assertEqual(by_id["sheet_legacy"]["group"], "sheet")

    def test_invalid_inputs_raise_user_error(self):
        g = self.table_module.notebook_group_add("专题")

        # 空分组名
        for empty in ("", "   ", None):
            with self.assertRaises(UserError):
                self.table_module.notebook_group_add(empty)
            with self.assertRaises(UserError):
                self.table_module.notebook_group_rename(g["id"], empty)

        # 重名分组（与自定义分组或内置分组重名）
        for dup in ("专题", "  专题  ", "表格", "MD", "更多"):
            with self.assertRaises(UserError):
                self.table_module.notebook_group_add(dup)
            with self.assertRaises(UserError):
                self.table_module.notebook_group_rename(g["id"], dup)

        # 不存在的分组
        with self.assertRaises(UserError):
            self.table_module.notebook_group_rename("group_not_exist", "新名字")
        with self.assertRaises(UserError):
            self.table_module.notebook_group_delete("group_not_exist")
        with self.assertRaises(UserError):
            self.table_module.notebook_move("table", "group_not_exist")
        with self.assertRaises(UserError):
            self.table_module.notebook_move("table", "")

        # 不能把文件移到 Agent 管理或 Hub
        for forbidden in ("schedule", "agent", "hub"):
            with self.assertRaises(UserError):
                self.table_module.notebook_move("table", forbidden)

        # 不存在的文件项
        with self.assertRaises(UserError):
            self.table_module.notebook_move("sheet_not_exist", g["id"])

    def test_ui_and_panel_contracts(self):
        panel_html = (ROOT / "extension" / "table" / "panel.html").read_text(encoding="utf-8")
        ui_js = (ROOT / "extension" / "table" / "ui.js").read_text(encoding="utf-8")

        self.assertIn('data-action="move"', panel_html)
        self.assertIn('id="notebook-move-menu"', panel_html)
        self.assertIn('id="notebook-group-menu"', panel_html)
        self.assertIn('viewBox="0 0 24 24"', ui_js)
        self.assertIn('fill="currentColor"', ui_js)
        self.assertIn("notebook_group_add", ui_js)
        self.assertIn("notebook_group_rename", ui_js)
        self.assertIn("notebook_group_delete", ui_js)
        self.assertIn("notebook_move", ui_js)


if __name__ == "__main__":
    unittest.main()
