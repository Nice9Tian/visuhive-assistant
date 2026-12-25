"""AI 记事本每一项给大模型的属性（docs/mcp-contract.md 第 3 节）：读写（缺省）/ 只读 / 保密。
清单里怎么存、两台机器怎么合并；MCP 工具和组件方法怎么约束（保密的当作没有、只读的不许写）；
AI 对话的系统提示里不出现保密的项；用户自己的界面命令不受限。"""
import json
import os
import sys
import tempfile
import unittest
from pathlib import Path
from unittest import mock

import core
import events
import extensions
from registry import UserError

ROOT = Path(__file__).resolve().parent.parent


def _drain(queue):
    out = []
    while not queue.empty():
        out.append(json.loads(queue.get_nowait()))
    return out


class NotebookAccessTests(unittest.TestCase):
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
        nb = self.nb = self.table.notebook
        nb.sheets.clear()
        nb.docs.clear()
        self.table.task_dir().mkdir(parents=True, exist_ok=True)
        (self.table.task_dir() / "content.csv").write_text("更新时间,2026-01-01T00:00:00\n时间,项目,备注\n", encoding="utf-8-sig")
        nb.load_local()
        for item in list(nb.items):
            nb.make(item).load_local()
        self.table.table = nb.sheets.get("table")
        self.secret = nb.add("doc", "日记")["id"]
        nb.doc(self.secret).set("今天的秘密：钥匙放在花盆底下")
        self.readonly = nb.add("doc", "规章")["id"]
        nb.doc(self.readonly).set("第一条：不许改")
        self.secret_sheet = nb.add("sheet", "工资表")["id"]
        nb.sheet(self.secret_sheet).insert_row(None, ["1月", "工资", "12345"])
        self.readonly_sheet = nb.add("sheet", "考勤")["id"]
        nb.sheet(self.readonly_sheet).insert_row(None, ["周一", "上班", ""])
        nb.set_access(self.secret, "secret")
        nb.set_access(self.secret_sheet, "secret")
        nb.set_access(self.readonly, "read")
        nb.set_access(self.readonly_sheet, "read")

    def tearDown(self):
        core.host_snapshot_update(pages=[], windows=[], viewport={})
        self.environment.stop()
        self.directory.cleanup()

    def tool(self, name, **arguments):
        return self.mcp.call_tool(name, arguments)

    # ---------------------------------------------------------------- 清单里的属性

    def test_access_is_kept_in_manifest_and_survives_reload(self):
        data = json.loads((self.table.task_dir() / "notebook.json").read_text(encoding="utf-8"))
        by_id = {i["id"]: i for i in data["items"]}
        self.assertEqual(by_id[self.secret]["access"], "secret")
        self.assertEqual(by_id[self.readonly]["access"], "read")
        self.assertNotIn("access", by_id["notebook.md"], "读写是缺省，清单里不写这个键")
        self.nb.load_local()
        self.assertEqual(self.nb.access(self.secret), "secret")
        self.assertEqual(self.nb.access(self.readonly_sheet), "read")
        self.assertEqual(self.nb.access("notebook.md"), "write")
        self.assertEqual(self.nb.manifest_payload()["items"][-1]["access"], "read")

    def test_unknown_access_value_falls_back_to_write(self):
        payload = self.nb.manifest_payload()
        payload["items"][0]["access"] = "admin"
        self.nb._adopt_dict(payload)
        self.assertNotIn("access", self.nb.items[0])
        self.assertEqual(self.nb.access(self.nb.items[0]["id"]), "write")

    def test_set_access_command_pushes_notebook_event_and_validates(self):
        queue = events.subscribe()
        try:
            item = self.table.notebook_set_access(id="notebook.md", access="read")
            self.assertEqual(item["access"], "read")
            pushed = [e for e in _drain(queue) if e["event"] == "notebook"]
            self.assertTrue(pushed)
            pushed_item = next(i for i in pushed[-1]["data"]["items"] if i["id"] == "notebook.md")
            self.assertEqual(pushed_item["access"], "read")
        finally:
            events.unsubscribe(queue)
        back = self.table.notebook_set_access(id="notebook.md", access="write")
        self.assertNotIn("access", back)
        with self.assertRaises(UserError):
            self.table.notebook_set_access(id="notebook.md", access="hidden")
        with self.assertRaises(UserError):
            self.table.notebook_set_access(id="nope", access="read")

    def test_merge_takes_access_from_newer_manifest(self):
        merge = self.table.merge_manifests
        item = {"id": "doc_a", "kind": "doc", "title": "A", "group": "doc"}
        older = {"update_time": "2026-01-01T00:00:00", "items": [dict(item, access="secret"), {"id": "doc_b", "kind": "doc", "title": "B", "group": "doc", "access": "read"}]}
        newer = {"update_time": "2026-02-01T00:00:00", "items": [dict(item, access="read")]}
        merged = {i["id"]: i for i in merge(older, newer)["items"]}
        self.assertEqual(merged["doc_a"]["access"], "read")
        self.assertEqual(merged["doc_b"]["access"], "read", "只有一边有的项带着它的属性")
        newer_plain = {"update_time": "2026-03-01T00:00:00", "items": [dict(item)]}
        merged = {i["id"]: i for i in merge(newer_plain, older)["items"]}
        self.assertNotIn("access", merged["doc_a"], "较新的一边改回了读写")
        merged = {i["id"]: i for i in merge(older, dict(newer, update_time="2025-01-01T00:00:00"))["items"]}
        self.assertEqual(merged["doc_a"]["access"], "secret")

    def test_conflict_copy_keeps_access(self):
        with mock.patch.object(self.table, "notify", lambda *a, **k: None):
            copy = self.nb.conflict_copy(self.secret, {"text": "另一台的"})
        self.assertEqual(copy["access"], "secret")
        self.assertEqual(self.nb.access(copy["id"]), "secret")

    # ---------------------------------------------------------------- 保密：大模型看不到

    def test_secret_items_are_invisible_to_tools(self):
        listing = self.tool("notebook_list")
        everything = self.tool("notebook_read_all")
        groups = self.tool("notebook_groups")
        state = json.loads(self.tool("notebook_state"))
        for text in (listing, everything, groups, json.dumps(state, ensure_ascii=False)):
            self.assertNotIn("日记", text)
            self.assertNotIn("工资表", text)
            self.assertNotIn(self.secret, text)
            self.assertNotIn("花盆", text)
            self.assertNotIn("12345", text)
        self.assertIn("规章", listing)
        self.assertIn("只读", listing)
        self.assertIn("第一条：不许改", everything)
        self.assertIn(self.readonly_sheet, [i["id"] for i in state["items"]])

        for call in (lambda: self.tool("doc_read", doc=self.secret),
                     lambda: self.tool("doc_write", doc=self.secret, content="x"),
                     lambda: self.tool("doc_append", doc=self.secret, text="x"),
                     lambda: self.tool("table_read", sheet=self.secret_sheet),
                     lambda: self.tool("table_update_cell", sheet=self.secret_sheet, row=1, column="备注", value="0"),
                     lambda: self.tool("table_insert_row", sheet=self.secret_sheet),
                     lambda: self.tool("table_add_column", sheet=self.secret_sheet, header="x"),
                     lambda: self.tool("notebook_show", id=self.secret),
                     lambda: self.tool("notebook_select", id=self.secret_sheet, text="12345"),
                     lambda: self.tool("notebook_move", id=self.secret, group="sheet"),
                     lambda: self.mcp.call_method("Notebook", "read_doc", {"doc": self.secret})):
            with self.assertRaises(UserError) as caught:
                call()
            self.assertRegex(str(caught.exception), "^没有这")
            self.assertNotIn("日记", str(caught.exception))
            self.assertNotIn("工资表", str(caught.exception))
        # 内容没被动过
        self.assertEqual(self.nb.doc(self.secret).text(), "今天的秘密：钥匙放在花盆底下")
        self.assertEqual(self.nb.sheet(self.secret_sheet).rows, [["1月", "工资", "12345"]])

    def test_secret_current_view_is_masked(self):
        self.table.notebook_show(id=self.secret)   # 用户自己切过去
        self.assertIn("保密", self.tool("notebook_current_view"))
        self.assertNotIn("日记", self.tool("notebook_current_view"))
        state = json.loads(self.tool("notebook_state"))
        self.assertEqual(state["current"]["kind"], "secret")
        self.assertNotIn("日记", json.dumps(state, ensure_ascii=False))
        self.assertEqual(self.table.item_title(self.secret), self.table.SECRET_VIEW_TITLE)
        self.assertEqual(self.table.item_title(self.readonly), "规章")

    def test_narration_table_hidden_when_secret(self):
        self.assertIs(self.table.ai_table(), self.nb.sheets["table"])
        self.nb.set_access("table", "secret")
        self.assertIsNone(self.table.ai_table())

    # ---------------------------------------------------------------- 只读：能读不能写

    def test_readonly_items_can_be_read_but_not_written(self):
        self.assertEqual(self.tool("doc_read", doc=self.readonly), "第一条：不许改")
        self.assertIn("周一", self.tool("table_read", sheet=self.readonly_sheet))
        self.assertIn("规章", self.tool("notebook_show", id=self.readonly, line=1))
        self.assertIn("周一", self.tool("notebook_select", id=self.readonly_sheet, text="周一"))
        self.assertEqual(self.mcp.call_method("Notebook", "read_doc", {"doc": self.readonly}), "第一条：不许改")
        writes = (lambda: self.tool("doc_write", doc=self.readonly, content="改了"),
                  lambda: self.tool("doc_append", doc=self.readonly, text="追加"),
                  lambda: self.mcp.call_method("Notebook", "append_doc", {"doc": self.readonly, "text": "追加"}),
                  lambda: self.tool("table_update_cell", sheet=self.readonly_sheet, row=1, column="备注", value="迟到"),
                  lambda: self.tool("table_insert_row", sheet=self.readonly_sheet),
                  lambda: self.tool("table_move_row", sheet=self.readonly_sheet, row=1, to=1),
                  lambda: self.tool("table_delete_row", sheet=self.readonly_sheet, row=1),
                  lambda: self.tool("table_delete_column", sheet=self.readonly_sheet, column="备注"),
                  lambda: self.tool("table_add_column", sheet=self.readonly_sheet, header="x"),
                  lambda: self.tool("notebook_move", id=self.readonly, group="sheet"))
        for call in writes:
            with self.assertRaises(UserError) as caught:
                call()
            self.assertIn("只读", str(caught.exception))
        self.assertEqual(self.nb.doc(self.readonly).text(), "第一条：不许改")
        self.assertEqual(self.nb.sheet(self.readonly_sheet).rows, [["周一", "上班", ""]])
        self.assertEqual(self.nb.item(self.readonly)["group"], "doc")

    def test_write_items_unchanged(self):
        self.tool("doc_append", doc="notebook.md", text="新的一段")
        self.assertIn("新的一段", self.nb.doc("notebook.md").text())
        self.tool("table_insert_row", sheet="table", values={"项目": "开会"})
        self.assertEqual(self.nb.sheet("table").rows[-1][1], "开会")

    # ---------------------------------------------------------------- 用户自己不受限

    def test_user_ui_commands_are_not_restricted(self):
        self.table.doc_set(text="我自己改的", doc=self.readonly)
        self.assertEqual(self.table.doc_get(doc=self.secret)["text"], "今天的秘密：钥匙放在花盆底下")
        self.table.doc_set(text="新秘密", doc=self.secret)
        self.table.table_set_cell(0, 2, "54321", sheet=self.secret_sheet)
        self.table.table_set_cell(0, 2, "请假", sheet=self.readonly_sheet)
        self.assertEqual(self.nb.doc(self.readonly).text(), "我自己改的")
        self.assertEqual(self.nb.sheet(self.secret_sheet).rows[0][2], "54321")
        self.table.notebook_rename(id=self.secret, title="新日记")
        self.table.notebook_move(id=self.readonly, group="sheet")
        self.assertIn(self.secret, [i["id"] for i in self.table.notebook_items()["items"]])

    # ---------------------------------------------------------------- AI 对话的系统提示

    def test_system_prompt_lists_no_secret_items(self):
        summary = self.table.items_summary()
        self.assertNotIn("日记", summary)
        self.assertNotIn("工资表", summary)
        self.assertIn("规章", summary)
        sys.path.insert(0, str(ROOT / "extension" / "ai_voice"))
        try:
            import agent
        finally:
            sys.path.remove(str(ROOT / "extension" / "ai_voice"))
        with mock.patch.object(agent.extensions, "module", side_effect=lambda name: self.table if name == "table" else (_ for _ in ()).throw(UserError("x"))):
            prompt = agent._system_prompt(self.secret)
        self.assertNotIn("日记", prompt)
        self.assertNotIn("工资表", prompt)
        self.assertIn("规章", prompt)
        self.assertIn(self.table.SECRET_VIEW_TITLE, prompt)

    def test_archive_isolation_and_permissions_for_local_agent(self):
        # 1. 新建自定义分组与普通文档，并归档
        grp = self.nb.add_group("项目归档")
        doc_id = self.nb.add("doc", "旧方案", group=grp["id"])["id"]
        self.nb.doc(doc_id).set("# 旧方案\n归档内容")
        archived = self.table.notebook_archive(id=doc_id)
        self.assertTrue(archived["archived"])
        self.assertTrue(archived["archived_at"])
        self.assertEqual(archived["group"], grp["id"])
        self.assertNotIn(doc_id, self.nb.deleted)
        self.assertEqual(self.nb.doc(doc_id).text(), "# 旧方案\n归档内容")

        # 2. 默认 notebook_list / notebook_read_all / notebook_groups / ai_voice 系统提示均排除已归档项
        default_list = self.tool("notebook_list")
        self.assertNotIn("旧方案", default_list)
        self.assertIn("另有 1 项在归档箱中", default_list)
        self.assertNotIn("旧方案", self.tool("notebook_read_all"))
        self.assertNotIn("旧方案", self.tool("notebook_groups"))
        self.assertNotIn("旧方案", self.table.items_summary())

        # 3. include_archived / archived_only 可查看归档项（仍排除 secret 归档项）
        self.table.notebook_archive(id=self.secret)
        arch_only = self.tool("notebook_list", archived_only=True)
        self.assertIn("旧方案", arch_only)
        self.assertIn("[已归档]", arch_only)
        self.assertNotIn("日记", arch_only)
        self.assertNotIn("规章", arch_only)

        # 4. 本机 Agent 工具校验权限与 plan 防归档
        with self.assertRaisesRegex(UserError, "计划表格.*不能归档|plan.*不能归档"):
            self.tool("notebook_archive", id="plan")
        with self.assertRaisesRegex(UserError, "只读"):
            self.tool("notebook_archive", id=self.readonly)
        with self.assertRaisesRegex(UserError, "没有这"):
            self.tool("notebook_archive", id=self.secret)

        # 5. 本机 Agent 取消归档恢复至原分组；若原自定义分组被删，回退到默认组 doc
        restored_msg = self.tool("notebook_unarchive", id=doc_id)
        self.assertIn("恢复至分组「项目归档」", restored_msg)
        self.assertNotIn("archived", self.nb.item(doc_id))
        self.assertEqual(self.nb.item(doc_id)["group"], grp["id"])

        self.tool("notebook_archive", id=doc_id)
        self.nb.remove_group(grp["id"])
        self.tool("notebook_unarchive", id=doc_id)
        self.assertEqual(self.nb.item(doc_id)["group"], "doc")


if __name__ == "__main__":
    unittest.main()
