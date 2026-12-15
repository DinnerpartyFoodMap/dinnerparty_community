import UIKit
import SwiftUI
import Combine

/// 原生地图控件的一个按钮快照（由网页按白名单下发，原生不执行任意脚本）。
struct MapChromeItem: Identifiable, Equatable {
    /// 动作 id，必须属于 NativeMapChromePlugin.allowedActions
    let id: String
    var title: String
    var symbol: String
    var selected: Bool
    var disabled: Bool
    var busy: Bool
    var badge: String?
    var avatarURL: String?
    /// "toolbar"（底部工具栏）、"floating"（列表 / 地图切换、筛选、定位，共用一个竖向圆角矩形）或 "account"（右下独立头像）
    var placement: String
    /// "accent" / "danger" / nil
    var tone: String?
    /// 点击后会打开网页浮层：原生先本地收起，等待网页回执
    var opensOverlay: Bool
    /// 皮肤图标（v8）：有时代替 SF Symbol，加载不到时仍显示 symbol
    var image: String? = nil
    /// 皮肤图标按单色处理（跟随前景色，浅色 / 深色模式自动适配）
    var imageTemplate = false
}

/// 底部搜索栏状态（网页下发）。展开后工具栏变为原生输入框。
/// 输入文本以原生为准：用户输入立即生效并回传网页；网页只在 textVersion 变化时覆盖（选中建议、清空等），
/// 避免回声打断输入法组字。
struct MapChromeSearch: Equatable {
    var expanded = false
    var placeholder = "搜索"
    var hint = "按回车搜索已收录的地点"
    var busyLabel = "正在搜索"
    var busy = false
    var text = ""
    var textVersion = 0
    /// 焦点请求：每个 token 只执行一次
    var focusToken = 0
    var focus = false
    var results: MapChromeSearchResults?
}

struct MapChromeSearchResults: Equatable {
    let token: Int
    let entries: [MapChromeSearchResult]
}

struct MapChromeSearchResult: Identifiable, Equatable {
    enum Kind: String {
        case heading, message, loading, error, button, place, recommendation
    }

    let id: String
    let kind: Kind
    let title: String
    let subtitle: String?
    let detail: String?
    let badge: String?
    let reason: String?
    let disabled: Bool
    let trackExposure: Bool
}

/// 原生面板（系统 sheet）的一行：只做展示，点按后把 id 交给网页处理
struct MapChromeSheetRow: Identifiable, Equatable {
    let id: String
    var title: String
    var subtitle: String?
    var symbol: String?
    /// "danger" / "muted" / "warning" / "accent" / nil
    var tone: String?
    var disabled: Bool
    /// 点按后面板不收起（地点卡片的操作按钮：网页浮层打开期间面板暂时让位，关闭后回来）
    var keepsOpen: Bool
    /// 点按只在原生侧展开 / 收起地点卡片（“详情”），不回传网页
    var expands: Bool
    /// 皮肤图标（v8，地点卡片的操作按钮、评价表情、更多功能）
    var image: String? = nil
    var imageTemplate = false
    /// v12：行尾的小红点（"dot"）或小标签（如“未通过”）
    var badge: String? = nil
    /// 地点卡片副标题内单独强调的预测分。
    var subtitleEmphasis: String? = nil
    /// v19 分布条的长度（0–1，评价分布）
    var value: Double? = nil
    /// v19 选项格（grid）里的当前选中项（自己的评价）
    var selected = false
}

/// v19 面板里的输入框（打卡的补充描述为多行，筛选的标签搜索为单行 singleLine）：文字以原生为准，每次改动经 sheet 事件 type "input" 回传网页；
/// 网页下发的 value 只在面板（sheetId#token）新建时用作初始值，避免回声打断输入法组字
struct MapChromeSheetField: Equatable {
    let id: String
    var value: String
    var placeholder: String?
    var maxLength: Int
    var disabled: Bool
    /// 单行输入（地图筛选的标签搜索框）；默认多行
    var singleLine: Bool = false
}

struct MapChromeSheetSection: Identifiable, Equatable {
    let id: String
    var title: String?
    var footer: String?
    /// 脚注样式（备案链接等次要信息）
    var footnote: Bool
    /// v14 标签样式：行画成可换行的标签（地图筛选），tone 为 include / exclude / accent 时着色，link 为无边框文字
    var chips: Bool = false
    /// v16 下拉菜单（地图筛选的省 / 市 / 区）：行是选项，tone "accent" 为当前选中；点选回传行 id，面板不收起
    var menu: Bool = false
    var rows: [MapChromeSheetRow]
    /// v15 双头拉杆（地图筛选的人均）
    var range: MapChromeSheetRange? = nil
    /// v19 其余样式："stat"（评价档位大字）、"note"（提示块）、"bars"（分布条）、"grid"（两列选项格）、
    /// "input"（多行输入框，见 field）、"photos"（缩略图行）；其他为 "list"
    var style: String = "list"
    var field: MapChromeSheetField? = nil
}

/// v15 双头拉杆：整数范围；松手回传行 id "<id>:range:<低>:<高>"。
/// 文案由网页下发：valueFormat 里 %d 为数值，rangeFormat 里 %min / %max 为两端；拉到头显示 noMin / noMax
struct MapChromeSheetRange: Equatable {
    let id: String
    let min: Int
    let max: Int
    let step: Int
    let low: Int
    let high: Int
    let labels: [String]
    let valueFormat: String
    let noMin: String
    let noMax: String
    let rangeFormat: String

    func text(_ value: Int, lower: Bool) -> String {
        if lower && value <= min { return noMin }
        if !lower && value >= max { return noMax }
        return valueFormat.replacingOccurrences(of: "%d", with: String(value))
    }

    func rangeText(low: Int, high: Int) -> String {
        rangeFormat
            .replacingOccurrences(of: "%min", with: text(low, lower: true))
            .replacingOccurrences(of: "%max", with: text(high, lower: false))
    }
}

/// 地点卡片展开后的一组图片（外观、菜单）。thumbnails 与 images 逐项对应：方块用缩略图，大图用原图
struct MapChromeSheetGallery: Identifiable, Equatable {
    let id: String
    var title: String?
    var images: [URL]
    var thumbnails: [URL]
}

/// 卡片全屏详情里的一段正文（展会简介、展会信息）
struct MapChromeSheetParagraph: Identifiable, Equatable {
    let id: String
    var title: String?
    /// 纯文本（去掉 Markdown 标记）；markdown 解析失败或旧网页没有下发时显示
    var text: String
    /// 行内 Markdown（网页 markdownToNativeInline 生成，块级结构已展开、HTML 已转义）
    var markdown: String? = nil
}

/// 网页下发的面板快照。token 每次打开递增：用户关闭后，同一 token 的旧快照不会再弹出。
struct MapChromeSheet: Identifiable, Equatable {
    let sheetId: String
    let token: Int
    var title: String
    var subtitle: String?
    /// 卡片展开（全屏详情）时代替 subtitle 的几行副标题（地点卡片：“评分（人数） | 人均”与标签）；为空时仍显示 subtitle
    var subtitleExpanded: [String] = []
    /// 加载中 / 出错 / 空列表时的提示
    var message: String?
    /// "loading" / "danger" / nil
    var messageTone: String?
    /// "fit"：菜单 / 随机美食，"list"：列表（共用右侧按钮的伸缩玻璃外壳，超出时滚动）；
    /// "card"：地点卡片，两段停靠（摘要 / 全屏详情），摘要高度时地图仍可拖动、点选
    var style: String
    /// 卡片左上角的圆钮（分享）
    var leading: MapChromeSheetRow?
    /// 正文（地点简介，展开后完整显示）
    var detail: String?
    /// 正文的行内 Markdown（网页 markdownToNativeInline 生成，块级结构已展开、HTML 已转义）；有时代替 detail 显示
    var detailMarkdown: String?
    /// 正文下方的次要信息（地址）
    var caption: String?
    /// 标题左侧的图标（展会图标，https）；有 leading 圆钮时不显示
    var image: URL?
    /// 分段正文：有内容时代替 detail 的“简介”一段（展会）
    var paragraphs: [MapChromeSheetParagraph]
    /// 横排操作按钮（地点卡片：导航、收藏、编辑……），等宽
    var actions: [MapChromeSheetRow]
    var sections: [MapChromeSheetSection]
    var gallery: [MapChromeSheetGallery]
    /// 地点卡片右上角关闭钮的皮肤图标（v8）
    var closeImage: String? = nil
    var closeImageTemplate = false
    /// 可点的副标题 / 地址行（v9，展会地点）：点按与行相同，回传行 id；行标题用作读屏标签
    var subtitleAction: MapChromeSheetRow? = nil
    var captionAction: MapChromeSheetRow? = nil
    var detailFooterAction: MapChromeSheetRow? = nil
    /// 正文上方的一行小字按钮（“显示翻译”），译文由网页直接换进 detail / detailMarkdown
    var detailAction: MapChromeSheetRow? = nil
    /// 列表打开时滚到这一行（收藏：从店卡回来时停在原来的位置）
    var focusRow: String? = nil
    /// v19 提交中（打卡）：关闭钮、下滑与点地图都不关闭面板
    var locked = false

    var id: String { "\(sheetId)#\(token)" }
    var isCard: Bool { style == "card" }
    /// 操作按钮画成并排的胶囊按钮（随机美食、评价、打卡），其余面板画成分组行
    var capsuleActions: Bool { ["random", "rating", "checkIn"].contains(sheetId) }
    /// 展会名可能很长（最多 80 字）：卡片标题放不下时来回滚动；地点卡片仍是缩小后截断
    var scrollsTitle: Bool { sheetId == "exhibition" }
    /// 多活动共用网页入口；原生卡片在摘要中直接显示所选活动的时间。
    /// 沿用已有 paragraphs 字段，旧 App 仍可在展开详情后看到时间。
    var exhibitionTime: MapChromeSheetParagraph? {
        guard sheetId == "exhibition" else { return nil }
        return paragraphs.first { $0.id == "event-time" && !$0.text.isEmpty }
    }
}

/// 底部工具栏上滑展开的“更多功能”（网页下发；点按回传行 id）
struct MapChromeDrawer: Equatable {
    var sections: [MapChromeSheetSection]

    var isEmpty: Bool { sections.allSatisfy { $0.rows.isEmpty } }
}

struct MapChromeTheme: Equatable {
    var primary: UIColor = UIColor(red: 0.886, green: 0.471, blue: 0.624, alpha: 1)
    var onPrimary: UIColor = .white
    var dark: Bool = false
}

/// 皮肤装饰图片（v8）：工具栏两端装饰（以工具栏左上 / 右上角为原点，x 向内、y 向下）、选中底座（y 为相对按钮中心的下移）、
/// 头像框（比头像大 scale 倍）。尺寸单位为点。
struct MapChromeSkinDecor: Equatable {
    var image: String
    var width: CGFloat = 40
    var height: CGFloat = 40
    var x: CGFloat = 0
    var y: CGFloat = 0
    var scale: CGFloat = 1.3
}

/// 网页下发的皮肤（已按当前浅色 / 深色模式取值，切换时随下一次快照更新）。
/// 只有图标与装饰：液态玻璃的底色、底纹与边框始终是系统材质，保持通透。
struct MapChromeSkin: Equatable {
    var avatarFrame: MapChromeSkinDecor?
    var ornamentStart: MapChromeSkinDecor?
    var ornamentEnd: MapChromeSkinDecor?
    var pedestal: MapChromeSkinDecor?
    /// 工具栏选中按钮的图标与文字颜色；nil 时与其他按钮相同（主文字色）
    var selectedColor: UIColor?
}

/// 操作指引（v10）：网页的指引打开时下发当前一步要指出的控件。
/// 指引期间原生控件照常显示但不接收触摸（交给网页的指引层）；目标画高亮圈并回传位置（frames["tour"]），其余控件内容变暗。
struct MapChromeTour: Equatable {
    static let drawerTarget = "drawer"
    /// 指引的步骤 id：随布局回传，网页只认领与当前一步相同的位置
    var step: String
    /// drawer 为假：按钮 id，或 "drawer"（上滑展开更多功能的示意，可以拖动工具栏练习）；
    /// drawer 为真：更多功能里的一行 id。nil 时只变暗（欢迎页）
    var target: String?
    /// 展开更多功能
    var drawer: Bool

    var swipeHint: Bool { !drawer && target == Self.drawerTarget }
}

/// 网页、插件与 SwiftUI 共享的状态。只在主线程读写。
final class MapChromeModel: ObservableObject {
    @Published private(set) var layout = NativeMapLayout(size: .zero)
    @Published private(set) var safeTop: CGFloat = 0

    func updateLayout(size: CGSize, safeTop: CGFloat) {
        if self.safeTop != safeTop { self.safeTop = safeTop }
        guard layout.size != size else { return }
        layout = NativeMapLayout(size: size)
        onPresentationChange?()
    }

    @Published private(set) var items: [MapChromeItem] = []
    @Published private(set) var theme = MapChromeTheme() {
        didSet { onPresentationChange?() }
    }
    /// 住民的「原生玻璃按钮」偏好（v17）：只在 iOS 26 起作用，关掉或更早的系统用 regularMaterial（环境值 chromeGlass）
    @Published var glass = true
    /// 主题皮肤的装饰（头像框、两端装饰、选中底座、选中色）；图标在各按钮 / 行自己的 image 里
    @Published private(set) var skin = MapChromeSkin()
    /// 网页请求显示（attach 后默认隐藏，resume 后显示）
    @Published var visible = false {
        didSet {
            if !visible { drawerExpanded = false }
            onPresentationChange?()
        }
    }
    /// 网页浮层接管或等待动作回执时收起并禁用
    @Published var suspended = false {
        didSet {
            if suspended { drawerExpanded = false }
            onPresentationChange?()
        }
    }
    /// 浮动按钮组底边与工具栏顶边的间距（pt）
    @Published var floatingGap: CGFloat = 14
    @Published private(set) var search = MapChromeSearch() {
        didSet { if sheet?.isCard == true { onPresentationChange?() } }
    }
    /// 输入框当前文本
    @Published private(set) var searchText = ""
    /// 搜索输入框正在输入（有焦点）：此时面板让位
    @Published private(set) var searchFieldFocused = false {
        didSet { if sheet?.isCard == true { onPresentationChange?() } }
    }
    /// 已执行的焦点请求；控件因浮层收起后重新出现时不会再次弹出键盘
    var appliedFocusToken = 0
    private var appliedTextVersion: Int?
    private var focusBaselinePending = true

    static let searchTextLimit = 100

    /// 网页当前要求显示的面板（nil 表示关闭）
    @Published private(set) var sheet: MapChromeSheet? {
        didSet { onPresentationChange?() }
    }
    /// 最近一次的面板内容：关闭动画期间保持显示，不会闪成空白
    @Published private(set) var sheetContent: MapChromeSheet?
    /// 用户已在原生侧关闭（选择或下滑）的面板 token
    @Published private(set) var dismissedSheetToken: Int? {
        didSet { onPresentationChange?() }
    }
    /// 地点卡片摘要（标题 + 操作按钮）的高度：决定卡片第一段的停靠高度
    private(set) var cardSummaryHeight: CGFloat = 200
    /// 地点卡片当前停在全屏详情（由面板呈现器按系统停靠位置同步）
    @Published var cardExpanded = false

    /// 底部工具栏上滑后的“更多功能”
    @Published private(set) var drawer: MapChromeDrawer?
    @Published private(set) var drawerExpanded = false {
        didSet {
            guard drawerExpanded != oldValue else { return }
            onFramesChanged?()
            onDrawerMotion?()
        }
    }
    /// 手指正在拖动工具栏（展开或收起更多功能）。与展开状态、内容高度一起随布局回传（layout.drawer），网页的小伙伴据此起飞、落下
    private(set) var drawerDragging = false
    /// 更多功能内容的高度（pt）：完全展开时工具栏上沿升高这么多。是几何信息，与会话无关，reset 不清空
    private(set) var drawerContentHeight: CGFloat = 0
    /// 操作指引（nil 表示没有进行中的指引）；指引期间面板让位
    @Published private(set) var tour: MapChromeTour? {
        didSet { onPresentationChange?() }
    }
    /// 网页下发的固定文案（读屏标签等），缺失时用中文兜底
    @Published var labels: [String: String] = [:]

    func text(_ key: String, _ fallback: String) -> String {
        guard let value = labels[key], !value.isEmpty else { return fallback }
        return value
    }

    var sessionId: String? {
        didSet { onPresentationChange?() }
    }
    var ownerId: String?
    var revision = 0
    var hostReady = false

    /// 控件在宿主视图坐标系中的位置，用于点击穿透与回传占用区域
    private(set) var frames: [String: CGRect] = [:]

    var onTap: ((MapChromeItem) -> Void)?
    /// 搜索输入事件：type 为 input / submit / focus / close
    var onSearchEvent: ((String, [String: Any]) -> Void)?
    /// 面板事件：type 为 select / dismiss
    var onSheetEvent: ((String, [String: Any]) -> Void)?
    /// 更多功能事件：type 为 select
    var onDrawerEvent: ((String, [String: Any]) -> Void)?
    var onFramesChanged: (() -> Void)?
    /// 更多功能开始 / 停止拖动、展开 / 收起或内容高度变化：插件立即回传布局，不等防抖
    var onDrawerMotion: (() -> Void)?
    /// 面板是否应当显示可能变化：由 FoodMapBridgeViewController 的面板呈现器对账（与会话无关，reset 不清空）
    var onPresentationChange: (() -> Void)?
    /// 卡片摘要高度变化：重新计算第一段停靠高度
    var onSheetMetricsChange: (() -> Void)?

    var isShowing: Bool { sessionId != nil && visible && !suspended }

    var toolbarItems: [MapChromeItem] { items.filter { $0.placement == "toolbar" } }
    var floatingItems: [MapChromeItem] { items.filter { $0.placement == "floating" } }
    var accountItem: MapChromeItem? { items.first { $0.placement == "account" } }
    var searchExpanded: Bool { search.expanded && !toolbarItems.isEmpty }
    /// 网页刚请求聚焦、视图尚未执行：展开的第一帧就按输入中布局，不先闪出返回圆钮
    var hasPendingFocusRequest: Bool { search.focus && search.focusToken != appliedFocusToken }

    var presentedSearchResults: MapChromeSearchResults? {
        guard isShowing, tour == nil, searchExpanded, searchTextForBridge == search.text else { return nil }
        return search.results
    }

    /// 应当弹出的面板：网页要求显示、且这一次没有被用户关闭。
    /// 网页浮层打开时（控件收起）面板也暂时让位，否则会盖住网页浮层；浮层关闭后重新出现。操作指引期间同样让位。
    var presentedSheet: MapChromeSheet? {
        guard isShowing, tour == nil, let sheet, sheet.token != dismissedSheetToken else { return nil }
        return sheet
    }

    /// 地点与展会共用卡片。iPad 在地图上就地展开，窄窗口由系统面板承载。
    var presentedCard: MapChromeSheet? {
        guard let sheet = presentedSheet, sheet.isCard else { return nil }
        // 搜索期间从悬浮卡切到系统面板，也不能让之前选中的地点覆盖输入框和结果。
        if UIDevice.current.userInterfaceIdiom == .pad && searchExpanded
            && (searchFieldFocused || presentedSearchResults != nil) { return nil }
        return sheet
    }

    var inlineCard: MapChromeSheet? {
        layout.isPad ? presentedCard : nil
    }

    /// 住民菜单、我的收藏、随机美食、从店卡打开的评价与打卡等：浮在工具栏上方的独立玻璃面板。
    /// 搜索时只在输入中或结果框显示时让位：选中搜索结果后打开的店卡仍要能打开评价、打卡，
    /// 否则网页以为面板开着，店卡不再出现，点其他标记也打不开。
    var presentedPanel: MapChromeSheet? {
        if searchExpanded && (searchFieldFocused || presentedSearchResults != nil) { return nil }
        guard let sheet = presentedSheet, !sheet.isCard else { return nil }
        return sheet
    }

    /// iPad 的筛选从右上角按钮组展开，横屏时可以同时看左侧的列表
    var cornerPanel: MapChromeSheet? {
        layout.isPad && presentedPanel?.sheetId == "filter" ? presentedPanel : nil
    }

    /// iPad 工具栏上方那一列的内容：卡片，或筛选以外的面板（同一时间只有一个）
    var columnSheet: MapChromeSheet? {
        guard layout.isPad, cornerPanel == nil else { return nil }
        return inlineCard ?? presentedPanel
    }

    /// 搜索输入或结果框占用了工具栏上方的位置
    var searchCoversColumn: Bool { searchExpanded && (searchFieldFocused || presentedSearchResults != nil) }

    /// 可以上滑展开更多功能：有内容、未在搜索、没有面板盖住工具栏
    var drawerAvailable: Bool {
        guard isShowing, !searchExpanded, presentedSheet == nil, let drawer else { return false }
        return !drawer.isEmpty
    }

    /// 用户展开，或操作指引正在介绍更多功能里的一项
    var drawerOpen: Bool { (drawerExpanded || tour?.drawer == true) && drawerAvailable }

    func isTourTarget(item id: String) -> Bool { tour.map { !$0.drawer && $0.target == id } ?? false }
    func isTourTarget(row id: String) -> Bool { tour.map { $0.drawer && $0.target == id } ?? false }

    func reset(session: String?, owner: String?) {
        sessionId = session
        ownerId = owner
        revision = 0
        visible = false
        suspended = false
        items = []
        search = MapChromeSearch()
        searchText = ""
        appliedTextVersion = nil
        appliedFocusToken = 0
        focusBaselinePending = true
        sheet = nil
        dismissedSheetToken = nil
        cardExpanded = false
        drawer = nil
        drawerExpanded = false
        tour = nil
        skin = MapChromeSkin()
        // frames 是占位视图的几何信息，与会话无关，不清空：
        // 占位位置不变时 SwiftUI 不会再次回调，清空后新会话就拿不到工具栏位置（浮动按钮的过期位置由 apply 按 id 剔除）
        onFramesChanged?()
    }

    func apply(items next: [MapChromeItem], theme nextTheme: MapChromeTheme, floatingGap gap: CGFloat?,
               search nextSearch: MapChromeSearch?, sheet nextSheet: MapChromeSheet?, drawer nextDrawer: MapChromeDrawer?,
               skin nextSkin: MapChromeSkin, tour nextTour: MapChromeTour?) {
        if items != next { items = next }
        if skin != nextSkin { skin = nextSkin }
        if sheet?.id != nextSheet?.id { cardExpanded = false }
        if sheet != nextSheet { sheet = nextSheet }
        if let nextSheet, sheetContent != nextSheet { sheetContent = nextSheet }
        if theme != nextTheme { theme = nextTheme }
        if let gap, gap != floatingGap { floatingGap = gap }
        if drawer != nextDrawer { drawer = nextDrawer }
        if let nextSearch {
            // 新会话的首个状态只记录基线，不执行握手前遗留的焦点请求
            if focusBaselinePending {
                appliedFocusToken = nextSearch.focusToken
                focusBaselinePending = false
            }
            if appliedTextVersion != nextSearch.textVersion {
                appliedTextVersion = nextSearch.textVersion
                if searchText != nextSearch.text { searchText = nextSearch.text }
            }
            if search != nextSearch { search = nextSearch }
        }
        if tour != nextTour {
            let retarget = tour?.target != nextTour?.target || tour?.drawer != nextTour?.drawer
            tour = nextTour
            if retarget {
                // 换了要指出的控件：旧位置作废（新目标出现时重新回传）；练习时用户展开的更多功能收起，是否展开由指引决定
                frames.removeValue(forKey: "tour")
                drawerExpanded = false
            }
        }
        if drawerExpanded && !drawerAvailable { drawerExpanded = false }
        let ids = Set(next.map(\.id)).union(["toolbar", "floating", "drawer", "panel", "card", "tour", "searchField", "searchResults"])
        let pruned = frames.filter { ids.contains($0.key) }
        if pruned.count != frames.count {
            frames = pruned
            onFramesChanged?()
        }
    }

    func setFrame(_ id: String, _ rect: CGRect) {
        if frames[id] == rect { return }
        frames[id] = rect
        // 更多功能、菜单面板展开或拖动时每帧都在变，但不影响回传网页的占用区域
        if id != "drawer" && id != "panel" { onFramesChanged?() }
    }

    func clearFrame(_ id: String) {
        if frames.removeValue(forKey: id) != nil { onFramesChanged?() }
    }

    /// 回传网页的占用区域（地图安全区依据）：可见控件的实际外框（禁用按钮同样占用，消费触摸而不执行动作）。
    /// 展开的更多功能、菜单面板只是临时浮层，不改变地图安全区。
    var interactiveRects: [CGRect] {
        guard isShowing else { return [] }
        var rects: [CGRect] = []
        if !toolbarItems.isEmpty, let toolbar = frames["toolbar"] { rects.append(toolbar) }
        // 搜索展开或菜单面板打开时浮动按钮让位，不再占用；更多功能展开时浮动按钮停在抽屉上方，仍可点按。
        // iPad 的按钮组在右上角，只有筛选展开时让位
        if !searchExpanded && (layout.isPad ? cornerPanel == nil : presentedPanel == nil) {
            for item in floatingItems {
                if let rect = frames[item.id] { rects.append(rect) }
            }
        }
        return rects
    }

    /// 宿主视图实际拦截触摸的区域：占用区域加上展开的更多功能与菜单面板。
    /// 操作指引期间触摸都交给网页的指引层，只有“上滑展开更多功能”这一步可以拖动工具栏练习。
    var touchRects: [CGRect] {
        if let tour {
            guard tour.swipeHint, isShowing, !toolbarItems.isEmpty, let toolbar = frames["toolbar"] else { return [] }
            return [toolbar]
        }
        var rects = interactiveRects
        // 地点卡局部避让由网页按 card 槽位处理，不要把整个底图（含地图署名）往上挤。
        if inlineCard != nil, let card = frames["card"] { rects.append(card) }
        if drawerOpen, let drawer = frames["drawer"] { rects.append(drawer) }
        if presentedPanel != nil, let panel = frames["panel"] { rects.append(panel) }
        if presentedSearchResults != nil, let results = frames["searchResults"] { rects.append(results) }
        if let grabber = grabberHitRect { rects.append(grabber) }
        return rects
    }

    /// 拖动条扩大后伸出工具栏上沿的那一截（MapChromeGrabberHitShape）：只占小横条上方 120pt 宽，地图的其余部分照常可拖
    var grabberHitRect: CGRect? {
        guard isShowing, drawerAvailable, !searchExpanded, presentedPanel == nil, let dock = frames["drawer"] else { return nil }
        return CGRect(x: dock.midX - MapChromeGrabberHitShape.width / 2, y: dock.minY - MapChromeGrabberHitShape.rise,
                      width: MapChromeGrabberHitShape.width, height: MapChromeGrabberHitShape.rise)
    }

    func tap(_ item: MapChromeItem) {
        // 面板提交中（v19 打卡）：工具栏和按钮组也不响应，避免换掉面板、打断提交
        guard isShowing, tour == nil, !item.disabled, presentedPanel?.locked != true else { return }
        drawerExpanded = false
        onTap?(item)
    }

    // MARK: - 更多功能（工具栏上滑）

    /// 操作指引期间只有练习上滑的那一步可以展开 / 收起（展开后由网页进入下一步）
    func setDrawerExpanded(_ expanded: Bool) {
        if let tour, !tour.swipeHint { return }
        let next = expanded && drawerAvailable
        if drawerExpanded != next { drawerExpanded = next }
    }

    /// 拖动手势开始 / 结束（含被系统取消）：由视图的 GestureState 同步
    func setDrawerDragging(_ dragging: Bool) {
        guard drawerDragging != dragging else { return }
        drawerDragging = dragging
        onDrawerMotion?()
    }

    func setDrawerContentHeight(_ height: CGFloat) {
        guard abs(drawerContentHeight - height) >= 0.5 else { return }
        drawerContentHeight = height
        onDrawerMotion?()
    }

    func selectDrawerRow(_ row: MapChromeSheetRow) {
        guard drawerOpen, tour == nil, !row.disabled else { return }
        drawerExpanded = false
        onDrawerEvent?("select", ["rowId": row.id])
    }

    // MARK: - 面板

    /// 点按一行：先在本地收起面板（keepsOpen 的操作除外），再把选择交给网页
    func selectSheetRow(_ row: MapChromeSheetRow) {
        guard let sheet = presentedSheet, !row.disabled, !row.expands else { return }
        if !row.keepsOpen { dismissedSheetToken = sheet.token }
        onSheetEvent?("select", ["sheetId": sheet.sheetId, "token": sheet.token, "rowId": row.id])
    }

    /// v15 拉杆松手：面板不收起，回传 "<id>:range:<低>:<高>"
    func selectSheetRange(_ range: MapChromeSheetRange, low: Int, high: Int) {
        guard let sheet = presentedSheet else { return }
        onSheetEvent?("select", ["sheetId": sheet.sheetId, "token": sheet.token, "rowId": "\(range.id):range:\(low):\(high)"])
    }

    /// 用户下滑、点遮罩或关闭按钮；提交中（locked）不关闭
    func dismissSheet() {
        guard let sheet = presentedSheet, !sheet.locked else { return }
        dismissedSheetToken = sheet.token
        onSheetEvent?("dismiss", ["sheetId": sheet.sheetId, "token": sheet.token])
    }

    /// v19 输入框改动：只回传当前面板里存在、可编辑的输入框，文字按 maxLength 截断
    func sendSheetInput(_ field: MapChromeSheetField, text: String) {
        guard let sheet = presentedSheet,
              let current = sheet.sections.compactMap(\.field).first(where: { $0.id == field.id }), !current.disabled else { return }
        onSheetEvent?("input", ["sheetId": sheet.sheetId, "token": sheet.token, "rowId": current.id,
                                "text": String(text.prefix(current.maxLength))])
    }

    func setCardSummaryHeight(_ height: CGFloat) {
        let rounded = height.rounded()
        guard rounded > 0, abs(rounded - cardSummaryHeight) >= 1 else { return }
        cardSummaryHeight = rounded
        onSheetMetricsChange?()
    }

    // MARK: - 搜索输入

    /// JS 按 UTF-16 计搜索长度；比较和回传用同一段文字，避免截断表情后结果框收不起旧查询或打不开新查询。
    private var searchTextForBridge: String {
        let units = searchText.utf16.prefix(Self.searchTextLimit)
        if let last = units.last, (0xD800...0xDBFF).contains(last) {
            return String(decoding: units.dropLast(), as: UTF16.self)
        }
        return String(decoding: units, as: UTF16.self)
    }

    func updateSearchText(_ value: String) {
        let next = String(value.prefix(Self.searchTextLimit))
        guard next != searchText else { return }
        searchText = next
        sendSearch("input", ["text": searchTextForBridge])
    }

    func submitSearch() {
        guard !search.busy, !searchText.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty else { return }
        // 网页按当前模式处理提交：普通模式搜站内，添加地点时默认搜高德。
        sendSearch("submit", ["text": searchTextForBridge])
    }

    func closeSearch() {
        sendSearch("close", [:])
    }

    func sendSearchResult(_ type: String, rowId: String, token: Int) {
        guard let results = presentedSearchResults, results.token == token,
              let row = results.entries.first(where: { $0.id == rowId }), !row.disabled else { return }
        sendSearch(type, ["rowId": rowId, "token": token])
    }

    /// 焦点变化在控件收起时也要回传（输入框随浮层移出层级时会失去焦点）
    func searchFocusChanged(_ focused: Bool) {
        if searchFieldFocused != focused { searchFieldFocused = focused }
        guard sessionId != nil else { return }
        onSearchEvent?("focus", ["focused": focused, "text": searchTextForBridge])
    }

    private func sendSearch(_ type: String, _ data: [String: Any]) {
        guard isShowing, searchExpanded else { return }
        onSearchEvent?(type, data)
    }
}

/// 网页下发的图片地址（皮肤图标与装饰、默认头像）。
/// - App 包里的网页资源（capacitor://localhost/assets/…，Vite 打包在 public/assets；URLSession 读不了 capacitor://）
///   与 base64 data URL（PNG 等位图小图被 Vite 内联）同步读取并缓存；
/// - 开发时的 http(s) 地址交给 AsyncImage。
enum MapChromeSkinImages {
    private static let cache = NSCache<NSString, UIImage>()

    static func local(_ source: String) -> UIImage? {
        let key = source as NSString
        if let cached = cache.object(forKey: key) { return cached }
        var image: UIImage?
        if source.hasPrefix("data:image/"), let comma = source.firstIndex(of: ","),
           source[..<comma].hasSuffix(";base64"),
           let data = Data(base64Encoded: String(source[source.index(after: comma)...])) {
            image = UIImage(data: data, scale: 3)
        } else if let url = URL(string: source), url.scheme == "capacitor", url.path.hasPrefix("/assets/"),
                  !url.pathComponents.contains(".."), let root = Bundle.main.resourceURL {
            image = UIImage(contentsOfFile: root.appendingPathComponent("public" + url.path).path)
        }
        if let image { cache.setObject(image, forKey: key) }
        return image
    }

    static func remote(_ source: String) -> URL? {
        guard let url = URL(string: source), let scheme = url.scheme?.lowercased(), scheme == "https" || scheme == "http" else { return nil }
        return url
    }
}

/// 皮肤图片：有图时显示图片，没有或读不到时显示 fallback（原来的 SF Symbol），缺图、坏图都回到默认样式。
/// template 为真时按单色图标渲染（跟随 foregroundStyle，浅色 / 深色模式自动取色）；否则保持原色。
struct MapChromeSkinImage<Fallback: View>: View {
    let source: String?
    var template = false
    var width: CGFloat? = nil
    var height: CGFloat? = nil
    var alignment: Alignment = .center
    @ViewBuilder var fallback: () -> Fallback

    var body: some View {
        if let source, let image = MapChromeSkinImages.local(source) {
            styled(Image(uiImage: image))
        } else if let source, let url = MapChromeSkinImages.remote(source) {
            AsyncImage(url: url) { phase in
                if let image = phase.image {
                    styled(image)
                } else {
                    fallback()
                }
            }
        } else {
            fallback()
        }
    }

    private func styled(_ image: Image) -> some View {
        image
            .renderingMode(template ? .template : .original)
            .resizable()
            .scaledToFit()
            .frame(width: width, height: height, alignment: alignment)
            .accessibilityHidden(true)
    }
}

extension UIColor {
    /// 解析 #RGB / #RRGGBB / #RRGGBBAA；失败返回 nil
    convenience init?(cssHex: String) {
        var text = cssHex.trimmingCharacters(in: .whitespacesAndNewlines)
        if text.hasPrefix("#") { text.removeFirst() }
        if text.count == 3 { text = text.map { "\($0)\($0)" }.joined() }
        guard text.count == 6 || text.count == 8, let value = UInt64(text, radix: 16) else { return nil }
        let hasAlpha = text.count == 8
        let r = CGFloat((value >> (hasAlpha ? 24 : 16)) & 0xff) / 255
        let g = CGFloat((value >> (hasAlpha ? 16 : 8)) & 0xff) / 255
        let b = CGFloat((value >> (hasAlpha ? 8 : 0)) & 0xff) / 255
        let a = hasAlpha ? CGFloat(value & 0xff) / 255 : 1
        self.init(red: r, green: g, blue: b, alpha: a)
    }
}
