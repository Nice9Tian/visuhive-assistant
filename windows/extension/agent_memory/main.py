"""Agent 的分层记忆库。

系统提示只注入标题与短说明，避免记忆正文长期挤占上下文；Agent 确认相关后再通过
memory_read 读取正文。数据写入用户目录 agent_memories.json，扩展更新不会覆盖。

登录了 VisuHive 账号时，全部记忆作为保险箱里的一条（键 agent_memories）跨设备同步（MemorySync，
引擎在 visuhive_account 扩展）。两台机器都改过时按每条记忆合并：同一条取更新时间较新的；
删掉的记在 deleted 里（墓碑），另一台不会再把它带回来。
"""
from __future__ import annotations

import json
import threading
import uuid
from datetime import datetime

import events
import extensions
from paths import user_file
from registry import UserError, on_startup

DEFAULT_TITLE = "开机启动任务"
DEFAULT_SUMMARY = "程序启动时要执行和播报的默认事项，可自由修改。"
DEFAULT_CONTENT = (
    "每次自动化工具启动时，查看当前时间和 AI 记事本中的工作内容，"
    "生成一段简短、自然的启动问候与当前任务提示，并调用 speak 念出来。"
    "不要虚构天气、日程或尚未取得的数据；如果没有可提示的内容，只需简短问候。"
)
MAX_TITLE = 100
MAX_SUMMARY = 300
MAX_CONTENT = 100_000
# 墓碑最多留这么多条，再多丢掉最早的（只影响「很久以前删掉的记忆会不会被一台很久没开的机器带回来」）
MAX_DELETED = 2000
SYNC_KEY = "agent_memories"

_lock = threading.RLock()
_memories: list[dict] = []
_deleted: list[str] = []
_loaded = False


def _file():
    return user_file("agent_memories.json")


def _now():
    return datetime.now().isoformat(timespec="seconds")


def _clean(value, field, limit, required=True):
    value = str(value or "").strip()
    if required and not value:
        raise UserError(f"{field}不能为空")
    if len(value) > limit:
        raise UserError(f"{field}最多 {limit} 个字符")
    return value


def _default_memory():
    now = _now()
    return {"id": uuid.uuid4().hex[:10], "title": DEFAULT_TITLE, "summary": DEFAULT_SUMMARY,
            "content": DEFAULT_CONTENT, "created": now, "updated": now, "builtin": "startup"}


def _normalize(item):
    item = dict(item)
    return {"id": str(item.get("id") or uuid.uuid4().hex[:10]),
            "title": str(item.get("title") or "未命名记忆")[:MAX_TITLE],
            "summary": str(item.get("summary") or "")[:MAX_SUMMARY],
            "content": str(item.get("content") or "")[:MAX_CONTENT],
            "created": str(item.get("created") or _now()),
            "updated": str(item.get("updated") or item.get("created") or _now()),
            "builtin": str(item.get("builtin") or "")}


def _load():
    global _loaded, _memories, _deleted
    if _loaded:
        return
    try:
        payload = json.loads(_file().read_text(encoding="utf-8"))
        _memories = [_normalize(item) for item in payload.get("memories", []) if isinstance(item, dict)]
        _deleted = [str(d) for d in payload.get("deleted", []) if d]
        defaults = payload.get("defaults", {})
    except (OSError, ValueError, AttributeError):
        _memories, _deleted, defaults = [], [], {}
    # 只迁移一次。用户之后删除默认记忆时不会在每次启动被重新创建。
    if not defaults.get("startupMemory"):
        if not any(item["title"] == DEFAULT_TITLE for item in _memories):
            _memories.append(_default_memory())
        defaults["startupMemory"] = 1
        _write(defaults)
    _loaded = True


def _read_defaults():
    try:
        return json.loads(_file().read_text(encoding="utf-8")).get("defaults", {})
    except (OSError, ValueError, AttributeError):
        return {}


def _write(defaults=None):
    payload = {"version": 1, "defaults": defaults if defaults is not None else _read_defaults(),
               "memories": _memories, "deleted": _deleted}
    path = _file()
    tmp = path.with_suffix(".json.tmp")
    tmp.write_text(json.dumps(payload, ensure_ascii=False, indent=2), encoding="utf-8")
    tmp.replace(path)


def _publish():
    events.emit("agent_memory", {"memories": list_memories()})


def _save():
    with _lock:
        _write()
    _publish()
    sync = _sync_engine()
    if sync:
        sync.mark_dirty(SYNC_KEY)


# ---------------------------------------------------------------- 跨设备同步

def _sync_engine():
    """VisuHive 账号扩展的同步引擎；那个扩展没加载就是 None，记忆照样只存本机。"""
    try:
        return getattr(extensions.module("visuhive_account"), "sync", None)
    except UserError:
        return None


def _is_untouched_default(item):
    return (item.get("builtin") == "startup" and item.get("title") == DEFAULT_TITLE
            and item.get("summary") == DEFAULT_SUMMARY and item.get("content") == DEFAULT_CONTENT)


def merge_memories(local: dict, remote: dict) -> dict:
    """两台机器都改过记忆时合并：同一条取更新时间较新的；任何一边删掉的都不留；
    「开机启动任务」两边各自生成过一份时只留较新的那份。"""
    deleted = set(local.get("deleted", [])) | set(remote.get("deleted", []))
    by_id: dict[str, dict] = {}
    for item in list(local.get("memories", [])) + list(remote.get("memories", [])):
        item = _normalize(item)
        if item["id"] in deleted:
            continue
        current = by_id.get(item["id"])
        if current is None or item["updated"] > current["updated"]:
            by_id[item["id"]] = item
    startups = sorted((m for m in by_id.values() if m["builtin"] == "startup"), key=lambda m: m["updated"])
    for older in startups[:-1]:
        by_id.pop(older["id"])
    defaults = dict(remote.get("defaults") or {})
    for key, value in (local.get("defaults") or {}).items():
        defaults[key] = max(value, defaults.get(key, value))
    return {"memories": sorted(by_id.values(), key=lambda m: m["id"]),
            "deleted": sorted(deleted)[-MAX_DELETED:], "defaults": defaults}


class MemorySync:
    """全部 Agent 记忆是保险箱里的一条。接口见 visuhive_account 扩展的 vh_sync.py 文件头。"""
    order = 20

    def export(self):
        with _lock:
            _load()
            return {"memories": sorted((dict(m) for m in _memories), key=lambda m: m["id"]),
                    "deleted": sorted(_deleted), "defaults": _read_defaults()}

    def apply(self, payload):
        global _memories, _deleted
        with _lock:
            _load()
            _memories = [_normalize(m) for m in payload.get("memories", []) if isinstance(m, dict)]
            _deleted = [str(d) for d in payload.get("deleted", []) if d]
            _write(dict(payload.get("defaults") or _read_defaults()))
        _publish()

    def resolve(self, local, remote):
        return merge_memories(local, remote)

    def is_empty(self, payload):
        """新装的机器上只有那条没动过的默认记忆：直接用别的机器的，不合并出两条「开机启动任务」。"""
        memories = payload.get("memories", [])
        return not payload.get("deleted") and all(_is_untouched_default(m) for m in memories)

    def on_remote_deleted(self):
        return False


def _find(memory_id):
    memory_id = str(memory_id or "")
    item = next((item for item in _memories if item["id"] == memory_id), None)
    if item is None:
        raise UserError(f"没有这条记忆：{memory_id}")
    return item


def _public(item, include_content=False):
    keys = ("id", "title", "summary", "created", "updated", "builtin")
    result = {key: item.get(key, "") for key in keys}
    if include_content:
        result["content"] = item.get("content", "")
    return result


def list_memories():
    with _lock:
        _load()
        return [_public(item) for item in sorted(_memories, key=lambda value: value.get("updated", ""), reverse=True)]


def get_memory(memory_id):
    with _lock:
        _load()
        return _public(_find(memory_id), include_content=True)


def create(title, summary, content=""):
    item = {"id": uuid.uuid4().hex[:10], "title": _clean(title, "标题", MAX_TITLE),
            "summary": _clean(summary, "短说明", MAX_SUMMARY),
            "content": _clean(content, "正文", MAX_CONTENT, required=False),
            "created": _now(), "updated": _now(), "builtin": ""}
    with _lock:
        _load()
        _memories.append(item)
    _save()
    return _public(item, include_content=True)


def update(memory_id, title=None, summary=None, content=None):
    with _lock:
        _load()
        item = _find(memory_id)
        if title is not None:
            item["title"] = _clean(title, "标题", MAX_TITLE)
        if summary is not None:
            item["summary"] = _clean(summary, "短说明", MAX_SUMMARY)
        if content is not None:
            item["content"] = _clean(content, "正文", MAX_CONTENT, required=False)
        item["updated"] = _now()
        result = _public(item, include_content=True)
    _save()
    return result


def delete(memory_id):
    with _lock:
        _load()
        item = _find(memory_id)
        _memories.remove(item)
        # 墓碑：另一台机器同步时不会把它带回来
        _deleted.append(item["id"])
        del _deleted[:-MAX_DELETED]
        result = _public(item, include_content=True)
    _save()
    return result


def catalog_prompt():
    """给系统提示的轻量目录；有意不返回正文。"""
    memories = list_memories()
    if not memories:
        return "\n\nAgent 记忆目录：暂无记忆。"
    lines = ["\n\nAgent 记忆目录（这里只提供标题和短说明；相关时用 memory_read 按 id 读取正文）："]
    lines.extend(f"- {item['id']}｜{item['title']}：{item['summary']}" for item in memories)
    return "\n".join(lines)


@on_startup
def initialize_memory():
    """正常程序启动时先完成默认数据迁移，使随后启动计划必定能看到记忆目录；读完再登记跨设备同步。"""
    with _lock:
        _load()
    sync = _sync_engine()
    if sync:
        sync.register(SYNC_KEY, MemorySync(), owner="agent_memory")   # 本扩展卸下时引擎撤掉这条登记


# UI 命令
def memory_list():
    return {"memories": list_memories()}


def memory_get(id=""):
    return get_memory(id)


def memory_create(title="", summary="", content=""):
    return create(title, summary, content)


def memory_update(id="", title=None, summary=None, content=None):
    return update(id, title, summary, content)


def memory_delete(id=""):
    return delete(id)


def _register_tools():
    mcp = extensions.module("mcp")

    @mcp.tool("create_memory", "创建一条 Agent 记忆。标题和短说明会进入上下文目录，正文只在需要时读取。",
              {"title": {"type": "string", "description": "简短标题"},
               "summary": {"type": "string", "description": "一句话短说明，不要复制完整正文"},
               "content": {"type": "string", "description": "完整记忆正文"}},
              ["title", "summary", "content"], access="write", targets=["panel:table"])
    def create_memory(title, summary, content):
        item = create(title, summary, content)
        return f"已创建记忆 {item['id']}：{item['title']}"

    @mcp.tool("memory_list", "列出 Agent 记忆的标题、短说明和 id（不读取正文）",
              access="read", targets=["panel:table"])
    def memory_list_tool():
        memories = list_memories()
        return "还没有记忆" if not memories else "\n".join(
            f"- {item['id']}｜{item['title']}：{item['summary']}" for item in memories)

    @mcp.tool("memory_read", "按 id 读取一条 Agent 记忆的完整正文",
              {"id": {"type": "string", "description": "memory_list 或系统提示目录里的记忆 id"}},
              ["id"], access="read", targets=["panel:table"])
    def memory_read(id):
        item = get_memory(id)
        return f"# {item['title']}\n\n短说明：{item['summary']}\n\n{item['content']}"

    @mcp.tool("memory_update", "修改一条 Agent 记忆；未提供的字段保持不变。",
              {"id": {"type": "string"}, "title": {"type": "string"},
               "summary": {"type": "string"}, "content": {"type": "string"}},
              ["id"], access="write", targets=["panel:table"])
    def memory_update_tool(id, title=None, summary=None, content=None):
        item = update(id, title, summary, content)
        return f"已更新记忆 {item['id']}：{item['title']}"

    @mcp.tool("memory_delete", "删除一条 Agent 记忆",
              {"id": {"type": "string"}}, ["id"], access="write", targets=["panel:table"])
    def memory_delete_tool(id):
        item = delete(id)
        return f"已删除记忆 {item['id']}：{item['title']}"


_register_tools()
