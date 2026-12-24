"""MCP 工具目录、访问类型和活动事件测试。"""
import unittest
import uuid
from pathlib import Path
from unittest.mock import patch

import extensions


class McpActivityTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        manifest = Path(__file__).resolve().parents[1] / "extension" / "mcp" / "extension.ini"
        extensions.mount([manifest])
        cls.mcp = extensions.module("mcp")

    def test_builtin_host_tools_declare_access(self):
        tools = {tool["name"]: tool for tool in self.mcp.list_tools()}
        self.assertEqual(tools["desktop_catalog"]["access"], "read")
        self.assertEqual(tools["desktop_snapshot"]["access"], "read")
        self.assertEqual(tools["desktop_navigate"]["access"], "use")

    def test_call_emits_start_and_successful_end(self):
        @self.mcp.tool("__test_read", "test", access="read", targets=["panel:table"])
        def test_read():
            return "ok"

        with patch.object(self.mcp.events, "emit") as emit:
            self.assertEqual(self.mcp.call_tool("__test_read", context={
                "agentId": "ai-chat:abc", "conversationId": "abc", "source": "api"
            }), "ok")
        first, second = emit.call_args_list
        self.assertEqual(first.args[0], "mcp_activity")
        start = first.args[1]
        uuid.UUID(start["operationId"])
        self.assertEqual(start["name"], "__test_read")
        self.assertEqual(start["access"], "read")
        self.assertEqual(start["targetPageIds"], ["panel:table"])
        self.assertEqual(start["agentId"], "ai-chat:abc")
        self.assertEqual(start["conversationId"], "abc")
        self.assertEqual(start["source"], "api")
        self.assertEqual(start["phase"], "start")
        self.assertEqual(second.args[0], "mcp_activity")
        self.assertEqual(second.args[1]["operationId"], start["operationId"])
        self.assertEqual(second.args[1]["phase"], "end")
        self.assertTrue(second.args[1]["success"])
        self.assertGreaterEqual(second.args[1]["durationMs"], 0)

    def test_failure_emits_unsuccessful_end(self):
        @self.mcp.tool("__test_failure", "test", access="write")
        def test_failure():
            raise RuntimeError("boom")

        with patch.object(self.mcp.events, "emit") as emit, self.assertRaisesRegex(RuntimeError, "boom"):
            self.mcp.call_tool("__test_failure")
        self.assertFalse(emit.call_args_list[-1].args[1]["success"])
        self.assertEqual(emit.call_args_list[-1].args[1]["access"], "write")

    def test_operations_have_unique_ids(self):
        @self.mcp.tool("__test_identity", "test")
        def identity():
            return "ok"

        ids = []
        with patch.object(self.mcp.events, "emit") as emit:
            self.mcp.call_tool("__test_identity")
            self.mcp.call_tool("__test_identity")
            ids = [call.args[1]["operationId"] for call in emit.call_args_list if call.args[1]["phase"] == "start"]
        self.assertEqual(len(ids), 2)
        self.assertNotEqual(ids[0], ids[1])

    def test_dynamic_target_page_comes_from_tool_argument(self):
        @self.mcp.tool(
            "__test_dynamic_target",
            "test",
            {"widget_id": {"type": "string"}},
            ["widget_id"],
            access="write",
            target_arg="widget_id",
        )
        def dynamic_target(widget_id):
            return widget_id

        with patch.object(self.mcp.events, "emit") as emit:
            self.mcp.call_tool("__test_dynamic_target", {"widget_id": "panel:clock"})
        self.assertEqual(emit.call_args_list[0].args[1]["targetPageIds"], ["panel:clock"])

    def test_active_snapshot_recovers_running_operation(self):
        with patch.object(self.mcp.events, "emit"):
            operation_id = self.mcp.begin_activity(
                "ai_chat_stream",
                "write",
                ["panel:ai_voice"],
                {"agentId": "ai-chat:restore", "conversationId": "restore", "source": "api"},
            )
            active = self.mcp.mcp_active_operations()
            self.assertEqual([item["operationId"] for item in active], [operation_id])
            self.assertEqual(active[0]["targetPageIds"], ["panel:ai_voice"])
            self.assertTrue(self.mcp.end_activity(operation_id, True))
            self.assertFalse(self.mcp.end_activity(operation_id, True))
            self.assertEqual(self.mcp.mcp_active_operations(), [])

    def test_stdio_server_propagates_agent_identity(self):
        previous = self.mcp.registry.server_port
        self.mcp.registry.server_port = 12345
        try:
            spec = self.mcp.stdio_server({"agentId": "ai-chat:xyz", "conversationId": "xyz"})
        finally:
            self.mcp.registry.server_port = previous
        self.assertEqual(spec["env"]["WINAUTO_MCP_AGENT_ID"], "ai-chat:xyz")
        self.assertEqual(spec["env"]["WINAUTO_MCP_CONVERSATION_ID"], "xyz")

    def test_rejects_unknown_access_type(self):
        with self.assertRaisesRegex(ValueError, "access"):
            self.mcp.tool("__test_invalid", "test", access="admin")


if __name__ == "__main__":
    unittest.main()
