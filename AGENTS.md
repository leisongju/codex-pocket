# 桌面版发布

- 每次交付桌面小版本时，在 `desktop/` 更新共享的版本号，并提交 `package.json` 和 `package-lock.json`。macOS 和 Windows 使用同一个版本号。
- 专项开发阶段先交付 macOS。收到 Windows 发布要求后，用同一份源码构建 macOS 应用和 Windows x64 便携版，核对两个包的版本号，以及 Windows 工作流的原生测试和该版本的 ZIP。构建产物保存在 `desktop/release/` 或 CI 中。
- 每次交付时提交代码和版本变更并推送。切换 macOS 版本时正常退出旧版并打开新版，沿用原应用数据目录，保留 SSH 配置、聊天和本地缓存。切换前无需检查本地任务和 `wgc` 的运行状态，启动后核对实际运行的版本。
