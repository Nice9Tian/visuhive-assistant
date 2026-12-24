"""组件注册：方法 = MCP 工具别名、实例解析、文字描述、be_read 上限、状态摘要并进宿主快照。"""
import json
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

import core
import extensions
import registry
from registry import UserError


class McpComponentTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        root = Path(__file__).resolve().parents[1]
        extensions.mount([root / "extension" / "mcp" / "extension.ini", root / "extension" / "table" / "extension.ini"])
        cls.mcp = extensions.module("mcp")

    def tearDown(self):
        for name in [n for n in self.mcp.COMPONENTS if n.startswith("Zz")]:
            del self.mcp.COMPONENTS[name]
        for name in [n for n in self.mcp.TOOLS if n.startswith("__comp_")]:
            del self.mcp.TOOLS[name]

    def test_unloading_an_extension_drops_its_tools_and_components(self):
        registry.mounting = "zz_owner"
        try:
            self.mcp.component("ZzOwned", label="自己的")

            @self.mcp.tool("__comp_owned", "test", access="read", component="ZzOwned", method="be_read")
            def owned():
                return "x"

            @self.mcp.tool("__comp_borrowed", "test", access="use", component="ZzShared", method="ping")
            def borrowed():
                return "y"
        finally:
            registry.mounting = None

        @self.mcp.tool("__comp_other", "test", access="use", component="ZzShared", method="pong")
        def other():
            return "z"

        registry.forget_extension("zz_owner")
        self.assertNotIn("__comp_owned", self.mcp.TOOLS)
        self.assertNotIn("__comp_borrowed", self.mcp.TOOLS)
        self.assertIn("__comp_other", self.mcp.TOOLS)
        self.assertNotIn("ZzOwned", self.mcp.COMPONENTS)
        # 别人登记的组件留着，只少了指向被卸下工具的方法
        self.assertEqual(self.mcp.COMPONENTS["ZzShared"]["methods"], {"pong": "__comp_other"})

    def test_method_is_an_alias_of_the_tool_and_goes_through_the_gateway(self):
        @self.mcp.tool("__comp_say", "test", {"text": {"type": "string"}}, ["text"], access="use",
                       component="ZzSpeaker", method="say", describe="念出「{text}」")
        def say(text):
            return f"said {text}"

        with patch.object(self.mcp.access_control, "authorize") as authorize, patch.object(self.mcp.events, "emit"):
            self.assertEqual(self.mcp.call_method("ZzSpeaker", "say", {"text": "hi"}),
                             self.mcp.call_tool("__comp_say", {"text": "hi"}))
        self.assertEqual([c.args[:2] for c in authorize.call_args_list], [("__comp_say", "use")] * 2)
        with patch.object(self.mcp.access_control, "authorize", side_effect=UserError("Tag 拒绝")), \
             self.assertRaisesRegex(UserError, "Tag 拒绝"):
            self.mcp.call_method("ZzSpeaker", "say", {"text": "hi"})

    def test_describe_fills_the_template_or_falls_back(self):
        @self.mcp.tool("__comp_play", "test", {"text": {"type": "string"}}, access="use",
                       component="ZzMusic", method="say", describe="念出「{text}」")
        def play(text=""):
            return "ok"

        self.assertEqual(self.mcp.describe_call("ZzMusic", "say", {"text": "该下班了"}), "念出「该下班了」")
        self.assertEqual(self.mcp.describe_call("ZzMusic", "say", {}), "ZzMusic.say", "缺参数时退回原样")
        self.assertEqual(self.mcp.describe_call("ZzNothing", "play", {"n": 1}), "ZzNothing.play（n=1）")
        self.assertEqual(self.mcp.describe_call("ZzNothing", "play", instance="工作"), 'ZzNothing("工作").play')

    def test_unknown_component_and_method_are_reported(self):
        with self.assertRaisesRegex(UserError, "没有组件 ZzGhost"):
            self.mcp.call_method("ZzGhost", "play")

        @self.mcp.tool("__comp_only", "test", access="read", component="ZzOnly", method="be_read")
        def only():
            return {}

        with self.assertRaisesRegex(UserError, r"没有 ZzOnly\.play"):
            self.mcp.call_method("ZzOnly", "play")

    def test_instance_resolution(self):
        instances = [{"id": "page:a", "label": "工作"}]
        self.mcp.component("ZzTube", label="Tube", instances=lambda: list(instances), instance_arg="pageId")

        @self.mcp.tool("__comp_tube_play", "test", {"pageId": {"type": "string"}}, ["pageId"], access="use",
                       component="ZzTube", method="play", describe="在「{instance}」播放")
        def tube_play(pageId):
            return pageId

        with patch.object(self.mcp.access_control, "authorize"), patch.object(self.mcp.events, "emit"):
            self.assertEqual(self.mcp.call_method("ZzTube", "play"), "page:a", "只有一个就直接用")
            instances.append({"id": "page:b", "label": "休闲"})
            with self.assertRaisesRegex(UserError, "请写成"):
                self.mcp.call_method("ZzTube", "play")
            self.assertEqual(self.mcp.call_method("ZzTube", "play", instance="休闲"), "page:b")
            self.assertEqual(self.mcp.call_method("ZzTube", "play", instance="page:a"), "page:a")
            with self.assertRaisesRegex(UserError, "没有叫「娱乐」"):
                self.mcp.call_method("ZzTube", "play", instance="娱乐")
            instances.clear()
            with self.assertRaisesRegex(UserError, "没有打开的实例"):
                self.mcp.call_method("ZzTube", "play")

        instances.append({"id": "page:a", "label": "工作"})
        self.assertEqual(self.mcp.describe_call("ZzTube", "play"), "在「工作」播放", "只开一个时描述用它的名字")
        listed = next(c for c in self.mcp.list_components() if c["component"] == "ZzTube")
        self.assertEqual(listed["label"], "Tube")
        self.assertEqual(listed["methods"][0]["params"], {}, "实例参数不出现在方法参数里")
        self.assertEqual(listed["methods"][0]["required"], [])

    def test_be_read_and_be_write_access_and_limit(self):
        with self.assertRaisesRegex(ValueError, "be_read"):
            self.mcp.tool("__comp_bad_read", "t", access="use", component="ZzBad", method="be_read")
        with self.assertRaisesRegex(ValueError, "be_write"):
            self.mcp.tool("__comp_bad_write", "t", access="read", component="ZzBad", method="be_write")
        with self.assertRaisesRegex(ValueError, "英文驼峰"):
            self.mcp.tool("__comp_bad_name", "t", component="bad_name", method="x")

        @self.mcp.tool("__comp_big", "test", access="read", component="ZzBig", method="be_read")
        def big():
            return "x" * (self.mcp.BE_READ_LIMIT + 1)

        with patch.object(self.mcp.access_control, "authorize"), patch.object(self.mcp.events, "emit"), \
             self.assertRaisesRegex(UserError, "超过"):
            self.mcp.call_method("ZzBig", "be_read")

    def test_components_list_tool_includes_notebook(self):
        with patch.object(self.mcp.access_control, "authorize"), patch.object(self.mcp.events, "emit"):
            listed = json.loads(self.mcp.call_tool("components_list"))
        notebook = next(c for c in listed if c["component"] == "Notebook")
        self.assertEqual(notebook["label"], "AI 记事本")
        self.assertIsNone(notebook["instances"])
        methods = {m["method"]: m for m in notebook["methods"]}
        self.assertEqual(methods["be_read"]["access"], "read")
        self.assertEqual(methods["show"]["tool"], "notebook_show")
        self.assertEqual(self.mcp.describe_call("Notebook", "show", {"id": "plan"}), "把记事本切到「plan」")


class NotebookBeReadTests(unittest.TestCase):
    def test_be_read_returns_current_view_and_items(self):
        root = Path(__file__).resolve().parents[1]
        extensions.mount([root / "extension" / "mcp" / "extension.ini", root / "extension" / "table" / "extension.ini"])
        mcp, table = extensions.module("mcp"), extensions.module("table")
        with tempfile.TemporaryDirectory() as folder, patch.dict("os.environ", {"WINAUTO_DATA_DIR": folder}):
            table.notebook.load_local()
            with patch.object(mcp.access_control, "authorize"), patch.object(mcp.events, "emit"):
                state = json.loads(mcp.call_method("Notebook", "be_read"))
            self.assertIn("id", state["current"])
            self.assertTrue(any(item["id"] == "table" for item in state["items"]))


class ComponentStateTests(unittest.TestCase):
    def setUp(self):
        registry._component_states.clear()
        core.host_snapshot_update(pages=[{"id": "page:yt", "visible": True}, {"id": "page:other"}], windows=[], viewport={})

    def tearDown(self):
        registry._component_states.clear()

    def test_state_is_merged_into_snapshot_and_broadcast(self):
        with patch("registry.events.emit") as emit:
            registry.set_component_state("YouTubeMusic", "page:yt", {"audio": "playing"})
        emit.assert_called_once_with("component_state", {
            "component": "YouTubeMusic", "instance": "page:yt", "state": {"audio": "playing"}})
        pages = {p["id"]: p for p in core.host_snapshot()["pages"]}
        self.assertEqual(pages["page:yt"]["state"], {"audio": "playing"})
        self.assertNotIn("state", pages["page:other"])
        self.assertEqual(core.component_states(), [
            {"component": "YouTubeMusic", "instance": "page:yt", "state": {"audio": "playing"}}])

        with patch("registry.events.emit"):
            registry.set_component_state("YouTubeMusic", "page:yt", None)
        self.assertNotIn("state", core.host_snapshot()["pages"][0])

    def test_state_is_validated(self):
        with patch("registry.events.emit"):
            with self.assertRaisesRegex(UserError, "组件名"):
                registry.set_component_state("", "x", {})
            with self.assertRaisesRegex(UserError, "对象"):
                registry.set_component_state("A", "x", ["no"])
            with self.assertRaisesRegex(UserError, "超过"):
                registry.set_component_state("A", "x", {"v": "x" * registry.COMPONENT_STATE_LIMIT})


class ComponentManifestTests(unittest.TestCase):
    def _manifest(self, folder, ext_id, body):
        base = Path(folder) / ext_id
        base.mkdir()
        (base / "main.py").write_text("", encoding="utf-8")
        manifest = base / "extension.ini"
        manifest.write_text(f"[extension]\nid = {ext_id}\nshell = >=0.1.0,<0.2.0\nmodule = main.py\n{body}", encoding="utf-8")
        return manifest

    def test_component_section_is_parsed_and_validated(self):
        with tempfile.TemporaryDirectory() as folder:
            ext = extensions.parse(self._manifest(folder, "a", "[component]\nname = YouTubeMusic\nlabel = YouTube Music\n"))
            self.assertEqual(ext.component, {"name": "YouTubeMusic", "label": "YouTube Music"})
            self.assertIsNone(extensions.parse(self._manifest(folder, "b", "")).component)
            for bad in ("youtube", "You Tube", "Ytmusic_x", ""):
                with self.subTest(bad=bad), self.assertRaisesRegex(extensions.ExtensionError, "英文驼峰"):
                    extensions.parse(self._manifest(folder, f"c{abs(hash(bad))}", f"[component]\nname = {bad}\n"))

    def test_duplicate_component_names_are_rejected_at_mount(self):
        with tempfile.TemporaryDirectory() as folder:
            first = self._manifest(folder, "zzdupone", "[component]\nname = ZzDup\n")
            second = self._manifest(folder, "zzduptwo", "[component]\nname = ZzDup\n")
            with patch("extensions.registry.notify"):
                extensions.mount([first, second])
            self.addCleanup(lambda: [extensions._extensions.pop(i, None) for i in ("zzdupone", "zzduptwo")])
            self.assertEqual(extensions._extensions["zzdupone"].status, "mounted")
            self.assertNotEqual(extensions._extensions["zzduptwo"].status, "mounted")
            self.assertIn("重名", extensions._extensions["zzduptwo"].error)


if __name__ == "__main__":
    unittest.main()
