# Video Toolkits（video）· 产品功能

一级：`../extension_user_workflow/video.md`。三级：`../extension_mechanism/video.md`。

- 无损分段切割：按分段时长和重叠时间切，输出到指定目录，可停止。现有。
- 需要本机 ffmpeg。现有。
- Agent 和计划任务能读视频时长并预估分段、按给定路径和分段时长开始切割、看进度、停止；不弹选文件框（组件 `VideoToolkit`：`be_read`、`probe`、`cut`、`stop`）。现有。
