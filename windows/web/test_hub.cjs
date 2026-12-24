const assert = require("node:assert/strict");
const fs = require("node:fs/promises");
const { createServer } = require("node:http");
const path = require("node:path");
const { chromium } = require("./testing_browser.cjs");

const root = path.resolve(__dirname, "..");
const calls = [];
const server = createServer(async (req, res) => {
  try {
    const url = new URL(req.url, "http://localhost");
    if (url.pathname === "/api/events") {
      res.writeHead(200, { "Content-Type": "text/event-stream" }); res.end(); return;
    }
    if (url.pathname === "/api/call") {
      const chunks = []; for await (const chunk of req) chunks.push(chunk);
      const request = JSON.parse(Buffer.concat(chunks).toString("utf8")); calls.push(request);
      let result = {};
      if (request.cmd === "window_permissions_get") result = { pages: { "page:source": { access: "read", folders: [] } }, folders: {} };
      if (request.cmd === "hub_transfer_open") result = {
        transferId: request.args.transfer_id, widgetId: request.args.widget_id, access: request.args.access,
        status: "active", semantic: request.args.semantic, visual: { available: false },
      };
      if (request.cmd === "hub_transfer_open") await new Promise((resolve) => setTimeout(resolve, 80));
      if (request.cmd === "hub_transfer_return") result = { transferId: request.args.transfer_id, status: "returned" };
      res.setHeader("Content-Type", "application/json"); res.end(JSON.stringify({ ok: true, result })); return;
    }
    if (url.pathname === "/") {
      res.setHeader("Content-Type", "text/html; charset=utf-8");
      res.end(`<!doctype html><meta charset="utf-8"><style>
        html,body{margin:0}main{position:relative;height:1800px}.widget{position:absolute}.hub-ghost{position:absolute}
        .widget-grip,.widget-resize{position:absolute}.widget-close,.widget-hub{position:absolute;top:4px;width:28px;height:28px}.widget-close{right:4px}.widget-hub{right:36px}
        .notebook-main{position:absolute;left:100px;top:40px;right:10px;bottom:10px}.widget[hidden]{display:none}
      </style><header class="topbar"></header><main>
        <section id="hub" data-widget-id="panel:table" data-hub-host><div class="table-head"><h2>AI 记事本</h2><button data-widget-fold>fold</button></div><div class="notebook-main" data-hub-area></div></section>
        <section id="chat" data-widget-id="panel:ai_voice"><div class="table-head"><h2>AI Chat</h2><button data-widget-fold>fold</button></div></section>
        <section id="source" data-widget-id="page:source"><div class="stick-body" style="position:absolute;left:20px;top:50px;width:120px;height:80px"></div><h2>Project Alpha</h2><p>Visible semantic fact</p><input aria-label="note" value="draft value"></section>
        <section id="follower" data-widget-id="page:follower"><h2>Follower</h2></section>
      </main><div id="toasts"></div><script type="module">
        import * as layout from "/layout.js"; import * as permissions from "/permissions.js"; import * as hub from "/hub.js";
        import * as hittest from "/hittest.js"; window.hittest = hittest;
        await permissions.setup();
        layout.setup({items:[
          {id:"panel:table",label:"Global Hub",el:document.querySelector("#hub")},
          {id:"panel:ai_voice",label:"AI Chat",el:document.querySelector("#chat")},
          {id:"page:source",label:"Project Alpha",el:document.querySelector("#source")},
          {id:"page:follower",label:"Follower",el:document.querySelector("#follower")},
        ],saved:{layout:{
          "panel:table":{x:22,y:20,w:360,h:220},"panel:ai_voice":{x:22,y:260,w:300,h:160},"page:source":{x:22,y:440,w:300,h:180},"page:follower":{x:22,y:638,w:300,h:120},
        }},geometry:()=>null});
        hub.setup(); window.layout=layout; window.hubContexts=[];
        window.addEventListener("winauto-hub-context",event=>window.hubContexts.push(event.detail));
      </script>`); return;
    }
    const file = url.pathname.startsWith("/theme/") ? path.join(__dirname, "..", url.pathname.slice(1)) : path.join(__dirname, url.pathname.slice(1));
    res.setHeader("Content-Type", "text/javascript"); res.end(await fs.readFile(file));
  } catch (error) { res.writeHead(500); res.end(String(error)); }
});

(async () => {
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const browser = await chromium.launch({ headless: true, channel: "msedge" });
  try {
    const page = await browser.newPage({ viewport: { width: 900, height: 600 } });
    page.setDefaultTimeout(5000);
    const errors = []; page.on("pageerror", (error) => errors.push(error.stack || error.message));
    await page.goto(`http://127.0.0.1:${server.address().port}`);
    await page.waitForTimeout(100);
    if (errors.length) throw new Error(`page errors: ${errors.join(" | ")}`);
    await page.waitForFunction(() => window.layout && Array.isArray(window.hubContexts));
    await page.getByRole("button", { name: "发送 Project Alpha 到 Hub" }).dblclick();
    await page.waitForTimeout(300);
    if (errors.length) throw new Error(`page errors after send: ${errors.join(" | ")}`);
    const toastText = await page.locator("#toasts").innerText();
    assert.equal(await page.evaluate(() => window.hubContexts.length), 1, `Hub call trace: ${JSON.stringify(calls)}; toast: ${toastText}`);
    const state = await page.evaluate(() => ({
      pages: window.layout.snapshot(),
      ghostActions: [...document.querySelectorAll(".hub-ghost button")].map((button) => button.textContent),
      context: window.hubContexts[0],
    }));
    const source = state.pages.find((item) => item.id === "page:source");
    const follower = state.pages.find((item) => item.id === "page:follower");
    const chat = state.pages.find((item) => item.id === "panel:ai_voice");
    // 记事本内容区在 (22+100, 20+40)，大小 (360-110)×(220-50)
    const area = { x: 122, y: 60, w: 250, h: 170 };
    assert.equal(source.hub.active, true);
    assert.equal(source.hub.shown, true);
    assert.deepEqual(source.hub.origin, { x: 22, y: 440, w: 300, h: 180 });
    assert.deepEqual(source.rect, area, "the sent page is shown over the notebook content area");
    assert.deepEqual(follower.rect, { x: 22, y: 638, w: 300, h: 120 }, "sending must not move downstream pages");
    assert.deepEqual(chat.rect, { x: 22, y: 260, w: 300, h: 160 }, "AI Chat is no longer moved next to the Hub");
    assert.equal(chat.hub, null);
    assert.deepEqual(state.ghostActions, ["跳转到 Hub", "拉回原位"]);
    assert.equal(state.context.access, "read");
    const opened = calls.find((item) => item.cmd === "hub_transfer_open");
    assert.equal(calls.filter((item) => item.cmd === "hub_transfer_open").length, 1, "a fast double click must coalesce into one snapshot");
    assert.equal(opened.args.access, "read", "Hub inherits the source Tag permission");
    assert.match(opened.args.semantic.text, /Visible semantic fact/);
    assert.equal(opened.args.semantic.tree.children.some((item) => item.name?.includes("发送")), false, "host controls are excluded from semantic capture");
    assert.equal(opened.args.semantic.tree.children.some((item) => item.value === "draft value"), true);

    // 临时位置不落盘：保存的排版里仍是原位置
    await page.waitForTimeout(400);
    const saved = [...calls].reverse().find((item) => item.cmd === "ui_settings_set" && item.args.layout)?.args.layout;
    if (saved) assert.deepEqual(saved["page:source"], { x: 22, y: 440, w: 300, h: 180 });

    const multi = await page.evaluate(() => {
      const visible = (id) => !document.querySelector(`[data-widget-id="${id}"]`).hidden;
      const rect = (id) => window.layout.snapshot().find((item) => item.id === id).rect;
      window.layout.sendToHub("page:follower");
      const second = { source: visible("page:source"), follower: visible("page:follower"), rect: rect("page:follower") };
      document.dispatchEvent(new CustomEvent("winauto-hub-show", { detail: { id: "page:source" } }));
      const picked = { source: visible("page:source"), follower: visible("page:follower") };
      document.dispatchEvent(new CustomEvent("winauto-hub-show", { detail: { id: null } }));
      const none = { source: visible("page:source"), follower: visible("page:follower") };
      document.dispatchEvent(new CustomEvent("winauto-hub-show", { detail: { id: "page:source" } }));
      window.layout.setRect("panel:table", { x: 420, y: 20, w: 400, h: 260 });
      const moved = rect("page:source");
      window.layout.setFolded("panel:table", true);
      const folded = visible("page:source");
      window.layout.setFolded("panel:table", false);
      const unfolded = { visible: visible("page:source"), rect: rect("page:source") };
      window.layout.returnFromHub("page:follower");
      return { second, picked, none, moved, folded, unfolded, followerBack: rect("page:follower"), followerVisible: visible("page:follower") };
    });
    assert.deepEqual(multi.second, { source: false, follower: true, rect: { x: 122, y: 60, w: 250, h: 170 } }, "only the newest Hub page is shown");
    assert.deepEqual(multi.picked, { source: true, follower: false }, "choosing a Hub item in the notebook side bar switches the shown page");
    assert.deepEqual(multi.none, { source: false, follower: false }, "leaving the Hub shows the notebook's own content again");
    assert.deepEqual(multi.moved, { x: 520, y: 60, w: 290, h: 210 }, "the shown page follows the notebook content area");
    assert.equal(multi.folded, false, "a folded notebook has no content area to show the page in");
    assert.equal(multi.unfolded.visible, true);
    assert.deepEqual(multi.followerBack, { x: 22, y: 638, w: 300, h: 120 });
    assert.equal(multi.followerVisible, true);

    // 贴住的外部窗口排在组件窗口下面：分页进了 Hub 叠在记事本上时，记事本要在窗口露出来的地方挖空、并让出点击
    const hole = await page.evaluate(() => {
      const source = document.querySelector("#source"), body = source.querySelector(".stick-body");
      body.setAttribute("data-see-through", "");
      window.layout.updateHubHole();
      const hubEl = document.querySelector("#hub"), h = hubEl.getBoundingClientRect(), b = body.getBoundingClientRect();
      const clip = hubEl.style.clipPath;
      source.classList.add("stick", "is-engaged");
      const regions = window.hittest.collect();
      const center = [b.left + b.width / 2, b.top + b.height / 2];
      const covered = regions.some(([x, y, w, hh]) => center[0] >= x && center[0] < x + w && center[1] >= y && center[1] < y + hh);
      source.classList.remove("stick", "is-engaged");
      document.dispatchEvent(new CustomEvent("winauto-hub-show", { detail: { id: null } }));
      const cleared = hubEl.style.clipPath;
      document.dispatchEvent(new CustomEvent("winauto-hub-show", { detail: { id: "page:source" } }));
      const back = hubEl.style.clipPath;
      body.removeAttribute("data-see-through");
      window.layout.updateHubHole();
      return { clip, expected: [Math.round(b.left - h.left), Math.round(b.top - h.top), Math.round(b.width), Math.round(b.height)],
        covered, cleared, back, removed: hubEl.style.clipPath };
    });
    const [hx, hy, hw, hh] = hole.expected;
    const numbers = (hole.clip.match(/-?\d+(\.\d+)?/g) || []).map(Number).slice(-5);
    assert.ok(hole.clip.includes("evenodd"), `the notebook clip is an evenodd path: ${hole.clip}`);
    assert.deepEqual(numbers, [hx, hy, hx + hw, hy + hh, hx], `the notebook is cut open where the pinned window shows through: ${hole.clip}`);
    assert.equal(hole.covered, false, "an engaged pinned window in the Hub receives clicks through the notebook too");
    assert.equal(hole.cleared, "", "no hole while the notebook shows its own content");
    assert.ok(hole.back.includes("evenodd"), "the hole comes back when the page is shown again");
    assert.equal(hole.removed, "", "no hole when the page has nothing to see through");

    await page.getByRole("button", { name: "拉回原位", exact: true }).click();
    await page.waitForFunction(() => !window.layout.snapshot().find((item) => item.id === "page:source").hub);
    assert.deepEqual(await page.evaluate(() => window.layout.snapshot().find((item) => item.id === "page:source").rect),
      { x: 22, y: 440, w: 300, h: 180 });
    assert.equal(await page.evaluate(() => document.querySelector("#source").hidden), false);
    assert.equal(await page.evaluate(() => document.querySelectorAll(".hub-ghost").length), 0);
    assert.ok(calls.some((item) => item.cmd === "hub_transfer_return"));
    assert.deepEqual(errors, []);
    console.log(JSON.stringify({ result: "PASS", checks: ["permission inheritance", "one-time semantic snapshot", "double-click coalescing", "shown in notebook content area", "exact ghost", "no follower movement", "AI Chat untouched", "one shown at a time", "follows notebook", "hidden while folded", "exact return", "transient rect not persisted"] }));
  } finally { await browser.close(); server.close(); }
})().catch((error) => { console.error(error); server.close(); process.exitCode = 1; });
