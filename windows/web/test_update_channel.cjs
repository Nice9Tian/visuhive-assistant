// 设置里的「更新通道」：用真实的 web/style.css（连同主题）、从 web/index.html 读出的设置对话框和真实的 web/update_channel.js，
// mock window.__TAURI__ 检查：壳有命令时这一行显示、当前通道高亮、点另一个调 set_update_channel 并切高亮、未选中的发灰；
// 设置失败时高亮不变、弹提示；没有 __TAURI__、update_channel_get 抛错（老壳）或返回怪值时整行藏着、不报错。
// 设了环境变量 UPDATE_CHANNEL_SHOTS（目录）时，把选中 beta 的设置对话框截图存进去。
const assert = require("node:assert/strict");
const fs = require("node:fs/promises");
const { createServer } = require("node:http");
const path = require("node:path");
const { chromium } = require("./testing_browser.cjs");

const root = path.join(__dirname, "..");
const TYPES = { ".css": "text/css", ".js": "text/javascript", ".html": "text/html; charset=utf-8" };

// 各场景的 __TAURI__：mode 取 release / beta / old-shell / no-tauri / weird / set-fails
function tauriMock(mode) {
  if (mode === "no-tauri") return "";
  return `<script>
    window.nativeCalls = [];
    const mode = ${JSON.stringify(mode)};
    let channel = mode === "beta" ? "beta" : "release";
    window.__TAURI__ = { core: { invoke: (name, args) => {
      window.nativeCalls.push(args === undefined ? { name } : { name, args });
      if (name === "update_channel_get") {
        if (mode === "old-shell") return Promise.reject("Command update_channel_get not found");
        if (mode === "weird") return Promise.resolve(null);
        return Promise.resolve(channel);
      }
      if (name === "set_update_channel") {
        if (mode === "set-fails") return Promise.reject("写入更新通道失败：拒绝访问");
        channel = args.channel;
        return Promise.resolve(null);
      }
      return Promise.reject("unexpected " + name);
    } } };
  </script>`;
}

async function pageHtml(mode, theme) {
  const index = await fs.readFile(path.join(root, "web", "index.html"), "utf8");
  const settings = index.match(/<dialog id="settings-dialog"[\s\S]*?<\/dialog>/)[0];
  return `<!doctype html><meta charset="utf-8"><link rel="stylesheet" href="/web/style.css">
    <style>html, body { background: #555; }</style>
    <body class="theme-${theme}">
    ${settings}
    <div id="toasts"></div>
    ${tauriMock(mode)}
    <script type="module">
      import * as updateChannel from "/web/update_channel.js";
      document.querySelector("#settings-dialog").showModal();
      window.shown = await updateChannel.setup();
      window.ready = true;
    </script>`;
}

const server = createServer(async (req, res) => {
  try {
    const url = new URL(req.url, "http://localhost");
    if (url.pathname === "/favicon.ico") { res.writeHead(204); res.end(); return; }
    if (url.pathname === "/") {
      res.setHeader("Content-Type", TYPES[".html"]);
      res.end(await pageHtml(url.searchParams.get("mode"), url.searchParams.get("theme") || "B"));
      return;
    }
    const file = path.join(root, url.pathname.slice(1));
    if (!file.startsWith(root)) throw new Error("outside root");
    res.setHeader("Content-Type", TYPES[path.extname(file)] || "application/octet-stream");
    res.end(await fs.readFile(file));
  } catch (error) {
    res.writeHead(500);
    res.end(String(error));
  }
});

const shots = process.env.UPDATE_CHANNEL_SHOTS || "";

async function open(browser, port, mode, theme = "B") {
  const page = await browser.newPage({ viewport: { width: 760, height: 620 } });
  const errors = [];
  page.on("pageerror", (error) => errors.push(error.message));
  page.on("console", (msg) => { if (msg.type() === "error") errors.push(msg.text()); });
  page.on("response", (r) => { if (r.status() >= 400) errors.push(`${r.status()} ${r.url()}`); });
  page.on("requestfailed", (r) => errors.push(`failed ${r.url()}`));
  await page.goto(`http://127.0.0.1:${port}/?mode=${mode}&theme=${theme}`);
  await page.waitForFunction(() => window.ready === true);
  return { page, errors };
}

async function rowState(page) {
  return page.evaluate(() => {
    const vis = (el) => !!el && getComputedStyle(el).display !== "none" && el.getBoundingClientRect().height > 0;
    // 主题变量 --muted 解析成实际颜色，和按钮文字颜色比
    const probe = document.createElement("span");
    probe.style.color = "var(--muted)";
    document.querySelector("#settings-dialog").append(probe);
    const mutedColor = getComputedStyle(probe).color;
    probe.remove();
    const buttons = [...document.querySelectorAll("#settings-update-channel button")].map((b) => {
      const s = getComputedStyle(b);
      return { channel: b.dataset.channel, text: b.textContent.trim(), active: b.classList.contains("is-active"),
        pressed: b.getAttribute("aria-pressed"), color: s.color, opacity: Number(s.opacity), disabled: b.disabled };
    });
    return {
      shown: window.shown,
      labelVisible: vis(document.querySelector("#settings-update-channel-label")),
      boxVisible: vis(document.querySelector("#settings-update-channel-box")),
      hint: document.querySelector("#settings-update-channel-box .hint")?.textContent.trim(),
      toasts: [...document.querySelectorAll("#toasts .toast")].map((t) => t.textContent),
      calls: window.nativeCalls || null, mutedColor, buttons,
    };
  });
}

const activeIs = (channel) => (ch) =>
  document.querySelector(`#settings-update-channel button[data-channel="${ch}"]`).classList.contains("is-active");

(async () => {
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = server.address().port;
  const browser = await chromium.launch({ channel: "msedge", headless: true });
  let passed = 0;
  try {
    for (const theme of ["B", "C"]) {
      // (a) 壳返回 release：这一行可见、release 高亮；点 beta → set_update_channel 收到 { channel: "beta" }，beta 高亮、release 发灰
      const { page, errors } = await open(browser, port, "release", theme);
      let s = await rowState(page);
      assert.equal(s.shown, true);
      assert.ok(s.labelVisible && s.boxVisible, "壳有命令时这一行要显示");
      assert.equal(s.hint, "release：只有验证过的功能。beta：主分支最新代码，可能有没测好的功能。切换后重启 WinAuto 生效。");
      assert.deepEqual(s.buttons.map((b) => b.text), ["release", "beta"]);
      assert.deepEqual(s.buttons.map((b) => b.active), [true, false], "当前 release 高亮");
      assert.equal(s.buttons[1].color, s.mutedColor, "未选中的 beta 用 --muted 发灰");
      assert.ok(s.buttons[1].opacity < 1 && !s.buttons[1].disabled, "未选中的发灰但不是 disabled，仍可点");
      assert.notEqual(s.buttons[0].color, s.mutedColor, "选中的不发灰");
      assert.equal(s.buttons[0].opacity, 1);
      assert.deepEqual(s.calls, [{ name: "update_channel_get" }], "打开时只查询、不写");

      await page.click('#settings-update-channel button[data-channel="beta"]');
      await page.waitForFunction(activeIs(), "beta");
      await page.mouse.move(5, 5); // 移开鼠标，截图和颜色不受 hover 影响
      await page.waitForTimeout(250); // 等按钮的过渡动画走完
      s = await rowState(page);
      assert.deepEqual(s.calls.at(-1), { name: "set_update_channel", args: { channel: "beta" } });
      assert.deepEqual(s.buttons.map((b) => b.active), [false, true], "点 beta 后 beta 高亮");
      assert.deepEqual(s.buttons.map((b) => b.pressed), ["false", "true"]);
      assert.equal(s.buttons[0].color, s.mutedColor, "release 变成发灰");
      assert.ok(s.buttons[0].opacity < 1);
      assert.notEqual(s.buttons[1].color, s.mutedColor);
      assert.deepEqual(s.toasts, [], "成功时不弹提示");
      if (shots) {
        await fs.mkdir(shots, { recursive: true });
        await page.locator("#settings-dialog").screenshot({ path: path.join(shots, `settings-beta-theme-${theme}.png`) });
      }
      // 再点已选中的 beta 不重复写
      const before = s.calls.length;
      await page.click('#settings-update-channel button[data-channel="beta"]');
      await page.waitForTimeout(100);
      assert.equal((await rowState(page)).calls.length, before, "点已选中的不再调壳");
      // 点回 release
      await page.click('#settings-update-channel button[data-channel="release"]');
      await page.waitForFunction(activeIs(), "release");
      s = await rowState(page);
      assert.deepEqual(s.calls.at(-1), { name: "set_update_channel", args: { channel: "release" } });
      assert.deepEqual(s.buttons.map((b) => b.active), [true, false]);
      assert.deepEqual(errors, []);
      await page.close();
      passed++;
      console.log(`ok (a) 主题 ${theme}：显示、release 高亮、点 beta 切换并写入、beta 高亮 release 发灰、点回 release`);
    }

    // 壳里已选 beta：beta 高亮
    {
      const { page, errors } = await open(browser, port, "beta");
      const s = await rowState(page);
      assert.ok(s.labelVisible && s.boxVisible);
      assert.deepEqual(s.buttons.map((b) => b.active), [false, true]);
      assert.deepEqual(errors, []);
      await page.close();
      passed++;
      console.log("ok 壳里已选 beta：beta 高亮");
    }

    // 写入失败：高亮不变，弹提示
    {
      const { page, errors } = await open(browser, port, "set-fails");
      await page.click('#settings-update-channel button[data-channel="beta"]');
      await page.waitForFunction(() => document.querySelectorAll("#toasts .toast").length > 0);
      const s = await rowState(page);
      assert.deepEqual(s.buttons.map((b) => b.active), [true, false], "失败时仍是 release 高亮");
      assert.match(s.toasts[0], /^切换更新通道失败：写入更新通道失败：拒绝访问/);
      assert.deepEqual(errors, []);
      await page.close();
      passed++;
      console.log("ok 写入失败：高亮不变、弹提示");
    }

    // (b) 没有 __TAURI__、老壳（update_channel_get 抛错）、返回怪值：整行隐藏、无报错
    for (const mode of ["no-tauri", "old-shell", "weird"]) {
      const { page, errors } = await open(browser, port, mode);
      const s = await rowState(page);
      assert.equal(s.shown, false, mode);
      assert.ok(!s.labelVisible && !s.boxVisible, `${mode}：这一行要整行隐藏`);
      assert.deepEqual(s.toasts, [], `${mode}：不弹提示`);
      assert.deepEqual(errors, [], `${mode}：不报错`);
      if (mode !== "no-tauri") assert.deepEqual(s.calls, [{ name: "update_channel_get" }], `${mode}：只试查询一次`);
      await page.close();
      passed++;
      console.log(`ok (b) ${mode}：整行隐藏、无报错`);
    }
  } finally {
    await browser.close();
    server.close();
  }
  console.log(`test_update_channel: ${passed} 组通过`);
})().catch((error) => {
  console.error(error);
  process.exitCode = 1;
  server.close();
});
