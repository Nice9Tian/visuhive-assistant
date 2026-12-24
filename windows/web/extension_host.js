// 扩展的网页部分：按扩展清单生成按钮分组，挂载每个扩展的子窗口、面板、样式和脚本，把后台状态分发下去；
// 运行中更新时把单个扩展就地换成新版本（remount），不重新加载整个页面。
//
// 扩展脚本（[web] script）是 ES 模块，可以导出：
//   init()          挂载完成后调用一次（运行中更新换成新版本后也调用）
//   dispose(reason) 页面重载 / 关闭、或运行中更新换掉这个扩展前调用一次，用于释放原生窗口、计时器和全局监听；
//                   没导出 dispose 的扩展，运行中更新时不就地换，整页重新加载
//   open(dialogKey) 点击 dialog = xxx 的按钮时调用
//   onState(state)  后台状态变化时调用（在通用按钮状态渲染之后）

import { call } from "./api.js";
import { $, run, setLocked, showMessage, toast } from "./ui.js";
import * as layout from "./layout.js";
import * as pages from "./pages.js";
import { createExtensionDisposer } from "./extension_lifecycle.js";

const state = {};
const scripts = new Map();   // 扩展 id -> 模块
let buttons = [];            // [{ spec, button }]：spec 在运行中更新时会被换成新的
const described = new Map(); // 扩展 id -> extensions_list 里的描述（当前页面上挂的那一版）
const nodes = new Map();     // 扩展 id -> { styles: [link], dialogs: [节点], panels: [节点] }：它往页面里放的东西

/**
 * 统一卸载网页 Extension。导入插件、运行中更新触发的页面重载会先等待它；pagehide 则作为刷新、关闭和导航的兜底。
 * 逆序释放与挂载顺序对应，单个扩展失败不会阻止其他扩展清理。
 */
export const disposeExtensions = createExtensionDisposer(scripts,
  (id, error) => console.error(`扩展 ${id} dispose 出错`, error));

// ---------------------------------------------------------------- 按钮

function makeButton(spec) {
  const entry = { spec, button: document.createElement("button") };
  const { button } = entry;
  button.addEventListener("click", () => onButton(entry.spec, button));
  setButtonSpec(entry, spec);
  return entry;
}

function setButtonSpec(entry, spec) {
  entry.spec = spec;
  entry.button.textContent = spec.label;
  entry.button.dataset.ext = spec.ext;
  entry.button.dataset.key = spec.key;
  entry.button.dataset.buttonKey = pages.extButtonKey(spec);
}

export function renderGroups(categories) {
  const root = $("#groups");
  root.replaceChildren();
  buttons = [];
  for (const category of categories) {
    if (!category.buttons.length) continue;
    const group = pages.makeCard(`group:${category.name}`, category.name);
    const row = group.querySelector(".btns");
    for (const spec of category.buttons) {
      const entry = makeButton(spec);
      row.append(entry.button);
      buttons.push(entry);
    }
    root.append(group);
  }
  // 用户新建的空白分页、快捷方式按钮，以及拖动调整过的按钮位置
  pages.populate(root);
}

function canOpenDetached(spec) {
  if (!spec?.dialog || !window.__TAURI__?.core?.invoke) return false;
  if (spec.detached === false) return false;
  if (spec.detached === true) return true;
  const web = described.get(spec.ext)?.web;
  return !!(web?.html && web?.script);
}

function onButton(spec, button) {
  if (spec.call) {
    // 直接调用 python 函数；返回文字时用提示条显示
    run(button, async () => {
      const result = await call(spec.call);
      if (typeof result === "string" && result) toast(result);
    });
  } else if (spec.dialog) {
    if (canOpenDetached(spec)) {
      run(null, () => window.__TAURI__.core.invoke("open_detached_dialog", {
        extId: spec.ext,
        dialogKey: spec.dialog,
        title: spec.label,
        width: spec.window_width,
        height: spec.window_height,
        alwaysOnTop: !!spec.detached,
      }), `打开「${spec.label}」`);
      return;
    }
    const mod = scripts.get(spec.ext);
    if (!mod?.open) {
      showMessage({ title: "扩展", text: `扩展 ${spec.ext} 没有提供 open()，无法打开「${spec.label}」`, level: "warning" });
      return;
    }
    run(null, () => mod.open(spec.dialog));
  }
}

/** 像点按钮一样打开扩展的子窗口（MCP desktop_open_extension）；只认 dialog 按钮，不替用户执行 call 按钮 */
export function openDialogButton(ext, key) {
  const hit = buttons.find(({ spec }) => spec.ext === ext && spec.dialog && (!key || spec.key === key));
  if (hit) onButton(hit.spec, hit.button);
  else console.warn(`扩展 ${ext} 没有可打开的子窗口按钮：${key || "（未指定）"}`);
}

export function openExtension(extId) {
  const dialogEntry = buttons.find(({ spec }) => spec.ext === extId && spec.dialog);
  if (dialogEntry) {
    if (!canOpenDetached(dialogEntry.spec) && !scripts.get(extId)?.open) {
      throw new Error(`扩展 ${extId} 没有提供 open()`);
    }
    onButton(dialogEntry.spec, dialogEntry.button);
    return;
  }
  const panelId = `panel:${extId}`;
  if (document.querySelector(`[data-widget-id="${panelId}"]`)) {
    layout.setVisible(panelId, true);
    layout.navigateTo(panelId, "smooth");
    return;
  }
  throw new Error(`扩展 ${extId} 未加载或没有可打开的界面`);
}

export function isExtensionDetached(extId) {
  return buttons.some(({ spec }) => spec.ext === extId && spec.dialog && (spec.detached || canOpenDetached(spec)));
}

// ---------------------------------------------------------------- 挂载

async function fetchText(url) {
  const res = await fetch(url);
  if (!res.ok) throw new Error(`${url} 加载失败（${res.status}）`);
  return res.text();
}

/** 面板片段里的大块区域是可以自由排版的分页；右键菜单之类的浮层不算 */
function isPanelWidget(el) {
  return !el.matches("menu, .context-menu, dialog");
}

function markPanelWidget(el, ext) {
  el.dataset.widgetId = `panel:${ext.id}`;
  el.dataset.widgetLabel = el.dataset.widgetLabel || ext.name;   // 面板可以自己起名（如 AI_chat）
  el.dataset.appearance = ext.web.appearance || "glass";
  el.dataset.layoutParticipation = ext.web.layout || "managed";
}

/** 把一段 HTML 追加到 container，返回新加进去的顶层元素 */
function appendHtml(container, html) {
  const before = new Set(container.children);
  container.insertAdjacentHTML("beforeend", html);
  return [...container.children].filter((el) => !before.has(el));
}

const STYLE_TIMEOUT = 3000;   // 运行中更新等新样式表最多这么久（毫秒），超时照样往下换

/** 加上扩展的样式表；loaded 在样式表加载完（或加载失败、超时）时兑现 */
function addStyle(ext) {
  const link = document.createElement("link");
  link.rel = "stylesheet";
  link.href = ext.web.style;
  link.dataset.ext = ext.id;
  const loaded = new Promise((resolve) => {
    const done = () => {
      clearTimeout(timer);
      resolve();
    };
    const timer = setTimeout(done, STYLE_TIMEOUT);
    link.addEventListener("load", done, { once: true });
    link.addEventListener("error", done, { once: true });
  });
  document.head.append(link);
  return { link, loaded };
}

async function startScript(ext) {
  if (!ext.web.script) return;
  const mod = await import(ext.web.script);
  scripts.set(ext.id, mod);
  await mod.init?.();
}

// 挂载一个扩展的网页部分；失败只影响这个扩展
async function mountWeb(ext) {
  const { web } = ext;
  const owned = { styles: [], dialogs: [], panels: [] };
  nodes.set(ext.id, owned);
  described.set(ext.id, ext);
  if (web.style) owned.styles.push(addStyle(ext).link);
  if (web.html) owned.dialogs = appendHtml($("#extension-dialogs"), await fetchText(web.html));
  if (web.panel) {
    owned.panels = appendHtml($("#panels"), await fetchText(web.panel));
    for (const el of owned.panels) if (isPanelWidget(el)) markPanelWidget(el, ext);
  }
  await startScript(ext);
}

export function applyState(patch) {
  Object.assign(state, patch);
  // 通用渲染：ini 里 active_state / busy_state / lock_state 声明的按钮状态
  for (const { spec, button } of buttons) {
    let label = spec.label;
    if (spec.active_state) {
      const active = !!state[spec.active_state];
      if (active && spec.active_label) label = spec.active_label;
      button.classList.toggle("is-active", active);
    }
    const busy = spec.busy_state && !!state[spec.busy_state];
    if (busy) label = spec.busy_label || "生成中...";
    button.textContent = label;
    setLocked(button, busy || (spec.lock_state && !!state[spec.lock_state]));
  }
  for (const [id, mod] of scripts) {
    try {
      mod.onState?.(state);
    } catch (e) {
      console.error(`扩展 ${id} onState 出错`, e);
    }
  }
}

export async function mountAll() {
  const list = await call("extensions_list");
  renderGroups(list.categories);
  // skipped：后台在非 Windows 上跳过的扩展（导入不了 Win32），不算加载失败，不弹提示
  const failed = list.extensions.filter((e) => e.status !== "mounted" && e.status !== "skipped");
  for (const ext of list.extensions.filter((e) => e.status === "mounted")) {
    try {
      await mountWeb(ext);
    } catch (e) {
      failed.push({ ...ext, error: `界面加载失败：${e.message}` });
    }
  }
  if (failed.length) {
    toast(`${failed.length} 个扩展没有加载成功，详情见弹窗`);
    console.warn("扩展加载失败", failed);
  }
}

// ---------------------------------------------------------------- 运行中更新：就地换成新版本

/** 新版本的按钮按分类找分页：分类在页面上要已经有分页（新分类要整页重新加载才排得进去） */
function groupRow(category) {
  return document.querySelector(`[data-widget-id="${CSS.escape(`group:${category}`)}"] .btns`);
}

/**
 * 先把新版本准备好（取回 HTML、检查结构），换不了就返回原因，什么都不动，由调用方整页重新加载：
 * 结构变了（分页多了、少了，按钮换了分类），或者正在跑的旧脚本没有导出 dispose——
 * 它挂的监听、计时器、on() 订阅、往页面里加的节点没法释放，就地换会和新版本的 init 叠成两份。
 */
async function prepareRemount(ext, list) {
  const old = described.get(ext.id);
  if (!old) return { reason: "新扩展" };
  if (!canRemount(ext.id)) return { reason: "扩展没有 dispose" };
  const specs = list.categories.flatMap((c) => c.buttons.map((spec) => ({ spec, category: c.name })))
    .filter(({ spec }) => spec.ext === ext.id);
  if (specs.some(({ category }) => !groupRow(category))) return { reason: "按钮换了分类" };
  const dialogsHtml = ext.web.html ? await fetchText(ext.web.html) : "";
  const panelHtml = ext.web.panel ? await fetchText(ext.web.panel) : "";
  const template = document.createElement("template");
  template.innerHTML = panelHtml;
  const newWidgets = [...template.content.children].filter(isPanelWidget);
  const oldWidgets = (nodes.get(ext.id)?.panels || []).filter((el) => el.isConnected && isPanelWidget(el));
  if (newWidgets.length !== oldWidgets.length || newWidgets.length > 1) return { reason: "分页数量变了" };
  if ((ext.web.layout || "managed") !== (old.web.layout || "managed")) return { reason: "排版方式变了" };
  return { specs, dialogsHtml, template, oldWidgets };
}

/** 这个扩展现在的版本能不能就地换：挂着的界面脚本要导出 dispose（没有界面脚本的也行）。更新子窗口按它预告怎么生效 */
export function canRemount(extId) {
  const running = scripts.get(extId);
  return !running || typeof running.dispose === "function";
}

function swapButtons(extId, specs) {
  const keep = new Map(buttons.filter(({ spec }) => spec.ext === extId).map((entry) => [entry.spec.key, entry]));
  for (const { spec, category } of specs) {
    const entry = keep.get(spec.key);
    if (entry) {
      // 按钮元素留着：用户拖到别的分页的位置不丢
      setButtonSpec(entry, spec);
      keep.delete(spec.key);
    } else {
      const added = makeButton(spec);
      groupRow(category).append(added.button);
      buttons.push(added);
    }
  }
  const removed = new Set(keep.values());
  for (const entry of removed) entry.button.remove();
  buttons = buttons.filter((entry) => !removed.has(entry));
}

/**
 * 把一个已经在后台重新挂载过的扩展换成新版本：先加载新样式表 → 释放旧脚本 → 换子窗口、面板内容和按钮 →
 * 起新脚本 → 新分页根元素装上宿主控件。顺序和启动时一致：init() 看到的分页根元素还没有拖动条这些宿主控件。
 * 分页保留原来的位置、大小、折叠状态和标题。返回 { ok: true } 或 { ok: false, reason }（这时没动页面，要整页重新加载）。
 */
export async function remount(ext, list) {
  const prepared = await prepareRemount(ext, list);
  if (prepared.reason) return { ok: false, reason: prepared.reason };
  const owned = nodes.get(ext.id);
  // 新样式表先加载好再撤旧的：新地址带代次、没有缓存，先撤旧的会闪一下没样式的样子，init 也会量到没样式时的大小
  const style = ext.web.style ? addStyle(ext) : null;
  if (style) await style.loaded;
  const mod = scripts.get(ext.id);
  scripts.delete(ext.id);
  try {
    await mod?.dispose?.("extension-update");
  } catch (error) {
    console.error(`扩展 ${ext.id} dispose 出错`, error);
  }
  for (const link of owned.styles) link.remove();
  for (const el of owned.dialogs) {
    if (el.open) el.close?.();
    el.remove();
  }
  const fresh = { styles: style ? [style.link] : [], dialogs: [], panels: [] };
  nodes.set(ext.id, fresh);
  described.set(ext.id, ext);
  if (prepared.dialogsHtml) fresh.dialogs = appendHtml($("#extension-dialogs"), prepared.dialogsHtml);
  // 面板：浮层（右键菜单等）直接换；分页的根元素交给排版换，位置大小不动，宿主控件等 init 之后再装
  const widgetId = `panel:${ext.id}`;
  const incoming = [...prepared.template.content.children];
  let swapped = false;
  for (const el of owned.panels) if (!prepared.oldWidgets.includes(el)) el.remove();
  for (const el of incoming) {
    if (isPanelWidget(el)) {
      markPanelWidget(el, ext);
      if (layout.replaceWidget(widgetId, el)) swapped = true;
      else if (prepared.oldWidgets[0]) prepared.oldWidgets[0].replaceWith(el);   // 排版还没接手这个分页：直接换元素
      else $("#panels").append(el);
    } else {
      $("#panels").append(el);
    }
    fresh.panels.push(el);
  }
  swapButtons(ext.id, prepared.specs);
  pages.applyTitles();
  try {
    await startScript(ext);
  } finally {
    // init 出错也要装上控件：页面接着会整体重新加载，但在那之前分页不能是一块拖不动的空壳
    if (swapped) layout.adoptWidget(widgetId);
  }
  applyState({});
  return { ok: true };
}
