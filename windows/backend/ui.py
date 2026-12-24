"""界面偏好和快捷方式，都存在用户数据目录的 ui.json 里。

页面地址的端口每次启动都变，localStorage 存不住，所以界面偏好放后台。
前端存排版、后台建快捷方式可能同时写 ui.json，所有读改写都在 _lock 里做。

ui.json：
  theme      "B" 控件磨砂 / "C" 错位印刷
  pinned     是否钉在桌面
  layout     {分页 id: {x, y, w, h}}，CSS 像素，相对顶栏下方区域左上角
  hidden     [分页 id]，点「×」关掉的
  titles     {分页 id: 标题}，用户改过名的
  pages      [{id, title}]，用户新建的空白分页（id 形如 page:xxxx）
  folds      {分页 id: {collapsed, w, h}}，收起 / 展开状态；w、h 是没在用的那个状态的大小
  buttons    {分页 id: [按钮 key]}，用户拖动调整过的按钮归属和顺序
             按钮 key：扩展按钮 "ext:<扩展id>:<按钮key>"，快捷方式 "shortcut:<id>"
  notebook_view  AI 记事本侧边栏当前选中的项：表/文档 id，或 schedule、agent-memory、authorized-folders；
                 空字符串 = 还没选过，由记事本扩展自己决定默认页（宿主不认具体扩展的视图）
  notebook_collapsed  [分组 key]，AI 记事本侧边栏里折叠起来的分组；有哪些分组由记事本扩展决定，宿主只管格式
  shortcuts  [{id, label, lnk, target}]，拖进分页的文件；lnk 是在 shortcuts\\ 里建的快捷方式
  sticks     [{id, exe, title, cls, label, released, validatorId, stableIdentity, accountName, accountState}]，贴到组件上的别的程序的窗口（web/stick.js）；
             底板的位置大小在 layout / folds 里，键是 stick:<id>。专项验证器和稳定身份必须一同持久化，重启后才能失败关闭；
             released 是用户点过「独立窗口」、启动时不自动贴
  layout_presets  [{id, name, hideOthers, items: [{id, visible, fill, x, y, w, h, folded}]}]；
                  默认 []（顶栏只有「首页」），用户在设置里新建或点击添加示例预设后存入
  active_preset   当前激活的排版预设 id；空字符串 "" = 「首页」（默认排版）
  default_layout_snapshot  {layout, hidden, folds} 或 null；从「首页」切到预设前存下的默认排版快照，回「首页」时恢复
  quick_launch  [{id, name, steps: [{type: "open", ext} | {type: "click", ext, text} | {type: "call", expression}]}]，
                托盘右键快捷启动项；call 是组件方法表达式（和计划任务同一套），宿主只存原文，执行交给 registry 的表达式引擎
"""
from __future__ import annotations

import ctypes
import io
import json
import os
import re
import sys
import threading
import uuid
from ctypes import wintypes
from pathlib import Path

import events
import extensions
import registry
from paths import user_data_dir
from registry import UserError, command

_DEFAULTS = {"theme": "B", "pinned": False, "layout": {}, "hidden": [], "titles": {}, "pages": [], "folds": {}, "buttons": {}, "notebook_view": "", "notebook_collapsed": [], "shortcuts": [], "sticks": [], "wallpaper_accent": 0, "wallpaper_fps": 30, "layout_presets": [], "active_preset": "", "default_layout_snapshot": None, "quick_launch": []}
_lock = threading.RLock()
# 快捷方式（.lnk）和程序图标都靠 Win32 / COM；不是 Windows 时（Ubuntu 开发机）建、开快捷方式抛「本机不支持」，图标返回 None（页面显示首字）
IS_WINDOWS = sys.platform == "win32"


def _file() -> Path:
    return user_data_dir() / "ui.json"


def _load() -> dict:
    try:
        saved = json.loads(_file().read_text(encoding="utf-8"))
    except (OSError, ValueError):
        saved = {}
    if not isinstance(saved, dict):
        saved = {}
    settings = {**json.loads(json.dumps(_DEFAULTS)), **{k: v for k, v in saved.items() if k in _DEFAULTS}}
    if settings["theme"] not in ("B", "C"):   # 以前的 A 皮肤删掉了
        settings["theme"] = "B"
    settings["layout_presets"] = _clean_presets(settings["layout_presets"])
    settings["active_preset"] = _clean_active_preset(settings["active_preset"])
    settings["default_layout_snapshot"] = _clean_layout_snapshot(settings["default_layout_snapshot"])
    settings["quick_launch"] = sanitize_quick_launch(settings.get("quick_launch"))
    return settings


def _store(settings: dict):
    tmp = _file().with_suffix(".json.tmp")
    tmp.write_text(json.dumps(settings, ensure_ascii=False, indent=2), encoding="utf-8")
    os.replace(tmp, _file())


# ---------------------------------------------------------------- 校验

def _is_ident(value) -> bool:
    if not isinstance(value, str) or isinstance(value, bool):
        return False
    text = value.strip()
    return bool(text) and len(text) <= 80 and text.isascii() and text.replace("_", "").isalnum()


QUICK_LAUNCH_EXPRESSION_LIMIT = 1000
# 托盘点出来的组件方法以这个身份执行：活动反馈和审计里看得出是快捷启动，照样过分页 Tag 门阀
QUICK_LAUNCH_CONTEXT = {"agentId": "quick-launch", "conversationId": "", "source": "quick_launch"}


def sanitize_quick_launch(raw) -> list[dict]:
    """清洗托盘快捷启动配置：丢弃未知字段与坏数据，绝不抛异常。"""
    if not isinstance(raw, list):
        return []
    items = []
    seen_ids: set[str] = set()
    for entry in raw[:64]:
        if not isinstance(entry, dict):
            continue
        raw_name = entry.get("name")
        if not isinstance(raw_name, str) or isinstance(raw_name, bool):
            continue
        name = raw_name.strip()[:40]
        if not name:
            continue
        raw_steps = entry.get("steps")
        if not isinstance(raw_steps, list):
            continue
        steps = []
        for step in raw_steps[:32]:
            if not isinstance(step, dict):
                continue
            stype = step.get("type")
            ext_id = step.get("ext")
            if not isinstance(stype, str) or stype.strip() not in ("open", "click", "call"):
                continue
            if stype.strip() == "call":
                raw_expression = step.get("expression")
                if not isinstance(raw_expression, str):
                    continue
                expression = raw_expression.strip()
                if expression and len(expression) <= QUICK_LAUNCH_EXPRESSION_LIMIT:
                    steps.append({"type": "call", "expression": expression})
                continue
            if not _is_ident(ext_id):
                continue
            stype = stype.strip()
            ext_id = ext_id.strip()[:64]
            if stype == "open":
                steps.append({"type": "open", "ext": ext_id})
            else:
                raw_text = step.get("text")
                if not isinstance(raw_text, str) or isinstance(raw_text, bool):
                    continue
                text = raw_text.strip()
                if not text or len(text) > 80:
                    continue
                steps.append({"type": "click", "ext": ext_id, "text": text})
        if not steps:
            continue
        raw_id = entry.get("id")
        if isinstance(raw_id, str) and not isinstance(raw_id, bool):
            candidate = re.sub(r"[^A-Za-z0-9_-]", "", raw_id.strip())[:40]
        else:
            candidate = ""
        if not candidate or candidate in seen_ids:
            candidate = f"ql_{uuid.uuid4().hex[:8]}"
            while candidate in seen_ids:
                candidate = f"ql_{uuid.uuid4().hex[:8]}"
        seen_ids.add(candidate)
        items.append({"id": candidate, "name": name, "steps": steps})
    return items


def _rects(value):
    if not isinstance(value, dict):
        raise UserError("布局格式不对")
    out = {}
    for key, rect in value.items():
        try:
            x, y, w, h = (float(rect[k]) for k in ("x", "y", "w", "h"))
        except (TypeError, KeyError, ValueError):
            raise UserError(f"布局里 {key} 的位置大小不对")
        if not (0 <= w <= 20000 and 0 <= h <= 20000 and -20000 <= x <= 20000 and -20000 <= y <= 20000):
            raise UserError(f"布局里 {key} 的位置大小超出范围")
        out[str(key)] = {"x": round(x), "y": round(y), "w": round(w), "h": round(h)}
    return out


def _clean_preset_item(raw) -> dict | None:
    """校验单个预设分页设定：坏数据或未知字段直接丢弃，不抛异常。"""
    if not isinstance(raw, dict):
        return None
    raw_id = raw.get("id")
    if isinstance(raw_id, bool) or raw_id is None:
        return None
    wid = str(raw_id).strip()[:120]
    if not wid:
        return None
    visible = True if "visible" not in raw else bool(raw.get("visible"))
    fill = bool(raw.get("fill") is True)
    item: dict = {"id": wid, "visible": visible, "fill": fill}
    for coord in ("x", "y"):
        val = raw.get(coord)
        if val is not None and not isinstance(val, bool) and val != "":
            try:
                num = float(val)
                if -20000 <= num <= 20000:
                    item[coord] = round(num)
            except (TypeError, ValueError):
                pass
    for dim in ("w", "h"):
        val = raw.get(dim)
        if val is not None and not isinstance(val, bool) and val != "":
            try:
                num = float(val)
                if 0 < num <= 20000:
                    item[dim] = round(num)
            except (TypeError, ValueError):
                pass
    if isinstance(raw.get("folded"), bool):
        item["folded"] = raw["folded"]
    return item


def _clean_presets(value) -> list:
    """校验排版预设列表：坏条目与未知字段丢弃，不崩。"""
    if not isinstance(value, list):
        return []
    out = []
    seen_ids = set()
    for entry in value:
        if not isinstance(entry, dict):
            continue
        raw_id = entry.get("id")
        raw_name = entry.get("name")
        if isinstance(raw_id, bool) or raw_id is None or isinstance(raw_name, bool) or raw_name is None:
            continue
        pid = str(raw_id).strip()[:80]
        name = str(raw_name).strip()[:40]
        if not pid or not name or pid in seen_ids:
            continue
        seen_ids.add(pid)
        hide_others = True if "hideOthers" not in entry else bool(entry.get("hideOthers"))
        raw_items = entry.get("items") if isinstance(entry.get("items"), list) else []
        items = []
        seen_widgets = set()
        for raw_item in raw_items:
            cleaned_item = _clean_preset_item(raw_item)
            if cleaned_item and cleaned_item["id"] not in seen_widgets:
                seen_widgets.add(cleaned_item["id"])
                items.append(cleaned_item)
        out.append({"id": pid, "name": name, "hideOthers": hide_others, "items": items})
        if len(out) >= 50:
            break
    return out


def _clean_active_preset(value) -> str:
    if not isinstance(value, str):
        return ""
    return value.strip()[:80]


def _clean_layout_snapshot(value) -> dict | None:
    """校验默认排版快照 {layout, hidden, folds}：坏条目与未知字段丢弃，不崩。"""
    if not isinstance(value, dict):
        return None
    has_known_key = any(k in value for k in ("layout", "hidden", "folds"))
    layout = {}
    raw_layout = value.get("layout")
    if isinstance(raw_layout, dict):
        for key, rect in raw_layout.items():
            if not isinstance(key, str) or not key.strip() or not isinstance(rect, dict):
                continue
            if any(isinstance(rect.get(k), bool) for k in ("x", "y", "w", "h")):
                continue
            try:
                x, y, w, h = (float(rect[k]) for k in ("x", "y", "w", "h"))
            except (TypeError, KeyError, ValueError):
                continue
            if 0 <= w <= 20000 and 0 <= h <= 20000 and -20000 <= x <= 20000 and -20000 <= y <= 20000:
                layout[key.strip()[:120]] = {"x": round(x), "y": round(y), "w": round(w), "h": round(h)}
    raw_hidden = value.get("hidden")
    hidden = []
    if isinstance(raw_hidden, list):
        hidden = sorted({
            str(x).strip()[:120]
            for x in raw_hidden
            if isinstance(x, (str, int, float)) and not isinstance(x, bool) and str(x).strip()
        })
    folds = {}
    raw_folds = value.get("folds")
    if isinstance(raw_folds, dict):
        for key, f in raw_folds.items():
            if not isinstance(key, str) or not key.strip() or not isinstance(f, dict):
                continue
            if isinstance(f.get("w"), bool) or isinstance(f.get("h"), bool):
                continue
            try:
                w, h = round(float(f["w"])), round(float(f["h"]))
            except (TypeError, KeyError, ValueError):
                continue
            if 0 < w <= 20000 and 0 < h <= 20000:
                folds[key.strip()[:120]] = {"collapsed": bool(f.get("collapsed")), "w": w, "h": h}
    if not has_known_key and not layout and not hidden and not folds:
        return None
    return {"layout": layout, "hidden": hidden, "folds": folds}


def _str_list(value, what):
    if not isinstance(value, list):
        raise UserError(f"{what}格式不对")
    return [str(x) for x in value]


def _clean(changes: dict) -> dict:
    unknown = set(changes) - (set(_DEFAULTS) - {"shortcuts"})
    if unknown:
        raise UserError(f"未知设置：{', '.join(sorted(unknown))}")
    out = dict(changes)
    if "theme" in out and out["theme"] not in ("B", "C"):
        raise UserError("皮肤只能是 B 或 C")
    if "pinned" in out:
        out["pinned"] = bool(out["pinned"])
    if "layout" in out:
        out["layout"] = _rects(out["layout"])
    if "hidden" in out:
        out["hidden"] = sorted(set(_str_list(out["hidden"], "关闭的分页")))
    if "titles" in out:
        if not isinstance(out["titles"], dict):
            raise UserError("标题格式不对")
        out["titles"] = {str(k): str(v).strip()[:40] for k, v in out["titles"].items() if str(v).strip()}
    if "pages" in out:
        if not isinstance(out["pages"], list):
            raise UserError("分页列表格式不对")
        pages = []
        for p in out["pages"]:
            pid = str(p.get("id", "")) if isinstance(p, dict) else ""
            if not pid.startswith("page:"):
                raise UserError("分页 id 不对")
            pages.append({"id": pid, "title": str(p.get("title", "新分页")).strip()[:40] or "新分页"})
        out["pages"] = pages
    if "notebook_view" in out:
        # 记事本侧边栏当前选中的项：表 / 文档的 id，或 schedule（Agent 的计划任务）
        out["notebook_view"] = str(out["notebook_view"])[:80]
    if "notebook_collapsed" in out:
        # 记事本侧边栏折叠起来的分组 key（hub、sheet、doc、schedule 或自定义分组 id）
        keys = {k.strip()[:80] for k in _str_list(out["notebook_collapsed"], "折叠的分组") if k.strip()}
        out["notebook_collapsed"] = sorted(keys)[:200]
    if "folds" in out:
        if not isinstance(out["folds"], dict):
            raise UserError("收起状态格式不对")
        folds = {}
        for key, f in out["folds"].items():
            try:
                w, h = round(float(f["w"])), round(float(f["h"]))
            except (TypeError, KeyError, ValueError):
                raise UserError(f"{key} 的收起状态不对")
            if not (0 < w <= 20000 and 0 < h <= 20000):
                raise UserError(f"{key} 的收起大小超出范围")
            folds[str(key)] = {"collapsed": bool(f.get("collapsed")), "w": w, "h": h}
        out["folds"] = folds
    if "buttons" in out:
        if not isinstance(out["buttons"], dict):
            raise UserError("按钮排版格式不对")
        out["buttons"] = {str(k): _str_list(v, "按钮排版") for k, v in out["buttons"].items()}
    if "sticks" in out:
        if not isinstance(out["sticks"], list):
            raise UserError("贴住的窗口格式不对")
        sticks = []
        for s in out["sticks"]:
            if not isinstance(s, dict) or not str(s.get("id", "")).strip():
                raise UserError("贴住的窗口缺 id")
            validator_id = str(s.get("validatorId") or "").strip()[:120] or None
            stable_identity = str(s.get("stableIdentity") or "").strip()[:400] or None
            account_name = str(s.get("accountName") or "").strip()[:200] or None
            account_state = str(s.get("accountState") or "unknown")
            if account_state not in ("login", "main", "unknown"):
                account_state = "unknown"
            sticks.append({
                **{k: str(s.get(k, ""))[:400] for k in ("id", "exe", "title", "cls", "label")},
                "released": bool(s.get("released")),
                "validatorId": validator_id,
                "stableIdentity": stable_identity,
                "accountName": account_name,
                "accountState": account_state,
            })
        out["sticks"] = sticks
    if "wallpaper_accent" in out:
        # 动态壁纸的小球颜色：0..3（红、黄、绿、蓝），见 web/main.js 的「小球颜色」按钮
        try:
            out["wallpaper_accent"] = int(out["wallpaper_accent"]) % 4
        except (TypeError, ValueError):
            raise UserError("小球颜色不对")
    if "wallpaper_fps" in out:
        # 动态壁纸画面帧率挡位，见 web/main.js 的设置子窗口
        try:
            fps = int(out["wallpaper_fps"])
        except (TypeError, ValueError):
            raise UserError("动态壁纸帧率不对")
        out["wallpaper_fps"] = fps if fps in (30, 60, 90) else 30
    if "layout_presets" in out:
        out["layout_presets"] = _clean_presets(out["layout_presets"])
    if "active_preset" in out:
        out["active_preset"] = _clean_active_preset(out["active_preset"])
    if "default_layout_snapshot" in out:
        out["default_layout_snapshot"] = _clean_layout_snapshot(out["default_layout_snapshot"])
    if "quick_launch" in out:
        out["quick_launch"] = sanitize_quick_launch(out["quick_launch"])
    return out


@command
def ui_settings_get():
    with _lock:
        return _load()


@command
def ui_settings_set(**changes):
    """改界面偏好（不能直接改 shortcuts，快捷方式走 shortcut_* 命令）。"""
    with _lock:
        settings = {**_load(), **_clean(changes)}
        _store(settings)
    if "quick_launch" in changes:
        events.emit("quick_launch", settings["quick_launch"])
    if "theme" in changes:
        # 设置窗口和主窗口是两个原生窗口，在哪边换皮肤另一边都要跟着换
        events.emit("ui_theme", settings["theme"])
    return settings


@command
def notebook_view_set(id=""):
    """持久化 AI 记事本当前分页并广播给所有已打开页面。

    具体 id 是否存在由 table Extension 校验；这里是宿主侧唯一的状态写入和同步出口。
    """
    view = str(id or "").strip()
    if not view:
        raise UserError("记事本分页 id 不能为空")
    with _lock:
        settings = {**_load(), **_clean({"notebook_view": view})}
        _store(settings)
    result = {"id": settings["notebook_view"]}
    events.emit("notebook_view", result)
    return result


# ---------------------------------------------------------------- 托盘快捷启动


@command
def quick_launch_options():
    """只读接口：返回当前已挂载扩展和可调用的组件方法（供设置页挑选快捷启动步骤）。没有表达式引擎时 components 为空。"""
    try:
        components = registry.expression_engine().catalog()
    except UserError:
        components = []
    return {"extensions": extensions.list_quick_launch_extensions(), "components": components}


@command
def quick_launch_expression_check(expression=""):
    """编排器里填的组件方法表达式：只查语法，返回 {description, warnings}；语法错抛 UserError。"""
    expression = str(expression or "").strip()
    if not expression:
        raise UserError("表达式不能为空，如 KeyMonitor.start()")
    if len(expression) > QUICK_LAUNCH_EXPRESSION_LIMIT:
        raise UserError(f"表达式最多 {QUICK_LAUNCH_EXPRESSION_LIMIT} 字")
    return registry.expression_engine().check(expression)


@command
def quick_launch_run_step(item_id="", step=0):
    """执行已保存的快捷启动项第 step 步（从 1 开始，必须是 call 步骤）。只跑存下来的表达式，不收页面传来的原文。
    出错抛 UserError，界面据此提示第几步失败。"""
    with _lock:
        items = _load()["quick_launch"]
    item = next((entry for entry in items if entry["id"] == item_id), None)
    if item is None:
        raise UserError(f"找不到快捷启动项：{item_id or '空'}")
    if type(step) is not int or not 1 <= step <= len(item["steps"]):
        raise UserError(f"快捷启动「{item['name']}」没有第 {step} 步")
    target = item["steps"][step - 1]
    if target["type"] != "call":
        raise UserError(f"快捷启动「{item['name']}」第 {step} 步不是调用组件方法")
    outcome = registry.expression_engine().run(target["expression"], dict(QUICK_LAUNCH_CONTEXT))
    if not outcome.get("ok"):
        raise UserError(outcome.get("error") or "执行出错")
    return outcome


@command
def quick_launch_list():
    """只读接口：返回当前已保存的托盘快捷启动项列表。"""
    with _lock:
        return _load()["quick_launch"]


@command
def quick_launch_set(items=None):
    """保存托盘快捷启动项列表并广播变更事件。"""
    with _lock:
        settings = {**_load(), **_clean({"quick_launch": items})}
        _store(settings)
        saved = settings["quick_launch"]
    events.emit("quick_launch", saved)
    return saved


# ---------------------------------------------------------------- 快捷方式

def _shortcut_dir() -> Path:
    d = user_data_dir() / "shortcuts"
    d.mkdir(parents=True, exist_ok=True)
    return d


def _find(settings, sid):
    for s in settings["shortcuts"]:
        if s["id"] == sid:
            return s
    raise UserError("快捷方式不存在")


def _resolve_lnk(path: Path) -> str:
    import pythoncom
    import win32com.client
    pythoncom.CoInitialize()
    try:
        shell = win32com.client.Dispatch("WScript.Shell")
        sc = shell.CreateShortcut(str(path))
        target = sc.TargetPath or str(path)
        del sc, shell   # COM 对象要在 CoUninitialize 之前释放
        return target
    finally:
        pythoncom.CoUninitialize()


def _make_lnk(target: str, lnk: Path):
    import pythoncom
    import win32com.client
    pythoncom.CoInitialize()
    try:
        shell = win32com.client.Dispatch("WScript.Shell")
        sc = shell.CreateShortcut(str(lnk))
        sc.TargetPath = target
        parent = os.path.dirname(target)
        if parent and os.path.isfile(target):
            sc.WorkingDirectory = parent
        sc.Save()
        del sc, shell   # COM 对象要在 CoUninitialize 之前释放
    finally:
        pythoncom.CoUninitialize()


@command
def shortcut_create(path="", page=""):
    """把拖进分页的文件变成快捷方式按钮：本身是 .lnk / .url 就复制一份，其他文件、文件夹新建 .lnk。

    page 是放进去的分页 id，按钮排在那个分页最后。返回新快捷方式。
    """
    src = Path(str(path))
    if not src.exists():
        raise UserError(f"找不到：{path}")
    if not IS_WINDOWS:
        raise UserError("本机不支持：建快捷方式（只在 Windows 上可用）")
    sid = uuid.uuid4().hex[:10]
    label = src.stem if src.is_file() else src.name or str(src)
    with _lock:
        folder = _shortcut_dir()
        if src.suffix.lower() in (".lnk", ".url"):
            lnk = folder / f"{sid}{src.suffix.lower()}"
            lnk.write_bytes(src.read_bytes())
            target = _resolve_lnk(src) if src.suffix.lower() == ".lnk" else str(src)
        else:
            lnk = folder / f"{sid}.lnk"
            _make_lnk(str(src), lnk)
            target = str(src)
        item = {"id": sid, "label": label, "lnk": str(lnk), "target": target}
        settings = _load()
        settings["shortcuts"].append(item)
        if page:
            settings["buttons"].setdefault(str(page), []).append(f"shortcut:{sid}")
        _store(settings)
        return item


@command
def shortcut_open(id=""):
    with _lock:
        item = _find(_load(), id)
    lnk = Path(item["lnk"])
    if not lnk.exists():
        raise UserError(f"快捷方式文件不见了：{lnk}")
    if not IS_WINDOWS:
        raise UserError("本机不支持：打开快捷方式（只在 Windows 上可用）")
    os.startfile(str(lnk))


@command
def shortcut_rename(id="", label=""):
    label = str(label).strip()[:40]
    if not label:
        raise UserError("名字不能为空")
    with _lock:
        settings = _load()
        _find(settings, id)["label"] = label
        _store(settings)
        return label


@command
def shortcut_delete(id=""):
    with _lock:
        settings = _load()
        item = _find(settings, id)
        settings["shortcuts"] = [s for s in settings["shortcuts"] if s["id"] != id]
        key = f"shortcut:{id}"
        settings["buttons"] = {k: [b for b in v if b != key] for k, v in settings["buttons"].items()}
        _store(settings)
    try:
        Path(item["lnk"]).unlink(missing_ok=True)
    except OSError:
        pass


class _SHFILEINFOW(ctypes.Structure):
    _fields_ = [("hIcon", wintypes.HICON), ("iIcon", ctypes.c_int), ("dwAttributes", wintypes.DWORD),
                ("szDisplayName", wintypes.WCHAR * 260), ("szTypeName", wintypes.WCHAR * 80)]


_icon_cache: dict = {}
# 页面一次加载好几个图标，HTTP 线程并发调 SHGetFileInfo / DrawIconEx 会随机拿到坏句柄（DestroyIcon 报 1402），
# 页面收到 404 就永久换成首字，看起来像图标丢了。取图标一次只让一个线程做
_icon_lock = threading.Lock()


def shortcut_icon_png(sid: str) -> bytes | None:
    """快捷方式的图标（32px PNG），取不到返回 None，页面就显示首字。"""
    if not IS_WINDOWS:
        return None
    with _lock:
        try:
            item = _find(_load(), sid)
        except UserError:
            return None
    with _icon_lock:
        if sid not in _icon_cache:
            data = _extract_icon(item)
            if data is None:
                return None
            _icon_cache[sid] = data
        return _icon_cache[sid]


def _icon_location(lnk: str):
    """快捷方式自己指定的图标：.lnk 的 IconLocation（"路径,索引"），.url 的 IconFile / IconIndex。
    路径可能带环境变量，索引可能是负数（资源 ID，ExtractIconEx 认）。没指定或文件不在返回 None。"""
    path, index = "", 0
    try:
        if lnk.lower().endswith(".lnk"):
            import win32com.client
            shell = win32com.client.Dispatch("WScript.Shell")
            sc = shell.CreateShortcut(lnk)
            location = sc.IconLocation or ""
            del sc, shell   # COM 对象要在 CoUninitialize 之前释放
            path, _, idx = location.rpartition(",")
            index = int(idx.strip() or 0)
        elif lnk.lower().endswith(".url"):
            import configparser
            cp = configparser.ConfigParser(interpolation=None)
            cp.read(lnk, encoding="utf-8-sig")
            path = cp.get("InternetShortcut", "IconFile", fallback="")
            index = int(cp.get("InternetShortcut", "IconIndex", fallback="0") or 0)
    except Exception as e:
        print(f"[ui] 读快捷方式图标位置失败 {lnk}: {e}")
        return None
    path = os.path.expandvars(path.strip().strip('"'))
    return (path, index) if path and os.path.isfile(path) else None


def _file_hicon(path: str):
    """文件（exe、lnk、任何文件）在资源管理器里显示的大图标句柄，取不到返回 None。调用线程要先 CoInitialize。"""
    info = _SHFILEINFOW()
    SHGFI_ICON, SHGFI_LARGEICON = 0x100, 0x0
    if not ctypes.windll.shell32.SHGetFileInfoW(path, 0, ctypes.byref(info), ctypes.sizeof(info), SHGFI_ICON | SHGFI_LARGEICON):
        return None
    return info.hIcon


def _hicon_png(hicon) -> bytes:
    """HICON 画成 32px 的 PNG；用完销毁图标。"""
    import win32con
    import win32gui
    import win32ui
    from PIL import Image

    size = 32
    screen = win32gui.GetDC(0)
    try:
        hdc = win32ui.CreateDCFromHandle(screen)
        bmp = win32ui.CreateBitmap()
        bmp.CreateCompatibleBitmap(hdc, size, size)
        mem = hdc.CreateCompatibleDC()
        mem.SelectObject(bmp)
        win32gui.DrawIconEx(mem.GetHandleOutput(), 0, 0, hicon, size, size, 0, None, win32con.DI_NORMAL)
        bits = bmp.GetBitmapBits(True)
        mem.DeleteDC()
        win32gui.DeleteObject(bmp.GetHandle())
    finally:
        win32gui.ReleaseDC(0, screen)
        win32gui.DestroyIcon(hicon)
    img = Image.frombuffer("RGBA", (size, size), bits, "raw", "BGRA", 0, 1)
    if not any(img.getchannel("A").getdata()):   # 老式无透明通道的图标
        img.putalpha(255)
    buf = io.BytesIO()
    img.save(buf, "PNG")
    return buf.getvalue()


def _extract_icon(item) -> bytes | None:
    import pythoncom
    pythoncom.CoInitialize()   # SHGetFileInfo 要求调用线程初始化过 COM
    try:
        import win32gui

        # 图标来源的优先级：快捷方式里指定的图标（IconLocation / IconFile）→ 目标文件 → 快捷方式本身。
        # 不直接用 .lnk：它的图标带左下角的快捷方式小箭头。也不能只看目标：Discord 这类的目标是 Squirrel 的
        # Update.exe，浏览器网页应用的目标是 chrome_proxy.exe，真图标都在快捷方式指定的 .ico 里。
        hicon = None
        location = _icon_location(item["lnk"])
        if location:
            large, small = win32gui.ExtractIconEx(location[0], location[1], 1)
            for h in small:
                win32gui.DestroyIcon(h)
            hicon = large[0] if large else None
        if hicon is None:
            target = item.get("target") or ""
            source = target if target and os.path.exists(target) and not item["lnk"].lower().endswith(".url") else item["lnk"]
            hicon = _file_hicon(source)
            if hicon is None:
                return None
        return _hicon_png(hicon)
    except Exception as e:
        print(f"[ui] 取图标失败 {item.get('target')}: {e}")
        return None
    finally:
        pythoncom.CoUninitialize()


_path_icon_cache: dict = {}


def path_icon_png(path: str) -> bytes | None:
    """任意文件（贴住窗口的程序 exe）的图标（32px PNG），取不到返回 None。"""
    path = str(path or "")
    if not IS_WINDOWS or not path or not os.path.isfile(path):
        return None
    key = os.path.normcase(path)
    with _icon_lock:
        if key not in _path_icon_cache:
            import pythoncom
            pythoncom.CoInitialize()
            try:
                hicon = _file_hicon(path)
                _path_icon_cache[key] = _hicon_png(hicon) if hicon is not None else None
            except Exception as e:
                print(f"[ui] 取图标失败 {path}: {e}")
                _path_icon_cache[key] = None
            finally:
                pythoncom.CoUninitialize()
        return _path_icon_cache[key]
