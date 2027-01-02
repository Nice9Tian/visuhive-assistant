"""Unit tests for assistant-runner: routes, cache-aware 3-layer context, 4 CLI adapters,
stdin-only privacy, dual-quota safety fallback (15% weekly / 20% 5h), and end-to-end BeatsDaemon."""

import asyncio
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import json
import os
import stat
import sys
import tempfile
import threading
import unittest
from pathlib import Path
from unittest.mock import patch

ROOT = os.path.dirname(os.path.dirname(os.path.realpath(__file__)))
sys.path.insert(0, os.path.join(ROOT, "assistant", "lib"))

from assistant_runner.adapters import CliBinaries, QuotaChecker, QuotaSnapshot, StreamParser, run_cli_turn
from assistant_runner.beats import BeatsDaemon, BffClient, ExclusiveLock, load_runner_credentials
from assistant_runner.context import (
    STATIC_LAYER_0,
    build_prompt_plan,
    extract_board_update,
    extract_board_updates,
    extract_file_summaries,
    build_compact_prompt,
    SummaryDeltaFilter,
    extract_compact_summary,
)
from assistant_runner.routes import DEFAULT_ROUTE_ID, resolve_route


TEST_KEY = "mcpk_" + "t" * 32


class ConfigurationTests(unittest.TestCase):
    def test_clock_and_zone_fallback(self):
        from assistant_runner.context import format_wall_time
        with patch.dict(os.environ, {"ASSISTANT_TZ": "Asia/Tokyo", "TZ": "UTC"}):
            self.assertEqual(format_wall_time(0), "1970-01-01 09:00 JST")
            self.assertEqual(format_wall_time(0, "UTC"), "1970-01-01 00:00 UTC")
            os.environ["ASSISTANT_TZ"] = "Not/AZone"
            self.assertEqual(format_wall_time(0), "1970-01-01 00:00 UTC")

    def test_opencode_optional_model(self):
        from dataclasses import replace
        from assistant_runner.adapters import build_cli_invocation
        with tempfile.TemporaryDirectory() as tmp:
            for model in ("", "demo"):
                route = replace(resolve_route(None), model=model, effort="")
                argv, *_ = build_cli_invocation(route, "hello", None, CliBinaries(), {"XDG_RUNTIME_DIR": tmp})
                self.assertNotIn("", argv)
                self.assertEqual("-m" in argv, bool(model))
                if model:
                    self.assertEqual(argv[argv.index("-m") + 1], model)

    def test_binary_override_and_path(self):
        from assistant_runner.adapters import build_cli_invocation, BASE_SAFE_PATH
        with tempfile.TemporaryDirectory() as tmp, patch.dict(os.environ, {
            "ASSISTANT_OPENCODE_BIN": sys.executable, "ASSISTANT_EXTRA_PATH": "/example/bin:/other/bin",
            "XDG_RUNTIME_DIR": tmp,
        }):
            bins = CliBinaries(codex="python3")
            self.assertTrue(bins.is_available("opencode"))
            self.assertTrue(bins.is_available("codex"))
            argv, _, env, _ = build_cli_invocation(resolve_route(None), "message", None, bins)
            self.assertEqual(argv[0], sys.executable)
            self.assertTrue(env["PATH"].endswith("/.local/bin:/example/bin:/other/bin:" + BASE_SAFE_PATH))
            bins.opencode = tmp
            self.assertFalse(bins.is_available("opencode"))

    def test_custom_routes_and_default(self):
        from assistant_runner.routes import load_routes
        with tempfile.TemporaryDirectory() as tmp, patch.dict(os.environ, {}):
            path = Path(tmp, "routes.json")
            row = dict(cli="opencode", model="demo", provider="demo", label="Model", cacheTtlSec=42, verified=False)
            path.write_text(json.dumps([dict(row, id="one", default=True), dict(row, id="two", default=False)]))
            os.environ.update(ASSISTANT_ROUTES_FILE=str(path), ASSISTANT_DEFAULT_ROUTE="two")
            routes, default = load_routes()
            self.assertEqual(default, "two")
            self.assertEqual([r.default for r in routes], [False, True])
            self.assertEqual(routes[0].cache_ttl_sec, 42)
            os.environ["ASSISTANT_DEFAULT_ROUTE"] = "missing"
            self.assertEqual(load_routes()[1], "one")
            path.write_text("[]")
            with self.assertRaises(ValueError):
                load_routes()

    def test_credential_precedence_and_static_prompt_snapshot(self):
        from assistant_runner.context import build_compact_prompt, build_static_layer_0
        with tempfile.TemporaryDirectory() as tmp, patch.dict(os.environ, {}):
            cfg, appendix = Path(tmp, "credentials.json"), Path(tmp, "append.txt")
            cfg.write_text(json.dumps({"mcpKey": TEST_KEY}))
            cfg.chmod(0o600)
            appendix.write_text("file rule")
            os.environ.update(AIDESK_ORIGIN="https://example.org/", ASSISTANT_WORKDIR=tmp,
                              ASSISTANT_SYSTEM_PROMPT_APPEND_FILE=str(appendix), ASSISTANT_SYSTEM_PROMPT_APPEND="env rule")
            key, origin, ws = load_runner_credentials(cfg)
            self.assertEqual((origin, ws), ("https://example.org", tmp))
            cfg.write_text(json.dumps(dict(mcpKey=key, aideskOrigin="https://example.net/", workspaceRoot="/workspace")))
            self.assertEqual(load_runner_credentials(cfg)[1:], ("https://example.net", "/workspace"))
            daemon = BeatsDaemon(bff=BffClient(origin, key), workdir=ws)
            appendix.unlink()
            prefix = build_static_layer_0(origin, "file rule\nenv rule")
            self.assertIn("https://example.org/ai-desk/", prefix)
            self.assertNotIn("visuhive.com", prefix)
            plan = build_prompt_plan(route=resolve_route(None), user_text="", run_id="r", session_doc={},
                                     board_doc={}, staged_attachments=[{"fileId": "f"}], **daemon.prompt_options)
            self.assertTrue(plan.prompt.startswith(prefix))
            self.assertIn(tmp + "/temp/", plan.prompt)
            self.assertIn(origin + "/ai-desk/file/", plan.prompt)
            self.assertTrue(build_compact_prompt([], "old", "board", **daemon.prompt_options).startswith(prefix))


class ContextAndCacheTests(unittest.TestCase):
    def test_default_route_is_opencode_deepseek_flash(self):
        r = resolve_route(None)
        self.assertEqual(r.id, "opencode:deepseek/deepseek-flash#high")
        self.assertEqual(r.effort, "high")
        self.assertEqual(r.cli, "opencode")
        self.assertEqual(r.model, "deepseek/deepseek-flash")
        self.assertEqual(r.cache_ttl_sec, 12 * 3600)

    def test_cold_start_starts_with_static_layer_0_without_timestamp_prefix(self):
        r = resolve_route("opencode:deepseek/deepseek-flash")
        plan = build_prompt_plan(
            route=r,
            user_text="你好，帮我看下今天安排",
            run_id="run_1",
            session_doc={"messages": []},
            board_doc={"content": "- 偏好：简洁直接\n- 当前主线：AI Desk"},
            now_epoch=1798218000.0,
        )
        self.assertIsNone(plan.resume_session_id)
        self.assertTrue(plan.prompt.startswith(STATIC_LAYER_0))
        self.assertIn("全局态势板 (Board)", plan.prompt)
        self.assertIn("你好，帮我看下今天安排", plan.prompt)

    def test_warm_resume_within_cache_ttl_and_expiry_cutoff(self):
        agy_neon = resolve_route("agy:gemini-4-neon-medium")
        ds = resolve_route("opencode:deepseek/deepseek-flash")
        claude = resolve_route("claude:sonnet")

        base_epoch = 1798218000.0
        base_iso = "2026-12-25T17:00:00Z"  # matches 1798218000

        sdoc = {
            "cliSessions": {
                agy_neon.id: {"sessionId": "conv_neon_1", "lastActiveAt": base_iso, "turnCount": 2, "lastSeenMessageId": "m2"},
                ds.id: {"sessionId": "ses_ds_1", "lastActiveAt": base_iso, "turnCount": 5, "lastSeenMessageId": "m2"},
                claude.id: {"sessionId": "cid_cl_1", "lastActiveAt": base_iso, "turnCount": 1, "lastSeenMessageId": "m2"},
            },
            "messages": [
                {"id": "m1", "role": "user", "content": "第一句"},
                {"id": "m2", "role": "assistant", "content": "第一答", "status": "done"},
            ],
        }

        # After 10 minutes (600s): Claude (>270s) expires -> new session; agy (<3600s) & DeepSeek (<12h) warm resume!
        t_10m = base_epoch + 600
        self.assertIsNone(
            build_prompt_plan(route=claude, user_text="继续", run_id="r", session_doc=sdoc, board_doc={}, now_epoch=t_10m).resume_session_id
        )
        self.assertEqual(
            build_prompt_plan(route=agy_neon, user_text="继续", run_id="r", session_doc=sdoc, board_doc={}, now_epoch=t_10m).resume_session_id,
            "conv_neon_1",
        )
        self.assertEqual(
            build_prompt_plan(route=ds, user_text="继续", run_id="r", session_doc=sdoc, board_doc={}, now_epoch=t_10m).resume_session_id,
            "ses_ds_1",
        )

        hot = build_prompt_plan(route=ds, user_text="用户新问题", run_id="r", session_doc=sdoc,
                                board_doc={}, now_epoch=t_10m, board_external_changes={
                                    "fromVersion": 1, "toVersion": 2, "latestText": "新" * 7900 + "末尾",
                                    "commits": [{"version": 2, "summary": "调整", "writer": {"kind": "dreamer"},
                                                 "diff": "-before\n+after"}],
                                })
        self.assertEqual(hot.resume_session_id, "ses_ds_1")
        for part in ("<shareboard_external_changes>", "dreamer", "调整", "-before\n+after", "末尾"):
            self.assertIn(part, hot.prompt)
        self.assertLess(hot.prompt.index("</shareboard_external_changes>"), hot.prompt.index("用户新问题"))

        # After 2 hours (7200s): agy (>3600s) expires -> new session; DeepSeek (<12h) still warm resumes!
        t_2h = base_epoch + 7200
        self.assertIsNone(
            build_prompt_plan(route=agy_neon, user_text="继续", run_id="r", session_doc=sdoc, board_doc={}, now_epoch=t_2h).resume_session_id
        )
        self.assertEqual(
            build_prompt_plan(route=ds, user_text="继续", run_id="r", session_doc=sdoc, board_doc={}, now_epoch=t_2h).resume_session_id,
            "ses_ds_1",
        )

    def test_cross_cli_switch_injects_missed_turns_delta_on_warm_resume(self):
        ds = resolve_route("opencode:deepseek/deepseek-flash")
        base_iso = "2026-12-25T17:00:00Z"
        sdoc = {
            "cliSessions": {
                ds.id: {"sessionId": "ses_ds_1", "lastActiveAt": base_iso, "turnCount": 1, "lastSeenMessageId": "m2"},
            },
            "messages": [
                {"id": "m1", "role": "user", "content": "DeepSeek你好"},
                {"id": "m2", "role": "assistant", "content": "你好！", "status": "done", "route": ds.id},
                {"id": "m3", "role": "user", "content": "切到Neon问个架构问题"},
                {"id": "m4", "role": "assistant", "content": "Neon建议采用三层缓存。", "status": "done", "route": "agy:gemini-4-neon-medium", "routeLabel": "Gemini Neon"},
            ],
        }
        plan = build_prompt_plan(
            route=ds,
            user_text="切回DeepSeek，刚才Neon说的三层缓存怎么落地？",
            run_id="run_5",
            session_doc=sdoc,
            board_doc={},
            now_epoch=1798218000.0 + 120,
        )
        self.assertEqual(plan.resume_session_id, "ses_ds_1")
        self.assertEqual(plan.reason, "warm_resume_with_delta")
        self.assertIn("<cross_cli_sync>", plan.prompt)
        self.assertIn("Neon建议采用三层缓存。", plan.prompt)
        sdoc["messages"][-1]["fileSummaries"] = [{"fileId": "file_test", "summary": "文件中的三层架构"}]
        for fresh in (False, True):
            plan = build_prompt_plan(route=ds, user_text="继续", run_id="run_5", session_doc=sdoc,
                                     board_doc={}, force_new_session=fresh, now_epoch=1798218120.0)
            self.assertIn("file_test: 文件中的三层架构", plan.prompt)
        self.assertIn("文件中的三层架构", build_compact_prompt(sdoc["messages"], "", ""))

    def test_file_summary_trailers(self):
        attachments = [{"fileId": "file_test"}, {"fileId": "file_more"}]
        tag = '<file_summary file_id="file_test">示例</file_summary>'
        for example in (f"示例：{tag}", f"```xml\n{tag}\n```", f"~~~\n{tag}", f"{tag}\n正文"):
            self.assertEqual(extract_file_summaries(example, attachments), (example, []))
        reply = (f"正文\n{tag}\n{tag}\n" + tag.replace("file_test", "file_fake")
                 + '\n<file_summary id="file_more">' + "字" * 1050 + "</file_summary>")
        text, summaries = extract_file_summaries(reply, attachments)
        self.assertEqual(text, "正文")
        self.assertEqual(summaries, [{"fileId": "file_test", "summary": "示例"},
                                     {"fileId": "file_more", "summary": "字" * 1000}])
        stream = SummaryDeltaFilter()
        self.assertEqual("".join(stream.feed(c) for c in reply), "正文\n")

    def test_board_and_compact_extraction(self):
        txt, board, summary = extract_board_update("这是正常回复。\n<board_update>\n- 新目标：上线 3A\n</board_update>")
        self.assertIsNone(summary)
        quoted = '示例 `<board_update summary="foo">X</board_update>`'
        self.assertEqual(extract_board_update(quoted), (quoted, None, None))
        self.assertEqual(extract_board_update(quoted + '\n<board_update summary="实际更新">Y</board_update>'),
                         (quoted, "Y", "实际更新"))
        self.assertEqual(txt, "这是正常回复。")
        self.assertEqual(board, "- 新目标：上线 3A")
        cs = extract_compact_summary("<compact_summary>浓缩摘要123</compact_summary>\n<board_update>B</board_update>")
        self.assertEqual(cs, "浓缩摘要123")

    def test_board_extraction_ignores_inline_and_fenced_mentions(self):
        # Inline `<board_update>` in prose must NOT swallow text up to trailing real block
        reply = (
            "- 禁用后台 `<board_update>` 直写、以及并行调度。\n"
            "- 第二段正文必须完整保留。\n\n"
            "<board_update>\n# 全局态势板\n- 干净内容\n</board_update>\n"
        )
        txt, board, summary = extract_board_update(reply)
        self.assertEqual(
            txt,
            "- 禁用后台 `<board_update>` 直写、以及并行调度。\n- 第二段正文必须完整保留。",
        )
        self.assertEqual(board, "# 全局态势板\n- 干净内容")

        # Fenced example without trailing real block must not be extracted
        fenced = "用法示例：\n```xml\n<board_update>\n示例\n</board_update>\n```\n以上。"
        txt2, board2, _ = extract_board_update(fenced)
        self.assertEqual(txt2, fenced)
        self.assertIsNone(board2)

        # Inline `<compact_summary>` mention before real block
        cs_reply = "关于 `<compact_summary>` 标签：\n<compact_summary>\n真实摘要\n</compact_summary>\n<board_update>B</board_update>"
        self.assertEqual(extract_compact_summary(cs_reply), "真实摘要")

    def test_dual_board_updates_and_secret_prompt_plan(self):
        # 1. Both blocks: <secret_board_update> then <board_update>
        raw1 = (
            "已完成清理并记入私密板。\n"
            '<secret_board_update summary="记录敏感">私密长期备忘</secret_board_update>\n'
            '<board_update summary="清理泄露">干净普通板</board_update>\n'
        )
        self.assertEqual(
            extract_board_updates(raw1),
            ("已完成清理并记入私密板。", "干净普通板", "清理泄露", "私密长期备忘", "记录敏感"),
        )

        # 2. Reverse order: <board_update> then <secret_board_update>
        raw2 = (
            "反向顺序也支持。\n"
            '<board_update summary="脱敏进展">公开进展</board_update>\n'
            '<secret_board_update summary="敏感细节">私有详情</secret_board_update>\n'
        )
        self.assertEqual(
            extract_board_updates(raw2),
            ("反向顺序也支持。", "公开进展", "脱敏进展", "私有详情", "敏感细节"),
        )

        # 3. Single secret block & fenced mention protection
        raw3 = (
            "示例：\n```xml\n<secret_board_update>示例</secret_board_update>\n```\n"
            '<secret_board_update summary="单块更新">仅私密</secret_board_update>'
        )
        cleaned3, pub3, pub_s3, sec3, sec_s3 = extract_board_updates(raw3)
        self.assertIn("```xml", cleaned3)
        self.assertIsNone(pub3)
        self.assertIsNone(pub_s3)
        self.assertEqual(sec3, "仅私密")
        self.assertEqual(sec_s3, "单块更新")

        # 4. Inline mentions without trailing block remain intact
        fenced_only = "说明：使用 `<secret_board_update>` 更新私密板。\n```xml\n<board_update>X</board_update>\n```"
        self.assertEqual(extract_board_updates(fenced_only), (fenced_only, None, None, None, None))

        # 5. Secret prompt plan injects both boards, both external changes, private rules, and secret fileSummaries
        ds = resolve_route("opencode:deepseek/deepseek-flash")
        sdoc = {
            "interactEpoch": 1,
            "compactCursor": 0,
            "cliSessions": {
                ds.id: {"sessionId": "ses_existing", "lastActiveAt": "2026-12-25T17:00:00Z", "turnCount": 1, "lastSeenMessageId": "m2"},
            },
            "messages": [
                {"id": "m1", "runId": "r1", "role": "user", "content": "历史私密提问", "secret": True},
                {"id": "m2", "runId": "r1", "role": "assistant", "content": "历史私密回答", "secret": True, "status": "done",
                 "fileSummaries": [{"fileId": "file_sec1", "summary": "私密文件摘要内容"}]},
            ],
        }
        sec_plan = build_prompt_plan(
            route=ds,
            user_text="请清理普通板里的敏感词",
            run_id="r2",
            session_doc=sdoc,
            board_doc={"text": "旧普通板-误含敏感词"},
            board_external_changes={"fromVersion": 1, "toVersion": 2, "latestText": "旧普通板-误含敏感词",
                                    "commits": [{"version": 2, "summary": "web", "diff": "+误含敏感词"}]},
            is_secret_turn=True,
            secret_board_doc={"text": "既有私密板内容"},
            secret_board_external_changes={"fromVersion": 0, "toVersion": 1, "latestText": "既有私密板内容",
                                           "commits": [{"version": 1, "summary": "init", "diff": "+既有私密板内容"}]},
            now_epoch=1798218060.0,
        )
        self.assertIsNone(sec_plan.resume_session_id)
        for token in (
            "## 私密态势板 (Private Board，仅私密模式可见)",
            "既有私密板内容",
            "<secretboard_external_changes>",
            "## 普通态势板 (Public Board，普通模式及跨助手可见)",
            "旧普通板-误含敏感词",
            "<shareboard_external_changes>",
            "<secret_board_update",
            "<board_update",
            "历史私密提问",
            "私密文件摘要内容",
            "visuhive_assistant_history",
            "完整私密原文",
        ):
            self.assertIn(token, sec_plan.prompt)
        # Ensure normal changes are not duplicated outside Layer 1 on secret turns
        self.assertEqual(sec_plan.prompt.count("<shareboard_external_changes>"), 1)

        # 6. Normal prompt plan never injects secretBoard or secret fileSummaries
        norm_plan = build_prompt_plan(
            route=ds,
            user_text="普通问题",
            run_id="r3",
            session_doc=sdoc,
            board_doc={"text": "普通板"},
            is_secret_turn=False,
            secret_board_doc={"text": "绝不出现"},
            secret_board_external_changes={"fromVersion": 0, "toVersion": 1, "latestText": "绝不出现"},
            force_new_session=True,
            now_epoch=1798218060.0,
        )
        for forbidden in ("绝不出现", "私密态势板", "私密文件摘要内容", "<secret_board_update", "secretboard_external_changes", "完整私密原文"):
            self.assertNotIn(forbidden, norm_plan.prompt)


class ParsersAndQuotaTests(unittest.TestCase):
    def test_quota_parser_and_dual_safety_floors(self):
        sample = json.dumps({
            "status": "SUCCESS",
            "command": {
                "data": {
                    "groups": [
                        {
                            "name": "Gemini Models",
                            "buckets": [
                                {"id": "gemini-weekly", "window": "weekly", "remaining_fraction": 0.32, "reset_time": "2026-12-27T05:35:58Z"},
                                {"id": "gemini-5h", "window": "5h", "remaining_fraction": 0.71, "reset_time": "2026-12-25T19:44:10Z"},
                            ],
                        }
                    ]
                }
            },
        })
        qc = QuotaChecker(weekly_floor=0.15, five_hour_floor=0.20)
        snap = qc.parse_usage_json("spinner...\n" + sample)
        self.assertAlmostEqual(snap.gemini_weekly_remaining, 0.32)
        self.assertAlmostEqual(snap.gemini_5h_remaining, 0.71)
        self.assertEqual(qc.check_agy_allowed(snap), (True, ""))

        low_weekly = QuotaSnapshot(gemini_weekly_remaining=0.149, gemini_5h_remaining=0.80)
        ok, why = qc.check_agy_allowed(low_weekly)
        self.assertFalse(ok)
        self.assertIn("15%", why)

        low_5h = QuotaSnapshot(gemini_weekly_remaining=0.35, gemini_5h_remaining=0.19)
        ok2, why2 = qc.check_agy_allowed(low_5h)
        self.assertFalse(ok2)
        self.assertIn("20%", why2)

    def test_codex_error_messages(self):
        for payload, expected in [
            ({"type": "error", "message": "thread not found"}, "thread not found"),
            ({"type": "turn.failed", "error": {"message": "nested"}}, "nested"),
            ({"type": "error", "error": "other"}, "other"),
        ]:
            with self.subTest(payload=payload):
                parser = StreamParser("codex")
                parser.feed_line(json.dumps(payload))
                result = parser.build_result(1, "")
                self.assertEqual(result.status, "error")
                self.assertEqual(result.error, expected)

    def test_all_four_cli_ndjson_parsers(self):
        # 1. OpenCode
        p_oc = StreamParser("opencode")
        deltas = []
        p_oc.feed_line('{"type":"step_start","sessionID":"ses_123"}', on_delta=deltas.append)
        p_oc.feed_line('{"type":"text","sessionID":"ses_123","part":{"type":"text","text":"你好 DeepSeek"}}', on_delta=deltas.append)
        p_oc.feed_line('{"type":"step_finish","part":{"tokens":{"input":10,"output":4},"cost":0.0001}}', on_delta=deltas.append)
        r_oc = p_oc.build_result(0, "")
        self.assertEqual((r_oc.status, r_oc.content, r_oc.session_id), ("done", "你好 DeepSeek", "ses_123"))

        # 2. Antigravity (agy)
        p_agy = StreamParser("agy")
        d_agy = []
        p_agy.feed_line('{"event":"init","conversation_id":"conv_abc"}', on_delta=d_agy.append)
        p_agy.feed_line('{"event":"step_update","step_update":{"step_type":"agent_response","text_delta":"Hello "}}', on_delta=d_agy.append)
        p_agy.feed_line('{"event":"step_update","step_update":{"step_type":"agent_response","text_delta":"Neon"}}', on_delta=d_agy.append)
        p_agy.feed_line('{"event":"result","result":{"conversation_id":"conv_abc","status":"SUCCESS","response":"Hello Neon"}}', on_delta=d_agy.append)
        r_agy = p_agy.build_result(0, "")
        self.assertEqual((r_agy.status, r_agy.content, r_agy.session_id), ("done", "Hello Neon", "conv_abc"))

        # 3. Claude Code
        p_cl = StreamParser("claude", initial_session_id="uuid_cl")
        p_cl.feed_line('{"type":"assistant","session_id":"uuid_cl","message":{"content":[{"type":"text","text":"Claude OK"}]}}')
        p_cl.feed_line('{"type":"result","subtype":"success","is_error":false,"result":"Claude OK","session_id":"uuid_cl"}')
        r_cl = p_cl.build_result(0, "")
        self.assertEqual((r_cl.status, r_cl.content, r_cl.session_id), ("done", "Claude OK", "uuid_cl"))

        # 4. Codex
        p_cx = StreamParser("codex")
        p_cx.feed_line('{"type":"thread.started","thread_id":"thr_999"}')
        p_cx.feed_line('{"type":"item.completed","item":{"type":"agent_message","text":"Codex OK"}}')
        p_cx.feed_line('{"type":"turn.completed","usage":{"input_tokens":50,"output_tokens":5}}')
        r_cx = p_cx.build_result(0, "")
        self.assertEqual((r_cx.status, r_cx.content, r_cx.session_id), ("done", "Codex OK", "thr_999"))


class EndToEndMockDaemonTests(unittest.TestCase):
    def test_stdin_privacy_cancel_and_beats_e2e_loop(self):
        with tempfile.TemporaryDirectory() as tmp:
            # Create fake opencode and fake agy scripts verifying prompt is NOT in argv and comes from stdin
            fake_oc = os.path.join(tmp, "fake_opencode")
            with open(fake_oc, "w", encoding="utf-8") as fh:
                fh.write(
                    "#!/usr/bin/env python3\n"
                    "import json, sys\n"
                    "assert 'SECRET_PROMPT_TEXT' not in ' '.join(sys.argv), 'Prompt leaked in argv!'\n"
                    "stdin_txt = sys.stdin.read()\n"
                    "assert 'SECRET_PROMPT_TEXT' in stdin_txt\n"
                    "print(json.dumps({'type':'text','sessionID':'ses_mock_1','part':{'type':'text','text':'Reply from DeepSeek\\n<board_update>- 记住偏好A</board_update>'}}), flush=True)\n"
                    "print(json.dumps({'type':'step_finish','part':{'tokens':{'input':12,'output':6}}}), flush=True)\n"
                )
            os.chmod(fake_oc, 0o755)

            fake_agy = os.path.join(tmp, "fake_agy")
            with open(fake_agy, "w", encoding="utf-8") as fh:
                fh.write(
                    "#!/usr/bin/env python3\n"
                    "import json, sys\n"
                    "if 'usage' in sys.argv:\n"
                    "    print(json.dumps({'command':{'data':{'groups':[{'name':'Gemini Models','buckets':[{'id':'gemini-weekly','remaining_fraction':0.30},{'id':'gemini-5h','remaining_fraction':0.70}]}]}}}))\n"
                    "    sys.exit(0)\n"
                    "line = json.loads(sys.stdin.readline())\n"
                    "print(json.dumps({'event':'init','conversation_id':'conv_mock_9'}), flush=True)\n"
                    "print(json.dumps({'event':'step_update','step_update':{'step_type':'agent_response','text_delta':'Neon OK: ' + line['message']['content'][-18:]}}), flush=True)\n"
                    "print(json.dumps({'event':'result','result':{'conversation_id':'conv_mock_9','status':'SUCCESS','response':'done'}}), flush=True)\n"
                )
            os.chmod(fake_agy, 0o755)

            creds_file = os.path.join(tmp, "credentials.json")
            # Start local mock BFF HTTP server
            events_received = []
            completions_received = []
            jobs_queue = [
                {
                    "kind": "turn",
                    "runId": "run_ds_1",
                    "assistantMessageId": "msg_a1",
                    "route": DEFAULT_ROUTE_ID,
                    "userMessage": {"id": "msg_u1", "content": "你好 SECRET_PROMPT_TEXT"},
                    "session": {"messages": []},
                    "board": {"content": ""},
                },
                {
                    "kind": "turn",
                    "runId": "run_agy_2",
                    "assistantMessageId": "msg_a2",
                    "route": "agy:gemini-4-neon-medium",
                    "userMessage": {"id": "msg_u2", "content": "切换Neon测试"},
                    "session": {"messages": []},
                    "board": {"content": "- 记住偏好A"},
                },
            ]

            class Handler(BaseHTTPRequestHandler):
                def log_message(self, fmt, *args):
                    return

                def do_POST(self):
                    auth = self.headers.get("Authorization", "")
                    if auth != "Bearer " + TEST_KEY:
                        self.send_response(401)
                        self.end_headers()
                        return
                    length = int(self.headers.get("Content-Length", "0"))
                    body = json.loads(self.rfile.read(length).decode("utf-8"))
                    if self.path.endswith("/poll"):
                        job = jobs_queue.pop(0) if jobs_queue else None
                        out = {"ok": True, "job": job}
                    elif self.path.endswith("/event"):
                        events_received.append(body)
                        out = {"ok": True, "cancelRequested": False}
                    elif self.path.endswith("/complete"):
                        completions_received.append(body)
                        out = {"ok": True}
                    else:
                        out = {"ok": False}
                    raw = json.dumps(out).encode("utf-8")
                    self.send_response(200)
                    self.send_header("Content-Type", "application/json")
                    self.send_header("Content-Length", str(len(raw)))
                    self.end_headers()
                    self.wfile.write(raw)

            srv = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
            port = srv.server_address[1]
            t = threading.Thread(target=srv.serve_forever, daemon=True)
            t.start()

            try:
                with open(creds_file, "w", encoding="utf-8") as fh:
                    json.dump(
                        {
                            "mcpKey": TEST_KEY,
                            "aideskOrigin": f"http://127.0.0.1:{port}",
                            "workspaceRoot": tmp,
                        },
                        fh,
                    )
                os.chmod(creds_file, stat.S_IRUSR | stat.S_IWUSR)
                mcp_key, origin, ws = load_runner_credentials(creds_file)

                lock = ExclusiveLock(os.path.join(tmp, "beats.lock"))
                lock.acquire()
                with self.assertRaises(RuntimeError):
                    ExclusiveLock(os.path.join(tmp, "beats.lock")).acquire()

                bins = CliBinaries(opencode=fake_oc, agy=fake_agy, claude="/nonexistent", codex="/nonexistent")
                qc = QuotaChecker(agy_bin=fake_agy, weekly_floor=0.15, five_hour_floor=0.20)
                daemon = BeatsDaemon(bff=BffClient(origin, mcp_key), workdir=ws, bins=bins, quota_checker=qc, poll_timeout_ms=50)

                async def _drive():
                    task = asyncio.create_task(daemon.run_forever())
                    for _ in range(80):
                        if len(completions_received) >= 2:
                            break
                        await asyncio.sleep(0.05)
                    daemon.stop()
                    await asyncio.wait_for(task, timeout=3.0)

                asyncio.run(_drive())
                lock.release()

                self.assertEqual(len(completions_received), 2)
                c1, c2 = completions_received
                self.assertEqual(c1["status"], "done")
                self.assertEqual(c1["content"], "Reply from DeepSeek")
                self.assertEqual(c1["boardUpdate"], "- 记住偏好A")
                self.assertEqual(c1["cliSessionUpdate"]["sessionId"], "ses_mock_1")

                self.assertEqual(c2["status"], "done")
                self.assertEqual(c2["routeUsed"], "agy:gemini-4-neon-medium")
                self.assertIn("Neon OK:", c2["content"])
                self.assertEqual(c2["cliSessionUpdate"]["sessionId"], "conv_mock_9")

                # Verify cancel propagation kills subprocess group cleanly
                slow_cli = os.path.join(tmp, "slow_cli")
                with open(slow_cli, "w", encoding="utf-8") as fh:
                    fh.write("#!/usr/bin/env python3\nimport time, sys\nsys.stdin.read()\ntime.sleep(30)\n")
                os.chmod(slow_cli, 0o755)
                cancel_res = asyncio.run(
                    run_cli_turn(
                        route=resolve_route(DEFAULT_ROUTE_ID),
                        prompt="long task",
                        resume_session_id=None,
                        workdir=tmp,
                        bins=CliBinaries(opencode=slow_cli),
                        should_cancel=lambda: True,
                        timeout_sec=5.0,
                    )
                )
                self.assertEqual(cancel_res.status, "canceled")
            finally:
                srv.shutdown()
                srv.server_close()


class ScheduleMigrationAndHarnessTests(unittest.TestCase):
    def test_claude_invocation_disallows_builtin_schedule_tools(self):
        from assistant_runner.adapters import build_cli_invocation

        argv, _stdin, _env, _sid = build_cli_invocation(
            route=resolve_route("claude:sonnet"),
            prompt="hello",
            resume_session_id=None,
            bins=CliBinaries(),
        )
        self.assertIn("--disallowedTools", argv)
        idx = argv.index("--disallowedTools")
        disallowed = argv[idx + 1]
        for tool_name in ("CronCreate", "CronDelete", "CronList", "ScheduleWakeup", "RemoteTrigger"):
            self.assertIn(tool_name, disallowed)

    def test_opencode_and_agy_migration_idempotent_and_deactivates_sources(self):
        import sqlite3
        from assistant_runner.migration import (
            migrate_external_automations,
            scan_agy_schedule_sidecars,
            scan_opencode_automations,
        )

        with tempfile.TemporaryDirectory() as tmp:
            db_path = os.path.join(tmp, "opencode.db")
            conn = sqlite3.connect(db_path)
            conn.execute(
                "CREATE TABLE automation ("
                "id TEXT PRIMARY KEY, name TEXT, trigger TEXT, tz TEXT, action TEXT, "
                "status TEXT, next_due_at INTEGER, last_outcome TEXT, last_output TEXT, time_created INTEGER)"
            )
            conn.execute(
                "INSERT INTO automation VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
                (
                    "aut_wake_1",
                    "测试提醒",
                    json.dumps({"type": "at", "at": "2026-12-27T09:00", "tz": "Asia/Tokyo"}),
                    "Asia/Tokyo",
                    json.dumps({"type": "prompt", "prompt": "09:00 JST 测试提醒"}),
                    "active",
                    1798329600000,
                    None,
                    None,
                    1798263814840,
                ),
            )
            conn.execute(
                "INSERT INTO automation VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
                (
                    "aut_done_2",
                    "已完成任务",
                    json.dumps({"type": "cron", "cron": "0 8 * * *"}),
                    "Asia/Tokyo",
                    json.dumps({"type": "prompt", "prompt": "ignored"}),
                    "done",
                    None,
                    "fired",
                    "ok",
                    1798000000000,
                ),
            )
            conn.commit()
            conn.close()

            sidecars_dir = os.path.join(tmp, "sidecars")
            os.makedirs(os.path.join(sidecars_dir, "morning-brief"), exist_ok=True)
            with open(os.path.join(sidecars_dir, "morning-brief", "sidecar.json"), "w", encoding="utf-8") as fh:
                json.dump(
                    {
                        "name": "Morning Brief",
                        "builtin": "schedule",
                        "args": ["CRON_TZ=Asia/Tokyo 30 8 * * *", "agentapi", "new-conversation", "--", "汇总今日日程"],
                    },
                    fh,
                )

            imported_payloads = []

            class FakeBff:
                async def post(self, endpoint, payload, timeout=20.0):
                    self.last_endpoint = endpoint
                    imported_payloads.append(payload)
                    return {
                        "ok": True,
                        "imported": [{"sourceRef": it["sourceRef"]} for it in payload["items"]],
                        "skipped": [],
                    }

            class FullBff:
                async def post(self, endpoint, payload, timeout):
                    return {"ok": True, "imported": [], "skipped": [
                        {"sourceRef": it["sourceRef"], "reason": "limit_exceeded"} for it in payload["items"]
                    ]}

            full = asyncio.run(migrate_external_automations(
                FullBff(), opencode_db_path=db_path, agy_sidecars_dir=sidecars_dir))
            self.assertEqual(full["deactivated"], 0)
            res = asyncio.run(
                migrate_external_automations(
                    FakeBff(),
                    opencode_db_path=db_path,
                    agy_sidecars_dir=sidecars_dir,
                )
            )
            self.assertEqual(res["scanned"], 2)
            self.assertEqual(res["imported"], 2)
            self.assertEqual(res["deactivated"], 2)

            # Verify OpenCode row was paused & agy sidecar moved
            self.assertEqual(scan_opencode_automations(db_path), [])
            self.assertEqual(scan_agy_schedule_sidecars(sidecars_dir), [])
            self.assertTrue(os.path.isdir(os.path.join(tmp, "sidecars.migrated", "morning-brief")))

            conn = sqlite3.connect(db_path)
            st, out = conn.execute("SELECT status, last_output FROM automation WHERE id='aut_wake_1'").fetchone()
            conn.close()
            self.assertEqual(st, "paused")
            self.assertIn("Migrated", out)

    def test_schedule_cooldown_prunes_expired_and_removed_ids(self):
        with tempfile.TemporaryDirectory() as tmp:
            daemon = BeatsDaemon(bff=BffClient("https://example.org", TEST_KEY), workdir=tmp)
            daemon._update_schedules([{"id": "due", "status": "active", "nextRunAt": "1970-01-01T00:00:05Z"}])
            daemon._triggered_cooldown = {"due": 30.0, "removed": 60.0}
            self.assertIsNone(daemon._find_due_schedule(29.0))
            self.assertEqual(daemon._triggered_cooldown, {"due": 30.0})
            self.assertEqual(daemon._find_due_schedule(30.0)["id"], "due")
            self.assertEqual(daemon._triggered_cooldown, {})

    def test_beats_daemon_triggers_due_schedule_and_executes_job(self):
        with tempfile.TemporaryDirectory() as tmp:
            fake_oc = os.path.join(tmp, "fake_oc")
            with open(fake_oc, "w", encoding="utf-8") as fh:
                fh.write(
                    "#!/usr/bin/env python3\n"
                    "import json, sys\n"
                    "sys.stdin.read()\n"
                    "print(json.dumps({'type':'session','sessionID':'ses_sched_1'}), flush=True)\n"
                    "print(json.dumps({'type':'text','part':{'text':'早安！10:00 会议提醒'}}), flush=True)\n"
                )
            os.chmod(fake_oc, 0o755)

            triggered_ids = []
            completions = []
            schedule_state = [
                {
                    "id": "sched_morning_1",
                    "title": "09:00 会议通知",
                    "status": "active",
                    "nextRunAt": "2020-01-01T00:00:00Z",
                }
            ]

            class Handler(BaseHTTPRequestHandler):
                def log_message(self, fmt, *args):
                    pass

                def do_POST(self):
                    length = int(self.headers.get("Content-Length", "0"))
                    body = json.loads(self.rfile.read(length).decode("utf-8"))
                    if self.path.endswith("/poll"):
                        resp = {"ok": True, "job": None, "schedules": list(schedule_state)}
                    elif self.path.endswith("/schedule/trigger"):
                        sid = body["scheduleId"]
                        triggered_ids.append(sid)
                        schedule_state[0]["status"] = "done"
                        schedule_state[0]["nextRunAt"] = None
                        resp = {
                            "ok": True,
                            "schedule": dict(schedule_state[0]),
                            "job": {
                                "kind": "turn",
                                "runId": "run_sched_1",
                                "route": DEFAULT_ROUTE_ID,
                                "assistantMessageId": "msg_sched_a1",
                                "userMessage": {"id": "msg_sched_u1", "content": "[计划任务] 09:00 会议通知"},
                                "session": {"messages": [], "cliSessions": {}},
                                "board": {"content": ""},
                            },
                        }
                    elif self.path.endswith("/event"):
                        resp = {"ok": True, "cancelRequested": False}
                    elif self.path.endswith("/complete"):
                        completions.append(body)
                        resp = {"ok": True}
                    else:
                        resp = {"ok": True}
                    raw = json.dumps(resp).encode("utf-8")
                    self.send_response(200)
                    self.send_header("Content-Type", "application/json")
                    self.send_header("Content-Length", str(len(raw)))
                    self.end_headers()
                    self.wfile.write(raw)

            srv = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
            port = srv.server_address[1]
            t = threading.Thread(target=srv.serve_forever, daemon=True)
            t.start()
            try:
                bff = BffClient(f"http://127.0.0.1:{port}", TEST_KEY)
                daemon = BeatsDaemon(
                    bff=bff,
                    workdir=tmp,
                    bins=CliBinaries(opencode=fake_oc),
                    quota_checker=QuotaChecker(agy_bin="/nonexistent/agy"),
                    poll_timeout_ms=1000,
                    enable_migration=False,
                )

                async def _drive():
                    task = asyncio.create_task(daemon.run_forever())
                    for _ in range(60):
                        if completions:
                            break
                        await asyncio.sleep(0.05)
                    daemon.stop()
                    await asyncio.wait_for(task, timeout=3.0)

                asyncio.run(_drive())
                self.assertEqual(triggered_ids, ["sched_morning_1"])
                self.assertEqual(len(completions), 1)
                self.assertEqual(completions[0]["status"], "done")
                self.assertIn("10:00 会议提醒", completions[0]["content"])
            finally:
                srv.shutdown()
                srv.server_close()


class AttachmentTieringAndCliAdapterTests(unittest.TestCase):
    def test_cli_invocations_with_tiered_attachments(self):
        from assistant_runner.adapters import build_cli_invocation

        with tempfile.TemporaryDirectory() as tmp:
            img_path = os.path.join(tmp, "chart.png")
            big_staged_path = os.path.join(tmp, "archive.zip")
            with open(img_path, "wb") as fh:
                fh.write(b"\x89PNG\r\n\x1a\nfake")
            with open(big_staged_path, "wb") as fh:
                fh.write(b"PK\x03\x04fakezip")

            attached = [
                {
                    "fileId": "file_img1",
                    "fileName": "chart.png",
                    "mimeType": "image/png",
                    "size": 1200,
                    "group": "temp",
                    "mode": "cli_attached",
                    "localPath": img_path,
                },
                {
                    "fileId": "file_zip2",
                    "fileName": "archive.zip",
                    "mimeType": "application/zip",
                    "size": 24 * 1024 * 1024,
                    "group": "temp",
                    "mode": "local_staged",
                    "localPath": big_staged_path,
                },
                {
                    "fileId": "file_huge3",
                    "fileName": "video.mp4",
                    "mimeType": "video/mp4",
                    "size": 400 * 1024 * 1024,
                    "group": "temp",
                    "mode": "cloud_only",
                    "localPath": "",
                },
            ]

            # 1. OpenCode only passes -f for cli_attached (never stuffs 24MB zip or 400MB video into -f)
            oc_argv, _, _, _ = build_cli_invocation(
                route=resolve_route("opencode:deepseek/deepseek-flash"),
                prompt="inspect",
                resume_session_id="ses_1",
                bins=CliBinaries(),
                attached_files=attached,
            )
            self.assertIn("-f", oc_argv)
            f_idx = oc_argv.index("-f")
            self.assertEqual(oc_argv[f_idx + 1], img_path)
            self.assertNotIn(big_staged_path, oc_argv)

            # 2. Antigravity (agy) passes --add-dir for staged directory
            agy_argv, _, _, _ = build_cli_invocation(
                route=resolve_route("agy:gemini-4-neon-medium"),
                prompt="inspect",
                resume_session_id=None,
                bins=CliBinaries(),
                attached_files=attached,
            )
            self.assertIn("--add-dir", agy_argv)
            self.assertIn(os.path.abspath(tmp), agy_argv)

            from dataclasses import replace
            # 3. Codex passes -i for images before trailing '-' (both fresh and resume)
            cx_argv, _, _, _ = build_cli_invocation(
                route=replace(resolve_route("codex:default"), unavailable_reason=""),
                prompt="inspect",
                resume_session_id="thr_1",
                bins=CliBinaries(),
                attached_files=attached,
            )
            self.assertIn("-i", cx_argv)
            self.assertEqual(cx_argv[cx_argv.index("-i") + 1], img_path)
            self.assertEqual(cx_argv[-2:], ["thr_1", "-"])

    def test_empty_text_image_turn_and_cross_cli_history_preservation(self):
        ds = resolve_route("opencode:deepseek/deepseek-flash")
        base_iso = "2026-12-27T05:00:00Z"
        sdoc = {
            "cliSessions": {
                ds.id: {"sessionId": "ses_ds_img", "lastActiveAt": base_iso, "turnCount": 1, "lastSeenMessageId": "m2"},
            },
            "messages": [
                {"id": "m1", "role": "user", "content": "你好"},
                {"id": "m2", "role": "assistant", "content": "在的", "status": "done", "route": ds.id},
                {
                    "id": "m3",
                    "role": "user",
                    "content": "",
                    "attachments": [
                        {"fileId": "file_abc", "fileName": "screen.png", "mimeType": "image/png", "size": 2048, "group": "temp"}
                    ],
                },
                {"id": "m4", "role": "assistant", "content": "图中是一张架构图。", "status": "done", "route": "agy:gemini-4-neon-medium"},
            ],
        }
        plan = build_prompt_plan(
            route=ds,
            user_text="",
            run_id="run_img_2",
            session_doc=sdoc,
            board_doc={},
            now_epoch=1798347600.0 + 60,
            staged_attachments=[
                {
                    "fileId": "file_def",
                    "fileName": "report.pdf",
                    "mimeType": "application/pdf",
                    "size": 100 * 1024 * 1024,
                    "group": "temp",
                    "mode": "cloud_only",
                    "localPath": "",
                }
            ],
        )
        # Image-only turn m3 must NOT be dropped from cross-CLI delta sync
        self.assertIn("screen.png", plan.prompt)
        self.assertIn("fileId=file_abc", plan.prompt)
        # Current empty-text attachment turn gets default guidance + <user_attachments>
        self.assertIn("<user_attachments>", plan.prompt)
        self.assertIn("report.pdf", plan.prompt)
        self.assertIn("visuhive_file_download", plan.prompt)
        self.assertIn("请查看上述上传的图片/文件并协助处理。", plan.prompt)

    def test_beats_daemon_downloads_chunked_attachments_and_skips_oversize_prestage(self):
        with tempfile.TemporaryDirectory() as tmp:
            fake_oc = os.path.join(tmp, "fake_oc_att")
            with open(fake_oc, "w", encoding="utf-8") as fh:
                fh.write(
                    "#!/usr/bin/env python3\n"
                    "import json, os, sys\n"
                    "argv = sys.argv[1:]\n"
                    "stdin_txt = sys.stdin.read()\n"
                    "assert '-f' in argv, f'missing -f in {argv}'\n"
                    "fpath = argv[argv.index('-f') + 1]\n"
                    "data = open(fpath, 'rb').read()\n"
                    "assert data == b'CHUNK0_DATA+CHUNK1_DATA', f'unexpected file bytes: {data!r}'\n"
                    "assert 'big_dataset.tar.gz' in stdin_txt and 'visuhive_file_download' in stdin_txt\n"
                    "print(json.dumps({'type':'text','sessionID':'ses_att_1','part':{'type':'text','text':'附件校验通过\\n<file_summary file_id=\"file_small_png\">示意图</file_summary>'}}), flush=True)\n"
                )
            os.chmod(fake_oc, 0o755)

            completions = []
            chunk_requests = []
            jobs_queue = [
                {
                    "kind": "turn",
                    "runId": "run_att_e2e",
                    "assistantMessageId": "msg_a_att",
                    "route": DEFAULT_ROUTE_ID,
                    "userMessage": {
                        "id": "msg_u_att",
                        "content": "",
                        "attachments": [
                            {
                                "fileId": "file_small_png",
                                "fileName": "../evil/diagram.png",
                                "mimeType": "image/png",
                                "size": 23,
                                "group": "temp",
                            },
                            {
                                "fileId": "file_huge_tar",
                                "fileName": "big_dataset.tar.gz",
                                "mimeType": "application/gzip",
                                "size": 200 * 1024 * 1024,
                                "group": "temp",
                            },
                        ],
                    },
                    "session": {"messages": []},
                    "board": {"content": ""},
                }
            ]

            class Handler(BaseHTTPRequestHandler):
                def log_message(self, fmt, *args):
                    pass

                def do_GET(self):
                    if self.headers.get("Authorization") != "Bearer " + TEST_KEY:
                        self.send_response(401)
                        self.end_headers()
                        return
                    chunk_requests.append(self.path)
                    if self.path == "/api/ai-desk/mcp-blobs/files/file_small_png/chunk/0":
                        payload = b"CHUNK0_DATA+"
                    elif self.path == "/api/ai-desk/mcp-blobs/files/file_small_png/chunk/1":
                        payload = b"CHUNK1_DATA"
                    else:
                        self.send_response(404)
                        self.end_headers()
                        return
                    self.send_response(200)
                    self.send_header("Content-Type", "application/octet-stream")
                    self.send_header("Content-Length", str(len(payload)))
                    self.send_header("x-vault-blob-chunk-count", "2")
                    self.send_header("x-vault-blob-size-plain", "23")
                    self.end_headers()
                    self.wfile.write(payload)

                def do_POST(self):
                    length = int(self.headers.get("Content-Length", "0"))
                    body = json.loads(self.rfile.read(length).decode("utf-8"))
                    if self.path.endswith("/poll"):
                        job = jobs_queue.pop(0) if jobs_queue else None
                        resp = {"ok": True, "job": job}
                    elif self.path.endswith("/complete"):
                        completions.append(body)
                        resp = {"ok": True}
                    else:
                        resp = {"ok": True, "cancelRequested": False}
                    raw = json.dumps(resp).encode("utf-8")
                    self.send_response(200)
                    self.send_header("Content-Type", "application/json")
                    self.send_header("Content-Length", str(len(raw)))
                    self.end_headers()
                    self.wfile.write(raw)

            srv = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
            port = srv.server_address[1]
            t = threading.Thread(target=srv.serve_forever, daemon=True)
            t.start()
            try:
                daemon = BeatsDaemon(
                    bff=BffClient(f"http://127.0.0.1:{port}", TEST_KEY),
                    workdir=tmp,
                    bins=CliBinaries(opencode=fake_oc),
                    quota_checker=QuotaChecker(agy_bin="/nonexistent"),
                    poll_timeout_ms=50,
                    enable_migration=False,
                )

                async def _drive():
                    task = asyncio.create_task(daemon.run_forever())
                    for _ in range(60):
                        if completions:
                            break
                        await asyncio.sleep(0.05)
                    daemon.stop()
                    await asyncio.wait_for(task, timeout=3.0)

                asyncio.run(_drive())
                self.assertEqual(len(completions), 1)
                self.assertEqual(completions[0]["status"], "done")
                self.assertEqual(completions[0]["content"], "附件校验通过")
                self.assertEqual(completions[0]["fileSummaries"], [{"fileId": "file_small_png", "summary": "示意图"}])
                # Verify path traversal "../evil/diagram.png" was sanitized into temp/inbox/run_att_e2e/diagram.png
                staged_file = os.path.join(tmp, "temp", "inbox", "run_att_e2e", "diagram.png")
                self.assertTrue(os.path.isfile(staged_file))
                # Verify 200 MiB archive was NOT auto-downloaded
                self.assertEqual(
                    chunk_requests,
                    [
                        "/api/ai-desk/mcp-blobs/files/file_small_png/chunk/0",
                        "/api/ai-desk/mcp-blobs/files/file_small_png/chunk/1",
                    ],
                )
            finally:
                srv.shutdown()
                srv.server_close()


class TestToolCallsDetailMode(unittest.TestCase):
    def test_stream_parser_collects_tool_calls_across_all_clis(self):
        from assistant_runner.adapters import StreamParser, normalize_tool_calls
        from assistant_runner.context import build_compact_prompt

        # OpenCode
        p_oc = StreamParser("opencode")
        p_oc.feed_line(json.dumps({
            "type": "tool_use",
            "part": {
                "callID": "oc1",
                "tool": "read",
                "state": {"status": "completed", "title": "notes.md", "time": {"start": 100, "end": 250}},
            },
        }))
        p_oc.feed_line(json.dumps({"type": "text", "part": {"text": "done"}}))
        r_oc = p_oc.build_result(0, "")
        self.assertEqual(r_oc.tool_calls, [{"name": "read", "id": "oc1", "status": "ok", "durationMs": 150, "summary": "notes.md"}])

        # agy
        p_agy = StreamParser("agy")
        p_agy.feed_line(json.dumps({
            "event": "step_update",
            "step_update": {"step_id": "a1", "step_type": "tool_call", "tool_name": "grep", "state": "COMPLETED", "duration_ms": 88, "summary": "foo"},
        }))
        p_agy.feed_line(json.dumps({"event": "result", "result": {"status": "SUCCESS", "response": "ok"}}))
        r_agy = p_agy.build_result(0, "")
        self.assertEqual(r_agy.tool_calls, [{"name": "grep", "id": "a1", "status": "ok", "durationMs": 88, "summary": "foo"}])

        # Claude
        p_cl = StreamParser("claude")
        p_cl.feed_line(json.dumps({
            "type": "assistant",
            "message": {"content": [{"type": "tool_use", "id": "cl1", "name": "Bash", "input": {"command": "ls -la"}}]},
        }))
        p_cl.feed_line(json.dumps({
            "type": "user",
            "message": {"content": [{"type": "tool_result", "tool_use_id": "cl1", "is_error": True, "content": "boom"}]},
        }))
        p_cl.feed_line(json.dumps({"type": "result", "subtype": "success", "result": "ok"}))
        r_cl = p_cl.build_result(0, "")
        self.assertEqual(r_cl.tool_calls, [{"name": "Bash", "id": "cl1", "status": "error", "summary": "boom"}])

        # Codex
        p_cx = StreamParser("codex")
        p_cx.feed_line(json.dumps({
            "type": "item.completed",
            "item": {"id": "cx1", "type": "command_execution", "command": "echo hi", "exit_code": 0, "duration_ms": 55},
        }))
        p_cx.feed_line(json.dumps({"type": "item.completed", "item": {"type": "agent_message", "text": "ok"}}))
        r_cx = p_cx.build_result(0, "")
        self.assertEqual(r_cx.tool_calls, [{"name": "command_execution", "id": "cx1", "status": "ok", "durationMs": 55, "summary": "echo hi"}])

        # Truncation > 30
        truncated = normalize_tool_calls([{"name": f"t{i}", "summary": "x" * 500} for i in range(34)])
        self.assertEqual(len(truncated), 30)
        self.assertEqual(len(truncated[0]["summary"]), 300)
        self.assertEqual(truncated[-1]["name"], "…（已截断）")
        self.assertIn("共省略 5 条", truncated[-1]["summary"])

        # Context compact prompt must NEVER include toolCalls
        prompt = build_compact_prompt(
            turns_to_compact=[{
                "role": "assistant",
                "content": "最终答复",
                "toolCalls": [{"name": "secret_tool_xyz", "summary": "LEAK_ME_NOT"}],
            }],
            existing_summary="",
            board_text="",
        )
        self.assertIn("最终答复", prompt)
        self.assertNotIn("secret_tool_xyz", prompt)
        self.assertNotIn("LEAK_ME_NOT", prompt)


class TestSystemContextInjection(unittest.TestCase):
    def test_fresh_and_warm_resume_inject_sysctx_and_external_changes(self):
        from assistant_runner.context import build_prompt_plan
        from assistant_runner.routes import DEFAULT_ROUTE_ID, resolve_route

        route = resolve_route(DEFAULT_ROUTE_ID)
        now_ts = 1767080000.0
        fresh = build_prompt_plan(
            route=route,
            user_text="帮我写摘要",
            run_id="run_1",
            session_doc={"messages": []},
            board_doc={"text": "公开态势板内容"},
            sysctx_doc={"text": "专属私有设定：仅输出结构化中文要点"},
            now_epoch=now_ts,
        )
        self.assertIsNone(fresh.resume_session_id)
        self.assertIn("## 助手私有设定 (SystemContext，仅本助手可见)", fresh.prompt)
        self.assertIn("专属私有设定：仅输出结构化中文要点", fresh.prompt)
        self.assertIn("## 全局态势板 (Board)", fresh.prompt)
        # SysCtx appears before Board in Layer 1
        self.assertLess(
            fresh.prompt.index("## 助手私有设定"),
            fresh.prompt.index("## 全局态势板"),
        )

        # Warm resume with external sysctx change injects <sysctx_external_changes>
        warm = build_prompt_plan(
            route=route,
            user_text="继续",
            run_id="run_2",
            session_doc={
                "cliSessions": {
                    route.id: {
                        "sessionId": "ses_warm_1",
                        "lastActiveAt": "2026-12-30T07:32:00Z",
                        "turnCount": 2,
                        "lastSeenMessageId": "m1",
                    }
                },
                "messages": [],
            },
            board_doc={"text": "公开态势板内容"},
            sysctx_doc={"text": "更新后的私有设定"},
            sysctx_external_changes={
                "fromVersion": 1,
                "toVersion": 2,
                "commits": [{"version": 2, "summary": "改为英文", "diff": "-中文\n+英文"}],
                "latestText": "更新后的私有设定",
            },
            now_epoch=1767080000.0,
        )
        self.assertEqual(warm.resume_session_id, "ses_warm_1")
        self.assertIn("<sysctx_external_changes>", warm.prompt)
        self.assertIn("更新后的私有设定", warm.prompt)
        self.assertIn("改为英文", warm.prompt)


if __name__ == "__main__":
    unittest.main()
