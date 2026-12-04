# 住民设置

网页版与 iOS 原生「个性化地图」均可开关底栏小伙伴。`mapSettings.js` 保存 `companion_roaming`，缺省显示。大多数旧客户端没提交此字段时，保留账号当前值。角色选择及饱食度在 [小伙伴](../../companion/doc/README.md) 管理。

Settings.jsx 为主页和原生设置驱动入口；EditAvatar/Username/Password/Phone、PersonalizeMap、CustomThemes、MotionSettings 是页面；EditPhone（`/settings/phone`）绑定或换绑手机号：区号选择 + 短信验证码，只验证新号码，当前号码以 `/users/me` 的 `phone_masked` 为准。iOS 原生设置首页的“绑定手机号”行以 `phone` 白名单动作交回这一网页页面（同主题皮肤），行尾显示快照里的打码号码（`phone`，未知时不显示）；网页包没下发 `phoneTitle` 时原生不显示这一行。EditQQBot（`/settings/qq-bot`，2026-12-04）是 QQ 官方机器人的网站绑定码：`POST /users/me/qq-bind-code` 拿到 `!绑定 K7Q2M9`（10 分钟有效），住民在群里 @机器人 发出即免核对绑定；等待期间每 3 秒查 `GET /users/me/qq-binding`，绑定后用 `qq_bot_bound: true` 更新 App 里的住民。已绑定时只说明改绑要找网站管理员；页面另提示也可以在群里发 `!绑定 QQ号` 等管理员核对。iOS 原生设置首页的「QQ 机器人」行以 `qqBot` 白名单动作交回这一页，行尾显示快照里的 `qqBotBound`（未知时不显示）；网页包没下发 `qqBotTitle` 时原生不显示这一行（Swift 未编译）。App 的 handleLoginSuccess 在同一住民的后续响应缺 `phone_masked` 时沿用已知值；accountSettings/mapSettings/themeOptions 共享网页与原生业务；useNativeSettings 建立桥接会话；media/cropImage 是裁图工具。

iOS 原生设置首页的交互返回起点为左侧 80pt，网页设置页也上报普通内容档。原生二级页保留 `NavigationStack` 的系统跟手返回（系统决定边缘宽度）；进入二级页时停用整页返回，取消拖动保留编辑内容。两档协议和真机验收边界见 [平台文档](../../platform/doc/README.md#ios-返回手势热区2026-11-05)。

```mermaid
flowchart TD
    Enter[进入设置] --> Supported{原生设置可用?}
    Supported -->|否| Web[网页设置页面]
    Supported -->|是| Native[useNativeSettings 同步受限状态]
    Native --> Event[原生 requestId + 白名单动作]
    Event --> Shared[共享 account/map/theme 请求与规则]
    Web --> Shared
    Shared --> Response[更新用户与本地主题 / 返回结果]
    Response --> Bridge[回送对应原生请求并刷新状态]
    Failure[桥接不可用] --> Fallback[通知 App 切回网页路径]
    Photo[选图] --> Crop[裁图与上传头像]
    Crop --> Shared
```

共享业务函数可避免网页/原生保存规则漂移；原生是展示与输入，账号请求仍在 Web。头像裁切与地点图片处理目的不同，不合并为统一“压缩全部图片”。已有 test:native-chrome 中设置协议测试，不能替代真实头像、键盘与 SwiftUI 验收。

案例：SET-C01（已有桥接逻辑）错误/过期 requestId 不更新当前会话；SET-C02（待浏览器）更新密码/用户名失败保留可重试输入，成功更新 App 用户；SET-C03（人工真机）头像相机/相册/取消/裁剪、键盘与原生关闭；SET-C04（待专项）切账号时旧设置回调不写新用户。历史 c19d13b、d285076；待办 SET-01 见 [清单](../../../doc/HISTORY_AND_TODO.md)。
