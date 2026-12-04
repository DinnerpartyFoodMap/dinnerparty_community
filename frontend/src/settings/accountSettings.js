// 住民设置的账号请求（住民名、通行密码、头像、主题 / 地图偏好）。网页设置页与 iOS 原生设置页共用：
// 原生只把用户输入交过来，通行凭证与请求始终留在网页层。
// 所有函数返回 { ok, message, ... }，由调用方决定如何提示；网络异常照常抛出。
import { t } from '../i18n/index.js';
import { resolveAvatarUrl } from '../auth/avatarUrl.js';
import { storedMapSettings } from './mapSettings.js';
import { normalizeCountryCode, normalizePhoneNumber } from '../components/forms/phoneRegions.js';
import { USERNAME_MAX_LENGTH, normalizeName } from '../auth/nameRules.js';
import { usernameProblemMessage } from '../auth/usernameMessages.js';

async function readResponse(res) {
    const text = await res.text();
    let data = null;
    try { data = text ? JSON.parse(text) : null; } catch (e) { data = null; }
    return { text, data };
}

// 后端错误优先；返回 HTML（开发服务器的 index.html 等）时只给状态码，不显示整页内容
function errorMessage(res, text, data, fallback) {
    if (data && data.error) return typeof data.error === 'string' ? data.error : JSON.stringify(data.error);
    if (!text) return fallback;
    return text.trim().startsWith('<') ? t('settings:common.error.serverHttp', { status: res.status }) : text;
}

/**
 * 修改住民名。成功时返回新的 user 与 token（住民名写在通行凭证里）。
 * currentUsername：现在的住民名。原样提交时不发请求（老住民不合现在规则的名字也不会被挡住）；
 * 新名字先按 auth/nameRules.js 本地检查，提交规范化后的结果，后端还会查重和检查内容。
 */
export async function saveUsername({ backendUrl, token, username, currentUsername }) {
    const typed = String(username || '').trim();
    if (!typed) return { ok: false, message: t('settings:editUsername.empty') };
    if (currentUsername != null && typed === currentUsername) return { ok: true, message: t('settings:editUsername.updated') };
    const checked = normalizeName(typed, { maxLength: USERNAME_MAX_LENGTH });
    if (!checked.ok) return { ok: false, message: usernameProblemMessage(checked) };
    const newName = checked.value;
    if (currentUsername != null && newName === currentUsername) return { ok: true, message: t('settings:editUsername.updated') };
    if (!backendUrl || !token) return { ok: false, message: t('settings:editUsername.missingSession') };
    const res = await fetch(`${backendUrl}/users/me`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
        body: JSON.stringify({ username: newName })
    });
    const { text, data } = await readResponse(res);
    if (!res.ok) return { ok: false, message: errorMessage(res, text, data, t('settings:editUsername.failed')) };
    const saved = data && data.user && data.user.username;
    // 存下来的和输入的不一样（如 ⑨ 变成 9、全角转半角）时说清楚，下次按它登录
    const message = saved && saved !== typed ? t('settings:editUsername.savedAs', { name: saved }) : t('settings:editUsername.updated');
    return { ok: true, message, user: data && data.user, token: data && data.token };
}

/** 修改通行密码（当前密码必填，新密码至少 6 位且两次一致）。 */
export async function savePassword({ backendUrl, token, currentPassword, newPassword, confirmPassword }) {
    if (!backendUrl || !token) return { ok: false, message: t('settings:editPassword.missingSession') };
    if (!String(currentPassword || '').trim()) return { ok: false, message: t('settings:editPassword.currentRequired') };
    if (!newPassword || newPassword.length < 6) return { ok: false, message: t('settings:editPassword.tooShort') };
    if (newPassword !== confirmPassword) return { ok: false, message: t('settings:editPassword.mismatch') };
    const res = await fetch(`${backendUrl}/users/me/password`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
        body: JSON.stringify({ currentPassword, newPassword })
    });
    const { text, data } = await readResponse(res);
    if (!res.ok) return { ok: false, message: errorMessage(res, text, data, t('settings:editPassword.failed')) };
    return {
        ok: true,
        message: data && data.other_sessions_revoked ? t('settings:editPassword.successOtherDevices') : t('settings:editPassword.success'),
        user: data && data.user,
        token: data && data.token
    };
}

/** 读取当前绑定的手机号（打码）。返回 { ok, phoneMasked }，未绑定时 phoneMasked 为 null。 */
export async function loadPhoneBinding({ backendUrl, token }) {
    if (!backendUrl || !token) return { ok: false, message: t('settings:editPhone.missingSession') };
    const res = await fetch(`${backendUrl}/users/me`, { headers: { Authorization: `Bearer ${token}` } });
    const { text, data } = await readResponse(res);
    if (!res.ok) return { ok: false, message: errorMessage(res, text, data, t('settings:editPhone.loadFailed')) };
    return { ok: true, phoneMasked: (data && data.user && data.user.phone_masked) || null };
}

/**
 * 换绑手机号第一步：向新号码发短信验证码（不验证旧号码）。countryCode 是不带 + 的区号（默认 86）。
 * 返回 { ok, message, retryAfter, phone（规范形式 "+区号 号码"）, phoneMasked, resendAfter, expiresIn }。
 */
export async function requestPhoneCode({ backendUrl, token, phone, countryCode }) {
    if (!backendUrl || !token) return { ok: false, message: t('settings:editPhone.missingSession') };
    const normalized = normalizePhoneNumber(phone, countryCode);
    if (!normalized) return { ok: false, message: t('settings:editPhone.invalidPhone') };
    const res = await fetch(`${backendUrl}/users/me/phone/code`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
        body: JSON.stringify({ countryCode: normalizeCountryCode(countryCode), phone })
    });
    const { text, data } = await readResponse(res);
    if (!res.ok) {
        return { ok: false, message: errorMessage(res, text, data, t('settings:editPhone.sendFailed')), retryAfter: Number(data && data.retry_after) || 0 };
    }
    return {
        ok: true,
        phone: normalized,
        phoneMasked: (data && data.phone) || normalized,
        resendAfter: Number(data && data.resend_after) || 60,
        expiresIn: Number(data && data.expires_in) || 300
    };
}

/** 换绑手机号第二步：凭短信验证码绑定新号码。成功时返回打码后的新号码。 */
export async function savePhone({ backendUrl, token, phone, countryCode, code }) {
    if (!backendUrl || !token) return { ok: false, message: t('settings:editPhone.missingSession') };
    const normalized = normalizePhoneNumber(phone, countryCode);
    if (!normalized) return { ok: false, message: t('settings:editPhone.invalidPhone') };
    const trimmed = String(code || '').trim();
    if (!/^\d{6}$/.test(trimmed)) return { ok: false, message: t('settings:editPhone.invalidCode') };
    const res = await fetch(`${backendUrl}/users/me/phone`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
        body: JSON.stringify({ countryCode: normalizeCountryCode(countryCode), phone, code: trimmed })
    });
    const { text, data } = await readResponse(res);
    if (!res.ok) return { ok: false, message: errorMessage(res, text, data, t('settings:editPhone.failed')) };
    return { ok: true, message: t('settings:editPhone.updated'), phoneMasked: data && data.phone_masked };
}

/** QQ 机器人绑定状态：{ ok, bound, pendingCode }（不下发 openid）。 */
export async function loadQQBinding({ backendUrl, token }) {
    if (!backendUrl || !token) return { ok: false, message: t('settings:editPhone.missingSession') };
    const res = await fetch(`${backendUrl}/users/me/qq-binding`, { headers: { Authorization: `Bearer ${token}` }, cache: 'no-store' });
    const { text, data } = await readResponse(res);
    if (!res.ok) return { ok: false, message: errorMessage(res, text, data, t('settings:qqBot.loadFailed')) };
    return { ok: true, bound: !!(data && data.bound), pendingCode: !!(data && data.pendingCode) };
}

/** 网站绑定码：已登录住民在群里 @机器人 发 `!绑定 码` 即可免核对绑定。返回 { ok, code, command, expiresIn, groupLabel }。 */
export async function requestQQBindCode({ backendUrl, token }) {
    if (!backendUrl || !token) return { ok: false, message: t('settings:editPhone.missingSession') };
    const res = await fetch(`${backendUrl}/users/me/qq-bind-code`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
        body: '{}'
    });
    const { text, data } = await readResponse(res);
    if (!res.ok) return { ok: false, message: errorMessage(res, text, data, t('settings:qqBot.codeFailed')) };
    return {
        ok: true,
        code: String((data && data.code) || ''),
        command: String((data && data.command) || ''),
        expiresIn: Number(data && data.expiresIn) || 600,
        groupLabel: String((data && data.groupLabel) || '')
    };
}

/** 上传已裁剪好的头像图片（后端统一转成 200×200 WebP）。 */
export async function uploadAvatar({ backendUrl, token, blob }) {
    const formData = new FormData();
    formData.append('avatar', blob, 'avatar.jpg');
    const res = await fetch(`${backendUrl}/users/me/avatar`, {
        method: 'PUT',
        headers: { Authorization: `Bearer ${token}` },
        body: formData
    });
    const { data } = await readResponse(res);
    if (!res.ok) return { ok: false, message: data && data.error ? data.error : t('settings:editAvatar.uploadFailedStatus', { status: res.status }) };
    if (!data || !data.success || !data.user) return { ok: false, message: t('settings:editAvatar.badData') };
    const user = data.user;
    // 旧版服务端仍会缓存固定头像地址，上传成功后只生成一次新的地址。
    if (user.id != null && user.has_avatar && user.avatar_url === undefined) {
        user.avatar_url = `${resolveAvatarUrl(user, '')}?t=${Date.now()}`;
    }
    return { ok: true, message: t('settings:editAvatar.updated'), user };
}

/**
 * 合并保存 map_settings 的部分字段（暗黑模式、主题色、地图样式……）。
 * 先写本机副本（刷新后仍能恢复），已登录时再同步到账号；访客只存本机（local: true）。
 * @returns {Promise<{ ok: boolean, message: string, user?: object, settings: object, local?: boolean }>}
 */
export async function patchMapSettings({ user, backendUrl, token, patch, failedMessage = t('settings:customThemes.saveFailed') }) {
    const settings = { ...(storedMapSettings(user) || {}), ...patch };
    try { window.localStorage.setItem('map_settings', JSON.stringify(settings)); } catch (e) { /* 隐私模式等无法写入时忽略 */ }
    if (!backendUrl || !token) return { ok: true, local: true, settings, message: t('settings:customThemes.savedLocally') };
    const res = await fetch(`${backendUrl}/users/me/settings`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
        body: JSON.stringify({ map_settings: settings })
    });
    const { text, data } = await readResponse(res);
    if (!res.ok) return { ok: false, settings, message: errorMessage(res, text, data, failedMessage) };
    return { ok: true, settings, user: (data && data.user) || undefined, message: t('settings:customThemes.saved') };
}
