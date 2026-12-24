# 录音机（recorder）· 机制

二级：`../extension_features/recorder.md`。

> 2026-12-01 按实际做法改写。代码：`../../extension/recorder/`（`main.py`、`ui.js`、`dialog.html`、`style.css`），壳：`../../shell/src-tauri/src/media_permission.rs`。

## 入口

- `[button.recorder]`：`label = 录音机`，`dialog = recorder`，`active_state = recorder_recording`，`active_label = 正在录音`；`[web] html = dialog.html`（宿主 `dlg wide`，内容包 `.dlg-body`）。没有 `panel`。按钮换位、显示 / 隐藏走宿主对所有扩展按钮的现成机制。
- `recorder_recording` 由后台设：`recorder_begin` 置真，`recorder_finish` / `recorder_recover` 置假，模块加载时置假。

## 录音（界面）

- 录音放在 `ui.js` 的模块作用域（不绑在 `<dialog>` 上），关对话框不停录音。
- `getUserMedia({audio:true})` 拿默认麦克风；`MediaRecorder`（`audio/webm;codecs=opus`）`start(1000)` 每秒吐一块；`AnalyserNode` 取均方根画音量条（`.rec-meter`，0–100）。计时每 100 ms 刷新，只在对话框开着时画。
- 暂停 / 继续：`MediaRecorder.pause()` / `resume()`，计时同步停走。
- 麦克风权限：壳给主窗口挂了 WebView2 `PermissionRequested`，请求网址的协议、主机、端口和壳打开的后台地址完全一样（`http://127.0.0.1:<后台端口>`）时直接允许麦克风，不弹框；别的网站、别的权限照 WebView2 默认处理。这样做是因为后台端口每次启动都变，WebView2 记住的「允许」按网址算，不接管的话每次启动后第一次录音都会弹。壳版本 0.1.3 起有；旧壳上仍会弹 WebView2 的框，点「允许」照样能录。被拒绝或没有麦克风时，对话框显示原因（`NotAllowedError` / `NotFoundError` / `NotReadableError` 分别说明），不开始录音。

## 边录边存

- 开始：页面先拿麦克风，再调 `recorder_begin()`：发 id（`^[0-9]{8}-[0-9]{6}-[a-z0-9]{4}$`，时间戳加 4 位随机）、建空的 `recordings\.parts\<id>.webm`。同一时间只录一条（第二次 begin 报错）。
- 分块：`POST /recorder/chunk`（`registry.route`），头带 `X-Recorder-Token`、`X-Recorder-Id`、`X-Recorder-Offset`（页面认为文件已有的字节数），正文是分块字节（上限 8 MB）。后台在锁里比较偏移量：相等才追加并 `fsync`，回 200 和新大小；不等回 409 和当前大小。页面按顺序串行送；失败的块留着，1 秒后重发（暂停时没有新块也会补发），和后来的块合并成一次。回复丢了的情况：409 且大小正好多出这一块，说明上一次其实写进去了，按成功算；大小落在这一块中间，说明前一部分已写入，只补发后面没写的那段，不写两遍。后台回 400（这条已不在录，比如被收尾了）就不再重发，提示原因。
- 鉴权：`registry.route` 的接口不带页面 Cookie 校验（`server.py` 以 `__main__` 运行，扩展 import 不到它的 `TOKEN`），所以扩展自己发令牌：`TOKEN = secrets.token_urlsafe(24)`，页面经 `/api/call`（校验页面 Cookie）调 `recorder_token()` 拿到，再放进 `X-Recorder-Token` 头。只有带页面 Cookie 的主界面拿得到；Host 校验由 `server.py` 照做。〔和施工前设计「照 server.py 校验页面 Cookie」不同，效果相同，三级改动〕
- 停止：`MediaRecorder.stop()` → 等最后一块 → 等发送队列送完 → `recorder_finish(id)`。
- 转码：`recorder_finish` 用 ffmpeg（`imageio-ffmpeg`，找法同 `extension/video/video_toolkits.py` 的 `find_ffmpeg()`）把 `.webm` 转成 `recordings\<id>.m4a`（AAC 128k，`+faststart`）。先写 `<id>.tmp.m4a`，成功再替换；失败删掉这个临时文件、保留分块。转换成功并进了索引后才删分块。分块是 0 字节（一点没录到）直接丢掉，提示「没有录到声音」。转码一条一条来（`_finalize_lock`），`finish` 和 `recover` 不会同时转同一条。
- 时长：ffmpeg 把 m4a 解码一遍，取最后一个 `time=`（退回 `Duration:`），保留 0.1 秒。

## 未完成的录音

- 页面重载 / 关闭时 `dispose()` 停 `MediaRecorder`、尽量把最后一块送出（最多等 1.5 秒），不调 `recorder_finish`。
- 新页面 `init()` 调 `recorder_recover()`：新页面手上没有正在录的录音，所以 `.parts\` 里的分块都是上一个页面没收尾的，全部转成 m4a，标 `unfinished: true`。独立工具窗（`detached.html`）和动态壁纸页（`wallpaper.html`）不调，免得收掉主界面正在录的。
- 程序退出或崩溃：下次启动 `@on_startup` 收尾**模块加载那一刻就在 `.parts\` 里的分块**，不清 `_active`、跳过正在录的 id。启动钩子在后台线程里排在别的扩展的钩子后面跑，那时页面可能已经开始了新录音，不能把它当成未完成收掉。崩溃时最后一块可能只写了一半，ffmpeg 能解码到断点为止。
- 转换失败（比如分块坏到 ffmpeg 读不了）：分块保留，下次启动再试，不删；一条出任何错都不影响收尾别的。

## 列表与索引

- `recordings\index.json`：`[{id, name, created, duration, unfinished, source}]`（`source` 是剪辑来源 id，可空）。写索引先写 `index.json.tmp` 再 `os.replace`。
- 读索引：坏了（不是合法 JSON 或不是列表）就扫 `*.m4a` 重建；文件在、索引里没有的补回去（名称退回创建时间，时长用 ffmpeg 读；文件名形状对但日期不存在的，创建时间退回现在）。只补不删：索引里有、文件不在的条目只是不列出。转码 / 修剪刚落盘、马上自己写索引的那个 id 不补（免得先按默认名补进去、把「（剪辑）」名盖掉，也免得在锁里多解码一遍）。
- 列表顺序：按 `created` 倒序，最新在上（剪辑的 `created` 是剪辑时间，所以剪辑出现在最上面）。
- 默认名：录音开始时间「12月1日 14:05」（月、日不补零）。改名 `recorder_rename(id, name)`：去首尾空格、1–60 字，只改索引，文件名永远只用 id。

## 播放

- `POST /recorder/file`（`{id}` + `X-Recorder-Token`）取文件，只发 `recordings\` 里 id 合格的 `.m4a`（id 白名单正则防路径穿越）；页面做成 blob URL 给一个共用的 `<audio>`。正在播的那条下面出现 `input[type=range]` 进度条，拖动改 `currentTime`。关对话框时暂停播放（不影响录音）。

## 修剪

- 「编辑」在那一行下面展开：取文件 → `OfflineAudioContext.decodeAudioData` → 每段取峰值画在 `<canvas>` 上（宽度变了重画）。读不出波形也照样能拖把手。
- 两个黄色把手（`--warn`）、框的上下边也是黄色；框外两段盖 `--dark` 变暗。把手横坐标换算成秒：`secondsAt(x, width, duration)` = `x / width × duration`，夹在 0 到时长之间，取 0.1 秒。起点最多到终点前 0.1 秒，终点最少到起点后 0.1 秒。把手是 `role="slider"`，方向键 ±0.1 秒，PageUp / PageDown ±1 秒。上方显示起点、终点（`mm:ss.s`）和长度。
- 「播放」：`currentTime = 起点` 后播放，每 30 ms 看一次，到终点就停，播放头跟着走。
- 「完成」调 `recorder_trim(id, start, end)`：先取 0.1 秒，校验 `0 ≤ start < end ≤ 时长`（终点允许超出 0.05 秒的取整误差，再截到时长）、长度 ≥ 0.1 秒；正在录的那条拒绝。ffmpeg `-i 原文件 -ss 起点 -to 终点` 重新编码出新 id 的 `.m4a`，加一条新索引（`name = 原名 + "（剪辑）"`，`source = 原 id`，`unfinished = false`）；原文件和原索引项不动。失败时删掉自己刚生成的半成品。
- 「取消」只收起编辑器，不调后台。

## 引用、删除

- 引用：`recorder_copy_path(id)` 调 `backend/native.py` 的 `set_clipboard()`，只写 `str(path.resolve())` 一行，无换行；返回「已复制路径」，界面弹提示条。
- 删除：界面先用宿主的确认框（`confirmText`）；确认后 `recorder_delete(id)` 删这一个 id 的 `.m4a` 和索引项。正在录的那条拒绝。`main.py` 里删 `.m4a` 的只有这一处，另外只删：转码 / 修剪自己生成的临时文件和半成品、已经转成 m4a 的分块、0 字节的分块（`test_recorder.py` 有一条静态检查守着）。

## MCP

- `requires = mcp`；`recorder_list`，`access="read"`，`targets=["group:工具"]`（「工具」按钮组分页的 id，见 `web/main.js` 的 `pages.makeCard(\`group:${category.name}\`)`），返回每条的 `name`、`duration`、`created`、`path`、`unfinished`。没有别的工具：Agent 不能录、改、删。
- 组件 `Recorder`：`recorder_list` 同时登记成 `Recorder.be_read`。按用户拍板只读，没有动作方法；契约测试 `backend/test_extension_mcp_contract.py` 的 `READ_ONLY_BY_DECISION` 记着这个例外。
- 用户把「录音机」按钮拖到别的分页后，`targets` 仍是 `group:工具`（宿主按钮换位不通知扩展）；它是只读工具，只读 Tag 不会拦它。

## 外观

- 只用主题变量：录音点和计时（录音中）`--error`，音量条 `--ok` 铺在 `--divider` 上，把手和框 `--warn`，框外 `--dark`，波形 `--text`，正在播 / 正在编辑的按钮文字 `--accent`，「（未完成）」`--warn`。按钮、输入框、进度条用宿主的样式，只改大小和排版。

## 释放（`dispose(reason)`）

- 幂等（第二次直接返回）。撤掉所有监听（`AbortController`）、计时器、修剪编辑器（`ResizeObserver`、试听计时器）；录音中就停 `MediaRecorder`、送最后一块、停麦克风轨道、关 `AudioContext`；停播放、撤销全部 blob URL。

## 测试

- `extension/recorder/test_recorder.py`：id 白名单与路径穿越（每个入口）、默认名、索引往返与原子写、坏索引重建、只补不删、列表顺序、改名、只删一条、正在录的不能删 / 剪、修剪参数校验、修剪失败无半成品、修剪生成新条目原条目不变、分块偏移与重发、空录音、转换失败保留分块、HTTP 接口鉴权、复制路径只有绝对路径、MCP 工具只读；有 ffmpeg 时真转码、崩溃截断的分块收尾成未完成、真修剪。
- `extension/recorder/test_browser.cjs` + `qa_server.py`：无头 Edge + 假麦克风，后台是真 `main.py`（真 ffmpeg、临时用户目录、剪贴板换成记录器）。
- `shell/src-tauri/src/media_permission.rs` 的单测：只放行后台地址的协议、主机、端口。
