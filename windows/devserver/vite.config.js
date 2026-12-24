// WinAuto 界面开发服务器（Linux 开发账号用，见 README.md）。
//
// 浏览器只连这个 Vite；它做三件事：
//   1. web/ 下的文件原样发出去（不经 Vite 转换），和后台 backend/server.py 发的字节一样；
//      HTML 只多插一行 /@vite/client，用来收「整页刷新」。没带 winauto_token Cookie 的请求不在这里发，交给后台回 403。
//   2. 其余请求（/api/call、/api/events、/ext/…、/theme/…、/shortcut/icon、/stick/icon、/desktop/frost、
//      扩展登记的 POST 接口如 /mcp、带 ?token= 的 / /detached.html /wallpaper.html）原样转给
//      http://127.0.0.1:$WINAUTO_PORT 上的后台。changeOrigin 把 Host 改成 127.0.0.1:<端口>，后台的 Host 校验照常通过；
//      Cookie 由浏览器自己带，这里不加不改：浏览器第一次打开 /?token=… 时后台回 302 + Set-Cookie，经代理原样到浏览器。
//   3. 盯着 web/、extension/、theme/，有改动就让页面整页刷新。
//
// 本机别的账号（Linux）：浏览器的 Cookie 不分端口，同一个 IP 上别的账号的页面也可能收到 winauto_token。
// 所以从本机连进来的必须是本账号的进程，Vite 连后台前也先确认对面是本账号的后台（peer_uid.js）；
// 日志里的 ?token= 一律打码（后台不在时 Vite 会把出错的完整地址写进日志）。
//
// 为什么 web/ 不交给 Vite 转换：扩展脚本由后台发出、写死 import "/api.js"、"/ui.js"，
// Vite 转换过的模块改过一次后会把导入改成 "/api.js?t=…"，同一个模块就变成两份（两条 SSE、两份状态）；
// 动态 import(ext.web.script) 会被包成 "…?import"；style.css 里的 @import url("/theme/…") 会被 Vite 拿去内联、
// 而 /theme/ 在后台不在 web/；wallpaper/renderer.js 是 3.8MB 的打包产物，不该再过一遍转换。原样发最接近真实运行。
//
// 环境变量：
//   WINAUTO_PORT                后台端口（必填，后台只听 127.0.0.1）
//   WINAUTO_VITE_PORT           Vite 端口（必填，Linux 上从 port-gate 分）
//   WINAUTO_VITE_HOST           Vite 监听的地址，缺省 127.0.0.1；要给手机用就填 Tailscale IP。不接受 0.0.0.0 / ::
//   WINAUTO_VITE_ALLOWED_HOSTS  额外允许的 Host 名，逗号分隔（Tailscale MagicDNS 名）。IP 和 localhost 本来就允许
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createLogger, defineConfig } from "vite";
import { CHECK_PEER_UID, OWNER_GONE, OwnPeerAgent, foreignLocalPeer } from "./peer_uid.js";

const here = path.dirname(fileURLToPath(import.meta.url));
const repo = path.resolve(here, "..");
const webDir = path.join(repo, "web");
const extensionDir = path.join(repo, "extension");
const themeDir = path.join(repo, "theme");

function requiredPort(name) {
  const raw = process.env[name];
  const port = Number(raw);
  if (!raw || !Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error(`${name} 没设或不是端口号（现在是 ${JSON.stringify(raw ?? null)}），见 devserver/README.md`);
  }
  return port;
}

const backendPort = requiredPort("WINAUTO_PORT");
const vitePort = requiredPort("WINAUTO_VITE_PORT");
const viteHost = (process.env.WINAUTO_VITE_HOST || "127.0.0.1").trim();
// 只监听一个具体地址：本机或 Tailscale。监听全部网卡会把有 Agent 写权限的后台暴露到局域网。
if (["0.0.0.0", "::", "[::]", "*", "true", ""].includes(viteHost)) {
  throw new Error(`WINAUTO_VITE_HOST=${viteHost} 会监听所有网卡，不允许；填 127.0.0.1 或 Tailscale IP`);
}
const allowedHosts = (process.env.WINAUTO_VITE_ALLOWED_HOSTS || "")
  .split(",").map(h => h.trim()).filter(Boolean);
const backend = `http://127.0.0.1:${backendPort}`;

// 后台自己的路径前缀：web/ 里就算有同名文件也不由这里发，一律转给后台。
const BACKEND_PREFIXES = ["/api/", "/ext/", "/theme/", "/shortcut/", "/stick/", "/desktop/"];
// 后台在这三个页面上把 ?token= 换成 Cookie（302），必须让后台处理。
const TOKEN_PAGES = new Set(["/", "/detached.html", "/wallpaper.html"]);

const CONTENT_TYPES = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".ico": "image/x-icon",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".bmp": "image/bmp",
  ".webp": "image/webp",
  ".gif": "image/gif",
  ".woff2": "font/woff2",
  ".wasm": "application/wasm",
};

// Vite 自己的请求（HMR 客户端、/@fs、预构建依赖、连通探测）不转给后台。
function isViteRequest(req) {
  const url = req.url || "";
  return url.startsWith("/@") || url.startsWith("/__") || url.startsWith("/node_modules/")
    || req.headers.accept === "text/x-vite-ping";
}

function webFileFor(req) {
  if (req.method !== "GET" && req.method !== "HEAD") return null;
  if (isViteRequest(req)) return null;
  let url;
  let pathname;
  try {
    url = new URL(req.url, "http://dev.invalid");
    pathname = decodeURIComponent(url.pathname);
  } catch {
    return null;
  }
  if (TOKEN_PAGES.has(pathname) && url.searchParams.has("token")) return null;
  if (BACKEND_PREFIXES.some(prefix => pathname.startsWith(prefix))) return null;
  const rel = pathname === "/" ? "index.html" : pathname.replace(/^\/+/, "");
  const file = path.resolve(webDir, rel);
  const inside = path.relative(webDir, file);
  if (!inside || inside.startsWith("..") || path.isAbsolute(inside)) return null;
  try {
    return fs.statSync(file).isFile() ? file : null;
  } catch {
    return null;
  }
}

// 日志里不留 token：Vite 自带的代理出错日志是「http proxy error: <完整地址>」，地址里可能有 ?token=
const TOKEN_IN_TEXT = /([?&;]token=)[^&\s#"'`\x1b]*/gi;

export function redactToken(text) {
  return typeof text === "string" ? text.replace(TOKEN_IN_TEXT, "$1***") : text;
}

function redactingLogger() {
  const logger = createLogger();
  for (const level of ["info", "warn", "warnOnce", "error"]) {
    const original = logger[level].bind(logger);
    logger[level] = (msg, options) => original(redactToken(msg), options);
  }
  return logger;
}

// 本机别的账号连进来（包括经 HMR 的 WebSocket）：建连时就断开，一个字节都不读
function refuseOtherAccounts() {
  return {
    name: "winauto-own-account-only",
    configureServer(server) {
      if (!CHECK_PEER_UID || !server.httpServer) return;
      const warned = new Set();
      server.httpServer.on("connection", socket => {
        const who = foreignLocalPeer(socket);
        if (!who) return;
        socket.destroy();
        if (who !== OWNER_GONE && !warned.has(who)) {
          warned.add(who);
          server.config.logger.warn(`拒绝了本机别的账号的连接（${who}）：只接受本账号的进程和别的机器`, { timestamp: true });
        }
      });
    },
  };
}

const HMR_CLIENT = '<script type="module" src="/@vite/client"></script>';

export function hasTokenCookie(req) {
  return String(req.headers.cookie || "").split(";").some(c => /^\s*winauto_token=./.test(c));
}

function rawWebFiles() {
  return {
    name: "winauto-raw-web",
    // 这里直接挂的中间件排在 Vite 的 Host 校验之后、代理和转换之前（vite 8 createServer 的顺序）。
    configureServer(server) {
      server.middlewares.use((req, res, next) => {
        // 没带 winauto_token Cookie 的（没打开过 ?token= 地址的设备）交给后台，回和直连后台一样的 403，
        // 不发一个空界面外壳、再让里面的请求全是 403。Cookie 对不对这里不判断，后台判断
        if (!hasTokenCookie(req)) return next();
        const file = webFileFor(req);
        if (!file) return next();
        const ext = path.extname(file).toLowerCase();
        let body = fs.readFileSync(file);
        if (ext === ".html") {
          const html = body.toString("utf8");
          const at = html.search(/<head[^>]*>/i);
          body = Buffer.from(at < 0
            ? HMR_CLIENT + html
            : html.replace(/<head[^>]*>/i, m => m + HMR_CLIENT), "utf8");
        }
        res.statusCode = 200;
        res.setHeader("Content-Type", CONTENT_TYPES[ext] || "application/octet-stream");
        res.setHeader("Content-Length", String(body.length));
        res.setHeader("Cache-Control", "no-store");
        res.end(req.method === "HEAD" ? undefined : body);
      });
    },
  };
}

// 界面相关的文件才触发刷新；后台导入扩展时写的 __pycache__、程序写的 json 不算。
const RELOAD_FILE = /\.(html|css|js|mjs|svg|png|jpe?g|webp|gif|ico|woff2)$/i;

function reloadOnChange() {
  return {
    name: "winauto-full-reload",
    configureServer(server) {
      server.watcher.add([extensionDir, themeDir]);
      let timer = null;
      const changed = new Set();
      const onEvent = file => {
        if (!RELOAD_FILE.test(file)) return;
        const abs = path.resolve(file);
        if (![webDir, extensionDir, themeDir].some(dir => abs.startsWith(dir + path.sep))) return;
        changed.add(path.relative(repo, abs));
        clearTimeout(timer);
        timer = setTimeout(() => {
          server.config.logger.info(`整页刷新：${[...changed].join("、")}`, { timestamp: true });
          changed.clear();
          server.ws.send({ type: "full-reload", path: "*" });
        }, 150);
      };
      for (const event of ["add", "change", "unlink"]) server.watcher.on(event, onEvent);
    },
  };
}

export default defineConfig({
  root: webDir,
  publicDir: false,
  envDir: here,
  cacheDir: path.join(here, "node_modules", ".vite"),
  appType: "custom",
  clearScreen: false,
  // web/ 不经 Vite 转换，也就没有要预构建的依赖；关掉扫描，免得它去解析 /ext/… 这些后台路径。
  optimizeDeps: { noDiscovery: true, include: [], entries: [] },
  customLogger: redactingLogger(),
  plugins: [refuseOtherAccounts(), rawWebFiles(), reloadOnChange()],
  server: {
    host: viteHost,
    port: vitePort,
    strictPort: true,
    allowedHosts,
    watch: {
      ignored: ["**/__pycache__/**", "**/*.pyc", "**/.venv/**", "**/node_modules/**", "**/artifacts/**"],
    },
    proxy: {
      // 除 Vite 自己的请求以外全部转给后台，包括扩展以后新登记的 POST 接口和 GET 路径。
      // SSE（/api/events）由 http-proxy 逐块转发，不缓冲；页面关掉时 Vite 会断开到后台的连接。
      "^/": {
        target: backend,
        changeOrigin: true,
        // Linux：连上以后先确认对面是本账号的后台再发请求；不是（后台没起、端口被别的账号占着）就回 502，Cookie 和 token 不出去
        ...(CHECK_PEER_UID ? { agent: new OwnPeerAgent({ keepAlive: true }) } : {}),
        bypass: req => (isViteRequest(req) ? req.url : undefined),
        configure: proxy => {
          // Node 要等第一块正文才把响应头发出去；后台的 SSE 开头没有正文（15 秒后才有第一个 ping），
          // 不提前发头，页面的 EventSource 要等到那时才 onopen（web/api.js 的连接状态跟着晚 15 秒）。
          // http-proxy 在发 proxyRes 之后同步设好响应头，下一拍再 flush。
          proxy.on("proxyRes", (proxyRes, _req, res) => {
            if (!String(proxyRes.headers["content-type"] || "").startsWith("text/event-stream")) return;
            process.nextTick(() => {
              if (!res.headersSent && !res.writableEnded) res.flushHeaders();
            });
          });
        },
      },
    },
  },
});
