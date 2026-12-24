// 中转 SharedWorker：只负责把主界面的 MessagePort 递给底图窗口的渲染器，递完就不管了，之后每帧的图走那条直通的端口。
// 为什么要中转：两个窗口之间只有 BroadcastChannel 相通，而 BroadcastChannel 不能转交 MessagePort；
// 渲染器又必须是底图页面自己的专用 Worker（Worker 往别的页面的 WebGPU 画布上画会卡死）。
let renderer = null;   // 底图页面的端口
const waiting = [];    // 渲染器还没起来时先到的主界面端口

self.onconnect = (event) => {
  const port = event.ports[0];
  port.onmessage = (e) => {
    const m = e.data;
    if (m?.type === "renderer") {
      renderer = port;
      for (const glass of waiting.splice(0)) port.postMessage({ type: "glass-port", port: glass }, [glass]);
    } else if (m?.type === "glass" && m.port) {
      if (renderer) renderer.postMessage({ type: "glass-port", port: m.port }, [m.port]);
      else waiting.splice(0, waiting.length, m.port);   // 只留最新的一个
    }
  };
  port.start();
};
