"""AI 对话的附件：页面上传（选文件、粘贴截图）或拖进来的文件，存到用户数据目录，发消息时转成模型能看的内容。

  图片（png / jpg / gif / webp / bmp）  → 图片块，太大先缩到长边 1600、转 JPEG，省流量也省 token
  文本类（代码、markdown、csv、json……） → 文字块，内容放进代码块里，超过 MAX_TEXT 字截断
  其他（pdf、压缩包……）                 → 文字块，只告诉模型文件名、大小、保存位置

内部块格式（ai_client 再换成各家的格式）：
  {"type": "image", "media_type": "image/jpeg", "data": base64, "name": 文件名}
  {"type": "text", "text": ..., "attachment": 文件名}
"""
from __future__ import annotations

import base64
import io
import json
import re
import uuid
from pathlib import Path

from paths import user_file
from registry import UserError

MAX_BYTES = 20 * 1024 * 1024
MAX_TEXT = 60_000
MAX_SIDE = 1600
IMAGE_TYPES = {".png": "image/png", ".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".gif": "image/gif",
               ".webp": "image/webp", ".bmp": "image/bmp"}
TEXT_SUFFIXES = {".txt", ".md", ".markdown", ".csv", ".tsv", ".json", ".jsonl", ".yaml", ".yml", ".toml", ".ini", ".cfg",
                 ".log", ".xml", ".html", ".htm", ".css", ".js", ".mjs", ".ts", ".tsx", ".jsx", ".py", ".rs", ".c", ".h",
                 ".cpp", ".hpp", ".cs", ".java", ".kt", ".go", ".rb", ".php", ".sh", ".ps1", ".bat", ".cmd", ".sql", ".tex",
                 ".srt", ".vtt"}


def _dir() -> Path:
    d = user_file("ai_attachments", "x").parent
    return d


def _safe_name(name: str) -> str:
    name = re.sub(r'[\\/:*?"<>|\x00-\x1f]', "_", str(name or "附件")).strip() or "附件"
    return name[-120:]


def _describe(item: dict) -> dict:
    return {k: item[k] for k in ("id", "name", "kind", "size", "mime")}


def save(name: str, data: bytes, mime: str = "") -> dict:
    if len(data) > MAX_BYTES:
        raise UserError(f"附件「{name}」超过 {MAX_BYTES // 1024 // 1024}MB")
    name = _safe_name(name)
    suffix = Path(name).suffix.lower()
    kind = "image" if suffix in IMAGE_TYPES or mime.startswith("image/") else "text" if _looks_text(suffix, mime, data) else "file"
    aid = uuid.uuid4().hex[:16]
    path = _dir() / f"{aid}__{name}"
    path.write_bytes(data)
    item = {"id": aid, "name": name, "kind": kind, "size": len(data), "mime": mime or IMAGE_TYPES.get(suffix, ""),
            "path": str(path)}
    path.with_name(f"{aid}.json").write_text(json.dumps(item, ensure_ascii=False), encoding="utf-8")
    return _describe(item)


def _looks_text(suffix, mime, data) -> bool:
    if suffix in TEXT_SUFFIXES or mime.startswith("text/") or mime in ("application/json", "application/xml"):
        return True
    head = data[:4096]
    if b"\x00" in head:
        return False
    try:
        head.decode("utf-8")
        return bool(head)
    except UnicodeDecodeError as e:
        return e.start >= len(head) - 4   # 截断在多字节字符中间


def _load(aid: str) -> dict:
    if not re.fullmatch(r"[0-9a-f]{16}", str(aid)):
        raise UserError("附件 id 不对")
    try:
        return json.loads((_dir() / f"{aid}.json").read_text(encoding="utf-8"))
    except (OSError, ValueError):
        raise UserError("附件不见了，请重新添加")


def upload(name="", mime="", data=""):
    """页面上传：data 是 base64。"""
    try:
        raw = base64.b64decode(str(data), validate=True)
    except ValueError:
        raise UserError("附件内容不是合法的 base64")
    return save(name, raw, str(mime or ""))


def from_path(path=""):
    """拖进窗口的文件（壳给的是路径）。"""
    p = Path(str(path))
    if not p.is_file():
        raise UserError(f"只能添加文件：{path}")
    if p.stat().st_size > MAX_BYTES:
        raise UserError(f"附件「{p.name}」超过 {MAX_BYTES // 1024 // 1024}MB")
    return save(p.name, p.read_bytes(), IMAGE_TYPES.get(p.suffix.lower(), ""))


def _image_block(item) -> dict:
    data = Path(item["path"]).read_bytes()
    media = item["mime"] if item["mime"] in ("image/png", "image/jpeg", "image/gif", "image/webp") else ""
    try:
        from PIL import Image
        with Image.open(io.BytesIO(data)) as im:
            too_big = max(im.size) > MAX_SIDE or len(data) > 1_500_000
            if too_big or not media:
                im = im.convert("RGB")
                im.thumbnail((MAX_SIDE, MAX_SIDE))
                buf = io.BytesIO()
                im.save(buf, "JPEG", quality=88)
                data, media = buf.getvalue(), "image/jpeg"
    except Exception as e:
        if not media:
            raise UserError(f"图片「{item['name']}」打不开：{e}")
    return {"type": "image", "media_type": media, "data": base64.b64encode(data).decode("ascii"), "name": item["name"]}


def image_from_path(path="") -> dict:
    """内部可信快照路径 → 模型图片块；不复制文件，也不创建用户附件记录。"""
    target = Path(str(path or ""))
    if not target.is_file():
        raise UserError("Hub 截图文件不存在")
    size = target.stat().st_size
    if size > MAX_BYTES:
        raise UserError("Hub 截图超过附件大小限制")
    return _image_block({"path": str(target), "name": target.name, "mime": IMAGE_TYPES.get(target.suffix.lower(), ""), "size": size})


def for_cli(ids) -> tuple[list[dict], list[str]]:
    """CLI 路线：CLI 的提示词只能是文字，图片给路径（Codex 用 -i 附上，Claude / agy 用读文件工具去看）。
    返回 (文字块, 图片路径)；文字块里图片也留一句说明，界面显示附件名用。
    说明里不写原路径：原文件在工作区外，CLI 读不了；各路线会把图片复制进工作区，再在提示里给出副本路径。"""
    texts, images = [], []
    for aid in ids or []:
        item = _load(aid)
        if item["kind"] == "image":
            images.append(item["path"])
            texts.append({"type": "text", "attachment": item["name"],
                          "text": f"用户附上了图片「{item['name']}」（见消息末尾的附件图片）。"})
        else:
            texts += blocks([aid])
    return texts, images


def blocks(ids) -> list[dict]:
    """发消息时：附件 id → 内容块。"""
    out = []
    for aid in ids or []:
        item = _load(aid)
        if item["kind"] == "image":
            out.append(_image_block(item))
        elif item["kind"] == "text":
            text = Path(item["path"]).read_bytes().decode("utf-8", "replace")
            note = ""
            if len(text) > MAX_TEXT:
                text, note = text[:MAX_TEXT], f"\n（只截取了前 {MAX_TEXT} 字）"
            out.append({"type": "text", "attachment": item["name"],
                        "text": f"附件「{item['name']}」的内容：\n```\n{text}\n```{note}"})
        else:
            out.append({"type": "text", "attachment": item["name"],
                        "text": f"用户附上了文件「{item['name']}」（{item['size']} 字节），内容无法直接读取，文件保存在 {item['path']}。"})
    return out
