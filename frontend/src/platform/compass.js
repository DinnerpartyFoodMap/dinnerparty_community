// 手机朝向（指南针）：地图定位开关打开时，给蓝点画朝向光束（map/userLocationDot.js）。
//   网页：Android Chrome 的 deviceorientationabsolute；iOS Safari 的 deviceorientation（webkitCompassHeading，13 起要先授权）。
//         只有相对方向（absolute 不是 true）或没有传感器（电脑）时不回调方向，蓝点照常显示；
//   Android App：高德定位插件里的旋转矢量传感器（startHeading / stopHeading，事件 heading，插件已按屏幕旋转与磁偏角换算）；
//   iOS App：原生底图自己读系统指南针（NativeMapController），这里不提供；原生底图握手失败改用高德时不画光束。
// onHeading(value)：value 为 { heading, accuracy }，heading 是屏幕上方离正北的顺时针角度 0–360（已按屏幕旋转换算），
// accuracy 是误差角（度），未知为 null；方向不可靠（需要校准）时为 null，蓝点隐藏光束。只在变化时回调。

import { getPlatform, isNativePlatform } from './env.js';
import { loadAmapLocation } from './geolocation.js';

// 小于这个角度的抖动不回调（网页每秒约 60 个事件）
const MIN_CHANGE_DEG = 1;
const DEFAULT_BEAM_DEG = 60;

export function normalizeDegrees(value) {
    return ((value % 360) + 360) % 360;
}

/** 光束张角：误差角越大越宽，40°–90°；不知道误差时 60° */
export function beamWidth(accuracy) {
    if (!Number.isFinite(accuracy) || accuracy < 0) return DEFAULT_BEAM_DEG;
    return Math.min(90, Math.max(40, accuracy * 2 + 20));
}

/** 换成离上一个角度最近的等价角度，旋转动画走最短的方向（359° → 1° 只转 2°） */
export function unwrapAngle(previous, next) {
    if (!Number.isFinite(previous)) return next;
    return previous + normalizeDegrees(next - previous + 180) - 180;
}

/** 网页的屏幕旋转角（逆时针转动手机为正）：screen.orientation.angle，旧 iOS 用 window.orientation */
export function screenAngle(win) {
    const angle = win?.screen?.orientation?.angle;
    if (Number.isFinite(angle)) return angle;
    const legacy = Number(win?.orientation);
    return Number.isFinite(legacy) ? legacy : 0;
}

/**
 * deviceorientation 事件 → { heading, accuracy }；没有绝对方向时为 null。
 * 手机逆时针转 90° 横拿时，屏幕上方是机身右侧，方向比机身顶端多 90°，所以加上屏幕旋转角。
 */
export function headingFromOrientationEvent(event, angle = 0) {
    if (!event) return null;
    const compass = event.webkitCompassHeading;
    if (Number.isFinite(compass)) {
        const accuracy = Number(event.webkitCompassAccuracy);
        // iOS：-1 表示方向无效（需要校准）
        if (Number.isFinite(accuracy) && accuracy < 0) return null;
        return { heading: normalizeDegrees(compass + angle), accuracy: Number.isFinite(accuracy) ? accuracy : null };
    }
    if (event.absolute !== true || !Number.isFinite(event.alpha)) return null;
    // W3C 的 alpha 是逆时针角度，指南针方向是顺时针
    return { heading: normalizeDegrees(360 - event.alpha + angle), accuracy: null };
}

/**
 * 「动作与方向」授权。iOS Safari 13+ 必须在点按的同步调用栈里请求（await 之后再请求会被直接拒绝），
 * 所以定位按钮的点按处理第一件事就调它。返回 Promise<'granted' | 'denied' | 'unsupported'>；
 * 不需要授权的环境返回 granted（有没有传感器要等事件）。
 */
export function requestCompassPermission({ win = globalThis.window, platform = isNativePlatform() ? getPlatform() : 'web' } = {}) {
    if (platform === 'ios') return Promise.resolve('unsupported');
    if (platform === 'android') return Promise.resolve('granted');
    const OrientationEvent = win?.DeviceOrientationEvent;
    if (!OrientationEvent) return Promise.resolve('unsupported');
    if (typeof OrientationEvent.requestPermission !== 'function') return Promise.resolve('granted');
    try {
        return Promise.resolve(OrientationEvent.requestPermission())
            .then((state) => (state === 'granted' ? 'granted' : 'denied'), () => 'denied');
    } catch (error) {
        return Promise.resolve('denied');
    }
}

/**
 * 开始读手机朝向，返回停止函数。permission 为 requestCompassPermission() 的结果，不是 granted 时不监听。
 * 导出的参数供测试注入假的窗口、插件。
 * @param {{ onHeading: (value: {heading: number, accuracy: number|null}|null) => void, permission?: Promise<string>,
 *           win?: any, platform?: string, loadPlugin?: () => Promise<{plugin: any}>, schedule?: (fn: () => void) => any }} options
 */
export function startCompass({
    onHeading,
    permission = Promise.resolve('granted'),
    win = globalThis.window,
    platform = isNativePlatform() ? getPlatform() : 'web',
    loadPlugin = loadAmapLocation,
    schedule
} = {}) {
    if (platform === 'ios') return () => undefined;
    let stopped = false;
    let cleanup = () => undefined;
    let shown;          // 最后一次回调的值（undefined = 还没回调过）
    let pending;        // 等下一帧回调的值
    let queued = false;
    const frame = schedule || (win?.requestAnimationFrame ? (fn) => win.requestAnimationFrame(fn) : (fn) => setTimeout(fn, 16));

    const changed = (next) => {
        if (shown === undefined) return next !== null;
        if (!next || !shown) return next !== shown;
        const delta = Math.abs(normalizeDegrees(next.heading - shown.heading + 180) - 180);
        return delta >= MIN_CHANGE_DEG || next.accuracy !== shown.accuracy;
    };
    const flush = () => {
        queued = false;
        if (stopped || !changed(pending)) return;
        shown = pending;
        try { onHeading?.(shown); } catch (error) { console.warn('朝向回调失败', error); }
    };
    const offer = (value) => {
        if (stopped) return;
        pending = value;
        if (queued) return;
        queued = true;
        frame(flush);
    };

    if (platform === 'android') {
        Promise.resolve().then(loadPlugin).then(async ({ plugin }) => {
            if (stopped) return;
            const handle = await plugin.addListener('heading', (data) => {
                const heading = Number(data?.heading);
                const accuracy = Number(data?.accuracy);
                offer(data && data.heading != null && Number.isFinite(heading)
                    ? { heading: normalizeDegrees(heading), accuracy: data.accuracy != null && Number.isFinite(accuracy) ? accuracy : null }
                    : null);
            });
            let started = false;
            cleanup = () => {
                Promise.resolve().then(() => handle?.remove?.()).catch(() => undefined);
                if (started) Promise.resolve().then(() => plugin.stopHeading()).catch(() => undefined);
            };
            if (stopped) {
                cleanup();
                return;
            }
            started = true;
            await plugin.startHeading();
            if (stopped) cleanup();
        }).catch((error) => console.warn('无法读取手机朝向', error));
    } else {
        Promise.resolve(permission).catch(() => 'denied').then((state) => {
            if (stopped || state !== 'granted' || !win?.addEventListener) return;
            // Android Chrome 有独立的绝对方向事件；iOS Safari 只有 deviceorientation（带 webkitCompassHeading）
            const type = 'ondeviceorientationabsolute' in win ? 'deviceorientationabsolute' : 'deviceorientation';
            // 相对方向、电脑上 alpha 为空的事件不是方向数据，不回调（保留上一个朝向）；
            // 只有 iOS 指南针自己报告不可靠（webkitCompassAccuracy < 0）时回调 null，隐藏光束
            const listener = (event) => {
                const value = headingFromOrientationEvent(event, screenAngle(win));
                if (value || (Number.isFinite(event?.webkitCompassHeading) && Number(event.webkitCompassAccuracy) < 0)) offer(value);
            };
            win.addEventListener(type, listener);
            cleanup = () => win.removeEventListener(type, listener);
        });
    }

    return () => {
        if (stopped) return;
        stopped = true;
        cleanup();
    };
}
