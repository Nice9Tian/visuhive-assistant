"""登录状态：账号、凭证、数据钥匙。

- 登录：账号名加密码 → 访问凭证（两分钟，只放内存）和恢复凭证（三十天，用一次换一组新的）→ 取数据钥匙。
- 恢复凭证和数据钥匙存在用户数据目录 keys\\visuhive.bin，用 Windows DPAPI 加密，只有本机本用户能解开；不存密码。
- 访问凭证快过期时拿恢复凭证换。换的请求号由旧凭证算出来：换到一半断了网、或者换完没来得及存，
  下次拿同一个旧凭证、同一个请求号再换，服务器回的是同一组新凭证（十分钟内），不会把自己锁在外面。
- 服务器说凭证作废了（别处退出、改密码选了退出设备、删了账号）：本机清掉凭证和钥匙，回到没登录。
"""
from __future__ import annotations

import base64
import hashlib
import json
import os
import threading
import time
import uuid

from vh_client import ApiError

# 访问凭证剩这么多毫秒就提前换，免得请求发到一半过期
REFRESH_MARGIN_MS = 20_000
INVALID_CODES = {"credential-revoked", "token-reused", "replay-expired", "unauthorized"}


class SignedOut(Exception):
    """没登录，或者登录已经失效。"""


class DpapiStore:
    """凭证文件：DPAPI 加密的 JSON。"""

    def __init__(self, path):
        self.path = path

    def read(self) -> dict | None:
        try:
            raw = self.path.read_bytes()
        except OSError:
            return None
        try:
            import win32crypt
            return json.loads(win32crypt.CryptUnprotectData(raw, None, None, None, 0)[1].decode("utf-8"))
        except Exception as e:  # noqa: BLE001 别的用户、别的机器拷过来的解不开，当没登录
            print(f"[visuhive] 读不了登录凭证（当作没登录）：{type(e).__name__}")
            return None

    def write(self, data: dict):
        import win32crypt
        blob = win32crypt.CryptProtectData(json.dumps(data).encode("utf-8"), "WinAuto VisuHive", None, None, None, 0)
        self.path.parent.mkdir(parents=True, exist_ok=True)
        tmp = self.path.with_suffix(".tmp")
        tmp.write_bytes(blob)
        os.replace(tmp, self.path)

    def clear(self):
        try:
            self.path.unlink()
        except OSError:
            pass


class Session:
    def __init__(self, api, store, *, device_name="WinAuto", clock=time.time):
        self.api = api
        self.store = store
        self.device_name = device_name[:128]
        self.clock = clock
        self._lock = threading.RLock()
        self._creds = store.read()
        if self._creds and self._creds.get("origin") != api.origin:
            # 换了服务器地址（比如开发时指到本机）：原来的凭证不是这台服务器发的
            self._creds = None
        self._access = None
        self._access_exp = 0
        self.reason = ""      # 上一次为什么变成没登录（给界面看）

    # ---------------------------------------------------------------- 状态

    @property
    def signed_in(self) -> bool:
        return self._creds is not None

    @property
    def account(self) -> dict | None:
        return dict(self._creds["account"]) if self._creds else None

    @property
    def login_id(self) -> str | None:
        """这台电脑这次登录的编号；保险箱历史里写入者是它，就是「这台电脑」写的。"""
        return self._creds.get("loginId") if self._creds else None

    def data_key(self) -> tuple[str, str, bytes]:
        """(账号编号, 钥匙编号, 钥匙)"""
        with self._lock:
            if not self._creds:
                raise SignedOut("没有登录")
            return self._creds["account"]["id"], self._creds["keyId"], bytes.fromhex(self._creds["key"])

    # ---------------------------------------------------------------- 登录、退出

    def login(self, name: str, password: str) -> dict:
        name, password = str(name or "").strip(), str(password or "")
        if not name or not password:
            raise ApiError(400, "bad-login", "请填写账号名和密码")
        device_id = f"winauto-{uuid.uuid4().hex}"
        result = self.api.login(name, password, device_id=device_id, device_name=self.device_name,
                                request_id=f"login-{uuid.uuid4().hex}")
        try:
            key = self.api.data_key(result["accessToken"])
        except ApiError:
            self._quiet_logout(result["accessToken"])
            raise
        creds = {
            "origin": self.api.origin,
            "account": {"id": result["account"]["id"], "name": result["account"]["name"]},
            "loginId": result["loginId"],
            "deviceId": device_id,
            "recoveryToken": result["recoveryToken"],
            "keyId": key["keyId"],
            "key": _key_bytes(key["key"]).hex(),
        }
        with self._lock:
            self.store.write(creds)
            self._creds = creds
            self._access, self._access_exp = result["accessToken"], int(result["accessExpiresAt"])
            self.reason = ""
        return self.account

    def logout(self):
        """先告诉服务器作废这个登录（连不上也照样在本机退出），再清掉本机的凭证和钥匙。"""
        with self._lock:
            if not self._creds:
                return
            try:
                self._quiet_logout(self.access())
            except (SignedOut, ApiError):
                pass
            self._forget("")

    def _quiet_logout(self, token):
        try:
            self.api.logout(token)
        except ApiError as e:
            print(f"[visuhive] 通知服务器退出没成功（本机照样退出）：{e.code}")

    def _forget(self, reason: str):
        self.store.clear()
        self._creds = None
        self._access, self._access_exp = None, 0
        self.reason = reason

    # ---------------------------------------------------------------- 访问凭证

    def access(self) -> str:
        """一个还能用的访问凭证；快过期了就拿恢复凭证换一组。连不上时抛 ApiError（offline）。"""
        with self._lock:
            if not self._creds:
                raise SignedOut("没有登录")
            if self._access and self._access_exp - REFRESH_MARGIN_MS > self.clock() * 1000:
                return self._access
            old = self._creds["recoveryToken"]
            request_id = "rot-" + hashlib.sha256(old.encode("utf-8")).hexdigest()[:40]
            try:
                result = self.api.recover(old, device_id=self._creds["deviceId"], request_id=request_id)
            except ApiError as e:
                if e.status in (401, 409) or e.code in INVALID_CODES:
                    self._forget("登录已经失效（可能在别处退出了、改了密码，或者很久没用），请重新登录")
                    raise SignedOut(self.reason) from e
                raise
            creds = dict(self._creds, recoveryToken=result["recoveryToken"])
            self.store.write(creds)
            self._creds = creds
            self._access, self._access_exp = result["accessToken"], int(result["accessExpiresAt"])
            return self._access

    def invalidate_access(self):
        """保险箱说这个访问凭证不认了：下次重新换。"""
        with self._lock:
            self._access, self._access_exp = None, 0

    def refresh_key(self) -> str:
        """重新取一次数据钥匙（服务器上的钥匙换过时用）。回新的钥匙编号。"""
        with self._lock:
            key = self.api.data_key(self.access())
            creds = dict(self._creds, keyId=key["keyId"], key=_key_bytes(key["key"]).hex())
            self.store.write(creds)
            self._creds = creds
            return key["keyId"]


def _key_bytes(text: str) -> bytes:
    raw = base64.urlsafe_b64decode(text + "=" * (-len(text) % 4))
    if len(raw) != 32:
        raise ApiError(502, "bad-data-key", "服务器给的数据钥匙不对")
    return raw
