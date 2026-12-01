# 桌面版发布

- 每次交付桌面小版本时，在 `desktop/` 更新共享的版本号，并提交 `package.json` 和 `package-lock.json`。macOS 和 Windows 使用同一个版本号。
- 用同一份源码构建 macOS 应用和 Windows x64 便携版，确认两个包显示相同的版本号，再提交本次代码和版本变更并推送。
- 推送到 `main` 后，核对 Windows 工作流的原生测试及该版本的 ZIP。构建产物保存在 `desktop/release/` 或 CI 中。
