// 活动监控面板浏览器测试：验证对话框渲染、开关切换、暂缓按钮、立即检查、打开助手对话、窄窗口排版与 dispose 幂等。
const assert = require("node:assert/strict");
const fs = require("node:fs/promises");
const path = require("node:path");
const { createServer } = require("node:http");
const { chromium } = require("../../web/testing_browser.cjs");

const here = __dirname;
const root = path.resolve(here, "../..");
const sse = [];
const calls = [];
const push = (event, data) => {
  for (const res of sse) res.write(`data: ${JSON.stringify({ event, data })}\n\n`);
};

let settings = { collectionEnabled: true, assistantEnabled: true, defaultCheckMinutes: 40 };
let board = { content: "- [10:00] 连续写代码 45 分钟，用户选择 30 分钟后再提醒", updated_at: 1760000400 };
let snoozed = false;
let snoozeUntil = "";

function makeStatus() {
  return {
    mode: "normal",
    collectionEnabled: settings.collectionEnabled,
    monitoring: settings.collectionEnabled,
    win32Supported: false,
    currentApp: { process: "Code.exe", title: "Win_Auto - main.py", startedAt: "2026-12-10T10:15:00", durationSeconds: 1800 },
    activeStreakSeconds: 2700,
    todayActiveSeconds: 7200,
    todayGameSeconds: 1800,
    todayGameSessions: [{ start: "2026-12-10T09:00:00", end: "2026-12-10T09:30:00", durationSeconds: 1800, active: false }],
    assistant: {
      enabled: settings.assistantEnabled,
      chatId: "activity_assistant",
      chatTitle: "时间与活动助手",
      defaultCheckMinutes: settings.defaultCheckMinutes,
      snoozed,
      snoozeUntil,
      snoozeReason: snoozed ? "用户从活动监控面板暂缓" : "",
      nextCheckAt: "2026-12-10 11:00",
    },
  };
}

function makeSummary() {
  return {
    status: makeStatus(),
    top: {
      minutes: 60,
      totalActiveSeconds: 3000,
      apps: [
        { process: "Code.exe", seconds: 2400, titles: [{ title: "Win_Auto - main.py", seconds: 2400 }] },
        { process: "chrome.exe", seconds: 600, titles: [{ title: "Docs", seconds: 600 }] },
      ],
    },
    timeline: { minutes: 60, bucketMinutes: 10, buckets: [] },
    board,
    notes: [],
    settings,
  };
}

function respond(cmd, args) {
  calls.push({ cmd, args });
  if (cmd === "activity_summary") return makeSummary();
  if (cmd === "activity_status") return makeStatus();
  if (cmd === "activity_settings_set") {
    if (args.collection_enabled != null) settings.collectionEnabled = Boolean(args.collection_enabled);
    if (args.assistant_enabled != null) settings.assistantEnabled = Boolean(args.assistant_enabled);
    if (args.default_check_minutes != null) settings.defaultCheckMinutes = Number(args.default_check_minutes);
    setTimeout(() => push("activity_monitor", makeStatus()), 10);
    return settings;
  }
  if (cmd === "activity_snooze") {
    snoozed = true;
    snoozeUntil = "2026-12-10T11:30:00";
    board = { content: `${board.content}\n- [11:00] 暂缓提醒 ${args.minutes} 分钟`, updated_at: 1760004000 };
    setTimeout(() => push("activity_monitor_board", board), 10);
    return { snoozed: true, minutes: args.minutes, until: snoozeUntil };
  }
  if (cmd === "activity_assistant_check_now") return { triggered: true, chatId: "activity_assistant" };
  if (cmd === "activity_assistant_open_chat") return { id: "activity_assistant", opened: true };
  throw new Error(`unknown ${cmd}`);
}

const server = createServer(async (req, res) => {
  try {
    const url = new URL(req.url, "http://localhost");
    if (url.pathname === "/api/events") {
      res.writeHead(200, { "Content-Type": "text/event-stream" });
      res.write(": open\n\n");
      sse.push(res);
      req.on("close", () => sse.splice(sse.indexOf(res), 1));
      return;
    }
    if (url.pathname === "/api/call") {
      let body = "";
      for await (const chunk of req) body += chunk;
      const { cmd, args = {} } = JSON.parse(body);
      res.setHeader("Content-Type", "application/json");
      try { res.end(JSON.stringify({ ok: true, result: respond(cmd, args) })); }
      catch (error) { res.end(JSON.stringify({ ok: false, error: error.message })); }
      return;
    }
    if (url.pathname === "/") {
      const dialog = await fs.readFile(path.join(here, "dialog.html"), "utf8");
      res.setHeader("Content-Type", "text/html; charset=utf-8");
      res.end(`<!doctype html><html lang="zh-CN"><meta charset="utf-8">
        <link rel="stylesheet" href="/style.css">
        <link rel="stylesheet" href="/ext/activity_monitor/style.css">
        <body class="theme-B">
        <header class="topbar"><h1>WinAuto</h1><div id="topbar-chips"></div></header>
        <div id="toasts"></div>
        <div id="extension-dialogs">${dialog}</div>
        <script type="module">
          import * as am from "/ext/activity_monitor/ui.js";
          am.init();
          window.am = am;
          window.ready = true;
        </script>`);
      return;
    }
    const rel = url.pathname.startsWith("/ext/activity_monitor/")
      ? `extension/activity_monitor/${url.pathname.slice(22)}`
      : url.pathname.startsWith("/theme/") ? url.pathname.slice(1) : `web/${url.pathname.slice(1)}`;
    const file = path.resolve(root, rel);
    if (!file.startsWith(root + path.sep)) { res.writeHead(403); res.end(); return; }
    res.setHeader("Content-Type", file.endsWith(".css") ? "text/css" : "text/javascript");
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
    const page = await browser.newPage({ viewport: { width: 1100, height: 900 } });
    const errors = [];
    page.on("pageerror", (error) => errors.push(error.message));
    await page.goto(`http://127.0.0.1:${server.address().port}`);
    await page.waitForFunction(() => window.ready);

    const dialog = page.locator("#activity-monitor-dialog");
    await page.evaluate(() => window.am.open());
    await page.waitForFunction(() => document.querySelector("[data-am-current-app]").textContent.includes("Code.exe"));

    // 状态、排行、游戏时段与 Board 预览渲染正确
    assert.equal(await dialog.locator("[data-am-mode]").textContent(), "正常模式");
    assert.match(await dialog.locator("[data-am-streak]").textContent(), /45 分钟/);
    assert.match(await dialog.locator("[data-am-current-app]").textContent(), /Code\.exe — Win_Auto - main\.py/);
    assert.equal(await dialog.locator("[data-am-top-list] .am-item").count(), 2);
    assert.equal(await dialog.locator("[data-am-game-list] .am-item").count(), 1);
    assert.match(await dialog.locator("[data-am-board]").textContent(), /连续写代码 45 分钟/);

    // 开关切换
    await dialog.locator("[data-am-collection]").uncheck();
    await page.waitForTimeout(80);
    assert.ok(calls.some((c) => c.cmd === "activity_settings_set" && c.args.collection_enabled === false));

    await dialog.locator("[data-am-assistant]").uncheck();
    await page.waitForTimeout(80);
    assert.ok(calls.some((c) => c.cmd === "activity_settings_set" && c.args.assistant_enabled === false));

    // 暂缓 30 分钟
    await dialog.locator('[data-am-snooze="30"]').click();
    await page.waitForFunction(() => document.querySelector("[data-am-board]").textContent.includes("暂缓提醒 30 分钟"));
    assert.ok(calls.some((c) => c.cmd === "activity_snooze" && c.args.minutes === 30));

    // 立即检查
    await dialog.locator("[data-am-check-now]").click();
    await page.waitForTimeout(50);
    assert.ok(calls.some((c) => c.cmd === "activity_assistant_check_now"));

    // 窄窗口不横向溢出
    await page.setViewportSize({ width: 420, height: 800 });
    assert.equal(await dialog.evaluate((el) => el.scrollWidth > el.clientWidth + 1), false);

    // 打开助手对话（关闭对话框）
    await dialog.locator("[data-am-open-chat]").click();
    await page.waitForTimeout(50);
    assert.ok(calls.some((c) => c.cmd === "activity_assistant_open_chat"));

    // dispose 幂等
    await page.evaluate(() => { window.am.dispose("extension-update"); window.am.dispose("extension-update"); });
    assert.deepEqual(errors, []);
    console.log(JSON.stringify({
      result: "PASS",
      checks: ["render", "toggles", "snooze", "check_now", "open_chat", "narrow_layout", "dispose_idempotent"],
    }));
  } finally {
    await browser.close();
    server.close();
  }
})().catch((error) => {
  console.error(error);
  server.close();
  process.exitCode = 1;
});
