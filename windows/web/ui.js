// 通用界面工具：消息框、输入框、提示条、按钮忙碌状态。

export const $ = (selector, root = document) => root.querySelector(selector);

export function toast(text) {
  const el = document.createElement("div");
  el.className = "toast";
  el.textContent = text;
  $("#toasts").append(el);
  setTimeout(() => el.remove(), 3500);
}

/** 取代原来的 QMessageBox。details 是可展开的长文本（如 LLM 转换结果）。 */
export function showMessage({ title = "提示", text = "", level = "info", details = null }) {
  const dlg = $("#message-dialog");
  dlg.dataset.level = level;
  $("#message-title").textContent = title;
  $("#message-text").textContent = text;
  const box = $("#message-details");
  box.hidden = !details;
  box.open = false;
  $("pre", box).textContent = details || "";
  if (!dlg.open) dlg.showModal();
}

/** 单行输入框，确定返回去掉首尾空白的文字，取消返回 null。 */
export function promptText({ title, label, value = "" }) {
  const dlg = $("#prompt-dialog");
  const input = $("#prompt-input");
  $("#prompt-title").textContent = title;
  $("#prompt-label").textContent = label;
  input.value = value;
  dlg.returnValue = "";
  const ok = () => dlg.close("ok");
  $("#prompt-ok").onclick = ok;
  input.onkeydown = (e) => {
    if (e.key === "Enter") {
      e.preventDefault();
      ok();
    }
  };
  return new Promise((resolve) => {
    dlg.addEventListener("close", () => resolve(dlg.returnValue === "ok" ? input.value.trim() : null), { once: true });
    dlg.showModal();
    input.select();
  });
}

/** 确认框（取代 window.confirm），确定返回 true；取消、Esc、点 data-close 都返回 false。 */
export function confirmText({ title, text, okLabel = "确定", cancelLabel = "取消" }) {
  const dlg = $("#confirm-dialog");
  $("#confirm-title").textContent = title;
  $("#confirm-text").textContent = text;
  $("#confirm-cancel").textContent = cancelLabel;
  const ok = $("#confirm-ok");
  ok.textContent = okLabel;
  dlg.returnValue = "";
  ok.onclick = () => dlg.close("ok");
  return new Promise((resolve) => {
    dlg.addEventListener("close", () => resolve(dlg.returnValue === "ok"), { once: true });
    dlg.showModal();
  });
}

/** 执行按钮对应的异步操作：期间禁用按钮，出错弹窗。 */
export async function run(button, fn, errorTitle = "提示") {
  if (button) setFlag(button, "pending", true);
  try {
    return await fn();
  } catch (e) {
    showMessage({ title: errorTitle, text: e.message, level: "warning" });
  } finally {
    if (button) setFlag(button, "pending", false);
  }
}

/** 由后台状态锁定按钮（如正在生成总结）。和 run() 的执行中状态互不覆盖。 */
export function setLocked(button, locked) {
  setFlag(button, "locked", locked);
}

function setFlag(button, name, on) {
  if (on) button.dataset[name] = "1";
  else delete button.dataset[name];
  button.disabled = "pending" in button.dataset || "locked" in button.dataset;
}

if (typeof document !== "undefined" && typeof document.addEventListener === "function") {
  document.addEventListener("click", (e) => {
    const closer = e.target.closest?.("[data-close]");
    if (closer) closer.closest("dialog")?.close();
  });
}

/** 给按钮绑定异步操作（执行期间禁用、出错弹窗）。扩展脚本里常用。 */
export function bind(selector, fn, errorTitle) {
  const el = $(selector);
  el.onclick = () => run(el, fn, errorTitle);
}

/** 扩展在主界面上的某个按钮（extension.ini 里 [button.<key>] 生成的）。 */
export function extensionButton(extId, key) {
  return $(`#groups button[data-ext="${extId}"][data-key="${key}"]`);
}

/** 顶栏上的小标签，按名字复用；扩展用它显示倒计时之类的状态。独立工具窗里没有顶栏时返回 null。 */
export function topbarChip(name) {
  const host = $("#topbar-chips");
  if (!host) return null;
  let chip = $(`[data-chip="${name}"]`, host);
  if (!chip) {
    chip = document.createElement("span");
    chip.className = "chip";
    chip.dataset.chip = name;
    chip.hidden = true;
    host.append(chip);
  }
  return chip;
}
