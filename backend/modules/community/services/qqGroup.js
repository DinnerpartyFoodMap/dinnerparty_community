const QQ_GROUP_REQUIRED = '填写加群链接时请同时填写 QQ 群号';
const INVALID_GROUP = 'QQ 群号应为 5–12 位数字';
const INVALID_LINK = '加群链接无效，请粘贴 QQ 群官网生成的链接';

function normalizeQqGroup(input) {
    if (input == null) return { value: null };
    if (typeof input !== 'string') return { error: INVALID_GROUP };
    const value = input.trim();
    if (!value) return { value: null };
    return /^[1-9][0-9]{4,11}$/.test(value) ? { value } : { error: INVALID_GROUP };
}

function normalizeQqGroupLink(input) {
    if (input == null) return { value: null };
    if (typeof input !== 'string' || input.length > 2000) return { error: INVALID_LINK };
    if (!input.trim()) return { value: null };

    const href = /(?:^|[\s<])href\s*=\s*(?:"([^"]*)"|'([^']*)')/i.exec(input);
    const extracted = href ? (href[1] ?? href[2]) : /https:\/\/[^\s"'<]+/i.exec(input)?.[0];
    const value = extracted?.replace(/&amp;/g, '&');
    if (!value || value.length > 500 || value.includes('#')) return { error: INVALID_LINK };

    let url;
    try {
        url = new URL(value);
    } catch {
        return { error: INVALID_LINK };
    }
    if (url.protocol !== 'https:' || !['qm.qq.com', 'qun.qq.com'].includes(url.hostname)
        || url.username || url.password || url.port) return { error: INVALID_LINK };

    const isQr = url.pathname === '/cgi-bin/qm/qr' && /^[A-Za-z0-9_-]{8,64}$/.test(url.searchParams.get('k') ?? '');
    const isShortLink = /^\/q\/[A-Za-z0-9]{4,32}$/.test(url.pathname);
    if (!isQr && !isShortLink && url.pathname !== '/universal-share/share') return { error: INVALID_LINK };
    return { value };
}

module.exports = { normalizeQqGroup, normalizeQqGroupLink, QQ_GROUP_REQUIRED };
