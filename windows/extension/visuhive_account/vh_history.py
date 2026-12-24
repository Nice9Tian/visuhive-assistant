"""历史版本：列出保险箱里一条留着的各版、看某一版的内容、恢复到某一版（docs/mcp-contract.md 第 2、6 节）。

保险箱每次写都留一版（每条最近 50 版），写入者记成 writer = {kind, loginId, name}：
kind 是 notebook（某台电脑上的 WinAuto）或 mcp（在线 MCP 的一把密钥）。
恢复 = 把旧的那一版经适配器放回本机、标脏，由同步引擎当新的一版写回去；历史本身不改，所以恢复了还能再恢复回来。

这里不管登录、不管界面：main.py 把登录状态、保险箱（VaultRemote）、同步引擎传进来。
"""
from __future__ import annotations

import json
from datetime import datetime

import vh_crypto as crypto
from vh_client import ApiError


class HistoryError(Exception):
    """给用户看的错误（main.py 转成 UserError）。"""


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
    return {
        "version": int(entry["version"]),
        "updatedAt": entry.get("updatedAt"),
        "time": time_text(entry.get("updatedAt")),
        "deleted": bool(entry.get("deleted")),
        "size": entry.get("size"),
        "writer": writer,
        "who": writer_label(writer, my_login_id),
    }


def _translate(e: ApiError, version=None) -> HistoryError:
    if e.offline:
        return HistoryError("连不上 VisuHive，稍后再试")
    if e.status == 404 and version is not None:
        return HistoryError(f"第 {version} 版已经不在了（每一项只留最近 50 版）")
    if e.status == 404:
        return HistoryError("VisuHive 上还没有这一项的历史")
    return HistoryError(e.message)


def listing(remote, key, my_login_id=None) -> dict:
    """{key, versions: [...]}，新的在前；versions[i] 带 time（本机时间）和 who（谁写的）。"""
    try:
        entries = remote.versions(key)
    except ApiError as e:
        raise _translate(e) from e
    versions = [_meta(v, my_login_id) for v in entries if isinstance(v, dict) and "version" in v]
    versions.sort(key=lambda v: v["version"], reverse=True)
    return {"key": key, "versions": versions}


def _fetch(remote, key, version):
    try:
        version = int(version)
    except (TypeError, ValueError):
        raise HistoryError("版本号要是数字")
    try:
        return remote.version(key, version)
    except ApiError as e:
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
    engine.mark_dirty(key)
    return {"key": key, "version": int(item.get("version", version)), "time": time_text(item.get("updatedAt"))}


__all__ = ["HistoryError", "writer_label", "time_text", "table_markdown", "listing", "preview", "restore"]
