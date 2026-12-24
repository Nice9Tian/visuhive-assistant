const assert = require("node:assert/strict");
const fs = require("node:fs/promises");
const { createServer } = require("node:http");
const path = require("node:path");
const { chromium } = require("./testing_browser.cjs");

const server = createServer(async (req, res) => {
  try {
    const url = new URL(req.url, "http://localhost");
    if (url.pathname === "/") {
      res.setHeader("Content-Type", "text/html; charset=utf-8");
      res.end(`<!doctype html><meta charset="utf-8"><link rel="stylesheet" href="/style.css">
        <style>body{height:2200px;margin:0;padding-top:500px}textarea{display:block;width:300px;height:70px;margin:0 0 0 30px}</style>
        <textarea id="editor">${Array.from({ length: 40 }, (_, i) => `line ${i}`).join("\n")}</textarea>
        <section class="table-panel ai-chat" style="width:620px;margin:120px 0 0 30px">
          <div class="table-head"><h2>AI_chat <span id="ai-chat-title" class="muted">· short</span><span id="ai-chat-status" class="muted"></span></h2>
            <button class="small">对话历史</button><button class="small">新对话</button><button class="small">清空</button><button class="widget-fold">折叠</button>
          </div>
        </section>
        <div class="table-wrap" style="flex:none;width:420px;height:120px;min-height:120px;margin:80px 0 0 30px">
          <div class="table-scroll" id="table-scroll"><table><thead><tr><th>Header</th></tr></thead><tbody>
            ${Array.from({ length: 24 }, (_, i) => `<tr><td>row ${i} content</td></tr>`).join("")}
          </tbody></table></div>
        </div>
        <section class="group stick widget is-engaged has-window" id="engaged-plate" style="width:200px;height:80px;margin:40px;--hole-x:10px;--hole-y:30px;--hole-w:180px;--hole-h:40px"></section>
        <script type="module">import {setupScrollIsolation} from "/interaction.js"; import {subtract} from "/hittest.js"; window.subtract=subtract; setupScrollIsolation(); window.ready=true;</script>`);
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
    const page = await browser.newPage({ viewport: { width: 800, height: 500 } });
    const errors = [];
    page.on("pageerror", (error) => errors.push(error.message));
    await page.goto(`http://127.0.0.1:${server.address().port}`);
    await page.waitForFunction(() => window.ready);
    await page.evaluate(() => window.scrollTo(0, 420));
    const editor = page.locator("#editor");
    await editor.focus();
    const engagedShadow = await page.locator("#engaged-plate").evaluate((element) => getComputedStyle(element).boxShadow);
    assert.match(engagedShadow, /rgb\(231, 168, 106\) 0px 0px 0px 2px/, "点进去的贴住窗口底板要有一圈强调色描边");
    // 贴住的窗口在组件下面：底板玻璃层在内容区挖洞；点进去以后内容区不再上报为可点区域
    const hole = await page.locator("#engaged-plate").evaluate((element) => getComputedStyle(element, "::after").webkitMaskImage || getComputedStyle(element, "::after").maskImage);
    assert.ok(hole && hole !== "none", `内容区要挖掉玻璃层：${hole}`);
    assert.deepEqual(await page.evaluate(() => window.subtract([0, 0, 100, 100], [10, 20, 80, 60])),
      [[0, 0, 100, 20], [0, 80, 100, 20], [0, 20, 10, 60], [90, 20, 10, 60]], "分页减去内容区剩下上下左右四条");
    assert.deepEqual(await page.evaluate(() => window.subtract([0, 0, 100, 100], [200, 200, 10, 10])), [[0, 0, 100, 100]]);
    const focusShadow = await editor.evaluate((element) => getComputedStyle(element).boxShadow);
    assert.notEqual(focusShadow, "none", "focused multiline editor should keep an accent outline");

    const box = await editor.boundingBox();
    await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
    const pageBeforeInternal = await page.evaluate(() => window.scrollY);
    await page.mouse.wheel(0, 120);
    await page.waitForTimeout(50);
    const internalState = await editor.evaluate((element) => ({ top: element.scrollTop, height: element.clientHeight, scrollHeight: element.scrollHeight }));
    const internal = internalState.top;
    assert.ok(internal > 0, `wheel should still scroll the multiline editor itself: ${JSON.stringify(internalState)}`);
    assert.equal(await page.evaluate(() => window.scrollY), pageBeforeInternal, "internal scrolling should not move the desktop");

    await editor.evaluate((element) => { element.scrollTop = element.scrollHeight; });
    const pageBeforeBoundary = await page.evaluate(() => window.scrollY);
    await page.mouse.wheel(0, 500);
    await page.waitForTimeout(50);
    assert.equal(await page.evaluate(() => window.scrollY), pageBeforeBoundary, "wheel at the editor bottom must not pass through to the desktop");
    const shortButtons = await page.locator(".ai-chat .table-head button").evaluateAll((buttons) => buttons.map((button) => {
      const rect = button.getBoundingClientRect();
      return { x: rect.x, y: rect.y, width: rect.width, height: rect.height };
    }));
    await page.locator("#ai-chat-title").evaluate((title) => { title.textContent = `· ${"very long conversation title ".repeat(12)}`; });
    const longButtons = await page.locator(".ai-chat .table-head button").evaluateAll((buttons) => buttons.map((button) => {
      const rect = button.getBoundingClientRect();
      return { x: rect.x, y: rect.y, width: rect.width, height: rect.height };
    }));
    assert.deepEqual(longButtons, shortButtons, "changing the conversation title length must not move or wrap header controls");
    const stickyHeader = await page.evaluate(() => {
      const scroller = document.querySelector("#table-scroll");
      scroller.scrollIntoView({ block: "center" });
      scroller.scrollTop = 160;
      const th = scroller.querySelector("th");
      const header = th.getBoundingClientRect();
      const viewport = scroller.getBoundingClientRect();
      const topElement = document.elementFromPoint(header.left + header.width / 2, header.top + header.height / 2);
      return {
        headerTop: header.top,
        headerLeft: header.left,
        headerWidth: header.width,
        viewportTop: viewport.top,
        viewportBottom: viewport.bottom,
        viewportWidth: window.innerWidth,
        viewportHeight: window.innerHeight,
        pageY: window.scrollY,
        hit: topElement?.tagName,
        background: getComputedStyle(th).backgroundColor,
      };
    });
    assert.ok(Math.abs(stickyHeader.headerTop - stickyHeader.viewportTop) <= 5, `table header should remain pinned: ${JSON.stringify(stickyHeader)}`);
    assert.equal(stickyHeader.hit, "TH", `scrolled content must stay below the sticky header hit layer: ${JSON.stringify(stickyHeader)}`);
    assert.match(stickyHeader.background, /^rgb\(/, "sticky header background must be opaque");
    assert.deepEqual(errors, []);
    console.log(JSON.stringify({ result: "PASS", focusShadow, internalScrollTop: internal, desktopScrollY: pageBeforeBoundary }));
  } finally {
    await browser.close();
    server.close();
  }
})().catch((error) => {
  console.error(error);
  server.close();
  process.exitCode = 1;
});
