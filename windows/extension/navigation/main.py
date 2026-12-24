"""Viewport navigation UI consumes the host layout API; no separate coordinates.

也注册成组件 Navigation（be_read / go）：读的是导航条显示的那串锚点（宿主快照里可见的分页，按纵向位置排），
跳转走宿主统一的 viewport_navigate，和点锚点同一条路。"""
import core
import extensions
from registry import UserError


def anchors():
    snapshot = core.host_snapshot()
    pages = [page for page in snapshot.get("pages", []) if page.get("visible") is not False]
    rect = lambda page: page.get("rect") or {}
    pages.sort(key=lambda page: (rect(page).get("y", 0), rect(page).get("x", 0), str(page.get("id", ""))))
    return {"anchors": [{"id": page.get("id"), "label": page.get("label"), "folded": bool(page.get("folded"))}
                        for page in pages],
            "viewport": snapshot.get("viewport", {})}


def _register_tools():
    try:
        mcp = extensions.module("mcp")
    except UserError:   # 单独 import 本文件测试时没有 MCP
        return

    @mcp.tool("navigation_anchors", "读取视口导航条上的锚点：可见分页按纵向位置排好的 id、名字、是否折叠，以及当前视口",
              access="read", component="Navigation", method="be_read")
    def navigation_anchors():
        return anchors()

    @mcp.tool("navigation_go", "平滑滚到某个分页（和点导航条上的锚点一样）；分页 id 用 navigation_anchors 查",
              {"widget_id": {"type": "string", "description": "分页 id"}}, ["widget_id"],
              access="use", target_arg="widget_id",
              component="Navigation", method="go", describe="滚到分页 {widget_id}")
    def navigation_go(widget_id):
        return core.viewport_navigate(widget_id, "smooth")


_register_tools()
