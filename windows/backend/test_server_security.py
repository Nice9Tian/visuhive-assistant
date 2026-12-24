"""HTTP 安全加固单元测试：Content-Length 校验、请求体上限、CSP 与 X-Content-Type-Options。"""
from http import HTTPStatus
import json
import os
import socket
import threading
import unittest
import urllib.error
import urllib.request
from unittest.mock import patch

import registry
import server


def _raw_http_request(port: int, raw: bytes) -> tuple[int, dict[str, str], bytes]:
    """发送原始 HTTP 报文（允许测试负数/非数字/重复 Content-Length 及超大声明而不发送超大正文）。"""
    with socket.create_connection(("127.0.0.1", port), timeout=5) as sock:
        sock.sendall(raw)
        chunks = []
        while True:
            data = sock.recv(4096)
            if not data:
                break
            chunks.append(data)
    resp = b"".join(chunks)
    head, _, body = resp.partition(b"\r\n\r\n")
    lines = head.decode("iso-8859-1").split("\r\n")
    status_code = int(lines[0].split(" ", 2)[1])
    headers = {}
    for line in lines[1:]:
        if ":" in line:
            k, v = line.split(":", 1)
            headers[k.strip().lower()] = v.strip()
    return status_code, headers, body


class ServerSecurityTests(unittest.TestCase):
    def setUp(self):
        self.route_calls: list[bytes] = []
        self.route_path = "/_test_sec_route"

        def fake_route(headers, body: bytes):
            self.route_calls.append(body)
            return HTTPStatus.OK, json.dumps({"len": len(body)}).encode(), "application/json; charset=utf-8"

        registry.ROUTES[self.route_path] = fake_route
        self.addCleanup(lambda: registry.ROUTES.pop(self.route_path, None))

        self.srv = server._LocalServer(("127.0.0.1", 0), server.Handler)
        self.port = self.srv.server_port
        self.thread = threading.Thread(target=self.srv.serve_forever, daemon=True)
        self.thread.start()
        self.addCleanup(self._stop_server)

    def _stop_server(self):
        self.srv.shutdown()
        self.srv.server_close()
        self.thread.join(timeout=5)

    def test_max_request_body_bytes_env_override(self):
        with patch.dict(os.environ, {}, clear=True):
            self.assertEqual(server.max_request_body_bytes(), server.MAX_REQUEST_BODY_BYTES)
        with patch.dict(os.environ, {"WINAUTO_MAX_POST_BYTES": "2048"}):
            self.assertEqual(server.max_request_body_bytes(), 2048)
        for invalid in ("", "0", "-10", "abc", "+100", "1.5"):
            with self.subTest(invalid=invalid), patch.dict(os.environ, {"WINAUTO_MAX_POST_BYTES": invalid}):
                self.assertEqual(server.max_request_body_bytes(), server.MAX_REQUEST_BODY_BYTES)

    def test_api_call_rejects_bad_and_oversized_content_length(self):
        auth_headers = (
            f"Host: 127.0.0.1:{self.port}\r\n"
            f"Cookie: {server.COOKIE}={server.TOKEN}\r\n"
            "Content-Type: application/json\r\n"
            "Sec-Fetch-Site: same-origin\r\n"
        )
        for bad_cl in ("-1", "abc", "+10", "10.5"):
            raw = (
                "POST /api/call HTTP/1.1\r\n"
                f"{auth_headers}"
                f"Content-Length: {bad_cl}\r\n"
                "\r\n"
            ).encode("ascii")
            with self.subTest(bad_cl=bad_cl):
                status, headers, _ = _raw_http_request(self.port, raw)
                self.assertEqual(status, HTTPStatus.BAD_REQUEST)
                self.assertEqual(headers.get("x-content-type-options"), "nosniff")

        # 重复且不一致的 Content-Length
        dup_raw = (
            "POST /api/call HTTP/1.1\r\n"
            f"{auth_headers}"
            "Content-Length: 5\r\n"
            "Content-Length: 10\r\n"
            "\r\n"
        ).encode("ascii")
        status, _, _ = _raw_http_request(self.port, dup_raw)
        self.assertEqual(status, HTTPStatus.BAD_REQUEST)

        # 不支持的 Transfer-Encoding
        te_raw = (
            "POST /api/call HTTP/1.1\r\n"
            f"{auth_headers}"
            "Transfer-Encoding: chunked\r\n"
            "\r\n"
        ).encode("ascii")
        status, _, _ = _raw_http_request(self.port, te_raw)
        self.assertEqual(status, HTTPStatus.BAD_REQUEST)

        # 超过上限时不读取正文，直接返回 413
        with patch.dict(os.environ, {"WINAUTO_MAX_POST_BYTES": "64"}):
            big_raw = (
                "POST /api/call HTTP/1.1\r\n"
                f"{auth_headers}"
                "Content-Length: 999999999\r\n"
                "\r\n"
            ).encode("ascii")
            status, headers, _ = _raw_http_request(self.port, big_raw)
            self.assertEqual(status, HTTPStatus.REQUEST_ENTITY_TOO_LARGE)
            self.assertEqual(headers.get("x-content-type-options"), "nosniff")

        # 合法请求照常 200
        req = urllib.request.Request(
            f"http://127.0.0.1:{self.port}/api/call",
            data=b'{"cmd":"ping"}',
            headers={
                "Cookie": f"{server.COOKIE}={server.TOKEN}",
                "Content-Type": "application/json",
                "Sec-Fetch-Site": "same-origin",
            },
        )
        with urllib.request.urlopen(req, timeout=5) as resp:
            self.assertEqual(resp.status, 200)
            self.assertEqual(resp.headers.get("X-Content-Type-Options"), "nosniff")
            self.assertIsNone(resp.headers.get("Content-Security-Policy"))
            self.assertTrue(json.loads(resp.read())["ok"])

    def test_extension_route_rejects_bad_and_oversized_content_length_before_handler(self):
        base_headers = f"Host: 127.0.0.1:{self.port}\r\n"
        for bad_cl in ("-5", "not-a-number"):
            raw = (
                f"POST {self.route_path} HTTP/1.1\r\n"
                f"{base_headers}"
                f"Content-Length: {bad_cl}\r\n"
                "\r\n"
            ).encode("ascii")
            with self.subTest(bad_cl=bad_cl):
                status, _, _ = _raw_http_request(self.port, raw)
                self.assertEqual(status, HTTPStatus.BAD_REQUEST)
        self.assertEqual(self.route_calls, [])

        with patch.dict(os.environ, {"WINAUTO_MAX_POST_BYTES": "32"}):
            big_raw = (
                f"POST {self.route_path} HTTP/1.1\r\n"
                f"{base_headers}"
                "Content-Length: 100000000\r\n"
                "\r\n"
            ).encode("ascii")
            status, _, _ = _raw_http_request(self.port, big_raw)
            self.assertEqual(status, HTTPStatus.REQUEST_ENTITY_TOO_LARGE)
        self.assertEqual(self.route_calls, [], "超限请求不得调用扩展路由处理器")

        # 合法扩展路由 POST 成功
        payload = b'{"hello":"world"}'
        req = urllib.request.Request(
            f"http://127.0.0.1:{self.port}{self.route_path}",
            data=payload,
            headers={"Content-Type": "application/json"},
        )
        with urllib.request.urlopen(req, timeout=5) as resp:
            self.assertEqual(resp.status, 200)
            self.assertEqual(resp.headers.get("X-Content-Type-Options"), "nosniff")
            self.assertEqual(json.loads(resp.read())["len"], len(payload))
        self.assertEqual(self.route_calls, [payload])

    def test_html_and_asset_security_headers(self):
        cookie = f"{server.COOKIE}={server.TOKEN}"
        for html_path in ("/index.html", "/detached.html", "/settings.html", "/wallpaper.html"):
            req = urllib.request.Request(f"http://127.0.0.1:{self.port}{html_path}", headers={"Cookie": cookie})
            with self.subTest(html_path=html_path), urllib.request.urlopen(req, timeout=5) as resp:
                self.assertEqual(resp.status, 200)
                self.assertEqual(resp.headers.get("X-Content-Type-Options"), "nosniff")
                self.assertEqual(resp.headers.get("Content-Security-Policy"), server.HTML_CSP)

        req = urllib.request.Request(f"http://127.0.0.1:{self.port}/api.js", headers={"Cookie": cookie})
        with urllib.request.urlopen(req, timeout=5) as resp:
            self.assertEqual(resp.status, 200)
            self.assertEqual(resp.headers.get("X-Content-Type-Options"), "nosniff")
            self.assertIsNone(resp.headers.get("Content-Security-Policy"))


if __name__ == "__main__":
    unittest.main()
