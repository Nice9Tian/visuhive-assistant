"""同步引擎眼里的保险箱：按键读写「内容」（dict），加密、解密、换访问凭证都在这一层做掉。

引擎（vh_sync.py）只认下面四个方法，测试里换成内存里的假保险箱。
"""
from __future__ import annotations

import vh_crypto as crypto
from vh_client import ApiError, Conflict
from vh_session import SignedOut


class VaultRemote:
    def __init__(self, session, api, log=print):
        self.session = session
        self.api = api
        self.log = log
        self.account_id = session.account["id"]

    def writer_info(self) -> dict:
        out = {"kind": "notebook"}
        login_id = getattr(self.session, "login_id", None)
        device_name = getattr(self.session, "device_name", None)
        if isinstance(login_id, str) and login_id.strip():
            out["loginId"] = login_id.strip()
        if isinstance(device_name, str) and device_name.strip():
            out["name"] = device_name.strip()
        return out

    def _call(self, fn, *args):
        """带上访问凭证调一次；保险箱说凭证不认（别处刚退出、刚过期），换一组再试一次。"""
        try:
            return fn(self.session.access(), *args)
        except ApiError as e:
            if e.status != 401:
                raise
            self.session.invalidate_access()
            try:
                return fn(self.session.access(), *args)
            except ApiError as again:
                if again.status == 401:
                    raise SignedOut(again.message) from again
                raise

    def listing(self, if_head: int | None):
        """(有没有变化, head, {键: {"version", "deleted"}})。没变化时第三项是 None。"""
        data = self._call(self.api.items, if_head)
        if not data.get("changed", True):
            return False, int(data["head"]), None
        metas = {m["key"]: {"version": int(m["version"]), "deleted": bool(m["deleted"])} for m in data.get("items", [])}
        return True, int(data["head"]), metas

    def fetch(self, key):
        """(版本, 是不是墓碑, 内容)。没有、删了、解不开的内容都是 None（版本照实给，覆盖时要用）。"""
        item = self._call(self.api.item, key)
        if item["data"] is None:
            return item["version"], item["deleted"], None
        return item["version"], False, self._open(key, item["data"])

    def _open(self, key, data):
        account_id, key_id, data_key = self.session.data_key()
        try:
            return crypto.unseal(data, data_key=data_key, key_id=key_id, account_id=account_id, item_key=key)
        except crypto.KeyMismatch:
            # 服务器上的钥匙可能换过：重取一次，还对不上就当这一条读不了
            if self.session.refresh_key() != key_id:
                return self._open(key, data)
            self.log(f"[visuhive] {key}：是用别的钥匙加密的，读不了，会用本机的内容覆盖")
        except crypto.Corrupt as e:
            self.log(f"[visuhive] {key}：解不开（{e}），会用本机的内容覆盖")
        return None

    def store(self, key, base_version: int, payload) -> int:
        """写新版本，回新的版本号。版本对不上抛 Conflict。"""
        account_id, key_id, data_key = self.session.data_key()
        data = crypto.seal(payload, data_key=data_key, key_id=key_id, account_id=account_id, item_key=key)
        return int(self._call(self.api.put, key, base_version, data)["version"])

    def remove(self, key):
        self._call(self.api.delete, key)

    # ---------------------------------------------------------------- 历史版本（不是同步引擎用的，界面看历史、恢复用）

    def versions(self, key) -> list:
        return self._call(self.api.versions, key)

    def version(self, key, version: int):
        """(那一版的元信息, 解开的内容)。删除记录的内容是 None；解不开抛 crypto.Corrupt / KeyMismatch。"""
        item = self._call(self.api.version, key, int(version))
        if item.get("data") is None:
            return item, None
        account_id, key_id, data_key = self.session.data_key()
        try:
            payload = crypto.unseal(item["data"], data_key=data_key, key_id=key_id, account_id=account_id, item_key=key)
        except crypto.KeyMismatch:
            # 服务器上的钥匙可能换过：重取一次再试；还对不上就照实抛出去
            if self.session.refresh_key() == key_id:
                raise
            account_id, key_id, data_key = self.session.data_key()
            payload = crypto.unseal(item["data"], data_key=data_key, key_id=key_id, account_id=account_id, item_key=key)
        return item, payload


__all__ = ["VaultRemote", "Conflict"]
