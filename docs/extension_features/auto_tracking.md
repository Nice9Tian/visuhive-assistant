# 自动追踪（auto_tracking）· 产品功能

一级：`../extension_user_workflow/auto_tracking.md`。三级：`../extension_mechanism/auto_tracking.md`。

- 半透明框跟随用户勾选的尚未钉住的窗口；可自动加入新出现的同类窗口；黑名单。现有。
- 只保存 exe 和窗口类的规则，不保存坐标、句柄、进程号；退出后窗口恢复。现有。
- 只改位置、大小和自己负责的显隐，不动 owner、任务栏、Z 序；已钉住、已退出、已换代的窗口拒绝。现有。
- Agent 能读、改追踪规则（自动追踪新窗口、要追踪的窗口、不再追踪的窗口），改完开着的追踪马上按新规则对一遍；只改说到的那几项（组件 `AutoTracking`：`be_read`、`be_write`）。现有。
