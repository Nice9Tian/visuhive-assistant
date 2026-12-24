const assert = require("node:assert/strict");
const fs = require("node:fs/promises");
const http = require("node:http");
const path = require("node:path");
const { chromium } = require("../../web/testing_browser.cjs");

(async () => {
  const here = __dirname;
  const dialog = await fs.readFile(path.join(here, "dialog.html"), "utf8");
  const server = http.createServer(async (req, res) => {
    res.setHeader("Content-Type", "text/javascript; charset=utf-8");
    if (req.url === "/") {
      res.setHeader("Content-Type", "text/html; charset=utf-8");
      res.end(`<!doctype html><link rel="stylesheet" href="/base.css"><link rel="stylesheet" href="/tracking.css"><style>main{position:relative;width:100%;height:900px}</style>
        <main><section class="stick-home"><div class="stick-actions"></div></section></main>${dialog}`);
      return;
    }
    if (req.url === "/api.js") {
      res.end(`export async function call(cmd,args={}){window.calls.push([cmd,args]);
        if(cmd==='auto_tracking_get')return structuredClone(window.rules);
        if(cmd==='auto_tracking_set'){window.rules=structuredClone(args);return structuredClone(args);}
        return {};}
        export function on(){return ()=>{};}`); return;
    }
    if (req.url === "/ui.js") {
      res.end(`export function toast(x){window.notices.push(String(x))} export async function run(button,fn){return fn()}`); return;
    }
    if (req.url === "/stick.js") { res.end("export const isReady=()=>true;"); return; }
    if (req.url === '/base.css' || req.url === '/tracking.css') {
      res.setHeader('Content-Type','text/css');
      res.end(await fs.readFile(req.url === '/base.css' ? path.join(here,'../../web/style.css') : path.join(here,'style.css')));return;
    }
    if (req.url === "/ext/ui.js") { res.end(await fs.readFile(path.join(here, "ui.js"))); return; }
    res.writeHead(404); res.end();
  });
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  let browser;
  try {
    browser = await chromium.launch({ channel: "msedge", headless: true });
    const page = await browser.newPage({ viewport: { width: 900, height: 700 } });
    const errors=[]; page.on("pageerror",error=>errors.push(error.message));
    await page.goto(`http://127.0.0.1:${server.address().port}`);
    await page.evaluate(async () => {
      window.calls=[]; window.native=[]; window.notices=[];
      window.rules={autoAdd:false,targets:[{exe:"C:/Demo.exe",class:"DemoWindow"}],blocked:[]};
      window.candidates=[{hwnd:101,pid:202,createdAt:300.5,exe:"C:/Demo.exe",class:"DemoWindow",title:"Demo",visible:true,
        managed:false,tracked:false,attachable:true,rect:{x:120,y:140,w:360,h:240}}];
      window.__winautoGeometry={scale:1,window:{x:0,y:0}};
      window.__TAURI__={core:{invoke:async(name,args={})=>{native.push([name,structuredClone(args)]);
        if(name==="window_list")return structuredClone(candidates);
        if(name==="tracking_apply")return {items:args.items.map(item=>({hwnd:item.hwnd,ok:true}))};
        if(name==="tracking_release"||name==="tracking_close")return true;
        if(name==="tracking_release_all")return 1;
      }}};
      window.mod=await import('/ext/ui.js'); await mod.init();
    });
    assert.equal(await page.getByRole("button",{name:"自动追踪",exact:true}).count(),1);
    await page.getByRole("button",{name:"自动追踪",exact:true}).click();
    await page.waitForSelector('[data-tracking-hwnd="101"]');
    await page.waitForFunction(()=>native.some(([name,args])=>name==="tracking_apply"&&args.items[0]?.visible===true));
    const output=path.join(here,'../../artifacts/auto-tracking-qa');await fs.mkdir(output,{recursive:true});
    const reports=[];
    for(const width of [360,120]) {
      await page.locator('.tracking-frame').evaluate((el,w)=>{el.style.width=w+'px';el.style.left='20px';},width);
      await page.setViewportSize({width:width===120?375:900,height:700});
      const report=await page.locator('.tracking-head').evaluate(el=>({
        width:el.getBoundingClientRect().width,
        buttons:[...el.querySelectorAll('button')].map(b=>{const r=b.getBoundingClientRect();return {title:b.title,width:r.width,height:r.height,hit:b.contains(document.elementFromPoint(r.x+r.width/2,r.y+r.height/2))};}),
        background:getComputedStyle(el.parentElement).backgroundColor,
      }));
      reports.push({windowWidth:width,...report});
      await page.screenshot({path:path.join(output,`frame-${width}.png`)});
      assert.ok(report.buttons.every(b=>b.hit&&b.width>=20&&b.height>=20));
    }
    await fs.writeFile(path.join(output,'visual-report.json'),JSON.stringify(reports,null,2));
    await page.locator('[data-tracking-hwnd="101"] button[title="临时收起"]').click();
    await page.waitForFunction(()=>native.some(([name,args])=>name==="tracking_apply"&&args.items[0]?.visible===false));
    await page.locator('[data-tracking-hwnd="101"] button[title="从记录位置展开"]').click();
    await page.locator('[data-tracking-hwnd="101"] .tracking-head').click({button:"right",position:{x:5,y:5}});
    await page.getByRole("button",{name:"加入“不再追踪”"}).click();
    await page.waitForFunction(()=>calls.some(([name,args])=>name==="auto_tracking_set"&&args.blocked.length===1));
    assert.equal(await page.locator('[data-tracking-hwnd="101"]').count(),0);
    assert.ok(await page.evaluate(()=>native.some(([name,args])=>name==="tracking_release"&&args.hwnd===101)));
    // A blocked candidate is not silently re-added even when auto-add is enabled.
    await page.evaluate(async()=>{rules.autoAdd=true;await mod.dispose();await mod.init();});
    await page.getByRole("button",{name:"自动追踪",exact:true}).click();
    await page.waitForTimeout(100);
    assert.equal(await page.locator('[data-tracking-hwnd="101"]').count(),0);
    await page.evaluate(()=>mod.dispose());
    assert.ok(await page.evaluate(()=>native.some(([name])=>name==="tracking_release_all")));
    assert.deepEqual(errors,[]);
    console.log(JSON.stringify({result:"PASS",checks:["window-settings injection","validated sync","fold/expand","blacklist","auto-add exclusion","dispose restore"]}));
  } finally { await browser?.close(); await new Promise(resolve=>server.close(resolve)); }
})().catch(error=>{console.error(error);process.exitCode=1;});
