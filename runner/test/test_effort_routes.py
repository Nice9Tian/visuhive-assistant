"""Validate the complete runner catalog without using an installed model or credentials."""

import json
import os
from pathlib import Path
import sys
import tempfile
import unittest
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / 'assistant/lib'))
from assistant_runner.adapters import CliBinaries, QuotaChecker, build_cli_invocation
from assistant_runner.routes import FLASH, load_routes, resolve_route


class EffortRoutes(unittest.TestCase):
    def catalog(self, **env):
        with patch.dict(os.environ, env, clear=True):
            routes, default = load_routes()
        self.assertEqual([r.id for r in routes if r.default], [default])
        return {r.id: r for r in routes}

    def test_matrix_and_argv(self):
        routes = self.catalog(ASSISTANT_OPENCODE_GPT_ENABLED='1', ASSISTANT_CODEX_GPT_ENABLED='1',
                              ASSISTANT_OPENCODE_OPENAI_PROVIDER='deskopenai')
        self.assertEqual(len(routes), 65)
        self.assertEqual(len({r.label for r in routes.values()}), 65)
        self.assertTrue(routes[FLASH].default)
        self.assertEqual(resolve_route('opencode:deepseek/deepseek-flash').id, FLASH)
        self.assertEqual(resolve_route('claude:opus').id, 'claude:opus#high')
        self.assertEqual(resolve_route('codex:default').id, 'codex:gpt-6.3-astra#high')
        self.assertNotRegex(' '.join(routes), 'v4-pro|6.2-astra|hydrogen')
        for model, count in [('gpt-6.3-astra', 7), ('gpt-6.2-sol', 6), ('gpt-6.1-terra', 6), ('gpt-6-luna', 5)]:
            self.assertEqual(sum(r.cli == 'codex' and r.model == model for r in routes.values()), count)
        with tempfile.TemporaryDirectory() as tmp:
            base_env = {'XDG_RUNTIME_DIR': tmp, 'OPENCODE_CONFIG': '/example/config.json'}
            for r in routes.values():
                public = r.to_public_dict()
                self.assertNotIn('deskopenai', str(public))
                self.assertTrue(public['available'])
                self.assertIn(public['effort'], r.id)
                for sid in (None, 'session_1'):
                    with self.subTest(route=r.id, resume=sid):
                        argv, stdin, env, _ = build_cli_invocation(r, 'private-prompt', sid, CliBinaries(), base_env)
                        self.assertIn(b'private-prompt', stdin)
                        self.assertNotIn('private-prompt', argv)
                        self.assertEqual('session_1' in argv, bool(sid))
                        flag = '-m' if r.cli in ('opencode', 'codex') else '--model'
                        model = argv[argv.index(flag) + 1]
                        if r.cli == 'opencode':
                            self.assertEqual(model, r.id.split(':')[1].replace('openai/', 'deskopenai/'))
                            self.assertEqual(env['OPENCODE_CONFIG'], base_env['OPENCODE_CONFIG'])
                            self.assertIn('read-sessions', env['OPENCODE_CONFIG_CONTENT'])
                        elif r.cli == 'agy':
                            self.assertEqual(model, r.id.split(':')[1])
                            self.assertTrue(model.endswith('-' + r.effort))
                        else:
                            self.assertEqual(f'{model}#{argv[argv.index("--effort") + 1]}', r.id.split(':')[1])
                        self.assertEqual('--effort' in argv, r.cli in ('codex', 'claude'))

    def test_authorization_and_disabled_routes_fail_closed(self):
        oc = 'opencode:openai/gpt-6.3-astra-fast#high'
        cx = 'codex:gpt-6.3-astra#persistent'
        for key, enabled, other in [('OPENCODE', oc, cx), ('CODEX', cx, oc)]:
            routes = self.catalog(**{f'ASSISTANT_{key}_GPT_ENABLED': '1'})
            self.assertFalse(routes[enabled].unavailable_reason)
            self.assertFalse(routes[enabled].to_public_dict(available=False)['available'])
            self.assertIn('未授权', routes[other].to_public_dict()['unavailableReason'])
        routes = self.catalog(ASSISTANT_CLAUDE_ENABLED='0', ASSISTANT_DISABLED_ROUTES=f'{cx}, {oc}',
                              ASSISTANT_OPENCODE_GPT_ENABLED='1', ASSISTANT_CODEX_GPT_ENABLED='1')
        for rid in (cx, oc, 'claude:sonnet#low', 'claude:opus#max'):
            self.assertFalse(routes[rid].to_public_dict()['available'])
            with self.assertRaises(ValueError):
                build_cli_invocation(routes[rid], 'ignore', None, CliBinaries())
        for provider in ('-m', 'https://example.invalid', 'bad/model', 'a#none', 'bad option'):
            with self.assertRaises(ValueError):
                self.catalog(ASSISTANT_OPENCODE_OPENAI_PROVIDER=provider)

    def test_agy_quota_groups_are_independent(self):
        checker = QuotaChecker()
        for weekly, five_hour in [(0, 1), (1, .20), (1, 1)]:
            groups = [
                {'name': 'Gemini Models', 'buckets': [{'window': 'weekly', 'remaining_fraction': .9},
                                                      {'window': '5h', 'remaining_fraction': .9}]},
                {'name': 'Claude and GPT models', 'buckets': [{'window': 'weekly', 'remaining_fraction': weekly},
                                                              {'window': '5h', 'remaining_fraction': five_hour}]},
            ]
            snap = checker.parse_usage_json(json.dumps({'command': {'data': {'groups': groups}}}))
            self.assertTrue(checker.check_agy_allowed(snap, 'gemini-4-neon-high')[0])
            allowed, reason = checker.check_agy_allowed(snap, 'claude-opus-5-5-medium')
            self.assertEqual(allowed, weekly == five_hour == 1)
            if not allowed:
                self.assertIn('Claude', reason)
            self.assertEqual(snap.to_dict()['gemini'], {'weeklyPct': 90, 'fiveHourPct': 90})
            snap.gemini_weekly_remaining = 0
            self.assertEqual(checker.check_agy_allowed(snap, 'claude-sonnet-5-5-high')[0], allowed)
