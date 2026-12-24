const { chromium } = require('../../web/testing_browser.cjs');
const { spawn } = require('node:child_process');
const { createInterface } = require('node:readline');
const path = require('node:path');
const fs = require('node:fs/promises');
const assert = require('node:assert/strict');
const live = process.argv.includes('--live');
const output = process.env.WEATHER_QA_DIR || path.join(require('node:os').tmpdir(), 'winauto-weather-qa');
const server = spawn(process.env.WEATHER_PYTHON || 'python', [path.join(__dirname, 'qa_server.py'), '--output', output, ...(live ? ['--live'] : [])], { windowsHide: true });
server.stderr.on('data', b => process.stderr.write(b));
(async () => {
  const url = await new Promise((resolve, reject) => {
    const reader = createInterface({ input: server.stdout });
    reader.once('line', resolve); server.once('error', reject); server.once('exit', code => reject(new Error(`QA host exited ${code}`)));
  });
  const browser = await chromium.launch({ headless: true, channel: 'msedge' });
  try {
    const page = await browser.newPage({ viewport: { width: 840, height: 760 } });
    const errors = []; page.on('pageerror', e => errors.push(e.message));
    await page.goto(url);
    await page.getByRole('button', { name: '选择城市', exact: true }).click();
    await page.getByRole('searchbox').fill('Tokyo');
    await page.getByRole('button', { name: '搜索', exact: true }).click();
    await page.locator('.weather-results button').filter({ hasText: '日本' }).first().click();
    await page.locator('#weather-dialog').waitFor({ state: 'hidden' });
    await page.waitForFunction(() => document.querySelector('.weather-temperature').textContent !== '—', { timeout: 30000 });
    const data = JSON.parse(await fs.readFile(path.join(output, 'last-result.json'), 'utf8'));
    assert.equal(await page.locator('.weather-temperature').textContent(), String(Math.round(data.data.temperature)));
    assert.equal(await page.locator('.weather-location').textContent(), data.location.name);
    await page.mouse.move(800, 700);
    await page.screenshot({ path: path.join(output, 'weather.png') });
    await page.reload();
    await page.locator('.weather-content').waitFor({ state: 'visible' });
    assert.equal(await page.locator('.weather-location').textContent(), data.location.name);
    const panel = page.locator('.weather-panel');
    await panel.hover();
    await page.request.post(url + '/qa/offline', { data: { offline: true } });
    await page.getByRole('button', { name: '刷新天气', exact: true }).click();
    await page.locator('.weather-outdated').waitFor({ state: 'visible' });
    assert.equal(await page.locator('.weather-clothes').isVisible(), false);
    assert.equal(await page.locator('.weather-temperature').textContent(), String(Math.round(data.data.temperature)));
    await page.screenshot({ path: path.join(output, 'offline.png') });
    await page.request.post(url + '/qa/offline', { data: { offline: false } });
    await page.getByRole('button', { name: '刷新天气', exact: true }).click();
    await page.waitForFunction(() => document.querySelector('.weather-panel').dataset.stale === 'false');
    await page.getByRole('button', { name: '天气地点设置', exact: true }).click();
    await page.keyboard.press('Escape');
    await page.locator('#weather-dialog').waitFor({ state: 'hidden' });
    await page.getByRole('button', { name: '删除天气分页', exact: true }).click();
    await panel.waitFor({ state: 'hidden' });
    await page.waitForTimeout(400);
    await page.reload(); await panel.waitFor({ state: 'hidden' });
    await page.getByRole('button', { name: '重新添加天气' }).click();
    await panel.waitFor({ state: 'visible' });
    await page.evaluate(() => window.weatherLayout.setRect('panel:weather', {x:32,y:24,w:180,h:220}));
    assert.equal(await page.locator('.weather-scroll').evaluate(el => el.scrollWidth > el.clientWidth + 1), false);
    await page.screenshot({ path: path.join(output, 'compact.png') });
    // 内容随控件大小缩放；控件小时不显示穿衣建议
    const measure = () => page.evaluate(() => ({
      clothes: getComputedStyle(document.querySelector('.weather-clothes')).display,
      temperature: parseFloat(getComputedStyle(document.querySelector('.weather-temperature')).fontSize),
    }));
    const compact = await measure();
    assert.equal(compact.clothes, 'none');
    await page.evaluate(() => window.weatherLayout.setRect('panel:weather', {x:32,y:24,w:370,h:560}));
    const roomy = await measure();
    assert.notEqual(roomy.clothes, 'none');
    assert.ok(roomy.temperature > compact.temperature * 1.15, `温度字号没有随控件放大：${compact.temperature} → ${roomy.temperature}`);
    await page.screenshot({ path: path.join(output, 'roomy.png') });
    await page.evaluate(() => { document.body.classList.replace('theme-B', 'theme-C'); document.documentElement.style.zoom='2'; window.weatherLayout.setRect('panel:weather', {x:12,y:12,w:320,h:480}); });
    await page.screenshot({ path: path.join(output, 'theme-c-200.png') });
    assert.deepEqual(errors, []);

    // 每 10 分钟自动更新：面板看不见（被挡住 / 滚出视口 / 隐藏）时也照样更新
    const timed = await browser.newPage({ viewport: { width: 840, height: 760 } });
    await timed.clock.install();
    const weatherCalls = [];
    timed.on('request', (request) => {
      if (request.method() === 'POST' && request.postData()?.includes('"weather_get"')) weatherCalls.push(Date.now());
    });
    await timed.goto(url);
    await timed.waitForFunction(() => document.querySelector('.weather-temperature')?.textContent !== '—', { timeout: 30000 });
    await timed.evaluate(() => { document.querySelector('.weather-panel').hidden = true; });
    const before = weatherCalls.length;
    await timed.clock.fastForward('08:00');
    await timed.waitForTimeout(300);
    assert.equal(weatherCalls.length, before, 'no refresh while the data is fresh');
    await timed.clock.fastForward('03:00');
    const deadline = Date.now() + 5000;
    while (weatherCalls.length === before && Date.now() < deadline) await new Promise((r) => setTimeout(r, 100));
    assert.ok(weatherCalls.length > before, 'the weather refreshes once the data is 9 minutes old, even while the panel is hidden');
    await timed.close();

    // 启动时拿到的是几分钟前的缓存：按数据年龄算，缓存一过期就更新，不等「上次请求 + 10 分钟」
    const restarted = await browser.newPage({ viewport: { width: 840, height: 760 } });
    await restarted.clock.install({ time: Date.now() + 6 * 60 * 1000 });
    const restartCalls = [];
    restarted.on('request', (request) => {
      if (request.method() === 'POST' && request.postData()?.includes('"weather_get"')) restartCalls.push(Date.now());
    });
    await restarted.goto(url);
    await restarted.waitForFunction(() => document.querySelector('.weather-temperature')?.textContent !== '—', { timeout: 30000 });
    const initial = restartCalls.length;
    await restarted.clock.fastForward('04:00');
    const restartDeadline = Date.now() + 5000;
    while (restartCalls.length === initial && Date.now() < restartDeadline) await new Promise((r) => setTimeout(r, 100));
    assert.ok(restartCalls.length > initial, 'a cache that was already 6 minutes old is refreshed within the next 4 minutes');
    assert.equal(await restarted.evaluate(() => document.querySelector('.weather-panel').dataset.stale), 'false', 'no stale warning during a normal refresh gap');
    await restarted.close();
    console.log(JSON.stringify({ result: 'PASS', live, sourceTime: data.data.observed_at, temperature: data.data.temperature, location: data.location.name, screenshots: output, checks: ['city search/select', 'real Python settings', 'temperature matches response', 'reload', 'offline stale without advice', 'network recovery', 'Escape', 'remove/restore', '180px no horizontal overflow', 'theme C at 200%', 'refresh every 10 minutes while hidden', 'no script errors'] }));
  } finally { await browser.close(); }
})().catch(error => { console.error(error); process.exitCode = 1; }).finally(() => server.kill());
