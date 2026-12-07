# 管理与审计

adminExhibitions 提供 `/admin/exhibitions` 的 GET 列表、POST 新增，`/:id` 的 PUT 编辑与 DELETE 下架，另有 `/api/admin/exhibitions` 别名，沿用 `manage_announcements` 权限。旧 `/current` 查询与 DELETE 仅作用于排序首项。展会地点选填：`latitude`、`longitude` 要么都留空，要么都是有效坐标（0,0 视为未选），`location_name` 最多 80 字。事务同时更新 SiteExhibition 与审计日志；迁移移除单活动唯一索引，保留原有记录。`event_time` 格式为 `YYYY-MM-DDTHH:mm`，按举办地本地时间保存，拒绝不存在的日期；兼容旧客户端缺省时间。

入口 routes 下 adminUsers、adminGeneralUsers、adminComments、adminAudit、adminQQWhitelist、adminQQBot、adminNotices、adminSkinCodes、adminFeedback；index.js 统一在 `/admin/*` 前挂 requireAuth，部分公告保留 `/api/admin/notices` 别名。middleware/adminAuth 是按权限名检查的工厂，services/adminPermissions 是唯一角色映射，adminAudit 写审计。

`stores/adminAuditStore.js` 维护 `AdminAudit` 的写入 SQL。`recordAdminAction(tx, ...)` 用调用方传入的事务写管理记录，反馈和场馆的业务改动与记录一起提交或回滚。IP 和请求 ID 优先取显式传值，再取当前请求日志上下文。旧入口 `insertAdminAction(...)` 使用根 client，只给还在用 `db._raw.transaction` 的模块。

```mermaid
flowchart TD
    Request[管理请求] --> Auth[accounts.requireAuth]
    Auth --> Role{存在 admin_level?}
    Role -->|否| Deny[401 或 403]
    Role -->|是| Permission[requireAdmin 检查操作权限]
    Permission --> Allow{角色允许?}
    Allow -->|否| Forbidden[403 无此操作权限]
    Allow -->|是| Validate[校验目标用户 / 内容 / 状态]
    Validate --> Service[修改用户 / 审核内容 / 管理 Bot]
    Service --> Audit[按现有路径记录审计]
    Audit --> Response[返回结果]
```

| 角色 | 权限范围（以 adminPermissions.js 为准） |
| --- | --- |
| YUYUKO | 全量用户管理、封禁解封、日志、地点、标签与搜索词、QQ 白名单/Bot、皮肤兑换码、评论、公告/展会、住民反馈 |
| YOUMU | 普通用户查看/删除/封禁解封、日志、地点、标签与搜索词、QQ 白名单/Bot、评论、公告/展会、住民反馈；不能管理皮肤兑换码或管理员等级 |
| KOMACHI | 普通用户查看/删除、日志、地点、标签与搜索词、评论、住民反馈；不能封禁解封或管理皮肤兑换码 |

采用集中权限表 + 中间件，便于核对不同入口；对照每个路由散写角色判断，前者能减少漂移。审计目前不是所有管理行为统一装饰器，不能据此推断所有操作均与日志原子提交。`manage_invites` 是旧权限名，注册现为 QQ 验证码流程，不新增注册邀请码路由；它现在管理 QQ 白名单和 Bot。皮肤兑换码独立用 `manage_skin_codes`，仅 YUYUKO（adminSkinCodes 挂载 `/admin/skin-codes`，沿用 InviteCode 表，见 [皮肤模块](../../skins/doc/README.md)）。

`manage_users`（仅 YUYUKO）的“用户管理”页还可以改绑 QQ 号（`POST /admin/users/set-qq`，`{ userId, qq }`，空字符串表示解绑；格式与白名单相同为 5–15 位数字，同一 QQ 只能绑定一个账号，返回 409 `QQ_IN_USE`，不要求在白名单中，审计 `set-qq`，值未变化时不写审计），测试入口 `npm run test:admin-qq`。

`manage_feedback` 控制 `/admin/feedback`（反馈列表、截图、标记处理、删除），三个等级都有，见 [反馈模块](../../feedback/doc/README.md)。`view_audit` 独立控制日志读取，三个等级都有；`manage_bans` 控制 `/admin/users/ban`、`/unban`，YUYUKO、YOUMU 有。YOUMU 的目标只能是普通用户，检查与写入同处事务；YUYUKO 保留原有目标规则。`manage_places` 同时控制地点申请审核和他人地点编辑/删除。角色通过每次鉴权读取数据库，调整后下一次请求立即生效，无需迁移数据库。

## OSS 图片违规审核

`/admin/image-moderation` 需要登录和 `manage_places`，三个管理员等级均可处理。`GET /` 支持状态、图片类型、风险和分页筛选，各状态计数覆盖全部标记。`/users/me` 为上述管理员返回 `user.image_moderation_open_count`。

`GET /:id/image` 返回私有缩略图。`POST /:id/dismiss` 和 `POST /:id/reopen` 在待处理和已驳回之间切换。已驳回图片再次检出更高风险时自动回到待处理。`POST /:id/remove` 清理地点、待审提案和当前头像引用，写 `moderation_remove` 地点修订和 `remove-flagged-image` 审计。OSS 移动或 ESA 刷新未完成时，可用同一接口重试。菜单搜索词表没有逐词的来源图片，移除事务保留这些记录。配置与测试见 [图片模块](../../media/doc/README.md#违规检测与上传者)。

## 标签与搜索词管理

三个等级都有 `manage_tags`（2026-12-06 起小町也有），普通住民访问返回 403。`GET /admin/tags` 支持状态、关键词和分页，返回各状态总数、标签店数与样本，待审词另含提交者。待审分栏按提交数降序，同数按名称排序。`POST /admin/tags` 新建公开标签，`PUT /admin/tags/:id` 修改口味轴、常用标志或顺序。

`POST /admin/tags/:id/preview` 和 `/decision` 共用同一套事务逻辑。预览会回滚业务改动，两者返回变动店数、有效搜索词店数、超限数、口味轴变化数和公开地点档案重抽数。合并目标须公开，已有别名跟随新目标拍平。系统标签保持公开，有别名的目标转为搜索或屏蔽时返回 `has_aliases`。批准待审标签需要提交口味轴，空数组有效。决策保留地点修改人和修改时间，提交后刷新本地列表、别名及地图快照并唤醒档案、向量重试与口味分类 worker。

`GET /admin/search-terms` 按词反查地点，`GET /admin/places/:id/search-terms` 包括所有来源和已删除记录。对后一条路由 POST 手加或恢复管理员词，`DELETE /admin/places/:id/search-terms/:term` 软删除。审计记录标签和搜索词的变更。

文字测试案例：

- ADM-01（部分已有）：`node tests/admin/test_admin_permissions.js` 覆盖游客、普通用户和三个管理员等级的列表权限、地点审核/编辑/删除、兑换码拒绝及封禁解封；仍非所有管理操作的完整矩阵。
- ADM-02（已有自动化）：同一测试检查普通用户删除接口拒绝管理员目标、YOUMU 不能封禁/解封管理员或修改管理员等级，封禁审计失败时业务回滚。
- ADM-03（部分已有）：审核修改申请遇到写入失败；申请状态和地点同时回滚。入口 `npm run test:transactions`；其他管理操作的审计原子性需单独补测。
- ADM-04（部分已有）：Bot 管理路由权限与配置不可用场景，入口 `npm run test:qq-bot`；不是完整角色矩阵。

待办 ADM-T01 见 [清单](../../../doc/HISTORY_AND_TODO.md)。
