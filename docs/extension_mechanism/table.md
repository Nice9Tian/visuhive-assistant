# AI 记事本（table）· 机制

二级：`../extension_features/table.md`。链路：`../agent_mechanism/mcp_tools.md`、`../agent_mechanism/hub.md`。

## 文件

- `main.py`：表格、文档、清单的读写；跨设备同步的三个适配器（`ManifestSync`、`SheetSync`、`DocSync`）和清单合并 `merge_manifests`；文件末尾注册 MCP 工具。
- `panel.html` / `ui.js`：侧边栏、表格视图、文档视图、计划任务视图、记忆视图、授权文件夹视图、Hub 列表；顶部的 VisuHive 账号按钮、账号菜单、登录框；侧边栏右键的「属性 ▸」子菜单和「历史版本…」对话框。
- `style.css`：属性标记、属性子菜单、历史版本对话框的排版（颜色只用主题变量）。记事本其余的排版在宿主 `web/style.css`。
- 底下的对话输入框由 AI 语音扩展的 `chat.js` 填充（`[data-chat-composer]`）。

## 数据

用户数据目录 `task\`：`content.csv`（第 1 行「更新时间,<ISO 时间>」，第 2 行表头，第 3 行起数据）、`plan.csv`（第一列状态）、`notebook.md`、用户新建的 `sheet_xxxxxx.csv` / `doc_xxxxxx.md`（id 是去掉后缀的文件名）、清单 `notebook.json`（经 `task_dir() / "notebook.json"` 定位，含 `update_time`、`items: [{id, kind, title, group, access?}]`（`access` 见下面「属性」，读写时不写这个键）、`groups: [{id, title, builtin}]`、`deleted`、`deleted_groups`；旧数据无 `groups` 或条目无 `group` 字段时按 `kind` 自动归入默认组 `sheet` 或 `doc`）。当前分页 `notebook_view` 存在 `ui.json`。

改单元格、插入、删除都先写本地文件，再 `cloud.mark_dirty(id)`，界面不等网络。

## 跨设备同步

同步引擎在 `visuhive_account` 扩展（机制见 `visuhive_account.md`）。这里经 `CloudLink`（`cloud`）登记适配器（`owner="table"`：本扩展卸下时引擎撤掉这些登记，重新挂上后启动钩子再登记）、标脏、注销；那个扩展没加载时 `cloud` 什么都不做，记事本只存本机。

- 保险箱里的键：清单 `notebook.json`，每张表、每篇文档用自己的 id（`table`、`plan`、`notebook.md`、`sheet_xxxxxx`、`doc_xxxxxx`）。
- 内容：表是 `{cols, rows}`，文档是 `{text}`，清单就是 `notebook.json` 的内容。
- 启动（`load_table`）：先把清单、每张表读完本机文件，再逐项 `attach` 登记、最后登记清单。顺序不能反：登记以后引擎随时会读 `export()`，还没读进来的空表会被当成「本机是空的」，被别的机器的内容直接盖掉（虽然盖之前留 `.bak`，也不该发生）。
- 清单（`ManifestSync`，`order = 0`，最先处理）：别的机器改了、本机没改 → `adopt_manifest` 整份换上：多出来的项建出来并登记，没有了的项删掉本机文件（留 `.bak`）、注销。两边都改了 → `merge_manifests`：按清单的 `update_time` 取较新的一边的名字、分组、属性（`access`）和顺序，只有一边有的补上，`deleted`、`deleted_groups` 取并集，所以删掉的不会被另一边带回来。
- 表和文档（`SheetSync`、`DocSync`，`order = 10`）：两边都改了 → `conflict_copy`：本机那份另存成一项「原名（冲突副本 月-日 时:分）」（同一分组、同样的属性，保密的副本也保密），原来那项用别的机器的，弹一条提示。新装的机器第一次同步时本机是空的（`is_empty`），直接用别的机器的，不出冲突副本；空的项也不往上传，有了内容再传。
- 删除：本机删（`remove`）→ 清单记墓碑，`cloud.unregister(id, delete_remote=True)` 让引擎把保险箱里那份也删了。别的机器照清单删。保险箱里那份没了、清单里却没记删除（两边对不上）时，`on_remote_deleted` 不删本机的，把本机那份传回去：宁可多一份，也不凭一条墓碑删用户的东西。
- 覆盖本机文件之前都留 `.bak`（`TaskTable.replace`、`Doc.replace`、`_discard`）。
- 原来的 Google Sheets 整表同步（`CloudSheet`、`sections.py`、`table_upload` / `table_download`）已删掉；`config.ini` 里的 `GoogleWork` 不再影响记事本（AI 语音的工作日志还在用它）。

## 命令与事件

命令：`notebook_items / views / show / select / current_view / add / rename / delete / groups / group_add / group_rename / group_delete / move / set_access`、`table_get / set_cell / insert_row / delete_row / add_col / move_row / swap_cells / delete_col / convert_to_llm`、`doc_get / doc_set`、`notebook_export`。登录、同步、历史版本的命令在 `visuhive_account`（`visuhive_status / login / logout / sync / versions / version / restore`），界面直接调。

推给页面：`notebook`（清单与分组变了，含 `items` 与 `groups`）、`notebook_view`（MCP 或别的页面切换了当前分页）、`notebook_scroll`（将文档第 N 行或表格第 N 行滚到视口顶部）、`notebook_select`（选中/高亮文档行段或文本、表格行或单元格）、`sheet`（整表快照，整表重绘）、`sheet_cell`（改了一格）、`doc`（某篇文档）。AI 改的内容、同步来的内容也走这些事件刷新。界面另外听 `visuhive_account`（登录与同步状态）。

## 工具与组件

`notebook_list / notebook_read_all / notebook_create / notebook_show / notebook_select / notebook_current_view / notebook_state`、`notebook_groups / notebook_group_create / notebook_group_rename / notebook_group_delete / notebook_move`、`table_read / table_set_cell / table_update_cell / table_insert_row / table_delete_row / table_move_row / table_add_column / table_delete_column`、`doc_read / doc_write / doc_append`。组件 `Notebook`：`be_read`（read，目标 `panel:table`）、`list`、`show`、`select`、`current_view`、`read_table`、`read_doc`、`append_doc`。

分组工具：`notebook_groups` 只读，其余是 `write`、目标 `panel:table`（记事本标了只读时被门阀拒绝）；分组参数可给 id 或名字（`group_ref` 先按 id 再按名字找，找不到列出全部可选）；都调和侧栏同一组 `Notebook.add_group / rename_group / remove_group / move_item`，所以规则一致、改完推 `notebook` 事件刷新侧栏。`notebook_create` 可带 `group`。`notebook_list`（`items_summary`）每项带分组名。

「更多」分组（Agent 管理）的三个虚拟页 id：`schedule`、`agent-memory`、`authorized-folders`；`notebook_show` 先校验 id（若给了 `line` / `row` 还校验行号范围），宿主持久化 `notebook_view` 并经 SSE 同步所有页面，带行号时再推 `notebook_scroll`。`notebook_select` 校验目标与行号/列名/匹配文本后切换分页并推 `notebook_select`。

## 属性（读写 / 只读 / 保密）

约定在 `../mcp-contract.md` 第 3 节；这里是本机这一半。

- 存：清单项的 `access`，只有 `read`、`secret` 时才写；没写、写了别的值都按 `write`（`normalize_access`）。`_adopt_dict`、`merge_manifests`、`Notebook.add`（冲突副本带上原来那项的）都经 `_with_access` 整理，所以读本机文件、合并、同步来的清单都保留它。改：`notebook_set_access(id, access)` → `Notebook.set_access`，存清单、推 `notebook` 事件、`cloud.mark_dirty("notebook.json")`。
- 约束对象是大模型，所以只在大模型走的路上查，用户的界面命令（`doc_get / doc_set / table_* / notebook_*`）一概不查：
  - MCP 工具和组件 `Notebook` 的方法（同一个函数）：读一项用 `ai_sheet(id)` / `ai_doc(id)`，写一项用 `ai_sheet(id, write=True)` / `ai_doc(id, write=True)`。保密的和不存在的报同一句「没有这张表 / 没有这篇文档：x（现有：…）」，「现有」里也不列保密的，不露出它在；只读的写操作报「「名字」是只读的，不能改……」。`notebook_move` 对只读和保密的项也拒绝（写一律拒绝）。
  - 列表和全文：`notebook_list` / 系统提示用的 `items_summary`、`notebook_read_all`、`notebook_groups`（`groups_summary`）、`notebook_state`、`notebook_group_delete` 的回执都只看 `ai_visible_items()`（去掉保密的），只读的标「只读」。
  - 切页、选中：`notebook_show`、`notebook_select` 的工具版本按 `ai=True` 找分页，保密的当作没有（选中时的文本匹配也就搜不到它）。
  - 当前分页是保密的：`notebook_current_view`、`notebook_state` 只说「一项保密内容」；`item_title()`（AI 对话系统提示里「用户在看哪一项」）同样回「一项保密内容」。
  - 讲述：AI 语音扩展取默认「表格」改用 `ai_table()`，那张表保密时回 `None`，讲述照常、只是没有表格数据。
- 分页 Tag 的只读和这里的属性是两道关：Tag 在门阀（`access_control.authorize`）里拦整个记事本，属性在工具函数里拦单项，两道都过才能写。
- 侧边栏：只读、保密的项后面一个 12px 的 SVG 标记（`.side-access`，只读是划掉的笔、`--muted`；保密是锁、`--accent`），`title` 第二行写它对 AI 意味着什么；标题包进 `.side-item-title`，太长时省略号不盖住标记。右键「属性 ▸」打开 `#notebook-access-menu`（和「移到分组…」一样在原菜单的位置换成子菜单），三项 `role="menuitemradio"`、当前那项 `aria-checked="true"` 并打 ✓，点当前那项什么都不调，改了 toast 一句。

## 历史版本（界面）

数据和恢复在 `visuhive_account`（机制见 `visuhive_account.md`「历史版本」），这里只有界面：

- 侧边栏右键「历史版本…」（`[data-history-entry]`，打开菜单时按 `account.signedIn` 显示或藏起来）打开 `#notebook-history-dialog`（宿主对话框约定：`dlg`，`form` 是第一个子元素，`h3` 是 `form` 的第一个子元素）。对话框本身不滚：版本列表和预览两栏放在固定高度里各自滚。
- 打开时 `visuhive_versions({key: id})`，列表每版一个 `button.side-item.notebook-history-version`（时间、谁改的，最新的标「当前」），默认选中最新的；点一版 `visuhive_version({key, version})`：文档用 `/markdown.js` 的 `render` 画进 `.md`（它先整体转义 HTML，内容里的标签按文字显示），表格用 `textContent` 拼成 `.md .md-table table`，删除记录和读不到的显示一句说明。换项、换版、关框时用递增的 token 丢掉没回来的旧请求。
- 「恢复到这一版」：选中最新的、删除记录、读不到时禁用；点了先 `confirmText`，确认后 `visuhive_restore({key, version})`，成功关框并 toast。内容由后台经同步适配器放回本机，界面照常从 `sheet` / `doc` 事件刷新。退出登录（`visuhive_account` 事件 `signedIn: false`）时开着的对话框自动关上。

## 关键流程

- 文档所见即所得：没改的块原样保留源码，改过的块从 HTML 转回 Markdown；右键「详细编辑」改源码。
- 跨格子选中再删字（或直接打字替换）时，浏览器会把选到的格子清空、留下表格骨架（`| | |`），转回 Markdown 时就是一张空表。2026-11-21「机器学习英语」就是这样丢的（11 月 14 日 04:40 在本机自动保存，再由旧的 Google 同步传了上去）。所以：`Doc.set` / `Doc.replace` 改写前把旧内容存进 `task/history/<id>/<时间>.md`（`remember_previous`，空的和没变的不存，每篇留最新 `DOC_HISTORY_KEEP = 50` 份，删文档时历史不删）；`saveDocView` 一次少了 80 字以上且超过三成时 toast 提示。这份本机历史还没有界面，要找回时从这个文件夹拿（登录了 VisuHive 的，也可以从「历史版本…」里恢复保险箱留的版本）。
- 远程切页：前端先显式提交当前文档或表格的焦点内编辑，再隐藏旧视图，避免绕过 `focusout` 保存。
- Agent 滚行置顶与内容选中：`ui.js` 收到 `notebook_scroll` / `notebook_select` 时，若目标表或文档正在异步拉取（`table_get` / `doc_get`），把操作挂入待执行状态，在 `render` / `renderDoc` 完成后精确滚动 `.table-scroll` 使目标行位于视口顶部（表格扣掉 sticky 表头高度），并用主题变量高亮选中行/格（`.selected`、`.selected-cell`）或文档块与文字选区（`.doc-selected-block` + DOM `Range`）。`docFromView` 保存前先清理 `.doc-selected-block`，确保未编辑块的 `outerHTML` 比对不受影响。
- 表格只能删空行、空列（表头名字不算内容）；计划表格的状态列不能删、不能加列。
- 计划任务视图只是界面：数据和调度在 AI 语音扩展（`ai_schedule_*` 命令、`ai_schedule` 事件），「执行」列显示后台生成的 `description`。
- Hub 大类：宿主 `layout.js` 管分页位置，这里只列出来、选中时让宿主显示在内容区。
- 自定义分组与文件移动：侧栏顶部 `#notebook-add-group`（24x24 文件夹 SVG 图标）调用 `promptText` 新建自定义分组（id 形如 `group_xxxxxx`）；内置分组 `sheet`（默认「表格」）、`doc`（默认「MD」）在前，自定义分组居中，`schedule`（默认「更多」）固定在末尾。旧默认名「Agent管理」（`LEGACY_BUILTIN_TITLES`）读清单或合并云端时按现在的默认名显示，用户改过的名字不动。各分组右侧「…」按钮打开 `#notebook-group-menu`（内置分组仅支持重命名展示标题、不可删除；自定义分组支持重命名与删除，删除时仅将该组内条目的 `group` 重置回按 `kind` 的默认分组，绝不删除底层 `.csv`/`.md` 文件）。条目右键菜单 `#notebook-menu` 的「移到分组…」打开 `#notebook-move-menu`，调用 `notebook_move` 修改条目 `group`。
- 分组折叠：分组标题是 `.side-toggle` 按钮（小三角 + 名字，`aria-expanded`），点它切换 `.side-group.is-collapsed`，折叠时只留标题行，`＋`、`…` 不触发折叠。折叠的分组 key 存在宿主 `ui.json` 的 `notebook_collapsed`（宿主只校验成去重的字符串列表；每台机器各记各的，不进 `notebook.json`、不同步云端），改了就 `ui_settings_set`，顺手丢掉已删分组的 key。启动照原样恢复，不因为 `notebook_view` 指向折叠组里的项就展开；`notebook_view` / `notebook_scroll` / `notebook_select` 事件、Hub 发送和「跳转到 Hub」、在折叠组上点「＋」新建，会先展开目标项所在的那一组（`reveal`）再切过去。

## 测试

`test_fit_height_browser.cjs`、`test_hub_side_browser.cjs`、`test_schedule_exec_browser.cjs`、`test_group_fold_browser.cjs`（分组折叠）、`test_account_browser.cjs`（登录、同步状态、立即同步、退出）、`test_doc_shrink_browser.cjs`（跨格子删字清空表格时提示）、`test_access_history_browser.cjs`（属性标记和子菜单、历史版本对话框的列表 / 预览 / 恢复，`SHOT_DIR` 给了就截图）；后端 `backend/test_notebook_*.py`（含 `test_notebook_ui_tools.py`、`test_notebook_groups.py`、`test_notebook_agent_groups.py`、`test_notebook_doc_history.py`（文档历史版本）、`test_notebook_access.py`（属性的存、合并、冲突副本，工具和组件对保密、只读的约束，系统提示不带保密项，界面命令不受限）、`test_notebook_sync.py`——真的同步引擎配假保险箱，另一台机器新建、删除、两边都改的冲突副本、清单合并）。
