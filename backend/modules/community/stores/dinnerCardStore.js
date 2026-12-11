function findCard(tx, dinnerId) {
    return tx.one('SELECT style, title, description, background_photo_ids FROM DinnerCard WHERE dinner_id = ?', [dinnerId]);
}

function publicPlaceImages(tx, placeId) {
    return tx.one("SELECT exterior_images FROM Place WHERE id = ? AND moderation_status = 'visible'", [placeId])?.exterior_images;
}

function saveCard(tx, values) {
    tx.run(`INSERT INTO DinnerCard (dinner_id, style, title, description, background_photo_ids, updated_by, updated_at)
        VALUES (@dinnerId, @style, @title, @description, @backgroundPhotoIds, @updatedBy, @updatedAt)
        ON CONFLICT(dinner_id) DO UPDATE SET style = excluded.style, title = excluded.title,
            description = excluded.description,
            background_photo_ids = COALESCE(excluded.background_photo_ids, DinnerCard.background_photo_ids),
            updated_by = excluded.updated_by, updated_at = excluded.updated_at`, values);
}

module.exports = { findCard, publicPlaceImages, saveCard };
