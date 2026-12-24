// 独立无边框透明子窗口的通用外壳交互：
// 1. 标题栏事件转发：按住子窗口顶部标题区域拖动时，把内部指针事件转发给原生窗口 startDragging()（Win32 标题栏拖动）；
// 2. 透明区域挖空与点击穿透：把可见 dialog（含圆角半径）和提示条区域报给壳 set_hit_regions，
//    圆角外和阴影留白处保持透明并穿透点击到底层窗口/桌面。

const DEFAULT_DRAG_STRIP = 44;
const NOT_DRAGGABLE = "button, input, select, textarea, a, label, summary, [contenteditable], [role=button], [data-no-drag]";

function roundedRectOf(el, pad = 0) {
  const r = el.getBoundingClientRect();
  if (!r.width || !r.height) return null;
  const radius = parseFloat(getComputedStyle(el).borderTopLeftRadius) || 0;
  return [
    Math.floor(r.left - pad),
    Math.floor(r.top - pad),
    Math.ceil(r.width + pad * 2),
    Math.ceil(r.height + pad * 2),
    Math.max(0, Math.round(radius)),
  ];
}

export function collectSubwindowRegions(root = document) {
  const regions = [];
  for (const el of root.querySelectorAll("dialog.dlg[open]")) {
    const r = roundedRectOf(el, 0);
    if (r) regions.push(r);
  }
  for (const el of root.querySelectorAll(".context-menu:not([hidden]), .toast")) {
    const r = roundedRectOf(el, 2);
    if (r) regions.push(r);
  }
  return regions;
}

function startNativeDrag() {
  const win = window.__TAURI__?.window?.getCurrentWindow?.();
  if (typeof win?.startDragging === "function") {
    return win.startDragging().catch(() => {});
  }
  const invoke = window.__TAURI__?.core?.invoke;
  if (typeof invoke === "function") {
    return invoke("plugin:window|start_dragging").catch(() => {});
  }
  return Promise.resolve();
}

export function isTitlebarDragHit(dialog, event, dragStrip = DEFAULT_DRAG_STRIP) {
  if (event.button !== 0) return false;
  const target = event.target instanceof Element ? event.target : null;
  if (target?.closest(NOT_DRAGGABLE)) return false;
  if (target?.closest("[data-window-drag], .dlg-head")) return true;
  const rect = dialog.getBoundingClientRect();
  if (!rect.width || !rect.height) return false;
  return event.clientY >= rect.top && event.clientY - rect.top <= dragStrip;
}

export function setupSubwindowChrome(dialog, { dragStrip = DEFAULT_DRAG_STRIP } = {}) {
  if (!dialog) return () => {};
  let pending = false;
  let last = "";
  let pressed = false;
  let destroyed = false;

  const invokeRegions = (regions) => {
    const invoke = window.__TAURI__?.core?.invoke;
    if (!invoke) return;
    const text = JSON.stringify(regions);
    if (text === last) return;
    last = text;
    invoke("set_hit_regions", { regions }).catch(() => {
      last = "";
    });
  };

  const update = () => {
    if (destroyed || pending) return;
    pending = true;
    requestAnimationFrame(() => {
      pending = false;
      if (destroyed) return;
      invokeRegions(pressed ? null : collectSubwindowRegions());
    });
  };

  const onDocumentPointerDown = (event) => {
    const activeDialog = event.target instanceof Element ? event.target.closest("dialog.dlg[open]") : null;
    if (!activeDialog) return;
    if (isTitlebarDragHit(activeDialog, event, dragStrip)) {
      event.preventDefault();
      void startNativeDrag();
      return;
    }
    pressed = true;
    last = "";
    invokeRegions(null);
  };

  const onRelease = () => {
    if (!pressed) return;
    pressed = false;
    update();
  };

  document.addEventListener("pointerdown", onDocumentPointerDown);
  for (const type of ["pointerup", "pointercancel", "blur"]) {
    window.addEventListener(type, onRelease, true);
  }
  window.addEventListener("resize", update);

  const mutationObserver = new MutationObserver(update);
  mutationObserver.observe(document.body, {
    subtree: true,
    childList: true,
    attributes: true,
    attributeFilter: ["style", "class", "hidden", "open"],
  });

  const resizeObserver = typeof ResizeObserver === "function" ? new ResizeObserver(update) : null;
  resizeObserver?.observe(dialog);

  const timer = setInterval(() => {
    last = "";
    update();
  }, 1000);

  update();

  return () => {
    destroyed = true;
    document.removeEventListener("pointerdown", onDocumentPointerDown);
    for (const type of ["pointerup", "pointercancel", "blur"]) {
      window.removeEventListener(type, onRelease, true);
    }
    window.removeEventListener("resize", update);
    mutationObserver.disconnect();
    resizeObserver?.disconnect();
    clearInterval(timer);
  };
}
