"""Real MCP + notebook tools on temporary data, with controllable operation gates."""
import argparse
import json
import os
from pathlib import Path
import queue
import sys
import tempfile
import threading
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT / "backend"))
parser = argparse.ArgumentParser()
parser.add_argument("--output", required=True)
args = parser.parse_args()
output = Path(args.output).resolve()
output.mkdir(parents=True, exist_ok=True)
temp = tempfile.TemporaryDirectory(prefix="winauto-glow-qa-")
os.environ["WINAUTO_DATA_DIR"] = temp.name
import extensions
import events
import core

extensions.mount([ROOT / f"extension/{name}/extension.ini" for name in ("mcp", "table", "glow")])
mcp, table, glow = (extensions.module(name) for name in ("mcp", "table", "glow"))
doc = table.notebook_add("doc", "流光验证文档")["id"]
table.notebook.doc(doc).set("这是临时目录中的真实文档。")
gates = {name: threading.Event() for name in ("doc_read", "doc_write")}
for name, gate in gates.items():
    original = mcp.TOOLS[name]["fn"]
    def gated(_fn=original, _gate=gate, **kwargs):
        if not _gate.wait(20):
            raise RuntimeError("QA gate timed out")
        return _fn(**kwargs)
    mcp.TOOLS[name]["fn"] = gated
state = {"offline": False, "chat": None, "results": []}
core.host_snapshot_update(pages=[{"id": "panel:table", "label": "AI 记事本", "visible": True}, {"id": "panel:ai_voice", "label": "AI_chat", "visible": True}])
event_log = events.subscribe()


def save_events():
    while True:
        item = json.loads(event_log.get())
        if item["event"] == "mcp_activity":
            state["results"].append(item)
            (output / "activity-events.json").write_text(json.dumps(state["results"], ensure_ascii=False, indent=2), encoding="utf-8")


threading.Thread(target=save_events, daemon=True).start()


class Handler(BaseHTTPRequestHandler):
    def log_message(self, *args): pass

    def send(self, body, ctype="application/json", status=200):
        data = body.encode("utf-8") if isinstance(body, str) else body
        self.send_response(status)
        self.send_header("Content-Type", ctype + "; charset=utf-8")
        self.send_header("Content-Length", str(len(data)))
        self.end_headers()
        self.wfile.write(data)

    def do_POST(self):
        body = self.rfile.read(int(self.headers.get("Content-Length", 0)))
        data = json.loads(body or '{}')
        try:
            if self.path == '/qa/tool':
                name = data["name"]
                kwargs = {"doc": doc if not data.get("fail") else "missing-doc"}
                if name == 'doc_write': kwargs["content"] = "MCP 写入完成，真实落盘。"
                payload = {"jsonrpc": "2.0", "id": 1, "method": "tools/call", "params": {"name": name, "arguments": kwargs,
                           "_meta": {"agentId": data.get("agent", "Astra"), "source": "qa-http"}}}
                code, reply, content = mcp.http_endpoint({"Authorization": f"Bearer {mcp.TOKEN}"}, json.dumps(payload).encode())
                self.send(reply, content, code)
                return
            if self.path == '/qa/gate':
                gates[data['name']].set() if data.get('release') else gates[data['name']].clear()
                self.send('{}'); return
            if self.path == '/qa/offline':
                state['offline'] = data['offline']; self.send('{}'); return
            if self.path == '/qa/chat':
                if data.get('active'):
                    state['chat'] = mcp.begin_activity('ai_chat_stream', 'write', ['panel:ai_voice'], {"agentId": "ai-chat:qa-123", "conversationId": "qa-123", "source": "qa-lifecycle"})
                elif state['chat']:
                    mcp.end_activity(state['chat']); state['chat'] = None
                self.send('{}'); return
            cmd = data['cmd']
            if cmd == 'mcp_active_operations': result = mcp.active_operations()
            elif cmd == 'host_catalog': result = core.host_catalog()
            elif cmd == 'host_snapshot': result = core.host_snapshot()
            elif cmd == 'glow_settings_get': result = glow.settings_get()
            elif cmd == 'glow_settings_set': result = glow.settings_set(**data.get('args', {}))
            else: result = {}
            self.send(json.dumps({"ok": True, "result": result}, ensure_ascii=False))
        except Exception as error:
            self.send(json.dumps({"ok": False, "error": str(error)}, ensure_ascii=False))

    def do_GET(self):
        if self.path.startswith('/api/events'):
            if state['offline']:
                self.send('', 'text/plain', 503); return
            self.send_response(200)
            self.send_header('Content-Type', 'text/event-stream')
            self.end_headers()
            self.wfile.write(b'retry: 300\n\n'); self.wfile.flush()
            q = events.subscribe()
            try:
                while not state['offline']:
                    try: line = 'data: ' + q.get(timeout=.2) + '\n\n'
                    except queue.Empty: line = ': heartbeat\n\n'
                    self.wfile.write(line.encode('utf-8')); self.wfile.flush()
            except OSError: pass
            finally: events.unsubscribe(q)
            return
        if self.path == '/':
            dialog = (Path(__file__).parent / 'dialog.html').read_text(encoding='utf-8')
            html = '''<!doctype html><html lang="zh-CN"><meta charset="utf-8"><link rel="stylesheet" href="/style.css"><link rel="stylesheet" href="/ext/glow/style.css"><style>body{background:#1c2733}main{min-height:950px}.sample{font-size:16px;padding:32px 22px}.sample h2{font-size:18px}.sample textarea{width:100%;height:80px;color:var(--text);background:#101a2433;border:1px solid #ffffff30;padding:12px;resize:none}</style><body class="theme-B"><header class="topbar"><h1>流光 · 组件验收</h1><button id="settings">流光设置</button></header><main><section id="notebook" class="table-panel sample" data-widget-id="panel:table"><h2>AI 记事本</h2><p>阅读与写入，共享同一片工作空间。</p><textarea aria-label="测试编辑框">流光之下仍可编辑。</textarea><button id="click-test">仍可操作</button></section><section id="chat" class="table-panel sample" data-widget-id="panel:ai_voice"><h2>AI_chat</h2><p>来源标识与窗口状态同步。</p><button data-widget-fold>收起 / 展开</button></section></main> DIALOG <div id="toasts"></div><script type="module">import * as layout from '/layout.js';import * as glow from '/ext/glow/ui.js';glow.init();document.querySelector('#settings').onclick=()=>glow.open();document.querySelector('#click-test').onclick=()=>window.clicked=true;const items=[{id:'panel:table',label:'AI 记事本',el:document.querySelector('#notebook')},{id:'panel:ai_voice',label:'AI_chat',el:document.querySelector('#chat')}];layout.setup({items,saved:{layout:{'panel:table':{x:32,y:24,w:430,h:290},'panel:ai_voice':{x:32,y:338,w:430,h:180}}},geometry:()=>null});window.glowLayout=layout;</script>'''
            chat_markup = (ROOT / 'extension/ai_voice/chat_panel.html').read_text(encoding='utf-8')
            chat_markup = chat_markup.replace('<section class=', '<section id="chat" data-widget-id="panel:ai_voice" class=', 1)
            start = html.index('<section id="chat"')
            end = html.index('</section>', start) + len('</section>')
            html = html[:start] + chat_markup + html[end:]
            self.send(html.replace('DIALOG', dialog), 'text/html'); return
        rel = 'extension/glow/' + self.path[len('/ext/glow/'):] if self.path.startswith('/ext/glow/') else ('' if self.path.startswith('/theme/') else 'web/') + self.path.lstrip('/')
        file = (ROOT / rel).resolve()
        if not file.is_relative_to(ROOT) or not file.is_file(): self.send('', 'text/plain', 404); return
        self.send(file.read_bytes(), 'text/css' if file.suffix == '.css' else 'text/javascript')


try:
    server = ThreadingHTTPServer(('127.0.0.1', 0), Handler)
    print(f'http://127.0.0.1:{server.server_port}', flush=True)
    server.serve_forever()
finally:
    temp.cleanup()
