// 子窗口（页面里的 <dialog>）按住顶部标题区域可以拖动；拖完把新位置报给壳，关掉再打开回到正中。
const assert = require("node:assert/strict");
const fs = require("node:fs/promises");
const { createServer } = require("node:http");
const path = require("node:path");
const { chromium } = require("./testing_browser.cjs");

const server = createServer(async (req, res) => {
  try {
    const url = new URL(req.url, "http://localhost");
    if (url.pathname === "/api/events") { res.writeHead(200, { "Content-Type": "text/event-stream" }); res.end(); return; }
    if (url.pathname === "/api/call") { res.setHeader("Content-Type", "application/json"); res.end('{"ok":true,"result":{}}'); return; }
    if (url.pathname === "/") {
      res.setHeader("Content-Type", "text/html; charset=utf-8");
      res.end(`<!doctype html><meta charset="utf-8"><link rel="stylesheet" href="/style.css">
        <body class="theme-B"><header class="topbar"></header><main><section id="a" class="group"><h2>A</h2></section></main>
        <dialog id="settings-dialog" class="dlg"><h3>设置</h3><label>名字 <input id="name"></label><button id="close">关闭</button></dialog>
        <div id="toasts"></div>
        <script>
          window.nativeCalls = [];
          window.__TAURI__ = { core: { invoke: (name, args) => { window.nativeCalls.push({ name, args }); return Promise.resolve(null); } } };
        </script>
        <script type="module">
          import * as layout from "/layout.js";
          layout.setup({ items: [{ id: "page:a", label: "A", el: document.querySelector("#a") }], saved: { layout: { "page:a": { x: 20, y: 20, w: 200, h: 120 } } }, geometry: () => null });
          document.querySelector("#close").onclick = () => document.querySelector("#settings-dialog").close();
          window.ready = true;
        </script>`);
      return;
    }
    const file = url.pathname.startsWith("/theme/") ? path.join(__dirname, "..", url.pathname.slice(1)) : path.join(__dirname, url.pathname.slice(1));
    res.setHeader("Content-Type", url.pathname.endsWith(".css") ? "text/css" : "text/javascript");
    res.end(await fs.readFile(file));
  } catch (error) {
    res.writeHead(500);
    res.end(String(error));
  }
});

(async () => {
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const browser = await chromium.launch({ headless: true, channel: "msedge" });
  try {
    const page = await browser.newPage({ viewport: { width: 1000, height: 700 } });
    const errors = [];
    page.on("pageerror", (error) => errors.push(error.message));
    await page.goto(`http://127.0.0.1:${server.address().port}`);
    await page.waitForFunction(() => window.ready);
    const dialog = page.locator("#settings-dialog");
    const openCalls = () => page.evaluate(() => window.nativeCalls.filter((c) => c.name === "set_dialog_open" && c.args.open).length);

    await page.evaluate(() => document.querySelector("#settings-dialog").showModal());
    assert.equal(await openCalls(), 1, "打开时通知壳把主窗口提到最顶");
    const before = await dialog.boundingBox();

    // 按住标题拖动
    await page.mouse.move(before.x + 40, before.y + 16);
    await page.mouse.down();
    await page.mouse.move(before.x - 160, before.y - 120, { steps: 6 });
    await page.mouse.up();
    const moved = await dialog.boundingBox();
    assert.ok(Math.abs(moved.x - (before.x - 200)) <= 2 && Math.abs(moved.y - (before.y - 136)) <= 2,
      `标题区域应能拖动子窗口：${JSON.stringify(before)} → ${JSON.stringify(moved)}`);
    assert.equal(await openCalls(), 2, "拖完把新位置报给壳，让新位置下的贴住窗口让开");
    const reported = await page.evaluate(() => window.nativeCalls.filter((c) => c.name === "set_dialog_open").at(-1).args.rect);
    assert.ok(Math.abs(reported[0] - (moved.x - 20)) <= 1 && Math.abs(reported[1] - (moved.y - 20)) <= 1);

    // 输入框里按下不拖动
    const input = await page.locator("#name").boundingBox();
    await page.mouse.move(input.x + 5, input.y + 5);
    await page.mouse.down();
    await page.mouse.move(input.x + 200, input.y + 200, { steps: 4 });
    await page.mouse.up();
    assert.deepEqual(await dialog.boundingBox(), moved, "控件上按下不能拖动子窗口");

    // 拖不出窗口可见范围
    await page.mouse.move(moved.x + 40, moved.y + 16);
    await page.mouse.down();
    await page.mouse.move(-500, -500, { steps: 4 });
    await page.mouse.up();
    const clamped = await dialog.boundingBox();
    assert.ok(clamped.x >= -1 && clamped.y >= -1, `子窗口不能被拖出可见范围：${JSON.stringify(clamped)}`);

    await page.locator("#close").click();
    await page.waitForFunction(() => window.nativeCalls.some((c) => c.name === "set_dialog_open" && !c.args.open), null, { timeout: 3000 });
    await page.evaluate(() => document.querySelector("#settings-dialog").showModal());
    const reopened = await dialog.boundingBox();
    assert.ok(Math.abs(reopened.x - before.x) <= 1 && Math.abs(reopened.y - before.y) <= 1, "关掉再打开回到正中");
    assert.deepEqual(errors, []);
    console.log(JSON.stringify({ result: "PASS", checks: ["drag by title", "reports new rect", "controls do not drag", "clamped", "reopen centered"] }));
  } finally {
    await browser.close();
    server.close();
  }
})().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
