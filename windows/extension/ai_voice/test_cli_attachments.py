import json
import os
import tempfile
import threading
import time
import unittest
from pathlib import Path
from unittest.mock import patch

import cli_runner


def _denied_result(conversation="conv-1"):
    return {"event": "result", "result": {"conversation_id": conversation, "response": "",
                                          "denied_actions": [{"display_name": "ViewFile"}]}}


def _answer_result(text, conversation="conv-1"):
    return {"event": "result", "result": {"conversation_id": conversation, "response": text}}


class StageImagesTests(unittest.TestCase):
    def setUp(self):
        self.directory = tempfile.TemporaryDirectory()
        self.root = Path(self.directory.name)
        self.workspace = self.root / "ai_workspace"
        self.workspace.mkdir()
        patcher = patch.object(cli_runner, "_workspace", return_value=self.workspace)
        patcher.start()
        self.addCleanup(patcher.stop)
        self.addCleanup(self.directory.cleanup)

    def test_images_outside_the_workspace_are_copied_inside(self):
        source = self.root / "ai_attachments" / "7dfdaaf2ae7a4a30__截图-20260921-135018.png"
        source.parent.mkdir()
        source.write_bytes(b"png-bytes")
        staged = cli_runner._stage_images([str(source)])
        self.assertEqual(len(staged), 1)
        copy = Path(staged[0])
        self.assertEqual(copy.parent, self.workspace / "attachments")
        self.assertTrue(copy.name.endswith("__截图-20260921-135018.png"))
        self.assertEqual(copy.read_bytes(), b"png-bytes")
        self.assertEqual(cli_runner._stage_images([str(source)]), staged)
        self.assertEqual(len(list(copy.parent.iterdir())), 1)

    def test_old_copies_are_pruned(self):
        folder = self.workspace / "attachments"
        folder.mkdir()
        stale = folder / "old.png"
        stale.write_bytes(b"x")
        old = time.time() - cli_runner.STAGED_KEEP_SECONDS - 60
        os.utime(stale, (old, old))
        source = self.root / "new.png"
        source.write_bytes(b"y")
        cli_runner._stage_images([str(source)])
        self.assertFalse(stale.exists())


class AgyDeniedRetryTests(unittest.TestCase):
    def setUp(self):
        self.directory = tempfile.TemporaryDirectory()
        self.addCleanup(self.directory.cleanup)
        workspace = Path(self.directory.name)
        for target, value in ((cli_runner, "find"), (cli_runner, "_workspace")):
            patcher = patch.object(target, value, return_value=workspace if value == "_workspace" else Path("agy.exe"))
            patcher.start()
            self.addCleanup(patcher.stop)

    def run_rounds(self, rounds, images=()):
        calls, events = [], []

        def fake_run(name, args, stdin_text, stop, on_json, **kwargs):
            calls.append((args, json.loads(stdin_text)["message"]["content"]))
            for event in rounds[len(calls) - 1]:
                on_json(event)
            return 0, ""

        with patch.object(cli_runner, "_run", side_effect=fake_run):
            session = cli_runner.run_agy("看图", "系统", images=images, stop=threading.Event(), on_event=events.append)
        return session, calls, events

    def test_denied_builtin_tool_gets_one_retry_in_the_same_conversation(self):
        session, calls, events = self.run_rounds([[_denied_result()], [_answer_result("改用 WinAuto 工具后的回复")]])
        self.assertEqual(session, "conv-1")
        self.assertEqual(len(calls), 2)
        self.assertNotIn("--conversation", calls[0][0])
        self.assertEqual(calls[1][0][calls[1][0].index("--conversation") + 1], "conv-1")
        self.assertIn("ViewFile", calls[1][1])
        self.assertIn("WinAuto", calls[1][1])
        self.assertEqual([e["text"] for e in events if e["type"] == "text"], ["改用 WinAuto 工具后的回复"])

    def test_second_denial_reports_an_error(self):
        with self.assertRaises(cli_runner.CliError) as caught:
            self.run_rounds([[_denied_result()], [_denied_result()]])
        self.assertIn("ViewFile", str(caught.exception))

    def test_normal_answer_does_not_retry(self):
        _, calls, _ = self.run_rounds([[_answer_result("直接回答")]])
        self.assertEqual(len(calls), 1)

    def test_prompt_lists_workspace_copies_not_original_paths(self):
        source = Path(self.directory.name) / "outside.png"
        source.write_bytes(b"img")
        _, calls, _ = self.run_rounds([[_answer_result("看到了")]], images=[str(source)])
        prompt = calls[0][1]
        self.assertIn(str(Path(self.directory.name) / "attachments"), prompt)
        self.assertNotIn(str(source), prompt)


if __name__ == "__main__":
    unittest.main()
