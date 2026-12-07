'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { randomBytes, randomUUID } = require('node:crypto');
const { setTimeout: delay } = require('node:timers/promises');
const express = require('express');
const jwt = require('jsonwebtoken');

const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'yuyuko-translations-'));
Object.assign(process.env, {
    DB_FILE: path.join(temp, 'test.sqlite'), LOG_TO_FILE: 'false', LOG_TO_CONSOLE: 'false',
    SILICONFLOW_API_KEY: '', DEEPSEEK_API_KEY: '', TRANSLATION_ENABLED: 'true', ANTI_SCRAPE_MODE: 'off',
    TRANSLATION_MODEL: 'tencent/Hunyuan-MT-7B', TRANSLATION_TIMEOUT_MS: '20000',
    TRANSLATION_USER_HOURLY_LIMIT: '600', TRANSLATION_GUEST_HOURLY_LIMIT: '600'
});
require.cache[require.resolve('../../infrastructure/redis')] = { exports: { isReady: () => false } };
const { db, init } = require('../../infrastructure/database');
const limiter = require('../../http/middleware/rateLimit');
const { createTranslationService, languages } = require('../../modules/translation/services/translationService');
const { TranslationStore } = require('../../modules/translation/services/translationStore');
const { createTranslationRouter } = require('../../modules/translation/routes/translations');
require('../../modules/ratings/services/ratingSummaryAdapter').ratingsReadMiddleware = (_req, _res, next) => next();
let ratingProjections = 0;
require('../../modules/ratings/services/ratingEstimateAdapter').ratingViews = async () => {
    ratingProjections++;
    return { estimates: [], predictions: [] };
};

const sql = db._raw;
let now = Date.UTC(2026, 11, 7, 9, 30);
const cache = new Map();
const counters = new Map();
const charges = [];
const redis = {
    ready: true, readFails: false, writeFails: false, quotaFails: false,
    isReady() { return this.ready; },
    async mget(keys) {
        if (this.readFails) throw new Error('fake Redis read error');
        return keys.map(key => {
            assert.match(key, /^translation:text:[a-f0-9]{64}$/);
            const entry = cache.get(key);
            return entry?.until > now ? entry.text : null;
        });
    },
    async set(key, text, flag, ttl) {
        if (this.writeFails) throw new Error('fake Redis write error');
        assert.equal(flag, 'EX');
        assert.equal(ttl, 30 * 86400);
        cache.set(key, { text, until: now + ttl * 1000 });
    },
    async eval(script, keys, key, limit, count, expiry) {
        if (this.quotaFails) throw new Error('fake Redis quota error');
        assert.match(script, /INCRBY/);
        assert.equal(keys, 1);
        assert.ok(expiry > 0);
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
const japanese = (source) => ({
    text: source.replace(/[^\r\n]+/gu, line => line.trim() ? 'おいしいです。' : line)
});
let respond = japanese;
async function complete(prompt, options) {
    const source = sourceOf(prompt);
    calls.push({ prompt, source, options });
    return respond(source, prompt);
}

const service = (options) => createTranslationService({ complete, configured: () => true, store, retryMs: 1, ...options });
const user = (name, admin = null) => {
    const id = randomUUID();
    sql.prepare('INSERT INTO User(id, username, password, admin_level) VALUES (?, ?, ?, ?)').run(id, name, 'unused', admin);
    return { id, token: jwt.sign({ id }, process.env.JWT_SECRET || 'yuyuko_secret_key') };
};
let owner;
const place = (description, creator = owner, status = 'visible', lng = 113.3) => Number(sql.prepare(
    "INSERT INTO Place(name, description, category, latitude, longitude, creator_id, moderation_status) VALUES ('店名保留', ?, '面食', 23.1, ?, ?, ?)"
).run(description, lng, creator.id, status).lastInsertRowid);
const bodyFor = (id, fields = ['description']) => ({ kind: 'place', id, target: 'ja', fields });
const setDescription = (id, source) => sql.prepare('UPDATE Place SET description = ? WHERE id = ?').run(source, id);
const comment = (id, writer, source) => Number(sql.prepare(
    "INSERT INTO Comment(place_id, user_id, content, source, moderation_status, time) VALUES (?, ?, ?, 'resident', 'visible', CURRENT_TIMESTAMP)"
).run(id, writer.id, source).lastInsertRowid);
const dinner = (visibility, key) => Number(sql.prepare(
    "INSERT INTO DinnerEvent(creator_id, title, description, place_name, visibility, share_key) VALUES (?, '休息日聚餐', '一起吃火锅', '不翻的餐厅', ?, ?)"
).run(owner.id, visibility, key).lastInsertRowid);
function diary(snapshot) {
    const id = randomBytes(16).toString('base64url');
    sql.prepare("INSERT INTO Journey(id, user_id, document, created_at, updated_at) VALUES (?, ?, '{}', 'now', 'now')").run(id, owner.id);
    sql.prepare("INSERT INTO JourneyPublication(id, journey_id, user_id, source_revision, version, status, snapshot, updated_at) VALUES (?, ?, ?, 1, 1, 'active', ?, 'now')")
        .run(id, id, owner.id, JSON.stringify({ media_ids: [], stops: [], ...snapshot }));
    return id;
}
function gate() {
    let open;
    const waiting = new Promise(resolve => { open = resolve; });
    return { waiting, open };
}
async function until(predicate) {
    for (let i = 0; i < 500; i++) {
        if (predicate()) return;
        await delay(2);
    }
    assert.fail('fake model did not reach expected state');
}
const upstreamError = (status) => Object.assign(new Error('fake upstream failure'), { httpStatus: status });

async function testQueueAndQuota({ post, expect, requestDiary, admin, viewer, getPlace }) {
    const id = place('并发只翻一次的新菜');
    const once = gate();
    respond = async (source) => { await once.waiting; return japanese(source); };
    let checkpoint = calls.length;
    const chargeStart = charges.length;
    const first = expect(post(bodyFor(id), { ip: '192.0.2.10' }));
    const second = expect(post(bodyFor(id), { ip: '192.0.2.11' }));
    await until(() => calls.length > checkpoint);
    await delay(15);
    assert.equal(calls.length, checkpoint + 1);
    once.open();
    assert.deepEqual(await first, await second);
    assert.deepEqual(charges.slice(chargeStart).map(([key, count]) => [key.split(':ip:')[1], count]), [['192.0.2.0/24', 1]]);

    const off = gate();
    respond = async (source) => {
        if (source.includes('慢一点')) await off.waiting;
        return japanese(source);
    };
    const slow = requestDiary(diary({ title: '马上完成的标题', summary: '慢一点的摘要' }));
    checkpoint = calls.length;
    const pending = await expect(post(slow, { endpoint: '/fast' }));
    assert.deepEqual(Object.keys(pending.texts), ['title']);
    assert.equal(pending.pending, 1);
    const followUp = expect(post(slow, { endpoint: '/fast' }));
    off.open();
    assert.deepEqual(Object.keys((await followUp).texts), ['title', 'summary']);
    assert.equal(calls.length, checkpoint + 2);

    const unpublish = gate();
    respond = async (source) => { await unpublish.waiting; return japanese(source); };
    checkpoint = calls.length;
    const withdrawn = diary({ title: '等待期间撤回' });
    const inFlight = expect(post(requestDiary(withdrawn)), 404, 'not_found');
    await until(() => calls.length > checkpoint);
    sql.prepare("UPDATE JourneyPublication SET status = 'withdrawn' WHERE id = ?").run(withdrawn);
    unpublish.open();
    await inFlight;

    const disconnected = gate();
    respond = async (source) => { await disconnected.waiting; return japanese(source); };
    checkpoint = calls.length;
    const controller = new AbortController();
    const abandonedId = place('断线后仍翻译');
    const abandoned = post(bodyFor(abandonedId), { signal: controller.signal });
    const rejected = assert.rejects(abandoned, { name: 'AbortError' });
    await until(() => calls.length > checkpoint);
    controller.abort();
    await rejected;
    disconnected.open();
    assert.ok((await expect(post(bodyFor(abandonedId)))).texts.description);
    assert.equal(calls.length, checkpoint + 1);

    const concurrency = gate();
    let active = 0;
    let maxActive = 0;
    respond = async (source) => {
        maxActive = Math.max(maxActive, ++active);
        await concurrency.waiting;
        active--;
        return japanese(source);
    };
    const lot = label => requestDiary(diary({ title: label + '标题', summary: label + '摘要', text: label + '正文',
        stops: [{ id: 's', excerpt: [{ text: label + '摘录' }] }] }));
    checkpoint = calls.length;
    const batch1 = expect(post(lot('第一批')));
    await until(() => calls.length >= checkpoint + 3);
    await delay(15);
    assert.equal(calls.length, checkpoint + 3);
    const batch2 = expect(post(lot('第二批')));
    const batch3 = expect(post(lot('第三批')));
    await until(() => active === 6);
    await delay(15);
    assert.equal(calls.length, checkpoint + 6);
    concurrency.open();
    assert.deepEqual((await Promise.all([batch1, batch2, batch3])).map(data => Object.keys(data.texts).length), [4, 4, 4]);
    assert.equal(maxActive, 6);
    respond = japanese;

    checkpoint = calls.length;
    const overflow = lot('忙碌批');
    await expect(post(overflow, { endpoint: '/small' }), 503, 'translation_busy');
    assert.equal(calls.length, checkpoint);
    await expect(post(overflow));
    assert.equal(calls.length, checkpoint + 4);

    process.env.TRANSLATION_GUEST_HOURLY_LIMIT = '1';
    const quotaIp = '198.51.100.1';
    const over = requestDiary(diary({ title: '额度测试标题', summary: '额度测试摘要' }));
    checkpoint = charges.length;
    await expect(post(over, { ip: quotaIp }));
    assert.deepEqual(charges.slice(checkpoint).map(([, count]) => count), [2], 'one atomic charge may cross the limit');
    await expect(post(over, { ip: quotaIp }));
    const paused = bodyFor(place('剩余额度不足的新地点'));
    const limited = await expect(post(paused, { ip: '198.51.100.200' }), 429, 'translation_limited');
    assert.equal(limited.retry_after, 1800);
    await expect(post(paused, { ip: '198.51.101.200' }));
    now += 1800000;
    await expect(post(bodyFor(place('下个小时恢复额度')), { ip: quotaIp }));
    process.env.TRANSLATION_GUEST_HOURLY_LIMIT = '600';

    process.env.TRANSLATION_USER_HOURLY_LIMIT = '0';
    const adminRequest = bodyFor(place('管理员允许翻译的新菜'));
    await expect(post(adminRequest, { who: viewer }), 429, 'translation_limited');
    checkpoint = charges.length;
    await expect(post(adminRequest, { who: admin }));
    assert.equal(charges.length, checkpoint);
    process.env.TRANSLATION_USER_HOURLY_LIMIT = '600';

    const outage = bodyFor(place('缓存故障的菜品'));
    redis.ready = false;
    checkpoint = calls.length;
    await expect(post(outage));
    await expect(post(outage));
    assert.equal(calls.length, checkpoint + 1);
    redis.ready = true;
    redis.readFails = redis.writeFails = redis.quotaFails = true;
    process.env.TRANSLATION_GUEST_HOURLY_LIMIT = '0';
    await expect(post(outage));
    await expect(post(outage));
    assert.equal(calls.length, checkpoint + 3);
    redis.readFails = redis.writeFails = redis.quotaFails = false;
    process.env.TRANSLATION_GUEST_HOURLY_LIMIT = '600';

    const expiring = bodyFor(place('缓存三十天到期的菜品'));
    checkpoint = calls.length;
    await expect(post(expiring));
    now += 30 * 86400 * 1000 - 1;
    await expect(post(expiring));
    assert.equal(calls.length, checkpoint + 1);
    now++;
    await expect(post(expiring));
    assert.equal(calls.length, checkpoint + 2);

    process.env.ANTI_SCRAPE_MODE = 'enforce';
    process.env.ANTI_SCRAPE_LIMITS = JSON.stringify({ detail: { guest: [{ distinct: true, limit: 1, per: 600 }] } });
    limiter.resetForTesting();
    assert.equal(ratingProjections, 0, 'all completed translation calls skipped ratings');
    const detailIP = '203.0.113.10';
    const detail = await getPlace(id, detailIP);
    assert.equal(detail.status, 200);
    await detail.json();
    assert.equal(ratingProjections, 1);
    await expect(post(bodyFor(String(id)), { ip: detailIP }));
    await expect(post(bodyFor(adminRequest.id), { ip: detailIP }), 429, 'rate_limited');
    process.env.ANTI_SCRAPE_MODE = 'off';
}

async function testFailureAndLimits({ post, expect, requestDiary }) {
    const invalid = [
        () => ({ text: '   ' }),
        () => ({ text: 'おいしいです。', finishReason: 'length' }),
        () => ({ text: 'あ'.repeat(200) }),
        () => ({ text: '翻译成おいしいです。不要额外解释' }),
        source => ({ text: '「 ' + source + '。 」' }),
        () => ({ text: '这个饭馆味道真的非常不错' })
    ];
    for (let i = 0; i < invalid.length; i++) {
        const checkpoint = calls.length;
        const req = bodyFor(place('人均检查用菜品' + i));
        respond = (source, prompt) => prompt.includes('下面是美食地图') ? invalid[i](source) : japanese(source);
        await expect(post(req));
        assert.equal(calls.length, checkpoint + 2);
        assert.equal(calls[checkpoint].prompt, '参考下面的翻译：\n人均 翻译成 1人あたり\n\n'
            + '下面是美食地图用户写的餐厅点评。把它翻译成自然的日语口语，句尾统一用「です・ます」，保留原文的语气、换行和 Markdown 标记，不要额外解释。\n\n人均检查用菜品' + i);
        assert.equal(calls[checkpoint + 1].prompt, '参考下面的翻译：\n人均 翻译成 1人あたり\n\n把下面的文本翻译成日语，不要额外解释。\n\n人均检查用菜品' + i);
    }
    assert.deepEqual(calls.at(-1).options, { model: 'tencent/Hunyuan-MT-7B', timeoutMs: 20000 });

    const failing = bodyFor(place('两轮都没翻译成功的用例'));
    let checkpoint = calls.length;
    respond = () => ({ text: '' });
    const failed = await expect(post(failing), 502, 'translation_failed');
    assert.deepEqual([failed.texts, failed.pending, failed.failed], [{}, 0, 1]);
    await expect(post(failing), 502, 'translation_failed');
    assert.equal(calls.length, checkpoint + 2);
    now += 10001;
    respond = japanese;
    await expect(post(failing));
    assert.equal(calls.length, checkpoint + 3);

    const first = '这一段已经翻好了' + '甜'.repeat(380);
    const second = '慎点' + '后一段保持原文'.repeat(8);
    const partial = bodyFor(place(first + '\r\n \r\n' + second));
    respond = source => source.includes('后一段') ? { text: '' } : japanese(source);
    const mixed = await expect(post(partial));
    assert.equal(mixed.texts.description, 'おいしいです。\r\n \r\n' + second);
    assert.equal(mixed.failed, 1);

    for (const error of [upstreamError(429), upstreamError(500), new TypeError('fake network error'),
        Object.assign(new Error('fake timeout'), { code: 'upstream_timeout' })]) {
        checkpoint = calls.length;
        const status = error.httpStatus || error.code || 'network';
        respond = source => {
            if (calls.length === checkpoint + 1) throw error;
            return japanese(source);
        };
        await expect(post(bodyFor(place('短暂失败的用例' + status))));
        assert.equal(calls.length, checkpoint + 2);
    }
    respond = source => {
        if (source.includes('排队限流')) throw upstreamError(429);
        return japanese(source);
    };
    const busy = bodyFor(place('排队限流的菜'));
    checkpoint = calls.length;
    await expect(post(busy), 503, 'translation_busy');
    await expect(post(busy), 503, 'translation_busy');
    assert.equal(calls.length, checkpoint + 2);
    const usable = await expect(post(requestDiary(diary({ title: '排队限流的标题', summary: '仍能提供的摘要' }))));
    assert.equal(usable.failed, 1);
    assert.deepEqual(Object.keys(usable.texts), ['summary']);
    respond = japanese;

    const codepoints = requestDiary(diary({ title: '字'.repeat(12000), summary: '超出的摘要' }));
    checkpoint = calls.length;
    const byLength = await expect(post(codepoints));
    assert.deepEqual(Object.keys(byLength.texts), ['title']);
    assert.equal(byLength.failed, 1);
    assert.equal(calls.length, checkpoint + 1, 'identical 400-code-point segments are coalesced');
    assert.equal(calls.at(-1).source.length, 400);
    const oversized = await expect(post(bodyFor(place('菜' + '🍜'.repeat(12000)))), 502, 'translation_failed');
    assert.equal(oversized.failed, 1);
    const excerpts = Array.from({ length: 120 }, (_, i) => ({ text: '第' + i + '段' }));
    const bySegments = await expect(post(requestDiary(diary({ title: '标题计入段数', stops: [{ id: 's', excerpt: excerpts }] }))));
    assert.equal(Object.keys(bySegments.texts).length, 120);
    assert.ok(bySegments.texts['stop:s:118']);
    assert.equal(bySegments.texts['stop:s:119'], undefined);
    assert.equal(bySegments.failed, 1);
}

async function main() {
    init();
    owner = user('地点作者');
    const blocked = user('被屏蔽者');
    const viewer = user('查看者');
    const admin = user('有权限的管理员', 'KOMACHI');
    sql.prepare('INSERT INTO UserBlock(user_id, blocked_id) VALUES (?, ?)').run(viewer.id, blocked.id);
    const app = express();
    app.set('trust proxy', 'loopback');
    app.use('/api/translations', createTranslationRouter({ service: service() }));
    app.use('/fast', createTranslationRouter({ service: service({ waitMs: 100 }) }));
    app.use('/small', createTranslationRouter({ service: service({ maxQueued: 1 }) }));
    app.use('/unavailable', createTranslationRouter({ service: service({ configured: () => false }) }));
    app.use('/places', require('../../modules/places/routes/places'));
    const server = await new Promise(resolve => { const s = app.listen(0, '127.0.0.1', () => resolve(s)); });
    const base = 'http://127.0.0.1:' + server.address().port;
    const post = (body, { who, ip, endpoint = '/api/translations', signal } = {}) => fetch(base + endpoint, {
        method: 'POST', signal, headers: {
            'Content-Type': 'application/json', ...(who && { Authorization: 'Bearer ' + who.token }),
            ...(ip && { 'X-Forwarded-For': ip })
        },
        body: typeof body === 'string' ? body : JSON.stringify(body)
    });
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

    try {
        const publicPlace = place('招牌肠粉，人均不贵');
        const visibleComment = comment(publicPlace, owner, '清淡鲜香');
        const hiddenComment = comment(publicPlace, blocked, '屏蔽评论');
        const hiddenPlace = place('屏蔽者的地点', blocked);
        const pendingPlace = place('还在审核的地点', owner, 'pending');
        for (const invalid of ['{', '[]', '{}', bodyFor('01'), bodyFor(0), bodyFor(-12), bodyFor('1e2'),
            bodyFor(Number.MAX_SAFE_INTEGER + 1), bodyFor('9007199254740992'), bodyFor(publicPlace, null),
            bodyFor(publicPlace, []), bodyFor(publicPlace, ['comments', 'comments']), bodyFor(publicPlace, ['title']),
            { ...bodyFor(publicPlace), target: 'en' }, { ...bodyFor(publicPlace), key: 'x' },
            { kind: 'diary', id: 'bad', target: 'ja' }, { kind: 'dinner', id: 1, target: 'ja', key: 'x'.repeat(257) },
            { kind: 'dinner', id: 1, target: 'ja', key: null }]) {
            await expect(post(invalid), 400, 'translation_invalid');
        }
        await expect(post(bodyFor(Number.MAX_SAFE_INTEGER)), 404, 'not_found');
        await expect(post(bodyFor(pendingPlace)), 404, 'not_found');
        await expect(post(bodyFor(pendingPlace), { who: viewer }), 404, 'not_found');
        assert.ok((await expect(post(bodyFor(pendingPlace), { who: owner }))).texts.description);
        assert.ok((await expect(post(bodyFor(pendingPlace), { who: admin }))).texts.description);
        await expect(post(bodyFor(hiddenPlace), { who: viewer }), 404, 'not_found');
        const placeRequest = { kind: 'place', id: String(publicPlace), target: 'ja' };
        const guestResult = await expect(post(placeRequest));
        assert.equal(guestResult.id, publicPlace);
        assert.deepEqual(Object.keys(guestResult.texts), ['description', 'comment:' + visibleComment, 'comment:' + hiddenComment]);
        assert.deepEqual(Object.keys((await expect(post(placeRequest, { who: viewer }))).texts), ['description', 'comment:' + visibleComment]);
        assert.equal(calls.some(({ source }) => source === '店名保留'), false);
        assert.deepEqual(Object.keys((await expect(post(bodyFor(publicPlace, ['comments'])))).texts),
            ['comment:' + visibleComment, 'comment:' + hiddenComment]);
        const cachedCalls = calls.length;
        const cachedCharges = charges.length;
        assert.deepEqual(await expect(post(placeRequest)), guestResult);
        assert.equal(calls.length, cachedCalls);
        const japanesePlace = place('ラーメン。');
        assert.deepEqual(await expect(post(bodyFor(japanesePlace))), {
            kind: 'place', id: japanesePlace, target: 'ja', texts: {}, pending: 0, failed: 0
        });
        assert.equal(charges.length, cachedCharges);

        const publicDinner = dinner('public', null);
        const secretKey = randomBytes(16).toString('base64url');
        const privateDinner = dinner('private', secretKey);
        const requestDinner = id => ({ kind: 'dinner', id, target: 'ja' });
        sql.prepare('INSERT INTO DinnerParticipant(dinner_id, user_id) VALUES (?, ?)').run(publicDinner, viewer.id);
        sql.prepare("INSERT INTO DinnerProposal(dinner_id, user_id, places, times) VALUES (?, ?, '[\"提案地点\"]', '[]')").run(publicDinner, viewer.id);
        const proposalComment = Number(sql.prepare(
            "INSERT INTO DinnerProposalComment(dinner_id, proposal_user_id, author_id, content, created_at) VALUES (?, ?, ?, '提案评论', 'now')"
        ).run(publicDinner, viewer.id, viewer.id).lastInsertRowid);
        assert.deepEqual(Object.keys((await expect(post(requestDinner(publicDinner)))).texts), ['title', 'description']);
        assert.deepEqual(Object.keys((await expect(post(requestDinner(publicDinner), { who: viewer }))).texts),
            ['title', 'description', 'comment:' + proposalComment]);
        assert.ok(calls.some(({ prompt }) => prompt.includes('用户写的聚餐邀约')));
        assert.ok(calls.some(({ source, prompt }) => source === '提案评论' && prompt.includes('用户写的餐厅点评')));
        assert.equal(calls.some(({ source }) => source === '提案地点'), false);
        await expect(post(requestDinner(privateDinner)), 404, 'not_found');
        assert.ok((await expect(post({ ...requestDinner(privateDinner), key: secretKey + '#chat' }))).texts.title);
        assert.ok((await expect(post(requestDinner(privateDinner), { who: owner }))).texts.title);

        const publicDiary = diary({ title: '秋游美食', summary: '吃了好多东西', text: '记得那天的美味',
            stops: [{ id: 'spot', name: '站点名称', excerpt: [{ text: 'First bite' }, { text: '锅里香喷喷' }] }] });
        const requestDiary = id => ({ kind: 'diary', id, target: 'ja' });
        const diaryData = await expect(post(requestDiary(publicDiary)));
        assert.deepEqual(Object.keys(diaryData.texts), ['title', 'summary', 'text', 'stop:spot:1']);
        assert.ok(calls.some(({ prompt }) => prompt.includes('用户写的美食日记')));
        sql.prepare("UPDATE JourneyPublication SET status = 'withdrawn' WHERE id = ?").run(publicDiary);
        await expect(post(requestDiary(publicDiary)), 404, 'not_found');

        await expect(post(bodyFor(publicPlace), { endpoint: '/unavailable' }), 503, 'translation_unavailable');
        process.env.TRANSLATION_ENABLED = 'false';
        await expect(post(bodyFor(publicPlace)), 503, 'translation_unavailable');
        process.env.TRANSLATION_ENABLED = 'true';

        const firstLine = '东方饭联' + '真香'.repeat(195);
        const secondLine = '红烧排骨' + '很香'.repeat(190);
        const terminologyPlace = place(firstLine + '\n\n' + secondLine);
        let checkpoint = calls.length;
        const terminology = await expect(post(bodyFor(terminologyPlace)));
        assert.equal(calls.length, checkpoint + 2);
        assert.equal(terminology.texts.description, 'おいしいです。\n\nおいしいです。');
        const ja = languages.get('ja');
        const terms = ja.terms;
        ja.terms = terms.map(term => term[0] === '东方饭联' ? [term[0], '新しい東方飯連'] : term);
        try {
            checkpoint = calls.length;
            await expect(post(bodyFor(terminologyPlace)));
            assert.equal(calls.length, checkpoint + 1);
            assert.match(calls.at(-1).prompt, /新しい東方飯連/u);
            setDescription(terminologyPlace, firstLine + '\n\n' + secondLine + '还推荐');
            await expect(post(bodyFor(terminologyPlace)));
            assert.equal(calls.length, checkpoint + 2);
        } finally {
            ja.terms = terms;
        }

        respond = () => ({ text: ' 「値段は50円です。」 ' });
        const china = place('吃这个挺便宜');
        const elsewhere = place('吃这个挺便宜', owner, 'visible', -10);
        checkpoint = calls.length;
        assert.equal((await expect(post(bodyFor(china)))).texts.description, '値段は50元です。');
        assert.equal((await expect(post(bodyFor(elsewhere)))).texts.description, '値段は50円です。');
        assert.equal(calls.length, checkpoint + 1, 'currency adjustment uses the current place outside the cache');
        assert.equal((await expect(post(bodyFor(place('「价格便宜」'))))).texts.description, '「値段は50元です。」');
        respond = japanese;

        const getPlace = (id, ip) => fetch(base + '/places/' + id, { headers: { 'X-Forwarded-For': ip } });
        await testQueueAndQuota({ post, expect, requestDiary, admin, viewer, getPlace });
        await testFailureAndLimits({ post, expect, requestDiary });
    } finally {
        server.closeAllConnections();
        await new Promise(resolve => server.close(resolve));
    }
}

main().then(() => console.log('Translation HTTP, storage and queue checks passed.')).catch(error => {
    console.error(error);
    process.exitCode = 1;
}).finally(() => {
    db.close();
    fs.rmSync(temp, { recursive: true, force: true });
});
