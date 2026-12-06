const { db } = require('../../../infrastructure/database');
const { canonicalName, nameKey } = require('../../accounts/services/nameRules');
const { avatarColumns, avatarFields } = require('../../accounts/services/userAvatar');
const { FOLLOW_LIMIT, notBlockedSql } = require('../../accounts/services/userRelations');

const SEARCH_LIMIT = 20;
const REGION_SUFFIX = /(?:特别行政区|自治区|自治州|地区|省|市|盟|区|县)$/u;

function residentCard(row) {
    return { id: row.id, username: row.username, ...avatarFields(row), city: row.city || null };
}

function listFollowing(viewerId) {
    const rows = db._raw.prepare(`SELECT u.id, u.username, ${avatarColumns('u')}, loc.city, f.created_at AS followed_at
        FROM UserFollow f
        JOIN User u ON u.id = f.followed_id
        LEFT JOIN UserLastLocation loc ON loc.user_id = u.id
        WHERE f.user_id = ? AND COALESCE(u.is_banned, 0) = 0 AND ${notBlockedSql('u.id')}
        ORDER BY f.created_at DESC, u.id ASC`).all(viewerId, viewerId);
    return { following: rows.map(row => ({ ...residentCard(row), followed_at: row.followed_at })), limit: FOLLOW_LIMIT };
}

function invalidSearch(message) {
    throw Object.assign(new Error(message), { status: 400, code: 'search_invalid' });
}

function compareText(a, b) {
    if (a < b) return -1;
    if (a > b) return 1;
    return 0;
}

function searchResidents(viewerId, { scope, q: rawQuery }) {
    if (scope !== 'name' && scope !== 'region') invalidSearch('请选择按住民名或地区搜索');
    const byName = scope === 'name';
    const q = canonicalName(rawQuery);
    const term = byName ? nameKey(q) : q.replace(REGION_SUFFIX, '').trim();
    const length = Array.from(byName ? q : term).length;
    if (byName && (length < 1 || length > 32)) invalidSearch('住民名搜索词需要 1–32 个字符');
    if (!byName && (length < 2 || length > 32)) invalidSearch('地区搜索词去掉末尾行政区划后缀后需要 2–32 个字符');

    const sql = db._raw;
    const provinceCities = byName ? null : new Set(sql.prepare(`SELECT DISTINCT city FROM PlaceRegion
        WHERE city IS NOT NULL AND INSTR(province, ?) > 0`).pluck().all(term));
    const candidates = sql.prepare(`SELECT u.id, u.username, ${avatarColumns('u')}, loc.city, loc.province,
            (f.followed_id IS NOT NULL) AS following
        FROM User u
        LEFT JOIN MapConsent mc ON mc.user_id = u.id
        LEFT JOIN UserLastLocation loc ON loc.user_id = u.id
        LEFT JOIN UserFollow f ON f.user_id = ? AND f.followed_id = u.id
        WHERE u.id <> ? AND COALESCE(u.is_banned, 0) = 0 AND COALESCE(mc.discovery, 1) = 1
            AND ${notBlockedSql('u.id')} AND (? OR NULLIF(TRIM(loc.city), '') IS NOT NULL)`)
        .iterate(viewerId, viewerId, viewerId, +byName);

    const matches = [];
    for (const row of candidates) {
        const name = nameKey(row.username);
        let rank = 0;
        if (byName) {
            if (!name.includes(term)) continue;
            if (name !== term) rank = name.startsWith(term) ? 1 : 2;
        } else if (!row.city.includes(term) && !row.province?.includes(term) && !provinceCities.has(row.city)) {
            continue;
        }
        matches.push({ row, name, rank });
    }
    matches.sort((a, b) => a.rank - b.rank || compareText(a.name, b.name) || compareText(a.row.id, b.row.id));
    return {
        scope,
        q,
        results: matches.slice(0, SEARCH_LIMIT).map(({ row }) => ({ ...residentCard(row), following: Boolean(row.following) })),
        truncated: matches.length > SEARCH_LIMIT,
        limit: SEARCH_LIMIT
    };
}

module.exports = { listFollowing, searchResidents };
