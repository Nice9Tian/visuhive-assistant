const { chromium } = require('../../web/testing_browser.cjs');
const http = require('node:http');
const fs = require('node:fs/promises');
const path = require('node:path');
const assert = require('node:assert/strict');
(async () => {
  const output = process.env.GLOW_QA_DIR || path.join(require('node:os').tmpdir(), 'winauto-resource-qa');
  await fs.mkdir(output, { recursive: true });
  const html = `<!doctype html><meta charset="utf-8"><link rel="stylesheet" href="/style.css">
    <style>body{background:#263443;color:#edf5f8;font:14px system-ui;margin:40px}.stick{position:relative;width:720px;height:260px;border-radius:14px;background:#ffffff0d}.stick-head{display:flex;align-items:center;gap:12px;padding:12px}h2{font-size:15px;margin:0}button{margin-left:auto}.folded{height:48px}</style>
    <div class="stick" data-widget-id="stick:test"><div class="stick-head"><h2>音乐播放器</h2><button onclick="window.clicks++">收起</button></div></div>
    <div class="stick webview-page" data-widget-id="webview:a"><div class="webview-head"><h2>WebBrowser</h2><button>菜单</button></div></div>
    <script type="module">import {createResourceGlow} from '/resource_view.js';window.clicks=0;window.settings={enabled:true,excludedPages:[]};let pending=false;const schedule=()=>{if(!pending){pending=true;requestAnimationFrame(()=>{pending=false;view.render()})}};const view=createResourceGlow(()=>settings,schedule);window.render=schedule;window.ready=true;</script>`;
  const server = http.createServer(async (req, res) => {
    if (req.url === '/') { res.setHeader('Content-Type', 'text/html; charset=utf-8'); res.end(html); return; }
    if (!['/style.css', '/resource_view.js', '/resources.js'].includes(req.url)) { res.writeHead(404).end(); return; }
    res.setHeader('Content-Type', req.url.endsWith('.css') ? 'text/css' : 'text/javascript');
    res.end(await fs.readFile(path.join(__dirname, req.url.slice(1))));
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const browser = await chromium.launch({ channel: 'msedge', headless: true });
  try {
    const page = await browser.newPage({ viewport: { width: 850, height: 430 } });
    const errors=[]; page.on('pageerror', e=>errors.push(e.message));
    await page.goto(`http://127.0.0.1:${server.address().port}`);
    await page.waitForFunction(()=>window.ready);
    const snapshot={pages:[{id:'stick:test',nativeWindow:{hwnd:11,pid:22}}],windows:[{managed:true,pageId:'stick:test',hwnd:11,pid:22}]};
    const sample={pid:22,alive:true,cpu:{available:true,percent:37},gpu:{available:true,percent:2},memory:{available:true,workingSetBytes:512*1024**2},audio:{available:true,hasSession:true,sessionActive:true,playing:true,peak:.2}};
    const emit = (name,detail)=>page.evaluate(({name,detail})=>window.dispatchEvent(new CustomEvent(name,{detail})),{name,detail});
    const telemetry=()=>emit('winauto-process-telemetry',{sampledAtMs:Date.now(),processes:[sample]});
    await emit('winauto-host-snapshot',snapshot); await telemetry();
    const layer=page.locator('.glow-resource');
    await page.waitForFunction(()=>document.querySelector('.glow-resource')?.dataset.playing==='true');
    assert.equal(await layer.getAttribute('data-busy'),'true');
    await page.locator('[data-widget-id="stick:test"] button').click(); assert.equal(await page.evaluate(()=>clicks),1);
    await page.screenshot({path:path.join(output,'resources-active.png')});
    await page.evaluate(()=>{document.querySelector('.stick').classList.add('folded');render()});
    await page.screenshot({path:path.join(output,'resources-folded.png')});
    await page.emulateMedia({reducedMotion:'reduce'});
    assert.equal(await layer.evaluate(el=>getComputedStyle(el,'::after').animationName),'none');
    const bounds=await page.evaluate(()=>({label:document.querySelector('.glow-resource-label').getBoundingClientRect().toJSON(),button:document.querySelector('button').getBoundingClientRect().toJSON()}));
    assert.ok(bounds.label.right<bounds.button.left,'resource text must not cover controls');
    await page.waitForFunction(()=>document.querySelector('.glow-resource')?.dataset.busy==='false',{},{timeout:7000});
    assert.match(await layer.getAttribute('aria-label'),/过期/);
    await telemetry();
    await page.waitForFunction(()=>document.querySelector('.glow-resource')?.dataset.busy==='true');
    const rebound={pages:[{id:'stick:test',nativeWindow:{hwnd:12,pid:22}}],windows:[{managed:true,pageId:'stick:test',hwnd:12,pid:22}]};
    await emit('winauto-host-snapshot',rebound);
    await page.waitForFunction(()=>document.querySelector('.glow-resource')?.dataset.busy==='false');
    assert.match(await layer.getAttribute('aria-label'),/不可用/,'new HWND must not inherit old PID sample');
    await telemetry();
    await page.waitForFunction(()=>document.querySelector('.glow-resource')?.dataset.busy==='true');
    await emit('winauto-host-snapshot',{...snapshot,windows:[{...snapshot.windows[0],pid:99}]});
    await layer.waitFor({state:'detached'});
    await emit('winauto-host-snapshot',snapshot); await telemetry();
    await layer.waitFor({state:'visible'});
    await page.evaluate(()=>{settings.excludedPages=['stick:test'];render()});
    await layer.waitFor({state:'detached'});
    await page.evaluate(()=>{settings.excludedPages=[];render()});
    await layer.waitFor({state:'visible'});
    await emit('winauto-host-snapshot',{pages:[],windows:[]});
    await layer.waitFor({state:'detached'});
    // WebView 分页：没有按页的进程采样，只有快照里的组件状态摘要 pages[].state.audio（WebView2 按网页报的声音）
    const web = page.locator('[data-widget-id="webview:a"] .glow-resource');
    await emit('winauto-host-snapshot',{pages:[{id:'webview:a'}],windows:[]});
    assert.equal(await web.count(),0,'a silent web page gets no sound glow');
    await emit('winauto-host-snapshot',{pages:[{id:'webview:a',state:{audio:'muted'}}],windows:[]});
    assert.equal(await web.count(),0,'a muted web page gets no sound glow');
    await emit('winauto-host-snapshot',{pages:[{id:'webview:a',state:{audio:'playing',adapter:'Demo'}}],windows:[]});
    await web.waitFor({state:'attached'});
    assert.equal(await web.getAttribute('data-playing'),'true');
    assert.equal(await web.getAttribute('data-busy'),'false');
    assert.equal(await web.getAttribute('aria-label'),'网页正在播放声音');
    await emit('winauto-host-snapshot',{pages:[{id:'webview:a',state:{audio:'silent'}}],windows:[]});
    await web.waitFor({state:'detached'});
    assert.deepEqual(errors,[]);
    await fs.writeFile(path.join(output,'resources-report.json'),JSON.stringify({source:'synthetic host event replay, not native telemetry',passed:true,checks:['mapping','busy and sound','folded','input pass-through','reduced motion','label clearance','expiry','PID mismatch','exclusions','unbind','web page sound']},null,2));
    console.log('Resource browser checks passed; event replay only.');
  } finally { await browser.close(); await new Promise(resolve=>server.close(resolve)); }
})().catch(error=>{console.error(error);process.exitCode=1});
