import SwiftUI
import UIKit
import Combine

/// SwiftUI 的 colorScheme 只覆盖内容；Liquid Glass 和系统 sheet 的底色还读取 UIKit traits。
/// 地图控件与地点表单共用这个宿主，在加载视图前绑定地图主题，并在呈现容器创建后、首帧绘制前同步。
final class MapChromeHostingController<Content: View>: UIHostingController<Content> {
    private var mapInterfaceStyle: UIUserInterfaceStyle = .light
    private var themeObservation: AnyCancellable?

    init(rootView: Content, dark: Bool) {
        mapInterfaceStyle = dark ? .dark : .light
        super.init(rootView: rootView)
        applyInterfaceStyle()
    }

    convenience init(rootView: Content, model: MapChromeModel) {
        self.init(rootView: rootView, dark: model.theme.dark)
        // @Published 在赋值前发出事件，使用传入值，不能在这里重新读取 model.theme。
        themeObservation = model.$theme.map(\.dark).removeDuplicates().sink { [weak self] dark in
            self?.mapInterfaceStyle = dark ? .dark : .light
            self?.applyInterfaceStyle()
        }
    }

    required init?(coder aDecoder: NSCoder) {
        fatalError("init(coder:) has not been implemented")
    }

    override func viewDidLoad() {
        super.viewDidLoad()
        applyInterfaceStyle()
    }

    override func viewWillAppear(_ animated: Bool) {
        super.viewWillAppear(animated)
        applyInterfaceStyle()
    }

    override func viewWillLayoutSubviews() {
        // pageSheet 容器可能晚于 viewWillAppear 创建，布局时仍要赶在转场的第一帧前设置。
        applyInterfaceStyle()
        super.viewWillLayoutSubviews()
    }

    private func applyInterfaceStyle() {
        if overrideUserInterfaceStyle != mapInterfaceStyle {
            overrideUserInterfaceStyle = mapInterfaceStyle
        }
        if let view = viewIfLoaded, view.overrideUserInterfaceStyle != mapInterfaceStyle {
            view.overrideUserInterfaceStyle = mapInterfaceStyle
        }
        // 玻璃底和全屏底色属于 UIKit 容器。只设置 view/controller 的 override，避免呈现控制器的 traitOverrides。
        // 呈现前不能读 presentationController：读取会按当时的呈现方式提前创建它，之后再设 modalPresentationStyle 不生效（UIKit 断言）
        guard presentingViewController != nil else { return }
        if let container = presentationController?.containerView, container.overrideUserInterfaceStyle != mapInterfaceStyle {
            container.overrideUserInterfaceStyle = mapInterfaceStyle
        }
    }
}

/// 地图浮动按钮组与底部工具栏：iOS 26 且打开玻璃时是系统 Liquid Glass，否则是 regularMaterial（chromeGlass）。
/// - 工具栏是一块整体玻璃（按钮与头像都在里面，内部不再叠加玻璃）；顶部拖动条上滑展开“更多功能”，下滑或点地图收起。
/// - 右侧浮动按钮与菜单共用一块常驻玻璃，打开时放大成面板，关闭时缩回按钮组。
///   iPad 上按钮组停在右上角，只有筛选从它展开；卡片与其他面板共用工具栏上方的另一块玻璃（MapChromeColumnPanel）。
/// - 点“搜索”后工具栏形变为输入框：搜索按钮的高亮拉长成输入框底色。
///   输入时右侧头像位置变为关闭搜索按钮；收起键盘后头像回来，左侧分出一个返回圆钮用于退出搜索。
/// - 按压反馈、形变与布局留在原生线程；网页只下发按钮快照并接收动作与输入事件。
/// - 控件位置由始终参与布局的透明占位决定：即使控件尚未显示，网页也能先拿到占用区域完成握手。
/// - 住民菜单、我的收藏、随机美食只替换共享玻璃内的内容，不创建第二块转场玻璃；
///   地点卡片在 iPad 上方悬浮，窄窗口由 MapChromeSheetPresenter 呈现。
struct MapChromeView: View {
    @ObservedObject var model: MapChromeModel
    @Namespace private var glassNamespace
    @Namespace private var morphNamespace
    @FocusState private var searchFocused: Bool
    /// 已收到聚焦请求、等待输入框插入层级后真正获得焦点（避免展开时先闪出返回圆钮）
    @State private var focusPending = false
    /// 拖动工具栏时手指的竖直位移（向上为正）；松手后随展开/收起动画归零
    @GestureState(resetTransaction: Transaction(animation: .spring(response: 0.42, dampingFraction: 0.86)))
    private var drawerDrag: CGFloat = 0
    /// 拖动工具栏的手势进行中（松手或被系统取消时自动归位），同步给模型随布局回传
    @GestureState private var drawerDragging = false
    /// 更多功能内容的自然高度
    @State private var drawerNaturalHeight: CGFloat = 0
    private var drawerContentHeight: CGFloat {
        guard UIDevice.current.userInterfaceIdiom == .pad, toolbarTop > 0 else { return drawerNaturalHeight }
        // 窄分屏的按钮列跟随抽屉上移，必须先给它留位。宽窗的按钮列独立停靠在右侧。
        let column = model.layout.isPad || model.floatingItems.isEmpty
            ? 0 : CGFloat(model.floatingItems.count) * 50 + model.floatingGap
        return min(drawerNaturalHeight, max(0, toolbarTop - model.safeTop - 20 - column))
    }
    /// 工具栏占位的顶边（根坐标系）：菜单面板的高度上限由它决定
    @State private var toolbarTop: CGFloat = 0
    @State private var toolbarWidth: CGFloat = 0
    /// 操作指引“更多功能”一步：工具栏自动露出的一截更多功能（示意上滑），与手指示意同一节拍
    @State private var tourPeek: CGFloat = 0
    @State private var tourHintCycle = 0
    /// 搜索中打开过面板：外壳保留到面板收起动画结束
    @State private var searchPanelShell = false
    @Environment(\.accessibilityReduceMotion) private var reduceMotion

    static let coordinateSpaceName = "mapChromeRoot"
    /// 工具栏收起时的高度：拖动条 14 + 按钮行 58
    static let dockHeight: CGFloat = 72
    static let grabberHeight: CGFloat = 14
    /// 上滑示意露出的高度；指引挖空区域在工具栏上方多留的高度（容纳露出的一截与往上划的手指）
    static let tourPeekHeight: CGFloat = 52
    static let tourHintRise: CGFloat = 72
    /// 操作指引中不是当前目标的控件内容的不透明度
    static let tourDimOpacity: Double = 0.3

    private var accent: Color { Color(uiColor: model.theme.primary) }

    private var animation: Animation {
        reduceMotion ? .easeOut(duration: 0.12) : .spring(response: 0.38, dampingFraction: 0.86)
    }

    /// 搜索展开/收起比普通出现稍慢，让按钮拉长与玻璃分离看得清
    private var searchAnimation: Animation {
        reduceMotion ? .easeOut(duration: 0.15) : .spring(response: 0.46, dampingFraction: 0.84)
    }

    private var drawerAnimation: Animation {
        reduceMotion ? .easeOut(duration: 0.15) : .spring(response: 0.42, dampingFraction: 0.86)
    }

    /// 操作指引正在示意上滑展开更多功能
    private var swipeHinting: Bool { model.tour?.swipeHint == true }

    /// 更多功能当前露出的高度：展开时为内容高度，拖动时跟手，超出范围时带阻尼；指引示意时露出一截
    private var drawerRevealed: CGFloat {
        guard model.drawerAvailable, drawerContentHeight > 0 else { return 0 }
        let value = (model.drawerOpen ? drawerContentHeight : 0) + drawerDrag + tourPeek
        if value <= 0 { return 0 }
        if value > drawerContentHeight { return drawerContentHeight + min(40, (value - drawerContentHeight) * 0.2) }
        return value
    }

    var body: some View {
        let showing = model.isShowing
        let searching = model.searchExpanded
        // 输入中：头像位置变为关闭搜索按钮，输入框占满左侧
        let editing = searching && model.accountItem != nil && (searchFocused || focusPending || model.hasPendingFocusRequest)
        let revealed = drawerRevealed
        let panel = showing ? model.presentedPanel : nil
        let layout = model.layout
        ZStack(alignment: .bottomTrailing) {
            toolbar(showing: showing, searching: searching, editing: editing, revealed: revealed)
                .frame(maxWidth: .infinity, alignment: layout.isSide ? .leading : .center)
            if !layout.isPad && !model.floatingItems.isEmpty {
                // 窄窗口的按钮跟随抽屉上移，避免遮挡内容。
                floatingColumn(showing: showing, searching: searching, panel: panel)
                    .padding(.bottom, Self.dockHeight + model.floatingGap + revealed)
            }
        }
        .padding(.horizontal, layout.edgeInset)
        .padding(.bottom, layout.bottomInset)
        .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .bottom)
        // iPad 的按钮组停在右上角，单独一层：键盘避让只压缩底栏那一层，不会带着它移动。
        .overlay(alignment: .topTrailing) {
            if layout.isPad && !model.floatingItems.isEmpty {
                topButtons(visible: showing && !searching)
                    .padding(.top, model.safeTop + NativeMapLayout.topInset)
                    .padding(.trailing, layout.edgeInset)
            }
        }
        // 占位本身不接收触摸；可见控件由 PassThroughHostView 按区域放行。
        // 操作指引期间读屏只读网页的指引卡片（原生控件仍显示，但不可操作）
        .accessibilityHidden(!showing || model.tour != nil)
        .coordinateSpace(.named(Self.coordinateSpaceName))
        .environment(\.colorScheme, model.theme.dark ? .dark : .light)
        .environment(\.chromeGlass, model.glass)
        .dynamicTypeSize(...DynamicTypeSize.xxLarge)
        .animation(animation, value: showing)
        .animation(animation, value: model.items)
        .animation(searchAnimation, value: searching)
        .animation(searchAnimation, value: editing)
        .animation(drawerAnimation, value: model.drawerExpanded)
        .animation(drawerAnimation, value: model.tour)
        .task(id: swipeHinting && !reduceMotion) {
            await playSwipeHint()
        }
        // 焦点监听放在常驻根视图：输入框随浮层移出层级时失焦也能回传
        .onChange(of: searchFocused) { _, focused in
            model.searchFocusChanged(focused)
        }
        .onChange(of: model.search.focusToken) {
            applyFocusRequest()
        }
        // 同样放在常驻根视图：拖动中工具栏被搜索或面板替换时，手势归位也能回传
        .onChange(of: drawerDragging) { _, dragging in
            model.setDrawerDragging(dragging)
        }
        .onChange(of: model.searchExpanded && model.presentedPanel != nil, initial: true) { _, open in
            if open { searchPanelShell = true }
        }
        .onChange(of: model.searchExpanded) { _, searching in
            // 进入搜索时没有面板：不能留下上一次的外壳（会露出没有按钮的空玻璃）
            if searching && model.presentedPanel == nil { searchPanelShell = false }
        }
        .onChange(of: layout.isPad) { _, pad in
            // 换布局时变形外壳随视图移除，收起回调不会再来
            searchPanelShell = false
            if !pad { model.clearFrame("floating") }
        }
    }

    /// 浮动按钮的占位：逐个记录位置（操作指引、底栏小伙伴按按钮算）
    private var floatingPlaceholders: some View {
        VStack(spacing: 0) {
            ForEach(model.floatingItems) { item in
                Color.clear
                    .frame(width: 50, height: 50)
                    .onGeometryChange(for: CGRect.self, of: { proxy in
                        proxy.frame(in: .named(Self.coordinateSpaceName))
                    }, action: { rect in
                        model.setFrame(item.id, rect)
                    })
            }
        }
    }

    private var floatingButtons: some View {
        VStack(spacing: 0) {
            ForEach(model.floatingItems) { item in
                floatingButton(item)
            }
        }
    }

    /// iPad 右上角的按钮组：筛选从这里向左下展开，其他面板打开时照常显示、可点。整组外框（floating）只在这种布局回传，
    /// 网页据此把展会入口、公告和图钉让开；按钮隐藏时占位仍在，这些元素不会跳动。
    private func topButtons(visible: Bool) -> some View {
        floatingPlaceholders
            .onGeometryChange(for: CGRect.self, of: { proxy in
                proxy.frame(in: .named(Self.coordinateSpaceName))
            }, action: { rect in
                model.setFrame("floating", rect)
            })
            .overlay(alignment: .topTrailing) {
                if visible {
                    ChromeGlassContainer(spacing: 0) {
                        MapChromeMorphingPanel(model: model, panel: model.cornerPanel, width: min(440, toolbarWidth),
                                               maxHeight: cornerPanelMaxHeight, anchor: .topTrailing) {
                            floatingButtons
                        }
                        .id(model.sessionId)
                    }
                    .transition(.identity)
                }
            }
    }

    private func floatingColumn(showing: Bool, searching: Bool, panel: MapChromeSheet?) -> some View {
        // v12：列表 / 地图切换、筛选与定位共用一个竖向圆角矩形（只有一个按钮时就是圆形）。
        // 占位逐个记录位置（地图安全区、操作指引都按按钮算），玻璃画在整组上
        floatingPlaceholders
        .overlay(alignment: .bottomTrailing) {
            // 搜索展开时按钮组让位给搜索结果；搜索中打开的面板（店卡的评价、打卡）仍从这里展开，
            // 收起动画结束前保留外壳（searchPanelShell），收起时缩进右下角，不露出按钮组
            if showing && (!searching || panel != nil || searchPanelShell) {
                ChromeGlassContainer(spacing: 0) {
                    MapChromeMorphingPanel(model: model, panel: panel, width: toolbarWidth, maxHeight: panelMaxHeight,
                                           buttonsHidden: searching, onCollapsed: { searchPanelShell = false }) {
                        floatingButtons
                    }
                    // 新会话不能使用旧账号的退场内容。
                    .id(model.sessionId)
                }
                // 离页、搜索或网页浮层接管时直接移除材质，不留下正在淡出的玻璃。
                .transition(.identity)
            }
        }
    }

    private func toolbar(showing: Bool, searching: Bool, editing: Bool, revealed: CGFloat) -> some View {
        // 工具栏占位始终参与布局：App 启动后即知道它的位置，握手不依赖按钮下发后的几何回调。
        // 更多功能从占位向上展开（溢出占位），不改变占位与网页的底部占用高度。
        Color.clear
            .frame(height: Self.dockHeight)
            .frame(maxWidth: model.layout.isPad ? model.layout.panelWidth : 624)
            .onGeometryChange(for: CGRect.self, of: { proxy in
                proxy.frame(in: .named(Self.coordinateSpaceName))
            }, action: { rect in
                model.setFrame("toolbar", rect)
                toolbarTop = rect.minY
                toolbarWidth = rect.width
            })
            .background(alignment: .bottom) {
                if swipeHinting {
                    // 上滑示意的指引位置取占位（不随露出的一截跳动），向上多留出露出部分与手指的高度
                    Color.clear
                        .frame(height: Self.dockHeight + Self.tourHintRise)
                        .onGeometryChange(for: CGRect.self, of: { proxy in
                            proxy.frame(in: .named(Self.coordinateSpaceName))
                        }, action: { rect in
                            model.setFrame("tour", rect)
                        })
                }
            }
            .overlay(alignment: .bottom) {
                if showing && !model.toolbarItems.isEmpty {
                    // 搜索与工具栏仍在自己的容器内融合、分离。
                    ChromeGlassContainer(spacing: 8) {
                        if searching {
                            searchBar(showBack: !editing, editing: editing)
                        } else {
                            dock(revealed: revealed)
                        }
                    }
                }
            }
            .overlay(alignment: .top) {
                if let results = model.presentedSearchResults, toolbarTop > 40 {
                    // 结果框在工具栏上方独立布局，不改变工具栏位置或键盘避让。
                    Color.clear.frame(height: 0)
                        .overlay(alignment: .bottom) {
                            MapChromeSearchResultsView(results: results, accent: accent,
                                maxHeight: min((toolbarTop + Self.dockHeight) * 0.6, toolbarTop - 40)) { type, rowId, token in
                                model.sendSearchResult(type, rowId: rowId, token: token)
                            }
                            .onGeometryChange(for: CGRect.self, of: { proxy in
                                proxy.frame(in: .named(Self.coordinateSpaceName))
                            }, action: { model.setFrame("searchResults", $0) })
                            .onDisappear { model.clearFrame("searchResults") }
                        }
                        .offset(y: -8)
                }
            }
            .overlay(alignment: .top) {
                if showing && swipeHinting && !searching {
                    MapChromeSwipeHint(color: accent, cycle: tourHintCycle, animated: !reduceMotion)
                }
            }
            .overlay(alignment: .top) {
                // 搜索输入或结果框显示时整块移除：结果框用同一个位置，不能和正在收起的玻璃叠在一起
                if model.layout.isPad, showing, toolbarTop > 0, !model.searchCoversColumn {
                    Color.clear.frame(height: 0)
                        .overlay(alignment: .bottom) {
                            MapChromeColumnPanel(model: model, sheet: model.columnSheet,
                                                 panelMaxHeight: panelMaxHeight, cardMaxHeight: cardHeight) {
                                withAnimation(animation) { model.cardExpanded.toggle() }
                            }
                            .tint(accent)
                            // 新会话不能使用旧账号的退场内容。
                            .id(model.sessionId)
                        }
                        .offset(y: -model.floatingGap)
                        .transition(.identity)
                }
            }
            .onChange(of: model.inlineCard == nil) { _, hidden in
                if hidden { model.clearFrame("card") }
            }
    }

    private var cardHeight: CGFloat {
        let available = max(1, toolbarTop - model.floatingGap - model.safeTop - 16)
        // 竖屏摘要露出简介和地址，横屏可多看一段详情。展开仍保留地图和底栏。
        let preview: CGFloat = model.layout.isSide ? 500 : min(380, model.layout.size.height * 0.34)
        return model.cardExpanded ? available : min(available, preview)
    }

    /// 操作指引“更多功能”一步的上滑示意：手指从拖动条往上划，工具栏随之露出一截更多功能再落回，循环到这一步结束。
    /// 减弱动态效果时不播放（手指静止显示）。
    private func playSwipeHint() async {
        guard swipeHinting, !reduceMotion else {
            if tourPeek != 0 { withAnimation(drawerAnimation) { tourPeek = 0 } }
            return
        }
        // 等网页的说明卡片移到位再开始
        try? await Task.sleep(for: .milliseconds(450))
        while !Task.isCancelled {
            tourHintCycle += 1
            withAnimation(.spring(response: 0.5, dampingFraction: 0.8).delay(0.2)) { tourPeek = Self.tourPeekHeight }
            try? await Task.sleep(for: .milliseconds(1400))
            if Task.isCancelled { break }
            withAnimation(.spring(response: 0.5, dampingFraction: 0.9)) { tourPeek = 0 }
            try? await Task.sleep(for: .milliseconds(1100))
        }
    }

    /// 操作指引进行中、且不是当前目标：内容变暗。只调内容的不透明度，玻璃本身不淡出（原因见浮动按钮的说明）
    private func tourDim(_ isTarget: Bool) -> Double {
        model.tour == nil || isTarget ? 1 : Self.tourDimOpacity
    }

    /// 菜单面板的高度上限：扣掉面板与工具栏的间距、状态栏与灵动岛，最多约占工具栏上方空间的四分之三
    private var panelMaxHeight: CGFloat {
        guard toolbarTop > 0 else { return 420 }
        let available = toolbarTop - model.floatingGap
        // 横屏弹出键盘时只剩窄窄一条：按实际空间封顶，标题和关闭钮不能伸进状态栏，正文在面板里滚动。
        if model.layout.isPad { return min(680, max(140, available - model.safeTop - 16)) }
        return max(220, min(available - 80, available * 0.75))
    }

    /// iPad 右上角筛选面板的高度上限：横屏与工具栏左右分开，可以一直到底边；竖屏停在工具栏上方
    private var cornerPanelMaxHeight: CGFloat {
        let bottom = model.layout.isSide ? toolbarTop + Self.dockHeight : toolbarTop - model.floatingGap
        return min(680, max(140, bottom - model.safeTop - NativeMapLayout.topInset))
    }

    // MARK: - 底部工具栏（可上滑展开更多功能）

    private func dock(revealed: CGFloat) -> some View {
        let shape = RoundedRectangle(cornerRadius: 32, style: .continuous)
        let open = model.drawerOpen
        return VStack(spacing: 0) {
            grabber
            dockRow
                .frame(height: Self.dockHeight - Self.grabberHeight)
            Group {
                if drawerNaturalHeight > drawerContentHeight {
                    ScrollView { measuredDrawer }
                } else {
                    measuredDrawer
                }
            }
                .onChange(of: drawerContentHeight) { _, height in model.setDrawerContentHeight(height) }
                .frame(height: revealed, alignment: .top)
                .clipped()
                .opacity(drawerContentHeight > 0 ? min(1, revealed / max(drawerContentHeight * 0.6, 1)) : 0)
                .allowsHitTesting(open)
                .accessibilityHidden(!open)
        }
        .padding(.horizontal, 6)
        .frame(maxWidth: .infinity)
        .chromeGlass(shape, interactive: revealed == 0)
        .chromeGlassID("toolbar", in: glassNamespace)
        // 操作指引“更多功能”一步：整条工具栏就是要往上拖的东西，高亮圈随露出的一截一起移动
        .overlay {
            if swipeHinting {
                MapChromeTourRing(shape: shape, color: accent)
            }
        }
        // 皮肤的两端装饰画在玻璃之上（不是玻璃的一部分、不叠底纹），随工具栏上沿移动，不接收触摸
        .overlay(alignment: .topLeading) { ornament(model.skin.ornamentStart, leading: true) }
        .overlay(alignment: .topTrailing) { ornament(model.skin.ornamentEnd, leading: false) }
        .onGeometryChange(for: CGRect.self, of: { proxy in
            proxy.frame(in: .named(Self.coordinateSpaceName))
        }, action: { rect in
            model.setFrame("drawer", rect)
        })
        .highPriorityGesture(drawerGesture, including: model.drawerAvailable && !(open && drawerNaturalHeight > drawerContentHeight) ? .all : .subviews)
        .accessibilityElement(children: .contain)
        .accessibilityLabel(Text(model.text("mainActions", "地图主要操作")))
    }

    /// 皮肤装饰：以工具栏左上 / 右上角为原点，x 向内、y 向下；图片贴着装饰框的底边与外侧
    @ViewBuilder
    private func ornament(_ decor: MapChromeSkinDecor?, leading: Bool) -> some View {
        if let decor {
            MapChromeSkinImage(source: decor.image, width: decor.width, height: decor.height,
                               alignment: leading ? .bottomLeading : .bottomTrailing) { EmptyView() }
                .offset(x: leading ? decor.x : -decor.x, y: decor.y)
                .allowsHitTesting(false)
                .accessibilityHidden(true)
        }
    }

    /// 拖动条：上滑展开、下滑收起；点按切换（读屏也可用）。操作指引示意上滑时换成主题色并加宽
    private var grabber: some View {
        let available = model.drawerAvailable
        let hinting = swipeHinting
        return Button {
            withAnimation(drawerAnimation) {
                model.setDrawerExpanded(!model.drawerOpen)
            }
        } label: {
            Capsule()
                .fill(hinting ? AnyShapeStyle(accent) : AnyShapeStyle(.secondary))
                .frame(width: hinting ? 48 : 36, height: 5)
                .opacity(available ? (hinting ? 1 : 0.55) : 0)
                .frame(maxWidth: .infinity)
                .frame(height: Self.grabberHeight)
                // 拖动条只有 14pt 高：点按范围以小横条为中心向上扩到 44pt（往下是工具栏按钮，不能占用；宿主的触摸区域见 MapChromeModel.grabberHitRect）
                .contentShape(MapChromeGrabberHitShape())
        }
        .buttonStyle(.plain)
        .disabled(!available)
        // 内容需要滚动时，抽屉本身不接管竖向手势，仍可拖动顶部拉杆收起。
        .simultaneousGesture(drawerGesture, isEnabled: available && model.drawerOpen && drawerNaturalHeight > drawerContentHeight)
        .accessibilityLabel(Text(model.drawerOpen ? model.text("collapseDrawer", "收起更多功能") : model.text("expandDrawer", "展开更多功能")))
        .accessibilityHidden(!available)
    }

    private var drawerGesture: some Gesture {
        DragGesture(minimumDistance: 10, coordinateSpace: .global)
            .updating($drawerDrag) { value, state, _ in
                state = -value.translation.height
            }
            .updating($drawerDragging) { _, state, _ in
                state = true
            }
            .onEnded { value in
                guard drawerContentHeight > 0 else { return }
                // 按松手时的惯性预测落点决定展开或收起
                let projected = (model.drawerOpen ? drawerContentHeight : 0) - value.predictedEndTranslation.height
                withAnimation(drawerAnimation) {
                    model.setDrawerExpanded(projected > drawerContentHeight / 2)
                }
            }
    }

    private var dockRow: some View {
        GeometryReader { proxy in
            let count = model.toolbarItems.count + (model.accountItem == nil ? 0 : 1)
            let width = max(0, proxy.size.width - CGFloat(max(0, count - 1)) * 4) / CGFloat(max(1, count))
            HStack(spacing: 4) {
                ForEach(model.toolbarItems) { item in
                    toolbarButton(item).frame(width: width)
                }
                if let item = model.accountItem {
                    dockAvatar(item).frame(width: width)
                }
            }
            .frame(maxHeight: .infinity)
        }
        .padding(.bottom, 4)
    }

    private var measuredDrawer: some View {
        drawerContent
            .fixedSize(horizontal: false, vertical: true)
            .onGeometryChange(for: CGFloat.self, of: { $0.size.height }, action: { drawerNaturalHeight = $0 })
    }

    private var drawerContent: some View {
        VStack(alignment: .leading, spacing: 16) {
            ForEach(model.drawer?.sections ?? []) { section in
                if section.footnote {
                    footnoteSection(section)
                } else {
                    tileSection(section)
                }
            }
        }
        .padding(.horizontal, 10)
        .padding(.top, 8)
        .padding(.bottom, 18)
        .frame(maxWidth: .infinity, alignment: .leading)
    }

    /// 主要功能：iPad 宽度允许时把五个常用入口放在一行，避免末行只剩一个。
    private func tileSection(_ section: MapChromeSheetSection) -> some View {
        let columns = model.layout.isPad && toolbarWidth >= 400 && section.rows.count == 5 ? 5 : 4
        let groups = stride(from: 0, to: section.rows.count, by: columns).map { start in
            Array(section.rows[start..<min(start + columns, section.rows.count)])
        }
        return VStack(alignment: .leading, spacing: 12) {
            if let title = section.title {
                Text(title)
                    .font(.title3.weight(.bold))
                    .padding(.horizontal, 4)
                    .opacity(model.tour == nil ? 1 : 0.6)
                    .accessibilityAddTraits(.isHeader)
            }
            ForEach(Array(groups.enumerated()), id: \.offset) { _, group in
                HStack(alignment: .top, spacing: 8) {
                    ForEach(group) { row in
                        drawerTile(row)
                    }
                    ForEach(0..<(columns - group.count), id: \.self) { _ in
                        Color.clear
                            .frame(height: 1)
                            .frame(maxWidth: .infinity)
                    }
                }
            }
        }
    }

    private func drawerTile(_ row: MapChromeSheetRow) -> some View {
        Button {
            withAnimation(drawerAnimation) {
                model.selectDrawerRow(row)
            }
        } label: {
            VStack(spacing: 6) {
                MapChromeSkinImage(source: row.image, template: row.imageTemplate, width: 28, height: 28) {
                    Image(systemName: row.symbol ?? "circle")
                        .font(.system(size: 22, weight: .semibold))
                }
                .foregroundStyle(row.tone == "danger" ? FM.dangerText : accent)
                .frame(width: 56, height: 56)
                .background(Circle().fill(accent.opacity(0.14)))
                Text(row.title)
                    .font(.caption.weight(.medium))
                    .foregroundStyle(.primary)
                    .multilineTextAlignment(.center)
                    .lineLimit(2)
                    .minimumScaleFactor(0.8)
            }
            .frame(maxWidth: .infinity)
            .contentShape(Rectangle())
            .opacity((row.disabled ? 0.45 : 1) * tourDim(model.isTourTarget(row: row.id)))
            .tourMark(model.isTourTarget(row: row.id), shape: RoundedRectangle(cornerRadius: 18, style: .continuous),
                      color: accent, inset: -3, model: model)
        }
        .buttonStyle(.plain)
        .disabled(row.disabled)
        .accessibilityLabel(Text(row.title))
    }

    /// 备案链接与版本号
    private func footnoteSection(_ section: MapChromeSheetSection) -> some View {
        VStack(alignment: .leading, spacing: 4) {
            ForEach(section.rows) { row in
                Button {
                    withAnimation(drawerAnimation) {
                        model.selectDrawerRow(row)
                    }
                } label: {
                    Label(row.title, systemImage: row.symbol ?? "link")
                        .font(.footnote)
                        .foregroundStyle(.secondary)
                        .frame(maxWidth: .infinity, minHeight: model.layout.isPad ? 44 : 30, alignment: .leading)
                        .contentShape(Rectangle())
                }
                .buttonStyle(.plain)
                .disabled(row.disabled)
            }
            if let footer = section.footer {
                Text(footer)
                    .font(.caption2)
                    .foregroundStyle(.tertiary)
            }
        }
        .padding(.horizontal, 4)
        .opacity(tourDim(false))
    }

    private func toolbarButton(_ item: MapChromeItem) -> some View {
        Button {
            model.tap(item)
        } label: {
            VStack(spacing: 2) {
                ZStack {
                    if item.busy {
                        ProgressView()
                            .controlSize(.small)
                    } else {
                        toolbarIcon(item)
                    }
                }
                .frame(height: 26)
                .overlay(alignment: .topTrailing) {
                    if let badge = item.badge, !badge.isEmpty {
                        Text(badge)
                            .font(.caption2.weight(.bold))
                            .padding(.horizontal, 4)
                            .background(Capsule().fill(accent))
                            .foregroundStyle(Color(uiColor: model.theme.onPrimary))
                            .offset(x: 10, y: -6)
                    }
                }
                Text(item.title)
                    .font(.caption2.weight(.medium))
                    .lineLimit(1)
                    .minimumScaleFactor(0.75)
            }
            .frame(maxWidth: .infinity, minHeight: 52)
            .contentShape(Rectangle())
            // 工具栏按钮统一用主文字色（深色模式为白色），选中只靠高亮底与实心图标区分；皮肤可指定选中色
            .foregroundStyle(item.selected ? skinSelectedColor : Color.primary)
            .background { toolbarHighlight(item) }
            .opacity((item.disabled ? 0.45 : 1) * tourDim(model.isTourTarget(item: item.id)))
            .tourMark(model.isTourTarget(item: item.id), shape: RoundedRectangle(cornerRadius: 18, style: .continuous),
                      color: accent, inset: -2, model: model)
        }
        .buttonStyle(.plain)
        .disabled(item.disabled)
        .accessibilityLabel(Text(item.title))
        .accessibilityAddTraits(item.selected ? .isSelected : [])
    }

    /// 皮肤的选中色（网页已按浅色 / 深色模式取好）；没有时用主文字色
    private var skinSelectedColor: Color {
        model.skin.selectedColor.map { Color(uiColor: $0) } ?? Color.primary
    }

    @ViewBuilder
    private func toolbarIcon(_ item: MapChromeItem) -> some View {
        let image = MapChromeSkinImage(source: item.image, template: item.imageTemplate, width: 24, height: 24) {
            Image(systemName: item.symbol)
                .font(.system(size: 21, weight: .semibold))
                .symbolRenderingMode(.hierarchical)
        }
        if item.id == "search" {
            // 展开时图标滑到输入框左侧
            image.matchedGeometryEffect(id: "searchIcon", in: morphNamespace)
        } else {
            image
        }
    }

    @ViewBuilder
    private func toolbarHighlight(_ item: MapChromeItem) -> some View {
        if item.id == "search" {
            // 展开时这块高亮从按钮处拉长成输入框底色（“按钮变长”）
            Capsule()
                .fill(accent.opacity(item.selected ? 0.16 : 0))
                .matchedGeometryEffect(id: "searchHighlight", in: morphNamespace)
        } else if item.selected {
            if let pedestal = model.skin.pedestal {
                // 皮肤的选中底座：画在图标后面，选中时亮起（图片读不到时退回原来的高亮）
                MapChromeSkinImage(source: pedestal.image, width: pedestal.width, height: pedestal.height) {
                    Capsule().fill(Color.primary.opacity(0.12))
                }
                .offset(y: pedestal.y)
                .transition(.scale(scale: 0.6).combined(with: .opacity))
            } else {
                Capsule().fill(Color.primary.opacity(0.12))
            }
        }
    }

    /// 皮肤头像框：比头像大 scale 倍、居中，画在头像之上，住民自己的头像不变
    @ViewBuilder
    private func avatarFrame(diameter: CGFloat) -> some View {
        if let frame = model.skin.avatarFrame {
            MapChromeSkinImage(source: frame.image, width: diameter * frame.scale, height: diameter * frame.scale) { EmptyView() }
                .allowsHitTesting(false)
        }
    }

    /// 工具栏里的头像：与按钮同在一块玻璃上，不再单独叠加玻璃
    private func dockAvatar(_ item: MapChromeItem) -> some View {
        let targeted = model.isTourTarget(item: item.id)
        // 高亮圈套在皮肤头像框外面
        let ringInset = -(model.skin.avatarFrame.map { 42 * ($0.scale - 1) / 2 } ?? 0) - 4
        return Button { model.tap(item) } label: {
            avatar(item.avatarURL)
                .frame(width: 42, height: 42)
                .clipShape(Circle())
                .overlay { avatarFrame(diameter: 42) }
                .matchedGeometryEffect(id: "accountAvatar", in: morphNamespace)
                .opacity(tourDim(targeted))
                .tourMark(targeted, shape: Circle(), color: accent, inset: ringInset, model: model)
                .frame(maxWidth: .infinity, minHeight: 52)
                .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .disabled(item.disabled)
        .accessibilityLabel(Text(item.title))
        .accessibilityAddTraits(item.selected ? .isSelected : [])
    }

    // MARK: - 搜索栏（工具栏展开形态）

    /// 普通搜索输入时收起左侧返回钮；添加地点时左侧始终保留取消钮。输入时右侧头像变为关闭按钮。
    private func searchBar(showBack: Bool, editing: Bool) -> some View {
        let cancelAdd = model.toolbarItems.first { $0.id == "add" && $0.selected }
        return HStack(spacing: 10) {
            if let cancelAdd {
                NativeCloseButton(label: cancelAdd.title) {
                    searchFocused = false
                    focusPending = false
                    model.tap(cancelAdd)
                }
                .chromeGlassID("searchBack", in: glassNamespace)
            } else if showBack {
                circleButton(symbol: "chevron.backward", label: model.text("exitSearch", "退出搜索"), glassID: "searchBack") {
                    searchFocused = false
                    model.closeSearch()
                }
            }
            searchField
            if let item = model.accountItem {
                if editing {
                    searchCloseButton(slotID: item.id)
                } else {
                    accountButton(item)
                }
            }
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity)
    }

    /// 输入中占用头像位置；与头像共用玻璃 ID，玻璃不动、只替换内容。
    /// 点按收起键盘；还没输入内容时同时退出搜索，回到工具栏。
    private func searchCloseButton(slotID: String) -> some View {
        NativeCloseButton(label: model.text("dismissKeyboard", "收起键盘")) {
            searchFocused = false
            focusPending = false
            if model.searchText.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
                model.closeSearch()
            }
        }
        .chromeGlassID(slotID, in: glassNamespace)
    }

    private func circleButton(symbol: String, label: String, glassID: String, action: @escaping () -> Void) -> some View {
        Button(action: action) {
            Image(systemName: symbol)
                .font(.system(size: 18, weight: .semibold))
                .frame(width: NativeCloseButton.diameter, height: NativeCloseButton.diameter)
                .contentShape(Circle())
        }
        .buttonStyle(.plain)
        .foregroundStyle(.primary)
        .chromeGlass(Circle(), interactive: true)
        .chromeGlassID(glassID, in: glassNamespace)
        .accessibilityLabel(Text(label))
    }

    private var searchField: some View {
        let searchItem = model.toolbarItems.first { $0.id == "search" }
        return HStack(spacing: 8) {
            // 与工具栏“搜索”按钮同一个图标（皮肤图片或 SF Symbol），展开时原样滑过来
            MapChromeSkinImage(source: searchItem?.image, template: searchItem?.imageTemplate ?? false, width: 20, height: 20) {
                Image(systemName: "magnifyingglass")
                    .font(.system(size: 17, weight: .semibold))
            }
            .foregroundStyle(accent)
            .matchedGeometryEffect(id: "searchIcon", in: morphNamespace)
            .accessibilityHidden(true)
            TextField(text: searchText, prompt: Text(model.search.placeholder)) {
                Text(model.search.placeholder)
            }
            .accessibilityHint(Text(model.search.hint))
            .focused($searchFocused)
            .submitLabel(.search)
            .textInputAutocapitalization(.never)
            .autocorrectionDisabled()
            .font(.body)
            .tint(accent)
            .frame(maxWidth: .infinity)
            .onSubmit {
                searchFocused = false
                model.submitSearch()
            }
            if model.search.busy {
                ProgressView()
                    .controlSize(.small)
                    .frame(width: 44, height: 44)
                    .accessibilityLabel(Text(model.search.busyLabel))
            } else if !model.searchText.isEmpty {
                // 图标仍是 17pt，点按范围 44×44
                Button {
                    model.updateSearchText("")
                    searchFocused = true
                } label: {
                    Image(systemName: "xmark.circle.fill")
                        .font(.system(size: 17))
                        .foregroundStyle(.secondary)
                        .frame(width: 44, height: 44)
                        .contentShape(Rectangle())
                }
                .buttonStyle(.plain)
                .accessibilityLabel(Text(model.text("clearSearch", "清空搜索内容")))
            }
        }
        .padding(.leading, 16)
        .padding(.trailing, 4)
        .frame(maxWidth: .infinity)
        .frame(height: 52)
        .background {
            Capsule()
                .fill(accent.opacity(searchFocused ? 0.12 : 0.06))
                .matchedGeometryEffect(id: "searchHighlight", in: morphNamespace)
        }
        .chromeGlass(Capsule(), interactive: true)
        .chromeGlassID("toolbar", in: glassNamespace)
        .onGeometryChange(for: CGRect.self, of: { proxy in
            proxy.frame(in: .named(Self.coordinateSpaceName))
        }, action: { model.setFrame("searchField", $0) })
        .onDisappear { model.clearFrame("searchField") }
        .animation(.easeOut(duration: 0.15), value: model.searchText.isEmpty)
        .animation(.easeOut(duration: 0.15), value: model.search.busy)
        .onAppear { applyFocusRequest() }
    }

    private var searchText: Binding<String> {
        Binding(get: { model.searchText }, set: { model.updateSearchText($0) })
    }

    /// 执行网页的焦点请求（每个 token 一次）。输入框可能刚插入层级，推迟一拍再设置焦点，否则可能被忽略。
    private func applyFocusRequest() {
        let request = model.search
        guard model.isShowing, model.searchExpanded, request.focusToken != model.appliedFocusToken else { return }
        model.appliedFocusToken = request.focusToken
        let focus = request.focus
        focusPending = focus
        Task { @MainActor in
            try? await Task.sleep(for: .milliseconds(50))
            searchFocused = focus
            focusPending = false
        }
    }

    // MARK: - 浮动按钮

    /// 搜索时独立的头像圆钮（工具栏形变为输入框后从中分离出来）
    private func accountButton(_ item: MapChromeItem) -> some View {
        Button { model.tap(item) } label: {
            avatar(item.avatarURL)
                .frame(width: 42, height: 42)
                .clipShape(Circle())
                .overlay { avatarFrame(diameter: 42) }
                .matchedGeometryEffect(id: "accountAvatar", in: morphNamespace)
                .frame(width: 52, height: 52)
                .contentShape(Circle())
                // v12：有被驳回的地点时右上角小红点
                .overlay(alignment: .topTrailing) {
                    if let badge = item.badge, !badge.isEmpty {
                        MapChromeBadgeDot()
                            .offset(x: -3, y: 3)
                    }
                }
        }
        .buttonStyle(.plain)
        .disabled(item.disabled)
        .chromeGlass(Circle(), interactive: true)
        .chromeGlassID(item.id, in: glassNamespace)
        .accessibilityLabel(Text(item.title))
        .accessibilityAddTraits(item.selected ? .isSelected : [])
    }

    @ViewBuilder
    private func avatar(_ source: String?) -> some View {
        // 默认头像（含皮肤的默认头像）在 App 包里或是 base64，同步读取；住民上传的头像走网络
        if let source, let image = MapChromeSkinImages.local(source) {
            Image(uiImage: image).resizable().scaledToFill()
        } else {
            AsyncImage(url: source.flatMap { URL(string: $0) }) { image in
                image.resizable().scaledToFill()
            } placeholder: {
                Image(systemName: "person.crop.circle.fill")
                    .resizable().scaledToFit()
                    .foregroundStyle(accent)
            }
        }
    }

    private func floatingButton(_ item: MapChromeItem) -> some View {
        Button {
            model.tap(item)
        } label: {
            ZStack {
                if item.busy {
                    ProgressView()
                } else {
                    MapChromeSkinImage(source: item.image, template: item.imageTemplate, width: 24, height: 24) {
                        Image(systemName: item.symbol)
                            .font(.system(size: 20, weight: .semibold))
                    }
                }
            }
            .frame(width: 50, height: 50)
            // 共用的圆角矩形里，选中（筛选生效中）用一圈主题色底区分
            .background {
                if item.selected {
                    Circle().fill(accent.opacity(0.22)).padding(4)
                }
            }
            .contentShape(Circle())
            .foregroundStyle(foreground(for: item))
            .opacity((item.disabled ? 0.45 : 1) * tourDim(model.isTourTarget(item: item.id)))
        }
        .buttonStyle(.plain)
        .disabled(item.disabled)
        .tourMark(model.isTourTarget(item: item.id), shape: Circle(), color: accent, model: model)
        .accessibilityLabel(Text(item.title))
        .accessibilityAddTraits(item.selected ? .isSelected : [])
    }

    private func foreground(for item: MapChromeItem) -> Color {
        if item.tone == "danger" { return FM.dangerText }
        if item.selected || item.tone == "accent" { return accent }
        return .primary
    }
}

/// 菜单与右侧按钮共用同一块玻璃外壳。只改变它的尺寸与圆角，避免系统玻璃匹配留下小胶囊残影。
/// 内容始终按面板最终宽度排版，再由外壳裁剪；加载中与列表更新不会重建外壳。
private struct MapChromeMorphingPanel<Buttons: View>: View {
    @ObservedObject var model: MapChromeModel
    let panel: MapChromeSheet?
    let width: CGFloat
    let maxHeight: CGFloat
    /// 搜索中：不显示按钮组，外壳收起时缩到右下角（0 尺寸）而不是按钮组大小
    let buttonsHidden: Bool
    /// 按钮组所在的角：面板从这里展开、缩回这里。iPad 在右上角，其余在右下角
    let anchor: Alignment
    /// 收起动画结束（外壳已缩回）
    let onCollapsed: () -> Void
    let buttons: Buttons
    @State private var expanded = false
    /// 右侧按钮组：面板打开时立即隐去，收起时等外壳完全缩回右侧后再淡入（不跟着外壳一起变形，避免先跑到面板左侧）
    @State private var buttonsShown = true
    @State private var closingPanel: MapChromeSheet?
    @State private var panelHeight: CGFloat = 0
    @State private var dragOffset: CGFloat = 0
    @State private var revision = 0
    @Environment(\.accessibilityReduceMotion) private var reduceMotion

    init(model: MapChromeModel, panel: MapChromeSheet?, width: CGFloat, maxHeight: CGFloat,
         buttonsHidden: Bool = false, anchor: Alignment = .bottomTrailing, onCollapsed: @escaping () -> Void = {},
         @ViewBuilder buttons: () -> Buttons) {
        self.model = model
        self.panel = panel
        self.width = width
        self.maxHeight = maxHeight
        self.buttonsHidden = buttonsHidden
        self.anchor = anchor
        self.onCollapsed = onCollapsed
        self.buttons = buttons()
    }

    private var animation: Animation? {
        reduceMotion ? nil : .spring(response: 0.42, dampingFraction: 0.88)
    }

    var body: some View {
        let content = panel ?? closingPanel
        let panelWidth = max(50, width)
        let buttonHeight = CGFloat(model.floatingItems.count) * 50
        let collapsedWidth: CGFloat = buttonsHidden ? 0 : 50
        let collapsedHeight = buttonsHidden ? 0 : buttonHeight
        let height = expanded && panelHeight > 0 ? panelHeight : collapsedHeight
        let shape = RoundedRectangle(cornerRadius: expanded ? MapChromeMenuPanel.cornerRadius : 25, style: .continuous)
        let buttonsVisible = buttonsShown && !buttonsHidden
        Color.clear
            .frame(width: expanded ? panelWidth : collapsedWidth, height: height)
            .overlay(alignment: anchor) {
                buttons
                    .frame(width: 50, height: buttonHeight)
                    .opacity(buttonsVisible ? 1 : 0)
                    .allowsHitTesting(panel == nil && !expanded && buttonsVisible)
                    .accessibilityHidden(panel != nil || expanded || !buttonsVisible)
            }
            .overlay(alignment: anchor) {
                if let content {
                    // 从右上角展开的面板往下拖是离开按钮组的方向：不画拖动条，用关闭钮或点地图收起
                    MapChromeMenuPanel(model: model, sheet: content, maxHeight: maxHeight, draggable: anchor == .bottomTrailing,
                                       dragOffset: $dragOffset)
                        // 只重建面板正文，外壳始终保持同一身份。
                        .id(content.id)
                        .frame(width: panelWidth)
                        .fixedSize(horizontal: false, vertical: true)
                        .onGeometryChange(for: CGFloat.self, of: { proxy in proxy.size.height }, action: { height in
                            guard height > 0, abs(height - panelHeight) >= 1 else { return }
                            withAnimation(animation) { panelHeight = height }
                        })
                        .opacity(expanded ? 1 : 0)
                        .allowsHitTesting(panel != nil && expanded)
                        .accessibilityHidden(panel == nil || !expanded)
                        .animation(.easeOut(duration: 0.12), value: expanded)
                }
            }
            .clipShape(shape)
            .chromeGlass(shape, interactive: !expanded)
            .chromeGlassTransitionIdentity()
            .offset(y: dragOffset)
            .onGeometryChange(for: CGRect.self, of: { proxy in
                proxy.frame(in: .named(MapChromeView.coordinateSpaceName))
            }, action: { rect in
                if panel != nil { model.setFrame("panel", rect) }
            })
            .onAppear { update(panel) }
            .onChange(of: panel) { _, next in update(next) }
    }

    private func update(_ next: MapChromeSheet?) {
        revision += 1
        let current = revision
        if let next {
            if closingPanel?.id != next.id {
                // 面板之间切换时保留外壳当前高度，等新正文量好再平滑调整。
                if !expanded { panelHeight = 0 }
                dragOffset = 0
            }
            closingPanel = next
            withAnimation(reduceMotion ? nil : .easeOut(duration: 0.1)) { buttonsShown = false }
            withAnimation(animation) { expanded = true }
        } else {
            withAnimation(animation, completionCriteria: .logicallyComplete) {
                expanded = false
                dragOffset = 0
            } completion: {
                // 快速重开或换面板后，旧收起动画不能清掉新内容。
                guard revision == current, !expanded else { return }
                closingPanel = nil
                panelHeight = 0
                onCollapsed()
                // 外壳已经缩回按钮大小：此时按钮就在最终位置，直接淡入
                withAnimation(reduceMotion ? nil : .easeOut(duration: 0.18)) { buttonsShown = true }
            }
        }
    }
}

/// iPad 工具栏上方的一列：地点、展会卡片与收藏、随机美食、评价、打卡等面板共用一块玻璃，从工具栏上方向上展开。
/// 店卡换成评价、再换回店卡时外壳不销毁：只把高度过渡到新内容、正文短暂淡换，不露出底图，也不会有两块玻璃叠在一起。
private struct MapChromeColumnPanel: View {
    @ObservedObject var model: MapChromeModel
    let sheet: MapChromeSheet?
    let panelMaxHeight: CGFloat
    let cardMaxHeight: CGFloat
    let onToggleCard: () -> Void
    /// 正在显示的内容；收起动画期间仍是刚关掉的那一个
    @State private var shown: MapChromeSheet?
    @State private var expanded = false
    @State private var contentHeight: CGFloat = 0
    @State private var dragOffset: CGFloat = 0
    @State private var revision = 0
    /// 网页浮层关闭、换布局后重新出现：直接就位，不重放展开
    @State private var instant = false
    @Environment(\.accessibilityReduceMotion) private var reduceMotion

    /// 店卡逐帧展开、收起时每帧的高度差都小于它：直接跟随，不再叠一层弹簧
    private static let followStep: CGFloat = 40
    /// 关掉评价、打卡后网页下一拍才把店卡发回来：等一下再收起，外壳直接过渡到店卡
    private static let closeDelay: Duration = .milliseconds(60)

    private var animation: Animation? {
        reduceMotion ? nil : .spring(response: 0.42, dampingFraction: 0.88)
    }

    var body: some View {
        let shape = RoundedRectangle(cornerRadius: MapChromeMenuPanel.cornerRadius, style: .continuous)
        let content = sheet ?? shown
        ZStack(alignment: .bottom) {
            // 目标位置（不随动画逐帧变化）：触摸区域、网页的图钉避让按它算
            if let sheet {
                Color.clear
                    .frame(height: contentHeight)
                    .onGeometryChange(for: CGRect.self, of: { proxy in
                        proxy.frame(in: .named(MapChromeView.coordinateSpaceName))
                    }, action: { rect in
                        if rect.height > 0 { model.setFrame(sheet.isCard ? "card" : "panel", rect) }
                    })
                    .id(sheet.isCard)
                    .transaction { $0.animation = nil }
            }
            if let content {
                Color.clear
                    .frame(height: expanded ? contentHeight : 0)
                    .overlay(alignment: .top) {
                        contentView(content)
                            .opacity(expanded ? 1 : 0)
                            .allowsHitTesting(sheet != nil)
                            .accessibilityHidden(sheet == nil)
                    }
                    .animation(.easeOut(duration: 0.15), value: Self.kind(content))
                    .clipShape(shape)
                    .chromeGlass(shape)
                    .chromeGlassTransitionIdentity()
                    .offset(y: dragOffset)
                    .transition(.identity)
            }
        }
        .frame(maxWidth: .infinity)
        .onAppear {
            guard let sheet else { return }
            shown = sheet
            instant = true
            expanded = true
        }
        .onChange(of: sheet) { _, next in update(next) }
        .onDisappear {
            model.clearFrame("card")
            model.clearFrame("panel")
        }
    }

    @ViewBuilder
    private func contentView(_ content: MapChromeSheet) -> some View {
        let identity = Self.identity(content)
        Group {
            if content.isCard {
                MapChromePlaceCard(model: model, sheet: content, inline: true, onToggleExpand: onToggleCard)
                    .onGeometryChange(for: CGFloat.self, of: { $0.size.height }, action: { measured($0, identity, card: true) })
                    .frame(height: cardMaxHeight, alignment: .top)
            } else {
                MapChromeMenuPanel(model: model, sheet: content, maxHeight: panelMaxHeight, dragOffset: $dragOffset)
                    .fixedSize(horizontal: false, vertical: true)
                    .onGeometryChange(for: CGFloat.self, of: { $0.size.height }, action: { measured($0, identity, card: false) })
            }
        }
        .id(identity)
        .transition(.opacity)
    }

    /// 同一种内容（店卡之间切换）直接替换，卡片与面板、面板与面板之间才淡换
    private static func kind(_ sheet: MapChromeSheet) -> String { sheet.isCard ? "card" : sheet.id }
    private static func identity(_ sheet: MapChromeSheet) -> String { sheet.isCard ? "\(sheet.id)|\(sheet.title)" : sheet.id }

    private func measured(_ height: CGFloat, _ identity: String, card: Bool) {
        // 正在淡出的旧内容也会量高度，不能改外壳
        guard height > 0, abs(height - contentHeight) >= 0.5, let current = model.columnSheet ?? shown,
              Self.identity(current) == identity else { return }
        if instant || (card && contentHeight > 0 && expanded && abs(height - contentHeight) < Self.followStep) {
            instant = false
            contentHeight = height
        } else {
            withAnimation(animation) { contentHeight = height }
        }
    }

    private func update(_ next: MapChromeSheet?) {
        revision += 1
        let current = revision
        if let next {
            // 同一块面板的内容更新不能打断正在跟手的下滑
            if shown?.id != next.id, dragOffset != 0 { withAnimation(animation) { dragOffset = 0 } }
            shown = next
            if !expanded { withAnimation(animation) { expanded = true } }
            return
        }
        Task { @MainActor in
            try? await Task.sleep(for: Self.closeDelay)
            guard revision == current else { return }
            withAnimation(animation, completionCriteria: .logicallyComplete) {
                expanded = false
                dragOffset = 0
            } completion: {
                // 快速重开后，旧收起动画不能清掉新内容。
                guard revision == current, !expanded else { return }
                shown = nil
                contentHeight = 0
            }
        }
    }
}

// MARK: - 操作指引（v10）

private extension View {
    /// 操作指引当前要指出的控件：画高亮圈，并把它在根坐标系中的位置记为 frames["tour"]（随布局回传，网页据此挖空遮罩、摆放说明卡片）。
    /// 背景与叠层始终存在、只切换内容，控件本身的视图身份不变（玻璃形变、按压状态不受影响）。
    func tourMark<S: InsettableShape>(_ marked: Bool, shape: S, color: Color, inset: CGFloat = -4, model: MapChromeModel) -> some View {
        self
            .background {
                if marked {
                    Color.clear.onGeometryChange(for: CGRect.self, of: { proxy in
                        proxy.frame(in: .named(MapChromeView.coordinateSpaceName))
                    }, action: { rect in
                        model.setFrame("tour", rect)
                    })
                }
            }
            .overlay {
                if marked {
                    MapChromeTourRing(shape: shape, color: color, inset: inset)
                }
            }
    }
}

/// 操作指引的高亮圈：主题色描边加外晕，缓慢呼吸（减弱动态效果时静止），与网页指引的高亮框同一种样式。
/// 画在原生控件上：网页的遮罩在 WebView 里，盖不到原生控件，只能挖空它们下方的地图。
struct MapChromeTourRing<S: InsettableShape>: View {
    let shape: S
    let color: Color
    var inset: CGFloat = -4
    @Environment(\.accessibilityReduceMotion) private var reduceMotion

    var body: some View {
        let ring = shape
            .strokeBorder(color, lineWidth: 2.5)
            .shadow(color: color.opacity(0.6), radius: 5)
            .padding(inset)
        Group {
            if reduceMotion {
                ring
            } else {
                ring.phaseAnimator([false, true]) { content, expanded in
                    content
                        .scaleEffect(expanded ? 1.05 : 1)
                        .opacity(expanded ? 0.65 : 1)
                } animation: { _ in
                    .easeInOut(duration: 0.8)
                }
            }
        }
        .allowsHitTesting(false)
        .accessibilityHidden(true)
    }
}

/// 操作指引“更多功能”一步：手指从拖动条往上划的示意。cycle 每变一次播放一轮（与工具栏露出一截同一节拍）；
/// 每轮从透明开始、以透明结束，两轮之间不会看到手指往回移。不播放动画时静止停在拖动条上。
struct MapChromeSwipeHint: View {
    let color: Color
    let cycle: Int
    let animated: Bool

    private struct Pose {
        var y: CGFloat = 6
        var opacity: Double = 0
    }

    var body: some View {
        let hand = Image(systemName: "hand.point.up.left.fill")
            .font(.system(size: 34))
            .foregroundStyle(color)
            .shadow(color: .black.opacity(0.35), radius: 6, y: 2)
            // 指尖在图标左上角：往右挪一点，让指尖落在拖动条中间
            .offset(x: 10)
        Group {
            if animated {
                hand.keyframeAnimator(initialValue: Pose(), trigger: cycle) { content, pose in
                    content
                        .offset(y: pose.y)
                        .opacity(pose.opacity)
                } keyframes: { _ in
                    KeyframeTrack(\.y) {
                        MoveKeyframe(6)
                        LinearKeyframe(6, duration: 0.2)
                        CubicKeyframe(-52, duration: 0.7)
                        LinearKeyframe(-52, duration: 0.4)
                    }
                    KeyframeTrack(\.opacity) {
                        MoveKeyframe(0)
                        LinearKeyframe(1, duration: 0.2)
                        LinearKeyframe(1, duration: 0.7)
                        LinearKeyframe(0, duration: 0.4)
                    }
                }
            } else {
                hand.offset(y: 6)
            }
        }
        .allowsHitTesting(false)
        .accessibilityHidden(true)
    }
}

private struct MapChromeSearchResultsView: View {
    let results: MapChromeSearchResults
    let accent: Color
    let maxHeight: CGFloat
    let send: (String, String, Int) -> Void
    @State private var contentHeight: CGFloat = .greatestFiniteMagnitude

    var body: some View {
        let shape = RoundedRectangle(cornerRadius: MapChromeMenuPanel.cornerRadius, style: .continuous)
        ScrollView {
            VStack(alignment: .leading, spacing: 0) {
                ForEach(results.entries) { entry in
                    MapChromeSearchResultRow(entry: entry, accent: accent, token: results.token, send: send)
                }
            }
            .padding(.vertical, 5)
            .frame(maxWidth: .infinity, alignment: .leading)
        }
        .scrollBounceBehavior(.basedOnSize)
        .scrollDismissesKeyboard(.never)
        .onScrollGeometryChange(for: CGFloat.self, of: { $0.contentSize.height }) { _, height in
            if height > 0 { contentHeight = height.rounded(.up) }
        }
        .frame(height: min(maxHeight, contentHeight))
        .clipShape(shape)
        .chromeGlass(shape)
        .chromeGlassTransitionIdentity()
    }
}

private struct MapChromeSearchResultRow: View {
    let entry: MapChromeSearchResult
    let accent: Color
    let token: Int
    let send: (String, String, Int) -> Void
    @Environment(\.scenePhase) private var scenePhase
    @State private var isVisible = false

    var body: some View {
        content
            .onScrollVisibilityChange(threshold: 0.5) { isVisible = $0 }
            .task(id: isVisible && entry.trackExposure && scenePhase == .active ? token : nil) {
                guard isVisible, entry.trackExposure, scenePhase == .active else { return }
                try? await Task.sleep(for: .milliseconds(800))
                if !Task.isCancelled { send("exposure", entry.id, token) }
            }
    }

    @ViewBuilder private var content: some View {
        switch entry.kind {
        case .place, .recommendation:
            Button { send("result", entry.id, token) } label: {
                if entry.kind == .recommendation { recommendation } else { place }
            }
            .buttonStyle(.plain)
        case .button:
            Button { send("result", entry.id, token) } label: {
                Text(entry.title).frame(maxWidth: .infinity, minHeight: 32)
            }
            .buttonStyle(.bordered)
            .tint(accent)
            .disabled(entry.disabled)
            .padding(.horizontal, 12)
            .padding(.vertical, 5)
        case .heading:
            Text(entry.title)
                .font(.caption.weight(.semibold))
                .foregroundStyle(FM.textSecondary)
                .accessibilityAddTraits(.isHeader)
                .padding(.horizontal, 12)
                .padding(.vertical, 6)
        case .loading, .message, .error:
            HStack(spacing: 8) {
                if entry.kind == .loading {
                    ProgressView().controlSize(.small).tint(accent).accessibilityHidden(true)
                }
                Text(entry.title)
                    .font(.footnote)
                    .foregroundStyle(entry.kind == .error ? FM.dangerText : FM.textSecondary)
            }
            .frame(maxWidth: .infinity, alignment: .leading)
            .padding(.horizontal, 12)
            .padding(.vertical, 9)
        }
    }

    private var place: some View {
        VStack(alignment: .leading, spacing: 4) {
            HStack(spacing: 7) {
                Text(entry.title).font(.subheadline).lineLimit(2)
                if let provider = entry.badge {
                    Text(provider)
                        .font(.caption2.weight(.semibold))
                        .foregroundStyle(FM.textSecondary)
                }
            }
            HStack(spacing: 8) {
                if let subtitle = entry.subtitle { Text(subtitle).lineLimit(1) }
                Spacer(minLength: 0)
                if let detail = entry.detail { Text(detail).fixedSize() }
            }
            .font(.caption)
            .foregroundStyle(FM.textSecondary)
        }
        .foregroundStyle(FM.textPrimary)
        .padding(.horizontal, 12)
        .padding(.vertical, 8)
        .frame(maxWidth: .infinity, minHeight: 44, alignment: .leading)
        .contentShape(Rectangle())
    }

    private var recommendation: some View {
        let shape = RoundedRectangle(cornerRadius: FM.Radius.md, style: .continuous)
        return VStack(alignment: .leading, spacing: 5) {
            HStack(alignment: .firstTextBaseline, spacing: 8) {
                Label(entry.detail ?? "", systemImage: "fork.knife").font(.caption.weight(.semibold))
                Spacer(minLength: 0)
                badge
            }
            Text(entry.title).font(.headline)
            if let subtitle = entry.subtitle {
                Text(subtitle).font(.caption).foregroundStyle(FM.textSecondary)
            }
            if let reason = entry.reason {
                Text(reason).font(.footnote).fixedSize(horizontal: false, vertical: true)
            }
        }
        .foregroundStyle(FM.textPrimary)
        .padding(12)
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(accent.opacity(0.06), in: shape)
        .overlay(shape.strokeBorder(accent.opacity(0.5), lineWidth: 1))
        .contentShape(shape)
        .padding(.horizontal, 10)
        .padding(.vertical, 5)
    }

    @ViewBuilder private var badge: some View {
        if let text = entry.badge {
            Text(text)
                .font(.caption2.weight(.semibold))
                .foregroundStyle(FM.textPrimary)
                .padding(.horizontal, 6)
                .padding(.vertical, 2)
                .background(accent.opacity(0.16), in: Capsule())
        }
    }
}

/// v12：小红点（头像、面板行）
struct MapChromeBadgeDot: View {
    var body: some View {
        Circle()
            .fill(FM.danger)
            .frame(width: 10, height: 10)
            .overlay(Circle().stroke(Color.white, lineWidth: 1.5))
            .accessibilityHidden(true)
    }
}

/// 拖动条的点按范围：与小横条同一中心线、120pt 宽，底边与拖动条对齐，向上多出 rise（14pt 的拖动条加上 30pt 共 44pt 高）
struct MapChromeGrabberHitShape: Shape {
    static let width: CGFloat = 120
    static let rise: CGFloat = 30

    func path(in rect: CGRect) -> Path {
        Path(CGRect(x: rect.midX - Self.width / 2, y: rect.minY - Self.rise, width: Self.width, height: rect.height + Self.rise))
    }
}
