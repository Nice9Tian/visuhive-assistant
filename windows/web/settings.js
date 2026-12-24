// 设置的独立原生窗口（web/settings.html）。和主窗口是两个原生窗口、两个页面，状态都经后台：
// 这边改了写进 ui_settings，后台广播 ui_theme，主窗口跟着换；主窗口那边改了也一样传回来。
import { call, on } from "/api.js";
import { toast } from "/ui.js";
import { setupSubwindowChrome } from "/subwindow_chrome.js";

const dialog = document.querySelector("#settings-native");

function applyTheme(theme) {
  theme = ["B", "C"].includes(theme) ? theme : "B";
  for (const t of ["B", "C"]) document.body.classList.toggle(`theme-${t}`, theme === t);
  for (const b of document.querySelectorAll("#settings-theme button")) b.classList.toggle("is-active", b.dataset.theme === theme);
  return theme;
}

async function closeNative() {
  const invoke = window.__TAURI__?.core?.invoke;
  if (invoke) await invoke("close_settings_window").catch(() => window.close());
  else window.close();
}

async function openLegacySettings() {
  const emitTo = window.__TAURI__?.event?.emitTo;
  if (!emitTo) {
    toast("只有在 WinAuto 程序里才能请主窗口打开设置");
    return;
  }
  await emitTo("main", "winauto-open-settings-legacy");
  dialog.close();
}

async function start() {
  for (const b of document.querySelectorAll("#settings-theme button")) {
    b.addEventListener("click", () => {
      const theme = applyTheme(b.dataset.theme);
      call("ui_settings_set", { theme }).catch((e) => toast(`皮肤没保存：${e.message}`));
    });
  }
  document.querySelector("#open-legacy-settings").addEventListener("click", () => {
    openLegacySettings().catch((e) => toast(`打不开主窗口的设置：${e.message || e}`));
  });
  on("ui_theme", applyTheme);
  // 完成、Esc 都会关掉 dialog；dialog 一关，整个原生窗口跟着关
  dialog.addEventListener("close", () => { void closeNative(); }, { once: true });
  dialog.showModal();
  setupSubwindowChrome(dialog);
  applyTheme((await call("ui_settings_get")).theme);
  window.__winautoSettingsReady = true;
}

start().catch((e) => {
  const p = document.createElement("p");
  p.className = "detached-error";
  p.textContent = `设置打不开：${e.message || e}`;
  document.querySelector("#detached-content").append(p);
});
