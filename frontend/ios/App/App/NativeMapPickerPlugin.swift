import Capacitor
import MapKit
import SwiftUI
import UIKit
import WebKit

/// 原生地图选点页（协议 v1，网页侧 src/platform/nativeMapPicker.js + src/map/nativeMapPicker.js）。
///
/// capabilities() -> { protocolVersion }
/// open({ id, mapSessionId, mode: point|place|multi, title, labels, theme, glass }) -> { id, action: closed }   页面收起时才返回
/// update({ id, state }) -> {}   state 每次是完整的页面状态：search { query, visible, entries }、card、point、picked、locating、tip
/// close({ id }) -> {}
/// 事件 pickerEvent：{ id, type, ... }，type 见 events；ready 在页面呈现完、地图已登记后发出。
///
/// - 页面里的地图是第二个 NativeMapController，以 mapSessionId 登记在 NativeMapHostedRegistry；
///   网页用 NativeMap 的 attach({ host: 'picker' }) 绑上，标记、聚合、相机都由网页经 NativeMap 协议驱动。
/// - 原生只负责画面与收集操作：搜索输入、点结果、选择、图钉、定位都回传网页，坐标换算、详情、搜索请求都在网页。
/// - 从最上层的页面弹出（可以盖在原生聚餐页上）；全屏、不能下滑关闭，右上关闭、多选时左上「完成」都直接收起。
/// - 宿主页一起收起（聚餐页关闭）或网页重新加载时同样收起并结束 open。
@objc(NativeMapPickerPlugin)
public class NativeMapPickerPlugin: CAPPlugin, CAPBridgedPlugin {
    public let identifier = "NativeMapPickerPlugin"
    public let jsName = "NativeMapPicker"
    public let pluginMethods: [CAPPluginMethod] = [
        CAPPluginMethod(name: "capabilities", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "open", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "update", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "close", returnType: CAPPluginReturnPromise)
    ]

    static let protocolVersion = 1
    static let modes: Set<String> = ["point", "place", "multi"]
    static let events: Set<String> = ["ready", "search", "submitSearch", "clearSearch", "selectResult", "cardAction", "dismissCard", "useCenter", "tipAction", "locate", "removePicked"]
    static let entryKinds: Set<String> = ["heading", "place", "recommendation", "loading", "message", "error", "button"]
    static let labelKeys: [String] = ["close", "searchPlaceholder", "clearSearch", "locate", "locating", "pickedTitle", "pickedEmpty", "remove", "pinLabel"]
    static let idLimit = 64
    static let titleLimit = 80
    static let textLimit = 120
    static let detailLimit = 200
    static let queryLimit = 120
    static let entriesLimit = 80
    static let pickedLimit = 60
    static let labelLimit = 120

    private var host: NativeMapPickerHostingController?
    private var pending: CAPPluginCall?
    private var pickerID: String?
    private var mapSession: String?
    private var model: NativeMapPickerModel?
    private var controller: NativeMapController?
    private var finishing = false
    private var presenting = false
    private var queuedFinish: Bool?
    private var closeCompletions: [() -> Void] = []
    private var loadingObservation: NSKeyValueObservation?

    public override func load() {
        loadingObservation = bridge?.webView?.observe(\.isLoading, options: [.new]) { [weak self] view, _ in
            if view.isLoading { DispatchQueue.main.async { self?.finish(animated: false) } }
        }
    }

    @objc func capabilities(_ call: CAPPluginCall) {
        call.resolve(["protocolVersion": Self.protocolVersion])
    }

    @objc func open(_ call: CAPPluginCall) {
        DispatchQueue.main.async {
            guard let id = call.getString("id"), !id.isEmpty, id.count <= Self.idLimit else {
                call.reject("Missing picker id", "INVALID_ARGUMENT"); return
            }
            guard let session = call.getString("mapSessionId"), session.hasPrefix(NativeMapHostedRegistry.sessionPrefix),
                  session.count <= Self.idLimit * 2 else {
                call.reject("Missing map session", "INVALID_ARGUMENT"); return
            }
            guard self.host == nil, let presenter = Self.topPresenter(self.bridge?.viewController),
                  presenter.viewIfLoaded?.window != nil, presenter.presentedViewController == nil,
                  presenter.transitionCoordinator == nil else {
                call.reject("Another screen is being presented", "BUSY"); return
            }
            let model = NativeMapPickerModel(call: call) { [weak self] payload in
                guard let self, let id = self.pickerID else { return }
                var data = payload
                data["id"] = id
                self.notifyListeners("pickerEvent", data: data)
            }
            let controller = NativeMapController()
            NativeMapHostedRegistry.shared.register(controller, session: session)
            model.onDismiss = { [weak self] in self?.finish() }
            let root = NativeMapPickerView(model: model, mapView: controller.mapView)
                .environment(\.chromeGlass, model.glass)
                .nativeThemeColors(model.colors)
            let host = NativeMapPickerHostingController(rootView: AnyView(root))
            // 不用 .fullScreen：它会把下面的页面（聚餐页、WebView）移出窗口，回来时 SwiftUI 重跑 onAppear / .task
            // （聚餐详情页会重新读取并覆盖刚选好的地点），WebView 移出窗口时网页的动画帧也会被节流
            host.modalPresentationStyle = .overFullScreen
            host.isModalInPresentation = true
            host.overrideUserInterfaceStyle = model.dark ? .dark : .light
            host.view.backgroundColor = FM.UI.bgBase
            host.view.accessibilityViewIsModal = true
            // 宿主页一起收起（比如聚餐页关闭）时同样结束
            host.onGone = { [weak self] in self?.finish(animated: false) }
            host.mapController = controller
            self.host = host
            self.pending = call
            self.pickerID = id
            self.mapSession = session
            self.model = model
            self.controller = controller
            self.presenting = true
            presenter.present(host, animated: !UIAccessibility.isReduceMotionEnabled) { [weak self] in
                guard let self else { return }
                self.presenting = false
                if let animated = self.queuedFinish {
                    self.queuedFinish = nil
                    self.finish(animated: animated)
                    return
                }
                // 页面已布局：地图有了尺寸，网页可以 attach
                self.model?.send("ready")
            }
        }
    }

    @objc func update(_ call: CAPPluginCall) {
        DispatchQueue.main.async {
            defer { call.resolve() }
            guard call.getString("id") == self.pickerID, let state = call.getObject("state") else { return }
            self.model?.apply(state)
        }
    }

    @objc func close(_ call: CAPPluginCall) {
        DispatchQueue.main.async {
            guard call.getString("id") == self.pickerID else { call.resolve(); return }
            self.finish(animated: true) { call.resolve() }
        }
    }

    /// 最上层、没有在退场的页面（选点页盖在它上面）
    private static func topPresenter(_ root: UIViewController?) -> UIViewController? {
        var top = root
        while let next = top?.presentedViewController {
            if next.isBeingDismissed { return nil }
            top = next
        }
        return top
    }

    private func finish(animated: Bool = true, completion: (() -> Void)? = nil) {
        guard let host else { completion?(); return }
        if let completion { closeCompletions.append(completion) }
        guard !finishing else { return }
        if presenting { queuedFinish = animated; return }
        finishing = true
        let call = pending
        let id = pickerID
        if let session = mapSession { NativeMapHostedRegistry.shared.unregister(session: session) }
        // 地图等页面退场后再清空：先清空的话，下滑退场的整页是黑的
        let mapController = controller
        var completed = false
        let complete = { [weak self] in
            guard !completed else { return }
            completed = true
            mapController?.detach()
            guard let self else { return }
            self.host = nil
            self.pending = nil
            self.pickerID = nil
            self.mapSession = nil
            self.model = nil
            self.controller = nil
            self.finishing = false
            call?.resolve(["id": id ?? "", "action": "closed"])
            let completions = self.closeCompletions
            self.closeCompletions.removeAll()
            completions.forEach { $0() }
        }
        host.onGone = nil
        if host.presentingViewController == nil {
            complete()
        } else if let presenter = host.presentingViewController, !host.isBeingDismissed, presenter.transitionCoordinator == nil {
            presenter.dismiss(animated: animated && !UIAccessibility.isReduceMotionEnabled, completion: complete)
        } else {
            // 宿主页正带着选点页一起退场：不再发第二次 dismiss，等它退完
            DispatchQueue.main.asyncAfter(deadline: .now() + 0.6, execute: complete)
        }
    }
}

/// 收起时通知插件（包括宿主页带着它一起收起的情况）
final class NativeMapPickerHostingController: UIHostingController<AnyView> {
    var onGone: (() -> Void)?
    weak var mapController: NativeMapController?

    override func viewWillTransition(to size: CGSize, with coordinator: UIViewControllerTransitionCoordinator) {
        super.viewWillTransition(to: size, with: coordinator)
        mapController?.keepCamera(during: coordinator)
    }

    override func viewDidDisappear(_ animated: Bool) {
        super.viewDidDisappear(animated)
        if isBeingDismissed || presentingViewController == nil { onGone?() }
    }
}

// MARK: - 页面状态

struct NativeMapPickerEntry: Identifiable, Equatable {
    let id: String
    let kind: String
    let title: String
    let subtitle: String
    let detail: String
    let badge: String
    /// AI 推荐的推荐语（只有 recommendation 条目有）
    let reason: String
    let disabled: Bool

    init?(_ raw: JSObject) {
        guard let id = raw["id"] as? String, !id.isEmpty, id.count <= NativeMapPickerPlugin.idLimit,
              let kind = raw["kind"] as? String, NativeMapPickerPlugin.entryKinds.contains(kind) else { return nil }
        self.id = id
        self.kind = kind
        title = String((raw["title"] as? String ?? "").prefix(NativeMapPickerPlugin.textLimit))
        subtitle = String((raw["subtitle"] as? String ?? "").prefix(NativeMapPickerPlugin.textLimit))
        detail = String((raw["detail"] as? String ?? "").prefix(NativeMapPickerPlugin.titleLimit))
        badge = String((raw["badge"] as? String ?? "").prefix(16))
        reason = String((raw["reason"] as? String ?? "").prefix(NativeMapPickerPlugin.detailLimit))
        disabled = raw["disabled"] as? Bool ?? false
    }
}

struct NativeMapPickerCard: Equatable {
    let id: String
    let title: String
    let subtitle: String
    let caption: String
    let detail: String
    let actionTitle: String
    let danger: Bool
    let actionEnabled: Bool
    let actionVisible: Bool
    let loading: Bool

    init?(_ raw: JSObject) {
        guard let id = raw["id"] as? String, !id.isEmpty else { return nil }
        let limit = NativeMapPickerPlugin.self
        self.id = String(id.prefix(limit.idLimit))
        title = String((raw["title"] as? String ?? "").prefix(limit.titleLimit))
        subtitle = String((raw["subtitle"] as? String ?? "").prefix(limit.textLimit))
        caption = String((raw["caption"] as? String ?? "").prefix(limit.textLimit))
        detail = String((raw["detail"] as? String ?? "").prefix(limit.detailLimit))
        actionTitle = String((raw["actionTitle"] as? String ?? "").prefix(limit.titleLimit))
        danger = raw["actionTone"] as? String == "danger"
        actionEnabled = raw["actionEnabled"] as? Bool ?? false
        actionVisible = raw["actionVisible"] as? Bool ?? true
        loading = raw["loading"] as? Bool ?? false
    }
}

struct NativeMapPickerPoint: Equatable {
    var visible = false
    var enabled = false
    var busy = false
    var title = ""
    var hint = ""

    init() {}

    init(_ raw: JSObject) {
        let limit = NativeMapPickerPlugin.self
        visible = raw["visible"] as? Bool ?? false
        enabled = raw["enabled"] as? Bool ?? false
        busy = raw["busy"] as? Bool ?? false
        title = String((raw["title"] as? String ?? "").prefix(limit.titleLimit))
        hint = String((raw["hint"] as? String ?? "").prefix(limit.textLimit))
    }
}

struct NativeMapPickerPickedItem: Identifiable, Equatable {
    let id: String
    let title: String
    let subtitle: String
}

struct NativeMapPickerPicked: Equatable {
    let summary: String
    let doneTitle: String
    let items: [NativeMapPickerPickedItem]

    init(_ raw: JSObject) {
        let limit = NativeMapPickerPlugin.self
        summary = String((raw["summary"] as? String ?? "").prefix(limit.titleLimit))
        doneTitle = String((raw["doneTitle"] as? String ?? "").prefix(limit.titleLimit))
        items = (raw["items"] as? [JSObject] ?? []).prefix(limit.pickedLimit).compactMap { item in
            guard let id = item["id"] as? String, !id.isEmpty, id.count <= limit.idLimit else { return nil }
            return NativeMapPickerPickedItem(id: id, title: String((item["title"] as? String ?? "").prefix(limit.titleLimit)),
                                             subtitle: String((item["subtitle"] as? String ?? "").prefix(limit.textLimit)))
        }
    }
}

struct NativeMapPickerTip: Equatable {
    let id: String
    let text: String
    let actionTitle: String

    init?(_ raw: JSObject) {
        guard let id = raw["id"] as? String, !id.isEmpty, id.count <= NativeMapPickerPlugin.idLimit else { return nil }
        self.id = id
        text = String((raw["text"] as? String ?? "").prefix(NativeMapPickerPlugin.detailLimit))
        actionTitle = String((raw["actionTitle"] as? String ?? "").prefix(NativeMapPickerPlugin.titleLimit))
    }
}

final class NativeMapPickerModel: ObservableObject {
    let mode: String
    let title: String
    let dark: Bool
    let glass: Bool
    let colors: NativeThemeColors
    private let labels: [String: String]
    private let emit: ([String: Any]) -> Void
    var onDismiss: (() -> Void)?

    @Published var entries: [NativeMapPickerEntry] = []
    @Published var searchVisible = true
    @Published var card: NativeMapPickerCard?
    @Published var point = NativeMapPickerPoint()
    @Published var picked: NativeMapPickerPicked?
    @Published var locating = false
    @Published var tip: NativeMapPickerTip?

    init(call: CAPPluginCall, emit: @escaping ([String: Any]) -> Void) {
        let mode = call.getString("mode") ?? "point"
        self.mode = NativeMapPickerPlugin.modes.contains(mode) ? mode : "point"
        title = String((call.getString("title") ?? "").prefix(NativeMapPickerPlugin.titleLimit))
        let theme = call.getObject("theme") ?? [:]
        dark = theme["dark"] as? Bool ?? false
        colors = NativeThemeColors(primary: theme["primary"] as? String, secondary: theme["secondary"] as? String,
                                   onPrimary: theme["onPrimary"] as? String, primaryText: theme["primaryText"] as? String)
        glass = call.getBool("glass", true)
        var labels: [String: String] = [:]
        let raw = call.getObject("labels") ?? [:]
        for key in NativeMapPickerPlugin.labelKeys {
            if let value = raw[key] as? String { labels[key] = String(value.prefix(NativeMapPickerPlugin.labelLimit)) }
        }
        self.labels = labels
        self.emit = emit
    }

    /// 文案以网页下发为准；旧网页没下发时用中文兜底
    func text(_ key: String, _ fallback: String) -> String {
        labels[key].flatMap { $0.isEmpty ? nil : $0 } ?? fallback
    }

    func send(_ type: String, _ extra: [String: Any] = [:]) {
        guard NativeMapPickerPlugin.events.contains(type) else { return }
        var payload = extra
        payload["type"] = type
        emit(payload)
    }

    /// 网页每次下发完整状态：没带的字段就是没有
    func apply(_ state: JSObject) {
        let search = state["search"] as? JSObject ?? [:]
        let nextEntries = (search["entries"] as? [JSObject] ?? []).prefix(NativeMapPickerPlugin.entriesLimit).compactMap(NativeMapPickerEntry.init)
        if nextEntries != entries { entries = nextEntries }
        searchVisible = search["visible"] as? Bool ?? true
        let nextCard = (state["card"] as? JSObject).flatMap(NativeMapPickerCard.init)
        if nextCard != card { card = nextCard }
        let nextPoint = (state["point"] as? JSObject).map(NativeMapPickerPoint.init) ?? NativeMapPickerPoint()
        if nextPoint != point { point = nextPoint }
        let nextPicked = (state["picked"] as? JSObject).map(NativeMapPickerPicked.init)
        if nextPicked != picked { picked = nextPicked }
        locating = state["locating"] as? Bool ?? false
        let nextTip = (state["tip"] as? JSObject).flatMap(NativeMapPickerTip.init)
        if nextTip != tip { tip = nextTip }
    }
}

// MARK: - 页面

/// 页面里的 MapKit 地图（NativeMapController 的 mapView）。另挂一组只观察、不拦截的手势：碰地图时收起键盘与结果列表
private struct NativeMapPickerMap: UIViewRepresentable {
    let mapView: MKMapView
    let onTouch: () -> Void

    func makeCoordinator() -> Coordinator { Coordinator(onTouch: onTouch) }

    func makeUIView(context: Context) -> MKMapView {
        let pan = UIPanGestureRecognizer(target: context.coordinator, action: #selector(Coordinator.handle(_:)))
        let tap = UITapGestureRecognizer(target: context.coordinator, action: #selector(Coordinator.handle(_:)))
        for gesture in [pan, tap] as [UIGestureRecognizer] {
            gesture.cancelsTouchesInView = false
            gesture.delaysTouchesBegan = false
            gesture.delegate = context.coordinator
            mapView.addGestureRecognizer(gesture)
        }
        context.coordinator.gestures = [pan, tap]
        return mapView
    }

    func updateUIView(_ uiView: MKMapView, context: Context) {
        context.coordinator.onTouch = onTouch
    }

    static func dismantleUIView(_ uiView: MKMapView, coordinator: Coordinator) {
        coordinator.gestures.forEach { uiView.removeGestureRecognizer($0) }
    }

    final class Coordinator: NSObject, UIGestureRecognizerDelegate {
        var onTouch: () -> Void
        var gestures: [UIGestureRecognizer] = []

        init(onTouch: @escaping () -> Void) { self.onTouch = onTouch }

        @objc func handle(_ gesture: UIGestureRecognizer) {
            if gesture.state == .began || gesture.state == .ended { onTouch() }
        }

        func gestureRecognizer(_ gestureRecognizer: UIGestureRecognizer,
                               shouldRecognizeSimultaneouslyWith otherGestureRecognizer: UIGestureRecognizer) -> Bool { true }
    }
}

struct NativeMapPickerView: View {
    @ObservedObject var model: NativeMapPickerModel
    let mapView: MKMapView
    @State private var query = ""
    @State private var resultsHidden = false
    @State private var pickedOpen = false
    @State private var mapSize: CGSize = .zero
    @FocusState private var searchFocused: Bool
    @Environment(\.nativeOnPrimary) private var onPrimary
    @Environment(\.nativePrimaryText) private var primaryText
    @Environment(\.nativePrimaryTint) private var primary

    private static let pinSize: CGFloat = 40

    var body: some View {
        ZStack {
            NativeMapPickerMap(mapView: mapView) {
                searchFocused = false
                resultsHidden = true
            }
            // 以铺满窗口的地图决定横竖布局。键盘只压缩上层控件可用的高度，不能让竖屏变成侧栏。
            .onGeometryChange(for: CGSize.self, of: { $0.size }) { mapSize = $0 }
            .ignoresSafeArea()

            // 图钉：针尖（下方的小点）就是地图正中，与 NativeMapController 的可见矩形中心一致。
            // 地图铺满整屏（忽略安全区），图钉也按整屏居中，不能按安全区居中（上下安全区不等高会差十几点）
            if model.point.visible && model.card == nil {
                pin.allowsHitTesting(false)
                    .frame(maxWidth: .infinity, maxHeight: .infinity)
                    .ignoresSafeArea()
            }

            GeometryReader { proxy in
                let layout = NativeMapLayout(size: mapSize == .zero ? proxy.size : mapSize)
                controls(layout, height: proxy.size.height)
                if pickedOpen, let picked = model.picked {
                    pickedPanel(picked, layout: layout, height: proxy.size.height)
                }
            }
        }
        .animation(.snappy(duration: 0.22), value: model.card)
        .animation(.snappy(duration: 0.22), value: model.tip)
        .onChange(of: query) { _, value in
            resultsHidden = false
            let trimmed = String(value.prefix(NativeMapPickerPlugin.queryLimit))
            if trimmed.trimmingCharacters(in: .whitespaces).isEmpty { model.send("clearSearch") }
            else { model.send("search", ["query": trimmed]) }
        }
        .onChange(of: searchFocused) { _, focused in if focused { resultsHidden = false } }
    }

    private var showsResults: Bool {
        model.searchVisible && !resultsHidden && !model.entries.isEmpty
    }

    /// 保持搜索框与地图的视图身份，旋转或分屏时仅改变对齐方式。iPad 的定位钮在右上角的关闭钮下方。
    private func controls(_ layout: NativeMapLayout, height: CGFloat) -> some View {
        let tablet = UIDevice.current.userInterfaceIdiom == .pad
        let inset = layout.isPad ? layout.edgeInset : FM.Space.s4
        let bottom = layout.isPad ? layout.bottomInset : FM.Space.s2
        // 竖屏的结果列表停在图钉上方。横屏与图钉分列，可以利用更多高度展示推荐语。
        let resultsLimit = layout.isSide ? 520 : min(420, layout.size.height / 2 - 200)
        let resultsHeight = max(72, min(resultsLimit, (height - 180) * 0.6))
        return VStack(spacing: FM.Space.s2) {
            header
            VStack(spacing: FM.Space.s2) {
                searchField
                if model.mode == "multi", let picked = model.picked { pickedChip(picked) }
                if showsResults { results(maxHeight: tablet ? resultsHeight : 360) }
                Spacer(minLength: 0)
                if tablet {
                    // 短窗口、键盘或大字号下，卡片可独立滚动，关闭和确认操作仍可触达。
                    ViewThatFits(in: .vertical) {
                        selection(showLocate: !layout.isPad).fixedSize(horizontal: false, vertical: true)
                        ScrollView { selection(showLocate: !layout.isPad) }.scrollDismissesKeyboard(.immediately)
                    }
                } else {
                    selection(showLocate: true)
                }
            }
            .frame(maxWidth: layout.isPad ? layout.panelWidth : .infinity)
            .frame(maxWidth: .infinity, alignment: layout.isSide ? .leading : .center)
            // 与主地图一致停在右上角：接在标题栏下面，标题栏因大字号变高时跟着下移
            .overlay(alignment: .topTrailing) {
                if layout.isPad { locateButton }
            }
        }
        .padding(.horizontal, inset)
        .padding(.bottom, bottom)
    }

    private func selection(showLocate: Bool) -> some View {
        VStack(spacing: FM.Space.s2) {
            if let tip = model.tip { tipView(tip) }
            if showLocate {
                locateButton.frame(maxWidth: .infinity, alignment: .trailing)
            }
            if let card = model.card {
                cardView(card)
            } else if model.point.visible {
                pointBar
            }
        }
    }

    // MARK: 标题栏：左「完成」（多选）、中标题、右关闭

    private var header: some View {
        HStack(spacing: FM.Space.s2) {
            if model.mode == "multi", let picked = model.picked {
                Button { model.onDismiss?() } label: {
                    Text(picked.doneTitle).font(.body.weight(.semibold)).foregroundStyle(primaryText)
                        .padding(.horizontal, FM.Space.s4).frame(minHeight: NativeCloseButton.diameter)
                }
                .buttonStyle(.plain)
                .chromeGlass(Capsule(), interactive: true)
            } else {
                Color.clear.frame(width: NativeCloseButton.diameter, height: NativeCloseButton.diameter)
            }
            Spacer(minLength: 0)
            Text(model.title)
                .font(.headline)
                .lineLimit(1)
                .padding(.horizontal, FM.Space.s4)
                .frame(minHeight: 40)
                .chromeGlass(Capsule())
                .accessibilityAddTraits(.isHeader)
            Spacer(minLength: 0)
            NativeCloseButton(label: model.text("close", "关闭")) { model.onDismiss?() }
                .shadow(color: .black.opacity(0.12), radius: 6, y: 2)
        }
        .padding(.top, FM.Space.s1)
    }

    // MARK: 搜索

    private var searchField: some View {
        HStack(spacing: FM.Space.s2) {
            Image(systemName: "magnifyingglass").foregroundStyle(.secondary)
            TextField(model.text("searchPlaceholder", "搜索站内地点或地址"), text: $query)
                .focused($searchFocused)
                .submitLabel(.search)
                .textInputAutocapitalization(.never)
                .autocorrectionDisabled()
                .onSubmit {
                    resultsHidden = false
                    // 键盘上的「搜索」：聚餐选点由此发起 AI 推荐（网页决定要不要推荐）
                    let submitted = String(query.prefix(NativeMapPickerPlugin.queryLimit))
                    if !submitted.trimmingCharacters(in: .whitespaces).isEmpty { model.send("submitSearch", ["query": submitted]) }
                }
            if !query.isEmpty {
                Button {
                    query = ""
                    searchFocused = false
                } label: {
                    Image(systemName: "xmark.circle.fill").foregroundStyle(.secondary).frame(width: 32, height: 32)
                }
                .buttonStyle(.plain)
                .accessibilityLabel(Text(model.text("clearSearch", "清除搜索")))
            }
        }
        .padding(.horizontal, FM.Space.s4)
        .frame(minHeight: 48)
        .chromeGlass(Capsule(), interactive: true)
    }

    private func results(maxHeight: CGFloat) -> some View {
        ScrollView {
            LazyVStack(alignment: .leading, spacing: 0) {
                ForEach(model.entries) { entry in entryRow(entry) }
            }
            .padding(.vertical, FM.Space.s2)
        }
        .scrollDismissesKeyboard(.immediately)
        .frame(maxHeight: maxHeight)
        .fixedSize(horizontal: false, vertical: true)
        .chromeGlass(RoundedRectangle(cornerRadius: FM.Radius.lg, style: .continuous))
        .transition(.opacity)
    }

    @ViewBuilder
    private func entryRow(_ entry: NativeMapPickerEntry) -> some View {
        switch entry.kind {
        case "heading":
            Text(entry.title).font(.footnote.weight(.semibold)).foregroundStyle(.secondary)
                .padding(.horizontal, FM.Space.s4).padding(.top, FM.Space.s3).padding(.bottom, FM.Space.s1)
        case "place":
            Button {
                searchFocused = false
                model.send("selectResult", ["itemId": entry.id])
            } label: {
                HStack(alignment: .firstTextBaseline, spacing: FM.Space.s2) {
                    VStack(alignment: .leading, spacing: 2) {
                        Text(entry.title).font(.body).foregroundStyle(.primary).lineLimit(1)
                        if !entry.subtitle.isEmpty {
                            Text(entry.subtitle).font(.footnote).foregroundStyle(.secondary).lineLimit(1)
                        }
                    }
                    Spacer(minLength: FM.Space.s2)
                    if !entry.badge.isEmpty {
                        Text(entry.badge).font(.caption2).foregroundStyle(.secondary)
                            .padding(.horizontal, 6).padding(.vertical, 2)
                            .background(Color.primary.opacity(0.08), in: Capsule())
                    }
                    if !entry.detail.isEmpty {
                        Text(entry.detail).font(.footnote).foregroundStyle(.secondary).monospacedDigit()
                    }
                }
                .padding(.horizontal, FM.Space.s4).padding(.vertical, FM.Space.s2)
                .frame(maxWidth: .infinity, minHeight: 44, alignment: .leading)
                .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
        case "recommendation":
            Button {
                searchFocused = false
                model.send("selectResult", ["itemId": entry.id])
            } label: { recommendationCard(entry) }
            .buttonStyle(.plain)
            .padding(.horizontal, FM.Space.s3).padding(.vertical, FM.Space.s1)
        case "loading":
            HStack(spacing: FM.Space.s2) {
                ProgressView()
                Text(entry.title).font(.footnote).foregroundStyle(.secondary)
            }
            .padding(.horizontal, FM.Space.s4).padding(.vertical, FM.Space.s3)
        case "error":
            Text(entry.title).font(.footnote).foregroundStyle(FM.dangerText)
                .padding(.horizontal, FM.Space.s4).padding(.vertical, FM.Space.s2)
        case "button":
            Button {
                searchFocused = false
                model.send("selectResult", ["itemId": entry.id])
            } label: {
                Text(entry.title).font(.subheadline.weight(.semibold)).frame(maxWidth: .infinity, minHeight: 44)
            }
            .buttonStyle(.bordered)
            .buttonBorderShape(.capsule)
            .disabled(entry.disabled)
            .padding(.horizontal, FM.Space.s4).padding(.vertical, FM.Space.s2)
        default:
            Text(entry.title).font(.footnote).foregroundStyle(.secondary)
                .padding(.horizontal, FM.Space.s4).padding(.vertical, FM.Space.s2)
        }
    }

    /// AI 推荐卡片：与首页原生搜索的推荐同样的样子（MapChromeView 的 recommendation）
    private func recommendationCard(_ entry: NativeMapPickerEntry) -> some View {
        let shape = RoundedRectangle(cornerRadius: FM.Radius.md, style: .continuous)
        return VStack(alignment: .leading, spacing: 5) {
            HStack(alignment: .firstTextBaseline, spacing: FM.Space.s2) {
                Label(entry.detail, systemImage: "fork.knife").font(.caption.weight(.semibold))
                Spacer(minLength: 0)
                if !entry.badge.isEmpty {
                    Text(entry.badge)
                        .font(.caption2.weight(.semibold))
                        .padding(.horizontal, 6).padding(.vertical, 2)
                        .background(primary.opacity(0.16), in: Capsule())
                }
            }
            Text(entry.title).font(.headline)
            if !entry.subtitle.isEmpty {
                Text(entry.subtitle).font(.caption).foregroundStyle(.secondary)
            }
            if !entry.reason.isEmpty {
                Text(entry.reason).font(.footnote).fixedSize(horizontal: false, vertical: true)
            }
        }
        .foregroundStyle(.primary)
        .padding(FM.Space.s3)
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(primary.opacity(0.06), in: shape)
        .overlay(shape.strokeBorder(primary.opacity(0.5), lineWidth: 1))
        .contentShape(shape)
    }

    // MARK: 图钉、定位

    private var pin: some View {
        VStack(spacing: 0) {
            Image(systemName: "mappin")
                .font(.system(size: 34, weight: .semibold))
                .foregroundStyle(primary)
                .shadow(color: .black.opacity(0.25), radius: 3, y: 2)
                .frame(height: Self.pinSize, alignment: .bottom)
            Circle().fill(primary).frame(width: 6, height: 6)
                .overlay(Circle().strokeBorder(Color.white.opacity(0.9), lineWidth: 1.5))
                .frame(height: 0)
            Color.clear.frame(height: Self.pinSize)
        }
        .accessibilityElement()
        .accessibilityLabel(Text(model.text("pinLabel", "地图中心的图钉")))
    }

    private var locateButton: some View {
        Button { model.send("locate") } label: {
            ZStack {
                if model.locating { ProgressView() }
                else { Image(systemName: "location").font(.system(size: 18, weight: .semibold)) }
            }
            .frame(width: NativeCloseButton.diameter, height: NativeCloseButton.diameter)
            .contentShape(Circle())
        }
        .buttonStyle(.plain)
        .foregroundStyle(.primary)
        .chromeGlass(Circle(), interactive: true)
        .disabled(model.locating)
        .accessibilityLabel(Text(model.locating ? model.text("locating", "正在定位…") : model.text("locate", "定位到我的位置")))
    }

    private var pointBar: some View {
        VStack(alignment: .leading, spacing: FM.Space.s3) {
            if !model.point.hint.isEmpty {
                Text(model.point.hint).font(.footnote).foregroundStyle(.secondary)
            }
            Button { model.send("useCenter") } label: {
                HStack(spacing: FM.Space.s2) {
                    if model.point.busy { ProgressView().tint(onPrimary) }
                    Text(model.point.title).font(.body.weight(.semibold))
                }
                .frame(maxWidth: .infinity, minHeight: 48)
            }
            .buttonStyle(.borderedProminent)
            .buttonBorderShape(.capsule)
            .foregroundStyle(onPrimary)
            .disabled(!model.point.enabled)
        }
        .padding(FM.Space.s4)
        .chromeGlass(RoundedRectangle(cornerRadius: FM.Radius.lg, style: .continuous))
    }

    // MARK: 地点卡片

    private func cardView(_ card: NativeMapPickerCard) -> some View {
        VStack(alignment: .leading, spacing: FM.Space.s2) {
            HStack(alignment: .top, spacing: FM.Space.s2) {
                VStack(alignment: .leading, spacing: 4) {
                    Text(card.title).font(.headline).lineLimit(2)
                    if !card.subtitle.isEmpty { Text(card.subtitle).font(.footnote).foregroundStyle(.secondary).lineLimit(1) }
                    if !card.caption.isEmpty { Text(card.caption).font(.footnote).foregroundStyle(.secondary).lineLimit(2) }
                }
                Spacer(minLength: 0)
                NativeCloseButton(label: model.text("close", "关闭")) { model.send("dismissCard") }
            }
            if card.loading {
                ProgressView().frame(maxWidth: .infinity, alignment: .leading)
            } else if !card.detail.isEmpty {
                Text(card.detail).font(.footnote).foregroundStyle(.primary).lineLimit(2)
            }
            if card.actionVisible {
                Button { model.send("cardAction") } label: {
                    Text(card.actionTitle).font(.body.weight(.semibold)).frame(maxWidth: .infinity, minHeight: 48)
                }
                .buttonStyle(.borderedProminent)
                .buttonBorderShape(.capsule)
                .tint(card.danger ? FM.danger : primary)
                .foregroundStyle(card.danger ? FM.onScrim : onPrimary)
                .disabled(!card.actionEnabled)
            }
        }
        .padding(FM.Space.s4)
        .chromeGlass(RoundedRectangle(cornerRadius: FM.Radius.lg, style: .continuous))
        .transition(.move(edge: .bottom).combined(with: .opacity))
    }

    // MARK: 提示

    private func tipView(_ tip: NativeMapPickerTip) -> some View {
        HStack(spacing: FM.Space.s3) {
            Text(tip.text).font(.footnote).foregroundStyle(.primary).fixedSize(horizontal: false, vertical: true)
            if !tip.actionTitle.isEmpty {
                Button(tip.actionTitle) { model.send("tipAction", ["tipId": tip.id]) }
                    .font(.footnote.weight(.semibold))
                    .foregroundStyle(primaryText)
                    .buttonStyle(.plain)
                    .frame(minHeight: 44)
            }
        }
        .padding(.horizontal, FM.Space.s4).padding(.vertical, FM.Space.s2)
        .chromeGlass(Capsule())
        .transition(.opacity)
    }

    // MARK: 多选

    private func pickedChip(_ picked: NativeMapPickerPicked) -> some View {
        HStack {
            Button { searchFocused = false; pickedOpen = true } label: {
                Label(picked.summary, systemImage: "checklist").font(.subheadline.weight(.semibold))
                    .padding(.horizontal, FM.Space.s4).frame(minHeight: 40)
            }
            .buttonStyle(.plain)
            .chromeGlass(Capsule(), interactive: true)
            Spacer()
        }
    }

    private func pickedPanel(_ picked: NativeMapPickerPicked, layout: NativeMapLayout, height: CGFloat) -> some View {
        ZStack(alignment: layout.isSide ? .bottomLeading : .bottom) {
            FM.backdrop.ignoresSafeArea().onTapGesture { pickedOpen = false }
            VStack(spacing: 0) {
                HStack {
                    Color.clear.frame(width: NativeCloseButton.diameter, height: 1)
                    Spacer()
                    Text(model.text("pickedTitle", "已选地点")).font(.headline)
                    Spacer()
                    NativeCloseButton(label: model.text("close", "关闭")) { pickedOpen = false }
                }
                .padding(.horizontal, FM.Space.s3).padding(.vertical, FM.Space.s2)
                if picked.items.isEmpty {
                    Text(model.text("pickedEmpty", "点地图上的标记，再选择此地点")).font(.footnote).foregroundStyle(.secondary)
                        .frame(maxWidth: .infinity).padding(FM.Space.s5)
                } else {
                    ScrollView {
                        LazyVStack(spacing: 0) {
                            ForEach(picked.items) { item in
                                HStack(spacing: FM.Space.s2) {
                                    VStack(alignment: .leading, spacing: 2) {
                                        Text(item.title).font(.body).lineLimit(1)
                                        if !item.subtitle.isEmpty { Text(item.subtitle).font(.footnote).foregroundStyle(.secondary).lineLimit(1) }
                                    }
                                    Spacer(minLength: FM.Space.s2)
                                    Button { model.send("removePicked", ["itemId": item.id]) } label: {
                                        Image(systemName: "minus.circle.fill").font(.system(size: 22)).foregroundStyle(FM.danger)
                                            .frame(width: 44, height: 44)
                                    }
                                    .buttonStyle(.plain)
                                    .accessibilityLabel(Text("\(model.text("remove", "移除")) \(item.title)"))
                                }
                                .padding(.horizontal, FM.Space.s4)
                                .frame(minHeight: 52)
                            }
                        }
                    }
                    .frame(maxHeight: min(layout.isPad ? 520 : 360, max(44, height - 120)))
                    .fixedSize(horizontal: false, vertical: true)
                }
            }
            .padding(.bottom, FM.Space.s4)
            .frame(maxWidth: layout.isPad ? layout.panelWidth : .infinity)
            .background(FM.bgSurface, in: RoundedRectangle(cornerRadius: FM.Radius.xl, style: .continuous))
            .padding(.horizontal, layout.isPad ? layout.edgeInset : FM.Space.s2)
            .padding(.bottom, layout.isPad ? layout.bottomInset : 0)
        }
        .transition(.opacity)
    }
}
