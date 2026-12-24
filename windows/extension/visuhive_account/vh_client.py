"""VisuHive 的两组接口：账号服务（/api/account/notebook/…）和保险箱（/api/vault/…）。
接口的说明在 VisuHive 仓库 docs/vault.md。这里只管发请求、把失败翻译成 ApiError，不存任何东西。
"""
from __future__ import annotations

from urllib.parse import quote

import httpx

TIMEOUT = httpx.Timeout(20.0, connect=10.0)


class ApiError(Exception):
    """status=0 表示没连上（断网、超时）；其余是服务器回的 HTTP 状态和 code。"""

    def __init__(self, status: int, code: str, message: str = "", body: dict | None = None):
        super().__init__(message or code)
        self.status = status
        self.code = code
        self.message = message or code
        self.body = body or {}

    @property
    def offline(self) -> bool:
        return self.status == 0 or self.status >= 500


class Conflict(ApiError):
    """保险箱里这一条已经不是你以为的版本了。current 是服务器上现在的版本信息。"""

    @property
    def current(self) -> dict:
        return self.body.get("current") or {}


class Api:
    def __init__(self, origin: str, transport: httpx.BaseTransport | None = None):
        self.origin = origin.rstrip("/")
        self._http = httpx.Client(base_url=self.origin, timeout=TIMEOUT, transport=transport,
                                  headers={"accept": "application/json", "user-agent": "WinAuto-notebook"})

    def close(self):
        self._http.close()

    def _call(self, method: str, path: str, *, token: str | None = None, body: dict | None = None, params=None) -> dict:
        headers = {"authorization": f"Bearer {token}"} if token else {}
        try:
            res = self._http.request(method, path, headers=headers, json=body, params=params)
        except httpx.HTTPError as e:
            raise ApiError(0, "network", f"连不上 VisuHive：{type(e).__name__}") from e
        try:
            data = res.json()
        except ValueError:
            data = {}
        if res.status_code == 200 and data.get("ok"):
            return data
        code = str(data.get("code") or f"http-{res.status_code}")
        message = str(data.get("message") or f"VisuHive 回了 {res.status_code}")
        if res.status_code == 409 and code == "conflict":
            raise Conflict(409, code, message, data)
        raise ApiError(res.status_code, code, message, data)

    # ---------------------------------------------------------------- 账号

    def login(self, name, password, *, device_id, device_name, request_id) -> dict:
        return self._call("POST", "/api/account/notebook/login", body={
            "name": name, "password": password, "deviceId": device_id, "deviceName": device_name, "requestId": request_id})

    def recover(self, recovery_token, *, device_id, request_id) -> dict:
        return self._call("POST", "/api/account/notebook/recover", body={
            "recoveryToken": recovery_token, "deviceId": device_id, "requestId": request_id})

    def logout(self, access_token) -> dict:
        return self._call("POST", "/api/account/notebook/logout", token=access_token, body={})

    def data_key(self, access_token) -> dict:
        return self._call("POST", "/api/account/notebook/data-key", token=access_token, body={})

    # ---------------------------------------------------------------- 保险箱

    def items(self, access_token, if_head: int | None = None) -> dict:
        params = {"ifHead": str(if_head)} if if_head is not None else None
        return self._call("GET", "/api/vault/items", token=access_token, params=params)

    def item(self, access_token, key) -> dict:
        """一条的现状：{"version", "deleted", "data"}。没有这一条是版本 0、data 为 None；删了的是墓碑的版本、data 为 None。"""
        try:
            item = self._call("GET", f"/api/vault/items/{quote(key, safe='')}", token=access_token)["item"]
            return {"version": int(item["version"]), "deleted": False, "data": item["data"]}
        except ApiError as e:
            if e.status == 404 and e.code == "no-item":
                current = e.body.get("current") or {}
                return {"version": int(current.get("version") or 0), "deleted": bool(current.get("deleted")), "data": None}
            raise

    def put(self, access_token, key, base_version: int, data: str) -> dict:
        return self._call("PUT", f"/api/vault/items/{quote(key, safe='')}", token=access_token,
                          body={"baseVersion": base_version, "data": data})["item"]

    def versions(self, access_token, key) -> list:
        """这一条留着的历史版本（新的在前）：[{version, size, updatedAt, deleted, writer:{kind,loginId,name}|None}]。"""
        return self._call("GET", f"/api/vault/items/{quote(key, safe='')}/versions", token=access_token).get("versions") or []

    def version(self, access_token, key, version: int) -> dict:
        """某一版：{key, version, updatedAt, deleted, writer, data|None}。被裁掉了（只留最近 50 版）抛 404 no-version。"""
        return self._call("GET", f"/api/vault/items/{quote(key, safe='')}/versions/{int(version)}", token=access_token)["item"]

    def delete(self, access_token, key) -> dict | None:
        try:
            return self._call("DELETE", f"/api/vault/items/{quote(key, safe='')}", token=access_token)["item"]
        except ApiError as e:
            if e.status == 404:
                return None
            raise
