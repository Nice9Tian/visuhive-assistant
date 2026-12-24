"""Extension 壳版本契约的无依赖单元测试。"""
import tempfile
import unittest
from pathlib import Path

import extensions


class ShellVersionTests(unittest.TestCase):
    def test_accepts_supported_range(self):
        self.assertTrue(extensions._shell_compatible(">=0.1.0,<0.2.0", "0.1.0"))
        self.assertTrue(extensions._shell_compatible(">=0.1.0, <0.2.0", "0.1.9"))

    def test_rejects_unsupported_range(self):
        self.assertFalse(extensions._shell_compatible(">=0.2.0,<1.0.0", "0.1.9"))
        self.assertFalse(extensions._shell_compatible("0.1.1", "0.1.0"))

    def test_rejects_invalid_versions(self):
        for value in ("", "0.1", "v0.1.0", "0.1.x"):
            with self.subTest(value=value), self.assertRaises(extensions.ExtensionError):
                extensions._shell_compatible(value, "0.1.0")

    def test_manifest_requires_compatible_shell_range(self):
        with tempfile.TemporaryDirectory() as folder:
            base = Path(folder)
            (base / "main.py").write_text("", encoding="utf-8")
            manifest = base / "extension.ini"
            manifest.write_text("[extension]\nid = sample\nmodule = main.py\n", encoding="utf-8")
            with self.assertRaisesRegex(extensions.ExtensionError, "缺少.*shell"):
                extensions.parse(manifest)

            manifest.write_text(
                "[extension]\nid = sample\nshell = >=9.0.0,<10.0.0\nmodule = main.py\n",
                encoding="utf-8",
            )
            with self.assertRaisesRegex(extensions.ExtensionError, "当前壳版本"):
                extensions.parse(manifest)

    def test_manifest_rejects_unknown_web_appearance(self):
        with tempfile.TemporaryDirectory() as folder:
            base = Path(folder)
            (base / "main.py").write_text("", encoding="utf-8")
            manifest = base / "extension.ini"
            manifest.write_text(
                "[extension]\nid = sample\nshell = >=0.1.0,<0.2.0\nmodule = main.py\n"
                "[web]\nappearance = invisible\n",
                encoding="utf-8",
            )
            with self.assertRaisesRegex(extensions.ExtensionError, "appearance"):
                extensions.parse(manifest)

    def test_manifest_rejects_unknown_layout_mode(self):
        with tempfile.TemporaryDirectory() as folder:
            base = Path(folder)
            (base / "main.py").write_text("", encoding="utf-8")
            manifest = base / "extension.ini"
            manifest.write_text(
                "[extension]\nid = sample\nshell = >=0.1.0,<0.2.0\nmodule = main.py\n"
                "[web]\nlayout = absolute\n",
                encoding="utf-8",
            )
            with self.assertRaisesRegex(extensions.ExtensionError, "layout"):
                extensions.parse(manifest)

    def test_detached_dialog_manifest_is_typed_and_bounded(self):
        with tempfile.TemporaryDirectory() as folder:
            base = Path(folder)
            (base / "main.py").write_text("", encoding="utf-8")
            manifest = base / "extension.ini"
            manifest.write_text(
                "[extension]\nid = sample\nshell = >=0.1.0,<0.2.0\nmodule = main.py\n"
                "[button.tool]\nlabel = Tool\ndialog = tool\ndetached = true\n"
                "window_width = 640\nwindow_height = 480\n",
                encoding="utf-8",
            )
            button = extensions.parse(manifest).buttons[0]
            self.assertIs(button["detached"], True)
            self.assertEqual(button["window_width"], 640)
            self.assertEqual(button["window_height"], 480)

            manifest.write_text(
                "[extension]\nid = sample\nshell = >=0.1.0,<0.2.0\nmodule = main.py\n"
                "[button.tool]\ndetached = true\nwindow_width = 200\n",
                encoding="utf-8",
            )
            with self.assertRaisesRegex(extensions.ExtensionError, "必须声明 dialog|window_width"):
                extensions.parse(manifest)


if __name__ == "__main__":
    unittest.main()
