// 侧边栏：窗口矮时列表项不能被压扁；右侧拖动条可以改宽度、记住、双击恢复。
const assert = require("node:assert/strict");
const fs = require("node:fs/promises");
const { createServer } = require("node:http");
const path = require("node:path");
const { chromium } = require("./testing_browser.cjs");

const items = Array.from({ length: 12 }, (_, i) =>
  `<button class="side-item chat-item"><span class="chat-item-title">对话标题 ${i} 比较长的一段文字</span><span class="chat-item-time">9月21日 14:0${i % 10}</span></button>`).join("");

const server = createServer(async (req, res) => {
  try {
    const url = new URL(req.url, "http://localhost");
    if (url.pathname === "/") {
      res.setHeader("Content-Type", "text/html; charset=utf-8");
      res.end(`<!doctype html><meta charset="utf-8"><link rel="stylesheet" href="/style.css">
        <body class="theme-B">
        <section class="table-panel ai-chat" style="flex:none;width:560px;height:230px;min-height:0;margin:30px">
          <div class="table-head"><h2>AI_chat</h2></div>
          <div class="chat-body" style="min-height:0">
            <nav class="chat-side" id="ai-chat-side" data-resizable-side>${items}</nav>
            <div class="table-wrap chat-wrap"><div class="table-scroll chat-log"></div></div>
          </div>
        </section>
        <script type="module">import {setupSideResize} from "/interaction.js"; setupSideResize(); setupSideResize(); window.ready=true;</script>`);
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
    const page = await browser.newPage({ viewport: { width: 800, height: 420 } });
    const errors = [];
    page.on("pageerror", (error) => errors.push(error.message));
    await page.goto(`http://127.0.0.1:${server.address().port}`);
    await page.waitForFunction(() => window.ready);

    const layout = await page.evaluate(() => {
      const side = document.querySelector(".chat-side");
      const squeezed = [...side.querySelectorAll(".chat-item")].filter((el) => el.scrollHeight > el.clientHeight + 1).length;
      return { squeezed, scrollable: side.scrollHeight > side.clientHeight, splitters: document.querySelectorAll(".side-splitter").length };
    });
    assert.equal(layout.squeezed, 0, "矮窗口里侧边栏的对话项不能被压扁");
    assert.ok(layout.scrollable, "放不下时侧边栏应该滚动");
    assert.equal(layout.splitters, 1, "拖动条只装一次");

    const width = () => page.evaluate(() => document.querySelector(".chat-side").getBoundingClientRect().width);
    const before = await width();
    const bar = await page.locator(".side-splitter").boundingBox();
    await page.mouse.move(bar.x + bar.width / 2, bar.y + bar.height / 2);
    await page.mouse.down();
    await page.mouse.move(bar.x + bar.width / 2 + 90, bar.y + bar.height / 2, { steps: 5 });
    await page.mouse.up();
    const dragged = await width();
    assert.ok(Math.abs(dragged - (before + 90)) <= 2, `拖动后宽度应加 90：${before} → ${dragged}`);

    await page.reload();
    await page.waitForFunction(() => window.ready);
    assert.ok(Math.abs((await width()) - dragged) <= 1, "刷新后应记住拖出来的宽度");

    await page.locator(".side-splitter").dblclick();
    assert.ok(Math.abs((await width()) - before) <= 1, "双击恢复默认宽度");

    await page.locator(".side-splitter").focus();
    await page.keyboard.press("ArrowRight");
    assert.ok(Math.abs((await width()) - (before + 16)) <= 1, "方向键微调宽度");
    assert.deepEqual(errors, []);
    console.log(JSON.stringify({ result: "PASS", before, dragged }));
  } finally {
    await browser.close();
    server.close();
  }
})().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
