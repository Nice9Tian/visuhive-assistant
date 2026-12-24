// 「Agent 的计划」的「执行」列：平时显示后台给的文字描述（不显示表达式原文），点编辑才显示原文；
// 保存只发改了的字段，后台的提示（方法尚未提供）弹出来；新建计划走 ai_schedule_create。
const assert = require("node:assert/strict");
const fs = require("node:fs/promises");
const { createServer } = require("node:http");
const path = require("node:path");
const { chromium } = require("../../web/testing_browser.cjs");

const ROOT = __dirname;
const WEB = path.resolve(ROOT, "../../web");
const TASKS = [
  { id: "t1", trigger: "time", at: "2026-09-22 18:30", repeat: "daily", every_minutes: 0, process: "", message: "",
    chat: "c1", chat_title: "对话一", status: "pending", runs: 1, last_run: "2026-09-21 18:30", builtin: "",
    expression: 'try(YouTubeMusic.play()); Speaker.say(text="开始播放")', wake_on_failure: false,
    description: "YouTubeMusic.play()（尚未提供）（失败就跳过），然后念出「开始播放」",
    last_result: { ok: true, error: "", durationMs: 12, at: "2026-09-21 18:30:00",
      steps: [{ call: "YouTubeMusic.play()", ok: false, skipped: true, error: "没有组件 YouTubeMusic" },
        { call: 'Speaker.say(text="开始播放")', ok: true, skipped: false, result: "已念出" }] } },
  { id: "t2", trigger: "startup", at: "", repeat: "event", every_minutes: 0, process: "", message: "读取开机记忆",
    chat: "c1", chat_title: "对话一", status: "pending", runs: 0, last_run: "", builtin: "startup",
    expression: "", wake_on_failure: false, description: "", last_result: null },
  { id: "t3", trigger: "time", at: "2026-09-20 08:00", repeat: "once", every_minutes: 0, process: "", message: "",
    chat: "c1", chat_title: "对话一", status: "done", runs: 1, last_run: "2026-09-20 08:00", builtin: "",
    expression: "Music.toggle()", wake_on_failure: true, description: "切换音乐播放 / 暂停",
    last_result: { ok: false, error: "第 1 句 Music.toggle() 出错：QQ 音乐打不开", durationMs: 5, at: "2026-09-20 08:00:01", steps: [] } },
];

const API = `
  const listeners = {};
  window.calls = [];
  window.emit = (name, data) => (listeners[name] || []).forEach((fn) => fn(data));
  export const on = (name, fn) => ((listeners[name] ||= []).push(fn));
  export async function call(name, args = {}) {
    window.calls.push({ name, args });
    if (name === "ui_settings_get") return { notebook_view: "schedule" };
    if (name === "notebook_items") return { items: [{ id: "table", kind: "sheet", title: "表格" }] };
    if (name === "ai_schedule_list") return { tasks: ${JSON.stringify(TASKS)} };
    if (name === "ai_schedule_update") return { id: args.id, warnings: ["Lamp.on 现在还没有"] };
    if (name === "ai_schedule_create") return { id: "new", warnings: [] };
    return {};
  }
`;
const UI = `
  export const $ = (selector) => document.querySelector(selector);
  export async function run(_button, work) { try { return await work(); } catch (e) { (window.errors ||= []).push(e.message); } }
  export async function promptText() { return null; }
  export async function confirmText() { return false; }
  export function showMessage() {}
  export function toast(message) { (window.toasts ||= []).push(message); }
`;
const PERMISSIONS = `
  export const snapshot = () => ({ folders: {} });
  export const subscribe = () => () => {};
  export async function setFolder() {}
`;

const server = createServer(async (req, res) => {
  try {
    const url = new URL(req.url, "http://localhost");
    if (url.pathname === "/") {
      const panel = await fs.readFile(path.join(ROOT, "panel.html"), "utf8");
      res.setHeader("Content-Type", "text/html; charset=utf-8");
      res.end(`<!doctype html><meta charset="utf-8"><link rel="stylesheet" href="/style.css">
        <style>.notebook{position:absolute;left:10px;top:10px;width:1100px;height:680px;box-sizing:border-box}</style>
        ${panel}<script type="module">
          import { init } from "/table-ui.js";
          await init(); window.ready = true;
        </script>`);
      return;
    }
    if (url.pathname.startsWith("/theme/")) {
      res.setHeader("Content-Type", "text/css; charset=utf-8");
      return res.end(await fs.readFile(path.join(WEB, "..", url.pathname.slice(1))));
    }
    if (url.pathname === "/style.css") {
      res.setHeader("Content-Type", "text/css; charset=utf-8");
      return res.end(await fs.readFile(path.join(WEB, "style.css")));
    }
    res.setHeader("Content-Type", "text/javascript; charset=utf-8");
    if (url.pathname === "/api.js") return res.end(API);
    if (url.pathname === "/ui.js") return res.end(UI);
    // ui.js 收到 Agent 滚行 / 选中时会展开收起的记事本；这里只需要这两个函数
    if (url.pathname === "/layout.js") return res.end("export const isFolded = () => false; export function setFolded() {}");
    if (url.pathname === "/permissions.js") return res.end(PERMISSIONS);
    if (url.pathname.startsWith("/vendor/")) {
      const target = path.resolve(WEB, url.pathname.slice(1));
      if (!target.startsWith(path.join(WEB, "vendor") + path.sep)) { res.writeHead(404); return res.end("not found"); }
      const ext = path.extname(target).toLowerCase();
      res.setHeader("Content-Type", ext === ".css" ? "text/css; charset=utf-8" : ext === ".woff2" ? "font/woff2" : "text/javascript; charset=utf-8");
      return res.end(await fs.readFile(target));
    }
    if (url.pathname === "/markdown.js") return res.end(await fs.readFile(path.join(WEB, "markdown.js")));
    if (url.pathname === "/table-ui.js") return res.end(await fs.readFile(path.join(ROOT, "ui.js")));
    res.writeHead(404); res.end("not found");
  } catch (error) {
    res.writeHead(500); res.end(String(error));
  }
});

(async () => {
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const browser = await chromium.launch({ headless: true, channel: "msedge" });
  try {
    const page = await browser.newPage({ viewport: { width: 1200, height: 760 } });
    const errors = [];
    page.on("pageerror", (error) => errors.push(error.message));
    await page.goto(`http://127.0.0.1:${server.address().port}`);
    await page.waitForFunction(() => window.ready);
    await page.waitForFunction(() => document.querySelector('#schedule-table tr[data-task="t1"]'));

    const table = await page.evaluate(() => ({
      head: [...document.querySelectorAll("#schedule-table thead th")].map((th) => th.textContent),
      rows: Object.fromEntries([...document.querySelectorAll("#schedule-table tbody tr[data-task]")].map((tr) => [
        tr.dataset.task, {
          desc: tr.querySelector(".schedule-desc")?.textContent || "",
          last: tr.querySelector(".schedule-last")?.textContent || "",
          lastError: !!tr.querySelector(".schedule-last.is-error"),
          exec: tr.querySelector(".schedule-exec").textContent,
        }])),
      editorHidden: document.querySelector("#schedule-editor").hidden,
      visibleView: [...document.querySelectorAll(".notebook-main > .table-wrap")].find((el) => !el.hidden)?.dataset.view,
    }));
    assert.equal(table.visibleView, "schedule");
    assert.deepEqual(table.head, ["触发", "重复", "内容", "执行", "对话", "状态", ""], "计划表多了「执行」列");
    assert.equal(table.rows.t1.desc, "YouTubeMusic.play()（尚未提供）（失败就跳过），然后念出「开始播放」",
      "平时显示后台给的文字描述");
    assert.ok(!table.rows.t1.exec.includes('Speaker.say(text="开始播放")'), "平时不显示表达式原文");
    assert.match(table.rows.t1.last, /上次 2026-09-21 18:30:00：完成（12 ms，跳过 1 句）/, "上次结果在描述下面");
    assert.equal(table.rows.t2.exec, "—", "没有表达式的旧计划照旧");
    assert.equal(table.rows.t3.desc, "切换音乐播放 / 暂停");
    assert.ok(table.rows.t3.lastError, "上次出错标红");
    assert.match(table.rows.t3.last, /QQ 音乐打不开/);
    assert.equal(table.editorHidden, true);

    // 点编辑：编辑框里才出现表达式原文
    await page.locator('#schedule-table tr[data-task="t1"] button', { hasText: "编辑" }).click();
    const editor = await page.evaluate(() => {
      const form = document.querySelector("#schedule-editor");
      return { hidden: form.hidden, expression: form.elements.expression.value, trigger: form.elements.trigger.value,
        repeat: form.elements.repeat.value, at: form.elements.at.value,
        atHidden: form.querySelector('[data-field="at"]').hidden, processHidden: form.querySelector('[data-field="process"]').hidden };
    });
    assert.deepEqual(editor, { hidden: false, expression: 'try(YouTubeMusic.play()); Speaker.say(text="开始播放")',
      trigger: "time", repeat: "daily", at: "2026-09-22 18:30", atHidden: false, processHidden: true });

    await page.fill('#schedule-editor textarea[name="expression"]', "Lamp.on(level=3)");
    await page.click('#schedule-editor button[type="submit"]');
    await page.waitForFunction(() => document.querySelector("#schedule-editor").hidden);
    let calls = await page.evaluate(() => window.calls.filter((c) => c.name.startsWith("ai_schedule_") && c.name !== "ai_schedule_list"));
    assert.deepEqual(calls, [{ name: "ai_schedule_update", args: { id: "t1", expression: "Lamp.on(level=3)" } }],
      "只发改了的字段");
    assert.deepEqual(await page.evaluate(() => window.toasts), ["Lamp.on 现在还没有"], "尚未提供的方法给提示");

    // 事件任务的编辑：没有时间框，重复只有一次 / 每次事件
    await page.locator('#schedule-table tr[data-task="t2"] button', { hasText: "编辑" }).click();
    const eventEditor = await page.evaluate(() => {
      const form = document.querySelector("#schedule-editor");
      return { atHidden: form.querySelector('[data-field="at"]').hidden,
        repeats: [...form.elements.repeat.options].map((o) => o.value), expression: form.elements.expression.value };
    });
    assert.deepEqual(eventEditor, { atHidden: true, repeats: ["once", "event"], expression: "" });
    await page.click("#schedule-cancel");

    // 新建计划
    await page.click("#schedule-new");
    await page.fill('#schedule-editor input[name="at"]', "18:30");
    await page.selectOption('#schedule-editor select[name="repeat"]', "daily");
    await page.fill('#schedule-editor textarea[name="expression"]', "Music.toggle()");
    await page.click('#schedule-editor button[type="submit"]');
    await page.waitForFunction(() => document.querySelector("#schedule-editor").hidden);
    calls = await page.evaluate(() => window.calls.filter((c) => c.name === "ai_schedule_create"));
    assert.deepEqual(calls, [{ name: "ai_schedule_create", args: { trigger: "time", repeat: "daily", message: "",
      expression: "Music.toggle()", wake_on_failure: false, at: "18:30" } }]);

    // 后台推送新列表后重绘，描述仍来自后台
    await page.evaluate((tasks) => window.emit("ai_schedule", { tasks: [{ ...tasks[0], description: "把灯调到 3 档",
      expression: "Lamp.on(level=3)", last_result: null }] }), TASKS);
    const redrawn = await page.evaluate(() => document.querySelector('#schedule-table tr[data-task="t1"] .schedule-exec').textContent);
    assert.equal(redrawn, "把灯调到 3 档");

    // 窄面板：内容列不能被其它不换行的列挤成一字一行（整张表横向滚动）
    await page.setViewportSize({ width: 560, height: 760 });
    const longMessage = "读取 Agent 记忆《开机启动任务》的完整正文，并按其中要求执行。";
    await page.evaluate(({ tasks, message }) => window.emit("ai_schedule", { tasks: tasks.map((task) => ({
      ...task, message, chat_title: "一个名字特别长特别长特别长特别长的对话标题" })) }), { tasks: TASKS, message: longMessage });
    const narrow = await page.evaluate(() => {
      const cell = document.querySelector('#schedule-table tr[data-task="t2"] td:nth-child(3)');
      const chat = document.querySelector('#schedule-table tr[data-task="t2"] td:nth-child(5)');
      return { width: cell.getBoundingClientRect().width, height: cell.getBoundingClientRect().height,
        chatWidth: chat.getBoundingClientRect().width, chatTitle: chat.title };
    });
    assert.ok(narrow.width >= 230, `内容列至少留出一段文字的宽度，实际 ${narrow.width}px`);
    assert.ok(narrow.height < 120, `内容不会一字一行，实际高 ${narrow.height}px`);
    assert.ok(narrow.chatWidth <= 170, `过长的对话标题截断，实际 ${narrow.chatWidth}px`);
    assert.equal(narrow.chatTitle, "一个名字特别长特别长特别长特别长的对话标题", "悬停能看到完整标题");
    assert.deepEqual(await page.evaluate(() => window.errors || []), []);
    assert.deepEqual(errors, []);
    console.log(JSON.stringify({ result: "PASS", checks: ["exec column shows description", "last result", "edit shows raw",
      "update sends diff", "warnings toast", "event editor", "create", "redraw from event"] }));
  } finally {
    await browser.close();
    server.close();
  }
})().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
