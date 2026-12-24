# WebView（webview）· 产品功能

一级：`../extension_user_workflow/webview.md`。三级：`../extension_mechanism/webview.md`。

- 创建任意个 WebBrowser 子分页，每个保存多个网址；只允许带域名的 http(s)，新窗口请求拒绝，远端网页不继承主界面权限。现有。
- 每个分页的机器人图标即 Tag 权限：关着 Agent 只读，开着允许操作。现有。
- 网站专用能力做成子插件，核心和壳不认具体网站；现有子插件：YouTube Music（折叠态迷你播放器，Agent 可播放 / 暂停 / 切歌 / 调音量）。现有。
- 播放器状态只按网页回报显示，超时禁用并标过期。现有。
- 响应省资源请求：游戏模式开着时关掉网页，正在出声的保留，撤销后重建。现有。
- Agent 能列出网页分页、读网页此刻的内容、让分页打开网址（组件 `WebBrowser`：`be_read`、`read`、`open_url`）；子插件方法 `<id>_<方法>` 走 Tag 门阀。现有。
