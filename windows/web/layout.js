// 小控件（分页）自由排版：
//   - 顶端拖动条移动，四边四角拉伸（上边留给拖动），自动吸附：边缘对齐、等宽等高、行列间距一致
//   - 右上角「×」关闭分页，设置里勾选重新显示；关掉的分页保留原来的位置大小
//   - 窗口撑满屏幕可用区域（不压任务栏），整块桌面当画布；画布比内容多留一屏，随时能往下滚
//   - 钉住时锁定位置和大小
//   - 分页里有 [data-widget-fold] 按钮的可以收起 / 展开：两种状态各记各的大小，
//     切换时把当前大小记给当前状态，换成另一个状态上次的大小（第一次收起时只留标题栏高度）；
//     收起状态有自己内容的（[data-widget-fold-content]，如 WebView 子插件的迷你播放器），第一次收起时高度正好包住这块内容；
//     之后可以随便压小，内容自己按大小换排版
//   - 收起 / 展开改变高度时，下面纵向吸附着的分页跟着挪、保持间距；展开后会被盖住的分页推到下方
// 排版和关闭的分页存到后台 ui.json：layout = {id: {x, y, w, h}}（CSS 像素，相对顶栏下方区域），hidden = [id]，
// folds = {id: {collapsed, w, h}}（w、h 是没在用的那个状态的大小）；
// 顶栏排版预设存 layout_presets、active_preset、default_layout_snapshot（机制与纯逻辑见 ./layout_presets.js）

import { call } from "./api.js";
import { $, toast } from "./ui.js";
import {
  AI_IMMERSIVE_PRESET,
  EXAMPLE_PRESETS,
  HOME_PRESET_ID,
  cleanPreset,
  cleanPresets,
  cleanSnapshot,
  computeAvailableBounds,
  createLayoutSnapshot,
  captureCurrentAsPreset,
  transitionPresetState,
} from "./layout_presets.js";

const GAP = 18;             // 分页之间的标准间距（和流式排版的间距一致）
const SNAP = 10;            // 离吸附位置多近时吸过去（CSS 像素）
const BASE_MARGIN = { left: 22, top: 12 }; // 窗口基础边距；宿主导航等 overlay 可在其外追加 inset
const EDGE_PAD = 30;        // 右侧、下方给阴影留的空间
const DOCK = 32;            // 窗口拖到离屏幕边缘这么近（CSS 像素）时自动贴上去
const MIN_W = 180;
const MEASURE_WIDTH = 640;   // 第一次生成默认排版时按这个窗口宽度排
const MIN_H = 96;
const MIN_H_FOLDED = 40;     // 收起状态可以压到只剩标题栏
const AUTO_SCROLL_EDGE = 40; // 拖动时指针离窗口上下边缘这么近就自动滚动（CSS 像素）
const AUTO_SCROLL_STEP = 12; // 自动滚动每帧滚多少
const DIALOG_SIZE = { normal: [480, 600], wide: [650, 680] };
const RESIZE_DIRS = ["e", "w", "s", "se", "sw", "ne", "nw"];

let widgets = [];           // [{ id, label, el }]
let layout = {};
let hidden = new Set();
let folds = {};
let participation = new Map(); // widget id -> managed | floating
let locked = false;
let applyListeners = [];    // 分页位置、大小、显示状态变了就通知（贴住窗口的底板要带着窗口走，stick.js）
let closeListeners = [];    // 点了「×」：有人接手（返回 true）就不走默认的隐藏（贴住窗口的底板是彻底去掉）
let presets = [];           // 顶栏排版预设列表
let activePresetId = HOME_PRESET_ID;
let defaultLayoutSnapshot = null; // 从「首页」切到预设前存下的默认排版快照 {layout, hidden, folds}
let presetListeners = [];
let interacting = 0;        // 正在拖动 / 拉伸 / 开着子窗口：暂停按排版收缩窗口
let hovering = 0;           // 鼠标停在拖动条或拉伸边缘上：窗口已经预先撑大
let getGeometry = () => null;
let saveTimer = null;
let fitTimer = null;
let dockTopLeft = true;      // 启动时贴到屏幕左上角，之后只在靠近边缘时吸附
const insetReservations = new Map(); // source -> {left, top, right, bottom}
let effectiveInsets = { left: 0, top: 0, right: 0, bottom: 0 };
let navigationSequence = 0;
let activeNavigation = null;
let hubSequence = 0;
const hubPortals = new Map(); // widget id -> {origin, participation, ghost}
// Hub 是 AI 记事本侧栏里的一个大类：发送过去的分页叠在记事本右侧内容区（表格 / MD 的位置）上显示，
// 同一时间只显示侧栏里选中的那一个，其余的先藏起来（不落盘）。
let hubShown = null;
const hubConcealed = new Set();
// 哪个分页充当 Hub 由 Extension 在自己的面板上声明（[data-hub-host]，内容区标 [data-hub-area]），宿主不认具体扩展
let hubHostId = null;
function defaultHubId() {
  return widgets.find((item) => item.el.hasAttribute("data-hub-host"))?.id || null;
}
let hubAreaObserver = null;
let hubObservedArea = null;

const main = () => $("main");
const rounded = (r) => ({ x: Math.round(r.left), y: Math.round(r.top), w: Math.round(r.width), h: Math.round(r.height) });
const layoutMargin = () => ({ left: BASE_MARGIN.left + effectiveInsets.left, top: BASE_MARGIN.top + effectiveInsets.top });

function normalizedInsets(value = {}) {
  return Object.fromEntries(["left", "top", "right", "bottom"].map((side) => {
    const amount = Number(value[side] || 0);
    return [side, Number.isFinite(amount) ? Math.max(0, Math.min(400, Math.round(amount))) : 0];
  }));
}

/** 宿主 overlay 的安全区预约。不同来源并存时每个方向取最大值；传 null 可释放该来源。 */
export function setHostInsets(source, value) {
  if (typeof source !== "string" || !source.trim()) throw new TypeError("host inset source is required");
  const oldMargin = layoutMargin();
  if (value == null) insetReservations.delete(source);
  else insetReservations.set(source, normalizedInsets(value));
  effectiveInsets = { left: 0, top: 0, right: 0, bottom: 0 };
  for (const reservation of insetReservations.values()) {
    for (const side of Object.keys(effectiveInsets)) effectiveInsets[side] = Math.max(effectiveInsets[side], reservation[side]);
  }
  const nextMargin = layoutMargin();
  document.documentElement.style.setProperty("--host-inset-left", `${effectiveInsets.left}px`);
  document.documentElement.style.setProperty("--host-inset-top", `${effectiveInsets.top}px`);
  document.documentElement.style.setProperty("--host-inset-right", `${effectiveInsets.right}px`);
  document.documentElement.style.setProperty("--host-inset-bottom", `${effectiveInsets.bottom}px`);
  for (const widget of widgets) {
    if (!isManaged(widget) || !layout[widget.id]) continue;
    const rect = layout[widget.id];
    if (Math.abs(rect.x - oldMargin.left) <= 1) rect.x = nextMargin.left;
    else if (rect.x < nextMargin.left) rect.x = nextMargin.left;
    if (Math.abs(rect.y - oldMargin.top) <= 1) rect.y = nextMargin.top;
    else if (rect.y < nextMargin.top) rect.y = nextMargin.top;
  }
  if (widgets.length) {
    reflowManaged();
    save();
    fitWindow();
  }
  const detail = getHostInsets();
  window.dispatchEvent(new CustomEvent("winauto-host-insets", { detail }));
  return detail;
}

export function getHostInsets() {
  return { ...effectiveInsets };
}

/** main.js 在分页都挂上页面之后调用。items: [{ id, label, el }] */
export function setup({ items, saved, geometry }) {
  getGeometry = geometry;
  widgets = items;
  layout = { ...(saved.layout || {}) };
  hidden = new Set(saved.hidden || []);
  folds = { ...(saved.folds || {}) };
  presets = cleanPresets(saved.layout_presets);
  activePresetId = typeof saved.active_preset === "string" ? saved.active_preset.trim() : HOME_PRESET_ID;
  defaultLayoutSnapshot = cleanSnapshot(saved.default_layout_snapshot);
  if (activePresetId && !presets.some((p) => p.id === activePresetId)) {
    if (defaultLayoutSnapshot) {
      layout = { ...defaultLayoutSnapshot.layout };
      hidden = new Set(defaultLayoutSnapshot.hidden);
      folds = { ...defaultLayoutSnapshot.folds };
      defaultLayoutSnapshot = null;
    }
    activePresetId = HOME_PRESET_ID;
  }
  participation = new Map(items.map((w) => [w.id, w.el.dataset.layoutParticipation === "floating" ? "floating" : "managed"]));

  // 先按原来的流式排版量出每个分页的位置，给没有保存过位置的分页当初始值。
  // 固定按 640 宽量：窗口此时可能是上次撑大后的尺寸，按它量会排成一长行
  document.body.style.width = `${MEASURE_WIDTH}px`;
  const origin = main().getBoundingClientRect();
  const measured = {};
  for (const w of widgets) {
    const r = w.el.getBoundingClientRect();
    measured[w.id] = rounded({ left: r.left - origin.left, top: r.top - origin.top, width: r.width, height: r.height });
  }
  document.body.style.width = "";
  const hasSaved = widgets.some((w) => layout[w.id]);
  for (const w of widgets) {
    // 已经有保存的排版时，新出现的分页（比如刚导入的插件）放到最下面，免得压住别的分页
    if (!layout[w.id]) layout[w.id] = hasSaved ? belowAll(measured[w.id]) : measured[w.id];
    if (isManaged(w)) {
      const margin = layoutMargin();
      layout[w.id].x = Math.max(margin.left, layout[w.id].x);
      layout[w.id].y = Math.max(margin.top, layout[w.id].y);
    }
  }

  document.body.classList.add("free-layout");
  for (const w of widgets) mountWidget(w);
  // 左侧导航等 inset 会把最左一列向右夹紧；这可能让它撞上原本并排量出的下一列。
  // 首次布局也必须走同一套确定性避障，不能等用户拖动后才消除重叠。
  reflowManaged();
  window.addEventListener("winauto-geometry", scheduleFit);
  if (activePresetId && presets.some((p) => p.id === activePresetId)) {
    if (!defaultLayoutSnapshot) {
      defaultLayoutSnapshot = createLayoutSnapshot({ layout, hidden: [...hidden], folds });
    } else {
      for (const w of widgets) {
        if (!defaultLayoutSnapshot.layout[w.id] && layout[w.id]) {
          defaultLayoutSnapshot.layout[w.id] = { ...layout[w.id] };
        }
      }
    }
    const next = transitionPresetState({
      targetPresetId: activePresetId,
      presets,
      activePresetId,
      defaultSnapshot: defaultLayoutSnapshot,
      currentLayout: layout,
      currentHidden: [...hidden],
      currentFolds: folds,
      widgets: widgets.map((w) => ({ id: w.id, label: w.label, managed: isManaged(w) })),
      bounds: currentAvailableBounds(),
      metrics: currentMetrics(),
    });
    if (next) {
      layout = { ...next.layout };
      hidden = new Set(next.hidden);
      folds = { ...next.folds };
      for (const w of widgets) apply(w);
      reflowManaged();
    }
  }
  notifyPresets();
  patchDialogs();
  fitWindow();
}

/**
 * 新增一个分页：默认放在最下面（设置里新建的空白分页）；at = "free" 找一块放得下的空位（贴住窗口的底板），
 * 没有空位再放到最下面；at = {x, y} 放在指定位置
 */
export function addWidget(item, size = { w: 300, h: 150 }, at = null) {
  widgets.push(item);
  const margin = layoutMargin();
  const rect = { x: margin.left, y: 0, ...size };
  layout[item.id] = at === "free" ? freeSpot(rect)
    : at ? { x: Math.max(margin.left, Math.round(at.x)), y: Math.max(margin.top, Math.round(at.y)), ...size }
    : belowAll(rect);
  hidden.delete(item.id);
  if (defaultLayoutSnapshot?.layout && !defaultLayoutSnapshot.layout[item.id]) {
    defaultLayoutSnapshot.layout[item.id] = { ...layout[item.id] };
  }
  mountWidget(item);
  save();
  fitWindow();
}

/**
 * 找一块放得下 rect 的空位：候选位置是窗口边距、别的分页的起始边和结束边隔一个间距，从上到下、从左到右试，
 * 不和任何显示中的分页重叠、也不超出屏幕右边就用；都不行就放到最下面
 */
function isManaged(widgetOrId) {
  const id = typeof widgetOrId === "string" ? widgetOrId : widgetOrId.id;
  return participation.get(id) !== "floating";
}

function hubOriginRects(exceptId = null) {
  return [...hubPortals.entries()].filter(([id]) => id !== exceptId).map(([, portal]) => portal.origin);
}

function freeSpot(rect, exceptId = null) {
  const others = widgets
    .filter((w) => w.id !== exceptId && isManaged(w) && layout[w.id] && !hidden.has(w.id) && layout[w.id] !== rect)
    .map((w) => layout[w.id])
    .concat(hubOriginRects(exceptId));
  const area = workArea();
  const margin = layoutMargin();
  const right = (area ? area.width : window.innerWidth) - EDGE_PAD - effectiveInsets.right;
  const xs = new Set([margin.left]);
  const ys = new Set([margin.top]);
  for (const o of others) {
    xs.add(o.x);
    xs.add(o.x + o.w + GAP);
    ys.add(o.y);
    ys.add(o.y + o.h + GAP);
  }
  const clear = (r) => others.every((o) => !overlaps({ x: r.x - GAP, y: r.y - GAP, w: r.w + GAP * 2, h: r.h + GAP * 2 }, o));
  for (const y of [...ys].sort((a, b) => a - b)) {
    for (const x of [...xs].sort((a, b) => a - b)) {
      if (x + rect.w > right) continue;
      const r = { ...rect, x, y };
      if (clear(r)) return r;
    }
  }
  return belowAll(rect);
}

/** 直接改一个分页的位置大小（贴住的窗口被用户拖动、拉伸后底板跟过去） */
export function setRect(id, rect) {
  const w = widgets.find((x) => x.id === id);
  if (!w) return;
  const minH = folds[id]?.collapsed ? MIN_H_FOLDED : MIN_H;
  const margin = layoutMargin();
  layout[id] = {
    x: Math.max(isManaged(w) ? margin.left : 0, Math.round(rect.x)),
    y: Math.max(isManaged(w) ? margin.top : 0, Math.round(rect.y)),
    w: Math.max(MIN_W, Math.round(rect.w)),
    h: Math.max(minH, Math.round(rect.h)),
  };
  if (isManaged(w)) reflowManaged();
  else apply(w);
  if (isFolded(id) && fitFolded(id)) return;
  save();
  fitWindow();
}

/**
 * 把一个分页调到内容建议的高度。Extension 只负责测量内容，宿主仍是布局状态的唯一写入者：
 * 高度会限制在一屏工作区内，纵向吸附链跟随移动，碰撞、持久化与宿主窗口重算沿用折叠状态机。
 */
export function fitWidgetHeight(id, requestedHeight) {
  const w = widgets.find((item) => item.id === id);
  const requested = Number(requestedHeight);
  if (!w || !layout[id] || !Number.isFinite(requested) || requested <= 0 || isFolded(id)) return null;
  const before = { ...layout[id] };
  const area = workArea();
  const margin = isManaged(w) ? layoutMargin() : { left: 0, top: 0 };
  const maxHeight = Math.max(MIN_H, Math.floor((area?.height || window.innerHeight) - margin.top - EDGE_PAD));
  const height = Math.max(MIN_H, Math.min(maxHeight, Math.ceil(requested)));
  const result = { id, height, requested: Math.ceil(requested), capped: height < requested };
  if (height === before.h) {
    w.el.dispatchEvent(new CustomEvent("winauto-widget-fit-height", { bubbles: true, detail: result }));
    return result;
  }
  layout[id] = { ...before, h: height };
  apply(w);
  followHeight(w, before);
  save();
  fitWindow();
  w.el.dispatchEvent(new CustomEvent("winauto-widget-fit-height", { bubbles: true, detail: result }));
  return result;
}

/** 分页的位置、大小或显示状态变化时调用 cb(id)。返回退订函数：扩展在 dispose 里调它，运行中更新换成新版本后不留旧回调 */
export function onApply(cb) {
  applyListeners.push(cb);
  return () => { applyListeners = applyListeners.filter((x) => x !== cb); };
}

/** 分页右上角「×」被点时调用 cb(id)；cb 返回 true 表示自己处理了，不再按默认方式隐藏。返回退订函数 */
export function onClose(cb) {
  closeListeners.push(cb);
  return () => { closeListeners = closeListeners.filter((x) => x !== cb); };
}

export function isFolded(id) {
  return !!folds[id]?.collapsed;
}

function foldedChromeBottom(el, top) {
  const button = el.querySelector("[data-widget-fold]");
  if (!button) return null;
  let bottom = button.getBoundingClientRect().bottom - top;
  // 窄 stick 标题栏会把身份与操作折成两行；必须包住整个标题栏，不能只量折叠按钮。
  const head = el.querySelector(":scope > .stick-head");
  if (head) bottom = Math.max(bottom, head.getBoundingClientRect().bottom - top);
  return bottom + 10;
}

/** 折叠态内容动态出现/消失后重新包住可见内容；展开态尺寸保存在 folds 中，不受影响。 */
export function fitFolded(id) {
  if (!isFolded(id)) return false;
  const w = widgets.find((item) => item.id === id);
  const before = layout[id];
  if (!w || !before) return false;
  const top = w.el.getBoundingClientRect().top;
  let bottom = foldedChromeBottom(w.el, top);
  if (bottom == null) return false;
  const content = w.el.querySelector("[data-widget-fold-content]");
  if (content && !content.hidden && getComputedStyle(content).display !== "none") {
    const pad = parseFloat(getComputedStyle(w.el).paddingBottom) || 0;
    // getBoundingClientRect() may already be clipped to the old folded height while a
    // dynamic fold-only view is switching from display:none to grid.  Its intrinsic
    // scroll height is authoritative in that transition and prevents a music mini
    // player from inheriting the previous plain-page title-bar height.
    const visualBottom = content.getBoundingClientRect().bottom - top;
    const intrinsicBottom = content.offsetTop + content.scrollHeight;
    bottom = Math.max(bottom, visualBottom + pad, intrinsicBottom + pad);
  }
  const height = Math.max(MIN_H_FOLDED, Math.ceil(bottom));
  if (height === before.h) return false;
  layout[id] = { ...before, h: height };
  apply(w);
  followHeight(w, before);
  save();
  fitWindow();
  return true;
}

/** 收起 / 展开到指定状态（已经是这个状态就不动） */
export function setFolded(id, collapsed) {
  const w = widgets.find((x) => x.id === id);
  if (!w || isFolded(id) === !!collapsed) return;
  toggleFold(w);
}

/** 删掉一个分页（只有用户新建的分页可以删） */
export function removeWidget(id) {
  if (hubPortals.has(id)) returnFromHub(id);
  const w = widgets.find((x) => x.id === id);
  widgets = widgets.filter((x) => x.id !== id);
  delete layout[id];
  delete folds[id];
  hidden.delete(id);
  w?.foldResizeObserver?.disconnect();
  if (defaultLayoutSnapshot) {
    delete defaultLayoutSnapshot.layout?.[id];
    delete defaultLayoutSnapshot.folds?.[id];
    if (Array.isArray(defaultLayoutSnapshot.hidden)) {
      defaultLayoutSnapshot.hidden = defaultLayoutSnapshot.hidden.filter((x) => x !== id);
    }
  }
  if (w?.foldFitFrame) cancelAnimationFrame(w.foldFitFrame);
  w?.el.remove();
  save();
  fitWindow();
}

/**
 * 运行中更新第一步：分页的根元素换成扩展新版本的（extension_host.js 的 remount）。分页登记不变，
 * 新元素马上摆在原来的位置、大小上，关闭 / 折叠状态照旧，画面不跳；但还不装拖动条、拉伸边、「…」这些宿主控件——
 * 和启动时一样，扩展的 init() 看到的是干净的根元素（比如时钟拿它当模板复制分页，不能带上宿主控件）。
 * init 跑完再调 adoptWidget(id) 装控件。
 * 在 Hub 里的先拉回来；换的是 Hub 本身（内容区在它里面）时，发送过去的分页全部先拉回原位。
 */
export function replaceWidget(id, el) {
  const w = widgets.find((x) => x.id === id);
  if (!w) return false;
  if (hubPortals.has(id)) returnFromHub(id);
  if (id === hubHostId) for (const [portalId] of [...hubPortals]) returnFromHub(portalId);
  w.foldResizeObserver?.disconnect();
  w.foldResizeObserver = null;
  if (w.foldFitFrame) cancelAnimationFrame(w.foldFitFrame);
  w.foldFitFrame = 0;
  w.el.replaceWith(el);
  w.el = el;
  w.label = el.dataset.widgetLabel || w.label;
  participation.set(id, el.dataset.layoutParticipation === "floating" ? "floating" : "managed");
  // 只摆位置：和 apply() 一样的位置、大小、显示和折叠，不通知 onApply（分页没动）
  const r = layout[id];
  el.classList.add("widget");
  el.dataset.widget = id;
  if (r) Object.assign(el.style, { left: `${r.x}px`, top: `${r.y}px`, width: `${r.w}px`, height: `${r.h}px` });
  el.hidden = hidden.has(id) || hubConcealed.has(id);
  el.classList.toggle("folded", !!folds[id]?.collapsed);
  return true;
}

/**
 * 运行中更新第二步：replaceWidget 换上的新根元素在扩展 init() 之后装上宿主控件（拖动条、拉伸边、「…」「↗」「×」），
 * 按排版重新摆一次；换的是 Hub 时改盯新的内容区。
 */
export function adoptWidget(id) {
  const w = widgets.find((x) => x.id === id);
  if (!w) return false;
  mountWidget(w);
  if (id === hubHostId) watchHubArea();
  updateHubHole();
  fitWindow();
  return true;
}

export function setLabel(id, label) {
  const w = widgets.find((x) => x.id === id);
  if (w) w.label = label;
}

function belowAll(rect, exceptId = null) {
  const others = widgets.filter((w) => w.id !== exceptId && isManaged(w)).map((w) => layout[w.id]).filter(Boolean)
    .concat(hubOriginRects(exceptId));
  const margin = layoutMargin();
  const bottom = others.length ? Math.max(...others.map((r) => r.y + r.h)) : margin.top - GAP;
  return { ...rect, x: margin.left, y: bottom + GAP };
}

/**
 * 受管分页的确定性纵向避障：按当前 top/x/原始节点顺序处理，后一个与已落位分页重叠时向下顺延。
 * 只改变 y，不破坏用户设定的列、宽高和相对顺序；递归重叠会在同一轮全部解开。
 */
function reflowManaged() {
  const order = new Map(widgets.map((widget, index) => [widget.id, index]));
  const managed = widgets
    .filter((widget) => isManaged(widget) && !hidden.has(widget.id) && layout[widget.id])
    .sort((a, b) => layout[a.id].y - layout[b.id].y || layout[a.id].x - layout[b.id].x || order.get(a.id) - order.get(b.id));
  const settled = hubOriginRects();
  for (const widget of managed) {
    const rect = { ...layout[widget.id] };
    let moved;
    do {
      moved = false;
      for (const upper of settled) {
        if (!overlaps(rect, upper)) continue;
        rect.y = upper.y + upper.h + GAP;
        moved = true;
      }
    } while (moved);
    layout[widget.id] = rect;
    settled.push(rect);
    apply(widget);
  }
}

/**
 * 指针交互期间保留交互开始时用标准间距首尾相接的纵向节点链。
 * 活动分页底边向下时整链被推开，向上（缩小或上移）时整链吸回；随后仍由 reflowManaged
 * 处理链外碰撞，所以不会为了消除空隙而覆盖其他分页。
 */
function followInteractionChain(activeId, before, baseline) {
  const after = layout[activeId];
  const shift = after.y + after.h - (before.y + before.h);
  if (!shift) return;
  const eligible = widgets.filter((widget) => widget.id !== activeId && isManaged(widget)
    && !hidden.has(widget.id) && baseline[widget.id]);
  const moving = new Set();
  const queue = [activeId];
  while (queue.length) {
    const upperId = queue.shift();
    const upper = baseline[upperId];
    if (!upper) continue;
    for (const widget of eligible) {
      if (moving.has(widget.id)) continue;
      const lower = baseline[widget.id];
      const attached = overlapsX(upper, lower) && Math.abs(lower.y - (upper.y + upper.h + GAP)) <= 1;
      if (!attached) continue;
      moving.add(widget.id);
      queue.push(widget.id);
    }
  }
  for (const id of moving) layout[id] = { ...baseline[id], y: baseline[id].y + shift };
}

function mountWidget(w) {
  w.el.classList.add("widget");
  w.el.dataset.widget = w.id;
  // Extension 的 [web] appearance 由 main.js 写入；自定义分页默认为 glass。
  // bare 只改变宿主表面，不取消拖动、缩放、隐藏和排版约束。
  w.el.dataset.appearanceDeclared ||= w.el.dataset.appearance || "glass";
  refreshAppearance(w);
  if (w.id.startsWith("page:")) {
    // 快捷方式随时会被拖进来或删掉，分页是否算「快捷方式分页」跟着变
    new MutationObserver(() => refreshAppearance(w)).observe(w.el, { childList: true, subtree: true });
  }
  w.el.dataset.layoutParticipation = participation.get(w.id) === "floating" ? "floating" : "managed";
  w.el.addEventListener("winauto-widget-fit-height-request", (event) => {
    event.stopPropagation();
    fitWidgetHeight(w.id, event.detail?.height);
  });
  addHandles(w);
  apply(w);
  const head = w.el.querySelector(":scope > .stick-head");
  if (head && typeof ResizeObserver !== "undefined") {
    w.foldResizeObserver?.disconnect();
    w.foldResizeObserver = new ResizeObserver(() => {
      if (!isFolded(w.id) || w.foldFitFrame) return;
      w.foldFitFrame = requestAnimationFrame(() => {
        w.foldFitFrame = 0;
        fitFolded(w.id);
      });
    });
    w.foldResizeObserver.observe(head);
  }
}

export function setLocked(value) {
  locked = !!value;
  document.body.classList.toggle("layout-locked", locked);
  for (const w of widgets) refreshAppearance(w);
}

/** 桌面上的轻量组件：声明 bare 的（时钟、天气）和放快捷方式的自定义分页。
 *  没钉在桌面时带玻璃外框，看得清边界、方便拖动；钉在桌面后去掉外框只留内容。其余分页保持声明的外观。 */
function refreshAppearance(w) {
  const declared = w.el.dataset.appearanceDeclared || "glass";
  const lightweight = declared === "bare" || (w.id.startsWith("page:") && !!w.el.querySelector("button.shortcut"));
  const value = lightweight ? (locked ? "bare" : "glass") : declared;
  if (w.el.dataset.appearance !== value) w.el.dataset.appearance = value;
  // 玻璃外观一律由宿主给：扩展面板的根元素自己没带玻璃类（.group / .table-panel）时，借 .widget-glass 套用宿主同一套
  // 玻璃表面和描边——包括声明 bare 的组件没钉在桌面时，以及声明 glass 却只写了自己类名的面板（如声音与蓝牙、WebView）
  w.el.classList.toggle("widget-glass", value === "glass" && !w.el.matches(".group, .table-panel"));
}

/** 设置子窗口用：所有分页及其是否显示 */
export function listWidgets() {
  return widgets.map((w) => ({ id: w.id, label: w.label, visible: !hidden.has(w.id), managed: isManaged(w), custom: w.id.startsWith("page:"), rect: layout[w.id] ? { ...layout[w.id] } : null, folded: isFolded(w.id) }));
}

// ---------------------------------------------------------------- 顶栏排版预设

function currentMetrics() {
  return {
    gap: GAP,
    minW: MIN_W,
    minH: MIN_H,
    minHFolded: MIN_H_FOLDED,
    margin: layoutMargin(),
    edgePad: EDGE_PAD,
  };
}

function currentAvailableBounds() {
  const area = workArea();
  return computeAvailableBounds({
    workArea: area,
    innerWidth: window.innerWidth,
    innerHeight: window.innerHeight,
    mainTop: mainTop(),
    insets: effectiveInsets,
    metrics: currentMetrics(),
  });
}

function currentPersistedLayout() {
  return Object.fromEntries(Object.entries(layout).map(([id, rect]) => [
    id, { ...(hubPortals.get(id)?.origin || rect) },
  ]));
}

function notifyPresets() {
  const state = { presets: listPresets(), activePresetId };
  for (const cb of presetListeners) cb(state);
}

function savePresetState() {
  clearTimeout(saveTimer);
  const payload = {
    layout: currentPersistedLayout(),
    hidden: [...hidden],
    folds: { ...folds },
    layout_presets: presets,
    active_preset: activePresetId,
    default_layout_snapshot: defaultLayoutSnapshot,
  };
  call("ui_settings_set", payload).catch((e) => toast(`排版预设没保存：${e.message}`));
}

export function listPresets() {
  return cleanPresets(presets);
}

export function getActivePreset() {
  return activePresetId;
}

export function getDefaultLayoutSnapshot() {
  return defaultLayoutSnapshot ? cleanSnapshot(defaultLayoutSnapshot) : null;
}

/** 顶栏排版预设列表或当前预设变化时调用 cb({ presets, activePresetId })。返回退订函数 */
export function onPresetChange(cb) {
  presetListeners.push(cb);
  return () => { presetListeners = presetListeners.filter((x) => x !== cb); };
}

export function activatePreset(targetId = HOME_PRESET_ID) {
  for (const [id] of [...hubPortals]) returnFromHub(id);
  const next = transitionPresetState({
    targetPresetId: targetId,
    presets,
    activePresetId,
    defaultSnapshot: defaultLayoutSnapshot,
    currentLayout: currentPersistedLayout(),
    currentHidden: [...hidden],
    currentFolds: folds,
    widgets: widgets.map((w) => ({ id: w.id, label: w.label, managed: isManaged(w) })),
    bounds: currentAvailableBounds(),
    metrics: currentMetrics(),
  });
  if (!next) return false;
  activePresetId = next.activePresetId;
  defaultLayoutSnapshot = next.defaultSnapshot;
  layout = { ...next.layout };
  hidden = new Set(next.hidden);
  folds = { ...next.folds };
  for (const w of widgets) apply(w);
  reflowManaged();
  fitWindow();
  savePresetState();
  notifyPresets();
  return true;
}

export function saveCurrentAsPreset(name = "新预设") {
  const preset = captureCurrentAsPreset({
    name,
    widgets,
    layout: currentPersistedLayout(),
    hidden: [...hidden],
    folds,
    metrics: currentMetrics(),
  });
  if (!preset) return null;
  if (activePresetId === HOME_PRESET_ID || !defaultLayoutSnapshot) {
    defaultLayoutSnapshot = createLayoutSnapshot({
      layout: currentPersistedLayout(),
      hidden: [...hidden],
      folds,
    });
  }
  presets = [...presets, preset];
  activePresetId = preset.id;
  savePresetState();
  notifyPresets();
  return preset;
}

export function createPreset({ name = "新预设", hideOthers = true, items = null } = {}) {
  const defaultItems = Array.isArray(items) ? items : widgets.map((w) => ({
    id: w.id,
    visible: !hidden.has(w.id),
    fill: false,
    w: layout[w.id]?.w || 300,
    h: layout[w.id]?.h || 180,
  }));
  const preset = cleanPreset({
    id: `preset:${Math.random().toString(36).slice(2, 10)}`,
    name,
    hideOthers,
    items: defaultItems,
  });
  if (!preset) return null;
  presets = [...presets, preset];
  savePresetState();
  notifyPresets();
  return preset;
}

export function updatePreset(id, patch = {}) {
  const idx = presets.findIndex((p) => p.id === id);
  if (idx < 0) return null;
  const cleaned = cleanPreset({ ...presets[idx], ...patch, id: presets[idx].id });
  if (!cleaned) return null;
  presets = presets.map((p, i) => (i === idx ? cleaned : p));
  if (activePresetId === id) {
    activatePreset(id);
  } else {
    savePresetState();
    notifyPresets();
  }
  return cleaned;
}

export function deletePreset(id) {
  if (!id || !presets.some((p) => p.id === id)) return false;
  if (activePresetId === id) {
    activatePreset(HOME_PRESET_ID);
  }
  presets = presets.filter((p) => p.id !== id);
  savePresetState();
  notifyPresets();
  return true;
}

export function addExamplePreset(exampleId = AI_IMMERSIVE_PRESET.id) {
  const existing = presets.find((p) => p.id === exampleId);
  if (existing) return existing;
  const template = EXAMPLE_PRESETS.find((p) => p.id === exampleId) || AI_IMMERSIVE_PRESET;
  const added = cleanPreset(template);
  if (!added) return null;
  presets = [...presets, added];
  savePresetState();
  notifyPresets();
  return added;

}

/** 排版 Extension 的注入点：决定分页是否参与便当盒避障、吸附和高度联动。 */
export function setLayoutParticipation(id, managed) {
  const w = widgets.find((item) => item.id === id);
  if (!w) return false;
  const next = managed ? "managed" : "floating";
  if (participation.get(id) === next) return true;
  participation.set(id, next);
  w.el.dataset.layoutParticipation = next;
  if (managed) {
    const current = layout[id];
    const collision = widgets.some((other) => other !== w && isManaged(other) && layout[other.id] && !hidden.has(other.id) && overlaps(current, layout[other.id]));
    if (collision) layout[id] = belowAll(current, id);
    apply(w);
  }
  save();
  fitWindow();
  w.el.dispatchEvent(new CustomEvent("winauto-layout-participation", { bubbles: true, detail: { id, managed: !!managed } }));
  return true;
}

/** Extension/MCP 共用的分页快照。坐标均为 main 画布内的 CSS 像素。 */
export function snapshot() {
  return widgets.map((w) => ({
    id: w.id,
    label: w.label,
    visible: !hidden.has(w.id),
    folded: isFolded(w.id),
    managed: isManaged(w),
    appearance: w.el.dataset.appearance || "glass",
    rect: { ...layout[w.id] },
    hub: hubPortals.has(w.id) ? {
      active: true,
      origin: { ...hubPortals.get(w.id).origin },
      shown: hubShown === w.id,
    } : null,
  }));
}

function ghostFor(widget, origin) {
  const ghost = document.createElement("section");
  ghost.className = "hub-ghost";
  ghost.classList.toggle("compact", origin.h < 96 || origin.w < 260);
  ghost.dataset.hostOverlay = "";
  ghost.dataset.hubGhostFor = widget.id;
  ghost.setAttribute("aria-label", `${widget.label} 已发送到 Hub`);
  Object.assign(ghost.style, {
    left: `${origin.x}px`, top: `${origin.y}px`, width: `${origin.w}px`, height: `${origin.h}px`,
  });
  const label = document.createElement("strong");
  label.textContent = widget.label;
  const note = document.createElement("span");
  note.textContent = "已发送到 AI 记事本的 Hub";
  const actions = document.createElement("div");
  actions.className = "hub-ghost-actions";
  const jump = document.createElement("button");
  jump.type = "button";
  jump.textContent = "跳转到 Hub";
  jump.addEventListener("click", () => {
    showHub(widget.id);
    // AI 记事本侧栏跟着选中这一项（没装记事本时上面 showHub 已经把它显示出来）
    document.dispatchEvent(new CustomEvent("winauto-hub-select", { detail: { id: widget.id } }));
    navigateTo(hubHostId);
  });
  const restore = document.createElement("button");
  restore.type = "button";
  restore.textContent = "拉回原位";
  restore.addEventListener("click", () => returnFromHub(widget.id));
  actions.append(jump, restore);
  ghost.append(label, note, actions);
  main().append(ghost);
  return ghost;
}

/** 记事本右侧内容区（表格 / MD 显示的位置）在排版坐标里的矩形；记事本隐藏、收起或没装时返回 null。 */
function hubDisplayRect() {
  const hub = widgets.find((item) => item.id === hubHostId);
  const base = layout[hubHostId];
  if (!hub || !base || hidden.has(hubHostId) || folds[hubHostId]?.collapsed) return null;
  const area = hub.el.querySelector("[data-hub-area]");
  if (!area) return null;
  const a = area.getBoundingClientRect();
  const h = hub.el.getBoundingClientRect();
  if (a.width < 40 || a.height < 40) return null;
  return {
    x: Math.round(base.x + a.left - h.left), y: Math.round(base.y + a.top - h.top),
    w: Math.round(a.width), h: Math.round(a.height),
  };
}

/** 把选中的 Hub 分页叠到内容区上，其余 Hub 分页藏起来。记事本移动、缩放、收起、侧栏调宽时都重新摆。 */
function placeHub() {
  const rect = hubDisplayRect();
  for (const [id] of hubPortals) {
    const widget = widgets.find((item) => item.id === id);
    if (!widget) continue;
    const show = id === hubShown && !!rect;
    if (show) {
      hubConcealed.delete(id);
      const current = layout[id];
      if (!current || current.x !== rect.x || current.y !== rect.y || current.w !== rect.w || current.h !== rect.h) {
        layout[id] = { ...rect };
      }
    } else {
      hubConcealed.add(id);
    }
    apply(widget);
  }
  updateHubHole();
}

/** Hub 里显示的分页有需要透出下面的区域（[data-see-through]，如贴住的外部窗口排在组件窗口下面、从内容区露出来）时，
 *  Hub 分页本身在这块挖空，否则它的背景会把那个窗口盖住。没有这种区域就撤掉挖洞。 */
export function updateHubHole() {
  const hub = widgets.find((item) => item.id === hubHostId)?.el;
  if (!hub) return;
  const shown = hubShown && !hubConcealed.has(hubShown) ? widgets.find((item) => item.id === hubShown)?.el : null;
  const area = shown && !shown.hidden ? shown.querySelector("[data-see-through]") : null;
  const a = area?.getBoundingClientRect();
  let clip = "";
  if (a && a.width > 0 && a.height > 0) {
    const h = hub.getBoundingClientRect();
    const scale = hub.offsetWidth ? h.width / hub.offsetWidth : 1;   // 排版有缩放时换回元素自己的坐标
    const x = Math.round((a.left - h.left) / scale), y = Math.round((a.top - h.top) / scale);
    const w = Math.round(a.width / scale), hh = Math.round(a.height / scale);
    // 外圈放大，分页阴影不被裁掉；evenodd 让内圈变成洞
    const outer = 4000;
    clip = `path(evenodd, "M${-outer} ${-outer} H${hub.offsetWidth + outer} V${hub.offsetHeight + outer} H${-outer} Z `
      + `M${x} ${y} H${x + w} V${y + hh} H${x} Z")`;
  }
  if (hub.dataset.hubHole === clip) return;
  hub.dataset.hubHole = clip;
  hub.style.clipPath = clip;
}

function watchHubArea() {
  if (!hubAreaObserver) {
    applyListeners.push((id) => { if (id === hubHostId && hubPortals.size) placeHub(); });
    if (typeof ResizeObserver === "undefined") return;
    hubAreaObserver = new ResizeObserver(() => { if (hubPortals.size) placeHub(); });
  }
  const hub = widgets.find((item) => item.id === hubHostId);
  const area = hub?.el.querySelector("[data-hub-area]") || null;
  if (area === hubObservedArea) return;
  // Hub 的根元素换过（运行中更新）时旧内容区已经不在页面上，不再盯它
  if (hubObservedArea) hubAreaObserver.unobserve(hubObservedArea);
  hubObservedArea = area;
  if (area) hubAreaObserver.observe(area);
}

/** 在 Hub 内容区显示哪一个发送过来的分页；null 表示记事本显示自己的表格 / 文档。 */
export function showHub(id) {
  hubShown = id && hubPortals.has(id) ? id : null;
  placeHub();
}

/** 把分页发送到 AI 记事本的 Hub：原位留一个等尺寸 Ghost，分页本身叠在记事本内容区上。原排版不落盘。 */
export function sendToHub(id, hubId = defaultHubId()) {
  const widget = widgets.find((item) => item.id === id);
  if (!widget || hidden.has(id) || id === hubId || hubPortals.has(id)) return false;
  if (!widgets.some((item) => item.id === hubId)) return false;
  hubHostId = hubId;
  const origin = { ...layout[id] };
  const portal = {
    portalId: `hub-${Date.now()}-${++hubSequence}`,
    origin,
    participation: participation.get(id) || "managed",
    ghost: ghostFor(widget, origin),
  };
  hubPortals.set(id, portal);
  participation.set(id, "floating");
  widget.el.dataset.layoutParticipation = "floating";
  widget.el.classList.add("hub-portaled");
  const hubButton = widget.el.querySelector(".widget-hub");
  if (hubButton) {
    hubButton.title = "拉回到原位置";
    hubButton.setAttribute("aria-label", `把 ${widget.label} 拉回原位置`);
  }
  // 记事本被关掉或收起着，就先打开、展开，内容区才有位置显示
  if (hidden.has(hubId)) setVisible(hubId, true);
  if (folds[hubId]?.collapsed) setFolded(hubId, false);
  watchHubArea();
  hubShown = id;
  placeHub();
  fitWindow();
  widget.el.dispatchEvent(new CustomEvent("winauto-hub-enter", {
    bubbles: true, detail: { id, label: widget.label, hubId, portalId: portal.portalId, origin: { ...origin } },
  }));
  navigateTo(hubId);
  return { portalId: portal.portalId, origin: { ...origin }, rect: { ...layout[id] } };
}

/** 从 Hub 精确回到发送前的位置；不会让原位以下的分页发生位移。 */
export function returnFromHub(id) {
  const widget = widgets.find((item) => item.id === id);
  const portal = hubPortals.get(id);
  if (!widget || !portal) return false;
  layout[id] = { ...portal.origin };
  participation.set(id, portal.participation);
  widget.el.dataset.layoutParticipation = portal.participation;
  widget.el.classList.remove("hub-portaled");
  const hubButton = widget.el.querySelector(".widget-hub");
  if (hubButton) {
    hubButton.title = "发送到 AI 记事本的 Hub";
    hubButton.setAttribute("aria-label", `发送 ${widget.label} 到 Hub`);
  }
  portal.ghost.remove();
  hubPortals.delete(id);
  hubConcealed.delete(id);
  if (hubShown === id) hubShown = null;
  apply(widget);
  updateHubHole();
  fitWindow();
  save();
  widget.el.dispatchEvent(new CustomEvent("winauto-hub-return", {
    bubbles: true, detail: { id, portalId: portal.portalId, rect: { ...layout[id] } },
  }));
  return true;
}

function navigationEvent(navigation, status, reason = null) {
  const detail = {
    navigationId: navigation.navigationId,
    id: navigation.id,
    status,
    reason,
    behavior: navigation.behavior,
    targetY: navigation.targetY,
  };
  navigation.widget.el.dispatchEvent(new CustomEvent("winauto-navigation-end", { bubbles: true, detail }));
  if (status === "completed") navigation.widget.el.dispatchEvent(new CustomEvent("winauto-navigated", { bubbles: true, detail }));
}

function cancelNavigation(reason, stop = true) {
  const navigation = activeNavigation;
  if (!navigation) return false;
  activeNavigation = null;
  cancelAnimationFrame(navigation.raf);
  if (stop) window.scrollTo({ top: window.scrollY, behavior: "auto" });
  navigationEvent(navigation, "canceled", reason);
  return true;
}

function monitorNavigation(navigation) {
  if (activeNavigation !== navigation) return;
  if (!navigation.widget.el.isConnected || hidden.has(navigation.id)) {
    cancelNavigation("target-unavailable");
    return;
  }
  const close = Math.abs(window.scrollY - navigation.targetY) <= 1;
  navigation.stableFrames = close ? navigation.stableFrames + 1 : 0;
  if (navigation.stableFrames >= 2) {
    activeNavigation = null;
    navigationEvent(navigation, "completed");
    return;
  }
  if (performance.now() - navigation.startedAt > 10000) {
    cancelNavigation("timeout");
    return;
  }
  navigation.raf = requestAnimationFrame(() => monitorNavigation(navigation));
}

/** 统一纵向视口导航；供 Task Bar、Send to Hub、MCP 与 extension 复用。 */
export function navigateTo(id, behavior = "smooth") {
  const w = widgets.find((item) => item.id === id);
  if (!w || hidden.has(id)) return false;
  cancelNavigation("superseded");
  const top = w.el.getBoundingClientRect().top + window.scrollY;
  const target = Math.max(0, Math.round(top - Math.max(16, (window.innerHeight - w.el.offsetHeight) / 2)));
  const reducedMotion = window.matchMedia?.("(prefers-reduced-motion: reduce)").matches;
  const actualBehavior = behavior === "auto" || reducedMotion ? "auto" : "smooth";
  const navigation = {
    navigationId: `navigation-${++navigationSequence}`,
    id,
    widget: w,
    behavior: actualBehavior,
    targetY: target,
    startedAt: performance.now(),
    stableFrames: 0,
    raf: 0,
  };
  activeNavigation = navigation;
  w.el.dispatchEvent(new CustomEvent("winauto-navigation-start", {
    bubbles: true,
    detail: { navigationId: navigation.navigationId, id, behavior: actualBehavior, targetY: target },
  }));
  window.scrollTo({ top: target, behavior: actualBehavior });
  navigation.raf = requestAnimationFrame(() => monitorNavigation(navigation));
  return true;
}

// AI 记事本侧栏选中 Hub 里的某个分页（或离开 Hub）
document.addEventListener("winauto-hub-show", (event) => showHub(event.detail?.id ?? null));

for (const type of ["wheel", "touchstart"]) {
  window.addEventListener(type, () => cancelNavigation("user-input"), { capture: true, passive: true });
}
window.addEventListener("keydown", (event) => {
  if (["ArrowUp", "ArrowDown", "PageUp", "PageDown", "Home", "End", " "].includes(event.key)) cancelNavigation("user-input");
}, true);

export function setVisible(id, visible) {
  const w = widgets.find((x) => x.id === id);
  if (!visible && hubPortals.has(id)) returnFromHub(id);
  const wasHidden = hidden.has(id);
  if (visible) {
    hidden.delete(id);
    if (w && wasHidden && isManaged(w)) {
      const current = layout[id];
      const collision = widgets.some((other) => other !== w && isManaged(other) && !hidden.has(other.id)
        && layout[other.id] && overlaps(current, layout[other.id]));
      if (collision) layout[id] = freeSpot(current, id);
      reflowManaged();
    } else if (w) {
      apply(w);
    }
  } else {
    hidden.add(id);
    if (w) apply(w);
  }
  save();
  fitWindow();
}

// ---------------------------------------------------------------- 渲染与保存

function apply(w) {
  const r = layout[w.id];
  Object.assign(w.el.style, { left: `${r.x}px`, top: `${r.y}px`, width: `${r.w}px`, height: `${r.h}px` });
  w.el.hidden = hidden.has(w.id) || hubConcealed.has(w.id);
  const collapsed = !!folds[w.id]?.collapsed;
  w.el.classList.toggle("folded", collapsed);
  const fold = w.el.querySelector("[data-widget-fold]");
  if (fold) {
    fold.title = collapsed ? "展开" : "收起";
    fold.setAttribute("aria-expanded", String(!collapsed));
    const label = fold.getAttribute("aria-label");
    if (label && /收起|展开/.test(label)) {
      fold.setAttribute("aria-label", label.replace(/收起|展开/, collapsed ? "展开" : "收起"));
    }
  }
  for (const cb of applyListeners) cb(w.id);
}

/** 收起 / 展开：当前大小记给当前状态，换成另一个状态记下的大小 */
function toggleFold(w) {
  const r = layout[w.id];
  const f = folds[w.id] || { collapsed: false };
  let next = f.w && f.h ? { w: f.w, h: f.h } : null;
  if (!next) {
    // 第一次收起：宽度不变，高度包住标题栏；窄 stick 可能是两行操作区。
    const top = w.el.getBoundingClientRect().top;
    const bottom = foldedChromeBottom(w.el, top);
    next = { w: r.w, h: f.collapsed ? Math.max(r.h, 280) : Math.max(MIN_H_FOLDED, Math.round(bottom ?? MIN_H_FOLDED)) };
  }
  folds[w.id] = { collapsed: !f.collapsed, w: r.w, h: r.h };
  layout[w.id] = { ...r, ...next };
  apply(w);
  // 第一次收起、收起状态有自己的内容：高度改成正好包住内容（apply 之后内容才显示出来，才量得到）
  const content = !f.collapsed && !(f.w && f.h) && w.el.querySelector("[data-widget-fold-content]");
  if (content) {
    const bottom = content.getBoundingClientRect().bottom - w.el.getBoundingClientRect().top;
    const pad = parseFloat(getComputedStyle(w.el).paddingBottom) || 0;
    layout[w.id] = { ...layout[w.id], h: Math.max(MIN_H_FOLDED, Math.ceil(bottom + pad)) };
    apply(w);
  }
  followHeight(w, r);
  save();
  fitWindow();
}

const overlapsX = (a, b) => Math.min(a.x + a.w, b.x + b.w) - Math.max(a.x, b.x) > 0;
const overlaps = (a, b) => overlapsX(a, b) && Math.min(a.y + a.h, b.y + b.h) - Math.max(a.y, b.y) > 0;

/**
 * 分页高度变了（收起 / 展开）之后，下面纵向吸附着它的分页跟着上下挪，间距不变：
 *   吸附着 = 上边正好在它下边隔一个吸附间距（标准间距或现有排版里在用的间距）、横向有重叠；
 *   连锁：吸附在这些分页下面的分页也一起挪。
 * 往上收时不压到没跟着挪的分页；往下展开后还会盖住的（没吸附的）分页，推到盖住它的分页下方隔一个标准间距。
 */
function followHeight(w, before) {
  if (!isManaged(w)) return;
  const after = layout[w.id];
  const delta = after.y + after.h - (before.y + before.h);
  if (!delta) return;
  const others = widgets.filter((o) => o !== w && isManaged(o) && !hidden.has(o.id));
  const gaps = spacingOf([before, ...others.map((o) => layout[o.id])]);
  const snappedBelow = (upper, lower) =>
    overlapsX(upper, lower) && gaps.some((g) => Math.abs(lower.y - (upper.y + upper.h + g)) <= 1);

  // 跟着挪的分页：从变高的这个分页（按变化前的大小，宽度取前后较宽的）往下找吸附链
  const root = { x: Math.min(before.x, after.x), w: Math.max(before.x + before.w, after.x + after.w) - Math.min(before.x, after.x), y: before.y, h: before.h };
  const moving = [];
  const queue = [root];
  while (queue.length) {
    const upper = queue.shift();
    for (const o of others) {
      if (moving.includes(o) || !snappedBelow(upper, layout[o.id])) continue;
      moving.push(o);
      queue.push(layout[o.id]);
    }
  }

  let shift = delta;
  if (shift < 0) {
    // 往上收：不能压到没跟着挪的分页（和它们至少留原来的间距，原来比标准间距大就留标准间距）
    for (const o of moving) {
      const ro = layout[o.id];
      for (const s of others) {
        if (moving.includes(s)) continue;
        const rs = layout[s.id];
        if (!overlapsX(ro, rs) || rs.y + rs.h > ro.y) continue;
        const gap = Math.min(GAP, ro.y - (rs.y + rs.h));
        shift = Math.max(shift, rs.y + rs.h + gap - ro.y);
      }
    }
  }
  for (const o of moving) {
    layout[o.id] = { ...layout[o.id], y: layout[o.id].y + shift };
    apply(o);
  }

  if (delta > 0) {
    // 展开后还会被盖住的分页往下推（推下去的分页也可能盖住别人，所以反复检查）
    const settled = [w, ...moving];
    for (let changed = true, guard = 0; changed && guard < 50; guard++) {
      changed = false;
      for (const o of others) {
        if (settled.includes(o)) continue;
        const original = layout[o.id];
        if (!settled.some((s) => overlaps(layout[s.id], original))) continue;
        // 一次推到 root 下方可能正好落在已随动的吸附分页上；继续逐层
        // 检查，直到同时避开整个 settled 链，再把它纳入链尾。
        let ro = { ...original };
        for (let pushGuard = 0; pushGuard < settled.length + 1; pushGuard++) {
          const covers = settled.filter((s) => overlaps(layout[s.id], ro));
          if (!covers.length) break;
          ro.y = Math.max(...covers.map((s) => layout[s.id].y + layout[s.id].h)) + GAP;
        }
        layout[o.id] = ro;
        apply(o);
        settled.push(o);
        changed = true;
      }
    }
  }
}

function save() {
  clearTimeout(saveTimer);
  saveTimer = setTimeout(() => {
    const persistedLayout = Object.fromEntries(Object.entries(layout).map(([id, rect]) => [
      id, { ...(hubPortals.get(id)?.origin || rect) },
    ]));
    const persistedHidden = new Set(hidden);
    const persistedFolds = { ...folds };
    call("ui_settings_set", { layout: persistedLayout, hidden: [...persistedHidden], folds: persistedFolds }).catch((e) => toast(`排版没保存：${e.message}`));
  }, 300);
}

function addHandles(w) {
  const grip = document.createElement("div");
  grip.className = "widget-grip";
  grip.title = "拖动";
  grip.addEventListener("pointerdown", (e) => interact(e, w, "move"));
  hoverExpands(grip);

  const close = document.createElement("button");
  close.className = "widget-close";
  close.type = "button";
  close.title = "关闭这个分页（设置里可以重新打开）";
  close.textContent = "×";
  close.addEventListener("click", () => {
    if (!closeListeners.some((cb) => cb(w.id))) setVisible(w.id, false);
  });

  const hub = document.createElement("button");
  hub.className = "widget-hub";
  hub.type = "button";
  hub.title = "发送到 AI 记事本的 Hub";
  hub.setAttribute("aria-label", `发送 ${w.label} 到 Hub`);
  hub.textContent = "↗";
  hub.addEventListener("click", (event) => {
    event.stopPropagation();
    if (hubPortals.has(w.id)) {
      returnFromHub(w.id);
      return;
    }
    w.el.dispatchEvent(new CustomEvent("winauto-hub-send-request", {
      bubbles: true, detail: { id: w.id, label: w.label },
    }));
  });
  const options = document.createElement("button");
  options.className = "widget-options";
  options.type = "button";
  options.title = "窗口设置与 Agent 权限";
  options.setAttribute("aria-label", `${w.label} 窗口设置`);
  options.textContent = "…";
  options.addEventListener("click", (event) => {
    event.stopPropagation();
    w.el.dispatchEvent(new CustomEvent("winauto-widget-menu-request", {
      bubbles: true, detail: { id: w.id, label: w.label, anchor: options },
    }));
  });
  const hubHead = w.el.querySelector(":scope > [data-widget-host-actions], :scope > .table-head, :scope > .stick-head, :scope > .webview-head");
  if (hubHead) {
    options.classList.add("widget-option-inline");
    hubHead.append(options);
    if (!w.el.hasAttribute("data-hub-host")) {
      hub.classList.add("widget-hub-inline");
      hubHead.append(hub);
    }
  }

  const handles = RESIZE_DIRS.map((dir) => {
    const h = document.createElement("div");
    h.className = "widget-resize";
    h.dataset.dir = dir;
    h.addEventListener("pointerdown", (e) => interact(e, w, dir));
    hoverExpands(h);
    return h;
  });
  w.el.append(grip, ...(hubHead ? [] : [options]), ...(w.el.hasAttribute("data-hub-host") || hubHead ? [] : [hub]), ...(w.el.dataset.widgetNoClose ? [] : [close]), ...handles);

  // 收起 / 展开不算改排版，钉住时也能用
  w.el.querySelector("[data-widget-fold]")?.addEventListener("click", (e) => {
    e.stopPropagation();
    toggleFold(w);
  });
}

// ---------------------------------------------------------------- 拖动与拉伸

// 鼠标停到拖动条、拉伸边缘上时就把窗口撑大（窗口透明看不出来）。
// 不在按下之后才撑大：拖动过程中改窗口大小，WebView2 可能丢掉那一刻的鼠标事件。
function hoverExpands(el) {
  el.addEventListener("pointerenter", () => {
    if (locked) return;
    hovering++;
    expandWindow();
  });
  el.addEventListener("pointerleave", () => {
    hovering = Math.max(0, hovering - 1);
    setTimeout(() => {
      if (!hovering && !interacting) fitWindow();
    }, 250);
  });
}

function interact(e, w, mode) {
  if (locked || e.button !== 0) return;
  e.preventDefault();
  e.stopPropagation();
  const handle = e.currentTarget;
  handle.setPointerCapture(e.pointerId);
  const start = { ...layout[w.id] };
  const baseline = Object.fromEntries(
    widgets.filter((item) => isManaged(item) && layout[item.id]).map((item) => [item.id, { ...layout[item.id] }]),
  );
  const sx = e.clientX;
  const sy = e.clientY;
  interacting++;
  w.el.classList.add("dragging");
  // 先把窗口撑到屏幕允许的最大范围（窗口透明，看不出来），拖到哪都不会被窗口边缘裁掉
  const limit = expandWindow();

  const others = isManaged(w)
    ? widgets.filter((o) => o.id !== w.id && isManaged(o) && !hidden.has(o.id)).map((o) => layout[o.id]).concat(hubOriginRects(w.id))
    : [];
  const gaps = spacingOf(others);
  // 可以收起 / 展开的分页：拉伸时也吸附到自己另一个状态记下的宽高，方便把两种状态排得一样齐
  const fold = folds[w.id];
  const own = { x: fold?.w ? [fold.w] : [], y: fold?.h ? [fold.h] : [] };
  // 拖到窗口下边缘：页面自动往下滚、画布往下撑，分页可以放到比现在的内容更低的地方（画布高度不设限）；拖到上边缘往回滚
  const scroller = document.scrollingElement;
  const startScroll = scroller.scrollTop;
  let lastEvent = null;
  let autoRaf = 0;
  let wantScroll = 0;         // compute() 算出来的：分页顶到画布底 / 顶了还想继续（1 往下、-1 往上）
  let moveDir = 0;            // 指针最近一次是往下（1）还是往上（-1）动的：大分页本来就顶着底边，只有指针往下动时才滚，往上一动立刻停
  let lastY = sy;

  const compute = (ev) => {
    // 每一帧从交互开始前的权威布局重算：窗口缩回时，被推挤分页会精确恢复而不是累积漂移。
    for (const [id, rect] of Object.entries(baseline)) {
      if (id !== w.id) layout[id] = { ...rect };
    }
    const scrolled = scroller.scrollTop - startScroll;
    const dx = ev.clientX - sx;
    const dy = ev.clientY - sy + scrolled;
    let { x, y, w: width, h: height } = start;
    const guides = [];
    if (mode === "move") {
      x = snapAxis(start.x + dx, width, others, gaps, "x", guides);
      y = snapAxis(start.y + dy, height, others, gaps, "y", guides);
    } else {
      let right = start.x + start.w;
      let bottom = start.y + start.h;
      if (mode.includes("e")) right = snapEdge(right + dx, "end", start.x, others, gaps, "x", guides, own.x);
      if (mode.includes("w")) x = snapEdge(start.x + dx, "start", right, others, gaps, "x", guides, own.x);
      if (mode.includes("s")) bottom = snapEdge(bottom + dy, "end", start.y, others, gaps, "y", guides, own.y);
      if (mode.includes("n")) y = snapEdge(start.y + dy, "start", bottom, others, gaps, "y", guides, own.y);
      width = right - x;
      height = bottom - y;
      // 最小尺寸；拉左边、上边时保持右边、下边不动
      if (width < MIN_W) { if (mode.includes("w")) x = right - MIN_W; width = MIN_W; }
      const minH = folds[w.id]?.collapsed ? MIN_H_FOLDED : MIN_H;
      if (height < minH) { if (mode.includes("n")) y = bottom - minH; height = minH; }
    }
    // 不出窗口左上，不出屏幕右下（页面滚下去多少，下边界就往下多少）
    const bottom = limit.bottom + scrolled;
    // 分页的下边顶到了画布底部还想往下（或上边顶到了顶部还想往上）：自动滚动、撑长画布
    wantScroll = y + height > bottom - AUTO_SCROLL_EDGE ? 1 : y < scrolled + AUTO_SCROLL_EDGE && scroller.scrollTop > 0 ? -1 : 0;
    const margin = isManaged(w) ? layoutMargin() : { left: 0, top: 0 };
    x = Math.max(margin.left, Math.min(x, limit.right - width));
    y = Math.max(margin.top, Math.min(y, bottom - height));
    width = Math.min(width, limit.right - x);
    height = Math.min(height, bottom - y);
    layout[w.id] = { x: Math.round(x), y: Math.round(y), w: Math.round(width), h: Math.round(height) };
    if (isManaged(w)) {
      followInteractionChain(w.id, start, baseline);
      reflowManaged();
    }
    else apply(w);
    showGuides(guides);
  };
  // 指针到了窗口上下边缘，或者分页本身顶到了画布的上下边；而且指针最近得是朝那个方向动的
  const scrollDir = (ev) => {
    const dir = ev.clientY > window.innerHeight - AUTO_SCROLL_EDGE ? 1 : ev.clientY < AUTO_SCROLL_EDGE && scroller.scrollTop > 0 ? -1 : wantScroll;
    return dir === moveDir ? dir : 0;
  };
  const autoScroll = () => {
    autoRaf = 0;
    const dir = lastEvent ? scrollDir(lastEvent) : 0;
    if (!dir) return;
    // 往下滚之前先把画布撑到能滚的高度；松手后 fitWindow 会按内容重新算（内容加一屏余量）
    if (dir > 0) main().style.minHeight = `${scroller.scrollTop + window.innerHeight + AUTO_SCROLL_STEP * 4}px`;
    scroller.scrollTop += dir * AUTO_SCROLL_STEP;
    compute(lastEvent);
    autoRaf = requestAnimationFrame(autoScroll);
  };
  const move = (ev) => {
    lastEvent = ev;
    if (ev.clientY !== lastY) moveDir = ev.clientY > lastY ? 1 : -1;
    lastY = ev.clientY;
    compute(ev);
    if (scrollDir(ev) && !autoRaf) autoRaf = requestAnimationFrame(autoScroll);
  };
  const end = () => {
    handle.removeEventListener("pointermove", move);
    cancelAnimationFrame(autoRaf);
    autoRaf = 0;
    lastEvent = null;
    showGuides([]);
    w.el.classList.remove("dragging");
    interacting--;
    save();
    fitWindow();
  };
  handle.addEventListener("pointermove", move);
  handle.addEventListener("lostpointercapture", end, { once: true });
}

// ---------------------------------------------------------------- 吸附

const AXIS = { x: { pos: "x", size: "w" }, y: { pos: "y", size: "h" } };

/**
 * 现有分页之间已经在用的间距（同一行左右相邻、同一列上下相邻），加上标准间距 GAP。
 * 放新位置时优先吸到这些间距，每行每列的间距就能保持一致。
 */
function spacingOf(rects) {
  const found = new Set([GAP]);
  for (const a of rects) {
    for (const b of rects) {
      if (a === b) continue;
      const overlapY = Math.min(a.y + a.h, b.y + b.h) - Math.max(a.y, b.y);
      const overlapX = Math.min(a.x + a.w, b.x + b.w) - Math.max(a.x, b.x);
      const gapX = b.x - (a.x + a.w);
      const gapY = b.y - (a.y + a.h);
      if (overlapY > 0 && gapX > 0 && gapX <= 80) found.add(Math.round(gapX));
      if (overlapX > 0 && gapY > 0 && gapY <= 80) found.add(Math.round(gapY));
    }
  }
  return [...found];
}

/** 在候选位置里找离 value 最近、且在吸附距离以内的那个 */
function nearest(value, candidates) {
  let best = null;
  for (const c of candidates) {
    const d = Math.abs(c.at - value);
    if (d <= SNAP && (!best || d < best.d)) best = { ...c, d };
  }
  return best;
}

/**
 * 移动时，一个轴上的吸附：
 *   起始边对齐别人的起始边 / 放在别人结束边之后隔一个间距 / 贴窗口边距；
 *   结束边对齐别人的结束边 / 放在别人起始边之前隔一个间距。
 */
function snapAxis(pos, size, others, gaps, axis, guides) {
  const { pos: p, size: s } = AXIS[axis];
  const margin = layoutMargin();
  const boundary = axis === "x" ? margin.left : margin.top;
  const starts = [{ at: boundary, line: boundary }];
  const ends = [];
  for (const o of others) {
    starts.push({ at: o[p], line: o[p] });
    ends.push({ at: o[p] + o[s], line: o[p] + o[s] });
    for (const g of gaps) {
      starts.push({ at: o[p] + o[s] + g, line: o[p] + o[s] + g, gap: g });
      ends.push({ at: o[p] - g, line: o[p] - g, gap: g });
    }
  }
  const byStart = nearest(pos, starts);
  const byEnd = nearest(pos + size, ends);
  if (byEnd && (!byStart || byEnd.d < byStart.d)) {
    guides.push({ axis, at: byEnd.line });
    return byEnd.at - size;
  }
  if (byStart) {
    guides.push({ axis, at: byStart.line });
    return byStart.at;
  }
  return pos;
}

/**
 * 拉伸时移动的那条边的吸附：对齐别人的同侧边、和别人隔一个间距，或者让宽/高和别人一样。
 * which = "end"（右边、下边）时 anchor 是起始边；which = "start"（左边、上边）时 anchor 是结束边。
 * ownSizes：这个分页自己另一个状态（收起 / 展开）的宽或高，也当作吸附目标。
 */
function snapEdge(edge, which, anchor, others, gaps, axis, guides, ownSizes = []) {
  const { pos: p, size: s } = AXIS[axis];
  const candidates = ownSizes.map((size) => {
    const at = which === "end" ? anchor + size : anchor - size;
    return { at, line: at, same: true };
  });
  for (const o of others) {
    const oStart = o[p];
    const oEnd = o[p] + o[s];
    if (which === "end") {
      candidates.push({ at: oEnd, line: oEnd }, { at: anchor + o[s], line: anchor + o[s], same: true });
      for (const g of gaps) candidates.push({ at: oStart - g, line: oStart - g });
    } else {
      candidates.push({ at: oStart, line: oStart }, { at: anchor - o[s], line: anchor - o[s], same: true });
      for (const g of gaps) candidates.push({ at: oEnd + g, line: oEnd + g });
    }
  }
  const best = nearest(edge, candidates);
  if (!best) return edge;
  guides.push({ axis, at: best.line });
  return best.at;
}

function showGuides(guides) {
  let layer = $("#snap-guides");
  if (!layer) {
    layer = document.createElement("div");
    layer.id = "snap-guides";
    main().append(layer);
  }
  layer.replaceChildren(...guides.map((g) => {
    const line = document.createElement("div");
    line.className = `snap-guide ${g.axis}`;
    line.style[g.axis === "x" ? "left" : "top"] = `${g.at}px`;
    return line;
  }));
}

// ---------------------------------------------------------------- 窗口大小

function tauriWindow() {
  return window.__TAURI__?.window?.getCurrentWindow();
}

/** 屏幕可用区域相对窗口左上角的范围（CSS 像素） */
function workArea() {
  const g = getGeometry();
  if (!g?.work) return null;
  const s = g.scale || 1;
  return {
    scale: s,
    left: (g.work.x - g.window.x) / s,
    top: (g.work.y - g.window.y) / s,
    right: (g.work.x + g.work.width - g.window.x) / s,
    bottom: (g.work.y + g.work.height - g.window.y) / s,
    width: g.work.width / s,
    height: g.work.height / s,
    g,
  };
}

function mainTop() {
  return main().getBoundingClientRect().top;
}

/** 把窗口撑到从当前位置往右下能到的最大范围，返回分页可以用的右边界、下边界（相对 main） */
function expandWindow() {
  const area = workArea();
  if (!area) return {
    right: window.innerWidth - EDGE_PAD - effectiveInsets.right,
    bottom: window.innerHeight - mainTop() - EDGE_PAD - effectiveInsets.bottom,
  };
  resizeWindow(area.right, area.bottom);
  return {
    right: area.right - EDGE_PAD - effectiveInsets.right,
    bottom: area.bottom - mainTop() - EDGE_PAD - effectiveInsets.bottom,
  };
}

/** 顶栏里按钮、标题排开需要的宽度 */
function topbarWidth() {
  const bar = $(".topbar");
  const style = getComputedStyle(bar);
  const items = [...bar.children].filter((c) => !c.classList.contains("spacer") && c.offsetWidth);
  const gap = parseFloat(style.columnGap) || 0;
  return items.reduce((sum, c) => sum + c.offsetWidth, 0) + gap * Math.max(0, items.length - 1)
    + parseFloat(style.paddingLeft) + parseFloat(style.paddingRight);
}

/**
 * 窗口撑满屏幕可用区域（整块桌面就是画布，滚动条固定在屏幕右缘；透明处点击穿透，见 hittest.js）。
 * 画布（main）比内容多留一屏：内容没填满屏幕时也能往下滚一屏，把分页拖到更低的地方（拖到窗口下边缘时还会继续往下撑）。
 * 拿不到屏幕信息（浏览器里调试）时退回按内容大小。
 */
export function fitWindow() {
  if (interacting || hovering) return;
  const visible = widgets.filter((w) => !hidden.has(w.id)).map((w) => layout[w.id]).concat(hubOriginRects());
  const right = visible.length ? Math.max(...visible.map((r) => r.x + r.w)) : 0;
  const bottom = visible.length ? Math.max(...visible.map((r) => r.y + r.h)) : 0;
  const area = workArea();
  main().style.minHeight = area ? `${Math.ceil(bottom + EDGE_PAD + area.height)}px` : "";
  if (area) {
    sizeWithin(area.width, area.height);
    return;
  }
  const width = Math.ceil(Math.max(topbarWidth(), right + EDGE_PAD));
  const height = Math.ceil(mainTop() + bottom + EDGE_PAD);
  sizeWithin(width, height);
}

/**
 * 按需要的大小设置窗口，并决定窗口位置：
 *   启动时贴到屏幕可用区域左上角；之后离某条边不到 DOCK 就吸上去；超出屏幕时往回挪，挪不动再缩
 */
function sizeWithin(width, height) {
  const area = workArea();
  if (!area) return;
  width = Math.min(width, area.width);
  height = Math.min(height, area.height);
  const { g, scale } = area;
  const workRight = g.work.x + g.work.width;
  const workBottom = g.work.y + g.work.height;
  const w = width * scale;
  const h = height * scale;
  const dock = DOCK * scale;
  let x = g.window.x;
  let y = g.window.y;
  if (dockTopLeft) {
    x = g.work.x;
    y = g.work.y;
    dockTopLeft = false;
  } else {
    if (Math.abs(x - g.work.x) <= dock) x = g.work.x;
    else if (Math.abs(x + w - workRight) <= dock) x = Math.round(workRight - w);
    if (Math.abs(y - g.work.y) <= dock) y = g.work.y;
    else if (Math.abs(y + h - workBottom) <= dock) y = Math.round(workBottom - h);
  }
  if (x + w > workRight) x = Math.round(workRight - w);
  if (y + h > workBottom) y = Math.round(workBottom - h);
  if (x < g.work.x) x = g.work.x;
  if (y < g.work.y) y = g.work.y;
  const win = tauriWindow();
  if (x !== g.window.x || y !== g.window.y) {
    win?.setPosition(new window.__TAURI__.dpi.PhysicalPosition(x, y)).catch(() => {});
  }
  resizeWindow(width, height);
}

function resizeWindow(width, height) {
  width = Math.round(width);
  height = Math.round(height);
  if (Math.abs(window.innerWidth - width) < 1 && Math.abs(window.innerHeight - height) < 1) return;
  tauriWindow()?.setSize(new window.__TAURI__.dpi.LogicalSize(width, height)).catch(() => {});
}

// 窗口被拖动后停下来时，再按排版检查一次：靠近屏幕边缘就吸上去，并确保不超出屏幕
function scheduleFit() {
  clearTimeout(fitTimer);
  fitTimer = setTimeout(fitWindow, 400);
}

// ---------------------------------------------------------------- 子窗口

// 子窗口（设置、捕捉窗口、提示、扩展的对话框）打开时：窗口至少要放得下它；
// 并告诉壳把主窗口临时提到最顶（主窗口平时沉在桌面底层、贴住的窗口又在它上面，子窗口会被压住点不到），
// 和子窗口重叠的贴住窗口壳会暂时藏起来。同时开着几个子窗口时以最后关的为准恢复。
let dialogsOpen = 0;
function patchDialogs() {
  const showModal = HTMLDialogElement.prototype.showModal;
  HTMLDialogElement.prototype.showModal = function () {
    const [needW, needH] = this.classList.contains("wide") ? DIALOG_SIZE.wide : DIALOG_SIZE.normal;
    if (!this.dataset.holdsWindow) {
      this.dataset.holdsWindow = "1";
      interacting++;
      dialogsOpen++;
      this.addEventListener("close", () => {
        delete this.dataset.holdsWindow;
        interacting--;
        dialogsOpen--;
        if (!dialogsOpen) window.__TAURI__?.core?.invoke("set_dialog_open", { open: false, rect: null }).catch(() => {});
        fitWindow();
      }, { once: true });
    }
    sizeWithin(Math.max(window.innerWidth, needW), Math.max(window.innerHeight, needH));
    const result = showModal.call(this);
    makeDialogDraggable(this);
    reportDialogRect(this);
    return result;
  };
}

/** 告诉壳子窗口现在在哪：壳把主窗口提到最顶，并暂时藏起和它重叠的贴住窗口 */
function reportDialogRect(dialog) {
  const r = dialog.getBoundingClientRect();
  window.__TAURI__?.core?.invoke("set_dialog_open", { open: true, rect: [r.left - 20, r.top - 20, r.width + 40, r.height + 40] }).catch(() => {});
}

const DIALOG_DRAG_STRIP = 44;   // 子窗口顶部这么高的一条可以按住拖动（标题所在）
const DIALOG_NOT_DRAGGABLE = "button, input, select, textarea, a, label, summary, [contenteditable], [role=button]";

/** 子窗口按住顶部标题区域拖动（和普通窗口的标题栏一样），只在窗口可见范围内移动。每个子窗口只装一次。 */
function makeDialogDraggable(dialog) {
  if (dialog.dataset.draggable) return;
  dialog.dataset.draggable = "1";
  dialog.addEventListener("pointerdown", (event) => {
    if (event.button !== 0 || event.target.closest(DIALOG_NOT_DRAGGABLE)) return;
    const start = dialog.getBoundingClientRect();
    if (event.clientY - start.top > DIALOG_DRAG_STRIP) return;
    event.preventDefault();
    const dx = event.clientX - start.left;
    const dy = event.clientY - start.top;
    dialog.setPointerCapture(event.pointerId);
    dialog.classList.add("dialog-dragging");
    const move = (e) => {
      const left = Math.min(Math.max(0, e.clientX - dx), Math.max(0, window.innerWidth - start.width));
      const top = Math.min(Math.max(0, e.clientY - dy), Math.max(0, window.innerHeight - start.height));
      Object.assign(dialog.style, { margin: "0", left: `${left}px`, top: `${top}px`, right: "auto", bottom: "auto" });
    };
    const end = () => {
      dialog.classList.remove("dialog-dragging");
      dialog.removeEventListener("pointermove", move);
      dialog.removeEventListener("pointerup", end);
      dialog.removeEventListener("pointercancel", end);
      if (dialog.open) reportDialogRect(dialog);
    };
    dialog.addEventListener("pointermove", move);
    dialog.addEventListener("pointerup", end);
    dialog.addEventListener("pointercancel", end);
  });
  // 关掉再打开时回到正中
  dialog.addEventListener("close", () => {
    for (const key of ["margin", "left", "top", "right", "bottom"]) dialog.style[key] = "";
  });
}
