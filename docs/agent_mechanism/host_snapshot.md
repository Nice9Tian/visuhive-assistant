# 宿主快照与视口导航

代码：`backend/core.py`（`host_snapshot_update / host_snapshot / viewport_navigate / component_states`）、`backend/registry.py`（组件状态摘要）、`web/layout.js`（上报与导航）、`shell/src-tauri/src/telemetry.rs`（遥测）。

## 快照是什么

页面在分页排版、滚动、窗口变化时上报一份 `{pages, windows, viewport}`，后台保存最近一份，并上组件的状态摘要，广播窗口事件 `winauto-host-snapshot`。

| 字段 | 内容 |
|---|---|
| `pages[]` | `id`（稳定分页标识，导航和权限绑定都用它）、`label`、`rect`（主画布内 CSS 像素）、`agentAccess`（Tag）、`state`（组件状态摘要，按分页 id 合并）、`nativeWindow {hwnd, pid}`（钉住的窗口）、`managed` |
| `windows[]` | 壳只读枚举的系统窗口；钉住的带 `pageId` 和 `resources`（遥测） |
| `viewport` | 当前纵向滚动位置和可视区域 |

扩展、Agent（`desktop_snapshot`）、前端读的是同一份。扩展不要自己维护另一套桌面坐标；分页和窗口的映射来自 stick 状态机的真实关系，不得用标题、exe 自行猜。

## 组件状态摘要

`registry.set_component_state(组件, 实例 id, 摘要)`（扩展经 `mcp.state_changed` 调）：存最新摘要、广播 SSE `component_state`；实例 id 等于某个分页 id 时并进 `pages[].state`。摘要上限 4 KB，只放小结论（如 `{"audio": "playing"}`），完整内容由组件的 `be_read()` 提供。流光只读 `pages[].state.audio` 之类的字段。

## 视口导航

系统级跳转统一调 `viewport_navigate(widget_id, behavior)`（页面、MCP 的 `desktop_navigate`、决策气泡的「跳转」都走它），不复制滚动坐标。前端 `navigateTo` 在目标分页上依次冒泡 `winauto-navigation-start` 与 `winauto-navigation-end`（`status` 为 `completed` 或 `canceled`）；滚轮、触摸、滚动键会取消进行中的平滑导航；系统开了「减少动态效果」时实际 `behavior` 为 `auto`。

## 进程遥测

钉住窗口的资源由宿主统一采样，扩展不各自扫全机。页面每秒广播 `winauto-process-telemetry`：每个进程的 `pid / alive`、CPU、工作集、GPU、音频（`hasSession / sessionActive / peak / playing`）。每个维度带 `available` 与 `reason`；第一次 CPU/GPU 采样是 `warming-up`，不可用不能当作零。折叠或后台隐藏的钉住窗口仍参与采样。同一对象合并进快照里对应窗口的 `resources`。

端到端探针：`shell/src-tauri` 下 `cargo run --bin telemetry_probe -- --samples 3 --interval-ms 1000 PID`，只采样，不动窗口。

## 宿主 overlay

导航条、状态条这类固定在桌面边缘的东西，从 `/layout.js` 调 `setHostInsets(source, {left, top, right, bottom})` 占位，卸载时传 `null`；多个来源按每个方向的最大值合并。根节点标 `data-host-overlay` 才进原生命中区。受管分页在默认生成、恢复、拖动、吸附时避开有效 inset。
