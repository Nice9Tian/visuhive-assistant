import threading
import unittest
from pathlib import Path
from unittest.mock import patch

import agent
import ai_client


class _ImmediateThread:
    def __init__(self, target, **_kwargs):
        self.target = target

    def start(self):
        self.target()


class _Mcp:
    def list_tools(self):
        return []

    def stdio_server(self, _context):
        return {"command": "python", "args": ["bridge.py"], "env": {}}

    def begin_activity(self, *_args, **_kwargs):
        return "activity"

    def end_activity(self, *_args, **_kwargs):
        return None


class ModelSelectionTests(unittest.TestCase):
    def setUp(self):
        self.chat = agent._new("Model test")
        agent._chats.clear()
        agent._chats[self.chat["id"]] = self.chat
        agent._current = self.chat["id"]
        agent._busy = False
        agent._busy_chat = ""
        agent._stop = threading.Event()

    def tearDown(self):
        agent._chats.clear()
        agent._current = ""
        agent._busy = False
        agent._busy_chat = ""

    def test_pipe_separated_models_are_exposed_in_order(self):
        config = {"route": "agy", "agyModel": " model-alpha |model-beta|| model-gamma ",
                  "model": "", "claudeModel": "", "codexModel": ""}
        self.assertEqual(ai_client.models_of(config), ["model-alpha", "model-beta", "model-gamma"])
        self.assertEqual(ai_client.public({**ai_client.DEFAULTS, **config, "apiKey": "", "source": "test"})["models"],
                         ["model-alpha", "model-beta", "model-gamma"])

    def test_selected_cli_model_reaches_the_runner(self):
        chosen = []

        def runner(_prompt, _system, **kwargs):
            chosen.append(kwargs["model"])
            return "conversation-1"

        config = {**ai_client.DEFAULTS, "route": "agy", "agyModel": "model-alpha|model-beta",
                  "source": "test", "apiKey": ""}
        mcp = _Mcp()
        with patch.object(agent.ai_client, "load", return_value=config), \
             patch.object(agent.cli_runner, "find", return_value=Path("agy.exe")), \
             patch.dict(agent.cli_runner.RUNNERS, {"agy": runner}), \
             patch.object(agent.attachments, "for_cli", return_value=([], [])), \
             patch.object(agent.extensions, "module", return_value=mcp), \
             patch.object(agent.threading, "Thread", _ImmediateThread), \
             patch.object(agent, "_system_prompt", return_value="system"), \
             patch.object(agent, "_save"), patch.object(agent, "_emit_list"), \
             patch.object(agent.events, "emit"), patch.object(agent, "set_state"):
            agent.send("hello", model="model-beta")

        self.assertEqual(chosen, ["model-beta"])
        self.assertEqual(self.chat["sessions"]["agy"], "conversation-1")


if __name__ == "__main__":
    unittest.main()
