// AI 记事本数学公式（离线 KaTeX）与所见即所得无损回写浏览器测试：
// 1. 验证 $...$ / $$...$$ 在无头 Chrome 中渲染出 .katex，且 .katex-mathml 被样式隐藏（无重影），控制台与网络零 404；
// 2. 验证行内代码、代码块、转义 \$、货币金额 $100 and $200 与残缺公式容错；
// 3. 验证在同一段落普通文字处编辑并触发保存后，回写 Markdown 中的公式源码 100% 逐字符无损保留（连续编辑两次均幂等）。
const assert = require("node:assert/strict");
const fs = require("node:fs/promises");
const { createServer } = require("node:http");
const path = require("node:path");
const { chromium } = require("../../web/testing_browser.cjs");

const ROOT = __dirname;
const WEB = path.resolve(ROOT, "../../web");
const DOC = [
  "# 数学笔记 $E = mc^2$",
  "",
  "测试如$xxyy$格式与 $a_1 + a_2 = b_1$ 和 $x_1 * x_2$，行内代码 `$not_math$`，转义 \\$50，货币 $100 and $200 末尾",
  "",
  "$$",
  "\\int_0^\\infty e^{-x^2} dx = \\frac{\\sqrt{\\pi}}{2}",
  "$$",
  "",
  "$$\\frac{1}{2}$$",
  "",
  "```latex",
  "$$block_in_code$$",
  "$inline_in_code$",
  "```",
  "",
  "容错测试 $\\frac{1$",
  "",
].join("\n");

const API = `
  window.saved = [];
  export const on = () => {};
  export async function call(name, args = {}) {
    if (name === "ui_settings_get") return { notebook_view: "doc_math" };
    if (name === "notebook_items") return { items: [{ id: "doc_math", kind: "doc", title: "数学笔记" }] };
    if (name === "doc_get") return { doc: "doc_math", text: ${JSON.stringify(DOC)} };
    if (name === "doc_set") { window.saved.push(args.text); return {}; }
    return {};
  }
`;
const UI = `
  export const $ = (selector) => document.querySelector(selector);
  export async function run(_button, work) { return await work(); }
  export async function promptText() { return null; }
  export async function confirmText() { return false; }
  export function showMessage() {}
  export function toast(message) { (window.toasts ||= []).push(message); }
`;

const server = createServer(async (req, res) => {
  try {
    const url = new URL(req.url, "http://localhost");
    if (url.pathname === "/") {
      const panel = await fs.readFile(path.join(ROOT, "panel.html"), "utf8");
      res.setHeader("Content-Type", "text/html; charset=utf-8");
      return res.end(`<!doctype html><meta charset="utf-8"><link rel="icon" href="data:,">
        <link rel="stylesheet" href="/vendor/katex/katex.min.css">
        <link rel="stylesheet" href="/style.css">
        <style>.notebook{position:absolute;left:20px;top:20px;width:900px;height:640px;box-sizing:border-box}</style>
        <body class="theme-B">${panel}<script type="module">
          import { init } from "/table-ui.js";
          import { blockToMarkdown } from "/markdown.js";
          window.blockToMarkdown = blockToMarkdown;
          await init();
          window.ready = true;
        </script></body>`);
    }
    if (url.pathname === "/style.css") {
      res.setHeader("Content-Type", "text/css; charset=utf-8");
      return res.end(await fs.readFile(path.join(WEB, "style.css")));
    }
    if (url.pathname.startsWith("/theme/")) {
      res.setHeader("Content-Type", "text/css; charset=utf-8");
      return res.end(await fs.readFile(path.join(WEB, "..", url.pathname.slice(1))));
    }
    if (url.pathname.startsWith("/vendor/")) {
      const target = path.resolve(WEB, url.pathname.slice(1));
      if (!target.startsWith(path.join(WEB, "vendor") + path.sep)) {
        res.writeHead(404); return res.end("not found");
      }
      const ext = path.extname(target).toLowerCase();
      res.setHeader(
        "Content-Type",
        ext === ".css" ? "text/css; charset=utf-8" : ext === ".woff2" ? "font/woff2" : "text/javascript; charset=utf-8",
      );
      return res.end(await fs.readFile(target));
    }
    res.setHeader("Content-Type", "text/javascript; charset=utf-8");
    if (url.pathname === "/api.js") return res.end(API);
    if (url.pathname === "/ui.js") return res.end(UI);
    if (url.pathname === "/layout.js") return res.end("export const isFolded = () => false; export function setFolded() {}");
    if (url.pathname === "/permissions.js") return res.end("export const snapshot = () => ({ folders: {} }); export const subscribe = () => () => {}; export async function setFolder() {}");
    if (url.pathname === "/markdown.js") return res.end(await fs.readFile(path.join(WEB, "markdown.js")));
    if (url.pathname === "/table-ui.js") return res.end(await fs.readFile(path.join(ROOT, "ui.js")));
    res.writeHead(404); res.end("not found");
  } catch (error) {
    res.writeHead(500); res.end(String(error));
  }
});

(async () => {
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const browser = await chromium.launch({ headless: true, channel: "msedge" });
  const checks = [];
  try {
    const base = `http://127.0.0.1:${server.address().port}/`;
    const page = await browser.newPage({ viewport: { width: 1000, height: 740 } });
    const errors = [];
    const badResponses = [];
    page.on("pageerror", (error) => errors.push(`pageerror: ${error.message}`));
    page.on("console", (msg) => {
      if (msg.type() === "error") errors.push(`console.error: ${msg.text()}`);
    });
    page.on("response", (res) => {
      if (res.status() >= 400) badResponses.push(`${res.status()} ${res.url()}`);
    });

    await page.goto(base);
    await page.waitForFunction(() => window.ready && document.querySelector("#doc-view .katex"));
    await page.evaluate(() => document.fonts.ready);

    // 1. 检查 KaTeX 渲染、CSS 样式防双影、字体加载、无 404
    const inspect = await page.evaluate(() => {
      const inlineMaths = [...document.querySelectorAll("#doc-view .md-math")];
      const blockMaths = [...document.querySelectorAll("#doc-view .md-math-block")];
      const mathml = document.querySelector("#doc-view .katex-mathml");
      const mathmlStyle = mathml ? getComputedStyle(mathml) : null;
      const katexHtml = document.querySelector("#doc-view .katex-html");
      const katexHtmlRect = katexHtml ? katexHtml.getBoundingClientRect() : null;
      const mathmlRect = mathml ? mathml.getBoundingClientRect() : null;
      const inlineCode = document.querySelector("#doc-view p code");
      const preCode = document.querySelector("#doc-view pre code");
      const firstPara = document.querySelector("#doc-view p");
      const loadedFonts = [...document.fonts].filter((f) => f.status === "loaded").map((f) => f.family);
      return {
        inlineCount: inlineMaths.length,
        inlineData: inlineMaths.map((n) => n.dataset.math),
        inlineEditable: inlineMaths.map((n) => n.getAttribute("contenteditable")),
        blockCount: blockMaths.length,
        blockData: blockMaths.map((n) => n.dataset.math),
        blockEditable: blockMaths.map((n) => n.getAttribute("contenteditable")),
        mathmlPos: mathmlStyle?.position,
        mathmlWidth: mathmlStyle?.width,
        mathmlHeight: mathmlStyle?.height,
        mathmlOverflow: mathmlStyle?.overflow,
        mathmlRectW: mathmlRect?.width,
        katexHtmlRectW: katexHtmlRect?.width,
        inlineCodeText: inlineCode?.textContent,
        inlineCodeHasKatex: !!inlineCode?.querySelector(".katex"),
        preCodeText: preCode?.textContent,
        preCodeHasKatex: !!preCode?.querySelector(".katex"),
        firstParaHasEm: !!firstPara?.querySelector("em"),
        firstParaTextHasCurrency: firstPara?.textContent.includes("$100 and $200"),
        blockSerialized: blockMaths.map((n) => window.blockToMarkdown(n)),
        loadedKatexFonts: loadedFonts.filter((f) => f.includes("KaTeX")),
      };
    });

    assert.deepEqual(inspect.inlineData, ["E = mc^2", "xxyy", "a_1 + a_2 = b_1", "x_1 * x_2", "\\frac{1"]);
    assert.ok(inspect.inlineEditable.every((v) => v === "false"), "行内公式节点必须 contenteditable=false");
    assert.deepEqual(inspect.blockData, ["\\int_0^\\infty e^{-x^2} dx = \\frac{\\sqrt{\\pi}}{2}", "\\frac{1}{2}"]);
    assert.ok(inspect.blockEditable.every((v) => v === "false"), "块级公式节点必须 contenteditable=false");
    assert.equal(inspect.mathmlPos, "absolute", ".katex-mathml 必须绝对定位隐藏，防止双影");
    assert.equal(inspect.mathmlWidth, "1px");
    assert.equal(inspect.mathmlHeight, "1px");
    assert.equal(inspect.mathmlOverflow, "hidden");
    assert.ok(inspect.katexHtmlRectW > 10, ".katex-html 应有正常可见宽度");
    assert.ok(inspect.mathmlRectW <= 2, ".katex-mathml 应视觉不可见");
    assert.equal(inspect.inlineCodeText, "$not_math$");
    assert.equal(inspect.inlineCodeHasKatex, false);
    assert.match(inspect.preCodeText, /\$\$block_in_code\$\$/);
    assert.equal(inspect.preCodeHasKatex, false);
    assert.equal(inspect.firstParaHasEm, false, "公式里的 * 和 _ 不得被解析为 <em>");
    assert.equal(inspect.firstParaTextHasCurrency, true, "货币 $100 and $200 保持纯文本");
    assert.ok(inspect.loadedKatexFonts.length > 0, "离线 KaTeX woff2 字体应已加载");
    assert.deepEqual(inspect.blockSerialized, [
      "$$\n\\int_0^\\infty e^{-x^2} dx = \\frac{\\sqrt{\\pi}}{2}\n$$",
      "$$\n\\frac{1}{2}\n$$",
    ]);
    checks.push("katex rendered without double-text or 404");

    // 2. 在含公式的段落普通文字处编辑并失焦保存 -> 验证所有公式 100% 无损保留
    await page.evaluate(() => {
      const p = document.querySelector("#doc-view p");
      const lastText = [...p.childNodes].reverse().find((n) => n.nodeType === 3);
      const range = document.createRange();
      range.setStart(lastText, lastText.nodeValue.length);
      range.setEnd(lastText, lastText.nodeValue.length);
      document.querySelector("#doc-view").focus();
      const sel = getSelection();
      sel.removeAllRanges();
      sel.addRange(range);
    });
    await page.keyboard.type("（已编辑）");
    await page.evaluate(() => document.activeElement.blur());
    await page.waitForFunction(() => window.saved.length === 1);

    const saved1 = await page.evaluate(() => window.saved[0]);
    const expected1 = DOC.replace("末尾", "末尾（已编辑）");
    assert.equal(saved1, expected1, "第一次编辑回写后所有公式、代码、转义美元符与货币必须逐字符无损保留");
    checks.push("first wysiwyg edit lossless");

    // 3. 失焦重绘后再编辑一次 -> 验证二次往返依然完全无损
    await page.waitForFunction(() => document.querySelector("#doc-view p")?.textContent.includes("（已编辑）"));
    await page.evaluate(() => {
      const p = document.querySelector("#doc-view p");
      const lastText = [...p.childNodes].reverse().find((n) => n.nodeType === 3);
      const range = document.createRange();
      range.setStart(lastText, lastText.nodeValue.length);
      range.setEnd(lastText, lastText.nodeValue.length);
      document.querySelector("#doc-view").focus();
      const sel = getSelection();
      sel.removeAllRanges();
      sel.addRange(range);
    });
    await page.keyboard.type("2");
    await page.evaluate(() => document.activeElement.blur());
    await page.waitForFunction(() => window.saved.length === 2);

    const saved2 = await page.evaluate(() => window.saved[1]);
    assert.equal(saved2, expected1.replace("（已编辑）", "（已编辑）2"), "二次编辑回写依然无损幂等");
    checks.push("second wysiwyg edit idempotent");

    assert.deepEqual(badResponses, [], "不应有任何 404 或失败资源请求");
    assert.deepEqual(errors, [], "不应有任何 pageerror 或 console.error");
    console.log(JSON.stringify({ result: "PASS", checks }));
  } finally {
    await browser.close();
    server.close();
  }
})();
