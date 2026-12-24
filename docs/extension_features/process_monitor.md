# 进程状态监听（process_monitor）· 产品功能

一级：`../extension_user_workflow/process_monitor.md`。三级：`../extension_mechanism/process_monitor.md`。

- 按可执行文件名观察启动 / 停止边沿；只观察登记过的名字。现有。
- WinAuto 启动前已在跑的程序不算启动事件。现有。
- 不读命令行、文件内容、窗口内容。现有。
- 计划任务的「进程启动 / 进程停止」触发器和 `process_status` 工具由它提供。现有。
