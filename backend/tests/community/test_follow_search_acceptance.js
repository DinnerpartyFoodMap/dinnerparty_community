'use strict';

// 住民关注 + 同好搜索的验收测试（COM-07 / COM-08 的产品验收标准）。
// 纯 Node 脚本：临时 SQLite + 本地 Express，不连真实 Redis / 计算服务。
// 用例独立设计，覆盖正常、边界、错误、权限、隐私、并发 / 重复提交。
// 运行：node tests/community/test_follow_search_acceptance.js

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const express = require('express');
const jwt = require('jsonwebtoken');

const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'follow-search-acceptance-'));
Object.assign(process.env, {
    DB_FILE: path.join(temp, 'test.sqlite'),
    LOG_TO_FILE: 'false',
    LOG_TO_CONSOLE: 'false',
    JWT_SECRET: 'follow-search-acceptance-local-secret',
    ANTI_SCRAPE_MODE: 'off',
    AMAP_WEB_SERVICE_KEY: 'test-key',
    NUMERIC_ALGORITHM_SERVICE_URL: '',
    JOURNEY_ALGORITHM_SERVICE_URL: ''
});
const { FakeRedis } = require('../helpers/fakeRedis');
const redis = new FakeRedis();
redis.ready = false;
require.cache[require.resolve('../../infrastructure/redis')] = { exports: redis };
require('../helpers/localRatingSummaries').useLocalRatingSummaries();

const { db, init } = require('../../infrastructure/database');
const { FOLLOW_LIMIT, isFollowing } = require('../../modules/accounts/services/userRelations');
const { resetForTesting: resetRateLimit } = require('../../http/middleware/rateLimit');
const sql = db._raw;

const OLD_TIME = '2026-12-01T01:00:00.000Z';
const NEW_TIME = '2026-12-06T04:00:00.000Z';
const FOLLOW_LIMIT_ERROR = `最多关注 ${FOLLOW_LIMIT} 位住民`;

let server;
const results = [];

// ---------- 基础设施 ----------

function makeUser(name, options = {}) {
    const id = options.id || randomUUID();
    sql.prepare('INSERT INTO User (id, username, password) VALUES (?, ?, ?)').run(id, name, 'unused');
    if (options.discovery === false) {
        sql.prepare('UPDATE MapConsent SET discovery = 0 WHERE user_id = ?').run(id);
    }
    if (options.noConsent) {
        sql.prepare('DELETE FROM MapConsent WHERE user_id = ?').run(id);
    }
    if (options.banned) {
        sql.prepare('UPDATE User SET is_banned = 1 WHERE id = ?').run(id);
    }
    if (options.qq) sql.prepare('UPDATE User SET qq = ? WHERE id = ?').run(options.qq, id);
    if (options.phone) sql.prepare('UPDATE User SET phone = ? WHERE id = ?').run(options.phone, id);
    if (options.mapSettings) sql.prepare('UPDATE User SET map_settings = ? WHERE id = ?').run(options.mapSettings, id);
    if (options.avatarUrl) sql.prepare('UPDATE User SET avatar_url = ? WHERE id = ?').run(options.avatarUrl, id);
    if (options.avatarBlob) sql.prepare('UPDATE User SET avatar_blob = ? WHERE id = ?').run(Buffer.from(options.avatarBlob), id);
    if (options.city !== undefined || options.province !== undefined) {
        locate(id, options.city ?? null, options.province ?? null);
    }
    return id;
}

function locate(userId, city, province = null) {
    sql.prepare(`INSERT INTO UserLastLocation (user_id, latitude, longitude, source, updated_at, city, province)
        VALUES (?, 39, 116, 'web', ?, ?, ?)
        ON CONFLICT(user_id) DO UPDATE SET city = excluded.city, province = excluded.province, updated_at = excluded.updated_at`)
        .run(userId, OLD_TIME, city, province);
}

function ban(userId) {
    sql.prepare('UPDATE User SET is_banned = 1 WHERE id = ?').run(userId);
}

function stampFollow(actor, target, at) {
    sql.prepare('UPDATE UserFollow SET created_at = ? WHERE user_id = ? AND followed_id = ?').run(at, actor, target);
}

function countFollows(actor) {
    return sql.prepare('SELECT COUNT(*) AS n FROM UserFollow WHERE user_id = ?').get(actor).n;
}

const baseUrl = () => `http://127.0.0.1:${server.address().port}`;

async function api(method, route, actor, { body, status = 200 } = {}) {
    const headers = {};
    if (actor) headers.Authorization = `Bearer ${jwt.sign({ id: actor }, process.env.JWT_SECRET)}`;
    if (body !== undefined) headers['Content-Type'] = 'application/json';
    const response = await fetch(`${baseUrl()}${route}`, {
        method,
        headers,
        body: body === undefined ? undefined : JSON.stringify(body)
    });
    const text = await response.text();
    let data = null;
    if (text) {
        try { data = JSON.parse(text); } catch { data = text; }
    }
    if (status !== null) {
        assert.equal(response.status, status, `${method} ${route}: 期望 ${status}，实际 ${response.status}，响应 ${text}`);
    }
    return { status: response.status, data, text, cache: response.headers.get('cache-control') };
}

const follow = (method, actor, target, options) => api(method, `/users/${target}/follow`, actor, options);
const following = (actor, options) => api('GET', '/api/community/following', actor, options);
const profile = (actor, target, options) => api('GET', `/users/${target}/profile`, actor, options);
const places = (actor, target, options) => api('GET', `/users/${target}/places`, actor, options);
const search = (actor, scope, q, options) => api('GET', `/api/community/search?${new URLSearchParams({ scope, q })}`, actor, options);

const RELATION = (changes = {}) => ({
    self: false, blocked: false, can_block: true, following: false, can_follow: true, ...changes
});
const GUEST_RELATION = { self: false, blocked: false, can_block: false, following: false, can_follow: false };
const SELF_RELATION = { self: true, blocked: false, can_block: false, following: false, can_follow: false };

function expectNoStore(response, label) {
    assert.equal(response.cache, 'no-store', `${label}: 期望 Cache-Control: no-store，实际 ${response.cache}`);
}

function residentCard(id, username, { city = null, avatarUrl = null, hasAvatar = false, following = false } = {}) {
    return { id, username, avatar_url: avatarUrl, has_avatar: hasAvatar, city, following };
}

async function testCase(name, fn) {
    try {
        await fn();
        results.push({ name, ok: true });
        console.log(`PASS ${name}`);
    } catch (error) {
        results.push({ name, ok: false, error });
        console.error(`FAIL ${name}`);
        console.error(error && error.stack ? error.stack : error);
    }
}

// ---------- 用例 ----------

// A01：关注接口需要登录；所有响应（含错误）都带 Cache-Control: no-store。
async function caseAuthAndCache() {
    const actor = makeUser('A01关注者');
    const target = makeUser('A01目标');
    const routes = [
        ['POST', `/users/${target}/follow`],
        ['DELETE', `/users/${target}/follow`],
        ['GET', '/api/community/following'],
        ['GET', '/api/community/search?scope=name&q=a']
    ];
    for (const [method, route] of routes) {
        const response = await api(method, route, null, { status: 401 });
        // 关注接口的响应约定带 no-store（含错误）；列表 / 搜索只要求成功响应 no-store
        if (route.endsWith('/follow')) expectNoStore(response, `${method} ${route} 未登录`);
    }
    // 不存在的住民令牌在鉴权阶段 404，同样不会写入关注行
    const unknown = randomUUID();
    const unknownResponse = await follow('POST', unknown, target, { status: 404 });
    assert.deepEqual(unknownResponse.data, { error: '住民不存在' });
    expectNoStore(unknownResponse, '不存在住民的令牌');
    assert.equal(countFollows(unknown), 0);
}

// A02：目标不存在 404；关注自己 400 follow_self（POST / DELETE 都一样）。
async function caseMissingAndSelf() {
    const actor = makeUser('A02本人');
    const missing = randomUUID();
    for (const method of ['POST', 'DELETE']) {
        const response = await follow(method, actor, missing, { status: 404 });
        assert.deepEqual(response.data, { error: '住民不存在' });
        expectNoStore(response, `${method} 不存在的住民`);
    }
    for (const method of ['POST', 'DELETE']) {
        const response = await follow(method, actor, actor, { status: 400 });
        assert.deepEqual(response.data, { code: 'follow_self', error: '不能关注自己' });
        expectNoStore(response, `${method} 自己`);
    }
    assert.equal(countFollows(actor), 0);
}

// A03：关注成功返回 relation；重复关注幂等且不改关注时间；取消关注幂等。
// 对方关闭同好发现也能被关注（关注不要求对方开发现）。
async function caseFollowIdempotent() {
    const actor = makeUser('A03关注者');
    const target = makeUser('A03目标', { discovery: false });
    const first = await follow('POST', actor, target);
    expectNoStore(first, '关注成功');
    assert.deepEqual(first.data, { relation: RELATION({ following: true }) });
    assert.equal(countFollows(actor), 1);

    const row = sql.prepare('SELECT created_at FROM UserFollow WHERE user_id = ? AND followed_id = ?').get(actor, target);
    assert.ok(row, '关注行应写入');
    assert.equal(new Date(row.created_at).toISOString(), row.created_at, '关注时间应是 ISO 字符串');

    const second = await follow('POST', actor, target);
    expectNoStore(second, '重复关注');
    assert.deepEqual(second.data, first.data);
    assert.equal(sql.prepare('SELECT created_at FROM UserFollow WHERE user_id = ? AND followed_id = ?').pluck().get(actor, target), row.created_at,
        '重复关注不应刷新关注时间');
    assert.equal(countFollows(actor), 1, '重复关注不应产生第二行');

    // 对方没开同好发现，仍然出现在关注列表里
    const list = await following(actor);
    expectNoStore(list, '关注列表');
    assert.deepEqual(list.data, {
        following: [{ id: target, username: 'A03目标', avatar_url: null, has_avatar: false, city: null, followed_at: row.created_at }],
        limit: FOLLOW_LIMIT
    });

    const removed = await follow('DELETE', actor, target);
    expectNoStore(removed, '取消关注');
    assert.deepEqual(removed.data, { relation: RELATION() });
    assert.equal(countFollows(actor), 0);
    const removedAgain = await follow('DELETE', actor, target);
    assert.deepEqual(removedAgain.data, { relation: RELATION() });
    assert.equal(countFollows(actor), 0, '重复取消关注仍然成功且不报错');
}

// A04：关注是私密书签。被关注的人看不到关注者，也读不到关注数；其他住民也只看到自己的列表。
async function caseFollowPrivacy() {
    const follower = makeUser('A04关注者');
    const target = makeUser('A04被关注者');
    const other = makeUser('A04旁观者');
    await follow('POST', follower, target);

    // 被关注者的关注列表仍为空：没有“谁关注了我”的入口
    const targetList = await following(target);
    expectNoStore(targetList, '被关注者的关注列表');
    assert.deepEqual(targetList.data, { following: [], limit: FOLLOW_LIMIT });

    // 旁观者读取的也是自己的列表
    const otherList = await following(other);
    assert.deepEqual(otherList.data, { following: [], limit: FOLLOW_LIMIT });

    // 主页 relation 只描述“观看者 → 这位住民”，不含粉丝或关注数
    const targetProfile = await profile(other, target);
    expectNoStore(targetProfile, '旁观者看被关注者主页');
    assert.deepEqual(targetProfile.data.relation, RELATION());
    assert.deepEqual(Object.keys(targetProfile.data.relation).sort(), ['blocked', 'can_block', 'can_follow', 'following', 'self']);
    assert.ok(!('followers' in targetProfile.data), '主页不应有 followers 字段');
    assert.ok(!('follower_count' in targetProfile.data), '主页不应有 follower_count 字段');
    assert.ok(!('following_count' in targetProfile.data), '主页不应有 following_count 字段');

    // 被关注者自己的 /users/me 也不含任何关注通知或粉丝字段
    const me = await api('GET', '/users/me', target);
    expectNoStore(me, '/users/me');
    const meKeys = Object.keys(me.data.user || {});
    assert.ok(!meKeys.some((key) => /follower|notif|follow_count|following_count/i.test(key)),
        `/users/me 不应透露粉丝或通知字段，实际 ${meKeys.join(',')}`);
    assert.ok(!/follower|关注了你|followed_by/i.test(me.text), `/users/me 响应不应包含关注通知：${me.text}`);
}

// A05：屏蔽会删掉我对 Ta 的关注；屏蔽期间不能关注；解除屏蔽不恢复关注；对方屏蔽我不影响我的关注。
async function caseBlocking() {
    const viewer = makeUser('A05关注者');
    const target = makeUser('A05目标');

    await follow('POST', viewer, target);
    assert.equal(isFollowing(viewer, target), true);

    // 我屏蔽 Ta：关注行被删掉，关系变为 blocked + can_follow false
    const blocked = await api('POST', `/users/${target}/block`, viewer);
    assert.deepEqual(blocked.data.relation, RELATION({ blocked: true, can_follow: false }));
    assert.equal(isFollowing(viewer, target), false, '屏蔽应删除我对 Ta 的关注');
    assert.deepEqual((await following(viewer)).data, { following: [], limit: FOLLOW_LIMIT });

    const blockedFollow = await follow('POST', viewer, target, { status: 409 });
    expectNoStore(blockedFollow, '屏蔽期间关注');
    assert.deepEqual(blockedFollow.data, { code: 'follow_blocked', error: '已屏蔽这位住民，解除屏蔽后才能关注' });
    assert.equal(isFollowing(viewer, target), false);

    // 屏蔽期间取消关注也幂等成功
    const blockedDelete = await follow('DELETE', viewer, target);
    assert.deepEqual(blockedDelete.data, { relation: RELATION({ blocked: true, can_follow: false }) });

    // 解除屏蔽：关注不会恢复；可以重新关注
    const unblocked = await api('DELETE', `/users/${target}/block`, viewer);
    assert.deepEqual(unblocked.data.relation, RELATION());
    assert.equal(isFollowing(viewer, target), false, '解除屏蔽不应恢复关注');

    await follow('POST', viewer, target);
    assert.equal(isFollowing(viewer, target), true);

    // 对方屏蔽我：不影响我关注 Ta，也不影响我的列表和主页 relation
    const reverse = await api('POST', `/users/${viewer}/block`, target);
    assert.deepEqual(reverse.data.relation, RELATION({ blocked: true, can_follow: false }));
    assert.equal(isFollowing(viewer, target), true, '对方屏蔽我不应删除我的关注');
    assert.deepEqual((await following(viewer)).data.following.map((row) => row.id), [target]);
    const relation = await profile(viewer, target);
    expectNoStore(relation, '对方屏蔽我时的主页 relation');
    assert.deepEqual(relation.data.relation, RELATION({ following: true }));
    assert.equal((await follow('POST', viewer, target)).data.relation.following, true);
}

// A06：封禁目标。POST 404；已关注的封禁目标不出现在列表里但关注行保留；仍可取消关注。
async function caseBannedTarget() {
    const viewer = makeUser('A06关注者');
    const followed = makeUser('A06已关注后封禁');
    const bannedBefore = makeUser('A06关注前已封禁', { banned: true });

    await follow('POST', viewer, followed);
    ban(followed);

    const list = await following(viewer);
    expectNoStore(list, '封禁目标的关注列表');
    assert.deepEqual(list.data.following, [], '封禁的住民不应出现在已关注列表');
    assert.equal(isFollowing(viewer, followed), true, '读列表不删除封禁目标的关注行');

    // 封禁对象不能被新关注
    const rejected = await follow('POST', viewer, bannedBefore, { status: 404 });
    assert.deepEqual(rejected.data, { error: '住民不存在' });

    // 但可以取消关注（幂等）
    const removed = await follow('DELETE', viewer, followed);
    expectNoStore(removed, '取消关注封禁住民');
    assert.deepEqual(removed.data, { relation: RELATION() });
    assert.equal(isFollowing(viewer, followed), false);
    const again = await follow('DELETE', viewer, followed);
    assert.deepEqual(again.data, { relation: RELATION() });
}

// A07：关注上限 200。第 201 位 409 follow_limit；达到上限后重复关注已关注的人仍幂等成功。
async function caseFollowLimit() {
    const viewer = makeUser('A07上限');
    const existing = [];
    sql.transaction(() => {
        for (let index = 0; index < FOLLOW_LIMIT - 1; index += 1) {
            const target = makeUser(`A07候选${index}`);
            sql.prepare('INSERT INTO UserFollow (user_id, followed_id, created_at) VALUES (?, ?, ?)').run(viewer, target, OLD_TIME);
            existing.push(target);
        }
    })();
    assert.equal(countFollows(viewer), FOLLOW_LIMIT - 1);

    const last = makeUser('A07第200位');
    const success = await follow('POST', viewer, last);
    assert.deepEqual(success.data, { relation: RELATION({ following: true }) });
    assert.equal(countFollows(viewer), FOLLOW_LIMIT);

    const overflow = makeUser('A07第201位');
    const rejected = await follow('POST', viewer, overflow, { status: 409 });
    expectNoStore(rejected, '超过关注上限');
    assert.deepEqual(rejected.data, { code: 'follow_limit', error: FOLLOW_LIMIT_ERROR });
    assert.equal(countFollows(viewer), FOLLOW_LIMIT);
    assert.equal(isFollowing(viewer, overflow), false);

    // 上限时重复关注已关注的人：幂等成功，不占新名额
    const repeat = await follow('POST', viewer, existing[0]);
    assert.deepEqual(repeat.data, { relation: RELATION({ following: true }) });
    assert.equal(countFollows(viewer), FOLLOW_LIMIT);

    // 取消一位后再关注新的人
    await follow('DELETE', viewer, existing[0]);
    assert.equal(countFollows(viewer), FOLLOW_LIMIT - 1);
    const next = await follow('POST', viewer, overflow);
    assert.deepEqual(next.data, { relation: RELATION({ following: true }) });
    assert.equal(countFollows(viewer), FOLLOW_LIMIT);
}

// A08：并发 / 重复提交。同一目标并发关注只产生一行；上限处两个不同目标只能成功一个。
async function caseConcurrentFollows() {
    const racer = makeUser('A08并发同一目标');
    const target = makeUser('A08目标');
    const submissions = await Promise.all(Array.from({ length: 5 }, () => follow('POST', racer, target, { status: null })));
    assert.deepEqual(submissions.map((response) => response.status), [200, 200, 200, 200, 200]);
    assert.equal(countFollows(racer), 1, '并发重复关注只能有一行');
    assert.equal(isFollowing(racer, target), true);

    const viewer = makeUser('A08上限并发');
    sql.transaction(() => {
        for (let index = 0; index < FOLLOW_LIMIT - 1; index += 1) {
            const candidate = makeUser(`A08候选${index}`);
            sql.prepare('INSERT INTO UserFollow (user_id, followed_id, created_at) VALUES (?, ?, ?)').run(viewer, candidate, OLD_TIME);
        }
    })();
    const left = makeUser('A08上限甲');
    const right = makeUser('A08上限乙');
    const attempts = await Promise.all([follow('POST', viewer, left, { status: null }), follow('POST', viewer, right, { status: null })]);
    assert.deepEqual(attempts.map((attempt) => attempt.status).sort(), [200, 409], '两个并发请求应一个成功一个超限');
    const failed = attempts.find((attempt) => attempt.status === 409);
    assert.deepEqual(failed.data, { code: 'follow_limit', error: FOLLOW_LIMIT_ERROR });
    assert.equal(countFollows(viewer), FOLLOW_LIMIT);
    const winners = attempts.filter((attempt) => attempt.status === 200).map((attempt) => attempt.data.relation.following);
    assert.deepEqual(winners, [true]);
}

// A09：账号注销后两个方向的关注行都消失，其他地方也不再出现。
async function caseAccountDeletionCascade() {
    const leaving = makeUser('A09注销者');
    const friend = makeUser('A09好友');
    await follow('POST', leaving, friend);
    await follow('POST', friend, leaving);
    assert.equal(countFollows(leaving), 1);
    assert.equal(countFollows(friend), 1);

    const removed = await api('DELETE', '/users/me', leaving);
    assert.equal(removed.status, 200);
    assert.equal(sql.prepare('SELECT COUNT(*) AS n FROM UserFollow WHERE user_id = ? OR followed_id = ?').get(leaving, leaving).n, 0,
        '注销后两个方向的关注行都应删除');
    assert.deepEqual((await following(friend)).data.following, []);
    assert.equal((await profile(friend, leaving, { status: 404 })).data.error, '住民不存在');
    assert.deepEqual((await search(friend, 'name', 'A09注销者')).data.results, [], '注销者不应出现在搜索里');
}

// A10：已关注列表字段、排序、头像、城市与隐私过滤。
async function caseFollowingList() {
    const viewer = makeUser('A10查看者');
    const old = makeUser('A10最早', { city: '关注城', province: '关注省', avatarUrl: 'https://cdn.example.test/old.webp' });
    const newerA = makeUser('A10较新甲', { avatarBlob: 'legacy-avatar' });
    const newerB = makeUser('A10较新乙');
    const banned = makeUser('A10封禁');
    const blocked = makeUser('A10屏蔽');
    for (const target of [old, newerA, newerB, banned, blocked]) await follow('POST', viewer, target);
    stampFollow(viewer, old, OLD_TIME);
    stampFollow(viewer, newerA, NEW_TIME);
    stampFollow(viewer, newerB, NEW_TIME);
    ban(banned);
    // 屏蔽通常会删除关注行；这里直接留下残留行，验证列表既过滤又不删除
    sql.prepare('INSERT INTO UserBlock (user_id, blocked_id) VALUES (?, ?)').run(viewer, blocked);

    const list = await following(viewer);
    expectNoStore(list, '已关注列表');
    assert.equal(list.data.limit, FOLLOW_LIMIT);
    const newerOrder = [newerA, newerB].sort();
    assert.deepEqual(list.data.following, [
        ...newerOrder.map((id) => ({
            id,
            username: id === newerA ? 'A10较新甲' : 'A10较新乙',
            avatar_url: id === newerA ? `/users/${newerA}/avatar/legacy` : null,
            has_avatar: id === newerA,
            city: null,
            followed_at: NEW_TIME
        })),
        {
            id: old,
            username: 'A10最早',
            avatar_url: 'https://cdn.example.test/old.webp',
            has_avatar: true,
            city: '关注城',
            followed_at: OLD_TIME
        }
    ]);
    assert.equal(sql.prepare('SELECT COUNT(*) AS n FROM UserFollow WHERE user_id = ?').get(viewer).n, 5,
        '读列表不删除封禁或屏蔽目标的残留关注行');

    // 私密：另一位住民读到的只有自己的列表
    const other = makeUser('A10旁观者');
    assert.deepEqual((await following(other)).data, { following: [], limit: FOLLOW_LIMIT });
}

// A11：主页与地点列表的 relation（游客 / 自己 / 已关注 / 屏蔽）。
async function caseProfileRelation() {
    const viewer = makeUser('A11查看者');
    const target = makeUser('A11目标');
    for (const route of [profile, places]) {
        const guest = await route(null, target);
        expectNoStore(guest, `${route.name} 游客`);
        assert.deepEqual(guest.data.relation, GUEST_RELATION);

        const self = await route(viewer, viewer);
        expectNoStore(self, `${route.name} 自己`);
        assert.deepEqual(self.data.relation, SELF_RELATION);

        const stranger = await route(viewer, target);
        expectNoStore(stranger, `${route.name} 未关注`);
        assert.deepEqual(stranger.data.relation, RELATION());

        await follow('POST', viewer, target);
        const followed = await route(viewer, target);
        expectNoStore(followed, `${route.name} 已关注`);
        assert.deepEqual(followed.data.relation, RELATION({ following: true }));

        await api('POST', `/users/${target}/block`, viewer);
        const blocked = await route(viewer, target);
        expectNoStore(blocked, `${route.name} 屏蔽后`);
        assert.deepEqual(blocked.data.relation, RELATION({ blocked: true, can_follow: false }));
        await api('DELETE', `/users/${target}/block`, viewer);
    }
}

// A12：搜索参数、作用域与长度边界（NFKC / Unicode 码位）。
async function caseSearchValidation() {
    const viewer = makeUser('A12搜索者');
    const invalid = async (query, label) => {
        const response = await api('GET', `/api/community/search?${query}`, viewer, { status: 400 });
        expectNoStore(response, label);
        assert.deepEqual(response.data, { code: 'search_invalid', error: response.data.error }, `${label} 应返回 search_invalid`);
        assert.ok(typeof response.data.error === 'string' && response.data.error.length > 0, `${label} 应带错误说明`);
        return response;
    };

    await invalid('', '缺少 scope 和 q');
    await invalid('scope=name', '缺少 q');
    await invalid('q=test', '缺少 scope');
    await invalid('scope=user&q=test', '非法 scope');
    await invalid('scope=Name&q=test', 'scope 大小写敏感');
    await invalid('scope=name&scope=region&q=test', '重复 scope');
    await invalid('scope=name&q=a&q=b', '重复 q');
    await invalid('scope=name&q=%20', '名字纯空格');
    await invalid('scope=name&q=%E3%80%80', '名字全角空格');
    await invalid('scope=name&q=%09', '名字制表符');
    await invalid('scope=name&q=' + 'x'.repeat(33), '名字 33 个字符');
    await invalid('scope=name&q=' + encodeURIComponent('😀'.repeat(33)), '名字 33 个码位（emoji）');
    await invalid('scope=name&q=' + encodeURIComponent('㍻'.repeat(16) + 'a'), '名字 NFKC 后 33 个字符');

    // 名字 1 / 32 个码位都合法；NFKC 后计数
    const one = await search(viewer, 'name', 'a');
    expectNoStore(one, '名字 1 个字符');
    assert.equal(one.data.scope, 'name');
    assert.equal(one.data.q, 'a');
    const max = await search(viewer, 'name', 'x'.repeat(32));
    assert.equal(max.status, 200);
    assert.equal(max.data.q, 'x'.repeat(32));
    const emojiMax = await search(viewer, 'name', '😀'.repeat(32));
    assert.equal(emojiMax.status, 200);
    const expanded = await search(viewer, 'name', '㍻'.repeat(16));
    assert.equal(expanded.status, 200);
    assert.equal(expanded.data.q, '平成'.repeat(16), 'q 应返回 NFKC / trim 后的值');

    // 地区：末尾后缀只去掉一个；去掉后 2–32 个码位
    for (const suffix of ['省', '市', '自治区', '特别行政区', '地区', '盟', '自治州', '区', '县']) {
        await invalid(`scope=region&q=${encodeURIComponent(suffix)}`, `地区只剩后缀“${suffix}”`);
    }
    await invalid('scope=region&q=' + encodeURIComponent('京市'), '地区去掉“市”后只剩 1 个字');
    await invalid('scope=region&q=' + encodeURIComponent('a'.repeat(33) + '市'), '地区去掉后缀后 33 个字');
    await invalid('scope=region&q=' + encodeURIComponent('😀'.repeat(33) + '市'), '地区去掉后缀后 33 个码位（emoji）');
    for (const value of ['杭州', '杭州市', '吉林省', '香港特别行政区', '内蒙古自治区', '延边朝鲜族自治州', 'a'.repeat(32) + '市', '😀'.repeat(32) + '市']) {
        const response = await search(viewer, 'region', value);
        expectNoStore(response, `合法地区词“${value}”`);
        assert.equal(response.status, 200);
    }
    const normalized = await search(viewer, 'region', '　吉林省　');
    assert.equal(normalized.data.q, '吉林省', '地区 q 应返回 NFKC / trim 后的原文');
}

// A13：名字搜索的匹配、排序、发现开关、屏蔽与隐私。
async function caseNameSearch() {
    const viewer = makeUser('NovaViewer', { discovery: false });
    const exact = makeUser('Nova', {
        avatarUrl: 'https://cdn.example.test/nova.webp',
        qq: 'qq-secret-991',
        phone: '+86 13900001111',
        mapSettings: '{"secret":"map-settings-xyz"}'
    });
    const exactWide = makeUser('ＮＯＶＡ');
    const prefixAlpha = makeUser('NovaAlpha');
    const prefixBeta = makeUser('NovaBeta', { noConsent: true });
    const prefixReverse = makeUser('NovaReverse');
    const containsLower = makeUser('aNovaContain');
    const containsUpper = makeUser('zNovaContain');
    const hidden = makeUser('NovaHidden', { discovery: false });
    const banned = makeUser('NovaBanned');
    const blocked = makeUser('NovaBlocked');

    ban(banned);
    await api('POST', `/users/${blocked}/block`, viewer);
    // 对方屏蔽查看者：只影响对方看到的内容，不把对方从我的搜索结果里去掉
    await api('POST', `/users/${viewer}/block`, prefixReverse);
    await follow('POST', viewer, exact);

    const response = await search(viewer, 'name', '　ＮＯＶＡ　');
    expectNoStore(response, '名字搜索');
    assert.deepEqual(response.data, {
        scope: 'name',
        q: 'NOVA',
        results: [
            ...([exact, exactWide].sort().map((id) => id === exact
                ? residentCard(exact, 'Nova', { avatarUrl: 'https://cdn.example.test/nova.webp', hasAvatar: true, following: true })
                : residentCard(exactWide, 'ＮＯＶＡ'))),
            residentCard(prefixAlpha, 'NovaAlpha'),
            residentCard(prefixBeta, 'NovaBeta'),
            residentCard(prefixReverse, 'NovaReverse'),
            residentCard(containsLower, 'aNovaContain'),
            residentCard(containsUpper, 'zNovaContain')
        ],
        truncated: false,
        limit: 20
    });
    // 排除：自己、关闭发现、封禁、我屏蔽的住民
    const returned = response.data.results.map((row) => row.id);
    for (const id of [viewer, hidden, banned, blocked]) {
        assert.ok(!returned.includes(id), `搜索结果不应包含 ${id}`);
    }
    // 结果只带住民名片与关注状态，不泄露 QQ / 手机号 / 设置 / 相似度 / 向量
    for (const row of response.data.results) {
        assert.deepEqual(Object.keys(row).sort(), ['avatar_url', 'city', 'following', 'has_avatar', 'id', 'username']);
    }
    for (const secret of ['qq-secret-991', '13900001111', 'map-settings-xyz']) {
        assert.ok(!response.text.includes(secret), `搜索结果不应泄露 ${secret}`);
    }
    assert.ok(!/similarity|vector|followers|following_count/i.test(response.text), '搜索结果不应带相似度、向量或关注数');
    assert.equal(response.data.results.filter((row) => row.following).map((row) => row.id).join(','), exact,
        '只有已关注的住民带 following: true');

    // 大小写不敏感；q 返回规范化后的输入
    const lower = await search(viewer, 'name', 'nova');
    assert.equal(lower.data.q, 'nova');
    assert.deepEqual(lower.data.results.map((row) => row.id), response.data.results.map((row) => row.id));
}

// A14：地区搜索。城市、省份、PlaceRegion 的省市关系都命中；没有城市的不出现；排序与关注标记。
async function caseRegionSearch() {
    const viewer = makeUser('RegionViewer', { discovery: false, city: '杭州市', province: '浙江省' });
    const hangzhou = makeUser('RegionHangzhou', { city: '杭州市', province: '浙江省' });
    const changchun = makeUser('RegionChangchun', { city: '长春市', province: '吉林省' });
    const jilin = makeUser('RegionJilin', { city: '吉林市' });
    const yanbian = makeUser('RegionYanbian', { city: '延边朝鲜族自治州' });
    const beijing = makeUser('RegionBeijing', { city: '北京市', province: '北京市' });
    const noCity = makeUser('RegionNoCity', { city: null, province: '吉林省' });
    const blankCity = makeUser('RegionBlankCity', { city: '   ', province: '浙江省' });
    const hidden = makeUser('RegionHidden', { discovery: false, city: '杭州市' });
    const banned = makeUser('RegionBanned', { city: '杭州市' });
    const blocked = makeUser('RegionBlocked', { city: '杭州市' });
    const reverse = makeUser('RegionReverse', { city: '杭州市' });

    ban(banned);
    await api('POST', `/users/${blocked}/block`, viewer);
    await api('POST', `/users/${viewer}/block`, reverse);
    await follow('POST', viewer, hangzhou);

    // 旧定位行 province 为空，靠 PlaceRegion 的“省 → 城市”关系命中省份搜索
    const placeId = sql.prepare("INSERT INTO Place (name) VALUES ('A14延边地点')").run().lastInsertRowid;
    sql.prepare('INSERT INTO PlaceRegion (place_id, province, city, checked_at) VALUES (?, ?, ?, 0)')
        .run(placeId, '吉林省', '延边朝鲜族自治州');

    const byCity = await search(viewer, 'region', '杭州');
    expectNoStore(byCity, '地区搜索-城市');
    assert.deepEqual(byCity.data, {
        scope: 'region',
        q: '杭州',
        results: [
            residentCard(hangzhou, 'RegionHangzhou', { city: '杭州市', following: true }),
            residentCard(reverse, 'RegionReverse', { city: '杭州市' })
        ],
        truncated: false,
        limit: 20
    });

    const byProvince = await search(viewer, 'region', '　吉林省　');
    assert.equal(byProvince.data.q, '吉林省');
    assert.deepEqual(byProvince.data.results.map((row) => row.id), [changchun, jilin, yanbian],
        '省份搜索应命中省份、城市和 PlaceRegion 展开的城市');

    const byPlaceRegion = await search(viewer, 'region', '延边朝鲜族自治州');
    assert.deepEqual(byPlaceRegion.data.results.map((row) => row.id), [yanbian]);

    const municipality = await search(viewer, 'region', '北京市');
    assert.deepEqual(municipality.data.results.map((row) => row.id), [beijing]);

    // 没有城市 / 城市是空白的住民不参与地区搜索
    for (const response of [byCity, byProvince, byPlaceRegion, municipality]) {
        const ids = response.data.results.map((row) => row.id);
        assert.ok(!ids.includes(noCity), '没有城市的住民不应出现');
        assert.ok(!ids.includes(blankCity), '城市为空白字符串的住民不应出现');
        assert.ok(!ids.includes(viewer), '自己不应出现');
        assert.ok(!ids.includes(hidden), '关闭同好发现的住民不应出现');
        assert.ok(!ids.includes(banned), '封禁的住民不应出现');
        assert.ok(!ids.includes(blocked), '我屏蔽的住民不应出现');
    }
    assert.equal((await search(viewer, 'region', '浙江')).data.results.map((row) => row.id).join(','), hangzhou,
        '省份包含关键词也应命中（空白城市的住民被排除）');
}

// A15：结果最多 20 条；更多时 truncated: true（名字与地区都一样）。
async function caseSearchTruncation() {
    const viewer = makeUser('A15查看者');
    const crowd = [];
    for (let index = 0; index < 21; index += 1) {
        crowd.push(makeUser(`A15Crowd${String(index).padStart(2, '0')}`, { city: '克劳德市', province: '克劳德省' }));
    }
    const byName = await search(viewer, 'name', 'A15Crowd');
    expectNoStore(byName, '名字搜索截断');
    assert.equal(byName.data.results.length, 20);
    assert.equal(byName.data.limit, 20);
    assert.equal(byName.data.truncated, true);
    assert.deepEqual(byName.data.results.map((row) => row.id), crowd.slice(0, 20));

    const byRegion = await search(viewer, 'region', '克劳德');
    expectNoStore(byRegion, '地区搜索截断');
    assert.equal(byRegion.data.results.length, 20);
    assert.equal(byRegion.data.limit, 20);
    assert.equal(byRegion.data.truncated, true);
    assert.deepEqual(byRegion.data.results.map((row) => row.id), crowd.slice(0, 20));

    // 删掉一位后刚好 20 条，不再截断
    sql.prepare('DELETE FROM User WHERE id = ?').run(crowd[20]);
    const exact = await search(viewer, 'name', 'A15Crowd');
    assert.equal(exact.data.results.length, 20);
    assert.equal(exact.data.truncated, false);
}

// A16：搜索走现有的 search 限流；关注接口不受影响。
async function caseSearchRateLimit() {
    const viewer = makeUser('A16限流查看者');
    const target = makeUser('A16关注目标');
    resetRateLimit();
    process.env.ANTI_SCRAPE_MODE = 'enforce';
    process.env.ANTI_SCRAPE_LIMITS = JSON.stringify({ search: { user: [{ limit: 1, per: 'day' }] } });
    try {
        const first = await search(viewer, 'name', 'A16');
        expectNoStore(first, '限流前搜索');
        assert.equal(first.status, 200);
        const limited = await search(viewer, 'name', 'A16', { status: 429 });
        expectNoStore(limited, '限流后搜索');
        assert.equal(limited.data.code, 'rate_limited');
        // 另一个住民仍然可以搜索
        const other = await search(target, 'name', 'A16');
        assert.equal(other.status, 200);
        // 关注接口不占用 search 限流
        const followed = await follow('POST', viewer, target);
        assert.deepEqual(followed.data, { relation: RELATION({ following: true }) });
    } finally {
        process.env.ANTI_SCRAPE_MODE = 'off';
        process.env.ANTI_SCRAPE_LIMITS = '';
        resetRateLimit();
    }
}

// ---------- 启动 ----------

async function main() {
    init();
    const app = express();
    app.use(express.json());
    app.use('/users', require('../../modules/accounts/routes/users'));
    app.use('/api/community', require('../../modules/community/routes/community'));
    server = await new Promise((resolve) => {
        const listener = app.listen(0, '127.0.0.1', () => resolve(listener));
    });

    await testCase('A01 关注接口需要登录，所有响应 no-store', caseAuthAndCache);
    await testCase('A02 目标不存在 404 / 关注自己 400 follow_self', caseMissingAndSelf);
    await testCase('A03 关注成功、重复关注幂等、取消关注幂等', caseFollowIdempotent);
    await testCase('A04 关注是私密书签，不透露谁关注了我', caseFollowPrivacy);
    await testCase('A05 屏蔽删除关注、屏蔽期间不能关注、解除不恢复', caseBlocking);
    await testCase('A06 封禁目标：POST 404、列表过滤、可取消关注', caseBannedTarget);
    await testCase('A07 关注上限 200 与达到上限后的幂等', caseFollowLimit);
    await testCase('A08 并发关注与上限竞争', caseConcurrentFollows);
    await testCase('A09 账号注销后双向关注行消失', caseAccountDeletionCascade);
    await testCase('A10 已关注列表字段、排序、头像、城市与过滤', caseFollowingList);
    await testCase('A11 主页与地点列表的 relation 矩阵', caseProfileRelation);
    await testCase('A12 搜索参数、作用域与长度边界', caseSearchValidation);
    await testCase('A13 名字搜索匹配、排序、发现与隐私', caseNameSearch);
    await testCase('A14 地区搜索城市 / 省份 / PlaceRegion', caseRegionSearch);
    await testCase('A15 搜索结果最多 20 条与 truncated', caseSearchTruncation);
    await testCase('A16 搜索限流与关注接口隔离', caseSearchRateLimit);

    const passed = results.filter((result) => result.ok).length;
    const failed = results.length - passed;
    console.log(`\nAcceptance summary: ${passed} passed, ${failed} failed, ${results.length} total`);
    if (failed) process.exitCode = 1;
}

main().catch((error) => {
    console.error(error);
    process.exitCode = 1;
}).finally(async () => {
    if (server) await new Promise((resolve) => server.close(resolve));
    sql.close();
    fs.rmSync(temp, { recursive: true, force: true });
});
