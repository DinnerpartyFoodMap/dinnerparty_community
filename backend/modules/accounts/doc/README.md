# 账号与访问

## 群内 QQ 验证与绑定

- `POST /users/qq-challenge {qq, purpose}` 接受 `register` 和 `reset_password`。返回 `challengeId`、`pollToken`、六位数字 `code`、`command`、`expiresIn: 600` 和 `groupLabel`。注册只检查 QQ 是否已被住民使用，不查白名单（2026-12-06 起）：官方机器人只在验证群里接 `/验证`，验证群就是白名单来源群 `QQ_BOT_SYNC_GROUP_IDS`（只算写进 `QQ_OFFICIAL_GROUP_MAP` 的群），拿到群内验证码就说明是这些群的成员。之后发短信和注册时，最新验证码来自群内验证的同样不查白名单；NapCat 私信码仍要求 QQ 在白名单里。管理员审核通过绑定时仍会把 QQ 加进白名单，配对自动绑定不加。找回要求 QQ 对应恰好一位住民，且发指令的 openid 已验证并绑定该 QQ。
- `GET /users/qq-challenge/:id` 和 `DELETE /users/qq-challenge/:id` 用 `X-Poll-Token` 鉴权。状态有 `waiting`、`pending_admin`、`verified`、`rejected`、`expired`、`cancelled`、`used`。发码人还没绑定时（2026-12-04 起）机器人只回复先发 `/绑定 你的QQ号`，挑战保持 `waiting`，绑定经管理员通过后再发同一条指令即可；`pending_admin` / `rejected` 只出现在此前合并流程留下的数据里。通过后 30 分钟内，轮询返回当前有效的 `verificationCode`，过期或失效则换发。网页提交短信发码、注册或密码重置前再轮询一次。注册和重置的写事务消费对应码并关闭挑战。
- `POST /users/me/qq-bind-code` 需登录且账号已填 QQ，返回 `code`、`command`、`expiresIn: 600` 和 `groupLabel`。新码使旧码失效。`GET /users/me/qq-binding` 返回 `{bound,pendingCode}`。`GET /users/me` 返回 `user.qq_bot_bound`。这些响应只公开绑定状态。
- 群内挑战的 QQ / IP / 全站配额独立记录。旧客户端仍使用 `/users/verification-code` 和 NapCat 私信验证。后台 `manage_invites` 住民可在 `/admin/qq-bot/bindings` 按状态和 QQ 查绑定，并调用 `/:id/approve`、`/:id/reject`、`/:id/revoke`。审批和撤销写入 `AdminAudit`。账号注销保留 QQ 与 openid 绑定记录。

## 注册页上的群

`GET /users/register-group` 无需登录，返回 `{ group }`：`{ name, number, join_url, qr_light, qr_dark }` 或 `null`。内容来自 `.env` 的 `QQ_GROUP_NAME`、`QQ_GROUP_NUMBER`、`QQ_GROUP_JOIN_URL`、`QQ_GROUP_QR_LIGHT_URL`、`QQ_GROUP_QR_DARK_URL`（`services/registerGroup.js`）。前三项缺一项或格式不对就返回 `null`，页面显示内置的群。加群链接的规则和聚餐相同（`community/services/qqGroup.js`）。二维码只填一张时深浅主题共用。`QQ_OFFICIAL_VERIFY_GROUP_LABEL` 没填时，群内验证的 `groupLabel` 用 `QQ_GROUP_NAME`。

## 主页点赞

`POST /users/:id/likes` 需登录，每次新增 1 个赞，可重复给同一住民点赞，不可取消，不能赞自己。成功返回 `{ likes: { count, mine, remaining, can_like } }`，同结构也随 `GET /users/:id/profile` 返回。`count` 为该住民累计获赞数，`mine` 为查看者送出的数量，`remaining` 为当日剩余额度（游客为 null）。

`services/profileLikes.js` 使用 SQLite immediate 事务同时写点赞和每日计数。按北京时间零点换日，每人每日全站总计最多 10 个；超限 429，自赞 400，不存在目标 404。没有取消接口。UserProfileLike 随任一相关住民注销级联清理；每日额度独立存在 UserProfileLikeDaily，删除被赞住民也不会返还点赞者额度。重复初始化不清空记录。测试入口：`node tests/accounts/test_profile_likes.js`、浏览器 `node tests/accounts/test_profile_likes_ui.js`。

`GET /users/:id/profile` 支持匿名访问，返回住民名、头像 URL、观看者关系、城市、六类餐饮偏好，以及 `collection`、`recent`、`favorite` 三类预览，每类最多 5 个地点。收藏按公开设置返回，只有本人收到 `collection_visibility`。`favorite` 来自住民自己评为「均线之上」及以上的地点。`PUT /users/me/profile { widgets, hidden_widgets }` 保存地点栏的显隐。「我创建的地点」（`recent`）不能关闭（2026-11-20）：`hidden_widgets` 只保存 `favorite`，旧客户端发来的 `recent` 照常接受但不保存，旧数据里隐藏的 `recent` 读取时重新显示，访客也总能看到公开的创建地点。缺省设置下两栏都显示。`widgets` 保留旧版第二栏选择，旧客户端只更新这个字段时会保留显隐设置。`PUT /users/me/taste { axis, level }` 保存自己的偏好等级，`null` 恢复自动推断。访客的偏好数据不含收藏明细。屏蔽对象的主页不返回小组件。`GET /users/me` 的 `attention_place_count`（被 AI 拦下待管理员处理的 + 被驳回的地点数）用于头像和创建地点栏的小红点；`rejected_place_count`（只算被驳回的）保留给旧版 App，见 [地点初筛](../../places/doc/placeModeration.md#创建者看到的拦截原因)。 [六类餐饮偏好](../../preferences/doc/TASTE_AXES.md)

`GET /users/:id/profile` 的布尔字段 `room` 表示当前登录查看者可打开对方的小伙伴页面。本人已入住且在功能开放范围内时为真，游客为假；互访遵守住民可见性、地图开关、封禁和双向屏蔽规则。 [小伙伴披露规则](../../rooms/doc/README.md#披露和取消)

`GET /users/:id/favorites` 读取完整清单，支持匿名查看公开收藏。`GET` 和 `PUT /api/favorites/visibility` 读取与更新本人的 `{ is_public }`。`User.favorites_public` 默认为公开，对既有和新增账户生效。收藏条目来自 `Favorite`，同好匹配开关独立。服务端应用本人身份、屏蔽、封禁和地点审核规则。

主页的 `content.recent` 与创建地点列表共用审核可见性。本人可看到自己创建的待审核地点，访客只看公开地点。`PATCH /users/me/settings` 的 `map_settings.companion_enabled` 保存观察屋开关，缺省开启。

入口：`routes/users.js`（挂载 `/users`）、`middleware/auth.js`。服务包括 sessions、qqVerification、phoneVerification（两者共用 `verificationCodeStore.js` 的哈希、冷却、配额、错误次数与消费逻辑）、qqWhitelist、userAccess、userLocation、userRelations。`GET /users/:id/places`（可选登录）返回住民名、查看者关系 `relation` 和这位住民创建的地点（places 模块的 `creatorPlaces.js`），供地图按住民筛选；已屏蔽时不列出地点。数据：User（含 `phone`）、QQWhitelist、QQVerificationCode、PhoneVerificationCode、UserLastLocation；Redis 保存设备会话。依赖数据库、日志、Redis、qqbot 的私信边界，以及 `infrastructure/aliyunSms.js` 的短信边界。

## 住民关注与屏蔽

- `GET /users/:id/profile`、`GET /users/:id/places` 及关注和屏蔽操作返回 `relation`。`self` 表示本人，`blocked` 表示查看者屏蔽了目标，`can_block` 对已登录且查看他人时为真。`can_follow` 还要求查看者没有屏蔽目标。`following` 表示查看者已关注目标，游客、本人及已屏蔽目标时为 `false`。
- `POST /users/:id/follow` 和 `DELETE /users/:id/follow` 需要登录及写权限，使用 `Cache-Control: no-store`，成功返回 `{ relation }`。重复关注或取消均幂等。自己返回 400 `follow_self`，目标不存在返回 404。目标封禁时只允许取消关注。屏蔽目标时关注返回 409 `follow_blocked`，达到 200 位的上限后关注新人返回 409 `follow_limit`。关注无需目标开启同好发现。
- `POST` / `DELETE /users/:id/block` 需要登录及写权限，成功返回 `{ relation }`，不能屏蔽自己。屏蔽操作在同一事务中删除我对目标的关注，解除屏蔽后需手动重新关注。屏蔽的过滤方向是从屏蔽者到目标。`notBlockedSql` 用于全部地点 / 附近地点、快速搜索、地点下的公开日记、同好匹配、住民搜索及已关注列表；AI 搜索、随机推荐、顺路及单个地点 / 分享链接不过滤。
- `UserFollow` 为私密书签，`created_at` 使用 ISO 8601 UTC。关注者本人可以查看列表。被关注者不会收到通知，接口不提供粉丝列表或关注数。关系任一方注销时，`UserFollow` 和 `UserBlock` 的相关行均级联删除。 [同好接口](../../community/doc/README.md#住民搜索与已关注)

## 最近定位

`PUT /users/me/location` 更新 `UserLastLocation` 中的最近坐标。后台逆地理编码按该次定位的 `updated_at` 同时写入 `province` 和 `city`，直辖市使用省名作为城市。`city` 仍由主页公开返回。旧行新增的 `province` 为空，地区搜索可按 `PlaceRegion` 里的省市关系匹配旧数据。

## 住民名

2026-12-01 起，注册（`POST /users/register`）和改名（`PATCH /users/me`）的住民名先过格式规则，再过内容检查；已有住民的名字不回填、不改，原样提交当前住民名时什么都不检查。小伙伴的名字用同一套规则，见 [小伙伴](../../rooms/doc/README.md)。

格式规则在 `services/nameRules.js`，前端 `frontend/src/auth/nameRules.js` 是同一套（`tests/accounts/test_name_rules.js` 与前端 `tests/unit/auth/test-name-rules.mjs` 用同一份用例表核对）：

1. 去首尾空白，Unicode NFKC 规范化（全角字母数字转半角，`⑨` 变 `9`），片假名中点 `・` 统一成 `·`，`〜` 统一成 `~`，弯撇号统一成 `'`，连续空格合成一个。保存的是规范化后的结果。
2. 只能用汉字、平假名、片假名、韩文、注音、拉丁字母（按 Script_Extensions，`ー`、`々` 都算），数字 0–9 和 `〇`，空格和 `_ - . · ( ) ~ '`。不收希腊和西里尔字母（和拉丁字母长得一样），也不收表情、其他符号、组合附加符号、控制和格式字符、私用区字符，以及 `Default_Ignorable_Code_Point`（韩文填充字等看不见的字）。
3. 至少要有一个文字或数字；按码点计最多 64 字（规范化之后计，原始输入超过 512 个 UTF-16 码元直接算太长）。

查重不分大小写和全半角（`nameKey`）：已有 `ＹＵＹＵＫＯ` 时不能再注册或改成 `yuyuko`。老住民之间已经存在的这类重复不处理。登录先按输入原样匹配，找不到再按规范化形式找一次；登录失败限流也按规范化后的名字计数。

内容检查在 `services/nameModeration.js`：调用 DeepSeek（prompt 是 `NAME_SYSTEM_PROMPT`），只拦一眼就能看出的政治敏感（`political`）、色情（`sexual`）、违法（`illegal`）、针对他人的辱骂和歧视（`insult`）和冒充现实机构或本站官方（`impersonation`），东方同人的角色名和虚构头衔、自嘲、玩梗都放行。置信度达到 `NAME_MODERATION_MIN_CONFIDENCE` 才拦，不交管理员复核；模型没配置、出错或超时（`NAME_MODERATION_TIMEOUT_MS`）一律放行。明确的结果按名字在进程内缓存一天（最多 1000 条，满了删最早的），出错不缓存。每个对象每小时最多实际调用 `NAME_MODERATION_HOURLY_LIMIT` 次（注册按 QQ 号，改名和小伙伴名字按住民共用），超了返回 429。`NAME_MODERATION_ENABLED=false` 只关内容检查。日志事件：`auth.name.rejected`、`auth.name.check_failed`、`auth.name.rate_limited`、`auth.username.changed`。

分步注册先用 `POST /users/username-check { username }` 预检。接口无需登录，接受 JSON 和表单，响应带 `Cache-Control: no-store`。依次检查请求额度、格式、重名和内容，返回 `{ ok: true, username }`，其中 `username` 是规范化后的住民名。

预检按 IPv4 /24、IPv6 /64 限制请求次数，始终拦截超限请求。内容检查使用独立的 IP 段和全站配额，与注册、改名共享明确的模型结果缓存。格式错误、重名和缓存命中不扣模型额度。任一模型额度用完时放行，跳过的结果不缓存。进程内配额通过 `USERNAME_CHECK_LIMITS` 的 JSON 设置，默认 `windowSeconds: 3600`、`requestsPerIp: 120`、`modelPerIp: 40`、`modelGlobal: 400`。请求按固定时间窗计数，模型调用按滚动时间窗计数，全站模型上限最多 999。日志沿用现有事件名，带 `source: 'register_precheck'`。

注册时依次检查字段格式（含住民名和 6–128 位通行密码，密码保留空白）→ 查重 → 不消耗地核对 QQ 验证码 → 内容检查 → 写事务内再查重、核对验证码、消费并写入。内容检查可复用预检缓存，跳过检查或模型出错的名字会在提交时重新检查。没通过时两个验证码都没消耗，换个名字直接重交。改名时查重和 UPDATE 在同一个事务里。

住民名的错误都带 `field: 'username'` 和 `code`：

| 状态 | `code` | 说明 |
|---|---|---|
| 400 | `username_invalid` | 格式不对，`error` 说明哪条规则 |
| 409 | `username_exists` | 和已有住民名相同（不分大小写和全半角）；以前是 400 |
| 400 | `username_rejected` | 内容检查没通过，`error` 是按类别的固定文案，不含模型原话 |
| 429 | `username_rate_limited` | 换名字太频繁，带 `Retry-After` |

## 头像

登录、`GET /users/me`、住民主页和更新账号资料的 `user` 对象包含 `avatar_url` 和 `has_avatar`。没有自定义头像时 `avatar_url` 为 `null`。上传通过 `PUT /users/me/avatar`，服务端将图片裁成 200×200 的 WebP，使用已有 `IMAGE_STORAGE=oss` 配置写入 `OSS_PREFIX/avatars/` 下的新对象，再把自有域名 URL 写入 `User.avatar_url`。换图后 URL 随之变化，对象可长期缓存。固定的 `/users/:id/avatar` 为旧客户端解析当前头像，使用 `no-store`。

更换头像和注销账号后，后端会尝试清理旧 OSS 对象，失败时记录 `account.avatar.cleanup_failed`。对应 RAM 子账号需要 `acs:oss:*:*:<bucket>/<OSS_PREFIX>/avatars/*` 上的 `oss:DeleteObject` 权限。旧地址的分发缓存可能保留至过期。 [OSS 对象删除](https://help.aliyun.com/zh/oss/developer-reference/delete-object)

已有 SQLite 头像在迁移前通过 `avatar_url` 指向的 `/users/:id/avatar/legacy` 读取。部署新版后端后，在相同 `.env` 和数据库配置下运行 `npm run avatars:migrate-oss` 只读统计，再用 `npm run avatars:migrate-oss -- --apply` 上传。每次上传成功后，只有原头像仍是当前版本才会写入 URL 并清空该行的旧 BLOB。中途失败可重跑。

## 手机号

注册时绑定手机号，**QQ + 短信双验证**；老住民可以没有手机号，在住民设置“绑定手机号”里绑定或更换（只验证新号码，不验证旧号码）。找回通行密码仍只接受 QQ。一个手机号只能绑定一位住民（`idx_user_phone`）。

- 号码格式：`User.phone` 与 `PhoneVerificationCode.phone` 存规范形式 `+区号 号码`（如 `+86 13800138000`、`+852 61234567`），请求体用 `countryCode`（不带 +，默认 86）+ `phone`。中国大陆必须是 11 位手机号；其他地区 4–14 位、去掉开头的 0、总长不超过 E.164 的 15 位。接口只回传打码号码：`GET /users/me`、登录、注册、找回密码的 `user.phone_masked`（大陆 `138****8000`，境外 `+852 61****67`，没绑定为 null）。
- 短信通道（`infrastructure/aliyunSms.js`，AccessKey 默认沿用 `OSS_ACCESS_KEY_*`）：+86 走号码认证服务 `SendSmsVerifyCode`（赠送签名 `SMS_SIGN_NAME`，模板 100001 注册 / 100004 绑定新手机号）；其他区号走短信服务“国际/港澳台短信”的 `SendMessageToGlobe`（Dysmsapi 2018-05-01，只在 `dysmsapi.ap-southeast-1.aliyuncs.com`；没有签名和模板，正文由 `intlMessage` 拼成一条 UCS-2 短信，`Type=OTP`，可选 SenderID `SMS_INTL_SENDER_ID`）。它按提交计费、运营商回执失败也收费，所以要 `SMS_INTL_ENABLED=true` 才开，关闭时境外号码返回 400“暂不支持”。2026-11-17 实测：+86 赠送签名“速通互联验证码”可发，+1 美国号码不带 SenderID 送达，但手机上只收到固定英文模板“Your verification code is <code>”（阿里云记录的是完整正文，是美国线路替换了内容），所以正文里验证码必须是第一个数字。验证码由本站生成、只存 HMAC，阿里云只负责下发，所以错误次数、单次使用和用途绑定都在本地校验。
- 注册发码：`POST /users/phone-code { qq, verificationCode, countryCode, phone }` 先核对 QQ 能否注册和 QQ 码，再检查短信通道并预留短信额度。QQ 码只核对不消耗，错了照常计次。限流时返回 429。预留成功后查号码是否已绑定，已绑定返回 409 `{ error: '该手机号已绑定现有账号', code: 'phone_already_bound', field: 'phone' }`，不发短信，预留记录标记为 `failed`，计入号码、IP、QQ 和全站配额，不触发发送冷却。发出的短信码绑定申请它的 QQ（`subject`）。
- 注册预检：`POST /users/phone-code/verify { qq, verificationCode, countryCode, phone, phoneCode }` 无需登录，响应带 `Cache-Control: no-store`。写事务先核对 QQ 是否能注册和 QQ 码，再核对短信码，最后复查手机号是否已绑定。成功返回 `{ ok: true }`，号码已绑定时返回与发码相同的 409 响应。预检不消费验证码或延长有效期。错码照常计次，和注册提交共用次数，QQ 码错时不扣短信码次数。
- 注册提交：`POST /users/register` 带 `countryCode`、`phone`、`phoneCode`，写事务内重新检查两个码，短信码通过后复查号码是否已绑定。号码已绑定时返回与发码相同的 409 响应，两个码都保留。全部核对通过后一起消费并创建账号。
- 字段错误：注册短信发码、短信码预检、注册和密码重置的可归因错误带 `field`，取值包括 `username`、`password`、`qq`、`code`（QQ 验证码）、`phone`、`phoneCode`（短信验证码）。
- 旧客户端：注册表单没有手机号字段的请求，在 `REGISTRATION_PHONE_REQUIRED` 关闭（默认）时仍只凭 QQ 验证码注册，手机号留空，记 `auth.register.without_phone`（带客户端平台与版本）；打开后返回“请更新”提示。带了手机号就必须过短信验证。
- 换绑：`POST /users/me/phone/code { countryCode, phone }` → `PUT /users/me/phone { countryCode, phone, code }`（需登录）。验证码只对申请它的住民有效；新号码已被别人绑定在提交时（验证码通过后）返回 409，和当前号码相同在发码时就返回 400。
- 配额（每小时，`phoneVerification.LIMITS`）：同号码 5、同 IP 10、同申请人（注册时的 QQ / 换绑的住民）5、全站 60，另有全站 24 小时 300；同号码 60 秒冷却，5 次错误作废，5 分钟有效。超时或连接中断时短信可能已发出，验证码保留。

```mermaid
flowchart TD
    Send[请求验证码 purpose + QQ] --> Eligibility[注册查白名单与占用 / 重置查已绑定账号]
    Eligibility --> Limits[重发冷却与 QQ / IP / 全局小时配额]
    Limits --> Reserve[写入哈希验证码预留记录]
    Reserve --> DM[Bot 验证共享群成员身份后私信]
    DM -->|成功| Sent[标记 sent]
    DM -->|失败| Failed[标记 failed 并返回可解释错误]
    Sent --> Submit[提交验证码与账号数据]
    Submit --> Check[用途 / QQ / 时效 / 错误次数检查]
    Check --> TX[事务内消费验证码并创建账号或修改密码]
    TX --> Reset{密码重置?}
    Reset -->|是| Revoke[撤销全部旧会话]
    Reset -->|否| Issue[创建 sid 会话并签 JWT]
    Revoke --> Issue
    Issue --> Auth[后续请求校验 JWT 与 Redis 会话]
    Auth --> Ban[读取用户 / 自动解除到期封禁 / 限制写请求]
    Ban --> Route[进入业务路由]
```

| 选择 | 当前实现 | 替代与代价 |
| --- | --- | --- |
| 注册凭证 | QQ 白名单 + 定向私信码，或官方机器人群内验证（群成员身份代替白名单），再加手机短信码（实名登记），数据库只存 HMAC | 只用短信门槛低、费用与轰炸风险高，所以发短信前先要有效 QQ 码；只用 QQ 不满足实名要求 |
| 短信验证码 | 本站生成并校验，阿里云只下发 | 用 dypns 的 `##code##` 与 CheckSmsVerifyCode 可省本地表，但错误次数、用途与申请人绑定不受我们控制，且境外号码走另一个产品 |
| 登录状态 | JWT sid + Redis 多设备索引，兼容旧无 sid token | 完全无状态 token 简单，但无法按设备撤销 |
| Redis 故障 | JWT 合法时继续认证，记录降级 | 故障时拒绝更严格，但会影响所有登录用户；当前行为有已撤销 token 暂时有效的取舍 |
| JWT 密钥 | `services/jwtSecret.js` 统一读取；`index.js` 启动时 `JWT_SECRET` 没设、等于代码里的回退值或短于 32 个字符就拒绝启动；签发与校验都限定 HS256 | 仓库公开，回退值人人可见，加上 Redis 故障时只验 JWT，任何人都能签出管理员 token；回退值只留给测试脚本 |
| 登录失败限流 | `services/loginThrottle.js`：只数密码错误，同一时间窗内按账号 + IP 段、IP 段、账号三个计数，任一到额度即 429（`code: 'login_throttled'`，带 `Retry-After`），正确密码也拒绝；登录成功只清账号 + IP 段的计数。始终拦截，不受 `ANTI_SCRAPE_MODE` 影响；额度用 `LOGIN_FAILURE_LIMITS` 覆盖。计数在 Redis，不可用时退回进程内，出错放行 | 只按账号锁会让别人故意输错就把住民锁在外面，所以账号总计数额度放宽；IP 段计数依赖 `TRUST_PROXY` 配对，否则客户端能伪造 X-Forwarded-For 绕过，这时只剩账号总计数兜底 |
| 位置 | 每用户覆盖一条最近定位 | 不保存轨迹；Bot 随机推荐只需要一个中心 |

测试见 [案例库](TEST_CASES.md)。历史：`d285076` 验证码与重置，`13576c8` 最近定位。待办 ACC-01 / ACC-02 见 [维护清单](../../../doc/HISTORY_AND_TODO.md)。
