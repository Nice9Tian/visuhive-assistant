// 页面外框：顶栏、设置、磨砂对齐、宿主快照；扩展的按钮、子窗口、面板和脚本由 extension_host.js 挂载，
// 运行中更新（顶栏「更新」）在 code_update.js。

import { call, on, quickLaunchOptions } from "./api.js";
import { runQuickLaunchItem, syncTrayQuickLaunch } from "./quick_launch.js";
import { $, run, showMessage, toast } from "./ui.js";
import { createQuickLaunchEditor } from "./quick_launch_editor.js";
import * as layout from "./layout.js";
import * as pages from "./pages.js";
import * as hittest from "./hittest.js";
import * as interaction from "./interaction.js";
import * as stick from "./stick.js";
import * as permissions from "./permissions.js";
import * as windowPermissionsUi from "./window_permissions_ui.js";
import * as hub from "./hub.js";
import {
  applyState, canRemount, disposeExtensions, isExtensionDetached, mountAll, openDialogButton, openExtension, remount,
} from "./extension_host.js";
import * as codeUpdate from "./code_update.js";
import { CHANNEL as WALLPAPER_CHANNEL } from "./wallpaper/shared.js";
import * as liveGlass from "./wallpaper/glass.js";
import * as updateChannel from "./update_channel.js";

export { disposeExtensions, openExtension };

// 提供给宿主和隔离验收的显式生命周期入口；应用业务不应直接逐个调用 Extension.dispose。
window.__winautoDisposeExtensions = disposeExtensions;
window.addEventListener("pagehide", () => { void disposeExtensions("pagehide"); }, { once: true });

// 导入插件：由 Rust 壳弹出文件夹选择框、登记到扩展清单并安装依赖，然后让后台挂载
function setupImport() {
  const invoke = window.__TAURI__?.core?.invoke;
  const button = $("#import-extension");
  if (!invoke) return;
  button.hidden = false;
  button.addEventListener("click", () => run(button, async () => {
    const report = await invoke("import_extension");
    await afterImport(report);
  }, "导入插件"));
  // 托盘菜单「导入插件…」走的是壳里的同一段逻辑，完成后发这个事件
  window.addEventListener("winauto-extensions-imported", (e) => run(null, () => afterImport(e.detail), "导入插件"));
}

async function afterImport(report) {
  if (!report || report.cancelled) return;
  if (report.error) throw new Error(report.error);
  const added = await call("extensions_reload");
  const lines = [...(report.messages || [])];
  lines.push(added.length ? `已挂载：${added.join("、")}` : "没有新扩展需要挂载（可能已经导入过）");
  const message = { title: "导入插件", text: lines.join("\n") };
  if (!added.length) {
    showMessage(message);
    return;
  }
  // 新扩展的按钮、子窗口、脚本最简单可靠的挂法就是重载页面（后台状态不受影响），结果在重载后再弹出
  await reloadPage(message, "extension-reload");
}

const PENDING_MESSAGE = "winauto-pending-message";

/** 释放所有扩展后重新加载页面（后台不动）；message 在重新加载后弹出 */
async function reloadPage(message, reason) {
  try {
    if (message) sessionStorage.setItem(PENDING_MESSAGE, JSON.stringify(message));
  } catch {
    // 存不了就只能看不到这条提示
  }
  await disposeExtensions(reason);
  location.reload();
}

function showPendingMessage() {
  try {
    const saved = sessionStorage.getItem(PENDING_MESSAGE);
    sessionStorage.removeItem(PENDING_MESSAGE);
    if (saved) showMessage(JSON.parse(saved));
  } catch {
    // sessionStorage 不可用时忽略
  }
}

// ---------------------------------------------------------------- 外观与磨砂对齐

// 界面偏好（皮肤、钉住、排版、关掉的分页）存在后台的用户数据目录里
function saveSetting(changes, what) {
  call("ui_settings_set", changes).catch((e) => toast(`${what}没保存：${e.message}`));
}

let uiSettings = null;
let pinnedNow = false;

// 皮肤 A（卡片磨砂）/ B（控件磨砂）/ C（错位印刷）
function applyTheme(theme) {
  theme = ["B", "C"].includes(theme) ? theme : "B";
  for (const t of ["B", "C"]) document.body.classList.toggle(`theme-${t}`, theme === t);
  for (const b of document.querySelectorAll("#settings-theme button")) b.classList.toggle("is-active", b.dataset.theme === theme);
  return theme;
}

async function setupUiSettings() {
  uiSettings = await call("ui_settings_get");
  pages.configure({ uiSettings, isLocked: () => pinnedNow });
  applyTheme(uiSettings.theme);
  syncTrayQuickLaunch(uiSettings.quick_launch, window.__TAURI__?.core?.invoke)
    .catch((e) => console.warn("同步托盘快捷启动失败", e));

  // 钉住：窗口放到所有窗口最下面（桌面层），顶栏不能拖动，分页不能移动和拉伸；取消后恢复
  const pin = $("#pin-window");
  const header = $(".topbar");
  let pinned = false;
  const applyPinned = async (value) => {
    pinned = !!value;
    pinnedNow = pinned;
    header.setAttribute("data-tauri-drag-region", pinned ? "false" : "deep");
    pin.classList.toggle("is-active", pinned);
    pin.title = pinned ? "已钉在桌面，点击取消" : "钉在桌面";
    layout.setLocked(pinned);
    await window.__TAURI__?.core?.invoke("set_pinned", { pinned });
  };
  await applyPinned(uiSettings.pinned).catch((e) => toast(`钉住失败：${e}`));
  pin.addEventListener("click", () => run(pin, async () => {
    await applyPinned(!pinned);
    saveSetting({ pinned }, "钉住状态");
  }, "钉住"));

  // 动态壁纸开关（壳里的底图窗口，见 shell/src-tauri/src/wallpaper.rs）。开关状态记在壳那边，托盘里也能开关，
  // 壳改了状态会调 window.__onLiveWallpaper 同步这里。旧壳没有这个命令：按钮一直藏着
  const live = $("#live-wallpaper");
  const accentBtn = $("#wallpaper-accent");
  const invoke = window.__TAURI__?.core?.invoke;
  let liveAvailable = false;
  const showLive = (on) => {
    live.classList.toggle("is-active", !!on);
    live.title = on ? "动态壁纸已开，点击关闭" : "动态壁纸已关，点击打开";
    accentBtn.hidden = !(liveAvailable && on);
  };
  window.__onLiveWallpaper = showLive;
  if (invoke) {
    try {
      const on = await invoke("live_wallpaper_enabled");
      liveAvailable = true;
      showLive(on);
      live.hidden = false;
    } catch {
      live.hidden = true;
    }
  }

  // 小球颜色：原版点画面换下一种强调色；壁纸点击穿透点不到，改成这个按钮。记在界面设置里（后台端口每次启动都变，
  // 页面的 localStorage 留不住），经动态玻璃那条端口发给渲染器
  const ACCENT_NAMES = ["红", "黄", "绿", "蓝"];
  let accent = Number(uiSettings.wallpaper_accent) || 0;
  const showAccent = () => { accentBtn.title = `小球颜色：${ACCENT_NAMES[accent]}，点击换下一种`; };
  liveGlass.setAccent(accent);
  showAccent();
  accentBtn.addEventListener("click", () => run(accentBtn, async () => {
    accent = (accent + 1) % ACCENT_NAMES.length;
    liveGlass.setAccent(accent);
    showAccent();
    saveSetting({ wallpaper_accent: accent }, "小球颜色");
  }, "小球颜色"));

  // 设置里的「动态壁纸帧率」：30 / 60 / 90，只管画面刷新（和玻璃每帧的图），物理计算一直按高频走
  const fpsRow = $("#settings-wallpaper-fps");
  let fps = [30, 60, 90].includes(Number(uiSettings.wallpaper_fps)) ? Number(uiSettings.wallpaper_fps) : 30;
  const showFps = () => { for (const b of fpsRow.querySelectorAll("button")) b.classList.toggle("is-active", Number(b.dataset.fps) === fps); };
  fpsRow.hidden = $("#settings-wallpaper-fps-label").hidden = !liveAvailable;
  liveGlass.setFps(fps);
  showFps();
  for (const b of fpsRow.querySelectorAll("button")) {
    b.addEventListener("click", () => {
      fps = Number(b.dataset.fps);
      liveGlass.setFps(fps);
      showFps();
      saveSetting({ wallpaper_fps: fps }, "动态壁纸帧率");
    });
  }
  live.addEventListener("click", () => run(live, async () => {
    const on = !live.classList.contains("is-active");
    await invoke("set_live_wallpaper", { on });
    showLive(on);
  }, "动态壁纸"));

  // 设置里的「更新通道」（release / beta）：选择记在壳那边，老壳和纯浏览器里整行藏着
  await updateChannel.setup(invoke);
}

// 设置子窗口：皮肤、显示哪些分页（双击改标题、新建和删除空白分页在 pages.js）；动态壁纸帧率和更新通道在 setupUiSettings
function setupSettingsDialog() {
  const dlg = $("#settings-dialog");
  for (const b of document.querySelectorAll("#settings-theme button")) {
    b.addEventListener("click", () => saveSetting({ theme: applyTheme(b.dataset.theme) }, "皮肤"));
  }
  let quickLaunchCatalog = [];
  let quickLaunchComponents = [];
  const quickLaunchEditor = createQuickLaunchEditor({
    container: $("#settings-quick-launch"),
    addButton: $("#add-quick-launch"),
    getItems: () => uiSettings?.quick_launch || [],
    getCatalog: () => quickLaunchCatalog,
    getComponents: () => quickLaunchComponents,
    checkExpression: (expression) => call("quick_launch_expression_check", { expression }),
    onSave: (items) => {
      if (uiSettings) uiSettings.quick_launch = items;
      saveSetting({ quick_launch: items }, "托盘快捷启动");
      syncTrayQuickLaunch(items, window.__TAURI__?.core?.invoke)
        .catch((e) => console.warn("同步托盘快捷启动失败", e));
    },
  });
  on("quick_launch", (items) => {
    if (uiSettings) uiSettings.quick_launch = items;
    quickLaunchEditor.setItems(items);
    syncTrayQuickLaunch(items, window.__TAURI__?.core?.invoke)
      .catch((e) => console.warn("同步托盘快捷启动失败", e));
  });
  window.addEventListener("winauto-quick-launch", (e) => {
    const id = e.detail?.id;
    const item = (uiSettings?.quick_launch || []).find((entry) => entry.id === id);
    if (!item) {
      showMessage({ title: "快捷启动", text: `找不到快捷启动项（${id || "空"}）`, level: "warning" });
      return;
    }
    runQuickLaunchItem(item, {
      openExtension,
      runCall: (itemId, step) => call("quick_launch_run_step", { item_id: itemId, step }),
      isDetached: isExtensionDetached,
      root: document,
      onError: (text) => showMessage({ title: "快捷启动", text, level: "warning" }),
    });
  });
  const openLegacySettings = () => {
    pages.renderSettingsList();
    pages.renderPresetsSettings();
    windowPermissionsUi.renderFolderTable();
    quickLaunchEditor.setItems(uiSettings?.quick_launch || []);
    quickLaunchOptions()
      .then((res) => {
        quickLaunchCatalog = res?.extensions || [];
        quickLaunchComponents = res?.components || [];
        quickLaunchEditor.setItems(uiSettings?.quick_launch || []);
      })
      .catch((e) => console.warn("读取快捷启动候选项失败", e));
    dlg.showModal();
  };
  // 在壳里：设置开成独立的原生窗口（shell/src-tauri/src/settings_window.rs、web/settings.html），
  // 主窗口留在桌面层不动。纯浏览器里、或老壳没有这个命令时，还是开主窗口里的子窗口
  const invoke = window.__TAURI__?.core?.invoke;
  $("#open-settings").addEventListener("click", () => {
    if (!invoke) return openLegacySettings();
    invoke("open_settings_window").catch((e) => {
      console.warn("独立设置窗口打不开，改用主窗口里的设置", e);
      openLegacySettings();
    });
  });
  // 设置窗口里「在主窗口里打开完整设置」：还没搬过去的设置项暂时在这里改
  window.__TAURI__?.event?.listen?.("winauto-open-settings-legacy", () => openLegacySettings())
    ?.catch?.((e) => console.warn("监听设置窗口事件失败", e));
  // 皮肤可能是在设置窗口里换的
  on("ui_theme", (theme) => {
    const applied = applyTheme(theme);
    if (uiSettings) uiSettings.theme = applied;
  });
  pages.setupNewPageButton();
}

// 磨砂控件底下铺的是后台生成的「模糊后的桌面壁纸」，要贴在窗口所在显示器的原点上才和桌面对齐。
// 窗口位置、显示器范围由壳推过来（物理像素），壁纸信息由后台给，任一变化都重新算。
const FROST_BLUR = 22;     // 模糊半径，CSS 像素
let geometry = window.__winautoGeometry || null;
let wallpaper = null;
// 动态壁纸开着时，磨砂底下换成它每秒一张的整屏截图（清晰 + 模糊），见 web/wallpaper/。
// area 是底图窗口在屏幕上的位置（物理像素）；它和主窗口不在同一块显示器上就还用静态壁纸
let live = null;

function sameMonitor(a, b) {
  return a && b && Math.abs(a.x - b.x) <= 2 && Math.abs(a.y - b.y) <= 2
    && Math.abs(a.width - b.width) <= 2 && Math.abs(a.height - b.height) <= 2;
}

// 没有壳（Linux 上经开发服务器打开）时没人推窗口位置；后台给的是虚拟桌面（virtual + desktop 尺寸）的话，
// 就当窗口在一块该尺寸、缩放 1 的显示器左上角，磨砂底图照样能出。壳一推真的位置就用真的。
function frostGeometry() {
  if (geometry) return geometry;
  const size = wallpaper?.virtual ? wallpaper.desktop : null;
  if (!size?.width || !size?.height) return null;
  const screen = { x: 0, y: 0, width: size.width, height: size.height };
  return { monitor: screen, virtual: screen, window: { x: 0, y: 0, width: innerWidth, height: innerHeight }, scale: 1 };
}

function updateWallpaper() {
  const root = document.documentElement.style;
  if (geometry && live && sameMonitor(live.area, geometry.monitor)) {
    const scale = geometry.scale || 1;
    const area = live.area;
    root.setProperty("--wall-image", `url("${live.blurred}")`);
    root.setProperty("--wall-sharp", `url("${live.sharp}")`);
    // C 皮肤的「错位印刷」在动态壁纸下没有错位，印的就是当前画面
    root.setProperty("--wall-print", `url("${live.sharp}")`);
    root.setProperty("--wall-print-blur", `url("${live.blurred}")`);
    root.setProperty("--wall-x", `${(area.x - geometry.window.x) / scale}px`);
    root.setProperty("--wall-y", `${(area.y - geometry.window.y) / scale}px`);
    root.setProperty("--wall-w", `${area.width / scale}px`);
    root.setProperty("--wall-h", `${area.height / scale}px`);
    return;
  }
  const frame = frostGeometry();
  if (!frame || !wallpaper?.available) {
    root.setProperty("--wall-image", "none");
    root.setProperty("--wall-sharp", "none");
    root.setProperty("--wall-print", "none");
    root.setProperty("--wall-print-blur", "none");
    return;
  }
  const scale = frame.scale || 1;
  // 「跨区」壁纸铺满所有显示器组成的整块区域，其余契合度按窗口所在显示器
  const area = wallpaper.style === "span" ? frame.virtual : frame.monitor;
  const query = new URLSearchParams({ v: wallpaper.version, s: wallpaper.style, x: area.x, y: area.y, w: area.width, h: area.height, r: Math.round(FROST_BLUR * scale) });
  // 后台用 Windows 实际渲染的桌面校准过位置，和桌面严丝合缝
  root.setProperty("--wall-image", `url("/desktop/frost?${query}")`);
  // 不模糊的原样壁纸：B 皮肤透明卡片的亮边在它上面加亮
  query.set("r", "0");
  root.setProperty("--wall-sharp", `url("/desktop/frost?${query}")`);
  // 不校准的原样壁纸：C 皮肤故意把这种错位的图印在分页上
  query.set("cal", "0");
  root.setProperty("--wall-print", `url("/desktop/frost?${query}")`);
  // 同一张错位图的模糊版：C 皮肤里，卡片上的按钮磨砂的是卡片上印出来的画面
  query.set("r", String(Math.round(FROST_BLUR * scale)));
  root.setProperty("--wall-print-blur", `url("/desktop/frost?${query}")`);
  root.setProperty("--wall-x", `${(area.x - frame.window.x) / scale}px`);
  root.setProperty("--wall-y", `${(area.y - frame.window.y) / scale}px`);
  root.setProperty("--wall-w", `${area.width / scale}px`);
  root.setProperty("--wall-h", `${area.height / scale}px`);
}

async function setupWallpaper() {
  window.addEventListener("winauto-geometry", (e) => {
    geometry = e.detail;
    updateWallpaper();
    liveGlass.geometryChanged();
  });
  on("wallpaper", (info) => {
    wallpaper = info;
    updateWallpaper();
  });
  wallpaper = await call("desktop_wallpaper");
  geometry = window.__winautoGeometry || geometry;
  updateWallpaper();
  setupLiveWallpaper();
  // 磨砂控件和卡片亮边：动态壁纸开着时每帧刷新（子窗口、菜单等顶层浮层还用上面每秒一张的截图）
  liveGlass.start({ geometry: () => geometry, blur: FROST_BLUR });
}

function setupLiveWallpaper() {
  // 不连渲染器 Worker（Worker 只能往建它的页面的画布上画，主界面连上去会抢了底图窗口的位置），
  // 只在频道上要截图、收截图；动态壁纸没开就没人回，一直用静态壁纸
  const channel = new BroadcastChannel(WALLPAPER_CHANNEL);
  // 先把新图解码完再换：直接换 CSS 背景的话，浏览器解码新图的那一下表面是空的，每秒闪一次
  // 解码好的 Image 留在 live 里，免得换上去之前被回收、又得重新解码
  const decoded = async (url) => {
    const img = new Image();
    img.src = url;
    await img.decode().catch(() => {});
    return img;
  };
  // 渲染器因为鼠标一分钟没动而暂停时不再截图：这期间留着最后一张，不退回静态壁纸
  let livePaused = false;
  channel.onmessage = async (e) => {
    const m = e.data;
    if (m?.type === "paused") { livePaused = true; return; }
    if (m?.type !== "snapshot" || !m.rect) return;
    livePaused = false;
    const images = await Promise.all([decoded(URL.createObjectURL(m.sharp)), decoded(URL.createObjectURL(m.blurred))]);
    const old = live;
    live = {
      images,
      sharp: images[0].src,
      blurred: images[1].src,
      area: {
        x: Math.round(m.rect.left * m.dpr), y: Math.round(m.rect.top * m.dpr),
        width: Math.round(m.rect.width * m.dpr), height: Math.round(m.rect.height * m.dpr),
      },
      at: Date.now(),
    };
    updateWallpaper();
    // 旧图等新图画上去以后再释放
    if (old) setTimeout(() => { URL.revokeObjectURL(old.sharp); URL.revokeObjectURL(old.blurred); }, 3000);
  };
  // 每 2 秒要一次（渲染器 5 秒没人要就停止截图）；动态壁纸关了或被全屏程序盖住停了：5 秒没新图就退回静态壁纸
  const want = () => channel.postMessage({ type: "want-snapshot", blur: Math.round(FROST_BLUR * (geometry?.scale || devicePixelRatio)) });
  want();
  setInterval(() => {
    want();
    if (live && !livePaused && Date.now() - live.at > 5000) {
      live = null;
      updateWallpaper();
    }
  }, 2000);
}

// 浏览器自带的右键菜单（刷新、检查）对桌面程序没用，只在输入框里保留
document.addEventListener("contextmenu", (e) => {
  if (!e.target.closest("input, textarea")) e.preventDefault();
});

// 点到不能输入的地方（空白、透明区域、拖动条）时，输入框、下拉框、可编辑单元格要失去焦点，高亮才会消失。
// 顶栏是拖动区域、页面大部分是透明的，浏览器不一定会自己转移焦点。
document.addEventListener("pointerdown", (e) => {
  const active = document.activeElement;
  if (!active || active === document.body) return;
  if (!active.matches("input, textarea, select, [contenteditable]")) return;
  if (e.target.closest("input, textarea, select, [contenteditable], label")) return;
  active.blur();
}, true);

on("state", applyState);
on("notify", showMessage);
on("viewport_navigate", ({ widgetId, behavior } = {}) => {
  if (!layout.navigateTo(widgetId, behavior)) console.warn(`无法跳转到分页：${widgetId}`);
});
// MCP desktop_open_extension：像点按钮一样打开扩展的子窗口；只认 dialog 按钮，不替用户执行 call 按钮
on("extension_open", ({ ext, key } = {}) => openDialogButton(ext, key));
setupImport();
setupSettingsDialog();
interaction.setupScrollIsolation();
await Promise.all([setupUiSettings(), setupWallpaper(), permissions.setup()]);
await mountAll();
interaction.setupSideResize();
applyState(await call("app_state"));
// 「贴住窗口」分页和贴住的窗口的底板：和别的分页一起进自由排版
stick.mountSaved(uiSettings, () => geometry);
pages.applyTitles();
// 分页都挂上、按钮文字也定下来之后，再切到自由排版并按排版调整窗口大小
layout.setup({
  items: [...document.querySelectorAll("[data-widget-id]")].map((el) => ({ id: el.dataset.widgetId, label: el.dataset.widgetLabel, el })),
  saved: uiSettings,
  geometry: () => geometry,
});
hub.setup();
pages.renderTopbarPresets();
windowPermissionsUi.setup();

// 宿主快照总线：Extension、MCP、Task Bar 和导航功能共享同一份分页/窗口/视口状态。
let hostReportTimer = null;
let lastHostWindows = [];
let latestProcessMetrics = { sampledAtMs: null, processes: [] };
let processMetricsRunning = false;

function windowsWithMetrics() {
  const byPid = new Map((latestProcessMetrics.processes || []).map((item) => [item.pid, item]));
  const pageByHwnd = new Map(stick.nativeBindings().map((binding) => [binding.hwnd, binding.pageId]));
  return lastHostWindows.map((item) => item.managed
    ? { ...item, pageId: pageByHwnd.get(item.hwnd) || null, resources: byPid.get(item.pid) || null }
    : item);
}

// 组件的可读状态摘要（后台 registry.set_component_state 登记、SSE component_state 推送）：
// 实例 id 就是分页 id 时并进那个分页的 state，流光等消费方只读快照，不读别的扩展的 DOM。
const componentStates = new Map();
function applyComponentState({ component, instance, state } = {}) {
  const key = `${component}|${instance || ""}`;
  if (state) componentStates.set(key, { instance: instance || "", state });
  else componentStates.delete(key);
}
function pageState(pageId) {
  let merged = null;
  for (const item of componentStates.values()) {
    if (item.instance === pageId) merged = { ...(merged || {}), ...item.state };
  }
  return merged;
}
on("component_state", (data) => {
  applyComponentState(data);
  scheduleHostSnapshot(0);
});
call("component_states").then((items) => {
  for (const item of items || []) applyComponentState(item);
  scheduleHostSnapshot(0);
}).catch((e) => console.warn("组件状态不可用", e));

function pagesWithNativeBindings() {
  const byPage = new Map(stick.nativeBindings().map((binding) => [binding.pageId, binding]));
  return layout.snapshot().map((page) => {
    const binding = byPage.get(page.id);
    const state = pageState(page.id);
    const enriched = { ...page, agentAccess: permissions.get(page.id), ...(state ? { state } : {}) };
    return binding ? { ...enriched, nativeWindow: {
      hwnd: binding.hwnd, pid: binding.pid, createdAt: binding.createdAt, generation: binding.generation,
      validatorId: binding.validatorId, stableIdentity: binding.stableIdentity,
    } } : enriched;
  });
}

async function reportProcessMetrics() {
  if (processMetricsRunning || !window.__TAURI__?.core) return;
  const pids = [...new Set(lastHostWindows.filter((item) => item.managed && item.pid).map((item) => item.pid))];
  processMetricsRunning = true;
  try {
    latestProcessMetrics = pids.length
      ? await window.__TAURI__.core.invoke("process_metrics", { pids })
      : { sampledAtMs: Date.now(), processes: [] };
  } catch (error) {
    const reason = `host-command-unavailable: ${error}`;
    latestProcessMetrics = {
      sampledAtMs: Date.now(),
      processes: pids.map((pid) => ({
        pid, alive: null,
        cpu: { available: false, percent: null, reason },
        memory: { available: false, workingSetBytes: null, reason },
        gpu: { available: false, percent: null, reason },
        audio: { available: false, hasSession: null, sessionActive: null, peak: null, playing: null, reason },
      })),
    };
  } finally {
    processMetricsRunning = false;
  }
  window.dispatchEvent(new CustomEvent("winauto-process-telemetry", { detail: latestProcessMetrics }));
  call("host_snapshot_update", { windows: windowsWithMetrics() }).catch((e) => console.warn("进程遥测上报失败", e));
}

async function reportHostSnapshot() {
  hostReportTimer = null;
  let windows = [];
  try {
    if (window.__TAURI__?.core) windows = await window.__TAURI__.core.invoke("window_list", { includeHidden: false });
  } catch (e) {
    console.warn("窗口遥测不可用", e);
  }
  lastHostWindows = windows;
  const snapshot = {
    pages: pagesWithNativeBindings(),
    windows: windowsWithMetrics(),
    viewport: {
      x: window.scrollX,
      y: window.scrollY,
      width: window.innerWidth,
      height: window.innerHeight,
      scrollHeight: document.scrollingElement?.scrollHeight || document.documentElement.scrollHeight,
    },
  };
  window.dispatchEvent(new CustomEvent("winauto-host-snapshot", { detail: snapshot }));
  call("host_snapshot_update", snapshot).catch((e) => console.warn("宿主快照上报失败", e));
  reportProcessMetrics();
}
function scheduleHostSnapshot(delay = 80) {
  clearTimeout(hostReportTimer);
  hostReportTimer = setTimeout(reportHostSnapshot, delay);
}
layout.onApply(() => scheduleHostSnapshot());
window.addEventListener("scroll", () => scheduleHostSnapshot(150), { passive: true });
window.addEventListener("resize", () => scheduleHostSnapshot(150));
window.addEventListener("winauto-window-permission", () => scheduleHostSnapshot(0));
scheduleHostSnapshot(0);
setInterval(() => scheduleHostSnapshot(0), 3000);
setInterval(reportProcessMetrics, 1000);
pages.setupButtonDrag();
pages.setupShortcutMenu();
pages.setupFileDrop(() => geometry?.scale || window.devicePixelRatio || 1).catch((e) => console.warn("文件拖放不可用", e));
// 透明的空白处点击穿透到桌面
hittest.setup();
// 底板排好之后再把窗口贴回去、开始跟着底板走
stick.start().catch((e) => console.warn("窗口设置不可用", e));
showPendingMessage();
// 顶栏「更新」：定时看有没有新版本，点了以后只重新加载变了的扩展（或页面），见 code_update.js。
// 先告诉后台页面已经挂好：「界面」这一档从现在页面用着的版本比起（F5、导入插件后的重新加载也一样）；老后台没有这个命令
await call("code_page_loaded").catch((e) => console.warn("记录界面版本失败", e));
codeUpdate.setup({ invoke: window.__TAURI__?.core?.invoke, call, host: { remount, canRemount }, reloadPage });
