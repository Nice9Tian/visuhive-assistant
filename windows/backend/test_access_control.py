import os
import tempfile
import unittest
from unittest import mock

import access_control
import extensions
from registry import UserError


class AccessControlTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        manifest = os.path.join(os.path.dirname(__file__), "..", "extension", "mcp", "extension.ini")
        extensions.mount([manifest])
        cls.mcp = extensions.module("mcp")

    def setUp(self):
        self.directory = tempfile.TemporaryDirectory()
        self.environment = mock.patch.dict(os.environ, {"WINAUTO_DATA_DIR": self.directory.name})
        self.environment.start()

    def tearDown(self):
        self.environment.stop()
        self.directory.cleanup()

    def test_read_tag_blocks_write_and_use_before_function_runs(self):
        called = []

        @self.mcp.tool("__permission_write", "test", access="write", targets=["page:web"])
        def write():
            called.append(True)
            return "unsafe"

        access_control.window_permissions_set("page:web", "read")
        with self.assertRaisesRegex(UserError, "只读窗口"):
            self.mcp.call_tool("__permission_write")
        self.assertEqual(called, [])
        access_control.window_permissions_set("page:web", "use")
        self.assertEqual(self.mcp.call_tool("__permission_write"), "unsafe")
        self.assertEqual(called, [True])

    def test_read_tools_remain_available_on_read_only_page(self):
        @self.mcp.tool("__permission_read", "test", access="read", targets=["page:web"])
        def read():
            return "visible"

        access_control.window_permissions_set("page:web", "read")
        self.assertEqual(self.mcp.call_tool("__permission_read"), "visible")

    def test_page_and_folder_permissions_synchronize_both_directions(self):
        folder = os.path.join(self.directory.name, "workspace")
        result = access_control.window_permissions_set("page:web", "read", [folder])
        key = os.path.normcase(os.path.abspath(folder))
        self.assertEqual(result["state"]["folders"][key]["access"], "read")
        access_control.folder_permissions_set(folder, "write")
        self.assertEqual(access_control.window_permissions_get("page:web")["access"], "use")
        access_control.window_permissions_set("page:web", "read")
        state = access_control.window_permissions_get()
        self.assertEqual(state["folders"][key]["access"], "read")

    def test_unmarked_legacy_page_is_compatible(self):
        access_control.authorize("legacy", "use", ["panel:legacy"])
        self.assertEqual(access_control.window_permissions_get("panel:legacy")["access"], "inherited")

    def test_clear_restores_inheritance_and_unlinks_folders(self):
        folder = os.path.join(self.directory.name, "workspace")
        access_control.window_permissions_set("page:web", "use", [folder])
        result = access_control.window_permissions_clear("page:web")
        key = os.path.normcase(os.path.abspath(folder))
        self.assertEqual(result["access"], "inherited")
        self.assertEqual(result["state"]["folders"][key]["pageIds"], [])
        self.assertEqual(access_control.window_permissions_get("page:web")["access"], "inherited")


if __name__ == "__main__":
    unittest.main()
