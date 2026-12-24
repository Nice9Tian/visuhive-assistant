// Send to Hub：一次性截取可见画面与语义结构，继承原 Tag 权限，然后交给 layout 做实体迁移。
import { call, on } from "./api.js";
import * as layout from "./layout.js";
import * as permissions from "./permissions.js";
import { toast } from "./ui.js";

const active = new Map(); // widget id -> transfer id
const pending = new Set(); // 防止双击/重复 SSE 在首次快照完成前创建第二份上下文
const HOST_CONTROL_SELECTOR = ".widget-grip,.widget-resize,.widget-close,.widget-hub,.widget-options,.hub-ghost,[hidden]";

function semanticNode(node, depth = 0, budget = { count: 0 }) {
  if (!(node instanceof Element) || depth > 5 || budget.count >= 300) return null;
  if (node.matches(HOST_CONTROL_SELECTOR)
      || getComputedStyle(node).display === "none") return null;
  budget.count += 1;
  const item = { tag: node.tagName.toLowerCase() };
  const role = node.getAttribute("role");
  const name = node.getAttribute("aria-label") || node.getAttribute("title");
  if (role) item.role = role.slice(0, 80);
  if (name) item.name = name.slice(0, 300);
  if (node.matches("input,textarea,select")) item.value = String(node.value || "").slice(0, 1000);
  const children = [...node.children].map((child) => semanticNode(child, depth + 1, budget)).filter(Boolean);
  if (children.length) item.children = children;
  return item;
}

function semanticText(node, budget = { chars: 0 }) {
  if (budget.chars >= 50000) return "";
  if (node.nodeType === Node.TEXT_NODE) {
    const value = String(node.nodeValue || "");
    budget.chars += value.length;
    return value;
  }
  if (!(node instanceof Element) || node.matches(HOST_CONTROL_SELECTOR)) return "";
  const style = getComputedStyle(node);
  if (style.display === "none" || style.visibility === "hidden") return "";
  return [...node.childNodes].map((child) => semanticText(child, budget)).join(" ");
}

export function semanticSnapshot(element) {
  return {
    text: semanticText(element).replace(/\s+/g, " ").trim().slice(0, 50000),
    tree: semanticNode(element),
  };
}

async function pageSemantic(id, element) {
  const fallback = semanticSnapshot(element);
  if (!id.startsWith("webview:") || !window.__TAURI__?.core?.invoke) return fallback;
  try {
    const remote = await window.__TAURI__.core.invoke("webview_semantic_snapshot", { pageId: id });
    return remote && typeof remote === "object" ? { ...remote, host: fallback } : fallback;
  } catch (error) {
    return { ...fallback, remoteUnavailable: String(error) };
  }
}

function captureRect(element) {
  const rect = element.getBoundingClientRect();
  const geometry = window.__winautoGeometry;
  const scale = Number(geometry?.scale || window.devicePixelRatio || 1);
  if (!geometry?.window) return null;
  return {
    x: Math.round(geometry.window.x + rect.left * scale),
    y: Math.round(geometry.window.y + rect.top * scale),
    w: Math.round(rect.width * scale),
    h: Math.round(rect.height * scale),
  };
}

async function send({ id, widgetId, label, transferId: requestedTransferId }) {
  id = id || widgetId;
  if (active.has(id) || pending.has(id)) return;
  const element = document.querySelector(`[data-widget-id="${CSS.escape(id)}"]`);
  if (!element) return;
  pending.add(id);
  const transferId = requestedTransferId || `hub:${crypto.randomUUID?.() || `${Date.now()}-${Math.random()}`}`;
  try {
    const access = permissions.get(id);
    const record = await call("hub_transfer_open", {
      widget_id: id,
      label,
      transfer_id: transferId,
      semantic: await pageSemantic(id, element),
      capture_rect: captureRect(element),
      access,
    });
    const moved = layout.sendToHub(id);
    if (!moved) {
      await call("hub_transfer_return", { transfer_id: transferId }).catch(() => {});
      return;
    }
    active.set(id, transferId);
    element.dataset.hubTransferId = transferId;
    window.dispatchEvent(new CustomEvent("winauto-hub-context", { detail: record }));
    toast(record.visual?.available ? `${label} 已发送到 Hub（截图与结构已捕获）` : `${label} 已发送到 Hub（结构已捕获）`);
  } finally {
    pending.delete(id);
  }
}

export function setup() {
  document.addEventListener("winauto-hub-send-request", (event) => {
    send(event.detail || {}).catch((error) => toast(`发送到 Hub 失败：${error.message || error}`));
  });
  document.addEventListener("winauto-hub-return", (event) => {
    const id = event.detail?.id;
    const transferId = active.get(id);
    if (!transferId) return;
    active.delete(id);
    document.querySelector(`[data-widget-id="${CSS.escape(id)}"]`)?.removeAttribute("data-hub-transfer-id");
    call("hub_transfer_return", { transfer_id: transferId }).catch((error) => toast(`Hub 上下文释放失败：${error.message || error}`));
  });
  on("hub_transfers", (snapshot) => {
    window.dispatchEvent(new CustomEvent("winauto-hub-snapshot", { detail: snapshot }));
  });
  on("hub_send_request", (request) => {
    send(request || {}).catch((error) => toast(`发送到 Hub 失败：${error.message || error}`));
  });
}
