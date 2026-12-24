"""用户数据目录。

代码目录（%LOCALAPPDATA%\\WinAuto\\app）每次启动都会被 `git reset --hard` 覆盖，
所以凡是程序会写回的文件都不能放在那里。它们统一放用户数据目录：

    %APPDATA%\\WinAuto\\          config.ini、key.txt、credentials.json、
                                 Prompt_config.ini、audio_device_config.ini、
                                 daily_app_usage.csv、language_backup.json
    %APPDATA%\\WinAuto\\task\\     content.csv、temperature_records.txt

壳启动后台时会设好 WINAUTO_DATA_DIR 并把工作目录切到这里，所以按相对路径
读写的老代码不用改。用 __file__ 定位的地方改成调用这里的函数。

直接跑 `python backend/server.py` 调试时没有这个环境变量，此时回落到仓库根目录，
行为和重构前一致。
"""
import os
from pathlib import Path

REPO_ROOT = Path(__file__).resolve().parent.parent


def user_data_dir() -> Path:
    """返回用户数据目录，必要时创建。"""
    env = os.environ.get("WINAUTO_DATA_DIR")
    if env:
        base = Path(env)
    else:
        appdata = os.environ.get("APPDATA")
        base = Path(appdata) / "WinAuto" if appdata else REPO_ROOT
    try:
        base.mkdir(parents=True, exist_ok=True)
    except OSError:
        return REPO_ROOT
    return base


def user_file(*parts) -> Path:
    """用户数据目录下的某个文件，父目录会自动建好。"""
    p = user_data_dir().joinpath(*parts)
    try:
        p.parent.mkdir(parents=True, exist_ok=True)
    except OSError:
        pass
    return p


def task_dir() -> Path:
    """任务数据目录 %APPDATA%\\WinAuto\\task。"""
    d = user_data_dir() / "task"
    try:
        d.mkdir(parents=True, exist_ok=True)
    except OSError:
        pass
    return d


def resource(ext_dir, name) -> Path:
    """扩展要读的文件（如 credentials.json）：先找扩展自己的文件夹，没有再找用户数据目录。

    两处都没有时返回用户数据目录里的路径，报错信息就会指向该放文件的地方。
    不能指向扩展文件夹：内置扩展在代码目录里，每次更新都会被 git reset --hard 覆盖，
    用户照着报错把密钥放进去，下次启动就没了。
    """
    local = Path(ext_dir) / name
    if local.is_file():
        return local
    return user_data_dir() / name
