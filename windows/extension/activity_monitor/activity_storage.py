"""活动监控的 SQLite 持久化层。

数据库文件存于用户数据目录（paths.user_file("activity_monitor.db")），绝不放在代码目录。
包含四张表：
  - window_events: 正常活跃模式下的前台窗口片段 (start_ts, end_ts, process_name, window_title)
  - mode_sessions: 游戏模式 (game) 与离席 (away) 时段
  - assistant_board: 单行可编辑工作板 (id=1, content, updated_at)
  - assistant_notes: 助手按需读写的笔记 (id, title, summary, content, updated_at)
"""
from __future__ import annotations

import sqlite3
import threading
import time
import uuid
from pathlib import Path


SCHEMA_SQL = """
CREATE TABLE IF NOT EXISTS window_events (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    start_ts REAL NOT NULL,
    end_ts REAL NOT NULL,
    process_name TEXT NOT NULL,
    window_title TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_window_events_range
    ON window_events(start_ts, end_ts);

CREATE TABLE IF NOT EXISTS mode_sessions (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    mode TEXT NOT NULL,
    start_ts REAL NOT NULL,
    end_ts REAL,
    meta TEXT NOT NULL DEFAULT ''
);
CREATE INDEX IF NOT EXISTS idx_mode_sessions_mode_range
    ON mode_sessions(mode, start_ts, end_ts);

CREATE TABLE IF NOT EXISTS assistant_board (
    id INTEGER PRIMARY KEY CHECK (id = 1),
    content TEXT NOT NULL DEFAULT '',
    updated_at REAL NOT NULL DEFAULT 0
);

CREATE TABLE IF NOT EXISTS assistant_notes (
    id TEXT PRIMARY KEY,
    title TEXT NOT NULL,
    summary TEXT NOT NULL DEFAULT '',
    content TEXT NOT NULL DEFAULT '',
    updated_at REAL NOT NULL DEFAULT 0
);
"""


class ActivityStorage:
    """线程安全的 SQLite 存储封装。"""

    def __init__(self, db_path: str | Path):
        self.db_path = Path(db_path)
        self.db_path.parent.mkdir(parents=True, exist_ok=True)
        self._lock = threading.RLock()
        self._conn = sqlite3.connect(str(self.db_path), check_same_thread=False)
        self._conn.row_factory = sqlite3.Row
        with self._lock:
            self._conn.execute("PRAGMA journal_mode=WAL")
            self._conn.execute("PRAGMA busy_timeout=5000")
            self._conn.executescript(SCHEMA_SQL)
            self._conn.execute(
                "INSERT OR IGNORE INTO assistant_board (id, content, updated_at) VALUES (1, '', 0)"
            )
            self._conn.commit()

    def close(self):
        with self._lock:
            if self._conn is not None:
                self._conn.close()
                self._conn = None

    # ---------------------------------------------------------------- window_events

    def record_window_event(self, start_ts: float, end_ts: float, process_name: str, window_title: str) -> int | None:
        start_ts = float(start_ts)
        end_ts = float(end_ts)
        if end_ts <= start_ts:
            return None
        process_name = str(process_name or "").strip() or "unknown"
        window_title = str(window_title or "")
        with self._lock:
            cur = self._conn.execute(
                "INSERT INTO window_events (start_ts, end_ts, process_name, window_title) VALUES (?, ?, ?, ?)",
                (start_ts, end_ts, process_name, window_title),
            )
            self._conn.commit()
            return int(cur.lastrowid)

    def query_window_events(self, since_ts: float, until_ts: float) -> list[dict]:
        since_ts = float(since_ts)
        until_ts = float(until_ts)
        if until_ts <= since_ts:
            return []
        with self._lock:
            rows = self._conn.execute(
                """
                SELECT id, start_ts, end_ts, process_name, window_title
                FROM window_events
                WHERE end_ts > ? AND start_ts < ?
                ORDER BY start_ts ASC, id ASC
                """,
                (since_ts, until_ts),
            ).fetchall()
        return [dict(row) for row in rows]

    # ---------------------------------------------------------------- mode_sessions

    def open_mode_session(self, mode: str, start_ts: float, meta: str = "") -> int:
        mode = str(mode or "").strip()
        start_ts = float(start_ts)
        meta = str(meta or "")
        with self._lock:
            # 防止同模式出现未关闭的重复行
            self._conn.execute(
                "UPDATE mode_sessions SET end_ts = ? WHERE mode = ? AND end_ts IS NULL",
                (start_ts, mode),
            )
            cur = self._conn.execute(
                "INSERT INTO mode_sessions (mode, start_ts, end_ts, meta) VALUES (?, ?, NULL, ?)",
                (mode, start_ts, meta),
            )
            self._conn.commit()
            return int(cur.lastrowid)

    def close_mode_session(self, mode: str, end_ts: float, meta: str | None = None) -> int:
        mode = str(mode or "").strip()
        end_ts = float(end_ts)
        with self._lock:
            if meta is not None:
                cur = self._conn.execute(
                    "UPDATE mode_sessions SET end_ts = ?, meta = ? WHERE mode = ? AND end_ts IS NULL",
                    (end_ts, str(meta), mode),
                )
            else:
                cur = self._conn.execute(
                    "UPDATE mode_sessions SET end_ts = ? WHERE mode = ? AND end_ts IS NULL",
                    (end_ts, mode),
                )
            self._conn.commit()
            return int(cur.rowcount)

    def close_all_open_mode_sessions(self, end_ts: float) -> int:
        end_ts = float(end_ts)
        with self._lock:
            cur = self._conn.execute(
                "UPDATE mode_sessions SET end_ts = ? WHERE end_ts IS NULL",
                (end_ts,),
            )
            self._conn.commit()
            return int(cur.rowcount)

    def get_open_mode_sessions(self) -> list[dict]:
        with self._lock:
            rows = self._conn.execute(
                "SELECT id, mode, start_ts, end_ts, meta FROM mode_sessions WHERE end_ts IS NULL ORDER BY start_ts ASC"
            ).fetchall()
        return [dict(row) for row in rows]

    def query_mode_sessions(self, since_ts: float, until_ts: float, mode: str | None = None) -> list[dict]:
        since_ts = float(since_ts)
        until_ts = float(until_ts)
        if until_ts <= since_ts:
            return []
        with self._lock:
            if mode:
                rows = self._conn.execute(
                    """
                    SELECT id, mode, start_ts, end_ts, meta
                    FROM mode_sessions
                    WHERE mode = ? AND start_ts < ? AND (end_ts IS NULL OR end_ts > ?)
                    ORDER BY start_ts ASC, id ASC
                    """,
                    (str(mode), until_ts, since_ts),
                ).fetchall()
            else:
                rows = self._conn.execute(
                    """
                    SELECT id, mode, start_ts, end_ts, meta
                    FROM mode_sessions
                    WHERE start_ts < ? AND (end_ts IS NULL OR end_ts > ?)
                    ORDER BY start_ts ASC, id ASC
                    """,
                    (until_ts, since_ts),
                ).fetchall()
        return [dict(row) for row in rows]

    # ---------------------------------------------------------------- assistant_board

    def board_read(self) -> dict:
        with self._lock:
            row = self._conn.execute(
                "SELECT content, updated_at FROM assistant_board WHERE id = 1"
            ).fetchone()
        if row is None:
            return {"content": "", "updated_at": 0.0}
        return {"content": str(row["content"]), "updated_at": float(row["updated_at"])}

    def board_update(self, content: str, updated_at: float | None = None) -> dict:
        text = str(content or "")
        ts = float(time.time() if updated_at is None else updated_at)
        with self._lock:
            self._conn.execute(
                """
                INSERT INTO assistant_board (id, content, updated_at)
                VALUES (1, ?, ?)
                ON CONFLICT(id) DO UPDATE SET content = excluded.content, updated_at = excluded.updated_at
                """,
                (text, ts),
            )
            self._conn.commit()
        return {"content": text, "updated_at": ts}

    # ---------------------------------------------------------------- assistant_notes

    def note_list(self) -> list[dict]:
        with self._lock:
            rows = self._conn.execute(
                "SELECT id, title, summary, updated_at FROM assistant_notes ORDER BY updated_at DESC, id ASC"
            ).fetchall()
        return [dict(row) for row in rows]

    def note_read(self, note_id: str) -> dict | None:
        nid = str(note_id or "").strip()
        if not nid:
            return None
        with self._lock:
            row = self._conn.execute(
                "SELECT id, title, summary, content, updated_at FROM assistant_notes WHERE id = ?",
                (nid,),
            ).fetchone()
        return dict(row) if row is not None else None

    def note_write(
        self,
        title: str,
        summary: str,
        content: str,
        note_id: str = "",
        updated_at: float | None = None,
    ) -> dict:
        nid = str(note_id or "").strip() or uuid.uuid4().hex[:8]
        title = str(title or "").strip()
        summary = str(summary or "").strip()
        content = str(content or "")
        ts = float(time.time() if updated_at is None else updated_at)
        with self._lock:
            self._conn.execute(
                """
                INSERT INTO assistant_notes (id, title, summary, content, updated_at)
                VALUES (?, ?, ?, ?, ?)
                ON CONFLICT(id) DO UPDATE SET
                    title = excluded.title,
                    summary = excluded.summary,
                    content = excluded.content,
                    updated_at = excluded.updated_at
                """,
                (nid, title, summary, content, ts),
            )
            self._conn.commit()
        return {"id": nid, "title": title, "summary": summary, "content": content, "updated_at": ts}

    def note_delete(self, note_id: str) -> bool:
        nid = str(note_id or "").strip()
        if not nid:
            return False
        with self._lock:
            cur = self._conn.execute("DELETE FROM assistant_notes WHERE id = ?", (nid,))
            self._conn.commit()
            return cur.rowcount > 0
