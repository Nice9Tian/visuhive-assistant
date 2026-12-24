// 每个扩展的每个控件都跑一遍：扩展有没有在控件上另外「画」外观。
// 做法：扩展的面板 / 对话框（以及 WebView 子插件的呈现组件）按宿主的方式放进页面，加载宿主样式和主题，
// 对每个按钮、输入框、下拉框、文本框记下表面（背景、阴影、边框、透明度、滤镜，含 ::before / ::after），
// 以及它外面一直到分页的每一层的底色；然后停用扩展自己的 CSS 再记一次，两次不同的地方就是扩展自己画的。
// 文字颜色不比：扩展可以用主题色给文字、图标上色（静态检查 backend/test_extension_theme.py 管颜色必须来自主题）。
// 确实要不一样的写进 ALLOWED（带理由），并同步到 theme/theme_exception.md。
const assert = require("node:assert/strict");
const fs = require("node:fs/promises");
const { createServer } = require("node:http");
const path = require("node:path");
const { chromium } = require("./testing_browser.cjs");

const root = path.resolve(__dirname, "..");
const ALLOWED = {
  // "扩展id|选择器描述|属性": "理由（同步写进 theme/theme_exception.md）"
};

function parseIni(text) {
  const out = {}; let section = "";
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.replace(/[;#].*$/, "").trim();
    if (!line) continue;
    const head = line.match(/^\[(.+)\]$/);
    if (head) { section = head[1]; continue; }
    const [key, ...rest] = line.split("=");
    (out[section] ||= {})[key.trim()] = rest.join("=").trim();
  }
  return out;
}

async function extensions() {
  const list = [];
  for (const id of await fs.readdir(path.join(root, "extension"))) {
    const ini = path.join(root, "extension", id, "extension.ini");
    try { await fs.access(ini); } catch { continue; }
    const web = parseIni(await fs.readFile(ini, "utf8")).web || {};
    if (!web.panel && !web.html) continue;
    const plugins = [];
    const pluginRoot = path.join(root, "extension", id, "plugins");
    for (const name of await fs.readdir(pluginRoot).catch(() => [])) {
      const plugin = parseIni(await fs.readFile(path.join(pluginRoot, name, "plugin.ini"), "utf8").catch(() => "")).plugin || {};
      if (plugin.presenter) plugins.push({ name, presenter: plugin.presenter, style: plugin.style || "" });
    }
    list.push({ id, web, plugins });
  }
  return list;
}

const server = createServer(async (req, res) => {
  try {
    const url = new URL(req.url, "http://localhost");
    let file;
    if (url.pathname.startsWith("/theme/")) file = path.join(root, "theme", url.pathname.slice(7));
    else if (url.pathname.startsWith("/ext/")) file = path.join(root, "extension", url.pathname.slice(5));
    else if (url.pathname === "/blank") { res.setHeader("Content-Type", "text/html; charset=utf-8"); res.end("<!doctype html><meta charset=utf-8>"); return; }
    else file = path.join(root, "web", url.pathname.slice(1));
    const type = file.endsWith(".css") ? "text/css" : file.endsWith(".js") ? "text/javascript" : "text/html; charset=utf-8";
    res.setHeader("Content-Type", type); res.end(await fs.readFile(file));
  } catch { res.writeHead(404); res.end(); }
});

// 在页面里执行：记下每个控件的表面和外层底色
function snapshot() {
  const SURFACE = ["backgroundColor", "backgroundImage", "boxShadow", "outlineStyle", "opacity", "filter", "backdropFilter"];
  // 外层只比底色：垫在控件底下的底色会改变控件的样子（宿主按钮的高光层是叠加在下面颜色上的）
  const LAYER = ["backgroundColor", "backgroundImage"];
  // 边框只在真的画出来时才比（宽度为 0 时边框颜色跟着文字颜色变，看不见）
  const border = (cs, side) => {
    const width = cs[`border${side}Width`], style = cs[`border${side}Style`];
    return width === "0px" || style === "none" ? "none" : `${width} ${style} ${cs[`border${side}Color`]}`;
  };
  const describe = (el) => {
    const parts = [];
    for (let e = el; e && !e.matches?.(".widget, #extension-dialogs > *"); e = e.parentElement) {
      parts.unshift(e.tagName.toLowerCase() + (e.className && typeof e.className === "string" ? "." + e.className.trim().split(/\s+/).join(".") : "")
        + (e.dataset?.action ? `[data-action=${e.dataset.action}]` : ""));
    }
    return parts.join(" > ");
  };
  const out = {};
  document.querySelectorAll(".widget button, .widget input, .widget select, .widget textarea, #extension-dialogs button, #extension-dialogs input, #extension-dialogs select, #extension-dialogs textarea").forEach((el, index) => {
    const key = `${index} ${describe(el)}`;
    const entry = {};
    for (const [pseudo, tag] of [[null, ""], ["::before", "::before "], ["::after", "::after "]]) {
      const cs = getComputedStyle(el, pseudo);
      for (const prop of SURFACE) entry[tag + prop] = cs[prop];
      for (const side of ["Top", "Right", "Bottom", "Left"]) entry[`${tag}border${side}`] = border(cs, side);
    }
    // 外面一直到分页（或对话框）的每一层：扩展不能在控件底下另外铺底色
    let depth = 0;
    for (let e = el.parentElement; e && !e.matches(".widget, #extension-dialogs"); e = e.parentElement) {
      if (e.parentElement?.matches("#extension-dialogs")) break;
      const cs = getComputedStyle(e);
      for (const prop of LAYER) entry[`outer${++depth}:${e.className || e.tagName.toLowerCase()} ${prop}`] = cs[prop];
    }
    out[key] = entry;
  });
  return out;
}

(async () => {
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  const browser = await chromium.launch({ headless: true, channel: "msedge" });
  const report = {};
  const problems = [];
  try {
    for (const ext of await extensions()) {
      const page = await browser.newPage({ viewport: { width: 1200, height: 900 } });
      await page.goto(`${base}/blank`);
      const panel = ext.web.panel ? await fs.readFile(path.join(root, "extension", ext.id, ext.web.panel), "utf8") : "";
      const dialogs = ext.web.html ? await fs.readFile(path.join(root, "extension", ext.id, ext.web.html), "utf8") : "";
      const styles = [ext.web.style && `/ext/${ext.id}/${ext.web.style}`, ...ext.plugins.filter(p => p.style).map(p => `/ext/${ext.id}/plugins/${p.name}/${p.style}`)].filter(Boolean);
      await page.setContent(`<!doctype html><meta charset="utf-8"><link rel="stylesheet" href="${base}/style.css">
        ${styles.map(href => `<link rel="stylesheet" data-extension-style href="${base}${href}">`).join("")}
        <style>*, *::before, *::after { transition: none !important; animation: none !important; }</style>
        <body class="theme-B"><main id="panels">${panel}</main><div id="extension-dialogs">${dialogs}</div></body>`, { waitUntil: "load" });
      // 宿主怎么放面板，这里就怎么放（main.js / layout.js）：面板根元素当分页，没带玻璃类的补 .widget-glass
      await page.evaluate(() => {
        for (const el of document.querySelector("#panels").children) {
          if (el.matches("menu, .context-menu, dialog")) continue;
          el.classList.add("widget");
          if (el.dataset.appearance !== "bare" && !el.matches(".group, .table-panel")) el.classList.add("widget-glass");
        }
      });
      // WebView 子插件的呈现组件（脚本生成，不在静态 HTML 里）：实际挂出来
      for (const plugin of ext.plugins) {
        await page.evaluate(async ({ url }) => {
          const host = document.createElement("section");
          host.className = "group widget folded";
          document.querySelector("#panels").append(host);
          const presenter = (await import(url)).mount({ host, pageId: "p", adapter: "a", send: async () => ({}) });
          presenter.setPageState?.({ pageId: "p", adapter: "a", phase: "finished" });
        }, { url: `${base}/ext/${ext.id}/plugins/${plugin.name}/${plugin.presenter}` });
      }
      const withExtension = await page.evaluate(snapshot);
      await page.evaluate(() => document.querySelectorAll("link[data-extension-style]").forEach(link => { link.disabled = true; }));
      const hostOnly = await page.evaluate(snapshot);
      report[ext.id] = Object.keys(withExtension).length;
      for (const [control, props] of Object.entries(withExtension)) {
        for (const [prop, value] of Object.entries(props)) {
          if (hostOnly[control]?.[prop] === value) continue;
          const allowKey = `${ext.id}|${control.replace(/^\d+ /, "")}|${prop}`;
          if (ALLOWED[allowKey]) continue;
          problems.push(`${ext.id}  ${control}\n    ${prop}: 宿主 ${JSON.stringify(hostOnly[control]?.[prop])} → 扩展 ${JSON.stringify(value)}`);
        }
      }
      await page.close();
    }
    assert.deepEqual(problems, [], "扩展在控件上另外画了外观（改用宿主主题，确需例外写进 ALLOWED 和 theme/theme_exception.md）：\n" + problems.join("\n"));
    console.log(JSON.stringify({ result: "PASS", controlsChecked: report }));
  } finally {
    await browser.close();
    server.close();
  }
})().catch(error => { console.error(error.message || error); process.exit(1); });
