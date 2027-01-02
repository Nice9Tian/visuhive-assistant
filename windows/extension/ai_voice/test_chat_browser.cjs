const assert = require("node:assert/strict");
const fs = require("node:fs/promises");
const { createServer } = require("node:http");
const path = require("node:path");
const { chromium } = require("../../web/testing_browser.cjs");

const ROOT = __dirname;
const WEB = path.resolve(ROOT, "../../web");

const API_STUB = `
  const listeners = {};
  window.apiCalls = [];
  window.stubMessages = [{ role: "assistant", text: "Alpha quote\\nSecond line", tools: [] }];
  window.emitBackendEvent = (name, payload) => (listeners[name] || []).forEach((fn) => fn(payload));
  export const on = (name, fn) => ((listeners[name] ||= []).push(fn));
  export async function call(name, args = {}) {
    window.apiCalls.push({ name, args });
    if (name === "ai_config_get") return { models: ["model-alpha", "model-beta"] };
    if (name === "ai_chat_history") return { chat: "chat-1", title: "测试对话", busy: false,
      messages: window.stubMessages };
    if (name === "ai_chat_list") return { current: "chat-1", chats: [{ id: "chat-1", title: "测试对话", updated: "2026-09-20 10:00:00", count: 1 }] };
    return {};
  }
`;

const UI_STUB = `
  export const $ = (selector) => document.querySelector(selector);
  export async function run(_button, work) { return await work(); }
  export async function promptText() { return null; }
  export function toast(message) { (window.toasts ||= []).push(message); }
`;

const MARKDOWN_STUB = `
  export function render(text) {
    const box = document.createElement("div"); box.textContent = text; return box.innerHTML.replace(/\\n/g, "<br>");
  }
`;

const LAYOUT_STUB = `
  window.navigations = [];
  export function navigateTo(id, behavior) { window.navigations.push({ id, behavior }); return true; }
`;

const server = createServer(async (req, res) => {
  try {
    const url = new URL(req.url, "http://localhost");
    if (url.pathname === "/") {
      res.setHeader("Content-Type", "text/html; charset=utf-8");
      res.end(`<!doctype html><meta charset="utf-8"><link rel="stylesheet" href="/style.css">
        <section class="table-panel ai-chat" data-widget-id="panel:ai_voice">
          <span id="ai-chat-title"></span><span id="ai-chat-status"></span>
          <button id="ai-chat-history"></button><button id="ai-chat-new"></button><button id="ai-chat-clear"></button>
          <nav id="ai-chat-side" hidden></nav><div id="ai-chat-log"></div>
          <div id="primary-composer" class="chat-composer" data-chat-composer></div>
        </section>
        <section class="notebook" data-widget-id="panel:table"><div id="notebook-composer" class="chat-composer" data-chat-composer></div></section>
        <menu id="ai-chat-menu" hidden><button data-action="rename"></button><button data-action="delete"></button></menu>
        <menu id="ai-chat-reply-menu" hidden><button data-action="reply">Reply</button></menu>
        <script type="module">import { init } from "/chat.js"; await init(); window.ready = true;</script>`);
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
    if (url.pathname === "/api.js") return res.end(API_STUB);
    if (url.pathname === "/ui.js") return res.end(UI_STUB);
    if (url.pathname === "/markdown.js") return res.end(MARKDOWN_STUB);
    if (url.pathname === "/layout.js") return res.end(LAYOUT_STUB);
    if (url.pathname === "/chat.js") return res.end(await fs.readFile(path.join(ROOT, "chat.js")));
    res.writeHead(404); res.end("not found");
  } catch (error) {
    res.writeHead(500); res.end(String(error));
  }
});

(async () => {
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const browser = await chromium.launch({ headless: true, channel: "msedge" });
  try {
    const page = await browser.newPage({ viewport: { width: 900, height: 640 } });
    const errors = [];
    page.on("pageerror", (error) => errors.push(error.message));
    await page.goto(`http://127.0.0.1:${server.address().port}`);
    await page.waitForFunction(() => window.ready);

    const modelState = await page.locator(".chat-model").evaluateAll((selects) => selects.map((select) => ({
      hidden: select.closest(".chat-model-wrap").hidden,
      options: [...select.options].map((option) => option.value),
    })));
    assert.equal(modelState.length, 2, "both AI_chat and notebook composers should receive the model chooser");
    for (const state of modelState) {
      assert.equal(state.hidden, false);
      assert.deepEqual(state.options, ["model-alpha", "model-beta"]);
    }

    await page.locator("#notebook-composer .chat-model").selectOption("model-beta");
    assert.equal(await page.locator("#primary-composer .chat-model").inputValue(), "model-beta",
      "the two composers should share one selected model for the current conversation");

    await page.evaluate(() => {
      const text = document.querySelector(".msg.assistant .md").firstChild;
      const range = document.createRange();
      range.setStart(text, 0); range.setEnd(text, 11);
      const selection = window.getSelection(); selection.removeAllRanges(); selection.addRange(range);
      document.querySelector("#ai-chat-log").dispatchEvent(new MouseEvent("contextmenu", {
        bubbles: true, cancelable: true, clientX: 80, clientY: 80,
      }));
    });
    assert.equal(await page.locator("#ai-chat-reply-menu").evaluate((menu) => menu.hidden), false,
      "right-clicking selected message text should open Reply");
    await page.locator("#ai-chat-reply-menu [data-action=reply]").click();
    const primary = page.locator("#primary-composer .chat-text");
    assert.equal(await primary.inputValue(), "> Alpha quote\n\n");
    assert.equal(await primary.evaluate((element) => document.activeElement === element), true,
      "Reply should return focus to the AI_chat composer");

    await primary.fill("");
    const boundary = await page.evaluate(() => {
      const md = document.querySelector(".msg.assistant .md");
      md.style.whiteSpace = "pre-wrap";
      const quote = (text) => {
        md.textContent = text;
        const range = document.createRange(); range.selectNodeContents(md);
        const selection = window.getSelection(); selection.removeAllRanges(); selection.addRange(range);
        document.querySelector("#ai-chat-log").dispatchEvent(new MouseEvent("contextmenu", {
          bubbles: true, cancelable: true, clientX: 80, clientY: 80,
        }));
        document.querySelector("#ai-chat-reply-menu [data-action=reply]").click();
        const value = document.querySelector("#primary-composer .chat-text").value;
        document.querySelector("#primary-composer .chat-text").value = "";
        return value;
      };
      const spaced = quote("  preserve\nline  ");
      const long = quote("长".repeat(4100));
      return { spaced, longLength: long.length, longTail: long.slice(-4) };
    });
    assert.equal(boundary.spaced, ">   preserve\n> line  \n\n", "Reply must preserve selected whitespace");
    assert.equal(boundary.longLength, 4104, "Reply must not silently truncate a long selection");
    assert.equal(boundary.longTail, "长长\n\n");

    // 左侧任务栏的「引用到 AI 对话」：插进看得见的输入框（AI_chat 优先），视口滚过去，preventDefault 表示收下
    const windowQuote = await page.evaluate(() => {
      const send = () => {
        const event = new CustomEvent("winauto-chat-quote", { cancelable: true, detail: { text: "窗口：记事本\n程序 notepad，hwnd 42，还没钉住" } });
        return !document.dispatchEvent(event);
      };
      const read = (id) => { const box = document.querySelector(`${id} .chat-text`); const value = box.value; box.value = ""; return value; };
      const primaryTaken = send();
      const primaryValue = read("#primary-composer");
      document.querySelector(".ai-chat").hidden = true;
      const notebookTaken = send();
      const notebookValue = read("#notebook-composer");
      document.querySelector(".notebook").hidden = true;
      const noneTaken = send();
      document.querySelector(".ai-chat").hidden = false;
      document.querySelector(".notebook").hidden = false;
      return { primaryTaken, primaryValue, notebookTaken, notebookValue, noneTaken, navigations: window.navigations.map((entry) => entry.id) };
    });
    assert.deepEqual(windowQuote, {
      primaryTaken: true, primaryValue: "> 窗口：记事本\n> 程序 notepad，hwnd 42，还没钉住\n\n",
      notebookTaken: true, notebookValue: "> 窗口：记事本\n> 程序 notepad，hwnd 42，还没钉住\n\n",
      noneTaken: false, navigations: ["panel:ai_voice", "panel:table"],
    }, "window quotes go to the visible composer and scroll to it");

    await primary.fill("> Alpha quote\n\nMy answer");
    await page.locator("#primary-composer .chat-send").click();
    await page.waitForFunction(() => window.apiCalls.some((entry) => entry.name === "ai_chat_send"));
    const sent = await page.evaluate(() => window.apiCalls.find((entry) => entry.name === "ai_chat_send"));
    assert.equal(sent.args.model, "model-beta");
    assert.equal(sent.args.text, "> Alpha quote\n\nMy answer");
    await page.setViewportSize({ width: 1100, height: 640 });
    await page.locator(".ai-chat").evaluate((panel) => { panel.style.width = "360px"; });
    const narrow = await page.locator("#primary-composer .chat-input").evaluate((input) => {
      const text = input.querySelector(".chat-text").getBoundingClientRect();
      const model = input.querySelector(".chat-model").getBoundingClientRect();
      const root = input.getBoundingClientRect();
      const composer = input.closest(".chat-composer").getBoundingClientRect();
      return { display: getComputedStyle(input).display, composerWidth: composer.width, textWidth: text.width, modelRight: model.right, rootRight: root.right,
        pageOverflow: document.documentElement.scrollWidth - document.documentElement.clientWidth };
    });
    assert.ok(narrow.textWidth >= 220, `narrow composer should keep a usable first-row editor: ${JSON.stringify(narrow)}`);
    assert.ok(narrow.modelRight <= narrow.rootRight + 1, `model chooser should remain inside the composer: ${JSON.stringify(narrow)}`);
    assert.ok(narrow.pageOverflow <= 1, `composer should not create page overflow: ${JSON.stringify(narrow)}`);

    // 当前正停留在同步主会话（ev.chat === chatId）时收到 reload 事件，前端必须立即重拉脱敏历史并替换 DOM；其他会话的 reload 不误刷当前页
    const reloadCheck = await page.evaluate(async () => {
      const beforeCalls = window.apiCalls.filter((c) => c.name === "ai_chat_history").length;
      window.stubMessages = [{ role: "assistant", text: "[保密回复：提供健康参考]", tools: [] }];
      window.emitBackendEvent("ai_chat", { type: "reload", chat: "other-chat" });
      await new Promise((r) => setTimeout(r, 30));
      const afterOtherCalls = window.apiCalls.filter((c) => c.name === "ai_chat_history").length;
      window.emitBackendEvent("ai_chat", { type: "reload", chat: "chat-1" });
      await new Promise((r) => setTimeout(r, 30));
      const afterSelfCalls = window.apiCalls.filter((c) => c.name === "ai_chat_history").length;
      const domText = document.querySelector(".msg.assistant .md")?.textContent || "";
      return { beforeCalls, afterOtherCalls, afterSelfCalls, domText };
    });
    assert.equal(reloadCheck.afterOtherCalls, reloadCheck.beforeCalls, "reload for another chat must not reload current chat");
    assert.equal(reloadCheck.afterSelfCalls, reloadCheck.beforeCalls + 1, "reload for active chatId must immediately reload history");
    assert.equal(reloadCheck.domText, "[保密回复：提供健康参考]", "DOM must immediately reflect redacted message");

    assert.deepEqual(errors, []);
    console.log(JSON.stringify({ result: "PASS", models: modelState[0].options, quoted: sent.args.text,
      selectedModel: sent.args.model, boundary, narrow }));
  } finally {
    await browser.close();
    server.close();
  }
})().catch((error) => {
  console.error(error);
  server.close();
  process.exitCode = 1;
});
