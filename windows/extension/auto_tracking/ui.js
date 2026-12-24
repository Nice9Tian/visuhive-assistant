import { call, on } from "/api.js";
import { run, toast } from "/ui.js";
import * as stick from "/stick.js";

// 没有壳（普通浏览器、Linux 上的 devserver）时返回失败的 Promise，调用方的 .catch 照常接住。
const invoke = (cmd, args = {}) => window.__TAURI__?.core
  ? window.__TAURI__.core.invoke(cmd, args)
  : Promise.reject(new Error("自动追踪只在桌面版里可用"));
const frames = new Map();
let rules = { autoAdd: false, targets: [], blocked: [] };
let enabled = false;
let pollTimer = null;
let syncFrame = 0;
let geometry = window.__winautoGeometry || null;
let controls = null;
let menuTarget = null;
let disposed = false;
let lifecycleAbort = null;
let trackingEpoch = 0;

const norm = (value) => String(value || "").toLocaleLowerCase();
const fingerprint = (candidate) => ({ exe: candidate.exe || "", class: candidate.class || "" });
const keyOf = (value) => `${norm(value.exe)}\n${value.class || value.cls || ""}`;
const exeName = (exe) => String(exe || "").replace(/^.*[\\/]/, "");
const hasRule = (list, candidate) => list.some((rule) => keyOf(rule) === keyOf(candidate));

function updateButton() {
  if (!controls) return;
  const button = controls.querySelector("[data-tracking-toggle]");
  button.classList.toggle("is-active", enabled);
  button.textContent = enabled ? `停止追踪（${frames.size}）` : "自动追踪";
}

function screenRectToCanvas(rect) {
  const main = document.querySelector("main").getBoundingClientRect();
  const scale = geometry?.scale || devicePixelRatio || 1;
  const wx = geometry ? geometry.window.x : 0;
  const wy = geometry ? geometry.window.y : 0;
  return {
    x: Math.round((rect.x - wx) / scale - main.left),
    y: Math.round((rect.y - wy) / scale - main.top),
    w: Math.max(120, Math.round(rect.w / scale)),
    h: Math.max(60, Math.round(rect.h / scale)),
  };
}

function createFrame(candidate) {
  if (frames.has(candidate.hwnd)) return frames.get(candidate.hwnd);
  const frame = document.createElement("div");
  frame.className = "tracking-frame";
  frame.dataset.hostOverlay = "";
  frame.dataset.trackingHwnd = String(candidate.hwnd);
  const head = document.createElement("div");
  head.className = "tracking-head";
  const title = document.createElement("strong");
  title.textContent = candidate.title || exeName(candidate.exe) || "窗口";
  const fold = document.createElement("button");
  fold.type = "button"; fold.title = "临时收起"; fold.textContent = "⌃";
  const close = document.createElement("button");
  close.type = "button"; close.title = "关闭窗口"; close.textContent = "×";
  head.append(title, fold, close);
  frame.append(head);
  const rect = screenRectToCanvas(candidate.rect);
  Object.assign(frame.style, { left: `${rect.x}px`, top: `${rect.y}px`, width: `${rect.w}px`, height: `${rect.h}px` });
  document.querySelector("main").append(frame);
  const item = { candidate: structuredClone(candidate), frame, folded: false, size: { w: rect.w, h: rect.h } };
  frames.set(candidate.hwnd, item);
  fold.addEventListener("click", (event) => {
    event.stopPropagation();
    item.folded = !item.folded;
    frame.classList.toggle("is-folded", item.folded);
    fold.textContent = item.folded ? "⌄" : "⌃";
    fold.title = item.folded ? "从记录位置展开" : "临时收起";
    scheduleSync();
  });
  close.addEventListener("click", (event) => {
    event.stopPropagation();
    run(close, async () => {
      const c = item.candidate;
      const closed = await invoke("tracking_close", { hwnd: c.hwnd, pid: c.pid, createdAt: c.createdAt });
      if (!closed) throw new Error("窗口已经不在追踪列表中");
      removeFrame(c.hwnd, false);
    }, "关闭追踪窗口");
  });
  frame.addEventListener("contextmenu", (event) => {
    event.preventDefault(); event.stopPropagation();
    openMenu(item, event.clientX, event.clientY);
  });
  updateButton();
  scheduleSync();
  return item;
}

async function removeFrame(hwnd, release = true) {
  const item = frames.get(hwnd);
  if (!item) return;
  frames.delete(hwnd);
  item.frame.remove();
  if (release) {
    const c = item.candidate;
    await invoke("tracking_release", { hwnd: c.hwnd, pid: c.pid, createdAt: c.createdAt }).catch(() => {});
  }
  updateButton();
}

function syncNow() {
  syncFrame = 0;
  if (!enabled || !geometry || !frames.size) return;
  const scale = geometry.scale || 1;
  const items = [...frames.values()].map((item) => {
    const rect = item.frame.getBoundingClientRect();
    return {
      hwnd: item.candidate.hwnd, pid: item.candidate.pid, createdAt: item.candidate.createdAt,
      x: Math.round(geometry.window.x + rect.left * scale),
      y: Math.round(geometry.window.y + rect.top * scale),
      w: Math.round(item.size.w * scale), h: Math.round(item.size.h * scale), visible: !item.folded,
    };
  });
  invoke("tracking_apply", { items }).then((result) => {
    for (const failed of result?.items || []) {
      if (!failed.ok && !/隐藏或最小化/.test(failed.error || "")) removeFrame(failed.hwnd, false);
    }
  }).catch((error) => toast(`自动追踪同步失败：${error}`));
}

function scheduleSync() {
  if (!syncFrame) syncFrame = requestAnimationFrame(syncNow);
}

async function listCandidates() {
  if (!window.__TAURI__?.core) return [];
  // Keep our own folded windows in the directory; new hidden windows still fail attachable.
  const windows = await invoke("window_list", { includeHidden: true });
  return windows.filter((candidate) => !candidate.managed && (frames.has(candidate.hwnd) || candidate.attachable)
    && Number.isSafeInteger(candidate.hwnd) && candidate.hwnd > 0 && Number.isSafeInteger(candidate.pid) && candidate.pid > 0
    && Number.isFinite(candidate.createdAt) && candidate.createdAt > 0);
}

async function reconcile() {
  if (!enabled || disposed) return;
  const epoch = trackingEpoch;
  clearTimeout(pollTimer); pollTimer = null;
  const candidates = await listCandidates();
  if (epoch !== trackingEpoch || !enabled || disposed) return;
  const byHwnd = new Map(candidates.map((candidate) => [candidate.hwnd, candidate]));
  for (const hwnd of [...frames.keys()]) if (!byHwnd.has(hwnd)) await removeFrame(hwnd);
  if (epoch !== trackingEpoch || !enabled || disposed) return;
  let changed = false;
  for (const candidate of candidates) {
    if (hasRule(rules.blocked, candidate)) continue;
    let matched = hasRule(rules.targets, candidate);
    if (!matched && rules.autoAdd) {
      rules.targets.push(fingerprint(candidate));
      matched = changed = true;
    }
    if (matched && !frames.has(candidate.hwnd)) createFrame(candidate);
  }
  if (changed) saveRules().catch((error) => toast(`追踪规则没保存：${error.message || error}`));
  pollTimer = setTimeout(() => reconcile().catch((error) => toast(`自动追踪：${error.message || error}`)), 1000);
}

async function setEnabled(value) {
  value = !!value;
  if (value === enabled) return;
  ++trackingEpoch;
  enabled = value;
  clearTimeout(pollTimer); pollTimer = null;
  if (!enabled) {
    const pending = [...frames.keys()].map((hwnd) => removeFrame(hwnd));
    await Promise.allSettled(pending);
    await invoke("tracking_release_all").catch(() => {});
  } else {
    await reconcile();
  }
  updateButton();
}

async function saveRules() {
  rules = await call("auto_tracking_set", {
    autoAdd: !!rules.autoAdd, targets: rules.targets, blocked: rules.blocked,
  });
  return rules;
}

async function renderSettings() {
  const root = document.querySelector("#tracking-candidates");
  const candidates = await listCandidates();
  root.replaceChildren();
  if (!candidates.length) {
    root.textContent = "当前没有可追踪的独立窗口";
    return;
  }
  for (const candidate of candidates) {
    const row = document.createElement("label");
    row.className = "tracking-candidate";
    const checked = hasRule(rules.targets, candidate);
    const blocked = hasRule(rules.blocked, candidate);
    if (blocked) row.classList.add("is-blocked");
    const input = document.createElement("input");
    input.type = "checkbox"; input.checked = checked; input.disabled = blocked;
    input.dataset.key = keyOf(candidate);
    const main = document.createElement("span"); main.className = "tracking-candidate-main";
    const title = document.createElement("div"); title.className = "tracking-candidate-title"; title.textContent = candidate.title;
    const meta = document.createElement("div"); meta.className = "tracking-candidate-meta";
    meta.textContent = `${exeName(candidate.exe)} · ${candidate.class}`; main.append(title, meta);
    const state = document.createElement("span"); state.textContent = blocked ? "不再追踪" : checked ? "已选择" : "";
    row.dataset.exe = candidate.exe; row.dataset.class = candidate.class;
    row.append(input, main, state); root.append(row);
  }
}

async function openSettings() {
  document.querySelector("#tracking-auto-add").checked = !!rules.autoAdd;
  await renderSettings();
  document.querySelector("#tracking-dialog").showModal();
}

function openMenu(item, x, y) {
  const menu = document.querySelector("#tracking-menu");
  menuTarget = item;
  menu.hidden = false;
  menu.style.left = `${Math.max(8, Math.min(innerWidth - menu.offsetWidth - 8, x))}px`;
  menu.style.top = `${Math.max(8, Math.min(innerHeight - menu.offsetHeight - 8, y))}px`;
}

function injectControls() {
  if (controls || disposed) return;
  const row = document.querySelector(".stick-home .stick-actions");
  if (!row) return;
  controls = document.createElement("span"); controls.className = "tracking-controls";
  controls.innerHTML = '<button type="button" data-tracking-toggle>自动追踪</button><button type="button" data-tracking-settings title="追踪设置">▾</button>';
  controls.querySelector("[data-tracking-toggle]").addEventListener("click", async () => {
    if (!enabled && !rules.targets.length && !rules.autoAdd) { await openSettings(); return; }
    await setEnabled(!enabled);
  });
  controls.querySelector("[data-tracking-settings]").addEventListener("click", () => openSettings().catch((e) => toast(e.message || String(e))));
  row.append(controls);
  updateButton();
}

export async function init() {
  if (lifecycleAbort) await dispose();
  // A WebView reload can abandon the previous JS context before async disposal completes.
  // Recover only windows registered with this host's transient tracker.
  await invoke("tracking_release_all").catch(() => {});
  disposed = false;
  lifecycleAbort = new AbortController();
  const listen = { signal: lifecycleAbort.signal };
  window.addEventListener("pagehide", () => { void dispose(); }, listen);
  rules = await call("auto_tracking_get");
  // Agent 经 MCP 改了规则：换用后台存下的那份，开着追踪时马上按新规则对一遍
  const offRules = on("auto_tracking_rules", (value) => {
    rules = value;
    if (enabled) reconcile().catch((error) => toast(`自动追踪：${error.message || error}`));
  });
  lifecycleAbort.signal.addEventListener("abort", offRules, { once: true });
  const ready = () => injectControls();
  window.addEventListener("winauto-stick-ready", ready, { once: true, signal: lifecycleAbort.signal });
  if (stick.isReady()) injectControls();
  window.addEventListener("winauto-geometry", (event) => { geometry = event.detail; scheduleSync(); }, listen);
  document.addEventListener("scroll", scheduleSync, { capture: true, signal: lifecycleAbort.signal });
  window.addEventListener("resize", scheduleSync, listen);
  document.querySelector("#tracking-refresh").addEventListener("click", () => renderSettings().catch((e) => toast(e.message || String(e))), listen);
  document.querySelector("#tracking-save").addEventListener("click", () => run(document.querySelector("#tracking-save"), async () => {
    const selected = [...document.querySelectorAll("#tracking-candidates .tracking-candidate")]
      .filter((row) => row.querySelector("input").checked)
      .map((row) => ({ exe: row.dataset.exe, class: row.dataset.class }));
    rules.autoAdd = document.querySelector("#tracking-auto-add").checked;
    rules.targets = selected;
    await saveRules();
    document.querySelector("#tracking-dialog").close();
    if (enabled) await reconcile();
    updateButton();
  }, "保存追踪设置"), listen);
  document.querySelector("#tracking-menu").addEventListener("click", async (event) => {
    const action = event.target.closest("button")?.dataset.action;
    const item = menuTarget; document.querySelector("#tracking-menu").hidden = true; menuTarget = null;
    if (!item || !action) return;
    const rule = fingerprint(item.candidate);
    rules.targets = rules.targets.filter((entry) => keyOf(entry) !== keyOf(rule));
    if (action === "block" && !hasRule(rules.blocked, rule)) rules.blocked.push(rule);
    await saveRules(); await removeFrame(item.candidate.hwnd);
  }, listen);
}

export async function dispose() {
  ++trackingEpoch;
  disposed = true; enabled = false;
  lifecycleAbort?.abort(); lifecycleAbort = null;
  clearTimeout(pollTimer); pollTimer = null;
  if (syncFrame) cancelAnimationFrame(syncFrame); syncFrame = 0;
  for (const item of frames.values()) item.frame.remove();
  frames.clear(); controls?.remove(); controls = null;
  await invoke("tracking_release_all").catch(() => {});
}
