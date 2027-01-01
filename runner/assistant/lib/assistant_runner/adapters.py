"""Streaming subprocess adapters for OpenCode, Antigravity (agy), Claude Code, and Codex CLIs,
plus agy per-model-group dual-window quota checker (`agy usage --json`).

Security invariant:
  User prompts are ALWAYS delivered via stdin (never on command-line argv), preventing `/proc/<pid>/cmdline`
  exposure to other accounts on a multi-user Linux host.
"""

import asyncio
from dataclasses import dataclass, field
import json
import os
import pwd
import re
import signal
import shutil
import time
import uuid
from typing import Callable

from .routes import RouteSpec

BASE_SAFE_PATH = "/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin"
MAX_TOOL_CALLS = 30
MAX_TOOL_NAME_CHARS = 120
MAX_TOOL_ID_CHARS = 120
MAX_TOOL_SUMMARY_CHARS = 300
_CTRL_RE = re.compile(r"[\x00-\x1f\x7f-\x9f]+")
_SUMMARY_KEYS = ("path", "file_path", "filePath", "command", "cmd", "query", "url", "pattern", "title", "tool", "name")


def _clean_tool_text(value: object, max_chars: int) -> str:
    if not isinstance(value, str):
        return ""
    text = _CTRL_RE.sub(" ", value).strip()[:max_chars].rstrip()
    return text


def _summarize_tool_input(raw: object) -> str:
    if isinstance(raw, str):
        return _clean_tool_text(raw, MAX_TOOL_SUMMARY_CHARS)
    if isinstance(raw, dict):
        parts: list[str] = []
        for k in _SUMMARY_KEYS:
            v = raw.get(k)
            if isinstance(v, (str, int, float, bool)) and str(v).strip():
                parts.append(f"{k}={v}" if len(parts) > 0 or k not in ("command", "cmd", "path", "file_path", "filePath", "query", "url", "title") else str(v))
                if len(" ".join(parts)) >= MAX_TOOL_SUMMARY_CHARS:
                    break
        if parts:
            return _clean_tool_text(" ".join(parts), MAX_TOOL_SUMMARY_CHARS)
        try:
            return _clean_tool_text(json.dumps(raw, ensure_ascii=False, separators=(",", ":")), MAX_TOOL_SUMMARY_CHARS)
        except Exception:
            return ""
    return ""


def normalize_tool_calls(raw: object) -> list[dict]:
    if not isinstance(raw, list):
        return []
    result: list[dict] = []
    overflow = 0
    for entry in raw:
        if not isinstance(entry, dict):
            continue
        name = _clean_tool_text(entry.get("name"), MAX_TOOL_NAME_CHARS)
        if not name:
            continue
        if len(result) >= MAX_TOOL_CALLS:
            overflow += 1
            continue
        item: dict = {"name": name}
        tid = _clean_tool_text(entry.get("id"), MAX_TOOL_ID_CHARS)
        if tid:
            item["id"] = tid
        status = entry.get("status")
        if status in ("ok", "error"):
            item["status"] = status
        dur = entry.get("durationMs")
        if isinstance(dur, (int, float)) and not isinstance(dur, bool) and dur >= 0:
            item["durationMs"] = int(round(dur))
        summary = _clean_tool_text(entry.get("summary"), MAX_TOOL_SUMMARY_CHARS)
        if summary:
            item["summary"] = summary
        result.append(item)
    if overflow > 0:
        result[-1] = {
            "name": "…（已截断）",
            "status": "ok",
            "summary": f"共省略 {overflow + 1} 条后续工具调用",
        }
    return result


def _binary(name: str) -> str:
    return os.environ.get(f"ASSISTANT_{name.upper()}_BIN") or shutil.which(name) or name


@dataclass
class CliBinaries:
    opencode: str = field(default_factory=lambda: _binary("opencode"))
    agy: str = field(default_factory=lambda: _binary("agy"))
    claude: str = field(default_factory=lambda: _binary("claude"))
    codex: str = field(default_factory=lambda: _binary("codex"))
    claude_env_file: str = field(default_factory=lambda: os.environ.get("ASSISTANT_CLAUDE_ENV_FILE", ""))

    def is_available(self, cli: str) -> bool:
        path = getattr(self, cli, "")
        if "/" in path:
            return os.path.isfile(path) and os.access(path, os.X_OK)
        return shutil.which(path) is not None


@dataclass
class TurnResult:
    status: str  # "done" | "error" | "canceled"
    content: str = ""
    session_id: str | None = None
    error: str | None = None
    usage: dict = field(default_factory=dict)
    tool_calls: list[dict] = field(default_factory=list)


@dataclass
class QuotaSnapshot:
    gemini_weekly_remaining: float | None = None
    gemini_weekly_reset: str | None = None
    gemini_5h_remaining: float | None = None
    gemini_5h_reset: str | None = None
    checked_at: float = 0.0
    claude_weekly_remaining: float | None = None
    claude_5h_remaining: float | None = None

    def to_dict(self) -> dict:
        gemini_obj: dict = {}
        if self.gemini_weekly_remaining is not None:
            gemini_obj["weeklyPct"] = round(self.gemini_weekly_remaining * 100)
        if self.gemini_5h_remaining is not None:
            gemini_obj["fiveHourPct"] = round(self.gemini_5h_remaining * 100)
        return {
            "gemini": gemini_obj,
            "geminiWeeklyRemaining": self.gemini_weekly_remaining,
            "geminiWeeklyReset": self.gemini_weekly_reset,
            "gemini5hRemaining": self.gemini_5h_remaining,
            "gemini5hReset": self.gemini_5h_reset,
            "checkedAt": self.checked_at,
        }


class QuotaChecker:
    """Queries `agy usage --json` with caching and enforces weekly (15%) & 5h (20%) safety floors."""

    def __init__(
        self,
        agy_bin: str | None = None,
        weekly_floor: float = 0.15,
        five_hour_floor: float = 0.20,
        cache_ttl_sec: float = 120.0,
    ):
        self.agy_bin = agy_bin or _binary("agy")
        self.weekly_floor = weekly_floor
        self.five_hour_floor = five_hour_floor
        self.cache_ttl_sec = cache_ttl_sec
        self._cached: QuotaSnapshot | None = None

    @staticmethod
    def parse_usage_json(raw_text: str, now_ts: float | None = None) -> QuotaSnapshot:
        snap = QuotaSnapshot(checked_at=now_ts if now_ts is not None else time.time())
        text = (raw_text or "").strip()
        if not text:
            return snap
        # Find JSON line if spinner output precedes it
        doc = None
        for line in reversed(text.splitlines()):
            line = line.strip()
            if line.startswith("{") and line.endswith("}"):
                try:
                    doc = json.loads(line)
                    break
                except ValueError:
                    continue
        if doc is None:
            try:
                doc = json.loads(text)
            except ValueError:
                return snap
        groups = (((doc.get("command") or {}).get("data") or {}).get("groups")) or []
        for g in groups:
            if not isinstance(g, dict):
                continue
            group = str(g.get("name") or "").lower()
            if "gemini" not in group and "claude" not in group:
                continue
            for b in g.get("buckets") or []:
                if not isinstance(b, dict):
                    continue
                bid = str(b.get("id") or "")
                win = str(b.get("window") or "")
                rem = b.get("remaining_fraction")
                rem_val = float(rem) if isinstance(rem, (int, float)) else None
                if "claude" in group:
                    if win == "weekly" or bid.endswith("-weekly"):
                        snap.claude_weekly_remaining = rem_val
                    elif win == "5h" or bid.endswith("-5h"):
                        snap.claude_5h_remaining = rem_val
                elif bid == "gemini-weekly" or win == "weekly":
                    snap.gemini_weekly_remaining = rem_val
                    snap.gemini_weekly_reset = b.get("reset_time")
                elif bid == "gemini-5h" or win == "5h":
                    snap.gemini_5h_remaining = rem_val
                    snap.gemini_5h_reset = b.get("reset_time")
        return snap

    async def get_snapshot(self, force: bool = False) -> QuotaSnapshot:
        now = time.time()
        if not force and self._cached and (now - self._cached.checked_at) < self.cache_ttl_sec:
            return self._cached
        if not shutil.which(self.agy_bin):
            return QuotaSnapshot(checked_at=now)
        try:
            proc = await asyncio.create_subprocess_exec(
                self.agy_bin,
                "usage",
                "--json",
                stdin=asyncio.subprocess.DEVNULL,
                stdout=asyncio.subprocess.PIPE,
                stderr=asyncio.subprocess.PIPE,
            )
            try:
                out, _ = await asyncio.wait_for(proc.communicate(), timeout=20.0)
            finally:
                if proc.returncode is None:
                    proc.kill()
                    await proc.wait()
            snap = self.parse_usage_json(out.decode("utf-8", "replace"), now_ts=now)
            self._cached = snap
            return snap
        except Exception:
            return self._cached or QuotaSnapshot(checked_at=now)

    def check_agy_allowed(self, snap: QuotaSnapshot, model: str = "") -> tuple[bool, str]:
        if model.startswith("claude-"):
            name = "Claude / GPT"
            w, h = snap.claude_weekly_remaining, snap.claude_5h_remaining
        else:
            name = "Gemini"
            w, h = snap.gemini_weekly_remaining, snap.gemini_5h_remaining
        if w is not None and w <= self.weekly_floor:
            return (
                False,
                f"{name} 周剩余额度 {w*100:.1f}% 已触及 {self.weekly_floor*100:.0f}% 安全红线",
            )
        if h is not None and h <= self.five_hour_floor:
            return (
                False,
                f"{name} 5 小时剩余额度 {h*100:.1f}% 已触及 {self.five_hour_floor*100:.0f}% 安全红线",
            )
        return True, ""


CODEX_IMAGE_MIMES = frozenset({"image/png", "image/jpeg", "image/webp", "image/gif"})


def build_cli_invocation(
    route: RouteSpec,
    prompt: str,
    resume_session_id: str | None,
    bins: CliBinaries,
    base_env: dict[str, str] | None = None,
    attached_files: list[dict] | None = None,
) -> tuple[list[str], bytes, dict[str, str], str | None]:
    """Return (argv, stdin_bytes, env, preassigned_session_id) for the given CLI route."""
    pw = pwd.getpwuid(os.getuid())
    env = dict(os.environ if base_env is None else base_env)
    env.setdefault("HOME", pw.pw_dir)
    env.setdefault("USER", pw.pw_name)
    env.setdefault("LOGNAME", pw.pw_name)
    runtime_dir = env.get("XDG_RUNTIME_DIR") or os.path.join(env["HOME"], ".local/state/assistant-runner")
    extra = [p for p in env.get("ASSISTANT_EXTRA_PATH", "").split(":") if os.path.isabs(p)]
    env["PATH"] = ":".join([os.path.join(env["HOME"], ".local/bin"), *extra, BASE_SAFE_PATH])
    env.setdefault("LANG", "C.UTF-8")
    env["XDG_RUNTIME_DIR"] = runtime_dir

    private = ['.local/share/opencode', '.gemini', '.claude', '.codex', '.local/state/assistant-runner']
    denied = [os.path.join(env['HOME'], folder, '**') for folder in private]
    env['ASSISTANT_DENY_READ'] = os.pathsep.join(denied)
    if route.cli == 'opencode' and 'OPENCODE_CONFIG_CONTENT' not in env:
        env['OPENCODE_CONFIG_CONTENT'] = json.dumps({
            'permission': {'read': {'*': 'allow', **dict.fromkeys(denied, 'deny')},
                           'external_directory': {'*': 'deny'}, 'read-sessions': 'deny'},
        })
    valid_files = [
        item
        for item in (attached_files or [])
        if isinstance(item, dict)
        and isinstance(item.get("localPath"), str)
        and item["localPath"]
        and os.path.isfile(item["localPath"])
    ]

    if route.unavailable_reason:
        raise ValueError(route.unavailable_reason)

    if route.cli == "opencode":
        oc_tmp = os.path.join(runtime_dir, "opencode-tmp")
        os.makedirs(oc_tmp, mode=0o700, exist_ok=True)
        env["TMPDIR"] = oc_tmp
        env["OPENCODE_DISABLE_AUTOUPDATE"] = "1"
        env["OPENCODE_DISABLE_FREE_MODELS"] = "1"
        argv = [bins.opencode, "run", "--format", "json", "--archived"]
        if base_env is None:
            argv.append("--auto")
        if route.model:
            model = route.model
            if route.opencode_provider:
                model = route.opencode_provider + "/" + model.split("/", 1)[1]
            argv.extend(["-m", f"{model}#{route.effort}" if route.effort else model])
        if resume_session_id:
            argv.extend(["-s", resume_session_id])
        for item in valid_files:
            if item.get("mode") == "cli_attached":
                argv.extend(["-f", item["localPath"]])
        return argv, prompt.encode("utf-8"), env, resume_session_id

    if route.cli == "agy":
        argv = [
            bins.agy, '--disable-slash-commands', '--no-server',
            "--input-format",
            "stream-json",
            "--output-format",
            "stream-json",
            "--mode",
            "auto",
        ]
        if resume_session_id:
            argv.extend(["--conversation", resume_session_id])
        if route.model:
            argv.extend(["--model", route.model])
        extra_dirs: list[str] = []
        for item in valid_files:
            d = os.path.dirname(os.path.abspath(item["localPath"]))
            if d and d not in extra_dirs:
                extra_dirs.append(d)
        for d in extra_dirs:
            argv.extend(["--add-dir", d])
        argv.extend(["-p", ""])
        ndjson_line = json.dumps({"event": "user", "message": {"content": prompt}}, ensure_ascii=False) + "\n"
        return argv, ndjson_line.encode("utf-8"), env, resume_session_id

    if route.cli == "claude":
        if bins.claude_env_file and os.path.exists(bins.claude_env_file):
            env["CLAUDE_ENV_FILE"] = bins.claude_env_file
        pre_sid = resume_session_id or str(uuid.uuid4())
        argv = [
            bins.claude,
            "-p",
            "--output-format",
            "stream-json",
            "--verbose",
            "--disallowedTools",
            "CronCreate,CronDelete,CronList,ScheduleWakeup,RemoteTrigger,Skill(read-sessions),"
            + ','.join(f'Read(~/{folder}/**)' for folder in private),
        ]
        if resume_session_id:
            argv.extend(["--resume", resume_session_id])
        else:
            argv.extend(["--session-id", pre_sid])
        if route.model:
            argv.extend(["--model", route.model])
        if route.effort:
            argv.extend(["--effort", route.effort])
        extra_dirs = []
        for item in valid_files:
            d = os.path.dirname(os.path.abspath(item["localPath"]))
            if d and d not in extra_dirs:
                extra_dirs.append(d)
        for d in extra_dirs:
            argv.extend(["--add-dir", d])
        return argv, prompt.encode("utf-8"), env, pre_sid

    if route.cli == "codex":
        codex_images = [
            item["localPath"]
            for item in valid_files
            if str(item.get("mimeType") or "").split(";")[0].strip().lower() in CODEX_IMAGE_MIMES
            and item.get("mode") in ("cli_attached", "local_staged")
        ]
        argv = [bins.codex, "exec"]
        if resume_session_id:
            argv.append("resume")
        argv.extend(["--json", "--skip-git-repo-check"])
        if route.model:
            argv.extend(["-m", route.model])
        if route.effort:
            argv.extend(["--effort", route.effort])
        for img_path in codex_images:
            argv.extend(["-i", img_path])
        if resume_session_id:
            argv.append(resume_session_id)
        argv.append("-")
        return argv, prompt.encode("utf-8"), env, resume_session_id

    raise ValueError(f"不支持的 CLI 类型：{route.cli!r}")


class StreamParser:
    """Incremental NDJSON event parser across OpenCode, Antigravity (agy), Claude Code, and Codex."""

    def __init__(self, cli: str, initial_session_id: str | None = None):
        self.cli = cli
        self.session_id: str | None = initial_session_id
        self.chunks: list[str] = []
        self.final_text: str | None = None
        self.error: str | None = None
        self.usage: dict = {}
        self.tool_calls: list[dict] = []
        self._tool_call_index: dict[str, int] = {}

    def _record_tool_call(
        self,
        name: object,
        *,
        call_id: object = None,
        status: str | None = None,
        duration_ms: float | int | None = None,
        summary: str = "",
        on_tool: Callable[[dict], None] | None = None,
    ) -> dict | None:
        clean_name = _clean_tool_text(name if isinstance(name, str) else str(name or ""), MAX_TOOL_NAME_CHARS)
        if not clean_name:
            return None
        clean_id = _clean_tool_text(call_id, MAX_TOOL_ID_CHARS) if isinstance(call_id, str) else ""
        clean_summary = _clean_tool_text(summary, MAX_TOOL_SUMMARY_CHARS)
        clean_status = status if status in ("ok", "error") else None
        clean_dur = (
            int(round(duration_ms))
            if isinstance(duration_ms, (int, float)) and not isinstance(duration_ms, bool) and duration_ms >= 0
            else None
        )

        if clean_id and clean_id in self._tool_call_index:
            entry = self.tool_calls[self._tool_call_index[clean_id]]
            if clean_name and entry.get("name") == "tool":
                entry["name"] = clean_name
            if clean_status:
                entry["status"] = clean_status
            if clean_dur is not None:
                entry["durationMs"] = clean_dur
            if clean_summary:
                entry["summary"] = clean_summary
            if on_tool:
                on_tool(dict(entry))
            return entry

        entry: dict = {"name": clean_name}
        if clean_id:
            entry["id"] = clean_id
        if clean_status:
            entry["status"] = clean_status
        if clean_dur is not None:
            entry["durationMs"] = clean_dur
        if clean_summary:
            entry["summary"] = clean_summary
        if clean_id:
            self._tool_call_index[clean_id] = len(self.tool_calls)
        self.tool_calls.append(entry)
        if on_tool and len(self.tool_calls) <= MAX_TOOL_CALLS:
            on_tool(dict(entry))
        return entry

    def feed_line(
        self,
        line: str,
        on_delta: Callable[[str], None] | None = None,
        on_status: Callable[[str], None] | None = None,
        on_tool: Callable[[dict], None] | None = None,
    ) -> None:
        raw = line.strip()
        if not raw or not raw.startswith("{"):
            return
        try:
            ev = json.loads(raw)
        except ValueError:
            return
        if not isinstance(ev, dict):
            return

        if self.cli == "opencode":
            self._feed_opencode(ev, on_delta, on_status, on_tool)
        elif self.cli == "agy":
            self._feed_agy(ev, on_delta, on_status, on_tool)
        elif self.cli == "claude":
            self._feed_claude(ev, on_delta, on_status, on_tool)
        elif self.cli == "codex":
            self._feed_codex(ev, on_delta, on_status, on_tool)

    def _emit_delta(self, text: str, on_delta: Callable[[str], None] | None) -> None:
        if not text:
            return
        self.chunks.append(text)
        if on_delta:
            on_delta(text)

    def _feed_opencode(self, ev: dict, on_delta, on_status, on_tool=None) -> None:
        sid = ev.get("sessionID")
        if isinstance(sid, str) and sid:
            self.session_id = sid
        etype = ev.get("type")
        part = ev.get("part") if isinstance(ev.get("part"), dict) else {}
        if etype == "text":
            txt = part.get("text")
            if isinstance(txt, str) and txt:
                # Separate consecutive step text blocks cleanly if needed
                if self.chunks and not self.chunks[-1].endswith("\n") and not txt.startswith("\n"):
                    txt = "\n\n" + txt
                self._emit_delta(txt, on_delta)
        elif etype in ("tool_use", "tool", "tool-call", "tool_call"):
            tname = part.get("tool") or part.get("name") or "tool"
            state = part.get("state") if isinstance(part.get("state"), dict) else {}
            raw_status = str(state.get("status") or part.get("status") or "").lower()
            tc_status = "error" if raw_status in ("error", "failed") else ("ok" if raw_status in ("completed", "done", "ok", "success") else None)
            dur = part.get("durationMs") or part.get("duration_ms")
            if dur is None and isinstance(state.get("time"), dict):
                t_start = state["time"].get("start")
                t_end = state["time"].get("end")
                if isinstance(t_start, (int, float)) and isinstance(t_end, (int, float)) and t_end >= t_start:
                    dur = t_end - t_start
            summary = _summarize_tool_input(
                state.get("error") if tc_status == "error" else None
            ) or _summarize_tool_input(
                state.get("title") or state.get("input") or part.get("input") or part.get("args")
            )
            self._record_tool_call(
                tname,
                call_id=part.get("callID") or part.get("id") or ev.get("id"),
                status=tc_status,
                duration_ms=dur,
                summary=summary,
                on_tool=on_tool,
            )
            if on_status:
                on_status(f"调用工具：{tname}")
        elif etype == "step_finish":
            tokens = part.get("tokens")
            if isinstance(tokens, dict):
                self.usage = tokens
            if part.get("cost") is not None:
                self.usage = {**self.usage, "cost": part.get("cost")}
        elif etype == "error":
            err = ev.get("error") or part.get("error") or "OpenCode 执行错误"
            self.error = err if isinstance(err, str) else json.dumps(err, ensure_ascii=False)

    def _feed_agy(self, ev: dict, on_delta, on_status, on_tool=None) -> None:
        cid = ev.get("conversation_id")
        if isinstance(cid, str) and cid:
            self.session_id = cid
        event = ev.get("event")
        if event == "step_update":
            su = ev.get("step_update") if isinstance(ev.get("step_update"), dict) else {}
            if isinstance(su.get("conversation_id"), str) and su["conversation_id"]:
                self.session_id = su["conversation_id"]
            stype = su.get("step_type")
            if stype == "agent_response":
                delta = su.get("text_delta")
                if isinstance(delta, str) and delta:
                    self._emit_delta(delta, on_delta)
            elif stype and stype not in ("user_input", "thinking"):
                st_upper = str(su.get("state") or "").upper()
                tc_status = (
                    "error" if st_upper in ("FAILED", "ERROR")
                    else ("ok" if st_upper in ("COMPLETED", "DONE", "SUCCEEDED", "SUCCESS") else None)
                )
                dur = su.get("duration_ms") if su.get("duration_ms") is not None else su.get("durationMs")
                summary = _summarize_tool_input(
                    su.get("error") if tc_status == "error" else (su.get("summary") or su.get("input") or su.get("args") or su.get("title"))
                )
                self._record_tool_call(
                    su.get("tool_name") or su.get("name") or stype,
                    call_id=su.get("step_id") or su.get("id"),
                    status=tc_status,
                    duration_ms=dur,
                    summary=summary,
                    on_tool=on_tool,
                )
                if on_status and st_upper == "ACTIVE":
                    on_status(f"执行步骤：{stype}")
        elif event == "result":
            res = ev.get("result") if isinstance(ev.get("result"), dict) else {}
            if isinstance(res.get("conversation_id"), str) and res["conversation_id"]:
                self.session_id = res["conversation_id"]
            if isinstance(res.get("usage"), dict):
                self.usage = res["usage"]
            status = res.get("status")
            if status == "SUCCESS":
                resp = res.get("response")
                if isinstance(resp, str) and resp:
                    self.final_text = resp
                    if not self.chunks:
                        self._emit_delta(resp, on_delta)
            else:
                self.error = str(res.get("error") or status or "agy 执行失败")

    def _feed_claude(self, ev: dict, on_delta, on_status, on_tool=None) -> None:
        sid = ev.get("session_id")
        if isinstance(sid, str) and sid:
            self.session_id = sid
        etype = ev.get("type")
        if etype == "assistant":
            msg = ev.get("message") if isinstance(ev.get("message"), dict) else {}
            for block in msg.get("content") or []:
                if not isinstance(block, dict):
                    continue
                if block.get("type") == "text" and isinstance(block.get("text"), str):
                    txt = block["text"]
                    if txt:
                        if self.chunks and not self.chunks[-1].endswith("\n"):
                            txt = "\n\n" + txt
                        self._emit_delta(txt, on_delta)
                elif block.get("type") == "tool_use":
                    tname = block.get("name") or "tool"
                    self._record_tool_call(
                        tname,
                        call_id=block.get("id"),
                        summary=_summarize_tool_input(block.get("input")),
                        on_tool=on_tool,
                    )
                    if on_status:
                        on_status(f"调用工具：{tname}")
        elif etype == "user":
            msg = ev.get("message") if isinstance(ev.get("message"), dict) else {}
            for block in msg.get("content") or []:
                if not isinstance(block, dict) or block.get("type") != "tool_result":
                    continue
                tid = block.get("tool_use_id")
                is_err = bool(block.get("is_error"))
                if isinstance(tid, str) and tid in self._tool_call_index:
                    err_summary = ""
                    if is_err:
                        raw_content = block.get("content")
                        if isinstance(raw_content, str):
                            err_summary = _clean_tool_text(raw_content, MAX_TOOL_SUMMARY_CHARS)
                    self._record_tool_call(
                        self.tool_calls[self._tool_call_index[tid]]["name"],
                        call_id=tid,
                        status="error" if is_err else "ok",
                        summary=err_summary,
                        on_tool=on_tool,
                    )
        elif etype == "result":
            if ev.get("is_error") or ev.get("subtype") not in (None, "success"):
                self.error = str(ev.get("result") or ev.get("subtype") or "claude 执行失败")
            else:
                res_txt = ev.get("result")
                if isinstance(res_txt, str) and res_txt:
                    self.final_text = res_txt
                    if not self.chunks:
                        self._emit_delta(res_txt, on_delta)
            if isinstance(ev.get("usage"), dict):
                self.usage = ev["usage"]

    def _feed_codex(self, ev: dict, on_delta, on_status, on_tool=None) -> None:
        tid = ev.get("thread_id") or ev.get("session_id") or ev.get("conversation_id")
        if isinstance(tid, str) and tid:
            self.session_id = tid
        etype = ev.get("type")
        if etype in ("item.started", "item.completed", "item.updated"):
            item = ev.get("item") if isinstance(ev.get("item"), dict) else {}
            itype = item.get("type")
            if itype in ("agent_message", "message"):
                txt = item.get("text")
                if not isinstance(txt, str):
                    parts = [
                        p.get("text", "")
                        for p in (item.get("content") or [])
                        if isinstance(p, dict) and isinstance(p.get("text"), str)
                    ]
                    txt = "".join(parts)
                if txt and etype == "item.completed":
                    if self.chunks and not self.chunks[-1].endswith("\n"):
                        txt = "\n\n" + txt
                    self._emit_delta(txt, on_delta)
            elif itype in ("command_execution", "mcp_tool_call"):
                tname = item.get("tool") or item.get("name") or itype
                tc_status = None
                if etype == "item.completed":
                    exit_code = item.get("exit_code")
                    raw_status = str(item.get("status") or "").lower()
                    tc_status = (
                        "error" if (exit_code not in (None, 0) or raw_status in ("failed", "error"))
                        else "ok"
                    )
                dur = item.get("duration_ms") if item.get("duration_ms") is not None else item.get("durationMs")
                summary = _summarize_tool_input(
                    item.get("command") or item.get("arguments") or item.get("input") or item.get("summary")
                )
                self._record_tool_call(
                    tname,
                    call_id=item.get("id"),
                    status=tc_status,
                    duration_ms=dur,
                    summary=summary,
                    on_tool=on_tool,
                )
                if on_status and etype != "item.started":
                    on_status(f"执行：{itype}")
        elif etype == "turn.completed":
            if isinstance(ev.get("usage"), dict):
                self.usage = ev["usage"]
        elif etype in ("error", "turn.failed"):
            detail = ev.get("error")
            if isinstance(detail, dict):
                detail = detail.get("message")
            self.error = str(ev.get("message") or detail or "codex 执行失败")

    def build_result(self, returncode: int, stderr_text: str) -> TurnResult:
        assembled = "".join(self.chunks).strip()
        if not assembled and self.final_text:
            assembled = self.final_text.strip()
        bounded_tools = normalize_tool_calls(self.tool_calls)
        if self.error:
            return TurnResult(
                status="error",
                content=assembled,
                session_id=self.session_id,
                error=self.error,
                usage=self.usage,
                tool_calls=bounded_tools,
            )
        if returncode != 0 or not assembled:
            err_tail = f"CLI 退出码 {returncode}" if returncode else "CLI 未返回可识别的回复"
            return TurnResult(
                status="error",
                content=assembled,
                session_id=self.session_id,
                error=err_tail,
                usage=self.usage,
                tool_calls=bounded_tools,
            )
        return TurnResult(
            status="done",
            content=assembled,
            session_id=self.session_id,
            usage=self.usage,
            tool_calls=bounded_tools,
        )


async def run_cli_turn(
    *,
    route: RouteSpec,
    prompt: str,
    resume_session_id: str | None,
    workdir: str,
    bins: CliBinaries,
    on_delta: Callable[[str], None] | None = None,
    on_status: Callable[[str], None] | None = None,
    on_tool: Callable[[dict], None] | None = None,
    on_session: Callable[[str], None] | None = None,
    should_cancel: Callable[[], bool] | None = None,
    timeout_sec: float = 600.0,
    base_env: dict[str, str] | None = None,
    run_env: dict[str, str] | None = None,
    attached_files: list[dict] | None = None,
) -> TurnResult:
    if should_cancel and should_cancel():
        return TurnResult(status="canceled", error="用户已停止生成")
    argv, stdin_bytes, env, pre_sid = build_cli_invocation(
        route=route,
        prompt=prompt,
        resume_session_id=resume_session_id,
        bins=bins,
        base_env=base_env,
        attached_files=attached_files,
    )
    if run_env:
        env.update(run_env)  # per child, never mutate the daemon's shared environment
    parser = StreamParser(route.cli, initial_session_id=pre_sid)
    if pre_sid and not resume_session_id and on_session:
        on_session(pre_sid)
    proc = await asyncio.create_subprocess_exec(
        *argv,
        stdin=asyncio.subprocess.PIPE,
        stdout=asyncio.subprocess.PIPE,
        stderr=asyncio.subprocess.DEVNULL,
        cwd=workdir,
        env=env,
        start_new_session=True,
        limit=8 * 1024 * 1024,
    )

    async def write_prompt():
        try:
            proc.stdin.write(stdin_bytes)
            await proc.stdin.drain()
        except (BrokenPipeError, ConnectionResetError):
            pass
        finally:
            proc.stdin.close()

    async def read_events():
        async for line in proc.stdout:
            previous = parser.session_id
            parser.feed_line(
                line.decode("utf-8", "replace"),
                on_delta=on_delta,
                on_status=on_status,
                on_tool=on_tool,
            )
            if on_session and parser.session_id and parser.session_id != previous:
                on_session(parser.session_id)

    # Drain output concurrently with stdin. A CLI can stall before reading the
    # prompt, close stdout early, or leave a child holding the pipes open.
    tasks = [asyncio.create_task(fn()) for fn in (write_prompt, read_events, proc.wait)]
    deadline = time.monotonic() + timeout_sec
    pending = set(tasks)
    try:
        while pending:
            canceled = should_cancel and should_cancel()
            if canceled or time.monotonic() >= deadline:
                return TurnResult(
                    status="canceled" if canceled else "error",
                    content="".join(parser.chunks).strip(),
                    session_id=parser.session_id,
                    error="用户已停止生成" if canceled else f"CLI 执行超时（>{int(timeout_sec)}s）",
                    usage=parser.usage,
                    tool_calls=normalize_tool_calls(parser.tool_calls),
                )
            done, pending = await asyncio.wait(pending, timeout=0.1, return_when=asyncio.FIRST_COMPLETED)
            for task in done:
                task.result()
        return parser.build_result(proc.returncode, "")
    finally:
        if pending or proc.returncode is None:
            try:
                os.killpg(proc.pid, signal.SIGTERM)
                await asyncio.sleep(0.2)
                os.killpg(proc.pid, signal.SIGKILL)
            except ProcessLookupError:
                pass
            for task in pending:
                task.cancel()
            await asyncio.gather(*tasks, return_exceptions=True)
            await proc.wait()
