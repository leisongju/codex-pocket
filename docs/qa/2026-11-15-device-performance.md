# 2026-11-15 真机性能复核

## 安装与范围

- 设备报告为 iPhone19,4，iOS 27.2.1；通过 Device Hub 操作连接的实体手机。
- 已安装 `/tmp/CodexPocketDeviceBuild/Build/Products/Release-iphoneos/CodexPocket.app`，构建日志 `/tmp/pocket-simulator-matrix-release.log` 为 BUILD SUCCEEDED。
- 使用已有真实长聊天、图片及缓存；服务器无法访问 Codex 服务，但 SSH 历史读取可用。未发送测试消息、改变任务或消耗重置卡。输入测试草稿已清空。
- 本轮为安装、实测及诊断，没有新增生产代码改动。此前模拟器优化与回归记录见 `2026-11-15-simulator-performance-matrix.md`。

## 实际交互结果

| 项目 | 观察结果 | 限制 |
| --- | --- | --- |
| 长聊天 | 已显示较早长回答及图片，可在较早内容与最新回复之间滚动，侧边栏可滚动 | 初次历史补齐等待感明显；未可靠记录一次完整顶部触发、加载反馈、锚点恢复过程，不能宣称分页无跳动全部通过 |
| 图片 | 内联图可显示；图库显示共 36 张，打开及连续切图成功，返回聊天成功 | 未观察到图片不可用；未测所有图片，也未量化网络冷加载耗时 |
| 中文输入 | 经 Device Hub 的 Toggle Software Keyboard 调出键盘后，可再次点击输入框唤起中文键盘、输入并清空草稿 | 接线不弹键盘的原因尚不能定性为 iOS 或 App 缺陷 |
| 键盘布局 | 最新回答随键盘抬升，最后一段仍可阅读；Goal 仍贴合输入框 | 不代表所有输入法、屏幕姿态均通过 |
| 附件菜单 | 键盘展开时菜单向上显示，键盘保持可见；可关闭菜单并恢复聊天 | 截图中菜单底部有裁切迹象，尚未验证完整菜单滚动，不能把菜单所有选项可达性判为通过 |

用户按要求用手指下拉后，也继续检查了镜像；较早内容可见，但缺少手势前后完整连续记录，无法单凭最终截图确认该手势触发了网络分页。镜像鼠标拖动与触摸的差异仍需分开处理。

## Instruments 数据

有效录制：`/tmp/pocket-device-all-hitches-20261115.trace`，Animation Hitches，all-processes，17:43:40.720–17:44:26.817，46.098 秒。分析只计 CodexPocket 进程。

- Hangs 阈值为 33 ms；CodexPocket 主线程有一次 **111.40 ms** 的 Brief Unresponsiveness，发生于录制开始后 18.329 秒。
- 这段采样内没有 App 秒级 hang。此结论仅限采样窗口，不代表所有启动和分页过程。
- 停顿附近调用栈主要落在 UIKit / SwiftUI 布局和事务提交；现有样本不足以把根因定位到具体业务行，不能归因于图片解码或历史 JSON。
- 显示帧表没有可靠的 App 归属，不计算或宣称 App FPS。
- 导出文件：`/tmp/pocket-device-hangs.xml`、`/tmp/pocket-device-cpu.xml`、`/tmp/pocket-device-frames.xml`。

两次键盘/滚动补录均由 xctrace 报告 Device got disconnected 提前结束：`/tmp/pocket-device-scroll-keyboard-20261115.trace` 和 `/tmp/pocket-device-keyboard-final-20261115.trace`。这两次不计为完整性能通过样本。Device Hub 控制工具亦发生过超时重置；工具等待不能计作 App 卡顿。

## 历史读取诊断

只读 SSH 读取相同聊天的四个连续 `history_v2` 页面，每页 80 个事件，服务器处理耗时分别约 33、52、47、24 ms，响应约 407、105、108、130 KB。页面以 reasoning / command / 子任务事件为主，用户消息稀疏。

客户端为补齐完整用户消息边界，最多继续串行读取 12 页；因此服务器单页处理快，不等于手机完整分页立即完成。该探测不包含手机网络与 UI 布局时间。下一步应分段记录手机请求、边界补齐、合并及首帧时间，再决定是否优化，不应通过删减历史或降低图片质量掩盖等待。

## 仍未覆盖

- 全程稳定的真机键盘性能采样。
- 顶部连续分页及加载前后锚点的完整录屏/测量。
- 冷启动缓存恢复的真机耗时分解。
- Codex 网络恢复后的发送、实时输出与排队行为。

原始 trace 留在本机临时目录，不纳入仓库或分享包；报告不包含聊天正文、账号和服务器凭据。
