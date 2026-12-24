# 视口导航（左侧窗口任务栏）

左侧常驻竖条列出系统里真实可以钉住的窗口：已钉住的在上，按分页在长卷里的纵向位置排（含放成独立窗口的、程序已退出的）；分隔线下是没钉住的。点已钉住的平滑跳到它的分页，点没钉住的先钉成分页再跳。右键菜单（菜单键、Shift+F10 也行）：钉成分页 / 跳转到分页、发送到 Hub、引用到 AI 对话。上下箭头、Home、End 在窗口间移动，Enter 或空格等于点击。分页本身（时钟、天气、记事本……）不在这里列。

## 宿主契约

- `layout.setHostInsets('navigation', {left: 54})` 预留左侧空间，避免竖条盖住参与排版的分页。预留、边界和窗口联动属于宿主；扩展不另写坐标算法。
- 竖条根节点和右键菜单都声明 `data-host-overlay`，由宿主 `hittest.js` 加入原生点击命中区域。
- 没钉住的窗口只读宿主快照 `winauto-host-snapshot` 的 `windows[]`（不自己枚举、不轮询）；钉住关系只读 `/stick.js` 的 `pinnedWindows()`，不按标题、exe 猜。钉住调 `stick.pinWindow(hwnd)`：只接受壳 `stick_list` 当前列出的窗口，验证器照常把关，已钉住的直接返回原分页。
- 跳转调宿主 `layout.navigateTo`，只使用 `winauto-navigation-start` / `winauto-navigation-end`：开始显示目标指示；完成才显示短暂到达描边；取消不展示到达成功。平滑运动、减少动态效果、中断与连续跳转取消由宿主实现。
- 发送到 Hub 在 `document` 上发 `winauto-hub-send-request {id, label}`，和分页「↗」走同一段 `web/hub.js`；没钉住的先钉住，因为 Hub 只收分页。
- 引用到 AI 对话在 `document` 上发可取消的 `winauto-chat-quote {text, window: {hwnd, pageId, title, exe}}`，接收方（AI 对话）`preventDefault` 表示收下；没人收就弹提示。扩展之间不互相 import。

## 验证

`test_browser.cjs` 用真实宿主 layout 和命中区收集代码跑 Edge 浏览器测试，`/stick.js` 换成桩（`pinnedWindows` / `pinWindow` 由测试控制），窗口名单用伪造的快照推进来。覆盖：名单分组和排序、分页与工具窗口不列、留白避让、命中区上报、点钉住的跳转和到达描边、点没钉住的只钉一次再跳、右键引用（有人收 / 没人收）、发送到 Hub 先钉住、钉不上的提示、窗口关掉后消失、滚轮中断、减少动态效果、键盘和菜单键、分页隐藏 / 恢复、短视口。真实钉住、程序图标和 Tauri 原生点击穿透没有覆盖，要在真机上看。

通过 `NODE_PATH` 提供 Playwright，`NAV_QA_DIR` 指定截图输出目录（本地，不入库）。

## 待决策气泡组件

`decisions.js` 提供 `createDecisionView({host,navigate,respond})`，通过 `setRequests` 接受权威待决策快照，字段为requestId/pageId/agentName/prompt/status/options（id/label）。新请求不抢焦点，Escape收起并把焦点交回数量按钮，选择提交期间禁止重复点击；传输返回成功不会自行消除请求，需权威快照确认结束。失败保留请求并允许重试；跳转复用宿主navigateTo。

`test_decisions.cjs`在真实Edge中验证无焦点抢占、实际长卷导航完成、确认前保留请求、失败重试、键盘收起/打开、目标失效、重复请求去重、文本注入防护、调用方原地修改快照、窄视口及销毁。截图和报告位于本地 `artifacts/navigation-qa/decisions*`（验收产物不入库）；该组件测试的请求与响应为模拟，不能单独作为后端入口闭环证据。

追加回归验证多个待决策请求互不影响、已结束请求的迟到失败不复活卡片、快照更新保留同一选项的键盘焦点、最后请求结束后返回先前输入框。请求ID应由权威后端唯一生成；组件不会依据局部提交结果代替请求状态。

`ui.js`现通过`decision_connector.js`生产接入后端。HTTP `decision_snapshot` 与 SSE `decision_requests`共享`{epoch,revision,requests}`，拒绝旧revision、已退休epoch及迟到HTTP结果；重连和成功提交后重新取快照。断线时禁用选项，直到有效权威状态恢复。`test_decision_connector.cjs`验证乱序、初始HTTP迟到、后端epoch变更、断线重连、SSE丢失后的响应补取、读取失败和销毁取消订阅。

原生PID53680已验证真实MCP创建→气泡/重载恢复→选择→MCP查询resolved/accept；第二条带pageId请求出现后保持输入，气泡跳转实际到目标分页，选择后MCP确认resolved/done。测试草稿未发送且已清除，正常退出无宿主/直接后台。详见本地 `artifacts/navigation-qa/native-decisions.md`（验收产物不入库）。断线/乱序仍以受控时序测试为依据，不声称原生人为断网。
