# WebView（webview）· 机制

二级：`../extension_features/webview.md`。详细契约：`../../extension/README.md`「通用原生 WebView」和「WebView 子插件」；YouTube Music：`../../extension/webview/plugins/ytmusic/README.md`。

## 文件

- `main.py`：WebBrowser 子分页与网址的持久模型（`webviews.json`）；启动扫描 `plugins/*/plugin.ini` 并校验（`webview` 契约版本 1.0.0、精确 host、文件不出子插件文件夹、组件名和 host 不重复）；把适配器交给前端；把子插件组件登记进 MCP（实例 = 网址属于该适配器的分页，方法映射到页面脚本动作，工具名 `<id>_<方法>`，`target_arg = page_id`）；保存适配器上报的完整状态（`be_read` 用）并 `state_changed` 更新摘要；声音状态 `webview_audio_state` → `state_changed("WebView", pageId, {audio})`。
- `ui.js`：每个分页一条记录；把分页位置同步给壳（`webview_page_layout`）；后台展开时在窗口外 `OFFSCREEN = [-30000, -30000, 1280, 800]` 建网页、等适配器报到（`WARM_TIMEOUT_MS = 20000`）；折叠时每 2 秒对有适配器的分页发 `__report` 要状态；`init` 时 `call("webview_adapters")` 再逐个 `invoke("webview_register_adapter")`；按适配器 id 动态 import 呈现组件并 `mount()`；「…」浮层挂在 `body` 且 `data-host-overlay`；响应 `/resource_saver.js`：开着时 `closeNative`（分页和网址都留着，正在出声的按请求保留，Agent 调方法得到明确错误），撤销后看得见的马上建回、原来后台跑着的在窗口外建回。
- `plugins/ytmusic/`：`plugin.ini`（组件 `YouTubeMusic`，host `music.youtube.com`，字段 title / artist / artwork / playing / volume，4 KB，方法 `be_read / play / pause / toggle / next / previous / set_volume`）、`page.js`（经 `adapter.report / handle / onReport`）、`mini.js` / `mini.css`（折叠态呈现组件，超过 6 秒无回报禁用并标过期）。

## 壳那半边（`shell/src-tauri/src/webview_host.rs`）

pageId 是稳定身份，原生 label 是哈希；只允许带 host 的 HTTP(S)，新窗口一律拒绝，远端页不继承主界面 capability。`webview_register_adapter`（同 id 重登记替换，一个 host 只属一个适配器；创建子网页时注入离站确认守卫和各适配器脚本，外壳限定 `location.hostname` 精确等于声明的 host 才运行）、`webview_adapter_report`（远端页唯一能调的命令；校验当前网址属于该适配器、文档代次、字段白名单、大小上限）、`webview_adapter_action`（5 秒超时）。导航开始和关闭分页时发空状态清空。

## 命令与工具

命令 `webview_list / create / update / delete / request_navigate / read_result / adapters / adapter_state / audio_state / adapter_result`。工具 `webview_pages`（read）和子插件的 `ytmusic_*`（走 Tag 门阀）。

## 测试

`test_browser.cjs`（假子插件覆盖核心的适配器登记、按 id 挂呈现组件、隐藏页主动要状态、状态转摘要、动态创建和原生关闭契约）、`test_warm_browser.cjs`、`test_resource_saver_browser.cjs`；`plugins/ytmusic/test_multi_browser.cjs`。
- MCP 组件 `WebBrowser`（ini `[component]`）：`webview_pages` = `be_read`，`webview_read` = `read`，`webview_open_url` = `open_url`（都用 `page_id` 参数指分页，不做多实例）。子插件组件（如 `YouTubeMusic`）另外登记。
