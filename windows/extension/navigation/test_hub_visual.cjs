const fs = require('node:fs/promises');
const path = require('node:path');
const http = require('node:http');
const assert = require('node:assert/strict');
const { chromium } = require('../../web/testing_browser.cjs');
const root = path.resolve(__dirname, '../..');

(async () => {
  const output = process.env.HUB_QA_DIR || path.join(require('node:os').tmpdir(), 'winauto-hub-qa');
  await fs.mkdir(output, { recursive: true });
  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url, 'http://localhost');
    if (url.pathname === '/api/events') { res.writeHead(200, { 'Content-Type': 'text/event-stream' }); res.end(); return; }
    if (url.pathname === '/api/call') { res.setHeader('Content-Type', 'application/json'); res.end('{"ok":true,"result":{}}'); return; }
    if (url.pathname === '/') {
      res.setHeader('Content-Type', 'text/html; charset=utf-8');
      res.end(`<!doctype html><meta charset="utf-8"><link rel="stylesheet" href="/style.css">
      <style>body{background:#22252b}main{position:relative}h2{margin:0;font-size:16px}</style>
      <header class="topbar"></header><main><section id="hub" class="group" data-hub-host><h2>AI 记事本</h2><div class="notebook-main" data-hub-area style="position:absolute;left:90px;top:36px;right:10px;bottom:10px"></div></section>
      <section id="source" class="group"><div class="webview-head"><h2>一个较长的分页名称用于检查空间限制</h2></div></section>
      <section id="neighbor" class="group"><h2>相邻分页不应被占位符操作遮挡</h2><button>邻页操作</button></section></main>
      <script type="module">
      import * as layout from '/layout.js';
      document.body.classList.add('theme-B');
      const params=new URLSearchParams(location.search),w=+params.get('w'),h=+params.get('h');
      const ids=['panel:table','page:source','page:neighbor'];
      const elements=['hub','source','neighbor'].map(id=>document.getElementById(id));
      const items=ids.map((id,i)=>({id,label:elements[i].querySelector('h2').textContent,el:elements[i]}));
      elements.forEach((el,i)=>el.dataset.widgetId=ids[i]);
      layout.setup({items,saved:{layout:{'panel:table':{x:24,y:24,w:300,h:160},'page:source':{x:24,y:380,w,h},'page:neighbor':{x:24,y:380+h+16,w:320,h:160}},folds:{'page:source':{collapsed:h<120}}},geometry:()=>null});
      window.qaLayout=layout;window.before=layout.snapshot();window.result=layout.sendToHub('page:source');
      </script>`);
      return;
    }
    if (!url.pathname.startsWith('/theme/') && !['/style.css', '/layout.js', '/layout_presets.js', '/api.js', '/ui.js'].includes(url.pathname)) { res.writeHead(204).end(); return; }
    res.setHeader('Content-Type', url.pathname.endsWith('.css') ? 'text/css' : 'text/javascript');
    res.end(await fs.readFile(path.join(root, url.pathname.startsWith('/theme/') ? '' : 'web', url.pathname.slice(1))));
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  let browser;
  const reports = [];
  try {
    browser = await chromium.launch({ channel: 'msedge', headless: true });
    const page = await browser.newPage({ viewport: { width: 800, height: 800 }, reducedMotion: 'reduce' });
    page.on('pageerror', error => console.error('Page error:', error.message));
    for (const [w, h] of [[320, 60], [220, 40], [220, 160], [480, 260]]) {
      await page.goto(`http://127.0.0.1:${server.address().port}/?w=${w}&h=${h}`);
      await page.waitForFunction(() => window.result, null, {timeout:5000});
      const report = await page.evaluate(() => {
        const ghost=document.querySelector('.hub-ghost'); ghost.scrollIntoView({block:'center'});
        const r=ghost.getBoundingClientRect();
        const buttons=[...ghost.querySelectorAll('button')].map(button=>{
          const b=button.getBoundingClientRect(),hit=document.elementFromPoint(b.x+b.width/2,b.y+b.height/2);
          return {label:button.textContent,contained:b.left>=r.left&&b.right<=r.right&&b.top>=r.top&&b.bottom<=r.bottom,clickable:hit===button||button.contains(hit),bounds:{x:b.x-r.x,y:b.y-r.y,w:b.width,h:b.height}};
        });
        const before=window.before.find(p=>p.id==='page:neighbor').rect,after=window.qaLayout.snapshot().find(p=>p.id==='page:neighbor').rect;
        const inline=document.querySelector('.widget-hub-inline'),decoration=getComputedStyle(inline,'::before'),buttonRect=inline.getBoundingClientRect();
        const decorationContained=parseFloat(decoration.width)<=buttonRect.width+1&&parseFloat(decoration.height)<=buttonRect.height+1;
        return {width:r.width,height:r.height,buttons,decorationContained,decoration:{width:decoration.width,height:decoration.height},neighborUnchanged:JSON.stringify(before)===JSON.stringify(after)};
      });
      await page.screenshot({path:path.join(output,`ghost-${w}x${h}.png`)});
      const returned = await page.evaluate(() => {
        const original=window.before.find(p=>p.id==='page:source').rect;
        document.querySelector('.hub-ghost-actions button:last-child').click();
        return {ghostGone:!document.querySelector('.hub-ghost'),exact:JSON.stringify(original)===JSON.stringify(window.qaLayout.snapshot().find(p=>p.id==='page:source').rect)};
      });
      reports.push({...report,returned});
    }
    await fs.writeFile(path.join(output, 'ghost-report.json'), JSON.stringify(reports, null, 2));
    console.log(JSON.stringify(reports, null, 2));
    assert.ok(reports.every(r=>r.buttons.every(b=>b.contained&&b.clickable)&&r.decorationContained&&r.neighborUnchanged&&r.returned.ghostGone&&r.returned.exact), 'Ghost actions and button decoration must fit; neighbors and exact return must be preserved');
  } finally {
    await browser?.close();
    await new Promise(resolve => server.close(resolve));
  }
})().catch(error => { console.error(error); process.exitCode = 1; });
