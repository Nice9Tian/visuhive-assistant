import os
import tempfile
import unittest
from unittest import mock

import main
from registry import UserError


class AutoTrackingSettingsTests(unittest.TestCase):
    def setUp(self):
        self.directory = tempfile.TemporaryDirectory()
        self.environment = mock.patch.dict(os.environ, {"WINAUTO_DATA_DIR": self.directory.name})
        self.environment.start()

    def tearDown(self):
        self.environment.stop()
        self.directory.cleanup()

    def test_round_trip_deduplicates_and_target_wins_over_block(self):
        rule = {"exe": r"C:\Apps\Demo.exe", "class": "DemoWindow"}
        value = main.auto_tracking_set(True, [rule, rule], [rule])
        self.assertEqual(value, {"autoAdd": True, "targets": [rule], "blocked": []})
        self.assertEqual(main.auto_tracking_get(), value)

    def test_invalid_rule_rejected(self):
        with self.assertRaises(UserError):
            main.auto_tracking_set(False, [{"exe": "x.exe"}], [])


if __name__ == "__main__":
    unittest.main()
