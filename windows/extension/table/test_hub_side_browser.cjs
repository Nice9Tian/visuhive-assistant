const assert = require("node:assert/strict");
const fs = require("node:fs/promises");
const { createServer } = require("node:http");
const path = require("node:path");
const { chromium } = require("../../web/testing_browser.cjs");

const ROOT = __dirname;
const WEB = path.resolve(ROOT, "../../web");
const rows = Array.from({ length: 18 }, (_, index) => [`${index + 1}`, `项目 ${index + 1}`, "备注"]);
const docText = Array.from({ length: 24 }, (_, index) => `## 第 ${index + 1} 段\n\n这是用于测量当前文档自然高度的正文。`).join("\n\n");

const API = `
  const listeners = {};
  window.calls = [];
  export const on = (name, fn) => ((listeners[name] ||= []).push(fn));
  export async function call(name, args = {}) {
    window.calls.push({ name, args });
    if (name === "ui_settings_get") return { notebook_view: "table" };
    if (name === "notebook_items") return { items: [
      { id: "table", kind: "sheet", title: "表格" }, { id: "notebook.md", kind: "doc", title: "文档" }
    ] };
    if (name === "table_get") return { name: "table", ready: true, cloud: false,
      cols: ["时间", "项目", "备注"], rows: ${JSON.stringify(rows)} };
    if (name === "doc_get") return { doc: "notebook.md", text: ${JSON.stringify(docText)} };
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
const PERMISSIONS = `
  export const snapshot = () => ({ folders: {} });
  export const subscribe = () => () => {};
  export async function setFolder() {}
`;

const server = createServer(async (req, res) => {
  try {
    const url = new URL(req.url, "http://localhost");
    if (url.pathname === "/") {
      const panel = await fs.readFile(path.join(ROOT, "panel.html"), "utf8");
      res.setHeader("Content-Type", "text/html; charset=utf-8");
      res.end(`<!doctype html><meta charset="utf-8"><link rel="stylesheet" href="/style.css">
        <style>.notebook{position:absolute;left:20px;top:20px;width:420px;height:280px;box-sizing:border-box}</style>
        ${panel}<script type="module">
          import { init } from "/table-ui.js";
          const panel = document.querySelector(".notebook");

          window.hubShows = []; document.addEventListener("winauto-hub-show", (event) => window.hubShows.push(event.detail.id));
          await init(); window.ready = true;
        </script>`);
      return;
    }
    if (url.pathname.startsWith("/theme/")) {
      res.setHeader("Content-Type", "text/css; charset=utf-8");
      return res.end(await fs.readFile(path.join(WEB, "..", url.pathname.slice(1))));
    }
    if (url.pathname === "/style.css") {
      res.setHeader("Content-Type", "text/css; charset=utf-8");
      return res.end(await fs.readFile(path.join(WEB, "style.css")));
    }
    res.setHeader("Content-Type", "text/javascript; charset=utf-8");
    if (url.pathname === "/api.js") return res.end(API);
    if (url.pathname === "/ui.js") return res.end(UI);
    // ui.js 收到 Agent 滚行 / 选中时会展开收起的记事本；这里只需要这两个函数
    if (url.pathname === "/layout.js") return res.end("export const isFolded = () => false; export function setFolded() {}");
    if (url.pathname === "/permissions.js") return res.end(PERMISSIONS);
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

(async () => {
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const browser = await chromium.launch({ headless: true, channel: "msedge" });
  try {
    const page = await browser.newPage({ viewport: { width: 900, height: 700 } });
    const errors = [];
    page.on("pageerror", (error) => errors.push(error.message));
    await page.goto(`http://127.0.0.1:${server.address().port}`);
    await page.waitForFunction(() => window.ready);
    const state = () => page.evaluate(() => ({
      labels: [...document.querySelectorAll(".notebook-side .side-label")].map((el) => el.textContent),
      hub: [...document.querySelectorAll('.side-group[data-group="hub"] .side-item')].map((el) => ({ title: el.textContent, active: el.classList.contains("is-active") })),
      empty: document.querySelector('.side-group[data-group="hub"] .side-empty')?.textContent || "",
      view: [...document.querySelectorAll(".notebook-main > .table-wrap")].find((el) => !el.hidden)?.dataset.view,
      current: document.querySelector(".notebook").dataset.current,
      shows: [...window.hubShows],
      savedViews: window.calls.filter((c) => c.name === "ui_settings_set" && "notebook_view" in c.args).map((c) => c.args.notebook_view),
    }));

    let s = await state();
    assert.equal(s.labels[0], "Hub", "AI 记事本侧栏第一个大类是 Hub");
    assert.match(s.empty, /发送到这里/);

    // 宿主发送：事件从被发送的分页上冒泡出来
    await page.evaluate(() => {
      const source = Object.assign(document.createElement("section"), { id: "source" });
      document.body.append(source);
      source.dispatchEvent(new CustomEvent("winauto-hub-enter", { bubbles: true, detail: { id: "page:x", label: "Project X" } }));
    });
    s = await state();
    assert.deepEqual(s.hub, [{ title: "Project X", active: true }], "发送过来的分页出现在 Hub 大类里并被选中");
    assert.equal(s.view, "hub", "内容区切到 Hub 占位，宿主把分页叠在上面");
    assert.deepEqual(s.shows, ["page:x"]);
    assert.ok(!s.savedViews.includes("hub:page:x"), "Hub 里的临时项不记成记事本的当前页");

    await page.locator('.side-item[data-item="table"]').click();
    s = await state();
    assert.equal(s.view, "sheet");
    assert.deepEqual(s.shows, ["page:x", null], "离开 Hub 时通知宿主收起 Hub 分页");
    assert.equal(s.hub[0].active, false);

    await page.evaluate(() => document.dispatchEvent(new CustomEvent("winauto-hub-select", { detail: { id: "page:x" } })));
    s = await state();
    assert.equal(s.current, "hub:page:x", "Ghost 上的「跳转到 Hub」让侧栏选中这一项");

    await page.evaluate(() => document.querySelector("#source").dispatchEvent(new CustomEvent("winauto-hub-return", { bubbles: true, detail: { id: "page:x" } })));
    s = await state();
    assert.deepEqual(s.hub, [], "拉回后从 Hub 大类里移除");
    assert.equal(s.current, "table", "拉回的正是当前项时回到之前的表");
    assert.equal(s.view, "sheet");
    assert.deepEqual(errors, []);
    console.log(JSON.stringify({ result: "PASS", checks: ["Hub group", "enter selects", "leave hides", "ghost select", "return removes"] }));
  } finally {
    await browser.close();
    server.close();
  }
})().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
