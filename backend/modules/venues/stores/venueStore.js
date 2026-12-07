function findByExternalKey(tx, source, externalKey) {
    return tx.one('SELECT id, status, label, address, city FROM Venue WHERE source = ? AND external_key = ?', [source, externalKey]);
}

function updateVenueDetails(tx, id, { label, address, city }, now) {
    return tx.run(`UPDATE Venue SET label = ?, address = ?, city = ?, updated_time = ? WHERE id = ?`, [
        label, address, city, now, id
    ]);
}

function insertVenue(tx, source, { externalKey, label, address, city }) {
    return tx.insert(`INSERT INTO Venue (source, external_key, label, address, city) VALUES (?, ?, ?, ?, ?)`, [
        source, externalKey, label, address, city
    ]);
}

function listPendingVenues(tx) {
    return tx.all(`SELECT id, source, external_key, label, address, city, created_time
        FROM Venue WHERE status = 'pending' ORDER BY id`);
}

function findVenue(tx, id) {
    return tx.one('SELECT * FROM Venue WHERE id = ?', [id]);
}

function placePendingVenue(tx, { id, latitude, longitude, status, adminId, now }) {
    return tx.run(`UPDATE Venue SET latitude = ?, longitude = ?, status = ?, placed_by = ?, placed_time = ?
        WHERE id = ? AND status = 'pending'`, [
        latitude, longitude, status, adminId, now, id
    ]);
}

function ignorePendingVenue(tx, { id, status, note, adminId, now }) {
    return tx.run(`UPDATE Venue SET status = ?, note = ?, placed_by = ?, placed_time = ?
        WHERE id = ? AND status = 'pending'`, [
        status, note, adminId, now, id
    ]);
}

function findVenueLocation(tx, source, externalKey) {
    return tx.one('SELECT status, latitude, longitude FROM Venue WHERE source = ? AND external_key = ?', [source, externalKey]);
}

module.exports = {
    findByExternalKey,
    updateVenueDetails,
    insertVenue,
    listPendingVenues,
    findVenue,
    placePendingVenue,
    ignorePendingVenue,
    findVenueLocation
};
