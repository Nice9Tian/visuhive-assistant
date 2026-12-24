const assert = require("node:assert/strict");
const fs = require("node:fs/promises");
const path = require("node:path");
const { createServer } = require("node:http");
const { chromium } = require("../../web/testing_browser.cjs");

const here = __dirname;
const root = path.resolve(here, "..", "..");
const endpoint = (id, name, flow, current = false, extra = {}) => ({ id, name, flow, state: "active",
  containerId: "", bluetooth: false, defaultRoles: current ? ["console", "multimedia", "communications"] : [], ...extra });
// 已配对没连上的蓝牙音箱：unplugged；连上以后真端点的 id 可以不同，但容器相同
const jbl = endpoint("out-jbl", "扬声器 (JBL Go 3)", "output", false,
  { state: "unplugged", containerId: "{jbl}", bluetooth: true, deviceName: "JBL Go 3" });
let state = {
  endpoints: [endpoint("out-a", "Desk Speakers", "output", true), endpoint("out-b", "Bluetooth Speaker", "output"),
    endpoint("in-a", "Headset Microphone", "input", true), endpoint("in-b", "Microphone (NVIDIA Broadcast)", "input"), jbl],
  defaults: { output: endpoint("out-a", "Desk Speakers", "output", true), input: endpoint("in-a", "Headset Microphone", "input", true) },
  presets: [], bluetooth: { available: true, state: "On", radios: [{ name: "Bluetooth", state: "On" }] },
  broadcast: { installed: true, sourceControl: "app-only" }, applying: null,
};
/** 后台的规则：对组合的新操作清掉上一次的结果；进行中的切换留着 */
const clearFinished = () => { if (state.applying?.status !== "pending") state.applying = null; };
let sequence = 0;
const calls = [];

function responseFor(command, args) {
  calls.push({ command, args });
  if (command === "audio_control_get") return state;
  if (command === "audio_preset_save" || command === "audio_preset_mark_current") {
    const outputId = args.output_id || state.defaults.output.id;
    const inputId = args.input_id || state.defaults.input.id;
    const output = state.endpoints.find(e => e.id === outputId), input = state.endpoints.find(e => e.id === inputId);
    const item = { id: args.preset_id || `preset-${++sequence}`, name: args.name,
      outputId, outputName: output.name, outputContainerId: output.bluetooth ? output.containerId : "",
      inputId, inputName: input.name, inputContainerId: input.bluetooth ? input.containerId : "" };
    state.presets = [...state.presets.filter(p => p.id !== item.id), item]; clearFinished(); return item;
  }
  if (command === "audio_preset_apply") {
    const item = state.presets.find(p => p.id === args.preset_id);
    const output = state.endpoints.find(e => e.id === item.outputId), input = state.endpoints.find(e => e.id === item.inputId);
    if (output.state !== "active") {
      const message = `正在连接 ${output.deviceName}…`;
      state.applying = { presetId: item.id, status: "pending", message, notice: "" };
      return { status: "pending", presetId: item.id, preset: item, message, notice: "" };
    }
    state.defaults = { output, input };
    state.applying = { presetId: item.id, status: "applied", message: `已切换：${output.name} / ${input.name}`, notice: "" };
    return { status: "applied", preset: item, ...state.defaults };
  }
  if (command === "audio_preset_delete") { state.presets = state.presets.filter(p => p.id !== args.preset_id); clearFinished(); return { deleted: args.preset_id }; }
  if (command === "audio_bluetooth_set") { state.bluetooth = { available: true, state: args.enabled ? "On" : "Off", radios: [] }; return state.bluetooth; }
  throw new Error(`unknown ${command}`);
}

const api = `export async function call(cmd,args={}){const r=await fetch('/api/call',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({cmd,args})});const b=await r.json();if(!b.ok)throw new Error(b.error);return b.result}`;

/** 宿主 web/index.html 里的对话框片段，原样读出来放进测试页 */
async function hostDialog(id) {
  const html = await fs.readFile(path.join(root, "web", "index.html"), "utf8");
  const match = html.match(new RegExp(`<dialog id="${id}"[\\s\\S]*?</dialog>`));
  if (!match) throw new Error(`web/index.html 里没有 #${id}`);
  return match[0];
}

const types = { ".js": "text/javascript", ".css": "text/css" };
async function sendFile(res, file) {
  res.setHeader("Content-Type", types[path.extname(file)] || "application/octet-stream");
  res.end(await fs.readFile(file));
}

const server = createServer(async (req, res) => {
  try {
    const url = new URL(req.url, "http://localhost");
    if (url.pathname === "/api/call") {
      const chunks = []; for await (const chunk of req) chunks.push(chunk);
      const body = JSON.parse(Buffer.concat(chunks));
      try { res.end(JSON.stringify({ ok: true, result: responseFor(body.cmd, body.args || {}) })); }
      catch (error) { res.end(JSON.stringify({ ok: false, error: error.message })); }
      return;
    }
    if (url.pathname === "/api.js") { res.setHeader("Content-Type", "text/javascript"); return res.end(api); }
    // 宿主的真实模块和样式：/ui.js 就是 web/ui.js，/style.css 是 web/style.css（它 @import /theme/...）
    if (url.pathname === "/ui.js") return sendFile(res, path.join(root, "web", "ui.js"));
    if (url.pathname === "/style.css") return sendFile(res, path.join(root, "web", "style.css"));
    if (url.pathname.startsWith("/theme/")) {
      const file = path.resolve(root, "." + url.pathname);
      if (!file.startsWith(path.join(root, "theme") + path.sep)) { res.writeHead(403); return res.end(); }
      return sendFile(res, file);
    }
    if (url.pathname === "/ext/ui.js") return sendFile(res, path.join(here, "ui.js"));
    if (url.pathname === "/ext/style.css") return sendFile(res, path.join(here, "style.css"));
    if (url.pathname === "/") {
      const panel = await fs.readFile(path.join(here, "panel.html"), "utf8");
      const dialogs = (await hostDialog("prompt-dialog")) + (await hostDialog("confirm-dialog"));
      res.setHeader("Content-Type", "text/html; charset=utf-8");
      return res.end(`<!doctype html><meta charset="utf-8"><link rel="stylesheet" href="/style.css"><link rel="stylesheet" href="/ext/style.css"><style>body{background:#222;width:520px}.audio-panel{box-sizing:border-box;padding:16px;width:100%;container-type:inline-size}</style><body class="theme-B">${panel}${dialogs}<div id="toasts" aria-live="polite"></div><script type="module">import{init,onState}from'/ext/ui.js';window.pushState=onState;init();window.ready=true</script></body>`);
    }
    res.writeHead(404); res.end();
  } catch (error) { res.writeHead(500); res.end(String(error)); }
});

const called = (command) => calls.filter(item => item.command === command).length;
const currentCards = (page) => page.$$eval(".audio-preset.is-current", cards => cards.map(card =>
  ({ name: card.querySelector("strong").firstChild.textContent, aria: card.getAttribute("aria-current"),
    tag: card.querySelector(".audio-preset-tag")?.textContent })));
const isOpen = (locator) => locator.evaluate(dialog => dialog.open);
const card = (page, name) => page.locator(".audio-preset").filter({ has: page.locator("strong", { hasText: name }) });
const cardNote = (page, name) => card(page, name).evaluate(el => {
  const note = el.querySelector(".audio-preset-note");
  if (!note) return null;
  const probe = document.createElement("span"); probe.style.color = "var(--error)"; el.append(probe);
  const error = getComputedStyle(probe).color; probe.remove();
  return { text: note.textContent, state: note.dataset.state, isError: getComputedStyle(note).color === error };
});
// AUDIO_CONTROL_SHOTS=<目录> 时把关键画面存成截图（验收证据，不入库）
const shot = (page, name) => process.env.AUDIO_CONTROL_SHOTS
  ? page.locator(".audio-panel").screenshot({ path: path.join(process.env.AUDIO_CONTROL_SHOTS, name + ".png") }) : null;
const switchDisabled = (page, name) => card(page, name).getByRole("button", { name: "切换" }).isDisabled();

(async () => {
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  const browser = await chromium.launch({ headless: true, channel: "msedge" });
  try {
    const page = await browser.newPage({ viewport: { width: 520, height: 700 } });
    const errors = []; page.on("pageerror", error => errors.push(error.message));
    // 原生 prompt / confirm 在 WebView2 里不可靠，整个测试里一次都不能出现
    const nativeDialogs = []; page.on("dialog", dialog => { nativeDialogs.push(dialog.type()); dialog.dismiss().catch(() => {}); });
    await page.goto(`http://127.0.0.1:${server.address().port}`);
    await page.waitForFunction(() => window.ready && document.querySelector('[data-audio-output]').textContent === 'Desk Speakers');
    assert.equal(await page.locator("[data-audio-input]").textContent(), "Headset Microphone");
    assert.equal(await page.locator("[data-bluetooth-state]").textContent(), "已开启");
    assert.match(await page.locator("[data-broadcast-note]").textContent(), /Default device/);

    // 新建组合：宿主 dlg 对话框，有玻璃，标题能被宿主认作拖动把手
    const presetDialog = page.locator("#audio-preset-dialog");
    await page.locator("[data-preset-new]").click();
    const look = await presetDialog.evaluate(dialog => ({
      open: dialog.open, dlg: dialog.classList.contains("dlg"), wide: dialog.classList.contains("wide"),
      handle: getComputedStyle(dialog.querySelector("form > h3")).cursor,
      firstChild: dialog.firstElementChild.tagName, heading: dialog.firstElementChild.firstElementChild.tagName,
      glass: getComputedStyle(dialog, "::before").backgroundImage,
    }));
    const { glass, ...shape } = look;
    assert.deepEqual(shape, { open: true, dlg: true, wide: true, handle: "move", firstChild: "FORM", heading: "H3" });
    assert.notEqual(glass, "none");
    await page.locator('[name="name"]').fill("Broadcast Meeting");
    await page.locator('[name="output_id"]').selectOption("out-b");
    await page.locator('[name="input_id"]').selectOption("in-b");
    await page.getByRole("button", { name: "保存组合" }).click();
    await page.locator(".audio-preset").waitFor();
    assert.equal(await isOpen(presetDialog), false);
    assert.match(await page.locator(".audio-preset").innerText(), /Bluetooth Speaker.*NVIDIA Broadcast/s);
    assert.deepEqual(await currentCards(page), []);

    // 宿主的取消（data-close）关掉组合对话框，不保存
    await page.locator("[data-preset-new]").click();
    await presetDialog.getByRole("button", { name: "取消" }).click();
    assert.equal(await isOpen(presetDialog), false);
    assert.equal(called("audio_preset_save"), 1);

    // 切换：这张卡片成为唯一的当前组合
    await page.getByRole("button", { name: "切换" }).click();
    await page.waitForFunction(() => document.querySelector('[data-audio-output]').textContent === 'Bluetooth Speaker');
    assert.equal(await page.locator("[data-audio-input]").textContent(), "Microphone (NVIDIA Broadcast)");
    await page.waitForFunction(() => document.querySelectorAll(".audio-preset.is-current").length === 1);
    assert.deepEqual(await currentCards(page), [{ name: "Broadcast Meeting", aria: "true", tag: "当前" }]);

    // 标记当前设备：宿主取名框；取消、空名字都不调用后台
    const promptDialog = page.locator("#prompt-dialog");
    await page.locator("[data-preset-current]").click();
    await page.waitForFunction(() => document.querySelector("#prompt-dialog").open);
    assert.equal(await page.locator("#prompt-title").textContent(), "标记当前设备");
    assert.equal(await page.locator("#prompt-label").textContent(), "给当前扬声器和麦克风组合起一个名称");
    await promptDialog.getByRole("button", { name: "取消" }).click();
    assert.equal(await isOpen(promptDialog), false);
    await page.locator("[data-preset-current]").click();
    await page.locator("#prompt-input").fill("   ");
    await page.locator("#prompt-ok").click();
    await page.waitForTimeout(150);
    assert.equal(called("audio_preset_mark_current"), 0);
    await page.locator("[data-preset-current]").click();
    await page.locator("#prompt-input").fill("Current Pair");
    await page.locator("#prompt-input").press("Enter");
    await page.waitForFunction(() => document.querySelectorAll('.audio-preset').length === 2);
    assert.deepEqual(calls.filter(item => item.command === "audio_preset_mark_current").map(item => item.args), [{ name: "Current Pair" }]);
    assert.deepEqual((await currentCards(page)).map(item => item.name), ["Broadcast Meeting", "Current Pair"]);

    // onState 推来别的默认设备：高亮按最新默认设备重算
    await page.evaluate(next => window.pushState({ audioControl: next }),
      { ...state, defaults: { output: state.endpoints[0], input: state.endpoints[2] } });
    assert.deepEqual(await currentCards(page), []);
    await page.evaluate(next => window.pushState({ audioControl: next }), state);
    assert.equal((await currentCards(page)).length, 2);

    // 删除：宿主确认框；Esc 取消不删，确定才删
    const confirmDialog = page.locator("#confirm-dialog");
    await page.locator(".audio-preset").first().getByRole("button", { name: "删除" }).click();
    await page.waitForFunction(() => document.querySelector("#confirm-dialog").open);
    const confirmLook = await confirmDialog.evaluate(dialog => ({ dlg: dialog.classList.contains("dlg"),
      glass: getComputedStyle(dialog, "::before").backgroundImage, title: dialog.querySelector("h3").textContent,
      text: dialog.querySelector("#confirm-text").textContent, ok: dialog.querySelector("#confirm-ok").textContent }));
    assert.equal(confirmLook.dlg, true);
    assert.notEqual(confirmLook.glass, "none");
    assert.deepEqual({ title: confirmLook.title, text: confirmLook.text, ok: confirmLook.ok },
      { title: "删除声音组合", text: "删除声音组合“Broadcast Meeting”？", ok: "删除" });
    await page.keyboard.press("Escape");
    await page.waitForFunction(() => !document.querySelector("#confirm-dialog").open);
    await page.waitForTimeout(150);
    assert.equal(called("audio_preset_delete"), 0);
    assert.equal(await page.locator(".audio-preset").count(), 2);
    await page.locator(".audio-preset").first().getByRole("button", { name: "删除" }).click();
    await page.locator("#confirm-ok").click();
    await page.waitForFunction(() => document.querySelectorAll('.audio-preset').length === 1);
    assert.equal(called("audio_preset_delete"), 1);

    // 蓝牙开关：宿主确认框；取消不动，确定才关
    await page.locator("[data-bluetooth-toggle]").click();
    await page.waitForFunction(() => document.querySelector("#confirm-dialog").open);
    assert.equal(await page.locator("#confirm-title").textContent(), "关闭蓝牙");
    assert.equal(await page.locator("#confirm-ok").textContent(), "关闭");
    await confirmDialog.getByRole("button", { name: "取消" }).click();
    await page.waitForTimeout(150);
    assert.equal(called("audio_bluetooth_set"), 0);
    await page.locator("[data-bluetooth-toggle]").click();
    await page.locator("#confirm-ok").click();
    await page.waitForFunction(() => document.querySelector('[data-bluetooth-state]').textContent === '已关闭');
    assert.ok(calls.some(call => call.command === "audio_bluetooth_set" && call.args.enabled === false));

    // 未连接的蓝牙音箱：下拉框里标「（未连接）」，可以选进组合
    await page.locator("[data-preset-new]").click();
    assert.deepEqual(await page.locator('[name="output_id"] option').allTextContents(),
      ["Desk Speakers", "Bluetooth Speaker", "扬声器 (JBL Go 3)（未连接）"]);
    assert.deepEqual(await page.locator('[name="input_id"] option').allTextContents(),
      ["Headset Microphone", "Microphone (NVIDIA Broadcast)"]);
    await page.locator('[name="name"]').fill("日常组合");
    await page.locator('[name="output_id"]').selectOption("out-jbl");
    await page.locator('[name="input_id"]').selectOption("in-a");
    await page.getByRole("button", { name: "保存组合" }).click();
    await card(page, "日常组合").waitFor();
    assert.equal(state.presets.find(p => p.name === "日常组合").outputContainerId, "{jbl}");
    const dailyId = state.presets.find(p => p.name === "日常组合").id;

    // 切换：后台返回 pending，卡片上写「正在连接 JBL Go 3…」，这张卡片的切换按钮禁用，别的卡片不受影响
    await card(page, "日常组合").getByRole("button", { name: "切换" }).click();
    await page.waitForFunction(() => document.querySelector(".audio-preset-note"));
    assert.deepEqual(await cardNote(page, "日常组合"), { text: "正在连接 JBL Go 3…", state: "pending", isError: false });
    assert.equal(await switchDisabled(page, "日常组合"), true);
    assert.equal(await switchDisabled(page, "Current Pair"), false);
    assert.equal(await cardNote(page, "Current Pair"), null);
    await shot(page, "card-pending");

    // 推送 failed：卡片写「找不到设备，切换失败」（主题错误色），切换按钮恢复；刷新后仍在
    state.applying = { presetId: dailyId, status: "failed", message: "找不到设备，切换失败", notice: "" };
    await page.evaluate(next => window.pushState({ audioControl: next }), state);
    assert.deepEqual(await cardNote(page, "日常组合"), { text: "找不到设备，切换失败", state: "failed", isError: true });
    assert.equal(await switchDisabled(page, "日常组合"), false);
    await shot(page, "card-failed");
    await page.locator("[data-audio-refresh]").click();
    await page.waitForFunction(() => document.querySelector(".audio-status").textContent === "设备状态已刷新");
    assert.equal(await page.locator("[data-audio-refresh]").isDisabled(), false);  // 刷新完按钮要恢复
    assert.deepEqual(await cardNote(page, "日常组合"), { text: "找不到设备，切换失败", state: "failed", isError: true });

    // 再切一次：回到「正在连接」；推送 applied，真端点 id 和组合里存的不同但同一个容器 → 卡片文字清掉、高亮、状态栏报已切换
    await card(page, "日常组合").getByRole("button", { name: "切换" }).click();
    await page.waitForFunction(() => document.querySelector(".audio-preset-note")?.dataset.state === "pending");
    const real = endpoint("out-jbl-2", "扬声器 (2- JBL Go 3)", "output", true, { containerId: "{jbl}", bluetooth: true, deviceName: "JBL Go 3" });
    state.endpoints = [...state.endpoints.filter(e => e.id !== "out-jbl"), real];
    state.defaults = { output: real, input: state.endpoints.find(e => e.id === "in-a") };
    state.applying = { presetId: dailyId, status: "applied", message: "已切换：扬声器 (2- JBL Go 3) / Headset Microphone", notice: "" };
    await page.evaluate(next => window.pushState({ audioControl: next }), state);
    assert.equal(await cardNote(page, "日常组合"), null);
    assert.deepEqual(await currentCards(page), [{ name: "日常组合", aria: "true", tag: "当前" }]);
    assert.equal(await page.locator(".audio-status").textContent(), "已切换：扬声器 (2- JBL Go 3) / Headset Microphone");
    await shot(page, "card-applied");

    // failed 一直留到下一次对组合的操作：这里是保存另一条组合
    state.applying = { presetId: dailyId, status: "failed", message: "找不到设备，切换失败", notice: "" };
    await page.evaluate(next => window.pushState({ audioControl: next }), state);
    assert.equal((await cardNote(page, "日常组合")).state, "failed");
    await card(page, "Current Pair").getByRole("button", { name: "编辑" }).click();
    await page.getByRole("button", { name: "保存组合" }).click();
    await page.waitForFunction(() => !document.querySelector(".audio-preset-note"));
    assert.equal(state.applying, null);

    // 分页比内容矮（用户的自由布局 289×360，宿主给定高度并 overflow: hidden）：中间 .audio-body 自己滚，
    // 滚轮滚到底后最后一张组合卡片完整可见、「切换」按得到；标题栏、状态栏不动，分页本身不滚
    state.presets = [...state.presets, { id: "preset-desk", name: "桌面组合", outputId: "out-a", outputName: "Desk Speakers",
      outputContainerId: "", inputId: "in-a", inputName: "Headset Microphone", inputContainerId: "" }];
    await page.evaluate(next => window.pushState({ audioControl: next }), state);
    assert.equal(await page.locator(".audio-preset").count(), 3);
    const panel = page.locator(".audio-panel");
    const roomy = await panel.evaluate(el => { const body = el.querySelector(".audio-body");
      const head = el.querySelector(".audio-head").getBoundingClientRect(), row = body.querySelector(".audio-current").getBoundingClientRect();
      return { scrolls: body.scrollHeight > body.clientHeight, left: row.left === head.left, right: row.right === head.right }; });
    // 分页够高时不出现滚动；内容左右边缘和标题栏对齐（滚动条槽不挤窄内容）
    assert.deepEqual(roomy, { scrolls: false, left: true, right: true });
    await panel.evaluate(el => Object.assign(el.style, { width: "289px", height: "360px", minHeight: "0", padding: "12px 16px 16px", overflow: "hidden" }));
    const fixed = () => panel.evaluate(el => {
      const top = (selector) => Math.round(el.querySelector(selector).getBoundingClientRect().top);
      const body = el.querySelector(".audio-body");
      return { head: top(".audio-head"), status: top(".audio-status"), panelScroll: el.scrollTop,
        scrollHeight: body.scrollHeight, clientHeight: body.clientHeight, bodyScroll: body.scrollTop };
    });
    const before = await fixed();
    assert.ok(before.scrollHeight > before.clientHeight, `audio-body 应能滚动：${JSON.stringify(before)}`);
    await shot(page, "panel-289x360-top");
    const bodyBox = await page.locator(".audio-body").boundingBox();
    await page.mouse.move(bodyBox.x + bodyBox.width / 2, bodyBox.y + bodyBox.height / 2);
    for (let i = 0; i < 12; i++) await page.mouse.wheel(0, 200);
    await page.waitForFunction(() => { const b = document.querySelector(".audio-body"); return b.scrollTop + b.clientHeight >= b.scrollHeight - 1; });
    const after = await fixed();
    assert.ok(after.bodyScroll > 0);
    assert.deepEqual({ head: after.head, status: after.status, panelScroll: after.panelScroll },
      { head: before.head, status: before.status, panelScroll: 0 });
    const lastCard = page.locator(".audio-preset").last();
    const visible = await lastCard.evaluate(card => {
      const r = card.getBoundingClientRect(), b = card.closest(".audio-body").getBoundingClientRect();
      const p = card.closest(".audio-panel").getBoundingClientRect();
      const button = [...card.querySelectorAll("button")].find(item => item.textContent === "切换");
      const br = button.getBoundingClientRect();
      const hit = document.elementFromPoint(br.x + br.width / 2, br.y + br.height / 2);
      return { name: card.querySelector("strong").firstChild.textContent,
        inside: r.top >= b.top - 0.5 && r.bottom <= b.bottom + 0.5 && r.bottom <= p.bottom && r.left >= p.left && r.right <= p.right,
        hit: button === hit || button.contains(hit), disabled: button.disabled, x: br.x + br.width / 2, y: br.y + br.height / 2 };
    });
    assert.deepEqual({ name: visible.name, inside: visible.inside, hit: visible.hit, disabled: visible.disabled },
      { name: "桌面组合", inside: true, hit: true, disabled: false });
    await shot(page, "panel-289x360-scrolled");
    const applies = called("audio_preset_apply");
    await page.mouse.click(visible.x, visible.y);  // 按坐标点，不让 Playwright 自动滚动掩盖问题
    await page.waitForFunction(() => document.querySelector(".audio-status").textContent.startsWith("已切换"));
    assert.equal(called("audio_preset_apply"), applies + 1);
    assert.equal(calls.filter(item => item.command === "audio_preset_apply").at(-1).args.preset_id, "preset-desk");
    await panel.evaluate(el => el.removeAttribute("style"));

    await page.setViewportSize({ width: 330, height: 700 });
    await page.evaluate(() => { document.body.style.width = "330px"; });
    assert.equal(await page.locator(".audio-panel").evaluate(el => el.scrollWidth > el.clientWidth + 1), false);
    assert.deepEqual(nativeDialogs, []);
    assert.deepEqual(errors, []);
    console.log(JSON.stringify({ result: "PASS", calls: calls.map(item => item.command), presets: state.presets.length,
      checks: ["defaults", "broadcast disclosure", "host dlg glass + drag handle", "create/cancel/apply",
        "current highlight (apply, mark, onState)", "mark current via host prompt (cancel/empty/enter)",
        "delete via host confirm (esc/ok)", "bluetooth via host confirm (cancel/ok)",
        "unconnected option label", "pending card text + disabled switch", "failed card text (theme error color, kept on refresh)", "refresh button re-enabled",
        "applied clears card + container highlight", "failed cleared by next preset operation",
        "289x360 panel: audio-body wheel-scrolls to last card, head/status fixed",
        "no native dialogs", "narrow layout"] }));
  } finally { await browser.close(); server.close(); }
})().catch(error => { console.error(error); server.close(); process.exitCode = 1; });
