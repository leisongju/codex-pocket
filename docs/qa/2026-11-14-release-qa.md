# 发布前模拟器验证（2026-11-14）

状态：模拟器回归与 Development Release 归档完成，尚未上传 App Store Connect。开发者会员已付费，等待审核或生效。

## 最终测试矩阵

| 模拟器 | 系统 | 最终结果 |
| --- | --- | --- |
| iPhone 17 | 26.4.1 | 41 项单元测试、6 项 UI 测试通过；展开布局测试跳过 |
| iPhone 17e | 26.4.1 | 4 项核心 UI 测试通过 |
| iPhone 17 Pro | 26.4.1 | 4 项核心 UI 测试通过 |
| iPhone 17 Pro Max | 26.4.1 | 4 项核心 UI 测试通过 |
| iPhone Air | 27.2 | 4 项核心 UI 测试通过 |
| iPhone Duo | 27.2 | 4 项核心 UI 测试通过；实际为外屏，展开布局测试跳过 |
| iPad mini A17 | 26.4.1 | 5 项 UI 测试通过，包含展开布局会话切换 |

合计：41 项 Swift 单元测试、31 项 UI 测试通过，2 项跳过。Python 回归 76 项通过。最终矩阵无失败；早期测试脚本失效和发现的问题修复后重新运行了矩阵。

核心 UI 覆盖 Goal 与问题卡片、图片浏览、横屏图片浏览、输入与旋转。标准机完整套件另覆盖演示重置卡及固定长历史；大屏验证草稿与会话切换。

本轮测试使用本地演示数据；没有向真实服务器提交任务，没有使用真实重置卡。

## 本轮修复及发布准备

- 问题选项整行可点击，避免只有文字区域响应；选中和提交时收起键盘。
- 聊天滚动只在实际拖动开始时收起键盘，避免触摸按钮时过早抢走焦点。
- 更新 UI 自动化定位方式，加入稳定的会话按钮标识；Debug UI 测试禁止自动连接保存的服务器。
- 加入应用隐私清单及应用内隐私说明入口。
- 禁用 Mac Catalyst、Mac Designed for iPhone/iPad 和 Vision 兼容构建设置；商店可用性仍需单独设置。

## 证据与归档

- 最终矩阵结果及 xcresult：`/tmp/pocket-release-matrix/`（临时目录，可能被系统清理）。
- 最终测试构建日志：`/tmp/pocket-release-build-final.log`。
- Python 测试日志：`/tmp/pocket-release-python-tests.log`。
- 最终 Release 归档日志：`/tmp/pocket-store-archive-releaseqa.log`。
- 原始归档：`/tmp/CodexPocket-0.3.0-ReleaseQA.xcarchive`。
- 持久归档副本：`~/Downloads/CodexPocket-ReleaseQA-20261114.xcarchive`。
- 归档版本 0.3.0（1），arm64 iOS，Development 签名；签名校验通过。不是可直接上传的 App Store 分发包。

## 尚未完成的验证与发布条件

- Duo 内屏的实际展开状态仍需验证，不能用 iPad 结果替代。
- XCUITest 导出的横屏附件存在黑区和裁切，不能作为合格商店截图或完整视觉验收证据；需要重新采集直接屏幕截图确认。
- 未覆盖最低支持的 iOS 17；模拟器不替代实体相机、麦克风、蜂窝网络和真实性能验证。
- 本轮未对真实服务器实时同步链路重新做端到端验收。
- 等待会员生效后创建发布 API 密钥、分发证书与 profile，重新归档导出上传。
- 隐私政策和支持公开 URL、审核访问方案、加密出口与商店资料仍待补齐，见 `docs/APP_STORE_RELEASE.md`。
