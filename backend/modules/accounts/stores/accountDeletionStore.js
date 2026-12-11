function deletionTarget(tx, id) {
    return tx.one('SELECT id, admin_level, avatar_url FROM User WHERE id = ?', [id]);
}

function accountsAtLevel(tx, level) {
    return tx.one('SELECT COUNT(*) AS count FROM User WHERE admin_level = ?', [level]).count;
}

function deleteAccount(tx, id) {
    return tx.one('DELETE FROM User WHERE id = ? RETURNING avatar_url', [id]);
}

module.exports = { deletionTarget, accountsAtLevel, deleteAccount };
