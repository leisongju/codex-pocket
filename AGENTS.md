# 桌面版发布

- 桌面小版本默认只交付 macOS。交付时在 `desktop/` 更新版本号，提交代码、`package.json` 和 `package-lock.json`，并推送。
- 更新 macOS 时正常退出旧版并启动新版，沿用原应用数据目录，保留 SSH 配置、聊天和本地缓存。切换前无需检查本地任务和 `wgc` 的运行状态，启动后核对实际运行的版本。
- 仅在用户当次明确要求构建或更新 Windows 版时，从指定版本的源码构建 Windows x64 便携版，手动运行 Windows 工作流，并核对版本号、原生测试和 ZIP。构建产物保存在 `desktop/release/` 或 CI 中。
