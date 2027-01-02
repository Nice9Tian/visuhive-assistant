"""Windows 桌面本地 CLI 会话缓存持久化账本与物理擦除（#24 + #27）。

安全边界：
1. 仅按本机已派发并登记到账本的 `(cliKind, sessionId)` 淘汰清理，远端网络数据只能触发「使已登记项失效」，
   绝不能由网络报文注入任意文件路径或未登记的 sessionId。
2. 严格校验 `sessionId` 字符白名单（仅限 ASCII 字母、数字、下划线、短横线），拒绝路径穿越、通配符或空串。
3. 严格校验目标路径边界：所有待删文件/目录必须位于对应 CLI 的缓存根目录之内，且逐级检查不含符号链接（symlink）
   或 Windows 目录联接点（NTFS junction），防止越界误删用户无关文件。
4. 账本存放在 WinAuto 用户数据目录（`%APPDATA%\\WinAuto\\ai_voice\\cli-cache-ledger.json` 或 `WINAUTO_DATA_DIR`），
   保持本地数据目录完全兼容，并在崩溃/文件占用时幂等重试。
"""
from __future__ import annotations

import json
import os
import re
import shutil
import tempfile
import threading
from pathlib import Path

from paths import user_data_dir, user_file

CLI_KINDS = frozenset({"claude", "codex", "agy"})
SESSION_ID_RE = re.compile(r"^[A-Za-z0-9][A-Za-z0-9_-]{0,159}$")


def is_valid_cli_session_id(value) -> bool:
    return isinstance(value, str) and bool(SESSION_ID_RE.fullmatch(value))


def _is_link_or_junction(path: Path) -> bool:
    try:
        if path.is_symlink() or os.path.islink(str(path)):
            return True
        is_junc = getattr(path, "is_junction", None)
        if callable(is_junc) and is_junc():
            return True
    except OSError:
        return True
    return False


def _has_unsafe_link_chain(raw_file: Path) -> bool:
    """检查目标文件本身及其父目录链路是否包含符号链接或 NTFS 目录联接点。"""
    abs_file = Path(os.path.abspath(raw_file))
    if _is_link_or_junction(abs_file):
        return True
    cur = abs_file.parent
    while True:
        if _is_link_or_junction(cur):
            return True
        parent = cur.parent
        if parent == cur:
            break
        cur = parent
    return False


def _normalize_ledger_path(raw_path: Path) -> Path:
    """规范化账本路径但绝不解引用账本文件本身（亦不解引用含符号链接/联接点的父目录）。"""
    abs_path = Path(os.path.abspath(raw_path))
    if _has_unsafe_link_chain(abs_path):
        return abs_path
    try:
        return abs_path.parent.resolve() / abs_path.name
    except OSError:
        return abs_path


def _is_safe_root(root: Path) -> bool:
    if not isinstance(root, Path) or not root.is_absolute() or ".." in root.parts:
        return False
    if _is_link_or_junction(root):
        return False
    try:
        resolved = root.resolve()
    except OSError:
        return False
    # 拒绝把磁盘根目录（如 C:\ 或 /）当作缓存根
    if resolved == resolved.parent:
        return False
    return resolved == root


def _is_safe_within(target: Path, root: Path) -> bool:
    """确认 target 严格位于 root 内部，且从 root 到 target 的每一级都不包含 symlink / junction。"""
    if not _is_safe_root(root):
        return False
    if not isinstance(target, Path) or not target.is_absolute() or ".." in target.parts:
        return False
    try:
        rel = target.relative_to(root)
    except ValueError:
        return False
    if not rel.parts or ".." in rel.parts:
        return False
    cur = root
    for part in rel.parts:
        cur = cur / part
        if _is_link_or_junction(cur):
            return False
    try:
        resolved_root = root.resolve()
        resolved_target = target.resolve()
    except OSError:
        return False
    return resolved_target != resolved_root and resolved_target.is_relative_to(resolved_root)


def _unlink_reparse_or_link(path: Path) -> None:
    """安全移除符号链接或 Windows NTFS 目录联接点（junction）本身，绝不触碰其指向的目标目录内容。"""
    is_junc = getattr(path, "is_junction", None)
    if callable(is_junc):
        try:
            if is_junc():
                path.rmdir()
                return
        except FileNotFoundError:
            return
        except OSError:
            pass
    try:
        path.unlink(missing_ok=True)
    except (PermissionError, IsADirectoryError):
        try:
            path.rmdir()
        except FileNotFoundError:
            pass


def _safe_remove(target: Path, root: Path) -> None:
    if not _is_safe_within(target, root):
        return
    if _is_link_or_junction(target):
        return
    if target.is_dir():
        # 遍历确认子树内无符号链接/联接点，决不递归穿透到外部目录
        for dirpath, dirnames, filenames in os.walk(target, topdown=True, followlinks=False):
            dp = Path(dirpath)
            for d in list(dirnames):
                child = dp / d
                if _is_link_or_junction(child):
                    dirnames.remove(d)
                    _unlink_reparse_or_link(child)
            for fn in filenames:
                fp = dp / fn
                if _is_link_or_junction(fp):
                    _unlink_reparse_or_link(fp)
                else:
                    fp.unlink(missing_ok=True)
        shutil.rmtree(target, ignore_errors=False)
    elif target.is_file():
        target.unlink(missing_ok=True)


def _atomic_write_bytes(path: Path, data: bytes) -> None:
    if _has_unsafe_link_chain(path):
        raise ValueError("unsafe symlink path")
    path.parent.mkdir(mode=0o700, parents=True, exist_ok=True)
    fd, tmp_name = tempfile.mkstemp(dir=str(path.parent), prefix=path.name + ".", suffix=".tmp")
    tmp_path = Path(tmp_name)
    try:
        with os.fdopen(fd, "wb") as fh:
            fh.write(data)
            fh.flush()
            try:
                os.fsync(fh.fileno())
            except OSError:
                pass
        if os.name != "nt":
            try:
                os.chmod(tmp_path, 0o600)
            except OSError:
                pass
        os.replace(tmp_path, path)
    finally:
        tmp_path.unlink(missing_ok=True)


def _filter_jsonl_index(index_path: Path, root: Path, sid: str) -> None:
    if not _is_safe_within(index_path, root) or not index_path.is_file():
        return
    original = index_path.read_bytes()
    kept: list[bytes] = []
    removed = False
    for line in original.splitlines(keepends=True):
        try:
            obj = json.loads(line.decode("utf-8"))
        except (ValueError, UnicodeDecodeError):
            obj = None
        if isinstance(obj, dict) and any(obj.get(k) == sid for k in ("sessionId", "session_id", "id", "conversationId", "thread_id")):
            removed = True
            continue
        kept.append(line)
    if removed:
        if index_path.read_bytes() != original:
            raise OSError("CLI index modified concurrently")
        _atomic_write_bytes(index_path, b"".join(kept))


def _candidate_roots(default_root: Path, env_var: str, env: dict | None, home: Path) -> list[Path]:
    roots: list[Path] = []
    if _is_safe_root(default_root):
        roots.append(default_root)
    raw_override = (env if env is not None else os.environ).get(env_var, "").strip()
    if raw_override:
        cand = Path(raw_override).expanduser()
        if cand.is_absolute() and not _is_link_or_junction(cand):
            try:
                resolved = cand.resolve()
            except OSError:
                resolved = None
            if (
                resolved is not None
                and _is_safe_root(resolved)
                and resolved != home
                and resolved not in roots
            ):
                roots.append(resolved)
    return roots


def erase_cli_session_files(home: Path, cli_kind: str, sid: str, *, env: dict | None = None) -> None:
    """按 CLI 类型在指定 home（及合法环境变量覆盖目录）下物理擦除单个已登记 sessionId 的缓存文件。"""
    if cli_kind not in CLI_KINDS or not is_valid_cli_session_id(sid):
        return
    resolved_home = Path(home).resolve()

    if cli_kind == "claude":
        for base in _candidate_roots(resolved_home / ".claude", "CLAUDE_CONFIG_DIR", env, resolved_home):
            projects_dir = base / "projects"
            if _is_safe_within(projects_dir, base) and projects_dir.is_dir():
                for folder in list(projects_dir.iterdir()):
                    if not _is_safe_within(folder, base) or not folder.is_dir():
                        continue
                    _safe_remove(folder / f"{sid}.jsonl", base)
                    _safe_remove(folder / sid, base)
            _safe_remove(base / "file-history" / sid, base)
            todos_dir = base / "todos"
            if _is_safe_within(todos_dir, base) and todos_dir.is_dir():
                for item in list(todos_dir.iterdir()):
                    if not _is_safe_within(item, base) or not item.is_file():
                        continue
                    if item.suffix.lower() == ".json" and (
                        item.stem == sid or item.stem.startswith(f"{sid}-agent-")
                    ):
                        _safe_remove(item, base)
            _filter_jsonl_index(base / "history.jsonl", base, sid)

    elif cli_kind == "codex":
        rollout_re = re.compile(r"rollout-\d{4}-\d\d-\d\dT\d\d-\d\d-\d\d-" + re.escape(sid))
        for base in _candidate_roots(resolved_home / ".codex", "CODEX_HOME", env, resolved_home):
            for folder_name in ("sessions", "archived_sessions"):
                top = base / folder_name
                if not _is_safe_within(top, base) or not top.is_dir():
                    continue
                for dirpath, dirnames, filenames in os.walk(top, topdown=True, followlinks=False):
                    dp = Path(dirpath)
                    dirnames[:] = [d for d in dirnames if _is_safe_within(dp / d, base)]
                    for fn in filenames:
                        if not fn.lower().endswith(".jsonl"):
                            continue
                        fp = dp / fn
                        stem = fp.stem
                        if stem == sid or rollout_re.fullmatch(stem):
                            _safe_remove(fp, base)
            _filter_jsonl_index(base / "session_index.jsonl", base, sid)
            _filter_jsonl_index(base / "history.jsonl", base, sid)

    elif cli_kind == "agy":
        base = resolved_home / ".gemini"
        if _is_safe_root(base):
            for root_name in ("antigravity-cli", "antigravity"):
                for folder in ("conversations", "brain", "sessions", "annotations"):
                    for suffix in ("", ".pb", ".json", ".jsonl"):
                        _safe_remove(base / root_name / folder / f"{sid}{suffix}", base)


class CliCacheLedger:
    """本机已派发 CLI sessionId 持久化账本（仅清理账本内登记过的本机会话）。"""

    def __init__(self, ledger_path: Path | None = None, *, home: Path | None = None, env: dict | None = None):
        self._lock = threading.RLock()
        self.home = (Path(home) if home is not None else Path.home()).resolve()
        self.env = env
        raw_path = Path(ledger_path) if ledger_path is not None else (user_data_dir() / "ai_voice" / "cli-cache-ledger.json")
        self._raw_path = Path(os.path.abspath(raw_path))
        self.path = _normalize_ledger_path(self._raw_path)
        self.entries: list[dict] = []
        self._held: dict[str, set[tuple[str, str]]] = {}
        self._load()

    def _is_unsafe_path(self) -> bool:
        return _has_unsafe_link_chain(self._raw_path) or _has_unsafe_link_chain(self.path)

    def _load(self) -> None:
        if self._is_unsafe_path() or not self.path.is_file():
            self.entries = []
            return
        try:
            raw = json.loads(self.path.read_text(encoding="utf-8"))
        except (OSError, ValueError):
            self.entries = []
            return
        if not isinstance(raw, list):
            self.entries = []
            return
        cleaned: list[dict] = []
        for item in raw:
            if not isinstance(item, dict):
                continue
            cli_kind = item.get("cliKind")
            sid = item.get("sessionId")
            agent_id = item.get("agentId")
            route = item.get("route")
            if (
                cli_kind in CLI_KINDS
                and is_valid_cli_session_id(sid)
                and isinstance(agent_id, str)
                and agent_id.strip()
                and isinstance(route, str)
            ):
                cleaned.append({
                    "agentId": agent_id.strip(),
                    "cliKind": cli_kind,
                    "route": route,
                    "sessionId": sid,
                    "pending": bool(item.get("pending")),
                })
        self.entries = cleaned

    def _save(self) -> None:
        if self._is_unsafe_path():
            raise ValueError("unsafe ledger symlink path")
        _atomic_write_bytes(self.path, json.dumps(self.entries, ensure_ascii=False).encode("utf-8"))

    def _is_busy(self, entry: dict) -> bool:
        key = (entry["cliKind"], entry["sessionId"])
        return any(key in handles for handles in self._held.values())

    def hold(self, owner: str, cli_kind: str, session_id: str | None) -> None:
        """在活跃轮次开始前锁定正在 --resume 的旧会话，避免并发对账误删运行中的 CLI 文件。"""
        if not owner or cli_kind not in CLI_KINDS or not is_valid_cli_session_id(session_id):
            return
        with self._lock:
            self._held.setdefault(owner, set()).add((cli_kind, session_id))

    def record(
        self,
        agent_id: str,
        cli_kind: str,
        route: str,
        session_id: str | None,
        *,
        disposable: bool = False,
        owner: str | None = None,
    ) -> None:
        if cli_kind not in CLI_KINDS or not is_valid_cli_session_id(session_id):
            return
        clean_agent = str(agent_id or "").strip()
        if not clean_agent:
            return
        clean_route = str(route or cli_kind).strip() or cli_kind
        with self._lock:
            if owner:
                self._held.setdefault(owner, set()).add((cli_kind, session_id))
            for entry in self.entries:
                if entry["cliKind"] == cli_kind and entry["sessionId"] == session_id:
                    changed = False
                    if entry["agentId"] != clean_agent:
                        entry["agentId"] = clean_agent
                        changed = True
                    if entry["route"] != clean_route:
                        entry["route"] = clean_route
                        changed = True
                    if disposable and not entry["pending"]:
                        entry["pending"] = True
                        changed = True
                    if changed:
                        self._save()
                    return
            self.entries.append({
                "agentId": clean_agent,
                "cliKind": cli_kind,
                "route": clean_route,
                "sessionId": session_id,
                "pending": bool(disposable),
            })
            self._save()

    def release(self, owner: str) -> None:
        if not owner:
            return
        with self._lock:
            self._held.pop(owner, None)
            self.drain()

    def retire_all(self, agent_id: str) -> list[tuple[str, str]]:
        """强制淘汰指定 agent_id 的全部本机已登记会话（含正在收尾的活跃轮次：标记 pending，待 release 时立即物理删除）。"""
        clean_agent = str(agent_id or "").strip()
        if not clean_agent:
            return []
        with self._lock:
            changed = False
            for entry in self.entries:
                if entry["agentId"] == clean_agent and not entry["pending"]:
                    entry["pending"] = True
                    changed = True
            if changed:
                self._save()
            return self.drain()

    def reconcile(self, agent_id: str, active_cli_sessions: dict | list | None = None) -> list[tuple[str, str]]:
        """与指定 agent_id 当前仍然活跃的 cliSessions 对账，将其余已淘汰的本机会话标记擦除并立即清理。"""
        clean_agent = str(agent_id or "").strip()
        if not clean_agent:
            return []
        active_pairs: set[tuple[str, str]] = set()
        active_sids_by_cli: set[tuple[str, str]] = set()
        if isinstance(active_cli_sessions, dict):
            for route_key, state in active_cli_sessions.items():
                if isinstance(state, dict):
                    sid = state.get("sessionId")
                    r = str(state.get("route") or route_key or "").strip()
                    if is_valid_cli_session_id(sid):
                        if r:
                            active_pairs.add((r, sid))
                        cli_prefix = r.split(":", 1)[0] if r else str(route_key).split(":", 1)[0]
                        if cli_prefix in CLI_KINDS:
                            active_sids_by_cli.add((cli_prefix, sid))
                elif is_valid_cli_session_id(state) and str(route_key) in CLI_KINDS:
                    active_sids_by_cli.add((str(route_key), state))
        elif isinstance(active_cli_sessions, list):
            for item in active_cli_sessions:
                if not isinstance(item, dict):
                    continue
                sid = item.get("sessionId")
                r = str(item.get("route") or "").strip()
                ck = str(item.get("cliKind") or (r.split(":", 1)[0] if r else "")).strip()
                if is_valid_cli_session_id(sid):
                    if r:
                        active_pairs.add((r, sid))
                    if ck in CLI_KINDS:
                        active_sids_by_cli.add((ck, sid))

        with self._lock:
            changed = False
            for entry in self.entries:
                if entry["agentId"] != clean_agent or self._is_busy(entry):
                    continue
                still_active = (
                    (entry["route"], entry["sessionId"]) in active_pairs
                    or (entry["cliKind"], entry["sessionId"]) in active_sids_by_cli
                )
                if not still_active and not entry["pending"]:
                    entry["pending"] = True
                    changed = True
            if changed:
                self._save()
            return self.drain()

    def drain(self) -> list[tuple[str, str]]:
        """物理删除所有 pending 且未占用的会话缓存文件；失败项保留 pending 待下次重试。"""
        with self._lock:
            targets = [e for e in self.entries if e.get("pending") and not self._is_busy(e)]
            if not targets:
                return []
            self._save()
            erased: list[tuple[str, str]] = []
            for entry in targets:
                try:
                    erase_cli_session_files(self.home, entry["cliKind"], entry["sessionId"], env=self.env)
                except (OSError, RuntimeError, ValueError):
                    continue
                self.entries.remove(entry)
                erased.append((entry["cliKind"], entry["sessionId"]))
            self._save()
            return erased


_default_ledger_lock = threading.Lock()
_default_ledger: CliCacheLedger | None = None
_default_ledger_path: Path | None = None


def default_ledger() -> CliCacheLedger:
    """获取绑定当前 WINAUTO_DATA_DIR 的默认账本单例（测试切换 WINAUTO_DATA_DIR 时自动重建）。"""
    global _default_ledger, _default_ledger_path
    expected = _normalize_ledger_path(user_data_dir() / "ai_voice" / "cli-cache-ledger.json")
    with _default_ledger_lock:
        if _default_ledger is None or _default_ledger_path != expected:
            _default_ledger = CliCacheLedger(expected)
            _default_ledger_path = _default_ledger.path
            # 启动/首次加载时自动清扫上次未完成的 pending 残留
            _default_ledger.drain()
        return _default_ledger
