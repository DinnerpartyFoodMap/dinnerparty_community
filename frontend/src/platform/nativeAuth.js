// iOS 原生登录 / 注册 / 找回密码页（NativeAuthPlugin.swift）的网页侧会话。
//
// open(快照) → 关闭时返回 { id, action: 'cancel' }；登录成功由网页调用 close 收起。
// 事件 authEvent { id, type, requestId?, values }：原生把输入交回网页，网页发请求后按 requestId 用 respond 回传；
// dropQQ（改了 QQ 号、离开验证页）和 cancel（取消请求）没有回执。
// update：网页推送群内验证的状态、连接较慢、深浅色。密码、验证码和凭证都不在原生保存，也不从原生发请求。
let sequence = 0;

const clip = (value, limit) => (typeof value === 'string' ? value.slice(0, limit) : '');

// 每类请求只取白名单字段；上限只挡异常长的内容，格式由 authSession.js 检查
const PHONE = { qq: 32, code: 16, countryCode: 8, phone: 32 };
const REQUESTS = Object.freeze({
    login: { username: 512, password: 512 },
    checkUsername: { username: 512 },
    startQQ: { qq: 32, purpose: 16, username: 512 },
    sendPhoneCode: PHONE,
    verifyPhone: { ...PHONE, phoneCode: 16 },
    register: { ...PHONE, phoneCode: 16, username: 512, password: 512, confirmPassword: 512 },
    resetPassword: { qq: 32, code: 16, password: 512, confirmPassword: 512 }
});
export const NATIVE_AUTH_REQUESTS = Object.freeze(Object.keys(REQUESTS));

function pickValues(type, values) {
    const source = values && typeof values === 'object' ? values : {};
    return Object.fromEntries(Object.entries(REQUESTS[type]).map(([key, limit]) => [key, clip(source[key], limit)]));
}

// 回给原生的结果：用户对象和通行凭证不下发
function replyOf(result) {
    const sent = result.sent || (result.masked ? result : null);
    return {
        ok: !!result.ok,
        cancelled: !!result.cancelled,
        message: String(result.message || '').slice(0, 300),
        fields: Array.isArray(result.fields) ? result.fields : [],
        retryAfter: Number(result.retryAfter) || 0,
        ...(result.username ? { username: result.username } : {}),
        ...(result.ok && sent ? { sent: { minutes: sent.minutes, resendAfter: sent.resendAfter } } : {})
    };
}

// 每次打开都有独立 id：关闭旧页面不会收起新页面，离开以后到的结果不再处理。
export function createNativeAuthSession(plugin, snapshot, { onRequest, onDropQQ, onCancelRequest, onClose, onError, retryDelay = 100 }) {
    const id = `auth-${Date.now()}-${++sequence}`;
    let stopped = false;
    let opened = false;
    let listener = null;
    // 打开之前（还在等呈现器空出来）的状态变化并进快照，随下一次 open 送去
    let current = { ...snapshot };

    const removeListener = () => {
        const handle = listener;
        listener = null;
        try { handle?.remove?.(); } catch { /* 已移除 */ }
    };

    const handleEvent = async (event) => {
        if (stopped || !event || event.id !== id) return;
        if (event.type === 'dropQQ') { onDropQQ(); return; }
        if (event.type === 'cancel') { onCancelRequest(); return; }
        const requestId = clip(event.requestId, 64);
        if (!requestId || !Object.hasOwn(REQUESTS, event.type)) return;
        let result;
        try {
            result = await onRequest(event.type, pickValues(event.type, event.values));
        } catch (error) {
            result = { ok: false, message: error?.message || '' };
        }
        if (stopped) return;
        try { await plugin.respond({ id, requestId, ...replyOf(result) }); } catch { /* 原生页已关闭 */ }
    };

    return {
        async start() {
            try {
                listener = await plugin.addListener('authEvent', (event) => { void handleEvent(event); });
                if (stopped) { removeListener(); return; }
                let result;
                // 地点卡片、抽屉等系统面板可能还在退场，等呈现器空出来再打开
                for (let attempt = 0; !stopped; attempt += 1) {
                    try {
                        const open = plugin.open({ ...current, id });
                        opened = true;
                        result = await open;
                        break;
                    } catch (error) {
                        opened = false;
                        if (error?.code !== 'BUSY' || attempt >= 15) throw error;
                        await new Promise((resolve) => setTimeout(resolve, retryDelay));
                    }
                }
                removeListener();
                if (stopped) return;
                if (result?.id !== id || result.action !== 'cancel') throw new Error('Auth presentation ended');
                onClose();
            } catch (error) {
                removeListener();
                if (!stopped) onError(error);
            }
        },
        update(state) {
            current = { ...current, ...state };
            if (stopped || !opened) return;
            plugin.update({ id, ...state })?.catch?.(() => {});
        },
        /** animated：登录成功后带动画收起 */
        async stop({ animated = false } = {}) {
            stopped = true;
            removeListener();
            try { await plugin.close({ id, animated }); } catch { /* 已经关闭 */ }
        }
    };
}
