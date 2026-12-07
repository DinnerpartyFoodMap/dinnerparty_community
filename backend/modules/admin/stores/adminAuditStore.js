function insertAudit(tx, { adminId, action, targetUserId, details, ip, requestId }) {
    return tx.insert(
        `INSERT INTO AdminAudit (admin_id, action, target_user_id, details, ip, request_id)
         VALUES (?, ?, ?, ?, ?, ?)`,
        [adminId, action, targetUserId, details, ip, requestId]
    );
}

module.exports = { insertAudit };
