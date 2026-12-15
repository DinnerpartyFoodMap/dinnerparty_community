// Windows source contracts only: these checks do not compile Swift or verify UIKit rendering.
// --baseline checks the committed sources to confirm that the regression guards catch the old code.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../../../../', import.meta.url));
const baseline = process.argv.includes('--baseline');
const read = (name) => {
    const path = `frontend/ios/App/App/${name}.swift`;
    return baseline ? execFileSync('git', ['show', `HEAD:${path}`], { cwd: root, encoding: 'utf8' })
        : readFileSync(new URL(path, new URL('../../../../', import.meta.url)), 'utf8');
};
const between = (source, start, end) => {
    const from = source.indexOf(start);
    assert.ok(from >= 0, `Missing native source boundary: ${start}`);
    const to = source.indexOf(end, from + start.length);
    assert.ok(to > from, `Missing native source boundary: ${end}`);
    return source.slice(from, to);
};

const bridge = read('FoodMapBridgeViewController');
const presentation = read('NativeScreenPresentation');

// Width is a touch-down gate, not the moved position or the distance needed to commit.
assert.match(presentation, /static let map: CGFloat = 24/);
assert.match(presentation, /static let content: CGFloat = 80/);
assert.match(presentation, /touch\.location\(in: view\)\.x - view\.bounds\.minX/);
assert.match(presentation, /x >= 0 && x <= min\(width, view\.bounds\.width\)/);
assert.match(bridge, /body\["region"\] as\? String\) == "content"[\s\S]*NativeBackGestureRegion\.content : NativeBackGestureRegion\.map/);
assert.match(bridge, /shouldReceive touch: UITouch[\s\S]*width: startWidth/);
// Pages embedded in the bridge (profile, dinners) own their back gestures; the map gesture must not close the whole page from a child page.
assert.match(bridge, /!NativeContainedScreenPresenter\.contains\(touch\.view\)\s*&& NativeBackGestureRegion\.accepts/);
assert.match(presentation, /static func contains\(_ view: UIView\?\) -> Bool/);
assert.match(presentation, /Self\.pages\.add\(view\)/);
assert.match(bridge, /maximumNumberOfTouches = 1/);
const gesture = between(bridge, '@objc private func handleEdgeBack(', 'private func flushEdgeBackProgress()');
const began = between(gesture, 'case .began:', 'case .changed:');
const ended = between(gesture, 'case .ended:', 'case .cancelled, .failed:');
const cancel = between(bridge, 'private func cancelEdgeBackProgress()', 'private func emitEdgeBackProgress(');
const flush = between(bridge, 'private func flushEdgeBackProgress()', 'private func stopEdgeBackFrames()');

// A canceled/disabled gesture must not fall through to the legacy committed-back event.
assert.match(began, /edgeBackTrackingProtocol\s*=\s*edgeBackInteractive\s*\?\s*\.progress\s*:\s*\.legacy/);
assert.match(ended, /guard let mode = edgeBackTrackingProtocol else\s*\{\s*return\s*\}/);
assert.doesNotMatch(ended, /edgeBackInteractive/);
assert.match(cancel, /edgeBackTrackingProtocol\s*=\s*nil/);
assert.match(ended, /if mode == \.progress[\s\S]*emitEdgeBackProgress\("end"[\s\S]*else if committed/);

// Progress is opt-in, frame-coalesced, bounded to one in-flight evaluation, and final samples bypass that queue.
assert.match(bridge, /body\["interactive"\]\s+as\?\s+Bool/);
assert.match(gesture, /CADisplayLink\(/);
assert.match(began, /emitEdgeBackProgress\("begin"/);
assert.match(cancel, /emitEdgeBackProgress\("cancel"/);
assert.match(ended, /emitEdgeBackProgress\("end", sample: sample, committed: committed\)/);
assert.match(flush, /edgeBackChangeInFlightGeneration == nil/);
assert.match(flush, /self\.edgeBackChangeInFlightGeneration == generation else\s*\{\s*return\s*\}/);

const settings = read('NativeSettingsPlugin');
for (const source of [settings, presentation]) {
    assert.match(source, /UIPanGestureRecognizer\(target:/);
    assert.match(source, /shouldReceive touch: UITouch[\s\S]*width: NativeBackGestureRegion\.content/);
    assert.match(source, /maximumNumberOfTouches = 1/);
    assert.doesNotMatch(source, /UIScreenEdgePanGestureRecognizer\(target:/);
}
const settingsGesture = between(settings, '@objc private func edgeBack(', '/// 自定义导航式呈现');
const cancelledDismissal = between(settings, 'self.screenTransition.onDismissalEnd =', 'let root = NativeSettingsView');
const completedDismissal = between(settings, 'let complete = { [weak self] in', '// 从父控制器关闭整个设置页');

// A canceled interactive dismissal must preserve the current form/session and invalidate its stale completion.
assert.match(settingsGesture, /case \.began:[\s\S]*UIPercentDrivenInteractiveTransition\(/);
assert.match(settingsGesture, /case \.changed:[\s\S]*\.update\(progress\)/);
assert.match(settingsGesture, /interaction\.finish\(\)[\s\S]*interaction\.cancel\(\)/);
assert.match(settings, /func interactionControllerForDismissal\(/);
assert.match(cancelledDismissal, /guard !completed else\s*\{\s*return\s*\}/);
assert.match(cancelledDismissal, /finishGeneration\s*\+=\s*1/);
assert.doesNotMatch(cancelledDismissal, /(?:host|store|pending)\s*=\s*nil|call\?\.resolve/);
assert.match(completedDismissal, /self\.finishGeneration == generation/);
assert.match(completedDismissal, /host\.presentingViewController == nil else\s*\{\s*return\s*\}/);

// Existing feedback/place form sheets keep UIKit's native downward interactive dismissal.
for (const name of ['NativeFeedbackPlugin', 'NativePlaceFormPlugin']) {
    const source = read(name);
    assert.match(source, /modalPresentationStyle = \.pageSheet/);
    assert.doesNotMatch(source, /UIScreenEdgePanGestureRecognizer/);
}

// Dragging back to the left edge and releasing cancels at exactly 0%; UIKit then never completes the
// percent-driven dismissal, so finishing/transitionCoordinator stay set and neither the swipe nor the back button
// works again. Every interactive progress goes through the clamp that keeps it strictly inside (0, 1).
assert.match(presentation, /static func interactiveProgress\(distance: CGFloat, width: CGFloat\) -> CGFloat[\s\S]*min\(0\.999, max\(0\.001,/);
const screenGesture = between(presentation, '@objc private func handleEdge(', 'case .began:');
assert.match(screenGesture, /let progress = NativeBackGestureRegion\.interactiveProgress\(distance: distance, width: view\.bounds\.width\)/);
assert.match(settingsGesture, /let progress = NativeBackGestureRegion\.interactiveProgress\(distance: distance, width: view\.bounds\.width\)/);
for (const source of [settingsGesture, between(presentation, '@objc private func handleEdge(', '\n    }\n}')]) {
    assert.doesNotMatch(source, /min\(1, distance \//, 'raw 0…1 progress must not reach the interactive transition');
}

// The profile preview must leave the bridge session untouched until the user commits the swipe.
const profile = read('NativeProfilePlugin');
assert.match(profile, /screenPresenter = NativeContainedScreenPresenter\(/);
const contained = presentation.slice(presentation.indexOf('final class NativeContainedScreenPresenter'));
assert.match(contained, /parent\.addChild\(host\)[\s\S]*view\.frame = parent\.view\.bounds[\s\S]*parent\.view\.addSubview\(view\)/, 'the full-screen profile is layered above the original map or list');
const preview = between(contained, '@objc private func handleEdge(', '\n    }\n}');
assert.doesNotMatch(between(preview, 'case .began:', 'case .ended:'), /onEdgeBack|dismiss\(/);
assert.match(preview, /case \.ended:[\s\S]*NativeBackGestureRegion\.commits[\s\S]*onEdgeBack\?\(\)/);
assert.match(preview, /case \.cancelled, \.failed:[\s\S]*restoreEdgePreview/);
assert.match(profile, /screenPresenter\.dismiss\(host[\s\S]*?completeDismissal\(host\)/, 'removal ends the pending bridge session');
// 2026-11-20：同好、小伙伴、同好点开的住民主页推入主页自己的页面栈，主页不先关闭；
// 推入后整页侧滑停用，左边缘交给系统跟手返回（返回途中露出主页）
assert.match(contained, /var edgeEnabled = true \{\s*didSet \{ gesture\?\.isEnabled = edgeEnabled \}/);
assert.match(contained, /gesture\.isEnabled = edgeEnabled\s*\n\s*view\.addGestureRecognizer\(gesture\)/);
assert.match(profile, /navigator\.onDepthChange = \{[\s\S]*?screenPresenter\.edgeEnabled = depth == 0/);
assert.match(profile, /NavigationStack\(path: \$navigator\.path\)/);
for (const action of ['openCommunity', 'openCompanion']) {
    const body = between(profile, `func ${action}() {`, '\n    }');
    assert.match(body, /navigator\?\.open\(\./, `${action} pushes a page instead of closing the profile`);
    assert.doesNotMatch(body, /close\(|onFinish/);
}
assert.match(between(profile, 'func openSettings() {', '\n    }\n'), /session\.request\("openSettings"/, 'settings open above the profile');

// Translate only the foreground page. UIKit's containing view stays clear over the live previous page.
const screenController = between(presentation, 'final class NativeScreenPresentationController', 'final class NativeScreenSlideAnimator');
assert.match(screenController, /override var shouldRemovePresentersView: Bool\s*\{\s*false\s*\}/);
assert.match(screenController, /var fullscreen = false/, 'the default stays in the context of the previous view');
assert.match(screenController, /override var shouldPresentInFullscreen: Bool\s*\{\s*fullscreen\s*\}/);
const transitionDelegate = between(presentation, 'final class NativeScreenTransitionDelegate', 'final class NativeScreenPresentationController');
assert.match(transitionDelegate, /var fullscreen = false/);
assert.match(transitionDelegate, /controller\.fullscreen = fullscreen/);
const diary = read('NativeJourneyPlugin');
assert.match(diary, /tablet \? \.formSheet : \.pageSheet/);
const tabletEntry = between(diary, 'if tablet {', '} else if let sheet = host.sheetPresentationController');
assert.doesNotMatch(tabletEntry, /detachedStack = true/, 'iPad keeps child pages in the resizable form');
assert.match(diary, /guard let model, model\.detachedStack[\s\S]*presentSub\(model: model, from: host\)/);
assert.match(diary, /presenter\.presentsInFullscreen = true/, 'the detached diary stack covers the window above the iPhone sheet');
assert.match(screenController, /containerView\.backgroundColor = \.clear/);
assert.match(screenController, /containerView\.isOpaque = false/);
assert.match(settings, /let controller = NativeScreenPresentationController\(/, 'settings uses the shared live underlay');

console.log('Native edge-back source contracts passed (static only; Swift not compiled).');
