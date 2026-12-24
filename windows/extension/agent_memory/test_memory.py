import importlib.util
import json
import sys
import tempfile
import types
import unittest
from pathlib import Path


def load_memory():
    events = types.ModuleType("events")
    events.emitted = []
    events.emit = lambda name, data=None: events.emitted.append((name, data))
    extensions = types.ModuleType("extensions")
    class FakeMcp:
        def tool(self, *args, **kwargs):
            return lambda fn: fn
    extensions.module = lambda name: FakeMcp()
    paths = types.ModuleType("paths")
    paths.user_file = lambda name: Path(name)
    registry = types.ModuleType("registry")
    class UserError(Exception):
        pass
    registry.UserError = UserError
    registry.on_startup = lambda fn: fn
    names = ("events", "extensions", "paths", "registry")
    saved = {name: sys.modules.get(name) for name in names}
    sys.modules.update(events=events, extensions=extensions, paths=paths, registry=registry)
    try:
        spec = importlib.util.spec_from_file_location("memory_under_test", Path(__file__).with_name("main.py"))
        module = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(module)
        return module, events
    finally:
        for name, value in saved.items():
            if value is None:
                sys.modules.pop(name, None)
            else:
                sys.modules[name] = value


class MemoryTests(unittest.TestCase):
    def setUp(self):
        self.memory, self.events = load_memory()
        self.temp = tempfile.TemporaryDirectory()
        self.path = Path(self.temp.name) / "agent_memories.json"
        self.memory._file = lambda: self.path
        self.memory._loaded = False
        self.memory._memories = []

    def tearDown(self):
        self.temp.cleanup()

    def test_default_is_seeded_once_and_can_be_deleted(self):
        items = self.memory.list_memories()
        self.assertEqual([item["title"] for item in items], ["开机启动任务"])
        self.memory.delete(items[0]["id"])
        self.memory._loaded = False
        self.memory._memories = []
        self.assertEqual(self.memory.list_memories(), [])

    def test_catalog_never_contains_full_content(self):
        item = self.memory.create("偏好", "语气偏好", "这是绝不能直接注入的秘密正文")
        catalog = self.memory.catalog_prompt()
        self.assertIn(item["id"], catalog)
        self.assertIn("语气偏好", catalog)
        self.assertNotIn("秘密正文", catalog)
        self.assertIn("秘密正文", self.memory.get_memory(item["id"])["content"])

    def test_crud_is_persistent_and_emits_redacted_list(self):
        item = self.memory.create("项目", "项目说明", "第一版")
        changed = self.memory.update(item["id"], summary="新说明", content="第二版")
        self.assertEqual(changed["content"], "第二版")
        payload = json.loads(self.path.read_text(encoding="utf-8"))
        self.assertEqual(next(x for x in payload["memories"] if x["id"] == item["id"])["content"], "第二版")
        event_item = next(x for x in self.events.emitted[-1][1]["memories"] if x["id"] == item["id"])
        self.assertNotIn("content", event_item)

    # ---------- 跨设备同步（MemorySync） ----------

    def test_delete_leaves_a_tombstone_and_merge_respects_it(self):
        kept = self.memory.create("留着", "说明", "正文")
        gone = self.memory.create("删掉", "说明", "正文")
        sync = self.memory.MemorySync()
        before_delete = sync.export()
        self.memory.delete(gone["id"])
        after_delete = sync.export()
        self.assertIn(gone["id"], after_delete["deleted"])
        # 另一台机器还拿着删之前的那份：合并后也不会把它带回来
        merged = self.memory.merge_memories(after_delete, before_delete)
        ids = [m["id"] for m in merged["memories"]]
        self.assertIn(kept["id"], ids)
        self.assertNotIn(gone["id"], ids)

    def test_merge_keeps_the_newer_edit_of_the_same_memory(self):
        item = self.memory.create("偏好", "说明", "旧")
        sync = self.memory.MemorySync()
        local = sync.export()
        remote = json.loads(json.dumps(local))
        target = next(m for m in remote["memories"] if m["id"] == item["id"])
        target["content"], target["updated"] = "那台改的", "2099-01-01T00:00:00"
        remote["memories"].append({"id": "fromthere1", "title": "那台新建", "summary": "s", "content": "c",
                                   "created": "2026-01-01T00:00:00", "updated": "2026-01-01T00:00:00", "builtin": ""})
        merged = self.memory.merge_memories(local, remote)
        by_id = {m["id"]: m for m in merged["memories"]}
        self.assertEqual(by_id[item["id"]]["content"], "那台改的")
        self.assertIn("fromthere1", by_id)

    def test_fresh_machine_takes_the_other_side_instead_of_duplicating_the_default(self):
        sync = self.memory.MemorySync()
        fresh = sync.export()
        self.assertTrue(sync.is_empty(fresh))
        self.memory.create("自己的", "说明", "正文")
        self.assertFalse(sync.is_empty(sync.export()))
        # 两边各生成过一条「开机启动任务」：合并后只留较新的那条
        other = json.loads(json.dumps(fresh))
        other["memories"][0]["id"] = "otherdefault"
        other["memories"][0]["updated"] = "2099-01-01T00:00:00"
        merged = self.memory.merge_memories(fresh, other)
        startups = [m for m in merged["memories"] if m["builtin"] == "startup"]
        self.assertEqual([m["id"] for m in startups], ["otherdefault"])

    def test_apply_replaces_local_memories_and_tombstones(self):
        sync = self.memory.MemorySync()
        payload = {"memories": [{"id": "abc", "title": "同步来的", "summary": "s", "content": "c",
                                 "created": "2026-01-01T00:00:00", "updated": "2026-01-01T00:00:00", "builtin": ""}],
                   "deleted": ["old1"], "defaults": {"startupMemory": 1}}
        sync.apply(payload)
        self.assertEqual([m["title"] for m in self.memory.list_memories()], ["同步来的"])
        saved = json.loads(self.path.read_text(encoding="utf-8"))
        self.assertEqual(saved["deleted"], ["old1"])
        self.assertEqual(sync.export()["memories"][0]["id"], "abc")


if __name__ == "__main__":
    unittest.main()
