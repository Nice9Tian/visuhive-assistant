"""Private, durable CLI cache ledger. The network can retire entries, never add paths."""
from __future__ import annotations

from contextlib import closing
import hashlib
import json
import os
from pathlib import Path
import re
import shutil
import sqlite3
import tempfile
import threading
from functools import wraps


_ID = re.compile(r"[A-Za-z0-9][A-Za-z0-9_-]{0,159}")
_KINDS = {"opencode", "agy", "claude", "codex"}


def _safe(path: Path) -> bool:
    # No symlink components, including broken links. Never recursively follow symlinks.
    return path.is_absolute() and '..' not in path.parts and path.resolve() == path


def _remove(path: Path) -> None:
    if not _safe(path) or path.is_symlink():
        return
    if path.is_dir():
        shutil.rmtree(path)
    elif path.is_file():
        path.unlink()


def _write(path: Path, data: bytes) -> None:
    if not _safe(path):
        raise ValueError('invalid state path')
    path.parent.mkdir(mode=0o700, parents=True, exist_ok=True)
    fd, tmp = tempfile.mkstemp(dir=path.parent)
    try:
        with os.fdopen(fd, 'wb') as f:
            f.write(data)
            f.flush()
            os.fsync(f.fileno())
        os.replace(tmp, path)
    finally:
        Path(tmp).unlink(missing_ok=True)


def _filter_index(path: Path, sid: str) -> None:
    if not _safe(path) or not path.is_file():
        return
    original = path.read_bytes()
    kept = []
    for line in original.splitlines(keepends=True):
        try:
            obj = json.loads(line)
        except (ValueError, UnicodeError):
            obj = None
        if isinstance(obj, dict) and any(obj.get(k) == sid for k in ('sessionId', 'session_id', 'id')):
            continue
        kept.append(line)
    if len(b''.join(kept)) != len(original):
        if path.read_bytes() != original:
            raise OSError('index changed')
        _write(path, b''.join(kept))


def _purge_db(path: Path, sid: str) -> None:
    if not _safe(path) or not path.is_file() or path.stat().st_nlink != 1:
        return
    if any(not _safe(Path(str(path) + suffix)) for suffix in ('-wal', '-shm', '-journal')):
        raise OSError('unsafe sqlite sidecar')
    with closing(sqlite3.connect(path.as_uri() + '?mode=rw', uri=True, timeout=2)) as db:
        db.execute('PRAGMA trusted_schema=OFF')
        db.execute('PRAGMA secure_delete=ON')
        # Delete only by exact foreign key; don't cascade through unrelated child sessions.
        db.execute('PRAGMA foreign_keys=OFF')
        with db:
            for table in ('part', 'message', 'todo', 'session_share', 'session'):
                column = 'id' if table == 'session' else 'session_id'
                columns = db.execute(f'PRAGMA table_info("{table}")')
                if column in {row[1] for row in columns}:
                    db.execute(f'DELETE FROM "{table}" WHERE {column}=?', (sid,))
        if db.execute('PRAGMA wal_checkpoint(TRUNCATE)').fetchone()[0]:
            raise OSError('checkpoint busy')


def _erase(home: Path, kind: str, sid: str) -> None:
    if kind == 'opencode':
        base = home / '.local/share/opencode'
        _purge_db(base / 'opencode.db', sid)
        storage = base / 'storage'
        for path in (storage / 'session').glob(f'*/{sid}.json'):
            _remove(path)
        for path in (storage / 'message' / sid).glob('*.json'):
            if _ID.fullmatch(path.stem):
                _remove(storage / 'part' / path.stem)
        for path in (storage / 'message' / sid, storage / 'session_diff' / f'{sid}.json',
                     storage / 'session' / f'{sid}.json', base / 'sessions' / sid):
            _remove(path)
    elif kind == 'agy':
        for root in ('antigravity-cli', 'antigravity'):
            for folder in ('conversations', 'brain', 'sessions', 'annotations'):
                for suffix in ('', '.pb', '.json', '.jsonl'):
                    _remove(home / '.gemini' / root / folder / (sid + suffix))
    elif kind == 'claude':
        base = home / '.claude'
        for folder in (base / 'projects').glob('*'):
            _remove(folder / (sid + '.jsonl'))
            _remove(folder / sid)  # subagents and tool result spill files
        _remove(base / 'file-history' / sid)
        _filter_index(base / 'history.jsonl', sid)
    elif kind == 'codex':
        base = home / '.codex'
        for folder in ('sessions', 'archived_sessions'):
            if not _safe(base / folder):
                continue
            for path in (base / folder).rglob('*.jsonl'):
                if path.stem == sid or re.fullmatch(r'rollout-\d{4}-\d\d-\d\dT\d\d-\d\d-\d\d-' + re.escape(sid), path.stem):
                    _remove(path)
        _filter_index(base / 'session_index.jsonl', sid)
        _filter_index(base / 'history.jsonl', sid)


def _locked(fn):
    # Multiple streaming parsers record sessions on the event loop while
    # reconcile/drain and SQLite cleanup run in the thread pool.
    @wraps(fn)
    def call(self, *args, **kwargs):
        with self._mutex:
            return fn(self, *args, **kwargs)
    return call


class CacheLedger:
    def __init__(self, workdir: str, home: Path | None = None):
        self._mutex = threading.RLock()
        self.home = (home or Path.home()).resolve()
        self.workdir = str(Path(workdir).resolve())
        scope = hashlib.sha256(os.fsencode(self.workdir)).hexdigest()[:24]
        self.path = self.home / '.local/state/assistant-runner' / f'cache-{scope}.json'
        self.entries = []
        self._held = {}
        if self.path.exists() and _safe(self.path):
            entries = json.loads(self.path.read_text())
            self.entries = [e for e in entries if isinstance(e, dict) and e.get('workdir') == self.workdir
                            and e.get('cliKind') in _KINDS and _ID.fullmatch(str(e.get('sessionId') or ''))
                            and isinstance(e.get('sessionId'), str) and isinstance(e.get('route'), str)]

    def _save(self):
        _write(self.path, json.dumps(self.entries).encode())

    @_locked
    def record(self, agent: str, route, sid: str | None, disposable: bool = False, *, owner=None):
        if route.cli not in _KINDS or not isinstance(sid, str) or not _ID.fullmatch(sid):
            return
        if owner is not None:
            self._held.setdefault(owner, set()).add((route.cli, sid))
        for entry in self.entries:
            if entry['sessionId'] == sid and entry['cliKind'] == route.cli:
                if disposable and not entry['pending']:
                    entry['pending'] = True
                    self._save()
                return
        self.entries.append(dict(agentId=agent, route=route.id, cliKind=route.cli, sessionId=sid,
                                 workdir=self.workdir, pending=disposable))
        self._save()

    @_locked
    def release(self, owner):
        self._held.pop(owner, None)
        self.drain()

    def _busy(self, entry):
        key = (entry['cliKind'], entry['sessionId'])
        return any(key in handles for handles in self._held.values())

    @_locked
    def reconcile(self, sync):
        if not isinstance(sync, dict) or not isinstance(sync.get('active'), list) or not sync.get('agentId'):
            return
        active = {(s.get('route'), s.get('sessionId')) for s in sync['active'] if isinstance(s, dict)}
        for e in self.entries:
            if e.get('agentId') == sync['agentId'] and not self._busy(e) and (e['route'], e['sessionId']) not in active:
                e['pending'] = True
        self.drain()

    @_locked
    def drain(self):
        pending = [e for e in self.entries if e.get('pending') and not self._busy(e)]
        if not pending:
            return
        self._save()  # survive SIGKILL / busy SQLite; idempotent on restart
        for e in pending:
            try:
                _erase(self.home, e['cliKind'], e['sessionId'])
            except (sqlite3.Error, OSError, RuntimeError, ValueError):
                continue
            self.entries.remove(e)
        self._save()
