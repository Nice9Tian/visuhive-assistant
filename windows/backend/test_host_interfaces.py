"""宿主快照、目录与统一视口导航接口测试。"""
import unittest
from unittest.mock import Mock, patch

import core
from registry import UserError


class HostInterfacesTests(unittest.TestCase):
    def setUp(self):
        core.host_snapshot_update(pages=[], windows=[], viewport={})
        core._decision_reset_for_tests()
        core._hub_reset_for_tests()

    def test_snapshot_round_trip_is_copied(self):
        pages = [{"id": "panel:clock", "visible": True, "rect": {"x": 1, "y": 2, "w": 3, "h": 4}}]
        windows = [{"hwnd": 42, "title": "Example"}]
        result = core.host_snapshot_update(pages=pages, windows=windows, viewport={"y": 120})
        self.assertEqual(result, core.host_snapshot())
        result["pages"][0]["id"] = "mutated"
        result["pages"][0]["rect"]["x"] = 99
        self.assertEqual(core.host_snapshot()["pages"][0]["id"], "panel:clock")
        self.assertEqual(core.host_snapshot()["pages"][0]["rect"]["x"], 1)

    def test_snapshot_rejects_invalid_shapes(self):
        with self.assertRaisesRegex(UserError, "pages"):
            core.host_snapshot_update(pages={})
        with self.assertRaisesRegex(UserError, "windows"):
            core.host_snapshot_update(windows=["not-an-object"])
        with self.assertRaisesRegex(UserError, "viewport"):
            core.host_snapshot_update(viewport=[])

    def test_navigation_only_targets_known_pages(self):
        core.host_snapshot_update(pages=[{"id": "panel:clock"}])
        with patch("core.events.emit") as emit:
            self.assertEqual(
                core.viewport_navigate("panel:clock"),
                {"widgetId": "panel:clock", "behavior": "smooth"},
            )
            emit.assert_called_once_with(
                "viewport_navigate", {"widgetId": "panel:clock", "behavior": "smooth"}
            )
        with self.assertRaisesRegex(UserError, "找不到分页"):
            core.viewport_navigate("panel:missing")
        core.host_snapshot_update(pages=[{"id": "panel:hidden", "visible": False}])
        with self.assertRaisesRegex(UserError, "已隐藏"):
            core.viewport_navigate("panel:hidden")

    def test_catalog_has_stable_sections(self):
        catalog = core.host_catalog()
        self.assertIn("extensions", catalog)
        self.assertIn("mcp", catalog)

    def test_hub_transfer_is_one_shot_permission_preserving_and_releasable(self):
        core.host_snapshot_update(pages=[{
            "id": "page:work", "label": "工作页", "visible": True, "agentAccess": "read",
        }])
        scenes = Mock(return_value={"transferId": "hub:one", "active": True})
        scenes.__name__ = "scenes"
        with patch("core._capture_hub_region", return_value={"available": True, "path": "snapshot.png"}) as capture, \
             patch("registry._hub_scene_handlers", [("ai_voice", scenes)]), patch("core.events.emit") as emit:
            opened = core.hub_transfer_open(
                "page:work", "工作页", {"text": "一次性语义"}, {"x": 1, "y": 2, "w": 300, "h": 200}, "read", "hub:one",
            )
            self.assertEqual(opened["access"], "read")
            self.assertEqual(opened["status"], "active")
            self.assertEqual(core.hub_snapshot()["transfers"], [opened])
            # 同 transfer 重试必须幂等，不能再次截图或再次注入。
            self.assertEqual(core.hub_transfer_open(
                "page:work", "工作页", {"text": "ignored"}, None, "read", "hub:one"), opened)
            capture.assert_called_once()
            scenes.assert_called_once()
            self.assertEqual(scenes.call_args.args[0]["type"], "open")
            self.assertEqual(scenes.call_args.args[0]["screenshot"], "snapshot.png")
            self.assertEqual(opened["chatContext"], {"transferId": "hub:one", "active": True})
            returned = core.hub_transfer_return("hub:one")
            self.assertEqual(returned["status"], "returned")
            self.assertEqual(core.hub_snapshot()["transfers"], [])
            self.assertEqual(scenes.call_args.args[0], {"type": "return", "transferId": "hub:one"})
            self.assertEqual(emit.call_args_list[-1].args[0], "hub_transfers")

        with self.assertRaisesRegex(UserError, "不能提升权限"):
            core.hub_transfer_open("page:work", "工作页", {}, None, "use", "hub:escalate")

    def test_hub_transfer_works_without_or_with_a_failing_scene_subscriber(self):
        core.host_snapshot_update(pages=[{"id": "page:solo", "label": "单页", "visible": True, "agentAccess": "read"}])
        with patch("core._capture_hub_region", return_value={"available": False}), patch("core.events.emit"):
            with patch("registry._hub_scene_handlers", []):
                opened = core.hub_transfer_open("page:solo", "单页", {}, None, "read", "hub:alone")
                self.assertEqual(opened["chatContext"]["available"], False, "没有扩展接收时传送照常进行")
                core.hub_transfer_return("hub:alone")
            broken = Mock(side_effect=RuntimeError("boom"))
            broken.__name__ = "broken"
            with patch("registry._hub_scene_handlers", [("x", broken)]):
                opened = core.hub_transfer_open("page:solo", "单页", {}, None, "read", "hub:broken")
                self.assertEqual(opened["status"], "active", "订阅者出错不影响传送")
                core.hub_transfer_return("hub:broken")

    def test_hub_send_request_dispatches_visible_page_to_the_shared_ui_entry(self):
        core.host_snapshot_update(pages=[{"id": "page:work", "label": "工作页", "visible": True}])
        with patch("core.events.emit") as emit:
            requested = core.hub_send_request("page:work", "hub:requested")
        self.assertEqual(requested, {"transferId": "hub:requested", "widgetId": "page:work", "status": "requested"})
        emit.assert_called_once_with("hub_send_request", {
            "widgetId": "page:work", "label": "工作页", "transferId": "hub:requested",
        })
        with self.assertRaisesRegex(UserError, "分页不可用"):
            core.hub_send_request("missing")

    def test_decision_snapshot_response_and_idempotency(self):
        core.host_snapshot_update(pages=[{"id": "page:work", "visible": True}])
        options = [{"id": "accept", "label": "采用"}, {"id": "revise", "label": "修改"}]
        with patch("core.events.emit") as emit:
            created = core.decision_request("r1", "page:work", "Sol", "下一步？", options)
            self.assertEqual(created["status"], "pending")
            self.assertEqual(core.decision_request("r1", "page:work", "Sol", "下一步？", options), created)
            pending = core.decision_snapshot()
            self.assertEqual(pending["requests"], [created])
            self.assertEqual(pending["revision"], 1)
            self.assertTrue(pending["epoch"])
            resolved = core.decision_respond("r1", "accept")
            self.assertEqual(resolved["selectedOptionId"], "accept")
            finished = core.decision_snapshot()
            self.assertEqual(finished["requests"], [])
            self.assertEqual(finished["revision"], 2)
            self.assertEqual(core.decision_respond("r1", "accept"), resolved)
            self.assertEqual(emit.call_args_list[-1].args, ("decision_requests", finished))

    def test_decision_rejects_conflicts_and_invalid_options(self):
        with self.assertRaisesRegex(UserError, "找不到分页"):
            core.decision_request("bad", "missing", "Agent", "选择", [{"id": "x", "label": "X"}])
        core.decision_request("r2", "", "Agent", "选择", [{"id": "x", "label": "X"}])
        with self.assertRaisesRegex(UserError, "不同请求"):
            core.decision_request("r2", "", "Agent", "另一个问题", [{"id": "x", "label": "X"}])
        with self.assertRaisesRegex(UserError, "没有选项"):
            core.decision_respond("r2", "missing")
        canceled = core.decision_cancel("r2")
        self.assertEqual(canceled["status"], "canceled")

    def test_decision_resolved_subscribers_unsubscribe_and_exception_isolation(self):
        received = []
        second_received = []

        def broken(_payload):
            raise RuntimeError("subscriber boom")

        def first(payload):
            received.append(payload)
            payload["selectedOptionId"] = "mutated"

        def second(payload):
            second_received.append(payload)

        unsub_broken = core.on_decision_resolved(broken)
        core.on_decision_resolved(first)
        core.on_decision_resolved(first)  # 重复注册去重
        core.on_decision_resolved(second)

        with patch("core.events.emit"):
            core.decision_request("r-sub-1", "", "时间与活动助手", "要休息吗？", [
                {"id": "rest", "label": "休息 10 分钟"},
                {"id": "snooze", "label": "30 分钟后再提醒"},
            ])
            result = core.decision_respond("r-sub-1", "rest")
            # 幂等重复响应不应再次触发订阅者
            core.decision_respond("r-sub-1", "rest")

        self.assertEqual(result["selectedOptionId"], "rest")
        self.assertEqual(len(received), 1)
        self.assertEqual(len(second_received), 1)
        self.assertEqual(second_received[0]["selectedOptionId"], "rest", "订阅者拿到独立副本，互不污染")
        self.assertEqual(second_received[0]["agentName"], "时间与活动助手")

        unsub_broken()
        core.off_decision_resolved(first)
        core.off_decision_resolved(first)  # 重复取消不报错

        with patch("core.events.emit"):
            core.decision_request("r-sub-2", "", "时间与活动助手", "继续？", [{"id": "ok", "label": "好"}])
            core.decision_respond("r-sub-2", "ok")

        self.assertEqual(len(received), 1, "已取消订阅的回调不应再被调用")
        self.assertEqual(len(second_received), 2)


if __name__ == "__main__":
    unittest.main()
