const { beijingClock } = require('../../../infrastructure/beijingClock');
const DAILY_LIMIT = 10;

function initProfileLikeSchema(sql) {
    sql.exec(`CREATE TABLE IF NOT EXISTS UserProfileLike (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        user_id TEXT NOT NULL REFERENCES User(id) ON DELETE CASCADE,
        target_id TEXT NOT NULL REFERENCES User(id) ON DELETE CASCADE,
        created_at INTEGER NOT NULL,
        CHECK (user_id <> target_id)
    );
    CREATE INDEX IF NOT EXISTS idx_profile_like_target ON UserProfileLike(target_id, user_id);
    CREATE TABLE IF NOT EXISTS UserProfileLikeDaily (
        user_id TEXT NOT NULL REFERENCES User(id) ON DELETE CASCADE,
        day TEXT NOT NULL,
        used INTEGER NOT NULL CHECK (used BETWEEN 0 AND 10),
        PRIMARY KEY (user_id, day)
    );`);
}

function readProfileLikes(sql, targetId, viewerId, now = Date.now()) {
    const row = sql.prepare(`SELECT COUNT(*) AS count,
        COALESCE(SUM(user_id = ?), 0) AS mine FROM UserProfileLike WHERE target_id = ?`).get(viewerId || null, targetId);
    const used = viewerId ? sql.prepare('SELECT used FROM UserProfileLikeDaily WHERE user_id = ? AND day = ?')
        .get(viewerId, beijingClock(new Date(now)).day)?.used || 0 : 0;
    return { count: row.count, mine: row.mine, remaining: viewerId ? Math.max(0, DAILY_LIMIT - used) : null,
        can_like: String(viewerId || '') !== String(targetId) };
}

function changeProfileLike(sql, userId, targetId, now = Date.now()) {
    return sql.transaction(() => {
        if (!sql.prepare('SELECT 1 FROM User WHERE id = ?').get(targetId)) return { status: 404, error: '住民不存在' };
        if (String(userId) === String(targetId)) return { status: 400, error: '不能给自己点赞' };
        const day = beijingClock(new Date(now)).day;
        const used = sql.prepare('SELECT used FROM UserProfileLikeDaily WHERE user_id = ? AND day = ?').get(userId, day)?.used || 0;
        if (used >= DAILY_LIMIT) return { status: 429, error: '每天最多点 10 个赞，今天的额度已用完' };
        sql.prepare(`INSERT INTO UserProfileLikeDaily (user_id, day, used) VALUES (?, ?, 1)
            ON CONFLICT (user_id, day) DO UPDATE SET used = used + 1`).run(userId, day);
        sql.prepare('INSERT INTO UserProfileLike (user_id, target_id, created_at) VALUES (?, ?, ?)').run(userId, targetId, now);
        return { likes: readProfileLikes(sql, targetId, userId, now) };
    }).immediate();
}

module.exports = { initProfileLikeSchema, readProfileLikes, changeProfileLike };
