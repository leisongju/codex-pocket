# 桌面版发布

- 桌面版默认只开发和交付 macOS。交付时更新 `desktop/package.json` 和 `desktop/package-lock.json` 的版本号，提交并推送本次变更。
- 更新 macOS 时正常退出旧版并启动新版，沿用原应用数据目录，启动后核对实际运行的版本。
- 仅在用户当次明确要求时，才开发、构建、发布 Windows 版，或触发 Windows 发布工作流。
