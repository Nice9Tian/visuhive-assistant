// 贴住窗口：把别的程序的窗口贴到组件上当分页用（Win32 那半边在壳里，shell/src-tauri/src/stick.rs）。
//   - 「贴住窗口」分页里的「捕捉窗口」列出系统当前的窗口，勾选后贴住：每个窗口一块底板（分页），窗口盖在底板的内容区上
//   - 底板和别的分页一样能拖动、拉伸、收起（layout.js），窗口每帧跟着底板走；页面滚动时一起滚
//   - 底板标题栏：「独立窗口」把窗口还原成普通窗口，底板收成一条留着，标题栏换成「贴回」，点了再贴回来；
//     「最大化」可从钉住态或独立态进入沉浸显示，再次点击由 Windows 还原，并在钉住态精确同步回最新底板；
//     「收起」只留标题栏，窗口藏起来；右上角「×」才是彻底去掉（窗口还原成独立窗口，不再记录）
//   - 窗口没了（程序退出）或被程序自己藏起来：底板自动收起成一条，标题栏出现「激活程序」，
//     点了重新启动 exe（窗口还在就只是显示出来）、等窗口出现再贴回来
//   - 用户拖窗口自己的标题栏、拉它的边：底板跟着窗口走；点了它的最小化：当作收起
//   - 滚动：有贴住的窗口时接管滚轮，自己按帧做平滑滚动，每帧先滚页面、再把新位置报给壳，窗口和分页同一帧动。
//     桌面空白处的滚轮页面收不到，壳用钩子截到后以 winauto-wheel 事件转过来；光标在贴住的窗口上时，用户点进它之前也滚画布，
//     点进去以后滚轮归那个程序，点回组件或别处后恢复（按住 Alt 一律滚画布）
// 贴住的窗口存在 ui.json 的 sticks：[{id, exe, title, cls, label, released}]（released：用户点过「独立窗口」，启动时不自动贴）；
// 底板的位置大小、收起状态和别的分页一样存在 layout / folds

import { call } from "./api.js";
import { $, run, toast } from "./ui.js";
import * as layout from "./layout.js";
import { selectWindowCandidate, validateWindowCandidate } from "./window_matching.js";

const HOME_ID = "stick:home";
const LAUNCH_WAIT = 40000;   // 激活程序后等它的窗口出现的最长时间（毫秒）
const SCROLL_EASE = 0.3;     // 平滑滚动：每帧走完剩余距离的这个比例
const MIN_BODY = 8;          // 内容区比这还小（收起、藏起来）就把窗口藏起来
const PLATE_MARGIN = 60;     // 新贴的底板最大只到屏幕可用区域再往里这么多（CSS 像素），最大化的窗口也能放下

let settings = null;
let getGeometry = () => null;
let sticks = [];             // [{ id, exe, title, cls, label, released, hwnd, dead, el, body }]
let started = false;

const invoke = (cmd, args) => window.__TAURI__.core.invoke(cmd, args);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const sameExe = (a, b) => (a || "").toLowerCase() === (b || "").toLowerCase();
const exeName = (exe) => (exe || "").replace(/^.*[\\/]/, "").replace(/\.exe$/i, "");
const iconUrl = (exe) => `/stick/icon?exe=${encodeURIComponent(exe || "")}`;

/** 宿主快照使用的权威原生绑定；不从标题/exe 反推。解绑或进程销毁后不会出现在结果中。 */
export function nativeBindings() {
  return sticks
    .filter((s) => s.hwnd && !s.released)
    .map((s) => ({ pageId: `stick:${s.id}`, hwnd: s.hwnd, pid: s.pid || null,
      createdAt: s.createdAt || null, generation: s.generation || null,
      validatorId: s.validatorId || null, stableIdentity: s.stableIdentity || null }));
}

function stickFor(pageId) {
  return sticks.find((item) => `stick:${item.id}` === pageId) || null;
}

/** 为账号型 Extension 建立可持久恢复的离线占位页；不会枚举或附着任何窗口。 */
export async function createAccountPlaceholder({ id, label, exe = "", validatorId, stableIdentity, accountName = "", accountState = "unknown" } = {}) {
  if (!settings) throw new Error("贴窗宿主尚未就绪；请等待 winauto-stick-ready");
  const rawId = String(id || "").trim();
  const safeLabel = String(label || stableIdentity || rawId).trim();
  if (!rawId || !safeLabel || !validatorId || !stableIdentity) throw new Error("账号占位页缺少 id、label、validatorId 或 stableIdentity");
  if (!/^[a-zA-Z0-9._:-]{1,120}$/.test(rawId)) throw new Error("账号占位页 id 不合法");
  const pageId = `stick:${rawId}`;
  const existing = stickFor(pageId);
  if (existing) {
    if (existing.validatorId !== validatorId || existing.stableIdentity !== stableIdentity) throw new Error("占位页身份与已有记录不一致");
    await updateAccountPlaceholder(pageId, safeLabel, accountName || existing.accountName);
    return { pageId, created: false };
  }
  const s = { id: rawId, exe, title: "", cls: "", label: safeLabel, released: false, hwnd: null, dead: true,
    validatorId, stableIdentity, accountName: String(accountName || safeLabel).trim(), accountState };
  const el = makePlate(s);
  sticks.push(s);
  $("#groups").append(el);
  // Extension.init 发生在首次 layout.setup 之前；运行期新增则交给 addWidget 即时挂载。
  if (document.body.classList.contains("free-layout")) {
    layout.addWidget({ id: pageId, label: safeLabel, el }, { w: 360, h: 280 }, "free");
  }
  setDead(s, true);
  await saveSticks();
  return { pageId, created: true };
}

export async function updateAccountPlaceholder(pageId, label, accountName = undefined) {
  const s = stickFor(pageId);
  const value = String(label || "").trim();
  if (!s || !value) throw new Error("找不到占位页或标题为空");
  s.label = value;
  if (accountName !== undefined) s.accountName = String(accountName || "").trim();
  s.el.dataset.widgetLabel = value;
  s.el.querySelector("h2").textContent = value;
  layout.setLabel(pageId, value);
  await saveSticks();
  return { pageId, label: value };
}

/**
 * 专项验证器通过后再请求原子附着。壳会重验 PID/创建时间并返回 generation；
 * 如果请求已被更新提议取代，只按该 generation 释放迟到结果，不会碰新一代绑定。
 */
export async function attachValidatedCandidate(pageId, proposal = {}) {
  const s = stickFor(pageId);
  if (!s || !s.validatorId || !s.stableIdentity) throw new Error("找不到带稳定身份的账号占位页");
  if (proposal.validatorId !== s.validatorId || proposal.stableIdentity !== s.stableIdentity) throw new Error("附着提议身份与占位页不一致");
  const candidate = proposal.window || proposal.candidate || {};
  const hwnd = Number(candidate.hwnd || 0);
  const pid = Number(candidate.pid || 0);
  const createdAt = Number(candidate.createdAt || candidate.processCreatedAt || 0);
  if (!hwnd || !pid || !Number.isFinite(createdAt) || createdAt <= 0) throw new Error("附着提议缺少 HWND/PID/创建时间");
  const request = (s.attachRequest || 0) + 1;
  s.attachRequest = request;
  const validation = await validateWindowCandidate(candidate, s, { phase: "validated-attach", proposalId: proposal.proposalId || null });
  if (!validation.accept) throw new Error(`候选窗口验证失败：${validation.reason}`);
  if (request !== s.attachRequest) throw new Error("附着提议已过期");
  const receipt = await invoke("stick_attach_validated", { hwnd, pid, createdAt });
  const generation = Number(receipt?.generation || 0);
  if (!generation || receipt.pid !== pid || Math.abs(Number(receipt.createdAt || 0) - createdAt) > 0.001) {
    if (generation) await invoke("stick_detach_generation", { hwnd, generation }).catch(() => {});
    throw new Error("宿主附着回执与提议实例不一致");
  }
  if (request !== s.attachRequest || stickFor(pageId) !== s) {
    await invoke("stick_detach_generation", { hwnd, generation }).catch(() => {});
    throw new Error("附着完成时提议已过期");
  }
  if (s.hwnd && s.generation && (s.hwnd !== hwnd || s.generation !== generation)) {
    await invoke("stick_detach_generation", { hwnd: s.hwnd, generation: s.generation }).catch(() => {});
    if (request !== s.attachRequest || stickFor(pageId) !== s) {
      await invoke("stick_detach_generation", { hwnd, generation }).catch(() => {});
      throw new Error("替换旧绑定时提议已过期");
    }
  }
  s.hwnd = hwnd;
  s.minSize = null;   // 换了窗口：最小尺寸等壳重新报
  s.pid = pid;
  s.createdAt = createdAt;
  s.generation = generation;
  s.title = receipt.title || candidate.title || s.title;
  s.cls = receipt.class || candidate.class || candidate.cls || s.cls;
  if (receipt.exe || candidate.exe) s.exe = receipt.exe || candidate.exe;
  s.accountState = validation.accountState;
  setReleased(s, false);
  setDead(s, false);
  await saveSticks();
  if (request !== s.attachRequest || stickFor(pageId) !== s) {
    await invoke("stick_detach_generation", { hwnd, generation }).catch(() => {});
    if (s.hwnd === hwnd && s.generation === generation) {
      s.hwnd = null; s.pid = null; s.createdAt = null; s.generation = null;
      setDead(s, true);
    }
    throw new Error("保存绑定时提议已过期");
  }
  return { pageId, attached: true, hwnd, pid, createdAt, generation, validation,
    proposalId: proposal.proposalId || null };
}

export function cancelValidatedAttach(pageId) {
  const s = stickFor(pageId);
  if (!s) return false;
  s.attachRequest = (s.attachRequest || 0) + 1;
  return true;
}

/** 状态机拒绝一个已返回的回执时，按 pageId + generation 条件释放；旧回执不能拆新绑定。 */
export async function releaseValidatedAttachment(pageId, receipt = {}) {
  const s = stickFor(pageId);
  const hwnd = Number(receipt.hwnd || 0);
  const generation = Number(receipt.generation || 0);
  if (!s || !hwnd || !generation || receipt.pageId !== pageId) return false;
  const released = await invoke("stick_detach_generation", { hwnd, generation });
  if (released && stickFor(pageId) === s && s.hwnd === hwnd && Number(s.generation) === generation) {
    s.hwnd = null; s.pid = null; s.createdAt = null; s.generation = null;
    setDead(s, true);
    await saveSticks();
  }
  return !!released;
}

export async function centerUnattachedWindow(candidate = {}) {
  const hwnd = Number(candidate.hwnd || 0);
  const pid = Number(candidate.pid || 0);
  const createdAt = Number(candidate.createdAt || candidate.processCreatedAt || 0);
  if (!hwnd || !pid || !createdAt) throw new Error("居中请求缺少 HWND/PID/创建时间");
  return invoke("center_unattached_window", { hwnd, pid, createdAt });
}

/** main.js 在扩展都挂上之后、layout.setup 之前调用：建「贴住窗口」分页和保存过的底板（此时都还没贴上窗口） */
export function mountSaved(uiSettings, geometry) {
  settings = uiSettings;
  getGeometry = geometry;
  const root = $("#groups");
  root.append(makeHome());
  for (const saved of settings.sticks || []) {
    const s = { ...saved, released: !!saved.released, hwnd: null, dead: true };
    sticks.push(s);
    root.append(makePlate(s));
  }
}

/** layout.setup 之后调用：把保存过的底板贴回还开着的窗口（用户放成独立窗口的不贴），开始同步位置、接管滚动 */
export async function start() {
  if (!window.__TAURI__?.core) {
    started = true;
    window.dispatchEvent(new CustomEvent("winauto-stick-ready"));
    return;
  }
  const wins = await invoke("stick_list");
  const taken = new Set();
  for (const s of sticks) {
    if (s.released) {
      setReleased(s, true);
      continue;
    }
    const selected = await pickWindow(s, wins, taken, "startup");
    if (!selected) {
      setDead(s, true);
      continue;
    }
    const { candidate: win, validation } = selected;
    taken.add(win.hwnd);
    try {
      await attachTo(s, win, validation);
    } catch (e) {
      toast(`「${s.label}」没贴上：${e.message || e}`);
      setDead(s, true);
    }
  }
  bindEvents();
  setupSync();
  setupScroll();
  // 右上角「×」：彻底去掉（窗口还原，不再记录）
  layout.onClose((id) => {
    const s = sticks.find((x) => `stick:${x.id}` === id);
    if (!s) return false;
    run(null, () => remove(s), "去掉底板");
    return true;
  });
  started = true;
  window.dispatchEvent(new CustomEvent("winauto-stick-ready"));
}

export function isReady() { return started; }

/** 左侧任务栏用：所有钉住的窗口（含放成独立窗口的、程序已退出的），不含「窗口设置」分页 */
export function pinnedWindows() {
  return sticks.map((s) => ({
    pageId: `stick:${s.id}`, hwnd: s.hwnd || null, label: s.label, title: s.title || "", exe: s.exe || "",
    released: !!s.released, dead: !!s.dead,
  }));
}

/**
 * 左侧任务栏用：按句柄钉住一个窗口，返回它的分页 id。已经钉住的直接返回原分页；
 * 只接受壳 stick_list 当前列出的窗口（和「钉住窗口」对话框同一份名单），验证器照常把关。
 */
export async function pinWindow(hwnd) {
  if (!started || !settings) throw new Error("窗口设置还没准备好");
  const existing = sticks.find((s) => s.hwnd && s.hwnd === hwnd);
  if (existing) return `stick:${existing.id}`;
  const win = (await invoke("stick_list")).find((w) => w.hwnd === hwnd);
  if (!win) throw new Error("这个窗口现在不能钉住（可能已经关掉了）");
  const s = await stickNew(win);
  return `stick:${s.id}`;
}

// ---------------------------------------------------------------- 分页

function makeHome() {
  const card = document.createElement("div");
  card.className = "group stick-home";
  card.dataset.widgetId = HOME_ID;
  card.dataset.widgetLabel = "窗口设置";
  card.dataset.noDrop = "1";
  const h2 = document.createElement("h2");
  h2.textContent = "窗口设置";
  const row = document.createElement("div");
  row.className = "stick-actions";
  const capture = document.createElement("button");
  capture.type = "button";
  capture.textContent = "钉住窗口";
  capture.addEventListener("click", () => run(capture, openCapture, "钉住窗口"));
  const hint = document.createElement("p");
  hint.className = "hint";
  hint.textContent = "把其他程序的窗口钉成分页：随桌面一起滚动，并可在程序关闭后精准激活。";
  row.append(capture);
  card.append(h2, row, hint);
  return card;
}

const ICON_FREE = '<svg viewBox="0 0 24 24" width="14" height="14" aria-hidden="true"><path fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" d="M14 4h6v6M20 4l-8 8M11 6H6a2 2 0 0 0-2 2v10a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2v-5"/></svg>';
const ICON_FOLD = '<svg viewBox="0 0 24 24" width="14" height="14" aria-hidden="true"><path fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round" d="M6 15l6-6 6 6"/></svg>';
const ICON_PIN = '<svg viewBox="0 0 24 24" width="14" height="14" aria-hidden="true"><path fill="currentColor" d="M15.5 2.3a1 1 0 0 1 1.4 0l4.8 4.8a1 1 0 0 1 0 1.4 3 3 0 0 1-3.2.7l-2.7 2.7.3 3.7a1 1 0 0 1-.3.8l-1.4 1.4a1 1 0 0 1-1.4 0L9.8 14.6 4.7 19.7a1 1 0 0 1-1.4-1.4l5.1-5.1-3.2-3.2a1 1 0 0 1 0-1.4l1.4-1.4a1 1 0 0 1 .8-.3l3.7.3 2.7-2.7a3 3 0 0 1 .7-3.2z"/></svg>';
const ICON_MAXIMIZE = '<svg viewBox="0 0 24 24" width="14" height="14" aria-hidden="true"><path fill="none" stroke="currentColor" stroke-width="2" stroke-linejoin="round" d="M5 5h14v14H5z"/></svg>';
const ICON_RESTORE = '<svg viewBox="0 0 24 24" width="14" height="14" aria-hidden="true"><path fill="none" stroke="currentColor" stroke-width="2" stroke-linejoin="round" d="M8 8h11v11H8zM5 16V5h11v3"/></svg>';

function makePlate(s) {
  const el = document.createElement("div");
  el.className = s.dead ? "group stick dead" : "group stick";
  if (s.validatorId && s.stableIdentity) el.classList.add("account-placeholder");
  el.dataset.widgetId = `stick:${s.id}`;
  el.dataset.widgetLabel = s.label;
  el.dataset.noDrop = "1";
  el.innerHTML = `
    <div class="stick-head">
      <img class="stick-icon" alt="">
      <h2></h2>
      <button type="button" class="stick-launch" hidden>激活程序</button>
      <button type="button" class="stick-reattach" hidden title="把窗口重新贴回来">${ICON_PIN}<span>贴回</span></button>
      <button type="button" class="stick-free icon" title="还原为独立窗口（底板留着，可以再贴回来）">${ICON_FREE}</button>
      <button type="button" class="stick-maximize icon" title="最大化" aria-pressed="false">${ICON_MAXIMIZE}</button>
      <button type="button" class="widget-fold icon" data-widget-fold title="收起">${ICON_FOLD}</button>
    </div>
    <div class="stick-body"></div>`;
  if (s.validatorId && s.stableIdentity) {
    const offline = document.createElement("div");
    offline.className = "stick-account-offline";
    offline.textContent = "账号窗口离线，等待重新连接";
    el.querySelector(".stick-body").append(offline);
  }
  el.querySelector("h2").textContent = s.label;
  const icon = el.querySelector(".stick-icon");
  icon.src = iconUrl(s.exe);
  icon.onerror = () => (icon.hidden = true);
  const bind = (selector, fn, what) => {
    const btn = el.querySelector(selector);
    btn.addEventListener("click", (e) => {
      e.stopPropagation();
      run(btn, () => fn(s), what);
    });
  };
  if (s.validatorId && s.stableIdentity) {
    const login = el.querySelector(".stick-launch");
    login.textContent = "登录 / 重新连接";
    bind(".stick-launch", async () => {
      window.dispatchEvent(new CustomEvent("winauto-window-login-request", { detail: {
        pageId: `stick:${s.id}`, validatorId: s.validatorId, stableIdentity: s.stableIdentity,
        accountName: s.accountName || null,
      } }));
    }, "登录 / 重新连接");
  } else {
    bind(".stick-launch", activate, "激活程序");
  }
  bind(".stick-reattach", reattach, "贴回");
  bind(".stick-free", release, "独立窗口");
  bind(".stick-maximize", toggleMaximize, "最大化");
  s.el = el;
  s.body = el.querySelector(".stick-body");
  // 外部窗口在组件窗口下面，底板内容区平时接住点击和滚轮（滚轮滚画布）：点一下才把焦点交给窗口，
  // 壳随后发 focus 事件，这块区域改成穿透（hittest.js），焦点离开后恢复
  s.body.addEventListener("pointerdown", (event) => {
    if (!s.hwnd || s.dead || s.released || s.el.classList.contains("is-engaged")) return;
    if (onScrollbar(s.body, event)) return;   // 拖滚动条浏览窗口，不把焦点交给窗口
    event.preventDefault();
    event.stopPropagation();
    invoke("stick_engage", { hwnd: s.hwnd }).catch(() => {});
  });
  // 窗口的最小尺寸比内容区大时内容区可以滚动（见 scrollView）：滚一下就按新的偏移重新摆窗口
  s.body.addEventListener("scroll", schedule, { passive: true });
  setMaximized(s, false);
  return el;
}

/** 指针在内容区的滚动条上（内容区可滚动时，滚动条占着右边 / 下边一条） */
function onScrollbar(body, event) {
  if (!body.classList.contains("is-scrollable")) return false;
  const r = body.getBoundingClientRect();
  return event.clientX - r.left - body.clientLeft >= body.clientWidth
    || event.clientY - r.top - body.clientTop >= body.clientHeight;
}

/** 窗口的最小尺寸（壳报的物理像素，可见边界）塞不进内容区时，内容区变成可以横向 / 纵向滚动的视口：
 *  里面垫一块和窗口一样大的占位，滚动条就是浏览整个窗口的滚动条；窗口按滚动偏移反向挪，壳再把它裁到视口那一块。
 *  返回 {window, clip}（物理像素，屏幕坐标）；塞得进就返回 null，内容区恢复原样。 */
function scrollView(s, g) {
  const scale = g.scale || 1;
  const body = s.body;
  const min = s.minSize;
  const r = body.getBoundingClientRect();
  const fits = !min || (r.width * scale >= min.w && r.height * scale >= min.h);
  let space = body.querySelector(":scope > .stick-scroll-space");
  if (fits) {
    if (body.classList.contains("is-scrollable")) {
      body.classList.remove("is-scrollable");
      space?.remove();
      body.scrollLeft = 0;
      body.scrollTop = 0;
    }
    return null;
  }
  body.classList.add("is-scrollable");
  if (!space) {
    space = document.createElement("div");
    space.className = "stick-scroll-space";
    body.append(space);
  }
  const width = `${Math.ceil(min.w / scale)}px`, height = `${Math.ceil(min.h / scale)}px`;
  if (space.style.width !== width) space.style.width = width;
  if (space.style.height !== height) space.style.height = height;
  // 视口 = 内容区去掉滚动条那一条
  const left = r.left + body.clientLeft, top = r.top + body.clientTop;
  const clip = {
    x: Math.round(g.window.x + left * scale), y: Math.round(g.window.y + top * scale),
    w: Math.round(body.clientWidth * scale), h: Math.round(body.clientHeight * scale),
  };
  return {
    window: {
      x: Math.round(g.window.x + (left - body.scrollLeft) * scale),
      y: Math.round(g.window.y + (top - body.scrollTop) * scale),
      w: Math.max(min.w, clip.w), h: Math.max(min.h, clip.h),
    },
    clip,
  };
}

function setMaximized(s, maximized) {
  s.maximized = !!maximized;
  if (!s.el) return;
  s.el.classList.toggle("maximized", s.maximized);
  const button = s.el.querySelector(".stick-maximize");
  button.hidden = !!s.dead || !s.hwnd || !s.pid || !s.createdAt;
  button.title = s.maximized ? "退出最大化" : "最大化";
  button.setAttribute("aria-pressed", String(s.maximized));
  button.innerHTML = s.maximized ? ICON_RESTORE : ICON_MAXIMIZE;
}

async function toggleMaximize(s) {
  if (!s.hwnd || !s.pid || !s.createdAt || s.dead) throw new Error("窗口当前不可最大化");
  const requested = !s.maximized;
  const result = await invoke("stick_set_maximized", {
    hwnd: s.hwnd, pid: s.pid, createdAt: s.createdAt, maximized: requested,
  });
  setMaximized(s, !!result.maximized);
  if (!!result.maximized !== requested) throw new Error(requested ? "窗口拒绝最大化" : "窗口没有退出最大化");
  if (!requested) {
    lastSent = "";
    schedule();
  }
}

/** 程序不在了 / 回来了：底板收成一条并露出「激活程序」；回来了展开成上次的大小 */
function setDead(s, dead) {
  s.dead = dead;
  if (dead) s.maximized = false;
  s.el.classList.toggle("dead", dead);
  s.el.querySelector(".stick-launch").hidden = !dead || s.released;
  setMaximized(s, s.maximized);
  // 普通贴窗离线时收成标题条；账号占位页保持展开，让 Extension 显示离线/登录操作。
  layout.setFolded(`stick:${s.id}`, s.validatorId && s.stableIdentity ? false : dead || s.released);
  schedule();
}

/** 放成独立窗口 / 贴回来：放开时底板收成一条，只留「贴回」 */
function setReleased(s, released) {
  s.released = released;
  s.el.classList.toggle("released", released);
  s.el.querySelector(".stick-reattach").hidden = !released;
  s.el.querySelector(".stick-free").hidden = released;
  s.el.querySelector(".stick-launch").hidden = released || !s.dead;
  layout.setFolded(`stick:${s.id}`, released || s.dead);
  schedule();
}

function saveSticks() {
  const list = sticks.map((s) => ({
    id: s.id, exe: s.exe, title: s.title, cls: s.cls, label: s.label, released: !!s.released,
    validatorId: s.validatorId || null, stableIdentity: s.stableIdentity || null, accountName: s.accountName || null,
    accountState: s.accountState || "unknown",
  }));
  settings.sticks = list;
  return call("ui_settings_set", { sticks: list }).catch((e) => toast(`贴住的窗口没保存：${e.message}`));
}

// ---------------------------------------------------------------- 捕捉

async function openCapture() {
  const dlg = $("#stick-dialog");
  const list = $("#stick-list");
  let wins = [];
  const render = async () => {
    wins = await invoke("stick_list");
    const stuck = new Set(sticks.map((s) => s.hwnd).filter(Boolean));
    wins = wins.filter((w) => !stuck.has(w.hwnd));
    list.replaceChildren(...wins.map((w) => {
      const row = document.createElement("label");
      row.className = "check";
      const input = document.createElement("input");
      input.type = "checkbox";
      input.value = String(w.hwnd);
      const icon = document.createElement("img");
      icon.alt = "";
      icon.src = iconUrl(w.exe);
      icon.onerror = () => (icon.hidden = true);
      const name = document.createElement("span");
      name.className = "check-name";
      name.textContent = w.title;
      name.title = w.exe;
      const exe = document.createElement("span");
      exe.className = "check-exe";
      exe.textContent = exeName(w.exe);
      row.append(input, icon, name, exe);
      return row;
    }));
    if (!wins.length) list.textContent = "没有可以钉住的窗口";
  };
  await render();
  $("#stick-refresh").onclick = () => run(null, render, "刷新");
  $("#stick-ok").onclick = () => run($("#stick-ok"), async () => {
    const chosen = [...list.querySelectorAll("input:checked")].map((i) => wins.find((w) => String(w.hwnd) === i.value)).filter(Boolean);
    dlg.close();
    for (const w of chosen) await stickNew(w);
  }, "钉住窗口");
  dlg.showModal();
}

/** 贴一个新窗口：先贴上（改所有者），再按窗口现在的位置放底板，窗口不用跳 */
async function stickNew(w) {
  const validation = await validateWindowCandidate(w, {}, { phase: "capture" });
  if (!validation.accept) throw new Error(`不能钉住「${w.title}」：${validation.reason}`);
  const s = {
    id: Math.random().toString(36).slice(2, 10), exe: w.exe, title: w.title, cls: w.class,
    label: exeName(w.exe) || w.title, hwnd: null, dead: false, released: false,
    validatorId: validation.validatorId, stableIdentity: validation.stableIdentity, accountState: validation.accountState,
  };
  const el = makePlate(s);
  $("#groups").append(el);
  let info;
  try {
    info = await invoke("stick_attach", { hwnd: w.hwnd });
  } catch (e) {
    el.remove();
    throw new Error(`「${w.title}」${e}`);
  }
  sticks.push(s);
  s.hwnd = info.hwnd;
  s.minSize = null;   // 换了窗口：最小尺寸等壳重新报
  s.pid = info.pid || null;
  s.createdAt = info.createdAt || w.createdAt || null;
  s.generation = info.generation || null;
  // 底板按窗口现在的大小（最大不超过屏幕可用区域）放到一块空位上，不压在别的分页上；窗口随之挪过去
  const rect = plateRectFor(s, info.rect);
  const g = getGeometry();
  const scale = g?.scale || 1;
  const maxW = g ? g.work.width / scale - PLATE_MARGIN * 2 : Infinity;
  const maxH = g ? g.work.height / scale - PLATE_MARGIN * 2 : Infinity;
  const item = { id: `stick:${s.id}`, label: s.label, el };
  layout.addWidget(item, { w: Math.min(rect.w, maxW), h: Math.min(rect.h, maxH) }, "free");
  setDead(s, false);
  await saveSticks();
  return s;
}

/** 保存过的底板贴回一个窗口（启动时、激活程序后）：窗口会被挪到底板现在的位置 */
async function attachTo(s, win, validation = null) {
  const info = await invoke("stick_attach", { hwnd: win.hwnd });
  s.hwnd = info.hwnd;
  s.minSize = null;   // 换了窗口：最小尺寸等壳重新报
  s.pid = info.pid || null;
  s.createdAt = info.createdAt || win.createdAt || null;
  s.generation = info.generation || null;
  s.title = info.title;
  s.cls = info.class;
  if (info.exe) s.exe = info.exe;
  if (validation) {
    s.validatorId = validation.validatorId;
    s.stableIdentity = validation.stableIdentity;
    s.accountState = validation.accountState;
  }
  setMaximized(s, false);
  setDead(s, false);
}

/** 启动时给底板挑窗口：同一个 exe 里，类名和标题都一样的优先，再是类名一样的 */
async function pickWindow(s, wins, taken, phase) {
  const same = wins.filter((w) => sameExe(w.exe, s.exe) && !taken.has(w.hwnd));
  const exact = same.filter((w) => w.class === s.cls && w.title === s.title);
  const sameClass = same.filter((w) => w.class === s.cls && !exact.includes(w));
  const rest = same.filter((w) => !exact.includes(w) && !sameClass.includes(w));
  return selectWindowCandidate(s, [...exact, ...sameClass, ...rest], { phase });
}

/** 「独立窗口」：窗口还原成普通窗口，底板收成一条留着（hwnd 留着，贴回时窗口还在就直接贴） */
async function release(s) {
  s.attachRequest = (s.attachRequest || 0) + 1;
  if (s.hwnd) await invoke("stick_detach", { hwnd: s.hwnd }).catch(() => {});
  setReleased(s, true);
  await saveSticks();
}

/** 「贴回」：窗口还在就贴它；不在了找同一个程序的别的窗口；都没有就启动程序 */
async function reattach(s) {
  const wins = await invoke("stick_list");
  const taken = new Set(sticks.filter((x) => x !== s).map((x) => x.hwnd).filter(Boolean));
  const current = s.hwnd ? wins.find((w) => w.hwnd === s.hwnd) : null;
  let selected = current
    ? await selectWindowCandidate(s, [current], { phase: "reattach-current" })
    : null;
  if (!selected) selected = await pickWindow(s, wins, taken, "reattach");
  s.released = false;
  if (selected) {
    await attachTo(s, selected.candidate, selected.validation);
    setReleased(s, false);
  } else {
    s.hwnd = null;
    setReleased(s, false);
    setDead(s, true);
    await activate(s);
  }
  await saveSticks();
}

/** 「×」：彻底去掉底板，窗口还原成独立窗口，不再记录 */
async function remove(s) {
  s.attachRequest = (s.attachRequest || 0) + 1;
  if (s.hwnd && !s.released) await invoke("stick_detach", { hwnd: s.hwnd }).catch(() => {});
  sticks = sticks.filter((x) => x !== s);
  s.backdrop?.remove();
  layout.removeWidget(`stick:${s.id}`);
  await saveSticks();
  schedule();
}

/**
 * 激活程序：一律重新启动 exe。程序点过自己的「×」之后句柄常常还在但只是个空壳，硬显示出来没用；
 * 单实例的程序会自己把主窗口重新拉出来（可能还是原来的句柄），其他程序会开一个新窗口。
 * 等到可见的窗口就贴上；exe 不在了或等不到，才退回把旧句柄硬显示出来。
 */
async function activate(s) {
  const old = s.hwnd || 0;
  const before = new Set((await invoke("stick_list")).map((w) => w.hwnd));
  let launched = null;
  try {
    launched = await invoke("stick_launch", { exe: s.exe });
  } catch (e) {
    if (!old) throw e;
  }
  let win = null;
  const deadline = Date.now() + (launched ? LAUNCH_WAIT : 0);
  while (!win && Date.now() < deadline) {
    await sleep(500);
    if (old && (await invoke("stick_state", { hwnd: old })).visible) {
      const all = await invoke("window_list", { includeHidden: true });
      const oldCandidate = all.find((candidate) => candidate.hwnd === old);
      const selected = oldCandidate && await selectWindowCandidate(s, [oldCandidate], { phase: "activate-old" });
      if (selected) {
        win = selected;
        break;
      }
    }
    const wins = await invoke("stick_list");
    const taken = new Set(sticks.map((x) => x.hwnd).filter(Boolean));
    const fresh = wins.filter((w) => !before.has(w.hwnd) && !taken.has(w.hwnd));
    const launchedPid = fresh.filter((w) => w.pid === launched.pid);
    const sameProgram = fresh.filter((w) => sameExe(w.exe, s.exe) && !launchedPid.includes(w));
    win = await selectWindowCandidate(s, [...launchedPid, ...sameProgram], { phase: "activate-fresh" });
  }
  if (!win && old) {
    const all = await invoke("window_list", { includeHidden: true });
    const oldCandidate = all.find((candidate) => candidate.hwnd === old);
    const selected = oldCandidate && await selectWindowCandidate(s, [oldCandidate], { phase: "activate-show-old" });
    if (selected && await invoke("stick_show", { hwnd: old })) {
      win = selected;
      toast(`「${s.label}」没有重新打开窗口，只把原来的窗口显示出来了`);
    }
  }
  if (!win) throw new Error(launched ? "程序启动了，但没等到它的窗口出现" : `找不到程序：${s.exe}`);
  await attachTo(s, win.candidate, win.validation);
  // 程序开了新窗口：旧句柄（藏着的空壳）放开，不再由组件拥有
  if (old && win.candidate.hwnd !== old) await invoke("stick_detach", { hwnd: old }).catch(() => {});
  await saveSticks();
}

// ---------------------------------------------------------------- 位置同步

/** 窗口在屏幕上的可见边界（物理像素）→ 底板的排版矩形（CSS 像素，相对 main）：内容区正好套住窗口 */
function plateRectFor(s, rect) {
  const g = getGeometry();
  const scale = g?.scale || 1;
  const main = $("main").getBoundingClientRect();
  const e = s.el.getBoundingClientRect();
  const b = s.body.getBoundingClientRect();
  // 底板和内容区之间的边距（标题栏、内边距）：内容区显示着就按排出来的量；藏着（收起、程序不在）就按样式算
  let insetL, insetT, insetR, insetB;
  if (b.width > 0 && b.height > 0) {
    insetL = b.left - e.left;
    insetT = b.top - e.top;
    insetR = e.right - b.right;
    insetB = Math.max(0, e.bottom - b.bottom);
  } else {
    const cs = getComputedStyle(s.el);
    const head = s.el.querySelector(".stick-head");
    insetL = parseFloat(cs.paddingLeft) || 0;
    insetR = parseFloat(cs.paddingRight) || 0;
    insetB = parseFloat(cs.paddingBottom) || 0;
    insetT = (parseFloat(cs.paddingTop) || 0) + head.offsetHeight + (parseFloat(getComputedStyle(head).marginBottom) || 0);
  }
  const wx = g ? (rect.x - g.window.x) / scale : rect.x;
  const wy = g ? (rect.y - g.window.y) / scale : rect.y;
  return {
    x: Math.round(wx - main.left - insetL),
    y: Math.round(wy - main.top - insetT),
    w: Math.round(rect.w / scale + insetL + insetR),
    h: Math.round(rect.h / scale + insetT + insetB),
  };
}

let raf = 0;
let lastSent = "";

function schedule() {
  if (!raf) raf = requestAnimationFrame(() => { raf = 0; sendNow(); });
}

/** 把每块底板内容区在屏幕上的位置报给壳（有变化才报） */
/** 窗口在组件下面露出来的那块（内容区）：分页的玻璃层在这里挖掉，否则会罩在窗口上 */
function markWindowHole(s) {
  if (!s.el || !s.body) return;
  const live = !!s.hwnd && !s.dead && !s.released && !layout.isFolded(`stick:${s.id}`);
  s.el.classList.toggle("has-window", live);
  // 通用标记：这块要透出组件窗口下面的东西。分页被发送到 Hub、叠在别的分页上时，排版层据此在底下的分页上挖洞
  s.body.toggleAttribute("data-see-through", live);
  if (!live) return;
  const set = (name, value) => {
    const text = `${Math.round(value)}px`;
    if (s.el.style.getPropertyValue(name) !== text) s.el.style.setProperty(name, text);
  };
  set("--hole-x", s.body.offsetLeft);
  set("--hole-y", s.body.offsetTop);
  set("--hole-w", s.body.offsetWidth);
  set("--hole-h", s.body.offsetHeight);
}

function sendNow() {
  const g = getGeometry();
  if (!g) return;
  const scale = g.scale || 1;
  // 程序不在了（dead）的不报：它的窗口是程序自己藏的，激活时程序重新显示出来那一刻不能被我们按「收起」又藏回去
  for (const s of sticks) markWindowHole(s);
  layout.updateHubHole();
  const views = new Map();
  const items = sticks.filter((s) => s.hwnd && !s.released && !s.dead).map((s) => {
    const r = s.body.getBoundingClientRect();
    const visible = !s.dead && !s.el.hidden && !layout.isFolded(`stick:${s.id}`) && r.width > MIN_BODY && r.height > MIN_BODY;
    const view = visible ? scrollView(s, g) : null;
    if (view) views.set(s, view);
    if (view) return { hwnd: s.hwnd, ...view.window, visible, clip: view.clip };
    return {
      hwnd: s.hwnd,
      x: Math.round(g.window.x + r.left * scale),
      y: Math.round(g.window.y + r.top * scale),
      w: Math.round(r.width * scale),
      h: Math.round(r.height * scale),
      visible,
    };
  });
  for (const s of sticks) placeBackdrop(s, views.get(s), g);
  const text = JSON.stringify(items);
  if (text === lastSent) return;
  lastSent = text;
  invoke("stick_sync", { items }).catch(() => { lastSent = ""; });
}

/** 窗口比视口大（scrollView）时，窗口露在视口外面的部分会从透明玻璃（B 外观的卡片中间是透明的）后面透出来。
 *  在窗口所在的位置画一块实体背景挡住它，视口那块挖空；外观由主题给（.window-backdrop，和桌面对齐的壁纸，
 *  看起来还是桌面）。排在所有分页下面，这块也接住鼠标（hittest.js），点不到藏在后面的窗口。
 *  壳也会用窗口区域把窗口裁到视口，但有的程序改大小时会重设自己的区域，这块背景不依赖对方配合。 */
function placeBackdrop(s, view, g) {
  if (!view) {
    if (s.backdrop) s.backdrop.hidden = true;
    return;
  }
  const scale = g.scale || 1;
  const css = (rect) => ({
    x: (rect.x - g.window.x) / scale, y: (rect.y - g.window.y) / scale, w: rect.w / scale, h: rect.h / scale,
  });
  const win = css(view.window), hole = css(view.clip);
  if (!s.backdrop) {
    s.backdrop = document.createElement("div");
    s.backdrop.className = "window-backdrop";
    s.backdrop.setAttribute("aria-hidden", "true");
    document.body.append(s.backdrop);
  }
  const el = s.backdrop;
  el.hidden = false;
  const px = (n) => `${Math.round(n * 100) / 100}px`;
  Object.assign(el.style, { left: px(win.x), top: px(win.y), width: px(win.w), height: px(win.h) });
  const hx = hole.x - win.x, hy = hole.y - win.y;
  el.style.clipPath = `path(evenodd, "M0 0 H${win.w} V${win.h} H0 Z M${hx} ${hy} H${hx + hole.w} V${hy + hole.h} H${hx} Z")`;
  el.dataset.hole = [hole.x, hole.y, hole.w, hole.h].map((n) => Math.round(n)).join(",");
}

function setupSync() {
  layout.onApply(schedule);
  window.addEventListener("winauto-geometry", schedule);
  document.addEventListener("scroll", schedule, true);
  const ro = new ResizeObserver(schedule);
  for (const s of sticks) ro.observe(s.body);
  // 新贴的底板也要观察：makePlate 之后 body 才有
  const mo = new MutationObserver(() => { for (const s of sticks) ro.observe(s.body); });
  mo.observe($("#groups"), { childList: true });
  setInterval(schedule, 1000);   // 兜底
  schedule();
}

function bindEvents() {
  window.addEventListener("winauto-stick", (e) => {
    const d = e.detail || {};
    if (d.event === "focus") {
      // 用户点进了哪个贴住的窗口（hwnd 为 0 表示焦点已经离开）：它的底板描边，滚轮这时归它
      for (const x of sticks) x.el?.classList.toggle("is-engaged", !!d.hwnd && x.hwnd === d.hwnd && !x.released);
      return;
    }
    const s = sticks.find((x) => x.hwnd === d.hwnd && !x.released);
    if (!s) return;
    // 看门线程事件也带附着代次；旧实例的迟到 lost/moved 不能污染新绑定。
    if (d.generation && s.generation && Number(d.generation) !== Number(s.generation)) return;
    const notify = (reason, isLost = false) => {
      const detail = { pageId: `stick:${s.id}`, reason, hwnd: d.hwnd, pid: d.pid || s.pid || null,
        createdAt: d.createdAt || s.createdAt || null, generation: d.generation || s.generation || null,
        validatorId: s.validatorId || null, stableIdentity: s.stableIdentity || null };
      if (isLost) window.dispatchEvent(new CustomEvent("winauto-window-lost", { detail }));
      if (s.validatorId && s.stableIdentity) {
        window.dispatchEvent(new CustomEvent("winauto-window-offline-expand", { detail }));
      }
    };
    if (d.event === "destroyed") {
      notify("destroyed", true);
      s.hwnd = null;
      s.pid = null;
      s.createdAt = null;
      s.generation = null;
      setDead(s, true);
    } else if (d.event === "hidden") {
      notify("hidden");
      setDead(s, true);   // 窗口还在（程序缩到托盘了），hwnd 留着，激活时直接显示出来
    } else if (d.event === "minimized") {
      setMaximized(s, false);
      layout.setFolded(`stick:${s.id}`, true);
    } else if (d.event === "restored") {
      setMaximized(s, false);
      lastSent = "";
      schedule();
    } else if (d.event === "min-size" && d.width > 0 && d.height > 0) {
      // 窗口不接受比这更小的尺寸：内容区塞不下时变成可滚动的视口（scrollView）
      s.minSize = { w: d.width, h: d.height };
      lastSent = "";
      schedule();
    } else if (d.event === "moved" && d.rect) {
      layout.setRect(`stick:${s.id}`, plateRectFor(s, d.rect));
    }
  });
}

// ---------------------------------------------------------------- 滚动

/** 目标元素往上有没有自己还能往这个方向滚的容器（表格、聊天记录、子窗口）：有就让它自己滚 */
function innerScrollable(target, dy) {
  for (let el = target instanceof Element ? target : null; el && el !== document.body && el !== document.documentElement; el = el.parentElement) {
    const overflow = getComputedStyle(el).overflowY;
    if ((overflow === "auto" || overflow === "scroll") && el.scrollHeight > el.clientHeight + 1) {
      if (dy > 0 ? el.scrollTop + el.clientHeight < el.scrollHeight - 1 : el.scrollTop > 0) return true;
    }
  }
  return false;
}

function setupScroll() {
  const scroller = document.scrollingElement;
  let target = null;
  let current = 0;
  let animating = false;
  const live = () => sticks.some((s) => s.hwnd && !s.dead && !s.released);
  const maxY = () => Math.max(0, scroller.scrollHeight - window.innerHeight);

  function add(delta) {
    if (target === null) target = current = scroller.scrollTop;
    target = Math.max(0, Math.min(maxY(), target + delta));
    if (!animating) {
      animating = true;
      requestAnimationFrame(step);
    }
  }
  function step() {
    const diff = target - current;
    if (Math.abs(diff) < 0.5) {
      current = target;
      animating = false;
      target = null;
    } else {
      current += diff * SCROLL_EASE;
      requestAnimationFrame(step);
    }
    // 先滚页面再报位置：报的就是这一帧要画的位置，窗口和分页同一帧动
    scroller.scrollTop = Math.round(current);
    sendNow();
  }
  const deltaPx = (e) => (e.deltaMode === 1 ? e.deltaY * 16 : e.deltaMode === 2 ? e.deltaY * window.innerHeight : e.deltaY);

  window.addEventListener("wheel", (e) => {
    if (!live() || e.ctrlKey || !e.deltaY) return;
    if (innerScrollable(e.target, e.deltaY)) return;
    e.preventDefault();
    add(deltaPx(e));
  }, { passive: false });
  // 桌面空白处、按住 Alt 时贴住的窗口上：壳的钩子转过来的滚轮（delta 是 Windows 的 120 一格）。
  // 没贴住窗口时也管：画布比内容多留了一屏（layout.js），空白处照样能滚
  window.addEventListener("winauto-wheel", (e) => {
    add(-(e.detail?.delta || 0) / 120 * 100);
  });
}
