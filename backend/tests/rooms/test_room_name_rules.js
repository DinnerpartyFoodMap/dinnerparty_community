// 小伙伴的名字（F）：新起 / 改过的名字用住民名同一套格式规则（≤ 12 字）并当场做内容检查；
// 没改的旧名字只用旧规则，以前起的带表情的名字照样能保存其他设置。
// 临时 SQLite + 本地 express；DeepSeek 不真调：替换 aiClients 的审核函数，每组用例前 resetNameModeration()。
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const express = require('express');
const jwt = require('jsonwebtoken');

const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'foodmap-room-name-rules-'));
Object.assign(process.env, {
    DB_FILE: path.join(temp, 'test.sqlite'),
    LOG_TO_FILE: 'false',
    LOG_TO_CONSOLE: 'false',
    JWT_SECRET: 'room-name-test-secret-0123456789abcdef',
    ROOMS_AUDIENCE: 'all',
    ROOM_TEXT_CHECK: 'true',
    DEEPSEEK_API_KEY: ''
});
delete process.env.NAME_MODERATION_ENABLED;
delete process.env.NAME_MODERATION_HOURLY_LIMIT;
require.cache[require.resolve('../../infrastructure/redis')] = { exports: { isReady: () => false } };

const { db, init } = require('../../infrastructure/database');
const ai = require('../../infrastructure/aiClients');
const { checkNameContent, resetNameModeration } = require('../../modules/accounts/services/nameModeration');
const { enqueueTextChecks } = require('../../modules/rooms/services/roomTextCheck');
const sql = db._raw;
const SECRET = process.env.JWT_SECRET;

const model = {
    calls: 0,
    queue: [],
    fallback: () => ({ flagged: false, confidence: 0 }),
    reset() {
        this.calls = 0;
        this.queue = [];
        this.fallback = () => ({ flagged: false, confidence: 0 });
    },
    reply(value) { this.queue.push(value); }
};
ai.hasDeepseekConfiguration = () => true;
ai.completeDeepseekJson = async () => {
    model.calls += 1;
    const next = model.queue.length ? model.queue.shift() : model.fallback;
    const value = typeof next === 'function' ? next() : next;
    if (value instanceof Error) throw value;
    return value;
};
const pass = () => ({ flagged: false, confidence: 0 });
const flag = (reason, confidence = 0.95) => ({ flagged: true, confidence, reason });
const resetModeration = () => { resetNameModeration(); model.reset(); };
const tick = () => new Promise((resolve) => setImmediate(resolve));

let server;
function addUser(id) {
    sql.prepare('INSERT INTO User (id, username, password) VALUES (?, ?, ?)').run(id, id, 'unused');
    return jwt.sign({ id }, SECRET);
}
const dayBody = (name, patch = {}) => ({ name, visibility: 'residents', meets: 1, answers: {}, ...patch });

async function main() {
    init();
    const ids = Object.fromEntries(['a', 'b', 'c', 'd', 'e', 'f', 'g'].map((key) => [key, `name-user-${key}`]));
    const tokens = Object.fromEntries(Object.entries(ids).map(([key, id]) => [key, addUser(id)]));

    const app = express();
    app.use(express.json());
    app.use('/api/rooms', require('../../modules/rooms/routes/rooms'));
    server = await new Promise((resolve) => { const instance = app.listen(0, '127.0.0.1', () => resolve(instance)); });
    const base = `http://127.0.0.1:${server.address().port}`;

    async function api(url, { method = 'GET', body, who } = {}) {
        const token = who ? tokens[who] : null;
        const res = await fetch(base + url, {
            method,
            headers: {
                ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
                ...(token ? { Authorization: `Bearer ${token}` } : {})
            },
            ...(body !== undefined ? { body: JSON.stringify(body) } : {})
        });
        const text = await res.text();
        let parsed = null;
        try { parsed = JSON.parse(text); } catch { parsed = text; }
        return { status: res.status, body: parsed };
    }

    try {
        // ---- 需要登录 ----
        resetModeration();
        let res = await api('/api/rooms/me/name', { method: 'POST', body: dayBody('汤圆') });
        assert.equal(res.status, 401, JSON.stringify(res.body));
        assert.equal(model.calls, 0);

        // ---- 新名字按住民名的格式规则（≤ 12 字），不合格 400，errors 里有对应文案；不调用模型 ----
        resetModeration();
        res = await api('/api/rooms/me/name', { method: 'POST', who: 'a', body: dayBody('🍜汤圆') });
        assert.equal(res.status, 400, JSON.stringify(res.body));
        assert.equal(res.body.code, 'room_invalid');
        assert.ok(res.body.errors.some((error) => error.includes('名字不能使用「🍜」')), JSON.stringify(res.body));
        assert.equal(model.calls, 0, '格式检查不调用模型');

        res = await api('/api/rooms/me/name', { method: 'POST', who: 'a', body: dayBody('汤'.repeat(13)) });
        assert.equal(res.status, 400);
        assert.ok(res.body.errors.some((error) => error.includes('不能超过 12 个字')), JSON.stringify(res.body));
        assert.equal(model.calls, 0);

        res = await api('/api/rooms/me/name', { method: 'POST', who: 'a', body: dayBody('小满\u200b') });
        assert.equal(res.status, 400);
        assert.ok(res.body.errors.some((error) => error.includes('看不见或无法显示')), JSON.stringify(res.body));

        // ---- 合格：保存规范化后的名字；当场通过 → GET /me 的 texts.name.status 立即是 visible ----
        model.fallback = pass;
        res = await api('/api/rooms/me/name', { method: 'POST', who: 'a', body: dayBody('Ｒｉｃｅ' + '团'.repeat(8)) });
        assert.equal(res.status, 200, JSON.stringify(res.body));
        assert.equal(res.body.profile.sheet.name, 'Rice' + '团'.repeat(8), '12 个字，全角字母转半角');
        assert.equal(model.calls, 1);
        let me = await api('/api/rooms/me', { who: 'a' });
        assert.equal(me.status, 200);
        assert.equal(me.body.texts.name.status, 'visible', '当场通过的名字直接公开');

        // ---- 内容拦截（改名）：400 room_name_rejected，固定文案，名字不保存，不扣额度 ----
        const before = me.body;
        model.reply(flag('political', 0.95));
        res = await api('/api/rooms/me', {
            method: 'PUT', who: 'a',
            body: { sheet: { ...before.profile.sheet, name: '坏名字' }, visibility: 'residents', meets: 1, city: null }
        });
        assert.equal(res.status, 400, JSON.stringify(res.body));
        assert.equal(res.body.code, 'room_name_rejected');
        assert.deepEqual(res.body.errors, ['这个名字涉及政治敏感内容，请换一个']);
        assert.equal(model.calls, 2);
        me = await api('/api/rooms/me', { who: 'a' });
        assert.equal(me.body.profile.sheet.name, 'Rice' + '团'.repeat(8), '名字没保存');
        assert.equal(me.body.text_saves_left, before.text_saves_left, '不扣改名额度');
        assert.equal(me.body.texts.name.status, 'visible');

        // ---- 超频：429 room_name_rate_limited ----
        resetModeration();
        for (let i = 1; i <= 10; i += 1) {
            assert.deepEqual(await checkNameContent(`名字限流${i}`, { kind: 'companion', subject: `u:${ids.b}` }), { ok: true, checked: true });
        }
        model.fallback = pass;
        res = await api('/api/rooms/me/name', { method: 'POST', who: 'b', body: dayBody('小满') });
        assert.equal(res.status, 429, JSON.stringify(res.body));
        assert.equal(res.body.code, 'room_name_rate_limited');
        assert.ok(Array.isArray(res.body.errors) && res.body.errors.length, 'errors 里有提示');
        assert.equal(model.calls, 10);
        assert.equal((await api('/api/rooms/me', { who: 'b' })).body.named, false, '名字没有保存');

        // ---- 模型出错：名字照常保存，texts.name 是 checking（之后走原来的异步检查） ----
        resetModeration();
        let release;
        model.reply(new Error('network down'));
        model.fallback = () => new Promise((resolve) => { release = resolve; });
        res = await api('/api/rooms/me/name', { method: 'POST', who: 'c', body: dayBody('团子') });
        assert.equal(res.status, 200, JSON.stringify(res.body));
        await tick();
        me = await api('/api/rooms/me', { who: 'c' });
        assert.equal(me.body.texts.name.status, 'checking');
        assert.equal(model.calls, 2, '当场检查和异步检查各一次');
        release(pass());
        await enqueueTextChecks(sql, ids.c);
        me = await api('/api/rooms/me', { who: 'c' });
        assert.equal(me.body.texts.name.status, 'visible', '异步检查通过后转为 visible');

        // ---- 名字没改：以前起的带表情的旧名字照样能 PUT 保存其他设置，且不调用模型 ----
        resetModeration();
        model.fallback = pass;
        res = await api('/api/rooms/me/name', { method: 'POST', who: 'd', body: dayBody('旧名字') });
        assert.equal(res.status, 200, JSON.stringify(res.body));
        assert.equal(model.calls, 1);
        const stored = JSON.parse(sql.prepare('SELECT sheet FROM RoomProfile WHERE user_id = ?').get(ids.d).sheet);
        stored.name = '🍜汤圆';
        sql.prepare('UPDATE RoomProfile SET sheet = ? WHERE user_id = ?').run(JSON.stringify(stored), ids.d);
        sql.prepare("UPDATE RoomText SET value = '🍜汤圆' WHERE user_id = ? AND field = 'name'").run(ids.d);

        resetModeration();
        me = await api('/api/rooms/me', { who: 'd' });
        assert.equal(me.body.profile.sheet.name, '🍜汤圆');
        res = await api('/api/rooms/me', {
            method: 'PUT', who: 'd',
            body: { sheet: { ...me.body.profile.sheet, name: '🍜汤圆' }, visibility: 'self', meets: 0, city: null }
        });
        assert.equal(res.status, 200, JSON.stringify(res.body));
        assert.equal(res.body.profile.sheet.name, '🍜汤圆', '旧名字原样保存');
        assert.equal(model.calls, 0, '名字没改不检查内容');

        // ---- 改名字：保存规范化结果，当场通过立即 visible ----
        resetModeration();
        model.fallback = pass;
        res = await api('/api/rooms/me/name', { method: 'POST', who: 'e', body: dayBody('旧名') });
        assert.equal(res.status, 200, JSON.stringify(res.body));
        me = await api('/api/rooms/me', { who: 'e' });
        assert.equal(model.calls, 1);
        res = await api('/api/rooms/me', {
            method: 'PUT', who: 'e',
            body: { sheet: { ...me.body.profile.sheet, name: 'Ｒｉｃｅ团' }, visibility: 'residents', meets: 1, city: null }
        });
        assert.equal(res.status, 200, JSON.stringify(res.body));
        assert.equal(res.body.profile.sheet.name, 'Rice团', '全角字母转半角');
        assert.equal(model.calls, 2);
        me = await api('/api/rooms/me', { who: 'e' });
        assert.equal(me.body.texts.name.status, 'visible');

        // ---- 新起名字时的内容拦截：400 room_name_rejected，没有保存 ----
        resetModeration();
        model.reply(flag('insult', 0.95));
        res = await api('/api/rooms/me/name', { method: 'POST', who: 'g', body: dayBody('坏名字') });
        assert.equal(res.status, 400, JSON.stringify(res.body));
        assert.equal(res.body.code, 'room_name_rejected');
        assert.deepEqual(res.body.errors, ['这个名字含有辱骂或歧视内容，请换一个']);
        assert.equal(model.calls, 1);
        assert.equal((await api('/api/rooms/me', { who: 'g' })).body.named, false, '名字没有保存');

        // ---- 12 字边界 ----
        resetModeration();
        model.fallback = pass;
        res = await api('/api/rooms/me/name', { method: 'POST', who: 'f', body: dayBody('团'.repeat(12)) });
        assert.equal(res.status, 200, JSON.stringify(res.body));
        assert.equal(res.body.profile.sheet.name, '团'.repeat(12));

        console.log('room name rules tests passed: format, normalization, moderation rejection, rate limit, model failure, unchanged old emoji names, 12-char boundary.');
    } finally {
        server.closeAllConnections();
        await new Promise((resolve) => server.close(resolve));
    }
}

main().then(() => {
    db.close();
    fs.rmSync(temp, { recursive: true, force: true });
}).catch((error) => {
    console.error(error);
    try { db.close(); } catch (closeError) { }
    fs.rmSync(temp, { recursive: true, force: true });
    process.exitCode = 1;
});
