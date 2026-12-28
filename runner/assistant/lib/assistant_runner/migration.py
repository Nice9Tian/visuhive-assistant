"""External CLI automation scanner & idempotent migrator to VisuHive AI Desk schedules.

Scans local CLI-private schedulers (OpenCode SQLite `automation` table, Antigravity
`sidecars/*/sidecar.json` schedule sidecars) so any stray scheduled tasks created by
underlying agent CLIs are automatically migrated into the unified VisuHive AI Desk
schedule table and safely deactivated at the source to prevent silent duplicate runs.
"""

from __future__ import annotations

import json
import os
import re
import shutil
import sqlite3
from typing import Any, Callable

from .context import configured_zone

DEFAULT_TZ = str(configured_zone())
CRON_TZ_RE = re.compile(r"^CRON_TZ=(\S+)\s+(.+)$")


def default_opencode_db_path() -> str:
    return os.path.expanduser("~/.local/share/opencode/opencode.db")


def default_agy_sidecars_dir() -> str:
    return os.path.expanduser("~/.gemini/antigravity/sidecars")


def _parse_json_obj(raw: Any) -> dict[str, Any]:
    if isinstance(raw, dict):
        return raw
    if isinstance(raw, str) and raw.strip():
        try:
            parsed = json.loads(raw)
            if isinstance(parsed, dict):
                return parsed
        except ValueError:
            return {}
    return {}


def scan_opencode_automations(db_path: str) -> list[dict[str, Any]]:
    """Return active OpenCode automations formatted for BFF `/runner/schedules/import`."""
    if not db_path or not os.path.isfile(db_path):
        return []
    conn: sqlite3.Connection | None = None
    try:
        conn = sqlite3.connect(f"file:{db_path}?mode=ro", uri=True, timeout=5.0)
        cur = conn.cursor()
        tables = {r[0] for r in cur.execute("SELECT name FROM sqlite_master WHERE type='table'")}
        if "automation" not in tables:
            return []
        rows = cur.execute(
            "SELECT id, name, trigger, tz, action, next_due_at, time_created "
            "FROM automation WHERE status = 'active' ORDER BY time_created ASC"
        ).fetchall()
    except sqlite3.Error:
        return []
    finally:
        if conn is not None:
            conn.close()

    items: list[dict[str, Any]] = []
    for row_id, name, trigger_raw, tz_col, action_raw, _next_due, _created in rows:
        row_id_str = str(row_id or "").strip()
        if not row_id_str:
            continue
        trig = _parse_json_obj(trigger_raw)
        act = _parse_json_obj(action_raw)
        tz = str(trig.get("tz") or tz_col or DEFAULT_TZ).strip() or DEFAULT_TZ

        trig_type_raw = str(trig.get("type") or "").strip().lower()
        trigger_type: str | None = None
        at_val: str | None = None
        cron_val: str | None = None
        interval_minutes: int | None = None

        if trig_type_raw == "at":
            at_str = str(trig.get("at") or "").strip()
            if at_str:
                trigger_type = "once"
                at_val = at_str
        elif trig_type_raw == "cron":
            cron_str = str(trig.get("cron") or trig.get("expr") or trig.get("expression") or "").strip()
            if cron_str:
                trigger_type = "cron"
                cron_val = cron_str
        elif trig_type_raw in ("interval", "every"):
            ms = trig.get("everyMs") or trig.get("intervalMs") or trig.get("ms")
            sec = trig.get("seconds") or trig.get("intervalSeconds")
            mins = trig.get("minutes") or trig.get("intervalMinutes")
            calc_min: int | None = None
            if isinstance(mins, (int, float)) and mins > 0:
                calc_min = max(1, int(round(mins)))
            elif isinstance(sec, (int, float)) and sec > 0:
                calc_min = max(1, int(round(sec / 60.0)))
            elif isinstance(ms, (int, float)) and ms > 0:
                calc_min = max(1, int(round(ms / 60000.0)))
            if calc_min is not None:
                trigger_type = "interval"
                interval_minutes = min(calc_min, 43200)

        if not trigger_type:
            continue

        act_type = str(act.get("type") or "prompt").strip().lower()
        if act_type == "prompt":
            prompt = str(act.get("prompt") or "").strip()
        elif act_type in ("shell", "command"):
            cmd = str(act.get("command") or act.get("cmd") or "").strip()
            prompt = f"执行原 OpenCode 定时命令：{cmd}" if cmd else ""
        else:
            prompt = str(act.get("prompt") or act.get("code") or "").strip()

        title = str(name or "").strip() or (prompt[:60] if prompt else f"OpenCode 定时任务 {row_id_str}")
        if not prompt:
            prompt = f"执行计划任务：{title}"

        items.append(
            {
                "title": title[:120],
                "triggerType": trigger_type,
                "at": at_val,
                "cron": cron_val,
                "intervalMinutes": interval_minutes,
                "tz": tz,
                "prompt": prompt[:4000],
                "source": "migrated:opencode",
                "sourceRef": f"opencode:{row_id_str}",
                "_localId": row_id_str,
            }
        )
    return items


def deactivate_opencode_automations(db_path: str, local_ids: list[str]) -> int:
    """Pause migrated OpenCode automations so `opencode serve` will not fire them silently."""
    if not db_path or not os.path.isfile(db_path) or not local_ids:
        return 0
    conn: sqlite3.Connection | None = None
    updated = 0
    try:
        conn = sqlite3.connect(db_path, timeout=5.0)
        cur = conn.cursor()
        for row_id in local_ids:
            cur.execute(
                "UPDATE automation SET status = 'paused', last_outcome = 'migrated', "
                "last_output = 'Migrated to VisuHive AI Desk schedule table' "
                "WHERE id = ? AND status = 'active'",
                (row_id,),
            )
            updated += cur.rowcount
        conn.commit()
    except sqlite3.Error:
        return 0
    finally:
        if conn is not None:
            conn.close()
    return updated


def scan_agy_schedule_sidecars(sidecars_dir: str) -> list[dict[str, Any]]:
    """Scan Antigravity `sidecars/*/sidecar.json` for builtin schedule automations."""
    if not sidecars_dir or not os.path.isdir(sidecars_dir):
        return []
    items: list[dict[str, Any]] = []
    try:
        entries = sorted(os.listdir(sidecars_dir))
    except OSError:
        return []

    for name in entries:
        subdir = os.path.join(sidecars_dir, name)
        manifest_path = os.path.join(subdir, "sidecar.json")
        if not os.path.isfile(manifest_path):
            continue
        try:
            with open(manifest_path, encoding="utf-8") as fh:
                doc = json.load(fh)
        except (OSError, ValueError):
            continue
        if not isinstance(doc, dict):
            continue
        if doc.get("builtin") != "schedule":
            continue
        if doc.get("disabled") is True or doc.get("enabled") is False:
            continue

        args = doc.get("args")
        if not isinstance(args, list) or not args:
            continue
        cron_spec = str(args[0] or "").strip()
        tz = DEFAULT_TZ
        m = CRON_TZ_RE.match(cron_spec)
        if m:
            tz = m.group(1).strip() or DEFAULT_TZ
            cron_expr = m.group(2).strip()
        else:
            cron_expr = cron_spec
        if len(cron_expr.split()) != 5:
            continue

        prompt = ""
        if "--" in args:
            idx = args.index("--")
            prompt = " ".join(str(x) for x in args[idx + 1 :]).strip()
        elif len(args) > 1:
            prompt = str(args[-1]).strip()

        title = str(doc.get("name") or doc.get("title") or name).strip()[:120]
        if not prompt:
            prompt = f"执行原 Antigravity 定时任务：{title}"

        items.append(
            {
                "title": title,
                "triggerType": "cron",
                "at": None,
                "cron": cron_expr,
                "intervalMinutes": None,
                "tz": tz,
                "prompt": prompt[:4000],
                "source": "migrated:agy",
                "sourceRef": f"agy:{name}",
                "_localId": name,
            }
        )
    return items


def deactivate_agy_schedule_sidecars(sidecars_dir: str, sidecar_names: list[str]) -> int:
    """Move migrated Antigravity schedule sidecars into `sidecars.migrated/` backup dir."""
    if not sidecars_dir or not os.path.isdir(sidecars_dir) or not sidecar_names:
        return 0
    backup_root = os.path.join(os.path.dirname(sidecars_dir.rstrip("/")), "sidecars.migrated")
    os.makedirs(backup_root, mode=0o700, exist_ok=True)
    moved = 0
    for name in sidecar_names:
        src = os.path.join(sidecars_dir, name)
        if not os.path.isdir(src):
            continue
        dst = os.path.join(backup_root, name)
        if os.path.lexists(dst):
            continue
        try:
            shutil.move(src, dst)
            moved += 1
        except OSError:
            continue
    return moved


async def migrate_external_automations(
    bff: Any,
    *,
    agent_id: str = 'cloud-main',
    opencode_db_path: str | None = None,
    agy_sidecars_dir: str | None = None,
    log_fn: Callable[..., None] | None = None,
) -> dict[str, int]:
    """Scan OpenCode & Antigravity private schedulers, import into AI Desk, then deactivate."""
    oc_db = opencode_db_path if opencode_db_path is not None else default_opencode_db_path()
    agy_dir = agy_sidecars_dir if agy_sidecars_dir is not None else default_agy_sidecars_dir()

    oc_items = scan_opencode_automations(oc_db)
    agy_items = scan_agy_schedule_sidecars(agy_dir)
    all_items = oc_items + agy_items
    if not all_items:
        return {"scanned": 0, "imported": 0, "skipped": 0, "deactivated": 0}

    payload_items = [
        {k: v for k, v in item.items() if not k.startswith("_")}
        for item in all_items
    ]
    resp = await bff.post("schedules/import", {"agentId": agent_id, "items": payload_items}, timeout=20.0)
    if not isinstance(resp, dict) or not resp.get("ok"):
        return {"scanned": len(all_items), "imported": 0, "skipped": 0, "deactivated": 0}

    confirmed_refs: set[str] = set()
    for bucket_key in ("imported", "skipped"):
        entries = resp.get(bucket_key)
        if isinstance(entries, list):
            for entry in entries:
                if bucket_key == "skipped" and not (isinstance(entry, dict) and entry.get("reason") == "already_exists"):
                    continue
                if isinstance(entry, dict) and entry.get("sourceRef"):
                    confirmed_refs.add(str(entry["sourceRef"]))
                elif isinstance(entry, str) and entry:
                    confirmed_refs.add(entry)

    oc_to_deactivate = [
        str(item["_localId"])
        for item in oc_items
        if str(item.get("sourceRef") or "") in confirmed_refs
    ]
    agy_to_deactivate = [
        str(item["_localId"])
        for item in agy_items
        if str(item.get("sourceRef") or "") in confirmed_refs
    ]

    deactivated = 0
    deactivated += deactivate_opencode_automations(oc_db, oc_to_deactivate)
    deactivated += deactivate_agy_schedule_sidecars(agy_dir, agy_to_deactivate)

    imported_cnt = len(resp.get("imported") or []) if isinstance(resp.get("imported"), list) else 0
    skipped_cnt = len(resp.get("skipped") or []) if isinstance(resp.get("skipped"), list) else 0
    if log_fn:
        log_fn(
            "schedules_migrated",
            scanned=len(all_items),
            imported=imported_cnt,
            skipped=skipped_cnt,
            deactivated=deactivated,
        )
    return {
        "scanned": len(all_items),
        "imported": imported_cnt,
        "skipped": skipped_cnt,
        "deactivated": deactivated,
    }
