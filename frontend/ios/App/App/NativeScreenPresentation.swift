import SwiftUI
import UIKit

extension View {
    /// iPad 上限制单列的行长。放在整页底色以内，系统导航栏和背景仍铺满窗口。
    @ViewBuilder
    func nativePageColumn(maxWidth: CGFloat = 760) -> some View {
        if UIDevice.current.userInterfaceIdiom == .pad {
            frame(maxWidth: maxWidth).frame(maxWidth: .infinity)
        } else {
            self
        }
    }
}

/// 按页面实际可用宽度分栏，适配旋转、窗口缩放和窄分屏。每栏至少能容纳约 400pt 的卡片。
struct NativeAdaptivePage<Content: View>: View {
    @Environment(\.dynamicTypeSize) private var typeSize
    @ViewBuilder let content: (Bool) -> Content

    var body: some View {
        if UIDevice.current.userInterfaceIdiom == .pad {
            GeometryReader { geometry in
                content(geometry.size.width >= 880 && typeSize <= .xxLarge)
            }
        } else {
            content(false)
        }
    }
}

/// 两档只限制触摸起点，完成距离仍按整页宽度计算；不能用 began 时已移动的位置判断起点。
enum NativeBackGestureRegion {
    static let map: CGFloat = 24
    static let content: CGFloat = 80

    static func accepts(_ touch: UITouch, for gesture: UIGestureRecognizer, width: CGFloat) -> Bool {
        guard let view = gesture.view else { return false }
        let x = touch.location(in: view).x - view.bounds.minX
        return x >= 0 && x <= min(width, view.bounds.width)
    }

    static func isBackPan(_ gesture: UIGestureRecognizer) -> Bool {
        guard let pan = gesture as? UIPanGestureRecognizer else { return false }
        let velocity = pan.velocity(in: pan.view)
        return velocity.x > 0 && velocity.x > abs(velocity.y)
    }

    /// 交给 UIPercentDrivenInteractiveTransition 的进度不能正好是 0 或 1：拖回左边缘（0%）再松手时 cancel()，
    /// 退场动画已在起点，UIKit 不再回调动画完成，转场一直挂着——finishing 不复位、transitionCoordinator 不清空，
    /// 之后侧滑与返回按钮都没反应（拖到最右边 100% 时 finish() 同理）。留一点余量让回弹 / 完成真正跑一帧。
    static func interactiveProgress(distance: CGFloat, width: CGFloat) -> CGFloat {
        let raw = distance / max(1, width)
        return min(0.999, max(0.001, raw.isFinite ? raw : 0))
    }

    static func commits(distance: CGFloat, width: CGFloat, velocity: CGFloat) -> Bool {
        (distance >= max(1, width) * 0.3 && velocity >= -150) || (distance > 24 && velocity > 600)
    }
}

/// 与住民设置一致的整页呈现：地图与网页留在下方，页面从右侧推入、向右退出。
/// 由于不能移除 presenter view（否则返回时地图会重新挂载并闪一帧），这里使用自定义
/// presentation controller；根页面的左边缘侧滑跟手关闭整页（可拖回取消），子页面交给页面栈返回。
final class NativeScreenTransitionDelegate: NSObject, UIViewControllerTransitioningDelegate {
    var interaction: UIPercentDrivenInteractiveTransition?
    var onDismissalEnd: ((Bool) -> Void)?
    var fullscreen = false

    func animationController(forPresented presented: UIViewController, presenting: UIViewController,
                             source: UIViewController) -> UIViewControllerAnimatedTransitioning? {
        NativeScreenSlideAnimator(presenting: true)
    }

    func animationController(forDismissed dismissed: UIViewController) -> UIViewControllerAnimatedTransitioning? {
        NativeScreenSlideAnimator(presenting: false)
    }

    func interactionControllerForDismissal(using animator: UIViewControllerAnimatedTransitioning) -> UIViewControllerInteractiveTransitioning? {
        interaction
    }

    func presentationController(forPresented presented: UIViewController, presenting: UIViewController?,
                                source: UIViewController) -> UIPresentationController? {
        let controller = NativeScreenPresentationController(presentedViewController: presented, presenting: presenting)
        controller.fullscreen = fullscreen
        controller.onDismissalEnd = { [weak self] completed in self?.onDismissalEnd?(completed) }
        return controller
    }
}

final class NativeScreenPresentationController: UIPresentationController {
    var onDismissalEnd: ((Bool) -> Void)?
    var fullscreen = false

    // 在上一页的呈现上下文中铺满内容。跟手移动由页面自己负责，外层始终露出仍在绘制的上一页。
    // 从半屏面板上弹出时（日记子页）上下文只有面板那么大，要铺满窗口（fullscreen）
    override var shouldPresentInFullscreen: Bool { fullscreen }
    override var shouldRemovePresentersView: Bool { false }

    override var frameOfPresentedViewInContainerView: CGRect {
        containerView?.bounds ?? .zero
    }

    override func presentationTransitionWillBegin() {
        super.presentationTransitionWillBegin()
        keepUnderlayVisible()
    }

    override func dismissalTransitionDidEnd(_ completed: Bool) {
        super.dismissalTransitionDidEnd(completed)
        onDismissalEnd?(completed)
    }

    override func containerViewWillLayoutSubviews() {
        super.containerViewWillLayoutSubviews()
        keepUnderlayVisible()
        // 用 bounds / center 布局，保留横向动画正在使用的 transform。
        let frame = frameOfPresentedViewInContainerView
        presentedView?.bounds = CGRect(origin: .zero, size: frame.size)
        presentedView?.center = CGPoint(x: frame.midX, y: frame.midY)
    }

    private func keepUnderlayVisible() {
        guard let containerView else { return }
        containerView.backgroundColor = .clear
        containerView.isOpaque = false
    }
}

final class NativeScreenSlideAnimator: NSObject, UIViewControllerAnimatedTransitioning {
    private let presenting: Bool

    init(presenting: Bool) { self.presenting = presenting }

    func transitionDuration(using transitionContext: UIViewControllerContextTransitioning?) -> TimeInterval {
        UIAccessibility.isReduceMotionEnabled ? 0.15 : 0.34
    }

    func animateTransition(using context: UIViewControllerContextTransitioning) {
        let key: UITransitionContextViewControllerKey = presenting ? .to : .from
        guard let controller = context.viewController(forKey: key),
              let movingView = context.view(forKey: presenting ? .to : .from) else {
            context.completeTransition(false)
            return
        }
        let container = context.containerView
        let frame = presenting ? context.finalFrame(for: controller) : context.initialFrame(for: controller)
        // 已经跟手移动的主页面保持当前中心，从手指松开的位置接着退场。
        if presenting || movingView.transform.isIdentity {
            movingView.frame = frame.isEmpty ? container.bounds : frame
        }
        let offset = CGAffineTransform(translationX: container.bounds.width, y: 0)
        // 手指直接驱动时仍按水平距离跟随；自动动画遵循“减弱动态效果”。
        let reduceMotion = UIAccessibility.isReduceMotionEnabled && !context.isInteractive
        if presenting {
            container.addSubview(movingView)
            movingView.transform = reduceMotion ? .identity : offset
            movingView.alpha = reduceMotion ? 0 : 1
        }
        let curve: UIView.AnimationOptions = context.isInteractive ? .curveLinear : .curveEaseInOut
        UIView.animate(withDuration: transitionDuration(using: context), delay: 0,
                       options: [curve, .beginFromCurrentState]) {
            movingView.transform = self.presenting || reduceMotion ? .identity : offset
            movingView.alpha = !self.presenting && reduceMotion ? 0 : 1
        } completion: { _ in
            let completed = !context.transitionWasCancelled
            if !completed {
                movingView.transform = .identity
                movingView.alpha = 1
            }
            context.completeTransition(completed)
            movingView.transform = .identity
            movingView.alpha = 1
        }
    }
}

/// 持有转场并安装左边缘侧滑。根页面时手势直接驱动退场动画（与住民设置相同，松手按距离与速度决定关闭或回弹）；
/// 插件通过 dismiss(_:animated:completion:) 关闭，回弹取消时 completion 不会执行，改为通知 onDismissCancelled。
final class NativeScreenPresenter: NSObject, UIGestureRecognizerDelegate {
    private let transition = NativeScreenTransitionDelegate()
    private weak var gesture: UIPanGestureRecognizer?
    private weak var host: UIViewController?
    private var tracking = false

    /// 根页面左边缘侧滑开始：插件在这里调用自己的关闭流程（最终走到 dismiss）；
    /// 返回 false 表示没有开始关闭（正在呈现或已在关闭），这次侧滑不驱动动画
    var onEdgeBack: (() -> Bool)?
    /// 侧滑拖回、退场取消：插件恢复为“未在关闭”
    var onDismissCancelled: (() -> Void)?
    /// 退场由这里自己移动页面，滑完再移除。系统转场播放期间整个窗口都收不到触摸，
    /// 这样退场的 0.3 秒里就能点下面露出来的上一页
    var slidesManually = false
    /// 自己移动时：已经确定关闭、页面还在滑走（点返回，或侧滑松手后不再回弹）
    var onLeaving: (() -> Void)?
    private var sliding = false
    /// 关闭完成，包括系统发起的退场。
    var onDismissed: (() -> Void)?
    /// 只在根页启用：子页的左边缘侧滑是系统导航的跟手返回，两个手势不能同时响应
    var edgeEnabled = true {
        didSet { gesture?.isEnabled = edgeEnabled }
    }
    /// 铺满窗口（从半屏面板上弹出时用）；默认铺满上一页的呈现上下文
    var presentsInFullscreen: Bool {
        get { transition.fullscreen }
        set { transition.fullscreen = newValue }
    }

    override init() {
        super.init()
        transition.onDismissalEnd = { [weak self] completed in
            guard let self else { return }
            self.tracking = false
            self.transition.interaction = nil
            if completed {
                self.onDismissed?()
            } else {
                self.onDismissCancelled?()
            }
        }
    }

    func present(_ host: UIViewController, from presenter: UIViewController, completion: (() -> Void)? = nil) {
        host.modalPresentationStyle = .custom
        host.transitioningDelegate = transition
        host.modalPresentationCapturesStatusBarAppearance = true
        let gesture = UIPanGestureRecognizer(target: self, action: #selector(handleEdge(_:)))
        gesture.maximumNumberOfTouches = 1
        gesture.delegate = self
        gesture.isEnabled = edgeEnabled
        host.view.addGestureRecognizer(gesture)
        self.gesture = gesture
        self.host = host
        tracking = false
        sliding = false
        transition.interaction = nil
        presenter.present(host, animated: !UIAccessibility.isReduceMotionEnabled, completion: completion)
    }

    /// 关闭整页。侧滑驱动时始终带动画（跟手）；被拖回时不执行 completion。
    func dismiss(_ host: UIViewController, animated: Bool, completion: @escaping () -> Void) {
        guard let presenter = host.presentingViewController else { completion(); return }
        if slidesManually {
            // 侧滑刚开始（handleEdge）：先跟手，松手后再决定
            if animated && tracking { return }
            if animated && !UIAccessibility.isReduceMotionEnabled { slideAway(velocity: 0); return }
            onLeaving?()
        }
        let interactive = transition.interaction != nil
        presenter.dismiss(animated: animated && (interactive || !UIAccessibility.isReduceMotionEnabled)) { [weak host] in
            // 交互退场取消时 UIKit 也可能回调：页面仍在就不算关闭
            guard host?.presentingViewController == nil else { return }
            completion()
        }
    }

    /// 从现在的位置滑到右边以外，期间触摸穿过它；滑完移除，关闭完成照常由 onDismissed 通知
    private func slideAway(velocity: CGFloat) {
        guard let host, let presenter = host.presentingViewController, !sliding else { return }
        sliding = true
        host.presentationController?.containerView?.isUserInteractionEnabled = false
        onLeaving?()
        let view = host.view!
        let width = max(1, view.bounds.width)
        let remaining = max(0, width - view.transform.tx)
        // 松手时接着手指的速度走完；点返回时与系统转场同样的时长和曲线
        let dragged = view.transform.tx > 0
        let duration = dragged ? min(0.34, max(0.12, Double(remaining / max(velocity, width / 0.34)))) : 0.34
        UIView.animate(withDuration: duration, delay: 0,
                       options: [dragged ? .curveEaseOut : .curveEaseInOut, .beginFromCurrentState]) {
            view.transform = CGAffineTransform(translationX: width, y: 0)
        } completion: { _ in
            presenter.dismiss(animated: false)
        }
    }

    private func slideBack() {
        guard let view = host?.view else { return }
        sliding = true
        UIView.animate(withDuration: 0.22, delay: 0, options: [.curveEaseOut, .beginFromCurrentState]) {
            view.transform = .identity
        } completion: { [weak self] _ in
            self?.sliding = false
            self?.onDismissCancelled?()
        }
    }

    private var canBeginInteraction: Bool {
        guard let host else { return false }
        return !sliding && host.presentingViewController != nil && host.presentedViewController == nil && host.transitionCoordinator == nil
    }

    func gestureRecognizer(_ gestureRecognizer: UIGestureRecognizer, shouldReceive touch: UITouch) -> Bool {
        NativeBackGestureRegion.accepts(touch, for: gestureRecognizer, width: NativeBackGestureRegion.content)
    }

    func gestureRecognizerShouldBegin(_ gestureRecognizer: UIGestureRecognizer) -> Bool {
        canBeginInteraction && NativeBackGestureRegion.isBackPan(gestureRecognizer)
    }

    func gestureRecognizer(_ gestureRecognizer: UIGestureRecognizer,
                           shouldBeRequiredToFailBy otherGestureRecognizer: UIGestureRecognizer) -> Bool {
        otherGestureRecognizer is UIPanGestureRecognizer && !(otherGestureRecognizer is UIScreenEdgePanGestureRecognizer)
    }

    @objc private func handleEdge(_ gesture: UIPanGestureRecognizer) {
        guard gesture === self.gesture, let view = gesture.view else { return }
        // 自己移动页面时手势所在的视图也在动，按窗口坐标算距离
        let distance = min(view.bounds.width, max(0, gesture.translation(in: slidesManually ? nil : view).x))
        let progress = NativeBackGestureRegion.interactiveProgress(distance: distance, width: view.bounds.width)
        switch gesture.state {
        case .began:
            guard canBeginInteraction else { return }
            if slidesManually {
                tracking = true
                guard onEdgeBack?() == true else { tracking = false; return }
                view.transform = CGAffineTransform(translationX: distance, y: 0)
                return
            }
            let interaction = UIPercentDrivenInteractiveTransition()
            interaction.completionCurve = .easeOut
            transition.interaction = interaction
            tracking = true
            guard onEdgeBack?() == true else {
                tracking = false
                transition.interaction = nil
                return
            }
            interaction.update(progress)
        case .changed:
            guard tracking else { return }
            if slidesManually {
                view.transform = CGAffineTransform(translationX: distance, y: 0)
            } else {
                transition.interaction?.update(progress)
            }
        case .ended:
            if tracking && slidesManually {
                tracking = false
                let velocity = gesture.velocity(in: nil).x
                if NativeBackGestureRegion.commits(distance: distance, width: view.bounds.width, velocity: velocity) {
                    slideAway(velocity: velocity)
                } else {
                    slideBack()
                }
                return
            }
            guard tracking, let interaction = transition.interaction else { return }
            tracking = false
            interaction.update(progress)
            if NativeBackGestureRegion.commits(distance: distance, width: view.bounds.width, velocity: gesture.velocity(in: view).x) {
                interaction.finish()
            } else {
                interaction.cancel()
            }
        case .cancelled, .failed:
            guard tracking else { return }
            tracking = false
            if slidesManually { slideBack() } else { transition.interaction?.cancel() }
        default:
            break
        }
    }

}

/// 住民主页是桥接控制器上的全屏子页。只有子页位移，底下的地图 / 列表始终保留原来的视图层级。
final class NativeContainedScreenPresenter: NSObject, UIGestureRecognizerDelegate {
    private static let pages = NSHashTable<UIView>.weakObjects()
    /// 这个视图是否在嵌入显示的整页里（容器自己的侧滑返回据此让开）
    static func contains(_ view: UIView?) -> Bool {
        guard let view else { return false }
        return pages.allObjects.contains { view.isDescendant(of: $0) }
    }

    private weak var host: UIViewController?
    private weak var gesture: UIPanGestureRecognizer?
    private var tracking = false
    private var transitioning = false
    var onEdgeBack: (() -> Bool)?
    /// 只在主页本身时启用：主页里推入二级页（同好、小伙伴等）后，左边缘交给系统导航的跟手返回，
    /// 两个手势不能同时响应（与住民设置的 edgeGesture 相同）
    var edgeEnabled = true {
        didSet { gesture?.isEnabled = edgeEnabled }
    }

    func present(_ host: UIViewController, from parent: UIViewController, completion: @escaping () -> Void) {
        self.host = host
        transitioning = true
        let animate = !UIAccessibility.isReduceMotionEnabled
        parent.addChild(host)
        host.beginAppearanceTransition(true, animated: animate)
        let view = host.view!
        view.frame = parent.view.bounds
        view.autoresizingMask = [.flexibleWidth, .flexibleHeight]
        let gesture = UIPanGestureRecognizer(target: self, action: #selector(handleEdge(_:)))
        gesture.maximumNumberOfTouches = 1
        gesture.delegate = self
        gesture.isEnabled = edgeEnabled
        view.addGestureRecognizer(gesture)
        self.gesture = gesture
        Self.pages.add(view)
        view.transform = animate ? CGAffineTransform(translationX: view.bounds.width, y: 0) : .identity
        parent.view.addSubview(view)
        host.didMove(toParent: parent)
        UIView.animate(withDuration: animate ? 0.34 : 0, delay: 0, options: .curveEaseInOut) {
            view.transform = .identity
        } completion: { _ in
            host.endAppearanceTransition()
            self.transitioning = false
            completion()
        }
    }

    func dismiss(_ host: UIViewController, animated: Bool, completion: @escaping () -> Void) {
        guard let parent = host.parent else { completion(); return }
        tracking = false
        transitioning = true
        let animate = animated && !UIAccessibility.isReduceMotionEnabled
        let close = {
            host.willMove(toParent: nil)
            host.beginAppearanceTransition(false, animated: animate)
            UIView.animate(withDuration: animate ? 0.28 : 0, delay: 0, options: [.curveEaseOut, .beginFromCurrentState]) {
                host.view.transform = CGAffineTransform(translationX: host.view.bounds.width, y: 0)
            } completion: { _ in
                host.view.removeFromSuperview()
                host.endAppearanceTransition()
                host.removeFromParent()
                self.transitioning = false
                completion()
            }
        }
        if parent.presentedViewController != nil {
            parent.dismiss(animated: false, completion: close)
        } else {
            close()
        }
    }

    func gestureRecognizer(_ gestureRecognizer: UIGestureRecognizer, shouldReceive touch: UITouch) -> Bool {
        NativeBackGestureRegion.accepts(touch, for: gestureRecognizer, width: NativeBackGestureRegion.content)
    }

    func gestureRecognizerShouldBegin(_ gestureRecognizer: UIGestureRecognizer) -> Bool {
        guard !transitioning, let host, let parent = host.parent,
              host.presentedViewController == nil, parent.presentedViewController == nil else { return false }
        return NativeBackGestureRegion.isBackPan(gestureRecognizer)
    }

    func gestureRecognizer(_ gestureRecognizer: UIGestureRecognizer,
                           shouldBeRequiredToFailBy otherGestureRecognizer: UIGestureRecognizer) -> Bool {
        otherGestureRecognizer is UIPanGestureRecognizer && !(otherGestureRecognizer is UIScreenEdgePanGestureRecognizer)
    }

    private func restoreEdgePreview(_ view: UIView) {
        UIView.animate(withDuration: UIAccessibility.isReduceMotionEnabled ? 0.10 : 0.22, delay: 0,
                       options: [.curveEaseOut, .beginFromCurrentState, .allowUserInteraction]) {
            view.transform = .identity
        }
    }

    @objc private func handleEdge(_ gesture: UIPanGestureRecognizer) {
        guard let view = gesture.view else { return }
        let distance = min(view.bounds.width, max(0, gesture.translation(in: view.superview).x))
        switch gesture.state {
        case .began:
            tracking = true
            fallthrough
        case .changed:
            guard tracking else { return }
            view.transform = CGAffineTransform(translationX: distance, y: 0)
        case .ended:
            guard tracking else { return }
            tracking = false
            if NativeBackGestureRegion.commits(distance: distance, width: view.bounds.width, velocity: gesture.velocity(in: view.superview).x) {
                view.transform = CGAffineTransform(translationX: distance, y: 0)
                if onEdgeBack?() == true { return }
            }
            restoreEdgePreview(view)
        case .cancelled, .failed:
            guard tracking else { return }
            tracking = false
            restoreEdgePreview(view)
        default:
            break
        }
    }
}
