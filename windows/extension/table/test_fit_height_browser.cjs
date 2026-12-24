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
          import { init, notebookNaturalHeight } from "/table-ui.js";
          const panel = document.querySelector(".notebook");
          window.fitRequests = [];
          panel.addEventListener("winauto-widget-fit-height-request", (event) => window.fitRequests.push(event.detail));
          await init(); window.measureNotebook = () => notebookNaturalHeight(panel); window.ready = true;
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

    const tableHeight = await page.evaluate(() => window.measureNotebook());
    assert.ok(tableHeight > 650, `18 table rows should request their natural height, got ${tableHeight}`);
    await page.locator("#notebook-fit-height").click();
    await page.waitForFunction(() => window.fitRequests.length === 1);
    assert.equal(await page.evaluate(() => window.fitRequests[0].height), tableHeight);

    const shortTableHeight = await page.evaluate(() => {
      const body = document.querySelector("#task-table tbody");
      body.replaceChildren(body.rows[0]);
      document.querySelector(".notebook").style.height = "650px";
      return window.measureNotebook();
    });
    assert.ok(shortTableHeight < 650, `short content must be able to shrink a previously tall panel, got ${shortTableHeight}`);
    await page.locator("#notebook-fit-height").click();
    await page.waitForFunction(() => window.fitRequests.length === 2);
    assert.equal(await page.evaluate(() => window.fitRequests[1].height), shortTableHeight);

    await page.locator('[data-item="notebook.md"]').click();
    await page.waitForFunction(() => document.querySelector("#doc-view").textContent.includes("第 24 段"));
    const documentHeight = await page.evaluate(() => window.measureNotebook());
    assert.ok(documentHeight > tableHeight, `the longer current document should produce a larger request: ${documentHeight} <= ${tableHeight}`);
    await page.locator("#notebook-fit-height").click();
    await page.waitForFunction(() => window.fitRequests.length === 3);
    assert.equal(await page.evaluate(() => window.fitRequests[2].height), documentHeight);

    await page.locator(".notebook-composer").evaluate((composer) => {
      composer.hidden = false; composer.style.height = "54px";
    });
    const withComposer = await page.evaluate(() => window.measureNotebook());
    assert.ok(withComposer >= documentHeight + 54, "visible chat composer must be included in the fitted height");
    assert.deepEqual(errors, []);
    console.log(JSON.stringify({ result: "PASS", tableHeight, shortTableHeight, documentHeight, withComposer,
      requests: await page.evaluate(() => window.fitRequests) }));
  } finally {
    await browser.close();
    server.close();
  }
})().catch((error) => {
  console.error(error);
  server.close();
  process.exitCode = 1;
});
