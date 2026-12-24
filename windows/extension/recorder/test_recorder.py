"""录音机后台：索引、id 校验、分块、转码、修剪、删除、未完成收尾、HTTP 接口、MCP 工具。

运行：%LOCALAPPDATA%\\WinAuto\\venv\\Scripts\\python.exe -m unittest discover -s extension/recorder -p "test_*.py"
有 ffmpeg（imageio-ffmpeg）时真转码；没有时跳过那几条。
"""
import importlib.util
import json
import os
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest
from unittest.mock import patch

ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT / "backend"))
spec = importlib.util.spec_from_file_location("recorder_main", Path(__file__).with_name("main.py"))
rec = importlib.util.module_from_spec(spec)
spec.loader.exec_module(rec)
from registry import UserError, get_state  # noqa: E402

FFMPEG = rec.find_ffmpeg()


def make_webm(path, seconds=3.0):
    """用 ffmpeg 造一段 opus/webm（和 MediaRecorder 吐的格式一样）。"""
    subprocess.run([FFMPEG, "-hide_banner", "-y", "-f", "lavfi", "-i", f"sine=frequency=440:duration={seconds}",
                    "-c:a", "libopus", str(path)], check=True, capture_output=True,
                   creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0))


class Base(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.env = patch.dict(os.environ, {"WINAUTO_DATA_DIR": self.temp.name})
        self.env.start()
        self.addCleanup(self.temp.cleanup)
        self.addCleanup(self.env.stop)
        rec._active = None
        self.addCleanup(setattr, rec, "_active", None)
        self.dir = Path(self.temp.name, "recordings")

    def fake_recording(self, rid, name=None, duration=5.0, unfinished=False, data=b"m4a"):
        """不经 ffmpeg 直接放一条录音（文件 + 索引项）。"""
        rec.recordings_dir()
        (self.dir / f"{rid}.m4a").write_bytes(data)
        items = rec._read_index()
        item = next(i for i in items if i["id"] == rid)
        item.update(name=name or item["name"], duration=duration, unfinished=unfinished)
        rec._write_index(items)
        return item


class IdAndPathTests(Base):
    def test_id_whitelist_blocks_traversal(self):
        for bad in ["", "..", "../index", "20261201-140500-abcd/../../x", "20261201-140500-ABCD",
                    "20261201-140500-abcd.m4a", "C:\\Windows\\win", None, 5]:
            with self.assertRaises(UserError, msg=repr(bad)):
                rec.audio_path(bad)
        self.assertEqual(rec.audio_path("20261201-140500-ab12").parent, self.dir)

    def test_every_entry_point_validates_id(self):
        bad = "../../secret"
        for fn, args in [(rec.recorder_delete, ()), (rec.recorder_copy_path, ()), (rec.recorder_rename, ("x",)),
                         (rec.recorder_trim, (0, 1)), (rec.recorder_finish, ())]:
            with self.assertRaises(UserError, msg=fn.__name__):
                fn(bad, *args)

    def test_new_id_format_and_default_name(self):
        from datetime import datetime
        rid = rec._new_id(datetime(2026, 12, 1, 14, 5, 9))
        self.assertRegex(rid, r"^20261201-140509-[a-z0-9]{4}$")
        self.assertEqual(rec.default_name(rec._created_of(rid)), "12月1日 14:05")


class IndexTests(Base):
    def test_roundtrip_atomic(self):
        self.fake_recording("20261201-140500-aaaa", name="会议")
        items = json.loads((self.dir / "index.json").read_text(encoding="utf-8"))
        self.assertEqual(items[0]["name"], "会议")
        self.assertFalse((self.dir / "index.json.tmp").exists())

    def test_corrupt_index_rebuilt_from_files(self):
        rec.recordings_dir()
        for rid in ["20261201-140500-aaaa", "20261202-090100-bbbb"]:
            (self.dir / f"{rid}.m4a").write_bytes(b"x")
        (self.dir / "index.json").write_text("{坏了", encoding="utf-8")
        with patch.object(rec, "probe_duration", return_value=2.5):
            listed = rec.recorder_list()
        self.assertEqual([i["id"] for i in listed], ["20261202-090100-bbbb", "20261201-140500-aaaa"])
        self.assertEqual(listed[0]["name"], "12月2日 09:01")
        self.assertEqual(listed[0]["duration"], 2.5)
        self.assertTrue(Path(listed[0]["path"]).is_absolute())
        json.loads((self.dir / "index.json").read_text(encoding="utf-8"))  # 重写成合法 JSON

    def test_files_missing_from_index_are_added_never_removed(self):
        self.fake_recording("20261201-140500-aaaa", name="甲")
        (self.dir / "20261201-150000-bbbb.m4a").write_bytes(b"x")
        (self.dir / "not-an-id.m4a").write_bytes(b"x")
        with patch.object(rec, "probe_duration", return_value=1.0):
            names = {i["id"]: i["name"] for i in rec.recorder_list()}
        self.assertEqual(names["20261201-140500-aaaa"], "甲")
        self.assertIn("20261201-150000-bbbb", names)
        self.assertNotIn("not-an-id", names)
        self.assertTrue((self.dir / "not-an-id.m4a").exists())

    def test_impossible_date_in_filename_does_not_break_index(self):
        rec.recordings_dir()
        (self.dir / "20261399-250000-abcd.m4a").write_bytes(b"x")
        self.fake_recording("20261201-090000-aaaa", name="甲")
        with patch.object(rec, "probe_duration", return_value=1.0):
            names = {i["id"]: i["name"] for i in rec.recorder_list()}
        self.assertEqual(names["20261201-090000-aaaa"], "甲")
        self.assertIn("20261399-250000-abcd", names)
        rec.recorder_delete("20261201-090000-aaaa")    # 别的操作照常

    def test_list_newest_first(self):
        self.fake_recording("20261201-090000-aaaa")
        self.fake_recording("20261201-100000-bbbb")
        self.assertEqual([i["id"] for i in rec.recorder_list()], ["20261201-100000-bbbb", "20261201-090000-aaaa"])

    def test_rename(self):
        self.fake_recording("20261201-090000-aaaa")
        self.assertEqual(rec.recorder_rename("20261201-090000-aaaa", "  周会  ")["name"], "周会")
        self.assertEqual(rec.recorder_list()[0]["name"], "周会")
        for bad in ["", "   ", "字" * 61]:
            with self.assertRaises(UserError):
                rec.recorder_rename("20261201-090000-aaaa", bad)


class DeleteTests(Base):
    def test_delete_removes_only_that_one(self):
        for rid in ["20261201-090000-aaaa", "20261201-100000-bbbb", "20261201-110000-cccc"]:
            self.fake_recording(rid)
        rec.recorder_delete("20261201-100000-bbbb")
        self.assertEqual(sorted(p.name for p in self.dir.glob("*.m4a")),
                         ["20261201-090000-aaaa.m4a", "20261201-110000-cccc.m4a"])
        self.assertEqual([i["id"] for i in rec.recorder_list()], ["20261201-110000-cccc", "20261201-090000-aaaa"])

    def test_cannot_delete_or_trim_active(self):
        rec._active = "20261201-090000-aaaa"
        with self.assertRaises(UserError):
            rec.recorder_delete("20261201-090000-aaaa")
        with self.assertRaises(UserError):
            rec.recorder_trim("20261201-090000-aaaa", 0, 1)

    def test_delete_unknown(self):
        with self.assertRaises(UserError):
            rec.recorder_delete("20261201-090000-zzzz")

    def test_only_delete_unlinks_recordings(self):
        """静态检查：main.py 里删 .m4a 的只有 recorder_delete，和修剪 / 转码失败的半成品。"""
        source = Path(rec.__file__).read_text(encoding="utf-8")
        self.assertEqual(source.count("path.unlink()"), 1)                 # recorder_delete
        self.assertNotIn("rmtree", source)
        self.assertNotIn("os.remove", source)


class TrimValidationTests(Base):
    def setUp(self):
        super().setUp()
        self.fake_recording("20261201-090000-aaaa", name="原", duration=5.0)

    def test_bad_ranges(self):
        for start, end in [(-0.1, 1), (2, 2), (3, 2), (0, 5.2), (1, 1.05), ("x", 1), (None, 1)]:
            with self.assertRaises(UserError, msg=(start, end)):
                rec.recorder_trim("20261201-090000-aaaa", start, end)

    def test_trim_failure_leaves_no_half_file_and_keeps_original(self):
        def broken(src, dst, start=None, end=None):
            dst.write_bytes(b"half")
            raise UserError("ffmpeg 转码失败：模拟")
        with patch.object(rec, "_transcode", broken):
            with self.assertRaises(UserError):
                rec.recorder_trim("20261201-090000-aaaa", 1, 2)
        self.assertEqual([p.name for p in self.dir.glob("*.m4a")], ["20261201-090000-aaaa.m4a"])
        self.assertEqual(len(rec.recorder_list()), 1)

    def test_trim_adds_new_and_keeps_original(self):
        def fake(src, dst, start=None, end=None):
            dst.write_bytes(src.read_bytes()[:1])
            self.assertEqual((start, end), (1.2, 3.4))
        with patch.object(rec, "_transcode", fake), patch.object(rec, "probe_duration", return_value=2.2):
            clip = rec.recorder_trim("20261201-090000-aaaa", 1.23, 3.37)
        self.assertEqual(clip["name"], "原（剪辑）")
        self.assertEqual(clip["source"], "20261201-090000-aaaa")
        self.assertEqual(clip["duration"], 2.2)
        listed = rec.recorder_list()
        self.assertEqual(listed[0]["id"], clip["id"])        # 最新在上
        self.assertEqual((listed[0]["name"], listed[0]["source"]), ("原（剪辑）", "20261201-090000-aaaa"))  # 索引里也是剪辑名
        original = next(i for i in listed if i["id"] == "20261201-090000-aaaa")
        self.assertEqual((original["name"], original["duration"]), ("原", 5.0))
        self.assertEqual((self.dir / "20261201-090000-aaaa.m4a").read_bytes(), b"m4a")


class ChunkAndRecoverTests(Base):
    def test_begin_chunk_offsets(self):
        begun = rec.recorder_begin()
        self.assertTrue(get_state()["recorder_recording"])
        with self.assertRaises(UserError):
            rec.recorder_begin()                          # 同一时间只录一条
        rid = begun["id"]
        self.assertEqual(rec.append_chunk(rid, 0, b"abc"), (True, 3))
        self.assertEqual(rec.append_chunk(rid, 0, b"abc"), (False, 3))   # 重发不写两遍
        self.assertEqual(rec.append_chunk(rid, 3, b"de"), (True, 5))
        self.assertEqual(Path(self.temp.name, "recordings", ".parts", f"{rid}.webm").read_bytes(), b"abcde")
        with self.assertRaises(UserError):
            rec.append_chunk("20261201-090000-zzzz", 0, b"x")             # 不是正在录的

    def test_empty_recording_is_dropped(self):
        rid = rec.recorder_begin()["id"]
        with self.assertRaises(UserError):
            rec.recorder_finish(rid)
        self.assertFalse(get_state()["recorder_recording"])
        self.assertEqual(list(self.dir.glob("*.m4a")), [])

    def test_failed_conversion_keeps_parts(self):
        rid = rec.recorder_begin()["id"]
        rec.append_chunk(rid, 0, b"garbage")
        with patch.object(rec, "_transcode", side_effect=UserError("坏了")):
            rec.recorder_recover()
        self.assertTrue((self.dir / ".parts" / f"{rid}.webm").exists())
        self.assertFalse(get_state()["recorder_recording"])

    def test_startup_hook_leaves_live_recording_alone(self):
        """启动钩子排在别的扩展后面跑，那时页面可能已经开始新录音：只收上次留下的分块。"""
        rec.parts_dir()
        old = "20261130-235900-oldd"
        (self.dir / ".parts" / f"{old}.webm").write_bytes(b"old")
        live = rec.recorder_begin()["id"]
        rec.append_chunk(live, 0, b"live")

        def fake(src, dst, start=None, end=None):
            dst.write_bytes(b"m4a")
        with patch.object(rec, "_transcode", fake), patch.object(rec, "probe_duration", return_value=1.0),                 patch.object(rec, "_LEFTOVER_AT_LOAD", [old, live]):
            rec._recover_on_startup()
        self.assertEqual(rec._active, live)
        self.assertTrue(get_state()["recorder_recording"])
        self.assertTrue((self.dir / ".parts" / f"{live}.webm").exists())
        self.assertEqual(rec.append_chunk(live, 4, b"more"), (True, 8))
        self.assertEqual([i["id"] for i in rec.recorder_list()], [old])
        self.assertTrue(rec.recorder_list()[0]["unfinished"])

    def test_recover_survives_unexpected_error(self):
        rec.parts_dir()
        for rid in ["20261201-090000-aaaa", "20261201-090000-bbbb"]:
            (self.dir / ".parts" / f"{rid}.webm").write_bytes(b"x")
        calls = []

        def flaky(rid, unfinished):
            calls.append(rid)
            if rid.endswith("aaaa"):
                raise ValueError("意外")
            return {"id": rid}
        with patch.object(rec, "_finalize", flaky):
            self.assertEqual(rec.recorder_recover(), [{"id": "20261201-090000-bbbb"}])
        self.assertEqual(calls, ["20261201-090000-aaaa", "20261201-090000-bbbb"])

    def test_http_routes_check_token(self):
        rid = rec.recorder_begin()["id"]
        status, _, _ = rec.http_chunk({"X-Recorder-Id": rid, "X-Recorder-Offset": "0"}, b"x")
        self.assertEqual(status, 401)
        headers = {"X-Recorder-Token": rec.TOKEN, "X-Recorder-Id": rid, "X-Recorder-Offset": "0"}
        self.assertEqual(rec.http_chunk(headers, b"xy")[0], 200)
        status, body, _ = rec.http_chunk(headers, b"xy")
        self.assertEqual((status, json.loads(body)["size"]), (409, 2))
        self.assertEqual(rec.http_file({}, b'{"id": "x"}')[0], 401)
        self.assertEqual(rec.http_file({"X-Recorder-Token": rec.TOKEN}, b'{"id": "../index"}')[0], 400)
        self.assertEqual(rec.http_file({"X-Recorder-Token": rec.TOKEN}, b'{"id": "20261201-090000-zzzz"}')[0], 404)
        self.fake_recording("20261201-090000-aaaa", data=b"AUDIO")
        status, data, ctype = rec.http_file({"X-Recorder-Token": rec.TOKEN}, b'{"id": "20261201-090000-aaaa"}')
        self.assertEqual((status, data, ctype), (200, b"AUDIO", "audio/mp4"))

    def test_copy_path_puts_only_absolute_path(self):
        self.fake_recording("20261201-090000-aaaa")
        copied = []
        fake_native = type(sys)("native")
        fake_native.set_clipboard = copied.append
        with patch.dict(sys.modules, {"native": fake_native}):
            self.assertEqual(rec.recorder_copy_path("20261201-090000-aaaa"), "已复制路径")
        self.assertEqual(len(copied), 1)
        path = copied[0]
        self.assertTrue(Path(path).is_absolute())
        self.assertNotIn("\n", path)
        self.assertEqual(Path(path), (self.dir / "20261201-090000-aaaa.m4a").resolve())

    def test_mcp_tool_is_read_only_list(self):
        registered = {}

        class FakeMcp:
            def tool(self, name, description, params=None, required=None, access="use", targets=None, **kw):
                def deco(fn):
                    registered[name] = (fn, access, targets)
                    return fn
                return deco
        with patch.object(rec.extensions, "module", return_value=FakeMcp()):
            rec.register_tools()
        self.assertEqual(list(registered), ["recorder_list"])
        fn, access, targets = registered["recorder_list"]
        self.assertEqual((access, targets), ("read", ["group:工具"]))
        self.fake_recording("20261201-090000-aaaa", name="甲", duration=3.0, unfinished=True)
        out = fn()
        self.assertEqual(set(out[0]), {"name", "duration", "created", "path", "unfinished"})
        self.assertEqual((out[0]["name"], out[0]["duration"], out[0]["unfinished"]), ("甲", 3.0, True))


@unittest.skipUnless(FFMPEG, "没有 ffmpeg")
class RealFfmpegTests(Base):
    def record(self, seconds=3.0):
        rid = rec.recorder_begin()["id"]
        src = Path(self.temp.name, "src.webm")
        make_webm(src, seconds)
        data = src.read_bytes()
        rec.append_chunk(rid, 0, data[:1000])
        rec.append_chunk(rid, 1000, data[1000:])
        return rid

    def test_finish_transcodes_to_m4a(self):
        rid = self.record(3.0)
        item = rec.recorder_finish(rid)
        self.assertFalse(item["unfinished"])
        self.assertAlmostEqual(item["duration"], 3.0, delta=0.15)
        self.assertTrue(Path(item["path"]).read_bytes()[4:8] == b"ftyp")   # MP4 容器
        self.assertFalse((self.dir / ".parts" / f"{rid}.webm").exists())
        self.assertFalse(get_state()["recorder_recording"])

    def test_crash_leftover_becomes_unfinished(self):
        rid = self.record(2.0)
        part = self.dir / ".parts" / f"{rid}.webm"
        part.write_bytes(part.read_bytes()[: part.stat().st_size * 2 // 3])   # 模拟崩溃时最后一块没写完
        rec._active = None
        with patch.object(rec, "_LEFTOVER_AT_LOAD", [rid]):
            rec._recover_on_startup()
        listed = rec.recorder_list()
        self.assertEqual(len(listed), 1)
        self.assertTrue(listed[0]["unfinished"])
        self.assertGreater(listed[0]["duration"], 0.5)
        self.assertFalse(part.exists())

    def test_real_trim(self):
        item = rec.recorder_finish(self.record(3.0))
        clip = rec.recorder_trim(item["id"], 0.5, 1.7)
        self.assertAlmostEqual(clip["duration"], 1.2, delta=0.1)
        self.assertEqual(rec.recorder_list()[0]["name"], item["name"] + "（剪辑）")
        self.assertEqual(len(rec.recorder_list()), 2)
        self.assertTrue(Path(item["path"]).exists())
        self.assertFalse(list(self.dir.glob("*.tmp.m4a")))


if __name__ == "__main__":
    unittest.main()
