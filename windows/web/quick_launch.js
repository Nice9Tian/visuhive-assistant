// 托盘快捷启动的前端数据校验、托盘同步与步骤执行引擎。
// 注意：本模块在 Node 单测下直接 import，顶层不得访问 window 或 document。

export const CLICK_POLL_INTERVAL_MS = 100;
export const CLICK_TIMEOUT_MS = 5000;
export const MAX_TEXT_LENGTH = 80;
export const MAX_NAME_LENGTH = 40;
export const MAX_ID_LENGTH = 40;
export const MAX_ITEMS = 64;
export const MAX_STEPS = 32;
export const MAX_EXPRESSION_LENGTH = 1000;

const IDENT_RE = /^[A-Za-z0-9_]{1,80}$/;

export function isValidIdentifier(value) {
  return typeof value === "string" && IDENT_RE.test(value.trim());
}

function makeQuickLaunchId(seen) {
  let candidate = "";
  do {
    candidate = `ql_${Math.random().toString(36).slice(2, 10)}`;
  } while (!candidate || seen.has(candidate));
  return candidate;
}

/**
 * 清洗并规范化快捷启动配置：
 * 格式为 [{ id, name, steps: [{ type: 'open', ext } | { type: 'click', ext, text } | { type: 'call', expression }] }]
 * call 是组件方法表达式（和计划任务同一套，如 KeyMonitor.start()），由后台执行。旧格式（page）与损坏条目一律丢弃。
 */
export function normalizeQuickLaunchItems(raw) {
  if (!Array.isArray(raw)) return [];
  const out = [];
  const seen = new Set();
  for (const entry of raw.slice(0, MAX_ITEMS)) {
    if (!entry || typeof entry !== "object") continue;
    const name = typeof entry.name === "string" ? entry.name.trim().slice(0, MAX_NAME_LENGTH) : "";
    if (!name) continue;
    if (!Array.isArray(entry.steps)) continue;
    const steps = [];
    for (const step of entry.steps.slice(0, MAX_STEPS)) {
      if (!step || typeof step !== "object") continue;
      const stype = typeof step.type === "string" ? step.type.trim() : "";
      if (stype === "call") {
        const expression = typeof step.expression === "string" ? step.expression.trim() : "";
        if (expression && expression.length <= MAX_EXPRESSION_LENGTH) steps.push({ type: "call", expression });
        continue;
      }
      const ext = typeof step.ext === "string" ? step.ext.trim() : "";
      if ((stype !== "open" && stype !== "click") || !isValidIdentifier(ext)) continue;
      if (stype === "open") {
        steps.push({ type: "open", ext: ext.slice(0, 64) });
      } else {
        if (typeof step.text !== "string") continue;
        const text = step.text.trim();
        if (!text || text.length > MAX_TEXT_LENGTH) continue;
        steps.push({ type: "click", ext: ext.slice(0, 64), text });
      }
    }
    if (!steps.length) continue;
    let id = typeof entry.id === "string"
      ? entry.id.trim().replace(/[^A-Za-z0-9_-]/g, "").slice(0, MAX_ID_LENGTH)
      : "";
    if (!id || seen.has(id)) id = makeQuickLaunchId(seen);
    seen.add(id);
    out.push({ id, name, steps });
  }
  return out;
}

/**
 * 为编辑器生成一个默认步骤。
 */
export function defaultQuickLaunchStep(catalog, preferredType = "open", preferredExt = "") {
  if (preferredType === "call") return { type: "call", expression: "" };
  const extensions = Array.isArray(catalog) ? catalog.filter((e) => e && isValidIdentifier(e.id)) : [];
  if (!extensions.length) return null;
  const chosenExt = extensions.find((e) => e.id === preferredExt) || extensions[0];
  if (preferredType === "click") {
    return { type: "click", ext: chosenExt.id, text: "" };
  }
  return { type: "open", ext: chosenExt.id };
}

/**
 * 提取传给壳 `set_tray_quick_launch` 的最小列表 `[{id, name}]`。
 */
export function toTrayQuickLaunchItems(items) {
  return normalizeQuickLaunchItems(items).map(({ id, name }) => ({ id, name }));
}

/**
 * 把当前快捷启动项同步给 Tauri 壳托盘菜单；浏览器调试环境下无 `__TAURI__` 时直接跳过。
 */
export async function syncTrayQuickLaunch(items, invoke) {
  const invokeFn =
    typeof invoke === "function"
      ? invoke
      : typeof globalThis !== "undefined"
        ? globalThis.window?.__TAURI__?.core?.invoke
        : null;
  if (typeof invokeFn !== "function") return false;
  await invokeFn("set_tray_quick_launch", {
    items: toTrayQuickLaunchItems(items),
  });
  return true;
}

function isHiddenElement(node, getComputedStyleFn) {
  let cur = node;
  while (cur && cur.nodeType === 1) {
    if (cur.hidden === true || (typeof cur.hasAttribute === "function" && cur.hasAttribute("hidden"))) {
      return true;
    }
    if (cur.tagName === "DIALOG" && !cur.open && !(typeof cur.hasAttribute === "function" && cur.hasAttribute("open"))) {
      return true;
    }
    if (cur.style && (cur.style.display === "none" || cur.style.visibility === "hidden")) {
      return true;
    }
    if (typeof getComputedStyleFn === "function") {
      const style = getComputedStyleFn(cur);
      if (style && (style.display === "none" || style.visibility === "hidden")) {
        return true;
      }
    }
    cur = cur.parentElement || cur.parentNode || null;
  }
  return false;
}

/**
 * 判断按钮是否可见且未禁用。
 */
export function isButtonClickable(button, getComputedStyleFn) {
  if (!button || typeof button.click !== "function") return false;
  if (Boolean(button.disabled) || (typeof button.hasAttribute === "function" && button.hasAttribute("disabled"))) {
    return false;
  }
  if (isHiddenElement(button, getComputedStyleFn)) {
    return false;
  }
  return true;
}

/**
 * 收集查找按钮的容器：当前打开的 `<dialog open>` 以及该扩展的 `panel:<ext>` 分页。
 */
export function collectSearchRoots(root, extId) {
  if (!root || typeof root.querySelectorAll !== "function") return [];
  const containers = [];
  const seen = new Set();
  const addContainer = (el) => {
    if (el && !seen.has(el)) {
      seen.add(el);
      containers.push(el);
    }
  };

  for (const dialog of root.querySelectorAll("dialog[open]")) {
    addContainer(dialog);
  }
  for (const dialog of root.querySelectorAll("dialog")) {
    if (dialog && (dialog.open === true || (typeof dialog.hasAttribute === "function" && dialog.hasAttribute("open")))) {
      addContainer(dialog);
    }
  }
  if (extId) {
    const panelSelector = `[data-widget-id="panel:${extId}"]`;
    if (typeof root.querySelector === "function") {
      const panel = root.querySelector(panelSelector);
      if (panel) addContainer(panel);
    }
    for (const panel of root.querySelectorAll(panelSelector)) {
      addContainer(panel);
    }
  }
  return containers;
}

/**
 * 在当前打开的 `<dialog open>` 和 `panel:<ext>` 分页里查找可见、未禁用、textContent 去空白后等于 text 的按钮。
 */
export function findExtensionButton(root, extId, text, options = {}) {
  const wanted = typeof text === "string" ? text.trim() : "";
  if (!wanted) return null;
  const containers = collectSearchRoots(root, extId);
  for (const container of containers) {
    if (!container || typeof container.querySelectorAll !== "function") continue;
    if (isHiddenElement(container, options.getComputedStyle)) continue;
    const buttons = container.querySelectorAll("button");
    for (const btn of buttons) {
      if (!isButtonClickable(btn, options.getComputedStyle)) continue;
      const label = String(btn.textContent ?? "").trim();
      if (label === wanted) return btn;
    }
  }
  return null;
}

/**
 * 查找并点击目标按钮；找不到时每 100ms 重试，最多等 5 秒。
 * 若该扩展的子窗口是独立窗口（detached），直接报错「独立窗口里的按钮暂不支持」。
 */
export async function waitAndClickButton({
  root,
  ext,
  text,
  isDetached,
  now,
  sleep,
  getComputedStyle,
  pollIntervalMs = CLICK_POLL_INTERVAL_MS,
  timeoutMs = CLICK_TIMEOUT_MS,
} = {}) {
  if (typeof isDetached === "function" && isDetached(ext)) {
    throw new Error("独立窗口里的按钮暂不支持");
  }
  const wanted = typeof text === "string" ? text.trim() : "";
  if (!wanted) {
    throw new Error("按钮文字不能为空");
  }
  const clock = typeof now === "function" ? now : () => Date.now();
  const delay = typeof sleep === "function" ? sleep : (ms) => new Promise((resolve) => setTimeout(resolve, ms));
  const styleGetter =
    typeof getComputedStyle === "function"
      ? getComputedStyle
      : typeof globalThis !== "undefined" && typeof globalThis.getComputedStyle === "function"
        ? (el) => globalThis.getComputedStyle(el)
        : undefined;

  const startTime = clock();
  let accumulatedMs = 0;

  while (true) {
    const button = findExtensionButton(root, ext, wanted, { getComputedStyle: styleGetter });
    if (button) {
      button.click();
      return button;
    }
    const elapsed = Math.max(clock() - startTime, accumulatedMs);
    if (elapsed >= timeoutMs) {
      throw new Error(`找不到可点击的按钮「${wanted}」`);
    }
    await delay(pollIntervalMs);
    accumulatedMs += pollIntervalMs;
  }
}

/**
 * 按顺序执行单个快捷启动项的所有步骤；任一步失败立即停止并调用 `onError` 提示第几步、什么原因。
 */
export async function runQuickLaunchItem(item, deps = {}) {
  if (!item || typeof item !== "object" || !Array.isArray(item.steps) || !item.steps.length) {
    const msg = "快捷启动失败：找不到有效的快捷启动项";
    if (typeof deps.onError === "function") deps.onError(msg, { step: 0, item, reason: "找不到有效的快捷启动项" });
    return { ok: false, step: 0, error: msg };
  }

  const root = deps.root ?? (typeof globalThis !== "undefined" ? globalThis.document : null);

  for (let i = 0; i < item.steps.length; i++) {
    const stepNumber = i + 1;
    const step = item.steps[i];
    try {
      if (!step || typeof step !== "object") {
        throw new Error("步骤格式无效");
      }
      if (step.type === "open") {
        if (typeof deps.openExtension !== "function") {
          throw new Error("缺少打开扩展的执行器");
        }
        await deps.openExtension(step.ext);
      } else if (step.type === "call") {
        // 后台按存下来的表达式执行（经 MCP 的 Tag 门阀），这里只说第几步
        if (typeof deps.runCall !== "function") {
          throw new Error("缺少调用组件方法的执行器");
        }
        await deps.runCall(item.id, stepNumber);
      } else if (step.type === "click") {
        await waitAndClickButton({
          root,
          ext: step.ext,
          text: step.text,
          isDetached: deps.isDetached,
          now: deps.now,
          sleep: deps.sleep,
          getComputedStyle: deps.getComputedStyle,
          pollIntervalMs: deps.pollIntervalMs,
          timeoutMs: deps.timeoutMs,
        });
      } else {
        throw new Error(`未知步骤类型：${step.type || "空"}`);
      }
    } catch (err) {
      const reason = err?.message || String(err);
      const itemName = item.name || item.id || "未命名";
      const message = `快捷启动「${itemName}」第 ${stepNumber} 步失败：${reason}`;
      if (typeof deps.onError === "function") {
        deps.onError(message, { step: stepNumber, item, reason, error: err });
      }
      return { ok: false, step: stepNumber, error: message };
    }
  }

  return { ok: true, executed: item.steps.length };
}
