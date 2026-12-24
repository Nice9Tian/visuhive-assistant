"""扩展不能自己画「看得见的外观」：主题（玻璃、按钮、描边、阴影、文字颜色）由壳在 web/style.css 统一声明。

扩展 CSS 里的绘图属性（背景、阴影、边框、描边、文字颜色、滤镜……）只能用宿主的主题变量
（var(--text) / var(--edge) / var(--divider) / var(--text-halo) / var(--tint) ……），不能写死颜色。
写成 var(--主题变量, 兜底色) 的放行：颜色来自主题，兜底只在变量缺失时用。

确实要不一样的（流光描边、讲述动效、悬浮在所有分页之上的导航浮层……），在那条规则（或它所在的
@keyframes / @container）前面写注释「主题例外：理由」，理由不能空着。新扩展、改样式时这个测试会点名。
"""
import re
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
DRAWING = re.compile(
    r"^(background(-color|-image)?|box-shadow|border(-(top|right|bottom|left))?(-color)?|outline(-color)?"
    r"|text-shadow|color|fill|stroke|filter|backdrop-filter|-webkit-backdrop-filter)$")
LITERAL = re.compile(r"#[0-9a-fA-F]{3,8}\b|\b(rgba?|hsla?|hwb|lab|lch|oklab|oklch|color)\(|\b(white|black)\b", re.I)
EXCEPTION = re.compile(r"主题例外[:：]\s*[^\s*]")
VAR = re.compile(r"var\(\s*--[\w-]+\s*(,(?:[^()]|\([^()]*\))*)?\)")


def _without_vars(value):
    """去掉 var(...)（连同兜底值）：颜色来自主题变量，兜底只在变量缺失时用"""
    while True:
        stripped = VAR.sub("VAR", value)
        if stripped == value:
            return value
        value = stripped


def rules(text):
    """(选择器, 声明块, 是否声明了主题例外)。例外写在规则前面，或它所在的 @keyframes / @container 前面。"""
    out = []
    stack = []   # (header, has_nested)
    last = 0
    for index, char in enumerate(text):
        if char == "{":
            stack.append([text[last:index], False, index])
            last = index + 1
        elif char == "}" and stack:
            header, nested, start = stack.pop()
            if stack:
                stack[-1][1] = True
            if not nested:
                exempt = any(EXCEPTION.search(h) for h, _, _ in stack) or bool(EXCEPTION.search(header))
                selector = " ".join(re.sub(r"/\*.*?\*/", "", header, flags=re.S).split())
                out.append((selector, text[start + 1:index], exempt))
            last = index + 1
    return out


def violations(path):
    found = []
    for selector, body, exempt in rules(path.read_text(encoding="utf-8")):
        if exempt:
            continue
        for declaration in re.sub(r"/\*.*?\*/", "", body, flags=re.S).split(";"):
            name, _, value = declaration.partition(":")
            name = name.strip().lower()
            if DRAWING.match(name) and LITERAL.search(_without_vars(value)):
                found.append(f"{path.relative_to(ROOT).as_posix()}  {selector}  {{ {name}: {value.strip()} }}")
    return found


class ExtensionThemeTests(unittest.TestCase):
    def test_extensions_draw_with_host_theme_only(self):
        files = sorted((ROOT / "extension").rglob("*.css"))
        self.assertTrue(files)
        found = [item for path in files for item in violations(path)]
        self.assertEqual(found, [], "扩展自己写死了外观颜色：改用宿主主题变量，确需例外就在规则前写「主题例外：理由」\n"
                         + "\n".join(found))

    def test_theme_variables_used_by_extensions_exist(self):
        """扩展用到的 var(--x) 要么是主题声明的，要么是扩展自己（或宿主页面脚本）定义的；写错名字会静悄悄地没有颜色"""
        theme = (ROOT / "theme" / "default_glass" / "theme.css").read_text(encoding="utf-8")
        defined = set(re.findall(r"(--[\w-]+)\s*:", theme))
        files = sorted((ROOT / "extension").rglob("*.css")) + [ROOT / "web" / "style.css"]
        for path in files:
            defined |= set(re.findall(r"(--[\w-]+)\s*:", path.read_text(encoding="utf-8")))
        # 页面脚本在元素上设的变量（style.setProperty("--x", …)）
        for path in sorted((ROOT / "extension").rglob("*.js")) + sorted((ROOT / "web").glob("*.js")):
            defined |= set(re.findall(r"""setProperty\(\s*["'`](--[\w-]+)""", path.read_text(encoding="utf-8")))
        missing = []
        for path in sorted((ROOT / "extension").rglob("*.css")):
            for name in sorted(set(re.findall(r"var\(\s*(--[\w-]+)", path.read_text(encoding="utf-8")))):
                if name not in defined:
                    missing.append(f"{path.relative_to(ROOT).as_posix()}: {name}")
        self.assertEqual(missing, [], "扩展用了主题里没有的变量（拼错了，或者要先在 theme/default_glass/theme.css 里声明）")

    def test_checker_catches_literal_drawing_and_honours_exceptions(self):
        sample = """
.a { background: #fff; padding: 4px; }
.b { color: var(--text, #eee); box-shadow: var(--edge); }
/* 主题例外：流光描边就是状态视觉 */
.c { border-color: #8acfee80; }
/* 主题例外： */
.d { background: rgba(0,0,0,.2); }
/* 主题例外：讲述动效 */
@keyframes glow { 0% { box-shadow: 0 0 4px rgba(1,2,3,.5); } 50% { box-shadow: 0 0 8px #123; } }
@container (width < 200px) { .e { text-shadow: 0 1px 2px #000; } }
"""
        found = [(selector, exempt) for selector, body, exempt in rules(sample)
                 if not exempt and any(DRAWING.match(d.partition(":")[0].strip())
                                       and LITERAL.search(_without_vars(d.partition(":")[2])) for d in body.split(";"))]
        self.assertEqual([selector for selector, _ in found], [".a", ".d", ".e"],
                         "写死颜色被点名；var 兜底放行；有理由的例外放行（空理由不算）；@keyframes 前的例外管到里面每一帧")


if __name__ == "__main__":
    unittest.main()
