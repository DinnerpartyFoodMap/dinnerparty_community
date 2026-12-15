import UIKit
import WebKit
import Capacitor

/// 本地 Capacitor 插件：网页与原生地图控件之间的桥接协议（protocolVersion 19）。
///
/// capabilities() -> { protocolVersion, systemVersion, accessibility, searchResults }
/// attach({ sessionId, ownerId }) -> { ready }
/// setState({ sessionId, ownerId, revision, items, theme, glass, floatingGap, search, sheet, drawer, skin, tour }) -> { appliedRevision }
///   items: [{ id, title, symbol, image?, imageTemplate?, selected, disabled, busy, badge?, avatarURL?, placement, tone?, opensOverlay }]
///   search: { expanded, placeholder, busy, text, textVersion, focusToken, focus, results?: { token, entries } }
///   sheet: null | { id, token, title, subtitle?, subtitleExpanded?: [string], message?, messageTone?, size: fit|list|card, leading?: row, detail?, detailMarkdown?, caption?,
///                   image?: https, paragraphs?: [{ id, title?, text, markdown? }],
///                   actions?: [row], sections: [{ id, title?, footer?, style?, rows: [row] }], gallery?: [{ id, title?, images: [https], thumbnails?: [https] }],
///                   closeImage?, closeImageTemplate?, subtitleAction?: row, captionAction?: row, detailAction?: row, detailFooterAction?: row, focusRow?, locked? }
///   section.style: list | footnote | chips | menu | range | stat | note | bars | grid | input | photos；input 时带 field: { id, value, placeholder?, maxLength, disabled }
///   drawer: null | { sections: [section] }
///   row: { id, title, subtitle?, subtitleEmphasis?, symbol?, image?, imageTemplate?, tone?, disabled?, keepsOpen?, expands?, badge?, value?, selected? }
///   skin: { avatarFrame?: { image, scale }, ornamentStart? / ornamentEnd?: { image, width, height, x, y },
///           pedestal?: { image, width, height, y }, selectedColor?: #RRGGBB }
///   tour: null | { step, target?, drawer }
/// ackAction({ sessionId, eventId, outcome, overlayOpened, revision })
/// suspend({ sessionId, reason }) -> { hidden }
/// resume({ sessionId, revision }) -> { visible }
/// heartbeat({ sessionId }) / dispose({ sessionId })
///
/// 事件：action / search / sheet / drawer / layout / sessionLost / accessibilityChanged / availabilityChanged
///   search: { sessionId, ownerId, type: input|submit|focus|close|result|exposure, text?, focused?, token?, rowId? }
///   sheet: { sessionId, ownerId, type: select|dismiss|input, sheetId, token, rowId?, text? }
///   drawer: { sessionId, ownerId, type: select, rowId }
///   layout: { sessionId, showing, occupiedRects, slots: [{ id, x, y, width, height }], bottomOccupied, viewport, safeArea,
///             drawer: { open, dragging, height }, tour?: { step, drawerOpen } }（指引中的目标位置是 id 为 "tour" 的 slot；
///             iPad 布局另带 tablet: { side } 与右上角按钮组外框 "floating" slot，按钮收起时仍回传占位）
///   drawer（v18 内追加，旧版原生不带，网页当作收起）：更多功能的展开、拖动与内容高度；开始拖动、展开 / 收起时立即回传，不等防抖
///   （底栏小伙伴随之起飞、落下）
///
/// - v3：搜索展开后工具栏变为原生输入框，文本、提交、焦点与退出经 search 事件交给网页处理。
/// - v4：更多 / 住民 / 收藏面板改为系统 sheet（iOS 26 Liquid Glass）；行内容由网页下发，选择交回网页执行。
/// - v5：地点卡片也改为系统 sheet：地图保持可操作，操作按钮（keepsOpen）不收起面板，网页浮层打开期间面板暂时让位。
/// - v6：去掉“更多”按钮，改为工具栏上滑展开（drawer）；地点卡片改为两段停靠（摘要 / 上滑全屏详情），
///   左上角收藏圆钮、等宽操作按钮、正文与图片；面板改由 UIKit 呈现，宿主被系统界面（分享等）占用时等待而不是顶掉它。
/// - v7：展会面板（exhibition）也是两段停靠的卡片：标题左侧图标（image）、分段正文（paragraphs）、“展会附近随机美食”操作。
/// - v8：主题皮肤。按钮与行的 image 代替 SF Symbol（imageTemplate 时按单色跟随前景色），卡片关闭钮 closeImage，
///   skin 为头像框、工具栏两端装饰、选中底座与选中色；值已按网页当前的浅色 / 深色模式取好。玻璃的底色与底纹不下发。
/// - v9：卡片的副标题（摘要）与地址行（详情）可点（subtitleAction / captionAction，展会地点）：
///   显示为主题色按钮，点按按行处理并回传行 id（select 事件）。
/// - v10：操作指引（tour）。网页的指引打开时不收起原生控件，而是下发当前一步要指出的控件：原生画高亮圈、其余内容变暗、
///   触摸全部交给网页；目标位置作为 "tour" slot 随布局回传（带 step），网页据此挖空遮罩、摆放说明卡片。
///   target 为 "drawer" 时播放上滑示意，并允许拖动工具栏练习，展开后布局的 tour.drawerOpen 为真，网页进入下一步；
///   drawer 为真时展开更多功能，target 是其中一行。
/// - v11：住民的地点列表（userPlaces，list 样式的玻璃面板）：地点卡片点“最近修改”的住民后打开；
///   与收藏一样只展示网页下发的行，下滑、点地图或关闭只收起列表（网页保留筛选）。
/// - v16：地图筛选的地区：分组 style "menu" 画成下拉菜单（Menu，行是选项，tone "accent" 为选中项），点选回传行 id；
///   地点卡片展开后显示 subtitleExpanded（几行：评分（人数） | 人均，下一行标签），收起时仍是一行 subtitle。
/// - v17：iOS 18 起都使用原生控件，不再上报 supportsGlass（版本号相同即可接管，宿主未就绪时 attach 报 UNAVAILABLE、网页重试）。
///   setState 的 glass 是住民的「原生玻璃按钮」偏好：iOS 26 且为真时画 Liquid Glass，否则用不透明的 regularMaterial。
/// - v18：聚合成员列表（clusterMembers，list 样式的玻璃面板，同收藏、住民的地点列表）：点聚合拆不开时打开，
///   点一行回传地点 key，下滑、点地图或关闭只收起列表。此前是网页面板，底色与玻璃和其他原生面板不一致。
/// - v19：店卡的评价（rating）与打卡（checkIn）也是玻璃面板（此前是网页面板）。分组新增样式 stat（档位大字）、note（提示块）、
///   bars（分布条，行 value 0–1）、grid（两列选项格，行 selected）、input（多行输入框 field，改动经 sheet 事件 type "input"
///   回传 rowId = field.id 与 text）、photos（缩略图行）；行语气 success、提示语气 success；面板 locked（提交中）时不能关闭。
/// - 动作使用固定白名单；原生不执行任意 JavaScript。旧 session、过期 owner 的调用被拒绝。
/// - 原生按钮触发会打开浮层的动作时先本地收起，再发事件；网页回执“没有打开浮层”或超时未回执时恢复。
/// - 本地会话健康超时：前台持续收不到心跳时先收起并禁用原生层，并通知网页重新握手，
///   避免网页已经失效时原生控件永远停在屏幕上，也避免网页仅凭超时就同时启用两组控件。
@objc(NativeMapChromePlugin)
public class NativeMapChromePlugin: CAPPlugin, CAPBridgedPlugin {
    public let identifier = "NativeMapChromePlugin"
    public let jsName = "NativeMapChrome"
    public let pluginMethods: [CAPPluginMethod] = [
        CAPPluginMethod(name: "capabilities", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "attach", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "setState", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "ackAction", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "suspend", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "resume", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "heartbeat", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "dispose", returnType: CAPPluginReturnPromise)
    ]

    static let protocolVersion = 19
    /// 皮肤图片地址的长度上限（base64 data URL）
    static let skinImageLimit = 300_000
    static let allowedActions: Set<String> = ["more", "favorites", "journey", "random", "add", "search", "alongRoute", "account", "locate", "filter", "listView"]
    static let allowedSheets: Set<String> = ["account", "favorites", "place", "exhibition", "userPlaces", "random", "filter", "clusterMembers", "rating", "checkIn"]
    /// v19 面板输入框的最长文字（打卡的补充描述）
    static let sheetInputLimit = 1000
    /// 单个面板最多的行数（收藏列表）
    static let sheetRowLimit = 300
    /// 心跳超时（秒）；网页每 1.5 秒发一次
    static let healthTimeout: TimeInterval = 5
    /// 等待动作回执的最长时间（秒）
    static let ackTimeout: TimeInterval = 3

    /// 由 FoodMapBridgeViewController 注入
    var model: MapChromeModel?
    /// 返回 (宿主视图, WebView)，用于把控件位置换算为网页 CSS 像素
    var geometryProvider: (() -> (UIView, WKWebView)?)?

    private var healthTimer: Timer?
    private var lastHeartbeat = Date()
    private var appActive = true
    private var eventSeq = 0
    private var pendingAction: (eventId: String, deadline: Date)?
    private var layoutWorkItem: DispatchWorkItem?
    private var drawerMotionPending = false
    private var statusBarDark: Bool?
    private var observers: [NSObjectProtocol] = []

    override public func load() {
        let center = NotificationCenter.default
        let accessibilityNames: [Notification.Name] = [
            UIAccessibility.voiceOverStatusDidChangeNotification,
            UIAccessibility.reduceMotionStatusDidChangeNotification,
            UIAccessibility.reduceTransparencyStatusDidChangeNotification,
            UIAccessibility.darkerSystemColorsStatusDidChangeNotification,
            UIContentSizeCategory.didChangeNotification
        ]
        for name in accessibilityNames {
            observers.append(center.addObserver(forName: name, object: nil, queue: .main) { [weak self] _ in
                guard let self else { return }
                self.notifyListeners("accessibilityChanged", data: self.accessibilitySnapshot())
            })
        }
        observers.append(center.addObserver(forName: UIApplication.willResignActiveNotification, object: nil, queue: .main) { [weak self] _ in
            self?.appActive = false
        })
        observers.append(center.addObserver(forName: UIApplication.didBecomeActiveNotification, object: nil, queue: .main) { [weak self] _ in
            // 回到前台：给网页一个完整的心跳周期，而不是立刻判定失效
            self?.appActive = true
            self?.lastHeartbeat = Date()
        })
    }

    deinit {
        healthTimer?.invalidate()
        for observer in observers {
            NotificationCenter.default.removeObserver(observer)
        }
    }

    // MARK: - 协议方法

    @objc func capabilities(_ call: CAPPluginCall) {
        DispatchQueue.main.async {
            call.resolve([
                "protocolVersion": NativeMapChromePlugin.protocolVersion,
                "searchResults": true,
                "systemVersion": UIDevice.current.systemVersion,
                "accessibility": self.accessibilitySnapshot()
            ])
        }
    }

    @objc func attach(_ call: CAPPluginCall) {
        guard let sessionId = call.getString("sessionId"), !sessionId.isEmpty,
              let ownerId = call.getString("ownerId"), !ownerId.isEmpty else {
            call.reject("sessionId and ownerId are required", "INVALID_ARGUMENT")
            return
        }
        DispatchQueue.main.async {
            guard let model = self.model, model.hostReady else {
                call.reject("Native chrome unavailable", "UNAVAILABLE")
                return
            }
            // 新会话替换旧会话：旧控件先收起
            model.reset(session: sessionId, owner: ownerId)
            model.onTap = { [weak self] item in self?.handleTap(item) }
            model.onSearchEvent = { [weak self] type, data in self?.emit("search", type, data) }
            model.onSheetEvent = { [weak self] type, data in self?.emit("sheet", type, data) }
            model.onDrawerEvent = { [weak self] type, data in self?.emit("drawer", type, data) }
            model.onFramesChanged = { [weak self] in self?.scheduleLayout() }
            model.onDrawerMotion = { [weak self] in self?.scheduleDrawerMotion() }
            self.pendingAction = nil
            self.lastHeartbeat = Date()
            self.startHealthTimer()
            call.resolve(["ready": true, "sessionId": sessionId])
            self.scheduleLayout()
        }
    }

    @objc func setState(_ call: CAPPluginCall) {
        let sessionId = call.getString("sessionId")
        let ownerId = call.getString("ownerId")
        let revision = call.getInt("revision") ?? 0
        let rawItems = call.getArray("items", JSObject.self) ?? []
        let rawTheme = call.getObject("theme") ?? [:]
        let floatingGap = call.getDouble("floatingGap")
        let glass = call.getBool("glass") ?? true
        let search = NativeMapChromePlugin.parseSearch(call.getObject("search"))
        let sheet = NativeMapChromePlugin.parseSheet(call.getObject("sheet"))
        let drawer = NativeMapChromePlugin.parseDrawer(call.getObject("drawer"))
        let skin = NativeMapChromePlugin.parseSkin(call.getObject("skin"))
        let tour = NativeMapChromePlugin.parseTour(call.getObject("tour"))
        let labels = NativeMapChromePlugin.parseLabels(call.getObject("labels"))
        DispatchQueue.main.async {
            guard let model = self.model, self.isCurrent(sessionId, ownerId) else {
                call.reject("Stale session", "STALE_SESSION")
                return
            }
            guard revision >= model.revision else {
                call.resolve(["appliedRevision": model.revision, "ignored": true])
                return
            }
            let items = rawItems.compactMap(NativeMapChromePlugin.parseItem)
            var theme = MapChromeTheme()
            if let primary = rawTheme["primary"] as? String, let color = UIColor(cssHex: primary) { theme.primary = color }
            if let onPrimary = rawTheme["onPrimary"] as? String, let color = UIColor(cssHex: onPrimary) { theme.onPrimary = color }
            theme.dark = (rawTheme["dark"] as? Bool) ?? false
            // 底图延伸到状态栏下方：状态栏文字按应用主题（而不是系统外观）取色，深色地图上用浅色文字
            if self.statusBarDark != theme.dark {
                self.statusBarDark = theme.dark
                self.bridge?.statusBarStyle = theme.dark ? .lightContent : .darkContent
            }
            model.revision = revision
            if let labels, model.labels != labels { model.labels = labels }
            if model.glass != glass { model.glass = glass }
            model.apply(items: items, theme: theme, floatingGap: floatingGap.map { CGFloat($0) }, search: search, sheet: sheet, drawer: drawer, skin: skin, tour: tour)
            self.lastHeartbeat = Date()
            call.resolve(["appliedRevision": revision])
            // 占位尺寸不变时 SwiftUI 不会再回调几何变化，握手所需的首个布局由这里主动发出
            self.scheduleLayout()
        }
    }

    @objc func ackAction(_ call: CAPPluginCall) {
        let sessionId = call.getString("sessionId")
        let eventId = call.getString("eventId")
        let overlayOpened = call.getBool("overlayOpened") ?? false
        DispatchQueue.main.async {
            guard let model = self.model, self.isCurrent(sessionId, nil) else {
                call.reject("Stale session", "STALE_SESSION")
                return
            }
            if let pending = self.pendingAction, pending.eventId == eventId {
                self.pendingAction = nil
                // 动作被拒绝或实际没有打开浮层：立即按最新快照恢复控件
                if !overlayOpened {
                    model.suspended = false
                    self.scheduleLayout()
                }
            }
            call.resolve(["revision": model.revision])
        }
    }

    @objc func suspend(_ call: CAPPluginCall) {
        let sessionId = call.getString("sessionId")
        DispatchQueue.main.async {
            guard let model = self.model, self.isCurrent(sessionId, nil) else {
                call.reject("Stale session", "STALE_SESSION")
                return
            }
            self.pendingAction = nil
            model.suspended = true
            call.resolve(["hidden": true])
            self.scheduleLayout()
        }
    }

    @objc func resume(_ call: CAPPluginCall) {
        let sessionId = call.getString("sessionId")
        DispatchQueue.main.async {
            guard let model = self.model, self.isCurrent(sessionId, nil) else {
                call.reject("Stale session", "STALE_SESSION")
                return
            }
            model.visible = true
            model.suspended = false
            self.lastHeartbeat = Date()
            call.resolve(["visible": true])
            // 显示状态变化后回传占用区域（地图安全区依赖它）
            self.scheduleLayout()
        }
    }

    @objc func heartbeat(_ call: CAPPluginCall) {
        let sessionId = call.getString("sessionId")
        DispatchQueue.main.async {
            guard self.isCurrent(sessionId, nil) else {
                call.reject("Stale session", "STALE_SESSION")
                return
            }
            self.lastHeartbeat = Date()
            call.resolve(["alive": true])
        }
    }

    @objc func dispose(_ call: CAPPluginCall) {
        let sessionId = call.getString("sessionId")
        DispatchQueue.main.async {
            if self.isCurrent(sessionId, nil) { self.tearDown() }
            call.resolve(["disposed": true])
        }
    }

    // MARK: - 内部

    /// WebView 尺寸变化（键盘插件按键盘高度缩小 WebView）后重新回传占用区域：
    /// 控件宿主不随 WebView 缩放，但换算到网页视口的底部占用高度会变。
    func handleWebViewResize() {
        DispatchQueue.main.async {
            if self.model?.sessionId != nil { self.scheduleLayout() }
        }
    }

    /// WebView 重新加载（导航或会话重置）时主动销毁旧控件
    func handleWebViewReload() {
        DispatchQueue.main.async {
            if self.model?.sessionId != nil { self.tearDown() }
        }
    }

    private func tearDown() {
        healthTimer?.invalidate()
        healthTimer = nil
        pendingAction = nil
        layoutWorkItem?.cancel()
        model?.onTap = nil
        model?.onSearchEvent = nil
        model?.onSheetEvent = nil
        model?.onDrawerEvent = nil
        model?.reset(session: nil, owner: nil)
    }

    private func isCurrent(_ sessionId: String?, _ ownerId: String?) -> Bool {
        guard let model = model, let current = model.sessionId, current == sessionId else { return false }
        if let ownerId = ownerId, ownerId != model.ownerId { return false }
        return true
    }

    private static func parseItem(_ raw: JSObject) -> MapChromeItem? {
        guard let id = raw["id"] as? String, allowedActions.contains(id) else { return nil }
        return MapChromeItem(
            id: id,
            title: (raw["title"] as? String) ?? id,
            symbol: (raw["symbol"] as? String) ?? "circle",
            selected: (raw["selected"] as? Bool) ?? false,
            disabled: (raw["disabled"] as? Bool) ?? false,
            busy: (raw["busy"] as? Bool) ?? false,
            badge: raw["badge"] as? String,
            avatarURL: raw["avatarURL"] as? String,
            placement: id == "account" ? "account" : ((raw["placement"] as? String) == "floating" ? "floating" : "toolbar"),
            tone: raw["tone"] as? String,
            opensOverlay: (raw["opensOverlay"] as? Bool) ?? false,
            image: skinImage(raw["image"]),
            imageTemplate: (raw["imageTemplate"] as? Bool) ?? false
        )
    }

    /// 固定文案（读屏标签等）：只收字符串，键数与长度封顶；旧版网页不下发时为 nil，保留原有文案
    private static func parseLabels(_ raw: JSObject?) -> [String: String]? {
        guard let raw else { return nil }
        var labels: [String: String] = [:]
        for (key, value) in raw where labels.count < 40 {
            if let text = value as? String, !text.isEmpty { labels[key] = String(text.prefix(80)) }
        }
        return labels
    }

    private static func parseSearch(_ raw: JSObject?) -> MapChromeSearch? {
        guard let raw else { return nil }
        var search = MapChromeSearch()
        search.expanded = (raw["expanded"] as? Bool) ?? false
        search.placeholder = String(((raw["placeholder"] as? String) ?? "搜索").prefix(40))
        search.busy = (raw["busy"] as? Bool) ?? false
        if let hint = raw["hint"] as? String, !hint.isEmpty { search.hint = String(hint.prefix(160)) }
        if let label = raw["busyLabel"] as? String, !label.isEmpty { search.busyLabel = String(label.prefix(60)) }
        search.text = String(((raw["text"] as? String) ?? "").prefix(MapChromeModel.searchTextLimit))
        search.textVersion = (raw["textVersion"] as? Int) ?? 0
        search.focusToken = (raw["focusToken"] as? Int) ?? 0
        search.focus = (raw["focus"] as? Bool) ?? false
        search.results = parseSearchResults(raw["results"] as? JSObject)
        return search
    }

    private static func parseSearchResults(_ raw: JSObject?) -> MapChromeSearchResults? {
        guard let raw, let token = raw["token"] as? Int, token >= 0,
              let rows = raw["entries"] as? JSArray else { return nil }
        var ids = Set<String>()
        let entries = rows.prefix(300).compactMap { rawRow -> MapChromeSearchResult? in
            guard let row = rawRow as? JSObject,
                  let id = clip(row["id"], 64), let title = clip(row["title"], 240),
                  let value = row["kind"] as? String, let kind = MapChromeSearchResult.Kind(rawValue: value),
                  ids.insert(id).inserted else { return nil }
            return MapChromeSearchResult(id: id, kind: kind, title: title,
                subtitle: clip(row["subtitle"], 300), detail: clip(row["detail"], 80),
                badge: clip(row["badge"], 60), reason: clip(row["reason"], 1000),
                disabled: row["disabled"] as? Bool ?? false, trackExposure: row["trackExposure"] as? Bool ?? false)
        }
        return entries.isEmpty ? nil : MapChromeSearchResults(token: token, entries: entries)
    }

    /// 面板快照：只接受白名单面板，文本截断、行数封顶；原生只展示，不解释行的含义
    private static func parseSheet(_ raw: JSObject?) -> MapChromeSheet? {
        guard let raw, let sheetId = raw["id"] as? String, allowedSheets.contains(sheetId),
              let token = raw["token"] as? Int else { return nil }
        var budget = sheetRowLimit
        let sections = parseSections(raw["sections"], budget: &budget)
        var actionBudget = 6
        var leadingBudget = 1
        let leadingRaw: JSArray? = (raw["leading"] as? JSObject).map { [$0] }
        let style = (raw["size"] as? String).flatMap { ["fit", "list", "card"].contains($0) ? $0 : nil } ?? "fit"
        return MapChromeSheet(
            sheetId: sheetId,
            token: token,
            title: clip(raw["title"], 80) ?? "",
            subtitle: clip(raw["subtitle"], 80),
            subtitleExpanded: ((raw["subtitleExpanded"] as? JSArray) ?? []).prefix(3).compactMap { clip($0, 120) },
            message: clip(raw["message"], 120),
            messageTone: raw["messageTone"] as? String,
            style: style,
            leading: parseRows(leadingRaw, budget: &leadingBudget).first,
            detail: clip(raw["detail"], 4000),
            detailMarkdown: clip(raw["detailMarkdown"], 8000),
            caption: clip(raw["caption"], 200),
            image: httpsURL(raw["image"]),
            paragraphs: parseParagraphs(raw["paragraphs"]),
            actions: parseRows(raw["actions"], budget: &actionBudget),
            sections: sections,
            gallery: parseGallery(raw["gallery"]),
            closeImage: skinImage(raw["closeImage"]),
            closeImageTemplate: (raw["closeImageTemplate"] as? Bool) ?? false,
            subtitleAction: parseSingleRow(raw["subtitleAction"]),
            captionAction: parseSingleRow(raw["captionAction"]),
            detailFooterAction: parseSingleRow(raw["detailFooterAction"]),
            detailAction: parseSingleRow(raw["detailAction"]),
            focusRow: clip(raw["focusRow"], 80),
            locked: (raw["locked"] as? Bool) ?? false
        )
    }

    /// 单独一行（可点的副标题 / 地址行）：与面板行相同的白名单字段
    private static func parseSingleRow(_ raw: JSValue?) -> MapChromeSheetRow? {
        guard let object = raw as? JSObject else { return nil }
        let list: JSArray = [object]
        var budget = 1
        return parseRows(list, budget: &budget).first
    }

    /// 操作指引：不展开更多功能时 target 只能是按钮 id 或 "drawer"，展开时是更多功能里的一行 id（未知 id 只是不高亮）
    private static func parseTour(_ raw: JSObject?) -> MapChromeTour? {
        guard let raw else { return nil }
        let drawer = (raw["drawer"] as? Bool) ?? false
        var target = clip(raw["target"], 64)
        if !drawer, let value = target, value != MapChromeTour.drawerTarget, !allowedActions.contains(value) { target = nil }
        return MapChromeTour(step: clip(raw["step"], 32) ?? "", target: target, drawer: drawer)
    }

    /// 更多功能：与面板相同的分组行
    private static func parseDrawer(_ raw: JSObject?) -> MapChromeDrawer? {
        guard let raw else { return nil }
        var budget = 40
        let drawer = MapChromeDrawer(sections: parseSections(raw["sections"], budget: &budget))
        return drawer.isEmpty ? nil : drawer
    }

    private static func parseSections(_ raw: JSValue?, budget: inout Int) -> [MapChromeSheetSection] {
        var sections: [MapChromeSheetSection] = []
        let rawSections = ((raw as? JSArray) ?? []).compactMap { $0 as? JSObject }
        for (index, rawSection) in rawSections.prefix(8).enumerated() {
            let rawStyle = rawSection["style"] as? String
            let field = rawStyle == "input" ? parseField(rawSection["field"]) : nil
            // v19 样式：未知样式与缺了输入框的 input 按普通列表处理
            let style: String = {
                if rawStyle == "input" { return field == nil ? "list" : "input" }
                if let rawStyle, ["stat", "note", "bars", "grid", "photos"].contains(rawStyle) { return rawStyle }
                return "list"
            }()
            sections.append(MapChromeSheetSection(
                id: clip(rawSection["id"], 32) ?? "section-\(index)",
                title: clip(rawSection["title"], 40),
                footer: clip(rawSection["footer"], 120),
                footnote: rawStyle == "footnote",
                chips: rawStyle == "chips",
                menu: rawStyle == "menu",
                // 提示块的行是完整句子（功能的首次说明），上限放宽（nativeMapChrome.js 的 NOTE_TITLE_LIMIT 相同）
                rows: parseRows(rawSection["rows"], budget: &budget, titleLimit: style == "note" ? 200 : 60),
                range: rawStyle == "range" ? parseRange(rawSection["range"]) : nil,
                style: style,
                field: field
            ))
        }
        return sections
    }

    /// v19 多行输入框：id 必填，长度上限不超过 sheetInputLimit
    private static func parseField(_ raw: JSValue?) -> MapChromeSheetField? {
        guard let object = raw as? JSObject, let id = clip(object["id"], 32) else { return nil }
        let requested = (object["maxLength"] as? NSNumber)?.intValue ?? sheetInputLimit
        let maxLength = Swift.max(1, Swift.min(sheetInputLimit, requested))
        return MapChromeSheetField(
            id: id,
            value: String(((object["value"] as? String) ?? "").prefix(maxLength)),
            placeholder: clip(object["placeholder"], 60),
            maxLength: maxLength,
            disabled: (object["disabled"] as? Bool) ?? false,
            singleLine: (object["singleLine"] as? Bool) ?? false
        )
    }

    /// v15 双头拉杆：数值不合法时丢弃整段
    private static func parseRange(_ raw: JSValue?) -> MapChromeSheetRange? {
        guard let object = raw as? JSObject else { return nil }
        func int(_ key: String) -> Int? { (object[key] as? NSNumber)?.intValue }
        guard let min = int("min"), let max = int("max"), max > min else { return nil }
        let step = Swift.max(1, Swift.min(int("step") ?? 1, max - min))
        var low = Swift.min(max, Swift.max(min, int("low") ?? min))
        var high = Swift.min(max, Swift.max(min, int("high") ?? max))
        if low > high { swap(&low, &high) }
        let labels = ((object["labels"] as? JSArray) ?? []).compactMap { $0 as? String }.map { String($0.prefix(20)) }
        return MapChromeSheetRange(
            id: clip(object["id"], 24) ?? "range",
            min: min, max: max, step: step, low: low, high: high,
            labels: labels,
            valueFormat: clip(object["valueFormat"], 20) ?? "%d",
            noMin: clip(object["noMin"], 12) ?? "",
            noMax: clip(object["noMax"], 12) ?? "",
            rangeFormat: clip(object["rangeFormat"], 40) ?? "%min - %max"
        )
    }

    private static func parseRows(_ raw: JSValue?, budget: inout Int, titleLimit: Int = 60) -> [MapChromeSheetRow] {
        var rows: [MapChromeSheetRow] = []
        var seen = Set<String>()
        for rawRow in ((raw as? JSArray) ?? []).compactMap({ $0 as? JSObject }) {
            guard budget > 0, let rowId = clip(rawRow["id"], 64), seen.insert(rowId).inserted else { continue }
            budget -= 1
            rows.append(MapChromeSheetRow(
                id: rowId,
                title: clip(rawRow["title"], titleLimit) ?? rowId,
                subtitle: clip(rawRow["subtitle"], 80),
                symbol: clip(rawRow["symbol"], 64),
                tone: rawRow["tone"] as? String,
                disabled: (rawRow["disabled"] as? Bool) ?? false,
                keepsOpen: (rawRow["keepsOpen"] as? Bool) ?? false,
                expands: (rawRow["expands"] as? Bool) ?? false,
                image: skinImage(rawRow["image"]),
                imageTemplate: (rawRow["imageTemplate"] as? Bool) ?? false,
                badge: clip(rawRow["badge"], 8),
                subtitleEmphasis: clip(rawRow["subtitleEmphasis"], 12),
                value: numberValue(rawRow["value"]).flatMap { number -> Double? in
                    number.isFinite ? Double(Swift.min(1, Swift.max(0, number))) : nil
                },
                selected: (rawRow["selected"] as? Bool) ?? false
            ))
        }
        return rows
    }

    /// 分段正文：最多 4 段，标题 40 字、正文 2000 字（行内 Markdown 4000 字）；空正文丢弃
    private static func parseParagraphs(_ raw: JSValue?) -> [MapChromeSheetParagraph] {
        var paragraphs: [MapChromeSheetParagraph] = []
        for (index, rawParagraph) in ((raw as? JSArray) ?? []).compactMap({ $0 as? JSObject }).enumerated() {
            guard paragraphs.count < 4,
                  let text = clip(rawParagraph["text"], 2000)?.trimmingCharacters(in: .whitespacesAndNewlines), !text.isEmpty else { continue }
            paragraphs.append(MapChromeSheetParagraph(
                id: clip(rawParagraph["id"], 32) ?? "paragraph-\(index)",
                title: clip(rawParagraph["title"], 40),
                text: text,
                markdown: clip(rawParagraph["markdown"], 4000)
            ))
        }
        return paragraphs
    }

    /// 图片只接受 https（App 内网页资源均为公网 HTTPS），每组最多 12 张、最多 4 组。
    /// thumbnails 可选，与 images 逐项对应；缺失或无效的项回退为原图
    private static func parseGallery(_ raw: JSValue?) -> [MapChromeSheetGallery] {
        var groups: [MapChromeSheetGallery] = []
        let rawGroups = ((raw as? JSArray) ?? []).compactMap { $0 as? JSObject }
        for (index, rawGroup) in rawGroups.prefix(4).enumerated() {
            let rawThumbnails = (rawGroup["thumbnails"] as? JSArray) ?? []
            var images: [URL] = []
            var thumbnails: [URL] = []
            for (position, value) in ((rawGroup["images"] as? JSArray) ?? []).enumerated() {
                guard images.count < 12, let image = httpsURL(value) else { continue }
                images.append(image)
                thumbnails.append(position < rawThumbnails.count ? (httpsURL(rawThumbnails[position]) ?? image) : image)
            }
            guard !images.isEmpty else { continue }
            groups.append(MapChromeSheetGallery(
                id: clip(rawGroup["id"], 32) ?? "gallery-\(index)",
                title: clip(rawGroup["title"], 40),
                images: images,
                thumbnails: thumbnails
            ))
        }
        return groups
    }

    /// 皮肤图片：App 包内网页资源（capacitor:）、开发时的 http(s)，或 PNG / JPEG / WebP / GIF 的 base64 data URL；不带凭据
    private static func skinImage(_ value: JSValue?) -> String? {
        guard let text = value as? String, !text.isEmpty, text.count <= skinImageLimit else { return nil }
        if text.hasPrefix("data:") {
            let allowed = ["data:image/png;base64,", "data:image/jpeg;base64,", "data:image/webp;base64,", "data:image/gif;base64,"]
            return allowed.contains(where: { text.hasPrefix($0) }) ? text : nil
        }
        guard text.count <= 2048, let url = URL(string: text), let scheme = url.scheme?.lowercased(),
              ["capacitor", "https", "http"].contains(scheme), url.host != nil, url.user == nil, url.password == nil else { return nil }
        return text
    }

    private static func numberValue(_ value: JSValue?) -> CGFloat? {
        if let number = value as? NSNumber { return CGFloat(number.doubleValue) }
        if let number = value as? Double { return CGFloat(number) }
        if let number = value as? Int { return CGFloat(number) }
        return nil
    }

    /// 皮肤装饰：只收有图片的项，尺寸按网页同样的范围截断
    private static func parseSkin(_ raw: JSObject?) -> MapChromeSkin {
        var skin = MapChromeSkin()
        guard let raw else { return skin }
        func decor(_ key: String) -> MapChromeSkinDecor? {
            guard let object = raw[key] as? JSObject, let image = skinImage(object["image"]) else { return nil }
            func value(_ name: String, _ fallback: CGFloat, _ range: ClosedRange<CGFloat>) -> CGFloat {
                guard let parsed = numberValue(object[name]), parsed.isFinite else { return fallback }
                return min(range.upperBound, max(range.lowerBound, parsed))
            }
            return MapChromeSkinDecor(
                image: image,
                width: value("width", 40, 1...200),
                height: value("height", 40, 1...200),
                x: value("x", 0, -200...200),
                y: value("y", 0, -200...200),
                scale: value("scale", 1.3, 1...2)
            )
        }
        skin.avatarFrame = decor("avatarFrame")
        skin.ornamentStart = decor("ornamentStart")
        skin.ornamentEnd = decor("ornamentEnd")
        skin.pedestal = decor("pedestal")
        if let hex = raw["selectedColor"] as? String, hex.count == 7 { skin.selectedColor = UIColor(cssHex: hex) }
        return skin
    }

    private static func httpsURL(_ value: JSValue?) -> URL? {
        guard let text = value as? String, text.count <= 2048, let url = URL(string: text),
              url.scheme?.lowercased() == "https", url.host != nil, url.user == nil, url.password == nil else { return nil }
        return url
    }

    private static func clip(_ value: JSValue?, _ limit: Int) -> String? {
        guard let text = value as? String, !text.isEmpty else { return nil }
        return String(text.prefix(limit))
    }

    private func emit(_ event: String, _ type: String, _ data: [String: Any]) {
        guard let model = model, let sessionId = model.sessionId else { return }
        var payload = data
        payload["sessionId"] = sessionId
        payload["ownerId"] = model.ownerId ?? ""
        payload["type"] = type
        notifyListeners(event, data: payload)
    }

    private func handleTap(_ item: MapChromeItem) {
        guard let model = model, let sessionId = model.sessionId, NativeMapChromePlugin.allowedActions.contains(item.id) else { return }
        eventSeq += 1
        let eventId = "\(sessionId)-\(eventSeq)"
        if item.opensOverlay {
            // 先本地收起，避免原生控件盖住即将打开的网页浮层
            model.suspended = true
            pendingAction = (eventId, Date().addingTimeInterval(NativeMapChromePlugin.ackTimeout))
            scheduleLayout()
        }
        notifyListeners("action", data: [
            "sessionId": sessionId,
            "ownerId": model.ownerId ?? "",
            "revision": model.revision,
            "eventId": eventId,
            "actionId": item.id
        ])
    }

    private func startHealthTimer() {
        healthTimer?.invalidate()
        let timer = Timer(timeInterval: 1, repeats: true) { [weak self] _ in
            self?.checkHealth()
        }
        RunLoop.main.add(timer, forMode: .common)
        healthTimer = timer
    }

    private func checkHealth() {
        guard let model = model, let sessionId = model.sessionId else { return }
        let now = Date()
        if let pending = pendingAction, now > pending.deadline {
            // 超时未收到回执：恢复控件（若网页确实打开了浮层，会随后再次 suspend）
            pendingAction = nil
            model.suspended = false
            scheduleLayout()
        }
        guard appActive, UIApplication.shared.applicationState == .active else { return }
        if now.timeIntervalSince(lastHeartbeat) > NativeMapChromePlugin.healthTimeout {
            // 网页失去响应：先收起并禁用原生层，再通知网页恢复后重新握手
            tearDown()
            notifyListeners("sessionLost", data: ["sessionId": sessionId, "reason": "heartbeat-timeout"])
        }
    }

    private func scheduleLayout() {
        layoutWorkItem?.cancel()
        let work = DispatchWorkItem { [weak self] in self?.emitLayout() }
        layoutWorkItem = work
        DispatchQueue.main.asyncAfter(deadline: .now() + 0.06, execute: work)
    }

    /// 更多功能开始拖动、展开 / 收起：下一轮主循环立即回传布局（网页的小伙伴要赶在工具栏上沿之前起飞），不走 60ms 防抖。
    /// 同一轮里的几处变化（松手时拖动结束与展开）合并成一次，网页不会先看到“收起”再看到“展开”。
    private func scheduleDrawerMotion() {
        guard !drawerMotionPending else { return }
        drawerMotionPending = true
        DispatchQueue.main.async { [weak self] in
            guard let self else { return }
            self.drawerMotionPending = false
            self.layoutWorkItem?.cancel()
            self.emitLayout()
        }
    }

    /// 回传占用区域：坐标换算为 WebView 视口的 CSS 像素（原生点 → WebView 坐标 → 除以缩放）
    private func emitLayout() {
        guard let model = model, let sessionId = model.sessionId, let geometry = geometryProvider?() else { return }
        let (host, webView) = geometry
        let zoom = max(webView.scrollView.zoomScale, 0.01)
        func css(_ rect: CGRect) -> [String: Any] {
            let converted = host.convert(rect, to: webView)
            return [
                "x": Double(converted.minX / zoom),
                "y": Double(converted.minY / zoom),
                "width": Double(converted.width / zoom),
                "height": Double(converted.height / zoom)
            ]
        }
        let viewportHeight = webView.bounds.height / zoom
        var bottomOccupied: Double = 0
        if let toolbar = model.frames["toolbar"] {
            let top = host.convert(toolbar, to: webView).minY / zoom
            bottomOccupied = Double(max(0, viewportHeight - top))
        }
        var slots: [[String: Any]] = []
        for (id, rect) in model.frames {
            if id == "card" && model.inlineCard == nil { continue }
            if id == "searchField" && !model.searchExpanded { continue }
            if id == "searchResults" && model.presentedSearchResults == nil { continue }
            var entry = css(rect)
            entry["id"] = id
            slots.append(entry)
        }
        let insets = webView.safeAreaInsets
        var payload: [String: Any] = [
            "sessionId": sessionId,
            "coordinateSpace": "webview-css",
            "showing": model.isShowing,
            "occupiedRects": model.interactiveRects.map(css),
            "slots": slots,
            "bottomOccupied": bottomOccupied,
            // 更多功能：展开时工具栏上沿比占位高 height；拖动中 dragging 为真（还没决定展开或收起）
            "drawer": [
                "open": model.drawerOpen,
                "dragging": model.drawerDragging && model.drawerAvailable,
                "height": Double(model.drawerContentHeight / zoom)
            ] as [String: Any],
            "viewport": ["width": Double(webView.bounds.width / zoom), "height": Double(viewportHeight)],
            "safeArea": [
                "top": Double(insets.top / zoom),
                "right": Double(insets.right / zoom),
                "bottom": Double(insets.bottom / zoom),
                "left": Double(insets.left / zoom)
            ]
        ]
        if model.layout.isPad {
            payload["tablet"] = ["side": model.layout.isSide]
        }
        if let tour = model.tour {
            // 指引目标的位置在 slots 的 "tour" 里；step 让网页只认领当前一步的位置
            payload["tour"] = ["step": tour.step, "drawerOpen": model.drawerOpen] as [String: Any]
        }
        notifyListeners("layout", data: payload)
    }

    private func accessibilitySnapshot() -> [String: Any] {
        return [
            "voiceOver": UIAccessibility.isVoiceOverRunning,
            "reduceMotion": UIAccessibility.isReduceMotionEnabled,
            "reduceTransparency": UIAccessibility.isReduceTransparencyEnabled,
            "increaseContrast": UIAccessibility.isDarkerSystemColorsEnabled,
            "contentSize": UIApplication.shared.preferredContentSizeCategory.rawValue
        ]
    }
}
