import Capacitor
import SwiftUI
import UIKit
import WebKit

/// 聚餐由原生导航栈呈现，网络请求和登录凭证由网页会话处理。
@objc(NativeDinnerPlugin)
public class NativeDinnerPlugin: CAPPlugin, CAPBridgedPlugin {
    public let identifier = "NativeDinnerPlugin"
    public let jsName = "NativeDinner"
    public let pluginMethods: [CAPPluginMethod] = [
        CAPPluginMethod(name: "open", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "close", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "update", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "respond", returnType: CAPPluginReturnPromise)
    ]

    private let presenter = NativeContainedScreenPresenter()
    private var host: UIViewController?
    private var session: NativeDinnerSession?
    private var openCall: CAPPluginCall?
    private var sessionID: String?
    private var presenting = false
    private var closing = false
    private var queuedClose = false
    private var closeCalls: [CAPPluginCall] = []
    private var loadingObservation: NSKeyValueObservation?

    public override func load() {
        loadingObservation = bridge?.webView?.observe(\.isLoading, options: [.new]) { [weak self] view, _ in
            if view.isLoading { DispatchQueue.main.async { self?.finish(animated: false) } }
        }
    }

    @objc func open(_ call: CAPPluginCall) {
        DispatchQueue.main.async {
            guard let id = call.getString("id"), !id.isEmpty else {
                call.reject("Missing session id", "INVALID_ARGUMENT"); return
            }
            guard self.host == nil, let parent = self.bridge?.viewController,
                  parent.viewIfLoaded?.window != nil, parent.presentedViewController == nil else {
                call.reject("Another screen is being presented", "BUSY"); return
            }
            let session = NativeDinnerSession(call: call) { [weak self] event in
                guard let self, self.sessionID == id else { return }
                var payload = event
                payload["id"] = id
                self.notifyListeners("dinnerEvent", data: payload)
            }
            session.onClose = { [weak self] result in self?.finish(result: result) }
            var path: [NativeDinnerRoute] = []
            if call.getBool("create", false) { path = [.create] }
            else if let dinnerID = call.getInt("dinnerId"), dinnerID > 0 {
                path = [.detail(dinnerID)]
                // 从提案里的地点回来：详情读完后重新打开这位住民的提案
                if let memberID = call.getString("proposal"), !memberID.isEmpty, memberID.count <= 64 {
                    session.reopenProposal(memberID, dinnerID: dinnerID)
                }
            }
            let root = NativeDinnerRoot(session: session, initialPath: path) { [weak self] isRoot in
                self?.presenter.edgeEnabled = isRoot
            }
            let host = UIHostingController(rootView: root)
            host.overrideUserInterfaceStyle = session.dark ? .dark : .light
            host.view.backgroundColor = FM.UI.bgBase
            host.view.accessibilityViewIsModal = true
            self.host = host
            self.session = session
            self.openCall = call
            self.sessionID = id
            self.presenting = true
            self.presenter.edgeEnabled = path.isEmpty
            self.presenter.onEdgeBack = { [weak self] in
                guard let self, !self.presenting, !self.closing else { return false }
                self.finish()
                return true
            }
            self.presenter.present(host, from: parent) { [weak self] in
                guard let self else { return }
                self.presenting = false
                self.session?.markPresented()
                if self.queuedClose {
                    self.queuedClose = false
                    self.finish(animated: false)
                }
            }
        }
    }

    @objc func close(_ call: CAPPluginCall) {
        DispatchQueue.main.async {
            guard let id = call.getString("id"), self.sessionID == id else { call.resolve(); return }
            self.closeCalls.append(call)
            self.finish(animated: false)
        }
    }

    @objc func respond(_ call: CAPPluginCall) {
        DispatchQueue.main.async {
            defer { call.resolve() }
            guard let id = call.getString("id"), self.sessionID == id,
                  let requestID = call.getString("requestId") else { return }
            self.session?.respond(requestID, ok: call.getBool("ok", false),
                                  payload: call.getObject("payload") ?? [:], message: call.getString("message") ?? "")
        }
    }

    @objc func update(_ call: CAPPluginCall) {
        DispatchQueue.main.async {
            defer { call.resolve() }
            guard let id = call.getString("id"), self.sessionID == id else { return }
            if let mapPicker = call.getBool("mapPicker") {
                self.host?.view.endEditing(true)
                self.host?.view.isHidden = mapPicker
            }
            if let theme = call.getObject("theme") {
                self.session?.colors = NativeDinnerSession.themeColors(theme)
                if let dark = theme["dark"] as? Bool { self.host?.overrideUserInterfaceStyle = dark ? .dark : .light }
            }
        }
    }

    @MainActor
    private func finish(result: [String: Any] = ["action": "back"], animated: Bool = true) {
        guard let host, !closing else { return }
        if presenting { queuedClose = true; return }
        closing = true
        session?.cancelAll()
        presenter.dismiss(host, animated: animated) { [weak self] in
            guard let self else { return }
            var response = result
            response["id"] = self.sessionID
            let call = self.openCall
            let closeCalls = self.closeCalls
            self.openCall = nil
            self.closeCalls.removeAll()
            self.host = nil
            self.session = nil
            self.sessionID = nil
            self.closing = false
            call?.resolve(response)
            closeCalls.forEach { $0.resolve() }
        }
    }
}

private struct NativeDinnerError: Error {
    let message: String
}

@MainActor
private final class NativeDinnerSession: ObservableObject {
    @Published var colors: NativeThemeColors
    let dark: Bool
    let canWrite: Bool
    /// QQ 群官网「一键加群」工具页（只接受 qun.qq.com）
    let qqToolURL: URL?
    var onClose: (([String: Any]) -> Void)?
    private let labels: [String: String]
    private let send: ([String: Any]) -> Void
    private var pending: [String: (timeout: DispatchWorkItem, continuation: CheckedContinuation<JSObject, Error>)] = [:]
    private var closed = false
    /// 从提案里的地点回来时要重新打开的提案（哪场聚餐、谁的提案），只用一次
    private var pendingProposal: (dinnerID: Int, memberID: String)?
    /// 整页弹出动画结束：之前弹不出提案面板
    private var presented = false
    private var presentedWaiters: [CheckedContinuation<Void, Never>] = []

    init(call: CAPPluginCall, send: @escaping ([String: Any]) -> Void) {
        let theme = call.getObject("theme") ?? [:]
        colors = Self.themeColors(theme)
        dark = theme["dark"] as? Bool ?? false
        canWrite = call.getBool("canWrite", false)
        qqToolURL = call.getString("qqToolUrl").flatMap(URL.init(string:)).flatMap { $0.scheme == "https" && $0.host == "qun.qq.com" ? $0 : nil }
        labels = (call.getObject("labels") ?? [:]).compactMapValues { $0 as? String }
        self.send = send
    }

    static func themeColors(_ theme: JSObject) -> NativeThemeColors {
        NativeThemeColors(primary: theme["primary"] as? String, secondary: theme["secondary"] as? String,
                          onPrimary: theme["onPrimary"] as? String, primaryText: theme["primaryText"] as? String)
    }

    func text(_ key: String) -> String { labels[key] ?? "" }

    func close() { onClose?(["action": "back"]) }

    /// 提案里的站内地点：结束聚餐页，网页回地图打开这家店；带上聚餐和提案人，返回时网页带着它们重开这份提案
    func openPlace(_ placeID: Int, dinnerID: Int, memberID: String) {
        onClose?(["action": "openPlace", "placeId": placeID, "dinnerId": dinnerID, "proposal": memberID])
    }

    func reopenProposal(_ memberID: String, dinnerID: Int) { pendingProposal = (dinnerID, memberID) }

    func hasPendingProposal(for dinnerID: Int) -> Bool { pendingProposal?.dinnerID == dinnerID }

    func takePendingProposal(for dinnerID: Int) -> String? {
        guard let proposal = pendingProposal, proposal.dinnerID == dinnerID else { return nil }
        pendingProposal = nil
        return proposal.memberID
    }

    func markPresented() {
        presented = true
        let waiters = presentedWaiters
        presentedWaiters.removeAll()
        waiters.forEach { $0.resume() }
    }

    func waitUntilPresented() async {
        guard !presented, !closed else { return }
        await withCheckedContinuation { presentedWaiters.append($0) }
    }

    func login(create: Bool = false, dinnerID: Int? = nil) {
        var result: [String: Any] = ["action": "login", "create": create]
        if let dinnerID { result["dinnerId"] = dinnerID }
        onClose?(result)
    }

    func request(_ action: String, values: [String: Any] = [:]) async throws -> JSObject {
        guard !closed, !Task.isCancelled else { throw CancellationError() }
        let id = UUID().uuidString
        return try await withCheckedThrowingContinuation { continuation in
            let timeout = DispatchWorkItem { [weak self] in self?.respond(id, ok: false, payload: [:], message: "") }
            pending[id] = (timeout, continuation)
            if action != "pickPlace" { DispatchQueue.main.asyncAfter(deadline: .now() + 25, execute: timeout) }
            send(["type": action, "requestId": id, "values": values])
        }
    }

    func respond(_ id: String, ok: Bool, payload: JSObject, message: String) {
        guard let request = pending.removeValue(forKey: id) else { return }
        request.timeout.cancel()
        if ok { request.continuation.resume(returning: payload) }
        else { request.continuation.resume(throwing: NativeDinnerError(message: message)) }
    }

    func cancelAll() {
        closed = true
        pendingProposal = nil
        let waiters = presentedWaiters
        presentedWaiters.removeAll()
        waiters.forEach { $0.resume() }
        let requests = Array(pending.values)
        pending.removeAll()
        for request in requests {
            request.timeout.cancel()
            request.continuation.resume(throwing: CancellationError())
        }
    }

    func message(_ error: Error, fallback: String) -> String {
        if let message = (error as? NativeDinnerError)?.message, !message.isEmpty { return message }
        return text(fallback)
    }
}

private func nativeDinnerDate(_ value: Any?) -> Date? {
    guard let millis = (value as? NSNumber)?.doubleValue, millis.isFinite else { return nil }
    return Date(timeIntervalSince1970: millis / 1000)
}

private func nativeDinnerISO(_ date: Date?) -> Any {
    guard let date else { return NSNull() }
    let formatter = ISO8601DateFormatter()
    formatter.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
    return formatter.string(from: date)
}

private func dinnerDateText(_ date: Date) -> String {
    let formatter = DateFormatter()
    formatter.locale = Locale(identifier: "en_US_POSIX")
    formatter.timeZone = .autoupdatingCurrent
    formatter.dateFormat = "yyyy/MM/dd HH:mm:ss"
    return formatter.string(from: date)
}

private struct NativeDinnerProposal {
    let places: [String]
    let times: [Date]
    /// 地图选中的站内地点：places 里的位置 → 关联（名称须与那一项一致）
    let placeRefs: [Int: NativeDinnerPlaceRef]

    init(_ value: JSObject) {
        places = value["places"] as? [String] ?? []
        times = (value["times"] as? [NSNumber] ?? []).compactMap { nativeDinnerDate($0) }
        var refs: [Int: NativeDinnerPlaceRef] = [:]
        for ref in value["placeRefs"] as? [JSObject] ?? [] {
            guard let index = (ref["index"] as? NSNumber)?.intValue, let id = (ref["id"] as? NSNumber)?.intValue, id > 0,
                  index >= 0, index < places.count, places[index] == ref["name"] as? String else { continue }
            refs[index] = NativeDinnerPlaceRef(id: id, name: places[index])
        }
        placeRefs = refs
    }
}

/// 提案地点与站内地点的关联：只在输入框文字仍等于 name 时有效
private struct NativeDinnerPlaceRef: Equatable {
    let id: Int
    let name: String
}

private struct NativeDinnerMember: Identifiable {
    let id: String
    let name: String
    let avatar: URL?
    let isOrganizer: Bool
    let proposal: NativeDinnerProposal?
    let proposalTitle: String

    init(_ value: JSObject) {
        id = value["id"] as? String ?? ""
        name = value["name"] as? String ?? ""
        avatar = (value["avatar"] as? String).flatMap(URL.init(string:))
        isOrganizer = value["isOrganizer"] as? Bool ?? false
        proposal = (value["proposal"] as? JSObject).map(NativeDinnerProposal.init)
        proposalTitle = value["proposalTitle"] as? String ?? ""
    }
}

private struct NativeDinner: Identifiable {
    let id: Int
    let title: String
    let description: String
    let place: String
    let start: Date?
    let timeLabel: String
    let placeLabel: String
    let status: String
    let contact: String
    let participants: String
    let isEnded: Bool
    let isOrganizer: Bool
    let isJoined: Bool
    let isFull: Bool
    let canDelete: Bool
    let myProposal: NativeDinnerProposal?
    let proposals: [NativeDinnerProposal]
    let shareURL: URL?
    let shareText: String
    let acceptProposals: Bool
    let members: [NativeDinnerMember]
    let detailTime: String
    let detailPlace: String
    let detailStatus: String
    /// 说明的行内 Markdown（旧网页没下发时为空，显示纯文本 description）
    let descriptionMarkdown: String
    let isPrivate: Bool
    /// 私密聚餐只有拿到密钥（成员或拿着链接打开）时才能分享
    let canShare: Bool
    let qqGroup: String
    let qqGroupLinkText: String
    let qqGroupLink: URL?

    init?(_ value: JSObject) {
        guard let id = value["id"] as? Int, let title = value["title"] as? String else { return nil }
        self.id = id
        self.title = title
        description = value["description"] as? String ?? ""
        place = value["place"] as? String ?? ""
        start = nativeDinnerDate(value["start"])
        timeLabel = value["timeLabel"] as? String ?? ""
        placeLabel = value["placeLabel"] as? String ?? ""
        status = value["status"] as? String ?? ""
        contact = value["contact"] as? String ?? ""
        participants = value["participants"] as? String ?? ""
        isEnded = value["isEnded"] as? Bool ?? false
        isOrganizer = value["isOrganizer"] as? Bool ?? false
        isJoined = value["isJoined"] as? Bool ?? false
        isFull = value["isFull"] as? Bool ?? false
        canDelete = value["canDelete"] as? Bool ?? false
        myProposal = (value["myProposal"] as? JSObject).map(NativeDinnerProposal.init)
        proposals = (value["proposals"] as? [JSObject] ?? []).map(NativeDinnerProposal.init)
        shareText = value["shareText"] as? String ?? ""
        acceptProposals = value["acceptProposals"] as? Bool ?? true
        members = (value["members"] as? [JSObject] ?? []).map(NativeDinnerMember.init)
        detailTime = value["detailTime"] as? String ?? ""
        detailPlace = value["detailPlace"] as? String ?? ""
        detailStatus = value["detailStatus"] as? String ?? ""
        shareURL = (value["shareUrl"] as? String).flatMap { URL(string: $0) }
        descriptionMarkdown = value["descriptionMarkdown"] as? String ?? ""
        isPrivate = value["isPrivate"] as? Bool ?? false
        canShare = value["canShare"] as? Bool ?? true
        qqGroup = value["qqGroup"] as? String ?? ""
        qqGroupLinkText = value["qqGroupLink"] as? String ?? ""
        // 后端已校验；这里再只认 https 的 QQ 域名
        qqGroupLink = URL(string: qqGroupLinkText).flatMap { url in
            url.scheme == "https" && ["qm.qq.com", "qun.qq.com"].contains(url.host ?? "") ? url : nil
        }
    }
}

/// 列表与详情标题旁的「私密」标记
private struct NativeDinnerPrivateBadge: View {
    let title: String

    var body: some View {
        Text(title).font(.caption).foregroundStyle(.secondary)
            .padding(.horizontal, FM.Space.s2).padding(.vertical, FM.Space.s1)
            .background(Color.primary.opacity(0.08), in: Capsule())
    }
}

/// 说明按行内 Markdown 显示（粗体、斜体、删除线、代码、链接），解析失败时显示纯文本
private func nativeDinnerMarkdown(_ markdown: String, fallback: String) -> AttributedString {
    if !markdown.isEmpty,
       let parsed = try? AttributedString(markdown: markdown, options: AttributedString.MarkdownParsingOptions(interpretedSyntax: .inlineOnlyPreservingWhitespace)) {
        return parsed
    }
    return AttributedString(fallback)
}

private enum NativeDinnerRoute: Hashable {
    case create
    case detail(Int)
}

private struct NativeDinnerRoot: View {
    @ObservedObject var session: NativeDinnerSession
    let onAtRoot: (Bool) -> Void
    @State private var path: [NativeDinnerRoute]
    @State private var revision = 0

    init(session: NativeDinnerSession, initialPath: [NativeDinnerRoute], onAtRoot: @escaping (Bool) -> Void) {
        self.session = session
        self.onAtRoot = onAtRoot
        _path = State(initialValue: initialPath)
    }

    var body: some View {
        NavigationStack(path: $path) {
            NativeDinnerList(session: session, revision: revision, onCreate: {
                if session.canWrite { path.append(.create) }
                else { session.login(create: true) }
            }, onDetail: { path.append(.detail($0)) })
            .navigationTitle(session.text("title"))
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .navigationBarLeading) {
                    Button(action: session.close) {
                        Image(systemName: "chevron.backward").font(.headline)
                    }
                    .tint(session.colors.primaryText)
                    .accessibilityLabel(session.text("back"))
                }
            }
            .navigationDestination(for: NativeDinnerRoute.self) { route in
                switch route {
                case .create:
                    NativeDinnerCreate(session: session) { id in
                        if path.last == .create { path = [.detail(id)] }
                    }
                case .detail(let id):
                    NativeDinnerDetail(session: session, id: id) {
                        if path.last == .detail(id) { path.removeAll() }
                    }
                }
            }
        }
        .nativeThemeColors(session.colors)
        .onChange(of: path) { _, current in
            onAtRoot(current.isEmpty)
            if current.isEmpty { revision += 1 }
        }
    }
}

private struct NativeDinnerSummary: View {
    let dinner: NativeDinner

    var body: some View {
        VStack(alignment: .leading, spacing: FM.Space.s1) {
            Text([dinner.start.map(dinnerDateText) ?? dinner.timeLabel, dinner.placeLabel].joined(separator: " · "))
                .font(.subheadline)
            Text(dinner.status).font(.footnote)
        }
        .foregroundStyle(.secondary)
    }
}

private struct NativeDinnerList: View {
    let session: NativeDinnerSession
    let revision: Int
    let onCreate: () -> Void
    let onDetail: (Int) -> Void
    @State private var query = ""
    @State private var includeEnded = false
    @State private var items: [NativeDinner] = []
    @State private var nextOffset = 0
    @State private var offset = 0
    @State private var error = ""
    @State private var loading = true
    @State private var hasMore = false
    @State private var retry = 0
    @State private var debounceQuery = false
    @FocusState private var searchFocused: Bool

    private struct Request: Equatable {
        let query: String
        let includeEnded: Bool
        let revision: Int
        let offset: Int
        let retry: Int
        let debounceQuery: Bool
    }

    var body: some View {
        let request = Request(query: query, includeEnded: includeEnded, revision: revision,
                              offset: offset, retry: retry, debounceQuery: debounceQuery)
        ScrollView {
            LazyVStack(alignment: .leading, spacing: FM.Space.s3) {
                HStack(spacing: FM.Space.s2) {
                    Button(session.text("create"), action: onCreate)
                        .modifier(NativeDinnerPrimaryButton())
                    Spacer(minLength: 0)
                    HStack(spacing: FM.Space.s2) {
                        Image(systemName: "magnifyingglass").foregroundStyle(.secondary).accessibilityHidden(true)
                        TextField(session.text("search"), text: Binding(get: { query }, set: { text in
                            query = text
                            offset = 0
                            debounceQuery = true
                        }))
                            .focused($searchFocused)
                            .submitLabel(.search)
                            .onSubmit(submitSearch)
                    }
                    .padding(.horizontal, FM.Space.s3)
                    .frame(minHeight: 44)
                    .background(FM.bgSurface, in: Capsule())
                    .overlay { Capsule().strokeBorder(FM.border) }
                    .frame(maxWidth: 320)
                    Button(action: submitSearch) {
                        Image(systemName: "magnifyingglass")
                            .font(.system(size: 24, weight: .semibold))
                            .foregroundStyle(session.colors.onPrimary)
                            .frame(width: 44, height: 44)
                            .background(session.colors.primary, in: Circle())
                            .contentShape(Circle())
                    }
                    .buttonStyle(.plain)
                    .accessibilityLabel(session.text("submitSearch"))
                }
                HStack(spacing: FM.Space.s2) {
                    Spacer(minLength: 0)
                    Text(session.text("showEnded")).accessibilityHidden(true)
                    Toggle(session.text("showEnded"), isOn: Binding(get: { includeEnded }, set: { enabled in
                        includeEnded = enabled
                        offset = 0
                        debounceQuery = false
                    }))
                    .labelsHidden()
                    .fixedSize()
                }
                .frame(minHeight: 44)
                ForEach(items) { dinner in
                    VStack(alignment: .leading, spacing: FM.Space.s2) {
                        HStack {
                            Text(dinner.title).font(.headline)
                            if dinner.isPrivate { NativeDinnerPrivateBadge(title: session.text("privateBadge")) }
                            Spacer(minLength: FM.Space.s2)
                            Button(session.text("viewDetail")) { onDetail(dinner.id) }
                                .buttonStyle(.bordered)
                                .controlSize(.large)
                                .fixedSize(horizontal: true, vertical: false)
                        }
                        NativeDinnerSummary(dinner: dinner)
                        if !dinner.description.isEmpty { Text(dinner.description).font(.subheadline) }
                    }
                    .padding(FM.Space.s4)
                    .background(FM.bgSurface, in: RoundedRectangle(cornerRadius: FM.Radius.lg, style: .continuous))
                    .overlay { RoundedRectangle(cornerRadius: FM.Radius.lg, style: .continuous).strokeBorder(FM.border) }
                }
                if loading { ProgressView(session.text("loading")) }
                else if !error.isEmpty {
                    Text(error).foregroundStyle(FM.dangerText)
                    Button(session.text("retry")) { retry += 1 }.buttonStyle(.bordered)
                } else if items.isEmpty {
                    Text(session.text(query.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty ? "empty" : "noResults"))
                        .foregroundStyle(.secondary)
                } else if hasMore {
                    Button(session.text("more")) { offset = nextOffset }.buttonStyle(.bordered)
                }
            }
            .padding(FM.Space.s4)
            .frame(maxWidth: 720)
            .frame(maxWidth: .infinity)
        }
        .scrollDismissesKeyboard(.interactively)
        .nativePageBackground()
        .onChange(of: revision) { _, _ in offset = 0 }
        .task(id: request) { await load(request) }
    }

    private func submitSearch() {
        searchFocused = false
        offset = 0
        debounceQuery = false
        retry += 1
    }

    private func load(_ request: Request) async {
        guard !Task.isCancelled else { return }
        if request.offset == 0 { items = []; hasMore = false }
        loading = true
        error = ""
        do {
            if request.offset == 0 && !request.query.isEmpty && request.debounceQuery {
                try await Task.sleep(for: .milliseconds(250))
            }
            let payload = try await session.request("list", values: ["query": request.query, "includeEnded": request.includeEnded, "offset": request.offset])
            guard !Task.isCancelled else { return }
            let page = (payload["items"] as? [JSObject] ?? []).compactMap(NativeDinner.init)
            let seen = Set(items.map(\.id))
            items += page.filter { !seen.contains($0.id) }
            nextOffset = payload["nextOffset"] as? Int ?? items.count
            hasMore = payload["hasMore"] as? Bool ?? false
        } catch {
            guard !Task.isCancelled, !(error is CancellationError) else { return }
            self.error = session.message(error, fallback: "loadError")
        }
        loading = false
    }
}

private struct NativeDinnerPrimaryButton: ViewModifier {
    var size: ControlSize = .large
    @Environment(\.nativeOnPrimary) private var onPrimary

    func body(content: Content) -> some View {
        content.buttonStyle(.borderedProminent).buttonBorderShape(.capsule)
            .controlSize(size).foregroundStyle(onPrimary)
    }
}

private struct NativeDinnerDateField: View {
    let session: NativeDinnerSession
    let title: String
    @Binding var date: Date?
    @State private var editing = false
    @State private var draft = Date()

    var body: some View {
        HStack {
            Text(title)
            Spacer()
            Button {
                draft = date ?? Date().addingTimeInterval(1800)
                editing = true
            } label: {
                HStack {
                    Text(date.map(dinnerDateText) ?? session.text("pickTime"))
                        .foregroundStyle(date == nil ? .secondary : .primary)
                    Image(systemName: "calendar")
                }
            }.buttonStyle(.plain).accessibilityLabel(title)
        }
        .sheet(isPresented: $editing) {
            NavigationStack {
                Form {
                    DatePicker(title, selection: $draft).datePickerStyle(.graphical)
                    Button(session.text("clearTime")) { date = nil; editing = false }
                }
                .navigationTitle(title).navigationBarTitleDisplayMode(.inline)
                .toolbar {
                    ToolbarItem(placement: .cancellationAction) {
                        Button(session.text("cancel")) { editing = false }
                    }
                    ToolbarItem(placement: .confirmationAction) {
                        Button(session.text("confirm")) { date = draft; editing = false }
                    }
                }
            }.nativeThemeColors(session.colors)
        }
    }
}

private struct NativeDinnerPlaceField: View {
    let session: NativeDinnerSession
    let title: String
    @Binding var place: String
    /// 提案地点：地图选中的站内地点；手改文字后不再关联（程序填入的同名文字保留关联）
    var placeRef: Binding<NativeDinnerPlaceRef?>? = nil
    @State private var picking = false
    @State private var error = ""

    var body: some View {
        HStack {
            TextField(title, text: $place)
                .onChange(of: place) { _, value in
                    if let ref = placeRef?.wrappedValue, value.trimmingCharacters(in: .whitespacesAndNewlines) != ref.name {
                        placeRef?.wrappedValue = nil
                    }
                }
            Button {
                // 先收起键盘：输入框还在编辑时被程序改值，结束编辑会把旧文字写回去
                UIApplication.shared.sendAction(#selector(UIResponder.resignFirstResponder), to: nil, from: nil, for: nil)
                picking = true
                Task { @MainActor in
                    defer { picking = false }
                    do {
                        let payload = try await session.request("pickPlace")
                        if let name = payload["place"] as? String {
                            let id = (payload["placeId"] as? NSNumber)?.intValue ?? 0
                            placeRef?.wrappedValue = id > 0 ? NativeDinnerPlaceRef(id: id, name: name.trimmingCharacters(in: .whitespacesAndNewlines)) : nil
                            place = name
                        }
                    } catch {
                        if !(error is CancellationError) { self.error = session.message(error, fallback: "actionError") }
                    }
                }
            } label: { Image(systemName: "mappin.and.ellipse").frame(minWidth: 44, minHeight: 44) }
                .buttonStyle(.plain).disabled(picking).accessibilityLabel(session.text("pickPlace"))
        }
        .alert(error, isPresented: Binding(get: { !error.isEmpty }, set: { if !$0 { error = "" } })) {
            Button(session.text("back"), role: .cancel) { error = "" }
        }
    }
}

/// QQ 群号与加群链接两栏（创建页与发起人的设置共用）；链接可以整段粘贴「一键加群」生成的代码
private struct NativeDinnerQqFields: View {
    let session: NativeDinnerSession
    @Binding var group: String
    @Binding var link: String

    var body: some View {
        TextField(session.text("qqGroupField"), text: $group).keyboardType(.numberPad)
        TextField(session.text("qqLinkField"), text: $link)
            .textInputAutocapitalization(.never).autocorrectionDisabled().keyboardType(.URL)
    }
}

/// 加群链接的说明与「去生成」（打开 QQ 群官网的一键加群工具）
private struct NativeDinnerQqFooter: View {
    let session: NativeDinnerSession
    @Environment(\.openURL) private var openURL

    var body: some View {
        VStack(alignment: .leading, spacing: FM.Space.s1) {
            Text(session.text("qqLinkHint"))
            if let url = session.qqToolURL {
                Button(session.text("qqLinkTool")) { openURL(url) }.buttonStyle(.borderless).font(.footnote.weight(.semibold))
            }
        }
    }
}

private struct NativeDinnerCreate: View {
    let session: NativeDinnerSession
    let onCreated: (Int) -> Void
    @State private var title = ""
    @State private var description = ""
    @State private var place = ""
    @State private var start: Date?
    @State private var max = ""
    @State private var isPrivate = false
    @State private var qqGroup = ""
    @State private var qqGroupLink = ""
    @State private var acceptProposals = true
    @State private var busy = false
    @State private var error = ""
    @State private var visible = false

    var body: some View {
        Form {
            Section {
                TextField(session.text("titleField"), text: $title)
                NativeDinnerPlaceField(session: session, title: session.text("placeField"), place: $place)
                Toggle(session.text("acceptProposals"), isOn: $acceptProposals)
                NativeDinnerDateField(session: session, title: session.text("timeField"), date: $start)
            }.listRowBackground(FM.bgSurface)
            Section {
                Toggle(session.text("private"), isOn: $isPrivate)
            } footer: {
                Text(session.text("privateHint"))
            }.listRowBackground(FM.bgSurface)
            Section {
                TextField(session.text("max"), text: $max).keyboardType(.numberPad)
                NativeDinnerQqFields(session: session, group: $qqGroup, link: $qqGroupLink)
                TextField(session.text("description"), text: $description, axis: .vertical).lineLimit(3...8)
            } footer: {
                NativeDinnerQqFooter(session: session)
            }.listRowBackground(FM.bgSurface)
            Section {
                Button(session.text(busy ? "saving" : "submit")) {
                    if session.canWrite { Task { await submit() } }
                    else { session.login(create: true) }
                }
                .modifier(NativeDinnerPrimaryButton())
                .disabled(busy || (session.canWrite && title.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty))
                if !error.isEmpty { Text(error).foregroundStyle(FM.dangerText) }
            }.listRowBackground(FM.bgSurface)
        }
        .nativePageBackground()
        .scrollDismissesKeyboard(.interactively)
        .navigationTitle(session.text("create"))
        .navigationBarTitleDisplayMode(.inline)
        .onAppear { visible = true }
        .onDisappear { visible = false }
    }

    private func submit() async {
        guard !busy else { return }
        busy = true
        error = ""
        defer { busy = false }
        do {
            let payload = try await session.request("create", values: ["title": title, "description": description,
                "place": place, "start": nativeDinnerISO(start), "max": max, "acceptProposals": acceptProposals,
                "isPrivate": isPrivate, "qqGroup": qqGroup, "qqGroupLink": qqGroupLink])
            guard let item = payload["item"] as? JSObject, let id = item["id"] as? Int else {
                throw NativeDinnerError(message: "")
            }
            if visible { onCreated(id) }
        } catch {
            if !(error is CancellationError) { self.error = session.message(error, fallback: "actionError") }
        }
    }
}

private struct NativeDinnerDetail: View {
    let session: NativeDinnerSession
    let id: Int
    let onDelete: () -> Void
    @State private var item: NativeDinner?
    @State private var loadError = ""
    @State private var actionError = ""
    @State private var saved = ""
    @State private var revision = 0
    /// 已经按哪一次 revision 填过草稿：页面被盖住再回来时 .task 会重新读取，这时不能覆盖没保存的草稿
    @State private var draftRevision: Int?
    @State private var busy = false
    @State private var confirmDelete = false
    @State private var confirmLeave = false
    @State private var visible = false
    @State private var schedulePlace = ""
    @State private var scheduleTime: Date?
    @State private var places = Array(repeating: "", count: 3)
    @State private var placeRefs: [NativeDinnerPlaceRef?] = Array(repeating: nil, count: 3)
    @State private var proposalTime: Date?
    @State private var selectedMember: NativeDinnerMember?
    @State private var adoptionPending = false
    @State private var adoptionToast: UUID?
    @State private var qqGroupDraft = ""
    @State private var qqLinkDraft = ""
    @State private var confirmMakePublic = false
    @Environment(\.openURL) private var openURL
    @Environment(\.nativePrimaryText) private var primaryText

    var body: some View {
        Form {
            if let item {
                summary(item)
                members(item)
                if !item.isEnded && item.isOrganizer { schedule(item) }
                if !item.isEnded && item.isOrganizer { organizerSettings(item) }
                if !item.isEnded && item.acceptProposals && !item.isOrganizer && item.isJoined { proposal }
                if !item.isEnded && !item.acceptProposals { Text(session.text("proposalsClosed")).foregroundStyle(.secondary) }
                if !saved.isEmpty { Text(saved).foregroundStyle(FM.successText).listRowBackground(FM.bgSurface) }
                Section {
                    if item.canShare { ShareLink(item: item.shareText) { Text(session.text("share")) } }
                    if item.canDelete {
                        Button(session.text("delete"), role: .destructive) { confirmDelete = true }.disabled(busy)
                    }
                } footer: {
                    if item.isPrivate && item.canShare { Text(session.text("privateShareHint")) }
                }.listRowBackground(FM.bgSurface)
            } else if !loadError.isEmpty {
                Text(loadError).foregroundStyle(FM.dangerText).listRowBackground(FM.bgSurface)
                Button(session.text("retry")) { revision += 1 }.listRowBackground(FM.bgSurface)
            } else { ProgressView(session.text("loading")).listRowBackground(FM.bgSurface) }
        }
        .nativePageBackground()
        .scrollDismissesKeyboard(.interactively)
        .navigationTitle(session.text("detail"))
        .navigationBarTitleDisplayMode(.inline)
        .onAppear { visible = true }
        .onDisappear { visible = false }
        .task(id: revision) { await load() }
        .sheet(item: $selectedMember, onDismiss: {
            if adoptionPending { adoptionPending = false; adoptionToast = UUID() }
        }) { member in
            NavigationStack {
                List {
                    if let proposal = member.proposal {
                        if !proposal.places.isEmpty {
                            Section(session.text("places")) {
                                ForEach(Array(proposal.places.enumerated()), id: \.offset) { index, place in
                                    HStack {
                                        // 地图选中的站内地点：店名本身是链接，回地图打开这家店
                                        if let ref = proposal.placeRefs[index] {
                                            Button { selectedMember = nil; session.openPlace(ref.id, dinnerID: id, memberID: member.id) } label: {
                                                Text(place).underline().foregroundStyle(primaryText)
                                            }
                                            .buttonStyle(.borderless)
                                        } else {
                                            Text(place)
                                        }
                                        if item?.isOrganizer == true && item?.isEnded == false {
                                            Spacer()
                                            Button(session.text("usePlace")) { schedulePlace = place; adoptionPending = true; selectedMember = nil }
                                                .modifier(NativeDinnerPrimaryButton(size: .small)).fixedSize()
                                        }
                                    }
                                }
                            }
                        }
                        if !proposal.times.isEmpty {
                            Section(session.text("times")) {
                                ForEach(proposal.times, id: \.self) { time in
                                    HStack {
                                        Text(dinnerDateText(time))
                                        if item?.isOrganizer == true && item?.isEnded == false {
                                            Spacer()
                                            Button(session.text("useTime")) { scheduleTime = time; adoptionPending = true; selectedMember = nil }
                                                .modifier(NativeDinnerPrimaryButton(size: .small)).fixedSize()
                                        }
                                    }
                                }
                            }
                        }
                    }
                }
                .navigationTitle(member.proposalTitle).navigationBarTitleDisplayMode(.inline)
                .toolbar { ToolbarItem(placement: .confirmationAction) { Button(session.text("back")) { selectedMember = nil } } }
            }.nativeThemeColors(session.colors)
        }
        .overlay(alignment: .bottom) {
            if adoptionToast != nil {
                Text(session.text("adopted"))
                    .font(.subheadline).foregroundStyle(FM.textPrimary)
                    .padding(.horizontal, FM.Space.s4).padding(.vertical, FM.Space.s3)
                    .background(.regularMaterial, in: Capsule())
                    .padding(.bottom, FM.Space.s4)
                    .allowsHitTesting(false)
            }
        }
        .task(id: adoptionToast) {
            guard adoptionToast != nil else { return }
            do { try await Task.sleep(for: .seconds(4)) }
            catch { return }
            adoptionToast = nil
        }
        .alert(session.text("confirmDelete"), isPresented: $confirmDelete) {
            Button(session.text("delete"), role: .destructive) { Task { await change("delete") } }
            Button(session.text("cancel"), role: .cancel) {}
        }
        .alert(session.text("confirmMakePublic"), isPresented: $confirmMakePublic) {
            Button(session.text("makePublic")) { Task { await change("makePublic", success: "madePublic") } }
            Button(session.text("cancel"), role: .cancel) {}
        }
        .alert(session.text("confirmLeave"), isPresented: $confirmLeave) {
            Button(session.text("leave"), role: .destructive) { Task { await change("leave") } }
            Button(session.text("cancel"), role: .cancel) {}
        }
        .alert(actionError, isPresented: Binding(get: { !actionError.isEmpty }, set: { if !$0 { actionError = "" } })) {
            Button(session.text("back"), role: .cancel) { actionError = "" }
        }
    }

    private func summary(_ dinner: NativeDinner) -> some View {
        Section {
            VStack(alignment: .leading, spacing: FM.Space.s2) {
                HStack(spacing: FM.Space.s2) {
                    Text(dinner.title).font(.title3.bold()).accessibilityAddTraits(.isHeader)
                    if dinner.isPrivate { NativeDinnerPrivateBadge(title: session.text("privateBadge")) }
                }
                Text(dinner.detailTime + (dinner.start.map(dinnerDateText) ?? dinner.timeLabel)).font(.subheadline)
                Text(dinner.detailPlace).font(.subheadline)
                Text(dinner.detailStatus).font(.footnote).foregroundStyle(.secondary)
                if !dinner.description.isEmpty { Text(nativeDinnerMarkdown(dinner.descriptionMarkdown, fallback: dinner.description)) }
                Text(dinner.participants).foregroundStyle(.secondary)
                if !dinner.qqGroup.isEmpty {
                    HStack(spacing: FM.Space.s2) {
                        LabeledContent(session.text("qqTitle"), value: dinner.qqGroup).font(.subheadline)
                        Button(session.text("qqCopy")) {
                            UIPasteboard.general.string = dinner.qqGroup
                            saved = session.text("qqCopied")
                        }.buttonStyle(.borderless).font(.subheadline)
                        if let link = dinner.qqGroupLink {
                            Button(session.text("qqJoin")) { openURL(link) }.buttonStyle(.borderless).font(.subheadline.weight(.semibold))
                        }
                    }
                }
                if !dinner.contact.isEmpty {
                    LabeledContent(session.text("contactLabel"), value: dinner.contact).font(.subheadline)
                }
            }
            if !dinner.isEnded && !dinner.isOrganizer {
                if dinner.isJoined {
                    Button(session.text("leave")) { confirmLeave = true }.disabled(busy)
                } else if dinner.isFull {
                    Text(session.text("full")).foregroundStyle(.secondary)
                } else {
                    Button(session.text("join")) {
                        if session.canWrite { Task { await change("join") } }
                        else { session.login(dinnerID: id) }
                    }.modifier(NativeDinnerPrimaryButton()).disabled(busy)
                }
            }
        }.listRowBackground(FM.bgSurface)
    }

    private func members(_ dinner: NativeDinner) -> some View {
        Section(session.text("members")) {
            ForEach(dinner.members) { member in
                HStack(spacing: FM.Space.s2) {
                    AsyncImage(url: member.avatar) { image in image.resizable().scaledToFill() } placeholder: {
                        Image(systemName: "person.crop.circle.fill").resizable().foregroundStyle(.secondary)
                    }
                    .frame(width: 40, height: 40).clipShape(Circle())
                    Text(member.name)
                    if member.isOrganizer {
                        Text(session.text("organizer")).font(.caption).foregroundStyle(FM.onEmphasis)
                            .padding(.horizontal, FM.Space.s2).padding(.vertical, FM.Space.s1)
                            .background(FM.organizerBadge, in: Capsule())
                    }
                    Spacer(minLength: 0)
                    if member.proposal != nil {
                        Button(session.text("viewProposal")) { selectedMember = member }.buttonStyle(.borderless)
                    } else if !member.isOrganizer {
                        Text(session.text("noProposal")).font(.caption).foregroundStyle(.secondary)
                    }
                }
            }
        }.listRowBackground(FM.bgSurface)
    }

    @ViewBuilder
    private func schedule(_ dinner: NativeDinner) -> some View {
        Section(session.text("schedule")) {
            NativeDinnerPlaceField(session: session, title: session.text("schedulePlace"), place: $schedulePlace)
            NativeDinnerDateField(session: session, title: session.text("scheduleTime"), date: $scheduleTime)
            Button(session.text(busy ? "saving" : "saveSchedule")) {
                Task { await change("schedule", values: ["place": schedulePlace, "start": nativeDinnerISO(scheduleTime)], success: "scheduleSaved") }
            }.modifier(NativeDinnerPrimaryButton()).disabled(busy)
        }.listRowBackground(FM.bgSurface)
    }

    /// 发起人的 QQ 群与可见范围：改 QQ 群、清除旧联系方式、私密改为公开（不能改回私密）
    private func organizerSettings(_ dinner: NativeDinner) -> some View {
        Section {
            NativeDinnerQqFields(session: session, group: $qqGroupDraft, link: $qqLinkDraft)
            Button(session.text(busy ? "saving" : "qqSave")) {
                Task { await change("qqGroup", values: ["qqGroup": qqGroupDraft, "qqGroupLink": qqLinkDraft], success: "qqSaved") }
            }.disabled(busy)
            if !dinner.contact.isEmpty {
                Button(session.text("clearContact")) { Task { await change("clearContact", success: "contactCleared") } }.disabled(busy)
            }
            if dinner.isPrivate {
                Button(session.text("makePublic")) { confirmMakePublic = true }.disabled(busy)
            }
        } header: {
            Text(session.text("qqTitle"))
        } footer: {
            NativeDinnerQqFooter(session: session)
        }.listRowBackground(FM.bgSurface)
    }

    private var proposal: some View {
        Section(session.text("proposal")) {
            Text(session.text("proposalHint")).font(.footnote).foregroundStyle(.secondary)
            ForEach(places.indices, id: \.self) { index in
                NativeDinnerPlaceField(session: session, title: session.text("proposalPlace\(index + 1)"), place: $places[index],
                                       placeRef: $placeRefs[index])
            }
            NativeDinnerDateField(session: session, title: session.text("proposalTime1"), date: $proposalTime)
            Button(session.text(busy ? "saving" : "saveProposal")) {
                let slots = places.map { $0.trimmingCharacters(in: .whitespacesAndNewlines) }
                let filledPlaces = slots.filter { !$0.isEmpty }
                // 三格原文与地图选中的地点：网页换算成接口的 place_refs（index 为在非空地点里的位置）
                let refs: [[String: Any]] = slots.indices.compactMap { index in
                    guard let ref = placeRefs[index], !slots[index].isEmpty, ref.name == slots[index] else { return nil }
                    return ["index": index, "id": ref.id, "name": slots[index]]
                }
                Task { await change("proposal", values: ["places": filledPlaces, "slots": slots, "placeRefs": refs,
                                                         "times": proposalTime.map { [nativeDinnerISO($0)] } ?? []], success: "proposalSaved") }
            }.modifier(NativeDinnerPrimaryButton()).disabled(busy)
        }.listRowBackground(FM.bgSurface)
    }

    private func apply(_ payload: JSObject, resetDrafts: Bool = true) throws {
        guard let value = payload["item"] as? JSObject, let dinner = NativeDinner(value) else {
            throw NativeDinnerError(message: "")
        }
        item = dinner
        guard resetDrafts else { return }
        qqGroupDraft = dinner.qqGroup
        qqLinkDraft = dinner.qqGroupLinkText
        schedulePlace = dinner.place
        scheduleTime = dinner.start
        let suggestedPlaces = dinner.myProposal?.places ?? []
        let suggestedTimes = dinner.myProposal?.times ?? []
        let suggestedRefs = dinner.myProposal?.placeRefs ?? [:]
        places = (0..<3).map { $0 < suggestedPlaces.count ? suggestedPlaces[$0] : "" }
        placeRefs = (0..<3).map { suggestedRefs[$0] }
        proposalTime = suggestedTimes.first
    }

    private func load() async {
        loadError = ""
        do {
            let payload = try await session.request("detail", values: ["dinnerId": id])
            guard !Task.isCancelled else { return }
            // 首次读取与点重试时填草稿；页面重新出现时的读取只更新详情，保留正在填的地点和时间
            let loadRevision = revision
            try apply(payload, resetDrafts: draftRevision != loadRevision)
            draftRevision = loadRevision
            await reopenPendingProposal()
        } catch {
            if !Task.isCancelled && !(error is CancellationError) { loadError = session.message(error, fallback: "loadError") }
        }
    }

    /// 从提案里的地点回来：详情读完、整页弹出动画结束后重新打开那份提案（只一次；提案已撤回就不开）
    private func reopenPendingProposal() async {
        guard session.hasPendingProposal(for: id) else { return }
        await session.waitUntilPresented()
        guard !Task.isCancelled, let memberID = session.takePendingProposal(for: id),
              let member = item?.members.first(where: { $0.id == memberID && $0.proposal != nil }) else { return }
        selectedMember = member
    }

    private func change(_ action: String, values: [String: Any] = [:], success: String? = nil) async {
        guard !busy else { return }
        busy = true
        saved = ""
        defer { busy = false }
        var input = values
        input["dinnerId"] = id
        do {
            let payload = try await session.request(action, values: input)
            guard visible else { return }
            if action == "delete" { onDelete() }
            else { try apply(payload, resetDrafts: action != "acceptProposals") }
            if let success { saved = session.text(success) }
        } catch {
            if !(error is CancellationError) { actionError = session.message(error, fallback: "actionError") }
        }
    }
}
