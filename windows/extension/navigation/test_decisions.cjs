const { chromium } = require('../../web/testing_browser.cjs');
const { createServer } = require('node:http');
const fs = require('node:fs/promises');
const path = require('node:path');
const assert = require('node:assert/strict');
const root = path.resolve(__dirname, '../..');
const output = process.env.NAV_QA_DIR || path.join(require('node:os').tmpdir(), 'winauto-navigation-qa');
const server = createServer(async (req, res) => {
  try {
    const url = new URL(req.url, 'http://localhost');
    if (url.pathname === '/api/events') { res.writeHead(200, { 'Content-Type': 'text/event-stream' }); res.end(); return; }
    if (url.pathname === '/api/call') { res.setHeader('Content-Type', 'application/json'); res.end('{"ok":true,"result":{}}'); return; }
    if (url.pathname === '/') {
      res.setHeader('Content-Type', 'text/html; charset=utf-8');
      res.end(`<!doctype html><html lang="zh-CN"><link rel="stylesheet" href="/style.css"><link rel="stylesheet" href="/ext/navigation/style.css"><style>body{background:#18222b}main{height:2600px}.sample{padding:25px}textarea{width:90%}</style><body class="theme-B"><header class="topbar"><h1>决策气泡验收</h1></header><main><section class="table-panel sample" data-widget-id="panel:table"><h2>AI 记事本</h2><textarea aria-label="笔记">继续工作，不打断输入。</textarea></section><section class="table-panel sample" data-widget-id="page:work"><h2>项目资料</h2></section></main><div id="toasts"></div><script type="module">
        import * as layout from '/layout.js';import {createDecisionView} from '/ext/navigation/decisions.js';
        layout.setup({items:['panel:table','page:work'].map((id,i)=>({id,label:i?'项目资料':'AI 记事本',el:document.querySelector('[data-widget-id="'+id+'"]')})),saved:{layout:{'panel:table':{x:70,y:24,w:500,h:280},'page:work':{x:70,y:2100,w:500,h:280}}},geometry:()=>null});
        window.calls=[];window.mode='success';window.events=[];
        document.addEventListener('winauto-navigation-end',e=>events.push(e.detail));
        window.view=createDecisionView({host:document.body,navigate:id=>layout.navigateTo(id,matchMedia('(prefers-reduced-motion: reduce)').matches?'auto':'smooth'),respond:async value=>{calls.push(value);if(mode==='fail')throw Error('网络暂时不可用');if(mode==='defer')await new Promise((resolve,reject)=>{window.reply={resolve,reject};});}});
        window.requests=[{requestId:'r1',pageId:'page:work',agentName:'Astra',prompt:'选择下一步处理方式',status:'pending',options:[{id:'accept',label:'采用建议'},{id:'revise',label:'继续修改'},{id:'later',label:'稍后处理'}]}];
        window.layout=layout;window.ready=true;
      </script>`); return;
    }
    const rel = url.pathname.startsWith('/ext/navigation/') ? 'extension/navigation/' + url.pathname.slice(16) : (url.pathname.startsWith('/theme/') ? '' : 'web/') + url.pathname.slice(1);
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
    const errors = []; page.on('pageerror', error => { errors.push(error.message); console.error(error.message); });
    await page.goto(`http://127.0.0.1:${server.address().port}`); await page.waitForFunction(() => window.ready);
    await page.getByRole('textbox', { name: '笔记' }).focus();
    await page.evaluate(() => view.setRequests(requests));
    assert.equal(await page.evaluate(() => document.activeElement.getAttribute('aria-label')), '笔记', 'new decision must not steal typing focus');
    await page.screenshot({ path: path.join(output, 'decisions.png') });
    await page.getByRole('button', { name: '跳转到分页' }).click();
    await page.waitForFunction(() => events.some(e => e.id === 'page:work' && e.status === 'completed'));
    assert.ok((await page.locator('[data-widget-id="page:work"]').boundingBox()).y < 700);
    await page.getByRole('button', { name: '采用建议', exact: true }).click();
    await page.getByText('已提交，等待确认', { exact: true }).waitFor();
    assert.equal(await page.locator('.decision-card').count(), 1, 'transport success alone cannot resolve a decision');
    assert.equal(await page.getByRole('button', { name: '采用建议', exact: true }).isDisabled(), true);
    assert.deepEqual(await page.evaluate(() => calls), [{ requestId: 'r1', optionId: 'accept' }]);
    await page.evaluate(() => view.setRequests([])); assert.equal(await page.locator('.viewport-decisions').isVisible(), false);
    await page.evaluate(() => { mode='fail';requests[0].requestId='r2';view.setRequests(requests); });
    await page.getByRole('button', { name: '继续修改', exact: true }).click();
    await page.getByText('未能提交：网络暂时不可用', { exact: true }).waitFor();
    assert.equal(await page.getByRole('button', { name: '继续修改', exact: true }).isEnabled(), true);
    await page.keyboard.press('Escape'); assert.equal(await page.locator('.decision-panel').isVisible(), false);
    assert.equal(await page.getByRole('button', { name: '1 个待决策请求' }).getAttribute('aria-expanded'), 'false');
    await page.keyboard.press('Enter'); assert.equal(await page.locator('.decision-panel').isVisible(), true);
    await page.evaluate(() => layout.setVisible('page:work',false));
    await page.getByRole('button', { name: '跳转到分页' }).click();
    await page.getByText('目标分页已隐藏或移除', { exact: true }).waitFor();
    await page.evaluate(() => { requests[0].prompt='<img src=x onerror=alert(1)>'.repeat(10);view.setRequests([...requests,...requests]); });
    assert.equal(await page.locator('.decision-card').count(), 1);assert.equal(await page.locator('.decision-card img').count(), 0);
    assert.equal(await page.locator('.decision-prompt').textContent(), '<img src=x onerror=alert(1)>'.repeat(10), 'mutating caller snapshot must still update displayed prompt');
    await page.setViewportSize({ width: 375, height: 430 });
    const box = await page.locator('.decision-panel').boundingBox();assert.ok(box.x>=0 && box.x+box.width<=375 && box.y+box.height<=430);
    await page.screenshot({ path: path.join(output, 'decisions-compact.png') });
    // Independent requests and a delayed failure must not resurrect a resolved card.
    await page.setViewportSize({width:900,height:700});
    await page.evaluate(() => { mode='defer';requests[0].prompt='请求 A';requests[0].requestId='a';window.second={...requests[0],requestId:'b',prompt:'请求 B'};view.setRequests([...requests,second]); });
    await page.locator('.decision-card').first().getByRole('button',{name:'采用建议',exact:true}).click();
    assert.equal(await page.locator('.decision-card').last().getByRole('button',{name:'采用建议',exact:true}).isEnabled(),true);
    await page.evaluate(() => { view.setRequests([second]);reply.reject(Error('迟到的失败')); });
    assert.equal(await page.locator('.decision-card').count(),1);
    assert.equal(await page.locator('.decision-prompt').textContent(),'请求 B');
    assert.equal(await page.locator('.decision-status').textContent(),'');
    await page.getByRole('textbox',{name:'笔记'}).focus();
    await page.getByRole('button',{name:'采用建议',exact:true}).focus();
    await page.evaluate(() => {second.prompt='请求 B 更新';view.setRequests([second]);});
    assert.equal(await page.evaluate(()=>document.activeElement.textContent),'采用建议','snapshot update preserves keyboard option focus');
    await page.evaluate(() => view.setRequests([]));
    assert.equal(await page.evaluate(()=>document.activeElement.getAttribute('aria-label')),'笔记','last resolution restores original input focus');
    await page.evaluate(() => view.dispose());assert.equal(await page.locator('.viewport-decisions').count(),0);
    assert.deepEqual(errors, []);
    const report={result:'PASS',checks:['no focus steal','real layout navigation','confirmed resolution only','duplicate submission disabled','failure retry','Escape collapse and keyboard reopen','missing target','safe untrusted text','duplicate request','narrow viewport','independent requests','late failure after resolution','snapshot updates retain option focus','last resolution returns input focus','dispose'],limitation:'Response transport and snapshots are simulated; production backend wiring and native shell not tested'};
    await fs.writeFile(path.join(output,'decisions-report.json'),JSON.stringify(report,null,2));console.log(JSON.stringify(report));
  } finally { await browser.close(); }
})().catch(error=>{console.error(error);process.exitCode=1;}).finally(()=>{server.close();server.closeAllConnections();});
