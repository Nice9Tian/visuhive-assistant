# devserver：在 Linux 上开发界面

给 Ubuntu / Linux 开发账号用。后台照旧只监听 `127.0.0.1`；
浏览器（本机、手机、别的电脑经 Tailscale）只连这里起的 Vite，Vite 再把请求转给后台。Windows 上的安装版和壳不用这里的任何东西。

| 文件 | 作用 |
|---|---|
| `vite.config.js` | Vite 配置：发 `web/` 原文件、转发后台的路径、改了文件整页刷新 |
| `peer_uid.js` | 查本机连接属于哪个账号（`/proc/net/tcp`），挡住同机别的账号，见「同一台机器上的别的账号」 |
| `start.sh` | 起后台和 Vite（前台一起跑，或给 systemd 分开跑），打印浏览地址 |
| `systemd/` | 常驻用的 systemd 用户服务模板和环境变量文件模板 |
| `run_browser_tests.mjs` | 依次跑全部界面 Node 测试（`web/test_*.cjs`、`extension/**/test_*.cjs`） |
| `package.json`、`package-lock.json` | 固定版本的 `vite` 和 `playwright-core`，`npm ci` 安装 |

## 一次性准备

```bash
cd <clone>/devserver && npm ci                           # 装 vite 和 playwright-core（只在 devserver/node_modules）
/opt/python/3.12/bin/python3.12 -m venv <clone>/.venv    # 后台的 python；start.sh 缺省用 <clone>/.venv/bin/python
<clone>/.venv/bin/pip install -r <clone>/requirements.txt
```

## 前台跑（开发时）

```bash
bash devserver/start.sh                                       # 只给本机：Vite 听 127.0.0.1
WINAUTO_VITE_HOST=tailscale WINAUTO_VITE_ALLOWED_HOSTS=<机器的 MagicDNS 名> bash devserver/start.sh   # 给手机、别的电脑
```

- 两个端口不设时用 `port-gate alloc -n 2` 从本账号的端口段分；要固定就设 `WINAUTO_PORT`（后台）和 `WINAUTO_VITE_PORT`（Vite）。
- 两个都起来以后，终端打印**一次**带 `?token=` 的浏览地址。第一次打开时后台回 302 和 Cookie，地址栏里的 token 随即消失；
  之后直接开 `http://<地址>:<Vite 端口>/` 就行，Cookie 一直有效（token 固定在文件里，后台重启也不变）。
- Ctrl+C 一起停。后台或 Vite 有一个退出，另一个也停。后台收到 SIGTERM（`start.sh` 收尾、`systemctl --user stop/restart`）
  和 Ctrl+C 一样，先跑完扩展的退出钩子再退出。
- 用户数据目录缺省 `${XDG_DATA_HOME:-~/.local/share}/WinAuto`（`WINAUTO_DATA_DIR`），后台的工作目录切到这里，和壳一样；
  token 文件缺省 `$WINAUTO_DATA_DIR/dev-token`（`WINAUTO_DEV_TOKEN_FILE`），后台没有就建，权限 0600。
- `WINAUTO_NO_STARTUP=1` 不跑扩展的启动钩子，原样传给后台。其余变量见 `start.sh` 开头。

改了什么、要做什么：

| 改了 | 结果 |
|---|---|
| `web/`、`extension/`、`theme/` 里的 html / css / js / 图片 | 打开的页面自动整页刷新 |
| 后台或扩展的 `.py` | 不会自动生效，重启后台（前台模式重跑 `bash devserver/start.sh`；常驻时 `systemctl --user restart winauto-backend`） |

## 常驻（systemd 用户服务）

```bash
mkdir -p ~/.config/winauto ~/.config/systemd/user
cp devserver/systemd/dev.env.example ~/.config/winauto/dev.env      # 改端口、路径、MagicDNS 名
port-gate check <后台端口> <Vite 端口>                               # 端口要在本账号的段里且空闲
cp devserver/systemd/winauto-*.service ~/.config/systemd/user/      # clone 不在 ~/WinAuto 就改里面的 %h/WinAuto
systemctl --user daemon-reload
systemctl --user enable --now winauto-backend winauto-vite
loginctl enable-linger "$USER"                                     # 没登录也常驻；没权限就请管理员开
```

- `winauto-vite` 的监听地址固定取 `tailscale ip -4`：Tailscale 没起来时每 5 秒重试，等满 `WINAUTO_TAILSCALE_WAIT`（缺省 120 秒）退出，
  再由 systemd 隔 5 秒重启。它不会监听 `0.0.0.0`，`vite.config.js` 和 `start.sh` 都拒绝。
- 两个服务都是 `Restart=on-failure`。后台重启不用重启 Vite，页面的 SSE 会自己重连。
- 日志：`journalctl --user -u winauto-backend -u winauto-vite -f`。后台的 `WINAUTO_READY` 行（带 token）被 `start.sh` 滤掉，不进 journal；
  Vite 的日志里出现的 `?token=…`（比如后台没起来时的「http proxy error: /?token=…」）一律打成 `token=***`。
- `dev.env` 里的两个端口是占位符，要换成本账号段里的端口；没换时 `start.sh` 报错退出（systemd 会每 5 秒重试，`journalctl` 里能看到原因）。
  挑段尾的两个端口：`port-gate alloc`（前台跑 `start.sh`、跑测试时用它）从段首往后分，只避开正在监听的端口，
  常驻服务没在监听的空当（开机等 Tailscale 最多 120 秒、崩溃后隔 5 秒重启）里，段首的固定端口会被分给别的程序，服务就一直起不来。
- 要浏览地址：`set -a; . ~/.config/winauto/dev.env; set +a; WINAUTO_VITE_HOST=tailscale bash devserver/start.sh url`。

## 同一台机器上的别的账号

浏览器的 Cookie 只按主机名隔离、**不按端口**：用户在手机上经 `http://<Tailscale IP>:<Vite 端口>/?token=…` 拿到 `winauto_token` 以后，
再打开同一个 IP（或同一个 MagicDNS 名）上**任何端口**的页面，浏览器都会把这个 Cookie 发过去，包括本机别的账号起的服务。
这一点改不了（纯 HTTP 下没有按端口隔离的 Cookie），所以改成让别的账号拿到了也用不上（只在 Linux 上，读 `/proc/net/tcp` 查连接属于哪个 uid）：

- 后台只接受本账号的进程连进来（`backend/server.py` 的 `peer_uid`）；别的账号带着正确的 Cookie 直连 `127.0.0.1:<后台端口>` 也会被断开。
- Vite 收到的连接如果来自本机，必须是本账号的进程；手机、别的电脑经 Tailscale 来的照常放行。别的账号经本机的 Tailscale IP 连 Vite 会被断开。
  本机来的连接查不到属主（对方发完请求立刻关掉时，内核会把属主清掉）也断开，不靠这个混过去。
- Vite 连后台时先确认 `127.0.0.1:<后台端口>` 上听着的是本账号的进程，才把请求（带 Cookie 或 `?token=`）发过去。
  后台没起来、或端口在这段时间被别的账号占着时，浏览器拿到 502，Cookie 和 token 一个字节都不出去。

别的页面不用拿到 token，也能让浏览器带着 Cookie 去请求（CSRF）。这一条和账号无关，Windows 上直接用浏览器打开后台时也一样，后台照样挡：

- `POST /api/call` 只执行本页面自己发的请求：`Sec-Fetch-Site` 有的话必须是 `same-origin`（或 `none`），`Content-Type` 必须是 `application/json`。
  同一主机名别的端口的页面发来的是 `same-site`；它要发 JSON 又得先过 OPTIONS 预检，后台不答，请求发不出去。经 Vite 转发时这两个头原样到后台。

还剩下的风险和做法：

- token 本身还是会被同一主机名上别的账号的页面看到。别在同一个 IP / MagicDNS 名上打开别的账号的页面；要看就换个浏览器或无痕窗口。
- 怀疑 token 泄露了：删掉 token 文件（`$WINAUTO_DATA_DIR/dev-token`）再重启后台，会生成新的；之后用 `start.sh url` 拿新的浏览地址重新打开一次。
- 拿到 token 的人如果能从**别的机器**经 Tailscale 连到 Vite，上面的检查挡不住（那是用户自己的设备会走的路）；Tailnet 里的设备要可信。

## 请求怎么走

| 请求 | 谁处理 |
|---|---|
| `web/` 里存在的文件（`/`、`/main.js`、`/style.css`、`/wallpaper/renderer.js`……），GET / HEAD，带 `winauto_token` Cookie | Vite 原样发出；HTML 只在 `<head>` 后插一行 `<script type="module" src="/@vite/client">` |
| 同上但没带 `winauto_token` Cookie（没打开过 `?token=` 地址的设备） | 后台（回 403，和直连后台一样；不会先给一个空界面外壳） |
| `/?token=`、`/detached.html?…token=`、`/wallpaper.html?…token=` | 后台（302 + `Set-Cookie`，经代理原样到浏览器） |
| `/api/call`、`/api/events`（SSE）、`/ext/…`、`/theme/…`、`/shortcut/icon`、`/stick/icon`、`/desktop/frost` | 后台 |
| 所有 POST（`/api/call`、`/mcp` 等扩展登记的接口），以及其他 `web/` 里没有的路径 | 后台 |
| `/@vite/…`、`/@fs/…`、`/__…`、`/node_modules/…` | Vite 自己 |

- 转给后台时 `changeOrigin` 把 `Host` 改成 `127.0.0.1:<后台端口>`，后台的 Host 校验照常通过；Cookie 原样透传，Vite 不加、不改、不保存。
  Linux 上转发前先确认后台是本账号的进程，连进 Vite 的本机连接也要是本账号的（见上一节）。
- Vite 自己的 Host 校验在所有中间件之前：浏览器地址栏只能是 IP、`localhost` 或 `WINAUTO_VITE_ALLOWED_HOSTS` 里的名字，别的一律 403。
- SSE：逐块转发不缓冲；后台的流开头没有正文，代理收到响应头就先发给浏览器（不然页面的连接状态要等 15 秒的第一个 ping）；页面关掉时 Vite 断开到后台的连接。

**为什么 `web/` 不经 Vite 转换**：扩展的脚本由后台发出、写死 `import "/api.js"`、`"/ui.js"`。Vite 转换过的模块改过一次后，
导入会变成 `/api.js?t=…`，同一个模块就有两份（两条 SSE、两份状态）；`import(ext.web.script)` 会被包成 `…?import`；
`style.css` 的 `@import url("/theme/…")` 会被拿去内联，而 `/theme/` 在后台；`wallpaper/renderer.js` 是打包好的 3.8MB 产物。
原样发出，浏览器拿到的字节和后台发的一样，界面行为和真机一致；代价是没有模块级热替换，改了就整页刷新。

## 界面浏览器测试

```bash
WINAUTO_TEST_CHROME=/usr/bin/google-chrome node devserver/run_browser_tests.mjs            # Linux
node devserver/run_browser_tests.mjs clock weather                                         # 只跑路径里含这些字的
```

- 测试经 `web/testing_browser.cjs` 拿 Playwright 和浏览器：设了 `NODE_PATH` 就和以前一样 `require("playwright")`；
  没设就用这里的 `node_modules/playwright-core`。没设 `WINAUTO_TEST_CHROME` 时照旧开 Edge（`channel: "msedge"`），Windows 上行为不变；
  设了就用那个浏览器，并加 `--password-store=basic --use-mock-keychain`。每次都是 Playwright 新建的临时用户目录。
- 天气、流光的测试要起 Python QA 服务：`WEATHER_PYTHON` / `GLOW_PYTHON` 指向 `.venv/bin/python`。
- Linux 上过不了的：`extension/glow/test_native_audio.cjs`、`test_native_gpu.cjs`、`test_native_resources.cjs`
  要壳编译出的 `telemetry_probe.exe`（Win32 遥测），只在 Windows 上跑；`run_browser_tests.mjs` 在非 Windows 上没设 `GLOW_PROBE` 时把它们记为「跳过」。
  Windows 上它们缺省找 `shell/src-tauri/target/debug/telemetry_probe.exe`，没编译过壳的 clone 用 `GLOW_PROBE` 指向一份编译好的。
- 每个测试文件单独一个进程、缺省 300 秒超时（`--timeout`）；Linux 上超时或测试退出后，连同它没收干净的子进程（Python QA 服务、浏览器）一起结束。
- 日志缺省写 `artifacts/browser-tests/`（不入库），`--out` 可改。
