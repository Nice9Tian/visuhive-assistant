// 设置的独立原生窗口（web/settings.html）：皮肤读写、事件同步、关窗、请主窗口打开完整设置
const assert = require("node:assert/strict");
const fs = require("node:fs/promises");
const http = require("node:http");
const path = require("node:path");
const { chromium } = require("./testing_browser.cjs");

const root = path.resolve(__dirname, "..");
const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, "http://localhost");
  try {
    if (url.pathname === "/api.js") {
      res.setHeader("Content-Type", "text/javascript");
      res.end(`window.listeners=new Map();
        export async function call(cmd,args={}){window.calls.push([cmd,args]);
          if(cmd==='ui_settings_get')return {theme:'C'}; return null;}
        export function on(name,cb){listeners.set(name,cb);return()=>listeners.delete(name);}`);
      return;
    }
    if (url.pathname === "/") {
      res.setHeader("Content-Type", "text/html; charset=utf-8");
      const html = await fs.readFile(path.join(root, "web", "settings.html"), "utf8");
      res.end(html.replace('<script type="module" src="/settings.js"></script>',
        `<script>window.calls=[];window.native=[];window.__TAURI__={core:{invoke:async(name,args)=>native.push([name,args])},event:{emitTo:async(target,name)=>native.push(['emitTo',target,name])},window:{getCurrentWindow:()=>({startDragging:async()=>native.push(['startDragging'])})}}</script><script type="module" src="/settings.js"></script>`));
      return;
    }
    const map = {
      "/settings.js": ["web", "settings.js"], "/subwindow_chrome.js": ["web", "subwindow_chrome.js"],
      "/detached.css": ["web", "detached.css"], "/style.css": ["web", "style.css"],
      "/theme/default_glass/theme.css": ["theme", "default_glass", "theme.css"], "/ui.js": ["web", "ui.js"],
    };
    if (!map[url.pathname]) { res.writeHead(404); res.end(); return; }
    res.setHeader("Content-Type", url.pathname.endsWith(".css") ? "text/css" : "text/javascript");
    res.end(await fs.readFile(path.join(root, ...map[url.pathname])));
  } catch (error) { res.writeHead(500); res.end(String(error)); }
});

(async () => {
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  const browser = await chromium.launch({ channel: "msedge", headless: true });
  try {
    const page = await browser.newPage({ viewport: { width: 560, height: 640 } });
    const errors = []; page.on("pageerror", error => errors.push(error.message));
    const base = `http://127.0.0.1:${server.address().port}/`;
    await page.goto(base);
    await page.waitForFunction(() => window.__winautoSettingsReady === true);
    assert.equal(await page.locator("#settings-native").getAttribute("open"), "");
    assert.ok(await page.evaluate(() => document.body.classList.contains("theme-C")), "读到的皮肤要套上");
    assert.equal(await page.locator("#settings-theme .is-active").getAttribute("data-theme"), "C");

    // 透明背景与圆角挖空：html/body 透明，壳收到带圆角半径的 dialog 可点区域
    const bg = await page.evaluate(() => ({
      html: getComputedStyle(document.documentElement).backgroundColor,
      body: getComputedStyle(document.body).backgroundColor,
    }));
    assert.equal(bg.html, "rgba(0, 0, 0, 0)", "无边框透明窗口 html 背景要透明");
    assert.equal(bg.body, "rgba(0, 0, 0, 0)", "无边框透明窗口 body 背景要透明");
    await page.waitForFunction(() => native.some(([n, a]) => n === "set_hit_regions" && Array.isArray(a?.regions) && a.regions.length > 0));
    const hitRegion = await page.evaluate(() => native.findLast(([n, a]) => n === "set_hit_regions" && Array.isArray(a?.regions))?.[1]?.regions?.[0]);
    assert.equal(hitRegion.length, 5, "子窗口可点区域要带上圆角半径");
    assert.ok(hitRegion[2] > 200 && hitRegion[3] > 100 && hitRegion[4] >= 18, `圆角可点区域异常：${JSON.stringify(hitRegion)}`);

    // 标题栏事件转发：按住标题区域拖动转发为原生 startDragging，点按钮不转发
    const headBox = await page.locator("#settings-native .dlg-head h3").boundingBox();
    await page.mouse.move(headBox.x + 10, headBox.y + 10);
    await page.mouse.down();
    await page.mouse.up();
    await page.waitForFunction(() => native.some(([n]) => n === "startDragging"));
    const dragBeforeBtn = await page.evaluate(() => native.filter(([n]) => n === "startDragging").length);

    await page.locator('#settings-theme [data-theme="B"]').click();
    assert.equal(await page.evaluate(() => native.filter(([n]) => n === "startDragging").length), dragBeforeBtn, "点内容区按钮不触发标题栏拖动");
    assert.ok(await page.evaluate(() => calls.some(([n, a]) => n === "ui_settings_set" && a.theme === "B")), "点皮肤要存进 ui_settings");
    assert.ok(await page.evaluate(() => document.body.classList.contains("theme-B")));

    // 主窗口那边换了皮肤，后台广播 ui_theme，这边跟着换
    await page.evaluate(() => listeners.get("ui_theme")("C"));
    assert.equal(await page.locator("#settings-theme .is-active").getAttribute("data-theme"), "C");

    await page.locator("#open-legacy-settings").click();
    await page.waitForFunction(() => native.some(([n]) => n === "close_settings_window"));
    assert.ok(await page.evaluate(() => native.some(([n, t, e]) => n === "emitTo" && t === "main" && e === "winauto-open-settings-legacy")));

    // 右上角 × 按钮不触发拖动，且关闭 dialog 后原生窗口跟着关
    await page.goto(base);
    await page.waitForFunction(() => window.__winautoSettingsReady === true);
    await page.locator("#settings-native .dlg-close").click();
    await page.waitForFunction(() => native.some(([n]) => n === "close_settings_window"));
    assert.equal(await page.evaluate(() => native.filter(([n]) => n === "startDragging").length), 0, "点标题栏关闭按钮不触发拖动");

    // 「完成」关掉 dialog，原生窗口跟着关
    await page.goto(base);
    await page.waitForFunction(() => window.__winautoSettingsReady === true);
    await page.locator("#settings-native footer [data-close]").click();
    await page.waitForFunction(() => native.some(([n]) => n === "close_settings_window"));
    assert.deepEqual(errors, []);
    console.log(JSON.stringify({ result: "PASS", checks: ["transparent bg", "rounded hit regions", "titlebar drag forward", "theme load", "theme save", "theme event", "legacy bridge", "close button", "native close"] }));
  } finally {
    await browser.close();
    await new Promise(resolve => server.close(resolve));
  }
})().catch(error => { console.error(error); process.exitCode = 1; });
