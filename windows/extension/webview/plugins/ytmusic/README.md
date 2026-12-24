# YouTube Music（WebView 子插件）

2026-09-22 起 YouTube Music 是 WebView 的子插件（架构收口第 4 步），不再是独立扩展 `extension/ytmusic`，
壳里也不再有它的专用脚本和命令。本文件夹：

- `plugin.ini`：组件 `YouTubeMusic`、精确 host `music.youtube.com`、上报字段白名单（title / artist / artwork /
  playing / volume）与 4KB 上限、方法 `be_read` / `play` / `pause` / `toggle` / `next` / `previous` / `set_volume`；
- `page.js`：由旧壳的 `webview_music.js` 迁来，壳包上「host 精确匹配才运行」的外壳后注入；经 `adapter.report()`
  上报、`adapter.handle()` 执行动作；
- `mini.js` / `mini.css`：折叠态迷你播放器（presenter），由 WebView 核心按适配器 id 动态 import 并 `mount()`；
- `test_multi_browser.cjs`：呈现组件多分页检查 + `page.js` 在模拟播放器页面里的上报与动作。

通用契约（清单格式、壳的适配器通道、状态摘要）见 `extension/README.md`「WebView 子插件」。
事件和命令统一用通用名：`webview-page-state`（`adapter = "ytmusic"`）、`webview-adapter-state`、
`webview_adapter_action`；旧的 `webview-music-state`、`webview_music_control`、`webview_music_poll` 已删除。

播放按钮只根据页面回报改变图标与辅助技术名称；命令失败不先切换图标。
封面加载失败时隐藏图片；重复回报同一失败 URL 不会重新露出破图。
不支持原生命令的环境禁用控件，音量事件不会改变本地显示或发出无效请求。

## 2026-09-20 真实外部页面反馈

通过独立内置浏览器标签访问 https://music.youtube.com/，首页明确显示登录入口，未登录。
从首页选择 [a thousand years](https://music.youtube.com/watch?v=TA1W-pHNKl8&list=RDAMVMTA1W-pHNKl8)。
先观察到赞助商广告及“视频将在广告结束后播放”，广告结束后控制栏显示：

- 曲目：a thousand years；歌手：Christina Perri。
- 播放状态按钮为“暂停”，进度从 0:04 继续前进。
- 点击暂停后按钮变为“播放”，观察到进度 0:10 / 4:46。

未登录、未选择试订、未点赞或操作个人媒体库。测试结束后关闭本轮新建标签。
因此空状态文案改为“展开分页，选择一首歌”，不再把登录描述为播放前提。
广告阶段不能当作目标曲目已开始播放的证据，也不能把广告标题误认为目标曲目标题。

这是实际外部网页验证；后续隔离宿主轮次又验证了 WinAuto 内嵌 WebView 的
注入脚本、状态桥与迷你播放器整条链路，见下文。外部浏览器播放结果本身不曾被
当作真实宿主验收的替代品。

## 本地回归

`test_multi_browser.cjs` 用 Edge 与模拟的 WebView 核心 / 壳检查双实例、pageId 路由、失败命令
不改变已确认状态、辅助技术名称、破图、宽窄布局、导航清理、仿冒域名（壳不给 adapter）不激活、
过期禁用和销毁；再在模拟的播放器页面里跑 `page.js`，确认上报字段恰好是清单白名单、各动作可执行、
未知动作报错、状态不变不重复上报、文档代次未就绪时补发。`extension/webview/test_browser.cjs` 用假子插件
覆盖核心的适配器登记、按 id 挂呈现组件、隐藏页主动要状态、状态转后台摘要、动态创建和原生关闭契约。
运行时设置 `NODE_PATH` 为包含 Playwright 的目录；证据目录为本地 `artifacts/ytmusic-qa`（验收产物不入库）。这些回归使用模拟
传输，和下面的真实宿主证据分别记录。

## 通用 WebView 多分页 Music 组件

`mini.js` 的 `mount({host,pageId,adapter,send,onError})` 提供可独立挂载、销毁的子组件（样式由核心按清单的 `style` 加载）。核心把 `webview-page-state` 转成 `setPageState()`，`adapter` 等于 `ytmusic` 才显示；把 `webview-adapter-state` 转成 `update()`；控制经 `send(action, args)` 走 `webview_adapter_action` 并携带 pageId。仅在父分页折叠时展示，移除分页时核心调用返回对象的 `dispose()`。

播放和音量均以回报为准；active=false、离开音乐域名或新导航清空状态。超过六秒没有状态回报会停用控制并明确显示过期，不延续播放动画。破图使用音符占位，窄分页把控制移至曲目下方，音量采用可键盘操作的原生滑条。组件不建立单独的 Agent 权限来源。

2026-09-20 `test_multi_browser.cjs` 在真实 Edge 中通过上述检查。已查看
`multi-player.png`，证据 `multi-report.json` 明确使用模拟原生传输。

同日隔离原生宿主已运行四轮现场验证，完整过程见
本地 `artifacts/ytmusic-qa/native-webview-attempt.md`（验收产物不入库）。第三轮通过真实曲目元数据、折叠
十一秒保持健康状态、迷你暂停、音量 100%→50%、Example 与音乐网址往返清除
旧状态及正常退出。第四轮又验证暂停后恢复：真实网页进度从 0:38 前进到 0:44，
并报告音频正在播放；普通网页折叠尺寸正确缩回标题栏。

第四轮随后出现菜单无法再次打开和普通关闭未退出；当时辅助技术焦点仍指向旧的
独立 Music 原生网页，且测试桌面另有窗口覆盖，因此该观测不能单独证明因果。
旧独立分页、`ytm_*` 命令、独立远端 capability 已在下一版移除；最终对照轮次用
相同步骤验证统一 WebView 版本，避免把假设写成结论。

第五轮已验证动态折叠高度与恢复播放，但离站后根窗口disabled仍复现；第六轮加入隐藏网页离站确认处理后，菜单、真实Example导航和正常退出均通过。第七轮两原生音乐分页均进入真曲目：暂停A与音量改为50%不影响B（100%，实际进度2:18→2:28），删除A后B仍可控制，正常退出无宿主/直接后台残留。音乐单页及双页原生链路已通过；WebView整体仍须完成专项要求的左上菜单与保存页面/设置层级。

第八/九轮补齐左上菜单与保存网址→网页设置层级，并修复普通网页折叠后下拉裁切：菜单挂到body固定浮层，原生截图与设置点击验证通过，第九版正常退出后无宿主/直接后台。CHECK6.2现已完成，完整历史证据仍保留在原生验收记录中。
