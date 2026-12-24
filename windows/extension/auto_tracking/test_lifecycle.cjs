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
      res.end(`<!doctype html><style>main{position:relative;width:900px;height:900px}.tracking-frame{position:absolute}.tracking-head{display:flex}</style>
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
    await page.locator('[data-tracking-hwnd="101"] button[title="临时收起"]').click();
    await page.waitForFunction(()=>native.some(([name,args])=>name==="tracking_apply"&&args.items[0]?.visible===false));
    await page.locator('[data-tracking-hwnd="101"] button[title="从记录位置展开"]').click();
    await page.locator('[data-tracking-hwnd="101"]').click({button:"right",position:{x:5,y:5}});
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
    // Stop while the native directory request is pending: no late frame may survive.
    await page.evaluate(async()=>{
      rules={autoAdd:true,targets:[],blocked:[]}; await mod.init();
      const oldInvoke=window.__TAURI__.core.invoke;
      window.__TAURI__.core.invoke=async(name,args)=>{
        if(name==='window_list')return new Promise(resolve=>window.finishList=()=>resolve(structuredClone(candidates)));
        return oldInvoke(name,args);
      };
    });
    await page.getByRole('button',{name:'自动追踪',exact:true}).click();
    await page.waitForFunction(()=>typeof finishList==='function');
    await page.evaluate(async()=>{await mod.dispose();finishList();});
    await page.waitForTimeout(100);
    assert.equal(await page.locator('.tracking-frame').count(),0,'disposed directory request must not recreate tracked frames');
    console.log(JSON.stringify({result:"PASS",checks:["window-settings injection","validated sync","fold/expand","blacklist","auto-add exclusion","dispose restore"]}));
  } finally { await browser?.close(); await new Promise(resolve=>server.close(resolve)); }
})().catch(error=>{console.error(error);process.exitCode=1;});
