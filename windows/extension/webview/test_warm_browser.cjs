// 后台展开：分页一直折叠、原生网页从没建过时，点折叠态播放器的按钮或 Agent 调方法，要先在窗口外面把网页建出来、
// 等适配器报到再执行动作，之后照常按折叠状态藏起来。壳用 Tauri 形状的假对象记录调用。
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const { createServer } = require('node:http');
const path = require('node:path');
const { chromium } = require('../../web/testing_browser.cjs');

const root = path.resolve(__dirname, '../..');
let pages = [{ id: 'webview:music', title: 'Music', url: 'https://player.example.com/', urls: [{ title: 'Music', url: 'https://player.example.com/' }] }];
let permissions = { pages: { 'webview:music': { access: 'use', folders: [] } }, folders: {} };
let next = 1;
const sse = [];
const readResults = [];
const actionResults = [];
const adapterStates = [];
const audioStates = [];
const pushEvent = (event, data) => { for (const res of sse) res.write(`data: ${JSON.stringify({ event, data })}\n\n`); };
const demoAdapter = { id: 'demo', name: 'DemoPlayer', label: 'Demo Player', hosts: ['player.example.com'], script: 'adapter.report({});',
  fields: { title: { type: 'text', max: 300 }, playing: { type: 'bool' } }, limit: 2048, presenter: 'plugins/demo/presenter.js', style: 'plugins/demo/style.css' };
// 假 presenter：遵守子插件契约 mount({host, pageId, adapter, send, onError}) → {element, setPageState, update, dispose}
const demoPresenter = `export function mount({ host, pageId, adapter, send }) {
  const root = document.createElement('div'); root.className = 'demo-mini'; root.hidden = true; root.dataset.widgetFoldContent = '';
  root.innerHTML = '<div class="demo-title">没有在放</div><button type="button" class="demo-toggle">切换</button>';
  host.append(root); window.demoMounts = (window.demoMounts || 0) + 1;
  let active = false;
  root.querySelector('button').onclick = () => send('toggle', {});
  return { element: root,
    setPageState(state) { if (state.pageId !== pageId) return; active = state.adapter === adapter; root.hidden = !active; if (!active || state.phase === 'started') root.querySelector('.demo-title').textContent = '没有在放'; },
    update(payload) { if (!active || payload.pageId !== pageId) return; root.querySelector('.demo-title').textContent = payload.active === false ? '没有在放' : payload.state.title; },
    dispose() { root.remove(); window.demoDisposed = (window.demoDisposed || 0) + 1; } };
}`;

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
      if (cmd === 'webview_adapter_state') { adapterStates.push(args); result = { pageId: args.page_id }; }
      if (cmd === 'webview_audio_state') { audioStates.push(args); result = { pageId: args.page_id }; }
      if (cmd === 'webview_read_result') { readResults.push(args); result = true; }
      if (cmd === 'webview_adapter_result') { actionResults.push(args); result = true; }
      if (cmd === 'window_permissions_get') result = permissions;
      if (cmd === 'window_permissions_set') {
        permissions.pages[args.page_id] = { access: args.access, folders: [] };
        result = { pageId: args.page_id, access: args.access, folders: [], state: permissions };
      }
      if (cmd === 'webview_create') {
        result = { id: `webview:new-${next++}`, title: args.title, url: args.url, urls: [{ title: args.title, url: args.url }] };
        pages.push(result); permissions.pages[result.id] = { access: 'read', folders: [] };
      }
      if (cmd === 'webview_update') {
        const index = pages.findIndex(page => page.id === args.page_id);
        pages[index] = { ...pages[index], ...(args.title == null ? {} : { title: args.title }), ...(args.url == null ? {} : { url: args.url }), ...(args.urls == null ? {} : { urls: args.urls }) };
        if (!pages[index].urls.some(item => item.url === pages[index].url)) pages[index].urls.unshift({ title: pages[index].title, url: pages[index].url });
        result = pages[index];
      }
      if (cmd === 'webview_delete') {
        pages = pages.filter(page => page.id !== args.page_id); delete permissions.pages[args.page_id];
        result = { pageId: args.page_id, deleted: true };
      }
      res.setHeader('Content-Type', 'application/json'); res.end(JSON.stringify({ ok: true, result })); return;
    }
    if (url.pathname === '/ext/webview/plugins/demo/presenter.js') { res.setHeader('Content-Type', 'text/javascript'); res.end(demoPresenter); return; }
    if (url.pathname === '/ext/webview/plugins/demo/style.css') { res.setHeader('Content-Type', 'text/css'); res.end('.demo-mini{padding:8px 2px 2px;min-height:40px}.demo-mini[hidden]{display:none}'); return; }
    if (url.pathname === '/') {
      const panel = await fs.readFile(path.join(__dirname, 'panel.html'), 'utf8');
      res.setHeader('Content-Type', 'text/html; charset=utf-8');
      res.end(`<!doctype html><html lang="zh-CN"><meta charset="utf-8"><link rel="stylesheet" href="/style.css"><link rel="stylesheet" href="/ext/webview/style.css"><body class="theme-B"><header class="topbar"></header><main><section id="groups" class="groups"></section><div id="panels">${panel}</div></main><div id="toasts"></div><dialog id="message-dialog"><h3 id="message-title"></h3><p id="message-text"></p><details id="message-details"><pre></pre></details><button data-close>确定</button></dialog><dialog id="prompt-dialog"><h3 id="prompt-title"></h3><label><span id="prompt-label"></span><input id="prompt-input"></label><button data-close>取消</button><button id="prompt-ok">确定</button></dialog><script>
        window.nativeCalls=[]; window.nativeListeners={};
        const answer=(name,args)=>name==='webview_semantic_snapshot'?window.semanticSnapshot:name==='webview_page_close'?true:name==='webview_adapter_action'?{pageId:args.pageId,adapter:'demo',action:args.action,result:{ok:true}}:name==='webview_register_adapter'?{id:args.id,hosts:args.hosts}:undefined;
        window.__TAURI__={core:{invoke:(name,args)=>{window.nativeCalls.push({name,args});if(name==='webview_semantic_snapshot'&&window.snapshotFailure)return Promise.reject(new Error(window.snapshotFailure));return Promise.resolve(answer(name,args));}},event:{listen:(name,fn)=>{(window.nativeListeners[name]??=new Set()).add(fn);return Promise.resolve(()=>window.nativeListeners[name].delete(fn));}}};
        window.emitNative=(name,payload)=>{for(const fn of window.nativeListeners[name]||[])fn({payload})};
      </script><script type="module">
        import * as layout from '/layout.js'; import * as permissions from '/permissions.js'; import {init} from '/ext/webview/ui.js';
        document.querySelector('.webview-home').dataset.widgetId='panel:webview';
        await permissions.setup(); await init();
        layout.setHostInsets('navigation', {left:54});
        layout.setup({items:[...document.querySelectorAll('[data-widget-id]')].map(el=>({id:el.dataset.widgetId,label:el.dataset.widgetLabel,el})),saved:{layout:{},folds:{'webview:music':{collapsed:true}}},geometry:()=>null});
        window.webviewLayout=layout; window.webviewPermissions=permissions;
      </script>`); return;
    }
    const rel = url.pathname.startsWith('/ext/webview/') ? `extension/webview/${url.pathname.slice(13)}` : `web/${url.pathname.slice(1)}`;
    const file = path.resolve(root, rel);
    if (!file.startsWith(root + path.sep)) { res.writeHead(403); res.end(); return; }
    res.setHeader('Content-Type', file.endsWith('.css') ? 'text/css' : 'text/javascript'); res.end(await fs.readFile(file));
  } catch (error) { res.writeHead(500); res.end(String(error)); }
});

(async () => {
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const browser = await chromium.launch({ headless: true, channel: 'msedge' });
  try {
    const page = await browser.newPage({ viewport: { width: 1000, height: 760 } });
    const errors = []; page.on('pageerror', error => errors.push(error.message));
    await page.goto(`http://127.0.0.1:${server.address().port}`);
    const music = page.locator('[data-widget-id="webview:music"]');
    await music.waitFor();
    await page.waitForFunction(() => document.querySelector('[data-widget-id="webview:music"] .demo-mini'));
    await page.waitForTimeout(300);
    const layouts = () => page.evaluate(() => window.nativeCalls.filter(call => call.name === 'webview_page_layout' && call.args.pageId === 'webview:music').map(call => call.args.bounds));
    assert.ok((await layouts()).every(bounds => bounds === null), 'a page folded from the start never creates its native WebView');

    // 折叠态播放器的按钮：先在窗口外面建网页，等适配器报到，再执行动作
    await page.evaluate(() => { document.querySelector('[data-widget-id="webview:music"] .demo-mini').hidden = false; });
    await music.locator('.demo-toggle').click();
    await page.waitForFunction(() => window.nativeCalls.some(call => call.name === 'webview_page_layout' && call.args.pageId === 'webview:music' && Array.isArray(call.args.bounds)));
    const warm = (await layouts()).find(Array.isArray);
    assert.ok(warm[0] + warm[2] < 0 && warm[1] + warm[3] < 0, `created outside the visible window: ${warm}`);
    await page.waitForTimeout(400);
    assert.equal(await page.evaluate(() => window.nativeCalls.some(call => call.name === 'webview_adapter_action' && call.args.action === 'toggle')), false,
      'the action waits for the adapter to report');
    await page.evaluate(() => window.emitNative('webview-adapter-state', { pageId: 'webview:music', adapter: 'demo', active: true, state: { title: 'Warm song', playing: false } }));
    await page.waitForFunction(() => window.nativeCalls.some(call => call.name === 'webview_adapter_action' && call.args.pageId === 'webview:music' && call.args.action === 'toggle'));
    await page.waitForFunction(() => [...window.nativeCalls].reverse().find(call => call.name === 'webview_page_layout' && call.args.pageId === 'webview:music')?.args.bounds === null);
    const creations = (await layouts()).filter(Array.isArray).length;

    // 已经建过：Agent / 计划任务的方法调用直接执行，不再重建
    pushEvent('webview_adapter_request', { requestId: 'w1', pageId: 'webview:music', adapter: 'demo', action: 'play', args: {} });
    await new Promise(resolve => { const wait = () => actionResults.some(r => r.request_id === 'w1') ? resolve() : setTimeout(wait, 50); wait(); });
    assert.equal(actionResults.find(r => r.request_id === 'w1').error, '');
    assert.equal((await layouts()).filter(Array.isArray).length, creations, 'no second off-screen creation once the page exists');
    assert.deepEqual(errors, []);
    console.log(JSON.stringify({ result: 'PASS', checks: ['folded page is not created up front', 'first action creates it off-screen',
      'action waits for the adapter', 'hidden again after warm-up', 'agent call reuses the page'] }));
  } finally {
    await browser.close();
    server.close();
  }
})().catch(error => { console.error(error); process.exit(1); });
