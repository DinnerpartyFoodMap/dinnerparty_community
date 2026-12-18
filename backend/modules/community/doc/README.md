# 社区互动与反馈

## 住民评论

- `POST /comments` 需要登录及写权限，接收 `{ place_id, content }`。地点须公开，地点的创建者须未被提交者屏蔽。评论提交前须通过现有评分接口为该店评分。后端以 `PlaceRating.score`、`RatingStream.revision` 为快照，忽略旧客户端附带的 `rating`。
- 正文去首尾空白并折叠连续空白为单个空格，按纯文本存储。每条评论去空白后至少 2 个码位，规整后最多 200 个码位。每人每店一条，修改保留 `id` 和 `time`，更新 `updated_at`。相同正文返回现状。新建和实际修改每个北京日共用 20 次额度，删除后额度仍保留。
- 成功返回 `{ comment: { id, place_id, content, status, time, updated_at } }`。主要错误码为 `COMMENT_INVALID`、`COMMENT_TOO_SHORT`、`COMMENT_TOO_LONG`、`COMMENT_RATING_REQUIRED`（400），`COMMENT_PLACE_NOT_FOUND`（404），`COMMENT_QUOTA`（429）。
- `DELETE /comments/:id` 硬删除自己的住民评论，任何审核状态都可删除。其他人的评论、系统记录和不存在的评论返回 404 `COMMENT_NOT_FOUND`，删除成功返回 `{ success: true }`。作者删除、管理删除、地点删除和账号注销统一撤回待审申请。
- 住民评论写入 `Comment.source = 'resident'`，系统修改依据与创建者描述的 `source` 保持 `NULL`。管理员用 `GET /comments/place/:id?kind=edit` 读取系统修改记录，兼容省略 `kind` 的请求，两者均需 `manage_comments`。公开评论从单地点详情读取，初筛和复核规则见 [地点审核](../../places/doc/placeModeration.md#住民评论)。

## 聚餐活动

- `/dinners` 与 `/api/dinners` 提供等价接口。`GET /dinners` 可选登录，返回公开活动和自己发起或已加入的私密活动。搜索 `q` 遵循同一可见范围，匹配标题、说明、地点和发起人。`offset` 用于翻页，每页最多 50 条。默认仅返回开放中活动，含开始时间待定的活动。`include_ended=1` 也返回已关闭或开始时间已到的活动。开放中的排在已结束前；同一组里当前住民发起或已加入的排最前，其余开放中的按开始时间（待定的在后），已结束的按开始时间倒序。每项带 `visibility`，列表省略 `share_key`，响应使用 `Cache-Control: private, no-store`。
- `POST /dinners` 创建活动，返回发起人视角的详情。`place_name` 和 `start_time` 可分别留空，填写的开始时间必须晚于现在。`accept_proposals` 默认 `true`，`visibility` 默认 `public`。私密活动生成独立的 `share_key` 和 `album_key`。相册密钥是 12 位大写字母和数字（`newAlbumKey`，约 62 位随机性），这样纪念卡二维码里的整条链接能用字母数字模式编码；初始化为已有私密活动补发相册密钥，旧格式的相册密钥换成新格式，保留原有分享密钥。
- 私密活动的详情、退出、提案、提案评论、安排和删除允许发起人、已加入成员、有 `manage_comments` 权限的管理员或持正确 `share_key` 的请求访问，随后校验各接口的业务权限。key 可置于查询参数 `key` 或 JSON 请求体的 `key`，比较前截掉第一个 `?`、`&` 或 `#` 及其后的内容，兼容 QQ、微信追加的参数。无访问权与活动不存在均优先返回 404「聚餐活动不存在」，详情和安排同时返回 `DINNER_NOT_FOUND`。写入仍需登录。发起人及有 `manage_comments` 权限的管理员可删除活动，管理删除记审计。
- `GET /dinners/:id` 返回 `visibility`、`qq_group`、`qq_group_link`。私密活动仅对发起人和已加入成员返回 `share_key`。活动结束后，有访问权的住民仍可查看详情。`members` 由发起人置顶，其余按名字与 ID 稳定排序。只有发起人、已加入成员及有 `manage_comments` 权限的管理员的 `can_view_proposals` 为 `true`。其他访客的 `members[].proposal` 为 `null`，响应省略 `proposals`，持 key 访问也适用此规则。`can_comment` 仅对未结束活动的发起人和已加入成员为 `true`。
- 可见的 `members[].proposal` 带按 ID 升序排列的完整 `comments` 数组。每条为 `{ id, author: { id, username }, content, created_at, can_delete }`，`created_at` 为 ISO 8601 UTC，作者、活动发起人和有 `manage_comments` 权限的管理员可删除。兼容字段 `proposals`（发起人）与 `my_proposal`（已加入成员）保留原有结构，不含评论。列表、分享页和 OG 图均不含提案或评论。
- `PUT /dinners/:id/participants/me` 加入，`DELETE /dinners/:id/participants/me` 退出。发起人自动计入总人数。未加入的住民（含管理员）须凭链接 key 加入私密活动，成功后可免 key 查看。退出后移除列表中的私密活动并撤销该成员的免 key 权限。加入、容量校验和提案变更使用 SQLite 事务。
- `PUT /dinners/:id/proposals/me` 供已加入的成员覆盖自己的 `{ places, times }`，最多三个地点和一个时间。关闭接受提案后返回 409，保留原提案。
- 提案可附 `place_refs: [{ name, id }]`，只保留与所提名称一致、当前公开的站内地点标记；读取时 `places` 仍返回字符串数组，有关联时另附 `place_refs`。旧字符串提案仍可读取；旧客户端省略关联字段保存时保留未改名地点的原有关联。
- `POST /dinners/:id/proposals/:userId/comments` 接收 `{ content, key? }`，成功返回 201 和当前住民视角的详情。正文为纯文本，去掉首尾空白并折叠连续空白，最多 200 个 Unicode 码位。非字符串或规整后为空返回 400 `DINNER_COMMENT_INVALID`，超长返回 400 `DINNER_COMMENT_TOO_LONG`。发起人与已加入成员可评论，包括在自己的提案下回复。每份提案最多 100 条现存评论，每位作者在每个北京自然日（UTC+8）跨聚餐最多保有 50 条当日评论，删除后返还额度。
- 发布评论在同一 SQLite 写事务中依次校验成员身份、活动状态、提案、单份上限及作者当日额度。相应错误为 403 `DINNER_COMMENT_FORBIDDEN`、409 `DINNER_ENDED`、404 `DINNER_PROPOSAL_NOT_FOUND`（含 `userId` 超过 64 字符）、409 `DINNER_COMMENT_FULL`、429 `DINNER_COMMENT_QUOTA`。
- `DELETE /dinners/:id/comments/:commentId` 成功返回 200 和当前住民视角的详情，活动结束后仍可删除。先校验是否为发起人、已加入成员或有 `manage_comments` 权限的管理员，再查正安全整数格式且属于该聚餐的评论 ID，最后校验删除权限。身份或权限不足返回 403 `DINNER_COMMENT_FORBIDDEN`，无效 ID 或评论不存在返回 404 `DINNER_COMMENT_NOT_FOUND`。仅以管理员身份删除时写入 `delete-dinner-comment` 审计，记录作者 ID、聚餐 ID、评论 ID 及正文前 50 个码位。
- 启动时自动创建评论表。更新提案保留评论，提交两个空数组清空提案时级联删除提案下的评论。退出聚餐在同一事务中删除成员在该场的所有评论，并级联删除该成员的提案和提案下的评论。删除聚餐级联清理全部提案与评论。账号注销级联删除该账号发表的评论，以及其成员提案和提案下的评论。
- 仅发起人可通过 `PATCH /dinners/:id/schedule` 更改正式安排、`accept_proposals`、可见范围或联系方式。至少提交一个修改字段。`visibility: 'public'` 将私密活动公开并清空 key，公开活动重复提交该字段时可见范围无变化。传 `'private'` 返回 400。
- 创建和更新支持 `qq_group` 与 `qq_group_link`。群号去掉首尾空白后须为 5–12 位数字且首位非零。加群链接可粘贴裸链接、一键加群 HTML 或含链接的分享文字。输入最多 2000 个字符，优先取带引号的 `href`，否则提取首个 HTTPS 链接，解码其中的 `&amp;` 后原样保留，最多 500 个字符。仅接受 `qm.qq.com` 或 `qun.qq.com` 的 HTTPS 链接，禁止凭证、非默认端口和片段。合法路径为 `/cgi-bin/qm/qr`（`k` 为 8–64 位字母、数字、下划线或短横线）、`/q/<4–32 位字母数字>` 或 `/universal-share/share`。样例见 [QQ 群链接校验清单](../qqGroupLinkCases.json)。
- 更新 QQ 群字段时可传空字符串清空，保存后的加群链接必须配有群号。能访问活动详情的人即可看到 QQ 群联系方式。新建请求忽略 `contact_info`，旧活动的自由文本在群号为空时仍显示，发起人只能用 `contact_info: ''` 清空。
- `GET /dinners/:id/share` 和 `GET /dinners/:id/og-image` 的私密访问只认查询参数 `key`，登录状态不影响访问。私密响应发送 `Cache-Control: private, no-store`、`X-Robots-Tag: noindex, nofollow` 和 `Referrer-Policy: no-referrer`，分享页同时提供对应的 robots、referrer 元标签。`og:image` 和打开详情页的链接传递 key，前端地址格式为 `/#/dinners/:id?key=<key>`。公开活动继续使用原分享地址与缓存策略。JSON 详情保留 Markdown 原文，分享页正文和链接卡片描述将活动说明转为纯文本并进行 HTML 转义。
- `node tests/community/test_dinners.js` 覆盖旧库迁移、搜索、并发加入、提案及评论权限、评论限额、安排、私密访问、QQ 群校验、分享页和删除级联。`node tests/community/test_dinners_ui.js` 为聚餐浏览器集成，需 Playwright 与 Edge（支持 `PLAYWRIGHT_MODULE` / `PLAYWRIGHT_CHANNEL`）。

### 地点关联、纪念卡与相册

- 创建和安排可传 `place_id`。仅关联当前公开且名称与提交的 `place_name` 去首尾空白后相同的地点。安排时省略 `place_id` 且名称不变，保留原关联；改名时清空，显式传 `null` 也清空。`PATCH /dinners/:id/place` 允许发起人在开始后修改地点名称及关联，删除地点后 `place_id` 自动置空。
- 详情返回 `place_id`、`has_started`、`album_open`、`album_closes_at` 和 `album: { photo_count, preview, can_upload }`。`album_open` 和 `album_closes_at` 描述发起人以外成员的七天上传窗口，时间待定时关闭时间为 `null`。`can_upload` 按当前观看者的成员身份和时间规则计算。`preview` 为最近四张可见照片的 `{ id, url }`。时间确定后发起人可看 `memorial_card`，其他成员在开始后可看。私密活动只有成员的详情带 `album_key`，列表、分享页和 OG 图均省略。
- `PUT /dinners/:id/card` 由发起人提交 JSON，包含 `style`（`fade` 或 `frame`）、纯文本 `title` 和 `description`，以及可选的 `background_photo_ids`。标题最多 60 码位，说明折叠空白后最多 200 码位，空串使用活动原文。背景最多选本场相册中四张上传者未被封禁的照片，编号为不重复的正整数，按提交顺序保存。省略编号字段时保留选择，空数组清空选择。参数无效时返回 400 `DINNER_CARD_INVALID`。
- `memorial_card` 返回 `{ style, title, description, customized, background_photo_ids, backgrounds }`。未保存过的卡片为 `fade`、空标题和说明、`customized: false`。每次读取时跳过已删除照片和被封禁上传者的照片，剩余编号和背景按选择顺序返回。没有有效相册照时，依次使用公开关联地点 `exterior_images` 中最多四张本站托管门面照。无可用背景时 `backgrounds` 为空数组。
- 每项背景包含 `url` 和 `source`（`album` 或 `place`）。`GET /dinners/:id/card/background/:index` 需要登录，沿用纪念卡的成员与时间规则，按从零开始的序号返回宽度最多 1080 像素的 JPEG。地址包含随选定图片变化的 `v` 参数。无权限或序号越界返回 404。
- `GET /dinners/:id/album?key=` 返回 `{ dinner, can_view_dinner, is_organizer, can_upload, total, photos }`，按最新上传排序，响应为 `private, no-store`。`is_organizer` 表示观看者是否为发起人，删除照片返回的相册也包含此布尔值。公开相册对所有人开放。私密相册允许成员、`manage_comments` 管理员及持有 `share_key` 或 `album_key` 的访客，比较时兼容 QQ 追加参数；相册密钥不分大小写（有的扫码器会把链接转成小写）。聚餐开始前（含时间待定）只有发起人和 `manage_comments` 管理员能看到照片，其他人即使持有密钥，在可访问的详情和相册中也只会看到零张照片和空列表。仅凭相册密钥时 `can_view_dinner: false`，照片省略 `uploader`。相册密钥仅用于读相册。发起人可用 `POST /dinners/:id/album-key/reset` 重置私密相册密钥。公开后两种密钥都清空，旧二维码仍可进入公开相册。
- 相册、详情预览和地点封面过滤被封禁的上传者，以及观看者屏蔽的上传者。`POST /dinners/:id/photos` 每次上传一张 `image`，返回 201 和照片。发起人随时可上传，包括时间待定、开始前和开始七天后，其他成员仅可在开始后的七天内上传。所有上传者均受封禁和额度限制。单场每人最多 30 张、总计 300 张；每位住民每个北京自然日最多上传 60 张，删除不返还每日额度。先校验权限和额度，再写存储，入库事务中复查并在失败时删除刚写入的图片。照片支持 JPG、PNG、WebP，最大 10 MB。
- `DELETE /dinners/:id/photos/:photoId` 允许上传者、发起人及 `manage_comments` 管理员删除，关窗后仍可用，返回更新后的相册。管理员删他人的聚餐照片时记 `delete-dinner-photo`。删除聚餐级联删除卡片和照片行，并清理相册图片。注销账号会清理该账号上传的聚餐照片，发起人的聚餐及卡片保留。
- `npm run test:dinner-album` 覆盖启动迁移、相册密钥、发起人随时上传与其他成员的七天窗口、开始前照片和纪念卡背景的可见范围、地点列表与计数、图片类型、封禁、额度并发、删除审计和级联。地点视角的接口见 [地点下的聚餐](../../places/doc/README.md#地点下的聚餐)。

## 其他社区功能

exhibitions 提供公开的 `/exhibitions`（及 `/api/exhibitions`），返回 `{ exhibitions: [...] }`，按 `event_time` 升序、ID 升序排列，未填时间的旧活动排在末尾。保留 `/exhibitions/current` 返回排序首项。接口只返回已发布展会的展示信息（含选填的展会地点 `location_name`、`latitude`、`longitude`，GCJ-02），无展会时返回 `{ exhibition: null }`。发布、下架及审计由 adminExhibitions 管理。

routes：community（`/api/community`）、comments、dinners、notices；挂载前缀与别名见 index.js。services/communityPreferences 提供同意状态及同好向量匹配；feedbackDataset 为离线导出提供去标识处理与估计工具；feedbackRetention 固定 90 天保留策略的生效时间并清理到期行为（规则见 [评分服务接入](../../ratings/doc/ALGORITHM_SERVICE.md) 末尾）。

随机抽取 `POST /api/community/draw`：每次抽取的 `draw_id` 作为决策 ID 写入 MapDecision 快照（surface `random`、选中的地点、范围 `radiusKm` 只接受 0.5/1/3/5/10），同一 ID 重试返回同一结果，换参数重放或用别人的上一抽当 `parent_decision_id` 回 409；反馈事件必须与快照里的 surface 和选中地点一致才计入。

交互反馈 `POST /api/community/feedback`：地图上点开地点（kind `click`、surface `map`）时，前端附带当时的可见范围与缩放级别 `viewport`、标记模式 `map_mode`（`nearby` / `search` / `along` / `user`）和筛选快照 `map_filter`（前端 `placeFilterSnapshot`，规则与这里的 `mapClickFilter` 一致：标签、排除标签、人均、省 / 市 / 区，没有生效的条件为 null）。后端逐项校验后写入 MapInteractionContext；范围不合法时整条上下文不存，模式与筛选只在两者都合法时一起保存。隐私政策“同好、反馈与研究”一行已列出这些字段。离线导出 feedbackDataset 与研究包都带出这些字段，研究包规则见 [评分服务接入](../../ratings/doc/ALGORITHM_SERVICE.md) 的研究证据章节。聚餐和公告业务在各自路由内，住民评论的提交、读取和审核逻辑在 `services/residentComments.js`。依赖 accounts、preferences、discovery，以及 journeys/Store 的通用 SQL/错误工具。

```mermaid
flowchart TD
    Request[已认证社区请求] --> Consent[读取 MapConsent 与 version]
    Consent --> Mode{同好 / 行为反馈?}
    Mode -->|同好| Enabled{开启 discovery?}
    Enabled -->|否| Empty[返回 disabled 状态]
    Enabled -->|是| Profile[检查自身画像 ready]
    Profile --> People[取开启发现且未封禁的其他用户]
    People --> Compatible[同模型 / 维度 / 算法的正余弦相似度]
    Compatible --> Result[返回前 20 位、头像与自愿公开标签解释]
    Mode -->|反馈| Version[核对当前同意版本与请求幂等 ID]
    Version --> Log[保存展示或抽取快照]
    Log --> Event[核对候选与行为类型后记录事件]
    Export[离线反馈导出] --> Research[只纳入有效研究同意与符合条件记录]
    Research --> Dataset[使用导出密钥去标识]
```

| 当前实现 | 对照与取舍 |
| --- | --- |
| 现有用户向量 + 显式标签解释 | 不展示私有来源地点；共同标签不伪造为共同收藏 |
| MapConsent 版本随反馈校验 | 仅前端开关无法阻止旧页面继续写行为 |
| 搜索曝光记录 propensity=null | 观察日志不能当已知随机策略概率；离线评估必须区分 |

同好入口位于本人住民主页。`GET /api/community/neighbors` 只返回最相似的 20 位（`NEIGHBOR_LIMIT`），每位带最新的 `avatar_url` / `has_avatar`（与 `userAvatar.js` 规则相同），列表与星图一次显示全部、不分页，星图用头像代替圆点。iOS App 的同好是原生二级页，网页与 Android 是 `ProfileCommunityPage`，点按都进入对方主页。公开收藏从住民主页读取，与 `discovery` 独立。旧 `/api/community/collections` 仅供旧版客户端兼容。关闭收藏公开后，旧公开读取接口也不再返回内容。 [主页接口](../../accounts/doc/README.md)

### 住民搜索与已关注

以下两个接口需要登录，使用 `Cache-Control: no-store`。

- `GET /api/community/search?scope=name|region&q=…` 返回 `{ scope, q, results, truncated, limit }`。`q` 是规范化后的查询。每项包含 `id`、`username`、`avatar_url`、`has_avatar`、`city` 和当前查看者的 `following`。最多返回 20 项，有更多匹配时 `truncated` 为 `true`。应用 `search` 限流策略。
- 搜索仅列出开启同好发现的住民，无 `MapConsent` 行时按默认开启处理。排除本人、封禁住民和查看者屏蔽的目标。查看者关闭自己的同好发现后仍可搜索。
- 按名字用 `nameKey` 匹配，按完全相同、前缀、包含排序，同档按规范化名字、ID 升序。名字查询为 1–32 个 Unicode 码位。地区查询去掉末尾的「省、市、自治区、特别行政区、地区、盟、自治州、区、县」后须有 2–32 个码位，匹配最近定位的城市、省份，或 `PlaceRegion` 中匹配省份的城市。无城市的住民不参与地区搜索，地区结果按规范化名字、ID 升序。参数无效返回 400 `search_invalid`。
- `GET /api/community/following` 返回 `{ following, limit: 200 }`。每项包含 `id`、`username`、`avatar_url`、`has_avatar`、`city`（无定位城市时为 `null`）、`followed_at`（ISO 8601 UTC）。按关注时间倒序、ID 升序。列表排除封禁住民和本人屏蔽的目标。对方关闭同好发现或屏蔽我时，我仍可在列表中看到对方。
- 关注是关注者自己的私密书签。被关注者不会收到通知，接口不提供粉丝列表、关注数或反向关系。 [关注与屏蔽接口](../../accounts/doc/README.md#住民关注与屏蔽)

`npm run test:community` 覆盖收藏可见性、同好、关注与住民搜索、90 天保留与随机抽取决策链。`npm run test:community-follow` 可单独验证关注与搜索。住民评论由 `npm run test:comments`（`tests/community/test_place_comments.js`）覆盖。 [关注与搜索测试案例](TEST_CASES.md)

- COM-01：两人有兼容画像，关闭其中一人 discovery 后重查；预期其不出现在同好中，关闭方返回 disabled。核对数据库开关与响应，不只看 UI。
- COM-02：两人画像模型或算法版本不同；预期不计算混合语义的相似度；私有来源地点不进入解释字段。
- COM-03：持旧 consent_version 提交观察；预期不新增有效快照；同 ID 不同参数重试得到冲突，不能覆盖他人记录。
- COM-04（`test_favorite_collection.js`）存量账号迁移后可匿名读取公开收藏。关闭公开后，主页、完整清单、偏好举例及旧接口均不披露收藏。公开清单遵循屏蔽、封禁和地点审核状态。关闭发现后，公开收藏仍遵循原有可见性设置。
- COM-06（已有自动化，test_random_decision_chain）：同一 `draw_id` 重试、换范围重放、他人接续与分叉、非法范围；点开未被抽中的地点、surface 不符的反馈；地图点击带合法 / 越界 `viewport`、合法 / 非法 `map_mode` 与 `map_filter`。预期：重试结果不变，冲突 409、非法范围 400；不符的反馈不计入；只保存校验通过的上下文，模式与筛选成对出现。
- COM-05（部分自动化）：为评论、聚餐、公告补独立权限与边界矩阵，见 COM-T01；不把 test:community 的向量测试当作这三个路由的覆盖证明。已覆盖删除饭局（`test:auth-hardening`）：发起人可删且不记审计；别人删需要 `manage_comments`（未知的 admin_level 没有权限），删除记一条 `delete-dinner` 审计（目标为发起人，details 含饭局 id 与标题）。

待办 COM-T01 / COM-T02 见 [清单](../../../doc/HISTORY_AND_TODO.md)。
