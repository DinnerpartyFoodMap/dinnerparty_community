function countRecentFeedback(tx, userId) {
    return tx.one("SELECT COUNT(*) AS n FROM UserFeedback WHERE user_id = ? AND created_time >= datetime('now', '-1 day')", [userId]).n;
}

function insertFeedback(tx, { userId, type, content, platform, appVersion, userAgent }) {
    return tx.insert(`INSERT INTO UserFeedback (user_id, type, content, platform, app_version, user_agent)
        VALUES (?, ?, ?, ?, ?, ?)`, [
        userId, type, content, platform, appVersion, userAgent
    ]);
}

function insertImage(tx, { id, feedbackId, position, data, width, height }) {
    return tx.run('INSERT INTO UserFeedbackImage (id, feedback_id, position, data, width, height) VALUES (?, ?, ?, ?, ?, ?)', [
        id, feedbackId, position, data, width, height
    ]);
}

function findFeedbackPage(tx, { status, type, limit, offset }) {
    const where = [];
    const params = [];
    if (status) {
        where.push('f.status = ?');
        params.push(status);
    }
    if (type) {
        where.push('f.type = ?');
        params.push(type);
    }
    const clause = where.length ? `WHERE ${where.join(' AND ')}` : '';
    const total = tx.one(`SELECT COUNT(*) AS n FROM UserFeedback f ${clause}`, params).n;
    const rows = tx.all(`SELECT f.id, f.user_id, f.type, f.content, f.platform, f.app_version, f.user_agent, f.status,
            f.created_time, f.handled_time, u.username, u.qq, h.username AS handler_username
        FROM UserFeedback f
        LEFT JOIN User u ON u.id = f.user_id
        LEFT JOIN User h ON h.id = f.handled_by
        ${clause} ORDER BY f.id DESC LIMIT ? OFFSET ?`, [...params, limit, offset]);
    return { rows, total };
}

function imagesByFeedbackId(tx, feedbackIds) {
    const images = new Map();
    for (const id of feedbackIds) {
        images.set(id, tx.all('SELECT id, width, height FROM UserFeedbackImage WHERE feedback_id = ? ORDER BY position', [id]));
    }
    return images;
}

function countByStatus(tx) {
    return tx.all('SELECT status, COUNT(*) AS n FROM UserFeedback GROUP BY status');
}

function findImage(tx, imageId) {
    return tx.one('SELECT data FROM UserFeedbackImage WHERE id = ?', [imageId]);
}

function findFeedback(tx, id) {
    return tx.one('SELECT id, user_id, type, status FROM UserFeedback WHERE id = ?', [id]);
}

function updateStatus(tx, { id, status, adminId }) {
    return tx.run(`UPDATE UserFeedback SET status = ?, handled_by = ?, handled_time = ${status === 'resolved' ? 'CURRENT_TIMESTAMP' : 'NULL'} WHERE id = ?`, [
        status, status === 'resolved' ? adminId : null, id
    ]);
}

function deleteFeedback(tx, id) {
    return tx.run('DELETE FROM UserFeedback WHERE id = ?', [id]);
}

module.exports = {
    countRecentFeedback,
    insertFeedback,
    insertImage,
    findFeedbackPage,
    imagesByFeedbackId,
    countByStatus,
    findImage,
    findFeedback,
    updateStatus,
    deleteFeedback
};
