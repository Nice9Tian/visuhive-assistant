// AI 记事本：左边侧边栏、右边内容、底下是和 AI 对话的输入框（由 AI 语音扩展的 chat.js 填充）。
// 侧边栏三大类：表格、MD、更多（Agent 管理：Agent 的计划、分层记忆、授权文件夹）。
//   - 每类的「＋」新建；项目双击改名、右键改名 / 删除（「表格」这张表不能删）
//   - 当前选中的项存在后台 ui.json 的 notebook_view 里
//   - 点分组标题折叠 / 展开，折叠的分组存在 ui.json 的 notebook_collapsed 里；Agent 或别的页面切到折叠组里的项时自动展开那一组
// 表和计划表格共用一个表格视图：单元格编辑、右键插入行/新建列/删除行/删除列（只能删空行、空列），计划表格第一列是可点击切换的状态。
//   拖行号列 = 整行挪位置；按住一个单元格拖到另一格 = 两格互换（在同一格里拖还是选文字）。
// 文档浏览态直接可编辑（所见即所得）：没改的块原样保留源码，改过的块从 HTML 转回 Markdown；右键「详细编辑」改源码。
// 顶部「导出」和侧边栏右键「导出」：把当前表 / 文档另存为文件（表格 .csv / .md，文档 .md）。
// 侧边栏右键「属性 ▸」：读写 / 只读 / 保密（notebook_set_access，只约束大模型，用户自己照常编辑）；只读、保密的项后面有小标记。
// 侧边栏右键「历史版本…」（登录了 VisuHive 才有）：列出 VisuHive 上这一项留着的各版（visuhive_versions），
//   选一版看内容（visuhive_version；文档用 /markdown.js 画，表格画成表），「恢复到这一版」（visuhive_restore）当成新的一版存回去。
// 顶部「登录」：登录 VisuHive 账号后表格、文档、Agent 记忆跨设备同步（visuhive_account 扩展，visuhive_* 命令、
//   visuhive_account 事件）；登录后按钮写账号名，点开有「立即同步」「退出登录」。那个扩展没加载时按钮藏起来。
// 数据以后台为准：清单变化推送 notebook，表结构变化推送 sheet 事件整表重绘，改单元格推送 sheet_cell，文档推送 doc。
// AI 通过 MCP 工具改的内容也走上面这些事件刷新。
// 计划任务视图：AI 语音扩展的调度器（ai_schedule_* 命令、ai_schedule 事件），这里新建、编辑、取消、删除、立即执行；
//   「执行」列平时显示后台给的文字描述，点编辑才显示表达式原文。

import { call, on } from "/api.js";
import { $, confirmText, promptText, run, showMessage, toast } from "/ui.js";
import { blockToMarkdown, render as renderMarkdown, renderBlocks } from "/markdown.js";
import * as layout from "/layout.js";
import * as permissions from "/permissions.js";

const STATUSES = ["待办", "进行中", "完成", "取消"];
const SCHEDULE_VIEW = "schedule";
const MEMORY_VIEW = "agent-memory";
const FOLDERS_VIEW = "authorized-folders";
// Hub：从桌面发送过来的分页（宿主 layout.js 管它们的位置，这里只列出来、选中时让宿主显示在内容区）
const hubItems = [];      // [{ id: "hub:<分页 id>", widgetId, kind: "hub", title }]
const GROUPS = [
  { key: "hub", label: "Hub", items: hubItems, empty: "点分页右上角的 ↗ 发送到这里" },
  { key: "sheet", label: "表格", kinds: ["sheet", "plan"], add: "新建表格" },
  { key: "doc", label: "MD", kinds: ["doc"], add: "新建文档" },
  { key: "schedule", label: "更多", items: [
    { id: SCHEDULE_VIEW, kind: "schedule", title: "Agent 的计划" },
    { id: MEMORY_VIEW, kind: "memory", title: "Agent 记忆" },
    { id: FOLDERS_VIEW, kind: "folders", title: "授权文件夹" },
  ] },
];
const panel = $(".notebook");
const menu = $("#row-menu");
let menuTarget = null;   // { sheet, row, col }：右键菜单对应的表、行（-1 表示空表格或表头）、列（-1 表示序号列）
let items = [];          // 清单：[{ id, kind, title, group, access? }]；access 没写就是读写
let groups = [];         // 分组：[{ id, title, builtin }]
const collapsed = new Set();  // 折叠起来的分组 key
const CHEVRON_ICON = `<svg class="side-chevron" viewBox="0 0 24 24" width="12" height="12" aria-hidden="true"><path fill="currentColor" d="M7 10l5 5 5-5z"/></svg>`;
// 侧边栏项后面的属性标记：只读 = 划掉的笔，保密 = 锁
const ACCESS_ICONS = {
  read: `<svg viewBox="0 0 24 24" width="12" height="12" aria-hidden="true"><path fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" d="M5 19h3.5L18 9.5a2.1 2.1 0 0 0-3-3L5.5 16M3 3l18 18"/></svg>`,
  secret: `<svg viewBox="0 0 24 24" width="12" height="12" aria-hidden="true"><g fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><rect x="5" y="11" width="14" height="10" rx="2"/><path d="M8 11V8a4 4 0 0 1 8 0v3"/></g></svg>`,
};
const ACCESS_CHOICES = [
  { value: "write", label: "读写", hint: "AI 能看也能改" },
  { value: "read", label: "只读", hint: "AI 能看，不能改" },
  { value: "secret", label: "保密", hint: "AI 看不到" },
];
const accessOf = (item) => (["read", "secret"].includes(item?.access) ? item.access : "write");
const isPlanItem = (item) => Boolean(item && (item.id === "plan" || item.kind === "plan"));
const isArchived = (item) => Boolean(item && item.archived === true && !isPlanItem(item));
let archiveExpanded = false;   // 「归档箱」默认折叠，独立于 notebook_collapsed 以免污染原有折叠配置
const FOLDER_ICON = `<svg viewBox="0 0 24 24" width="14" height="14" aria-hidden="true"><path fill="currentColor" d="M10 4H4c-1.1 0-2 .9-2 2v12c0 1.1.9 2 2 2h16c1.1 0 2-.9 2-2V8c0-1.1-.9-2-2-2h-8l-2-2zm6 11h-3v3h-2v-3H8v-2h3v-3h2v3h3v2z"/></svg>`;
let current = "";        // 当前选中的项：表 / 文档的 id，或 schedule
let lastOwnItem = "";     // 最近一次选中的记事本自己的项；Hub 里的分页拉回后回到这里

const blockSize = (element) => {
  if (!element || element.hidden) return 0;
  const style = getComputedStyle(element);
  return element.getBoundingClientRect().height
    + (parseFloat(style.marginTop) || 0) + (parseFloat(style.marginBottom) || 0);
};

function intrinsicBlockHeight(element) {
  if (!element) return 0;
  const clone = element.cloneNode(true);
  Object.assign(clone.style, {
    position: "fixed", visibility: "hidden", pointerEvents: "none",
    left: "-10000px", top: "0", right: "auto", bottom: "auto",
    width: `${element.clientWidth}px`, height: "auto", minHeight: "0", maxHeight: "none", overflow: "visible",
  });
  const sourceAreas = element.querySelectorAll("textarea");
  const cloneAreas = clone.querySelectorAll("textarea");
  cloneAreas.forEach((area, index) => {
    area.value = sourceAreas[index]?.value || "";
    area.style.height = `${Math.max(sourceAreas[index]?.scrollHeight || 0, 34)}px`;
  });
  clone.querySelectorAll(".md").forEach((node) => { node.style.minHeight = "0"; });
  document.body.append(clone);
  const height = Math.ceil(Math.max(clone.scrollHeight, clone.getBoundingClientRect().height));
  clone.remove();
  return height;
}

/** 当前可见分页的自然高度；超出一屏的限高由宿主布局统一处理。 */
export function notebookNaturalHeight(root = panel) {
  const body = root?.querySelector(".notebook-body");
  const active = root?.querySelector('.notebook-main > .table-wrap:not([hidden]) .table-scroll');
  if (!root || !body || !active) return 0;
  const style = getComputedStyle(root);
  const padding = (parseFloat(style.paddingTop) || 0) + (parseFloat(style.paddingBottom) || 0);
  const side = root.querySelector(".notebook-side");
  const bodyHeight = Math.max(160, intrinsicBlockHeight(side), intrinsicBlockHeight(active));
  return Math.ceil(padding + blockSize(root.querySelector(":scope > .table-head"))
    + bodyHeight + blockSize(root.querySelector(":scope > .notebook-composer")));
}

function fitNotebookHeight() {
  requestAnimationFrame(() => {
    const height = notebookNaturalHeight();
    if (height > 0) panel.dispatchEvent(new CustomEvent("winauto-widget-fit-height-request", {
      bubbles: true, detail: { height, source: "notebook-content" },
    }));
  });
}

// ---------------------------------------------------------------- 表格视图（所有表共用一个）

class Sheet {
  constructor(tableEl) {
    this.tableEl = tableEl;
    this.name = "";
    this.statusColumn = false;
    this.cache = {};   // 每张表最近一次的快照，切换时不用等后台
    this.data = { ready: false, cols: [], rows: [] };
    this.selectedRow = -1;
    this.selectedEndRow = -1;
    this.selectedCol = null;
    this.scrollTarget = null;
    this.topScrollRow = null;
    this.pendingAction = null;
  }

  init() {
    on("sheet", (snapshot) => {
      this.cache[snapshot.name] = snapshot;
      if (snapshot.name === this.name) this.render(snapshot);
    });
    on("sheet_cell", ({ sheet, row, col, value }) => {
      const cached = this.cache[sheet];
      if (cached?.rows[row]) cached.rows[row][col] = value;
      if (sheet !== this.name) return;
      const td = this.cell(row, col);
      if (!td) return;
      if (this.isStatus(col)) renderStatus(td, value);
      else if (td !== document.activeElement) {
        td.textContent = value;
        td.dataset.original = value;
      }
    });
    this.bindEditing();
    this.bindMenu();
    this.bindDrag();
  }

  /** 切到另一张表：有缓存先画缓存，再向后台要一次最新的 */
  async setSource(name, statusColumn) {
    this.name = name;
    this.statusColumn = statusColumn;
    if (this.pendingAction?.sheet !== name) {
      this.selectedRow = -1;
      this.selectedEndRow = -1;
      this.selectedCol = null;
    }
    this.render(this.cache[name] || { name, ready: false, cols: [], rows: [] });
    try {
      const snapshot = await call("table_get", { sheet: name });
      this.cache[name] = snapshot;
      if (this.name === name) this.render(snapshot);
    } catch (e) {
      if (this.name === name) toast(`读取表格失败：${e.message}`);
    }
  }

  isStatus(col) {
    return this.statusColumn && col === 0;
  }

  cell(row, col) {
    return this.tableEl.querySelector(`tbody tr[data-row="${row}"] td[data-col="${col}"]`);
  }

  render(snapshot) {
    if (this.drag) this.dragEnd(false);   // 表整个重画了，拖到一半的作废
    this.data = snapshot;
    updateStatusText();
    const head = document.createElement("tr");
    head.append(element("th", "idx", ""), ...this.data.cols.map((c, i) => {
      const th = element("th", "", c);
      th.dataset.col = i;
      return th;
    }));
    this.tableEl.tHead.replaceChildren(head);

    const rows = this.data.rows.map((row, r) => {
      const tr = document.createElement("tr");
      tr.dataset.row = r;
      tr.append(element("td", "idx", r + 1));
      for (const [c, value] of row.entries()) {
        const td = element("td", "", value);
        td.dataset.col = c;
        if (this.isStatus(c)) renderStatus(td, value);
        else td.contentEditable = "plaintext-only";
        tr.append(td);
      }
      return tr;
    });
    if (!rows.length) {
      const td = element("td", "empty", this.data.ready ? "还没有内容，右键这里新建行，或者让 AI 帮你加" : "正在加载…");
      td.colSpan = this.data.cols.length + 1;
      const tr = document.createElement("tr");
      tr.append(td);
      rows.push(tr);
    }
    this.tableEl.tBodies[0].replaceChildren(...rows);
    this.consumePendingAction();
    if (this.selectedRow >= this.data.rows.length) {
      this.selectedRow = -1;
      this.selectedEndRow = -1;
      this.selectedCol = null;
    }
    this.highlight();
  }

  consumePendingAction() {
    const act = this.pendingAction;
    if (!act || act.sheet !== this.name) return;
    if (act.type === "scroll") {
      this.topScrollRow = act.row;
    } else if (act.type === "select") {
      this.selectedRow = act.startRow;
      this.selectedEndRow = act.endRow;
      this.selectedCol = act.col ?? null;
      this.topScrollRow = act.startRow;
    }
    if (this.data.ready) this.pendingAction = null;
  }

  applyUiScroll(sheetName, row) {
    this.pendingAction = { sheet: sheetName, type: "scroll", row };
    if (this.name === sheetName) {
      this.consumePendingAction();
      this.highlight();
    }
  }

  applyUiSelect(sheetName, startRow, endRow = startRow, col = null) {
    this.pendingAction = { sheet: sheetName, type: "select", startRow, endRow, col };
    if (this.name === sheetName) {
      this.consumePendingAction();
      this.highlight();
    }
  }

  select(row, endRow = row, col = null) {
    this.selectedRow = row;
    this.selectedEndRow = row < 0 ? -1 : (endRow ?? row);
    this.selectedCol = row < 0 ? null : col;
    this.highlight();
  }

  scrollRowToTop(tr) {
    const scroller = this.tableEl.closest(".table-scroll");
    const headHeight = this.tableEl.tHead?.getBoundingClientRect().height || 0;
    if (scroller) {
      scroller.scrollTop = Math.max(0, tr.offsetTop - headHeight);
    } else {
      tr.scrollIntoView({ block: "start" });
    }
  }

  highlight() {
    const startRow = this.selectedRow;
    const endRow = this.selectedEndRow >= startRow ? this.selectedEndRow : startRow;
    for (const tr of this.tableEl.tBodies[0].rows) {
      const r = tr.dataset.row !== undefined ? Number(tr.dataset.row) : -1;
      const isSelected = r >= 0 && startRow >= 0 && r >= startRow && r <= endRow;
      tr.classList.toggle("selected", isSelected);
      for (const td of tr.querySelectorAll("td[data-col]")) {
        td.classList.toggle("selected-cell", isSelected && this.selectedCol !== null && Number(td.dataset.col) === this.selectedCol);
      }
      if (isSelected && this.scrollTarget === r) {
        tr.scrollIntoView({ block: "nearest" });
        this.scrollTarget = null;
      }
      if (this.topScrollRow !== null && r === this.topScrollRow) {
        this.scrollRowToTop(tr);
        if (this.data.ready) this.topScrollRow = null;
      }
    }
  }

  bindEditing() {
    const t = this.tableEl;
    t.addEventListener("focusin", (e) => {
      const td = e.target.closest("td[data-col]");
      if (!td) return;
      td.dataset.original = td.textContent;
      this.select(Number(td.parentElement.dataset.row));
    });
    t.addEventListener("focusout", (e) => {
      const td = e.target.closest("td[contenteditable]");
      if (td && td.textContent !== td.dataset.original) this.commit(td, td.textContent);
    });
    // 计划表格的状态：点一下换成下一个
    t.addEventListener("click", (e) => {
      const td = e.target.closest("td.status-cell");
      if (!td) return;
      const current = STATUSES.indexOf(td.dataset.value);
      this.commit(td, STATUSES[(current + 1) % STATUSES.length]);
    });
    // 点表格和右键菜单以外的地方：取消选中行的高亮，正在编辑的单元格失去焦点（离开时照常保存）
    document.addEventListener("pointerdown", (e) => {
      if (t.contains(e.target) || menu.contains(e.target)) return;
      if (t.contains(document.activeElement)) document.activeElement.blur();
      if (this.selectedRow !== -1) this.select(-1);
    }, true);
    t.addEventListener("keydown", (e) => {
      const td = e.target.closest("td[contenteditable]");
      if (!td) return;
      if (e.key === "Enter" && !e.shiftKey) {
        e.preventDefault();
        td.blur();
      } else if (e.key === "Escape") {
        td.textContent = td.dataset.original;
        td.blur();
      }
    });
  }

  async commit(td, value) {
    const row = Number(td.parentElement.dataset.row);
    const col = Number(td.dataset.col);
    const original = this.data.rows[row]?.[col] ?? "";
    if (this.isStatus(col)) renderStatus(td, value);
    else td.dataset.original = value;
    const saving = call("table_set_cell", { sheet: this.name, row, col, value });
    this.lastSave = saving.catch(() => {});   // 拖动换位置前要等它写完，免得后台先换再写
    try {
      await saving;
    } catch (e) {
      if (this.isStatus(col)) renderStatus(td, original);
      else {
        td.textContent = original;
        td.dataset.original = original;
      }
      showMessage({ title: "保存失败", text: e.message, level: "warning" });
    }
  }

  bindMenu() {
    this.tableEl.addEventListener("contextmenu", (e) => {
      const tr = e.target.closest("tr");
      if (!tr) return;
      e.preventDefault();
      // 空表格只有一行提示、表头没有行号：这两种情况不能删行
      const row = tr.dataset.row === undefined ? -1 : Number(tr.dataset.row);
      const colEl = e.target.closest("[data-col]");
      const col = colEl ? Number(colEl.dataset.col) : -1;
      this.select(row);
      menuTarget = { sheet: this, row, col };
      // 只能删空行、空列（后台也会拦），有内容时按钮变灰并说明原因
      const deleteRow = menu.querySelector('[data-action="delete"]');
      deleteRow.parentElement.hidden = row < 0;
      const rowFilled = row >= 0 && this.data.rows[row].some((v) => String(v).trim());
      deleteRow.disabled = rowFilled;
      deleteRow.title = rowFilled ? "这一行还有内容，先清空再删除" : "";
      const deleteCol = menu.querySelector('[data-action="delete-column"]');
      deleteCol.parentElement.hidden = col < 0;
      const colReason = col < 0 ? ""
        : this.isStatus(col) ? "状态列不能删除"
        : this.data.cols.length <= 1 ? "至少要留一列"
        : this.data.rows.some((r) => String(r[col]).trim()) ? "这一列还有内容，先清空再删除" : "";
      deleteCol.disabled = !!colReason;
      deleteCol.title = colReason;
      deleteCol.textContent = col < 0 ? "删除这一列" : `删除「${this.data.cols[col] || `第 ${col + 1} 列`}」列`;
      const addCol = menu.querySelector('[data-action="column"]');
      addCol.disabled = this.statusColumn;
      addCol.title = this.statusColumn ? "计划表格的列是固定的" : "";
      showMenu(menu, e);
    });
    this.tableEl.closest(".table-scroll").addEventListener("scroll", () => (menu.hidden = true));
  }
  // ------------------------------------------------ 拖动：行号列拖整行换位置；单元格拖到另一格互换

  bindDrag() {
    const t = this.tableEl;
    this.drag = null;
    this.lastSave = Promise.resolve();
    t.addEventListener("pointerdown", (e) => {
      if (e.button !== 0 || !this.data.ready) return;
      const td = e.target.closest("tbody td");
      const tr = td?.parentElement;
      if (!td || tr.dataset.row === undefined) return;
      const base = { row: Number(tr.dataset.row), active: false, lastX: e.clientX, lastY: e.clientY, dir: 0 };
      if (td.classList.contains("idx")) {
        e.preventDefault();   // 拖行号不选文字、不抢焦点
        this.drag = { ...base, type: "row", tr, to: base.row, startY: e.clientY };
      } else if (td.dataset.col !== undefined) {
        // 不拦默认行为：在同一格里按住拖还是选文字，拖进别的格子才算互换
        this.drag = { ...base, type: "cell", col: Number(td.dataset.col), td, target: null, ok: false };
      }
    });
    document.addEventListener("pointermove", (e) => {
      const d = this.drag;
      if (!d) return;
      if (e.clientY !== d.lastY) d.dir = Math.sign(e.clientY - d.lastY);
      d.lastX = e.clientX;
      d.lastY = e.clientY;
      this.dragMove();
    });
    document.addEventListener("pointerup", () => this.drag && this.dragEnd(true));
    document.addEventListener("pointercancel", () => this.drag && this.dragEnd(false));
    window.addEventListener("blur", () => this.drag && this.dragEnd(false));
    document.addEventListener("keydown", (e) => {
      if (e.key === "Escape" && this.drag?.active) this.dragEnd(false);
    });
    // 拖完松手浏览器还会补一个 click：别让它把状态切换掉
    t.addEventListener("click", (e) => {
      if (!this.justDragged) return;
      e.stopImmediatePropagation();
      e.preventDefault();
    }, true);
  }

  dragMove() {
    const d = this.drag;
    const t = this.tableEl;
    if (d.type === "row") {
      if (!d.active && Math.abs(d.lastY - d.startY) < 4) return;
      if (!d.active) this.dragStart();
      const rows = [...t.tBodies[0].rows].filter((r) => r.dataset.row !== undefined);
      // 插入位置：指针在哪一行的上半截就插在那一行前面
      let pos = rows.length;
      for (const [i, r] of rows.entries()) {
        const rect = r.getBoundingClientRect();
        if (d.lastY < rect.top + rect.height / 2) {
          pos = i;
          break;
        }
      }
      d.to = pos > d.row ? pos - 1 : pos;
      for (const r of t.querySelectorAll(".drop-before, .drop-after")) r.classList.remove("drop-before", "drop-after");
      if (d.to !== d.row) {
        if (pos < rows.length) rows[pos].classList.add("drop-before");
        else rows[rows.length - 1].classList.add("drop-after");
      }
    } else {
      const el = document.elementFromPoint(d.lastX, d.lastY)?.closest("td[data-col]");
      const target = el && el !== d.td && t.tBodies[0].contains(el) ? el : null;
      if (!d.active && !target) return;
      if (!d.active) this.dragStart();
      if (target !== d.target) {
        d.target?.classList.remove("drop-target", "drop-invalid");
        d.target = target;
        // 计划表格的状态列只能和状态列互换
        d.ok = !!target && this.isStatus(Number(target.dataset.col)) === this.isStatus(d.col);
        target?.classList.add(d.ok ? "drop-target" : "drop-invalid");
      }
    }
    this.autoScroll();
  }

  dragStart() {
    const d = this.drag;
    const t = this.tableEl;
    d.active = true;
    if (t.contains(document.activeElement)) document.activeElement.blur();   // 正在编辑的格子先保存
    getSelection()?.removeAllRanges();
    t.classList.add("dragging");
    if (d.type === "row") {
      d.tr.classList.add("drag-row");
      this.select(d.row);
    } else {
      d.td.classList.add("drag-src");
    }
  }

  /** 指针顶到滚动区上下边缘时自动滚：只朝指针最近移动的方向滚，往回一动就停 */
  autoScroll() {
    const d = this.drag;
    cancelAnimationFrame(this.scrollFrame);
    if (!d?.active) return;
    const scroller = this.tableEl.closest(".table-scroll");
    const rect = scroller.getBoundingClientRect();
    const edge = 32;
    let step = 0;
    if (d.dir < 0 && d.lastY < rect.top + edge) step = -Math.min(18, 3 + (rect.top + edge - d.lastY) / 2);
    else if (d.dir > 0 && d.lastY > rect.bottom - edge) step = Math.min(18, 3 + (d.lastY - rect.bottom + edge) / 2);
    if (!step) return;
    const before = scroller.scrollTop;
    scroller.scrollTop += step;
    if (scroller.scrollTop === before) return;   // 到头了
    this.scrollFrame = requestAnimationFrame(() => this.drag === d && this.dragMove());
  }

  dragEnd(commit) {
    const d = this.drag;
    const t = this.tableEl;
    this.drag = null;
    cancelAnimationFrame(this.scrollFrame);
    t.classList.remove("dragging");
    for (const el of t.querySelectorAll(".drag-row, .drag-src, .drop-before, .drop-after, .drop-target, .drop-invalid")) {
      el.classList.remove("drag-row", "drag-src", "drop-before", "drop-after", "drop-target", "drop-invalid");
    }
    if (!d?.active) return;
    this.justDragged = true;
    setTimeout(() => (this.justDragged = false), 0);
    if (!commit) return;
    const sheet = this.name;
    if (d.type === "row" && d.to !== d.row) {
      run(null, async () => {
        await this.lastSave;
        this.select(await call("table_move_row", { sheet, row: d.row, to: d.to }));
      }, "移动行失败");
    } else if (d.type === "cell" && d.target) {
      if (!d.ok) {
        toast("状态列只能和状态列互换");
        return;
      }
      const row2 = Number(d.target.parentElement.dataset.row);
      const col2 = Number(d.target.dataset.col);
      run(null, async () => {
        await this.lastSave;
        await call("table_swap_cells", { sheet, row: d.row, col: d.col, row2, col2 });
      }, "互换单元格失败");
    }
  }
}

function element(tag, className, text) {
  const el = document.createElement(tag);
  if (className) el.className = className;
  if (text !== undefined) el.textContent = text;
  return el;
}

/** 右键菜单：点别处、按 Esc、窗口失去焦点都收起 */
function bindMenuHide(el) {
  const hide = () => (el.hidden = true);
  document.addEventListener("click", (e) => {
    if (!el.contains(e.target)) hide();
  });
  document.addEventListener("keydown", (e) => {
    if (e.key === "Escape") hide();
  });
  window.addEventListener("blur", hide);
}

function showMenu(el, e) {
  el.hidden = false;
  const rect = el.getBoundingClientRect();
  el.style.left = `${Math.min(e.clientX, window.innerWidth - rect.width - 4)}px`;
  el.style.top = `${Math.min(e.clientY, window.innerHeight - rect.height - 4)}px`;
}

function renderStatus(td, value) {
  td.classList.add("status-cell");
  td.dataset.value = value;
  td.title = "点击切换状态";
  const pill = element("span", "status-pill", value || "未设置");
  pill.dataset.status = String(Math.max(-1, STATUSES.indexOf(value)));
  td.replaceChildren(pill);
}

function bindRowMenu() {
  bindMenuHide(menu);
  menu.addEventListener("click", (e) => {
    const action = e.target.closest("button")?.dataset.action;
    menu.hidden = true;
    if (!action || !menuTarget) return;
    const { sheet, row, col } = menuTarget;
    if (row < 0 && action === "delete") return;
    if (action === "delete-column") {
      run(null, () => call("table_delete_col", { sheet: sheet.name, col }), "删除列失败");
      return;
    }
    run(null, async () => {
      if (action === "column") {
        const header = await promptText({ title: "新建列", label: "列名" });
        if (header !== null) await call("table_add_col", { sheet: sheet.name, header });
      } else if (row < 0) {
        sheet.scrollTarget = await call("table_insert_row", { sheet: sheet.name });
        sheet.select(sheet.scrollTarget);
      } else if (action === "delete") {
        await call("table_delete_row", { sheet: sheet.name, row });
        sheet.select(-1);
      } else {
        sheet.select(await call("table_insert_row", { sheet: sheet.name, index: action === "above" ? row : row + 1 }));
      }
    }, "操作失败");
  });
}

const sheet = new Sheet($("#task-table"));

// ---------------------------------------------------------------- Markdown 文档（所有文档共用一个编辑器）
// 浏览态本身就可以编辑：渲染时记下每个顶层块对应源码的哪几行，保存时没动过的块原样用源码，
// 动过的块（和新打出来的段落）才从 HTML 转回 Markdown，所以不会因为改了一个字把整篇格式洗一遍。
// 右键「详细编辑」换成源码框（textarea），直接改 Markdown。

const docView = $("#doc-view");
const docEdit = $("#doc-edit");
const docMenu = $("#doc-menu");
let docName = "";
let docText = "";
let docShown = { lines: [], blocks: [] };   // 浏览态画的那一版：源码的行、每个顶层块的行号范围和画出来的 HTML
let docDirty = false;                       // 浏览态里改过、还没保存
let docSaving = Promise.resolve();
let docMenuLine = 0;                        // 右键的是哪一块：详细编辑时光标放到这一块的源码上
const docCache = {};
let pendingDocAction = null;

function clearDocSelection() {
  for (const el of docView.querySelectorAll(".doc-selected-block")) {
    el.classList.remove("doc-selected-block");
    if (!el.classList.length) el.removeAttribute("class");
  }
}

function findDocBlockElements(startLine0, endLine0 = startLine0) {
  const blocks = docShown.blocks || [];
  const children = [...docView.children];
  const matched = [];
  for (let i = 0; i < blocks.length; i++) {
    const b = blocks[i];
    if (b.end > startLine0 && b.start <= endLine0 && children[i]) {
      matched.push({ index: i, block: b, el: children[i] });
    }
  }
  if (!matched.length && blocks.length && children.length) {
    let idx = blocks.findIndex((b) => b.start >= startLine0);
    if (idx < 0) idx = blocks.length - 1;
    if (children[idx]) matched.push({ index: idx, block: blocks[idx], el: children[idx] });
  }
  return matched;
}

function scrollDocLineToTop(line0) {
  const scroller = docView.closest(".table-scroll");
  if (!scroller) return;
  if (!docEdit.hidden) {
    const lineHeight = parseFloat(getComputedStyle(docEdit).lineHeight) || 20.8;
    docEdit.scrollTop = Math.max(0, line0 * lineHeight);
    return;
  }
  const matched = findDocBlockElements(line0, line0);
  if (!matched.length) return;
  const { block, el } = matched[0];
  let targetEl = el;
  const offset = Math.max(0, line0 - block.start);
  if (offset > 0) {
    const items = el.querySelectorAll(":scope > li, tbody > tr");
    if (items.length && items[Math.min(offset, items.length - 1)]) {
      targetEl = items[Math.min(offset, items.length - 1)];
    }
  }
  const scrollerRect = scroller.getBoundingClientRect();
  const targetRect = targetEl.getBoundingClientRect();
  scroller.scrollTop = Math.max(0, scroller.scrollTop + (targetRect.top - scrollerRect.top));
}

function selectTextInNodes(roots, needle) {
  if (!needle) return false;
  const sel = window.getSelection?.();
  if (!sel) return false;
  for (const root of roots) {
    const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
    const nodes = [];
    let full = "";
    let node;
    while ((node = walker.nextNode())) {
      nodes.push({ node, start: full.length, end: full.length + node.nodeValue.length });
      full += node.nodeValue;
    }
    const idx = full.indexOf(needle);
    if (idx < 0) continue;
    const endIdx = idx + needle.length;
    const startEntry = nodes.find((n) => n.end > idx);
    const endEntry = nodes.find((n) => n.end >= endIdx);
    if (startEntry && endEntry) {
      const range = document.createRange();
      range.setStart(startEntry.node, idx - startEntry.start);
      range.setEnd(endEntry.node, endIdx - endEntry.start);
      sel.removeAllRanges();
      sel.addRange(range);
      return true;
    }
  }
  return false;
}

function applyDocAction() {
  if (!pendingDocAction || pendingDocAction.doc !== docName || !docText.trim()) return;
  const act = pendingDocAction;
  clearDocSelection();
  if (act.type === "scroll") {
    const line0 = Math.max(0, Number(act.line || 1) - 1);
    scrollDocLineToTop(line0);
  } else if (act.type === "select") {
    const start0 = Math.max(0, Number(act.startLine || 1) - 1);
    const end0 = Math.max(start0, Number(act.endLine || act.startLine || 1) - 1);
    if (!docEdit.hidden) {
      const rawLines = docEdit.value.split("\n");
      const prefix = rawLines.slice(0, start0).join("\n");
      const startPos = start0 > 0 ? prefix.length + 1 : 0;
      const selectedBlock = rawLines.slice(start0, end0 + 1).join("\n");
      let from = startPos;
      let to = startPos + selectedBlock.length;
      if (act.matchText) {
        const subIdx = selectedBlock.indexOf(act.matchText);
        if (subIdx >= 0) {
          from = startPos + subIdx;
          to = from + act.matchText.length;
        }
      }
      docEdit.setSelectionRange(from, to);
      scrollDocLineToTop(start0);
    } else {
      const matched = findDocBlockElements(start0, end0);
      for (const item of matched) item.el.classList.add("doc-selected-block");
      const roots = matched.length ? matched.map((m) => m.el) : [docView];
      selectTextInNodes(roots, act.matchText || act.text);
      scrollDocLineToTop(start0);
    }
  }
}

function renderDoc() {
  docDirty = false;
  const { lines, blocks } = renderBlocks(docText);
  if (!docText.trim()) {
    docShown = { lines, blocks: [] };
    docView.replaceChildren();   // 空的时候显示 data-placeholder（CSS :empty）
    return;
  }
  docView.innerHTML = blocks.map((b) => b.html).join("");
  // 任务列表的勾选框：光标进不去，点一下切换
  for (const box of docView.querySelectorAll(".task")) box.contentEditable = "false";
  // 记下每块画出来的样子（以浏览器解析后的为准），保存时拿来比对有没有被改过
  const els = [...docView.children];
  docShown = {
    lines,
    blocks: blocks.map((b, i) => {
      els[i].dataset.block = i;
      return { start: b.start, end: b.end, html: els[i].outerHTML };
    }),
  };
  applyDocAction();
}

/** 把浏览态的内容转回 Markdown：没改过的块用原来的源码（连块之间的空行也照旧），改过的块重新生成 */
function docFromView() {
  clearDocSelection();
  const { lines, blocks } = docShown;
  const used = new Set();
  let out = "";
  let prev = -1;   // 上一块对应原来的第几块（新打出来的块是 -1）
  for (const node of docView.childNodes) {
    const i = node.nodeType === 1 && node.dataset.block !== undefined ? Number(node.dataset.block) : -1;
    // 浏览器拆段落时两半都带着原来的 data-block，只认第一个
    const first = i >= 0 && i < blocks.length && !used.has(i);
    const kept = first && node.outerHTML === blocks[i].html;
    const text = kept ? lines.slice(blocks[i].start, blocks[i].end).join("\n") : blockToMarkdown(node);
    if (!text.trim()) continue;
    if (first) used.add(i);
    // 和上一块在原文里就挨着：沿用原来中间的空行数，否则空一行
    if (out) out += first && prev >= 0 && i === prev + 1 ? "\n".repeat(blocks[i].start - blocks[prev].end + 1) : "\n\n";
    out += text;
    prev = first ? i : -1;
  }
  if (out && docText.endsWith("\n")) out += "\n";
  return out;
}

/** 浏览态改过就保存。返回保存的 promise（导出、切换前要等它）。 */
function saveDocView() {
  if (!docDirty) return docSaving;
  docDirty = false;
  const text = docFromView();
  const name = docName;
  if (text === docText) return docSaving;
  // 一次删掉很多字（比如跨格子选中删除，浏览器会把表格清成空格子）时说一声：保存照常，旧版本在本机历史里
  const removed = docText.length - text.length;
  if (removed >= 80 && removed >= docText.length * 0.3) {
    toast(`这次保存比原来少了 ${removed} 个字。删错了的话，改之前的版本留在本机的记事本历史里，能找回来`);
  }
  docText = text;
  docCache[name] = text;
  docSaving = run(null, () => call("doc_set", { doc: name, text }), "文档没保存");
  return docSaving;
}

function editDoc(line = 0) {
  saveDocView();
  docEdit.value = docText;
  docView.hidden = true;
  docEdit.hidden = false;
  const pos = line > 0 ? docText.split("\n").slice(0, line).join("\n").length + 1 : 0;
  docEdit.setSelectionRange(pos, pos);
  docEdit.focus();
  updateStatusText();
}

async function finishDoc(save) {
  if (docEdit.hidden) return;
  const text = docEdit.value;
  const name = docName;
  docEdit.hidden = true;
  docView.hidden = false;
  updateStatusText();
  if (!save || text === docText) return renderDoc();
  docText = text;
  docCache[name] = text;
  renderDoc();
  await run(null, () => call("doc_set", { doc: name, text }), "文档没保存");
}

async function setDocSource(name) {
  await finishDoc(true);
  saveDocView();
  docName = name;
  docText = docCache[name] ?? "";
  renderDoc();
  try {
    const { text } = await call("doc_get", { doc: name });
    docCache[name] = text;
    if (docName === name && docEdit.hidden && !docDirty) {
      docText = text;
      if (!docView.contains(document.activeElement)) renderDoc();
    }
  } catch (e) {
    if (docName === name) toast(`读取文档失败：${e.message}`);
  }
}

function initDoc() {
  on("doc", ({ doc, text }) => {
    docCache[doc] = text;
    if (doc !== docName || docDirty || !docEdit.hidden) return;
    docText = text;
    // 光标还在里面就先不重画（会把光标弄丢），离开时再画
    if (!docView.contains(document.activeElement)) renderDoc();
  });
  // 回车新起一段用 <p>，和渲染出来的一样
  document.execCommand("defaultParagraphSeparator", false, "p");
  docView.addEventListener("pointerdown", () => {
    pendingDocAction = null;
    clearDocSelection();
  });
  docView.addEventListener("input", () => (docDirty = true));
  // 离开编辑区：保存，再按新源码重画（刚打的 **粗体**、- 列表之类就变成格式）
  docView.addEventListener("focusout", (e) => {
    if (docView.contains(e.relatedTarget)) return;
    saveDocView();
    // 整个窗口失去焦点时焦点还留在这里，不重画，免得回来时光标丢了
    if (document.activeElement !== docView) renderDoc();
  });
  docView.addEventListener("keydown", (e) => {
    if (e.key === "Escape") {
      e.preventDefault();
      renderDoc();   // 放弃这次没保存的修改
      docView.blur();
    } else if ((e.key === "Enter" && e.ctrlKey) || (e.key.toLowerCase() === "s" && e.ctrlKey)) {
      e.preventDefault();
      docView.blur();
    }
  });
  // 粘贴只要纯文字，不把网页的样式带进来
  docView.addEventListener("paste", (e) => {
    e.preventDefault();
    document.execCommand("insertText", false, e.clipboardData.getData("text/plain"));
  });
  docView.addEventListener("click", (e) => {
    const box = e.target.closest(".task");
    if (box) {
      const done = !box.classList.contains("done");
      box.classList.toggle("done", done);
      box.textContent = done ? "☑" : "☐";
      docDirty = true;
      saveDocView();
      return;
    }
    // 编辑状态下点链接不会跳转：按住 Ctrl 点才打开
    const link = e.target.closest("a[href]");
    if (link && e.ctrlKey) {
      e.preventDefault();
      window.open(link.href, "_blank", "noreferrer");
    }
  });
  docView.addEventListener("contextmenu", (e) => {
    e.preventDefault();
    const block = e.target.closest("[data-block]");
    docMenuLine = block && !docDirty ? docShown.blocks[Number(block.dataset.block)]?.start ?? 0 : 0;
    showMenu(docMenu, e);
  });
  bindMenuHide(docMenu);
  docMenu.addEventListener("click", (e) => {
    const action = e.target.closest("button")?.dataset.action;
    docMenu.hidden = true;
    if (action === "source") editDoc(docMenuLine);
    else if (action === "export") exportItem(itemOf(docName));
  });
  docEdit.addEventListener("blur", () => finishDoc(true));
  docEdit.addEventListener("keydown", (e) => {
    if (e.key === "Escape") {
      e.preventDefault();
      finishDoc(false);
    } else if (e.key === "Enter" && e.ctrlKey) {
      e.preventDefault();
      docEdit.blur();
    }
  });
}

// ---------------------------------------------------------------- 计划任务（Agent 的计划）
// 「执行」列平时显示后台给的 description（各方法 describe 模板填好的文字），界面不自己拼模板；
// 点「编辑」才在下面的编辑框里显示表达式原文，保存时后台做语法检查（语法不对报错、方法还没有只提示）。

const scheduleTable = $("#schedule-table");
const scheduleEditor = $("#schedule-editor");
let scheduleTasks = null;   // null = 还没读到（没有 AI 语音扩展时一直是 null）
let scheduleEditing = null; // 正在编辑的任务（新建时是 null）
const REPEATS = { once: "一次", daily: "每天", weekly: "每周", every: "每隔", event: "每次事件" };
const TIME_REPEATS = ["once", "daily", "weekly", "every"];
const EVENT_REPEATS = ["once", "event"];
const TRIGGERS = { presence_away: "用户离席", presence_return: "用户回归", startup: "程序启动",
  process_start: "进程启动", process_stop: "进程停止" };
const TASK_STATUS = { pending: "等待中", done: "已完成", cancelled: "已取消" };

function lastResultText(last) {
  if (!last || typeof last !== "object") return "";
  if (!last.ok) return `上次 ${last.at || ""}：${last.error || "出错"}`;
  const skipped = (last.steps || []).filter((step) => step.skipped).length;
  return `上次 ${last.at || ""}：完成（${last.durationMs ?? 0} ms${skipped ? `，跳过 ${skipped} 句` : ""}）`;
}

function executionCell(task) {
  const td = element("td", "schedule-exec");
  if (!task.expression) {
    td.append(element("span", "muted", "—"));
    return td;
  }
  const description = element("div", "schedule-desc", task.description || task.expression);
  td.append(description);
  const last = lastResultText(task.last_result);
  if (last) {
    const line = element("div", `schedule-last${task.last_result.ok ? "" : " is-error"}`, last);
    line.title = (task.last_result.steps || []).map((step) => `${step.call}：${step.ok ? step.result : step.error}`).join("\n");
    td.append(line);
  }
  return td;
}

function renderSchedule() {
  const head = document.createElement("tr");
  head.append(...["触发", "重复", "内容", "执行", "对话", "状态", ""].map((t) => element("th", "", t)));
  scheduleTable.tHead.replaceChildren(head);
  const rows = (scheduleTasks || []).map((task) => {
    const tr = document.createElement("tr");
    tr.dataset.task = task.id;
    tr.classList.toggle("is-done", task.status !== "pending");
    const repeat = task.repeat === "every" ? `每隔 ${task.every_minutes} 分钟` : REPEATS[task.repeat] || task.repeat;
    const trigger = task.trigger && task.trigger !== "time"
      ? `${task.process ? `${task.process} ` : ""}${TRIGGERS[task.trigger] || task.trigger}` : task.at;
    const chat = element("td", "nowrap muted schedule-chat", task.chat_title || "");
    chat.title = task.chat_title || "";
    tr.append(element("td", "nowrap", trigger), element("td", "nowrap", repeat),
      element("td", "schedule-content", task.message || ""), executionCell(task), chat,
      element("td", "nowrap", TASK_STATUS[task.status] || task.status));
    const ops = element("td", "schedule-ops");
    ops.append(opButton("编辑", () => openScheduleEditor(task)));
    if (task.status === "pending") {
      ops.append(opButton("立即执行", () => call("ai_schedule_run", { id: task.id })),
        opButton("取消", () => call("ai_schedule_cancel", { id: task.id })));
    } else {
      ops.append(opButton("删除", () => call("ai_schedule_delete", { id: task.id })));
    }
    tr.append(ops);
    return tr;
  });
  if (!rows.length) {
    const td = element("td", "empty", scheduleTasks
      ? "还没有计划。点「新建计划」写到点要执行的组件方法，或让 Agent 在指定时间、程序启动、进程启动/停止、你离席后或回到电脑前时做事"
      : "需要 AI 语音扩展才有计划任务");
    td.colSpan = 7;
    const tr = document.createElement("tr");
    tr.append(td);
    rows.push(tr);
  }
  scheduleTable.tBodies[0].replaceChildren(...rows);
  $("#schedule-new").hidden = !scheduleTasks;
  updateStatusText();
}

/** 按触发方式换重复选项、显示需要的字段 */
function syncScheduleEditor() {
  const form = scheduleEditor.elements;
  const trigger = form.trigger.value;
  const allowed = trigger === "time" ? TIME_REPEATS : EVENT_REPEATS;
  const keep = allowed.includes(form.repeat.value) ? form.repeat.value : allowed[0];
  form.repeat.replaceChildren(...allowed.map((value) => {
    const option = element("option", "", REPEATS[value]);
    option.value = value;
    return option;
  }));
  form.repeat.value = keep;
  scheduleEditor.querySelector('[data-field="at"]').hidden = trigger !== "time";
  scheduleEditor.querySelector('[data-field="process"]').hidden = !trigger.startsWith("process_");
  scheduleEditor.querySelector('[data-field="every"]').hidden = !(trigger === "time" && form.repeat.value === "every");
}

function openScheduleEditor(task = null) {
  scheduleEditing = task;
  const form = scheduleEditor.elements;
  form.id.value = task?.id || "";
  form.trigger.value = task?.trigger || "time";
  form.repeat.value = task?.repeat || "once";
  syncScheduleEditor();
  form.repeat.value = task?.repeat || form.repeat.value;
  form.at.value = task?.at || "";
  form.process.value = task?.process || "";
  form.every_minutes.value = task?.every_minutes || 30;
  form.expression.value = task?.expression || "";   // 编辑时才显示表达式原文
  form.message.value = task?.message || "";
  form.wake_on_failure.checked = !!task?.wake_on_failure;
  syncScheduleEditor();
  scheduleEditor.hidden = false;
  form.expression.focus();
}

function closeScheduleEditor() {
  scheduleEditor.hidden = true;
  scheduleEditing = null;
  scheduleTable.closest(".table-scroll").scrollLeft = 0;
}

function scheduleEditorValues() {
  const form = scheduleEditor.elements;
  const trigger = form.trigger.value;
  const values = { trigger, repeat: form.repeat.value, message: form.message.value.trim(),
    expression: form.expression.value.trim(), wake_on_failure: form.wake_on_failure.checked };
  if (trigger === "time") values.at = form.at.value.trim();
  if (trigger.startsWith("process_")) values.process = form.process.value.trim();
  if (trigger === "time" && values.repeat === "every") values.every_minutes = Number(form.every_minutes.value) || 0;
  return values;
}

async function saveSchedule() {
  const values = scheduleEditorValues();
  let result;
  if (scheduleEditing) {
    // 只发改了的字段：没动的时间不重新解析（避免把已过去的时间当成新时间）
    const changed = Object.fromEntries(Object.entries(values)
      .filter(([key, value]) => String(value) !== String(scheduleEditing[key] ?? "")));
    if (!Object.keys(changed).length) return closeScheduleEditor();
    result = await call("ai_schedule_update", { id: scheduleEditing.id, ...changed });
  } else {
    result = await call("ai_schedule_create", values);
  }
  for (const warning of result?.warnings || []) toast(warning);
  closeScheduleEditor();
}

function opButton(label, fn) {
  const b = element("button", "small", label);
  b.type = "button";
  b.addEventListener("click", () => run(b, fn, "计划任务"));
  return b;
}

async function loadSchedule() {
  try {
    scheduleTasks = (await call("ai_schedule_list")).tasks;
  } catch {
    scheduleTasks = null;
  }
  renderSchedule();
}

function initSchedule() {
  on("ai_schedule", ({ tasks }) => {
    scheduleTasks = tasks;
    renderSchedule();
  });
  $("#schedule-new").addEventListener("click", () => openScheduleEditor());
  $("#schedule-cancel").addEventListener("click", closeScheduleEditor);
  scheduleEditor.elements.trigger.addEventListener("change", syncScheduleEditor);
  scheduleEditor.elements.repeat.addEventListener("change", syncScheduleEditor);
  scheduleEditor.addEventListener("submit", (event) => {
    event.preventDefault();
    run(scheduleEditor.querySelector('[type="submit"]'), saveSchedule, "计划没保存");
  });
}

// ---------------------------------------------------------------- Agent 记忆

const memoryTable = $("#memory-table");
const memoryEditor = $("#memory-editor");
let memories = null;

function renderMemories() {
  const head = document.createElement("tr");
  head.append(...["标题", "短说明", "更新时间", ""].map((value) => element("th", "", value)));
  memoryTable.tHead.replaceChildren(head);
  const rows = (memories || []).map((item) => {
    const tr = document.createElement("tr");
    tr.dataset.memory = item.id;
    tr.append(element("td", "nowrap", item.title), element("td", "", item.summary),
      element("td", "nowrap muted", (item.updated || "").replace("T", " ")));
    const ops = element("td", "schedule-ops");
    ops.append(opButton("编辑", () => openMemory(item.id)), opButton("删除", () => deleteMemory(item)));
    tr.append(ops);
    return tr;
  });
  if (!rows.length) {
    const td = element("td", "empty", memories ? "还没有记忆，点“新建记忆”添加" : "需要 Agent 记忆扩展");
    td.colSpan = 4;
    const tr = document.createElement("tr");
    tr.append(td);
    rows.push(tr);
  }
  memoryTable.tBodies[0].replaceChildren(...rows);
  updateStatusText();
}

async function loadMemories() {
  try {
    memories = (await call("agent_memory_list")).memories;
  } catch {
    memories = null;
  }
  renderMemories();
}

async function openMemory(id = "") {
  let item = { id: "", title: "", summary: "", content: "" };
  if (id) item = await call("agent_memory_get", { id });
  memoryEditor.elements.id.value = item.id;
  memoryEditor.elements.title.value = item.title;
  memoryEditor.elements.summary.value = item.summary;
  memoryEditor.elements.content.value = item.content;
  memoryEditor.hidden = false;
  memoryEditor.elements.title.focus();
}

async function deleteMemory(item) {
  if (!confirm(`删除记忆「${item.title}」？`)) return;
  await call("agent_memory_delete", { id: item.id });
  if (memoryEditor.elements.id.value === item.id) memoryEditor.hidden = true;
}

function initMemories() {
  on("agent_memory", ({ memories: next }) => {
    memories = next;
    renderMemories();
  });
  $("#memory-new").addEventListener("click", () => openMemory().catch((e) => toast(`新建记忆失败：${e.message}`)));
  $("#memory-cancel").addEventListener("click", () => {
    memoryEditor.hidden = true;
    memoryTable.closest(".table-scroll").scrollLeft = 0;
  });
  memoryEditor.addEventListener("submit", (event) => {
    event.preventDefault();
    const button = memoryEditor.querySelector('[type="submit"]');
    run(button, async () => {
      const args = { title: memoryEditor.elements.title.value, summary: memoryEditor.elements.summary.value,
        content: memoryEditor.elements.content.value };
      const id = memoryEditor.elements.id.value;
      if (id) await call("agent_memory_update", { id, ...args });
      else await call("agent_memory_create", args);
      memoryEditor.hidden = true;
      memoryTable.closest(".table-scroll").scrollLeft = 0;
    }, "保存记忆失败");
  });
}

// ---------------------------------------------------------------- 授权文件夹（与窗口 Tag 共用 permissions.js 单一状态）

const folderTable = $("#agent-folder-table");

function folderEntries() {
  return Object.values(permissions.snapshot().folders || {})
    .sort((a, b) => String(a.path).localeCompare(String(b.path), "zh-CN"));
}

function renderAgentFolders() {
  const head = document.createElement("tr");
  head.append(element("th", "", "目录"), element("th", "", "权限"));
  folderTable.tHead.replaceChildren(head);
  const rows = folderEntries().map((folder) => {
    const tr = document.createElement("tr");
    const path = element("td", "path", folder.path);
    path.title = folder.path;
    const cell = element("td", "nowrap");
    const select = document.createElement("select");
    select.setAttribute("aria-label", `${folder.path} 权限`);
    select.innerHTML = '<option value="read">只读</option><option value="write">读写</option>';
    select.value = folder.access === "write" ? "write" : "read";
    select.addEventListener("change", () => run(select, async () => {
      await permissions.setFolder(folder.path, select.value);
    }, "目录权限没保存"));
    cell.append(select);
    tr.append(path, cell);
    return tr;
  });
  if (!rows.length) {
    const td = element("td", "empty", "尚未授权任何文件夹。可在上方添加，或从分页右上角“…”关联目录。 ");
    td.colSpan = 2;
    const tr = document.createElement("tr");
    tr.append(td);
    rows.push(tr);
  }
  folderTable.tBodies[0].replaceChildren(...rows);
  updateStatusText();
}

function initAgentFolders() {
  window.addEventListener("winauto-window-permission", renderAgentFolders);
  $("#agent-folder-add").addEventListener("submit", (event) => {
    event.preventDefault();
    const form = event.currentTarget;
    const button = form.querySelector('[type="submit"]');
    run(button, async () => {
      await permissions.setFolder(form.elements.path.value.trim(), form.elements.access.value);
      form.elements.path.value = "";
    }, "授权目录没保存");
  });
  renderAgentFolders();
}

// ---------------------------------------------------------------- 侧边栏与选中

const side = $("#notebook-side");
const itemMenu = $("#notebook-menu");
const moveMenu = $("#notebook-move-menu");
const groupMenu = $("#notebook-group-menu");
const accessMenu = $("#notebook-access-menu");
let itemMenuTarget = null;
let groupMenuTarget = null;

function defaultGroupForKind(kind) {
  return kind === "doc" ? "doc" : "sheet";
}

function resolvedGroups() {
  const byKey = new Map(GROUPS.map((g) => [g.key, g]));
  const backendById = new Map((groups || []).map((g) => [g.id, g]));
  const custom = (groups || [])
    .filter((g) => g && g.id && !byKey.has(g.id))
    .map((g) => ({ key: g.id, label: g.title || g.id, builtin: false, empty: "将文件移到这里" }));
  const sheetGroup = { ...byKey.get("sheet"), label: backendById.get("sheet")?.title || byKey.get("sheet").label, builtin: true };
  const docGroup = { ...byKey.get("doc"), label: backendById.get("doc")?.title || byKey.get("doc").label, builtin: true };
  const scheduleGroup = { ...byKey.get("schedule"), label: backendById.get("schedule")?.title || byKey.get("schedule").label, builtin: true };
  return [byKey.get("hub"), sheetGroup, docGroup, ...custom, scheduleGroup];
}

function fileGroups() {
  return resolvedGroups().filter((g) => g.key !== "hub" && g.key !== "schedule");
}

function itemGroupKey(item, validKeys) {
  const g = item?.group;
  if (g && validKeys.has(g)) return g;
  return defaultGroupForKind(item?.kind);
}

function itemOf(id) {
  return items.find((i) => i.id === id) || GROUPS.flatMap((group) => group.items || []).find((i) => i.id === id) || null;
}

function buildSideItemButton(item, { groupTitle = "" } = {}) {
  const b = element("button", "side-item");
  b.append(element("span", "side-item-title", item.title));
  b.type = "button";
  b.dataset.item = item.id;
  b.dataset.kind = item.kind;
  if (isArchived(item)) b.dataset.archived = "true";
  const access = accessOf(item);
  const choice = ACCESS_CHOICES.find((c) => c.value === access);
  const parts = [item.kind === "plan" ? `${item.title}（带状态列）` : item.title];
  if (isArchived(item) && groupTitle) parts.push(`已归档 · 原分组「${groupTitle}」`);
  if (access !== "write") parts.push(`${choice.label}：${choice.hint}`);
  b.title = parts.join("\n");
  if (access !== "write") {
    b.dataset.access = access;
    const mark = element("span", "side-access");
    mark.dataset.access = access;
    mark.setAttribute("role", "img");
    mark.setAttribute("aria-label", choice.label);
    mark.innerHTML = ACCESS_ICONS[access];
    b.append(mark);
  }
  b.classList.toggle("is-active", item.id === current);
  b.addEventListener("click", () => select(item.id));
  if (["sheet", "plan", "doc"].includes(item.kind)) {
    b.addEventListener("dblclick", () => renameItem(item));
    b.addEventListener("contextmenu", (e) => {
      e.preventDefault();
      openItemMenu(item, e);
    });
  }
  return b;
}

function renderSide() {
  const allGroups = resolvedGroups();
  const validKeys = new Set(fileGroups().map((g) => g.key));
  const groupTitles = new Map(allGroups.map((g) => [g.key, g.label]));
  const activeItems = items.filter((i) => !isArchived(i));
  const archivedItems = items.filter((i) => isArchived(i));
  const topBar = element("div", "side-head side-top");
  const addGroupBtn = element("button", "side-add");
  addGroupBtn.id = "notebook-add-group";
  addGroupBtn.type = "button";
  addGroupBtn.title = "新建分组";
  addGroupBtn.setAttribute("aria-label", "新建分组");
  addGroupBtn.innerHTML = FOLDER_ICON;
  addGroupBtn.addEventListener("click", () => run(addGroupBtn, () => addGroup(), "新建分组"));
  topBar.append(addGroupBtn);
  const groupBoxes = allGroups.map((group) => {
    const box = element("div", "side-group");
    box.dataset.group = group.key;
    const folded = collapsed.has(group.key);
    box.classList.toggle("is-collapsed", folded);
    const head = element("div", "side-head");
    const toggle = element("button", "side-toggle");
    toggle.type = "button";
    toggle.title = folded ? "展开分组" : "折叠分组";
    toggle.setAttribute("aria-expanded", String(!folded));
    toggle.innerHTML = CHEVRON_ICON;
    toggle.append(element("span", "side-label", group.label));
    toggle.addEventListener("click", () => setGroupCollapsed(group.key, !collapsed.has(group.key)));
    head.append(toggle);
    if (group.add) {
      const add = element("button", "side-add", "＋");
      add.type = "button";
      add.title = group.add;
      add.addEventListener("click", () => run(add, () => addItem(group), group.add));
      head.append(add);
    }
    if (group.key !== "hub") {
      const more = element("button", "side-add side-more", "…");
      more.type = "button";
      more.title = "分组菜单";
      more.dataset.groupMore = group.key;
      more.addEventListener("click", (e) => {
        e.stopPropagation();
        openGroupMenu(group, e);
      });
      head.append(more);
    }
    box.append(head);
    const list = group.items || activeItems.filter((i) => itemGroupKey(i, validKeys) === group.key);
    for (const item of list) {
      box.append(buildSideItemButton(item));
    }
    if (!list.length) box.append(element("p", "side-empty", group.empty || "点 ＋ 新建"));
    return box;
  });

  if (archivedItems.length > 0) {
    const archiveBox = element("div", "side-group");
    archiveBox.dataset.group = "archive";
    const folded = !archiveExpanded;
    archiveBox.classList.toggle("is-collapsed", folded);
    const head = element("div", "side-head");
    const toggle = element("button", "side-toggle");
    toggle.type = "button";
    toggle.title = folded ? "展开归档箱" : "折叠归档箱";
    toggle.setAttribute("aria-expanded", String(!folded));
    toggle.innerHTML = CHEVRON_ICON;
    toggle.append(
      element("span", "side-label", "归档箱"),
      element("span", "side-archive-count", String(archivedItems.length)),
    );
    toggle.addEventListener("click", () => {
      archiveExpanded = !archiveExpanded;
      renderSide();
    });
    head.append(toggle);
    archiveBox.append(head);
    for (const item of archivedItems) {
      const origKey = itemGroupKey(item, validKeys);
      archiveBox.append(buildSideItemButton(item, { groupTitle: groupTitles.get(origKey) || origKey }));
    }
    groupBoxes.push(archiveBox);
  }

  side.replaceChildren(topBar, ...groupBoxes);
}

function setGroupCollapsed(key, fold) {
  if (collapsed.has(key) === fold) return;
  if (fold) collapsed.add(key);
  else collapsed.delete(key);
  // 删掉的自定义分组不再记着
  const known = new Set(resolvedGroups().map((g) => g.key));
  for (const k of [...collapsed]) if (!known.has(k)) collapsed.delete(k);
  renderSide();
  call("ui_settings_set", { notebook_collapsed: [...collapsed] }).catch(() => {});
}

/** 一项所在的分组 key；不是侧栏里的项返回 "" */
function groupKeyOf(id) {
  const item = itemOf(id);
  if (!item) return "";
  if (isArchived(item)) return "archive";
  const fixed = GROUPS.find((group) => (group.items || []).some((i) => i.id === id));
  if (fixed) return fixed.key;
  return itemGroupKey(item, new Set(fileGroups().map((g) => g.key)));
}

/** Agent、别的页面或新建切到某一项时，它在折叠的分组里就展开那一组，让用户看得到切到了哪 */
function reveal(id) {
  const key = groupKeyOf(id);
  if (key === "archive") {
    if (!archiveExpanded) {
      archiveExpanded = true;
      renderSide();
    }
    return;
  }
  if (key && collapsed.has(key)) setGroupCollapsed(key, false);
}

async function addItem(group) {
  const title = await promptText({ title: group.add, label: "名字" });
  if (title === null) return;
  setGroupCollapsed(group.key, false);
  let kind = group.kinds[0];
  if (group.key === "sheet" && confirm("建成带「状态」列的计划表格吗？\n（确定 = 计划表格，取消 = 普通表格）")) kind = "plan";
  const item = await call("notebook_add", { kind, title });
  // 后台会推 notebook 事件重绘侧边栏；这里直接切过去
  if (!items.some((i) => i.id === item.id)) items.push(item);
  select(item.id);
}

async function renameItem(item) {
  const title = await promptText({ title: "重命名", label: "名字", value: item.title });
  if (title === null || !title || title === item.title) return;
  await run(null, () => call("notebook_rename", { id: item.id, title }), "重命名失败");
}

async function deleteItem(item) {
  const what = item.kind === "doc" ? "这篇文档" : "这张表";
  if (!confirm(`删除${what}「${item.title}」？内容会一起删掉（本地会留一份 .bak）。`)) return;
  await run(null, () => call("notebook_delete", { id: item.id }), "删除失败");
}

async function addGroup() {
  const title = await promptText({ title: "新建分组", label: "名字" });
  if (title === null || !title) return;
  await run(null, () => call("notebook_group_add", { title }), "新建分组失败");
}

async function renameGroup(group) {
  const title = await promptText({ title: "重命名", label: "名字", value: group.label });
  if (title === null || !title || title === group.label) return;
  await run(null, () => call("notebook_group_rename", { id: group.key, title }), "重命名失败");
}

async function deleteGroup(group) {
  if (group.builtin) return;
  if (!confirm(`删除分组「${group.label}」？分组里的文件会回到默认分组，不会删除文件。`)) return;
  await run(null, () => call("notebook_group_delete", { id: group.key }), "删除分组失败");
}

async function moveItem(item, group) {
  await run(null, () => call("notebook_move", { id: item.id, group }), "移动分组失败");
}

async function archiveItem(item) {
  if (isPlanItem(item)) return;
  const done = await run(null, () => call("notebook_archive", { id: item.id }), "归档失败");
  if (done) toast(`已将「${item.title}」移入归档箱`);
}

async function unarchiveItem(item) {
  const done = await run(null, () => call("notebook_unarchive", { id: item.id }), "取消归档失败");
  if (done) toast(`已将「${item.title}」恢复至原分组`);
}

function openGroupMenu(group, e) {
  itemMenu.hidden = true;
  moveMenu.hidden = true;
  accessMenu.hidden = true;
  groupMenuTarget = group;
  const delBtn = groupMenu.querySelector("[data-group-delete]");
  const delSep = groupMenu.querySelector("[data-group-delete-sep]");
  const canDelete = !group.builtin;
  if (delBtn) delBtn.hidden = !canDelete;
  if (delSep) delSep.hidden = !canDelete;
  showMenu(groupMenu, e);
}

function openItemMenu(item, e) {
  moveMenu.hidden = true;
  accessMenu.hidden = true;
  itemMenuTarget = item;
  const archived = isArchived(item);
  const archiveEntry = itemMenu.querySelector("[data-archive-entry]");
  const unarchiveEntry = itemMenu.querySelector("[data-unarchive-entry]");
  if (archiveEntry) archiveEntry.hidden = archived || isPlanItem(item);
  if (unarchiveEntry) unarchiveEntry.hidden = !archived;
  // 历史版本在 VisuHive 上：没登录就不显示这一项
  itemMenu.querySelector("[data-history-entry]").hidden = !account?.signedIn;
  showMenu(itemMenu, e);
}

/** 「属性 ▸」：读写 / 只读 / 保密，当前那个打 ✓ */
function openAccessMenu(item, pos) {
  const current = accessOf(item);
  accessMenu.replaceChildren(...ACCESS_CHOICES.map((choice) => {
    const li = document.createElement("li");
    const btn = document.createElement("button");
    btn.type = "button";
    btn.dataset.access = choice.value;
    btn.setAttribute("role", "menuitemradio");
    btn.setAttribute("aria-checked", String(choice.value === current));
    btn.append(element("span", "notebook-access-check", choice.value === current ? "✓" : ""),
      element("span", "notebook-access-label", choice.label), element("span", "notebook-access-hint", choice.hint));
    li.append(btn);
    return li;
  }));
  itemMenuTarget = item;
  showMenu(accessMenu, pos);
}

async function setAccess(item, access) {
  if (accessOf(item) === access) return;
  const done = await run(null, () => call("notebook_set_access", { id: item.id, access }), "属性没改成");
  if (!done) return;
  const choice = ACCESS_CHOICES.find((c) => c.value === access);
  toast(`「${item.title}」已设为${choice.label}：${choice.hint}`);
}

function openMoveMenu(item, pos) {
  const validKeys = new Set(fileGroups().map((g) => g.key));
  const curGroup = itemGroupKey(item, validKeys);
  const rows = fileGroups().map((g) => {
    const li = document.createElement("li");
    const btn = document.createElement("button");
    btn.type = "button";
    btn.dataset.group = g.key;
    btn.textContent = g.key === curGroup ? `✓ ${g.label}` : g.label;
    btn.disabled = g.key === curGroup;
    li.append(btn);
    return li;
  });
  moveMenu.replaceChildren(...rows);
  itemMenuTarget = item;
  showMenu(moveMenu, pos);
}

/** 把一张表或一篇文档另存为文件（后台弹另存为对话框，按选的扩展名定格式） */
async function exportItem(item, button = null) {
  if (!item || item.kind === "schedule") return;
  await run(button, async () => {
    // 正在编辑的内容先存好，导出的才是最新的
    if (item.kind === "doc" && item.id === docName) {
      await finishDoc(true);
      await saveDocView();
    } else if (item.id === sheet.name) {
      if (sheet.tableEl.contains(document.activeElement)) document.activeElement.blur();
      await sheet.lastSave;
    }
    const result = await call("notebook_export", { id: item.id });
    if (result) toast(`已导出「${item.title}」到 ${result.path}`);
  }, "导出失败");
}

function bindItemMenu() {
  bindMenuHide(itemMenu);
  bindMenuHide(moveMenu);
  bindMenuHide(groupMenu);
  bindMenuHide(accessMenu);
  itemMenu.addEventListener("click", (e) => {
    const action = e.target.closest("button")?.dataset.action;
    const rect = itemMenu.getBoundingClientRect();
    itemMenu.hidden = true;
    const item = itemMenuTarget;
    if (!action || !item) return;
    if (action === "rename") renameItem(item);
    else if (action === "move") {
      e.stopPropagation();
      openMoveMenu(item, { clientX: rect.left, clientY: rect.top });
    } else if (action === "access") {
      e.stopPropagation();
      openAccessMenu(item, { clientX: rect.left, clientY: rect.top });
    } else if (action === "archive") archiveItem(item);
    else if (action === "unarchive") unarchiveItem(item);
    else if (action === "history") openHistory(item);
    else if (action === "export") exportItem(item);
    else if (action === "delete") deleteItem(item);
  });
  accessMenu.addEventListener("click", (e) => {
    const access = e.target.closest("button")?.dataset.access;
    accessMenu.hidden = true;
    const item = itemMenuTarget;
    if (!access || !item) return;
    setAccess(item, access);
  });
  moveMenu.addEventListener("click", (e) => {
    const groupKey = e.target.closest("button")?.dataset.group;
    moveMenu.hidden = true;
    const item = itemMenuTarget;
    if (!groupKey || !item) return;
    moveItem(item, groupKey);
  });
  groupMenu.addEventListener("click", (e) => {
    const action = e.target.closest("button")?.dataset.action;
    groupMenu.hidden = true;
    const group = groupMenuTarget;
    if (!action || !group) return;
    if (action === "rename") renameGroup(group);
    else if (action === "delete") deleteGroup(group);
  });
  const exportButton = $("#notebook-export");
  exportButton.addEventListener("click", () => exportItem(itemOf(current), exportButton));
}

function updateStatusText() {
  const status = $("#table-status");
  const item = itemOf(current);
  if (!item) status.textContent = "";
  else if (item.kind === "doc") status.textContent = docEdit.hidden ? "· 直接编辑，右键看源码" : "· 源码编辑中，Ctrl+Enter 完成";
  else if (item.kind === "schedule") status.textContent = scheduleTasks ? `· ${scheduleTasks.filter((t) => t.status === "pending").length} 个等待中` : "";
  else if (item.kind === "memory") status.textContent = memories ? `· ${memories.length} 条` : "";
  else if (item.kind === "folders") status.textContent = `· ${folderEntries().length} 个目录`;
  else if (item.kind === "hub") status.textContent = "· Hub：分页右上角的 ↗ 拉回原位";
  else if (item.kind === "plan") status.textContent = sheet.data.ready ? "· 点状态切换" : "· 加载中…";
  else status.textContent = !sheet.data.ready ? "· 加载中…" : syncStatusText();
}

// ---------------------------------------------------------------- VisuHive 账号（跨设备同步）

let account = null;   // visuhive_status() 的结果；null = visuhive_account 扩展没加载
const accountButton = $("#notebook-account");
const accountMenu = $("#notebook-account-menu");
const loginDialog = $("#notebook-login-dialog");
const loginForm = loginDialog.querySelector("form");

function syncStatusText() {
  if (!account?.signedIn) return "· 仅本地";
  const state = account.sync?.state;
  if (state === "syncing") return "· 同步中…";
  if (state === "offline") return "· 暂时连不上 VisuHive，改动先存在本机";
  if (state === "error") return "· 同步出错，点右上角账号名看看";
  return "· 已同步到 VisuHive";
}

function renderAccount() {
  accountButton.hidden = !account;
  if (!account) return;
  if (!account.signedIn) {
    accountButton.textContent = "登录";
    accountButton.dataset.state = "signed-out";
    accountButton.title = account.reason || "登录 VisuHive 账号，在几台电脑之间同步记事本";
  } else {
    const sync = account.sync || {};
    accountButton.textContent = account.account.name;
    accountButton.dataset.state = sync.state || "idle";
    accountButton.title = ["offline", "error"].includes(sync.state) ? `同步没成功：${sync.error}`
      : sync.lastSyncAt ? `已同步到 VisuHive（${sync.lastSyncAt.replace("T", " ")}）` : "已登录 VisuHive";
  }
  updateStatusText();
}

function setLoginError(text) {
  const box = loginForm.querySelector(".notebook-login-error");
  box.textContent = text;
  box.hidden = !text;
}

function openLogin() {
  loginForm.reset();
  setLoginError(account?.reason || "");
  loginDialog.showModal();
  loginForm.elements.name.focus();
}

function bindAccount() {
  accountButton.addEventListener("click", (e) => {
    e.stopPropagation();
    if (!account?.signedIn) return openLogin();
    const rect = accountButton.getBoundingClientRect();
    showMenu(accountMenu, { clientX: rect.left, clientY: rect.bottom + 4 });
  });
  bindMenuHide(accountMenu);
  accountMenu.addEventListener("click", async (e) => {
    const action = e.target.closest("button")?.dataset.action;
    accountMenu.hidden = true;
    if (action === "sync") {
      const next = await run(null, () => call("visuhive_sync"), "同步没成功");
      if (next) { account = next; renderAccount(); toast("记事本已同步"); }
    } else if (action === "logout") {
      const ok = await confirmText({
        title: "退出 VisuHive 账号",
        text: "退出后记事本只存在这台电脑上，内容不会删。要再同步，重新登录就行。",
        okLabel: "退出",
      });
      if (ok) {
        const next = await run(null, () => call("visuhive_logout"), "退出没成功");
        if (next) { account = next; renderAccount(); }
      }
    }
  });
  loginForm.addEventListener("submit", async (e) => {
    e.preventDefault();
    const submit = loginForm.querySelector('button[type="submit"]');
    submit.disabled = true;
    setLoginError("");
    try {
      account = await call("visuhive_login", { name: loginForm.elements.name.value, password: loginForm.elements.password.value });
      loginForm.elements.password.value = "";
      loginDialog.close();
      renderAccount();
      toast(`已登录 ${account.account.name}，正在同步记事本`);
    } catch (err) {
      setLoginError(err.message);
    } finally {
      submit.disabled = false;
    }
  });
  on("visuhive_account", (next) => {
    account = next;
    renderAccount();
    // 退出登录了：历史版本在 VisuHive 上，开着的对话框也关掉
    if (!account?.signedIn && historyDialog.open) historyDialog.close();
  });
}

// ---------------------------------------------------------------- 历史版本（VisuHive 上每一项留着的各版）

const historyDialog = $("#notebook-history-dialog");
const historyList = historyDialog.querySelector(".notebook-history-list");
const historyPreview = historyDialog.querySelector(".notebook-history-preview");
const historyRestore = historyDialog.querySelector("[data-history-restore]");
let historyItem = null;      // 正在看哪一项的历史
let historyVersions = [];    // visuhive_versions 的结果，新的在前
let historySelected = null;  // 选中的版本号
let historyToken = 0;        // 换了一项 / 换了一版，之前没回来的请求作废

function historyNote(text) {
  return element("p", "notebook-history-empty", text);
}

async function openHistory(item) {
  if (!item || !account?.signedIn) return;
  const token = ++historyToken;
  historyItem = item;
  historyVersions = [];
  historySelected = null;
  historyDialog.querySelector(".notebook-history-name").textContent = `「${item.title}」`;
  historyList.replaceChildren(historyNote("正在读取…"));
  historyPreview.replaceChildren();
  historyRestore.disabled = true;
  if (!historyDialog.open) historyDialog.showModal();
  try {
    const result = await call("visuhive_versions", { key: item.id });
    if (token !== historyToken) return;
    historyVersions = Array.isArray(result?.versions) ? result.versions : [];
    renderHistoryList();
    if (historyVersions.length) await selectHistoryVersion(historyVersions[0].version);
    else historyPreview.replaceChildren(historyNote("VisuHive 上还没有这一项的历史版本。改动同步上去以后，这里会一版一版列出来。"));
  } catch (err) {
    if (token === historyToken) historyList.replaceChildren(historyNote(err.message));
  }
}

function renderHistoryList() {
  historyList.replaceChildren(...historyVersions.map((v, index) => {
    const b = element("button", "side-item notebook-history-version");
    b.type = "button";
    b.dataset.version = v.version;
    b.setAttribute("role", "option");
    const time = element("span", "notebook-history-time", v.time || `第 ${v.version} 版`);
    if (index === 0) time.append(element("span", "notebook-history-current", "当前"));
    const who = element("span", "notebook-history-who", v.deleted ? `${v.who} · 删除` : v.who);
    const summaryText = typeof v.summary === "string" ? v.summary.trim() : "";
    b.title = `第 ${v.version} 版 · ${v.who}${summaryText ? ` · ${summaryText}` : ""}${v.deleted ? " · 这一版是删除记录" : ""}`;
    b.append(time, who);
    if (summaryText) b.append(element("span", "notebook-history-summary", summaryText));
    b.addEventListener("click", () => selectHistoryVersion(v.version));
    return b;
  }));
}

async function selectHistoryVersion(version) {
  const token = ++historyToken;
  historySelected = version;
  for (const b of historyList.querySelectorAll(".notebook-history-version")) {
    const on = Number(b.dataset.version) === version;
    b.classList.toggle("is-active", on);
    b.setAttribute("aria-selected", String(on));
  }
  historyRestore.disabled = true;
  historyPreview.replaceChildren(historyNote("正在读取这一版…"));
  try {
    const data = await call("visuhive_version", { key: historyItem.id, version });
    if (token !== historyToken) return;
    renderHistoryPreview(data);
    // 最新的那版就是现在的内容，恢复它没有意义；删除记录没有内容可恢复
    historyRestore.disabled = version === historyVersions[0]?.version || data.kind === "deleted";
  } catch (err) {
    if (token === historyToken) historyPreview.replaceChildren(historyNote(err.message));
  }
}

function renderHistoryPreview(data) {
  if (data.kind === "deleted") {
    historyPreview.replaceChildren(historyNote("这一版是删除记录：那时这一项被删掉了，没有内容。"));
  } else if (data.kind === "doc") {
    if (!String(data.text || "").trim()) return historyPreview.replaceChildren(historyNote("这一版是空的。"));
    const body = element("div", "md");
    body.innerHTML = renderMarkdown(String(data.text));   // markdown.js 先整体转义 HTML，内容里的标签按文字显示
    historyPreview.replaceChildren(body);
  } else if (data.kind === "table") {
    const tableEl = document.createElement("table");
    const head = tableEl.createTHead().insertRow();
    const cols = data.cols || [];
    cols.forEach((c, i) => head.append(element("th", "", c || `列${i + 1}`)));
    const body = tableEl.createTBody();
    for (const row of data.rows || []) {
      const tr = body.insertRow();
      cols.forEach((_, i) => tr.append(element("td", "", row[i] ?? "")));
    }
    const wrap = element("div", "md");
    const scroller = element("div", "md-table");
    scroller.append(tableEl);
    wrap.append(scroller);
    if (!(data.rows || []).length) wrap.append(historyNote("（这一版没有数据行）"));
    historyPreview.replaceChildren(wrap);
  } else {
    historyPreview.replaceChildren(element("pre", "notebook-history-raw", data.text || ""));
  }
}

async function restoreHistory() {
  const item = historyItem;
  const v = historyVersions.find((entry) => entry.version === historySelected);
  if (!item || !v) return;
  const ok = await confirmText({
    title: "恢复到这一版",
    text: `把「${item.title}」恢复成 ${v.time}（${v.who}）的那一版？现在的内容会留在历史里，之后还能再恢复回来。`,
    okLabel: "恢复",
  });
  if (!ok) return;
  const result = await run(historyRestore, () => call("visuhive_restore", { key: item.id, version: v.version }), "恢复没成功");
  if (!result) return;
  historyDialog.close();
  toast(`「${item.title}」已恢复到 ${v.time} 的那一版，正在同步到 VisuHive`);
}

function bindHistory() {
  historyRestore.addEventListener("click", restoreHistory);
  historyDialog.addEventListener("close", () => {
    historyToken++;
    historyItem = null;
  });
}

function select(id, save = true) {
  const item = itemOf(id) || items.find((i) => !isArchived(i)) || items[0] || GROUPS.find((group) => group.key === "schedule").items[0];
  const previous = itemOf(current);
  // MCP/SSE 切页不一定会像鼠标点击那样先触发编辑区 focusout；隐藏视图前显式提交当前编辑。
  if (previous?.id !== item.id && previous?.kind === "doc") {
    if (docEdit.hidden) void saveDocView();
    else void finishDoc(true);
  } else if (previous?.id !== item.id && ["sheet", "plan"].includes(previous?.kind)
             && sheet.tableEl.contains(document.activeElement)) {
    document.activeElement.blur();
  }
  current = item.id;
  panel.dataset.current = item.id;
  panel.dataset.currentKind = item.kind;
  $("#notebook-export").hidden = ["schedule", "memory", "folders", "hub"].includes(item.kind);
  const view = item.kind === "doc" ? "doc" : ["schedule", "memory", "folders", "hub"].includes(item.kind) ? item.kind : "sheet";
  for (const wrap of panel.querySelectorAll(".notebook-main > .table-wrap")) wrap.hidden = wrap.dataset.view !== view;
  for (const b of side.querySelectorAll(".side-item")) b.classList.toggle("is-active", b.dataset.item === item.id);
  // 内容区显示 Hub 里的哪个分页（null = 记事本自己的内容）；位置由宿主按内容区摆放
  if (item.kind === "hub" || previous?.kind === "hub") {
    document.dispatchEvent(new CustomEvent("winauto-hub-show", { detail: { id: item.kind === "hub" ? item.widgetId : null } }));
  }
  if (item.kind === "hub") {
    updateStatusText();
    return;   // Hub 里的分页是临时的，不记成记事本的当前页
  }
  lastOwnItem = item.id;
  if (view === "sheet") sheet.setSource(item.id, item.kind === "plan");
  else if (view === "doc") setDocSource(item.id);
  else if (view === "schedule") loadSchedule();
  else if (view === "memory") {
    memoryTable.closest(".table-scroll").scrollLeft = 0;
    loadMemories();
  } else {
    folderTable.closest(".agent-folder-table-scroll").scrollLeft = 0;
    renderAgentFolders();
  }
  updateStatusText();
  if (save) call("ui_settings_set", { notebook_view: item.id }).catch(() => {});
}

// ---------------------------------------------------------------- Hub

function bindHub() {
  // 宿主 layout.js 在分页发送 / 拉回时从分页上冒泡出这两个事件
  document.addEventListener("winauto-hub-enter", (event) => {
    const { id, label } = event.detail || {};
    if (!id) return;
    const hubId = `hub:${id}`;
    if (!hubItems.some((item) => item.id === hubId)) hubItems.push({ id: hubId, widgetId: id, kind: "hub", title: label || id });
    renderSide();
    reveal(hubId);
    select(hubId, false);
  });
  document.addEventListener("winauto-hub-return", (event) => {
    const hubId = `hub:${event.detail?.id}`;
    const index = hubItems.findIndex((item) => item.id === hubId);
    if (index < 0) return;
    hubItems.splice(index, 1);
    renderSide();
    if (current === hubId) select(lastOwnItem || items[0]?.id || SCHEDULE_VIEW, false);
  });
  // Ghost 上的「跳转到 Hub」：侧栏跟着选中
  document.addEventListener("winauto-hub-select", (event) => {
    const hubId = `hub:${event.detail?.id}`;
    if (!itemOf(hubId)) return;
    reveal(hubId);
    select(hubId, false);
  });
}

// ---------------------------------------------------------------- 入口

export async function init() {
  bindRowMenu();
  bindItemMenu();
  bindAccount();
  bindHistory();
  $("#notebook-fit-height")?.addEventListener("click", fitNotebookHeight);
  panel.addEventListener("winauto-widget-fit-height", (event) => {
    if (event.detail?.capped) toast("内容超过一屏，已适应到屏幕可用高度；其余内容可在分页内滚动");
  });
  sheet.init();
  initDoc();
  initSchedule();
  initMemories();
  initAgentFolders();
  on("notebook_view", ({ id }) => {
    if (!itemOf(id)) return;
    reveal(id);
    select(id, false);
  });
  on("notebook_scroll", ({ id, kind, line, row } = {}) => {
    if (!id || !itemOf(id)) return;
    reveal(id);
    if (layout.isFolded?.("panel:table")) layout.setFolded("panel:table", false);
    const targetLine = Number(line ?? row ?? 1);
    if (kind === "doc") {
      pendingDocAction = { doc: id, type: "scroll", line: targetLine };
      if (current !== id) select(id, false);
      else applyDocAction();
    } else {
      sheet.applyUiScroll(id, Math.max(0, targetLine - 1));
      if (current !== id) select(id, false);
    }
  });
  on("notebook_select", (data = {}) => {
    const { id, kind } = data;
    if (!id || !itemOf(id)) return;
    reveal(id);
    if (layout.isFolded?.("panel:table")) layout.setFolded("panel:table", false);
    if (kind === "doc") {
      pendingDocAction = {
        doc: id,
        type: "select",
        startLine: Number(data.start_line ?? data.line ?? 1),
        endLine: Number(data.end_line ?? data.start_line ?? data.line ?? 1),
        text: data.text || "",
        matchText: data.match_text || "",
      };
      if (current !== id) select(id, false);
      else applyDocAction();
    } else {
      const startRow = Math.max(0, Number(data.start_row ?? data.row ?? 1) - 1);
      const endRow = Math.max(startRow, Number(data.end_row ?? data.row ?? 1) - 1);
      const col = data.col !== undefined && data.col !== null ? Number(data.col) : null;
      sheet.applyUiSelect(id, startRow, endRow, col);
      if (current !== id) select(id, false);
    }
  });
  bindHub();
  on("notebook", (data) => {
    items = data.items;
    if (Array.isArray(data.groups)) groups = data.groups;
    renderSide();
    if (!itemOf(current)) select(items[0]?.id || SCHEDULE_VIEW);
    else if (!["schedule", "memory", "folders"].includes(itemOf(current).kind)) updateStatusText();
  });
  const [settings, data, accountState] = await Promise.all([
    call("ui_settings_get").catch(() => ({})),
    call("notebook_items").catch(() => ({ items: [] })),
    call("visuhive_status").catch(() => null),
  ]);
  account = accountState;
  renderAccount();
  items = data.items;
  if (Array.isArray(data.groups)) groups = data.groups;
  // 启动时照原样恢复折叠，不因为上次选中的项在折叠组里就展开
  for (const key of Array.isArray(settings.notebook_collapsed) ? settings.notebook_collapsed : []) collapsed.add(key);
  renderSide();
  select(settings.notebook_view, false);
}
