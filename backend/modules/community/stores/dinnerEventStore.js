function findDinnerForViewer(tx, dinnerId, viewerId) {
    return tx.one(`SELECT d.id, d.title, d.start_time, d.place_name, d.place_id,
        d.creator_id, d.visibility, d.share_key, d.album_key, u.id AS viewer_id, u.is_banned, u.ban_expires,
        ${memberSql()} AS is_member FROM DinnerEvent d LEFT JOIN User u ON u.id = @viewerId WHERE d.id = @dinnerId`,
    { dinnerId, viewerId: viewerId ?? null });
}

function memberSql() {
    return `(d.creator_id = @viewerId OR EXISTS (
        SELECT 1 FROM DinnerParticipant dp WHERE dp.dinner_id = d.id AND dp.user_id = @viewerId
    ))`;
}

function visiblePlaceId(tx, id, name) {
    if (!Number.isSafeInteger(id) || id <= 0 || !name) return null;
    const place = tx.one("SELECT name FROM Place WHERE id = ? AND moderation_status = 'visible'", [id]);
    return place?.name?.trim() === name ? id : null;
}

function createDinner(tx, values) {
    return tx.insert(`INSERT INTO DinnerEvent
        (title, description, place_name, place_id, start_time, max_participants, creator_id,
         accept_proposals, visibility, share_key, album_key, qq_group, qq_group_link, updated_time)
        VALUES (@title, @description, @placeName, @placeId, @startTime, @maxParticipants, @creatorId,
                @acceptProposals, @visibility, @shareKey, @albumKey, @qqGroup, @qqGroupLink, CURRENT_TIMESTAMP)`, values);
}

function updateSchedule(tx, values) {
    tx.run(`UPDATE DinnerEvent SET place_name = @placeName, place_id = @placeId, start_time = @startTime,
        accept_proposals = @acceptProposals, visibility = @visibility, share_key = @shareKey, album_key = @albumKey,
        qq_group = @qqGroup, qq_group_link = @qqGroupLink, contact_info = @contactInfo, updated_time = CURRENT_TIMESTAMP
        WHERE id = @id`, values);
}

function updatePlace(tx, dinnerId, placeName, placeId) {
    tx.run('UPDATE DinnerEvent SET place_name = ?, place_id = ?, updated_time = CURRENT_TIMESTAMP WHERE id = ?',
        [placeName, placeId, dinnerId]);
}

function updateAlbumKey(tx, dinnerId, key) {
    tx.run('UPDATE DinnerEvent SET album_key = ?, updated_time = CURRENT_TIMESTAMP WHERE id = ?', [key, dinnerId]);
}

function deleteDinner(tx, id) {
    return tx.run('DELETE FROM DinnerEvent WHERE id = ?', [id]);
}

module.exports = { findDinnerForViewer, memberSql, visiblePlaceId, createDinner, updateSchedule, updatePlace, updateAlbumKey, deleteDinner };
