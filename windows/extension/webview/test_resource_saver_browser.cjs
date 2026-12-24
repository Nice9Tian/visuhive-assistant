// 宿主省资源请求（/resource_saver.js，游戏模式用）：开着时原生网页关掉、分页留着，定时同步也不会把它建回来；
// 正在出声的网页按请求保留；撤销后看得见的马上建回来，原来在后台跑着的在窗口外面建回来。壳用 Tauri 形状的假对象记录调用。
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const { createServer } = require('node:http');
const path = require('node:path');
const { chromium } = require('../../web/testing_browser.cjs');

const root = path.resolve(__dirname, '../..');
const pages = [
  { id: 'webview:docs', title: 'Docs', url: 'https://docs.example.com/', urls: [{ title: 'Docs', url: 'https://docs.example.com/' }] },
  { id: 'webview:music', title: 'Music', url: 'https://player.example.com/', urls: [{ title: 'Music', url: 'https://player.example.com/' }] },
];
const permissions = { pages: { 'webview:docs': { access: 'use', folders: [] }, 'webview:music': { access: 'use', folders: [] } }, folders: {} };
const sse = [];
const actionResults = [];
const pushEvent = (event, data) => { for (const res of sse) res.write(`data: ${JSON.stringify({ event, data })}\n\n`); };
const demoAdapter = { id: 'demo', name: 'DemoPlayer', label: 'Demo Player', hosts: ['player.example.com'], script: 'adapter.report({});',
  fields: { title: { type: 'text', max: 300 }, playing: { type: 'bool' } }, limit: 2048 };

const server = createServer(async (req, res) => {
  try {
    const url = new URL(req.url, 'http://localhost');
    if (url.pathname === '/api/events') { res.writeHead(200, { 'Content-Type': 'text/event-stream' }); res.write(': open\n\n'); sse.push(res); req.on('close', () => sse.splice(sse.indexOf(res), 1)); return; }
    if (url.pathname === '/api/call') {
      let body = ''; for await (const chunk of req) body += chunk;
      const { cmd, args = {} } = JSON.parse(body);
      let result = {};
      if (cmd === 'webview_list') result = { pages };
      if (cmd === 'webview_adapters') result = { version: '1.0.0', adapters: [demoAdapter], errors: {} };
      if (cmd === 'window_permissions_get') result = permissions;
      if (cmd === 'webview_adapter_result') { actionResults.push(args); result = true; }
      res.setHeader('Content-Type', 'application/json'); res.end(JSON.stringify({ ok: true, result })); return;
    }
    if (url.pathname === '/') {
      const panel = await fs.readFile(path.join(__dirname, 'panel.html'), 'utf8');
      res.setHeader('Content-Type', 'text/html; charset=utf-8');
      res.end(`<!doctype html><html lang="zh-CN"><meta charset="utf-8"><link rel="stylesheet" href="/style.css"><link rel="stylesheet" href="/ext/webview/style.css"><body class="theme-B"><header class="topbar"></header><main><section id="groups" class="groups"></section><div id="panels">${panel}</div></main><div id="toasts"></div><dialog id="message-dialog"><h3 id="message-title"></h3><p id="message-text"></p><details id="message-details"><pre></pre></details><button data-close>确定</button></dialog><dialog id="prompt-dialog"><h3 id="prompt-title"></h3><label><span id="prompt-label"></span><input id="prompt-input"></label><button data-close>取消</button><button id="prompt-ok">确定</button></dialog><script>
        window.nativeCalls=[]; window.nativeListeners={};
        const answer=(name,args)=>name==='webview_page_close'?true:name==='webview_adapter_action'?{pageId:args.pageId,adapter:'demo',action:args.action,result:{ok:true}}:name==='webview_register_adapter'?{id:args.id,hosts:args.hosts}:undefined;
        window.__TAURI__={core:{invoke:(name,args)=>{window.nativeCalls.push({name,args});return Promise.resolve(answer(name,args));}},event:{listen:(name,fn)=>{(window.nativeListeners[name]??=new Set()).add(fn);return Promise.resolve(()=>window.nativeListeners[name].delete(fn));}}};
        window.emitNative=(name,payload)=>{for(const fn of window.nativeListeners[name]||[])fn({payload})};
      </script><script type="module">
        import * as layout from '/layout.js'; import * as permissions from '/permissions.js'; import {init} from '/ext/webview/ui.js';
        import * as saver from '/resource_saver.js';
        document.querySelector('.webview-home').dataset.widgetId='panel:webview';
        await permissions.setup(); await init();
        layout.setup({items:[...document.querySelectorAll('[data-widget-id]')].map(el=>({id:el.dataset.widgetId,label:el.dataset.widgetLabel,el})),saved:{layout:{},folds:{'webview:music':{collapsed:true}}},geometry:()=>null});
        window.saver=saver; window.ready=true;
      </script>`); return;
    }
    const rel = url.pathname.startsWith('/ext/webview/') ? `extension/webview/${url.pathname.slice(13)}`
      : url.pathname.startsWith('/theme/') ? url.pathname.slice(1) : `web/${url.pathname.slice(1)}`;
    const file = path.resolve(root, rel);
    if (!file.startsWith(root + path.sep)) { res.writeHead(403); res.end(); return; }
    res.setHeader('Content-Type', file.endsWith('.css') ? 'text/css' : 'text/javascript'); res.end(await fs.readFile(file));
  } catch (error) { res.writeHead(500); res.end(String(error)); }
});

const waitFor = (check) => new Promise((resolve, reject) => {
  const deadline = Date.now() + 5000;
  const tick = () => check() ? resolve() : Date.now() > deadline ? reject(new Error('timeout')) : setTimeout(tick, 50);
  tick();
});

(async () => {
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const browser = await chromium.launch({ headless: true, channel: 'msedge' });
  try {
    const page = await browser.newPage({ viewport: { width: 1000, height: 900 } });
    const errors = []; page.on('pageerror', error => errors.push(error.message));
    await page.goto(`http://127.0.0.1:${server.address().port}`);
    await page.waitForFunction(() => window.ready);
    const native = (name, pageId, from = 0) => page.evaluate(([name, pageId, from]) =>
      window.nativeCalls.slice(from).filter(call => call.name === name && call.args.pageId === pageId).map(call => call.args), [name, pageId, from]);
    const mark = () => page.evaluate(() => window.nativeCalls.length);

    // 看得见的 Docs 建好；折叠着的 Music 被播放器按钮在窗口外面建好、正在放歌
    await page.waitForFunction(() => window.nativeCalls.some(call => call.name === 'webview_page_layout' && call.args.pageId === 'webview:docs' && Array.isArray(call.args.bounds)));
    pushEvent('webview_adapter_request', { requestId: 'm1', pageId: 'webview:music', adapter: 'demo', action: 'play', args: {} });
    await page.waitForFunction(() => window.nativeCalls.some(call => call.name === 'webview_page_layout' && call.args.pageId === 'webview:music' && Array.isArray(call.args.bounds)));
    await page.evaluate(() => window.emitNative('webview-adapter-state', { pageId: 'webview:music', adapter: 'demo', active: true, state: { title: 'Song', playing: true } }));
    await waitFor(() => actionResults.some(r => r.request_id === 'm1'));
    await page.evaluate(() => window.emitNative('webview-page-audio', { pageId: 'webview:music', playing: true, muted: false }));
    await page.waitForTimeout(100);

    // 开省资源（保留出声的）：Docs 关掉并显示说明，Music 在放歌不关
    let from = await mark();
    await page.evaluate(() => window.saver.setResourceSaver('game-mode', { keepAudible: true }));
    await page.waitForFunction(() => document.querySelector('[data-widget-id="webview:docs"]').hasAttribute('data-webview-suspended'));
    assert.equal((await native('webview_page_close', 'webview:docs', from)).length, 1);
    assert.equal((await native('webview_page_close', 'webview:music', from)).length, 0, '正在出声的网页保留');
    const note = await page.evaluate(() => getComputedStyle(document.querySelector('[data-widget-id="webview:docs"] .webview-frame'), '::after').content);
    assert.match(note, /游戏模式下网页先关掉了/);

    // 定时同步（每 2 秒）不会把它建回来；Agent 调它的方法得到明确的错误
    from = await mark();
    await page.waitForTimeout(2300);
    assert.equal((await native('webview_page_layout', 'webview:docs', from)).filter(args => Array.isArray(args.bounds)).length, 0);
    pushEvent('webview_adapter_request', { requestId: 'd1', pageId: 'webview:docs', adapter: 'demo', action: 'play', args: {} });
    await waitFor(() => actionResults.some(r => r.request_id === 'd1'));
    assert.match(actionResults.find(r => r.request_id === 'd1').error, /游戏模式/);

    // 改成不保留出声的：Music 也关掉
    from = await mark();
    await page.evaluate(() => window.saver.setResourceSaver('game-mode', { keepAudible: false }));
    await page.waitForFunction(() => document.querySelector('[data-widget-id="webview:music"]').hasAttribute('data-webview-suspended'));
    assert.equal((await native('webview_page_close', 'webview:music', from)).length, 1);

    // 撤销：看得见的 Docs 马上建回来；原来在后台跑着的 Music 在窗口外面建回来
    from = await mark();
    await page.evaluate(() => window.saver.setResourceSaver('game-mode', null));
    await page.waitForFunction(() => !document.querySelector('[data-webview-suspended]'));
    await page.waitForFunction((from) => window.nativeCalls.slice(from).some(call => call.name === 'webview_page_layout' && call.args.pageId === 'webview:docs' && Array.isArray(call.args.bounds)), from);
    await page.waitForFunction((from) => window.nativeCalls.slice(from).some(call => call.name === 'webview_page_layout' && call.args.pageId === 'webview:music' && Array.isArray(call.args.bounds) && call.args.bounds[0] < 0), from);
    assert.deepEqual(await page.evaluate(() => window.saver.resourceSaver()), { active: false, keepAudible: true, sources: [] });
    assert.deepEqual(errors, []);
    console.log(JSON.stringify({ result: 'PASS', checks: ['visible page closed', 'audible page kept', 'periodic sync stays closed',
      'agent call rejected while closed', 'keepAudible off closes audible page', 'restore visible page', 'restore background page off-screen'] }));
  } finally {
    await browser.close();
    server.close();
  }
})().catch(error => { console.error(error); process.exit(1); });
