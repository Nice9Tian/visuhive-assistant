"""AI 记事本界面操作与打开扩展 MCP 工具单测：切页滚行置顶、文档/表格内容选中高亮、按 id/显示名打开已挂载扩展。"""
import json
import os
import tempfile
import unittest
from pathlib import Path
from unittest import mock

import access_control
import core
import events
import extensions
import ui
from registry import UserError


def _drain_events(queue):
    out = []
    while not queue.empty():
        out.append(json.loads(queue.get_nowait()))
    return out


class NotebookUiToolsTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        root = Path(__file__).resolve().parent.parent
        extensions.mount([
            root / "extension" / "mcp" / "extension.ini",
            root / "extension" / "table" / "extension.ini",
            root / "extension" / "video" / "extension.ini",
        ])
        cls.table = extensions.module("table")
        cls.mcp = extensions.module("mcp")

    def setUp(self):
        self.directory = tempfile.TemporaryDirectory()
        self.environment = mock.patch.dict(os.environ, {"WINAUTO_DATA_DIR": self.directory.name})
        self.environment.start()
        core.host_snapshot_update(pages=[], windows=[], viewport={})
        notebook = self.table.notebook
        notebook.sheets.clear()
        notebook.docs.clear()
        notebook.load_local()
        for item in list(notebook.items):
            notebook.make(item).load_local()
        notebook.doc("notebook.md").set("# 第一章\n第二行内容\n第三行：关键结论在这里\n第四行结尾\n")
        sheet = self.table.notebook.sheet("table")
        sheet.rows = [
            ["09:00", "晨会同步", "确认今日排期"],
            ["14:00", "代码评审", "检查边界条件"],
            ["16:30", "发布验证", "回归测试通过"],
        ]
        sheet.save_to_file()

    def tearDown(self):
        core.host_snapshot_update(pages=[], windows=[], viewport={})
        self.environment.stop()
        self.directory.cleanup()

    def test_mcp_tool_declarations_and_component_methods(self):
        tools = {tool["name"]: tool for tool in self.mcp.list_tools()}
        self.assertIn("notebook_show", tools)
        self.assertIn("notebook_select", tools)
        self.assertIn("desktop_open_extension", tools)
        self.assertNotIn("notebook_open_extension", tools)

        show_tool = tools["notebook_show"]
        self.assertEqual(show_tool["access"], "use")
        self.assertEqual(show_tool["targetPageIds"], ["panel:table"])
        self.assertEqual(show_tool["inputSchema"]["required"], ["id"])
        self.assertIn("line", show_tool["inputSchema"]["properties"])
        self.assertIn("row", show_tool["inputSchema"]["properties"])

        select_tool = tools["notebook_select"]
        self.assertEqual(select_tool["access"], "use")
        self.assertEqual(select_tool["targetPageIds"], ["panel:table"])
        self.assertEqual(select_tool["inputSchema"]["required"], ["id"])
        for prop in ("line", "start_line", "end_line", "text", "row", "column"):
            self.assertIn(prop, select_tool["inputSchema"]["properties"])

        open_tool = tools["desktop_open_extension"]
        self.assertEqual(open_tool["access"], "use")
        self.assertEqual(open_tool["inputSchema"]["required"], ["query"])
        self.assertIn("query", open_tool["inputSchema"]["properties"])

        self.assertTrue(self.mcp.has_method("Notebook", "show"))
        self.assertTrue(self.mcp.has_method("Notebook", "select"))
        self.assertFalse(self.mcp.has_method("Notebook", "open"))

    def test_notebook_show_scrolls_doc_and_sheet_line_to_top(self):
        queue = events.subscribe()
        try:
            out_doc = self.mcp.call_tool("notebook_show", {"id": "notebook.md", "line": 3})
            self.assertIn("第 3 行", out_doc)
            self.assertEqual(ui.ui_settings_get()["notebook_view"], "notebook.md")
            ev_doc = [e for e in _drain_events(queue) if e["event"] in ("notebook_view", "notebook_scroll")]
            self.assertEqual(ev_doc, [
                {"event": "notebook_view", "data": {"id": "notebook.md"}},
                {"event": "notebook_scroll", "data": {
                    "id": "notebook.md", "kind": "doc", "line": 3, "text": "第三行：关键结论在这里",
                }},
            ])

            out_sheet = self.mcp.call_tool("notebook_show", {"id": "table", "row": 2})
            self.assertIn("第 2 行", out_sheet)
            self.assertEqual(ui.ui_settings_get()["notebook_view"], "table")
            ev_sheet = [e for e in _drain_events(queue) if e["event"] in ("notebook_view", "notebook_scroll")]
            self.assertEqual(ev_sheet, [
                {"event": "notebook_view", "data": {"id": "table"}},
                {"event": "notebook_scroll", "data": {"id": "table", "kind": "sheet", "line": 2, "row": 2}},
            ])
        finally:
            events.unsubscribe(queue)

    def test_notebook_show_rejects_invalid_line_without_side_effects(self):
        self.table.notebook_show("table")
        queue = events.subscribe()
        try:
            _drain_events(queue)
            with self.assertRaisesRegex(UserError, "没有这个记事本分页"):
                self.mcp.call_tool("notebook_show", {"id": "nonexistent.md", "line": 1})
            with self.assertRaisesRegex(UserError, "超出范围"):
                self.mcp.call_tool("notebook_show", {"id": "notebook.md", "line": 0})
            with self.assertRaisesRegex(UserError, "超出范围"):
                self.mcp.call_tool("notebook_show", {"id": "notebook.md", "line": 99})
            with self.assertRaisesRegex(UserError, "超出范围"):
                self.mcp.call_tool("notebook_show", {"id": "table", "line": 10})
            with self.assertRaisesRegex(UserError, "不支持按行滚动定位"):
                self.mcp.call_tool("notebook_show", {"id": "schedule", "line": 1})
            with self.assertRaisesRegex(UserError, "不能填不同的行号"):
                self.mcp.call_tool("notebook_show", {"id": "table", "line": 1, "row": 2})

            self.assertEqual(ui.ui_settings_get()["notebook_view"], "table")
            scroll_events = [e for e in _drain_events(queue) if e["event"] == "notebook_scroll"]
            self.assertEqual(scroll_events, [])
        finally:
            events.unsubscribe(queue)

    def test_notebook_select_doc_by_line_range_and_text_match(self):
        queue = events.subscribe()
        try:
            res_range = self.mcp.call_tool("notebook_select", {
                "id": "notebook.md", "start_line": 2, "end_line": 3,
            })
            self.assertIn("第 2–3 行", res_range)
            self.assertEqual(ui.ui_settings_get()["notebook_view"], "notebook.md")
            ev_range = [e for e in _drain_events(queue) if e["event"] == "notebook_select"]
            self.assertEqual(ev_range, [{
                "event": "notebook_select",
                "data": {
                    "id": "notebook.md",
                    "kind": "doc",
                    "start_line": 2,
                    "end_line": 3,
                    "text": "第二行内容\n第三行：关键结论在这里",
                    "match_text": None,
                },
            }])

            res_text = self.mcp.call_tool("notebook_select", {
                "id": "notebook.md", "text": "关键结论在这里",
            })
            self.assertIn("第 3 行", res_text)
            ev_text = [e for e in _drain_events(queue) if e["event"] == "notebook_select"]
            self.assertEqual(ev_text, [{
                "event": "notebook_select",
                "data": {
                    "id": "notebook.md",
                    "kind": "doc",
                    "start_line": 3,
                    "end_line": 3,
                    "text": "关键结论在这里",
                    "match_text": "关键结论在这里",
                },
            }])
        finally:
            events.unsubscribe(queue)

    def test_notebook_select_table_by_row_cell_and_text(self):
        queue = events.subscribe()
        try:
            res_row = self.mcp.call_tool("notebook_select", {"id": "table", "row": 2})
            self.assertIn("第 2 行", res_row)
            ev_row = [e for e in _drain_events(queue) if e["event"] == "notebook_select"]
            self.assertEqual(ev_row, [{
                "event": "notebook_select",
                "data": {
                    "id": "table",
                    "kind": "sheet",
                    "row": 2,
                    "start_row": 2,
                    "end_row": 2,
                    "col": None,
                    "column": None,
                    "value": ["14:00", "代码评审", "检查边界条件"],
                },
            }])

            res_cell = self.mcp.call_tool("notebook_select", {
                "id": "table", "row": 3, "column": "项目",
            })
            self.assertIn("发布验证", res_cell)
            ev_cell = [e for e in _drain_events(queue) if e["event"] == "notebook_select"]
            self.assertEqual(ev_cell, [{
                "event": "notebook_select",
                "data": {
                    "id": "table",
                    "kind": "sheet",
                    "row": 3,
                    "start_row": 3,
                    "end_row": 3,
                    "col": 1,
                    "column": "项目",
                    "value": "发布验证",
                },
            }])

            res_match = self.mcp.call_tool("notebook_select", {
                "id": "table", "text": "检查边界条件",
            })
            self.assertIn("第 2 行", res_match)
            ev_match = [e for e in _drain_events(queue) if e["event"] == "notebook_select"]
            self.assertEqual(ev_match[0]["data"]["row"], 2)
            self.assertEqual(ev_match[0]["data"]["column"], "备注")
            self.assertEqual(ev_match[0]["data"]["value"], "检查边界条件")
        finally:
            events.unsubscribe(queue)

    def test_notebook_select_rejects_invalid_arguments(self):
        with self.assertRaisesRegex(UserError, "没有这个记事本分页"):
            self.mcp.call_tool("notebook_select", {"id": "missing.md", "line": 1})
        with self.assertRaisesRegex(UserError, "需要提供行号"):
            self.mcp.call_tool("notebook_select", {"id": "notebook.md"})
        with self.assertRaisesRegex(UserError, "超出范围"):
            self.mcp.call_tool("notebook_select", {"id": "notebook.md", "line": 100})
        with self.assertRaisesRegex(UserError, "不能大于结束行号"):
            self.mcp.call_tool("notebook_select", {"id": "notebook.md", "start_line": 3, "end_line": 1})
        with self.assertRaisesRegex(UserError, "找不到文本"):
            self.mcp.call_tool("notebook_select", {"id": "notebook.md", "text": "这段话并不存在"})
        with self.assertRaisesRegex(UserError, "超出范围"):
            self.mcp.call_tool("notebook_select", {"id": "table", "row": 99})
        with self.assertRaisesRegex(UserError, "没有列"):
            self.mcp.call_tool("notebook_select", {"id": "table", "row": 1, "column": "不存在的列"})
        with self.assertRaisesRegex(UserError, "找不到文本"):
            self.mcp.call_tool("notebook_select", {"id": "table", "text": "不存在的单元格内容"})
        with self.assertRaisesRegex(UserError, "不支持内容选中"):
            self.mcp.call_tool("notebook_select", {"id": "agent-memory", "line": 1})

    def test_desktop_open_extension_by_id_display_name_and_case_insensitive(self):
        core.host_snapshot_update(pages=[
            {"id": "panel:table", "label": "AI 记事本", "visible": True},
            {"id": "group:工具", "label": "工具", "visible": True},
            {"id": "page:custom_tools", "label": "自定义工具箱", "visible": True},
        ])
        queue = events.subscribe()
        try:
            # 1. 按扩展 id 查找（video -> 按钮所在的 group:工具 分页）
            res_id = json.loads(self.mcp.call_tool("desktop_open_extension", {"query": "video"}))
            self.assertEqual(res_id, {
                "widgetId": "group:工具",
                "behavior": "smooth",
                "id": "video",
                "name": "Video Toolkits",
                "opened": "Video Toolkits",
            })
            drained = _drain_events(queue)
            ev_id = [e for e in drained if e["event"] == "viewport_navigate"]
            self.assertEqual(ev_id, [
                {"event": "viewport_navigate", "data": {"widgetId": "group:工具", "behavior": "smooth"}},
            ])
            # 有子窗口按钮的扩展顺带打开子窗口（界面像点按钮一样处理）
            self.assertEqual([e for e in drained if e["event"] == "extension_open"], [
                {"event": "extension_open", "data": {"ext": "video", "key": "video"}},
            ])

            # 2. 按显示名称查找（Video Toolkits）
            res_name = json.loads(self.mcp.call_tool("desktop_open_extension", {"query": "Video Toolkits"}))
            self.assertEqual(res_name["id"], "video")
            self.assertEqual(res_name["widgetId"], "group:工具")
            ev_name = [e for e in _drain_events(queue) if e["event"] == "viewport_navigate"]
            self.assertEqual(ev_name, [
                {"event": "viewport_navigate", "data": {"widgetId": "group:工具", "behavior": "smooth"}},
            ])

            # 3. 忽略大小写匹配（video toolkits）以及按钮在 ui 设置中挪过位置的情况
            ui.ui_settings_set(buttons={"page:custom_tools": ["ext:video:video"]})
            res_case = json.loads(self.mcp.call_tool("desktop_open_extension", {"query": "video toolkits"}))
            self.assertEqual(res_case, {
                "widgetId": "page:custom_tools",
                "behavior": "smooth",
                "id": "video",
                "name": "Video Toolkits",
                "opened": "Video Toolkits",
            })
            ev_case = [e for e in _drain_events(queue) if e["event"] == "viewport_navigate"]
            self.assertEqual(ev_case, [
                {"event": "viewport_navigate", "data": {"widgetId": "page:custom_tools", "behavior": "smooth"}},
            ])

            # 4. 面板类扩展按中文显示名或忽略大小写组件名查找（AI 记事本 / notebook -> panel:table）
            res_panel = json.loads(self.mcp.call_tool("desktop_open_extension", {"query": "AI 记事本"}))
            self.assertEqual(res_panel, {
                "widgetId": "panel:table",
                "behavior": "smooth",
                "id": "table",
                "name": "AI 记事本",
            })
            res_comp = json.loads(self.mcp.call_tool("desktop_open_extension", {"query": "notebook"}))
            self.assertEqual(res_comp["widgetId"], "panel:table")
            drained = _drain_events(queue)
            ev_panel = [e for e in drained if e["event"] == "viewport_navigate"]
            self.assertEqual(len(ev_panel), 2)
            # 面板类扩展没有子窗口按钮，不发 extension_open
            self.assertEqual([e for e in drained if e["event"] == "extension_open"], [])
        finally:
            events.unsubscribe(queue)

    def test_desktop_open_extension_errors_and_permissions(self):
        with self.assertRaisesRegex(UserError, "请提供要打开的扩展"):
            self.mcp.call_tool("desktop_open_extension", {"query": "   "})

        with self.assertRaisesRegex(UserError, "找不到扩展.*可用扩展.*Video Toolkits"):
            self.mcp.call_tool("desktop_open_extension", {"query": "NonExistentToolkit"})

        # 找不到对应分页（host_snapshot 中没有 group:工具 或 panel:video）
        core.host_snapshot_update(pages=[{"id": "panel:table", "label": "AI 记事本", "visible": True}])
        with self.assertRaisesRegex(UserError, "所在的分页"):
            self.mcp.call_tool("desktop_open_extension", {"query": "Video Toolkits"})

        # 分页已隐藏
        core.host_snapshot_update(pages=[{"id": "group:工具", "label": "工具", "visible": False}])
        with self.assertRaisesRegex(UserError, "已隐藏"):
            self.mcp.call_tool("desktop_open_extension", {"query": "Video Toolkits"})

        # 只读分页被 access_control.authorize 拒绝
        core.host_snapshot_update(pages=[
            {"id": "panel:table", "label": "AI 记事本", "visible": True},
            {"id": "group:工具", "label": "工具", "visible": True},
        ])
        access_control.window_permissions_set("group:工具", "read")
        with self.assertRaisesRegex(UserError, "MCP 权限拒绝"):
            self.mcp.call_tool("desktop_open_extension", {"query": "Video Toolkits"})

        access_control.window_permissions_set("panel:table", "read")
        with self.assertRaisesRegex(UserError, "MCP 权限拒绝"):
            self.mcp.call_tool("notebook_show", {"id": "notebook.md", "line": 1})
        with self.assertRaisesRegex(UserError, "MCP 权限拒绝"):
            self.mcp.call_tool("notebook_select", {"id": "notebook.md", "line": 1})


if __name__ == "__main__":
    unittest.main()
