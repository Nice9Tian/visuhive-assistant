// AI 记事本侧边栏：右键「属性 ▸」读写 / 只读 / 保密和项后面的小标记；右键「历史版本…」（登录了才有）的列表、预览、恢复。
// 后台接口用假的（window.calls 记下调用），不出网。跑法同别的界面浏览器测试（NODE_PATH 指向 Playwright）。
// 截图写到 SHOT_DIR（缺省不截）：只给人看，不做断言。
const assert = require("node:assert/strict");
const fs = require("node:fs/promises");
const { createServer } = require("node:http");
const path = require("node:path");
const { chromium } = require("../../web/testing_browser.cjs");

const ROOT = __dirname;
const WEB = path.resolve(ROOT, "../../web");
const SHOT_DIR = process.env.SHOT_DIR || "";

const API = `
  const listeners = {};
  window.calls = [];
  window.emit = (name, data) => (listeners[name] || []).forEach((fn) => fn(data));
  export const on = (name, fn) => ((listeners[name] ||= []).push(fn));
  const signed = new URLSearchParams(location.search).has("signed");
  const status = signed
    ? { signedIn: true, account: { id: "acc_a", name: "alice" }, origin: "https://visuhive.com", reason: "", sync: { state: "idle", error: "", lastSyncAt: "2026-12-01T10:00:00" } }
    : { signedIn: false, account: null, origin: "https://visuhive.com", reason: "", sync: { state: "idle", error: "", lastSyncAt: null } };
  let items = [
    { id: "table", kind: "sheet", title: "表格", group: "sheet" },
    { id: "doc_rule", kind: "doc", title: "规章", group: "doc", access: "read" },
    { id: "doc_diary", kind: "doc", title: "日记", group: "doc", access: "secret" },
  ];
  const groups = [{ id: "sheet", title: "表格", builtin: true }, { id: "doc", title: "MD", builtin: true }, { id: "schedule", title: "更多", builtin: true }];
  const VERSIONS = {
    doc_rule: [
      { version: 3, time: "2026-12-01 14:03", who: "这台电脑", summary: "局部修改（+1/-0 行）", deleted: false },
      { version: 2, time: "2026-11-30 09:15", who: "在线 MCP · Gemini", summary: "补充第二条规则", deleted: false },
      { version: 1, time: "2026-11-29 20:40", who: "WinAuto · LAPTOP", summary: "新建文档（3 行）", deleted: false },
    ],
    table: [
      { version: 5, time: "2026-12-01 08:00", who: "这台电脑", summary: "更新第 1 行（项目: 旧 → 晨会）", deleted: false },
      { version: 4, time: "2026-11-28 18:20", who: "WinAuto · LAPTOP", summary: "历史同步快照", deleted: false },
    ],
  };
  export async function call(name, args = {}) {
    window.calls.push({ name, args });
    if (name === "visuhive_status") return status;
    if (name === "ui_settings_get") return { notebook_view: "table" };
    if (name === "notebook_items") return { items, groups };
    if (name === "table_get") return { name: "table", ready: true, cols: ["时间", "项目", "备注"], rows: [["1", "a", ""]] };
    if (name === "doc_get") return { doc: args.doc, text: "正文" };
    if (name === "notebook_set_access") {
      items = items.map((i) => {
        if (i.id !== args.id) return i;
        const { access, ...rest } = i;
        return args.access === "write" ? rest : { ...rest, access: args.access };
      });
      setTimeout(() => window.emit("notebook", { items, groups }), 0);
      return items.find((i) => i.id === args.id);
    }
    if (name === "visuhive_versions") return { key: args.key, versions: VERSIONS[args.key] || [] };
    if (name === "visuhive_version") {
      if (args.version === 1) throw new Error("第 1 版已经不在了（每一项只留最近 50 版）");
      const meta = VERSIONS[args.key].find((v) => v.version === args.version);
      if (args.key === "table") return { key: "table", ...meta, kind: "table", cols: ["时间", "项目"], rows: [["09:00", "<b>晨会</b>"], ["10:00", "评审"]] };
      return { key: args.key, ...meta, kind: "doc", text: args.version === 3 ? "# 第三版\\n\\n现在的内容" : "# 第二版\\n\\n- 第一条\\n- <script>window.pwned = 1</script>" };
    }
    if (name === "visuhive_restore") return { key: args.key, version: args.version, time: "" };
    return {};
  }
`;
const UI = `
  export const $ = (selector) => document.querySelector(selector);
  export async function run(_button, work) { try { return await work(); } catch (e) { (window.errorsShown ||= []).push(e.message); } }
  export async function promptText() { return null; }
  export async function confirmText(options) { (window.confirms ||= []).push(options); return window.confirmAnswer ?? true; }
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
        <style>.notebook{position:absolute;left:20px;top:20px;width:620px;height:380px;box-sizing:border-box}</style>
        <body class="theme-B">${panel}<script type="module">
          import { init } from "/table-ui.js";
          await init(); window.ready = true;
        </script></body>`);
      return;
    }
    if (url.pathname === "/style.css" || url.pathname === "/table-style.css") {
      res.setHeader("Content-Type", "text/css; charset=utf-8");
      return res.end(await fs.readFile(url.pathname === "/style.css" ? path.join(WEB, "style.css") : path.join(ROOT, "style.css")));
    }
    if (url.pathname.startsWith("/theme/")) {
      res.setHeader("Content-Type", "text/css; charset=utf-8");
      return res.end(await fs.readFile(path.join(WEB, "..", url.pathname.slice(1))));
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

async function shot(page, name) {
  if (!SHOT_DIR) return;
  await fs.mkdir(SHOT_DIR, { recursive: true });
  await page.waitForTimeout(400);   // 等按钮的过渡动画走完再截
  await page.screenshot({ path: path.join(SHOT_DIR, `${name}.png`) });
}

(async () => {
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const browser = await chromium.launch({ headless: true, channel: "msedge" });
  const checks = [];
  try {
    const base = `http://127.0.0.1:${server.address().port}`;
    const page = await browser.newPage({ viewport: { width: 900, height: 700 } });
    const errors = [];
    page.on("pageerror", (error) => errors.push(error.message));

    // ---------------------------------------------------------------- 属性：标记和菜单（没登录）
    await page.goto(base);
    await page.waitForFunction(() => window.ready);
    const marks = await page.evaluate(() => [...document.querySelectorAll(".notebook-side .side-item")]
      .filter((b) => ["table", "doc_rule", "doc_diary"].includes(b.dataset.item))
      .map((b) => ({ id: b.dataset.item, text: b.textContent, mark: b.querySelector(".side-access")?.dataset.access || "",
        label: b.querySelector(".side-access")?.getAttribute("aria-label") || "", title: b.title })));
    assert.deepEqual(marks.map(({ id, text, mark, label }) => ({ id, text, mark, label })), [
      { id: "table", text: "表格", mark: "", label: "" },
      { id: "doc_rule", text: "规章", mark: "read", label: "只读" },
      { id: "doc_diary", text: "日记", mark: "secret", label: "保密" },
    ]);
    assert.match(marks[1].title, /只读：AI 能看，不能改/);
    // 标记只用主题色：只读用 --muted，保密用 --accent
    const colors = await page.evaluate(() => {
      const probe = (v) => { const el = document.createElement("span"); el.style.color = `var(${v})`; document.body.append(el); const c = getComputedStyle(el).color; el.remove(); return c; };
      return {
        read: getComputedStyle(document.querySelector('.side-access[data-access="read"]')).color, muted: probe("--muted"),
        secret: getComputedStyle(document.querySelector('.side-access[data-access="secret"]')).color, accent: probe("--accent"),
        svg: !!document.querySelector('.side-access[data-access="secret"] svg'),
      };
    });
    assert.equal(colors.read, colors.muted);
    assert.equal(colors.secret, colors.accent);
    assert.ok(colors.svg);
    await shot(page, "sidebar-markers");
    checks.push("markers");

    await page.click('.side-item[data-item="table"]', { button: "right" });
    const itemMenu = page.locator("#notebook-menu");
    assert.equal(await itemMenu.isVisible(), true);
    assert.equal(await page.locator("#notebook-menu [data-history-entry]").isHidden(), true, "没登录没有「历史版本…」");
    await itemMenu.locator('[data-action="access"]').click();
    const accessMenu = page.locator("#notebook-access-menu");
    assert.equal(await accessMenu.isVisible(), true);
    assert.equal(await itemMenu.isHidden(), true);
    const options = await accessMenu.locator("button").evaluateAll((list) => list.map((b) => ({
      access: b.dataset.access, checked: b.getAttribute("aria-checked"), check: b.querySelector(".notebook-access-check").textContent,
      label: b.querySelector(".notebook-access-label").textContent })));
    assert.deepEqual(options, [
      { access: "write", checked: "true", check: "✓", label: "读写" },
      { access: "read", checked: "false", check: "", label: "只读" },
      { access: "secret", checked: "false", check: "", label: "保密" },
    ]);
    await shot(page, "access-menu");
    await accessMenu.locator('[data-access="secret"]').click();
    await page.waitForFunction(() => document.querySelector('.side-item[data-item="table"] .side-access[data-access="secret"]'));
    assert.deepEqual(await page.evaluate(() => window.calls.findLast((c) => c.name === "notebook_set_access").args), { id: "table", access: "secret" });
    assert.equal(await accessMenu.isHidden(), true);
    assert.match(await page.evaluate(() => window.toasts.at(-1)), /「表格」已设为保密/);
    // 再打开：保密打 ✓
    await page.click('.side-item[data-item="table"]', { button: "right" });
    await itemMenu.locator('[data-action="access"]').click();
    assert.equal(await accessMenu.locator('[data-access="secret"]').getAttribute("aria-checked"), "true");
    // 点当前的那个：什么都不调
    const before = await page.evaluate(() => window.calls.length);
    await accessMenu.locator('[data-access="secret"]').click();
    assert.equal(await page.evaluate((n) => window.calls.slice(n).filter((c) => c.name === "notebook_set_access").length, before), 0);
    // 改回读写：标记没了
    await page.click('.side-item[data-item="table"]', { button: "right" });
    await itemMenu.locator('[data-action="access"]').click();
    await accessMenu.locator('[data-access="write"]').click();
    await page.waitForFunction(() => !document.querySelector('.side-item[data-item="table"] .side-access'));
    checks.push("access menu");

    // ---------------------------------------------------------------- 历史版本（登录了）
    await page.goto(`${base}/?signed`);
    await page.waitForFunction(() => window.ready);
    await page.click('.side-item[data-item="doc_rule"]', { button: "right" });
    assert.equal(await page.locator("#notebook-menu [data-history-entry]").isVisible(), true);
    await itemMenu.locator('[data-action="history"]').click();
    const dialog = page.locator("#notebook-history-dialog");
    await page.waitForFunction(() => document.querySelector("#notebook-history-dialog .md h1")?.textContent === "第三版");
    assert.equal(await dialog.evaluate((d) => d.open), true);
    // 宿主对话框约定：dlg、form 第一个子元素、h3 是 form 的第一个子元素
    assert.deepEqual(await dialog.evaluate((d) => [d.classList.contains("dlg"), d.firstElementChild.tagName, d.firstElementChild.firstElementChild.tagName]),
      [true, "FORM", "H3"]);
    assert.match(await dialog.locator("h3").textContent(), /「规章」/);
    const rows = await dialog.locator(".notebook-history-version").evaluateAll((list) => list.map((b) => ({
      version: b.dataset.version, time: b.querySelector(".notebook-history-time").textContent,
      who: b.querySelector(".notebook-history-who").textContent,
      summary: b.querySelector(".notebook-history-summary")?.textContent || "",
      active: b.classList.contains("is-active") })));
    assert.deepEqual(rows, [
      { version: "3", time: "2026-12-01 14:03当前", who: "这台电脑", summary: "局部修改（+1/-0 行）", active: true },
      { version: "2", time: "2026-11-30 09:15", who: "在线 MCP · Gemini", summary: "补充第二条规则", active: false },
      { version: "1", time: "2026-11-29 20:40", who: "WinAuto · LAPTOP", summary: "新建文档（3 行）", active: false },
    ]);
    const restore = dialog.locator("[data-history-restore]");
    assert.equal(await restore.isDisabled(), true, "最新的那版就是现在的内容，不能恢复");
    // 对话框本身不滚：内容在固定高度的两栏里各自滚
    assert.equal(await dialog.evaluate((d) => d.scrollHeight <= d.clientHeight + 1), true);
    await shot(page, "history-doc-current");

    await dialog.locator('.notebook-history-version[data-version="2"]').click();
    await page.waitForFunction(() => document.querySelector("#notebook-history-dialog .md h1")?.textContent === "第二版");
    assert.equal(await restore.isDisabled(), false);
    // 文档里的 HTML 按文字显示，不执行
    assert.equal(await page.evaluate(() => window.pwned), undefined);
    assert.equal(await dialog.locator(".notebook-history-preview script").count(), 0);
    assert.match(await dialog.locator(".notebook-history-preview").textContent(), /<script>/);
    await shot(page, "history-doc-old");

    // 被裁掉的版本：预览里说清楚，不能恢复
    await dialog.locator('.notebook-history-version[data-version="1"]').click();
    await page.waitForFunction(() => /已经不在了/.test(document.querySelector("#notebook-history-dialog .notebook-history-preview").textContent));
    assert.equal(await restore.isDisabled(), true);

    // 取消确认：不恢复
    await dialog.locator('.notebook-history-version[data-version="2"]').click();
    await page.waitForFunction(() => document.querySelector("#notebook-history-dialog .md h1")?.textContent === "第二版");
    await page.evaluate(() => { window.confirmAnswer = false; });
    await restore.click();
    await page.waitForFunction(() => window.confirms?.length === 1);
    assert.equal(await page.evaluate(() => window.calls.some((c) => c.name === "visuhive_restore")), false);
    assert.equal(await dialog.evaluate((d) => d.open), true);
    // 确认：恢复、关框、提示
    await page.evaluate(() => { window.confirmAnswer = true; });
    await restore.click();
    await page.waitForFunction(() => !document.querySelector("#notebook-history-dialog").open);
    assert.deepEqual(await page.evaluate(() => window.calls.findLast((c) => c.name === "visuhive_restore").args), { key: "doc_rule", version: 2 });
    assert.match(await page.evaluate(() => window.confirms.at(-1).text), /2026-11-30 09:15（在线 MCP · Gemini）/);
    assert.match(await page.evaluate(() => window.toasts.at(-1)), /「规章」已恢复到 2026-11-30 09:15/);
    checks.push("history doc");

    // 表格：画成表，内容按文字显示
    await page.click('.side-item[data-item="table"]', { button: "right" });
    await itemMenu.locator('[data-action="history"]').click();
    await page.waitForFunction(() => document.querySelector("#notebook-history-dialog .notebook-history-version.is-active")?.dataset.version === "5");
    await dialog.locator('.notebook-history-version[data-version="4"]').click();
    await page.waitForFunction(() => document.querySelectorAll("#notebook-history-dialog .notebook-history-preview td").length === 4);
    const tableView = await dialog.locator(".notebook-history-preview table").evaluate((t) => ({
      head: [...t.querySelectorAll("th")].map((th) => th.textContent), cells: [...t.querySelectorAll("td")].map((td) => td.textContent),
      bold: t.querySelectorAll("b").length }));
    assert.deepEqual(tableView, { head: ["时间", "项目"], cells: ["09:00", "<b>晨会</b>", "10:00", "评审"], bold: 0 });
    await shot(page, "history-table");

    // 退出登录：对话框跟着关
    await page.evaluate(() => window.emit("visuhive_account", { signedIn: false, account: null, reason: "", sync: { state: "idle", error: "", lastSyncAt: null } }));
    assert.equal(await dialog.evaluate((d) => d.open), false);
    checks.push("history table");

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
