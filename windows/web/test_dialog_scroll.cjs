// 内容超长的子窗口：标题和 footer 之间包进 .dlg-body，由它滚动；对话框本身不滚，玻璃（::before）一直铺满整个框。
// 用真实的 web/style.css（连同主题）、一个带固定状态行的合成 .dlg-body 扩展对话框，以及从 web/index.html 读出的设置对话框，
// 塞进超过视口的内容，模拟壳注入的壁纸（--wall-image），检查滚动、玻璃、拖动、footer 和关闭状态。
// 设了环境变量 DIALOG_SCROLL_SHOTS（目录）时，把滚到底后的截图和旧行为的对比图存进去。
const assert = require("node:assert/strict");
const fs = require("node:fs/promises");
const { createServer } = require("node:http");
const path = require("node:path");
const { chromium } = require("./testing_browser.cjs");

const root = path.join(__dirname, "..");
const TYPES = { ".css": "text/css", ".js": "text/javascript", ".html": "text/html; charset=utf-8" };

// 棋盘格壁纸：玻璃层铺的是它，滚到底时对话框下半部分仍能看见格子
const WALL = `url("data:image/svg+xml,${encodeURIComponent(
  "<svg xmlns='http://www.w3.org/2000/svg' width='80' height='80'><rect width='80' height='80' fill='#2a6fdb'/>"
  + "<rect width='40' height='40' fill='#e0c030'/><rect x='40' y='40' width='40' height='40' fill='#e0c030'/></svg>")}")`;

async function pageHtml() {
  const index = await fs.readFile(path.join(root, "web", "index.html"), "utf8");
  const settings = index.match(/<dialog id="settings-dialog"[\s\S]*?<\/dialog>/)[0];
  const syntheticDialog = `<dialog id="synthetic-ext-dialog" class="dlg wide">
      <h3>合成扩展对话框</h3>
      <div class="dlg-body">
        <div class="syn-groups" data-syn-groups></div>
        <label class="check"><input type="checkbox" data-syn-bottom-control><span class="check-name">底部可聚焦控件</span></label>
      </div>
      <p class="syn-status" data-syn-status role="status"></p>
      <footer>
        <button type="button" data-close>关闭</button>
        <button type="button" class="primary">确定</button>
      </footer>
    </dialog>`;
  return `<!doctype html><meta charset="utf-8"><link rel="stylesheet" href="/web/style.css">
    <style>
      html, body { background: #fff; }
      .syn-groups { display: grid; gap: 10px; }
      .syn-group { padding: 10px 12px; border-radius: 12px; box-shadow: var(--edge); }
      .syn-items { list-style: none; margin: 8px 0 0; padding: 0; display: grid; gap: 6px; }
      .syn-item { display: flex; justify-content: space-between; align-items: center; padding: 4px 0; border-top: 1px solid var(--divider); }
      .syn-status { min-height: 1.5em; margin: 10px 0 0; font-size: 12.5px; line-height: 1.5; }
    </style>
    <body class="theme-B"><header class="topbar"></header><main><section id="a" class="group"><h2>A</h2></section></main>
    <div id="extension-dialogs">${syntheticDialog}</div>
    ${settings}
    <div id="toasts"></div>
    <script>
      window.nativeCalls = [];
      window.__TAURI__ = { core: { invoke: (name, args) => { window.nativeCalls.push({ name, args }); return Promise.resolve(null); } } };
      document.documentElement.style.setProperty("--wall-image", ${JSON.stringify(WALL)});
    </script>
    <script type="module">
      import * as layout from "/web/layout.js";
      layout.setup({ items: [{ id: "page:a", label: "A", el: document.querySelector("#a") }], saved: { layout: { "page:a": { x: 20, y: 20, w: 200, h: 120 } } }, geometry: () => null });
      // 合成扩展对话框：很多分组，每组多项，加上底部控件和固定在 .dlg-body 外的状态行
      const groups = document.querySelector("[data-syn-groups]");
      for (let c = 0; c < 10; c++) {
        const items = Array.from({ length: 3 }, (_, i) => \`<li class="syn-item"><span>条目 \${c}-\${i}</span><select><option>默认</option></select></li>\`).join("");
        groups.insertAdjacentHTML("beforeend", \`<div class="syn-group"><strong>分组 \${c}</strong><ul class="syn-items">\${items}</ul></div>\`);
      }
      document.querySelector("[data-syn-status]").textContent = "已处理 3 个项目，限制 5 个项目";
      // 设置：很多分页，授权文件夹表里放一个下拉框当「靠下的控件」
      const widgets = document.querySelector("#settings-widgets");
      for (let i = 0; i < 30; i++) widgets.insertAdjacentHTML("beforeend", \`<label class="check"><input type="checkbox"><span class="check-name">分页 \${i}</span></label>\`);
      document.querySelector("#settings-permission-folders").innerHTML = '<select id="settings-last"><option>只读</option></select>';
      window.ready = true;
    </script>`;
}

const server = createServer(async (req, res) => {
  try {
    const url = new URL(req.url, "http://localhost");
    if (url.pathname === "/api/events") { res.writeHead(200, { "Content-Type": "text/event-stream" }); res.end(); return; }
    if (url.pathname === "/api/call") { res.setHeader("Content-Type", "application/json"); res.end('{"ok":true,"result":{}}'); return; }
    if (url.pathname === "/") { res.setHeader("Content-Type", TYPES[".html"]); res.end(await pageHtml()); return; }
    const file = path.join(root, url.pathname.slice(1));
    if (!file.startsWith(root)) throw new Error("outside root");
    res.setHeader("Content-Type", TYPES[path.extname(file)] || "application/octet-stream");
    res.end(await fs.readFile(file));
  } catch (error) {
    res.writeHead(500);
    res.end(String(error));
  }
});

const shots = process.env.DIALOG_SCROLL_SHOTS || "";

// 固定在 .dlg-body 外的元素（如游戏模式的状态行）：滚到哪里都完整在对话框里，左缘和标题对齐
async function assertPinned(page, name, sel, pinned, where) {
  const r = await page.evaluate(([sel, pinned]) => {
    const d = document.querySelector(sel);
    const rect = (el) => el.getBoundingClientRect().toJSON();
    const el = d.querySelector(pinned);
    return { dialog: rect(d), el: rect(el), title: rect(d.querySelector(":scope > :is(h2, h3)")), outsideBody: !el.closest(".dlg-body") };
  }, [sel, pinned]);
  assert.ok(r.outsideBody, `${name}：${pinned} 应在 .dlg-body 外`);
  assert.ok(r.el.top >= r.dialog.top && r.el.bottom <= r.dialog.bottom && r.el.left >= r.dialog.left && r.el.right <= r.dialog.right,
    `${name}：${where}时 ${pinned} 在对话框可视区内 ${JSON.stringify(r)}`);
  assert.ok(Math.abs(r.el.left - r.title.left) <= 1, `${name}：${pinned} 左缘和标题对齐 ${JSON.stringify(r)}`);
}

async function checkDialog(page, name, id, lastControl, pinned) {
  const sel = `#${id}`;
  const state = () => page.evaluate((sel) => {
    const d = document.querySelector(sel);
    const body = d.querySelector(":scope > .dlg-body");
    return { dialog: d.scrollTop, body: body.scrollTop };
  }, sel);

  // 关着的对话框不能被 flex 规则顶出来
  assert.equal(await page.evaluate((sel) => getComputedStyle(document.querySelector(sel)).display, sel), "none", `${name}：关着时应不可见`);

  await page.evaluate((sel) => document.querySelector(sel).showModal(), sel);
  const geo = await page.evaluate((sel) => {
    const d = document.querySelector(sel);
    const body = d.querySelector(":scope > .dlg-body");
    const cs = getComputedStyle(d);
    const before = getComputedStyle(d, "::before");
    return {
      display: cs.display, overflow: cs.overflow,
      before: { position: before.position, inset: [before.top, before.right, before.bottom, before.left], height: parseFloat(before.height) },
      rectH: d.getBoundingClientRect().height, clientH: d.clientHeight, scrollH: d.scrollHeight,
      bodyOverflows: body.scrollHeight > body.clientHeight + 20,
    };
  }, sel);
  assert.equal(geo.display, "flex", `${name}：打开时纵向排版`);
  assert.equal(geo.overflow, "hidden", `${name}：对话框本身不滚`);
  assert.ok(geo.bodyOverflows, `${name}：测试内容应超过一屏`);
  assert.equal(geo.before.position, "absolute", `${name}：玻璃层仍是 absolute`);
  assert.deepEqual(geo.before.inset, ["0px", "0px", "0px", "0px"], `${name}：玻璃层铺满`);
  assert.ok(Math.abs(geo.before.height - geo.rectH) <= 1, `${name}：玻璃层和对话框一样高 ${JSON.stringify(geo)}`);
  assert.ok(geo.scrollH <= geo.clientH, `${name}：没有内容在框外 ${JSON.stringify(geo)}`);

  // 鼠标滚轮在内容上滚
  const box = await page.locator(`${sel} > .dlg-body`).boundingBox();
  await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
  await page.mouse.wheel(0, 400);
  await page.waitForFunction((sel) => document.querySelector(`${sel} > .dlg-body`).scrollTop > 0, sel, { timeout: 3000 });
  let s = await state();
  assert.equal(s.dialog, 0, `${name}：滚轮不应滚动对话框本身`);
  assert.ok(s.body > 0, `${name}：滚轮滚动 .dlg-body`);

  // focus 靠下的控件触发自动滚动
  await page.evaluate((sel) => { document.querySelector(`${sel} > .dlg-body`).scrollTop = 0; }, sel);
  await page.focus(lastControl);
  await page.waitForFunction((sel) => document.querySelector(`${sel} > .dlg-body`).scrollTop > 0, sel, { timeout: 3000 });
  s = await state();
  assert.equal(s.dialog, 0, `${name}：focus 不应滚动对话框本身`);
  assert.ok(s.body > 0, `${name}：focus 滚动 .dlg-body`);

  // 滚到底：footer 完整在对话框里，标题仍在顶部拖动条内
  await page.evaluate((sel) => { const b = document.querySelector(`${sel} > .dlg-body`); b.scrollTop = b.scrollHeight; }, sel);
  const parts = await page.evaluate((sel) => {
    const d = document.querySelector(sel);
    const r = (el) => el.getBoundingClientRect().toJSON();
    return { dialog: r(d), title: r(d.querySelector(":scope > :is(h2, h3)")), footer: r(d.querySelector(":scope > footer")), scrollTop: d.scrollTop };
  }, sel);
  assert.equal(parts.scrollTop, 0);
  assert.ok(parts.footer.top >= parts.dialog.top && parts.footer.bottom <= parts.dialog.bottom
    && parts.footer.left >= parts.dialog.left && parts.footer.right <= parts.dialog.right, `${name}：footer 完整在对话框里 ${JSON.stringify(parts)}`);
  assert.ok(parts.title.top >= parts.dialog.top && parts.title.top + parts.title.height / 2 - parts.dialog.top <= 44,
    `${name}：滚动后标题仍在顶部 44px 拖动条内 ${JSON.stringify(parts)}`);
  if (pinned) {
    await assertPinned(page, name, sel, pinned, "滚到底");
    await page.evaluate((sel) => { document.querySelector(`${sel} > .dlg-body`).scrollTop = 0; }, sel);
    await assertPinned(page, name, sel, pinned, "滚回顶");
    await page.evaluate((sel) => { const b = document.querySelector(`${sel} > .dlg-body`); b.scrollTop = b.scrollHeight; }, sel);
  }
  if (shots) await page.screenshot({ path: path.join(shots, `${name}-after-scrolled-bottom.png`) });

  // 按住标题拖动
  const before = await page.locator(sel).boundingBox();
  await page.mouse.move(parts.title.left + 20, parts.title.top + parts.title.height / 2);
  await page.mouse.down();
  await page.mouse.move(parts.title.left - 80, parts.title.top + parts.title.height / 2 - 10, { steps: 5 });
  await page.mouse.up();
  const moved = await page.locator(sel).boundingBox();
  assert.ok(moved.x < before.x - 50, `${name}：按住标题能拖动 ${JSON.stringify(before)} → ${JSON.stringify(moved)}`);
  assert.equal((await state()).dialog, 0);

  // 旧行为对比（对话框自己滚、::before 跟着走）：只为截图，同时确认测试能分辨出问题
  if (shots) {
    await page.evaluate((sel) => {
      const style = document.createElement("style");
      style.id = "old-rules";
      style.textContent = `dialog.dlg[open]:has(> .dlg-body) { display: block !important; overflow: auto !important; }
        dialog.dlg > .dlg-body { overflow: visible !important; margin: 0 !important; padding: 0 !important; }`;
      document.head.append(style);
      const d = document.querySelector(sel);
      d.scrollTop = d.scrollHeight;
    }, sel);
    const old = await page.evaluate((sel) => { const d = document.querySelector(sel); return { scrollTop: d.scrollTop, scrollH: d.scrollHeight, clientH: d.clientHeight }; }, sel);
    assert.ok(old.scrollTop > 0 && old.scrollH > old.clientH, `${name}：旧规则下对话框自己滚 ${JSON.stringify(old)}`);
    await page.screenshot({ path: path.join(shots, `${name}-before-old-rules.png`) });
    await page.evaluate((sel) => { document.querySelector("#old-rules").remove(); document.querySelector(sel).scrollTop = 0; }, sel);
  }

  await page.evaluate((sel) => document.querySelector(sel).close(), sel);
  assert.equal(await page.evaluate((sel) => getComputedStyle(document.querySelector(sel)).display, sel), "none", `${name}：关掉后不可见`);
  return { bodyScrolled: s.body };
}

(async () => {
  if (shots) await fs.mkdir(shots, { recursive: true });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const browser = await chromium.launch({ channel: "msedge", headless: true });
  try {
    const page = await browser.newPage({ viewport: { width: 1000, height: 700 } });
    const errors = [];
    page.on("pageerror", (error) => errors.push(error.message));
    await page.goto(`http://127.0.0.1:${server.address().port}`);
    await page.waitForFunction(() => window.ready);

    // 没有 .dlg-body 的对话框不受影响
    const plain = await page.evaluate(() => {
      const d = document.createElement("dialog");
      d.className = "dlg";
      d.innerHTML = "<h3>普通</h3><p>短内容</p><footer><button>确定</button></footer>";
      document.body.append(d);
      d.showModal();
      const cs = getComputedStyle(d);
      const result = { display: cs.display, overflow: cs.overflow };
      d.close();
      d.remove();
      return result;
    });
    assert.deepEqual(plain, { display: "block", overflow: "auto" }, "没有 .dlg-body 的对话框行为不变");

    const synthetic = await checkDialog(page, "synthetic-ext", "synthetic-ext-dialog", "[data-syn-bottom-control]", "[data-syn-status]");
    const settings = await checkDialog(page, "settings", "settings-dialog", "#settings-last");
    assert.deepEqual(errors, []);
    console.log(JSON.stringify({
      result: "PASS",
      dialogs: { "synthetic-ext": synthetic, settings },
      checks: ["closed hidden", "dialog overflow hidden", "glass ::before covers box", "no content outside box", "wheel scrolls body only",
        "focus scrolls body only", "footer inside", "pinned status above footer", "title in drag strip after scroll", "drag by title", "plain dialog unchanged"],
      shots: shots || null,
    }));
  } finally {
    await browser.close();
    server.close();
  }
})().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
