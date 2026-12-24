# 时钟（clock）· 机制

二级：`../extension_features/clock.md`。

- `main.py`：`clock.json` 存 `{"clocks": [{id, name, zone, style, icon}]}`（`icon` 布尔，缺省 `true`，非布尔拒绝；读盘时坏值当 `true`）；命令 `clock_settings_get / set`。`set(clocks)` 整组保存、严格校验（id `[a-z0-9]{1,16}` 不重复、最多 8 个、名称 ≤ 20 字、zone 为空或 IANA 名的形状、style `digital | analog`、第一个必须是 id `"1"`），任何一处不对整体拒绝、原设置不动；名称为空补「时钟一 / 二……」。旧接口 `set(style=…)` 只改时钟一。读盘容错：旧格式 `{"style"}` 当作只有时钟一，坏条目丢掉，时钟一保证在第一个。时区真伪不在后台判断（Windows 的 Python 不一定带 tzdata），由界面的 `Intl` 判断。
- 分页 id：时钟一是扩展声明的 `panel:clock`（沿用旧排版），其余是 `panel:clock:<id>`。`ui.js` 的 `init` 先 await 读设置，把分页片段复制成其余时钟插在时钟一后面，宿主 `layout.setup` 随后一起登记，保存的位置、隐藏状态照常恢复；运行中新增的走 `layout.addWidget(…, 时钟一的大小, "free")`，删除走 `layout.removeWidget`。
- 分页名「名称 · 时区」由 `ui.js` 写进 `data-widget-label` 和 `layout.setLabel`；设置里双击改名由宿主派发 `winauto-widget-rename`，时钟接手（`preventDefault`）存进自己的名称，去掉用户留着的「 · 时区」后缀，宿主不记标题。
- 每个时钟实例：`Intl.DateTimeFormat`（`timeZone`，`hourCycle: h23`）`formatToParts` 取时分秒，日期同一时区；本机浏览器不认识的时区退回本机时间并在日期行注明。日期行分成时区（`.clock-zone`）和日期（`.clock-day`）两段：分页高度不到 120 px 时（容器查询）只藏日期，非本机时区的时钟留着时区；日期行 `flex: none`，不会被表盘压扁裁掉。电子表撑满控件：先按 100 px 字号量出数字的宽高，再换算成放得下的最大字号，日期显示时给它留位置；圆形表盘用 SVG。每个实例的计时器、全局监听、观察器在 `dispose` 里释放。
- 时区图标：`icons.js` 把时区映射到 `icons/` 里的微软 Fluent Emoji Color 版 SVG（MIT，原样未改，许可证 `icons/LICENSE`，出处 `icons/README.md`）：本机房子、中国熊猫、日本富士山、韩国木槿花、新加坡狮子、印度大象、英国茶壶、欧洲中部可颂、莫斯科熊、美东自由女神、美中城市楼群、美国山地雪山、美西棕榈树、悉尼袋鼠、新西兰奇异果、UTC 和不认识的时区地球。图片四周有留白（富士山实体只占画布高度六成），`icons.js` 的 `BOXES` 存每张图实体的边界（浏览器 `getBBox` 量的）。电子表：`<img>` 用 `object-view-box` 裁到实体，高度 = `--clock-cap`（`fit()` 用画布量当前字体「0123456789」从基线到顶的高度，约 0.7 em），底边落在基线，所以实体和数字一样高；放在秒数那一格（`.clock-tail`），秒数绝对定位压在图的下方中间、改用正文色。`fit()` 先按叠放排，算出的数字字号小于 64 px 时给分页加 `clock-icon-beside` 再排一次：图标放到秒数右边、不叠（用户：太小时叠上去看不清）。代价：图标占宽，东京（富士山扁宽）数字约缩到不放图标时的 76%，窄的图（自由女神）少得多。圆形时钟：表盘 SVG 下半一个裁到实体的嵌套 `<svg>`（实体高 40、宽不超过 56，底边 y=152），指针画在它上面。图标是图片内容，不是 CSS 颜色，不走主题变量。浮层「图标」开关保存时不禁用按钮（禁用会失焦、浮层随之关掉），连点由保存队列顺序处理。
- 保存串行：后一次保存等前一次完成；样式和改名的保存轮到自己时才按最新的已保存列表算，连着改两个时钟不会互相盖掉。结果回来后按保存值增删、更新分页；样式或改名保存失败就回到盘上存着的那一份（不回点之前的快照，排在前面的改动也可能失败了）并提示。编辑子窗口打开前先等路上的保存存完，再按最新设置画。启动时没读出设置就只显示时钟一；之后打开编辑子窗口或保存样式、改名前都先重读，读不出来就不让改（免得拿默认列表覆盖盘上的其余时钟）。设置里改名只剩「· 时区」时当作没改。
- 有了 `[button.clock]` 以后，快捷启动的「打开时钟」和 Agent 的 `desktop_open_extension clock` 跟别的带子窗口按钮的扩展一样，打开编辑子窗口，不再显示并跳到 `panel:clock`。
- 运行中新加的时钟不在已有排版预设的条目里：预设 `hideOthers` 时，切回那个预设或重启后它按预设被隐藏（宿主对所有运行中新增分页都是这样）。
- `extension.ini` 的 `appearance = bare`：宿主不画玻璃外框、边框、阴影，保留拖动、缩放、关闭、位置保存、防重叠。隐藏走宿主的分页隐藏机制。按钮 `[button.clock]` 打开 `dialog.html`（宿主 `dlg wide`）。
- 测试 `test_settings.py`、`test_browser.cjs`。
- MCP（`requires = mcp`，组件 `Clock`）：`clock_status`（read，`be_read`：整组时钟，每个带 `widget_id`）、`clock_set_style(style, widget_id="panel:clock")`（write，`set_style`，`target_arg = widget_id` 过 Tag 门阀，没传时门阀按参数声明的 `default` 看时钟一，只改那一个时钟，经 `settings_set` 同一套校验）。改完推 `clock_settings {clocks}`，`ui.js` 把它排在本页的保存队列后面 `sync` 整组设置；`dispose` 撤订阅。
