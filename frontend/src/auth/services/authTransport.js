// 登录、注册、找回密码共用的请求传输：超时、取消、请求编号，以及 iOS Chrome 的 XHR 路径。界面见 authSession.js 的调用方。
import { getClientInfo } from '../../platform/env.js';
import { t } from '../../i18n/index.js';

export const REQUEST_TIMEOUT_MS = 12000;

async function parseResponseBody(res) {
    const text = await res.text();
    if (!text) return {};
    try {
        return JSON.parse(text);
    } catch {
        return { error: text.slice(0, 160) };
    }
}

export function getFriendlyErrorMessage(status, fallback, action) {
    const serverMessage = typeof fallback === "string" ? fallback : "";
    if (serverMessage) return serverMessage;
    if (status === 400) return t('auth:page.error.badRequest', { action });
    if (status === 401) return t('auth:page.error.wrongCredentials');
    if (status === 403) return t('auth:page.error.forbidden');
    if (status === 404) return t('auth:page.error.unavailable', { action });
    if (status === 409) return t('auth:page.error.usernameTaken');
    if (status === 429) return t('auth:page.error.tooManyRequests');
    if (status >= 500) return t('auth:page.error.server');
    return t('auth:page.error.failedStatus', { action, status });
}

export function appendRequestId(message, requestId) {
    const safeRequestId = typeof requestId === 'string' && /^[A-Za-z0-9._:-]{8,128}$/.test(requestId)
        ? requestId
        : '';
    return safeRequestId ? t('auth:page.withRequestId', { message, safeRequestId }) : message;
}

function createClientRequestId() {
    try {
        if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
            return crypto.randomUUID();
        }
    } catch (error) { }
    const random = Math.random().toString(36).slice(2, 12);
    return `web-${Date.now().toString(36)}-${random}`;
}

export function withRequestId(url, requestId) {
    const separator = String(url).includes('?') ? '&' : '?';
    return `${url}${separator}request_id=${encodeURIComponent(requestId)}`;
}

export function createRequestState() {
    return {
        controller: typeof AbortController !== "undefined" ? new AbortController() : null,
        xhr: null,
        requestId: createClientRequestId(),
        cancelled: false,
        timedOut: false
    };
}

// 登录/注册时附带客户端平台与版本，服务端据此区分设备会话（不含任何凭证或设备指纹）
export function clientFields() {
    const client = getClientInfo();
    return { 'client[platform]': client.platform, 'client[app_version]': client.app_version };
}

export function formBody(fields) {
    return Object.entries(fields)
        .map(([key, value]) => `${encodeURIComponent(key)}=${encodeURIComponent(value)}`)
        .join("&");
}

export function isIOSChrome() {
    if (typeof navigator === 'undefined') return false;
    return /CriOS\//i.test(navigator.userAgent || '');
}

function parseResponseText(text) {
    if (!text) return {};
    try {
        return JSON.parse(text);
    } catch {
        return { error: String(text).slice(0, 160) };
    }
}

function xhrResponseWithTimeout(url, options, request, timeoutMs) {
    return new Promise((resolve, reject) => {
        const xhr = new XMLHttpRequest();
        let settled = false;
        let deadlineTimerId;
        let readyStatePollId;
        request.xhr = xhr;

        const cleanup = () => {
            window.clearTimeout(deadlineTimerId);
            window.clearInterval(readyStatePollId);
            request.xhr = null;
        };
        const resolveCompletedResponse = () => {
            if (settled || xhr.readyState !== 4) return;
            // Status 0 means the request was aborted or the response was not
            // exposed to JavaScript. Treating it as a completed HTTP response
            // can strand the loading state after an iOS lifecycle interruption.
            if (xhr.status === 0) {
                rejectOnce(new TypeError(t('auth:page.error.xhrAborted')));
                return;
            }
            settled = true;
            cleanup();
            try {
                request.requestId = xhr.getResponseHeader('X-Request-ID') || request.requestId;
                resolve({
                    response: { ok: xhr.status >= 200 && xhr.status < 300, status: xhr.status },
                    data: parseResponseText(xhr.responseText)
                });
            } catch (error) {
                reject(error);
            }
        };
        const rejectOnce = (error) => {
            if (settled) return;
            settled = true;
            cleanup();
            reject(error);
        };

        xhr.open(options.method || 'GET', url, true);
        xhr.timeout = timeoutMs;
        for (const [key, value] of Object.entries(options.headers || {})) {
            xhr.setRequestHeader(key, value);
        }
        xhr.onreadystatechange = resolveCompletedResponse;
        xhr.onload = resolveCompletedResponse;
        xhr.onloadend = resolveCompletedResponse;
        xhr.ontimeout = () => {
            request.timedOut = true;
            const error = new Error('Request timed out');
            error.name = 'RequestTimeoutError';
            rejectOnce(error);
        };
        xhr.onerror = () => {
            rejectOnce(new TypeError(t('auth:page.error.network')));
        };
        xhr.onabort = () => {
            const error = new Error('Request aborted');
            error.name = 'AbortError';
            rejectOnce(error);
        };

        // On iOS Chrome the networking layer can mark a request complete and
        // cancel xhr.timeout without delivering the final load event. Polling
        // readyState catches that state; the independent deadline guarantees
        // the UI can never remain in "登录中" indefinitely.
        readyStatePollId = window.setInterval(resolveCompletedResponse, 100);
        deadlineTimerId = window.setTimeout(() => {
            if (settled) return;
            request.timedOut = true;
            try { xhr.abort(); } catch (error) { }
            const timeoutError = new Error('Request timed out');
            timeoutError.name = 'RequestTimeoutError';
            rejectOnce(timeoutError);
        }, timeoutMs);
        xhr.send(options.body || null);
    });
}

export async function fetchResponseWithTimeout(url, options, request, timeoutMs = REQUEST_TIMEOUT_MS) {
    // Chrome on iOS uses WebKit but has its own networking/storage integration.
    // Its fetch() can occasionally leave a completed login response pending;
    // XMLHttpRequest has a native whole-response timeout and is more reliable here.
    if (isIOSChrome() && typeof XMLHttpRequest !== 'undefined') {
        return xhrResponseWithTimeout(url, options, request, timeoutMs);
    }

    let timerId;
    const timeoutPromise = new Promise((resolve, reject) => {
        timerId = window.setTimeout(() => {
            request.timedOut = true;
            if (request.controller) request.controller.abort();
            const error = new Error("Request timed out");
            error.name = "RequestTimeoutError";
            reject(error);
        }, timeoutMs);
    });

    const requestOptions = request.controller
        ? { ...options, signal: request.controller.signal }
        : options;

    try {
        return await Promise.race([
            (async () => {
                const response = await fetch(url, requestOptions);
                request.requestId = response.headers.get('X-Request-ID') || request.requestId;
                const data = await parseResponseBody(response);
                return { response, data };
            })(),
            timeoutPromise
        ]);
    } finally {
        window.clearTimeout(timerId);
    }
}
