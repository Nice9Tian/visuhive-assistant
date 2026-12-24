"""录音机的隔离验收宿主：真的 main.py（真 ffmpeg），临时用户数据目录，剪贴板换成记录器。

test_browser.cjs 启动它，读第一行拿地址。只给验收用，不进正式后台。
"""
import importlib.util
import json
import os
from pathlib import Path
import re
import sys
import tempfile
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

HERE = Path(__file__).resolve().parent
ROOT = HERE.parents[1]
sys.path.insert(0, str(ROOT / "backend"))
data_dir = tempfile.TemporaryDirectory(prefix="winauto-recorder-qa-")
os.environ["WINAUTO_DATA_DIR"] = data_dir.name

clipboard = []
fake_native = type(sys)("native")
fake_native.set_clipboard = clipboard.append
sys.modules["native"] = fake_native

spec = importlib.util.spec_from_file_location("recorder_main", HERE / "main.py")
rec = importlib.util.module_from_spec(spec)
spec.loader.exec_module(rec)
import registry  # noqa: E402

COMMANDS = {name: getattr(rec, name) for name in [
    "recorder_token", "recorder_begin", "recorder_finish", "recorder_recover", "recorder_list", "recorder_rename",
    "recorder_trim", "recorder_delete", "recorder_copy_path"]}
TYPES = {".css": "text/css", ".js": "text/javascript", ".html": "text/html"}
HOST_DIALOGS = "".join(re.findall(r'<dialog id="(?:message|confirm|prompt)-dialog".*?</dialog>',
                                  (ROOT / "web" / "index.html").read_text(encoding="utf-8"), re.S))
PAGE = """<!doctype html><html lang="zh-CN"><meta charset="utf-8"><link rel="stylesheet" href="/style.css">
<link rel="stylesheet" href="/ext/recorder/style.css"><style>body{background:linear-gradient(130deg,#233141,#152129)}</style>
<body class="theme-B"><main><div class="group"><h2>工具</h2><div class="btns"><button id="open-recorder">录音机</button></div></div></main>
DIALOG HOST<div id="toasts"></div>
<script type="module">import * as ext from '/ext/recorder/ui.js';ext.init();window.recorderExt=ext;
document.querySelector('#open-recorder').onclick=()=>ext.open('recorder');window.recorderReady=true;</script>"""


class Handler(BaseHTTPRequestHandler):
    def log_message(self, *args):
        pass

    def send(self, payload, ctype="application/json; charset=utf-8", code=200):
        if isinstance(payload, str):
            payload = payload.encode("utf-8")
        self.send_response(code)
        self.send_header("Content-Type", ctype)
        self.send_header("Content-Length", str(len(payload)))
        self.end_headers()
        self.wfile.write(payload)

    def do_POST(self):
        body = self.rfile.read(int(self.headers.get("Content-Length") or 0))
        if self.path in registry.ROUTES:
            status, data, ctype = registry.ROUTES[self.path](self.headers, body)
            return self.send(data, ctype, int(status))
        if self.path == "/qa/state":
            files = sorted(p.name for p in rec.recordings_dir().glob("*.m4a"))
            parts = {p.name: p.stat().st_size for p in rec.parts_dir().glob("*.webm")}
            return self.send(json.dumps({"state": registry.get_state(), "clipboard": clipboard, "files": files,
                                         "parts": parts, "dir": str(rec.recordings_dir().resolve())}, ensure_ascii=False))
        try:
            req = json.loads(body or b"{}")
            result = COMMANDS[req["cmd"]](**(req.get("args") or {}))
            self.send(json.dumps({"ok": True, "result": result}, ensure_ascii=False))
        except registry.UserError as e:
            self.send(json.dumps({"ok": False, "error": str(e)}, ensure_ascii=False))
        except Exception as e:  # noqa: BLE001
            self.send(json.dumps({"ok": False, "error": f"{type(e).__name__}: {e}"}, ensure_ascii=False))

    def do_GET(self):
        path = self.path.split("?")[0]
        if path == "/api/events":
            return self.send("", "text/event-stream")
        if path == "/":
            html = PAGE.replace("DIALOG", (HERE / "dialog.html").read_text(encoding="utf-8")).replace("HOST", HOST_DIALOGS)
            return self.send(html, "text/html; charset=utf-8")
        if path.startswith("/ext/recorder/"):
            file = (HERE / path[len("/ext/recorder/"):]).resolve()
        elif path.startswith("/theme/"):
            file = (ROOT / path.lstrip("/")).resolve()
        else:
            file = (ROOT / "web" / path.lstrip("/")).resolve()
        if not file.is_relative_to(ROOT) or not file.is_file():
            return self.send("missing", "text/plain", 404)
        self.send(file.read_bytes(), TYPES.get(file.suffix, "application/octet-stream"))


try:
    server = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
    print(f"http://127.0.0.1:{server.server_port}", flush=True)
    server.serve_forever()
finally:
    data_dir.cleanup()
