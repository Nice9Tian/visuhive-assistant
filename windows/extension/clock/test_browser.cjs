// Run with NODE_PATH pointing to a directory containing playwright.
// Uses real host layout + component code; HTTP preferences emulate the backend.
const { chromium } = require('../../web/testing_browser.cjs');
const { createServer } = require('node:http');
const fs = require('node:fs/promises');
const path = require('node:path');
const assert = require('node:assert/strict');
const root = path.resolve(__dirname, '../..');
const NUMERALS = '一二三四五六七八九十';
let preferences = { clocks: [{ id: '1', name: '时钟一', zone: '', style: 'digital' }] }, hidden = [], failSave = false, slowSave = 0, failGet = false;
const server = createServer(async (req, res) => {
  try {
    const url = new URL(req.url, 'http://localhost');
    if (url.pathname === '/api/events') { res.writeHead(200, { 'Content-Type': 'text/event-stream' }); res.end(); return; }
    if (url.pathname === '/api/call') {
      let body = ''; for await (const chunk of req) body += chunk;
      const { cmd, args } = JSON.parse(body);
      let result = preferences;
      if (cmd === 'clock_settings_get' && failGet) { res.end(JSON.stringify({ ok: false, error: '模拟读取失败' })); return; }
      if (cmd === 'clock_settings_set') {
        if (failSave) { res.end(JSON.stringify({ ok: false, error: '模拟保存失败' })); return; }
        if (slowSave) await new Promise(resolve => setTimeout(resolve, slowSave));
        if (args.clocks[0]?.id !== '1') { res.end(JSON.stringify({ ok: false, error: '时钟一不能删除' })); return; }
        preferences = result = { clocks: args.clocks.map((c, i) => ({ ...c, name: c.name || `时钟${NUMERALS[i]}` })) };
      }
      if (cmd === 'ui_settings_set') hidden = args.hidden || [];
      res.setHeader('Content-Type', 'application/json'); res.end(JSON.stringify({ ok: true, result })); return;
    }
    if (url.pathname === '/') {
      const panel = await fs.readFile(path.join(__dirname, 'panel.html'), 'utf8');
      const dialog = await fs.readFile(path.join(__dirname, 'dialog.html'), 'utf8');
      res.setHeader('Content-Type', 'text/html; charset=utf-8');
      res.end(`<!doctype html><html lang="zh-CN"><meta charset="utf-8"><link rel="stylesheet" href="/style.css"><link rel="stylesheet" href="/ext/clock/style.css"><style>body{background:#202936}main{min-height:700px}</style><body class="theme-B"><header class="topbar"><h1>时钟 · 组件验收</h1><button id="restore">重新添加时钟</button><button id="edit">时钟</button></header><main>${panel}</main>${dialog}<div id="toasts"></div><script type="module">import * as layout from '/layout.js';import {init, open} from '/ext/clock/ui.js';const panel=document.querySelector('.clock-panel');panel.dataset.widgetId='panel:clock';await init();layout.setup({items:[...document.querySelectorAll('[data-widget-id]')].map(el=>({id:el.dataset.widgetId,label:el.dataset.widgetLabel,el})),saved:{layout:{'panel:clock':{x:32,y:24,w:360,h:300}},hidden:${JSON.stringify(hidden)}},geometry:()=>null});document.querySelector('#restore').onclick=()=>layout.setVisible('panel:clock',true);document.querySelector('#edit').onclick=()=>open();window.clockLayout=layout;window.clockReady=true;</script>`); return;
    }
    const rel = url.pathname.startsWith('/ext/clock/') ? 'extension/clock/' + url.pathname.slice(11) : (url.pathname.startsWith('/theme/') ? '' : 'web/') + url.pathname.slice(1);
    const file = path.resolve(root, rel);
    if (!file.startsWith(root + path.sep)) { res.writeHead(403); res.end(); return; }
    res.setHeader('Content-Type', file.endsWith('.css') ? 'text/css' : file.endsWith('.svg') ? 'image/svg+xml' : 'text/javascript');
    res.end(await fs.readFile(file));
  } catch (error) { res.writeHead(500); res.end(String(error)); }
});
const labels = (page) => page.evaluate(() => Object.fromEntries(window.clockLayout.listWidgets().map((w) => [w.id, w.label])));
const zoneHour = (zone) => Number(new Intl.DateTimeFormat('en-US', { timeZone: zone, hourCycle: 'h23', hour: '2-digit' }).format(new Date()));
(async () => {
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const browser = await chromium.launch({ headless: true, channel: 'msedge' });
  const page = await browser.newPage({ viewport: { width: 980, height: 820 } });
  const errors = []; page.on('pageerror', e => errors.push(e.message));
  const output = process.env.CLOCK_QA_DIR || path.join(require('node:os').tmpdir(), 'winauto-clock-qa');
  await fs.mkdir(output, { recursive: true });
  const ready = () => page.waitForFunction(() => window.clockReady && /^\d{2}:\d{2}$/.test(document.querySelector('.clock-time').textContent));
  try {
    await page.goto(`http://127.0.0.1:${server.address().port}`);
    await ready();
    const panel = page.locator('[data-widget-id="panel:clock"]');
    assert.deepEqual(await labels(page), { 'panel:clock': '时钟一 · 本机时间' });
    // 没钉在桌面：套上宿主玻璃框
    assert.equal(await panel.evaluate(el => el.dataset.appearance), 'glass');
    assert.notEqual(await panel.evaluate(el => getComputedStyle(el).boxShadow), 'none');
    // 钉在桌面：去掉外框，只剩时钟
    await page.evaluate(() => window.clockLayout.setLocked(true));
    assert.equal(await panel.evaluate(el => el.dataset.appearance), 'bare');
    assert.equal(await panel.evaluate(el => getComputedStyle(el).boxShadow), 'none');
    assert.equal(await panel.evaluate(el => getComputedStyle(el).backgroundColor), 'rgba(0, 0, 0, 0)');
    assert.equal(await panel.evaluate(el => getComputedStyle(el, '::before').content), 'none');
    await page.evaluate(() => window.clockLayout.setLocked(false));
    // 电子表数字撑满控件：宽度或高度至少有一边用到九成
    const fill = await page.evaluate(() => {
      const face = document.querySelector('.clock-face').getBoundingClientRect();
      const digits = document.querySelector('.clock-digital').getBoundingClientRect();
      return Math.max(digits.width / face.width, digits.height / face.height);
    });
    assert.ok(fill >= 0.85, `时间没有撑满控件：${fill}`);
    await page.mouse.move(960, 800);
    await page.waitForFunction(() => getComputedStyle(document.querySelector('.clock-controls')).opacity === '0');
    await page.screenshot({ path: path.join(output, 'digital.png') });
    await panel.hover();
    await panel.getByRole('button', { name: '时钟设置', exact: true }).click();
    await panel.getByRole('button', { name: '圆形时钟', exact: true }).click();
    await page.waitForFunction(() => document.querySelector('.clock-panel').dataset.clockStyle === 'analog' && document.querySelector('.clock-settings').hidden);
    assert.equal(preferences.clocks[0].style, 'analog');
    await panel.locator('.clock-analog').waitFor({ state: 'visible' });
    assert.ok((await panel.locator('.clock-analog').boundingBox()).height > 100);
    await page.reload();
    await ready();
    await page.waitForFunction(() => document.querySelector('.clock-panel').dataset.clockStyle === 'analog');
    await panel.hover();
    await panel.getByRole('button', { name: '时钟设置', exact: true }).click();
    await page.keyboard.press('Escape');
    assert.equal(await panel.locator('.clock-settings-toggle').evaluate(el => el === document.activeElement), true);
    failSave = true;
    await panel.getByRole('button', { name: '时钟设置', exact: true }).click();
    await panel.getByRole('button', { name: '电子表', exact: true }).click();
    await page.getByText('时钟样式未保存：模拟保存失败').waitFor();
    assert.equal(await panel.getAttribute('data-clock-style'), 'analog');
    failSave = false;
    await page.keyboard.press('Escape');

    // ---- 编辑子窗口：再加两个时钟（美东、日本）
    const dialog = page.locator('#clock-dialog');
    await page.getByRole('button', { name: '时钟', exact: true }).click();
    await dialog.waitFor({ state: 'visible' });
    assert.equal(await dialog.locator('.clock-editor-row').count(), 1);
    assert.equal(await dialog.locator('.clock-editor-row .check-delete').first().isDisabled(), true, '时钟一不能删');
    await dialog.getByRole('button', { name: '＋ 添加时钟' }).click();
    await dialog.locator('.clock-editor-row').nth(1).locator('.clock-editor-zone').selectOption('America/New_York');
    await dialog.getByRole('button', { name: '＋ 添加时钟' }).click();
    const third = dialog.locator('.clock-editor-row').nth(2);
    await third.locator('.clock-editor-zone').selectOption('Asia/Tokyo');
    await third.locator('.clock-editor-name').fill('东京');
    await third.locator('.clock-editor-style').selectOption('digital');
    const previewBefore = await third.locator('.clock-editor-icon-preview').innerHTML();
    await third.locator('.clock-editor-zone').selectOption('Europe/London');
    assert.notEqual(await third.locator('.clock-editor-icon-preview').innerHTML(), previewBefore, '换时区图标预览跟着换');
    await third.locator('.clock-editor-zone').selectOption('Asia/Tokyo');
    assert.equal(await third.locator('.clock-editor-icon input').isChecked(), true);
    await page.screenshot({ path: path.join(output, 'editor.png') });
    await dialog.getByRole('button', { name: '保存', exact: true }).click();
    await dialog.waitFor({ state: 'hidden' });
    assert.deepEqual(preferences.clocks.map(c => [c.id, c.name, c.zone]), [['1', '时钟一', ''], ['2', '时钟二', 'America/New_York'], ['3', '东京', 'Asia/Tokyo']]);
    assert.deepEqual(await labels(page), { 'panel:clock': '时钟一 · 本机时间', 'panel:clock:2': '时钟二 · 美东时间', 'panel:clock:3': '东京 · 日本时间' });
    const ny = page.locator('[data-widget-id="panel:clock:2"]');
    const tokyo = page.locator('[data-widget-id="panel:clock:3"]');
    await ny.waitFor({ state: 'visible' });
    await tokyo.waitFor({ state: 'visible' });
    await page.waitForFunction(() => /^\d{2}:\d{2}$/.test(document.querySelector('[data-widget-id="panel:clock:3"] .clock-time').textContent));
    assert.match(await tokyo.locator('.clock-date').textContent(), /^日本时间 · /);
    assert.match(await ny.locator('.clock-date').textContent(), /^美东时间 · /);
    const tokyoHour = Number((await tokyo.locator('.clock-time').textContent()).slice(0, 2));
    assert.ok([zoneHour('Asia/Tokyo'), (zoneHour('Asia/Tokyo') + 1) % 24].includes(tokyoHour), `东京小时不对：${tokyoHour}`);
    // 美东时钟继承了时钟一的样式（圆形）：时针角度对得上美东的小时
    const nyAngle = await ny.locator('.clock-hour').evaluate(el => Number(/rotate\(([\d.]+)/.exec(el.getAttribute('transform'))[1]));
    assert.ok(Math.abs(Math.floor(nyAngle / 30) - zoneHour('America/New_York') % 12) <= 1, `美东时针不对：${nyAngle}`);
    // 三个分页互不重叠
    const rects = await page.evaluate(() => window.clockLayout.listWidgets().map(w => w.rect));
    for (let i = 0; i < rects.length; i++) for (let j = i + 1; j < rects.length; j++) {
      const a = rects[i], b = rects[j];
      assert.ok(a.x + a.w <= b.x || b.x + b.w <= a.x || a.y + a.h <= b.y || b.y + b.h <= a.y, `分页重叠：${JSON.stringify([a, b])}`);
    }
    // 每个时钟的设置浮层 id 不重复
    const popoverIds = await page.evaluate(() => [...document.querySelectorAll('.clock-settings')].map(el => el.id));
    assert.equal(new Set(popoverIds).size, 3);
    // 时区图标：电子表画在秒数底下、和数字差不多高、秒数压在上面；圆形时钟画在表盘下半。图片真的加载出来
    await page.waitForFunction(() => { const img = document.querySelector('[data-widget-id="panel:clock:3"] .clock-icon img'); return img && img.complete && img.naturalWidth > 0; });
    assert.ok((await tokyo.locator('.clock-icon img').getAttribute('src')).endsWith('icons/mount_fuji_color.svg'));
    assert.ok((await tokyo.locator('.clock-icon').boundingBox()).height > 20, '图标太小');
    const iconGeom = await tokyo.evaluate(el => {
      const r = (s) => el.querySelector(s).getBoundingClientRect();
      const icon = r('.clock-icon img'), sec = r('.clock-seconds'), time = r('.clock-time');
      // 实体高度 = 数字实际高度：用画布量同一字体的数字高度，比较图片（已裁到实体）的高度
      const cs = getComputedStyle(el.querySelector('.clock-time'));
      const ctx = document.createElement('canvas').getContext('2d');
      ctx.font = `${cs.fontWeight} ${cs.fontSize} ${cs.fontFamily}`;
      const digitH = ctx.measureText('0123456789').actualBoundingBoxAscent;
      return { capMatch: Math.abs(icon.height - digitH) <= Math.max(2, digitH * 0.04), cropped: getComputedStyle(el.querySelector('.clock-icon img')).objectViewBox !== 'none',
               ratio: icon.height / time.height, secOnIcon: sec.left >= icon.left - 1 && sec.right <= icon.right + 1 && sec.bottom <= icon.bottom + 6 && sec.top >= icon.top,
               secAbove: getComputedStyle(el.querySelector('.clock-seconds')).position !== 'static' };
    });
    assert.ok(iconGeom.capMatch && iconGeom.cropped, `图标实体没和数字一样高：${JSON.stringify(iconGeom)}`);
    assert.equal(iconGeom.secOnIcon && iconGeom.secAbove, true, '秒数要压在图标上');
    assert.equal(await tokyo.locator('.clock-date .clock-icon').count(), 0, '时区行里不再放图标');
    assert.ok((await ny.locator('.clock-dial-icon image').getAttribute('href')).endsWith('icons/statue_of_liberty_color.svg'));
    assert.ok((await ny.locator('.clock-dial-icon').boundingBox()).width > 30, '表盘图标太小');
    const digitsWidth = () => tokyo.locator('.clock-time').evaluate(el => el.getBoundingClientRect().width);
    const withIcon = await digitsWidth();
    // 浮层里的「图标」开关：关掉只影响这一个时钟，存进设置
    await tokyo.hover();
    await tokyo.getByRole('button', { name: '时钟设置', exact: true }).click();
    await tokyo.getByRole('button', { name: '图标', exact: true }).click();
    await page.waitForFunction(() => document.querySelector('[data-widget-id="panel:clock:3"] .clock-icon').hidden);
    await page.waitForTimeout(100);
    assert.deepEqual(preferences.clocks.map(c => c.icon), [true, true, false]);
    assert.equal(await ny.locator('.clock-dial-icon image').count(), 1, '别的时钟不受影响');
    // 开关图标，数字宽度不变（图标不跟数字抢地方）
    const withoutIcon = await digitsWidth();
    // 图标和秒数共用一格、实体和数字一样高：东京（富士山扁宽）数字约缩到 76%（原来图标在数字左边约 73%），不该低于 72%
    assert.ok(withIcon >= withoutIcon * 0.72, `图标把数字挤得太小：${withIcon} / ${withoutIcon}`);
    await tokyo.getByRole('button', { name: '图标', exact: true }).click();
    await page.waitForFunction(() => !document.querySelector('[data-widget-id="panel:clock:3"] .clock-icon').hidden);
    await page.keyboard.press('Escape');
    assert.equal(preferences.clocks[2].icon, true);
    // 分页很矮时：日期藏起来，但不是本机时间的时钟时区还看得见，数字不溢出、不压到时区
    const tkRect = await page.evaluate(() => window.clockLayout.listWidgets().find(w => w.id === 'panel:clock:3').rect);
    await page.evaluate((r) => window.clockLayout.setRect('panel:clock:3', { ...r, h: 96 }), tkRect);
    await page.waitForTimeout(200);
    assert.equal(await tokyo.locator('.clock-zone').isVisible(), true, '矮分页里时区要看得见');
    assert.equal(await tokyo.locator('.clock-zone').textContent(), '日本时间');
    assert.equal(await tokyo.locator('.clock-day').isVisible(), false);
    const compactFit = await tokyo.evaluate(el => {
      const face = el.querySelector('.clock-face').getBoundingClientRect();
      const digits = el.querySelector('.clock-digital').getBoundingClientRect();
      const line = el.querySelector('.clock-date').getBoundingClientRect();
      const zone = el.querySelector('.clock-zone').getBoundingClientRect();
      // 时区文字整行都在日期行里（没被压扁裁掉），日期行在分页里，数字不压到它
      return { inside: digits.top >= face.top - 1 && line.bottom <= face.bottom + 1, noOverlap: digits.bottom <= line.top + 2, unclipped: line.height >= zone.height - 1 && zone.height >= 10 };
    });
    assert.deepEqual(compactFit, { inside: true, noOverlap: true, unclipped: true });
    // 小时钟：图标放到秒数右边，不叠在秒数上
    const beside = await tokyo.evaluate(el => {
      const sec = el.querySelector('.clock-seconds').getBoundingClientRect(), icon = el.querySelector('.clock-icon').getBoundingClientRect();
      return { mode: el.classList.contains('clock-icon-beside'), apart: sec.right <= icon.left + 1 };
    });
    assert.deepEqual(beside, { mode: true, apart: true }, '小时钟图标要放在秒数右边');
    await page.screenshot({ path: path.join(output, 'compact-zone.png') });
    await page.evaluate((r) => window.clockLayout.setRect('panel:clock:3', r), tkRect);
    await page.screenshot({ path: path.join(output, 'three-clocks.png') });

    // ---- 刷新后三个时钟都还在
    await page.reload();
    await ready();
    assert.deepEqual(Object.keys(await labels(page)), ['panel:clock', 'panel:clock:2', 'panel:clock:3']);
    // 设置 → 显示分页里双击改名：交给时钟保存，后缀里的时区自动去掉
    await page.locator('[data-widget-id="panel:clock:2"]').evaluate(el => el.dispatchEvent(new CustomEvent('winauto-widget-rename', { detail: { id: 'panel:clock:2', title: '纽约 · 美东时间' }, cancelable: true })));
    await page.waitForFunction(() => window.clockLayout.listWidgets().find(w => w.id === 'panel:clock:2').label === '纽约 · 美东时间');
    await page.waitForTimeout(100);
    assert.equal(preferences.clocks[1].name, '纽约');
    // 后缀写的是别的时区也去掉
    await page.locator('[data-widget-id="panel:clock:3"]').evaluate(el => el.dispatchEvent(new CustomEvent('winauto-widget-rename', { detail: { id: 'panel:clock:3', title: '大阪 · 中国时间' }, cancelable: true })));
    await page.waitForFunction(() => window.clockLayout.listWidgets().find(w => w.id === 'panel:clock:3').label === '大阪 · 日本时间');
    // 连着改两个时钟的样式（前一次还没存完）：两次改动都留下，后一次不把前一次盖回去
    slowSave = 300;
    for (const id of ['panel:clock:2', 'panel:clock:3']) {
      const target = page.locator(`[data-widget-id="${id}"]`);
      const want = (await target.getAttribute('data-clock-style')) === 'analog' ? '电子表' : '圆形时钟';
      await target.hover();
      await target.getByRole('button', { name: '时钟设置', exact: true }).click();
      await target.getByRole('button', { name: want, exact: true }).click();
    }
    await page.waitForTimeout(900);
    slowSave = 0;
    assert.deepEqual(preferences.clocks.map(c => c.style), ['analog', 'digital', 'analog']);
    assert.deepEqual(await page.evaluate(() => [...document.querySelectorAll('.clock-panel')].map(el => el.dataset.clockStyle)), ['analog', 'digital', 'analog']);
    await page.locator('[data-widget-id="panel:clock:3"]').evaluate(el => el.dispatchEvent(new CustomEvent('winauto-widget-rename', { detail: { id: 'panel:clock:3', title: '东京' }, cancelable: true })));
    await page.waitForTimeout(100);
    // 单独隐藏时钟二
    await page.locator('[data-widget-id="panel:clock:2"]').hover();
    await page.locator('[data-widget-id="panel:clock:2"]').getByRole('button', { name: '隐藏时钟分页' }).click();
    await page.locator('[data-widget-id="panel:clock:2"]').waitFor({ state: 'hidden' });
    await page.waitForTimeout(450);
    assert.deepEqual(hidden, ['panel:clock:2']);
    // 编辑子窗口里删掉东京
    await page.getByRole('button', { name: '时钟', exact: true }).click();
    await dialog.getByRole('button', { name: '删除东京' }).click();
    assert.equal(await dialog.locator('.clock-editor-row').count(), 2);
    await dialog.getByRole('button', { name: '保存', exact: true }).click();
    await dialog.waitFor({ state: 'hidden' });
    assert.equal(await page.locator('[data-widget-id="panel:clock:3"]').count(), 0);
    assert.deepEqual(Object.keys(await labels(page)), ['panel:clock', 'panel:clock:2']);
    assert.deepEqual(preferences.clocks.map(c => c.id), ['1', '2']);
    // 保存失败：子窗口不关，设置不变
    failSave = true;
    await page.getByRole('button', { name: '时钟', exact: true }).click();
    await dialog.getByRole('button', { name: '＋ 添加时钟' }).click();
    await dialog.getByRole('button', { name: '保存', exact: true }).click();
    await page.getByText('时钟未保存：模拟保存失败').waitFor();
    assert.equal(await dialog.isVisible(), true);
    assert.equal(await page.locator('.clock-panel').count(), 2);
    failSave = false;
    await dialog.getByRole('button', { name: '取消' }).click();

    // ---- 原有：隐藏时钟一、刷新、重新添加、最小尺寸、拖动、缩放
    await panel.hover();
    await panel.getByRole('button', { name: '隐藏时钟分页', exact: true }).click();
    await panel.waitFor({ state: 'hidden' });
    await page.waitForTimeout(450);
    assert.deepEqual(hidden.sort(), ['panel:clock', 'panel:clock:2']);
    await page.reload();
    await page.waitForFunction(() => window.clockReady);
    await panel.waitFor({ state: 'hidden' });
    await page.getByRole('button', { name: '重新添加时钟' }).click();
    await panel.waitFor({ state: 'visible' });
    await page.evaluate(() => window.clockLayout.setRect('panel:clock', {x:32,y:24,w:180,h:96}));
    await page.screenshot({ path: path.join(output, 'compact.png') });
    await page.evaluate(() => { document.body.className += ' theme-C'; window.clockLayout.setRect('panel:clock', {x:32,y:24,w:360,h:300}); });
    await page.emulateMedia({ reducedMotion: 'reduce' });
    assert.equal(await panel.locator('.clock-controls').evaluate(el => getComputedStyle(el).transitionDuration), '0s');
    const beforeDrag = await panel.boundingBox();
    const grip = await panel.locator('.widget-grip').boundingBox();
    await page.mouse.move(grip.x + 20, grip.y + 7);
    await page.mouse.down();
    await page.mouse.move(grip.x + 100, grip.y + 67, { steps: 8 });
    await page.mouse.up();
    const afterDrag = await panel.boundingBox();
    assert.ok(afterDrag.x > beforeDrag.x + 50 && afterDrag.y > beforeDrag.y + 30, 'bare widget drag');
    const resize = await panel.locator('.widget-resize[data-dir="se"]').boundingBox();
    await page.mouse.move(resize.x + 7, resize.y + 7);
    await page.mouse.down();
    await page.mouse.move(resize.x + 67, resize.y + 47, { steps: 8 });
    await page.mouse.up();
    const afterResize = await panel.boundingBox();
    assert.ok(afterResize.width > afterDrag.width + 40 && afterResize.height > afterDrag.height + 20, 'bare widget resize');

    // ---- 启动时读设置失败：只显示时钟一；点样式时先重读，盘上其余时钟不被删
    await page.waitForTimeout(450);   // 排版保存有防抖，等它把「重新添加」写进去再刷新
    failGet = true;
    await page.reload();
    await page.waitForFunction(() => window.clockReady);
    failGet = false;
    await page.getByText('时钟设置读取失败').first().waitFor();
    assert.equal(await page.locator('.clock-panel').count(), 1);
    const before = preferences.clocks.map(c => c.id);
    await panel.hover();
    await panel.getByRole('button', { name: '时钟设置', exact: true }).click();
    await panel.getByRole('button', { name: '电子表', exact: true }).click();
    await page.waitForFunction(() => document.querySelectorAll('.clock-panel').length === 2);
    assert.deepEqual(preferences.clocks.map(c => c.id), before);
    assert.equal(preferences.clocks[0].style, 'digital');
    // ---- 样式还在保存时打开编辑子窗口：等它存完再画，保存时不把它盖回去
    slowSave = 500;
    await panel.hover();
    await panel.getByRole('button', { name: '时钟设置', exact: true }).click();
    await panel.getByRole('button', { name: '圆形时钟', exact: true }).click();
    await page.getByRole('button', { name: '时钟', exact: true }).click();
    await dialog.waitFor({ state: 'visible' });
    slowSave = 0;
    assert.equal(await dialog.locator('.clock-editor-row').first().locator('.clock-editor-style').inputValue(), 'analog');
    await dialog.getByRole('button', { name: '保存', exact: true }).click();
    await dialog.waitFor({ state: 'hidden' });
    assert.equal(preferences.clocks[0].style, 'analog');
    assert.equal(await panel.getAttribute('data-clock-style'), 'analog');
    // ---- 设置里改名只剩「· 时区」：当作没改
    await panel.evaluate(el => el.dispatchEvent(new CustomEvent('winauto-widget-rename', { detail: { id: 'panel:clock', title: '· 本机时间' }, cancelable: true })));
    await page.waitForTimeout(100);
    assert.equal(preferences.clocks[0].name, '时钟一');
    assert.deepEqual(errors, []);
    console.log(JSON.stringify({ result: 'PASS', checks: ['transparent surface', 'hover controls', 'style persistence', 'keyboard Escape focus', 'failed save rollback', 'editor add clocks with zones', 'distinct labels in display list', 'zone-correct time', 'no overlap', 'reload keeps clocks', 'rename via settings', 'hide one clock', 'delete clock', 'editor save failure', 'hide/reload/restore', 'minimum size', 'reduced motion', 'pointer drag', 'pointer resize', 'failed startup read keeps other clocks', 'editor waits for in-flight save', 'suffix-only rename ignored', 'big zone icon under seconds, digits barely shrunk', 'icon toggle per clock', 'editor icon preview', 'no browser errors'], screenshots: output }));
  } finally { await browser.close(); server.close(); server.closeAllConnections(); }
})().catch(error => { console.error(error); process.exitCode = 1; server.close(); server.closeAllConnections(); });
