import ast
import os
import subprocess
import unittest
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import Mock, patch

import cli_runner


class HiddenCliProcessTests(unittest.TestCase):
    def assert_hidden(self, kwargs):
        self.assertEqual(kwargs["creationflags"] & cli_runner.CREATE_NO_WINDOW,
                         cli_runner.CREATE_NO_WINDOW)
        if os.name == "nt":
            startupinfo = kwargs["startupinfo"]
            self.assertTrue(startupinfo.dwFlags & subprocess.STARTF_USESHOWWINDOW)
            self.assertEqual(startupinfo.wShowWindow, subprocess.SW_HIDE)

    def test_every_subprocess_launch_uses_the_shared_hidden_policy(self):
        source = Path(cli_runner.__file__).read_text(encoding="utf-8")
        tree = ast.parse(source)
        launches = []
        for node in ast.walk(tree):
            if not isinstance(node, ast.Call) or not isinstance(node.func, ast.Attribute):
                continue
            if not isinstance(node.func.value, ast.Name) or node.func.value.id != "subprocess":
                continue
            if node.func.attr not in {"run", "Popen"}:
                continue
            launches.append(node)
            self.assertTrue(
                any(keyword.arg is None
                    and isinstance(keyword.value, ast.Call)
                    and isinstance(keyword.value.func, ast.Name)
                    and keyword.value.func.id == "_hidden_process_kwargs"
                    for keyword in node.keywords),
                f"subprocess.{node.func.attr} at line {node.lineno} bypasses the hidden-process policy",
            )
        self.assertGreaterEqual(len(launches), 5)

    def test_agy_management_call_is_direct_and_hidden(self):
        completed = SimpleNamespace(stdout=b"agy 1.2.3\n", stderr=b"")
        with patch.object(cli_runner.subprocess, "run", return_value=completed) as run:
            text = cli_runner._agy_call(Path("agy.exe"), ["--version"])

        self.assertEqual(text.strip(), "agy 1.2.3")
        argv = run.call_args.args[0]
        kwargs = run.call_args.kwargs
        self.assertEqual(argv, ["agy.exe", "--version"])
        self.assertFalse(kwargs.get("shell", False))
        self.assert_hidden(kwargs)

    def test_conversation_spawn_is_hidden_before_any_io(self):
        with patch.object(cli_runner, "_workspace", return_value=Path.cwd()), \
             patch.object(cli_runner.subprocess, "Popen", side_effect=OSError("probe")) as popen:
            with self.assertRaisesRegex(cli_runner.CliError, "启动失败"):
                cli_runner._run("agy", [], "", Mock(), lambda _event: None,
                                exe=Path("agy.exe"))

        kwargs = popen.call_args.kwargs
        self.assertFalse(kwargs.get("shell", False))
        self.assert_hidden(kwargs)


@unittest.skipUnless(os.name == "nt", "agy 的自带更新器只在 Windows 上闪窗口")
class AgyAutoUpdateTests(unittest.TestCase):
    """agy 自带的更新器会单开控制台闪黑窗口：环境里关掉它，改由我们无窗口地定期跑 agy update。"""

    def test_env_disables_agy_own_updater(self):
        self.assertEqual(cli_runner._env().get("AGY_CLI_DISABLE_AUTO_UPDATE"), "true")

    def test_update_runs_hidden_and_at_most_once_per_interval(self):
        import tempfile
        import threading
        with tempfile.TemporaryDirectory() as d:
            stamp = Path(d) / "agy-update.stamp"
            done = threading.Event()
            completed = SimpleNamespace(stdout=b"", stderr=b"")

            def fake_run(*args, **kwargs):
                done.set()
                return completed

            with patch.object(cli_runner, "user_file", return_value=stamp), \
                 patch.object(cli_runner.subprocess, "run", side_effect=fake_run) as run:
                cli_runner._agy_update_if_due(Path("agy.exe"))
                self.assertTrue(done.wait(5))
                cli_runner._agy_update_if_due(Path("agy.exe"))  # 30 分钟内第二次不再跑

            self.assertEqual(run.call_count, 1)
            self.assertEqual(run.call_args.args[0], ["agy.exe", "update"])
            self.assert_hidden_kwargs(run.call_args.kwargs)
            self.assertTrue(stamp.exists())

    def assert_hidden_kwargs(self, kwargs):
        HiddenCliProcessTests.assert_hidden(self, kwargs)


if __name__ == "__main__":
    unittest.main()
