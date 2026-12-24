// 左侧窗口任务栏的浏览器测试：真实宿主 layout / hittest，/stick.js 换成桩（钉住关系和 pinWindow 由测试控制），
// 窗口名单用伪造的 winauto-host-snapshot 推进来。
const { chromium } = require('../../web/testing_browser.cjs');
const { createServer } = require('node:http');
const fs = require('node:fs/promises');
const path = require('node:path');
const assert = require('node:assert/strict');
const root = path.resolve(__dirname, '../..');
const output = process.env.NAV_QA_DIR || path.join(require('node:os').tmpdir(), 'winauto-navigation-qa');

// pinWindow 和真的一样：建一块分页（layout.addWidget）、记进钉住名单、返回分页 id
const STICK_STUB = `
  import * as layout from '/layout.js';
  window.pinned = []; window.pinCalls = []; window.pinDelay = 0; window.pinFail = '';
  export function pinnedWindows() { return window.pinned.map(item => ({ ...item })); }
  export async function pinWindow(hwnd) {
    window.pinCalls.push(hwnd);
    await new Promise(resolve => setTimeout(resolve, window.pinDelay));
    if (window.pinFail) throw new Error(window.pinFail);
    const win = window.windows.find(w => w.hwnd === hwnd);
    const id = 'stick:w' + hwnd;
    const el = document.createElement('section'); el.className = 'table-panel sample'; el.dataset.widgetId = id; el.innerHTML = '<h2>' + win.title + '</h2>';
    document.querySelector('main').append(el);
    window.pinned.push({ pageId: id, hwnd, label: 'app' + hwnd, title: win.title, exe: win.exe, released: false, dead: false });
    win.managed = true;
    layout.addWidget({ id, label: 'app' + hwnd, el }, { w: 420, h: 260 }, 'free');
    return id;
  }
`;

const PAGE = `<!doctype html><html lang="zh-CN"><meta charset="utf-8"><link rel="stylesheet" href="/style.css"><link rel="stylesheet" href="/ext/navigation/style.css">
<style>body{background:#1b2733}main{height:3600px}.sample{padding:25px;font-size:16px}.sample h2{font-size:22px;color:var(--text)}</style>
<body class="theme-B"><header class="topbar"><h1>窗口任务栏验收</h1></header><main>
<section class="table-panel sample" data-widget-id="panel:table"><h2>AI 记事本</h2></section>
<section class="table-panel sample" data-widget-id="stick:home"><h2>窗口设置</h2></section>
<section class="table-panel sample" data-widget-id="stick:a"><h2>钉住的记事本</h2></section>
<section class="table-panel sample" data-widget-id="panel:ai_voice"><h2>AI_chat</h2><textarea aria-label="对话输入">这里仍可编辑。</textarea></section>
<section class="table-panel sample" data-widget-id="stick:b"><h2>放成独立窗口的</h2></section>
</main>__NAV__<div id="toasts"></div>
<script type="module">
import * as layout from '/layout.js';
import * as stick from '/stick.js';
import * as navigation from '/ext/navigation/ui.js';
import * as hittest from '/hittest.js';
window.hits = [];
window.__TAURI__ = { core: { invoke: async (name, args) => { if (name === 'set_hit_regions') window.hits.push(args.regions); } } };
window.pinned.push(
  { pageId: 'stick:a', hwnd: 101, label: 'notepad', title: '记事本 - a.txt', exe: 'C:\\\\Windows\\\\notepad.exe', released: false, dead: false },
  { pageId: 'stick:b', hwnd: 505, label: 'mspaint', title: '画图', exe: 'C:\\\\Windows\\\\mspaint.exe', released: true, dead: false });
window.windows = [
  { hwnd: 101, title: '记事本 - a.txt', exe: 'C:\\\\Windows\\\\notepad.exe', visible: true, managed: true, attachable: false },
  { hwnd: 202, title: 'Visual Studio Code', exe: 'C:\\\\Apps\\\\Code.exe', visible: true, attachable: true },
  { hwnd: 303, title: '最小化的窗口', exe: 'C:\\\\Apps\\\\min.exe', visible: true, minimized: true, attachable: false },
  { hwnd: 404, title: '工具窗口', exe: 'C:\\\\Apps\\\\tool.exe', visible: true, toolWindow: true, attachable: false },
  { hwnd: 505, title: '画图', exe: 'C:\\\\Windows\\\\mspaint.exe', visible: true, attachable: true },
  { hwnd: 606, title: '', exe: 'C:\\\\Apps\\\\untitled.exe', visible: true, minimized: true, attachable: false },
];
navigation.init();
const ids = ['panel:table', 'stick:home', 'stick:a', 'panel:ai_voice', 'stick:b'];
const labels = ['AI 记事本', '窗口设置', 'notepad', 'AI_chat', 'mspaint'];
layout.setup({ items: ids.map((id, i) => ({ id, label: labels[i], el: document.querySelector('[data-widget-id="' + id + '"]') })),
  saved: { layout: Object.fromEntries(ids.map((id, i) => [id, { x: 22, y: [24, 420, 2400, 1300, 860][i], w: 460, h: 260 }])) }, geometry: () => null });
hittest.setup();
window.layout = layout;
window.navEvents = []; window.hubRequests = []; window.quotes = [];
for (const type of ['winauto-navigation-start', 'winauto-navigation-end']) document.addEventListener(type, event => window.navEvents.push({ type, ...event.detail }));
document.addEventListener('winauto-hub-send-request', event => window.hubRequests.push(event.detail));
window.publish = () => window.dispatchEvent(new CustomEvent('winauto-host-snapshot', { detail: { pages: layout.snapshot(), windows: window.windows } }));
window.publish();
</script>`;

const server = createServer(async (req, res) => {
  try {
    const url = new URL(req.url, 'http://localhost');
    if (url.pathname === '/api/events') { res.writeHead(200, { 'Content-Type': 'text/event-stream' }); res.end(); return; }
    if (url.pathname === '/api/call') { res.setHeader('Content-Type', 'application/json'); res.end(JSON.stringify({ ok: true, result: {} })); return; }
    if (url.pathname === '/stick/icon') { res.writeHead(404); res.end(); return; }
    if (url.pathname === '/stick.js') { res.setHeader('Content-Type', 'text/javascript'); res.end(STICK_STUB); return; }
    if (url.pathname === '/') {
      const nav = await fs.readFile(path.join(__dirname, 'navigation.html'), 'utf8');
      res.setHeader('Content-Type', 'text/html; charset=utf-8');
      res.end(PAGE.replace('__NAV__', nav)); return;
    }
    const rel = url.pathname.startsWith('/ext/navigation/') ? 'extension/navigation/' + url.pathname.slice('/ext/navigation/'.length) : (url.pathname.startsWith('/theme/') ? '' : 'web/') + url.pathname.slice(1);
    const file = path.resolve(root, rel);
    if (!file.startsWith(root + path.sep)) { res.writeHead(403); res.end(); return; }
    res.setHeader('Content-Type', file.endsWith('.css') ? 'text/css' : 'text/javascript'); res.end(await fs.readFile(file));
  } catch (error) { res.writeHead(500); res.end(String(error)); }
});

(async () => {
  await fs.mkdir(output, { recursive: true });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const browser = await chromium.launch({ headless: true, channel: 'msedge' });
  try {
    const page = await browser.newPage({ viewport: { width: 900, height: 700 } });
    const errors = []; page.on('pageerror', error => errors.push(error.message));
    await page.goto(`http://127.0.0.1:${server.address().port}`);
    const nav = page.getByRole('navigation', { name: '窗口任务栏' });
    await nav.waitFor();
    const menu = page.locator('.viewport-window-menu');
    const entries = () => page.evaluate(() => [...document.querySelectorAll('.viewport-nav-list > *')]
      .map(node => node.classList.contains('viewport-nav-sep') ? '|' : `${node.dataset.state}:${node.dataset.pageId || node.dataset.hwnd}`));

    // 名单：钉住的按分页纵向位置排在上面（独立窗口的也算），分隔线下是没钉住、能钉的；分页本身、工具窗口、无标题窗口不列
    assert.deepEqual(await entries(), ['released:stick:b', 'pinned:stick:a', '|', 'free:202', 'free:303']);
    assert.equal(await nav.locator('.viewport-nav-count').textContent(), '4');
    assert.equal(await nav.locator('[data-page-id="stick:home"], [data-page-id="panel:table"]').count(), 0, 'widget pages are not listed');

    const rail = await nav.boundingBox(), first = await page.locator('[data-widget-id="panel:table"]').boundingBox();
    assert.ok(first.x >= rail.x + rail.width + 12, 'host gutter separates rail and page');
    await page.waitForFunction(() => window.hits.some(regions => Array.isArray(regions) && regions.some(r => r[0] <= 5 && r[2] >= 44 && r[1] <= 76 && r[3] > 500)));
    await nav.locator('[data-hwnd="202"]').hover();
    assert.match(await page.locator('#viewport-nav-tooltip').textContent(), /Visual Studio Code · 没钉住/);
    await page.screenshot({ path: path.join(output, 'top.png') });

    // 点钉住的：平滑滚到它的分页，到达后高亮
    await nav.locator('[data-page-id="stick:a"]').click();
    await page.waitForTimeout(100);
    const intermediateY = await page.evaluate(() => scrollY);
    const targetY = await page.evaluate(() => window.navEvents.at(-1).targetY);
    assert.ok(intermediateY > 0 && intermediateY < targetY, 'long jump has intermediate scroll positions');
    await page.waitForFunction(() => window.navEvents.some(e => e.id === 'stick:a' && e.status === 'completed'));
    await page.waitForFunction(() => document.querySelector('[data-page-id="stick:a"]').getAttribute('aria-current') === 'location');
    assert.equal(await page.locator('.viewport-arrival').count(), 1);
    await page.screenshot({ path: path.join(output, 'arrival.png') });

    // 点没钉住的：钉成分页（连点只钉一次），再滚过去；它搬到上半
    await page.evaluate(() => { window.navEvents = []; window.pinDelay = 150; });
    await nav.locator('[data-hwnd="202"]').click();
    await nav.locator('[data-hwnd="202"]').click();
    await page.waitForFunction(() => window.navEvents.some(e => e.id === 'stick:w202' && e.status === 'completed'));
    assert.deepEqual(await page.evaluate(() => window.pinCalls), [202], 'double click pins once');
    await page.evaluate(() => window.publish());
    assert.ok((await entries()).includes('pinned:stick:w202'));
    assert.ok(!(await entries()).includes('free:202'));

    // 右键：标题、「钉成分页」，引用到 AI 对话（没人收就提示，有人收就带上句柄）
    await nav.locator('[data-hwnd="303"]').click({ button: 'right' });
    assert.equal(await menu.isHidden(), false);
    assert.equal(await menu.locator('[data-menu-title]').textContent(), '最小化的窗口');
    assert.equal(await menu.locator('[data-action="open"]').textContent(), '钉成分页');
    await page.screenshot({ path: path.join(output, 'menu.png') });
    await menu.locator('[data-action="quote"]').click();
    assert.equal(await menu.isHidden(), true);
    await page.waitForFunction(() => document.querySelector('#toasts').textContent.includes('没有可用的 AI 对话输入框'));
    await page.evaluate(() => document.addEventListener('winauto-chat-quote', event => { event.preventDefault(); window.quotes.push(event.detail); }));
    await nav.locator('[data-hwnd="303"]').click({ button: 'right' });
    await menu.locator('[data-action="quote"]').click();
    const quoted = await page.evaluate(() => window.quotes.at(-1));
    assert.equal(quoted.text, '窗口：最小化的窗口\n程序 min，hwnd 303，还没钉住');
    assert.deepEqual(quoted.window, { hwnd: 303, pageId: null, title: '最小化的窗口', exe: 'C:\\Apps\\min.exe' });
    await nav.locator('[data-page-id="stick:a"]').click({ button: 'right' });
    assert.equal(await menu.locator('[data-action="open"]').textContent(), '跳转到分页');
    await menu.locator('[data-action="quote"]').click();
    assert.equal(await page.evaluate(() => window.quotes.at(-1).text), '窗口：记事本 - a.txt\n程序 notepad，hwnd 101，分页 stick:a');

    // 发送到 Hub：没钉住的先钉住，再交给宿主的 Send to Hub
    await nav.locator('[data-hwnd="303"]').click({ button: 'right' });
    await menu.locator('[data-action="hub"]').click();
    await page.waitForFunction(() => window.hubRequests.length === 1);
    assert.deepEqual(await page.evaluate(() => window.hubRequests[0]), { id: 'stick:w303', label: 'app303' });
    assert.deepEqual(await page.evaluate(() => window.pinCalls), [202, 303]);

    // 钉不上：提示原因，名单不变
    await page.evaluate(() => { window.pinFail = '窗口拒绝附着'; window.windows.push({ hwnd: 707, title: '拒绝的窗口', exe: 'C:\\Apps\\deny.exe', visible: true, attachable: true }); window.publish(); });
    await nav.locator('[data-hwnd="707"]').click();
    await page.waitForFunction(() => document.querySelector('#toasts').textContent.includes('钉住窗口失败：窗口拒绝附着'));
    assert.ok((await entries()).includes('free:707'));
    await page.evaluate(() => { window.pinFail = ''; });

    // 窗口关掉了就从名单里消失
    await page.evaluate(() => { window.windows = window.windows.filter(w => w.hwnd !== 707); window.publish(); });
    assert.ok(!(await entries()).includes('free:707'));

    // 滚轮接管导航，不闪到达
    await page.evaluate(() => { window.layout.navigateTo('panel:table', 'auto'); window.navEvents = []; });
    await nav.locator('[data-page-id="stick:a"]').click();
    await page.mouse.move(600, 350); await page.mouse.wheel(0, -120);
    await page.waitForFunction(() => window.navEvents.some(e => e.status === 'canceled' && e.reason === 'user-input'));
    assert.equal(await nav.locator('[data-pending="true"]').count(), 0);
    await page.waitForFunction(() => new Promise(resolve => { const y = scrollY; setTimeout(() => resolve(scrollY === y), 200); }));  // 等滚轮自己的平滑滚动停下

    // 减少动态效果；跳转后页面里的输入框照常能输入
    await page.emulateMedia({ reducedMotion: 'reduce' });
    await page.evaluate(() => { window.navEvents = []; });
    await nav.locator('[data-page-id="stick:b"]').click();
    await page.waitForFunction(() => window.navEvents.some(e => e.status === 'completed'));
    assert.equal(await page.evaluate(() => window.navEvents[0].behavior), 'auto');
    await page.getByRole('textbox', { name: '对话输入' }).fill('跳转之后仍可输入。');

    // 键盘：上下、Home、End 移动，菜单键打开右键菜单，Esc 收起并回到按钮
    await nav.locator('.viewport-nav-list button').first().focus();
    await page.keyboard.press('End');
    assert.ok(await page.evaluate(() => document.activeElement === [...document.querySelectorAll('.viewport-nav-list button')].at(-1)), 'End focuses the last window');
    await page.keyboard.press('Home');
    await page.keyboard.press('ArrowDown');
    const second = await page.evaluate(() => document.activeElement.dataset.pageId);
    await page.keyboard.press('Shift+F10');
    assert.equal(await menu.isHidden(), false);
    await page.keyboard.press('Escape');
    assert.equal(await menu.isHidden(), true);
    assert.equal(await page.evaluate(() => document.activeElement.dataset.pageId), second);

    // 分页被隐藏就不列，恢复就回来
    const before = (await entries()).length;
    await page.evaluate(() => window.layout.setVisible('stick:a', false));
    assert.equal((await entries()).length, before - 1);
    await page.evaluate(() => window.layout.setVisible('stick:a', true));
    assert.equal((await entries()).length, before);

    await page.setViewportSize({ width: 520, height: 330 });
    await page.screenshot({ path: path.join(output, 'compact.png') });
    assert.deepEqual(errors, []);
    const report = { result: 'PASS', checks: ['pinned / free window list from host snapshot', 'widget pages and tool windows excluded', 'host gutter no overlap', 'overlay included in hit-test payload', 'click pinned jumps with arrival', 'click free pins once then jumps', 'context menu quote with and without receiver', 'send to hub pins first', 'pin failure toast', 'closed windows drop out', 'wheel cancellation', 'reduced motion', 'keyboard and context-menu key', 'hide/restore list', 'short viewport', 'no page errors'], limitation: 'stick.js is stubbed; native pinning, real window enumeration and Tauri hit testing not exercised', output };
    await fs.writeFile(path.join(output, 'report.json'), JSON.stringify(report, null, 2)); console.log(JSON.stringify(report));
  } finally { await browser.close(); }
})().catch(error => { console.error(error); process.exitCode = 1; }).finally(() => { server.close(); server.closeAllConnections(); });
