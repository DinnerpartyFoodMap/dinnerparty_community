# 登录、注册与身份上下文

AuthPage.jsx 包含登录、注册（QQ 验证码 + 手机短信验证码；手机号用 components/forms/PhoneNumberInput 选国家或地区区号，短信要在 QQ 验证码填好后才能获取）与重置（只走 QQ）的表单/请求生命周期；AuthContext.jsx 提供认证状态；components/AuthModal.jsx 负责响应式面板；BanNotice.jsx 展示封禁信息；services/authDiagnostics.js 上报受限诊断阶段。账号菜单在 app，凭证持久化在 platform。

## 群内验证（QQ 官方机器人，2026-12-04）

新客户端的注册和找回密码默认走群内反向验证（`qqGroupChallenge.js`）：「在群里验证」→ `POST /users/qq-challenge`（`{qq, purpose}`）拿到一条指令（注册 `/验证 482913`，找回 `/找回密码 482913`）和群名 `groupLabel`，面板里显示指令和复制按钮；住民在群里 @机器人 发出后，网页每 2 秒 `GET /users/qq-challenge/:id`（`X-Poll-Token`）查状态：`waiting` → `verified`。机器人回复后会撤回这条带码的消息；还没绑定过的人发出后，机器人只回复先发 `/绑定 你的QQ号` 等群管理员核对，挑战保持 `waiting`，绑定通过后再发同一条指令（等待文案里有这句提示）。`pending_admin` / `rejected` 只在旧数据里出现，面板仍显示对应文字。通过的那次轮询直接返回一个普通 QQ 验证码，自动填进原来的验证码框，后面的 `/users/phone-code`、`/users/register`、`/users/password-reset` 不变；这三个请求提交前会再轮询一次拿当前有效的码（验证码 5 分钟有效，填表可能更久）。改 QQ 号、切标签、关闭面板时 `DELETE` 作废挑战。接口返回 503 `group_verify_unavailable`（官方机器人没开或断线）时提示并退回原来的「获取验证码」（NapCat 私信），本次面板里不再试群内验证。找回密码的面板多一句「只在你自己发起找回密码时发送」。旧版 App 只有私信验证码这一条路，后端保留不变。接口和规则见 [accounts 模块](../../../../backend/modules/accounts/doc/README.md) 与 [QQ 机器人模块](../../../../backend/modules/qqbot/doc/README.md)。

```mermaid
flowchart TD
    Open[打开认证面板] --> Mode[登录 / 注册 / 找回密码]
    Mode --> Input[表单校验与用途选择]
    Input --> Send{发送码或提交?}
    Send -->|发送码| Code[请求 QQ 私信码 较长超时]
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
| 请求状态保存在组件 refs | 能识别取消与过期响应；不能提取后丢失“当前请求”的身份比较 |
| QQ 发送码独立超时/冷却 | 与普通登录混用一个时限会改变已有慢私信处理；后端仍是配额权威 |
| 兼容 fetch/XHR | 不因目录整理删去浏览器兼容路径；下一轮先抽可测试传输边界，见 AUTH-01 |

已有 i18n 及平台辅助检查不构成完整表单交互自动化；案例明确标覆盖级别，见 [TEST_CASES.md](TEST_CASES.md)。历史 `d285076`；待办 AUTH-01 / AUTH-02 见 [清单](../../../doc/HISTORY_AND_TODO.md)。
