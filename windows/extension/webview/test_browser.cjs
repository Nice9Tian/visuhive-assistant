// Real Edge integration test for dynamic WebView widgets. Native child calls are recorded by a Tauri-shaped mock.
// 网页适配器用一个测试用的假子插件 demo（presenter 由本测试服务器现场给出），核心代码不认任何具体子插件。
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const { createServer } = require('node:http');
const path = require('node:path');
const { chromium } = require('../../web/testing_browser.cjs');

const root = path.resolve(__dirname, '../..');
let pages = [{ id: 'webview:docs', title: 'Docs', url: 'https://example.com/start', urls: [{ title: 'Start', url: 'https://example.com/start' }] }];
let permissions = { pages: { 'webview:docs': { access: 'read', folders: [] } }, folders: {} };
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
        layout.setup({items:[...document.querySelectorAll('[data-widget-id]')].map(el=>({id:el.dataset.widgetId,label:el.dataset.widgetLabel,el})),saved:{layout:{}},geometry:()=>null});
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
    const docs = page.locator('[data-widget-id="webview:docs"]');
    await docs.waitFor();
    await page.waitForFunction(() => window.nativeCalls.some(call => call.name === 'webview_page_layout' && call.args.pageId === 'webview:docs' && Array.isArray(call.args.bounds)));
    // 子插件的适配器在第一个子网页创建之前登记给壳：适配脚本只注入之后新建的子网页
    const order = await page.evaluate(() => window.nativeCalls.map(call => call.name));
    assert.ok(order.indexOf('webview_register_adapter') >= 0 && order.indexOf('webview_register_adapter') < order.indexOf('webview_page_layout'), 'adapters are registered before pages are created');
    assert.deepEqual(await page.evaluate(() => window.nativeCalls.find(call => call.name === 'webview_register_adapter').args),
      { id: 'demo', hosts: ['player.example.com'], script: 'adapter.report({});', fields: demoAdapter.fields, limit: 2048 });
    assert.equal(await page.evaluate(() => window.demoMounts || 0), 0, 'a plain page mounts no presenter');
    const initial = await page.evaluate(() => window.webviewLayout.snapshot().filter(item => item.visible));
    for (let i = 0; i < initial.length; i++) for (let j = i + 1; j < initial.length; j++) {
      const a = initial[i].rect, b = initial[j].rect;
      assert.ok(a.x + a.w <= b.x || b.x + b.w <= a.x || a.y + a.h <= b.y || b.y + b.h <= a.y, `initial widgets overlap: ${initial[i].id} / ${initial[j].id}`);
    }
    const robot = docs.locator('.webview-permission');
    assert.equal(await robot.getAttribute('aria-pressed'), 'false');
    await robot.click();
    await page.waitForFunction(() => document.querySelector('[data-widget-id="webview:docs"] .webview-permission')?.getAttribute('aria-pressed') === 'true');
    assert.equal(await robot.getAttribute('aria-pressed'), 'true');
    assert.equal(permissions.pages['webview:docs'].access, 'use');

    // 菜单只在真的压到网页上时才让原生网页暂时让开；离得远的菜单不能把网页藏成空白底板
    const lastDocsBounds = () => page.evaluate(() => [...window.nativeCalls].reverse().find(call => call.name === 'webview_page_layout' && call.args.pageId === 'webview:docs')?.args.bounds);
    const frame = await docs.locator('.webview-frame').boundingBox();
    await page.evaluate(() => { const m = document.createElement('menu'); m.id = 'qa-menu'; m.className = 'context-menu'; Object.assign(m.style, { position: 'fixed', left: '2px', top: '2px', width: '8px', height: '8px', margin: 0, padding: 0 }); document.body.append(m); window.dispatchEvent(new Event('resize')); });
    await page.waitForTimeout(150);
    assert.ok(Array.isArray(await lastDocsBounds()), 'a menu away from the page must not hide the native web page');
    await page.evaluate(({ x, y }) => Object.assign(document.querySelector('#qa-menu').style, { left: `${x}px`, top: `${y}px`, width: '120px', height: '80px' }), { x: frame.x + 20, y: frame.y + 20 });
    await page.waitForFunction(() => document.querySelector('[data-widget-id="webview:docs"]').hasAttribute('data-webview-covered'));
    await page.waitForFunction(() => [...window.nativeCalls].reverse().find(call => call.name === 'webview_page_layout' && call.args.pageId === 'webview:docs')?.args.bounds === null);
    assert.notEqual(await docs.locator('.webview-frame').evaluate(el => getComputedStyle(el).backgroundColor), 'rgb(255, 255, 255)', 'placeholder must not be a white block');
    await page.evaluate(() => document.querySelector('#qa-menu').remove());
    await page.waitForFunction(() => Array.isArray([...window.nativeCalls].reverse().find(call => call.name === 'webview_page_layout' && call.args.pageId === 'webview:docs')?.args.bounds));

    // 壳按网页报声音状态：转给后台并进组件状态摘要（pages[].state.audio），不再写分页 DOM；没变的不重复上报
    const waitFor = async (check, label) => { for (let i = 0; i < 100 && !check(); i++) await new Promise(resolve => setTimeout(resolve, 30)); assert.ok(check(), label); };
    await page.evaluate(() => window.emitNative('webview-page-audio', { pageId: 'webview:docs', playing: true, muted: false }));
    await waitFor(() => audioStates.length === 1, 'audio forwarded to the backend');
    assert.deepEqual(audioStates[0], { page_id: 'webview:docs', playing: true, muted: false });
    await page.evaluate(() => window.emitNative('webview-page-audio', { pageId: 'webview:docs', playing: true, muted: false }));
    await page.evaluate(() => window.emitNative('webview-page-audio', { pageId: 'webview:docs', playing: true, muted: true }));
    await waitFor(() => audioStates.length === 2, 'muted forwarded');
    assert.deepEqual(audioStates[1], { page_id: 'webview:docs', playing: true, muted: true }, 'unchanged audio is not re-sent');
    assert.equal(await docs.getAttribute('data-webview-audio'), null, 'WebView no longer writes audio onto the page DOM');

    await docs.getByRole('button', { name: '网页菜单' }).click();
    assert.ok((await docs.locator('.webview-menu').boundingBox()).x < (await docs.locator('h2').boundingBox()).x, 'menu belongs at the top left');
    await page.getByRole('button', { name: '网页设置' }).click();
    await page.locator('.webview-settings .webview-title').fill('Reference');
    await page.locator('.webview-settings .webview-url').fill('https://example.org/reference');
    await page.getByRole('button', { name: '保存并打开' }).click();
    await page.locator('.webview-settings').waitFor({ state: 'hidden' });
    assert.equal(pages[0].title, 'Reference');
    assert.equal(pages[0].url, 'https://example.org/reference');

    // 壳判定当前网址属于适配器 demo：按适配器 id 动态挂呈现组件，定时主动要状态
    await page.evaluate(() => window.emitNative('webview-page-state', { pageId: 'webview:docs', nativeLabel: 'hidden', url: 'https://player.example.com/watch?v=test', adapter: 'demo', phase: 'finished' }));
    await page.waitForFunction(() => document.querySelector('[data-widget-id="webview:docs"] .demo-mini'));
    await page.waitForFunction(() => document.querySelector('[data-widget-id="webview:docs"] h2').textContent === 'Reference' && window.nativeCalls.some(call => call.args?.url === 'https://player.example.com/watch?v=test'));
    assert.ok(await page.evaluate(() => [...document.querySelectorAll('link[rel="stylesheet"]')].some(link => link.href.endsWith('/ext/webview/plugins/demo/style.css'))), 'presenter style loaded');
    await page.waitForFunction(() => window.nativeCalls.some(call => call.name === 'webview_adapter_action' && call.args.pageId === 'webview:docs' && call.args.action === '__report'), null, { timeout: 4000 });
    assert.equal(pages[0].url, 'https://player.example.com/watch?v=test');
    await page.evaluate(() => window.emitNative('webview-adapter-state', { pageId: 'webview:docs', adapter: 'demo', active: true, state: { title: 'Native bridge song', playing: true } }));
    await waitFor(() => adapterStates.some(item => item.state?.title === 'Native bridge song'), 'adapter state forwarded to the backend summary');
    assert.deepEqual(adapterStates.at(-1), { page_id: 'webview:docs', adapter: 'demo', state: { title: 'Native bridge song', playing: true } });
    await page.evaluate(() => window.webviewLayout.setFolded('webview:docs', true));
    await page.locator('[data-widget-id="webview:docs"] .demo-title').waitFor({ state: 'visible' });
    assert.equal(await docs.locator('[data-widget-fold]').getAttribute('aria-label'), '展开网页');
    assert.equal(await page.locator('[data-widget-id="webview:docs"] .demo-title').textContent(), 'Native bridge song');
    await page.locator('[data-widget-id="webview:docs"] .demo-toggle').click();
    await page.waitForFunction(() => window.nativeCalls.some(call => call.name === 'webview_adapter_action' && call.args.action === 'toggle' && call.args.pageId === 'webview:docs'));
    await docs.getByRole('button', { name: '网页菜单' }).click();
    const foldedWidgetBox = await docs.boundingBox();
    const portalMenuBox = await page.locator('.webview-page-menu:not([hidden])').boundingBox();
    assert.ok(portalMenuBox.height > 40 && portalMenuBox.y + portalMenuBox.height > foldedWidgetBox.y + foldedWidgetBox.height,
      'folded page menu must escape widget clipping through the host overlay');
    await page.getByRole('button', { name: '网页设置' }).click();
    await page.locator('.webview-settings .webview-url').fill('https://example.com/');
    await page.getByRole('button', { name: '保存并打开' }).click();
    await page.waitForFunction(() => document.querySelector('[data-widget-id="webview:docs"]').getBoundingClientRect().height < 100);
    await page.waitForFunction(() => window.nativeCalls.some(call => call.name === 'webview_page_navigate' && call.args.pageId === 'webview:docs' && call.args.url === 'https://example.com/'));
    // 离开页面：壳在导航开始时发清空，后台摘要跟着清空
    await page.evaluate(() => window.emitNative('webview-adapter-state', { pageId: 'webview:docs', adapter: '', active: false, state: null }));
    await waitFor(() => adapterStates.at(-1)?.adapter === '' && adapterStates.at(-1)?.state === null, 'leaving the page clears the component summary');
    // 仿冒域名：壳不会给 adapter，呈现组件保持隐藏
    await page.evaluate(() => window.emitNative('webview-page-state', { pageId: 'webview:docs', nativeLabel: 'hidden', url: 'https://player.example.com.evil.test/', adapter: '', phase: 'finished' }));
    await page.waitForFunction(() => document.querySelector('[data-widget-id="webview:docs"] .demo-mini').hidden);
    await page.evaluate(() => window.emitNative('webview-page-state', { pageId: 'webview:docs', nativeLabel: 'hidden', url: 'https://player.example.com/watch?v=test2', adapter: 'demo', phase: 'finished' }));
    await page.evaluate(() => window.emitNative('webview-adapter-state', { pageId: 'webview:docs', adapter: 'demo', active: true, state: { title: 'Back without stale state', playing: false } }));
    await page.locator('[data-widget-id="webview:docs"] .demo-title').filter({ hasText: 'Back without stale state' }).waitFor({ state: 'visible' });
    assert.equal(await page.evaluate(() => window.demoMounts), 1, 'one presenter per page and adapter');
    await page.evaluate(() => window.webviewLayout.setFolded('webview:docs', false));

    // Agent 读取网页（MCP webview_read）：后台推请求，前端让壳做快照回传；声音和适配器状态由后台按组件摘要补上
    await page.evaluate(() => { window.semanticSnapshot = { url: 'https://player.example.com/watch?v=abc', title: 'Song • Artist', text: 'Song Artist',
      tree: { tag: 'body', children: [{ tag: 'button', name: '暂停' }, { tag: 'div', role: 'slider', name: '音量' }, { tag: 'div', name: '装饰' }] } }; });
    await new Promise(resolve => { const wait = () => sse.length ? resolve() : setTimeout(wait, 50); wait(); });
    pushEvent('webview_read_request', { requestId: 'r1', pageId: 'webview:docs' });
    pushEvent('webview_read_request', { requestId: 'r2', pageId: 'webview:someone-else' });
    await new Promise(resolve => { const wait = () => readResults.some(r => r.request_id === 'r1') ? resolve() : setTimeout(wait, 50); wait(); });
    await page.waitForTimeout(200);
    const read = readResults.find(r => r.request_id === 'r1');
    assert.equal(read.error, '');
    assert.equal(read.result.url, 'https://player.example.com/watch?v=abc', 'the live URL, not the saved one');
    assert.equal(read.result.savedUrl, 'https://player.example.com/watch?v=test2');
    assert.equal(read.result.music, undefined, 'playback comes from the component summary, not the front end');
    assert.deepEqual(read.result.controls, ['button：暂停', 'slider：音量'], 'only named controls are listed');
    assert.equal(readResults.some(r => r.request_id === 'r2'), false, 'a page this host does not have is left to other hosts');
    // 快照失败不再在前端报错：带上 snapshotError 交给后台判断（有适配器状态时照样有用）
    await page.evaluate(() => { window.snapshotFailure = 'WebView 语义快照超时'; });
    pushEvent('webview_read_request', { requestId: 'r3', pageId: 'webview:docs' });
    await new Promise(resolve => { const wait = () => readResults.some(r => r.request_id === 'r3') ? resolve() : setTimeout(wait, 50); wait(); });
    assert.equal(readResults.find(r => r.request_id === 'r3').result.snapshotError, 'WebView 语义快照超时');
    await page.evaluate(() => { window.snapshotFailure = ''; });

    // Agent / 计划任务调用组件方法：后台推 webview_adapter_request，前端让壳执行动作并回传结果
    pushEvent('webview_adapter_request', { requestId: 'a1', pageId: 'webview:docs', adapter: 'demo', action: 'play', args: {} });
    pushEvent('webview_adapter_request', { requestId: 'a2', pageId: 'webview:someone-else', adapter: 'demo', action: 'play', args: {} });
    await new Promise(resolve => { const wait = () => actionResults.some(r => r.request_id === 'a1') ? resolve() : setTimeout(wait, 50); wait(); });
    await page.waitForTimeout(200);
    const acted = actionResults.find(r => r.request_id === 'a1');
    assert.equal(acted.error, '');
    assert.deepEqual(acted.result, { pageId: 'webview:docs', adapter: 'demo', action: 'play', result: { ok: true } });
    assert.equal(actionResults.some(r => r.request_id === 'a2'), false, 'other hosts answer for their own pages');
    assert.equal(await docs.locator('[data-widget-fold]').getAttribute('aria-label'), '收起网页');

    await page.getByRole('button', { name: '创建 WebBrowser' }).click();
    await page.locator('#prompt-input').fill('https://example.net/new');
    await page.getByRole('button', { name: '确定' }).click();
    await page.locator('[data-widget-id="webview:new-1"]').waitFor();
    assert.equal(await page.locator('[data-widget-id="webview:new-1"] .webview-permission').getAttribute('aria-pressed'), 'false');

    await docs.getByRole('button', { name: '网页菜单' }).click();
    await page.getByRole('button', { name: '网页设置' }).click();
    await page.getByRole('button', { name: '删除分页' }).click();
    await docs.waitFor({ state: 'detached' });
    assert.equal(pages.some(item => item.id === 'webview:docs'), false);
    assert.ok(await page.evaluate(() => window.nativeCalls.some(call => call.name === 'webview_page_close' && call.args.pageId === 'webview:docs')));
    assert.equal(await page.evaluate(() => window.demoDisposed), 1, 'presenter disposed with its page');
    assert.deepEqual(errors, []);
    console.log(JSON.stringify({ result: 'PASS', checks: ['native layout bridge', 'adapters registered before pages', 'read/use robot toggle', 'top-left saved-page menu and settings hierarchy', 'folded menu host portal', 'settings persistence', 'audio forwarded to component summary', 'presenter mounted by adapter id', 'folded presenter', 'hidden-page adapter polling', 'adapter state forwarded and cleared', 'spoofed host keeps presenter hidden', 'agent live page read', 'agent adapter action', 'dynamic create', 'native close, delete and presenter dispose', 'no page errors'] }));
  } finally { await browser.close(); server.close(); server.closeAllConnections(); }
})().catch(error => { console.error(error); process.exitCode = 1; server.close(); server.closeAllConnections(); });
