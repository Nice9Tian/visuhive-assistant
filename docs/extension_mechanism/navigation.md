# 视口导航（navigation）· 机制

二级：`../extension_features/navigation.md`。详细：`../../extension/navigation/README.md`。链路：`../agent_mechanism/host_snapshot.md`、`../agent_mechanism/decisions.md`、`../agent_mechanism/hub.md`。

## 窗口名单

- `ui.js`：`layout.setHostInsets('navigation', {left: 54})` 预留左侧空间；根节点和右键菜单都标 `data-host-overlay` 进原生命中区。
- 没钉住的窗口来自宿主快照 `winauto-host-snapshot` 的 `windows[]`（`web/main.js` 每 3 秒和每次排版变化上报一次）：`attachable` 的，加上 `minimized && visible && !toolWindow && !owned && !cloaked && title` 的；`managed` 的跳过。
- 钉住的窗口来自 `/stick.js` 的 `pinnedWindows()`（`pageId / hwnd / label / title / exe / released / dead`），去掉 `stick:home`、去掉分页 `visible` 为假的，按 `layout.snapshot()` 的 `rect.y`、`rect.x` 排。钉住名单里出现过的 `hwnd` 不再列进没钉住的那组。
- 状态：`pinned`、`released`（独立窗口）、`offline`（程序没在运行）、`free`（没钉住），写在按钮的 `data-state` 上。程序图标用宿主的 `/stick/icon?exe=`，取不到换通用窗口图标。
- `layout.onApply`、快照事件、`winauto-stick-ready` 都触发重建；按钮按 key（钉住的用分页 id，没钉住的用 `hwnd:<句柄>`）复用，保留键盘焦点。

## 动作

- 点击：有分页的调 `layout.navigateTo`；没分页的先 `stick.pinWindow(hwnd)`（只接受壳 `stick_list` 当前列出的窗口，验证器照常把关），拿到分页 id 再跳。同一个 key 钉住期间再点不重复钉。
- 只用 `winauto-navigation-start / end`：开始显示目标指示，`completed` 才显示到达描边，`canceled` 不显示。平滑运动、减少动态效果、中断和连续跳转的取消都在宿主。
- 发送到 Hub：确保有分页后，在 `document` 上发 `winauto-hub-send-request {id, label}`，和分页「↗」按钮、`desktop_hub_send` 走同一段 `web/hub.js`。
- 引用到 AI 对话：在 `document` 上发可取消的 `winauto-chat-quote`，`detail = {text, window: {hwnd, pageId, title, exe}}`；`text` 两行：`窗口：<标题>`、`程序 <exe 名>，hwnd <句柄>，分页 <id>`（没钉住写「还没钉住」）。接收方 `preventDefault` 表示收下，没人收就弹提示。接收方见 `ai_voice.md`。

## 决策气泡

- `decisions.js`：`createDecisionView({host, navigate, respond})`，`setRequests` 接受权威快照（requestId / pageId / agentName / prompt / status / options）；新请求不抢焦点，Esc 收起并把焦点交回数量按钮；提交期间禁止重复点击；传输成功不自行消除请求，等权威快照确认。
- `decision_connector.js`：HTTP `decision_snapshot` 与 SSE `decision_requests` 共享 `{epoch, revision, requests}`，拒绝旧 revision、已退休 epoch、迟到的 HTTP 结果；重连和成功提交后重新取快照；断线禁用选项。

## 测试

`test_browser.cjs`（`/stick.js` 换成桩，窗口名单用伪造的快照推进来）、`test_decisions.cjs`、`test_decision_connector.cjs`、`test_hub_visual.cjs`；`NODE_PATH`、`NAV_QA_DIR`。
- MCP（`requires = mcp`，组件 `Navigation`，`main.py`）：`navigation_anchors`（read，`be_read`：`core.host_snapshot()` 里可见的分页按 `rect.y`、`rect.x`、id 排序，附视口）、`navigation_go`（use，`go`，`target_arg = widget_id` 过 Tag 门阀，调 `core.viewport_navigate(widget_id, "smooth")`，和点锚点同一条事件）。
