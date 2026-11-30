const express = require('express');
const { db } = require('../../../infrastructure/database');
const { requireAuth } = require('../../accounts/middleware/auth');
const { getCategoryAliases, normalizeTagName } = require('../services/categoryMerges');
const { findTag } = require('../services/placeTags');

const router = express.Router();
const database = db._raw;

function normalizeMatchValue(value) {
    return String(value || '')
        .normalize('NFKC')
        .toLocaleLowerCase()
        .replace(/[\s·•_\-—()（）/\\]+/g, '');
}

function getEditDistance(leftValue, rightValue) {
    const left = Array.from(leftValue);
    const right = Array.from(rightValue);
    const previous = right.map((_, index) => index + 1);
    previous.unshift(0);

    for (let leftIndex = 1; leftIndex <= left.length; leftIndex += 1) {
        const current = [leftIndex];
        for (let rightIndex = 1; rightIndex <= right.length; rightIndex += 1) {
            const substitutionCost = left[leftIndex - 1] === right[rightIndex - 1] ? 0 : 1;
            current[rightIndex] = Math.min(
                current[rightIndex - 1] + 1,
                previous[rightIndex] + 1,
                previous[rightIndex - 1] + substitutionCost
            );
        }
        previous.splice(0, previous.length, ...current);
    }
    return previous[right.length];
}

function areSimilarCategories(leftName, rightName) {
    const left = normalizeMatchValue(leftName);
    const right = normalizeMatchValue(rightName);
    if (!left || !right || left === right) return false;

    const leftLength = Array.from(left).length;
    const rightLength = Array.from(right).length;
    if (Math.min(leftLength, rightLength) >= 2 && (left.includes(right) || right.includes(left))) {
        return true;
    }

    return Math.max(leftLength, rightLength) >= 2 && getEditDistance(left, right) <= 1;
}

const FIELDS = 'id, name, is_common, sort_order, created_by, created_time';
const publicRows = () => database.prepare(`SELECT ${FIELDS} FROM Category WHERE status = 'public'
    ORDER BY is_common DESC, sort_order ASC, name COLLATE NOCASE ASC`).all();
const serialize = (row) => ({ ...row, is_common: Boolean(row.is_common) });

router.get('/', (req, res) => res.json(publicRows().map(serialize)));
router.get('/aliases', (req, res) => res.json(getCategoryAliases(database)));

router.post('/', requireAuth, (req, res) => {
    const normalized = normalizeTagName(req.body?.name);
    if (normalized.error) return res.status(400).json({ error: normalized.error, code: 'invalid_tag' });
    const { name } = normalized;
    try {
        const outcome = database.transaction(() => {
            const categories = publicRows();
            const exact = findTag(database, name) || categories.find((row) => normalizeMatchValue(row.name) === normalizeMatchValue(name));
            const status = exact?.status ?? 'public';
            if (exact) {
                if (status === 'blocked') return { http: 400, body: { code: 'blocked_tag', error: `「${exact.name}」暂不支持设为标签` } };
                const row = database.prepare(`SELECT ${FIELDS} FROM Category WHERE id = ?`).get(status === 'merged' ? exact.merge_target_id : exact.id);
                return { http: 200, body: {
                    ...serialize(row), status, created: false,
                    ...(status === 'merged' ? { source_name: exact.name } : {})
                } };
            }

            const similar = categories.filter((row) => areSimilarCategories(row.name, name)).slice(0, 5).map(serialize);
            if (similar.length && req.body?.allow_similar !== true) {
                return { http: 409, body: { code: 'similar_tag', error: '检测到相似分类，请确认后再创建', similar_categories: similar } };
            }
            const inserted = database.prepare("INSERT INTO Category (name, status, created_by) VALUES (?, 'pending', ?)").run(name, req.user.id);
            const row = database.prepare(`SELECT ${FIELDS} FROM Category WHERE id = ?`).get(inserted.lastInsertRowid);
            return { http: 201, body: { ...serialize(row), status: 'pending', created: true } };
        }).immediate();
        return res.status(outcome.http).json(outcome.body);
    } catch (error) {
        res.locals.unhandledError = error;
        return res.status(500).json({ code: 'tag_operation_failed', error: '分类创建失败，请稍后重试' });
    }
});

module.exports = router;
