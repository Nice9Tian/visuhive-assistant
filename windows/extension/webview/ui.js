import { call, on } from "/api.js";
import { promptText, run, toast } from "/ui.js";
import * as layout from "/layout.js";
import * as permissions from "/permissions.js";
import { onResourceSaver, resourceSaver } from "/resource_saver.js";

const invoke = window.__TAURI__?.core?.invoke;
const records = new Map();
// 宿主的省资源请求（游戏模式）：开着时原生网页先关掉，正在出声的按请求保留；撤销后重建
let saver = resourceSaver();
const SUSPENDED_MESSAGE = "游戏模式下网页先关掉了，退出游戏模式后恢复";
// 已登记给壳的网页适配器（子插件 plugins/*/plugin.ini，由后台 webview_adapters 扫描给出）：id → 适配器
const adapters = new Map();
let initialized = false;

const iconRobot = "🤖";
const iconMenu = "⋯";
const iconFold = "⌃";

/** 打开着的菜单 / 对话框有没有压到这块网页上。原生网页盖在页面最上层，HTML 浮层画不到它上面，
 *  只有真的重叠时才临时把网页藏起来；离得远的菜单不用藏（以前一律藏，整块网页就变成空白底板）。 */
function coveredByOverlay(rect) {
  for (const overlay of document.querySelectorAll("dialog[open], .context-menu:not([hidden])")) {
    const r = overlay.getBoundingClientRect();
    if (r.width && r.height && r.left < rect.right && rect.left < r.right && r.top < rect.bottom && rect.top < r.bottom) return true;
  }
  return false;
}

function bounds(record) {
  const widget = record.el.closest(".widget") || record.el;
  if (widget.hidden || widget.classList.contains("folded")) return null;
  const rect = record.frame.getBoundingClientRect();
  if (rect.width < 40 || rect.height < 40) return null;
  const covered = coveredByOverlay(rect);
  record.el.toggleAttribute("data-webview-covered", covered);
  if (covered) return null;
  return [Math.round(rect.left), Math.round(rect.top), Math.round(rect.width), Math.round(rect.height)];
}

async function sync(record, force = false) {
  if (!invoke || record.syncing || record.suspended) return;
  const next = bounds(record);
  // 后台展开中（在窗口外面建着、等适配器报到）：先不藏，藏起来的网页会被节流，加载慢
  if (record.warming && !next) return;
  const key = JSON.stringify([record.page.url, next]);
  if (!force && key === record.lastLayout) return;
  record.lastLayout = key;
  record.syncing = true;
  try {
    await invoke("webview_page_layout", { pageId: record.page.id, url: record.page.url, bounds: next });
    // 建网页的途中被省资源请求关掉了：刚建出来的也关掉
    if (next && record.suspended) await closeNative(record);
    else if (next) record.created = true;
  } catch (error) {
    record.lastLayout = "";
    console.warn("WebView 布局同步失败", error);
  } finally {
    record.syncing = false;
  }
}

function syncAll(force = false) {
  for (const record of records.values()) {
    sync(record, force);
    // 折叠时原生子页会隐藏，Chromium 可能节流页面定时器；主动要一次状态，维持适配器的权威心跳
    if (force && invoke && record.pageState.adapter && !record.polling && !record.suspended) {
      record.polling = true;
      invoke("webview_adapter_action", { pageId: record.page.id, action: "__report", args: {} })
        .catch(() => {}).finally(() => { record.polling = false; });
    }
  }
}

// ---------------------------------------------------------------- 后台展开

// 原生网页只在分页第一次显示时才建。一直折叠着的分页（比如只看迷你播放器）根本没有网页，
// 点播放器按钮、Agent / 计划任务调它的方法都会失败。这时先在窗口可视范围外面把网页建出来（子窗口出了主窗口就看不见），
// 等适配器报到再执行动作，之后照常按折叠状态藏起来——和展开过再折叠的分页一样，网页在后台接着跑。
const OFFSCREEN = [-30000, -30000, 1280, 800];
const WARM_TIMEOUT_MS = 20000;

function ensureCreated(record) {
  if (record.suspended) return Promise.reject(new Error(SUSPENDED_MESSAGE));
  if (record.created || !invoke) return Promise.resolve();
  record.warming ||= (async () => {
    await invoke("webview_page_layout", { pageId: record.page.id, url: record.page.url, bounds: OFFSCREEN });
    if (record.suspended) {
      await closeNative(record);
      throw new Error(SUSPENDED_MESSAGE);
    }
    record.created = true;
    if (!adapterFor(record.page.url)) return;
    const deadline = Date.now() + WARM_TIMEOUT_MS;
    while (!record.adapterState && Date.now() < deadline && records.get(record.page.id) === record) {
      await new Promise((resolve) => setTimeout(resolve, 200));
    }
  })().finally(() => {
    record.warming = null;
    record.lastLayout = "";
    sync(record, true);
  });
  return record.warming;
}

/** 对网页执行适配器动作；网页还没建过就先后台展开 */
async function adapterAction(record, action, args = {}) {
  if (!invoke) throw new Error("网页适配器需要桌面宿主");
  await ensureCreated(record);
  return invoke("webview_adapter_action", { pageId: record.page.id, action, args });
}

// ---------------------------------------------------------------- 省资源（宿主 /resource_saver.js，比如游戏模式）

// 省资源请求开着时，分页和保存的网址都还在，只把原生网页关掉（渲染进程跟着退出）；
// 正在出声的网页（在放歌）按请求保留。请求撤销后按原样建回来：看得见的马上建，原来在后台跑着的在窗口外面建。
async function closeNative(record) {
  record.created = false;
  record.lastLayout = "";
  if (invoke) await invoke("webview_page_close", { pageId: record.page.id }).catch(() => {});
}

function suspendPage(record) {
  if (record.suspended) return;
  record.suspended = true;
  record.resumeInBackground = !!record.created;
  record.el.toggleAttribute("data-webview-suspended", true);
  closeNative(record);
}

function resumePage(record) {
  if (!record.suspended) return;
  record.suspended = false;
  record.el.removeAttribute("data-webview-suspended");
  const background = record.resumeInBackground;
  record.resumeInBackground = false;
  if (background && !bounds(record)) ensureCreated(record).catch(() => {});
  else sync(record, true);
}

function applySaver(record) {
  const audible = record.sentAudio === "true|false";
  if (saver.active && !(saver.keepAudible && audible)) suspendPage(record);
  else if (!saver.active) resumePage(record);
}

// ---------------------------------------------------------------- 网页适配器（子插件）

/** 网址精确属于哪个已登记的适配器；和壳同一套规则（小写、去掉结尾的点、整段相等） */
function adapterFor(rawUrl) {
  let host = "";
  try {
    const url = new URL(rawUrl);
    if (url.protocol === "http:" || url.protocol === "https:") host = url.hostname.toLowerCase().replace(/\.+$/, "");
  } catch { return ""; }
  for (const adapter of adapters.values()) if (adapter.hosts.includes(host)) return adapter.id;
  return "";
}

/** 后台扫描子插件清单，逐个登记给壳。旧壳没有 webview_register_adapter：静默降级为「没有适配器」，网站照常当普通网页用。 */
async function loadAdapters() {
  if (!invoke) return;
  let data;
  try {
    data = await call("webview_adapters");
  } catch (error) {
    console.warn("WebView 子插件不可用", error);
    return;
  }
  for (const adapter of data?.adapters || []) {
    try {
      await invoke("webview_register_adapter", { id: adapter.id, hosts: adapter.hosts, script: adapter.script, fields: adapter.fields, limit: adapter.limit });
      adapters.set(adapter.id, { ...adapter, script: undefined, module: null });
    } catch (error) {
      console.info("网页适配器没有登记（壳不支持或清单被拒）", adapter.id, error);
    }
  }
}

function loadStyle(adapter) {
  if (!adapter.style) return;
  const href = new URL(adapter.style, import.meta.url).href;
  if ([...document.querySelectorAll('link[rel="stylesheet"]')].some(link => link.href === href)) return;
  const link = document.createElement("link");
  link.rel = "stylesheet";
  link.href = href;
  document.head.append(link);
}

/** 按适配器 id 挂呈现组件（子插件的 presenter，动态 import）；同一页同一适配器只挂一次 */
async function ensurePresenter(record, adapterId) {
  const adapter = adapters.get(adapterId);
  if (!adapter?.presenter || record.presenters.has(adapterId)) return;
  record.presenters.set(adapterId, null);
  try {
    loadStyle(adapter);
    adapter.module ||= import(new URL(adapter.presenter, import.meta.url).href);
    const module = await adapter.module;
    if (records.get(record.page.id) !== record) return;
    const presenter = module.mount({
      host: record.el,
      pageId: record.page.id,
      adapter: adapterId,
      send: (action, args = {}) => adapterAction(record, action, args),
      onError: toast,
    });
    record.presenters.set(adapterId, presenter);
    if (presenter?.element) record.presenterResize.observe(presenter.element);
    presenter?.setPageState?.(record.pageState);
    if (record.adapterState?.adapter === adapterId) presenter?.update?.(record.adapterState);
  } catch (error) {
    record.presenters.delete(adapterId);
    console.warn("网页适配器的呈现组件加载失败", adapterId, error);
  }
}

/** 页面状态 {pageId, url, adapter, phase} 交给所有呈现组件；匹配到适配器就按需挂它的呈现组件 */
function setPageState(record, state) {
  record.pageState = state;
  for (const presenter of record.presenters.values()) presenter?.setPageState?.(state);
  if (state.adapter) ensurePresenter(record, state.adapter);
  requestAnimationFrame(() => layout.fitFolded(record.page.id));
}

/** 适配器上报（或清空）改了才转给后台，后台 state_changed 更新组件状态摘要（宿主快照 pages[].state） */
function reportAdapterState(record, payload) {
  const active = payload?.active !== false && !!payload?.adapter;
  const key = JSON.stringify(active ? [payload.adapter, payload.state] : null);
  if (key === record.sentAdapterState) return;
  record.sentAdapterState = key;
  call("webview_adapter_state", { page_id: record.page.id, adapter: active ? payload.adapter : "", state: active ? payload.state : null })
    .catch((error) => { record.sentAdapterState = undefined; console.warn("WebView 适配器状态上报失败", error); });
}

function reportAudio(record, playing, muted) {
  const key = `${!!playing}|${!!muted}`;
  if (key === record.sentAudio) return;
  record.sentAudio = key;
  call("webview_audio_state", { page_id: record.page.id, playing: !!playing, muted: !!muted })
    .catch((error) => { record.sentAudio = undefined; console.warn("WebView 声音状态上报失败", error); });
}

function renderPermission(record) {
  const access = permissions.get(record.page.id);
  const use = access === "use";
  record.permission.setAttribute("aria-pressed", String(use));
  record.permission.setAttribute("aria-label", use ? "Agent 可使用网页，点击改为只读" : "Agent 只读网页，点击授权使用");
  record.permission.title = use ? "Agent：使用" : "Agent：只读";
}

function makePage(page) {
  const el = document.createElement("section");
  el.className = "group webview-page";
  el.dataset.widgetId = page.id;
  el.dataset.widgetLabel = page.title;
  el.innerHTML = `<div class="webview-head">
    <button type="button" class="webview-menu icon" aria-label="网页菜单" aria-expanded="false">${iconMenu}</button>
    <h2></h2>
    <button type="button" class="webview-permission icon">${iconRobot}</button>
    <button type="button" class="webview-fold icon" data-widget-fold aria-label="收起网页">${iconFold}</button>
  </div><div class="webview-frame" aria-label="网页内容"></div>`;
  el.querySelector("h2").textContent = page.title;
  const record = { page, el, frame: el.querySelector(".webview-frame"), permission: el.querySelector(".webview-permission"), lastLayout: "", syncing: false,
    presenters: new Map(), adapterState: null };
  records.set(page.id, record);
  // 折叠态呈现组件是异步加载、异步激活的：观察它的实际内容，而不是依赖事件顺序，
  // 这样分页从普通网页切回有适配器的网站时，折叠高度能长过保存的标题栏。
  record.presenterResize = new ResizeObserver(() => requestAnimationFrame(() => layout.fitFolded(page.id)));
  setPageState(record, { pageId: page.id, url: page.url, adapter: adapterFor(page.url), phase: "finished" });
  record.permission.addEventListener("click", () => run(record.permission, async () => {
    await permissions.toggle(page.id);
    renderPermission(record);
  }, "修改 Agent 权限"));
  record.menuButton = el.querySelector(".webview-menu");
  record.menuPanel = document.createElement("div");
  record.menuPanel.className = "webview-page-menu context-menu";
  record.menuPanel.setAttribute("aria-label", "已保存网页");
  record.menuPanel.dataset.hostOverlay = "";
  record.menuPanel.hidden = true;
  document.body.append(record.menuPanel);
  record.menuButton.addEventListener("click", (event) => {
    event.stopPropagation();
    const opening = record.menuPanel.hidden;
    for (const other of records.values()) closePageMenu(other);
    if (opening) {
      renderPageMenu(record);
      record.menuPanel.hidden = false;
      record.menuButton.setAttribute("aria-expanded", "true");
      positionPageMenu(record);
    }
  });
  record.closeMenuOnOutside = event => {
    if (!record.menuPanel.contains(event.target) && event.target !== record.menuButton) closePageMenu(record);
  };
  document.addEventListener("click", record.closeMenuOnOutside);
  record.closeMenuOnGeometry = () => closePageMenu(record);
  window.addEventListener("resize", record.closeMenuOnGeometry);
  document.addEventListener("scroll", record.closeMenuOnGeometry, true);
  el.addEventListener("keydown", event => {
    if (event.key === "Escape" && !record.menuPanel.hidden) {
      event.preventDefault();
      closePageMenu(record);
      record.menuButton.focus({ preventScroll: true });
    }
  });
  renderPermission(record);
  return record;
}

function closePageMenu(record) {
  if (!record?.menuPanel) return;
  record.menuPanel.hidden = true;
  record.menuButton?.setAttribute("aria-expanded", "false");
}

function positionPageMenu(record) {
  const anchor = record.menuButton.getBoundingClientRect();
  const panel = record.menuPanel;
  const margin = 8;
  panel.style.left = `${Math.max(margin, Math.min(anchor.left, innerWidth - panel.offsetWidth - margin))}px`;
  panel.style.top = `${Math.max(margin, Math.min(anchor.bottom + 6, innerHeight - panel.offsetHeight - margin))}px`;
}

function renderPageMenu(record) {
  const children = (record.page.urls || []).map(item => {
    const button = document.createElement("button");
    button.type = "button";
    button.className = "webview-page-link";
    button.textContent = item.title;
    button.title = item.url;
    button.setAttribute("aria-current", item.url === record.page.url ? "page" : "false");
    button.onclick = () => run(button, async () => {
      const page = await call("webview_update", { page_id: record.page.id, url: item.url });
      closePageMenu(record);
      updatePage(page);
    }, "打开已保存网页");
    return button;
  });
  const settings = document.createElement("button");
  settings.type = "button";
  settings.className = "webview-open-settings";
  settings.textContent = "网页设置";
  settings.onclick = () => {
    closePageMenu(record);
    openSettings(record);
  };
  record.menuPanel.replaceChildren(...children, settings);
}

function attachPage(page, runtime = false) {
  if (records.has(page.id)) return updatePage(page);
  const record = makePage(page);
  applySaver(record);
  document.querySelector("#panels").append(record.el);
  if (runtime && document.body.classList.contains("free-layout")) {
    layout.addWidget({ id: page.id, label: page.title, el: record.el }, { w: 620, h: 440 });
  }
  new ResizeObserver(() => sync(record)).observe(record.frame);
  return record;
}

function updatePage(page, phase = null) {
  const record = records.get(page.id);
  if (!record) return attachPage(page, initialized);
  const changedUrl = record.page.url !== page.url;
  record.page = page;
  record.el.dataset.widgetLabel = page.title;
  record.el.querySelector("h2").textContent = page.title;
  setPageState(record, { pageId: page.id, url: page.url, adapter: adapterFor(page.url), phase: phase || (changedUrl ? "started" : "finished") });
  layout.setLabel(page.id, page.title);
  if (changedUrl && invoke) {
    // 设置窗口此刻仍开着，几何同步会按契约隐藏子页；导航必须独立发送，折叠时也要停止旧网页/音乐。
    invoke("webview_page_navigate", { pageId: page.id, url: page.url }).catch((error) => {
      if (!/尚未创建|已不存在/.test(String(error))) console.warn("WebView 导航失败", error);
    });
  }
  sync(record, changedUrl);
  return record;
}

async function removePage(pageId) {
  const record = records.get(pageId);
  if (invoke) await invoke("webview_page_close", { pageId }).catch(() => {});
  records.delete(pageId);
  if (record?.closeMenuOnOutside) document.removeEventListener("click", record.closeMenuOnOutside);
  if (record?.closeMenuOnGeometry) {
    window.removeEventListener("resize", record.closeMenuOnGeometry);
    document.removeEventListener("scroll", record.closeMenuOnGeometry, true);
  }
  record?.menuPanel?.remove();
  record?.presenterResize?.disconnect();
  for (const presenter of record?.presenters?.values() || []) presenter?.dispose?.();
  record?.presenters?.clear();
  layout.removeWidget(pageId);
  record?.dialog?.remove();
}

function settingsDialog(record) {
  if (record.dialog) return record.dialog;
  const dialog = document.createElement("dialog");
  dialog.className = "dlg webview-settings";
  dialog.innerHTML = `<h3>WebBrowser 设置</h3>
    <label>分页名称<input class="webview-title" maxlength="80"></label>
    <label>当前网址<input class="webview-url" type="url"></label>
    <div class="webview-saved"></div>
    <footer><button type="button" class="webview-add-url">添加当前网址</button><button type="button" class="webview-delete">删除分页</button><span class="spacer"></span><button type="button" data-close>取消</button><button type="button" class="primary webview-save">保存并打开</button></footer>`;
  document.body.append(dialog);
  record.dialog = dialog;
  return dialog;
}

function renderSaved(record, dialog) {
  const root = dialog.querySelector(".webview-saved");
  root.replaceChildren(...record.draftUrls.map((item, index) => {
    const row = document.createElement("div");
    row.className = "webview-saved-row";
    const open = document.createElement("button");
    open.type = "button";
    open.textContent = item.title;
    open.title = item.url;
    open.onclick = () => { dialog.querySelector(".webview-url").value = item.url; };
    const remove = document.createElement("button");
    remove.type = "button";
    remove.textContent = "×";
    remove.setAttribute("aria-label", `删除网址 ${item.title}`);
    remove.onclick = () => { record.draftUrls.splice(index, 1); renderSaved(record, dialog); };
    row.append(open, remove);
    return row;
  }));
}

function openSettings(record) {
  closePageMenu(record);
  const dialog = settingsDialog(record);
  record.draftUrls = structuredClone(record.page.urls);
  dialog.querySelector(".webview-title").value = record.page.title;
  dialog.querySelector(".webview-url").value = record.page.url;
  renderSaved(record, dialog);
  dialog.querySelector(".webview-add-url").onclick = () => {
    const url = dialog.querySelector(".webview-url").value.trim();
    if (!url) return;
    if (!record.draftUrls.some((item) => item.url === url)) record.draftUrls.push({ title: url, url });
    renderSaved(record, dialog);
  };
  dialog.querySelector(".webview-save").onclick = () => run(dialog.querySelector(".webview-save"), async () => {
    const updated = await call("webview_update", {
      page_id: record.page.id,
      title: dialog.querySelector(".webview-title").value,
      url: dialog.querySelector(".webview-url").value,
      urls: record.draftUrls,
    });
    updatePage(updated);
    dialog.close();
  }, "保存 WebBrowser");
  dialog.querySelector(".webview-delete").onclick = () => run(dialog.querySelector(".webview-delete"), async () => {
    await call("webview_delete", { page_id: record.page.id });
    await removePage(record.page.id);
    dialog.close();
  }, "删除 WebBrowser");
  dialog.showModal();
}

// ---------------------------------------------------------------- Agent 读取网页（MCP webview_read）

const READ_TEXT_LIMIT = 20000;
const READ_CONTROL_LIMIT = 150;
const CONTROL_ROLES = new Set(["button", "link", "slider", "tab", "menuitem", "checkbox", "switch", "textbox", "searchbox", "option", "progressbar"]);
const CONTROL_TAGS = new Set(["button", "a", "input", "select", "textarea"]);

/** 从壳的结构快照里挑出有名字的控件，拍平成一行一个，Agent 读起来省事 */
function controlsOf(tree, out = []) {
  if (!tree || out.length >= READ_CONTROL_LIMIT) return out;
  const name = String(tree.name || tree.value || "").trim();
  if (name && (CONTROL_ROLES.has(tree.role) || CONTROL_TAGS.has(tree.tag))) out.push(`${tree.role || tree.tag}：${name}`);
  for (const child of tree.children || []) controlsOf(child, out);
  return out;
}

async function readPage(record) {
  const out = {
    pageId: record.page.id,
    title: record.page.title,
    savedUrl: record.page.url,
    loaded: record.el.dataset.webviewPhase === "finished",
  };
  // 声音和适配器状态由后台按组件状态摘要补进结果（state），这里只管网页快照
  try {
    if (!invoke) throw new Error("需要桌面宿主");
    const snapshot = await invoke("webview_semantic_snapshot", { pageId: record.page.id });
    out.url = snapshot.url;
    out.documentTitle = snapshot.title;
    const text = String(snapshot.text || "");
    out.text = text.slice(0, READ_TEXT_LIMIT);
    if (text.length > READ_TEXT_LIMIT) out.textTruncated = true;
    out.controls = controlsOf(snapshot.tree);
  } catch (error) {
    // 网页快照拿不到时，适配器状态照样有用；后台看两样都没有才报失败
    out.snapshotError = String(error?.message || error);
  }
  return out;
}

async function createPage() {
  const url = await promptText({ title: "创建 WebBrowser", label: "请输入 HTTP(S) 网址", value: "https://example.com" });
  if (!url) return;
  const page = await call("webview_create", { title: "WebBrowser", url });
  const record = attachPage(page, true);
  sync(record, true);
  layout.navigateTo(page.id, "smooth");
}

export async function init() {
  document.querySelector("#webview-create").addEventListener("click", (event) => run(event.currentTarget, createPage, "创建 WebBrowser"));
  // 先把适配器登记给壳，再挂分页：适配脚本只注入之后新建的子网页
  await loadAdapters();
  const data = await call("webview_list");
  for (const page of data.pages || []) attachPage(page, false);
  const followSaver = (next) => {
    saver = next;
    records.forEach(applySaver);
  };
  onResourceSaver(followSaver);
  followSaver(resourceSaver());
  on("webview_changed", (change) => {
    if (change?.action === "deleted") removePage(change.pageId);
    else if (change?.page) updatePage(change.page);
  });
  on("webview_navigate", ({ pageId, url } = {}) => {
    const record = records.get(pageId);
    if (!record || !invoke) return;
    invoke("webview_page_navigate", { pageId, url }).catch((error) => toast(String(error)));
  });
  window.addEventListener("winauto-window-permission", () => records.forEach(renderPermission));
  // Agent 读取网页：后台发请求，本页有这个分页就回答（开着几个主界面时后台只认第一份）
  on("webview_read_request", async ({ requestId, pageId } = {}) => {
    const record = records.get(pageId);
    if (!record || !requestId) return;
    let result = null, error = "";
    try {
      result = await readPage(record);
    } catch (failure) {
      error = String(failure?.message || failure);
    }
    call("webview_read_result", { request_id: requestId, result, error }).catch(() => {});
  });
  // Agent / 计划任务调用子插件组件的方法（如 play / pause）：后台发请求，本页让壳在网页里执行
  on("webview_adapter_request", async ({ requestId, pageId, action, args } = {}) => {
    const record = records.get(pageId);
    if (!record || !requestId) return;
    let result = null, error = "";
    try {
      if (!invoke) throw new Error("需要桌面宿主");
      result = await adapterAction(record, action, args || {});
    } catch (failure) {
      error = String(failure?.message || failure);
    }
    call("webview_adapter_result", { request_id: requestId, result, error }).catch(() => {});
  });
  if (invoke) {
    // 网页适配器上报（壳已按子插件清单的 host、文档代次、字段白名单和大小上限校验）：交给对应呈现组件，并更新组件状态摘要
    await window.__TAURI__.event.listen("webview-adapter-state", ({ payload }) => {
      const record = records.get(payload?.pageId);
      if (!record) return;
      record.adapterState = payload.active === false ? null : payload;
      for (const presenter of record.presenters.values()) presenter?.update?.(payload);
      reportAdapterState(record, payload);
    });
    // 壳按网页报的声音状态（WebView2 IsDocumentPlayingAudio / IsMuted）：并进组件状态摘要 pages[].state.audio，流光据此画声音描边
    await window.__TAURI__.event.listen("webview-page-audio", ({ payload }) => {
      const record = records.get(payload?.pageId);
      if (record) reportAudio(record, payload.playing, payload.muted);
    });
    await window.__TAURI__.event.listen("webview-page-state", ({ payload }) => {
      const record = records.get(payload.pageId);
      if (!record) return;
      record.created = true;
      record.el.dataset.webviewPhase = payload.phase;
      setPageState(record, { pageId: payload.pageId, url: payload.url, adapter: payload.adapter || "", phase: payload.phase });
      window.dispatchEvent(new CustomEvent("winauto-webview-page-state", { detail: payload }));
      if (payload.phase === "finished" && payload.url !== record.page.url) {
        call("webview_update", { page_id: record.page.id, url: payload.url })
          .then((page) => updatePage(page, "finished"))
          .catch((error) => console.warn("WebView 当前网址回写失败", error));
      }
    });
  }
  new MutationObserver(() => syncAll()).observe(document.body, { subtree: true, attributes: true, attributeFilter: ["style", "class", "hidden", "open"] });
  window.addEventListener("resize", () => syncAll());
  window.addEventListener("winauto-geometry", () => syncAll());
  setInterval(() => syncAll(true), 2000);
  initialized = true;
}
