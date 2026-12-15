import SwiftUI

/// 主地图和选点页共用窗口断点。用键盘出现前的窗口尺寸，避免输入时在两种布局之间跳动。
struct NativeMapLayout: Equatable {
    let size: CGSize
    var isPad: Bool { UIDevice.current.userInterfaceIdiom == .pad && size.width >= 600 }
    var isSide: Bool { isPad && size.width >= 960 && size.width > size.height }
    var edgeInset: CGFloat { isPad ? 24 : 12 }
    /// iPad 右上角按钮组与安全区顶边的距离
    static let topInset: CGFloat = 16
    // 横屏底栏贴左，为 Apple 地图的法律信息留下底边。
    var bottomInset: CGFloat { isSide ? 24 : (isPad ? 16 : 4) }

    var panelWidth: CGFloat {
        if isSide { return min(440, (size.width * 0.38).rounded()) }
        // 竖屏卡片展开到最高时与右上角 50pt 按钮列之间至少留 12pt。
        if isPad { return min(520, size.width - 2 * (edgeInset + 50 + 12)) }
        return max(0, min(624, size.width - 2 * edgeInset))
    }
}

/// 整页内容分组使用品牌不透明表面；玻璃只用于地图浮层。
struct NativePageCard<Content: View>: View {
    let padding: CGFloat
    let content: Content

    init(padding: CGFloat = 16, @ViewBuilder content: () -> Content) {
        self.padding = padding
        self.content = content()
    }

    var body: some View {
        content
            .padding(padding)
            .frame(maxWidth: .infinity, alignment: .leading)
            .background(FM.bgSurface, in: RoundedRectangle(cornerRadius: FM.Radius.lg, style: .continuous))
            .overlay(RoundedRectangle(cornerRadius: FM.Radius.lg, style: .continuous).strokeBorder(FM.border, lineWidth: 1))
    }
}

/// iOS 26 的原生液态玻璃卡片；更早的系统退回半透明材质，保持与网页一致的可读性。
/// 玻璃本身不承载业务状态：文案、颜色与数据都由网页下发或由各面板模型持有。
struct NativeGlassCard<Content: View>: View {
    var cornerRadius: CGFloat
    var padding: CGFloat
    let content: Content

    /// 页内卡片默认 lg 20（设计参考第 3 节）；卡片里贴边的元素按 外层 − 内边距 取同心圆角
    init(cornerRadius: CGFloat = FM.Radius.lg, padding: CGFloat = 16, @ViewBuilder content: () -> Content) {
        self.cornerRadius = cornerRadius
        self.padding = padding
        self.content = content()
    }

    var body: some View {
        content
            .padding(padding)
            .frame(maxWidth: .infinity, alignment: .leading)
            .nativeGlassSurface(cornerRadius: cornerRadius)
    }
}

extension View {
    /// 液态玻璃底板（iOS 26+）；更早的系统使用 regularMaterial，避免在深色地图上变成纯色块。
    @ViewBuilder
    func nativeGlassSurface(cornerRadius: CGFloat = FM.Radius.lg) -> some View {
        let shape = RoundedRectangle(cornerRadius: cornerRadius, style: .continuous)
        if #available(iOS 26.0, *) {
            self.glassEffect(Glass.regular, in: shape)
        } else {
            self
                .environment(\.backgroundMaterial, nil)
                .background(.regularMaterial, in: shape)
                .overlay(shape.strokeBorder(Color.primary.opacity(0.08), lineWidth: 1))
        }
    }

    /// 地图控件（工具栏、浮动按钮、菜单外壳、圆钮）的材质：iOS 26 且住民打开了「原生玻璃按钮」时用系统 Liquid Glass；
    /// 其余（iOS 18–25、关闭玻璃）用 regularMaterial、细描边与 e1 阴影（设计参考第 5 节）。是否用玻璃由环境值 chromeGlass 决定。
    /// elevated：不用玻璃时是否加 e1 阴影（浮在地图上的控件加；面板标题栏里的关闭钮不加）
    func chromeGlass<S: InsettableShape>(_ shape: S, interactive: Bool = false, elevated: Bool = true) -> some View {
        modifier(ChromeGlassSurface(shape: shape, interactive: interactive, elevated: elevated))
    }

    /// 玻璃之间的形变 ID（GlassEffectContainer 内的融合、分离）。不用玻璃时不做形变：过渡交给各自的 transition。
    func chromeGlassID(_ id: String, in namespace: Namespace.ID) -> some View {
        modifier(ChromeGlassID(id: id, namespace: namespace))
    }

    /// 玻璃出现、消失时不做系统的玻璃过渡（只在用玻璃时有效）
    func chromeGlassTransitionIdentity() -> some View {
        modifier(ChromeGlassTransitionIdentity())
    }

    /// 输入框在玻璃卡片上的浅色底，保证深浅主题下都有足够对比度。
    func nativeFieldBackground() -> some View {
        self
            .padding(.horizontal, 12)
            .padding(.vertical, 10)
            .background(Color.primary.opacity(0.07), in: RoundedRectangle(cornerRadius: 12, style: .continuous))
    }

    /// 胶囊标签 / 按钮的唯一样式（NativeTagChip 也用它），与网页筛选标签一致：未选为浅底，
    /// 选中为 tint 16% 底 + tint 描边与文字；不再叠加第二层玻璃。要别的文字色时在内容上先设 foregroundStyle。
    func nativeChip(selected: Bool = false, tint: Color = .accentColor) -> some View {
        self
            .padding(.horizontal, 12)
            .padding(.vertical, 7)
            .background(selected ? tint.opacity(0.16) : Color.primary.opacity(0.07), in: Capsule())
            .overlay(Capsule().strokeBorder(selected ? tint : Color.clear, lineWidth: 1))
            .foregroundStyle(selected ? tint : Color.primary)
            .contentShape(Capsule())
    }
}

// MARK: - 地图控件的材质（iOS 26 玻璃 / 更早系统的不透明材质）

private struct ChromeGlassKey: EnvironmentKey {
    static let defaultValue = true
}

extension EnvironmentValues {
    /// 地图控件是否使用 Liquid Glass（网页下发的住民偏好）。只在 iOS 26 起作用；默认 true，地图以外的原生页不受影响。
    var chromeGlass: Bool {
        get { self[ChromeGlassKey.self] }
        set { self[ChromeGlassKey.self] = newValue }
    }
}

enum ChromeMaterial {
    /// 系统能画 Liquid Glass（iOS 26+）
    static var glassAvailable: Bool {
        if #available(iOS 26.0, *) { return true }
        return false
    }
}

private struct ChromeGlassSurface<S: InsettableShape>: ViewModifier {
    let shape: S
    let interactive: Bool
    let elevated: Bool
    @Environment(\.chromeGlass) private var glass

    // 可用性判断单独成一层（与 nativeGlassSurface 相同的写法），不和住民偏好写在同一个 if 里
    func body(content: Content) -> some View {
        if #available(iOS 26.0, *) {
            if glass {
                content.glassEffect(interactive ? Glass.regular.interactive() : Glass.regular, in: shape)
            } else {
                material(content)
            }
        } else {
            material(content)
        }
    }

    /// 设计参考第 5 节：地图上的浮动控件为 e1（0 2px 8px，10%）；描边与玻璃版的边缘亮线位置相同
    private func material(_ content: Content) -> some View {
        content
            // 材质会让 .secondary 文字改用混合模式绘制，在裁切、淡入的面板里整段看不见；清掉后按普通灰色画
            .environment(\.backgroundMaterial, nil)
            .background(.regularMaterial, in: shape)
            .overlay(shape.strokeBorder(Color.primary.opacity(0.08), lineWidth: 1))
            .shadow(color: Color.black.opacity(elevated ? 0.10 : 0), radius: 4, y: 2)
    }
}

private struct ChromeGlassID: ViewModifier {
    let id: String
    let namespace: Namespace.ID
    @Environment(\.chromeGlass) private var glass

    func body(content: Content) -> some View {
        if #available(iOS 26.0, *) {
            if glass {
                content.glassEffectID(id, in: namespace)
            } else {
                content
            }
        } else {
            content
        }
    }
}

private struct ChromeGlassTransitionIdentity: ViewModifier {
    @Environment(\.chromeGlass) private var glass

    func body(content: Content) -> some View {
        if #available(iOS 26.0, *) {
            if glass {
                content.glassEffectTransition(.identity)
            } else {
                content
            }
        } else {
            content
        }
    }
}

/// GlassEffectContainer 的统一入口：用玻璃时让容器内的玻璃融合、形变；否则只是普通分组。
struct ChromeGlassContainer<Content: View>: View {
    var spacing: CGFloat? = nil
    @ViewBuilder var content: () -> Content
    @Environment(\.chromeGlass) private var glass

    var body: some View {
        if #available(iOS 26.0, *) {
            if glass {
                GlassEffectContainer(spacing: spacing) { content() }
            } else {
                content()
            }
        } else {
            content()
        }
    }
}

/// 标签、分类等可换行排列的紧凑布局（SwiftUI 没有内置 FlowLayout）。
struct NativeFlowLayout: Layout {
    var spacing: CGFloat = 8
    var lineSpacing: CGFloat = 8

    func sizeThatFits(proposal: ProposedViewSize, subviews: Subviews, cache: inout ()) -> CGSize {
        let maxWidth = proposal.width ?? .infinity
        var x: CGFloat = 0
        var y: CGFloat = 0
        var lineHeight: CGFloat = 0
        var widest: CGFloat = 0
        for subview in subviews {
            let size = subview.sizeThatFits(.unspecified)
            if x > 0 && x + size.width > maxWidth {
                x = 0
                y += lineHeight + lineSpacing
                lineHeight = 0
            }
            x += size.width + spacing
            widest = max(widest, x - spacing)
            lineHeight = max(lineHeight, size.height)
        }
        return CGSize(width: proposal.width ?? widest, height: y + lineHeight)
    }

    func placeSubviews(in bounds: CGRect, proposal: ProposedViewSize, subviews: Subviews, cache: inout ()) {
        var x = bounds.minX
        var y = bounds.minY
        var lineHeight: CGFloat = 0
        for subview in subviews {
            let size = subview.sizeThatFits(.unspecified)
            if x > bounds.minX && x + size.width > bounds.maxX {
                x = bounds.minX
                y += lineHeight + lineSpacing
                lineHeight = 0
            }
            subview.place(at: CGPoint(x: x, y: y), proposal: ProposedViewSize(size))
            x += size.width + spacing
            lineHeight = max(lineHeight, size.height)
        }
    }
}

/// 系统 sheet 的背景：iOS 26 由系统提供 Liquid Glass，内容保持透明；更早系统用整页底色（与网页 bg-base 一致）。
struct NativeSheetBackground: View {
    var body: some View {
        if #available(iOS 26.0, *) {
            Color.clear
        } else {
            FM.bgBase
        }
    }
}

extension View {
    /// 不透明整页（住民设置、后台、个人主页、表单页）的列表 / 表单底色：设计令牌的 bg-base，与网页整页相同，
    /// 替代系统分组灰（深色下是纯黑）。分组行仍用系统行底色（浅色同为白色）。玻璃半屏面板不要用。
    func nativePageBackground() -> some View {
        self
            .scrollContentBackground(.hidden)
            .background(FM.bgBase.ignoresSafeArea())
    }
}

// MARK: - 主题色

/// 住民设置里的两种主题色在原生页面里的用法（与网页一致）：主色是整页的 tint（主要按钮、选中状态），
/// 辅色用于标签与次要强调。辅色经 environment 传给子视图，标签默认用它。
/// 另有两个由网页算好的派生色：onPrimary（主色底上的文字）与 primaryText（主色当文字用的可读版本，网页 --theme-primary-text）。
private struct NativeSecondaryTintKey: EnvironmentKey {
    static let defaultValue = FM.themeSecondary
}

private struct NativePrimaryTintKey: EnvironmentKey {
    static let defaultValue = FM.themePrimary
}

private struct NativeOnPrimaryKey: EnvironmentKey {
    static let defaultValue = FM.themeOnPrimary
}

private struct NativePrimaryTextKey: EnvironmentKey {
    static let defaultValue = FM.themePrimaryText
}

extension EnvironmentValues {
    /// 主色（也设为 tint）：需要具体 Color（底色、描边）时从这里取
    var nativePrimaryTint: Color {
        get { self[NativePrimaryTintKey.self] }
        set { self[NativePrimaryTintKey.self] = newValue }
    }

    var nativeSecondaryTint: Color {
        get { self[NativeSecondaryTintKey.self] }
        set { self[NativeSecondaryTintKey.self] = newValue }
    }

    /// 主色底上的文字与图标
    var nativeOnPrimary: Color {
        get { self[NativeOnPrimaryKey.self] }
        set { self[NativeOnPrimaryKey.self] = newValue }
    }

    /// 主色当小字用（徽章、浅色底上的强调文字）
    var nativePrimaryText: Color {
        get { self[NativePrimaryTextKey.self] }
        set { self[NativePrimaryTextKey.self] = newValue }
    }
}

/// 网页下发的主题色（#RRGGBB，见 theme.js nativeThemeColors）；缺失时用设计令牌里的默认主题
struct NativeThemeColors {
    let primary: Color
    let secondary: Color
    let onPrimary: Color
    let primaryText: Color

    init(primary: String?, secondary: String?, onPrimary: String? = nil, primaryText: String? = nil) {
        let primaryColor = UIColor(cssHex: primary ?? "")
        self.primary = Color(uiColor: primaryColor ?? FM.UI.themePrimary)
        self.secondary = Color(uiColor: UIColor(cssHex: secondary ?? "") ?? FM.UI.themeSecondary)
        // 网页算好的值优先；没下发时按同样的算法在这里算（见下方 UIColor 扩展）
        self.onPrimary = Color(uiColor: UIColor(cssHex: onPrimary ?? "") ?? primaryColor.map(UIColor.fmOnColor) ?? FM.UI.themeOnPrimary)
        self.primaryText = Color(uiColor: UIColor(cssHex: primaryText ?? "") ?? primaryColor.map(UIColor.fmReadableText) ?? FM.UI.themePrimaryText)
    }
}

// MARK: - 主色派生色（与网页 theme.js 的 pickContrastTextColor / readableTextColor 同一算法）

extension UIColor {
    /// 0–255 的 sRGB 分量（先按当前界面解析动态颜色）
    fileprivate func fmRGB(_ traits: UITraitCollection) -> [CGFloat] {
        var r: CGFloat = 0, g: CGFloat = 0, b: CGFloat = 0, a: CGFloat = 0
        resolvedColor(with: traits).getRed(&r, green: &g, blue: &b, alpha: &a)
        return [r, g, b].map { ($0 * 255).rounded() }
    }

    /// WCAG 相对亮度
    fileprivate static func fmLuminance(_ rgb: [CGFloat]) -> CGFloat {
        func linear(_ value: CGFloat) -> CGFloat {
            let n = value / 255
            return n <= 0.03928 ? n / 12.92 : pow((n + 0.055) / 1.055, 2.4)
        }
        return 0.2126 * linear(rgb[0]) + 0.7152 * linear(rgb[1]) + 0.0722 * linear(rgb[2])
    }

    fileprivate static func fmContrast(_ a: CGFloat, _ b: CGFloat) -> CGFloat {
        (max(a, b) + 0.05) / (min(a, b) + 0.05)
    }

    /// 主色底上的文字：#2B2533 或 #F3EFEF 里更清楚的一个
    static func fmOnColor(_ background: UIColor) -> UIColor {
        UIColor { traits in
            let luminance = UIColor.fmLuminance(background.fmRGB(traits))
            let darkText = (luminance + 0.05) / 0.05 >= 1.05 / (luminance + 0.05)
            return darkText ? UIColor.fmColor255(0x2B, 0x25, 0x33) : UIColor.fmColor255(0xF3, 0xEF, 0xEF)
        }
    }

    /// 主色当文字用的可读版本：对卡片底与输入框底都达到 4.5:1，否则按 2% 一步向黑（浅色底）或向白（深色底）混合
    static func fmReadableText(_ color: UIColor) -> UIColor {
        UIColor { traits in
            let rgb = color.fmRGB(traits)
            let backgrounds = [FM.UI.bgSurface, FM.UI.bgOverlay].map { UIColor.fmLuminance($0.fmRGB(traits)) }
            let passes = { (candidate: [CGFloat]) -> Bool in
                let luminance = UIColor.fmLuminance(candidate)
                return backgrounds.allSatisfy { UIColor.fmContrast(luminance, $0) >= 4.5 }
            }
            if passes(rgb) { return color.resolvedColor(with: traits) }
            let target: CGFloat = backgrounds.reduce(0, +) / CGFloat(backgrounds.count) > 0.18 ? 0 : 255
            for step in 1...50 {
                let t = CGFloat(step) / 50
                let mixed = rgb.map { ($0 + (target - $0) * t).rounded() }
                if passes(mixed) || step == 50 { return UIColor.fmColor255(mixed[0], mixed[1], mixed[2]) }
            }
            return color.resolvedColor(with: traits)
        }
    }

    fileprivate static func fmColor255(_ r: CGFloat, _ g: CGFloat, _ b: CGFloat) -> UIColor {
        UIColor(red: r / 255, green: g / 255, blue: b / 255, alpha: 1)
    }
}

extension Color {
    /// 这个颜色当文字用时的可读版本（工具栏文字按钮、浅底上的强调文字）
    var fmReadableText: Color { Color(uiColor: .fmReadableText(UIColor(self))) }
}

extension View {
    /// 整页使用住民的主题色：tint 为主色，辅色与派生色放进 environment（未传派生色时按主色算）
    func nativeThemeColors(primary: Color, secondary: Color, onPrimary: Color? = nil,
                           primaryText: Color? = nil) -> some View {
        let base = UIColor(primary)
        return self
            .tint(primary)
            .environment(\.nativePrimaryTint, primary)
            .environment(\.nativeSecondaryTint, secondary)
            .environment(\.nativeOnPrimary, onPrimary ?? Color(uiColor: .fmOnColor(base)))
            .environment(\.nativePrimaryText, primaryText ?? Color(uiColor: .fmReadableText(base)))
    }

    func nativeThemeColors(_ colors: NativeThemeColors) -> some View {
        nativeThemeColors(primary: colors.primary, secondary: colors.secondary,
                          onPrimary: colors.onPrimary, primaryText: colors.primaryText)
    }
}

/// 表单里的一个可多选标签（分类、筛选）：选中时用辅色（网页里标签用辅色）；tint 只在需要别的颜色时传
struct NativeTagChip: View {
    let title: String
    var selected = false
    var tint: Color? = nil
    var symbol: String? = nil
    let action: () -> Void
    @Environment(\.nativeSecondaryTint) private var secondaryTint

    var body: some View {
        let tint = self.tint ?? secondaryTint
        Button(action: action) {
            HStack(spacing: 4) {
                if let symbol {
                    Image(systemName: symbol).font(.caption2.weight(.bold))
                }
                Text(title).font(.subheadline)
            }
            .nativeChip(selected: selected, tint: tint)
        }
        .buttonStyle(.borderless)
        .accessibilityAddTraits(selected ? .isSelected : [])
    }
}

// MARK: - 半屏面板里的分组（添加地点、顺路吃）

extension Color {
    /// 半屏面板里分组的底色：与收藏面板、地点卡片一致；iOS 26 以前面板不是玻璃，用卡片底色（网页 bg-surface）
    static var nativeSheetGroupFill: Color {
        if #available(iOS 26.0, *) { return Color(uiColor: .tertiarySystemFill) }
        return FM.bgSurface
    }
}

/// 半屏系统面板里的一栏：组外标题（可带右侧小字）、圆角分组、组下说明。
/// 面板本身不铺底色（不套 NavigationStack / Form）：半屏透出系统玻璃，拉到全屏由系统过渡为不透明，与地点卡片相同。
struct NativeSheetGroup<Content: View>: View {
    let title: String?
    var trailing: String? = nil
    var footer: String? = nil
    var footerColor: Color = .secondary
    let content: Content

    init(_ title: String?, trailing: String? = nil, footer: String? = nil, footerColor: Color = .secondary,
         @ViewBuilder content: () -> Content) {
        self.title = title
        self.trailing = trailing
        self.footer = footer
        self.footerColor = footerColor
        self.content = content()
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 6) {
            if title != nil || trailing != nil {
                HStack {
                    if let title { Text(title) }
                    Spacer(minLength: 8)
                    if let trailing { Text(trailing).monospacedDigit() }
                }
                .font(.footnote)
                .foregroundStyle(.secondary)
                .padding(.horizontal, 16)
            }
            VStack(alignment: .leading, spacing: 0) {
                content
            }
            .frame(maxWidth: .infinity, alignment: .leading)
            .background(Color.nativeSheetGroupFill, in: RoundedRectangle(cornerRadius: 20, style: .continuous))
            if let footer, !footer.isEmpty {
                Text(footer)
                    .font(.footnote)
                    .foregroundStyle(footerColor)
                    .padding(.horizontal, 16)
            }
        }
    }
}

/// 分组里的一行：左右 16、至少 44 高
struct NativeSheetRow<Content: View>: View {
    let content: Content

    init(@ViewBuilder _ content: () -> Content) {
        self.content = content()
    }

    var body: some View {
        content
            .padding(.horizontal, 16)
            .padding(.vertical, 11)
            .frame(maxWidth: .infinity, minHeight: 44, alignment: .leading)
    }
}

/// 所有关闭入口共用搜索关闭钮的系统图案、尺寸和玻璃样式（地图控件里跟随 chromeGlass，旧系统为 regular material）。
struct NativeCloseButton: View {
    static let diameter: CGFloat = 52
    let label: String
    let action: () -> Void

    var body: some View {
        button.chromeGlass(Circle(), interactive: true, elevated: false)
    }

    private var button: some View {
        Button(action: action) {
            Image(systemName: "xmark")
                .font(.system(size: 18, weight: .semibold))
                .frame(width: Self.diameter, height: Self.diameter)
                .contentShape(Circle())
        }
        .buttonStyle(.plain)
        .foregroundStyle(.primary)
        .accessibilityLabel(Text(label))
    }
}

/// 导航栏里隐藏系统附加的共享玻璃底，避免与统一关闭钮叠加。
/// 整页根页自己画的返回钮（住民设置、住民主页、管理后台、聚餐）：与二级页的系统返回钮同色。
/// iOS 26 起系统返回钮是单色的（SwiftUI .tint、UIKit tintColor 都不影响），根页也用正文色，侧滑回根页时箭头不再变色；
/// 更早的系统里系统返回继承导航栈的主色文字色，根页沿用 primaryText。
struct NativeRootBackStyle: ViewModifier {
    let primaryText: Color

    func body(content: Content) -> some View {
        if #available(iOS 26.0, *) {
            content.tint(Color.primary).foregroundStyle(Color.primary)
        } else {
            content.tint(primaryText).foregroundStyle(primaryText)
        }
    }
}

struct NativeCloseToolbarItem: ToolbarContent {
    let label: String
    var disabled = false
    let action: () -> Void

    @ToolbarContentBuilder var body: some ToolbarContent {
        if #available(iOS 26.0, *) {
            item.sharedBackgroundVisibility(.hidden)
        } else {
            item
        }
    }

    private var item: some ToolbarContent {
        ToolbarItem(placement: .topBarTrailing) {
            NativeCloseButton(label: label, action: action)
                .disabled(disabled)
        }
    }
}

extension View {
    /// 关闭前的确认：iPad 上是带箭头的气泡，箭头指向挂载的视图，所以挂在右上角关闭钮的位置，不挂在整个表单上。
    func nativeCloseConfirmation<Actions: View, Message: View>(
        _ title: String, isPresented: Binding<Bool>,
        @ViewBuilder actions: () -> Actions, @ViewBuilder message: () -> Message
    ) -> some View {
        overlay(alignment: .topTrailing) {
            Color.clear
                .frame(width: 44, height: 44)
                .padding(12)
                .allowsHitTesting(false)
                .accessibilityHidden(true)
                .confirmationDialog(title, isPresented: isPresented, titleVisibility: .visible, actions: actions, message: message)
        }
    }
}

/// 半屏面板标题行：左边自定操作、居中标题、右上角统一关闭钮。
struct NativeSheetHeader<Trailing: View>: View {
    let title: String
    let closeLabel: String
    var closeDisabled = false
    let onClose: () -> Void
    let trailing: Trailing

    init(title: String, closeLabel: String, closeDisabled: Bool = false, onClose: @escaping () -> Void,
         @ViewBuilder trailing: () -> Trailing) {
        self.title = title
        self.closeLabel = closeLabel
        self.closeDisabled = closeDisabled
        self.onClose = onClose
        self.trailing = trailing()
    }

    var body: some View {
        HStack(spacing: 12) {
            trailing
                .frame(width: 52, height: 52)
            Text(title)
                .font(.title3.weight(.bold))
                .lineLimit(1)
                .minimumScaleFactor(0.8)
                .frame(maxWidth: .infinity)
                .accessibilityAddTraits(.isHeader)
            NativeCloseButton(label: closeLabel, action: onClose)
                .disabled(closeDisabled)
        }
        .padding(.horizontal, 16)
        // 系统拖动条在上方
        .padding(.top, 18)
        .padding(.bottom, 10)
    }
}
