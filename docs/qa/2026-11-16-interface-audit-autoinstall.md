# 接口审计与首次连接自动安装验证

日期：2026-11-16。

## 改动范围

手机内置 7 个服务端代码模块，压缩 30,424 字节。首次 SSH 连接默认路径时检查、上传、校验并原子安装；已有适配程序跳过。源码与内置包一致性检查接入本地检查脚本。安装仅使用现有 SSH、Python 标准库和用户目录，不包含账号、密钥、聊天数据，不消耗重置卡，也不安装/升级 Codex CLI。

模型目录、模型写入结果、权限、goal、历史分页与队列错误隔离按 `docs/PROTOCOL_COMPATIBILITY.md` 加固。没有增加聊天轮询，保持模型目录缓存；安装命令构造在后台执行，仅建立连接时检查一次。

## 验证结果

- Python：126 项测试通过，`/tmp/pocket-audit-python.log`。
- Swift：75 项测试通过，`/tmp/CodexPocketBuild/Logs/Test/Test-CodexPocket-2026.11.16_22-56-48-+0800.xcresult`。
- iPhone 17e 模拟器：权限切换并重新打开保留、goal 暂停/恢复/删除、排队编辑/撤回/立即引导，共 3 项 UI 测试通过。`/tmp/CodexPocketBuild/Logs/Test/Test-CodexPocket-2026.11.16_22-52-32-+0800.xcresult`。
- Linux 隔离临时目录：首次安装、错误摘要拒绝、重复连接不覆盖、安装后 status 读取通过。使用与 App 相同的 base64 JSON SSH 命令形式完成安装，命令 61,514 字节，未使用真实安装目录。
- 实际 Codex 0.169.0 只读接口：8 个模型、goal、80 条历史页结构验证通过，可选警告为空。真实会话配置未被测试写入。
- 部署后：模型目录、20 条会话列表、goal 和权限读取通过。只更新 bridge.py、runtime.py、protocol.py，先备份并校验远端内容未变化；仅重启 Pocket runtime/proxy，Codex 主服务进程启动标识保持不变。
- Release 编译成功：`/tmp/pocket-autoinstall-release-final.log`。已安装到连接的 iPhone，保留原 App 数据。
- 内置包一致性和 `git diff --check` 通过。

## 边界

首次安装适用于 Linux、Python 3.9+、登录 shell 中可找到且已登录的 Codex CLI。旧安装/自定义路径不会自动覆盖，此轮不是自动升级机制。模拟器测试及真实服务只读检查不能证明任意未来 CLI 语义变化均可兼容；遇到破坏性变化会显示明确错误并保留有效状态。本轮没有新增真机帧率或性能采样，因此不声称测得性能提升。
