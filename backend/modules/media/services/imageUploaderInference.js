'use strict';

const storage = require('./imageStorage');
const { IMAGE_FIELDS, readJson, referencedKeys } = require('./imageReferences');

const SOURCE_ORDER = ['creator_guess', 'request', 'revision', 'log_match', 'avatar_current', 'upload'];
const confirmed = new Set(['upload', 'avatar_current', 'log_match']);

function rowFor(objectKey, userId, source, data = {}) {
    return {
        object_key: objectKey, url: data.url || storage.publicUrlForKey(objectKey), user_id: userId,
        kind: storage.kindForObjectKey(objectKey), source, request_id: data.requestId ?? null,
        bytes: data.bytes ?? null, created_at_ms: data.at ?? null
    };
}

function timestamp(value) {
    if (typeof value !== 'string' || !value) return null;
    const parsed = Date.parse(/^\d{4}-\d\d-\d\d \d\d:\d\d:\d\d$/.test(value) ? `${value.replace(' ', 'T')}Z` : value);
    return Number.isFinite(parsed) ? parsed : null;
}

function inferFromHistory(sql, keys, refs) {
    const found = new Map();
    if (!keys.size) return found;
    const add = (key, userId, source, data) => {
        if (userId && keys.has(key) && !found.has(key)) found.set(key, rowFor(key, userId, source, data));
    };
    for (const row of sql.prepare(`SELECT author_id, changed_fields, before_state, after_state, recorded_at_ms FROM PlaceRevision
        WHERE author_id IS NOT NULL ORDER BY recorded_at_ms, rowid`).iterate()) {
        const fields = readJson(row.changed_fields);
        if (!Array.isArray(fields)) continue;
        const before = readJson(row.before_state);
        const after = readJson(row.after_state);
        // A transfer between the two image fields is still an existing reference.
        const previous = new Set(IMAGE_FIELDS.flatMap((field) => [...referencedKeys(before?.[field])]));
        for (const field of IMAGE_FIELDS) {
            if (!fields.includes(field)) continue;
            for (const key of referencedKeys(after?.[field])) {
                if (!previous.has(key)) add(key, row.author_id, 'revision', { at: row.recorded_at_ms });
            }
        }
        if (found.size === keys.size) return found;
    }
    for (const row of sql.prepare(`SELECT requester_id, proposed, submitted_at_ms, created_time FROM PlaceRequest
        WHERE requester_id IS NOT NULL ORDER BY COALESCE(submitted_at_ms, CAST(strftime('%s', created_time) AS INTEGER) * 1000), id`).iterate()) {
        const proposed = readJson(row.proposed);
        for (const field of IMAGE_FIELDS) {
            for (const key of referencedKeys(proposed?.[field])) add(key, row.requester_id, 'request', { at: row.submitted_at_ms ?? timestamp(row.created_time) });
        }
        if (found.size === keys.size) return found;
    }
    for (const key of keys) {
        const place = (refs.places.get(key) || []).map(({ row }) => row).filter((row) => row.creator_id)
            .sort((a, b) => (timestamp(a.created_time) ?? Infinity) - (timestamp(b.created_time) ?? Infinity) || a.id - b.id)[0];
        if (place) add(key, place.creator_id, 'creator_guess', { at: timestamp(place.created_time) });
    }
    return found;
}

function strengthFor(source) {
    return confirmed.has(source) ? 'confirmed' : 'clue';
}

module.exports = { SOURCE_ORDER, rowFor, inferFromHistory, strengthFor, timestamp };
