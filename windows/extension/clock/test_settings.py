import importlib.util
import json
import os
from pathlib import Path
import sys
import tempfile
import unittest
from unittest.mock import patch

ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT / "backend"))
spec = importlib.util.spec_from_file_location("clock_settings", Path(__file__).with_name("main.py"))
clock = importlib.util.module_from_spec(spec)
spec.loader.exec_module(clock)

DEFAULT = {"clocks": [{"id": "1", "name": "时钟一", "zone": "", "style": "digital", "icon": True}]}


class ClockSettingsTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.env = patch.dict(os.environ, {"WINAUTO_DATA_DIR": self.temp.name})
        self.env.start()
        self.addCleanup(self.temp.cleanup)
        self.addCleanup(self.env.stop)

    def path(self):
        return Path(self.temp.name, "clock.json")

    def test_default_is_one_local_clock(self):
        self.assertEqual(clock.settings_get(), DEFAULT)

    def test_several_clocks_roundtrip(self):
        clocks = [
            {"id": "1", "name": "东京", "zone": "Asia/Tokyo", "style": "digital", "icon": True},
            {"id": "2", "name": "", "zone": "America/New_York", "style": "analog", "icon": True},
        ]
        saved = clock.settings_set(clocks)
        self.assertEqual(saved["clocks"][1]["name"], "时钟二")  # 空名字补默认名
        self.assertEqual(clock.settings_get(), saved)
        self.assertFalse(Path(self.temp.name, "clock.json.tmp").exists())

    def test_invalid_input_preserves_previous(self):
        good = [{"id": "1", "name": "时钟一", "zone": "Asia/Shanghai", "style": "analog", "icon": True}]
        clock.settings_set(good)
        bad_inputs = [
            [],
            [{"id": "2", "name": "x", "zone": "", "style": "digital", "icon": True}],  # 时钟一不能删
            [{"id": "1", "zone": "", "style": "x"}],
            [{"id": "1", "zone": "../etc", "style": "digital", "icon": True}],
            [{"id": "1", "name": "长" * 21, "zone": "", "style": "digital", "icon": True}],
            [{"id": "1", "zone": ""}, {"id": "1", "zone": ""}],
            [{"id": "1"}] + [{"id": str(i)} for i in range(2, 10)],
            "nope",
        ]
        for value in bad_inputs:
            with self.subTest(value=value):
                with self.assertRaises(clock.UserError):
                    clock.settings_set(value)
                self.assertEqual(clock.settings_get(), {"clocks": good})

    def test_legacy_style_only_api(self):
        clock.settings_set([
            {"id": "1", "name": "时钟一", "zone": "", "style": "digital", "icon": True},
            {"id": "3", "name": "美东", "zone": "America/New_York", "style": "digital", "icon": True},
        ])
        clock.settings_set(style="analog")
        result = clock.settings_get()["clocks"]
        self.assertEqual([c["style"] for c in result], ["analog", "digital"])
        with self.assertRaises(clock.UserError):
            clock.settings_set(style="invalid")

    def test_old_file_format_migrates(self):
        self.path().write_text('{"style":"analog"}', encoding="utf-8")
        self.assertEqual(clock.settings_get(), {"clocks": [{"id": "1", "name": "时钟一", "zone": "", "style": "analog", "icon": True}]})

    def test_corrupt_settings_recover(self):
        for value in ("{", "null", "[]", '{"style":"unknown"}', '{"clocks":"x"}', '{"clocks":[]}', '{"clocks":[1,{"id":"Bad!"}]}'):
            with self.subTest(value=value):
                self.path().write_text(value, encoding="utf-8")
                self.assertEqual(clock.settings_get(), DEFAULT)

    def test_partially_corrupt_list_keeps_good_clocks_and_first_on_top(self):
        self.path().write_text(json.dumps({"clocks": [
            {"id": "2", "name": "美东", "zone": "America/New_York", "style": "analog", "icon": True},
            {"id": "2", "name": "重复", "zone": ""},
            {"id": "1", "name": "", "zone": "../bad", "style": "digital", "icon": True},
        ]}), encoding="utf-8")
        self.assertEqual(clock.settings_get(), {"clocks": [
            {"id": "1", "name": "时钟一", "zone": "", "style": "digital", "icon": True},
            {"id": "2", "name": "美东", "zone": "America/New_York", "style": "analog", "icon": True},
        ]})

    def test_icon_toggle(self):
        saved = clock.settings_set([{"id": "1", "zone": "Asia/Tokyo", "style": "digital", "icon": False},
                                    {"id": "2", "zone": "America/New_York", "style": "digital"}])
        self.assertEqual([c["icon"] for c in saved["clocks"]], [False, True])  # 没写就显示
        self.assertEqual(clock.settings_get(), saved)
        with self.assertRaises(clock.UserError):
            clock.settings_set([{"id": "1", "zone": "", "style": "digital", "icon": "yes"}])
        self.path().write_text('{"clocks":[{"id":"1","icon":"bad"}]}', encoding="utf-8")
        self.assertTrue(clock.settings_get()["clocks"][0]["icon"])

    def test_extension_loads(self):
        import extensions
        here = Path(__file__).resolve().parent
        self.assertIn("clock", extensions.mount([here.parent / "mcp" / "extension.ini", here / "extension.ini"]))
        module = extensions.module("clock")
        self.assertEqual(module.settings_get(), DEFAULT)
        mcp = extensions.module("mcp")
        methods = {c["component"]: c for c in mcp.list_components()}["Clock"]["methods"]
        self.assertEqual({m["method"] for m in methods}, {"be_read", "set_style"})

        # 组件 Clock：读出每个时钟（带分页 id），只改指定的那一个，推 clock_settings 给界面
        module.settings_set([
            {"id": "1", "name": "时钟一", "zone": "", "style": "digital"},
            {"id": "2", "name": "东京", "zone": "Asia/Tokyo", "style": "digital"},
        ])
        status = mcp.TOOLS["clock_status"]["fn"]()
        self.assertEqual([c["widget_id"] for c in status["clocks"]], ["panel:clock", "panel:clock:2"])
        self.assertEqual(mcp.TOOLS["clock_set_style"]["targetPageArg"], "widget_id")
        with patch.object(module.events, "emit") as emit:
            saved = mcp.TOOLS["clock_set_style"]["fn"]("analog", "panel:clock:2")
        self.assertEqual([c["style"] for c in saved["clocks"]], ["digital", "analog"])
        self.assertEqual(saved["clocks"][1]["zone"], "Asia/Tokyo")
        emit.assert_called_once_with("clock_settings", saved)
        self.assertEqual(module.settings_get(), saved)
        with self.assertRaises(module.UserError):
            mcp.TOOLS["clock_set_style"]["fn"]("analog", "panel:clock:9")


if __name__ == "__main__":
    unittest.main()
