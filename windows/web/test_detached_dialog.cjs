const assert = require("node:assert/strict");
const fs = require("node:fs/promises");
const http = require("node:http");
const path = require("node:path");
const { chromium } = require("./testing_browser.cjs");

const root = path.resolve(__dirname, "..");

const SYNTHETIC_DIALOG_HTML = `<dialog id="demo_detached-dialog" class="dlg wide">
  <h3>Detached Demo Tool</h3>
  <div class="form">
    <label for="demo-choice">选项</label>
    <select id="demo-choice"></select>
  </div>
  <p id="demo-status" class="status muted"></p>
  <footer>
    <button id="demo-close">关闭</button>
  </footer>
</dialog>`;

const SYNTHETIC_UI_JS = `import { call } from "/api.js";
import { $ } from "/ui.js";

let state = {};
let loaded = false;

export function init() {
  const dlg = $("#demo_detached-dialog");
  $("#demo-close").onclick = () => dlg.close();
  dlg.addEventListener("close", () => {
    if (state.demoDetached?.busy === "running") call("demo_detached_stop").catch(() => {});
  });
}

export async function open() {
  if (!loaded) {
    const items = await call("demo_detached_choices");
    $("#demo-choice").replaceChildren(
      ...items.map((item) => new Option(item.label, item.label)),
      new Option("自定义…", "__custom"),
    );
    loaded = true;
  }
  onState(state);
  $("#demo_detached-dialog").showModal();
}

export function onState(next) {
  state = next;
  $("#demo-status").textContent = state.demoDetached?.message || "";
}

export async function dispose() {
  if (state.demoDetached?.busy === "running") await call("demo_detached_stop").catch(() => {});
}
`;

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, "http://localhost");
  try {
    if (url.pathname === "/api.js") {
      res.setHeader("Content-Type", "text/javascript");
      res.end(`const listeners=new Map();
        export async function call(cmd,args={}){window.calls.push([cmd,args]);
          if(cmd==='ui_settings_get')return {theme:'B'};
          if(cmd==='extensions_list')return {categories:[{name:'AI',buttons:[{ext:'demo_detached',dialog:'demo_detached',detached:true,label:'Detached Demo Tool'}]}],extensions:[{id:'demo_detached',name:'Detached Demo Tool',status:'mounted',web:{html:'/ext/demo_detached/dialog.html',script:'/ext/demo_detached/ui.js'}}]};
          if(cmd==='app_state')return {demoDetached:{busy:'running',message:'正在运行'}};
          if(cmd==='demo_detached_choices')return [{label:'Choice A'}]; return null;}
        export function on(name,cb){listeners.set(name,cb);return()=>listeners.delete(name);}`);
      return;
    }
    if (url.pathname === "/ext/demo_detached/dialog.html") {
      res.setHeader("Content-Type", "text/html; charset=utf-8");
      res.end(SYNTHETIC_DIALOG_HTML);
      return;
    }
    if (url.pathname === "/ext/demo_detached/ui.js") {
      res.setHeader("Content-Type", "text/javascript; charset=utf-8");
      res.end(SYNTHETIC_UI_JS);
      return;
    }
    if (url.pathname === "/") {
      res.setHeader("Content-Type", "text/html; charset=utf-8");
      const html = await fs.readFile(path.join(root, "web", "detached.html"), "utf8");
      res.end(html.replace('<script type="module" src="/detached.js"></script>', `<script>window.calls=[];window.native=[];window.__TAURI__={core:{invoke:async(name,args)=>native.push([name,args])},window:{getCurrentWindow:()=>({startDragging:async()=>native.push(['startDragging'])})}}</script><script type="module" src="/detached.js"></script>`));
      return;
    }
    const map = {
      "/detached.js": ["web", "detached.js"], "/subwindow_chrome.js": ["web", "subwindow_chrome.js"],
      "/detached.css": ["web", "detached.css"], "/style.css": ["web", "style.css"],
      "/theme/default_glass/theme.css": ["theme", "default_glass", "theme.css"], "/ui.js": ["web", "ui.js"],
    };
    if (!map[url.pathname]) { res.writeHead(404); res.end(); return; }
    res.setHeader("Content-Type", url.pathname.endsWith(".css") ? "text/css" : url.pathname.endsWith(".html") ? "text/html" : "text/javascript");
    res.end(await fs.readFile(path.join(root, ...map[url.pathname])));
  } catch (error) { res.writeHead(500); res.end(String(error)); }
});

(async () => {
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  const browser = await chromium.launch({ channel: "msedge", headless: true });
  try {
    const page = await browser.newPage({ viewport: { width: 560, height: 500 } });
    const errors = []; page.on("pageerror", error => errors.push(error.message));
    await page.goto(`http://127.0.0.1:${server.address().port}/?ext=demo_detached&dialog=demo_detached`);
    await page.waitForFunction(() => !!window.__winautoDetachedReady);
    assert.equal(await page.title(), "Detached Demo Tool");
    assert.equal(await page.locator("#demo_detached-dialog").getAttribute("open"), "");
    assert.equal(await page.locator("#demo-status").textContent(), "正在运行");
    assert.deepEqual(await page.locator("#demo-choice option").allTextContents(), ["Choice A", "自定义…"]);
    // 透明挖空与标题栏事件转发（与设置独立窗口一致）
    const bg = await page.evaluate(() => getComputedStyle(document.body).backgroundColor);
    assert.equal(bg, "rgba(0, 0, 0, 0)", "独立工具窗 body 背景要透明");
    await page.waitForFunction(() => native.some(([n, a]) => n === "set_hit_regions" && Array.isArray(a?.regions) && a.regions.length > 0));
    const headBox = await page.locator("#demo_detached-dialog h3").boundingBox();
    await page.mouse.move(headBox.x + 12, headBox.y + 10);
    await page.mouse.down();
    await page.mouse.up();
    await page.waitForFunction(() => native.some(([n]) => n === "startDragging"));
    await page.locator("#demo-close").click();
    await page.waitForFunction(() => native.some(([name]) => name === "close_detached_dialog"));
    assert.ok(await page.evaluate(() => calls.some(([name]) => name === "demo_detached_stop")), "dialog close must stop active work");

    // 扩展关闭主 dialog 后立刻弹出 #message-dialog：原生窗不能提前关闭，等消息框关闭后再关
    await page.goto(`http://127.0.0.1:${server.address().port}/?ext=demo_detached&dialog=demo_detached`);
    await page.waitForFunction(() => !!window.__winautoDetachedReady);
    await page.evaluate(() => {
      document.querySelector("#demo_detached-dialog").close();
      document.querySelector("#message-dialog").showModal();
    });
    await page.waitForTimeout(80);
    assert.equal(await page.evaluate(() => native.some(([name]) => name === "close_detached_dialog")), false, "消息框还开着时不能先关原生窗口");
    await page.locator("#message-dialog [data-close]").click();
    await page.waitForFunction(() => native.some(([name]) => name === "close_detached_dialog"));

    assert.deepEqual(errors, []);
    console.log(JSON.stringify({ result: "PASS", checks: ["manifest selection", "extension mount", "state", "transparent hit regions", "titlebar drag forward", "dialog close", "followup message dialog", "native close"] }));
  } finally {
    await browser.close();
    await new Promise(resolve => server.close(resolve));
  }
})().catch(error => { console.error(error); process.exitCode = 1; });
