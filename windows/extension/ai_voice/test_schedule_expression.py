"""计划任务表达式：解析白名单、文字描述、逐句执行、晚绑定、旧数据兼容，以及接上真实 MCP 注册表后的实例解析和 Tag 门阀。

在本文件夹运行：PYTHONPATH=<仓库>/backend python test_schedule_expression.py
"""
import importlib.util
import json
import os
import sys
import tempfile
import types
import unittest
from pathlib import Path
from unittest.mock import patch

HERE = Path(__file__).resolve().parent
# 表达式模块归 MCP 扩展（计划任务和托盘快捷启动共用）；调度器运行时经 extensions.module("mcp").expression 拿
sys.path.insert(0, str(HERE.parent / "mcp"))
import component_expression as expr  # noqa: E402


class FakeMcp:
    """只实现表达式要用的三个入口（外加 expression 模块本身）；methods = {(组件, 方法): (describe 模板, 函数)}。"""

    expression = expr

    def __init__(self, methods=None):
        self.methods = dict(methods or {})
        self.calls = []

    def has_method(self, component, method):
        return (component, method) in self.methods

    def describe_call(self, component, method, arguments=None, instance=None):
        template, _ = self.methods[(component, method)]
        if not template:
            return f"{component}.{method}"
        return template.format(**(arguments or {}), instance=instance or "")

    def call_method(self, component, method, arguments=None, instance=None, context=None):
        self.calls.append((component, method, dict(arguments or {}), instance, dict(context or {})))
        if (component, method) not in self.methods:
            raise RuntimeError(f"没有组件 {component}")
        _, fn = self.methods[(component, method)]
        return fn(**(arguments or {}))


def speaker_mcp():
    def fail():
        raise RuntimeError("播放器没打开")
    return FakeMcp({("Speaker", "say"): ("念出「{text}」", lambda text: f"said {text}"),
                    ("Music", "toggle"): ("切换音乐播放 / 暂停", lambda: "toggled"),
                    ("Broken", "go"): ("", fail)})


class ParseTests(unittest.TestCase):
    def test_accepted_forms(self):
        statements = expr.parse('try(YouTubeMusic.play()); Speaker.say(text="开始 try(")\n'
                                'YouTubeMusic("工作歌单").play(volume=-3, tags=["a", 1.5], opts={"x": None, "y": True})')
        self.assertEqual([(s["component"], s["method"], s["try"], s["instance"]) for s in statements], [
            ("YouTubeMusic", "play", True, None), ("Speaker", "say", False, None),
            ("YouTubeMusic", "play", False, "工作歌单")])
        self.assertEqual(statements[1]["args"], {"text": "开始 try("}, "字符串里的 try( 不受影响")
        self.assertEqual(statements[2]["args"], {"volume": -3, "tags": ["a", 1.5], "opts": {"x": None, "y": True}})
        self.assertEqual(statements[0]["call"], "YouTubeMusic.play()")
        self.assertEqual(statements[0]["source"], "try(YouTubeMusic.play())")
        self.assertEqual(expr.parse("  "), [])

    def test_rejected_forms(self):
        bad = {
            "x = 1": "赋值",
            "import os": "import",
            "Music.toggle(t=x)": "变量",
            "Music.toggle(t=1 + 2)": "字面量",
            "Music.toggle(t=-x)": "字面量",
            "a.b.c()": "属性链",
            "Music.player.toggle()": "属性链",
            "Music.toggle(t=Speaker.say(text='a'))": "再调用",
            "Music.toggle(t=[Speaker.say()])": "再调用",
            "Music.toggle(1)": "名字=值",
            "Music.toggle(**{'a': 1})": "展开",
            "music.toggle()": "驼峰",
            "Music.toggle": "组件.方法",
            "print('hi')": "组件.方法",
            "__import__('os').system('x')": "驼峰",
            "Music._secret()": "下划线",
            "try(try(Music.toggle()))": "嵌套",
            "try(Music.toggle(), Speaker.say())": "一次调用",
            "try Music.toggle()": "try",
            "Music(name).toggle()": "指明实例",
            "Music.toggle(); if 1: pass": "语法",
            "Music.toggle()\nfor i in []: pass": "控制语句",
            "Music.toggle(t=b'x')": "字符串",
            "Music.toggle(t=\"x\"": "语法",
            "lambda: 1": "组件.方法",
        }
        for text, reason in bad.items():
            with self.subTest(text=text):
                with self.assertRaises(expr.ExpressionError) as caught:
                    expr.parse(text)
                self.assertIn(reason, str(caught.exception))


class DescribeTests(unittest.TestCase):
    def test_template_join_try_and_missing(self):
        mcp = speaker_mcp()
        statements = expr.parse('Speaker.say(text="该下班了"); try(Music.toggle()); try(YouTubeMusic.play()); '
                                'Broken.go(); Ghost("工作").run(n=1)')
        self.assertEqual(expr.describe(statements, mcp),
                         "念出「该下班了」，然后切换音乐播放 / 暂停（失败就跳过），然后"
                         "YouTubeMusic.play()（尚未提供）（失败就跳过），然后Broken.go，然后"
                         'Ghost("工作").run(n=1)（尚未提供）')
        self.assertEqual(expr.describe(statements, None).count("（尚未提供）"), 5, "没有 MCP 时全都算尚未提供")
        self.assertEqual(len(expr.warnings(statements, mcp)), 2)


class RunTests(unittest.TestCase):
    def test_sequential_try_skip_and_stop(self):
        mcp = speaker_mcp()
        ctx = {"agentId": "ai-chat:c1", "conversationId": "c1", "source": "schedule"}
        outcome = expr.run(expr.parse('try(Ghost.run()); Speaker.say(text="a"); try(Broken.go()); '
                                      'Music.toggle(); Broken.go(); Speaker.say(text="never")'), mcp, ctx)
        self.assertFalse(outcome["ok"])
        self.assertIn("第 5 句 Broken.go() 出错：播放器没打开", outcome["error"])
        self.assertEqual([(s["call"], s["ok"], s["skipped"]) for s in outcome["steps"]], [
            ("Ghost.run()", False, True), ('Speaker.say(text="a")', True, False), ("Broken.go()", False, True),
            ("Music.toggle()", True, False), ("Broken.go()", False, False)])
        self.assertNotIn(("Speaker", "say", {"text": "never"}, None, ctx), mcp.calls, "出错后不再执行")
        self.assertTrue(all(call[4] == ctx for call in mcp.calls), "每句都带计划任务的身份")
        self.assertIn("Broken.go() 出错，后面的不再执行", expr.report(outcome))

    def test_all_success(self):
        outcome = expr.run(expr.parse("Music.toggle()"), speaker_mcp())
        self.assertTrue(outcome["ok"])
        self.assertEqual(outcome["steps"][0]["result"], "toggled")
        self.assertGreaterEqual(outcome["durationMs"], 0)


# ---------------------------------------------------------------- 调度器

def load_scheduler(mcp_holder, notices):
    fake_events = types.ModuleType("events")
    fake_events.emit = lambda *_args, **_kwargs: None
    fake_extensions = types.ModuleType("extensions")
    fake_extensions.module = lambda ext: mcp_holder.get(ext)
    fake_paths = types.ModuleType("paths")
    fake_paths.user_file = lambda name: Path(name)
    fake_registry = types.ModuleType("registry")

    class UserError(Exception):
        pass

    fake_registry.UserError = UserError
    fake_registry.notify = lambda text, **kwargs: notices.append(text)
    names = ("events", "extensions", "paths", "registry")
    saved = {name: sys.modules.get(name) for name in names}
    sys.modules.update(events=fake_events, extensions=fake_extensions, paths=fake_paths, registry=fake_registry)
    try:
        spec = importlib.util.spec_from_file_location("scheduler_expression_under_test", HERE / "scheduler.py")
        module = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(module)
        return module
    finally:
        for name, value in saved.items():
            if value is None:
                sys.modules.pop(name, None)
            else:
                sys.modules[name] = value


class FakeAgent:
    def __init__(self):
        self.wakes = []

    def current_chat(self):
        return "chat-1"

    def chat_title(self, chat):
        return "测试对话" if chat else ""

    def wake(self, chat, text):
        self.wakes.append((chat, text))


class SchedulerExpressionTests(unittest.TestCase):
    def setUp(self):
        self.mcp = speaker_mcp()
        self.holder = {"mcp": self.mcp}
        self.notices = []
        self.scheduler = load_scheduler(self.holder, self.notices)
        self.temp = tempfile.TemporaryDirectory()
        self.path = Path(self.temp.name) / "schedules.json"
        self.agent = FakeAgent()
        self.scheduler._file = lambda: self.path
        self.scheduler._agent = lambda: self.agent
        self.scheduler._spawn = lambda fn: fn()   # 测试里同步执行
        self.scheduler._tasks = []
        self.scheduler._loaded = True

    def tearDown(self):
        self.temp.cleanup()

    def task(self, tid):
        return {t["id"]: t for t in self.scheduler.list_tasks()}[tid]

    def test_expression_only_runs_without_waking_agent(self):
        task = self.scheduler.create(at="18:30", repeat="daily", expression="Music.toggle()")
        self.assertEqual(task["message"], "")
        self.assertEqual(task["description"], "切换音乐播放 / 暂停")
        self.assertEqual(task["warnings"], [])
        self.scheduler.run_now(task["id"])
        self.assertEqual(self.agent.wakes, [], "只有表达式时不经过模型")
        self.assertEqual(self.mcp.calls[0][:2], ("Music", "toggle"))
        self.assertEqual(self.mcp.calls[0][4], {"agentId": "ai-chat:chat-1", "conversationId": "chat-1",
                                                "source": "schedule"})
        last = self.task(task["id"])["last_result"]
        self.assertTrue(last["ok"])
        self.assertIn("durationMs", last)
        saved = json.loads(self.path.read_text(encoding="utf-8"))["tasks"][0]
        self.assertEqual(saved["expression"], "Music.toggle()")
        self.assertTrue(saved["last_result"]["ok"], "执行结果写进计划")

    def test_failure_records_toasts_and_only_wakes_when_asked(self):
        quiet = self.scheduler.create(at="+5m", expression="Broken.go(); Music.toggle()")
        self.scheduler.run_now(quiet["id"])
        last = self.task(quiet["id"])["last_result"]
        self.assertFalse(last["ok"])
        self.assertIn("播放器没打开", last["error"])
        self.assertEqual(len(self.mcp.calls), 1, "没包 try 的一句出错就停止")
        self.assertEqual(len(self.notices), 1)
        self.assertIn("执行出错", self.notices[0])
        self.assertEqual(self.agent.wakes, [], "默认不叫醒 Agent")

        loud = self.scheduler.create(at="+5m", expression="Broken.go()", wake_on_failure=True)
        self.scheduler.run_now(loud["id"])
        self.assertEqual(len(self.agent.wakes), 1)
        self.assertIn("表达式执行出错", self.agent.wakes[0][1])
        self.assertIn("播放器没打开", self.agent.wakes[0][1])

    def test_try_failure_is_skipped(self):
        task = self.scheduler.create(at="+5m", expression='try(YouTubeMusic.play()); Speaker.say(text="开始播放")')
        self.assertEqual(task["description"], "YouTubeMusic.play()（尚未提供）（失败就跳过），然后念出「开始播放」")
        self.assertEqual(len(task["warnings"]), 1, "尚未提供的方法保存时给提示")
        self.scheduler.run_now(task["id"])
        last = self.task(task["id"])["last_result"]
        self.assertTrue(last["ok"])
        self.assertTrue(last["steps"][0]["skipped"])
        self.assertEqual(last["steps"][1]["result"], "said 开始播放")
        self.assertEqual(self.notices, [])

    def test_both_run_expression_then_wake_with_results(self):
        task = self.scheduler.create(at="+5m", message="告诉用户音乐开了", expression="Music.toggle()")
        self.scheduler.run_now(task["id"])
        self.assertEqual(len(self.agent.wakes), 1)
        text = self.agent.wakes[0][1]
        self.assertIn("告诉用户音乐开了", text)
        self.assertIn("Music.toggle() → toggled", text)

    def test_message_only_is_unchanged(self):
        task = self.scheduler.create(at="+5m", message="提醒出门")
        self.assertEqual(task["expression"], "")
        self.assertEqual(task["description"], "")
        self.scheduler.run_now(task["id"])
        self.assertEqual(self.mcp.calls, [])
        self.assertIn("提醒出门", self.agent.wakes[0][1])
        self.assertIsNone(self.task(task["id"])["last_result"])

    def test_save_checks_syntax_only_and_late_binding_works(self):
        with self.assertRaises(self.scheduler.UserError):
            self.scheduler.create(at="+5m", expression="Music.toggle(t=x)")
        with self.assertRaises(self.scheduler.UserError):
            self.scheduler.create(at="+5m")
        task = self.scheduler.create(at="+5m", expression='Lamp.on(level=3)')
        self.assertIn("Lamp.on", task["warnings"][0])
        self.assertEqual(task["description"], "Lamp.on(level=3)（尚未提供）")
        self.scheduler.run_now(task["id"])
        self.assertFalse(self.task(task["id"])["last_result"]["ok"])
        # 以后扩展补上了方法：旧计划不用改就能执行
        self.mcp.methods[("Lamp", "on")] = ("把灯调到 {level} 档", lambda level: f"lamp {level}")
        self.assertEqual(self.task(task["id"])["description"], "把灯调到 3 档")
        self.scheduler.run_now(task["id"])
        self.assertTrue(self.task(task["id"])["last_result"]["ok"])

    def test_update_expression_and_flags(self):
        task = self.scheduler.create(at="+5m", message="只叫醒")
        changed = self.scheduler.update(task["id"], expression="Music.toggle()", wake_on_failure=True)
        self.assertEqual(changed["expression"], "Music.toggle()")
        self.assertTrue(changed["wake_on_failure"])
        with self.assertRaises(self.scheduler.UserError):
            self.scheduler.update(task["id"], expression="Music.toggle(")
        cleared = self.scheduler.update(task["id"], expression="")
        self.assertEqual(cleared["expression"], "")
        with self.assertRaises(self.scheduler.UserError):
            self.scheduler.update(task["id"], message="")

    def test_old_schedule_without_expression_still_wakes(self):
        self.scheduler._loaded = False
        self.path.write_text(json.dumps({"defaults": {"startupPlan": 1}, "tasks": [{
            "id": "old", "trigger": "time", "at": "2099-01-01 08:00", "repeat": "once", "message": "旧任务",
            "chat": "chat-1", "created": "2026-01-01 00:00", "status": "pending", "runs": 0, "last_run": ""}]}),
            encoding="utf-8")
        old = self.task("old")
        self.assertEqual((old["expression"], old["wake_on_failure"], old["last_result"]), ("", False, None))
        self.scheduler.run_now("old")
        self.assertIn("旧任务", self.agent.wakes[0][1])

    def test_mcp_tools_show_raw_expression_and_description(self):
        tools = {}

        class Registrar:
            def tool(self, name, *args, **kwargs):
                return lambda fn: tools.setdefault(name, (fn, args, kwargs))

        self.holder["mcp"] = Registrar()
        self.scheduler.register_tools()
        self.holder["mcp"] = self.mcp
        created = tools["schedule_create"][0](at="+5m", expression='try(Ghost.run()); Speaker.say(text="好")')
        self.assertIn('执行：try(Ghost.run()); Speaker.say(text="好")', created)
        self.assertIn("念出「好」", created)
        self.assertIn("提示：Ghost.run 现在还没有", created)
        listed = tools["schedule_list"][0]()
        self.assertIn("Ghost.run()（尚未提供）（失败就跳过），然后念出「好」", listed)
        schema = tools["schedule_create"][1][1]
        self.assertIn("expression", schema)
        self.assertIn("wake_on_failure", schema)
        self.assertIn("components_list", tools["schedule_create"][1][0])


# ---------------------------------------------------------------- 接上真实 MCP 注册表

class RealMcpTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        import extensions
        root = HERE.parents[1]
        extensions.mount([root / "extension" / "mcp" / "extension.ini"])
        cls.mcp = extensions.module("mcp")

    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.env = patch.dict(os.environ, {"WINAUTO_DATA_DIR": self.temp.name})
        self.env.start()
        self.instances = [{"id": "page:a", "label": "工作"}]
        self.mcp.component("ZzTube", label="Tube", instances=lambda: list(self.instances), instance_arg="pageId")

        @self.mcp.tool("__expr_tube_play", "test", {"pageId": {"type": "string"}}, ["pageId"], access="use",
                       component="ZzTube", method="play", describe="在「{instance}」播放")
        def tube_play(pageId):
            return f"play {pageId}"

        @self.mcp.tool("__expr_page_write", "test", {"text": {"type": "string"}}, ["text"], access="write",
                       targets=["page:ro"], component="ZzPage", method="be_write", describe="写入「{text}」")
        def page_write(text):
            return f"wrote {text}"

    def tearDown(self):
        for name in [n for n in self.mcp.COMPONENTS if n.startswith("Zz")]:
            del self.mcp.COMPONENTS[name]
        for name in [n for n in self.mcp.TOOLS if n.startswith("__expr_")]:
            del self.mcp.TOOLS[name]
        self.env.stop()
        self.temp.cleanup()

    def test_instances_are_resolved_and_ambiguity_reported(self):
        with patch.object(self.mcp.events, "emit"):
            ok = expr.run(expr.parse("ZzTube.play()"), self.mcp)
            self.assertEqual(ok["steps"][0]["result"], "play page:a", "只有一个实例时直接用")
            self.instances.append({"id": "page:b", "label": "休闲"})
            ambiguous = expr.run(expr.parse("ZzTube.play()"), self.mcp)
            self.assertIn("请写成", ambiguous["error"])
            chosen = expr.run(expr.parse('ZzTube("休闲").play()'), self.mcp)
            self.assertEqual(chosen["steps"][0]["result"], "play page:b")
        self.assertEqual(expr.describe(expr.parse('ZzTube("休闲").play()'), self.mcp), "在「休闲」播放")

    def test_write_method_on_read_only_page_is_rejected(self):
        import access_control
        with patch.object(self.mcp.events, "emit"), patch.object(access_control.events, "emit"):
            self.assertTrue(expr.run(expr.parse('ZzPage.be_write(text="x")'), self.mcp)["ok"])
            access_control.window_permissions_set("page:ro", "read")
            denied = expr.run(expr.parse('ZzPage.be_write(text="x"); ZzTube.play()'), self.mcp,
                              {"agentId": "ai-chat:c1", "conversationId": "c1", "source": "schedule"})
        self.assertFalse(denied["ok"])
        self.assertIn("MCP 权限拒绝", denied["error"])
        self.assertEqual(len(denied["steps"]), 1, "被拒后停止")

    def test_unregistered_component_is_skipped_inside_try(self):
        with patch.object(self.mcp.events, "emit"):
            outcome = expr.run(expr.parse('try(YouTubeMusicZz.play()); ZzTube.play()'), self.mcp)
        self.assertTrue(outcome["ok"])
        self.assertIn("没有组件", outcome["steps"][0]["error"])


if __name__ == "__main__":
    unittest.main()
