"""运行中更新：看磁盘上的代码和正在运行的版本差在哪，按最小范围重新加载。

代码目录的文件可能在运行中变：壳的「更新」把新版本 reset 到代码目录（shell/src-tauri/src/code_update.rs），
开发时直接改仓库（WINAUTO_DEV_DIR），或者改了导入插件的文件夹。这里只比文件指纹（大小 + 修改时间），不碰 git。

变化分四档，界面按最重的一档处理（web/code_update.js）：
  扩展     extension/<id>/ 里的代码和网页 → 只重新挂载这个扩展（和依赖它的扩展），code_reload
  界面     web/、theme/                  → 重新加载页面，后台不动；基准是当前页面加载的版本，
                                           页面每次挂好调 code_page_loaded 重新记（code_reload(web=True) 也记）
  后台     backend/、根目录的 .py、requirements.txt、扩展的依赖清单 → 要重启 WinAuto（依赖由壳在启动时装）
  壳       仓库里的壳版本和正在运行的不同 → 要重新安装，代码照常更新
测试文件（test_*）、扩展写在自己文件夹里的数据文件不算。
"""
from __future__ import annotations

import threading
from pathlib import Path

import extensions
from registry import command

ROOT = Path(__file__).resolve().parent.parent
BACKEND_DIR = ROOT / "backend"
WEB_DIR = ROOT / "web"
THEME_DIR = ROOT / "theme"
ROOT_FILES = {"requirements.txt"}

_lock = threading.Lock()


def _root_fingerprint() -> dict:
    """根目录本身的共享模块（AIservice.py 等）和 requirements.txt，不往下走。"""
    result = {}
    for path in ROOT.iterdir():
        if path.is_file() and (path.suffix == ".py" or path.name in ROOT_FILES):
            stat = path.stat()
            result[path.name] = (stat.st_size, stat.st_mtime_ns)
    return result


def _area_fingerprint(area: str) -> dict:
    if area == "web":
        return {**{f"web/{k}": v for k, v in extensions.folder_fingerprint(WEB_DIR).items()},
                **{f"theme/{k}": v for k, v in extensions.folder_fingerprint(THEME_DIR).items()}}
    return {**{f"backend/{k}": v for k, v in extensions.folder_fingerprint(BACKEND_DIR).items()},
            **_root_fingerprint()}


# 后台启动时的样子。界面这一档在页面每次加载完重新记（code_page_loaded）；后台这一档只有重启才会变
_baseline = {area: _area_fingerprint(area) for area in ("web", "backend")}


def _shell_update() -> dict | None:
    """仓库里的壳版本比正在运行的新：要重新安装壳。版本读不出来就不提示。"""
    available = extensions.repo_shell_version()
    try:
        newer = extensions.parse_version(available) > extensions.parse_version(extensions.SHELL_VERSION)
    except extensions.ExtensionError:
        return None
    return {"running": extensions.SHELL_VERSION, "available": available} if newer else None


@command
def code_changes():
    """磁盘上的代码和正在运行的版本差在哪。界面定时调它，有差别就在顶栏提示「有更新」。"""
    with _lock:
        web = extensions.fingerprint_diff(_baseline["web"], _area_fingerprint("web"))
        backend = extensions.fingerprint_diff(_baseline["backend"], _area_fingerprint("backend"))
    ext = extensions.changed_extensions()
    deps = [item["id"] for item in ext["changed"] if item["deps"]]
    shell = _shell_update()
    return {
        "extensions": ext,
        "web": web,
        "backend": backend,
        "deps": deps,
        "shell": shell,
        # 有一项就要重启才能生效
        "restart": bool(backend or deps),
        "pending": bool(web or backend or ext["changed"] or ext["added"] or ext["removed"]),
    }


@command
def code_reload(ids=None, web=False):
    """重新挂载这些扩展（连同依赖它们的扩展、清单里新出现和已删掉的扩展）。
    web=True 表示页面接着要整体重新加载：把界面这一档的指纹记成现在的样子。"""
    ids = [str(i).strip() for i in (ids or []) if str(i).strip()]
    result = extensions.reload(ids)
    if web:
        with _lock:
            _baseline["web"] = _area_fingerprint("web")
    return result


@command
def code_page_loaded():
    """页面挂好了（web/main.js 每次加载完调一次）：界面这一档的指纹记成现在的样子。
    F5、导入插件这类不经 code_reload 的重新加载之后，页面已经用上的改动就不再报成「有更新」。"""
    with _lock:
        _baseline["web"] = _area_fingerprint("web")
