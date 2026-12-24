# 名词表（glossary）

统一规划、界面文案、代码标识和技术文档里的中英文名词。原为 `plan/自动化工具-名词对照表.md`，2026-09-28 提到 docs 根目录。「现有 / 规划 / 通用」的状态标记以当时清点为准，规划项做完后改为「现有」。

## 1. 使用规则

- **中文名**用于界面、需求和用户文档；**英文名**用于架构说明；**项目标识**必须保持代码中的大小写、下划线和缩写形式。
- “现有”表示当前仓库已经存在相应代码或配置；“规划”表示出现在 `docs/plan` 施工档案中，不能据此认定功能已经实现；“通用”表示行业或平台基础术语。
- 新增代码应优先沿用本表的项目标识。历史标识若与界面名称不同，不应只为统一外观而直接改名，以免破坏接口兼容性。
- 正文统一写作 **AI Chat**；涉及现有分页、函数或历史配置时保留项目写法 **`AI_chat` / `ai_chat_*`**。
- 正文统一写作 **扩展（Extension）**。仓库目录和配置节保持 **`extension/`、`extension.ini`、`[extension]`**。
- “钉住”对应 **Pin / Pinned**；“取消钉住”对应 **Unpin**。历史文案中的“贴住”“捕捉窗口”仅在引用旧界面时使用。

## 2. 产品、架构与运行环境

| 中文名 | 英文名／项目标识 | 状态 | 说明 |
| --- | --- | --- | --- |
| 自动化工具 | WinAuto / `WinAuto` | 现有 | 项目及安装产品名称。仓库名为 `Win_Auto`。 |
| 壳／宿主壳 | Shell / Host Shell | 现有 | 安装并启动应用的 Tauri/Rust 外壳，代码位于 `shell/`。 |
| 宿主 | Host | 现有 | 加载扩展、提供页面和系统能力的主程序语境。 |
| 后台 | Backend | 现有 | Python 服务与业务注册层，代码位于 `backend/`。 |
| 前端／主界面 | Frontend / Web UI | 现有 | 主页面与交互代码，位于 `web/`。 |
| 扩展 | Extension / `extension` | 现有 | 独立功能单元；每个扩展是 `extension/` 下的一个子目录。 |
| 扩展清单 | Extension Manifest / `extension.ini` | 现有 | 声明扩展元数据、函数、网页资源和按钮。 |
| 扩展 ID | Extension ID / `[extension].id` | 现有 | 扩展的全局唯一机器标识，如 `table`、`ai_voice`、`mcp`。 |
| 扩展依赖 | Extension Dependencies / `requires` | 现有 | `extension.ini` 中声明的其他扩展依赖。 |
| 入口模块 | Entry Module / `module` | 现有 | 扩展的 Python 入口，默认是 `main.py`。 |
| 函数映射 | Function Mapping / `[functions]` | 现有 | 允许界面调用的公开 Python 函数映射。 |
| 网页资源 | Web Assets / `[web]` | 现有 | 扩展提供的 `html`、`panel`、`script` 和 `style`。 |
| 命令 | Command | 现有 | 前端经 `call()` 调用的后台操作。 |
| 状态 | State / `set_state()` | 现有 | 后台推送给按钮和扩展界面的运行状态。 |
| 通知 | Notification / `notify()` | 现有 | 后台向用户界面发送的消息。 |
| 用户错误 | User Error / `UserError` | 现有 | 可直接展示给用户、无需打印程序堆栈的预期错误。 |
| 用户数据目录 | User Data Directory / `user_data_dir()` | 现有 | 默认位于 `%APPDATA%\WinAuto`，保存配置、密钥和任务数据。 |
| 本地应用目录 | Local App Directory | 现有 | `%LOCALAPPDATA%\WinAuto`，保存拉取的代码、虚拟环境、日志和工具。 |
| 资源路径 | Resource Path / `resource()` | 现有 | 按扩展目录和用户数据目录规则解析资源。 |
| 任务目录 | Task Directory / `task_dir()` | 现有 | 存放用户任务和表格数据的目录接口。 |
| 默认模板 | Default Template / `*.default.*` | 现有 | 只在用户数据文件缺失时复制，不覆盖已有数据。 |
| 开发目录 | Development Directory / `WINAUTO_DEV_DIR` | 现有 | 让壳直接使用本地仓库并跳过远程拉取。 |
| 更新通道 | Update Channel / `update-channel`（标记文件）、`update_channel_get` / `set_update_channel` | 现有 | 设置里二选一：release（默认）启动时拉 `release` 分支，beta 拉 `main`；壳记在用户数据目录的标记文件 `update-channel` 里，切换后下次启动生效。界面文案保留英文 release / beta。 |
| 运行中更新 | Live Update / `code_update_check` / `code_update_apply` / `code_changes` / `code_reload` / `code_page_loaded` | 现有 | 顶栏「更新」：查到新版本或本地改动就提示，用户确认后只重新加载变了的扩展（或页面），改了后台才重启 WinAuto。扩展这边叫热重载：卸下（`on_shutdown`、`dispose("extension-update")`）再重新挂载。 |

## 3. 扩展、分页与界面组成

| 中文名 | 英文名／项目标识 | 状态 | 说明 |
| --- | --- | --- | --- |
| 分页 | Page | 现有 | 主界面中的功能页面或用户创建的布局单元；不要译为 Pagination。 |
| 分类 | Category / `category` | 现有 | 主界面中用于组织扩展按钮的分组。 |
| 按钮 | Button / `[button.*]` | 现有 | 扩展清单声明的界面入口。 |
| 对话框 | Dialog / `dialog` | 现有 | 点击按钮后打开的临时交互区域。 |
| 面板 | Panel / `panel` | 现有 | 挂载在按钮区下方的常驻内容区域。 |
| 顶栏 | Top Bar / Topbar | 现有 | 页面顶部的控制区域；代码辅助函数为 `topbarChip()`。 |
| 侧边栏 | Sidebar | 现有／规划 | 用于对话历史、分类、App 和 Agent 管理。规划中将继续增强。 |
| AI 记事本 | AI Notebook / `table` | 现有 | 扩展 ID 为 `table`；同时承载表格和 Markdown 文档。 |
| AI 对话 | AI Chat / `AI_chat` / `ai_chat_*` | 现有 | 对话分页及相关函数族；正文不要混写成 `AI_CHAT`。 |
| YouTube 音乐 | YouTube Music / `ytmusic` / `ytm_*` | 现有 | 独立 WebView 窗口及控制命令前缀。 |
| 键鼠监控 | Keyboard and Mouse Monitor / `key_monitor` | 现有 | 键盘和鼠标活动监控扩展。 |
| 定时关机／待机 | Scheduled Shutdown / Standby / `shutdown` | 现有 | 定时执行关机或待机操作。 |
| 讲述 | Narrate / `narrate` | 现有 | 根据内容生成讲述并朗读。 |
| 朗读 | Speak / `speak` | 现有 | 直接把指定文本转为语音。 |
| 定时播报 | Scheduled Broadcast / `broadcast_*` | 现有 | 按设定间隔生成并播报内容。 |
| 工作总结 | Work Summary / `work_summary` | 现有 | 汇总窗口使用记录。 |
| AI 工作总结 | AI Work Summary / `ai_work_summary` | 现有 | 使用模型生成当前工作总结。 |
| 视频工具 | Video Toolkits / `video` | 现有 | 视频分段、处理与导出扩展。 |
| 录音机 | Recorder / `recorder` | 现有 | 「工具」组里的按钮打开的录音对话框：默认麦克风录音、列表、播放、修剪、引用、删除；文件在用户数据目录 `recordings\`。 |
| 引用（录音） | Cite / `recorder_copy_path` | 现有 | 把一条录音文件的绝对路径放进剪贴板，剪贴板里只有这一行路径。 |
| 修剪（录音） | Trim / `recorder_trim` | 现有 | 在波形上拖两个黄色把手框住一段，存成一条新录音「原名称（剪辑）」，原录音不动。 |
| 未完成（录音） | Unfinished Recording / `unfinished` | 现有 | 录音中界面重载、程序退出或崩溃留下的已录部分，下次加载时收尾成的录音，名称后标「（未完成）」。 |

## 4. 桌面、窗口与排版

| 中文名 | 英文名／项目标识 | 状态 | 说明 |
| --- | --- | --- | --- |
| 平移桌面 | Panning Desktop | 规划 | 以物理屏幕作为视口，在连续桌面中纵向平移的设计。 |
| 纵向平移 | Vertical Panning | 规划 | 桌面只沿纵向连续移动的空间约束。 |
| 视口 | Viewport | 规划 | 用户当前在物理屏幕上看到的桌面区域。 |
| 画布 | Canvas | 规划 | 承载分页和窗口的连续桌面空间。 |
| 钉住画布／便当盒画布 | Pinned Canvas | 规划 | 保存常用窗口相对顺序和固定间距的底层布局。 |
| 钉住 | Pin / Pinned | 现有／规划 | 将窗口固定到画布；现有 Rust 命令包含 `set_pinned`。 |
| 取消钉住 | Unpin | 规划 | 把钉住窗口转为独立悬浮窗。 |
| 折叠／收起 | Fold / Collapse | 现有／规划 | 缩小窗口内容，同时保留标题和状态反馈。 |
| 展开 | Expand | 规划 | 从折叠状态恢复内容区域。 |
| 最大化 | Maximize | 规划 | 进入沉浸式全屏，并能恢复原状态和坐标。 |
| 悬浮玻璃窗 | Floating Glass | 规划 | 位于 Z 轴顶层的独立临时窗口。 |
| 窗口层级 | Z-order / Z-axis | 通用／规划 | 决定窗口前后覆盖关系。 |
| 置顶 | Always on Top / Topmost | 规划 | 让独立窗口保持在其他原生窗口上方。 |
| 钉住窗口 | Pinned Window | 规划 | 新界面名称；旧名称“捕捉窗口”不再作为正式术语。 |
| 窗口设置 | Window Settings | 规划 | 新界面名称；旧名称“贴住窗口”不再作为正式术语。 |
| 自动追踪 | Auto Tracking | 规划 | 自动识别并跟随尚未钉住的外部窗口。 |
| 激活程序 | Activate Application | 规划 | 根据完整窗口元信息重新找到并激活目标应用。 |
| 窗口元信息 | Window Metadata | 规划 | 包括句柄、进程、标题、类名及父子窗口关系等匹配信息。 |
| 窗口句柄 | Window Handle / `HWND` / `hwnd` | 现有 | Windows 标识窗口的原生句柄。 |
| 进程标识符 | Process ID / `PID` | 现有 | 标识系统进程的数字 ID。 |
| 前台窗口 | Foreground Window | 现有 | 当前拥有输入焦点的系统窗口。 |
| 子窗口 | Child Window | 规划 | 由外部应用弹出的设置框、工具框等附属窗口。 |
| 流式布局 | Flow Layout / Flex-like Layout | 规划 | 依据相对顺序和间距动态排列钉住窗口。 |
| 自动排版 | Automatic Layout | 规划 | 在移动或缩放窗口时自动消除重叠和缝隙。 |
| 推挤 | Reflow / Push-away | 规划 | 窗口尺寸变化时实时移动相邻窗口。 |
| 吸附 | Snap | 规划 | 窗口靠近目标位置时自动对齐。 |
| 重叠检测 | Overlap Detection / Collision Detection | 规划 | 检测并纠正窗口区域相交。 |
| 滚动穿透 | Scroll Chaining / Overscroll Propagation | 规划 | 内层滚动到边界后继续驱动桌面滚动的现象。 |
| 滚动隔离 | Overscroll Containment | 规划 | 阻止内层滚轮事件穿透到桌面画布。 |
| 焦点描边 | Focus Outline | 规划 | 控件取得焦点时显示的强调色边框。 |
| 点击区域 | Hit Region / `set_hit_regions` | 现有 | 壳层用于声明可点击或可拖动区域的范围。 |
| 快捷方式 | Shortcut / `shortcut_*` | 现有 | 主界面可创建、打开、重命名或删除的 Windows 快捷入口。 |

## 5. Agent、模型与 MCP

| 中文名 | 英文名／项目标识 | 状态 | 说明 |
| --- | --- | --- | --- |
| 智能体 | Agent | 现有／规划 | 能持续对话、调用工具并执行任务的 AI 协作者；项目正文通常保留英文 Agent。 |
| 模型上下文协议 | Model Context Protocol / MCP | 现有 | AI 客户端发现和调用 WinAuto 工具的协议。 |
| MCP 工具 | MCP Tool / `mcp.tool()` | 现有 | 向 Agent 暴露的带名称、说明和参数结构的操作。 |
| 工具列表 | Tool List / `list_tools()` | 现有 | 返回当前已注册 MCP 工具。 |
| 工具调用 | Tool Call / `call_tool()` | 现有 | Agent 按名称和参数执行工具。 |
| 标准输入输出桥 | Standard I/O Bridge / `stdio_bridge.py` | 现有 | 让 CLI Agent 通过标准输入输出连接同一套 MCP 工具。 |
| MCP 服务 | MCP Server / `MCP_NAME` | 现有 | 向内部或外部 Agent 发布工具的服务。当前服务名为 WinAuto 语境。 |
| MCP 代理 | MCP Proxy | 规划 | 隔离 Agent 与真实资源，并在调用处执行权限拦截。 |
| 对话 | Chat / `chat` | 现有 | 一组具有独立历史记录和标题的 AI 会话。 |
| 会话 | Session / `session` | 现有 | CLI 模型可恢复的连续上下文标识；不要与界面 Chat 完全等同。 |
| 系统提示 | System Prompt / `system` | 现有 | 约束模型角色、能力和上下文的系统级消息。 |
| 消息 | Message | 现有 | 对话历史中的用户、助手或系统内容。 |
| 流式输出 | Streaming / Stream | 现有 | 模型回复逐段到达并实时显示。 |
| 停止生成 | Stop Generation / `ai_chat_stop` | 现有 | 中止当前 AI Chat 输出。 |
| 模型选择 | Model Selection / `model` | 现有／规划 | 指定 API 或 CLI 使用的模型。规划中将增强界面选择。 |
| AI 路线 | AI Route / `route` | 现有 | API、Claude Code CLI、Codex CLI 或 Antigravity CLI 等调用路径。 |
| 附件 | Attachment / `attachments` | 现有／规划 | 对话上传的图片或文件；规划要求自动建立可读授权。 |
| 多模态 | Multimodal | 规划 | 将图片、文件和文本共同注入模型上下文。 |
| 计划任务 | Scheduled Task / `schedule_*` | 现有 | 到点后向原对话发送系统消息并唤醒 Agent。 |
| 唤醒 | Wake / `agent.wake()` | 现有 | 通过系统消息触发指定对话继续处理任务。 |
| 重复任务 | Recurring Task / `repeat` | 现有 | 按重复规则再次触发的计划任务。 |
| 时间间隔 | Interval / `every_minutes` | 现有／规划 | 重复任务的轮询或定时间隔。 |
| 立即运行 | Run Now / `run_now()` | 现有 | 不等待计划时间，手动触发任务。 |
| 记忆 | Memory / `mem.md` | 规划 | Agent 长期信息及其标题、短说明和正文。 |
| 创建记忆 | Create Memory / `Create_memory()` | 规划 | 规划中的记忆写入 MCP 工具；实现时应按代码命名规范确认最终大小写。 |
| 技能 | Skill / `/skill` | 规划 | 可配置、复用的 Agent 工作说明或能力包。 |
| 引用回复 | Reply / Quoted Reply | 规划 | 对选中文字或区域进行带锚点的回复。 |
| 空间锚定回复 | Spatial-Anchored Reply | 规划 | 把纠错指令反向定位到原窗口和具体操作区域。 |
| 无缝继续 | Seamless Continue | 规划 | 用户打断后，Agent 读取混合上下文并继续工作。 |
| 用户接管 | User Override | 规划 | 用户实质编辑时立即停止 Agent 写入。 |
| 客观事实补丁 | Objective Fact Patch | 规划 | 从用户增量修改中生成的结构化上下文补丁。 |
| 人机平权 | Human-Agent Symbiosis | 规划 | 人与 Agent 作为协作者共享上下文和可控权限的设计原则。 |

## 6. 权限、安全与数据一致性

| 中文名 | 英文名／项目标识 | 状态 | 说明 |
| --- | --- | --- | --- |
| 标签 | Tag | 规划 | 附着在窗口上的权限和身份属性；不同于 HTML 标签。 |
| 只读 | Read-Only | 现有／规划 | 允许读取但禁止写入或交互。CLI 当前也使用 `read-only` 沙盒配置。 |
| 使用 | Use | 规划 | 允许 Agent 操作窗口或资源的权限等级。 |
| 读写 | Read-Write | 规划 | “授权文件夹”中允许读取和修改文件的权限。 |
| 授权文件夹 | Authorized Folder | 规划 | 为 Agent 指定目录及只读／读写权限。 |
| 细粒度权限 | Fine-grained Permissions | 规划 | 按窗口、Tag、目录和工具调用控制能力。 |
| 物理隔离 | Physical Isolation | 规划 | Agent 与真实文件系统之间的底层隔离。 |
| 沙盒 | Sandbox | 现有／规划 | 限制 Agent 可访问资源的运行环境。 |
| 调用拦截 | Call Interception | 规划 | 在 MCP 调用实际执行前检查 Tag 和目录权限。 |
| 写时复制 | Copy-on-Write / CoW | 规划 | 附件授权后在隔离副本上写入，避免直接修改原件。 |
| 访问令牌 | Access Token / Token | 现有 | 后台接口和 MCP 端点的鉴权凭据。 |
| Cookie 鉴权 | Cookie Authentication | 现有 | 主界面访问后台时使用的身份校验方式。 |
| 备份 | Backup / `keep_backup()` | 现有／规划 | 当前表格层已有备份能力；规划将扩展为多轮版本历史。 |
| 版本历史 | Version History | 规划 | 保存多轮文档修改记录。 |
| 差异对比 | Diff | 规划 | 高亮两个版本或用户与 Agent 修改之间的变化。 |
| 撤回／回退 | Undo / Revert | 规划 | 恢复到先前内容版本。 |
| 结构化数组 | Structured Array | 规划 | 把文档按行或句拆分并维护稳定索引。 |
| 坐标锚定 | Coordinate Anchoring | 规划 | 将变更映射到文档或空间中的准确位置。 |

## 7. 全局协作、导航与视觉反馈

| 中文名 | 英文名／项目标识 | 状态 | 说明 |
| --- | --- | --- | --- |
| 全局中枢 | Global Hub | 规划 | 位于纵向桌面顶端的系统级协作容器，即 AI 记事本。 |
| 发送至中枢 | Send to Hub | 规划 | 把任意窗口临时传送到 Global Hub，并移动视口。 |
| 占位符／幽灵占位 | Placeholder / Ghost | 规划 | 窗口传送后留在原位置、维持排版的半透明占位。 |
| 双向传送门 | Bidirectional Portal | 规划 | 在原位置与 Hub 之间双向召回窗口的交互。 |
| 快照 | Snapshot | 规划 | 通过 MCP 一次性获取窗口的视觉和文本静态状态。 |
| 场景初始化 | Scene Initialization | 规划 | 把窗口快照和权限作为系统消息注入 AI Chat。 |
| 任务栏 | Task Bar | 现有 | 左侧竖条：列出能钉住的真实窗口（点击钉住或跳转，右键发送到 Hub、引用到 AI 对话），也是异步决策入口；Agent 状态大盘仍是规划。这里不是 Windows 系统任务栏。 |
| 缩略锚点 | Thumbnail Anchor | 规划 | Task Bar 中指向纵向桌面位置的导航标记。 |
| 自动跳转 | Auto Navigation / Auto Jump | 规划 | 平滑移动视口到指定分页或窗口。 |
| 平滑滚动 | Smooth Scrolling | 规划 | 视口连续移动而非瞬间跳变。 |
| 视口漫游 | Viewport Navigation / Viewport Traversal | 规划 | 在纵向长卷中的系统级移动调度。 |
| 异步决策 | Asynchronous Decision | 规划 | Agent 通过弱打扰气泡请求用户选择。 |
| 接受 | Accept | 规划 | 在决策气泡中同意 Agent 建议。 |
| 流光 | Flowing Glow / Glow Effect | 规划 | 表达读取、写入或后台活动的动态视觉反馈。 |
| 发光描边 | Glow Outline | 规划 | Agent 操作窗口时显示的边缘光效。 |
| 头像标签 | Avatar Tag | 规划 | 标识当前操作窗口的 Agent 身份。 |
| 指示灯 | Status Indicator | 规划 | Agent 在窗口间切换时显示的极简状态提示。 |
| 机器人图标 | Agent Icon / Robot Icon | 规划 | WebView 上快速展示并切换 Tag 权限的图标。 |
| 网页视图 | WebView | 现有／规划 | 壳中的嵌入式网页窗口；规划中也作为通用浏览器分页名称。 |
| 网页浏览器 | Web Browser / WebBrowser | 规划 | WebView 下可创建的通用网页子分页。 |
| WebView2 | Microsoft Edge WebView2 | 现有 | Tauri Windows WebView 的底层浏览器运行时。 |

## 8. 内容、表格与文件格式

| 中文名 | 英文名／项目标识 | 状态 | 说明 |
| --- | --- | --- | --- |
| 表格 | Table / `TaskTable` / `table_*` | 现有 | AI 记事本中的结构化行列数据及相关函数族。 |
| 工作表 | Sheet / `sheet` | 现有 | 记事本中的单个表格条目。 |
| 文档 | Document / `Doc` / `doc_*` | 现有 | AI 记事本中的 Markdown 文档条目。 |
| 记事本条目 | Notebook Item / `notebook_items` | 现有 | 表格或文档的统一列表项。 |
| Markdown | Markdown / `.md` | 现有 | 文档内容与规划档案采用的轻量标记格式。 |
| 逗号分隔值 | Comma-Separated Values / CSV / `.csv` | 现有 | 表格的本地存储或导出格式。 |
| VisuHive 账号 | VisuHive Account / `visuhive_account` | 现有 | AI 记事本登录用的网站账号；登录后表格、文档、Agent 记忆跨机器同步。 |
| 保险箱 | Vault / `/api/vault/` | 现有 | VisuHive 上存记事本加密内容的服务；只有密文，自己没有钥匙。 |
| 数据钥匙 | Data Key / `data-key` | 现有 | VisuHive 给每个账号的随机钥匙，凭登录取；记事本在本机用它加密，不由密码派生。 |
| 冲突副本 | Conflict Copy / `conflict_copy` | 现有 | 两台机器改了同一张表或文档时，本机那份另存成的一项。 |
| 同步引擎 | Sync Engine / `SyncEngine` | 现有 | visuhive_account 里对账、上传、拉取的那一层；别的扩展登记适配器接进来。 |
| 属性（记事本条目） | Item Access / `items[].access`、`notebook_set_access` | 现有 | 每张表、每篇文档给大模型的权限：读写（`write`，缺省）、只读（`read`）、保密（`secret`）。只约束大模型（本机 Agent 的工具和系统提示、在线 MCP），用户自己照常编辑；和分页的 Tag 权限是两回事，两者都要过。 |
| 只读（记事本条目） | Read-only Item / `access: "read"` | 现有 | 大模型能列出、能读，写一律拒绝（「是只读的」）。侧边栏项后面有划掉的笔的标记。不同于分页 Tag 的只读、授权文件夹的只读。 |
| 保密（记事本条目） | Secret Item / `access: "secret"` | 现有 | 大模型看不到：不列出、读写都回「没有这一项」、搜索不搜、系统提示里不出现，讲述也不读。侧边栏项后面有锁的标记。 |
| 历史版本（VisuHive） | Version History / `visuhive_versions` / `visuhive_version` / `visuhive_restore` | 现有 | 保险箱给每一项留的最近 50 版，记着时间和谁写的（这台电脑、别的设备名、在线 MCP · 密钥名）；侧边栏右键「历史版本…」看、恢复（当成新的一版写回）。不同于本机 `task/history/` 里文档改写前的备份。 |
| 云端工作表 | Cloud Sheet / `CloudSheet` | 已删 | 原来与 Google Sheets 整表同步的封装，Issue #7 换成 VisuHive 账号同步后删掉。 |
| 导出 | Export / `notebook_export` | 现有 | 把记事本条目导出为文件。 |
| 大语言模型格式 | LLM Format / `table_convert_to_llm` | 现有 | 将表格转换为适合模型读取的文本。 |
| 临时文件 | Temporary File | 现有／规划 | 运行时中间文件；规划要求避免与用户手动编辑互相覆盖。 |

## 9. 系统、设备与监控

| 中文名 | 英文名／项目标识 | 状态 | 说明 |
| --- | --- | --- | --- |
| 蓝牙 | Bluetooth | 现有 | 「声音与蓝牙」分页（`audio_control`）有蓝牙总开关，切换组合时自动打开、自动连接。 |
| 音频设备 | Audio Device | 现有 | 扬声器、麦克风及虚拟音频设备的统称。 |
| 默认扬声器 | Default Speaker / Default Output Device | 现有 | Windows 当前默认音频输出设备；`audio_control` 同时设 console、multimedia、communications 三个角色。 |
| 默认麦克风 | Default Microphone / Default Input Device | 现有 | Windows 当前默认音频输入设备。 |
| 设备组合 | Audio Preset / `audio-control.json` 的 `presets` | 现有 | 保存的一对默认扬声器 + 默认麦克风，起名后一键切换；界面叫「设备组合」，代码和 MCP 叫 preset。 |
| 未连接端点 | Unconnected Endpoint / `state: unplugged / notpresent` | 现有 | 已配对但没连上的蓝牙音频设备在 Core Audio 里的端点；下拉框里标「未连接」，可以进组合。 |
| 自动连接 | Auto Connect / `KSPROPERTY_ONESHOT_RECONNECT` | 现有 | 切换含蓝牙设备的组合时，请蓝牙音频驱动主动连上已配对的设备；音箱要开着机、在范围内。 |
| NVIDIA Broadcast | NVIDIA Broadcast | 现有 | 虚拟音频设备，当普通端点纳入组合；它内部用哪个物理设备不改。 |
| 中央处理器 | Central Processing Unit / CPU | 规划 | 流光插件拟监控的进程资源指标。 |
| 图形处理器 | Graphics Processing Unit / GPU | 规划 | 流光插件拟监控的图形资源指标。 |
| 内存 | Memory / RAM | 规划 | 流光插件拟监控的内存占用指标；不要与 Agent Memory 混淆。 |
| 音频输出状态 | Audio Output State | 规划 | 判断指定 PID 是否正在播放声音。 |
| 进程监听 | Process Monitoring | 规划 | 监听进程启动或停止并唤醒 Agent。 |
| 窗口监控 | Window Monitoring / `MonitorThread` | 现有 | 记录前台窗口、进程和持续时间。 |
| 离席 | Away / Inactive | 规划 | 根据输入活动判断用户不在电脑前。 |
| 回归 | Return / Back to Computer | 规划 | 从离席状态恢复活动的瞬时状态变迁。 |
| 时钟组件 | Clock Widget | 现有 | 支持电子表和圆形时钟的轻量分页；可以有多个，每个一个分页、各选时区。 |
| 天气组件 | Weather Widget | 规划 | Rainmeter 风格的天气与穿衣建议分页。 |
| 穿衣指数 | Clothing Index / Outfit Index | 规划 | 根据天气提供穿衣建议的指标。 |

## 10. 缩写速查

| 缩写 | 英文全称 | 中文说明 |
| --- | --- | --- |
| AI | Artificial Intelligence | 人工智能 |
| API | Application Programming Interface | 应用程序编程接口 |
| CLI | Command-Line Interface | 命令行界面 |
| CoW | Copy-on-Write | 写时复制 |
| CPU | Central Processing Unit | 中央处理器 |
| CSV | Comma-Separated Values | 逗号分隔值文件 |
| GPU | Graphics Processing Unit | 图形处理器 |
| HTML | HyperText Markup Language | 超文本标记语言 |
| HTTP | Hypertext Transfer Protocol | 超文本传输协议 |
| HWND | Handle to a Window | Windows 窗口句柄 |
| ID | Identifier | 标识符 |
| INI | Initialization File | 初始化配置文件 |
| JS | JavaScript | JavaScript 脚本 |
| LLM | Large Language Model | 大语言模型 |
| MCP | Model Context Protocol | 模型上下文协议 |
| OS | Operating System | 操作系统 |
| PID | Process Identifier | 进程标识符 |
| RAM | Random-Access Memory | 随机存取内存 |
| SSE | Server-Sent Events | 服务器发送事件，用于流式响应 |
| TTS | Text-to-Speech | 文本转语音 |
| UI | User Interface | 用户界面 |
| URL | Uniform Resource Locator | 统一资源定位符 |

## 11. 命名冲突与统一建议

| 当前写法 | 统一写法 | 原因 |
| --- | --- | --- |
| `AI_chat`、`AI_CHAT`、AI Chat | 文档写 **AI Chat**；代码保留 `AI_chat` 或 `ai_chat_*` | 兼顾可读性与现有接口兼容。 |
| 贴住窗口、捕捉窗口、钉住窗口 | **钉住窗口（Pinned Window）** | 规划已经明确界面更名。 |
| 贴住、固定、Pin | 动作写 **钉住（Pin）**；状态写 **已钉住（Pinned）** | 区分动作与状态。 |
| 取消贴住、拔出、Unpin | **取消钉住（Unpin）** | 与 Pin 成对。 |
| 分页、页面、Page | 产品对象写 **分页（Page）** | 避免误解为分页器 Pagination。 |
| AI 记事本、Global Hub | 普通功能写 **AI 记事本**；顶层协作语境写 **Global Hub（AI 记事本）** | 区分现有扩展与规划中的系统角色。 |
| Agent Tag、窗口 Tag、机器人图标权限 | **窗口 Tag 权限** | 机器人图标只是 WebView 上的快捷呈现。 |
| Task Bar、任务栏 | 首次写 **Task Bar（左侧任务栏）** | 避免与 Windows 系统任务栏混淆。 |
| Memory、内存、记忆 | Agent 信息写 **记忆（Memory）**；硬件资源写 **内存（RAM）** | 两者中文语境完全不同。 |
| WebView、WebBrowser | **WebView** 指嵌入容器；**Web Browser** 指其通用浏览器分页 | 避免把运行时容器与产品页面混为一谈。 |
| Extension、Plugin | 仓库内功能统一写 **扩展（Extension）**；第三方可导入包可称 **插件（Plugin）** | 保持架构对象边界清晰。 |


## 12. 2026-09-28 补充（架构收口后新增的现有概念）

| 中文名 | 英文名／项目标识 | 状态 | 说明 |
| --- | --- | --- | --- |
| 组件 | Component / `[component]` | 现有 | 扩展对外的稳定名字（英文驼峰），表达式和 `components_list` 用它；`Notebook`、`Speaker`、`Clock`、`AudioControl`、`YouTubeMusic` |
| 组件方法 | Component Method / `Component.method(...)` | 现有 | MCP 工具的别名；Agent 按工具名调、表达式按方法名调，同一函数、同一门阀 |
| 被读 / 被写 | `be_read` / `be_write` | 现有 | 组件的标准方法：`be_read`（read）返回别人能从我这里读到的状态，`be_write`（write）接受写入 |
| 状态摘要 | Component State / `state_changed()` | 现有 | 组件登记的小摘要（≤ 4KB），并进宿主快照 `pages[].state`，流光等消费方只读它 |
| 计划任务表达式 | Schedule Expression / `expression` | 现有 | 到点直接执行的 `组件.方法(参数=字面量)` 语句串，ast 白名单解析，不经过模型 |
| 宿主快照 | Host Snapshot / `host_snapshot` | 现有 | 页面上报的 `pages / windows / viewport`，扩展和 Agent 读同一份 |
| 视口导航 | `viewport_navigate` / `desktop_navigate` | 现有 | 系统级跳转的统一入口，不复制滚动坐标 |
| 门阀 | MCP Gate / `authorize()` | 现有 | `backend/access_control.py` 在每个工具函数执行前按 Tag 判定 |
| 决策气泡 | Asynchronous Decision / `desktop_decision_*` | 现有 | Agent 请用户选一个的弱打扰气泡；后台是权威状态 |
| 场景注入 | Scene Context / `sceneContexts` | 现有 | 窗口进 Hub 后静默压进当前对话的截图与文字结构 |
| Hub 场景订阅 | `on_hub_scene` | 现有 | 扩展订阅窗口进出 Hub 的事件；宿主不认具体扩展 |
| 省资源 | Resource Saver / `resource_saver.js` | 现有 | 扩展声明「整个界面少占资源」，别的扩展按需响应（WebView 关掉原生网页） |
| WebView 子插件 | WebView Plugin / `plugins/<id>/plugin.ini` | 现有 | 网站专用的适配脚本、状态白名单、方法和折叠态呈现组件；核心和壳不认具体网站 |
| 网页适配器 | Adapter / `webview_register_adapter` | 现有 | 壳注入匹配 host 的页面脚本、校验上报的通道 |
| 进程遥测 | Process Telemetry / `winauto-process-telemetry` | 现有 | 宿主统一采样钉住窗口的 CPU、内存、GPU、音频；每个维度带 `available / reason` |
| 隔离实例 | Isolated Test Instance / `WINAUTO_TEST_INSTANCE` | 现有 | 与安装版并存、不共享数据和 venv 的调试宿主 |
| 独立窗口 | Detached Dialog / `detached = true` | 现有 | 扩展按钮改用无 owner、置顶的顶层窗口承载同一份 HTML |
| 内层滚动区 | Dialog Body / `.dlg-body` | 现有 | 子窗口里标题和底部按钮之间的滚动区；内容长时只滚它，对话框和玻璃不动 |
| 取名框 / 确认框 | Prompt / Confirm Dialog / `promptText()` / `confirmText()` | 现有 | 宿主的玻璃输入框和确认框（`web/ui.js`），取代 `window.prompt` / `window.confirm` |
| 壳版本契约 | Shell Version Contract / `shell = >=0.1.0,<0.2.0` | 现有 | 扩展清单必填的兼容范围；不兼容不加载 |
