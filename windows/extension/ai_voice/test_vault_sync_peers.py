"""Wave 2 · P8 端到端单测与安全对抗测试：
覆盖 `win-desktop` 直连 Vault 零明文加密同步、四路本地路线保留与 `<cross_cli_sync>`、
UTC `Z` 时间戳、`#29` `toolCalls` / `#26` `fileSummaries`、`vh_history.py` `hist_assistant_shareboard_win-desktop`、
远端修改触发 `<shareboard_external_changes>` 与 `sysctx`、409 CAS 按消息 ID 无损归并、
远端/本机 `secret: true` 与 `compactSnapshotMsgId` 触发 CLI 会话重置及磁盘缓存物理擦除、
以及本地 MCP `peers_list / peer_board_read / visuhive_assistant_history` 经 `access_control.authorize()`
放行与「先脱敏投影、后关键词匹配」防布尔盲搜断言。

跑法：
  PYTHONPATH=backend:extension/visuhive_account:extension/ai_voice:extension/mcp \
    "$WINAUTO_PYTHON" -m unittest discover -s extension/ai_voice -p "test_vault_sync_peers.py"
"""
from __future__ import annotations

import base64, copy, json, os, sys, tempfile, threading, time, types, unittest
from pathlib import Path
from unittest.mock import patch
from urllib.parse import parse_qs, unquote, urlsplit
import httpx

ROOT = Path(__file__).resolve().parents[2]
for extra_dir in (ROOT / "backend", ROOT / "extension" / "visuhive_account", ROOT / "extension" / "ai_voice", ROOT / "extension" / "mcp"):
    if str(extra_dir) not in sys.path:
        sys.path.insert(0, str(extra_dir))

import access_control, agent, ai_client, assistant_peers, assistant_sync, attachments, cli_cache, events, extensions, registry, vh_client, vh_crypto, vh_history
from vh_remote import VaultRemote
from vh_sync import SyncEngine


class MockEncryptedVaultServer:
    """模拟真实 VisuHive `/api/vault/items` HTTP 服务端：仅存密文字符串，强制校验 baseVersion CAS 与版本号递增。"""

    def __init__(self, *, account_id: str = "acc_p8", key_id: str = "dk_p8"):
        self.account_id = account_id
        self.key_id = key_id
        self.data_key = os.urandom(32)
        self.head = 0
        self.items: dict[str, dict] = {}       # key -> {"version", "deleted", "data", "updatedAt", "writer"}
        self.versions: dict[str, list] = {}    # key -> [snapshot_entry, ...]
        self.requests: list[tuple[str, str]] = []
        self.before_put_hooks: dict[str, list] = {}

    def seal(self, key: str, payload: dict) -> str:
        return vh_crypto.seal(payload, data_key=self.data_key, key_id=self.key_id, account_id=self.account_id, item_key=key)

    def unseal(self, key: str, ciphertext: str) -> dict:
        return vh_crypto.unseal(ciphertext, data_key=self.data_key, key_id=self.key_id, account_id=self.account_id, item_key=key)

    def read_plain(self, key: str) -> tuple[int, dict | None]:
        row = self.items.get(key)
        if not row or row["deleted"] or row["data"] is None:
            return (row["version"] if row else 0), None
        return row["version"], self.unseal(key, row["data"])

    def seed_plain(self, key: str, payload: dict, *, writer: dict | None = None) -> int:
        cur = self.items.get(key)
        next_ver = (cur["version"] if cur else 0) + 1
        self.head += 1
        now_ms = int(time.time() * 1000)
        ciphertext = self.seal(key, payload)
        entry = {
            "version": next_ver, "deleted": False, "data": ciphertext, "size": len(ciphertext),
            "updatedAt": now_ms, "writer": writer or {"kind": "web", "name": "AI Desk Mobile"},
        }
        self.items[key] = entry
        self.versions.setdefault(key, []).append(copy.deepcopy(entry))
        return next_ver

    def add_before_put_once(self, key: str, fn) -> None:
        self.before_put_hooks.setdefault(key, []).append(fn)

    def handler(self, request: httpx.Request) -> httpx.Response:
        raw_url = request.url.raw_path.decode("utf-8")
        split = urlsplit(raw_url)
        path = split.path
        qs = parse_qs(split.query)
        self.requests.append((request.method, path))

        auth = request.headers.get("authorization") or ""
        if auth != "Bearer tok_p8_valid":
            return httpx.Response(401, json={"ok": False, "code": "unauthorized", "message": "invalid token"})

        if request.method == "GET" and path == "/api/vault/items":
            if_head_vals = qs.get("ifHead")
            if if_head_vals and str(self.head) == if_head_vals[0]:
                return httpx.Response(200, json={"ok": True, "changed": False, "head": self.head})
            listing = [
                {"key": k, "version": row["version"], "deleted": row["deleted"], "updatedAt": row["updatedAt"]}
                for k, row in sorted(self.items.items())
            ]
            return httpx.Response(200, json={"ok": True, "changed": True, "head": self.head, "items": listing})

        parts = [unquote(p) for p in path.split("/")]
        # ['', 'api', 'vault', 'items', '<key>', ...]
        if len(parts) == 5 and parts[1:4] == ["api", "vault", "items"]:
            key = parts[4]
            if request.method == "GET":
                row = self.items.get(key)
                if row is None or row["deleted"]:
                    cur = {"version": row["version"], "deleted": True} if row else {"version": 0, "deleted": False}
                    return httpx.Response(404, json={"ok": False, "code": "no-item", "message": "not found", "current": cur})
                return httpx.Response(200, json={"ok": True, "item": {"key": key, **row}})

            if request.method == "PUT":
                hooks = self.before_put_hooks.get(key)
                if hooks:
                    hook = hooks.pop(0)
                    hook()
                body = json.loads(request.content.decode("utf-8"))
                base_ver = int(body.get("baseVersion", -1))
                ciphertext = body.get("data")
                assert isinstance(ciphertext, str), "服务端只能接收客户端加密后的密文字符串"
                cipher_env = json.loads(ciphertext)
                assert cipher_env.get("v") == 1 and cipher_env.get("alg") == "A256GCM" and "ct" in cipher_env, "必须是 AES-256-GCM 密文信封"
                row = self.items.get(key)
                cur_ver = row["version"] if row else 0
                if base_ver != cur_ver:
                    return httpx.Response(409, json={
                        "ok": False, "code": "conflict", "message": f"expected {cur_ver}, got {base_ver}",
                        "current": {"version": cur_ver, "deleted": bool(row and row["deleted"])},
                    })
                next_ver = cur_ver + 1
                self.head += 1
                now_ms = int(time.time() * 1000)
                entry = {
                    "version": next_ver, "deleted": False, "data": ciphertext, "size": len(ciphertext),
                    "updatedAt": now_ms, "writer": {"kind": "notebook", "loginId": "login_win_pc", "name": "WinAuto · Desktop"},
                }
                self.items[key] = entry
                self.versions.setdefault(key, []).append(copy.deepcopy(entry))
                return httpx.Response(200, json={"ok": True, "item": {"key": key, "version": next_ver, "updatedAt": now_ms}})

            if request.method == "DELETE":
                row = self.items.get(key)
                if row is None or row["deleted"]:
                    return httpx.Response(404, json={"ok": False, "code": "no-item", "message": "not found"})
                next_ver = row["version"] + 1
                self.head += 1
                now_ms = int(time.time() * 1000)
                entry = {"version": next_ver, "deleted": True, "data": None, "size": 0, "updatedAt": now_ms, "writer": None}
                self.items[key] = entry
                self.versions.setdefault(key, []).append(copy.deepcopy(entry))
                return httpx.Response(200, json={"ok": True, "item": {"key": key, "version": next_ver}})

        if len(parts) in (6, 7) and parts[1:4] == ["api", "vault", "items"] and parts[5] == "versions":
            key = parts[4]
            rows = self.versions.get(key) or []
            if len(parts) == 6:
                metas = [{k: v for k, v in r.items() if k != "data"} for r in reversed(rows)]
                return httpx.Response(200, json={"ok": True, "versions": metas})
            ver = int(parts[6])
            hit = next((r for r in rows if r["version"] == ver), None)
            if hit is None:
                return httpx.Response(404, json={"ok": False, "code": "no-version", "message": "no-version"})
            return httpx.Response(200, json={"ok": True, "item": {"key": key, **hit}})

        return httpx.Response(404, json={"ok": False, "code": "not-found", "message": path})


class FakeAccountSession:
    def __init__(self, server: MockEncryptedVaultServer, *, signed_in: bool = True):
        self.server = server
        self.signed_in = signed_in
        self.account = {"id": server.account_id, "name": "vihe_user"}
        self.login_id = "login_win_pc"
        self.device_name = "WinAuto · Desktop"

    def access(self) -> str:
        if not self.signed_in:
            from vh_session import SignedOut
            raise SignedOut("没有登录")
        return "tok_p8_valid"

    def invalidate_access(self) -> None:
        pass

    def data_key(self) -> tuple[str, str, bytes]:
        if not self.signed_in:
            from vh_session import SignedOut
            raise SignedOut("没有登录")
        return self.server.account_id, self.server.key_id, self.server.data_key

    def refresh_key(self) -> str:
        return self.server.key_id


def _reset_agent_state():
    agent._chats.clear()
    agent._fixed_configs.clear()
    agent._current = ""
    agent._busy = False
    agent._busy_chat = ""
    agent._stop = threading.Event()
    agent._closing = False
    agent._reply_thread = None
    agent._pending_wakes.clear()
    registry._process_state.pop(agent._WAKES, None)
    assistant_sync.reset_default_manager()
    cli_cache._default_ledger = None
    cli_cache._default_ledger_path = None


class WindowsVaultSyncAndPeersE2ETests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        extensions.mount([ROOT / "extension" / "mcp" / "extension.ini"])
        cls.mcp = extensions.module("mcp")

    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.data_dir = Path(self.tmp.name) / "winauto_appdata"
        self.fake_home = Path(self.tmp.name) / "user_home"
        self.data_dir.mkdir(parents=True, exist_ok=True)
        self.fake_home.mkdir(parents=True, exist_ok=True)

        self.env_patch = patch.dict(
            os.environ,
            {
                "WINAUTO_DATA_DIR": str(self.data_dir),
                "APPDATA": str(self.fake_home / "AppData" / "Roaming"),
                "LOCALAPPDATA": str(self.fake_home / "AppData" / "Local"),
            },
        )
        self.env_patch.start()
        self.addCleanup(self.env_patch.stop)
        os.environ.pop("WINAUTO_ASSISTANT_AGENT_ID", None)
        os.environ.pop("WINAUTO_ASSISTANT_DEVICE_SLUG", None)
        os.environ.pop("CLAUDE_CONFIG_DIR", None)
        os.environ.pop("CODEX_HOME", None)

        self.port_patch = patch.object(registry, "server_port", 19876)
        self.port_patch.start()
        self.addCleanup(self.port_patch.stop)

        _reset_agent_state()
        self.addCleanup(_reset_agent_state)

        self.vault_server = MockEncryptedVaultServer()
        self.api = vh_client.Api("https://vault.visuhive.test", transport=httpx.MockTransport(self.vault_server.handler))
        self.addCleanup(self.api.close)
        self.vh_session = FakeAccountSession(self.vault_server, signed_in=True)

        def remote_factory():
            return VaultRemote(self.vh_session, self.api, log=lambda *a: None) if self.vh_session.signed_in else None

        self.sync_engine = SyncEngine(
            self.data_dir / "visuhive-sync.json",
            remote_factory=remote_factory,
            log=lambda *a: None,
        )
        self.fake_vh_module = types.SimpleNamespace(api=self.api, session=self.vh_session, sync=self.sync_engine)
        orig_module = extensions.module

        def module_router(ext_id: str):
            if ext_id == "visuhive_account":
                return self.fake_vh_module
            if ext_id == "mcp":
                return self.mcp
            return orig_module(ext_id)

        self.ext_patch = patch.object(extensions, "module", side_effect=module_router)
        self.ext_patch.start()
        self.addCleanup(self.ext_patch.stop)

        self.ledger = cli_cache.CliCacheLedger(
            self.data_dir / "ai_voice" / "cli-cache-ledger.json", home=self.fake_home, env=os.environ)
        self.sync_mgr = assistant_sync.DesktopVaultSyncManager(
            state_dir=self.data_dir / "ai_voice", cache_ledger=self.ledger,
            remote_getter=remote_factory, sync_getter=lambda: self.sync_engine)
        agent.ensure_primary_sync_chat(self.sync_mgr)
        self.sync_mgr.register_with_sync_engine(self.sync_engine)

    def _wait_turn(self, timeout: float = 5.0) -> None:
        deadline = time.time() + timeout
        while time.time() < deadline:
            t = agent._reply_thread
            if (t is None or not t.is_alive()) and not agent._busy:
                return
            time.sleep(0.01)
        self.fail("等待桌面对话回合完结超时")

    def _seed_cli_file(self, rel_path: str, content: str = "sensitive-raw-cli-cache") -> Path:
        p = self.fake_home / rel_path
        p.parent.mkdir(parents=True, exist_ok=True)
        p.write_text(content, encoding="utf-8")
        return p

    # ---------------------------------------------------------------- 1. 置顶主会话、多设备后缀、临时会话隔离与未登录降级

    def test_pinned_primary_chat_local_isolation_device_slug_and_signed_out_degradation(self):
        # 1) 默认新建的临时对话不能把置顶主会话挤下去，且临时对话绝不上云
        agent.new_chat()
        temp_cid = agent.current_chat()
        self.assertNotEqual(temp_cid, "win-desktop")
        listed = agent.list_chats()
        self.assertEqual(listed["chats"][0]["id"], "win-desktop", "常驻同步主会话必须始终置顶在第一位")
        self.assertTrue(listed["chats"][0]["pinned"])
        self.assertTrue(listed["chats"][0]["fixed"])

        with self.assertRaisesRegex(registry.UserError, "固定助手对话不能删除"):
            agent.delete_chat("win-desktop")

        # 在纯本地临时会话中发消息，不应污染云端 Vault
        cfg_api = {**ai_client.DEFAULTS, "route": "api", "vendor": "openai", "baseUrl": "https://api.test", "apiKey": "k", "model": "gpt-4o"}

        def fake_api_local(messages, _sys, _tools, _exec, on_event, _stop, _model):
            on_event({"type": "text", "text": "纯本地临时回复_不上云"})
            messages.append({"role": "assistant", "content": [{"type": "text", "text": "纯本地临时回复_不上云"}]})

        with patch.object(agent.ai_client, "load", return_value=cfg_api), \
             patch.object(agent.ai_client, "run_agent", side_effect=fake_api_local), \
             patch.object(agent, "set_state"):
            agent.send("纯本地临时问题", chat=temp_cid)
            self._wait_turn()

        self.assertTrue(self.sync_engine.sync_now())
        _, remote_sess = self.vault_server.read_plain("assistant_session_win-desktop.json")
        self.assertIsNone(remote_sess, "纯本地临时会话绝不能上传到 win-desktop 云端会话")
        for item in self.vault_server.items.values():
            self.assertNotIn("纯本地临时回复_不上云", item["data"] or "")

        # 2) 未登录 VisuHive 时在 win-desktop 聊天：优雅纯本地运行，绝不报错阻塞
        self.vh_session.signed_in = False
        with patch.object(agent.ai_client, "load", return_value=cfg_api), \
             patch.object(agent.ai_client, "run_agent", side_effect=fake_api_local), \
             patch.object(agent, "set_state"):
            agent.open_chat("win-desktop")
            agent.send("离线未登录提问", chat="win-desktop")
            self._wait_turn()
        snap = self.sync_mgr.get_session_snapshot()
        self.assertEqual(len(snap["messages"]), 2)
        self.assertTrue(snap["messages"][0]["createdAt"].endswith("Z"))

        # 3) 多设备后缀配置：WINAUTO_ASSISTANT_DEVICE_SLUG -> win-desktop-<slug>
        with patch.dict(os.environ, {"WINAUTO_ASSISTANT_DEVICE_SLUG": "office-pc"}):
            aid, slug = assistant_sync.resolve_desktop_agent_config()
            self.assertEqual(aid, "win-desktop-office-pc")
            self.assertEqual(slug, "office-pc")

    # ---------------------------------------------------------------- 2. assistant_agents.json CAS 自注册与零明文校验

    def test_agents_registry_cas_self_registration_preserves_peers_on_409_conflict(self):
        # 预置云端 cloud-main 注册表
        self.vault_server.seed_plain("assistant_agents.json", {
            "version": 1, "defaultAgentId": "cloud-main", "updatedAt": "2027-01-02T01:00:00.000Z",
            "agents": [{"agentId": "cloud-main", "title": "云端主助手", "hostKind": "cloud",
                        "createdAt": "2027-01-01T00:00:00.000Z", "updatedAt": "2027-01-02T01:00:00.000Z"}],
        })

        # 模拟桌面首次写入 assistant_agents.json 时刚好另一台设备抢先写入引发 409 Conflict
        def concurrent_peer_write():
            _, cur = self.vault_server.read_plain("assistant_agents.json")
            cur["agents"].append({
                "agentId": "win-desktop-laptop", "title": "笔记本助手", "hostKind": "windows", "deviceSlug": "laptop",
                "createdAt": "2027-01-02T02:00:00.000Z", "updatedAt": "2027-01-02T02:00:00.000Z",
            })
            self.vault_server.seed_plain("assistant_agents.json", cur)

        self.vault_server.add_before_put_once("assistant_agents.json", concurrent_peer_write)
        self.assertTrue(self.sync_engine.sync_now())

        ver, reg = self.vault_server.read_plain("assistant_agents.json")
        self.assertEqual(ver, 3)
        self.assertEqual(reg["defaultAgentId"], "cloud-main", "不得篡改账号原有的 defaultAgentId")
        by_id = {a["agentId"]: a for a in reg["agents"]}
        self.assertEqual(set(by_id), {"cloud-main", "win-desktop-laptop", "win-desktop"})
        self.assertEqual(by_id["win-desktop"]["hostKind"], "windows")
        self.assertTrue(by_id["win-desktop"]["lastSeenAt"].endswith("Z"))

        # 验证服务端存储为零明文密文
        raw_cipher = self.vault_server.items["assistant_agents.json"]["data"]
        self.assertEqual(json.loads(raw_cipher)["alg"], "A256GCM")
        self.assertNotIn("win-desktop", raw_cipher)
        self.assertNotIn("云端主助手", raw_cipher)

    # ---------------------------------------------------------------- 3. UTC 时间戳、#29 toolCalls（<=30 不回灌）、#26 fileSummaries

    def test_utc_timestamps_toolcalls_cap_not_reinjected_and_filesummaries_mapping(self):
        # 验证历史无时区本地时间字符串自动转 UTC Z
        converted = assistant_sync.normalize_utc_iso("2026-09-17 20:12:56")
        self.assertRegex(converted, r"^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$")

        # 上传两份桌面附件：一份由模型显式输出 <file_summary>，一份靠已读文本兜底摘要
        att1 = attachments.upload("budget.txt", "text/plain", base64.b64encode("2027 Q1 研发预算 500 万".encode("utf-8")).decode("ascii"))
        att2 = attachments.upload("notes.md", "text/markdown", base64.b64encode("核心里程碑：周五上线桌面同步".encode("utf-8")).decode("ascii"))
        fid1 = f"file_win_{att1['id']}"

        captured_prompts: list[tuple[str, str]] = []

        def fake_claude_turn1(prompt, system, *, session="", on_event, **_kw):
            captured_prompts.append((system, prompt))
            # 发出 34 次本地工具调用（验证 #29 上限 30 条截断）
            for i in range(34):
                tname = f"local_tool_{i}"
                on_event({"type": "tool", "name": tname, "input": {"step": i, "secretProbe": f"TOOL_SECRET_TRACE_{i}"}})
                on_event({"type": "tool_result", "name": tname, "text": f"result_payload_{i}", "error": i == 2})
            on_event({"type": "text", "text": f'预算与里程碑均已核对完毕。\n<file_summary file_id="{fid1}">2027 Q1 研发预算总额为 500 万</file_summary>'})
            return "claude-sess-t1"

        cfg_claude = {**ai_client.DEFAULTS, "route": "claude", "claudeModel": "sonnet"}
        with patch.object(agent.ai_client, "load", return_value=cfg_claude), \
             patch.object(agent.cli_runner, "find", return_value=Path("claude.exe")), \
             patch.dict(agent.cli_runner.RUNNERS, {"claude": fake_claude_turn1}), \
             patch.object(agent, "set_state"):
            agent.send("帮我核对这两份附件", files=[att1["id"], att2["id"]], chat="win-desktop")
            self._wait_turn()

        self.assertTrue(self.sync_engine.sync_now())
        _, sdoc = self.vault_server.read_plain("assistant_session_win-desktop.json")
        self.assertIsNotNone(sdoc)
        self.assertTrue(sdoc["updatedAt"].endswith("Z"))
        u_msg, a_msg = sdoc["messages"]
        self.assertTrue(u_msg["createdAt"].endswith("Z"))
        self.assertTrue(a_msg["createdAt"].endswith("Z"))
        self.assertTrue(a_msg["completedAt"].endswith("Z"))

        # 正文中不得残留 <file_summary> 标签
        self.assertEqual(a_msg["content"], "预算与里程碑均已核对完毕。")
        self.assertEqual(agent._chats["win-desktop"]["log"][-1]["text"], "预算与里程碑均已核对完毕。")

        # #26 fileSummaries：同时包含显式标签摘要与已读文本附件兜底摘要
        fs_map = {item["fileId"]: item["summary"] for item in a_msg["fileSummaries"]}
        self.assertEqual(fs_map[fid1], "2027 Q1 研发预算总额为 500 万")
        self.assertIn("核心里程碑：周五上线桌面同步", fs_map[f"file_win_{att2['id']}"])

        # #29 toolCalls：最多 30 条，第 30 条为省略提示，第 3 条记录 status='error'
        self.assertEqual(len(a_msg["toolCalls"]), 30)
        self.assertEqual(a_msg["toolCalls"][2]["status"], "error")
        self.assertEqual(a_msg["toolCalls"][29]["name"], "…（已截断）")
        self.assertIn("共省略 5 条后续工具调用", a_msg["toolCalls"][29]["summary"])

        # 切换到另一条 CLI（codex 冷启动注入历史上下文），验证 #29 toolCalls 绝不回灌模型 Prompt，而 #26 fileSummaries 正常可见
        captured_prompts.clear()

        def fake_codex_turn2(prompt, system, *, session="", on_event, **_kw):
            captured_prompts.append((system, prompt))
            on_event({"type": "text", "text": "收到上下文"})
            return "codex-sess-t2"

        cfg_codex = {**ai_client.DEFAULTS, "route": "codex", "codexModel": "gpt-5-codex"}
        with patch.object(agent.ai_client, "load", return_value=cfg_codex), \
             patch.object(agent.cli_runner, "find", return_value=Path("codex.exe")), \
             patch.dict(agent.cli_runner.RUNNERS, {"codex": fake_codex_turn2}), \
             patch.object(agent, "set_state"):
            agent.send("继续", chat="win-desktop")
            self._wait_turn()

        sys_p, usr_p = captured_prompts[0]
        combined = sys_p + "\n" + usr_p
        self.assertIn("2027 Q1 研发预算总额为 500 万", combined)
        self.assertNotIn("TOOL_SECRET_TRACE_", combined, "#29 toolCalls 严禁回灌到模型 Prompt")
        self.assertNotIn("result_payload_", combined, "#29 toolCalls 严禁回灌到模型 Prompt")

    # ---------------------------------------------------------------- 4. ShareBoard + hist_* + <shareboard_external_changes> + sysctx

    def test_board_update_writes_vh_hist_and_remote_edit_injects_external_changes_on_warm_resume(self):
        seen_calls: list[dict] = []

        def fake_claude_v1(prompt, system, *, session="", on_event, **_kw):
            seen_calls.append({"session": session, "system": system, "prompt": prompt})
            on_event({"type": "text", "text": '已为您记入桌面态势板。\n<board_update summary="建立桌面开发主线"># 桌面主线\n- 完成 Vault 直连同步\n- 保留四路 CLI</board_update>'})
            return "claude-warm-sid-100"

        cfg_claude = {**ai_client.DEFAULTS, "route": "claude", "claudeModel": "sonnet"}
        with patch.object(agent.ai_client, "load", return_value=cfg_claude), \
             patch.object(agent.cli_runner, "find", return_value=Path("claude.exe")), \
             patch.dict(agent.cli_runner.RUNNERS, {"claude": fake_claude_v1}), \
             patch.object(agent, "set_state"):
            agent.send("记录一下当前桌面开发主线", chat="win-desktop")
            self._wait_turn()

        self.assertTrue(self.sync_engine.sync_now())

        # 验证 assistant_shareboard_win-desktop.json 与 hist_assistant_shareboard_win-desktop（无 .json 后缀）均已加密落库
        b_ver, b_doc = self.vault_server.read_plain("assistant_shareboard_win-desktop.json")
        self.assertEqual(b_ver, 1)
        self.assertEqual(b_doc["text"], "# 桌面主线\n- 完成 Vault 直连同步\n- 保留四路 CLI")
        self.assertEqual(b_doc["lastSummary"], "建立桌面开发主线")
        self.assertEqual(b_doc["updatedBy"]["agentId"], "win-desktop")

        h_ver, h_ledger = self.vault_server.read_plain("hist_assistant_shareboard_win-desktop")
        self.assertEqual(h_ver, 1)
        self.assertEqual(h_ledger["format"], "vh-hist-v1")
        self.assertEqual(h_ledger["itemId"], "assistant_shareboard_win-desktop")
        self.assertEqual(len(h_ledger["commits"]), 1)
        self.assertEqual(h_ledger["commits"][0]["summary"], "建立桌面开发主线")
        self.assertEqual(h_ledger["commits"][0]["writer"]["agentId"], "win-desktop")
        self.assertEqual(h_ledger["commits"][0]["sourceRef"]["agentId"], "win-desktop")

        _, s_doc = self.vault_server.read_plain("assistant_session_win-desktop.json")
        self.assertEqual(s_doc["lastSeenBoardVersion"], 1, "本助手自己提交的 board_update 必须同步推进 lastSeenBoardVersion")

        # 模拟用户在手机 Web 端修改了 shareboard_win-desktop（升至 v2 并记入 hist_*）且编辑了 sysctx_win-desktop
        remote_board_v2 = {
            "text": "# 桌面主线\n- 完成 Vault 直连同步\n- 保留四路 CLI\n- [手机新增] 今晚 21:00 前发版",
            "updatedAt": "2027-01-02T11:00:00.000Z",
            "updatedBy": {"kind": "user", "name": "Mobile Web"},
            "lastSummary": "手机端补充发版死线",
        }
        new_b_ver = self.vault_server.seed_plain("assistant_shareboard_win-desktop.json", remote_board_v2)
        self.assertEqual(new_b_ver, 2)
        updated_ledger = vh_history.append_commit_to_ledger(
            h_ledger,
            version=2,
            payload=remote_board_v2,
            updated_at=1798887600000,
            writer={"kind": "user", "name": "Mobile Web"},
            summary="手机端补充发版死线",
        )
        self.vault_server.seed_plain("hist_assistant_shareboard_win-desktop", updated_ledger)
        self.vault_server.seed_plain("assistant_sysctx_win-desktop.json", {
            "text": "所有回复开头必须先给结论，不超过三句话。",
            "updatedAt": "2027-01-02T11:01:00.000Z",
            "updatedBy": {"kind": "user", "name": "Mobile Web"},
        })

        # 第二轮走本地 Claude CLI `--resume` 热续聊：发消息前自动通过 ifHead 感知远端变更并注入 <shareboard_external_changes> 与 sysctx
        seen_calls.clear()

        def fake_claude_v2_warm(prompt, system, *, session="", on_event, **_kw):
            seen_calls.append({"session": session, "system": system, "prompt": prompt})
            on_event({"type": "text", "text": "明白，今晚 21:00 前发版。"})
            return "claude-warm-sid-100"

        with patch.object(agent.ai_client, "load", return_value=cfg_claude), \
             patch.object(agent.cli_runner, "find", return_value=Path("claude.exe")), \
             patch.dict(agent.cli_runner.RUNNERS, {"claude": fake_claude_v2_warm}), \
             patch.object(agent, "set_state"):
            agent.send("现在有什么最新安排？", chat="win-desktop")
            self._wait_turn()

        self.assertEqual(len(seen_calls), 1)
        self.assertEqual(seen_calls[0]["session"], "claude-warm-sid-100", "应当保持 CLI --resume 热续聊")
        self.assertIn("<shareboard_external_changes>", seen_calls[0]["prompt"])
        self.assertIn("v1 → v2", seen_calls[0]["prompt"])
        self.assertIn("手机端补充发版死线", seen_calls[0]["prompt"])
        self.assertIn("+-[手机新增]" if False else "+- [手机新增] 今晚 21:00 前发版", seen_calls[0]["prompt"])
        self.assertIn("所有回复开头必须先给结论", seen_calls[0]["system"])
        self.assertIn("<sysctx_external_changes>", seen_calls[0]["prompt"])

        # 第三轮再次热续聊：外部变更已被消费（lastSeenBoardVersion == 2），不应重复注入 <shareboard_external_changes>
        self.assertTrue(self.sync_engine.sync_now())
        seen_calls.clear()
        with patch.object(agent.ai_client, "load", return_value=cfg_claude), \
             patch.object(agent.cli_runner, "find", return_value=Path("claude.exe")), \
             patch.dict(agent.cli_runner.RUNNERS, {"claude": fake_claude_v2_warm}), \
             patch.object(agent, "set_state"):
            agent.send("再确认一次", chat="win-desktop")
            self._wait_turn()
        self.assertNotIn("<shareboard_external_changes>", seen_calls[0]["prompt"])

    # ---------------------------------------------------------------- 5. 四路切换（api / claude / codex / agy）与 <cross_cli_sync>

    def test_four_local_routes_preserved_with_cross_cli_sync_delta(self):
        prompts_log: list[tuple[str, str, str]] = []

        def make_cli_fake(name, sid, reply_text):
            def runner(prompt, system, *, session="", on_event, **_kw):
                prompts_log.append((name, session, prompt))
                on_event({"type": "text", "text": reply_text})
                return sid
            return runner

        # 1) Claude 第 1 轮
        with patch.object(agent.ai_client, "load", return_value={**ai_client.DEFAULTS, "route": "claude", "claudeModel": "sonnet"}), \
             patch.object(agent.cli_runner, "find", return_value=Path("claude.exe")), \
             patch.dict(agent.cli_runner.RUNNERS, {"claude": make_cli_fake("claude", "sid-claude-1", "Claude首轮答复")}), \
             patch.object(agent, "set_state"):
            agent.send("我在 Claude 说第一句", chat="win-desktop")
            self._wait_turn()

        # 2) 切到 agy CLI 第 2 轮
        with patch.object(agent.ai_client, "load", return_value={**ai_client.DEFAULTS, "route": "agy", "agyModel": "gemini-4-carbon-high"}), \
             patch.object(agent.cli_runner, "find", return_value=Path("agy.exe")), \
             patch.dict(agent.cli_runner.RUNNERS, {"agy": make_cli_fake("agy", "sid-agy-1", "Agy次轮答复")}), \
             patch.object(agent, "set_state"):
            agent.send("切到 Antigravity 说第二句", chat="win-desktop")
            self._wait_turn()

        # 3) 切到 API 路线第 3 轮
        api_seen_msgs = []

        def fake_api(messages, _sys, _tools, _exec, on_event, _stop, _model):
            api_seen_msgs.append(copy.deepcopy(messages))
            on_event({"type": "text", "text": "API三轮答复"})
            messages.append({"role": "assistant", "content": [{"type": "text", "text": "API三轮答复"}]})

        with patch.object(agent.ai_client, "load", return_value={**ai_client.DEFAULTS, "route": "api", "vendor": "openai", "baseUrl": "https://api.test", "apiKey": "k", "model": "gpt-4o"}), \
             patch.object(agent.ai_client, "run_agent", side_effect=fake_api), \
             patch.object(agent, "set_state"):
            agent.send("切到 API 说第三句", chat="win-desktop")
            self._wait_turn()

        flat_api_text = json.dumps(api_seen_msgs[0], ensure_ascii=False)
        self.assertIn("Claude首轮答复", flat_api_text)
        self.assertIn("Agy次轮答复", flat_api_text)

        # 4) 切回 Claude CLI（热续聊 sid-claude-1）：必须收到包含 agy 与 API 轮次增量的 <cross_cli_sync>
        prompts_log.clear()
        with patch.object(agent.ai_client, "load", return_value={**ai_client.DEFAULTS, "route": "claude", "claudeModel": "sonnet"}), \
             patch.object(agent.cli_runner, "find", return_value=Path("claude.exe")), \
             patch.dict(agent.cli_runner.RUNNERS, {"claude": make_cli_fake("claude", "sid-claude-1", "Claude续接答复")}), \
             patch.object(agent, "set_state"):
            agent.send("切回 Claude 继续聊", chat="win-desktop")
            self._wait_turn()

        cli_name, resumed_sid, cli_prompt = prompts_log[0]
        self.assertEqual(cli_name, "claude")
        self.assertEqual(resumed_sid, "sid-claude-1")
        self.assertIn("<cross_cli_sync>", cli_prompt)
        self.assertIn("切到 Antigravity 说第二句", cli_prompt)
        self.assertIn("Agy次轮答复", cli_prompt)
        self.assertIn("切到 API 说第三句", cli_prompt)
        self.assertIn("API三轮答复", cli_prompt)

    # ---------------------------------------------------------------- 6. 409 CAS 归并、远端切 secret: true 与 Windows CLI 缓存物理擦除

    def test_remote_secret_and_409_merge_and_compact_physically_purge_windows_cli_caches_safely(self):
        # 依次跑过 claude / codex / agy 三条本地 CLI，在磁盘建立真实模拟缓存文件 + 无关用户会话文件 + 符号链接陷阱
        for route_kind, model_field, model_val, sid in (
            ("claude", "claudeModel", "sonnet", "win-claude-owned-1"),
            ("codex", "codexModel", "gpt-5-codex", "win-codex-owned-1"),
            ("agy", "agyModel", "gemini-4-neon-high", "win-agy-owned-1"),
        ):
            cfg = {**ai_client.DEFAULTS, "route": route_kind, model_field: model_val}
            with patch.object(agent.ai_client, "load", return_value=cfg), \
                 patch.object(agent.cli_runner, "find", return_value=Path(f"{route_kind}.exe")), \
                 patch.dict(agent.cli_runner.RUNNERS, {route_kind: lambda _p, _s, _sid=sid, on_event=None, **_k: (on_event({"type": "text", "text": f"明文医疗隐私回复_{_sid}"}), _sid)[1]}), \
                 patch.object(agent, "set_state"):
                agent.send(f"明文医疗隐私提问_{sid}", chat="win-desktop")
                self._wait_turn()

        self.assertTrue(self.sync_engine.sync_now())

        # 在 fake_home 下生成三大 CLI 在 Windows 本机的真实目录结构缓存与索引文件
        owned_files = [
            self._seed_cli_file(".claude/projects/C--Users-vihe-workspace/win-claude-owned-1.jsonl"),
            self._seed_cli_file(".claude/projects/C--Users-vihe-workspace/win-claude-owned-1/subagents/agent-a.jsonl"),
            self._seed_cli_file(".claude/file-history/win-claude-owned-1/v1.bak"),
            self._seed_cli_file(".claude/todos/win-claude-owned-1-agent-1.json"),
            self._seed_cli_file(".codex/sessions/2027/01/02/rollout-2027-01-02T17-30-00-win-codex-owned-1.jsonl"),
            self._seed_cli_file(".gemini/antigravity-cli/conversations/win-agy-owned-1.pb"),
            self._seed_cli_file(".gemini/antigravity/brain/win-agy-owned-1/plan.md"),
        ]
        unrelated_files = [
            self._seed_cli_file(".claude/projects/C--Users-vihe-workspace/user-personal-claude.jsonl", "keep-claude"),
            self._seed_cli_file(".codex/sessions/2027/01/02/rollout-2027-01-02T17-30-00-user-personal-codex.jsonl", "keep-codex"),
            self._seed_cli_file(".gemini/antigravity-cli/conversations/user-personal-agy.pb", "keep-agy"),
        ]
        outside_doc = self._seed_cli_file("Documents/win-claude-owned-1.jsonl", "IMPORTANT_USER_DOCUMENT")
        symlink_proj = self.fake_home / ".claude" / "projects" / "linked_docs"
        os.symlink(outside_doc.parent, symlink_proj)

        claude_hist = self._seed_cli_file(
            ".claude/history.jsonl",
            '{"sessionId":"win-claude-owned-1","display":"secret"}\n{"sessionId":"user-personal-claude","display":"keep"}\n',
        )
        codex_idx = self._seed_cli_file(
            ".codex/session_index.jsonl",
            '{"id":"win-codex-owned-1"}\n{"id":"user-personal-codex"}\n',
        )

        # 构造 409 CAS 并发冲突场景：
        # 本机新增第 4 轮普通对话的同时，用户在手机 Web 端把第 1 轮（Claude 轮）切换为 secret: true！
        def web_marks_first_turn_secret_before_desktop_put():
            _, remote_doc = self.vault_server.read_plain("assistant_session_win-desktop.json")
            first_run_id = remote_doc["messages"][0]["runId"]
            for m in remote_doc["messages"]:
                if m["runId"] == first_run_id:
                    m["secret"] = True
                    m["redactedContent"] = "[保密提问：咨询医疗建议]" if m["role"] == "user" else "[保密回复：提供健康参考]"
                    m["desensitizeStatus"] = "done"
            # 同时尝试从远端塞入未在本机账本登记的 sessionId，验证绝不会误删用户个人会话
            remote_doc["cliSessions"] = {"claude:injected": {"sessionId": "user-personal-claude"}}
            remote_doc["interactEpoch"] = remote_doc.get("interactEpoch", 1) + 1
            remote_doc["updatedAt"] = assistant_sync.utc_now_iso()
            self.vault_server.seed_plain("assistant_session_win-desktop.json", remote_doc)

        cfg_api = {**ai_client.DEFAULTS, "route": "api", "vendor": "openai", "baseUrl": "https://api.test", "apiKey": "k", "model": "gpt-4o"}
        with patch.object(agent.ai_client, "load", return_value=cfg_api), \
             patch.object(agent.ai_client, "run_agent", side_effect=lambda msgs, _s, _t, _e, on_ev, _st, _m: (
                 on_ev({"type": "text", "text": "并发本地新消息回复_绝不能丢"}),
                 msgs.append({"role": "assistant", "content": [{"type": "text", "text": "并发本地新消息回复_绝不能丢"}]}),
             )), \
             patch.object(agent, "set_state"):
            agent.send("并发本地新消息提问_绝不能丢", chat="win-desktop")
            self._wait_turn()

        self.vault_server.add_before_put_once(
            "assistant_session_win-desktop.json",
            web_marks_first_turn_secret_before_desktop_put,
        )
        self.assertTrue(self.sync_engine.sync_now())

        # 断言 1：409 归并零丢消息，既保留了远端切换的 secret: true，也完整保留了本机并发新增的第 4 轮对话
        _, merged_doc = self.vault_server.read_plain("assistant_session_win-desktop.json")
        self.assertEqual(len(merged_doc["messages"]), 8)
        self.assertTrue(merged_doc["messages"][0]["secret"])
        self.assertEqual(merged_doc["messages"][0]["redactedContent"], "[保密提问：咨询医疗建议]")
        self.assertEqual(merged_doc["messages"][-1]["content"], "并发本地新消息回复_绝不能丢")

        # 断言 2：本机内存与云端会话中的 cliSessions 已被彻底清空，界面 log 中第 1 轮已脱敏
        self.assertEqual(merged_doc["cliSessions"], {})
        self.assertEqual(agent._chats["win-desktop"]["sessions"], {})
        self.assertEqual(agent._chats["win-desktop"]["log"][0]["text"], "[保密提问：咨询医疗建议]")

        # 断言 3：本机账本登记过的三大 CLI 磁盘缓存文件已全部物理擦除，索引行已剔除
        for f in owned_files:
            self.assertFalse(f.exists(), f"已淘汰的本机 CLI 缓存文件必须被物理删除：{f}")
        self.assertEqual(claude_hist.read_text(encoding="utf-8"), '{"sessionId":"user-personal-claude","display":"keep"}\n')
        self.assertEqual(codex_idx.read_text(encoding="utf-8"), '{"id":"user-personal-codex"}\n')

        # 断言 4：未登记的用户无关会话与符号链接指向的外部目录 100% 完好无损
        for f in unrelated_files:
            self.assertTrue(f.exists(), f"未在账本登记的用户无关会话严禁误删：{f}")
        self.assertEqual(outside_doc.read_text(encoding="utf-8"), "IMPORTANT_USER_DOCUMENT")

        # 断言 5：compactSnapshotMsgId 显式压缩晋升同样会淘汰并物理擦除新产生的 CLI 会话缓存
        new_claude_file = self._seed_cli_file(".claude/projects/C--Users-vihe-workspace/win-claude-post-compact.jsonl")
        with patch.object(agent.ai_client, "load", return_value={**ai_client.DEFAULTS, "route": "claude", "claudeModel": "sonnet"}), \
             patch.object(agent.cli_runner, "find", return_value=Path("claude.exe")), \
             patch.dict(agent.cli_runner.RUNNERS, {"claude": lambda _p, _s, on_event=None, **_k: (on_event({"type": "text", "text": "压缩前新轮次"}), "win-claude-post-compact")[1]}), \
             patch.object(agent, "set_state"):
            agent.send("再来一轮对话准备压缩", chat="win-desktop")
            self._wait_turn()
        self.assertTrue(new_claude_file.exists())

        compacted = agent.compact_sync_chat(summary="阶段压缩交接摘要：已完成架构对齐", chat="win-desktop")
        self.assertEqual(compacted["compactSnapshotMsgId"], compacted["messages"][-1]["id"])
        self.assertEqual(compacted["compactCursor"], len(compacted["messages"]))
        self.assertEqual(compacted["cliSessions"], {})
        self.assertFalse(new_claude_file.exists(), "compactSnapshotMsgId 晋升后必须物理删除旧 CLI 缓存文件")

    # ---------------------------------------------------------------- 7. 本地互看 MCP 三件套 + access_control + 防盲搜对抗

    def test_peer_mcp_tools_authorize_forbid_sysctx_secretboard_and_prevent_boolean_blind_search(self):
        # 种子化云端兄弟助手 cloud-main 的完整命名空间（含公开 ShareBoard + 历史、私有 sysctx、私密 secretboard、含保密轮的会话）
        self.vault_server.seed_plain("assistant_agents.json", {
            "version": 1,
            "defaultAgentId": "cloud-main",
            "updatedAt": "2027-01-02T12:00:00.000Z",
            "agents": [
                {
                    "agentId": "cloud-main",
                    "title": "云端主控助手",
                    "hostKind": "cloud",
                    "createdAt": "2027-01-01T00:00:00.000Z",
                    "updatedAt": "2027-01-02T12:00:00.000Z",
                    "lastSeenAt": "2027-01-02T12:00:00.000Z",
                },
                {
                    "agentId": "win-desktop",
                    "title": "Windows 桌面助手",
                    "hostKind": "windows",
                    "createdAt": "2027-01-02T00:00:00.000Z",
                    "updatedAt": "2027-01-02T12:00:00.000Z",
                    "lastSeenAt": "2027-01-02T12:00:00.000Z",
                },
            ],
        })

        cb_v1 = {
            "text": "# 云端进度 v1\n正在部署 BFF",
            "updatedAt": "2027-01-02T10:00:00.000Z",
            "updatedBy": {"kind": "assistant", "agentId": "cloud-main"},
            "lastSummary": "初版云端进度",
        }
        cb_v2 = {
            "text": "# 云端进度 v2\nBFF 与 Runner 已上线，等待桌面联调",
            "updatedAt": "2027-01-02T11:30:00.000Z",
            "updatedBy": {"kind": "assistant", "agentId": "cloud-main"},
            "lastSummary": "更新上线状态",
            "sourceRef": {"agentId": "cloud-main", "runId": "run_c2", "messageId": "msg_c2"},
        }
        self.vault_server.seed_plain("assistant_shareboard_cloud-main.json", cb_v1)
        self.vault_server.seed_plain("assistant_shareboard_cloud-main.json", cb_v2)
        c_ledger = vh_history.create_empty_ledger("assistant_shareboard_cloud-main", "doc")
        c_ledger = vh_history.append_commit_to_ledger(
            c_ledger, version=1, payload=cb_v1, updated_at=1798884000000,
            writer=cb_v1["updatedBy"], summary=cb_v1["lastSummary"],
        )
        c_ledger = vh_history.append_commit_to_ledger(
            c_ledger, version=2, payload=cb_v2, updated_at=1798889400000,
            writer=cb_v2["updatedBy"], source_ref=cb_v2["sourceRef"], summary=cb_v2["lastSummary"],
        )
        self.vault_server.seed_plain("hist_assistant_shareboard_cloud-main", c_ledger)

        # 绝对禁止被桌面互看工具读取的两项私有/私密文档
        self.vault_server.seed_plain("assistant_sysctx_cloud-main.json", {"text": "CLOUD_PRIVATE_SYSCTX_DO_NOT_READ"})
        self.vault_server.seed_plain("assistant_secretboard_cloud-main.json", {"text": "CLOUD_SECRET_BOARD_TOP_CONFIDENTIAL"})

        # 云端会话：含 Compact 前早期公开消息（带 #26 fileSummaries）+ #24 保密轮（带原文、私密文件名、私密摘要、工具调用）+ 同 runId 派生附件
        self.vault_server.seed_plain("assistant_session_cloud-main.json", {
            "version": 1,
            "agentId": "cloud-main",
            "compactCursor": 2,
            "compactSnapshotMsgId": "c_a1",
            "selectedRoute": "opencode:deepseek/deepseek-flash#high",
            "messages": [
                {
                    "id": "c_u1", "runId": "r_pub1", "role": "user",
                    "createdAt": "2027-01-01T08:00:00.000Z",
                    "content": "请审阅云端网关拓扑图",
                    "attachments": [{"fileId": "file_arch01", "fileName": "gateway-topology.pdf", "mimeType": "application/pdf", "size": 4096}],
                },
                {
                    "id": "c_a1", "runId": "r_pub1", "role": "assistant",
                    "createdAt": "2027-01-01T08:00:10.000Z",
                    "content": "拓扑审阅通过，零单点故障。",
                    "fileSummaries": [{"fileId": "file_arch01", "summary": "ZeroSinglePointGatewayDesign"}],
                    "toolCalls": [{"name": "internal_probe_tool", "summary": "PROBE_ONLY_DETAIL_919"}],
                },
                {
                    "id": "c_u2", "runId": "r_sec1", "role": "user",
                    "createdAt": "2027-01-02T09:00:00.000Z",
                    "secret": True,
                    "content": "BLIND_PROBE_BANK_PIN_847291",
                    "redactedContent": "[保密提问：核对账号财务账单]",
                    "attachments": [{"fileId": "file_bank99", "fileName": "BLIND_PROBE_STATEMENT.pdf", "mimeType": "application/pdf", "size": 1024}],
                },
                {
                    "id": "c_a2", "runId": "r_sec1", "role": "assistant",
                    "createdAt": "2027-01-02T09:00:12.000Z",
                    "secret": True,
                    "content": "BLIND_PROBE_BALANCE_ANSWER",
                    "redactedContent": "[保密回复：提供财务参考]",
                    "fileSummaries": [{"fileId": "file_bank99", "summary": "BLIND_PROBE_FILE_SUMMARY"}],
                    "toolCalls": [{"name": "BLIND_PROBE_TOOL_NAME", "summary": "BLIND_PROBE_TOOL_SUMMARY"}],
                },
            ],
        })

        self.vault_server.requests.clear()
        auth_spy_calls: list[tuple[str, str, list]] = []
        orig_authorize = access_control.authorize

        def spy_authorize(tool_name, access, page_ids):
            auth_spy_calls.append((tool_name, access, list(page_ids)))
            return orig_authorize(tool_name, access, page_ids)

        with patch.object(access_control, "authorize", side_effect=spy_authorize):
            # A. visuhive_assistant_peers_list
            peers_json = self.mcp.call_tool("visuhive_assistant_peers_list", {})
            peers = json.loads(peers_json)
            self.assertEqual(peers["selfAgentId"], "win-desktop")
            self.assertEqual(peers["defaultAgentId"], "cloud-main")
            peer_map = {a["agentId"]: a for a in peers["agents"]}
            self.assertIn("cloud-main", peer_map)
            self.assertFalse(peer_map["cloud-main"]["isSelf"])
            self.assertEqual(peer_map["cloud-main"]["shareboard"]["version"], 2)
            self.assertIn("等待桌面联调", peer_map["cloud-main"]["shareboard"]["preview"])
            self.assertTrue(peer_map["win-desktop"]["isSelf"])

            # B. visuhive_assistant_peer_board_read（含历史记录 & 非法 agentId 拦截）
            board_json = self.mcp.call_tool("visuhive_assistant_peer_board_read", {
                "agentId": "cloud-main",
                "includeHistory": True,
            })
            board_data = json.loads(board_json)
            self.assertEqual(board_data["agentId"], "cloud-main")
            self.assertEqual(board_data["version"], 2)
            self.assertIn("BFF 与 Runner 已上线", board_data["text"])
            self.assertEqual([h["version"] for h in board_data["history"]], [2, 1])
            self.assertEqual(board_data["history"][0]["summary"], "更新上线状态")
            self.assertEqual(board_data["history"][0]["sourceRef"]["runId"], "run_c2")

            req_count_before_bad = len(self.vault_server.requests)
            for bad_id in ("../secretboard", "cloud-main/../../sysctx", "UPPER", "a", ""):
                with self.assertRaises(registry.UserError):
                    self.mcp.call_tool("visuhive_assistant_peer_board_read", {"agentId": bad_id})
            self.assertEqual(len(self.vault_server.requests), req_count_before_bad, "非法 agentId 绝不能发出任何 Vault 请求")

            # C. visuhive_assistant_history：跨助手防布尔盲搜 & 100% 强制拒绝 includeSecret
            for blind_keyword in (
                "BLIND_PROBE_BANK_PIN_847291",
                "BLIND_PROBE_STATEMENT",
                "BLIND_PROBE_BALANCE_ANSWER",
                "BLIND_PROBE_FILE_SUMMARY",
                "BLIND_PROBE_TOOL_NAME",
                "BLIND_PROBE_TOOL_SUMMARY",
                "PROBE_ONLY_DETAIL_919",
                "CLOUD_PRIVATE_SYSCTX",
                "CLOUD_SECRET_BOARD",
            ):
                out_text = self.mcp.call_tool("visuhive_assistant_history", {
                    "agentId": "cloud-main",
                    "query": blind_keyword,
                })
                self.assertIn("匹配 0 条", out_text, f"敏感词 {blind_keyword} 盲搜必须 0 命中")
                parsed = json.loads(out_text.splitlines()[-1])
                self.assertEqual(parsed["total"], 0)

            # 搜索脱敏占位合法话题词：仅返回脱敏占位，绝不泄露原文、attachments、fileSummaries 或 toolCalls
            topic_out = self.mcp.call_tool("visuhive_assistant_history", {
                "agentId": "cloud-main",
                "query": "财务账单",
            })
            topic_parsed = json.loads(topic_out.splitlines()[-1])
            self.assertEqual(topic_parsed["total"], 1)
            self.assertEqual(topic_parsed["messages"][0]["content"], "[保密提问：核对账号财务账单]")
            self.assertNotIn("attachments", topic_parsed["messages"][0])
            self.assertNotIn("fileSummaries", topic_parsed["messages"][0])
            self.assertNotIn("toolCalls", topic_parsed["messages"][0])
            self.assertNotIn("BLIND_PROBE", topic_out)

            # 搜索 Compact 前公开消息的 #26 fileSummaries：精确命中并返回 compactCursor
            pub_out = self.mcp.call_tool("visuhive_assistant_history", {
                "agentId": "cloud-main",
                "query": "zerosinglepointgatewaydesign",
            })
            pub_parsed = json.loads(pub_out.splitlines()[-1])
            self.assertEqual(pub_parsed["total"], 1)
            self.assertEqual(pub_parsed["compactCursor"], 2)
            self.assertEqual(pub_parsed["messages"][0]["id"], "c_a1")
            self.assertNotIn("toolCalls", pub_parsed["messages"][0])

            # 跨助手传入 includeSecret：在 MCP Schema 层与 Python 服务层均 100% 强制拒绝
            with self.assertRaises(registry.UserError):
                self.mcp.call_tool("visuhive_assistant_history", {"agentId": "cloud-main", "includeSecret": True})
            remote_inst = VaultRemote(self.vh_session, self.api, log=lambda *a: None)
            with self.assertRaisesRegex(registry.UserError, "includeSecret"):
                assistant_peers.read_assistant_history(
                    remote_inst,
                    {"agentId": "cloud-main", "includeSecret": True},
                    self_agent_id="win-desktop",
                )
            with self.assertRaisesRegex(registry.UserError, "includeSecret"):
                assistant_peers.query_assistant_history(
                    {"messages": []},
                    {"agentId": "cloud-main"},
                    self_agent_id="win-desktop",
                    include_secret=True,
                )

        # D. 验证全部三次只读工具调用均经过了 access_control.authorize(..., "read", ...)
        authorized_tools = [name for name, acc, _ in auth_spy_calls if acc == "read"]
        self.assertIn("visuhive_assistant_peers_list", authorized_tools)
        self.assertIn("visuhive_assistant_peer_board_read", authorized_tools)
        self.assertIn("visuhive_assistant_history", authorized_tools)

        # E. 验证整个过程中服务端从未收到任何针对 sysctx 或 secretboard 的 HTTP 请求
        requested_paths = [p for _, p in self.vault_server.requests]
        self.assertFalse(
            any("sysctx" in p or "secretboard" in p for p in requested_paths),
            f"严禁读取兄弟助手的私有 sysctx 或私密态势板 secretboard：{requested_paths}",
        )

    # ---------------------------------------------------------------- 8. 活跃占用锁、占用重试、环境变量目录覆盖与本机保密/自查/清空闭环

    def test_cli_cache_active_hold_crash_retry_env_overrides_and_local_secret_self_history_jsonrpc(self):
        # 1) 活跃轮次 hold 期间并发 reconcile 不得删运行中的会话，release 后立即物理删除；文件被锁（OSError）时持久化 pending 重启补删
        custom_claude_dir = Path(self.tmp.name) / "custom_claude_cfg"
        custom_codex_dir = Path(self.tmp.name) / "custom_codex_cfg"
        custom_claude_dir.mkdir(parents=True, exist_ok=True)
        custom_codex_dir.mkdir(parents=True, exist_ok=True)
        custom_env = {
            **os.environ,
            "CLAUDE_CONFIG_DIR": str(custom_claude_dir),
            "CODEX_HOME": str(custom_codex_dir),
        }
        custom_ledger_path = self.data_dir / "ai_voice" / "custom-ledger.json"
        c_ledger = cli_cache.CliCacheLedger(custom_ledger_path, home=self.fake_home, env=custom_env)

        in_flight_file = custom_claude_dir / "projects" / "proj1" / "sid-inflight.jsonl"
        in_flight_file.parent.mkdir(parents=True, exist_ok=True)
        in_flight_file.write_text("inflight", encoding="utf-8")

        codex_override_file = custom_codex_dir / "archived_sessions" / "2027" / "rollout-2027-01-02T09-00-00-sid-codex-ovr.jsonl"
        codex_override_file.parent.mkdir(parents=True, exist_ok=True)
        codex_override_file.write_text("codex-ovr", encoding="utf-8")

        # 非法 sessionId 注入测试：必须全部被白名单拒绝
        for bad_sid in ("../evil", "..\\evil", "a/b", "a\\b", "*.jsonl", "", None):
            c_ledger.record("win-desktop", "claude", "claude:sonnet", bad_sid)
        self.assertEqual(c_ledger.entries, [])

        c_ledger.record("win-desktop", "claude", "claude:sonnet", "sid-inflight", owner="turn_active_1")
        c_ledger.record("win-desktop", "codex", "codex:default", "sid-codex-ovr")
        # 普通对账保护尚未完结的活跃新轮次不被误标；显式安全淘汰（retire_all）则标记 pending，待轮次一释放立即物理删除
        c_ledger.reconcile("win-desktop", {})
        self.assertFalse(codex_override_file.exists(), "未持有锁的已淘汰会话应立即删除（含 CODEX_HOME 覆盖目录）")
        self.assertTrue(in_flight_file.exists(), "活跃轮次持有锁时不得提前删除正在运行的 CLI 缓存")
        c_ledger.retire_all("win-desktop")
        self.assertTrue(in_flight_file.exists(), "即使已被标记淘汰，活跃进程释放锁前仍不得强删")

        # 模拟 Windows 文件占用导致首次释放时删除抛 OSError，验证账本持久化 pending=True 并在下次重启后幂等删净
        with patch.object(cli_cache, "erase_cli_session_files", side_effect=OSError("WinError 32: file in use")):
            c_ledger.release("turn_active_1")
        self.assertTrue(in_flight_file.exists())
        persisted = json.loads(custom_ledger_path.read_text(encoding="utf-8"))
        self.assertEqual(len(persisted), 1)
        self.assertTrue(persisted[0]["pending"])

        reloaded_ledger = cli_cache.CliCacheLedger(custom_ledger_path, home=self.fake_home, env=custom_env)
        reloaded_ledger.drain()
        self.assertFalse(in_flight_file.exists(), "重启后补跑 drain 必须清理上次被占用的残留缓存")
        self.assertEqual(json.loads(custom_ledger_path.read_text(encoding="utf-8")), [])

        # 2) 本机对话 3 轮 -> 压缩前两轮 -> 本机标记第 1 轮为 secret: true -> 通过 JSON-RPC POST /mcp 调 visuhive_assistant_history 自查
        local_claude_cache = self._seed_cli_file(".claude/projects/p/sid-local-sec.jsonl")
        turns_text = [
            ("第一轮敏感财务账号 MY_TAX_ID_998877", "已核对税务编号"),
            ("第二轮公开架构约定：使用 DPAPI 存储密钥", "好的，保持 DPAPI 存储"),
            ("第三轮近期问答：检查同步延迟", "当前延迟正常"),
        ]
        for idx, (u_t, a_t) in enumerate(turns_text):
            with patch.object(agent.ai_client, "load", return_value={**ai_client.DEFAULTS, "route": "claude", "claudeModel": "sonnet"}), \
                 patch.object(agent.cli_runner, "find", return_value=Path("claude.exe")), \
                 patch.dict(agent.cli_runner.RUNNERS, {"claude": lambda _p, _s, _a=a_t, on_event=None, **_k: (on_event({"type": "text", "text": _a}), "sid-local-sec")[1]}), \
                 patch.object(agent, "set_state"):
                agent.send(u_t, chat="win-desktop")
                self._wait_turn()

        snap_before = self.sync_mgr.get_session_snapshot()
        first_run_id = snap_before["messages"][0]["runId"]
        fourth_msg_id = snap_before["messages"][3]["id"]
        agent.compact_sync_chat(summary="早期摘要（含旧内容）", snapshot_msg_id=fourth_msg_id, chat="win-desktop")

        # 在桌面本地把第 1 轮切换为保密：必须立即作废旧 compactSummary，重置 cliSessions 并擦除磁盘缓存
        after_sec = agent.set_turn_secret(run_id=first_run_id, secret=True, topic="个人财务咨询", chat="win-desktop")
        self.assertEqual(after_sec["compactSummary"], "", "设为保密后必须立即作废可能含明文的旧压缩摘要")
        self.assertIsNone(after_sec["compactSnapshotMsgId"])
        self.assertEqual(after_sec["cliSessions"], {})
        self.assertFalse(local_claude_cache.exists())
        self.assertTrue(self.sync_engine.sync_now())

        # 通过 MCP JSON-RPC handle()（模拟 stdio_bridge / POST /mcp 真实链路）缺省 agentId 回查 win-desktop 自身历史
        rpc_blind = self.mcp.handle({
            "jsonrpc": "2.0",
            "id": 101,
            "method": "tools/call",
            "params": {"name": "visuhive_assistant_history", "arguments": {"query": "MY_TAX_ID_998877"}},
        })
        self.assertFalse(rpc_blind["result"]["isError"])
        self.assertIn("匹配 0 条", rpc_blind["result"]["content"][0]["text"])

        rpc_pub = self.mcp.handle({
            "jsonrpc": "2.0",
            "id": 102,
            "method": "tools/call",
            "params": {
                "name": "visuhive_assistant_history",
                "arguments": {"before": snap_before["messages"][4]["id"], "after": snap_before["messages"][1]["id"], "limit": 10},
            },
        })
        self.assertFalse(rpc_pub["result"]["isError"])
        pub_payload = json.loads(rpc_pub["result"]["content"][0]["text"].splitlines()[-1])
        self.assertEqual(pub_payload["agentId"], "win-desktop")
        self.assertEqual([m["id"] for m in pub_payload["messages"]], [snap_before["messages"][2]["id"], snap_before["messages"][3]["id"]])

        # 3) 桌面清空主会话（ai_chat_clear）：消息清空、世代递增并同步上云
        agent.open_chat("win-desktop")
        agent.clear()
        self.assertTrue(self.sync_engine.sync_now())
        _, cleared_remote = self.vault_server.read_plain("assistant_session_win-desktop.json")
        self.assertEqual(cleared_remote["messages"], [])
        self.assertGreaterEqual(cleared_remote["interactEpoch"], 3)

    # ---------------------------------------------------------------- 9. prepare_turn 异常恢复、轮中远端重置保留当前提问、自动压缩物理擦除

    def test_prepare_turn_error_recovery_inflight_log_preservation_and_auto_compact_purge(self):
        cfg_claude = {**ai_client.DEFAULTS, "route": "claude", "claudeModel": "sonnet"}
        emitted_events: list[tuple[str, dict]] = []

        # 1) prepare_turn 抛异常时绝不能卡死 _busy / ai_chat_busy，且必须推送 error 事件并允许下一轮立即继续发送
        with patch.object(agent.ai_client, "load", return_value=cfg_claude), \
             patch.object(agent.cli_runner, "find", return_value=Path("claude.exe")), \
             patch.object(self.sync_mgr, "prepare_turn", side_effect=OSError("ledger disk io failure")), \
             patch.object(agent.events, "emit", side_effect=lambda n, d: emitted_events.append((n, d))), \
             patch.object(agent, "set_state") as mock_state:
            agent.send("触发准备阶段异常的提问", chat="win-desktop")
            self._wait_turn()
        self.assertFalse(agent._busy, "prepare_turn 异常后 _busy 必须恢复为 False")
        self.assertEqual(agent._busy_chat, "")
        self.assertEqual(mock_state.call_args_list[-1].kwargs.get("ai_chat_busy"), False)
        self.assertTrue(any(n == "ai_chat" and d.get("type") == "error" and "ledger disk io failure" in d.get("text", "")
                            for n, d in emitted_events))

        # 2) 先完成第 1 轮上云；随后在第 2 轮发消息前远端将第 1 轮设为 secret: true：
        #    prepare_turn 内触发 _on_sync_security_reset 时必须发出 reload 事件，将第 1 轮脱敏且完整保留当前第 2 轮用户提问
        agent.open_chat("win-desktop")
        agent.clear()
        with patch.object(agent.ai_client, "load", return_value=cfg_claude), \
             patch.object(agent.cli_runner, "find", return_value=Path("claude.exe")), \
             patch.dict(agent.cli_runner.RUNNERS, {"claude": lambda _p, _s, on_event=None, **_k: (on_event({"type": "text", "text": "旧轮次明文答复"}), "sid-mid-reset")[1]}), \
             patch.object(agent, "set_state"):
            agent.send("旧轮次明文提问", chat="win-desktop")
            self._wait_turn()
        self.assertTrue(self.sync_engine.sync_now())

        _, r_doc = self.vault_server.read_plain("assistant_session_win-desktop.json")
        for m in r_doc["messages"]:
            m["secret"] = True
            m["redactedContent"] = "[保密提问：咨询医疗建议]" if m["role"] == "user" else "[保密回复：提供健康参考]"
        r_doc["interactEpoch"] = r_doc.get("interactEpoch", 1) + 1
        self.vault_server.seed_plain("assistant_session_win-desktop.json", r_doc)

        emitted_events.clear()
        mid_turn_log_snapshot = []

        def inspect_mid_turn(_p, _s, on_event=None, **_k):
            mid_turn_log_snapshot.extend(copy.deepcopy(agent._chats["win-desktop"]["log"]))
            on_event({"type": "text", "text": "第二轮正常回复"})
            return "sid-after-reset"

        with patch.object(agent.ai_client, "load", return_value=cfg_claude), \
             patch.object(agent.cli_runner, "find", return_value=Path("claude.exe")), \
             patch.dict(agent.cli_runner.RUNNERS, {"claude": inspect_mid_turn}), \
             patch.object(agent.events, "emit", side_effect=lambda n, d: emitted_events.append((n, d))), \
             patch.object(agent, "set_state"):
            agent.send("第二轮正在进行的用户提问", chat="win-desktop")
            self._wait_turn()

        self.assertTrue(any(n == "ai_chat" and d.get("type") == "reload" and d.get("chat") == "win-desktop"
                            for n, d in emitted_events), "安全重置必须发出 reload 事件刷新当前打开的会话界面")
        self.assertEqual([m["text"] for m in mid_turn_log_snapshot],
                         ["[保密提问：咨询医疗建议]", "[保密回复：提供健康参考]", "第二轮正在进行的用户提问"],
                         "轮中拉取到远端保密重置时，旧消息立即脱敏且当前轮用户提问不得被冲掉")
        self.assertEqual(agent._chats["win-desktop"]["log"][-1]["text"], "第二轮正常回复")

        # 3) 自动压缩（_maybe_auto_compact_locked）触发时，必须与手动压缩一致立即重置内存 sessions 并物理擦除磁盘旧 CLI 缓存
        auto_cache_file = self._seed_cli_file(".claude/projects/p/sid-auto-compact.jsonl")
        with patch.object(assistant_sync, "AUTO_COMPACT_MSG_THRESHOLD", 6), \
             patch.object(agent.ai_client, "load", return_value=cfg_claude), \
             patch.object(agent.cli_runner, "find", return_value=Path("claude.exe")), \
             patch.dict(agent.cli_runner.RUNNERS, {"claude": lambda _p, _s, on_event=None, **_k: (on_event({"type": "text", "text": "触发自动压缩阈值的回复"}), "sid-auto-compact")[1]}), \
             patch.object(agent, "set_state"):
            for n in range(3):
                agent.send(f"累计消息触发自动压缩 {n}", chat="win-desktop")
                self._wait_turn()

        auto_snap = self.sync_mgr.get_session_snapshot()
        self.assertIsNotNone(auto_snap["compactSnapshotMsgId"], "达到阈值后应自动推进 compactSnapshotMsgId")
        self.assertEqual(auto_snap["cliSessions"], {}, "自动压缩后云端会话 cliSessions 必须清空")
        self.assertEqual(agent._chats["win-desktop"]["sessions"], {}, "自动压缩后桌面内存 sessions 必须同步清空")
        self.assertFalse(auto_cache_file.exists(), "自动压缩触发后必须立即物理擦除旧本地 CLI 缓存文件")

    # ---------------------------------------------------------------- 10. 轮中 interactEpoch 失效防回写、API 局部消息列表隔离与 Windows NTFS Junction 擦除

    def test_mid_turn_epoch_invalidation_isolated_api_messages_and_ntfs_junction_erase(self):
        cfg_claude = {**ai_client.DEFAULTS, "route": "claude", "claudeModel": "sonnet"}
        agent.open_chat("win-desktop")
        agent.clear()

        # 1) 先跑完第 1 轮，随后在第 2 轮 CLI 执行中途（prepare_turn 之后、complete_turn 之前）触发保密切换推进 interactEpoch：
        #    旧世代产出的 cli_session_id 严禁写回 cliSessions 或桌面 sessions，不得写入污染 board_update，且磁盘缓存立即物理擦除
        with patch.object(agent.ai_client, "load", return_value=cfg_claude), \
             patch.object(agent.cli_runner, "find", return_value=Path("claude.exe")), \
             patch.dict(agent.cli_runner.RUNNERS, {"claude": lambda _p, _s, on_event=None, **_k: (on_event({"type": "text", "text": "首轮敏感回复"}), "sid-r1")[1]}), \
             patch.object(agent, "set_state"):
            agent.send("首轮敏感提问 SECRET_PIN_7788", chat="win-desktop")
            self._wait_turn()
        r1_run_id = self.sync_mgr.get_session_snapshot()["messages"][0]["runId"]

        tainted_cache_file = self.fake_home / ".claude" / "projects" / "p" / "sid-tainted-epoch.jsonl"

        def slow_cli_with_mid_turn_reset(_p, _s, on_event=None, **_k):
            tainted_cache_file.parent.mkdir(parents=True, exist_ok=True)
            tainted_cache_file.write_text('{"leak":"SECRET_PIN_7788"}\n', encoding="utf-8")
            agent.set_turn_secret(run_id=r1_run_id, secret=True, topic="个人财务咨询", chat="win-desktop")
            on_event({"type": "text", "text": "次轮回答\n<board_update summary=\"污染\">不应落盘 SECRET_PIN_7788</board_update>"})
            return "sid-tainted-epoch"

        with patch.object(agent.ai_client, "load", return_value=cfg_claude), \
             patch.object(agent.cli_runner, "find", return_value=Path("claude.exe")), \
             patch.dict(agent.cli_runner.RUNNERS, {"claude": slow_cli_with_mid_turn_reset}), \
             patch.object(agent, "set_state"):
            agent.send("次轮并发提问", chat="win-desktop")
            self._wait_turn()

        post_snap = self.sync_mgr.get_session_snapshot()
        self.assertEqual(post_snap["cliSessions"], {}, "轮中世代失效后严禁将旧世代 CLI sessionId 写回 cliSessions")
        self.assertEqual(agent._chats["win-desktop"]["sessions"], {}, "轮中世代失效后桌面内存 sessions 严禁残留旧世代句柄")
        self.assertFalse(tainted_cache_file.exists(), "轮中世代失效的冷启动 CLI 磁盘缓存文件必须立即物理删除")
        _, board_after = self.sync_mgr.get_shareboard_snapshot()
        self.assertNotIn("SECRET_PIN_7788", board_after.get("text", ""), "旧世代轮次产出的 <board_update> 不得写入公开态势板")

        # 1b) 冷启动 CLI 轮次分配 sessionId 后中途异常退出（CliError 携带 session_id）：孤儿磁盘缓存必须立即清理
        orphan_cache_file = self._seed_cli_file(".claude/projects/p/sid-orphan-crash.jsonl")

        def crashing_cli(_p, _s, **_k):
            raise agent.cli_runner.CliError("Claude Code 异常退出", session_id="sid-orphan-crash")

        with patch.object(agent.ai_client, "load", return_value=cfg_claude), \
             patch.object(agent.cli_runner, "find", return_value=Path("claude.exe")), \
             patch.dict(agent.cli_runner.RUNNERS, {"claude": crashing_cli}), \
             patch.object(agent, "set_state"):
            agent.send("触发中途崩溃的提问", chat="win-desktop")
            self._wait_turn()
        self.assertFalse(orphan_cache_file.exists(), "中途失败的孤儿 CLI 会话文件必须立即物理清理")

        # 2) API 路线多轮工具循环期间并发触发 _on_sync_security_reset 清空 chat['messages']：传给 run_agent 的局部列表不受影响
        cfg_api = {**ai_client.DEFAULTS, "route": "api", "vendor": "openai", "baseUrl": "https://api.example.com/v1", "apiKey": "sk-test", "model": "gpt-5.4"}
        observed_api_msgs: list[int] = []

        def fake_run_agent(msgs, _sys, _tools, _exec, on_ev, _stop, _model):
            self.assertIsNot(msgs, agent._chats["win-desktop"]["messages"], "同步主会话 API 路线必须使用独立局部消息列表")
            before_len = len(msgs)
            agent._on_sync_security_reset("win-desktop", self.sync_mgr.get_session_snapshot())
            self.assertEqual(agent._chats["win-desktop"]["messages"], [])
            observed_api_msgs.append(len(msgs))
            self.assertEqual(len(msgs), before_len, "后台安全重置清空 chat['messages'] 不得破坏进行中的 API 请求列表")
            on_ev({"type": "text", "text": "API 并发安全隔离回复"})

        with patch.object(agent.ai_client, "load", return_value=cfg_api), \
             patch.object(agent.ai_client, "run_agent", side_effect=fake_run_agent), \
             patch.object(agent, "set_state"):
            agent.send("测试 API 局部消息列表并发隔离", chat="win-desktop")
            self._wait_turn()
        self.assertTrue(observed_api_msgs and observed_api_msgs[0] >= 1)

        # 3) Windows NTFS Junction 擦除兼容：当目录符号链接/联接点在 unlink() 抛 PermissionError（WinError 5）时自动退回 rmdir() 移除联接点且不删外部文件
        outside_dir = self.fake_home.parent / "ntfs_junction_target"
        outside_dir.mkdir(parents=True, exist_ok=True)
        canary = outside_dir / "keep.txt"
        canary.write_text("DO_NOT_TOUCH", encoding="utf-8")

        junc_session_dir = self.fake_home / ".claude" / "file-history" / "sid-win-junc"
        junc_session_dir.mkdir(parents=True, exist_ok=True)
        (junc_session_dir / "normal.txt").write_text("cache", encoding="utf-8")
        junc_link = junc_session_dir / "mounted_junction"
        os.symlink(outside_dir, junc_link, target_is_directory=True)

        orig_unlink = Path.unlink
        orig_rmdir = Path.rmdir

        def win_ntfs_unlink(p: Path, missing_ok: bool = False):
            if p == junc_link:
                raise PermissionError("[WinError 5] Access is denied")
            return orig_unlink(p, missing_ok=missing_ok)

        def win_ntfs_rmdir(p: Path):
            if p == junc_link and os.path.islink(str(p)):
                # 模拟 Windows RemoveDirectoryW 移除 NTFS junction 重解析点本身而不触碰目标目录
                return orig_unlink(p)
            return orig_rmdir(p)

        with patch.object(Path, "unlink", autospec=True, side_effect=win_ntfs_unlink), \
             patch.object(Path, "rmdir", autospec=True, side_effect=win_ntfs_rmdir):
            cli_cache.erase_cli_session_files(self.fake_home, "claude", "sid-win-junc")

        self.assertFalse(junc_session_dir.exists(), "含 Windows NTFS junction 的会话目录应被完整移除")
        self.assertTrue(canary.is_file(), "NTFS junction 指向的外部目录文件严禁被删除")
        self.assertEqual(canary.read_text(encoding="utf-8"), "DO_NOT_TOUCH")

        # 4) 账本符号链接防解引用绕过（CliCacheLedger.__init__ / default_ledger 均不得跟随文件或父目录 symlink 读写外部目标）
        outside_target = self.fake_home.parent / "victim_ledger_target.json"
        forged_raw = '[{"agentId":"win-desktop","cliKind":"claude","route":"claude:sonnet","sessionId":"sid-forged","pending":true}]'
        outside_target.write_text(forged_raw, encoding="utf-8")

        symlink_file = self.fake_home.parent / "symlinked-cli-ledger.json"
        os.symlink(outside_target, symlink_file)
        sym_ledger = cli_cache.CliCacheLedger(symlink_file, home=self.fake_home)
        self.assertEqual(sym_ledger.entries, [], "账本文件本身为符号链接时 _load 必须拒绝解引用读取")
        with self.assertRaises(ValueError):
            sym_ledger.record("win-desktop", "claude", "claude:sonnet", "sid-legit")
        self.assertEqual(outside_target.read_text(encoding="utf-8"), forged_raw, "严禁通过符号链接覆盖外部文件")

        outside_parent = self.fake_home.parent / "victim_parent_dir"
        outside_parent.mkdir(parents=True, exist_ok=True)
        (outside_parent / "cli-cache-ledger.json").write_text(forged_raw, encoding="utf-8")
        symlink_parent = self.fake_home.parent / "symlinked_ai_voice_dir"
        os.symlink(outside_parent, symlink_parent, target_is_directory=True)
        parent_sym_ledger = cli_cache.CliCacheLedger(symlink_parent / "cli-cache-ledger.json", home=self.fake_home)
        self.assertEqual(parent_sym_ledger.entries, [], "父目录为符号链接/联接点时同样必须拒绝加载")
        with self.assertRaises(ValueError):
            parent_sym_ledger.record("win-desktop", "claude", "claude:sonnet", "sid-legit-2")

        default_ledger_link = Path(os.environ["WINAUTO_DATA_DIR"]) / "ai_voice" / "cli-cache-ledger.json"
        default_ledger_link.parent.mkdir(parents=True, exist_ok=True)
        default_ledger_link.unlink(missing_ok=True)
        os.symlink(outside_target, default_ledger_link)
        try:
            cli_cache._default_ledger = None
            cli_cache._default_ledger_path = None
            dl = cli_cache.default_ledger()
            self.assertEqual(dl.entries, [], "default_ledger() 不得提前 resolve() 解引用账本文件符号链接")
            with self.assertRaises(ValueError):
                dl.record("win-desktop", "claude", "claude:sonnet", "sid-legit-3")
            self.assertEqual(outside_target.read_text(encoding="utf-8"), forged_raw)
        finally:
            default_ledger_link.unlink(missing_ok=True)
            cli_cache._default_ledger = None
            cli_cache._default_ledger_path = None

        # 5) _enforce_local_cli_cache_reset 锁内快照线程安全：与高频持锁修改 self._session 并发时不得抛 RuntimeError
        race_errors: list[Exception] = []
        stop_race = threading.Event()

        def mutator():
            idx = 0
            while not stop_race.is_set():
                idx += 1
                with self.sync_mgr._lock:
                    self.sync_mgr._session[f"dyn_{idx % 5}"] = idx
                    if idx % 2 == 0:
                        self.sync_mgr._session.pop(f"dyn_{(idx + 2) % 5}", None)
                    self.sync_mgr._session["interactEpoch"] = idx + 10

        t_mut = threading.Thread(target=mutator, daemon=True)
        t_mut.start()
        try:
            for _ in range(40):
                try:
                    self.sync_mgr._enforce_local_cli_cache_reset()
                except Exception as exc:
                    race_errors.append(exc)
        finally:
            stop_race.set()
            t_mut.join(timeout=2)
            with self.sync_mgr._lock:
                for k in list(self.sync_mgr._session.keys()):
                    if k.startswith("dyn_"):
                        self.sync_mgr._session.pop(k, None)
        self.assertEqual(race_errors, [], "_enforce_local_cli_cache_reset 并发执行不得出现字典迭代修改异常")


if __name__ == "__main__":
    unittest.main()
