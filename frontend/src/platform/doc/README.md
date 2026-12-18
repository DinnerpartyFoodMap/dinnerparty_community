# 平台能力与原生协议

业务通过本目录访问配置、导航/返回、凭证、定位、媒体、分享、生命周期、本机草稿和原生桥接；index.js 是能力导出入口，允许现有消费者直接导入单项文件。nativeMapChrome/nativeSettings 是 JS 会话，Swift 实现在 ios 工程；Android 定位走应用内高德插件 AMapLocation（android/app/.../AMapLocationPlugin.java，高德失败时插件改用系统定位），iOS 用 @capacitor/geolocation；nativeShell 负责启动与深链。

定位授权（2026-11-17，vivo 隐私检测驳回后）：`getCurrentLocation({ prompt: false })` 在 App 中只用已授予的权限，没有权限直接报 `PERMISSION_DENIED`、不弹系统授权，地图在 Android 启动时的自动定位用它（进入应用不申请权限、拒绝后重启不再弹窗）；默认 `prompt: true` 留给用户点击触发的定位。Android 弹系统授权期间，`onLocationPermissionPrompt` 通知 true / false，`app/components/LocationPermissionNotice.jsx` 在顶部显示位置权限用途（系统弹窗本身不说明目的）；iOS 系统弹窗已显示 Info.plist 的用途文字，不发通知。

持续定位与手机朝向（2026-11-30，地图定位开关）：`trackLocation({ prompt, signal, onFix, onError })` 在开关打开时持续回调位置，直到 signal 取消或致命错误（拒绝授权、系统定位关闭、首个设备位置期限内没到；之后 onError 不再回调）。网页的粗略单次定位、高精度 watchPosition 与几秒后的高德 IP 兜底在同一条生命周期里（IP 位置 `source: "ip"` 不算设备位置，期限到了仍报错）；iOS 用插件的 watchPosition；Android 用 AMapLocation 插件的 `startWatch` / `stopWatch` 与事件 `locationUpdate` / `locationError`（高德连续失败两次起同时用系统定位，高德降到 30 秒试一次，成功后切回；Activity 进入后台时插件自己暂停，回前台时权限已收回则发 `locationError` 并停止）。`acceptTrackingFix` 过滤位置：离上一个不到 2 米且精度没好 20% 丢掉；精度差 3 倍以上且误差圈重叠的 30 秒内丢掉，离得比新精度还远就用（隧道、高架）。`compass.js` 读手机朝向：网页用 `deviceorientationabsolute`（Android Chrome）或带 `webkitCompassHeading` 的 `deviceorientation`（iOS Safari，`requestCompassPermission` 必须在点按的同步调用栈里调用），只有相对方向时不回调；Android App 用插件的旋转矢量传感器（`startHeading` / `stopHeading`，事件 `heading`，已按屏幕旋转与磁偏角换成真北，竖着拿也稳定）；iOS App 的原生底图自己读系统指南针（`NativeMapController`），这里不提供。角度都已按屏幕旋转换算，变化不到 1°（Android 2°）不回调。

取一个此刻的位置（`getFreshLocation`，打卡与到访推断用；2026-12-11 改）：需要精确权限，只有大致位置时报 `PRECISE_DENIED`。`maxAccuracy` 以外的位置不用，等待期内收到过位置但都不够准时报 `INACCURATE`（`error.accuracy` 为最好的一次，不知道时为 null；`error.required` 为要求），中间来的暂时错误不覆盖它；只有时间不对的位置仍报原来的错误。位置最多 `maxAge` 毫秒前，比手机时钟晚 3 秒以内也算新鲜，交出时 `timestamp` 压到当前时间。安卓传了 `maxAccuracy` 时调用插件的 `getCurrentPosition({ timeout, maxAccuracy, maxAge })`：插件为这次请求单开高德连续定位（每秒、不用缓存，高德失败起同时用系统连续定位），返回第一个够准的位置，时间记为收到的时刻，到期报 `INACCURATE`（data.accuracy）或高德的失败原因，与地图的 `startWatch` 互不影响；JS 截止时间比 timeout 多 2 秒，免得抢先报超时。不传 `maxAccuracy`（到访推断）仍是一次单次定位。iOS 用插件 watchPosition，网页用 watchPosition 且按浏览器错误码归类（`fromPositionError`），授权弹窗答复之后才开始计时。

`cacheStore.js`（2026-11-15）是可随时丢弃的 IndexedDB 缓存（库 `yuyuko-cache`），存地图标记快照（下次启动先画出来再后台刷新）和额外小伙伴的资源包（见[小伙伴](../../companion/doc/README.md#额外角色)）；读写失败一律当作没有缓存，不退回 localStorage，与草稿（`localDraftStore.js`）分开。`polling.js` 管公共数据（公告、展会）的低频轮询：每 5 分钟一次、页面在后台时跳过，回到前台或窗口获得焦点时距上次超过 1 分钟补一次；管理员改了公告或展会后调用 `announcePublicUpdate('notice' | 'exhibition')`，本页立即用 `freshUrl`（一次性 `fresh` 参数）绕过 CDN 和浏览器缓存重读。这些接口的缓存规则见 backend [CDN 缓存](../../../../backend/doc/CDN_CACHE.md)。

`networkErrors.js`（2026-12-15）：`main.jsx` 在任何请求之前调用 `installNetworkErrorCopy({ origins })`，包一层全局 fetch。发往本站接口（后端、高德代理、资源地址，只比 origin）的请求以 TypeError 失败时（断网、连不上服务器、证书或跨域失败），改抛同类型的 `TypeError(common:error.network)`，原始错误在 `cause`，`isNetworkError()` 可判断；登录的 `authSession` 遇到它不再加「网络错误：」前缀。第三方地址（高德 SDK、底图、小伙伴资源）、本地文件（capacitor://、blob:、data:）、主动取消或超时、HTTP 状态码错误都原样返回；读响应体途中断开仍是引擎原文。当前没有 Service Worker、没有启用 CapacitorHttp，以后加上要另行处理。测试 `tests/unit/platform/test-network-errors.mjs`（`test:platform`）。

`privacyConsent.js` 保存本机隐私选择与政策版本。缺失、损坏、旧版本记录均需重新确认；存储异常时保留本次选择。`main.jsx` 在同意前不导入业务 App、不初始化原生容器、不加载字体 CDN；`amapLoader.js` 拒绝未同意时的加载请求，包括已有 `window.AMap` 的情况。拒绝界面可独立阅读政策并重新选择。验证入口为 `npm run test:privacy`，它不访问真实高德或用户账号。

```mermaid
flowchart TD
    Call[业务调用能力] --> Env[读取平台与运行配置]
    Env --> Kind{Web / 原生可用能力?}
    Kind -->|Web| Browser[浏览器实现 / 受控不可用提示]
    Kind -->|原生| Plugin[Capacitor 或自定义 plugin]
    Plugin --> Sanitize[动作 / 字段 / URL / 请求 ID 白名单]
    Sanitize --> Request[发送带会话和请求关联的状态]
    Request --> Event[原生事件回调]
    Event --> Valid{会话有效且请求仍匹配?}
    Valid -->|否| Drop[忽略迟到或不受支持结果]
    Valid -->|是| Business[Web 执行账号或业务请求并回送结果]
    Missing[协议或 plugin 不可用] --> Fallback[使用现有网页降级路径]
    Lifecycle[前后台 / 返回 / 深链] --> Dispatch[统一优先级与订阅清理]
```

| 当前方案 | 对照与边界 |
| --- | --- |
| 平台差异收口 | 各业务自行判断 UA 会扩散不一致；当前仍保留认证特有 XHR 兼容路径 |
| JS 执行业务，原生请求动作 | 不把凭证和任意 URL 操作权交给原生面板输出；字段清洗与会话 ID 都需保留 |
| WGS84/GCJ-02 单点转换 | 坐标转换不是按“是否中国境内”的粗矩形猜测，沿用 chinaRegion 与对应测试 |
| 缺能力降级 | 能力不可用不等于业务数据无效；不要改为静默成功 |

聚合点的原生显示使用独立的 `nativeClusterMarkers.js` / WebKit `foodMapClusters` 带回复通道（协议 v2），不改变工具栏协议。独立本机偏好 `clusterGlass` 默认关闭。`open` 获取原生会话，`frame` 发送显示字段、每个图形的局部可见矩形和递增帧序号，`close` 确认清除；一次一帧，后续积压合并为最新状态。首次回执后隐藏 PNG，已确认图形在裁切、暂时空帧和切页时持续保留材质所有权；桥接等待覆盖 800ms 显示租期，短暂忙碌不直接切换材质。超时后到达的握手结果仍负责关闭原生会话。清除失败时等待原生租期结束，再恢复 PNG；原生拒绝过期发送时间和旧会话，后台与网页重载清空显示。v1 旧壳使用 PNG，避免忽略可见片段后覆盖网页前景。对应测试纳入 `test:map`。

已有 test:platform / test:native-chrome（含设置）/ test:native-panels，真机另看 [原生文档](../../../native/doc/README.md)。案例见 [TEST_CASES.md](TEST_CASES.md)，待办 PLT-01 / PLT-02 见 [清单](../../../doc/HISTORY_AND_TODO.md)。

## iOS 原生底图与 iOS 18 起原生控件（2026-11-17）

- `nativeMap.js` 是原生底图（MapKit，`NativeMapPlugin.swift` 协议 v1）的会话：`canUseNativeMap()`（iOS App 且插件可用）、`NativeMapSession`（握手、按发出顺序串行调用、可单独放宽超时的调用（校准搜索 15 秒）、按会话过滤事件 `camera` / `tap` / `markerTap` / `clusterTap`、结束时 dispose）与清洗函数（节点快照按列编码、转场计划只保留两份快照都有的 key、校准地标、覆盖物与折线、触摸矩形、CSS 颜色转 `#RRGGBB(AA)`），上限与 Swift 相同。`coordTransform.js` 新增不看范围的 `wgs84ToGcj02Raw` 与迭代反算 `gcj02ToWgs84Raw`，供底图坐标校准换算。地图侧的替身与标记层见 [地图文档](../../map/doc/README.md)。
- `nativeMapPicker.js`（2026-11-29）是原生地图选点页（`NativeMapPickerPlugin.swift` 协议 v1）的会话：`canUseNativeMapPicker()`（iOS App 且 `NativeMapPicker`、`NativeMap` 都在）、`NativeMapPickerSession`（BUSY 时重试；`open` 等原生 `ready` 后才返回，页面收起时 `onClosed` 只调用一次；`close` 等原生收起）与清洗函数（页面状态、事件、文案，上限与 Swift 相同）。选点页里的地图是 NativeMap 的 hosted 会话：`NativeMapSession` 接受 `host: 'picker'` 与选点页给的 `sessionId`，attach 时带上，原生按 sessionId 分流，不碰 WebView 透明度、触摸路由与主地图。控制器见 [地图文档](../../map/doc/README.md)。
- 原生侧：`FoodMapBridgeViewController` 用 `FoodMapWebView`（WKWebView 子类）创建 WebView，把 MKMapView 放在它下面；网页接管后 WebView 变透明，`hitTest` 按网页上报的触摸区域把地图画布上的触摸交给底图。WebView 重载时插件收起底图、恢复不透明。左边缘侧滑手势挂在容器上，地图区域的触摸也能识别。
- `nativeMapChrome.js` 协议 v17：iOS 18 起都由原生控件接管，capabilities 不再上报 `supportsGlass`；`useMapChrome` 把住民的「原生玻璃按钮」偏好作为 `glass` 随状态下发，原生在 iOS 26 且为真时画 Liquid Glass，否则用不透明材质。偏好不再决定是否接管。
- 协议 v19（2026-11-20）：面板白名单加 `rating` / `checkIn`（店卡的评价与打卡）；分组样式加 `stat` / `note` / `bars` / `grid` / `photos` / `input`（`input` 带 `field`，原生输入经 sheet 事件 `type: 'input'` 回传 `rowId` 与 `text`，截断到 `NATIVE_SHEET_INPUT_LIMIT`），行加 `value`（0–1）与 `selected`，语气加 `success`，面板 `locked` 时原生不关闭。快照由 `places/ratingChromeSheet.js`、`places/checkInChromeSheet.js` 生成。
- 仍是 v19（2026-12-15）：语气加 `info`（原生 `FM.info` / `FM.infoText`，旧版原生不认时按无语气画灰底）；`note` 提示块的行标题上限放宽到 200 字（其余行仍是 60，网页 `NOTE_TITLE_LIMIT` 与 Swift `parseRows(titleLimit:)` 相同），用来放功能的首次说明（`places/filterChromeSheet.js` 的 `intro`）。
- iPad 布局（窗口至少 600pt）的布局事件带 `tablet: { side }` 和 `floating` 槽位，即右上角按钮组的外框（仍是 v19，iPhone 和旧版原生不带）。按钮组因搜索或网页浮层收起时占位照常回传，`readTabletLayout` 据此给出 `floating`，展会入口、公告和图钉避让都用它。iPad 上 `readTourLayout` 的 `chrome` 只算工具栏、更多功能和目标按钮。
- 布局事件带 `drawer: { open, dragging, height }`（2026-11-20，仍是 v18，旧版原生不带时当作收起）：`open` 表示更多功能已展开，`dragging` 表示手指正在拖工具栏，`height` 是展开后工具栏上沿升高的 CSS 像素。开始拖动、展开或收起时，原生在下一轮主循环立即回传，不走 60ms 防抖；松手时的拖动结束和展开合并成一次发送。`readDrawerLayout` 负责清洗，`useMapChrome` 把结果作为 `drawerMotion` 交给底栏小伙伴起飞（见 [小伙伴](../../companion/doc/README.md#底栏状态)）。`readFloatingRect` 从布局的 slot 里取右侧浮动按钮组（列表 / 筛选 / 定位）的外框，`useMapChrome` 作为 `floatingRect` 交给底栏小伙伴攀爬；更多功能展开或拖动时按钮随抽屉上移，这时不更新。

## iOS 返回手势热区（2026-11-05）

`nativeShell.js` 通过 `foodMapEdgeBack` 上报 `{ enabled, interactive: true, region: 'map' | 'content' }`。裸地图的左边缘始终用来拖动地图。地图选点器（聚餐、海报、日记、地点位置、列表中心等）和日记地图预览用左侧 **24pt**。普通网页内容页及其表单、确认框用 **80pt**。档位按最上层消费返回的浮层判断，浮层和路径变动都会重新计算可用状态。

Swift 的 `NativeBackGestureRegion` 统一两档，`UIPanGestureRecognizer` 在 delegate 的 `shouldReceive touch` 按触摸按下位置过滤，限制单指，并只接受水平向右移动。热区之外直接交还地图/滚动；纵向移动不触发返回。完成阈值与进度协议保持原值，取消保留输入。旧网页缺少/传入未知 `region` 时新壳采用 24pt；旧壳忽略新字段，仍使用它已有的系统边缘宽度。调整原生热区需要重新构建安装 iOS App。

原生住民设置首页与 `NativeScreenPresenter` 共用整页（住民主页、管理后台等）也使用 80pt。**设置二级页仍由 SwiftUI `NavigationStack` 的系统交互返回管理，宽度随系统，不属于这次 80pt 自定义热区**；二级页打开时关闭整页手势，避免一次拖动同时退出两层。没有使用私有导航 selector 扩展系统手势。

住民主页在拖动期间预览位移，手势确认后才关闭原生页。取消时主页和已有会话继续可用，实际关闭完成时清理会话，可以立即再次打开。

验证入口：`npm run test:platform` 检查实际档位和桥接状态切换，`node tests/unit/platform/test-native-edge-back.mjs` 检查 Swift 源码契约，`npm run test:ios-back-browser` 检查跟手、取消、草稿与确认保护。Windows 上这些验证不编译 Swift。真机需检查地图选点从 x=24pt 内外开始右拖、地图双指缩放、设置首页及共用整页从 x=24–80pt 右拖、80pt 外拖动、纵向滚动、取消回弹，以及设置子页仍只返回上一级。

## 2026-10-30：顺路吃与住民主页原生页

`NativeAlongRoutePlugin.swift` 与 `NativeProfilePlugin.swift` 沿用“网页执行业务、原生只显示白名单快照”的模式：

- 顺路吃：网页解析高德行程、规划路线、在地图上画线并查询沿途地点；原生 SwiftUI 面板只收集条件、显示网页格式化好的路线与地点。编排在 `src/discovery/alongRouteController.js`，会话与字段白名单在 `src/platform/nativeAlongRoute.js`，入口 `useNativeAlongRoute.js`。
- 住民主页由原生显示头像、六轴雷达、收藏和第二栏小组件。网页执行屏蔽、偏好、小组件和收藏公开状态请求。完整收藏使用共用网页页。2026-11-20 起同好、小伙伴和同好点开的住民主页是主页页面栈里的原生二级页，住民设置叠在主页之上打开，主页都不先关闭（见 [住民主页](../../profile/doc/README.md#二级页2026-11-20)）。 [视图模型](../../profile/profileViewModel.js) · [会话](../nativeProfile.js)
- 两者在 iOS 26+ 使用系统 Liquid Glass；更早系统退回 `regularMaterial`。插件不可用、打开失败或请求失败时回到网页顺路面板 / `UserProfilePage`，不静默成功。真机检查见 native/doc。

## 登录原生页

`NativeAuthPlugin.swift` 显示登录、五页注册和两页找回密码，会话和字段白名单在 `src/platform/nativeAuth.js`，业务在 `src/auth/`。页面整屏盖住地图但不移除它，WebView 继续运行：群内验证靠网页定时查询，状态用 `update` 推给原生。登录成功由网页调用 `close` 收起。见 [登录与注册](../../auth/doc/README.md#分步注册2026-12-07)。

## 管理后台与日记原生页

`NativePageEngine.swift` 是声明式页面引擎：网页下发 rows / form / calendar / images / tabs / search，SwiftUI 渲染玻璃页面并回传 `action` / `filter` / `submit` / `back` / `loadImage`。images 的 `caption` 会画在图片角上，只给 VoiceOver 读的说明放 `accessibility`。列表行在 Button 里，次要文字用 `Color.secondary`；写 `.secondary` / `.tertiary` 会变成主题色的淡色。

- 管理后台：`NativeAdminPlugin.swift` 与 `src/admin/nativeAdminController.js`。按管理员等级列出面板，用户 / 普通用户 / 地点申请 / 口味分类 / QQ 白名单 / 公告 / 展会 / 兑换码 / 反馈 / 审计均为原生页面；请求、权限与表单校验仍在网页。会话见 `src/platform/nativeAdmin.js`，失败回退网页后台。
- 原生日记提供快速创建、日历、详情、生成、核对、未完成、私人图片、公开页与分享设置。网页处理草稿、生成和公开请求，使用 `update` 推送生成进度。地图选点和分享画布使用网页工具页，原生打不开时使用网页工作区。 [原生日记控制器](../../journey/nativeJourneyController.js)
- 两边的原生事件都走 `nativePageEvents.js`（2026-12-15）：一条队列按到达顺序处理，按钮和表单按页面层级登记，这一级保留上一版。用户返回或换筛选后，前面还在读的 GET 中止、页面作废；写请求照常做完。建页失败时撤销这次登记，原生还显示着的旧页面照样能用。失效的按钮提示「页面刚刚更新过」，失效的表单报错并保留已填内容。测试 `test-native-page-events.mjs`（`test:native-panels`）。
- 两者共用 `NativePageModel` / `NativePageView` 与 `NativeGlassComponents.swift`，真机检查见 native/doc。
