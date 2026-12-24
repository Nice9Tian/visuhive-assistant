"""扩展加载器：读取扩展清单，把每个扩展的 python 函数、按钮和网页挂到后台上。

每个扩展是一个文件夹，里面的 extension.ini 声明它自己（格式见 extension/README.md），
文件夹内的其他文件（python、子窗口 html、密钥 json）一律用相对路径引用。

扩展清单：
  由壳启动时，环境变量 WINAUTO_EXT_REGISTRY 指向壳维护的 extensions.ini，
  里面 [builtin]、[imported] 两节记录每个扩展 extension.ini 的绝对路径。
  直接跑 `python backend/server.py` 调试时没有清单，就遍历仓库里 extension/ 的子文件夹。

不是 Windows 时（Ubuntu 开发机）：扩展的 python 模块因为平台原因导入不了（缺 Win32 的包或 DLL，见 PLATFORM_ERRORS）
就跳过这个扩展（状态 skipped），打一行日志，不弹「部分扩展没有加载成功」，也不影响别的扩展和后台；依赖它的扩展一起跳过。
代码写错（语法错误、NameError 之类）照旧算挂载失败。Windows 上任何导入错误都算挂载失败。
"""
from __future__ import annotations

import configparser
import importlib.util
import json
import os
import re
import sys
import threading
import traceback
from dataclasses import dataclass, field
from pathlib import Path

import events
import registry

IS_WINDOWS = sys.platform == "win32"
REPO_ROOT = Path(__file__).resolve().parent.parent
BUILTIN_DIR = REPO_ROOT / "extension"
INI_NAME = "extension.ini"
_STARTUP_CWD = Path.cwd()
# 只有这些类型会作为网页发给界面；ini、py、json（密钥）、txt 一律不出后台
WEB_SUFFIXES = {".html", ".js", ".css", ".png", ".jpg", ".jpeg", ".gif", ".svg", ".webp", ".ico"}
BUTTON_KEYS = (
    "label", "call", "dialog", "active_state", "active_label", "busy_state", "busy_label", "lock_state",
    "detached", "window_width", "window_height",
)
WEB_APPEARANCES = {"glass", "bare"}
WEB_LAYOUT_MODES = {"managed", "floating"}


def repo_shell_version() -> str:
    """直接运行 backend/server.py 时没有壳环境变量，从同仓库配置读取版本。"""
    try:
        with open(REPO_ROOT / "shell" / "src-tauri" / "tauri.conf.json", encoding="utf-8") as f:
            return str(json.load(f)["version"])
    except (OSError, KeyError, TypeError, ValueError):
        return "0.0.0"


SHELL_VERSION = os.environ.get("WINAUTO_SHELL_VERSION", "").strip() or repo_shell_version()


class ExtensionError(Exception):
    pass


class PlatformSkip(ExtensionError):
    """不是 Windows 时扩展的模块导入不了（多半是 Win32 专用），这个扩展在本机跳过。"""


# 不是 Windows 时，导入扩展抛出这几类才算「本机跑不了」（跳过）：
#   ImportError（含 ModuleNotFoundError）  win32gui、pycaw 这类只有 Windows 有的包，或没装的 pip 依赖
#   OSError                                ctypes 加载不到 Win32 的 DLL
#   AttributeError                         ctypes.WinDLL、ctypes.windll、wintypes 里 Windows 才有的东西
#   ValueError                             ctypes 结构体按 Windows 的类型大小定义，换了平台对不上（audio_control）
# 其余（SyntaxError、NameError、TypeError、RuntimeError……）是代码本身写错了，照旧算挂载失败：
# 界面弹「部分扩展没有加载成功」，运行中更新的结果里也算 failed，不会悄悄消失。
PLATFORM_ERRORS = (ImportError, OSError, AttributeError, ValueError)


@dataclass
class Extension:
    id: str
    name: str
    category: str
    order: int
    dir: Path
    ini_path: Path
    module_file: Path
    shell_requirement: str
    requires: list[str]
    functions: dict[str, str]
    buttons: list[dict]
    web: dict[str, str]
    appearance: str
    layout_mode: str
    # [component]：这个扩展对外的组件名（英文驼峰，表达式和 components_list 用）和界面显示名；没有就是 None
    component: dict | None = None
    # [extension] requirements：扩展自己的 pip 依赖清单（相对扩展文件夹）；壳启动时安装，变了要重启才装得上
    requirements: str = ""
    status: str = "pending"
    error: str | None = None
    module: object = None
    commands: list[str] = field(default_factory=list)
    # 网页地址的代次：运行中更新重新挂载一次加一，网页地址变成 /ext/<id>/~<代次>/…，浏览器按新模块加载
    generation: int = 0
    # 挂载时扩展文件夹的文件指纹（见 folder_fingerprint），运行中更新拿它和磁盘比
    fingerprint: dict = field(default_factory=dict)


_lock = threading.RLock()
_extensions: dict[str, Extension] = {}   # 已挂载成功或失败的都在这里，按挂载顺序
_generations: dict[str, int] = {}        # 扩展 id → 下一次挂载用的网页代次
_rejected: dict[Path, dict] = {}         # 清单里读不进来的 extension.ini → 当时它文件夹的指纹


# ---------------------------------------------------------------- 文件指纹

# 算进指纹的文件：运行时会被加载的代码和网页资源。扩展写在自己文件夹里的数据（json、txt）、
# Python 的字节码缓存、测试文件变了都不算「有更新」
FINGERPRINT_SUFFIXES = WEB_SUFFIXES | {".py", ".ini", ".mjs", ".cjs"}
FINGERPRINT_SKIP_DIRS = {"__pycache__", "node_modules"}


def folder_fingerprint(folder: Path, extra_names=()) -> dict[str, tuple[int, int]]:
    """文件夹里每个代码文件的 (大小, 修改时间)，键是相对路径。extra_names 是另外要算进来的文件名（如依赖清单）。"""
    result = {}
    folder = Path(folder)
    if not folder.is_dir():
        return result
    for root, dirs, files in os.walk(folder):
        dirs[:] = [d for d in dirs if d not in FINGERPRINT_SKIP_DIRS and not d.startswith(".")]
        for name in files:
            path = Path(root) / name
            if name.startswith("test_") or (path.suffix.lower() not in FINGERPRINT_SUFFIXES and name not in extra_names):
                continue
            try:
                stat = path.stat()
            except OSError:
                continue
            result[path.relative_to(folder).as_posix()] = (stat.st_size, stat.st_mtime_ns)
    return result


def fingerprint_diff(old: dict, new: dict) -> list[str]:
    """两份指纹之间变了的相对路径（新增、删除、改动），排好序。"""
    return sorted(key for key in old.keys() | new.keys() if old.get(key) != new.get(key))


def _extension_fingerprint(ext: Extension) -> dict:
    return folder_fingerprint(ext.dir, extra_names=(Path(ext.requirements).name,) if ext.requirements else ())


# ---------------------------------------------------------------- 读取

# 组件名：英文驼峰，首字母大写（YouTubeMusic、Weather、Notebook）
COMPONENT_NAME = re.compile(r"[A-Z][A-Za-z0-9]{0,63}")


def component_label(name: str) -> str | None:
    """已挂载扩展在 [component] 里给这个组件起的界面显示名；没有声明就是 None。"""
    with _lock:
        for ext in _extensions.values():
            if ext.status == "mounted" and ext.component and ext.component["name"] == name:
                return ext.component["label"]
    return None


def _read_ini(path: Path) -> configparser.ConfigParser:
    cp = configparser.ConfigParser(interpolation=None, inline_comment_prefixes=(";", "#"))
    cp.optionxform = str   # 函数名区分大小写
    with open(path, encoding="utf-8-sig") as f:
        cp.read_file(f)
    return cp


def _inside(base: Path, rel: str) -> Path:
    p = (base / rel).resolve()
    if not p.is_relative_to(base.resolve()):
        raise ExtensionError(f"路径 {rel} 跑出了扩展文件夹")
    return p


def parse_version(raw: str) -> tuple[int, int, int]:
    value = raw.strip()
    parts = value.split(".")
    if len(parts) != 3 or any(not part.isascii() or not part.isdigit() for part in parts):
        raise ExtensionError(f"版本「{value}」必须是 major.minor.patch（例如 0.1.0）")
    return tuple(map(int, parts))


def _shell_compatible(requirement: str, current: str = SHELL_VERSION) -> bool:
    """与 Rust 注册器相同的版本范围语法：逗号表示 AND。"""
    current_version = parse_version(current)
    clauses = [clause.strip() for clause in requirement.split(",") if clause.strip()]
    if not clauses:
        raise ExtensionError("shell 兼容范围不能为空")
    for clause in clauses:
        op = "="
        raw = clause
        for candidate in (">=", "<=", ">", "<", "="):
            if clause.startswith(candidate):
                op, raw = candidate, clause[len(candidate):]
                break
        wanted = parse_version(raw)
        matches = {
            ">=": current_version >= wanted,
            "<=": current_version <= wanted,
            ">": current_version > wanted,
            "<": current_version < wanted,
            "=": current_version == wanted,
        }[op]
        if not matches:
            return False
    return True


def parse(ini_path) -> Extension:
    ini_path = Path(ini_path).resolve()
    if not ini_path.is_file():
        raise ExtensionError(f"找不到 {ini_path}")
    base = ini_path.parent
    try:
        cp = _read_ini(ini_path)
    except (configparser.Error, UnicodeDecodeError) as e:
        raise ExtensionError(f"{ini_path} 格式错误：{e}")
    if not cp.has_section("extension"):
        raise ExtensionError(f"{ini_path} 缺少 [extension] 节")
    meta = cp["extension"]
    ext_id = meta.get("id", "").strip()
    if not ext_id or not ext_id.replace("_", "").isalnum():
        raise ExtensionError(f"{ini_path} 的 id 只能由字母、数字、下划线组成")
    shell_requirement = meta.get("shell", "").strip()
    if not shell_requirement:
        raise ExtensionError(f"扩展 {ext_id} 缺少 [extension] shell 兼容范围")
    try:
        compatible = _shell_compatible(shell_requirement)
    except ExtensionError as e:
        raise ExtensionError(f"扩展 {ext_id} 的 shell 兼容范围「{shell_requirement}」无效：{e}") from e
    if not compatible:
        raise ExtensionError(f"扩展 {ext_id} 要求壳版本 {shell_requirement}，当前壳版本是 {SHELL_VERSION}")
    module_rel = meta.get("module", "main.py").strip()
    module_file = _inside(base, module_rel)
    if not module_file.is_file():
        raise ExtensionError(f"扩展 {ext_id} 找不到入口 {module_rel}")
    try:
        order = int(meta.get("order", "100"))
    except ValueError:
        order = 100

    functions = dict(cp["functions"]) if cp.has_section("functions") else {}
    buttons = []
    for section in cp.sections():
        if not section.startswith("button."):
            continue
        spec = {k: cp[section].get(k, "").strip() for k in BUTTON_KEYS}
        spec = {k: v for k, v in spec.items() if v}
        spec["key"] = section[len("button."):]
        spec["ext"] = ext_id
        if "label" not in spec:
            spec["label"] = spec["key"]
        if "call" in spec and spec["call"] not in functions:
            raise ExtensionError(f"扩展 {ext_id} 的按钮 {spec['key']} 调用了 [functions] 里没有的 {spec['call']}")
        if "detached" in spec:
            value = spec["detached"].lower()
            if value not in ("true", "false"):
                raise ExtensionError(f"扩展 {ext_id} 的按钮 {spec['key']} detached 只能是 true 或 false")
            spec["detached"] = value == "true"
        if spec.get("detached") and "dialog" not in spec:
            raise ExtensionError(f"扩展 {ext_id} 的按钮 {spec['key']} detached = true 时必须声明 dialog")
        for key, low, high in (("window_width", 280, 1600), ("window_height", 200, 1200)):
            if key not in spec:
                continue
            try:
                value = int(spec[key])
            except ValueError as error:
                raise ExtensionError(f"扩展 {ext_id} 的按钮 {spec['key']} {key} 必须是整数") from error
            if not low <= value <= high:
                raise ExtensionError(f"扩展 {ext_id} 的按钮 {spec['key']} {key} 必须在 {low} 到 {high} 之间")
            spec[key] = value
        buttons.append(spec)

    web = {}
    if cp.has_section("web"):
        for kind in ("html", "panel", "script", "style"):
            rel = cp["web"].get(kind, "").strip()
            if not rel:
                continue
            target = _inside(base, rel)
            if not target.is_file():
                raise ExtensionError(f"扩展 {ext_id} 找不到 [web] {kind} = {rel}")
            if target.suffix.lower() not in WEB_SUFFIXES:
                raise ExtensionError(f"扩展 {ext_id} 的 [web] {kind} 不是网页文件：{rel}")
            web[kind] = target.relative_to(base.resolve()).as_posix()
    appearance = cp.get("web", "appearance", fallback="glass").strip().lower()
    if appearance not in WEB_APPEARANCES:
        choices = "、".join(sorted(WEB_APPEARANCES))
        raise ExtensionError(f"扩展 {ext_id} 的 [web] appearance 只能是 {choices}，不能是 {appearance or '空值'}")
    layout_mode = cp.get("web", "layout", fallback="managed").strip().lower()
    if layout_mode not in WEB_LAYOUT_MODES:
        choices = "、".join(sorted(WEB_LAYOUT_MODES))
        raise ExtensionError(f"扩展 {ext_id} 的 [web] layout 只能是 {choices}，不能是 {layout_mode or '空值'}")

    component = None
    if cp.has_section("component"):
        comp_name = cp["component"].get("name", "").strip()
        if not COMPONENT_NAME.fullmatch(comp_name):
            raise ExtensionError(f"扩展 {ext_id} 的 [component] name 必须是英文驼峰（如 YouTubeMusic），不能是 {comp_name or '空值'}")
        component = {"name": comp_name, "label": cp["component"].get("label", "").strip() or comp_name}

    return Extension(
        id=ext_id,
        name=meta.get("name", ext_id).strip(),
        category=meta.get("category", "其他").strip() or "其他",
        order=order,
        dir=base,
        ini_path=ini_path,
        module_file=module_file,
        shell_requirement=shell_requirement,
        requires=[r.strip() for r in meta.get("requires", "").split(",") if r.strip()],
        functions=functions,
        buttons=buttons,
        web=web,
        appearance=appearance,
        layout_mode=layout_mode,
        component=component,
        requirements=meta.get("requirements", "").strip(),
    )


def _user_data_dir_readonly() -> Path:
    """定位用户数据目录（只读，不做 mkdir 副作用）。"""
    env = os.environ.get("WINAUTO_DATA_DIR")
    if env:
        return Path(env)
    appdata = os.environ.get("APPDATA")
    return Path(appdata) / "WinAuto" if appdata else REPO_ROOT


def _user_imported_ini_paths() -> list[Path]:
    """无 WINAUTO_EXT_REGISTRY 时，读取用户数据目录 extensions.ini 的 [imported] 节。"""
    data_dir = _user_data_dir_readonly()
    ini_file = data_dir / "extensions.ini"
    if not ini_file.is_file():
        return []
    cp = configparser.ConfigParser(interpolation=None)
    cp.optionxform = str
    try:
        with open(ini_file, encoding="utf-8-sig") as f:
            cp.read_file(f)
    except (configparser.Error, OSError, UnicodeDecodeError):
        return []
    if not cp.has_section("imported"):
        return []
    paths: list[Path] = []
    for raw in cp["imported"].values():
        val = raw.strip()
        if not val:
            continue
        p = Path(val).expanduser()
        if not p.is_absolute():
            p = data_dir / p
        if p.is_dir():
            p = p / INI_NAME
        paths.append(p)
    return paths


def _extra_ext_dir_ini_paths() -> list[Path]:
    """扫描 WINAUTO_EXTRA_EXT_DIRS 指定的外部扩展目录（单个扩展目录或包含 */extension.ini 的根目录）。"""
    raw = os.environ.get("WINAUTO_EXTRA_EXT_DIRS", "")
    if not raw.strip():
        return []
    paths: list[Path] = []
    for item in raw.split(os.pathsep):
        entry = item.strip()
        if not entry:
            continue
        d = Path(entry).expanduser()
        if not d.is_absolute():
            d = _STARTUP_CWD / d
        if (d / INI_NAME).is_file():
            paths.append(d / INI_NAME)
        elif d.is_dir():
            paths.extend(sorted(d.glob(f"*/{INI_NAME}")))
    return paths


def registry_ini_paths() -> list[Path]:
    """扩展清单里的全部 extension.ini 路径，内置在前、导入和外部目录在后。"""
    reg = os.environ.get("WINAUTO_EXT_REGISTRY")
    if reg and Path(reg).is_file():
        cp = configparser.ConfigParser(interpolation=None)
        cp.optionxform = str
        with open(reg, encoding="utf-8-sig") as f:
            cp.read_file(f)
        paths = []
        for section in ("builtin", "imported"):
            if cp.has_section(section):
                paths += [Path(v.strip()) for v in cp[section].values() if v.strip()]
        return paths

    combined: list[Path] = []
    combined.extend(sorted(BUILTIN_DIR.glob(f"*/{INI_NAME}")))
    combined.extend(_user_imported_ini_paths())
    combined.extend(_extra_ext_dir_ini_paths())

    deduped: list[Path] = []
    seen: set[Path] = set()
    for p in combined:
        try:
            key = p.resolve()
        except OSError:
            key = p
        if key in seen:
            continue
        seen.add(key)
        deduped.append(p)
    return deduped


# ---------------------------------------------------------------- 挂载

def _import_module(ext: Extension):
    # 扩展文件夹加进 sys.path，扩展内的其他模块（如 video_toolkits）可以直接 import
    folder = str(ext.dir)
    if folder not in sys.path:
        sys.path.insert(1, folder)
    name = f"winauto_ext_{ext.id}"
    spec = importlib.util.spec_from_file_location(name, ext.module_file)
    module = importlib.util.module_from_spec(spec)
    sys.modules[name] = module
    registry.mounting = ext.id
    try:
        spec.loader.exec_module(module)
    except BaseException:
        sys.modules.pop(name, None)
        raise
    finally:
        registry.mounting = None
    return module


def _mount(ext: Extension, pending: dict[str, Extension], stack=()):
    if ext.id in _extensions:
        return
    if ext.id in stack:
        raise ExtensionError(f"扩展之间循环依赖：{' → '.join(stack + (ext.id,))}")
    for dep in ext.requires:
        if dep not in _extensions and dep in pending:
            _mount_safely(pending[dep], pending, stack + (ext.id,))
        if _extensions.get(dep) is not None and _extensions[dep].status == "skipped":
            raise PlatformSkip(f"依赖的扩展 {dep} 在本机跳过了")
        if _extensions.get(dep) is None or _extensions[dep].status != "mounted":
            raise ExtensionError(f"扩展 {ext.id} 依赖的扩展 {dep} 不可用")

    clashes = [js for js in ext.functions if js in registry.COMMANDS]
    if clashes:
        raise ExtensionError(f"扩展 {ext.id} 的函数名和已有命令重名：{', '.join(clashes)}")
    if ext.component:
        owner = next((other.id for other in _extensions.values() if other.status == "mounted" and other.component
                      and other.component["name"] == ext.component["name"]), None)
        if owner:
            raise ExtensionError(f"扩展 {ext.id} 的组件名 {ext.component['name']} 和扩展 {owner} 重名")

    try:
        module = _import_module(ext)
    except PLATFORM_ERRORS as e:
        if IS_WINDOWS:
            raise
        raise PlatformSkip(f"在 {sys.platform} 上导入失败（{type(e).__name__}: {e}）") from e
    commands = {}
    for js_name, py_name in ext.functions.items():
        fn = getattr(module, py_name.strip(), None)
        if not callable(fn):
            raise ExtensionError(f"扩展 {ext.id} 的 {ext.module_file.name} 里没有函数 {py_name}")
        commands[js_name] = fn
    registry.COMMANDS.update(commands)
    ext.module = module
    ext.commands = list(commands)
    ext.status = "mounted"
    _extensions[ext.id] = ext
    print(f"[extensions] 已挂载 {ext.id}（{ext.name}）：{len(commands)} 个函数，{len(ext.buttons)} 个按钮")


def _mount_safely(ext: Extension, pending, stack=()):
    try:
        _mount(ext, pending, stack)
    except PlatformSkip as e:
        if ext.id not in _extensions:
            ext.status, ext.error = "skipped", str(e)
            _extensions[ext.id] = ext
        print(f"[extensions] 跳过 {ext.id}（{ext.name}）：{e}。Win32 专用的扩展在这里跳过是正常的；缺 pip 依赖的装上再启动")
    except Exception as e:
        if ext.id not in _extensions:
            ext.status, ext.error = "failed", str(e)
            _extensions[ext.id] = ext
        if not isinstance(e, ExtensionError):
            traceback.print_exc()
        print(f"[extensions] 挂载 {ext.id} 失败：{e}")


def mount(ini_paths=None) -> list[str]:
    """挂载清单里还没挂载的扩展，返回这次新挂载成功的扩展 id。"""
    with _lock:
        pending: dict[str, Extension] = {}
        problems = []
        for path in ini_paths if ini_paths is not None else registry_ini_paths():
            try:
                ext = parse(path)
            except ExtensionError as e:
                # 记下读不进来时的样子：文件没再变就不当成「有更新」、也不在每次运行中更新时再弹一遍
                resolved, fingerprint = Path(path).resolve(), folder_fingerprint(Path(path).parent)
                if _rejected.get(resolved) != fingerprint:
                    problems.append(str(e))
                _rejected[resolved] = fingerprint
                continue
            _rejected.pop(ext.ini_path, None)
            if ext.id in _extensions or ext.id in pending:
                known = _extensions.get(ext.id) or pending[ext.id]
                if known.ini_path != ext.ini_path:
                    problems.append(f"扩展 id {ext.id} 重复：{known.ini_path} 和 {ext.ini_path}，后者被跳过")
                continue
            ext.generation = _generations.get(ext.id, 0)
            # 先记指纹再 import：挂载期间文件又变了，下一次检查还能发现
            ext.fingerprint = _extension_fingerprint(ext)
            pending[ext.id] = ext
        before = {k for k, v in _extensions.items() if v.status == "mounted"}
        for ext in sorted(pending.values(), key=lambda x: (x.order, x.id)):
            _mount_safely(ext, pending)
        for text in problems:
            print(f"[extensions] {text}")
        failed = [e for e in pending.values() if e.status == "failed"]
        skipped = [e.id for e in pending.values() if e.status == "skipped"]
        if skipped:
            print(f"[extensions] 本机（{sys.platform}）跳过了 {len(skipped)} 个扩展：{', '.join(skipped)}")
        if problems or failed:
            lines = problems + [f"{e.name}（{e.id}）：{e.error}" for e in failed]
            registry.notify("部分扩展没有加载成功", title="扩展", level="warning", details="\n".join(lines))
        return [k for k, v in _extensions.items() if v.status == "mounted" and k not in before]


def reload_new() -> list[str]:
    """导入插件后调用：挂载清单里新增的扩展，并在后台执行它们的启动钩子。"""
    added = mount()
    if added:
        threading.Thread(target=registry.run_startup, args=(set(added),), daemon=True, name="startup-new").start()
        events.emit("extensions", describe())
    return added


# ---------------------------------------------------------------- 运行中更新：卸下、重新挂载

def dependents(ext_ids) -> set[str]:
    """ext_ids 加上直接或间接依赖它们的扩展（它们手里拿着旧模块，要跟着重新挂载）。"""
    with _lock:
        result = set(ext_ids)
        grew = True
        while grew:
            grew = False
            for ext in _extensions.values():
                if ext.id not in result and result.intersection(ext.requires):
                    result.add(ext.id)
                    grew = True
        return result


def _purge_modules(ext: Extension):
    """把扩展的 python 模块（入口和它文件夹里 import 进来的模块）从 sys.modules 里拿掉，下次挂载重新执行。"""
    sys.modules.pop(f"winauto_ext_{ext.id}", None)
    folder = ext.dir.resolve()
    for name, mod in list(sys.modules.items()):
        file = getattr(mod, "__file__", None)
        if not file:
            continue
        try:
            inside = Path(file).resolve().is_relative_to(folder)
        except (OSError, ValueError):
            inside = False
        if inside:
            sys.modules.pop(name, None)


def _unmount(ext: Extension, reloading=True) -> list:
    """卸下一个扩展：先跑它的退出钩子，再撤掉它登记的命令、钩子、路由和共享表里的登记项。
    reloading=False（扩展被删了、不会再挂回来）时退出钩子按程序退出执行。返回跑过的退出钩子。"""
    hooks = registry.run_extension_shutdown(ext.id, reloading) if ext.status == "mounted" else []
    registry.forget_extension(ext.id)
    for name in ext.commands:
        registry.COMMANDS.pop(name, None)
    _purge_modules(ext)
    _extensions.pop(ext.id, None)
    _generations[ext.id] = ext.generation + 1
    print(f"[extensions] 已卸下 {ext.id}")
    return hooks


def reload(ext_ids) -> dict:
    """运行中更新：卸下这些扩展和依赖它们的扩展，按清单重新挂载，并在后台执行它们的启动钩子。
    清单里新出现的扩展一起挂上；已经不在清单里、或文件夹没了的扩展只卸下。
    返回 {"reloaded": [重新挂上的], "added": [新挂上的], "removed": [卸下没再挂的], "failed": [{id, error}]}。"""
    with _lock:
        listed = {p.resolve() for p in registry_ini_paths()}
        # 清单里没有了、ini 不在了的扩展也要卸下；依赖它们的扩展跟着卸，重新挂载时报「依赖的扩展不可用」
        gone = {e.id for e in _extensions.values() if e.ini_path not in listed or not e.ini_path.is_file()}
        targets = dependents({i for i in ext_ids if i in _extensions} | gone)
        # 依赖者先卸（挂载顺序的反序），免得它的退出钩子用到已经卸下的模块
        order = [e for e in _extensions.values() if e.id in targets]
        hooks = {ext.id: _unmount(ext, reloading=ext.id not in gone) for ext in reversed(order)}
        new_ids = set(mount())
        # 按「马上重新挂载」卸下、新版本却没挂上的：没有新模块接手，按程序退出把旧模块收尾
        for ext_id in sorted(targets - gone - new_ids):
            registry.finish_abandoned_reload(ext_id, hooks.get(ext_id, []))
        # 被删的扩展已经按退出收过尾，只清掉它留下的交接状态
        for ext_id in sorted(gone):
            registry.finish_abandoned_reload(ext_id, [])
        reloaded = sorted(targets & new_ids)
        added = sorted(new_ids - targets)
        removed = sorted(targets - set(_extensions))
        failed = [{"id": e.id, "error": e.error} for e in _extensions.values()
                  if e.status == "failed" and e.id in targets | new_ids | set(ext_ids)]
    if new_ids:
        threading.Thread(target=registry.run_startup, args=(new_ids,), daemon=True, name="startup-reload").start()
    events.emit("extensions", describe())
    return {"reloaded": reloaded, "added": added, "removed": removed, "failed": failed}


def changed_extensions() -> dict:
    """和挂载时比，磁盘上变了的扩展。
    返回 {"changed": [{id, name, files, deps}], "added": [ini 路径], "removed": [{id, name}]}；
    deps 表示它的 pip 依赖清单变了（要重启才装得上）。挂载失败的扩展文件变了也算，好让它重试。"""
    with _lock:
        known = list(_extensions.values())
        listed = [p.resolve() for p in registry_ini_paths()]
    known_inis = {e.ini_path for e in known}
    changed, removed = [], []
    for ext in known:
        if ext.ini_path not in listed or not ext.ini_path.is_file():
            removed.append({"id": ext.id, "name": ext.name})
            continue
        files = fingerprint_diff(ext.fingerprint, _extension_fingerprint(ext))
        if files:
            req = Path(ext.requirements).as_posix() if ext.requirements else None
            changed.append({"id": ext.id, "name": ext.name, "files": files, "deps": bool(req and req in files)})
    added = [str(p) for p in listed if p not in known_inis and p.is_file()
             and (p not in _rejected or fingerprint_diff(_rejected[p], folder_fingerprint(p.parent)))]
    return {"changed": changed, "added": added, "removed": removed}


def module(ext_id: str):
    """别的扩展的 python 模块。扩展之间共享对象用它（记得在 ini 里写 requires）。"""
    ext = _extensions.get(ext_id)
    if ext is None or ext.status != "mounted":
        raise registry.UserError(f"扩展 {ext_id} 没有加载")
    return ext.module


def describe() -> dict:
    """给界面用：分类、按钮、每个扩展要加载的网页。"""
    with _lock:
        mounted = [e for e in _extensions.values() if e.status == "mounted"]
        mounted.sort(key=lambda e: (e.order, e.id))
        categories: dict[str, list] = {}
        for ext in mounted:
            categories.setdefault(ext.category, []).extend(ext.buttons)
        return {
            "categories": [{"name": name, "buttons": buttons} for name, buttons in categories.items()],
            "extensions": [
                {
                    "id": e.id,
                    "name": e.name,
                    "category": e.category,
                    "status": e.status,
                    "error": e.error,
                    "shell": e.shell_requirement,
                    "component": dict(e.component) if e.component else None,
                    "dir": str(e.dir),
                    "generation": e.generation,
                    "web": {
                        **{k: f"{web_base(e)}{v}" for k, v in e.web.items()},
                        "appearance": e.appearance,
                        "layout": e.layout_mode,
                    },
                }
                for e in sorted(_extensions.values(), key=lambda e: (e.order, e.id))
            ],
        }


GENERATION_SEGMENT = re.compile(r"~\d{1,6}/")


def web_base(ext: Extension) -> str:
    """扩展网页文件的地址前缀。重新挂载过的扩展多一段 ~<代次>：脚本里的相对 import 跟着落到新地址，
    浏览器把它们当新模块加载，而不是拿缓存里的旧模块。"""
    return f"/ext/{ext.id}/~{ext.generation}/" if ext.generation else f"/ext/{ext.id}/"


def web_file(ext_id: str, rel: str) -> Path | None:
    """/ext/<id>/<rel> 或 /ext/<id>/~<代次>/<rel> 对应的文件；不是网页类型或跑出扩展文件夹一律返回 None。"""
    ext = _extensions.get(ext_id)
    if ext is None or ext.status != "mounted":
        return None
    if GENERATION_SEGMENT.match(rel):
        rel = rel.split("/", 1)[1]
    try:
        target = _inside(ext.dir, rel)
    except ExtensionError:
        return None
    if target.suffix.lower() not in WEB_SUFFIXES or not target.is_file():
        return None
    return target


def list_quick_launch_extensions() -> list[dict]:
    """动态列出当前已挂载扩展（供设置页挑选快捷启动步骤）。"""
    with _lock:
        mounted = [e for e in _extensions.values() if e.status == "mounted"]
        mounted.sort(key=lambda e: (e.order, e.id))
        result = []
        for ext in mounted:
            dialog_btn = next((b for b in ext.buttons if b.get("dialog")), None)
            result.append({
                "id": ext.id,
                "name": ext.name,
                "category": ext.category,
                "panel": "panel" in ext.web,
                "dialog": bool(dialog_btn),
                "detached": bool(dialog_btn and dialog_btn.get("detached")),
            })
        return result
