// YouTube Music 子插件：折叠态呈现组件（mini.js）多分页检查 + 网页适配脚本（page.js）在模拟播放器页面里的动作与上报。
// 壳和 WebView 核心用模拟：核心把通用事件 webview-page-state / webview-adapter-state 转给 presenter，动作走 webview_adapter_action。
const { chromium } = require('../../../../web/testing_browser.cjs');
const fs = require('node:fs/promises');
const http = require('node:http');
const path = require('node:path');
const assert = require('node:assert/strict');
(async () => {
  const output = process.env.YTM_QA_DIR || path.join(require('node:os').tmpdir(), 'winauto-ytm-qa');
  await fs.mkdir(output, { recursive: true });
  const server = http.createServer(async (req, res) => {
    const name = req.url.slice(1);
    if (['mini.js', 'mini.css', 'page.js'].includes(name)) {
      res.setHeader('Content-Type', name.endsWith('css') ? 'text/css' : 'text/javascript');
      res.end(await fs.readFile(path.join(__dirname, name))); return;
    }
    if (req.url === '/missing.png') { res.writeHead(404).end(); return; }
    if (req.url === '/player') {
      // 模拟 music.youtube.com 的播放器页面：page.js 由测试按壳的外壳方式包起来运行（adapter 通道换成记录器）
      res.setHeader('Content-Type', 'text/html; charset=utf-8');
      res.end(`<!doctype html><meta charset="utf-8"><ytmusic-player-bar><div class="title">Bar title</div><button class="next-button"></button><button class="previous-button"></button></ytmusic-player-bar>
        <div id="movie_player"></div><video></video><script>
        window.reports=[]; window.clicks=[]; window.adapterGeneration=1;
        const p=document.querySelector('#movie_player'); let vol=40, muted=false, paused=true;
        Object.assign(p,{getVolume:()=>vol,isMuted:()=>muted,setVolume:v=>{vol=v},unMute:()=>{muted=false},playVideo:()=>{paused=false},pauseVideo:()=>{paused=true}});
        const v=document.querySelector('video'); Object.defineProperty(v,'paused',{get:()=>paused}); Object.defineProperty(v,'ended',{get:()=>false});
        document.querySelector('.next-button').onclick=()=>clicks.push('next'); document.querySelector('.previous-button').onclick=()=>clicks.push('previous');
        navigator.mediaSession.metadata=new MediaMetadata({title:'Song A',artist:'Artist A',artwork:[{src:'https://example.com/a.jpg'}]});
        let handler=null, poll=null;
        const adapter={id:'ytmusic',report(state){if(window.adapterGeneration<1)return Promise.resolve(false);reports.push(state);return Promise.resolve(true)},handle(fn){handler=fn},onReport(fn){poll=fn}};
        window.act=(action,args)=>Promise.resolve().then(()=>handler(action,args||{}));
        window.poll=()=>poll();
      </script><script>fetch('/page.js').then(r=>r.text()).then(code=>{(new Function('adapter',code))(adapter);window.ready=true;});</script>`);
      return;
    }
    res.setHeader('Content-Type', 'text/html; charset=utf-8');
    res.end(`<!doctype html><meta charset="utf-8"><link rel="stylesheet" href="/mini.css"><style>body{margin:32px;background:#111923;color:#e8edf4;font:14px system-ui;display:grid;gap:24px}.widget{box-sizing:border-box;width:620px;padding:16px;background:#ffffff08;border:1px solid #ffffff15;border-radius:16px}.widget h2{font-size:14px;margin:0 0 8px}#b{width:320px}</style><section id="a" class="widget folded"><h2>YouTube Music · A</h2></section><section id="b" class="widget folded"><h2>YouTube Music · B</h2></section><script type="module">
      import {mount} from '/mini.js'; window.calls=[];window.errors=[];
      const invoke=async(cmd,args)=>{calls.push({cmd,args});if(window.fail)throw Error('控制失败')};
      // 模拟 WebView 核心：按 pageId 把通用事件交给该页的 presenter
      window.players={};for(const id of ['a','b'])players[id]=mount({host:document.getElementById(id),pageId:id,adapter:'ytmusic',
        send:(action,args)=>invoke('webview_adapter_action',{pageId:id,action,args}),onError:e=>errors.push(e)});
      window.emit=(name,payload)=>{const player=players[payload.pageId];if(!player)return;if(name==='webview-page-state')player.setPageState(payload);else if(name==='webview-adapter-state')player.update(payload)};
      window.ready=true;
    </script>`);
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const browser = await chromium.launch({ channel: 'msedge', headless: true });
  try {
    const page = await browser.newPage({ viewport: { width: 780, height: 650 } });
    const pageErrors = []; page.on('pageerror', error => pageErrors.push(error.message));
    await page.goto(`http://127.0.0.1:${server.address().port}`);
    await page.waitForFunction(() => window.ready);
    // 是不是 YouTube Music 由壳按精确 host 判定后给出 adapter；presenter 只认 adapter id，不自己看网址
    const nav = (pageId, url = 'https://music.youtube.com/', phase = 'finished') => page.evaluate(data => emit('webview-page-state', data),
      { pageId, url, adapter: new URL(url).hostname === 'music.youtube.com' ? 'ytmusic' : '', phase });
    const report = ({ pageId, active = true, ...state }) => page.evaluate(data => emit('webview-adapter-state', data),
      active ? { pageId, adapter: 'ytmusic', active: true, state } : { pageId, adapter: '', active: false, state: null });
    await nav('a'); await nav('b');
    // 网页还没加载过（没收到过状态）：播放照样能点，按「播放」发出去，由核心在后台把网页建出来再执行；音量等有状态才能调
    assert.equal(await page.locator('#a [data-action="toggle"]').isDisabled(), false);
    assert.equal(await page.locator('#a [data-action="toggle"]').getAttribute('aria-label'), '播放（在后台加载网页）');
    assert.equal(await page.locator('#a input').isDisabled(), true);
    assert.match(await page.locator('#a .music-status').textContent(), /后台加载/);
    await page.locator('#a [data-action="toggle"]').click();
    assert.deepEqual(await page.evaluate(() => calls.at(-1)), { cmd: 'webview_adapter_action', args: { pageId: 'a', action: 'play', args: {} } });
    await report({ pageId: 'a', title: 'Morning · 从声音开始', artist: 'Astra / 测试曲目', volume: 35, playing: false });
    await report({ pageId: 'b', title: '夜晚的另一首歌', artist: '独立分页 B', volume: 72, playing: true });
    assert.equal(await page.locator('#a [data-action="toggle"]').getAttribute('aria-label'), '播放');
    assert.equal(await page.locator('#b [data-action="toggle"]').getAttribute('aria-label'), '暂停');
    await page.locator('#a [data-action="next"]').click();
    assert.deepEqual(await page.evaluate(() => calls.at(-1)), { cmd: 'webview_adapter_action', args: { pageId: 'a', action: 'next', args: {} } });
    await page.evaluate(() => window.fail = true);
    await page.locator('#b [data-action="toggle"]').click();
    await page.waitForFunction(() => errors.length === 1);
    assert.equal(await page.locator('#b [data-action="toggle"]').getAttribute('aria-label'), '暂停');
    await page.locator('#a input').focus(); await page.keyboard.press('End');
    await page.waitForFunction(() => calls.some(c => c.args.pageId === 'a' && c.args.action === 'set_volume' && c.args.args.volume === 100));
    assert.equal(await page.locator('#a output').textContent(), '35%', 'failure returns to confirmed volume');
    await report({ pageId: 'a', title: '<img src=x onerror=alert(1)>', artist: '仅作为文字显示', volume: 35, playing: true, artwork: '/missing.png' });
    await page.waitForFunction(() => document.querySelector('#a img').hidden);
    await report({ pageId: 'a', title: 'Morning · 从声音开始', artist: 'Astra / 测试曲目', volume: 35, playing: true, artwork: '/missing.png' });
    assert.equal(await page.locator('#a img').evaluate(el => el.hidden), true);
    for (const id of ['a', 'b']) {
      const overflow = await page.locator('#' + id).evaluate(el => el.scrollWidth > el.clientWidth);
      assert.equal(overflow, false, 'wide and narrow players fit their page');
    }
    await page.screenshot({ path: path.join(output, 'multi-player.png') });
    await nav('a', 'https://example.com/', 'started');
    assert.equal(await page.locator('#a .music-mini').isVisible(), false);
    await report({ pageId: 'a', title: '迟到的旧歌', volume: 100, playing: true });
    await nav('a', 'https://music.youtube.com/');
    assert.equal(await page.locator('#a .music-title').textContent(), '没有在放');
    assert.equal(await page.locator('#a [data-action="toggle"]').getAttribute('aria-label'), '播放（在后台加载网页）', 'a fresh document starts unloaded again');
    await nav('a', 'https://music.youtube.com.evil.example/');
    assert.equal(await page.locator('#a .music-mini').isVisible(), false, 'similar hostname never activates music UI');
    await report({ pageId: 'b', active: false });
    assert.equal(await page.locator('#b .music-title').textContent(), '没有在放');
    assert.equal(await page.locator('#b input').isDisabled(), true, 'no volume control without a confirmed state');
    await report({ pageId: 'b', title: '等待状态超时', volume: 20, playing: true });
    await page.waitForFunction(() => document.querySelector('#b [data-action="toggle"]').disabled, { timeout: 8500 });
    assert.match(await page.locator('#b .music-status').textContent(), /过期/);
    await page.evaluate(() => { players.a.dispose(); players.b.dispose(); });
    assert.equal(await page.locator('.music-mini').count(), 0);
    assert.deepEqual(pageErrors, []);

    // 网页适配脚本：上报字段恰好是 plugin.ini [state] 声明的那些，动作按清单的 action 名执行
    const player = await browser.newPage();
    const playerErrors = []; player.on('pageerror', error => playerErrors.push(error.message));
    await player.goto(`http://127.0.0.1:${server.address().port}/player`);
    await player.waitForFunction(() => window.ready);
    await player.evaluate(() => window.poll());
    const first = await player.evaluate(() => reports.at(-1));
    assert.deepEqual(first, { title: 'Song A', artist: 'Artist A', artwork: 'https://example.com/a.jpg', playing: false, volume: 40 });
    const ini = await fs.readFile(path.join(__dirname, 'plugin.ini'), 'utf8');
    const declared = ini.split('[state]')[1].split('\n[')[0].split('\n').map(line => line.split('=')[0].trim()).filter(key => key && !key.startsWith(';'));
    assert.deepEqual(Object.keys(first).sort(), declared.sort(), 'reports only whitelisted fields');
    const actions = [...ini.matchAll(/^action = (\w+)/gm)].map(match => match[1]);
    assert.deepEqual(actions.sort(), ['next', 'pause', 'play', 'previous', 'set_volume', 'toggle']);
    await player.evaluate(() => act('play'));
    await player.evaluate(() => window.poll());
    assert.equal((await player.evaluate(() => reports.at(-1))).playing, true);
    await player.evaluate(() => act('toggle'));
    await player.evaluate(() => window.poll());
    assert.equal((await player.evaluate(() => reports.at(-1))).playing, false);
    await player.evaluate(() => act('set_volume', { volume: 250 }));
    await player.evaluate(() => window.poll());
    assert.equal((await player.evaluate(() => reports.at(-1))).volume, 100, 'volume is clamped in the page too');
    await player.evaluate(() => act('next'));
    await player.evaluate(() => act('previous'));
    assert.deepEqual(await player.evaluate(() => clicks), ['next', 'previous']);
    await assert.rejects(player.evaluate(() => act('rm -rf')), /不支持的动作/);
    const count = await player.evaluate(() => reports.length);
    await player.waitForTimeout(1300);
    assert.equal(await player.evaluate(() => reports.length), count, 'unchanged state is not re-reported every second');
    // 文档代次还没到（壳在载入完成前不给代次）时上报不算数，之后的定时上报要补发
    await player.evaluate(() => { window.adapterGeneration = 0; navigator.mediaSession.metadata = new MediaMetadata({ title: 'Song B', artist: 'Artist B' }); });
    await player.waitForTimeout(1300);
    assert.equal(await player.evaluate(() => reports.length), count);
    await player.evaluate(() => { window.adapterGeneration = 2; });
    await player.waitForFunction(() => reports.at(-1)?.title === 'Song B', null, { timeout: 3000 });
    assert.deepEqual(playerErrors, []);

    await fs.writeFile(path.join(output, 'multi-report.json'), JSON.stringify({ passed: true, checks: ['two independent pages', 'pageId routing', 'generic adapter action transport', 'confirmed playback and volume on failure', 'broken artwork', 'wide and narrow layout', 'navigation clears state', 'adapter id guard', 'inactive clears state', 'stale disables', 'unloaded page wakes on play', 'dispose removes UI', 'page script whitelisted report', 'page script actions'], limitation: 'Real Edge component verification with simulated native bridge and simulated player page; native YouTube Music bridge is verified on a packaged build.' }, null, 2));
    console.log('YouTube Music plugin presentation and page script passed.');
  } finally { await browser.close(); await new Promise(resolve => server.close(resolve)); }
})().catch(error => { console.error(error); process.exitCode = 1; });
