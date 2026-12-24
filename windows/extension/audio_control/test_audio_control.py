import importlib.util
import json
import os
import sys
import tempfile
import threading
import types
import unittest
from pathlib import Path
from unittest.mock import patch


HERE = Path(__file__).resolve().parent
ROOT = HERE.parents[1]
sys.path.insert(0, str(HERE))
sys.path.insert(0, str(ROOT / "backend"))
if sys.platform != "win32":
    # core_audio 一导入就按 Windows 的 COM 结构体布局建 GUID，在别的系统上建不出来。
    raise unittest.SkipTest("音频控制只在 Windows 上可用")
import core_audio
import radio


ENDPOINTS = [
    {"id": "out-a", "name": "Speakers A", "flow": "output", "defaultRoles": ["console", "multimedia", "communications"]},
    {"id": "out-b", "name": "Speakers B", "flow": "output", "defaultRoles": []},
    {"id": "in-a", "name": "Microphone A", "flow": "input", "defaultRoles": ["console", "multimedia", "communications"]},
    {"id": "in-b", "name": "Microphone (NVIDIA Broadcast)", "flow": "input", "defaultRoles": []},
]


def bt(ident, name, flow, state, container, device, enumerator=None):
    return {"id": ident, "name": name, "flow": flow, "state": state, "containerId": container, "bluetooth": True,
            "enumerator": enumerator or ("BTHENUM" if flow == "output" else "BTHHFENUM"), "deviceName": device,
            "defaultRoles": []}


def other(ident, name, flow, state, enumerator="HDAUDIO"):
    return {"id": ident, "name": name, "flow": flow, "state": state, "containerId": "{00000000-pc}",
            "bluetooth": False, "enumerator": enumerator, "deviceName": name, "defaultRoles": []}


# 蓝牙开着时的样子：JBL 有旧适配器的幽灵（notpresent）和真端点（unplugged）；AirPods 两个方向都 unplugged；
# Old 已取消配对（整组 notpresent）；Dis 被停用；还有 HDAUDIO 幽灵和没插的耳机孔
BLUETOOTH_ON = [dict(item, state="active") for item in ENDPOINTS] + [
    bt("out-jbl-ghost", "扬声器 (JBL Go 3)", "output", "notpresent", "{jbl}", "JBL Go 3"),
    bt("out-jbl", "扬声器 (2- JBL Go 3)", "output", "unplugged", "{jbl}", "JBL Go 3"),
    bt("out-pods-hf", "耳机 (AirPods Hands-Free)", "output", "notpresent", "{pods}", "AirPods Hands-Free", "BTHHFENUM"),
    bt("out-pods", "耳机 (2- AirPods)", "output", "unplugged", "{pods}", "AirPods"),
    bt("in-pods", "耳机 (2- AirPods)", "input", "unplugged", "{pods}", "AirPods Hands-Free"),
    bt("out-old", "耳机 (Old)", "output", "notpresent", "{old}", "Old"),
    bt("out-dis", "耳机 (Dis)", "output", "disabled", "{dis}", "Dis"),
    other("out-hda-ghost", "扬声器 (Realtek)", "output", "notpresent"),
    other("out-jack", "耳机 (Realtek)", "output", "unplugged"),
]


def radio_off(endpoints):
    return [dict(item, state="notpresent") if item.get("bluetooth") and item["state"] != "disabled" else dict(item)
            for item in endpoints]


class FakeMcp:
    def __init__(self):
        self.tools = {}

    def tool(self, name, description, schema=None, required=None, **meta):
        def decorate(fn):
            self.tools[name] = {"fn": fn, "description": description, "schema": schema or {},
                                "required": required or [], **meta}
            return fn
        return decorate


def load_main(temp):
    mcp = FakeMcp()
    fake_extensions = types.ModuleType("extensions")
    fake_extensions.module = lambda name: mcp
    fake_paths = types.ModuleType("paths")
    fake_paths.user_file = lambda name: Path(temp) / name
    fake_registry = types.ModuleType("registry")

    class UserError(Exception):
        pass

    fake_registry.UserError = UserError
    fake_registry.states = []
    fake_registry.set_state = lambda **state: fake_registry.states.append(state)
    saved = {name: sys.modules.get(name) for name in ("extensions", "paths", "registry")}
    sys.modules.update(extensions=fake_extensions, paths=fake_paths, registry=fake_registry)
    try:
        spec = importlib.util.spec_from_file_location("audio_control_under_test", HERE / "main.py")
        module = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(module)
        return module, mcp, fake_registry
    finally:
        for name, value in saved.items():
            if value is None:
                sys.modules.pop(name, None)
            else:
                sys.modules[name] = value


class AudioControlTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        self.audio, self.mcp, self.registry = load_main(self.temp.name)
        self.catalog = patch.object(self.audio.core_audio, "all_endpoints", return_value=[dict(item) for item in ENDPOINTS])
        self.bluetooth = patch.object(self.audio.radio, "status", return_value={"available": True, "state": "On", "radios": [{"name": "Bluetooth", "state": "On"}]})
        self.catalog.start(); self.bluetooth.start()
        self.addCleanup(self.catalog.stop); self.addCleanup(self.bluetooth.stop)

    def test_mark_save_update_delete_and_broadcast_detection(self):
        state = self.audio.get_state()
        self.assertEqual(state["defaults"]["output"]["id"], "out-a")
        self.assertTrue(state["broadcast"]["installed"])
        self.assertIsNone(state["applying"])
        marked = self.audio.preset_mark_current("当前")
        self.assertEqual((marked["outputId"], marked["inputId"]), ("out-a", "in-a"))
        updated = self.audio.preset_save("会议", "out-b", "in-b", marked["id"])
        self.assertEqual(updated["id"], marked["id"])
        saved = json.loads(Path(self.temp.name, "audio-control.json").read_text(encoding="utf-8"))
        self.assertEqual(saved["presets"][0]["inputName"], "Microphone (NVIDIA Broadcast)")
        self.audio.preset_delete(marked["id"])
        self.assertEqual(self.audio.get_state()["presets"], [])
        self.assertTrue(self.registry.states)

    def test_invalid_or_stale_endpoint_is_rejected_before_write(self):
        with self.assertRaises(self.audio.UserError):
            self.audio.preset_save("bad", "missing", "in-a")
        with self.assertRaises(self.audio.UserError):
            self.audio.preset_save("", "out-a", "in-a")
        Path(self.temp.name, "audio-control.json").write_text(json.dumps({"presets": [{
            "id": "stale", "name": "stale", "outputId": "gone", "inputId": "in-a"
        }]}), encoding="utf-8")
        with self.assertRaises(self.audio.UserError):
            self.audio.preset_apply("stale")
        self.assertEqual(self.audio.get_state()["applying"]["status"], "failed")

    def test_pair_apply_sets_both_flows_and_verifies(self):
        preset = self.audio.preset_save("B", "out-b", "in-b")
        assignments = {("output", 0): "out-a", ("input", 0): "in-a"}
        calls = []
        with patch.object(self.audio.core_audio, "role_assignments", return_value=assignments), \
             patch.object(self.audio.core_audio, "set_default_roles", side_effect=lambda ident, flow: calls.append((ident, flow))), \
             patch.object(self.audio.core_audio, "default_endpoints", return_value={"output": ENDPOINTS[1], "input": ENDPOINTS[3]}), \
             patch.object(self.audio.core_audio, "restore_roles") as restore:
            result = self.audio.preset_apply(preset["id"])
        self.assertEqual(calls, [("out-b", "output"), ("in-b", "input")])
        self.assertEqual(result["status"], "applied")
        self.assertEqual(result["input"]["id"], "in-b")
        self.assertEqual(self.audio.get_state()["applying"],
                         {"presetId": preset["id"], "status": "applied",
                          "message": "已切换：Speakers B / Microphone (NVIDIA Broadcast)", "notice": ""})
        restore.assert_not_called()

    def test_partial_failure_rolls_back_and_never_reports_success(self):
        preset = self.audio.preset_save("B", "out-b", "in-b")
        assignments = {("output", 0): "out-a", ("input", 0): "in-a"}
        with patch.object(self.audio.core_audio, "role_assignments", return_value=assignments), \
             patch.object(self.audio.core_audio, "set_default_roles", side_effect=[ENDPOINTS[1], OSError("input failed")]), \
             patch.object(self.audio.core_audio, "restore_roles", return_value=[]) as restore:
            with self.assertRaisesRegex(self.audio.UserError, "原默认设备已恢复"):
                self.audio.preset_apply(preset["id"])
        restore.assert_called_once_with(assignments)
        self.assertEqual(self.audio.get_state()["applying"]["status"], "failed")

    def test_bluetooth_requires_boolean_and_publishes_confirmed_state(self):
        with self.assertRaises(self.audio.UserError):
            self.audio.bluetooth_set("true")
        with patch.object(self.audio.radio, "set_enabled", return_value={"available": True, "state": "Off", "radios": []}) as setter:
            result = self.audio.bluetooth_set(False)
        setter.assert_called_once_with(False)
        self.assertEqual(result["state"], "Off")

    def test_mcp_contracts_are_explicit(self):
        self.assertEqual(set(self.mcp.tools), {"audio_device_status", "audio_preset_apply", "bluetooth_set"})
        self.assertEqual(self.mcp.tools["audio_device_status"]["access"], "read")
        for name in ("audio_preset_apply", "bluetooth_set"):
            self.assertEqual(self.mcp.tools[name]["access"], "use")
            self.assertEqual(self.mcp.tools[name]["targets"], ["panel:audio_control"])
        self.assertEqual(self.mcp.tools["bluetooth_set"]["schema"]["enabled"]["type"], "boolean")
        status = self.mcp.tools["audio_device_status"]["fn"]()
        self.assertEqual({item["id"] for item in status["endpoints"]}, {"out-a", "out-b", "in-a", "in-b"})
        self.assertIn("applying", status)
        failed = self.mcp.tools["audio_preset_apply"]["fn"]("missing")
        self.assertEqual((failed["status"], failed["message"]), ("failed", "没有这个声音预设"))


class DedupTests(unittest.TestCase):
    def ids(self, endpoints):
        return [item["id"] for item in endpoints]

    def test_bluetooth_on_hides_ghosts_unpaired_disabled_and_non_bluetooth_inactive(self):
        visible = core_audio.visible_endpoints(BLUETOOTH_ON, bluetooth_on=True)
        self.assertEqual(self.ids(visible), ["out-a", "out-b", "in-a", "in-b", "in-pods", "out-jbl", "out-pods"])
        self.assertEqual(core_audio.visible_endpoints(BLUETOOTH_ON), visible)  # 不给 Radio 状态时按端点推断

    def test_bluetooth_off_keeps_one_entry_per_device_and_direction(self):
        endpoints = radio_off(BLUETOOTH_ON)
        self.assertFalse(core_audio.bluetooth_seems_on(endpoints))
        visible = core_audio.visible_endpoints(endpoints, bluetooth_on=False)
        inactive = [item for item in visible if item["state"] != "active"]
        self.assertEqual(sorted(self.ids(inactive)), ["in-pods", "out-jbl-ghost", "out-old", "out-pods"])
        # 同一台 AirPods 的输出：A2DP（BTHENUM）优先于老系统留下的免提输出
        self.assertNotIn("out-pods-hf", self.ids(visible))
        # 整组 notpresent 在蓝牙开着时隐藏
        self.assertNotIn("out-old", self.ids(core_audio.visible_endpoints(endpoints, bluetooth_on=True)))

    def test_missing_state_counts_as_active(self):
        self.assertEqual(self.ids(core_audio.visible_endpoints(ENDPOINTS)), ["out-a", "out-b", "in-a", "in-b"])


class FakeWorld:
    """假的 Core Audio + Radio：时钟由 _wait 推进，端点状态随 Radio 和 KS 重连变化。"""

    def __init__(self, test, endpoints, radio_state="On", kicks_to_connect=1, connects=True, real_time=False):
        self.test = test
        self.endpoints = [dict(item) for item in endpoints]
        self.radio_state = radio_state
        self.kicks_to_connect = kicks_to_connect
        self.connects = connects
        self.now = 1000.0
        self.events = []
        self.kicks = {}
        self.spawned = []
        audio = test.audio
        patches = [
            patch.object(audio.core_audio, "all_endpoints", side_effect=lambda: [dict(item) for item in self.endpoints]),
            patch.object(audio.core_audio, "reconnect_endpoint", side_effect=self.reconnect),
            patch.object(audio.core_audio, "role_assignments", return_value={("output", 0): "out-a", ("input", 0): "in-a"}),
            patch.object(audio.core_audio, "set_default_roles", side_effect=self.set_default),
            patch.object(audio.core_audio, "default_endpoints", side_effect=self.defaults),
            patch.object(audio.core_audio, "restore_roles", return_value=[]),
            patch.object(audio.radio, "status", side_effect=lambda: {"available": True, "state": self.radio_state, "radios": []}),
            patch.object(audio.radio, "set_enabled", side_effect=self.set_radio),
        ]
        if not real_time:
            patches += [
                patch.object(audio, "_clock", side_effect=lambda: self.now),
                patch.object(audio, "_wait", side_effect=self.wait),
                patch.object(audio, "_spawn", side_effect=self.spawned.append),
            ]
        for item in patches:
            item.start()
            test.addCleanup(item.stop)

    def endpoint(self, ident):
        return next(item for item in self.endpoints if item["id"] == ident)

    def set_radio(self, enabled):
        self.events.append(("radio", enabled, self.now))
        if isinstance(enabled, Exception):
            raise enabled
        self.radio_state = "On" if enabled else "Off"
        for item in self.endpoints:  # 蓝牙开了：当前适配器的端点从 notpresent 变 unplugged
            if item.get("bluetooth") and not item["id"].endswith("-ghost") and item["id"] != "out-old":
                item["state"] = "unplugged"
        return {"available": True, "state": self.radio_state, "radios": []}

    def reconnect(self, ident):
        self.events.append(("kick", ident, self.now))
        item = self.endpoint(ident)
        if item["state"] != "unplugged":
            raise core_audio.EndpointNotReady("filter not present")
        self.kicks[ident] = self.kicks.get(ident, 0) + 1
        if self.connects and self.kicks[ident] >= self.kicks_to_connect:
            for other in self.endpoints:  # 设备连上后同一台设备的两个方向都上线
                if other.get("containerId") == item["containerId"] and other["state"] == "unplugged":
                    other["state"] = "active"

    def set_default(self, ident, flow):
        self.events.append(("set", ident, flow))
        item = self.endpoint(ident)
        self.test.assertEqual(item["state"], "active", "只有 active 的端点可以设成默认")
        for other in self.endpoints:
            if other["flow"] == flow:
                other["defaultRoles"] = ["console", "multimedia", "communications"] if other is item else []
        return item

    def defaults(self):
        result = {"output": None, "input": None}
        for item in self.endpoints:
            if item.get("state", "active") == "active" and "multimedia" in item["defaultRoles"]:
                result[item["flow"]] = dict(item)
        return result

    def wait(self, job, seconds):
        self.now += seconds
        return job.is_set()

    def run_worker(self, index=-1):
        self.spawned[index]()

    def sets(self):
        return [event for event in self.events if event[0] == "set"]

    def kick_times(self):
        return [event[2] - 1000.0 for event in self.events if event[0] == "kick"]


class BluetoothConnectTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        self.audio, self.mcp, self.registry = load_main(self.temp.name)

    def write_presets(self, *presets):
        Path(self.temp.name, "audio-control.json").write_text(
            json.dumps({"version": 1, "presets": list(presets)}, ensure_ascii=False), encoding="utf-8")

    def daily(self, output_id="out-jbl", container="{jbl}", **extra):
        return {"id": "daily", "name": "日常组合", "outputId": output_id, "outputName": "扬声器 (2- JBL Go 3)",
                "outputContainerId": container, "inputId": "in-a", "inputName": "Microphone A", **extra}

    def applying(self):
        return self.audio.get_state()["applying"]

    def test_save_accepts_unplugged_and_ghost_bluetooth_endpoints(self):
        FakeWorld(self, BLUETOOTH_ON)
        state = self.audio.get_state()
        options = {item["id"]: item["state"] for item in state["endpoints"]}
        self.assertEqual(options["out-jbl"], "unplugged")
        self.assertNotIn("out-jbl-ghost", options)
        saved = self.audio.preset_save("日常组合", "out-jbl", "in-a")
        self.assertEqual((saved["outputContainerId"], saved["inputContainerId"]), ("{jbl}", ""))
        stored = json.loads(Path(self.temp.name, "audio-control.json").read_text(encoding="utf-8"))["presets"][0]
        self.assertEqual(stored["outputContainerId"], "{jbl}")
        with self.assertRaises(self.audio.UserError):
            self.audio.preset_save("停用的", "out-dis", "in-a")
        with self.assertRaises(self.audio.UserError):
            self.audio.preset_save("耳机孔", "out-jack", "in-a")

    def test_save_while_bluetooth_is_off_uses_the_one_remaining_entry(self):
        FakeWorld(self, radio_off(BLUETOOTH_ON), radio_state="Off")
        state = self.audio.get_state()
        jbl = [item for item in state["endpoints"] if item.get("containerId") == "{jbl}"]
        # 同组只留一条（这里是旧适配器的那条）；应用时按容器找回真端点
        self.assertEqual([(item["id"], item["state"]) for item in jbl], [("out-jbl-ghost", "notpresent")])
        saved = self.audio.preset_save("日常组合", "out-jbl-ghost", "in-a")
        self.assertEqual(saved["outputContainerId"], "{jbl}")

    def test_old_presets_without_container_fields_still_load_and_apply(self):
        world = FakeWorld(self, [dict(item, state="active") for item in ENDPOINTS])
        self.write_presets({"id": "old", "name": "旧组合", "outputId": "out-b", "outputName": "Speakers B",
                            "inputId": "in-b", "inputName": "Microphone (NVIDIA Broadcast)"})
        preset = self.audio.get_state()["presets"][0]
        self.assertEqual((preset["outputContainerId"], preset["inputContainerId"]), ("", ""))
        self.assertEqual(self.audio.preset_apply("old")["status"], "applied")
        self.assertEqual(world.sets(), [("set", "out-b", "output"), ("set", "in-b", "input")])

    def test_apply_is_pending_until_the_speaker_is_active_then_sets_roles_and_reads_back(self):
        world = FakeWorld(self, BLUETOOTH_ON, kicks_to_connect=2)
        self.write_presets(self.daily())
        result = self.audio.preset_apply("daily")
        self.assertEqual((result["status"], result["presetId"], result["message"]),
                         ("pending", "daily", "正在连接 JBL Go 3…"))
        self.assertEqual(world.sets(), [])
        self.assertEqual(self.applying()["status"], "pending")
        self.assertEqual(self.registry.states[-1]["audioControl"]["applying"]["message"], "正在连接 JBL Go 3…")
        world.run_worker()
        self.assertEqual(world.sets(), [("set", "out-jbl", "output"), ("set", "in-a", "input")])
        self.assertEqual(world.kick_times(), [0.0, 8.0])
        self.assertEqual(self.applying(), {"presetId": "daily", "status": "applied",
                                           "message": "已切换：扬声器 (2- JBL Go 3) / Microphone A", "notice": ""})
        pushed = self.registry.states[-1]["audioControl"]
        self.assertEqual(pushed["applying"]["status"], "applied")
        self.assertEqual(pushed["defaults"]["output"]["id"], "out-jbl")

    def test_timeout_fails_without_ever_touching_default_devices(self):
        world = FakeWorld(self, BLUETOOTH_ON, connects=False)
        self.write_presets(self.daily())
        self.assertEqual(self.audio.preset_apply("daily")["status"], "pending")
        world.run_worker()
        self.assertEqual(world.sets(), [])
        self.assertEqual(world.kick_times(), [0.0, 8.0, 16.0, 24.0])
        self.assertGreaterEqual(world.now - 1000.0, self.audio.CONNECT_TIMEOUT)
        self.assertLess(world.now - 1000.0, self.audio.CONNECT_TIMEOUT + self.audio.POLL_INTERVAL)
        self.assertEqual(self.applying()["status"], "failed")
        self.assertEqual(self.applying()["message"], "找不到设备，切换失败")
        self.assertEqual(self.registry.states[-1]["audioControl"]["applying"]["message"], "找不到设备，切换失败")

    def test_radio_off_is_turned_on_before_connecting(self):
        world = FakeWorld(self, radio_off(BLUETOOTH_ON), radio_state="Off")
        self.write_presets(self.daily(output_id="out-jbl-ghost"))
        self.assertEqual(self.audio.preset_apply("daily")["message"], "正在连接 JBL Go 3…")
        world.run_worker()
        kinds = [event[:2] for event in world.events]
        self.assertEqual(kinds[:3], [("radio", True), ("kick", "out-jbl"), ("set", "out-jbl")])
        self.assertEqual(self.applying()["status"], "applied")

    def test_radio_that_cannot_be_turned_on_fails_with_the_reason(self):
        world = FakeWorld(self, radio_off(BLUETOOTH_ON), radio_state="Off")
        self.write_presets(self.daily())
        with patch.object(self.audio.radio, "set_enabled", side_effect=OSError("蓝牙控制权限被系统拒绝：Denied")):
            self.audio.preset_apply("daily")
            world.run_worker()
        self.assertEqual(world.sets(), [])
        self.assertEqual(self.applying()["status"], "failed")
        self.assertIn("蓝牙没有打开", self.applying()["message"])
        self.assertIn("Denied", self.applying()["message"])

    def test_ghost_id_resolves_to_the_real_endpoint_of_the_same_container(self):
        endpoints = [dict(item, state="active") if item["id"] == "out-jbl" else item for item in BLUETOOTH_ON]
        world = FakeWorld(self, endpoints)
        self.write_presets(self.daily(output_id="out-jbl-ghost", container=""))
        result = self.audio.preset_apply("daily")
        self.assertEqual((result["status"], result["output"]["id"], result["notice"]), ("applied", "out-jbl", ""))
        self.assertEqual(world.sets()[0], ("set", "out-jbl", "output"))

    def test_unknown_id_falls_back_to_the_saved_name_with_a_notice(self):
        world = FakeWorld(self, BLUETOOTH_ON)
        self.write_presets({"id": "renamed", "name": "B", "outputId": "gone", "outputName": "Speakers B",
                            "inputId": "in-a", "inputName": "Microphone A"})
        result = self.audio.preset_apply("renamed")
        self.assertEqual((result["status"], result["output"]["id"]), ("applied", "out-b"))
        self.assertEqual(result["notice"], "没找到原来的扬声器，已按名称匹配到“Speakers B”")
        self.assertEqual(self.applying()["notice"], result["notice"])
        self.assertEqual(world.sets()[0], ("set", "out-b", "output"))

    def test_bluetooth_headset_connects_both_directions(self):
        world = FakeWorld(self, BLUETOOTH_ON)
        self.write_presets({"id": "pods", "name": "AirPods", "outputId": "out-pods", "outputName": "耳机 (2- AirPods)",
                            "outputContainerId": "{pods}", "inputId": "in-pods", "inputName": "耳机 (2- AirPods)",
                            "inputContainerId": "{pods}"})
        self.assertEqual(self.audio.preset_apply("pods")["message"], "正在连接 AirPods…")
        world.run_worker()
        self.assertEqual(world.sets(), [("set", "out-pods", "output"), ("set", "in-pods", "input")])
        self.assertEqual(self.applying()["status"], "applied")

    def test_new_request_supersedes_the_pending_one(self):
        world = FakeWorld(self, BLUETOOTH_ON, connects=False)
        self.write_presets(self.daily(), {"id": "b", "name": "B", "outputId": "out-b", "outputName": "Speakers B",
                                          "inputId": "in-b", "inputName": "Microphone (NVIDIA Broadcast)"})
        self.assertEqual(self.audio.preset_apply("daily")["status"], "pending")
        self.assertEqual(self.audio.preset_apply("b")["status"], "applied")
        world.connects = True
        world.run_worker(0)  # 被取代的后台任务醒来：不设默认设备，也不改状态
        self.assertEqual(world.sets(), [("set", "out-b", "output"), ("set", "in-b", "input")])
        self.assertEqual(self.applying()["presetId"], "b")
        self.assertEqual(self.applying()["status"], "applied")

    def test_result_stays_until_the_next_preset_operation(self):
        world = FakeWorld(self, BLUETOOTH_ON, connects=False)
        self.write_presets(self.daily())
        self.audio.preset_apply("daily")
        world.run_worker()
        self.assertEqual(self.applying()["status"], "failed")
        self.audio.get_state()
        self.assertEqual(self.applying()["status"], "failed")  # 刷新不清
        self.audio.preset_save("另一个", "out-b", "in-b")
        self.assertIsNone(self.applying())

    def test_pending_switch_survives_other_edits_and_is_cancelled_by_deleting_it(self):
        world = FakeWorld(self, BLUETOOTH_ON, connects=False)
        self.write_presets(self.daily())
        self.audio.preset_apply("daily")
        self.audio.preset_save("另一个", "out-b", "in-b")
        self.assertEqual(self.applying()["status"], "pending")
        self.audio.preset_delete("daily")
        self.assertIsNone(self.applying())
        world.run_worker()
        self.assertEqual(world.sets(), [])
        self.assertIsNone(self.applying())

    def test_real_daemon_thread_waits_without_the_preset_lock_and_is_cancelled_at_once(self):
        FakeWorld(self, BLUETOOTH_ON, connects=False, real_time=True)
        threads = []
        real_spawn = self.audio._spawn

        def spawn(target):
            real_spawn(target)
            threads.append(next(item for item in threading.enumerate()
                                if item.name == "audio-control-connect"))

        self.write_presets(self.daily())
        with patch.object(self.audio, "CONNECT_TIMEOUT", 60.0), patch.object(self.audio, "POLL_INTERVAL", 30.0),              patch.object(self.audio, "_spawn", side_effect=spawn):
            self.assertEqual(self.audio.preset_apply("daily")["status"], "pending")
            self.assertTrue(threads[0].daemon)
            self.audio.preset_save("另一个", "out-b", "in-b")  # 后台在等，但没占着预设锁
            self.audio.preset_delete("daily")                  # 取消：线程立刻醒来退出，不等 30 秒
            threads[0].join(2)
        self.assertFalse(threads[0].is_alive())
        self.assertIsNone(self.applying())

    def test_not_connectable_devices_fail_at_once(self):
        FakeWorld(self, BLUETOOTH_ON)
        self.write_presets(self.daily(output_id="out-jack", container="", outputName="耳机 (Realtek)"))
        with self.assertRaisesRegex(self.audio.UserError, "输出设备当前不可用"):
            self.audio.preset_apply("daily")
        self.assertEqual(self.applying()["status"], "failed")


@unittest.skipUnless(os.name == "nt", "Windows Core Audio/WinRT integration")
class WindowsReadOnlyIntegrationTests(unittest.TestCase):
    def test_real_endpoint_catalog_has_exact_ids_and_defaults(self):
        endpoints = core_audio.endpoint_catalog()
        self.assertTrue(endpoints)
        self.assertTrue(all(item["id"] and item["name"] and item["flow"] in ("output", "input") for item in endpoints))
        self.assertTrue(all(item["state"] == "active" or item["bluetooth"] for item in endpoints))
        self.assertTrue(all(item["state"] in ("active", "unplugged", "notpresent") for item in endpoints))
        defaults = core_audio.default_endpoints()
        self.assertIsNotNone(defaults["output"])
        self.assertIsNotNone(defaults["input"])

    def test_real_bluetooth_status_is_readable_without_changing_it(self):
        result = radio.status()
        self.assertTrue(result["available"])
        self.assertIn(result["state"], ("On", "Off", "Disabled", "Unknown", "Mixed"))

    @unittest.skipUnless(os.environ.get("WINAUTO_BLUETOOTH_WRITE_TEST") == "1", "explicit reversible Bluetooth write test")
    def test_real_bluetooth_toggle_and_restore(self):
        before = radio.status()["state"]
        if before not in ("On", "Off"):
            self.skipTest(f"Bluetooth is not switchable from {before}")
        try:
            changed = radio.set_enabled(before != "On")
            self.assertEqual(changed["state"], "Off" if before == "On" else "On")
        finally:
            restored = radio.set_enabled(before == "On")
        self.assertEqual(restored["state"], before)

    @unittest.skipUnless(os.environ.get("WINAUTO_AUDIO_WRITE_TEST") == "1", "explicit reversible audio write test")
    def test_real_alternate_endpoints_switch_and_restore_every_role(self):
        before = core_audio.role_assignments()
        catalog = core_audio.active_endpoints()
        defaults = core_audio.default_endpoints()
        alternate = {}
        for flow in ("output", "input"):
            alternate[flow] = next(item for item in catalog
                                   if item["flow"] == flow and item["id"] != defaults[flow]["id"])
        try:
            for flow in ("output", "input"):
                core_audio.set_default_roles(alternate[flow]["id"], flow)
                self.assertEqual(core_audio.default_endpoints()[flow]["id"], alternate[flow]["id"])
        finally:
            errors = core_audio.restore_roles(before)
        self.assertEqual(errors, [])
        self.assertEqual(core_audio.role_assignments(), before)


if __name__ == "__main__":
    unittest.main()
