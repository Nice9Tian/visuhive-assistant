"""WinAuto 后台：本地 HTTP 服务，给 web/ 界面提供接口。

Rust 壳拉起本进程，读到 stdout 的 WINAUTO_READY 行后把窗口导航到该地址；
壳退出时关闭本进程的 stdin，这里读到 EOF 就执行退出钩子（恢复输入法等）再退出。
单独调试：python backend/server.py，然后用浏览器打开打印出来的地址（Ctrl+C 退出）。
设置 WINAUTO_NO_STARTUP=1 只起服务，不执行启动任务（加载表格、欢迎讲述、窗口监控）。
隔离测试可再设 WINAUTO_TEST_STARTUP_EXTENSIONS=mcp，仅运行列出的扩展启动钩子。

开发用的两个选项（缺省都不开，壳拉起时不设，行为不变）：
  WINAUTO_PORT=<端口>             固定监听 127.0.0.1:<端口>，不让系统挑。永远只监听 127.0.0.1。
  WINAUTO_DEV_TOKEN_FILE=<路径>   token 从这个文件读，不每次启动随机换；文件不存在就生成一个写进去
                                  （POSIX 上权限 0600）。token 只出现在 WINAUTO_READY 那一行。
Host 和 Cookie 两道校验不受这两个选项影响。

Linux 上多一道校验：只接受本账号（同一个 uid）的进程连进来，见 peer_uid()。
同一台机器上的别的账号就算拿到了 token（浏览器的 Cookie 不分端口，可能被同一主机名上别的端口的页面收到），
也连不进来。Windows 上没有这道校验，行为不变。

接口：
  POST /api/call    {"cmd": 命令名, "args": {...}} → {"ok": true, "result": ...}
  GET  /api/events  SSE 推送，events.emit() 发出的事件
功能都在 extension/ 的扩展里，由 extensions.py 按扩展清单挂载；后台自带的命令在 core.py。
  GET  /ext/<扩展id>/<相对路径>  扩展自带的网页文件（只发 html/js/css/图片）
  GET  /theme/<主题>/<相对路径>  主题文件（theme/ 文件夹，web/style.css 开头引入默认主题）
  POST <扩展注册的地址>  registry.route 注册的接口（如 MCP 扩展的 /mcp），自己鉴权
"""
from __future__ import annotations

import ctypes
import ipaddress
import json
import os
import queue
import re
import secrets
import signal
import socket
import sys
import threading
import time
import traceback
from ctypes import wintypes
from http import HTTPStatus
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.parse import parse_qs, unquote, urlencode, urlsplit

ROOT = Path(__file__).resolve().parent.parent
WEB_DIR = (ROOT / "web").resolve()
# 主题（颜色、玻璃表面）：theme/<主题名>/，web/style.css 开头 @import 默认主题
THEME_DIR = (ROOT / "theme").resolve()
sys.path.insert(0, str(ROOT))  # 业务模块（AIservice、win32_auto 等）在仓库根目录


class _SafeStream:
    """壳进程没了之后 stdout/stderr 管道会断，print 不能因此抛异常打断退出流程。"""

    def __init__(self, stream):
        self._stream = stream

    def write(self, data):
        try:
            return self._stream.write(data)
        except (OSError, ValueError):
            return len(data)

    def flush(self):
        try:
            self._stream.flush()
        except (OSError, ValueError):
            pass

    def __getattr__(self, name):
        return getattr(self._stream, name)


if sys.stdout is not None:
    sys.stdout = _SafeStream(sys.stdout)
if sys.stderr is not None:
    sys.stderr = _SafeStream(sys.stderr)

import events  # noqa: E402
import core  # noqa: E402,F401  注册后台自带命令
import code_update  # noqa: E402,F401  运行中更新：code_changes、code_reload、code_page_loaded
import desktop  # noqa: E402
import ui  # noqa: E402  界面偏好、快捷方式
import access_control  # noqa: E402,F401  窗口 Tag / 授权文件夹 / MCP 权限门阀
import extensions  # noqa: E402
import registry  # noqa: E402

IS_WINDOWS = sys.platform == "win32"
# 开发用 token 文件里只接受 token_urlsafe 的字符：要原样放进 Cookie，不能有分号、空格
_TOKEN_PATTERN = re.compile(r"[A-Za-z0-9_-]{16,256}")


def _write_token(fd: int, token: str):
    with os.fdopen(fd, "w", encoding="utf-8") as f:
        f.write(token + "\n")


def load_token(path_value: str | None = None) -> str:
    """后台的鉴权 token。没设 WINAUTO_DEV_TOKEN_FILE 时每次启动随机生成（缺省行为）。

    设了就从那个文件读；文件不存在或是空的，生成一个新的写进去（POSIX 上权限 0600），以后每次启动都用它。
    文件内容不像 token 时拒绝启动，不打印文件内容。
    """
    if path_value is None:
        path_value = os.environ.get("WINAUTO_DEV_TOKEN_FILE", "")
    if not path_value.strip():
        return secrets.token_urlsafe(24)
    path = Path(path_value.strip()).expanduser()
    path.parent.mkdir(parents=True, exist_ok=True)
    try:
        token = path.read_text(encoding="utf-8").strip()
    except FileNotFoundError:
        token = ""
    if not token:
        token = secrets.token_urlsafe(24)
        try:
            # O_EXCL：两个后台同时启动时只有一个写成，另一个读它写的
            fd = os.open(path, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
        except FileExistsError:
            existing = path.read_text(encoding="utf-8").strip()
            if existing:
                token = existing
            else:   # 空文件：重写，同时把权限收紧
                fd = os.open(path, os.O_WRONLY | os.O_TRUNC, 0o600)
                if not IS_WINDOWS:
                    os.fchmod(fd, 0o600)
                _write_token(fd, token)
                print(f"[server] 开发用 token 写进了 {path}", flush=True)
        else:
            _write_token(fd, token)
            print(f"[server] 开发用 token 写进了 {path}", flush=True)
    if not _TOKEN_PATTERN.fullmatch(token):
        raise SystemExit(f"WINAUTO_DEV_TOKEN_FILE {path} 的内容不是合法的 token（16～256 个字母、数字、_、-），删掉它会重新生成")
    if not IS_WINDOWS and path.stat().st_mode & 0o077:
        print(f"[server] 提醒：{path} 别的用户也能读，建议 chmod 600", flush=True)
    return token


def listen_port(value: str | None = None) -> int:
    """WINAUTO_PORT 给了就固定用它，没给是 0（系统挑一个空闲端口，缺省行为）。"""
    if value is None:
        value = os.environ.get("WINAUTO_PORT", "")
    value = value.strip()
    if not value:
        return 0
    if not value.isdigit() or not 1 <= int(value) <= 65535:
        raise SystemExit(f"WINAUTO_PORT={value!r} 不是 1～65535 的端口号")
    return int(value)


# 只有 Linux 有 /proc/net/tcp 可查每条 TCP 连接属于哪个 uid
CHECK_PEER_UID = sys.platform.startswith("linux")


def _proc_addr(text: str):
    """/proc/net/tcp(6) 里的「十六进制地址:十六进制端口」→ (ip, port)。地址按 32 位一组、主机字节序（小端）存。"""
    host, _, port = text.partition(":")
    raw = bytes.fromhex(host)
    raw = b"".join(raw[i:i + 4][::-1] for i in range(0, len(raw), 4))
    return _plain_ip(ipaddress.ip_address(raw)), int(port, 16)


def _plain_ip(ip):
    ip = ipaddress.ip_address(ip)
    return ip.ipv4_mapped if getattr(ip, "ipv4_mapped", None) else ip


def socket_owner_uid(local, remote, tables=("/proc/net/tcp", "/proc/net/tcp6")) -> int | None:
    """本机上「本地地址 local、对端地址 remote」那条 TCP 连接的属主 uid；查不到返回 None。

    local、remote 都是 (ip, port)。查对方进程的 uid 时传对方那一端：local=对方地址，remote=我方地址。
    """
    want = (_plain_ip(local[0]), int(local[1]), _plain_ip(remote[0]), int(remote[1]))
    # 表里的端口写成 4 位大写十六进制。表里是整台机器（所有账号）的连接，可能有几千行：先比端口的文本，对上了才解析地址
    local_suffix, remote_suffix = f":{int(local[1]):04X}", f":{int(remote[1]):04X}"
    for table in tables:
        try:
            lines = Path(table).read_text(encoding="ascii").splitlines()[1:]
        except OSError:
            continue
        for line in lines:
            if local_suffix not in line:
                continue
            fields = line.split()
            if len(fields) < 10 or not fields[1].endswith(local_suffix) or not fields[2].endswith(remote_suffix):
                continue
            # uid 和 inode 都是 0：对方已经关掉的连接（TIME_WAIT、FIN_WAIT2 的残留），内核不记属主，不能拿来认人。
            # 还在 accept 队列里没被取走的连接 inode 也是 0，但 uid 照抄监听它的进程，照常认
            if fields[7] == "0" and fields[9] == "0":
                continue
            try:
                if (*_proc_addr(fields[1]), *_proc_addr(fields[2])) == want:
                    return int(fields[7])
            except ValueError:
                continue
    return None


def _peer_closed(sock) -> bool:
    """对方连上就关了（比如 start.sh 探端口）：这种连接查不到属主，断开就行，不用提示。"""
    try:
        return sock.recv(1, socket.MSG_PEEK | socket.MSG_DONTWAIT) == b""
    except BlockingIOError:
        return False
    except OSError:
        return True


def peer_uid(sock, client_address) -> int | None:
    """连进来的这条连接，对方那一端属于哪个 uid（后台只听 127.0.0.1，对方一定在本机）。"""
    return socket_owner_uid(client_address[:2], sock.getsockname()[:2])


class _LocalServer(ThreadingHTTPServer):
    def verify_request(self, request, client_address):
        if not CHECK_PEER_UID:
            return True
        uid = peer_uid(request, client_address)
        if uid == os.getuid():
            return True
        if uid is None and _peer_closed(request):
            return False
        refused = self.__dict__.setdefault("_refused", set())
        if uid not in refused:   # 每个 uid 只提示一次，免得刷日志
            refused.add(uid)
            who = "查不到属主" if uid is None else f"uid={uid}"
            print(f"[server] 拒绝了别的账号的连接（{who}）：只接受本账号的进程", flush=True)
        return False


class _FixedPortServer(_LocalServer):
    # Windows 上 SO_REUSEADDR 允许别的进程再绑同一个端口，固定端口时不开；其他系统上它只是允许快速重启
    allow_reuse_address = not IS_WINDOWS


TOKEN = load_token()
COOKIE = "winauto_token"
MAX_REQUEST_BODY_BYTES = 16 * 1024 * 1024  # 16 MiB
HTML_CSP = (
    "default-src 'self'; "
    "script-src 'self' 'wasm-unsafe-eval'; "
    "style-src 'self' 'unsafe-inline'; "
    "img-src 'self' data: blob: https:; "
    "font-src 'self' data:; "
    "media-src 'self' data: blob:; "
    "connect-src 'self' ipc: http://ipc.localhost tauri: http://tauri.localhost; "
    "worker-src 'self' blob:; "
    "object-src 'none'; "
    "base-uri 'self'; "
    "form-action 'self'; "
    "frame-ancestors 'none'"
)


def max_request_body_bytes(value: str | None = None) -> int:
    """单次 POST 请求体上限（字节）。默认 16 MiB，可用正整数环境变量 WINAUTO_MAX_POST_BYTES 覆盖。"""
    if value is None:
        value = os.environ.get("WINAUTO_MAX_POST_BYTES", "")
    text = value.strip()
    if not text:
        return MAX_REQUEST_BODY_BYTES
    if text.isascii() and text.isdigit():
        parsed = int(text)
        if parsed > 0:
            return parsed
    return MAX_REQUEST_BODY_BYTES
CONTENT_TYPES = {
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
    ".woff2": "font/woff2",
}


class Handler(BaseHTTPRequestHandler):
    server_version = "WinAuto"

    def log_message(self, fmt, *args):
        sys.stderr.write("[http] " + (fmt % args).replace(TOKEN, "***") + "\n")

    def do_GET(self):
        url = urlsplit(self.path)
        # 壳打开的主界面、独立工具窗、设置窗、动态壁纸窗带 token，换成 Cookie 后跳回原页面。
        # 独立窗要保留 ext/dialog 参数，但 token 绝不能留在地址栏。
        query = parse_qs(url.query)
        if url.path in ("/", "/detached.html", "/settings.html", "/wallpaper.html") and query.get("token") == [TOKEN]:
            query.pop("token", None)
            location = url.path
            if query:
                location += "?" + urlencode(query, doseq=True)
            self.send_response(HTTPStatus.FOUND)
            self.send_header("Set-Cookie", f"{COOKIE}={TOKEN}; HttpOnly; SameSite=Strict; Path=/")
            self.send_header("Location", location)
            self.end_headers()
            return
        if not self._authorized():
            return self._send(HTTPStatus.FORBIDDEN, b"forbidden", "text/plain")
        if url.path == "/api/events":
            return self._stream_events()
        if url.path == "/shortcut/icon":
            data = ui.shortcut_icon_png(parse_qs(url.query).get("id", [""])[0])
            if data is None:
                return self._send(HTTPStatus.NOT_FOUND, b"not found", "text/plain")
            return self._send(HTTPStatus.OK, data, "image/png")
        if url.path == "/stick/icon":
            # 贴住的窗口所属程序的图标（web/stick.js）
            data = ui.path_icon_png(parse_qs(url.query).get("exe", [""])[0])
            if data is None:
                return self._send(HTTPStatus.NOT_FOUND, b"not found", "text/plain")
            return self._send(HTTPStatus.OK, data, "image/png")
        if url.path == "/desktop/frost":
            # 透明窗口里磨砂控件底下铺的「模糊后的桌面壁纸」，见 desktop.frosted()
            q = {k: v[0] for k, v in parse_qs(url.query).items()}
            try:
                data = desktop.frosted(int(q.get("w", 0)), int(q.get("h", 0)), int(q.get("r", 20)),
                                       int(q.get("x", 0)), int(q.get("y", 0)), q.get("cal", "1") != "0")
            except (ValueError, OSError) as e:
                return self._send(HTTPStatus.BAD_REQUEST, str(e).encode(), "text/plain")
            return self._send(HTTPStatus.OK, data, "image/jpeg")
        self._send_static(unquote(url.path))

    def do_POST(self):
        path = urlsplit(self.path).path
        if path in registry.ROUTES:
            return self._route(registry.ROUTES[path])
        if not self._authorized():
            return self._send(HTTPStatus.FORBIDDEN, b"forbidden", "text/plain")
        if path != "/api/call":
            return self._send(HTTPStatus.NOT_FOUND, b"not found", "text/plain")
        if not self._same_origin_json():
            return self._send(HTTPStatus.FORBIDDEN, b"forbidden", "text/plain")
        raw_body = self._read_limited_body()
        if raw_body is None:
            return
        try:
            req = json.loads(raw_body or b"{}")
            fn = registry.COMMANDS.get(req.get("cmd"))
            if fn is None:
                raise registry.UserError(f"未知命令：{req.get('cmd')}")
            body = {"ok": True, "result": fn(**(req.get("args") or {}))}
        except registry.UserError as e:
            body = {"ok": False, "error": str(e)}
        except Exception as e:
            traceback.print_exc()
            body = {"ok": False, "error": f"{type(e).__name__}: {e}"}
        data = json.dumps(body, ensure_ascii=False, default=str).encode()
        self._send(HTTPStatus.OK, data, CONTENT_TYPES[".json"])

    def _route(self, handler):
        # 扩展的接口不带页面 Cookie（比如外部 MCP 客户端），身份由 handler 校验；Host 照样防 DNS rebinding
        if self.headers.get("Host") != f"127.0.0.1:{self.server.server_port}":
            return self._send(HTTPStatus.FORBIDDEN, b"forbidden", "text/plain")
        raw_body = self._read_limited_body()
        if raw_body is None:
            return
        try:
            status, data, ctype = handler(self.headers, raw_body)
        except Exception as e:
            traceback.print_exc()
            status, data, ctype = HTTPStatus.INTERNAL_SERVER_ERROR, f"{type(e).__name__}: {e}".encode(), "text/plain"
        self._send(status, data, ctype)

    def _read_limited_body(self, max_bytes: int | None = None) -> bytes | None:
        """校验 Transfer-Encoding / Content-Length 并在超限时直接返回 400/413，避免读入无界请求体。"""
        te_headers = self.headers.get_all("Transfer-Encoding") or []
        for raw_te in te_headers:
            for token in raw_te.split(","):
                enc = token.strip().lower()
                if enc and enc != "identity":
                    self.close_connection = True
                    self._send(HTTPStatus.BAD_REQUEST, b"unsupported transfer-encoding", "text/plain")
                    return None

        raw_lengths = [v.strip() for v in (self.headers.get_all("Content-Length") or [])]
        if not raw_lengths or (len(raw_lengths) == 1 and raw_lengths[0] == ""):
            return b""

        parsed_lengths = []
        for raw_len in raw_lengths:
            if not raw_len or not raw_len.isascii() or not raw_len.isdigit():
                self.close_connection = True
                self._send(HTTPStatus.BAD_REQUEST, b"invalid content-length", "text/plain")
                return None
            parsed_lengths.append(int(raw_len))

        if len(set(parsed_lengths)) != 1 or parsed_lengths[0] < 0:
            self.close_connection = True
            self._send(HTTPStatus.BAD_REQUEST, b"invalid content-length", "text/plain")
            return None

        length = parsed_lengths[0]
        limit = max_request_body_bytes() if max_bytes is None else max_bytes
        if length > limit:
            self.close_connection = True
            self._send(HTTPStatus.REQUEST_ENTITY_TOO_LARGE, b"payload too large", "text/plain")
            return None

        return self.rfile.read(length) if length > 0 else b""

    def _authorized(self) -> bool:
        # Host 校验防 DNS rebinding，Cookie 校验防其他本机网页/程序调用
        if self.headers.get("Host") != f"127.0.0.1:{self.server.server_port}":
            return False
        cookies = (c.strip().split("=", 1) for c in self.headers.get("Cookie", "").split(";"))
        return any(len(c) == 2 and c[0] == COOKIE and secrets.compare_digest(c[1], TOKEN) for c in cookies)

    def _same_origin_json(self) -> bool:
        """/api/call 只收本页面用 fetch 发的 JSON，挡住别的页面借浏览器里的 Cookie 发命令（CSRF）。

        Cookie 的 SameSite 只看站点、不看端口：同一个主机名（127.0.0.1、Tailscale IP）上任何端口的页面发的请求都会带上它。
        所以再查两样，都过才执行：
          - Sec-Fetch-Site（浏览器自己填，页面改不了）有的话必须是 same-origin 或 none；别的页面发来的是 same-site / cross-site。
          - Content-Type 必须是 application/json：别的页面要发这种请求，浏览器得先发 OPTIONS 预检，后台不答，请求就发不出去。
            不发 Sec-Fetch-Site 的旧浏览器也靠这一条挡住。web/api.js 本来就这样发。
        经 devserver 的 Vite 转发时这两个头原样到后台，同样成立。
        """
        site = self.headers.get("Sec-Fetch-Site")
        if site is not None and site.strip().lower() not in ("same-origin", "none"):
            return False
        ctype = (self.headers.get("Content-Type") or "").split(";", 1)[0].strip().lower()
        return ctype == "application/json"

    def _send_static(self, path: str):
        if path.startswith("/ext/"):
            ext_id, _, rel = path[len("/ext/"):].partition("/")
            file = extensions.web_file(ext_id, rel)
            if file is None:
                return self._send(HTTPStatus.NOT_FOUND, b"not found", "text/plain")
        elif path.startswith("/theme/"):
            file = (THEME_DIR / path[len("/theme/"):]).resolve()
            if not file.is_relative_to(THEME_DIR) or not file.is_file() or file.suffix.lower() not in CONTENT_TYPES:
                return self._send(HTTPStatus.NOT_FOUND, b"not found", "text/plain")
        else:
            rel = "index.html" if path in ("", "/") else path.lstrip("/")
            file = (WEB_DIR / rel).resolve()
            if not file.is_relative_to(WEB_DIR) or not file.is_file():
                return self._send(HTTPStatus.NOT_FOUND, b"not found", "text/plain")
        ctype = CONTENT_TYPES.get(file.suffix.lower(), "application/octet-stream")
        self._send(HTTPStatus.OK, file.read_bytes(), ctype)

    def _stream_events(self):
        self.send_response(HTTPStatus.OK)
        self.send_header("Content-Type", "text/event-stream; charset=utf-8")
        self.send_header("Cache-Control", "no-store")
        self.end_headers()
        q = events.subscribe()
        try:
            while True:
                try:
                    self.wfile.write(f"data: {q.get(timeout=15)}\n\n".encode())
                except queue.Empty:
                    self.wfile.write(b": ping\n\n")
                self.wfile.flush()
        except OSError:
            pass  # 页面关闭或刷新
        finally:
            events.unsubscribe(q)

    def _send(self, status: HTTPStatus, data: bytes, ctype: str):
        self.send_response(status)
        self.send_header("Content-Type", ctype)
        self.send_header("Content-Length", str(len(data)))
        self.send_header("Cache-Control", "no-store")
        self.send_header("X-Content-Type-Options", "nosniff")
        if ctype.lower().startswith("text/html"):
            self.send_header("Content-Security-Policy", HTML_CSP)
        self.end_headers()
        self.wfile.write(data)


def _shutdown_and_exit():
    registry.run_shutdown()
    os._exit(0)


def watch_shell():
    """由壳拉起时：stdin 关闭（正常退出）或壳进程消失（崩溃）都执行退出钩子后结束。

    壳只有 Windows 版；其他系统上什么也不做，退出钩子靠 Ctrl+C 和 SIGTERM（见 stop_on_sigterm）。
    """
    if not IS_WINDOWS:
        return
    pid = int(os.environ.get("WINAUTO_PARENT_PID") or 0)
    if not pid:
        return

    kernel32 = ctypes.WinDLL("kernel32", use_last_error=True)
    kernel32.OpenProcess.restype = wintypes.HANDLE
    kernel32.OpenProcess.argtypes = (wintypes.DWORD, wintypes.BOOL, wintypes.DWORD)
    kernel32.WaitForSingleObject.argtypes = (wintypes.HANDLE, wintypes.DWORD)
    kernel32.PeekNamedPipe.argtypes = (wintypes.HANDLE, ctypes.c_void_p, wintypes.DWORD, ctypes.c_void_p,
                                       ctypes.POINTER(wintypes.DWORD), ctypes.c_void_p)

    def wait_stdin():
        # 不能用 sys.stdin.read() 阻塞等 EOF：管道上挂着同步 ReadFile 时，其他线程加载
        # 带 C 运行时的 DLL（numpy、pygame）会在 GetFileType(stdin) 上一直排队，整个后台卡死。
        # 改成轮询：壳关闭 stdin 后 PeekNamedPipe 返回失败（ERROR_BROKEN_PIPE）。
        try:
            import msvcrt
            pipe = msvcrt.get_osfhandle(sys.stdin.fileno())
        except (OSError, ValueError, AttributeError):
            return
        available = wintypes.DWORD()
        while kernel32.PeekNamedPipe(pipe, None, 0, None, ctypes.byref(available), None):
            time.sleep(0.5)
        _shutdown_and_exit()
    handle = kernel32.OpenProcess(0x00100000, False, pid)  # SYNCHRONIZE

    def wait_parent():
        if handle:
            kernel32.WaitForSingleObject(handle, 0xFFFFFFFF)
        _shutdown_and_exit()

    threading.Thread(target=wait_stdin, daemon=True, name="watch-stdin").start()
    threading.Thread(target=wait_parent, daemon=True, name="watch-parent").start()


def stop_on_sigterm():
    """不是 Windows 时，SIGTERM 和 Ctrl+C 一样：停下服务、跑完退出钩子再退出。

    devserver/start.sh 前台按 Ctrl+C 时，后台是 bash 的后台作业，SIGINT 被忽略，start.sh 发 SIGTERM 让它停；
    systemd 的 stop / restart 也是发 SIGTERM。不处理的话进程直接死掉，扩展的 @on_shutdown 一个都不跑。
    只在主线程里装（signal 的限制）；退出钩子跑的时候再来的 SIGTERM 不再打断它。
    """
    if IS_WINDOWS or threading.current_thread() is not threading.main_thread():
        return

    def handler(signum, frame):
        signal.signal(signal.SIGTERM, signal.SIG_IGN)
        raise KeyboardInterrupt

    signal.signal(signal.SIGTERM, handler)


def main():
    watch_shell()
    stop_on_sigterm()
    extensions.mount()
    desktop.watch()
    port = listen_port()
    # 只监听 127.0.0.1：远程访问走 SSH 隧道或开发服务器的代理，不开对外监听
    server = (_FixedPortServer if port else _LocalServer)(("127.0.0.1", port), Handler)
    registry.server_port = server.server_port
    try:
        print(f"WINAUTO_READY http://127.0.0.1:{server.server_port}/?token={TOKEN}", flush=True)
        no_startup = bool(os.environ.get("WINAUTO_NO_STARTUP"))
        selected = {item.strip() for item in os.environ.get("WINAUTO_TEST_STARTUP_EXTENSIONS", "").split(",") if item.strip()}
        if not no_startup:
            threading.Thread(target=registry.run_startup, daemon=True, name="startup").start()
        elif selected:
            threading.Thread(target=registry.run_startup, args=(selected,), daemon=True, name="startup-selected").start()
        server.serve_forever()
    except KeyboardInterrupt:
        pass
    if not IS_WINDOWS:
        signal.signal(signal.SIGTERM, signal.SIG_IGN)   # Ctrl+C 停的：随后来的 SIGTERM 不打断退出钩子
    registry.run_shutdown()


if __name__ == "__main__":
    main()
