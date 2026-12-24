"""固定助手对话、静默/全新上下文叫醒、system_provider 注入与 activity_monitor 协同测试。

跑法：PYTHONPATH=backend $WINAUTO_PYTHON -m unittest discover -s extension/ai_voice -p "test_*.py"
"""
import importlib.util
import sys
import tempfile
import threading
import time
import types
import unittest
from pathlib import Path
from unittest.mock import Mock, patch

import agent
import ai_client
import extensions
import registry
import scheduler


class _FakeMcp:
    def __init__(self):
        self.tools = {}

    def list_tools(self):
        return []

    def execute(self, name, arguments, context):
        return "ok"

    def stdio_server(self, _context):
        return {"command": "python", "args": ["bridge.py"], "env": {}}

    def begin_activity(self, *_args, **_kwargs):
        return "act"

    def end_activity(self, *_args, **_kwargs):
        return None

    def tool(self, name, *_args, **_kwargs):
        def decorator(fn):
            self.tools[name] = fn
            return fn
        return decorator


def _reset_agent():
    agent._chats.clear()
    agent._fixed_configs.clear()
    agent._current = ""
    agent._busy = False
    agent._busy_chat = ""
    agent._stop = threading.Event()
    agent._closing = False
    agent._reply_thread = None
    agent._pending_wakes.clear()
    registry._process_state.pop(agent._WAKES, None)


class FixedAssistantTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        p = patch.object(agent, "_dir", return_value=Path(self.tmp.name))
        p.start()
        self.addCleanup(p.stop)
        _reset_agent()
        self.addCleanup(_reset_agent)
        self.user_chat = agent._new("日常对话")
        agent._chats[self.user_chat["id"]] = self.user_chat
        agent._current = self.user_chat["id"]

    def _wait_reply_done(self, timeout=5.0):
        deadline = time.time() + timeout
        while time.time() < deadline:
            thread = agent._reply_thread
            if thread is not None and not thread.is_alive() and not agent._busy:
                return
            time.sleep(0.02)
        self.fail("等待 AI 回复结束超时")

    def test_ensure_fixed_chat_creates_persists_and_protects_deletion(self):
        summary = agent.ensure_fixed_chat(
            "activity_assistant",
            "时间与活动助手",
            fresh_on_wake=True,
            silent_on_wake=True,
        )
        self.assertEqual(summary["id"], "activity_assistant")
        self.assertEqual(summary["title"], "时间与活动助手")
        self.assertTrue(summary["fixed"])
        self.assertEqual(agent.current_chat(), self.user_chat["id"], "创建固定对话不应抢占当前对话")

        stored = agent._chats["activity_assistant"]
        self.assertTrue(stored["fixed"])
        self.assertTrue(stored["titled"])

        with self.assertRaisesRegex(registry.UserError, "固定助手对话不能删除"):
            agent.delete_chat("activity_assistant")

        # 模拟重启：清空内存重新加载磁盘，再调用 ensure_fixed_chat 恢复运行期配置
        agent._chats.clear()
        agent._fixed_configs.clear()
        agent._current = ""
        reloaded = agent.ensure_fixed_chat("activity_assistant", "时间与活动助手", silent_on_wake=True)
        self.assertEqual(reloaded["id"], "activity_assistant")
        self.assertTrue(reloaded["fixed"])
        with self.assertRaisesRegex(registry.UserError, "固定助手对话不能删除"):
            agent.delete_chat("activity_assistant")

    def test_system_provider_injection_and_fallback(self):
        agent.ensure_fixed_chat(
            "activity_assistant",
            "时间与活动助手",
            system_provider=lambda: "自定义时间助手系统提示\n[Board] 专注写代码",
        )
        chat = agent._chats["activity_assistant"]
        prompt = agent._system_prompt("table", chat)
        self.assertIn("自定义时间助手系统提示", prompt)
        self.assertIn("[Board] 专注写代码", prompt)

        # provider 抛异常时回退到默认 SYSTEM
        agent.ensure_fixed_chat(
            "activity_assistant",
            "时间与活动助手",
            system_provider=Mock(side_effect=RuntimeError("boom")),
        )
        with patch.object(agent.extensions, "module", side_effect=registry.UserError("no ext")):
            fallback = agent._system_prompt("table", chat)
        self.assertIn("activity_assistant_tell", fallback)
        self.assertIn("activity_snooze", fallback)

        # provider 返回空串时同样回退到默认 SYSTEM
        agent.ensure_fixed_chat("activity_assistant", "时间与活动助手", system_provider=lambda: "   ")
        with patch.object(agent.extensions, "module", side_effect=registry.UserError("no ext")):
            fallback_empty = agent._system_prompt("table", chat)
        self.assertIn("activity_assistant_tell", fallback_empty)

    def test_silent_fresh_wake_preserves_current_chat_and_log_on_api_route(self):
        agent.ensure_fixed_chat(
            "activity_assistant",
            "时间与活动助手",
            system_provider=lambda: "TIME_ASSISTANT_SYSTEM",
            fresh_on_wake=True,
            silent_on_wake=True,
        )
        fixed = agent._chats["activity_assistant"]
        fixed["messages"] = [{"role": "user", "content": [{"type": "text", "text": "old"}]}]
        fixed["sessions"] = {"claude": "old-session-id"}
        fixed["log"] = [{"role": "system", "text": "历史记录 1", "tools": [], "attachments": []}]

        seen_calls = []

        def fake_run_agent(messages, system, _tools, _execute, on_event, _stop, _model):
            seen_calls.append({"messages": list(messages), "system": system})
            on_event({"type": "text", "text": "已检查状态"})
            messages.append({"role": "assistant", "content": [{"type": "text", "text": "已检查状态"}]})

        config = {**ai_client.DEFAULTS, "route": "api", "baseUrl": "https://example.invalid", "apiKey": "k"}
        emitted = []
        with patch.object(agent.ai_client, "load", return_value=config), \
             patch.object(agent.ai_client, "run_agent", side_effect=fake_run_agent), \
             patch.object(agent.attachments, "blocks", return_value=[]), \
             patch.object(agent.extensions, "module", return_value=_FakeMcp()), \
             patch.object(agent.events, "emit", side_effect=lambda name, data: emitted.append((name, data))), \
             patch.object(agent, "set_state"):
            agent.wake("activity_assistant", "[定时检查] 检查当前活动")
            self._wait_reply_done()

            # 静默叫醒不能切换当前对话，也不能发 switched 事件
            self.assertEqual(agent.current_chat(), self.user_chat["id"])
            switched = [d for n, d in emitted if n == "ai_chat" and d.get("type") == "switched"]
            self.assertEqual(switched, [])
            chat_events = [d for n, d in emitted if n == "ai_chat"]
            self.assertTrue(all(d.get("chat") == "activity_assistant" for d in chat_events))
            self.assertTrue(any(n == "ai_chats" for n, _ in emitted))

            # fresh_context=True 重置了 messages & sessions，但完整保留了 log
            self.assertEqual(len(seen_calls), 1)
            self.assertEqual(seen_calls[0]["system"], "TIME_ASSISTANT_SYSTEM")
            self.assertEqual(len(seen_calls[0]["messages"]), 1, "旧 messages 应已清空，仅含本次叫醒消息")
            self.assertEqual(fixed["sessions"], {})
            self.assertEqual(fixed["log"][0]["text"], "历史记录 1")
            self.assertGreaterEqual(len(fixed["log"]), 3)

            # 用户手动在固定对话里继续聊，不重置上下文（保留短交互）
            agent._reply_thread = None
            agent.send("知道了，60 分钟后再提醒", chat="activity_assistant")
            self._wait_reply_done()
            self.assertEqual(len(seen_calls), 2)
            self.assertEqual(len(seen_calls[1]["messages"]), 3, "手动交互应保留上一轮叫醒与回复上下文")

            # 下一次 fresh_context=True 叫醒再次重置上下文，log 仍完整保留
            agent._reply_thread = None
            agent.wake("activity_assistant", "[定时检查] 60 分钟后再次检查")
            self._wait_reply_done()
            self.assertEqual(len(seen_calls), 3)
            self.assertEqual(len(seen_calls[2]["messages"]), 1, "下次叫醒应再次清空 messages")
            self.assertEqual(fixed["log"][0]["text"], "历史记录 1")
            self.assertGreaterEqual(len(fixed["log"]), 7)

    def test_fresh_context_clears_cli_sessions_so_cli_does_not_resume(self):
        agent.ensure_fixed_chat(
            "activity_assistant",
            "时间与活动助手",
            fresh_on_wake=True,
            silent_on_wake=True,
        )
        fixed = agent._chats["activity_assistant"]
        fixed["sessions"] = {"claude": "sess-old-123"}
        fixed["log"] = [{"role": "assistant", "text": "旧日志", "tools": [], "attachments": []}]

        seen_sessions = []

        def fake_cli_runner(_prompt, _system, *, session="", on_event, **_kwargs):
            seen_sessions.append(session)
            on_event({"type": "text", "text": "cli reply"})
            return "sess-new-456"

        config = {**ai_client.DEFAULTS, "route": "claude", "claudeModel": "sonnet"}
        fake_mcp = _FakeMcp()

        def fake_module(name):
            if name == "mcp":
                return fake_mcp
            raise registry.UserError(f"missing {name}")

        with patch.object(agent.ai_client, "load", return_value=config), \
             patch.object(agent.cli_runner, "find", return_value=Path("claude")), \
             patch.dict(agent.cli_runner.RUNNERS, {"claude": fake_cli_runner}), \
             patch.object(agent.attachments, "for_cli", return_value=([], [])), \
             patch.object(agent.extensions, "module", side_effect=fake_module), \
             patch.object(agent.events, "emit"), \
             patch.object(agent, "set_state"):
            agent.wake("activity_assistant", "[定时检查] 检查")
            self._wait_reply_done()
            self.assertEqual(seen_sessions, [""], "fresh_context=True 时 CLI 不应 --resume 旧会话")
            self.assertEqual(fixed["sessions"].get("claude"), "sess-new-456")
            self.assertEqual(fixed["log"][0]["text"], "旧日志")

            # 手动 send 应沿用刚才的新会话 id
            agent._reply_thread = None
            agent.send("好的", chat="activity_assistant")
            self._wait_reply_done()
            self.assertEqual(seen_sessions, ["", "sess-new-456"])


class MainMonitorFallbackTests(unittest.TestCase):
    def _load_main(self):
        fake_mcp = _FakeMcp()

        def fake_module(ext):
            if ext == "mcp":
                return fake_mcp
            raise registry.UserError("missing")

        with patch.object(extensions, "module", side_effect=fake_module):
            spec = importlib.util.spec_from_file_location("ai_voice_main_under_test", Path(__file__).with_name("main.py"))
            mod = importlib.util.module_from_spec(spec)
            spec.loader.exec_module(mod)
            return mod

    def test_main_exports_fixed_chat_helpers_and_prefers_activity_monitor(self):
        mod = self._load_main()
        self.assertTrue(callable(mod.ensure_fixed_chat))
        self.assertTrue(callable(mod.wake))

        fake_activity = types.SimpleNamespace(
            get_work_records_snapshot=lambda: {"Code.exe": {"main.py - Win_Auto": 1200.0}}
        )

        def fake_module(ext):
            if ext == "activity_monitor":
                return fake_activity
            raise registry.UserError("missing")

        with patch.object(mod.extensions, "module", side_effect=fake_module):
            mod._monitor = None
            mod.start_monitor()
            self.assertIsNone(mod._monitor, "存在 activity_monitor 时不应启动旧版 MonitorThread")

            notified = threading.Event()
            captured = []

            def fake_notify(text, title=""):
                captured.append((title, text))
                notified.set()

            with patch.object(mod, "get_state", return_value={}), \
                 patch.object(mod, "set_state"), \
                 patch.object(mod, "notify", side_effect=fake_notify):
                mod.work_summary()
                self.assertTrue(notified.wait(3))
            self.assertEqual(captured[0][0], "工作状态总结")
            self.assertIn("Code.exe", captured[0][1])
            self.assertIn("20.0分钟", captured[0][1])

    def test_schedule_create_binds_to_busy_fixed_chat_during_silent_wake(self):
        fake_mcp = _FakeMcp()
        with patch.object(scheduler.extensions, "module", return_value=fake_mcp):
            scheduler.register_tools()
        created = []
        with patch.object(agent, "_busy", True), \
             patch.object(agent, "_busy_chat", "activity_assistant"), \
             patch.object(scheduler, "_agent", return_value=agent), \
             patch.object(scheduler, "create", side_effect=lambda *a, **kw: (created.append(kw), {
                 "id": "t1", "trigger": "time", "at": "2026-12-10 20:00", "repeat": "once",
                 "every_minutes": 0, "message": "检查", "expression": "", "warnings": [],
             })[1]):
            fake_mcp.tools["schedule_create"](at="+40m", message="检查")
        self.assertEqual(len(created), 1)
        self.assertEqual(created[0]["chat"], "activity_assistant")


if __name__ == "__main__":
    unittest.main()
