// AI 记事本顶部的 VisuHive 账号：登录、显示同步状态、立即同步、退出；扩展没加载时按钮藏起来。
// 后台接口用假的（window.calls 记下调用），不出网。跑法同别的界面浏览器测试（NODE_PATH 指向 Playwright）。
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
  const signedOut = { signedIn: false, account: null, origin: "https://visuhive.com", reason: "", sync: { state: "idle", error: "", lastSyncAt: null } };
  const signedIn = { signedIn: true, account: { id: "acc_a", name: "alice" }, origin: "https://visuhive.com", reason: "",
    sync: { state: "idle", error: "", lastSyncAt: "2026-11-21T10:00:00" } };
  export async function call(name, args = {}) {
    window.calls.push({ name, args });
    if (name === "visuhive_status") {
      if (new URLSearchParams(location.search).has("noext")) throw new Error("没有这个命令：visuhive_status");
      return signedOut;
    }
    if (name === "visuhive_login") {
      if (args.password !== "right-password") throw new Error("账号名或密码不对。");
      return signedIn;
    }
    if (name === "visuhive_sync") return signedIn;
    if (name === "visuhive_logout") return signedOut;
    if (name === "ui_settings_get") return { notebook_view: "table" };
    if (name === "notebook_items") return { items: [{ id: "table", kind: "sheet", title: "表格" }] };
    if (name === "table_get") return { name: "table", ready: true, cols: ["时间", "项目", "备注"], rows: [["1", "a", ""]] };
    return {};
  }
`;
const UI = `
  export const $ = (selector) => document.querySelector(selector);
  export async function run(_button, work) { return await work(); }
  export async function promptText() { return null; }
  export async function confirmText(options) { (window.confirms ||= []).push(options); return true; }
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
        <style>.notebook{position:absolute;left:20px;top:20px;width:560px;height:320px;box-sizing:border-box}</style>
        ${panel}<script type="module">
          import { init } from "/table-ui.js";
          await init(); window.ready = true;
        </script>`);
      return;
    }
    if (url.pathname === "/style.css") {
      res.setHeader("Content-Type", "text/css; charset=utf-8");
      return res.end(await fs.readFile(path.join(WEB, "style.css")));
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

(async () => {
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const browser = await chromium.launch({ headless: true, channel: "msedge" });
  const checks = [];
  try {
    const base = `http://127.0.0.1:${server.address().port}`;
    const page = await browser.newPage({ viewport: { width: 900, height: 700 } });
    const errors = [];
    page.on("pageerror", (error) => errors.push(error.message));

    // 扩展没加载：按钮藏起来，表格照样显示「仅本地」
    await page.goto(`${base}/?noext`);
    await page.waitForFunction(() => window.ready);
    assert.equal(await page.locator("#notebook-account").isHidden(), true);
    checks.push("hidden without extension");

    await page.goto(base);
    await page.waitForFunction(() => window.ready);
    const button = page.locator("#notebook-account");
    assert.equal(await button.textContent(), "登录");
    assert.match(await page.locator("#table-status").textContent(), /仅本地/);
    checks.push("signed out");

    await button.click();
    const dialog = page.locator("#notebook-login-dialog");
    assert.equal(await dialog.evaluate((d) => d.open), true);
    await page.fill('#notebook-login-dialog input[name="name"]', "alice");
    await page.fill('#notebook-login-dialog input[name="password"]', "wrong");
    await page.click('#notebook-login-dialog button[type="submit"]');
    await page.waitForFunction(() => !document.querySelector(".notebook-login-error").hidden);
    assert.equal(await page.locator(".notebook-login-error").textContent(), "账号名或密码不对。");
    assert.equal(await dialog.evaluate((d) => d.open), true, "密码不对时登录框不关");
    checks.push("wrong password stays open");

    await page.fill('#notebook-login-dialog input[name="password"]', "right-password");
    await page.click('#notebook-login-dialog button[type="submit"]');
    await page.waitForFunction(() => document.querySelector("#notebook-account").textContent === "alice");
    assert.equal(await dialog.evaluate((d) => d.open), false);
    assert.equal(await page.locator('#notebook-login-dialog input[name="password"]').inputValue(), "");
    assert.deepEqual(await page.evaluate(() => window.calls.findLast((c) => c.name === "visuhive_login").args),
      { name: "alice", password: "right-password" });
    assert.match(await page.locator("#table-status").textContent(), /已同步到 VisuHive/);
    checks.push("login");

    // 后台推来「连不上」：账号名变警告色，状态行说改动先存在本机
    await page.evaluate(() => window.emit("visuhive_account", { signedIn: true, account: { id: "acc_a", name: "alice" },
      reason: "", sync: { state: "offline", error: "连不上 VisuHive", lastSyncAt: null } }));
    assert.equal(await button.getAttribute("data-state"), "offline");
    assert.match(await button.getAttribute("title"), /连不上 VisuHive/);
    assert.match(await page.locator("#table-status").textContent(), /改动先存在本机/);
    checks.push("offline state");

    await button.click();
    const menu = page.locator("#notebook-account-menu");
    assert.equal(await menu.isVisible(), true);
    await menu.locator('[data-action="sync"]').click();
    await page.waitForFunction(() => window.calls.some((c) => c.name === "visuhive_sync"));
    assert.equal(await menu.isHidden(), true);
    checks.push("sync now");

    await button.click();
    await menu.locator('[data-action="logout"]').click();
    await page.waitForFunction(() => document.querySelector("#notebook-account").textContent === "登录");
    assert.equal(await page.evaluate(() => window.confirms.length), 1);
    checks.push("logout");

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
