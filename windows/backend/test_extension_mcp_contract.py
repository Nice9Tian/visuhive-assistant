"""契约：声明了界面的扩展，同时声明一套 MCP 调用方式（Issue #14）。

界面 = ini 里有 [button.*]，或 [web] 里有 html / panel / script。这样的扩展必须：
  - requires 里有 mcp；
  - [component] 声明组件名；
  - 在自己的 python 里把工具登记成这个组件的方法：be_read（读界面上看得到的状态）加至少一个动作方法。

静态扫描（ast），不挂载扩展，所以不需要 Windows 依赖也能跑。
"""
import ast
import tempfile
import unittest
from pathlib import Path

import extensions

ROOT = Path(__file__).resolve().parents[1]
EXTENSION_DIR = ROOT / "extension"
# 用户拍板过 Agent 只能读的扩展：只要 be_read，不要动作方法（理由写在值里）
READ_ONLY_BY_DECISION = {
    "recorder": "2026-12-01 用户拍板：Agent 只读录音列表，不能录音、改名、修剪、删除（extension_features/recorder.md）",
}


def _has_ui(ext) -> bool:
    return bool(ext.buttons) or any(kind in ext.web for kind in ("html", "panel", "script"))


def _component_methods(folder: Path) -> dict[str, dict[str, str]]:
    """扩展文件夹里所有 *.tool(..., component="X", method="y", access="z") 调用：{组件: {方法: access}}。
    测试文件和 qa 脚本不算。"""
    found: dict[str, dict[str, str]] = {}
    for source in folder.rglob("*.py"):
        if source.name.startswith(("test_", "qa_")):
            continue
        tree = ast.parse(source.read_text(encoding="utf-8"), filename=str(source))
        for node in ast.walk(tree):
            if not (isinstance(node, ast.Call) and isinstance(node.func, ast.Attribute) and node.func.attr == "tool"):
                continue
            keywords = {k.arg: k.value.value for k in node.keywords if isinstance(k.value, ast.Constant)}
            if keywords.get("component") and keywords.get("method"):
                found.setdefault(keywords["component"], {})[keywords["method"]] = keywords.get("access", "use")
    return found


def violations(ini) -> list[str]:
    """不符合契约的地方；没有界面的扩展不管。"""
    ext = extensions.parse(ini)
    if not _has_ui(ext):
        return []
    problems = []
    if "mcp" not in ext.requires:
        problems.append(f"{ext.id} 声明了界面，ini 的 requires 要写 mcp")
    if ext.component is None:
        return problems + [f"{ext.id} 声明了界面，要在 [component] 声明组件名"]
    name = ext.component["name"]
    methods = _component_methods(ext.dir).get(name, {})
    if methods.get("be_read") != "read":
        problems.append(f"{ext.id} 的组件 {name} 要有 access=read 的 be_read")
    if not set(methods) - {"be_read"} and ext.id not in READ_ONLY_BY_DECISION:
        problems.append(f"{ext.id} 的组件 {name} 除了 be_read 还要有至少一个动作方法")
    return problems


class ExtensionMcpContractTests(unittest.TestCase):
    def test_every_extension_with_ui_declares_mcp_methods(self):
        checked = []
        for ini in sorted(EXTENSION_DIR.glob(f"*/{extensions.INI_NAME}")):
            if _has_ui(extensions.parse(ini)):
                checked.append(ini.parent.name)
            with self.subTest(extension=ini.parent.name):
                self.assertEqual(violations(ini), [])
        self.assertGreaterEqual(len(checked), 12, "应该扫到全部带界面的内置扩展")
        self.assertNotIn("mcp", checked, "没有界面的扩展不受这条约束")

    def test_scanner_sees_component_methods(self):
        methods = _component_methods(EXTENSION_DIR / "shutdown")
        self.assertEqual(methods["Shutdown"], {"be_read": "read", "schedule": "use", "cancel": "use"})

    def test_reports_what_is_missing(self):
        with tempfile.TemporaryDirectory() as temp:
            folder = Path(temp, "demo")
            folder.mkdir()
            (folder / "extension.ini").write_text(
                "[extension]\nid = demo\nshell = >=0.1.0,<0.2.0\n\n[functions]\ngo = go\n\n"
                "[button.go]\nlabel = Go\ncall = go\n", encoding="utf-8")
            (folder / "main.py").write_text("def go():\n    pass\n", encoding="utf-8")
            self.assertEqual(violations(folder / "extension.ini"),
                             ["demo 声明了界面，ini 的 requires 要写 mcp", "demo 声明了界面，要在 [component] 声明组件名"])

            (folder / "extension.ini").write_text(
                "[extension]\nid = demo\nshell = >=0.1.0,<0.2.0\nrequires = mcp\n\n[component]\nname = Demo\n\n"
                "[functions]\ngo = go\n\n[button.go]\nlabel = Go\ncall = go\n", encoding="utf-8")
            (folder / "main.py").write_text(
                "def go():\n    pass\n\n"
                "@mcp.tool('demo_status', 'x', access='use', component='Demo', method='be_read')\n"
                "def status():\n    return {}\n", encoding="utf-8")
            self.assertEqual(violations(folder / "extension.ini"),
                             ["demo 的组件 Demo 要有 access=read 的 be_read", "demo 的组件 Demo 除了 be_read 还要有至少一个动作方法"])

            (folder / "main.py").write_text(
                "@mcp.tool('demo_status', 'x', access='read', component='Demo', method='be_read')\n"
                "def status():\n    return {}\n\n"
                "@mcp.tool('demo_go', 'x', access='use', component='Demo', method='go')\n"
                "def go():\n    pass\n", encoding="utf-8")
            self.assertEqual(violations(folder / "extension.ini"), [])


if __name__ == "__main__":
    unittest.main()
