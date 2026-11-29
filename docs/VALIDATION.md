# 验证与后续验收

## 2026-11-14 — 重置卡与正文图片位置

- “上下文与额度”底部新增重置卡数量、逐卡到期时间、选择使用及二次确认。通过官方 `account/rateLimits/read` / `account/rateLimitResetCredit/consume` 接口；参考 https://learn.chatgpt.com/docs/app-server#auth-endpoints 。
- 使用请求固定绑定卡片 ID；不自动重发写请求。跨断线、关闭面板和重启保留同一逻辑请求的幂等键；只有服务明确返回未使用（nothingToReset/noCredit）才允许下次新建尝试。使用后重新读取卡片和额度，不在本地猜测剩余额度。
- wgc 真实只读检查：3 张卡，Asia/Shanghai 到期时间为 2026-12-01 04:20:50、12-02 06:48:51、12-13 06:43:37；周额度已用 82%，剩余 18%。未调用真实 consume，未消耗真实卡片。
- 手机演示 UI 自动验证：选卡后二次确认；取消仍有 3 张；确认后变为 2 张且移除已用卡。最终 UI 测试通过 `/tmp/pocket-reset-ui-pass.log`。早期测试在滚动到 List 懒加载行之前断言数量而失败，已修正测试定位顺序。
- Markdown 图片不再统一移到消息末尾：服务端保留文字/图片有序块，iOS 按原文位置使用原生图片组件，保留图片缓存、全屏画廊、滑动及缩放。兼容当前旧 runtime 的热修复复用已有图片资源 ID，无需重启任务。
- 真实“调研并实现 AI 场景生成方案”末条回复核对：正文、天空对比图、门廊/室内说明、第二张图、结论，共 5 个有序块。分页历史同样保留图片位置。
- 最新验证：Python 76 项通过；实机单元测试 41 项通过 `/tmp/pocket-inline-device.log`，最新 App 已安装并以正常模式重新启动。服务器只更新桥接/展示脚本，未重启共享 daemon、发送任务或修改业务文件。

## 2026-11-14 — 长任务实时消息错序

- 直接读取 wgc Codex `thread/items/list` 的原生顺序正确；Pocket runtime 将当前任务缓存中“不在最新分页”的旧消息追加到最新页末尾，造成中途用户提问与较早进展出现在新进展之后。SSH 字节传输未发现乱序。
- runtime 合并以持久化分页顺序为准，仅将晚于当前页时间边界的未持久化实时项作为后缀；给缺失时间的后续实时通知记录首次接收时间。旧缓存不会因为离开最新页而再次追加。
- bridge 为当前未重启的旧 runtime 提供原生顺序校正；部署只替换 Python 文件，没有重启 Pocket runtime、共享 daemon 或工作任务。新 runtime 启动后用内置修复，不再额外查询顺序。
- 71 项 Python 测试通过；部署后真实会话 100 个可对照条目与原生接口顺序一致，任务仍 busy，最新 FP32 进展也已返回。手机 App 已正常重启清除此前错序的内存记录。本轮没有改动手机二进制。

## 2026-11-14 — 表格竖线与图片通道恢复

- 只读核对真实会话原文，指标单元格为未转义的 `` `|disp|≤1px` `` / `` `|disp|>6px` ``，GFM 在行内代码解析前将其拆列，导致右侧百分比被丢弃。表格预处理保护代码片段中的竖线，保留普通段落与围栏代码；WKWebView 回归直接断言六个单元格和所有百分比。
- 图片读取加入只读恢复范围，每台服务器最多 2 张图片同时传输；临时 SSH 通道拒绝/关闭最多尝试 3 次，短暂退避。通道容量拒绝不重建整个连接，避免影响同时发送的消息；明确关闭的连接才恢复。写请求不自动重试。
- 限流回归覆盖 16 个请求、峰值 2、排队取消后名额归还。真实会话向前读取图片引用并验证 10 个图片响应的 Base64 数据均完整可读（约 36 KB–1.81 MB）。这是 Mac SSH 与服务器图片接口验证，未复现用户手机原始偶发 NIOSSH 错误，不能将其表述为网络故障完全消失。
- 实机单元测试包含真实 WKWebView 表格渲染验证；最终结果见 `/tmp/pocket-image-table-final.log`。

## 2026-11-14 — 实测性能回归

- 新增 DEBUG 专用 `--performance-demo`：30 组完整问答，包含长段落、Markdown 表格/公式和本地图片；关闭自动连接，交互测试不向真实服务器发送消息。
- 实机通过 38 项单元测试和 `testPerformanceFixtureInteraction`：点击输入弹出键盘、输入草稿、附件卡片位于输入框上方且保留键盘、拖动聊天收起键盘、3 轮上下滚动、横竖屏切换。截图确认实际滚动至第 28/29 组。横竖屏测试只验证聊天仍存在，不代表逐像素布局验收。
- Duo 模拟器也通过 38 项单元测试；UI 用例起初误拖到外屏系统控制区/导航栏，键盘断言失败。检查截图与 accessibility frame 后，将拖动限定到附件卡片右侧、输入区上方的实际聊天区域，最终 UI 用例通过。最终日志 `/tmp/pocket-simulator-perf-fourth.log`，结果 `/tmp/CodexPocketPerfSim/Logs/Test/Test-CodexPocket-2026.11.14_02-29-03-+0800.xcresult`；此前失败结果不计为通过。
- 实机 XCTest App 进程物理内存三轮约 90.21 / 89.85 / 89.82 MB，三轮峰值 93.15 / 90.39 / 90.00 MB；短测试没有持续增长。此指标不包括独立 WebKit 子进程，不能据此排除长期内存泄漏。
- 每轮 8 个自动滑动动作耗时约 23.66 秒，包含 XCTest 等待和事件注入，不是帧率或纯渲染耗时，不与模拟器结果直接比较。
- 正常真实会话在优化前后各进行了 20 秒 Time Profiler 采样，`potential-hangs` 均为 0 条（250 ms 阈值）。采样覆盖正常刷新，不覆盖滚动。Animation Hitches 附加失败/断开，未获得有效滚动帧率结论。
- 根据采样中的响应解析路径，将 SSH 响应文本和 JSON 解码移出 MainActor；新增测试从 MainActor 发起 3,000 条中文内容解析，断言解码实际不在主线程，且内容和服务端错误完整保留。连接状态与界面更新仍留在 MainActor。
- wgc 只读抽样 6 次均成功：2 次 history_v2 约 360 KB/107 原始条目，服务器处理 47–53 ms，总 SSH 命令耗时 1.17–1.31 秒；4 次 metadata 处理约 6 ms。总耗时包括新建 SSH 和 Python 启动，不代表 App 复用连接时的加载延迟。未发送/引导/中断真实任务，也未重启 daemon。
- 证据：`/tmp/pocket-device-perf-final.log`、`/tmp/CodexPocketDeviceBuild/Logs/Test/Test-CodexPocket-2026.11.14_02-23-19-+0800.xcresult`、`/tmp/pocket-device-pid.trace`、`/tmp/pocket-device-after.trace`、`/tmp/pocket-readonly-perf.jsonl`。最新应用已由测试安装，并以不带演示参数的正常模式重新启动。

## 2026-11-13：实机安装与手动验收

- Personal Team 签名成功，App 已安装并启动于用户的 iPhone19,4 / iOS 27.2.1。用户已信任开发证书。
- 12 项 XCTest 单元测试在实机通过。UI 自动化能进入演示聊天，但输入框和图片点击未触发预期事件，因此 UI 自动化测试仍失败，不记为通过。
- 已修正大屏默认侧栏可见性，消息输入使用原生 TextEditor。最新版本已安装。
- 用户在实机演示模式手动确认：键盘正常弹出、图片正常全屏；左右滑动页码可在 1/2 与 2/2 间切换；Goal 创建及暂停正常，状态显示已暂停。
- 上述交互结论来自用户手动验收，不是自动化通过。实机真实服务器 Goal 写入未验证；本轮没有连接或操作服务器工作任务。

## 2026-11-13：图片浏览、问答卡、Goal 与压缩

- 图片预览改为当前已加载聊天图片的分页画廊，支持左右滑动、上一张／下一张、计数、缩放及单页加载重试。问答卡改为系统白底、细边框及选中态；暗色模式自适应。
- 输入区扩大点击范围并显式请求焦点；本机模拟器 ConnectHardwareKeyboard 设置为 false。新增软键盘出现断言，尚未运行完成，不能宣称键盘问题已实测解决。
- 新增 Goal 查看、设置、预算、暂停／继续、完成、清除；`/compact` 使用服务器原生接口，运行中的会话拒绝压缩。新增操作均纳入写请求去重。
- wgc 0.167.1 专用测试会话：原目标为空，设置 paused / 1000 Token 后读回一致，再清除；压缩后读取到 contextCompaction，最终 idle。没有在用户工作会话设置目标或执行压缩。
- 新桥接已部署；重启的仅是旧 Pocket runtime 及其 disposable proxy，原共享 daemon 未重启。部署前核对已有联调会话没有待处理审批，部署后共享历史及 goal_get 成功。
- 50 项 Python 测试通过；iOS App 和 XCTest 的 build-for-testing 通过。此次新 UI 测试（画廊切换、软键盘、Goal 及问答卡）尚未执行成功。
- Mac 已升级到 macOS 27.2.1，Xcode 仍是 26.4.1。模拟器卡在运行时初始化，simctl 查询／启动超时；恢复服务后仍未完成启动。因此新版尚未安装到模拟器，也没有实机验收。
- 下一步：恢复模拟器运行时或更新 Xcode 后运行 `bash scripts/check-mac.sh`，检查实际画廊手势、软键盘、白底问答卡与目标表单，再安装供用户体验。
- 本轮末尾更新：Xcode 已变为 27.2（27B52），但提示尚未接受许可协议；需用户完成协议及首次组件安装，然后重新执行验证。上述本轮编译是在升级前的 Xcode 26.4.1 完成。

## 最新：共享 daemon 与实机连接（2026-11-12）

- 已修复共享 proxy 的 WebSocket 握手并部署到 wgc，连接模式为 shared。没有重启原共享 daemon 或原客户端代理。
- 两个客户端在同一个测试会话 UUID 中得到 `SHARED_ORIGINAL_OK`、`SHARED_CONTINUED_OK`；部署后的桥接返回 `SHARED_BRIDGE_OK`。忙碌时只加入队列，原任务完成后继续，不 steer 或改动当前任务设置。
- 对真实运行中的主会话只读取并订阅，前后 active turn ID 相同且仍为 inProgress，没有发送测试消息。
- 模拟器已打开该共享测试会话，显示三个真实回复和“SSH · 共享会话”，可以直接操作。未加载外部会话及不能直接输入的子会话保持只读。
- 最新完整回归：45 Python + 11 iOS 单元 + 2 UI 测试通过，结果包 `/tmp/CodexPocket-20261112233243.xcresult`。generic/platform=iOS 无签名构建也通过。
- 已连接目标 iPhone Duo（iPhone19,4 / iOS 27.2），配对且开发者模式开启。当前 macOS 26.5.1 / Xcode 26.4.1 无法挂载 developer disk image，且没有有效的代码签名身份，尚未安装实机。
- 实机下一步：macOS 26.6+、Xcode 27.2+，然后配置 Apple 签名 Team。参考 [Apple Xcode 系统要求](https://developer.apple.com/xcode/system-requirements)。Duo 屏幕布局、真实语音、图片上传和跨客户端审批仍需专项验收。

以下为前期验证历史，其中共享连接失败的状态已被上述结果取代。

## wgc 联调（2026-11-12）

- 通过本机 SSH 别名连接服务器，CLI 为 0.167.1，ChatGPT 登录有效。
- 桥接安装到服务器 `~/.local/lib/codex-pocket`；模拟器独立公钥以 `restrict` 追加至 authorized_keys，没有复制 Mac 私钥或修改 SSH 配置。
- 真实模型/Fast 目录、会话列表和历史读取成功。测试目录为 `~/.local/state/codex-pocket/integration-test`，未向已有工作会话发送消息。
- 后端收到 `POCKET_WGC_OK`；模拟器 App 通过主机公钥校验与密钥认证，发送 `Hi` 后显示真实回复 `Hi! How can I help?`。
- 修复新会话尚未持久化时重复 resume 的首轮发送错误；兼容新会话分页/完整历史暂不可用，合并实时通知并稍后重读。
- 非交互式 SSH 缺少代理，最初报 `workspace routing discovery timed out`。Pocket 专属 `~/.config/codex-pocket/environment.json` 配置现有服务器代理后回复成功，没有修改全局 shell。
- 新增回归后 37 项 Python 测试通过；iOS 重新编译，改进公钥输入和 SSH 错误说明。
- 最终部署后重启的仅是 Pocket 自己的桥接进程，新的独立会话返回 `POCKET_FINAL_OK`；全套 Mac 回归（37 Python + 11 单元 + 2 UI）再次通过，结果包 `/tmp/CodexPocket-20261112231142.xcresult`。
- 共享 daemon 握手未成功，本次为 `isolated` 模式。外部会话仍只读历史/文字排队，模型、图片、停止与审批接管受保护限制。
- 真机、真实语音、图片上传、审批问答和 Fast 实际请求仍待验证。测试会话保留供后续调试。

## Mac 验证（2026-11-12）

- 环境：Xcode 26.4.1（17E202），iPhone 17 Pro 模拟器，iOS 26.4。
- `bash scripts/check-mac.sh` 完整通过：33 项 Python 测试、11 项 iOS 单元测试、2 项 UI 测试。
- UI 覆盖演示消息输入发送、横屏、图片全屏预览及关闭；未连接真实服务器。
- 修复 Debug 架构与 Swift Package 不一致、禁用签名导致钥匙串错误、测试写死 Linux 路径，以及图片测试点击被输入栏遮挡的区域。
- 模拟器使用无需 Apple 账号的 ad-hoc 签名；Swift 依赖已保存到 `Package.resolved`。
- 本次结果包：`/tmp/CodexPocket-20261112224626.xcresult`（临时目录可能被系统清理）。
- 语音测试使用假识别引擎；真实麦克风权限、识别效果、真机签名及服务器协议仍待验收。麦克风授权旧 API 有弃用警告，不影响构建。

## 此环境已执行

- 33 项 Python 测试：成功/失败展示策略、图片消息、生成图片 savedPath、分页和实时更新合并、模型/强度/Fast 的真实参数转发、禁止凭空选择不支持的能力、问答及审批 ID、图片分块上传和跨会话引用、外部会话保护、写请求去重、真实子进程双向 JSON 协议等。
- Python 语法、shell 语法、Info.plist 与 scheme XML、Xcode 项目文件引用检查。
- 使用本地 Codex 0.167.0-alpha.4 生成的 JSON Schema 核对所用请求字段。目标服务器版本由用户报告为 0.167.1，其实际运行兼容性仍需联调。

## iOS 测试覆盖

`CodexPocketTests`：精简记录保留错误与图片、显示全部保留每个条目、Fast 使用模型目录 ID。

`VoiceInputTests`：分段转写替换、取消后的迟到回调、权限失败、后台停止并保留文字、继续录音、停止时最终结果竞态、确认草稿合并，共 8 项测试。使用假识别引擎验证状态机，不需要真实麦克风；已在 Mac 通过。

`CodexPocketUITests`：演示模式下输入发送、横屏旋转、图片预览；保存横屏截图。

这些 XCTest 已通过 Xcode / iOS Simulator 执行。打开项目后可先使用“先预览聊天界面”，无需服务器凭据。

在 Mac 运行：

```bash
bash scripts/check-mac.sh
```

脚本自动选已安装的 iPhone 模拟器，也可指定 `POCKET_SIMULATOR_ID`。结果和截图保存在 `/tmp/CodexPocket-时间.xcresult`。如果未来把项目放进自己的 GitHub 仓库，可手动触发附带的 macOS workflow；尚未触发 CI。

## 真机验收

1. 竖屏 / 左右横屏：输入框、安全区、键盘、顶部导航不被遮挡。
2. 放大系统字体：发送按钮及模型选项仍能使用。
3. 上下滑动旧记录时收到回复：不强制跳到底部；回到最新按钮有效。
4. 新建会话、项目切换、旧记录分页、搜索。
5. 选择真实可用模型、强度、Fast，核对服务端收到的参数及响应；无权限或不支持时明确显示错误。
6. 发送中文、多行、纯图片、文字加图片；查看历史中的远程图片、服务器本地图片、生成图片。
7. 确认卡及问答卡：拒绝、允许、自由回答、断线后的待处理状态。
8. 手机后台、锁屏及重连：无自动重复发送。
9. 语音首次授权、拒绝权限后恢复、中文/英文识别、无语音、设备端可用/不可用、网络错误、55 秒结束、继续追加。
10. 语音取消不改原草稿；确认只写入草稿；来电、拔掉耳机、后台和切换会话后麦克风及时释放。横屏与大字体下录音控件仍可用。

## 设备规格

目标为 iPhone Duo，已签名安装到实机。iPhone 17 Pro 模拟器仅作通用回归，不能代替 Duo 屏幕、安全区、键盘和尺寸变化的专项验收。

## 2026-11-13 多连接与交互回归

- 每台服务器拥有独立 AppModel/SSHBridge/图片缓存/聊天缓存；切换服务器不主动断开其他连接。命名配置自动保存，项目路径按服务器隔离。
- 同一服务器按项目筛选聊天，记住项目最近选中的会话；聊天草稿、附件与 Goal 输入模式随会话保留。退出 App 后不承诺保留内存草稿或 SSH 连接。
- 输入区 ➕ 提供 Goal 快捷输入；已有未完成目标不会被直接覆盖。横屏使用单行排列的输入与操作区，竖屏使用上下排列；聊天区域与输入区分配独立空间。
- 通过 iPhone 镜像实际打开 ChatGPT，观察首页输入框和项目/聊天侧栏，未发送消息或修改其中的会话。
- 签名安装到 Duo 后，通过镜像验证演示 Goal 选择、输入、发送成功，及 analytics 项目筛选仅显示对应聊天。镜像使用 Mac 键盘，不把镜像输入测试当作软键盘验证。
- 50 项 Python 测试通过（`/tmp/pocket-server-regression.log`）。真实 wgc 双客户端在独立测试目录分别创建会话，两个回复均通过，关闭客户端 0 后客户端 1 继续读取成功；未重启共享 daemon 或操作正在工作的会话。此次测试 UUID：`01a1d0d2-12dc-7c63-a2b9-d9bea8ab780c`、`01a1d0d2-12dc-7c63-a2b9-d9e479fadeb5`。
- 上述并发测试是同一真实主机上的两个客户端，不代表已完成两台不同真实主机的手机端联调；目前只验证了 wgc。
- 前两轮模拟器测试暴露横屏键盘可视区域不足，以及图片测试误在输入区滑动的问题；保留失败结果 `/tmp/Pocket-final-interactions.xcresult` 供追溯，不能将其记为全部通过。

## 2026-11-13 展开内屏验证

- 14 项实机单元测试通过：`/tmp/Pocket-final-device-unit.xcresult`。
- iPad mini 宽屏备用模拟器 14 项单元与 4 项 UI 测试通过：`/tmp/Pocket-expanded-layout.xcresult`；这是通用宽屏回归，不能算 Duo 验收。
- Xcode 已包含 iPhone Duo 设备类型，27.2 Duo 专用运行时 24B91016s 已安装，已创建 Pocket Duo（53A91154-905E-42EB-AF80-12D26B83DCA0）。普通 24B8117 运行时不兼容 Duo；必须使用标识 com.apple.CoreSimulator.SimRuntime.iOS-27-2-iPhone19-4。
- 已直接通过 Device Hub 操作真实 Duo 的 Open 内屏：竖屏软件键盘弹出时输入区和聊天区上移，点击聊天区域收起键盘；全屏图片单击退出；旋转横屏后显示会话侧栏。
- Device Hub 的拖动翻图与 Goal 弹出菜单部分点击未触发，不能将这两项记录为本轮实机通过。实机 UI 测试在 SpringBoard idle / 无障碍快照阶段反复等待，未能进入演示；已中止这轮测试，日志 /tmp/pocket-inner-device-ui.log，不计为通过。无服务器消息写入。

### 权限和半折入口增量

- 新增权限选择：新聊天默认完全访问，已有聊天默认沿用；需要时询问／只读可选。依据 wgc 自带生成的协议 schema，thread/start 使用 sandbox 字符串，后续设置使用 sandboxPolicy 对象。
- 53 项 Python 测试通过，含运行中会话不得修改权限或插入队列的回归。
- wgc 独立测试会话 `01a1d0ef-74d9-7fc3-aa18-1d71ef7edb63` 成功创建，三种权限更新接口均成功响应；尚未执行实际命令验证权限效果。
- iOS 27.1 UIHingeInteraction 监听真实半折状态，提供系统键盘快捷入口。签名构建通过并已安装启动到真实手机；半折布局效果仍待直接验证。
- 服务端变更目前仅暂存测试，未替换生产 Pocket runtime，未重启共享 daemon。

### 手机真实 wgc 连接（02:13）

通过 Device Hub 在真实手机填写命名配置 wgc，保存地址、端口、用户名和经可信 SSH 获取的主机公钥。手机自己的公钥追加到服务器 authorized_keys，保留原文件内容。重装 App 后配置仍在，点击连接成功，侧栏显示 wgc 真实项目与历史会话（包括 integration-test）。未向工作会话发送消息。连接页收起管理操作与密钥说明，修改名称后选择器即时刷新；签名构建和安装成功。此项证明真实手机 SSH 连接及配置保存，不代表图片/Goal/半折完整验收已通过。

## 当前验收状态（2026-11-13，覆盖上文历史阶段结论）

| 要求 | 当前证据与缺口 |
| --- | --- |
| 真机安装与保存 wgc | 最新签名构建已安装；多次重装保留 wgc，Device Hub 真机连接成功。 |
| 共享 daemon 与历史继续 | 已部署共享代理；专用历史会话原 ID 恢复并能继续发送。测试不向业务聊天发消息、不重启共享 daemon。 |
| 默认完全访问及权限选择 | 真实 normal/Goal turn_context 为 never + danger-full-access；ask 为 on-request + workspace-write；readOnly 为 never + read-only。实际审批卡交互还待验证。 |
| 内屏、横竖屏、半折 | 真实 Open 竖屏键盘避让/点击收起、横屏双栏、半折下半屏键盘已观察。完整所有姿态回归仍待补齐。 |
| 图片 | 真机真实服务器图片加载、全屏、按钮翻页、单击退出通过；拖动滑动尚无充分自动化证据。专用 Duo 模拟器测试已结束失败：截图显示全屏 2/2，但 AX 仍返回底层聊天，滑动断言未执行，不能算通过。 |
| Goal 快捷创建与运行 | 真机 + Goal 创建后真实服务器执行并完成，有先前工具记录；管理页已增加轮询及顶部暂停/继续。 |
| Goal 暂停恢复 | 生产 runtime active/paused 修改及即时读回通过；独立连接与 Pocket 连接状态一致。新版真机可读 paused；完整 UI 操作回归被 Mac 锁屏中断，未算通过。 |
| 多服务器并连 | 代码按服务器独立 AppModel/SSHBridge，已有单元测试；真实双客户端同一 wgc 可独立使用。未据此声称多个不同主机或手机多连接端到端已验收。 |
| 项目与聊天切换 | 已有模型/草稿隔离测试和部分真机项目筛选；新版跨服务器、项目、聊天完整切换还需验收。 |
| /compact | 实现使用原生压缩接口并禁止忙碌时操作；新版真实手机触发及完成还待验证。 |
| ChatGPT 参考 | 先前已只读观察手机 ChatGPT 首页及侧栏；更完整交互对照待继续。 |

最新服务端回归 58 项通过。最新手机安装包含 Goal 状态轮询、聊天加载/重试、连接 generation 防止旧请求污染；构建日志为 `/tmp/pocket-session-generation-build.log`。Mac 锁屏不影响代码构建与安装，但当前 CUA 明确拒绝操作原生窗口，不能宣称后续真机 UI 已通过。详尽过程见 RESUME_AFTER_UPDATE.md。

### 最新安装与剩余阻挡

Goal 暂停/继续现在保留未保存的目标文字和预算，提交期间禁止编辑，避免返回结果覆盖新输入。签名构建 `/tmp/pocket-goal-edit-preservation-build.log` 为 BUILD SUCCEEDED；devicectl 安装 exit 0，安装目录 UUID `91DA4772-3167-4B8D-AD6B-737B600DEC0A`。这只证明构建及安装，不替代真机 UI 回归。

连续三轮检查均由 CUA 返回 Mac 已锁定且自动解锁失败。当前剩余的真机姿态、滑图、Goal 管理、审批、/compact 和并连切换验收需要恢复窗口控制；不通过替代工具绕过锁屏。完整目标尚未达成。

### 2026-11-13 用户解锁后的真机回归

- Device Hub 真机控制恢复，Open 内屏上重新连接保存的 wgc，打开 integration-test 的 ReplyonlyOK（01a1d0fc-91a0-7a81-a336-8b601c1eedcf），未操作业务聊天。
- 真实服务器图片全屏显示 2/2，单击图片退出再次通过。CUA drag 和水平 scroll 均未翻页，尚不能判定为 App 手势问题；不记滑动通过。
- 真机点击 Goal 继续成功，测试聊天产生 Active. No tools used.；目标随后显示 budgetLimited，tokensUsed 22614 / budget 2000，运行 3 秒。证明 UI 恢复可触发真实执行，不代表暂停回归已完成。
- 修正预算受限状态仍提供普通继续按钮的问题：显示已用/预算，要求填写高于已用量的总预算，才启用“更新预算并继续”。不自动提高预算。签名构建 /tmp/pocket-goal-budget-ui-build.log 成功，安装 UUID 5A780238-1502-4C47-B985-B56B648825E6。
- 重装后再次真机连接 wgc，打开该目标，已目视确认新提示、2000 预算、22614 用量和禁用的更新预算并继续按钮。未增加测试预算；保留预算受限状态。

## 2026-11-13 — Usage circle and simpler Goal

- Removed Goal budget entry and writes; goal_set explicitly clears legacy tokenBudget with null when the user changes a goal. No bulk migration of running tasks.
- Added composer context ring and details showing latest context usage, account weekly remaining quota and reset time. Missing data remains unknown. Weekly windows are identified by duration, including primary windows.
- Fixed usage forwarding through SSH bridge; deployed runtime and bridge to wgc. Only the Pocket adapter was restarted, not the shared daemon or business tasks.
- 61 Python tests pass; signed device build succeeded and installed on the connected iPhone.
- Device Hub actual-phone verification: details showed 22,614 / 475,000 context tokens (5%), weekly remaining 53%, and reset time. Goal sheet showed no budget field. The historical test goal still reports its old budgetLimited status until explicitly resumed; no claim that this status was migrated automatically.

## 2026-11-13 — History, keyboard, project catalog, transcript

- Older-history requests now wait for polling instead of silently returning. Added pull-to-load at the top; manual scrolling disables following the newest message. Actual phone tap loaded an earlier page; pull gesture itself has not been confirmed through Device Hub.
- Replaced composer TextEditor with a UITextView bridge and explicit tap/focus handling. Actual phone software keyboard opened, dismissed on body tap, and reopened. Chinese marked text is preserved.
- Catalog now requests all sources and exhausts pagination (167 chats on wgc). Project aliases are read from ~/.config/codex-pocket/projects.json; wgc desktop aliases were copied, including blender → InfinigenStereo. Blender was visibly verified on the phone.
- Black user bubbles, plain assistant prose, compact collapsible tool summaries. Command titles are shortened while full commands remain in details.
- 62 Python tests and 17 device unit tests passed. Signed build: /tmp/pocket-history-build.log. Latest changes installed using devicectl.
- Business chats were only read for pagination and layout checks. No business message, interrupt, goal mutation, or shared daemon restart performed. Landscape keyboard/pull gesture remain unverified in this specific regression.

## 2026-11-13 — Fast project catalog and persistent cache

- Persist title/project snapshots per saved server and endpoint (host, port, user, bridge path, host key). Restore before connection completes; background pagination retains older cached projects until a complete fresh catalog is available. Demo data is excluded.
- Coalesce HomeView catalog refreshes and use a 60-second freshness window; manual refresh bypasses freshness.
- Measured real wgc thread/list: 100 rows took 14.523 and 15.555 seconds; 20 rows took 0.784 seconds. First page now requests 20, later pages 100. These are server timings, not full phone connection latency.
- 18 device unit tests passed, including cache restoration without network; 62 Python tests passed. Device Hub confirmed actual wgc chat titles visible after connecting the new build. Cold app restart cache behavior is covered by restoration test, not a separate measured UI restart.
- New app installed through device test run; bridge deployed atomically without restarting shared daemon or touching business tasks.

## 2026-11-13 — Desktop-style transcript and real timestamps

- Assistant commentary remains visible in chronological order. Failed commands no longer auto-expand. Tool groups stay subdued, with details available on demand. Subagent activity uses agentPath names and actual started/completed/interacted kinds.
- Added message timestamp disclosure by tap/context menu, and per-turn processing duration with divider. Missing timestamps explicitly remain unavailable. Turn metadata currently covers the most recent 100 turns; older turns without metadata omit the duration.
- 63 Python tests pass; device build succeeded and installed. Real dedicated chat returned all 15 item timestamps and six turn timings. Full new-layout visual/tap regression remains pending.
- Deployed presentation/runtime; restarted only Pocket runtime adapter. Initial non-login launch failed to locate Codex; restarted with login-shell PATH and verified successful shared history reads. Shared Codex daemon and business turns were not stopped.

## 2026-11-13 — User feedback: compact composer and clean transcript

- Removed the SSH/shared-session footer and reduced composer vertical padding to 4 pt.
- Sidebar visibility/column/chat selection changes resign the keyboard; transcript drag/scroll begins immediate dismissal, synchronizing the UIKit focus binding.
- Chat timeline excludes activity/tool/file-change rows, including failures. User/assistant messages, images and interactive questions/approvals remain. Tool images render without the tool disclosure heading. Removed the show-all-activities menu toggle.
- Added bundled WKWebView rich Markdown for GFM tables, headings/lists and KaTeX inline/display math. Plain prose stays native; tables/code scroll horizontally and code has Copy. Rendered HTML is sanitized, scripts/styles/fonts are local, arbitrary HTML scripts cannot execute. Vendor versions/licenses in ios/CodexPocket/Resources/Markdown (Marked 18.2.0, KaTeX 0.19.1, DOMPurify 3.4.17, obtained from npm registry).
- Official references: https://katex.org/docs/options and https://marked.js.org/using_advanced .
- Device compilation and 24 unit/integration checks passed, including actual bundled WebKit rendering of table + 3 math expressions, literal code, and script/onerror stripping. /tmp/pocket-clean-markdown-tests.log. Follow-up final build adds recognition of tables without outer pipes, /tmp/pocket-clean-markdown-final.log.
- Per user's workflow: no mirror/UI automation this round. User will check physical keyboard gestures, spacing and real-chat rendering.

### 2026-11-13 — Turn folding and composer inset
- Added compact action to the composer plus menu, retaining idle/controllable guards.
- Group messages at user and turn boundaries; show the last assistant response outside a duration disclosure, earlier prose/media inside it. File-change and command cards remain omitted. Older bridge payloads lack message phase, so final response selection currently uses the last assistant message in the segment.
- Composer uses safeAreaInset; removed focus-triggered re-enabling of followLatest. Transcript uses measured VStack heights rather than lazy estimates, to avoid height changes during backward scrolling (large expanded histories may cost more layout work).
- Read-only inspected wgc v22 renderer rollout: 124 commentary and 62 final-answer messages; no business mutation.
- Physical-device unit/render checks: 25 passed, /tmp/pocket-turn-layout.log. Manual scroll/inset acceptance remains with the user under the agreed fast feedback workflow.

### 2026-11-13 — Compact idle input and empty summaries
- Omit whitespace-only reasoning/plan items from turn detail disclosures. Nonempty reasoning is plain content inside the existing turn disclosure.
- Context compression now uses a centered alert with explicit cancel.
- Empty unfocused composer becomes a 52-point capsule with attachment menu, input activation and microphone. Focus/draft/photos restore expanded controls; goal mode uses a short placeholder.
- Physical-device unit/render suite passed: /tmp/pocket-compact-composer-final.log. Added empty-reasoning regression check. No server changes; manual visual acceptance remains with user.

### 2026-11-13 — Live prose visibility
- Active turns show all loaded assistant prose, images, questions and nonempty exposed reasoning summaries inline. Completed turns retain duration folding. Command/file/subagent lifecycle records remain excluded.
- Partial polling updates replace known messages in place instead of moving them behind retained messages; new items use following known anchors when available.
- 27 physical-device unit/render checks passed (/tmp/pocket-live-prose.log), including partial refresh ordering regression. No remote mutations. Visual acceptance remains user-driven.

### 2026-11-13 — Startup restore and prose-only timeline
- Exclude reasoning/plan status summaries from both running and completed detail views; preserve assistant prose and media/questions.
- Persist selected ThreadSummary per server endpoint/cache identity; after SSH connect restore project and selected chat, including cached summary while catalog loads.
- Root attempts auto-connect once per AppModel lifetime with configured host/user/pinned host key. Explicit disconnect does not trigger reconnect loops.
- Narrow layout opens restored detail on appearance.
- Existing installs need one chat selection to seed the new lastChat preference.
- Unit suite: /tmp/pocket-restore-chat.log; final layout build: /tmp/pocket-restore-chat-build.log.

### 2026-11-13 — Complete prompt boundaries and gallery double tap
- Initial and older history loads seek a user-message boundary. If a fetched page contains no prompt, follow its older cursor until a prompt is found or history ends. This can require extra reads for a very long turn, but does not intentionally load the entire archive.
- Leading fragments before the first complete prompt are held locally for the next older load; normal polling excludes them and never repeats boundary fetching.
- Gallery uses UIKit single/double tap recognizer failure ordering: single dismisses, double zooms 3× around touch, subsequent double restores 1×. Removed parent SwiftUI tap dismissal to avoid closing before double-tap recognition.
- Validation log: /tmp/pocket-boundary-zoom.log. Manual gesture acceptance remains user-driven.

### 2026-11-13 — Gallery opening transition
- Native image preview now seeds the selected page with the already decoded thumbnail. High-resolution replacement loads in place; load failure retains the thumbnail.
- Disable full-screen slide presentation/dismissal animation and set a black presentation background to avoid the empty loading/white transition.
- Build passed: /tmp/pocket-gallery-transition.log. Per agreed workflow, perceptual transition verification is left to user feedback.

### 2026-11-13 — Goal input focus latency
- Goal menu selects local mode and requests input focus immediately; removed artificial 250ms delay.
- UITextView retries focus when attached to a window, covering the collapsed composer creating its editor after menu selection.
- No server request added; goal is submitted only via send. Build passed: /tmp/pocket-goal-focus.log. Keyboard timing awaits user feedback.

### 2026-11-13 — Photo entry and camera
- Attachment menu exposes Photo Library and Camera. Attachment selection is local and no longer blocked by remote controllability; sending retains existing guards.
- Goal attachment requests explain the unsupported goal API and offer explicit switch to normal message without losing draft. Model image capability and six-image limit produce readable alerts.
- System Photos picker moved onto stable chat root. Native photo-only camera picker requests video/camera permission on demand; capture returns a draft attachment, cancellation preserves draft. No automatic upload or Photos-library save.
- Added NSCameraUsageDescription. Build passed /tmp/pocket-camera.log; camera permission/capture interaction awaits manual acceptance.

### 2026-11-13 — Sidebar and bounded boundary loading
- Sidebar lists up to five project folders (expandable), then compact single-line recent chat titles with selection background; selecting a project filters chats.
- Explicit chat buttons close sidebar for both regular and compact widths, including reselecting the same chat.
- Initial history paints the first page before prompt-boundary lookup, with at most two extra older requests per load. Very long turns may still lack their prompt until manual older loads; cursor is preserved. This deliberately prioritizes non-blocking first content over unbounded synchronous completion.
- Tests passed /tmp/pocket-sidebar-fast.log; installed on physical device. No server changes.

### 2026-11-13 — Keyboard animation contention
- Removed duplicate focus/didShow bottom scrolling; geometry updates follow keyboard sizing without launching independent SwiftUI scroll animations.
- ConversationTurnView Equatable skips unchanged transcript subtree bodies during composer focus/draft updates.
- Build passed /tmp/pocket-keyboard-smooth.log. No frame-rate measurement performed; perceived smoothness requires user acceptance.

### 2026-11-13 — Question reply display and explicit steering
- Parse valid send_user_message_question_reply envelopes for user bubble/copy display, showing answer strings and preserving surrounding text. Raw source remains unchanged.
- Question compose actions mark draft as answer/steer while a turn is active. These textual answers use turn/steer, not queue; blocking ApprovalCard continues its existing answer RPC. This does not implement async question-ID acknowledgment or remove already queued duplicates.
- Added explicit visible 引导 button beside normal send for active-turn text drafts; queue remains the ordinary send mode. Steer requires expectedTurnId and never falls back to queue/start on failure.
- Deployed bridge/runtime atomically; recycled only verified Pocket runtime/proxy children. Shared daemon PID 3562 retained.
- 65 Python tests and 29 physical-device Swift tests passed. Real disposable-thread precondition check failed with thread-not-found (old integration thread unavailable), so successful live steering was NOT verified against a business task. App installed/launched.

### 2026-11-14 — History batch before prompt completion
- Older-page requests target 12 new readable user/assistant/image items, then extend to a normal user prompt. Structured question replies do not terminate completion. Hidden tool events and existing IDs do not count toward the batch.
- Cursor exhaustion ends loading; a 12-page guard bounds unusually long tool-heavy exchanges.
- Read-only history check of the reported 3DGS asset conversation: 5/14/20/27 readable items over four pages; first qualifying ordinary prompt appeared on page four.
- Device unit tests: 30 passed, including question-reply boundaries and minimum batch size. Build installed; physical pull gesture behavior not yet reverified.


### 2026-11-14 — Pull-trigger diagnosis
- Added DEBUG-only bounded count/state trace (no message text) in app Documents/history-diagnostic.log.
- Device diagnostics showed test activation was reusing an existing process; deployment must explicitly install and launch with `--terminate-existing`.
- Replaced SwiftUI refresh closure and competing drag gesture with UIRefreshControl attached to the transcript UIScrollView, plus observation of its existing pan recognizer for release after 60-point overscroll. Both share one in-flight task.
- Explicit DEBUG read-only pagination on the real phone, real saved server/chat: 17 -> 315 raw transcript items, ~2 seconds, cursor remains available. This verifies phone transport, decoding and merging; it does not verify the physical pull gesture.
- Temporary gesture diagnostic UI test executed but produced no refresh event; removed it rather than treating its pass as acceptance evidence.

## 2026-11-14 — transcript update performance
- Cache conversation grouping and gallery references when transcript items change, rather than rebuilding for each composer keystroke.
- Skip unchanged polling publications (timings, approvals, turn/status/loading); retain the existing history anchor and pagination behavior.
- Fix repeated final-answer lookup inside long-turn detail filtering; defer collapsed detail views until expanded.
- Compute sidebar filtering once per render and read hidden IDs once per filter pass.
- Device unit suite: 35 tests passed, including history anchoring, project browsing without chat switching, cached transcript updates, and a 5,000-item detail-filter benchmark (~4 ms in Debug on the connected device). This measures the filtering operation, not end-to-end frame rate or network latency.
- No production server turns sent or interrupted. Actual typing/scroll frame pacing has not been profiled with Instruments.

## 2026-11-14 — follow-up performance/behavior audit
- Fixed auto-follow invalidation: visible assistant updates now change the marker even when an unchanged tool event is the last raw item. Hidden tool logs and composer edits do not trigger it.
- Indexed the common history merge path (known-item updates plus appended suffix). Late insertion retains the original ordering algorithm; 100 deterministic overlapping/late-event cases and a suffix case match the original implementation exactly.
- Coalesced concurrent image decoding by source/thread/size, retaining the same dimensions, image quality and memory-cache limits; server disconnect cancels outstanding decodes.
- Kept polling intervals, pagination batch sizes, full message content, image zoom and viewport anchoring unchanged. Did not substitute lazy row height estimates, which could regress history anchoring.
- Remaining unmeasured risks: very long expanded Markdown histories create multiple WKWebViews; live-device frame pacing/memory needs Instruments measurement before changing the renderer. No claim of universal stutter-free operation.
