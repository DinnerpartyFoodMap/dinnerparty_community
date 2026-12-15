import UIKit
import SwiftUI

/// 地点卡片的 UIKit 呈现（代替 SwiftUI .sheet）。住民菜单、我的收藏、随机美食不走这里，
/// 而是由 MapChromeView 在工具栏上方用共享玻璃外壳承载（MapChromeMorphingPanel），与工具栏同一种 Liquid Glass。
/// SwiftUI 的 .sheet 不知道宿主已经呈现了别的界面：例如分享时插件先弹出系统分享面板，
/// 随后网页的分享浮层关闭、地点卡片恢复，.sheet 会把分享面板顶掉，自己又因宿主“正在呈现”而弹出失败，
/// 状态卡在“已呈现”，之后点其他地点也不再出现卡片。这里自己持有面板控制器，按期望状态对账：
/// - 宿主正在呈现其他界面（系统分享、相册、网页弹出的选择器……）时不弹出，每 0.3 秒检查一次，空闲后再弹出；
/// - 自己的面板上方还叠着其他界面（大图预览）时不收起，否则会连带关闭它；
/// - 同一面板（id 不变）只原地刷新内容与停靠高度。
final class MapChromeSheetPresenter: NSObject {
    static let compactDetent = UISheetPresentationController.Detent.Identifier("foodmap.compact")
    /// 地点卡片第一段占最大停靠高度的比例：停靠高度不含状态栏与底部安全区，0.36 约等于整屏的三分之一
    static let compactFraction: CGFloat = 0.36

    private weak var host: UIViewController?
    private let model: MapChromeModel
    private var controller: UIViewController?
    /// 正在显示的面板（id 为 sheetId#token）
    private var presented: MapChromeSheet?
    /// 弹出 / 收起动画进行中的序号（0 表示空闲）：系统不允许两个转场同时进行
    private var transition = 0
    private var transitionSeq = 0
    private var updateScheduled = false
    private var retryScheduled = false

    init(host: UIViewController, model: MapChromeModel) {
        self.host = host
        self.model = model
        super.init()
    }

    /// 合并同一轮的多次状态变化，下一轮主循环再对账
    func setNeedsUpdate() {
        guard !updateScheduled else { return }
        updateScheduled = true
        DispatchQueue.main.async { [weak self] in
            guard let self else { return }
            self.updateScheduled = false
            self.reconcile()
        }
    }

    /// 停靠高度依赖的内容变化（卡片摘要高度、菜单行数）：重新计算，不改变当前停靠段
    func invalidateDetents() {
        guard let sheet = shownController?.sheetPresentationController else { return }
        sheet.animateChanges { sheet.invalidateDetents() }
    }

    /// 卡片的“详情”按钮：在摘要与全屏详情之间切换
    func toggleCardExpanded() {
        guard presented?.isCard == true, let sheet = shownController?.sheetPresentationController else { return }
        let expand = sheet.selectedDetentIdentifier != .large
        sheet.animateChanges {
            sheet.selectedDetentIdentifier = expand ? .large : Self.compactDetent
        }
        // 代码修改停靠段不会回调代理
        model.cardExpanded = expand
    }

    private var shownController: UIViewController? {
        guard let controller, controller.presentingViewController != nil else { return nil }
        return controller
    }

    private func reconcile() {
        guard transition == 0, let host else { return }
        if controller != nil, shownController == nil {
            // 已经不在屏幕上（下滑由代理处理，这里兜底其他途径）
            clearPresented()
        }
        let desired = model.layout.isPad ? nil : model.presentedCard
        if let controller = shownController, let presented {
            if let desired, desired.id == presented.id, desired.style == presented.style {
                // 同一面板原地更新：内容由 SwiftUI 观察模型刷新，这里只更新停靠高度
                if desired != presented {
                    self.presented = desired
                    invalidateDetents()
                }
                return
            }
            if controller.presentedViewController != nil {
                retryLater()
                return
            }
            let id = beginTransition()
            controller.dismiss(animated: true) { [weak self] in
                guard let self else { return }
                self.endTransition(id)
                if self.controller === controller { self.clearPresented() }
                self.setNeedsUpdate()
            }
            return
        }
        guard let desired else { return }
        if host.presentedViewController != nil || host.view.window == nil || host.transitionCoordinator != nil {
            retryLater()
            return
        }
        present(desired, from: host)
    }

    private func present(_ sheet: MapChromeSheet, from host: UIViewController) {
        let root = MapChromeSheetRoot(model: model, initial: sheet, onToggleCard: { [weak self] in
            self?.toggleCardExpanded()
        })
        let controller = MapChromeHostingController(rootView: root, model: model)
        // 背景交给系统：iOS 26 的面板是 Liquid Glass，视图不铺底色；更早的系统面板本身透明，铺整页底色
        controller.view.backgroundColor = ChromeMaterial.glassAvailable ? .clear : FM.UI.bgBase
        controller.modalPresentationStyle = .pageSheet
        if let sheetController = controller.sheetPresentationController {
            configure(sheetController)
            sheetController.delegate = self
        }
        self.controller = controller
        presented = sheet
        let id = beginTransition()
        host.present(controller, animated: true) { [weak self] in
            self?.endTransition(id)
            self?.setNeedsUpdate()
        }
    }

    private func configure(_ sheet: UISheetPresentationController) {
        let model = self.model
        // 第一段约占屏幕三分之一：标题与操作按钮下面再露出一段简介（摘要本身更高时以摘要为准）；上滑到全屏显示完整详情
        let compact = UISheetPresentationController.Detent.custom(identifier: Self.compactDetent) { context in
            min(max(model.cardSummaryHeight, context.maximumDetentValue * MapChromeSheetPresenter.compactFraction), context.maximumDetentValue)
        }
        sheet.detents = [compact, .large()]
        // 跨过 iPad 分屏断点只切换容器，同一个地点仍保留原来的展开状态。
        sheet.selectedDetentIdentifier = model.cardExpanded ? .large : Self.compactDetent
        // 第一段不压暗：地图仍可拖动、点选其他地点；全屏详情为模态
        sheet.largestUndimmedDetentIdentifier = Self.compactDetent
        sheet.prefersGrabberVisible = true
        sheet.prefersScrollingExpandsWhenScrolledToEdge = true
        sheet.prefersEdgeAttachedInCompactHeight = true
    }

    private func beginTransition() -> Int {
        transitionSeq += 1
        let id = transitionSeq
        transition = id
        // 呈现失败时系统不会调用完成回调：超时后按实际状态继续对账，避免永远卡在“转场中”
        DispatchQueue.main.asyncAfter(deadline: .now() + 1.5) { [weak self] in
            guard let self, self.transition == id else { return }
            self.endTransition(id)
            self.setNeedsUpdate()
        }
        return id
    }

    private func endTransition(_ id: Int) {
        if transition == id { transition = 0 }
    }

    private func retryLater() {
        guard !retryScheduled else { return }
        retryScheduled = true
        DispatchQueue.main.asyncAfter(deadline: .now() + 0.3) { [weak self] in
            guard let self else { return }
            self.retryScheduled = false
            self.reconcile()
        }
    }

    private func clearPresented() {
        controller = nil
        presented = nil
    }
}

extension MapChromeSheetPresenter: UISheetPresentationControllerDelegate {
    /// 用户下滑或点遮罩关闭：通知网页（同一 token 不会再弹出）
    func presentationControllerDidDismiss(_ presentationController: UIPresentationController) {
        guard presentationController.presentedViewController === controller else { return }
        clearPresented()
        model.dismissSheet()
        setNeedsUpdate()
    }

    func sheetPresentationControllerDidChangeSelectedDetentIdentifier(_ sheetPresentationController: UISheetPresentationController) {
        model.cardExpanded = sheetPresentationController.selectedDetentIdentifier == .large
    }
}

/// 面板内容入口。只显示创建时那一个面板：换成别的面板时，正在收起的旧面板保留最后一次内容，不闪成新面板。
struct MapChromeSheetRoot: View {
    @ObservedObject var model: MapChromeModel
    let initial: MapChromeSheet
    let onToggleCard: () -> Void

    var body: some View {
        let live = model.sheetContent.flatMap { $0.id == initial.id ? $0 : nil }
        let sheet = live ?? initial
        MapChromePlaceCard(model: model, sheet: sheet, onToggleExpand: onToggleCard)
        .tint(Color(uiColor: model.theme.primary))
        .environment(\.colorScheme, model.theme.dark ? .dark : .light)
        .environment(\.chromeGlass, model.glass)
        .dynamicTypeSize(...DynamicTypeSize.xxLarge)
    }
}

/// 住民菜单 / 我的收藏 / 随机美食 / 筛选 / 评价 / 打卡的正文。玻璃外壳由 MapChromeMorphingPanel 持有并缩回右侧按钮。
/// 不再用 UIKit 系统面板：iOS 26 半屏面板的系统玻璃比工具栏的 Glass.regular 更厚、更亮，两者看起来不一致。
/// 交互与系统面板一致：右上角关闭、拖住顶部下滑关闭、点地图关闭（PassThroughHostView）；内容超出可用高度时滚动。
struct MapChromeMenuPanel: View {
    @ObservedObject var model: MapChromeModel
    let sheet: MapChromeSheet
    /// 面板可用的最大高度（工具栏上方的空间）
    let maxHeight: CGFloat
    @State private var contentHeight: CGFloat = 0
    @State private var randomScopeOpen = false
    /// 拖动整个共享外壳，避免文字与玻璃分离。
    @Binding var dragOffset: CGFloat
    /// 系统中断手势时 onEnded 不一定执行，GestureState 仍会自动复位并通知外壳。
    @GestureState(resetTransaction: Transaction(animation: .spring(response: 0.36, dampingFraction: 0.86)))
    private var gestureOffset: CGFloat = 0

    static let cornerRadius: CGFloat = 32
    static let grabberHeight: CGFloat = 14

    private var accent: Color { Color(uiColor: model.theme.primary) }
    /// 玻璃上的分组底色（与地点卡片一致）
    private var groupFill: Color { Color(uiColor: .tertiarySystemFill) }

    var body: some View {
        let bodyLimit = max(120, maxHeight - Self.grabberHeight - 64)
        let scrolls = contentHeight > bodyLimit
        VStack(spacing: 0) {
            // 拖动条 + 标题行：拖住下滑关闭
            VStack(spacing: 0) {
                Capsule()
                    .fill(.secondary)
                    .frame(width: 36, height: 5)
                    .opacity(0.55)
                    .frame(maxWidth: .infinity)
                    .frame(height: Self.grabberHeight)
                header
                    .padding(.horizontal, 12)
                    .padding(.bottom, 8)
            }
            .contentShape(Rectangle())
            .gesture(dismissGesture)
            ScrollViewReader { reader in
                ScrollView {
                    content
                        .onGeometryChange(for: CGFloat.self, of: { proxy in
                            proxy.size.height
                        }, action: { height in
                            contentHeight = height
                        })
                }
                .scrollDisabled(!scrolls)
                .scrollBounceBehavior(.basedOnSize)
                .scrollDismissesKeyboard(.interactively)
                .frame(height: min(contentHeight, bodyLimit))
                // 从店卡回到收藏：滚到刚才点开的那一行（内容高度量出来、可以滚动之后）
                .onChange(of: scrolls) { _, canScroll in
                    guard canScroll, let row = sheet.focusRow else { return }
                    reader.scrollTo(row, anchor: .center)
                }
            }
        }
        .frame(maxWidth: .infinity)
        .onChange(of: gestureOffset) { _, next in dragOffset = next }
        .onDisappear { dragOffset = 0 }
        .accessibilityElement(children: .contain)
        .accessibilityAction(.escape) { model.dismissSheet() }
    }

    private var dismissGesture: some Gesture {
        DragGesture(minimumDistance: 6, coordinateSpace: .global)
            .updating($gestureOffset) { value, state, _ in
                // 只跟随向下拖；向上拖带阻尼。提交中（locked）不能下滑关闭，面板不跟手
                guard !sheet.locked else { return }
                let y = value.translation.height
                state = y >= 0 ? y : y * 0.15
            }
            .onEnded { value in
                if value.translation.height > 80 || value.predictedEndTranslation.height > 220 {
                    model.dismissSheet()
                }
            }
    }

    @ViewBuilder
    private var header: some View {
        if let leading = sheet.leading {
            // 协议字段 leading 的文字操作放左，关闭钮固定右上角，
            // 标题仍在整行居中，两侧按钮叠在上面
            ZStack(alignment: .top) {
                titleBlock
                    .padding(.horizontal, 104)
                HStack(alignment: .top) {
                    leadingButton(leading)
                    Spacer(minLength: 0)
                    closeButton
                }
            }
        } else {
            HStack(alignment: .top, spacing: 12) {
                Color.clear.frame(width: 52, height: 52)
                titleBlock
                closeButton
            }
        }
    }

    private func leadingButton(_ row: MapChromeSheetRow) -> some View {
        Button {
            model.selectSheetRow(row)
        } label: {
            Text(row.title)
                .font(.subheadline.weight(.semibold))
                .lineLimit(1)
                .foregroundStyle(row.tone == "danger" ? FM.dangerText : accent)
                .padding(.horizontal, 14)
                .frame(height: 44)
                .background(Capsule().fill(Color.primary.opacity(0.1)))
                .contentShape(Capsule())
        }
        .buttonStyle(.plain)
        .disabled(row.disabled)
        .opacity(row.disabled ? 0.45 : 1)
        .accessibilityLabel(Text(row.title))
    }

    private var titleBlock: some View {
        VStack(spacing: 2) {
            Text(sheet.title)
                .font(.title3.weight(.bold))
                .lineLimit(1)
                .minimumScaleFactor(0.8)
            if let subtitle = sheet.subtitle {
                Text(subtitle)
                    .font(.subheadline)
                    .foregroundStyle(.secondary)
                    .lineLimit(sheet.sheetId == "random" ? 3 : 1)
            }
        }
        .multilineTextAlignment(.center)
        .frame(maxWidth: .infinity)
        .accessibilityElement(children: .combine)
        .accessibilityAddTraits(.isHeader)
    }

    private var closeButton: some View {
        NativeCloseButton(label: model.text("close", "关闭")) {
            model.dismissSheet()
        }
        // v19 提交中（打卡）不能关闭
        .disabled(sheet.locked)
        .opacity(sheet.locked ? 0.45 : 1)
    }

    private var content: some View {
        VStack(alignment: .leading, spacing: 16) {
            if let message = sheet.message {
                messageView(message)
            }
            if let detail = sheet.detail, !detail.isEmpty {
                Text(detail)
                    .font(.body)
                    .fixedSize(horizontal: false, vertical: true)
            }
            if sheet.sheetId == "random" {
                randomPlaceContent
            } else { ForEach(sheet.paragraphs) { paragraph in
                VStack(alignment: .leading, spacing: 6) {
                    if let title = paragraph.title, !title.isEmpty {
                        Text(title).font(.headline)
                    }
                    Text(paragraph.text)
                        .font(.subheadline)
                        .foregroundStyle(.secondary)
                        .fixedSize(horizontal: false, vertical: true)
                }
            } }
            ForEach(sheet.sections) { section in
                if sheet.sheetId == "random" && section.id == "random-center" {
                    randomCenterMenu(section)
                } else if sheet.sheetId == "random" && section.id == "random-radius" {
                    EmptyView() // 范围芯片与中心选项共同呈现在同一个弹出面板。
                } else {
                    sectionView(section)
                }
            }
            if !sheet.actions.isEmpty {
                if sheet.capsuleActions {
                    HStack(spacing: 10) {
                        ForEach(sheet.actions) { row in
                            capsuleAction(row)
                        }
                    }
                } else {
                VStack(spacing: 0) {
                    ForEach(Array(sheet.actions.enumerated()), id: \.element.id) { index, row in
                        if index > 0 { Divider().padding(.leading, 56) }
                        rowButton(row, footnote: false)
                    }
                }
                .background(groupFill)
                .clipShape(RoundedRectangle(cornerRadius: 20, style: .continuous))
                }
            }
            if let caption = sheet.caption, !caption.isEmpty {
                Text(caption)
                    .font(.footnote)
                    .foregroundStyle(.secondary)
            }
        }
        .padding(.horizontal, 12)
        .padding(.bottom, 14)
    }

    @ViewBuilder
    private var randomPlaceContent: some View {
        let paragraphs = sheet.paragraphs.filter { $0.id != "candidates" }
        if !paragraphs.isEmpty {
            VStack(alignment: .leading, spacing: 12) {
                ForEach(paragraphs) { paragraph in
                    if let title = paragraph.title, !title.isEmpty {
                        Text(title).font(.title3.weight(.semibold))
                    }
                    Text(paragraph.text)
                        .font(paragraph.id == "description" ? .body : .subheadline)
                        .lineSpacing(4)
                        .lineLimit(paragraph.id == "description" ? 3 : nil)
                        .truncationMode(.tail)
                        .fixedSize(horizontal: false, vertical: true)
                        .textSelection(.enabled)
                }
            }
            .foregroundStyle(Color.primary)
            .padding(16)
            .frame(maxWidth: .infinity, alignment: .leading)
            .background(FM.bgSurface, in: RoundedRectangle(cornerRadius: FM.Radius.lg, style: .continuous))
            .overlay(RoundedRectangle(cornerRadius: FM.Radius.lg, style: .continuous).strokeBorder(FM.border, lineWidth: 1))
        }
        if let candidates = sheet.paragraphs.first(where: { $0.id == "candidates" }) {
            Text(candidates.text).font(.footnote).foregroundStyle(.secondary)
                .fixedSize(horizontal: false, vertical: true)
        }
    }

    private func randomCenterMenu(_ section: MapChromeSheetSection) -> some View {
        Button { randomScopeOpen.toggle() } label: {
            HStack(spacing: 8) {
                Image(systemName: "mappin.and.ellipse")
                Text(section.title ?? "").fixedSize(horizontal: false, vertical: true)
                Spacer(minLength: 4)
                Image(systemName: "chevron.down")
            }
            .font(.subheadline.weight(.semibold))
            .padding(.horizontal, 14)
            .frame(minHeight: 44)
            .foregroundStyle(accent.fmReadableText)
        }
        .buttonStyle(.plain)
        .disabled(section.rows.allSatisfy { $0.disabled })
        .popover(isPresented: $randomScopeOpen) {
            VStack(alignment: .leading, spacing: 12) {
                Text(section.footer ?? "").font(.footnote).foregroundStyle(.secondary)
                ForEach(section.rows) { row in
                    Button {
                        randomScopeOpen = false
                        model.selectSheetRow(row)
                    } label: {
                        HStack(spacing: 12) {
                            Image(systemName: row.symbol ?? "map").frame(width: 24)
                            Text(row.title)
                            Spacer(minLength: 4)
                            if row.tone == "accent" { Image(systemName: "checkmark").foregroundStyle(accent) }
                        }
                        .font(.body).foregroundStyle(Color.primary)
                        .frame(minHeight: 44).contentShape(Rectangle())
                    }
                    .buttonStyle(.plain).disabled(row.disabled)
                }
                if let radius = sheet.sections.first(where: { $0.id == "random-radius" }) {
                    Text(radius.title ?? "").font(.footnote).foregroundStyle(.secondary)
                    NativeFlowLayout(spacing: 8, lineSpacing: 8) {
                        ForEach(radius.rows) { row in
                            Button {
                                randomScopeOpen = false
                                model.selectSheetRow(row)
                            } label: {
                                Text(row.title).font(.footnote.weight(row.tone == "accent" ? .semibold : .medium))
                                    .foregroundStyle(row.tone == "accent" ? accent.fmReadableText : Color.primary)
                                    .nativeChip(selected: row.tone == "accent", tint: accent)
                            }
                            .buttonStyle(.plain).disabled(row.disabled)
                        }
                    }
                }
            }
            .padding(16).frame(width: 288)
            // Popover 是独立的呈现层，不能只依赖地图正文的 colorScheme。
            // 同步 SwiftUI 和系统呈现的外观，让文字与 Liquid Glass 都跟随地图主题。
            .chromeGlass(RoundedRectangle(cornerRadius: FM.Radius.lg, style: .continuous), elevated: false)
            .environment(\.colorScheme, model.theme.dark ? .dark : .light)
            .preferredColorScheme(model.theme.dark ? .dark : .light)
            .tint(accent)
            .presentationBackground(.clear)
            .presentationCompactAdaptation(.popover)
        }
    }

    private func messageView(_ message: String) -> some View {
        HStack(spacing: 10) {
            if sheet.messageTone == "loading" {
                ProgressView()
            } else if sheet.messageTone == "success" {
                // v19 打卡成功
                Image(systemName: "checkmark.circle.fill")
                    .font(.body.weight(.semibold))
                    .foregroundStyle(FM.success)
                    .accessibilityHidden(true)
            }
            Text(message)
                .foregroundStyle(sheet.messageTone == "danger" ? FM.dangerText
                    : (sheet.messageTone == "success" ? FM.successText : Color.secondary))
                .multilineTextAlignment(.center)
                .fixedSize(horizontal: false, vertical: true)
        }
        .frame(maxWidth: .infinity, minHeight: 44)
    }

    /// 并排的胶囊按钮（随机美食、评价、打卡）：主操作（accent）主题色实心，其余浅底。
    /// 面板提交中（locked）时，禁用的主操作前面转圈
    private func capsuleAction(_ row: MapChromeSheetRow) -> some View {
        let prominent = row.tone == "accent"
        let busy = sheet.locked && row.disabled && prominent
        let foreground = prominent ? Color(uiColor: model.theme.onPrimary) : (row.tone == "danger" ? FM.dangerText : Color.primary)
        return Button { model.selectSheetRow(row) } label: {
            HStack(spacing: 8) {
                if busy {
                    ProgressView().tint(foreground)
                } else if let symbol = row.symbol {
                    Image(systemName: symbol)
                }
                Text(row.title)
            }
            .font(.subheadline.weight(.semibold))
            .multilineTextAlignment(.center)
            .fixedSize(horizontal: false, vertical: true)
            .frame(maxWidth: .infinity, minHeight: 52)
            .padding(.horizontal, 10)
            .foregroundStyle(foreground)
            .background(prominent ? accent : FM.bgOverlay, in: Capsule())
            .contentShape(Capsule())
        }
        .buttonStyle(.plain)
        .disabled(row.disabled)
        // 随机美食加载中保持原样；其余面板禁用时半透明（设计参考 7.1），转圈的主操作不变淡
        .opacity(row.disabled && sheet.sheetId != "random" && !busy ? 0.45 : 1)
        .accessibilityLabel(Text(row.title))
    }

    private func sectionView(_ section: MapChromeSheetSection) -> some View {
        VStack(alignment: .leading, spacing: 8) {
            // v19：提示块的标题与脚注画在块里，输入框的标题由输入框自己画（右侧有“收起键盘”）
            let titleInside = section.style == "note" || section.style == "input"
            if let range = section.range {
                // v15 双头拉杆：标题与当前范围在同一行（与网页一致），拖动时实时更新，松手回传
                MapChromeRangeSlider(title: section.title ?? "", range: range, accent: accent) { low, high in
                    model.selectSheetRange(range, low: low, high: high)
                }
                .padding(.horizontal, 4)
            } else if let title = section.title, !titleInside {
                Text(title)
                    .font(.headline)
                    .padding(.horizontal, 4)
                    .accessibilityAddTraits(.isHeader)
            }
            if section.menu {
                // v16 下拉菜单（地图筛选的省 / 市 / 区）：标题在上，菜单按钮显示当前选中项
                menuPicker(section)
            } else if section.chips {
                // v14 标签（地图筛选）：可换行排列，点按不收起面板
                NativeFlowLayout(spacing: 8, lineSpacing: 8) {
                    ForEach(section.rows) { row in
                        chipButton(row)
                    }
                }
                .padding(.horizontal, 4)
            } else if section.style == "stat" {
                statView(section)
            } else if section.style == "note" {
                noteView(section)
            } else if section.style == "bars" {
                barsView(section)
            } else if section.style == "grid" {
                gridView(section)
            } else if section.style == "photos" {
                photosView(section)
            } else if section.style == "input", let field = section.field {
                MapChromeSheetInput(model: model, title: section.title, field: field, accent: accent)
                    .id(field.id)
            } else if !section.rows.isEmpty {
                VStack(spacing: 0) {
                    ForEach(Array(section.rows.enumerated()), id: \.element.id) { index, row in
                        if index > 0 {
                            // 分隔线从文字处开始：行内边距 16 + 图标宽度 + 间距 12
                            Divider().padding(.leading, section.footnote ? 48 : 56)
                        }
                        rowButton(row, footnote: section.footnote)
                            .id(row.id)
                    }
                }
                .background(groupFill)
                .clipShape(RoundedRectangle(cornerRadius: 20, style: .continuous))
            }
            if let footer = section.footer, !titleInside {
                Text(footer)
                    .font(.footnote)
                    .foregroundStyle(.secondary)
                    .fixedSize(horizontal: false, vertical: true)
                    .padding(.horizontal, 4)
            }
        }
    }

    // MARK: v19 评价与打卡的分组样式

    /// 行语气的颜色（图标、描边、填充）：与网页 rating.js 的四档同色（设计参考 1.4）
    private func toneColor(_ tone: String?) -> Color? {
        switch tone {
        case "success", "include": return FM.success
        case "accent": return accent
        case "warning": return FM.warning
        case "danger", "exclude": return FM.danger
        case "info": return FM.info
        default: return nil
        }
    }

    /// 行语气的文字色：语义色的文字变体、加深的主色，保证浅底上的对比度
    private func toneTextColor(_ tone: String?) -> Color? {
        switch tone {
        case "success", "include": return FM.successText
        case "accent": return accent.fmReadableText
        case "warning": return FM.warningText
        case "danger", "exclude": return FM.dangerText
        case "info": return FM.infoText
        default: return nil
        }
    }

    /// stat：评价档位大字（“均线之上 3.4”）。行标题按语气着色、副标题是分数；没有副标题时是一句小一号的提示（还没有评价）
    private func statView(_ section: MapChromeSheetSection) -> some View {
        VStack(alignment: .leading, spacing: 4) {
            ForEach(section.rows) { row in
                HStack(alignment: .center, spacing: 10) {
                    if let tint = toneColor(row.tone) {
                        MapChromeSkinImage(source: row.image, template: row.imageTemplate, width: 28, height: 28) {
                            Image(systemName: row.symbol ?? "hand.thumbsup")
                                .font(.system(size: 22, weight: .semibold))
                        }
                        .foregroundStyle(tint)
                        .frame(width: 30, height: 30)
                    }
                    (Text(row.title).foregroundStyle(toneTextColor(row.tone) ?? Color.primary)
                     + Text(row.subtitle.map { "  \($0)" } ?? "").foregroundStyle(Color.primary).monospacedDigit())
                        .font(row.subtitle == nil ? Font.title3.bold() : Font.title2.bold())
                        .fixedSize(horizontal: false, vertical: true)
                    Spacer(minLength: 0)
                }
                .accessibilityElement(children: .combine)
            }
        }
        .padding(.horizontal, 4)
    }

    /// note：语气浅底的提示块（低分风险、预计你会给）。标题与脚注画在块里；
    /// 有副标题的行是“档位 + 分数”，副标题等于 subtitleEmphasis 时分数加粗放大
    private func noteView(_ section: MapChromeSheetSection) -> some View {
        let tint = section.rows.first.flatMap { toneColor($0.tone) }
        let shape = RoundedRectangle(cornerRadius: 20, style: .continuous)
        return VStack(alignment: .leading, spacing: 4) {
            if let title = section.title {
                Text(title)
                    .font(.footnote)
                    .foregroundStyle(.secondary)
            }
            ForEach(section.rows) { row in
                HStack(alignment: .firstTextBaseline, spacing: 8) {
                    if let symbol = row.symbol {
                        Image(systemName: symbol)
                            .font(.subheadline.weight(.semibold))
                            .foregroundStyle(toneColor(row.tone) ?? Color.secondary)
                            .accessibilityHidden(true)
                    }
                    if let subtitle = row.subtitle {
                        let emphasized = row.subtitleEmphasis == subtitle
                        (Text(row.title).foregroundStyle(toneTextColor(row.tone) ?? Color.primary).font(.headline)
                         + Text(" ")
                         + Text(subtitle).foregroundStyle(Color.primary).font(emphasized ? Font.title2.bold() : Font.headline).monospacedDigit())
                    } else {
                        Text(row.title)
                            .font(.subheadline)
                            .foregroundStyle(toneTextColor(row.tone) ?? Color.primary)
                            .fixedSize(horizontal: false, vertical: true)
                    }
                }
            }
            if let footer = section.footer {
                Text(footer)
                    .font(.footnote)
                    .foregroundStyle(.secondary)
                    .fixedSize(horizontal: false, vertical: true)
            }
        }
        .padding(12)
        .frame(maxWidth: .infinity, alignment: .leading)
        .background((tint ?? Color.primary).opacity(tint == nil ? 0.06 : 0.12), in: shape)
        .accessibilityElement(children: .combine)
    }

    /// bars：分布条。左边档位名，中间按 value（0–1）画条，右边人数（badge）；读屏读行副标题（“强烈推荐 7 人”）
    private func barsView(_ section: MapChromeSheetSection) -> some View {
        VStack(spacing: 8) {
            ForEach(section.rows) { row in
                HStack(spacing: 10) {
                    Text(row.title)
                        .font(.footnote)
                        .foregroundStyle(.secondary)
                        .lineLimit(1)
                        .minimumScaleFactor(0.8)
                        .frame(width: 64, alignment: .leading)
                    Capsule()
                        .fill(Color.primary.opacity(0.1))
                        .frame(height: 8)
                        .overlay(alignment: .leading) {
                            GeometryReader { proxy in
                                Capsule()
                                    .fill(toneColor(row.tone) ?? accent)
                                    .frame(width: proxy.size.width * CGFloat(row.value ?? 0))
                            }
                        }
                        .animation(.easeOut(duration: 0.2), value: row.value)
                    Text(row.badge ?? "")
                        .font(.footnote.monospacedDigit())
                        .foregroundStyle(.secondary)
                        .frame(minWidth: 28, alignment: .trailing)
                }
                .accessibilityElement(children: .ignore)
                .accessibilityLabel(Text(row.subtitle ?? row.title))
            }
        }
        .padding(.horizontal, 4)
    }

    /// grid：两列选项格（自己的评价）。每格图标、档位名与一句说明；选中的一格语气色描边、浅底（同添加地点表单的评价）
    private func gridView(_ section: MapChromeSheetSection) -> some View {
        VStack(spacing: 8) {
            ForEach(Array(stride(from: 0, to: section.rows.count, by: 2)), id: \.self) { start in
                HStack(spacing: 8) {
                    optionTile(section.rows[start])
                    if start + 1 < section.rows.count {
                        optionTile(section.rows[start + 1])
                    } else {
                        Color.clear.frame(maxWidth: .infinity)
                    }
                }
                .fixedSize(horizontal: false, vertical: true)
            }
        }
    }

    private func optionTile(_ row: MapChromeSheetRow) -> some View {
        let color = toneColor(row.tone) ?? accent
        let shape = RoundedRectangle(cornerRadius: FM.Radius.md, style: .continuous)
        return Button {
            model.selectSheetRow(row)
        } label: {
            HStack(spacing: 10) {
                MapChromeSkinImage(source: row.image, template: row.imageTemplate, width: 26, height: 26) {
                    Image(systemName: row.symbol ?? "hand.thumbsup")
                        .font(.system(size: 20, weight: .semibold))
                }
                .foregroundStyle(color)
                .frame(width: 28)
                VStack(alignment: .leading, spacing: 2) {
                    Text(row.title)
                        .font(.subheadline.weight(.bold))
                        .foregroundStyle(row.selected ? (toneTextColor(row.tone) ?? accent.fmReadableText) : Color.primary)
                        .lineLimit(1)
                        .minimumScaleFactor(0.8)
                    if let subtitle = row.subtitle {
                        Text(subtitle)
                            .font(.caption)
                            .foregroundStyle(.secondary)
                            .lineLimit(2)
                    }
                }
                Spacer(minLength: 0)
            }
            .padding(.horizontal, 12)
            .padding(.vertical, 10)
            .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .leading)
            .frame(minHeight: 60)
            .background(shape.fill(color.opacity(row.selected ? 0.16 : 0.06)))
            .overlay(shape.strokeBorder(row.selected ? color : color.opacity(0.3), lineWidth: row.selected ? 2 : 1))
            .contentShape(shape)
        }
        .buttonStyle(.plain)
        .disabled(row.disabled)
        .opacity(row.disabled && !row.selected ? 0.5 : 1)
        .accessibilityLabel(Text(row.subtitle.map { "\(row.title)，\($0)" } ?? row.title))
        .accessibilityAddTraits(row.selected ? .isSelected : [])
    }

    /// photos：横排的方形缩略图（已选照片，点按移除，badge 为 "remove" 时右上角画移除标记）；没有图片的行画成虚线框的添加按钮
    private func photosView(_ section: MapChromeSheetSection) -> some View {
        VStack(alignment: .leading, spacing: 8) {
            ScrollView(.horizontal, showsIndicators: false) {
                HStack(spacing: 8) {
                    ForEach(section.rows) { row in
                        photoTile(row)
                    }
                }
                .padding(.horizontal, 4)
            }
        }
    }

    private func photoTile(_ row: MapChromeSheetRow) -> some View {
        let shape = RoundedRectangle(cornerRadius: FM.Radius.md, style: .continuous)
        let thumbnail = row.image.flatMap { MapChromeSkinImages.local($0) }
        return Button {
            model.selectSheetRow(row)
        } label: {
            ZStack(alignment: .topTrailing) {
                if let thumbnail {
                    Image(uiImage: thumbnail)
                        .resizable()
                        .scaledToFill()
                        .frame(width: 72, height: 72)
                        .clipShape(shape)
                } else {
                    Image(systemName: row.symbol ?? "plus")
                        .font(.system(size: 22, weight: .semibold))
                        .foregroundStyle(row.badge == "remove" ? Color.secondary : accent)
                        .frame(width: 72, height: 72)
                        .background(Color.primary.opacity(0.07), in: shape)
                        .overlay(shape.strokeBorder(accent.opacity(0.4), style: StrokeStyle(lineWidth: 1, dash: [4, 3])))
                }
                if row.badge == "remove" {
                    Image(systemName: "xmark.circle.fill")
                        .symbolRenderingMode(.palette)
                        .foregroundStyle(FM.onScrim, FM.scrim)
                        .font(.system(size: 20))
                        .padding(4)
                        .accessibilityHidden(true)
                }
            }
            .contentShape(shape)
        }
        .buttonStyle(.plain)
        .disabled(row.disabled)
        .opacity(row.disabled ? 0.45 : 1)
        .accessibilityLabel(Text(row.subtitle.map { "\(row.title)，\($0)" } ?? row.title))
    }

    private func rowButton(_ row: MapChromeSheetRow, footnote: Bool) -> some View {
        Button {
            model.selectSheetRow(row)
        } label: {
            HStack(spacing: 12) {
                if let symbol = row.symbol {
                    Image(systemName: symbol)
                        .font(footnote ? Font.footnote : Font.body.weight(.semibold))
                        .foregroundStyle(row.tone == "danger" ? FM.dangerText : (footnote ? Color.secondary : accent))
                        .frame(width: footnote ? 20 : 28)
                }
                VStack(alignment: .leading, spacing: 2) {
                    Text(row.title)
                        .font(footnote ? Font.footnote : Font.body)
                        .foregroundStyle(titleStyle(row, footnote: footnote))
                        .lineLimit(2)
                    if let subtitle = row.subtitle {
                        Text(subtitle)
                            .font(.footnote)
                            .foregroundStyle(row.tone == "warning" ? FM.warningText : Color.secondary)
                            .lineLimit(1)
                    }
                }
                Spacer(minLength: 0)
                // v12：行尾小红点（"dot"）或小标签（被驳回的地点）
                if let badge = row.badge {
                    if badge == "dot" {
                        MapChromeBadgeDot()
                    } else {
                        Text(badge)
                            .font(.caption2.weight(.semibold))
                            .padding(.horizontal, 6)
                            .padding(.vertical, 2)
                            .foregroundStyle(FM.dangerText)
                            .background(Capsule().stroke(FM.danger.opacity(0.6), lineWidth: 1))
                    }
                }
            }
            .padding(.horizontal, 16)
            .padding(.vertical, 8)
            .frame(minHeight: footnote ? 44 : 52)
            .contentShape(Rectangle())
        }
        .buttonStyle(MapChromeRowButtonStyle())
        .disabled(row.disabled)
        .opacity(row.disabled ? 0.55 : 1)
        .accessibilityLabel(Text(row.subtitle.map { "\(row.title), \($0)" } ?? row.title))
    }

    /// 标签：未选为浅底；include 成功色、exclude 危险色（与网页筛选面板相同）、accent 主题色（描边 + 浅色底），选中时带图标
    /// 选中芯片的文字色：包含 / 排除用语义色的文字变体，主题色用加深的主色
    private func chipTextColor(_ row: MapChromeSheetRow) -> Color {
        switch row.tone {
        case "include": return FM.successText
        case "exclude": return FM.dangerText
        default: return accent.fmReadableText
        }
    }

    /// v16 下拉菜单：系统 Menu，选中项打勾；按钮与列表分组同一种底色与圆角
    private func menuPicker(_ section: MapChromeSheetSection) -> some View {
        let selected = section.rows.first { $0.tone == "accent" } ?? section.rows.first
        return Menu {
            ForEach(section.rows) { row in
                Button {
                    model.selectSheetRow(row)
                } label: {
                    if row.tone == "accent" {
                        Label(row.title, systemImage: "checkmark")
                    } else {
                        Text(row.title)
                    }
                }
                .disabled(row.disabled)
            }
        } label: {
            HStack(spacing: 8) {
                Text(selected?.title ?? "")
                    .foregroundStyle(Color.primary)
                    .lineLimit(1)
                Spacer(minLength: 8)
                Image(systemName: "chevron.up.chevron.down")
                    .font(.footnote.weight(.semibold))
                    .foregroundStyle(.secondary)
            }
            .padding(.horizontal, 16)
            .frame(minHeight: 48)
            .background(groupFill)
            .clipShape(RoundedRectangle(cornerRadius: 20, style: .continuous))
            .contentShape(Rectangle())
        }
        .accessibilityLabel(Text([section.title, selected?.title].compactMap { $0 }.joined(separator: "，")))
    }

    private func chipButton(_ row: MapChromeSheetRow) -> some View {
        let tint: Color? = {
            switch row.tone {
            case "include": return FM.success
            case "exclude": return FM.danger
            case "accent": return accent
            default: return nil
            }
        }()
        if row.tone == "link" {
            // v15 跟在标签后面的无边框文字（展开全部标签）：字号与标签相同，高度对齐标签
            return AnyView(Button {
                model.selectSheetRow(row)
            } label: {
                Text(row.title)
                    .font(.subheadline)
                    .foregroundStyle(accent)
                    .padding(.horizontal, 4)
                    .frame(minHeight: 36)
                    .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .disabled(row.disabled))
        }
        return AnyView(Button {
            model.selectSheetRow(row)
        } label: {
            HStack(spacing: 4) {
                if let symbol = row.symbol {
                    Image(systemName: symbol).font(.caption.weight(.bold))
                }
                Text(row.title).font(.subheadline.weight(tint == nil ? .regular : .semibold))
            }
            .padding(.horizontal, 12)
            .padding(.vertical, 8)
            .frame(minHeight: 36)
            .background((tint ?? Color.primary).opacity(tint == nil ? 0.08 : 0.16), in: Capsule())
            .overlay(Capsule().strokeBorder(tint ?? Color.clear, lineWidth: 1))
            // 选中的文字用加深的文字色（与网页 Chip 相同），底色与描边仍用本色
            .foregroundStyle(tint.map { _ in chipTextColor(row) } ?? Color.primary)
            .contentShape(Capsule())
        }
        .buttonStyle(.plain)
        .disabled(row.disabled)
        .opacity(row.disabled ? 0.55 : 1)
        .accessibilityLabel(Text(row.subtitle.map { "\(row.title), \($0)" } ?? row.title))
        .accessibilityAddTraits(tint == nil ? [] : .isSelected))
    }

    private func titleStyle(_ row: MapChromeSheetRow, footnote: Bool) -> Color {
        if row.tone == "danger" { return FM.dangerText }
        if row.tone == "muted" || footnote { return .secondary }
        return .primary
    }
}

/// v19 面板里的多行输入框（打卡的补充描述）。文字以原生为准：每次改动回传网页（sheet 事件 type "input"），
/// 网页下发的 value 只在新建时作为初始值（同一面板里网页的回声不会覆盖输入，避免打断输入法组字）。
/// 聚焦时标题右侧出现“收起键盘”；禁用（提交中）时收起键盘。
private struct MapChromeSheetInput: View {
    @ObservedObject var model: MapChromeModel
    let title: String?
    let field: MapChromeSheetField
    let accent: Color
    @State private var text: String
    @FocusState private var focused: Bool

    init(model: MapChromeModel, title: String?, field: MapChromeSheetField, accent: Color) {
        self.model = model
        self.title = title
        self.field = field
        self.accent = accent
        _text = State(initialValue: field.value)
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 8) {
            HStack(spacing: 8) {
                if let title {
                    Text(title)
                        .font(.headline)
                        .accessibilityAddTraits(.isHeader)
                }
                Spacer(minLength: 8)
                if focused {
                    Button(model.text("dismissKeyboard", "收起键盘")) {
                        focused = false
                    }
                    .font(.subheadline.weight(.semibold))
                    .foregroundStyle(accent.fmReadableText)
                    .buttonStyle(.plain)
                }
            }
            .frame(minHeight: 24)
            .padding(.horizontal, 4)
            Group {
                if field.singleLine {
                    // 单行（地图筛选的标签搜索）：回车只收起键盘
                    TextField(field.placeholder ?? "", text: $text)
                        .submitLabel(.search)
                        .autocorrectionDisabled()
                        .onSubmit { focused = false }
                } else {
                    TextField(field.placeholder ?? "", text: $text, axis: .vertical)
                        .lineLimit(3...6)
                }
            }
            .focused($focused)
            .disabled(field.disabled)
            .nativeFieldBackground()
            .accessibilityLabel(Text(title ?? field.placeholder ?? ""))
        }
        .onChange(of: text) { _, next in
            let clipped = String(next.prefix(field.maxLength))
            if clipped != next {
                text = clipped
                return
            }
            model.sendSheetInput(field, text: clipped)
        }
        .onChange(of: field.disabled) { _, disabled in
            if disabled { focused = false }
        }
    }
}

/// v15 双头拉杆（与网页 RangeSlider 相同：灰色轨道、两端之间主色填充、白色圆形滑块带主色描边）。
/// 按下时选离手指近的滑块，两端不交叉；拖动时本地更新文字，松手才回传。读屏每个滑块可单独增减。
private struct MapChromeRangeSlider: View {
    let title: String
    let range: MapChromeSheetRange
    let accent: Color
    let commit: (Int, Int) -> Void
    @State private var low: Int
    @State private var high: Int
    @State private var dragging: Thumb?

    private enum Thumb { case low, high }
    private static let thumb: CGFloat = 22

    init(title: String, range: MapChromeSheetRange, accent: Color, commit: @escaping (Int, Int) -> Void) {
        self.title = title
        self.range = range
        self.accent = accent
        self.commit = commit
        _low = State(initialValue: range.low)
        _high = State(initialValue: range.high)
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 4) {
            HStack(alignment: .firstTextBaseline) {
                Text(title)
                    .font(.headline)
                    .accessibilityAddTraits(.isHeader)
                Spacer(minLength: 8)
                Text(range.rangeText(low: low, high: high))
                    .font(.subheadline)
                    .foregroundStyle(.secondary)
                    .monospacedDigit()
            }
            GeometryReader { proxy in
                let width = max(1, proxy.size.width - Self.thumb)
                let x = { (value: Int) -> CGFloat in
                    Self.thumb / 2 + CGFloat(value - range.min) / CGFloat(range.max - range.min) * width
                }
                ZStack(alignment: .topLeading) {
                    Capsule()
                        .fill(Color.primary.opacity(0.15))
                        .frame(width: width, height: 6)
                        .offset(x: Self.thumb / 2, y: 15)
                    Capsule()
                        .fill(accent)
                        .frame(width: max(0, x(high) - x(low)), height: 6)
                        .offset(x: x(low), y: 15)
                    knob(.low).offset(x: x(low) - Self.thumb / 2, y: 7)
                    knob(.high).offset(x: x(high) - Self.thumb / 2, y: 7)
                }
                .frame(width: proxy.size.width, height: 36, alignment: .topLeading)
                .contentShape(Rectangle())
                .gesture(
                    DragGesture(minimumDistance: 0)
                        .onChanged { drag in
                            let value = snap(drag.location.x, width: width)
                            if dragging == nil {
                                let start = drag.startLocation.x
                                let toLow = abs(start - x(low))
                                let toHigh = abs(start - x(high))
                                // 两个滑块重叠时按手指在哪一侧决定（拉到最右时仍能把低端拉回来）
                                dragging = toLow < toHigh || (toLow == toHigh && start <= x(low)) ? .low : .high
                            }
                            if dragging == .low { low = min(value, high) } else { high = max(value, low) }
                        }
                        .onEnded { _ in
                            dragging = nil
                            if low != range.low || high != range.high { commit(low, high) }
                        }
                )
            }
            .frame(height: 36)
        }
        .onChange(of: range) { _, next in
            guard dragging == nil else { return }
            low = next.low
            high = next.high
        }
    }

    private func knob(_ thumb: Thumb) -> some View {
        let value = thumb == .low ? low : high
        return Circle()
            .fill(Color(uiColor: .systemBackground))
            .overlay(Circle().strokeBorder(accent, lineWidth: 2))
            .shadow(color: .black.opacity(0.2), radius: 2, y: 1)
            .frame(width: Self.thumb, height: Self.thumb)
            .accessibilityElement()
            .accessibilityLabel(Text(range.labels.count > (thumb == .low ? 0 : 1) ? range.labels[thumb == .low ? 0 : 1] : ""))
            .accessibilityValue(Text(range.text(value, lower: thumb == .low)))
            .accessibilityAdjustableAction { direction in
                let delta = direction == .increment ? range.step : -range.step
                if thumb == .low {
                    low = min(high, max(range.min, low + delta))
                } else {
                    high = max(low, min(range.max, high + delta))
                }
                commit(low, high)
            }
    }

    private func snap(_ location: CGFloat, width: CGFloat) -> Int {
        let ratio = min(1, max(0, (location - Self.thumb / 2) / width))
        let raw = Double(range.min) + Double(ratio) * Double(range.max - range.min)
        let stepped = (raw / Double(range.step)).rounded() * Double(range.step)
        return min(range.max, max(range.min, Int(stepped)))
    }
}

/// 分组行的按压高亮（代替 List 的行高亮）
private struct MapChromeRowButtonStyle: ButtonStyle {
    func makeBody(configuration: Configuration) -> some View {
        configuration.label
            .background(Color.primary.opacity(configuration.isPressed ? 0.1 : 0))
    }
}

/// 地点卡片：两段停靠。第一段约占屏幕三分之一：摘要——左上角分享、居中标题、右上角关闭，下面一排等宽操作按钮（导航、收藏……），
/// 再露出简介的开头；上滑（或点“详情”）到全屏后继续显示完整简介、地址、相关日记与图片。
/// 展会面板用同一张卡片：左上角是展会图标（image），正文按 paragraphs 分段（展会信息、展会简介，行内 Markdown），
/// 地址行显示展会地点；展会名放不下时来回滚动。
struct MapChromePlaceCard: View {
    @ObservedObject var model: MapChromeModel
    let sheet: MapChromeSheet
    var inline = false
    let onToggleExpand: () -> Void
    @State private var bodyHeight: CGFloat = 0
    @State private var preview: MapChromeImagePreviewItem?

    /// 摘要上方留给系统拖动条的距离
    static let topInset: CGFloat = 20
    /// 摘要与第一段底边的距离
    static let summaryGap: CGFloat = 16

    private var accent: Color { Color(uiColor: model.theme.primary) }
    /// 玻璃面板上的分组底色
    private var groupFill: Color { Color(uiColor: .tertiarySystemFill) }

    var body: some View {
        Group {
            if inline {
                inlineBody
            } else {
                sheetBody
            }
        }
        .fullScreenCover(item: $preview) { item in
            MapChromeImagePreview(item: item, closeLabel: model.text("closePreview", "关闭大图"))
        }
    }

    private var sheetBody: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: 20) {
                summary
                    .onGeometryChange(for: CGFloat.self, of: { proxy in
                        proxy.size.height
                    }, action: { height in
                        // 展开后副标题变成两行：摘要高度只按收起时量，避免第一段停靠位置跟着变
                        guard !model.cardExpanded else { return }
                        model.setCardSummaryHeight(Self.topInset + height + Self.summaryGap)
                    })
                details
            }
            .padding(.horizontal, 16)
            .padding(.top, Self.topInset)
            .padding(.bottom, 28)
        }
        // 第一段不滚动：上滑手势交给面板本身，展开到全屏详情
        .scrollDisabled(!model.cardExpanded)
        .scrollBounceBehavior(.basedOnSize)
    }

    /// iPad 上固定标题与关闭入口，操作和详情在卡片内滚动。短内容按实高收拢。
    private var inlineBody: some View {
        let shape = RoundedRectangle(cornerRadius: MapChromeMenuPanel.cornerRadius, style: .continuous)
        return VStack(spacing: 12) {
            header
                .padding(.horizontal, 16)
                .padding(.top, 12)
                .fixedSize(horizontal: false, vertical: true)
                .simultaneousGesture(DragGesture(minimumDistance: 16).onEnded { value in
                    let dy = value.predictedEndTranslation.height
                    if dy < -64 && !model.cardExpanded { onToggleExpand() }
                    if dy > 64 {
                        if model.cardExpanded { onToggleExpand() } else { model.dismissSheet() }
                    }
                })
            ScrollView {
                VStack(alignment: .leading, spacing: 16) {
                    summary
                    details
                }
                .padding(.horizontal, 16)
                .padding(.bottom, 16)
                .onGeometryChange(for: CGFloat.self, of: { $0.size.height }, action: { bodyHeight = $0 })
            }
            .scrollBounceBehavior(.basedOnSize)
            .frame(maxHeight: bodyHeight > 0 ? bodyHeight : nil)
        }
        .clipShape(shape)
        .chromeGlass(shape)
        .accessibilityAction(.escape) { model.dismissSheet() }
    }

    // MARK: 摘要

    private var summary: some View {
        VStack(spacing: 16) {
            if !inline { header }
            if let time = sheet.exhibitionTime {
                Label(time.text, systemImage: "calendar")
                    .font(.subheadline)
                    .foregroundStyle(.secondary)
                    .multilineTextAlignment(.center)
                    .accessibilityLabel(Text([time.title, time.text].compactMap { $0 }.joined(separator: "：")))
            }
            if !sheet.actions.isEmpty {
                HStack(spacing: 10) {
                    ForEach(sheet.actions) { action in
                        actionButton(action)
                    }
                }
            }
        }
    }

    private var header: some View {
        // 分享操作或展会图标在左，关闭钮固定右上角。
        HStack(alignment: .top, spacing: 12) {
            Group {
                if let leading = sheet.leading {
                    circleButton(
                        symbol: leading.symbol ?? "square.and.arrow.up",
                        image: leading.image,
                        template: leading.imageTemplate,
                        label: leading.title,
                        tint: leading.tone == "accent" ? accent : Color.primary,
                        disabled: leading.disabled
                    ) {
                        model.selectSheetRow(leading)
                    }
                } else if let image = sheet.image {
                    headerImage(image)
                } else {
                    Color.clear.frame(width: 52, height: 52)
                }
            }
            .frame(width: 52, height: 52)
            VStack(spacing: 3) {
                if inline {
                    Button(action: onToggleExpand) {
                        Image(systemName: model.cardExpanded ? "chevron.compact.down" : "chevron.compact.up")
                            .font(.headline)
                            .foregroundStyle(.secondary)
                            .frame(width: 80, height: 16)
                            .contentShape(Rectangle().inset(by: -14))
                    }
                    .buttonStyle(.plain)
                    .accessibilityLabel(Text(model.cardExpanded ? model.text("collapse", "收起") : model.text("expand", "展开")))
                }
                headerTitle
            }
            .multilineTextAlignment(.center)
            .frame(maxWidth: .infinity)
            NativeCloseButton(label: model.text("close", "关闭")) {
                model.dismissSheet()
            }
        }
    }

    @ViewBuilder
    private var titleText: some View {
        if sheet.scrollsTitle {
            MapChromeMarqueeText(text: sheet.title, font: .title3.weight(.bold))
        } else {
            Text(sheet.title)
                .font(.title3.weight(.bold))
                .lineLimit(inline ? 2 : 1)
                .minimumScaleFactor(0.8)
        }
    }

    /// 标题与副标题。副标题可点（v9 subtitleAction，展会地点）时是主题色按钮，标题与按钮分开朗读；否则合并为一个标题
    @ViewBuilder
    private var headerTitle: some View {
        if let subtitle = sheet.subtitle, let action = sheet.subtitleAction {
            VStack(spacing: 2) {
                titleText
                    .accessibilityAddTraits(.isHeader)
                linkButton(subtitle, action: action)
            }
        } else {
            VStack(spacing: 2) {
                titleText
                if model.cardExpanded && !sheet.subtitleExpanded.isEmpty {
                    // 展开后：第一行评分（人数）与人均，第二行标签（可换行）
                    ForEach(Array(sheet.subtitleExpanded.enumerated()), id: \.offset) { _, line in
                        Text(line)
                            .font(.subheadline)
                            .foregroundStyle(.secondary)
                            .lineLimit(3)
                    }
                } else if let subtitle = sheet.subtitle {
                    Text(subtitle)
                        .font(.subheadline)
                        .foregroundStyle(.secondary)
                        .lineLimit(1)
                }
            }
            .accessibilityElement(children: .combine)
            .accessibilityAddTraits(.isHeader)
        }
    }

    /// 可点的地点文字（副标题、地址行）：主题色，点按按行处理（默认收起面板）并回传行 id
    private func linkButton(_ text: String, action: MapChromeSheetRow, lineLimit: Int? = 1) -> some View {
        Button {
            model.selectSheetRow(action)
        } label: {
            Label(text, systemImage: action.symbol ?? "mappin.and.ellipse")
                .font(.subheadline)
                .foregroundStyle(accent)
                .lineLimit(lineLimit)
                .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .disabled(action.disabled)
        .accessibilityLabel(Text(action.title))
    }

    /// 标题左侧的图标（展会图标）：与右侧关闭钮同宽，标题保持居中；加载失败时显示占位符号
    private func headerImage(_ url: URL) -> some View {
        AsyncImage(url: url) { phase in
            switch phase {
            case .success(let image):
                image.resizable().scaledToFit()
            case .failure:
                Image(systemName: "building.columns")
                    .font(.system(size: 19, weight: .semibold))
                    .foregroundStyle(accent)
            default:
                ProgressView()
            }
        }
        .frame(width: 44, height: 44)
        .clipShape(RoundedRectangle(cornerRadius: FM.Radius.sm, style: .continuous))
        .accessibilityHidden(true)
    }

    /// 圆形玻璃按钮；image 为皮肤图标（v8），读不到时仍显示 symbol
    private func circleButton(symbol: String, image: String? = nil, template: Bool = false, label: String, tint: Color, disabled: Bool,
                              action: @escaping () -> Void) -> some View {
        Button(action: action) {
            MapChromeSkinImage(source: image, template: template, width: 22, height: 22) {
                Image(systemName: symbol)
                    .font(.system(size: 17, weight: .semibold))
                    .contentTransition(.symbolEffect(.replace))
            }
            .foregroundStyle(tint)
            .frame(width: NativeCloseButton.diameter, height: NativeCloseButton.diameter)
            .contentShape(Circle())
        }
        .buttonStyle(.plain)
        .chromeGlass(Circle(), interactive: true, elevated: false)
        .disabled(disabled)
        .opacity(disabled ? 0.5 : 1)
        .accessibilityLabel(Text(label))
    }

    /// 等宽等高的操作按钮；主操作（导航）实心填充，收藏以实心 / 空心心形区分
    private func actionButton(_ row: MapChromeSheetRow) -> some View {
        let prominent = row.tone == "accent"
        let shape = RoundedRectangle(cornerRadius: 16, style: .continuous)
        return Button {
            if row.expands {
                onToggleExpand()
            } else {
                model.selectSheetRow(row)
            }
        } label: {
            VStack(spacing: 5) {
                // 皮肤图标：单色（template）时与按钮文字同色，原色图标按原样显示
                MapChromeSkinImage(source: row.image, template: row.imageTemplate, width: 24, height: 24) {
                    Image(systemName: row.symbol ?? "circle")
                        .font(.system(size: 19, weight: .semibold))
                        .contentTransition(.symbolEffect(.replace))
                }
                .frame(height: 24)
                Text(row.title)
                    .font(.footnote.weight(.semibold))
                    .lineLimit(1)
                    .minimumScaleFactor(0.75)
            }
            .frame(maxWidth: .infinity)
            .frame(height: 64)
            // 实心按钮（导航、展会附近随机）一律白字白图标，与网页主题色按钮一致
            .foregroundStyle(prominent ? Color.white : accent)
            .background(prominent ? accent : accent.opacity(0.14), in: shape)
            .contentShape(shape)
        }
        .buttonStyle(.plain)
        .disabled(row.disabled)
        .opacity(row.disabled ? 0.45 : 1)
        .accessibilityLabel(Text(row.title))
    }

    // MARK: 详情（全屏）

    /// 按行内 Markdown 显示（粗体、斜体、删除线、代码、链接），解析失败或旧网页没有下发时显示纯文本
    private static func inlineMarkdown(_ markdown: String?, fallback: String) -> AttributedString {
        if let markdown,
           let parsed = try? AttributedString(markdown: markdown, options: AttributedString.MarkdownParsingOptions(interpretedSyntax: .inlineOnlyPreservingWhitespace)) {
            return parsed
        }
        return AttributedString(fallback)
    }

    private var detailText: AttributedString {
        Self.inlineMarkdown(sheet.detailMarkdown, fallback: sheet.detail ?? model.text("noDescription", "暂无描述"))
    }

    private var details: some View {
        VStack(alignment: .leading, spacing: 24) {
            if sheet.paragraphs.isEmpty {
                VStack(alignment: .leading, spacing: 8) {
                    Text(model.text("intro", "简介"))
                        .font(.headline)
                    if let action = sheet.detailAction {
                        translateButton(action)
                    }
                    if sheet.detail == nil && sheet.messageTone == "loading" {
                        // 快照里的地点还在补全简介：先转圈，不闪「暂无描述」
                        ProgressView()
                            .frame(maxWidth: .infinity, minHeight: 44, alignment: .leading)
                    } else {
                        Text(detailText)
                            .font(.body)
                            .foregroundStyle(sheet.detail == nil ? Color.secondary : Color.primary)
                            .frame(maxWidth: .infinity, alignment: .leading)
                    }
                    if let caption = sheet.caption {
                        captionLabel(caption)
                            .padding(.top, 4)
                    }
                }
                .padding(16)
                .frame(maxWidth: .infinity, alignment: .leading)
                .background(groupFill, in: RoundedRectangle(cornerRadius: FM.Radius.lg, style: .continuous))
            } else {
                // 展会时间已在摘要显示；详情从地点开始，随后按网页下发顺序显示信息与简介。
                if let caption = sheet.caption {
                    captionLabel(caption)
                        .padding(.horizontal, 4)
                }
                ForEach(sheet.paragraphs.filter { $0.id != sheet.exhibitionTime?.id }) { paragraph in
                    VStack(alignment: .leading, spacing: 8) {
                        if let title = paragraph.title {
                            Text(title)
                                .font(.headline)
                                .accessibilityAddTraits(.isHeader)
                        }
                        Text(Self.inlineMarkdown(paragraph.markdown, fallback: paragraph.text))
                            .font(.body)
                            .frame(maxWidth: .infinity, alignment: .leading)
                            .textSelection(.enabled)
                    }
                    .padding(16)
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .background(groupFill, in: RoundedRectangle(cornerRadius: FM.Radius.lg, style: .continuous))
                }
            }

            ForEach(sheet.sections) { section in
                sectionView(section)
            }

            ForEach(sheet.gallery) { group in
                galleryView(group)
            }
            if let action = sheet.detailFooterAction {
                detailRow(action)
                    .background(groupFill, in: RoundedRectangle(cornerRadius: FM.Radius.lg, style: .continuous))
            }
        }
    }

    /// 正文上方的“显示翻译 / 显示原文”
    private func translateButton(_ action: MapChromeSheetRow) -> some View {
        Button {
            model.selectSheetRow(action)
        } label: {
            Label(action.title, systemImage: action.symbol ?? "character.bubble")
                .font(.footnote)
                .foregroundStyle(accent.fmReadableText)
                .multilineTextAlignment(.leading)
                .frame(maxWidth: .infinity, minHeight: 32, alignment: .leading)
                .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .disabled(action.disabled)
    }

    private func sectionView(_ section: MapChromeSheetSection) -> some View {
        VStack(alignment: .leading, spacing: 8) {
            if let title = section.title {
                Text(title)
                    .font(.headline)
            }
            if !section.rows.isEmpty {
                VStack(spacing: 0) {
                    ForEach(Array(section.rows.enumerated()), id: \.element.id) { index, row in
                        if index > 0 {
                            Divider().padding(.leading, 52)
                        }
                        detailRow(row)
                    }
                }
                .background(groupFill, in: RoundedRectangle(cornerRadius: FM.Radius.lg, style: .continuous))
            }
            if let footer = section.footer {
                Text(footer)
                    .font(.footnote)
                    .foregroundStyle(.secondary)
                    .padding(.horizontal, 4)
            }
        }
    }

    /// 地址行；可点（v9 captionAction，展会地点）时是主题色按钮
    @ViewBuilder
    private func captionLabel(_ caption: String) -> some View {
        if let action = sheet.captionAction {
            linkButton(caption, action: action, lineLimit: nil)
                .multilineTextAlignment(.leading)
        } else {
            Label(caption, systemImage: "mappin.and.ellipse")
                .font(.subheadline)
                .foregroundStyle(.secondary)
        }
    }

    private func detailRow(_ row: MapChromeSheetRow) -> some View {
        Button {
            model.selectSheetRow(row)
        } label: {
            HStack(spacing: 12) {
                // 评价一行：皮肤的评价表情（原色）代替 SF Symbol
                MapChromeSkinImage(source: row.image, template: row.imageTemplate, width: 24, height: 24) {
                    Image(systemName: row.symbol ?? "circle")
                        .font(.body.weight(.semibold))
                }
                .foregroundStyle(accent)
                .frame(width: 24)
                VStack(alignment: .leading, spacing: 2) {
                    Text(row.title)
                        .foregroundStyle(.primary)
                    if let subtitle = row.subtitle {
                        Text(detailSubtitle(subtitle, emphasis: row.subtitleEmphasis))
                            .font(.footnote)
                            .foregroundStyle(.secondary)
                    }
                }
                Spacer(minLength: 0)
                Image(systemName: "chevron.right")
                    .font(.footnote.weight(.semibold))
                    .foregroundStyle(.tertiary)
            }
            .padding(.horizontal, 16)
            .frame(minHeight: 50)
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .disabled(row.disabled)
        .accessibilityLabel(Text(row.subtitle.map { "\(row.title), \($0)" } ?? row.title))
    }

    private func detailSubtitle(_ subtitle: String, emphasis: String?) -> AttributedString {
        var text = AttributedString(subtitle)
        if let emphasis, let range = text.range(of: emphasis) {
            text[range].font = .subheadline.weight(.bold).monospacedDigit()
            text[range].foregroundColor = Color.primary
        }
        return text
    }

    private func galleryView(_ group: MapChromeSheetGallery) -> some View {
        VStack(alignment: .leading, spacing: 10) {
            if let title = group.title {
                Text(title)
                    .font(.headline)
            }
            ScrollView(.horizontal) {
                HStack(spacing: 10) {
                    ForEach(Array(group.images.enumerated()), id: \.offset) { index, url in
                        Button {
                            preview = MapChromeImagePreviewItem(images: group.images, index: index)
                        } label: {
                            AsyncImage(url: index < group.thumbnails.count ? group.thumbnails[index] : url) { phase in
                                switch phase {
                                case .success(let image):
                                    image.resizable().scaledToFill()
                                case .failure:
                                    Image(systemName: "photo")
                                        .font(.title2)
                                        .foregroundStyle(.secondary)
                                default:
                                    ProgressView()
                                }
                            }
                            .frame(width: 148, height: 148)
                            .background(groupFill)
                            .clipShape(RoundedRectangle(cornerRadius: FM.Radius.md, style: .continuous))
                            .contentShape(RoundedRectangle(cornerRadius: FM.Radius.md, style: .continuous))
                        }
                        .buttonStyle(.plain)
                        .accessibilityLabel(Text(model.text("imageNumber", "{title} 第 {index} 张")
                            .replacingOccurrences(of: "{title}", with: group.title ?? model.text("image", "图片"))
                            .replacingOccurrences(of: "{index}", with: String(index + 1))))
                    }
                }
            }
            .scrollIndicators(.hidden)
        }
    }
}

/// 单行标题（展会名）：放得下时与普通标题一样居中；放不下时来回滚动，两端各停一会儿（速度与网页 MarqueeText 相同）。
/// 减弱动态效果时不自动滚动，改为可以手动横向滑动。读屏朗读完整标题。
struct MapChromeMarqueeText: View {
    let text: String
    let font: Font
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @State private var boxWidth: CGFloat = 0
    @State private var textWidth: CGFloat = 0

    /// 滚动速度（pt/s）、单程最短时间与两端停留时间（秒）
    private static let speed: CGFloat = 32
    private static let minTravel: Double = 2
    private static let pause: Double = 1.2

    var body: some View {
        let overflow = max(0, (textWidth - boxWidth).rounded(.up))
        // 隐藏的占位文字提供一行的高度与可用宽度；真正的文字画在覆盖层里，按占位的框裁切
        Text(text)
            .font(font)
            .lineLimit(1)
            .frame(maxWidth: .infinity)
            .hidden()
            .onGeometryChange(for: CGFloat.self, of: { proxy in
                proxy.size.width
            }, action: { width in
                boxWidth = width
            })
            .overlay(alignment: overflow > 1 ? .leading : .center) {
                content(overflow: overflow)
            }
            .clipped()
            .accessibilityElement(children: .ignore)
            .accessibilityLabel(Text(text))
    }

    /// 完整宽度的文字（量出宽度；滚动的 offset 在外层，不影响测量）
    private var label: some View {
        Text(text)
            .font(font)
            .lineLimit(1)
            .fixedSize()
            .onGeometryChange(for: CGFloat.self, of: { proxy in
                proxy.size.width
            }, action: { width in
                textWidth = width
            })
    }

    @ViewBuilder
    private func content(overflow: CGFloat) -> some View {
        if overflow <= 1 {
            label
        } else if reduceMotion {
            ScrollView(.horizontal) {
                label
            }
            .scrollIndicators(.hidden)
        } else {
            let travel = max(Self.minTravel, Double(overflow / Self.speed))
            let pause = Self.pause
            label
                .keyframeAnimator(initialValue: CGFloat(0), repeating: true) { content, x in
                    content.offset(x: x)
                } keyframes: { _ in
                    KeyframeTrack {
                        LinearKeyframe(0, duration: pause)
                        // 起止速度为 0：缓入缓出，不越过两端
                        CubicKeyframe(-overflow, duration: travel, startVelocity: 0, endVelocity: 0)
                        LinearKeyframe(-overflow, duration: pause)
                        CubicKeyframe(0, duration: travel, startVelocity: 0, endVelocity: 0)
                    }
                }
                // 可用宽度变了（字号、横竖屏）时从头开始
                .id(overflow)
        }
    }
}

struct MapChromeImagePreviewItem: Identifiable {
    let id = UUID()
    let images: [URL]
    let index: Int
}

/// 图片大图：左右滑动切换，右上角关闭
struct MapChromeImagePreview: View {
    let item: MapChromeImagePreviewItem
    let closeLabel: String
    @State private var selection: Int
    @Environment(\.dismiss) private var dismiss

    init(item: MapChromeImagePreviewItem, closeLabel: String) {
        self.item = item
        self.closeLabel = closeLabel
        _selection = State(initialValue: item.index)
    }

    var body: some View {
        ZStack(alignment: .topTrailing) {
            Color.black.ignoresSafeArea()
            TabView(selection: $selection) {
                ForEach(Array(item.images.enumerated()), id: \.offset) { index, url in
                    AsyncImage(url: url) { phase in
                        switch phase {
                        case .success(let image):
                            image.resizable().scaledToFit()
                        case .failure:
                            Image(systemName: "exclamationmark.triangle")
                                .font(.largeTitle)
                                .foregroundStyle(.secondary)
                        default:
                            ProgressView()
                        }
                    }
                    .frame(maxWidth: .infinity, maxHeight: .infinity)
                    .tag(index)
                }
            }
            .tabViewStyle(.page(indexDisplayMode: item.images.count > 1 ? .automatic : .never))
            .ignoresSafeArea()
            NativeCloseButton(label: closeLabel) {
                dismiss()
            }
            .padding(16)
        }
        .environment(\.colorScheme, .dark)
    }
}
