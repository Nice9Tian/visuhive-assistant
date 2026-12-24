"""托盘快捷启动：Agent 用 MCP 工具列出、添加、删除快捷启动项；保存后推 quick_launch 事件，前端据此同步托盘。"""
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

ROOT = Path(__file__).resolve().parents[1]


class QuickLaunchAgentToolsTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        extensions.mount([
            ROOT / "extension" / "mcp" / "extension.ini",
            ROOT / "extension" / "table" / "extension.ini",
            ROOT / "extension" / "video" / "extension.ini",
        ])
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

    def call(self, tool_name, /, **arguments):
        return self.mcp.call_tool(tool_name, arguments)

    def drain(self, name):
        out = []
        while not self.queue.empty():
            payload = json.loads(self.queue.get_nowait())
            if payload["event"] == name:
                out.append(payload["data"])
        return out

    def test_tool_declarations(self):
        tools = {tool["name"]: tool for tool in self.mcp.list_tools()}
        self.assertEqual(tools["quick_launch_list"]["access"], "read")
        self.assertEqual(tools["quick_launch_add"]["access"], "write")
        self.assertEqual(tools["quick_launch_delete"]["access"], "write")
        self.assertEqual(tools["quick_launch_add"]["inputSchema"]["required"], ["name", "steps"])
        self.assertEqual(tools["quick_launch_delete"]["inputSchema"]["required"], ["item"])

    def test_agent_adds_lists_and_deletes(self):
        self.assertIn("还没有快捷启动项", self.call("quick_launch_list"))
        self.assertIn("Video Toolkits（video）", self.call("quick_launch_list"))

        added = self.call("quick_launch_add", name="剪视频", steps=[
            {"type": "open", "ext": "Video Toolkits"},
            {"type": "click", "ext": "video", "text": "  开始  "},
        ])
        self.assertIn("已在托盘加上快捷启动「剪视频」", added)
        self.assertIn("打开「Video Toolkits」 → 点「Video Toolkits」里的「开始」按钮", added)
        saved = ui.quick_launch_list()
        self.assertEqual(len(saved), 1)
        self.assertEqual(saved[0]["name"], "剪视频")
        self.assertEqual(saved[0]["steps"], [
            {"type": "open", "ext": "video"},
            {"type": "click", "ext": "video", "text": "开始"},
        ])
        self.assertEqual(self.drain("quick_launch"), [saved])

        # position 插到最前；列表按顺序显示
        self.call("quick_launch_add", name="记事本", steps=[{"type": "open", "ext": "table"}], position=1)
        names = [i["name"] for i in ui.quick_launch_list()]
        self.assertEqual(names, ["记事本", "剪视频"])
        listing = self.call("quick_launch_list")
        self.assertLess(listing.index("1. 记事本"), listing.index("2. 剪视频"))

        # 按名字删、按 id 删
        self.drain("quick_launch")
        self.assertIn("已从托盘删掉快捷启动「剪视频」", self.call("quick_launch_delete", item="剪视频"))
        remaining = ui.quick_launch_list()
        self.assertEqual([i["name"] for i in remaining], ["记事本"])
        self.assertEqual(self.drain("quick_launch"), [remaining])
        self.call("quick_launch_delete", item=remaining[0]["id"])
        self.assertEqual(ui.quick_launch_list(), [])

    def test_invalid_input_is_rejected_without_saving(self):
        cases = [
            ({"name": "  ", "steps": [{"type": "open", "ext": "video"}]}, "名字不能为空"),
            ({"name": "x" * 41, "steps": [{"type": "open", "ext": "video"}]}, "最多 40 字"),
            ({"name": "空", "steps": []}, "至少要有一步"),
            ({"name": "坏类型", "steps": [{"type": "run", "ext": "video"}]}, "第 1 步的 type"),
            ({"name": "没扩展", "steps": [{"type": "open", "ext": "video"}, {"type": "open", "ext": "nope"}]}, "第 2 步找不到扩展：nope"),
            ({"name": "没文字", "steps": [{"type": "click", "ext": "video"}]}, "要给按钮文字"),
            ({"name": "长文字", "steps": [{"type": "click", "ext": "video", "text": "字" * 81}]}, "最多 80 字"),
        ]
        for args, message in cases:
            with self.assertRaisesRegex(UserError, message):
                self.mcp.call_tool("quick_launch_add", args)
        self.assertEqual(ui.quick_launch_list(), [])
        self.assertEqual(self.drain("quick_launch"), [])

        with self.assertRaisesRegex(UserError, "找不到快捷启动项：没有这项"):
            self.call("quick_launch_delete", item="没有这项")

    def test_duplicate_names_need_id_to_delete(self):
        self.call("quick_launch_add", name="同名", steps=[{"type": "open", "ext": "video"}])
        self.call("quick_launch_add", name="同名", steps=[{"type": "open", "ext": "table"}])
        with self.assertRaisesRegex(UserError, "有 2 个快捷启动项都叫「同名」"):
            self.call("quick_launch_delete", item="同名")
        first = ui.quick_launch_list()[0]
        self.call("quick_launch_delete", item=first["id"])
        self.assertEqual([i["steps"][0]["ext"] for i in ui.quick_launch_list()], ["table"])


if __name__ == "__main__":
    unittest.main()
