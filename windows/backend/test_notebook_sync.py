"""AI 记事本接上同步引擎（Issue #7）：清单、表、文档各是保险箱里的一条。
用 visuhive_account 扩展里真的同步引擎，保险箱换成内存里的假的（同 extension/visuhive_account/test_sync.py），
模拟「另一台电脑」先往保险箱里放过东西。不出网。"""
import os
import sys
import tempfile
import unittest
from pathlib import Path
from unittest import mock

import extensions

ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT / "extension" / "visuhive_account"))
from test_sync import FakeVault  # noqa: E402
from vh_sync import SyncEngine  # noqa: E402


class NotebookSyncTests(unittest.TestCase):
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
        self.vault = FakeVault()
        self.engine = SyncEngine(Path(self.directory.name) / "visuhive-sync.json",
                                 remote_factory=lambda: self.vault.remote("acc_a"), log=lambda *a: None)
        self.link = mock.patch.object(type(self.table.cloud), "_engine", staticmethod(lambda: self.engine))
        self.link.start()
        self.notes = []
        self.notify = mock.patch.object(self.table, "notify", lambda text, **kw: self.notes.append(text))
        self.notify.start()
        nb = self.table.notebook
        nb.sheets.clear()
        nb.docs.clear()
        # 默认「表格」没有 content.csv 时会去找老版本的 content.txt（仓库根目录也找），先放一张空表，测试不受检出环境影响
        self.table.task_dir().mkdir(parents=True, exist_ok=True)
        (self.table.task_dir() / "content.csv").write_text("更新时间,2026-01-01T00:00:00\n时间,项目,备注\n", encoding="utf-8-sig")
        self.table.load_table()

    def tearDown(self):
        self.notify.stop()
        self.link.stop()
        self.environment.stop()
        self.directory.cleanup()

    def sync(self):
        self.assertTrue(self.engine.sync_now(), self.engine.status)

    def other_machine_writes(self, key, payload):
        """另一台电脑往保险箱里写了一版。"""
        row = self.vault.items.get(("acc_a", key))
        version = (row["version"] if row else 0) + 1
        self.vault.items[("acc_a", key)] = {"version": version, "deleted": False, "payload": payload}
        self.vault.heads["acc_a"] = self.vault.heads.get("acc_a", 0) + 1

    def remote(self, key):
        return self.vault.items[("acc_a", key)]["payload"]

    def test_everything_is_registered_after_loading(self):
        self.assertEqual(set(self.engine.registered()), {"notebook.json", "table", "plan", "notebook.md"})

    def test_first_login_uploads_content_but_not_empty_items(self):
        self.table.table.insert_row(None, ["2026-11-21", "第一行", ""])
        self.table.doc_set("# 笔记", doc="notebook.md")
        self.sync()
        self.assertEqual(self.remote("table")["rows"], [["2026-11-21", "第一行", ""]])
        self.assertEqual(self.remote("notebook.md"), {"text": "# 笔记"})
        self.assertIn(("acc_a", "notebook.json"), self.vault.items)
        self.assertNotIn(("acc_a", "plan"), self.vault.items, "空的计划表格不用传")

    def test_new_doc_from_another_machine_appears_with_its_content(self):
        manifest = self.table.notebook.manifest_payload()
        manifest["items"].append({"id": "doc_abc123", "kind": "doc", "title": "那边新建的", "group": "doc"})
        manifest["update_time"] = "2099-01-01T00:00:00"
        self.other_machine_writes("notebook.json", manifest)
        self.other_machine_writes("doc_abc123", {"text": "那边写的内容"})
        self.sync()
        self.assertEqual(self.table.notebook.title("doc_abc123"), "那边新建的")
        self.assertEqual(self.table.doc_get("doc_abc123")["text"], "那边写的内容")
        self.assertIn("doc_abc123", self.engine.registered())

    def test_item_deleted_on_another_machine_is_removed_here_with_a_backup(self):
        self.table.table.insert_row(None, ["1", "要被那边删掉", ""])
        self.sync()
        content = Path(self.table.table.content_file)
        manifest = self.table.notebook.manifest_payload()
        manifest["items"] = [i for i in manifest["items"] if i["id"] != "table"]
        manifest["deleted"].append("table")
        manifest["update_time"] = "2099-01-01T00:00:00"
        self.other_machine_writes("notebook.json", manifest)
        self.sync()
        self.assertIsNone(self.table.notebook.item("table"))
        self.assertIsNone(self.table.table)
        self.assertFalse(content.exists())
        self.assertTrue(Path(str(content) + ".bak").exists())
        self.assertNotIn("table", self.engine.registered())

    def test_tombstone_without_manifest_deletion_keeps_local_and_puts_it_back(self):
        self.table.doc_set("这台的笔记", doc="notebook.md")
        self.sync()
        row = self.vault.items[("acc_a", "notebook.md")]
        self.vault.items[("acc_a", "notebook.md")] = {"version": row["version"] + 1, "deleted": True, "payload": None}
        self.vault.heads["acc_a"] += 1
        self.sync()
        self.assertIsNotNone(self.table.notebook.item("notebook.md"))
        self.assertEqual(self.table.doc_get("notebook.md")["text"], "这台的笔记")
        self.assertEqual(self.remote("notebook.md"), {"text": "这台的笔记"})

    def test_both_machines_edited_the_same_table_keeps_both(self):
        self.table.table.insert_row(None, ["1", "原来", ""])
        self.sync()
        self.table.table.set_cell(0, 1, "这台改的")
        self.other_machine_writes("table", {"cols": ["时间", "项目", "备注"], "rows": [["1", "那台改的", ""]]})
        self.sync()
        self.assertEqual(self.table.table.rows, [["1", "那台改的", ""]])
        copies = [i for i in self.table.notebook.items if "冲突副本" in i["title"]]
        self.assertEqual(len(copies), 1)
        self.assertEqual(self.table.notebook.sheets[copies[0]["id"]].rows, [["1", "这台改的", ""]])
        self.assertTrue(self.notes and "冲突副本" in self.notes[0])
        # 冲突副本也传上去了，另一台下次就有
        self.sync()
        self.assertEqual(self.remote(copies[0]["id"])["rows"], [["1", "这台改的", ""]])

    def test_deleting_here_removes_the_remote_copy(self):
        self.table.doc_set("要删的", doc="notebook.md")
        self.sync()
        self.table.notebook_delete("notebook.md")
        self.sync()
        self.assertTrue(self.vault.items[("acc_a", "notebook.md")]["deleted"])
        self.assertIn("notebook.md", self.remote("notebook.json")["deleted"])

    def test_manifests_edited_on_both_machines_are_merged(self):
        self.sync()
        here = self.table.notebook_add("doc", "这台新建的")
        there = self.table.notebook.manifest_payload()
        there["items"].append({"id": "sheet_there1", "kind": "sheet", "title": "那台新建的", "group": "sheet"})
        there["items"] = [i for i in there["items"] if i["id"] != here["id"]]
        there["update_time"] = "2099-01-01T00:00:00"
        self.other_machine_writes("notebook.json", there)
        self.sync()
        ids = [i["id"] for i in self.table.notebook.items]
        self.assertIn(here["id"], ids)
        self.assertIn("sheet_there1", ids)
        merged = self.remote("notebook.json")
        self.assertEqual({i["id"] for i in merged["items"]}, set(ids))


class MergeManifestTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        extensions.mount([
            ROOT / "extension" / "mcp" / "extension.ini",
            ROOT / "extension" / "table" / "extension.ini",
        ])
        cls.merge = staticmethod(extensions.module("table").merge_manifests)

    def test_deletions_win_and_newer_side_names(self):
        local = {"update_time": "2026-01-01T00:00:00", "deleted": ["gone"],
                 "items": [{"id": "a", "kind": "sheet", "title": "旧名", "group": "sheet"},
                           {"id": "gone", "kind": "doc", "title": "删了", "group": "doc"}],
                 "groups": [{"id": "doc", "title": "笔记", "builtin": True}]}
        remote = {"update_time": "2026-02-01T00:00:00", "deleted": [],
                  "items": [{"id": "a", "kind": "sheet", "title": "新名", "group": "group_x"},
                            {"id": "gone", "kind": "doc", "title": "删了", "group": "doc"},
                            {"id": "b", "kind": "doc", "title": "那边的", "group": "doc"}],
                  "groups": [{"id": "group_x", "title": "工作", "builtin": False}, {"id": "schedule", "title": "Agent管理", "builtin": True}]}
        merged = self.merge(local, remote)
        self.assertEqual([(i["id"], i["title"], i["group"]) for i in merged["items"]], [("a", "新名", "group_x"), ("b", "那边的", "doc")])
        self.assertEqual(merged["deleted"], ["gone"])
        titles = {g["id"]: g["title"] for g in merged["groups"]}
        self.assertEqual(titles, {"sheet": "表格", "doc": "笔记", "group_x": "工作", "schedule": "更多"})

    def test_deleted_group_sends_its_items_home(self):
        local = {"update_time": "2026-03-01T00:00:00", "deleted_groups": ["group_x"],
                 "items": [{"id": "a", "kind": "sheet", "title": "表", "group": "group_x"}], "groups": []}
        remote = {"update_time": "2026-01-01T00:00:00",
                  "items": [{"id": "a", "kind": "sheet", "title": "表", "group": "group_x"}],
                  "groups": [{"id": "group_x", "title": "工作", "builtin": False}]}
        merged = self.merge(local, remote)
        self.assertEqual(merged["items"][0]["group"], "sheet")
        self.assertNotIn("group_x", [g["id"] for g in merged["groups"]])

    def test_parse_update_time_handles_naive_and_utc_z_without_type_error(self):
        table = extensions.module("table")
        # 历史无时区本地字符串 vs 带 Z / 带 .123Z / 带 ±HH:MM 偏移量比较绝不抛 TypeError
        dt_naive = table.parse_update_time("2026-12-26T00:00:00")
        dt_z = table.parse_update_time("2026-12-26T00:00:01.123Z")
        dt_offset = table.parse_update_time("2026-12-26T09:00:02+09:00")
        self.assertIsNotNone(dt_naive)
        self.assertIsNotNone(dt_z)
        self.assertIsNotNone(dt_offset)
        self.assertIsNotNone(dt_naive.tzinfo)
        self.assertIsNotNone(dt_z.tzinfo)
        self.assertIsNotNone(dt_offset.tzinfo)
        self.assertTrue(table.is_newer_time("2026-12-26T09:00:02+09:00", "2026-12-26T00:00:01.123Z"))
        self.assertFalse(table.is_newer_time("2026-12-26T09:00:00+09:00", "2026-12-26T00:00:01Z"))
        # 比较 naive 与 Z 同样安全无异常
        _ = table.is_newer_time("2026-12-26T01:00:00", "2026-12-26T01:00:00.000Z")
        # current_update_time() 必须带时区偏移
        now_stamp = table.current_update_time()
        self.assertRegex(now_stamp, r"(Z|[+-]\d{2}:\d{2})$")

    def test_merge_manifests_syncs_archived_bidirectionally_across_timezones(self):
        # 场景 1：远端（带 Z UTC，较新）将文档归档，本机（无时区旧格式，较旧）未归档 -> 合并结果保留归档与原分组，不进 deleted
        local_old = {
            "update_time": "2026-01-01T00:00:00",
            "items": [{"id": "doc_1", "kind": "doc", "title": "周报", "group": "group_w"}],
            "groups": [{"id": "group_w", "title": "工作", "builtin": False}],
            "deleted": [],
        }
        remote_archived = {
            "update_time": "2026-12-26T01:30:00.500Z",
            "items": [{
                "id": "doc_1",
                "kind": "doc",
                "title": "周报",
                "group": "group_w",
                "archived": True,
                "archived_at": "2026-12-26T01:30:00.500Z",
            }],
            "groups": [{"id": "group_w", "title": "工作", "builtin": False}],
            "deleted": [],
        }
        merged1 = self.merge(local_old, remote_archived)
        self.assertEqual(merged1["deleted"], [])
        item1 = merged1["items"][0]
        self.assertEqual(item1["archived"], True)
        self.assertEqual(item1["archived_at"], "2026-12-26T01:30:00.500Z")
        self.assertEqual(item1["group"], "group_w")

        # 场景 2：本机（较新）取消归档，远端（较旧）仍为归档 -> 合并结果移除 archived/archived_at 且不写冗余 False
        local_restored = {
            "update_time": "2026-12-26T02:00:00+00:00",
            "items": [{"id": "doc_1", "kind": "doc", "title": "周报", "group": "group_w"}],
            "groups": [{"id": "group_w", "title": "工作", "builtin": False}],
            "deleted": [],
        }
        merged2 = self.merge(local_restored, remote_archived)
        item2 = merged2["items"][0]
        self.assertNotIn("archived", item2)
        self.assertNotIn("archived_at", item2)
        self.assertEqual(item2["group"], "group_w")

        # 场景 3：plan 即使清单里混入 archived=True，合并后也不允许归档
        bad_plan = {
            "update_time": "2026-12-26T03:00:00Z",
            "items": [{"id": "plan", "kind": "plan", "title": "计划表格", "group": "sheet", "archived": True}],
            "groups": [],
        }
        merged3 = self.merge(local_old, bad_plan)
        plan_item = next(i for i in merged3["items"] if i["id"] == "plan")
        self.assertNotIn("archived", plan_item)


if __name__ == "__main__":
    unittest.main()
