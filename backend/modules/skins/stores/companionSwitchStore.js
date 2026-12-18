function selectedCompanion(tx, userId) {
    return tx.one('SELECT companion_id FROM CompanionSelection WHERE user_id = ?', [userId])?.companion_id ?? null;
}

function insertSwitch(tx, { userId, from, to, atMs }) {
    return tx.insert(`INSERT INTO CompanionSwitch (user_id, from_companion_id, to_companion_id, switched_at_ms)
        VALUES (?, ?, ?, ?)`, [userId, from, to, atMs]);
}

function pruneSwitches(tx, userId, beforeMs) {
    return tx.run('DELETE FROM CompanionSwitch WHERE user_id = ? AND switched_at_ms < ?', [userId, beforeMs]);
}

function switchesAround(tx, userId, fromMs, toMs) {
    return tx.all(`SELECT * FROM (
            SELECT * FROM CompanionSwitch WHERE user_id = @userId AND switched_at_ms < @fromMs
            ORDER BY switched_at_ms DESC, id DESC LIMIT 1
        )
        UNION ALL
        SELECT * FROM CompanionSwitch WHERE user_id = @userId AND switched_at_ms BETWEEN @fromMs AND @toMs
        UNION ALL
        SELECT * FROM (
            SELECT * FROM CompanionSwitch WHERE user_id = @userId AND switched_at_ms > @toMs
            ORDER BY switched_at_ms, id LIMIT 1
        )
        ORDER BY switched_at_ms, id`, { userId, fromMs, toMs });
}

module.exports = { selectedCompanion, insertSwitch, pruneSwitches, switchesAround };
