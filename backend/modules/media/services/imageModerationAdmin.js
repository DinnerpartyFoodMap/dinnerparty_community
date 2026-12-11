'use strict';

const { db } = require('../../../infrastructure/database');
const logger = require('../../../infrastructure/logger');
const esa = require('../../../infrastructure/aliyunEsa');
const { insertAdminAction } = require('../../admin/services/adminAudit');
const { recordPlaceRevision } = require('../../places/services/placeRevisions');
const storage = require('./imageStorage');
const { callbackConfig } = require('./ossModeration');
const { IMAGE_FIELDS, currentReferences, readJson, withoutObject } = require('./imageReferences');
const { inferFromHistory, strengthFor } = require('./imageUploaderInference');
const { cdnVariantUrls } = require('./imageCdnVariants');
const { clientFor } = require('../../../infrastructure/sqlClient');
const { deletePhoto } = require('../../community/stores/dinnerAlbumStore');

const sql = db._raw;
const STATUSES = ['open', 'removed', 'dismissed'];
const date = (ms) => ms == null ? null : new Date(ms).toISOString();

function loadFlag(id) {
    return sql.prepare('SELECT * FROM OssImageFlag WHERE id = ?').get(id);
}

function openCount() {
    return sql.prepare("SELECT COUNT(*) FROM OssImageFlag WHERE status = 'open'").pluck().get();
}

function publicError(status, publicMessage) {
    return Object.assign(new Error(publicMessage), { status, publicMessage });
}

function associatedData(rows) {
    const keys = new Set(rows.map((row) => row.object_key));
    const refs = currentReferences(sql, keys);
    const uploads = new Map();
    const missing = new Set();
    const loadUpload = sql.prepare('SELECT * FROM ImageUpload WHERE object_key = ?');
    for (const key of keys) {
        const upload = loadUpload.get(key);
        if (upload) uploads.set(key, upload);
        else missing.add(key);
    }
    for (const [key, guess] of inferFromHistory(sql, missing, refs)) uploads.set(key, guess);
    return { refs, uploads };
}

function formatItem(row, { refs, uploads }) {
    const upload = uploads.get(row.object_key);
    const findUser = sql.prepare('SELECT id, username FROM User WHERE id = ?');
    const user = upload ? findUser.get(upload.user_id) : null;
    const avatar = refs.avatars.get(row.object_key)?.[0];
    const handler = row.handled_by ? findUser.get(row.handled_by) || { id: row.handled_by, username: null } : null;
    return {
        id: row.id, object_key: row.object_key, url: storage.publicUrlForKey(row.object_key), kind: row.kind,
        risk_level: row.risk_level, labels: JSON.parse(row.labels), hit_count: row.hit_count,
        first_seen_at: date(row.first_seen_ms), last_seen_at: date(row.last_seen_ms), status: row.status,
        handled_by: handler, handled_at: date(row.handled_at_ms), object_state: row.object_state,
        cdn_state: row.cdn_state, cdn_task_id: row.cdn_task_id,
        uploader: upload ? { user_id: upload.user_id, username: user?.username ?? null, deleted: !user, source: upload.source,
            strength: strengthFor(upload.source), request_id: upload.request_id, uploaded_at: date(upload.created_at_ms) } : null,
        places: (refs.places.get(row.object_key) || []).map(({ row: place, fields }) => ({ id: place.id, name: place.name, fields })),
        dinners: (refs.dinners.get(row.object_key) || []).map(({ dinner_id: id, title, field, photo_id }) =>
            ({ id, title, field, photo_id })),
        avatar_of: avatar ? { user_id: avatar.id, username: avatar.username } : null
    };
}

function queryChoice(value, options, fallback) {
    if (value === undefined) return fallback;
    if (options.includes(value)) return value;
    throw publicError(400, '筛选条件无效');
}

function pageValue(value, fallback, max) {
    const number = Number(value);
    return Number.isSafeInteger(number) && number > 0 ? Math.min(number, max) : fallback;
}

const list = sql.transaction((query) => {
    const status = queryChoice(query.status, [...STATUSES, 'all'], 'open');
    const kind = queryChoice(query.kind, ['place', 'avatar', 'dinner', 'all'], 'all');
    const risk = queryChoice(query.risk, ['high', 'medium', 'low', 'all'], 'all');
    const page = pageValue(query.page, 1, 1_000_000);
    const pageSize = pageValue(query.pageSize, 20, 100);
    const where = [];
    const args = [];
    for (const [column, value] of [['status', status], ['kind', kind], ['risk_level', risk]]) {
        if (value === 'all') continue;
        where.push(`${column} = ?`);
        args.push(value);
    }
    const filter = where.length ? `WHERE ${where.join(' AND ')}` : '';
    const order = status === 'open' || status === 'all'
        ? `CASE WHEN status = 'open' THEN 0 ELSE 1 END,
            CASE WHEN status = 'open' THEN CASE risk_level WHEN 'high' THEN 3 WHEN 'medium' THEN 2 ELSE 1 END END DESC,
            CASE WHEN status = 'open' THEN last_seen_ms ELSE handled_at_ms END DESC`
        : 'handled_at_ms DESC';
    const rows = sql.prepare(`SELECT * FROM OssImageFlag ${filter} ORDER BY ${order}, id DESC LIMIT ? OFFSET ?`)
        .all(...args, pageSize, (page - 1) * pageSize);
    const associations = associatedData(rows);
    const counts = { open: 0, removed: 0, dismissed: 0 };
    for (const row of sql.prepare('SELECT status, COUNT(*) AS count FROM OssImageFlag GROUP BY status').all()) counts[row.status] = row.count;
    return {
        items: rows.map((row) => formatItem(row, associations)), counts,
        total: sql.prepare(`SELECT COUNT(*) FROM OssImageFlag ${filter}`).pluck().get(...args), page, pageSize,
        configured: { callback: Boolean(callbackConfig()), cdnPurge: esa.readConfig().configured }
    };
});

function requireFlag(id) {
    const flag = loadFlag(id);
    if (!flag || !storage.isManagedObjectKey(flag.object_key)) throw publicError(404, '图片不存在');
    return flag;
}

function audit(row, adminId, action, associations, placeIds) {
    const dinnerIds = [...new Set((associations.refs.dinners.get(row.object_key) || []).map(ref => ref.dinner_id))];
    insertAdminAction(adminId, action, associations.uploads.get(row.object_key)?.user_id ?? null,
        JSON.stringify({ object_key: row.object_key, risk_level: row.risk_level, place_ids: placeIds, dinner_ids: dinnerIds }));
}

function getItem(id) {
    const row = requireFlag(id);
    return formatItem(row, associatedData([row]));
}

const changeStatus = sql.transaction((id, adminId, from, to, action) => {
    const row = requireFlag(id);
    if (row.status !== from) throw publicError(409, '图片标记状态已变化');
    const associations = associatedData([row]);
    sql.prepare('UPDATE OssImageFlag SET status = ?, handled_by = ?, handled_at_ms = ? WHERE id = ?')
        .run(to, to === 'open' ? null : adminId, to === 'open' ? null : Date.now(), id);
    audit(row, adminId, action, associations, (associations.refs.places.get(row.object_key) || []).map(({ row: place }) => place.id));
});

function removeFromRequests(key) {
    const update = sql.prepare('UPDATE PlaceRequest SET proposed = ?, edit_base_state = ? WHERE id = ?');
    for (const request of sql.prepare("SELECT id, proposed, edit_base_state FROM PlaceRequest WHERE status = 'pending'").all()) {
        const proposed = readJson(request.proposed);
        const base = readJson(request.edit_base_state);
        let changed = false;
        for (const field of IMAGE_FIELDS) {
            for (const state of [proposed, base]) {
                if (!state || !Object.hasOwn(state, field)) continue;
                const filtered = withoutObject(state[field], key);
                if (filtered === state[field]) continue;
                state[field] = filtered;
                changed = true;
            }
        }
        // Keep the request's conflict baseline aligned with the same moderation removal.
        if (changed) update.run(proposed ? JSON.stringify(proposed) : request.proposed,
            base ? JSON.stringify(base) : request.edit_base_state, request.id);
    }
}

const removeReferences = sql.transaction((id, adminId) => {
    const row = requireFlag(id);
    if (row.status === 'removed') return { flagId: row.id, changed: false };
    const key = row.object_key;
    const associations = associatedData([row]);
    const references = associations.refs.places.get(key) || [];
    const now = Date.now();
    for (const { row: place } of references) {
        const before = sql.prepare('SELECT * FROM Place WHERE id = ?').get(place.id);
        sql.prepare('UPDATE Place SET exterior_images = ?, menu_images = ? WHERE id = ?')
            .run(withoutObject(place.exterior_images, key), withoutObject(place.menu_images, key), place.id);
        recordPlaceRevision({ placeId: place.id, path: 'moderation_remove', executorId: adminId, before, now });
    }
    removeFromRequests(key);
    const clearAvatar = sql.prepare('UPDATE User SET avatar_url = NULL WHERE id = ?');
    for (const avatar of associations.refs.avatars.get(key) || []) clearAvatar.run(avatar.id);
    const tx = clientFor(sql);
    for (const { photo_id } of associations.refs.dinners.get(key) || []) {
        deletePhoto(tx, photo_id);
    }
    sql.prepare("UPDATE OssImageFlag SET status = 'removed', handled_by = ?, handled_at_ms = ? WHERE id = ?").run(adminId, now, id);
    audit(row, adminId, 'remove-flagged-image', associations, references.map(({ row: place }) => place.id));
    return { flagId: row.id, changed: true };
});

const moves = new Map();
function quarantineFlag(id, key) {
    if (moves.has(id)) return moves.get(id);
    const job = (async () => {
        const current = requireFlag(id);
        if (['quarantined', 'missing'].includes(current.object_state)) return;
        let state;
        try {
            if (current.kind === 'dinner') {
                await storage.deleteManagedObject(key, { includeLocal: true });
                state = 'missing';
            } else {
                state = await storage.moveToQuarantine(key);
            }
        } catch (error) {
            state = 'move_failed';
            logger.error('OSS image quarantine failed', { event: 'media.moderation.move_failed', objectKey: key, error });
        }
        // If a purge ran while the origin still had the object, purge again after the move.
        sql.prepare(`UPDATE OssImageFlag SET object_state = ?,
            cdn_state = CASE WHEN cdn_state = 'purged' AND ? <> 'move_failed' THEN 'not_needed' ELSE cdn_state END
            WHERE id = ?`).run(state, state, id);
    })().finally(() => moves.delete(id));
    moves.set(id, job);
    return job;
}

async function preserveFlaggedAvatar(url) {
    const key = storage.objectKeyForUrl(url);
    if (!key || storage.kindForObjectKey(key) !== 'avatar') return false;
    const flag = sql.prepare("SELECT id FROM OssImageFlag WHERE object_key = ? AND status IN ('open', 'removed')").get(key);
    if (!flag) return false;
    await quarantineFlag(flag.id, key);
    return true;
}

const removals = new Map();
async function finishRemoval(id) {
    const { object_key: key } = requireFlag(id);
    await quarantineFlag(id, key);
    if (requireFlag(id).cdn_state === 'purged') return;
    let state;
    let taskId = null;
    try {
        const url = storage.publicUrlForKey(key);
        // 站点没有忽略参数刷新的额度时，按 URL 刷新原图和本站用到的缩略图地址
        const purge = url ? await esa.purgeImage(url, { variants: cdnVariantUrls(url) }) : null;
        taskId = purge?.taskId ?? null;
        state = taskId ? 'purged' : 'not_configured';
        if (purge?.type === 'file') logger.info('ESA image cache purged by URL', { event: 'media.moderation.cdn_file_purge', objectKey: key });
    } catch (error) {
        state = 'failed';
        logger.error('ESA image cache purge failed', { event: 'media.moderation.cdn_failed', objectKey: key, error });
    }
    sql.prepare('UPDATE OssImageFlag SET cdn_state = ?, cdn_task_id = ? WHERE id = ?').run(state, taskId, id);
}

async function remove(id, adminId) {
    const { flagId, changed } = removeReferences.immediate(id, adminId);
    if (!removals.has(flagId)) removals.set(flagId, finishRemoval(flagId).finally(() => removals.delete(flagId)));
    try {
        await removals.get(flagId);
    } finally {
        if (changed) {
            require('../../places/services/placeMarkers').invalidateMarkerSnapshot();
            require('../../places/services/placeTiles').invalidateTileSnapshot();
        }
    }
    return getItem(flagId);
}

async function getImage(id) {
    const row = requireFlag(id);
    const image = await storage.readModerationImage(row.object_key, row.object_state === 'quarantined');
    if (image || row.object_state !== 'move_failed') return image;
    return storage.readModerationImage(row.object_key, true);
}

module.exports = {
    list, openCount, getImage, remove, preserveFlaggedAvatar,
    dismiss(id, adminId) { changeStatus.immediate(id, adminId, 'open', 'dismissed', 'dismiss-flagged-image'); return getItem(id); },
    reopen(id, adminId) { changeStatus.immediate(id, adminId, 'dismissed', 'open', 'reopen-flagged-image'); return getItem(id); }
};
