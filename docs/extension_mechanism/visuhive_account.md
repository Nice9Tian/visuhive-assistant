# VisuHive 账号（visuhive_account）· 机制

二级：`../extension_features/visuhive_account.md`。服务器那一侧在 VisuHive 仓库（`Nice9Tian/VisuHive`）：账号服务的 `/api/account/notebook/…` 和保险箱服务 `/api/vault/…`，说明在它的 `docs/vault.md`。

## 文件

| 文件 | 管什么 |
|---|---|
| `main.py` | 服务器地址、组装、界面命令 `visuhive_status / login / logout / sync / versions / version / restore`、启动和退出钩子、`visuhive_account` 事件 |
| `vh_session.py` | 登录状态：凭证、数据钥匙、换访问凭证；`DpapiStore` 存 `keys\visuhive.bin` |
| `vh_client.py` | 两组接口的 HTTP 请求（httpx），失败翻成 `ApiError` / `Conflict` |
| `vh_crypto.py` | 每一条的加密格式（和 VisuHive `docs/vault.md` 一致）、内容指纹 |
| `vh_remote.py` | 同步引擎眼里的保险箱：按键读写内容，加解密和换凭证都在这一层 |
| `vh_sync.py` | 同步引擎：登记适配器、对账、冲突、轮询 |
| `vh_history.py` | 历史版本：列出各版（写入者换成「这台电脑」等）、解开某一版给界面预览、恢复到某一版 |
| `requirements.txt` | `cryptography`、`httpx`（venv 里本来就有，写出来是为了不依赖别的包顺带装上） |

模块名都带 `vh_` 前缀：扩展文件夹会加进 `sys.path`，`client`、`sync` 这种名字容易和别的扩展、第三方包撞。

## 服务器地址

环境变量 `WINAUTO_VISUHIVE_ORIGIN` > 用户数据目录 `config.ini` 的 `[VisuHive] origin` > `extension.ini` 的 `[visuhive] origin`（缺省 `https://visuhive.com`）。本机开发指到 VisuHive 仓库的 `node account/dev.mjs`（`http://127.0.0.1:5830`）。凭证里记着是哪台服务器发的，换了地址原来的凭证不用。

## 登录状态（vh_session.py）

- 登录：`POST /api/account/notebook/login`（账号名、密码、设备号 `winauto-<随机>`、设备名「WinAuto · <计算机名>」）→ 访问凭证（两分钟，只放内存）、恢复凭证（三十天）；接着 `POST /notebook/data-key` 取数据钥匙。取不到钥匙就当登录失败，并通知服务器作废刚建的登录。
- 存：`keys\visuhive.bin`，DPAPI 加密的 JSON（服务器地址、账号、登录号、设备号、恢复凭证、钥匙编号、钥匙）。不存密码。
- 换访问凭证：剩不到 20 秒就拿恢复凭证 `POST /notebook/recover` 换一组，新的恢复凭证马上写回文件。请求号是 `rot-` 加旧恢复凭证的 SHA-256 前 40 位：换到一半断了、或换完没来得及写文件，下次拿同一个旧凭证、同一个请求号再换，服务器十分钟内回同一组新凭证。
- 服务器回 401 / 409（作废、被别人用过、重放过期）：清掉 `keys\visuhive.bin`，回到没登录，`reason` 给界面看。连不上（`status=0` 或 5xx）不算失效，凭证留着下次再试。
- 退出：先 `POST /notebook/logout`（连不上也照样在本机退出），再删 `keys\visuhive.bin`。
- 保险箱回 401：先作废内存里的访问凭证换一组再试一次，还是 401 才当没登录（`vh_remote.py`）。

## 加密（vh_crypto.py）

每一条：内容 JSON（键排序、无空格）→ zlib → AES-256-GCM（12 字节随机 IV，附加数据 `winauto-vault/v1|<账号编号>|<键>`）→ `{"v":1,"alg":"A256GCM","kid":<钥匙编号>,"z":1,"iv":…,"ct":…}`。钥匙编号对不上（服务器上的钥匙换过）先重取一次钥匙；还对不上、或者解不开，这一条当作读不了，用本机的内容覆盖（`vh_remote.py`）。

## 同步引擎（vh_sync.py）

适配器的接口写在文件头：`order`、`export()`、`apply(payload)`、`resolve(local, remote)`、`is_empty(payload)`、`on_remote_deleted()`。现在登记的有：记事本清单（`order 0`）、每张表和每篇文档（`10`）、Agent 记忆（`20`，键 `agent_memories`）。

对账记录 `visuhive-sync.json`（用户数据目录，不是秘密）：`account`、`head`（上次看到的账号写入计数）、`items: {键: {version, digest}}`（上次对上时保险箱的版本和内容指纹）、`deletes`（本机删了、还没删到保险箱的键）。

一轮：

1. 换了账号 → 对账记录清空重来。
2. 先把 `deletes` 里的键在保险箱里删掉。
3. `GET /api/vault/items?ifHead=<head>`：没变就只看本机有没有改（指纹和记录不同 → 传）。
4. 变了就按 `order` 一条条看。本机从没对过的：直接取保险箱那份；保险箱没有 → 传本机的（本机是空的就不传，等有内容）。对过的：保险箱版本比记录新 → 取回来；本机也改了 → `resolve`；没改 → `apply`。
5. 传的时候带「我是基于第几版改的」；撞上 409 就取回那一版再 `resolve` 一次，最多四次。
6. 新装的机器第一次对：本机是空的（`is_empty`）直接用保险箱的，不出冲突副本。
7. `head` 只记这一轮开始时看到的值：这一轮里别的机器写进去的，下一轮才看得到，不会漏。
8. 清单处理完可能新登记了表和文档，同一轮里接着处理它们。

登记表（键 → 适配器、键 → 登记者 `owner`）和它的锁由调用方经 `shared` 传进引擎；`main.py` 放在 `registry.process_state("visuhive_account.sync")`。运行中更新只重挂本扩展时，记事本、Agent 记忆没重挂、不会再登记一遍，新引擎拿同一份登记表和同一份对账记录接着同步。登记者自己被卸下（运行中更新、扩展被删）时，`main.py` 的 `on_extension_unload` 监听调 `drop_owner(ext_id)` 撤掉它的适配器（旧模块的对象），对账记录留着；它重新挂上后在启动钩子里再登记同一个键，接着上次的版本对。同一个键再登记就替换旧的。`stop()` 置停止并等同步线程退出，最多 `STOP_WAIT = 10` 秒（正在跑的一轮跑完），免得旧引擎和新引擎同时写 `visuhive-sync.json`。

什么时候跑：本机改了 1.5 秒后（连续改只跑一次）；登记新的一条 0.5 秒后；平时每 60 秒；失败了退避 30 秒、1 分钟、2 分钟……最多 5 分钟。一轮出错不会让线程死掉。没登录时一轮什么都不做。

状态 `idle / syncing / offline / error` 和 `lastSyncAt` 随 `visuhive_account` 事件推给页面；退出登录时清回 `idle`。

## 历史版本（vh_history.py）

保险箱每次写（PUT、DELETE）都留一版，每条最近 50 版，记着写入者 `writer = {kind, loginId, name}`（`../mcp-contract.md` 第 2 节）。

- 接口：`vh_client.Api.versions(token, key)` → `GET /api/vault/items/<key>/versions`（新的在前，不带内容）；`Api.version(token, key, n)` → `GET …/versions/<n>`（带 `data`，删除记录是 `null`；被裁掉的回 404 `no-version`）。键照旧 `quote(key, safe='')`。`VaultRemote.versions / version` 套上换凭证（401 换一组再试）；`version` 当场解密，钥匙编号对不上先重取一次钥匙，还不行就抛出去，不像同步那样当作「读不了、用本机的覆盖」。
- 谁写的（`writer_label`）：`kind = notebook` 且 `loginId` 等于本机这次登录的 `loginId`（`Session.login_id`，登录时存在 `keys\visuhive.bin` 里）→「这台电脑」；别的 `notebook` → 它的设备名（「WinAuto · 计算机名」）；`kind = mcp` →「在线 MCP · 密钥名」；没记写入者的旧版本 →「没有记录」。时间是毫秒时间戳，换成本机时间「YYYY-MM-DD HH:MM」。
- 预览（`preview`）：内容只有 `text` 的是文档（`kind: doc`）；有 `rows` 的是表（`kind: table`，带 `cols`、`rows` 和 `markdown`）；删除记录 `kind: deleted`；别的（清单、Agent 记忆）`kind: other`，给格式化的 JSON。
- 恢复（`restore`）：这一键要有登记的适配器（不在同步里的拒绝）；取那一版并解开（删除记录拒绝）；先 `sync_now()` 跑一轮，把别的设备刚写的拉下来，免得恢复的内容和没拉的新版本撞成冲突副本（这一轮没成功就拒绝，本机不动）；再 `adapter.apply(那一版)`、`mark_dirty(key)`，引擎下一轮把它当本机的改动写成新的一版。历史本身不改，恢复了还能再恢复。
- `main.py` 的三个命令都先要求登录（没登录回「还没有登录 VisuHive 账号」），`HistoryError` 和 `SignedOut` 都转成 `UserError` 给界面；连不上回「连不上 VisuHive，稍后再试」，被裁掉的版本回「第 n 版已经不在了」。

## 别的扩展怎么接

```python
sync = extensions.module("visuhive_account").sync   # 扩展没加载时 extensions.module 抛 UserError
sync.register(key, adapter, owner="table")   # owner：登记者的扩展 id，它卸下时撤掉这些登记
sync.mark_dirty(key)
sync.unregister(key, delete_remote=True)
```

AI 记事本（`table` 的 `CloudLink`）和 Agent 记忆（`agent_memory` 的 `_sync_engine`）都是用到时才去找这个扩展，找不到就只存本机；它们的 `extension.ini` 不写 `requires = visuhive_account`，这样这个扩展出了问题（比如缺 `cryptography`）也不连累记事本和记忆挂不上。本扩展 `order = 0`，先挂载、先跑启动钩子。

## 测试

`test_crypto.py`（加解密、绑账号和键、钥匙编号）、`test_history.py`（httpx 假传输层模拟保险箱的历史接口：路径和键的转义、写入者的叫法、解开文档和表格、裁掉的版本、断网；恢复经适配器放回、标脏、引擎写成新的一版、先拉别的设备刚写的不出冲突副本；删除记录、没登记、同步失败都拒绝；没登录时三个命令都拒绝）、`test_session.py`（httpx 假传输层模拟账号服务：登录不存密码、换凭证的请求号、作废后清本机、断网保留登录、离线退出）、`test_sync.py`（两台机器共用内存里的假保险箱：首传、拉取、两边都改、可合并的合并、写入那一刻撞上、墓碑、轮询不花钱、重启不重传、离线改动补传、换账号、读不了的覆盖、空的不传、清单同一轮登记新项；运行中更新：新引擎接着用没重挂的扩展的登记、登记者卸下后重新登记替换旧的、`stop()` 等线程退出）。跑法：

```
%LOCALAPPDATA%\WinAuto\venv\Scripts\python.exe -m unittest discover -s extension/visuhive_account -p "test_*.py"
```

和记事本接起来的测试在 `backend/test_notebook_sync.py`。和真服务器接起来：VisuHive 仓库 `node account/dev.mjs 5830`，两个用户数据目录、`WINAUTO_VISUHIVE_ORIGIN=http://127.0.0.1:5830` 各起一个后台，登录同一个测试账号互相改（2026-11-21 这样跑过，见 `../plan/自动化工具-CHECK.md`）。
