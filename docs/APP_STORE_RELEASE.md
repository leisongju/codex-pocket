# App Store 发布准备

状态（2026-11-14）：Apple Developer 会员已付费，用户确认仍在等待审核或生效。当前尚未上传或提交审核。

## 应用配置

- 名称：Codex Pocket
- Bundle ID：`dev.codexpocket.app`
- 版本：0.3.0，构建号：1（上传新构建前核对商店中的构建号）
- 支持 iPhone / iPad；最低部署版本 iOS 17.0。
- 禁用 Mac Catalyst、Designed for iPhone/iPad on Mac 及 Apple Vision 兼容构建设置。
- App Store Connect 中仍须取消 Apple silicon Mac 和 Apple Vision Pro 的自动可用性；本地构建设置不能代替商店设置。
- 应用内提供不需要服务器账号的演示入口，以及“隐私与数据”说明。
- 主应用隐私清单声明自有 UserDefaults 使用目的；依赖的隐私清单由 Swift Package 构建打包。

## 会员生效后的流程

1. 用 Account Holder 账号进入 [App Store Connect](https://appstoreconnect.apple.com/)，确认协议及应用管理权限可用。
2. 在 Users and Access → Integrations → App Store Connect API 请求 API 访问（如果尚未开通），创建仅满足发布需要的密钥，优先 App Manager 权限。API 不需要再注册一套开发者账号。
3. `.p8` 私钥只下载到仓库外的私密位置，限制文件权限。不得提交 Git、共享打包或输出到日志。
4. 创建应用记录，使用上述 Bundle ID；创建 Apple Distribution 签名和 App Store provisioning profile，再重新归档并导出分发包。
5. 上传构建、等待 Apple 处理，填写隐私、年龄评级、内容权利、加密出口及地区信息。
6. 补齐公开隐私政策 URL、支持 URL、审核联系方式与可用的审核方案，再提交审核。

## 尚待发布者确定的材料

- 隐私政策与支持页面的公开 URL、联系渠道。应用内说明不代替 App Store 的隐私政策 URL。
- 审核专用服务器/账号或 Apple 接受的替代审核方案。演示入口便于浏览界面，但不保证能替代真实功能审核；不可提供个人生产服务器凭据或聊天记录。
- 商店隐私问卷需结合实际数据流确认：SSH 通往用户自选服务器、HTTPS 图片来自对应网站、语音可能由 Apple 处理。不能仅凭“无分析 SDK”直接完成所有问卷。
- SSH 使用独立加密库，并非仅调用操作系统加密。出口合规需要按实际情况回答，不能随意将 `ITSAppUsesNonExemptEncryption` 设为 false。
- 分发国家/地区、版权主体、支持联系方式和应用截图最终版本。

## 商店文案草稿

副标题：连接自己的远程开发服务器

简介：通过 SSH 连接你自己的服务器，在 iPhone 和 iPad 上浏览项目与聊天记录、继续 Codex 会话，查看文本、表格、公式和图片。支持保存多个服务器、切换项目与会话，以及在运行中查看进展、回答问题和引导任务。

使用要求：需要自行配置支持的服务器及 Codex 服务。Codex Pocket 是独立客户端，并非 OpenAI 官方应用。模型服务的可用性和费用取决于你在服务器上的配置。

## 构建与测试注意事项

- 模拟器测试保留 ad-hoc 签名（`CODE_SIGN_IDENTITY=-`）；禁用签名会导致 Keychain 报错，不能当成产品认证缺陷。
- UI 测试使用本地演示，`--ui-testing` 在 Debug 下禁止自动连接保存的真实服务器；`--performance-demo` 使用固定长历史。
- 重置卡操作测试只使用演示卡，绝不消耗真实账号卡片。
- 模拟器不能证明实体相机、麦克风、蜂窝网络、电池表现或真实设备帧率；最低 iOS 17 也需要对应系统验证。
- Development 签名的 `.xcarchive` 不等于 App Store 分发包。分发证书、profile 和 Connect 权限缺失时不得宣称已上架。

相关官方说明：[API 访问](https://developer.apple.com/help/app-store-connect/get-started/app-store-connect-api)、[Mac 可用性](https://developer.apple.com/help/app-store-connect/manage-your-apps-availability/manage-availability-of-iphone-and-ipad-apps-on-macs-with-apple-silicon)、[出口合规](https://developer.apple.com/help/app-store-connect/manage-app-information/overview-of-export-compliance/)。
