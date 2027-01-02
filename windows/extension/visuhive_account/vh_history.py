"""历史版本：客户端加密增量账本 hist_<id>（vh-hist-v1）+ 保险箱 versions 融合、预览与无损恢复。

- 与 Node 端 `mcp/history.mjs` 共享 100% 一致的 `vh-hist-v1` Checkpoint/Delta 增量链格式：
  顶层 `{format: "vh-hist-v1", itemId, kind: "doc"|"table", commits: [...]}`；
  每满 20 个提交生成 Checkpoint 基线，中间版本存储相对最近前序 Checkpoint 的紧凑增量补丁（O(1) 步还原、裁剪零断链）。
- 保险箱服务端 `item_versions` 仅保留最近 50 版；当查询/预览/恢复超过 50 版之前的早期版本时，
  自动从加密伴随键 `hist_<id>` 增量链 100% 逐字无损还原。
- 恢复 = 把旧的那一版经适配器放回本机、标脏，由同步引擎当新的一版写回去；历史本身不改，所以恢复了还能再恢复回来。

这里不管登录、不管界面：main.py 把登录状态、保险箱（VaultRemote）、同步引擎传进来。
"""
from __future__ import annotations

import copy
import difflib
import json
import re
import time
from datetime import datetime

import vh_crypto as crypto
from vh_client import ApiError, Conflict

HISTORY_FORMAT = "vh-hist-v1"
HISTORY_KEY_PREFIX = "hist_"
CHECKPOINT_INTERVAL = 20
RECENT_FULL_WINDOW = 200
MAX_TOTAL_COMMITS = 300
MAX_SUMMARY_LEN = 120
LEGACY_BACKFILL_SUMMARY = "历史同步快照"

_SKIP_HISTORY_KEYS = frozenset({"notebook.json", "files.json", "memories.json", "memory.json", "assistant_agents.json"})
_SKIP_HISTORY_PREFIXES = ("mem_", "assistant_session", "assistant_mailbox", "assistant_schedules")
_LINE_RE = re.compile(r"[^\n]*\n|[^\n]+")


class HistoryError(Exception):
    """给用户看的错误（main.py 转成 UserError）。"""


def ledger_item_id(key: str, item_id: str | None = None) -> str:
    """将 Vault 条目键映射为 vh-hist-v1 账本的 itemId（assistant_*board/sysctx 去掉 .json 后缀，与云端对齐）。"""
    if isinstance(item_id, str) and item_id.strip():
        return item_id.strip()
    if isinstance(key, str) and key.startswith("assistant_") and key.endswith(".json"):
        return key[:-5]
    return key


def history_key(item_id: str) -> str:
    return f"{HISTORY_KEY_PREFIX}{ledger_item_id(item_id)}"


def is_history_key(key: str) -> bool:
    return isinstance(key, str) and key.startswith(HISTORY_KEY_PREFIX)


def sanitize_summary(raw) -> str:
    if not isinstance(raw, str):
        return ""
    cleaned = re.sub(r"[\r\n\0]+", " ", raw)
    cleaned = re.sub(r"\s+", " ", cleaned).strip()
    if not cleaned:
        return ""
    return cleaned[:MAX_SUMMARY_LEN]


def detect_trackable_kind(key: str, payload) -> str | None:
    """判断同步键及其明文是否属于需要写入 hist_<id> 的记事本正文/表格或助手态势板。"""
    if not isinstance(key, str) or not key or is_history_key(key) or key in _SKIP_HISTORY_KEYS:
        return None
    if key.startswith(_SKIP_HISTORY_PREFIXES):
        return None
    if not isinstance(payload, dict):
        return None
    if isinstance(payload.get("text"), str) and "rows" not in payload:
        return "doc"
    if isinstance(payload.get("cols"), list) and isinstance(payload.get("rows"), list):
        return "table"
    return None


def _valid_agent_id(value) -> bool:
    return isinstance(value, str) and bool(re.fullmatch(r"[a-z0-9][a-z0-9_-]{1,47}", value))


def _source_fields(ref) -> dict:
    if not isinstance(ref, dict) or not _valid_agent_id(ref.get("agentId")):
        return {}
    source = {"agentId": ref["agentId"]}
    for key in ("runId", "messageId"):
        value = ref.get(key)
        if isinstance(value, str) and re.fullmatch(r"[A-Za-z0-9_.:-]{1,128}", value):
            source[key] = value
    return {"sourceRef": source}


def _normalize_writer(writer) -> dict | None:
    if not isinstance(writer, dict):
        return None
    out = {}
    for field in ("kind", "loginId", "name"):
        val = writer.get(field)
        if isinstance(val, str) and val.strip():
            out[field] = val.strip()
    if _valid_agent_id(writer.get("agentId")):
        out["agentId"] = writer["agentId"]
    return out or None


def normalize_history_payload(kind: str, payload) -> dict:
    if kind == "doc":
        text = payload.get("text", "") if isinstance(payload, dict) else ""
        return {"text": "" if text is None else str(text)}
    cols = []
    rows = []
    if isinstance(payload, dict):
        if isinstance(payload.get("cols"), list):
            cols = ["" if c is None else str(c) for c in payload["cols"]]
        if isinstance(payload.get("rows"), list):
            rows = [["" if cell is None else str(cell) for cell in r] for r in payload["rows"] if isinstance(r, list)]
    return {"cols": cols, "rows": rows}


def split_lines_keep_ends(text: str) -> list[str]:
    """仅按 \\n 切分并保留行尾分隔符，与 Node `splitLinesKeepEnds` 逐元素一致。"""
    if not text:
        return []
    return _LINE_RE.findall(str(text))


def _row_key(row: list[str]) -> str:
    return json.dumps(row, ensure_ascii=False, separators=(",", ":"))


def _compute_sequence_hunks(base_seq: list, target_seq: list, key_fn=None) -> list:
    if key_fn is None:
        base_keys = base_seq
        target_keys = target_seq
    else:
        base_keys = [key_fn(x) for x in base_seq]
        target_keys = [key_fn(x) for x in target_seq]
    sm = difflib.SequenceMatcher(None, base_keys, target_keys, autojunk=False)
    hunks = []
    for tag, i1, i2, j1, j2 in sm.get_opcodes():
        if tag == "equal":
            continue
        hunks.append([i1, i2 - i1, [copy.deepcopy(x) for x in target_seq[j1:j2]]])
    return hunks


def _apply_sequence_hunks(base_seq: list, hunks: list, clone_item) -> list:
    out = []
    cursor = 0
    for hunk in hunks:
        if not isinstance(hunk, list) or len(hunk) < 3:
            raise ValueError("历史增量补丁格式损坏（hunk 无效）")
        start, del_count, ins_items = hunk[0], hunk[1], hunk[2]
        if (
            not isinstance(start, int) or isinstance(start, bool)
            or not isinstance(del_count, int) or isinstance(del_count, bool)
            or start < cursor or del_count < 0 or start + del_count > len(base_seq)
            or not isinstance(ins_items, list)
        ):
            raise ValueError("历史增量补丁坐标越界")
        for i in range(cursor, start):
            out.append(clone_item(base_seq[i]))
        for item in ins_items:
            out.append(clone_item(item))
        cursor = start + del_count
    for i in range(cursor, len(base_seq)):
        out.append(clone_item(base_seq[i]))
    return out


# ---------------------------------------------------------------- Delta 编解码（与 mcp/history.mjs 互通）

def create_doc_delta(base_text: str, target_text: str) -> dict:
    base_lines = split_lines_keep_ends(base_text)
    target_lines = split_lines_keep_ends(target_text)
    return {"t": "lines", "hunks": _compute_sequence_hunks(base_lines, target_lines)}


def apply_doc_delta(base_text: str, delta: dict) -> str:
    if not isinstance(delta, dict) or delta.get("t") != "lines" or not isinstance(delta.get("hunks"), list):
        raise ValueError("文档增量补丁格式无效")
    base_lines = split_lines_keep_ends(base_text)
    out_lines = _apply_sequence_hunks(base_lines, delta["hunks"], lambda s: "" if s is None else str(s))
    return "".join(out_lines)


def create_table_delta(base_table: dict, target_table: dict) -> dict:
    b = normalize_history_payload("table", base_table)
    t = normalize_history_payload("table", target_table)
    row_hunks = _compute_sequence_hunks(b["rows"], t["rows"], key_fn=_row_key)
    return {
        "t": "table",
        "cols": None if b["cols"] == t["cols"] else list(t["cols"]),
        "rowHunks": row_hunks,
    }


def apply_table_delta(base_table: dict, delta: dict) -> dict:
    if not isinstance(delta, dict) or delta.get("t") != "table" or not isinstance(delta.get("rowHunks"), list):
        raise ValueError("表格增量补丁格式无效")
    b = normalize_history_payload("table", base_table)
    cols = ["" if c is None else str(c) for c in delta["cols"]] if isinstance(delta.get("cols"), list) else list(b["cols"])
    rows = _apply_sequence_hunks(
        b["rows"],
        delta["rowHunks"],
        lambda r: ["" if c is None else str(c) for c in r] if isinstance(r, list) else [],
    )
    return {"cols": cols, "rows": rows}


def create_payload_delta(kind: str, base_payload: dict, target_payload: dict) -> dict:
    if kind == "doc":
        return create_doc_delta(base_payload.get("text", ""), target_payload.get("text", ""))
    return create_table_delta(base_payload, target_payload)


def apply_payload_delta(kind: str, base_payload: dict, delta: dict) -> dict:
    if kind == "doc":
        return {"text": apply_doc_delta(base_payload.get("text", ""), delta)}
    return apply_table_delta(base_payload, delta)


# ---------------------------------------------------------------- 账本模型（vh-hist-v1）

def create_empty_ledger(item_id: str, kind: str) -> dict:
    return {
        "format": HISTORY_FORMAT,
        "itemId": str(item_id),
        "kind": "doc" if kind == "doc" else "table",
        "commits": [],
    }


def normalize_ledger(raw, item_id: str, kind: str | None = None) -> dict:
    expected_kind = None
    if kind in ("doc", "table"):
        expected_kind = kind
    elif isinstance(raw, dict) and raw.get("kind") in ("doc", "table"):
        expected_kind = raw["kind"]
    else:
        expected_kind = "doc"

    if not isinstance(raw, dict) or raw.get("format") != HISTORY_FORMAT or not isinstance(raw.get("commits"), list):
        return create_empty_ledger(item_id, expected_kind)

    by_version: dict[int, dict] = {}
    for c in raw["commits"]:
        if not isinstance(c, dict):
            continue
        ver = c.get("version")
        if not isinstance(ver, int) or isinstance(ver, bool) or ver < 1:
            continue
        mode = c.get("mode")
        if mode not in ("checkpoint", "delta"):
            continue
        if mode == "checkpoint" and not isinstance(c.get("snapshot"), dict):
            continue
        if mode == "delta" and not isinstance(c.get("delta"), dict):
            continue
        entry = {
            "version": ver,
            "updatedAt": c.get("updatedAt"),
            "writer": _normalize_writer(c.get("writer")),
            **_source_fields(c.get("sourceRef")),
            "summary": sanitize_summary(c.get("summary")),
            "mode": mode,
        }
        if mode == "checkpoint":
            entry["snapshot"] = normalize_history_payload(expected_kind, c["snapshot"])
        else:
            base_ver = c.get("baseVersion")
            if isinstance(base_ver, int) and not isinstance(base_ver, bool) and 1 <= base_ver < ver:
                entry["baseVersion"] = base_ver
            entry["delta"] = copy.deepcopy(c["delta"])
        by_version[ver] = entry

    commits = [by_version[v] for v in sorted(by_version)]
    return {
        "format": HISTORY_FORMAT,
        "itemId": str(item_id),
        "kind": expected_kind,
        "commits": commits,
    }


def reconstruct_version(ledger: dict, target_version: int):
    """O(1) 从 vh-hist-v1 账本还原指定整数版本，返回 (commit, payload) 或 None。"""
    if not isinstance(ledger, dict) or not isinstance(ledger.get("commits"), list):
        return None
    kind = "doc" if ledger.get("kind") == "doc" else "table"
    commits = ledger["commits"]
    idx = next((i for i, c in enumerate(commits) if c.get("version") == target_version), -1)
    if idx < 0:
        return None
    commit = commits[idx]
    if commit.get("mode") == "checkpoint":
        return commit, normalize_history_payload(kind, commit["snapshot"])

    base_commit = None
    base_ver = commit.get("baseVersion")
    if isinstance(base_ver, int):
        base_commit = next(
            (c for c in commits if c.get("version") == base_ver and c.get("mode") == "checkpoint"),
            None,
        )
    if base_commit is None:
        for i in range(idx - 1, -1, -1):
            if commits[i].get("mode") == "checkpoint":
                base_commit = commits[i]
                break
    if base_commit is None:
        return None
    payload = apply_payload_delta(kind, base_commit["snapshot"], commit["delta"])
    return commit, payload


def _find_preceding_checkpoint(commits: list[dict], before_version: int):
    latest = None
    count_since = 0
    for c in commits:
        if c["version"] >= before_version:
            break
        if c["mode"] == "checkpoint":
            latest = c
            count_since = 0
        elif latest is not None:
            count_since += 1
    return latest, count_since


def _ensure_chain_integrity(ledger: dict) -> dict:
    checkpoints = set()
    commits = ledger["commits"]
    for i, c in enumerate(commits):
        if c["mode"] == "checkpoint":
            checkpoints.add(c["version"])
            continue
        base_ver = c.get("baseVersion")
        if not isinstance(base_ver, int) or base_ver not in checkpoints:
            rec = reconstruct_version(ledger, c["version"])
            if rec is not None:
                _, payload = rec
                commits[i] = {
                    "version": c["version"],
                    "updatedAt": c.get("updatedAt"),
                    "writer": c.get("writer"),
                    **_source_fields(c.get("sourceRef")),
                    "summary": c.get("summary", ""),
                    "mode": "checkpoint",
                    "snapshot": payload,
                }
                checkpoints.add(c["version"])
    return ledger


def prune_ledger(ledger: dict, *, recent_window: int = RECENT_FULL_WINDOW, max_total: int = MAX_TOTAL_COMMITS) -> dict:
    commits = ledger["commits"]
    if len(commits) <= recent_window:
        return _ensure_chain_integrity(ledger)

    split_idx = len(commits) - recent_window
    older = commits[:split_idx]
    recent = commits[split_idx:]

    pinned_versions = {
        c["baseVersion"]
        for c in recent
        if c.get("mode") == "delta" and isinstance(c.get("baseVersion"), int)
    }

    older_checkpoints: list[dict] = []
    seen_older: set[int] = set()

    def push_as_checkpoint(c: dict):
        if c["version"] in seen_older:
            return
        seen_older.add(c["version"])
        if c["mode"] == "checkpoint":
            older_checkpoints.append(c)
        else:
            rec = reconstruct_version(ledger, c["version"])
            if rec is not None:
                _, payload = rec
                older_checkpoints.append({
                    "version": c["version"],
                    "updatedAt": c.get("updatedAt"),
                    "writer": c.get("writer"),
                    **_source_fields(c.get("sourceRef")),
                    "summary": c.get("summary", ""),
                    "mode": "checkpoint",
                    "snapshot": payload,
                })

    push_as_checkpoint(older[0])
    for c in older[1:]:
        if c["mode"] == "checkpoint" or c["version"] in pinned_versions:
            push_as_checkpoint(c)

    older_checkpoints.sort(key=lambda c: c["version"])
    max_older = max(1, max_total - len(recent))
    kept_older = older_checkpoints
    if len(kept_older) > max_older:
        must_keep = {kept_older[0]["version"], *pinned_versions}
        pinned = [c for c in kept_older if c["version"] in must_keep]
        optional = [c for c in kept_older if c["version"] not in must_keep]
        slots = max(0, max_older - len(pinned))
        chosen = []
        if slots > 0 and optional:
            if slots >= len(optional):
                chosen = list(optional)
            else:
                step = len(optional) / slots
                for i in range(slots):
                    chosen.append(optional[min(len(optional) - 1, int(i * step))])
        kept_older = sorted(pinned + chosen, key=lambda c: c["version"])

    kept_versions = {c["version"] for c in kept_older}
    recent_checkpoints = {c["version"] for c in recent if c["mode"] == "checkpoint"}
    fixed_recent = []
    for c in recent:
        if c["mode"] == "delta":
            bv = c.get("baseVersion")
            if not isinstance(bv, int) or (bv not in kept_versions and bv not in recent_checkpoints):
                rec = reconstruct_version(ledger, c["version"])
                if rec is not None:
                    _, payload = rec
                    fixed_recent.append({
                        "version": c["version"],
                        "updatedAt": c.get("updatedAt"),
                        "writer": c.get("writer"),
                        **_source_fields(c.get("sourceRef")),
                        "summary": c.get("summary", ""),
                        "mode": "checkpoint",
                        "snapshot": payload,
                    })
                    recent_checkpoints.add(c["version"])
                    continue
        fixed_recent.append(c)

    nxt = {
        "format": HISTORY_FORMAT,
        "itemId": ledger["itemId"],
        "kind": ledger["kind"],
        "commits": sorted(kept_older + fixed_recent, key=lambda c: c["version"]),
    }
    return _ensure_chain_integrity(nxt)


def append_commit_to_ledger(
    raw_ledger: dict,
    *,
    version: int,
    payload: dict,
    updated_at=None,
    writer=None,
    source_ref=None,
    summary: str = "",
    force_checkpoint: bool = False,
    checkpoint_interval: int = CHECKPOINT_INTERVAL,
    recent_window: int = RECENT_FULL_WINDOW,
    max_total: int = MAX_TOTAL_COMMITS,
) -> dict:
    ver = int(version)
    if ver < 1:
        raise ValueError(f"无效的历史版本号：{version}")
    ledger = normalize_ledger(raw_ledger, raw_ledger.get("itemId", ""), raw_ledger.get("kind", "doc"))
    kind = ledger["kind"]
    clean_payload = normalize_history_payload(kind, payload)
    clean_writer = _normalize_writer(writer)
    clean_summary = sanitize_summary(summary)

    dependent_plain: dict[int, dict] = {}
    for c in ledger["commits"]:
        if c["mode"] == "delta" and c.get("baseVersion") == ver:
            rec = reconstruct_version(ledger, c["version"])
            if rec is not None:
                dependent_plain[c["version"]] = rec[1]

    others = [c for c in ledger["commits"] if c["version"] != ver]
    checkpoint, count_since = _find_preceding_checkpoint(others, ver)

    commit = None
    need_checkpoint = force_checkpoint or checkpoint is None or (count_since + 1) >= checkpoint_interval
    if not need_checkpoint and checkpoint is not None:
        delta = create_payload_delta(kind, checkpoint["snapshot"], clean_payload)
        try:
            rebuilt = apply_payload_delta(kind, checkpoint["snapshot"], delta)
            verified = rebuilt == clean_payload
        except Exception:  # noqa: BLE001
            verified = False
        delta_bytes = len(json.dumps(delta, ensure_ascii=False, separators=(",", ":")))
        snap_bytes = len(json.dumps(clean_payload, ensure_ascii=False, separators=(",", ":")))
        if verified and delta_bytes < snap_bytes:
            commit = {
                "version": ver,
                "updatedAt": updated_at,
                "writer": clean_writer,
                **_source_fields(source_ref),
                "summary": clean_summary,
                "mode": "delta",
                "baseVersion": checkpoint["version"],
                "delta": delta,
            }

    if commit is None:
        commit = {
            "version": ver,
            "updatedAt": updated_at,
            "writer": clean_writer,
            **_source_fields(source_ref),
            "summary": clean_summary,
            "mode": "checkpoint",
            "snapshot": clean_payload,
        }

    ledger["commits"] = sorted(others + [commit], key=lambda c: c["version"])

    if dependent_plain:
        for i, c in enumerate(ledger["commits"]):
            if c["version"] not in dependent_plain:
                continue
            target_payload = dependent_plain[c["version"]]
            if commit["mode"] == "checkpoint":
                ledger["commits"][i] = {
                    **c,
                    "baseVersion": commit["version"],
                    "delta": create_payload_delta(kind, commit["snapshot"], target_payload),
                }
            else:
                ledger["commits"][i] = {
                    "version": c["version"],
                    "updatedAt": c.get("updatedAt"),
                    "writer": c.get("writer"),
                    **_source_fields(c.get("sourceRef")),
                    "summary": c.get("summary", ""),
                    "mode": "checkpoint",
                    "snapshot": target_payload,
                }

    return prune_ledger(ledger, recent_window=recent_window, max_total=max_total)


def merge_ledgers(base_ledger: dict, incoming_ledger: dict) -> dict:
    item_id = base_ledger.get("itemId") or incoming_ledger.get("itemId") or ""
    kind = base_ledger.get("kind") or incoming_ledger.get("kind") or "doc"
    norm_base = normalize_ledger(base_ledger, item_id, kind)
    norm_inc = normalize_ledger(incoming_ledger, item_id, kind)

    by_version: dict[int, dict] = {}
    for ledger in (norm_base, norm_inc):
        for c in ledger["commits"]:
            rec = reconstruct_version(ledger, c["version"])
            if rec is None:
                continue
            _, payload = rec
            prev = by_version.get(c["version"])
            if prev is None:
                by_version[c["version"]] = {
                    "version": c["version"],
                    "updatedAt": c.get("updatedAt"),
                    "writer": c.get("writer"),
                    **_source_fields(c.get("sourceRef")),
                    "summary": c.get("summary", ""),
                    "payload": payload,
                }
            else:
                cur_sum = c.get("summary", "")
                prev_sum = prev.get("summary", "")
                chosen_sum = cur_sum if (cur_sum and cur_sum != LEGACY_BACKFILL_SUMMARY) else (prev_sum or cur_sum)
                by_version[c["version"]] = {
                    "version": c["version"],
                    "updatedAt": c.get("updatedAt") if c.get("updatedAt") is not None else prev.get("updatedAt"),
                    "writer": c.get("writer") or prev.get("writer"),
                    **_source_fields(c.get("sourceRef") or prev.get("sourceRef")),
                    "summary": chosen_sum,
                    "payload": payload,
                }

    merged = create_empty_ledger(item_id, kind)
    for ver in sorted(by_version):
        entry = by_version[ver]
        merged = append_commit_to_ledger(
            merged,
            version=entry["version"],
            updated_at=entry["updatedAt"],
            writer=entry["writer"],
            source_ref=entry.get("sourceRef"),
            summary=entry["summary"],
            payload=entry["payload"],
        )
    return merged


# ---------------------------------------------------------------- 自动变更摘要生成

def _inline_clip(text, max_len: int = 20) -> str:
    clean = str("" if text is None else text).replace("\r\n", "\n").replace("\n", "↵")
    return clean if len(clean) <= max_len else f"{clean[:max_len]}…"


def generate_change_summary(kind: str, prev_payload, next_payload, explicit_summary: str = "") -> str:
    explicit = sanitize_summary(explicit_summary)
    if explicit:
        return explicit

    nxt = normalize_history_payload(kind, next_payload)
    if prev_payload is None:
        if kind == "doc":
            lines = nxt["text"].replace("\r\n", "\n").split("\n") if nxt["text"] else []
            return f"新建文档（{len(lines)} 行）"
        return f"新建表格（{len(nxt['cols'])} 列，{len(nxt['rows'])} 行）"

    prv = normalize_history_payload(kind, prev_payload)
    if kind == "doc":
        prev_text = prv["text"].replace("\r\n", "\n")
        next_text = nxt["text"].replace("\r\n", "\n")
        if prev_text == next_text:
            return "保存文档（内容无变更）"
        a = prev_text.split("\n") if prev_text else []
        b = next_text.split("\n") if next_text else []
        sm = difflib.SequenceMatcher(None, a, b, autojunk=False)
        added = 0
        removed = 0
        for tag, i1, i2, j1, j2 in sm.get_opcodes():
            if tag == "insert":
                added += j2 - j1
            elif tag == "delete":
                removed += i2 - i1
            elif tag == "replace":
                removed += i2 - i1
                added += j2 - j1
        if removed == 0 and added > 0:
            trimmed_prev = prev_text.rstrip("\n")
            if not trimmed_prev or next_text.startswith(trimmed_prev):
                return f"追加内容（+{added} 行）"
        return f"局部修改（+{added}/-{removed} 行）"

    # table
    cols_changed = prv["cols"] != nxt["cols"]
    sm = difflib.SequenceMatcher(None, [_row_key(r) for r in prv["rows"]], [_row_key(r) for r in nxt["rows"]], autojunk=False)
    added_rows = 0
    removed_rows = 0
    modified_rows: list[tuple[int, list[tuple[str, str, str]]]] = []
    changed_cells = 0
    for tag, i1, i2, j1, j2 in sm.get_opcodes():
        if tag == "equal":
            continue
        dels = prv["rows"][i1:i2]
        adds = nxt["rows"][j1:j2]
        paired = min(len(dels), len(adds))
        for p in range(paired):
            d_row = dels[p]
            a_row = adds[p]
            width = max(len(prv["cols"]), len(nxt["cols"]), len(d_row), len(a_row))
            diffs = []
            for c in range(width):
                ov = d_row[c] if c < len(d_row) else ""
                nv = a_row[c] if c < len(a_row) else ""
                if ov != nv:
                    col_name = (nxt["cols"][c] if c < len(nxt["cols"]) and nxt["cols"][c] else
                                (prv["cols"][c] if c < len(prv["cols"]) and prv["cols"][c] else f"列{c + 1}"))
                    diffs.append((col_name, ov, nv))
            changed_cells += len(diffs)
            modified_rows.append((j1 + p + 1, diffs))
        removed_rows += max(0, len(dels) - paired)
        added_rows += max(0, len(adds) - paired)

    if not cols_changed and added_rows == 0 and removed_rows == 0 and not modified_rows:
        return "保存表格（内容无变更）"
    if not cols_changed and added_rows > 0 and removed_rows == 0 and not modified_rows:
        return f"追加 {added_rows} 行"
    if not cols_changed and added_rows == 0 and removed_rows == 0 and len(modified_rows) == 1:
        row_no, diffs = modified_rows[0]
        if diffs:
            detail = "，".join(f"{col}: {_inline_clip(ov)} → {_inline_clip(nv)}" for col, ov, nv in diffs[:3])
            more = f" 等 {len(diffs)} 项" if len(diffs) > 3 else ""
            return sanitize_summary(f"更新第 {row_no} 行（{detail}{more}）")
    parts = []
    if cols_changed:
        parts.append("表头变更")
    if added_rows or removed_rows:
        parts.append(f"+{added_rows}/-{removed_rows} 行")
    if changed_cells:
        parts.append(f"{changed_cells} 处单元格变更")
    return sanitize_summary(f"修改表格（{'，'.join(parts) or '内容更新'}）")


# ---------------------------------------------------------------- 同步写入路径维护 hist_<id>

def _load_ledger_from_remote(
    remote,
    key: str,
    kind: str | None = None,
    *,
    raise_offline: bool = False,
    item_id: str | None = None,
):
    """读取 hist_<itemId>，返回 (hist_version, ledger_or_None)。"""
    lid = ledger_item_id(key, item_id)
    hkey = history_key(lid)
    try:
        hver, deleted, raw = remote.fetch(hkey)
    except ApiError as e:
        if raise_offline and (e.offline or e.status == 401):
            raise
        return 0, None
    except Exception:  # noqa: BLE001
        return 0, None
    if deleted or not isinstance(raw, dict) or raw.get("format") != HISTORY_FORMAT:
        return int(hver or 0), None
    return int(hver or 0), normalize_ledger(raw, lid, kind or raw.get("kind"))


def _backfill_from_vault_versions(remote, ledger: dict, key: str, before_version: int, prev_version: int, prev_payload):
    existing = {c["version"] for c in ledger["commits"]}
    last_ver = ledger["commits"][-1]["version"] if ledger["commits"] else 0
    if ledger["commits"] and last_ver >= before_version - 1:
        return ledger

    updated = ledger
    fetched_any = False
    if before_version > 1 and hasattr(remote, "versions") and hasattr(remote, "version"):
        try:
            metas = remote.versions(key)
        except Exception:  # noqa: BLE001
            metas = []
        candidates = sorted(
            (m for m in (metas or []) if isinstance(m, dict) and isinstance(m.get("version"), int)
             and 1 <= m["version"] < before_version and not m.get("deleted")),
            key=lambda m: m["version"],
        )
        for entry in candidates:
            v = int(entry["version"])
            if v in existing:
                continue
            if prev_version and v == prev_version and prev_payload is not None:
                updated = append_commit_to_ledger(
                    updated,
                    version=v,
                    updated_at=entry.get("updatedAt"),
                    writer=entry.get("writer"),
                    summary=LEGACY_BACKFILL_SUMMARY,
                    payload=prev_payload,
                )
                existing.add(v)
                fetched_any = True
                continue
            try:
                item_meta, snap_payload = remote.version(key, v)
                if snap_payload is not None:
                    updated = append_commit_to_ledger(
                        updated,
                        version=v,
                        updated_at=item_meta.get("updatedAt", entry.get("updatedAt")),
                        writer=item_meta.get("writer") or entry.get("writer"),
                        summary=LEGACY_BACKFILL_SUMMARY,
                        payload=snap_payload,
                    )
                    existing.add(v)
                    fetched_any = True
            except Exception:  # noqa: BLE001
                pass

    if (
        not fetched_any
        and prev_version >= 1
        and prev_version < before_version
        and prev_payload is not None
        and prev_version not in existing
    ):
        updated = append_commit_to_ledger(
            updated,
            version=prev_version,
            updated_at=None,
            writer=None,
            summary=LEGACY_BACKFILL_SUMMARY,
            payload=prev_payload,
        )
    return updated


def _parse_updated_at_ms(value):
    if isinstance(value, (int, float)) and not isinstance(value, bool):
        return int(value)
    if isinstance(value, str) and value.strip():
        raw = value.strip()
        if raw.endswith(("Z", "z")):
            raw = raw[:-1] + "+00:00"
        try:
            return int(datetime.fromisoformat(raw).timestamp() * 1000)
        except ValueError:
            pass
    return int(time.time() * 1000)


def record_write(
    remote,
    *,
    key: str,
    new_version: int,
    payload: dict,
    prev_version: int = 0,
    prev_payload=None,
    updated_at=None,
    writer=None,
    source_ref=None,
    summary: str = "",
    item_id: str | None = None,
    max_retries: int = 4,
) -> bool:
    """在主条目 store 成功后追加维护加密伴随键 hist_<itemId>（带 CAS 重试，绝不阻断主同步）。"""
    kind = detect_trackable_kind(key, payload)
    if kind is None:
        return False
    ver = int(new_version)
    if ver < 1:
        return False

    lid = ledger_item_id(key, item_id)
    hkey = history_key(lid)
    if isinstance(payload, dict):
        if writer is None and isinstance(payload.get("updatedBy"), dict):
            writer = payload["updatedBy"]
        if source_ref is None and isinstance(payload.get("sourceRef"), dict):
            source_ref = payload["sourceRef"]
        if not summary and isinstance(payload.get("lastSummary"), str):
            summary = payload["lastSummary"]
        if updated_at is None and payload.get("updatedAt") is not None:
            updated_at = _parse_updated_at_ms(payload["updatedAt"])
    now_ms = int(time.time() * 1000) if updated_at is None else updated_at
    if writer is None and hasattr(remote, "writer_info"):
        try:
            writer = remote.writer_info()
        except Exception:  # noqa: BLE001
            writer = None
    clean_payload = normalize_history_payload(kind, payload)

    local_draft = None
    for attempt in range(max_retries):
        hver, loaded_ledger = _load_ledger_from_remote(remote, key, kind, item_id=lid)
        ledger = loaded_ledger if loaded_ledger is not None else create_empty_ledger(lid, kind)
        if attempt == 0:
            ledger = _backfill_from_vault_versions(remote, ledger, key, ver, prev_version, prev_payload)
        elif local_draft is not None:
            ledger = merge_ledgers(ledger, local_draft)

        # 若调用方未传 prev_payload，但账本中已有前序版本，则从账本还原用于生成准确摘要
        effective_prev = prev_payload
        if effective_prev is None and ledger["commits"]:
            earlier = [c for c in ledger["commits"] if c["version"] < ver]
            if earlier:
                rec = reconstruct_version(ledger, earlier[-1]["version"])
                if rec is not None:
                    effective_prev = rec[1]

        final_summary = generate_change_summary(kind, effective_prev, clean_payload, explicit_summary=summary)
        ledger = append_commit_to_ledger(
            ledger,
            version=ver,
            updated_at=now_ms,
            writer=writer,
            source_ref=source_ref,
            summary=final_summary,
            payload=clean_payload,
        )
        local_draft = ledger

        try:
            remote.store(hkey, hver, ledger)
            return True
        except Conflict:
            if attempt < max_retries - 1:
                continue
            return False
        except Exception:  # noqa: BLE001
            return False
    return False


# ---------------------------------------------------------------- 展示与界面命令（listing / preview / restore）

def writer_label(writer, my_login_id=None) -> str:
    """谁写的这一版：这台电脑 / 别的设备的名字 / 在线 MCP · 密钥名。旧的版本没记写入者。"""
    if not isinstance(writer, dict):
        return "没有记录"
    name = str(writer.get("name") or "").strip()
    kind = writer.get("kind")
    if kind == "mcp":
        return f"在线 MCP · {name}" if name else "在线 MCP"
    if kind == "notebook":
        if my_login_id and writer.get("loginId") == my_login_id:
            return "这台电脑"
        return name or "另一台设备"
    return name or "没有记录"


def time_text(updated_at) -> str:
    """保险箱的时间是毫秒时间戳，换成本机时间「2026-12-01 14:03」。"""
    try:
        value = float(updated_at)
    except (TypeError, ValueError):
        return str(updated_at or "")
    if value > 1e11:   # 毫秒
        value /= 1000
    try:
        return datetime.fromtimestamp(value).strftime("%Y-%m-%d %H:%M")
    except (OverflowError, OSError, ValueError):
        return ""


def _cell(value) -> str:
    return str(value).replace("|", "\\|").replace("\r\n", "\n").replace("\n", "<br>")


def table_markdown(cols, rows) -> str:
    cols = [str(c) or f"列{i + 1}" for i, c in enumerate(cols or [])]
    if not cols:
        return "（没有表头）"
    lines = ["| " + " | ".join(_cell(c) for c in cols) + " |", "| " + " | ".join("---" for _ in cols) + " |"]
    for row in rows or []:
        cells = [str(c) for c in row] + [""] * (len(cols) - len(row))
        lines.append("| " + " | ".join(_cell(c) for c in cells[:len(cols)]) + " |")
    return "\n".join(lines)


def _meta(entry: dict, my_login_id) -> dict:
    writer = entry.get("writer") if isinstance(entry.get("writer"), dict) else None
    out = {
        "version": int(entry["version"]),
        "updatedAt": entry.get("updatedAt"),
        "time": time_text(entry.get("updatedAt")),
        "deleted": bool(entry.get("deleted")),
        "size": entry.get("size"),
        "writer": writer,
        **_source_fields(entry.get("sourceRef")),
        "who": writer_label(writer, my_login_id),
    }
    summary = sanitize_summary(entry.get("summary"))
    if summary:
        out["summary"] = summary
    return out


def _translate(e: ApiError, version=None) -> HistoryError:
    if e.offline:
        return HistoryError("连不上 VisuHive，稍后再试")
    if e.status == 404 and version is not None:
        return HistoryError(f"第 {version} 版已经不在了（每一项只留最近 50 版）")
    if e.status == 404:
        return HistoryError("VisuHive 上还没有这一项的历史")
    return HistoryError(e.message)


def listing(remote, key, my_login_id=None) -> dict:
    """{key, versions: [...]}，新的在前；融合 hist_<key> 增量账本与 Vault versions，附带 time / who / summary。"""
    try:
        _, ledger = _load_ledger_from_remote(remote, key, raise_offline=True)
    except ApiError as e:
        raise _translate(e) from e

    vault_entries = []
    try:
        vault_entries = remote.versions(key)
    except ApiError as e:
        if e.status == 404 and ledger is not None and ledger["commits"]:
            vault_entries = []
        else:
            raise _translate(e) from e

    by_version: dict[int, dict] = {}
    if ledger is not None:
        for c in ledger["commits"]:
            ver = int(c["version"])
            by_version[ver] = _meta(
                {
                    "version": ver,
                    "updatedAt": c.get("updatedAt"),
                    "deleted": False,
                    "size": None,
                    "writer": c.get("writer"),
                    **_source_fields(c.get("sourceRef")),
                    "summary": c.get("summary") or LEGACY_BACKFILL_SUMMARY,
                },
                my_login_id,
            )

    for v in vault_entries:
        if not isinstance(v, dict) or "version" not in v:
            continue
        ver = int(v["version"])
        meta = _meta(v, my_login_id)
        existing = by_version.get(ver)
        if existing is not None:
            if existing.get("updatedAt") is None and meta.get("updatedAt") is not None:
                existing["updatedAt"] = meta["updatedAt"]
                existing["time"] = meta["time"]
            if existing.get("writer") is None and meta.get("writer") is not None:
                existing["writer"] = meta["writer"]
                existing["who"] = meta["who"]
            if existing.get("size") is None and meta.get("size") is not None:
                existing["size"] = meta["size"]
        else:
            if not meta.get("summary"):
                meta["summary"] = "已删除" if meta["deleted"] else LEGACY_BACKFILL_SUMMARY
            by_version[ver] = meta

    versions = sorted(by_version.values(), key=lambda v: v["version"], reverse=True)
    return {"key": key, "versions": versions}


def _fetch(remote, key, version):
    try:
        version = int(version)
    except (TypeError, ValueError):
        raise HistoryError("版本号要是数字")
    if version < 1:
        raise HistoryError("版本号要是正整数")

    # 优先尝试从 Vault 读取；若 Vault 返回 404（超过 50 版已被裁剪）或仅存于 hist_<key>，则自动从 hist_<key> 增量链无损还原
    try:
        item, payload = remote.version(key, version)
        # 若 hist_<key> 中存有对应摘要，顺手附上
        _, ledger = _load_ledger_from_remote(remote, key)
        if ledger is not None:
            commit = next((c for c in ledger["commits"] if c["version"] == version), None)
            if commit and commit.get("summary") and not item.get("summary"):
                item = {**item, "summary": commit["summary"]}
        return item, payload
    except ApiError as e:
        if e.status == 404:
            _, ledger = _load_ledger_from_remote(remote, key)
            if ledger is not None:
                rec = reconstruct_version(ledger, version)
                if rec is not None:
                    commit, payload = rec
                    item = {
                        "key": key,
                        "version": version,
                        "updatedAt": commit.get("updatedAt"),
                        "deleted": False,
                        "writer": commit.get("writer"),
                        **_source_fields(commit.get("sourceRef")),
                        "summary": commit.get("summary") or LEGACY_BACKFILL_SUMMARY,
                    }
                    return item, payload
        raise _translate(e, version) from e
    except (crypto.KeyMismatch, crypto.Corrupt) as e:
        raise HistoryError(f"第 {version} 版解不开（可能是用别的钥匙加密的）") from e


def preview(remote, key, version, my_login_id=None) -> dict:
    """某一版的内容，给界面预览：文档 kind=doc、text；表格 kind=table、cols / rows / markdown；别的 kind=other、text（JSON）。"""
    item, payload = _fetch(remote, key, version)
    out = {"key": key, **_meta({**item, "version": item.get("version", version)}, my_login_id)}
    if payload is None:
        out.update(kind="deleted", text="")
    elif isinstance(payload, dict) and isinstance(payload.get("text"), str) and set(payload) <= {"text"}:
        out.update(kind="doc", text=payload["text"])
    elif isinstance(payload, dict) and isinstance(payload.get("rows"), list):
        cols = [str(c) for c in payload.get("cols") or []]
        rows = [[str(c) for c in row] for row in payload["rows"] if isinstance(row, list)]
        out.update(kind="table", cols=cols, rows=rows, markdown=table_markdown(cols, rows))
    else:
        out.update(kind="other", text=json.dumps(payload, ensure_ascii=False, indent=2))
    return out


def restore(remote, engine, key, version) -> dict:
    """恢复到某一版：先同步一轮（别的设备刚写的先拉下来），再经适配器把那一版放回本机，标脏让引擎写成新的一版。"""
    adapter = engine.registered().get(key)
    if adapter is None:
        raise HistoryError("这一项现在没有在同步，没法从 VisuHive 恢复")
    item, payload = _fetch(remote, key, version)
    if payload is None:
        raise HistoryError("这一版是删除记录，没有内容可以恢复")
    if not engine.sync_now():
        raise HistoryError(f"先同步一轮没成功（{engine.status.get('error') or '连不上 VisuHive'}），等连上了再恢复")
    adapter.apply(payload)
    if hasattr(engine, "set_next_summary"):
        engine.set_next_summary(key, f"回滚至第 {int(item.get('version', version))} 版")
    engine.mark_dirty(key)
    return {"key": key, "version": int(item.get("version", version)), "time": time_text(item.get("updatedAt"))}


__all__ = [
    "HISTORY_FORMAT",
    "HISTORY_KEY_PREFIX",
    "CHECKPOINT_INTERVAL",
    "RECENT_FULL_WINDOW",
    "MAX_TOTAL_COMMITS",
    "MAX_SUMMARY_LEN",
    "LEGACY_BACKFILL_SUMMARY",
    "HistoryError",
    "ledger_item_id",
    "history_key",
    "is_history_key",
    "sanitize_summary",
    "detect_trackable_kind",
    "normalize_history_payload",
    "split_lines_keep_ends",
    "create_doc_delta",
    "apply_doc_delta",
    "create_table_delta",
    "apply_table_delta",
    "create_payload_delta",
    "apply_payload_delta",
    "create_empty_ledger",
    "normalize_ledger",
    "reconstruct_version",
    "prune_ledger",
    "append_commit_to_ledger",
    "merge_ledgers",
    "generate_change_summary",
    "record_write",
    "writer_label",
    "time_text",
    "table_markdown",
    "listing",
    "preview",
    "restore",
]
