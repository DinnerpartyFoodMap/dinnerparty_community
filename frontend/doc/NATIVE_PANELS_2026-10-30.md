# 原生顺路吃 / 住民主页 / 添加地点玻璃 / 管理后台 / 日记同好（2026-10-30）

环境：Windows 11 / Node.js v26.12.1；未执行 Xcode 编译、签名、模拟器或真机渲染。Windows 无法验证 Swift 语法与系统 Liquid Glass，下列结果为 JS 测试、移动 Web 构建与工程补丁实绩。

## 实际执行

| 检查 | 结果 | 范围 |
| --- | --- | --- |
| `npm --prefix frontend run test:native-panels` | 通过，退出 0 | 顺路吃、住民主页、管理后台会话与后台控制器 smoke；日记会话与入口/素材/日历页面 smoke；字段白名单、requestId、旧会话丢弃、图片回传、生成进度推送、关闭与失败 |
| `npm --prefix frontend test` | 通过，退出 0 | 全量既有逻辑/桥接/i18n/结构测试与新面板测试 |
| `npm --prefix frontend run test:structure` | 通过 | 286 个受检源码、1175 处相对导入、模块文档与链接 |
| `npm --prefix frontend run test:i18n` | 通过 | 2171 个翻译键、3464 个调用点；新代码只使用字面量键 || `npm --prefix frontend run build:mobile` | 通过，退出 0 | 825 个模块；保留既有主包体积与 ActionSheet 动静态导入提示 |
| `node frontend/scripts/patch-native-projects.mjs ios` | 通过 | NativePageEngine / NativeAdminPlugin / NativeJourneyPlugin 加入 Xcode 编译源；再次执行无改动 |

## 本轮改动

- 添加地点半屏表单：iOS 26+ 使用系统 sheet 玻璃 + 玻璃卡片；更早系统保留不透明分组底色。字段、上传、评价、分类、选点与草稿行为不变。
- 顺路吃：新增 `NativeAlongRoutePlugin.swift` 与网页会话 `nativeAlongRoute.js`；`alongRouteController.js` 负责解析行程、规划路线、画线与查询，`useNativeAlongRoute.js` 接入地图。原生不可用或失败时回退网页面板。
- 住民主页：新增 `NativeProfilePlugin.swift`、`profileViewModel.js`、`nativeProfile.js` 与 `useNativeProfile.js`；网页执行屏蔽/偏好/小组件请求，失败回退 `UserProfilePage`。
- 共享玻璃组件 `NativeGlassComponents.swift`。
- 管理后台：新增声明式页面引擎 `NativePageEngine.swift`、`NativeAdminPlugin.swift`、`nativeAdminController.js`、`nativeAdmin.js`、`useNativeAdmin.js`；覆盖用户、普通用户、地点申请、口味分类、QQ 白名单、公告、展会、兑换码、反馈与审计。
- 日记 · 同好：新增 `NativeJourneyPlugin.swift`、`nativeJourneyController.js`、`nativeJourney.js`、`useNativeJourney.js`；覆盖入口、素材、生成、核对、日历、详情、未完成、私人图片、公开页、同好与分享设置。生成进度经 `update` 推送；地图查看与分享画布交回网页工具页。`JourneyWorkspace` 增加 `journey:open-share` / `journey:show-map` / `journey:open-workspace` 事件。
- 管理后台、住民主页与日记 · 同好改为与住民设置相同的整页呈现：`NativeScreenPresentation.swift` 从右侧滑入、地图留在下方、左边缘侧滑返回；根页面侧滑关闭，子页面侧滑交给页面栈。
- 添加地点新建半屏：初始约 45% 高度，半屏时 `scrollDisabled`，上滑由面板本身连续展开；导航栏“展开全部”按钮用 `animateChanges` 展开，全屏后才允许滚动，与地点详情卡片一致。
- **插件注册修复**：新插件已加入 `FoodMapBridgeViewController.capacitorDidLoad()` 的 `registerPluginInstance`。此前只把 Swift 文件加入工程但没有注册，网页 `isPluginAvailable` 为 false，所有新原生页静默回退网页，导致真机只看到添加地点表单的玻璃变化。
- **Xcode 工程修复**：`NativeScreenPresentation.swift` 初次加入时使用了与 `MapChromeModel.swift` 构建对象重复的 ID，且一次 PowerShell 改写引入了 UTF-8 BOM；两者都会让 Xcode project loader 以 74 退出。现已改用唯一 ID `0031/0032`、移除重复条目和 BOM，并让 `patch-native-projects.mjs` 在结束时校验重复对象 ID。
- **Swift 编译失败诊断**：GitHub 的 bash 默认带 `-e`，编译失败会在管道后立即退出，原来的 `tail -50` 会隐藏真正的 Swift 错误。工作流现在先 `set +e` 再读取 `PIPESTATUS`，失败时打印 `error:` 行和日志末尾，并上传 `ios-xcodebuild-log` 工件。退出码 65 的直接原因是三个插件在 `DispatchQueue.main.async` 的逃逸闭包里直接引用了类属性 `screenPresenter`；Swift 要求显式 `self.`，现已改为 `self.screenPresenter`。同时为跨文件使用的 `NativePageView` 与 `NativeFormSheet` 增加显式 internal 初始化器，并把雷达绘制中与 `point(_:)` 同名的局部变量改名，作为额外的稳健性修复。

## 未验证与限制

- Swift 未编译：线框、类型推断、iOS 26 API 可用性与 SwiftUI 布局需要 Xcode 26 构建确认。
- 未执行 `cap sync ios`、签名或发版；安装包未包含本轮网页资源。
- 玻璃材质、表单 sheet、照片选择、雷达绘制、VoiceOver、半屏面板与地图的触摸竞争、前后台恢复需真机或模拟器按 [原生验收清单](../native/doc/README.md) 检查。
- 管理后台与日记的控制器是网页侧的新编排层；后端接口、权限与草稿协议未改。日记日历多选合并、同好星图、本机未上传照片素材、逐站照片选择与分享画布仍未原生化，继续由网页工作区完成。
- 网页面板仍保留原有顺路流程，未改为共用 `alongRouteController.js`；两条入口共用底层 `alongRoute.js` 与后端规则，但编排存在两套实现，后续可单独收敛。

## 2026-11-01 修订：系统表单、页面栈与加载

环境同上（Windows，未编译 Swift）。前端 `npm test` 中除 `test-native-journey.mjs` 的日历断言外全部通过；该断言按“当前月份”取日历，11 月起在未改动的代码上同样失败，把时钟固定在 2026-10-15 时通过。`npm run test:web-layout-browser`（Edge 无头）通过。

- **管理后台 / 日记 · 同好的子项打不开**：插件的 `lastSeq` 不随会话重置，第二次打开起网页回执的序号都比它小，全部被当成过期丢掉；滑入动画期间收到的 `close` 被忽略，留下没有会话的原生页。现在每次 `open` 重置序号，滑入途中的关闭排队执行。另加 20 秒无回执超时提示，不再无反应。
- **页面引擎改为页面栈**（`NativePageEngine.swift`）：根页与子页都是 insetGrouped 列表（同住民设置），子页由 `NavigationStack` 推入，系统返回与左边缘侧滑跟手；页面带 `level`（网页侧层级），新页面更深则推入、同级原地刷新、更浅则退回；动作带 `push` 时先推入占位页再填内容。一行有多个操作时推入这一行的详情页（不再用操作菜单），表单也是推入的页面（不再是全屏弹窗）。弹出网页页面后发 `back`（`level` 为现在最上面那一级）。根页才启用整页侧滑关闭。
- **加载慢**：住民主页、日记入口、顺路吃都不再等网络再打开——主页先显示加载中（`update` 补数据 / 失败原因，可重试），日记入口先不带未完成计数，顺路吃的标签目录用整页缓存、读到后 `update`。
- **添加地点、顺路吃改为分组表单**：分组标题在组外、说明在组下（后来改为不用系统 Form，见下）。
- **住民主页**：“调整小组件”移到所有小组件下方居中，编辑改为系统表单 sheet。
- **右侧按钮组收起动画**：按钮在面板展开时隐去，外壳完全缩回右侧后再淡入。
- **地图筛选原生面板（协议 v14）**：`filter` 面板复用右侧按钮组的玻璃外壳；分组 `style: "chips"` 画成标签，行 tone `include` / `exclude` / `accent`。

待 iOS 26+ 真机：上述所有界面、页面栈返回与侧滑、表单在半屏/全屏的底色、筛选面板标签换行与点按、收起动画。

### 添加地点表单细节（2026-11-01 第二轮）

- 去掉 `NavigationStack` 与系统导航栏：它会在面板里铺一层自己的底色，使半屏不透出玻璃、半屏到全屏没有底色过渡。现在与地点卡片一样不铺任何底色，标题行与收藏面板一致（左关闭、居中标题、右提交），分组底色 `tertiarySystemFill`、圆角 20，与收藏面板相同。
- 去掉右上角“展开”按钮（`onExpand`），展开只靠上拉面板。
- 店名、分类、人均各自一栏；分类改为网页同款输入：已选分类是可点掉的标签，后面是输入框，聚焦/输入时列出常用或匹配分类，回车或“添加新分类”加入新分类（不再推入选项列表页）。
- 评价四档同一种圆角（12）与边框粗细（1.5），只用颜色深浅区分选中。
- 每组图片只有一个“添加图片”，点开系统小菜单选“从相册选择 / 拍照”。
- 未验证：面板材质仍是系统 sheet 的玻璃（收藏面板是工具栏同款 `Glass.regular`，系统 sheet 的玻璃略厚），两者能否完全一致需真机对比。

### 顺路吃细节（2026-11-01 第三轮）

- 与添加地点共用 `NativeGlassComponents.swift` 的 `NativeSheetHeader` / `NativeSheetGroup` / `NativeSheetRow`：不套 `NavigationStack` / `Form`、不铺底色，半屏透出系统玻璃、全屏由系统过渡为不透明；标题行与收藏面板一致。
- 出行方式不再用分段控件（分组里再套一层边框），四个按钮直接放在分组里，选中用主题色浅底。
- “想吃什么”“标签”标题右侧注明“可选”。
- “离路线最远”单独一栏，“规划路线并找店”是独立的主按钮。

## 日记 · 同好与主题色（2026-11-01 第四轮）

- **主题色**：所有原生页面统一使用住民设置的主色 / 辅色（`theme.js` 的 `nativeThemeColors()` 下发给管理后台、日记、住民主页、顺路吃、添加地点与反馈）。Swift 侧 `NativeThemeColors` + `.nativeThemeColors(primary:secondary:)`：主色是整页 tint（主要按钮、选中、计数），辅色经 environment（`nativeSecondaryTint`）用于标签、草稿标记、次要强调；页面引擎不再用系统蓝（`Color.accentColor`）。危险操作仍为红色，地图筛选的包含 / 排除仍为绿 / 红。
- **入口改为半屏面板**：`NativeJourneyPlugin` 用系统 pageSheet，入口停在约 340pt 高，进入子功能展开到全屏、回到入口收回半屏；子页上不能下滑关闭。入口页不铺列表与导航容器底色，透出面板玻璃。
- **再次进入**：`App.jsx` 每次打开都换新的会话（`nativeJourneySession` 作为宿主 key），并清除上一次的失败标记；此前一次失败或残留的“已打开”状态会让入口再也打不开。
- **图文生成、日历改为原生自绘页面**（`NativeJourneyScreens`，页面模型的 `custom` 字段；网页侧 `custom` 事件与 `silent` 回执）：按网页 `JourneyComposer` / `JourneyCalendar` 的顺序与规则——素材页照片网格（逐张上传）、描述、地址（推入地址页：当前位置、搜索、暂不设置）、日期（可多日）、可见性，底部生成 / 手动整理，右上角存草稿，输入防抖同步、离开时存草稿；日历页未完成入口、搜索与公开状态筛选、月份切换与月历、日记列表，“管理”多选删除，选两篇推入合并预览（顺序规则、支出选择、确认合并）。
- **同好**：同好列表左侧圆形头像，没有头像时用服务器默认头像（`GET /users/:id/avatar?fallback=default`，图片在 `backend/modules/accounts/assets/default-avatar.png`）；“我的公开收藏夹”列表只显示名称与右侧收藏数，点开是收藏夹详情（地点可回地图），“编辑收藏夹”表单里含删除；发现设置直接在页面里编辑（研究选项依赖互动记录），下面是互动记录统计与清除。
- 未验证：Swift 未编译；半屏高度、子页展开 / 收回动画、照片逐张上传、地址页定位权限需真机检查。

## 管理后台细节（2026-11-01 第五轮）

- **整页呈现与住民设置一致**：`NativeScreenPresenter` 的根页左边缘侧滑改为跟手的交互退场（`UIPercentDrivenInteractiveTransition`，松手按距离 / 速度关闭或回弹，回弹不结束会话）；插件改用 `screenPresenter.dismiss(_:animated:completion:)`，住民主页同样受益。首页各管理项与住民设置一样带主色方块图标。
- **首页信息框**：页面模型新增 `header`（头像、住民名、管理员等级），画法与住民主页的个人信息框相同；头像缺失时用服务器默认头像。
- **页面引擎新增**：`refresh`（导航栏右侧刷新按钮，取代页面底部的刷新行）；行的 `fields`（详情页按字段分开显示，有字段时点行总是进入详情）、`gallery`（详情页图片）、`checks`（行下方复选框，勾选经 `save` 实时保存，网页回 `silent`）、`swipe`（左滑操作）、`symbol`；分区的 `html`（WKWebView 原样显示网页渲染的 HTML）；内联表单支持多行文字与 `colors` 色块。
- **各面板**：用户 / 普通用户去掉顶部统计，列表只有头像（默认头像兜底）、用户名、QQ 与账号状态，详情按字段列出全部信息与操作；地点申请去掉统计、列表不显示图片，详情按字段（类型、地点、申请人、时间、AI 初筛、申请内容逐字段、备注），图片在详情下方；口味分类每家店下方直接是六个复选框（`TASTE_AXES` 共六类），实时保存，撤销人工分类改为左滑；QQ 白名单输入框直接在页面里，记录无箭头、左滑删除；公告的当前生效公告用网页 `Notice` 组件 `renderToStaticMarkup` 成 HTML 显示（不用 SwiftUI 重画），发布表单直接填写、底色为色块；展会去掉“当前展会”，点开即修改页（下架在页内），底部“新增活动”打开空白表单；删除皮肤兑换码面板（网页后台仍可生成）；住民反馈去掉顶部说明。
- 未验证：Swift 未编译；交互退场、HTML 高度测量、复选框实时保存需真机检查。

## 地图筛选面板细节（2026-11-01 第六轮，协议 v15）

- “展开全部标签 / 只看常用标签”不再单独一栏，作为最后一个标签跟在标签后面：行 tone `link`，无边框主色文字，字号与标签相同（`.subheadline`）。
- 人均改为与网页 `RangeSlider` 相同的双头拉杆（0–200，步长 5，拉到两端为不限）：分组 style `range` 带 `range`（min / max / step / low / high 与网页文案），Swift `MapChromeRangeSlider` 拖动时实时显示范围，松手回传 `cost:range:<低>:<高>`；读屏每个滑块可单独增减。去掉原来的人均档位。
- “清除筛选”放到标题左侧（面板 `leading`，列表面板标题行左侧的文字按钮；没有筛选时置灰），去掉底部的清除行。
- 协议 14 → 15（网页与 Swift 同时升级，版本不一致时回退网页控件）。未验证：Swift 未编译，拉杆手感与标题行布局需真机检查。

## 地区筛选、展开副标题与待探索（2026-11-11，协议 v16）

- **地区下拉**：筛选面板加省 / 市 / 区三个下拉，分组 style `menu` 由 `MapChromeSheets.swift` 画成 SwiftUI `Menu`：行是选项，tone `accent` 为当前选中，点选回传行 id；网页 `places/filterChromeSheet.js` 生成分组，数据来自 `GET /places/regions`（`places/placeRegions.js`）。
- **地点卡片展开副标题**：`sheet.subtitleExpanded`（最多 3 行，每行 ≤ 120 字，空行丢弃；第一行“评分（人数） | 人均”，下一行标签）只在卡片展开为全屏详情时代替一行的 `subtitle`；旧版原生忽略它，仍显示 `subtitle`。
- **待探索**：原生添加地点表单收到 `exploreTag`（默认“待探索”，网页 `useNativePlaceForm.js` 传 `EXPLORE_TAG`），新建时显示“待探索”开关：打开后给分类加上该标签、清掉已选评价、提交不要求评价（`rating` 回传 null）；编辑既有地点不显示。
- 协议 15 → 16（网页 `NATIVE_CHROME_PROTOCOL` 与 Swift 同时升级，版本不一致时回退网页控件），`test:native-chrome` 覆盖 `menu` 分组与 `subtitleExpanded` 的清洗。未验证：Swift 未编译，下拉菜单与开关需真机检查。

## iOS 18 起原生控件与原生底图（2026-11-17，控件协议 v17、底图协议 v1）

- **iOS 18–25 也用原生地图控件**：`MapChromeView`、`MapChromeSheets` 等去掉 `@available(iOS 26.0, *)`，根控制器在 iOS 18 起都创建容器与控件宿主。材质统一走 `NativeGlassComponents.swift` 的 `chromeGlass` / `chromeGlassID` / `ChromeGlassContainer`：iOS 26 且住民打开「原生玻璃按钮」时是 Liquid Glass，否则是 `regularMaterial` + 1pt 细描边 + e1 阴影（设计参考第 5 节）；不用玻璃时没有玻璃融合形变，过渡靠各自的 transition。地点卡片的系统面板在 iOS 26 以前铺 `FM.UI.bgBase`。
- **协议 16 → 17**：capabilities 不再上报 `supportsGlass`，版本号一致即可接管（宿主还没就绪时 `attach` 报 UNAVAILABLE，网页按普通故障重试）；setState 增加 `glass`（住民偏好）。「原生玻璃按钮」关掉只换材质，不再退回网页工具栏。
- **原生底图（`NativeMapPlugin.swift` v1）**：MapKit 视图放在透明 WebView 下面，地点、聚合点与名称都是 MapKit 标注视图；聚合沿用网页的聚合引擎与转场计划（`setNodes`），合并 / 拆分动画由原生按 `MARKER_TIMING` 播放；`search` 供坐标校准（苹果地点搜索查地标）；事件 `camera` / `tap` / `markerTap` / `clusterTap`。网页侧 `platform/nativeMap.js`、`map/nativeMapView.js`、`map/nativeMarkerLayer.js`、`map/nativeMapFrames.js`，见 [地图文档](../src/map/doc/README.md)。WebView 换成 `FoodMapWebView`（触摸分配），左边缘侧滑手势改挂在容器上。
- 网页与 Swift 同时升级；`test:native-chrome` 覆盖 v17 握手与 `glass` 下发，`test:map` 的 `test-native-map.mjs` 覆盖底图协议清洗、替身与 Swift 白名单对照。未验证：Swift 未编译，iOS 18 与 iOS 26 的控件外观、底图触摸与标记需真机检查（[原生案例](../native/doc/README.md)）。

## 聚合成员列表与原生底图的相机修正（2026-11-18，控件协议 v18）

- **协议 17 → 18**：聚合成员列表（“此处有 N 家店”）改为原生 list 面板 `clusterMembers`（`map/clusterMembers.js` 的 `clusterMembersChromeSheet`），与收藏、住民的地点列表同一种玻璃外观；此前是网页 `ResponsivePanel`，底色与玻璃和其他原生面板不一致。点一行回传地点 key（`place:<id>` / `poi:amap:<id>`），下滑、点地图或关闭只收起列表；网页面板只在网页工具栏时显示。
- **原生底图相机修正（底图协议仍为 v1，不改字段）**：iOS 点聚合只放大一点点、随后出现成员列表。MapKit 把 `setVisibleMapRect` 的请求放进自己的可见区域再显示，实际缩放比请求的小、中心偏移，补放大落到同一处。`NativeMapController` 在视图尺寸、`layoutMargins`、安全区变化后同步试探一次（同样构造的矩形、读回、恢复，不回传相机事件），学到“比例 + 偏移”后修正每次请求；相机事件与 `panBy` 的中心改取可见矩形中点。网页在原生底图上补放大时多要差掉的那一截（`nextClusterZoom`），作为修正失效时的后备。
- 网页与 Swift 同时升级；`test:native-chrome` 对照 v18 与面板白名单，`test:map` 的 test-cluster-zoom 覆盖成员面板快照与补放大，test-native-map 对照 Swift 的试探与事件抑制。未验证：Swift 未编译，修正是否让点聚合一次拆开需真机检查（[原生案例](../native/doc/README.md)）。

## 日记 · 同好细节（2026-11-02 第七轮）

- **日历滑动抖动、拉不动**：两处原因一起处理。① 子页只保留全屏一档（`onDepthChange` 换掉 detents，并关闭 `prefersScrollingExpandsWhenScrolledToEdge`），列表滚到顶继续下拉时不再和系统面板抢手势；② 月历与素材照片不再用列表行里的 `LazyVGrid`（懒加载网格在滚动中反复改行高），改为固定的周行 / 四列行。
- 图文生成、日历底部的两个按钮不再固定在底部（去掉 `safeAreaInset`），作为列表最后一段跟着内容滚动。
- 未完成列表的素材草稿与本机草稿：点按继续，左滑出现“继续”（主色）与“删除”，不再进入次级页面（行的 `swipe`）。
- 同好的三个选项卡用短标题“公开收藏夹”，保持一个分段控件（≤ 6 字），可以在选项间拖动切换。
- 公开收藏夹详情去掉顶部“已公开，……”；发现设置去掉互动记录统计与清除按钮（同时不再请求 `/api/community/feedback`）。
- 图文生成的描述框（多行，回车是换行）在键盘上方加“完成”收起键盘；存草稿与底部按钮也会先收起键盘。
- 未验证：Swift 未编译，需真机确认日历滚动与键盘工具栏。


## 日记核对页选店与文案（2026-11-20）

- 核对页每站新增「选择店铺」，推入原生 `shop` 页：候选店铺、按店名搜索（`/api/places/search/fast`）、「就在这里」用当前位置；选定即已确认，返回核对页时把核对页的栈参数清空，沿用内存中的修改而不重新读取草稿。编辑一站去掉经纬度、地址与误标为「心情」的备注，时间改为开关 + `datetime` 字段。
- 公开保存遇到可能重复的店时推入 `duplicates` 页（就是这家 / 不是同一家），全部确认后在该页公开；之前只报错，原生没有处理入口。
- 草稿页合成一列，副标题以状态开头；待确认与修改中的草稿也能左滑删除。历史版本的恢复按钮改为「恢复此版本」，公开日记恢复后提示公开内容待更新。
- `NativeJourneyPlugin.swift`：素材页的可见性一行只在网页发送 `visibility` 标签时显示（新网页不再发送）。Swift 未编译。
- 验证：`test:native-panels` 新增核对页 smoke（草稿列表、选店、搜索、重复确认与公开请求体）。

## 店卡的评价与打卡玻璃面板（2026-11-20，控件协议 v19）

- **协议 18 → 19**：店卡的「评价」与「打卡」此前打开网页面板（原生控件让位、网页 `ResponsivePanel` 的玻璃 CSS），外观与其他原生弹窗不一致。现在是与筛选、收藏同一种 SwiftUI 玻璃面板（`MapChromeMorphingPanel` + `MapChromeMenuPanel`），面板白名单加 `rating` / `checkIn`，在 `openSheetId` 里排在店卡之前：店卡收起、面板从右侧按钮组展开，关闭后店卡重新出现。
- **新分组样式**：`stat`（评价档位大字，行标题按语气着色、副标题是分数）、`note`（语气浅底的提示块：低分风险、预计你会给，`subtitleEmphasis` 等于分数时放大）、`bars`（分布条，行 `value` 0–1、`badge` 是人数）、`grid`（两列选项格，行 `selected`，样式同添加地点表单的评价）、`photos`（方形缩略图，`badge: "remove"` 时右上角画移除标记，没有图片的行是虚线框的添加按钮）、`input`（多行输入框 `field`，文字以原生为准，改动经 sheet 事件 `type: "input"` 回传 `rowId` 与 `text`，网页的回声不覆盖输入）。行语气加 `success`，提示语气加 `success`；评价、打卡、随机美食的 `actions` 画成并排胶囊按钮。
- **提交中锁定**：面板 `locked` 时关闭钮禁用、下滑不跟手、`dismissSheet` 不执行，`PassThroughHostView` 吃掉面板外的触摸（点地图会换店或关掉店卡，连带取消进行中的打卡）。
- 网页：`places/ratingChromeSheet.js`、`places/checkInChromeSheet.js`、`places/ratingActions.js`（网页评价面板也用）、`places/hooks/usePlaceCheckIn.js`（打卡状态从 `PlaceCheckInPanel` 移出，两种面板共用）、`mediaPicker.imageThumbnailDataUrl`。网页面板只在网页工具栏时打开。
- 网页与 Swift 同时升级；`test:native-chrome` 对照 v19、面板白名单、新样式的清洗、输入事件与 Swift 源码里的样式分支，`test:rating` 的 test-native-place-sheets 覆盖两个快照与行 id。未验证：Swift 未编译，外观、键盘避让与提交中锁定需真机检查（[原生案例](../native/doc/README.md)）。

## 原生地图选点页（2026-11-29，选点页协议 v1，底图协议仍是 v1）

- **新插件 `NativeMapPicker`（`NativeMapPickerPlugin.swift` v1）**：所有地图选点（地点位置、列表中心、日记、展会 / 场馆、聚餐、海报）在 iOS 上由全屏 SwiftUI 页完成，从最上层的页面弹出（可盖在原生聚餐页上），右上 ×、多选时左上「完成（N）」。网页每次下发完整页面状态（搜索条目、卡片、图钉条、已选、定位中、提示），原生回传 `search` / `clearSearch` / `selectResult` / `cardAction` / `dismissCard` / `useCenter` / `tipAction` / `locate` / `removePicked`，关闭与完成直接收起（`open` 返回）。
- **底图 hosted 会话**：页面里的地图是第二个 `NativeMapController`，以 `map-picker-…` 的 sessionId 登记在 `NativeMapHostedRegistry`；`NativeMapPlugin.attach` 带 `host: 'picker'` 时绑到它，其余方法按 sessionId 分流，`setTouch` / `setInsets` 对 hosted 会话直接返回，`dispose` 只解绑。主地图会话不变，所以底图协议版本不变；旧安装包没有选点页插件时网页继续用高德网页选点器。
- 网页：`platform/nativeMapPicker.js`、`map/nativeMapPicker.js`（控制器）、`map/NativeMapPickerHost.jsx`、`map/placeDetailLoader.js`。原生聚餐页的提案地点从地图选中站内地点时带上地点 id（`NativeDinnerPlugin.swift`、`dinners/nativeDinnerRefs.js`）。
- `test:map` 的 `test-native-map-picker.mjs` 对照 Swift 的事件、条目类型、文案键、上限、工程登记与插件注册。未验证：Swift 未编译，画面与真实坐标需真机检查（[原生案例](../native/doc/README.md)）。
