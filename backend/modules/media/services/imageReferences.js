'use strict';

const storage = require('./imageStorage');
const logger = require('../../../infrastructure/logger');
const { clientFor } = require('../../../infrastructure/sqlClient');
const { eachPhotoReference } = require('../../community/stores/dinnerAlbumStore');
const moderation = require('../stores/imageModerationStore');

const IMAGE_FIELDS = ['exterior_images', 'menu_images'];

function readJson(value) {
    if (typeof value !== 'string') return value;
    try { return JSON.parse(value); } catch { return null; }
}

function imageList(value) {
    let list = value;
    for (let depth = 0; depth < 3 && typeof list === 'string'; depth += 1) list = readJson(list);
    return Array.isArray(list) ? list : [];
}

function referencedKeys(value) {
    return new Set(imageList(value).map(storage.objectKeyForUrl).filter(Boolean));
}

function withoutObject(value, key) {
    const list = imageList(value);
    const kept = list.filter((url) => storage.objectKeyForUrl(url) !== key);
    if (kept.length === list.length) return value;
    return typeof value === 'string' ? JSON.stringify(kept) : kept;
}

function isRemovedObject(key, tx = require('../../../infrastructure/database').client) {
    return Boolean(key && moderation.isRemovedObject(tx, key));
}

function filterRemovedImageUrls(urls) {
    const keys = referencedKeys(urls);
    let filtered = urls;
    for (const key of keys) {
        if (!isRemovedObject(key)) continue;
        filtered = withoutObject(filtered, key);
        logger.info('Removed image dropped from write', { event: 'media.removed_image_dropped', objectKey: key });
    }
    return filtered;
}

function append(map, key, entry) {
    if (!map.has(key)) map.set(key, []);
    map.get(key).push(entry);
}

function currentReferences(sql, keys = null) {
    const places = new Map();
    const avatars = new Map();
    const dinners = new Map();
    if (keys && !keys.size) return { places, avatars, dinners };
    for (const row of sql.prepare(`SELECT id, name, creator_id, created_time, exterior_images, menu_images FROM Place
        WHERE exterior_images IS NOT NULL OR menu_images IS NOT NULL`).iterate()) {
        const fieldsByKey = new Map();
        for (const field of IMAGE_FIELDS) {
            for (const key of referencedKeys(row[field])) if (!keys || keys.has(key)) append(fieldsByKey, key, field);
        }
        for (const [key, fields] of fieldsByKey) append(places, key, { row, fields });
    }
    for (const row of sql.prepare('SELECT id, username, avatar_url FROM User WHERE avatar_url IS NOT NULL ORDER BY id').iterate()) {
        const key = storage.objectKeyForUrl(row.avatar_url);
        if (key && (!keys || keys.has(key))) append(avatars, key, row);
    }
    const tx = clientFor(sql);
    eachPhotoReference(tx, row => {
        const key = storage.objectKeyForUrl(row.url);
        if (key && (!keys || keys.has(key))) append(dinners, key, { ...row, field: 'photo' });
    });
    return { places, avatars, dinners };
}

module.exports = { IMAGE_FIELDS, readJson, imageList, referencedKeys, withoutObject, isRemovedObject, filterRemovedImageUrls, currentReferences };
