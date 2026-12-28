"""历史版本：保险箱的 versions 接口（httpx 假传输层）、解密、谁写的、预览、恢复到某一版。不出网。"""
import base64
import json
import os
import tempfile
import unittest
from pathlib import Path
from urllib.parse import unquote

import httpx

import vh_client as client
import vh_crypto as crypto
import vh_history as history
from test_sync import Box, FakeVault
from vh_remote import VaultRemote
from vh_sync import SyncEngine

KEY_BYTES = os.urandom(32)
KEY = base64.urlsafe_b64encode(KEY_BYTES).rstrip(b"=").decode()


class BoardHistoryTests(unittest.TestCase):
    def test_source_metadata_across_checkpoint_delta_merge(self):
        key = "assistant_shareboard_cloud-main"
        ledger = history.create_empty_ledger(key, "doc")
        prefix = "same\n" * 200
        for v in range(1, 23):
            agent = "../bad" if v == 1 else "cloud-main"
            ledger = history.append_commit_to_ledger(
                ledger, version=v, payload={"text": prefix + str(v)},
                writer={"kind": "dreamer", "agentId": agent},
                source_ref={"agentId": agent, "runId": "run_1", "messageId": "bad\n", "extra": "drop"})
        ledger = history.merge_ledgers(ledger, history.normalize_ledger(ledger, key, "doc"))
        commits = ledger["commits"]
        self.assertEqual(commits[0]["writer"], {"kind": "dreamer"})
        self.assertNotIn("sourceRef", commits[0])
        self.assertEqual(commits[20]["mode"], "checkpoint")
        self.assertEqual(commits[21]["mode"], "delta")
        self.assertEqual(commits[21]["sourceRef"], {"agentId": "cloud-main", "runId": "run_1"})
        self.assertEqual(history.reconstruct_version(ledger, 22)[1]["text"], prefix + "22")


class FakeSession:
    """VaultRemote 只用到这几样。"""

    def __init__(self):
        self.account = {"id": "acc_a", "name": "alice"}
        self.login_id = "login_here"
        self.refreshed = 0

    def access(self):
        return "access_1"

    def invalidate_access(self):
        pass

    def data_key(self):
        return "acc_a", "dk_1", KEY_BYTES

    def refresh_key(self):
        self.refreshed += 1
        return "dk_1"


def sealed(payload, key="doc_1"):
    return crypto.seal(payload, data_key=KEY_BYTES, key_id="dk_1", account_id="acc_a", item_key=key)


class FakeVaultHttp:
    """保险箱的历史接口：/api/vault/items/<key>/versions 和 /versions/<n>。"""

    def __init__(self):
        self.calls = []
        self.versions = {
            "doc_1": [
                {"version": 1, "size": 10, "updatedAt": 1_764_550_000_000, "deleted": False,
                 "writer": {"kind": "notebook", "loginId": "login_here", "name": "WinAuto · PC"},
                 "data": sealed({"text": "# 第一版\n内容"})},
                {"version": 2, "size": 11, "updatedAt": 1_764_560_000_000, "deleted": False,
                 "writer": {"kind": "notebook", "loginId": "login_other", "name": "WinAuto · LAPTOP"},
                 "data": sealed({"text": "第二版"})},
                {"version": 3, "size": 12, "updatedAt": 1_764_570_000_000, "deleted": False,
                 "writer": {"kind": "mcp", "loginId": "login_mcp", "name": "Gemini"}, "data": sealed({"text": "第三版"})},
                {"version": 4, "size": 0, "updatedAt": 1_764_580_000_000, "deleted": True, "writer": None, "data": None},
            ],
            "sheet/a b": [
                {"version": 7, "size": 5, "updatedAt": 1_764_550_000_000, "deleted": False, "writer": None,
                 "data": sealed({"cols": ["时间", "项|目"], "rows": [["09:00", "开会\n讨论"], ["10:00"]]}, key="sheet/a b")},
            ],
        }

    def handler(self, request: httpx.Request):
        self.calls.append((request.method, request.url.raw_path.decode(), request.headers.get("authorization")))
        ok = lambda data: httpx.Response(200, json={"ok": True, **data})
        # /api/vault/items/<key>/versions[/<n>]；键是转义过的（可能带 /），按原样的路径切再解开
        parts = [unquote(p) for p in request.url.raw_path.decode().split("?")[0].split("/")]
        key = parts[4]
        rows = self.versions.get(key)
        if rows is None:
            return ok({"versions": []}) if len(parts) == 6 else httpx.Response(404, json={"ok": False, "code": "no-version", "message": "no-version"})
        if len(parts) == 6:
            return ok({"versions": [{k: v for k, v in r.items() if k != "data"} for r in reversed(rows)]})
        hit = next((r for r in rows if r["version"] == int(parts[6])), None)
        if hit is None:
            return httpx.Response(404, json={"ok": False, "code": "no-version", "message": "no-version"})
        return ok({"item": {"key": key, **hit}})


class HistoryClientTests(unittest.TestCase):
    def setUp(self):
        self.server = FakeVaultHttp()
        self.api = client.Api("https://vh.test", transport=httpx.MockTransport(self.server.handler))
        self.remote = VaultRemote(FakeSession(), self.api, log=lambda *a: None)

    def test_versions_endpoint_and_key_quoting(self):
        self.assertEqual([v["version"] for v in self.api.versions("t", "doc_1")], [4, 3, 2, 1])
        self.assertEqual(self.server.calls[-1], ("GET", "/api/vault/items/doc_1/versions", "Bearer t"))
        self.api.version("t", "sheet/a b", 7)
        self.assertEqual(self.server.calls[-1][1], "/api/vault/items/sheet%2Fa%20b/versions/7")

    def test_listing_labels_writers_and_sorts_newest_first(self):
        result = history.listing(self.remote, "doc_1", "login_here")
        self.assertEqual([v["version"] for v in result["versions"]], [4, 3, 2, 1])
        who = {v["version"]: v["who"] for v in result["versions"]}
        self.assertEqual(who, {1: "这台电脑", 2: "WinAuto · LAPTOP", 3: "在线 MCP · Gemini", 4: "没有记录"})
        self.assertTrue(result["versions"][0]["deleted"])
        self.assertRegex(result["versions"][-1]["time"], r"^\d{4}-\d{2}-\d{2} \d{2}:\d{2}$")
        self.assertNotIn("data", result["versions"][0])

    def test_preview_decrypts_doc_and_table(self):
        doc = history.preview(self.remote, "doc_1", 1, "login_here")
        self.assertEqual((doc["kind"], doc["text"], doc["who"], doc["version"]), ("doc", "# 第一版\n内容", "这台电脑", 1))
        sheet = history.preview(self.remote, "sheet/a b", 7)
        self.assertEqual(sheet["kind"], "table")
        self.assertEqual(sheet["cols"], ["时间", "项|目"])
        self.assertEqual(sheet["rows"], [["09:00", "开会\n讨论"], ["10:00"]])
        self.assertEqual(sheet["markdown"].splitlines(), ["| 时间 | 项\\|目 |", "| --- | --- |", "| 09:00 | 开会<br>讨论 |", "| 10:00 |  |"])
        tomb = history.preview(self.remote, "doc_1", 4)
        self.assertEqual(tomb["kind"], "deleted")

    def test_missing_version_and_undecryptable_data_are_user_errors(self):
        with self.assertRaisesRegex(history.HistoryError, "第 99 版已经不在了"):
            history.preview(self.remote, "doc_1", 99)
        self.server.versions["doc_1"][0]["data"] = sealed({"text": "x"}, key="other-key")   # 换了键：附加数据对不上
        with self.assertRaisesRegex(history.HistoryError, "解不开"):
            history.preview(self.remote, "doc_1", 1)

    def test_offline_is_reported(self):
        def down(request):
            raise httpx.ConnectError("down")
        remote = VaultRemote(FakeSession(), client.Api("https://vh.test", transport=httpx.MockTransport(down)))
        with self.assertRaisesRegex(history.HistoryError, "连不上"):
            history.listing(remote, "doc_1")

    def test_writer_label_variants(self):
        self.assertEqual(history.writer_label({"kind": "mcp", "name": ""}), "在线 MCP")
        self.assertEqual(history.writer_label({"kind": "notebook", "loginId": "x", "name": ""}, "y"), "另一台设备")
        self.assertEqual(history.writer_label({"kind": "notebook", "loginId": "x", "name": "WinAuto · PC"}, None), "WinAuto · PC")
        self.assertEqual(history.writer_label(None), "没有记录")


class HistoryRestoreTests(unittest.TestCase):
    """恢复：经登记的适配器放回本机、标脏，同步引擎把它当新的一版写回保险箱。"""

    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.vault = FakeVault()
        self.engine = SyncEngine(Path(self.tmp.name) / "state.json", remote_factory=lambda: self.vault.remote("acc_a"),
                                 log=lambda *a: None, debounce=0)
        self.doc = Box({"text": "现在的内容"})
        self.engine.register("doc_1", self.doc)
        self.assertTrue(self.engine.sync_now())
        self.server = FakeVaultHttp()
        self.history_remote = VaultRemote(FakeSession(), client.Api("https://vh.test", transport=httpx.MockTransport(self.server.handler)))
        self.dirty = []
        mark = self.engine.mark_dirty
        self.engine.mark_dirty = lambda key=None: (self.dirty.append(key), mark(key))

    def tearDown(self):
        self.tmp.cleanup()

    def test_restore_applies_old_version_and_engine_writes_it_as_new(self):
        before = self.vault.items[("acc_a", "doc_1")]["version"]
        result = history.restore(self.history_remote, self.engine, "doc_1", 2)
        self.assertEqual(result["version"], 2)
        self.assertEqual(self.doc.value, {"text": "第二版"})
        self.assertEqual(self.dirty, ["doc_1"])
        self.assertTrue(self.engine.sync_now())
        row = self.vault.items[("acc_a", "doc_1")]
        self.assertEqual(row["payload"], {"text": "第二版"})
        self.assertEqual(row["version"], before + 1, "恢复是写一版新的，不改历史")
        self.assertEqual(self.doc.copies, [], "不出冲突副本")

    def test_restore_pulls_newer_remote_first_so_no_conflict_copy(self):
        # 另一台刚写过一版，本机还没拉：恢复前先同步一轮，不会把恢复的内容当成冲突
        self.vault.items[("acc_a", "doc_1")] = {"version": 9, "deleted": False, "payload": {"text": "另一台刚写的"}}
        self.vault.heads["acc_a"] = self.vault.heads.get("acc_a", 0) + 1
        history.restore(self.history_remote, self.engine, "doc_1", 3)
        self.assertTrue(self.engine.sync_now())
        self.assertEqual(self.vault.items[("acc_a", "doc_1")], {"version": 10, "deleted": False, "payload": {"text": "第三版"}})
        self.assertEqual(self.doc.copies, [])

    def test_restore_refuses_tombstone_unregistered_and_failed_sync(self):
        with self.assertRaisesRegex(history.HistoryError, "删除记录"):
            history.restore(self.history_remote, self.engine, "doc_1", 4)
        with self.assertRaisesRegex(history.HistoryError, "没有在同步"):
            history.restore(self.history_remote, self.engine, "sheet/a b", 7)
        class Down:
            account_id = "acc_a"

            def listing(self, if_head):
                raise client.ApiError(0, "network", "连不上 VisuHive")

        self.engine.remote_factory = Down
        with self.assertRaisesRegex(history.HistoryError, "先同步一轮没成功"):
            history.restore(self.history_remote, self.engine, "doc_1", 2)
        self.assertEqual(self.doc.value, {"text": "现在的内容"}, "没同步上就不动本机")


class MainCommandTests(unittest.TestCase):
    """main.py 的三个命令：没登录时拒绝。"""

    def test_commands_refuse_when_signed_out(self):
        import sys
        backend = Path(__file__).resolve().parents[2] / "backend"
        if str(backend) not in sys.path:
            sys.path.insert(0, str(backend))
        with tempfile.TemporaryDirectory() as tmp:
            old = os.environ.get("WINAUTO_DATA_DIR")
            os.environ["WINAUTO_DATA_DIR"] = tmp
            try:
                import importlib.util
                spec = importlib.util.spec_from_file_location("vh_main_under_test", Path(__file__).with_name("main.py"))
                main = importlib.util.module_from_spec(spec)
                spec.loader.exec_module(main)
                from registry import UserError
                self.assertFalse(main.session.signed_in)
                for call in (lambda: main.visuhive_versions("doc_1"), lambda: main.visuhive_version("doc_1", 1),
                             lambda: main.visuhive_restore("doc_1", 1)):
                    with self.assertRaisesRegex(UserError, "还没有登录"):
                        call()
            finally:
                if old is None:
                    os.environ.pop("WINAUTO_DATA_DIR", None)
                else:
                    os.environ["WINAUTO_DATA_DIR"] = old


if __name__ == "__main__":
    unittest.main()



class Pruned50VaultHttp:
    """模拟真实 Vault：支持 GET/PUT items 以及严格只留最近 50 版的 /versions 和 /versions/<n>。"""

    MAX_VERSIONS = 50

    def __init__(self):
        self.head = 0
        self.items = {}      # key -> {"version", "deleted", "data", "updatedAt", "writer"}
        self.versions = {}   # key -> list of last 50 {"version", "size", "updatedAt", "deleted", "writer", "data"}

    def handler(self, request: httpx.Request):
        ok = lambda data: httpx.Response(200, json={"ok": True, **data})
        path = request.url.raw_path.decode().split("?")[0]
        if path == "/api/vault/items" and request.method == "GET":
            metas = [{"key": k, "version": v["version"], "deleted": v["deleted"]} for k, v in self.items.items()]
            return ok({"changed": True, "head": self.head, "items": metas})

        parts = [unquote(p) for p in path.split("/")]
        if len(parts) == 5 and parts[:4] == ["", "api", "vault", "items"]:
            key = parts[4]
            cur = self.items.get(key)
            if request.method == "GET":
                if not cur or cur["deleted"]:
                    return httpx.Response(404, json={"ok": False, "code": "no-item", "current": cur})
                return ok({"item": {"key": key, **cur}})
            if request.method == "PUT":
                body = json.loads(request.content.decode("utf-8"))
                base_ver = int(body["baseVersion"])
                cur_ver = cur["version"] if cur else 0
                if cur_ver != base_ver:
                    return httpx.Response(409, json={"ok": False, "code": "conflict", "current": {"version": cur_ver}})
                nxt = cur_ver + 1
                self.head += 1
                row = {
                    "version": nxt,
                    "size": len(body["data"]),
                    "updatedAt": 1_764_550_000_000 + nxt * 60_000,
                    "deleted": False,
                    "writer": {"kind": "notebook", "loginId": "login_here", "name": "WinAuto · PC"},
                    "data": body["data"],
                }
                self.items[key] = row
                hist = self.versions.setdefault(key, [])
                hist.append(row)
                if len(hist) > self.MAX_VERSIONS:
                    del hist[:-self.MAX_VERSIONS]
                return ok({"item": {"key": key, "version": nxt, "updatedAt": row["updatedAt"]}})

        if len(parts) in (6, 7) and parts[:4] == ["", "api", "vault", "items"] and parts[5] == "versions":
            key = parts[4]
            rows = self.versions.get(key, [])
            if len(parts) == 6:
                return ok({"versions": [{k: v for k, v in r.items() if k != "data"} for r in reversed(rows)]})
            ver = int(parts[6])
            hit = next((r for r in rows if r["version"] == ver), None)
            if hit is None:
                return httpx.Response(404, json={"ok": False, "code": "no-version", "message": "no-version"})
            return ok({"item": {"key": key, **hit}})

        return httpx.Response(404, json={"ok": False, "code": "not-found"})


class HistoryOver50RegressionTests(unittest.TestCase):
    """桌面端连续同步写入 65 版突破 Vault 50 版裁剪后，vh_history.listing/preview/restore 仍 100% 无损还原。"""

    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.server = Pruned50VaultHttp()
        self.api = client.Api("https://vh.test", transport=httpx.MockTransport(self.server.handler))
        self.session = FakeSession()
        self.session.device_name = "WinAuto · PC"
        self.remote = VaultRemote(self.session, self.api, log=lambda *a: None)
        self.engine = SyncEngine(
            Path(self.tmp.name) / "sync.json",
            remote_factory=lambda: self.remote,
            log=lambda *a: None,
            debounce=0,
        )

    def test_65_consecutive_doc_writes_survive_50_version_vault_pruning(self):
        doc = Box({"text": "# 桌面文档\n固定头\n步进=1\n固定尾"})
        self.engine.register("doc_long", doc)
        expected = {}
        for v in range(1, 66):
            text = f"# 桌面文档\n固定头\n步进={v}\n固定尾"
            doc.value = {"text": text}
            self.assertTrue(self.engine.sync_now(), self.engine.status)
            expected[v] = text

        # 确认 Vault 严格裁掉了前 15 版（v1..v15 直接调 remote.version 必报 404）
        self.assertEqual(len(self.server.versions["doc_long"]), 50)
        self.assertEqual(self.server.versions["doc_long"][0]["version"], 16)
        with self.assertRaises(client.ApiError) as ctx:
            self.remote.version("doc_long", 1)
        self.assertEqual(ctx.exception.status, 404)

        # listing 融合 hist_doc_long，返回全部 65 版且附带变更摘要
        listed = history.listing(self.remote, "doc_long", "login_here")
        self.assertEqual(len(listed["versions"]), 65)
        self.assertEqual(listed["versions"][0]["version"], 65)
        self.assertEqual(listed["versions"][-1]["version"], 1)
        self.assertIn("新建文档", listed["versions"][-1]["summary"])
        self.assertIn("局部修改", listed["versions"][0]["summary"])

        # preview 可 100% 逐字无损还原已被 Vault 裁掉的 v1、v15、v21
        for v in (1, 15, 21, 65):
            prev = history.preview(self.remote, "doc_long", v, "login_here")
            self.assertEqual(prev["kind"], "doc")
            self.assertEqual(prev["text"], expected[v])

        # restore 可无损恢复 v1 并作为新版本 v66 写回（含「回滚至第 1 版」摘要）
        res = history.restore(self.remote, self.engine, "doc_long", 1)
        self.assertEqual(res["version"], 1)
        self.assertEqual(doc.value, {"text": expected[1]})
        self.assertTrue(self.engine.sync_now(), self.engine.status)
        self.assertEqual(self.server.items["doc_long"]["version"], 66)
        listed_after = history.listing(self.remote, "doc_long", "login_here")
        self.assertEqual(listed_after["versions"][0]["version"], 66)
        self.assertEqual(listed_after["versions"][0]["summary"], "回滚至第 1 版")

    def test_65_consecutive_table_writes_survive_50_version_vault_pruning(self):
        tbl = Box({"cols": ["状态", "任务", "备注"], "rows": [["待办", "任务A", "初始"]]})
        self.engine.register("plan_long", tbl)
        expected = {}
        for v in range(1, 66):
            payload = {"cols": ["状态", "任务", "备注"], "rows": [["待办", "任务A", f"备注-{v}"]]}
            tbl.value = payload
            self.assertTrue(self.engine.sync_now(), self.engine.status)
            expected[v] = payload

        self.assertEqual(len(self.server.versions["plan_long"]), 50)
        for v in (1, 15, 21):
            prev = history.preview(self.remote, "plan_long", v, "login_here")
            self.assertEqual(prev["kind"], "table")
            self.assertEqual(prev["cols"], expected[v]["cols"])
            self.assertEqual(prev["rows"], expected[v]["rows"])
