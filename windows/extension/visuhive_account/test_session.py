"""登录状态：用 httpx 的假传输层模拟账号服务，不出网。"""
import base64
import hashlib
import json
import os
import unittest

import httpx

import vh_client as client
from vh_session import Session, SignedOut

KEY = base64.urlsafe_b64encode(os.urandom(32)).rstrip(b"=").decode()


class MemoryStore:
    def __init__(self, data=None):
        self.data = data
        self.writes = 0

    def read(self):
        return json.loads(json.dumps(self.data)) if self.data else None

    def write(self, data):
        self.data = json.loads(json.dumps(data))
        self.writes += 1

    def clear(self):
        self.data = None


class FakeAccount:
    """账号服务的记事本接口，只做测试要用的那几样。"""

    def __init__(self):
        self.calls = []
        self.now_ms = 1_800_000_000_000
        self.revoked = False
        self.network_down = False
        self.data_key_status = 200
        self.counter = 0

    def handler(self, request: httpx.Request):
        if self.network_down:
            raise httpx.ConnectError("down")
        body = json.loads(request.content or b"{}")
        path = request.url.path
        self.calls.append((path, body, request.headers.get("authorization")))
        ok = lambda data: httpx.Response(200, json={"ok": True, **data})
        fail = lambda status, code: httpx.Response(status, json={"ok": False, "code": code, "message": code})
        if path == "/api/account/notebook/login":
            if body["password"] != "right-password":
                return fail(401, "bad-login")
            return ok(self.tokens())
        if path == "/api/account/notebook/recover":
            if self.revoked:
                return fail(401, "credential-revoked")
            return ok(self.tokens())
        if path == "/api/account/notebook/data-key":
            if self.data_key_status != 200:
                return fail(self.data_key_status, "data-key-unavailable")
            return ok({"keyId": "dk_1", "key": KEY, "createdAt": 1})
        if path == "/api/account/notebook/logout":
            return ok({})
        return fail(404, "not-found")

    def tokens(self):
        self.counter += 1
        return {"account": {"id": "acc_a", "name": "alice"}, "loginId": "login_1",
                "accessToken": f"access_{self.counter}", "accessExpiresAt": self.now_ms + 120_000,
                "recoveryToken": f"recovery_{self.counter}", "recoveryExpiresAt": self.now_ms + 30 * 86_400_000}


class SessionTests(unittest.TestCase):
    def setUp(self):
        self.server = FakeAccount()
        self.api = client.Api("https://vh.test", transport=httpx.MockTransport(self.server.handler))
        self.store = MemoryStore()
        self.clock_s = self.server.now_ms / 1000
        self.session = Session(self.api, self.store, device_name="WinAuto · PC", clock=lambda: self.clock_s)

    def test_login_keeps_recovery_token_and_key_but_never_the_password(self):
        account = self.session.login("alice", "right-password")
        self.assertEqual(account, {"id": "acc_a", "name": "alice"})
        self.assertTrue(self.session.signed_in)
        saved = json.dumps(self.store.data)
        self.assertNotIn("right-password", saved)
        self.assertIn("recovery_1", saved)
        self.assertEqual(self.session.data_key()[:2], ("acc_a", "dk_1"))
        self.assertEqual(len(self.session.data_key()[2]), 32)
        login_body = self.server.calls[0][1]
        self.assertEqual(login_body["deviceName"], "WinAuto · PC")
        self.assertRegex(login_body["deviceId"], r"^winauto-[0-9a-f]{32}$")

    def test_wrong_password_is_reported_and_nothing_is_saved(self):
        with self.assertRaises(client.ApiError) as ctx:
            self.session.login("alice", "wrong")
        self.assertEqual(ctx.exception.code, "bad-login")
        self.assertIsNone(self.store.data)

    def test_no_data_key_means_no_login(self):
        self.server.data_key_status = 503
        with self.assertRaises(client.ApiError):
            self.session.login("alice", "right-password")
        self.assertFalse(self.session.signed_in)
        self.assertEqual(self.server.calls[-1][0], "/api/account/notebook/logout")

    def test_access_token_is_reused_until_close_to_expiry_then_rotated(self):
        self.session.login("alice", "right-password")
        self.assertEqual(self.session.access(), "access_1")
        self.clock_s += 90
        self.assertEqual(self.session.access(), "access_1")
        self.clock_s += 15   # 剩不到 20 秒
        self.assertEqual(self.session.access(), "access_2")
        self.assertIn("recovery_2", json.dumps(self.store.data))
        path, body, _ = self.server.calls[-1]
        self.assertEqual(path, "/api/account/notebook/recover")
        self.assertEqual(body["recoveryToken"], "recovery_1")
        # 请求号由旧凭证算出来：断在半路重试时和服务器那边对得上
        self.assertEqual(body["requestId"], "rot-" + hashlib.sha256(b"recovery_1").hexdigest()[:40])

    def test_revoked_login_signs_out_and_forgets_everything(self):
        self.session.login("alice", "right-password")
        self.session.invalidate_access()
        self.server.revoked = True
        with self.assertRaises(SignedOut):
            self.session.access()
        self.assertFalse(self.session.signed_in)
        self.assertIsNone(self.store.data)
        self.assertIn("重新登录", self.session.reason)

    def test_network_trouble_keeps_the_login(self):
        self.session.login("alice", "right-password")
        self.session.invalidate_access()
        self.server.network_down = True
        with self.assertRaises(client.ApiError) as ctx:
            self.session.access()
        self.assertTrue(ctx.exception.offline)
        self.assertTrue(self.session.signed_in)

    def test_logout_works_offline_too(self):
        self.session.login("alice", "right-password")
        self.server.network_down = True
        self.session.invalidate_access()
        self.session.logout()
        self.assertFalse(self.session.signed_in)
        self.assertIsNone(self.store.data)

    def test_restores_saved_login_and_ignores_one_from_another_server(self):
        self.session.login("alice", "right-password")
        again = Session(self.api, MemoryStore(self.store.data), clock=lambda: self.clock_s)
        self.assertTrue(again.signed_in)
        other_api = client.Api("http://127.0.0.1:5830", transport=httpx.MockTransport(self.server.handler))
        self.assertFalse(Session(other_api, MemoryStore(self.store.data)).signed_in)


if __name__ == "__main__":
    unittest.main()
