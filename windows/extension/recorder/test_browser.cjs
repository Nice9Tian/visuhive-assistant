// 录音机浏览器验收：Edge 无头 + 假麦克风，页面用真的 ui.js / dialog.html / style.css，后台是真的 main.py（qa_server.py，真 ffmpeg）。
// 运行：NODE_PATH 指向含 Playwright 的目录，RECORDER_PYTHON 指向安装版 venv 的 python，RECORDER_QA_DIR 放截图（本地，不入库）。
const { chromium } = require('../../web/testing_browser.cjs');
const { spawn } = require('node:child_process');
const { createInterface } = require('node:readline');
const path = require('node:path');
const fs = require('node:fs/promises');
const assert = require('node:assert/strict');

const output = process.env.RECORDER_QA_DIR || path.join(require('node:os').tmpdir(), 'winauto-recorder-qa');
const server = spawn(process.env.RECORDER_PYTHON || 'python', [path.join(__dirname, 'qa_server.py')], { windowsHide: true });
server.stderr.on('data', (b) => process.stderr.write(b));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const report = [];
const step = (text) => { report.push(`✔ ${text}`); console.log(`✔ ${text}`); };

(async () => {
  await fs.mkdir(output, { recursive: true });
  const url = await new Promise((resolve, reject) => {
    createInterface({ input: server.stdout }).on('line', (line) => { if (/^http:/.test(line)) resolve(line); });
    server.once('error', reject);
    server.once('exit', (code) => reject(new Error(`QA host exited ${code}`)));
  });
  const qa = async (page) => (await page.request.post(url + '/qa/state')).json();
  const browser = await chromium.launch({
    headless: true, channel: 'msedge',
    args: ['--use-fake-device-for-media-stream', '--use-fake-ui-for-media-stream', '--autoplay-policy=no-user-gesture-required'],
  });
  const context = await browser.newContext({ viewport: { width: 900, height: 860 }, permissions: ['microphone'] });
  const page = await context.newPage();
  // 记下 MediaRecorder 实际吐出的字节数（真值），和后台分块文件比，查「重发写两遍」
  await page.addInitScript(() => {
    window.__recorderBytes = 0;
    const Original = window.MediaRecorder;
    window.MediaRecorder = class extends Original {
      constructor(...args) {
        super(...args);
        this.addEventListener('dataavailable', (e) => { window.__recorderBytes += e.data.size; });
      }
    };
    window.MediaRecorder.isTypeSupported = Original.isTypeSupported.bind(Original);
  });
  // 第 3 个分块：后台写进去了，但回复丢了（页面只看到网络错误）
  let chunkCount = 0;
  let droppedReply = false;
  await page.route('**/recorder/chunk', async (route) => {
    chunkCount += 1;
    const response = await route.fetch();
    if (chunkCount === 3 && response.status() === 200) { droppedReply = true; return route.abort('connectionreset'); }
    return route.fulfill({ response });
  });
  const errors = [];
  page.on('pageerror', (e) => errors.push(e.message));
  const dialog = page.locator('#recorder-dialog');
  const clockSeconds = async () => {
    const [m, s] = (await dialog.locator('.rec-clock').textContent()).split(':').map(Number);
    return m * 60 + s;
  };
  try {
    await page.goto(url);
    await page.waitForFunction(() => window.recorderReady);
    await page.click('#open-recorder');
    await dialog.waitFor({ state: 'visible' });
    await dialog.locator('.rec-empty').waitFor({ state: 'visible' });
    step('点「录音机」打开对话框，列表为空时有提示');

    // ---- 录音：计时、音量、关对话框继续录
    await dialog.getByRole('button', { name: '开始录音' }).click();
    await dialog.getByRole('button', { name: '停止录音' }).waitFor();
    assert.equal((await qa(page)).state.recorder_recording, true);
    let maxLevel = 0;
    for (let i = 0; i < 25; i++) {
      maxLevel = Math.max(maxLevel, Number(await dialog.locator('.rec-meter').getAttribute('aria-valuenow')));
      await sleep(100);
    }
    assert.ok(maxLevel > 0, '音量条一直是 0');
    assert.ok(await clockSeconds() >= 2, '计时没走');
    await page.screenshot({ path: path.join(output, '1-recording.png') });
    step(`录音中：计时在走、实时音量最高 ${maxLevel}，后台状态 recorder_recording = true（按钮亮「正在录音」）`);

    await dialog.getByRole('button', { name: '关闭' }).click();
    await dialog.waitFor({ state: 'hidden' });
    const before = Object.values((await qa(page)).parts)[0];
    await sleep(2500);
    const after = await qa(page);
    assert.equal(after.state.recorder_recording, true);
    assert.ok(Object.values(after.parts)[0] > before, `关对话框后分块没有增长：${before} → ${Object.values(after.parts)[0]}`);
    await page.click('#open-recorder');
    assert.ok(await clockSeconds() >= 4, '重开对话框计时没接着走');
    step(`关掉对话框继续录：分块 ${before} → ${Object.values(after.parts)[0]} 字节，重开后计时接着走`);

    // ---- 暂停 / 继续
    await dialog.getByRole('button', { name: '暂停' }).click();
    const paused = await dialog.locator('.rec-clock').textContent();
    // 暂停后没有新块：丢了回复的那块也要自己补发，而且不写两遍
    assert.ok(droppedReply, '没有模拟到丢回复');
    let produced = 0, stored = -1;
    for (let i = 0; i < 30; i++) {
      await sleep(200);
      produced = await page.evaluate(() => window.__recorderBytes);
      stored = Object.values((await qa(page)).parts)[0];
      if (stored === produced) break;
    }
    assert.equal(stored, produced, `后台分块 ${stored} 字节，MediaRecorder 实际吐了 ${produced} 字节`);
    await sleep(1300);
    assert.equal(await dialog.locator('.rec-clock').textContent(), paused, '暂停后计时还在走');
    await dialog.getByRole('button', { name: '继续' }).click();
    await sleep(1200);
    assert.notEqual(await dialog.locator('.rec-clock').textContent(), paused);
    step(`暂停时计时停住，继续后接着走；第 3 块回复丢了，后台分块和 MediaRecorder 吐出的一样多（${produced} 字节，没有写两遍）`);

    await dialog.getByRole('button', { name: '停止录音' }).click();
    const first = dialog.locator('.rec-item').first();
    await first.waitFor();
    assert.equal(await dialog.locator('.rec-item').count(), 1);
    const name = await first.locator('.rec-name').textContent();
    assert.match(name, /^\d{1,2}月\d{1,2}日 \d{2}:\d{2}$/);
    const duration = (await page.evaluate(() => fetch('/api/call', { method: 'POST', body: JSON.stringify({ cmd: 'recorder_list' }) }).then((r) => r.json()))).result[0].duration;
    assert.ok(duration >= 4, `时长太短：${duration}`);
    assert.equal((await qa(page)).state.recorder_recording, false);
    assert.equal(Object.keys((await qa(page)).parts).length, 0);
    step(`停止后列表多一条「${name}」，时长 ${duration} 秒，分块已转成 m4a`);

    // ---- 播放、拖进度
    await first.getByRole('button', { name: '播放' }).click();
    await first.locator('.rec-progress').waitFor({ state: 'visible' });
    await page.waitForFunction(() => Number(document.querySelector('.rec-seek').value) > 0.3);
    await first.getByRole('button', { name: '暂停' }).click();
    await first.locator('.rec-seek').fill('2');
    await page.waitForFunction(() => /^00:02 \//.test(document.querySelector('.rec-position').textContent));
    step('播放：进度条出现并前进；拖到 2 秒处位置跟着变');

    // ---- 双击改名
    await first.locator('.rec-name').dblclick();
    await first.locator('.rec-rename').fill('周会录音');
    await first.locator('.rec-rename').press('Enter');
    await page.waitForFunction(() => document.querySelector('.rec-name').textContent === '周会录音');
    const listed = (await page.evaluate(() => fetch('/api/call', { method: 'POST', body: JSON.stringify({ cmd: 'recorder_list' }) }).then((r) => r.json()))).result;
    assert.equal(listed[0].name, '周会录音');
    step('双击名称改名，后台索引同步');

    // ---- 修剪：把手拖动换算秒数
    await first.getByRole('button', { name: '编辑' }).click();
    const editor = first.locator('.rec-editor');
    await editor.waitFor();
    await page.waitForFunction(() => /黄色把手/.test(document.querySelector('.trim-note').textContent), null, { timeout: 15000 });
    const inked = await page.evaluate(() => {
      const c = document.querySelector('.trim-wave');
      const d = c.getContext('2d').getImageData(0, 0, c.width, c.height).data;
      let n = 0; for (let i = 3; i < d.length; i += 4) if (d[i] > 0) n++;
      return n / (d.length / 4);
    });
    assert.ok(inked > 0.02, `波形几乎没画：${inked}`);
    const track = await editor.locator('.trim-track').boundingBox();
    const drag = async (handle, ratio) => {
      const box = await editor.locator(handle).boundingBox();
      await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
      await page.mouse.down();
      await page.mouse.move(track.x + track.width * ratio, box.y + box.height / 2, { steps: 6 });
      await page.mouse.up();
    };
    await drag('.trim-handle-start', 0.25);
    await drag('.trim-handle-end', 0.75);
    const expected = await page.evaluate(([w, d]) => import('/ext/recorder/ui.js').then((m) => [m.secondsAt(w * 0.25, w, d), m.secondsAt(w * 0.75, w, d), m.formatTenth(m.secondsAt(w * 0.25, w, d)), m.formatTenth(m.secondsAt(w * 0.75, w, d))]), [track.width, duration]);
    assert.equal(await editor.locator('.trim-start').textContent(), expected[2]);
    assert.equal(await editor.locator('.trim-end').textContent(), expected[3]);
    assert.equal(await editor.locator('.trim-length').textContent(), `${(expected[1] - expected[0]).toFixed(1)} 秒`);
    assert.equal(Number(await editor.locator('.trim-handle-start').getAttribute('aria-valuenow')), expected[0]);
    // 键盘微调 0.1 秒
    await editor.locator('.trim-handle-end').focus();
    await page.keyboard.press('ArrowLeft');
    const end = Math.round((expected[1] - 0.1) * 10) / 10;
    assert.equal(Number(await editor.locator('.trim-handle-end').getAttribute('aria-valuenow')), end);
    const shade = await page.evaluate(() => {
      const t = document.querySelector('.trim-track').getBoundingClientRect();
      const l = document.querySelector('.trim-shade-left').getBoundingClientRect();
      return l.width / t.width;
    });
    assert.ok(Math.abs(shade - 0.25) < 0.03, `框外变暗区域不对：${shade}`);
    await page.screenshot({ path: path.join(output, '2-trim.png') });
    step(`修剪：把手拖到 25% / 75% → 起点 ${expected[2]}、终点 ${expected[3]}（精度 0.1 秒），方向键微调 0.1 秒，框外变暗`);

    // 试听只放框内
    await editor.getByRole('button', { name: '播放' }).click();
    await editor.getByRole('button', { name: '停止' }).waitFor();
    const startedAt = await page.evaluate(() => document.querySelector('.trim-playhead').hidden);
    assert.equal(startedAt, false);
    await editor.getByRole('button', { name: '播放' }).waitFor({ timeout: (end - expected[0]) * 1000 + 4000 });
    step('修剪里「播放」只放框里那一段，放到终点自己停');

    // 取消什么都不做
    await editor.getByRole('button', { name: '取消' }).click();
    await editor.waitFor({ state: 'detached' });
    assert.equal(await dialog.locator('.rec-item').count(), 1);
    await first.getByRole('button', { name: '编辑' }).click();
    await first.locator('.rec-editor .trim-note').filter({ hasText: '黄色把手' }).waitFor({ timeout: 15000 });
    await drag('.trim-handle-start', 0.25);
    await drag('.trim-handle-end', 0.75);
    await first.locator('.rec-editor').getByRole('button', { name: '完成' }).click();
    await page.waitForFunction(() => document.querySelectorAll('.rec-item').length === 2);
    const clip = dialog.locator('.rec-item').first();
    assert.equal(await clip.locator('.rec-name').textContent(), '周会录音（剪辑）');
    const all = (await page.evaluate(() => fetch('/api/call', { method: 'POST', body: JSON.stringify({ cmd: 'recorder_list' }) }).then((r) => r.json()))).result;
    assert.equal(all.length, 2);
    assert.equal(all[0].name, '周会录音（剪辑）');   // 后台索引里也是剪辑名（曾经只在返回值里对）
    assert.equal(all[0].source, all[1].id);
    const original = all.find((i) => i.name === '周会录音');
    assert.equal(original.duration, duration);
    assert.ok(Math.abs(all[0].duration - (expected[1] - expected[0])) <= 0.15, `剪辑时长 ${all[0].duration}`);
    assert.equal((await qa(page)).files.length, 2);
    step(`「取消」不改任何东西；「完成」后多一条「周会录音（剪辑）」在最上面（${all[0].duration} 秒），原录音原样保留（${original.duration} 秒）`);

    // ---- 引用
    const originalRow = dialog.locator('.rec-item').nth(1);
    await originalRow.getByRole('button', { name: '引用' }).click();
    await page.locator('#toasts').filter({ hasText: '已复制路径' }).waitFor();
    const state = await qa(page);
    assert.deepEqual(state.clipboard, [original.path]);
    assert.ok(path.isAbsolute(state.clipboard[0]) && !/\n/.test(state.clipboard[0]) && state.clipboard[0].endsWith('.m4a'));
    assert.equal(path.dirname(state.clipboard[0]), state.dir);
    step(`引用：剪贴板里只有绝对路径 ${state.clipboard[0]}，提示「已复制路径」`);

    // ---- 删除单条（先取消一次）
    await clip.getByRole('button', { name: '删除' }).click();
    await page.locator('#confirm-dialog').getByRole('button', { name: '取消' }).click();
    assert.equal((await qa(page)).files.length, 2);
    await clip.getByRole('button', { name: '删除' }).click();
    await page.locator('#confirm-dialog').getByRole('button', { name: '删除' }).click();
    await page.waitForFunction(() => document.querySelectorAll('.rec-item').length === 1);
    const left = await qa(page);
    assert.deepEqual(left.files, [path.basename(original.path)]);
    step('删除：确认框点「取消」不删；确认后只删这一条（文件一起删），原录音还在');

    // ---- 录音中重载：留下的部分标「未完成」
    await dialog.getByRole('button', { name: '开始录音' }).click();
    await sleep(2600);
    await page.reload();
    await page.waitForFunction(() => window.recorderReady);
    for (let i = 0; i < 100 && (await qa(page)).files.length < 2; i++) await sleep(200);
    const afterReload = await qa(page);
    assert.equal(afterReload.files.length, 2, `重载后没有收尾：${JSON.stringify(afterReload)}`);
    await page.click('#open-recorder');
    await dialog.locator('.rec-flag:not([hidden])').waitFor();
    const unfinished = (await page.evaluate(() => fetch('/api/call', { method: 'POST', body: JSON.stringify({ cmd: 'recorder_list' }) }).then((r) => r.json()))).result[0];
    assert.equal(unfinished.unfinished, true);
    assert.ok(unfinished.duration >= 1, `未完成的录音太短：${unfinished.duration}`);
    assert.equal((await qa(page)).state.recorder_recording, false);
    await page.screenshot({ path: path.join(output, '3-unfinished.png') });
    step(`录音中重载页面：已录部分（${unfinished.duration} 秒）出现在列表里，标「（未完成）」`);

    // ---- dispose 幂等、录音中 dispose 释放
    await dialog.getByRole('button', { name: '开始录音' }).click();
    await sleep(1500);
    await page.evaluate(async () => { await window.recorderExt.dispose('test'); await window.recorderExt.dispose('test'); });
    step('dispose 连调两次不出错（录音中调用：停 MediaRecorder、送最后一块、释放麦克风和 AudioContext）');

    assert.deepEqual(errors, []);
    step('页面没有脚本错误');
  } finally {
    await fs.writeFile(path.join(output, 'report.txt'), report.join('\n') + '\n', 'utf8');
    await browser.close();
    server.kill();
  }
})().catch((error) => { console.error(error); server.kill(); process.exit(1); });
