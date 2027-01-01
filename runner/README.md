# 出站运行器

Linux、Python 3.10+ 标准库，无监听端口。守护进程通过 `web/server/` BFF 长轮询领取任务。
每个账号分别部署，**不同账号不能共享数据根目录、工作区或凭据**。安装时复制相应组件的
`bin/` 与 `lib/` 并保留执行位，服务账号不应能修改代码。环境变量见 [.env.example](.env.example)，
由启动方注入，示例文件本身不加载。

在仓库外为各服务创建独立的 JSON 凭据文件（权限 0600），必填 `mcpKey`，使用同一目标账号的
内部 MCP 密钥。`aideskOrigin` 填自己的 HTTPS BFF 源地址（不含路径），省略时使用
`AIDESK_ORIGIN`，最终为 `https://visuhive.com`；仅本机回环联调允许 HTTP。不要把密钥写入命令行或日志。

## 本地源云盘

以专用普通用户运行，凭据默认 `/etc/neco-drive/credentials.json`，数据默认 `/var/lib/neco-drive`。
全局参数 `--credentials`、`--root` 放在子命令前，优先于 `NECO_DRIVE_CREDENTIALS_FILE`、`NECO_DRIVE_ROOT`。

```sh
runner/neco-drive/bin/neco-drive daemon
# 另一个终端，同一个服务账号及配置
runner/neco-drive/bin/neco-drive status
runner/neco-drive/bin/neco-drive import-file ./sample.pdf --no-cache
runner/neco-drive/bin/neco-drive gc --dry-run
```

导入复制普通文件到 `blobs/<摘要前两位>/<sha256>`，按内容去重，经 `import-register` 登记。
默认开启防改锁、普通可见性，≤32 MiB 预热 Vault 缓存；`--secret` 标为保密，`--no-cache` 跳过预热。
`import-manifest` 接受可信 JSON 数组，例如 `[{"path":"./sample.pdf","cache":false}]`。
服务按需推送、拉取并回收失去引用的块。数据是**明文主存**，仅授权服务组可读，需独立备份；
手动 `gc` 应先核对账号、暂停同步与导入并预演，确认后去掉 `--dry-run`（默认宽限一小时）。

系统级部署示例：[neco-drive.service.example](systemd/neco-drive.service.example)。预建专用
`neco-drive` 用户和组，代码安装到 `/opt/neco-drive-svc`。将模板去掉 `.example` 后放入
`/etc/systemd/system/`，`systemctl daemon-reload` 后 `systemctl enable --now neco-drive`。
由 systemd 创建数据目录并通过 `LoadCredential` 注入仅管理员可读的凭据；手动导入时另指定服务账号可读的凭据副本。

## Assistant

以独立非 root 账号安装并登录选用的 CLI（OpenCode、agy、Claude Code、Codex），按需配置 `visuhive` MCP。
确认该账号只能访问授权文件，CLI 会接收提示词、历史上下文和附件，可能将它们发送给所选模型服务。
使用 `runner/assistant/bin/assistant-runner` 启动；凭据路径按 `--credentials`、`ASSISTANT_CREDENTIALS_FILE`、
`~/.config/visuhive-mcp/credentials.json` 取值。启动目录按 `--workdir`、`ASSISTANT_WORKDIR`、JSON 的
`workspaceRoot`、`~/visuhive-assistant-workspace` 取值。`temp/inbox` 由运行器管理，准备附件时清理超过 48 小时的旧目录，勿用来存放其他文件。

### 模型与强度

默认是 OpenCode DeepSeek V4 Flash High (`opencode:deepseek/deepseek-flash#high`)。运行器只接受目录 ID，不从浏览器接收模型参数。除 agy 用模型本身的后缀表示强度外，内置 ID 为 `CLI:模型#强度`，每档独立续接。旧版无强度的 Flash、Claude Sonnet/Opus 及 Codex 默认选择在新目录中对应各自的 High（Codex 对应 GPT-6.3 Astra）；旧消息、计划原值和旧会话句柄不重写。切换路由仍通过对话上下文同步。

- OpenCode 2.4：Flash 使用 `none/low/high/max`，GPT-6.3 Astra 与 Fast 使用 `low/medium/high/xhigh/max`；新会话和续接均通过 `-m provider/model#effort` 指定。
- Codex CLI 0.180：`-m` + `--effort`。GPT-6 Luna 至 max，GPT-6.1 Terra 与 GPT-6.2 Sol 另有 ultra，GPT-6.3 Astra 另有 ultra、persistent。**CLI 列出不代表上游支持**，若订阅或 provider 会拒绝或改写特殊档位，应按 `.env.example` 禁用这些 ID 后再启用 GPT。
- Claude Code：`--model sonnet/opus --effort ...`，五档至 max（Sonnet 5+、Opus 4.7+，参见 [Claude Code 模型配置](https://code.claude.com/docs/en/model-config)）。若别名指向旧版本、组织设限或未登录，应禁用不支持的档位或整条 CLI。
- agy：`--model` 传完整模型 ID。Gemini 4 Neon 和 Helium 至 xhigh，Gemini 4 Carbon、Claude Sonnet/Opus 5.5 至 high。分别检查 Gemini 和 Claude/GPT 组的周与 5 小时额度，任一触底则回退到可用非 agy 路由；消息记录实际执行路由，偏好不变。

运行器按本机可执行文件和运维配置上报可选状态，不读取登录文件或发请求试用模型。配置后重启：

- `ASSISTANT_OPENCODE_GPT_ENABLED=1` 和 `ASSISTANT_CODEX_GPT_ENABLED=1` 分别确认已授权（默认关闭）。Codex 使用本机 provider；OpenCode 的 `ASSISTANT_OPENCODE_OPENAI_PROVIDER` 默认 `openai`，限字母、数字、下划线和短横线，只改执行参数，不改公开 ID。独立配置可通过 `OPENCODE_CONFIG` 指向受信文件，勿覆盖运行器的 `OPENCODE_CONFIG_CONTENT` 权限保护。
- `ASSISTANT_CLAUDE_ENABLED=0` 停用独立 Claude Code，不影响 agy。`ASSISTANT_DISABLED_ROUTES` 为逗号分隔的完整路由 ID，可按档停用（包括 Fast）。停用项在对话选择器中灰显，运行器也拒绝执行。

可用 `ASSISTANT_ROUTES_FILE` 指定 UTF-8 JSON 文件完全替换内置路由，例如：

```json
[{"id":"local:flash","cli":"opencode","model":"deepseek/deepseek-flash#high","label":"Flash High","provider":"OpenCode","cacheTtlSec":43200,"default":true,"verified":true}]
```

`ASSISTANT_DEFAULT_ROUTE` 只有匹配路由 ID 才生效，否则用首个标为默认的路由或第一项。
路由、二进制路径和静态提示词在进程启动时读取；变更后重启，已复用的 CLI 会话需重置后才会使用新前缀。
时间使用 `ASSISTANT_TZ`、`TZ` 或 UTC。运行器经 `poll` 接收对话、压缩和日程，`event` 传增量及检查取消，
`complete` 提交回复、会话和态势板。到期任务由 `schedule/trigger` 唤醒，不需要额外定时器。

只有显式加 `--migrate-schedules` 才扫描本账号的 OpenCode 数据库和 agy sidecar，上传计划至 `schedules/import`，
随后暂停或归档已确认导入或已存在的来源。开启前先核对任务内容、账号并备份；不迁移不影响云端调度。

### 用户级服务

[assistant-beats.service.example](systemd/assistant-beats.service.example) 为用户级模板。
安装 Assistant 组件到 `/opt/assistant-runner` 后，在隔离普通用户下配置 `~/.config/assistant-runner/runner.env`，
将模板去掉 `.example` 放入 `~/.config/systemd/user/`，运行 `systemctl --user daemon-reload` 和
`systemctl --user enable --now assistant-beats`。不要授予运行器管理员权限或其他账号的文件访问权。

## 测试（仓库根目录）

```sh
npm --prefix assistant ci --prefer-offline && npm --prefix web ci --prefer-offline
python3 -m unittest discover -s runner/test -p 'test_*.py'
node --test runner/test/*.e2e.test.mjs
```

使用 Node.js 24+，以普通用户运行。联调使用临时目录、回环随机端口、真实 BFF 和内存 Account/Vault 桩，不需要线上凭据。
