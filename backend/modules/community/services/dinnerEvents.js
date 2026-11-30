const { timingSafeEqual } = require('node:crypto');
const { avatarColumns, avatarFields } = require('../../accounts/services/userAvatar');
const { hasPermission } = require('../../admin/services/adminPermissions');
const { QQ_GROUP_REQUIRED } = require('./qqGroup');

const DINNER_NOT_FOUND = '聚餐活动不存在';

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
    );`);
}

function serialize(row) {
    const { share_key, contact_info, ...fields } = row;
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

function matchesShareKey(shareKey, input) {
    if (!shareKey || typeof input !== 'string') return false;
    const candidate = Buffer.from(input.split(/[?&#]/, 1)[0]);
    const expected = Buffer.from(shareKey);
    return candidate.length === expected.length && timingSafeEqual(candidate, expected);
}

function findAccessibleDinner(sql, id, viewer, { keys = [], allowModerator = true } = {}) {
    const row = findDinner(sql, id);
    if (!row || row.visibility === 'public') return row;
    if (viewer && (row.creator_id === viewer.id || isParticipant(sql, id, viewer.id)
        || (allowModerator && hasPermission(viewer, 'manage_comments')))) return row;
    return keys.some(key => matchesShareKey(row.share_key, key)) ? row : null;
}

function dinnerDetail(sql, id, viewer, keys) {
    const row = findAccessibleDinner(sql, id, viewer, { keys });
    return row ? serializeDetail(sql, row, viewer?.id) : null;
}

function serializeDetail(sql, row, userId) {
    const { id } = row;
    const detail = serialize(row);
    detail.is_organizer = userId != null && row.creator_id === userId;
    detail.is_joined = detail.is_organizer || (userId != null && isParticipant(sql, id, userId));
    if (detail.is_joined && row.visibility === 'private') detail.share_key = row.share_key;
    detail.members = sql.prepare(`SELECT u.id, u.username, ${avatarColumns('u')}, p.places, p.times,
            (u.id = d.creator_id) AS is_organizer
        FROM DinnerEvent d JOIN User u ON u.id = d.creator_id
            OR u.id IN (SELECT user_id FROM DinnerParticipant WHERE dinner_id = d.id)
        LEFT JOIN DinnerProposal p ON p.dinner_id = d.id AND p.user_id = u.id
        WHERE d.id = ? ORDER BY is_organizer DESC, u.username, u.id`).all(id).map(member => ({
        id: member.id, username: member.username, ...avatarFields(member),
        is_organizer: Boolean(member.is_organizer),
        proposal: member.places ? readProposal(member) : null
    }));
    if (detail.is_organizer) {
        detail.proposals = sql.prepare(`SELECT p.*, u.username AS proposer_name FROM DinnerProposal p
            JOIN User u ON u.id = p.user_id WHERE p.dinner_id = ? ORDER BY u.username, p.user_id`).all(id)
            .map(proposal => ({ proposer_name: proposal.proposer_name, ...readProposal(proposal) }));
    } else if (detail.is_joined) {
        const proposal = sql.prepare('SELECT places, times FROM DinnerProposal WHERE dinner_id = ? AND user_id = ?').get(id, userId);
        detail.my_proposal = proposal ? readProposal(proposal) : { places: [], times: [] };
    }
    return detail;
}

function changeDinner(sql, id, user, access, change) {
    return sql.transaction(() => {
        const row = findAccessibleDinner(sql, id, user, access);
        if (!row) return { status: 404, error: DINNER_NOT_FOUND };
        if (row.is_ended) return { status: 409, error: '聚餐活动已结束' };
        const error = change(row, row.creator_id === user.id);
        return error || { detail: serializeDetail(sql, findDinner(sql, id), user.id) };
    }).immediate();
}

function setParticipation(sql, id, user, keys, joined) {
    const userId = user.id;
    return changeDinner(sql, id, user, { keys, allowModerator: !joined }, (row, organizer) => {
        if (organizer) return joined ? null : { status: 403, error: '发起人不能退出自己的聚餐' };
        if (!joined) {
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

function setSchedule(sql, id, user, keys, { place, time, acceptProposals, visibility, qqGroup, qqGroupLink, clearContact }) {
    return changeDinner(sql, id, user, { keys }, (row, organizer) => {
        if (!organizer) return { status: 403, error: '只有聚餐发起人可以确定时间和地点' };
        const group = qqGroup === undefined ? row.qq_group : qqGroup;
        const groupLink = qqGroupLink === undefined ? row.qq_group_link : qqGroupLink;
        if (groupLink && !group) return { status: 400, error: QQ_GROUP_REQUIRED };
        if (visibility === 'public' && row.visibility === 'public' && !clearContact
            && [place, time, acceptProposals, qqGroup, qqGroupLink].every(value => value === undefined)) return;
        sql.prepare(`UPDATE DinnerEvent
            SET place_name = ?, start_time = ?, accept_proposals = ?, visibility = ?, share_key = ?,
                qq_group = ?, qq_group_link = ?, contact_info = ?, updated_time = CURRENT_TIMESTAMP
            WHERE id = ?`)
            .run(place === undefined ? row.place_name : place, time === undefined ? row.start_time : time,
                acceptProposals === undefined ? row.accept_proposals : Number(acceptProposals),
                visibility ?? row.visibility, visibility === 'public' ? null : row.share_key,
                group, groupLink, clearContact ? '' : row.contact_info, id);
    });
}

module.exports = {
    DINNER_NOT_FOUND, initDinnerParticipationSchema, listDinners, findAccessibleDinner,
    dinnerDetail, setParticipation, saveProposal, setSchedule
};
