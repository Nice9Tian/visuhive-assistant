// 浏览态一次删掉很多字时要提示（2026-11-21：跨格子选中删除，浏览器把表格清成空格子，自动保存后没人发现）。
// 小改动不提示。后台接口用假的；跑法同别的界面浏览器测试（NODE_PATH 指向 Playwright）。
const assert = require("node:assert/strict");
const fs = require("node:fs/promises");
const { createServer } = require("node:http");
const path = require("node:path");
const { chromium } = require("../../web/testing_browser.cjs");

const ROOT = __dirname;
const WEB = path.resolve(ROOT, "../../web");
const DOC = [
  "# 机器学习英语", "", "## Augment / Augmented vs. Argument 发音辨析", "", "这两个词的发音差异主要集中在**第一音节的元音**上：", "",
  "| 单词 | 词性 | 英式音标 (UK) | 美式音标 (US) | 核心发音特征 |",
  "| --- | --- | --- | --- | --- |",
  "| **Augment** | 动词 | `/ɔːɡˈment/` | `/ɔːɡˈment/` | 首音节发圆唇的“奥”音（同 August），重音通常在**第二音节** |",
  "| **Augmented** | 形容词 | `/ɔːɡˈmentɪd/` | `/ɔːɡˈmentɪd/` | 在动词基础上加 `/ɪd/`，重音仍在 **`-ment-`** |",
  "| **Argument** | 名词 | `/ˈɑːɡjumənt/` | `/ˈɑːrɡjumənt/` | 首音节发张大嘴的“阿”音（美式带卷舌 r），重音在**第一音节** |",
  "",
].join("\n");

const API = `
  window.saved = [];
  export const on = () => {};
  export async function call(name, args = {}) {
    if (name === "ui_settings_get") return { notebook_view: "doc_ml" };
    if (name === "notebook_items") return { items: [{ id: "doc_ml", kind: "doc", title: "机器学习英语" }] };
    if (name === "doc_get") return { doc: "doc_ml", text: ${JSON.stringify(DOC)} };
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
      return res.end(`<!doctype html><meta charset="utf-8"><link rel="stylesheet" href="/style.css">
        <style>.notebook{position:absolute;left:20px;top:20px;width:900px;height:600px;box-sizing:border-box}</style>
        ${panel}<script type="module">import { init } from "/table-ui.js"; await init(); window.ready = true;</script>`);
    }
    if (url.pathname === "/style.css") {
      res.setHeader("Content-Type", "text/css; charset=utf-8");
      return res.end(await fs.readFile(path.join(WEB, "style.css")));
    }
    res.setHeader("Content-Type", "text/javascript; charset=utf-8");
    if (url.pathname === "/api.js") return res.end(API);
    if (url.pathname === "/ui.js") return res.end(UI);
    if (url.pathname === "/layout.js") return res.end("export const isFolded = () => false; export function setFolded() {}");
    if (url.pathname === "/permissions.js") return res.end("export const snapshot = () => ({ folders: {} }); export const subscribe = () => () => {}; export async function setFolder() {}");
    if (url.pathname.startsWith("/vendor/")) {
      const target = path.resolve(WEB, url.pathname.slice(1));
      if (!target.startsWith(path.join(WEB, "vendor") + path.sep)) { res.writeHead(404); return res.end("not found"); }
      const ext = path.extname(target).toLowerCase();
      res.setHeader("Content-Type", ext === ".css" ? "text/css; charset=utf-8" : ext === ".woff2" ? "font/woff2" : "text/javascript; charset=utf-8");
      return res.end(await fs.readFile(target));
    }
    if (url.pathname === "/markdown.js") return res.end(await fs.readFile(path.join(WEB, "markdown.js")));
    if (url.pathname === "/table-ui.js") return res.end(await fs.readFile(path.join(ROOT, "ui.js")));
    res.writeHead(404); res.end("not found");
  } catch (error) {
    res.writeHead(500); res.end(String(error));
  }
});

async function open(page, base) {
  await page.goto(base);
  await page.waitForFunction(() => window.ready && document.querySelector("#doc-view table"));
}

(async () => {
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const browser = await chromium.launch({ headless: true, channel: "msedge" });
  const checks = [];
  try {
    const base = `http://127.0.0.1:${server.address().port}/`;
    const page = await browser.newPage({ viewport: { width: 1000, height: 700 } });
    const errors = [];
    page.on("pageerror", (error) => errors.push(error.message));

    // 小改动：在段落末尾打一个字，保存，不提示
    await open(page, base);
    await page.click("#doc-view p");
    await page.keyboard.press("End");
    await page.keyboard.type("x");
    await page.evaluate(() => document.activeElement.blur());
    await page.waitForFunction(() => window.saved.length === 1);
    assert.equal(await page.evaluate(() => (window.toasts || []).length), 0);
    checks.push("small edit quiet");

    // 跨格子选中后按删除：表格只剩空格子。保存照常，但要提示
    await open(page, base);
    await page.evaluate(() => {
      const first = document.createTreeWalker(document.querySelector("#doc-view th"), NodeFilter.SHOW_TEXT).nextNode();
      const last = document.createTreeWalker([...document.querySelectorAll("#doc-view td")].at(-1), NodeFilter.SHOW_TEXT).nextNode();
      const range = document.createRange();
      range.setStart(first, 0);
      range.setEnd(last, 2);
      document.querySelector("#doc-view").focus();
      const selection = getSelection();
      selection.removeAllRanges();
      selection.addRange(range);
    });
    await page.keyboard.press("Delete");
    await page.evaluate(() => document.activeElement.blur());
    await page.waitForFunction(() => window.saved.length === 1);
    const saved = await page.evaluate(() => window.saved[0]);
    assert.match(saved, /\|  \|  \|/, "浏览器把格子清空了（复现条件成立）");
    const toasts = await page.evaluate(() => window.toasts || []);
    assert.equal(toasts.length, 1);
    assert.match(toasts[0], /少了 \d+ 个字.*历史/);
    checks.push("big deletion toasts");

    assert.deepEqual(errors, []);
    console.log(JSON.stringify({ result: "PASS", checks }));
  } finally {
    await browser.close();
    server.close();
  }
})().catch((error) => {
  console.error(error);
  server.close();
  process.exitCode = 1;
});
