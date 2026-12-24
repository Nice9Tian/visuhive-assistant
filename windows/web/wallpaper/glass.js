// 主界面的动态玻璃：动态壁纸开着时，磨砂控件和 B 皮肤卡片的 1px 亮边跟着壁纸每帧刷新（30 帧）。
// 同一条端口还把这个页面的滚动位置（光源跟着转）和「小球颜色」按钮的选择发给渲染器。
//
// 渲染器（底图窗口的 Worker）每帧截出主窗口底下那块，发来一张模糊图和一张提亮图；这里把它们画在页面最底下的
// 两块画布上，再按控件的形状裁出来：模糊画布只露在磨砂控件底下，提亮画布只露在卡片的 1px 边上。
// 这些表面自己就不再铺壁纸（theme.css 里 body.wall-live 那一节），只留一层半透明底色盖在画布上。
//
// 子窗口、右键菜单、提示条、浮层在浏览器的顶层，页面底下的画布伸不到那里，它们还用每秒一张的截图（main.js）。
// 两秒收不到新图（动态壁纸关了、被全屏程序盖住停了）就去掉 wall-live，回到原来的外观。

// 和 theme.css 里「谁需要磨砂」「谁有亮边」的规则对应
const FROST = {
  "theme-B": ["button", ".select-wrap", ".table-wrap"],
  "theme-C": ["button", ".select-wrap", ".table-wrap", ".chip"],
};
const RING = {
  "theme-B": [".group", ".widget-glass", ".table-panel"],
  "theme-C": [],
};
// 顶层里的、或者本来就是平的（菜单里的按钮、分页的「×」）不算
const SKIP = "dialog, .context-menu, .toast, .popover-surface, .widget-close";
const STALE_MS = 2000;

let getGeometry = () => null;
let blurRadius = 22;
let port = null;
let lastFrame = 0;
let liveOn = false;
const canvases = {};

function makeCanvas(id) {
  const c = document.createElement("canvas");
  c.id = id;
  c.className = "wall-live-layer";
  c.setAttribute("aria-hidden", "true");
  document.body.prepend(c);
  return { el: c, ctx: c.getContext("2d") };
}

function setLive(on) {
  if (on === liveOn) return;
  liveOn = on;
  document.body.classList.toggle("wall-live", on);
  for (const c of Object.values(canvases)) c.el.hidden = !on;
}

// ---------------------------------------------------------------- 和渲染器的连接

function sendRect() {
  const g = getGeometry();
  if (!port || !g?.window) return;
  const scale = g.scale || devicePixelRatio;
  port.postMessage({
    type: "rect",
    rect: { x: g.window.x, y: g.window.y, width: Math.round(innerWidth * scale), height: Math.round(innerHeight * scale) },
    blur: Math.round(blurRadius * scale),
  });
}

// 光源跟着这个页面的滚动转、小球颜色按钮：都顺着同一条端口发给渲染器；重连后（壁纸窗口重开过）再发一遍
let accent = 0;
function sendScroll() {
  port?.postMessage({ type: "scroll", y: window.scrollY });
}

export function setAccent(index) {
  accent = index;
  port?.postMessage({ type: "accent", index });
}

// 设置里的帧率挡位（30 / 60 / 90）
let fps = 30;
export function setFps(value) {
  fps = value;
  port?.postMessage({ type: "fps", value });
}

function connect() {
  try {
    port?.postMessage({ type: "bye" });
    port?.close();
    const relay = new SharedWorker("/wallpaper/relay.js", { name: "winauto-wallpaper-relay" });
    const channel = new MessageChannel();
    port = channel.port1;
    port.onmessage = (e) => onFrame(e.data);
    port.start();
    relay.port.start();
    relay.port.postMessage({ type: "glass", port: channel.port2 }, [channel.port2]);
    sendRect();
    sendScroll();
    port.postMessage({ type: "accent", index: accent });
    port.postMessage({ type: "fps", value: fps });
  } catch (err) {
    console.warn("动态玻璃连不上渲染器", err);
    port = null;
  }
}

// 渲染器因为鼠标一分钟没动而暂停：画布留着最后一帧，不当成「壁纸关了」退回原来的外观
let paused = false;

function onFrame(m) {
  if (m?.type === "paused") { paused = true; return; }
  if (m?.type !== "frame") return;
  paused = false;
  const g = getGeometry();
  if (g?.window) {
    const scale = g.scale || devicePixelRatio;
    const w = Math.round(innerWidth * scale), h = Math.round(innerHeight * scale);
    for (const c of Object.values(canvases)) {
      if (c.el.width !== w || c.el.height !== h) { c.el.width = w; c.el.height = h; }
    }
    const lift = canvases.lift.ctx;
    lift.clearRect(0, 0, w, h);
    lift.drawImage(m.lift, m.liftAt.x - g.window.x, m.liftAt.y - g.window.y);
    const blur = canvases.blur.ctx;
    blur.clearRect(0, 0, w, h);
    blur.drawImage(m.blur, m.blurAt.x - g.window.x, m.blurAt.y - g.window.y, m.blurAt.width, m.blurAt.height);
    lastFrame = performance.now();
    setLive(true);
  }
  m.lift.close();
  m.blur.close();
  port?.postMessage({ type: "ack" });
}

// ---------------------------------------------------------------- 按控件形状裁剪画布

function themeClass() {
  return document.body.classList.contains("theme-C") ? "theme-C" : "theme-B";
}

// 元素在视口里真正露出来的部分：和所有会裁剪内容的祖先（滚动区域等）求交，滚出去的控件不留磨砂
function visibleRect(el) {
  const r = el.getBoundingClientRect();
  if (r.width < 1 || r.height < 1) return null;
  let { left, top, right, bottom } = r;
  for (let a = el.parentElement; a && a !== document.body; a = a.parentElement) {
    const s = getComputedStyle(a);
    if (s.display === "none" || s.visibility === "hidden") return null;
    if (s.overflowX !== "visible" || s.overflowY !== "visible") {
      const ar = a.getBoundingClientRect();
      left = Math.max(left, ar.left); top = Math.max(top, ar.top);
      right = Math.min(right, ar.right); bottom = Math.min(bottom, ar.bottom);
      if (right <= left || bottom <= top) return null;
    }
  }
  return { full: r, left, top, right, bottom };
}

// 圆角矩形的 SVG 路径（CSS 像素）
function roundRect(x, y, w, h, radius) {
  const r = Math.max(0, Math.min(radius, w / 2, h / 2));
  if (r === 0) return `M${x} ${y}h${w}v${h}h${-w}Z`;
  return `M${x + r} ${y}h${w - 2 * r}a${r} ${r} 0 0 1 ${r} ${r}v${h - 2 * r}a${r} ${r} 0 0 1 ${-r} ${r}`
    + `h${-(w - 2 * r)}a${r} ${r} 0 0 1 ${-r} ${-r}v${-(h - 2 * r)}a${r} ${r} 0 0 1 ${r} ${-r}Z`;
}

function shapes(selectors, ring) {
  if (!selectors.length) return "";
  let d = "";
  for (const el of document.querySelectorAll(selectors.join(","))) {
    if (el.closest(SKIP)) continue;
    const v = visibleRect(el);
    if (!v) continue;
    const radius = parseFloat(getComputedStyle(el).borderTopLeftRadius) || 0;
    const { full } = v;
    // 被滚动区域裁掉一部分的，按露出来的矩形（不带圆角）裁
    const clipped = v.left > full.left + 0.5 || v.top > full.top + 0.5 || v.right < full.right - 0.5 || v.bottom < full.bottom - 0.5;
    const [x, y, w, h] = clipped
      ? [v.left, v.top, v.right - v.left, v.bottom - v.top]
      : [full.left, full.top, full.width, full.height];
    d += roundRect(x, y, w, h, clipped ? 0 : radius);
    // 亮边：外圈减内圈（evenodd），只留 1px
    if (ring && !clipped && w > 2 && h > 2) d += roundRect(x + 1, y + 1, w - 2, h - 2, Math.max(0, radius - 1));
  }
  return d;
}

let lastClip = { blur: null, lift: null };
function updateClips() {
  if (!liveOn) return;
  const theme = themeClass();
  const blur = shapes(FROST[theme], false);
  const lift = shapes(RING[theme], true);
  if (blur !== lastClip.blur) {
    canvases.blur.el.style.clipPath = blur ? `path("${blur}")` : "inset(100%)";
    lastClip.blur = blur;
  }
  if (lift !== lastClip.lift) {
    canvases.lift.el.style.clipPath = lift ? `path(evenodd, "${lift}")` : "inset(100%)";
    lastClip.lift = lift;
  }
}

// ---------------------------------------------------------------- 入口

export function start({ geometry, blur }) {
  getGeometry = geometry;
  blurRadius = blur;
  canvases.blur = makeCanvas("wall-live-blur");
  canvases.lift = makeCanvas("wall-live-lift");
  setLive(false);
  connect();
  // 每帧对一次形状（拖动、滚动、展开收起都会变）；只有真的变了才改 clip-path
  const loop = () => { updateClips(); requestAnimationFrame(loop); };
  requestAnimationFrame(loop);
  // 两秒没新图：退回原来的外观；再过一会儿重连一次（壁纸窗口可能刷新过、刚被打开）
  let lastConnect = performance.now();
  setInterval(() => {
    const now = performance.now();
    const idle = now - lastFrame;
    if (paused) return;
    if (liveOn && idle > STALE_MS) setLive(false);
    if (idle > STALE_MS * 2 && now - lastConnect > 5000) {
      lastConnect = now;
      connect();
    }
  }, 1000);
  addEventListener("resize", sendRect);
  // 滚动时每帧最多报一次
  let scrollQueued = false;
  addEventListener("scroll", () => {
    if (scrollQueued) return;
    scrollQueued = true;
    requestAnimationFrame(() => { scrollQueued = false; sendScroll(); });
  }, { passive: true });
  addEventListener("pagehide", () => port?.postMessage({ type: "bye" }));
}

// 窗口挪了、缩放了（壳推来新的 geometry）
export function geometryChanged() {
  sendRect();
}
