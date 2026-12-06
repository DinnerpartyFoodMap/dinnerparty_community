'use strict';

// Independent acceptance tests for the two-layer tag / search-term feature.
//
// This file is deliberately separate from the implementation's own test. It uses
// only a throw-away SQLite database (DB_FILE), fake model/numeric services and a
// small home-grown runner so every case is reported even when one fails.
//
// Areas covered here:
//   - public category / alias catalog and POST /categories outcomes
//   - the four write surfaces implemented in this module (web create, web edit,
//     moderation-request approval, public-diary markers, chain worker, QQ draft)
//   - saved tag fields, source priority, the 10-term cap and soft deletion
//   - GET /places/:id/tag-info and the public projections
//   - admin permission matrix, preview/decision invariants, alias flattening,
//     audit behaviour and taste-axis status
//   - fast search weights, stopwords and hidden material
//   - unchanged AI inputs when a place has no search terms

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createHash, randomUUID } = require('node:crypto');
const express = require('express');
const jwt = require('jsonwebtoken');

const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'place-tags-independent-'));
const file = path.join(directory, 'test.sqlite');
process.env.DB_FILE = file;
process.env.LOG_TO_CONSOLE = 'false';
process.env.LOG_TO_FILE = 'false';
process.env.PLACE_MODERATION_ENABLED = 'false';
process.env.DEEPSEEK_API_KEY = '';
process.env.SILICONFLOW_API_KEY = '';
process.env.ANTI_SCRAPE_MODE = 'off';
process.env.RATING_ESTIMATE_MODE = 'off';
process.env.RATING_PREDICTION_MODE = 'off';
process.env.RATING_LIST_RANK_MODE = 'off';
process.env.RATING_RANDOM_RANK_MODE = 'off';
process.env.MENU_TERM_WORKER = 'false';
process.env.JWT_SECRET = 'independent-place-tags-secret-0123456789abcdef';
process.env.AMAP_WEB_SERVICE_KEY = '';
delete process.env.NUMERIC_ALGORITHM_SERVICE_URL;
delete process.env.NUMERIC_ALGORITHM_SERVICE_TOKEN;

require.cache[require.resolve('../../infrastructure/redis')] = { exports: { isReady: () => false } };

const { db, init } = require('../../infrastructure/database');
const sql = db._raw;

// The rating summaries are not relevant here; a deterministic local stand-in
// keeps the HTTP paths independent of the private calculation service.
require('../../infrastructure/numericAlgorithmClient').compute = async (_name, input) => ({
    summaries: (input.place_ids || []).map((id) => ({
        place_id: id, count: 0, average: null, tier: null, distribution: { 1: 0, 2: 0, 3: 0, 4: 0 }
    }))
});

const { SYSTEM_TAGS, writeSearchTerm, resolveTagInput, findTag, MAX_TAG_TERMS } = require('../../modules/places/services/placeTags');
const { applyTagDecision } = require('../../modules/places/services/tagDecisions');
const { initPlaceTagSchema } = require('../../modules/places/services/placeTagSchema');
const { invalidateCategoryAliases, parseCategoryNames } = require('../../modules/places/services/categoryMerges');
const { fastSearch } = require('../../modules/discovery/services/placeSearch');
const { searchMaterial } = require('../../modules/discovery/services/placeSearchMaterial');
const { profileInput, searchProfileInputHash } = require('../../modules/discovery/services/searchProfiles');
const vectors = require('../../modules/preferences/services/placeVectorService');
const taste = require('../../modules/preferences/services/tasteAxes');
const { recommendedPlacePayload } = require('../../infrastructure/aiClients');

const USER = {
    owner: 'user-owner', other: 'user-other', admin: 'user-admin', youmu: 'user-youmu', komachi: 'user-komachi'
};
const baseUsers = () => {
    sql.prepare("INSERT OR REPLACE INTO User(id, username, password, admin_level, qq) VALUES (?, ?, 'x', NULL, NULL)")
        .run(USER.owner, 'independent-owner');
    sql.prepare("INSERT OR REPLACE INTO User(id, username, password, admin_level, qq) VALUES (?, ?, 'x', NULL, NULL)")
        .run(USER.other, 'independent-other');
    sql.prepare("INSERT OR REPLACE INTO User(id, username, password, admin_level, qq) VALUES (?, ?, 'x', 'YUYUKO', NULL)")
        .run(USER.admin, 'independent-admin');
    sql.prepare("INSERT OR REPLACE INTO User(id, username, password, admin_level, qq) VALUES (?, ?, 'x', 'YOUMU', NULL)")
        .run(USER.youmu, 'independent-youmu');
    sql.prepare("INSERT OR REPLACE INTO User(id, username, password, admin_level, qq) VALUES (?, ?, 'x', 'KOMACHI', NULL)")
        .run(USER.komachi, 'independent-komachi');
};

function resetWorld() {
    sql.pragma('foreign_keys = OFF');
    try {
        sql.exec(`
            DELETE FROM PlaceSearchTerm;
            DELETE FROM PlaceTagSubmission;
            DELETE FROM PlaceCheckInRequest;
            DELETE FROM PlaceCheckInPhoto;
            DELETE FROM PlaceCheckIn;
            DELETE FROM PlaceRequest;
            DELETE FROM PlaceRatingEvent;
            DELETE FROM PlaceRating;
            DELETE FROM PlaceRatingSummary;
            DELETE FROM RatingSummaryState;
            DELETE FROM PlaceSearchProfile;
            DELETE FROM PlaceTasteClass;
            DELETE FROM PlaceMenuTermJob;
            DELETE FROM MenuTermWorkerState;
            DELETE FROM PlaceChainCheck;
            DELETE FROM PlaceExternalIdentity;
            DELETE FROM PlaceDiaryExcerpt;
            DELETE FROM PlaceRegion;
            DELETE FROM Place;
            DELETE FROM Category;
            DELETE FROM AdminAudit;
            DELETE FROM QQBotSubmission;
            DELETE FROM QQBotDraft;
            DELETE FROM TagMigrationLog;
            DELETE FROM User;
        `);
        sql.exec(`DELETE FROM TasteClassifierState`);
    } finally {
        sql.pragma('foreign_keys = ON');
    }
    sql.prepare('INSERT INTO TasteClassifierState(id) VALUES (1)').run();
    for (const name of SYSTEM_TAGS) sql.prepare('INSERT INTO Category(name) VALUES (?)').run(name);
    baseUsers();
    invalidateCategoryAliases(sql);
    require('../../modules/discovery/services/searchFilter').invalidateKnownCategories(sql);
    require('../../modules/places/services/placeList').invalidateListSnapshots();
    require('../../modules/places/services/placeMarkers').invalidateMarkerSnapshot();
    require('../../modules/places/services/placeTiles').invalidateTileSnapshot();
}

function seedTag(name, status = 'public', options = {}) {
    const {
        axes = null, isCommon = 0, sortOrder = 1000, keep = 0, target = null, createdBy = null
    } = options;
    const info = sql.prepare(`INSERT INTO Category(name, status, axes, is_common, sort_order, keep_as_term, merge_target_id, created_by)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?)`).run(
        name, status, axes === null ? null : JSON.stringify(axes), isCommon ? 1 : 0, sortOrder, keep ? 1 : 0,
        target == null ? null : (typeof target === 'number' ? target : target.id), createdBy
    );
    invalidateCategoryAliases(sql);
    return Number(info.lastInsertRowid);
}

function directPlace(name, category, options = {}) {
    const {
        description = '一间用于验收标签功能的小店，招牌菜每天现做。', status = 'visible',
        creator = USER.owner, updatedBy = USER.owner, lat = 23.1, lng = 113.1, menuImages = null,
        updatedTime = '2026-01-01 00:00:00'
    } = options;
    return Number(sql.prepare(`INSERT INTO Place(name, description, category, latitude, longitude, creator_id, updated_by,
        updated_time, moderation_status, menu_images) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
        .run(name, description, category, lat, lng, creator, updatedBy, updatedTime, status,
            menuImages ? JSON.stringify(menuImages) : null).lastInsertRowid);
}

const placeRow = (id) => sql.prepare('SELECT * FROM Place WHERE id = ?').get(id);
const termRow = (placeId, term) => sql.prepare('SELECT * FROM PlaceSearchTerm WHERE place_id = ? AND term = ?').get(placeId, term);
const submissionRows = (placeId) => sql.prepare(`SELECT c.name, s.user_id FROM PlaceTagSubmission s
    JOIN Category c ON c.id = s.category_id WHERE s.place_id = ? ORDER BY c.name`).all(placeId);
const auditCount = () => sql.prepare('SELECT COUNT(*) AS count FROM AdminAudit').get().count;
const digest = (algorithm, value) => createHash(algorithm).update(value).digest('hex');

const outcomes = [];
async function test(name, fn) {
    resetWorld();
    try {
        await fn();
        outcomes.push({ name, ok: true });
        console.log(`PASS ${name}`);
    } catch (error) {
        outcomes.push({ name, ok: false, error });
        console.error(`FAIL ${name}\n  ${(error && error.stack) || error}`);
    }
}

let server;
let baseUrl;
const tokenFor = (id) => jwt.sign({ id }, process.env.JWT_SECRET, { algorithm: 'HS256' });

async function request(pathname, { method = 'GET', user, body, rawBody, headers = {} } = {}) {
    const response = await fetch(baseUrl + pathname, {
        method,
        headers: {
            ...(body !== undefined || rawBody !== undefined ? { 'Content-Type': 'application/json' } : {}),
            ...(user ? { Authorization: `Bearer ${tokenFor(user)}` } : {}),
            ...headers
        },
        ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
        ...(rawBody !== undefined ? { body: rawBody } : {})
    });
    const text = await response.text();
    let data = null;
    try { data = JSON.parse(text); } catch { data = text; }
    return { status: response.status, data, headers: response.headers, text };
}

async function expectStatus(pathname, options, status) {
    const response = await request(pathname, options);
    assert.equal(response.status, status, `${options?.method || 'GET'} ${pathname} -> ${response.status}: ${JSON.stringify(response.data)}`);
    return response;
}

function tagFields(row) {
    return Object.fromEntries(Object.entries(row).filter(([key]) => key.startsWith('tag_')));
}

function seedPlacesForPublicCheck() {
    const visible = directPlace('公开店', '快餐', { description: '这里的招牌菜每天现做，午市人很多。' });
    writeSearchTerm(sql, visible, '隐藏菜名', 'tag', USER.owner);
    writeSearchTerm(sql, visible, '菜单暗号', 'menu', null);
    return visible;
}

// ---------------------------------------------------------------------------
// Cases
// ---------------------------------------------------------------------------

async function verifyCatalog() {
    const target = seedTag('公开面馆', 'public', { isCommon: 1, sortOrder: 1 });
    seedTag('待审面馆', 'pending');
    seedTag('只搜面馆', 'search');
    seedTag('屏蔽面馆', 'blocked');
    const alias = seedTag('老面馆', 'merged', { target, keep: 1 });
    seedTag('坏别名', 'merged', { target: seedTag('另一个待审', 'pending') });

    const categories = await expectStatus('/categories', {}, 200);
    assert.ok(Array.isArray(categories.data));
    assert.deepEqual(categories.data.map((row) => row.name), ['公开面馆', '待探索', '连锁店', '避雷']);
    assert.deepEqual(Object.keys(categories.data[0]).sort(),
        ['created_by', 'created_time', 'id', 'is_common', 'name', 'sort_order']);
    assert.equal(categories.data[0].is_common, true);
    for (const hidden of ['待审面馆', '只搜面馆', '屏蔽面馆', '老面馆']) {
        assert.ok(!categories.data.some((row) => row.name === hidden));
    }

    const aliases = await expectStatus('/categories/aliases', {}, 200);
    assert.deepEqual(aliases.data, [{ name: '老面馆', target: '公开面馆' }]);
    assert.match(aliases.headers.get('cache-control') || '', /public/);
    assert.match(aliases.headers.get('cache-control') || '', /s-maxage/);
    assert.equal(aliases.headers.get('access-control-allow-origin'), '*');
    assert.ok(alias);
}

async function verifyCategoryCreationOutcomes() {
    const publicId = seedTag('公开菜系', 'public', { isCommon: 1 });
    seedTag('只作搜索', 'search');
    seedTag('等待审核', 'pending');
    const target = seedTag('合并目标', 'public');
    seedTag('旧名字', 'merged', { target, keep: 0 });
    seedTag('屏蔽名字', 'blocked');

    const pub = await expectStatus('/categories', { method: 'POST', user: USER.owner, body: { name: '公开菜系' } }, 200);
    assert.equal(pub.data.status, 'public');
    assert.equal(pub.data.created, false);
    assert.equal(pub.data.id, publicId);
    assert.equal(pub.data.is_common, true);

    const search = await expectStatus('/categories', { method: 'POST', user: USER.owner, body: { name: '只作搜索' } }, 200);
    assert.equal(search.data.status, 'search');
    assert.equal(search.data.name, '只作搜索');

    const pending = await expectStatus('/categories', { method: 'POST', user: USER.owner, body: { name: '等待审核' } }, 200);
    assert.equal(pending.data.status, 'pending');

    const merged = await expectStatus('/categories', { method: 'POST', user: USER.owner, body: { name: '旧名字' } }, 200);
    assert.equal(merged.data.status, 'merged');
    assert.equal(merged.data.source_name, '旧名字');
    assert.equal(merged.data.name, '合并目标');
    assert.equal(merged.data.id, target);

    const blocked = await expectStatus('/categories', { method: 'POST', user: USER.owner, body: { name: '屏蔽名字' } }, 400);
    assert.equal(blocked.data.code, 'blocked_tag');

    await expectStatus('/categories', { method: 'POST', body: { name: '游客新词' } }, 401);
    await expectStatus('/categories', { method: 'POST', user: USER.owner, body: { name: 'a,b' } }, 400);

    // A new word which is similar to a public tag needs an explicit confirmation.
    const similar = await expectStatus('/categories', { method: 'POST', user: USER.owner, body: { name: '公开菜' } }, 409);
    assert.equal(similar.data.code, 'similar_tag');
    assert.ok(similar.data.similar_categories.some((row) => row.name === '公开菜系'));
    const accepted = await expectStatus('/categories', {
        method: 'POST', user: USER.owner, body: { name: '公开菜', allow_similar: true }
    }, 201);
    assert.equal(accepted.data.status, 'pending');
    assert.equal(accepted.data.created, true);

    // Unrelated new words are created immediately (as pending) and are not public.
    const independent = await expectStatus('/categories', {
        method: 'POST', user: USER.owner, body: { name: '独立新词' }
    }, 201);
    assert.equal(independent.data.status, 'pending');
    assert.ok(!(await expectStatus('/categories', {}, 200)).data.some((row) => row.name === '独立新词'));

    const repeat = await expectStatus('/categories', {
        method: 'POST', user: USER.owner, body: { name: '独立新词' }
    }, 200);
    assert.equal(repeat.data.status, 'pending');
    assert.equal(repeat.data.created, false);
    assert.equal(sql.prepare("SELECT COUNT(*) AS count FROM Category WHERE name = '独立新词'").get().count, 1);
}

async function verifyConcurrentCategoryCreation() {
    const responses = await Promise.all(Array.from({ length: 6 }, () => request('/categories', {
        method: 'POST', user: USER.owner, body: { name: '并发新词' }
    })));
    assert.ok(responses.every((response) => response.status === 200 || response.status === 201));
    assert.equal(responses.filter((response) => response.status === 201).length, 1);
    assert.equal(responses.filter((response) => response.status === 200).length, 5);
    assert.ok(responses.every((response) => response.data.status === 'pending'));
    assert.equal(sql.prepare("SELECT COUNT(*) AS count FROM Category WHERE name = '并发新词'").get().count, 1);
}

async function verifyCreateWithMixedTags() {
    seedTag('快餐');
    const target = seedTag('家常菜');
    seedTag('老字号', 'merged', { target, keep: 1 });
    seedTag('不再使用', 'merged', { target, keep: 0 });
    seedTag('隐藏招牌', 'search');
    seedTag('屏蔽词', 'blocked');
    seedTag('新词待审', 'pending');

    const response = await expectStatus('/places', {
        method: 'POST', user: USER.owner, body: {
            name: '混合标签店', latitude: 23.2, longitude: 113.2,
            description: '招牌菜每天现做，午市和晚市都可以点单。',
            category: '快餐, 老字号, 不再使用, 隐藏招牌, 屏蔽词, 新词待审, 快餐'
        }
    }, 200);
    const id = response.data.id;
    assert.equal(placeRow(id).category, '快餐, 家常菜');
    assert.deepEqual(tagFields(response.data), {
        tag_pending: ['新词待审'], tag_blocked: ['屏蔽词'], tag_terms: ['老字号', '隐藏招牌']
    });
    assert.equal(termRow(id, '老字号').source, 'tag');
    assert.equal(termRow(id, '隐藏招牌').source, 'tag');
    assert.equal(termRow(id, '不再使用'), undefined);
    assert.deepEqual(submissionRows(id), [{ name: '新词待审', user_id: USER.owner }]);

    const detail = await expectStatus(`/places/${id}`, {}, 200);
    assert.equal(detail.data.category, '快餐, 家常菜');
    assert.ok(!JSON.stringify(detail.data).includes('隐藏招牌'));
    assert.ok(!JSON.stringify(detail.data).includes('老字号'));
    const nearby = await expectStatus('/places/nearby?minLng=112.9&minLat=22.9&maxLng=113.3&maxLat=23.3', {}, 200);
    assert.ok(!JSON.stringify(nearby.data).includes('隐藏招牌'));
    const share = await request(`/p/${id}`);
    assert.equal(share.status, 200);
    assert.ok(!share.text.includes('隐藏招牌'));
    assert.doesNotMatch(JSON.stringify(require('../../modules/places/services/placeMarkers').buildSnapshotBody(sql)), /隐藏招牌|老字号/);
    const tiles = require('../../modules/places/services/placeTiles').tileSnapshot({ database: sql });
    for (const { json } of tiles.files.values()) assert.doesNotMatch(json, /隐藏招牌|老字号/);
}

async function verifySavedTagFields() {
    seedTag('快餐');
    const response = await expectStatus('/places', {
        method: 'POST', user: USER.owner, body: {
            name: '普通标签店', latitude: 23.3, longitude: 113.3,
            description: '这是一间普通的小店，午市供应家常菜。', category: '快餐'
        }
    }, 200);
    assert.deepEqual(tagFields(response.data), {});
    const id = response.data.id;

    const edited = await expectStatus(`/places/${id}`, {
        method: 'PUT', user: USER.owner, body: { category: '避雷', no_experience: true }
    }, 200);
    assert.equal(edited.data.category, '避雷');
    assert.deepEqual(tagFields(edited.data), {});

    const untouched = await expectStatus(`/places/${id}`, {
        method: 'PUT', user: USER.owner, body: { description: '这是一间普通的小店，晚市也供应家常菜。' }
    }, 200);
    assert.equal(untouched.data.category, '避雷');
    assert.deepEqual(tagFields(untouched.data), {});
}

async function verifyTagInfo() {
    seedTag('快餐');
    const visible = directPlace('信息店', '快餐', { creator: USER.other });
    writeSearchTerm(sql, visible, '有效搜索词', 'tag', USER.other);
    writeSearchTerm(sql, visible, '管理员词', 'admin', USER.admin);
    writeSearchTerm(sql, visible, '菜单词', 'menu', null);
    writeSearchTerm(sql, visible, '已删词', 'tag', USER.other);
    sql.prepare("UPDATE PlaceSearchTerm SET removed_at = CURRENT_TIMESTAMP, removed_by = ? WHERE place_id = ? AND term = '已删词'")
        .run(USER.admin, visible);
    seedTag('待审词', 'pending');
    seedTag('我的词', 'pending');
    sql.prepare("INSERT INTO PlaceTagSubmission(place_id, category_id, user_id) VALUES (?, (SELECT id FROM Category WHERE name='待审词'), ?)")
        .run(visible, USER.other);
    sql.prepare("INSERT INTO PlaceTagSubmission(place_id, category_id, user_id) VALUES (?, (SELECT id FROM Category WHERE name='我的词'), ?)")
        .run(visible, USER.owner);

    const info = await expectStatus(`/places/${visible}/tag-info`, { user: USER.other }, 200);
    assert.deepEqual(info.data.search_terms, ['有效搜索词', '管理员词']);
    assert.deepEqual(info.data.pending_tags, ['待审词']);
    const ownerInfo = await expectStatus(`/places/${visible}/tag-info`, { user: USER.owner }, 200);
    assert.deepEqual(ownerInfo.data.pending_tags, ['我的词']);
    const stranger = await expectStatus(`/places/${visible}/tag-info`, { user: USER.admin }, 200);
    assert.deepEqual(stranger.data.pending_tags, []);
    await expectStatus(`/places/${visible}/tag-info`, {}, 401);
}

async function verifySourcePriorityAndRemoval() {
    const place = directPlace('优先级店', '快餐');
    writeSearchTerm(sql, place, '优先词', 'menu', null);
    assert.equal(termRow(place, '优先词').source, 'menu');
    writeSearchTerm(sql, place, '优先词', 'tag', USER.owner);
    assert.equal(termRow(place, '优先词').source, 'tag');
    writeSearchTerm(sql, place, '优先词', 'menu', null);
    assert.equal(termRow(place, '优先词').source, 'tag', 'menu must not downgrade tag');
    writeSearchTerm(sql, place, '优先词', 'admin', USER.admin);
    assert.equal(termRow(place, '优先词').source, 'admin');
    writeSearchTerm(sql, place, '优先词', 'tag', USER.owner);
    assert.equal(termRow(place, '优先词').source, 'admin', 'tag must not downgrade admin');

    await expectStatus(`/admin/places/${place}/search-terms/${encodeURIComponent('优先词')}`, {
        method: 'DELETE', user: USER.admin
    }, 200);
    assert.ok(termRow(place, '优先词').removed_at);
    assert.equal(writeSearchTerm(sql, place, '优先词', 'tag', USER.owner).active, false);
    assert.equal(writeSearchTerm(sql, place, '优先词', 'menu', null).active, false);
    assert.ok(termRow(place, '优先词').removed_at, 'tag/menu must not revive an admin-deleted term');
    const restored = await expectStatus(`/admin/places/${place}/search-terms`, {
        method: 'POST', user: USER.admin, body: { term: '优先词' }
    }, 200);
    assert.equal(restored.data.source, 'admin');
    assert.equal(restored.data.removed_at, null);

    // Second delete is idempotent and keeps the original removed_at marker.
    await expectStatus(`/admin/places/${place}/search-terms/${encodeURIComponent('优先词')}`, {
        method: 'DELETE', user: USER.admin
    }, 200);
    const removedAt = termRow(place, '优先词').removed_at;
    await expectStatus(`/admin/places/${place}/search-terms/${encodeURIComponent('优先词')}`, {
        method: 'DELETE', user: USER.admin
    }, 200);
    assert.equal(termRow(place, '优先词').removed_at, removedAt);
    await expectStatus(`/admin/places/${place}/search-terms/NOPE`, { method: 'DELETE', user: USER.admin }, 404);
}

async function verifyTagTermCap() {
    const place = directPlace('容量上限店', '快餐');
    const tags = [];
    for (let index = 0; index < MAX_TAG_TERMS + 1; index += 1) {
        const name = `容量词${String(index).padStart(2, '0')}`;
        tags.push(seedTag(name, 'search'));
    }
    const result = sql.transaction(() => resolveTagInput(sql, place,
        tags.map((_, index) => `容量词${String(index).padStart(2, '0')}`).join(', '), USER.owner)).immediate();
    assert.equal(result.terms.length, MAX_TAG_TERMS);
    assert.deepEqual(result.overflow, ['容量词10']);
    assert.equal(sql.prepare("SELECT COUNT(*) AS count FROM PlaceSearchTerm WHERE place_id = ? AND source = 'tag' AND removed_at IS NULL").get(place).count, MAX_TAG_TERMS);

    // menu/admin sources are not subject to the tag cap.
    writeSearchTerm(sql, place, '菜单超额词', 'menu', null);
    writeSearchTerm(sql, place, '管理超额词', 'admin', USER.admin);
    assert.ok(termRow(place, '菜单超额词'));
    assert.ok(termRow(place, '管理超额词'));
    assert.equal(writeSearchTerm(sql, place, '再一个tag词', 'tag', USER.owner).overflow, true);
}

async function verifyPublicProjectionsHaveNoHiddenMaterial() {
    const place = seedPlacesForPublicCheck();
    const detail = await expectStatus(`/places/${place}`, {}, 200);
    assert.ok(!JSON.stringify(detail.data).includes('隐藏菜名'));
    assert.ok(!JSON.stringify(detail.data).includes('菜单暗号'));
    const share = await request(`/p/${place}`);
    assert.equal(share.status, 200);
    assert.ok(!share.text.includes('隐藏菜名'));
    assert.ok(!share.text.includes('菜单暗号'));
    const markers = require('../../modules/places/services/placeMarkers').buildSnapshotBody(sql);
    assert.ok(!JSON.stringify(markers).includes('隐藏菜名'));
    const tiles = require('../../modules/places/services/placeTiles').tileSnapshot({ database: sql });
    for (const { json } of tiles.files.values()) {
        assert.ok(!json.includes('隐藏菜名'));
        assert.ok(!json.includes('菜单暗号'));
    }
    const card = require('../../modules/places/services/placeCard').buildPlaceCard(placeRow(place));
    assert.ok(!card.title.includes('隐藏菜名'));
    assert.ok(!card.description.includes('菜单暗号'));
}

async function verifySearchScoringAndMaterial() {
    const names = ['普通词店名', '优先公开标签', '精确搜索词', '包含搜索词', '评论命中', '菜单命中', '菜单包含'];
    seedTag('公开标签');
    const namePlace = directPlace('麻辣', '快餐', { description: '适合验收搜索排序的小店。' });
    const tagPlace = directPlace('公开标签命中店', '麻辣', { description: '适合验收搜索排序的小店。' });
    const exactTerm = directPlace('精确搜索词店', '快餐', { description: '适合验收搜索排序的小店。' });
    writeSearchTerm(sql, exactTerm, '麻辣', 'tag', USER.owner);
    const containsTerm = directPlace('包含搜索词店', '快餐', { description: '适合验收搜索排序的小店。' });
    writeSearchTerm(sql, containsTerm, '麻辣香锅', 'tag', USER.owner);
    const comment = directPlace('评论命中店', '快餐', { description: '适合验收搜索排序的小店。' });
    sql.prepare("INSERT INTO Comment(place_id,user_id,content,source,moderation_status) VALUES(?,?,'巷口麻辣暗号','resident','visible')")
        .run(comment, USER.other);
    const menu = directPlace('菜单命中店', '快餐', { description: '适合验收搜索排序的小店。' });
    writeSearchTerm(sql, menu, '麻辣', 'menu', null);
    const menuPartial = directPlace('菜单包含店', '快餐', { description: '适合验收搜索排序的小店。' });
    writeSearchTerm(sql, menuPartial, '麻辣烫', 'menu', null);

    const results = await fastSearch('麻辣', 20);
    const order = results.map((row) => row.id);
    assert.deepEqual(order.slice(0, 4), [namePlace, tagPlace, exactTerm, containsTerm],
        'name, public tag, exact term and substring term keep their priority');
    assert.ok(order.indexOf(comment) < order.indexOf(menu), 'comment evidence outranks a menu-only term');
    assert.ok(!order.includes(menuPartial), 'menu terms only match exactly');
    assert.ok(!(await fastSearch('米饭', 20)).some((row) => row.id === menu));
    assert.ok(!(await fastSearch('可乐', 20)).some((row) => row.id === menu));

    sql.prepare("UPDATE PlaceSearchTerm SET removed_at = CURRENT_TIMESTAMP WHERE place_id = ? AND term = '麻辣'").run(exactTerm);
    // The place has no other matching field, so a soft-deleted term removes it from results.
    assert.ok(!(await fastSearch('麻辣', 20)).some((row) => row.id === exactTerm));

    const payload = recommendedPlacePayload({ place: placeRow(containsTerm), score: 1 });
    assert.ok(payload.category.includes('麻辣香锅'));
    assert.equal(searchMaterial(placeRow(exactTerm), sql).terms.length, 0);
}

async function verifyHashesUnchangedWithoutTerms() {
    const plain = directPlace('无搜索词店', '快餐', {
        description: '招牌菜每天现做，午市供应套餐。'
    });
    const plainRow = placeRow(plain);
    const expectedProfile = { id: plain, name: '无搜索词店', category: '快餐', description: '招牌菜每天现做，午市供应套餐。' };
    assert.deepEqual(profileInput(plainRow), expectedProfile);
    assert.equal(searchProfileInputHash(profileInput(plainRow)),
        digest('sha256', JSON.stringify(['无搜索词店', '快餐', '招牌菜每天现做，午市供应套餐。'])));
    assert.equal(taste.classificationInputHash(plainRow),
        digest('sha1', JSON.stringify([2, '无搜索词店', '快餐', '招牌菜每天现做，午市供应套餐。'])));
    const vectorText = ['[店名]: 无搜索词店', '[分类]: 快餐', '[人均消费]: 未提供', '[特色描述]: 招牌菜每天现做，午市供应套餐。'].join('\n');
    assert.equal(vectors.formulatePlaceText(plainRow), vectorText);
    assert.equal(vectors.semanticFingerprint(plainRow), digest('sha256', vectorText));

    const other = directPlace('有搜索词店', '快餐', { description: '另一间小店，只用于对照。' });
    writeSearchTerm(sql, other, '对照词', 'tag', USER.owner);
    // A different place gaining a term must not alter the plain place's inputs.
    assert.deepEqual(profileInput(placeRow(plain)), expectedProfile);
    assert.equal(searchProfileInputHash(profileInput(placeRow(plain))),
        digest('sha256', JSON.stringify(['无搜索词店', '快餐', '招牌菜每天现做，午市供应套餐。'])));
    assert.equal(vectors.formulatePlaceText(placeRow(plain)), vectorText);

    // menu terms touch the profile description and taste input but never the vector text
    const menuPlace = directPlace('菜单对照店', '快餐', { description: '菜单店只用来看指纹变化。' });
    const beforeVector = vectors.formulatePlaceText(placeRow(menuPlace));
    writeSearchTerm(sql, menuPlace, '菜单专属词', 'menu', null);
    assert.equal(vectors.formulatePlaceText(placeRow(menuPlace)), beforeVector);
    assert.ok(searchMaterial(placeRow(menuPlace), sql).profileDescription.includes('菜单专属词'));
    assert.ok(!searchMaterial(placeRow(menuPlace), sql).searchCategoryText.includes('菜单专属词'));
}

async function verifyRequestApprovalPath() {
    seedTag('快餐');
    const target = seedTag('家常菜');
    seedTag('申请旧词', 'merged', { target, keep: 1 });
    seedTag('申请搜索词', 'search');
    seedTag('申请屏蔽词', 'blocked');
    seedTag('申请待审词', 'pending');
    const place = directPlace('申请店', '快餐');
    const request = await expectStatus('/place-requests', {
        method: 'POST', user: USER.other,
        body: { place_id: place, proposed: { category: '申请旧词, 申请搜索词, 申请屏蔽词, 申请待审词' }, no_experience: true }
    }, 201);
    // The request stores the raw text; only approval applies the current statuses.
    assert.equal(JSON.parse(request.data.proposed).category, '申请旧词, 申请搜索词, 申请屏蔽词, 申请待审词');
    const approved = await expectStatus(`/place-requests/${request.data.id}/review`, {
        method: 'POST', user: USER.admin, body: { action: 'approve' }
    }, 200);
    assert.equal(placeRow(place).category, '家常菜');
    assert.equal(termRow(place, '申请旧词').source, 'tag');
    assert.equal(termRow(place, '申请搜索词').source, 'tag');
    assert.equal(termRow(place, '申请屏蔽词'), undefined);
    assert.deepEqual(submissionRows(place), [{ name: '申请待审词', user_id: USER.other }]);
    assert.deepEqual(approved.data, { success: true });
    await expectStatus(`/place-requests/${request.data.id}/review`, {
        method: 'POST', user: USER.admin, body: { action: 'approve' }
    }, 409);
}

async function verifyDiaryAndChainPaths() {
    seedTag('快餐');
    const target = seedTag('家常菜');
    seedTag('日记旧词', 'merged', { target, keep: 1 });
    seedTag('日记搜索词', 'search');
    seedTag('日记屏蔽词', 'blocked');
    const diary = sql.transaction(() => require('../../modules/journeys/services/journeyMapLinks').createPlace(USER.owner, {
        name: '日记新地点', lat: 22.1, lng: 112.1, category: '快餐, 日记旧词, 日记搜索词, 日记屏蔽词, 日记新词'
    }, {})).immediate();
    assert.equal(placeRow(diary.place_id).category, '快餐, 家常菜');
    assert.equal(termRow(diary.place_id, '日记旧词').source, 'tag');
    assert.equal(termRow(diary.place_id, '日记搜索词').source, 'tag');
    assert.equal(termRow(diary.place_id, '日记屏蔽词'), undefined);
    assert.equal(findTag(sql, '日记新词').status, 'pending');
    assert.deepEqual(submissionRows(diary.place_id), [{ name: '日记新词', user_id: USER.owner }]);

    // Chain worker: appends 连锁店 and reuses the same resolver for existing tags.
    const chainPlace = directPlace('连锁样例', '快餐, 日记搜索词, 日记屏蔽词', {
        description: '一间用于连锁标签验收的小店。'
    });
    sql.prepare(`INSERT INTO PlaceChainCheck(place_id, name_key, rule_version, verdict, confidence, source, status,
        attempts, checked_at, updated_at) VALUES (?, '连锁样例', 1, 'chain', 0.95, 'model', 'done', 1, 1, 1)`)
        .run(chainPlace);
    const applied = require('../../modules/places/services/placeChainTags').applyPendingTags({ database: sql, minConfidence: 0.8 });
    assert.equal(applied, 1);
    assert.equal(placeRow(chainPlace).category, '快餐, 连锁店');
    assert.equal(termRow(chainPlace, '日记搜索词').source, 'tag');
    assert.equal(termRow(chainPlace, '日记屏蔽词'), undefined);
}

async function verifyQqDraftPath() {
    seedTag('快餐');
    const target = seedTag('家常菜');
    seedTag('QQ旧词', 'merged', { target, keep: 1 });
    seedTag('QQ搜索词', 'search');
    seedTag('QQ屏蔽词', 'blocked');
    const now = new Date();
    const draftId = randomUUID();
    const requestId = randomUUID();
    const fields = {
        lat: 21.9, lng: 111.9, name: 'QQ 草稿店', description: '通过 QQ 草稿添加的一家用于验收的小店。',
        tags: ['快餐', 'QQ旧词', 'QQ搜索词', 'QQ屏蔽词', 'QQ新词'],
        per_person_cost: 35, address: ''
    };
    sql.prepare("UPDATE User SET qq = '100001' WHERE id = ?").run(USER.owner);
    sql.prepare(`INSERT INTO QQBotDraft(id, conversation_key, bot_id, chat_type, chat_id, sender_qq, user_id,
        status, step, fields, version, preview_version, preview_code, preview_request_id, preview_message_id,
        preview_duplicates, preview_expires_at, bot_message_ids, created_at, updated_at, last_activity_at, expires_at)
        VALUES (?, 'bot:group:1:100001', 'bot', 'group', '1', '100001', ?, 'active', 'ready', ?, 1, 1, '1234', ?, NULL,
        '[]', ?, '[]', ?, ?, ?, ?)`).run(
        draftId, USER.owner, JSON.stringify(fields), requestId,
        new Date(now.getTime() + 60_000).toISOString(), now.toISOString(), now.toISOString(), now.toISOString(),
        new Date(now.getTime() + 3_600_000).toISOString()
    );
    const result = require('../../modules/qqbot/runtime/placeConversation').submitDraft(draftId, requestId, now);
    assert.equal(result.status, 'created');
    const id = result.placeId;
    assert.equal(placeRow(id).category, '快餐, 家常菜');
    assert.equal(termRow(id, 'QQ旧词').source, 'tag');
    assert.equal(termRow(id, 'QQ搜索词').source, 'tag');
    assert.equal(termRow(id, 'QQ屏蔽词'), undefined);
    assert.equal(findTag(sql, 'QQ新词').status, 'pending');
    assert.deepEqual(submissionRows(id), [{ name: 'QQ新词', user_id: USER.owner }]);
    assert.deepEqual(result.tags.pending, ['QQ新词']);
    assert.deepEqual(result.tags.blocked, ['QQ屏蔽词']);
}

async function verifyEditOverflowAndDuplicate() {
    seedTag('快餐');
    for (let index = 0; index < MAX_TAG_TERMS + 1; index += 1) {
        seedTag(`编辑搜索词${String(index).padStart(2, '0')}`, 'search');
    }
    const pending = seedTag('编辑待审词', 'pending');
    const blocked = seedTag('编辑屏蔽词', 'blocked');
    const target = seedTag('编辑目标词', 'public');
    seedTag('编辑旧词', 'merged', { target, keep: 1 });
    const created = await expectStatus('/places', {
        method: 'POST', user: USER.owner, body: {
            name: '编辑容量店', latitude: 23.4, longitude: 113.4,
            description: '这间店用于验收编辑容量与重复提交。', category: '快餐'
        }
    }, 200);
    const id = created.data.id;
    const words = Array.from({ length: MAX_TAG_TERMS + 1 }, (_, index) => `编辑搜索词${String(index).padStart(2, '0')}`);
    const edited = await expectStatus(`/places/${id}`, {
        method: 'PUT', user: USER.owner, body: {
            category: ['快餐', ...words, '编辑待审词', '编辑屏蔽词', '编辑旧词'].join(', '), no_experience: true
        }
    }, 200);
    assert.equal(edited.data.category, '快餐, 编辑目标词');
    assert.deepEqual(edited.data.tag_terms, words.slice(0, MAX_TAG_TERMS));
    assert.deepEqual(edited.data.tag_overflow, [words[MAX_TAG_TERMS], '编辑旧词']);
    assert.deepEqual(edited.data.tag_pending, ['编辑待审词']);
    assert.deepEqual(edited.data.tag_blocked, ['编辑屏蔽词']);
    assert.equal(sql.prepare("SELECT COUNT(*) AS count FROM PlaceSearchTerm WHERE place_id = ? AND source = 'tag' AND removed_at IS NULL").get(id).count, MAX_TAG_TERMS);
    assert.equal(termRow(id, '编辑旧词'), undefined);
    assert.deepEqual(submissionRows(id), [{ name: '编辑待审词', user_id: USER.owner }]);
    assert.ok(pending && blocked);

    // Repeating the same create at the same name/position must not create another row.
    const duplicate = await expectStatus('/places', {
        method: 'POST', user: USER.owner, body: {
            name: '编辑容量店', latitude: 23.4, longitude: 113.4,
            description: '这间店用于验收编辑容量与重复提交。', category: '快餐'
        }
    }, 409);
    assert.equal(duplicate.data.code, 'duplicate_place');
    assert.equal(duplicate.data.own, true);
    assert.equal(sql.prepare("SELECT COUNT(*) AS count FROM Place WHERE name = '编辑容量店'").get().count, 1);
}

async function verifyRecommendationTextUsesPublicFields() {
    const placeId = directPlace('推荐验收店', '快餐', {
        description: '招牌菜每天现做，午市供应套餐。'
    });
    writeSearchTerm(sql, placeId, '隐藏推荐词', 'tag', USER.owner);
    const row = placeRow(placeId);
    const { reasonSlots, verifiedEvidence } = require('../../modules/discovery/services/recommendationReason');
    assert.equal(reasonSlots('找点吃的', { place: row }, '').category, '快餐');
    assert.equal(verifiedEvidence('隐藏推荐词', row), '');
    assert.equal(verifiedEvidence('招牌菜每天现做', row), '招牌菜每天现做');
}

async function verifyAdminListAndPermissions() {
    const publicTag = seedTag('甲标签', 'public', { isCommon: 1, sortOrder: 1 });
    const pendingHigh = seedTag('乙待审', 'pending');
    const pendingLow = seedTag('丙待审', 'pending');
    seedTag('丁搜索', 'search');
    seedTag('戊屏蔽', 'blocked');
    const place = directPlace('后台列表演收店', '甲标签');
    const otherPlace = directPlace('后台列表第二店', '甲标签', { creator: USER.other });
    const submit = sql.prepare("INSERT INTO PlaceTagSubmission(place_id, category_id, user_id) VALUES (?, ?, ?)");
    submit.run(place, pendingHigh, USER.owner);
    submit.run(otherPlace, pendingHigh, USER.other);
    submit.run(place, pendingLow, USER.owner);
    assert.ok(publicTag);

    const adminRead = await expectStatus('/admin/tags', { user: USER.admin }, 200);
    assert.equal(adminRead.data.page, 1);
    assert.equal(adminRead.data.page_size, 30);
    assert.equal(typeof adminRead.data.total, 'number');
    assert.deepEqual(Object.keys(adminRead.data.counts).sort(),
        ['blocked', 'merged', 'pending', 'public', 'search']);
    assert.equal(adminRead.data.counts.pending, 2);
    assert.equal(adminRead.data.counts.public, 4); // system tags are public too
    assert.equal(adminRead.data.items[0].name, '甲标签');
    const firstPending = await expectStatus('/admin/tags?status=pending', { user: USER.admin }, 200);
    assert.equal(firstPending.data.items[0].count, 2);
    assert.deepEqual(firstPending.data.items[0].submitters.map((user) => user.username),
        ['independent-owner', 'independent-other']);
    await expectStatus('/admin/tags', { user: USER.youmu }, 200);
    await expectStatus('/admin/tags', { user: USER.komachi }, 200);
    const forbidden = await expectStatus('/admin/tags', { user: USER.owner }, 403);
    assert.equal(forbidden.data.code, 'ADMIN_FORBIDDEN');
    await expectStatus('/admin/tags', {}, 401);
    await expectStatus('/admin/tags?status=nope', { user: USER.admin }, 400);

    // Pending order is by submission count (desc) regardless of common/sort.
    seedTag('甲额外待审', 'pending', { isCommon: 1, sortOrder: 0 });
    const pending = await expectStatus('/admin/tags?status=pending', { user: USER.admin }, 200);
    assert.deepEqual(pending.data.items.map((item) => [item.name, item.count]),
        [['乙待审', 2], ['丙待审', 1], ['甲额外待审', 0]]);

    const q = await expectStatus(`/admin/tags?q=${encodeURIComponent('待审')}`, { user: USER.admin }, 200);
    assert.equal(q.data.total, 3);
    assert.ok(q.data.items.every((item) => item.name.includes('待审')));

    // Pagination: page_size 30 and a stable total.
    for (let index = 0; index < 32; index += 1) seedTag(`分页${String(index).padStart(2, '0')}`, 'public');
    const firstPage = await expectStatus('/admin/tags?status=public', { user: USER.admin }, 200);
    assert.equal(firstPage.data.items.length, 30);
    const secondPage = await expectStatus('/admin/tags?status=public&page=2', { user: USER.admin }, 200);
    assert.equal(secondPage.data.items.length, firstPage.data.total - 30);
    assert.equal(new Set([...firstPage.data.items, ...secondPage.data.items].map((item) => item.id)).size, firstPage.data.total);

    // Reads and previews never write AdminAudit.
    const before = auditCount();
    await expectStatus('/admin/tags', { user: USER.admin }, 200);
    await expectStatus('/admin/tags?status=pending&q=待审', { user: USER.admin }, 200);
    await expectStatus(`/admin/places/${place}/search-terms`, { user: USER.admin }, 200);
    await expectStatus('/admin/search-terms?q=待审', { user: USER.admin }, 200);
    const preview = await expectStatus(`/admin/tags/${pendingHigh}/preview`, {
        method: 'POST', user: USER.admin, body: { status: 'public', axes: [] }
    }, 200);
    assert.ok(preview.data);
    assert.equal(auditCount(), before);

    // Creating a public tag is audited; duplicate/invalid payloads are rejected.
    const created = await expectStatus('/admin/tags', {
        method: 'POST', user: USER.youmu, body: { name: '后台新标签', axes: [], is_common: true }
    }, 201);
    assert.equal(created.data.status, 'public');
    assert.equal(created.data.system, false);
    assert.equal(created.data.is_common, true);
    assert.equal(auditCount(), before + 1);
    const duplicate = await expectStatus('/admin/tags', {
        method: 'POST', user: USER.admin, body: { name: '后台新标签', axes: [] }
    }, 409);
    assert.equal(duplicate.data.code, 'tag_exists');
    await expectStatus('/admin/tags', {
        method: 'POST', user: USER.admin, body: { name: '缺口味轴标签' }
    }, 400);
    await expectStatus('/admin/tags', {
        method: 'POST', user: USER.owner, body: { name: '住民不能建', axes: [] }
    }, 403);

    const updated = await expectStatus(`/admin/tags/${created.data.id}`, {
        method: 'PUT', user: USER.admin, body: { axes: ['noodles'], is_common: false, sort_order: 7 }
    }, 200);
    assert.deepEqual(updated.data.axes, ['noodles']);
    assert.equal(updated.data.is_common, false);
    assert.equal(updated.data.sort_order, 7);
    assert.equal(sql.prepare('SELECT action FROM AdminAudit ORDER BY rowid DESC LIMIT 1').get().action, 'tag-update');
    await expectStatus(`/admin/tags/${created.data.id}`, { method: 'PUT', user: USER.admin, body: {} }, 400);
    await expectStatus(`/admin/tags/${created.data.id}`, { method: 'PUT', user: USER.admin, body: { sort_order: 1.5 } }, 400);
    await expectStatus(`/admin/tags/${created.data.id}`, { method: 'PUT', user: USER.owner, body: { sort_order: 1 } }, 403);
}

async function verifyPreviewDecisionAndAliases() {
    seedTag('快餐', 'public', { axes: [] });
    const pending = seedTag('批准词', 'pending');
    const place = directPlace('待批店', '快餐', { updatedBy: USER.other, updatedTime: '2020-02-02 02:02:02' });
    sql.prepare("INSERT INTO PlaceTagSubmission(place_id, category_id, user_id) VALUES (?, ?, ?)").run(place, pending, USER.owner);

    const missingAxes = await expectStatus(`/admin/tags/${pending}/preview`, {
        method: 'POST', user: USER.admin, body: { status: 'public' }
    }, 400);
    assert.equal(missingAxes.data.code, 'axes_required');
    const beforeCategory = placeRow(place).category;
    const preview = await expectStatus(`/admin/tags/${pending}/preview`, {
        method: 'POST', user: USER.admin, body: { status: 'public', axes: [] }
    }, 200);
    assert.deepEqual(preview.data, {
        affected_places: 1, term_places: 0, overflow_places: 0, axes_changed_places: 0, profile_reextract_places: 1
    });
    assert.equal(placeRow(place).category, beforeCategory, 'preview does not write');
    assert.equal(findTag(sql, '批准词').status, 'pending');
    assert.equal(auditCount(), 0);

    const decision = await expectStatus(`/admin/tags/${pending}/decision`, {
        method: 'POST', user: USER.admin, body: { status: 'public', axes: [] }
    }, 200);
    assert.deepEqual(decision.data, preview.data);
    assert.equal(placeRow(place).category, '快餐, 批准词');
    assert.equal(placeRow(place).updated_by, USER.other);
    assert.equal(placeRow(place).updated_time, '2020-02-02 02:02:02');
    assert.equal(findTag(sql, '批准词').status, 'public');
    assert.deepEqual(submissionRows(place), []);
    assert.equal(sql.prepare('SELECT action FROM AdminAudit ORDER BY rowid DESC LIMIT 1').get().action, 'tag-decision');
    await expectStatus(`/admin/tags/${pending}/decision`, {
        method: 'POST', user: USER.admin, body: { status: 'public', axes: [] }
    }, 200);

    // axes-only decisions change classification without touching category text.
    const grill = seedTag('烤肉', 'public', { axes: null });
    const grillPlace = directPlace('验收小店', '烤肉');
    const axesPreview = await expectStatus(`/admin/tags/${grill}/preview`, {
        method: 'POST', user: USER.admin, body: { axes: [] }
    }, 200);
    assert.equal(axesPreview.data.axes_changed_places, 1);
    assert.equal(axesPreview.data.profile_reextract_places, 0);
    assert.equal(placeRow(grillPlace).category, '烤肉');
    const axesDecision = await expectStatus(`/admin/tags/${grill}/decision`, {
        method: 'POST', user: USER.admin, body: { axes: [] }
    }, 200);
    assert.deepEqual(axesDecision.data, axesPreview.data);
    assert.deepEqual(JSON.parse(findTag(sql, '烤肉').axes), []);
    assert.equal(placeRow(grillPlace).category, '烤肉');

    // Merging B into A flattens B's existing aliases and rewrites every using place.
    const a = seedTag('目标甲', 'public');
    const b = seedTag('旧目标乙', 'public');
    const c = seedTag('更旧别名丙', 'merged', { target: b, keep: 0 });
    const bPlace = directPlace('乙店', '旧目标乙');
    const cPlace = directPlace('丙店', '更旧别名丙');
    const mergePreview = await expectStatus(`/admin/tags/${b}/preview`, {
        method: 'POST', user: USER.admin, body: { status: 'merged', target_id: a, keep_as_term: true }
    }, 200);
    assert.equal(mergePreview.data.affected_places, 2);
    assert.equal(mergePreview.data.term_places, 2);
    assert.equal(mergePreview.data.overflow_places, 0);
    const mergeDecision = await expectStatus(`/admin/tags/${b}/decision`, {
        method: 'POST', user: USER.admin, body: { status: 'merged', target_id: a, keep_as_term: true }
    }, 200);
    assert.deepEqual(mergeDecision.data, mergePreview.data);
    assert.equal(placeRow(bPlace).category, '目标甲');
    assert.equal(placeRow(cPlace).category, '目标甲');
    assert.equal(findTag(sql, '旧目标乙').merge_target_id, a);
    assert.equal(findTag(sql, '更旧别名丙').merge_target_id, a);
    assert.deepEqual((await expectStatus('/categories/aliases', {}, 200)).data,
        [{ name: '旧目标乙', target: '目标甲' }, { name: '更旧别名丙', target: '目标甲' }]);
    assert.equal(c, findTag(sql, '更旧别名丙').id);

    const searchTarget = seedTag('搜索目标', 'search');
    await expectStatus(`/admin/tags/${a}/preview`, {
        method: 'POST', user: USER.admin, body: { status: 'merged', target_id: searchTarget }
    }, 400);
    await expectStatus(`/admin/tags/${a}/preview`, {
        method: 'POST', user: USER.admin, body: { status: 'merged', target_id: a }
    }, 400);
    await expectStatus('/admin/tags/999999/preview', {
        method: 'POST', user: USER.admin, body: { status: 'public', axes: [] }
    }, 404);

    // A public tag still targeted by aliases refuses search/blocked.
    const aliased = seedTag('有别名公开词', 'public');
    seedTag('别名甲', 'merged', { target: aliased, keep: 0 });
    const hasAliases = await expectStatus(`/admin/tags/${aliased}/preview`, {
        method: 'POST', user: USER.admin, body: { status: 'search' }
    }, 409);
    assert.equal(hasAliases.data.code, 'has_aliases');
    const hasAliasesBlocked = await expectStatus(`/admin/tags/${aliased}/preview`, {
        method: 'POST', user: USER.admin, body: { status: 'blocked' }
    }, 409);
    assert.equal(hasAliasesBlocked.data.code, 'has_aliases');

    // System tags cannot change status.
    const system = findTag(sql, '避雷');
    const systemError = await expectStatus(`/admin/tags/${system.id}/preview`, {
        method: 'POST', user: USER.admin, body: { status: 'blocked' }
    }, 400);
    assert.equal(systemError.data.code, 'system_tag');
    assert.equal(findTag(sql, '避雷').status, 'public');

    await expectStatus(`/admin/tags/${pending}/preview`, {
        method: 'POST', user: USER.admin, body: {}
    }, 400);
    await expectStatus(`/admin/tags/${pending}/preview`, {
        method: 'POST', user: USER.admin, body: { status: 'wrong' }
    }, 400);
    await expectStatus(`/admin/tags/${pending}/preview`, {
        method: 'POST', user: USER.admin, body: { axes: ['not-an-axis'] }
    }, 400);
}

async function verifyOverflowAndConcurrency() {
    const pending = seedTag('溢出批准词', 'pending');
    const longPublic = Array.from({ length: 22 }, (_, index) => `长${String(index).padStart(2, '0')}${'甲'.repeat(6)}`);
    const longCategory = longPublic.join(', ');
    assert.ok(longCategory.length <= 240);
    const place = directPlace('溢出店', longCategory);
    sql.prepare("INSERT INTO PlaceTagSubmission(place_id, category_id, user_id) VALUES (?, ?, ?)").run(place, pending, USER.owner);
    const preview = await expectStatus(`/admin/tags/${pending}/preview`, {
        method: 'POST', user: USER.admin, body: { status: 'public', axes: [] }
    }, 200);
    assert.equal(preview.data.overflow_places, 1);
    assert.equal(preview.data.term_places, 1);
    const decision = await expectStatus(`/admin/tags/${pending}/decision`, {
        method: 'POST', user: USER.admin, body: { status: 'public', axes: [] }
    }, 200);
    assert.deepEqual(decision.data, preview.data);
    assert.equal(placeRow(place).category, longCategory);
    assert.equal(termRow(place, '溢出批准词').source, 'tag');

    // Two identical decisions submitted at once must not duplicate tags or terms.
    const concurrentPending = seedTag('并发批准词', 'pending');
    const concurrentPlace = directPlace('并发批准店', '快餐');
    sql.prepare("INSERT INTO PlaceTagSubmission(place_id, category_id, user_id) VALUES (?, ?, ?)")
        .run(concurrentPlace, concurrentPending, USER.owner);
    const responses = await Promise.all(Array.from({ length: 2 }, () => request(`/admin/tags/${concurrentPending}/decision`, {
        method: 'POST', user: USER.admin, body: { status: 'public', axes: [] }
    })));
    assert.deepEqual(responses.map((response) => response.status), [200, 200]);
    assert.equal(placeRow(concurrentPlace).category, '快餐, 并发批准词');
    assert.equal(sql.prepare('SELECT COUNT(*) AS count FROM PlaceTagSubmission WHERE place_id = ?').get(concurrentPlace).count, 0);

    // Audit failure rolls the business transaction back.
    const audited = seedTag('审计回滚词', 'pending');
    const auditedPlace = directPlace('审计回滚店', '快餐');
    sql.prepare("INSERT INTO PlaceTagSubmission(place_id, category_id, user_id) VALUES (?, ?, ?)").run(auditedPlace, audited, USER.owner);
    sql.exec("CREATE TRIGGER fail_tag_audit BEFORE INSERT ON AdminAudit WHEN NEW.action = 'tag-decision' BEGIN SELECT RAISE(ABORT, 'audit unavailable'); END");
    try {
        const response = await expectStatus(`/admin/tags/${audited}/decision`, {
            method: 'POST', user: USER.admin, body: { status: 'public', axes: [] }
        }, 500);
        assert.equal(response.data.code, 'tag_operation_failed');
        assert.equal(findTag(sql, '审计回滚词').status, 'pending');
        assert.equal(placeRow(auditedPlace).category, '快餐');
    } finally {
        sql.exec('DROP TRIGGER fail_tag_audit');
    }

    sql.exec("CREATE TRIGGER fail_tag_create_audit BEFORE INSERT ON AdminAudit WHEN NEW.action = 'tag-create' BEGIN SELECT RAISE(ABORT, 'audit unavailable'); END");
    try {
        await expectStatus('/admin/tags', {
            method: 'POST', user: USER.admin, body: { name: '审计不建词', axes: [] }
        }, 500);
        assert.equal(findTag(sql, '审计不建词'), undefined);
    } finally {
        sql.exec('DROP TRIGGER fail_tag_create_audit');
    }
}

async function verifyAdminSearchTerms() {
    seedTag('公开分类词');
    const place = directPlace('反查店', '公开分类词');
    writeSearchTerm(sql, place, '反查甲', 'tag', USER.owner);
    writeSearchTerm(sql, place, '反查乙', 'admin', USER.admin);
    writeSearchTerm(sql, place, '反查菜单', 'menu', null);
    writeSearchTerm(sql, place, '已删反查', 'tag', USER.owner);
    sql.prepare("UPDATE PlaceSearchTerm SET removed_at = CURRENT_TIMESTAMP WHERE place_id = ? AND term = '已删反查'").run(place);
    writeSearchTerm(sql, place, '公开分类词', 'admin', USER.admin);

    const search = await expectStatus(`/admin/search-terms?q=${encodeURIComponent('反查')}`, { user: USER.admin }, 200);
    assert.deepEqual(search.data.items.map((item) => item.term).sort(), ['反查乙', '反查甲', '反查菜单']);
    assert.ok(search.data.items.every((item) => item.count === 1 && item.places[0].place_id === place));
    assert.ok(!search.data.items.some((item) => item.term === '已删反查'));
    assert.ok(!(await expectStatus('/admin/search-terms?q=公开分类', { user: USER.admin }, 200)).data.items.some((item) => item.term === '公开分类词'));
    await expectStatus('/admin/search-terms', { user: USER.komachi }, 200);
    await expectStatus('/admin/search-terms', { user: USER.owner }, 403);

    const all = await expectStatus(`/admin/places/${place}/search-terms`, { user: USER.admin }, 200);
    assert.deepEqual(all.data.items.map((item) => item.term).sort(), ['公开分类词', '反查乙', '反查菜单', '反查甲', '已删反查'].sort());
    assert.ok(all.data.items.some((item) => item.removed_at));

    const before = auditCount();
    const added = await expectStatus(`/admin/places/${place}/search-terms`, {
        method: 'POST', user: USER.admin, body: { term: '反查追加' }
    }, 200);
    assert.equal(added.data.source, 'admin');
    assert.equal(auditCount(), before + 1);
    const deleted = await expectStatus(`/admin/places/${place}/search-terms/${encodeURIComponent('反查追加')}`, {
        method: 'DELETE', user: USER.admin
    }, 200);
    assert.deepEqual(deleted.data, { removed: true });
    assert.equal(termRow(place, '反查追加').source, 'admin');
    assert.ok(termRow(place, '反查追加').removed_at);
    assert.equal(auditCount(), before + 2);
    await expectStatus(`/admin/places/999999/search-terms`, { user: USER.admin }, 404);
    await expectStatus(`/admin/places/${place}/search-terms`, {
        method: 'POST', user: USER.admin, body: { term: '' }
    }, 400);
    await expectStatus(`/admin/places/${place}/search-terms/${encodeURIComponent('不存在')}`, {
        method: 'DELETE', user: USER.admin
    }, 404);
}

async function verifyTasteAxesStatus() {
    const never = directPlace('没有规则的店', '其他');
    const empty = directPlace('模型判空的店', '其他');
    const stale = directPlace('模型过期的店', '其他');
    const ruled = directPlace('面馆示例', '面馆');
    const emptyHash = taste.classificationInputHash(placeRow(empty));
    sql.prepare("INSERT INTO PlaceTasteClass(place_id, axes, source, input_hash, updated_at) VALUES (?, '[]', 'llm', ?, CURRENT_TIMESTAMP)").run(empty, emptyHash);
    sql.prepare("INSERT INTO PlaceTasteClass(place_id, axes, source, input_hash, updated_at) VALUES (?, ?, 'llm', 'outdated', CURRENT_TIMESTAMP)")
        .run(stale, JSON.stringify(['dessert']));
    sql.prepare("UPDATE TasteClassifierState SET last_success_at = '2026-11-01 01:02:03', last_error_at = '2026-11-02 04:05:06', last_error = '余额不足' WHERE id = 1").run();

    const response = await expectStatus('/admin/taste-axes/places?filter=unknown', { user: USER.admin }, 200);
    assert.deepEqual(response.data.reasons, { never_tried: 1, model_empty: 1, stale: 1 });
    assert.deepEqual(response.data.classifier, {
        last_success_at: '2026-11-01 01:02:03', last_error_at: '2026-11-02 04:05:06', last_error: '余额不足'
    });
    assert.ok(response.data.items.some((item) => item.place_id === never));
    assert.ok(response.data.items.some((item) => item.place_id === empty));
    assert.ok(response.data.items.some((item) => item.place_id === stale));
    assert.ok(!response.data.items.some((item) => item.place_id === ruled));
    await expectStatus('/admin/taste-axes/places', { user: USER.youmu }, 200);
    await expectStatus('/admin/taste-axes/places', { user: USER.komachi }, 200);
    await expectStatus('/admin/taste-axes/places', { user: USER.owner }, 403);

    const saved = await expectStatus(`/admin/taste-axes/places/${never}`, {
        method: 'PUT', user: USER.admin, body: { axes: ['dessert'] }
    }, 200);
    assert.deepEqual(saved.data, { place_id: never, rule_axes: [], axes: ['dessert'], source: 'manual' });
    const manual = await expectStatus('/admin/taste-axes/places?filter=manual', { user: USER.admin }, 200);
    assert.ok(manual.data.items.some((item) => item.place_id === never && item.source === 'manual'));
    assert.equal(sql.prepare('SELECT action FROM AdminAudit ORDER BY rowid DESC LIMIT 1').get().action, 'set-taste-axes');
    const reset = await expectStatus(`/admin/taste-axes/places/${never}`, {
        method: 'PUT', user: USER.admin, body: { axes: null }
    }, 200);
    assert.equal(reset.data.source, 'unknown');
    assert.equal(sql.prepare('SELECT action FROM AdminAudit ORDER BY rowid DESC LIMIT 1').get().action, 'reset-taste-axes');
    await expectStatus(`/admin/taste-axes/places/${never}`, {
        method: 'PUT', user: USER.admin, body: { axes: ['not-an-axis'] }
    }, 400);
}

const cases = [
    ['public catalog exposes only public tags and aliases', verifyCatalog],
    ['POST /categories outcomes for public/search/pending/merged/blocked', verifyCategoryCreationOutcomes],
    ['concurrent creation of the same new word stays single and idempotent', verifyConcurrentCategoryCreation],
    ['creation stores only public tags and returns non-empty tag fields', verifyCreateWithMixedTags],
    ['ordinary saves omit the tag result fields', verifySavedTagFields],
    ['tag-info is authenticated and filters source / user / deletion', verifyTagInfo],
    ['source priority is admin > tag > menu and deletion stays deleted', verifySourcePriorityAndRemoval],
    ['tag term cap is ten and admin/menu terms are uncapped', verifyTagTermCap],
    ['public projections never expose hidden search material', verifyPublicProjectionsHaveNoHiddenMaterial],
    ['basic search weights, stopwords and menu exactness', verifySearchScoringAndMaterial],
    ['AI input hashes and vector text stay byte-identical without terms', verifyHashesUnchangedWithoutTerms],
    ['approving a modification request applies current tag statuses', verifyRequestApprovalPath],
    ['diary and chain write paths share the same resolver', verifyDiaryAndChainPaths],
    ['QQ draft submission shares the same resolver and reports special words', verifyQqDraftPath],
    ['edit overflow fields and duplicate create are bounded', verifyEditOverflowAndDuplicate],
    ['recommendation text only uses public category and description', verifyRecommendationTextUsesPublicFields],
    ['admin tag list, permission matrix, audit boundaries and pagination', verifyAdminListAndPermissions],
    ['preview/decision invariants, alias flattening and has_aliases', verifyPreviewDecisionAndAliases],
    ['overflow, concurrent decisions and audit rollback stay atomic', verifyOverflowAndConcurrency],
    ['admin search-term lookup and soft deletion', verifyAdminSearchTerms],
    ['taste-axis admin exposes reasons/classifier and manual overrides', verifyTasteAxesStatus]
];

async function main() {
    init();
    // The migration seeds historical aliases; keep only the test's own world.
    resetWorld();
    const app = express();
    app.use(express.json());
    app.use(require('../../http/middleware/publicCache').publicCache());
    app.use('/categories', require('../../modules/places/routes/categories'));
    app.use('/places', require('../../modules/places/routes/places'));
    app.use('/place-requests', require('../../modules/places/routes/placeRequests'));
    app.use('/admin/taste-axes', require('../../modules/accounts/middleware/auth').requireAuth,
        require('../../modules/admin/routes/adminTasteAxes'));
    app.use('/admin', require('../../modules/admin/routes/adminTags'));
    app.use('/p', require('../../modules/places/routes/placeShare'));
    server = await new Promise((resolve) => {
        const running = app.listen(0, '127.0.0.1', () => resolve(running));
    });
    baseUrl = `http://127.0.0.1:${server.address().port}`;

    try {
        for (const [name, fn] of cases) await test(name, fn);
    } finally {
        server.closeAllConnections();
        await new Promise((resolve) => server.close(resolve));
    }

    const failed = outcomes.filter((outcome) => !outcome.ok);
    console.log(`\n${outcomes.length - failed.length} passed, ${failed.length} failed`);
    if (failed.length) {
        for (const outcome of failed) console.error(`- ${outcome.name}: ${(outcome.error && outcome.error.message) || outcome.error}`);
        process.exitCode = 1;
    }
}

main().catch((error) => {
    console.error(error);
    process.exitCode = 1;
}).finally(() => {
    try { sql.close(); } catch { /* already closed */ }
    fs.rmSync(directory, { recursive: true, force: true });
});
