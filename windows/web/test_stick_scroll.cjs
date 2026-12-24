// 窗口的最小尺寸塞不进底板内容区（比如发送到 Hub）：内容区变成可以横向 / 纵向滚动的视口，
// 同步给壳的是整个窗口的位置（随滚动反向挪）和视口（clip，壳据此裁窗口区域）；点滚动条不把焦点交给窗口。
const assert = require("node:assert/strict");
const fs = require("node:fs/promises");
const { createServer } = require("node:http");
const path = require("node:path");
const { chromium } = require("./testing_browser.cjs");

const root = path.resolve(__dirname, "..");
const server = createServer(async (req, res) => {
  try {
    const url = new URL(req.url, "http://localhost");
    if (url.pathname === "/api/events") { res.writeHead(200, { "Content-Type": "text/event-stream" }); res.end(); return; }
    if (url.pathname === "/api/call") {
      let body = ""; for await (const chunk of req) body += chunk;
      const request = JSON.parse(body || "{}");
      res.setHeader("Content-Type", "application/json");
      res.end(JSON.stringify({ ok: true, result: request.args || {} }));
      return;
    }
    if (url.pathname === "/favicon.ico" || url.pathname === "/stick/icon") { res.writeHead(204); res.end(); return; }
    if (url.pathname === "/") {
      res.setHeader("Content-Type", "text/html; charset=utf-8");
      res.end(`<!doctype html><meta charset="utf-8"><link rel="stylesheet" href="/style.css"><style>
        html,body{margin:0} main{position:relative;min-height:1200px}.group{box-sizing:border-box}.stick-head{height:40px}.stick-body{height:180px}
      </style><body class="theme-B"><header class="topbar"></header><main><div id="groups"></div></main><dialog id="stick-dialog"><div id="stick-list"></div><button id="stick-refresh"></button><button id="stick-ok"></button></dialog>
      <script type="module">
        import * as layout from "/layout.js";
        import * as stick from "/stick.js";
        import * as hittest from "/hittest.js";
        import { registerWindowCandidateValidator } from "/window_matching.js";
        const settings={sticks:[],layout:{},hidden:[],folds:{}};
        let generation=0;
        window.invocations=[];
        window.__TAURI__={core:{invoke:async(name,args={})=>{
          window.invocations.push({name,args:structuredClone(args)});
          if(name==="stick_list")return [];
          if(name==="stick_attach_validated")return { ...args, generation:++generation, title:"GitHub Desktop", class:"Chrome_WidgetWin_1", exe:"C:/GitHubDesktop.exe", rect:{x:20,y:20,w:300,h:240} };
          return null;
        }}};
        registerWindowCandidateValidator("demo",{matches:()=>true,validate:async({candidate,binding})=>({
          accept:true, accountState:"main", stableIdentity:binding.stableIdentity, reason:"test"
        })});
        stick.mountSaved(settings,()=>({scale:1,window:{x:0,y:0},work:{width:900,height:700}}));
        layout.setup({items:[...document.querySelectorAll("[data-widget-id]")].map(el=>({id:el.dataset.widgetId,label:el.dataset.widgetLabel,el})),saved:settings,geometry:()=>null});
        await stick.start();
        window.hostStick=stick; window.hostLayout=layout; window.hittest=hittest;
      </script>`);
      return;
    }
    const file = path.join(root, url.pathname.startsWith("/theme/") ? "" : "web", url.pathname.slice(1));
    res.setHeader("Content-Type", url.pathname.endsWith(".css") ? "text/css" : "text/javascript");
    res.end(await fs.readFile(file));
  } catch (error) { res.writeHead(500); res.end(String(error)); }
});

(async () => {
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  // 无头浏览器默认 --hide-scrollbars，要看得到真实的滚动条
  const browser = await chromium.launch({ headless: true, channel: "msedge", ignoreDefaultArgs: ["--hide-scrollbars"] });
  try {
    const page = await browser.newPage({ viewport: { width: 900, height: 700 } });
    const errors = []; page.on("pageerror", e => errors.push(e.stack || e.message));
    await page.goto(`http://127.0.0.1:${server.address().port}`);
    await page.waitForFunction(() => window.hostStick?.isReady(), null, { timeout: 5000 });
    await page.evaluate(() => window.hostStick.createAccountPlaceholder({
      id: "gh", label: "GitHub Desktop", exe: "C:/GitHubDesktop.exe", validatorId: "demo", stableIdentity: "gh" }));
    await page.evaluate(() => window.hostStick.attachValidatedCandidate("stick:gh", { validatorId: "demo", stableIdentity: "gh",
      proposalId: 1, window: { hwnd: 101, pid: 202, createdAt: 300.25, exe: "C:/GitHubDesktop.exe", observation: {} } }));
    await page.evaluate(() => window.hostLayout.setRect("stick:gh", { x: 40, y: 40, w: 420, h: 260 }));
    const lastSync = () => page.evaluate(() => [...window.invocations].reverse().find(c => c.name === "stick_sync")?.args.items.find(i => i.hwnd === 101));
    await page.waitForFunction(() => window.invocations.some(c => c.name === "stick_sync" && c.args.items.some(i => i.hwnd === 101)));
    assert.equal((await lastSync()).clip, undefined, "放得下时不裁");

    // 壳报：这个窗口最小 1200×400（比内容区宽也比内容区高）
    await page.evaluate(() => dispatchEvent(new CustomEvent("winauto-stick", { detail: { event: "min-size", hwnd: 101, width: 1200, height: 400 } })));
    await page.waitForFunction(() => document.querySelector('[data-widget-id="stick:gh"] .stick-body').classList.contains("is-scrollable"));
    await page.waitForFunction(() => [...window.invocations].reverse().find(c => c.name === "stick_sync")?.args.items.find(i => i.hwnd === 101)?.clip);
    const view = await page.evaluate(() => {
      const body = document.querySelector('[data-widget-id="stick:gh"] .stick-body');
      const r = body.getBoundingClientRect();
      return { horizontal: body.scrollWidth > body.clientWidth, vertical: body.scrollHeight > body.clientHeight,
        client: { x: Math.round(r.left + body.clientLeft), y: Math.round(r.top + body.clientTop), w: body.clientWidth, h: body.clientHeight },
        barW: body.offsetWidth - body.clientWidth, barH: body.offsetHeight - body.clientHeight };
    });
    assert.ok(view.horizontal && view.vertical, "横向、纵向都能滚");
    assert.ok(view.barW > 0 && view.barH > 0, "右边和下边都有滚动条");
    let sync = await lastSync();
    assert.deepEqual(sync.clip, view.client, "视口 = 内容区去掉滚动条");
    assert.deepEqual({ x: sync.x, y: sync.y, w: sync.w, h: sync.h }, { x: view.client.x, y: view.client.y, w: 1200, h: 400 },
      "没滚时窗口左上角对齐视口，按最小尺寸放");

    // 滚动：窗口反向挪同样的距离，视口不变
    await page.evaluate(() => { const body = document.querySelector('[data-widget-id="stick:gh"] .stick-body'); body.scrollLeft = 150; body.scrollTop = 60; });
    await page.waitForFunction((x) => [...window.invocations].reverse().find(c => c.name === "stick_sync")?.args.items.find(i => i.hwnd === 101)?.x === x, view.client.x - 150);
    sync = await lastSync();
    assert.deepEqual({ x: sync.x, y: sync.y }, { x: view.client.x - 150, y: view.client.y - 60 }, "窗口随滚动反向挪");
    assert.deepEqual(sync.clip, view.client, "视口不变");

    // 窗口露在视口外的部分：画一块实体背景挡住（透明玻璃后面不能透出窗口），视口挖空，跟着窗口走
    const backdrop = await page.evaluate(() => {
      const el = document.querySelector(".window-backdrop");
      const r = el.getBoundingClientRect();
      return { hidden: el.hidden, rect: { x: Math.round(r.left), y: Math.round(r.top), w: Math.round(r.width), h: Math.round(r.height) },
        hole: el.dataset.hole, clip: el.style.clipPath, background: getComputedStyle(el).backgroundColor, z: getComputedStyle(el).zIndex };
    });
    assert.equal(backdrop.hidden, false);
    assert.deepEqual(backdrop.rect, { x: sync.x, y: sync.y, w: 1200, h: 400 }, "实体背景盖住整个窗口的位置");
    assert.equal(backdrop.hole, [view.client.x, view.client.y, view.client.w, view.client.h].join(","), "视口那块挖空");
    assert.match(backdrop.clip, /evenodd/);
    assert.notEqual(backdrop.background, "rgba(0, 0, 0, 0)", "背景是实体的（主题给的外观）");
    assert.equal(backdrop.z, "-1", "排在所有分页下面");

    // 点滚动条是浏览窗口，不把焦点交给窗口；点内容才交
    const engages = () => page.evaluate(() => window.invocations.filter(c => c.name === "stick_engage").length);
    await page.mouse.click(view.client.x + view.client.w + Math.floor(view.barW / 2), view.client.y + 20);
    await page.mouse.click(view.client.x + 20, view.client.y + view.client.h + Math.floor(view.barH / 2));
    assert.equal(await engages(), 0, "点滚动条不交焦点");
    await page.mouse.click(view.client.x + 30, view.client.y + 30);
    await page.waitForFunction(() => window.invocations.some(c => c.name === "stick_engage"));

    // 点进窗口后：视口穿透给窗口，滚动条还接鼠标
    const hits = await page.evaluate((v) => {
      document.querySelector('[data-widget-id="stick:gh"]').classList.add("is-engaged");
      const regions = window.hittest.collect();
      const inside = (x, y) => regions.some(([rx, ry, rw, rh]) => x >= rx && x < rx + rw && y >= ry && y < ry + rh);
      return { viewport: inside(v.client.x + 30, v.client.y + 30), scrollbar: inside(v.client.x + v.client.w + Math.floor(v.barW / 2), v.client.y + 20),
        backdrop: inside(v.client.x + v.client.w + 100, v.client.y + 20) };
    }, view);
    assert.deepEqual(hits, { viewport: false, scrollbar: true, backdrop: true },
      "视口穿透、滚动条接鼠标、分页外面被实体背景盖住的地方也接鼠标（点不到藏在后面的窗口）");

    // 内容区放得下了：恢复原样，不再裁
    await page.evaluate(() => dispatchEvent(new CustomEvent("winauto-stick", { detail: { event: "min-size", hwnd: 101, width: 100, height: 50 } })));
    await page.waitForFunction(() => !document.querySelector('[data-widget-id="stick:gh"] .stick-body').classList.contains("is-scrollable"));
    await page.waitForFunction(() => ![...window.invocations].reverse().find(c => c.name === "stick_sync")?.args.items.find(i => i.hwnd === 101)?.clip);
    assert.equal(await page.locator('[data-widget-id="stick:gh"] .stick-scroll-space').count(), 0);
    await page.waitForFunction(() => document.querySelector(".window-backdrop").hidden, null, { timeout: 3000 });
    assert.deepEqual(errors, []);
    console.log(JSON.stringify({ result: "PASS", checks: ["min-size makes the viewport scrollable both ways", "window follows scroll", "clip is the viewport", "solid backdrop hides the rest of the window",
      "scrollbar clicks do not engage", "engaged viewport passes through, scrollbars stay clickable", "fits again restores"] }));
  } finally {
    await browser.close();
    server.close();
  }
})().catch(error => { console.error(error); process.exit(1); });
