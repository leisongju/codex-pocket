# 桌面版发布

- 桌面小版本默认只交付 macOS。在 `desktop/` 更新版本号，并提交 `package.json` 和 `package-lock.json`。
- 仅在用户明确要求更新 Windows 版时构建和发布 Windows。推送代码和交付 macOS 均不触发 Windows 工作流。
- 收到 Windows 发布要求后，从指定版本的源码构建 Windows x64 便携版，手动运行 Windows 工作流，并核对包的版本号、原生测试结果和 ZIP。构建产物保存在 `desktop/release/` 或 CI 中。
- 每次交付时提交代码和版本变更并推送。切换 macOS 版本时正常退出旧版并打开新版，沿用原应用数据目录，保留 SSH 配置、聊天和本地缓存。切换前无需检查本地任务和 `wgc` 的运行状态，启动后核对实际运行的版本。
