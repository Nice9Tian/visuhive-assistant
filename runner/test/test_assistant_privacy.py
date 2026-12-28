"""Linux CLI cache retirement is scoped to local ledger, never to network-provided paths."""
from contextlib import closing
import json
import os
from pathlib import Path
import sqlite3
import sys
import tempfile
import unittest
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / 'assistant' / 'lib'))
from assistant_runner.cache import CacheLedger
from assistant_runner.routes import ROUTE_SPECS


def route(kind):
    return next(spec for spec in ROUTE_SPECS if spec.cli == kind)


class CacheTests(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.home = Path(tmp.name)
        self.work = str(self.home / 'work')
        self.ledger = CacheLedger(self.work, self.home)

    def seed(self, rel, data='transcript'):
        path = self.home / rel
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_text(data)
        return path

    def test_reconcile_after_restart_only_registered(self):
        patterns = {
            'opencode': '.local/share/opencode/storage/session/project/{}.json',
            'agy': '.gemini/antigravity-cli/conversations/{}.pb',
            'claude': '.claude/projects/-my-project/{}.jsonl',
            'codex': '.codex/sessions/2026/12/28/rollout-2026-12-28T10-01-01-{}.jsonl',
        }
        removals, untouched = [], []
        for kind, pattern in patterns.items():
            sid = kind + '-owned'
            removals.append(self.seed(pattern.format(sid)))
            untouched.append(self.seed(pattern.format('extra-' + sid)))
            self.ledger.record('cloud-main', route(kind), sid)
        removals.append(self.seed('.claude/projects/-my-project/claude-owned/subagents/chat'))
        removals.append(self.seed('.gemini/antigravity/brain/agy-owned/log'))
        index = self.seed('.codex/history.jsonl', '{"session_id":"codex-owned"}\n{"session_id":"other"}\n')
        self.assertEqual(self.ledger.path.stat().st_mode & 0o777, 0o600)
        restarted = CacheLedger(self.work, self.home)
        restarted.reconcile({'agentId': 'win-pc', 'active': []})
        self.assertTrue(all(p.exists() for p in removals))
        restarted.reconcile({'agentId': 'cloud-main', 'active': [{'route': route('agy').id, 'sessionId': 'agy-owned'}]})
        self.assertTrue(removals[1].exists())
        self.assertFalse(removals[0].exists())
        restarted.reconcile({'agentId': 'cloud-main', 'active': []})
        self.assertFalse(any(p.exists() for p in removals))
        self.assertTrue(all(p.exists() for p in untouched))
        self.assertEqual(index.read_text(), '{"session_id":"other"}\n')
        self.assertEqual(json.loads(self.ledger.path.read_text()), [])

    def test_concurrent_disposable_writer_survives_other_job_reconcile_and_drain(self):
        def start(sid, disposable):
            self.ledger.record('cloud-main', route('opencode'), sid, disposable, owner=sid)
            return self.seed(f'.local/share/opencode/storage/session/demo/{sid}.json')

        compact = start('ses_snapshot', True)
        private = start('ses_private', True)
        fresh = start('ses_fresh', False)
        self.ledger.reconcile({'agentId': 'cloud-main', 'active': []})
        self.ledger.release('ses_snapshot')
        self.assertFalse(compact.exists())
        self.assertTrue(private.exists())
        self.ledger.release('ses_private')
        self.assertFalse(private.exists())
        self.ledger.release('ses_fresh')
        self.assertTrue(fresh.exists())
        self.ledger.reconcile({'agentId': 'cloud-main', 'active': []})
        self.assertFalse(fresh.exists())

    def test_opencode_sqlite_and_restart_retry(self):
        path = self.seed('.local/share/opencode/opencode.db', '')
        with closing(sqlite3.connect(path)) as db:
            db.executescript('''
                CREATE TABLE session (id TEXT PRIMARY KEY);
                CREATE TABLE message (session_id TEXT, body TEXT);
                INSERT INTO session VALUES ('ses_demo'), ('ses_demo2');
                INSERT INTO message VALUES ('ses_demo','private-transcript'), ('ses_demo2','keep');
            ''')
        self.ledger.record('cloud-main', route('opencode'), 'ses_demo', disposable=True)
        with patch('assistant_runner.cache._erase', side_effect=OSError('busy')):
            self.ledger.drain()
        self.assertTrue(json.loads(self.ledger.path.read_text())[0]['pending'])
        CacheLedger(self.work, self.home).drain()
        with closing(sqlite3.connect(path)) as db:
            self.assertEqual(db.execute('SELECT * FROM session').fetchall(), [('ses_demo2',)])
            self.assertEqual(db.execute('SELECT * FROM message').fetchall(), [('ses_demo2', 'keep')])
        self.assertNotIn(b'private-transcript', path.read_bytes())

    def test_symlinks_and_traversal(self):
        for bad in ('../other', '/other', '.*', 'a/b', 'c\\d', '', None):
            self.ledger.record('cloud-main', route('claude'), bad, disposable=True)
        self.assertEqual(self.ledger.entries, [])
        outside = self.seed('outside/known.jsonl')
        linked = self.home / '.claude/projects/link'
        linked.parent.mkdir(parents=True)
        os.symlink(outside.parent, linked)
        self.ledger.record('cloud-main', route('claude'), 'known', disposable=True)
        self.ledger.drain()
        self.assertEqual(outside.read_text(), 'transcript')
