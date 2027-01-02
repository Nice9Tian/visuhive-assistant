"""AI 对话走 Claude Code CLI / Codex CLI / Antigravity CLI（agy）。

每句话拉起一次 CLI，用会话 id 接着上一轮（claude --resume、codex exec resume、agy --conversation）。
提示词一律走 stdin（Windows 命令行有 32767 字符上限），Claude 的系统提示写进临时文件。
记事本工具通过 MCP 扩展的 stdio 桥提供：Claude 用 --mcp-config + --allowedTools 只放行这些工具，
Codex 用 -c mcp_servers.winauto.* 覆盖配置、只读沙箱、工具自动批准；
agy 的 MCP 登记是全局的（agy mcp add winauto），地址和令牌不写进登记、每次经环境变量带给它，
工具授权写进它的 settings.json（permissions.allow 里 mcp(winauto/<工具>)），无人值守时才不会弹窗被拒。

事件和 API 路线一样交给 on_event：{"type": "text"} / {"type": "tool"} / {"type": "tool_result"}。
"""
from __future__ import annotations

import json
import os
import re
import shutil
import subprocess
import tempfile
import threading
import time
import uuid
from pathlib import Path

from paths import user_file

CREATE_NO_WINDOW = getattr(subprocess, "CREATE_NO_WINDOW", 0x08000000 if os.name == "nt" else 0)
NAMES = {"claude": "Claude Code CLI", "codex": "Codex CLI", "agy": "Antigravity CLI"}
NPM_PACKAGES = {"claude": "@anthropic-ai/claude-code", "codex": "@openai/codex"}
MCP_NAME = "winauto"
# 系统提示不超过这个长度就直接放命令行（各版本都支持 --append-system-prompt），
# 再长才写临时文件走 --append-system-prompt-file，免得撞到 Windows 32767 字符的命令行上限
INLINE_SYSTEM_LIMIT = 8000


class CliError(Exception):
    def __init__(self, message: str, *, session_id: str = ""):
        super().__init__(message)
        self.session_id = str(session_id or "")


def _hidden_process_kwargs() -> dict:
    """Return the Windows process options shared by every CLI launch path.

    ``CREATE_NO_WINDOW`` is the actual console-allocation guard.  ``SW_HIDE`` is
    kept as a second line of defence for executable shims which honour startup
    information but do not behave like a normal console binary.  Keeping this
    in one helper prevents model discovery or login checks from accidentally
    reintroducing the brief black console that the main conversation path had
    already avoided.
    """
    kwargs = {"creationflags": CREATE_NO_WINDOW}
    if os.name == "nt":
        startupinfo = subprocess.STARTUPINFO()
        startupinfo.dwFlags |= subprocess.STARTF_USESHOWWINDOW
        startupinfo.wShowWindow = subprocess.SW_HIDE
        kwargs["startupinfo"] = startupinfo
    return kwargs


def _kill_tree(proc: subprocess.Popen) -> None:
    """结束 CLI 和它拉起的子进程（MCP 桥等）。Windows 用 taskkill /T；别的系统 CLI 自成进程组，整组 SIGKILL。"""
    if os.name == "nt":
        subprocess.run(["taskkill", "/pid", str(proc.pid), "/T", "/F"], capture_output=True,
                       **_hidden_process_kwargs())
        return
    import signal
    try:
        os.killpg(proc.pid, signal.SIGKILL)
    except (ProcessLookupError, PermissionError):
        pass


# ---------------------------------------------------------------- 找到 CLI、拉起进程

def find(name: str) -> Path | None:
    """官方安装位置（~/.local/bin、%LOCALAPPDATA%/<name>/bin）→ PromptCut 装的 → npm 全局 → PATH。Codex 桌面版自带的内部程序不算。"""
    home = Path.home()
    local = Path(os.environ.get("LOCALAPPDATA", home / "AppData" / "Local"))
    appdata = Path(os.environ.get("APPDATA", home / "AppData" / "Roaming"))
    candidates = [home / ".local" / "bin" / f"{name}.exe", local / name / "bin" / f"{name}.exe",
                  local / "promptcut" / "cli" / name / f"{name}.exe"]
    if name in NPM_PACKAGES:
        candidates.append(appdata / "npm" / f"{name}.cmd")
    found = shutil.which(name)
    if found:
        candidates.append(Path(found))
    for path in candidates:
        lowered = str(path).lower()
        if name == "codex" and ("openai\\codex\\bin" in lowered):
            continue
        if path.is_file() and path.suffix.lower() in (".exe", ".cmd", ".bat"):
            return path
    return None


def _command(name: str, exe: Path, args: list[str]) -> list[str]:
    """npm 装的 .cmd 不经过 cmd.exe（引号和中文都容易坏），直接跑包里的入口。

    入口是 js 就交给 node；新版 @anthropic-ai/claude-code 的 bin 直接是原生的 bin/claude.exe，
    必须直接运行（用 node 去跑会报 ERR_UNKNOWN_FILE_EXTENSION ".exe"）。
    """
    if exe.suffix.lower() not in (".cmd", ".bat"):
        return [str(exe), *args]
    package = exe.parent / "node_modules" / Path(*NPM_PACKAGES[name].split("/"))
    try:
        meta = json.loads((package / "package.json").read_text(encoding="utf-8"))
        entry = meta["bin"] if isinstance(meta["bin"], str) else next(iter(meta["bin"].values()))
    except (OSError, ValueError, KeyError, StopIteration):
        raise CliError(f"{NAMES[name]} 是 npm 装的，但找不到它的入口脚本（{package}）")
    entry = package / entry
    if not entry.is_file():
        raise CliError(f"{NAMES[name]} 的入口不存在（{entry}），请重新安装：npm i -g {NPM_PACKAGES[name]}")
    if entry.suffix.lower() in (".exe", ".cmd", ".bat"):
        return [str(entry), *args]
    node = shutil.which("node") or str(exe.parent / "node.exe")
    return [node, str(entry), *args]


_HELP: dict[str, str] = {}


def _help(name: str, exe: Path) -> str:
    """CLI 的 --help 文本，按路径缓存，用来判断这一版支持哪些参数和子命令。"""
    key = str(exe)
    if key not in _HELP:
        try:
            res = subprocess.run(_command(name, exe, ["--help"]), capture_output=True, timeout=30, env=_env(),
                                 **_hidden_process_kwargs())
            _HELP[key] = (res.stdout + res.stderr).decode("utf-8", "replace")
        except (OSError, subprocess.TimeoutExpired, CliError):
            _HELP[key] = ""
    return _HELP[key]


def _supports(name: str, exe: Path, feature: str) -> bool:
    """--help 里列出来的参数（--xxx）或子命令（auth）才算支持；--help 拿不到就当支持，让 CLI 自己报错。"""
    text = _help(name, exe)
    if not text:
        return True
    if feature.startswith("-"):
        return re.search(rf"(^|[\s,]){re.escape(feature)}(?=[\s,]|$)", text, re.M) is not None
    return re.search(rf"^\s*{re.escape(feature)}\b", text, re.M) is not None


def _env() -> dict:
    env = {k: v for k, v in os.environ.items() if k.lower() != "psmodulepath"}
    local_bin = str(Path.home() / ".local" / "bin")
    env["PATH"] = local_bin + os.pathsep + env.get("PATH", "")
    if os.name == "nt":
        # agy 自带的自动更新器（最多每 15 分钟一次）在 Windows 上会给更新进程单开一个控制台，
        # 不管父进程有没有 CREATE_NO_WINDOW 都会在桌面闪一下黑窗口。关掉它，改由 _agy_update_if_due 无窗口地更新。
        env["AGY_CLI_DISABLE_AUTO_UPDATE"] = "true"
    return env


AGY_UPDATE_INTERVAL = 30 * 60
_agy_update_lock = threading.Lock()


def _agy_update_if_due(exe: Path) -> None:
    """距上次尝试超过 30 分钟就在后台线程里无窗口地跑一次 `agy update`（替代被关掉的自带更新器）。

    不等它跑完；失败也算一次尝试，30 分钟后再试。agy 更新时会把旧 exe 改名，正在跑的对话不受影响。"""
    if os.name != "nt":
        return
    stamp = user_file("ai_voice", "agy-update.stamp")
    with _agy_update_lock:
        try:
            if stamp.exists() and time.time() - stamp.stat().st_mtime < AGY_UPDATE_INTERVAL:
                return
            stamp.write_text(time.strftime("%Y-%m-%d %H:%M:%S"), encoding="utf-8")
        except OSError:
            return

    def work():
        try:
            subprocess.run(_command("agy", exe, ["update"]), capture_output=True, timeout=900, env=_env(),
                           **_hidden_process_kwargs())
        except (OSError, subprocess.TimeoutExpired, CliError):
            pass

    threading.Thread(target=work, daemon=True).start()


def _workspace() -> Path:
    return user_file("ai_workspace", "x").parent


STAGED_KEEP_SECONDS = 7 * 24 * 3600


def _stage_images(images) -> list[str]:
    """把附件图片 / Hub 截图复制进工作区的 attachments\\ 再交给 CLI，返回副本路径。

    原文件在 ai_attachments\\、hub_snapshots\\，都在工作区外：agy 无人值守时读工作区外的路径一律被拒，
    被拒一次这一轮就作废。CLI 只碰副本，原文件不会被它改掉。副本按内容哈希命名，同一张图不重复拷；
    超过 7 天的旧副本顺手清掉。"""
    if not images:
        return []
    import hashlib
    import time
    folder = _workspace() / "attachments"
    folder.mkdir(parents=True, exist_ok=True)
    now = time.time()
    for old in folder.iterdir():
        try:
            if old.is_file() and now - old.stat().st_mtime > STAGED_KEEP_SECONDS:
                old.unlink()
        except OSError:
            pass
    staged = []
    for image in images:
        src = Path(image)
        try:
            digest = hashlib.sha1(src.read_bytes()).hexdigest()[:12]
        except OSError as e:
            raise CliError(f"图片「{src.name}」读不出来：{e}")
        dst = folder / f"{digest}__{src.name.split('__', 1)[-1]}"
        if not dst.exists():
            shutil.copyfile(src, dst)
        staged.append(str(dst))
    return staged


def _run(name, args, stdin_text, stop, on_json, timeout=None, exe=None, env_extra=None):
    """拉起 CLI，把 stdin_text 写进去，逐行解析 stdout 的 JSON。返回 (退出码, stderr 末尾)。env_extra 是额外的环境变量。"""
    exe = exe or find(name)
    if exe is None:
        raise CliError(f"没找到 {NAMES[name]}，请先安装并登录（命令行里能运行 {name} 就行）")
    argv = _command(name, exe, args)
    try:
        proc = subprocess.Popen(argv, stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.PIPE,
                                cwd=str(_workspace()), env={**_env(), **(env_extra or {})},
                                # 非 Windows：CLI 自成一个进程组，停止时整组结束（见 _kill_tree）
                                start_new_session=os.name != "nt",
                                **_hidden_process_kwargs())
    except OSError as e:
        raise CliError(f"{NAMES[name]} 启动失败：{e}")
    stderr = []

    def read_stderr():
        for raw in proc.stderr:
            stderr.append(raw.decode("utf-8", "replace"))
            del stderr[:-40]

    def watch():
        # 用户点停止：连同 CLI 拉起的子进程（MCP 桥等）一起结束
        while proc.poll() is None:
            if stop.wait(0.3):
                _kill_tree(proc)
                return

    threading.Thread(target=read_stderr, daemon=True).start()
    threading.Thread(target=watch, daemon=True).start()
    try:
        proc.stdin.write(stdin_text.encode("utf-8"))
        proc.stdin.close()
    except OSError:
        pass
    for raw in proc.stdout:
        line = raw.decode("utf-8", "replace").strip()
        if not line.startswith("{"):
            continue
        try:
            on_json(json.loads(line))
        except ValueError:
            continue
    code = proc.wait(timeout)
    return code, "".join(stderr).strip()[-1500:]


def _tool_name(name: str) -> str:
    prefix = f"mcp__{MCP_NAME}__"
    return name[len(prefix):] if name.startswith(prefix) else name


# ---------------------------------------------------------------- Claude Code CLI

def run_claude(prompt, system, *, model="", session="", tools=None, mcp_server=None, images=(), stop, on_event):
    """跑一轮，返回新的会话 id。tools / mcp_server 为 None 时不给工具（讲述这种一问一答）。

    新旧版 CLI 参数不完全一样，按 --help 探测：没有 --include-partial-messages 就从整条 assistant
    消息里取正文；没有 --strict-mcp-config 就不加；系统提示短的直接内联，长的才写文件。
    """
    exe = find("claude")
    if exe is None:
        raise CliError(f"没找到 {NAMES['claude']}，请先安装并登录（命令行里能运行 claude 就行）")
    tmp = Path(tempfile.gettempdir()) / "winauto"
    tmp.mkdir(exist_ok=True)
    stamp = uuid.uuid4().hex[:10]
    partial = _supports("claude", exe, "--include-partial-messages")
    args = ["-p", "--output-format", "stream-json", "--verbose"]
    if partial:
        args.append("--include-partial-messages")
    cleanup = []
    allowed = []
    if mcp_server and tools:
        config_file = tmp / f"claude-mcp-{stamp}.json"
        config_file.write_text(json.dumps({"mcpServers": {MCP_NAME: {"type": "stdio", **mcp_server}}}, ensure_ascii=False),
                               encoding="utf-8")
        cleanup.append(config_file)
        args += ["--mcp-config", str(config_file)]
        if _supports("claude", exe, "--strict-mcp-config"):
            args.append("--strict-mcp-config")
        allowed += [f"mcp__{MCP_NAME}"] + [f"mcp__{MCP_NAME}__{t['name']}" for t in tools]
    images = _stage_images(images)
    if images:
        # 附件图片：放行只读的 Read 工具去看；图片都已复制到同一个副本目录，把它加进可访问目录
        allowed.append("Read")
        args += ["--add-dir", str(Path(images[0]).parent)]
        prompt += "\n\n附件图片（用 Read 工具看这些路径）：\n" + "\n".join(images)
    if allowed:
        args += ["--allowedTools", *allowed]
    system_args = []
    if system and len(system) > INLINE_SYSTEM_LIMIT:
        # --append-system-prompt-file 是隐藏参数（--help 不列），2.0.x 没有；跑失败会降级成内联再试一次
        system_file = tmp / f"claude-system-{stamp}.md"
        system_file.write_text(system, encoding="utf-8")
        cleanup.append(system_file)
        system_args = ["--append-system-prompt-file", str(system_file)]
    elif system:
        system_args = ["--append-system-prompt", system]
    if session:
        args += ["--resume", session]
    if model:
        args += ["--model", model]

    state = {"session": session, "error": None, "done": False, "names": {}}

    def on_json(ev):
        kind = ev.get("type")
        if kind == "system" and ev.get("subtype") == "init":
            state["session"] = ev.get("session_id") or state["session"]
        elif kind == "stream_event":
            inner = ev.get("event") or {}
            delta = inner.get("delta") or {}
            if inner.get("type") == "content_block_delta" and delta.get("type") == "text_delta":
                on_event({"type": "text", "text": delta.get("text", "")})
        elif kind == "assistant":
            for block in (ev.get("message") or {}).get("content") or []:
                if block.get("type") == "text" and not partial:
                    on_event({"type": "text", "text": block.get("text", "")})
                elif block.get("type") == "tool_use":
                    name = _tool_name(block.get("name", ""))
                    state["names"][block.get("id")] = name
                    on_event({"type": "tool", "name": name, "input": block.get("input") or {}})
        elif kind == "user":
            for block in (ev.get("message") or {}).get("content") or []:
                if block.get("type") == "tool_result":
                    content = block.get("content")
                    text = content if isinstance(content, str) else "".join(
                        c.get("text", "") for c in content or [] if isinstance(c, dict))
                    on_event({"type": "tool_result", "name": state["names"].get(block.get("tool_use_id"), ""),
                              "text": text[:1000], "error": bool(block.get("is_error"))})
        elif kind == "result":
            state["done"] = True
            state["session"] = ev.get("session_id") or state["session"]
            if ev.get("is_error"):
                state["error"] = str(ev.get("result") or (ev.get("error") or {}).get("message") or ev.get("subtype") or "出错了")

    try:
        code, stderr = _run("claude", args + system_args, prompt, stop, on_json, exe=exe)
        if (not state["done"] and not stop.is_set() and system_args[:1] == ["--append-system-prompt-file"]
                and "--append-system-prompt-file" in stderr):
            # 旧版不认识文件参数：改成内联再跑一次
            code, stderr = _run("claude", args + ["--append-system-prompt", system], prompt, stop, on_json, exe=exe)
    finally:
        for f in cleanup:
            try:
                f.unlink()
            except OSError:
                pass
    if stop.is_set():
        return state["session"]
    if state["error"]:
        raise CliError(f"Claude Code：{state['error']}", session_id=state["session"])
    if not state["done"]:
        raise CliError(f"Claude Code 异常退出（退出码 {code}）{'：' + stderr if stderr else ''}", session_id=state["session"])
    return state["session"]


# ---------------------------------------------------------------- Codex CLI

def _toml(value) -> str:
    """-c 覆盖配置用的 TOML 值：字符串、字符串数组、内联表。"""
    if isinstance(value, dict):
        return "{" + ", ".join(f"{k}={json.dumps(v, ensure_ascii=False)}" for k, v in value.items()) + "}"
    return json.dumps(value, ensure_ascii=False)


def run_codex(prompt, system, *, model="", session="", tools=None, mcp_server=None, images=(), stop, on_event):
    """跑一轮，返回 thread id。只读沙箱、不请求批准；记事本工具自动批准。"""
    args = ["exec"]
    if session:
        args += ["resume", session, "--json", "--skip-git-repo-check", "-c", 'sandbox_mode="read-only"']
    else:
        args += ["--json", "--skip-git-repo-check", "-C", str(_workspace()), "-s", "read-only"]
    args += ["-c", 'approval_policy="never"']
    if mcp_server and tools:
        base = f"mcp_servers.{MCP_NAME}"
        args += ["-c", f"{base}.command={_toml(mcp_server['command'])}",
                 "-c", f"{base}.args={_toml(mcp_server['args'])}",
                 "-c", f"{base}.env={_toml(mcp_server['env'])}",
                 "-c", f"{base}.enabled_tools={_toml([t['name'] for t in tools])}",
                 "-c", f'{base}.default_tools_approval_mode="approve"']
    if model:
        args += ["-m", model]
    for image in images:
        args += ["-i", str(image)]
    args.append("-")
    stdin_text = f"<<<系统说明>>>\n{system}\n<<<用户消息>>>\n{prompt}" if system else prompt

    state = {"session": session, "error": None, "done": False, "sent": {}}

    def on_json(ev):
        kind = ev.get("type") or ev.get("event")
        if kind == "thread.started":
            state["session"] = ev.get("thread_id") or state["session"]
        elif kind in ("item.started", "item.updated", "item.completed"):
            item = ev.get("item") or {}
            item_type = item.get("item_type") or item.get("type")
            if item_type == "agent_message":
                text = item.get("text") or item.get("content") or item.get("message") or ""
                if isinstance(text, list):
                    text = "".join(c.get("text", "") for c in text if isinstance(c, dict))
                key = item.get("id") or "message"
                sent = state["sent"].get(key, 0)
                if len(text) > sent:
                    on_event({"type": "text", "text": text[sent:]})
                    state["sent"][key] = len(text)
            elif item_type == "mcp_tool_call":
                name = item.get("tool") or item.get("name") or item.get("tool_name") or ""
                if kind == "item.started":
                    on_event({"type": "tool", "name": name, "input": item.get("arguments") or item.get("input") or {}})
                elif kind == "item.completed":
                    error = item.get("error")
                    result = item.get("result")
                    text = str(error) if error else json.dumps(result, ensure_ascii=False) if result is not None else ""
                    on_event({"type": "tool_result", "name": name, "text": text[:1000],
                              "error": bool(error) or item.get("status") == "failed"})
        elif kind == "turn.completed":
            state["done"] = True
        elif kind == "turn.failed":
            state["done"] = True
            state["error"] = str((ev.get("error") or {}).get("message") or ev.get("message") or "出错了")
        elif kind == "error":
            message = str(ev.get("message") or ev.get("error") or "")
            if not message.startswith("Reconnecting"):
                state["error"] = message

    code, stderr = _run("codex", args, stdin_text, stop, on_json)
    if stop.is_set():
        return state["session"]
    if state["error"] and (not state["done"] or code):
        raise CliError(f"Codex：{state['error']}", session_id=state["session"])
    if not state["done"]:
        raise CliError(f"Codex 异常退出（退出码 {code}）{'：' + stderr if stderr else ''}", session_id=state["session"])
    return state["session"]


# ---------------------------------------------------------------- Antigravity CLI（agy）

AGY_SETTINGS = Path.home() / ".gemini" / "antigravity-cli" / "settings.json"
_agy_registered = False
AGY_ADDENDUM = """
## 关于你自己那套内建工具
你除了 WinAuto 的工具，自己还带着 view_file / list_dir / grep_search / find_by_name / read_url_content / run_command 这些内建工具。
这里是无人值守模式，没人能给你点同意：读写工作区以外的路径、读网页、跑命令一律被自动拒绝，而且被拒一次这一轮就整个作废。
唯一的例外：消息末尾列出的附件图片已经复制进你的工作区，可以用 view_file 看，只看列出来的那几个路径。
除此之外不要用内建工具碰任何路径、网址或命令。记事本、说话、计划任务、桌面和网页快照都有对应的 WinAuto 工具，直接用它们。
"""
AGY_RETRY = """[系统] 你上一步调用的内建工具（{names}）被无人值守模式拒绝了，这一轮还没有给用户任何回复。
不要再用内建工具访问工作区以外的路径、网页或命令，也不要换个写法重试同一个目标。
改用 WinAuto 的工具完成用户的请求；如果 WinAuto 工具也做不到，就直接回复用户，说清楚哪一步做不到、用户可以怎么提供。"""


def _agy_call(exe, args, timeout=20):
    res = subprocess.run(_command("agy", exe, args), capture_output=True, timeout=timeout, env=_env(),
                         **_hidden_process_kwargs())
    return (res.stdout + res.stderr).decode("utf-8", "replace")


def _agy_prepare(exe, tools, mcp_server):
    """把 WinAuto 登记成 agy 的 MCP 服务（只登记命令和脚本，地址和令牌走环境变量），并放行所有工具。

    登记是全局的、一台机器一份；每次启动后台端口和令牌都变，所以不能写死在登记里，
    而是放在拉起 agy 的进程环境变量里，agy 起 MCP 子进程时继承下去。
    授权：settings.json 的 permissions.allow 里每个工具一条 mcp(winauto/<名字>)，缺哪条补哪条，别的规则不动。
    """
    global _agy_registered
    command, script = mcp_server["command"], mcp_server["args"][0]
    if not _agy_registered:
        registered = False
        try:
            for line in _agy_call(exe, ["mcp", "list"]).splitlines():
                parts = line.split()
                if parts and parts[0] == MCP_NAME and command in line and script in line:
                    registered = True
        except (OSError, subprocess.TimeoutExpired, CliError):
            pass
        if not registered:
            try:
                _agy_call(exe, ["mcp", "add", MCP_NAME, command, script])
            except (OSError, subprocess.TimeoutExpired, CliError) as e:
                raise CliError(f"把 WinAuto 登记成 agy 的 MCP 服务失败：{e}")
        _agy_registered = True
    rules = [f"mcp({MCP_NAME}/{t['name']})" for t in tools]
    try:
        data = json.loads(AGY_SETTINGS.read_text(encoding="utf-8")) if AGY_SETTINGS.is_file() else {}
    except ValueError:
        data = {}
    allow = data.setdefault("permissions", {}).setdefault("allow", [])
    missing = [r for r in rules if r not in allow]
    if missing:
        allow.extend(missing)
        AGY_SETTINGS.parent.mkdir(parents=True, exist_ok=True)
        AGY_SETTINGS.write_text(json.dumps(data, ensure_ascii=False, indent=2), encoding="utf-8")


def agy_models(exe=None) -> list[str]:
    """`agy models` 列出来的模型名（第一列）。没登录时它会要求登录、列不出来。"""
    exe = exe or find("agy")
    if exe is None:
        raise CliError("没找到 Antigravity CLI（agy）")
    try:
        text = _agy_call(exe, ["models"], timeout=40)
    except (OSError, subprocess.TimeoutExpired) as e:
        raise CliError(f"agy models 没有返回：{e}")
    names = []
    for line in text.splitlines():
        parts = line.strip().split("\t")
        if parts and re.fullmatch(r"[A-Za-z0-9][\w.-]*", parts[0]) and not line.lower().startswith("fetching"):
            names.append(parts[0])
    return names


def run_agy(prompt, system, *, model="", session="", tools=None, mcp_server=None, images=(), stop, on_event):
    """跑一轮，返回 conversation id。

    提示词走 stdin 的 NDJSON（--input-format stream-json），系统说明和用户消息拼在一起。
    模型名和思考档必须配对：gemini-3.8-flash-low 这种带后缀的名字拆成 --model 基名 + --effort 档位。
    """
    exe = find("agy")
    if exe is None:
        raise CliError(f"没找到 {NAMES['agy']}，请先安装并登录（命令行里能运行 agy 就行）")
    _agy_update_if_due(exe)
    args = ["--input-format", "stream-json", "--output-format", "stream-json", "--add-dir", str(_workspace()),
            "--print-timeout", "20m"]
    m = re.fullmatch(r"(.+)-(low|medium|high)", model or "")
    if m:
        args += ["--model", m.group(1), "--effort", m.group(2)]
    elif model:
        args += ["--model", model]
    env_extra = {}
    if mcp_server and tools:
        _agy_prepare(exe, tools, mcp_server)
        env_extra = dict(mcp_server["env"])
    images = _stage_images(images)
    if images:
        prompt += "\n\n附件图片（已复制进你的工作区，用 view_file 看这些路径）：\n" + "\n".join(images)
    body = f"<<<系统说明>>>\n{system}\n{AGY_ADDENDUM}\n<<<用户消息>>>\n{prompt}" if system else prompt

    state = {"session": session, "error": None, "done": False, "emitted": "", "denied": ""}

    def on_json(ev):
        kind = ev.get("event")
        if kind == "init" and ev.get("conversation_id"):
            state["session"] = ev["conversation_id"]
        elif kind == "step_update" and ev.get("step_update"):
            su = ev["step_update"]
            if su.get("step_type") == "tool":
                name = su.get("tool_name") or ""
                params = (su.get("tool_info") or {}).get("parameters") or {}
                if name == "call_mcp_tool":
                    name = params.get("ToolName") or name
                    params = params.get("Arguments") or params
                if su.get("state") == "ACTIVE":
                    on_event({"type": "tool", "name": name, "input": params if isinstance(params, dict) else {}})
                elif su.get("state") == "DONE":
                    out = (su.get("tool_info") or {}).get("output", "")
                    text = out if isinstance(out, str) else json.dumps(out, ensure_ascii=False)
                    on_event({"type": "tool_result", "name": name, "text": text[:1000], "error": False})
                elif su.get("state") == "ERROR":
                    msg = str(((su.get("tool_info") or {}).get("error") or {}).get("message") or "工具出错")
                    on_event({"type": "tool_result", "name": name, "text": msg[:1000], "error": True})
            else:
                text = su.get("text_delta") or su.get("text") or su.get("delta") or su.get("content") or su.get("message")
                if isinstance(text, str) and text:
                    state["emitted"] += text
                    on_event({"type": "text", "text": text})
        elif kind == "result" and ev.get("result") is not None:
            res = ev["result"]
            state["done"] = True
            state["session"] = res.get("conversation_id") or state["session"]
            if res.get("status") == "ERROR" or res.get("error"):
                err = res.get("error")
                state["error"] = err if isinstance(err, str) else (err or {}).get("message") or "Antigravity 报错但没说原因"
                return
            final = res.get("response") or ""
            denied = res.get("denied_actions") or []
            if denied and not str(final).strip() and not state["emitted"].strip():
                state["denied"] = ", ".join(str(a.get("display_name") or a.get("action") or "") for a in denied)
                return
            if isinstance(final, str) and final.strip() and final.strip() not in state["emitted"]:
                on_event({"type": "text", "text": final})

    def one_round(content):
        state.update(error=None, done=False, denied="")
        round_args = args + (["--conversation", state["session"]] if state["session"] else [])
        stdin_text = json.dumps({"event": "user", "message": {"role": "user", "content": content}},
                                ensure_ascii=False) + "\n"
        return _run("agy", round_args, stdin_text, stop, on_json, exe=exe, env_extra=env_extra)

    code, stderr = one_round(body)
    if state["denied"] and state["session"] and not stop.is_set():
        # 内建工具被拒后 agy 直接收工、一个字没回：在同一个会话里再给它一次机会，让它改用 WinAuto 的工具
        code, stderr = one_round(AGY_RETRY.format(names=state["denied"]))
    if stop.is_set():
        return state["session"]
    if state["denied"]:
        state["error"] = (f"agy 拒绝了它自己的内建工具（{state['denied']}），提醒它改用 WinAuto 的工具后仍然没有回复。"
                          "无人值守下工作区以外的读文件、读网页、跑命令都会被拒")
    if state["error"]:
        raise CliError(f"Antigravity：{state['error']}", session_id=state["session"])
    if not state["done"]:
        raise CliError(f"Antigravity 异常退出（退出码 {code}）{'：' + stderr if stderr else ''}", session_id=state["session"])
    return state["session"]


RUNNERS = {"claude": run_claude, "codex": run_codex, "agy": run_agy}


# ---------------------------------------------------------------- 状态检查（配置对话框用）

def _claude_credentials_present() -> bool:
    """旧版 CLI 的登录判断：环境变量 API key、~/.claude/.credentials.json 的 OAuth、~/.claude.json 的账号。"""
    if os.environ.get("ANTHROPIC_API_KEY"):
        return True
    config_dir = Path(os.environ.get("CLAUDE_CONFIG_DIR") or Path.home() / ".claude")
    try:
        creds = json.loads((config_dir / ".credentials.json").read_text(encoding="utf-8"))
        if (creds.get("claudeAiOauth") or {}).get("accessToken"):
            return True
    except (OSError, ValueError, AttributeError):
        pass
    try:
        conf = json.loads((Path.home() / ".claude.json").read_text(encoding="utf-8"))
        return bool(conf.get("primaryApiKey") or conf.get("oauthAccount"))
    except (OSError, ValueError, AttributeError):
        return False


def status(name: str) -> dict:
    exe = find(name)
    if exe is None:
        return {"found": False, "path": "", "version": "", "loggedIn": False, "detail": f"没找到 {NAMES[name]}"}
    out = {"found": True, "path": str(exe), "version": "", "loggedIn": False, "detail": ""}

    def call(args):
        try:
            res = subprocess.run(_command(name, exe, args), capture_output=True, timeout=20, env=_env(),
                                 **_hidden_process_kwargs())
            return (res.stdout + res.stderr).decode("utf-8", "replace").strip()
        except (OSError, subprocess.TimeoutExpired, CliError) as e:
            return f"__error__ {e}"

    version = call(["--version"])
    out["version"] = version.splitlines()[0] if version else ""
    if name == "claude" and not _supports(name, exe, "auth"):
        # 旧版没有 auth 子命令（会把 "auth status" 当成提示词发给模型），改看凭据文件
        out["loggedIn"] = _claude_credentials_present()
        out["detail"] = "已登录（旧版 CLI，按凭据文件判断）" if out["loggedIn"] else "没有登录，请在命令行运行 claude 登录"
    elif name == "claude":
        text = call(["auth", "status"])
        try:
            info = json.loads(text[text.index("{"): text.rindex("}") + 1])
            out["loggedIn"] = bool(info.get("loggedIn"))
            out["detail"] = f"已登录（{info.get('authMethod', '')}）" if out["loggedIn"] else "没有登录，请在命令行运行 claude 登录"
        except ValueError:
            out["detail"] = text[:200]
    elif name == "agy":
        # agy 没有 login status 命令：能列出模型就是登录了
        try:
            models = agy_models(exe)
        except CliError as e:
            models = []
            out["detail"] = str(e)[:200]
        out["loggedIn"] = bool(models)
        out["detail"] = f"已登录，{len(models)} 个模型" if models else (out["detail"] or "没有登录，请在命令行运行 agy 登录一次")
    else:
        text = call(["login", "status"])
        out["loggedIn"] = "logged in" in text.lower() and "not logged in" not in text.lower()
        out["detail"] = text.splitlines()[0][:200] if out["loggedIn"] and text else "没有登录，请在命令行运行 codex login"
    return out
