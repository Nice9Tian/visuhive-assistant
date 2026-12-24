// 页面级交互守卫：编辑区内部滚动不能在到达端点后继续推动整个 Panning Desktop。

const SCROLL_ISOLATED = "textarea, [data-overscroll-isolate], .table-scroll, .chat-log, dialog[open]";
let installed = false;

function wheelBoundary(element, deltaY) {
  if (deltaY < 0) return element.scrollTop <= 0;
  if (deltaY > 0) return element.scrollTop + element.clientHeight >= element.scrollHeight - 1;
  return false;
}

/** 安装一次即可。内部仍可正常滚动；只有已经抵达对应端点时才取消默认滚动链。 */
export function setupScrollIsolation(root = document) {
  if (installed) return;
  installed = true;
  root.addEventListener("wheel", (event) => {
    const target = event.target instanceof Element ? event.target.closest(SCROLL_ISOLATED) : null;
    if (!target) return;
    event.stopPropagation();
    if (wheelBoundary(target, event.deltaY)) event.preventDefault();
  }, { capture: true, passive: false });
}


// ---------------------------------------------------------------- 侧边栏宽度（Extension 在面板里给侧边栏标 [data-resizable-side]）

const RESIZABLE_SIDES = "[data-resizable-side]";
const SIDE_MIN = 96;
const SIDE_MAX_RATIO = 0.6;

function sideKey(side) {
  return `winauto-side-width:${side.id || side.className}`;
}

function readSideWidth(side) {
  try {
    return Number(localStorage.getItem(sideKey(side))) || 0;
  } catch {
    return 0;
  }
}

function writeSideWidth(side, width) {
  try {
    if (width) localStorage.setItem(sideKey(side), String(width));
    else localStorage.removeItem(sideKey(side));
  } catch {
    // 存不了就只在这次会话里生效
  }
}

/** 在侧边栏右侧插一根拖动条：拖动改宽度，双击恢复默认，方向键微调；宽度按侧边栏记在本机。重复调用只装一次。 */
export function setupSideResize(root = document) {
  for (const side of root.querySelectorAll(RESIZABLE_SIDES)) {
    if (side.nextElementSibling?.classList.contains("side-splitter")) continue;
    const splitter = document.createElement("div");
    splitter.className = "side-splitter";
    splitter.tabIndex = 0;
    splitter.setAttribute("role", "separator");
    splitter.setAttribute("aria-orientation", "vertical");
    splitter.setAttribute("aria-label", "拖动调整侧边栏宽度，双击恢复默认");
    splitter.title = "拖动调整侧边栏宽度，双击恢复默认";
    side.after(splitter);

    const clamp = (width) => {
      const room = side.parentElement?.clientWidth || 0;
      const max = Math.max(SIDE_MIN, room * SIDE_MAX_RATIO);
      return Math.round(Math.min(Math.max(width, SIDE_MIN), max));
    };
    const setWidth = (width, save) => {
      side.style.width = width ? `${clamp(width)}px` : "";
      if (save) writeSideWidth(side, width ? clamp(width) : 0);
    };
    const saved = readSideWidth(side);
    if (saved) side.style.width = `${saved}px`;

    splitter.addEventListener("pointerdown", (event) => {
      if (event.button !== 0) return;
      event.preventDefault();
      event.stopPropagation();
      const startX = event.clientX;
      const startWidth = side.getBoundingClientRect().width;
      splitter.setPointerCapture(event.pointerId);
      splitter.classList.add("dragging");
      const move = (e) => setWidth(startWidth + e.clientX - startX, false);
      const end = () => {
        splitter.classList.remove("dragging");
        splitter.removeEventListener("pointermove", move);
        splitter.removeEventListener("pointerup", end);
        splitter.removeEventListener("pointercancel", end);
        setWidth(side.getBoundingClientRect().width, true);
      };
      splitter.addEventListener("pointermove", move);
      splitter.addEventListener("pointerup", end);
      splitter.addEventListener("pointercancel", end);
    });
    splitter.addEventListener("dblclick", () => setWidth(0, true));
    splitter.addEventListener("keydown", (event) => {
      const step = event.key === "ArrowLeft" ? -16 : event.key === "ArrowRight" ? 16 : 0;
      if (!step) return;
      event.preventDefault();
      setWidth(side.getBoundingClientRect().width + step, true);
    });
  }
}
