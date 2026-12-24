# 声音与蓝牙（audio_control）· 机制

二级：`../extension_features/audio_control.md`。

## 文件

- `core_audio.py`：枚举 Core Audio 输出 / 输入端点（全部状态）；应用预设时设置 console、multimedia、communications 三个角色并逐一回读；输出成功但输入失败时按切换前的角色映射尽力回滚；对未连接的蓝牙端点发 KS 重连请求。
- `radio.py`：蓝牙总开关走 Windows Runtime `Radio` API，隐藏启动固定的 Windows PowerShell 5.1 脚本，请求权限并等待实际状态变化；不拼接用户输入。连接设备不在这里（见下文「自动连接」）。
- `main.py`：预设存取、命令、工具、后台连接任务；`panel.html` / `ui.js`：面板。
- 界面用宿主的对话框：组合对话框是 `dlg wide`（宿主玻璃、按标题拖动、footer 按钮区），取名用宿主 `promptText`，删除和蓝牙开关的确认用宿主 `confirmText`，不用 `window.prompt` / `window.confirm`。
- 分页内容超过分页高度时（自由布局里分页高度由宿主给定，如 289×360），由包住中间全部内容（当前设备、蓝牙、两个按钮、Broadcast 说明、组合列表）的 `.audio-body` 纵向滚动；标题栏 `.audio-head`（宿主按钮在这一栏）和状态栏 `.audio-status` 固定，分页本身不滚，玻璃不跟着走。分页大小不自动改。`.audio-body` 用负外边距 + 等量内边距伸进分页内边距，给按钮外阴影留地方、滚动条槽贴右内沿，做法同宿主 `.dlg-body`；分页放得下时不出现滚动。宿主排版前按内容量初始大小时没有固定高度，`.audio-panel` 仍保持 `min-height: 360px`。
- 当前组合按默认设备回读结果高亮：扬声器、麦克风两侧都「id 相同，或同一个蓝牙容器（ContainerId）」时，卡片加 `is-current`、`aria-current` 和「当前」标签；每次渲染重算。按容器比，是因为按容器连上的真端点 id 可以和组合里存的不同。

## 端点状态与下拉框里的设备

- `core_audio.all_endpoints()` 用 `DEVICE_STATEMASK_ALL` 枚举，每个端点带 `state`（`active` / `unplugged` / `disabled` / `notpresent`）、`containerId`（`PKEY_Device_ContainerId`）、`enumerator`（`PKEY_Device_EnumeratorName`）、`bluetooth`（枚举器是 `BTHENUM` 或 `BTHHFENUM`）、`deviceName`（KS filter 设备的描述，如「JBL Go 3」，读不到退回端点名；只用于「正在连接 XX…」）。非活动端点的属性库可读；很多 HDAUDIO 幽灵读名字报 `0xE000020B`，读不到的属性一律当空串，不中断枚举。本机约 70 个端点，一次枚举约 25–35 ms。
- 给界面的目录（`visible_endpoints`）= 全部 active 端点 + 非活动的蓝牙端点，蓝牙端点按 (containerId, 方向) 分组去重：
  - 同组有 active 或 unplugged 的，隐藏同组 `notpresent`（旧蓝牙适配器留下的幽灵，例：「扬声器 (JBL Go 3)」是幽灵，「扬声器 (2- JBL Go 3)」是真端点）。
  - 整组只有 `notpresent`：蓝牙开着时隐藏（已取消配对、服务被关）；蓝牙关着时分不出真假，保留一条（读得到名字的优先，输出优先 A2DP 的 `BTHENUM`）。应用时再按容器找回真端点。
  - `disabled` 的端点、非蓝牙的非活动端点（没插的耳机孔、HDAUDIO 幽灵）不列。
  - 排序：active 按枚举顺序在前，其余按方向、名称排在后面。
- 「蓝牙开着」取 `radio.status()`；没有 Radio 状态时（保存组合的校验）按「有任何蓝牙端点是 active / unplugged」推断。
- 下拉框里非 active 的选项文字加「（未连接）」。
- `default_endpoints()`、`role_assignments()` 只看 active 端点；`set_default_roles()` 仍然只接受 active 端点。

## 数据

`audio-control.json`：`{"version": 1, "presets": [...]}`。每条预设：`id`、`name`、`outputId`、`outputName`、`outputContainerId`、`inputId`、`inputName`、`inputContainerId`。

- `outputContainerId` / `inputContainerId` 只对蓝牙端点保存，其余为空串：电脑内置和虚拟设备（Realtek、ToDesk、NVIDIA Broadcast）常常共用同一个容器，按容器匹配会认错。
- 旧预设没有这两个字段，读出来是空串，照常能用。

## 应用组合

`preset_apply` 先解析两侧（`_resolve`）：

1. 按 id 找；是 active 就用它。
2. id 不在、或不是 active，而它（或组合里存的）属于一个蓝牙容器：在同一容器、同一方向里挑 active，其次 unplugged，其次 notpresent。
3. 都找不到，按保存的设备名（`outputName` / `inputName`）匹配一次，结果带提示 `notice`：「没找到原来的扬声器，已按名称匹配到“…”」。组合本身不改写。
4. 解析出的端点不是 active 也不是蓝牙（没插的耳机孔、停用的）：立即失败「选择的输出设备当前不可用，请刷新后重新选择」。

两侧都 active：同步切换、回读，返回 `status: "applied"`。有一侧是非活动的蓝牙端点：立即返回 `status: "pending"`（带 `presetId`、`message`「正在连接 XX…」），由后台任务接着做。

### 自动连接（后台任务）

- 连接途径是 KS 一次性重连（第 0 步在真机上验证过）：端点 `IMMDevice::Activate(IDeviceTopology)` → `GetConnector(0)` → `IConnector::GetDeviceIdConnectedTo`（KS filter 的 MMDevice id）→ `GetDevice(filter)` → `Activate(IKsControl)` → `KsProperty(KSPROPSETID_BtAudio, KSPROPERTY_ONESHOT_RECONNECT, GET)`，无数据缓冲，普通用户权限即可。返回成功只表示驱动接受了尝试，成功与否只看端点是否变 active。拓扑或 filter 打不开（端点 `notpresent`、filter 不在）时抛 `EndpointNotReady`，后台当作「还没好」。
- 和计划第 4 节的差别：计划写的是 `radio.py` 加连接尝试；实测 WinRT RFCOMM 对 JBL Go 3 无效（它没有 RFCOMM 服务），`BluetoothSetServiceState` 会装卸驱动没有采用，所以连接放在 `core_audio.py` 的 ctypes COM 路径里，`radio.py` 不变。
- 步骤：Radio 不是 On 就先 `radio.set_enabled(True)`（失败则 failed，文字带系统给的原因）；然后每 2 秒重读一次全部端点、按 id 和容器重新解析目标：仍是 unplugged 的蓝牙端点立刻发一次 KS 重连，之后每隔 8 秒补发一次（发送出错当作还没就绪）；两侧都 active 了才设角色并回读 → `applied`；从点「切换」算起 30 秒还没全部 active → `failed`，文字「找不到设备，切换失败」。**目标 active 之前绝不调用 `set_default_roles`**，默认设备不变。两侧都是蓝牙（耳机 + 它的免提麦克风）时两侧各自补发；同一台设备的名字只显示一次。
- 取消与并发：每次切换有一个取消标志（`threading.Event`）。新的切换请求先把进行中的那个标志置位再开始；后台在两次轮询之间用这个标志等待，被取消立刻醒来退出。设角色和回读在 `_switch_lock` 里做，后台拿到锁后再看一次是否已被取消，所以被取代的任务不会在新的切换之后再改默认设备。后台等待时不持预设文件的 `_lock`。线程是 daemon。
- 线程与 COM：后台线程每次调用 Core Audio 都自己 `CoInitializeEx(MTA)` / `CoUninitialize`（`core_audio._Com`），和原有同步路径一样；KS 重连在 MTA 里实测可用。
- 可测试：`main._clock`、`main._wait(job, seconds)`、`main._spawn(target)` 都可替换，单测用假时钟推进，不真等 30 秒。

### 进度与结果（`applying`）

- 模块里记当前 / 最近一次切换：`{"presetId", "status": "pending" | "applied" | "failed", "message", "notice"}`，放进 `get_state()` 的 `applying` 字段；每次变化 `set_state(audioControl=...)` 推送。被新请求取代的后台任务不再写它。
- 它一直留着，直到下一次对组合的操作：切换会覆盖；保存、标记、删除会清掉已结束的结果（applied / failed）。进行中的切换只有在保存或删除它自己那条组合时才取消并清掉，编辑别的组合不打断它。
- 同步路径失败（端点不可用、系统回读不一致）同样记成 `failed` 并推送，同时照旧抛出错误。
- 界面：`applying.presetId` 对应的卡片在 `pending` 时显示 `message`（「正在连接 XX…」）、切换按钮禁用；`failed` 时显示 `message`（主题 `--error` 色），留到下次操作；`applied` 不在卡片上留字，状态栏写「已切换：…」，高亮按新的默认设备重算。卡片文字只用主题变量 `--muted`、`--error`。

## 命令与工具

命令 `audio_control_get`、`audio_preset_save / mark_current / delete / apply`、`audio_bluetooth_set / toggle`。工具 `audio_device_status`（read）、`audio_preset_apply`、`bluetooth_set`（use），都绑定声音分页作为目标。

- `audio_preset_apply` 返回 `status`：`applied`（带 `output` / `input` 回读结果）、`pending`（带 `message`，之后用 `audio_device_status` 的 `applying` 看结果）、`failed`（`message` 是原因；工具不抛错，界面命令仍抛出错误文字）。都带 `notice`（按名称匹配时的提示）。
- `audio_device_status` 返回 `defaultOutput`、`defaultInput`、`endpoints`（界面目录，带 `state`）、`bluetooth`、`presets`、`applying`。

## 边界

- 音箱没开机、不在范围内、正连着别的主机时，KS 重连不会成功，30 秒后报「找不到设备，切换失败」。
- 蓝牙关着时所有蓝牙端点都是 `notpresent`，拓扑打不开；打开 Radio 后要等端点变回 `unplugged` 才能发重连，这段时间算在 30 秒里。
- 按名称兜底匹配遇到重名设备可能挑错，结果里有提示。
- NVIDIA Broadcast 虚拟端点当普通端点，不改它的私有配置。

## 测试

`test_audio_control.py`（假 Core Audio / Radio：去重、保存未连接端点、pending → applied、超时 failed 且从不设默认设备、先开 Radio、Radio 打不开、按容器解析幽灵、按名称兜底、新请求取代旧请求、结果留到下次操作、真线程下取消与锁）、`test_browser.cjs`（「（未连接）」、卡片上的连接中 / 失败文字、applied 后按容器高亮、289×360 分页里 `.audio-body` 用滚轮滚到最后一张卡片且标题栏和状态栏不动；设 `AUDIO_CONTROL_SHOTS=<目录>` 时存截图）。会切换真实设备的两个测试默认跳过。
- MCP 组件 `AudioControl`：`audio_device_status` = `be_read`，`audio_preset_apply` = `apply_preset`，`bluetooth_set` = `set_bluetooth`。
