"""VisuHive 账号：AI 记事本登录 VisuHive 账号后，表格、文档、Agent 记忆在本机加密，存一份到 VisuHive 的保险箱，
几台电脑据此对上（Issue #7，替换原来的 Google 表格同步）。没登录就只存在本机。

- 登录、凭证、数据钥匙：vh_session.py；接口：vh_client.py；加密：vh_crypto.py；同步：vh_sync.py；保险箱的读写：vh_remote.py。
- 服务器那一侧（账号服务的 /notebook/… 和保险箱 /api/vault/…）在 VisuHive 仓库，说明在它的 docs/vault.md。
- 加密钥匙是服务器给每个账号的随机码，凭登录取，不由密码派生：忘了密码、重设之后数据照样打得开（用户 2026-11-21 定）。

别的扩展这样接（没登录时照样能调，只是不传）：

    sync = extensions.module("visuhive_account").sync
    sync.register(key, adapter, owner="<扩展 id>")  # 适配器的样子见 vh_sync.py 文件头；owner 卸下时撤掉它的登记
    sync.mark_dirty(key)                      # 本机改了
    sync.unregister(key, delete_remote=True)  # 本机删了

历史版本（vh_history.py）：visuhive_versions(key) 列出保险箱里这一条留着的各版、visuhive_version(key, version) 看某一版、
visuhive_restore(key, version) 恢复到某一版（经登记的适配器放回本机、标脏，由同步引擎写成新的一版）。都要先登录。

推给页面的事件：visuhive_account（登录状态和同步状态，内容同 visuhive_status()）。
"""
from __future__ import annotations

import configparser
import os
import socket
from pathlib import Path

import events
import registry
from paths import user_file
from registry import UserError, on_extension_unload, on_shutdown, on_startup

import vh_client as client
import vh_history as history
from vh_remote import VaultRemote
from vh_session import DpapiStore, Session, SignedOut
from vh_sync import SyncEngine

HERE = Path(__file__).resolve().parent


def server_origin() -> str:
    """服务器地址：WINAUTO_VISUHIVE_ORIGIN > VISUHIVE_ORIGIN > 用户 config.ini 的 [VisuHive] origin > extension.ini 的缺省。"""
    for var in ("WINAUTO_VISUHIVE_ORIGIN", "VISUHIVE_ORIGIN"):
        env = os.environ.get(var, "").strip()
        if env:
            return env
    for path, section in ((user_file("config.ini"), "VisuHive"), (HERE / "extension.ini", "visuhive")):
        cfg = configparser.ConfigParser(interpolation=None)
        try:
            cfg.read(path, encoding="utf-8")
        except (OSError, configparser.Error):
            continue
        value = cfg.get(section, "origin", fallback="").strip()
        if value:
            return value
    raise RuntimeError("extension.ini 里缺 [visuhive] origin")


api = client.Api(server_origin())
session = Session(api, DpapiStore(user_file("keys", "visuhive.bin")),
                  device_name=f"WinAuto · {socket.gethostname()}")


def _remote():
    return VaultRemote(session, api) if session.signed_in else None


def status() -> dict:
    return {"signedIn": session.signed_in, "account": session.account, "origin": api.origin,
            "reason": session.reason, "sync": dict(sync.status)}


def _emit(_sync_status=None):
    events.emit("visuhive_account", status())


# 登记表放在进程级状态里：运行中更新只重挂本扩展时，记事本、Agent 记忆没重挂、不会再登记一遍，
# 新引擎拿同一份登记表接着同步（不然跨设备同步要等重启才恢复）
sync = SyncEngine(user_file("visuhive-sync.json"), remote_factory=_remote, on_status=_emit,
                  shared=registry.process_state("visuhive_account.sync"))


@on_extension_unload
def _drop_adapters(ext_id):
    """登记过适配器的扩展被卸下：撤掉它的适配器（旧模块的对象），它重新挂上后在启动钩子里再登记。"""
    sync.drop_owner(ext_id)


# ---------------------------------------------------------------- 界面命令

def visuhive_status():
    return status()


def visuhive_login(name="", password=""):
    try:
        session.login(name, password)
    except client.ApiError as e:
        if e.status == 0:
            raise UserError(f"连不上 VisuHive（{api.origin}），检查一下网络") from e
        raise UserError(e.message) from e
    sync.kick()
    _emit()
    return status()


def visuhive_logout():
    """退出：服务器上作废这个登录，本机删掉凭证和钥匙。记事本的内容不动，之后只存本机。"""
    session.logout()
    sync.clear_status()
    _emit()
    return status()


def visuhive_sync():
    """立即同步一轮（界面上的「立即同步」）。"""
    if not session.signed_in:
        raise UserError("还没有登录 VisuHive 账号")
    if not sync.sync_now():
        raise UserError(f"同步没成功：{sync.status['error']}")
    return status()


# ---------------------------------------------------------------- 历史版本

def _history_remote():
    if not session.signed_in:
        raise UserError("还没有登录 VisuHive 账号：登录以后才有历史版本")
    return VaultRemote(session, api)


def _history(fn, *args):
    try:
        return fn(_history_remote(), *args)
    except history.HistoryError as e:
        raise UserError(str(e)) from e
    except SignedOut as e:
        _emit()
        raise UserError(str(e) or "登录已经失效，请重新登录") from e


def visuhive_versions(key=""):
    """一项（记事本清单里的表或文档的 id）在 VisuHive 上留着的各版，新的在前；每版带时间和谁改的。"""
    return _history(lambda remote, k: history.listing(remote, k, session.login_id), _key(key))


def visuhive_version(key="", version=0):
    """某一版的内容（解密后），给界面预览：文档给 text，表格给 cols / rows / markdown。"""
    return _history(lambda remote, k, v: history.preview(remote, k, v, session.login_id), _key(key), version)


def visuhive_restore(key="", version=0):
    """恢复到某一版：放回本机，再由同步引擎当新的一版写回 VisuHive。"""
    return _history(lambda remote, k, v: history.restore(remote, sync, k, v), _key(key), version)


def _key(key):
    key = str(key or "").strip()
    if not key:
        raise UserError("缺少要看历史的那一项")
    return key


@on_startup
def start_sync():
    sync.start()
    if session.signed_in:
        sync.kick()


@on_shutdown
def stop_sync():
    sync.stop()


__all__ = ["sync", "session", "status", "SignedOut"]
