// 每个分页右上角「…」的快捷权限入口，以及设置中的集中目录审计表。
// 这里只编辑 permissions.js 的镜像；真正的授权判定仍由后端 MCP 门阀完成。
import * as permissions from "./permissions.js";
import { toast } from "./ui.js";

const $ = (selector) => document.querySelector(selector);
let current = null;

function pageLabel(pageId) {
  const widget = [...document.querySelectorAll("[data-widget-id]")]
    .find((item) => item.dataset.widgetId === pageId);
  return widget?.dataset.widgetLabel || pageId;
}

function closeMenu() {
  const menu = $("#widget-permission-menu");
  if (menu) menu.hidden = true;
}

function placeMenu(anchor) {
  const menu = $("#widget-permission-menu");
  menu.hidden = false;
  menu.style.left = "0px";
  menu.style.top = "0px";
  const box = anchor.getBoundingClientRect();
  const measured = menu.getBoundingClientRect();
  const left = Math.max(8, Math.min(innerWidth - measured.width - 8, box.right - measured.width));
  const top = Math.max(8, Math.min(innerHeight - measured.height - 8, box.bottom + 6));
  menu.style.left = `${left}px`;
  menu.style.top = `${top}px`;
}

function refreshMenu() {
  const menu = $("#widget-permission-menu");
  if (!menu || !current) return;
  const access = permissions.get(current.id);
  menu.querySelector("[data-menu-title]").textContent = current.label;
  for (const button of menu.querySelectorAll("[data-access]")) {
    const selected = button.dataset.access === access;
    button.classList.toggle("is-active", selected);
    button.setAttribute("aria-checked", String(selected));
  }
}

function renderLinkedFolders(paths) {
  const root = $("#window-permission-folders");
  root.replaceChildren();
  if (!paths.length) {
    const empty = document.createElement("p");
    empty.className = "permission-empty";
    empty.textContent = "没有关联目录";
    root.append(empty);
    return;
  }
  for (const path of paths) {
    const row = document.createElement("div");
    row.className = "permission-folder-row";
    const text = document.createElement("span");
    text.className = "path";
    text.textContent = path;
    text.title = path;
    const remove = document.createElement("button");
    remove.type = "button";
    remove.className = "small danger";
    remove.textContent = "移除";
    remove.addEventListener("click", () => {
      row.remove();
      if (!root.children.length) renderLinkedFolders([]);
    });
    row.dataset.path = path;
    row.append(text, remove);
    root.append(row);
  }
}

function dialogPaths() {
  return [...document.querySelectorAll("#window-permission-folders [data-path]")].map((row) => row.dataset.path);
}

export function openWindowPermissions(pageId, label = pageId) {
  current = { id: pageId, label };
  closeMenu();
  const entry = permissions.entry(pageId);
  $("#window-permission-title").textContent = `Agent 权限 · ${label}`;
  $("#window-permission-access").value = entry.access;
  renderLinkedFolders(entry.folders);
  $("#window-permission-path").value = "";
  $("#window-permissions-dialog").showModal();
}

export function renderFolderTable() {
  const root = $("#settings-permission-folders");
  if (!root) return;
  const folders = Object.values(permissions.snapshot().folders || {})
    .sort((a, b) => String(a.path).localeCompare(String(b.path), "zh-CN"));
  root.replaceChildren();
  if (!folders.length) {
    const empty = document.createElement("p");
    empty.className = "permission-empty";
    empty.textContent = "尚未授权任何文件夹。可从分页右上角“…”添加。";
    root.append(empty);
    return;
  }
  const table = document.createElement("table");
  table.className = "permission-audit-table";
  table.innerHTML = "<thead><tr><th>文件夹</th><th>权限</th><th>关联分页</th></tr></thead>";
  const body = document.createElement("tbody");
  for (const folder of folders) {
    const row = document.createElement("tr");
    const path = document.createElement("td");
    path.className = "path";
    path.textContent = folder.path;
    path.title = folder.path;
    const accessCell = document.createElement("td");
    const select = document.createElement("select");
    select.setAttribute("aria-label", `${folder.path} 权限`);
    select.innerHTML = '<option value="read">只读</option><option value="write">可使用</option>';
    select.value = folder.access === "write" ? "write" : "read";
    select.addEventListener("change", async () => {
      select.disabled = true;
      try {
        await permissions.setFolder(folder.path, select.value);
      } catch (error) {
        toast(`目录权限没保存：${error.message}`);
      } finally {
        select.disabled = false;
        renderFolderTable();
      }
    });
    accessCell.append(select);
    const linked = document.createElement("td");
    linked.textContent = (folder.pageIds || []).map(pageLabel).join("、") || "—";
    row.append(path, accessCell, linked);
    body.append(row);
  }
  table.append(body);
  root.append(table);
}

export function setup() {
  const menu = $("#widget-permission-menu");
  const dialog = $("#window-permissions-dialog");
  if (!menu || !dialog) return;

  window.addEventListener("winauto-widget-menu-request", (event) => {
    const { id, label, anchor } = event.detail || {};
    if (!id || !anchor) return;
    current = { id, label: label || id };
    refreshMenu();
    placeMenu(anchor);
  });
  menu.addEventListener("click", async (event) => {
    const button = event.target.closest("button");
    if (!button || !current) return;
    const selected = { ...current };
    try {
      if (button.dataset.action === "hub") {
        const widget = [...document.querySelectorAll("[data-widget-id]")]
          .find((item) => item.dataset.widgetId === selected.id);
        widget?.dispatchEvent(new CustomEvent("winauto-hub-send-request", {
          bubbles: true, detail: { id: selected.id, label: selected.label },
        }));
      } else if (button.dataset.action === "folders") {
        openWindowPermissions(selected.id, selected.label);
        return;
      } else if (button.dataset.access === "inherited") {
        await permissions.clear(selected.id);
      } else if (button.dataset.access) {
        await permissions.set(selected.id, button.dataset.access);
      }
    } catch (error) {
      toast(`窗口权限没保存：${error.message}`);
    }
    closeMenu();
  });

  $("#window-permission-add").addEventListener("click", () => {
    const input = $("#window-permission-path");
    const path = input.value.trim();
    if (!path) return;
    const paths = dialogPaths();
    if (!paths.includes(path)) renderLinkedFolders([...paths, path]);
    input.value = "";
    if ($("#window-permission-access").value === "inherited") $("#window-permission-access").value = "read";
  });
  $("#window-permission-save").addEventListener("click", async () => {
    const access = $("#window-permission-access").value;
    const button = $("#window-permission-save");
    button.disabled = true;
    try {
      if (access === "inherited") await permissions.clear(current.id);
      else await permissions.set(current.id, access, dialogPaths());
      dialog.close();
      renderFolderTable();
    } catch (error) {
      toast(`窗口权限没保存：${error.message}`);
    } finally {
      button.disabled = false;
    }
  });
  window.addEventListener("winauto-window-permission", () => {
    if (!menu.hidden) refreshMenu();
    renderFolderTable();
  });
  document.addEventListener("pointerdown", (event) => {
    if (!menu.hidden && !event.target.closest("#widget-permission-menu,.widget-options")) closeMenu();
  }, true);
  document.addEventListener("keydown", (event) => {
    if (event.key === "Escape") closeMenu();
  });
  addEventListener("scroll", closeMenu, { passive: true });
  addEventListener("resize", closeMenu);
  renderFolderTable();
}
