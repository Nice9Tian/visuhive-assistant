// 托盘快捷启动执行引擎与设置编排器纯 Node 单元测试（不依赖浏览器 / Playwright）。
const assert = require("node:assert/strict");
const path = require("node:path");
const { pathToFileURL } = require("node:url");

function createFakeDom() {
  class FakeElement {
    constructor(tagName) {
      this.nodeType = 1;
      this.tagName = String(tagName || "div").toUpperCase();
      this.className = "";
      this.textContent = "";
      this.value = "";
      this.type = "";
      this.title = "";
      this.placeholder = "";
      this.maxLength = 0;
      this.disabled = false;
      this.selected = false;
      this.hidden = false;
      this.open = false;
      this.style = {};
      this.dataset = {};
      this.attributes = new Map();
      this.parentElement = null;
      this.children = [];
      this.listeners = new Map();
      this.clickCount = 0;
    }

    setAttribute(name, val) {
      this.attributes.set(name, String(val));
      if (name === "open") this.open = true;
      if (name === "hidden") this.hidden = true;
      if (name === "disabled") this.disabled = true;
      if (name === "data-widget-id") this.dataset.widgetId = String(val);
    }

    hasAttribute(name) {
      if (name === "open" && this.open) return true;
      if (name === "hidden" && this.hidden) return true;
      if (name === "disabled" && this.disabled) return true;
      return this.attributes.has(name);
    }

    append(...nodes) {
      for (const node of nodes) {
        if (node) {
          node.parentElement = this;
          this.children.push(node);
        }
      }
      if (this.tagName === "SELECT" && !this.value) {
        const selectedOpt =
          this.children.find((c) => c.selected) ||
          this.children.find((c) => !c.disabled) ||
          this.children[0];
        if (selectedOpt) this.value = selectedOpt.value;
      }
    }

    replaceChildren(...nodes) {
      for (const child of this.children) {
        child.parentElement = null;
      }
      this.children = [];
      this.append(...nodes);
    }

    addEventListener(event, cb) {
      if (!this.listeners.has(event)) this.listeners.set(event, []);
      this.listeners.get(event).push(cb);
    }

    dispatch(event, detail = {}) {
      for (const cb of this.listeners.get(event) || []) {
        cb({ target: this, ...detail });
      }
    }

    click() {
      this.clickCount += 1;
      this.dispatch("click");
    }

    findAll(predicate, acc = []) {
      if (predicate(this)) acc.push(this);
      for (const child of this.children) {
        if (child instanceof FakeElement) child.findAll(predicate, acc);
      }
      return acc;
    }

    matchesSelector(selector) {
      if (selector === "button") return this.tagName === "BUTTON";
      if (selector === "dialog") return this.tagName === "DIALOG";
      if (selector === "dialog[open]") return this.tagName === "DIALOG" && this.hasAttribute("open");
      const widgetMatch = /^\[data-widget-id="([^"]+)"\]$/.exec(selector);
      if (widgetMatch) {
        return this.dataset.widgetId === widgetMatch[1];
      }
      return false;
    }

    querySelectorAll(selector) {
      const results = [];
      for (const child of this.children) {
        if (child instanceof FakeElement) {
          child.findAll((el) => el.matchesSelector(selector), results);
        }
      }
      return results;
    }

    querySelector(selector) {
      return this.querySelectorAll(selector)[0] || null;
    }
  }

  const root = new FakeElement("document");
  return {
    root,
    createElement(tag) {
      return new FakeElement(tag);
    },
    querySelectorAll(selector) {
      return root.querySelectorAll(selector);
    },
    querySelector(selector) {
      return root.querySelector(selector);
    },
  };
}

(async () => {
  // 模块在纯 Node 下直接 import（此时无 window / document 全局变量）
  assert.equal(typeof globalThis.window, "undefined");
  assert.equal(typeof globalThis.document, "undefined");

  const quickLaunchUrl = pathToFileURL(path.join(__dirname, "quick_launch.js")).href;
  const editorUrl = pathToFileURL(path.join(__dirname, "quick_launch_editor.js")).href;

  const {
    CLICK_POLL_INTERVAL_MS,
    CLICK_TIMEOUT_MS,
    defaultQuickLaunchStep,
    findExtensionButton,
    normalizeQuickLaunchItems,
    runQuickLaunchItem,
    syncTrayQuickLaunch,
    waitAndClickButton,
  } = await import(quickLaunchUrl);
  const { createQuickLaunchEditor, defaultCallExpression, methodExpressionTemplate } = await import(editorUrl);

  assert.equal(CLICK_POLL_INTERVAL_MS, 100);
  assert.equal(CLICK_TIMEOUT_MS, 5000);

  // 1. 步骤校验：支持 open / click，去空白，80 字上限，丢弃旧格式 page / call 与坏数据
  const cleaned = normalizeQuickLaunchItems([
    {
      id: "ql_one",
      name: "  一键准备  ",
      extra: "ignore",
      steps: [
        { type: "open", ext: "ext_alpha", foo: "bar" },
        { type: "click", ext: "ext_alpha", text: "  开始执行  ", bar: 1 },
        { type: "page", ext: "ext_alpha" },
        { type: "call", ext: "ext_alpha", fn: "alpha_enter" },
        { type: "call", expression: "  KeyMonitor.start()  " },
        { type: "call", expression: "   " },
        { type: "call", expression: "A.b(x=\"" + "字".repeat(1000) + "\")" },
        { type: "click", ext: "ext_alpha", text: "   " },
        { type: "click", ext: "ext_alpha", text: "字".repeat(81) },
        { type: "invalid", ext: "ext_alpha" },
      ],
    },
    { id: "ql_bad_name", name: "   ", steps: [{ type: "open", ext: "ext_alpha" }] },
    { id: "ql_only_legacy", name: "仅旧格式", steps: [{ type: "page", ext: "ext_alpha" }] },
    "corrupt",
    null,
  ]);

  assert.deepEqual(cleaned, [
    {
      id: "ql_one",
      name: "一键准备",
      steps: [
        { type: "open", ext: "ext_alpha" },
        { type: "click", ext: "ext_alpha", text: "开始执行" },
        { type: "call", expression: "KeyMonitor.start()" },
      ],
    },
  ]);
  assert.deepEqual(defaultQuickLaunchStep([], "call"), { type: "call", expression: "" });

  // 托盘同步：有 invoke 时传 [{id, name}]，无 invoke 时跳过
  const invokedCalls = [];
  const synced = await syncTrayQuickLaunch(cleaned, async (cmd, payload) => {
    invokedCalls.push({ cmd, payload });
  });
  assert.equal(synced, true);
  assert.deepEqual(invokedCalls, [
    {
      cmd: "set_tray_quick_launch",
      payload: { items: [{ id: "ql_one", name: "一键准备" }] },
    },
  ]);
  assert.equal(await syncTrayQuickLaunch(cleaned, null), false);

  // 2. 假 DOM 下 click 查找：跳过禁用/隐藏/未打开 dialog 的按钮，命中 <dialog open> 或 panel:<ext>
  {
    const dom = createFakeDom();

    // 未打开的 dialog 里的同名按钮应跳过
    const closedDialog = dom.createElement("dialog");
    const closedBtn = dom.createElement("button");
    closedBtn.textContent = "开始执行";
    closedDialog.append(closedBtn);

    // 打开的 dialog 里的禁用按钮、隐藏按钮、样式隐藏按钮都应跳过
    const openDialog = dom.createElement("dialog");
    openDialog.open = true;

    const disabledBtn = dom.createElement("button");
    disabledBtn.textContent = "开始执行";
    disabledBtn.disabled = true;

    const hiddenBtn = dom.createElement("button");
    hiddenBtn.textContent = "开始执行";
    hiddenBtn.hidden = true;

    const styleHiddenWrap = dom.createElement("div");
    styleHiddenWrap.style.display = "none";
    const styleHiddenBtn = dom.createElement("button");
    styleHiddenBtn.textContent = "开始执行";
    styleHiddenWrap.append(styleHiddenBtn);

    const validDialogBtn = dom.createElement("button");
    validDialogBtn.textContent = "  开始执行 \n ";

    openDialog.append(disabledBtn, hiddenBtn, styleHiddenWrap, validDialogBtn);
    dom.root.append(closedDialog, openDialog);

    const found = findExtensionButton(dom, "ext_alpha", "开始执行");
    assert.equal(found, validDialogBtn);
    assert.equal(closedBtn.clickCount, 0);
    assert.equal(disabledBtn.clickCount, 0);
    assert.equal(hiddenBtn.clickCount, 0);
    assert.equal(styleHiddenBtn.clickCount, 0);

    // 在 panel:<ext> 里查找按钮（别的扩展 panel 不应命中）
    const otherPanel = dom.createElement("section");
    otherPanel.dataset.widgetId = "panel:ext_other";
    const otherPanelBtn = dom.createElement("button");
    otherPanelBtn.textContent = "面板专属动作";
    otherPanel.append(otherPanelBtn);

    const targetPanel = dom.createElement("section");
    targetPanel.dataset.widgetId = "panel:ext_alpha";
    const targetPanelBtn = dom.createElement("button");
    targetPanelBtn.textContent = "面板专属动作";
    targetPanel.append(targetPanelBtn);

    dom.root.append(otherPanel, targetPanel);
    const panelFound = findExtensionButton(dom, "ext_alpha", "面板专属动作");
    assert.equal(panelFound, targetPanelBtn);
  }

  // 3. 100ms 重试：按钮初始 disabled，第 3 次重试（300ms）后变为可用并成功点击
  {
    const dom = createFakeDom();
    const dialog = dom.createElement("dialog");
    dialog.open = true;
    const asyncBtn = dom.createElement("button");
    asyncBtn.textContent = "重新扫描";
    asyncBtn.disabled = true;
    dialog.append(asyncBtn);
    dom.root.append(dialog);

    let fakeNow = 1000;
    const sleepIntervals = [];
    const clicked = await waitAndClickButton({
      root: dom,
      ext: "ext_alpha",
      text: "重新扫描",
      now: () => fakeNow,
      sleep: async (ms) => {
        sleepIntervals.push(ms);
        fakeNow += ms;
        if (fakeNow - 1000 >= 300) {
          asyncBtn.disabled = false;
        }
      },
    });
    assert.equal(clicked, asyncBtn);
    assert.equal(asyncBtn.clickCount, 1);
    assert.deepEqual(sleepIntervals, [100, 100, 100]);
  }

  // 4. 5 秒超时（用假时钟）：每 100ms 重试一次，满 5000ms 报错停止
  {
    const dom = createFakeDom();
    let fakeNow = 0;
    const sleepIntervals = [];
    await assert.rejects(
      () =>
        waitAndClickButton({
          root: dom,
          ext: "ext_alpha",
          text: "不存在的按钮",
          now: () => fakeNow,
          sleep: async (ms) => {
            sleepIntervals.push(ms);
            fakeNow += ms;
          },
        }),
      /找不到可点击的按钮「不存在的按钮」/
    );
    assert.equal(fakeNow, 5000);
    assert.equal(sleepIntervals.length, 50);
    assert.equal(sleepIntervals.every((ms) => ms === 100), true);
  }

  // 5. 独立窗口（detached）直接报错「独立窗口里的按钮暂不支持」，不等待
  {
    const dom = createFakeDom();
    let slept = 0;
    await assert.rejects(
      () =>
        waitAndClickButton({
          root: dom,
          ext: "ext_detached",
          text: "保存",
          isDetached: (ext) => ext === "ext_detached",
          sleep: async (ms) => {
            slept += ms;
          },
        }),
      /独立窗口里的按钮暂不支持/
    );
    assert.equal(slept, 0);
  }

  // 6. 顺序执行与失败即停（runQuickLaunchItem）
  {
    const dom = createFakeDom();
    const trace = [];
    const errors = [];

    const dialog = dom.createElement("dialog");
    const step2Btn = dom.createElement("button");
    step2Btn.textContent = "确认启动";
    dialog.append(step2Btn);
    dom.root.append(dialog);

    // 成功执行两步：第 1 步打开 dialog，第 2 步点按钮
    const okRes = await runQuickLaunchItem(
      {
        id: "ql_ok",
        name: "正常流程",
        steps: [
          { type: "open", ext: "ext_alpha" },
          { type: "click", ext: "ext_alpha", text: "确认启动" },
        ],
      },
      {
        root: dom,
        openExtension: (ext) => {
          trace.push(`open:${ext}`);
          dialog.open = true;
        },
        isDetached: () => false,
        onError: (msg) => errors.push(msg),
      }
    );
    assert.deepEqual(okRes, { ok: true, executed: 2 });
    assert.deepEqual(trace, ["open:ext_alpha"]);
    assert.equal(step2Btn.clickCount, 1);
    assert.equal(errors.length, 0);

    // 失败即停：第 2 步报错（detached），第 3 步绝不执行，且回调提示第几步与原因
    const failTrace = [];
    const failErrors = [];
    const failRes = await runQuickLaunchItem(
      {
        id: "ql_fail",
        name: "受阻流程",
        steps: [
          { type: "open", ext: "ext_detached" },
          { type: "click", ext: "ext_detached", text: "执行" },
          { type: "open", ext: "ext_should_not_run" },
        ],
      },
      {
        root: dom,
        openExtension: (ext) => {
          failTrace.push(`open:${ext}`);
        },
        isDetached: (ext) => ext === "ext_detached",
        onError: (msg, meta) => failErrors.push({ msg, step: meta.step, reason: meta.reason }),
      }
    );
    assert.equal(failRes.ok, false);
    assert.equal(failRes.step, 2);
    assert.deepEqual(failTrace, ["open:ext_detached"]);
    assert.equal(failErrors.length, 1);
    assert.equal(failErrors[0].step, 2);
    assert.match(failErrors[0].msg, /第 2 步/);
    assert.match(failErrors[0].msg, /独立窗口里的按钮暂不支持/);

    // 调用组件方法：交给 runCall(项 id, 第几步)，由后台按存下来的表达式执行；出错照样提示第几步、停下
    const calls = [];
    const callRes = await runQuickLaunchItem(
      { id: "ql_call", name: "组件方法", steps: [{ type: "open", ext: "ext_alpha" }, { type: "call", expression: "KeyMonitor.start()" }] },
      { root: dom, openExtension: () => {}, runCall: async (id, step) => { calls.push([id, step]); }, onError: () => {} }
    );
    assert.deepEqual(callRes, { ok: true, executed: 2 });
    assert.deepEqual(calls, [["ql_call", 2]]);

    const callErrors = [];
    const badCall = await runQuickLaunchItem(
      { id: "ql_call_bad", name: "被拒", steps: [{ type: "call", expression: "Clock.set_style(style=\"analog\")" }, { type: "open", ext: "ext_never" }] },
      {
        root: dom,
        openExtension: (ext) => calls.push(["open", ext]),
        runCall: async () => { throw new Error("MCP 权限拒绝：只读窗口"); },
        onError: (msg, meta) => callErrors.push({ msg, step: meta.step }),
      }
    );
    assert.equal(badCall.ok, false);
    assert.equal(badCall.step, 1);
    assert.match(callErrors[0].msg, /第 1 步失败：MCP 权限拒绝/);
    assert.equal(calls.length, 1, "失败后后面的步骤不执行");

    const noRunner = await runQuickLaunchItem({ id: "x", name: "x", steps: [{ type: "call", expression: "A.b()" }] }, { root: dom });
    assert.match(noRunner.error, /缺少调用组件方法的执行器/);
  }

  // 7. 设置编辑器（createQuickLaunchEditor）：只留「打开扩展」和「点扩展里的按钮」，检查占位例子与编辑交互
  {
    const catalog = [
      { id: "ext_alpha", name: "假扩展甲", category: "工具", panel: false, dialog: true, detached: false },
      { id: "ext_beta", name: "假扩展乙", category: "效率", panel: true, dialog: false, detached: false },
    ];
    assert.deepEqual(defaultQuickLaunchStep(catalog, "open"), { type: "open", ext: "ext_alpha" });
    assert.deepEqual(defaultQuickLaunchStep(catalog, "click", "ext_beta"), {
      type: "click",
      ext: "ext_beta",
      text: "",
    });

    const doc = createFakeDom();
    const container = doc.createElement("div");
    const addButton = doc.createElement("button");
    let currentItems = [];

    const editor = createQuickLaunchEditor({
      container,
      addButton,
      getItems: () => currentItems,
      getCatalog: () => catalog,
      onSave: (next) => {
        currentItems = next;
      },
      doc,
    });
    editor.render();

    addButton.dispatch("click");
    assert.equal(currentItems.length, 1);
    assert.deepEqual(currentItems[0].steps, [{ type: "open", ext: "ext_alpha" }]);

    // 步骤类型下拉只包含 open 和 click
    const typeSelect = container.findAll((el) => el.className === "quick-launch-step-type")[0];
    assert.deepEqual(
      typeSelect.children.map((opt) => opt.value),
      ["open", "click", "call"]
    );

    // 点击「＋ 点扩展里的按钮」，检查占位文字并填入按钮文字
    const addClickBtn = container.findAll((el) => el.textContent === "＋ 点扩展里的按钮")[0];
    addClickBtn.dispatch("click");
    const textInput = container.findAll((el) => el.className === "quick-launch-step-text")[0];
    assert.equal(textInput.placeholder.includes("进入游戏模式"), true);
    textInput.value = "  确认执行  ";
    textInput.dispatch("change");

    assert.deepEqual(currentItems[0].steps, [
      { type: "open", ext: "ext_alpha" },
      { type: "click", ext: "ext_alpha", text: "确认执行" },
    ]);
  }

  // 8. 编排器的「调用组件方法」：按组件清单填模板、可改表达式、显示后台给的描述或语法错误
  {
    const components = [
      { component: "KeyMonitor", label: "键鼠监控", instances: null, methods: [
        { method: "be_read", access: "read", description: "读取", params: {}, required: [] },
        { method: "start", access: "use", description: "开启键鼠监控", params: {}, required: [] },
      ] },
      { component: "Shutdown", label: "定时关机/待机", instances: null, methods: [
        { method: "schedule", access: "use", description: "定时关机", required: ["action", "hours"],
          params: { action: { type: "string", enum: ["Shutdown", "Sleep"] }, hours: { type: "integer" } } },
      ] },
      { component: "YouTubeMusic", label: "YouTube Music", instances: [{ id: "p1", label: "工作" }, { id: "p2", label: "睡前" }],
        methods: [{ method: "play", access: "use", description: "播放", params: {}, required: [] }] },
    ];
    assert.equal(defaultCallExpression(components), "KeyMonitor.start()", "跳过 be_read");
    assert.equal(defaultCallExpression([]), "");
    assert.equal(methodExpressionTemplate(components[1], components[1].methods[0]), 'Shutdown.schedule(action="Shutdown", hours=0)');
    assert.equal(methodExpressionTemplate(components[2], components[2].methods[0]), 'YouTubeMusic("工作").play()');

    const doc = createFakeDom();
    const container = doc.createElement("div");
    const addButton = doc.createElement("button");
    let currentItems = [{ id: "ql_x", name: "测试", steps: [{ type: "open", ext: "ext_alpha" }] }];
    const checked = [];
    const editor = createQuickLaunchEditor({
      container,
      addButton,
      getItems: () => currentItems,
      getCatalog: () => [{ id: "ext_alpha", name: "假扩展甲" }],
      getComponents: () => components,
      checkExpression: async (expression) => {
        checked.push(expression);
        if (expression.includes("(((")) throw new Error("第 1 句：括号没配对");
        return { description: "开启键鼠监控", warnings: [] };
      },
      onSave: (next) => { currentItems = next; },
      doc,
    });
    editor.render();
    container.findAll((el) => el.textContent === "＋ 调用组件方法")[0].dispatch("click");
    assert.deepEqual(currentItems[0].steps[1], { type: "call", expression: "KeyMonitor.start()" });
    assert.equal(container.findAll((el) => el.className === "quick-launch-step-ext").length, 1, "call 步骤不显示扩展下拉");

    const methodSelect = container.findAll((el) => el.className === "quick-launch-step-method")[0];
    methodSelect.value = "Shutdown.schedule";
    methodSelect.dispatch("change");
    assert.deepEqual(currentItems[0].steps[1], { type: "call", expression: 'Shutdown.schedule(action="Shutdown", hours=0)' });

    const input = container.findAll((el) => el.className === "quick-launch-step-expression")[0];
    input.value = "  KeyMonitor.start(((  ";
    input.dispatch("change");
    assert.equal(currentItems[0].steps[1].expression, "KeyMonitor.start(((");
    await new Promise((resolve) => setTimeout(resolve, 0));
    const hint = container.findAll((el) => el.className === "quick-launch-step-hint")[0];
    assert.match(hint.textContent, /表达式有误：第 1 句：括号没配对/);
    assert.equal(hint.dataset.state, "error");
    assert.ok(checked.includes("KeyMonitor.start()"));
  }

  console.log(JSON.stringify({ result: "PASS" }));
})().catch((err) => {
  console.error(err);
  process.exit(1);
});
