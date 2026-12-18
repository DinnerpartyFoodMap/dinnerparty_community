const { beijingClock, DAY_MS } = require('../../../infrastructure/beijingClock');
const { clientFor } = require('../../../infrastructure/sqlClient');
const { avatarColumns, avatarFields } = require('../../accounts/services/userAvatar');
const { hasPermission } = require('../../admin/services/adminPermissions');
const { QQ_GROUP_REQUIRED } = require('./qqGroup');
const { matchesShareKey, detailMemoryFields } = require('./dinnerMemories');
const { createDinner, updateSchedule, updatePlace, visiblePlaceId } = require('../stores/dinnerEventStore');
const { newDinnerKey, newAlbumKey } = require('./dinnerMemorySchema');

const DINNER_NOT_FOUND = '聚餐活动不存在';
const PROPOSAL_COMMENT_LIMIT = 100;
const DAILY_COMMENT_LIMIT = 50;

const ended = `(LOWER(COALESCE(NULLIF(d.status, ''), 'open')) <> 'open'
    OR COALESCE(julianday(d.start_time) <= julianday('now'), 0))`;

const selection = `SELECT d.*, u.username AS creator_name, ${ended} AS is_ended,
    1 + (SELECT COUNT(*) FROM DinnerParticipant p WHERE p.dinner_id = d.id) AS participant_count
    FROM DinnerEvent d LEFT JOIN User u ON u.id = d.creator_id`;

function initDinnerParticipationSchema(sql) {
    sql.transaction(() => {
        const columns = new Set(sql.prepare('PRAGMA table_info(DinnerEvent)').all().map(column => column.name));
        const definitions = {
            accept_proposals: 'INTEGER NOT NULL DEFAULT 1 CHECK (accept_proposals IN (0, 1))',
            visibility: "TEXT NOT NULL DEFAULT 'public' CHECK (visibility IN ('public', 'private'))",
            share_key: 'TEXT',
            qq_group: 'TEXT',
            qq_group_link: 'TEXT'
        };
        for (const [name, definition] of Object.entries(definitions)) {
            if (!columns.has(name)) sql.exec(`ALTER TABLE DinnerEvent ADD COLUMN ${name} ${definition}`);
        }
        sql.exec(`CREATE UNIQUE INDEX IF NOT EXISTS idx_dinnerevent_share_key
            ON DinnerEvent(share_key) WHERE share_key IS NOT NULL;`);
    }).immediate();
    sql.exec(`CREATE TABLE IF NOT EXISTS DinnerParticipant (
        dinner_id INTEGER NOT NULL REFERENCES DinnerEvent(id) ON DELETE CASCADE,
        user_id TEXT NOT NULL REFERENCES User(id) ON DELETE CASCADE,
        PRIMARY KEY (dinner_id, user_id)
    );
    CREATE INDEX IF NOT EXISTS idx_dinner_participant_user ON DinnerParticipant(user_id);
    CREATE TABLE IF NOT EXISTS DinnerProposal (
        dinner_id INTEGER NOT NULL,
        user_id TEXT NOT NULL,
        places TEXT NOT NULL,
        times TEXT NOT NULL,
        PRIMARY KEY (dinner_id, user_id),
        FOREIGN KEY (dinner_id, user_id) REFERENCES DinnerParticipant(dinner_id, user_id) ON DELETE CASCADE
    );
    CREATE TABLE IF NOT EXISTS DinnerProposalComment (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        dinner_id INTEGER NOT NULL,
        proposal_user_id TEXT NOT NULL,
        author_id TEXT NOT NULL REFERENCES User(id) ON DELETE CASCADE,
        content TEXT NOT NULL,
        created_at TEXT NOT NULL,
        FOREIGN KEY (dinner_id, proposal_user_id) REFERENCES DinnerProposal(dinner_id, user_id) ON DELETE CASCADE
    );
    CREATE INDEX IF NOT EXISTS idx_dinner_proposal_comment_proposal
        ON DinnerProposalComment(dinner_id, proposal_user_id, id);
    CREATE INDEX IF NOT EXISTS idx_dinner_proposal_comment_author
        ON DinnerProposalComment(author_id, created_at);`);
}

function serialize(row) {
    const { share_key, album_key, contact_info, ...fields } = row;
    return {
        ...fields,
        ...(row.qq_group ? {} : { contact_info }),
        place_name: row.place_name || null,
        start_time: row.start_time || null,
        accept_proposals: Boolean(row.accept_proposals),
        is_ended: Boolean(row.is_ended)
    };
}

// 当前住民发起或已加入；未登录时 @userId 为 NULL，结果为 NULL（既不算加入，也不放行私密活动）
const joinedByViewer = `(d.creator_id = @userId OR EXISTS (
              SELECT 1 FROM DinnerParticipant WHERE dinner_id = d.id AND user_id = @userId
          ))`;

function listDinners(sql, { query, includeEnded, offset, userId = null }) {
    // 开放中的排在已结束前；同一组里自己发起或加入的排最前，其余按开始时间
    return sql.prepare(`${selection}
        WHERE (? OR NOT ${ended})
          AND (d.visibility = 'public' OR ${joinedByViewer})
          AND (? = '' OR instr(lower(d.title), ?) OR instr(lower(d.description), ?)
                      OR instr(lower(d.place_name), ?) OR instr(lower(u.username), ?))
        ORDER BY is_ended, COALESCE(${joinedByViewer}, 0) DESC,
            CASE WHEN NOT is_ended THEN julianday(d.start_time) IS NULL END,
            CASE WHEN NOT is_ended THEN julianday(d.start_time) END,
            CASE WHEN is_ended THEN julianday(d.start_time) END DESC, d.id DESC
        LIMIT 50 OFFSET ?`).all(Number(includeEnded), query, query, query, query, query, offset, { userId }).map(serialize);
}

function findDinner(sql, id) {
    return sql.prepare(`${selection} WHERE d.id = ?`).get(id);
}

function readProposal(row) {
    const entries = JSON.parse(row.places);
    const refs = entries.flatMap((entry, index) => typeof entry === 'object' && entry ? [{ name: entry.name, id: entry.id, index }] : []);
    return { places: entries.map(entry => typeof entry === 'string' ? entry : entry.name), times: JSON.parse(row.times),
        ...(refs.length ? { place_refs: refs } : {}) };
}

function isParticipant(sql, id, userId) {
    return !!sql.prepare('SELECT 1 FROM DinnerParticipant WHERE dinner_id = ? AND user_id = ?').get(id, userId);
}

function findAccessibleDinner(sql, id, viewer, { keys = [], allowModerator = true } = {}) {
    const row = findDinner(sql, id);
    if (!row || row.visibility === 'public') return row;
    if (viewer && (row.creator_id === viewer.id || isParticipant(sql, id, viewer.id)
        || (allowModerator && hasPermission(viewer, 'manage_comments')))) return row;
    return keys.some(key => matchesShareKey(row.share_key, key)) ? row : null;
}

function dinnerDetail(sql, id, viewer, keys) {
    return sql.transaction(() => {
        const row = findAccessibleDinner(sql, id, viewer, { keys });
        return row ? serializeDetail(sql, row, viewer) : null;
    })();
}

function commentsByProposal(sql, dinnerId, viewerId, canModerate) {
    const comments = new Map();
    const rows = sql.prepare(`SELECT c.id, c.proposal_user_id, c.author_id, u.username, c.content, c.created_at
        FROM DinnerProposalComment c JOIN User u ON u.id = c.author_id
        WHERE c.dinner_id = ? ORDER BY c.proposal_user_id, c.id`).all(dinnerId);
    for (const row of rows) {
        if (!comments.has(row.proposal_user_id)) comments.set(row.proposal_user_id, []);
        comments.get(row.proposal_user_id).push({
            id: row.id, author: { id: row.author_id, username: row.username },
            content: row.content, created_at: row.created_at,
            can_delete: canModerate || row.author_id === viewerId
        });
    }
    return comments;
}

function serializeDetail(sql, row, viewer, tx = clientFor(sql)) {
    const { id } = row;
    const userId = viewer?.id;
    const detail = serialize(row);
    detail.is_organizer = userId != null && row.creator_id === userId;
    detail.is_joined = detail.is_organizer || (userId != null && isParticipant(sql, id, userId));
    const moderator = hasPermission(viewer, 'manage_comments');
    detail.can_view_proposals = detail.is_joined || moderator;
    detail.can_comment = detail.is_joined && !detail.is_ended;
    if (detail.is_joined && row.visibility === 'private') detail.share_key = row.share_key;
    const comments = detail.can_view_proposals
        ? commentsByProposal(sql, id, userId, detail.is_organizer || moderator) : null;
    const members = sql.prepare(`SELECT u.id, u.username, ${avatarColumns('u')}, p.places, p.times,
            (u.id = d.creator_id) AS is_organizer
        FROM DinnerEvent d JOIN User u ON u.id = d.creator_id
            OR u.id IN (SELECT user_id FROM DinnerParticipant WHERE dinner_id = d.id)
        LEFT JOIN DinnerProposal p ON p.dinner_id = d.id AND p.user_id = u.id AND ?
        WHERE d.id = ? ORDER BY is_organizer DESC, u.username, u.id`).all(Number(detail.can_view_proposals), id);
    detail.members = members.map(member => ({
        id: member.id, username: member.username, ...avatarFields(member),
        is_organizer: Boolean(member.is_organizer),
        proposal: comments && member.places ? { ...readProposal(member), comments: comments.get(member.id) ?? [] } : null
    }));
    if (detail.is_organizer) {
        detail.proposals = sql.prepare(`SELECT p.*, u.username AS proposer_name FROM DinnerProposal p
            JOIN User u ON u.id = p.user_id WHERE p.dinner_id = ? ORDER BY u.username, p.user_id`).all(id)
            .map(proposal => ({ proposer_name: proposal.proposer_name, ...readProposal(proposal) }));
    } else if (detail.is_joined) {
        const proposal = sql.prepare('SELECT places, times FROM DinnerProposal WHERE dinner_id = ? AND user_id = ?').get(id, userId);
        detail.my_proposal = proposal ? readProposal(proposal) : { places: [], times: [] };
    }
    return { ...detail, ...detailMemoryFields(tx, row, userId, detail.is_joined, moderator) };
}

function changeDinner(sql, id, user, { keys, allowModerator, allowEnded = false }, change) {
    return sql.transaction(() => {
        const row = findAccessibleDinner(sql, id, user, { keys, allowModerator });
        if (!row) return { status: 404, error: DINNER_NOT_FOUND };
        if (row.is_ended && !allowEnded) return { status: 409, error: '聚餐活动已结束' };
        const error = change(row, row.creator_id === user.id);
        return error || { detail: serializeDetail(sql, findDinner(sql, id), user) };
    }).immediate();
}

function setParticipation(sql, id, user, keys, joined) {
    const userId = user.id;
    return changeDinner(sql, id, user, { keys, allowModerator: !joined }, (row, organizer) => {
        if (organizer) return joined ? null : { status: 403, error: '发起人不能退出自己的聚餐' };
        if (!joined) {
            sql.prepare('DELETE FROM DinnerProposalComment WHERE author_id = ? AND dinner_id = ?').run(userId, id);
            sql.prepare('DELETE FROM DinnerParticipant WHERE dinner_id = ? AND user_id = ?').run(id, userId);
        } else if (!isParticipant(sql, id, userId)) {
            if (row.max_participants != null && row.participant_count >= row.max_participants) {
                return { status: 409, error: '聚餐人数已满' };
            }
            sql.prepare('INSERT INTO DinnerParticipant (dinner_id, user_id) VALUES (?, ?)').run(id, userId);
        }
    });
}

function saveProposal(sql, id, user, keys, { places, times, placeRefs }) {
    const userId = user.id;
    return changeDinner(sql, id, user, { keys }, (row, organizer) => {
        if (organizer || !isParticipant(sql, id, userId)) return { status: 403, error: '加入聚餐后才能提交提案' };
        if (!row.accept_proposals) return { status: 409, error: '发起人已关闭提案提交' };
        if (!places.length && !times.length) {
            sql.prepare('DELETE FROM DinnerProposal WHERE dinner_id = ? AND user_id = ?').run(id, userId);
            return;
        }
        const previous = sql.prepare('SELECT places, times FROM DinnerProposal WHERE dinner_id = ? AND user_id = ?').get(id, userId);
        const refs = placeRefs ?? (previous ? readProposal(previous).place_refs || [] : []);
        const storedPlaces = places.map((name, index) => {
            const ref = refs.find(ref => ref.name === name && (ref.index === undefined || ref.index === index));
            return ref ? { name, id: ref.id } : name;
        });
        sql.prepare(`INSERT INTO DinnerProposal (dinner_id, user_id, places, times) VALUES (?, ?, ?, ?)
            ON CONFLICT (dinner_id, user_id) DO UPDATE SET places = excluded.places, times = excluded.times`)
            .run(id, userId, JSON.stringify(storedPlaces), JSON.stringify(times));
    });
}

function addProposalComment(sql, id, user, keys, proposalUserId, input) {
    // 评论需要先校验成员身份，再检查活动是否结束。
    return changeDinner(sql, id, user, { keys, allowEnded: true }, (row, organizer) => {
        if (typeof input !== 'string') {
            return { status: 400, code: 'DINNER_COMMENT_INVALID', error: '评论内容格式无效' };
        }
        const content = input.replace(/[\s\p{White_Space}]+/gu, ' ').trim();
        if (!content) return { status: 400, code: 'DINNER_COMMENT_INVALID', error: '评论不能为空' };
        if (Array.from(content).length > 200) {
            return { status: 400, code: 'DINNER_COMMENT_TOO_LONG', error: '评论不能超过 200 个字' };
        }
        if (!organizer && !isParticipant(sql, row.id, user.id)) {
            return { status: 403, code: 'DINNER_COMMENT_FORBIDDEN', error: '加入聚餐后才能评论' };
        }
        if (row.is_ended) return { status: 409, code: 'DINNER_ENDED', error: '聚餐活动已结束' };
        if (proposalUserId.length > 64 || !sql.prepare('SELECT 1 FROM DinnerProposal WHERE dinner_id = ? AND user_id = ?')
            .get(row.id, proposalUserId)) {
            return { status: 404, code: 'DINNER_PROPOSAL_NOT_FOUND', error: '提案不存在' };
        }
        const count = sql.prepare(`SELECT COUNT(*) AS count FROM DinnerProposalComment
            WHERE dinner_id = ? AND proposal_user_id = ?`).get(row.id, proposalUserId).count;
        if (count >= PROPOSAL_COMMENT_LIMIT) {
            return { status: 409, code: 'DINNER_COMMENT_FULL', error: '这份提案的评论已满' };
        }
        const now = new Date();
        const dayStart = now.getTime() - beijingClock(now).msOfDay;
        const dailyCount = sql.prepare(`SELECT COUNT(*) AS count FROM DinnerProposalComment
            WHERE author_id = ? AND created_at >= ? AND created_at < ?`)
            .get(user.id, new Date(dayStart).toISOString(), new Date(dayStart + DAY_MS).toISOString()).count;
        if (dailyCount >= DAILY_COMMENT_LIMIT) {
            return { status: 429, code: 'DINNER_COMMENT_QUOTA', error: '今天评论太多了，明天再来吧' };
        }
        sql.prepare(`INSERT INTO DinnerProposalComment (dinner_id, proposal_user_id, author_id, content, created_at)
            VALUES (?, ?, ?, ?, ?)`).run(row.id, proposalUserId, user.id, content, now.toISOString());
    });
}

function deleteProposalComment(sql, id, user, keys, rawCommentId, insertAdminAction) {
    return changeDinner(sql, id, user, { keys, allowEnded: true }, (row, organizer) => {
        const moderator = hasPermission(user, 'manage_comments');
        if (!organizer && !moderator && !isParticipant(sql, row.id, user.id)) {
            return { status: 403, code: 'DINNER_COMMENT_FORBIDDEN', error: '没有权限删除这条评论' };
        }
        const commentId = /^\d+$/.test(rawCommentId) ? Number(rawCommentId) : NaN;
        const notFound = { status: 404, code: 'DINNER_COMMENT_NOT_FOUND', error: '评论不存在' };
        if (!Number.isSafeInteger(commentId) || commentId < 1) return notFound;
        const comment = sql.prepare('SELECT author_id, content FROM DinnerProposalComment WHERE dinner_id = ? AND id = ?')
            .get(row.id, commentId);
        if (!comment) return notFound;
        const author = comment.author_id === user.id;
        if (!author && !organizer && !moderator) {
            return { status: 403, code: 'DINNER_COMMENT_FORBIDDEN', error: '不能删除别人的评论' };
        }
        sql.prepare('DELETE FROM DinnerProposalComment WHERE dinner_id = ? AND id = ?').run(row.id, commentId);
        if (!author && !organizer) {
            insertAdminAction(user.id, 'delete-dinner-comment', comment.author_id, JSON.stringify({
                dinner_id: row.id, comment_id: commentId, content: Array.from(comment.content).slice(0, 50).join('')
            }));
        }
    });
}

function resolveDinnerPlace(tx, row, place, placeId) {
    const placeName = place === undefined ? row.place_name : place;
    if (placeId !== undefined) return { placeName, placeId: visiblePlaceId(tx, placeId, place) };
    const unchanged = (placeName || '').trim() === (row.place_name || '').trim();
    return { placeName, placeId: unchanged ? row.place_id : null };
}

function setSchedule(sql, id, user, keys, { place, placeId, time, acceptProposals, visibility, qqGroup, qqGroupLink, clearContact }) {
    return clientFor(sql).write(tx => {
        const row = findAccessibleDinner(sql, id, user, { keys });
        if (!row) return { status: 404, code: 'DINNER_NOT_FOUND', error: DINNER_NOT_FOUND };
        if (row.is_ended) return { status: 409, code: 'DINNER_ENDED', error: '聚餐活动已结束' };
        if (row.creator_id !== user.id) {
            return { status: 403, code: 'DINNER_SCHEDULE_FORBIDDEN', error: '只有聚餐发起人可以确定时间和地点' };
        }
        const group = qqGroup === undefined ? row.qq_group : qqGroup;
        const groupLink = qqGroupLink === undefined ? row.qq_group_link : qqGroupLink;
        if (groupLink && !group) return { status: 400, code: 'DINNER_SCHEDULE_INVALID', error: QQ_GROUP_REQUIRED };
        if (visibility === 'public' && row.visibility === 'public' && !clearContact
            && [place, placeId, time, acceptProposals, qqGroup, qqGroupLink].every(value => value === undefined)) {
            return { detail: serializeDetail(sql, row, user, tx) };
        }
        updateSchedule(tx, {
            id, ...resolveDinnerPlace(tx, row, place, placeId),
            startTime: time === undefined ? row.start_time : time,
            acceptProposals: acceptProposals === undefined ? row.accept_proposals : Number(acceptProposals),
            visibility: visibility ?? row.visibility,
            shareKey: visibility === 'public' ? null : row.share_key,
            albumKey: visibility === 'public' ? null : row.album_key,
            qqGroup: group, qqGroupLink: groupLink, contactInfo: clearContact ? '' : row.contact_info
        });
        return { detail: serializeDetail(sql, findDinner(sql, id), user, tx) };
    });
}

function setDinnerPlace(sql, id, user, { place, placeId }) {
    return clientFor(sql).write(tx => {
        const row = findDinner(sql, id);
        if (!row) return { status: 404, code: 'DINNER_NOT_FOUND', error: DINNER_NOT_FOUND };
        if (row.creator_id !== user.id) {
            return { status: 403, code: 'DINNER_PLACE_FORBIDDEN', error: '只有聚餐发起人可以修改聚餐地点' };
        }
        const next = resolveDinnerPlace(tx, row, place, placeId);
        updatePlace(tx, id, next.placeName, next.placeId);
        return { detail: serializeDetail(sql, findDinner(sql, id), user, tx) };
    });
}

function startDinner(sql, values) {
    return clientFor(sql).write(tx => {
        const isPrivate = values.visibility === 'private';
        const id = createDinner(tx, {
            ...values,
            placeId: visiblePlaceId(tx, values.placeId, values.placeName),
            shareKey: isPrivate ? newDinnerKey() : null,
            albumKey: isPrivate ? newAlbumKey() : null
        });
        return serializeDetail(sql, findDinner(sql, id), { id: values.creatorId }, tx);
    });
}

module.exports = {
    DINNER_NOT_FOUND, initDinnerParticipationSchema, listDinners, findAccessibleDinner,
    dinnerDetail, setParticipation, saveProposal, addProposalComment, deleteProposalComment, setSchedule, setDinnerPlace, startDinner
};
