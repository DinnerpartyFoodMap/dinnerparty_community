'use strict';

/*
 * 翻译接口验收测试：只覆盖已有 test_translations.js / test_translation_text.js 没覆盖到的
 * 权限组合、键与值的对应、并发、边界长度、Markdown/链接/emoji/换行和奇怪的输入。
 * 使用临时 SQLite、真实路由、注入的假模型和 Redis 替身，不访问网络。
 */

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { randomBytes, randomUUID } = require('node:crypto');
const { setTimeout: delay } = require('node:timers/promises');
const express = require('express');
const jwt = require('jsonwebtoken');

const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'yuyuko-translation-acceptance-'));
const JWT_SECRET = 'translation-acceptance-test-secret-0123456789abcdef';
Object.assign(process.env, {
    DB_FILE: path.join(temp, 'test.sqlite'), LOG_TO_FILE: 'false', LOG_TO_CONSOLE: 'false',
    JWT_SECRET, SILICONFLOW_API_KEY: '', DEEPSEEK_API_KEY: '', TRANSLATION_ENABLED: 'true',
    ANTI_SCRAPE_MODE: 'off', TRANSLATION_MODEL: 'tencent/Hunyuan-MT-7B', TRANSLATION_TIMEOUT_MS: '20000',
    TRANSLATION_USER_HOURLY_LIMIT: '600', TRANSLATION_GUEST_HOURLY_LIMIT: '600'
});
require.cache[require.resolve('../../infrastructure/redis')] = { exports: { isReady: () => false } };
const { db, init } = require('../../infrastructure/database');
const limiter = require('../../http/middleware/rateLimit');
const { createTranslationService } = require('../../modules/translation/services/translationService');
const { TranslationStore } = require('../../modules/translation/services/translationStore');
const { createTranslationRouter } = require('../../modules/translation/routes/translations');
const { isChinese } = require('../../modules/translation/services/translationText');
require('../../modules/ratings/services/ratingSummaryAdapter').ratingsReadMiddleware = (_req, _res, next) => next();
require('../../modules/ratings/services/ratingEstimateAdapter').ratingViews = async () => ({ estimates: [], predictions: [] });

const sql = db._raw;
let now = Date.UTC(2026, 11, 8, 9, 30);
const cache = new Map();
const counters = new Map();
const charges = [];
const redis = {
    ready: true,
    isReady() { return this.ready; },
    async mget(keys) {
        return keys.map(key => {
            assert.match(key, /^translation:text:[a-f0-9]{64}$/);
            const entry = cache.get(key);
            return entry?.until > now ? entry.text : null;
        });
    },
    async set(key, text, flag, ttl) {
        assert.equal(flag, 'EX');
        assert.equal(ttl, 30 * 86400);
        cache.set(key, { text, until: now + ttl * 1000 });
    },
    async eval(script, keys, key, limit, count, expiry) {
        assert.match(script, /INCRBY/);
        assert.equal(keys, 1);
        assert.ok(expiry > 0);
        assert.match(key, /^translation:quota:\d+:/);
        const current = counters.get(key) || 0;
        if (current >= limit) return 0;
        charges.push([key, count]);
        counters.set(key, current + count);
        return 1;
    }
};

const store = new TranslationStore({ redis: () => redis, now: () => now });
const calls = [];
function sourceOf(prompt) {
    const instruction = prompt.split(/\n\n(?=下面是美食地图|把下面的文本翻译成)/u).at(-1);
    return instruction.slice(instruction.indexOf('\n\n') + 2);
}
let sequence = 0;
const fixedJapanese = (source) => ({
    text: source.replace(/[^\r\n]+/gu, (line) => line.trim() ? `日本語訳${++sequence}です。` : line)
});
let respond = fixedJapanese;
async function complete(prompt, options) {
    const source = sourceOf(prompt);
    calls.push({ prompt, source, options });
    return respond(source, prompt, calls.length);
}
const service = (options) => createTranslationService({ complete, configured: () => true, store, retryMs: 1, ...options });

/* ---------------------------------------------------------------- 数据 */

const users = {};
function addUser(name, admin = null, banned = 0) {
    const id = randomUUID();
    sql.prepare('INSERT INTO User(id, username, password, admin_level, is_banned) VALUES (?, ?, ?, ?, ?)').run(id, name, 'unused', admin, banned);
    return { id, token: jwt.sign({ id }, JWT_SECRET) };
}
function addPlace({ description = '', creator = users.owner, status = 'visible', lng = 113.3, lat = 23.1, name = '验收测试餐厅' } = {}) {
    return Number(sql.prepare(
        'INSERT INTO Place(name, description, category, latitude, longitude, creator_id, moderation_status) VALUES (?, ?, ?, ?, ?, ?, ?)'
    ).run(name, description, '面食', lat, lng, creator.id, status).lastInsertRowid);
}
function addComment(placeId, writer, content, { status = 'visible' } = {}) {
    return Number(sql.prepare(
        "INSERT INTO Comment(place_id, user_id, content, source, moderation_status, time) VALUES (?, ?, ?, 'resident', ?, CURRENT_TIMESTAMP)"
    ).run(placeId, writer.id, content, status).lastInsertRowid);
}
function addDinner({ visibility = 'public', key = null, title = '周末一起吃饭', description = '找家小店坐坐' } = {}) {
    return Number(sql.prepare(
        'INSERT INTO DinnerEvent(creator_id, title, description, place_name, visibility, share_key) VALUES (?, ?, ?, ?, ?, ?)'
    ).run(users.owner.id, title, description, '不翻译的餐厅', visibility, key).lastInsertRowid);
}
function joinDinner(dinnerId, user) {
    sql.prepare('INSERT INTO DinnerParticipant(dinner_id, user_id) VALUES (?, ?)').run(dinnerId, user.id);
}
function addProposal(dinnerId, user, places = ['提案地点']) {
    sql.prepare('INSERT INTO DinnerProposal(dinner_id, user_id, places, times) VALUES (?, ?, ?, ?)')
        .run(dinnerId, user.id, JSON.stringify(places), '[]');
}
function addDinnerComment(dinnerId, proposalUser, author, content) {
    return Number(sql.prepare(
        "INSERT INTO DinnerProposalComment(dinner_id, proposal_user_id, author_id, content, created_at) VALUES (?, ?, ?, ?, 'now')"
    ).run(dinnerId, proposalUser.id, author.id, content).lastInsertRowid);
}
function addDiary(snapshot) {
    const id = randomBytes(16).toString('base64url');
    sql.prepare("INSERT INTO Journey(id, user_id, document, created_at, updated_at) VALUES (?, ?, '{}', 'now', 'now')").run(id, users.owner.id);
    sql.prepare("INSERT INTO JourneyPublication(id, journey_id, user_id, source_revision, version, status, snapshot, updated_at) VALUES (?, ?, ?, 1, 1, 'active', ?, 'now')")
        .run(id, id, users.owner.id, JSON.stringify({ media_ids: [], ...snapshot }));
    return id;
}
function gate() {
    let open;
    const waiting = new Promise(resolve => { open = resolve; });
    return { waiting, open };
}
async function until(predicate) {
    for (let i = 0; i < 1000; i++) {
        if (predicate()) return;
        await delay(2);
    }
    assert.fail('fake model did not reach expected state');
}
const upstreamError = (status) => Object.assign(new Error('fake upstream failure'), { httpStatus: status });

/* ---------------------------------------------------------------- HTTP 与断言 */

const app = express();
app.set('trust proxy', 'loopback');
app.use('/api/translations', createTranslationRouter({ service: service() }));
app.use('/unavailable', createTranslationRouter({ service: service({ configured: () => false }) }));
app.use('/places', require('../../modules/places/routes/places'));
app.use('/dinners', require('../../modules/community/routes/dinners'));
app.use('/api/public/journeys', require('../../modules/journeys/routes/publicJourneys'));

let server;
let base;
function post(body, { who, ip, endpoint = '/api/translations', signal } = {}) {
    return fetch(base + endpoint, {
        method: 'POST', signal,
        headers: {
            'Content-Type': 'application/json',
            ...(who && { Authorization: 'Bearer ' + who.token }),
            ...(ip && { 'X-Forwarded-For': ip })
        },
        body: typeof body === 'string' ? body : JSON.stringify(body)
    });
}
function get(pathname, { who } = {}) {
    return fetch(base + pathname, { headers: who ? { Authorization: 'Bearer ' + who.token } : {} });
}
async function expect(promise, status = 200, code) {
    const response = await promise;
    const data = await response.json();
    assert.equal(response.headers.get('Cache-Control'), 'private, no-store');
    assert.equal(response.status, status, JSON.stringify(data));
    if (code) {
        assert.equal(data.code, code);
        assert.match(data.error, /\p{Script=Han}/u);
    }
    if (status === 429) assert.equal(response.headers.get('Retry-After'), String(data.retry_after));
    assert.equal(data.model, undefined);
    return data;
}
const placeBody = (id, fields) => ({ kind: 'place', id, target: 'ja', ...(fields ? { fields } : {}) });
const dinnerBody = (id, key) => ({ kind: 'dinner', id, target: 'ja', ...(key !== undefined ? { key } : {}) });
const diaryBody = (id) => ({ kind: 'diary', id, target: 'ja' });

/* ---------------------------------------------------------------- 用例 */

async function testRequestValidation() {
    const placeId = addPlace({ description: '校验请求用的正常描述' });
    await expect(post(placeBody(placeId)));

    const invalid = [
        () => placeBody(true),
        () => placeBody(false),
        () => placeBody(1.5),
        () => placeBody(0),
        () => placeBody(-1),
        () => placeBody(' 1'),
        () => placeBody('1 '),
        () => placeBody('１'),
        () => placeBody('1.0'),
        () => placeBody(''),
        () => placeBody(null),
        () => placeBody({}),
        () => placeBody([placeId]),
        () => ({ ...placeBody(placeId), kind: 'Place' }),
        () => ({ ...placeBody(placeId), target: 'en' }),
        () => ({ ...placeBody(placeId), target: null }),
        () => ({ ...placeBody(placeId), fields: [] }),
        () => ({ ...placeBody(placeId), fields: ['description', 'comments', 'comments'] }),
        () => ({ ...placeBody(placeId), fields: ['description', 'title'] }),
        () => ({ ...placeBody(placeId), fields: 'description' }),
        () => ({ ...dinnerBody(1), fields: ['title'] }),
        () => ({ ...placeBody(placeId), key: '' }),
        () => ({ ...placeBody(placeId), token: 'x' }),
        () => ({ kind: 'diary', id: 'A'.repeat(21), target: 'ja' }),
        () => ({ kind: 'diary', id: 'A'.repeat(23), target: 'ja' }),
        () => ({ kind: 'diary', id: 'A'.repeat(21) + '!', target: 'ja' }),
        () => ({ kind: 'diary', id: 'A'.repeat(22), target: 'ja', fields: ['description'] }),
        () => ({ kind: 'diary', id: 1, target: 'ja' })
    ];
    const callCheckpoint = calls.length;
    const chargeCheckpoint = charges.length;
    for (const build of invalid) {
        await expect(post(build()), 400, 'translation_invalid');
    }
    assert.equal(calls.length, callCheckpoint, 'invalid requests must not reach the model');
    assert.equal(charges.length, chargeCheckpoint, 'invalid requests must not consume quota');

    for (const [label, body, options] of [
        ['malformed JSON', '{"kind":', {}],
        ['body is a JSON string', '"place"', {}],
        ['body is a JSON number', '1', {}],
        ['body is too large', JSON.stringify({ ...placeBody(placeId), pad: 'x'.repeat(5000) }), {}]
    ]) {
        const response = await fetch(base + '/api/translations', {
            method: 'POST', headers: { 'Content-Type': 'application/json' }, body
        });
        const data = await response.json();
        assert.equal(response.status, 400, label + ': ' + JSON.stringify(data));
        assert.equal(data.code, 'translation_invalid', label);
    }
    const plain = await fetch(base + '/api/translations', {
        method: 'POST', headers: { 'Content-Type': 'text/plain' }, body: JSON.stringify(placeBody(placeId))
    });
    assert.equal(plain.status, 400);
    assert.equal((await plain.json()).code, 'translation_invalid');

    // 合法但少见的写法：数字字符串、安全整数上限、字段顺序反过来、空 key
    const numericString = await expect(post(placeBody(String(placeId), ['comments', 'description'])));
    assert.equal(numericString.id, placeId);
    assert.equal(typeof numericString.id, 'number');
    assert.deepEqual(Object.keys(numericString.texts), ['description']);
    await expect(post(placeBody(String(Number.MAX_SAFE_INTEGER))), 404, 'not_found');
    await expect(post(dinnerBody(addDinner({ visibility: 'public' }), '')), 200);
    const longKey = 'k'.repeat(256);
    await expect(post(dinnerBody(addDinner({ visibility: 'private', key: longKey }), longKey)), 200);
    await expect(post(dinnerBody(addDinner({ visibility: 'private', key: 'k' }), 'k'.repeat(257))), 400, 'translation_invalid');
}

async function testPlaceKeysAndPermissions() {
    const placeId = addPlace({ description: '招牌红烧肉，分量很足' });
    const visibleA = addComment(placeId, users.other, '酸菜鱼太咸了');
    const visibleB = addComment(placeId, users.member, '服务态度很慢');
    const pendingOwn = addComment(placeId, users.owner, '还没过审的评论', { status: 'pending' });
    const banned = addComment(placeId, users.banned, '封禁者写的评论');
    const blocked = addComment(placeId, users.blocked, '被屏蔽者的评论');
    const japanese = addComment(placeId, users.viewer, 'とてもおいしいです');
    sql.prepare('INSERT INTO UserBlock(user_id, blocked_id) VALUES (?, ?)').run(users.viewer.id, users.blocked.id);

    const translations = new Map([
        ['招牌红烧肉，分量很足', '看板の紅焼肉はボリューム満点です。'],
        ['酸菜鱼太咸了', '酸菜魚は塩辛すぎます。'],
        ['服务态度很慢', '接客がとても遅いです。'],
        ['还没过审的评论', 'まだ審査中のコメントです。'],
        ['封禁者写的评论', '凍結された人のコメントです。'],
        ['被屏蔽者的评论', 'ブロックした人のコメントです。'],
        ['とてもおいしいです', 'AMAP']
    ]);
    respond = (source) => {
        const text = translations.get(source);
        assert.ok(text, 'unexpected model source: ' + source);
        return { text };
    };

    const guest = await expect(post(placeBody(placeId)));
    assert.deepEqual(guest.texts, {
        description: translations.get('招牌红烧肉，分量很足'),
        ['comment:' + visibleA]: translations.get('酸菜鱼太咸了'),
        ['comment:' + visibleB]: translations.get('服务态度很慢'),
        ['comment:' + blocked]: translations.get('被屏蔽者的评论')
    }, '游客看不到待审和有封禁作者的评论，但看得到未被自己屏蔽者的评论');
    assert.equal(guest.texts['comment:' + pendingOwn], undefined);
    assert.equal(guest.texts['comment:' + banned], undefined);
    assert.equal(guest.texts['comment:' + japanese], undefined);

    const viewer = await expect(post(placeBody(placeId), { who: users.viewer }));
    assert.deepEqual(Object.keys(viewer.texts).sort(), ['comment:' + visibleA, 'comment:' + visibleB, 'description'].sort(),
        '查看者屏蔽的人，其评论不在结果里');

    const owner = await expect(post(placeBody(placeId), { who: users.owner }));
    assert.equal(owner.texts['comment:' + pendingOwn], translations.get('还没过审的评论'),
        '作者看得到自己审核中的评论，翻译范围与地点详情一致');

    // 与 GET /places/:id 的评论可见范围逐项对比
    for (const who of [null, users.viewer, users.owner, users.admin]) {
        const detail = await get('/places/' + placeId, { who });
        assert.equal(detail.status, 200);
        const data = await detail.json();
        const expected = data.comments.filter((comment) => isChinese(comment.content)).map((comment) => 'comment:' + comment.id).sort();
        const actual = Object.keys((await expect(post(placeBody(placeId), { who }))).texts)
            .filter((key) => key.startsWith('comment:')).sort();
        assert.deepEqual(actual, expected, '评论键必须与地点详情一致（' + (who?.id || 'guest') + '）');
    }

    // 字段只选一项时不返回另一项的键，顺序不影响结果
    const commentsOnly = await expect(post(placeBody(placeId, ['comments'])));
    assert.equal(commentsOnly.texts.description, undefined);
    assert.ok(Object.keys(commentsOnly.texts).every((key) => key.startsWith('comment:')));
    const descriptionOnly = await expect(post(placeBody(placeId, ['description'])));
    assert.deepEqual(Object.keys(descriptionOnly.texts), ['description']);
    const reversed = await expect(post(placeBody(placeId, ['comments', 'description']), { who: users.owner }));
    assert.equal(reversed.texts.description, translations.get('招牌红烧肉，分量很足'));
    assert.equal(reversed.texts['comment:' + pendingOwn], translations.get('还没过审的评论'));

    respond = fixedJapanese;
}

async function testDinnerKeysAndAccess() {
    const publicDinner = addDinner({ title: '周末吃火锅', description: '一起找家店坐坐' });
    joinDinner(publicDinner, users.member);
    joinDinner(publicDinner, users.other);
    addProposal(publicDinner, users.member, ['老王面馆']);
    addProposal(publicDinner, users.other, ['小李烧烤']);
    const commentA = addDinnerComment(publicDinner, users.member, users.member, '这家我常去');
    const commentB = addDinnerComment(publicDinner, users.member, users.other, '周末人很多');
    const commentC = addDinnerComment(publicDinner, users.other, users.member, '我想吃烤肉');

    const translations = new Map([
        ['周末吃火锅', '週末に火鍋を食べます。'],
        ['一起找家店坐坐', '一緒にお店を探しましょう。'],
        ['这家我常去', 'この店にはよく行きます。'],
        ['周末人很多', '週末はとても混みます。'],
        ['我想吃烤肉', '焼肉が食べたいです。']
    ]);
    respond = (source) => ({ text: translations.get(source) || '提案の場所は翻訳しません。' });

    const guest = await expect(post(dinnerBody(publicDinner)));
    assert.deepEqual(guest.texts, {
        title: translations.get('周末吃火锅'), description: translations.get('一起找家店坐坐')
    });
    assert.equal(calls.some(({ source }) => source === '老王面馆' || source === '小李烧烤'), false, '提案地点不翻译');

    const member = await expect(post(dinnerBody(publicDinner), { who: users.member }));
    assert.deepEqual(member.texts, {
        title: translations.get('周末吃火锅'), description: translations.get('一起找家店坐坐'),
        ['comment:' + commentA]: translations.get('这家我常去'),
        ['comment:' + commentB]: translations.get('周末人很多'),
        ['comment:' + commentC]: translations.get('我想吃烤肉')
    }, '成员能看到所有提案评论，且每条评论对到自己的编号');

    const other = await expect(post(dinnerBody(publicDinner), { who: users.other }));
    assert.equal(other.texts['comment:' + commentC], translations.get('我想吃烤肉'));
    assert.equal(other.texts['comment:' + commentA], translations.get('这家我常去'));

    const secretKey = randomBytes(16).toString('base64url');
    const privateDinner = addDinner({ visibility: 'private', key: secretKey });
    joinDinner(privateDinner, users.member);
    addProposal(privateDinner, users.member);
    const privateComment = addDinnerComment(privateDinner, users.member, users.member, '私密聚餐里的提案评论');
    translations.set('私密聚餐里的提案评论', '非公開のコメントです。');

    await expect(post(dinnerBody(privateDinner)), 404, 'not_found');
    await expect(post(dinnerBody(privateDinner), { who: users.other }), 404, 'not_found');
    await expect(post(dinnerBody(privateDinner, 'wrong-key')), 404, 'not_found');
    await expect(post(dinnerBody(privateDinner, secretKey + '#chat')), 200);
    await expect(post(dinnerBody(privateDinner), { who: users.owner }), 200);
    await expect(post(dinnerBody(privateDinner), { who: users.member }), 200);
    // 管理员是聚餐详情的审核者，能看私密聚餐但只读
    await expect(post(dinnerBody(privateDinner), { who: users.admin }), 200);

    const keyHolder = await expect(post(dinnerBody(privateDinner, secretKey)));
    assert.deepEqual(Object.keys(keyHolder.texts), ['title', 'description'],
        '只有密钥的非成员能看详情，但拿不到提案评论');
    const privateMember = await expect(post(dinnerBody(privateDinner), { who: users.member }));
    assert.equal(privateMember.texts['comment:' + privateComment], translations.get('私密聚餐里的提案评论'));
    const privateAdmin = await expect(post(dinnerBody(privateDinner), { who: users.admin }));
    assert.equal(privateAdmin.texts['comment:' + privateComment], translations.get('私密聚餐里的提案评论'));
    const otherPrivate = addDinner({ visibility: 'private', key: randomBytes(16).toString('base64url') });
    await expect(post(dinnerBody(otherPrivate, secretKey)), 404, 'not_found');

    // 与 GET /dinners/:id 的可见性一致
    for (const [who, key] of [[null, undefined], [users.member, undefined], [users.other, undefined], [users.owner, undefined], [users.admin, undefined], [null, secretKey]]) {
        const query = key ? '?key=' + encodeURIComponent(key) : '';
        const detail = await get('/dinners/' + privateDinner + query, { who });
        const translated = await post(dinnerBody(privateDinner, key), { who });
        assert.equal(translated.status, detail.status, '私密聚餐可见性必须与详情接口一致');
        if (detail.status === 200) {
            const data = await detail.json();
            const result = await translated.json();
            const expectedComments = data.members.flatMap((entry) => entry.proposal?.comments || []).map((comment) => 'comment:' + comment.id).sort();
            const actualComments = Object.keys(result.texts).filter((name) => name.startsWith('comment:')).sort();
            assert.deepEqual(actualComments, expectedComments, '提案评论范围必须与详情接口一致');
        }
    }

    respond = fixedJapanese;
}

async function testDiaryKeysAndContent() {
    const multiline = '**强烈推荐** 这家店 😋\n\n[避雷指南](https://example.com/x?y=1)\n最后一行';
    const diary = addDiary({
        title: '秋日探店记', summary: '', text: multiline,
        stops: [
            { id: 'stop-one', name: '不翻译的店名', excerpt: [{ text: '入口即化的红烧肉' }, { text: 'ラーメン' }, { text: '服务态度很好' }] },
            { id: 'stop_two', name: '另一家', excerpt: [{ text: '' }, { text: '排队排了很久' }] },
            { id: 'stop:with:colon', name: '奇怪的编号', excerpt: [{ text: '最后一段摘录' }] }
        ]
    });
    const translations = new Map([
        ['秋日探店记', '秋の食べ歩き記です。'],
        ['**强烈推荐** 这家店 😋\n\n[不推荐指南](https://example.com/x?y=1)\n最后一行', '**とてもおすすめ** のお店です 😋\n\n[参考](https://example.com/x?y=1)\n最後の行です。'],
        ['入口即化的红烧肉', '口の中でとろける紅焼肉です。'],
        ['服务态度很好', '接客がとても良いです。'],
        ['排队排了很久', 'とても長く並びました。'],
        ['最后一段摘录', '最後の抜粋です。']
    ]);
    respond = (source, prompt) => {
        const text = translations.get(source);
        assert.ok(text, 'unexpected diary source: ' + source);
        if (source.includes('https://')) {
            assert.match(prompt, /https:\/\/example\.com\/x\?y=1/u, '链接必须原样送到模型');
            assert.doesNotMatch(prompt, /避雷/u, '行话必须改写成不推荐');
            assert.match(prompt, /😋/u, 'emoji 必须保留');
        }
        return { text };
    };

    const data = await expect(post(diaryBody(diary)));
    assert.deepEqual(data.texts, {
        title: translations.get('秋日探店记'),
        text: translations.get('**强烈推荐** 这家店 😋\n\n[不推荐指南](https://example.com/x?y=1)\n最后一行'),
        'stop:stop-one:0': translations.get('入口即化的红烧肉'),
        'stop:stop-one:2': translations.get('服务态度很好'),
        'stop:stop_two:1': translations.get('排队排了很久'),
        'stop:stop:with:colon:0': translations.get('最后一段摘录')
    }, '摘要为空时不出现 summary；日语摘录不翻译；摘录序号保留原数组位置');
    assert.match(data.texts.text, /\n\n/u, '译文必须保留原文的空行');
    assert.doesNotMatch(data.texts.text, /避雷/u);

    // 一篇没有中文的公开日记：不调用模型、不扣额度
    const english = addDiary({
        title: 'A day in Guangzhou', summary: 'Great food', text: 'We ate a lot.',
        stops: [{ id: 's', excerpt: [{ text: 'Very tasty' }, { text: '😍' }] }]
    });
    const callCheckpoint = calls.length;
    const chargeCheckpoint = charges.length;
    const empty = await expect(post(diaryBody(english)));
    assert.deepEqual(empty, { kind: 'diary', id: english, target: 'ja', texts: {}, pending: 0, failed: 0 });
    assert.equal(calls.length, callCheckpoint);
    assert.equal(charges.length, chargeCheckpoint);

    // 只有空白/数字/网址/emoji 的摘录也不算中文
    const symbols = addDiary({
        title: '12345', summary: '', text: '',
        stops: [{ id: 's', excerpt: [{ text: 'https://example.com/a' }, { text: '😍👍' }, { text: '   ' }] }]
    });
    assert.deepEqual((await expect(post(diaryBody(symbols)))).texts, {});
    assert.equal(calls.length, callCheckpoint);

    respond = fixedJapanese;
}

async function testNoChineseAndQuota() {
    const placeId = addPlace({
        description: 'Great noodles, huge portions, cash only',
        name: 'English only'
    });
    addComment(placeId, users.other, 'とてもおいしい');
    addComment(placeId, users.member, '12345');
    addComment(placeId, users.viewer, 'https://example.com/a');
    const callCheckpoint = calls.length;
    const chargeCheckpoint = charges.length;
    const empty = await expect(post(placeBody(placeId)));
    assert.deepEqual(empty, { kind: 'place', id: placeId, target: 'ja', texts: {}, pending: 0, failed: 0 });
    assert.equal(calls.length, callCheckpoint);
    assert.equal(charges.length, chargeCheckpoint);

    // 中文只藏在游客看不到的评论里：同样不调用模型
    const hiddenPlace = addPlace({ description: 'ラーメン' });
    addComment(hiddenPlace, users.owner, '只有作者看得到的中文评论', { status: 'pending' });
    assert.deepEqual((await expect(post(placeBody(hiddenPlace)))).texts, {});
    assert.equal(calls.length, callCheckpoint);

    // 额度为 0 时，无中文内容仍能成功（不扣额度），中文内容才被限流
    process.env.TRANSLATION_GUEST_HOURLY_LIMIT = '0';
    try {
        const ip = '198.51.100.77';
        assert.deepEqual((await expect(post(placeBody(placeId), { ip }))).texts, {});
        assert.equal(calls.length, callCheckpoint);
        await expect(post(placeBody(addPlace({ description: '额度为零时的新中文' })), { ip }), 429, 'translation_limited');
    } finally {
        process.env.TRANSLATION_GUEST_HOURLY_LIMIT = '600';
    }
}

async function testDuplicateSegmentsAndConcurrency() {
    // 简介和两条评论原文相同：一次上游调用、一次扣额，三个键值一致
    const same = '好吃到跺脚';
    const placeId = addPlace({ description: same });
    const commentA = addComment(placeId, users.other, same);
    const commentB = addComment(placeId, users.viewer, same);
    respond = () => ({ text: '足を踏み鳴らすほどおいしいです。' });
    const callCheckpoint = calls.length;
    const chargeCheckpoint = charges.length;
    const duplicate = await expect(post(placeBody(placeId)));
    assert.equal(calls.length, callCheckpoint + 1, '相同原文只调用一次模型');
    assert.equal(charges.slice(chargeCheckpoint).reduce((sum, [, count]) => sum + count, 0), 1, '相同原文只扣一段额度');
    assert.deepEqual(duplicate.texts, {
        description: '足を踏み鳴らすほどおいしいです。',
        ['comment:' + commentA]: '足を踏み鳴らすほどおいしいです。',
        ['comment:' + commentB]: '足を踏み鳴らすほどおいしいです。'
    });

    // 两个不同地点、相同原文、同时请求：共享一次上游调用，各自拿到正确的键
    const left = addPlace({ description: '汤底很浓郁' });
    const right = addPlace({ description: '汤底很浓郁' });
    const once = gate();
    let active = 0;
    respond = async (source) => {
        active++;
        await once.waiting;
        active--;
        return { text: 'スープがとても濃厚です。' };
    };
    const leftStart = calls.length;
    const chargeStart = charges.length;
    const leftRequest = expect(post(placeBody(left), { ip: '203.0.113.8' }));
    const rightRequest = expect(post(placeBody(right), { ip: '203.0.113.8' }));
    await until(() => calls.length > leftStart);
    await delay(15);
    assert.equal(calls.length, leftStart + 1, '跨对象相同原文只调用一次');
    once.open();
    const [leftData, rightData] = await Promise.all([leftRequest, rightRequest]);
    assert.equal(leftData.texts.description, 'スープがとても濃厚です。');
    assert.equal(rightData.texts.description, 'スープがとても濃厚です。');
    assert.equal(charges.slice(chargeStart).reduce((sum, [, count]) => sum + count, 0), 1, '共享任务不重复扣额');

    // 同时请求两个不同字段：共享共同的分段，返回的键各自受限
    const fieldsPlace = addPlace({ description: '同时请求的简介' });
    const fieldComment = addComment(fieldsPlace, users.other, '同时请求的评论');
    respond = (source) => ({ text: source === '同时请求的简介' ? '同時リクエストの紹介です。' : '同時リクエストのコメントです。' });
    const [descriptionResult, commentsResult] = await Promise.all([
        expect(post(placeBody(fieldsPlace, ['description']), { ip: '203.0.113.9' })),
        expect(post(placeBody(fieldsPlace, ['comments']), { ip: '203.0.113.9' }))
    ]);
    assert.deepEqual(Object.keys(descriptionResult.texts), ['description']);
    assert.deepEqual(Object.keys(commentsResult.texts), ['comment:' + fieldComment]);

    // 权限 + 并发：作者看到待审评论，游客看不到；共同评论只调用一次
    const mixed = addPlace({ description: '并发的可见简介' });
    const shared = addComment(mixed, users.other, '并发里的公开评论');
    const ownPending = addComment(mixed, users.owner, '并发里的待审评论', { status: 'pending' });
    const permissionsGate = gate();
    const mixedTranslations = new Map([
        ['并发的可见简介', '並行する紹介です。'],
        ['并发里的公开评论', '並行する公開コメントです。'],
        ['并发里的待审评论', '並行する審査中コメントです。']
    ]);
    respond = async (source) => {
        await permissionsGate.waiting;
        return { text: mixedTranslations.get(source) };
    };
    const permissionStart = calls.length;
    const guestRequest = post(placeBody(mixed), { ip: '203.0.113.10' });
    const ownerRequest = post(placeBody(mixed), { who: users.owner, ip: '203.0.113.10' });
    await until(() => calls.length >= permissionStart + 3);
    await delay(15);
    assert.equal(calls.length, permissionStart + 3, '公开评论共享，待审评论单独一段');
    permissionsGate.open();
    const guestData = await expect(guestRequest);
    const ownerData = await expect(ownerRequest);
    assert.equal(guestData.texts['comment:' + ownPending], undefined, '并发时也不能把待审评论给游客');
    assert.equal(ownerData.texts['comment:' + ownPending], mixedTranslations.get('并发里的待审评论'));
    assert.equal(guestData.texts['comment:' + shared], mixedTranslations.get('并发里的公开评论'));
    assert.equal(ownerData.texts['comment:' + shared], guestData.texts['comment:' + shared]);

    // 并发失败：两个请求共享一次失败流程，不各自调用模型
    const failing = addPlace({ description: '并发失败的原文' });
    let failures = 0;
    respond = () => {
        failures++;
        throw upstreamError(500);
    };
    const failureStart = calls.length;
    const first = post(placeBody(failing), { ip: '203.0.113.11' });
    const second = post(placeBody(failing), { ip: '203.0.113.12' });
    await delay(20);
    const [firstData, secondData] = await Promise.all([expect(first, 502, 'translation_failed'), expect(second, 502, 'translation_failed')]);
    assert.deepEqual([firstData.failed, firstData.pending], [1, 0]);
    assert.deepEqual([secondData.failed, secondData.pending], [1, 0]);
    assert.equal(calls.length, failureStart + 2, '一次失败流程包含一次瞬时重试，两个请求不重复');
    assert.equal(failures, 2);
    const cachedFailure = calls.length;
    await expect(post(placeBody(failing), { ip: '203.0.113.13' }), 502, 'translation_failed');
    assert.equal(calls.length, cachedFailure, '失败冷却期内不再调用模型');

    // 已缓存的译文即使额度为 0 也直接返回
    respond = fixedJapanese;
    const cachedPlace = addPlace({ description: '已经缓存过的内容' });
    await expect(post(placeBody(cachedPlace), { ip: '203.0.113.14' }));
    const cachedCalls = calls.length;
    process.env.TRANSLATION_GUEST_HOURLY_LIMIT = '0';
    try {
        const again = await expect(post(placeBody(cachedPlace), { ip: '203.0.113.14' }));
        assert.ok(again.texts.description);
        assert.equal(calls.length, cachedCalls);
    } finally {
        process.env.TRANSLATION_GUEST_HOURLY_LIMIT = '600';
    }

    respond = fixedJapanese;
}

async function testSourceChangesDuringFlight() {
    // 原文在翻译途中被改：不能把旧译文当成新原文的结果
    const placeId = addPlace({ description: '等待翻译的旧简介' });
    const held = gate();
    respond = async (source) => {
        if (source === '等待翻译的旧简介') await held.waiting;
        return { text: source === '等待翻译的旧简介' ? '古い紹介の翻訳です。' : '更新後の新しい紹介です。' };
    };
    const request = post(placeBody(placeId));
    await until(() => calls.some(({ source }) => source === '等待翻译的旧简介'));
    sql.prepare('UPDATE Place SET description = ? WHERE id = ?').run('更新后的新简介', placeId);
    held.open();
    const stale = await expect(request);
    assert.notEqual(stale.texts.description, '古い紹介の翻訳です。', '旧原文的译文不能返回给新原文');
    assert.equal(stale.failed, 0);
    const fresh = await expect(post(placeBody(placeId)));
    assert.equal(fresh.texts.description, '更新後の新しい紹介です。');

    // 评论在翻译途中被删除：结果里不再出现这个键
    const commentPlace = addPlace({ description: 'ラーメン' });
    const commentId = addComment(commentPlace, users.other, '马上要被删除的评论');
    respond = async (source) => {
        await delay(30);
        return { text: '削除されるコメントの翻訳です。' };
    };
    const commentRequest = post(placeBody(commentPlace));
    await until(() => calls.some(({ source }) => source === '马上要被删除的评论'));
    sql.prepare('DELETE FROM Comment WHERE id = ?').run(commentId);
    const deleted = await expect(commentRequest);
    assert.deepEqual(deleted.texts, {}, '评论删除后不能返回已经拿到的译文');
    assert.equal(deleted.pending + deleted.failed, 0);

    respond = fixedJapanese;
}

async function testLengthBoundaries() {
    // 400/401 个码位：分段边界各调用一次/两次
    const exact = '好'.repeat(400);
    const over = '好'.repeat(399) + '香吃';
    const exactPlace = addPlace({ description: exact });
    const overPlace = addPlace({ description: over });
    let checkpoint = calls.length;
    assert.ok((await expect(post(placeBody(exactPlace)))).texts.description);
    assert.equal(calls.length, checkpoint + 1);
    assert.equal(Array.from(calls.at(-1).source).length, 400);
    checkpoint = calls.length;
    assert.ok((await expect(post(placeBody(overPlace)))).texts.description);
    assert.equal(calls.length, checkpoint + 2);
    assert.deepEqual(calls.slice(checkpoint).map(({ source }) => Array.from(source).length), [400, 1]);

    // emoji 按 Unicode 码位切分，不能切坏代理对；两个分段能拼回原文
    const emoji = '🍜'.repeat(399) + '辣爽';
    const emojiPlace = addPlace({ description: emoji });
    checkpoint = calls.length;
    await expect(post(placeBody(emojiPlace)));
    assert.equal(calls.length, checkpoint + 2);
    const emojiSources = calls.slice(checkpoint).map(({ source }) => source);
    assert.deepEqual(emojiSources.map((source) => Array.from(source).length), [400, 1]);
    assert.equal(emojiSources.join(''), emoji);
    for (const source of emojiSources) {
        assert.doesNotMatch(source, /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/u, '不能拆开 emoji 代理对');
    }

    // 正好 12000 个码位：30 段全部翻译；多一个码位：整键失败且不调用模型
    // 每段加不同开头，避免相同的 400 字被合并成一段（合并本身已有其他用例覆盖）
    const maxText = Array.from({ length: 30 }, (_, i) => {
        const prefix = `段${i}号`;
        return prefix + '菜'.repeat(400 - Array.from(prefix).length);
    }).join('');
    assert.equal(Array.from(maxText).length, 12000);
    const maxPlace = addPlace({ description: maxText });
    checkpoint = calls.length;
    const maxResult = await expect(post(placeBody(maxPlace)));
    assert.equal(calls.length, checkpoint + 30);
    assert.ok(maxResult.texts.description);
    assert.equal(maxResult.failed, 0);
    const tooLong = addPlace({ description: maxText + '香' });
    checkpoint = calls.length;
    const tooLongResult = await expect(post(placeBody(tooLong)), 502, 'translation_failed');
    assert.deepEqual([tooLongResult.texts, tooLongResult.pending, tooLongResult.failed], [{}, 0, 1]);
    assert.equal(calls.length, checkpoint, '超出 12000 码位不调用模型');

    // 正好 120 段：标题与 119 条摘录全部入库，没有失败
    const excerpts = Array.from({ length: 119 }, (_, i) => ({ text: `第${i}段摘录` }));
    const exactly120 = addDiary({ title: '刚好一百二十段', summary: '', text: '', stops: [{ id: 's', excerpt: excerpts }] });
    checkpoint = calls.length;
    const segments = await expect(post(diaryBody(exactly120)));
    assert.equal(calls.length, checkpoint + 120);
    assert.equal(Object.keys(segments.texts).length, 120);
    assert.equal(segments.failed, 0);
    assert.equal(segments.pending, 0);
    assert.ok(segments.texts['stop:s:118'] !== undefined);

    // 200 字的评论正好一段
    const commentPlace = addPlace({ description: 'ラーメン' });
    addComment(commentPlace, users.other, '评'.repeat(200));
    checkpoint = calls.length;
    await expect(post(placeBody(commentPlace, ['comments'])));
    assert.equal(calls.length, checkpoint + 1);
    assert.equal(Array.from(calls.at(-1).source).length, 200);
}

async function testRewriteAndCurrency() {
    const source = '避雷！58折，**强烈推荐**。[地址](https://a.test/x?y=1)\n第二行😋';
    respond = (text, prompt) => {
        if (text.includes('**强烈推荐**')) {
            assert.match(prompt, /不推荐/u);
            assert.match(prompt, /优惠42%/u);
            assert.doesNotMatch(prompt, /避雷|58折/u);
            assert.match(prompt, /https:\/\/a\.test\/x\?y=1/u);
            assert.match(prompt, /\*\*强烈推荐\*\*/u);
            assert.match(prompt, /😋/u);
            assert.match(prompt, /\n第二行/u);
            return { text: '値段は50円です。\n二行目です。' };
        }
        return fixedJapanese(text);
    };
    const china = addPlace({ description: source });
    const outside = addPlace({ description: source, lng: -10 });
    const once = gate();
    let active = 0;
    const original = respond;
    respond = async (text, prompt) => {
        active++;
        await once.waiting;
        active--;
        return original(text, prompt);
    };
    const callCheckpoint = calls.length;
    const chinaRequest = expect(post(placeBody(china)));
    const outsideRequest = expect(post(placeBody(outside)));
    await until(() => calls.length > callCheckpoint);
    await delay(15);
    assert.equal(calls.length, callCheckpoint + 1, '同一原文共享上游调用');
    once.open();
    const [chinaData, outsideData] = await Promise.all([chinaRequest, outsideRequest]);
    assert.equal(chinaData.texts.description, '値段は50元です。\n二行目です。', '中国境内把数字后的円改成元');
    assert.equal(outsideData.texts.description, '値段は50円です。\n二行目です。', '境外保持円');
    assert.match(chinaData.texts.description, /\n/u, '换行保留');

    // 原文明确写日元时，即使地点在中国也不改成元
    respond = () => ({ text: '1人あたり3000円です。' });
    const jpy = addPlace({ description: '这家店在日本，人均3000日元' });
    assert.equal((await expect(post(placeBody(jpy)))).texts.description, '1人あたり3000円です。');

    respond = fixedJapanese;
}

async function testErrorOrderingAndWeirdInput() {
    const placeId = addPlace({ description: '错误顺序检查用的中文' });
    const unavailablePlace = addPlace({ description: '服务不可用时的中文' });
    await expect(post({ ...placeBody(unavailablePlace), target: 'en' }, { endpoint: '/unavailable' }), 400, 'translation_invalid');
    await expect(post(placeBody(Number.MAX_SAFE_INTEGER), { endpoint: '/unavailable' }), 404, 'not_found');
    await expect(post(placeBody(unavailablePlace), { endpoint: '/unavailable' }), 503, 'translation_unavailable');
    assert.ok((await expect(post(placeBody(placeId)))).texts.description);

    process.env.TRANSLATION_ENABLED = 'false';
    try {
        await expect(post(placeBody(placeId), { ip: '203.0.113.90' }), 503, 'translation_unavailable');
    } finally {
        process.env.TRANSLATION_ENABLED = 'true';
    }

    // 非 POST/未知路径不能命中翻译接口；不应返回 200
    const wrongMethod = await fetch(base + '/api/translations', { method: 'GET' });
    assert.notEqual(wrongMethod.status, 200);

    // 带引号、控制字符和 emoji 的 ID 字符串一律视为无效，不能拼进 SQL
    for (const id of ['1; DROP TABLE Place', '1 OR 1=1', '1\n', '\u00001', '😀', '1e309', 'Infinity']) {
        await expect(post(placeBody(id)), 400, 'translation_invalid');
    }

    // 空 fields 之外，1 个和 2 个合法字段都接受
    assert.ok((await expect(post(placeBody(placeId, ['description'])))).texts.description);
    assert.ok((await expect(post(placeBody(placeId, ['comments', 'description'])))).texts.description);
}

async function main() {
    init();
    users.owner = addUser('验收地点作者');
    users.other = addUser('另一位住民');
    users.member = addUser('聚餐成员');
    users.viewer = addUser('屏蔽了别人的查看者');
    users.blocked = addUser('被屏蔽的住民');
    users.banned = addUser('被封禁的住民', null, 1);
    users.admin = addUser('有权限的管理员', 'KOMACHI');

    server = await new Promise(resolve => { const s = app.listen(0, '127.0.0.1', () => resolve(s)); });
    base = 'http://127.0.0.1:' + server.address().port;
    try {
        const cases = [
            ['请求格式与边界', testRequestValidation],
            ['地点键与权限组合', testPlaceKeysAndPermissions],
            ['聚餐键与访问组合', testDinnerKeysAndAccess],
            ['日记键与内容', testDiaryKeysAndContent],
            ['无中文与额度', testNoChineseAndQuota],
            ['重复分段与并发', testDuplicateSegmentsAndConcurrency],
            ['翻译途中原文变化', testSourceChangesDuringFlight],
            ['长度边界', testLengthBoundaries],
            ['行话与货币', testRewriteAndCurrency],
            ['错误顺序与奇怪输入', testErrorOrderingAndWeirdInput]
        ];
        for (const [name, run] of cases) {
            try {
                await run();
                console.log('PASS ' + name);
            } catch (error) {
                console.error('FAIL ' + name);
                throw error;
            }
        }
    } finally {
        server.closeAllConnections();
        await new Promise(resolve => server.close(resolve));
    }
}

main().then(() => console.log('Translation acceptance checks passed.')).catch(error => {
    console.error(error);
    process.exitCode = 1;
}).finally(() => {
    db.close();
    fs.rmSync(temp, { recursive: true, force: true });
});
