"""保险箱里每一条的加密。格式和 VisuHive 仓库 docs/vault.md「客户端怎么加密」一致，改了要两边一起改。

    data = {"v":1,"alg":"A256GCM","kid":<钥匙编号>,"z":1,"iv":<12 字节>,"ct":<密文加 16 字节校验>}

明文是这一条内容的 JSON（UTF-8），z=1 时先 zlib 压缩；AES-256-GCM 的附加数据是
`winauto-vault/v1|<账号编号>|<键>`，密文挪到别的账号或别的键底下解不开。
"""
from __future__ import annotations

import base64
import hashlib
import json
import os
import zlib

from cryptography.exceptions import InvalidTag
from cryptography.hazmat.primitives.ciphers.aead import AESGCM


class KeyMismatch(Exception):
    """密文是用另一把钥匙加密的（服务器换过主钥匙、或是别的账号的东西）。"""


class Corrupt(Exception):
    """密文解不开或格式不对。"""


def _b64(raw: bytes) -> str:
    return base64.urlsafe_b64encode(raw).rstrip(b"=").decode("ascii")


def _unb64(text: str) -> bytes:
    return base64.urlsafe_b64decode(text + "=" * (-len(text) % 4))


def canonical(payload) -> bytes:
    return json.dumps(payload, ensure_ascii=False, sort_keys=True, separators=(",", ":")).encode("utf-8")


def digest(payload) -> str:
    """内容的指纹：两边内容一样指纹就一样（键的顺序不影响）。"""
    return hashlib.sha256(canonical(payload)).hexdigest()


def _aad(account_id: str, item_key: str) -> bytes:
    return f"winauto-vault/v1|{account_id}|{item_key}".encode("utf-8")


def seal(payload, *, data_key: bytes, key_id: str, account_id: str, item_key: str) -> str:
    iv = os.urandom(12)
    body = zlib.compress(canonical(payload), 6)
    ct = AESGCM(data_key).encrypt(iv, body, _aad(account_id, item_key))
    return json.dumps({"v": 1, "alg": "A256GCM", "kid": key_id, "z": 1, "iv": _b64(iv), "ct": _b64(ct)},
                      separators=(",", ":"))


def unseal(data: str, *, data_key: bytes, key_id: str, account_id: str, item_key: str):
    try:
        env = json.loads(data)
        if not isinstance(env, dict) or env.get("v") != 1 or env.get("alg") != "A256GCM":
            raise Corrupt("不认识的格式")
        if env.get("kid") != key_id:
            raise KeyMismatch(str(env.get("kid")))
        body = AESGCM(data_key).decrypt(_unb64(env["iv"]), _unb64(env["ct"]), _aad(account_id, item_key))
        if env.get("z"):
            body = zlib.decompress(body)
        return json.loads(body.decode("utf-8"))
    except (KeyMismatch, Corrupt):
        raise
    except (InvalidTag, ValueError, KeyError, TypeError, zlib.error) as e:
        raise Corrupt(type(e).__name__) from e
