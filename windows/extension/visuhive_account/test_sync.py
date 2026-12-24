"""同步引擎：两台「电脑」共用一个内存里的假保险箱，看它们怎么对上、撞上了怎么办。"""
import copy
import tempfile
import unittest
from pathlib import Path

import vh_client as client
from vh_sync import SyncEngine


class FakeVault:
    def __init__(self):
        self.items = {}      # (账号, 键) → {"version", "deleted", "payload"}
        self.heads = {}
        self.calls = []
        self.before_store = None   # 测试用：store 之前插一手（模拟别的设备刚好写了）

    def remote(self, account="acc_a"):
        return FakeRemote(self, account)


class FakeRemote:
    def __init__(self, vault, account_id):
        self.vault, self.account_id = vault, account_id

    def _bump(self):
        self.vault.heads[self.account_id] = self.vault.heads.get(self.account_id, 0) + 1

    def listing(self, if_head):
        self.vault.calls.append(("listing", if_head))
        head = self.vault.heads.get(self.account_id, 0)
        if if_head is not None and if_head == head:
            return False, head, None
        metas = {k: {"version": v["version"], "deleted": v["deleted"]}
                 for (acc, k), v in self.vault.items.items() if acc == self.account_id}
        return True, head, metas

    def fetch(self, key):
        self.vault.calls.append(("fetch", key))
        row = self.vault.items.get((self.account_id, key))
        if not row:
            return 0, False, None
        return row["version"], row["deleted"], None if row["deleted"] else copy.deepcopy(row["payload"])

    def store(self, key, base_version, payload):
        self.vault.calls.append(("store", key))
        if self.vault.before_store:
            hook, self.vault.before_store = self.vault.before_store, None
            hook()
        row = self.vault.items.get((self.account_id, key))
        current = row["version"] if row else 0
        if current != base_version:
            raise client.Conflict(409, "conflict", "", {"current": {"version": current}})
        self._bump()
        self.vault.items[(self.account_id, key)] = {"version": current + 1, "deleted": False, "payload": copy.deepcopy(payload)}
        return current + 1

    def remove(self, key):
        self.vault.calls.append(("remove", key))
        row = self.vault.items.get((self.account_id, key))
        if row and not row["deleted"]:
            self._bump()
            self.vault.items[(self.account_id, key)] = {"version": row["version"] + 1, "deleted": True, "payload": None}


class Box:
    """一条内容。mergeable 的按键合并（像清单、Agent 记忆）；不然撞上时把本机那份记成冲突副本（像表格、文档）。"""

    def __init__(self, value, order=10, mergeable=False):
        self.value = value
        self.order = order
        self.mergeable = mergeable
        self.copies = []
        self.deleted_here = False

    def export(self):
        return copy.deepcopy(self.value)

    def apply(self, payload):
        self.value = copy.deepcopy(payload)

    def resolve(self, local, remote):
        if self.mergeable:
            return {**remote, **local}
        self.copies.append(local)
        return remote

    def is_empty(self, payload):
        return not payload

    def on_remote_deleted(self):
        self.deleted_here = True
        return True


class Machine:
    def __init__(self, vault, tmp, name, account="acc_a"):
        self.vault = vault
        self.account = account
        self.signed_in = True
        self.engine = SyncEngine(Path(tmp) / f"{name}.json", remote_factory=self._remote, log=lambda *a: None)

    def _remote(self):
        return self.vault.remote(self.account) if self.signed_in else None

    def sync(self):
        ok = self.engine.sync_now()
        assert ok, self.engine.status
        return ok


class SyncTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.vault = FakeVault()
        self.a = Machine(self.vault, self.tmp.name, "a")
        self.b = Machine(self.vault, self.tmp.name, "b")

    def tearDown(self):
        self.tmp.cleanup()

    def test_first_machine_uploads_and_a_fresh_one_takes_it_without_conflict(self):
        a_doc = Box({"text": "第一台的笔记"})
        self.a.engine.register("doc", a_doc)
        self.a.sync()
        b_doc = Box({})            # 新装的机器：空的
        self.b.engine.register("doc", b_doc)
        self.b.sync()
        self.assertEqual(b_doc.value, {"text": "第一台的笔记"})
        self.assertEqual(b_doc.copies, [])

    def test_edit_on_one_machine_reaches_the_other(self):
        a_doc, b_doc = Box({"text": "v1"}), Box({})
        self.a.engine.register("doc", a_doc); self.a.sync()
        self.b.engine.register("doc", b_doc); self.b.sync()
        a_doc.value = {"text": "v2"}
        self.a.sync()
        self.b.sync()
        self.assertEqual(b_doc.value, {"text": "v2"})
        # 再同步一轮两边都不动
        self.a.sync(); self.b.sync()
        self.assertEqual(self.vault.items[("acc_a", "doc")]["version"], 2)

    def test_both_edited_keeps_a_conflict_copy_instead_of_overwriting(self):
        a_doc, b_doc = Box({"text": "v1"}), Box({})
        self.a.engine.register("doc", a_doc); self.a.sync()
        self.b.engine.register("doc", b_doc); self.b.sync()
        a_doc.value = {"text": "A 改的"}
        b_doc.value = {"text": "B 改的"}
        self.a.sync()
        self.b.sync()
        self.assertEqual(b_doc.value, {"text": "A 改的"})
        self.assertEqual(b_doc.copies, [{"text": "B 改的"}])

    def test_mergeable_items_merge_both_edits(self):
        a_m, b_m = Box({"x": 1}, order=0, mergeable=True), Box({}, order=0, mergeable=True)
        self.a.engine.register("m", a_m); self.a.sync()
        self.b.engine.register("m", b_m); self.b.sync()
        a_m.value = {"x": 1, "from_a": 1}
        b_m.value = {"x": 1, "from_b": 1}
        self.a.sync(); self.b.sync(); self.a.sync()
        self.assertEqual(a_m.value, {"x": 1, "from_a": 1, "from_b": 1})
        self.assertEqual(b_m.value, a_m.value)

    def test_conflict_at_the_moment_of_writing_is_merged_not_lost(self):
        a_m, b_m = Box({"x": 1}, mergeable=True), Box({}, mergeable=True)
        self.a.engine.register("m", a_m); self.a.sync()
        self.b.engine.register("m", b_m); self.b.sync()
        b_m.value = {"x": 1, "from_b": 1}
        # B 刚要写，A 抢先写了一版
        def a_writes():
            row = self.vault.items[("acc_a", "m")]
            self.vault.items[("acc_a", "m")] = {"version": row["version"] + 1, "deleted": False, "payload": {"x": 1, "from_a": 1}}
            self.vault.heads["acc_a"] += 1
        self.vault.before_store = a_writes
        self.b.sync()
        self.assertEqual(self.vault.items[("acc_a", "m")]["payload"], {"x": 1, "from_a": 1, "from_b": 1})

    def test_unchanged_head_costs_one_cheap_listing(self):
        doc = Box({"text": "v1"})
        self.a.engine.register("doc", doc); self.a.sync()
        self.a.sync()   # 第一轮之后 head 记下了
        self.vault.calls.clear()
        self.a.sync()
        self.assertEqual(self.vault.calls, [("listing", self.vault.heads["acc_a"])])

    def test_local_delete_removes_remote_copy_and_the_other_machine_drops_it(self):
        a_doc, b_doc = Box({"text": "v1"}), Box({})
        self.a.engine.register("doc", a_doc); self.a.sync()
        self.b.engine.register("doc", b_doc); self.b.sync()
        self.a.engine.unregister("doc", delete_remote=True)
        self.a.sync()
        self.assertTrue(self.vault.items[("acc_a", "doc")]["deleted"])
        self.b.sync()
        self.assertTrue(b_doc.deleted_here)
        self.assertNotIn("doc", self.b.engine.state["items"])

    def test_state_survives_restart_so_nothing_is_pushed_again(self):
        doc = Box({"text": "v1"})
        self.a.engine.register("doc", doc); self.a.sync()
        restarted = Machine(self.vault, self.tmp.name, "a")
        restarted.engine.register("doc", Box({"text": "v1"}))
        self.vault.calls.clear()
        restarted.sync()
        self.assertFalse([c for c in self.vault.calls if c[0] == "store"])

    def test_offline_edits_are_pushed_after_restart(self):
        doc = Box({"text": "v1"})
        self.a.engine.register("doc", doc); self.a.sync()
        restarted = Machine(self.vault, self.tmp.name, "a")
        restarted.engine.register("doc", Box({"text": "关机前改的"}))
        restarted.sync()
        self.assertEqual(self.vault.items[("acc_a", "doc")]["payload"], {"text": "关机前改的"})

    def test_switching_account_starts_over(self):
        doc = Box({"text": "v1"})
        self.a.engine.register("doc", doc); self.a.sync()
        self.a.account = "acc_b"
        self.a.sync()
        self.assertEqual(self.vault.items[("acc_b", "doc")]["payload"], {"text": "v1"})
        self.assertEqual(self.a.engine.state["account"], "acc_b")

    def test_unreadable_remote_copy_is_overwritten_with_local(self):
        doc = Box({"text": "本机"})
        self.vault.items[("acc_a", "doc")] = {"version": 3, "deleted": True, "payload": None}
        self.vault.heads["acc_a"] = 3
        doc.on_remote_deleted = lambda: False
        self.a.engine.register("doc", doc)
        self.a.sync()
        self.assertEqual(self.vault.items[("acc_a", "doc")], {"version": 4, "deleted": False, "payload": {"text": "本机"}})

    def test_empty_new_item_waits_until_it_has_content(self):
        doc = Box({})
        self.a.engine.register("doc", doc)
        self.a.sync()
        self.assertNotIn(("acc_a", "doc"), self.vault.items)
        doc.value = {"text": "有内容了"}
        self.a.sync()
        self.assertEqual(self.vault.items[("acc_a", "doc")]["payload"], {"text": "有内容了"})

    def test_signed_out_does_nothing(self):
        self.a.signed_in = False
        self.a.engine.register("doc", Box({"text": "v1"}))
        self.assertTrue(self.a.engine.sync_now())
        self.assertEqual(self.vault.calls, [])

    def test_order_lets_the_manifest_register_new_items_in_the_same_round(self):
        a_doc = Box({"text": "A 新建的"})
        self.a.engine.register("doc_new", a_doc); self.a.sync()
        registered = []

        class Manifest(Box):
            def apply(inner, payload):
                super().apply(payload)
                # 清单里多了一篇文档：本机建出来并登记
                if "doc_new" not in registered:
                    registered.append("doc_new")
                    self.b.engine.register("doc_new", self.b_doc)

        self.b_doc = Box({})
        a_manifest = Box({"items": ["doc_new"]}, order=0, mergeable=True)
        self.a.engine.register("manifest", a_manifest); self.a.sync()
        b_manifest = Manifest({}, order=0, mergeable=True)
        self.b.engine.register("manifest", b_manifest)
        self.b.sync()
        self.assertEqual(self.b_doc.value, {"text": "A 新建的"})



class ReloadTests(unittest.TestCase):
    """运行中更新只重挂 visuhive_account：记事本、Agent 记忆没重挂、不会再登记，新引擎要接着同步它们。"""

    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.vault = FakeVault()
        self.path = Path(self.tmp.name) / "a.json"
        self.shared = {}   # main.py 里放在 registry.process_state("visuhive_account.sync")

    def engine(self):
        return SyncEngine(self.path, remote_factory=lambda: self.vault.remote(), log=lambda *a: None, shared=self.shared)

    def test_new_engine_keeps_registrations_of_extensions_that_were_not_reloaded(self):
        old = self.engine()
        doc = Box({"text": "v1"})
        old.register("doc", doc, owner="table")
        self.assertTrue(old.sync_now())
        old.stop()
        new = self.engine()   # 重新 import main.py 建的新引擎
        self.assertIs(new.registered()["doc"], doc)
        doc.value = {"text": "v2"}
        self.assertTrue(new.sync_now())
        self.assertEqual(self.vault.items[("acc_a", "doc")]["payload"], {"text": "v2"})
        self.assertEqual(self.vault.items[("acc_a", "doc")]["version"], 2, "接着上次的对账记录，不当成新的一条")

    def test_reloaded_owner_replaces_its_adapters(self):
        engine = self.engine()
        engine.register("doc", Box({"text": "old"}), owner="table")
        engine.register("memory", Box({"m": 1}), owner="agent_memory")
        self.assertTrue(engine.sync_now())
        # 记事本被卸下：撤掉它的适配器（对账记录留着），重新挂上后再登记同一个键
        engine.drop_owner("table")
        self.assertEqual(set(engine.registered()), {"memory"})
        self.assertIn("doc", engine.state["items"])
        fresh = Box({"text": "old"})
        engine.register("doc", fresh, owner="table")
        self.assertIs(engine.registered()["doc"], fresh)
        self.assertTrue(engine.sync_now())
        self.assertEqual(self.vault.items[("acc_a", "doc")]["version"], 1, "内容没变就不重传")

    def test_stop_waits_for_the_worker_thread(self):
        engine = self.engine()
        engine.start()
        thread = engine._thread
        self.assertTrue(thread.is_alive())
        self.assertTrue(engine.stop(timeout=5))
        self.assertFalse(thread.is_alive())


if __name__ == "__main__":
    unittest.main()
