// AI 对话的界面：AI_chat 分页的聊天记录、左边的对话历史侧边栏，和页面上所有 [data-chat-composer] 输入框
// （AI_chat 分页里一个，AI 记事本底下一个）。两个输入框发的是同一个（当前）对话，回复都显示在 AI_chat 分页里。
//
// 对话历史：点「对话历史」拉出侧边栏，所有对话按时间排；点一个切过去接着聊（后台换当前对话，页面重新拉记录）；
// 双击改名、右键删除；「新对话」开一个新的。后台推 ai_chats 事件刷新列表；ai_chat 事件都带 chat（对话 id），
// 只画当前对话的。计划任务把对话叫醒时后台会先切到那个对话（switched 事件）。
//
// 附件：📎 选文件、在输入框里粘贴截图、把文件拖到输入框上（壳给路径，pages.js 转成 winauto-file-drop 事件）。
// 先传到后台（ai_attach_upload / ai_attach_path）拿到 id，发送时把 id 带上。

import { call, on } from "/api.js";
import { $, promptText, run, toast } from "/ui.js";
import { render as renderMarkdown } from "/markdown.js";
import * as layout from "/layout.js";

const log = $("#ai-chat-log");
const side = $("#ai-chat-side");
const chatMenu = $("#ai-chat-menu");
const replyMenu = $("#ai-chat-reply-menu");
const composers = [];
let busy = false;
let selectedModel = "";  // 两个 composer 属于同一当前对话，模型选择也保持一致
let current = null;       // 正在流式输出的那条助手消息 { el, text }
let renderTimer = null;
let chatId = "";          // 当前对话
let chats = [];           // 对话列表 [{ id, title, updated, count }]
let menuChat = null;
let replyText = "";
const EMPTY_TEXT = "和 AI 聊天：它能读写 AI 记事本、念出来提醒你、到点叫醒自己做计划任务。可以附上文件、图片，或者直接粘贴截图。";

const COMPOSER = `
  <div class="chat-attachments" hidden></div>
  <div class="chat-input">
    <button type="button" class="chat-attach" title="添加附件（也可以粘贴截图、把文件拖到这里）">
      <svg viewBox="0 0 24 24" width="16" height="16" aria-hidden="true"><path fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" d="M21 11.5l-8.6 8.6a5.5 5.5 0 0 1-7.8-7.8l8.9-8.9a3.7 3.7 0 0 1 5.2 5.2l-8.9 8.9a1.8 1.8 0 0 1-2.6-2.6l8.2-8.2"/></svg>
    </button>
    <input type="file" class="chat-file" multiple hidden>
    <textarea class="chat-text" rows="1" placeholder="和 AI 说点什么……（Enter 发送，Shift+Enter 换行）"></textarea>
    <div class="select-wrap chat-model-wrap" hidden><select class="chat-model" title="模型"></select></div>
    <button type="button" class="chat-send primary">发送</button>
  </div>
  <p class="chat-hint" hidden></p>`;

function element(tag, className, text) {
  const el = document.createElement(tag);
  if (className) el.className = className;
  if (text !== undefined) el.textContent = text;
  return el;
}

const sizeText = (n) => (n < 1024 ? `${n} B` : n < 1048576 ? `${(n / 1024).toFixed(0)} KB` : `${(n / 1048576).toFixed(1)} MB`);

// ---------------------------------------------------------------- 输入框

class Composer {
  constructor(root) {
    this.root = root;
    root.innerHTML = COMPOSER;
    root.hidden = false;
    this.text = root.querySelector(".chat-text");
    this.send = root.querySelector(".chat-send");
    this.model = root.querySelector(".chat-model");
    this.chips = root.querySelector(".chat-attachments");
    this.hint = root.querySelector(".chat-hint");
    this.file = root.querySelector(".chat-file");
    this.files = [];   // { id?, name, size, kind, chip, pending }
    // 记事本底下的输入框看不到聊天记录，提示回复在哪
    this.showHint = !root.closest(".ai-chat");
    if (this.showHint) this.text.placeholder = "让 AI 帮你记、改、整理……（回复显示在 AI_chat 分页）";

    root.querySelector(".chat-attach").addEventListener("click", () => this.file.click());
    this.file.addEventListener("change", () => {
      for (const f of this.file.files) this.addFile(f);
      this.file.value = "";
    });
    this.text.addEventListener("paste", (e) => {
      const files = [...(e.clipboardData?.files || [])];
      if (!files.length) return;
      e.preventDefault();
      for (const f of files) this.addFile(f.name && f.name !== "image.png" ? f : new File([f], `截图-${stamp()}.png`, { type: f.type }));
    });
    root.addEventListener("winauto-file-drop", (e) => {
      for (const path of e.detail.paths) this.addPath(path);
    });
    this.text.addEventListener("keydown", (e) => {
      if (e.key === "Enter" && !e.shiftKey && !e.isComposing) {
        e.preventDefault();
        this.submit();
      }
    });
    this.text.addEventListener("input", () => this.autoGrow());
    this.model.addEventListener("change", () => {
      selectedModel = this.model.value;
      for (const composer of composers) {
        if ([...composer.model.options].some((option) => option.value === selectedModel)) {
          composer.model.value = selectedModel;
        }
      }
    });
    this.send.addEventListener("click", () => this.submit());
  }

  autoGrow() {
    this.text.style.height = "auto";
    this.text.style.height = `${Math.min(this.text.scrollHeight, 120)}px`;
  }

  chip(item) {
    const chip = element("span", `chat-chip ${item.kind || ""}`);
    if (item.preview) {
      const img = element("img");
      img.src = item.preview;
      chip.append(img);
    }
    chip.append(element("span", "name", item.name), element("span", "size", item.pending ? "上传中…" : sizeText(item.size)));
    const remove = element("button", "chip-remove", "×");
    remove.type = "button";
    remove.title = "移除";
    remove.addEventListener("click", () => {
      this.files = this.files.filter((f) => f !== item);
      chip.remove();
      this.chips.hidden = !this.files.length;
    });
    chip.append(remove);
    return chip;
  }

  track(item, upload) {
    item.pending = true;
    item.chip = this.chip(item);
    this.files.push(item);
    this.chips.append(item.chip);
    this.chips.hidden = false;
    upload.then((saved) => {
      Object.assign(item, saved, { pending: false });
      item.chip.querySelector(".size").textContent = sizeText(saved.size);
      item.chip.classList.add(saved.kind);
    }).catch((e) => {
      this.files = this.files.filter((f) => f !== item);
      item.chip.remove();
      this.chips.hidden = !this.files.length;
      toast(`附件没加上：${e.message}`);
    });
  }

  addFile(file) {
    const preview = file.type.startsWith("image/") ? URL.createObjectURL(file) : null;
    const upload = readBase64(file).then((data) => call("ai_attach_upload", { name: file.name, mime: file.type, data }));
    this.track({ name: file.name, size: file.size, preview }, upload);
  }

  addPath(path) {
    this.track({ name: path.split(/[\\/]/).pop(), size: 0 }, call("ai_attach_path", { path }));
  }

  async submit() {
    if (busy) return run(this.send, () => call("ai_chat_stop"));
    const text = this.text.value.trim();
    if (this.files.some((f) => f.pending)) return toast("附件还在上传，稍等一下");
    if (!text && !this.files.length) return;
    // 记事本侧边栏当前选中的项（表 / 文档的 id 或 schedule），告诉 AI 用户在看什么
    const view = document.querySelector(".notebook")?.dataset.current || "table";
    await run(this.send, async () => {
      await call("ai_chat_send", { text, view, model: this.model.value, attachments: this.files.map((f) => f.id) });
      this.text.value = "";
      this.autoGrow();
      for (const f of this.files) if (f.preview) URL.revokeObjectURL(f.preview);
      this.files = [];
      this.chips.replaceChildren();
      this.chips.hidden = true;
    }, "发送失败");
  }

  setBusy() {
    this.send.textContent = busy ? "停止" : "发送";
    this.send.classList.toggle("is-active", busy);
    if (this.showHint) {
      this.hint.hidden = !busy;
      this.hint.textContent = "AI 正在回复，内容见 AI_chat 分页";
    }
  }

  setModels(models) {
    const previous = this.model.value;
    this.model.replaceChildren(...models.map((m) => element("option", "", m)));
    if (!models.includes(selectedModel)) selectedModel = models.includes(previous) ? previous : (models[0] || "");
    if (models.includes(selectedModel)) this.model.value = selectedModel;
    this.root.querySelector(".chat-model-wrap").hidden = models.length < 2;
  }
}

function stamp() {
  const d = new Date();
  const p = (n) => String(n).padStart(2, "0");
  return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`;
}

function readBase64(file) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result).split(",", 2)[1] || "");
    reader.onerror = () => reject(reader.error || new Error("读取文件失败"));
    reader.readAsDataURL(file);
  });
}

// ---------------------------------------------------------------- 聊天记录

function addMessage(role, text = "", files = []) {
  if (!log) return null;
  log.querySelector(".chat-empty")?.remove();
  const el = element("div", `msg ${role}`);
  if (role === "assistant") {
    el.append(element("div", "tools"), element("div", "md"));
  } else {
    if (text) el.append(element("div", "text", text));
    if (files.length) {
      const row = element("div", "msg-files");
      for (const name of files) row.append(element("span", "chat-chip", name));
      el.append(row);
    }
  }
  log.append(el);
  return el;
}

function renderAssistant(msg) {
  const md = msg.el?.querySelector(".md");
  if (md) md.innerHTML = renderMarkdown(msg.text);
}

function scrollLog() {
  if (log) log.scrollTop = log.scrollHeight;
}

function assistant() {
  if (!current) current = { el: addMessage("assistant"), text: "" };
  return current;
}

function addTool(msg, name) {
  const tag = element("span", "tool", name);
  msg.el?.querySelector(".tools").append(tag);
  return tag;
}

function showEmpty() {
  if (!log) return;
  log.replaceChildren(element("p", "chat-empty", EMPTY_TEXT));
}

function quoteMarkdown(text) {
  return String(text || "").replace(/\r\n/g, "\n").split("\n").map((line) => `> ${line}`).join("\n");
}

/** 把一段引用插到输入框最前面，光标放到末尾（聊天记录的 Reply、左侧任务栏的「引用到 AI 对话」共用） */
function insertQuote(composer, text) {
  const tail = composer.text.value.trim();
  composer.text.value = `${quoteMarkdown(text)}\n\n${tail}`;
  composer.autoGrow();
  composer.text.focus({ preventScroll: true });
  composer.text.setSelectionRange(composer.text.value.length, composer.text.value.length);
}

// 别的扩展（左侧任务栏）发来的 winauto-chat-quote：插进看得见的输入框（AI_chat 分页的优先），视口滚过去；
// preventDefault 告诉发起方收下了
function initQuoteRequests() {
  document.addEventListener("winauto-chat-quote", (event) => {
    const text = String(event.detail?.text || "").trim();
    if (!text) return;
    const visible = composers.filter((item) => !item.root.closest("[data-widget-id]")?.hidden);
    const composer = visible.find((item) => item.root.closest(".ai-chat")) || visible[0];
    if (!composer) return;
    event.preventDefault();
    const page = composer.root.closest("[data-widget-id]")?.dataset.widgetId;
    if (page) layout.navigateTo(page, matchMedia("(prefers-reduced-motion: reduce)").matches ? "auto" : "smooth");
    insertQuote(composer, text);
  });
}

function initReplyMenu() {
  if (!log || !replyMenu) return;
  const hide = () => {
    replyMenu.hidden = true;
    replyText = "";
  };
  log.addEventListener("contextmenu", (event) => {
    const selection = window.getSelection();
    const selected = selection?.toString() || "";
    const start = selection?.anchorNode;
    const end = selection?.focusNode;
    const message = start && (start.nodeType === Node.ELEMENT_NODE ? start : start.parentElement)?.closest?.(".msg");
    if (!selected.trim() || !message || !log.contains(message) || !end || !message.contains(end.nodeType === Node.ELEMENT_NODE ? end : end.parentElement)) {
      hide();
      return;
    }
    event.preventDefault();
    replyText = selected;
    replyMenu.hidden = false;
    const rect = replyMenu.getBoundingClientRect();
    replyMenu.style.left = `${Math.max(4, Math.min(event.clientX, window.innerWidth - rect.width - 4))}px`;
    replyMenu.style.top = `${Math.max(4, Math.min(event.clientY, window.innerHeight - rect.height - 4))}px`;
  });
  replyMenu.addEventListener("click", (event) => {
    if (event.target.closest("button")?.dataset.action !== "reply" || !replyText) return;
    const composer = composers.find((item) => item.root.closest(".ai-chat")) || composers[0];
    if (!composer) return hide();
    insertQuote(composer, replyText);
    hide();
  });
  document.addEventListener("pointerdown", (event) => {
    if (!replyMenu.hidden && !replyMenu.contains(event.target)) hide();
  });
  document.addEventListener("keydown", (event) => {
    if (event.key === "Escape") hide();
  });
  window.addEventListener("blur", hide);
}

function onChat(ev) {
  if (ev.type === "reload") {
    if (!ev.chat || ev.chat === chatId) loadHistory().catch((e) => toast(`读取对话失败：${e.message}`));
    return;
  }
  if (ev.type === "switched") {
    // 后台换了当前对话（用户点了历史、计划任务叫醒了别的对话），或强制刷新当前对话：重新拉记录
    if (ev.force || ev.chat !== chatId) loadHistory().catch((e) => toast(`读取对话失败：${e.message}`));
    return;
  }
  if (ev.chat && ev.chat !== chatId) return;
  if (ev.type === "cleared") {
    showEmpty();
    current = null;
    return;
  }
  if (ev.type === "user") {
    current = null;
    addMessage(ev.role === "system" ? "system" : "user", ev.text, ev.attachments || []);
  } else if (ev.type === "text") {
    const msg = assistant();
    msg.text += ev.text;
    clearTimeout(renderTimer);
    renderTimer = setTimeout(() => {
      renderAssistant(msg);
      scrollLog();
    }, 60);
  } else if (ev.type === "tool") {
    addTool(assistant(), `调用 ${ev.name}`).dataset.pending = "1";
  } else if (ev.type === "tool_result") {
    const tag = [...(assistant().el?.querySelectorAll(".tool[data-pending]") || [])].pop();
    if (tag) {
      delete tag.dataset.pending;
      tag.classList.toggle("error", ev.error);
      tag.title = ev.text;
    }
  } else if (ev.type === "done" || ev.type === "error") {
    if (current) {
      clearTimeout(renderTimer);
      renderAssistant(current);
    }
    if (ev.type === "error") {
      addMessage("error", ev.text);
      if (!log) toast(`AI 回复出错：${ev.text}`);
    }
    current = null;
  }
  scrollLog();
}

function renderHistory({ chat, title, messages, busy: running }) {
  chatId = chat;
  current = null;
  const titleEl = $("#ai-chat-title");
  if (titleEl) titleEl.textContent = title ? `· ${title}` : "";
  if (log) log.replaceChildren();
  for (const m of messages) {
    if (m.role === "user" || m.role === "system") addMessage(m.role, m.text, m.attachments || []);
    else if (m.role === "error") addMessage("error", m.text);
    else {
      const msg = { el: addMessage("assistant"), text: m.text };
      for (const name of m.tools) addTool(msg, `调用 ${name}`);
      renderAssistant(msg);
    }
  }
  if (!messages.length) showEmpty();
  setBusy(running);
  scrollLog();
  renderSide();
}

async function loadHistory() {
  renderHistory(await call("ai_chat_history"));
}

// ---------------------------------------------------------------- 对话历史侧边栏

function timeText(updated) {
  // "2026-09-17 20:12:56" → 今天只显示时间，其它显示月-日
  const m = String(updated || "").match(/^(\d{4})-(\d{2})-(\d{2}) (\d{2}:\d{2})/);
  if (!m) return "";
  const d = new Date();
  const today = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
  return `${m[1]}-${m[2]}-${m[3]}` === today ? m[4] : `${m[2]}-${m[3]}`;
}

function renderSide() {
  if (!side) return;
  side.replaceChildren(...chats.map((c) => {
    const b = element("button", "side-item chat-item");
    b.type = "button";
    b.dataset.chat = c.id;
    b.classList.toggle("is-active", c.id === chatId);
    b.append(element("span", "chat-item-title", c.title), element("span", "chat-item-time", timeText(c.updated)));
    b.title = `${c.title}\n${c.count} 条 · ${c.updated}`;
    b.addEventListener("click", () => {
      if (c.id === chatId) return;
      run(b, async () => renderHistory(await call("ai_chat_open", { id: c.id })), "切换对话");
    });
    b.addEventListener("dblclick", () => renameChat(c));
    b.addEventListener("contextmenu", (e) => {
      e.preventDefault();
      menuChat = c;
      const deleteBtn = chatMenu.querySelector('[data-action="delete"]');
      if (deleteBtn) {
        deleteBtn.disabled = !!c.fixed;
        deleteBtn.title = c.fixed ? "固定助手对话不能删除" : "";
      }
      chatMenu.hidden = false;
      const rect = chatMenu.getBoundingClientRect();
      chatMenu.style.left = `${Math.min(e.clientX, window.innerWidth - rect.width - 4)}px`;
      chatMenu.style.top = `${Math.min(e.clientY, window.innerHeight - rect.height - 4)}px`;
    });
    return b;
  }));
  if (!chats.length) side.append(element("p", "side-empty", "还没有对话"));
}

async function renameChat(c) {
  const title = await promptText({ title: "重命名对话", label: "名字", value: c.title });
  if (title === null || !title || title === c.title) return;
  await run(null, () => call("ai_chat_rename", { id: c.id, title }), "重命名失败");
}

async function deleteChat(c) {
  if (!confirm(`删除对话「${c.title}」？记录会一起删掉。`)) return;
  await run(null, async () => {
    const history = await call("ai_chat_delete", { id: c.id });
    if (history.chat !== chatId) renderHistory(history);
  }, "删除失败");
}

function toggleSide(force) {
  if (!side) return;
  const show = force ?? side.hidden;
  side.hidden = !show;
  const button = $("#ai-chat-history");
  if (button) {
    button.classList.toggle("is-active", show);
    button.setAttribute("aria-pressed", String(show));
  }
  try {
    localStorage.setItem("ai-chat-side", show ? "1" : "");
  } catch {
    // 存不了就每次都默认收起
  }
}

function initSide() {
  if (!side) return;
  $("#ai-chat-history")?.addEventListener("click", () => toggleSide());
  $("#ai-chat-new")?.addEventListener("click", () => run($("#ai-chat-new"), async () => {
    renderHistory(await call("ai_chat_new"));
    toggleSide(true);
  }, "新对话"));
  on("ai_chats", (data) => {
    chats = data.chats;
    renderSide();
    // 改名之后标题栏跟着换
    const mine = chats.find((c) => c.id === chatId);
    const titleEl = $("#ai-chat-title");
    if (mine && titleEl) titleEl.textContent = `· ${mine.title}`;
  });
  const hide = () => (chatMenu.hidden = true);
  document.addEventListener("click", (e) => {
    if (!chatMenu.contains(e.target)) hide();
  });
  document.addEventListener("keydown", (e) => {
    if (e.key === "Escape") hide();
  });
  window.addEventListener("blur", hide);
  chatMenu.addEventListener("click", (e) => {
    const action = e.target.closest("button")?.dataset.action;
    hide();
    const c = menuChat;
    if (!action || !c) return;
    if (action === "rename") renameChat(c);
    else if (action === "delete") deleteChat(c);
  });
  let saved = "";
  try {
    saved = localStorage.getItem("ai-chat-side") || "";
  } catch {
    // 同上
  }
  toggleSide(!!saved);
}

// ---------------------------------------------------------------- 入口（ui.js 调用）

async function loadModels() {
  try {
    const { models } = await call("ai_config_get");
    for (const c of composers) c.setModels(models);
  } catch {
    // 配置读不到时就不显示模型下拉框
  }
}

export function setBusy(value) {
  busy = !!value;
  for (const c of composers) c.setBusy();
  const status = $("#ai-chat-status");
  if (status) status.textContent = busy ? " · 正在回复…" : "";
  const clear = $("#ai-chat-clear");
  if (clear) clear.disabled = busy;
}

export async function init() {
  for (const root of document.querySelectorAll("[data-chat-composer]")) composers.push(new Composer(root));
  on("ai_chat", onChat);
  on("ai_config", loadModels);
  $("#ai-chat-clear")?.addEventListener("click", () => run($("#ai-chat-clear"), () => call("ai_chat_clear"), "清空失败"));
  initSide();
  initReplyMenu();
  initQuoteRequests();
  await loadModels();
  const [history, list] = await Promise.all([call("ai_chat_history"), call("ai_chat_list").catch(() => ({ chats: [] }))]);
  chats = list.chats;
  renderHistory(history);
}
