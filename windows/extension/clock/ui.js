// 时钟：可以有多个时钟，每个时钟一个分页，各自选时区（本机、中国、日本、美东……）和样式。
// 时钟一用扩展声明的分页（panel:clock），其余时钟从同一份分页片段复制出来，分页 id 是 panel:clock:<id>。
// 宿主排版还没接手（layout.setup 之前）时直接插进页面，由 setup 一起登记；之后新增的走 layout.addWidget。
// 「时钟」按钮打开编辑子窗口（dialog.html）；设置 → 显示分页里每个时钟显示成「名称 · 时区」，双击改名由这里接手保存。
import { call, on } from "/api.js";
import { toast } from "/ui.js";
import * as layout from "/layout.js";
import { zoneIcon, zoneIconCropped, zoneIconBody } from "./icons.js";

export const ZONES = [
  ["", "本机时间"],
  ["Asia/Shanghai", "中国时间"],
  ["Asia/Tokyo", "日本时间"],
  ["Asia/Seoul", "韩国时间"],
  ["Asia/Singapore", "新加坡时间"],
  ["Asia/Kolkata", "印度时间"],
  ["Europe/London", "英国时间"],
  ["Europe/Paris", "欧洲中部时间"],
  ["Europe/Moscow", "莫斯科时间"],
  ["America/New_York", "美东时间"],
  ["America/Chicago", "美中时间"],
  ["America/Denver", "美国山地时间"],
  ["America/Los_Angeles", "美西时间"],
  ["Australia/Sydney", "悉尼时间"],
  ["Pacific/Auckland", "新西兰时间"],
  ["UTC", "协调世界时（UTC）"],
];
const ZONE_LABEL = new Map(ZONES);
const MAX_CLOCKS = 8;
const FIRST_ID = "1";
const NUMERALS = "一二三四五六七八九十";

const zoneLabel = (zone) => ZONE_LABEL.get(zone || "") || zone;
const defaultName = (index) => `时钟${NUMERALS[index] || index + 1}`;
const widgetIdOf = (id) => (id === FIRST_ID ? "panel:clock" : `panel:clock:${id}`);
const labelOf = (cfg) => `${cfg.name} · ${zoneLabel(cfg.zone)}`;
const two = (n) => String(n).padStart(2, "0");
const hostOwns = (widgetId) => layout.listWidgets().some((w) => w.id === widgetId);

let template = null;        // 没动过的分页片段，复制新时钟用
let clocks = [];            // 已保存的时钟设置
const instances = new Map(); // 时钟 id → 实例
let saving = Promise.resolve();
let moduleAbort = null;
let loaded = false;          // 设置读成功过没有
let offSettings = null;      // 取消订阅 clock_settings

function formatsFor(zone) {
  const options = zone ? { timeZone: zone } : {};
  try {
    return {
      ok: true,
      parts: new Intl.DateTimeFormat("en-US", { ...options, hourCycle: "h23", hour: "2-digit", minute: "2-digit", second: "2-digit" }),
      date: new Intl.DateTimeFormat("zh-CN", { ...options, month: "long", day: "numeric", weekday: "long" }),
    };
  } catch {
    // 本机的浏览器不认识这个时区：先按本机时间走，日期行里标出来
    return { ...formatsFor(""), ok: false };
  }
}

/** 数字字号小于这个（px）时，图标不再垫在秒数底下，改放到秒数右边：秒数太小，压在图上看不清 */
const SMALL_DIGITS = 64;

/** 时钟数字从基线到顶的高度占字号的比例（用画布量当前字体的「0123456789」） */
let capCanvas = null;
function digitCap(time) {
  const style = getComputedStyle(time);
  capCanvas ??= document.createElement("canvas").getContext("2d");
  capCanvas.font = `${style.fontWeight} 100px ${style.fontFamily}`;
  const ascent = capCanvas.measureText("0123456789").actualBoundingBoxAscent;
  return ascent > 0 ? Math.round(ascent) / 100 : null;
}

function createClock(panel, initial) {
  const abort = new AbortController();
  const { signal } = abort;
  const digital = panel.querySelector(".clock-digital");
  const analog = panel.querySelector(".clock-analog");
  const time = panel.querySelector(".clock-time");
  const seconds = panel.querySelector(".clock-seconds");
  const date = panel.querySelector(".clock-date");
  const zoneLine = panel.querySelector(".clock-zone");
  const dayLine = panel.querySelector(".clock-day");
  const settings = panel.querySelector(".clock-settings");
  const toggle = panel.querySelector(".clock-settings-toggle");
  const choices = [...panel.querySelectorAll("[data-clock-style]")];
  const hourHand = panel.querySelector(".clock-hour");
  const minuteHand = panel.querySelector(".clock-minute");
  const secondHand = panel.querySelector(".clock-second");
  const face = panel.querySelector(".clock-face");
  const icon = panel.querySelector(".clock-icon");
  const dialIcon = panel.querySelector(".clock-dial-icon");
  const tail = panel.querySelector(".clock-tail");
  const iconToggle = panel.querySelector(".clock-icon-toggle");
  let cfg = initial;
  let drawnIcon = null;
  let formats = formatsFor(cfg.zone);
  let timer;
  let onScreen = true;

  settings.id = `clock-settings-${cfg.id}`;
  toggle.setAttribute("aria-controls", settings.id);
  const ticks = panel.querySelector(".clock-ticks");
  ticks.replaceChildren();
  for (let i = 0; i < 60; i++) {
    const tick = document.createElementNS("http://www.w3.org/2000/svg", "path");
    tick.setAttribute("d", `M100 9V${i % 5 === 0 ? 17 : 12}`);
    tick.setAttribute("transform", `rotate(${i * 6} 100 100)`);
    tick.setAttribute("stroke-width", i % 5 === 0 ? "1.8" : ".8");
    tick.setAttribute("opacity", i % 5 === 0 ? ".9" : ".4");
    ticks.append(tick);
  }

  function render() {
    clearTimeout(timer);
    if (signal.aborted || document.hidden || panel.hidden || !onScreen || !panel.isConnected) return;
    const now = new Date();
    const p = Object.fromEntries(formats.parts.formatToParts(now).map((x) => [x.type, x.value]));
    const h = Number(p.hour) % 24, m = Number(p.minute), s = Number(p.second);
    const label = `${two(h)}:${two(m)}:${two(s)}`;
    const zoneText = cfg.zone ? (formats.ok ? zoneLabel(cfg.zone) : `${zoneLabel(cfg.zone)}（本机不认识，按本机时间）`) : "";
    time.textContent = `${two(h)}:${two(m)}`;
    time.dateTime = label;
    time.setAttribute("aria-label", `${zoneText || "当前时间"} ${label}`);
    seconds.textContent = two(s);
    // 时区和日期分开放：分页矮到放不下日期时只藏日期，时区一直看得见（style.css 的容器查询）
    zoneLine.textContent = zoneText;
    dayLine.textContent = zoneText ? ` · ${formats.date.format(now)}` : formats.date.format(now);
    date.classList.toggle("has-zone", !!zoneText);
    analog.setAttribute("aria-label", `${zoneText || "当前时间"} ${label}`);
    hourHand.setAttribute("transform", `rotate(${(h % 12) * 30 + m / 2 + s / 120} 100 100)`);
    minuteHand.setAttribute("transform", `rotate(${m * 6 + s / 10} 100 100)`);
    secondHand.setAttribute("transform", `rotate(${s * 6} 100 100)`);
    timer = setTimeout(render, 1000 - now.getMilliseconds() + 5);
  }

  // 电子表撑满控件：先按 100px 字号量出数字的宽高，再换算成放得下的最大字号（日期显示时给它留出位置）
  function fit() {
    if (cfg.style !== "digital" || panel.hidden) return;
    const width = face.clientWidth, height = face.clientHeight;
    if (!width || !height) return;
    // 数字实际有多高（字体的数字顶到基线，按字号的比例）：时区图标的实体按这个高度排，和数字一样高
    digital.style.setProperty("--clock-size", "100px");
    const cap = digitCap(time);
    if (cap) digital.style.setProperty("--clock-cap", `${cap}em`);
    const measure = () => {
      digital.style.setProperty("--clock-size", "100px");
      const w = digital.scrollWidth, h = digital.offsetHeight;
      const dateSpace = date.offsetParent ? date.offsetHeight + 6 : 0;
      return Math.max(12, Math.floor(Math.min(width * 0.96 / w, Math.max(0, height - dateSpace) * 0.94 / h) * 100));
    };
    // 先按「秒数压在图标上」排；数字小到秒数压在图上看不清时，改成图标放在秒数右边、不叠在一起
    panel.classList.remove("clock-icon-beside");
    let size = measure();
    if (!icon.hidden && size < SMALL_DIGITS) {
      panel.classList.add("clock-icon-beside");
      size = measure();
    }
    digital.style.setProperty("--clock-size", `${size}px`);
  }

  function update(next) {
    if (next.zone !== cfg.zone) formats = formatsFor(next.zone);
    cfg = next;
    // 时区图标：电子表画在秒数底下、和数字差不多高，秒数压在图标上（共用秒数那一格，几乎不挤数字）；
    // 圆形时钟画在表盘下半
    const showIcon = cfg.icon !== false;
    const iconKey = showIcon ? cfg.zone || "" : null;
    if (iconKey !== drawnIcon) {
      icon.innerHTML = showIcon ? zoneIconCropped(cfg.zone) : "";
      dialIcon.innerHTML = showIcon ? zoneIconBody(cfg.zone) : "";
      drawnIcon = iconKey;
    }
    icon.hidden = !showIcon;
    tail.classList.toggle("has-icon", showIcon);
    iconToggle.setAttribute("aria-pressed", String(showIcon));
    iconToggle.title = showIcon ? "隐藏时区图标" : "显示时区图标";
    const label = labelOf(cfg);
    panel.dataset.widgetLabel = label;
    panel.setAttribute("aria-label", label);
    layout.setLabel(widgetIdOf(cfg.id), label);
    panel.dataset.clockStyle = cfg.style;
    digital.hidden = cfg.style !== "digital";
    analog.toggleAttribute("hidden", cfg.style !== "analog");
    for (const choice of choices) choice.setAttribute("aria-pressed", String(choice.dataset.clockStyle === cfg.style));
    render();
    fit();
  }

  function closeSettings(focus = false) {
    settings.hidden = true;
    toggle.setAttribute("aria-expanded", "false");
    if (focus) toggle.focus();
  }
  toggle.addEventListener("click", () => {
    settings.hidden = !settings.hidden;
    toggle.setAttribute("aria-expanded", String(!settings.hidden));
    if (!settings.hidden) choices.find((b) => b.dataset.clockStyle === cfg.style).focus();
  }, { signal });
  panel.addEventListener("keydown", (event) => {
    if (event.key === "Escape" && !settings.hidden) { event.preventDefault(); closeSettings(true); }
  }, { signal });
  document.addEventListener("pointerdown", (event) => { if (!panel.contains(event.target)) closeSettings(); }, { signal });
  panel.addEventListener("focusout", (event) => { if (!panel.contains(event.relatedTarget)) closeSettings(); }, { signal });
  panel.querySelector(".clock-remove").addEventListener("click", () => {
    closeSettings();
    layout.setVisible(widgetIdOf(cfg.id), false);
  }, { signal });
  iconToggle.addEventListener("click", async () => {
    const previous = cfg;
    const next = cfg.icon === false;
    update({ ...cfg, icon: next });
    // 不禁用按钮：禁用会让它失去焦点、浮层跟着关掉；连点几下由保存队列按顺序存
    try {
      await saveClocks((latest) => latest.map((c) => (c.id === cfg.id ? { ...c, icon: next } : c)));
    } catch (error) {
      update(savedOf(cfg.id) || previous);
      toast(`时区图标设置未保存：${error.message}`);
    }
  }, { signal });
  panel.querySelector(".clock-edit-all").addEventListener("click", () => { closeSettings(); open(); }, { signal });
  for (const choice of choices) choice.addEventListener("click", async () => {
    const previous = cfg;
    update({ ...cfg, style: choice.dataset.clockStyle });
    choices.forEach((b) => { b.disabled = true; });
    try {
      const style = cfg.style;
      await saveClocks((latest) => latest.map((c) => (c.id === cfg.id ? { ...c, style } : c)));
      closeSettings(true);
    } catch (error) {
      // 回到盘上存着的样子，不回点之前的快照：排在前面的另一次改动也可能没存上
      update(savedOf(cfg.id) || previous);
      toast(`时钟样式未保存：${error.message}`);
    } finally {
      choices.forEach((b) => { b.disabled = false; });
    }
  }, { signal });
  // 设置 → 显示分页里双击改名：名字存进时钟设置，不另记宿主标题
  panel.addEventListener("winauto-widget-rename", (event) => {
    event.preventDefault();
    // 用户留着的「 · 时区」后缀去掉（不管是不是当前时区，任何一个常用时区名或这个时钟的时区原文都认）
    // 宿主已经去掉首尾空白，只剩「· 时区」时前面没有空格，所以按不带前导空格的后缀比；去完没字了就当没改
    let name = String(event.detail?.title || "").trim();
    for (const suffix of new Set([...ZONE_LABEL.values(), zoneLabel(cfg.zone)].map((label) => `· ${label}`))) {
      if (name.endsWith(suffix)) { name = name.slice(0, -suffix.length).trim(); break; }
    }
    name = name.slice(0, 20);
    if (!name || name === cfg.name) { update(cfg); return; }
    const previous = cfg;
    update({ ...cfg, name });
    saveClocks((latest) => latest.map((c) => (c.id === cfg.id ? { ...c, name } : c))).catch((error) => {
      update(savedOf(cfg.id) || previous);
      toast(`时钟名称未保存：${error.message}`);
    });
  }, { signal });
  document.addEventListener("visibilitychange", render, { signal });
  const hiddenObserver = new MutationObserver(() => { if (panel.hidden) closeSettings(); render(); });
  hiddenObserver.observe(panel, { attributes: true, attributeFilter: ["hidden"] });
  const resizeObserver = new ResizeObserver(fit);
  resizeObserver.observe(face);
  document.fonts?.ready.then(() => { if (!signal.aborted) fit(); });
  const visibleObserver = new IntersectionObserver(([entry]) => { onScreen = entry.isIntersecting; render(); });
  visibleObserver.observe(panel);
  update(cfg);

  return {
    panel,
    update,
    dispose() {
      if (signal.aborted) return;
      abort.abort();
      clearTimeout(timer);
      hiddenObserver.disconnect();
      resizeObserver.disconnect();
      visibleObserver.disconnect();
    },
  };
}

function addInstance(cfg) {
  const widgetId = widgetIdOf(cfg.id);
  let panel = document.querySelector(`[data-widget-id="${CSS.escape(widgetId)}"]`);
  const fresh = !panel;
  if (fresh) {
    panel = template.cloneNode(true);
    panel.dataset.widgetId = widgetId;
    panel.dataset.widgetLabel = labelOf(cfg);
    const last = [...instances.values()].at(-1)?.panel || document.querySelector('[data-widget-id="panel:clock"]');
    last.after(panel);
  }
  const instance = createClock(panel, cfg);
  instances.set(cfg.id, instance);
  // 宿主排版已经接手：新分页登记进去，大小跟时钟一一样，放在一块空位上
  if (fresh && hostOwns("panel:clock")) {
    const first = layout.listWidgets().find((w) => w.id === "panel:clock")?.rect;
    layout.addWidget({ id: widgetId, label: labelOf(cfg), el: panel }, { w: first?.w || 300, h: first?.h || 200 }, "free");
  }
  return instance;
}

function removeInstance(id) {
  const instance = instances.get(id);
  instances.delete(id);
  instance.dispose();
  if (hostOwns(widgetIdOf(id))) layout.removeWidget(widgetIdOf(id));
  else instance.panel.remove();
}

/** 按保存好的设置增删、更新各个时钟分页 */
function sync(next) {
  clocks = next;
  if (!template) return;
  for (const cfg of next) {
    const instance = instances.get(cfg.id);
    if (instance) instance.update(cfg);
    else addInstance(cfg);
  }
  for (const id of [...instances.keys()]) if (!next.some((c) => c.id === id)) removeInstance(id);
}

const savedOf = (id) => clocks.find((c) => c.id === id);

/** 保存整组时钟；一次只存一份，后一次等前一次存完。
 *  next 可以是函数：轮到这一次时才按最新的 clocks 算，免得连点两个时钟时后一次把前一次的改动盖回去。 */
function saveClocks(next) {
  const run = saving.catch(() => {}).then(async () => {
    // 启动时没读出设置（只显示着默认的时钟一）：先重读，读不出来就不存，免得拿默认列表把盘上其余时钟删掉
    if (!loaded) sync(await load());
    const list = typeof next === "function" ? next(clocks) : next;
    const saved = await call("clock_settings_set", { clocks: list });
    sync(saved.clocks);
    return saved.clocks;
  });
  saving = run;
  return run;
}

// ---------------------------------------------------------------- 编辑子窗口

function zoneSelect(value) {
  const select = document.createElement("select");
  select.className = "clock-editor-zone";
  select.setAttribute("aria-label", "时区");
  const entries = ZONE_LABEL.has(value || "") ? ZONES : [...ZONES, [value, value]];
  for (const [zone, label] of entries) select.add(new Option(label, zone));
  select.value = value || "";
  return select;
}

function styleSelect(value) {
  const select = document.createElement("select");
  select.className = "clock-editor-style";
  select.setAttribute("aria-label", "样式");
  select.add(new Option("电子表", "digital"));
  select.add(new Option("圆形时钟", "analog"));
  select.value = value;
  return select;
}

function editorRow(cfg, index, onDelete) {
  const row = document.createElement("li");
  row.className = "clock-editor-row";
  row.dataset.clockId = cfg.id;
  const name = document.createElement("input");
  name.className = "clock-editor-name";
  name.maxLength = 20;
  name.value = cfg.name || "";
  name.placeholder = defaultName(index);
  name.setAttribute("aria-label", "名称");
  const del = document.createElement("button");
  del.type = "button";
  del.className = "check-delete";
  del.textContent = "删除";
  if (cfg.id === FIRST_ID) {
    del.disabled = true;
    del.title = "时钟一不能删除，可以在设置 → 显示分页里隐藏";
  } else {
    del.setAttribute("aria-label", `删除${cfg.name || defaultName(index)}`);
    del.addEventListener("click", () => onDelete(row));
  }
  // 「图标」开关，旁边是这个时区的图标预览，换时区时跟着换
  const iconLabel = document.createElement("label");
  iconLabel.className = "clock-editor-icon";
  iconLabel.title = "在时钟上显示时区图标";
  const iconCheck = document.createElement("input");
  iconCheck.type = "checkbox";
  iconCheck.checked = cfg.icon !== false;
  iconCheck.setAttribute("aria-label", "显示时区图标");
  const preview = document.createElement("span");
  preview.className = "clock-editor-icon-preview";
  preview.innerHTML = zoneIcon(cfg.zone);
  iconLabel.append(iconCheck, preview);
  const zone = zoneSelect(cfg.zone);
  zone.addEventListener("change", () => { preview.innerHTML = zoneIcon(zone.value); });
  row.append(name, zone, styleSelect(cfg.style), iconLabel, del);
  return row;
}

function readEditor(dialog) {
  return [...dialog.querySelectorAll(".clock-editor-row")].map((row) => ({
    id: row.dataset.clockId,
    name: row.querySelector(".clock-editor-name").value.trim(),
    zone: row.querySelector(".clock-editor-zone").value,
    style: row.querySelector(".clock-editor-style").value,
    icon: row.querySelector(".clock-editor-icon input").checked,
  }));
}

function renderEditor(dialog, draft) {
  const list = dialog.querySelector(".clock-editor-list");
  const add = dialog.querySelector(".clock-editor-add");
  const rerender = () => renderEditor(dialog, readEditor(dialog));
  list.replaceChildren(...draft.map((cfg, index) => editorRow(cfg, index, (row) => { row.remove(); rerender(); })));
  add.disabled = draft.length >= MAX_CLOCKS;
  add.title = add.disabled ? `最多 ${MAX_CLOCKS} 个时钟` : "";
}

function nextId(draft) {
  const used = new Set([...draft, ...clocks].map((c) => Number(c.id)).filter(Number.isFinite));
  let n = 2;
  while (used.has(n)) n++;
  return String(n);
}

function setupEditor(signal) {
  const dialog = document.querySelector("#clock-dialog");
  if (!dialog) return;
  dialog.querySelector(".clock-editor-add").addEventListener("click", () => {
    const draft = readEditor(dialog);
    if (draft.length >= MAX_CLOCKS) return;
    // 新时钟先给一个还没用过的常用时区：中国、日本、美东……
    const used = new Set(draft.map((c) => c.zone));
    const zone = ["Asia/Shanghai", "Asia/Tokyo", "America/New_York", "Europe/London", "America/Los_Angeles"].find((z) => !used.has(z)) || "";
    draft.push({ id: nextId(draft), name: "", zone, style: draft[0]?.style || "digital", icon: draft[0]?.icon ?? true });
    renderEditor(dialog, draft);
    dialog.querySelector(".clock-editor-row:last-child .clock-editor-name").focus();
  }, { signal });
  const saveButton = dialog.querySelector(".clock-editor-save");
  saveButton.addEventListener("click", async () => {
    const draft = readEditor(dialog).map((c, index) => ({ ...c, name: c.name || defaultName(index) }));
    saveButton.disabled = true;
    try {
      await saveClocks(draft);
      dialog.close();
    } catch (error) {
      toast(`时钟未保存：${error.message}`);
    } finally {
      saveButton.disabled = false;
    }
  }, { signal });
}

/** 读保存的时钟设置；读成功才算 loaded，没读出来时不让编辑或保存拿默认值去覆盖盘上的时钟 */
async function load() {
  const result = await call("clock_settings_get");
  if (!Array.isArray(result?.clocks) || !result.clocks.length) throw new Error("设置格式不对");
  loaded = true;
  return result.clocks;
}

/** 点按钮区的「时钟」（快捷启动、Agent 打开时钟扩展也走这里） */
export async function open() {
  const dialog = document.querySelector("#clock-dialog");
  if (!dialog) return;
  if (!loaded) {
    try {
      sync(await load());
    } catch (error) {
      toast(`时钟设置读取失败，先不能编辑：${error.message}`);
      return;
    }
  }
  // 还有保存在路上（比如刚点了样式）：等它存完再按最新的设置画编辑子窗口，免得保存时把它盖回去
  await saving.catch(() => {});
  renderEditor(dialog, clocks.map((c) => ({ ...c })));
  dialog.showModal();
}

export async function init() {
  moduleAbort?.abort();
  moduleAbort = new AbortController();
  const first = document.querySelector('.clock-panel[data-widget-id="panel:clock"]') || document.querySelector(".clock-panel");
  if (first) {
    if (!first.dataset.widgetId) first.dataset.widgetId = "panel:clock";
    template = first.cloneNode(true);
  } else {
    template = null;
  }
  let saved = [{ id: FIRST_ID, name: defaultName(0), zone: "", style: "digital", icon: true }];
  try {
    saved = await load();
  } catch (error) {
    toast(`时钟设置读取失败：${error.message}`);
  }
  sync(saved);
  setupEditor(moduleAbort.signal);
  // Agent / 计划任务经 MCP 改了时钟（组件 Clock）：排在本页的保存后面，按后台推来的整组设置换显示
  offSettings?.();
  offSettings = on("clock_settings", (pushed) => {
    if (!Array.isArray(pushed?.clocks) || !pushed.clocks.length) return;
    saving = saving.catch(() => {}).then(() => { loaded = true; sync(pushed.clocks); });
  });
}

export function dispose() {
  moduleAbort?.abort();
  moduleAbort = null;
  offSettings?.();
  offSettings = null;
  for (const instance of instances.values()) instance.dispose();
  instances.clear();
}
