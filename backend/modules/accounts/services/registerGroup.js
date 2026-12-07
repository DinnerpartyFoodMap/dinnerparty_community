// 注册页上的饭联群（GET /users/register-group），全部来自 .env，换群改配置重启即可，不用重新构建网页或发 App。
const { normalizeQqGroup, normalizeQqGroupLink } = require('../../community/services/qqGroup');

function imageUrl(value) {
    const text = String(value || '').trim();
    return text.length <= 500 && URL.canParse(text) && new URL(text).protocol === 'https:' ? text : null;
}

/**
 * 群名、群号、加群链接三项齐全且有效才返回 { name, number, join_url, qr_light, qr_dark }，否则返回 null（页面显示内置的群）。
 * 二维码是图片地址，深浅两张只填一张时共用；都没填时为 null，页面不显示二维码。
 */
function registerGroup(env = process.env) {
    const name = String(env.QQ_GROUP_NAME || '').trim().slice(0, 60);
    const number = normalizeQqGroup(env.QQ_GROUP_NUMBER).value;
    const joinUrl = normalizeQqGroupLink(env.QQ_GROUP_JOIN_URL).value;
    if (!name || !number || !joinUrl) return null;
    const light = imageUrl(env.QQ_GROUP_QR_LIGHT_URL);
    const dark = imageUrl(env.QQ_GROUP_QR_DARK_URL);
    return { name, number, join_url: joinUrl, qr_light: light || dark, qr_dark: dark || light };
}

module.exports = { registerGroup };
