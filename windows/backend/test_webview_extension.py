"""通用 WebView 扩展的持久模型、权限默认值与 MCP 门阀测试。"""
import importlib.util
import json
import os
import tempfile
import unittest
from pathlib import Path
from unittest import mock

import access_control
import extensions
from registry import UserError


class WebViewExtensionTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        root = Path(__file__).resolve().parent.parent
        extensions.mount([root / "extension" / "mcp" / "extension.ini"])
        spec = importlib.util.spec_from_file_location("winauto_test_webview", root / "extension" / "webview" / "main.py")
        cls.webview = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(cls.webview)
        cls.mcp = extensions.module("mcp")

    def setUp(self):
        self.directory = tempfile.TemporaryDirectory()
        self.environment = mock.patch.dict(os.environ, {"WINAUTO_DATA_DIR": self.directory.name})
        self.environment.start()
        self.webview.FILE = Path(self.directory.name) / "webviews.json"

    def tearDown(self):
        self.webview.load_plugins()
        with self.webview._state_lock:
            self.webview._adapter_states.clear()
            self.webview._audio_states.clear()
        self.environment.stop()
        self.directory.cleanup()

    def test_create_update_list_and_delete_clean_permission(self):
        page = self.webview.webview_create("Docs", "https://example.com/one")
        self.assertEqual(access_control.window_permissions_get(page["id"])["access"], "read")
        updated = self.webview.webview_update(page["id"], url="https://example.com/two", urls=[
            {"title": "One", "url": "https://example.com/one"},
            {"title": "Duplicate", "url": "https://example.com/one"},
        ])
        self.assertEqual(updated["url"], "https://example.com/two")
        self.assertEqual([item["url"] for item in updated["urls"]], [
            "https://example.com/two", "https://example.com/one",
        ])
        self.assertEqual(self.webview.webview_list()["pages"], [updated])
        self.webview.webview_delete(page["id"])
        self.assertEqual(self.webview.webview_list()["pages"], [])
        self.assertEqual(access_control.window_permissions_get(page["id"])["access"], "inherited")

    def test_rejects_non_http_and_corrupt_saved_pages(self):
        for url in ("file:///C:/secret.txt", "javascript:alert(1)", "https://"):
            with self.subTest(url=url), self.assertRaisesRegex(UserError, "http|https"):
                self.webview.webview_create("Unsafe", url)
        self.webview.FILE.write_text(json.dumps([
            {"id": "bad", "url": "https://example.com"},
            {"id": "webview:unsafe", "url": "file:///C:/secret.txt"},
        ]), encoding="utf-8")
        self.assertEqual(self.webview.webview_list()["pages"], [])

    def test_mcp_navigation_requires_explicit_use_permission(self):
        page = self.webview.webview_create("Docs", "https://example.com")
        with self.assertRaisesRegex(UserError, "只读窗口"):
            self.mcp.call_tool("webview_open_url", {"page_id": page["id"], "url": "https://example.org"})
        access_control.window_permissions_set(page["id"], "use")
        result = json.loads(self.mcp.call_tool(
            "webview_open_url", {"page_id": page["id"], "url": "https://example.org"},
        ))
        self.assertEqual(result["url"], "https://example.org")

    def _answer_next_read(self, answer):
        """模拟前端：收到 webview_read_request 就回答"""
        import threading
        import events
        queue = events.subscribe()

        def respond():
            try:
                while True:
                    event = json.loads(queue.get(timeout=3))
                    if event["event"] == "webview_read_request":
                        answer(event["data"])
                        return
            finally:
                events.unsubscribe(queue)
        thread = threading.Thread(target=respond, daemon=True)
        thread.start()
        return thread

    def test_read_asks_the_front_end_for_the_live_page(self):
        page = self.webview.webview_create("YouTubeMusic", "https://music.youtube.com/")
        live = {"pageId": page["id"], "url": "https://music.youtube.com/watch?v=abc", "documentTitle": "Song • Artist",
                "text": "Song", "controls": ["button：暂停"]}
        seen = []

        def answer(request):
            seen.append(request)
            self.webview.webview_read_result(request["requestId"], live)
        thread = self._answer_next_read(answer)
        result = self.webview.webview_read(page["id"])
        thread.join(3)
        self.assertEqual(result, live, "返回的是网页此刻的内容，不是保存的网址")
        self.assertEqual(seen[0]["pageId"], page["id"])
        self.assertFalse(self.webview.webview_read_result(seen[0]["requestId"], live), "同一请求只认第一份回答")

    def test_read_takes_playback_from_the_component_summary(self):
        page = self.webview.webview_create("YouTubeMusic", "https://music.youtube.com/")
        self.webview.webview_adapter_state(page["id"], "ytmusic", {
            "title": "Song", "artist": "Artist", "artwork": "https://example.com/a.jpg", "playing": True, "volume": 80})
        self.webview.webview_audio_state(page["id"], playing=True, muted=False)
        live = {"pageId": page["id"], "url": "https://music.youtube.com/watch?v=abc", "text": "Song"}
        thread = self._answer_next_read(lambda request: self.webview.webview_read_result(request["requestId"], live))
        result = self.webview.webview_read(page["id"])
        thread.join(3)
        self.assertEqual(result["state"], {"audio": "playing", "adapter": "YouTubeMusic", "title": "Song", "artist": "Artist",
                                           "playing": True, "volume": 80.0})
        # 快照失败但有适配器状态：照样返回；两样都没有才报错
        broken = {"pageId": page["id"], "snapshotError": "WebView 语义快照超时"}
        thread = self._answer_next_read(lambda request: self.webview.webview_read_result(request["requestId"], broken))
        self.assertEqual(self.webview.webview_read(page["id"])["state"]["title"], "Song")
        thread.join(3)
        self.webview.webview_adapter_state(page["id"], "", None)
        thread = self._answer_next_read(lambda request: self.webview.webview_read_result(request["requestId"], broken))
        with self.assertRaisesRegex(UserError, "语义快照超时"):
            self.webview.webview_read(page["id"])
        thread.join(3)

    def test_read_reports_errors_and_timeouts_instead_of_guessing(self):
        page = self.webview.webview_create("Docs", "https://example.com/")
        thread = self._answer_next_read(lambda request: self.webview.webview_read_result(request["requestId"], None, "WebView 已不存在"))
        with self.assertRaisesRegex(UserError, "WebView 已不存在"):
            self.webview.webview_read(page["id"])
        thread.join(3)
        with mock.patch.object(self.webview, "READ_TIMEOUT", 0.2):
            with self.assertRaisesRegex(UserError, "没有在"):
                self.webview.webview_read(page["id"])
        with self.assertRaisesRegex(UserError, "没有这个 WebView 分页"):
            self.webview.webview_read("webview:missing")
        thread = self._answer_next_read(lambda request: self.webview.webview_read_result(request["requestId"], {"text": "x" * 250_000}))
        with self.assertRaisesRegex(UserError, "200KB"):
            self.webview.webview_read(page["id"])
        thread.join(3)

    def test_read_tool_is_read_only_and_allowed_on_read_only_pages(self):
        tools = {tool["name"]: tool for tool in self.mcp.list_tools()}
        self.assertEqual(tools["webview_read"]["access"], "read")
        self.assertEqual(tools["webview_read"]["targetPageArg"], "page_id")
        self.assertIn("webview_read", tools["webview_pages"]["description"])
        page = self.webview.webview_create("Docs", "https://example.com/")
        self.assertEqual(access_control.window_permissions_get(page["id"])["access"], "read")
        thread = self._answer_next_read(lambda request: self.webview.webview_read_result(request["requestId"], {"pageId": page["id"], "text": "hello"}))
        result = json.loads(self.mcp.call_tool("webview_read", {"page_id": page["id"]}))
        thread.join(3)
        self.assertEqual(result["text"], "hello", "新网页默认只读，读取工具照样能用")

    # ------------------------------------------------------------ 子插件

    def _plugin(self, root, folder, plugin_ini, page_js="adapter.report({});", extra=None):
        base = Path(root) / folder
        base.mkdir(parents=True)
        (base / "plugin.ini").write_text(plugin_ini, encoding="utf-8")
        (base / "page.js").write_text(page_js, encoding="utf-8")
        for name, text in (extra or {}).items():
            (base / name).write_text(text, encoding="utf-8")
        return base

    GOOD = """[plugin]
name = DemoPlayer
label = Demo Player
webview = >=1.0.0,<2.0.0
hosts = player.example.com
page_script = page.js
[state]
title = text:100
playing = bool
[method.be_read]
access = read
[method.play]
action = play
access = use
describe = 在「{instance}」播放
"""

    def test_bundled_plugin_is_scanned_from_its_manifest(self):
        plugins, errors = self.webview.scan_plugins()
        self.assertEqual(errors, {})
        music = plugins["ytmusic"]
        self.assertEqual((music["name"], music["hosts"]), ("YouTubeMusic", ["music.youtube.com"]))
        self.assertEqual(set(music["methods"]), {"be_read", "play", "pause", "toggle", "next", "previous", "set_volume"})
        self.assertNotIn("artwork", music["summary"], "封面网址不进快照摘要")
        adapters = self.webview.webview_adapters()["adapters"]
        self.assertEqual([a["id"] for a in adapters], ["ytmusic"])
        self.assertEqual(adapters[0]["presenter"], "plugins/ytmusic/mini.js")
        self.assertEqual(adapters[0]["fields"]["volume"], {"type": "number", "min": 0.0, "max": 100.0})
        self.assertIn("adapter.handle", adapters[0]["script"])

    def test_incompatible_or_incomplete_plugins_are_rejected(self):
        with tempfile.TemporaryDirectory() as root:
            self._plugin(root, "good", self.GOOD)
            self._plugin(root, "future", self.GOOD.replace(">=1.0.0,<2.0.0", ">=2.0.0").replace("DemoPlayer", "FuturePlayer")
                         .replace("player.example.com", "future.example.com"))
            self._plugin(root, "nohosts", self.GOOD.replace("hosts = player.example.com\n", "").replace("DemoPlayer", "NoHosts"))
            self._plugin(root, "wildcard", self.GOOD.replace("player.example.com", "*.example.com").replace("DemoPlayer", "Wild"))
            self._plugin(root, "nostate", self.GOOD.split("[state]")[0].replace("DemoPlayer", "NoState").replace("player.", "nostate."))
            self._plugin(root, "badname", self.GOOD.replace("DemoPlayer", "demo_player").replace("player.", "badname."))
            self._plugin(root, "x-dupname", self.GOOD.replace("player.example.com", "other.example.com"))
            self._plugin(root, "x-duphost", self.GOOD.replace("DemoPlayer", "OtherPlayer"))
            self._plugin(root, "reserved", self.GOOD.replace("playing = bool", "audio = bool").replace("DemoPlayer", "Reserved")
                         .replace("player.", "reserved."))
            self._plugin(root, "escape", self.GOOD.replace("page_script = page.js", "page_script = ../good/page.js")
                         .replace("DemoPlayer", "Escape").replace("player.", "escape."))
            self._plugin(root, "badread", self.GOOD.replace("[method.be_read]\naccess = read", "[method.be_read]\naccess = use")
                         .replace("DemoPlayer", "BadRead").replace("player.", "badread."))
            plugins, errors = self.webview.scan_plugins(root)
        self.assertEqual(list(plugins), ["good"])
        self.assertRegex(errors["future"], "WebView >=2.0.0")
        self.assertRegex(errors["nohosts"], "缺少 hosts")
        self.assertRegex(errors["wildcard"], "精确主机名")
        self.assertRegex(errors["nostate"], r"\[state\]")
        self.assertRegex(errors["badname"], "英文驼峰")
        self.assertRegex(errors["x-dupname"], "组件名 DemoPlayer")
        self.assertRegex(errors["x-duphost"], "host player.example.com")
        self.assertRegex(errors["reserved"], "保留")
        self.assertRegex(errors["escape"], "跑出了子插件文件夹")
        self.assertRegex(errors["badread"], "be_read")

    def test_host_matching_is_exact(self):
        music = self.webview.PLUGINS["ytmusic"]
        for url in ("https://music.youtube.com/watch?v=1", "https://MUSIC.youtube.com./"):
            self.assertIs(self.webview.plugin_for_url(url), music, url)
        for url in ("https://music.youtube.com.evil.example/", "https://evilmusic.youtube.com/", "https://youtube.com/",
                    "file://music.youtube.com/x", "not a url"):
            self.assertIsNone(self.webview.plugin_for_url(url), url)

    def test_component_methods_go_through_the_registry_and_the_tag_gate(self):
        a = self.webview.webview_create("工作歌单", "https://music.youtube.com/")
        self.webview.webview_create("Docs", "https://example.com/")
        listed = {c["component"]: c for c in self.mcp.list_components()}["YouTubeMusic"]
        self.assertEqual(listed["label"], "YouTube Music")
        self.assertEqual(listed["instances"], [{"id": a["id"], "label": "工作歌单"}], "实例 = 网址属于该适配器的分页")
        self.assertIn("page_id", self.mcp.TOOLS["ytmusic_set_volume"]["inputSchema"]["properties"])
        self.assertEqual({m["method"]: m["params"] for m in listed["methods"]}["set_volume"],
                         {"volume": {"type": "number", "description": "音量 0–100"}}, "实例参数不出现在方法参数里")
        self.assertEqual(self.mcp.describe_call("YouTubeMusic", "play", {}, instance="工作歌单"), "在「工作歌单」播放 YouTube Music")

        read = json.loads(self.mcp.call_method("YouTubeMusic", "be_read"))
        self.assertEqual((read["pageId"], read["active"], read["state"]), (a["id"], False, None))
        self.webview.webview_adapter_state(a["id"], "ytmusic", {"title": "Song", "playing": True, "volume": 30})
        read = json.loads(self.mcp.call_method("YouTubeMusic", "be_read"))
        self.assertEqual(read["state"], {"title": "Song", "artist": None, "artwork": None, "playing": True, "volume": 30.0})

        with self.assertRaisesRegex(UserError, "只读窗口"):
            self.mcp.call_method("YouTubeMusic", "play")
        access_control.window_permissions_set(a["id"], "use")
        requests = []
        thread = self._answer_next(lambda request: (requests.append(request), self.webview.webview_adapter_result(
            request["requestId"], {"pageId": request["pageId"], "action": request["action"], "result": {"action": "set_volume"}})),
            "webview_adapter_request")
        result = json.loads(self.mcp.call_method("YouTubeMusic", "set_volume", {"volume": 55}))
        thread.join(3)
        self.assertEqual(result["action"], "set_volume")
        self.assertEqual(requests[0]["pageId"], a["id"])
        self.assertEqual((requests[0]["adapter"], requests[0]["action"], requests[0]["args"]), ("ytmusic", "set_volume", {"volume": 55}))

        b = self.webview.webview_create("另一个", "https://music.youtube.com/")
        with self.assertRaisesRegex(UserError, "有多个.*指明"):
            self.mcp.call_method("YouTubeMusic", "be_read")
        self.assertEqual(json.loads(self.mcp.call_method("YouTubeMusic", "be_read", instance="另一个"))["pageId"], b["id"])

    def test_actions_are_refused_when_the_page_left_the_adapter(self):
        page = self.webview.webview_create("Music", "https://music.youtube.com/")
        access_control.window_permissions_set(page["id"], "use")
        self.webview.webview_update(page["id"], url="https://music.youtube.com.evil.example/")
        with self.assertRaisesRegex(UserError, "现在不是 YouTube Music"):
            self.mcp.call_tool("ytmusic_play", {"page_id": page["id"]})
        self.webview.webview_update(page["id"], url="https://music.youtube.com/")
        thread = self._answer_next(lambda request: self.webview.webview_adapter_result(request["requestId"], None, "网页适配器没有回应"),
                                   "webview_adapter_request")
        with self.assertRaisesRegex(UserError, "网页适配器没有回应"):
            self.mcp.call_tool("ytmusic_pause", {"page_id": page["id"]})
        thread.join(3)

    def test_adapter_state_and_audio_become_the_page_summary_in_the_host_snapshot(self):
        import core
        import registry
        page = self.webview.webview_create("Music", "https://music.youtube.com/")
        other = self.webview.webview_create("Other", "https://music.youtube.com/")
        with mock.patch.object(core, "_host_snapshot", {"pages": [{"id": page["id"]}, {"id": other["id"]}], "windows": []}):
            self.webview.webview_adapter_state(page["id"], "ytmusic", {"title": "Song", "artist": "A", "artwork": "https://x/a.jpg",
                                                                      "playing": True, "volume": 50})
            self.webview.webview_audio_state(page["id"], playing=True, muted=False)
            pages = {p["id"]: p for p in core.host_snapshot()["pages"]}
            self.assertEqual(pages[page["id"]]["state"], {"adapter": "YouTubeMusic", "title": "Song", "artist": "A", "playing": True,
                                                          "volume": 50.0, "audio": "playing"})
            self.assertNotIn("state", pages[other["id"]], "多页面按 pageId 隔离")
            self.webview.webview_audio_state(page["id"], playing=True, muted=True)
            self.assertEqual(registry.page_states()[page["id"]]["audio"], "muted")
            with self.assertRaisesRegex(UserError, "没有声明字段"):
                self.webview.webview_adapter_state(page["id"], "ytmusic", {"cookie": "secret"})
            with self.assertRaisesRegex(UserError, "没有这个网页适配器"):
                self.webview.webview_adapter_state(page["id"], "ghost", {"title": "x"})
            self.webview.webview_adapter_state(page["id"], "", None)
            self.assertEqual(registry.page_states()[page["id"]], {"audio": "muted"}, "离开页面清掉适配器摘要")
            self.webview.webview_delete(page["id"])
            self.assertNotIn(page["id"], registry.page_states(), "删除分页清掉全部摘要")
            self.webview.webview_delete(other["id"])

    def _answer_next(self, answer, event_name):
        import threading
        import events
        queue = events.subscribe()

        def respond():
            try:
                while True:
                    event = json.loads(queue.get(timeout=3))
                    if event["event"] == event_name:
                        answer(event["data"])
                        return
            finally:
                events.unsubscribe(queue)
        thread = threading.Thread(target=respond, daemon=True)
        thread.start()
        return thread

    def test_create_never_exposes_inherited_page_when_storage_fails(self):
        with mock.patch.object(self.webview, "_save", side_effect=OSError("disk full")), self.assertRaises(OSError):
            self.webview.webview_create("Docs", "https://example.com")
        state = access_control.window_permissions_get()
        self.assertEqual(state["pages"], {})
        self.assertEqual(self.webview.webview_list()["pages"], [])


if __name__ == "__main__":
    unittest.main()
