// 连不上服务器时的提示文字。
// 浏览器 / WebView 的 fetch 在断网、连不上服务器、证书或跨域失败时只给一个 TypeError，
// 文字是引擎自己的英文（WKWebView「Load failed」、Chromium「Failed to fetch」、Firefox「NetworkError when attempting to fetch resource.」），
// 各处又直接显示 error.message。这里在启动时包一层 fetch，把发往本站接口（后端、高德代理、资源地址）的这种失败
// 换成本地化文案，原始错误留在 cause 里；类型仍是 TypeError（externalSearch 等按类型判断的代码不受影响）。
// 不处理：第三方地址（高德 SDK、底图、小伙伴资源）、本地文件（capacitor://、blob:、data:）、主动取消或超时、
// HTTP 状态码错误、读响应体途中断开（res.json() 抛出的 TypeError，很少见，仍是原文）。
// 当前没有 Service Worker，也没有启用 CapacitorHttp；以后加上时要另行处理。

import { t } from '../i18n/index.js';

const NETWORK_ERROR = Symbol.for('foodmap.networkError');
const WRAPPED = Symbol.for('foodmap.networkErrorCopy');

/** 是否是换过文案的“连不上服务器”失败 */
export function isNetworkError(error) {
    return !!error && error[NETWORK_ERROR] === true;
}

/** 把 fetch 的 TypeError 换成带本地化文字的同类型错误 */
export function toNetworkError(error) {
    if (!(error instanceof TypeError) || error[NETWORK_ERROR]) return error;
    const friendly = new TypeError(t('common:error.network'), { cause: error });
    friendly[NETWORK_ERROR] = true;
    return friendly;
}

function originOf(value, base) {
    try { return new URL(value, base).origin; } catch { return ''; }
}

function requestUrl(input) {
    if (typeof input === 'string') return input;
    if (input && typeof input.url === 'string') return input.url;
    return String(input ?? '');
}

function wasAborted(input, init) {
    return !!(init?.signal?.aborted || (input && typeof input === 'object' && input.signal?.aborted));
}

/**
 * 启动时调用一次（重复调用不会再包一层）。
 * origins：本站接口的地址（只看 origin），只有发往这些地址的请求失败才换文案。
 */
export function installNetworkErrorCopy({ target = globalThis, origins = [], base } = {}) {
    const original = target?.fetch;
    if (typeof original !== 'function' || original[WRAPPED]) return;
    const pageBase = base ?? (typeof location !== 'undefined' ? location.href : undefined);
    const allowed = new Set(origins.map((value) => originOf(value, pageBase)).filter((value) => value && value !== 'null'));
    if (!allowed.size) return;
    const wrapped = function fetchWithNetworkCopy(...args) {
        return Reflect.apply(original, target, args).catch((error) => {
            const [input, init] = args;
            if (wasAborted(input, init) || !allowed.has(originOf(requestUrl(input), pageBase))) throw error;
            throw toNetworkError(error);
        });
    };
    wrapped[WRAPPED] = true;
    target.fetch = wrapped;
}
