import importlib.util
import os
from pathlib import Path
import sys
import tempfile
import unittest
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[2] / 'backend'))
spec = importlib.util.spec_from_file_location('glow_settings', Path(__file__).with_name('main.py'))
glow = importlib.util.module_from_spec(spec)
spec.loader.exec_module(glow)


class GlowSettingsTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        env = patch.dict(os.environ, {'WINAUTO_DATA_DIR': self.temp.name})
        env.start()
        self.addCleanup(self.temp.cleanup)
        self.addCleanup(env.stop)

    def test_saved_filters_and_enabled_roundtrip(self):
        glow.settings_set(False, ['panel:table', 'panel:table'], ['doc_read'])
        self.assertEqual(glow.settings_get(), {'enabled': False, 'excludedPages': ['panel:table'], 'excludedTools': ['doc_read']})

    def test_invalid_config_does_not_overwrite(self):
        glow.settings_set(excludedTools=['doc_write'])
        for kwargs in ({'enabled': 'false'}, {'excludedPages': 'panel:table'}, {'excludedTools': [None]}):
            with self.subTest(kwargs=kwargs), self.assertRaises(glow.UserError):
                glow.settings_set(**kwargs)
        self.assertEqual(glow.settings_get()['excludedTools'], ['doc_write'])

    def test_corrupt_file_uses_defaults(self):
        for raw in ('{', '[]', '{"excludedTools":null}'):
            Path(self.temp.name, 'glow-settings.json').write_text(raw)
            self.assertEqual(glow.settings_get(), {'enabled': True, 'excludedPages': [], 'excludedTools': []})


if __name__ == '__main__': unittest.main()
