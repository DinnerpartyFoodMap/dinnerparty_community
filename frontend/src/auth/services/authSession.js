// 登录、注册、找回密码的请求与 QQ 验证状态，不含界面。网页表单、移动端分步注册（useAuthForm.js）和 iOS 原生页
// （useNativeAuth.js）共用；一个登录面板从打开到关闭用同一个 session。
//
// 方法都返回 { ok: true, ... } 或 { ok: false, message, fields }：fields 是出错的字段
// （username / password / confirmPassword / qq / code / phone / phoneCode），cancelled 表示被取消或已有请求在进行，界面不用提示。
// 同一时间只有一个请求；取消之后才到的响应一律丢弃。
import { t } from '../../i18n/index.js';
import { onAppStateChange } from '../../platform/lifecycle.js';
import { isNetworkError } from '../../platform/networkErrors.js';
import { normalizeCountryCode, normalizePhoneNumber } from '../../components/forms/phoneRegions.js';
import { USERNAME_MAX_LENGTH, normalizeName } from '../nameRules.js';
import { usernameProblemMessage } from '../usernameMessages.js';
import { ACTIVE_STATUSES, FINISHED_STATUSES, GROUP_CHALLENGE_POLL_MS, cancelGroupChallenge, createGroupChallenge, pollGroupChallenge } from '../qqGroupChallenge.js';
import { reportAuthStage } from './authDiagnostics.js';
import { clearRegisterDraft, loadRegisterDraft, saveRegisterDraft } from './registerDraft.js';
import { REQUEST_TIMEOUT_MS, appendRequestId, clientFields, createRequestState, fetchResponseWithTimeout, formBody, getFriendlyErrorMessage, isIOSChrome, withRequestId } from './authTransport.js';

export const PURPOSE = Object.freeze({ register: 'register', reset: 'reset_password' });
export const PASSWORD_MIN_LENGTH = 6;
export const PASSWORD_MAX_LENGTH = 128;
export const QQ_MAX_LENGTH = 15;
export const CODE_LENGTH = 6;
const QQ_PATTERN = /^[1-9]\d{4,14}$/;
const CODE_PATTERN = /^\d{6}$/;
const FIELDS = new Set(['username', 'password', 'qq', 'code', 'phone', 'phoneCode']);
// 机器人要先确认群成员再私聊，比普通请求慢
const SEND_CODE_TIMEOUT_MS = 25000;
// 阿里云下发短信通常几秒内返回；超时后短信仍可能到达，后端会保留这条验证码
const SEND_SMS_TIMEOUT_MS = 20000;
const SLOW_AFTER_MS = 4000;
const DEFAULT_RESEND_SECONDS = 60;
// 超过这个等待时间（小时级限流）只提示，不在按钮上倒计时
const MAX_COUNTDOWN_SECONDS = 120;

// 这两种原因有前端文案，其余用接口返回的中文
const REJECTED_MESSAGES = Object.freeze({
    username_exists: () => t('auth:page.error.usernameTaken'),
    phone_already_bound: () => t('auth:page.error.phoneTaken')
});

const fail = (message, ...fields) => ({ ok: false, message, fields });
const CANCELLED = Object.freeze({ ok: false, cancelled: true, message: '', fields: [] });

/** 验证码输入：只留数字。可以直接粘贴整条消息，验证码是其中最先出现的数字 */
export const codeDigits = (value) => String(value).replace(/\D/g, '').slice(0, CODE_LENGTH);

function passwordProblem(password, confirmPassword) {
    if (password.length < PASSWORD_MIN_LENGTH) return fail(t('auth:page.passwordTooShort', { min: PASSWORD_MIN_LENGTH }), 'password');
    if (password.length > PASSWORD_MAX_LENGTH) return fail(t('auth:page.passwordTooLong', { MAX_PASSWORD_LENGTH: PASSWORD_MAX_LENGTH }), 'password');
    if (password !== confirmPassword) return fail(t('auth:page.register.passwordMismatch'), 'confirmPassword');
    return null;
}

/**
 * onChange({ pending, slow, challenge, groupUnavailable })：
 *   pending 是进行中的动作（login / username / qq / phoneCode / phoneVerify / submit）或 null；slow 表示已经等了 4 秒；
 *   challenge 是当前的群内验证 { qq, purpose, command, groupLabel, status } 或 null；
 *   groupUnavailable 为真时群内验证用不了，改由机器人私信验证码，只有这时界面才需要验证码输入框。
 */
export function createAuthSession({ backendUrl, onChange = () => {} }) {
    let disposed = false;
    let active = null;
    let slow = false;
    let slowTimer = null;
    let challenge = null; // { id, pollToken, qq, purpose, command, groupLabel, status }
    let groupUnavailable = false;
    let qqCode = ''; // 群内验证通过后接口交回的 QQ 验证码，只随请求提交，不显示也不保存
    let draftName = ''; // 分步注册时的住民名；有值才保存草稿
    let expiresAt = 0; // 当前群内验证的到期时间，随草稿保存
    let pollTimer = null;
    let pollSent = 0;
    let pollApplied = 0;

    const emit = () => {
        if (disposed) return;
        onChange({
            pending: active ? active.action : null,
            slow,
            challenge: challenge && {
                qq: challenge.qq, purpose: challenge.purpose, command: challenge.command, groupLabel: challenge.groupLabel, status: challenge.status
            },
            groupUnavailable
        });
    };

    // ---- 请求 ----

    function finish(request) {
        if (active !== request) return;
        active = null;
        slow = false;
        clearTimeout(slowTimer);
        emit();
    }

    function cancel() {
        const request = active;
        if (!request) return;
        request.cancelled = true;
        request.xhr?.abort();
        request.controller?.abort();
        finish(request);
    }

    async function run(action, task) {
        if (active || disposed) return CANCELLED;
        const request = Object.assign(createRequestState(), { action });
        active = request;
        slowTimer = setTimeout(() => { slow = true; emit(); }, SLOW_AFTER_MS);
        emit();
        try {
            const result = await task(request);
            return request.cancelled ? CANCELLED : result;
        } catch (error) {
            if (request.cancelled) return CANCELLED;
            const timedOut = request.timedOut || error?.name === 'RequestTimeoutError';
            if (action === 'login') reportAuthStage(backendUrl, request.requestId, timedOut ? 'request_timed_out' : 'request_failed', timedOut ? '' : error?.name);
            return fail(appendRequestId(timedOut
                ? t('auth:page.error.timeout')
                // 连不上服务器的失败已经是完整的本地化句子（platform/networkErrors.js），不再加“网络错误：”前缀
                : isNetworkError(error) ? error.message
                    : t('auth:page.error.networkWithMessage', { message: error?.message || t('auth:page.error.retryLater') }), request.requestId));
        } finally {
            finish(request);
        }
    }

    async function post(request, path, fields, timeoutMs = REQUEST_TIMEOUT_MS) {
        const { response, data } = await fetchResponseWithTimeout(withRequestId(`${backendUrl}${path}`, request.requestId), {
            method: 'POST',
            headers: { 'Content-Type': 'application/x-www-form-urlencoded;charset=UTF-8' },
            body: formBody(fields)
        }, request, timeoutMs);
        return { ok: response.ok, status: response.status, data, requestId: request.requestId };
    }

    function rejected({ status, data, requestId }, action, ...fallbackFields) {
        const message = REJECTED_MESSAGES[data.code]?.() || getFriendlyErrorMessage(status, data.error, action);
        const fields = FIELDS.has(data.field) ? [data.field] : fallbackFields;
        // QQ 验证码被拒：这次群内验证已经用不了，回到「还没验证」
        if (fields.includes('code') && challenge) dropChallenge();
        const retryAfter = Number(data.retry_after);
        return {
            ok: false, status, fields,
            // 请求编号只给服务器出错时排查用；重名、号码已绑定这类自己能改的不带
            message: status >= 500 ? appendRequestId(message, data.requestId || requestId) : message,
            retryAfter: status === 429 && retryAfter > 0 && retryAfter <= MAX_COUNTDOWN_SECONDS ? retryAfter : 0
        };
    }

    const sendReceipt = (data) => ({
        resendAfter: Number(data.resend_after) || DEFAULT_RESEND_SECONDS,
        minutes: Math.max(1, Math.round((Number(data.expires_in) || 300) / 60))
    });

    // ---- 群内验证 ----

    function setChallenge(next, expiresIn) {
        challenge = next;
        const waiting = !!next && ACTIVE_STATUSES.has(next.status);
        if (waiting && !pollTimer) pollTimer = setInterval(() => { if (pollSent === pollApplied) poll().catch(() => {}); }, GROUP_CHALLENGE_POLL_MS);
        if (!waiting) { clearInterval(pollTimer); pollTimer = null; }
        if (!next || next.status !== 'verified') qqCode = '';
        if (expiresIn > 0) expiresAt = Date.now() + expiresIn * 1000;
        saveDraft();
        emit();
    }

    function saveDraft() {
        if (!draftName) return;
        if (challenge && !FINISHED_STATUSES.has(challenge.status)) saveRegisterDraft({ username: draftName, challenge, expiresAt });
        else clearRegisterDraft();
    }

    /** 查一次状态。几次查询可能同时在路上（定时、回到前台、提交前），晚发的先到时丢掉早发的 */
    async function poll() {
        const { id } = challenge;
        const order = ++pollSent;
        try {
            const result = await pollGroupChallenge(backendUrl, challenge);
            if (disposed || challenge?.id !== id || order < pollApplied) return;
            const status = result.ok ? String(result.data.status || '') : result.status === 404 ? 'expired' : '';
            if (!status) return;
            setChallenge({ ...challenge, status }, Number(result.data.expiresIn));
            if (status === 'verified' && result.data.verificationCode) qqCode = String(result.data.verificationCode);
        } finally {
            pollApplied = Math.max(pollApplied, order);
        }
    }

    /** 作废当前的群内验证（改了 QQ 号、切换登录 / 找回、关闭面板） */
    function dropChallenge() {
        if (!challenge) return;
        cancelGroupChallenge(backendUrl, challenge);
        setChallenge(null);
    }

    /** 提交前拿当前有效的 QQ 验证码：群内验证过的重新取一次（每个码 5 分钟有效，填表可能更久），私信的用手填的 */
    async function qqProof(qq, typedCode) {
        if (challenge?.qq === qq && challenge.status === 'verified') {
            try {
                await poll();
            } catch (error) {
                if (!qqCode) throw error;
            }
            if (challenge?.status === 'verified' && qqCode) return { code: qqCode };
            return { failure: fail(t('auth:qq.status.expired'), 'qq') };
        }
        if (!groupUnavailable) return { failure: fail(t('auth:qq.required'), 'qq') };
        const code = String(typedCode || '').trim();
        return CODE_PATTERN.test(code) ? { code } : { failure: fail(t('auth:page.code.invalidCode'), 'code') };
    }

    const unsubscribe = onAppStateChange(({ active: foreground }) => {
        if (foreground && challenge && ACTIVE_STATUSES.has(challenge.status)) poll().catch(() => {});
    });

    // ---- 界面调用的动作 ----

    return {
        cancel,
        dropChallenge,

        /** 关闭登录面板：取消请求，作废群内验证，删掉草稿 */
        dispose() {
            if (disposed) return;
            disposed = true;
            unsubscribe();
            cancel();
            clearInterval(pollTimer);
            clearRegisterDraft();
            cancelGroupChallenge(backendUrl, challenge);
        },

        /** 有没走完的注册时接上，返回 { username, qq }，没有时返回 null */
        restoreDraft() {
            const draft = loadRegisterDraft();
            if (!draft) return null;
            draftName = draft.username;
            expiresAt = draft.expiresAt;
            setChallenge(draft.challenge);
            poll().catch(() => {});
            return { username: draft.username, qq: draft.challenge.qq };
        },

        async login({ username, password }) {
            const name = username.trim();
            if (!name || !password) return fail(t('auth:page.login.missingFields'), ...(name ? [] : ['username']), ...(password ? [] : ['password']));
            if (name.length > USERNAME_MAX_LENGTH) return fail(t('auth:page.usernameTooLong', { MAX_USERNAME_LENGTH: USERNAME_MAX_LENGTH }), 'username');
            if (password.length > PASSWORD_MAX_LENGTH) return fail(t('auth:page.passwordTooLong', { MAX_PASSWORD_LENGTH: PASSWORD_MAX_LENGTH }), 'password');
            return run('login', async (request) => {
                reportAuthStage(backendUrl, request.requestId, 'submitted', isIOSChrome() ? 'crios' : 'other');
                const result = await post(request, '/users/login', { username: name, password, ...clientFields() });
                reportAuthStage(backendUrl, request.requestId, 'response_received', String(result.status));
                if (!result.ok) return rejected(result, t('auth:page.login.action'), ...(result.status === 401 ? ['username', 'password'] : []));
                if (!result.data.user || !result.data.token) return fail(t('auth:page.login.noUserInfo'));
                reportAuthStage(backendUrl, request.requestId, 'success_payload_valid');
                return { ok: true, user: result.data.user, token: result.data.token, requestId: request.requestId };
            });
        },

        /** 分步注册的住民名：格式、查重、内容检查。返回的 username 是要保存的规范化结果 */
        async checkUsername({ username }) {
            const checked = normalizeName(username, { maxLength: USERNAME_MAX_LENGTH });
            if (!checked.ok) return fail(usernameProblemMessage(checked), 'username');
            return run('username', async (request) => {
                const result = await post(request, '/users/username-check', { username: checked.value });
                if (!result.ok) return rejected(result, t('auth:page.register.checkAction'), 'username');
                const saved = String(result.data.username || checked.value);
                // 验证完 QQ 又回来改名字：草稿跟着改
                if (draftName && !request.cancelled) { draftName = saved; saveDraft(); }
                return { ok: true, username: saved };
            });
        },

        /**
         * 开始验证 QQ：拿一条要在群里发的指令；群内验证用不了时让机器人私信验证码。
         * 返回 { ok, sent }：sent（{ resendAfter, minutes }）只在发了私信时有。username 只由分步注册传，用来保存草稿
         */
        async startQQ({ qq, purpose, username = '' }) {
            const number = qq.trim();
            if (!QQ_PATTERN.test(number)) return fail(t('auth:page.code.invalidQq'), 'qq');
            return run('qq', async (request) => {
                if (groupUnavailable) {
                    const result = await post(request, '/users/verification-code', { qq: number, purpose }, SEND_CODE_TIMEOUT_MS);
                    return result.ok ? { ok: true, sent: sendReceipt(result.data) } : rejected(result, t('auth:page.code.action'), 'qq');
                }
                dropChallenge();
                draftName = username;
                const deadline = setTimeout(() => { request.timedOut = true; request.controller?.abort(); }, REQUEST_TIMEOUT_MS);
                let result;
                try {
                    result = await createGroupChallenge(backendUrl, { qq: number, purpose }, { signal: request.controller?.signal });
                } finally {
                    clearTimeout(deadline);
                }
                if (request.cancelled) return CANCELLED;
                const { data } = result;
                if (result.ok && data.challengeId && data.pollToken) {
                    setChallenge({
                        id: data.challengeId, pollToken: data.pollToken, qq: number, purpose,
                        command: String(data.command || ''), groupLabel: String(data.groupLabel || ''), status: 'waiting'
                    }, Number(data.expiresIn));
                    return { ok: true };
                }
                if (result.status === 503 && data.code === 'group_verify_unavailable') {
                    groupUnavailable = true;
                    emit();
                    return fail(t('auth:qq.unavailable'));
                }
                return rejected(result, t('auth:qq.action'), 'qq');
            });
        },

        /** 注册用的短信验证码。返回 { ok, phone（规范形式）, masked, minutes, resendAfter } */
        async sendPhoneCode({ qq, code, countryCode, phone }) {
            const normalized = normalizePhoneNumber(phone, countryCode);
            if (!normalized) return fail(t('auth:page.phone.invalidPhone'), 'phone');
            return run('phoneCode', async (request) => {
                const proof = await qqProof(qq.trim(), code);
                if (proof.failure) return proof.failure;
                const result = await post(request, '/users/phone-code', {
                    qq: qq.trim(), verificationCode: proof.code, countryCode: normalizeCountryCode(countryCode), phone
                }, SEND_SMS_TIMEOUT_MS);
                return result.ok
                    ? { ok: true, phone: normalized, masked: result.data.phone || normalized, ...sendReceipt(result.data) }
                    : rejected(result, t('auth:page.phone.action'), 'phone');
            });
        },

        /** 分步注册：核对短信验证码，不消耗 */
        async verifyPhone({ qq, code, countryCode, phone, phoneCode }) {
            if (!CODE_PATTERN.test(phoneCode)) return fail(t('auth:page.phone.invalidCode'), 'phoneCode');
            return run('phoneVerify', async (request) => {
                const proof = await qqProof(qq.trim(), code);
                if (proof.failure) return proof.failure;
                const result = await post(request, '/users/phone-code/verify', {
                    qq: qq.trim(), verificationCode: proof.code, countryCode: normalizeCountryCode(countryCode), phone, phoneCode
                });
                return result.ok ? { ok: true } : rejected(result, t('auth:page.phone.verifyAction'), 'phoneCode');
            });
        },

        /** 返回 { ok, user, token }；savedAs 在住民名被规范化过时（如 ⑨ 变成 9）是实际保存的名字 */
        async register({ username, password, confirmPassword, qq, code, countryCode, phone, phoneCode }) {
            const name = normalizeName(username, { maxLength: USERNAME_MAX_LENGTH });
            if (!name.ok) return fail(usernameProblemMessage(name), 'username');
            const problem = passwordProblem(password, confirmPassword);
            if (problem) return problem;
            if (!normalizePhoneNumber(phone, countryCode)) return fail(t('auth:page.phone.invalidPhone'), 'phone');
            if (!CODE_PATTERN.test(phoneCode)) return fail(t('auth:page.phone.invalidCode'), 'phoneCode');
            return run('submit', async (request) => {
                const proof = await qqProof(qq.trim(), code);
                if (proof.failure) return proof.failure;
                const result = await post(request, '/users/register', {
                    username: name.value, password, qq: qq.trim(), verificationCode: proof.code,
                    countryCode: normalizeCountryCode(countryCode), phone, phoneCode, ...clientFields()
                });
                if (!result.ok) return rejected(result, t('auth:page.register.action'));
                setChallenge(null);
                const saved = result.data.user?.username || name.value;
                return { ok: true, user: result.data.user, token: result.data.token, savedAs: saved !== username.trim() ? saved : '' };
            });
        },

        async resetPassword({ qq, code, password, confirmPassword }) {
            if (!QQ_PATTERN.test(qq.trim())) return fail(t('auth:page.code.invalidQq'), 'qq');
            const problem = passwordProblem(password, confirmPassword);
            if (problem) return problem;
            return run('submit', async (request) => {
                const proof = await qqProof(qq.trim(), code);
                if (proof.failure) return proof.failure;
                const result = await post(request, '/users/password-reset', { qq: qq.trim(), verificationCode: proof.code, newPassword: password, ...clientFields() });
                if (!result.ok) return rejected(result, t('auth:page.reset.action'));
                setChallenge(null);
                return { ok: true, user: result.data.user, token: result.data.token };
            });
        }
    };
}
