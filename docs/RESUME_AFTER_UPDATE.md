## 最新状态（2026-11-13）

系统已更新、Xcode 协议已接受、个人 Team 已签名安装到 iPhone Duo，用户已信任开发者。优先使用 Device Hub（com.apple.dt.Devices）中“雷松炬的iPhone”这一真实设备，不要再用外屏 iPhone Mirroring 代替内屏验收。底部 Open / Closed / Partially Open 切换折叠形态，Rotate Right 切换方向。Device → Keyboard → Toggle Software Keyboard 可显示实机软键盘；窗口内手机内容没有 AX 树，按当前截图定位。已直接观察展开内屏竖屏软键盘弹出、输入框和聊天区域上移、点击聊天收起键盘、单击全屏图片退出；横屏显示会话侧栏。拖动翻图和弹出菜单的部分 CUA 点击未触发，不计为通过，继续以实机 XCTest 排查。

已加入独立多服务器连接、项目会话选择记忆、会话草稿和 Goal 模式缓存、横竖屏布局与 ➕ Goal。实际镜像已验证快捷目标创建和项目筛选。真实 wgc 双客户端独立测试通过，详见 VALIDATION.md。不要重启共享 daemon，不向用户正在运行的会话发送测试消息。下方旧更新前步骤仅作为历史记录，不要重复要求登录或信任。

# 系统更新后的继续工作记录（以下含历史状态，以顶部最新记录为准）

## 最新接续点（2026-11-13）

最新手动验收已完成：用户先确认“键盘弹出、图片全屏两者都正常”，随后确认“图片左右滑动切换页码、演示 Goal 创建及暂停两项都正常”。App 已安装，12 项实机单元测试通过；UI 自动化点击失败仍保留为未解决事项。不要把用户手动确认写成自动化通过。本轮未操作服务器任务。

信任证书后：12 项单元测试在实机通过。UI 实测发现 Duo 大屏侧栏默认隐藏，已设置 columnVisibility=.all 并调整测试。随后聊天输入和图片点击自动化均未触发对应交互；移除 TextField 点击手势、改 TextEditor 后仍未获得焦点，尚不能确定是否为 Duo XCTest 触摸定位问题。最新版本已通过测试部署安装，但三项 UI 验收未通过。已停止测试，向用户请求手动点演示聊天输入框与图片做对照，等待回答。最新结果 `/tmp/Pocket-physical-editor.xcresult`；之前 `/tmp/Pocket-physical-focus2.xcresult`。全程仅本地演示，不连接服务器。不要声称键盘或画廊已修好。

实机安装进展：已选择 Personal Team，签名构建成功，`dev.codexpocket.app` 已通过 devicectl 安装到目标手机。实机 XCTest 启动被 iOS 拒绝，明确原因是 Developer App Certificate is not trusted；App 与测试 Runner 均未启动，不能宣称图片／键盘／Goal 实机测试通过。需用户在手机“设置 → 通用 → VPN 与设备管理”信任本人开发者证书，再重跑。失败结果 `/tmp/Pocket-physical-tests.xcresult`，日志 `/tmp/pocket-physical-tests.log`，构建 `/tmp/CodexPocketDeviceBuild`。测试仅使用本地 DemoData，不对服务器工作会话操作。

最新状态：用户已接受 Xcode 27.2 协议并登录 Apple 账号，正在寻找 Signing & Capabilities 设置 Team。尚无 DEVELOPMENT_TEAM 或有效签名身份，自动签名构建明确失败于缺少 Team。iOS 27.2 真机无签名构建、模拟器 XCTest 编译均已通过；50 Python 测试通过。设备 DDI 已确认 contentIsCompatible=true / isUsable=true，旧调试镜像阻塞已解决。已再次通过部署后的 bridge 验证专用测试会话 Goal 暂停状态／预算、标记完成、清除。模拟器仍被 root 运行时缓存进程阻塞，不能声称新 UI 测试通过；重启 Mac 或管理员恢复服务后再测。下一步优先在 Team 配置好后签名构建并安装实际手机。

补充：本轮结束前 Xcode 已更新至 27.2（27B52），但命令行明确报未接受许可协议。必须由用户打开 Xcode 阅读并接受条款、完成首次组件安装；不要代替用户接受。此前编译成功是在 Xcode 26.4.1 下。完成首次设置后重新跑测试，不再沿用下文的旧 Xcode 版本判断。

macOS 已为 27.2.1，Xcode 仍为 26.4.1。图片画廊、白底问答卡、输入聚焦、Goal 与 `/compact` 已写完；wgc 原生 Goal / compact 在专用测试会话验证并部署。50 项 Python 测试通过，iOS 与 XCTest 编译成功。模拟器运行时初始化卡住，新增 UI 测试未能执行，新版尚未安装；不要把之前 UI 测试通过的记录当作本轮验收。下一步恢复模拟器／升级 Xcode，运行完整检查并验证软键盘、跨消息图片滑动和 Goal 表单。详见 `docs/VALIDATION.md` 的最新一节。不要重启 wgc 原共享 daemon。

记录时间：2026-11-12。用户正在升级 Mac 开发环境，可能随时重启。目标设备为 iPhone Duo，不应把 iPhone 17 Pro 模拟器回归视为 Duo 验收。

## 已完成

- wgc 共享 daemon 的 WebSocket 握手、同一个会话 UUID 续聊、忙碌时排队已完成部署和验证。
- 原共享 daemon、原客户端代理及工作会话没有被重启；只读取并订阅真实运行会话，确认其 active turn 未变化。写入测试只使用专用 integration-test 会话。
- 模拟器已连接服务器，测试会话显示 SHARED_ORIGINAL_OK、SHARED_CONTINUED_OK、SHARED_BRIDGE_OK 和“SSH · 共享会话”。
- 45 项 Python、11 项 iOS 单元、2 项 UI 测试通过。无签名 generic iOS 构建成功，但没有安装到实机。
- 实机已配对，开发者模式开启；更新前 Xcode 无法挂载调试镜像，且没有有效代码签名身份。
- 代码和说明已保存，尚未创建 Git 提交。保留全部既有未提交改动。
- SSH 配置改为编辑时自动保存（地址、端口、用户名、认证方式、主机公钥、桥接路径），连接失败也保留；密码仍走原钥匙串逻辑。模拟器与真机不共享这些本地配置。
- 后续已新增可命名的多服务器列表，支持新增、选择、删除、恢复最后选中的服务器，自动迁移旧单服务器配置。切换会清空未提交的密码；已连接时先断开再选择，不停止远端任务。最新回归为 45 Python + 12 iOS 单元 + 2 UI 全部通过，模拟器安装已更新。
- 界面优化：聊天输入框改为文本区与工具区分行，模型入口合并进工具区；使用自适应黑白配色、紧凑用户气泡、简洁会话列表和搜索空状态。保存过的服务器默认收起连接详情，新服务器自动展开。参考 ChatGPT 常见聊天导航习惯，不宣称复刻其最新版本；参考资料为 https://help.openai.com/en/articles/6825453-chatgpt-release-notes 。
- 界面改进后完整回归通过（45 Python + 12 单元 + 2 UI），结果 `/tmp/CodexPocket-20261112234648.xcresult`。已用模拟器截图检查连接页与聊天页；模拟器当前停在演示聊天，页面中的“测试失败”是演示消息，不是本次测试失败。

## 更新后先检查

```bash
sw_vers
xcode-select -p
xcodebuild -version
xcrun devicectl list devices
security find-identity -v -p codesigning
git status --short
```

确认当前选择的是更新后的 Xcode，并完成它的首次运行组件安装。若出现账号登录或新协议，由用户完成。重新连接并解锁手机，核对设备实际报告的系统版本与可用调试服务，不凭旧 Xcode 的 marketingName 判断机型。

## 下一步

1. 打开 `ios/CodexPocket.xcodeproj`，确认签名 Team；需要时由用户在 Xcode 登录自己的 Apple 账号。
2. 选择实际连接的 Duo，构建、安装、启动。成功前不宣称实机已支持。
3. 真机有自己的钥匙串和 SSH 密钥。使用 App 展示的公钥追加服务器 authorized_keys，保留已有内容；不复制 Mac 或模拟器私钥。通过已有可信 SSH 获取服务器主机公钥。
4. 连接 wgc，确认底部共享模式；先打开 integration-test 专用会话验证收发，再只读观察真实运行任务。不要向正在工作的会话发送测试提示，也不要重启共享 daemon。
5. 验收 Duo 实际可用的屏幕尺寸变化、横竖屏、安全区、键盘、列表导航、长消息、图片和大字体。继续验证真实语音与跨客户端审批。

## 恢复所需位置

- 本机仓库：`/Users/leisongju/Documents/github/chuangye/codex-pocket`
- SSH 别名：`wgc`
- 服务器桥接：`~/.local/lib/codex-pocket`，入口 `~/.local/bin/codex-pocket`
- Pocket 专属代理配置：`~/.config/codex-pocket/environment.json`，不要输出凭据或修改全局 shell。
- 专用测试目录：`~/.local/state/codex-pocket/integration-test`
- 共享测试会话 UUID：`01a1d05f-c172-7de1-98a3-4ebf19aefb23`
- 模拟器构建：`/tmp/CodexPocketBuild`；无签名实机构建：`/tmp/CodexPocketDeviceBuild`
- 最新 XCTest 结果：`/tmp/CodexPocket-20261112233243.xcresult`

临时目录可能在更新时清理，可以重新运行 `bash scripts/check-mac.sh`。服务器任务独立于本机运行；Mac 重启会断开本机连接，恢复后重新连接即可。

## Active goal continuation: permissions (2026-11-13)

Added permission selector to ModelSettingsFields: inherit/full/ask/readOnly. NewChatSheet defaults full; existing conversations inherit unless user changes. ComposerSettings permission optional preserves decoding prior stored settings. Runtime maps explicit mode to approvalPolicy/sandboxPolicy; thread/start uses sandbox string per actual wgc generated protocol schema. Busy shared sends already strip all settings and don't alter active tasks. 52 Python tests pass /tmp/pocket-permissions-tests.log; signed device build passes /tmp/pocket-permissions-build.log. New permission changes NOT YET deployed to server or installed onto phone; must do so and test real disposable chat. Need add explicit busy-permission preservation test, actual server permission checks. Goal still active: half-fold layout/keyboard, real phone wgc stored and connected, gesture/Goal automation, inner/outer/portrait/landscape, multiserver/projects/history, final installed app all remain to be audited. No user assistance needed. Latest real-phone XCTest previous turn stopped after repeated SpringBoard idle waits; Device Hub click works for normal views, some menu/drag gestures don't trigger. Pocket Duo simulator now created 53A91154-905E-42EB-AF80-12D26B83DCA0 on dedicated runtime com.apple.CoreSimulator.SimRuntime.iOS-27-2-iPhone19-4 (24B91016s). Use real device as primary, don't substitute simulator for acceptance.

## Active goal continuation: hinge and device install

Latest signed build /tmp/pocket-hinge-build.log succeeded; installed and launched dev.codexpocket.app on real phone via devicectl. ChatView now uses public iOS 27.1 UIHingeInteraction (confirmed in local SDK UIHinge.h/UIHingeInteraction.h) to observe .partiallyOpen and offer halfFoldKeyboard button that focuses system keyboard, disappears while focused. This is implemented but half-fold actual UI behavior NOT YET verified; need inspect inner portrait/landscape keyboard space and improve if needed. 53 Python tests pass including busy permission rejection (no settings update or queue). Staged runtime copied only to wgc:/tmp/pocket-permissions-runtime.py, NOT production. Real shared Session created dedicated thread 01a1d0ef-74d9-7fc3-aa18-1d71ef7edb63 using full; then server thread/settings/update accepted ask/readOnly/full ({} responses); no turns started. Must still verify actual execution/policy metadata and deploy production runtime safely without restarting shared daemon. Phone wgc profile still not saved/connected. Latest phone app includes permissions + hinge detection. Preserve full active goal and continue CUA Device Hub debugging independently.

## Active goal continuation: real phone wgc now connected (02:13)

Device Hub CUA filled actual phone profile named wgc, host/port/user from ssh -G wgc; host public key read from trusted SSH and entered. Registered the device-generated public key in wgc authorized_keys by append-only bytes (existing file has non-UTF8 comments, preserve bytes). Authentication SUCCESS on actual phone; real project/chat sidebar visible with wgc subtitle and integration-test Connection test chats plus real work chats. No real work chat opened or sent to. Config persisted across two signed app reinstalls, name wgc visible. Phone uses own key, no copied Mac private key. Latest build /tmp/pocket-key-collapse-build.log succeeded and installed. Views.swift now collapses management + key help, fixes server name picker refresh. Current CUA binding hubApp=com.apple.dt.Devices (deviceHub also existed earlier). UI phone Open portrait at x990..1690 y305..1310; sidebar drawer visible with integration-test test rows at y780,895,1010,1125; don't click real work rows. CUA scroll/drag does not move remote contents despite pointer clicks/typeText working; keyboard Tab can focus visible inputs, Return commits Chinese IME literal ASCII; shrinking overly long form via appropriate collapsible sections solved access to host-key field. CUA segment completed. Next: dedicated real phone test chat send/read, Goal, permissions after safely deploying staged runtime; half-fold and image gesture validation still pending. Keep active goal, do not claim all done.

## Real-phone inner-screen acceptance continuation (2026-11-13 02:26)

Production runtime permission implementation was deployed atomically from the tested staged runtime. Only Pocket runtime/proxy were restarted after exact cmdline verification; shared Codex daemon untouched. Real phone created a NEW chat via New Chat > recent project integration-test (never real work projects). Message typed via Device Hub became `ReplyonlyOK` because Chinese IME consumed spaces; send succeeded and server assistant `OK` visibly appeared. Real-phone shared receive/send now verified. An acknowledgement remained saying start unconfirmed even after response: ConversationModel now clears its send notice only upon seeing a new authoritative user history item matching sent text, using pre-send item IDs; other notices remain. Path fields now request asciiCapable keyboard (already autocorrectionDisabled). Signed build /tmp/pocket-real-feedback-build.log passes and latest app installed on actual device. git diff --check passed.

Device Hub Partially Open button really works. App UIHingeInteraction detected it and displayed halfFoldKeyboard. Clicking focuses composer. When Device > Keyboard > Toggle Software Keyboard enabled, OS keyboard occupies bottom half; transcript/composer move to upper half above hinge. Clicking transcript dismisses. Plus > Goal switches composer into Goal prompt mode and opens soft keyboard; actual Goal submission not yet attempted this turn. Current real-phone SSH poll failed with raw Citadel error 12 (channelCreationFailed); latest code maps channelCreationFailed/channelFailure to readable reconnect/retry guidance, but root transport issue and automatic recovery remain unaddressed. Need investigate channel exhaustion/drop and add safe read reconnect without replaying mutations. Latest install relaunch resets session; saved wgc config should persist, verify and reconnect.

Important outstanding: historical unowned notLoaded sessions cannot yet continue (ensure_loaded/history_v2 conservative guard); solve safely without spawning duplicate active work. Actual phone gallery swipe not proven; real Goal create/run/pause and permission execution validation missing; multi-server UI simultaneous connections missing; simulator Duo exists but not substitute for actual acceptance. Continue full goal, not complete. CUA latest segment completed. deviceHub binding com.apple.dt.Devices; actual device remains partially open portrait, latest launch via devicectl. UI menu screenshots can shift indexes, refresh tree. App.paste did not insert into remote phone; typeText works but Chinese IME alters spaces/punctuation. Prefer recent-project picker for paths.

## SSH recovery continuation (02:29)

Inspected exact Citadel dependency: channelCreationFailed is emitted by a 15-second SSH child-channel creation timeout. SSHBridge now retains authenticated connection settings in memory (clears on disconnect), shares an in-flight recovery Task, and reconnects/retries only explicit read operations on lost connection/channelCreationFailed. Mutations including turn/new_thread/goal_set/goal_clear/compact never replay. Generation guards reject reconnect completing after explicit disconnect. Build succeeded /tmp/pocket-recovery-build.log. Actual device XCTest testConnectionRecoveryNeverReplaysMutations PASSED /tmp/pocket-recovery-test.log, result /tmp/CodexPocketDeviceBuild/Logs/Test/Test-CodexPocket-2026.11.13_02-28-37-+0800.xcresult. Test invoked DEVELOPMENT_TEAM=CM8S2JR8VZ -allowProvisioningUpdates; without team test targets do not sign. XCTest has installed app for test, need launch normal app and reconnect wgc, verify real automatic recovery/continued polling; test only proves retry whitelist, not network recovery. Full goal still active and outstanding requirements above unchanged.

## Real Goal execution and server gallery (02:34)

Real phone saved wgc persisted after XCTest install, connected without re-entering settings. Opened ReplyonlyOK test chat 01a1d0fc-91a0-7a81-a336-8b601c1eedcf. On half-fold portrait, plus > Goal entered composer mode; typed objective `Reply——OK——then——mark——goal——complete——without——other——tools` (IME converted underscores), sent once. Server automatically ran a new turn and phone displayed OK. Read-only selected test rollout confirmed update_goal(status complete) tool output: objective above, status complete, tokensUsed1499,timeUsedSeconds3. Later goal_get returns null after completion (do not interpret null alone as success; rollout is proof). No user work session touched. Real create/automatic run/complete now proven; pause/restart UI still not proven.

Created two deterministic pure-color PNG fixtures in test cwd, gallery-test-1.png blue and gallery-test-2.png orange via stdlib PNG encoder (no user images). Submitted markdown references to same test chat via Pocket runtime; phone live refresh displayed both and assistant OK. Phone opens orange full screen 2/2; previous button switches blue 1/2; single click image returns chat. CUA drag across image did NOT change page; true swipe still unverified, cannot claim all gestures passed. Connection stayed working through 02:29-02:34 reads/Goal/image loads without visible errors, but forced disconnect recovery not tested. CUA segment complete. Current phone at half-fold portrait real chat with large orange/blue images and bottom composer. Full goal active, remaining acceptance and historical unloaded resume issue still outstanding.

## Explicit historical resume (02:38)

Implemented resume_thread in runtime/bridge, only shared mode idle/notLoaded, refuses active and canAcceptDirectInput false. Calls thread/resume with only threadId/excludeTurns preserving original settings and identity, no start/queue/interrupt. History exposes resumable optional flag; Swift ConversationModel refresh stores it and resume method, ChatView shows Continue historical chat button plus inherited-settings copy instead of requiring original client. ensure_loaded skips cache only if status notLoaded so explicit resume repairs stale loaded cache. 56 Python tests PASS /tmp/pocket-resume-tests.log including original protection plus resume identity/no settings, active/noninteractive refusal, isolated refusal. Signed build PASS /tmp/pocket-resume-build.log.

Staged source on real wgc Session tested old isolated testchat 01a1d0d2-12dc-7c63-a2b9-d9bea8ab780c: before notLoaded; explicit resume success; after SAME id idle. No turn started. Deployed runtime.py + bridge.py atomically, backups *.before-resume.py; killed ONLY exact cmdline-verified Pocket runtime371351 and child proxy371353, no shared daemon or unrelated proxy. Phone polling will auto-launch runtime. Installing new signed app via devicectl session27099; check completion then launch. Need actual phone resume button acceptance (use other integration-test Connection test chat, not real user tasks). Other goal requirements still open. CUA last segment complete from gallery. Active full goal not achieved.

### 真机 Device Hub 验证补充（2026-11-13 02:45）
- 直接选择 Device Hub 的“雷松炬的 iPhone / iOS 27.2.1”，未使用模拟器替代。点击 Open 后展开内屏，再 Rotate Right，观察到横屏左侧项目/历史列表、右侧聊天与输入区。
- 真机历史聊天恢复按钮验证成功：专用测试会话 `01a1d0d2-12dc-7c63-a2b9-d9e479fadeb5` 保留原记录，显示恢复成功并启用输入。
- 同一专用测试会话执行 ask/readOnly 无工具提示词，服务端 turn_context 分别确认 on-request + workspace-write、never + read-only。真机同步显示 ask 回答和后续 readOnly 提示词。此前手机新建会话 normal/Goal turn_context 已确认 never + danger-full-access。
- SSH 复用连接发生 Broken pipe 后命令完成；独立新连接正常。未重发测试请求，未重启共享 daemon，未操作其他任务。Pocket runtime PID 406156，子 proxy 406161；其他 proxy 3773、258306 保留。
- 待查：turn 返回“启动暂未确认”但任务实际执行，不能据此自动重发。真机图片手势滑动仍未由自动化确证；不能用翻页按钮验证代替滑动验证。

### 共享队列发送反馈修正（2026-11-13）
- 真实 wgc 专用测试聊天复现：queue/add 成功后共享 daemon 自动消费，queue/start 返回 queued submission not found；实际聊天正常生成回复。不能将此异常当作发送失败，也不能再次提交。
- runtime 在 start 异常后按 userMessage.clientId 匹配 requestID 核对历史；只在精确匹配时返回已发送和 turnID。历史尚未同步时明确提示“服务器已接收，正在同步会话状态，请勿重复发送”。保留忙碌会话排队逻辑。
- 新增已消费队列、其他消息不能误匹配、历史读取暂不可用测试。58 项 Python 测试通过。
- 已原子部署 runtime，备份 runtime.before-queue-feedback.py；仅重载经过完整 cmdline 校验的 Pocket adapter PID 406156，未重启共享 Codex daemon。

### Goal 真机管理验收进行中（02:49–02:54）
- Device Hub 真实内屏横屏打开 ReplyonlyOK 专用测试会话 Goal 管理。输入自动化必须在 typeText 后单独观察，再 Return 提交 IME；连续输入后立即点击其他位置会截断文本，不能误判 App 丢字。
- 手机创建 Count100 测试后面板回到空目标，服务器 goal_get 为 null；尚未查明是否成功提交，不能宣称创建通过。
- 独立 RPC 在同一专用测试会话 01a1d0fc-91a0-7a81-a336-8b601c1eedcf 设置 paused 目标 `Count from 1 to 100 without tools, then mark complete.`，预算 2000，立即读回 paused。手机重新打开面板可见同一目标、已暂停、预算 2000。
- 手机点击继续目标后面板显示进行中；点击暂停后仍显示进行中，结果未确证。之后独立 SSH 只读 goal_get 出现 banner exchange timeout。下一步先恢复读取确认真实状态，不能盲目重复提交。
- 横屏 Goal 控制按钮在底部需要滚动，竖屏完整显示。应优化主要暂停/继续按钮位置和状态刷新。
- 草稿切换尝试未取得充分证据，不算通过。

### Goal 面板自动刷新与按钮位置修正
- GoalSheet 新增每 3 秒只读状态轮询，离开面板取消；状态轮询不覆盖目标/预算编辑内容，初次读取期间用户输入也保留。保存期间忽略轮询返回，读取失败禁用状态变更直到恢复读取。
- 暂停/继续移到顶部当前目标区，减少横屏滚动；已完成目标不再显示继续按钮。
- 真机 Debug 签名构建通过 `/tmp/pocket-goal-refresh-build.log`，已安装至实际设备（安装目录 72DFA088-514B-48D0-B5F3-F039E8084F98）。待新版真机回归。
- 上轮网络恢复后 goal_get 返回 null，但选取的 rollout 尾部未找到测试目标对应 update_goal 记录，故不能将 null 解释为完成。该服务端状态问题仍需进一步核实。

### Goal 跨连接读回与列表加载体验（02:58–03:02）
- 新 paused 测试目标通过独立 proxy 与 Pocket runtime 各连续读取三次均一致，不是连接私有状态。手机新版 Goal 面板正确显示该 paused 目标、预算和顶部继续按钮。
- 同一专用线程经生产 runtime 执行 active → get(active) → paused → get(paused) 全部通过。测试目标为无工具状态测试，预算 2000；未操作业务线程。
- 手机历史已显示上一 Count100 目标完成答复（1,748/2,000 tokens；11 秒）。这支持此前目标已完成，但仍不能仅以 goal_get null 判定完成。
- 在点击继续的 UI 测试时 Mac 自动锁屏，CUA 明确报告无法自动解锁。未声称新版 UI 暂停回归通过；继续做服务端工作。
- 真机慢连接出现先显示“还没有对话”后才出现真实历史。修复为列表加载状态和独立错误重试，保留已缓存历史；防止并发重复刷新/分页。
- 最新签名 build `/tmp/pocket-thread-loading-build.log` 成功，git diff --check 通过。

### 连接生命周期隔离补充
- AppModel 请求记录连接 generation，断开或更换配置后拒绝旧请求返回，避免旧服务器结果污染新连接。
- 断开清除列表加载和错误状态；旧刷新任务不能清掉新连接的 loading 或写入旧错误。模型/终端刷新同样忽略旧 generation 的错误。
- 在未连接状态更换配置会清理旧聊天对象和项目选中缓存；ServerHub 正常切换已连接服务器仍保留各自 AppModel、会话和草稿。
- Mac 锁屏后的 UI 回归仍待恢复；本轮没有重复操作手机 Goal。

### Duo 模拟器图片专项启动
- 再次 CUA 检查确认 Mac 仍锁屏，不能操作真机窗口。
- 已启动真实 Duo 专用 runtime 24B91016s、设备 Pocket Duo 53A91154-905E-42EB-AF80-12D26B83DCA0 的 testImagePreview 与 testLandscapeImagePreview。测试检查手势从 2/2 到 1/2、按钮回到 2/2、单击退出。
- exec session 63484 仍存活，日志 `/tmp/pocket-duo-images-test.log`，derived `/tmp/CodexPocketDuoTests`。首次依赖编译已推进到设备启动阶段；出现 IDE versionAndBuild invalidDigitCount(91016) 日志，尚无终止结果，必须继续轮询原 session，不可当失败重启。
- docs/VALIDATION.md 新增当前验收矩阵，明确未完成项目，覆盖旧历史阶段中的过时结论。

### Duo 图片测试首次失败与诊断重跑
- 原 session 63484 已终止 exit 65；两项图片测试均失败，失败点是点击后找不到图片 NavigationBar/页码/画廊，未走到实际滑动验证。
- 结果 `/tmp/CodexPocketDuoTests/Logs/Test/Test-CodexPocket-2026.11.13_03-06-10-+0800.xcresult`。失败 AX 导出 `/tmp/pocket-duo-image-failures`。不可记为交互通过。
- 测试点击原先使用 app 根坐标加绝对偏移；现改为图片元素本身的相对可见位置，避免 Duo 多屏坐标假设，并增加点击前后 screenshot 附件，预览未打开则停止后续级联断言。
- 只重跑竖屏诊断，exec session 6907，日志 `/tmp/pocket-duo-image-diagnostic.log`，正在运行。保持原生产图片实现，待截图证据再判断。

### 图片测试失败原因已从截图确认
- session 6907 已结束 exit 65。结果 `Test-CodexPocket-2026.11.13_03-10-48-+0800.xcresult`，附件导出 `/tmp/pocket-duo-diag`。
- Before 截图显示图片仅在顶部导航栏下露出很窄边缘；After 截图滚回聊天顶部。原测试将 ScrollView 从 y=0 开始的 frame 当作全部可点击区域，忽略导航栏遮挡，因此点中了顶部区域，而非可见图片。
- 测试 viewport 现在扣除导航栏与输入框安全边距，并按图片位于视口上/下方选择 swipeDown/swipeUp，而不是总向上滑。未改动产品图片代码。
- 新诊断 session 14967，日志 `/tmp/pocket-duo-image-viewport.log`，只跑竖屏验证修正后的点击与后续手势。

### 图片测试修正后的证据与 Goal 草稿保护
- session 14967 已终止 exit 65；结果 `Test-CodexPocket-2026.11.13_03-12-56-+0800.xcresult`，附件 `/tmp/pocket-duo-viewport`。
- 已查看 After PNG `F938AEC4-B696-45B1-B3F2-D1A1A4AEBD54.png`：图片实际已全屏，页码 2/2，完成与翻页按钮可见。对应 AX hierarchy 仍只有底层聊天，没有图片模态页。因此此次失败不能解释为产品未打开图片；滑动尚未执行，不能算通过。不要为此盲改生产图片代码。
- 当前没有仍在运行的图片测试。真机 CUA 最近再次返回 Mac 锁屏，自动解锁失败。
- GoalSheet 状态操作刷新改为保留未保存的 objective/budget；只有保存目标或清除才同步字段。提交期间禁用输入，避免请求返回覆盖随后输入。签名构建 `/tmp/pocket-goal-edit-preservation-build.log` exit 0。实机交互回归待解锁。

### Latest: quota/context + Goal simplification (2026-11-13)
Goal budget UI removed; server goal_set sends tokenBudget:null. Usage circle installed and actual-phone data verified (context 22,614/475,000, weekly 53% remaining). 61 Python tests pass. Remote bridge usage routing deployed. Historical test goal retains budgetLimited status until resumed; no business goals changed.

## 2026-11-13 — History, keyboard, project catalog, transcript

- Older-history requests now wait for polling instead of silently returning. Added pull-to-load at the top; manual scrolling disables following the newest message. Actual phone tap loaded an earlier page; pull gesture itself has not been confirmed through Device Hub.
- Replaced composer TextEditor with a UITextView bridge and explicit tap/focus handling. Actual phone software keyboard opened, dismissed on body tap, and reopened. Chinese marked text is preserved.
- Catalog now requests all sources and exhausts pagination (167 chats on wgc). Project aliases are read from ~/.config/codex-pocket/projects.json; wgc desktop aliases were copied, including blender → InfinigenStereo. Blender was visibly verified on the phone.
- Black user bubbles, plain assistant prose, compact collapsible tool summaries. Command titles are shortened while full commands remain in details.
- 62 Python tests and 17 device unit tests passed. Signed build: /tmp/pocket-history-build.log. Latest changes installed using devicectl.
- Business chats were only read for pagination and layout checks. No business message, interrupt, goal mutation, or shared daemon restart performed. Landscape keyboard/pull gesture remain unverified in this specific regression.
