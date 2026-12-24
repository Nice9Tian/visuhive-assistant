// 动态壁纸的渲染器（Worker）：场景只算一次、只有一份状态。
//
//   底图窗口（web/wallpaper.html）自己建这个 Worker（专用 Worker，不是 SharedWorker），把 canvas 交过来，
//   场景全分辨率画在上面；主界面（web/main.js）不连它，而是在 BroadcastChannel「winauto-wallpaper」上
//   每 2 秒要一次截图，这里每秒回一张清晰 + 一张模糊的整屏截图，换掉磨砂玻璃底下那张静态壁纸。
//
// 为什么画布必须属于建这个 Worker 的页面：Edge 153 / WebView2 实测，worker 对「不是创建它的那个页面」的
// WebGPU 画布调用 getCurrentTexture 会把 worker 卡死（原型里是第二个页面的画布；装进壳里时主界面先建了
// SharedWorker，底图窗口的画布就成了第二个页面的，渲染器一帧都画不出来）。所以只让底图页面自己建、自己用。
//
// 节拍：three 的动画循环要 requestAnimationFrame，这里补一个由底图页面每帧发 tick 驱动的版本
// （跟着显示器垂直同步走）。底图窗口被全屏程序完全盖住时它的 rAF 停了，渲染也就跟着停。

import { createWallpaper } from "./scene.js";

// ---------------------------------------------------------------- 由页面驱动的 requestAnimationFrame

const rafCallbacks = new Map();
let rafSeq = 0;
self.requestAnimationFrame = (cb) => { rafCallbacks.set(++rafSeq, cb); return rafSeq; };
self.cancelAnimationFrame = (id) => { rafCallbacks.delete(id); };

let lastTick = -Infinity;
// 画面锁帧（默认 30，主界面设置里可选 30 / 60 / 90）：壁纸不需要跟着显示器 180Hz 跑，锁 30 帧时显卡和
// 每帧给玻璃出图的开销都省 6 倍。页面每个垂直同步都发 tick，这里只在距上一帧满一个帧间隔时才画；留 2ms 余量，
// 免得 tick 的时间抖动让 180Hz 下偶尔多等一个周期（30 帧 = 每 6 个周期画一帧）。物理不受影响，每个 tick 都走
let MIN_TICK_GAP = 1000 / 30 - 2;
function setFps(fps) {
  const value = [30, 60, 90].includes(Number(fps)) ? Number(fps) : 30;
  MIN_TICK_GAP = 1000 / value - 2;
}

// 排查用：DevTools / CDP 里对这个 worker 执行 __wpDebug() 看它的状态
const stats = { ticks: 0, frames: 0, snapshots: 0, lastError: "" };
self.__wpDebug = () => ({
  ...stats,
  pendingRaf: rafCallbacks.size,
  hasWallpaper: !!wallpaper, hasRenderer: !!wallpaper?.wp, building: !!building,
  rect: wallpaper?.rect, dpr: wallpaper?.dpr, snapshotWanted: performance.now() - snapshotWantedAt < 5000, ports: allPorts.size,
});

// 鼠标一分钟没动：物理和显卡渲染全停（画面停在最后一帧），省显卡；鼠标一动马上接着跑。
// 壳只在光标动了才推位置，所以「多久没收到 pointer」就是「鼠标多久没动」。
// 停的时候告诉主界面（端口和频道都发），它的玻璃留着最后一帧，别以为壁纸关了退回静态壁纸
const IDLE_MS = 60_000;
let lastPointerAt = performance.now();
let paused = false;
function setPaused(value) {
  if (value === paused) return;
  paused = value;
  if (paused) {
    try { glass?.port.postMessage({ type: "paused" }); } catch {}
    channel.postMessage({ type: "paused" });
  } else {
    lastTick = -Infinity;   // 恢复后马上画一帧
  }
}

function tick() {
  const now = performance.now();
  stats.ticks++;
  setPaused(now - lastPointerAt > IDLE_MS);
  if (paused) return;
  // 物理每个节拍都走（场景里按固定步长攒着走），只有画面锁帧
  try { wallpaper?.wp?.step(now); } catch (err) { reportError(err); }
  if (now - lastTick < MIN_TICK_GAP) return;
  lastTick = now;
  const callbacks = [...rafCallbacks.values()];
  rafCallbacks.clear();
  for (const cb of callbacks) {
    try { cb(now); } catch (err) { reportError(err); }
  }
}

// ---------------------------------------------------------------- 状态

let wallpaper = null;          // { port, canvas, rect, dpr, wp }
let building = null;
const allPorts = new Set();
// 主界面在这个频道上定时要截图；超过 5 秒没人要就不截
const channel = new BroadcastChannel("winauto-wallpaper");
let snapshotWantedAt = -Infinity;
let blurRadius = 22;
channel.onmessage = (e) => {
  if (e.data?.type !== "want-snapshot") return;
  if (performance.now() - snapshotWantedAt > 5000) lastSnapshot = -Infinity;   // 刚开始要：马上给一张
  snapshotWantedAt = performance.now();
  if (e.data.blur) blurRadius = e.data.blur;
};

function log(port, text) { try { port.postMessage({ type: "log", text }); } catch {} }

// worker 里的异常在页面控制台看不到，转发给所有连着的页面（同一条最多每秒一次）
const reported = new Map();
function reportError(err) {
  const text = `${err?.message || err}`;
  stats.lastError = text;
  const now = performance.now();
  if (now - (reported.get(text) ?? -Infinity) < 1000) return;
  reported.set(text, now);
  const stack = `${err?.stack || ""}`.split("\n").slice(0, 4).join("\n");
  for (const port of allPorts) log(port, `动态壁纸出错：${text}\n${stack}`);
}
self.addEventListener("error", (e) => reportError(e.error || e.message));
self.addEventListener("unhandledrejection", (e) => reportError(e.reason));

// ---------------------------------------------------------------- 底图

async function adoptWallpaper(port, { canvas, rect, dpr }) {
  // 底图页面刷新 / 重开：旧渲染器整个丢掉，用新 canvas 重建
  if (wallpaper?.wp) {
    wallpaper.wp.renderer.setAnimationLoop(null);
    wallpaper.wp.renderer.dispose();
  }
  wallpaper = { port, canvas, rect, dpr, wp: null };
  const mine = wallpaper;
  building = (async () => {
    const wp = await createWallpaper(canvas, {
      width: Math.max(1, rect.width), height: Math.max(1, rect.height), pixelRatio: dpr,
    });
    if (wallpaper !== mine) { wp.renderer.dispose(); return; }
    mine.wp = wp;
    wp.set({});   // 把默认参数里的曝光、GI、颗粒这些 uniform 应用上
    wp.setAccent(pending.accent);
    wp.setLightScroll(pending.scroll);
    wp.renderer.setAnimationLoop(frame);
    log(port, "渲染器就绪");
  })();
  try { await building; } finally { building = null; }
}

// ---------------------------------------------------------------- 每帧

const SNAPSHOT_INTERVAL = 1000;   // 毫秒；主界面的磨砂玻璃每秒换一次底图
let lastSnapshot = -Infinity;
let snapshotBusy = false;

function frame(now) {
  const wp = wallpaper?.wp;
  if (!wp) return;
  stats.frames++;
  wp.frame(now);
  sendGlass();
  if (now - snapshotWantedAt < 5000 && !snapshotBusy && now - lastSnapshot >= SNAPSHOT_INTERVAL) {
    lastSnapshot = now;
    // 必须在画完的同一个任务里截：WebGPU 画布的内容上屏后就不保证还在
    snapshotBusy = true;
    createImageBitmap(wallpaper.canvas)
      .then((bitmap) => sendSnapshot(bitmap))
      .catch(reportError)
      .finally(() => { snapshotBusy = false; });
  }
}

// 清晰图原尺寸；模糊图缩到一半再模糊（反正要糊，省一半编码时间），模糊半径由主界面按它的缩放给
async function sendSnapshot(bitmap) {
  const { width, height } = bitmap;
  const sharpCanvas = new OffscreenCanvas(width, height);
  sharpCanvas.getContext("2d").drawImage(bitmap, 0, 0);
  const sharp = await sharpCanvas.convertToBlob({ type: "image/jpeg", quality: 0.9 });

  const blurCanvas = new OffscreenCanvas(Math.ceil(width / 2), Math.ceil(height / 2));
  const ctx = blurCanvas.getContext("2d");
  ctx.filter = `blur(${Math.max(1, Math.round(blurRadius / 2))}px)`;
  // 模糊会把边缘拉进透明，先铺一圈原图再画，边上不发黑
  ctx.drawImage(bitmap, -8, -8, blurCanvas.width + 16, blurCanvas.height + 16);
  bitmap.close();
  const blurred = await blurCanvas.convertToBlob({ type: "image/jpeg", quality: 0.85 });

  const rect = wallpaper?.rect;
  const dpr = wallpaper?.dpr || 1;
  stats.snapshots++;
  channel.postMessage({ type: "snapshot", sharp, blurred, rect, dpr });
}

// ---------------------------------------------------------------- 主界面的玻璃：每帧一张提亮图 + 一张模糊图
//
// 主界面经中转 SharedWorker（web/wallpaper/relay.js）拿到一条直通这里的 MessagePort，报它窗口在屏幕上的位置
// （物理像素）和模糊半径。每画完一帧就截出那一块：
//   lift：原尺寸，每个通道 +26（= index.html 里 #lift10 滤镜的 +0.1），B 皮肤卡片的 1px 亮边用
//   blur：四周多截一圈再缩到一半模糊，磨砂控件用
// 主界面画完上一张会回 ack，没回之前这边不再截，慢了就掉帧，不会越积越多。

let glass = null;   // { port, rect: {x,y,width,height}, blur, waiting }
const pending = { scroll: 0, accent: 0 };
const LIFT = 26;

function adoptGlassPort(port) {
  glass?.port.close();
  glass = { port, rect: null, blur: 22, waiting: false };
  const mine = glass;
  port.onmessage = (e) => {
    const m = e.data;
    if (m.type === "rect") { mine.rect = m.rect; mine.blur = m.blur || mine.blur; }
    else if (m.type === "ack") mine.waiting = false;
    // 主界面滚动 → 光源转角；主界面的「小球颜色」按钮 → 强调色（渲染器还没建好就先记着，建好再用）
    else if (m.type === "scroll") { pending.scroll = m.y; wallpaper?.wp?.setLightScroll(m.y); }
    else if (m.type === "accent") { pending.accent = m.index; wallpaper?.wp?.setAccent(m.index); }
    else if (m.type === "fps") setFps(m.value);
    else if (m.type === "bye") { if (glass === mine) glass = null; port.close(); }
  };
  port.start();
}

function sendGlass() {
  if (!glass?.rect || glass.waiting || !wallpaper) return;
  const g = glass;
  const dpr = wallpaper.dpr || 1;
  // 底图窗口在屏幕上的位置（物理像素）；主窗口那块和它求交，窗口有一部分在屏幕外也照样对得上
  const wx = Math.round(wallpaper.rect.left * dpr);
  const wy = Math.round(wallpaper.rect.top * dpr);
  const cw = wallpaper.canvas.width;
  const ch = wallpaper.canvas.height;
  const pad = Math.ceil(g.blur * 2);   // 模糊要用到边外的像素，多截一圈
  const clip = (x, y, w, h) => {
    const x0 = Math.max(0, x - wx), y0 = Math.max(0, y - wy);
    const x1 = Math.min(cw, x + w - wx), y1 = Math.min(ch, y + h - wy);
    return x1 > x0 && y1 > y0 ? { sx: x0, sy: y0, w: x1 - x0, h: y1 - y0 } : null;
  };
  const r = g.rect;
  const sharp = clip(r.x, r.y, r.width, r.height);
  const wide = clip(r.x - pad, r.y - pad, r.width + pad * 2, r.height + pad * 2);
  if (!sharp || !wide) return;
  g.waiting = true;
  // 截图必须在画完的同一个任务里发起
  Promise.all([
    createImageBitmap(wallpaper.canvas, sharp.sx, sharp.sy, sharp.w, sharp.h),
    createImageBitmap(wallpaper.canvas, wide.sx, wide.sy, wide.w, wide.h),
  ]).then(([sharpBmp, wideBmp]) => {
    const lift = new OffscreenCanvas(sharp.w, sharp.h);
    const lc = lift.getContext("2d");
    lc.drawImage(sharpBmp, 0, 0);
    lc.globalCompositeOperation = "lighter";
    lc.fillStyle = `rgb(${LIFT}, ${LIFT}, ${LIFT})`;
    lc.fillRect(0, 0, sharp.w, sharp.h);
    sharpBmp.close();

    const blur = new OffscreenCanvas(Math.max(1, Math.ceil(wide.w / 2)), Math.max(1, Math.ceil(wide.h / 2)));
    const bc = blur.getContext("2d");
    bc.filter = `blur(${Math.max(1, g.blur / 2)}px)`;
    bc.drawImage(wideBmp, 0, 0, blur.width, blur.height);
    wideBmp.close();

    const liftBmp = lift.transferToImageBitmap();
    const blurBmp = blur.transferToImageBitmap();
    // 位置都换回屏幕物理坐标，主界面自己减掉窗口位置
    g.port.postMessage({
      type: "frame",
      lift: liftBmp, liftAt: { x: wx + sharp.sx, y: wy + sharp.sy },
      blur: blurBmp, blurAt: { x: wx + wide.sx, y: wy + wide.sy, width: wide.w, height: wide.h },
    }, [liftBmp, blurBmp]);
    stats.glassFrames = (stats.glassFrames || 0) + 1;
  }).catch((err) => { g.waiting = false; reportError(err); });
}

// ---------------------------------------------------------------- 消息

function toNdc(screenX, screenY) {
  const r = wallpaper.rect;
  return [((screenX - r.left) / r.width) * 2 - 1, -((screenY - r.top) / r.height) * 2 + 1];
}

async function onMessage(port, msg) {
  switch (msg.type) {
    case "wallpaper":
      await adoptWallpaper(port, msg);
      break;
    case "rect":
      if (msg.rect.width < 1 || msg.rect.height < 1) break;   // 窗口藏起来时会报 0×0，忽略
      if (wallpaper?.port === port) {
        const resized = wallpaper.rect.width !== msg.rect.width || wallpaper.rect.height !== msg.rect.height || wallpaper.dpr !== msg.dpr;
        wallpaper.rect = msg.rect;
        wallpaper.dpr = msg.dpr;
        if (resized && wallpaper.wp) {
          wallpaper.wp.renderer.setPixelRatio(msg.dpr);
          wallpaper.wp.resize(msg.rect.width, msg.rect.height);
        }
      }
      break;
    case "tick":
      tick();
      break;
    case "pointer":
      lastPointerAt = performance.now();
      if (wallpaper?.wp) wallpaper.wp.setMouse(...toNdc(msg.screenX, msg.screenY));
      break;
    case "settings":
      wallpaper?.wp?.set(msg.patch || {});
      break;
    case "glass-port":
      adoptGlassPort(msg.port);
      break;
    case "bye":
      allPorts.delete(port);
      if (wallpaper?.port === port) {
        wallpaper.wp?.renderer.setAnimationLoop(null);
        wallpaper.wp?.renderer.dispose();
        wallpaper = null;
      }
      break;
  }
}

// 专用 Worker：self 就是和底图页面之间的通道
function listen(port) {
  allPorts.add(port);
  // 建渲染器是异步的；消息按顺序处理，高频的 tick / pointer 不排队
  let chain = Promise.resolve();
  port.onmessage = (e) => {
    if (e.data.type === "tick" || e.data.type === "pointer") {
      if (!building) onMessage(port, e.data);
      return;
    }
    chain = chain.then(() => onMessage(port, e.data)).catch((err) => log(port, `动态壁纸出错：${err.message}`));
  };
}
listen(self);
