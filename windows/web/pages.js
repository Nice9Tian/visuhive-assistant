// 分页里的内容：
//   - 卡片：扩展按分类生成的分组 + 用户新建的空白分页（设置里新建、双击名字改标题、删除）
//   - 按钮排版：按住按钮拖一小段进入拖动，可以换位置、拖到别的分页；钉住时锁定
//   - 快捷方式：把文件拖进分页，后台在 shortcuts\ 里建 .lnk，分页里出现带图标的按钮；右键重命名、删除
// 这些都存在后台 ui.json：pages、titles、buttons、shortcuts（格式见 backend/ui.py）

import { call } from "./api.js";
import { $, promptText, run, toast } from "./ui.js";
import * as layout from "./layout.js";
import { AI_IMMERSIVE_PRESET, HOME_PRESET_ID, HOME_PRESET_LABEL } from "./layout_presets.js";

const DRAG_START = 6;       // 按住按钮移动超过这么多像素才算拖动，不影响普通点击
let settings = null;
let locked = () => false;

/** 按钮 key：扩展按钮 ext:<扩展id>:<按钮key>，快捷方式 shortcut:<id> */
export const extButtonKey = (spec) => `ext:${spec.ext}:${spec.key}`;

export function configure({ uiSettings, isLocked }) {
  settings = uiSettings;
  locked = isLocked;
}

function save(changes, what) {
  Object.assign(settings, changes);
  return call("ui_settings_set", changes).catch((e) => toast(`${what}没保存：${e.message}`));
}

// ---------------------------------------------------------------- 卡片

export function makeCard(id, title) {
  const card = document.createElement("div");
  card.className = "group";
  card.dataset.widgetId = id;
  card.dataset.widgetLabel = title;
  const h2 = document.createElement("h2");
  h2.textContent = title;
  const row = document.createElement("div");
  row.className = "btns";
  card.append(h2, row);
  return card;
}

/** 在扩展分组渲染完之后调用：补上空白分页、快捷方式按钮，按保存的排版把按钮放回各自分页 */
export function populate(root) {
  for (const page of settings.pages) root.append(makeCard(page.id, page.title));
  for (const item of settings.shortcuts) {
    const btn = makeShortcutButton(item);
    // 先放进第一个分页，下面按 buttons 放到它真正所在的分页
    root.querySelector(".group .btns")?.append(btn);
  }
  for (const [widgetId, keys] of Object.entries(settings.buttons)) {
    const row = root.querySelector(`[data-widget-id="${CSS.escape(widgetId)}"] .btns`);
    if (!row) continue;
    for (const key of keys) {
      const btn = root.querySelector(`[data-button-key="${CSS.escape(key)}"]`);
      if (btn) row.append(btn);
    }
  }
}

/** 标题：分页 h2 的文字（表格面板的 h2 里还有状态标签，只换第一段文字） */
export function applyTitles() {
  for (const [id, title] of Object.entries(settings.titles)) setCardTitle(id, title);
}

function setCardTitle(id, title) {
  const el = document.querySelector(`[data-widget-id="${CSS.escape(id)}"]`);
  const h2 = el?.querySelector("h2");
  if (!h2) return;
  const text = [...h2.childNodes].find((n) => n.nodeType === Node.TEXT_NODE);
  if (text) text.textContent = h2.children.length ? `${title} ` : title;
  else h2.prepend(document.createTextNode(`${title} `));
  el.dataset.widgetLabel = title;
  layout.setLabel(id, title);
}

// ---------------------------------------------------------------- 快捷方式

function makeShortcutButton(item) {
  const btn = document.createElement("button");
  btn.className = "shortcut";
  btn.dataset.buttonKey = `shortcut:${item.id}`;
  btn.dataset.shortcut = item.id;
  btn.title = item.target;
  const icon = document.createElement("img");
  icon.alt = "";
  icon.src = `/shortcut/icon?id=${encodeURIComponent(item.id)}`;
  icon.onerror = () => icon.replaceWith(Object.assign(document.createElement("span"), { className: "shortcut-letter", textContent: item.label.slice(0, 1) }));
  const label = document.createElement("span");
  label.className = "shortcut-label";
  label.textContent = item.label;
  btn.append(icon, label);
  btn.addEventListener("click", () => run(btn, () => call("shortcut_open", { id: item.id }), "打开快捷方式"));
  return btn;
}

export function setupShortcutMenu() {
  const menu = $("#shortcut-menu");
  let current = null;
  const hide = () => (menu.hidden = true);
  document.addEventListener("contextmenu", (e) => {
    const btn = e.target.closest("button[data-shortcut]");
    if (!btn) return;
    current = btn;
    menu.hidden = false;
    const r = menu.getBoundingClientRect();
    menu.style.left = `${Math.min(e.clientX, innerWidth - r.width - 4)}px`;
    menu.style.top = `${Math.min(e.clientY, innerHeight - r.height - 4)}px`;
  });
  document.addEventListener("pointerdown", (e) => { if (!menu.contains(e.target)) hide(); });
  window.addEventListener("blur", hide);
  menu.addEventListener("click", (e) => {
    const action = e.target.closest("button")?.dataset.action;
    const btn = current;
    hide();
    if (!action || !btn) return;
    const id = btn.dataset.shortcut;
    const item = settings.shortcuts.find((s) => s.id === id);
    run(null, async () => {
      if (action === "rename") {
        const label = await promptText({ title: "重命名快捷方式", label: "名字", value: item?.label || "" });
        if (!label) return;
        await call("shortcut_rename", { id, label });
        if (item) item.label = label;
        btn.querySelector(".shortcut-label").textContent = label;
      } else if (action === "locate") {
        await call("open_path", { path: item?.target?.replace(/[\\/][^\\/]*$/, "") || "" });
      } else if (action === "delete") {
        await call("shortcut_delete", { id });
        settings.shortcuts = settings.shortcuts.filter((s) => s.id !== id);
        btn.remove();
        saveButtons();
      }
    }, "快捷方式");
  });
}

/** 文件拖进窗口：壳（Tauri）截获系统拖放给出文件路径，落在哪个分页就建到哪；落在分页外就放进「快捷方式」分页 */
export async function setupFileDrop(getScale) {
  const webview = window.__TAURI__?.webview?.getCurrentWebview();
  if (!webview) return;
  let target = null;
  // 拖到带 data-file-drop 的区域（如 AI 对话输入框）：交给那个区域处理（winauto-file-drop 事件），不建快捷方式
  const cardAt = (pos) => {
    if (!pos) return null;
    const s = getScale();
    const el = document.elementFromPoint(pos.x / s, pos.y / s);
    // 贴住窗口的分页（data-no-drop）不收文件
    return el?.closest("[data-file-drop]") || el?.closest(".group[data-widget-id]:not([data-no-drop])") || null;
  };
  const mark = (card) => {
    if (target === card) return;
    target?.classList.remove("drop-target");
    target = card;
    target?.classList.add("drop-target");
  };
  await webview.onDragDropEvent(async (event) => {
    const p = event.payload;
    if (p.type === "enter" || p.type === "over") {
      mark(cardAt(p.position));
      return;
    }
    if (p.type === "leave") {
      mark(null);
      return;
    }
    if (p.type !== "drop") return;
    const zone = cardAt(p.position);
    mark(null);
    if (zone?.matches("[data-file-drop]")) {
      zone.dispatchEvent(new CustomEvent("winauto-file-drop", { detail: { paths: p.paths || [] } }));
      return;
    }
    const card = zone || ensurePage("快捷方式");
    // 「快捷方式」分页之前被关掉了的话，重新显示出来
    if (layout.listWidgets().some((w) => w.id === card.dataset.widgetId && !w.visible)) {
      layout.setVisible(card.dataset.widgetId, true);
    }
    await run(null, async () => {
      for (const path of p.paths || []) {
        const item = await call("shortcut_create", { path, page: card.dataset.widgetId });
        settings.shortcuts.push(item);
        card.querySelector(".btns").append(makeShortcutButton(item));
      }
      saveButtons();
    }, "建立快捷方式");
  });
}

// ---------------------------------------------------------------- 按钮拖动排版

function saveButtons() {
  const buttons = {};
  for (const card of document.querySelectorAll(".group[data-widget-id]")) {
    buttons[card.dataset.widgetId] = [...card.querySelectorAll(".btns > [data-button-key]")].map((b) => b.dataset.buttonKey);
  }
  save({ buttons }, "按钮排版");
}

export function setupButtonDrag() {
  let pending = null;       // { btn, x, y, pointerId }
  let drag = null;          // { btn, ghost, dx, dy }

  document.addEventListener("pointerdown", (e) => {
    const btn = e.target.closest(".group .btns > button[data-button-key]");
    if (!btn || e.button !== 0 || locked()) return;
    pending = { btn, x: e.clientX, y: e.clientY, pointerId: e.pointerId };
  });

  document.addEventListener("pointermove", (e) => {
    if (drag) {
      moveDrag(e);
      return;
    }
    if (!pending || e.pointerId !== pending.pointerId) return;
    if (Math.hypot(e.clientX - pending.x, e.clientY - pending.y) < DRAG_START) return;
    const { btn } = pending;
    pending = null;
    const r = btn.getBoundingClientRect();
    const ghost = btn.cloneNode(true);
    ghost.classList.add("btn-ghost");
    Object.assign(ghost.style, { width: `${r.width}px`, height: `${r.height}px`, left: `${r.left}px`, top: `${r.top}px` });
    document.body.append(ghost);
    btn.classList.add("btn-drag-source");
    document.documentElement.setPointerCapture?.(e.pointerId);
    drag = { btn, ghost, dx: e.clientX - r.left, dy: e.clientY - r.top };
    moveDrag(e);
  });

  const finish = () => {
    pending = null;
    if (!drag) return;
    const { btn, ghost } = drag;
    drag = null;
    ghost.remove();
    btn.classList.remove("btn-drag-source");
    document.querySelectorAll(".btns.drop-row").forEach((r) => r.classList.remove("drop-row"));
    // 拖完松手时会冒一个 click，别让它触发按钮
    const swallow = (ev) => { ev.stopPropagation(); ev.preventDefault(); };
    btn.addEventListener("click", swallow, { capture: true, once: true });
    setTimeout(() => btn.removeEventListener("click", swallow, { capture: true }), 0);
    saveButtons();
  };
  document.addEventListener("pointerup", finish);
  document.addEventListener("pointercancel", finish);

  function moveDrag(e) {
    const { btn, ghost, dx, dy } = drag;
    ghost.style.left = `${e.clientX - dx}px`;
    ghost.style.top = `${e.clientY - dy}px`;
    const row = document.elementFromPoint(e.clientX, e.clientY)?.closest(".group")?.querySelector(".btns");
    document.querySelectorAll(".btns.drop-row").forEach((r) => r !== row && r.classList.remove("drop-row"));
    if (!row) return;
    row.classList.add("drop-row");
    // 按阅读顺序找第一个「在指针之后」的按钮，插到它前面
    const before = [...row.children].find((c) => {
      if (c === btn) return false;
      const r = c.getBoundingClientRect();
      if (e.clientY < r.top) return true;
      return e.clientY <= r.bottom && e.clientX < r.left + r.width / 2;
    });
    if (before) {
      if (before !== btn.nextElementSibling) row.insertBefore(btn, before);
    } else if (row.lastElementChild !== btn) {
      row.append(btn);
    }
  }
}

// ---------------------------------------------------------------- 设置里的分页列表

function ensurePage(title) {
  const existing = settings.pages.find((p) => p.title === title);
  if (existing) return document.querySelector(`[data-widget-id="${CSS.escape(existing.id)}"]`);
  return createPage(title);
}

function createPage(title = "新分页") {
  const id = `page:${Math.random().toString(36).slice(2, 10)}`;
  save({ pages: [...settings.pages, { id, title }] }, "新分页");
  const card = makeCard(id, title);
  $("#groups").append(card);
  layout.addWidget({ id, label: title, el: card });
  return card;
}

function deletePage(id) {
  const card = document.querySelector(`[data-widget-id="${CSS.escape(id)}"]`);
  const shortcuts = [...(card?.querySelectorAll("[data-shortcut]") || [])];
  const others = [...(card?.querySelectorAll(".btns > [data-button-key]:not([data-shortcut])") || [])];
  if (shortcuts.length && !confirm(`分页里有 ${shortcuts.length} 个快捷方式，删除分页会一起删掉。继续吗？`)) return false;
  return run(null, async () => {
    for (const s of shortcuts) {
      await call("shortcut_delete", { id: s.dataset.shortcut });
      settings.shortcuts = settings.shortcuts.filter((x) => x.id !== s.dataset.shortcut);
    }
    // 扩展按钮不能丢：挪回第一个扩展分组
    const home = document.querySelector('.group[data-widget-id^="group:"] .btns');
    for (const b of others) home?.append(b);
    const titles = { ...settings.titles };
    delete titles[id];
    await save({ pages: settings.pages.filter((p) => p.id !== id), titles }, "删除分页");
    layout.removeWidget(id);
    saveButtons();
    return true;
  }, "删除分页");
}

function renameWidget(id, title) {
  title = title.trim();
  if (!title) return;
  // 分页自己管名字的（比如时钟的名称和时区）：扩展在分页上监听 winauto-widget-rename 并 preventDefault，宿主就不另记标题
  const card = document.querySelector(`[data-widget-id="${CSS.escape(id)}"]`);
  const event = new CustomEvent("winauto-widget-rename", { detail: { id, title }, cancelable: true });
  if (card && !card.dispatchEvent(event)) return;
  if (id.startsWith("page:")) {
    save({ pages: settings.pages.map((p) => (p.id === id ? { ...p, title } : p)) }, "标题");
  } else {
    save({ titles: { ...settings.titles, [id]: title } }, "标题");
  }
  setCardTitle(id, title);
}

export function renderSettingsList() {
  const box = $("#settings-widgets");
  box.replaceChildren(...layout.listWidgets().map((w) => {
    const rowEl = document.createElement("div");
    rowEl.className = "check";
    const input = document.createElement("input");
    input.type = "checkbox";
    input.checked = w.visible;
    input.title = "显示这个分页";
    input.addEventListener("change", () => layout.setVisible(w.id, input.checked));
    const name = document.createElement("span");
    name.className = "check-name";
    name.textContent = w.label;
    name.title = "双击改标题";
    name.addEventListener("dblclick", () => {
      const edit = document.createElement("input");
      edit.className = "check-edit";
      edit.value = w.label;
      name.replaceWith(edit);
      edit.focus();
      edit.select();
      let done = false;
      const commit = (ok) => {
        if (done) return;
        done = true;
        if (ok) renameWidget(w.id, edit.value);
        renderSettingsList();
      };
      edit.addEventListener("keydown", (e) => {
        if (e.key === "Enter") commit(true);
        if (e.key === "Escape") { e.preventDefault(); commit(false); }
      });
      edit.addEventListener("blur", () => commit(true));
    });
    rowEl.append(input, name);
    if (w.custom) {
      const del = document.createElement("button");
      del.type = "button";
      del.className = "check-delete";
      del.textContent = "删除";
      del.addEventListener("click", async () => {
        if (await deletePage(w.id)) renderSettingsList();
      });
      rowEl.append(del);
    }
    return rowEl;
  }));
}

export function setupNewPageButton() {
  $("#new-page").addEventListener("click", () => {
    createPage();
    renderSettingsList();
    // 新分页的名字直接进入编辑
    const names = document.querySelectorAll("#settings-widgets .check-name");
    names[names.length - 1]?.dispatchEvent(new MouseEvent("dblclick", { bubbles: true }));
  });
  setupPresetButtons();
}

// ---------------------------------------------------------------- 顶栏排版预设与设置项

let editingPresetId = null;

export function renderTopbarPresets() {
  const bar = $("#topbar-presets");
  if (!bar) return;
  const active = layout.getActivePreset();
  const presets = layout.listPresets();
  const entries = [
    { id: HOME_PRESET_ID, name: HOME_PRESET_LABEL },
    ...presets,
  ];
  bar.replaceChildren(...entries.map((entry) => {
    const btn = document.createElement("button");
    btn.type = "button";
    btn.dataset.preset = entry.id;
    btn.textContent = entry.name;
    const isCurrent = entry.id === active;
    btn.classList.toggle("is-active", isCurrent);
    btn.setAttribute("aria-pressed", String(isCurrent));
    btn.addEventListener("click", () => {
      layout.activatePreset(entry.id);
      renderTopbarPresets();
    });
    return btn;
  }));
}

function startInlineRename(nameEl, initialValue, onCommit, onDone) {
  const edit = document.createElement("input");
  edit.className = "check-edit";
  edit.value = initialValue;
  nameEl.replaceWith(edit);
  edit.focus();
  edit.select();
  let done = false;
  const commit = (ok) => {
    if (done) return;
    done = true;
    const val = edit.value.trim();
    if (ok && val) onCommit(val);
    onDone();
  };
  edit.addEventListener("keydown", (e) => {
    if (e.key === "Enter") commit(true);
    if (e.key === "Escape") { e.preventDefault(); commit(false); }
  });
  edit.addEventListener("blur", () => commit(true));
}

function renderPresetEditor() {
  const box = $("#preset-editor");
  if (!box) return;
  const preset = editingPresetId ? layout.listPresets().find((p) => p.id === editingPresetId) : null;
  if (!preset) {
    editingPresetId = null;
    box.hidden = true;
    box.replaceChildren();
    return;
  }
  box.hidden = false;
  const head = document.createElement("div");
  head.className = "preset-editor-head";
  const title = document.createElement("span");
  title.textContent = `配置「${preset.name}」的分页显示与尺寸`;
  const closeBtn = document.createElement("button");
  closeBtn.type = "button";
  closeBtn.className = "check-action";
  closeBtn.textContent = "收起";
  closeBtn.addEventListener("click", () => {
    editingPresetId = null;
    renderPresetsSettings();
  });
  head.append(title, closeBtn);

  const widgets = layout.listWidgets();
  const itemByWidget = new Map(preset.items.map((item) => [item.id, item]));
  const commitItem = (widgetId, patch) => {
    const currentPresets = layout.listPresets();
    const target = currentPresets.find((p) => p.id === preset.id);
    if (!target) return;
    const map = new Map(target.items.map((it) => [it.id, { ...it }]));
    for (const w of widgets) {
      if (!map.has(w.id)) {
        map.set(w.id, {
          id: w.id,
          visible: !target.hideOthers,
          fill: false,
          w: w.rect?.w || 300,
          h: w.rect?.h || 180,
        });
      }
    }
    const prev = map.get(widgetId) || { id: widgetId, visible: true, fill: false, w: 300, h: 180 };
    map.set(widgetId, { ...prev, ...patch, id: widgetId });
    layout.updatePreset(preset.id, { hideOthers: true, items: [...map.values()] });
    renderPresetsSettings();
  };

  const rows = widgets.map((w) => {
    const existing = itemByWidget.get(w.id);
    const visible = existing ? existing.visible !== false : !preset.hideOthers;
    const fill = Boolean(existing?.fill);
    const widthVal = existing?.w || w.rect?.w || 300;
    const heightVal = existing?.h || w.rect?.h || 180;

    const row = document.createElement("div");
    row.className = "preset-item-row";
    row.dataset.presetWidget = w.id;

    const check = document.createElement("input");
    check.type = "checkbox";
    check.checked = visible;
    check.title = "在该预设中显示此分页";
    check.addEventListener("change", () => commitItem(w.id, { visible: check.checked }));

    const label = document.createElement("span");
    label.className = "check-name";
    label.textContent = w.label;

    const fillBtn = document.createElement("button");
    fillBtn.type = "button";
    fillBtn.className = "check-action";
    fillBtn.textContent = "占满";
    fillBtn.classList.toggle("is-active", fill);
    fillBtn.setAttribute("aria-pressed", String(fill));
    fillBtn.disabled = !visible;
    fillBtn.addEventListener("click", () => commitItem(w.id, { visible: true, fill: !fill, w: widthVal, h: heightVal }));

    row.append(check, label, fillBtn);

    if (visible && !fill) {
      const sizeWrap = document.createElement("span");
      sizeWrap.className = "preset-size-inputs";
      const wInput = document.createElement("input");
      wInput.type = "number";
      wInput.className = "num";
      wInput.min = "180";
      wInput.max = "20000";
      wInput.value = String(widthVal);
      wInput.title = "宽度 (px)";
      const sep = document.createElement("span");
      sep.textContent = "×";
      const hInput = document.createElement("input");
      hInput.type = "number";
      hInput.className = "num";
      hInput.min = "40";
      hInput.max = "20000";
      hInput.value = String(heightVal);
      hInput.title = "高度 (px)";
      const onSizeChange = () => {
        const nw = Math.max(180, Math.round(Number(wInput.value) || widthVal));
        const nh = Math.max(40, Math.round(Number(hInput.value) || heightVal));
        commitItem(w.id, { visible: true, fill: false, w: nw, h: nh });
      };
      wInput.addEventListener("change", onSizeChange);
      hInput.addEventListener("change", onSizeChange);
      sizeWrap.append(wInput, sep, hInput);
      row.append(sizeWrap);
    }
    return row;
  });

  box.replaceChildren(head, ...rows);
}

export function renderPresetsSettings() {
  const box = $("#settings-presets");
  if (!box) return;
  const presets = layout.listPresets();
  const active = layout.getActivePreset();

  const homeRow = document.createElement("div");
  homeRow.className = "check";
  const homeName = document.createElement("span");
  homeName.className = "check-name";
  homeName.textContent = `${HOME_PRESET_LABEL}（默认排版，始终保留）`;
  const homeSwitch = document.createElement("button");
  homeSwitch.type = "button";
  homeSwitch.className = "check-action";
  const isHome = active === HOME_PRESET_ID;
  homeSwitch.textContent = isHome ? "当前" : "切换";
  homeSwitch.classList.toggle("is-active", isHome);
  homeSwitch.setAttribute("aria-pressed", String(isHome));
  homeSwitch.addEventListener("click", () => {
    layout.activatePreset(HOME_PRESET_ID);
    renderSettingsList();
    renderPresetsSettings();
  });
  homeRow.append(homeName, homeSwitch);

  const presetRows = presets.map((p) => {
    const row = document.createElement("div");
    row.className = "check";
    row.dataset.presetId = p.id;

    const name = document.createElement("span");
    name.className = "check-name";
    name.textContent = p.name;
    name.title = "双击改名";
    const triggerRename = () => startInlineRename(
      name,
      p.name,
      (nextName) => layout.updatePreset(p.id, { name: nextName }),
      () => renderPresetsSettings(),
    );
    name.addEventListener("dblclick", triggerRename);

    const useBtn = document.createElement("button");
    useBtn.type = "button";
    useBtn.className = "check-action";
    const isCurrent = active === p.id;
    useBtn.textContent = isCurrent ? "当前" : "切换";
    useBtn.classList.toggle("is-active", isCurrent);
    useBtn.setAttribute("aria-pressed", String(isCurrent));
    useBtn.addEventListener("click", () => {
      layout.activatePreset(p.id);
      renderSettingsList();
      renderPresetsSettings();
    });

    const configBtn = document.createElement("button");
    configBtn.type = "button";
    configBtn.className = "check-action";
    const isEditing = editingPresetId === p.id;
    configBtn.textContent = "配置";
    configBtn.classList.toggle("is-active", isEditing);
    configBtn.setAttribute("aria-pressed", String(isEditing));
    configBtn.addEventListener("click", () => {
      editingPresetId = isEditing ? null : p.id;
      renderPresetsSettings();
    });

    const renameBtn = document.createElement("button");
    renameBtn.type = "button";
    renameBtn.className = "check-action";
    renameBtn.textContent = "改名";
    renameBtn.addEventListener("click", triggerRename);

    const delBtn = document.createElement("button");
    delBtn.type = "button";
    delBtn.className = "check-delete";
    delBtn.textContent = "删除";
    delBtn.addEventListener("click", () => {
      if (editingPresetId === p.id) editingPresetId = null;
      layout.deletePreset(p.id);
      renderSettingsList();
      renderPresetsSettings();
    });

    row.append(name, useBtn, configBtn, renameBtn, delBtn);
    return row;
  });

  box.replaceChildren(homeRow, ...presetRows);

  const exampleBtn = $("#add-example-preset");
  if (exampleBtn) {
    exampleBtn.hidden = presets.some((p) => p.id === AI_IMMERSIVE_PRESET.id);
  }
  renderPresetEditor();
}

export function setupPresetButtons() {
  layout.onPresetChange(() => {
    renderTopbarPresets();
    if ($("#settings-dialog")?.open) {
      renderSettingsList();
      renderPresetsSettings();
    }
  });
  $("#save-current-preset")?.addEventListener("click", () => {
    const nextIdx = layout.listPresets().length + 1;
    const created = layout.saveCurrentAsPreset(`预设 ${nextIdx}`);
    if (!created) return;
    renderPresetsSettings();
    const rowName = document.querySelector(`#settings-presets [data-preset-id="${CSS.escape(created.id)}"] .check-name`);
    rowName?.dispatchEvent(new MouseEvent("dblclick", { bubbles: true }));
  });
  $("#new-preset")?.addEventListener("click", () => {
    const nextIdx = layout.listPresets().length + 1;
    const created = layout.createPreset({ name: `预设 ${nextIdx}` });
    if (!created) return;
    editingPresetId = created.id;
    renderPresetsSettings();
    const rowName = document.querySelector(`#settings-presets [data-preset-id="${CSS.escape(created.id)}"] .check-name`);
    rowName?.dispatchEvent(new MouseEvent("dblclick", { bubbles: true }));
  });
  $("#add-example-preset")?.addEventListener("click", () => {
    layout.addExamplePreset();
    renderPresetsSettings();
  });
}
