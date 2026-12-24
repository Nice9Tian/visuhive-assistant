"""Video Toolkits：无损分段切割（切割逻辑在本文件夹的 video_toolkits.py）。

也注册成组件 VideoToolkit（be_read / probe / cut / stop）：MCP 直接给视频路径，不弹选文件框。"""
from __future__ import annotations

import threading
from collections import deque
from pathlib import Path

import events
import extensions
import native
import video_toolkits as vt
from registry import UserError, notify, on_shutdown, set_state

_job = {"thread": None, "stop": False, "out_dir": ""}
_recent_log = deque(maxlen=20)   # 最近的进度文字，be_read 用
set_state(video_running=False)


def _log(text):
    _recent_log.append(text)
    events.emit("video_log", text)


def _running():
    return _job["thread"] is not None and _job["thread"].is_alive()


def video_info():
    return {"ffmpeg": bool(vt.find_ffmpeg())}


def video_pick_file():
    """选视频并读时长。取消返回 None。"""
    patterns = ";".join(f"*.{ext}" for ext in vt.VIDEO_EXTENSIONS)
    path = native.pick_file("选择视频文件", filters=[("视频文件", patterns), ("所有文件", "*.*")])
    if not path:
        return None
    return _probe(path)


def _probe(path):
    src = Path(path)
    info = {
        "path": path,
        "name": src.name,
        "default_out": str(src.parent / f"{src.stem}_segments"),
        "duration": None,
        "duration_text": None,
        "error": None,
    }
    ffmpeg = vt.find_ffmpeg()
    if not ffmpeg:
        info["duration_text"] = "无法读取（缺少 ffmpeg）"
        return info
    try:
        duration = vt.get_duration_seconds(ffmpeg, src)
        info.update(duration=duration, duration_text=vt.format_hms(duration))
    except Exception as e:
        info.update(duration_text="读取失败", error=str(e))
    return info


def video_plan(duration=None, segment="", overlap=""):
    """参数或文件变化时预览会切成几段。"""
    if duration is None:
        return ""
    try:
        plan = vt.plan_segments(float(duration), vt.parse_minutes(segment), vt.parse_minutes(overlap))
    except (ValueError, RuntimeError) as e:
        return f"参数无效: {e}"
    last_start, last_len = plan[-1]
    return (f"预计切成 {len(plan)} 段；最后一段 {vt.format_hms(last_start)} → "
            f"{vt.format_hms(last_start + last_len)}")


def video_pick_folder():
    return native.pick_folder("选择输出目录")


def video_start(src="", out_dir="", segment="", overlap="", duration=None):
    """开始切割，返回实际使用的输出目录。进度经 video_log 事件推送。"""
    src = (src or "").strip()
    if not src:
        raise UserError("请先导入视频")
    if _running():
        raise UserError("正在切割中")
    try:
        seg = vt.parse_minutes(segment)
    except ValueError as e:
        raise UserError(f"分段时长无效：{e}")
    try:
        ov = vt.parse_minutes(overlap)
    except ValueError as e:
        raise UserError(f"重叠时间无效：{e}")
    try:
        # 提前校验参数关系（重叠 >= 分段之类）
        vt.plan_segments(float(duration) if duration else 1.0, seg, ov)
    except ValueError as e:
        raise UserError(f"参数无效：{e}")
    out_dir = (out_dir or "").strip() or str(Path(src).parent / f"{Path(src).stem}_segments")
    _job["out_dir"] = out_dir

    def run():
        try:
            outputs = vt.cut_video(src, out_dir, seg, ov, progress=_log, stop_checker=lambda: _job["stop"])
            _log(f"完成：{len(outputs)} 个文件已保存到 {out_dir}")
            events.emit("video_done", {"out_dir": out_dir})
        except Exception as e:
            _log(f"失败: {e}")
            notify(str(e), title="切割失败", level="error")
        finally:
            set_state(video_running=False)

    _job["stop"] = False
    _log("开始切割…")
    set_state(video_running=True)
    _job["thread"] = threading.Thread(target=run, daemon=True, name="video-cut")
    _job["thread"].start()
    return out_dir


def video_stop():
    if _running():
        _job["stop"] = True
        _log("正在停止（当前段切完后停止）…")


@on_shutdown
def stop_video():
    _job["stop"] = True


def _register_tools():
    try:
        mcp = extensions.module("mcp")
    except UserError:   # 单独 import 本文件测试时没有 MCP
        return

    @mcp.tool("video_status", "读取 Video Toolkits 的状态：有没有 ffmpeg、是否正在切割、输出目录、最近的进度文字",
              access="read", component="VideoToolkit", method="be_read")
    def tool_status():
        return {"ffmpeg": bool(vt.find_ffmpeg()), "running": _running(), "outDir": _job["out_dir"],
                "log": list(_recent_log)}

    @mcp.tool("video_probe", "读取一个视频文件的时长，并按分段时长和重叠时间预估会切成几段",
              {"path": {"type": "string", "description": "视频文件完整路径"},
               "segment": {"type": "string", "description": "每段分钟数（可小数，如 2.5）；不写就只读时长"},
               "overlap": {"type": "string", "description": "相邻两段重叠的分钟数，0 = 不重叠"}},
              ["path"], access="read", component="VideoToolkit", method="probe", describe="读取视频「{path}」的时长")
    def tool_probe(path, segment="", overlap="0"):
        path = str(path).strip()
        if not Path(path).is_file():
            raise UserError(f"找不到视频文件：{path}")
        info = _probe(path)
        if segment and info["duration"] is not None:
            info["plan"] = video_plan(info["duration"], str(segment), str(overlap))   # 模型可能传数字
        return info

    @mcp.tool("video_cut", "把视频无损切成若干段（和 Video Toolkits 里点「开始」一样），在后台进行；"
              "进度和结果用 video_status 看",
              {"src": {"type": "string", "description": "视频文件完整路径"},
               "segment": {"type": "string", "description": "每段分钟数（可小数，如 2.5）"},
               "overlap": {"type": "string", "description": "相邻两段重叠的分钟数，0 = 不重叠；不写为 0"},
               "out_dir": {"type": "string", "description": "输出目录；不写就在视频旁边新建「文件名_segments」"}},
              ["src", "segment"], access="use",
              component="VideoToolkit", method="cut", describe="把「{src}」按 {segment} 分钟一段切开")
    def tool_cut(src, segment, overlap="0", out_dir=""):
        src = str(src).strip()
        if not Path(src).is_file():
            raise UserError(f"找不到视频文件：{src}")
        duration = _probe(src)["duration"]
        out = video_start(src=src, out_dir=str(out_dir or ""), segment=str(segment), overlap=str(overlap),
                          duration=duration)
        return f"已开始切割，输出到 {out}"

    @mcp.tool("video_stop", "停止正在进行的切割（当前段切完后停止）", access="use",
              component="VideoToolkit", method="stop", describe="停止视频切割")
    def tool_stop():
        if not _running():
            return "没有正在进行的切割"
        video_stop()
        return "正在停止（当前段切完后停止）"


_register_tools()
