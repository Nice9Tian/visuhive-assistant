// 顶栏排版预设纯逻辑模块（三级机制说明）：
//
// 1. 持久化字段（存于用户数据目录 ui.json，由 backend/ui.py 读写与容错清洗）：
//    - layout_presets: 预设列表（数组，默认 []）
//        每项格式：{ id, name, hideOthers, items: [{ id, visible, fill, x?, y?, w?, h?, folded? }] }
//        - id: 预设唯一标识（如 "preset:ai-immersive" 或 "preset:xxxx"）
//        - name: 顶栏按钮与设置列表显示的名称（1..40 字）
//        - hideOthers: 布尔值（默认 true）；为 true 时未在 items 中声明显示的分页全部隐藏
//        - items: 分页设定数组，按分页 id 匹配当前已挂载的分页（找不到对应分页时跳过该条目）：
//            - id: 分页 id（如扩展面板分页、按钮分组 "group:工具"、空白分页 "page:xxxx"）
//            - visible: 是否显示（默认 true）
//            - fill: 是否「占满」可用桌面空间（布尔值，默认 false）
//            - x, y, w, h: 非占满时的可选目标位置与尺寸（CSS 像素）；未指定时沿用默认排版中的位置尺寸
//            - folded: 非占满时的可选折叠状态（布尔值）
//    - active_preset: 字符串，当前激活的预设 id；空字符串 "" 表示「首页」（默认排版，常驻且不可删）
//    - default_layout_snapshot: { layout, hidden, folds } 或 null
//        从「首页」切往任意预设前保存的默认排版快照；在预设下拖动/拉伸或直接切往另一预设都不会覆盖此快照；
//        点击「首页」时从该快照恢复 layout / hidden / folds 并清空快照。
//
// 2. 坐标与避障职责边界：
//    - 边距、间距、最小宽高常量及纵向避障 reflowManaged() 均以 web/layout.js 为唯一权威来源。
//    - 本模块纯函数通过调用方传入的 metrics（{ gap, minW, minH, minHFolded, margin: { left, top }, edgePad }）
//      计算目标 layout / hidden / folds，落位后的纵向避障由 web/layout.js 调用既有 reflowManaged() 完成。

export const HOME_PRESET_ID = "";
export const HOME_PRESET_LABEL = "首页";
export const panelWidgetId = (extId) => `panel:${extId}`;

// 示例预设数据（集中定义在此处，用户在设置中点「＋ AI沉浸模式（示例）」时按需添加；宿主代码不写具体扩展 id 分支）：
// AI 记事本（extension/table）与 AI 聊天（extension/ai_voice）两个面板分页并排占满可用桌面空间，其余分页隐藏。
export const AI_IMMERSIVE_PRESET = Object.freeze({
  id: "preset:ai-immersive",
  name: "AI沉浸模式",
  hideOthers: true,
  items: Object.freeze([
    Object.freeze({ id: panelWidgetId("table"), visible: true, fill: true }),
    Object.freeze({ id: panelWidgetId("ai_voice"), visible: true, fill: true }),
  ]),
});

export const EXAMPLE_PRESETS = Object.freeze([AI_IMMERSIVE_PRESET]);

/** 校验并归一化单个矩形 {x, y, w, h}；坏数据返回 null。 */
export function cleanRect(rect) {
  if (!rect || typeof rect !== "object" || Array.isArray(rect)) return null;
  const x = Number(rect.x);
  const y = Number(rect.y);
  const w = Number(rect.w);
  const h = Number(rect.h);
  if (
    typeof rect.x === "boolean" || typeof rect.y === "boolean" ||
    typeof rect.w === "boolean" || typeof rect.h === "boolean" ||
    !Number.isFinite(x) || !Number.isFinite(y) || !Number.isFinite(w) || !Number.isFinite(h)
  ) {
    return null;
  }
  if (!(w >= 0 && w <= 20000 && h >= 0 && h <= 20000 && x >= -20000 && x <= 20000 && y >= -20000 && y <= 20000)) {
    return null;
  }
  return { x: Math.round(x), y: Math.round(y), w: Math.round(w), h: Math.round(h) };
}

/** 校验并归一化 folds 字典；丢弃坏条目与未知字段。 */
export function cleanFolds(folds) {
  if (!folds || typeof folds !== "object" || Array.isArray(folds)) return {};
  const out = {};
  for (const [rawKey, f] of Object.entries(folds)) {
    const key = String(rawKey || "").trim().slice(0, 120);
    if (!key || !f || typeof f !== "object" || Array.isArray(f)) continue;
    if (typeof f.w === "boolean" || typeof f.h === "boolean") continue;
    const w = Math.round(Number(f.w));
    const h = Math.round(Number(f.h));
    if (!Number.isFinite(w) || !Number.isFinite(h) || w <= 0 || w > 20000 || h <= 0 || h > 20000) continue;
    out[key] = { collapsed: Boolean(f.collapsed), w, h };
  }
  return out;
}

/** 校验并归一化默认排版快照 { layout, hidden, folds }；坏数据返回 null。 */
export function cleanSnapshot(snapshot) {
  if (!snapshot || typeof snapshot !== "object" || Array.isArray(snapshot)) return null;
  const hasKnownKey = "layout" in snapshot || "hidden" in snapshot || "folds" in snapshot;
  const layout = {};
  if (snapshot.layout && typeof snapshot.layout === "object" && !Array.isArray(snapshot.layout)) {
    for (const [rawKey, rect] of Object.entries(snapshot.layout)) {
      const key = String(rawKey || "").trim().slice(0, 120);
      const cleaned = cleanRect(rect);
      if (key && cleaned) layout[key] = cleaned;
    }
  }
  const hidden = Array.isArray(snapshot.hidden)
    ? [...new Set(
        snapshot.hidden
          .filter((x) => (typeof x === "string" || typeof x === "number") && String(x).trim())
          .map((x) => String(x).trim().slice(0, 120)),
      )].sort()
    : [];
  const folds = cleanFolds(snapshot.folds);
  if (!hasKnownKey && !Object.keys(layout).length && !hidden.length && !Object.keys(folds).length) {
    return null;
  }
  return { layout, hidden, folds };
}

/** 校验并归一化单个预设分页条目 { id, visible, fill, x?, y?, w?, h?, folded? }；坏数据返回 null，未知字段丢弃。 */
export function cleanPresetItem(raw) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const id = typeof raw.id === "string" || typeof raw.id === "number" ? String(raw.id).trim().slice(0, 120) : "";
  if (!id) return null;
  const visible = raw.visible === undefined ? true : Boolean(raw.visible);
  const fill = Boolean(raw.fill);
  const item = { id, visible, fill };

  for (const coord of ["x", "y"]) {
    const val = raw[coord];
    if (val !== undefined && val !== null && typeof val !== "boolean" && val !== "") {
      const num = Number(val);
      if (Number.isFinite(num) && num >= -20000 && num <= 20000) {
        item[coord] = Math.round(num);
      }
    }
  }
  for (const dim of ["w", "h"]) {
    const val = raw[dim];
    if (val !== undefined && val !== null && typeof val !== "boolean" && val !== "") {
      const num = Number(val);
      if (Number.isFinite(num) && num > 0 && num <= 20000) {
        item[dim] = Math.round(num);
      }
    }
  }
  if (typeof raw.folded === "boolean") {
    item.folded = raw.folded;
  }
  return item;
}

/** 校验并归一化单个预设对象 { id, name, hideOthers, items }；缺 id 或 name 等坏数据返回 null，未知字段丢弃。 */
export function cleanPreset(raw) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const id = typeof raw.id === "string" || typeof raw.id === "number" ? String(raw.id).trim().slice(0, 80) : "";
  const name = typeof raw.name === "string" || typeof raw.name === "number" ? String(raw.name).trim().slice(0, 40) : "";
  if (!id || !name) return null;
  const hideOthers = raw.hideOthers === undefined ? true : Boolean(raw.hideOthers);
  const rawItems = Array.isArray(raw.items) ? raw.items : [];
  const items = [];
  const seen = new Set();
  for (const entry of rawItems) {
    const cleaned = cleanPresetItem(entry);
    if (!cleaned || seen.has(cleaned.id)) continue;
    seen.add(cleaned.id);
    items.push(cleaned);
  }
  return { id, name, hideOthers, items };
}

/** 校验并归一化预设列表；非数组返回 []，坏条目与重复 id 自动丢弃。 */
export function cleanPresets(list) {
  if (!Array.isArray(list)) return [];
  const out = [];
  const seen = new Set();
  for (const entry of list) {
    const cleaned = cleanPreset(entry);
    if (!cleaned || seen.has(cleaned.id)) continue;
    seen.add(cleaned.id);
    out.push(cleaned);
    if (out.length >= 50) break;
  }
  return out;
}

/**
 * 按 layout.js 传入的 metrics（margin、edgePad、minW、minH）、inset 和工作区计算可用桌面矩形范围（相对 main 画布左上角）。
 */
export function computeAvailableBounds({
  workArea = null,
  innerWidth,
  innerHeight,
  mainTop = 0,
  insets = { left: 0, top: 0, right: 0, bottom: 0 },
  metrics,
} = {}) {
  if (!metrics || !metrics.margin) {
    throw new TypeError("metrics with margin, edgePad, minW, minH is required");
  }
  const { margin, edgePad, minW, minH } = metrics;
  const effRight = Math.max(0, Math.round(Number(insets?.right) || 0));
  const effBottom = Math.max(0, Math.round(Number(insets?.bottom) || 0));
  const left = Math.round(Number(margin.left));
  const top = Math.round(Number(margin.top));
  const rawRight = workArea ? Number(workArea.right ?? workArea.width) : Number(innerWidth);
  const rawBottom = (workArea ? Number(workArea.bottom ?? workArea.height) : Number(innerHeight)) - (Number(mainTop) || 0);
  const right = Math.max(left + minW, Math.round(rawRight - edgePad - effRight));
  const bottom = Math.max(top + minH, Math.round(rawBottom - edgePad - effBottom));
  return {
    left,
    top,
    right,
    bottom,
    width: Math.max(minW, right - left),
    height: Math.max(minH, bottom - top),
  };
}

/** 生成当前排版的深拷贝快照 { layout, hidden, folds }。 */
export function createLayoutSnapshot({ layout = {}, hidden = [], folds = {} } = {}) {
  const layoutCopy = {};
  for (const [id, rect] of Object.entries(layout || {})) {
    const cleaned = cleanRect(rect);
    if (cleaned) layoutCopy[id] = cleaned;
  }
  const hiddenList = [...new Set([...(hidden || [])].map((x) => String(x)))].sort();
  const foldsCopy = cleanFolds(folds);
  return { layout: layoutCopy, hidden: hiddenList, folds: foldsCopy };
}

/**
 * 计算应用某个预设后的目标 { layout, hidden, folds, matchedIds, skippedIds }（不含避障，由 layout.js 随后执行 reflowManaged）：
 * - 找不到对应已挂载分页时自动跳过该条目；
 * - fill = true 的可见分页在可用区域 bounds 内按 metrics.gap 并排等分可用宽高；
 * - 非 fill 的可见分页应用预设指定尺寸（或保留基础尺寸）。
 */
export function computePresetLayout({
  preset,
  widgets = [],
  baseLayout = {},
  baseHidden = [],
  baseFolds = {},
  bounds,
  metrics,
  isManaged = (w) => w?.managed !== false,
} = {}) {
  if (!bounds || !metrics) {
    throw new TypeError("bounds and metrics are required");
  }
  const { gap, minW, minH, minHFolded } = metrics;
  const cleanedPreset = cleanPreset(preset);
  const snapshot = createLayoutSnapshot({ layout: baseLayout, hidden: baseHidden, folds: baseFolds });
  if (!cleanedPreset) {
    return {
      layout: snapshot.layout,
      hidden: snapshot.hidden,
      folds: snapshot.folds,
      matchedIds: [],
      skippedIds: [],
    };
  }

  const widgetMap = new Map(widgets.map((w) => [w.id, w]));
  const nextLayout = { ...snapshot.layout };
  for (const w of widgets) {
    if (!nextLayout[w.id]) {
      nextLayout[w.id] = { x: bounds.left, y: bounds.top, w: minW, h: minH };
    } else {
      nextLayout[w.id] = { ...nextLayout[w.id] };
    }
  }
  const nextFolds = { ...snapshot.folds };
  const nextHidden = cleanedPreset.hideOthers
    ? new Set(widgets.map((w) => w.id))
    : new Set(snapshot.hidden);

  const matchedItems = [];
  const skippedIds = [];
  for (const item of cleanedPreset.items) {
    if (!widgetMap.has(item.id)) {
      skippedIds.push(item.id);
      continue;
    }
    matchedItems.push(item);
    if (item.visible === false) {
      nextHidden.add(item.id);
    } else {
      nextHidden.delete(item.id);
    }
  }

  const fillItems = matchedItems.filter((item) => item.visible !== false && item.fill);
  const customItems = matchedItems.filter((item) => item.visible !== false && !item.fill);

  if (fillItems.length > 0) {
    const count = fillItems.length;
    const maxCols = Math.max(1, Math.floor((bounds.width + gap) / (minW + gap)));
    const cols = Math.min(count, maxCols);
    const rows = Math.ceil(count / cols);
    const rowH = Math.max(minH, Math.floor((bounds.height - gap * (rows - 1)) / rows));

    fillItems.forEach((item, idx) => {
      const rowIdx = Math.floor(idx / cols);
      const colIdx = idx % cols;
      const itemsInRow = rowIdx === rows - 1 ? count - rowIdx * cols : cols;
      const colW = Math.max(minW, Math.floor((bounds.width - gap * (itemsInRow - 1)) / itemsInRow));
      const x = bounds.left + colIdx * (colW + gap);
      const w = colIdx === itemsInRow - 1 ? Math.max(minW, bounds.right - x) : colW;
      const y = bounds.top + rowIdx * (rowH + gap);
      const h = rowIdx === rows - 1 ? Math.max(minH, bounds.bottom - y) : rowH;

      nextLayout[item.id] = { x: Math.round(x), y: Math.round(y), w: Math.round(w), h: Math.round(h) };
      if (nextFolds[item.id]?.collapsed) {
        nextFolds[item.id] = { ...nextFolds[item.id], collapsed: false };
      }
    });
  }

  for (const item of customItems) {
    const wObj = widgetMap.get(item.id);
    const managed = isManaged(wObj);
    const prev = nextLayout[item.id] || { x: bounds.left, y: bounds.top, w: minW, h: minH };
    if (typeof item.folded === "boolean") {
      const prevFold = nextFolds[item.id] || { w: prev.w, h: prev.h };
      nextFolds[item.id] = { ...prevFold, collapsed: item.folded };
    }
    const isCollapsed = Boolean(nextFolds[item.id]?.collapsed);
    const limitH = isCollapsed ? minHFolded : minH;
    const w = Number.isFinite(item.w) ? Math.max(minW, Math.round(item.w)) : Math.max(minW, prev.w);
    const h = Number.isFinite(item.h) ? Math.max(limitH, Math.round(item.h)) : Math.max(limitH, prev.h);
    const x = Number.isFinite(item.x)
      ? Math.max(managed ? bounds.left : 0, Math.round(item.x))
      : Math.max(managed ? bounds.left : 0, prev.x);
    const y = Number.isFinite(item.y)
      ? Math.max(managed ? bounds.top : 0, Math.round(item.y))
      : Math.max(managed ? bounds.top : 0, prev.y);
    nextLayout[item.id] = { x, y, w, h };
  }

  return {
    layout: nextLayout,
    hidden: [...nextHidden].sort(),
    folds: nextFolds,
    matchedIds: matchedItems.map((item) => item.id),
    skippedIds,
  };
}

/** 把当前桌面排版捕获为一个新预设对象。 */
export function captureCurrentAsPreset({
  id = `preset:${Math.random().toString(36).slice(2, 10)}`,
  name = "新预设",
  widgets = [],
  layout = {},
  hidden = [],
  folds = {},
  metrics,
} = {}) {
  const fallbackLeft = metrics?.margin?.left ?? 0;
  const fallbackTop = metrics?.margin?.top ?? 0;
  const fallbackW = metrics?.minW ?? 180;
  const fallbackH = metrics?.minH ?? 96;
  const hiddenSet = hidden instanceof Set ? hidden : new Set(hidden || []);
  const items = widgets.map((w) => {
    const rect = layout[w.id] || { x: fallbackLeft, y: fallbackTop, w: fallbackW, h: fallbackH };
    const collapsed = Boolean(folds?.[w.id]?.collapsed);
    return {
      id: w.id,
      visible: !hiddenSet.has(w.id),
      fill: false,
      x: Math.round(rect.x),
      y: Math.round(rect.y),
      w: Math.round(rect.w),
      h: Math.round(rect.h),
      ...(collapsed ? { folded: true } : {}),
    };
  });
  return cleanPreset({
    id,
    name: String(name || "").trim() || "新预设",
    hideOthers: true,
    items,
  });
}

/**
 * 预设切换状态机（纯函数，只算目标 layout/hidden/folds，由 layout.js 随后执行 reflowManaged）：
 * - 从「首页」(activePresetId === "") 切到预设时，先把当前排版记入 defaultSnapshot；
 * - 从一个预设切到另一个预设时，保留原有的 defaultSnapshot（不把预设排版当成默认排版覆盖掉）；
 * - 切回「首页」(targetPresetId === "") 时，从 defaultSnapshot 恢复默认排版并清空 defaultSnapshot。
 */
export function transitionPresetState({
  targetPresetId = "",
  presets = [],
  activePresetId = "",
  defaultSnapshot = null,
  currentLayout = {},
  currentHidden = [],
  currentFolds = {},
  widgets = [],
  bounds,
  metrics,
  isManaged = (w) => w?.managed !== false,
} = {}) {
  const target = String(targetPresetId || "").trim();
  const cleanedPresets = cleanPresets(presets);

  if (target === HOME_PRESET_ID) {
    const snap = cleanSnapshot(defaultSnapshot);
    if (!snap) {
      const current = createLayoutSnapshot({ layout: currentLayout, hidden: currentHidden, folds: currentFolds });
      return {
        activePresetId: HOME_PRESET_ID,
        defaultSnapshot: null,
        layout: current.layout,
        hidden: current.hidden,
        folds: current.folds,
      };
    }
    const restoredLayout = { ...snap.layout };
    for (const w of widgets) {
      if (!restoredLayout[w.id] && currentLayout[w.id]) {
        restoredLayout[w.id] = { ...currentLayout[w.id] };
      }
    }
    return {
      activePresetId: HOME_PRESET_ID,
      defaultSnapshot: null,
      layout: restoredLayout,
      hidden: [...snap.hidden],
      folds: { ...snap.folds },
    };
  }

  const preset = cleanedPresets.find((p) => p.id === target);
  if (!preset) return null;

  const existingSnap = cleanSnapshot(defaultSnapshot);
  const nextSnapshot = activePresetId === HOME_PRESET_ID || !existingSnap
    ? createLayoutSnapshot({ layout: currentLayout, hidden: currentHidden, folds: currentFolds })
    : existingSnap;

  const computed = computePresetLayout({
    preset,
    widgets,
    baseLayout: nextSnapshot.layout,
    baseHidden: nextSnapshot.hidden,
    baseFolds: nextSnapshot.folds,
    bounds,
    metrics,
    isManaged,
  });

  return {
    activePresetId: preset.id,
    defaultSnapshot: nextSnapshot,
    layout: computed.layout,
    hidden: computed.hidden,
    folds: computed.folds,
    matchedIds: computed.matchedIds,
    skippedIds: computed.skippedIds,
  };
}
