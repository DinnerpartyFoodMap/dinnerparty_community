'use strict';

const router = require('express').Router();
const { db } = require('../../../infrastructure/database');
const requireAdmin = require('../middleware/adminAuth');
const { requireAuthWithCode } = require('../../accounts/middleware/auth');
const { insertAdminAction } = require('../services/adminAudit');
const { normalizeTagName, parseCategoryNames } = require('../../places/services/categoryMerges');
const { SYSTEM_TAGS, TAG_STATUSES, tagError, findTag, writeSearchTerm, wakeTagConsumers } = require('../../places/services/placeTags');
const { requireTag, validateAxes, tagUsage, applyTagDecision } = require('../../places/services/tagDecisions');

const database = db._raw;
const PAGE_SIZE = 30;
const pageNumber = (query) => Math.min(1_000_000, Math.max(1, Number.parseInt(query.page, 10) || 1));
const queryText = (query) => String(query.q ?? '').trim().slice(0, 80);
const slicePage = (items, page) => items.slice((page - 1) * PAGE_SIZE, page * PAGE_SIZE);
const guards = [requireAuthWithCode, requireAdmin('manage_tags', { codedErrors: true })];

function endpoint(action, handler) {
    return [...guards, (req, res) => {
        res.set('Cache-Control', 'private, no-store');
        const audit = action ? (details) => insertAdminAction(req.user.id, action, null, JSON.stringify(details)) : undefined;
        try {
            const result = handler(req, audit);
            res.status(result.httpStatus ?? 200).json(result.body ?? result);
        } catch (error) {
            if (!error.status) res.locals.unhandledError = error;
            res.status(error.status ?? 500).json({
                error: error.publicMessage ?? '标签操作失败，请稍后重试',
                code: error.code && error.status ? error.code : 'tag_operation_failed',
                ...(error.currentStatus ? { status: error.currentStatus } : {})
            });
        }
    }];
}

function readName(value) {
    const { name, error } = normalizeTagName(value);
    if (error) throw tagError(400, 'invalid_tag', error);
    return name;
}

function commonValue(value) {
    if (typeof value !== 'boolean' && value !== 0 && value !== 1) throw tagError(400, 'invalid_is_common', '常用标签选项无效');
    return Number(value);
}

function serialize(row) {
    const target = row.merge_target_id == null ? null : requireTag(database, row.merge_target_id);
    return {
        id: row.id, name: row.name, status: row.status, system: SYSTEM_TAGS.has(row.name),
        merge_target: target && { id: target.id, name: target.name }, keep_as_term: Boolean(row.keep_as_term),
        axes: row.axes === null ? null : JSON.parse(row.axes), is_common: Boolean(row.is_common),
        sort_order: row.sort_order, created_time: row.created_time, reviewed_by: row.reviewed_by, reviewed_at: row.reviewed_at
    };
}

const placeSample = ({ id, name, moderation_status }) => ({ place_id: id, name, moderation_status });

router.get('/tags', ...endpoint(null, (req) => {
    const page = pageNumber(req.query);
    const q = queryText(req.query).toLowerCase();
    const { status } = req.query;
    if (status && !TAG_STATUSES.includes(status)) throw tagError(400, 'invalid_status', '标签状态无效');
    const order = status === 'pending'
        ? '(SELECT count(*) FROM PlaceTagSubmission s WHERE s.category_id = c.id) DESC, name COLLATE NOCASE'
        : 'is_common DESC, sort_order ASC, name COLLATE NOCASE';
    const tags = database.prepare(`SELECT c.* FROM Category c ORDER BY ${order}`).all();
    const counts = Object.fromEntries(TAG_STATUSES.map((state) => [state, 0]));
    for (const tag of tags) counts[tag.status]++;
    const places = database.prepare('SELECT id, name, category, moderation_status FROM Place ORDER BY id DESC').all();
    const matches = tags.filter((tag) => (!status || tag.status === status) && tag.name.toLowerCase().includes(q));
    const items = slicePage(matches, page).map((tag) => {
        const { publicPlaces, terms, submissions } = tagUsage(database, tag, places);
        const termPlaces = places.filter(({ id, category }) => terms.has(id) && !terms.get(id).removed_at
            && !parseCategoryNames(category).some((name) => name.toLowerCase() === tag.name.toLowerCase()));
        const used = tag.status === 'public' ? publicPlaces : tag.status === 'pending'
            ? places.filter(({ id }) => submissions.has(id)) : termPlaces;
        const item = { ...serialize(tag), count: used.length, samples: used.slice(0, 3).map(placeSample) };
        if (tag.status === 'pending') {
            const select = database.prepare('SELECT id AS user_id, username FROM User WHERE id = ?');
            const ids = [...new Set([...submissions.values()].map(({ user_id }) => user_id).filter(Boolean))];
            item.submitters = ids.map((id) => select.get(id)).filter(Boolean).slice(0, 3);
        }
        return item;
    });
    return { counts, total: matches.length, page, page_size: PAGE_SIZE, items };
}));

router.post('/tags', ...endpoint('tag-create', (req, audit) => {
    const { axes, is_common = false } = req.body ?? {};
    const name = readName(req.body?.name);
    const row = database.transaction(() => {
        const existing = findTag(database, name);
        if (existing) throw tagError(409, 'tag_exists', '标签已存在', { currentStatus: existing.status });
        if (axes === undefined) throw tagError(400, 'axes_required', '请设置口味轴，可提交空数组');
        const result = database.prepare(`
            INSERT INTO Category (name, axes, is_common, created_by, reviewed_by, reviewed_at)
            VALUES (?, ?, ?, ?, ?, CURRENT_TIMESTAMP)
        `).run(name, validateAxes(axes), commonValue(is_common), req.user.id, req.user.id);
        audit({ name, axes, is_common, tag_id: Number(result.lastInsertRowid) });
        return requireTag(database, result.lastInsertRowid);
    }).immediate();
    wakeTagConsumers(database);
    return { httpStatus: 201, body: serialize(row) };
}));

router.post('/tags/:id/preview', ...endpoint(null, (req) => (
    applyTagDecision(database, req.params.id, req.body ?? {}, { preview: true })
)));

router.post('/tags/:id/decision', ...endpoint('tag-decision', (req, audit) => {
    const result = applyTagDecision(database, req.params.id, req.body ?? {}, { actor: req.user.id, audit });
    wakeTagConsumers(database);
    return result;
}));

router.put('/tags/:id', ...endpoint('tag-update', (req, audit) => {
    const { axes, is_common, sort_order } = req.body ?? {};
    const row = database.transaction(() => {
        const tag = requireTag(database, req.params.id);
        if (sort_order !== undefined && !Number.isSafeInteger(sort_order)) throw tagError(400, 'invalid_sort_order', '排序值必须是整数');
        if (axes === undefined && is_common === undefined && sort_order === undefined) throw tagError(400, 'empty_tag_update', '请提供要修改的字段');
        database.prepare('UPDATE Category SET axes = ?, is_common = ?, sort_order = ? WHERE id = ?')
            .run(axes === undefined ? tag.axes : validateAxes(axes), is_common === undefined ? tag.is_common : commonValue(is_common), sort_order ?? tag.sort_order, tag.id);
        audit({ tag_id: tag.id, axes, is_common, sort_order });
        return requireTag(database, tag.id);
    }).immediate();
    wakeTagConsumers(database);
    return serialize(row);
}));

function requirePlace(id) {
    const place = database.prepare('SELECT id, name, category, moderation_status FROM Place WHERE id = ?').get(id);
    if (!place) throw tagError(404, 'place_not_found', '地点不存在');
    return place;
}

router.get('/search-terms', ...endpoint(null, (req) => {
    const q = queryText(req.query).toLowerCase();
    const page = pageNumber(req.query);
    const rows = database.prepare(`SELECT s.term, p.id, p.name, p.category, p.moderation_status FROM PlaceSearchTerm s
        JOIN Place p ON p.id = s.place_id WHERE s.removed_at IS NULL AND instr(lower(s.term), ?) > 0 ORDER BY s.term COLLATE NOCASE, p.id DESC`).all(q);
    const byTerm = new Map();
    for (const row of rows) {
        const key = row.term.toLowerCase();
        if (parseCategoryNames(row.category).some((name) => name.toLowerCase() === key)) continue;
        if (!byTerm.has(key)) byTerm.set(key, { term: row.term, count: 0, places: [] });
        const item = byTerm.get(key);
        item.count++;
        item.places.push(placeSample(row));
    }
    const items = [...byTerm.values()];
    return { total: items.length, page, page_size: PAGE_SIZE, items: slicePage(items, page) };
}));

router.get('/places/:id/search-terms', ...endpoint(null, (req) => {
    const place = requirePlace(req.params.id);
    const terms = database.prepare('SELECT * FROM PlaceSearchTerm WHERE place_id = ? ORDER BY term COLLATE NOCASE').all(place.id);
    return { items: terms };
}));

router.post('/places/:id/search-terms', ...endpoint('search-term-add', (req, audit) => {
    const term = readName(req.body?.term);
    const row = database.transaction(() => {
        const place = requirePlace(req.params.id);
        writeSearchTerm(database, place.id, term, 'admin', req.user.id);
        audit({ place_id: place.id, term });
        return database.prepare('SELECT * FROM PlaceSearchTerm WHERE place_id = ? AND term = ?').get(place.id, term);
    }).immediate();
    wakeTagConsumers(database);
    return row;
}));

router.delete('/places/:id/search-terms/:term', ...endpoint('search-term-delete', (req, audit) => {
    const term = readName(req.params.term);
    database.transaction(() => {
        const place = requirePlace(req.params.id);
        const row = database.prepare('SELECT removed_at FROM PlaceSearchTerm WHERE place_id = ? AND term = ?').get(place.id, term);
        if (!row) throw tagError(404, 'term_not_found', '搜索词不存在');
        if (!row.removed_at) database.prepare('UPDATE PlaceSearchTerm SET removed_at = CURRENT_TIMESTAMP, removed_by = ? WHERE place_id = ? AND term = ?')
            .run(req.user.id, place.id, term);
        audit({ place_id: place.id, term });
    }).immediate();
    wakeTagConsumers(database);
    return { removed: true };
}));

module.exports = router;
