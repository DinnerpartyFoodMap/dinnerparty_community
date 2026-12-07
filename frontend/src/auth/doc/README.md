# 登录、注册与身份上下文

| 文件 | 内容 |
| --- | --- |
| `services/authSession.js` | 请求、群内验证轮询、取消、草稿，不含界面。一个登录面板从打开到关闭用一个 session |
| `services/authTransport.js` | 超时、取消、请求编号、iOS Chrome 的 XHR 路径 |
| `services/registerDraft.js` | 注册草稿 |
| `useAuthForm.js` | 网页表单状态和分步注册走到哪一页 |
| `AuthPage.jsx` | 登录、找回密码，宽屏的注册表单 |
| `RegisterSteps.jsx`、`registerFlow.js` | 窄屏的全屏分步注册，页序和「哪个字段属于哪一页」 |
| `components/QQVerify.jsx`、`AuthFields.jsx` | 加群卡片、QQ 验证状态、输入框、提示 |
| `useNativeAuth.js`、`platform/nativeAuth.js`、`ios/App/App/NativeAuthPlugin.swift` | iOS 原生登录、分步注册、找回密码 |
| `qqCommunityGroup.js` | 注册页上的群：以后端 `.env` 的 `QQ_GROUP_*` 为准，打开登录面板时读 `GET /users/register-group`，读不到时用内置的群 |

AuthContext.jsx 提供认证状态；components/AuthModal.jsx 决定用哪种界面；BanNotice.jsx 展示封禁信息；services/authDiagnostics.js 上报受限诊断阶段。账号菜单在 app，凭证持久化在 platform。

## 分步注册（2026-12-07）

手机上注册是全屏的五页，一页一件事，这一页通过才到下一页：

1. 加入饭联：群名、群号、二维码（浅色、深色各一张）、一键加群，勾选协议。没勾就往下走时，红字在勾选的上一行，勾选那一行左右抖一下。换群改后端 `.env` 再重启，不用重新构建或发版；后端换了群又没给二维码图片时不显示二维码，内置的二维码只用于内置的群。协议放第一页，后面几页才收集个人信息。
2. 起个名字：`POST /users/username-check` 当场检查格式、重名和内容。
3. 验证 QQ：见下一节。完成后不自动翻页。
4. 验证手机号：点「获取验证码」时先查号码，已绑定账号的不发短信，提示「该手机号已绑定现有账号」。短信码填满 6 位自动核对（`POST /users/phone-code/verify`，不消耗）；同一个错码不会自动提交第二次。
5. 设置通行密码：输两遍，至少 6 位。按住输入框右侧的按钮显示这一个框的内容，松开变回圆点。

左上角只有一个无边框按钮：第一页关闭（回到登录），其余返回上一页，系统返回键和侧滑相同。底部主按钮总是这一页的下一个动作。标题下只有进度条，没有说明文字。最后提交 `/users/register` 时后端重新核对全部内容，失败按响应的 `field` 跳回对应那一页，那一项要重新检查。

出错提示只写原因。服务器出错（5xx）、超时和断网时才附上请求编号，重名、QQ 或手机号已绑定这类自己能改的不附。

短信码和申请它的 QQ、收短信的号码绑定：回去改 QQ 号、手机号或区号，后面的手机验证作废。

草稿：验证 QQ 要切到 QQ，切回来时 WebView 可能已被系统回收。群内验证有效期内（等待 10 分钟，通过后 30 分钟）保存住民名、QQ 号和这次群内验证，`App.jsx` 启动时发现草稿就打开注册并回到第三页。App 存 localStorage，浏览器存 sessionStorage；密码、手机号、验证码不保存；回到登录、关闭面板、登录或注册成功后删除。

iOS 用原生页，页序、文案和规则相同，文案由网页下发。一键加群和「复制并打开 QQ 群」用 `mqqapi://card/show_pslcard` 直接打开 QQ 的群资料卡（`Info.plist` 的 `LSApplicationQueriesSchemes` 要有 `mqqapi`）：`qm.qq.com` 的加群链接会被 iOS 交给 QQ 当二维码识别，只在没装 QQ 时用。登录是根页，左上角同样是无边框的关闭按钮，注册和找回密码（QQ → 新密码）推入同一个页面栈。请求、验证状态和凭证都在网页层；原生打不开时退回网页版。`App.entitlements` 和 `apple-app-site-association` 里的 `webcredentials` 让系统把密码存到 `www.dinnerparty.cc` 名下。

宽屏网页仍是对话框里的一张表单，标题栏、协议勾选和主按钮固定，中间滚动。

## QQ 验证

注册和找回密码都走群内验证（`qqGroupChallenge.js`）：`POST /users/qq-challenge` 拿到一条指令（注册 `/验证 482913`，找回 `/找回密码 482913`）和群名 `groupLabel`，住民在群里 @机器人 发出，页面每 2 秒 `GET /users/qq-challenge/:id`（`X-Poll-Token`）查状态，回到前台时立刻查一次。页面只显示是否完成验证：还没验证、等你在群里发送、QQ 已验证、已过期等。

通过后接口交回一个普通 QQ 验证码，由 `authSession.js` 随请求提交，不显示。它 5 分钟有效，短信发码、短信码核对、注册和重设密码前都再查一次拿当前有效的码（通过后 30 分钟内都能换发）。改 QQ 号、切换登录和找回、关闭面板时 `DELETE` 作废这次验证。还没绑定过的人发出后，机器人在群里提示先发 `/绑定 你的QQ号`，绑定通过后再发同一条指令。`pending_admin` / `rejected` 只在旧数据里出现。

接口返回 503 `group_verify_unavailable`（官方机器人没开或断线）时，这个面板改用机器人私信验证码（`/users/verification-code`，NapCat），这时才出现验证码输入框。旧版 App 只有私信这一条路，后端保留不变。接口和规则见 [accounts 模块](../../../../backend/modules/accounts/doc/README.md) 与 [QQ 机器人模块](../../../../backend/modules/qqbot/doc/README.md)。

```mermaid
flowchart TD
    Open[打开认证面板] --> Mode[登录 / 注册 / 找回密码]
    Mode --> Input[表单校验与用途选择]
    Input --> Send{发送码或提交?}
    Send -->|发送码| Code[群内验证指令 / 私信码 / 短信码]
    Code --> Cooldown[按响应维护冷却和错误信息]
    Send -->|提交| Request[建立 requestId / controller / 当前请求标识]
    Request --> Transport[fetch 或 iOS Chrome XHR 路径]
    Transport --> Reply{响应仍属于当前请求?}
    Reply -->|否| Ignore[忽略过期结果]
    Reply -->|是且失败| Error[显示错误与安全 requestId]
    Reply -->|是且成功| Success[校验 payload → 调用登录成功回调]
    Close[关闭 / 切换模式 / 卸载] --> Cancel[取消当前请求与相关等待]
    Cancel --> Ignore
    Success --> App[App 保存 token 与用户]
```

| 当前方案 | 对照与约束 |
| --- | --- |
| 请求状态保存在 session | 三种界面共用；按“当前请求”的身份比较丢弃取消后才到的响应 |
| QQ 发送码独立超时/冷却 | 与普通登录混用一个时限会改变已有慢私信处理；后端仍是配额权威 |
| 兼容 fetch/XHR | iOS Chrome 的 fetch 偶尔收不到完成的响应，走 XHR |
| 住民名先预检 | 提交时才审核要填完五页才知道名字不行；预检不占注册的模型额度，额度用完时放行，提交时再审 |

案例标明覆盖级别，见 [TEST_CASES.md](TEST_CASES.md)。历史 `d285076`；待办 AUTH-02 见 [清单](../../../doc/HISTORY_AND_TODO.md)。
