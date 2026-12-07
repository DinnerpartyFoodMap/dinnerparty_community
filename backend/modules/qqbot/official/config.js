const { QQ_PATTERN, parseIdList, normalizePublicWebUrl } = require('../runtime/config');

let override = null;

function load(env = process.env) {
    const groups = new Map();
    for (const item of String(env.QQ_OFFICIAL_GROUP_MAP || '').split(/[,，\s]+/)) {
        const [groupId, openid, ...rest] = item.split(':');
        if (!rest.length && QQ_PATTERN.test(groupId) && /^[a-z\d_-]{1,128}$/i.test(openid || '') &&
            !groups.has(groupId) && ![...groups.values()].includes(openid)) groups.set(groupId, openid);
    }
    const mapped = (value) => parseIdList(value).filter((id) => groups.has(id));
    const napcatMatch = String(env.QQ_OFFICIAL_NAPCAT_MATCH || '').trim();
    return {
        enabled: /^(1|true|yes|on)$/i.test(String(env.QQ_OFFICIAL_ENABLED || '').trim()),
        appId: String(env.QQ_OFFICIAL_APP_ID || '').trim(),
        appSecret: String(env.QQ_OFFICIAL_APP_SECRET || '').trim(),
        publicApiUrl: normalizePublicWebUrl(env.QQ_BOT_PUBLIC_API_URL).url,
        groups,
        commandGroupIds: mapped(env.QQ_OFFICIAL_COMMAND_GROUP_IDS),
        // /验证 and /找回密码 are answered in the whitelist source groups, so passing the
        // group check stands in for the whitelist at registration.
        verifyGroupIds: mapped(env.QQ_BOT_SYNC_GROUP_IDS),
        legacyVerifyGroupIds: !!String(env.QQ_OFFICIAL_VERIFY_GROUP_IDS || '').trim(),
        napcatMatch: ['observe', 'on'].includes(napcatMatch) ? napcatMatch : 'off',
        groupLabel: String(env.QQ_OFFICIAL_VERIFY_GROUP_LABEL || '').trim() || String(env.QQ_GROUP_NAME || '').trim() || '饭联验证群'
    };
}

function get() {
    return override || load();
}

function pushTransport() {
    return String(process.env.QQ_BOT_PUSH_TRANSPORT || '').trim().toLowerCase() === 'official' ? 'official' : 'napcat';
}

function pushesEnabled(napcatConfig) {
    return pushTransport() === 'official' ? get().enabled : napcatConfig.enabled;
}

function setForTesting(config) {
    override = config;
}

module.exports = { get, load, pushTransport, pushesEnabled, setForTesting };
