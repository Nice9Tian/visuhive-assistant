// AI 记事本归档箱与右键归档 / 恢复无头浏览器实测（Issue #1）：
// 1. 常规分组默认隐藏 archived=true 的条目，侧边栏末尾显示折叠的「归档箱」及数量角标；
// 2. 展开归档箱可点击查看已归档文档/表格；
// 3. 右键普通活跃条目显示「归档」（plan 计划表不显示「归档」），归档后移入归档箱；
// 4. 右键已归档条目显示「取消归档（恢复至原分组）」，恢复后回到原分组且归档箱自动收起隐藏。
const assert = require("node:assert/strict");
const fs = require("node:fs/promises");
const { createServer } = require("node:http");
const path = require("node:path");
const { chromium } = require("../../web/testing_browser.cjs");

const ROOT = __dirname;
const WEB = path.resolve(ROOT, "../../web");

const API = `
  const listeners = {};
  window.calls = [];
  window.emit = (name, data) => (listeners[name] || []).forEach((fn) => fn(data));
  export const on = (name, fn) => ((listeners[name] ||= []).push(fn));

  let stateItems = [
    { id: "table", kind: "sheet", title: "表格", group: "sheet" },
    { id: "plan", kind: "plan", title: "计划表格", group: "sheet" },
    { id: "notebook.md", kind: "doc", title: "活跃文档", group: "group_work" },
    { id: "doc_arch1", kind: "doc", title: "旧会议纪要", group: "group_work", archived: true, archived_at: "2026-12-20T08:00:00Z" },
  ];
  const stateGroups = [
    { id: "sheet", title: "表格", builtin: true },
    { id: "doc", title: "MD", builtin: true },
    { id: "group_work", title: "工作", builtin: false },
    { id: "schedule", title: "更多", builtin: true },
  ];

  export async function call(name, args = {}) {
    window.calls.push({ name, args });
    if (name === "ui_settings_get") return { notebook_view: "table", notebook_collapsed: [] };
    if (name === "notebook_items") return { items: structuredClone(stateItems), groups: structuredClone(stateGroups) };
    if (name === "notebook_archive") {
      const target = stateItems.find((i) => i.id === args.id);
      if (target) {
        target.archived = true;
        target.archived_at = "2026-12-26T01:30:00Z";
      }
      window.emit("notebook", { items: structuredClone(stateItems), groups: structuredClone(stateGroups) });
      return target ? structuredClone(target) : {};
    }
    if (name === "notebook_unarchive") {
      const target = stateItems.find((i) => i.id === args.id);
      if (target) {
        delete target.archived;
        delete target.archived_at;
      }
      window.emit("notebook", { items: structuredClone(stateItems), groups: structuredClone(stateGroups) });
      return target ? structuredClone(target) : {};
    }
    if (name === "table_get") return { name: args.sheet, ready: true, cloud: false, cols: ["时间", "项目"], rows: [["1", "示例"]] };
    if (name === "doc_get") return { doc: args.doc, text: args.doc === "doc_arch1" ? "# 已归档纪要\\n历史正文" : "# 活跃正文" };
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
      res.end(`<!doctype html><meta charset="utf-8"><link rel="stylesheet" href="/style.css"><link rel="stylesheet" href="/table-style.css">
        <style>.notebook{position:absolute;left:20px;top:20px;width:540px;height:480px;box-sizing:border-box}</style>
        ${panel}<script type="module">
          import { init } from "/table-ui.js";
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
    if (url.pathname === "/table-style.css") {
      res.setHeader("Content-Type", "text/css; charset=utf-8");
      return res.end(await fs.readFile(path.join(ROOT, "style.css")));
    }
    res.setHeader("Content-Type", "text/javascript; charset=utf-8");
    if (url.pathname === "/api.js") return res.end(API);
    if (url.pathname === "/ui.js") return res.end(UI);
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

    // 1. 常规「工作」分组只显示活跃文档，不显示已归档项；末尾显示默认折叠的「归档箱」(1)
    assert.equal(await page.locator('.side-group[data-group="group_work"] .side-item[data-item="notebook.md"]').count(), 1);
    assert.equal(await page.locator('.side-group[data-group="group_work"] .side-item[data-item="doc_arch1"]').count(), 0);
    const archiveGroup = page.locator('.side-group[data-group="archive"]');
    assert.equal(await archiveGroup.count(), 1);
    assert.equal(await archiveGroup.evaluate((el) => el.classList.contains("is-collapsed")), true, "归档箱默认折叠");
    assert.equal(await archiveGroup.locator(".side-archive-count").textContent(), "1");

    // 2. 展开归档箱并点击查看已归档文档
    await archiveGroup.locator(".side-toggle").click();
    assert.equal(await archiveGroup.evaluate((el) => el.classList.contains("is-collapsed")), false);
    const archItemBtn = archiveGroup.locator('.side-item[data-item="doc_arch1"]');
    await archItemBtn.click();
    await page.waitForFunction(() => document.querySelector("#doc-view")?.textContent?.includes("历史正文"));

    // 3. 右键 plan 计划表格：不显示「归档」也不显示「取消归档」
    await page.locator('.side-item[data-item="plan"]').click({ button: "right" });
    assert.equal(await page.locator("#notebook-menu [data-archive-entry]").isHidden(), true, "plan 禁止归档");
    assert.equal(await page.locator("#notebook-menu [data-unarchive-entry]").isHidden(), true);
    await page.keyboard.press("Escape");

    // 4. 右键普通活跃文档「活跃文档」-> 点击「归档」-> 从「工作」分组移入「归档箱」(数量变 2)
    await page.locator('.side-group[data-group="group_work"] .side-item[data-item="notebook.md"]').click({ button: "right" });
    assert.equal(await page.locator("#notebook-menu [data-archive-entry]").isVisible(), true);
    assert.equal(await page.locator("#notebook-menu [data-unarchive-entry]").isHidden(), true);
    await page.locator('#notebook-menu button[data-action="archive"]').click();

    assert.equal(await page.locator('.side-group[data-group="group_work"] .side-item[data-item="notebook.md"]').count(), 0);
    assert.equal(await archiveGroup.locator(".side-archive-count").textContent(), "2");
    assert.equal(await archiveGroup.locator('.side-item[data-item="notebook.md"]').count(), 1);

    // 5. 右键已归档条目 -> 显示「取消归档（恢复至原分组）」-> 恢复回「工作」分组
    await archiveGroup.locator('.side-item[data-item="notebook.md"]').click({ button: "right" });
    assert.equal(await page.locator("#notebook-menu [data-archive-entry]").isHidden(), true);
    assert.equal(await page.locator("#notebook-menu [data-unarchive-entry]").isVisible(), true);
    await page.locator('#notebook-menu button[data-action="unarchive"]').click();

    assert.equal(await page.locator('.side-group[data-group="group_work"] .side-item[data-item="notebook.md"]').count(), 1);
    assert.equal(await archiveGroup.locator(".side-archive-count").textContent(), "1");

    // 恢复最后一条已归档项后，「归档箱」自动消失
    await archiveGroup.locator('.side-item[data-item="doc_arch1"]').click({ button: "right" });
    await page.locator('#notebook-menu button[data-action="unarchive"]').click();
    assert.equal(await page.locator('.side-group[data-group="archive"]').count(), 0);
    assert.equal(await page.locator('.side-group[data-group="group_work"] .side-item[data-item="doc_arch1"]').count(), 1);

    assert.deepEqual(errors, []);
    console.log(JSON.stringify({ result: "PASS", checks: ["archive fold default", "open archived doc", "plan hides archive", "archive moves to box", "unarchive restores group"] }));
  } finally {
    await browser.close();
    server.close();
  }
})().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
