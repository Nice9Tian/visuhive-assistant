// AI 记事本侧栏分组折叠（issue #15）：点分组标题折叠 / 展开并存进 ui.json，启动照原样恢复，
// Agent 或别的页面切到折叠组里的项时自动展开那一组，标题右侧的「…」「＋」不触发折叠。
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
  export async function call(name, args = {}) {
    window.calls.push({ name, args });
    if (name === "ui_settings_get") return { notebook_view: "notebook.md", notebook_collapsed: ["doc"] };
    if (name === "notebook_items") return {
      items: [
        { id: "table", kind: "sheet", title: "表格", group: "sheet" },
        { id: "notebook.md", kind: "doc", title: "文档", group: "doc" },
        { id: "doc_aaaaaa", kind: "doc", title: "周报", group: "group_work" },
      ],
      groups: [
        { id: "sheet", title: "表格", builtin: true },
        { id: "doc", title: "MD", builtin: true },
        { id: "group_work", title: "工作", builtin: false },
        { id: "schedule", title: "更多", builtin: true },
      ],
    };
    if (name === "table_get") return { name: "table", ready: true, cloud: false, cols: ["时间", "项目"], rows: [["1", "a"]] };
    if (name === "doc_get") return { doc: args.doc, text: "# 标题" };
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
        <style>.notebook{position:absolute;left:20px;top:20px;width:420px;height:420px;box-sizing:border-box}</style>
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
    const state = () => page.evaluate(() => {
      const groups = {};
      for (const box of document.querySelectorAll(".notebook-side .side-group")) {
        groups[box.dataset.group] = {
          collapsed: box.classList.contains("is-collapsed"),
          expanded: box.querySelector(".side-toggle")?.getAttribute("aria-expanded"),
          visible: [...box.querySelectorAll(".side-item, .side-empty")].filter((el) => el.offsetParent !== null).length,
        };
      }
      const saves = window.calls.filter((c) => c.name === "ui_settings_set" && "notebook_collapsed" in c.args);
      return {
        groups,
        current: document.querySelector(".notebook").dataset.current,
        saved: saves.length ? saves.at(-1).args.notebook_collapsed : null,
        saves: saves.length,
        groupMenuOpen: !document.querySelector("#notebook-group-menu").hidden,
      };
    });
    const toggle = (key) => page.locator(`.side-group[data-group="${key}"] .side-toggle`).click();

    let s = await state();
    assert.equal(s.current, "notebook.md", "上次选中的文档照样选中");
    assert.deepEqual(s.groups.doc, { collapsed: true, expanded: "false", visible: 0 }, "启动照 ui.json 恢复折叠，不因为当前项在里面就展开");
    assert.equal(s.groups.sheet.collapsed, false);
    assert.equal(s.groups.sheet.visible, 1);
    assert.equal(s.saves, 0, "启动时不写回");

    await toggle("sheet");
    s = await state();
    assert.deepEqual(s.groups.sheet, { collapsed: true, expanded: "false", visible: 0 }, "点标题折叠");
    assert.deepEqual(s.saved, ["doc", "sheet"], "折叠状态存进 ui.json");

    await toggle("sheet");
    s = await state();
    assert.deepEqual(s.groups.sheet, { collapsed: false, expanded: "true", visible: 1 }, "再点展开");
    assert.deepEqual(s.saved, ["doc"]);

    // 「更多」和 Hub 也能折叠；空分组的提示一起收起
    await toggle("schedule");
    await toggle("hub");
    s = await state();
    assert.equal(s.groups.schedule.visible, 0);
    assert.equal(s.groups.hub.visible, 0);

    // 标题右侧的「…」打开分组菜单，不折叠
    await page.locator('.side-group[data-group="group_work"] [data-group-more]').click();
    s = await state();
    assert.ok(s.groupMenuOpen, "「…」照常打开分组菜单");
    assert.equal(s.groups.group_work.collapsed, false, "「…」不触发折叠");
    await page.keyboard.press("Escape");

    await toggle("group_work");
    s = await state();
    assert.equal(s.groups.group_work.collapsed, true, "自定义分组也能折叠");

    // Agent / 别的页面切到折叠组里的项：自动展开那一组
    await page.evaluate(() => window.emit("notebook_view", { id: "doc_aaaaaa" }));
    s = await state();
    assert.equal(s.current, "doc_aaaaaa");
    assert.equal(s.groups.group_work.collapsed, false, "切到的项所在的分组展开");
    assert.equal(s.groups.doc.collapsed, true, "别的折叠分组不动");
    assert.ok(!s.saved.includes("group_work"), "展开也存回去");

    await page.evaluate(() => window.emit("notebook_select", { id: "table", kind: "sheet", row: 1 }));
    s = await state();
    assert.equal(s.groups.sheet.collapsed, false);

    // 清单刷新（别的页面改名、移动）后折叠状态保留
    const before = (await state()).groups;
    await page.evaluate(async () => window.emit("notebook", await (await import("/api.js")).call("notebook_items")));
    s = await state();
    for (const key of Object.keys(before)) assert.equal(s.groups[key].collapsed, before[key].collapsed, `${key} 刷新后折叠状态不变`);

    assert.deepEqual(errors, []);
    console.log(JSON.stringify({ result: "PASS", checks: ["restore", "toggle + persist", "builtin/hub fold", "menu not toggle", "custom fold", "remote reveal", "refresh keeps"] }));
  } finally {
    await browser.close();
    server.close();
  }
})().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
