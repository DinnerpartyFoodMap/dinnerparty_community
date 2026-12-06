const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const express = require('express');
const jwt = require('jsonwebtoken');

const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'resident-follow-search-'));
Object.assign(process.env, {
    DB_FILE: path.join(temp, 'test.sqlite'), LOG_TO_FILE: 'false', LOG_TO_CONSOLE: 'false',
    JWT_SECRET: 'follow-search-local-test-secret-only', ANTI_SCRAPE_MODE: 'off',
    AMAP_WEB_SERVICE_KEY: 'test-key', NUMERIC_ALGORITHM_SERVICE_URL: '', JOURNEY_ALGORITHM_SERVICE_URL: ''
});
const { FakeRedis } = require('../helpers/fakeRedis');
const redis = new FakeRedis();
redis.ready = false;
require.cache[require.resolve('../../infrastructure/redis')] = { exports: redis };
require('../helpers/localRatingSummaries').useLocalRatingSummaries();

const { db, init } = require('../../infrastructure/database');
const { FOLLOW_LIMIT, isFollowing } = require('../../modules/accounts/services/userRelations');
const sql = db._raw;
const nativeFetch = global.fetch;
const oldTime = '2026-12-06T03:00:00.000Z';
const newTime = '2026-12-06T04:00:00.000Z';
let server;

function user(name) {
    const id = randomUUID();
    sql.prepare('INSERT INTO User (id, username, password) VALUES (?, ?, ?)').run(id, name, 'unused');
    return id;
}

function location(id, city, province = null) {
    sql.prepare(`INSERT INTO UserLastLocation (user_id, latitude, longitude, source, updated_at, city, province)
        VALUES (?, 39, 116, 'web', ?, ?, ?)`).run(id, oldTime, city, province);
}

function ban(id) {
    sql.prepare('UPDATE User SET is_banned = 1 WHERE id = ?').run(id);
}

async function call(method, route, actor, status = 200, body) {
    const headers = {};
    if (actor) headers.Authorization = `Bearer ${jwt.sign({ id: actor }, process.env.JWT_SECRET)}`;
    if (body !== undefined) headers['Content-Type'] = 'application/json';
    const response = await nativeFetch(`http://127.0.0.1:${server.address().port}${route}`, {
        method, headers, body: JSON.stringify(body)
    });
    const data = await response.json();
    if (status !== null) assert.equal(response.status, status, `${method} ${route}: ${JSON.stringify(data)}`);
    return { data, status: response.status, cache: response.headers.get('cache-control') };
}

const follow = (method, actor, target, status) => call(method, `/users/${target}/follow`, actor, status);
const following = (actor, status) => call('GET', '/api/community/following', actor, status);
const search = (actor, scope, q, status) => call('GET', `/api/community/search?${new URLSearchParams({ scope, q })}`, actor, status);
const relation = (changes = {}) => ({ self: false, blocked: false, can_block: true, following: false, can_follow: true, ...changes });

async function testFollowing() {
    const actor = user('关注者'), target = user('杭州住民'), second = user('旧头像住民'), third = user('无定位住民');
    const banned = user('封禁住民'), hidden = user('屏蔽后残留关注'), missing = randomUUID();
    sql.prepare('UPDATE MapConsent SET discovery = 0 WHERE user_id = ?').run(target);
    sql.prepare("UPDATE User SET avatar_url = 'https://example.test/avatar.webp' WHERE id = ?").run(target);
    sql.prepare('UPDATE User SET avatar_blob = ? WHERE id = ?').run(Buffer.from('legacy'), second);
    location(target, '杭州市', '浙江省');
    for (const method of ['POST', 'DELETE']) {
        assert.equal((await follow(method, null, target, 401)).cache, 'no-store');
        assert.deepEqual((await follow(method, actor, missing, 404)).data, { error: '住民不存在' });
        assert.deepEqual((await follow(method, actor, actor, 400)).data, { code: 'follow_self', error: '不能关注自己' });
    }
    await following(null, 401);

    const followed = await follow('POST', actor, target);
    assert.deepEqual(followed.data, { relation: relation({ following: true }) });
    assert.equal(followed.cache, 'no-store');
    const first = sql.prepare('SELECT created_at FROM UserFollow WHERE user_id = ? AND followed_id = ?').pluck().get(actor, target);
    assert.equal(new Date(first).toISOString(), first);
    assert.deepEqual((await follow('POST', actor, target)).data, followed.data);
    assert.equal(sql.prepare('SELECT created_at FROM UserFollow WHERE user_id = ? AND followed_id = ?').pluck().get(actor, target), first);

    for (const route of ['profile', 'places']) {
        assert.deepEqual((await call('GET', `/users/${target}/${route}`, actor)).data.relation, followed.data.relation);
        assert.deepEqual((await call('GET', `/users/${target}/${route}`, null)).data.relation, relation({ can_block: false, can_follow: false }));
        assert.deepEqual((await call('GET', `/users/${target}/${route}`, target)).data.relation, relation({ self: true, can_block: false, can_follow: false }));
        assert.deepEqual((await call('GET', `/users/${actor}/${route}`, target)).data.relation, relation());
    }

    await call('POST', `/users/${actor}/block`, target);
    assert.ok(isFollowing(actor, target));
    assert.deepEqual((await following(target)).data, { following: [], limit: FOLLOW_LIMIT });
    assert.deepEqual((await following(actor)).data.following.map(row => row.id), [target]);
    const blocked = relation({ blocked: true, can_follow: false });
    assert.deepEqual((await call('POST', `/users/${target}/block`, actor)).data.relation, blocked);
    assert.equal(isFollowing(actor, target), false);
    for (const route of ['profile', 'places']) {
        assert.deepEqual((await call('GET', `/users/${target}/${route}`, actor)).data.relation, blocked);
    }
    assert.deepEqual((await follow('POST', actor, target, 409)).data, {
        code: 'follow_blocked', error: '已屏蔽这位住民，解除屏蔽后才能关注'
    });
    assert.deepEqual((await follow('DELETE', actor, target)).data.relation, blocked);
    assert.deepEqual((await call('DELETE', `/users/${target}/block`, actor)).data.relation, relation());
    assert.equal(isFollowing(actor, target), false);
    for (const id of [target, second, third, banned, hidden]) await follow('POST', actor, id);
    const stamp = sql.prepare('UPDATE UserFollow SET created_at = ? WHERE user_id = ? AND followed_id = ?');
    stamp.run(oldTime, actor, target);
    stamp.run(newTime, actor, second);
    stamp.run(newTime, actor, third);

    ban(banned);
    sql.prepare('INSERT INTO UserBlock (user_id, blocked_id) VALUES (?, ?)').run(actor, hidden);
    assert.ok(isFollowing(actor, banned));
    assert.ok(isFollowing(actor, hidden));
    const list = await following(actor);
    assert.equal(list.cache, 'no-store');
    const tie = [
        { id: second, username: '旧头像住民', avatar_url: `/users/${second}/avatar/legacy`, has_avatar: true, city: null, followed_at: newTime },
        { id: third, username: '无定位住民', avatar_url: null, has_avatar: false, city: null, followed_at: newTime }
    ];
    if (second > third) tie.reverse();
    assert.deepEqual(list.data, { following: [...tie,
        { id: target, username: '杭州住民', avatar_url: 'https://example.test/avatar.webp', has_avatar: true, city: '杭州市', followed_at: oldTime }
    ], limit: FOLLOW_LIMIT });
    assert.ok(isFollowing(actor, banned), '读列表保留封禁对象的关注行');
    assert.ok(isFollowing(actor, hidden), '读列表保留被屏蔽对象的关注行');
    assert.deepEqual((await follow('POST', actor, banned, 404)).data, { error: '住民不存在' });
    for (const method of ['POST', 'DELETE']) await follow(method, banned, actor, 403);
    await following(banned);
    for (let i = 0; i < 2; i++) assert.deepEqual((await follow('DELETE', actor, banned)).data, { relation: relation() });
    assert.equal(isFollowing(actor, banned), false);

    await follow('POST', second, actor);
    await call('DELETE', '/users/me', actor);
    assert.equal(sql.prepare('SELECT COUNT(*) FROM UserFollow WHERE user_id = ? OR followed_id = ?').pluck().get(actor, actor), 0);
    await following(second);
}

async function testFollowLimit() {
    const actor = user('关注上限测试');
    const people = sql.transaction(() => Array.from({ length: FOLLOW_LIMIT - 1 }, (_, i) => {
        const id = user(`关注上限候选${i}`);
        sql.prepare('INSERT INTO UserFollow (user_id, followed_id, created_at) VALUES (?, ?, ?)').run(actor, id, oldTime);
        return id;
    }))();
    const next = [user('上限竞争甲'), user('上限竞争乙')];
    const attempts = await Promise.all(next.map(id => follow('POST', actor, id, null)));
    assert.deepEqual(attempts.map(attempt => attempt.status).sort(), [200, 409]);
    const rejected = attempts.findIndex(attempt => attempt.status === 409);
    assert.deepEqual(attempts[rejected].data, { code: 'follow_limit', error: `最多关注 ${FOLLOW_LIMIT} 位住民` });
    assert.equal(isFollowing(actor, next[rejected]), false);
    assert.equal((await follow('POST', actor, next[rejected], 409)).data.code, 'follow_limit');
    assert.equal((await follow('POST', actor, people[0])).data.relation.following, true);
    assert.equal(sql.prepare('SELECT COUNT(*) FROM UserFollow WHERE user_id = ?').pluck().get(actor), FOLLOW_LIMIT);
}

async function testSearch(legacyCity) {
    const viewer = user('ALICE'), exact = user('Alice'), legacy = user('ＡＬＩＣＥ');
    const prefix = user('alice先'), contains = user('xALICE'), off = user('alice关闭'), banned = user('alice封禁'), blocked = user('alice屏蔽');
    sql.prepare('UPDATE MapConsent SET discovery = 0 WHERE user_id IN (?, ?)').run(viewer, off);
    sql.prepare('DELETE FROM MapConsent WHERE user_id = ?').run(legacy);
    sql.prepare("UPDATE User SET qq = '12345', phone = '+86 13800138000' WHERE id = ?").run(exact);
    ban(banned);
    await call('POST', `/users/${blocked}/block`, viewer);
    await call('POST', `/users/${viewer}/block`, exact);
    await follow('POST', viewer, exact);

    await search(null, 'name', 'alice', 401);
    const result = await search(viewer, 'name', '　ＡＬｉＣＥ ');
    const card = (id, username, flags = {}) => ({ id, username, avatar_url: null, has_avatar: false, city: null, following: false, ...flags });
    const tie = [card(exact, 'Alice', { following: true }), card(legacy, 'ＡＬＩＣＥ')];
    if (exact > legacy) tie.reverse();
    assert.equal(result.cache, 'no-store');
    assert.deepEqual(result.data, { scope: 'name', q: 'ALiCE', results: [...tie, card(prefix, 'alice先'), card(contains, 'xALICE')], truncated: false, limit: 20 });
    assert.equal(sql.prepare('SELECT 1 FROM MapConsent WHERE user_id = ?').get(legacy), undefined);

    const province = user('A地区'), city = user('B地区'), noCity = user('C地区'), municipality = user('D地区');
    location(province, '长春市', '吉林省');
    location(city, '吉林市');
    location(noCity, null, '吉林省');
    location(municipality, '北京市');
    for (const [name, region, cityName] of [['区域样本一', '吉林省', '延边朝鲜族自治州'], ['区域样本二', '北京市', '北京市']]) {
        const placeId = sql.prepare('INSERT INTO Place (name) VALUES (?)').run(name).lastInsertRowid;
        sql.prepare('INSERT INTO PlaceRegion (place_id, province, city, checked_at) VALUES (?, ?, ?, 0)').run(placeId, region, cityName);
    }
    const region = await search(viewer, 'region', '　吉林省　');
    assert.equal(region.data.q, '吉林省');
    assert.deepEqual(region.data.results.map(row => row.id), [province, city, legacyCity]);
    assert.deepEqual((await search(viewer, 'region', '长春市')).data.results, [card(province, 'A地区', { city: '长春市' })]);
    assert.deepEqual((await search(viewer, 'region', '北京市')).data.results.map(row => row.id), [municipality]);
    assert.deepEqual((await search(viewer, 'region', '延边朝鲜族自治州')).data.results.map(row => row.id), [legacyCity]);

    const longEmoji = '😀'.repeat(32);
    const emoji = user(longEmoji);
    location(emoji, '😀😀市');
    assert.deepEqual((await search(viewer, 'name', longEmoji)).data.results.map(row => row.id), [emoji]);
    assert.deepEqual((await search(viewer, 'region', '😀😀市')).data.results.map(row => row.id), [emoji]);
    for (const [scope, q] of [['unknown', 'test'], ['name', '　 '], ['name', `${longEmoji}😀`],
        ['region', '市'], ['region', '特别行政区'], ['region', '京市'], ['region', '😀市'], ['region', `${longEmoji}😀省`]]) {
        assert.equal((await search(viewer, scope, q, 400)).data.code, 'search_invalid');
    }
    assert.equal((await call('GET', '/api/community/search?scope=name&q=a&q=b', viewer, 400)).data.code, 'search_invalid');
    const crowd = Array.from({ length: 21 }, (_, i) => user(`截断${String(i).padStart(2, '0')}`));
    const capped = (await search(viewer, 'name', '截断')).data;
    assert.deepEqual(capped.results.map(row => row.id), crowd.slice(0, 20));
    assert.deepEqual([capped.truncated, capped.limit], [true, 20]);
    sql.prepare('DELETE FROM User WHERE id = ?').run(crowd.at(-1));
    assert.equal((await search(viewer, 'name', '截断')).data.truncated, false);

    process.env.ANTI_SCRAPE_MODE = 'enforce';
    process.env.ANTI_SCRAPE_LIMITS = JSON.stringify({ search: { user: [{ limit: 1, per: 'day' }] } });
    await search(viewer, 'name', 'alice');
    assert.equal((await search(viewer, 'name', 'alice', 429)).data.code, 'rate_limited');
    await search(exact, 'name', 'alice');
    process.env.ANTI_SCRAPE_MODE = 'off';
}

async function testLocation() {
    const actor = user('地图定位住民');
    const responses = new Map();
    global.fetch = (url) => {
        const requested = new URL(url);
        assert.equal(requested.origin, 'https://restapi.amap.com');
        assert.equal(requested.pathname, '/v3/geocode/regeo');
        return new Promise(resolve => {
            responses.set(requested.searchParams.get('location'), (province, city) => resolve({
                ok: true, json: async () => ({ status: '1', regeocode: { addressComponent: { province, city } } })
            }));
        });
    };
    const update = (lat, lng) => call('PUT', '/users/me/location', actor, 200, { lat, lng });
    const read = sql.prepare('SELECT province, city, updated_at FROM UserLastLocation WHERE user_id = ?');
    try {
        await update(39.9042, 116.4074);
        const before = read.get(actor).updated_at;
        await new Promise(resolve => setTimeout(resolve, 5));
        await update(30.2741, 120.1551);
        const after = read.get(actor).updated_at;
        assert.notEqual(after, before);
        responses.get('120.155100,30.274100')('浙江省', '杭州市');
        await new Promise(resolve => setImmediate(resolve));
        assert.deepEqual(read.get(actor), { province: '浙江省', city: '杭州市', updated_at: after });
        responses.get('116.407400,39.904200')('北京市', []);
        await new Promise(resolve => setImmediate(resolve));
        assert.deepEqual(read.get(actor), { province: '浙江省', city: '杭州市', updated_at: after });
        await update(39.9042, 116.4074);
        responses.get('116.407400,39.904200')('北京市', []);
        await new Promise(resolve => setImmediate(resolve));
        const { province, city } = read.get(actor);
        assert.deepEqual({ province, city }, { province: '北京市', city: '北京市' });
    } finally {
        global.fetch = nativeFetch;
    }
}

async function main() {
    init();
    sql.exec('ALTER TABLE UserLastLocation DROP COLUMN province');
    const legacyCity = user('E旧定位');
    sql.prepare(`INSERT INTO UserLastLocation (user_id, latitude, longitude, source, updated_at, city)
        VALUES (?, 42, 129, 'web', ?, '延边朝鲜族自治州')`).run(legacyCity, oldTime);
    init();
    assert.deepEqual(sql.prepare('SELECT city, province FROM UserLastLocation WHERE user_id = ?').get(legacyCity), {
        city: '延边朝鲜族自治州', province: null
    });
    const app = express();
    app.use(express.json());
    app.use('/users', require('../../modules/accounts/routes/users'));
    app.use('/api/community', require('../../modules/community/routes/community'));
    server = await new Promise(resolve => { const listener = app.listen(0, '127.0.0.1', () => resolve(listener)); });
    await testFollowing();
    await testFollowLimit();
    await testSearch(legacyCity);
    await testLocation();
    console.log('Resident follow and search tests passed: private follows, blocking, cap, cascade, discovery, matching, rate limit and location migration.');
}

main().catch(error => { console.error(error); process.exitCode = 1; }).finally(async () => {
    if (server) await new Promise(resolve => server.close(resolve));
    sql.close();
    fs.rmSync(temp, { recursive: true, force: true });
});
