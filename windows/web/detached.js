// 通用独立工具窗宿主：按扩展清单加载一份 dialog HTML/脚本，并把后台状态和皮肤转发给它；
// 与设置独立窗口对齐：无边框透明圆角挖空 + 标题栏事件转发原生拖动。
import { call, on } from "/api.js";
import { setupSubwindowChrome } from "/subwindow_chrome.js";

const params = new URLSearchParams(location.search);
const extId = params.get("ext") || "";
const dialogKey = params.get("dialog") || "";
const content = document.querySelector("#detached-content");
let module = null;
let disposed = false;
let cleanupChrome = null;

function applyTheme(theme) {
  theme = ["B", "C"].includes(theme) ? theme : "B";
  for (const t of ["B", "C"]) document.body.classList.toggle(`theme-${t}`, theme === t);
  return theme;
}

async function closeNative() {
  const invoke = window.__TAURI__?.core?.invoke;
  if (invoke) await invoke("close_detached_dialog").catch(() => {});
  else window.close();
}

async function dispose(reason) {
  if (disposed) return;
  disposed = true;
  cleanupChrome?.();
  cleanupChrome = null;
  await module?.dispose?.(reason);
}

function fail(error) {
  const message = error instanceof Error ? error.message : String(error);
  content.innerHTML = "";
  const el = document.createElement("p");
  el.className = "detached-error";
  el.textContent = `无法打开工具窗：${message}`;
  content.append(el);
}

async function start() {
  if (!/^[A-Za-z0-9_]{1,64}$/.test(extId) || !/^[A-Za-z0-9_.:-]{1,80}$/.test(dialogKey)) {
    throw new Error("扩展或窗口标识无效");
  }
  on("ui_theme", applyTheme);
  call("ui_settings_get").then((s) => applyTheme(s?.theme)).catch(() => {});

  const list = await call("extensions_list");
  const ext = list.extensions.find((item) => item.id === extId && item.status === "mounted");
  const button = list.categories.flatMap((category) => category.buttons)
    .find((item) => item.ext === extId && item.dialog === dialogKey && item.detached !== false);
  if (!ext || !button || !ext.web?.html || !ext.web?.script) throw new Error("扩展没有声明这个独立窗口");

  document.title = button.label || ext.name || "WinAuto 工具";
  if (ext.web.style) {
    const link = document.createElement("link");
    link.rel = "stylesheet";
    link.href = ext.web.style;
    document.head.append(link);
  }
  const response = await fetch(ext.web.html);
  if (!response.ok) throw new Error(`窗口内容加载失败（${response.status}）`);
  content.insertAdjacentHTML("beforeend", await response.text());
  module = await import(ext.web.script);
  await module.init?.();
  module.onState?.(await call("app_state"));
  on("state", (state) => module?.onState?.(state));

  await module.open?.(dialogKey);
  const dialog = content.querySelector("dialog[open]") || content.querySelector("dialog");
  if (!dialog) throw new Error("扩展窗口内容缺少 dialog");
  if (!dialog.open) throw new Error("扩展没有打开它声明的 dialog");
  // 部分扩展（如 shutdown、codex）在关闭主 dialog 后会立刻弹出 #message-dialog 展示结果：
  // 延迟到微任务检查，只要页面里还有打开的 dialog 就不急着关原生窗，等最后一个弹窗关闭后再关。
  const closeIfAllClosed = () => {
    queueMicrotask(() => {
      if (!document.querySelector("dialog[open]")) void closeNative();
    });
  };
  for (const dlg of document.querySelectorAll("dialog")) {
    dlg.addEventListener("close", closeIfAllClosed);
  }
  cleanupChrome = setupSubwindowChrome(dialog);
  window.__winautoDetachedReady = { extId, dialogKey };
}

window.addEventListener("pagehide", () => { void dispose("detached-pagehide"); }, { once: true });
start().catch(fail);
