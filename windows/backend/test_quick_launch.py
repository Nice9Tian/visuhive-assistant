import json
import os
import tempfile
import textwrap
import unittest
from pathlib import Path
from unittest import mock

import events
import extensions
import registry
import ui


class QuickLaunchBackendTests(unittest.TestCase):
    def setUp(self):
        self._saved_extensions = dict(extensions._extensions)
        self._saved_commands = dict(registry.COMMANDS)

    def tearDown(self):
        with extensions._lock:
            extensions._extensions.clear()
            extensions._extensions.update(self._saved_extensions)
        registry.COMMANDS.clear()
        registry.COMMANDS.update(self._saved_commands)

    def _mount_fake_extension(
        self,
        root: Path,
        ext_id: str,
        name: str,
        *,
        category: str = "测试",
        order: int = 10,
        with_panel: bool = False,
        with_dialog: bool = False,
        detached: bool = False,
    ):
        ext_dir = root / ext_id
        ext_dir.mkdir(parents=True, exist_ok=True)
        panel_line = "panel = panel.html\n" if with_panel else ""
        if with_panel:
            (ext_dir / "panel.html").write_text("<div>panel</div>", encoding="utf-8")
        dialog_lines = ""
        if with_dialog:
            (ext_dir / "dialog.html").write_text("<div>dialog</div>", encoding="utf-8")
            detached_line = "detached = true\n" if detached else ""
            dialog_lines = f"dialog = dialog.html\n{detached_line}"
        (ext_dir / "extension.ini").write_text(
            textwrap.dedent(
                f"""\
                [extension]
                id = {ext_id}
                name = {name}
                category = {category}
                order = {order}
                shell = >=0.1.0,<0.2.0

                [web]
                {panel_line}
                [button.main]
                label = 打开{name}
                {dialog_lines}
                """
            ),
            encoding="utf-8",
        )
        (ext_dir / "main.py").write_text("", encoding="utf-8")
        extensions.mount([ext_dir / "extension.ini"])

    def test_quick_launch_stores_new_format_and_discards_legacy_or_corrupt_data(self):
        with tempfile.TemporaryDirectory() as directory, mock.patch.dict(
            os.environ, {"WINAUTO_DATA_DIR": directory}
        ):
            saved = ui.ui_settings_set(
                quick_launch=[
                    {
                        "id": "ql_valid",
                        "name": "  一键工作流  ",
                        "unknown_top": "discard-me",
                        "steps": [
                            {"type": "open", "ext": "alpha_ext", "extra": 123},
                            {"type": "click", "ext": "alpha_ext", "text": "  开始执行  ", "foo": "bar"},
                            # 旧格式（page / call）必须丢弃
                            {"type": "page", "ext": "alpha_ext"},
                            {"type": "call", "ext": "alpha_ext", "fn": "alpha_ext_start"},
                            # 坏数据必须丢弃
                            {"type": "click", "ext": "alpha_ext", "text": "   "},
                            {"type": "click", "ext": "alpha_ext", "text": "字" * 81},
                            {"type": "click", "ext": "alpha_ext", "text": True},
                            {"type": "open", "ext": "bad ext!"},
                            {"type": "unknown", "ext": "alpha_ext"},
                            "not-a-dict",
                        ],
                    },
                    {"id": "ql_legacy_only", "name": "仅旧步骤", "steps": [{"type": "page", "ext": "alpha_ext"}]},
                    {"id": "ql_empty_name", "name": "   ", "steps": [{"type": "open", "ext": "alpha_ext"}]},
                    {"id": "ql_empty_steps", "name": "无有效步骤", "steps": [{"type": "bad", "ext": "???"}]},
                    "corrupt-entry",
                    None,
                ]
            )
            expected = [
                {
                    "id": "ql_valid",
                    "name": "一键工作流",
                    "steps": [
                        {"type": "open", "ext": "alpha_ext"},
                        {"type": "click", "ext": "alpha_ext", "text": "开始执行"},
                    ],
                }
            ]
            self.assertEqual(saved["quick_launch"], expected)
            self.assertEqual(ui.quick_launch_list(), expected)

            # 直接往磁盘写入旧格式和损坏数据，验证 _load() 不崩溃且能清洗
            ui_path = Path(directory) / "ui.json"
            ui_path.write_text(
                json.dumps(
                    {
                        "theme": "B",
                        "quick_launch": [
                            {"name": "坏步骤项", "steps": "not-a-list"},
                            {"id": "ql_old", "name": "旧版遗留", "steps": [{"type": "call", "ext": "beta_ext", "fn": "run"}]},
                            {
                                "id": "ql_disk",
                                "name": "磁盘合法项",
                                "steps": [
                                    {"type": "open", "ext": "beta_ext", "junk": True},
                                    {"type": "click", "ext": "beta_ext", "text": "a" * 80},
                                ],
                            },
                        ],
                    },
                    ensure_ascii=False,
                ),
                encoding="utf-8",
            )
            reloaded = ui.ui_settings_get()
            self.assertEqual(
                reloaded["quick_launch"],
                [
                    {
                        "id": "ql_disk",
                        "name": "磁盘合法项",
                        "steps": [
                            {"type": "open", "ext": "beta_ext"},
                            {"type": "click", "ext": "beta_ext", "text": "a" * 80},
                        ],
                    }
                ],
            )

    def test_quick_launch_options_dynamically_lists_fake_extensions(self):
        with tempfile.TemporaryDirectory() as directory:
            with extensions._lock:
                extensions._extensions.clear()
            root = Path(directory)
            self._mount_fake_extension(
                root, "fake_panel", "假面板扩展", category="效率", order=20, with_panel=True, with_dialog=False
            )
            self._mount_fake_extension(
                root, "fake_dialog", "假弹窗扩展", category="工具", order=10, with_panel=False, with_dialog=True, detached=True
            )
            options = ui.quick_launch_options()
            options.pop("components")   # 组件方法清单另在 test_quick_launch_call.py 里测
            self.assertEqual(
                options,
                {
                    "extensions": [
                        {
                            "id": "fake_dialog",
                            "name": "假弹窗扩展",
                            "category": "工具",
                            "panel": False,
                            "dialog": True,
                            "detached": True,
                        },
                        {
                            "id": "fake_panel",
                            "name": "假面板扩展",
                            "category": "效率",
                            "panel": True,
                            "dialog": False,
                            "detached": False,
                        },
                    ]
                },
            )

    def test_saving_quick_launch_broadcasts_sse_event_and_removes_runner_command(self):
        self.assertNotIn("quick_launch_run", registry.COMMANDS)
        with tempfile.TemporaryDirectory() as directory, mock.patch.dict(
            os.environ, {"WINAUTO_DATA_DIR": directory}
        ):
            q = events.subscribe()
            while not q.empty():
                q.get_nowait()
            try:
                items = [
                    {
                        "id": "ql_1",
                        "name": "测试项",
                        "steps": [
                            {"type": "open", "ext": "fake_ext"},
                            {"type": "click", "ext": "fake_ext", "text": "确定"},
                        ],
                    }
                ]
                saved = ui.quick_launch_set(items)
                self.assertEqual(saved, items)
                payload = json.loads(q.get(timeout=1))
                self.assertEqual(payload["event"], "quick_launch")
                self.assertEqual(payload["data"], items)
            finally:
                events.unsubscribe(q)


if __name__ == "__main__":
    unittest.main()
