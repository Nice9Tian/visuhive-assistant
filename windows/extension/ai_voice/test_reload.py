"""运行中更新（热重载）时 ai_voice 的退出钩子：停掉正在回复的一轮、交接定时播报和没叫醒的计划任务。

跑法：PYTHONPATH=backend python -m unittest discover -s extension/ai_voice -p "test_*.py"
"""
import importlib.util
import os
import sys
import tempfile
import threading
import time
import unittest
from pathlib import Path
from unittest.mock import patch

import agent
import ai_client
import cli_runner
import registry


class _Mcp:
    def list_tools(self):
        return []

    def stdio_server(self, _context):
        return {"command": "python", "args": ["bridge.py"], "env": {}}

    def begin_activity(self, *_args, **_kwargs):
        return "activity"

    def end_activity(self, *_args, **_kwargs):
        return None

    def tool(self, *_args, **_kwargs):
        return lambda fn: fn


def _isolate_agent(test):
    """对话文件写到临时目录：测试不能碰用户数据目录里的对话。"""
    tmp = tempfile.TemporaryDirectory()
    test.addCleanup(tmp.cleanup)
    p = patch.object(agent, "_dir", return_value=Path(tmp.name))
    p.start()
    test.addCleanup(p.stop)


def _reset_agent():
    agent._chats.clear()
    agent._current = ""
    agent._busy = False
    agent._busy_chat = ""
    agent._stop = threading.Event()
    agent._closing = False
    agent._reply_thread = None
    agent._pending_wakes.clear()
    registry._process_state.pop(agent._WAKES, None)


class AgentShutdownTests(unittest.TestCase):
    def setUp(self):
        _isolate_agent(self)
        _reset_agent()
        self.chat = agent._new("Reload test")
        agent._chats[self.chat["id"]] = self.chat
        agent._current = self.chat["id"]
        self.addCleanup(_reset_agent)

    def _send_with(self, runner):
        config = {**ai_client.DEFAULTS, "route": "agy", "agyModel": "m", "source": "test", "apiKey": ""}
        patches = [patch.object(agent.ai_client, "load", return_value=config),
                   patch.object(agent.cli_runner, "find", return_value=Path("agy.exe")),
                   patch.dict(agent.cli_runner.RUNNERS, {"agy": runner}),
                   patch.object(agent.attachments, "for_cli", return_value=([], [])),
                   patch.object(agent.extensions, "module", return_value=_Mcp()),
                   patch.object(agent, "_system_prompt", return_value="system"),
                   patch.object(agent, "_emit_list"), patch.object(agent.events, "emit"),
                   patch.object(agent, "set_state")]
        for p in patches:
            p.start()
            self.addCleanup(p.stop)
        self.saved = []
        save = patch.object(agent, "_save", side_effect=lambda chat: self.saved.append(chat["id"]))
        save.start()
        self.addCleanup(save.stop)
        agent.send("hello")

    def test_shutdown_stops_inflight_reply_and_waits_for_it(self):
        started, stopped = threading.Event(), threading.Event()

        def runner(_prompt, _system, *, stop, **_kwargs):
            # 和 cli_runner 一样：stop 一亮就结束（真的 CLI 由 _run 的 watch 线程 taskkill 掉）
            started.set()
            if stop.wait(10):
                time.sleep(0.2)   # 收尾要一点时间：shutdown 必须等它
                stopped.set()
            return ""

        self._send_with(runner)
        self.assertTrue(started.wait(5))
        thread = agent._reply_thread
        self.assertTrue(thread.is_alive())
        agent.shutdown(handover=True, timeout=5)
        self.assertTrue(stopped.is_set(), "退出钩子要停掉正在回复的一轮")
        self.assertFalse(thread.is_alive(), "退出钩子要等回复线程收尾")
        self.assertIn(self.chat["id"], self.saved, "停下的一轮要在新模块读盘之前存好")
        self.assertFalse(agent._busy)
        with self.assertRaises(registry.UserError):
            agent.send("again")   # 卸下之后旧模块不再开新的一轮

    def test_pending_wake_is_handed_to_reloaded_module(self):
        agent._busy = True   # 正在回复别的话：叫醒要排队等
        with patch.object(agent, "_switch"), patch.object(agent, "notify") as notify:
            agent.wake(self.chat["id"], "[计划任务] 到点了")
            self.assertEqual(len(agent._pending_wakes), 1)
            agent.shutdown(handover=True, timeout=1)
            self.assertEqual(registry.process_state(agent._WAKES, list), [[self.chat["id"], "[计划任务] 到点了"]])
            time.sleep(1.5)   # 等的线程看到已经交接，自己退出，不弹「没能叫醒」
            notify.assert_not_called()
        # 新模块的启动钩子接着叫醒
        agent._closing = False
        agent._busy = False
        with patch.object(agent, "wake") as wake:
            agent.resume_wakes()
        wake.assert_called_once_with(self.chat["id"], "[计划任务] 到点了")
        self.assertEqual(registry.process_state(agent._WAKES, list), [])

    def test_app_exit_does_not_hand_over_wakes(self):
        agent._busy = True
        with patch.object(agent, "_switch"), patch.object(agent, "notify"):
            agent.wake(self.chat["id"], "到点了")
            agent.shutdown(handover=False, timeout=1)
        self.assertEqual(registry.process_state(agent._WAKES, list), [])
        self.assertEqual(agent._pending_wakes, [])


class StragglerTests(unittest.TestCase):
    """更新前没在 SHUTDOWN_WAIT 内停下的那一轮：新模块读对话、开新的一轮之前要等它存盘。"""

    def setUp(self):
        _isolate_agent(self)
        _reset_agent()
        self.addCleanup(_reset_agent)
        self.addCleanup(registry._process_state.pop, agent._STRAGGLER, None)
        self.release = threading.Event()

    def _slow_reply(self):
        def run():
            self.release.wait(5)
            # 旧模块收尾时把这一轮存盘
            agent._path("oldround").write_text(
                '{"id": "oldround", "title": "旧的一轮", "messages": [{"role": "user", "content": "hi"}]}', encoding="utf-8")
        thread = threading.Thread(target=run, daemon=True)
        thread.start()
        return thread

    def test_shutdown_hands_over_a_reply_that_did_not_stop_in_time(self):
        agent._reply_thread = self._slow_reply()
        agent.shutdown(handover=True, timeout=0.05)
        self.assertIs(registry.process_state(agent._STRAGGLER, dict)["thread"], agent._reply_thread)
        # 新模块：还在收尾时不开新的一轮（计划任务的唤醒按「还在回复」重试）。对话已经在内存里，send 不再去读文件
        agent._closing = False
        agent._chats["c1"] = agent._new("已有对话") | {"id": "c1"}
        agent._current = "c1"
        with patch.object(agent.ai_client, "load", return_value={"route": "api", "baseUrl": "x", "apiKey": "k"}), \
             patch.object(agent.attachments, "blocks", return_value=[]), \
             patch.object(agent.extensions, "module", return_value=_Mcp()), \
             self.assertRaisesRegex(agent.UserError, "还在回复"):
            agent.send("新问题")
        # 读对话前等它存盘：读到的是有这一轮的文件
        agent._chats.clear()
        agent._current = ""
        threading.Timer(0.1, self.release.set).start()
        agent._load_all()
        self.assertIn("oldround", agent._chats)
        self.assertNotIn("thread", registry.process_state(agent._STRAGGLER, dict))

    def test_app_exit_does_not_hand_over_the_reply(self):
        agent._reply_thread = self._slow_reply()
        agent.shutdown(handover=False, timeout=0.05)
        self.release.set()
        self.assertNotIn("thread", registry.process_state(agent._STRAGGLER, dict))


class CliStopTests(unittest.TestCase):
    def test_stop_kills_running_cli_process(self):
        """停止事件会结束正在跑的 CLI 子进程（退出钩子停回复靠的就是这一条）。"""
        stop = threading.Event()
        argv = [sys.executable, "-c", "import time; time.sleep(60)"]
        result = {}
        with tempfile.TemporaryDirectory() as tmp, \
             patch.object(cli_runner, "_command", return_value=argv), \
             patch.object(cli_runner, "_workspace", return_value=Path(tmp)), \
             patch.object(cli_runner, "_env", return_value=dict(os.environ)):
            worker = threading.Thread(target=lambda: result.update(
                out=cli_runner._run("claude", [], "", stop, lambda _obj: None, exe=Path(sys.executable))))
            started = time.time()
            worker.start()
            time.sleep(0.5)
            stop.set()
            worker.join(10)
        self.assertFalse(worker.is_alive(), "停止后 CLI 进程要被结束")
        self.assertLess(time.time() - started, 10)
        self.assertIn("out", result)


def _load_main():
    """在 registry.mounting = "ai_voice" 下执行一份 main.py（和 extensions.py 挂载时一样，钩子记在 ai_voice 名下）。"""
    spec = importlib.util.spec_from_file_location("ai_voice_main_reload_test", Path(__file__).with_name("main.py"))
    module = importlib.util.module_from_spec(spec)
    registry.mounting = "ai_voice"
    try:
        with patch("extensions.module", return_value=_Mcp()):
            spec.loader.exec_module(module)
    finally:
        registry.mounting = None
    return module


class BroadcastReloadTests(unittest.TestCase):
    def setUp(self):
        _isolate_agent(self)
        _reset_agent()
        registry._process_state.pop("ai_voice.resume", None)
        self.addCleanup(_reset_agent)
        self.addCleanup(registry.forget_extension, "ai_voice")
        self.addCleanup(registry._process_state.pop, "ai_voice.resume", None)

    def test_reload_keeps_broadcast_running(self):
        old = _load_main()
        with patch.object(old, "_do_broadcast") as first:
            old.broadcast_start("1", "0")
        first.assert_called_once()
        next_at = old._broadcast["next_at"]
        # 运行中更新：只跑 ai_voice 的退出钩子，unloading() == "ai_voice"
        registry.run_extension_shutdown("ai_voice")
        self.assertIsNone(old._broadcast_stop)
        registry.forget_extension("ai_voice")
        agent._closing = False   # 测试里 agent 模块没重新 import
        new = _load_main()
        self.assertIsNone(new._broadcast)   # 重新 import 后模块里是空的
        with patch.object(new, "_do_broadcast") as again:
            new.resume_after_reload()
            self.addCleanup(new._stop_broadcast_timer)
            again.assert_not_called()   # 按原来的下次时间接着播，不立即补播
        self.assertEqual(new._broadcast["next_at"], next_at)
        self.assertEqual(registry.get_state()["broadcast"]["active"], True)
        self.assertNotIn("broadcast", registry.process_state("ai_voice.resume"))

    def test_app_exit_stops_broadcast_for_good(self):
        main = _load_main()
        with patch.object(main, "_do_broadcast"):
            main.broadcast_start("0", "30")
        main.stop_all()   # 程序退出：unloading() 是 None
        self.assertIsNone(main._broadcast_stop)
        self.assertNotIn("broadcast", registry.process_state("ai_voice.resume"))

    def test_missing_key_warning_only_once_per_process(self):
        main = _load_main()
        empty = {**ai_client.DEFAULTS, "apiKey": "", "baseUrl": ""}
        with patch.object(main.ai_client, "load", return_value=empty), patch.object(main, "notify") as notify:
            main.check_key()
            main.check_key()   # 依赖的扩展更新时重挂，不再提醒
        self.assertEqual(notify.call_count, 1)


if __name__ == "__main__":
    unittest.main()
