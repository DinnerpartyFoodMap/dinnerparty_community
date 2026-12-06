'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { createHash } = require('node:crypto');
const Database = require('better-sqlite3');
const express = require('express');
const jwt = require('jsonwebtoken');

const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'place-tags-'));
const file = path.join(directory, 'test.sqlite');
Object.assign(process.env, { DB_FILE: file, LOG_TO_CONSOLE: 'false', LOG_TO_FILE: 'false', PLACE_MODERATION_ENABLED: 'false',
    DEEPSEEK_API_KEY: '', SILICONFLOW_API_KEY: '', ANTI_SCRAPE_MODE: 'off', RATING_ESTIMATE_MODE: 'off', RATING_PREDICTION_MODE: 'off' });
require.cache[require.resolve('../../infrastructure/redis')] = { exports: { isReady: () => false } };
const { db, init } = require('../../infrastructure/database');
const sql = db._raw;
require('../../infrastructure/numericAlgorithmClient').compute = async (_name, input) => {
    const scores = new Map();
    for (const rating of input.ratings || []) {
        if (!scores.has(rating.place_id)) scores.set(rating.place_id, []);
        scores.get(rating.place_id).push(rating.score);
    }
    return { summaries: input.place_ids.map((id) => {
        const ratings = scores.get(id) || [];
        const distribution = { 1: 0, 2: 0, 3: 0, 4: 0 };
        for (const rating of ratings) distribution[rating]++;
        const average = ratings.length ? ratings.reduce((sum, score) => sum + score, 0) / ratings.length : null;
        return { place_id: id, count: ratings.length, average, tier: average === null ? null : Math.round(average), distribution };
    }) };
};

const { resolveTagInput, writeSearchTerm, findTag } = require('../../modules/places/services/placeTags');
const { applyTagDecision } = require('../../modules/places/services/tagDecisions');
const { searchMaterial } = require('../../modules/discovery/services/placeSearchMaterial');
const { profileInput, searchProfileInputHash } = require('../../modules/discovery/services/searchProfiles');
const { structuredPool } = require('../../modules/discovery/services/semanticSearch');
const taste = require('../../modules/preferences/services/tasteAxes');
const vectors = require('../../modules/preferences/services/placeVectorService');
const { createFeatures } = require('../../modules/ratings/services/bootstrapFeatures');
const { fastSearch } = require('../../modules/discovery/services/placeSearch');
const { reasonSlots, verifiedEvidence } = require('../../modules/discovery/services/recommendationReason');
const { recommendedPlacePayload } = require('../../infrastructure/aiClients');
const { publicCache } = require('../../http/middleware/publicCache');

function place(name, category = '', description = '招牌菜在大堂点单，午餐还有每日套餐。') {
    return Number(sql.prepare(`INSERT INTO Place(name,category,description,creator_id,updated_by,updated_time,latitude,longitude)
        VALUES(?,?,?,'owner','owner','2000-01-01',23,113)`).run(name, category, description).lastInsertRowid);
}
const read = (id) => sql.prepare('SELECT * FROM Place WHERE id=?').get(id);
const term = (id, name) => sql.prepare('SELECT * FROM PlaceSearchTerm WHERE place_id=? AND term=?').get(id, name);
const tag = (name) => findTag(sql, name);
const addTag = (name, status = 'public') => Number(sql.prepare('INSERT INTO Category(name,status) VALUES(?,?)').run(name, status).lastInsertRowid);
const digest = (algorithm, value) => createHash(algorithm).update(value).digest('hex');

function verifyBaseline(id) {
    const shop = read(id);
    const archivedDescription = '招牌菜在大堂点单，午餐还有每日套餐。';
    const oldProfile = { id, name: shop.name, category: '快餐', description: archivedDescription };
    assert.deepEqual(profileInput(shop), oldProfile);
    assert.equal(searchProfileInputHash(profileInput(shop)), digest('sha256', JSON.stringify([shop.name, '快餐', archivedDescription])));
    assert.equal(taste.classificationInputHash(shop), digest('sha1', JSON.stringify([2, shop.name, '快餐', shop.description.slice(0, 300)])));
    const oldVector = ['[店名]: ' + shop.name, '[分类]: 快餐', '[人均消费]: 未提供', '[特色描述]: ' + shop.description].join('\n');
    assert.equal(vectors.formulatePlaceText(shop), oldVector);
    assert.equal(vectors.semanticFingerprint(shop), digest('sha256', oldVector));
    assert.deepEqual(structuredPool(sql, null, null).find(({ place }) => place.id === id).input,
        { ...oldProfile, tags: ['快餐'], per_person_cost: null, profile: null, avoided: false });
}

function verifyBatchRatingFeatures() {
    const fixture = new Database(':memory:');
    try {
        fixture.exec(`
            CREATE TABLE Category(name TEXT, axes TEXT);
            INSERT INTO Category VALUES ('样式词', '["dessert"]'), ('连锁店', '["drinks"]');
            CREATE TABLE PlaceSearchTerm(place_id INTEGER, term TEXT, source TEXT, removed_at TEXT);
            INSERT INTO PlaceSearchTerm VALUES (1, '连锁店', 'admin', NULL), (3, '样式词', 'tag', NULL),
                (4, '咖啡', 'menu', NULL), (5, '奶茶', 'tag', 'deleted');
        `);
        const categories = ['连锁店', '面馆', 'Barbecue', '样式词', ''];
        const places = Array.from({ length: 48 }, (_, index) => ({
            id: index + 1, name: '样例地点', category: categories[index % categories.length]
        }));
        const ratings = [{ place_id: 1, user_id: 'owner', score: 4 }, { place_id: 2, user_id: 'other', score: 3 }];
        const originalRuleAxes = taste.ruleAxes;
        let expected;
        try {
            // Before batching, each already stripped place loaded its own context.
            taste.ruleAxes = (place) => originalRuleAxes(place, taste.tasteContext(fixture, [place]));
            const feature = createFeatures(places, ratings, 'owner', 100, fixture);
            expected = places.map(({ id }) => feature(id));
        } finally {
            taste.ruleAxes = originalRuleAxes;
        }
        assert.equal(expected[5].category_affinity, null, 'the hidden chain term belongs only to place 1');
        assert.ok(expected[1].category_lift < 0, 'the hidden chain term supplies the viewer history axis');

        const queries = { schema: 0, categories: 0, terms: 0 };
        const database = {
            pragma(...args) {
                if (args[0] === 'table_info(Category)') queries.schema++;
                return fixture.pragma(...args);
            },
            prepare(query) {
                const statement = fixture.prepare(query);
                const counter = /FROM Category\b/.test(query) ? 'categories'
                    : /FROM PlaceSearchTerm\b/.test(query) ? 'terms' : null;
                if (!counter) return statement;
                return { iterate(...args) {
                    queries[counter]++;
                    return statement.iterate(...args);
                } };
            }
        };
        createFeatures(places.slice(0, 1), ratings, 'owner', 100, database);
        assert.deepEqual(queries, { schema: 1, categories: 1, terms: 1 });
        const feature = createFeatures(places, ratings, 'owner', 100, database);
        assert.deepEqual(queries, { schema: 1, categories: 2, terms: 2 });
        assert.deepEqual(places.map(({ id }) => feature(id)), expected);
    } finally {
        fixture.close();
    }
}

function runScript(script, ...arguments_) {
    const stdout = execFileSync(process.execPath, [path.join(__dirname, '../../scripts/places', script), ...arguments_], { encoding: 'utf8' });
    return JSON.parse(stdout.trim().split(/\r?\n/).at(-1));
}

async function main() {
    verifyBatchRatingFeatures();
    init();
    sql.exec(`INSERT INTO User(id, username, admin_level) VALUES ('owner','住民',NULL), ('other','他人',NULL),
        ('admin','幽幽子','YUYUKO'), ('youmu','妖梦','YOUMU'), ('komachi','小町','KOMACHI')`);
    const app = express();
    app.use(express.json(), publicCache());
    app.use('/categories', require('../../modules/places/routes/categories'));
    app.use('/places', require('../../modules/places/routes/places'));
    app.use('/place-requests', require('../../modules/places/routes/placeRequests'));
    app.use('/admin', require('../../modules/admin/routes/adminTags'));
    app.use('/p', require('../../modules/places/routes/placeShare'));
    const server = await new Promise((resolve) => { const running = app.listen(0, '127.0.0.1', () => resolve(running)); });
    const call = async (url, { method = 'GET', user, body, status = 200 } = {}) => {
        const response = await fetch(`http://127.0.0.1:${server.address().port}${url}`, { method,
            headers: { 'Content-Type': 'application/json', ...(user && { Authorization: 'Bearer ' + jwt.sign({ id: user }, process.env.JWT_SECRET || 'yuyuko_secret_key') }) },
            ...(body && { body: JSON.stringify(body) }) });
        const data = await response.json();
        assert.equal(response.status, status, JSON.stringify(data));
        return { data, headers: response.headers };
    };
    try {
        const id = place('样例店', '快餐');
        verifyBaseline(id);
        const draft = await call('/categories', { method: 'POST', user: 'owner', body: { name: '招牌锅法' }, status: 201 });
        assert.equal(draft.data.status, 'pending');
        assert.equal(draft.data.created, true);
        assert.ok(!(await call('/categories')).data.some(({ name }) => name === draft.data.name));
        const aliases = await call('/categories/aliases');
        assert.equal(aliases.data.length, 56);
        assert.ok(aliases.headers.get('cache-control').includes('s-maxage'));
        assert.equal((await call('/categories', { method: 'POST', user: 'owner', body: { name: aliases.data[0].name } })).data.name, aliases.data[0].target);
        const searchId = addTag('隐藏菜名', 'search');
        const blocked = addTag('屏蔽词', 'blocked');
        const merged = addTag('旧别名');
        const target = addTag('新店标签');
        applyTagDecision(sql, merged, { status: 'merged', target_id: target, keep_as_term: true });
        await call('/categories', { method: 'POST', user: 'owner', body: { name: '屏蔽词' }, status: 400 });
        await call('/admin/tags', { user: 'owner', status: 403 });
        await call('/admin/tags', { user: 'komachi' });
        await call('/admin/tags', { user: 'youmu' });
        const mixedTags = '快餐, 招牌锅法, 隐藏菜名, 屏蔽词, 旧别名';
        const create = await call('/places', { method: 'POST', user: 'admin', body: {
            name: '混合标签店', latitude: 23.2, longitude: 113.2, description: '这里的招牌菜每天现做在大堂可以点单',
            category: mixedTags
        } });
        const created = create.data.id;
        assert.equal(read(created).category, '快餐, 新店标签');
        const expectedTagFields = { tag_pending: ['招牌锅法'], tag_blocked: ['屏蔽词'], tag_terms: ['隐藏菜名', '旧别名'] };
        const tagFields = (row) => Object.fromEntries(Object.entries(row).filter(([key]) => key.startsWith('tag_')));
        assert.deepEqual(tagFields(create.data), expectedTagFields);
        const mixedEdit = await call(`/places/${created}`, { method: 'PUT', user: 'admin', body: { category: mixedTags, no_experience: true } });
        assert.deepEqual(tagFields(mixedEdit.data), expectedTagFields);
        const ordinaryCreate = await call('/places', { method: 'POST', user: 'admin', body: {
            name: '常规标签店', latitude: 23.3, longitude: 113.3, description: '这里的招牌菜每天现做在大堂可以点单', category: '快餐'
        } });
        assert.deepEqual(tagFields(ordinaryCreate.data), {});
        const ordinaryEdit = await call(`/places/${ordinaryCreate.data.id}`, {
            method: 'PUT', user: 'admin', body: { category: '避雷', no_experience: true }
        });
        assert.deepEqual(tagFields(ordinaryEdit.data), {});
        assert.deepEqual((await call(`/places/${created}/tag-info`, { user: 'admin' })).data,
            { search_terms: ['旧别名', '隐藏菜名'].sort(), pending_tags: ['招牌锅法'] });
        assert.deepEqual((await call(`/places/${created}/tag-info`, { user: 'owner' })).data.pending_tags, []);
        const detail = await call(`/places/${created}`, { user: 'owner' });
        assert.equal(detail.data.category, '快餐, 新店标签');
        assert.ok(!JSON.stringify(detail.data).includes('隐藏菜名'));
        const update = await call(`/places/${created}`, { method: 'PUT', user: 'admin', body: { category: '隐藏菜名, 屏蔽词', no_experience: true } });
        assert.equal(update.data.category, '');
        assert.equal((await call(`/places/${created}`)).data.category, '');
        const map = require('../../modules/places/services/placeTiles').tileSnapshot({ database: sql });
        for (const { json } of map.files.values()) assert.doesNotMatch(json, /隐藏菜名|旧别名/);
        const nearby = await call('/places/nearby?minLng=112.9&minLat=22.9&maxLng=113.3&maxLat=23.3');
        assert.doesNotMatch(JSON.stringify(nearby.data), /隐藏菜名|旧别名/);
        const share = await fetch(`http://127.0.0.1:${server.address().port}/p/${created}`);
        assert.equal(share.status, 200);
        assert.doesNotMatch(await share.text(), /隐藏菜名|旧别名/);
        const markers = require('../../modules/places/services/placeMarkers').buildSnapshotBody(sql);
        assert.doesNotMatch(JSON.stringify(markers), /隐藏菜名|旧别名/);
        const previewUrl = `/admin/tags/${draft.data.id}/preview`;
        const decisionUrl = `/admin/tags/${draft.data.id}/decision`;
        const decision = { method: 'POST', user: 'admin', body: { status: 'public', axes: ['dessert'] } };
        const countAudit = () => sql.prepare('SELECT count(*) AS count FROM AdminAudit').get().count;
        const z = addTag('Z排序例', 'pending');
        const b = addTag('B排序例', 'pending');
        const a = addTag('A排序例', 'pending');
        const empty = addTag('空排序例', 'pending');
        sql.prepare('UPDATE Category SET is_common=1, sort_order=1 WHERE id=?').run(empty);
        const submit = sql.prepare("INSERT INTO PlaceTagSubmission (place_id, category_id, user_id) VALUES (?, ?, 'owner')");
        for (const [placeId, categoryId] of [[id, z], [created, z], [id, a], [id, b]]) submit.run(placeId, categoryId);
        const beforeReads = countAudit();
        const pending = await call('/admin/tags?status=pending&q=排序例', { user: 'admin' });
        assert.deepEqual(pending.data.items.map(({ name, count }) => [name, count]),
            [['Z排序例', 2], ['A排序例', 1], ['B排序例', 1], ['空排序例', 0]]);
        await call('/admin/search-terms', { user: 'admin' });
        await call(`/admin/places/${created}/search-terms`, { user: 'admin' });
        const preview = await call(previewUrl, decision);
        assert.equal(countAudit(), beforeReads, 'tag lookups and preview do not write audit rows');
        assert.deepEqual(preview.data, { affected_places: 1, term_places: 0, overflow_places: 0, axes_changed_places: 1, profile_reextract_places: 1 });
        assert.equal(read(created).category, '');
        sql.exec("CREATE TRIGGER fail_tag_audit BEFORE INSERT ON AdminAudit WHEN NEW.action='tag-decision' BEGIN SELECT RAISE(ABORT,'test audit failure'); END");
        await call(decisionUrl, { ...decision, status: 500 });
        assert.equal(read(created).category, '');
        assert.equal(tag('招牌锅法').status, 'pending');
        sql.exec('DROP TRIGGER fail_tag_audit');
        const beforeDecision = read(created);
        assert.deepEqual((await call(decisionUrl, decision)).data, preview.data);
        assert.deepEqual([read(created).category, read(created).updated_time, read(created).updated_by],
            ['招牌锅法', beforeDecision.updated_time, beforeDecision.updated_by]);

        const second = addTag('第二目标');
        assert.throws(() => applyTagDecision(sql, target, { status: 'search' }), { code: 'has_aliases' });
        assert.throws(() => applyTagDecision(sql, target, { status: 'merged', target_id: merged }), { code: 'invalid_merge_target' });
        assert.throws(() => applyTagDecision(sql, tag('连锁店').id, { status: 'blocked' }), { code: 'system_tag' });
        applyTagDecision(sql, target, { status: 'merged', target_id: second });
        assert.equal(tag('旧别名').merge_target_id, second);
        assert.equal(tag('新店标签').merge_target_id, second);
        const diary = sql.transaction(() => require('../../modules/journeys/services/journeyMapLinks').createPlace('admin', {
            name: '日记新地点', lat: 22, lng: 112, category: '快餐, 旧别名, 屏蔽词, 日记新词'
        }, {})).immediate();
        assert.equal(read(diary.place_id).category, '快餐, 第二目标');
        assert.equal(term(diary.place_id, '旧别名').source, 'tag');
        assert.equal(tag('日记新词').status, 'pending');
        assert.equal(sql.prepare('SELECT user_id FROM PlaceTagSubmission WHERE place_id=?').get(diary.place_id).user_id, 'admin');

        const request = await call('/place-requests', { method: 'POST', user: 'other', status: 201,
            body: { place_id: id, proposed: { category: '待决词, 屏蔽词, 隐藏菜名' }, no_experience: true } });
        assert.equal(JSON.parse(request.data.proposed).category, '待决词, 屏蔽词, 隐藏菜名');
        assert.equal(tag('待决词'), undefined);
        addTag('待决词', 'search');
        await call(`/place-requests/${request.data.id}/review`, { method: 'POST', user: 'admin', body: { action: 'approve' } });
        assert.equal(read(id).category, '');
        assert.equal(term(id, '待决词').source, 'tag');

        const beforeClock = sql.prepare('SELECT * FROM TasteAxisClock').get();
        sql.prepare('UPDATE Place SET has_vector=1 WHERE id=?').run(id);
        writeSearchTerm(sql, id, '烤鱼菜单', 'menu');
        assert.equal(read(id).has_vector, 1);
        writeSearchTerm(sql, id, '咖啡别称', 'menu');
        writeSearchTerm(sql, id, '咖啡别称', 'tag');
        assert.equal(read(id).has_vector, 0);
        writeSearchTerm(sql, id, '咖啡别称', 'menu');
        assert.equal(term(id, '咖啡别称').source, 'tag');
        await call(`/admin/places/${id}/search-terms`, { method: 'POST', user: 'admin', body: { term: '咖啡别称' } });
        await call(`/admin/places/${id}/search-terms/${encodeURIComponent('咖啡别称')}`, { method: 'DELETE', user: 'admin' });
        assert.ok(term(id, '咖啡别称').removed_at);
        assert.equal(writeSearchTerm(sql, id, '咖啡别称', 'tag').active, false);
        assert.equal(writeSearchTerm(sql, id, '咖啡别称', 'menu').active, false);
        assert.ok(term(id, '咖啡别称').removed_at);
        await call(`/admin/places/${id}/search-terms`, { method: 'POST', user: 'admin', body: { term: '咖啡别称' } });
        assert.equal(term(id, '咖啡别称').removed_at, null);
        assert.equal(term(id, '咖啡别称').source, 'admin');
        assert.ok(sql.prepare('SELECT prototype_revision FROM TasteAxisClock').get().prototype_revision > beforeClock.prototype_revision);
        assert.ok(searchMaterial(read(id)).profileDescription.includes('菜单照片里的菜名：烤鱼菜单'));
        const model = recommendedPlacePayload({ place: read(id), score: 1 });
        assert.ok(model.category.includes('咖啡别称'));
        assert.ok(!model.description.includes('菜单'));
        assert.equal(verifiedEvidence('咖啡别称', read(id)), '');
        assert.equal(verifiedEvidence('烤鱼菜单', read(id)), '');
        assert.equal(reasonSlots('找店', { place: read(id) }, '').category, '');
        assert.equal(reasonSlots('找店', { place: read(created) }, '').category, '招牌锅法');
        const searchInput = structuredPool(sql, null, null).find(({ place }) => place.id === id).input;
        assert.ok(searchInput.tags.includes('咖啡别称'));
        assert.ok(!searchInput.tags.includes('烤鱼菜单'));
        assert.ok(searchInput.description.includes('烤鱼菜单'));
        assert.ok((await fastSearch('烤鱼菜单')).some((row) => row.id === id));
        assert.ok(!(await fastSearch('烤鱼菜')).some((row) => row.id === id));
        assert.ok((await fastSearch('咖啡别称')).some((row) => row.id === id));
        sql.prepare("INSERT INTO Comment(place_id,user_id,content,source,moderation_status) VALUES(?, 'other','巷尾暗号','resident','visible')").run(id);
        assert.equal((await fastSearch('巷尾暗号'))[0].id, id);
        sql.prepare("INSERT INTO UserBlock(user_id,blocked_id) VALUES('owner','other')").run();
        assert.equal((await fastSearch('巷尾暗号', 20, { viewerId: 'owner' })).length, 0);
        assert.ok(!profileInput(read(id)).description.includes('巷尾暗号'));

        const cap = place('容量测试');
        for (let index = 0; index < 11; index++) addTag(`词${index}`, 'search');
        const resolution = sql.transaction(() => resolveTagInput(sql, cap, Array.from({ length: 11 }, (_, index) => `词${index}`).join(', '), 'owner')).immediate();
        assert.equal(resolution.terms.length, 10);
        assert.deepEqual(resolution.overflow, ['词10']);
        const fullCategory = [...Array.from({ length: 13 }, (_, index) => String(index).padStart(2, '0') + 'x'.repeat(14)), '短'].join(', ');
        const full = place('长分类', fullCategory);
        sql.transaction(() => resolveTagInput(sql, full, '超长新增词', 'owner')).immediate();
        const promote = { status: 'public', axes: [] };
        const countOverflow = applyTagDecision(sql, tag('超长新增词').id, promote, { preview: true });
        assert.equal(countOverflow.overflow_places, 1);
        assert.deepEqual(applyTagDecision(sql, tag('超长新增词').id, promote), countOverflow);
        assert.equal(read(full).category, fullCategory);
        assert.equal(term(full, '超长新增词').source, 'tag');
        writeSearchTerm(sql, created, '超长新增词', 'admin');
        applyTagDecision(sql, tag('超长新增词').id, { status: 'blocked' });
        assert.equal(term(full, '超长新增词'), undefined);
        assert.equal(term(created, '超长新增词').source, 'admin');
        const classify = place('独特小铺', '快餐, 测试烤肉');
        addTag('测试烤肉');
        sql.prepare("UPDATE Category SET axes='[]' WHERE name='快餐'").run();
        assert.deepEqual(taste.ruleAxes(read(classify)), ['hotpotBbq']);
        const axesOnly = { method: 'POST', user: 'admin', body: { axes: [] } };
        const classifyId = tag('测试烤肉').id;
        const axesPreview = await call(`/admin/tags/${classifyId}/preview`, axesOnly);
        assert.equal(axesPreview.data.axes_changed_places, 1);
        assert.deepEqual((await call(`/admin/tags/${classifyId}/decision`, axesOnly)).data, axesPreview.data);
        assert.deepEqual(taste.ruleAxes(read(classify)), []);
        await runTasteRetry();

        const migrationSource = addTag('古早鱼丸');
        const m1 = place('古早鱼丸店', '古早鱼丸');
        const m2 = place('店铺二', '古早鱼丸');
        const m3 = place('店铺三', '古早鱼丸');
        const draftPath = path.join(directory, 'draft.json');
        const exported = path.join(directory, 'export.json');
        runScript('tag_migration.js', 'export', '--db', file, '--out', exported);
        const entry = JSON.parse(fs.readFileSync(exported, 'utf8')).tags.find(({ name }) => name === '古早鱼丸');
        assert.equal(entry.count, 3);
        assert.equal(entry.in_text, 1);
        fs.writeFileSync(draftPath, JSON.stringify({ version: 1, tags: [{ name: '古早鱼丸', action: 'merge', target: '丸子铺', keep_as_term: true }] }));
        const args = ['apply', '--db', file, '--draft', draftPath];
        const plan = runScript('tag_migration.js', ...args);
        assert.equal(plan.changed_places, 3);
        assert.equal(plan.new_search_terms, 2);
        assert.equal(read(m1).category, '古早鱼丸');
        const batch = runScript('tag_migration.js', ...args, '--apply').batch_id;
        assert.ok(fs.readdirSync(directory).some((name) => name.endsWith('.bak')));
        assert.equal(read(m1).category, '丸子铺');
        assert.equal(term(m1, '古早鱼丸'), undefined);
        assert.equal(term(m2, '古早鱼丸').source, 'tag');
        assert.equal(runScript('tag_migration.js', ...args, '--apply').changed_places, 0);
        sql.prepare("UPDATE Place SET category='丸子铺, 快餐' WHERE id=?").run(m3);
        const rollback = runScript('tag_migration.js', 'rollback', '--db', file, '--batch', batch, '--apply');
        assert.deepEqual(rollback.skipped_places, [m3]);
        assert.equal(read(m2).category, '古早鱼丸');
        assert.equal(term(m2, '古早鱼丸'), undefined);
        assert.equal(read(m3).category, '丸子铺, 快餐');
        assert.equal(sql.prepare('SELECT status FROM Category WHERE id=?').get(migrationSource).status, 'public');
        init();
        assert.equal(tag('隐藏菜名').id, searchId);
        assert.equal(tag('隐藏菜名').status, 'search');
        assert.equal(tag('屏蔽词').id, blocked);
        assert.equal(tag('旧别名').merge_target_id, second);
        sql.prepare('DELETE FROM Place WHERE id=?').run(cap);
        assert.equal(sql.prepare('SELECT COUNT(*) n FROM PlaceSearchTerm WHERE place_id=?').get(cap).n, 0);
    } finally {
        server.closeAllConnections();
        await new Promise((resolve) => server.close(resolve));
    }
}

async function runTasteRetry() {
    const llm = place('空结果店');
    const manual = place('手动分类店');
    assert.equal(await taste.classifyBatchWithLlm([read(llm)], sql, async () => ({ results: [{ id: llm, axes: [] }] })), 1);
    taste.setManualPlaceAxes(manual, [], sql);
    assert.equal(runScript('retry_unknown_taste.js', '--db', file).count, 1);
    assert.equal(taste.storedClasses(sql).get(llm).source, 'llm');
    assert.equal(runScript('retry_unknown_taste.js', '--db', file, '--apply').count, 1);
    assert.equal(taste.storedClasses(sql).get(manual).source, 'manual');
    assert.ok(taste.pendingLlmPlaces(100, sql).some(({ id }) => id === llm));
    await taste.runLlmClassification(sql, async () => { throw new Error('测试余额不足'); });
    assert.equal(sql.prepare('SELECT last_error FROM TasteClassifierState WHERE id=1').get().last_error, '测试余额不足');
}

main().then(() => console.log('place tags: ok')).catch((error) => {
    console.error(error);
    process.exitCode = 1;
}).finally(() => {
    sql.close();
    fs.rmSync(directory, { recursive: true, force: true });
});
