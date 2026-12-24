const assert = require("node:assert/strict");
const fs = require("node:fs/promises");
const { createServer } = require("node:http");
const path = require("node:path");
const { chromium } = require("./testing_browser.cjs");

const API = `
  window.calls = [];
  export async function call(name, args = {}) { window.calls.push({ name, args }); return {}; }
`;
const UI = `
  export const $ = (selector) => document.querySelector(selector);
  export function toast(message) { (window.toasts ||= []).push(message); }
`;

const server = createServer(async (req, res) => {
  try {
    const url = new URL(req.url, "http://localhost");
    if (url.pathname === "/") {
      res.setHeader("Content-Type", "text/html; charset=utf-8");
      res.end(`<!doctype html><meta charset="utf-8"><style>
        html,body{margin:0;width:800px;min-height:700px}.topbar{height:0}main{position:relative}
        section{box-sizing:border-box}.table-head{height:36px}.body{height:200px}
      </style><div class="topbar"></div><main><div id="panels">
        <section id="notebook"><div class="table-head"><button data-widget-fold>fold</button></div><div class="body"></div></section>
        <section id="follower"><div class="table-head"></div></section>
        <section id="collision"><div class="table-head"></div></section>
      </div></main><script type="module">
        import * as layout from "/layout.js";
        const items = [
          { id: "panel:table", label: "AI 记事本", el: document.querySelector("#notebook") },
          { id: "panel:follower", label: "Follower", el: document.querySelector("#follower") },
          { id: "panel:collision", label: "Collision", el: document.querySelector("#collision") },
        ];
        layout.setup({ items, saved: { layout: {
          "panel:table": { x: 22, y: 12, w: 360, h: 280 },
          "panel:follower": { x: 22, y: 310, w: 360, h: 180 },
          "panel:collision": { x: 22, y: 600, w: 360, h: 100 },
        }, hidden: [], folds: {} }, geometry: () => ({ scale: 1,
          window: { x: 0, y: 0, width: 800, height: 700 }, work: { x: 0, y: 0, width: 800, height: 700 } }) });
        window.layoutApi = layout; window.ready = true;
      </script>`);
      return;
    }
    res.setHeader("Content-Type", "text/javascript; charset=utf-8");
    if (url.pathname === "/api.js") return res.end(API);
    if (url.pathname === "/ui.js") return res.end(UI);
    if (url.pathname === "/layout.js") return res.end(await fs.readFile(path.join(__dirname, "layout.js")));
    if (url.pathname === "/layout_presets.js") return res.end(await fs.readFile(path.join(__dirname, "layout_presets.js")));
    res.writeHead(404); res.end("not found");
  } catch (error) {
    res.writeHead(500); res.end(String(error));
  }
});

(async () => {
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const browser = await chromium.launch({ headless: true, channel: "msedge" });
  try {
    const page = await browser.newPage({ viewport: { width: 800, height: 700 } });
    const errors = [];
    page.on("pageerror", (error) => errors.push(error.message));
    await page.goto(`http://127.0.0.1:${server.address().port}`);
    await page.waitForFunction(() => window.ready);

    const grown = await page.evaluate(() => {
      document.querySelector("#notebook").dispatchEvent(new CustomEvent("winauto-widget-fit-height-request", {
        bubbles: true, detail: { height: 500 },
      }));
      return window.layoutApi.snapshot();
    });
    assert.deepEqual(grown.map((item) => item.rect.h), [500, 180, 100]);
    assert.equal(grown[1].rect.y, 530, "a snapped follower must retain the 18px gap after growth");

    const capped = await page.evaluate(() => {
      const result = window.layoutApi.fitWidgetHeight("panel:table", 2000);
      return { result, snapshot: window.layoutApi.snapshot() };
    });
    assert.deepEqual(capped.result, { id: "panel:table", height: 658, requested: 2000, capped: true });
    assert.equal(capped.snapshot[1].rect.y, 688);
    assert.equal(capped.snapshot[2].rect.y, 886,
      "a displaced non-follower must clear the root and every already moved follower");

    const shrunk = await page.evaluate(() => {
      const result = window.layoutApi.fitWidgetHeight("panel:table", 240);
      return { result, snapshot: window.layoutApi.snapshot() };
    });
    assert.equal(shrunk.result.height, 240);
    assert.equal(shrunk.snapshot[1].rect.y, 270, "the follower must return upward with the fitted widget");
    assert.equal(shrunk.snapshot[2].rect.y, 468,
      "the displaced widget becomes the next chain member and must preserve its gap when shrinking");
    await page.waitForTimeout(380);
    const persisted = await page.evaluate(() => window.calls.filter((entry) => entry.name === "ui_settings_set").at(-1));
    assert.equal(persisted.args.layout["panel:table"].h, 240);
    assert.equal(persisted.args.layout["panel:follower"].y, 270);
    assert.equal(persisted.args.layout["panel:collision"].y, 468);

    await page.locator("[data-widget-fold]").click();
    const folded = await page.evaluate(() => ({
      before: window.layoutApi.snapshot()[0],
      result: window.layoutApi.fitWidgetHeight("panel:table", 400),
      after: window.layoutApi.snapshot()[0],
    }));
    assert.equal(folded.before.folded, true);
    assert.equal(folded.result, null, "fit-height must not overwrite the inactive expanded size while folded");
    assert.deepEqual(folded.after.rect, folded.before.rect);
    assert.deepEqual(errors, []);
    console.log(JSON.stringify({ result: "PASS", grown: grown.map((item) => item.rect), capped: capped.result,
      shrunk: shrunk.snapshot.map((item) => item.rect), persisted: persisted.args.layout }));
  } finally {
    await browser.close();
    server.close();
  }
})().catch((error) => {
  console.error(error);
  server.close();
  process.exitCode = 1;
});
