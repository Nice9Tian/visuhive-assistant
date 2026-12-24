// Browser integration test for the shared layout snapshot and viewport navigation API.
const assert = require("node:assert/strict");
const fs = require("node:fs/promises");
const { createServer } = require("node:http");
const path = require("node:path");
const { chromium } = require("./testing_browser.cjs");

const root = path.resolve(__dirname, "..");
let permissionState = { pages: {}, folders: {} };
const server = createServer(async (req, res) => {
  try {
    const url = new URL(req.url, "http://localhost");
    if (url.pathname === "/api/events") {
      res.writeHead(200, { "Content-Type": "text/event-stream" });
      res.end();
      return;
    }
    if (url.pathname === "/api/call") {
      const chunks = [];
      for await (const chunk of req) chunks.push(chunk);
      const request = chunks.length ? JSON.parse(Buffer.concat(chunks).toString("utf8")) : {};
      let result = {};
      if (request.cmd === "window_permissions_get") result = structuredClone(permissionState);
      if (request.cmd === "window_permissions_set") {
        const { page_id: pageId, access } = request.args;
        const oldFolders = permissionState.pages[pageId]?.folders || [];
        const linked = request.args.folders === undefined ? oldFolders : request.args.folders;
        for (const folder of Object.values(permissionState.folders)) {
          folder.pageIds = (folder.pageIds || []).filter((item) => item !== pageId);
        }
        for (const folderPath of linked) {
          const key = folderPath.toLowerCase();
          permissionState.folders[key] ||= { path: folderPath, access: "read", pageIds: [] };
          permissionState.folders[key].access = access === "use" ? "write" : "read";
          permissionState.folders[key].pageIds.push(pageId);
        }
        permissionState.pages[pageId] = { access, folders: linked.map((item) => item.toLowerCase()) };
        result = { pageId, access, folders: permissionState.pages[pageId].folders, state: structuredClone(permissionState) };
      }
      if (request.cmd === "window_permissions_clear") {
        const { page_id: pageId } = request.args;
        delete permissionState.pages[pageId];
        for (const folder of Object.values(permissionState.folders)) {
          folder.pageIds = (folder.pageIds || []).filter((item) => item !== pageId);
        }
        result = { pageId, access: "inherited", folders: [], state: structuredClone(permissionState) };
      }
      if (request.cmd === "folder_permissions_set") {
        const { path: folderPath, access } = request.args;
        const key = folderPath.toLowerCase();
        const folder = permissionState.folders[key] ||= { path: folderPath, access, pageIds: [] };
        folder.access = access;
        for (const pageId of folder.pageIds) permissionState.pages[pageId].access = access === "write" ? "use" : "read";
        result = { path: folderPath, access, pageIds: folder.pageIds, state: structuredClone(permissionState) };
      }
      res.setHeader("Content-Type", "application/json");
      res.end(JSON.stringify({ ok: true, result }));
      return;
    }
    if (url.pathname === "/favicon.ico") {
      res.writeHead(204);
      res.end();
      return;
    }
    if (url.pathname === "/") {
      res.setHeader("Content-Type", "text/html; charset=utf-8");
      res.end(`<!doctype html><meta charset="utf-8"><style>
        html,body{margin:0} main{position:relative;height:1800px}.card{position:absolute;background:#333;color:white}
        .widget-grip{position:absolute;left:12px;right:12px;top:0;height:12px}.widget-resize{position:absolute}
        .widget-resize[data-dir=s]{left:12px;right:12px;bottom:0;height:8px}
        .layout-locked .widget-grip,.layout-locked .widget-resize,.layout-locked .widget-close{display:none!important}
        .context-menu{position:fixed;z-index:120;background:#222}.context-menu[hidden]{display:none}
      </style><header class="topbar"></header><nav id="host-nav" data-host-overlay style="position:fixed;left:0;top:0;width:48px;height:300px"></nav><main><section id="a" class="card"><button data-widget-fold>fold</button></section><section id="b" class="card" data-appearance="bare"></section></main>
      <menu id="widget-permission-menu" class="context-menu" data-host-overlay hidden><li data-menu-title></li><li><button data-action="hub">send</button></li><li><button data-access="inherited">inherit</button></li><li><button data-access="read">read</button></li><li><button data-access="use">use</button></li><li><button data-action="folders">folders</button></li></menu>
      <dialog id="window-permissions-dialog"><h3 id="window-permission-title"></h3><select id="window-permission-access"><option value="inherited">inherit</option><option value="read">read</option><option value="use">use</option></select><div id="window-permission-folders"></div><input id="window-permission-path"><button id="window-permission-add">add</button><button id="window-permission-save">save</button></dialog><div id="settings-permission-folders"></div>
      <script type="module">
        import * as layout from "/layout.js";
        import * as hittest from "/hittest.js";
        import * as windowMatching from "/window_matching.js";
        import * as permissions from "/permissions.js";
        import * as permissionUi from "/window_permissions_ui.js";
        const a=document.querySelector("#a"), b=document.querySelector("#b");
        window.hitRegions=[];
        window.__TAURI__={core:{invoke:(name,args)=>{if(name==="set_hit_regions")window.hitRegions=args.regions;return Promise.resolve();}}};
        layout.setHostInsets("navigation", {left:48});
        layout.setup({items:[{id:"page:a",label:"A",el:a},{id:"page:b",label:"B",el:b}],saved:{layout:{"page:a":{x:20,y:20,w:200,h:120},"page:b":{x:20,y:1100,w:240,h:160}}},geometry:()=>null});
        b.addEventListener("winauto-navigated",e=>window.navigated=e.detail.id);
        window.navigationEvents=[];
        window.addEventListener("winauto-navigation-start",e=>window.navigationEvents.push({type:"start",...e.detail}));
        window.addEventListener("winauto-navigation-end",e=>window.navigationEvents.push({type:"end",...e.detail}));
        window.hostLayout=layout;
        window.windowMatching=windowMatching;
        await permissions.setup();
        window.hostPermissions=permissions;
        permissionUi.setup();
        window.permissionUi=permissionUi;
        hittest.setup();
      </script>`);
      return;
    }
    const file = url.pathname.startsWith("/theme/") ? path.join(__dirname, "..", url.pathname.slice(1)) : path.join(__dirname, url.pathname.slice(1));
    res.setHeader("Content-Type", "text/javascript");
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
    const page = await browser.newPage({ viewport: { width: 800, height: 500 } });
    const errors = [];
    page.on("pageerror", (error) => errors.push(error.message));
    page.on("console", (message) => message.type() === "error" && errors.push(message.text()));
    await page.goto(`http://127.0.0.1:${server.address().port}`);
    await page.waitForTimeout(100);
    assert.deepEqual(errors, []);
    await page.waitForFunction(() => window.hostLayout?.snapshot().length === 2, null, { timeout: 5000 });
    const snapshot = await page.evaluate(() => window.hostLayout.snapshot());
    assert.deepEqual(snapshot.map(({ id, appearance, visible }) => ({ id, appearance, visible })), [
      { id: "page:a", appearance: "glass", visible: true },
      { id: "page:b", appearance: "glass", visible: true },
    ]);
    // 声明 bare 的轻量组件：没钉在桌面时带玻璃框，钉住后才去掉外框
    await page.evaluate(() => window.hostLayout.setLocked(true));
    assert.deepEqual((await page.evaluate(() => window.hostLayout.snapshot())).map(({ id, appearance }) => ({ id, appearance })), [
      { id: "page:a", appearance: "glass" },
      { id: "page:b", appearance: "bare" },
    ]);
    // 玻璃外观由宿主统一给：面板根元素自己没带玻璃类时补 .widget-glass；钉在桌面变 bare 的轻量组件不补
    assert.deepEqual(await page.evaluate(() => ["#a", "#b"].map((s) => document.querySelector(s).classList.contains("widget-glass"))),
      [true, false], "glass panels without their own glass class get the host glass surface");
    await page.evaluate(() => window.hostLayout.setLocked(false));
    assert.deepEqual(await page.evaluate(() => ["#a", "#b"].map((s) => document.querySelector(s).classList.contains("widget-glass"))),
      [true, true], "unpinned lightweight widgets also show the host glass surface");
    assert.equal(snapshot[0].rect.x, 70, "the navigation inset should move managed widgets outside the 48px overlay");
    assert.deepEqual(await page.evaluate(() => window.hostLayout.getHostInsets()), { left: 48, top: 0, right: 0, bottom: 0 });
    assert.equal(await page.evaluate(() => window.hostPermissions.get("page:a")), "inherited");
    await page.evaluate(() => window.hostPermissions.set("page:a", "read"));
    assert.equal(await page.evaluate(() => window.hostPermissions.get("page:a")), "read");
    await page.evaluate(() => window.hostPermissions.toggle("page:a"));
    assert.equal(await page.evaluate(() => window.hostPermissions.get("page:a")), "use");
    await page.locator("#a .widget-options").click();
    assert.equal(await page.locator("#widget-permission-menu").isVisible(), true);
    assert.equal(await page.locator('#widget-permission-menu [data-access="use"]').getAttribute("aria-checked"), "true");
    await page.locator('#widget-permission-menu [data-action="folders"]').click();
    assert.equal(await page.locator("#window-permissions-dialog").isVisible(), true);
    await page.locator("#window-permission-path").fill("C:\\Projects\\demo");
    await page.locator("#window-permission-add").click();
    await page.locator("#window-permission-access").selectOption("read");
    await page.locator("#window-permission-save").click();
    await page.waitForFunction(() => window.hostPermissions.entry("page:a").folders.length === 1);
    assert.deepEqual(await page.evaluate(() => window.hostPermissions.entry("page:a")), {
      pageId: "page:a", access: "read", folders: ["C:\\Projects\\demo"],
    });
    await page.evaluate(() => window.permissionUi.renderFolderTable());
    assert.match(await page.locator("#settings-permission-folders").innerText(), /C:\\Projects\\demo/);
    await page.locator("#settings-permission-folders select").selectOption("write");
    await page.waitForFunction(() => window.hostPermissions.get("page:a") === "use");
    await page.locator("#a .widget-options").click();
    await page.locator('#widget-permission-menu [data-access="inherited"]').click();
    await page.waitForFunction(() => window.hostPermissions.get("page:a") === "inherited");
    assert.equal(await page.evaluate(() => window.hostPermissions.get("page:a")), "inherited");
    assert.deepEqual(await page.evaluate(() => window.hostPermissions.snapshot().folders["c:\\projects\\demo"].pageIds), []);
    await page.waitForFunction(() => window.hitRegions?.some((rect) => rect[0] <= 0 && rect[2] >= 48 && rect[3] >= 300));
    const matching = await page.evaluate(async () => {
      const unregisterWechat = window.windowMatching.registerWindowCandidateValidator("wechat", {
        matches: (candidate) => /wechat\.exe$/i.test(candidate.exe),
        validate: async ({ candidate }) => candidate.title === "login"
          ? { accept: true, accountState: "login", stableIdentity: "alice", reason: "login-page" }
          : { accept: true, accountState: "main", stableIdentity: candidate.title, reason: "main-page" },
      });
      const selected = await window.windowMatching.selectWindowCandidate(
        { stableIdentity: "alice", exe: "C:/WeChat.exe" },
        [
          { hwnd: 1, pid: 10, exe: "C:/WeChat.exe", class: "Qt", title: "login" },
          { hwnd: 2, pid: 11, exe: "C:/WeChat.exe", class: "Qt", title: "alice" },
        ],
        { phase: "test" },
      );
      const mismatch = await window.windowMatching.validateWindowCandidate(
        { hwnd: 3, pid: 12, exe: "C:/WeChat.exe", class: "Qt", title: "other" },
        { stableIdentity: "alice" },
      );
      const missing = await window.windowMatching.validateWindowCandidate(
        { hwnd: 4, pid: 13, exe: "C:/other.exe", class: "Other", title: "Other" },
        { validatorId: "not-installed" },
      );
      const missingIdentity = await window.windowMatching.validateWindowCandidate(
        { hwnd: 7, pid: 16, exe: "C:/WeChat.exe", class: "Qt", title: "alice" },
        { validatorId: "wechat" },
      );
      const generic = await window.windowMatching.validateWindowCandidate(
        { hwnd: 5, pid: 14, exe: "C:/generic.exe", class: "Generic", title: "Generic" },
        {},
      );
      window.windowMatching.registerWindowCandidateValidator("broken", {
        matches: () => { throw new Error("probe failed"); },
        validate: async () => ({ accept: true, accountState: "main", stableIdentity: "unsafe" }),
      });
      const matcherError = await window.windowMatching.validateWindowCandidate(
        { hwnd: 6, pid: 15, exe: "C:/unknown.exe", class: "Unknown", title: "Unknown" },
        {},
      );
      unregisterWechat();
      const wechatUnavailable = await window.windowMatching.validateWindowCandidate(
        { hwnd: 8, pid: 17, exe: "C:/WeChat.exe", class: "Qt", title: "WeChat" },
        {},
      );
      return { selected, mismatch, missing, missingIdentity, generic, matcherError, wechatUnavailable };
    });
    assert.equal(matching.selected.candidate.hwnd, 2, "a login candidate must be rejected even when it exposes the expected nickname");
    assert.equal(matching.selected.validation.validatorId, "wechat");
    assert.equal(matching.mismatch.accept, false);
    assert.equal(matching.mismatch.reason, "stable-identity-mismatch");
    assert.equal(matching.missing.accept, false);
    assert.equal(matching.missing.reason, "validator-unavailable");
    assert.equal(matching.missingIdentity.accept, false);
    assert.equal(matching.missingIdentity.reason, "binding-identity-missing");
    assert.equal(matching.generic.accept, true);
    assert.equal(matching.generic.reason, "generic");
    assert.equal(matching.matcherError.accept, false);
    assert.match(matching.matcherError.reason, /^matcher-error:/);
    assert.equal(matching.wechatUnavailable.accept, false);
    assert.equal(matching.wechatUnavailable.validatorId, "wechat");
    assert.equal(matching.wechatUnavailable.reason, "validator-unavailable", "a failed WeChat UI script must not fall back to generic exe matching");
    await page.evaluate(() => {
      window.hostLayout.setVisible("page:b", false);
      window.hostLayout.setRect("page:b", { x: 70, y: 20, w: 240, h: 160 });
      window.hostLayout.setVisible("page:b", true);
    });
    const reopened = await page.evaluate(() => window.hostLayout.snapshot().find((item) => item.id === "page:b"));
    const pageA = await page.evaluate(() => window.hostLayout.snapshot().find((item) => item.id === "page:a"));
    assert.equal(reopened.visible, true);
    const overlapWidth = Math.min(pageA.rect.x + pageA.rect.w, reopened.rect.x + reopened.rect.w) - Math.max(pageA.rect.x, reopened.rect.x);
    const overlapHeight = Math.min(pageA.rect.y + pageA.rect.h, reopened.rect.y + reopened.rect.h) - Math.max(pageA.rect.y, reopened.rect.y);
    assert.ok(overlapWidth <= 0 || overlapHeight <= 0, "reopening a page whose saved position is occupied should place it in a clickable free spot");
    await page.evaluate(() => {
      window.hostLayout.setLayoutParticipation("page:b", false);
      window.hostLayout.setRect("page:b", { x: 20, y: 20, w: 240, h: 160 });
    });
    assert.equal((await page.evaluate(() => window.hostLayout.snapshot().find((item) => item.id === "page:b"))).managed, false);
    assert.equal(await page.evaluate(() => window.hostLayout.setLayoutParticipation("page:b", true)), true);
    const managedAgain = await page.evaluate(() => window.hostLayout.snapshot().find((item) => item.id === "page:b"));
    assert.equal(managedAgain.managed, true);
    assert.ok(managedAgain.rect.y >= 158, "rejoining an overlapping widget should move it below managed layout");

    const chainStart = await page.evaluate(() => {
      const c = document.createElement("section");
      c.id = "c";
      c.className = "card";
      document.querySelector("main").append(c);
      window.hostLayout.addWidget({ id: "page:c", label: "C", el: c }, { w: 220, h: 140 });
      return window.hostLayout.snapshot().find((item) => item.id === "page:c").rect.y;
    });

    const lockedBefore = await page.evaluate(() => {
      window.hostLayout.setLocked(true);
      const grip = document.querySelector("#a .widget-grip");
      const resize = document.querySelector("#a .widget-resize[data-dir=s]");
      const close = document.querySelector("#a .widget-close");
      const rect = window.hostLayout.snapshot().find((item) => item.id === "page:a").rect;
      grip.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true, button: 0, pointerId: 91, clientX: 100, clientY: 20 }));
      return {
        rect,
        bodyLocked: document.body.classList.contains("layout-locked"),
        gripDisplay: getComputedStyle(grip).display,
        resizeDisplay: getComputedStyle(resize).display,
        closeDisplay: getComputedStyle(close).display,
      };
    });
    await page.mouse.move(100, 90);
    await page.mouse.down();
    await page.mouse.move(100, 190);
    await page.mouse.up();
    const lockedAfter = await page.evaluate(() => {
      const rect = window.hostLayout.snapshot().find((item) => item.id === "page:a").rect;
      window.hostLayout.setLocked(false);
      return rect;
    });
    assert.equal(lockedBefore.bodyLocked, true);
    assert.deepEqual([lockedBefore.gripDisplay, lockedBefore.resizeDisplay, lockedBefore.closeDisplay], ["none", "none", "none"]);
    assert.deepEqual(lockedAfter, lockedBefore.rect, "locked layout must ignore pointer drag and resize attempts");

    const beforeDrag = managedAgain.rect.y;
    const grip = await page.locator("#a .widget-grip").boundingBox();
    await page.mouse.move(grip.x + grip.width / 2, grip.y + grip.height / 2);
    await page.mouse.down();
    await page.mouse.move(grip.x + grip.width / 2, grip.y + grip.height / 2 + 50);
    const duringDrag = await page.evaluate(() => ({
      a: window.hostLayout.snapshot().find((item) => item.id === "page:a").rect,
      b: window.hostLayout.snapshot().find((item) => item.id === "page:b").rect,
      c: window.hostLayout.snapshot().find((item) => item.id === "page:c").rect,
    }));
    assert.ok(duringDrag.a.y > 20, "the pointer should move the active widget");
    assert.ok(duringDrag.b.y > beforeDrag, "dragging into a managed widget should push it out of overlap in real time");
    assert.ok(duringDrag.c.y > chainStart, "collision reflow should continue through every downstream widget");
    await page.mouse.move(grip.x + grip.width / 2, grip.y + grip.height / 2);
    const afterDragReturn = await page.evaluate(() => ({
      a: window.hostLayout.snapshot().find((item) => item.id === "page:a").rect,
      b: window.hostLayout.snapshot().find((item) => item.id === "page:b").rect,
      c: window.hostLayout.snapshot().find((item) => item.id === "page:c").rect,
    }));
    assert.equal(afterDragReturn.a.y, 20, "returning the pointer should restore the active widget position");
    assert.equal(afterDragReturn.b.y, beforeDrag, "returning during the same drag should restore the displaced widget");
    assert.equal(afterDragReturn.c.y, chainStart, "the full displaced chain should restore during the same drag");
    await page.mouse.up();

    const beforeResize = managedAgain.rect.y;
    const south = await page.locator("#a .widget-resize[data-dir=s]").boundingBox();
    await page.mouse.move(south.x + south.width / 2, south.y + south.height / 2);
    await page.mouse.down();
    await page.mouse.move(south.x + south.width / 2, south.y + south.height / 2 + 100);
    const pushed = await page.evaluate(() => ({
      b: window.hostLayout.snapshot().find((item) => item.id === "page:b").rect.y,
      c: window.hostLayout.snapshot().find((item) => item.id === "page:c").rect.y,
    }));
    assert.ok(pushed.b > beforeResize, "growing a managed widget should push the next widget in real time");
    assert.ok(pushed.c > chainStart, "real-time resizing should push a downstream collision chain");
    await page.mouse.move(south.x + south.width / 2, south.y + south.height / 2);
    const restored = await page.evaluate(() => window.hostLayout.snapshot().find((item) => item.id === "page:b").rect.y);
    assert.equal(restored, beforeResize, "shrinking during the same interaction should restore the prior position");
    await page.mouse.up();

    const shrinkHandle = await page.locator("#a .widget-resize[data-dir=s]").boundingBox();
    await page.mouse.move(shrinkHandle.x + shrinkHandle.width / 2, shrinkHandle.y + shrinkHandle.height / 2);
    await page.mouse.down();
    await page.mouse.move(shrinkHandle.x + shrinkHandle.width / 2, shrinkHandle.y + shrinkHandle.height / 2 - 20);
    const pulled = await page.evaluate(() => ({
      a: window.hostLayout.snapshot().find((item) => item.id === "page:a").rect,
      b: window.hostLayout.snapshot().find((item) => item.id === "page:b").rect,
      c: window.hostLayout.snapshot().find((item) => item.id === "page:c").rect,
    }));
    assert.equal(pulled.b.y, beforeResize - 20, "shrinking a managed widget should pull its attached follower upward without a gap");
    assert.equal(pulled.c.y, chainStart - 20, "gap closing should propagate through the full attached chain");
    assert.equal(pulled.b.y, pulled.a.y + pulled.a.h + 18, "the standard managed spacing must remain exact while shrinking");
    await page.mouse.move(shrinkHandle.x + shrinkHandle.width / 2, shrinkHandle.y + shrinkHandle.height / 2);
    await page.mouse.up();
    const shrinkRestored = await page.evaluate(() => ({
      b: window.hostLayout.snapshot().find((item) => item.id === "page:b").rect.y,
      c: window.hostLayout.snapshot().find((item) => item.id === "page:c").rect.y,
    }));
    assert.deepEqual(shrinkRestored, { b: beforeResize, c: chainStart }, "returning the resize handle must restore the entire chain exactly");

    await page.evaluate(() => window.hostLayout.setFolded("page:a", true));
    const folded = await page.evaluate(() => window.hostLayout.snapshot());
    assert.ok(folded.find((item) => item.id === "page:b").rect.y < beforeResize, "collapsing should pull the attached chain upward");
    await page.evaluate(() => window.hostLayout.setFolded("page:a", false));
    const unfolded = await page.evaluate(() => window.hostLayout.snapshot());
    assert.equal(unfolded.find((item) => item.id === "page:b").rect.y, beforeResize, "expanding should restore the first follower exactly");
    assert.equal(unfolded.find((item) => item.id === "page:c").rect.y, chainStart, "expanding should restore the complete follower chain exactly");

    const releaseGrip = await page.locator("#a .widget-grip").boundingBox();
    await page.mouse.move(releaseGrip.x + releaseGrip.width / 2, releaseGrip.y + releaseGrip.height / 2);
    await page.mouse.down();
    await page.mouse.move(releaseGrip.x + releaseGrip.width / 2, releaseGrip.y + releaseGrip.height / 2 + 50);
    await page.mouse.up();
    const released = await page.evaluate(() => ({
      a: window.hostLayout.snapshot().find((item) => item.id === "page:a").rect,
      b: window.hostLayout.snapshot().find((item) => item.id === "page:b").rect,
    }));
    assert.ok(released.b.y >= released.a.y + released.a.h + 18, "managed widgets must remain separated after a drag is released");

    await page.evaluate(() => window.hostLayout.setRect("page:b", { x: 20, y: 1100, w: 240, h: 160 }));
    assert.equal(await page.evaluate(() => window.hostLayout.navigateTo("page:b", "auto")), true);
    await page.waitForFunction(() => window.scrollY > 700 && window.navigated === "page:b");
    await page.waitForFunction(() => window.navigationEvents.some((event) => event.type === "end" && event.status === "completed"));

    await page.evaluate(() => { window.scrollTo(0, 0); window.navigated = null; window.navigationEvents = []; });
    await page.emulateMedia({ reducedMotion: "reduce" });
    assert.equal(await page.evaluate(() => window.hostLayout.navigateTo("page:b", "smooth")), true);
    await page.waitForFunction(() => window.navigationEvents.some((event) => event.type === "end"));
    const reducedEvents = await page.evaluate(() => window.navigationEvents);
    assert.equal(reducedEvents.find((event) => event.type === "start").behavior, "auto", "reduced motion should disable smooth scrolling");
    assert.equal(reducedEvents.find((event) => event.type === "end").status, "completed");

    await page.emulateMedia({ reducedMotion: "no-preference" });
    await page.evaluate(() => { window.scrollTo(0, 0); window.navigated = null; window.navigationEvents = []; });
    assert.equal(await page.evaluate(() => window.hostLayout.navigateTo("page:b", "smooth")), true);
    await page.waitForFunction(() => window.navigationEvents.some((event) => event.type === "start"));
    await page.mouse.move(400, 250);
    await page.mouse.wheel(0, 120);
    await page.waitForFunction(() => window.navigationEvents.some((event) => event.type === "end"));
    const canceled = await page.evaluate(() => window.navigationEvents.find((event) => event.type === "end"));
    assert.equal(canceled.status, "canceled");
    assert.equal(canceled.reason, "user-input");
    assert.equal(await page.evaluate(() => window.hostLayout.navigateTo("missing", "auto")), false);

    // Send to Hub is a temporary portal: the entity moves, an exact-size Ghost keeps
    // the original slot, persistence continues to use the origin, and return is exact.
    await page.evaluate(() => window.hostLayout.setRect("page:b", { x: 70, y: 1100, w: 240, h: 160 }));
    // 充当 Hub 的分页需要一块内容区（真实环境是 AI 记事本右侧放表格 / MD 的位置）
    await page.evaluate(() => {
      const area = Object.assign(document.createElement("div"), { className: "notebook-main" });
      area.dataset.hubArea = "";
      Object.assign(area.style, { position: "absolute", left: "10px", top: "30px", right: "10px", bottom: "10px" });
      document.querySelector("#a").append(area);
    });
    const hubPortal = await page.evaluate(() => {
      const before = window.hostLayout.snapshot().find((item) => item.id === "page:b");
      const moved = window.hostLayout.sendToHub("page:b", "page:a");
      const after = window.hostLayout.snapshot().find((item) => item.id === "page:b");
      const ghost = document.querySelector('[data-hub-ghost-for="page:b"]');
      return {
        before, moved, after,
        ghost: ghost && { left: ghost.style.left, top: ghost.style.top, width: ghost.style.width, height: ghost.style.height },
        actions: ghost && [...ghost.querySelectorAll("button")].map((button) => button.textContent),
      };
    });
    assert.equal(hubPortal.after.hub.active, true);
    assert.deepEqual(hubPortal.after.hub.origin, hubPortal.before.rect);
    assert.notDeepEqual(hubPortal.after.rect, hubPortal.before.rect);
    assert.equal(hubPortal.after.hub.shown, true);
    assert.deepEqual(hubPortal.ghost, { left: "70px", top: "1100px", width: "240px", height: "160px" });
    assert.deepEqual(hubPortal.actions, ["跳转到 Hub", "拉回原位"]);
    await page.getByRole("button", { name: "拉回原位", exact: true }).click();
    const hubReturned = await page.evaluate(() => window.hostLayout.snapshot().find((item) => item.id === "page:b"));
    assert.equal(hubReturned.hub, null);
    assert.deepEqual(hubReturned.rect, hubPortal.before.rect);
    assert.equal(await page.locator('[data-hub-ghost-for="page:b"]').count(), 0);
    // The body-level menu must remain usable when a page is folded and the viewport is narrow.
    await page.setViewportSize({ width: 375, height: 400 });
    // CDP acknowledges the viewport command before Chromium has necessarily
    // delivered its resize/scroll events.  Let those settle before opening a
    // menu whose production behavior intentionally closes on either event.
    await page.evaluate(() => window.scrollTo({ top: 0, behavior: "auto" }));
    await page.waitForTimeout(120);
    await page.evaluate(() => window.hostLayout.setFolded("page:a", true));
    await page.locator("#a .widget-options").click();
    const narrowMenuLocator = page.locator("#widget-permission-menu");
    await narrowMenuLocator.waitFor({ state: "visible" });
    const narrowMenu = await narrowMenuLocator.boundingBox();
    assert.ok(narrowMenu, "the page menu must have a visible layout box");
    assert.ok(narrowMenu.x >= 8 && narrowMenu.y >= 8);
    assert.ok(narrowMenu.x + narrowMenu.width <= 367 && narrowMenu.y + narrowMenu.height <= 392,
      "the page menu must stay inside a narrow viewport");
    assert.equal(await page.locator('#widget-permission-menu [data-action="folders"]').isEnabled(), true);
    await page.keyboard.press("Escape");
    assert.equal(await page.locator("#widget-permission-menu").isVisible(), false);
    assert.deepEqual(errors, []);
    console.log(JSON.stringify({ result: "PASS", pages: snapshot.length, scrollY: await page.evaluate(() => window.scrollY) }));
  } finally {
    await browser.close();
    server.close();
  }
})().catch((error) => {
  console.error(error);
  server.close();
  process.exitCode = 1;
});
