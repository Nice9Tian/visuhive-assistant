// 窗口 Tag / 授权文件夹的前端单一状态源。机器人图标等 UI 只调用这里，
// 真正的拒绝发生在 backend/access_control.py 的 MCP 网关，前端状态不能绕过门阀。
import { call, on } from "./api.js";

let state = { pages: {}, folders: {} };
let ready = false;

function replace(next) {
  state = next && typeof next === "object"
    ? { pages: { ...(next.pages || {}) }, folders: { ...(next.folders || {}) } }
    : { pages: {}, folders: {} };
  window.dispatchEvent(new CustomEvent("winauto-window-permission", { detail: snapshot() }));
}

export async function setup() {
  if (ready) return snapshot();
  replace(await call("window_permissions_get"));
  on("window_permission", (change) => {
    if (change?.state) replace(change.state);
  });
  ready = true;
  return snapshot();
}

export function get(pageId) {
  const entry = state.pages?.[pageId];
  return entry?.access === "read" || entry?.access === "use" ? entry.access : "inherited";
}

export function snapshot() {
  return structuredClone(state);
}

export function entry(pageId) {
  const raw = state.pages?.[pageId];
  const folders = (raw?.folders || []).map((key) => state.folders?.[key]?.path || key);
  return { pageId, access: get(pageId), folders };
}

export async function set(pageId, access, folders = undefined) {
  const args = { page_id: pageId, access };
  if (folders !== undefined) args.folders = folders;
  const result = await call("window_permissions_set", args);
  if (result?.state) replace(result.state);
  return result;
}

export function toggle(pageId) {
  return set(pageId, get(pageId) === "use" ? "read" : "use");
}

export async function clear(pageId) {
  const result = await call("window_permissions_clear", { page_id: pageId });
  if (result?.state) replace(result.state);
  return result;
}

export async function setFolder(path, access) {
  const result = await call("folder_permissions_set", { path, access });
  if (result?.state) replace(result.state);
  return result;
}
