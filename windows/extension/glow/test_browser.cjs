const { chromium } = require('../../web/testing_browser.cjs');
const { spawn } = require('node:child_process');
const { createInterface } = require('node:readline');
const path = require('node:path');
const fs = require('node:fs/promises');
const assert = require('node:assert/strict');
const output = process.env.GLOW_QA_DIR || path.join(require('node:os').tmpdir(), 'winauto-glow-qa');
const server = spawn(process.env.GLOW_PYTHON || 'python', [path.join(__dirname, 'qa_server.py'), '--output', output], { windowsHide: true });
server.stderr.on('data', b => process.stderr.write(b));
(async () => {
  const url = await new Promise((resolve, reject) => {
    const reader = createInterface({ input: server.stdout });
    reader.on('line', line => { if (line.startsWith('http://')) resolve(line); });
    server.once('error', reject); server.once('exit', code => reject(new Error(`QA host exited ${code}`)));
  });
  const browser = await chromium.launch({ headless: true, channel: 'msedge' });
  try {
    const page = await browser.newPage({ viewport: { width: 830, height: 760 } });
    const errors = []; page.on('pageerror', error => errors.push(error.message));
    const post = (endpoint, data) => page.request.post(url + endpoint, { data });
    await page.goto(url);
    await page.waitForFunction(async () => (await import('/api.js')).connectionState().connected);
    const read = post('/qa/tool', { name: 'doc_read', agent: 'Astra' });
    const layer = page.locator('#notebook .glow-layer');
    await page.waitForFunction(() => document.querySelector('#notebook .glow-layer')?.dataset.read === 'true');
    await page.screenshot({ path: path.join(output, 'read.png') });
    const write = post('/qa/tool', { name: 'doc_write', agent: 'Sol' });
    await page.waitForFunction(() => document.querySelector('#notebook .glow-layer')?.dataset.write === 'true');
    assert.equal(await layer.getAttribute('data-read'), 'true');
    await page.screenshot({ path: path.join(output, 'mixed.png') });
    await page.getByRole('button', { name: '仍可操作', exact: true }).click();
    assert.equal(await page.evaluate(() => window.clicked), true);
    await page.getByRole('textbox', { name: '测试编辑框' }).fill('流光期间仍能输入。');
    await page.emulateMedia({ reducedMotion: 'reduce' });
    assert.equal(await page.locator('#notebook .glow-read').evaluate(el => getComputedStyle(el).animationName), 'none');
    assert.equal(await page.locator('#notebook .glow-write').evaluate(el => getComputedStyle(el).animationName), 'none');
    await page.emulateMedia({ reducedMotion: 'no-preference' });
    await post('/qa/gate', { name: 'doc_read', release: true });
    const readResult = await (await read).json(); assert.equal(readResult.result.isError, false);
    await page.waitForFunction(() => document.querySelector('#notebook .glow-layer')?.dataset.read === 'false');
    assert.equal(await layer.getAttribute('data-write'), 'true');
    await page.screenshot({ path: path.join(output, 'write.png') });
    await post('/qa/gate', { name: 'doc_write', release: true });
    const writeResult = await (await write).json(); assert.equal(writeResult.result.isError, false);
    await layer.waitFor({ state: 'detached' });
    const verify = await (await post('/qa/tool', { name: 'doc_read' })).json();
    assert.ok(verify.result.content[0].text.includes('MCP 写入完成，真实落盘。'));
    await layer.waitFor({ state: 'detached' });

    // A real active call survives page reload, then ends while SSE is disconnected.
    await post('/qa/gate', { name: 'doc_read', release: false });
    const recoveryCall = post('/qa/tool', { name: 'doc_read' });
    await layer.waitFor({ state: 'visible' });
    await page.reload();
    await page.locator('#notebook .glow-layer').waitFor({ state: 'visible' });
    await post('/qa/offline', { offline: true });
    await page.waitForFunction(() => document.querySelector('#notebook .glow-layer')?.dataset.uncertain === 'true');
    await page.screenshot({ path: path.join(output, 'disconnected.png') });
    await post('/qa/gate', { name: 'doc_read', release: true });
    await recoveryCall;
    await post('/qa/offline', { offline: false });
    await page.locator('#notebook .glow-layer').waitFor({ state: 'detached' });
    const failed = await (await post('/qa/tool', { name: 'doc_write', fail: true })).json();
    assert.equal(failed.result.isError, true);
    await page.locator('#notebook .glow-layer').waitFor({ state: 'detached' });

    // Native chat lifecycle contract replay, explicitly not a real model request.
    await post('/qa/chat', { active: true });
    await page.locator('#chat .glow-layer').waitFor({ state: 'visible' });
    await page.locator('#chat [data-widget-fold]').click();
    assert.ok((await page.locator('#chat').boundingBox()).height < 100);
    await page.waitForFunction(() => {
      const badge = document.querySelector('#chat .glow-badge');
      if (!badge || getComputedStyle(badge).display === 'none') return true;
      const a = badge.getBoundingClientRect();
      return [...document.querySelectorAll('#chat .table-head button')].every(button => {
        const b = button.getBoundingClientRect();
        return a.right <= b.left || a.left >= b.right || a.bottom <= b.top || a.top >= b.bottom;
      });
    });
    await page.screenshot({ path: path.join(output, 'chat-folded.png') });
    await post('/qa/chat', { active: false });
    await page.locator('#chat .glow-layer').waitFor({ state: 'detached' });

    await page.getByRole('button', { name: '流光设置', exact: true }).click();
    await page.locator('#glow-tools input[value="doc_read"]').waitFor();
    await page.locator('#glow-tools input[value="doc_read"]').uncheck();
    await page.getByRole('button', { name: '保存设置', exact: true }).click();
    await page.locator('#glow-dialog').waitFor({ state: 'hidden' });
    await page.reload();
    await page.getByRole('button', { name: '流光设置', exact: true }).click();
    await page.locator('#glow-tools input[value="doc_read"]').waitFor();
    assert.equal(await page.locator('#glow-tools input[value="doc_read"]').isChecked(), false);
    await page.screenshot({ path: path.join(output, 'settings.png') });
    await page.keyboard.press('Escape');
    await post('/qa/gate', { name: 'doc_read', release: false });
    const filtered = post('/qa/tool', { name: 'doc_read' });
    await page.waitForTimeout(350);
    assert.equal(await page.locator('#notebook .glow-layer').count(), 0);
    await post('/qa/gate', { name: 'doc_read', release: true }); await filtered;
    assert.deepEqual(errors, []);
    const report = { result: 'PASS', checks: ['real MCP doc read/write and disk result', 'mixed access', 'concurrent calls end independently', 'typing and clicks through light', 'reduced motion', 'active operation reload recovery', 'SSE disconnect/end/reconnect reconciliation', 'failed operation exits', 'chat lifecycle replay folded', 'filter settings persist'], limitation: 'Real AI model request and Tauri native integration not run', output };
    await fs.writeFile(path.join(output, 'report.json'), JSON.stringify(report, null, 2));
    console.log(JSON.stringify(report));
  } finally { await browser.close(); }
})().catch(error => { console.error(error); process.exitCode = 1; }).finally(() => server.kill());
