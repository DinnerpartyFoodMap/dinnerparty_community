const { db } = require('../../../infrastructure/database');
const FOLLOW_LIMIT = 200;

// 住民之间的关系。屏蔽（UserBlock）只影响屏蔽者自己看到的内容：Ta 创建的地点（附近、全部地点、快速搜索）、
// 地点下 Ta 的公开日记、同好里 Ta 的名片；Ta 的地点列表还能打开，但不列出地点，只用来解除屏蔽。

/** SQL 条件：column 指向的住民没有被观看者屏蔽；参数是观看者 id（游客传 null，条件恒为真） */
function notBlockedSql(column) {
    return `NOT EXISTS (SELECT 1 FROM UserBlock ub WHERE ub.user_id = ? AND ub.blocked_id = ${column})`;
}

function isBlocked(viewerId, userId, database = db._raw) {
    if (!viewerId || !userId) return false;
    return !!database.prepare('SELECT 1 FROM UserBlock WHERE user_id = ? AND blocked_id = ?').get(String(viewerId), String(userId));
}

/** 观看者屏蔽的全部住民 id（字符串）；一次请求要判断很多地点时用它代替逐个 isBlocked */
function blockedUserIds(viewerId, database = db._raw) {
    if (!viewerId) return new Set();
    return new Set(database.prepare('SELECT blocked_id FROM UserBlock WHERE user_id = ?').all(String(viewerId)).map(row => String(row.blocked_id)));
}

function isFollowing(viewerId, userId, database = db._raw) {
    if (!viewerId || !userId) return false;
    return !!database.prepare('SELECT 1 FROM UserFollow WHERE user_id = ? AND followed_id = ?').get(String(viewerId), String(userId));
}

/** 随主页、地点列表和关系写入返回。屏蔽与关注均从观看者指向这位住民。 */
function viewerRelation(viewer, userId, database = db._raw) {
    const self = !!viewer && String(viewer.id) === String(userId);
    const canBlock = !!viewer && !self;
    const blocked = canBlock && isBlocked(viewer.id, userId, database);
    const canFollow = canBlock && !blocked;
    return { self, blocked, can_block: canBlock, following: canFollow && isFollowing(viewer.id, userId, database), can_follow: canFollow };
}

function setBlocked(userId, blockedId, blocked, database = db._raw) {
    const ids = [String(userId), String(blockedId)];
    if (!blocked) {
        database.prepare('DELETE FROM UserBlock WHERE user_id = ? AND blocked_id = ?').run(...ids);
        return;
    }
    database.transaction(() => {
        database.prepare('INSERT OR IGNORE INTO UserBlock (user_id, blocked_id) VALUES (?, ?)').run(...ids);
        database.prepare('DELETE FROM UserFollow WHERE user_id = ? AND followed_id = ?').run(...ids);
    }).immediate();
}

function setFollowing(userId, followedId, following, database = db._raw) {
    const viewerId = String(userId);
    const targetId = String(followedId);
    return database.transaction(() => {
        const target = database.prepare('SELECT is_banned FROM User WHERE id = ?').get(targetId);
        if (!target || (following && target.is_banned)) return { status: 404, error: '住民不存在' };
        if (viewerId === targetId) return { status: 400, code: 'follow_self', error: '不能关注自己' };
        if (!following) {
            database.prepare('DELETE FROM UserFollow WHERE user_id = ? AND followed_id = ?').run(viewerId, targetId);
        } else {
            if (isBlocked(viewerId, targetId, database)) {
                return { status: 409, code: 'follow_blocked', error: '已屏蔽这位住民，解除屏蔽后才能关注' };
            }
            if (!isFollowing(viewerId, targetId, database)) {
                const { count } = database.prepare('SELECT COUNT(*) AS count FROM UserFollow WHERE user_id = ?').get(viewerId);
                if (count >= FOLLOW_LIMIT) return { status: 409, code: 'follow_limit', error: `最多关注 ${FOLLOW_LIMIT} 位住民` };
                database.prepare('INSERT INTO UserFollow (user_id, followed_id, created_at) VALUES (?, ?, ?)')
                    .run(viewerId, targetId, new Date().toISOString());
            }
        }
        return { relation: viewerRelation({ id: viewerId }, targetId, database) };
    }).immediate();
}

module.exports = { notBlockedSql, isBlocked, blockedUserIds, viewerRelation, setBlocked, isFollowing, setFollowing, FOLLOW_LIMIT };
