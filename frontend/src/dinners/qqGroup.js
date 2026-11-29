// 聚餐的 QQ 群号与加群链接：与后端 backend/modules/community/services/qqGroup.js 同一规则，
// 两边的测试读同一份样例清单（backend/modules/community/qqGroupLinkCases.json）。
// 后端为准；这里只用来在提交前提示。错误返回 i18n 键（dinner:qq.*）。

export const QQ_GROUP_TOOL_URL = 'https://qun.qq.com/#/handy-tool/join-group';
const LINK_HOSTS = ['qm.qq.com', 'qun.qq.com'];

export function normalizeQqGroup(input) {
    if (input == null) return { value: null };
    if (typeof input !== 'string') return { error: 'invalidGroup' };
    const value = input.trim();
    if (!value) return { value: null };
    return /^[1-9][0-9]{4,11}$/.test(value) ? { value } : { error: 'invalidGroup' };
}

/**
 * 可以粘贴裸链接、QQ 群官网「一键加群」生成的 HTML 代码，或 QQ 里分享出来的一段文字：取出第一个链接再校验。
 * 返回取出的原始链接（不重新序列化：authKey 里的 + / = 要原样保留）。
 */
export function normalizeQqGroupLink(input) {
    if (input == null) return { value: null };
    if (typeof input !== 'string' || input.length > 2000) return { error: 'invalidLink' };
    if (!input.trim()) return { value: null };
    const href = /(?:^|[\s<])href\s*=\s*(?:"([^"]*)"|'([^']*)')/i.exec(input);
    const extracted = href ? (href[1] ?? href[2]) : /https:\/\/[^\s"'<]+/i.exec(input)?.[0];
    const value = extracted?.replace(/&amp;/g, '&');
    if (!value || value.length > 500 || value.includes('#')) return { error: 'invalidLink' };
    let url;
    try { url = new URL(value); } catch { return { error: 'invalidLink' }; }
    if (url.protocol !== 'https:' || !LINK_HOSTS.includes(url.hostname) || url.username || url.password || url.port) {
        return { error: 'invalidLink' };
    }
    const isQr = url.pathname === '/cgi-bin/qm/qr' && /^[A-Za-z0-9_-]{8,64}$/.test(url.searchParams.get('k') ?? '');
    const isShortLink = /^\/q\/[A-Za-z0-9]{4,32}$/.test(url.pathname);
    if (!isQr && !isShortLink && url.pathname !== '/universal-share/share') return { error: 'invalidLink' };
    return { value };
}

/** 创建 / 安排表单里的两栏一起校验：返回 { group, link } 或 { error }（i18n 键） */
export function validateQqGroupFields(groupInput, linkInput) {
    const group = normalizeQqGroup(groupInput);
    if (group.error) return { error: group.error };
    const link = normalizeQqGroupLink(linkInput);
    if (link.error) return { error: link.error };
    if (link.value && !group.value) return { error: 'groupRequired' };
    return { group: group.value, link: link.value };
}
