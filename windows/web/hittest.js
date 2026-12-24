// 点击穿透：把页面上「该接鼠标」的区域报给壳（set_hit_regions），壳让其他透明的地方把点击穿到后面去。
//
// 可点区域：顶栏里的标题和按钮、每个显示中的分页（外扩一点，拉伸边缘和阴影附近也好点）、
// 宿主 overlay（如左侧导航）、右键菜单、提示条。
// 开着子窗口（dialog）、按着鼠标（拖动分页、拖按钮、拉伸、选文字）时，整个窗口都能点（报 null）——
// 拖动时鼠标会跑出分页范围，窗口一旦忽略鼠标，页面就收不到后面的移动和松开。
// 页面结构、样式、窗口大小变了就重新报；另外每秒兜底报一次。

const PAD = 8;   // 分页四周外扩的像素

let pending = false;
let last = "";
let pressed = false;

function invoke(regions) {
  const text = JSON.stringify(regions);
  if (text === last) return;
  last = text;
  window.__TAURI__?.core?.invoke("set_hit_regions", { regions }).catch(() => {
    last = "";
  });
}

function rectOf(el, pad = 0) {
  const r = el.getBoundingClientRect();
  if (!r.width || !r.height) return null;
  return [Math.floor(r.left - pad), Math.floor(r.top - pad), Math.ceil(r.width + pad * 2), Math.ceil(r.height + pad * 2)];
}

function clientRectOf(el) {
  const r = el.getBoundingClientRect();
  if (!el.clientWidth || !el.clientHeight) return null;
  return [Math.floor(r.left + el.clientLeft), Math.floor(r.top + el.clientTop), Math.ceil(el.clientWidth), Math.ceil(el.clientHeight)];
}

/** 矩形 outer 去掉 inner 后剩下的部分，最多 4 块（上、下、左、右） */
export function subtract(outer, inner) {
  if (!outer) return [];
  if (!inner) return [outer];
  const [ox, oy, ow, oh] = outer;
  const [ix, iy, iw, ih] = inner;
  const left = Math.max(ox, ix), top = Math.max(oy, iy);
  const right = Math.min(ox + ow, ix + iw), bottom = Math.min(oy + oh, iy + ih);
  if (right <= left || bottom <= top) return [outer];
  return [
    [ox, oy, ow, top - oy],
    [ox, bottom, ow, oy + oh - bottom],
    [ox, top, left - ox, bottom - top],
    [right, top, ox + ow - right, bottom - top],
  ].filter(([, , w, h]) => w > 0 && h > 0);
}

/** 当前该接鼠标的区域（null 表示整个窗口）；也给测试用 */
export function collect() {
  // 子窗口开着、正在拖动 / 拉伸：整个窗口都要接鼠标
  if (pressed || document.querySelector("dialog[open]")) return null;
  const rects = [];
  for (const el of document.querySelectorAll(".topbar > *")) {
    if (!el.hidden) rects.push(rectOf(el, 4));
  }
  // 用户点进了贴住的窗口：内容区改成穿透，点击和滚轮直接落到组件下面的窗口。
  // 要从所有分页里扣掉——分页被发送到 Hub 时叠在记事本上，记事本那块也得让开
  // 只扣内容区里真正露出窗口的部分：内容区可滚动时右边 / 下边的滚动条还要接鼠标
  const holes = [...document.querySelectorAll(".widget.stick.is-engaged:not([hidden]) .stick-body")]
    .map((body) => clientRectOf(body)).filter(Boolean);
  const pierce = (rect) => holes.reduce((parts, hole) => parts.flatMap((part) => subtract(part, hole)), rect ? [rect] : []);
  for (const el of document.querySelectorAll(".widget:not([hidden])")) rects.push(...pierce(rectOf(el, PAD)));
  for (const el of document.querySelectorAll("[data-host-overlay]:not([hidden])")) rects.push(rectOf(el, 2));
  // 挡住钉住窗口露在视口外那部分的实体背景（stick.js placeBackdrop）：接住鼠标，视口那块照常交给分页 / 窗口
  for (const el of document.querySelectorAll(".window-backdrop:not([hidden])")) {
    const hole = (el.dataset.hole || "").split(",").map(Number);
    rects.push(...subtract(rectOf(el), hole.length === 4 && hole.every(Number.isFinite) ? hole : null));
  }
  for (const el of document.querySelectorAll(".context-menu:not([hidden]), .toast")) rects.push(rectOf(el, 2));
  return rects.filter(Boolean);
}

export function update() {
  if (pending) return;
  pending = true;
  requestAnimationFrame(() => {
    pending = false;
    invoke(collect());
  });
}

export function setup() {
  if (!window.__TAURI__?.core?.invoke) return;
  new MutationObserver(update).observe(document.body, {
    subtree: true, childList: true, attributes: true, attributeFilter: ["style", "class", "hidden", "open"],
  });
  window.addEventListener("pointerdown", () => {
    pressed = true;
    last = "";
    invoke(null);   // 立即生效，不等下一帧
  }, true);
  for (const type of ["pointerup", "pointercancel", "blur"]) {
    window.addEventListener(type, () => {
      pressed = false;
      update();
    }, true);
  }
  window.addEventListener("resize", update);
  window.addEventListener("winauto-geometry", update);
  document.addEventListener("scroll", update, true);
  setInterval(() => {
    last = "";   // 兜底：壳那边状态丢了（比如页面重载）也能恢复
    update();
  }, 1000);
  update();
}
