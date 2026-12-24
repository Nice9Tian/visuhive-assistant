"""排版策略持久化、校验与事件测试。"""
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

import main as policy
from registry import UserError


class LayoutPolicyTests(unittest.TestCase):
    def setUp(self):
        self.temporary = tempfile.TemporaryDirectory()
        policy.RULE_FILE = Path(self.temporary.name) / "layout-policy.json"

    def tearDown(self):
        self.temporary.cleanup()

    def test_round_trip_and_event(self):
        with patch.object(policy.events, "emit") as emit:
            result = policy.layout_policy_set("panel:clock", False)
        self.assertFalse(result["managed"])
        self.assertEqual(policy.layout_policy_get(), {"rules": {"panel:clock": False}})
        emit.assert_called_once_with("layout_policy", result)

    def test_rejects_invalid_values(self):
        with self.assertRaisesRegex(UserError, "widget_id"):
            policy.layout_policy_set("", True)
        with self.assertRaisesRegex(UserError, "managed"):
            policy.layout_policy_set("panel:clock", "false")

    def test_corrupt_file_recovers_as_empty(self):
        policy.RULE_FILE.write_text("not-json", encoding="utf-8")
        self.assertEqual(policy.layout_policy_get(), {"rules": {}})


if __name__ == "__main__":
    unittest.main()
