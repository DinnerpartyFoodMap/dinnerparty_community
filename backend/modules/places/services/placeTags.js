'use strict';

const { normalizeTagName, normalizeCategoryList, PLACE_CATEGORY_MAX_LENGTH } = require('./categoryMerges');
const { AVOID_TAG, EXPLORE_TAG } = require('../../ratings/services/ratingWarning');
const { CHAIN_TAG } = require('./chainTagText');

const SYSTEM_TAGS = new Set([AVOID_TAG, EXPLORE_TAG, CHAIN_TAG]);
const TAG_STATUSES = ['pending', 'public', 'search', 'merged', 'blocked'];
const MAX_TAG_TERMS = 10;
const PRIORITY = { menu: 1, tag: 2, admin: 3 };

function tagError(status, code, message, details = {}) {
    return Object.assign(new Error(message), { status, code, publicMessage: message, ...details });
}

function findTag(database, name) {
    return database.prepare('SELECT * FROM Category WHERE name = ? COLLATE NOCASE').get(name);
}

function writeSearchTerm(database, placeId, input, source, userId) {
    const { name, error } = normalizeTagName(input);
    if (error) throw tagError(400, 'invalid_tag', error);
    if (!Object.hasOwn(PRIORITY, source)) throw new TypeError('Invalid search term source');
    const write = () => {
        const existing = database.prepare('SELECT * FROM PlaceSearchTerm WHERE place_id = ? AND term = ?').get(placeId, name);
        if (existing?.removed_at && source !== 'admin') return { active: false };
        if (existing && !existing.removed_at && PRIORITY[existing.source] >= PRIORITY[source]) return { active: true };
        if (source === 'tag' && database.prepare(`
            SELECT COUNT(*) AS count FROM PlaceSearchTerm WHERE place_id = ? AND source = 'tag' AND removed_at IS NULL
        `).get(placeId).count >= MAX_TAG_TERMS) return { active: false, overflow: true };
        database.prepare(`
            INSERT INTO PlaceSearchTerm (place_id, term, source, created_by) VALUES (?, ?, ?, ?)
            ON CONFLICT(place_id, term) DO UPDATE SET source = excluded.source, created_by = excluded.created_by,
                created_at = CURRENT_TIMESTAMP, removed_at = NULL, removed_by = NULL
        `).run(placeId, name, source, userId ?? null);
        return { active: true, changed: true };
    };
    return database.inTransaction ? write() : database.transaction(write).immediate();
}

function publicTarget(database, row) {
    if (row?.status === 'public') return row.name;
    if (row?.status !== 'merged') return null;
    const target = database.prepare("SELECT name FROM Category WHERE id = ? AND status = 'public'").get(row.merge_target_id);
    if (!target) throw tagError(409, 'invalid_merge_target', '合并目标必须是公开标签');
    return target.name;
}

function publicTagNames(database, names) {
    return names.map((name) => publicTarget(database, findTag(database, name))).filter(Boolean);
}

/** Resolves a list after the place row exists, within the caller's write transaction. */
function resolveTagInput(database, placeId, value, userId) {
    if (!database.inTransaction) throw new Error('resolveTagInput requires a place write transaction');
    if (value != null && typeof value !== 'string') throw tagError(400, 'invalid_tag', '分类必须是字符串');
    const input = normalizeCategoryList(value);
    if (input.error) throw tagError(400, 'invalid_tag', input.error);
    const result = { value: '', names: [], terms: [], pending: [], blocked: [], overflow: [] };
    const publicNames = new Map();
    const terms = [];
    for (const name of input.names) {
        let row = findTag(database, name);
        if (!row) {
            database.prepare("INSERT INTO Category (name, status, created_by) VALUES (?, 'pending', ?)").run(name, userId ?? null);
            row = findTag(database, name);
        }
        switch (row.status) {
            case 'public':
            case 'merged': {
                const target = publicTarget(database, row);
                if (!publicNames.has(target.toLowerCase())) publicNames.set(target.toLowerCase(), target);
                if (row.status === 'merged' && row.keep_as_term) terms.push(row.name);
                break;
            }
            case 'search':
                terms.push(row.name);
                break;
            case 'blocked':
                result.blocked.push(row.name);
                break;
            case 'pending':
                database.prepare(`
                    INSERT OR IGNORE INTO PlaceTagSubmission (place_id, category_id, user_id) VALUES (?, ?, ?)
                `).run(placeId, row.id, userId ?? null);
                result.pending.push(row.name);
                break;
        }
    }
    result.names = [...publicNames.values()];
    result.value = result.names.join(', ');
    if (result.value.length > PLACE_CATEGORY_MAX_LENGTH) {
        throw tagError(400, 'category_too_long', `分类不能超过 ${PLACE_CATEGORY_MAX_LENGTH} 个字符`);
    }
    for (const name of terms) {
        if (publicNames.has(name.toLowerCase())) continue;
        const written = writeSearchTerm(database, placeId, name, 'tag', userId);
        if (written.active) result.terms.push(name);
        if (written.overflow) result.overflow.push(name);
    }
    return result;
}

function wakeTagConsumers(database) {
    require('./categoryMerges').invalidateCategoryAliases(database);
    require('../../discovery/services/searchFilter').invalidateKnownCategories(database);
    require('./placeList').invalidateListSnapshots();
    require('./placeMarkers').invalidateMarkerSnapshot();
    require('./placeTiles').invalidateTileSnapshot();
    require('../../discovery/services/searchProfiles').wakeSearchProfileWorker();
    require('../../preferences/services/tasteAxes').wakeTasteClassificationWorker();
    require('../../preferences/services/placeVectorService').wakeVectorRetryWorker();
    require('../../discovery/services/menuSearchTerms').wakeMenuTermWorker();
}

module.exports = { SYSTEM_TAGS, TAG_STATUSES, MAX_TAG_TERMS, tagError, findTag, publicTagNames, resolveTagInput, writeSearchTerm, wakeTagConsumers };
