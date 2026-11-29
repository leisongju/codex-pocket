# 历史加载反馈与独立运行状态

## 修复

- 拉取更早记录时立即发布 loading 状态，包含等待在途刷新期间；顶部浮层转圈不占聊天布局、不拦截手势。
- 超过 5 秒显示等待秒数 / 已读取批数，不显示虚假的百分比；失败提供重试与关闭。
- 历史首页返回后立即发布运行状态，不等待补齐历史边界。侧边栏每 5 秒独立刷新状态，前台限定、请求不重叠，失败保留已有状态。
- 新只读 thread_activity 接口通过 thread/loaded/list 分页和 thread/read(includeTurns=false) 获取状态，不读取完整聊天列表或启动任务；已卸载的已知会话清除忙碌标记，未知状态不猜测。

## 实际延迟根因

前一轮虽更新了图片解析文件，旧 Pocket runtime 仍持有旧模块。真实图片约 511 万字符的 Base64 被传给 Path.resolve，复现实测约 55.7 秒；使用 savedPath 注册约 0.0001 秒。旧适配器历史读取实测约 52.29 秒。

本轮验证进程命令后，仅终止 Pocket runtime 与它的 proxy 子进程；手机自动重连并加载已修正模块。未重启共享 Codex daemon、未停止用户任务。重连后同一会话服务器侧 history_v2 读取约 0.026 秒（81 items）；这是单次服务器侧测量，不代表手机端到端延迟承诺。

运行状态接口使用完整 thread/list 的初始实现约 21.6 秒，已替换为内存会话元数据路径：实测 24 个会话约 0.151 秒。

## 验证

- Python 87 项通过，包括活动列表分页、独立运行状态、未知状态以及断线不伪造空闲状态。
- Swift 单元测试 46 项通过，包含加载期间运行状态与完成蓝点状态切换。
- iPhone Duo iOS 27.2 模拟器：2 项 UI 回归通过。500 组缓存首次仅挂载 6 组、下拉继续展开；故意延迟服务器响应 14 秒时出现转圈 / 5 秒等待提示，返回后消失并能看到旧记录；打开侧边栏存在运行标记。
- 读取并检查 UI 测试截图，等待提示可见。
- Release 真机编译通过，安装并启动 dev.codexpocket.app。Device Hub 画面确认真实会话和图片正常呈现。本轮未在真机上注入慢网络或自动滑动手势；慢响应交互使用模拟器验证。
- 未使用重置卡，未变更用户 goal。

日志：
- /tmp/pocket-loading-feedback-test.log（46 项 Swift 单元测试通过；第一版 UI 查询失败后修正查询）
- /tmp/pocket-loading-feedback-ui2.log（2 项 UI 回归通过）
- /tmp/pocket-loading-feedback-device2.log（Release 编译通过）
- /tmp/pocket-loading-attachments-passed/455D7A81-069F-4E1B-814C-24BB1810FF35.png（等待状态截图）
