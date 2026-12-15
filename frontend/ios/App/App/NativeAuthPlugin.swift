import Capacitor
import SafariServices
import SwiftUI
import UIKit
import WebKit

/// 登录、注册、找回密码的原生 SwiftUI 页（网页侧：src/platform/nativeAuth.js、src/auth/useNativeAuth.js）。
///
/// open(快照，含 update 的字段) -> { id, action: "cancel" }；登录成功由网页调用 close 收起。
/// respond({ id, requestId, ok, cancelled, message, fields, retryAfter, username?, sent? }) -> {}
/// update({ id, challenge?, groupUnavailable?, slow?, dark? 和主题色, group? }) -> {}   challenge 为空对象表示没有进行中的群内验证
/// 事件 authEvent：{ id, type, requestId?, values }，type 见 NativeAuthModel.request；dropQQ、cancel 没有回执
///
/// 请求、QQ 验证状态、草稿和通行凭证都在网页层，这里只收集输入、显示结果。文案由网页下发（i18n）。
/// 注册一页一件事：加群 → 名字 → QQ → 手机 → 密码，通过才到下一页，页序和规则与网页的 RegisterSteps.jsx 相同。
@objc(NativeAuthPlugin)
public class NativeAuthPlugin: CAPPlugin, CAPBridgedPlugin {
    public let identifier = "NativeAuthPlugin"
    public let jsName = "NativeAuth"
    public let pluginMethods: [CAPPluginMethod] = [
        CAPPluginMethod(name: "open", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "close", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "respond", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "update", returnType: CAPPluginReturnPromise)
    ]
    private var host: UIViewController?
    private var pending: CAPPluginCall?
    private var requestID: String?
    private var model: NativeAuthModel?
    private var finishing = false
    private var presenting = false
    private var queuedAnimated: Bool?
    private var closeCompletions: [() -> Void] = []
    private var loadingObservation: NSKeyValueObservation?

    public override func load() {
        loadingObservation = bridge?.webView?.observe(\.isLoading, options: [.new]) { [weak self] view, _ in
            if view.isLoading { self?.finish(animated: false) }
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
            let model = NativeAuthModel(call: call) { [weak self] payload in
                guard let self, let id = self.requestID else { return }
                var data = payload
                data["id"] = id
                self.notifyListeners("authEvent", data: data)
            }
            let host = UIHostingController(rootView: NativeAuthView(model: model))
            // iPad 用居中的系统表单，键盘和分屏交给系统适配。只允许页内返回 / 关闭，避免点到地图丢失注册进度。
            // 地图和网页留在下面继续运行（群内验证靠网页定时查询）。
            if presenter.traitCollection.userInterfaceIdiom == .pad {
                host.modalPresentationStyle = .formSheet
                host.preferredContentSize = CGSize(width: 504, height: 640)
                host.isModalInPresentation = true
            } else {
                host.modalPresentationStyle = .overFullScreen
            }
            host.modalPresentationCapturesStatusBarAppearance = true
            host.overrideUserInterfaceStyle = model.dark ? .dark : .light
            host.view.backgroundColor = FM.UI.bgBase
            model.onClose = { [weak self] in self?.finish() }
            model.onOpenLink = { [weak host, weak model] url in
                guard let host, host.presentedViewController == nil else { return }
                let safari = SFSafariViewController(url: url)
                if let tint = model?.colors.primary { safari.preferredControlTintColor = UIColor(tint) }
                host.present(safari, animated: !UIAccessibility.isReduceMotionEnabled)
            }
            self.model = model
            self.host = host
            self.pending = call
            self.requestID = id
            self.presenting = true
            presenter.present(host, animated: !UIAccessibility.isReduceMotionEnabled) { [weak self] in
                guard let self else { return }
                self.presenting = false
                if let animated = self.queuedAnimated {
                    self.queuedAnimated = nil
                    self.finish(animated: animated)
                }
            }
        }
    }

    @objc func close(_ call: CAPPluginCall) {
        DispatchQueue.main.async {
            guard call.getString("id") == self.requestID else { call.resolve(); return }
            self.finish(animated: call.getBool("animated", false)) { call.resolve() }
        }
    }

    @objc func respond(_ call: CAPPluginCall) {
        DispatchQueue.main.async {
            defer { call.resolve() }
            guard let id = call.getString("id"), id == self.requestID,
                  let requestId = call.getString("requestId") else { return }
            self.model?.finishRequest(requestId, NativeAuthReply(call: call))
        }
    }

    @objc func update(_ call: CAPPluginCall) {
        DispatchQueue.main.async {
            defer { call.resolve() }
            guard let id = call.getString("id"), id == self.requestID else { return }
            self.model?.apply(call)
            if let dark = call.getBool("dark") { self.host?.overrideUserInterfaceStyle = dark ? .dark : .light }
        }
    }

    private func finish(animated: Bool = true, completion: (() -> Void)? = nil) {
        guard let host else { completion?(); return }
        if let completion { closeCompletions.append(completion) }
        guard !finishing else { return }
        if presenting { queuedAnimated = animated; return }
        finishing = true
        let call = pending
        let id = requestID
        model?.stop()
        host.view.endEditing(true)
        let complete = { [weak self] in
            self?.host = nil
            self?.pending = nil
            self?.requestID = nil
            self?.model = nil
            self?.finishing = false
            call?.resolve(["id": id ?? "", "action": "cancel"])
            let completions = self?.closeCompletions ?? []
            self?.closeCompletions.removeAll()
            completions.forEach { $0() }
        }
        // 从父控制器关闭：协议的 Safari 视图还在上面时一并收起
        if let presenter = host.presentingViewController {
            presenter.dismiss(animated: animated && !UIAccessibility.isReduceMotionEnabled, completion: complete)
        } else {
            complete()
        }
    }
}

// MARK: - 状态

/// 网页对一次请求的回执
struct NativeAuthReply {
    let ok: Bool
    let cancelled: Bool
    let message: String
    let fields: [String]
    let retryAfter: Int
    let username: String?
    let resendAfter: Int

    init(call: CAPPluginCall) {
        ok = call.getBool("ok", false)
        cancelled = call.getBool("cancelled", false)
        message = String((call.getString("message") ?? "").prefix(300))
        fields = call.getArray("fields", String.self) ?? []
        retryAfter = call.getInt("retryAfter") ?? 0
        username = call.getString("username")
        resendAfter = ((call.getObject("sent") ?? [:])["resendAfter"] as? NSNumber)?.intValue ?? 0
    }

    /// 网页一直没有回应（页面重新加载等）
    init(timeout message: String) {
        ok = false
        cancelled = false
        self.message = message
        fields = []
        retryAfter = 0
        username = nil
        resendAfter = 0
    }
}

final class NativeAuthModel: ObservableObject {
    /// login 是根页；注册五页；找回密码两页
    enum Page: Hashable {
        case login, group, name, qq, phone, password, resetQQ, resetPassword
    }

    struct Region: Identifiable, Hashable {
        let id: String
        let code: String
        let label: String
    }

    struct Link {
        let title: String
        let url: URL
    }

    /// 二维码：网页内置的图片，或后端配置的图片地址
    enum QRCode {
        case image(UIImage)
        case remote(URL)
    }

    struct Community {
        let name: String
        let number: String
        let joinURL: URL?
        let qrLight: QRCode?
        let qrDark: QRCode?
    }

    struct Challenge: Equatable {
        let qq: String
        let status: String
        let command: String
        let groupLabel: String
    }

    /// 出错原因只显示在它所属的那一页；fields 是标红的输入框。inputs 是当时填的内容，改动以后不再显示
    struct Notice: Equatable {
        let page: Page
        let text: String
        let fields: [String]
        let inputs: [String]
    }

    private struct Cooldown {
        var key = ""
        var until = Date.distantPast
    }

    static let registerPages: [Page] = [.group, .name, .qq, .phone, .password]

    @Published var path: [Page] = []
    @Published var username = ""
    @Published var password = ""
    @Published var confirmPassword = ""
    @Published var qq = ""
    @Published var directCode = ""
    @Published var countryCode: String
    @Published var customCountry = false
    @Published var phone = ""
    @Published var phoneCode = ""
    @Published var agreed = false
    @Published private(set) var challenge: Challenge?
    @Published private(set) var groupUnavailable = false
    @Published private(set) var community = Community(name: "", number: "", joinURL: nil, qrLight: nil, qrDark: nil)
    @Published private(set) var slow = false
    /// 进行中的请求类型（与 authEvent 的 type 相同）
    @Published private(set) var pending: String?
    @Published private var lastNotice: Notice?
    /// 私信验证码发到了哪个 QQ、短信发到了哪个号码；换了号码就要重新获取
    @Published private var directSentTo = ""
    @Published private var phoneSentTo = ""
    @Published private var tick = Date()

    @Published private(set) var colors: NativeThemeColors

    let dark: Bool
    let regions: [Region]
    let terms: Link?
    let privacy: Link?
    let codeLength: Int
    let qqLength: Int
    let passwordLength: Int
    var onClose: (() -> Void)?
    var onOpenLink: ((URL) -> Void)?

    private let defaultCountryCode: String
    private let labels: [String: String]
    private let send: ([String: Any]) -> Void
    private var active: (id: String, timeout: DispatchWorkItem, completion: (NativeAuthReply) -> Void)?
    /// 已通过检查的住民名、已核对过的短信码、最近提交核对的短信码
    private var checkedName = ""
    private var phoneProof = ""
    private var triedPhoneCode = ""
    private var qqCooldown = Cooldown()
    private var phoneCooldown = Cooldown()
    private var ticker: Timer?

    init(call: CAPPluginCall, send: @escaping ([String: Any]) -> Void) {
        self.send = send
        dark = call.getBool("dark", false)
        colors = NativeAuthModel.themeColors(call)
        regions = (call.getArray("regions", JSObject.self) ?? []).compactMap { item in
            guard let id = item["id"] as? String, let code = item["code"] as? String, !code.isEmpty else { return nil }
            return Region(id: id, code: code, label: item["label"] as? String ?? id)
        }
        let country = call.getString("countryCode") ?? "86"
        defaultCountryCode = country
        countryCode = country
        var links: [String: Link] = [:]
        for item in call.getArray("links", JSObject.self) ?? [] {
            guard let id = item["id"] as? String, let title = item["title"] as? String,
                  let url = URL(string: item["url"] as? String ?? ""), url.scheme == "https" else { continue }
            links[id] = Link(title: title, url: url)
        }
        terms = links["terms"]
        privacy = links["privacy"]
        let limits = call.getObject("limits") ?? [:]
        codeLength = (limits["code"] as? NSNumber)?.intValue ?? 6
        qqLength = (limits["qq"] as? NSNumber)?.intValue ?? 15
        passwordLength = (limits["password"] as? NSNumber)?.intValue ?? 128
        var labels: [String: String] = [:]
        for (key, value) in call.getObject("labels") ?? [:] {
            if let text = value as? String { labels[key] = text }
        }
        self.labels = labels
        // 切去 QQ 时 App 被系统回收过：直接回到「验证 QQ」，群内验证的当前状态也在快照里
        if let draft = call.getObject("draft"), let name = draft["username"] as? String, let number = draft["qq"] as? String {
            username = name
            checkedName = name
            qq = number
            agreed = true
            path = [.group, .name, .qq]
        }
        apply(call)
    }

    private static func themeColors(_ call: CAPPluginCall) -> NativeThemeColors {
        NativeThemeColors(primary: call.getString("primary"), secondary: call.getString("secondary"),
                          onPrimary: call.getString("onPrimary"), primaryText: call.getString("primaryText"))
    }

    private static func qrCode(_ value: Any?) -> QRCode? {
        guard let text = value as? String, !text.isEmpty else { return nil }
        if text.hasPrefix("https://") { return URL(string: text).map { QRCode.remote($0) } }
        return Data(base64Encoded: text).flatMap { UIImage(data: $0) }.map { QRCode.image($0) }
    }

    private static func joinURL(_ value: Any?) -> URL? {
        guard let text = value as? String, let url = URL(string: text), url.scheme == "https",
              ["qm.qq.com", "qun.qq.com"].contains(url.host ?? "") else { return nil }
        return url
    }

    /// 网页下发的文案；缺失时用中文兜底
    func text(_ key: String, _ fallback: String) -> String {
        guard let value = labels[key], !value.isEmpty else { return fallback }
        return value
    }

    var qqNumber: String { qq.trimmingCharacters(in: .whitespaces) }
    /// 只认和输入框里同一个 QQ 号的群内验证
    var currentChallenge: Challenge? { challenge?.qq == qqNumber ? challenge : nil }
    var qqVerified: Bool { currentChallenge?.status == "verified" }
    var directSent: Bool { !directSentTo.isEmpty && directSentTo == qqNumber }
    private var phoneKey: String { "\(countryCode) \(phone.asciiDigits)" }
    var phoneSent: Bool { !phoneSentTo.isEmpty && phoneSentTo == phoneKey }
    var qqWait: Int { remaining(qqCooldown, key: qqNumber) }
    var phoneWait: Int { remaining(phoneCooldown, key: phoneKey) }

    private var inputs: [String] {
        [username, password, confirmPassword, qq, directCode, countryCode, phone, phoneCode, agreed ? "agreed" : ""]
    }
    var notice: Notice? { lastNotice?.inputs == inputs ? lastNotice : nil }

    func isInvalid(_ field: String, on page: Page) -> Bool {
        notice?.page == page && notice?.fields.contains(field) == true
    }

    // MARK: 网页推送与请求

    func apply(_ call: CAPPluginCall) {
        if let value = call.getObject("challenge") {
            let status = value["status"] as? String ?? ""
            challenge = status.isEmpty ? nil : Challenge(qq: value["qq"] as? String ?? "", status: status,
                                                         command: value["command"] as? String ?? "",
                                                         groupLabel: value["groupLabel"] as? String ?? "")
        }
        if let value = call.getBool("groupUnavailable") { groupUnavailable = value }
        if let value = call.getObject("group") {
            community = Community(name: value["name"] as? String ?? "", number: value["number"] as? String ?? "",
                                  joinURL: Self.joinURL(value["joinURL"]),
                                  qrLight: Self.qrCode(value["qrLight"]), qrDark: Self.qrCode(value["qrDark"]))
        }
        if let value = call.getBool("slow") { slow = value }
        if call.getString("primary") != nil { colors = Self.themeColors(call) }
    }

    /// 同一时间只有一个请求。各动作的超时由网页负责（最长 25 秒），这里只兜底网页没有回应的情况
    private func request(_ type: String, _ values: [String: Any], completion: @escaping (NativeAuthReply) -> Void) {
        guard active == nil else { return }
        let id = UUID().uuidString
        let timeout = DispatchWorkItem { [weak self] in
            guard let self else { return }
            self.finishRequest(id, NativeAuthReply(timeout: self.text("timeout", "请求超时，请检查网络后重试")))
        }
        active = (id, timeout, completion)
        pending = type
        lastNotice = nil
        send(["type": type, "requestId": id, "values": values])
        DispatchQueue.main.asyncAfter(deadline: .now() + 60, execute: timeout)
    }

    func finishRequest(_ id: String, _ reply: NativeAuthReply) {
        guard let current = active, current.id == id else { return }
        current.timeout.cancel()
        active = nil
        pending = nil
        if !reply.cancelled { current.completion(reply) }
    }

    func cancelRequest() {
        guard let current = active else { return }
        current.timeout.cancel()
        active = nil
        pending = nil
        slow = false
        send(["type": "cancel"])
    }

    func stop() {
        active?.timeout.cancel()
        active = nil
        ticker?.invalidate()
    }

    private func show(_ text: String, fields: [String], on page: Page) {
        lastNotice = Notice(page: page, text: text, fields: fields, inputs: inputs)
    }

    /// 被拒的那一项不再算通过：住民名、短信码重新检查；私信验证码清空，主按钮换回「重新获取」
    private func fail(_ reply: NativeAuthReply, on page: Page) {
        if reply.fields.contains("username") { checkedName = "" }
        if reply.fields.contains("phone") || reply.fields.contains("phoneCode") { phoneProof = "" }
        if reply.fields.contains("code") { directCode = "" }
        show(reply.message, fields: reply.fields, on: page)
    }

    // MARK: 翻页

    /// 左上角按钮：根页关闭，其余回上一页（注册第一页回到登录）
    func back() {
        guard pending != "register", pending != "resetPassword" else { return }
        if path.isEmpty { onClose?() } else { path.removeLast() }
    }

    /// 页面栈变短（点返回、左边缘侧滑）：取消还在路上的请求；回到登录页就清空整张表单
    func pathChanged(from old: [Page], to new: [Page]) {
        guard new.count < old.count else { return }
        if active != nil { cancelRequest() }
        guard new.isEmpty else { return }
        if challenge != nil { send(["type": "dropQQ"]) }
        challenge = nil
        // 从找回密码回来时，登录框里填的住民名还在
        if old.first == .group { username = "" }
        password = ""
        confirmPassword = ""
        qq = ""
        directCode = ""
        directSentTo = ""
        agreed = false
        checkedName = ""
        phone = ""
        countryCode = defaultCountryCode
        customCountry = false
        resetPhoneCode()
        lastNotice = nil
    }

    func startRegister() {
        password = ""
        username = ""
        lastNotice = nil
        path = [.group]
    }

    func startReset() {
        password = ""
        lastNotice = nil
        path = [.resetQQ]
    }

    /// 提交失败时回到要改的那一页；几个字段都错时取最前面的一页
    private func showRegisterFailure(_ reply: NativeAuthReply, from page: Page) {
        let pageOf: [String: Page] = ["username": .name, "qq": .qq, "code": .qq, "phone": .phone, "phoneCode": .phone,
                                      "password": .password, "confirmPassword": .password]
        let indexes = reply.fields.compactMap { pageOf[$0] }.compactMap { Self.registerPages.firstIndex(of: $0) }
        let target = indexes.min().map { Self.registerPages[$0] } ?? page
        if target != page, let index = Self.registerPages.firstIndex(of: target) {
            path = Array(Self.registerPages.prefix(index + 1))
        }
        fail(reply, on: target)
    }

    // MARK: 输入变化

    func qqChanged() {
        guard challenge?.qq != qqNumber else { return }
        if challenge != nil { send(["type": "dropQQ"]) }
        challenge = nil
        directCode = ""
        resetPhoneCode()
    }

    /// 粘贴完整国际号码（+852 6123 4567）时自动切到对应区号；换了号码或区号要重新获取短信
    func phoneChanged() {
        let typed = phone.trimmingCharacters(in: .whitespaces)
        if typed.hasPrefix("+") || typed.hasPrefix("00") {
            let digits = String(typed.drop(while: { $0 == "+" || $0 == "0" })).asciiDigits
            let matches = regions.filter { digits.hasPrefix($0.code) && digits.count > $0.code.count }
            if let region = matches.max(by: { $0.code.count < $1.code.count }) {
                customCountry = false
                countryCode = region.code
                phone = String(digits.dropFirst(region.code.count))
                return
            }
        }
        if !phoneSentTo.isEmpty && phoneSentTo != phoneKey { resetPhoneCode() }
    }

    private func resetPhoneCode() {
        phoneSentTo = ""
        phoneCode = ""
        phoneProof = ""
        triedPhoneCode = ""
    }

    /// 只留数字；刚填满一个没提交过的码时返回 true，同一个错码不会自动提交第二次
    func phoneCodeChanged() -> Bool {
        let digits = String(phoneCode.asciiDigits.prefix(codeLength))
        if digits != phoneCode { phoneCode = digits; return false }
        return digits.count == codeLength && digits != triedPhoneCode
    }

    // MARK: 动作

    func login() {
        request("login", ["username": username, "password": password]) { [weak self] reply in
            if !reply.ok { self?.fail(reply, on: .login) }
        }
    }

    /// 没勾选协议时留在这一页，返回 false
    func submitGroup() -> Bool {
        guard agreed else {
            show(text("agreeRequired", "请先阅读并勾选同意用户协议和隐私权政策"), fields: ["terms"], on: .group)
            return false
        }
        path.append(.name)
        return true
    }

    func submitName() {
        if !checkedName.isEmpty, username.trimmingCharacters(in: .whitespacesAndNewlines) == checkedName {
            path.append(.qq)
            return
        }
        request("checkUsername", ["username": username]) { [weak self] reply in
            guard let self else { return }
            guard reply.ok, let name = reply.username else { self.fail(reply, on: .name); return }
            self.username = name
            self.checkedName = name
            self.path.append(.qq)
        }
    }

    func startQQ(on page: Page) {
        let number = qqNumber
        let reset = page == .resetQQ
        request("startQQ", ["qq": number, "purpose": reset ? "reset_password" : "register", "username": reset ? "" : checkedName]) { [weak self] reply in
            guard let self else { return }
            if reply.retryAfter > 0 { self.qqCooldown = self.startCooldown(number, seconds: reply.retryAfter) }
            guard reply.ok else { self.fail(reply, on: page); return }
            guard reply.resendAfter > 0 else { return }
            self.directSentTo = number
            self.qqCooldown = self.startCooldown(number, seconds: reply.resendAfter)
        }
    }

    func copyAndOpenGroup() {
        guard let command = currentChallenge?.command else { return }
        UIPasteboard.general.string = command
        openGroup()
    }

    /// 直接打开 QQ 里的群资料卡。加群链接（qm.qq.com）会被 QQ 当作二维码来识别，只在没装 QQ 时用；
    /// canOpenURL 要在 Info.plist 的 LSApplicationQueriesSchemes 里登记 mqqapi
    func openGroup() {
        let number = community.number.asciiDigits
        if !number.isEmpty,
           let card = URL(string: "mqqapi://card/show_pslcard?src_type=app&version=1&uin=\(number)&card_type=group&wSourceSubID=1027"),
           UIApplication.shared.canOpenURL(card) {
            UIApplication.shared.open(card)
        } else if let url = community.joinURL {
            UIApplication.shared.open(url)
        }
    }

    private var phoneValues: [String: Any] {
        ["qq": qqNumber, "code": directCode, "countryCode": countryCode, "phone": phone]
    }

    func sendPhoneCode() {
        let key = phoneKey
        request("sendPhoneCode", phoneValues) { [weak self] reply in
            guard let self else { return }
            if reply.retryAfter > 0 { self.phoneCooldown = self.startCooldown(key, seconds: reply.retryAfter) }
            guard reply.ok else { self.showRegisterFailure(reply, from: .phone); return }
            self.resetPhoneCode()
            self.phoneSentTo = key
            self.phoneCooldown = self.startCooldown(key, seconds: reply.resendAfter)
        }
    }

    func submitPhone() {
        let code = phoneCode
        if !phoneProof.isEmpty, phoneProof == code { path.append(.password); return }
        triedPhoneCode = code
        request("verifyPhone", phoneValues.merging(["phoneCode": code]) { $1 }) { [weak self] reply in
            guard let self else { return }
            guard reply.ok else { self.showRegisterFailure(reply, from: .phone); return }
            self.phoneProof = code
            // 核对途中又改了验证码：留在这一页
            if self.phoneCode == code { self.path.append(.password) }
        }
    }

    func register() {
        let values = phoneValues.merging([
            "phoneCode": phoneCode, "username": username, "password": password, "confirmPassword": confirmPassword
        ]) { $1 }
        request("register", values) { [weak self] reply in
            guard let self, !reply.ok else { return }
            self.showRegisterFailure(reply, from: .password)
        }
    }

    func resetPassword() {
        request("resetPassword", ["qq": qqNumber, "code": directCode, "password": password, "confirmPassword": confirmPassword]) { [weak self] reply in
            guard let self, !reply.ok else { return }
            let backToQQ = reply.fields.contains("qq") || reply.fields.contains("code")
            if backToQQ { self.path = [.resetQQ] }
            self.fail(reply, on: backToQQ ? .resetQQ : .resetPassword)
        }
    }

    // MARK: 倒计时（按截止时间算，切到 QQ 再回来也是准的）

    private func remaining(_ cooldown: Cooldown, key: String) -> Int {
        guard !key.isEmpty, cooldown.key == key else { return 0 }
        return max(0, Int(cooldown.until.timeIntervalSince(tick).rounded(.up)))
    }

    private func startCooldown(_ key: String, seconds: Int) -> Cooldown {
        tick = Date()
        ticker?.invalidate()
        ticker = Timer.scheduledTimer(withTimeInterval: 1, repeats: true) { [weak self] timer in
            guard let self else { timer.invalidate(); return }
            self.tick = Date()
            if max(self.qqCooldown.until, self.phoneCooldown.until) < self.tick { timer.invalidate() }
        }
        return Cooldown(key: key, until: Date().addingTimeInterval(TimeInterval(seconds)))
    }
}

// MARK: - 页面

private struct NativeAuthView: View {
    @ObservedObject var model: NativeAuthModel

    var body: some View {
        NavigationStack(path: $model.path) {
            AuthLoginPage(model: model)
                .navigationDestination(for: NativeAuthModel.Page.self) { page in
                    destination(page)
                }
        }
        .nativeThemeColors(model.colors)
        .onChange(of: model.path) { old, new in model.pathChanged(from: old, to: new) }
    }

    @ViewBuilder private func destination(_ page: NativeAuthModel.Page) -> some View {
        switch page {
        case .login: EmptyView()
        case .group: AuthGroupPage(model: model)
        case .name: AuthNamePage(model: model)
        case .qq: AuthQQPage(model: model, page: .qq)
        case .phone: AuthPhonePage(model: model)
        case .password: AuthPasswordPage(model: model, page: .password)
        case .resetQQ: AuthQQPage(model: model, page: .resetQQ)
        case .resetPassword: AuthPasswordPage(model: model, page: .resetPassword)
        }
    }
}

/// 底部主按钮：总是当前这一页的下一个动作
private struct AuthAction {
    let title: String
    var enabled = true
    let run: () -> Void
}

extension String {
    /// 只留 0–9（isNumber 还包括全角和中文数字）
    fileprivate var asciiDigits: String { filter { $0.isASCII && $0.isNumber } }
}

/// 每一页的骨架：左上角无边框按钮、进度条（只有注册有）、标题、内容、底部主按钮（键盘弹出时在键盘上方）
private struct AuthPageLayout<Content: View, Footer: View>: View {
    @ObservedObject var model: NativeAuthModel
    let page: NativeAuthModel.Page
    let title: String
    let action: AuthAction
    let content: Content
    let footer: Footer

    init(model: NativeAuthModel, page: NativeAuthModel.Page, title: String, action: AuthAction,
         @ViewBuilder content: () -> Content, @ViewBuilder footer: () -> Footer) {
        self.model = model
        self.page = page
        self.title = title
        self.action = action
        self.content = content()
        self.footer = footer()
    }

    private var step: Int? { NativeAuthModel.registerPages.firstIndex(of: page).map { $0 + 1 } }
    private var closes: Bool { page == .login || page == .group }
    private var submitting: Bool { model.pending == "register" || model.pending == "resetPassword" }

    var body: some View {
        VStack(spacing: 0) {
            header
            ScrollView {
                VStack(alignment: .leading, spacing: 12) {
                    Text(title)
                        .font(.title.weight(.bold))
                        .padding(.top, 8)
                        .padding(.bottom, 4)
                        .accessibilityAddTraits(.isHeader)
                    content
                    status
                }
                .frame(maxWidth: .infinity, alignment: .leading)
                .padding(16)
            }
            .scrollBounceBehavior(.basedOnSize)
            .scrollDismissesKeyboard(.interactively)
        }
        .background(FM.bgBase.ignoresSafeArea())
        .safeAreaInset(edge: .bottom, spacing: 0) { bottom }
        .toolbar(.hidden, for: .navigationBar)
        .background(AuthBackSwipe(enabled: !submitting))
    }

    private var header: some View {
        VStack(alignment: .leading, spacing: 4) {
            Button { model.back() } label: {
                Image(systemName: closes ? "xmark" : "chevron.backward")
                    .font(.system(size: 18, weight: .semibold))
                    .frame(width: 44, height: 44)
                    .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .disabled(submitting)
            .accessibilityLabel(Text(closes ? model.text("close", "关闭") : model.text("back", "返回")))
            // 44 的按钮里图标约 18 宽，这样图标与下面的内容左对齐
            .padding(.leading, 3)
            if let step { progress(step) }
        }
        // 没有进度条的页（登录、找回密码）也要占满整行，否则按钮会跑到中间
        .frame(maxWidth: .infinity, alignment: .leading)
        .padding(.top, 4)
    }

    private func progress(_ step: Int) -> some View {
        let total = NativeAuthModel.registerPages.count
        return Capsule()
            .fill(FM.border)
            .frame(height: 4)
            .overlay(alignment: .leading) {
                GeometryReader { proxy in
                    Capsule()
                        .fill(model.colors.primary)
                        .frame(width: proxy.size.width * CGFloat(step) / CGFloat(total))
                }
            }
            .padding(.horizontal, 16)
            .accessibilityElement()
            .accessibilityLabel(Text(model.text("progress", "登记进度")))
            .accessibilityValue(Text("\(step) / \(total)"))
    }

    @ViewBuilder private var status: some View {
        // 没勾选协议的提示在勾选那一行的上面（AuthGroupPage）
        if page != .group { AuthNoticeText(model: model, page: page) }
        if model.slow, model.pending != nil {
            HStack(spacing: 8) {
                Text(model.text("slow", "连接较慢，你可以取消后重试。"))
                    .foregroundStyle(.secondary)
                Spacer(minLength: 8)
                Button(model.text("cancelRequest", "取消请求")) { model.cancelRequest() }
                    .fontWeight(.semibold)
                    .buttonStyle(AuthTextButtonStyle(color: model.colors.primaryText))
            }
            .font(.footnote)
        }
    }

    private var bottom: some View {
        VStack(spacing: 12) {
            footer
            Button(action: action.run) {
                ZStack {
                    Text(action.title).opacity(model.pending == nil ? 1 : 0)
                    if model.pending != nil { ProgressView().tint(model.colors.onPrimary) }
                }
            }
            .buttonStyle(AuthPrimaryButtonStyle(colors: model.colors))
            .disabled(!action.enabled || model.pending != nil)
        }
        .padding(.horizontal, 16)
        .padding(.top, 8)
        .padding(.bottom, 16)
        .background(FM.bgBase)
    }
}

extension AuthPageLayout where Footer == EmptyView {
    init(model: NativeAuthModel, page: NativeAuthModel.Page, title: String, action: AuthAction,
         @ViewBuilder content: () -> Content) {
        self.init(model: model, page: page, title: title, action: action, content: content, footer: { EmptyView() })
    }
}

private struct AuthNoticeText: View {
    @ObservedObject var model: NativeAuthModel
    let page: NativeAuthModel.Page

    var body: some View {
        if let notice = model.notice, notice.page == page, !notice.text.isEmpty {
            Text(notice.text)
                .font(.footnote)
                .foregroundStyle(FM.dangerText)
                .fixedSize(horizontal: false, vertical: true)
                .frame(maxWidth: .infinity, alignment: .leading)
        }
    }
}

private struct AuthPrimaryButtonStyle: ButtonStyle {
    let colors: NativeThemeColors
    @Environment(\.isEnabled) private var isEnabled

    func makeBody(configuration: Configuration) -> some View {
        configuration.label
            .font(.headline)
            .foregroundStyle(colors.onPrimary)
            .frame(maxWidth: .infinity, minHeight: 50)
            .background(colors.primary, in: Capsule())
            .opacity(isEnabled ? (configuration.isPressed ? 0.85 : 1) : 0.45)
            .contentShape(Capsule())
    }
}

private struct AuthSecondaryButtonStyle: ButtonStyle {
    @Environment(\.isEnabled) private var isEnabled

    func makeBody(configuration: Configuration) -> some View {
        configuration.label
            .font(.subheadline.weight(.medium))
            .foregroundStyle(.primary)
            .frame(maxWidth: .infinity, minHeight: 44)
            .background(FM.bgOverlay, in: Capsule())
            .overlay(Capsule().strokeBorder(FM.border, lineWidth: 1))
            .opacity(isEnabled ? (configuration.isPressed ? 0.85 : 1) : 0.45)
            .contentShape(Capsule())
    }
}

/// 文字按钮：字再小也有 44 高的可点区域
private struct AuthTextButtonStyle: ButtonStyle {
    let color: Color
    @Environment(\.isEnabled) private var isEnabled

    func makeBody(configuration: Configuration) -> some View {
        configuration.label
            .foregroundStyle(color)
            .frame(minHeight: 44)
            .opacity(isEnabled ? (configuration.isPressed ? 0.6 : 1) : 0.45)
            .contentShape(Rectangle())
    }
}

/// 左右抖一下：阻尼振动，来回三次，幅度从 12 衰减到 0。progress 每加 1 抖一次；网页 AuthFields.jsx 的 SHAKE 用同一个公式
private struct AuthShake: GeometryEffect {
    var progress: CGFloat

    var animatableData: CGFloat {
        get { progress }
        set { progress = newValue }
    }

    func effectValue(size: CGSize) -> ProjectionTransform {
        let time = progress - progress.rounded(.down)
        let offset = 12 * exp(-4 * time) * sin(6 * CGFloat.pi * time)
        return ProjectionTransform(CGAffineTransform(translationX: offset, y: 0))
    }
}

/// 标题栏是自己画的（系统导航栏隐藏），系统会因此停用左边缘侧滑返回，这里重新打开；提交中不响应
private struct AuthBackSwipe: UIViewControllerRepresentable {
    let enabled: Bool

    func makeUIViewController(context: Context) -> Controller { Controller() }

    func updateUIViewController(_ controller: Controller, context: Context) {
        controller.allowed = enabled
    }

    final class Controller: UIViewController, UIGestureRecognizerDelegate {
        var allowed = true

        override func viewDidAppear(_ animated: Bool) {
            super.viewDidAppear(animated)
            guard let gesture = navigationController?.interactivePopGestureRecognizer else { return }
            gesture.delegate = self
            gesture.isEnabled = true
        }

        func gestureRecognizerShouldBegin(_ gestureRecognizer: UIGestureRecognizer) -> Bool {
            guard let navigation = navigationController else { return false }
            return allowed && navigation.viewControllers.count > 1 && navigation.transitionCoordinator == nil
        }
    }
}

extension View {
    /// 输入框：44 高、圆角 md、bgOverlay 底；聚焦时主色描边加 3pt 淡色外圈，出错时换成红色
    fileprivate func authField(focused: Bool, invalid: Bool, tint: Color, expands: Bool = true) -> some View {
        let shape = RoundedRectangle(cornerRadius: FM.Radius.md, style: .continuous)
        let accent = invalid ? FM.danger : tint
        return self
            .padding(.horizontal, 12)
            .frame(maxWidth: expands ? CGFloat.infinity : nil, minHeight: 44, alignment: .leading)
            .background(FM.bgOverlay, in: shape)
            .overlay(shape.strokeBorder(focused || invalid ? accent : FM.border, lineWidth: 1))
            .overlay(shape.inset(by: -1.5).stroke(accent.opacity(focused ? 0.25 : 0), lineWidth: 3))
            .contentShape(shape)
    }

    /// 翻页动画结束后再聚焦：动画途中聚焦会让键盘和页面一起跳
    fileprivate func focusAfterPush(_ condition: Bool = true, _ focus: @escaping () -> Void) -> some View {
        task {
            guard condition else { return }
            try? await Task.sleep(for: .milliseconds(450))
            if !Task.isCancelled { focus() }
        }
    }
}

/// 密码框。按住右侧按钮时在密文上盖一层明文，松开（或被系统打断）就收起。
/// 不换成 TextField：换了会丢焦点，而且 iOS 在密码框重新聚焦后的下一次输入会清空原来的内容
private struct AuthPasswordField: View {
    @ObservedObject var model: NativeAuthModel
    let placeholder: String
    let label: String
    @Binding var text: String
    let invalid: Bool
    let contentType: UITextContentType
    @FocusState.Binding var focused: Bool
    var submitLabel: SubmitLabel = .done
    let onSubmit: () -> Void
    @GestureState private var revealed = false

    var body: some View {
        HStack(spacing: 8) {
            SecureField(placeholder, text: $text)
                .textContentType(contentType)
                .textInputAutocapitalization(.never)
                .autocorrectionDisabled()
                .submitLabel(submitLabel)
                .onSubmit(onSubmit)
                .focused($focused)
                .accessibilityLabel(Text(label))
                .opacity(revealed && !text.isEmpty ? 0.01 : 1)
                .overlay(alignment: .leading) {
                    if revealed {
                        Text(text)
                            .lineLimit(1)
                            .minimumScaleFactor(0.5)
                            .allowsHitTesting(false)
                            .accessibilityHidden(true)
                    }
                }
            Image(systemName: "eye")
                .foregroundStyle(revealed ? model.colors.primaryText : Color.secondary)
                .frame(width: 44, height: 44)
                .contentShape(Rectangle())
                .gesture(DragGesture(minimumDistance: 0).updating($revealed) { _, state, _ in state = true })
                .accessibilityElement()
                .accessibilityLabel(Text(model.text("showPassword", "按住显示密码")))
                .accessibilityAddTraits(.isButton)
                .padding(.trailing, -10)
        }
        .authField(focused: focused, invalid: invalid, tint: model.colors.primary)
        .onChange(of: text) { _, value in
            if value.count > model.passwordLength { text = String(value.prefix(model.passwordLength)) }
        }
    }
}

// MARK: 登录

private struct AuthLoginPage: View {
    @ObservedObject var model: NativeAuthModel
    @FocusState private var nameFocused: Bool
    @FocusState private var passwordFocused: Bool

    private var ready: Bool {
        !model.username.trimmingCharacters(in: .whitespaces).isEmpty && !model.password.isEmpty
    }

    var body: some View {
        AuthPageLayout(model: model, page: .login, title: model.text("loginTitle", "博丽大结界通行"),
                       action: AuthAction(title: model.text("login", "越过结界"), enabled: ready) { model.login() }) {
            TextField(model.text("username", "住民名"), text: $model.username)
                .textContentType(.username)
                .textInputAutocapitalization(.never)
                .autocorrectionDisabled()
                .focused($nameFocused)
                .submitLabel(.next)
                .onSubmit { passwordFocused = true }
                .authField(focused: nameFocused, invalid: model.isInvalid("username", on: .login), tint: model.colors.primary)
            AuthPasswordField(model: model, placeholder: model.text("password", "通行密码"), label: model.text("password", "通行密码"),
                              text: $model.password, invalid: model.isInvalid("password", on: .login),
                              contentType: .password, focused: $passwordFocused) {
                if ready { model.login() }
            }
            Button(model.text("forgot", "忘记通行密码？")) { model.startReset() }
                .font(.subheadline.weight(.medium))
                .buttonStyle(AuthTextButtonStyle(color: model.colors.primaryText))
                .frame(maxWidth: .infinity, alignment: .trailing)
                .disabled(model.pending != nil)
            Button(model.text("registerEntry", "登记幻想乡名册")) { model.startRegister() }
                .buttonStyle(AuthSecondaryButtonStyle())
                .disabled(model.pending != nil)
        } footer: {
            legalLinks
        }
    }

    @ViewBuilder private var legalLinks: some View {
        if let terms = model.terms, let privacy = model.privacy {
            HStack(spacing: 6) {
                Button(terms.title) { model.onOpenLink?(terms.url) }
                Text("·").foregroundStyle(.secondary).accessibilityHidden(true)
                Button(privacy.title) { model.onOpenLink?(privacy.url) }
            }
            .font(.footnote)
            .buttonStyle(AuthTextButtonStyle(color: .secondary))
        }
    }
}

// MARK: 注册 1：加群

private struct AuthGroupPage: View {
    @ObservedObject var model: NativeAuthModel
    @Environment(\.colorScheme) private var colorScheme
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @State private var copied = false
    @State private var refusals = 0
    @State private var shake: CGFloat = 0

    private func submit() {
        guard !model.submitGroup() else { return }
        refusals += 1
        if !reduceMotion { withAnimation(.linear(duration: 0.5)) { shake += 1 } }
    }

    var body: some View {
        AuthPageLayout(model: model, page: .group, title: model.text("stepGroup", "加入饭联"),
                       action: AuthAction(title: model.text("joined", "已入群，下一步"), run: submit)) {
            VStack(spacing: 8) {
                Text(model.community.name).font(.headline)
                HStack(spacing: 8) {
                    Text(model.text("groupNumber", "群号 {{number}}").replacingOccurrences(of: "{{number}}", with: model.community.number))
                        .monospacedDigit()
                        .foregroundStyle(.secondary)
                    Button(copied ? model.text("groupCopied", "群号已复制") : model.text("groupCopy", "复制")) {
                        UIPasteboard.general.string = model.community.number
                        copied = true
                    }
                    .fontWeight(.medium)
                    .buttonStyle(AuthTextButtonStyle(color: model.colors.primaryText))
                }
                .font(.footnote)
                .task(id: copied) {
                    guard copied else { return }
                    try? await Task.sleep(for: .seconds(2))
                    copied = false
                }
                if let code = colorScheme == .dark ? model.community.qrDark : model.community.qrLight {
                    qrImage(code)
                        .frame(width: 200, height: 200)
                        .clipShape(RoundedRectangle(cornerRadius: FM.Radius.md, style: .continuous))
                        .accessibilityElement()
                        .accessibilityAddTraits(.isImage)
                        .accessibilityLabel(Text(model.text("groupQR", "QQ群二维码")))
                }
                Button(model.text("groupJoin", "一键加群")) { model.openGroup() }
                    .buttonStyle(AuthSecondaryButtonStyle())
            }
            .frame(maxWidth: .infinity)
            .padding(16)
            .background(FM.bgSurface, in: RoundedRectangle(cornerRadius: FM.Radius.lg, style: .continuous))
            .overlay(RoundedRectangle(cornerRadius: FM.Radius.lg, style: .continuous).strokeBorder(FM.border, lineWidth: 1))
        } footer: {
            VStack(alignment: .leading, spacing: 4) {
                AuthNoticeText(model: model, page: .group)
                agreement.modifier(AuthShake(progress: shake))
            }
        }
        .sensoryFeedback(.error, trigger: refusals)
    }

    @ViewBuilder private func qrImage(_ code: NativeAuthModel.QRCode) -> some View {
        switch code {
        case .image(let image):
            Image(uiImage: image).resizable().interpolation(.high).scaledToFit()
        case .remote(let url):
            AsyncImage(url: url) { image in
                image.resizable().interpolation(.high).scaledToFit()
            } placeholder: {
                ProgressView()
            }
        }
    }

    private var agreement: some View {
        HStack(alignment: .center, spacing: 0) {
            Button { model.agreed.toggle() } label: {
                Image(systemName: model.agreed ? "checkmark.square.fill" : "square")
                    .font(.system(size: 20))
                    .foregroundStyle(model.agreed ? model.colors.primary : (model.isInvalid("terms", on: .group) ? FM.danger : Color.secondary))
                    .frame(width: 44, height: 44)
                    .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .accessibilityLabel(Text(plainAgreement))
            .accessibilityAddTraits(model.agreed ? .isSelected : [])
            Text(agreementText)
                .font(.footnote)
                .foregroundStyle(.secondary)
                .tint(model.colors.primaryText)
                .environment(\.openURL, OpenURLAction { url in
                    model.onOpenLink?(url)
                    return .handled
                })
            Spacer(minLength: 0)
        }
        .padding(.leading, -12)
    }

    private var template: String { model.text("agree", "我已阅读并同意《{{terms}}》和《{{privacy}}》") }

    private var plainAgreement: String {
        template
            .replacingOccurrences(of: "{{terms}}", with: model.terms?.title ?? "")
            .replacingOccurrences(of: "{{privacy}}", with: model.privacy?.title ?? "")
    }

    private var agreementText: AttributedString {
        var text = AttributedString(plainAgreement)
        for link in [model.terms, model.privacy].compactMap({ $0 }) {
            if let range = text.range(of: link.title) { text[range].link = link.url }
        }
        return text
    }
}

// MARK: 注册 2：名字

private struct AuthNamePage: View {
    @ObservedObject var model: NativeAuthModel
    @FocusState private var focused: Bool

    private var ready: Bool { !model.username.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty }

    var body: some View {
        AuthPageLayout(model: model, page: .name, title: model.text("stepName", "起个名字"),
                       action: AuthAction(title: model.text("next", "下一步"), enabled: ready) { model.submitName() }) {
            TextField(model.text("username", "住民名"), text: $model.username)
                .textContentType(.username)
                .textInputAutocapitalization(.never)
                .autocorrectionDisabled()
                .focused($focused)
                .submitLabel(.next)
                .onSubmit { if ready { model.submitName() } }
                .authField(focused: focused, invalid: model.isInvalid("username", on: .name), tint: model.colors.primary)
                .focusAfterPush { focused = true }
        }
    }
}

// MARK: 注册 3 / 找回密码 1：验证 QQ

private struct AuthQQPage: View {
    @ObservedObject var model: NativeAuthModel
    let page: NativeAuthModel.Page
    @FocusState private var focus: Field?

    private enum Field { case qq, code }

    private var title: String {
        page == .resetQQ ? model.text("resetTitle", "找回通行密码") : model.text("stepQQ", "验证 QQ")
    }

    private var action: AuthAction {
        let next = AuthAction(title: model.text("next", "下一步")) {
            focus = nil
            model.path.append(page == .resetQQ ? .resetPassword : .phone)
        }
        if model.qqVerified { return next }
        let hasNumber = !model.qqNumber.isEmpty
        if model.groupUnavailable {
            if model.directSent && model.directCode.count == model.codeLength { return next }
            let wait = model.qqWait
            let label = wait > 0
                ? model.text("codeResendIn", "{{seconds}} 秒后重发").replacingOccurrences(of: "{{seconds}}", with: String(wait))
                : (model.directSent ? model.text("codeResend", "重新获取") : model.text("codeSend", "获取验证码"))
            return AuthAction(title: label, enabled: hasNumber && wait == 0) { model.startQQ(on: page) }
        }
        switch model.currentChallenge?.status {
        case "waiting":
            // 等待期间不放「重新获取」：重新获取会作废刚发出去的那条指令
            return AuthAction(title: model.text("qqCopyAndOpen", "复制并打开 QQ 群")) { model.copyAndOpenGroup() }
        case "pending_admin":
            return AuthAction(title: model.text("next", "下一步"), enabled: false) {}
        case nil:
            return AuthAction(title: model.text("qqGet", "获取验证指令"), enabled: hasNumber) { start() }
        default:
            return AuthAction(title: model.text("qqReissue", "重新获取"), enabled: hasNumber) { start() }
        }
    }

    private func start() {
        focus = nil
        model.startQQ(on: page)
    }

    var body: some View {
        AuthPageLayout(model: model, page: page, title: title, action: action) {
            TextField(model.text("qq", "QQ号"), text: $model.qq)
                .keyboardType(.numberPad)
                .monospacedDigit()
                .focused($focus, equals: .qq)
                .authField(focused: focus == .qq, invalid: model.isInvalid("qq", on: page), tint: model.colors.primary)
                .onChange(of: model.qq) { _, value in
                    let digits = String(value.asciiDigits.prefix(model.qqLength))
                    if digits != value { model.qq = digits } else { model.qqChanged() }
                }
                .focusAfterPush(model.qqNumber.isEmpty) { focus = .qq }
            if model.groupUnavailable {
                if model.directSent { directCodeField }
            } else {
                if let challenge = model.currentChallenge, challenge.status == "waiting" || challenge.status == "pending_admin" {
                    command(challenge)
                }
                AuthQQStatus(model: model, status: model.currentChallenge?.status)
            }
        }
        .sensoryFeedback(.success, trigger: model.qqVerified) { _, verified in verified }
    }

    private var directCodeField: some View {
        TextField(model.text("directCode", "验证码"), text: $model.directCode)
            .keyboardType(.numberPad)
            .monospacedDigit()
            .focused($focus, equals: .code)
            .authField(focused: focus == .code, invalid: model.isInvalid("code", on: page), tint: model.colors.primary)
            .onChange(of: model.directCode) { _, value in
                let digits = String(value.asciiDigits.prefix(model.codeLength))
                if digits != value { model.directCode = digits }
            }
    }

    private func command(_ challenge: NativeAuthModel.Challenge) -> some View {
        let group = challenge.groupLabel.isEmpty ? model.community.name : challenge.groupLabel
        return VStack(alignment: .leading, spacing: 8) {
            Text(model.text("qqSendIn", "在「{{group}}」@超级饭桶，发送：").replacingOccurrences(of: "{{group}}", with: group))
            Text(challenge.command)
                .font(.title3.monospaced().weight(.semibold))
                .textSelection(.enabled)
            if page == .resetQQ {
                Text(model.text("qqResetWarning", "只在你本人找回密码时发送。别人让你帮忙发的，不要发。"))
                    .font(.footnote)
                    .foregroundStyle(.secondary)
            }
        }
        .font(.subheadline)
        .frame(maxWidth: .infinity, alignment: .leading)
        .padding(16)
        .background(FM.bgSurface, in: RoundedRectangle(cornerRadius: FM.Radius.lg, style: .continuous))
        .overlay(RoundedRectangle(cornerRadius: FM.Radius.lg, style: .continuous).strokeBorder(FM.border, lineWidth: 1))
    }
}

/// QQ 有没有完成验证
private struct AuthQQStatus: View {
    @ObservedObject var model: NativeAuthModel
    let status: String?

    private struct Style {
        let text: String
        let symbol: String
        let color: Color
        let fill: Color
    }

    private var style: Style {
        switch status {
        case nil:
            return Style(text: model.text("qqStatusNone", "还没验证"), symbol: "circle.dashed", color: .secondary, fill: FM.bgOverlay)
        case "waiting":
            return Style(text: model.text("qqStatusWaiting", "等你在群里发送"), symbol: "hourglass", color: FM.warningText, fill: FM.warning.opacity(0.1))
        case "pending_admin":
            return Style(text: model.text("qqStatusPending", "等群管理员核对 QQ 号"), symbol: "hourglass", color: FM.warningText, fill: FM.warning.opacity(0.1))
        case "verified":
            return Style(text: model.text("qqStatusVerified", "QQ 已验证"), symbol: "checkmark.circle.fill", color: FM.successText, fill: FM.success.opacity(0.1))
        case "rejected":
            return Style(text: model.text("qqStatusRejected", "没有通过核对，请检查 QQ 号"), symbol: "exclamationmark.circle.fill", color: FM.dangerText, fill: FM.danger.opacity(0.1))
        case "expired":
            return Style(text: model.text("qqStatusExpired", "指令已过期，请重新获取"), symbol: "exclamationmark.circle.fill", color: FM.dangerText, fill: FM.danger.opacity(0.1))
        default:
            return Style(text: model.text("qqStatusEnded", "这次验证已结束，请重新获取"), symbol: "exclamationmark.circle.fill", color: FM.dangerText, fill: FM.danger.opacity(0.1))
        }
    }

    var body: some View {
        let style = self.style
        HStack(spacing: 8) {
            if status == "waiting" {
                ProgressView().tint(style.color)
            } else {
                Image(systemName: style.symbol)
            }
            Text(style.text)
            Spacer(minLength: 0)
        }
        .font(.subheadline)
        .foregroundStyle(style.color)
        .padding(.horizontal, 12)
        .padding(.vertical, 8)
        .frame(maxWidth: .infinity, minHeight: 44)
        .background(style.fill, in: RoundedRectangle(cornerRadius: FM.Radius.md, style: .continuous))
        .accessibilityElement(children: .combine)
        .accessibilityAddTraits(.updatesFrequently)
    }
}

// MARK: 注册 4：手机

private struct AuthPhonePage: View {
    @ObservedObject var model: NativeAuthModel
    @FocusState private var focus: Field?

    private enum Field { case country, phone, code }

    private var resendLabel: String {
        model.phoneWait > 0
            ? model.text("codeResendIn", "{{seconds}} 秒后重发").replacingOccurrences(of: "{{seconds}}", with: String(model.phoneWait))
            : model.text("codeResend", "重新获取")
    }

    private var action: AuthAction {
        if model.phoneSent {
            return AuthAction(title: model.text("next", "下一步"), enabled: model.phoneCode.count == model.codeLength) { model.submitPhone() }
        }
        let label = model.phoneWait > 0 ? resendLabel : model.text("codeSend", "获取验证码")
        return AuthAction(title: label, enabled: !model.phone.isEmpty && !model.countryCode.isEmpty && model.phoneWait == 0) { model.sendPhoneCode() }
    }

    var body: some View {
        AuthPageLayout(model: model, page: .phone, title: model.text("stepPhone", "验证手机号"), action: action) {
            HStack(spacing: 8) {
                countryMenu
                if model.customCountry { countryField }
                phoneField
            }
            if model.phoneSent { codeField }
        }
        .onChange(of: model.phoneSent) { _, sent in
            // 验证码框这时才出现，等它上屏再聚焦
            if sent { DispatchQueue.main.async { focus = .code } }
        }
    }

    private var countryMenu: some View {
        Menu {
            ForEach(model.regions) { region in
                Button("+\(region.code) \(region.label)") {
                    model.customCountry = false
                    model.countryCode = region.code
                    model.phoneChanged()
                }
            }
            Button(model.text("regionOther", "其他")) {
                model.customCountry = true
                model.countryCode = ""
                model.phoneChanged()
                focus = .country
            }
        } label: {
            HStack(spacing: 4) {
                Text(model.customCountry ? model.text("regionOther", "其他") : "+\(model.countryCode)")
                    .monospacedDigit()
                Image(systemName: "chevron.down").font(.caption.weight(.semibold))
            }
            .foregroundStyle(.primary)
            .authField(focused: false, invalid: false, tint: model.colors.primary, expands: false)
        }
        .accessibilityLabel(Text(model.text("region", "国家或地区")))
    }

    private var countryField: some View {
        TextField("+", text: $model.countryCode)
            .keyboardType(.numberPad)
            .focused($focus, equals: .country)
            .accessibilityLabel(Text(model.text("regionCode", "区号")))
            .authField(focused: focus == .country, invalid: model.isInvalid("phone", on: .phone), tint: model.colors.primary)
            .frame(width: 72)
            .onChange(of: model.countryCode) { _, value in
                let digits = String(value.asciiDigits.prefix(3))
                if digits != value { model.countryCode = digits } else { model.phoneChanged() }
            }
    }

    private var phoneField: some View {
        TextField(model.text("phone", "手机号"), text: $model.phone)
            .keyboardType(.phonePad)
            .monospacedDigit()
            .textContentType(.telephoneNumber)
            .focused($focus, equals: .phone)
            .authField(focused: focus == .phone, invalid: model.isInvalid("phone", on: .phone), tint: model.colors.primary)
            .onChange(of: model.phone) { model.phoneChanged() }
            .focusAfterPush(model.phone.isEmpty) { focus = .phone }
    }

    private var codeField: some View {
        HStack(spacing: 8) {
            TextField(model.text("phoneCode", "短信验证码"), text: $model.phoneCode)
                .keyboardType(.numberPad)
                .textContentType(.oneTimeCode)
                .monospacedDigit()
                .focused($focus, equals: .code)
                .onChange(of: model.phoneCode) {
                    // 刚填满就核对；填错后要改动才会再核对，不会同一个码连扣两次机会
                    if model.phoneCodeChanged(), model.pending == nil { model.submitPhone() }
                }
            Button(resendLabel) { model.sendPhoneCode() }
                .font(.footnote.weight(.medium))
                .monospacedDigit()
                .buttonStyle(AuthTextButtonStyle(color: model.colors.primaryText))
                .disabled(model.phoneWait > 0 || model.pending != nil)
        }
        .authField(focused: focus == .code, invalid: model.isInvalid("phoneCode", on: .phone), tint: model.colors.primary)
    }
}

// MARK: 注册 5 / 找回密码 2：密码

private struct AuthPasswordPage: View {
    @ObservedObject var model: NativeAuthModel
    let page: NativeAuthModel.Page
    @FocusState private var passwordFocused: Bool
    @FocusState private var confirmFocused: Bool

    private var registering: Bool { page == .password }
    private var ready: Bool { !model.password.isEmpty && !model.confirmPassword.isEmpty }
    private var title: String {
        registering ? model.text("stepPassword", "设置通行密码") : model.text("newPassword", "新的通行密码")
    }

    private func submit() {
        guard ready, model.pending == nil else { return }
        if registering { model.register() } else { model.resetPassword() }
    }

    var body: some View {
        AuthPageLayout(model: model, page: page, title: title,
                       action: AuthAction(title: registering ? model.text("register", "登记并进入") : model.text("reset", "重设并进入"), enabled: ready, run: submit)) {
            // 系统密码管理器要靠同一页里的用户名，才能把新密码存到这个住民名下
            if registering {
                TextField("", text: .constant(model.username))
                    .textContentType(.username)
                    .disabled(true)
                    .frame(height: 1)
                    .opacity(0.01)
                    .accessibilityHidden(true)
            }
            AuthPasswordField(model: model, placeholder: model.text("passwordPlaceholder", "至少 6 位"), label: title,
                              text: $model.password, invalid: model.isInvalid("password", on: page),
                              contentType: .newPassword, focused: $passwordFocused, submitLabel: .next) {
                confirmFocused = true
            }
            .focusAfterPush { passwordFocused = true }
            AuthPasswordField(model: model, placeholder: model.text("confirmPlaceholder", "再输入一次"),
                              label: model.text("confirmPassword", "确认通行密码"),
                              text: $model.confirmPassword, invalid: model.isInvalid("confirmPassword", on: page),
                              contentType: .newPassword, focused: $confirmFocused, onSubmit: submit)
        }
    }
}
