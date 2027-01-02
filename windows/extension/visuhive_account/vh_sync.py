"""同步引擎：把本机登记过的每一条（记事本清单、每张表、每篇文档、Agent 记忆）和保险箱对上。

别的扩展登记一个「适配器」，引擎只通过它读写本机内容：

    order: int                         处理顺序，小的先（清单要在表和文档之前，新表才登记得上）
    export() -> dict                   本机现在的内容
    apply(payload)                     用这份内容替换本机的
    resolve(local, remote) -> dict     两边都改了：回合并后的内容（能合并的就合并；
                                       合并不了的由适配器自己把本机那份另存成冲突副本，回 remote）
    is_empty(payload) -> bool          本机这份算不算空的（新装的机器第一次同步，空的直接让位，不出冲突副本）
    on_remote_deleted() -> bool        保险箱里这一条被删了：适配器自己在本机删掉就回 True；回 False 引擎把本机的传回去

判断谁改过靠两样东西，存在 visuhive-sync.json：
    version  上次对上时保险箱里的版本号
    digest   上次对上时内容的指纹
本机内容的指纹和 digest 不一样 → 本机改过；保险箱的版本比 version 大 → 别的设备改过。
两边都改了才找适配器 resolve，所以不会因为一边改了就把另一边的盖掉。

轮询：每分钟问一次保险箱的 head（账号的写入计数），没变就什么都不做；本机一改，1.5 秒后同步。
"""
from __future__ import annotations

import json
import os
import threading
import time
import traceback

import vh_history
from vh_client import Conflict
from vh_crypto import digest

DEBOUNCE = 1.5
POLL = 60.0
RETRY_MAX = 300.0
PUSH_TRIES = 4
STOP_WAIT = 10.0   # stop() 等同步线程退出的上限（秒）


class SyncEngine:
    def __init__(self, state_path, *, remote_factory, on_status=lambda status: None, log=print,
                 debounce=DEBOUNCE, poll=POLL, clock=time.time, shared=None):
        self.state_path = state_path
        self.remote_factory = remote_factory   # 没登录回 None
        self.on_status = on_status
        self.log = log
        self.debounce = debounce
        self.poll = poll
        self.clock = clock
        # 登记表（键 → 适配器、键 → 登记者）和保护它的锁。shared 是调用方给的 dict（main.py 放在进程级状态里），
        # 运行中更新只重挂本扩展时新引擎拿同一份接着用：适配器属于记事本、Agent 记忆，它们没重挂，登记照样有效
        shared = {} if shared is None else shared
        self._adapters: dict = shared.setdefault("adapters", {})
        self._owners: dict = shared.setdefault("owners", {})
        self._reg_lock = shared.setdefault("lock", threading.RLock())
        self._pending_summaries: dict[str, str] = shared.setdefault("pending_summaries", {})
        self._run_lock = threading.Lock()      # 同一时刻只跑一轮
        self._wake = threading.Event()
        self._due = None                       # 下一轮最晚什么时候跑（clock 的时间）
        self._stop = False
        self._thread = None
        self._fails = 0
        self.status = {"state": "idle", "error": "", "lastSyncAt": None}
        self.state = self._read_state()

    # ---------------------------------------------------------------- 登记

    def register(self, key, adapter, owner=None):
        """登记一条。同一个键再登记就替换旧的适配器。owner 是登记它的扩展 id，那个扩展卸下时 drop_owner 撤掉它的登记。"""
        with self._reg_lock:
            self._adapters[key] = adapter
            self._owners[key] = owner
        # 启动时一下子登记很多条：攒半秒一起跑
        self._schedule(self.clock() + 0.5)

    def unregister(self, key, delete_remote=False):
        """不再同步这一条。delete_remote：本机删掉了它，保险箱里那份也要删（别的设备靠清单知道它删了）。"""
        with self._reg_lock:
            self._adapters.pop(key, None)
            self._owners.pop(key, None)
            self.state["items"].pop(key, None)
            if delete_remote and key not in self.state["deletes"]:
                self.state["deletes"].append(key)
            self._write_state()
        if delete_remote:
            self.mark_dirty(key)

    def drop_owner(self, owner):
        """登记者被卸下（运行中更新、扩展被删）：撤掉它登记的适配器（旧模块的对象不能再调）。
        和 unregister 不同，对账记录留着：它重新挂上后再登记同一个键，接着上次的版本对，不当成新的一条。"""
        with self._reg_lock:
            for key in [k for k, o in self._owners.items() if o == owner]:
                self._adapters.pop(key, None)
                self._owners.pop(key, None)

    def registered(self):
        with self._reg_lock:
            return dict(self._adapters)

    def set_next_summary(self, key: str, summary: str):
        """为下一次推送设置显式变更摘要（如恢复历史版本时写入「回滚至第 V 版」）。"""
        clean = vh_history.sanitize_summary(summary)
        if not clean:
            return
        with self._reg_lock:
            self._pending_summaries[key] = clean

    def _consume_next_summary(self, key: str) -> str:
        with self._reg_lock:
            return self._pending_summaries.pop(key, "")

    # ---------------------------------------------------------------- 什么时候跑

    def mark_dirty(self, key=None):
        """本机改了：等一会儿（连续改只跑一次）再同步。"""
        self._schedule(self.clock() + self.debounce)

    def kick(self):
        self._schedule(self.clock())

    def _schedule(self, at):
        with self._reg_lock:
            if self._due is None or at < self._due:
                self._due = at
        self._wake.set()

    def start(self):
        if self._thread and self._thread.is_alive():
            return
        self._stop = False
        self._thread = threading.Thread(target=self._loop, name="visuhive-sync", daemon=True)
        self._thread.start()

    def stop(self, timeout=STOP_WAIT):
        """停下同步线程并等它退出（正在跑的一轮跑完）。等不到返回 False（运行中更新时新引擎会读写同一份对账记录）。"""
        self._stop = True
        self._wake.set()
        thread = self._thread
        if thread is not None and thread is not threading.current_thread():
            thread.join(timeout)
            if thread.is_alive():
                self.log(f"[visuhive] 同步线程 {timeout} 秒内没停下")
                return False
        return True

    def _loop(self):
        while not self._stop:
            with self._reg_lock:
                if self._due is None:
                    self._due = self.clock() + self.poll
                wait = self._due - self.clock()
            if wait > 0:
                self._wake.wait(wait)
                self._wake.clear()
                continue
            with self._reg_lock:
                self._due = None
            ok = self.sync_now()
            if not ok:
                # 失败了退避：30 秒、1 分钟、2 分钟……最多 5 分钟
                self._schedule(self.clock() + min(RETRY_MAX, 30.0 * 2 ** min(self._fails - 1, 4)))

    # ---------------------------------------------------------------- 一轮

    def sync_now(self) -> bool:
        """跑一轮，回是否成功。没登录算成功（什么都不用做）。"""
        with self._run_lock:
            remote = self.remote_factory()
            if remote is None:
                self._set_status("idle", "")
                return True
            self._set_status("syncing", "")
            try:
                self._cycle(remote)
            except Exception as e:  # noqa: BLE001 一轮出错不能让线程死掉，下一轮再来
                self._fails += 1
                offline = getattr(e, "offline", False) or type(e).__name__ == "SignedOut"
                message = getattr(e, "message", None) or str(e) or type(e).__name__
                if not offline:
                    traceback.print_exc()
                self._set_status("offline" if offline else "error", message)
                return False
            self._fails = 0
            self.status["lastSyncAt"] = time.strftime("%Y-%m-%dT%H:%M:%S")
            self._set_status("idle", "")
            return True

    def _cycle(self, remote):
        with self._reg_lock:
            if self.state.get("account") != remote.account_id:
                # 换了账号：上一个账号的对账记录全部作废
                self.state = {"account": remote.account_id, "head": None, "items": {}, "deletes": []}
                self._write_state()
        self._flush_deletes(remote)
        changed, head, metas = remote.listing(self.state.get("head"))
        done = set()
        while True:
            with self._reg_lock:
                pending = sorted(((a.order, k) for k, a in self._adapters.items() if k not in done))
            if not pending:
                break
            key = pending[0][1]
            done.add(key)
            with self._reg_lock:
                adapter = self._adapters.get(key)
            if adapter is not None:
                self._sync_key(remote, key, adapter, changed, metas)
        with self._reg_lock:
            # head 只记这一轮开始时看到的：这一轮里自己写进去的不算，别的设备在这中间写的下一轮才看得到
            self.state["head"] = head
            self._write_state()

    def _flush_deletes(self, remote):
        with self._reg_lock:
            keys = list(self.state["deletes"])
        for key in keys:
            remote.remove(key)
            with self._reg_lock:
                if key in self.state["deletes"]:
                    self.state["deletes"].remove(key)
                self._write_state()

    def _sync_key(self, remote, key, adapter, changed, metas):
        known = self.state["items"].get(key)
        local = adapter.export()
        local_digest = digest(local)
        if known is None:
            # 本机从没和保险箱对过这一条：直接问它在不在
            version, deleted, remote_payload = remote.fetch(key)
            if remote_payload is None:
                if deleted and adapter.on_remote_deleted():
                    return self._forget(key)
                if not deleted and adapter.is_empty(local):
                    # 空的不用传：别的机器从清单就知道它在。等它有了内容再传，免得刚建好的空表抢在内容前面占了版本
                    return None
                return self._push(remote, key, adapter, local, version)
            return self._settle(remote, key, adapter, local, known, version, remote_payload)
        if not changed:
            if local_digest != known["digest"]:
                self._push(remote, key, adapter, local, known["version"])
            return
        meta = (metas or {}).get(key)
        if meta is None:
            # 保险箱里根本没有它了（服务器换过库）：本机的传上去
            return self._push(remote, key, adapter, local, 0)
        if meta["version"] == known["version"]:
            if local_digest != known["digest"]:
                self._push(remote, key, adapter, local, known["version"])
            return
        if meta["deleted"]:
            if local_digest == known["digest"] and adapter.on_remote_deleted():
                return self._forget(key)
            return self._push(remote, key, adapter, local, meta["version"])
        version, deleted, remote_payload = remote.fetch(key)
        if remote_payload is None:
            return self._push(remote, key, adapter, local, version)
        self._settle(remote, key, adapter, local, known, version, remote_payload)

    def _settle(self, remote, key, adapter, local, known, version, remote_payload):
        """保险箱里有一份（版本 version）和本机的可能不一样：决定留哪份、要不要传回去。"""
        remote_digest = digest(remote_payload)
        if remote_digest == digest(local):
            return self._remember(key, version, remote_digest)
        local_changed = known is None or digest(local) != known["digest"]
        if not local_changed or (known is None and adapter.is_empty(local)):
            adapter.apply(remote_payload)
            return self._remember(key, version, digest(adapter.export()))
        merged = adapter.resolve(local, remote_payload)
        if digest(merged) != digest(local):
            adapter.apply(merged)
        after = adapter.export()
        if digest(after) == remote_digest:
            return self._remember(key, version, remote_digest)
        self._push(remote, key, adapter, after, version, prev_payload=remote_payload)

    def _push(self, remote, key, adapter, payload, base_version, prev_payload=None):
        pending_summary = self._consume_next_summary(key)
        for _ in range(PUSH_TRIES):
            try:
                version = remote.store(key, base_version, payload)
                try:
                    vh_history.record_write(
                        remote,
                        key=key,
                        new_version=version,
                        payload=payload,
                        prev_version=base_version,
                        prev_payload=prev_payload,
                        summary=pending_summary,
                    )
                except Exception:  # noqa: BLE001 历史账本写入失败绝不阻断主条目同步
                    pass
                return self._remember(key, version, digest(payload))
            except Conflict:
                # 传的这一刻别的设备刚写过：拿它的那份回来，再合一次
                version, deleted, remote_payload = remote.fetch(key)
                if remote_payload is None:
                    base_version = version
                    prev_payload = None
                    continue
                remote_digest = digest(remote_payload)
                if remote_digest == digest(payload):
                    return self._remember(key, version, remote_digest)
                merged = adapter.resolve(payload, remote_payload)
                if digest(merged) != digest(payload):
                    adapter.apply(merged)
                payload = adapter.export()
                if digest(payload) == remote_digest:
                    return self._remember(key, version, remote_digest)
                base_version = version
                prev_payload = remote_payload
        raise RuntimeError(f"{key}：连着几次都和别的设备撞上，下一轮再试")

    def _remember(self, key, version, item_digest):
        with self._reg_lock:
            adapter = self._adapters.get(key)
            if key in self._adapters:
                self.state["items"][key] = {"version": int(version), "digest": item_digest}
            self._write_state()
        if adapter is not None and hasattr(adapter, "on_version"):
            try:
                adapter.on_version(int(version))
            except Exception:  # noqa: BLE001
                traceback.print_exc()

    def _forget(self, key):
        with self._reg_lock:
            self.state["items"].pop(key, None)
            self._write_state()

    # ---------------------------------------------------------------- 状态

    def clear_status(self):
        """退出登录后：不再显示上一轮的同步中、出错。对账记录留着，同一个账号再登录时接着用。"""
        self._set_status("idle", "")

    def _set_status(self, state, error):
        self.status = dict(self.status, state=state, error=error)
        try:
            self.on_status(dict(self.status))
        except Exception:  # noqa: BLE001
            traceback.print_exc()

    def _read_state(self):
        try:
            data = json.loads(self.state_path.read_text(encoding="utf-8"))
            if isinstance(data.get("items"), dict) and isinstance(data.get("deletes"), list):
                return {"account": data.get("account"), "head": data.get("head"), "items": data["items"], "deletes": data["deletes"]}
        except (OSError, ValueError, AttributeError):
            pass
        return {"account": None, "head": None, "items": {}, "deletes": []}

    def _write_state(self):
        tmp = self.state_path.with_suffix(".tmp")
        tmp.write_text(json.dumps(self.state, ensure_ascii=False, indent=1), encoding="utf-8")
        os.replace(tmp, self.state_path)
