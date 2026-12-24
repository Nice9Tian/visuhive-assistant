"""桌面壁纸：给透明窗口里的磨砂控件用。

窗口是透明的，CSS 的 backdrop-filter 采样不到窗口外面的桌面，所以磨砂控件底下要自己铺一层
和桌面对齐的壁纸再模糊。这里负责告诉页面壁纸是哪张图、Windows 用哪种方式铺的；
窗口在屏幕上的位置由壳推给页面，两者一起算出对齐。

壁纸换了会推送 wallpaper 事件，页面据此刷新。

虚拟桌面（Ubuntu 开发机，或 Windows 上调试时）：设了 WINAUTO_VIRTUAL_DESKTOP=<宽>x<高> 或
WINAUTO_VIRTUAL_WALLPAPER=<图片路径> 时，壁纸信息和磨砂底图改用这里给的尺寸和图片，不读注册表、不截屏。
不是 Windows 时只有这一种来源，没设就是 1920x1080 加一张纯色的中性灰图。Windows 上两个都没设时行为不变。
"""
from __future__ import annotations

import ctypes
import io
import os
import re
import sys
import threading
from pathlib import Path

import events

IS_WINDOWS = sys.platform == "win32"
if IS_WINDOWS:
    import winreg

DEFAULT_VIRTUAL_SIZE = (1920, 1080)
# 没给虚拟壁纸时生成的纯色图（中性灰，磨砂控件在上面看得清）
VIRTUAL_BACKGROUND = (96, 100, 106)
_warned: set = set()


def _warn_once(text: str):
    # watch() 每 5 秒读一次配置，同一条提示只打一次
    if text not in _warned:
        _warned.add(text)
        print(f"[desktop] {text}")


def virtual_desktop() -> dict | None:
    """虚拟桌面配置 {"width", "height", "wallpaper": Path | None}；Windows 上两个环境变量都没设时返回 None（读真桌面）。

    每次调用都重新读环境变量。尺寸写错、图片不存在都打一行提示后用缺省值，不抛异常。
    """
    size_raw = os.environ.get("WINAUTO_VIRTUAL_DESKTOP", "").strip()
    wall_raw = os.environ.get("WINAUTO_VIRTUAL_WALLPAPER", "").strip()
    if IS_WINDOWS and not size_raw and not wall_raw:
        return None
    width, height = DEFAULT_VIRTUAL_SIZE
    if size_raw:
        m = re.fullmatch(r"(\d{1,5})\s*[xX×]\s*(\d{1,5})", size_raw)
        if m and 1 <= int(m[1]) <= 16384 and 1 <= int(m[2]) <= 16384:
            width, height = int(m[1]), int(m[2])
        else:
            _warn_once(f"WINAUTO_VIRTUAL_DESKTOP={size_raw!r} 不是 <宽>x<高>（1～16384），改用 {width}x{height}")
    wallpaper = None
    if wall_raw:
        wallpaper = Path(wall_raw).expanduser()
        if not wallpaper.is_file():
            _warn_once(f"WINAUTO_VIRTUAL_WALLPAPER 指向的文件不存在：{wallpaper}，改用生成的纯色图")
            wallpaper = None
    return {"width": width, "height": height, "wallpaper": wallpaper}


def _virtual_image(virtual: dict):
    """虚拟壁纸文件和它的尺寸；没有或读不了返回 (None, 桌面尺寸)，用生成的纯色图。"""
    file = virtual["wallpaper"]
    if file is not None:
        try:
            from PIL import Image
            with Image.open(file) as im:
                return file, im.size
        except Exception as e:
            _warn_once(f"虚拟壁纸读不了：{file}（{e}），改用生成的纯色图")
    return None, (virtual["width"], virtual["height"])


def _virtual_info(virtual: dict) -> dict:
    file, (width, height) = _virtual_image(virtual)
    if file is not None:
        stat = file.stat()
        version = f"v{virtual['width']}x{virtual['height']}-{stat.st_mtime_ns:x}-{stat.st_size:x}-{abs(hash(str(file))) & 0xffffff:x}"
    else:
        version = f"virtual-{virtual['width']}x{virtual['height']}"
    return {"available": True, "style": "fill", "background": "rgb({}, {}, {})".format(*VIRTUAL_BACKGROUND),
            "width": width, "height": height, "version": version,
            # 虚拟桌面才有：页面没有壳推来的窗口位置时，可以按这个尺寸当成一块显示器
            "virtual": True, "desktop": {"width": virtual["width"], "height": virtual["height"]}}

_TRANSCODED = Path(os.path.expandvars(r"%APPDATA%\Microsoft\Windows\Themes\TranscodedWallpaper"))
# 控制面板「选择契合度」对应的 WallpaperStyle / TileWallpaper
_STYLES = {("10", "0"): "fill", ("6", "0"): "fit", ("2", "0"): "stretch", ("22", "0"): "span", ("0", "0"): "center", ("0", "1"): "tile"}


def _reg(path, name, default=""):
    try:
        with winreg.OpenKey(winreg.HKEY_CURRENT_USER, path) as key:
            return str(winreg.QueryValueEx(key, name)[0])
    except OSError:
        return default


def wallpaper_file() -> Path | None:
    """当前壁纸文件。注册表里的原图被删/移动时，退回 Windows 自己缓存的那份。虚拟桌面用配置的图片。"""
    virtual = virtual_desktop()
    if virtual is not None:
        return _virtual_image(virtual)[0]
    configured = _reg(r"Control Panel\Desktop", "WallPaper")
    if configured and Path(configured).is_file():
        return Path(configured)
    return _TRANSCODED if _TRANSCODED.is_file() else None


def wallpaper_info() -> dict:
    virtual = virtual_desktop()
    if virtual is not None:
        return _virtual_info(virtual)
    file = wallpaper_file()
    style = _STYLES.get((_reg(r"Control Panel\Desktop", "WallpaperStyle", "10"),
                         _reg(r"Control Panel\Desktop", "TileWallpaper", "0")), "fill")
    rgb = _reg(r"Control Panel\Colors", "Background", "0 0 0").split()
    info = {"available": False, "style": style, "background": "rgb({})".format(", ".join((rgb + ["0"] * 3)[:3]))}
    if file is None:
        return info
    try:
        from PIL import Image
        with Image.open(file) as im:
            width, height = im.size
    except Exception as e:
        print(f"[desktop] 读取壁纸尺寸失败: {e}")
        return info
    stat = file.stat()
    info.update(available=True, width=width, height=height,
                # 版本号拼进图片地址，换壁纸后页面拿到的是新图而不是缓存
                version=f"{stat.st_mtime_ns:x}-{stat.st_size:x}-{abs(hash(str(file))) & 0xffffff:x}")
    return info


_frost_cache: dict = {}
_offset_cache: dict = {}
_frost_lock = threading.Lock()


def _capture_desktop(x: int, y: int, width: int, height: int):
    """截 Windows 实际画出来的桌面壁纸（Progman 窗口本身，其他窗口挡不住），返回这块显示器区域的图。

    只用来校准位置：Windows 的「填充」并不是居中裁切（实测这台机器上偏上三分之一），
    公式没有公开，所以拿真实渲染结果对一下。截不到返回 None。
    """
    import win32gui
    import win32ui
    from PIL import Image

    user32 = ctypes.windll.user32
    # 后台进程没有声明 DPI 感知，缩放不是 100% 时坐标会被虚拟化；截图这段按物理像素算
    old = user32.SetThreadDpiAwarenessContext(ctypes.c_void_p(-4))
    try:
        hwnd = win32gui.FindWindow("Progman", None)
        if not hwnd:
            return None
        left, top, right, bottom = win32gui.GetWindowRect(hwnd)
        w, h = right - left, bottom - top
        if w <= 0 or h <= 0:
            return None
        window_dc = win32gui.GetWindowDC(hwnd)
        src = win32ui.CreateDCFromHandle(window_dc)
        mem = src.CreateCompatibleDC()
        bmp = win32ui.CreateBitmap()
        bmp.CreateCompatibleBitmap(src, w, h)
        mem.SelectObject(bmp)
        ok = user32.PrintWindow(hwnd, mem.GetSafeHdc(), 2)    # PW_RENDERFULLCONTENT
        bits = bmp.GetBitmapBits(True)
        mem.DeleteDC()
        src.DeleteDC()
        win32gui.ReleaseDC(hwnd, window_dc)
        win32gui.DeleteObject(bmp.GetHandle())
        if not ok:
            return None
        full = Image.frombuffer("RGB", (w, h), bits, "raw", "BGRX", 0, 1)
        return full.crop((x - left, y - top, x - left + width, y - top + height))
    finally:
        if old:
            user32.SetThreadDpiAwarenessContext(ctypes.c_void_p(old))


def _measure_offset(composed, captured):
    """相位相关：captured ≈ composed 平移 (dx, dy)。对不上（壁纸不是同一张、截图全黑等）返回 (0, 0)。"""
    import numpy as np

    a = np.asarray(captured.convert("L"), dtype=np.float32)
    b = np.asarray(composed.convert("L"), dtype=np.float32)
    if a.shape != b.shape or a.std() < 5 or b.std() < 5:
        return 0, 0
    fa = np.fft.fft2(a - a.mean())
    fb = np.fft.fft2(b - b.mean())
    cross = fa * np.conj(fb)
    cross /= np.abs(cross) + 1e-9
    corr = np.abs(np.fft.ifft2(cross))
    peak = float(corr.max())
    if peak < 0.08:   # 峰值太弱说明对不上，别乱挪
        return 0, 0
    dy, dx = np.unravel_index(int(np.argmax(corr)), corr.shape)
    h, w = a.shape
    if dy > h // 2:
        dy -= h
    if dx > w // 2:
        dx -= w
    return int(dx), int(dy)


def _compose(info, file, width, height):
    """按注册表里的契合度，自己算出壁纸在 width×height 屏幕上的样子（没有校准）。"""
    from PIL import Image, ImageOps

    rgb = tuple(int(c) for c in info["background"][4:-1].split(","))
    canvas = Image.new("RGB", (width, height), rgb)
    if file is not None:
        with Image.open(file) as im:
            im.draft("RGB", (width * 2, height * 2))   # JPEG 先按需降采样解码，大图快很多
            im = im.convert("RGB")
        style = info["style"]
        if style in ("fill", "span"):
            canvas = ImageOps.fit(im, (width, height), Image.LANCZOS)
        elif style == "fit":
            fitted = ImageOps.contain(im, (width, height), Image.LANCZOS)
            canvas.paste(fitted, ((width - fitted.width) // 2, (height - fitted.height) // 2))
        elif style == "stretch":
            canvas = im.resize((width, height), Image.LANCZOS)
        elif style == "tile":
            for y in range(0, height, im.height):
                for x in range(0, width, im.width):
                    canvas.paste(im, (x, y))
        else:  # center：原尺寸居中，超出部分裁掉
            canvas.paste(im, ((width - im.width) // 2, (height - im.height) // 2))
    return canvas


def frosted(width: int, height: int, radius: int, x: int = 0, y: int = 0, calibrated: bool = True) -> bytes:
    """按 Windows 的契合度把壁纸排到这块显示器上（物理像素，x/y 是它在虚拟桌面上的位置），再模糊，返回 JPEG。

    页面把这张图贴在显示器原点对应的位置，磨砂控件就和桌面对齐了。模糊在这里一次做完，页面不用 CSS filter。
    calibrated=True 时用 Windows 实际渲染的桌面校准位置（见 _capture_desktop）；
    calibrated=False 是没校准的版本，C 皮肤故意把这种错位的图印在分页上。结果按参数缓存。
    """
    from PIL import Image, ImageFilter

    info = wallpaper_info()
    file = wallpaper_file()
    if info.get("virtual"):
        # 虚拟桌面没有真实渲染的桌面可截，不校准；没给尺寸就按整块虚拟桌面出图
        calibrated = False
        width = int(width) or info["desktop"]["width"]
        height = int(height) or info["desktop"]["height"]
    width, height = max(1, min(int(width), 16384)), max(1, min(int(height), 16384))
    radius = max(0, min(int(radius), 200))
    key = (info.get("version"), info["style"], info["background"], width, height, radius, x, y, calibrated)
    with _frost_lock:
        if key in _frost_cache:
            return _frost_cache[key]

    canvas = _compose(info, file, width, height)
    if calibrated:
        okey = (info.get("version"), info["style"], info["background"], width, height, x, y)
        with _frost_lock:
            cached = _offset_cache.get(okey)
        if cached is None:
            captured = None
            try:
                captured = _capture_desktop(x, y, width, height)
            except Exception as e:
                print(f"[desktop] 截取桌面失败，不校准: {e}")
            dx, dy = _measure_offset(canvas, captured) if captured is not None else (0, 0)
            cached = (dx, dy, captured)
            print(f"[desktop] 壁纸位置校准：dx={dx} dy={dy}")
            with _frost_lock:
                _offset_cache.clear()
                _offset_cache[okey] = cached
        dx, dy, captured = cached
        if dx or dy:
            # 平移后露出来的边缘用真实截图补上
            shifted = captured.copy() if captured is not None else Image.new("RGB", (width, height))
            shifted.paste(canvas, (dx, dy))
            canvas = shifted
    if radius:
        canvas = canvas.filter(ImageFilter.GaussianBlur(radius))
    buf = io.BytesIO()
    canvas.save(buf, "JPEG", quality=85)
    data = buf.getvalue()
    with _frost_lock:
        if len(_frost_cache) >= 4:
            _frost_cache.pop(next(iter(_frost_cache)))
        _frost_cache[key] = data
    return data


def watch(interval=5.0):
    """后台轮询壁纸变化（换图、换契合度），变了就推送 wallpaper 事件。"""
    def loop():
        last = None
        while True:
            try:
                info = wallpaper_info()
                key = (info.get("version"), info["style"], info["background"])
                if last is not None and key != last:
                    events.emit("wallpaper", info)
                last = key
            except Exception as e:
                print(f"[desktop] 检查壁纸失败: {e}")
            threading.Event().wait(interval)

    threading.Thread(target=loop, daemon=True, name="wallpaper-watch").start()
