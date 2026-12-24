// 底图窗口（壳里的 wallpaper 窗口，见 shell/src-tauri/src/wallpaper.rs）：自己建渲染器 Worker、把画布交给它，
// 每帧报节拍和窗口位置。窗口点击穿透、收不到鼠标，光标位置由壳推过来（window.__wpPointer，物理像素）。
// 渲染器必须由这个页面自己建：Worker 往别的页面的 WebGPU 画布上画会卡死，见 wallpaper/src/worker.js 开头。

const canvas = document.getElementById("c");
const port = new Worker("/wallpaper/renderer.js", { type: "module", name: "winauto-wallpaper" });
port.onmessage = (e) => {
  if (e.data.type === "log") console.log("[wallpaper]", e.data.text);
};
port.onerror = (e) => console.error("[wallpaper] 渲染器出错", e.message || e);

// 窗口客户区在屏幕上的位置（CSS 像素）；无边框窗口客户区就是整个窗口
const clientRect = () => ({ left: screenX, top: screenY, width: innerWidth, height: innerHeight });

let rect = clientRect();
let dpr = devicePixelRatio;
canvas.width = Math.max(1, Math.round(rect.width * dpr));
canvas.height = Math.max(1, Math.round(rect.height * dpr));
const offscreen = canvas.transferControlToOffscreen();
port.postMessage({ type: "wallpaper", canvas: offscreen, rect, dpr }, [offscreen]);

// 每帧：报节拍（驱动渲染器）；窗口挪了、缩放了就报新位置。窗口被完全盖住时 rAF 停，渲染跟着停
function loop() {
  const next = clientRect();
  if (next.left !== rect.left || next.top !== rect.top || next.width !== rect.width || next.height !== rect.height || devicePixelRatio !== dpr) {
    rect = next;
    dpr = devicePixelRatio;
    port.postMessage({ type: "rect", rect, dpr });
  }
  port.postMessage({ type: "tick" });
  requestAnimationFrame(loop);
}
requestAnimationFrame(loop);

// 主界面的玻璃要每帧的图：它经中转 SharedWorker 递来一条 MessagePort，原样转交给渲染器
try {
  const relay = new SharedWorker("/wallpaper/relay.js", { name: "winauto-wallpaper-relay" });
  relay.port.onmessage = (e) => {
    if (e.data?.type === "glass-port") port.postMessage({ type: "glass-port", port: e.data.port }, [e.data.port]);
  };
  relay.port.start();
  relay.port.postMessage({ type: "renderer" });
} catch (err) {
  console.warn("[wallpaper] 连不上中转，主界面玻璃只能用每秒一张的截图", err);
}

window.__wpPointer = (x, y) => {
  port.postMessage({ type: "pointer", screenX: x / devicePixelRatio, screenY: y / devicePixelRatio });
};
addEventListener("pagehide", () => port.postMessage({ type: "bye" }));
