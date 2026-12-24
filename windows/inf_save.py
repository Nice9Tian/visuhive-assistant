# config_store.py
# pip install configobj
from __future__ import annotations

import os
import tempfile
from pathlib import Path
from datetime import datetime, timezone
from typing import Any

from configobj import ConfigObj, Section


# 运行目录（CWD）里的 config.ini
CONF_PATH = Path.cwd() / "config.ini"


def _cfg_to_dict(_cfg: ConfigObj | Section) -> dict[str, Any]:
    """保留原版函数语义：把配置对象转成纯 dict。"""
    def conv(x):
        if isinstance(x, (ConfigObj, Section, dict)):
            return {k: conv(v) for k, v in x.items()}
        return x

    return conv(_cfg)


class IniStore:
    """
    目标（与原始脚本的意图对齐，并收敛为类）：
      - write(key: str, value: Any): 写入“字面量键”。不做任何分割。
      - write_many(mapping: dict[str, Any]): 批量写入，单次原子保存。
      - load(): 返回整个配置的 dict。
      - load(key: str): 返回单个键的值（不存在则 None）。
      - load(keys: list[str]): 批量读取多个键，返回 {key: value | None}。

    取舍：
      - 保留原脚本对时间工具函数与注释的语义（见下方静态方法与注释迁移）。
      - 文件写入采用“临时文件 + os.replace”的原子写入策略，避免部分写入导致损坏。
      - ConfigObj 默认将值以字符串形式持久化；如需结构化类型，请自行 json.dumps/json.loads。
    """

    def __init__(self, path: str | Path | None = None):
        # 默认仍使用“运行目录（CWD）里的 config.ini”
        self.path = Path(path) if path else CONF_PATH

    # —— 公共 API ——
    def write(self, key: str, value: Any) -> None:
        cfg = self._load()
        cfg[key] = value  # 字面量键；不使用“.”分割或层级 Section 的隐式语义
        self._save(cfg)

    def write_many(self, mapping: dict[str, Any]) -> None:
        """一次写入多个键，合并后仅保存一次，保证原子性。"""
        if not isinstance(mapping, dict):
            raise TypeError("write_many(mapping) 需要 dict[str, Any]")
        cfg = self._load()
        for k, v in mapping.items():
            if not isinstance(k, str):
                raise TypeError("write_many 的键必须是 str")
            cfg[k] = v
        self._save(cfg)

    def load(self, key: str | list[str] | None = None) -> Any:
        cfg = self._load()
        # 全量
        if key is None:
            return self._to_dict(cfg)
        # 批量
        if isinstance(key, list):
            out: dict[str, Any] = {}
            for k in key:
                if k in cfg:
                    v = cfg[k]
                    out[k] = self._to_dict(v) if isinstance(v, (ConfigObj, Section, dict)) else v
                else:
                    out[k] = None
            return out
        # 单项
        if key not in cfg:
            return None
        val = cfg[key]
        return self._to_dict(val) if isinstance(val, (ConfigObj, Section, dict)) else val

    # —— 时间工具（迁移原版注释与语义）——
    @staticmethod
    def _utc_now_iso() -> str:
        return datetime.now(timezone.utc).isoformat().replace("+00:00", "Z")

    @staticmethod
    def _from_iso(s: str | None):
        """
        把 ISO-8601 文本时间安全地还原成 datetime 对象
        """
        if not s:
            return None
        if s.endswith("Z"):
            s = s[:-1] + "+00:00"
        return datetime.fromisoformat(s)

    # 向后兼容：无下划线别名（可选）
    utc_now_iso = _utc_now_iso
    from_iso = _from_iso

    # —— 内部实现 ——
    def _load(self) -> ConfigObj:
        # create_empty=True：如果没有文件就创建空配置，encoding=utf-8
        return ConfigObj(str(self.path), encoding="utf-8", create_empty=True)

    def _save(self, cfg: ConfigObj) -> None:
        self.path.parent.mkdir(parents=True, exist_ok=True)
        # 原版 save_config 写法：
        #   _cfg.filename = str(CONF_PATH)  # 保险起见；如果构造时传了路径，这行可省
        #   _cfg.write()
        # 这里改为原子写入：先落盘到临时文件，再用 os.replace 覆盖，避免半写入状态。
        # 注意：ConfigObj 在设置了 encoding 时，write() 会写出 *bytes*；
        # 因此临时文件必须以二进制模式打开（wb），否则会报 TypeError: write() argument must be str, not bytes
        fd, tmp_name = tempfile.mkstemp(
            dir=str(self.path.parent), prefix=self.path.name + ".", suffix=".tmp"
        )
        try:
            with os.fdopen(fd, "wb") as tmp:
                cfg.write(tmp)
            os.replace(tmp_name, self.path)
        finally:
            # 若异常导致未替换成功，清理临时文件
            if os.path.exists(tmp_name) and not os.path.samefile(tmp_name, self.path):
                try:
                    os.remove(tmp_name)
                except OSError:
                    pass

    @staticmethod
    def _to_dict(obj: ConfigObj | Section | dict) -> dict[str, Any]:
        # 兼容原始 cfg_to_dict 的行为
        if isinstance(obj, (ConfigObj, Section, dict)):
            return {k: IniStore._to_dict(v) for k, v in obj.items()}
        return obj


# —— 使用示例 ——
if __name__ == "__main__":
    store = IniStore()  # 默认 ./config.ini

    # # 设默认键（迁移原注释；如果需要可以在首次写入前设置）
    # cfg = store._load()
    # cfg.setdefault("note", "")
    # cfg.setdefault("last_opened_at", "")
    # store._save(cfg)

    # 写入（与原示例等价）
    store.write("note_2", "第2次写入的文本")
    store.write("last_opened_at_2", store._utc_now_iso())
    store.write("note_3", "第3次写入的文本")

    # 批量写入
    store.write_many({
        "user": "俞",
        "env": "dev",
        "last_opened_at_3": store._utc_now_iso(),
    })

    # 读取
    cfg_all = store.load()  # -> dict
    print(cfg_all)

    # 批量读取
    subset = store.load(["note_2", "env", "missing_key"])  # -> {"note_2": ..., "env": ..., "missing_key": None}
    print(subset)
