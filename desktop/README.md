# Codex Pocket 桌面版

macOS 和 Windows 桌面版将 Codex 会话、任务和工作流放在同一个工作台。会话和子智能体由已安装的 Codex CLI 管理，远端连接走 OpenSSH。

## 运行与打包

在 macOS 上安装 Node.js 22.12+、npm、Xcode Command Line Tools，以及已经登录的 Codex CLI。在仓库目录执行：

```sh
cd desktop
npm ci
npm test
npm run dev
```

本机听写开发调试前可运行 `sh scripts/build-mac-voice.sh`。打包命令会编译听写组件并生成图标。

```sh
npm run package:mac
```

应用生成在 `desktop/release/Codex Pocket-darwin-<arch>/Codex Pocket.app`，采用本机调试签名。

桌面版默认只交付 macOS。仅在用户当次明确要求时构建和发布 Windows 版。Windows 需要 Node.js 22.12+ 和 OpenSSH Client。`npm run package:win` 默认打包为 x64 便携目录，传入 `-- --arch arm64` 可生成 ARM64 版本。保留整个目录并运行 `Codex Pocket.exe`。GitHub 的 Windows 工作流可手动运行，负责原生测试和上传 x64 ZIP。

## 连接和使用

- **会话**滚到顶部后可继续向上滚动加载更早的历史，保留当前阅读位置。工具活动和执行失败默认折叠，展开可查看时间、退出码和输出。上下文用量以圆环显示，悬停可查看实际 token 数和剩余比例。模型、推理强度和速度档位显示 Codex 提供的值。输入区可压缩上下文，也支持 `/compact`、`/goal`、排队和立即引导。
- **执行环境**会读取 `~/.ssh/config` 和 Include 中列出的主机别名，点「连接」即可读远程会话。右上角也能切换主机。远端需要安装并登录 Codex CLI，主机密钥应已记录在 `known_hosts`，认证使用当前 OpenSSH 配置和 ssh-agent。窗口的环境菜单会记住上次选择。同时提供无需连接的离线演示。
- **工作**有六列看板、列表和项目总览。可保存常用筛选、拖动调整顺序、批量更新任务，并从「待处理」查看审批、验收和执行异常。全局搜索支持任务编号、标题、项目和正文。单击卡片在原看板旁预览活动、依赖和交付文件，双击打开执行会话。从聊天输入 `/task 任务描述` 会继承主机和目录，并保留来源会话。任务可交给其他 Agent、重试指定尝试，也可在独立 Git worktree 中执行。项目可以设置并发限制、同目录串行和阶段交接。
- **Agent** 显示各项目的当前执行、队列和小队。可打开每个 Agent 的独立会话，为其保存默认模型、推理强度、速度、起始提示和 Skills。队长使用 Codex 原生能力分工，执行详情关联原生会话与轮次，并显示 Codex 返回的实际用量。
- **资料**可浏览、搜索和编辑本地资料库与项目目录中的 Markdown。SSH 项目目录的资料操作需要远端 Python 3。可对照应用保存的历史版本与 Git 版本、添加选段批注，或把资料引用加到任务和会话草稿。
- **工作流**可单独创建，或从任务关联。聊天的 `/workflow 描述` 让 Codex 生成草稿，保存后可在画布调整步骤、Agent、依赖和人工验收点。从模板可创建新流程。后续步骤可以接收上一步结论与交付文件引用，可从失败步骤恢复并保留成功步骤。
- **自动化**支持手动、定时、本机回环 Webhook、状态或负责人变化、子任务完成、截止时间，以及任务、步骤和工作流完成事件。**任务唤醒**复用持久任务队列。规则显示下一次触发、执行位置和历史。Webhook 可匹配事件或载荷、按请求标识去重，并可重放历史投递。SSH 常驻规则的执行记录在重连后同步回桌面。
- **语音听写**从输入框发起。macOS 使用系统语音识别，Windows 使用系统已安装的识别器。所选语言需有可用的识别器和麦克风。转写确认后追加到草稿。

## 窗口和外观

任务编号按项目分配。没有登记项目时，已知的执行主机和目录决定所属系列。项目用短字母前缀单独计数，`CP` 是个人工作区的默认前缀。升级后可以继续用旧编号查找同一张卡。

规划可以指定已保存的 Agent 或小队。通常使用该角色开一个独立会话。只有需要同项目历史时，才使用「从该 Agent 的同项目会话分支」，继承任务上下文并保留原会话。

会话侧栏与编辑区分开，可折叠或拖宽。右键会话可以重命名。打开的会话在编辑区顶部显示为标签。拖动会话到聊天区边缘可向指定方向分屏。把侧栏会话拖到聊天区中间会向右分屏，拖到标签栏会打开标签页。快捷键为 `⌘N` 新建窗口、`⌘\` 切换侧栏、`⌥⌘\` 向右拆分。

`⌘W` 或 `Ctrl+W` 依次关闭当前标签页。全部标签都关完后，再按一次关闭当前窗口。macOS 的 `⌘⇧W`、Windows 的 `Alt+F4` 和标题栏关闭按钮可直接关闭窗口。

左下角「外观设置」可切换深色、浅色或跟随系统，并调整所有窗口的字号。顶栏颜色只应用到当前窗口。窗口首次打开项目后，以该项目名命名。双击顶栏标题或在外观设置中可手动命名，留空恢复首个项目名。

## 本地资料

macOS 上，点击「用浏览器打开」查看引用远程图片的 HTML 报告时，Pocket 会生成仅本机可用的临时地址，按需加载报告列出的图片并复用缓存。可以关闭 Pocket 中的报告标签，请让应用保持运行。退出应用、清理对应缓存或连续两小时没有请求后，需从 Pocket 重新打开。自带全部图片的单文件 HTML 仍可直接离线打开。

应用数据在 macOS 位于 `~/Library/Application Support/Codex Pocket/`，在 Windows 位于 `%APPDATA%\Codex Pocket\`。项目保存在 `projects/<id>.md`，任务保存在 `work/<id>.md`，工作流定义保存在 `workflows/<id>.md`，进度保存在 `workflows/进度/<id>.md`。Markdown 文件头保存状态和关联资料，正文保留说明、结论和交付。界面可定位项目或任务原文件，也可导出项目或工作流进度。

打开会话时，应用自动缓存历史中引用的 Markdown、HTML、PDF、JSON 等常用文本文件和图片，包括工作区外的普通文件。文档和文本从右侧标签组打开。HTML 可以交给默认浏览器，JSON、日志和代码可以交给系统文本编辑器。应用内 HTML 预览在沙箱中显示静态内容。图片使用独立的系统窗口，可拖到聊天窗口之外。锁定图片窗可保留当前画面，用左右方向键可在当前图片列表中切换。macOS 上启用优化预览的大图可用「原图」查看完整画质。会话菜单可查看和清理本地缓存。手动下载中断后，选择同一文件和保存位置可继续。

关闭窗口后，应用与运行中的任务仍可留在后台。Windows 可从系统托盘重开或退出应用。重新打开时，任务依据已记录的原生轮次查询远端状态。桌面完全退出时，由桌面调度的工作流及自动化暂停调度。SSH 常驻定时规则使用远端的 systemd 用户服务，需要 Linux、Python 3、已启用的用户常驻，以及能以该用户运行的 Codex CLI。常驻支持直接运行 Codex，以及部署到同一 SSH 主机且无需人工验收的工作流。远端使用保存规则时的工作流快照，更新工作流后重新保存规则即可部署新版。桌面使用原 SSH 环境取回执行记录。

## 工作台 Agent 与 MCP

在 macOS 上，从左侧指南针或 `⌘⇧J` 打开工作台 Agent 的独立系统窗口。窗口可以移到主窗口外或另一块屏幕，拖动边缘或角落调整大小。每个工作区记住关闭前的位置和尺寸，并继续使用原 Codex 会话。发送时会带上启动它的工作台当前选中的任务、规则、工作流或资料。

Pocket 发起的聊天、任务、规划、工作流和自动化统一以 Codex YOLO 权限运行。沿用历史聊天与任务时，下一轮采用相同权限。Codex 通过原生 MCP 协议发现并调用唯一的 `pocket_workspace` 工具，具体操作的参数可以按需读取。SSH 后台任务可以在 Mac 退出后继续运行，调用 Pocket 工作台时需要 Mac 应用与 SSH 连接在线。

独立启动的 Codex CLI 在「工作区设置 → Codex CLI 接入」完成连接后，默认获得当前工作区的 `pocket_workspace` 工具。

空调用可以查看管理区域，用 `{"area":"tasks","action":"describe","data":{"operation":"handoff"}}` 查看单个操作及其参数。Pocket 发起的 Agent 可以使用 `data.workspaceId` 操作其他工作区。外部 CLI 使用接入时选定的工作区。

## Python 自动化

在「自动化 → 新建自动化」选择「Python 脚本」，填写 SSH 主机、绝对工作目录、脚本路径或 `-m package.module`、参数和触发时间。也可在「接入脚本」安装命令行工具后，让 Agent 在同一 SSH 主机保存以下规则并注册。两种方式共用主机上的 systemd 调度、规则配置和历史记录。脚本规则只需要 Python 3 和已启用 linger 的 systemd 用户服务。

```json
{
  "id": "training-watch",
  "name": "训练巡检",
  "cwd": "/path/to/project",
  "entry": "monitor.py",
  "args": [],
  "schedule": {"type": "interval", "minutes": 3}
}
```

```bash
python3 ~/.local/state/codex-pocket/automation.py register rule.json
python3 ~/.local/state/codex-pocket/automation.py list
```

注册时使用稳定的 `id`。同 ID 会更新该规则。支持手动、固定间隔、按小时、按日、按周和单次触发。默认使用主机的 Python 3，也可用 `python` 字段指定解释器绝对路径。提供有效的 `wakeSessionId` 时，规则把它作为 `CODEX_THREAD_ID` 交给脚本。脚本可在真正需要处理时调用自己的唤醒逻辑。

已有脚本可以保留自己的调度。将它写出的状态 JSON 文件的绝对路径设为规则的 `entry`，并设 `"observer": "json"`、`"schedule": {"type": "manual"}`。状态文件格式为 `{"runs": [...]}`。每条至少提供稳定的 `id`、毫秒时间戳 `startedAt` 和 `status`（如 `running`、`succeeded`、`failed`、`interrupted`）。可提供 `finishedAt`、`resultSummary`、`exitCode`、`sessionId` 或报告绝对路径 `reportPath`。建议在同目录写临时文件后原子替换，并保留仍在运行的条目。

NNPD 仓库可直接使用 `python3 ~/.local/state/codex-pocket/automation.py watch-nnpd PROJECT_DIR` 登记。它读取现有实验的批次锁、计划、进度和唤醒记录。通过「接入脚本 → 同步规则」立即刷新。
