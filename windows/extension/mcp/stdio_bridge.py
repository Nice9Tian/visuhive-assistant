"""MCP 的 stdio 桥：Claude / Codex CLI 按 stdio 方式拉起它，它把每条 JSON-RPC 消息转发给后台的 POST /mcp。

CLI 只认 stdio 的 MCP 服务最稳（Codex 对 HTTP MCP 的支持随版本变），所以不让 CLI 直接连 HTTP。
地址和令牌由拉起方放在环境变量里：WINAUTO_MCP_URL、WINAUTO_MCP_TOKEN。只用标准库，任何 python 都能跑。
"""
import json
import os
import sys
import urllib.error
import urllib.request

URL = os.environ.get("WINAUTO_MCP_URL", "")
TOKEN = os.environ.get("WINAUTO_MCP_TOKEN", "")
AGENT_ID = os.environ.get("WINAUTO_MCP_AGENT_ID", "external-cli")
CONVERSATION_ID = os.environ.get("WINAUTO_MCP_CONVERSATION_ID", "")
# 本机地址不能走系统代理
OPENER = urllib.request.build_opener(urllib.request.ProxyHandler({}))


def reply_error(message, text):
    if isinstance(message, dict) and message.get("id") is not None:
        out = {"jsonrpc": "2.0", "id": message["id"], "error": {"code": -32603, "message": text}}
        sys.stdout.buffer.write(json.dumps(out, ensure_ascii=False).encode("utf-8") + b"\n")
        sys.stdout.buffer.flush()


def main():
    for raw in sys.stdin.buffer:
        raw = raw.strip()
        if not raw:
            continue
        try:
            message = json.loads(raw)
        except ValueError:
            continue
        if isinstance(message, dict) and message.get("method") == "tools/call":
            params = message.setdefault("params", {})
            if isinstance(params, dict):
                meta = params.setdefault("_meta", {})
                if isinstance(meta, dict):
                    meta.setdefault("agentId", AGENT_ID)
                    meta.setdefault("conversationId", CONVERSATION_ID)
                    meta.setdefault("source", "stdio")
            raw = json.dumps(message, ensure_ascii=False).encode("utf-8")
        request = urllib.request.Request(URL, data=raw, method="POST", headers={
            "Content-Type": "application/json", "Authorization": f"Bearer {TOKEN}"})
        try:
            with OPENER.open(request, timeout=300) as res:
                body = res.read()
        except urllib.error.HTTPError as e:
            reply_error(message, f"WinAuto 后台拒绝了请求（HTTP {e.code}），可能已经重启，请重新发一次")
            continue
        except OSError as e:
            reply_error(message, f"连不上 WinAuto 后台：{e}")
            continue
        if body.strip():
            sys.stdout.buffer.write(body.strip() + b"\n")
            sys.stdout.buffer.flush()


if __name__ == "__main__":
    main()
