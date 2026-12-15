import Capacitor
import SwiftUI
import UIKit

/// 本地 Capacitor 插件：iOS 原生住民主页（/users/:id）。
///
/// open({ id, userId, theme, labels, loading, profile, selfLevels, widgetOptions }) -> { id, action, values }
/// update({ id, profile?, error?, theme?, companion?, hidden? }) -> {}：页面先滑入显示加载中，网页读到主页数据（或失败原因）后补上；
///   打开期间改了明暗 / 主题色（theme）或小伙伴状态（companion）也经这里推来；
///   hidden：整页淡出 / 淡入（小伙伴的起名、编辑表单是网页，开在主页底下），页面栈和会话不变
/// respond({ id, requestId, ok, message, profile?, community?, companion? }) -> {}
/// close({ id }) -> {}
/// 事件 profileEvent：{ id, type, requestId, values }
///   主页：setTasteLevel | saveWidgets | setBlocked | setCollectionVisibility | reload | openSettings
///   页面栈：loadProfile（同好里点开的住民） | loadCommunity | loadCommunitySettings | saveCommunitySettings | clearInteractions
///          | loadCompanion | setCompanionEnabled | chooseCompanion | roomNavigate | loadRoom | reportUser
///          | editCompanion（values.mode: name | edit；表单关掉后才回传最新的小伙伴）
///
/// 主页自带页面栈（NavigationStack）：同好、小伙伴和同好里点开的其他住民主页都推入在主页之上，
/// 返回时系统侧滑就能看到下面的主页；住民设置由网页在主页之上打开（NativeSettingsPlugin），主页不关闭。
/// 网页取数据、执行请求，并把六轴、小组件、同好与小伙伴整理成可直接显示的快照；原生只显示与收集输入，不访问后端、不持有凭证。
@objc(NativeProfilePlugin)
public class NativeProfilePlugin: CAPPlugin, CAPBridgedPlugin {
    public let identifier = "NativeProfilePlugin"
    public let jsName = "NativeProfile"
    public let pluginMethods: [CAPPluginMethod] = [
        CAPPluginMethod(name: "open", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "close", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "update", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "respond", returnType: CAPPluginReturnPromise)
    ]

    private var host: UIViewController?
    private var pending: CAPPluginCall?
    private var requestID: String?
    private var session: NativeProfileSession?
    private var navigator: NativeProfileNavigator?
    private var activeFinish: (action: String, values: [String: Any])?
    private var presenting = false
    private var queuedFinish: (action: String, values: [String: Any], animated: Bool)?
    private var closeCompletions: [() -> Void] = []
    private var loadingObservation: NSKeyValueObservation?
    private let screenPresenter = NativeContainedScreenPresenter()

    public override func load() {
        loadingObservation = bridge?.webView?.observe(\.isLoading, options: [.new]) { [weak self] view, _ in
            if view.isLoading { self?.finish(action: "back", animated: false) }
        }
    }

    @objc func open(_ call: CAPPluginCall) {
        DispatchQueue.main.async {
            guard let id = call.getString("id"), !id.isEmpty else {
                call.reject("Missing request id", "INVALID_ARGUMENT"); return
            }
            guard self.host == nil, let presenter = self.bridge?.viewController,
                  presenter.viewIfLoaded?.window != nil, presenter.presentedViewController == nil else {
                call.reject("Another screen is being presented", "BUSY"); return
            }
            let session = NativeProfileSession(call: call) { [weak self] payload in
                guard let self, self.requestID == id else { return }
                var data = payload
                data["id"] = id
                self.notifyListeners("profileEvent", data: data)
            }
            session.onFinish = { [weak self] action, values in
                guard let self, self.requestID == id else { return }
                self.finish(action: action, values: values)
            }
            let root = NativeProfileModel(session: session, userId: nil,
                                          profile: call.getObject("profile") ?? [:],
                                          loading: call.getBool("loading", false))
            let navigator = NativeProfileNavigator(session: session, root: root)
            // 推入二级页后，左边缘交给系统的跟手返回（回到主页）；只有主页本身时才由整页侧滑关闭
            navigator.onDepthChange = { [weak self] depth in
                self?.screenPresenter.edgeEnabled = depth == 0
            }
            let host = UIHostingController(rootView: NativeProfileRootView(navigator: navigator, session: session))
            host.overrideUserInterfaceStyle = session.dark ? .dark : .light
            host.view.backgroundColor = FM.UI.bgBase
            host.view.accessibilityViewIsModal = true
            session.onDarkChange = { [weak host] dark in
                host?.overrideUserInterfaceStyle = dark ? .dark : .light
            }
            self.screenPresenter.edgeEnabled = true
            // 从地图底栏点小伙伴进来：小伙伴页随主页一起推入，返回时先回到主页
            navigator.rootUserId = call.getString("userId")
            if call.getString("initialPage") == "companion" {
                navigator.open(.companion)
            } else if call.getString("initialPage") == "room", let owner = call.getString("userId"), !owner.isEmpty {
                navigator.open(.room(owner))
            }
            self.screenPresenter.onEdgeBack = { [weak self] in
                guard let self, !self.presenting, self.activeFinish == nil else { return false }
                self.finish(action: "back")
                return true
            }
            self.session = session
            self.navigator = navigator
            self.host = host
            self.pending = call
            self.requestID = id
            self.presenting = true
            self.screenPresenter.present(host, from: presenter) { [weak self, weak host] in
                guard let self, let host, self.host === host else { return }
                self.presenting = false
                if let queued = self.queuedFinish {
                    self.queuedFinish = nil
                    self.finish(action: queued.action, values: queued.values, animated: queued.animated)
                }
            }
        }
    }

    @objc func close(_ call: CAPPluginCall) {
        DispatchQueue.main.async {
            guard call.getString("id") == self.requestID else { call.resolve(); return }
            self.finish(action: "back", animated: false) { call.resolve() }
        }
    }

    /// 打开时还没有主页数据：网页读到后补上，读取失败时给出原因（页面显示“重试”）。
    /// 打开期间的主题、小伙伴变化也从这里来。
    @objc func update(_ call: CAPPluginCall) {
        DispatchQueue.main.async {
            defer { call.resolve() }
            guard call.getString("id") == self.requestID, let session = self.session, let navigator = self.navigator else { return }
            if let theme = call.getObject("theme") {
                session.applyTheme(theme)
            }
            if let companion = call.getObject("companion") {
                navigator.loadedCompanion?.apply(companion)
            }
            if let profile = call.getObject("profile") {
                navigator.root.applyProfile(profile)
            } else if let error = call.getString("error") {
                navigator.root.applyLoadError(String(error.prefix(200)))
            }
            if let hidden = call.getBool("hidden") {
                self.setContentHidden(hidden)
            }
        }
    }

    /// 网页在主页底下打开小伙伴的起名 / 编辑表单：主页淡出露出表单（不接收触摸），表单关掉前再淡入
    private func setContentHidden(_ hidden: Bool) {
        guard let view = host?.view else { return }
        view.isUserInteractionEnabled = !hidden
        view.accessibilityElementsHidden = hidden
        UIView.animate(withDuration: UIAccessibility.isReduceMotionEnabled ? 0.12 : 0.25, delay: 0,
                       options: [.curveEaseInOut, .beginFromCurrentState]) {
            view.alpha = hidden ? 0 : 1
        }
    }

    /// 网页回传的视图模型名单，和 nativeProfile.js 的 RESPONSE_MODELS 一致（测试比对）。
    /// room 是别人的小伙伴页（loadRoom）：漏掉它时那一页永远显示加载失败
    static let responseModels = ["profile", "community", "companion", "room"]

    /// 网页处理完请求后回传最新视图模型（主页 / 同好 / 小伙伴 / 别人的小伙伴）
    @objc func respond(_ call: CAPPluginCall) {
        DispatchQueue.main.async {
            defer { call.resolve() }
            guard let id = call.getString("id"), id == self.requestID,
                  let requestId = call.getString("requestId") else { return }
            var payload: JSObject = [:]
            for key in NativeProfilePlugin.responseModels {
                if let object = call.getObject(key) { payload[key] = object }
            }
            self.session?.finish(requestId: requestId, ok: call.getBool("ok", false),
                                 message: String((call.getString("message") ?? "").prefix(200)),
                                 payload: payload)
        }
    }

    private func finish(action: String, values: [String: Any] = [:], animated: Bool = true, completion: (() -> Void)? = nil) {
        guard let host else { completion?(); return }
        if let completion { closeCompletions.append(completion) }
        guard activeFinish == nil else { return }
        if presenting {
            queuedFinish = (action, values, animated)
            return
        }
        activeFinish = (action, values)
        screenPresenter.dismiss(host, animated: animated) { [weak self, weak host] in
            guard let host else { return }
            self?.completeDismissal(host)
        }
    }

    private func completeDismissal(_ host: UIViewController) {
        guard self.host === host, host.parent == nil else { return }
        let result = activeFinish ?? (action: "back", values: [:])
        let call = pending
        let id = requestID
        session?.cancelAll()
        self.host = nil
        pending = nil
        requestID = nil
        session = nil
        navigator = nil
        activeFinish = nil
        presenting = false
        queuedFinish = nil
        let completions = closeCompletions
        closeCompletions.removeAll()
        call?.resolve(["id": id ?? "", "action": result.action, "values": result.values])
        completions.forEach { $0() }
    }
}

// MARK: - 会话（主题、文案与请求）

struct NativeProfileLevelOption: Identifiable {
    let id: Int
    let label: String
}

struct NativeProfileWidgetOption: Identifiable {
    let id: String
    let title: String
}

/// 一次打开的主页会话：页面栈里的每一页共用主题、基础文案和到网页的请求通道。
/// 请求按 requestId 等网页 respond，超时按失败处理；关闭时全部作废。
final class NativeProfileSession: ObservableObject {
    @Published private(set) var dark: Bool
    @Published private(set) var tint: Color
    /// 住民设置的辅色（标签、次要强调）
    @Published private(set) var secondary: Color
    let baseLabels: [String: String]
    let selfLevels: [NativeProfileLevelOption]
    let widgetOptions: [NativeProfileWidgetOption]
    var onFinish: ((String, [String: Any]) -> Void)?
    var onDarkChange: ((Bool) -> Void)?

    private let send: ([String: Any]) -> Void
    private var pending: [String: (work: DispatchWorkItem, completion: (Bool, String, JSObject) -> Void)] = [:]

    init(call: CAPPluginCall, send: @escaping ([String: Any]) -> Void) {
        self.send = send
        let theme = call.getObject("theme") ?? [:]
        dark = (theme["dark"] as? Bool) ?? call.getBool("dark", false)
        let colors = NativeThemeColors(primary: theme["primary"] as? String, secondary: theme["secondary"] as? String)
        tint = colors.primary
        secondary = colors.secondary
        let labels = Self.strings(call.getObject("labels"))
        baseLabels = labels
        let autoLabel = Self.text(labels, "auto", "按评价自动推断")
        selfLevels = (call.getArray("selfLevels", JSObject.self) ?? []).compactMap { item -> NativeProfileLevelOption? in
            guard let id = (item["id"] as? NSNumber)?.intValue, (1...4).contains(id) else { return nil }
            return NativeProfileLevelOption(id: id, label: item["label"] as? String ?? "\(id)")
        } + [NativeProfileLevelOption(id: 0, label: autoLabel)]
        widgetOptions = (call.getArray("widgetOptions", JSObject.self) ?? []).compactMap { item -> NativeProfileWidgetOption? in
            guard let id = item["id"] as? String, !id.isEmpty else { return nil }
            return NativeProfileWidgetOption(id: String(id.prefix(32)), title: item["title"] as? String ?? id)
        }
    }

    static func strings(_ object: JSObject?) -> [String: String] {
        var out: [String: String] = [:]
        for (key, value) in object ?? [:] {
            if let text = value as? String { out[key] = text }
        }
        return out
    }

    static func text(_ labels: [String: String], _ key: String, _ fallback: String) -> String {
        guard let value = labels[key], !value.isEmpty else { return fallback }
        return value
    }

    /// 住民设置里改了明暗或主题色（设置页叠在主页上，返回时主页已是新的样子）
    func applyTheme(_ theme: JSObject) {
        let colors = NativeThemeColors(primary: theme["primary"] as? String, secondary: theme["secondary"] as? String)
        tint = colors.primary
        secondary = colors.secondary
        if let next = theme["dark"] as? Bool, next != dark {
            dark = next
            onDarkChange?(next)
        }
    }

    /// 发给网页一个请求；completion(ok, message, payload) 在主线程回调，超时视为失败（message 为空）
    @discardableResult
    func request(_ type: String, values: [String: Any] = [:], timeout seconds: Double = 20,
                 completion: @escaping (Bool, String, JSObject) -> Void) -> String {
        let requestId = UUID().uuidString
        let work = DispatchWorkItem { [weak self] in
            guard let self, let entry = self.pending.removeValue(forKey: requestId) else { return }
            entry.completion(false, "", [:])
        }
        pending[requestId] = (work, completion)
        send(["type": type, "requestId": requestId, "values": values])
        DispatchQueue.main.asyncAfter(deadline: .now() + seconds, execute: work)
        return requestId
    }

    func finish(requestId: String, ok: Bool, message: String, payload: JSObject) {
        guard let entry = pending.removeValue(forKey: requestId) else { return }
        entry.work.cancel()
        entry.completion(ok, message, payload)
    }

    func cancelAll() {
        pending.values.forEach { $0.work.cancel() }
        pending.removeAll()
    }

    /// 结束整个主页（打开地点、退出登录、返回地图等）
    func close(_ action: String, _ values: [String: Any] = [:]) {
        onFinish?(action, values)
    }
}

// MARK: - 页面栈

enum NativeProfileRoute: Hashable {
    case community
    case companion
    /// 同好里点开的住民主页
    case profile(String)
    /// 别人的小伙伴（只读）：住民主页的“去看 Ta 的小伙伴”、时间线头像、熟悉的小伙伴、口味像你的小伙伴
    case room(String)
}

final class NativeProfileNavigator: ObservableObject {
    @Published var path: [NativeProfileRoute] = [] {
        didSet {
            if path.count != oldValue.count { onDepthChange?(path.count) }
        }
    }
    let root: NativeProfileModel
    var onDepthChange: ((Int) -> Void)?
    /// 会话打开的那位住民（根页）的编号
    var rootUserId: String?

    private let session: NativeProfileSession
    private var profiles: [String: NativeProfileModel] = [:]
    private var rooms: [String: NativeOtherRoomModel] = [:]
    private var communityModel: NativeCommunityModel?
    private var companionModel: NativeCompanionModel?

    init(session: NativeProfileSession, root: NativeProfileModel) {
        self.session = session
        self.root = root
        root.navigator = self
    }

    func open(_ route: NativeProfileRoute) {
        guard path.last != route else { return }
        path.append(route)
    }

    func pop() {
        guard !path.isEmpty else { return }
        path.removeLast()
    }

    /// 从小伙伴页点主人名：上一页就是这位住民的主页时直接返回，否则推入
    func openProfile(_ userId: String) {
        let previous = path.dropLast().last
        if previous == .profile(userId) || (path.count == 1 && rootUserId == userId) {
            pop()
        } else {
            open(.profile(userId))
        }
    }

    func room(_ userId: String) -> NativeOtherRoomModel {
        if let model = rooms[userId] { return model }
        let model = NativeOtherRoomModel(session: session, userId: userId)
        model.navigator = self
        rooms[userId] = model
        return model
    }

    var community: NativeCommunityModel {
        if let communityModel { return communityModel }
        let model = NativeCommunityModel(session: session)
        model.navigator = self
        communityModel = model
        return model
    }

    var companion: NativeCompanionModel {
        if let companionModel { return companionModel }
        let model = NativeCompanionModel(session: session)
        model.navigator = self
        companionModel = model
        return model
    }

    /// 小伙伴页打开过才需要接收推来的小伙伴状态
    var loadedCompanion: NativeCompanionModel? { companionModel }

    func profile(_ userId: String) -> NativeProfileModel {
        if let model = profiles[userId] { return model }
        let model = NativeProfileModel(session: session, userId: userId, profile: [:], loading: true)
        model.navigator = self
        profiles[userId] = model
        return model
    }
}

// MARK: - 主页状态

final class NativeProfileModel: ObservableObject {
    struct ProfileAxis: Identifiable {
        let key: String
        let label: String
        let accessible: String
        let description: String
        let value: Double?
        let selfLevel: Int?
        var id: String { key }
    }

    struct ProfilePlaceRow: Identifiable {
        let id: String
        let name: String
        let image: String
        let meta: String
    }

    struct WidgetGroup: Identifiable {
        let id: String
        let title: String
        let rows: [ProfilePlaceRow]
    }

    struct WidgetSection: Identifiable {
        let id: String
        let kind: String
        let title: String
        let empty: String
        let groups: [WidgetGroup]
    }

    struct ProfileView {
        let name: String
        let avatarURL: URL?
        let city: String
        let canEditTaste: Bool
        let canEditWidgets: Bool
        let canOpenCommunity: Bool
        let canOpenFavorites: Bool
        let canOpenLocations: Bool
        let canUseAccountActions: Bool
        let rejectedPlaceCount: Int
        let collectionVisibility: Bool?
        let canBlock: Bool
        /// 别人主页头栏「⋯」菜单里的关注 / 取消关注（屏蔽着 Ta 时为 false）
        let canFollow: Bool
        let following: Bool
        let moreSymbol: String
        let followSymbol: String
        let blockSymbol: String
        let likeCount: Int
        let myLikes: Int
        let canLike: Bool
        let likeSymbol: String
        let blocked: Bool
        let canOpenRoom: Bool
        let widgets: [String]
        let hiddenWidgets: Set<String>
        let sections: [WidgetSection]
        let axes: [ProfileAxis]
        let labels: [String: String]
        let levelOptions: [NativeProfileLevelOption]
        let widgetOptions: [NativeProfileWidgetOption]
    }

    @Published private(set) var view: ProfileView
    @Published var selectedAxis: String?
    @Published var editingHiddenWidgets: Set<String>?
    @Published private(set) var busy = false
    @Published var alertMessage: String?
    @Published var confirmBlock = false
    /// 主页数据还没到（页面已经滑入）
    @Published private(set) var loading: Bool
    /// 读取失败的原因：显示在页面里，可以重试
    @Published private(set) var loadError: String? = nil

    /// nil：会话打开的那位住民（根页）；否则是同好里点开、推入页面栈的住民
    let userId: String?
    weak var navigator: NativeProfileNavigator?
    let session: NativeProfileSession
    private var requested = false

    var isRoot: Bool { userId == nil }

    init(session: NativeProfileSession, userId: String?, profile: JSObject, loading: Bool) {
        self.session = session
        self.userId = userId
        let labels = session.baseLabels.merging(NativeProfileSession.strings(profile["labels"] as? JSObject)) { _, new in new }
        view = Self.parse(profile, labels: labels, selfLevels: session.selfLevels, widgetOptions: session.widgetOptions)
        self.loading = loading
    }

    func applyProfile(_ profile: JSObject) {
        let labels = session.baseLabels.merging(NativeProfileSession.strings(profile["labels"] as? JSObject)) { _, new in new }
        withAnimation(.easeOut(duration: 0.2)) {
            view = Self.parse(profile, labels: labels, selfLevels: session.selfLevels, widgetOptions: session.widgetOptions)
            loading = false
            loadError = nil
        }
    }

    func applyLoadError(_ message: String) {
        withAnimation(.easeOut(duration: 0.2)) {
            loading = false
            loadError = message.isEmpty ? text("loadFailed", "住民主页加载失败") : message
        }
    }

    /// 推入页面栈的住民：第一次出现时读取
    func loadIfNeeded() {
        guard userId != nil, !requested else { return }
        requested = true
        reload()
    }

    /// 读取失败后重试：根页由网页重新读取、结果经 update 回来；页面栈里的住民直接读取
    func reload() {
        loadError = nil
        loading = true
        guard let userId else {
            session.request("reload") { _, _, _ in }
            return
        }
        session.request("loadProfile", values: ["userId": userId]) { [weak self] ok, message, payload in
            guard let self else { return }
            if ok, let profile = payload["profile"] as? JSObject {
                self.applyProfile(profile)
            } else {
                self.applyLoadError(message)
            }
        }
    }

    private static func parse(_ object: JSObject, labels: [String: String],
                              selfLevels: [NativeProfileLevelOption], widgetOptions: [NativeProfileWidgetOption]) -> ProfileView {
        let axes = (object["axes"] as? JSArray ?? []).compactMap { entry -> ProfileAxis? in
            guard let item = entry as? JSObject,
                  let key = item["key"] as? String, !key.isEmpty else { return nil }
            let value = (item["value"] as? NSNumber)?.doubleValue
            let level = (item["selfLevel"] as? NSNumber)?.intValue
            return ProfileAxis(
                key: key,
                label: item["label"] as? String ?? key,
                accessible: item["accessible"] as? String ?? (item["label"] as? String ?? key),
                description: item["description"] as? String ?? "",
                value: value,
                selfLevel: level.flatMap { (1...4).contains($0) ? $0 : nil }
            )
        }
        let sections = (object["sections"] as? JSArray ?? []).enumerated().compactMap { (index, entry) -> WidgetSection? in
            guard let item = entry as? JSObject,
                  let kind = item["kind"] as? String, !kind.isEmpty else { return nil }
            let groups = (item["groups"] as? JSArray ?? []).compactMap { raw -> WidgetGroup? in
                guard let group = raw as? JSObject,
                      let id = group["id"] as? String else { return nil }
                let rows = (group["rows"] as? JSArray ?? []).compactMap { rawRow -> ProfilePlaceRow? in
                    guard let row = rawRow as? JSObject,
                          let id = row["id"] as? String, !id.isEmpty,
                          let name = row["name"] as? String, !name.isEmpty else { return nil }
                    return ProfilePlaceRow(id: id, name: name,
                                           image: row["image"] as? String ?? "",
                                           meta: row["meta"] as? String ?? "")
                }
                return WidgetGroup(id: id, title: group["title"] as? String ?? "", rows: rows)
            }
            return WidgetSection(id: "\(index)-\(kind)", kind: kind,
                                 title: item["title"] as? String ?? "",
                                 empty: item["empty"] as? String ?? "",
                                 groups: groups)
        }
        let avatar = object["avatarURL"] as? String ?? ""
        return ProfileView(
            name: object["name"] as? String ?? "住民",
            avatarURL: NativeProfileImage.httpsURL(avatar),
            city: object["city"] as? String ?? "",
            canEditTaste: (object["canEditTaste"] as? Bool) ?? false,
            canEditWidgets: (object["canEditWidgets"] as? Bool) ?? false,
            canOpenCommunity: (object["canOpenCommunity"] as? Bool) ?? false,
            canOpenFavorites: (object["canOpenFavorites"] as? Bool) ?? false,
            canOpenLocations: (object["canOpenLocations"] as? Bool) ?? false,
            canUseAccountActions: (object["canUseAccountActions"] as? Bool) ?? false,
            rejectedPlaceCount: max(0, (object["rejectedPlaceCount"] as? NSNumber)?.intValue ?? 0),
            collectionVisibility: object["collectionVisibility"] as? Bool,
            canBlock: (object["canBlock"] as? Bool) ?? false,
            canFollow: (object["canFollow"] as? Bool) ?? false,
            following: (object["following"] as? Bool) ?? false,
            moreSymbol: object["moreSymbol"] as? String ?? "ellipsis",
            followSymbol: object["followSymbol"] as? String ?? "person.badge.plus",
            blockSymbol: object["blockSymbol"] as? String ?? "hand.raised",
            likeCount: max(0, (object["likeCount"] as? NSNumber)?.intValue ?? 0),
            myLikes: max(0, (object["myLikes"] as? NSNumber)?.intValue ?? 0),
            canLike: (object["canLike"] as? Bool) ?? false,
            likeSymbol: object["likeSymbol"] as? String ?? "hand.thumbsup",
            blocked: (object["blocked"] as? Bool) ?? false,
            canOpenRoom: (object["canOpenRoom"] as? Bool) ?? false,
            widgets: (object["widgets"] as? JSArray ?? []).compactMap { $0 as? String },
            hiddenWidgets: Set((object["hiddenWidgets"] as? JSArray ?? []).compactMap { $0 as? String }),
            sections: sections,
            axes: axes,
            labels: labels,
            levelOptions: selfLevels,
            widgetOptions: widgetOptions
        )
    }

    func text(_ key: String, _ fallback: String) -> String {
        NativeProfileSession.text(view.labels, key, fallback)
    }

    var selectedAxisValue: ProfileAxis? {
        guard let selectedAxis else { return nil }
        return view.axes.first { $0.key == selectedAxis }
    }

    func toggleAxis(_ key: String) {
        selectedAxis = selectedAxis == key ? nil : key
    }

    func setWidgetVisible(_ kind: String, isVisible: Bool) {
        guard var hidden = editingHiddenWidgets else { return }
        if isVisible {
            hidden.remove(kind)
        } else {
            hidden.insert(kind)
        }
        editingHiddenWidgets = hidden
    }

    func beginEditingWidgets() {
        editingHiddenWidgets = view.hiddenWidgets
    }

    // MARK: 请求

    private func start(_ type: String, values: [String: Any], blocked: Bool = false, timeout seconds: Double = 20) {
        guard !busy else { return }
        busy = true
        var values = values
        if let userId, type == "setBlocked" || type == "likeProfile" || type == "setFollowing" { values["userId"] = userId }
        session.request(type, values: values, timeout: seconds) { [weak self] ok, message, payload in
            self?.complete(type: type, blocked: blocked, ok: ok, message: message, payload: payload)
        }
    }

    private func complete(type: String, blocked: Bool, ok: Bool, message: String, payload: JSObject) {
        busy = false
        guard ok else {
            alertMessage = message.isEmpty ? text("tasteSaveFailed", "保存失败，请稍后重试") : message
            return
        }
        if let profile = payload["profile"] as? JSObject, !profile.isEmpty {
            let labels = view.labels.merging(NativeProfileSession.strings(profile["labels"] as? JSObject)) { _, new in new }
            view = Self.parse(profile, labels: labels, selfLevels: session.selfLevels, widgetOptions: session.widgetOptions)
        }
        if type == "saveWidgets" { editingHiddenWidgets = nil }
        // 屏蔽成功后网页已打开举报入口：收起主页，让举报表显示在地图页上。
        if type == "setBlocked" && blocked {
            session.close("back")
        }
    }

    func setTasteLevel(_ key: String, _ level: Int?) {
        var values: [String: Any] = ["key": key]
        values["level"] = level.map { $0 as Any } ?? NSNull()
        start("setTasteLevel", values: values)
    }

    func saveWidgets() {
        guard let hidden = editingHiddenWidgets else { return }
        let widgets = view.widgets.isEmpty ? Array(view.widgetOptions.prefix(1).map(\.id)) : view.widgets
        let hiddenWidgets = view.widgetOptions.map(\.id).filter { hidden.contains($0) }
        start("saveWidgets", values: ["widgets": widgets, "hiddenWidgets": hiddenWidgets])
    }

    func setBlocked(_ blocked: Bool) {
        start("setBlocked", values: ["blocked": blocked], blocked: blocked)
    }

    /// 关注是私密书签：对方不知道。成功后菜单里的文字跟着变，不弹提示
    func setFollowing(_ following: Bool) {
        guard view.canFollow else { return }
        start("setFollowing", values: ["following": following])
    }

    func likeProfile() {
        guard view.canLike else { return }
        start("likeProfile", values: [:])
    }

    func setCollectionVisibility(_ isPublic: Bool) {
        start("setCollectionVisibility", values: ["isPublic": isPublic])
    }

    /// 同好、小伙伴：推入页面栈，主页留在下面
    func openCommunity() {
        navigator?.open(.community)
    }

    func openCompanion() {
        navigator?.open(.companion)
    }

    /// 去看 Ta 的小伙伴：推入对方的小伙伴页
    func openRoom() {
        guard let owner = userId ?? navigator?.rootUserId else { return }
        navigator?.open(.room(owner))
    }

    /// 住民设置：网页在主页之上打开原生设置；网页处理不了时退回旧流程（收起主页后打开设置）
    func openSettings() {
        session.request("openSettings", timeout: 15) { [weak self] ok, _, _ in
            if !ok { self?.session.close("settings") }
        }
    }

    private var ownerValues: [String: Any] {
        guard let userId else { return [:] }
        return ["userId": userId]
    }

    func openFavorites() {
        session.close("openFavorites", ownerValues)
    }

    func openLocations() {
        session.close("my-locations", ownerValues)
    }

    func logout() {
        session.close("logout")
    }

    func openPlace(_ id: String) {
        session.close("openPlace", ["placeId": id])
    }

    func requestClose() {
        session.close("back")
    }
}

// MARK: - 同好状态

final class NativeCommunityModel: ObservableObject {
    enum Tab: Hashable { case neighbors, following, settings }
    enum ViewMode: Hashable { case list, map, search }
    /// 搜索住民的方式（网页 searchUsers 的 scope）
    enum SearchScope: String, Hashable { case name, region }

    struct Person: Identifiable {
        let id: String
        let name: String
        let avatarURL: URL?
        let meta: String
        /// 星图坐标：以我为中心，越相似离中心越近（-1…1）
        let x: CGFloat
        let y: CGFloat
        let accessible: String
    }

    struct EmptyState {
        let title: String
        let hint: String
        let opensSettings: Bool
        let actionLabel: String
    }

    @Published var tab: Tab = .neighbors {
        didSet {
            if tab == .settings { loadSettingsIfNeeded() }
            // 已关注：每次切过来都重新读（在别人主页关注 / 取消关注后能看到变化）
            if tab == .following && oldValue != .following { loadFollowing() }
        }
    }
    @Published var viewMode: ViewMode = .list

    // 搜索住民：输入停顿 0.4 秒后自动搜，回车立即搜；旧请求的回复按序号丢掉
    @Published var searchScope: SearchScope = .name {
        didSet { if oldValue != searchScope { scheduleSearch(immediate: true) } }
    }
    @Published var searchText = "" {
        didSet { if oldValue != searchText { scheduleSearch(immediate: false) } }
    }
    @Published private(set) var searchResults: [Person] = []
    /// idle / loading / ready / tooShort / error（网页 communityViewModel.search）
    @Published private(set) var searchStatus = "idle"
    /// 没有结果、超过 20 位、地区太短或出错时的说明
    @Published private(set) var searchNote = ""
    private var searchTask: Task<Void, Never>?
    private var searchSequence = 0

    // 已关注（只有自己看得到）
    @Published private(set) var followingPeople: [Person] = []
    @Published private(set) var followingLoaded = false
    @Published private(set) var followingLoading = false
    @Published private(set) var followingError: String?
    @Published private(set) var followingEmpty: EmptyState?
    @Published private(set) var loading = false
    @Published private(set) var loaded = false
    @Published private(set) var loadError: String?
    @Published private(set) var people: [Person] = []
    /// 星图的三圈半径（网页 COMMUNITY_MAP_RINGS 下发；同好就排在这三圈上）
    @Published private(set) var rings: [CGFloat] = [0.38, 0.69, 1]
    @Published private(set) var empty: EmptyState?
    @Published private(set) var meAvatar: URL?
    @Published private(set) var labels: [String: String] = [:]

    // 发现设置（可编辑的副本，保存时整份交给网页）
    @Published var discovery = true
    @Published var feedback = true {
        didSet { if !feedback { research = false } }
    }
    @Published var research = true
    @Published var tags = ""
    @Published var researchChoice = false
    @Published private(set) var settingsHint = ""
    @Published private(set) var retention = ""
    @Published private(set) var settingsLoaded = false
    @Published private(set) var settingsLoading = false
    @Published private(set) var settingsError: String?
    @Published private(set) var busy = false
    /// 保存成功、清除完成或失败原因（弹出提示）
    @Published var notice: String?

    weak var navigator: NativeProfileNavigator?
    private let session: NativeProfileSession

    init(session: NativeProfileSession) {
        self.session = session
    }

    func text(_ key: String, _ fallback: String) -> String {
        NativeProfileSession.text(labels, key, fallback)
    }

    func loadIfNeeded() {
        guard !loaded, !loading else { return }
        load()
    }

    func load() {
        loading = true
        loadError = nil
        session.request("loadCommunity") { [weak self] ok, message, payload in
            guard let self else { return }
            self.loading = false
            guard ok, let community = payload["community"] as? JSObject else {
                self.loadError = message.isEmpty ? self.text("loadFailed", "同好加载失败，请稍后重试") : message
                return
            }
            self.apply(community)
            self.loaded = true
        }
    }

    func apply(_ object: JSObject) {
        if let labels = object["labels"] as? JSObject {
            self.labels.merge(NativeProfileSession.strings(labels)) { _, new in new }
        }
        if let me = object["me"] as? JSObject {
            meAvatar = NativeProfileImage.httpsURL(me["avatarURL"] as? String ?? "")
        }
        if let neighbors = object["neighbors"] as? JSObject {
            if (neighbors["status"] as? String) == "error" {
                let message = neighbors["error"] as? String ?? ""
                loadError = message.isEmpty ? text("loadFailed", "同好加载失败，请稍后重试") : message
                people = []
                empty = nil
            } else {
                loadError = nil
                people = Self.people(neighbors["people"] as? JSArray, limit: 20)
                let ringValues = (neighbors["rings"] as? JSArray ?? []).compactMap { ($0 as? NSNumber).map { CGFloat($0.doubleValue) } }
                    .filter { $0 > 0 && $0 <= 1 }
                if !ringValues.isEmpty { rings = Array(ringValues.prefix(4)) }
                empty = Self.emptyState(neighbors["empty"] as? JSObject)
            }
        }
        if let settings = object["settings"] as? JSObject {
            discovery = (settings["discovery"] as? Bool) ?? discovery
            feedback = (settings["feedback"] as? Bool) ?? feedback
            research = feedback && ((settings["research"] as? Bool) ?? research)
            tags = settings["tags"] as? String ?? tags
            settingsHint = settings["hint"] as? String ?? settingsHint
            retention = settings["retention"] as? String ?? retention
            researchChoice = false
            settingsLoaded = true
            settingsError = nil
        }
        if let notice = object["notice"] as? String, !notice.isEmpty {
            self.notice = notice
        }
    }

    /// 同好、搜索结果、已关注三处的行（网页 buildCommunityPeople / buildPersonRow；后两处没有星图坐标）
    static func people(_ array: JSArray?, limit: Int) -> [Person] {
        (array ?? []).prefix(limit).compactMap { raw -> Person? in
            guard let item = raw as? JSObject,
                  let id = item["id"] as? String, !id.isEmpty else { return nil }
            let name = item["name"] as? String ?? ""
            let clamp = { (value: Any?) -> CGFloat in
                CGFloat(max(-1, min(1, (value as? NSNumber)?.doubleValue ?? 0)))
            }
            return Person(id: id, name: name,
                          avatarURL: NativeProfileImage.httpsURL(item["avatarURL"] as? String ?? ""),
                          meta: item["meta"] as? String ?? "",
                          x: clamp(item["x"]), y: clamp(item["y"]),
                          accessible: item["accessible"] as? String ?? name)
        }
    }

    static func emptyState(_ state: JSObject?) -> EmptyState? {
        guard let state else { return nil }
        return EmptyState(title: state["title"] as? String ?? "",
                          hint: state["hint"] as? String ?? "",
                          opensSettings: (state["action"] as? String) == "settings",
                          actionLabel: state["actionLabel"] as? String ?? "")
    }

    func loadFollowing() {
        guard !followingLoading else { return }
        followingLoading = true
        session.request("loadFollowing") { [weak self] ok, message, payload in
            guard let self else { return }
            self.followingLoading = false
            let following = (payload["community"] as? JSObject)?["following"] as? JSObject
            guard ok, let following, (following["status"] as? String) != "error" else {
                let reason = following?["error"] as? String ?? message
                self.followingError = reason.isEmpty ? self.text("followingFailed", "已关注列表加载失败，请稍后重试") : reason
                return
            }
            self.followingPeople = Self.people(following["people"] as? JSArray, limit: 200)
            self.followingEmpty = Self.emptyState(following["empty"] as? JSObject)
            self.followingError = nil
            self.followingLoaded = true
        }
    }

    /// 关键词为空时清空结果、不发请求；够不够长由网页判断（地区至少 2 个字）
    func scheduleSearch(immediate: Bool) {
        searchTask?.cancel()
        searchSequence += 1
        let sequence = searchSequence
        let query = searchText
        let scope = searchScope.rawValue
        guard !query.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty else {
            searchStatus = "idle"
            searchResults = []
            searchNote = ""
            return
        }
        searchStatus = "loading"
        searchTask = Task { @MainActor [weak self] in
            if !immediate { try? await Task.sleep(for: .milliseconds(400)) }
            guard !Task.isCancelled, let self, sequence == self.searchSequence else { return }
            self.session.request("searchUsers", values: ["scope": scope, "query": String(query.prefix(64))]) { [weak self] ok, message, payload in
                guard let self, sequence == self.searchSequence else { return }
                let search = (payload["community"] as? JSObject)?["search"] as? JSObject
                guard ok, let search else {
                    self.searchStatus = "error"
                    self.searchResults = []
                    self.searchNote = message.isEmpty ? self.text("searchFailed", "搜索失败，请稍后重试") : message
                    return
                }
                self.searchStatus = search["status"] as? String ?? "ready"
                self.searchResults = Self.people(search["people"] as? JSArray, limit: 20)
                self.searchNote = search["note"] as? String ?? ""
            }
        }
    }

    /// 从推入的住民主页返回：已关注重新读，搜索结果重新搜（关注状态可能变了）
    func refreshAfterReturn() {
        if tab == .following && followingLoaded { loadFollowing() }
        if viewMode == .search && !searchText.isEmpty { scheduleSearch(immediate: true) }
    }

    func loadSettingsIfNeeded() {
        guard !settingsLoaded, !settingsLoading else { return }
        loadSettings()
    }

    func loadSettings() {
        settingsLoading = true
        settingsError = nil
        session.request("loadCommunitySettings") { [weak self] ok, message, payload in
            guard let self else { return }
            self.settingsLoading = false
            guard ok, let community = payload["community"] as? JSObject else {
                self.settingsError = message.isEmpty ? self.text("settingsFailed", "发现设置加载失败，请稍后重试") : message
                return
            }
            self.apply(community)
        }
    }

    func saveSettings() {
        guard !busy else { return }
        busy = true
        let values: [String: Any] = [
            "discovery": discovery,
            "feedback": feedback,
            "research": feedback && research,
            "tags": String(tags.prefix(500)),
            "researchChoice": researchChoice
        ]
        session.request("saveCommunitySettings", values: values) { [weak self] ok, message, payload in
            self?.finishWrite(ok: ok, message: message, payload: payload)
        }
    }

    func clearInteractions() {
        guard !busy else { return }
        busy = true
        session.request("clearInteractions") { [weak self] ok, message, payload in
            self?.finishWrite(ok: ok, message: message, payload: payload)
        }
    }

    private func finishWrite(ok: Bool, message: String, payload: JSObject) {
        busy = false
        guard ok, let community = payload["community"] as? JSObject else {
            notice = message.isEmpty ? text("saveFailed", "保存失败，请稍后重试") : message
            return
        }
        apply(community)
    }

    func showSettings() {
        withAnimation(.snappy) { tab = .settings }
    }

    func openProfile(_ id: String) {
        navigator?.open(.profile(id))
    }
}

// MARK: - 小伙伴状态

/// 小伙伴的一天：网页（companion/roomNativeModel.js）算好分段和每行文字，原生只照着画。
struct NativeRoomRow: Identifiable {
    let id: Int
    let kind: String        // segment | group | event
    let title: String
    let time: String
    let duration: String
    let text: String
    let sub: String
    let star: Bool
    let grouped: Bool
    let avatars: [NativeRoomAvatar]
    /// 一次外出、拼桌的组标题：店的编号（点了回地图开这家店），没有为空
    let placeId: String
}

struct NativeRoomAvatar {
    let userId: String
    let name: String
    let image: String       // 安装包里的图片路径或 https 地址
}

/// 熟悉的小伙伴、口味像你的小伙伴里的一只
struct NativeRoomPerson: Identifiable {
    let userId: String
    let name: String
    let caption: String
    let image: String
    var id: String { userId }

    static func parseList(_ raw: Any?) -> [NativeRoomPerson] {
        (raw as? JSArray ?? []).prefix(5).compactMap { item in
            guard let object = item as? JSObject, let userId = object["userId"] as? String, !userId.isEmpty else { return nil }
            return NativeRoomPerson(userId: userId, name: object["name"] as? String ?? "",
                                    caption: object["caption"] as? String ?? "", image: object["image"] as? String ?? "")
        }
    }
}

struct NativeRoomFilter: Identifiable {
    let id: String
    let label: String
}

struct NativeRoomSnapshot {
    var available = false
    var loaded = false
    var named = false
    var error = ""
    var cardTitle = ""
    var cardBody = ""
    var cardAction = ""
    var name = ""
    var now = ""
    var paused = ""
    var date = ""
    var dayLabel = ""
    var prev = ""
    var next = ""
    var filter = "all"
    var filters: [NativeRoomFilter] = []
    var rows: [NativeRoomRow] = []
    var empty = ""
    var upcoming = ""
    /// 名字或口头禅没通过检查时名字下方的提示（点了进编辑）
    var notice = ""
    var friends: [NativeRoomPerson] = []
    var neighbors: [NativeRoomPerson] = []
    var labels: [String: String] = [:]

    static func parse(_ object: JSObject) -> NativeRoomSnapshot {
        var room = NativeRoomSnapshot()
        let string = { (key: String) in object[key] as? String ?? "" }
        room.available = (object["available"] as? Bool) ?? false
        room.loaded = (object["loaded"] as? Bool) ?? false
        room.named = (object["named"] as? Bool) ?? false
        room.error = string("error")
        if let card = object["card"] as? JSObject {
            room.cardTitle = card["title"] as? String ?? ""
            room.cardBody = card["body"] as? String ?? ""
            room.cardAction = card["action"] as? String ?? ""
        }
        room.name = string("name")
        room.now = string("now")
        room.paused = string("paused")
        room.date = string("date")
        room.dayLabel = string("dayLabel")
        room.prev = string("prev")
        room.next = string("next")
        room.filter = object["filter"] as? String ?? "all"
        room.empty = string("empty")
        room.upcoming = string("upcoming")
        room.notice = string("notice")
        room.friends = NativeRoomPerson.parseList(object["friends"])
        room.neighbors = NativeRoomPerson.parseList(object["neighbors"])
        if let labels = object["labels"] as? JSObject {
            room.labels = NativeProfileSession.strings(labels)
            room.filters = (labels["filters"] as? JSArray ?? []).compactMap { raw in
                guard let item = raw as? JSObject, let id = item["id"] as? String else { return nil }
                return NativeRoomFilter(id: id, label: item["label"] as? String ?? id)
            }
        }
        room.rows = (object["rows"] as? JSArray ?? []).prefix(400).enumerated().compactMap { index, raw in
            guard let item = raw as? JSObject, let kind = item["kind"] as? String else { return nil }
            return NativeRoomRow(
                id: index, kind: kind, title: item["title"] as? String ?? "",
                time: item["time"] as? String ?? "", duration: item["duration"] as? String ?? "",
                text: item["text"] as? String ?? "", sub: item["sub"] as? String ?? "",
                star: (item["star"] as? Bool) ?? false, grouped: (item["grouped"] as? Bool) ?? false,
                avatars: (item["avatars"] as? JSArray ?? []).prefix(2).compactMap { raw in
                    guard let avatar = raw as? JSObject else { return nil }
                    return NativeRoomAvatar(userId: avatar["userId"] as? String ?? "", name: avatar["name"] as? String ?? "",
                                            image: avatar["image"] as? String ?? "")
                },
                placeId: item["placeId"] as? String ?? ""
            )
        }
        return room
    }
}

final class NativeCompanionModel: ObservableObject {
    struct Role: Identifiable, Equatable {
        let id: String
        let name: String
    }

    @Published private(set) var loaded = false
    @Published private(set) var loading = false
    @Published private(set) var loadError: String?
    @Published private(set) var enabled = true
    @Published private(set) var roles: [Role] = []
    @Published private(set) var activeId = ""
    @Published private(set) var name = ""
    @Published private(set) var satiety = ""
    @Published private(set) var hint = ""
    /// 静态预览：内置角色是安装包里的网页资源，额外角色是资源包里的图（https 地址）；都没有时用图标
    @Published private(set) var preview: UIImage?
    @Published private(set) var previewURL: URL?
    @Published private(set) var busy = false
    /// 饱食度上涨一次加一：页面上冒一颗爱心
    @Published private(set) var fedPulse = 0
    @Published var alertMessage: String?
    @Published private(set) var labels: [String: String] = [:]
    @Published private(set) var room = NativeRoomSnapshot()

    private var satietyCount = 0
    private var previewPath = ""
    /// 起名 / 编辑表单开着（网页）：连点不重复发
    private var editing = false
    private let session: NativeProfileSession
    weak var navigator: NativeProfileNavigator?

    init(session: NativeProfileSession) {
        self.session = session
    }

    /// 小伙伴页只在自己的主页里出现：主人就是根页住民
    var selfId: String { navigator?.rootUserId ?? "" }

    func openRoom(_ id: String) {
        guard !id.isEmpty, id != selfId else { return }
        navigator?.open(.room(id))
    }

    func openPlace(_ id: String) {
        session.close("openPlace", ["placeId": id])
    }

    func text(_ key: String, _ fallback: String) -> String {
        NativeProfileSession.text(labels, key, fallback)
    }

    /// 每次进入都读一次最新状态（切换角色、投喂可能发生在别处）
    func load() {
        guard !loading else { return }
        loading = true
        if !loaded { loadError = nil }
        session.request("loadCompanion") { [weak self] ok, message, payload in
            guard let self else { return }
            self.loading = false
            if ok, let companion = payload["companion"] as? JSObject {
                self.apply(companion)
            } else if !self.loaded {
                self.loadError = message.isEmpty ? self.text("loadFailed", "小伙伴加载失败，请稍后重试") : message
            }
        }
    }

    func apply(_ object: JSObject) {
        if let labels = object["labels"] as? JSObject {
            self.labels.merge(NativeProfileSession.strings(labels)) { _, new in new }
        }
        enabled = (object["enabled"] as? Bool) ?? enabled
        roles = (object["roles"] as? JSArray ?? []).compactMap { raw -> Role? in
            guard let item = raw as? JSObject, let id = item["id"] as? String, !id.isEmpty else { return nil }
            return Role(id: id, name: item["name"] as? String ?? id)
        }
        activeId = object["active"] as? String ?? activeId
        name = object["name"] as? String ?? name
        satiety = object["satiety"] as? String ?? satiety
        hint = object["hint"] as? String ?? ""
        let count = (object["satietyCount"] as? NSNumber)?.intValue ?? satietyCount
        if loaded && count > satietyCount { fedPulse += 1 }
        satietyCount = count
        let path = object["preview"] as? String ?? ""
        if path != previewPath {
            previewPath = path
            preview = NativeProfileImage.bundled(path)
            previewURL = NativeProfileImage.httpsURL(path)
        }
        if let raw = object["room"] as? JSObject {
            room = NativeRoomSnapshot.parse(raw)
        }
        loaded = true
        loadError = nil
    }

    /// 翻日期、切筛选：date 为空是今天
    func roomNavigate(date: String, filter: String) {
        guard !busy else { return }
        busy = true
        session.request("roomNavigate", values: ["date": date, "filter": filter]) { [weak self] ok, message, payload in
            guard let self else { return }
            self.busy = false
            if ok, let companion = payload["companion"] as? JSObject {
                self.apply(companion)
            } else if !message.isEmpty {
                self.alertMessage = message
            }
        }
    }

    /// 起名、编辑性格的表单只在网页：网页把表单开在主页底下，再让主页淡出（update hidden）；
    /// 表单关掉时主页淡入，这里收到最新的小伙伴，仍停在这一页
    func openNaming() {
        edit("name")
    }

    func openEditor() {
        edit("edit")
    }

    private func edit(_ mode: String) {
        guard !editing else { return }
        editing = true
        // 表单可能开很久：只在网页回传或会话结束时收尾
        session.request("editCompanion", values: ["mode": mode], timeout: 6 * 3600) { [weak self] ok, message, payload in
            guard let self else { return }
            self.editing = false
            if ok, let companion = payload["companion"] as? JSObject {
                self.apply(companion)
            } else if !message.isEmpty {
                self.alertMessage = message
            }
        }
    }

    func setEnabled(_ value: Bool) {
        guard !busy, value != enabled else { return }
        busy = true
        let previous = enabled
        enabled = value
        session.request("setCompanionEnabled", values: ["enabled": value]) { [weak self] ok, message, payload in
            guard let self else { return }
            self.busy = false
            if ok, let companion = payload["companion"] as? JSObject {
                self.apply(companion)
            } else {
                self.enabled = previous
                self.alertMessage = message.isEmpty ? self.text("saveFailed", "保存失败，请稍后重试") : message
            }
        }
    }

    func choose(_ id: String) {
        guard !busy, id != activeId else { return }
        busy = true
        session.request("chooseCompanion", values: ["id": id]) { [weak self] ok, message, payload in
            guard let self else { return }
            self.busy = false
            if ok, let companion = payload["companion"] as? JSObject {
                self.apply(companion)
            } else {
                self.alertMessage = message.isEmpty ? self.text("switchFailed", "切换角色失败，请重试") : message
            }
        }
    }
}

// MARK: - 别人的小伙伴

/// 别人的小伙伴（只读）：网页（companion/roomNativeModel.js 的 buildOtherRoomNativeModel）算好的快照
struct NativeOtherRoomSnapshot {
    var loaded = false
    var missing = ""
    var error = ""
    var name = ""
    var avatar = ""
    var ownerLine = ""
    var ownerName = ""
    var bond = ""
    var tags: [String] = []
    var quirks: [String] = []
    var paused = ""
    /// 查看者自己：时间线里点自己的头像没有反应
    var viewerId = ""
    /// 时间线部分和自己的小伙伴页同一套字段
    var room = NativeRoomSnapshot()

    static func parse(_ object: JSObject) -> NativeOtherRoomSnapshot {
        var value = NativeOtherRoomSnapshot()
        let string = { (key: String) in object[key] as? String ?? "" }
        value.loaded = (object["loaded"] as? Bool) ?? false
        value.missing = string("missing")
        value.error = string("error")
        value.name = string("name")
        value.avatar = string("avatar")
        value.ownerLine = string("ownerLine")
        value.ownerName = string("ownerName")
        value.bond = string("bond")
        value.tags = (object["tags"] as? JSArray ?? []).prefix(10).compactMap { $0 as? String }
        value.quirks = (object["quirks"] as? JSArray ?? []).prefix(6).compactMap { $0 as? String }
        value.paused = string("paused")
        value.viewerId = string("viewerId")
        value.room = NativeRoomSnapshot.parse(object)
        return value
    }
}

final class NativeOtherRoomModel: ObservableObject {
    let userId: String
    weak var navigator: NativeProfileNavigator?
    @Published private(set) var state = NativeOtherRoomSnapshot()
    @Published private(set) var busy = false
    @Published var alertMessage: String?
    @Published var confirmBlock = false

    private let session: NativeProfileSession
    private var requested = false

    init(session: NativeProfileSession, userId: String) {
        self.session = session
        self.userId = userId
    }

    func text(_ key: String, _ fallback: String) -> String {
        NativeProfileSession.text(state.room.labels, key, fallback)
    }

    var ready: Bool { state.loaded && state.missing.isEmpty && state.error.isEmpty }

    func loadIfNeeded() {
        guard !requested else { return }
        requested = true
        load(date: "", filter: "all")
    }

    /// date 为空是今天
    func load(date: String, filter: String) {
        guard !busy else { return }
        busy = true
        session.request("loadRoom", values: ["userId": userId, "date": date, "filter": filter]) { [weak self] ok, message, payload in
            guard let self else { return }
            self.busy = false
            if ok, let room = payload["room"] as? JSObject {
                self.state = NativeOtherRoomSnapshot.parse(room)
            } else if !self.state.loaded {
                var failed = NativeOtherRoomSnapshot()
                failed.loaded = true
                failed.error = message.isEmpty ? self.text("loadFailed", "小伙伴的时间线加载失败，请稍后重试") : message
                self.state = failed
            } else if !message.isEmpty {
                self.alertMessage = message
            }
        }
    }

    func retry() {
        state = NativeOtherRoomSnapshot()
        load(date: "", filter: "all")
    }

    func openRoom(_ id: String) {
        guard !id.isEmpty, id != userId, id != state.viewerId else { return }
        navigator?.open(.room(id))
    }

    func openOwner() {
        navigator?.openProfile(userId)
    }

    func openPlace(_ id: String) {
        session.close("openPlace", ["placeId": id])
    }

    /// 举报：网页打开预填好的举报表；举报表显示在地图页上，所以先收起主页
    func report() {
        guard !busy else { return }
        session.request("reportUser", values: ["userId": userId, "name": state.ownerName]) { [weak self] ok, _, _ in
            if ok { self?.session.close("back") }
        }
    }

    /// 屏蔽这位住民：只屏蔽、不打开举报，成功后退出这一页
    func block() {
        guard !busy else { return }
        busy = true
        session.request("setBlocked", values: ["blocked": true, "userId": userId, "report": false]) { [weak self] ok, message, _ in
            guard let self else { return }
            self.busy = false
            if ok {
                self.navigator?.pop()
            } else {
                self.alertMessage = message.isEmpty ? self.text("blockFailed", "屏蔽失败，请稍后重试") : message
            }
        }
    }
}

/// 小伙伴的圆头像：https 地址或安装包里的图（内置角色饭桶）
private struct NativeRoomAvatarImage: View {
    let path: String
    var size: CGFloat = 26

    var body: some View {
        Group {
            if let url = NativeProfileImage.httpsURL(path) {
                AsyncImage(url: url) { image in
                    image.resizable().scaledToFill()
                } placeholder: {
                    Color.clear
                }
            } else if let image = NativeProfileImage.bundled(path) {
                Image(uiImage: image).resizable().scaledToFill()
            } else {
                Image(systemName: "person.crop.circle.fill").resizable().scaledToFit()
            }
        }
        .frame(width: size, height: size)
        .clipShape(Circle())
        .accessibilityHidden(true)
    }
}

/// 时间线（自己的、别人的小伙伴页共用）：日期、筛选和分段后的行，网页已经算好每一行的文字
private struct NativeRoomTimeline: View {
    let state: NativeRoomSnapshot
    let busy: Bool
    let tint: Color
    /// 点了没有反应的头像：这只小伙伴自己、查看者自己
    let inertIds: Set<String>
    let onNavigate: (_ date: String, _ filter: String) -> Void
    let onOpenPerson: (String) -> Void
    let onOpenPlace: (String) -> Void

    var body: some View {
        NativePageCard(padding: 14) {
            VStack(alignment: .leading, spacing: 10) {
                HStack {
                    Button {
                        onNavigate(state.prev, state.filter)
                    } label: {
                        Image(systemName: "chevron.left")
                    }
                    .disabled(state.prev.isEmpty || busy)
                    .accessibilityLabel(Text(state.labels["prevDay"] ?? "前一天"))
                    Spacer()
                    Text(state.dayLabel)
                        .font(.headline)
                    Spacer()
                    Button {
                        onNavigate(state.next, state.filter)
                    } label: {
                        Image(systemName: "chevron.right")
                    }
                    .disabled(state.next.isEmpty || busy)
                    .accessibilityLabel(Text(state.labels["nextDay"] ?? "后一天"))
                }
                if !state.filters.isEmpty {
                    Picker("", selection: Binding(get: { state.filter }, set: { onNavigate(state.date, $0) })) {
                        ForEach(state.filters) { item in
                            Text(item.label).tag(item.id)
                        }
                    }
                    .pickerStyle(.segmented)
                    .disabled(busy)
                }
                if !state.empty.isEmpty {
                    Text(state.empty)
                        .font(.footnote)
                        .foregroundStyle(.secondary)
                        .frame(maxWidth: .infinity)
                        .padding(.vertical, 16)
                }
                ForEach(state.rows) { row in
                    rowView(row)
                }
                if !state.upcoming.isEmpty {
                    Text(state.upcoming)
                        .font(.footnote)
                        .foregroundStyle(.secondary)
                        .frame(maxWidth: .infinity)
                }
            }
        }
    }

    @ViewBuilder
    private func rowView(_ row: NativeRoomRow) -> some View {
        switch row.kind {
        case "segment":
            Text(row.title)
                .font(.footnote.weight(.semibold))
                .foregroundStyle(.secondary)
                .padding(.top, 4)
                .accessibilityAddTraits(.isHeader)
        case "group":
            if row.placeId.isEmpty {
                Text(row.title)
                    .font(.footnote)
                    .foregroundStyle(.secondary)
                    .padding(.leading, 10)
            } else {
                Button {
                    onOpenPlace(row.placeId)
                } label: {
                    Text(row.title)
                        .font(.footnote)
                        .foregroundStyle(tint.fmReadableText)
                        .multilineTextAlignment(.leading)
                        .padding(.leading, 10)
                        .frame(minHeight: 32, alignment: .leading)
                        .contentShape(Rectangle())
                }
                .buttonStyle(.plain)
            }
        default:
            HStack(alignment: .top, spacing: 8) {
                VStack(alignment: .leading, spacing: 2) {
                    Text(row.time)
                        .font(.footnote.monospacedDigit())
                    if !row.duration.isEmpty {
                        Text(row.duration)
                            .font(.caption2)
                            .foregroundStyle(.tertiary)
                    }
                }
                .frame(width: 52, alignment: .leading)
                HStack(spacing: 2) {
                    ForEach(Array(row.avatars.enumerated()), id: \.offset) { _, avatar in
                        if avatar.userId.isEmpty || inertIds.contains(avatar.userId) {
                            NativeRoomAvatarImage(path: avatar.image)
                        } else {
                            Button {
                                onOpenPerson(avatar.userId)
                            } label: {
                                NativeRoomAvatarImage(path: avatar.image)
                                    .frame(width: 44, height: 44)
                                    .contentShape(Rectangle())
                            }
                            .buttonStyle(.plain)
                            .frame(width: 26, height: 26)
                            .accessibilityLabel(Text(avatar.name))
                        }
                    }
                }
                VStack(alignment: .leading, spacing: 2) {
                    Text(row.star ? row.text + " ★" : row.text)
                        .font(.subheadline)
                        .fixedSize(horizontal: false, vertical: true)
                    if !row.sub.isEmpty {
                        Text(row.sub)
                            .font(.footnote)
                            .foregroundStyle(.secondary)
                            .fixedSize(horizontal: false, vertical: true)
                    }
                }
                Spacer(minLength: 0)
            }
            .padding(.leading, row.grouped ? 10 : 0)
            .overlay(alignment: .leading) {
                if row.grouped {
                    Rectangle()
                        .fill(tint.opacity(0.45))
                        .frame(width: 2)
                }
            }
        }
    }
}

/// 熟悉的小伙伴、口味像你的小伙伴：头像、名字、一行小字；点了推入对方的小伙伴页。没有人时不显示
private struct NativeRoomPeople: View {
    let title: String
    let people: [NativeRoomPerson]
    let onOpen: (String) -> Void

    var body: some View {
        if !people.isEmpty {
            NativePageCard(padding: 14) {
                VStack(alignment: .leading, spacing: 4) {
                    Text(title)
                        .font(.caption.weight(.semibold))
                        .foregroundStyle(.secondary)
                        .accessibilityAddTraits(.isHeader)
                    ForEach(people) { person in
                        Button {
                            onOpen(person.userId)
                        } label: {
                            HStack(spacing: 10) {
                                NativeRoomAvatarImage(path: person.image, size: 36)
                                VStack(alignment: .leading, spacing: 2) {
                                    Text(person.name)
                                        .font(.subheadline.weight(.medium))
                                        .foregroundStyle(Color.primary)
                                    if !person.caption.isEmpty {
                                        Text(person.caption)
                                            .font(.caption)
                                            .foregroundStyle(.secondary)
                                    }
                                }
                                Spacer(minLength: 8)
                                Image(systemName: "chevron.right")
                                    .font(.caption.weight(.semibold))
                                    .foregroundStyle(.tertiary)
                            }
                            .frame(minHeight: 44)
                            .contentShape(Rectangle())
                        }
                        .buttonStyle(.plain)
                    }
                }
            }
        }
    }
}

/// 别人的小伙伴页（只读）：大头照、名字、主人、熟悉程度、性格和小习惯、时间线；右上角举报、屏蔽
private struct NativeOtherRoomView: View {
    @ObservedObject var model: NativeOtherRoomModel
    @ObservedObject var session: NativeProfileSession

    var body: some View {
        ScrollView {
            VStack(spacing: 14) {
                let state = model.state
                if !state.loaded {
                    ProgressView()
                        .controlSize(.large)
                        .frame(maxWidth: .infinity, minHeight: 240)
                } else if !state.missing.isEmpty {
                    Text(state.missing)
                        .font(.subheadline)
                        .foregroundStyle(.secondary)
                        .frame(maxWidth: .infinity, minHeight: 200)
                } else if !state.error.isEmpty {
                    NativePageCard(padding: 16) {
                        VStack(spacing: 10) {
                            Text(state.error)
                                .font(.footnote)
                                .foregroundStyle(.secondary)
                                .multilineTextAlignment(.center)
                            Button(model.text("retry", "重试")) { model.retry() }
                                .buttonStyle(.bordered)
                        }
                        .frame(maxWidth: .infinity)
                    }
                } else {
                    header(state)
                    if state.paused.isEmpty {
                        NativeRoomTimeline(state: state.room, busy: model.busy, tint: session.tint,
                                           inertIds: [model.userId, state.viewerId],
                                           onNavigate: { date, filter in model.load(date: date, filter: filter) },
                                           onOpenPerson: { model.openRoom($0) },
                                           onOpenPlace: { model.openPlace($0) })
                    } else {
                        Text(state.paused)
                            .font(.footnote)
                            .foregroundStyle(.secondary)
                            .frame(maxWidth: .infinity, minHeight: 120)
                    }
                }
            }
            .padding(.horizontal, 16)
            .padding(.top, 8)
            .padding(.bottom, 32)
            .nativePageColumn()
        }
        .nativePageBackground()
        .navigationTitle(model.text("title", "小伙伴"))
        .navigationBarTitleDisplayMode(.inline)
        .toolbar {
            ToolbarItem(placement: .topBarTrailing) {
                Menu {
                    Button(model.text("report", "举报")) { model.report() }
                    Button(model.text("block", "屏蔽这位住民"), role: .destructive) { model.confirmBlock = true }
                } label: {
                    Image(systemName: "ellipsis.circle")
                }
                .accessibilityLabel(Text(model.text("menu", "更多")))
                .disabled(!model.ready || model.busy)
            }
        }
        .onAppear { model.loadIfNeeded() }
        .alert(model.text("block", "屏蔽这位住民"), isPresented: $model.confirmBlock) {
            Button(model.text("blockAction", "屏蔽"), role: .destructive) { model.block() }
            Button(model.text("cancel", "取消"), role: .cancel) {}
        } message: {
            Text(model.text("blockConfirm", "屏蔽后你们互相看不到对方的地点、日记和小伙伴，小伙伴也不再碰面，已有的拼桌会变成一个人吃饭。"))
        }
        .alert(model.alertMessage ?? "", isPresented: Binding(get: { model.alertMessage != nil }, set: { if !$0 { model.alertMessage = nil } })) {
            Button(model.text("ok", "好"), role: .cancel) {}
        }
    }

    private func header(_ state: NativeOtherRoomSnapshot) -> some View {
        NativePageCard(padding: 16) {
            VStack(spacing: 8) {
                NativeRoomAvatarImage(path: state.avatar, size: 96)
                Text(state.name)
                    .font(.title3.weight(.semibold))
                    .multilineTextAlignment(.center)
                if !state.ownerLine.isEmpty {
                    Button {
                        model.openOwner()
                    } label: {
                        Text(state.ownerLine)
                            .font(.footnote)
                            .foregroundStyle(session.tint.fmReadableText)
                            .frame(minHeight: 32)
                            .contentShape(Rectangle())
                    }
                    .buttonStyle(.plain)
                }
                if !state.bond.isEmpty {
                    Text(state.bond)
                        .font(.footnote)
                        .foregroundStyle(.secondary)
                }
                if !state.tags.isEmpty || !state.quirks.isEmpty {
                    NativeFlowLayout(spacing: 6, lineSpacing: 6) {
                        ForEach(Array((state.tags + state.quirks).enumerated()), id: \.offset) { _, item in
                            Text(item)
                                .font(.caption)
                                .nativeChip(selected: false)
                        }
                    }
                }
                if !state.room.now.isEmpty {
                    Text(state.room.now)
                        .font(.subheadline)
                        .foregroundStyle(session.tint)
                        .multilineTextAlignment(.center)
                }
            }
            .frame(maxWidth: .infinity)
        }
    }
}

/// 图片地址：网络图片只接受 https；内置角色预览从安装包的网页资源（public/）读取
enum NativeProfileImage {
    static func httpsURL(_ value: String) -> URL? {
        URL(string: value).flatMap { $0.scheme == "https" ? $0 : nil }
    }

    static func bundled(_ path: String) -> UIImage? {
        guard !path.isEmpty, !path.contains(".."), !path.hasPrefix("/"),
              path.range(of: "^[A-Za-z0-9_./-]+$", options: .regularExpression) != nil else { return nil }
        let url = Bundle.main.bundleURL.appendingPathComponent("public").appendingPathComponent(path)
        return UIImage(contentsOfFile: url.path)
    }
}

// MARK: - 页面

/// 主页和它的二级页共用一个 NavigationStack：推入时主页留在下面，系统侧滑返回时露出主页。
private struct NativeProfileRootView: View {
    @ObservedObject var navigator: NativeProfileNavigator
    @ObservedObject var session: NativeProfileSession

    var body: some View {
        NavigationStack(path: $navigator.path) {
            NativeProfilePage(model: navigator.root, session: session)
                .navigationDestination(for: NativeProfileRoute.self) { route in
                    destination(route)
                }
        }
        .preferredColorScheme(session.dark ? .dark : .light)
        .nativeThemeColors(primary: session.tint, secondary: session.secondary)
    }

    @ViewBuilder
    private func destination(_ route: NativeProfileRoute) -> some View {
        switch route {
        case .community:
            NativeCommunityView(model: navigator.community, session: session)
        case .companion:
            NativeCompanionView(model: navigator.companion, session: session)
        case .profile(let userId):
            NativeProfilePage(model: navigator.profile(userId), session: session)
        case .room(let userId):
            NativeOtherRoomView(model: navigator.room(userId), session: session)
        }
    }
}

private struct NativeProfilePage: View {
    @ObservedObject var model: NativeProfileModel
    @ObservedObject var session: NativeProfileSession

    var body: some View {
        NativeAdaptivePage { wide in
            profile(split: wide && !model.view.blocked && !model.view.sections.isEmpty)
        }
        .scrollDismissesKeyboard(.interactively)
        .nativePageBackground()
        .navigationTitle(model.text("title", "住民主页"))
        .navigationBarTitleDisplayMode(.inline)
        .toolbar {
            // 根页没有上一页：左上返回关闭整个主页。推入的住民主页用系统返回（可侧滑），回到同好
            if model.isRoot {
                ToolbarItem(placement: .navigationBarLeading) {
                    Button {
                        model.requestClose()
                    } label: {
                        Image(systemName: "chevron.backward")
                            .font(.headline)
                    }
                    .modifier(NativeRootBackStyle(primaryText: session.tint.fmReadableText))
                    .accessibilityLabel(Text(model.text("back", "返回")))
                }
            }
        }
        .onAppear { model.loadIfNeeded() }
        .sheet(isPresented: Binding(get: { model.editingHiddenWidgets != nil }, set: { if !$0 { model.editingHiddenWidgets = nil } })) {
            widgetEditor
                .presentationDetents([.medium, .large])
        }
        .alert(model.alertMessage ?? "", isPresented: Binding(get: { model.alertMessage != nil }, set: { if !$0 { model.alertMessage = nil } })) {
            Button(model.text("ok", "好"), role: .cancel) {}
        }
        .alert(model.text("blockAndReport", "屏蔽并举报"), isPresented: $model.confirmBlock) {
            Button(model.text("blockAndReport", "屏蔽并举报"), role: .destructive) { model.setBlocked(true) }
            Button(model.text("cancel", "取消"), role: .cancel) {}
        } message: {
            Text(model.text("blockConfirm", "屏蔽后，TA 创建的地点、公开日记和同好名片都不会再显示给你，可以随时解除。"))
        }
    }

    private func profile(split: Bool) -> some View {
        ScrollView {
            VStack(spacing: 14) {
                if model.loading {
                    ProgressView()
                        .controlSize(.large)
                        .frame(maxWidth: .infinity, minHeight: 240)
                        .accessibilityLabel(Text(model.text("loading", "加载中")))
                } else if let error = model.loadError {
                    NativePageCard(padding: 16) {
                        VStack(spacing: 12) {
                            Text(error)
                                .font(.footnote)
                                .foregroundStyle(.secondary)
                                .multilineTextAlignment(.center)
                            Button(model.text("retry", "重试")) { model.reload() }
                                .buttonStyle(.bordered)
                        }
                        .frame(maxWidth: .infinity)
                    }
                } else {
                    if split {
                        HStack(alignment: .top, spacing: FM.Space.s5) {
                            VStack(spacing: 14) {
                                headerCard
                                radarCard
                                axisEditor
                                if model.view.canUseAccountActions { accountActions }
                            }
                            VStack(spacing: 14) { widgets }
                        }
                    } else {
                        loadedContent
                    }
                }
            }
            .padding(.horizontal, 16)
            .padding(.top, 8)
            .padding(.bottom, 32)
            .nativePageColumn(maxWidth: split ? 1080 : 760)
        }
    }

    @ViewBuilder
    private var loadedContent: some View {
        headerCard
        if model.view.blocked {
            NativePageCard(padding: 16) {
                Text(model.text("blockedNote", "你已屏蔽这位住民，TA 的地点和收藏不会显示给你。"))
                    .font(.footnote)
                    .foregroundStyle(.secondary)
            }
        } else {
            radarCard
            axisEditor
            widgets
            if model.view.canUseAccountActions {
                accountActions
            }
        }
    }

    private var headerCard: some View {
        NativePageCard(padding: 16) {
            VStack(alignment: .leading, spacing: 12) {
                ViewThatFits(in: .horizontal) {
                    HStack(spacing: 14) {
                        // 以姓名和城市的完整宽度判断能否同行，窄分屏下让操作另起一行。
                        headerIdentity.fixedSize(horizontal: true, vertical: false)
                        Spacer(minLength: 0)
                        headerActions
                    }
                    VStack(alignment: .leading, spacing: FM.Space.s2) {
                        headerIdentity
                        headerActions.frame(maxWidth: .infinity, alignment: .trailing)
                    }
                }
                if model.view.canOpenRoom {
                    Button {
                        model.openRoom()
                    } label: {
                        Text(model.text("visitRoom", "去看 Ta 的小伙伴"))
                            .font(.subheadline.weight(.medium))
                            .foregroundStyle(session.tint.fmReadableText)
                            .frame(maxWidth: .infinity, minHeight: 38)
                            .nativeChip(selected: false)
                    }
                    .buttonStyle(.plain)
                }
            }
        }
    }

    private var headerIdentity: some View {
        HStack(spacing: 14) {
            AvatarImage(url: model.view.avatarURL)
                .frame(width: 64, height: 64)
                .clipShape(Circle())
            VStack(alignment: .leading, spacing: 5) {
                Text(model.view.name)
                    .font(.title3.weight(.semibold))
                    .lineLimit(1)
                    .minimumScaleFactor(0.85)
                HStack(spacing: 4) {
                    Image(systemName: "location.fill")
                        .font(.caption2)
                        .foregroundStyle(.secondary)
                    Text(model.view.city)
                        .font(.caption)
                        .foregroundStyle(.secondary)
                        .lineLimit(1)
                }
            }
            .layoutPriority(1)
        }
    }

    private var headerActions: some View {
        HStack(spacing: 14) {
            if model.view.canOpenCommunity {
                Button {
                    model.openCommunity()
                } label: {
                    Text(model.text("community", "同好"))
                        .font(.subheadline.weight(.medium))
                        .foregroundStyle(session.tint.fmReadableText)
                        .padding(.horizontal, 12)
                        .frame(minHeight: 44)
                        .contentShape(Rectangle())
                }
                .buttonStyle(.plain)
                .fixedSize()
            }
            Button { model.likeProfile() } label: {
                HStack(spacing: FM.Space.s1) {
                    Image(systemName: model.view.likeSymbol).font(.system(size: 24))
                    Text(String(model.view.likeCount))
                        .font(.footnote)
                        .monospacedDigit()
                        .lineLimit(1)
                        .fixedSize(horizontal: true, vertical: false)
                }
                .foregroundStyle(model.view.myLikes > 0 ? session.tint : Color.secondary)
                .frame(minWidth: 44, minHeight: 44)
                .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .disabled(model.busy || !model.view.canLike)
            .accessibilityLabel(model.text("like", "点赞"))
            .accessibilityValue(model.text("likeCount", ""))
            .accessibilityHint(model.text("likeHint", ""))
            if model.view.canBlock {
                moreMenu
            }
        }
    }

    /// 别人的主页：头栏右侧「⋯」，与网页的「更多」相同：关注 / 取消关注（屏蔽着 Ta 时没有）、屏蔽并举报 / 解除屏蔽
    private var moreMenu: some View {
        Menu {
            if model.view.canFollow {
                Button {
                    model.setFollowing(!model.view.following)
                } label: {
                    Label(model.view.following ? model.text("unfollow", "取消关注") : model.text("follow", "关注"),
                          systemImage: model.view.followSymbol)
                }
            }
            if model.view.blocked {
                Button {
                    model.setBlocked(false)
                } label: {
                    Label(model.text("unblock", "解除屏蔽"), systemImage: model.view.blockSymbol)
                }
            } else {
                Button(role: .destructive) {
                    model.confirmBlock = true
                } label: {
                    Label(model.text("blockAndReport", "屏蔽并举报"), systemImage: model.view.blockSymbol)
                }
            }
        } label: {
            Image(systemName: model.view.moreSymbol)
                .font(.system(size: 22, weight: .semibold))
                .foregroundStyle(Color.secondary)
                .frame(minWidth: 44, minHeight: 44)
                .contentShape(Rectangle())
        }
        .disabled(model.busy)
        .accessibilityLabel(model.text("more", "更多"))
    }

    private var radarCard: some View {
        NativePageCard(padding: 14) {
            VStack(alignment: .leading, spacing: 6) {
                HStack {
                    Text(model.text("tasteTitle", "餐饮偏好"))
                        .font(.caption.weight(.semibold))
                        .foregroundStyle(.secondary)
                    Spacer()
                    if model.view.canEditTaste {
                        Text(model.text("tasteHint", "点类别名选择喜好"))
                            .font(.caption2)
                            .foregroundStyle(.tertiary)
                    }
                }
                NativeTasteRadar(
                    axes: model.view.axes,
                    selected: model.selectedAxis,
                    accent: session.tint
                ) { key in
                    model.toggleAxis(key)
                }
                .frame(height: UIDevice.current.userInterfaceIdiom == .pad ? 288 : 240)
                .padding(.top, 2)
            }
        }
    }

    @ViewBuilder
    private var axisEditor: some View {
        if let axis = model.selectedAxisValue {
            NativePageCard(padding: 14) {
                VStack(alignment: .leading, spacing: 8) {
                    Text(axis.label)
                        .font(.subheadline.weight(.semibold))
                    Text(axis.description)
                        .font(.subheadline)
                    if model.view.canEditTaste {
                        Text(model.text("selfTitle", "自己填"))
                            .font(.caption2)
                            .foregroundStyle(.secondary)
                        NativeFlowLayout(spacing: 8, lineSpacing: 8) {
                            ForEach(model.view.levelOptions) { option in
                                let selected = (option.id == 0 && axis.selfLevel == nil)
                                    || (option.id != 0 && axis.selfLevel == option.id)
                                Button {
                                    let level: Int? = option.id == 0 ? nil : option.id
                                    model.setTasteLevel(axis.key, level)
                                } label: {
                                    Text(option.label)
                                        .font(.caption)
                                        .nativeChip(selected: selected, tint: session.tint)
                                }
                                .buttonStyle(.plain)
                                .disabled(model.busy)
                            }
                        }
                    }
                }
            }
        }
    }

    @ViewBuilder
    private var widgets: some View {
        ForEach(model.view.sections) { section in
            NativePageCard(padding: 14) {
                VStack(alignment: .leading, spacing: 10) {
                    HStack(spacing: 6) {
                        let hasRejectedPlaces = section.kind == "recent" && model.view.rejectedPlaceCount > 0
                        Text(section.title)
                            .font(.caption.weight(.semibold))
                            .foregroundStyle(.secondary)
                            .accessibilityAddTraits(.isHeader)
                            .accessibilityLabel(Text(hasRejectedPlaces ? model.text("rejectedPlaces", section.title) : section.title))
                        if hasRejectedPlaces {
                            Circle()
                                .fill(FM.danger)
                                .frame(width: 7, height: 7)
                                .accessibilityHidden(true)
                        }
                        Spacer(minLength: 0)
                        if section.kind == "collection", let isPublic = model.view.collectionVisibility {
                            Toggle(model.text("collectionPublic", "公开"), isOn: Binding(
                                get: { model.view.collectionVisibility ?? isPublic },
                                set: { model.setCollectionVisibility($0) }
                            ))
                            .font(.caption)
                            .tint(session.tint)
                            .fixedSize()
                            .disabled(model.busy)
                        }
                    }
                    if !section.empty.isEmpty && section.groups.isEmpty {
                        Text(section.empty)
                            .font(.footnote)
                            .foregroundStyle(.secondary)
                    }
                    ForEach(section.groups) { group in
                        if !group.title.isEmpty {
                            Text(group.title)
                                .font(.caption2.weight(.semibold))
                                .foregroundStyle(.secondary)
                                .padding(.top, 2)
                        }
                        ForEach(group.rows) { row in
                            placeRow(row)
                        }
                    }
                    if section.kind == "collection", model.view.canOpenFavorites {
                        sectionLink(model.text("viewAllFavorites", "查看全部"), action: model.openFavorites)
                    } else if section.kind == "recent", model.view.canOpenLocations {
                        sectionLink(model.text("viewAllLocations", "查看全部"), action: model.openLocations)
                    }
                }
            }
        }
        // 与 iOS 主屏幕“编辑小组件”相同的位置：所有小组件下面居中一枚胶囊按钮。
        // “我创建的地点”始终显示，只有“最喜欢”可以关闭（网页只下发可关闭的选项）
        if model.view.canEditWidgets && !model.view.widgetOptions.isEmpty {
            Button {
                model.beginEditingWidgets()
            } label: {
                Label(model.text("widgetsEdit", "调整小组件"), systemImage: "square.grid.2x2")
                    .font(.subheadline.weight(.medium))
                    .padding(.horizontal, 18)
                    .padding(.vertical, 10)
                    .nativeGlassSurface(cornerRadius: FM.Radius.full)
            }
            .buttonStyle(.plain)
            .foregroundStyle(session.tint)
            .frame(maxWidth: .infinity)
            .padding(.top, 4)
        }
    }

    private func sectionLink(_ title: String, action: @escaping () -> Void) -> some View {
        HStack {
            Spacer(minLength: 0)
            Button(action: action) {
                Text(title)
                    .font(.caption.weight(.medium))
                    .foregroundStyle(session.tint.fmReadableText)
                    .padding(.leading, 10)
                    .frame(minHeight: 44)
                    .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
        }
    }

    private var accountActions: some View {
        NativePageCard(padding: 14) {
            VStack(spacing: 0) {
                accountRow(model.text("settings", "住民与地图设置"), symbol: "gearshape", action: model.openSettings)
                Divider()
                accountRow(model.text("companion", "小伙伴"), symbol: "figure.stand", action: model.openCompanion)
                Divider()
                accountRow(model.text("logout", "暂离幻想乡"), symbol: "rectangle.portrait.and.arrow.right",
                           role: .destructive, action: model.logout)
            }
        }
    }

    private func accountRow(_ title: String, symbol: String, role: ButtonRole? = nil, action: @escaping () -> Void) -> some View {
        Button(role: role, action: action) {
            HStack {
                Label(title, systemImage: symbol)
                    .font(.subheadline.weight(.medium))
                    .foregroundStyle(role == .destructive ? FM.dangerText : Color.primary)
                Spacer(minLength: 8)
                if role != .destructive {
                    Image(systemName: "chevron.right")
                        .font(.caption.weight(.semibold))
                        .foregroundStyle(.tertiary)
                }
            }
            .frame(minHeight: 44)
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
    }

    /// 调整小组件：独立切换各卡片；左上保存，右上关闭。
    private var widgetEditor: some View {
        NavigationStack {
            Form {
                Section {
                    ForEach(model.view.widgetOptions) { option in
                        Toggle(option.title, isOn: Binding(
                            get: { !(model.editingHiddenWidgets?.contains(option.id) ?? false) },
                            set: { model.setWidgetVisible(option.id, isVisible: $0) }
                        ))
                        .tint(session.tint)
                        .disabled(model.busy)
                    }
                }
                .listRowBackground(FM.bgSurface)
            }
            .nativePageBackground()
            .navigationTitle(model.text("widgetsEdit", "调整小组件"))
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                NativeCloseToolbarItem(label: model.text("cancel", "取消")) {
                    model.editingHiddenWidgets = nil
                }
                ToolbarItem(placement: .topBarLeading) {
                    if model.busy {
                        ProgressView()
                    } else {
                        Button(model.text("save", "保存")) { model.saveWidgets() }
                            .tint(session.tint.fmReadableText)
                            .font(.body.weight(.semibold))
                    }
                }
            }
        }
        .nativeThemeColors(primary: session.tint, secondary: session.secondary)
        .preferredColorScheme(session.dark ? .dark : .light)
    }

    private func placeRow(_ row: NativeProfileModel.ProfilePlaceRow) -> some View {
        Button {
            model.openPlace(row.id)
        } label: {
            HStack(spacing: 10) {
                Group {
                    if let url = NativeProfileImage.httpsURL(row.image) {
                        AsyncImage(url: url) { image in
                            image.resizable().scaledToFill()
                        } placeholder: {
                            Image(systemName: "fork.knife")
                                .foregroundStyle(.secondary)
                        }
                    } else {
                        Image(systemName: "fork.knife")
                            .foregroundStyle(.secondary)
                    }
                }
                .frame(width: 42, height: 42)
                .background(Color.primary.opacity(0.06), in: RoundedRectangle(cornerRadius: FM.Radius.sm, style: .continuous))
                .clipShape(RoundedRectangle(cornerRadius: FM.Radius.sm, style: .continuous))
                VStack(alignment: .leading, spacing: 2) {
                    Text(row.name)
                        .font(.subheadline.weight(.medium))
                        .lineLimit(1)
                    if !row.meta.isEmpty {
                        Text(row.meta)
                            .font(.caption2)
                            .foregroundStyle(.secondary)
                            .lineLimit(1)
                    }
                }
                Spacer(minLength: 6)
                Image(systemName: "chevron.right")
                    .font(.caption.weight(.semibold))
                    .foregroundStyle(.tertiary)
            }
            .frame(minHeight: 48)
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
    }
}

// MARK: 同好页

/// 同好：导航栏中间是系统分段控件（iOS 26 为可拖动的液态玻璃），下面两页可以左右滑动切换。
private struct NativeCommunityView: View {
    @ObservedObject var model: NativeCommunityModel
    @ObservedObject var session: NativeProfileSession
    @State private var tabsBelowNavigation = false
    @State private var neighborsHeight: CGFloat = .infinity

    private var tabs: some View {
        Picker(model.text("tabsLabel", "同好页面"), selection: $model.tab.animation(.snappy)) {
            Text(model.text("tabNeighbors", "同好")).tag(NativeCommunityModel.Tab.neighbors)
            Text(model.text("tabFollowing", "已关注")).tag(NativeCommunityModel.Tab.following)
            Text(model.text("tabSettings", "发现设置")).tag(NativeCommunityModel.Tab.settings)
        }
        .pickerStyle(.segmented)
    }

    var body: some View {
        TabView(selection: $model.tab) {
            neighborsPage
                .tag(NativeCommunityModel.Tab.neighbors)
            followingPage
                .tag(NativeCommunityModel.Tab.following)
            settingsPage
                .tag(NativeCommunityModel.Tab.settings)
        }
        .tabViewStyle(.page(indexDisplayMode: .never))
        .background(FM.bgBase.ignoresSafeArea())
        // iPad 小窗左上还有系统窗口按钮。分段控件放到导航栏下，给返回按钮留出独立的点击区域。
        .onGeometryChange(for: Bool.self, of: { $0.size.width < 460 }) { narrow in
            tabsBelowNavigation = UIDevice.current.userInterfaceIdiom == .pad && narrow
        }
        .safeAreaInset(edge: .top, spacing: 0) {
            if tabsBelowNavigation {
                tabs.padding(.horizontal, 16).padding(.top, 8).background(FM.bgBase)
            }
        }
        .navigationTitle(model.text("title", "同好"))
        .navigationBarTitleDisplayMode(.inline)
        .toolbar {
            if !tabsBelowNavigation {
                ToolbarItem(placement: .principal) { tabs.frame(width: 270) }
            }
        }
        .onAppear {
            model.loadIfNeeded()
            // 从推入的住民主页返回时也会走这里
            model.refreshAfterReturn()
        }
        .alert(model.notice ?? "", isPresented: Binding(get: { model.notice != nil }, set: { if !$0 { model.notice = nil } })) {
            Button(model.text("ok", "好"), role: .cancel) {}
        }
    }

    private var neighborsPage: some View {
        ScrollView {
            VStack(spacing: 14) {
                // 显示方式一直在：没有同好（关了发现、资料不够）时列表 / 星图显示空状态，搜索照常可用
                Picker(model.text("viewModeLabel", "显示方式"), selection: $model.viewMode.animation(.snappy)) {
                    Text(model.text("viewList", "列表")).tag(NativeCommunityModel.ViewMode.list)
                    Text(model.text("viewMap", "星图")).tag(NativeCommunityModel.ViewMode.map)
                    Text(model.text("viewSearch", "搜索")).tag(NativeCommunityModel.ViewMode.search)
                }
                .pickerStyle(.segmented)
                if model.viewMode == .search {
                    searchSection
                } else if model.loading && !model.loaded {
                    ProgressView()
                        .controlSize(.large)
                        .frame(maxWidth: .infinity, minHeight: 240)
                        .accessibilityLabel(Text(model.text("loading", "加载中")))
                } else if let error = model.loadError {
                    errorCard(error, retrying: model.loading) { model.load() }
                } else if let empty = model.empty {
                    emptyCard(empty)
                } else if model.loaded {
                    if model.viewMode == .map {
                        NativeCommunityStarMap(
                            people: model.people,
                            rings: model.rings,
                            me: model.meAvatar,
                            meLabel: model.text("me", "我"),
                            label: model.text("mapLabel", "以我为中心的偏好星图"),
                            accent: session.tint,
                            secondary: session.secondary,
                            onOpen: model.openProfile
                        )
                        // iPad 横屏高度不够一整个圆：按一屏能看全的大小缩小（减去分段控件和上下留白）
                        .frame(maxWidth: max(320, neighborsHeight - 92))
                        .padding(.top, 4)
                    } else {
                        personList(model.people)
                    }
                }
            }
            .padding(.horizontal, 16)
            .padding(.top, 8)
            .padding(.bottom, 32)
            .nativePageColumn()
        }
        .onGeometryChange(for: CGFloat.self, of: { $0.size.height }) { neighborsHeight = $0 }
        .scrollDismissesKeyboard(.interactively)
    }

    /// 搜索住民：住民名 / 地区，结果点按进入主页
    private var searchSection: some View {
        VStack(alignment: .leading, spacing: 10) {
            Picker(model.text("searchScopeLabel", "搜索方式"), selection: $model.searchScope) {
                Text(model.text("searchScopeName", "住民名")).tag(NativeCommunityModel.SearchScope.name)
                Text(model.text("searchScopeRegion", "地区")).tag(NativeCommunityModel.SearchScope.region)
            }
            .pickerStyle(.segmented)
            NativePageCard(padding: 0) {
                HStack(spacing: 8) {
                    Image(systemName: "magnifyingglass")
                        .foregroundStyle(.secondary)
                        .accessibilityHidden(true)
                    TextField(model.searchScope == .region
                              ? model.text("searchPlaceholderRegion", "输入省份或城市，如 杭州")
                              : model.text("searchPlaceholderName", "输入住民名"),
                              text: $model.searchText)
                        .textInputAutocapitalization(.never)
                        .autocorrectionDisabled()
                        .submitLabel(.search)
                        .onSubmit { model.scheduleSearch(immediate: true) }
                        .accessibilityLabel(Text(model.text("searchLabel", "搜索住民")))
                    if !model.searchText.isEmpty {
                        Button {
                            model.searchText = ""
                        } label: {
                            Image(systemName: "xmark.circle.fill")
                                .foregroundStyle(.tertiary)
                                .frame(minWidth: 44, minHeight: 44)
                                .contentShape(Rectangle())
                        }
                        .buttonStyle(.plain)
                        .accessibilityLabel(Text(model.text("searchClear", "清除搜索词")))
                    }
                }
                .padding(.leading, 14)
                .padding(.trailing, model.searchText.isEmpty ? 14 : 0)
                .frame(minHeight: 44)
            }
            Text(model.text("searchHint", "只能搜到开启了同好发现的住民；地区按 Ta 上次定位的城市。"))
                .font(.caption)
                .foregroundStyle(.secondary)
            if model.searchStatus == "loading" && model.searchResults.isEmpty {
                ProgressView()
                    .frame(maxWidth: .infinity, minHeight: 80)
                    .accessibilityLabel(Text(model.text("searching", "正在搜索…")))
            }
            if !model.searchResults.isEmpty && model.searchStatus != "idle" && model.searchStatus != "tooShort" {
                personList(model.searchResults)
            }
            if !model.searchNote.isEmpty {
                Text(model.searchNote)
                    .font(.footnote)
                    .foregroundStyle(.secondary)
                    .frame(maxWidth: .infinity, alignment: .center)
                    .multilineTextAlignment(.center)
            }
        }
    }

    /// 已关注：最近关注的在前；点按进入主页
    private var followingPage: some View {
        ScrollView {
            VStack(spacing: 14) {
                if model.followingLoading && !model.followingLoaded {
                    ProgressView()
                        .controlSize(.large)
                        .frame(maxWidth: .infinity, minHeight: 240)
                        .accessibilityLabel(Text(model.text("loading", "加载中")))
                } else if let error = model.followingError, !model.followingLoaded {
                    errorCard(error, retrying: model.followingLoading) { model.loadFollowing() }
                } else if model.followingLoaded {
                    if model.followingPeople.isEmpty, let empty = model.followingEmpty {
                        emptyCard(empty)
                    } else {
                        personList(model.followingPeople)
                    }
                }
            }
            .padding(.horizontal, 16)
            .padding(.top, 8)
            .padding(.bottom, 32)
            .nativePageColumn()
        }
    }

    private func errorCard(_ message: String, retrying: Bool, retry: @escaping () -> Void) -> some View {
        NativePageCard(padding: 16) {
            VStack(spacing: 12) {
                Text(message)
                    .font(.footnote)
                    .foregroundStyle(.secondary)
                    .multilineTextAlignment(.center)
                Button(model.text("retry", "重试"), action: retry)
                    .buttonStyle(.bordered)
                    .disabled(retrying)
            }
            .frame(maxWidth: .infinity)
        }
    }

    private func emptyCard(_ empty: NativeCommunityModel.EmptyState) -> some View {
        NativePageCard(padding: 16) {
            VStack(spacing: 8) {
                Text(empty.title)
                    .font(.subheadline.weight(.semibold))
                Text(empty.hint)
                    .font(.footnote)
                    .foregroundStyle(.secondary)
                    .multilineTextAlignment(.center)
                if empty.opensSettings {
                    Button(empty.actionLabel) { model.showSettings() }
                        .buttonStyle(.borderedProminent)
                        .padding(.top, 4)
                }
            }
            .frame(maxWidth: .infinity)
        }
    }

    /// 与后台用户管理相同的排版：左侧头像，右边上方住民名、下方小字（相似度 / 城市）
    private func personList(_ people: [NativeCommunityModel.Person]) -> some View {
        NativePageCard(padding: 0) {
            VStack(spacing: 0) {
                ForEach(Array(people.enumerated()), id: \.element.id) { index, person in
                    if index > 0 {
                        Divider().padding(.leading, 66)
                    }
                    Button {
                        model.openProfile(person.id)
                    } label: {
                        HStack(spacing: 12) {
                            AvatarImage(url: person.avatarURL)
                                .frame(width: 40, height: 40)
                                .clipShape(Circle())
                            VStack(alignment: .leading, spacing: 3) {
                                Text(person.name)
                                    .font(.subheadline.weight(.semibold))
                                    .lineLimit(1)
                                Text(person.meta)
                                    .font(.caption)
                                    .foregroundStyle(.secondary)
                                    .lineLimit(2)
                            }
                            .frame(maxWidth: .infinity, alignment: .leading)
                            Image(systemName: "chevron.right")
                                .font(.caption.weight(.semibold))
                                .foregroundStyle(.tertiary)
                        }
                        .padding(.horizontal, 14)
                        .padding(.vertical, 10)
                        .frame(minHeight: 60)
                        .contentShape(Rectangle())
                    }
                    .buttonStyle(.plain)
                    .accessibilityElement(children: .combine)
                    .accessibilityHint(Text(person.accessible))
                }
            }
        }
    }

    private var settingsPage: some View {
        Form {
            if model.settingsLoading && !model.settingsLoaded {
                Section {
                    ProgressView()
                        .frame(maxWidth: .infinity, minHeight: 120)
                }
                .listRowBackground(FM.bgSurface)
            } else if let error = model.settingsError, !model.settingsLoaded {
                Section {
                    Text(error)
                        .font(.footnote)
                        .foregroundStyle(.secondary)
                    Button(model.text("retry", "重试")) { model.loadSettings() }
                }
                .listRowBackground(FM.bgSurface)
            } else if model.settingsLoaded {
                Section {
                    TextField(model.text("tagsLabel", "兴趣标签（逗号分隔，最多 20 个）"), text: $model.tags, axis: .vertical)
                        .lineLimit(1...4)
                } header: {
                    Text(model.text("tagsLabel", "兴趣标签（逗号分隔，最多 20 个）"))
                }
                .listRowBackground(FM.bgSurface)
                Section {
                    Toggle(isOn: $model.discovery) {
                        Text(model.text("discovery", "允许使用我的用户向量匹配同好，并向其他住民展示住民名和共同标签"))
                            .font(.subheadline)
                    }
                    Toggle(isOn: $model.feedback) {
                        Text(model.text("feedback", "记录搜索、可见结果、点选、收藏、纠错及定位推断的到访；定位采样仅在前台进行"))
                            .font(.subheadline)
                    }
                    Toggle(isOn: Binding(get: { model.research }, set: { model.research = $0; model.researchChoice = true })) {
                        Text(model.text("research", "允许将这些交互记录用于改进用户体验"))
                            .font(.subheadline)
                    }
                    .disabled(!model.feedback)
                } footer: {
                    Text([model.settingsHint, model.retention].filter { !$0.isEmpty }.joined(separator: "\n"))
                }
                .listRowBackground(FM.bgSurface)
                Section {
                    Button {
                        model.saveSettings()
                    } label: {
                        HStack {
                            Spacer()
                            if model.busy {
                                ProgressView()
                            } else {
                                Text(model.text("saveSettings", "保存设置"))
                                    .font(.body.weight(.semibold))
                            }
                            Spacer()
                        }
                    }
                    .disabled(model.busy)
                    Button {
                        model.clearInteractions()
                    } label: {
                        Text(model.text("clearInteractions", "清除交互记录"))
                            .frame(maxWidth: .infinity)
                    }
                    .disabled(model.busy)
                }
                .listRowBackground(FM.bgSurface)
            }
        }
        .tint(session.tint)
        .nativePageColumn()
        .nativePageBackground()
        .onAppear { if model.tab == .settings { model.loadSettingsIfNeeded() } }
    }
}

/// 以我为中心的偏好星图：每位同好显示头像（辅色描边），点按进入主页。全部同好一次显示，不分页。
/// 坐标由网页 layoutCommunityMap 排好：按相似度排名分三圈，越相似越靠里，同圈等距排开，任意两人圆心至少相距 0.31
/// （约 44pt，点按区域互不重叠）。画布 [-1.2, 1.2]，与网页星图相同。
private struct NativeCommunityStarMap: View {
    let people: [NativeCommunityModel.Person]
    let rings: [CGFloat]
    let me: URL?
    let meLabel: String
    let label: String
    let accent: Color
    let secondary: Color
    let onOpen: (String) -> Void

    private let extent: CGFloat = 1.2

    var body: some View {
        GeometryReader { proxy in
            let side = min(proxy.size.width, proxy.size.height)
            let unit = side / (extent * 2)
            let center = CGPoint(x: proxy.size.width / 2, y: proxy.size.height / 2)
            // 头像约 0.2 个单位（至少 28pt）；点按区域到 44pt 为止，但不超过同好间距（0.31），相邻两人的点按区域不会重叠
            let diameter = max(28, unit * 0.2)
            let hit = max(diameter, min(44, unit * 0.31))
            ZStack {
                Circle()
                    .fill(FM.bgSurface)
                    .overlay(Circle().strokeBorder(FM.border, lineWidth: 1))
                    .frame(width: side, height: side)
                    .position(center)
                ForEach(rings, id: \.self) { ring in
                    Circle()
                        .stroke(Color.primary.opacity(0.15), lineWidth: 1)
                        .frame(width: ring * 2 * unit, height: ring * 2 * unit)
                        .position(center)
                }
                ForEach(people) { person in
                    Button {
                        onOpen(person.id)
                    } label: {
                        AvatarImage(url: person.avatarURL)
                            .frame(width: diameter, height: diameter)
                            .clipShape(Circle())
                            .overlay(Circle().stroke(secondary, lineWidth: 2))
                            .frame(width: hit, height: hit)
                            .contentShape(Circle())
                    }
                    .buttonStyle(.plain)
                    .position(x: center.x + person.x * unit, y: center.y + person.y * unit)
                    .accessibilityLabel(Text(person.accessible))
                }
                // 我画在最上层：同好挨得近时也不会盖住中心
                VStack(spacing: 2) {
                    AvatarImage(url: me)
                        .frame(width: diameter * 1.25, height: diameter * 1.25)
                        .clipShape(Circle())
                        .overlay(Circle().stroke(accent, lineWidth: 2.5))
                    Text(meLabel)
                        .font(.caption2.weight(.semibold))
                        .padding(.horizontal, 4)
                        .background(FM.bgSurface.opacity(0.85), in: Capsule())
                }
                .position(x: center.x, y: center.y + 8)
                .allowsHitTesting(false)
                .accessibilityElement(children: .combine)
            }
        }
        .aspectRatio(1, contentMode: .fit)
        .accessibilityElement(children: .contain)
        .accessibilityLabel(Text(label))
    }
}

// MARK: 小伙伴

/// 原生小伙伴：开关、当前角色（内置角色用静态预览）、饱食度与切换角色。
/// Live2D 动画只在网页与地图底栏；iOS 不提供兑换码（App Store 3.1.1），这里没有兑换表单。
private struct NativeCompanionView: View {
    @ObservedObject var model: NativeCompanionModel
    @ObservedObject var session: NativeProfileSession
    @State private var heart = false

    var body: some View {
        ScrollView {
            VStack(spacing: 14) {
                if !model.loaded {
                    if let error = model.loadError {
                        NativePageCard(padding: 16) {
                            VStack(spacing: 12) {
                                Text(error)
                                    .font(.footnote)
                                    .foregroundStyle(.secondary)
                                    .multilineTextAlignment(.center)
                                Button(model.text("retry", "重试")) { model.load() }
                                    .buttonStyle(.bordered)
                            }
                            .frame(maxWidth: .infinity)
                        }
                    } else {
                        ProgressView()
                            .controlSize(.large)
                            .frame(maxWidth: .infinity, minHeight: 240)
                            .accessibilityLabel(Text(model.text("loading", "加载中")))
                    }
                } else {
                    // 从上到下：舞台和饱食度、起名卡片或时间线、切换角色，开关在最下面（和网页小伙伴页同一顺序）
                    if model.enabled {
                        room
                        roomSection
                        if model.roles.count > 1 {
                            roleChoices
                        }
                    }
                    NativePageCard(padding: 14) {
                        Toggle(isOn: Binding(get: { model.enabled }, set: { model.setEnabled($0) })) {
                            Text(model.text("enabled", "开启小伙伴"))
                                .font(.subheadline.weight(.medium))
                        }
                        .tint(session.tint)
                        .disabled(model.busy)
                    }
                }
            }
            .padding(.horizontal, 16)
            .padding(.top, 8)
            .padding(.bottom, 32)
            .nativePageColumn()
        }
        .nativePageBackground()
        .navigationTitle(model.text("title", "小伙伴"))
        .navigationBarTitleDisplayMode(.inline)
        .onAppear { model.load() }
        .onChange(of: model.fedPulse) { _, _ in
            withAnimation(.spring(response: 0.35, dampingFraction: 0.6)) { heart = true }
            DispatchQueue.main.asyncAfter(deadline: .now() + 1.2) {
                withAnimation(.easeOut(duration: 0.3)) { heart = false }
            }
        }
        .alert(model.alertMessage ?? "", isPresented: Binding(get: { model.alertMessage != nil }, set: { if !$0 { model.alertMessage = nil } })) {
            Button(model.text("ok", "好"), role: .cancel) {}
        }
    }

    private var previewFallback: some View {
        Image(systemName: "pawprint.fill")
            .font(.system(size: 56))
            .foregroundStyle(session.secondary)
    }

    private var room: some View {
        NativePageCard(padding: 16) {
            VStack(spacing: 10) {
                ZStack(alignment: .topTrailing) {
                    Circle()
                        .fill(session.secondary.opacity(0.14))
                        .frame(width: 188, height: 188)
                    Group {
                        if let image = model.preview {
                            Image(uiImage: image)
                                .resizable()
                                .scaledToFit()
                        } else if let url = model.previewURL {
                            AsyncImage(url: url) { phase in
                                if let image = phase.image {
                                    image.resizable().scaledToFit()
                                } else if phase.error != nil {
                                    previewFallback
                                } else {
                                    ProgressView()
                                }
                            }
                        } else {
                            previewFallback
                        }
                    }
                    .frame(width: 172, height: 172)
                    .frame(width: 188, height: 188)
                    if heart {
                        Image(systemName: "heart.fill")
                            .font(.title)
                            .foregroundStyle(FM.danger)
                            .transition(.scale.combined(with: .opacity))
                            .accessibilityLabel(Text(model.text("fed", "吃饱了一点！")))
                    }
                }
                .accessibilityHidden(model.preview == nil && model.previewURL == nil)
                Text(model.name)
                    .font(.headline)
                Label(model.satiety, systemImage: "fork.knife")
                    .font(.subheadline)
                    .foregroundStyle(.secondary)
                    .accessibilityAddTraits(.updatesFrequently)
                if !model.hint.isEmpty {
                    Text(model.hint)
                        .font(.footnote)
                        .foregroundStyle(.secondary)
                        .multilineTextAlignment(.center)
                }
            }
            .frame(maxWidth: .infinity)
        }
    }

    /// 起名卡片，或者名字、“现在”一行和时间线；接口没开放时什么都不显示
    @ViewBuilder
    private var roomSection: some View {
        let state = model.room
        if state.available {
            if !state.error.isEmpty && !state.loaded {
                NativePageCard(padding: 16) {
                    VStack(spacing: 10) {
                        Text(state.error)
                            .font(.footnote)
                            .foregroundStyle(.secondary)
                            .multilineTextAlignment(.center)
                        Button(state.labels["retry"] ?? "重试") { model.load() }
                            .buttonStyle(.bordered)
                    }
                    .frame(maxWidth: .infinity)
                }
            } else if !state.named && !state.cardTitle.isEmpty {
                NativePageCard(padding: 16) {
                    VStack(spacing: 10) {
                        Text(state.cardTitle)
                            .font(.headline)
                        Text(state.cardBody)
                            .font(.footnote)
                            .foregroundStyle(.secondary)
                            .multilineTextAlignment(.center)
                        Button(state.cardAction) { model.openNaming() }
                            .buttonStyle(.borderedProminent)
                            .tint(session.tint)
                    }
                    .frame(maxWidth: .infinity)
                }
            } else if state.named {
                NativePageCard(padding: 14) {
                    VStack(alignment: .leading, spacing: 8) {
                        HStack(alignment: .firstTextBaseline) {
                            Text(state.name)
                                .font(.title3.weight(.semibold))
                            Spacer()
                            Button(state.labels["edit"] ?? "编辑") { model.openEditor() }
                                .buttonStyle(.bordered)
                                .controlSize(.small)
                        }
                        if !state.notice.isEmpty {
                            Button {
                                model.openEditor()
                            } label: {
                                Text(state.notice)
                                    .font(.footnote)
                                    .foregroundStyle(FM.warningText)
                                    .multilineTextAlignment(.leading)
                                    .frame(maxWidth: .infinity, alignment: .leading)
                                    .padding(10)
                                    .background(FM.warning.opacity(0.12), in: RoundedRectangle(cornerRadius: FM.Radius.md, style: .continuous))
                            }
                            .buttonStyle(.plain)
                        }
                        if !state.now.isEmpty {
                            Text(state.now)
                                .font(.subheadline)
                                .foregroundStyle(session.tint)
                        }
                        if !state.paused.isEmpty {
                            Text(state.paused)
                                .font(.footnote)
                                .foregroundStyle(.secondary)
                        }
                    }
                }
                if state.loaded && state.paused.isEmpty {
                    NativeRoomTimeline(state: state, busy: model.busy, tint: session.tint, inertIds: [model.selfId],
                                       onNavigate: { date, filter in model.roomNavigate(date: date, filter: filter) },
                                       onOpenPerson: { model.openRoom($0) },
                                       onOpenPlace: { model.openPlace($0) })
                }
                NativeRoomPeople(title: state.labels["friends"] ?? "熟悉的小伙伴", people: state.friends) { model.openRoom($0) }
                NativeRoomPeople(title: state.labels["neighbors"] ?? "口味像你的小伙伴", people: state.neighbors) { model.openRoom($0) }
            }
        }
    }

    private var roleChoices: some View {
        NativePageCard(padding: 14) {
            VStack(alignment: .leading, spacing: 10) {
                Text(model.text("role", "角色"))
                    .font(.caption.weight(.semibold))
                    .foregroundStyle(.secondary)
                    .accessibilityAddTraits(.isHeader)
                NativeFlowLayout(spacing: 8, lineSpacing: 8) {
                    ForEach(model.roles) { role in
                        let selected = role.id == model.activeId
                        Button {
                            model.choose(role.id)
                        } label: {
                            Text(role.name)
                                .font(.subheadline)
                                .nativeChip(selected: selected, tint: session.tint)
                        }
                        .buttonStyle(.plain)
                        .disabled(model.busy)
                        .accessibilityAddTraits(selected ? .isSelected : [])
                    }
                }
            }
        }
    }
}

/// 网络头像：未设置或加载失败时显示默认图标（与设置页一致）
private struct AvatarImage: View {
    let url: URL?

    var body: some View {
        AsyncImage(url: url) { phase in
            if let image = phase.image {
                image.resizable().scaledToFill()
            } else {
                Image(systemName: "person.crop.circle.fill")
                    .resizable()
                    .scaledToFit()
                    .foregroundStyle(.secondary)
            }
        }
    }
}

/// 六轴餐饮偏好雷达：有依据的轴画点，相邻已知轴连线并填色；未知轴不画点。
/// 与网页 TasteRadar 的几何一致（画布 300，半径 80，轴名半径 102，上下各裁 18）。
private struct NativeTasteRadar: View {
    let axes: [NativeProfileModel.ProfileAxis]
    let selected: String?
    let accent: Color
    let onSelect: (String) -> Void

    private let designSize: CGFloat = 300
    private let crop: CGFloat = 18
    private let radius: CGFloat = 80
    private let labelRadius: CGFloat = 102

    var body: some View {
        GeometryReader { proxy in
            let scale = min(proxy.size.width / designSize, proxy.size.height / (designSize - crop * 2))
            let size = CGSize(width: designSize * scale, height: (designSize - crop * 2) * scale)
            let center = CGPoint(x: size.width / 2, y: (designSize / 2 - crop) * scale)
            ZStack(alignment: .topLeading) {
                Canvas { context, canvasSize in
                    draw(context: &context, size: canvasSize, center: center, scale: scale)
                }
                ForEach(Array(axes.enumerated()), id: \.element.id) { index, axis in
                    let angle = -Double.pi / 2 + Double(index) * 2 * Double.pi / 6
                    let x = center.x + CGFloat(cos(angle)) * labelRadius * scale
                    let y = center.y + CGFloat(sin(angle)) * labelRadius * scale - 4
                    Button {
                        onSelect(axis.key)
                    } label: {
                        Text(axis.label)
                            .font(.footnote.weight(selected == axis.key ? .bold : .medium))
                            .foregroundStyle(selected == axis.key ? accent.fmReadableText : Color.primary)
                            .fixedSize()
                    }
                    .buttonStyle(.plain)
                    .position(x: x, y: y)
                    .accessibilityLabel(Text(axis.accessible))
                }
            }
            .frame(width: size.width, height: size.height)
            .frame(maxWidth: .infinity, maxHeight: .infinity)
        }
    }

    private func point(_ index: Int, _ ratio: CGFloat, center: CGPoint, scale: CGFloat) -> CGPoint {
        let angle = -Double.pi / 2 + Double(index) * 2 * Double.pi / 6
        return CGPoint(
            x: center.x + CGFloat(cos(angle)) * radius * ratio * scale,
            y: center.y + CGFloat(sin(angle)) * radius * ratio * scale
        )
    }

    private func draw(context: inout GraphicsContext, size: CGSize, center: CGPoint, scale: CGFloat) {
        guard axes.count == 6 else { return }
        // 背景环
        for (ringIndex, ratio) in [0.25, 0.5, 0.75, 1.0].enumerated() {
            var path = Path()
            for index in 0..<6 {
                let position = point(index, CGFloat(ratio), center: center, scale: scale)
                if index == 0 { path.move(to: position) } else { path.addLine(to: position) }
            }
            path.closeSubpath()
            let dashed = ringIndex == 1
            context.stroke(
                path,
                with: .color(Color.secondary.opacity(dashed ? 0.45 : 0.28)),
                style: StrokeStyle(lineWidth: dashed ? 1.2 : 0.8, dash: dashed ? [3, 3] : [])
            )
        }
        // 相邻两轴都有值时连线并填色
        for index in 0..<6 {
            let axis = axes[index]
            let next = axes[(index + 1) % 6]
            guard let first = axis.value, let second = next.value else { continue }
            let firstPoint = point(index, CGFloat(first), center: center, scale: scale)
            let secondPoint = point((index + 1) % 6, CGFloat(second), center: center, scale: scale)
            var triangle = Path()
            triangle.move(to: center)
            triangle.addLine(to: firstPoint)
            triangle.addLine(to: secondPoint)
            triangle.closeSubpath()
            context.fill(triangle, with: .color(accent.opacity(0.2)))
            var line = Path()
            line.move(to: firstPoint)
            line.addLine(to: secondPoint)
            context.stroke(line, with: .color(accent.opacity(0.65)), style: StrokeStyle(lineWidth: 2.5, lineCap: .round))
        }
        // 所有已知轴使用相同样式
        for (index, axis) in axes.enumerated() {
            guard let value = axis.value else { continue }
            let position = point(index, CGFloat(value), center: center, scale: scale)
            let rect = CGRect(x: position.x - 3.5 * scale, y: position.y - 3.5 * scale,
                              width: 7 * scale, height: 7 * scale)
            let path = Path(ellipseIn: rect)
            context.fill(path, with: .color(accent))
            context.stroke(path, with: .color(accent), lineWidth: 2 * scale)
        }
    }
}
