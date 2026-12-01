// 地图的定位开关（2026-11-30）：关 → 获取中 → 开 → 关。
//   关：不定位（App 启动时的一次自动定位不经过这里）；蓝点若有，停在最后的位置，不画朝向光束。
//   获取中：点按后、还没拿到设备位置（网页的高德 IP 粗略位置不算）；再点取消。
//   开：持续定位并读手机朝向。following 表示地图是否跟着蓝点走：拿到第一个位置时移图并跟随，
//       拖走地图、打开地点卡片等由 MapView 设为不跟随；不跟随时点按回到蓝点并恢复跟随，跟随时点按关掉。
// 切到后台或地图页被其他页面盖住（setActive(false)）时停掉定位与朝向、保持开关状态；回来后不弹授权地重新开始，
// 权限已被收回或系统定位已关闭时回到「关」并经 onError 提示。
// 这里只管状态与资源，不碰地图：MapView 收到 onFix / onHeading 后自己移图、画蓝点。

export const LOCATE_MODE = Object.freeze({ OFF: 'off', ACQUIRING: 'acquiring', ON: 'on' });

function pixelOf(map, point) {
    const pixel = map?.lngLatToContainer?.(point);
    const x = typeof pixel?.getX === 'function' ? pixel.getX() : pixel?.x;
    const y = typeof pixel?.getY === 'function' ? pixel.getY() : pixel?.y;
    return Number.isFinite(x) && Number.isFinite(y) ? { x, y } : null;
}

/**
 * 跟随中的相机停下后，蓝点是否已经离开地图中心：拖动、双指缩放、搜索跳转、打开卡片移图都会把它带走，
 * 这时 MapView 改为不跟随；在蓝点附近缩放不算。阈值取 48px 与短边 15% 中较大的一个。
 * 地图中心取 getCenter() 在画布上的位置（iOS 原生底图的画布可能不在屏幕原点）。
 */
export function dotFarFromCenter(map, point) {
    const dot = pixelOf(map, point);
    const center = pixelOf(map, map?.getCenter?.());
    if (!dot || !center) return false;
    const size = map?.getSize?.();
    const width = typeof size?.getWidth === 'function' ? size.getWidth() : size?.width;
    const height = typeof size?.getHeight === 'function' ? size.getHeight() : size?.height;
    const shortSide = Number.isFinite(width) && Number.isFinite(height) ? Math.min(width, height) : 0;
    return Math.hypot(dot.x - center.x, dot.y - center.y) > Math.max(48, shortSide * 0.15);
}

/**
 * @param {{ track: (options: {prompt: boolean, signal: AbortSignal, onFix: Function, onError: Function}) => any,
 *           compass?: (options: {permission: Promise<string>|null, onHeading: Function}) => (() => void)|null,
 *           onState?: (state: {mode: string, following: boolean}) => void,
 *           onFix?: (position: object, info: {first: boolean, device: boolean}) => void,
 *           onHeading?: (value: object|null) => void, onError?: (error: any) => void, active?: boolean }} options
 */
export function createLocationTracking({ track, compass, onState, onFix, onHeading, onError, active: initiallyActive = true }) {
    let mode = LOCATE_MODE.OFF;
    let following = false;
    let active = initiallyActive;
    let session = null;
    // 点按后的第一个位置：MapView 据此移图缩放（回前台恢复后的位置不算）
    let awaitingFirst = false;
    // 还没真正开始过的一次点按（点按时页面不可见）恢复时仍可弹授权
    let promptOnRun = false;
    let compassPermission = null;
    let disposed = false;

    const publish = () => {
        if (!disposed) onState?.({ mode, following });
    };
    const halt = () => {
        if (!session) return;
        const current = session;
        session = null;
        current.controller.abort();
        try { current.stopCompass?.(); } catch (error) { /* ignore */ }
        try { onHeading?.(null); } catch (error) { /* ignore */ }
    };
    const run = () => {
        halt();
        const controller = new AbortController();
        const current = { controller, stopCompass: null };
        session = current;
        const prompt = promptOnRun;
        promptOnRun = false;
        try {
            current.stopCompass = compass?.({
                permission: compassPermission,
                onHeading: (value) => {
                    if (session === current) onHeading?.(value);
                }
            }) || null;
        } catch (error) {
            console.warn('无法读取手机朝向', error);
        }
        Promise.resolve().then(() => track({
            prompt,
            signal: controller.signal,
            onFix: (position) => {
                if (session !== current || !position) return;
                const device = position.source !== 'ip';
                const first = awaitingFirst;
                awaitingFirst = false;
                if (device && mode === LOCATE_MODE.ACQUIRING) {
                    mode = LOCATE_MODE.ON;
                    publish();
                }
                onFix?.(position, { first, device });
            },
            onError: (error) => {
                if (session !== current) return;
                halt();
                mode = LOCATE_MODE.OFF;
                following = false;
                awaitingFirst = false;
                publish();
                onError?.(error);
            }
        })).catch((error) => {
            if (session !== current) return;
            halt();
            mode = LOCATE_MODE.OFF;
            following = false;
            awaitingFirst = false;
            publish();
            onError?.(error);
        });
    };

    return {
        get mode() { return mode; },
        get following() { return following; },
        get running() { return session != null; },
        /**
         * 「关」时点按。permission 为点按处理里同步取得的「动作与方向」授权结果（compass.js requestCompassPermission）。
         */
        start({ compassPermission: permission = null } = {}) {
            if (disposed) return;
            compassPermission = permission;
            mode = LOCATE_MODE.ACQUIRING;
            following = true;
            awaitingFirst = true;
            promptOnRun = true;
            publish();
            if (active) run();
        },
        stop() {
            halt();
            awaitingFirst = false;
            promptOnRun = false;
            if (mode === LOCATE_MODE.OFF && !following) return;
            mode = LOCATE_MODE.OFF;
            following = false;
            publish();
        },
        setFollowing(next) {
            const value = !!next;
            if (mode === LOCATE_MODE.OFF || following === value) return;
            following = value;
            publish();
        },
        /** 前台且地图页可见时为 true */
        setActive(next) {
            const value = !!next;
            if (active === value || disposed) return;
            active = value;
            if (!active) halt();
            else if (mode !== LOCATE_MODE.OFF) run();
        },
        dispose() {
            disposed = true;
            halt();
            mode = LOCATE_MODE.OFF;
            following = false;
        }
    };
}
