# QQ Bot

## 官方机器人与 NapCat

`official/index.js` 随后端启动 QQ 官方 API v2。网关断线时，网站继续服务，新群内验证请求返回 503。官方机器人只认 `/` 开头的指令，`!`、`！` 留给并存的 NapCat；@ 官方机器人却用 `!` 时回一句提示（`COPY.slashOnly`）。适配去除 @ 标记，并按官方消息 ID 去重。共用的回复文案里写的 `!店名`、`!提交` 等，在官方发送层（`official/messages.js` 的 `slash`）统一换成 `/`；帮助是单独的 `OFFICIAL_HELP`。命令和推送沿用数字群号。未映射的群只记录到 `QQBotSeenGroup`，供管理员配置映射。

住民可发 `/绑定 <网站绑定码>` 即时绑定，或发 `/绑定 <QQ号>` 申请核对。群主或管理员点核对卡按钮，或用 `/通过 <编号>` / `/驳回 <编号>`。按钮依据 30 天内群角色或绑定住民的 `manage_invites`，文字命令使用当前事件角色或站内权限。申请不能自审，已验证绑定须通过后台撤销才能重绑。`QQBotBinding` 是身份事实源，注册、绑定、撤销和后台改 QQ 时同步 `User.qq_openid`。详见 [账号接口](../../accounts/doc/README.md#群内-qq-验证与绑定)。

带码的消息（`/验证`、`/找回密码`、`/绑定 <网站绑定码>`）在回复之后由机器人撤回（`DELETE /v2/groups/{group_openid}/messages/{id}`，机器人须是群管理员，只能撤回 2 分钟内的消息；失败记 `qqbot.official.recall_failed`）。`/绑定 <QQ号>` 不撤回：管理员要点这条消息的头像核对 QQ 号。因此还没绑定的人发 `/验证` 时不再直接生成核对申请，只回复先发 `/绑定 你的QQ号`，挑战保持等待，绑定通过后再发同一条指令。

官方的 `/随机` 是一条 markdown（`randomPickMessage`）：店名、人均与分类、完整描述（纯文本）、地址、距离、一张图（`/p/<id>/card-<key>.jpg`；店铺没有照片或照片不在本站存储时不放图，不用网站图标；`/查询` 的卡片同样如此）、可点的「在饭联地图查看」和「换一家：/随机」；markdown 失败时退回原来的文字。NapCat 的 `!随机` 仍是文字加图文卡片两条。

官方位置卡按名称和地址中的城市查询高德第一条 POI，使用与地图相同的 SQLite 搜索预算。群内可以 @ 机器人或引用草稿消息发送「城市 店名」，更正坐标前可重发位置卡。`/定位` 同样支持文字搜索。NapCat 原生位置卡直接使用消息中的坐标。

`QQ_BOT_PUSH_TRANSPORT` 同时选择新地点、公开日记和吃饭提醒的发送通道。官方新地点在整点和半点按群发送 Markdown，每条最多 10 家，同批记录共享发送结果。公开日记用 Markdown 发送标题、摘录和链接，设置公网 HTTPS `QQ_BOT_PUBLIC_API_URL` 后才附最多三张 WebP 公开图。QQ Markdown 对 WebP 的显示尚未实测。发送结果未知的官方任务留给管理员处理。NapCat 继续处理旧版验证码私信和群成员白名单同步。配置模板见 [环境变量示例](../../../.env.example)，现场上线步骤保存在本地 `docs/qq-bot-operations.md`。

## 公开日记推送

`diaryNotifications.js` 在首次公开事务中按公开 ID 和群写入 `QQBotDiaryNotification`。目标沿用 `QQ_BOT_NOTIFY_GROUP_IDS`，稳定链接要求 `QQ_BOT_PUBLIC_WEB_URL` 或 `FRONTEND_BASE_URL` 指向公网 HTTPS。NapCat 每篇发一条独立图文转发，正文分段并使用公开站点摘录，附前六张可用公开图与完整日记链接。关联已有地点的日记也会推送。首次公开触发入队，撤回跳过待发任务。如果 QQ 未确认发送结果，保留 `unknown` 供核对。

`runtime/index.js` 导出 startQQBot/getQQBotStatus，由后端入口启动。runtime 内按协议与交互职责拆分：onebotClient 传输；config 配置；messageParser / qqIdentity 解析；commands 分派；commandInterpreter AI 解释；placeConversation 草稿；memberSync 白名单；notificationWorker 新地点推送（每半小时把这半小时新增的地点打成一条合并转发 `send_group_forward_msg`，每个地点一个节点，国内地点带「地区：省市」，取自 places 的 PlaceRegion，推送前用 `ensurePlaceRegions` 补查刚加的地点）；mealReminder 每天早午晚三次吃饭提醒（`QQ_BOT_MEAL_REMINDER_TIMES`，北京时间，文案在 mealReminderCopy.js 按天轮换，表 QQBotMealReminder 保证每群每顿只发一次）；directMessage 私信；randomPick 推荐；randomCenter 每群随机中心（`!随机中心`，表 QQBotGroupRandomCenter，群主 / 管理员或网站管理员设置；有群中心时该群的 !随机 一律以它为中心）；placeCard / tuwenArk 卡片。services/qqBotSchema.js 负责表结构。

```mermaid
flowchart TD
    Start[startQQBot] --> Enabled{配置开启且有效?}
    Enabled -->|否| Disabled[返回停用状态 网站继续]
    Enabled -->|是| Connect[连接 NapCat OneBot WS]
    Connect --> Identity[核对 token 与登录账号 self_id]
    Identity --> Message[接收允许范围消息]
    Message --> Exact{本地可识别命令?}
    Exact -->|是| Command[命令分派]
    Exact -->|否且启用 AI| Interpret[模型仅输出既有命令和受限字段]
    Interpret --> Validate[重新校验字段与权限]
    Validate --> Command
    Command --> Draft[增改地点草稿 / 搜索 / 随机 / 取消]
    Draft --> Submit[确认提交 → 共用地点事务]
    Submit --> Idempotent[Submission 防重复 + 持久通知]
    Command --> Card[共享地点卡片内容]
    Card --> Packet[尝试图文卡片发包]
    Packet -->|失败| Link[降级本站分享链接]
    Notice[通知 worker] --> Pending[整点 / 半点读取上个半小时的待发送记录]
    Pending --> Send[每群一条合并转发 并记录成功 / 重试状态]
    Meal[吃饭提醒] --> MealDue[到点 20 分钟内 每群每顿认领一行]
    MealDue --> MealSend[发送文案 记录状态]
    Member[群成员同步] --> Whitelist[按 dry-run/on 只增白名单]
```

| 选择 | 当前实现 | 对照与限制 |
| --- | --- | --- |
| 业务复用 | 调用 places / discovery / accounts | 另写一份添加、随机、验证码规则容易漂移 |
| 解释 | 精确命令优先，模型只做受限解释 | 把模型当任意操作执行器会越过既有校验 |
| 通知 | 数据库记录 + 重试 worker，每半小时一条合并转发 | 仅内存队列会在重启后丢失；不能宣称已验证跨进程恰好一次投递；结果未知的转发按发送时间在群历史里找本 Bot 的转发核对 |
| 吃饭提醒 | 先认领 QQBotMealReminder 行再发送 | 只按内存记已发会在重启后重复；离线错过就跳过，不补发过时的提醒 |
| 卡片 | 图文发包，失败降级 URL | 私有兼容点受平台影响，自动化只能验证替身与编码，需真实平台人工验收 |

数据：QQBotDraft、QQBotSubmission、QQBotNotification、QQBotMealReminder 等；白名单与验证码业务属于 accounts。案例见 [TEST_CASES.md](TEST_CASES.md)。历史 `ce52848`、`13576c8`、`abbfb99`；待办 BOT-01 见 [清单](../../../doc/HISTORY_AND_TODO.md)。
