// 注册草稿：QQ 验证要切到 QQ，切回来时 WebView 可能已被系统回收。只在群内验证有效期内（最长 30 分钟）
// 保存住民名、QQ 号和这次群内验证，重新打开直接回到「验证 QQ」。密码、手机号和验证码不保存。
// App 存 localStorage；浏览器存 sessionStorage，关掉标签页就没了。
import { isNativePlatform } from '../../platform/env.js';

const KEY = 'foodmap.registerDraft';
const CHALLENGE_FIELDS = ['id', 'pollToken', 'qq', 'command', 'groupLabel', 'status'];

function storage() {
    try {
        return isNativePlatform() ? window.localStorage : window.sessionStorage;
    } catch (e) {
        return null;
    }
}

export function saveRegisterDraft({ username, challenge, expiresAt }) {
    const saved = Object.fromEntries(CHALLENGE_FIELDS.map((key) => [key, String(challenge[key] || '')]));
    try { storage()?.setItem(KEY, JSON.stringify({ username, challenge: saved, expiresAt })); } catch (e) { /* 存不下时不影响注册 */ }
}

export function clearRegisterDraft() {
    try { storage()?.removeItem(KEY); } catch (e) { /* ignore */ }
}

/** 还能接着走的草稿 { username, challenge, expiresAt }；没有、过期或损坏时返回 null */
export function loadRegisterDraft(now = Date.now()) {
    let draft = null;
    try { draft = JSON.parse(storage()?.getItem(KEY) || 'null'); } catch (e) { /* 损坏的数据按没有处理 */ }
    if (!draft) return null;
    const { username, challenge, expiresAt } = draft;
    if (!username || !challenge?.id || !challenge.pollToken || !challenge.qq || !(expiresAt > now)) {
        clearRegisterDraft();
        return null;
    }
    return { username, challenge: { ...challenge, purpose: 'register' }, expiresAt };
}
