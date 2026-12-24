import unittest
from pathlib import Path

import extensions


class AiExtensionDecouplingTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.root = Path(__file__).resolve().parent.parent
        cls.table = extensions.parse(cls.root / "extension" / "table" / "extension.ini")
        cls.chat = extensions.parse(cls.root / "extension" / "ai_voice" / "extension.ini")

    def test_notebook_and_chat_are_manifest_owned_web_extensions(self):
        self.assertEqual(self.table.id, "table")
        self.assertEqual(self.table.web["panel"], "panel.html")
        self.assertEqual(self.table.web["script"], "ui.js")
        self.assertTrue(self.table.module_file.is_relative_to(self.table.dir))
        self.assertEqual(self.chat.id, "ai_voice")
        self.assertEqual(self.chat.web["panel"], "chat_panel.html")
        self.assertEqual(self.chat.web["script"], "ui.js")
        self.assertTrue(self.chat.module_file.is_relative_to(self.chat.dir))

    def test_dependency_direction_does_not_make_notebook_require_chat(self):
        self.assertNotIn("ai_voice", self.table.requires)
        self.assertIn("table", self.chat.requires)
        table_source = self.table.module_file.read_text(encoding="utf-8")
        table_ui = (self.table.dir / self.table.web["script"]).read_text(encoding="utf-8")
        self.assertNotIn('extensions.module("ai_voice")', table_source)
        self.assertNotIn("extension/ai_voice", table_ui)
        # The hidden, data-attribute slot is inert until an optional web extension claims it.
        panel = (self.table.dir / self.table.web["panel"]).read_text(encoding="utf-8")
        self.assertIn("data-chat-composer", panel)
        self.assertIn("hidden", panel[panel.index("data-chat-composer") - 80:panel.index("data-chat-composer") + 80])

    def test_rust_shell_has_no_product_specific_notebook_or_chat_branches(self):
        forbidden = ("ai_voice", "ai-chat", "ai_chat", "notebook.md", "panel:table", "panel:ai_voice")
        rust_files = list((self.root / "shell" / "src-tauri" / "src").rglob("*.rs"))
        rust_files += list((self.root / "shell" / "src-tauri" / "capabilities").glob("*.json"))
        self.assertTrue(rust_files)
        hits = []
        for path in rust_files:
            text = path.read_text(encoding="utf-8").lower()
            hits.extend(f"{path.relative_to(self.root)}: {token}" for token in forbidden if token in text)
        self.assertEqual(hits, [], "Rust shell/capabilities must consume generic extension metadata only")

    def test_rust_shell_does_not_know_any_website(self):
        """网页相关的专用逻辑都在 WebView 子插件里：壳只提供通用「网页适配器」通道，按登记的 host 校验。"""
        shell = self.root / "shell" / "src-tauri"
        files = list((shell / "src").rglob("*.rs")) + list((shell / "src").rglob("*.js"))
        files += list((shell / "capabilities").glob("*.json")) + [shell / "build.rs", shell / "tauri.conf.json"]
        hits = []
        for path in files:
            text = path.read_text(encoding="utf-8").lower()
            hits.extend(f"{path.relative_to(self.root)}: {token}" for token in ("youtube", "ytmusic", "music") if token in text)
        self.assertEqual(hits, [], "Rust 壳和 capability 不能写死具体网站")

    def test_webview_core_does_not_name_its_plugins(self):
        """WebView 核心只按 plugins/*/plugin.ini 挂子插件；子插件自己的代码只在 plugins/ 里。"""
        core = self.root / "extension" / "webview"
        files = [p for p in core.rglob("*") if p.suffix in (".js", ".py", ".html", ".css", ".ini")
                 and "plugins" not in p.relative_to(core).parts]
        self.assertTrue(files)
        hits = []
        for path in files:
            text = path.read_text(encoding="utf-8")
            hits.extend(f"{path.relative_to(self.root)}: {token}" for token in ("ytmusic", "YouTubeMusic", "music.youtube")
                        if token in text)
        self.assertEqual(hits, [], "WebView 核心不能点名子插件")
        self.assertFalse((self.root / "extension" / "ytmusic" / "extension.ini").exists(), "YouTube Music 已迁成 WebView 子插件")

    def test_glow_reads_the_host_snapshot_not_other_extensions_dom(self):
        hits = [str(p.relative_to(self.root)) for p in (self.root / "extension" / "glow").rglob("*")
                if p.is_file() and p.suffix in (".js", ".cjs", ".py", ".css", ".html") and "data-webview-" in p.read_text(encoding="utf-8")]
        self.assertEqual(hits, [], "流光只读宿主快照 pages[].state，不读 WebView 写在 DOM 上的属性")

    def test_backend_host_does_not_call_specific_extensions(self):
        """后台宿主通过订阅（registry.on_hub_scene 等）和扩展协作，不直接点名某个扩展的模块。"""
        hits = []
        for path in sorted((self.root / "backend").glob("*.py")):
            if path.name.startswith("test_"):
                continue
            text = path.read_text(encoding="utf-8")
            hits.extend(f"{path.name}: {token}" for token in ('module("ai_voice")', "ai_scene_", '"notebook_view": "table"')
                        if token in text)
        self.assertEqual(hits, [], "后台宿主不能直接调用具体扩展")

    def test_web_host_does_not_name_specific_extensions(self):
        """网页宿主（web/*.js）只认通用约定（data-hub-host、data-hub-area、data-resizable-side……），
        不写具体扩展的分页 id 或它们的专有类名。已知的有意例外列在 allowed 里并写明原因。"""
        extension_ids = [path.name for path in (self.root / "extension").iterdir() if (path / "extension.ini").exists()]
        forbidden = [f"panel:{ext}" for ext in extension_ids]
        forbidden += [".notebook-side", ".notebook-main", ".chat-side", "ai-chat-"]
        allowed = {
            # 微信候选必须在宿主里失败关闭：微信扩展没装时也要拒绝按标题/exe 猜测身份（CHECK 3.3）
            ("web/window_matching.js", '"wechat"'),
        }
        hits = []
        for path in sorted((self.root / "web").glob("*.js")):
            text = path.read_text(encoding="utf-8")
            rel = path.relative_to(self.root).as_posix()
            hits.extend(f"{rel}: {token}" for token in forbidden if token in text and (rel, token) not in allowed)
        self.assertEqual(hits, [], "网页宿主不能认具体扩展；让扩展在自己的面板上声明角色")


if __name__ == "__main__":
    unittest.main()
