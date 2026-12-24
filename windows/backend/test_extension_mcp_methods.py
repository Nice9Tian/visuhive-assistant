"""Issue #14 补上的组件方法：挂载真实扩展，经 MCP 注册表和 Tag 门阀调用，界面会收到同步事件。"""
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
from registry import UserError

ROOT = Path(__file__).resolve().parents[1]
MOUNTED = ["mcp", "clock", "glow", "auto_tracking", "shutdown", "key_monitor", "navigation", "weather"]


def _drain(queue, name):
    out = []
    while not queue.empty():
        item = json.loads(queue.get_nowait())
        if item["event"] == name:
            out.append(item["data"])
    return out


class ExtensionMcpMethodsTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        extensions.mount([ROOT / "extension" / ext_id / "extension.ini" for ext_id in MOUNTED])
        cls.mcp = extensions.module("mcp")

    def setUp(self):
        self.directory = tempfile.TemporaryDirectory()
        self.environment = mock.patch.dict(os.environ, {"WINAUTO_DATA_DIR": self.directory.name})
        self.environment.start()
        self.queue = events.subscribe()

    def tearDown(self):
        events.unsubscribe(self.queue)
        core.host_snapshot_update(pages=[], windows=[], viewport={})
        self.environment.stop()
        self.directory.cleanup()

    def test_components_are_listed_with_their_methods(self):
        listed = {c["component"]: {m["method"] for m in c["methods"]} for c in self.mcp.list_components()}
        expected = {
            "Clock": {"be_read", "set_style"},
            "Glow": {"be_read", "be_write"},
            "AutoTracking": {"be_read", "be_write"},
            "Shutdown": {"be_read", "schedule", "cancel"},
            "KeyMonitor": {"be_read", "start", "stop"},
            "Navigation": {"be_read", "go"},
            "Weather": {"be_read", "search", "set_location", "refresh"},
        }
        for name, methods in expected.items():
            with self.subTest(component=name):
                self.assertEqual(listed.get(name), methods)

    def test_clock_style_is_saved_and_pushed_to_the_panel(self):
        clocks = json.loads(self.mcp.call_method("Clock", "be_read"))["clocks"]
        self.assertEqual([(c["widget_id"], c["style"]) for c in clocks], [("panel:clock", "digital")])
        self.mcp.call_method("Clock", "set_style", {"style": "analog"})
        pushed = _drain(self.queue, "clock_settings")
        self.assertEqual([[c["style"] for c in p["clocks"]] for p in pushed], [["analog"]])
        self.assertEqual(json.loads(self.mcp.call_tool("clock_status"))["clocks"][0]["style"], "analog")
        with self.assertRaises(UserError):
            self.mcp.call_tool("clock_set_style", {"style": "sundial"})

    def test_clock_set_style_changes_only_the_named_clock(self):
        extensions.module("clock").settings_set([
            {"id": "1", "name": "时钟一", "zone": "", "style": "digital"},
            {"id": "2", "name": "东京", "zone": "Asia/Tokyo", "style": "digital"},
        ])
        self.mcp.call_tool("clock_set_style", {"style": "analog", "widget_id": "panel:clock:2"})
        clocks = json.loads(self.mcp.call_tool("clock_status"))["clocks"]
        self.assertEqual([(c["widget_id"], c["style"]) for c in clocks],
                         [("panel:clock", "digital"), ("panel:clock:2", "analog")])
        with self.assertRaisesRegex(UserError, "panel:clock:9"):
            self.mcp.call_tool("clock_set_style", {"style": "analog", "widget_id": "panel:clock:9"})

    def test_read_only_tag_blocks_writes_to_the_page(self):
        access_control.window_permissions_set("panel:clock", "read")
        with self.assertRaisesRegex(UserError, "只读"):
            self.mcp.call_tool("clock_set_style", {"style": "analog"})   # 没传 widget_id：门阀按缺省的时钟一看
        self.assertEqual(json.loads(self.mcp.call_tool("clock_status"))["clocks"][0]["style"], "digital")

    def test_glow_and_auto_tracking_only_change_what_is_passed(self):
        self.mcp.call_tool("glow_settings_set", {"excludedPages": ["panel:clock"]})
        saved = json.loads(self.mcp.call_tool("glow_settings_set", {"enabled": False}))
        self.assertEqual(saved, {"enabled": False, "excludedPages": ["panel:clock"], "excludedTools": []})
        self.assertEqual(len(_drain(self.queue, "glow_settings")), 2)

        rule = {"exe": r"C:\Tools\demo.exe", "class": "DemoWindow"}
        self.mcp.call_tool("auto_tracking_rules_set", {"targets": [rule]})
        saved = json.loads(self.mcp.call_tool("auto_tracking_rules_set", {"autoAdd": True}))
        self.assertEqual(saved, {"autoAdd": True, "targets": [rule], "blocked": []})
        self.assertEqual(_drain(self.queue, "auto_tracking_rules")[-1], saved)

    def test_shutdown_can_be_scheduled_read_and_cancelled(self):
        shutdown = extensions.module("shutdown")
        with mock.patch.object(shutdown.subprocess, "Popen") as popen:
            self.mcp.call_method("Shutdown", "schedule", {"hours": 1, "minutes": 30, "action": "Shutdown"})
            pending = json.loads(self.mcp.call_tool("shutdown_status"))["pending"]
            self.assertEqual(pending["action"], "Shutdown")
            self.assertGreater(pending["remainingSeconds"], 5300)
            self.assertIn("撤销", self.mcp.call_tool("shutdown_cancel"))
            self.assertEqual(popen.call_args_list[-1].args[0], ["shutdown", "/a"])
        self.assertEqual(json.loads(self.mcp.call_tool("shutdown_status")), {"pending": None})
        with self.assertRaisesRegex(UserError, "没有"):
            self.mcp.call_tool("shutdown_cancel")

    def test_navigation_reads_anchors_and_goes_through_the_gate(self):
        core.host_snapshot_update(pages=[
            {"id": "panel:weather", "label": "天气", "visible": True, "rect": {"x": 0, "y": 400}},
            {"id": "panel:clock", "label": "时钟", "visible": True, "rect": {"x": 0, "y": 0}},
            {"id": "panel:hidden", "label": "隐藏", "visible": False, "rect": {"x": 0, "y": 200}},
        ], viewport={"scrollY": 0})
        anchors = json.loads(self.mcp.call_tool("navigation_anchors"))["anchors"]
        self.assertEqual([a["id"] for a in anchors], ["panel:clock", "panel:weather"])
        self.mcp.call_method("Navigation", "go", {"widget_id": "panel:weather"})
        self.assertEqual(_drain(self.queue, "viewport_navigate"), [{"widgetId": "panel:weather", "behavior": "smooth"}])
        access_control.window_permissions_set("panel:weather", "read")
        with self.assertRaisesRegex(UserError, "只读"):
            self.mcp.call_tool("navigation_go", {"widget_id": "panel:weather"})

    def test_weather_location_change_is_pushed_to_the_panel(self):
        weather = extensions.module("weather")
        location = {"id": 1850147, "name": "东京", "admin1": "东京都", "country": "日本", "latitude": 35.69, "longitude": 139.69}
        with mock.patch.object(weather, "_request", side_effect=lambda host, endpoint, params:
                               location if endpoint == "v1/get" else (_ for _ in ()).throw(OSError("offline"))):
            result = json.loads(self.mcp.call_method("Weather", "set_location", {"location_id": 1850147}))
        self.assertEqual(result["location"]["name"], "东京")
        self.assertEqual(_drain(self.queue, "weather_location")[0]["location"]["id"], 1850147)


if __name__ == "__main__":
    unittest.main()
