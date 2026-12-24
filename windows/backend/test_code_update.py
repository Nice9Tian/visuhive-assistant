"""运行中更新：扩展指纹、按扩展重新挂载（连同依赖者）、卸下时撤掉登记项。"""
import os
import sys
import tempfile
import time
import types
import unittest
import unittest.mock
from pathlib import Path

import code_update
import extensions
import registry

SHELL = ">=0.0.0,<99.0.0"

BASE_MAIN = '''
import hot_probe
import registry
import helper

VERSION = "{version}"
hot_probe.events.append(("load", VERSION))


def ping():
    return VERSION + "/" + helper.VALUE


@registry.on_startup
def started():
    hot_probe.events.append(("startup", VERSION))


@registry.on_shutdown
def stopped():
    hot_probe.events.append(("shutdown", VERSION))


@registry.route("/hot-route")
def route(headers, body):
    return 200, VERSION.encode(), "text/plain"
'''

DEP_MAIN = '''
import extensions
import hot_probe

hot_probe.events.append(("dep-load", extensions.module("hotbase").VERSION))


def dep_ping():
    return "dep:" + extensions.module("hotbase").VERSION
'''


def write(path: Path, text: str):
    path.parent.mkdir(parents=True, exist_ok=True)
    before = path.stat().st_mtime_ns if path.exists() else 0
    path.write_text(text, encoding="utf-8")
    # 同一时刻连写两次时修改时间可能相同，把时间往后推。至少推到上一次的下一整秒：
    # .pyc 只记源文件修改时间的整秒和大小，v1 → v2 大小相同、又在同一秒里写完时，导入会用旧的 .pyc
    later = max(time.time_ns() + 2_000_000, (before // 1_000_000_000 + 1) * 1_000_000_000)
    os.utime(path, ns=(later, later))


class CodeUpdateTests(unittest.TestCase):
    def setUp(self):
        self.saved = {
            "extensions": dict(extensions._extensions),
            "generations": dict(extensions._generations),
            "rejected": dict(extensions._rejected),
            "commands": dict(registry.COMMANDS),
            "routes": dict(registry.ROUTES),
            "route_owners": dict(registry._route_owners),
            "startup": list(registry._startup_hooks),
            "shutdown": list(registry._shutdown_hooks),
            "unload": list(registry._unload_listeners),
            "env": os.environ.get("WINAUTO_EXT_REGISTRY"),
            "path": list(sys.path),
        }
        extensions._extensions.clear()
        extensions._generations.clear()
        extensions._rejected.clear()
        self.probe = types.ModuleType("hot_probe")
        self.probe.events = []
        sys.modules["hot_probe"] = self.probe
        self.tmp = tempfile.TemporaryDirectory()
        self.root = Path(self.tmp.name)
        self.base = self.root / "hotbase"
        self.dep = self.root / "hotdep"
        write(self.base / "extension.ini",
              f"[extension]\nid = hotbase\nshell = {SHELL}\nmodule = main.py\n"
              "[functions]\nhot_ping = ping\n[web]\nscript = ui.js\n")
        write(self.base / "main.py", BASE_MAIN.format(version="v1"))
        write(self.base / "helper.py", 'VALUE = "h1"\n')
        write(self.base / "ui.js", "export function init() {}\n")
        write(self.dep / "extension.ini",
              f"[extension]\nid = hotdep\nshell = {SHELL}\nmodule = main.py\nrequires = hotbase\n"
              "[functions]\nhot_dep_ping = dep_ping\n")
        write(self.dep / "main.py", DEP_MAIN)
        self.registry_file = self.root / "extensions.ini"
        self.set_registry(["hotbase", "hotdep"])
        os.environ["WINAUTO_EXT_REGISTRY"] = str(self.registry_file)
        extensions.mount()

    def tearDown(self):
        for ext in list(extensions._extensions.values()):
            extensions._purge_modules(ext)
        extensions._extensions.clear()
        extensions._extensions.update(self.saved["extensions"])
        extensions._generations.clear()
        extensions._generations.update(self.saved["generations"])
        extensions._rejected.clear()
        extensions._rejected.update(self.saved["rejected"])
        for name, attr in (("commands", "COMMANDS"), ("routes", "ROUTES"), ("route_owners", "_route_owners")):
            target = getattr(registry, attr)
            target.clear()
            target.update(self.saved[name])
        registry._startup_hooks[:] = self.saved["startup"]
        registry._shutdown_hooks[:] = self.saved["shutdown"]
        registry._unload_listeners[:] = self.saved["unload"]
        if self.saved["env"] is None:
            os.environ.pop("WINAUTO_EXT_REGISTRY", None)
        else:
            os.environ["WINAUTO_EXT_REGISTRY"] = self.saved["env"]
        sys.path[:] = self.saved["path"]
        sys.modules.pop("hot_probe", None)
        self.tmp.cleanup()

    def set_registry(self, ids):
        lines = "\n".join(f"{i} = {self.root / i / 'extension.ini'}" for i in ids)
        write(self.registry_file, f"[builtin]\n{lines}\n")

    def wait_for(self, event):
        deadline = time.time() + 5
        while event not in self.probe.events and time.time() < deadline:
            time.sleep(0.01)
        self.assertIn(event, self.probe.events)

    def test_unchanged_extensions_report_nothing(self):
        changes = extensions.changed_extensions()
        self.assertEqual(changes, {"changed": [], "added": [], "removed": []})

    def test_data_and_bytecode_files_are_not_updates(self):
        write(self.base / "settings.json", "{}")
        write(self.base / "__pycache__" / "main.cpython-312.pyc", "x")
        write(self.base / "test_main.py", "assert True\n")
        self.assertEqual(extensions.changed_extensions()["changed"], [])

    def test_reload_runs_new_code_and_reloads_dependents(self):
        self.assertEqual(registry.COMMANDS["hot_ping"](), "v1/h1")
        write(self.base / "main.py", BASE_MAIN.format(version="v2"))
        write(self.base / "helper.py", 'VALUE = "h2-changed"\n')

        changed = extensions.changed_extensions()["changed"]
        self.assertEqual([item["id"] for item in changed], ["hotbase"])
        self.assertEqual(changed[0]["files"], ["helper.py", "main.py"])
        self.assertFalse(changed[0]["deps"])

        result = code_update.code_reload(["hotbase"])
        self.assertEqual(result["reloaded"], ["hotbase", "hotdep"])
        self.assertEqual(result["failed"], [])
        # 旧版本的退出钩子跑过一次，新模块（连同同文件夹的 helper）重新执行
        self.assertEqual(self.probe.events.count(("shutdown", "v1")), 1)
        self.assertEqual(registry.COMMANDS["hot_ping"](), "v2/h2-changed")
        # 依赖者拿到的是新模块
        self.assertEqual(registry.COMMANDS["hot_dep_ping"](), "dep:v2")
        self.wait_for(("startup", "v2"))
        # 退出钩子不重复登记：旧的已经撤掉
        owners = [owner for owner, _ in registry._shutdown_hooks if owner == "hotbase"]
        self.assertEqual(len(owners), 1)
        self.assertEqual(extensions.changed_extensions()["changed"], [])

    def test_reloaded_extension_gets_new_web_address(self):
        described = {e["id"]: e for e in extensions.describe()["extensions"]}
        self.assertEqual(described["hotbase"]["web"]["script"], "/ext/hotbase/ui.js")
        extensions.reload(["hotbase"])
        described = {e["id"]: e for e in extensions.describe()["extensions"]}
        self.assertEqual(described["hotbase"]["web"]["script"], "/ext/hotbase/~1/ui.js")
        self.assertEqual(described["hotbase"]["generation"], 1)
        self.assertEqual(extensions.web_file("hotbase", "~1/ui.js"), (self.base / "ui.js").resolve())
        self.assertEqual(extensions.web_file("hotbase", "ui.js"), (self.base / "ui.js").resolve())
        self.assertIsNone(extensions.web_file("hotbase", "~1/main.py"))

    def test_removed_extension_is_unmounted_with_its_registrations(self):
        self.assertIn("/hot-route", registry.ROUTES)
        self.set_registry([])
        changes = extensions.changed_extensions()
        self.assertEqual({item["id"] for item in changes["removed"]}, {"hotbase", "hotdep"})
        result = extensions.reload([])
        self.assertEqual(result["removed"], ["hotbase", "hotdep"])
        self.assertNotIn("hot_ping", registry.COMMANDS)
        self.assertNotIn("hot_dep_ping", registry.COMMANDS)
        self.assertNotIn("/hot-route", registry.ROUTES)
        self.assertFalse(any(owner == "hotbase" for owner, _ in registry._startup_hooks))

    def test_new_extension_in_registry_is_added(self):
        extra = self.root / "hotnew"
        write(extra / "extension.ini", f"[extension]\nid = hotnew\nshell = {SHELL}\nmodule = main.py\n")
        write(extra / "main.py", "")
        self.set_registry(["hotbase", "hotdep", "hotnew"])
        self.assertEqual(extensions.changed_extensions()["added"], [str((extra / "extension.ini").resolve())])
        result = extensions.reload([])
        self.assertEqual(result["added"], ["hotnew"])
        self.assertEqual(result["reloaded"], [])

    def test_broken_manifest_is_not_reported_again_until_it_changes(self):
        broken = self.root / "hotbroken"
        write(broken / "extension.ini", "[extension]\nid = hotbroken\n")
        write(broken / "main.py", "")
        self.set_registry(["hotbase", "hotdep", "hotbroken"])
        extensions.reload([])
        self.assertEqual(extensions.changed_extensions()["added"], [])
        write(broken / "extension.ini", f"[extension]\nid = hotbroken\nshell = {SHELL}\nmodule = main.py\n")
        self.assertEqual(len(extensions.changed_extensions()["added"]), 1)

    def test_failed_import_stays_isolated_and_can_retry(self):
        write(self.base / "main.py", "raise RuntimeError('boom')\n")
        result = extensions.reload(["hotbase"])
        self.assertEqual({item["id"] for item in result["failed"]}, {"hotbase", "hotdep"})
        self.assertNotIn("hot_ping", registry.COMMANDS)
        write(self.base / "main.py", BASE_MAIN.format(version="v3"))
        self.assertEqual([item["id"] for item in extensions.changed_extensions()["changed"]], ["hotbase"])
        result = extensions.reload(["hotbase"])
        self.assertEqual(result["reloaded"], ["hotbase", "hotdep"])
        self.assertEqual(registry.COMMANDS["hot_ping"](), "v3/h1")

    def test_requirements_change_needs_restart(self):
        write(self.base / "extension.ini",
              f"[extension]\nid = hotbase\nshell = {SHELL}\nmodule = main.py\nrequirements = requirements.txt\n"
              "[functions]\nhot_ping = ping\n[web]\nscript = ui.js\n")
        write(self.base / "requirements.txt", "requests\n")
        extensions.reload(["hotbase"])
        write(self.base / "requirements.txt", "requests\nrich\n")
        changed = extensions.changed_extensions()["changed"]
        self.assertTrue(changed[0]["deps"])

    def test_dependents_of_a_removed_extension_are_unmounted_too(self):
        self.set_registry(["hotdep"])
        result = extensions.reload([])
        self.assertEqual(result["removed"], ["hotbase"])
        self.assertEqual({item["id"] for item in result["failed"]}, {"hotdep"})
        self.assertNotIn("hot_dep_ping", registry.COMMANDS)
        self.assertEqual(extensions._extensions["hotdep"].status, "failed")

    def test_run_startup_skips_hooks_removed_while_it_runs(self):
        ran = []
        registry.mounting = "zz_a"
        try:
            @registry.on_startup
            def first():
                ran.append("first")
                registry.forget_extension("zz_b")   # 运行中更新在这期间卸下了 zz_b
        finally:
            registry.mounting = None
        registry.mounting = "zz_b"
        try:
            @registry.on_startup
            def second():
                ran.append("second")
        finally:
            registry.mounting = None
        registry.run_startup({"zz_a", "zz_b"})
        self.assertEqual(ran, ["first"])

    def test_broken_manifest_warns_once_until_it_changes(self):
        broken = self.root / "hotbroken"
        write(broken / "extension.ini", "[extension]\nid = hotbroken\n")
        write(broken / "main.py", "")
        self.set_registry(["hotbase", "hotdep", "hotbroken"])
        with unittest.mock.patch.object(registry, "notify") as notify:
            extensions.reload([])
            extensions.reload(["hotbase"])
        self.assertEqual(notify.call_count, 1)

    def test_shutdown_hooks_know_it_is_a_reload_and_process_state_survives(self):
        seen = []
        registry.mounting = "zz_state"
        try:
            @registry.on_shutdown
            def stop():
                seen.append(registry.unloading())
        finally:
            registry.mounting = None
        registry.run_extension_shutdown("zz_state")
        self.assertEqual(seen, ["zz_state"])
        self.assertIsNone(registry.unloading())
        box = registry.process_state("zz_state.box", list)
        box.append(1)
        self.assertIs(registry.process_state("zz_state.box", list), box)
        registry.forget_extension("zz_state")
        registry._process_state.pop("zz_state.box", None)

    def _watch_unloading(self, ext_id):
        """给已挂载的扩展补一个退出钩子，记下每次执行时 unloading() 的值；再放一份交接状态。"""
        seen = []
        registry.mounting = ext_id
        try:
            registry.on_shutdown(lambda: seen.append(registry.unloading()))
        finally:
            registry.mounting = None
        registry.process_state(f"{ext_id}.resume", dict)["on"] = True
        return seen

    def test_removed_extension_shuts_down_as_exit(self):
        seen = self._watch_unloading("hotdep")
        self.set_registry(["hotbase"])
        extensions.reload([])
        self.assertEqual(seen, [None])
        self.assertNotIn("hotdep.resume", registry._process_state)

    def test_failed_remount_finishes_the_old_module_as_exit(self):
        seen = self._watch_unloading("hotbase")
        write(self.base / "main.py", "raise RuntimeError('boom')\n")
        extensions.reload(["hotbase"])
        # 先按更新卸下（交接），新版本没挂上，再按退出收尾一次；交接状态清掉
        self.assertEqual(seen, ["hotbase", None])
        self.assertNotIn("hotbase.resume", registry._process_state)

    def test_successful_reload_keeps_handover_state(self):
        seen = self._watch_unloading("hotbase")
        extensions.reload(["hotbase"])
        self.assertEqual(seen, ["hotbase"])
        self.assertTrue(registry._process_state.pop("hotbase.resume")["on"])

    def test_unload_listeners_hear_about_other_extensions_only(self):
        heard = []
        registry.mounting = "listener"
        try:
            registry.on_extension_unload(heard.append)
        finally:
            registry.mounting = None
        extensions.reload(["hotdep"])
        self.assertEqual(heard, ["hotdep"])
        registry.forget_extension("listener")
        extensions.reload(["hotdep"])
        self.assertEqual(heard, ["hotdep"])


class WebBaselineTests(unittest.TestCase):
    def test_page_loaded_records_what_the_page_now_runs(self):
        with tempfile.TemporaryDirectory() as folder:
            web, theme = Path(folder) / "web", Path(folder) / "theme"
            write(web / "main.js", "// v1\n")
            write(theme / "theme.css", ":root{}\n")
            with unittest.mock.patch.object(code_update, "WEB_DIR", web), \
                 unittest.mock.patch.object(code_update, "THEME_DIR", theme), \
                 unittest.mock.patch.dict(code_update._baseline):
                code_update.code_page_loaded()
                self.assertEqual(code_update.code_changes()["web"], [])
                write(web / "main.js", "// v2 changed\n")
                write(web / "notes.md", "文档不算\n")
                self.assertEqual(code_update.code_changes()["web"], ["web/main.js"])
                # 页面重新加载过（F5 也算）：已经用上的改动不再报
                code_update.code_page_loaded()
                self.assertEqual(code_update.code_changes()["web"], [])


class ShellUpdateTests(unittest.TestCase):
    def test_only_newer_repo_shell_needs_reinstall(self):
        original = extensions.SHELL_VERSION
        try:
            extensions.SHELL_VERSION = "0.0.1"
            self.assertIsNotNone(code_update._shell_update())
            extensions.SHELL_VERSION = "99.0.0"
            self.assertIsNone(code_update._shell_update())
        finally:
            extensions.SHELL_VERSION = original


if __name__ == "__main__":
    unittest.main()
