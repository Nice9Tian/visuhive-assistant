"""录音机：录音列表、分块存盘、转码、修剪成新录音、改名、删除单条、复制路径。

录音本身在界面里用 MediaRecorder 做（ui.js），每秒一块经 POST /recorder/chunk 追加到
recordings/.parts/<id>.webm；停止时 recorder_finish 用 ffmpeg 转成 recordings/<id>.m4a。
界面重载、程序退出或崩溃时留在 .parts/ 的分块，由 recorder_recover（新页面 init 时调）和
启动钩子照样转换，标「未完成」。

删除录音只有一条路径：recorder_delete（用户点某一条的「删除」并确认）。修剪失败时删掉自己
刚生成的半成品，分块转换成功后删掉分块；除此之外不删任何文件。
"""
from __future__ import annotations

import json
import os
import re
import secrets
import shutil
import subprocess
import threading
import time
from datetime import datetime
from http import HTTPStatus
from pathlib import Path

import extensions
from paths import user_data_dir
from registry import UserError, on_startup, route, set_state

ID_RE = re.compile(r"^[0-9]{8}-[0-9]{6}-[a-z0-9]{4}$")
NAME_MAX = 60
MIN_CLIP = 0.1
CHUNK_MAX = 8 * 1024 * 1024
BITRATE = "128k"
CLIP_SUFFIX = "（剪辑）"

# 界面拿这个令牌调 /recorder/* 两个接口。令牌只能经 /api/call（校验页面 Cookie）拿到，
# 所以只有带页面 Cookie 的主界面能用；外部程序和别的网页拿不到。
TOKEN = secrets.token_urlsafe(24)

_lock = threading.RLock()
_active = None          # 正在录的 id（页面 recorder_begin 之后、recorder_finish 之前）
_finalize_lock = threading.Lock()  # 转码一条一条来，finish 和 recover 不会同时转同一条


# ---------------------------------------------------------------- 路径与索引

def recordings_dir() -> Path:
    d = user_data_dir() / "recordings"
    d.mkdir(parents=True, exist_ok=True)
    return d


def parts_dir() -> Path:
    d = recordings_dir() / ".parts"
    d.mkdir(parents=True, exist_ok=True)
    return d


def _check_id(rid) -> str:
    rid = str(rid or "")
    if not ID_RE.fullmatch(rid):
        raise UserError("录音 id 不对")
    return rid


def audio_path(rid) -> Path:
    return recordings_dir() / f"{_check_id(rid)}.m4a"


def _part_path(rid) -> Path:
    return parts_dir() / f"{_check_id(rid)}.webm"


def _index_path() -> Path:
    return recordings_dir() / "index.json"


def _new_id(now=None) -> str:
    now = now or datetime.now()
    alphabet = "abcdefghijklmnopqrstuvwxyz0123456789"
    while True:
        rid = now.strftime("%Y%m%d-%H%M%S-") + "".join(secrets.choice(alphabet) for _ in range(4))
        if not (recordings_dir() / f"{rid}.m4a").exists() and not (parts_dir() / f"{rid}.webm").exists():
            return rid


def _created_of(rid) -> datetime:
    """id 里的时间。形状对、日期不存在的外来文件名（如 20261399-…）退回现在，不让一个怪文件弄坏整个索引。"""
    try:
        return datetime.strptime(rid[:15], "%Y%m%d-%H%M%S")
    except ValueError:
        return datetime.now().replace(microsecond=0)


def default_name(created: datetime) -> str:
    return f"{created.month}月{created.day}日 {created:%H:%M}"


def _write_index(items):
    target = _index_path()
    temporary = target.with_name("index.json.tmp")
    temporary.write_text(json.dumps(items, ensure_ascii=False, indent=2), encoding="utf-8")
    os.replace(temporary, target)


def _valid_item(item) -> bool:
    return (isinstance(item, dict) and isinstance(item.get("id"), str) and ID_RE.fullmatch(item["id"])
            and isinstance(item.get("name"), str))


def _read_index(writing=()):
    """读索引；坏了就扫 *.m4a 重建。没进索引的 m4a 补回去（只补，不删）。

    writing：调用方刚落盘、马上自己写索引项的 id，不用在这里补（也免得在锁里用 ffmpeg 读一遍时长）。"""
    path = _index_path()
    items = None
    if path.exists():
        try:
            raw = json.loads(path.read_text(encoding="utf-8"))
            if isinstance(raw, list):
                items = [i for i in raw if _valid_item(i)]
        except (OSError, ValueError):
            items = None
    changed = items is None
    items = items or []
    known = {i["id"] for i in items}
    for file in sorted(recordings_dir().glob("*.m4a")):
        rid = file.stem
        if rid in known or rid in writing or not ID_RE.fullmatch(rid):
            continue
        created = _created_of(rid)
        items.append({"id": rid, "name": default_name(created), "created": created.isoformat(timespec="seconds"),
                      "duration": probe_duration(file), "unfinished": False, "source": None})
        changed = True
    if changed:
        _write_index(items)
    return items


# ---------------------------------------------------------------- ffmpeg

def find_ffmpeg():
    """找法同 extension/video/video_toolkits.py：先 imageio-ffmpeg 自带的，再系统 PATH。"""
    try:
        import imageio_ffmpeg
        exe = imageio_ffmpeg.get_ffmpeg_exe()
        if exe and Path(exe).exists():
            return exe
    except Exception:
        pass
    return shutil.which("ffmpeg")


def _ffmpeg(args, timeout=600):
    exe = find_ffmpeg()
    if not exe:
        raise UserError("找不到 ffmpeg（imageio-ffmpeg），没法保存录音")
    flags = getattr(subprocess, "CREATE_NO_WINDOW", 0)
    return subprocess.run([exe, "-hide_banner", "-nostdin", *args], capture_output=True, timeout=timeout,
                          creationflags=flags)


_DURATION_RE = re.compile(rb"Duration:\s*(\d+):(\d+):(\d+(?:\.\d+)?)")
_TIME_RE = re.compile(rb"time=\s*(\d+):(\d+):(\d+(?:\.\d+)?)")


def probe_duration(file) -> float:
    """读时长（秒，保留 0.1）。读不出返回 0。"""
    try:
        result = _ffmpeg(["-i", str(file), "-f", "null", "-"], timeout=120)
    except (UserError, OSError, subprocess.SubprocessError):
        return 0.0
    # 解码到底的最后一个 time= 最准（MediaRecorder 的 webm 没写时长）；没有就退回 Duration
    times = _TIME_RE.findall(result.stderr)
    match = times[-1] if times else None
    if match is None:
        found = _DURATION_RE.search(result.stderr)
        match = found.groups() if found else None
    if not match:
        return 0.0
    h, m, s = match
    return round(int(h) * 3600 + int(m) * 60 + float(s), 1)


def _transcode(src: Path, dst: Path, start=None, end=None):
    """转成 AAC m4a。失败时删掉自己生成的半成品 dst，抛 UserError。"""
    args = ["-y", "-i", str(src)]
    if start is not None:
        args += ["-ss", f"{start:.1f}", "-to", f"{end:.1f}"]
    args += ["-vn", "-c:a", "aac", "-b:a", BITRATE, "-movflags", "+faststart", str(dst)]
    tmp = dst.with_name(dst.stem + ".tmp.m4a")
    args[-1] = str(tmp)
    try:
        result = _ffmpeg(args)
        if result.returncode != 0 or not tmp.exists() or tmp.stat().st_size == 0:
            tail = result.stderr.decode("utf-8", "replace").strip().splitlines()[-1:] or [""]
            raise UserError(f"ffmpeg 转码失败：{tail[0]}")
        os.replace(tmp, dst)
    except (OSError, subprocess.SubprocessError) as e:
        raise UserError(f"ffmpeg 转码失败：{e}") from None
    finally:
        if tmp.exists():
            tmp.unlink()   # 只删自己刚生成的半成品


# ---------------------------------------------------------------- 对外：列表项

def _public(item) -> dict:
    path = recordings_dir() / f"{item['id']}.m4a"
    return {"id": item["id"], "name": item["name"], "created": item.get("created"),
            "duration": float(item.get("duration") or 0), "unfinished": bool(item.get("unfinished")),
            "source": item.get("source"), "path": str(path.resolve())}


def recorder_list():
    """全部录音，最新的在前（按创建时间，同一秒按写入顺序）。"""
    with _lock:
        items = _read_index()
        present = [i for i in items if (recordings_dir() / f"{i['id']}.m4a").exists()]
    order = {i["id"]: n for n, i in enumerate(present)}
    present.sort(key=lambda i: (i.get("created") or "", order[i["id"]]), reverse=True)
    return [_public(i) for i in present]


def _find(items, rid):
    for item in items:
        if item["id"] == rid:
            return item
    return None


# ---------------------------------------------------------------- 录音：开始 / 分块 / 结束

def recorder_token():
    return TOKEN


def recorder_begin():
    """开始一条录音：发 id、建空分块文件、按钮亮「正在录音」。同一时间只录一条。"""
    global _active
    with _lock:
        if _active is not None:
            raise UserError("已经在录音了")
        rid = _new_id()
        _part_path(rid).write_bytes(b"")
        _active = rid
    set_state(recorder_recording=True)
    return {"id": rid, "name": default_name(_created_of(rid))}


def append_chunk(rid, offset, data: bytes):
    """追加一块。offset 是页面认为文件已有的字节数；对不上就返回当前大小让页面补发（重发不会写两遍）。"""
    rid = _check_id(rid)
    with _lock:
        part = _part_path(rid)
        if rid != _active or not part.exists():
            raise UserError("这条录音不在录")
        size = part.stat().st_size
        if offset != size:
            return False, size
        with part.open("ab") as f:
            f.write(data)
            f.flush()
            os.fsync(f.fileno())
        return True, size + len(data)


def _finalize(rid, unfinished) -> dict | None:
    """把一条分块转成 m4a、加索引、删分块。分块为空直接丢掉；转码失败保留分块（下次启动再试）。"""
    part = _part_path(rid)
    with _finalize_lock:
        if not part.exists():
            return None
        if part.stat().st_size == 0:
            part.unlink()          # 一个字节都没录到，没有可保留的东西
            return None
        dst = recordings_dir() / f"{rid}.m4a"
        _transcode(part, dst)
        created = _created_of(rid)
        item = {"id": rid, "name": default_name(created), "created": created.isoformat(timespec="seconds"),
                "duration": probe_duration(dst), "unfinished": bool(unfinished), "source": None}
        with _lock:
            items = _read_index(writing={rid})
            old = _find(items, rid)
            if old is None:
                items.append(item)
            else:
                old.update(duration=item["duration"], unfinished=item["unfinished"])
                item = old
            _write_index(items)
        part.unlink()              # 已经转成 m4a 并进了索引
        return _public(item)


def recorder_finish(id, unfinished=False):
    """停止：转码成 m4a，返回这条录音。"""
    global _active
    rid = _check_id(id)
    with _lock:
        if rid == _active:
            _active = None
    set_state(recorder_recording=_active is not None)
    item = _finalize(rid, unfinished)
    if item is None:
        if audio_path(rid).exists():
            return next((i for i in recorder_list() if i["id"] == rid), None)
        raise UserError("没有录到声音")
    return item


def recorder_recover():
    """页面刚加载：它手上没有正在录的录音，留在 .parts/ 里的都是上一个页面（或上次运行）没收尾的，转成「未完成」。"""
    global _active
    with _lock:
        _active = None
        rids = [p.stem for p in parts_dir().glob("*.webm") if ID_RE.fullmatch(p.stem)]
    set_state(recorder_recording=False)
    return _recover(rids)


def _recover(rids):
    recovered = []
    for rid in sorted(rids):
        with _lock:
            if rid == _active:
                continue           # 正在录的那条不碰
        try:
            item = _finalize(rid, unfinished=True)
        except Exception as e:  # noqa: BLE001  一条坏了不影响别的；分块保留，下次再试
            print(f"[recorder] 收尾 {rid} 失败，分块保留：{e}")
            continue
        if item:
            recovered.append(item)
    return recovered


# 模块加载时就在的分块才是上次运行留下的。启动钩子在后台线程里、排在别的扩展的钩子后面跑，
# 那时页面可能已经开始了新的录音：只收这些旧分块，不动 _active，免得把正在录的那条当成未完成收掉。
_LEFTOVER_AT_LOAD = [p.stem for p in (user_data_dir() / "recordings" / ".parts").glob("*.webm") if ID_RE.fullmatch(p.stem)]


@on_startup
def _recover_on_startup():
    _recover(_LEFTOVER_AT_LOAD)


# ---------------------------------------------------------------- 改名 / 修剪 / 删除 / 引用

def recorder_rename(id, name):
    rid = _check_id(id)
    name = str(name or "").strip()
    if not 1 <= len(name) <= NAME_MAX:
        raise UserError(f"名称要 1–{NAME_MAX} 个字")
    with _lock:
        items = _read_index()
        item = _find(items, rid)
        if item is None:
            raise UserError("找不到这条录音")
        item["name"] = name
        _write_index(items)
        return _public(item)


def recorder_trim(id, start, end):
    """把 [start, end] 这一段存成一条新录音「原名称（剪辑）」，原录音不动。"""
    rid = _check_id(id)
    try:
        start = round(float(start), 1)
        end = round(float(end), 1)
    except (TypeError, ValueError):
        raise UserError("起止时间不对") from None
    with _lock:
        if rid == _active:
            raise UserError("正在录的录音不能修剪")
        item = _find(_read_index(), rid)
        src = audio_path(rid)
        if item is None or not src.exists():
            raise UserError("找不到这条录音")
        duration = float(item.get("duration") or 0)
    if not (0 <= start < end <= duration + 0.05) or end - start < MIN_CLIP - 1e-9:
        raise UserError(f"修剪范围不对：要 0 ≤ 起点 < 终点 ≤ {duration:.1f} 秒，且至少 {MIN_CLIP} 秒")
    end = min(end, duration)
    new_id = _new_id()
    dst = recordings_dir() / f"{new_id}.m4a"
    try:
        _transcode(src, dst, start, end)
        clip_duration = probe_duration(dst) or round(end - start, 1)
    except UserError:
        if dst.exists():
            dst.unlink()           # 修剪失败的半成品
        raise
    created = datetime.now()
    name = (item["name"] + CLIP_SUFFIX)[:NAME_MAX + len(CLIP_SUFFIX)]
    clip = {"id": new_id, "name": name, "created": created.isoformat(timespec="seconds"),
            "duration": clip_duration, "unfinished": False, "source": rid}
    with _lock:
        # 新文件落盘后、写索引前，读索引的补录可能已经按默认名把它加进去了：用剪辑这条替换
        items = [i for i in _read_index(writing={new_id}) if i["id"] != new_id]
        items.append(clip)
        _write_index(items)
    return _public(clip)


def recorder_delete(id):
    """删除用户点的这一条：文件和索引项。只有这里删录音。"""
    rid = _check_id(id)
    with _lock:
        if rid == _active:
            raise UserError("正在录的录音不能删除")
        items = _read_index()
        item = _find(items, rid)
        path = audio_path(rid)
        if item is None and not path.exists():
            raise UserError("找不到这条录音")
        if path.exists():
            path.unlink()
        items = [i for i in items if i["id"] != rid]
        _write_index(items)
    return {"id": rid}


def recorder_copy_path(id):
    """剪贴板里只放这条录音的绝对路径（一行，无换行）。"""
    rid = _check_id(id)
    path = audio_path(rid)
    if not path.exists():
        raise UserError("找不到这条录音的文件")
    import native
    native.set_clipboard(str(path.resolve()))
    return "已复制路径"


# ---------------------------------------------------------------- HTTP：分块上传、取文件

def _token_ok(headers) -> bool:
    return secrets.compare_digest(str(headers.get("X-Recorder-Token") or ""), TOKEN)


def _reply(status, payload):
    return status, json.dumps(payload, ensure_ascii=False).encode(), "application/json; charset=utf-8"


@route("/recorder/chunk")
def http_chunk(headers, body: bytes):
    if not _token_ok(headers):
        return HTTPStatus.UNAUTHORIZED, b"unauthorized", "text/plain"
    if len(body) > CHUNK_MAX:
        return _reply(HTTPStatus.REQUEST_ENTITY_TOO_LARGE, {"error": "分块太大"})
    try:
        offset = int(headers.get("X-Recorder-Offset") or "")
        ok, size = append_chunk(headers.get("X-Recorder-Id"), offset, body)
    except ValueError:
        return _reply(HTTPStatus.BAD_REQUEST, {"error": "偏移量不对"})
    except UserError as e:
        return _reply(HTTPStatus.BAD_REQUEST, {"error": str(e)})
    return _reply(HTTPStatus.OK if ok else HTTPStatus.CONFLICT, {"size": size})


@route("/recorder/file")
def http_file(headers, body: bytes):
    if not _token_ok(headers):
        return HTTPStatus.UNAUTHORIZED, b"unauthorized", "text/plain"
    try:
        rid = _check_id((json.loads(body or b"{}") or {}).get("id"))
    except (ValueError, AttributeError, UserError):
        return _reply(HTTPStatus.BAD_REQUEST, {"error": "录音 id 不对"})
    path = recordings_dir() / f"{rid}.m4a"
    if not path.is_file():
        return _reply(HTTPStatus.NOT_FOUND, {"error": "找不到这条录音"})
    return HTTPStatus.OK, path.read_bytes(), "audio/mp4"


# ---------------------------------------------------------------- MCP：只读列表

def register_tools():
    mcp = extensions.module("mcp")

    @mcp.tool("recorder_list", "列出录音机里的所有录音（最新的在前）：名称、时长（秒）、创建时间、m4a 文件的绝对路径、"
              "是否未完成（录音中途界面重载或程序退出留下的）。只读，Agent 不能录音、改名、修剪或删除。",
              access="read", targets=["group:工具"], component="Recorder", method="be_read")
    def tool_list():
        return [{"name": i["name"], "duration": i["duration"], "created": i["created"], "path": i["path"],
                 "unfinished": i["unfinished"]} for i in recorder_list()]


set_state(recorder_recording=False)
try:
    register_tools()
except Exception as e:  # 单独加载测试时没有 mcp 扩展
    print(f"[recorder] 没有注册 MCP 工具：{e}")
