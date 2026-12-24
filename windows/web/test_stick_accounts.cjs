// Account-aware stick host contract: placeholders, validated receipts, races and lost generations.
const assert = require("node:assert/strict");
const fs = require("node:fs/promises");
const { createServer } = require("node:http");
const path = require("node:path");
const { chromium } = require("./testing_browser.cjs");

const root = path.resolve(__dirname, "..");
let saved = [];
const server = createServer(async (req, res) => {
  try {
    const url = new URL(req.url, "http://localhost");
    if (url.pathname === "/api/events") { res.writeHead(200, { "Content-Type": "text/event-stream" }); res.end(); return; }
    if (url.pathname === "/api/call") {
      let body = ""; for await (const chunk of req) body += chunk;
      const request = JSON.parse(body || "{}");
      if (request.cmd === "ui_settings_set" && request.args.sticks) saved = structuredClone(request.args.sticks);
      res.setHeader("Content-Type", "application/json");
      res.end(JSON.stringify({ ok: true, result: request.args || {} }));
      return;
    }
    if (url.pathname === "/favicon.ico") { res.writeHead(204); res.end(); return; }
    if (url.pathname === "/stick/icon") { res.writeHead(204); res.end(); return; }
    if (url.pathname === "/") {
      res.setHeader("Content-Type", "text/html; charset=utf-8");
      res.end(`<!doctype html><meta charset="utf-8"><style>
        html,body{margin:0} main{position:relative;min-height:1200px}.group{box-sizing:border-box}.stick-head{height:40px}.stick-body{height:180px}
      </style><header class="topbar"></header><main><div id="groups"></div></main><dialog id="stick-dialog"><div id="stick-list"></div><button id="stick-refresh"></button><button id="stick-ok"></button></dialog>
      <script type="module">
        import * as layout from "/layout.js";
        import * as stick from "/stick.js";
        import { registerWindowCandidateValidator } from "/window_matching.js";
        const settings={sticks:[],layout:{},hidden:[],folds:{}};
        let generation=0, pending=null;
        window.availableWindows=[];
        window.invocations=[];
        window.__TAURI__={core:{invoke:async(name,args={})=>{
          window.invocations.push({name,args});
          if(name==="stick_list")return structuredClone(window.availableWindows);
          if(name==="stick_attach_validated"){
            if(pending) await pending;
            return { ...args, generation:++generation, title:"WeChat", class:"Qt", exe:"C:/WeChat.exe", rect:{x:20,y:20,w:300,h:240} };
          }
          if(name==="stick_detach_generation")return true;
          if(name==="stick_detach")return true;
          if(name==="stick_attach")return {hwnd:args.hwnd,pid:202,createdAt:300.25,generation:++generation,
            title:"WeChat",class:"Qt",exe:"C:/WeChat.exe",rect:{x:20,y:20,w:300,h:240}};
          if(name==="stick_set_maximized")return {...args};
          if(name==="center_unattached_window")return {...args,rect:{x:100,y:100,w:300,h:240}};
          return null;
        }}};
        registerWindowCandidateValidator("wechat",{matches:()=>true,validate:async({candidate,binding})=>({
          accept:candidate.observation?.identity===binding.stableIdentity, accountState:"main",
          stableIdentity:candidate.observation?.identity, reason:"test"
        })});
        stick.mountSaved(settings,()=>({scale:1,window:{x:0,y:0},work:{width:900,height:700}}));
        layout.setup({items:[...document.querySelectorAll("[data-widget-id]")].map(el=>({id:el.dataset.widgetId,label:el.dataset.widgetLabel,el})),saved:settings,geometry:()=>null});
        await stick.start();
        window.hostStick=stick; window.hostLayout=layout; window.settings=settings;
        window.setAttachGate=()=>{let resolve; pending=new Promise(r=>resolve=r); return ()=>{pending=null;resolve();};};
        window.lost=[]; window.offline=[]; window.loginRequests=[];
        addEventListener("winauto-window-lost",e=>window.lost.push(e.detail));
        addEventListener("winauto-window-offline-expand",e=>window.offline.push(e.detail));
        addEventListener("winauto-window-login-request",e=>window.loginRequests.push(e.detail));
      </script>`);
      return;
    }
    const file = path.join(root, url.pathname.startsWith("/theme/") ? "" : "web", url.pathname.slice(1));
    res.setHeader("Content-Type", "text/javascript"); res.end(await fs.readFile(file));
  } catch (error) { res.writeHead(500); res.end(String(error)); }
});

(async () => {
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  const browser = await chromium.launch({ headless: true, channel: "msedge" });
  try {
    const page = await browser.newPage({ viewport: { width: 900, height: 700 } });
    const errors=[]; page.on("pageerror",e=>errors.push(e.stack||e.message)); page.on("console",m=>m.type()==="error"&&errors.push(m.text()));
    await page.goto(`http://127.0.0.1:${server.address().port}`);
    await page.waitForFunction(()=>window.hostStick?.isReady(),null,{timeout:5000}).catch(error=>{
      throw new Error(`${error.message}; page errors: ${errors.join(" | ")}`);
    });
    const placeholder = await page.evaluate(()=>window.hostStick.createAccountPlaceholder({
      id:"wechat-alice", label:"微信-alice-未登录", exe:"C:/WeChat.exe", validatorId:"wechat", stableIdentity:"alice", accountName:"alice"
    }));
    assert.deepEqual(placeholder,{pageId:"stick:wechat-alice",created:true});
    assert.equal(saved[0].stableIdentity,"alice");
    assert.equal(saved[0].accountName,"alice");
    assert.equal(await page.locator('[data-widget-id="stick:wechat-alice"] .stick-account-offline').isVisible(),true);
    const proposal={validatorId:"wechat",stableIdentity:"alice",proposalId:7,window:{
      hwnd:101,pid:202,createdAt:300.25,exe:"C:/WeChat.exe",observation:{identity:"alice"}
    }};
    const receipt=await page.evaluate(p=>window.hostStick.attachValidatedCandidate("stick:wechat-alice",p),proposal);
    assert.equal(receipt.generation,1); assert.equal(receipt.validation.accept,true);
    assert.equal((await page.evaluate(()=>window.hostStick.nativeBindings()))[0].generation,1);
    const maxButton=page.locator('[data-widget-id="stick:wechat-alice"] .stick-maximize');
    await maxButton.click();
    await page.waitForFunction(()=>window.invocations.some(item=>item.name==="stick_set_maximized"&&item.args.maximized===true));
    assert.equal(await maxButton.getAttribute("aria-pressed"),"true");
    assert.equal(await maxButton.getAttribute("title"),"退出最大化");
    await maxButton.click();
    await page.waitForFunction(()=>window.invocations.some(item=>item.name==="stick_set_maximized"&&item.args.maximized===false));
    assert.equal(await maxButton.getAttribute("aria-pressed"),"false");
    assert.deepEqual(await page.evaluate(()=>window.invocations.filter(item=>item.name==="stick_set_maximized").map(item=>item.args)),[
      {hwnd:101,pid:202,createdAt:300.25,maximized:true},
      {hwnd:101,pid:202,createdAt:300.25,maximized:false}
    ]);
    await maxButton.click();
    await page.waitForFunction(()=>document.querySelector('.stick-maximize')?.getAttribute('aria-pressed')==='true');
    await page.evaluate(()=>dispatchEvent(new CustomEvent("winauto-stick",{detail:{event:"restored",hwnd:101,pid:202,createdAt:300.25,generation:1}})));
    assert.equal(await maxButton.getAttribute("aria-pressed"),"false","原生标题栏还原也必须退出宿主最大化态");
    const plate=page.locator('[data-widget-id="stick:wechat-alice"]');
    await plate.locator('.stick-free').click();
    await page.waitForFunction(()=>window.invocations.some(item=>item.name==="stick_detach"&&item.args.hwnd===101));
    assert.equal(await plate.evaluate(el=>el.classList.contains("released")),true);
    assert.equal(saved[0].released,true);
    await page.evaluate(()=>{window.availableWindows=[{hwnd:101,pid:202,createdAt:300.25,exe:"C:/WeChat.exe",class:"Qt",title:"WeChat",observation:{identity:"alice"}}];});
    await plate.locator('.stick-reattach').click();
    await page.waitForFunction(()=>window.invocations.some(item=>item.name==="stick_attach"&&item.args.hwnd===101));
    await page.waitForFunction(()=>document.querySelector('[data-widget-id="stick:wechat-alice"]')?.classList.contains("released")===false);
    assert.equal(saved[0].released,false);
    // 用户点进了这个窗口：底板出现明显描边；焦点离开（hwnd 0）或点进别的窗口时描边消失
    const focus=hwnd=>page.evaluate(h=>dispatchEvent(new CustomEvent("winauto-stick",{detail:{event:"focus",hwnd:h,previous:0}})),hwnd);
    // 外部窗口在组件下面：底板内容区挖掉玻璃层，点一下才把焦点交给窗口
    await page.waitForFunction(()=>document.querySelector('[data-widget-id="stick:wechat-alice"]').classList.contains("has-window"));
    assert.ok(await plate.evaluate(el=>parseFloat(el.style.getPropertyValue("--hole-w"))>0),"内容区位置写进 --hole-*");
    const engages=()=>page.evaluate(()=>window.invocations.filter(item=>item.name==="stick_engage").length);
    await plate.locator(".stick-body").dispatchEvent("pointerdown",{button:0});
    assert.equal(await engages(),1,"点底板内容区把焦点交给下面的窗口");
    assert.deepEqual(await page.evaluate(()=>window.invocations.filter(item=>item.name==="stick_engage").at(-1).args),{hwnd:101});
    await focus(101);
    await plate.locator(".stick-body").dispatchEvent("pointerdown",{button:0});
    assert.equal(await engages(),1,"已经点进去了（穿透中）不再重复请求");
    assert.equal(await plate.evaluate(el=>el.classList.contains("is-engaged")),true,"点进窗口后底板要描边");
    await focus(0);
    assert.equal(await plate.evaluate(el=>el.classList.contains("is-engaged")),false,"点回外部后描边消失");
    await focus(999);
    assert.equal(await plate.evaluate(el=>el.classList.contains("is-engaged")),false);
    // An old-generation destroy event is ignored; the exact generation takes the account offline and expands its placeholder.
    await page.evaluate(()=>dispatchEvent(new CustomEvent("winauto-stick",{detail:{event:"destroyed",hwnd:101,pid:202,createdAt:300.25,generation:99}})));
    assert.equal((await page.evaluate(()=>window.hostStick.nativeBindings())).length,1);
    await page.evaluate(()=>dispatchEvent(new CustomEvent("winauto-stick",{detail:{event:"destroyed",hwnd:101,pid:202,createdAt:300.25,generation:2}})));
    assert.equal((await page.evaluate(()=>window.hostStick.nativeBindings())).length,0);
    assert.deepEqual(await page.evaluate(()=>({lost:window.lost[0],offline:window.offline[0]})),{
      lost:{pageId:"stick:wechat-alice",reason:"destroyed",hwnd:101,pid:202,createdAt:300.25,generation:2,validatorId:"wechat",stableIdentity:"alice"},
      offline:{pageId:"stick:wechat-alice",reason:"destroyed",hwnd:101,pid:202,createdAt:300.25,generation:2,validatorId:"wechat",stableIdentity:"alice"}
    });
    await page.locator('[data-widget-id="stick:wechat-alice"] .stick-launch').click();
    assert.deepEqual(await page.evaluate(()=>window.loginRequests[0]),{
      pageId:"stick:wechat-alice",validatorId:"wechat",stableIdentity:"alice",accountName:"alice"
    });
    // Cancellation while native attach is pending must release that exact receipt rather than publishing it.
    await page.evaluate(()=>{window.openGate=window.setAttachGate();});
    const late=page.evaluate(p=>window.hostStick.attachValidatedCandidate("stick:wechat-alice",p),{...proposal,proposalId:8,window:{...proposal.window,hwnd:102}}).then(()=>"ok",e=>e.message);
    await page.waitForFunction(()=>window.invocations.some(item=>item.name==="stick_attach_validated"&&item.args.hwnd===102));
    await page.evaluate(()=>{window.hostStick.cancelValidatedAttach("stick:wechat-alice");window.openGate();});
    assert.match(await late,/过期/);
    assert.ok(await page.evaluate(()=>window.invocations.some(item=>item.name==="stick_detach_generation"&&item.args.hwnd===102&&item.args.generation===3)));
    await page.evaluate(()=>window.hostStick.centerUnattachedWindow({hwnd:103,pid:204,createdAt:305}));
    assert.deepEqual(await page.evaluate(()=>window.invocations.findLast(item=>item.name==="center_unattached_window").args),{hwnd:103,pid:204,createdAt:305});
    assert.deepEqual(errors,[]);
    console.log(JSON.stringify({result:"PASS",checks:["placeholder","validated receipt","maximize restore","unpin repin","generation lost guard","offline expand","late rollback","center-only bridge","engaged outline"]}));
  } finally { await browser.close(); server.close(); }
})().catch(error=>{console.error(error);server.close();process.exitCode=1;});
