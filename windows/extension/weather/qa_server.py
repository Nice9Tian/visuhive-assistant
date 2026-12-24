"""Isolated weather QA host. No production preferences or startup hooks.

--live uses actual Open-Meteo HTTPS calls; otherwise deterministic fixtures.
"""
import argparse
import json
import os
from pathlib import Path
import sys
import tempfile
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

from test_weather import weather, LOCATION, fixture, ROOT

parser = argparse.ArgumentParser()
parser.add_argument("--live", action="store_true")
parser.add_argument("--output", required=True)
args = parser.parse_args()
output = Path(args.output).resolve()
output.mkdir(parents=True, exist_ok=True)
data_dir = tempfile.TemporaryDirectory(prefix="winauto-weather-qa-")
os.environ["WINAUTO_DATA_DIR"] = data_dir.name
state = {"offline": False, "hidden": [], "requests": []}
original_request = weather._request


def request(host, endpoint, params):
    if state["offline"]:
        raise OSError("QA offline")
    if args.live:
        result = original_request(host, endpoint, params)
        state["requests"].append({"host": host, "endpoint": endpoint, "params": params, "response": result})
        (output / "live-requests.json").write_text(json.dumps(state["requests"], ensure_ascii=False, indent=2), encoding="utf-8")
        return result
    if endpoint.endswith("search"):
        return {"results": [LOCATION]}
    if endpoint.endswith("get"):
        return LOCATION
    return fixture()


weather._request = request
commands = {"weather_get": weather.weather_get, "weather_search": weather.search, "weather_location_set": weather.location_set, "weather_settings_get": weather.settings_get}


class Handler(BaseHTTPRequestHandler):
    def log_message(self, *args):
        pass

    def send(self, value, content="application/json", code=200):
        payload = value.encode("utf-8") if isinstance(value, str) else value
        self.send_response(code)
        self.send_header("Content-Type", content + "; charset=utf-8")
        self.send_header("Content-Length", str(len(payload)))
        self.end_headers()
        self.wfile.write(payload)

    def do_POST(self):
        try:
            body = json.loads(self.rfile.read(int(self.headers.get("Content-Length", 0))))
            if self.path == "/qa/offline":
                state["offline"] = body["offline"]
                weather._attempts.clear()
                self.send('{}')
                return
            cmd, kwargs = body["cmd"], body.get("args", {})
            if cmd == "ui_settings_set":
                state["hidden"] = kwargs.get("hidden", [])
                result = {}
            else:
                result = commands[cmd](**kwargs)
            if cmd == "weather_get":
                (output / "last-result.json").write_text(json.dumps(result, ensure_ascii=False, indent=2), encoding="utf-8")
            self.send(json.dumps({"ok": True, "result": result}, ensure_ascii=False))
        except Exception as error:
            self.send(json.dumps({"ok": False, "error": str(error)}, ensure_ascii=False))

    def do_GET(self):
        if self.path.startswith("/api/events"):
            self.send("", "text/event-stream")
            return
        if self.path == "/":
            folder = Path(__file__).parent
            html = (folder / "panel.html").read_text(encoding="utf-8") + (folder / "dialog.html").read_text(encoding="utf-8")
            template = '''<!doctype html><html lang="zh-CN"><meta charset="utf-8"><link rel="stylesheet" href="/style.css"><link rel="stylesheet" href="/ext/weather/style.css"><style>body{background:linear-gradient(130deg,#233141,#152129)}main{min-height:720px}</style><body class="theme-B"><header class="topbar"><h1>天气 · 组件验收</h1><button id="restore">重新添加天气</button></header><main>BODY</main><div id="toasts"></div><script type="module">import * as layout from '/layout.js';import {init} from '/ext/weather/ui.js';const el=document.querySelector('.weather-panel');el.dataset.widgetId='panel:weather';init();layout.setup({items:[{id:'panel:weather',label:'天气',el}],saved:{layout:{'panel:weather':{x:32,y:24,w:370,h:490}},hidden:HIDDEN},geometry:()=>null});document.querySelector('#restore').onclick=()=>layout.setVisible('panel:weather',true);window.weatherLayout=layout;</script>'''
            self.send(template.replace('BODY', html).replace('HIDDEN', json.dumps(state["hidden"])), "text/html")
            return
        rel = 'extension/weather/' + self.path[len('/ext/weather/'):] if self.path.startswith('/ext/weather/') else ('' if self.path.startswith('/theme/') else 'web/') + self.path.lstrip('/')
        file = (ROOT / rel).resolve()
        if not file.is_relative_to(ROOT) or not file.is_file():
            self.send("missing", "text/plain", 404)
            return
        self.send(file.read_bytes(), "text/css" if file.suffix == '.css' else 'text/javascript')


try:
    server = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
    print(f"http://127.0.0.1:{server.server_port}", flush=True)
    server.serve_forever()
finally:
    data_dir.cleanup()
