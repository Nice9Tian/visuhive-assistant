import json
import os
import tempfile
import unittest
from pathlib import Path
from unittest import mock

import ui


class LayoutPresetsBackendTests(unittest.TestCase):
    def test_defaults_have_empty_preset_list(self):
        with tempfile.TemporaryDirectory() as directory, mock.patch.dict(
            os.environ, {"WINAUTO_DATA_DIR": directory}
        ):
            loaded = ui.ui_settings_get()
            self.assertEqual(loaded["layout_presets"], [])
            self.assertEqual(loaded["active_preset"], "")
            self.assertIsNone(loaded["default_layout_snapshot"])

    def test_valid_presets_active_preset_and_snapshot_persist_and_reload(self):
        with tempfile.TemporaryDirectory() as directory, mock.patch.dict(
            os.environ, {"WINAUTO_DATA_DIR": directory}
        ):
            presets = [
                {
                    "id": "preset:ai-immersive",
                    "name": "AI沉浸模式",
                    "hideOthers": True,
                    "items": [
                        {"id": "panel:table", "visible": True, "fill": True},
                        {"id": "panel:ai_voice", "visible": True, "fill": True},
                    ],
                },
                {
                    "id": "preset:custom-work",
                    "name": "日常工作",
                    "hideOthers": False,
                    "items": [
                        {
                            "id": "group:工具",
                            "visible": True,
                            "fill": False,
                            "x": 22,
                            "y": 12,
                            "w": 420,
                            "h": 260,
                            "folded": False,
                        }
                    ],
                },
            ]
            snapshot = {
                "layout": {
                    "panel:table": {"x": 22, "y": 12, "w": 600, "h": 400},
                    "group:工具": {"x": 22, "y": 430, "w": 300, "h": 180},
                },
                "hidden": ["panel:ai_voice"],
                "folds": {
                    "panel:table": {"collapsed": False, "w": 600, "h": 400},
                },
            }

            ui.ui_settings_set(
                layout_presets=presets,
                active_preset="preset:ai-immersive",
                default_layout_snapshot=snapshot,
            )
            saved = ui.ui_settings_get()
            self.assertEqual(saved["active_preset"], "preset:ai-immersive")
            self.assertEqual(saved["layout_presets"], presets)
            self.assertEqual(saved["default_layout_snapshot"], snapshot)

    def test_malformed_presets_and_unknown_fields_are_discarded_without_crashing(self):
        cleaned = ui._clean(
            {
                "layout_presets": [
                    "not-a-dict",
                    123,
                    {"id": "", "name": "缺id"},
                    {"id": "preset:no-name", "name": "   "},
                    {"id": True, "name": "布尔id"},
                    {
                        "id": "preset:good",
                        "name": "  合法预设  ",
                        "unknownTopField": "discard-me",
                        "hideOthers": 0,
                        "items": [
                            "bad-item",
                            {"id": ""},
                            {"id": False, "visible": True},
                            {
                                "id": "panel:table",
                                "visible": 1,
                                "fill": True,
                                "extraUnknown": "drop",
                                "x": "not-a-number",
                                "w": -50,
                                "h": 999999,
                            },
                            {
                                "id": "panel:table",
                                "visible": False,
                                "fill": False,
                            },
                            {
                                "id": "group:工具",
                                "visible": False,
                                "fill": False,
                                "x": 30.4,
                                "y": 40.6,
                                "w": 320.2,
                                "h": 180.8,
                                "folded": True,
                            },
                        ],
                    },
                    {
                        "id": "preset:good",
                        "name": "重复预设id应被丢弃",
                        "items": [],
                    },
                ],
                "active_preset": ["not-a-string"],
                "default_layout_snapshot": {
                    "unknownSnapshotKey": 42,
                    "layout": {
                        "ok": {"x": 10.2, "y": 20.7, "w": 300, "h": 200, "extra": 1},
                        "bad_coords": {"x": "oops", "y": 0, "w": 100, "h": 100},
                        "out_of_range": {"x": 0, "y": 0, "w": 50000, "h": 100},
                        "bool_coord": {"x": True, "y": 0, "w": 100, "h": 100},
                    },
                    "hidden": ["panel:a", "", None, True, "panel:a", "  panel:b  "],
                    "folds": {
                        "ok_fold": {"collapsed": 1, "w": 240, "h": 120, "extra": "ignore"},
                        "bad_fold": {"collapsed": False, "w": -10, "h": 100},
                        "bool_fold": {"collapsed": False, "w": True, "h": 100},
                    },
                },
            }
        )

        self.assertEqual(cleaned["active_preset"], "")
        self.assertEqual(
            cleaned["layout_presets"],
            [
                {
                    "id": "preset:good",
                    "name": "合法预设",
                    "hideOthers": False,
                    "items": [
                        {"id": "panel:table", "visible": True, "fill": True},
                        {
                            "id": "group:工具",
                            "visible": False,
                            "fill": False,
                            "x": 30,
                            "y": 41,
                            "w": 320,
                            "h": 181,
                            "folded": True,
                        },
                    ],
                }
            ],
        )
        self.assertEqual(
            cleaned["default_layout_snapshot"],
            {
                "layout": {"ok": {"x": 10, "y": 21, "w": 300, "h": 200}},
                "hidden": ["panel:a", "panel:b"],
                "folds": {"ok_fold": {"collapsed": True, "w": 240, "h": 120}},
            },
        )

    def test_corrupted_preset_fields_on_disk_do_not_crash_load(self):
        with tempfile.TemporaryDirectory() as directory, mock.patch.dict(
            os.environ, {"WINAUTO_DATA_DIR": directory}
        ):
            ui_file = Path(directory) / "ui.json"
            ui_file.write_text(
                json.dumps(
                    {
                        "layout_presets": "corrupted-not-a-list",
                        "active_preset": 999,
                        "default_layout_snapshot": ["corrupted-not-a-dict"],
                    }
                ),
                encoding="utf-8",
            )
            loaded = ui.ui_settings_get()
            self.assertEqual(loaded["layout_presets"], [])
            self.assertEqual(loaded["active_preset"], "")
            self.assertIsNone(loaded["default_layout_snapshot"])


if __name__ == "__main__":
    unittest.main()
