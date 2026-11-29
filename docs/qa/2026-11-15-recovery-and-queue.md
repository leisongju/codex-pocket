# 中断恢复发送与排队消息管理

- `systemError` 不再被当作无控制权；清除错误轮次的陈旧 activeTurn，允许新输入。用户发送时可在同一共享 daemon 内加载 notLoaded 会话，保留原会话 ID 和设置。
- 已断开的 SSH 在首次执行写命令前重连；写入开始后不自动重放。共享服务不可用时，“立即引导”不会悄悄降级成排队。
- ＋菜单在有无当前 turn ID 时均提供排队 / 立即引导，发送与轮询不重置用户选择。服务器根据实时状态决定当前轮次引导或新轮次发送，中途问题回答直接引导。
- 新增 queue_list / queue_manage；队列每 3 秒独立刷新，按服务器顺序显示在输入框上方，goal 存在时放在 goal 上方，使用相同材质和紧贴堆叠。
- 修改使用 thread/queue/update，保留非文本附件；删除检查 deleted 结果；当前任务已结束时用 queue/start 启动原队列项。
- 活跃轮次提升为引导需要 delete + steer 两步。删除前保存原始输入，保留原 clientUserMessageId；若传输结果不明，显示“引导结果待确认”的原文卡片，不重复发送。恢复文件仅在用户服务器私有状态目录保存。已被桌面消费的条目不重复引导。

验证：Python 98 项、Swift 48 项单元测试通过；模拟器队列编辑 / 撤回 / 引导与 goal 上下位置 UI 测试通过。检查截图确认紧贴排列。Release 编译通过并安装到连接的 iPhone。

真实服务器只读检查：queue_list 0.006 秒，当前队列为空；原会话仍 shared / busy / controllable。测试未向用户会话发送消息，未改动真实队列或 goal，未用重置卡。错误恢复与写操作的断线竞态通过模拟接口验证，未人为断开用户运行任务的服务器网络。

部署备份后缀：`.before-recovery-queue-20261115`。只重载 Pocket adapter 及其 proxy，未重启共享 Codex daemon；重载时持有手机写请求锁。

日志：`/tmp/pocket-queue-tests.log`、`/tmp/pocket-queue-device.log`。
截图：`/tmp/pocket-queue-attachments/B420985E-FBAE-47C0-B137-614EA5EE5498.png`。
