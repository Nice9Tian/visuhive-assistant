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

## Assistant 服务模板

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

联调使用临时目录、回环随机端口、真实 BFF 和内存 Account/Vault 桩，不需要线上凭据。
