// 顶栏排版预设纯逻辑单元测试（Node 直接运行，不依赖 Playwright）
const assert = require("node:assert/strict");
const path = require("node:path");
const { pathToFileURL } = require("node:url");

(async () => {
  const modUrl = pathToFileURL(path.join(__dirname, "layout_presets.js")).href;
  const presetsMod = await import(modUrl);
  const {
    HOME_PRESET_ID,
    AI_IMMERSIVE_PRESET,
    EXAMPLE_PRESETS,
    cleanPreset,
    cleanPresets,
    cleanSnapshot,
    computeAvailableBounds,
    computePresetLayout,
    captureCurrentAsPreset,
    transitionPresetState,
  } = presetsMod;

  // 测试传入的排版度量参数（生产环境由 layout.js 用自己的常量构造后传入）
  const metrics = {
    gap: 18,
    minW: 180,
    minH: 96,
    minHFolded: 40,
    margin: { left: 22, top: 12 },
    edgePad: 30,
  };

  // 1. 校验内置示例预设「AI沉浸模式」数据结构及两分页并排占满计算
  assert.equal(EXAMPLE_PRESETS.length, 1);
  assert.equal(AI_IMMERSIVE_PRESET.name, "AI沉浸模式");
  assert.deepEqual(
    AI_IMMERSIVE_PRESET.items.map((item) => item.id),
    ["panel:table", "panel:ai_voice"],
    "示例预设应匹配 AI 记事本 (panel:table) 与 AI 聊天 (panel:ai_voice)",
  );

  const widgets = [
    { id: "group:工具", label: "工具", managed: true },
    { id: "panel:table", label: "AI 记事本", managed: true },
    { id: "panel:ai_voice", label: "AI_chat", managed: true },
    { id: "panel:clock", label: "时钟", managed: true },
  ];
  const baseLayout = {
    "group:工具": { x: 22, y: 12, w: 280, h: 140 },
    "panel:table": { x: 22, y: 170, w: 500, h: 320 },
    "panel:ai_voice": { x: 540, y: 170, w: 380, h: 320 },
    "panel:clock": { x: 22, y: 508, w: 220, h: 120 },
  };
  const baseHidden = ["panel:clock"];
  const baseFolds = {
    "panel:table": { collapsed: true, w: 500, h: 320 },
  };

  const bounds = computeAvailableBounds({
    innerWidth: 1440,
    innerHeight: 900,
    mainTop: 50,
    insets: { left: 10, top: 0, right: 0, bottom: 0 },
    metrics: {
      ...metrics,
      margin: { left: metrics.margin.left + 10, top: metrics.margin.top },
    },
  });
  assert.equal(bounds.left, metrics.margin.left + 10);
  assert.equal(bounds.top, metrics.margin.top);
  assert.equal(bounds.right, 1440 - metrics.edgePad);
  assert.equal(bounds.bottom, 900 - 50 - metrics.edgePad);

  const immersiveResult = computePresetLayout({
    preset: AI_IMMERSIVE_PRESET,
    widgets,
    baseLayout,
    baseHidden,
    baseFolds,
    bounds,
    metrics,
  });

  // 其余分页隐藏，仅 panel:table 和 panel:ai_voice 显示
  assert.deepEqual(immersiveResult.hidden, ["group:工具", "panel:clock"]);
  assert.deepEqual(immersiveResult.matchedIds, ["panel:table", "panel:ai_voice"]);
  assert.deepEqual(immersiveResult.skippedIds, []);

  const rTable = immersiveResult.layout["panel:table"];
  const rChat = immersiveResult.layout["panel:ai_voice"];
  assert.equal(rTable.x, bounds.left);
  assert.equal(rTable.y, bounds.top);
  assert.equal(rChat.x, rTable.x + rTable.w + metrics.gap, "两个占满分页之间应保持 metrics.gap 间距并排");
  assert.equal(rChat.y, bounds.top);
  assert.equal(rChat.x + rChat.w, bounds.right, "右侧占满分页右缘应贴齐可用区域右界");
  assert.equal(rTable.h, bounds.height, "占满分页高度应铺满可用区域高度");
  assert.equal(rChat.h, bounds.height);
  assert.equal(immersiveResult.folds["panel:table"].collapsed, false, "占满模式应自动展开折叠态");

  // 2. 找不到对应分页时跳过该条目，不报错
  const partialWidgets = [
    { id: "group:工具", label: "工具", managed: true },
    { id: "panel:table", label: "AI 记事本", managed: true },
  ];
  const singleFillResult = computePresetLayout({
    preset: AI_IMMERSIVE_PRESET,
    widgets: partialWidgets,
    baseLayout,
    baseHidden: [],
    baseFolds: {},
    bounds,
    metrics,
  });
  assert.deepEqual(singleFillResult.matchedIds, ["panel:table"]);
  assert.deepEqual(singleFillResult.skippedIds, ["panel:ai_voice"]);
  assert.deepEqual(singleFillResult.hidden, ["group:工具"]);
  assert.deepEqual(singleFillResult.layout["panel:table"], {
    x: bounds.left,
    y: bounds.top,
    w: bounds.width,
    h: bounds.height,
  });

  // 3. 规范格式校验与坏数据/未知字段容错丢弃（默认没有任何自定义预设）
  assert.deepEqual(cleanPresets(null), [], "非数组默认返回空列表 []");
  assert.deepEqual(cleanPresets([]), [], "空数组保持空列表 []");
  const cleaned = cleanPresets([
    null,
    "invalid",
    { id: "", name: "缺id" },
    { id: "preset:1", name: "   " },
    {
      id: "preset:1",
      name: "  工作台  ",
      unknownFlag: 123,
      hideOthers: false,
      items: [
        null,
        { id: "" },
        { id: "panel:table", visible: true, fill: true, extra: "ignored", w: -10 },
        { id: "panel:table", visible: false },
        { id: "group:工具", visible: true, fill: false, x: 40.2, y: 50.8, w: 360.4, h: 200.6, folded: true },
      ],
    },
    { id: "preset:1", name: "重复id" },
  ]);
  assert.deepEqual(cleaned, [
    {
      id: "preset:1",
      name: "工作台",
      hideOthers: false,
      items: [
        { id: "panel:table", visible: true, fill: true },
        { id: "group:工具", visible: true, fill: false, x: 40, y: 51, w: 360, h: 201, folded: true },
      ],
    },
  ]);
  assert.equal(cleanPreset("bad"), null);
  assert.equal(cleanSnapshot("bad"), null);

  // 4. 进出预设快照与恢复：预设下拖动/改大小或连续切预设不覆盖默认排版，回「首页」精确恢复
  const customPreset = captureCurrentAsPreset({
    id: "preset:custom",
    name: "仅工具",
    widgets,
    layout: {
      ...baseLayout,
      "group:工具": { x: 60, y: 40, w: 420, h: 260 },
    },
    hidden: ["panel:table", "panel:ai_voice", "panel:clock"],
    folds: baseFolds,
    metrics,
  });
  const allPresets = [AI_IMMERSIVE_PRESET, customPreset];

  // 从「首页」切到「AI沉浸模式」
  const step1 = transitionPresetState({
    targetPresetId: AI_IMMERSIVE_PRESET.id,
    presets: allPresets,
    activePresetId: HOME_PRESET_ID,
    defaultSnapshot: null,
    currentLayout: baseLayout,
    currentHidden: baseHidden,
    currentFolds: baseFolds,
    widgets,
    bounds,
    metrics,
  });
  assert.equal(step1.activePresetId, AI_IMMERSIVE_PRESET.id);
  assert.ok(step1.defaultSnapshot, "离开首页时必须保存默认排版快照");
  assert.deepEqual(step1.defaultSnapshot.layout, baseLayout);
  assert.deepEqual(step1.defaultSnapshot.hidden, baseHidden);
  assert.deepEqual(step1.defaultSnapshot.folds, baseFolds);

  // 模拟用户在「AI沉浸模式」下拖动/缩放了分页
  const draggedInPresetLayout = {
    ...step1.layout,
    "panel:table": { x: 100, y: 80, w: 300, h: 240 },
  };

  // 从「AI沉浸模式」直接切到另一个预设「仅工具」：默认排版快照不得被覆盖为 draggedInPresetLayout
  const step2 = transitionPresetState({
    targetPresetId: customPreset.id,
    presets: allPresets,
    activePresetId: step1.activePresetId,
    defaultSnapshot: step1.defaultSnapshot,
    currentLayout: draggedInPresetLayout,
    currentHidden: step1.hidden,
    currentFolds: step1.folds,
    widgets,
    bounds,
    metrics,
  });
  assert.equal(step2.activePresetId, customPreset.id);
  assert.deepEqual(step2.defaultSnapshot.layout, baseLayout, "预设间切换不能覆盖首页默认排版快照");
  assert.deepEqual(step2.layout["group:工具"], { x: 60, y: 40, w: 420, h: 260 });

  // 点击「首页」返回默认模式：恢复切换前的默认排版，并清空快照
  const step3 = transitionPresetState({
    targetPresetId: HOME_PRESET_ID,
    presets: allPresets,
    activePresetId: step2.activePresetId,
    defaultSnapshot: step2.defaultSnapshot,
    currentLayout: step2.layout,
    currentHidden: step2.hidden,
    currentFolds: step2.folds,
    widgets,
    bounds,
    metrics,
  });
  assert.equal(step3.activePresetId, HOME_PRESET_ID);
  assert.equal(step3.defaultSnapshot, null);
  assert.deepEqual(step3.layout, baseLayout, "回首页后应完整恢复切换前的默认排版位置大小");
  assert.deepEqual(step3.hidden, baseHidden, "回首页后应恢复切换前的隐藏列表");
  assert.deepEqual(step3.folds, baseFolds, "回首页后应恢复切换前的折叠状态");

  console.log(JSON.stringify({
    result: "PASS",
    checks: [
      "ai_immersive_example_fill_layout",
      "missing_widget_gracefully_skipped",
      "validation_and_unknown_field_discard",
      "snapshot_preservation_and_home_restore",
    ],
  }));
})().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
