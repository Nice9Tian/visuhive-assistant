"""托盘快捷启动的「调用组件方法」步骤：宿主只存表达式原文，经 registry 的表达式引擎（MCP 扩展提供）查语法、执行，
执行身份是 quick-launch，照样过分页 Tag 门阀；Agent 的 quick_launch_add 也能加这种步骤。"""
import json
import os
import tempfile
import unittest
from pathlib import Path
from unittest import mock

import access_control
import events
import extensions
import registry
import ui
from registry import UserError

ROOT = Path(__file__).resolve().parents[1]


class QuickLaunchCallTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        extensions.mount([ROOT / "extension" / "mcp" / "extension.ini", ROOT / "extension" / "clock" / "extension.ini"])
        cls.mcp = extensions.module("mcp")

    def setUp(self):
        self.directory = tempfile.TemporaryDirectory()
        self.environment = mock.patch.dict(os.environ, {"WINAUTO_DATA_DIR": self.directory.name})
        self.environment.start()
        self.queue = events.subscribe()

    def tearDown(self):
        events.unsubscribe(self.queue)
        self.environment.stop()
        self.directory.cleanup()

    def drain(self, name):
        out = []
        while not self.queue.empty():
            payload = json.loads(self.queue.get_nowait())
            if payload["event"] == name:
                out.append(payload["data"])
        return out

    def save(self, *steps):
        return ui.quick_launch_set([{"id": "ql_call", "name": "换圆形表", "steps": list(steps)}])

    def test_call_steps_are_stored_as_text_and_bad_ones_dropped(self):
        saved = self.save(
            {"type": "call", "expression": "  Clock.set_style(style=\"analog\")  ", "ext": "ignored"},
            {"type": "call", "ext": "clock", "fn": "clock_settings_set"},   # 旧格式
            {"type": "call", "expression": "   "},
            {"type": "call", "expression": "A.b()" + " " * 1000 + "x"},
            {"type": "open", "ext": "clock"},
        )
        self.assertEqual(saved[0]["steps"], [{"type": "call", "expression": "Clock.set_style(style=\"analog\")"},
                                             {"type": "open", "ext": "clock"}])
        self.assertEqual(ui.quick_launch_list(), saved)

    def test_options_list_components_for_the_editor(self):
        components = {c["component"]: c for c in ui.quick_launch_options()["components"]}
        self.assertEqual({m["method"] for m in components["Clock"]["methods"]}, {"be_read", "set_style"})
        json.dumps(components)   # 要能直接发给页面

    def test_expression_check_describes_warns_and_rejects_bad_syntax(self):
        checked = ui.quick_launch_expression_check('Clock.set_style(style="analog"); try(Ghost.run())')
        self.assertEqual(checked["description"], "把时钟换成 analog 样式，然后Ghost.run()（尚未提供）（失败就跳过）")
        self.assertEqual(len(checked["warnings"]), 1)
        with self.assertRaises(UserError):
            ui.quick_launch_expression_check("Clock.set_style(style=analog)")
        with self.assertRaisesRegex(UserError, "不能为空"):
            ui.quick_launch_expression_check("  ")

    def test_run_step_executes_the_stored_expression_as_quick_launch(self):
        self.save({"type": "open", "ext": "clock"}, {"type": "call", "expression": 'Clock.set_style(style="analog")'})
        outcome = ui.quick_launch_run_step("ql_call", 2)
        self.assertTrue(outcome["ok"])
        self.assertEqual(json.loads(self.mcp.call_tool("clock_status"))["clocks"][0]["style"], "analog")
        self.assertEqual([p["clocks"][0]["style"] for p in self.drain("clock_settings")], ["analog"])
        with self.assertRaisesRegex(UserError, "不是调用组件方法"):
            ui.quick_launch_run_step("ql_call", 1)
        with self.assertRaisesRegex(UserError, "没有第 3 步"):
            ui.quick_launch_run_step("ql_call", 3)
        with self.assertRaisesRegex(UserError, "找不到快捷启动项"):
            ui.quick_launch_run_step("ql_ghost", 1)

    def test_run_step_goes_through_the_tag_gate_with_quick_launch_identity(self):
        self.save({"type": "call", "expression": 'Clock.set_style(style="analog")'})
        self.drain("mcp_activity")
        access_control.window_permissions_set("panel:clock", "read")
        with self.assertRaisesRegex(UserError, "只读"):
            ui.quick_launch_run_step("ql_call", 1)
        self.assertEqual(json.loads(self.mcp.call_tool("clock_status"))["clocks"][0]["style"], "digital")

        access_control.window_permissions_set("panel:clock", "use")
        ui.quick_launch_run_step("ql_call", 1)
        starts = [e for e in self.drain("mcp_activity") if e.get("phase") == "start" and e.get("name") == "clock_set_style"]
        self.assertEqual((starts[-1]["agentId"], starts[-1]["source"]), ("quick-launch", "quick_launch"))

    def test_agent_adds_a_call_step(self):
        result = self.mcp.call_tool("quick_launch_add", {"name": "圆形表", "steps": [
            {"type": "call", "expression": 'Clock.set_style(style="analog")'},
            {"type": "call", "expression": "try(Ghost.run())"},
        ]})
        self.assertIn("把时钟换成 analog 样式", result)
        self.assertIn("提示：第 2 步：Ghost.run 现在还没有", result)
        self.assertEqual(ui.quick_launch_list()[0]["steps"][0], {"type": "call", "expression": 'Clock.set_style(style="analog")'})
        self.assertIn("把时钟换成 analog 样式", self.mcp.call_tool("quick_launch_list"))
        with self.assertRaisesRegex(UserError, "第 1 步的表达式有误"):
            self.mcp.call_tool("quick_launch_add", {"name": "坏", "steps": [{"type": "call", "expression": "import os"}]})
        with self.assertRaisesRegex(UserError, "要给组件方法表达式"):
            self.mcp.call_tool("quick_launch_add", {"name": "空", "steps": [{"type": "call"}]})
        self.assertEqual(len(ui.quick_launch_list()), 1)

    def test_without_an_engine_the_host_says_so(self):
        saved = registry._expression_engine
        registry._expression_engine = None
        try:
            self.assertEqual(ui.quick_launch_options()["components"], [])
            with self.assertRaisesRegex(UserError, "MCP 扩展没加载"):
                ui.quick_launch_expression_check("Clock.set_style(style=\"analog\")")
        finally:
            registry._expression_engine = saved


if __name__ == "__main__":
    unittest.main()
