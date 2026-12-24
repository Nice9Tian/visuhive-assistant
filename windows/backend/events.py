"""后台 → 界面的事件推送。任何线程里调用 emit() 都会发给所有打开的页面。"""
from __future__ import annotations

import json
import queue
import threading

_subscribers: list[queue.Queue] = []
_lock = threading.Lock()
# 还没有页面连上时发出的消息框（例如启动阶段恢复输入法失败），首个页面连上后补发
_backlog: list[str] = []
_BACKLOG_EVENTS = {"notify"}


def emit(event: str, data=None):
    msg = json.dumps({"event": event, "data": data}, ensure_ascii=False, default=str)
    with _lock:
        if not _subscribers and event in _BACKLOG_EVENTS:
            _backlog.append(msg)
            del _backlog[:-20]
        for q in _subscribers:
            q.put(msg)


def subscribe() -> queue.Queue:
    q: queue.Queue = queue.Queue()
    with _lock:
        for msg in _backlog:
            q.put(msg)
        _backlog.clear()
        _subscribers.append(q)
    return q


def unsubscribe(q: queue.Queue):
    with _lock:
        if q in _subscribers:
            _subscribers.remove(q)
