"""server_origin() 环境变量与配置覆盖优先级测试。"""
import os
import sys
import tempfile
import unittest
from pathlib import Path
from unittest import mock

HERE = Path(__file__).resolve().parent
BACKEND = HERE.parent.parent / "backend"
for p in (str(HERE), str(BACKEND)):
    if p not in sys.path:
        sys.path.insert(0, p)

import main as vh_main  # noqa: E402


class ServerOriginTests(unittest.TestCase):
    def test_origin_precedence(self):
        with tempfile.TemporaryDirectory() as td:
            cfg_path = Path(td) / "config.ini"
            cfg_path.write_text("[VisuHive]\norigin = https://from-config.example\n", encoding="utf-8")

            with mock.patch.object(vh_main, "user_file", return_value=cfg_path):
                with mock.patch.dict(
                    os.environ,
                    {
                        "WINAUTO_VISUHIVE_ORIGIN": " https://from-winauto-env.example ",
                        "VISUHIVE_ORIGIN": "https://from-generic-env.example",
                    },
                    clear=True,
                ):
                    self.assertEqual(vh_main.server_origin(), "https://from-winauto-env.example")

                with mock.patch.dict(
                    os.environ,
                    {"VISUHIVE_ORIGIN": " https://from-generic-env.example "},
                    clear=True,
                ):
                    self.assertEqual(vh_main.server_origin(), "https://from-generic-env.example")

                with mock.patch.dict(os.environ, {}, clear=True):
                    self.assertEqual(vh_main.server_origin(), "https://from-config.example")

            missing_cfg = Path(td) / "missing.ini"
            with mock.patch.object(vh_main, "user_file", return_value=missing_cfg):
                with mock.patch.dict(os.environ, {}, clear=True):
                    self.assertEqual(vh_main.server_origin(), "https://visuhive.com")


if __name__ == "__main__":
    unittest.main()
