const { memberSql } = require('./dinnerEventStore');

const visiblePhotos = dinnerId => `FROM DinnerPhoto p JOIN User u ON u.id = p.uploader_id
    WHERE p.dinner_id = ${dinnerId} AND COALESCE(u.is_banned, 0) = 0 AND NOT EXISTS (
        SELECT 1 FROM UserBlock ub WHERE ub.user_id = @viewerId AND ub.blocked_id = p.uploader_id
    )`;

const visibleDinners = `FROM DinnerEvent d WHERE d.place_id = @placeId
    AND julianday(d.start_time) <= julianday('now')
    AND EXISTS (SELECT 1 FROM DinnerParticipant dp WHERE dp.dinner_id = d.id AND dp.user_id <> d.creator_id)
    AND (d.visibility = 'public' OR ${memberSql()})
    AND NOT EXISTS (SELECT 1 FROM UserBlock ub WHERE ub.user_id = @viewerId AND ub.blocked_id = d.creator_id)`;

function findPlaceForDinners(tx, placeId) {
    return tx.one('SELECT id, creator_id, moderation_status FROM Place WHERE id = ?', [placeId]);
}

function placeDinnerCount(tx, placeId, viewerId) {
    return tx.one(`SELECT COUNT(*) AS count ${visibleDinners}`, { placeId, viewerId }).count;
}

function placeDinnerPage(tx, { placeId, viewerId, afterTime, afterId, limit }) {
    return tx.all(`SELECT d.id, d.title, d.start_time, d.visibility, julianday(d.start_time) AS sort_time,
        (SELECT COUNT(*) ${visiblePhotos('d.id')}) AS photo_count,
        (SELECT p.url ${visiblePhotos('d.id')} ORDER BY p.id DESC LIMIT 1) AS cover_url
        ${visibleDinners}
        AND (@afterTime IS NULL OR (julianday(d.start_time), d.id) < (@afterTime, @afterId))
        ORDER BY sort_time DESC, d.id DESC LIMIT @limit`, { placeId, viewerId, afterTime, afterId, limit });
}

function visiblePhotoCount(tx, dinnerId, viewerId) {
    return tx.one(`SELECT COUNT(*) AS count ${visiblePhotos('@dinnerId')}`, { dinnerId, viewerId }).count;
}

function photosForViewer(tx, dinnerId, viewerId, limit) {
    return tx.all(`SELECT p.id, p.url, p.created_at, p.uploader_id, u.username
        ${visiblePhotos('@dinnerId')} ORDER BY p.id DESC LIMIT @limit`, { dinnerId, viewerId, limit });
}

function selectedPhotos(tx, dinnerId, photoIds) {
    return tx.all(`SELECT p.id, p.url FROM json_each(?) AS selection
        JOIN DinnerPhoto p ON p.id = selection.value
        JOIN User u ON u.id = p.uploader_id
        WHERE p.dinner_id = ? AND COALESCE(u.is_banned, 0) = 0
        ORDER BY selection.key`, [JSON.stringify(photoIds), dinnerId]);
}

function photoQuota(tx, { dinnerId, uploaderId, dayStart, dayEnd }) {
    // 删除照片释放相册容量，当日成功上传次数由计数行保留。
    return tx.one(`SELECT
        (SELECT COUNT(*) FROM DinnerPhoto WHERE dinner_id = @dinnerId AND uploader_id = @uploaderId) AS personal,
        (SELECT COUNT(*) FROM DinnerPhoto WHERE dinner_id = @dinnerId) AS total,
        MAX(COALESCE((SELECT count FROM DinnerPhotoUploadDay WHERE uploader_id = @uploaderId AND day_start = @dayStart), 0),
            (SELECT COUNT(*) FROM DinnerPhoto WHERE uploader_id = @uploaderId AND created_at >= @dayStart AND created_at < @dayEnd)) AS daily`,
    { dinnerId, uploaderId, dayStart, dayEnd });
}

function insertPhoto(tx, { dinnerId, uploaderId, url, createdAt, dayStart, dayCount }) {
    const id = tx.insert('INSERT INTO DinnerPhoto (dinner_id, uploader_id, url, created_at) VALUES (?, ?, ?, ?)',
        [dinnerId, uploaderId, url, createdAt]);
    tx.run(`INSERT INTO DinnerPhotoUploadDay (uploader_id, day_start, count) VALUES (?, ?, ?)
        ON CONFLICT(uploader_id) DO UPDATE SET day_start = excluded.day_start, count = excluded.count`,
    [uploaderId, dayStart, dayCount]);
    return id;
}

function findPhoto(tx, dinnerId, id) {
    return tx.one('SELECT uploader_id, url FROM DinnerPhoto WHERE dinner_id = ? AND id = ?', [dinnerId, id]);
}

function deletePhoto(tx, id) {
    tx.run('DELETE FROM DinnerPhoto WHERE id = ?', [id]);
}

function dinnerPhotoUrls(tx, dinnerId) {
    return tx.all('SELECT url FROM DinnerPhoto WHERE dinner_id = ?', [dinnerId]).map(({ url }) => url);
}

function userDinnerPhotoUrls(tx, userId) {
    return tx.all('SELECT url FROM DinnerPhoto WHERE uploader_id = ?', [userId]).map(({ url }) => url);
}

function eachPhotoReference(tx, visit) {
    tx.each(`SELECT d.id AS dinner_id, d.title, p.id AS photo_id, p.url
        FROM DinnerPhoto p JOIN DinnerEvent d ON d.id = p.dinner_id`, visit);
}

module.exports = { findPlaceForDinners, placeDinnerCount, placeDinnerPage, visiblePhotoCount, photosForViewer, selectedPhotos,
    photoQuota, insertPhoto, findPhoto, deletePhoto, dinnerPhotoUrls, userDinnerPhotoUrls, eachPhotoReference };
