# video_toolkits.py
# 视频工具箱：按指定分钟数无损分段切割视频，支持段间重叠回退。
#
# 「无损」= ffmpeg 流复制（-c copy），不重新编码，秒级完成、画质零损失。
# 代价是切点只能落在关键帧上：每段的实际起点可能比指定时间早零点几秒
# 到几秒（取决于源视频关键帧间隔），这是所有无损切割工具共同的特性。
#
# ffmpeg 二进制来自 pip 包 imageio-ffmpeg（随依赖自动安装，用户不用手装）；
# 找不到时退回系统 PATH 里的 ffmpeg。
#
# 本文件只有纯逻辑，界面在 web/，命令在 backend/features/video.py。

import math
import os
import re
import shutil
import subprocess
from pathlib import Path

_CREATE_NO_WINDOW = 0x08000000 if os.name == "nt" else 0   # 无控制台运行时不闪黑窗

VIDEO_EXTENSIONS = ("mp4", "mkv", "mov", "avi", "flv", "ts", "m4v", "webm", "wmv")

_FULLWIDTH_TABLE = str.maketrans("０１２３４５６７８９．", "0123456789.")


def find_ffmpeg():
    """优先用 imageio-ffmpeg 自带的二进制，其次系统 PATH。找不到返回 None。"""
    try:
        import imageio_ffmpeg
        exe = imageio_ffmpeg.get_ffmpeg_exe()
        if exe and Path(exe).exists():
            return exe
    except Exception:
        pass
    return shutil.which("ffmpeg")


def parse_minutes(text):
    """
    编辑框文本 -> 分钟数（float）。

    容忍用户的各种输入习惯：1.5、1，5（中文逗号）、1,5、全角数字、首尾空格。
    无法解析时抛 ValueError，由调用方提示。
    """
    s = (text or "").strip().translate(_FULLWIDTH_TABLE)
    s = s.replace("，", ".").replace(",", ".")
    if not s:
        raise ValueError("没有输入数字")
    try:
        value = float(s)
    except ValueError:
        raise ValueError(f"「{text}」不是有效的数字")
    if not math.isfinite(value):
        raise ValueError(f"「{text}」不是有效的数字")
    return value


def plan_segments(duration_s, segment_min, overlap_min):
    """
    计算切割方案，返回 [(起点秒, 长度秒), ...]。

    每段长 segment_min 分钟；下一段从上一段切点回退 overlap_min 分钟开始，
    即起点步进 = segment - overlap。最后一段到视频结尾为止。
    """
    if segment_min <= 0:
        raise ValueError("分段时长必须大于 0")
    if overlap_min < 0:
        raise ValueError("重叠时间不能为负数")
    if overlap_min >= segment_min:
        raise ValueError("重叠时间必须小于分段时长，否则切点永远不会前进")
    if duration_s <= 0:
        raise ValueError("视频时长为 0")

    seg = segment_min * 60.0
    step = (segment_min - overlap_min) * 60.0
    plan = []
    start = 0.0
    while start < duration_s - 1e-6:
        length = min(seg, duration_s - start)
        plan.append((start, length))
        if start + seg >= duration_s:   # 这一段已经覆盖到结尾
            break
        start += step
    return plan


def get_duration_seconds(ffmpeg, path):
    """用 ffmpeg -i 读时长（imageio-ffmpeg 不带 ffprobe）。"""
    res = subprocess.run([ffmpeg, "-hide_banner", "-i", str(path)],
                         capture_output=True, text=True, encoding="utf-8",
                         errors="replace", creationflags=_CREATE_NO_WINDOW)
    m = re.search(r"Duration:\s*(\d+):(\d+):(\d+(?:\.\d+)?)", res.stderr)
    if not m:
        raise RuntimeError("无法读取视频时长（文件损坏或格式不支持）")
    h, mi, s = m.groups()
    return int(h) * 3600 + int(mi) * 60 + float(s)


def format_hms(seconds):
    seconds = max(0.0, float(seconds))
    h, rem = divmod(int(seconds), 3600)
    m, s = divmod(rem, 60)
    frac = seconds - int(seconds)
    return f"{h:02d}:{m:02d}:{s + frac:04.1f}" if h else f"{m:02d}:{s + frac:04.1f}"


def cut_segment(ffmpeg, src, dst, start_s, length_s):
    """无损截取一段。-ss 放在 -i 前面：按关键帧快速定位，流复制不重编码。"""
    cmd = [ffmpeg, "-hide_banner", "-loglevel", "error", "-y",
           "-ss", f"{start_s:.3f}", "-i", str(src),
           "-t", f"{length_s:.3f}",
           "-map", "0:v?", "-map", "0:a?",     # 保留全部视频/音频轨，丢掉字幕等易出错的流
           "-c", "copy", "-avoid_negative_ts", "make_zero",
           str(dst)]
    res = subprocess.run(cmd, capture_output=True, text=True, encoding="utf-8",
                         errors="replace", creationflags=_CREATE_NO_WINDOW)
    if res.returncode != 0 or not Path(dst).exists():
        raise RuntimeError((res.stderr or "").strip()[-600:] or f"ffmpeg 退出码 {res.returncode}")


def cut_video(src, out_dir, segment_min, overlap_min, progress=None, stop_checker=None):
    """
    整体流程：读时长 -> 规划 -> 逐段切割。返回生成的文件列表。

    progress(str)        每一步的文字进度
    stop_checker()->bool 返回 True 时在当前段结束后停止
    """
    src = Path(src)
    out_dir = Path(out_dir)
    ffmpeg = find_ffmpeg()
    if not ffmpeg:
        raise RuntimeError("找不到 ffmpeg。请运行: pip install imageio-ffmpeg")
    if not src.is_file():
        raise RuntimeError(f"视频文件不存在: {src}")

    log = progress or (lambda _msg: None)
    duration = get_duration_seconds(ffmpeg, src)
    plan = plan_segments(duration, segment_min, overlap_min)
    log(f"视频时长 {format_hms(duration)}，每段 {segment_min:g} 分钟，"
        f"重叠 {overlap_min:g} 分钟 → 共 {len(plan)} 段")

    out_dir.mkdir(parents=True, exist_ok=True)
    outputs = []
    for i, (start, length) in enumerate(plan, 1):
        if stop_checker and stop_checker():
            log(f"已停止（完成 {len(outputs)}/{len(plan)} 段）")
            break
        dst = out_dir / f"{src.stem}_part{i:02d}{src.suffix}"
        log(f"[{i}/{len(plan)}] {format_hms(start)} → {format_hms(start + length)}  {dst.name}")
        cut_segment(ffmpeg, src, dst, start, length)
        outputs.append(dst)
    return outputs
