// Browser test for 运行中更新 (update while running):
//   1. code_update.js pure logic: classifyFiles / describePlan
//   2. extension_host.js remount(): swaps one extension in place with the real layout.js + pages.js
//      new init() sees a clean, already placed root (host chrome after init), new stylesheet loaded first,
//      Hub portals returned when the Hub host itself is swapped
//   3. remount() refuses structural changes, and modules without dispose(), without touching the page
//   4. layout.onApply / onClose / onPresetChange unsubscribe
//   5. code_update.js setup(): button visibility and the apply flow with mocked invoke / call / host / reloadPage
//      (live-wallpaper restart, failed remote check, docs-only commit toast)
//   6. main.js calls code_page_loaded before codeUpdate.setup
const assert = require("node:assert/strict");
const fs = require("node:fs/promises");
const { createServer } = require("node:http");
const path = require("node:path");
const { chromium } = require("./testing_browser.cjs");

const root = path.resolve(__dirname, "..");
const checks = [];
const check = (name) => checks.push(name);

// ---------------------------------------------------------------- fake extension "demo"

// The demo panel is also the Hub host ([data-hub-host] + [data-hub-area]) so remounting it exercises the Hub portals (C7).
const hubPanel = (text) => `<section class="demo-panel" data-hub-host><h2>Demo</h2><p class="txt">${text}</p><div class="demo-area" data-hub-area style="height:90px"></div></section>`;
// init() of v2/v4/v5 records what it sees: host chrome on the panel root (C6), the root's inline rect, and the computed color (C8)
const initProbe = (tag) => `
    const root = document.querySelector('[data-widget-id="panel:demo"]');
    (window.initSaw ||= {})[${JSON.stringify(tag)}] = {
      chrome: !!root.querySelector(":scope > .widget-grip, :scope > .widget-resize, .widget-options, .widget-hub, :scope > .widget-close"),
      left: root.style.left, width: root.style.width, connected: root.isConnected,
      color: getComputedStyle(root).color,
    };`;

const EXT_FILES = {
  // v1: mounted at start
  "/ext/demo/style.css": ".demo-panel { color: rgb(1, 2, 3); }",
  "/ext/demo/dialog.html": '<dialog id="demo-dialog" class="demo-dialog">dialog v1</dialog>',
  "/ext/demo/panel.html": hubPanel("panel v1"),
  "/ext/demo/ui.js": `
    export function init() { (window.log ||= []).push("init v1"); }
    export function dispose(reason) { (window.log ||= []).push("dispose v1 " + reason); }
  `,
  // v2: after a reload (generation 1)
  "/ext/demo/~1/style.css": ".demo-panel { color: rgb(4, 5, 6); }",
  "/ext/demo/~1/dialog.html": '<dialog id="demo-dialog" class="demo-dialog">dialog v2</dialog>',
  "/ext/demo/~1/panel.html": hubPanel("panel v2"),
  "/ext/demo/~1/ui.js": `
    export function init() { (window.log ||= []).push("init v2"); ${initProbe("v2")} }
    export function dispose(reason) {
      (window.log ||= []).push("dispose v2 " + reason);
      // C8: which stylesheets are in the page (and loaded) while the old version is being disposed
      window.linksAtDispose = [...document.querySelectorAll('link[data-ext="demo"]')].map((l) => [l.getAttribute("href"), !!l.sheet]);
    }
  `,
  // v3 (generation 2): the panel now has two widget roots -> structural change
  "/ext/demo/~2/style.css": ".demo-panel { color: rgb(7, 8, 9); }",
  "/ext/demo/~2/dialog.html": '<dialog id="demo-dialog" class="demo-dialog">dialog v3</dialog>',
  "/ext/demo/~2/panel.html": '<section class="demo-panel"><p class="txt">panel v3 a</p></section><section class="demo-panel"><p class="txt">panel v3 b</p></section>',
  "/ext/demo/~2/ui.js": `
    export function init() { (window.log ||= []).push("init v3"); }
    export function dispose(reason) { (window.log ||= []).push("dispose v3 " + reason); }
  `,
  // v4 (generation 3): exports no dispose(); its stylesheet is served slowly (C8)
  "/ext/demo/~3/style.css": ".demo-panel { color: rgb(10, 11, 12); }",
  "/ext/demo/~3/dialog.html": '<dialog id="demo-dialog" class="demo-dialog">dialog v4</dialog>',
  "/ext/demo/~3/panel.html": hubPanel("panel v4"),
  "/ext/demo/~3/ui.js": `
    export function init() { (window.log ||= []).push("init v4"); ${initProbe("v4")} }
  `,
  // v5 (generation 4): would be fine structurally, but v4 (running) has no dispose -> page reload instead (C5)
  "/ext/demo/~4/style.css": ".demo-panel { color: rgb(13, 14, 15); }",
  "/ext/demo/~4/dialog.html": '<dialog id="demo-dialog" class="demo-dialog">dialog v5</dialog>',
  "/ext/demo/~4/panel.html": hubPanel("panel v5"),
  "/ext/demo/~4/ui.js": `
    export function init() { (window.log ||= []).push("init v5"); }
    export function dispose(reason) { (window.log ||= []).push("dispose v5 " + reason); }
  `,
};
const SLOW = { "/ext/demo/~3/style.css": 600 };   // ms

function demoExt(generation) {
  const base = generation ? `/ext/demo/~${generation}/` : "/ext/demo/";
  return {
    id: "demo", name: "演示", category: "工具", status: "mounted", generation,
    web: {
      script: `${base}ui.js`, style: `${base}style.css`, html: `${base}dialog.html`, panel: `${base}panel.html`,
      appearance: "glass", layout: "managed",
    },
  };
}

const BUTTONS = {
  0: [{ ext: "demo", key: "a", label: "A v1", call: "demo_a" }, { ext: "demo", key: "b", label: "B v1", call: "demo_b" }],
  1: [{ ext: "demo", key: "a", label: "A v2", call: "demo_a" }, { ext: "demo", key: "c", label: "C v2", call: "demo_c" }],
  2: [{ ext: "demo", key: "a", label: "A v3", call: "demo_a" }, { ext: "demo", key: "c", label: "C v3", call: "demo_c" }],
  3: [{ ext: "demo", key: "a", label: "A v4", call: "demo_a" }, { ext: "demo", key: "c", label: "C v4", call: "demo_c" }],
  4: [{ ext: "demo", key: "a", label: "A v5", call: "demo_a" }, { ext: "demo", key: "c", label: "C v5", call: "demo_c" }],
};

let generation = 0;
const extensionsList = () => ({
  categories: [{ name: "工具", buttons: BUTTONS[generation] }],
  extensions: [demoExt(generation)],
});

// ---------------------------------------------------------------- pages

const STUBS = `<div id="toasts"></div>
<dialog id="message-dialog"><h3 id="message-title"></h3><p id="message-text"></p><details id="message-details"><pre></pre></details></dialog>`;

const HOST_PAGE = `<!doctype html><meta charset="utf-8"><title>host</title>
<style>html,body{margin:0} main{position:relative;min-height:1200px} .group,.demo-panel{background:#333;color:#eee}
  .free-layout .widget{position:absolute;margin:0;overflow:hidden;box-sizing:border-box}</style>
<header class="topbar"></header>
<main><section id="groups" class="groups"></section><div id="panels"></div></main>
<div id="extension-dialogs"></div>
${STUBS}
<script type="module">
  import * as host from "/extension_host.js";
  import * as layout from "/layout.js";
  import * as pages from "/pages.js";
  import { call } from "/api.js";
  pages.configure({ uiSettings: { pages: [], shortcuts: [], buttons: {}, titles: {} }, isLocked: () => false });
  await host.mountAll();
  pages.applyTitles();
  layout.setup({
    items: [...document.querySelectorAll("[data-widget-id]")].map((el) => ({ id: el.dataset.widgetId, label: el.dataset.widgetLabel, el })),
    saved: {},
    geometry: () => null,
  });
  window.host = host;
  window.hostLayout = layout;
  window.apiCall = call;
  window.ready = true;
</script>`;

async function updatePage() {
  const index = await fs.readFile(path.join(__dirname, "index.html"), "utf8");
  const button = index.match(/<button id="code-update"[^\n]*<\/button>/);
  const dialog = index.match(/<dialog id="code-update-dialog"[\s\S]*?<\/dialog>/);
  assert.ok(button && dialog, "index.html must contain the #code-update button and #code-update-dialog markup");
  return `<!doctype html><meta charset="utf-8"><title>update</title>
${button[0]}
${dialog[0]}
${STUBS}
<script type="module">
  import * as codeUpdate from "/code_update.js";
  const params = new URLSearchParams(location.search);
  const scenario = params.get("s") || "pure";
  const live = params.get("live") || "on";   // wallpaper scenario: on | off | missing (old shell)
  let remoteChecks = 0;
  const empty = () => ({ extensions: { changed: [], added: [], removed: [] }, web: [], backend: [], deps: [], shell: null, restart: false, pending: false });
  const changedDemo = () => ({ ...empty(), extensions: { changed: [{ id: "demo", name: "演示", files: ["extension/demo/ui.js"], deps: [] }], added: [], removed: [] }, pending: true });
  const events = window.events = [];
  let applied = false;
  const localFor = () => {
    if (scenario === "remote") return applied ? changedDemo() : empty();
    if (scenario === "restart") return { ...empty(), backend: ["backend/server.py"], restart: true, pending: true };
    if (scenario === "web") return { ...changedDemo(), web: ["web/main.js"] };
    if (scenario === "fallback") return changedDemo();
    if (scenario === "wallpaper") return { ...empty(), web: ["web/wallpaper/renderer.js"], pending: true };
    return empty();
  };
  const call = async (cmd, args) => {
    events.push(["call", cmd, args ?? null]);
    if (cmd === "extensions_list") return { categories: [], extensions: [{ id: "demo", name: "演示", status: "mounted", web: {} }] };
    if (cmd === "code_changes") return localFor();
    if (cmd === "code_reload") return { reloaded: args.ids.filter((id) => id === "demo"), added: [], removed: [], failed: [] };
    throw new Error("unexpected call " + cmd);
  };
  const invoke = async (cmd, args) => {
    events.push(["invoke", cmd, args ?? null]);
    if (cmd === "code_update_check") {
      remoteChecks++;
      if (scenario === "remotefail" && remoteChecks > 1) throw new Error("fetch failed");
      if (scenario === "docs") return { mode: "git", branch: "main", current: "a".repeat(40), latest: "b".repeat(40), files: ["docs/a.md", "theme/theme_exception.md"] };
      return scenario === "remote" || scenario === "remotefail"
        ? { mode: "git", branch: "main", current: "a".repeat(40), latest: "b".repeat(40), files: ["extension/demo/ui.js", "extension/demo/test_ui.py"] }
        : { mode: "git", branch: "main", current: "a".repeat(40), latest: "a".repeat(40), files: [] };
    }
    if (cmd === "live_wallpaper_enabled") {
      if (live === "missing") throw new Error("unknown command live_wallpaper_enabled");
      return live === "on";
    }
    if (cmd === "set_live_wallpaper") return null;
    if (cmd === "code_update_apply") { applied = true; return null; }
    if (cmd === "restart_app") return null;
    throw new Error("unexpected invoke " + cmd);
  };
  const host = {
    remount: async (ext, list) => {
      events.push(["remount", ext?.id, !!list]);
      return scenario === "fallback" ? { ok: false, reason: "分页数量变了" } : { ok: true };
    },
  };
  const reloadPage = async (message, reason) => { events.push(["reloadPage", reason, message?.title ?? null]); };
  window.codeUpdate = codeUpdate;
  if (scenario !== "pure") window.api = codeUpdate.setup({ invoke, call, host, reloadPage });
  window.ready = true;
</script>`;
}

// ---------------------------------------------------------------- server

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
      if (request.cmd === "extensions_list") result = extensionsList();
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
      res.end(HOST_PAGE);
      return;
    }
    if (url.pathname === "/update.html") {
      res.setHeader("Content-Type", "text/html; charset=utf-8");
      res.end(await updatePage());
      return;
    }
    if (EXT_FILES[url.pathname] !== undefined) {
      if (SLOW[url.pathname]) await new Promise((r) => setTimeout(r, SLOW[url.pathname]));
      const ext = path.extname(url.pathname);
      res.setHeader("Content-Type", ext === ".css" ? "text/css" : ext === ".html" ? "text/html; charset=utf-8" : "text/javascript");
      res.end(EXT_FILES[url.pathname]);
      return;
    }
    const rel = decodeURIComponent(url.pathname.slice(1));
    const file = rel.startsWith("theme/") ? path.join(root, rel) : path.join(__dirname, rel);
    const ext = path.extname(file);
    res.setHeader("Content-Type", ext === ".css" ? "text/css" : ext === ".html" ? "text/html; charset=utf-8" : "text/javascript");
    res.end(await fs.readFile(file));
  } catch (error) {
    res.writeHead(404);
    res.end(String(error));
  }
});

// ---------------------------------------------------------------- tests

async function testPure(page, base) {
  await page.goto(`${base}/update.html?s=pure`);
  await page.waitForFunction(() => window.ready);
  const r = await page.evaluate(() => {
    const { classifyFiles, describePlan } = window.codeUpdate;
    const local = (patch = {}) => ({ extensions: { changed: [], added: [], removed: [] }, web: [], backend: [], deps: [], shell: null, restart: false, pending: false, ...patch });
    const remote = (files) => ({ mode: "git", branch: "main", latest: "0123456789abcdef", files });
    return {
      mixed: classifyFiles([
        "extension/demo/ui.js", "extension/demo/main.py", "extension/demo/requirements.txt",
        "extension/other/test_thing.py", "extension/other/README.md", "web/main.js", "theme/a.css",
      ]),
      backend: classifyFiles(["backend/server.py"]),
      rootPy: classifyFiles(["paths.py"]),
      rootReq: classifyFiles(["requirements.txt"]),
      backendTxt: classifyFiles(["backend/notes.txt"]),
      shell: classifyFiles(["shell/src-tauri/src/main.rs"]),
      docs: classifyFiles(["docs/developer_guide.md", "README.md"]),
      testOnly: classifyFiles(["backend/test_code_update.py", "web/test_code_update.cjs"]),
      pycache: classifyFiles(["extension/demo/__pycache__/x.py"]),
      webDocs: classifyFiles(["theme/theme_exception.md", "web/README.md", "web/data.json", "web/.cache/x.js", "web/node_modules/p/index.js", "extension/demo/.vscode/x.js"]),
      webCode: classifyFiles(["theme/dark.css", "web/wallpaper/renderer.js", "web/icons/a.svg"]),
      winPrefixed: classifyFiles([
        "windows/extension/demo/ui.js", "windows/web/main.js", "windows/backend/server.py",
        "windows/requirements.txt", "windows/shell/src-tauri/src/main.rs",
      ]),
      nonDesktop: classifyFiles([
        "mcp/notebook-tools.mjs", "assistant/src/index.ts",
        "web/app/src/App.tsx", "web/server/index.mjs",
      ]),
      planWebDocs: describePlan(remote(["theme/theme_exception.md", "web/test_hub.cjs"]), null),
      planNone: describePlan(null, local()),
      planExt: describePlan(remote(["extension/demo/ui.js"]), null, new Map([["demo", "演示"]])),
      planLocalExt: describePlan(null, local({ extensions: { changed: [{ id: "demo", name: "演示" }], added: [], removed: [] } })),
      planNoDispose: describePlan(null, local({ extensions: { changed: [{ id: "demo", name: "演示" }, { id: "plain", name: "普通" }], added: [], removed: [] } }),
        new Map([["demo", "演示"], ["plain", "普通"]]), (id) => id !== "plain"),
      planWeb: describePlan(remote(["extension/demo/ui.js", "web/main.js"]), null),
      planLocalWeb: describePlan(null, local({ web: ["web/main.js"] })),
      planAdded: describePlan(null, local({ extensions: { changed: [], added: ["extension/new/x.ini"], removed: [] } })),
      planBackend: describePlan(remote(["extension/demo/ui.js", "backend/server.py"]), null),
      planDeps: describePlan(remote(["extension/demo/requirements.txt"]), null),
      planLocalDeps: describePlan(null, local({ deps: ["demo"] })),
      planShellLocal: describePlan(null, local({ shell: { running: "1.0.0", available: "1.1.0" } })),
      planDocs: describePlan(remote(["docs/a.md"]), null),
    };
  });
  assert.deepEqual(r.mixed, { extensions: ["demo"], deps: ["demo"], web: true, backend: false, shell: false, other: true });
  check("classifyFiles: extension code, requirements.txt -> deps, test_ skipped, README -> other, web/theme -> web");
  assert.equal(r.backend.backend, true);
  assert.equal(r.rootPy.backend, true);
  assert.equal(r.rootReq.backend, true);
  assert.equal(r.backendTxt.backend, false);
  assert.equal(r.backendTxt.other, true);
  check("classifyFiles: backend/*.py, root *.py and root requirements.txt -> backend; backend/*.txt -> other");
  assert.deepEqual(r.shell, { extensions: [], deps: [], web: false, backend: false, shell: true, other: false });
  assert.deepEqual(r.docs, { extensions: [], deps: [], web: false, backend: false, shell: false, other: true });
  assert.deepEqual(r.testOnly, { extensions: [], deps: [], web: false, backend: false, shell: false, other: false });
  assert.deepEqual(r.pycache.extensions, []);
  check("classifyFiles: shell, docs, test_ files and __pycache__");
  assert.deepEqual(r.webDocs, { extensions: [], deps: [], web: false, backend: false, shell: false, other: true });
  assert.deepEqual(r.webCode, { extensions: [], deps: [], web: true, backend: false, shell: false, other: false });
  assert.deepEqual(r.winPrefixed, { extensions: ["demo"], deps: [], web: true, backend: true, shell: true, other: false });
  assert.deepEqual(r.nonDesktop, { extensions: [], deps: [], web: false, backend: false, shell: false, other: true });
  assert.equal(r.planWebDocs.level, "none");
  assert.ok(!r.planWebDocs.items.some((i) => i.level === "page"));
  check("C11 classifyFiles: web/ and theme/ use the backend fingerprint rules (code suffix, test_, dot/__pycache__/node_modules dirs)");

  assert.deepEqual(r.planNone, { items: [], level: "none", actionable: false });
  assert.equal(r.planExt.level, "extension");
  assert.equal(r.planExt.actionable, true);
  assert.ok(r.planExt.items.some((i) => i.what.includes("演示") && i.level === "extension"));
  assert.ok(r.planExt.items.some((i) => i.what.includes("0123456")), "remote item shows the short sha");
  // 界面脚本没有 dispose 的扩展预告整页重新加载，不说「别的分页不动」
  assert.equal(r.planNoDispose.level, "page");
  assert.ok(r.planNoDispose.items.some((i) => i.what.includes("演示") && !i.what.includes("普通") && i.level === "extension"));
  assert.ok(r.planNoDispose.items.some((i) => i.what.includes("普通") && i.level === "page" && i.how.includes("页面重新加载")));
  check("describePlan: extension without dispose -> page reload preview");
  assert.equal(r.planLocalExt.level, "extension");
  check("describePlan: extension-only -> extension (remote and local)");
  assert.equal(r.planWeb.level, "page");
  assert.equal(r.planLocalWeb.level, "page");
  assert.equal(r.planAdded.level, "page");
  check("describePlan: web change or added extension -> page");
  assert.equal(r.planBackend.level, "restart");
  assert.equal(r.planDeps.level, "restart");
  assert.equal(r.planLocalDeps.level, "restart");
  check("describePlan: backend or deps -> restart");
  assert.ok(r.planShellLocal.items.length > 0);
  assert.equal(r.planShellLocal.actionable, false);
  assert.equal(r.planShellLocal.level, "none");
  check("describePlan: shell-only (local) -> items shown but not actionable");
  assert.equal(r.planDocs.level, "none");
  assert.ok(r.planDocs.items.length > 0);
  check("describePlan: remote docs-only -> level none (still actionable to pull the commit)");
}

async function testRemount(page, base) {
  generation = 0;
  await page.goto(`${base}/`);
  await page.waitForFunction(() => window.ready, null, { timeout: 10000 });

  const before = await page.evaluate(() => {
    window.__marker = "still-here";
    window.hostLayout.setRect("panel:demo", { x: 400, y: 260, w: 320, h: 210 });
    const panel = document.querySelector('[data-widget-id="panel:demo"]');
    window.oldPanel = panel;
    window.keptButton = document.querySelector('[data-button-key="ext:demo:a"]');
    return {
      log: [...window.log],
      rect: window.hostLayout.snapshot().find((w) => w.id === "panel:demo").rect,
      style: { left: panel.style.left, top: panel.style.top, width: panel.style.width, height: panel.style.height },
      text: panel.querySelector(".txt").textContent,
      links: [...document.querySelectorAll('link[data-ext="demo"]')].map((l) => l.getAttribute("href")),
      buttons: [...document.querySelectorAll('[data-widget-id="group:工具"] .btns button')].map((b) => b.textContent),
      dialog: document.querySelector("#extension-dialogs #demo-dialog")?.textContent,
      color: getComputedStyle(panel).color,
    };
  });
  assert.deepEqual(before.log, ["init v1"]);
  assert.deepEqual(before.rect, { x: 400, y: 260, w: 320, h: 210 });
  assert.equal(before.text, "panel v1");
  assert.deepEqual(before.links, ["/ext/demo/style.css"]);
  assert.deepEqual(before.buttons, ["A v1", "B v1"]);
  assert.equal(before.dialog, "dialog v1");
  assert.equal(before.color, "rgb(1, 2, 3)");
  check("mountAll + layout.setup: demo v1 mounted with panel, style, dialog, buttons; panel moved/resized");

  generation = 1;
  const after = await page.evaluate(async () => {
    const list = await window.apiCall("extensions_list");
    const result = await window.host.remount(list.extensions[0], list);
    const panels = document.querySelectorAll('[data-widget-id="panel:demo"]');
    const panel = panels[0];
    await new Promise((r) => setTimeout(r, 200)); // let the new stylesheet load
    return {
      result,
      log: [...window.log],
      marker: window.__marker,
      panelCount: panels.length,
      newElement: panel !== window.oldPanel,
      oldConnected: window.oldPanel.isConnected,
      text: panel.querySelector(".txt").textContent,
      rect: window.hostLayout.snapshot().find((w) => w.id === "panel:demo").rect,
      widgetCount: window.hostLayout.snapshot().filter((w) => w.id === "panel:demo").length,
      style: { left: panel.style.left, top: panel.style.top, width: panel.style.width, height: panel.style.height },
      hasGrip: !!panel.querySelector(":scope > .widget-grip"),
      links: [...document.querySelectorAll('link[data-ext="demo"]')].map((l) => l.getAttribute("href")),
      buttons: [...document.querySelectorAll('[data-widget-id="group:工具"] .btns button')].map((b) => ({ key: b.dataset.key, text: b.textContent })),
      keptSame: document.querySelector('[data-button-key="ext:demo:a"]') === window.keptButton,
      removedGone: !document.querySelector('[data-button-key="ext:demo:b"]'),
      dialogs: [...document.querySelectorAll("#extension-dialogs #demo-dialog")].map((d) => d.textContent),
      color: getComputedStyle(panel).color,
    };
  });
  assert.deepEqual(after.result, { ok: true });
  check("remount v1 -> v2 returns {ok:true}");
  assert.deepEqual(after.log, ["init v1", "dispose v1 extension-update", "init v2"]);
  check("old dispose('extension-update') runs before new init");
  assert.equal(after.panelCount, 1);
  assert.equal(after.widgetCount, 1);
  assert.equal(after.newElement, true);
  assert.equal(after.oldConnected, false);
  assert.equal(after.text, "panel v2");
  assert.equal(after.hasGrip, true);
  check("panel root replaced by a new element with v2 content; exactly one panel widget");
  assert.deepEqual(after.rect, before.rect);
  assert.deepEqual(after.style, before.style);
  check("panel keeps its rect (layout + inline style) after replaceWidget");
  assert.deepEqual(after.links, ["/ext/demo/~1/style.css"]);
  assert.equal(after.color, "rgb(4, 5, 6)");
  check("old <link data-ext> removed, new one points at the ~1 URL and applies");
  assert.deepEqual(after.dialogs, ["dialog v2"]);
  check("dialog html swapped (one v2 dialog)");
  assert.equal(after.keptSame, true);
  assert.deepEqual(after.buttons, [{ key: "a", text: "A v2" }, { key: "c", text: "C v2" }]);
  assert.equal(after.removedGone, true);
  check("kept button is the same element with new label; removed button gone; added button in 工具 card");
  assert.equal(after.marker, "still-here");
  check("no page reload (window marker survives)");
  const sawV2 = await page.evaluate(() => window.initSaw.v2);
  assert.equal(sawV2.connected, true);
  assert.equal(sawV2.chrome, false, "init() must see the new panel root without grip / resize / … / ↗ / ×");
  assert.equal(sawV2.left, before.style.left);
  assert.equal(sawV2.width, before.style.width);
  check("C6: new init() sees a clean root already placed at the old rect; host chrome is added after init");
  assert.equal(sawV2.color, "rgb(4, 5, 6)");
  check("C8: new stylesheet is loaded before the new init() runs");

  // the swapped button now uses the new spec
  const clickedCall = await page.evaluate(async () => {
    const calls = [];
    const orig = window.fetch;
    window.fetch = (url, init) => { if (url === "/api/call") calls.push(JSON.parse(init.body).cmd); return orig(url, init); };
    document.querySelector('[data-button-key="ext:demo:c"]').click();
    await new Promise((r) => setTimeout(r, 100));
    window.fetch = orig;
    return calls;
  });
  assert.deepEqual(clickedCall.filter((cmd) => cmd.startsWith("demo_")), ["demo_c"]);
  check("added button is wired to its call");

  generation = 2;
  const refused = await page.evaluate(async () => {
    const panelBefore = document.querySelector('[data-widget-id="panel:demo"]');
    const list = await window.apiCall("extensions_list");
    const result = await window.host.remount(list.extensions[0], list);
    const panels = document.querySelectorAll('[data-widget-id="panel:demo"]');
    return {
      result,
      log: [...window.log],
      samePanel: panels.length === 1 && panels[0] === panelBefore,
      text: panels[0].querySelector(".txt").textContent,
      links: [...document.querySelectorAll('link[data-ext="demo"]')].map((l) => l.getAttribute("href")),
      buttons: [...document.querySelectorAll('[data-widget-id="group:工具"] .btns button')].map((b) => b.textContent),
      dialogs: [...document.querySelectorAll("#extension-dialogs #demo-dialog")].map((d) => d.textContent),
      marker: window.__marker,
    };
  });
  assert.equal(refused.result.ok, false);
  assert.ok(refused.result.reason, "a reason is given");
  assert.deepEqual(refused.log, ["init v1", "dispose v1 extension-update", "init v2"]);
  assert.equal(refused.samePanel, true);
  assert.equal(refused.text, "panel v2");
  assert.deepEqual(refused.links, ["/ext/demo/~1/style.css"]);
  assert.deepEqual(refused.buttons, ["A v2", "C v2"]);
  assert.deepEqual(refused.dialogs, ["dialog v2"]);
  assert.equal(refused.marker, "still-here");
  check("structural change (two panel roots) -> {ok:false}, page untouched, v2 not disposed");

  // C7: the demo panel is the Hub host. Send the 工具 card into its Hub, then remount the host.
  const sent = await page.evaluate(() => {
    const result = window.hostLayout.sendToHub("group:工具", "panel:demo");
    const card = window.hostLayout.snapshot().find((w) => w.id === "group:工具");
    return { ok: !!result, origin: result && result.origin, hub: card.hub, ghosts: document.querySelectorAll(".hub-ghost").length };
  });
  assert.ok(sent.ok, "sendToHub works on the demo Hub");
  assert.equal(sent.hub.active, true);
  assert.equal(sent.ghosts, 1);

  // v2 -> v4 (generation 3): v4's stylesheet is served 600 ms late (C8), v4 exports no dispose (C5 below)
  generation = 3;
  const hostSwap = await page.evaluate(async () => {
    const list = await window.apiCall("extensions_list");
    const logLength = window.log.length;
    const result = await window.host.remount(list.extensions[0], list);
    const card = window.hostLayout.snapshot().find((w) => w.id === "group:工具");
    const cardEl = document.querySelector('[data-widget-id="group:工具"]');
    return {
      result,
      log: window.log.slice(logLength),
      linksAtDispose: window.linksAtDispose,
      links: [...document.querySelectorAll('link[data-ext="demo"]')].map((l) => l.getAttribute("href")),
      cardHub: card.hub,
      cardRect: card.rect,
      cardHidden: cardEl.hidden,
      cardPortaled: cardEl.classList.contains("hub-portaled"),
      ghosts: document.querySelectorAll(".hub-ghost").length,
      text: document.querySelector('[data-widget-id="panel:demo"] .txt').textContent,
      hasGrip: !!document.querySelector('[data-widget-id="panel:demo"] > .widget-grip'),
    };
  });
  assert.deepEqual(hostSwap.result, { ok: true });
  assert.deepEqual(hostSwap.log, ["dispose v2 extension-update", "init v4"]);
  assert.equal(hostSwap.text, "panel v4");
  assert.equal(hostSwap.hasGrip, true);
  const sawV4 = await page.evaluate(() => window.initSaw.v4);
  assert.equal(sawV4.color, "rgb(10, 11, 12)", "init() runs only after the slow stylesheet has loaded");
  assert.equal(sawV4.chrome, false);
  assert.deepEqual(hostSwap.linksAtDispose, [["/ext/demo/~1/style.css", true], ["/ext/demo/~3/style.css", true]],
    "old stylesheet stays until the new one has loaded");
  assert.deepEqual(hostSwap.links, ["/ext/demo/~3/style.css"]);
  check("C8: slow new stylesheet is awaited (old link kept meanwhile), then the old link is removed; init sees new CSS");
  assert.equal(hostSwap.cardHub, null);
  assert.deepEqual(hostSwap.cardRect, sent.origin);
  assert.equal(hostSwap.cardHidden, false);
  assert.equal(hostSwap.cardPortaled, false);
  assert.equal(hostSwap.ghosts, 0);
  check("C7: replacing the Hub host returns every portal (rect back to origin, ghost gone, visible)");

  // after the swap the Hub works on the new [data-hub-area], and follows its size (observer moved to the new area)
  const rehub = await page.evaluate(async () => {
    const frames = () => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
    const box = (el) => { const r = el.getBoundingClientRect(); return [r.left, r.top, r.width, r.height].map(Math.round); };
    const ok = !!window.hostLayout.sendToHub("group:工具", "panel:demo");
    await frames();
    const area = document.querySelector('[data-widget-id="panel:demo"] [data-hub-area]');
    const card = document.querySelector('[data-widget-id="group:工具"]');
    const first = { area: box(area), card: box(card) };
    area.style.height = "60px";
    await frames();
    await new Promise((r) => setTimeout(r, 50));
    const second = { area: box(area), card: box(card) };
    window.hostLayout.returnFromHub("group:工具");
    return { ok, first, second };
  });
  assert.equal(rehub.ok, true);
  assert.deepEqual(rehub.first.card, rehub.first.area);
  assert.equal(rehub.second.area[3], 60);
  assert.deepEqual(rehub.second.card, rehub.second.area);
  check("C7: after the swap, Hub portals sit on the new area and follow its resize");

  // C5: v4 (running) has no dispose -> remount refuses, nothing touched, v5 never loaded
  generation = 4;
  const noDispose = await page.evaluate(async () => {
    const panelBefore = document.querySelector('[data-widget-id="panel:demo"]');
    const list = await window.apiCall("extensions_list");
    const logLength = window.log.length;
    const result = await window.host.remount(list.extensions[0], list);
    const panels = document.querySelectorAll('[data-widget-id="panel:demo"]');
    return {
      result,
      log: window.log.slice(logLength),
      samePanel: panels.length === 1 && panels[0] === panelBefore,
      text: panels[0].querySelector(".txt").textContent,
      links: [...document.querySelectorAll('link[data-ext="demo"]')].map((l) => l.getAttribute("href")),
      buttons: [...document.querySelectorAll('[data-widget-id="group:工具"] .btns button')].map((b) => b.textContent),
      dialogs: [...document.querySelectorAll("#extension-dialogs #demo-dialog")].map((d) => d.textContent),
    };
  });
  assert.deepEqual(noDispose.result, { ok: false, reason: "扩展没有 dispose" });
  assert.deepEqual(noDispose.log, []);
  assert.equal(noDispose.samePanel, true);
  assert.equal(noDispose.text, "panel v4");
  assert.deepEqual(noDispose.links, ["/ext/demo/~3/style.css"]);
  assert.deepEqual(noDispose.buttons, ["A v4", "C v4"]);
  assert.deepEqual(noDispose.dialogs, ["dialog v4"]);
  check("C5: running script without dispose() -> {ok:false, reason:'扩展没有 dispose'}, page untouched (caller reloads the page)");
}

async function testLayoutUnsubscribe(page, base) {
  generation = 0;
  await page.goto(`${base}/`);
  await page.waitForFunction(() => window.ready, null, { timeout: 10000 });
  const r = await page.evaluate(() => {
    const L = window.hostLayout;
    const seen = { apply: 0, close: 0, preset: 0 };
    const offApply = L.onApply(() => { seen.apply++; });
    const offClose = L.onClose(() => { seen.close++; return true; });
    const offPreset = L.onPresetChange(() => { seen.preset++; });
    const types = [typeof offApply, typeof offClose, typeof offPreset];
    const closeBtn = () => document.querySelector('[data-widget-id="panel:demo"] .widget-close');
    L.setRect("panel:demo", { x: 300, y: 300, w: 300, h: 200 });
    closeBtn().click();
    L.saveCurrentAsPreset("t");
    const during = { ...seen };
    offApply(); offClose(); offPreset();
    L.setRect("panel:demo", { x: 320, y: 300, w: 300, h: 200 });
    closeBtn().click();   // no listener takes over -> default hide
    L.saveCurrentAsPreset("t2");
    return { types, during, after: { ...seen }, hidden: !L.snapshot().find((w) => w.id === "panel:demo").visible };
  });
  assert.deepEqual(r.types, ["function", "function", "function"]);
  assert.ok(r.during.apply > 0 && r.during.close === 1 && r.during.preset > 0, JSON.stringify(r.during));
  assert.deepEqual(r.after, r.during);
  assert.equal(r.hidden, true);
  check("layout.onApply / onClose / onPresetChange return working unsubscribe functions");
}

async function openUpdate(page, base, scenario) {
  await page.goto(`${base}/update.html?s=${scenario}`);
  await page.waitForFunction(() => window.ready && window.api);
  // setup() runs refreshNames().then(checkLocal) on its own
  await page.waitForFunction(() => window.events.some(([kind, cmd]) => kind === "call" && cmd === "code_changes"));
  await page.waitForTimeout(50);
}

async function clickApply(page) {
  await page.locator("#code-update").click();
  await page.waitForFunction(() => document.querySelector("#code-update-dialog").open);
  await page.locator("#code-update-apply").click();
  await page.waitForFunction(() => window.events.some(([kind]) => kind === "remount" || kind === "reloadPage")
    || window.events.some(([kind, cmd]) => kind === "invoke" && cmd === "restart_app"), null, { timeout: 5000 });
  await page.waitForTimeout(100);
  return page.evaluate(() => window.events);
}

const strip = (events, from) => events.slice(from).filter(([kind, cmd]) => !(kind === "call" && cmd === "extensions_list"));

async function testSetup(page, base) {
  // (a) remote update touching one extension -> code_reload ids:["demo"], web:false -> host.remount, no reload
  await openUpdate(page, base, "remote");
  assert.equal(await page.locator("#code-update").isHidden(), true, "nothing local and remote not checked yet");
  await page.evaluate(() => window.api.checkRemote());
  assert.equal(await page.locator("#code-update").isVisible(), true);
  check("setup(a): remote commit under extension/demo/ shows #code-update");
  const listText = await page.locator("#code-update-list").innerText();
  assert.match(listText, /演示/);
  let mark = await page.evaluate(() => window.events.length);
  let events = await clickApply(page);
  const flowA = strip(events, mark);
  assert.deepEqual(flowA.map(([kind, cmd]) => `${kind}:${cmd}`), [
    "invoke:code_update_apply", "call:code_changes", "call:code_reload", "remount:demo", "call:code_changes",
  ]);
  assert.deepEqual(flowA[0][2], { latest: "b".repeat(40) });
  assert.deepEqual(flowA[2][2], { ids: ["demo"], web: false });
  assert.equal(events.some(([kind]) => kind === "reloadPage"), false);
  assert.equal(await page.evaluate(() => document.querySelector("#code-update-dialog").open), false);
  check("setup(a): apply -> code_update_apply(latest) -> code_reload {ids:[demo], web:false} -> host.remount, no reloadPage");

  // (b) backend changed -> restart_app, no code_reload
  await openUpdate(page, base, "restart");
  assert.equal(await page.locator("#code-update").isVisible(), true);
  assert.equal(await page.locator("#code-update").getAttribute("data-level"), "restart");
  assert.equal(await page.locator("#code-update-apply").textContent(), "更新并重启");
  mark = await page.evaluate(() => window.events.length);
  events = await clickApply(page);
  assert.ok(events.slice(mark).some(([kind, cmd]) => kind === "invoke" && cmd === "restart_app"));
  assert.equal(events.some(([kind, cmd]) => cmd === "code_reload"), false);
  assert.equal(events.some(([kind]) => kind === "reloadPage" || kind === "remount"), false);
  check("setup(b): restart:true -> restart_app, no code_reload");

  // (c) web changed -> code_reload web:true -> reloadPage
  await openUpdate(page, base, "web");
  assert.equal(await page.locator("#code-update").getAttribute("data-level"), "page");
  mark = await page.evaluate(() => window.events.length);
  events = await clickApply(page);
  const flowC = strip(events, mark);
  assert.deepEqual(flowC.map(([kind, cmd]) => `${kind}:${cmd}`), ["call:code_changes", "call:code_reload", "reloadPage:code-update"]);
  assert.deepEqual(flowC[1][2], { ids: ["demo"], web: true });
  check("setup(c): web change -> code_reload {web:true} -> reloadPage, no remount");

  // (d) host.remount refuses -> reloadPage
  await openUpdate(page, base, "fallback");
  mark = await page.evaluate(() => window.events.length);
  events = await clickApply(page);
  await page.waitForFunction(() => window.events.some(([kind]) => kind === "reloadPage"));
  events = await page.evaluate(() => window.events);
  const flowD = strip(events, mark);
  assert.deepEqual(flowD.map(([kind, cmd]) => `${kind}:${cmd}`), ["call:code_changes", "call:code_reload", "remount:demo", "reloadPage:code-update"]);
  assert.deepEqual(flowD[1][2], { ids: ["demo"], web: false });
  check("setup(d): host.remount {ok:false} -> falls back to reloadPage");

  // (e) nothing pending -> hidden, also after a remote check with no new files
  await openUpdate(page, base, "none");
  assert.equal(await page.locator("#code-update").isHidden(), true);
  await page.evaluate(() => window.api.checkRemote());
  assert.equal(await page.locator("#code-update").isHidden(), true);
  assert.deepEqual(await page.evaluate(() => window.api.plan()), { items: [], level: "none", actionable: false });
  check("setup(e): nothing pending -> #code-update hidden");

  // (f) C9: live-wallpaper code changed -> after code_reload, restart the wallpaper window (off, on), then reloadPage
  for (const [live, expected] of [
    ["on", ["invoke:live_wallpaper_enabled", "invoke:set_live_wallpaper", "invoke:set_live_wallpaper"]],
    ["off", ["invoke:live_wallpaper_enabled"]],
    ["missing", ["invoke:live_wallpaper_enabled"]],
  ]) {
    await openUpdate(page, base, `wallpaper&live=${live}`);
    mark = await page.evaluate(() => window.events.length);
    events = await clickApply(page);
    const flow = strip(events, mark);
    assert.deepEqual(flow.map(([kind, cmd]) => `${kind}:${cmd}`),
      ["call:code_changes", "call:code_reload", ...expected, "reloadPage:code-update"], `live=${live}`);
    if (live === "on") assert.deepEqual(flow.filter(([, cmd]) => cmd === "set_live_wallpaper").map(([, , a]) => a), [{ on: false }, { on: true }]);
  }
  check("setup(f) C9: web/wallpaper/* changed -> wallpaper window restarted (only when on; old shell tolerated) before reloadPage");

  // (g) C3-js: a failed remote check drops the previously found update
  await openUpdate(page, base, "remotefail");
  await page.evaluate(() => window.api.checkRemote());
  assert.equal(await page.locator("#code-update").isVisible(), true);
  await page.evaluate(() => window.api.checkRemote());
  assert.equal(await page.locator("#code-update").isHidden(), true);
  assert.deepEqual(await page.evaluate(() => window.api.plan()), { items: [], level: "none", actionable: false });
  check("setup(g) C3-js: failed remote check -> previous remote update no longer offered");

  // (h) C11: remote commit with only docs / theme notes -> apply, nothing to reload -> toast names the new commit
  await openUpdate(page, base, "docs");
  await page.evaluate(() => window.api.checkRemote());
  assert.equal(await page.locator("#code-update").getAttribute("data-level"), "none");
  assert.doesNotMatch(await page.locator("#code-update-list").innerText(), /界面/);
  mark = await page.evaluate(() => window.events.length);
  await page.locator("#code-update").click();
  await page.locator("#code-update-apply").click();
  await page.waitForFunction(() => document.querySelector("#toasts").textContent.length > 0, null, { timeout: 5000 });
  const flowH = strip(await page.evaluate(() => window.events), mark);
  assert.deepEqual(flowH.map(([kind, cmd]) => `${kind}:${cmd}`), ["invoke:code_update_apply", "call:code_changes"]);
  assert.equal(await page.locator("#toasts").innerText(), "已更新到 bbbbbbb");
  check("setup(h) C11: docs-only remote commit -> no page reload promised; toast '已更新到 <short sha>'");
}

async function testMainOrder() {
  // C10: main.js tells the backend which web version the page loaded, before code_update starts comparing
  const main = await fs.readFile(path.join(__dirname, "main.js"), "utf8");
  const loaded = main.indexOf('call("code_page_loaded")');
  const setup = main.indexOf("codeUpdate.setup(");
  assert.ok(loaded > 0 && setup > loaded, "main.js calls code_page_loaded before codeUpdate.setup");
  check("C10: main.js calls code_page_loaded before codeUpdate.setup");
}

(async () => {
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  const browser = await chromium.launch({ headless: true, channel: "msedge" });
  try {
    const page = await browser.newPage({ viewport: { width: 1000, height: 700 } });
    const errors = [];
    page.on("pageerror", (error) => errors.push(error.message));
    page.on("console", (message) => message.type() === "error" && errors.push(message.text()));
    await testPure(page, base);
    await testRemount(page, base);
    await testLayoutUnsubscribe(page, base);
    await testSetup(page, base);
    await testMainOrder();
    assert.deepEqual(errors, []);
    check("no page errors or console errors");
    console.log(JSON.stringify({ result: "PASS", checks }));
  } finally {
    await browser.close();
    server.close();
  }
})().catch((error) => {
  console.error(error);
  console.log(JSON.stringify({ result: "FAIL", checks, error: String(error?.message || error) }));
  server.close();
  process.exitCode = 1;
});
