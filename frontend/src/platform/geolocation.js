// 定位接口：返回统一的 GCJ-02 坐标与来源信息，交给高德前只按需转换一次。
//   网页：浏览器定位（WGS-84，本地转换为 GCJ-02），拿不到时用高德 IP 定位（已是 GCJ-02）补一个粗略位置
//   Android：应用内高德定位 SDK 插件 AMapLocation（国内已是 GCJ-02；境外结果及高德失败时的系统定位兜底为 WGS-84，本地转换）
//   iOS：系统定位插件的持续定位，先返回首个位置再逐步变准（结果为 WGS-84，本地转换为 GCJ-02）
// getCurrentLocation 是一次定位（逐步变准后停止）；trackLocation 是地图定位开关打开时的持续定位（见文件后半）。

import { getPlatform, isNativePlatform } from './env.js';
import { distanceMeters, wgs84ToGcj02 } from './coordTransform.js';
import { t } from '../i18n/index.js';

export const LOCATION_ERROR = {
    PERMISSION_DENIED: 'PERMISSION_DENIED',
    SERVICES_DISABLED: 'SERVICES_DISABLED',
    POSITION_UNAVAILABLE: 'POSITION_UNAVAILABLE',
    TIMEOUT: 'TIMEOUT',
    INSECURE_CONTEXT: 'INSECURE_CONTEXT',
    NOT_READY: 'NOT_READY',
    ABORTED: 'ABORTED',
    UNKNOWN: 'UNKNOWN',
    // 只授予了大致位置，而这次需要精确位置（getFreshLocation）
    PRECISE_DENIED: 'PRECISE_DENIED',
    // 等待期内收到过位置，但都不够准（getFreshLocation 的 maxAccuracy）；error.accuracy 为最好的一次（不知道时为 null），error.required 为要求
    INACCURATE: 'INACCURATE'
};

const MESSAGES = {
    PERMISSION_DENIED: t('platform:geolocation.permissionDenied'),
    SERVICES_DISABLED: t('platform:geolocation.servicesDisabled'),
    POSITION_UNAVAILABLE: t('platform:geolocation.positionUnavailable'),
    TIMEOUT: t('platform:geolocation.timeout'),
    INSECURE_CONTEXT: t('common:error.geolocationInsecure'),
    NOT_READY: t('platform:geolocation.notReady'),
    UNKNOWN: t('platform:geolocation.unknown'),
    PRECISE_DENIED: t('platform:geolocation.preciseDenied'),
    INACCURATE: t('platform:geolocation.inaccurate')
};
// iOS 超时是系统定位迟迟给不出位置，与网络无关，提示里不提网络
const IOS_TIMEOUT_MESSAGE = t('platform:geolocation.timeoutIos');

// 网页端流程（locateWithBrowser）：
//   1. 同时发起低精度单次定位（可用 1 分钟内的缓存，通常最快）和高精度持续定位，先到的结果立即返回；
//   2. 浏览器几秒内没有结果或报错时，用高德 IP 定位补一个粗略位置；拒绝授权时不拿 IP 位置顶替；
//   3. 之后明显更准的结果交给 onUpdate，精度达到 20 米、授权后 30 秒到期或 signal 取消时全部停止。
const WEB_LOCATE_TIMEOUT_MS = 30000;
const NATIVE_LOCATE_TIMEOUT_MS = 10000;
// iOS 持续定位（locateWithWatch）：等首个位置、之后继续变准的总时长
const IOS_LOCATE_TIMEOUT_MS = 20000;
const COARSE_MAX_AGE_MS = 60000;
const IP_FALLBACK_DELAY_MS = 6000;
const TARGET_ACCURACY_M = 20;
// 精度至少好 20% 才算更新，避免浏览器每秒回报的小幅波动反复移动标记、重复上报
const MIN_IMPROVEMENT_RATIO = 0.8;

export class LocationError extends Error {
    constructor(code, cause, details) {
        super(code === LOCATION_ERROR.TIMEOUT && getPlatform() === 'ios' ? IOS_TIMEOUT_MESSAGE : (MESSAGES[code] || MESSAGES.UNKNOWN));
        this.code = code;
        this.cause = cause;
        if (details) Object.assign(this, details);
    }
}

function inaccurateError(accuracy, required, cause) {
    const known = Number.isFinite(accuracy) && accuracy > 0;
    return new LocationError(LOCATION_ERROR.INACCURATE, cause, { accuracy: known ? accuracy : null, required });
}

function classify(errorLike) {
    if (errorLike instanceof LocationError) return errorLike;
    const text = `${errorLike?.code || ''} ${errorLike?.info || ''} ${errorLike?.message || ''}`.toUpperCase();
    if (/PERMISSION|DENIED|NOT AUTHORIZED|USER DENIED/.test(text)) return new LocationError(LOCATION_ERROR.PERMISSION_DENIED, errorLike);
    // OS-PLUG-GLOC-0017：网络与定位均已关闭（Android）；系统定位总开关关闭时 checkPermissions 也会抛错
    if (/SERVICES ARE NOT ENABLED|LOCATION SERVICES|DISABLED|OS-PLUG-GLOC-0017/.test(text)) return new LocationError(LOCATION_ERROR.SERVICES_DISABLED, errorLike);
    if (/TIME_?OUT/.test(text)) return new LocationError(LOCATION_ERROR.TIMEOUT, errorLike);
    if (/UNAVAILABLE/.test(text)) return new LocationError(LOCATION_ERROR.POSITION_UNAVAILABLE, errorLike);
    if (/SECURE|HTTPS|INSECURE/.test(text)) return new LocationError(LOCATION_ERROR.INSECURE_CONTEXT, errorLike);
    return new LocationError(LOCATION_ERROR.UNKNOWN, errorLike);
}

// 浏览器 GeolocationPositionError 的数字代码；消息文字因浏览器而异，不能靠文字判断
const POSITION_ERROR_CODES = {
    1: LOCATION_ERROR.PERMISSION_DENIED,
    2: LOCATION_ERROR.POSITION_UNAVAILABLE,
    3: LOCATION_ERROR.TIMEOUT
};

function fromPositionError(error) {
    const code = POSITION_ERROR_CODES[error?.code];
    return code ? new LocationError(code, error) : classify(error);
}

export function describeLocationError(errorLike) {
    return classify(errorLike).message;
}

function canUseBrowserLocation() {
    if (typeof window === 'undefined') return false;
    const { protocol, hostname } = window.location;
    return window.isSecureContext || protocol === 'https:' || /^(localhost|127\.0\.0\.1|::1)$/.test(hostname);
}

export function isLocationAvailable() {
    return isNativePlatform() || canUseBrowserLocation();
}

// 插件的 timeout 不覆盖所有桥接/设备异常；JS 也设置截止时间，并响应地图卸载时的取消。
// 授权弹窗只响应取消，不设置获取位置的倒计时。
function nativeCall(operation, { timeout, signal }) {
    if (signal?.aborted) return Promise.reject(new LocationError(LOCATION_ERROR.ABORTED));
    let timer;
    let onAbort;
    const interrupted = new Promise((_, reject) => {
        onAbort = () => reject(new LocationError(LOCATION_ERROR.ABORTED));
        signal?.addEventListener('abort', onAbort, { once: true });
        if (timeout != null) timer = setTimeout(() => reject(new LocationError(LOCATION_ERROR.TIMEOUT)), timeout);
    });
    const pending = Promise.resolve().then(() => {
        if (signal?.aborted) throw new LocationError(LOCATION_ERROR.ABORTED);
        return operation();
    });
    return Promise.race([pending, interrupted]).finally(() => {
        clearTimeout(timer);
        signal?.removeEventListener('abort', onAbort);
    });
}

// 高德定位 SDK 的错误码（AMapLocation.ERROR_CODE_*）；未列出的按暂时无法定位处理。
// 7（Key 鉴权，包名/签名 SHA1 与 Key 不符）、9、10 和 AMAP_INIT 是配置或 SDK 启动问题，归为未知错误并保留原始信息。
const AMAP_ERRORS = {
    4: LOCATION_ERROR.TIMEOUT, // 请求高德服务器异常，多为网络差
    7: LOCATION_ERROR.UNKNOWN,
    9: LOCATION_ERROR.UNKNOWN,
    10: LOCATION_ERROR.UNKNOWN,
    12: LOCATION_ERROR.PERMISSION_DENIED,
    INIT: LOCATION_ERROR.UNKNOWN
};

function classifyAmap(errorLike) {
    if (errorLike instanceof LocationError) return errorLike;
    const code = String(errorLike?.code || '');
    // 插件自己的 PERMISSION_DENIED / SERVICES_DISABLED / TIMEOUT / ABORTED
    if (LOCATION_ERROR[code] === code) return new LocationError(code, errorLike);
    const amap = /^AMAP_(\w+)$/.exec(code)?.[1];
    if (amap) return new LocationError(AMAP_ERRORS[amap] || LOCATION_ERROR.POSITION_UNAVAILABLE, errorLike);
    return classify(errorLike);
}

// iOS 定位插件（@capacitor/geolocation）的错误码；未列出的按文字归类
const IOS_PLUGIN_ERRORS = {
    'OS-PLUG-GLOC-0002': LOCATION_ERROR.POSITION_UNAVAILABLE, // 一时取不到位置，持续定位仍在进行
    'OS-PLUG-GLOC-0003': LOCATION_ERROR.PERMISSION_DENIED,
    'OS-PLUG-GLOC-0007': LOCATION_ERROR.SERVICES_DISABLED,
    'OS-PLUG-GLOC-0008': LOCATION_ERROR.PERMISSION_DENIED, // 定位访问受限（屏幕使用时间等）
    'OS-PLUG-GLOC-0010': LOCATION_ERROR.TIMEOUT // 首个位置超时，插件已停止持续定位
};

function classifyIosPlugin(errorLike) {
    if (errorLike instanceof LocationError) return errorLike;
    const code = IOS_PLUGIN_ERRORS[String(errorLike?.code || '')];
    return code ? new LocationError(code, errorLike) : classify(errorLike);
}

// 插件代理对任意属性（包括 then）都返回方法，不能直接作为 Promise 结果，包一层普通对象。
// 手机朝向（compass.js）也用这个插件，共用同一次注册。
let amapLocationPromise = null;
export function loadAmapLocation() {
    if (!amapLocationPromise) {
        amapLocationPromise = import('@capacitor/core').then(({ registerPlugin }) => ({ plugin: registerPlugin('AMapLocation') }));
        amapLocationPromise.catch(() => { amapLocationPromise = null; });
    }
    return amapLocationPromise;
}

function fromAmapPosition(raw) {
    const { longitude, latitude, accuracy, coordType, timestamp } = raw || {};
    if (!Number.isFinite(longitude) || !Number.isFinite(latitude)) throw new LocationError(LOCATION_ERROR.POSITION_UNAVAILABLE);
    // 高德在其国内范围返回 GCJ-02，境外返回 WGS-84；高德失败时插件改用的系统定位也是 WGS-84（国内需转换，境外原样返回）
    const wgs84 = coordType === 'WGS84';
    const converted = wgs84 ? wgs84ToGcj02(longitude, latitude) : { lng: longitude, lat: latitude };
    return {
        lng: converted.lng,
        lat: converted.lat,
        accuracy: Number.isFinite(accuracy) && accuracy > 0 ? accuracy : null,
        coordSystem: 'GCJ-02',
        source: 'native',
        converted: wgs84,
        raw: { lng: longitude, lat: latitude, coordSystem: wgs84 ? 'WGS-84' : 'GCJ-02' },
        timestamp: timestamp || Date.now()
    };
}

function fromSystemPosition(position) {
    const { longitude, latitude, accuracy } = position?.coords || {};
    if (!Number.isFinite(longitude) || !Number.isFinite(latitude)) throw new LocationError(LOCATION_ERROR.POSITION_UNAVAILABLE);
    const converted = wgs84ToGcj02(longitude, latitude);
    return {
        lng: converted.lng,
        lat: converted.lat,
        accuracy: Number.isFinite(accuracy) ? accuracy : null,
        coordSystem: 'GCJ-02',
        source: 'native',
        converted: true,
        raw: { lng: longitude, lat: latitude, coordSystem: 'WGS-84' },
        timestamp: position.timestamp || Date.now()
    };
}

// 没有精度的结果（IP 定位）排在任何浏览器结果之后
function accuracyRank(position) {
    return Number.isFinite(position?.accuracy) ? position.accuracy : Infinity;
}

function isBetterFix(next, best) {
    if (!best) return true;
    const current = accuracyRank(best);
    const candidate = accuracyRank(next);
    if (current === Infinity) return candidate < Infinity;
    return candidate <= current * MIN_IMPROVEMENT_RATIO;
}

/**
 * iOS 定位：插件的持续定位（watchPosition，即系统 startUpdatingLocation）通常不到一秒就给出系统缓存或 Wi-Fi 的位置，
 * 先返回它；传了 onUpdate 时之后明显更准的位置继续回调，精度达到 20 米、到期或 signal 取消时停止。
 * 不用插件的单次定位：它是 requestLocation + 最高精度，要等 GPS 收敛才回调，常常接近 10 秒。
 * 导出供测试注入假的插件。
 * getFreshLocation 的网页分支也用它：classifyError 换成浏览器错误码的归类，whenPermitted 让授权弹窗答复之后才开始计时。
 * @param {{ watch: (callback: (raw: any, error?: any) => void) => Promise<string>, clearWatch: (id: string) => Promise<void>,
 *           toPosition?: (raw: any) => object, timeout?: number, maxAge?: number, now?: () => number,
 *           classifyError?: (error: any) => LocationError, whenPermitted?: (signal?: AbortSignal) => Promise<void>,
 *           onUpdate?: (position: object) => void, signal?: AbortSignal }} options
 */
export function locateWithWatch({
    watch,
    clearWatch,
    toPosition = fromSystemPosition,
    timeout = IOS_LOCATE_TIMEOUT_MS,
    maxAge = COARSE_MAX_AGE_MS,
    now = Date.now,
    classifyError = classifyIosPlugin,
    whenPermitted,
    onUpdate,
    signal
}) {
    return new Promise((resolve, reject) => {
        let best = null;
        let settled = false;
        let stopped = false;
        let watchId = null;
        let lastError = null;
        let budgetTimer = null;

        const release = (id) => { Promise.resolve().then(() => clearWatch(id)).catch(() => undefined); };
        const stop = () => {
            if (stopped) return;
            stopped = true;
            clearTimeout(budgetTimer);
            if (watchId != null) release(watchId);
            signal?.removeEventListener('abort', onAbort);
        };
        const fail = (error) => {
            stop();
            if (!settled) {
                settled = true;
                reject(error);
            }
        };
        const onFix = (raw, error) => {
            if (stopped) return;
            if (!raw) {
                const reason = classifyError(error);
                // 一时取不到位置时插件仍在持续定位，继续等到期；无权限、定位关闭、插件超时立即失败
                if (reason.code === LOCATION_ERROR.POSITION_UNAVAILABLE) lastError = reason;
                else fail(reason);
                return;
            }
            // 第一个回调常是系统缓存的位置；太旧的不用，否则会停在之前去过的地方（旧位置精度可能比之后的新位置还好，不会被替换）
            if (Number.isFinite(raw.timestamp) && now() - raw.timestamp > maxAge) return;
            let position;
            try {
                position = toPosition(raw);
            } catch (e) {
                lastError = classify(e);
                return;
            }
            if (!isBetterFix(position, best)) return;
            best = position;
            if (!settled) {
                settled = true;
                resolve(position);
            } else {
                onUpdate?.(position);
            }
            if (!onUpdate || accuracyRank(position) <= TARGET_ACCURACY_M) stop();
        };
        const onAbort = () => fail(new LocationError(LOCATION_ERROR.ABORTED));

        if (signal?.aborted) {
            onAbort();
            return;
        }
        signal?.addEventListener('abort', onAbort, { once: true });
        const startBudget = () => {
            if (stopped || budgetTimer != null) return;
            budgetTimer = setTimeout(() => fail(lastError || new LocationError(LOCATION_ERROR.TIMEOUT)), timeout);
        };
        if (whenPermitted) Promise.resolve().then(() => whenPermitted(signal)).catch(() => undefined).then(startBudget);
        else startBudget();
        Promise.resolve().then(() => {
            if (stopped) return undefined;
            // 插件可能在返回 id 之前就回调了首个位置并已停止
            return Promise.resolve(watch(onFix)).then((id) => {
                if (stopped) release(id);
                else watchId = id;
            });
        }).catch((error) => fail(classifyError(error)));
    });
}

// 两个插件的权限别名相同（location 精确 / coarseLocation 模糊），授权流程共用
async function nativeLocator() {
    if (getPlatform() === 'android') {
        const { plugin } = await loadAmapLocation();
        return {
            plugin,
            classify: classifyAmap,
            timeout: NATIVE_LOCATE_TIMEOUT_MS,
            // 精度由高德 SDK 按已授予的权限决定（仅模糊权限时返回模糊位置），不会再请求升级为精确位置
            locate: (permission, { timeout, signal }) => nativeCall(
                () => plugin.getCurrentPosition({ timeout }).then(fromAmapPosition), { timeout, signal })
        };
    }
    const { Geolocation } = await import('@capacitor/geolocation');
    return {
        plugin: Geolocation,
        classify: classifyIosPlugin,
        timeout: IOS_LOCATE_TIMEOUT_MS,
        // 插件的 timeout 只限制首个位置（不传时只有 5 秒），之后由 locateWithWatch 计时
        locate: (permission, { timeout, onUpdate, signal }) => locateWithWatch({
            watch: (callback) => Geolocation.watchPosition({
                enableHighAccuracy: permission.location === 'granted', timeout, maximumAge: 0
            }, callback),
            clearWatch: (id) => Geolocation.clearWatch({ id }),
            timeout,
            onUpdate,
            signal
        })
    };
}

// Android 弹出系统定位授权时，网页层同时在顶部显示用途说明（应用市场合规检测要求申请权限时告知目的，
// 系统弹窗本身不带说明；iOS 的系统弹窗已显示 Info.plist 里的用途文字）。监听者收到 true / false。
const permissionPromptListeners = new Set();

export function onLocationPermissionPrompt(listener) {
    permissionPromptListeners.add(listener);
    return () => permissionPromptListeners.delete(listener);
}

function announcePermissionPrompt(active) {
    for (const listener of permissionPromptListeners) {
        try { listener(active); } catch (e) { /* 说明条出错不影响定位 */ }
    }
}

const hasLocationPermission = (permission) => permission?.location === 'granted' || permission?.coarseLocation === 'granted';

async function locateNative({ timeout: requested, onUpdate, signal, prompt }) {
    const { plugin, classify: toLocationError, timeout: platformTimeout, locate } = await nativeLocator();
    const timeout = requested ?? platformTimeout;
    const permission = await ensureNativePermission({ plugin, toLocationError, timeout, signal, prompt });
    try {
        return await locate(permission, { timeout, onUpdate, signal });
    } catch (error) {
        throw toLocationError(error);
    }
}

// App 的定位权限：没有时按 prompt 申请（Android 申请期间顶部显示用途说明），仍没有则报 PERMISSION_DENIED
async function ensureNativePermission({ plugin, toLocationError, timeout, signal, prompt }) {
    let permission;
    try {
        permission = await nativeCall(() => plugin.checkPermissions(), { timeout, signal });
    } catch (error) {
        // 系统定位总开关关闭时，iOS 插件检查权限本身就会失败
        throw toLocationError(error);
    }
    if (!hasLocationPermission(permission)) {
        // prompt: false（启动时的自动定位）只用已授予的权限，不弹系统授权
        if (!prompt) throw new LocationError(LOCATION_ERROR.PERMISSION_DENIED);
        const explain = getPlatform() === 'android';
        if (explain) announcePermissionPrompt(true);
        try {
            permission = await nativeCall(() => plugin.requestPermissions({ permissions: ['location', 'coarseLocation'] }), { signal });
        } catch (error) {
            throw toLocationError(error);
        } finally {
            if (explain) announcePermissionPrompt(false);
        }
    }
    if (!hasLocationPermission(permission)) {
        throw new LocationError(LOCATION_ERROR.PERMISSION_DENIED);
    }
    return permission;
}

// 支付宝和安卓 UC 浏览器的 H5 定位已是 GCJ-02（与高德 JS 定位插件的判断一致），其余浏览器返回 WGS-84
function browserReturnsGcj02() {
    const ua = String(globalThis.navigator?.userAgent || '').toLowerCase();
    return ua.includes('alipay') || (ua.includes('ucbrowser') && ua.includes('android'));
}

function fromBrowserPosition(raw) {
    const { longitude, latitude, accuracy } = raw?.coords || {};
    if (!Number.isFinite(longitude) || !Number.isFinite(latitude)) return null;
    const alreadyGcj02 = browserReturnsGcj02();
    const converted = alreadyGcj02 ? { lng: longitude, lat: latitude } : wgs84ToGcj02(longitude, latitude);
    return {
        lng: converted.lng,
        lat: converted.lat,
        accuracy: Number.isFinite(accuracy) ? accuracy : null,
        coordSystem: 'GCJ-02',
        source: 'browser',
        converted: !alreadyGcj02,
        raw: { lng: longitude, lat: latitude, coordSystem: alreadyGcj02 ? 'GCJ-02' : 'WGS-84' },
        timestamp: raw.timestamp || Date.now()
    };
}

// 授权弹窗还没答复时先不计时，也不拿 IP 位置顶替（浏览器自己的 timeout 同样从授权之后算起）。
// 不支持 Permissions API 的浏览器直接开始计时。
function whenGeolocationPermitted(signal) {
    const permissions = globalThis.navigator?.permissions;
    if (!permissions?.query) return Promise.resolve();
    return permissions.query({ name: 'geolocation' }).then((status) => {
        if (status.state !== 'prompt') return undefined;
        return new Promise((resolve) => {
            const done = () => {
                status.removeEventListener('change', onChange);
                resolve();
            };
            const onChange = () => { if (status.state !== 'prompt') done(); };
            status.addEventListener('change', onChange);
            signal?.addEventListener('abort', done, { once: true });
        });
    }).catch(() => undefined);
}

/**
 * 浏览器定位：返回最先拿到的位置；传了 onUpdate 时继续等更准的结果（见文件开头的流程说明）。
 * 导出供测试注入假的定位接口。
 * @param {{ geolocation?: Geolocation|null, ipLocate?: () => Promise<object>, toPosition?: (raw: any) => object|null,
 *           whenPermitted?: (signal?: AbortSignal) => Promise<void>, timeout?: number, ipDelay?: number,
 *           onUpdate?: (position: object) => void, signal?: AbortSignal }} options
 */
export function locateWithBrowser({
    geolocation,
    ipLocate,
    toPosition = fromBrowserPosition,
    whenPermitted = whenGeolocationPermitted,
    timeout = WEB_LOCATE_TIMEOUT_MS,
    ipDelay = IP_FALLBACK_DELAY_MS,
    onUpdate,
    signal
}) {
    return new Promise((resolve, reject) => {
        let best = null;
        let settled = false;
        let stopped = false;
        let watchId = null;
        let budgetTimer = null;
        let ipTimer = null;
        let ipRequested = false;
        let ipFailed = !ipLocate;
        let coarseFailed = !geolocation;
        let watchFailed = !geolocation;
        let browserError = null;

        const stop = () => {
            if (stopped) return;
            stopped = true;
            clearTimeout(budgetTimer);
            clearTimeout(ipTimer);
            if (watchId != null) geolocation.clearWatch(watchId);
            signal?.removeEventListener('abort', onAbort);
        };
        const fail = (error) => {
            stop();
            if (!settled) {
                settled = true;
                reject(error);
            }
        };
        // 浏览器两路都报错、IP 定位也失败时不再等到超时
        const failIfExhausted = () => {
            if (!settled && coarseFailed && watchFailed && ipFailed) {
                fail(browserError || new LocationError(LOCATION_ERROR.POSITION_UNAVAILABLE));
            }
        };
        const offer = (position) => {
            if (stopped || !position || !isBetterFix(position, best)) return;
            best = position;
            clearTimeout(ipTimer);
            if (!settled) {
                settled = true;
                resolve(position);
            } else {
                onUpdate?.(position);
            }
            if (!onUpdate || accuracyRank(position) <= TARGET_ACCURACY_M) stop();
        };
        // 已经有浏览器结果时 IP 位置不可能更准，不再请求
        const requestIp = () => {
            if (ipRequested || stopped || best || !ipLocate) return;
            ipRequested = true;
            clearTimeout(ipTimer);
            Promise.resolve().then(ipLocate).then(offer, () => {
                ipFailed = true;
                failIfExhausted();
            });
        };
        const onBrowserError = (error) => {
            if (stopped) return;
            const reason = fromPositionError(error);
            if (reason.code === LOCATION_ERROR.PERMISSION_DENIED) {
                fail(reason);
                return;
            }
            browserError = reason;
            requestIp();
            failIfExhausted();
        };
        const onAbort = () => fail(new LocationError(LOCATION_ERROR.ABORTED));

        if (signal?.aborted) {
            onAbort();
            return;
        }
        signal?.addEventListener('abort', onAbort, { once: true });

        if (geolocation) {
            const onPosition = (raw) => offer(toPosition(raw));
            try {
                geolocation.getCurrentPosition(onPosition, (error) => {
                    coarseFailed = true;
                    onBrowserError(error);
                }, { enableHighAccuracy: false, maximumAge: COARSE_MAX_AGE_MS, timeout });
                const id = geolocation.watchPosition(onPosition, (error) => {
                    watchFailed = true;
                    onBrowserError(error);
                }, { enableHighAccuracy: true, maximumAge: 0, timeout });
                if (stopped) geolocation.clearWatch(id);
                else watchId = id;
            } catch (error) {
                coarseFailed = true;
                watchFailed = true;
                browserError = classify(error);
            }
        }
        if (stopped) return;
        if (coarseFailed && watchFailed) {
            budgetTimer = setTimeout(() => fail(browserError || new LocationError(LOCATION_ERROR.TIMEOUT)), timeout);
            requestIp();
            failIfExhausted();
            return;
        }
        Promise.resolve(whenPermitted(signal)).catch(() => undefined).then(() => {
            if (stopped) return;
            budgetTimer = setTimeout(() => fail(browserError || new LocationError(LOCATION_ERROR.TIMEOUT)), timeout);
            if (!best) ipTimer = setTimeout(requestIp, ipDelay);
        });
    });
}

let amapGeolocation = null;

// 只用高德的 IP 定位（noGeoLocation: 3 关掉它自带的浏览器定位，浏览器定位由 locateWithBrowser 负责）
function ensureAmapIpLocator(map) {
    if (amapGeolocation) return Promise.resolve(amapGeolocation);
    if (!window.AMap) return Promise.reject(new LocationError(LOCATION_ERROR.NOT_READY));
    return new Promise((resolve, reject) => {
        window.AMap.plugin('AMap.Geolocation', () => {
            try {
                const geolocation = new window.AMap.Geolocation({
                    noGeoLocation: 3,
                    showButton: false,
                    showMarker: false,
                    showCircle: false,
                    panToLocation: false,
                    zoomToAccuracy: false,
                    getCityWhenFail: false
                });
                if (map && typeof map.addControl === 'function') map.addControl(geolocation);
                amapGeolocation = geolocation;
                resolve(geolocation);
            } catch (error) {
                reject(error);
            }
        });
    });
}

/** 地图实例销毁时调用，下次定位重新创建控件。 */
export function releaseLocationControl(map) {
    if (amapGeolocation && map && typeof map.removeControl === 'function') {
        try { map.removeControl(amapGeolocation); } catch (e) { /* ignore */ }
    }
    amapGeolocation = null;
}

async function locateByIp(map) {
    const locator = await ensureAmapIpLocator(map);
    const result = await new Promise((resolve, reject) => {
        locator.getCurrentPosition((status, locateResult) => {
            if (status === 'complete' && locateResult && locateResult.position) resolve(locateResult);
            else reject(locateResult || new Error(t('platform:geolocation.failed')));
        });
    });
    const pos = result.position;
    const lng = typeof pos.getLng === 'function' ? pos.getLng() : pos.lng;
    const lat = typeof pos.getLat === 'function' ? pos.getLat() : pos.lat;
    if (!Number.isFinite(lng) || !Number.isFinite(lat)) throw new LocationError(LOCATION_ERROR.POSITION_UNAVAILABLE);
    return {
        lng,
        lat,
        accuracy: null,
        coordSystem: 'GCJ-02',
        source: 'ip',
        // 高德 IP 定位直接返回 GCJ-02，这里不再转换
        converted: false,
        timestamp: Date.now()
    };
}

function locateWeb({ map, timeout, onUpdate, signal }) {
    if (!canUseBrowserLocation()) return Promise.reject(new LocationError(LOCATION_ERROR.INSECURE_CONTEXT));
    return locateWithBrowser({
        geolocation: globalThis.navigator?.geolocation || null,
        ipLocate: () => locateByIp(map),
        timeout,
        onUpdate,
        signal
    });
}

/**
 * 获取当前位置（GCJ-02）。
 * 网页端和 iOS 先返回最先拿到的位置（可能只是粗略位置）；传了 onUpdate 时，之后明显更准的位置继续回调，
 * 直到精度达到 20 米、超时（网页默认 30 秒，iOS 20 秒）或 signal 取消。
 * Android 只返回一次定位结果（高德定位 SDK，默认 10 秒超时），不会回调 onUpdate。
 * prompt（默认 true）只作用于 App：为 false 时没有定位权限就直接报 PERMISSION_DENIED，不弹系统授权。
 * @param {{ map?: any, timeout?: number, onUpdate?: (position: object) => void, signal?: AbortSignal, prompt?: boolean }} options
 */
export async function getCurrentLocation({ map, timeout, onUpdate, signal, prompt = true } = {}) {
    if (isNativePlatform()) return locateNative({ timeout, onUpdate, signal, prompt });
    return locateWeb({ map, timeout: timeout ?? WEB_LOCATE_TIMEOUT_MS, onUpdate, signal });
}

// ---- 持续定位（地图的定位开关，map/locationTracking.js） ----
// 开关打开后在前台一直定位，直到调用方取消 signal（关掉开关、切到后台、地图页被盖住）或出现致命错误（onError 之后不再回调）。
//   网页：粗略单次定位与高精度 watchPosition 在同一条生命周期里，浏览器几秒没有结果时先用高德 IP 定位顶一个粗略位置；
//   iOS：@capacitor/geolocation 的 watchPosition（系统 startUpdatingLocation）；
//   Android：高德定位插件的连续定位（startWatch，事件 locationUpdate / locationError；高德连续失败时插件改用系统定位）。
// 首个设备位置（IP 定位不算）期限内没到报错（有过暂时错误时报那个错误，否则 TIMEOUT）；之后不限时，暂时取不到位置不算致命。
const TRACK_TIMEOUT_MS = { web: 30000, ios: IOS_LOCATE_TIMEOUT_MS, android: 15000 };
const ANDROID_WATCH_INTERVAL_MS = 2000;
const TRACK_JITTER_M = 2;
const WORSE_ACCURACY_RATIO = 3;
const WORSE_ACCURACY_HOLD_MS = 30000;

/**
 * 持续定位里是否采用新位置。last 为上一个采用的位置，acceptedAt 为采用它的时间。
 *  - 离上一个不到 2 米、精度也没好 20%：抖动，丢掉；
 *  - 精度差 3 倍以上、且两点的误差圈重叠（距离小于新位置的精度）：没有移动的证据，30 秒内丢掉，
 *    免得 GPS 正常时被一次网络粗定位拉走；离得比新精度还远就采用（进隧道、上高架时人确实走远了）。
 */
export function acceptTrackingFix(next, last, acceptedAt = 0, now = Date.now()) {
    if (!last) return true;
    const distance = distanceMeters(last, next);
    const nextAccuracy = accuracyRank(next);
    const lastAccuracy = accuracyRank(last);
    if (distance < TRACK_JITTER_M && nextAccuracy > lastAccuracy * MIN_IMPROVEMENT_RATIO) return false;
    if (lastAccuracy !== Infinity && nextAccuracy > lastAccuracy * WORSE_ACCURACY_RATIO
        && distance < nextAccuracy && now - acceptedAt < WORSE_ACCURACY_HOLD_MS) return false;
    return true;
}

// 三种来源共用：首个设备位置的期限、位置过滤、致命错误只报一次、取消或出错后释放资源且不再回调
function trackingSink({ onFix, onError, timeout, now, maxAge, signal }) {
    let last = null;
    let acceptedAt = 0;
    let device = false;
    let done = false;
    let lastError = null;
    let timer = null;
    let release = () => undefined;
    const finish = () => {
        if (done) return false;
        done = true;
        clearTimeout(timer);
        signal?.removeEventListener('abort', onAbort);
        try { release(); } catch (e) { /* 释放失败不影响调用方 */ }
        return true;
    };
    const onAbort = () => { finish(); };
    const sink = {
        get done() { return done; },
        setRelease(fn) {
            release = fn;
            if (done) {
                try { fn(); } catch (e) { /* ignore */ }
            }
        },
        startDeadline() {
            if (done || device || timer != null) return;
            timer = setTimeout(() => sink.fail(lastError || new LocationError(LOCATION_ERROR.TIMEOUT)), timeout);
        },
        offer(position) {
            if (done || !position) return;
            const at = now();
            if (maxAge != null && Number.isFinite(position.timestamp) && at - position.timestamp > maxAge) return;
            if (!acceptTrackingFix(position, last, acceptedAt, at)) return;
            last = position;
            acceptedAt = at;
            if (position.source !== 'ip' && !device) {
                device = true;
                clearTimeout(timer);
            }
            onFix?.(position);
        },
        transient(error) { lastError = error; },
        fail(error) {
            if (finish()) onError?.(error);
        }
    };
    if (signal?.aborted) finish();
    else signal?.addEventListener('abort', onAbort, { once: true });
    return sink;
}

/**
 * 网页持续定位。导出供测试注入假的定位接口。
 * @param {{ geolocation?: Geolocation|null, ipLocate?: () => Promise<object>, toPosition?: (raw: any) => object|null,
 *           whenPermitted?: (signal?: AbortSignal) => Promise<void>, timeout?: number, ipDelay?: number, now?: () => number,
 *           onFix?: (position: object) => void, onError?: (error: LocationError) => void, signal?: AbortSignal }} options
 */
export function trackWithBrowser({
    geolocation,
    ipLocate,
    toPosition = fromBrowserPosition,
    whenPermitted = whenGeolocationPermitted,
    timeout = TRACK_TIMEOUT_MS.web,
    ipDelay = IP_FALLBACK_DELAY_MS,
    now = Date.now,
    onFix,
    onError,
    signal
}) {
    let watchId = null;
    let ipTimer = null;
    let ipRequested = false;
    let located = false;
    let coarseFailed = !geolocation;
    let watchFailed = !geolocation;
    let ipFailed = !ipLocate;
    let browserError = null;
    const sink = trackingSink({
        onFix: (position) => {
            located = true;
            clearTimeout(ipTimer);
            onFix?.(position);
        },
        onError, timeout, now, maxAge: null, signal
    });
    sink.setRelease(() => {
        clearTimeout(ipTimer);
        if (watchId != null) geolocation.clearWatch(watchId);
    });
    if (sink.done) return;

    // 浏览器定位不可用（没有接口或调用即抛错）且 IP 定位也失败时不再等到期限
    const failIfExhausted = () => {
        if (coarseFailed && watchFailed && ipFailed) sink.fail(browserError || new LocationError(LOCATION_ERROR.POSITION_UNAVAILABLE));
    };
    // 已经有位置时 IP 位置不可能更准，不再请求
    const requestIp = () => {
        if (ipRequested || sink.done || located || !ipLocate) return;
        ipRequested = true;
        clearTimeout(ipTimer);
        Promise.resolve().then(ipLocate).then((position) => {
            if (!located) sink.offer(position);
        }, () => {
            ipFailed = true;
            failIfExhausted();
        });
    };
    // 持续定位的错误只有拒绝授权是致命的；其余（暂时取不到、浏览器超时）watch 仍在进行
    const onBrowserError = (error) => {
        if (sink.done) return;
        const reason = fromPositionError(error);
        if (reason.code === LOCATION_ERROR.PERMISSION_DENIED) {
            sink.fail(reason);
            return;
        }
        browserError = reason;
        sink.transient(reason);
        requestIp();
    };

    if (geolocation) {
        const onPosition = (raw) => sink.offer(toPosition(raw));
        try {
            geolocation.getCurrentPosition(onPosition, (error) => {
                coarseFailed = true;
                onBrowserError(error);
            }, { enableHighAccuracy: false, maximumAge: COARSE_MAX_AGE_MS, timeout });
            // 不给 watch 设 timeout：首个位置的期限由 sink 计时，之后长时间没有新位置也不算错
            const id = geolocation.watchPosition(onPosition, onBrowserError, { enableHighAccuracy: true, maximumAge: 0 });
            if (sink.done) geolocation.clearWatch(id);
            else watchId = id;
        } catch (error) {
            coarseFailed = true;
            watchFailed = true;
            browserError = classify(error);
            sink.transient(browserError);
        }
    }
    if (sink.done) return;
    if (coarseFailed && watchFailed) {
        sink.startDeadline();
        requestIp();
        failIfExhausted();
        return;
    }
    // 授权弹窗还没答复时不计时，也不拿 IP 位置顶替
    Promise.resolve(whenPermitted(signal)).catch(() => undefined).then(() => {
        if (sink.done) return;
        sink.startDeadline();
        if (!located) ipTimer = setTimeout(requestIp, ipDelay);
    });
}

/**
 * iOS 持续定位（插件 watchPosition）。导出供测试注入假的插件。
 * @param {{ watch: (callback: (raw: any, error?: any) => void) => Promise<string>, clearWatch: (id: string) => Promise<void>,
 *           toPosition?: (raw: any) => object, classifyError?: (error: any) => LocationError, timeout?: number, maxAge?: number,
 *           now?: () => number, onFix?: (position: object) => void, onError?: (error: LocationError) => void, signal?: AbortSignal }} options
 */
export function trackWithWatch({
    watch,
    clearWatch,
    toPosition = fromSystemPosition,
    classifyError = classifyIosPlugin,
    timeout = TRACK_TIMEOUT_MS.ios,
    maxAge = COARSE_MAX_AGE_MS,
    now = Date.now,
    onFix,
    onError,
    signal
}) {
    let watchId = null;
    const release = (id) => { Promise.resolve().then(() => clearWatch(id)).catch(() => undefined); };
    const sink = trackingSink({ onFix, onError, timeout, now, maxAge, signal });
    sink.setRelease(() => { if (watchId != null) release(watchId); });
    if (sink.done) return Promise.resolve();
    sink.startDeadline();
    const onRaw = (raw, error) => {
        if (sink.done) return;
        if (!raw) {
            // 一时取不到位置时插件仍在持续定位；无权限、定位关闭、插件首个位置超时（已停止）都是致命的
            const reason = classifyError(error);
            if (reason.code === LOCATION_ERROR.POSITION_UNAVAILABLE) sink.transient(reason);
            else sink.fail(reason);
            return;
        }
        let position;
        try {
            position = toPosition(raw);
        } catch (e) {
            sink.transient(classify(e));
            return;
        }
        sink.offer(position);
    };
    return Promise.resolve()
        .then(() => (sink.done ? undefined : Promise.resolve(watch(onRaw)).then((id) => {
            if (sink.done) release(id);
            else watchId = id;
        })))
        .catch((error) => sink.fail(classifyError(error)));
}

/**
 * Android 持续定位（高德定位插件 startWatch / stopWatch 与事件）。导出供测试注入假的插件。
 * @param {{ plugin: any, toPosition?: (raw: any) => object, classifyError?: (error: any) => LocationError, interval?: number,
 *           timeout?: number, maxAge?: number, now?: () => number, onFix?: (position: object) => void,
 *           onError?: (error: LocationError) => void, signal?: AbortSignal }} options
 */
export async function trackWithPlugin({
    plugin,
    toPosition = fromAmapPosition,
    classifyError = classifyAmap,
    interval = ANDROID_WATCH_INTERVAL_MS,
    timeout = TRACK_TIMEOUT_MS.android,
    maxAge = COARSE_MAX_AGE_MS,
    now = Date.now,
    onFix,
    onError,
    signal
}) {
    const handles = [];
    let started = false;
    const cleanup = () => {
        for (const handle of handles.splice(0)) Promise.resolve().then(() => handle?.remove?.()).catch(() => undefined);
        if (started) {
            started = false;
            Promise.resolve().then(() => plugin.stopWatch()).catch(() => undefined);
        }
    };
    const sink = trackingSink({ onFix, onError, timeout, now, maxAge, signal });
    sink.setRelease(cleanup);
    if (sink.done) return;
    const onRaw = (raw) => {
        if (sink.done) return;
        let position;
        try {
            position = toPosition(raw);
        } catch (e) {
            sink.transient(classify(e));
            return;
        }
        sink.offer(position);
    };
    // 插件只把收回权限、关掉系统定位当作结束（之后自己停止）；高德的其他错误插件会继续重试或改用系统定位
    const onFailure = (error) => {
        if (sink.done) return;
        const reason = classifyError(error);
        if (reason.code === LOCATION_ERROR.PERMISSION_DENIED || reason.code === LOCATION_ERROR.SERVICES_DISABLED) sink.fail(reason);
        else sink.transient(reason);
    };
    try {
        handles.push(await plugin.addListener('locationUpdate', onRaw));
        if (sink.done) return cleanup();
        handles.push(await plugin.addListener('locationError', onFailure));
        if (sink.done) return cleanup();
        sink.startDeadline();
        started = true;
        await plugin.startWatch({ interval });
        if (sink.done) cleanup();
    } catch (error) {
        sink.fail(classifyError(error));
        cleanup();
    }
}

/**
 * 持续定位入口（GCJ-02，同 getCurrentLocation 的位置格式）。App 先检查权限，prompt 为 false 时没有权限直接报 PERMISSION_DENIED
 * （回前台恢复时用，不弹授权）。位置依次交给 onFix；致命错误交给 onError 后自动停止；signal 取消后不再回调。
 * @param {{ map?: any, prompt?: boolean, signal?: AbortSignal, onFix?: (position: object) => void, onError?: (error: LocationError) => void }} options
 */
export async function trackLocation({ map, prompt = true, signal, onFix, onError } = {}) {
    let failed = false;
    const fail = (error) => {
        if (failed || signal?.aborted) return;
        failed = true;
        onError?.(error);
    };
    if (signal?.aborted) return;
    if (!isNativePlatform()) {
        if (!canUseBrowserLocation()) {
            fail(new LocationError(LOCATION_ERROR.INSECURE_CONTEXT));
            return;
        }
        trackWithBrowser({ geolocation: globalThis.navigator?.geolocation || null, ipLocate: () => locateByIp(map), onFix, onError: fail, signal });
        return;
    }
    try {
        const { plugin, classify: toLocationError, timeout } = await nativeLocator();
        const permission = await ensureNativePermission({ plugin, toLocationError, timeout, signal, prompt });
        if (signal?.aborted) return;
        if (getPlatform() === 'android') {
            await trackWithPlugin({ plugin, onFix, onError: fail, signal });
            return;
        }
        // 插件的 timeout 只限制首个位置；之后由 trackWithWatch 的期限与 signal 控制
        await trackWithWatch({
            watch: (callback) => plugin.watchPosition({
                enableHighAccuracy: permission.location === 'granted', timeout: TRACK_TIMEOUT_MS.ios, maximumAge: 0
            }, callback),
            clearWatch: (id) => plugin.clearWatch({ id }),
            onFix,
            onError: fail,
            signal
        });
    } catch (error) {
        if (error?.code === LOCATION_ERROR.ABORTED) return;
        fail(error instanceof LocationError ? error : classify(error));
    }
}

// ---- 取一个“此刻的位置”（打卡、到访推断）----
// 与地图定位的缓存 / 逐步变准分开。被动取样（prompt: false）只用已有权限，用户主动操作时可以申请；需要精确位置权限。
//   maxAccuracy：精度差于它的位置不用；等待期内收到过位置但都不够准时报 INACCURATE（带最好的一次精度）。
//   maxAge：位置最多多旧。比手机时钟晚 3 秒以内也算新鲜（GPS 时间与系统时钟有偏差），交出时 timestamp 压到当前时间。
//   安卓传了 maxAccuracy 时由插件持续取点直到够准（AMapLocationPlugin.getCurrentPosition），不传时是一次单次定位；
//   iOS 与网页用持续定位（locateWithWatch），网页在授权弹窗答复之后才开始计时。
const FRESH_FUTURE_TOLERANCE_MS = 3000;
// 安卓插件到期时才报 INACCURATE 或高德的失败原因，JS 的截止时间多等一会儿，免得抢先报成超时
const NATIVE_RESULT_GRACE_MS = 2000;

export async function getFreshLocation({ signal, timeout = 10000, prompt = false, maxAccuracy = Infinity, maxAge = 15000, now = Date.now } = {}) {
    const required = Number.isFinite(maxAccuracy) ? maxAccuracy : null;
    let rejected = false;
    let bestRejected = Infinity;
    const accept = (convert, raw) => {
        const fix = convert(raw);
        const at = now();
        const timestamp = fix?.timestamp;
        if (!fix || !Number.isFinite(timestamp) || timestamp - at > FRESH_FUTURE_TOLERANCE_MS || at - timestamp > maxAge) {
            throw new LocationError(LOCATION_ERROR.POSITION_UNAVAILABLE);
        }
        if (required !== null && !(accuracyRank(fix) <= required)) {
            rejected = true;
            bestRejected = Math.min(bestRejected, accuracyRank(fix));
            throw inaccurateError(bestRejected, required);
        }
        return { ...fix, timestamp: Math.min(timestamp, at) };
    };
    // 收到过不够准的位置时，到期报 INACCURATE（中间来的暂时错误不覆盖它）
    const settle = (error) => {
        if (error?.code === LOCATION_ERROR.INACCURATE) return inaccurateError(error.accuracy ?? bestRejected, required, error.cause);
        if (rejected && (error?.code === LOCATION_ERROR.TIMEOUT || error?.code === LOCATION_ERROR.POSITION_UNAVAILABLE)) {
            return inaccurateError(bestRejected, required, error);
        }
        return error;
    };
    if (isNativePlatform()) {
        const { plugin, classify: toLocationError } = await nativeLocator();
        try {
            let permission = await nativeCall(() => plugin.checkPermissions(), { timeout, signal });
            if (permission.location !== 'granted' && prompt) {
                const explain = getPlatform() === 'android';
                if (explain) announcePermissionPrompt(true);
                try {
                    permission = await nativeCall(() => plugin.requestPermissions({ permissions: ['location', 'coarseLocation'] }), { signal });
                } finally {
                    if (explain) announcePermissionPrompt(false);
                }
            }
            if (permission.location !== 'granted') {
                throw new LocationError(permission.coarseLocation === 'granted' ? LOCATION_ERROR.PRECISE_DENIED : LOCATION_ERROR.PERMISSION_DENIED);
            }
            if (getPlatform() === 'android') {
                const options = required === null ? { timeout } : { timeout, maxAccuracy: required, maxAge };
                return await nativeCall(() => plugin.getCurrentPosition(options).then((raw) => accept(fromAmapPosition, raw)),
                    { timeout: required === null ? timeout : timeout + NATIVE_RESULT_GRACE_MS, signal });
            }
            return await locateWithWatch({
                watch: (callback) => plugin.watchPosition({ enableHighAccuracy: true, maximumAge: 0, timeout }, callback),
                clearWatch: (id) => plugin.clearWatch({ id }),
                toPosition: (raw) => accept(fromSystemPosition, raw),
                maxAge,
                now,
                timeout,
                signal
            });
        } catch (error) {
            // 安卓插件到期时报的 INACCURATE：最好的精度在 data.accuracy
            if (error?.code === LOCATION_ERROR.INACCURATE && !(error instanceof LocationError)) {
                throw settle(inaccurateError(Number(error.data?.accuracy), required, error));
            }
            throw settle(toLocationError(error));
        }
    }
    const geolocation = globalThis.navigator?.geolocation;
    if (!geolocation) throw new LocationError(LOCATION_ERROR.POSITION_UNAVAILABLE);
    if (!prompt) {
        const permission = await navigator.permissions?.query({ name: 'geolocation' }).catch(() => null);
        if (permission?.state !== 'granted') throw new LocationError(LOCATION_ERROR.PERMISSION_DENIED);
    }
    try {
        return await locateWithWatch({
            watch: (callback) => geolocation.watchPosition((raw) => callback(raw), (error) => callback(null, error),
                { enableHighAccuracy: true, maximumAge: 0, timeout }),
            clearWatch: (id) => geolocation.clearWatch(id),
            toPosition: (raw) => accept(fromBrowserPosition, raw),
            classifyError: fromPositionError,
            whenPermitted: prompt ? whenGeolocationPermitted : undefined,
            maxAge,
            now,
            timeout,
            signal
        });
    } catch (error) {
        throw settle(error instanceof LocationError ? error : classify(error));
    }
}
