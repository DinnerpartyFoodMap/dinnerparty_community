# 管理界面

AdminExhibitions 在后台底部提供展会联动设置，沿用公告发布权限。名称使用 TextInput，简介与信息使用带 Markdown 提示与预览的 TextArea（`markdown`）；图标复用 `/upload`。展会地点（选填）用场馆名加全屏地图选点（MapView 导出的 `FullScreenMapPicker`，`context="exhibition"`）：选中站内地点时顺带填入场馆名，也可以用图钉位置；有地点时地图上的展会面板才有“展会附近随机美食”。支持同时发布多个活动，通过活动选择框逐项编辑和下架，新增活动不会替换其他活动；活动时间使用 `datetime-local`（举办地本地时间，精确到分钟），用于首页排序。接口与浏览器回归分别在 `backend/tests/community/test_exhibitions.js` 和 `test_exhibition_ui.js`。公告与展会接口由 CDN 缓存（最多晚约一分钟），保存、下架后网页后台（AdminNotices / AdminExhibitions）与 iOS 原生后台（`nativeAdminController.js`）都调用 `platform/polling.js` 的 `announcePublicUpdate`，本页立即绕过缓存重读；其他住民的页面在下一次轮询（5 分钟）时更新。

AdminDashboard.jsx 提供管理入口，AdminUsers/GeneralUsers/Places/Comments/QQWhitelist/Notices 分业务页，BanModal/AuditModal 负责关联弹层。显示权限与当前用户联动，后端才是授权和事务权威；目录整理不新增权限。

AdminVenues（「展会场馆」，`manage_places`，三个等级都有）处理 denpawave 推来的场馆：在全屏选点器（`context="venue"`）里落点或忽略；城市定位、坐标与提交在 `venuePicking.js`，网页面板与 iOS 原生后台共用。规则见 [场馆模块](../../../../backend/modules/venues/doc/README.md)。

AdminQQBindings（「QQ 机器人绑定」，`manage_invites`，与 QQ 白名单同权限，2026-12-04）列出 QQ 官方机器人的 openid ↔ QQ 绑定：默认看待核对，可切到已绑定 / 自动绑定 / 全部、按 QQ 号查（自动绑定 = `?auto=1`：机器人对照同一条群消息自动绑上的，含自动通过的待核对申请，方式列显示「群消息对照」，2026-12-04）；待核对的可以通过或驳回（群里的管理员也能直接按核对卡上的按钮），已绑定的可以解绑。群里不能改绑，改绑只能在这里先解绑再让住民重新绑定。接口 `/admin/qq-bot/bindings*`，全部写审计；规则见 [QQ 机器人模块](../../../../backend/modules/qqbot/doc/README.md)。iOS 原生后台没有这一页，在网页后台处理。

AdminImageModeration（「图片违规检测」，`manage_places`，三个等级都有，2026-12-05）列出阿里云 OSS 违规检测回调进来的有风险图片（地点图片和头像），接口 `/admin/image-moderation*`，规则见 [图片存储模块](../../../../backend/modules/media/doc/README.md#违规检测与上传者)。分栏待处理 / 已移除 / 误报 / 全部，另可按风险等级和图片类型筛选；待处理按风险高到低排。缩略图由后端带凭证读取：高风险的点「点击查看」才请求，中低风险先模糊显示，看过可以「重新隐藏」。上传者分两种：确凿的（上传记录、当前头像、按请求日志匹配）显示「上传者」，能封禁的等级（YUYUKO、YOUMU，复用 AdminBanModal 和 `/admin/users/ban`）有「封禁上传者」；推断出来的（地点修改记录、修改申请、地点创建者）显示「相关住民（不确定是上传者）」，不给封禁按钮。移除前的确认文字按用到这张图的地点数和头像区分（`imageModerationModel.js` 的 `removeConfirmText`）；移除后原图没移走或 CDN 没刷新成功时显示原因、图片地址和「重试」（再调一次移除接口）。有待处理的图时，后台分区标题带数量，网页“更多”按钮、其中的管理后台入口和 iOS 原生抽屉的管理后台行带小红点（`/users/me` 的 `image_moderation_open_count`）。iOS 原生后台没有这一页。

三个等级都显示操作日志和地点审核入口；地点申请页（AdminPlaces）同时复核新增地点、修改申请、打卡补充内容和被 AI 初筛拦下的住民评论（`request_type = 'comment'`，通过即公开评论，驳回则只有作者能看到）；皮肤兑换码仅 YUYUKO 显示。YOUMU 的普通用户管理面板增加封禁/解封与状态，复用 AdminBanModal 和 `/admin/users/ban`、`/unban`，目标限普通用户。KOMACHI 仍只有普通用户删除操作，不显示封禁按钮。QQ 白名单、公告/展会和隐藏的评论面板沿用原有范围。

普通用户面板提交删除/封禁/解封期间暂停所有行操作和刷新，避免共享列表请求编号使另一个成功响应失效；关闭封禁弹层不取消已提交请求。浏览器用例通过延迟响应验证等待期间的禁用状态与最终封禁结果。

`backend/tests/admin/test_admin_permissions_ui.js` 搭配 `frontend/tests/integration/admin-harness.jsx`，使用真实管理组件、路由与临时数据库，覆盖角色入口、日志弹层、兑换码隐藏、YOUMU 桌面封禁/窄屏解封及重载状态、取消封禁、目标升为管理员后后端拒绝及重试、KOMACHI 没有封禁控件；其余操作的取消/错误/旧响应场景仍待补齐。

```mermaid
flowchart LR
    User[当前用户与 token] --> Dashboard[按角色显示管理入口]
    Dashboard --> Page[选择管理业务页]
    Page --> Load[加载列表 / 筛选 / 选择目标]
    Load --> Confirm[编辑或确认操作]
    Confirm --> API[请求后端管理接口]
    API --> Result{成功?}
    Result -->|是| Refresh[更新列表与审计展示]
    Result -->|否| Error[保留上下文并提示错误]
```

现有分页面方式优于一个管理大组件；通用表格在 components/data。列表页面仍存在重复网络与错误处理，可在覆盖充分后抽取。案例：ADM-F01 角色入口已有上述浏览器覆盖；ADM-F02/03 已覆盖封禁后端拒绝、重试与取消，其余操作仍待自动化；ADM-F04 已覆盖提交期间关闭弹层与阻止并发刷新，切账号和其他旧响应场景仍待自动化。i18n 仅检查文案，不算这些行为覆盖，见 ADM-F01 的 [清单](../../../doc/HISTORY_AND_TODO.md)。

## iOS 原生管理后台（2026-10-30）

iOS App 的管理后台由 SwiftUI 呈现（[NativeAdminPlugin.swift](../../../ios/App/App/NativeAdminPlugin.swift)），共用声明式页面引擎 `NativePageEngine.swift`。网页按管理员等级构建 dashboard 与各面板页面模型，原生只渲染 rows / form / calendar / images 并回传动作、筛选与表单值；账号请求、权限与校验仍在网页（[nativeAdminController.js](../nativeAdminController.js)、[nativeAdmin.js](../../platform/nativeAdmin.js)）。事件与日记共用 [nativePageEvents.js](../../platform/nativePageEvents.js)：按到达顺序处理，页面加载失败或加载途中返回，上一页的按钮仍可用，迟到的页面不会再推出来（2026-12-15）。

覆盖面板：用户、普通用户、地点申请（含 AI 初筛原因与图片；住民评论被初筛拦下的“评论复核”按地点、作者、评论内容逐项列出）、展会场馆、口味分类、QQ 白名单、公告、展会（含图标上传）、住民反馈、操作日志。展会场馆的选点：原生页面引擎没有地图，「在地图上定位」先关闭原生后台，网页打开全屏选点（`NativeAdminHost.jsx`），存好后带着结果重新打开并直接进入场馆页（`NativeAdmin.open` 的 `page`），做法同地点表单的「在地图上修改位置」；旧安装包的原生插件不认 `page`，会停在后台首页。皮肤兑换码不在 iOS 后台出现（App 内不提兑换码），在网页后台生成。后台是从右侧推入的整页（铺满屏幕，左边缘侧滑关闭）。带搜索的页面（如用户）搜索框是列表第一行，不用系统 `.searchable`：iOS 26 把它放进底部工具栏，侧滑返回到一半取消后不再出现。首页顶部是与住民主页相同的个人信息框；各页的刷新在导航栏右侧；用户与地点申请的详情按字段分开；口味分类在列表里直接勾选并实时保存；白名单与公告的输入框直接在页面里，白名单记录左滑删除；当前生效公告用网页 `Notice` 组件渲染的 HTML 显示。原生不可用或请求失败时回退网页 `AdminDashboard`。桥接测试纳入 `test:native-panels`；场馆选点的网页一侧另有浏览器回归 `backend/tests/venues/test_venues_native_admin_ui.js`（原生插件与选点地图用替身）；真机验收见 [原生文档](../../../native/doc/README.md)。

## 标签管理（2026-11-30）

AdminTags（「标签管理」，后端独立权限 `manage_tags`，三个等级都有，2026-12-06 起小町也能用）对应后端 `/admin/tags*`。五个分栏：待审（住民填的新词，地点照常发布、新词先不显示）、公开标签、只作搜索词、已并入、屏蔽；网页另有「按词查店」，按词列出挂着这个搜索词的店，逐家删除（删掉的词后台不会再加回来），也可以按地点 ID 手加搜索词。每个决定先调预览接口，确认框写明会改几家店的标签、几家的口味轴、几家要重新生成搜索档案、几家因标签超长改存搜索词，确认后才执行；待审转公开必须带口味轴（不勾就是“不属于六类”）。并入只能选公开标签，默认把原词留作搜索词。系统标签（避雷、待探索、连锁店）不能改。分栏、能做的决定、副标题和预览文字在 `adminTagsModel.js`，网页与 iOS 原生后台共用；原生后台的决定先推入一页确认（写明预览结果），并入用表单填目标名，口味轴在列表里勾选（待审的词只记下来，公开标签与搜索词立即生效并回报影响），「按词查店」与新增标签只在网页。口味分类页顶部（网页与原生）显示未知店的原因分布与模型分类上次成功 / 失败（`tasteAxesStatus.js`），余额不足这类失败能直接看到。测试：`test:place-filter`（`test-tag-search.mjs` 的管理页逻辑）、`test:native-panels`（分区权限）。
