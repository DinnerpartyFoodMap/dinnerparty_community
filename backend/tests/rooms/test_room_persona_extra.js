// 小伙伴「每个角色一份性格」的接口补充测试（test_room_persona.js 没覆盖到的部分）：
// 预设与自定义的边界、role 校验顺序、并发与重复提交、来回切换、清单中途变化、管理员清空文本。
// 临时 SQLite + 临时 RESOURCE_PACK_DIR，本地 express；不读 .private，不发外部请求。
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const express = require('express');
const jwt = require('jsonwebtoken');

const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'room-persona-extra-'));
Object.assign(process.env, {
    DB_FILE: path.join(temp, 'test.sqlite'),
    RESOURCE_PACK_DIR: temp,
    LOG_TO_FILE: 'false',
    LOG_TO_CONSOLE: 'false',
    ROOMS_AUDIENCE: 'all',
    ROOM_TEXT_CHECK: 'false',
    NAME_MODERATION_ENABLED: 'false'
});
require.cache[require.resolve('../../infrastructure/redis')] = { exports: { isReady: () => false } };

const { db, init } = require('../../infrastructure/database');
const ai = require('../../infrastructure/aiClients');
const { beijingClock } = require('../../infrastructure/beijingClock');
const { setActiveCompanion } = require('../../modules/skins/services/companionState');
const { loadCorpus } = require('../../modules/rooms/services/roomCorpus');
const { getMe, nameRoom, saveProfile, clearTexts } = require('../../modules/rooms/services/roomProfile');
const { getDay, readDay } = require('../../modules/rooms/services/roomDay');
const { readTexts, enqueueTextChecks, resumeTextChecks } = require('../../modules/rooms/services/roomTextCheck');
const { hashSheet } = require('../../modules/rooms/services/roomPersona');
const { defaultQuirks } = require('../../modules/rooms/services/roomTraits');

const sql = db._raw;
const corpus = loadCorpus();
const SECRET = process.env.JWT_SECRET || 'yuyuko_secret_key';
const builtin = 'stick-figure';
const owl = 'owl';
const wren = 'wren';
const raven = 'raven';
const DAY = '2026-11-20';
const at = (day, time) => Date.parse(`${day}T${time}:00+08:00`);
const MIDDAY = at(DAY, '13:00');

const allTags = corpus.tags.groups.flatMap(({ tags }) => tags);
const exclusive = new Set(corpus.tags.exclusive.flat());
const freeTags = allTags.filter((tag) => !exclusive.has(tag));
const [T1, T2, T3] = freeTags;
const early = '早起';
const night = '夜猫子';
const quirks = corpus.quirks.map(({ id }) => id);
const [q1, q2] = corpus.situations.filter(({ quiz }) => quiz != null);
const options = (entry) => entry.variants.filter(({ rare }) => !rare);
const opt1 = options(q1)[0].id;
const opt1b = options(q1)[1].id;
const opt2 = options(q2)[0].id;
const owlPreset = { tags: [T1, T2], answers: { [q1.id]: opt1, [q2.id]: opt2 }, quirks: [quirks[0], quirks[1]], sayings: [] };

const tokens = {};
const ids = {};
let server;
const results = [];

const row = (id) => sql.prepare('SELECT * FROM RoomProfile WHERE user_id = ?').get(id);
const stored = (id) => JSON.parse(row(id).sheet);
const state = (id) => {
    const current = row(id);
    if (!current) return null;
    const { sheet, sheet_hash, enabled, visibility, meets, city, named_day } = current;
    return { sheet, sheet_hash, enabled, visibility, meets, city, named_day };
};
const select = (id, active) => setActiveCompanion(id, active, sql);
const pack = (id, name, preset) => ({ id, name, version: '1', entry: `${id}.model3.json`, ...(preset !== undefined ? { preset } : {}) });
const owlPack = pack(owl, '猫头鹰', owlPreset);
const wrenPack = pack(wren, '鹪鹩');
const ravenPack = pack(raven, '乌鸦', { tags: [T3] });

function catalog(...companions) {
    fs.writeFileSync(path.join(temp, 'catalog.json'), JSON.stringify({ companions }));
}

function addUser(id, { admin = null, companions = [owl, wren, raven] } = {}) {
    ids[id] = id;
    tokens[id] = jwt.sign({ id }, SECRET);
    sql.prepare('INSERT INTO User (id, username, password, admin_level) VALUES (?, ?, ?, ?)').run(id, id, 'unused', admin);
    for (const companion of companions) {
        sql.prepare('INSERT INTO UserCompanion (user_id, companion_id, unlocked_time) VALUES (?, ?, ?)')
            .run(id, companion, new Date().toISOString());
    }
}

async function test(name, fn) {
    try {
        await fn();
        results.push({ name, ok: true });
        console.log(`ok ${name}`);
    } catch (error) {
        results.push({ name, ok: false, error });
        console.error(`not ok ${name}`);
        console.error(error.stack || error);
    }
}

async function main() {
    init();
    catalog(owlPack, wrenPack, ravenPack);
    for (const id of ['base', 'presetOnly', 'fallback', 'naming', 'tracker', 'separate', 'gate', 'gate2', 'defaults',
        'race', 'quota', 'sun', 'list', 'raw', 'texts', 'plain', 'settingsShare']) addUser(id);
    addUser('dayViewer', { companions: [] });
    addUser('admin', { admin: 'YUYUKO', companions: [] });

    const app = express();
    app.use(express.json());
    app.use('/api/rooms', require('../../modules/rooms/routes/rooms'));
    app.use('/admin/rooms', require('../../modules/accounts/middleware/auth').requireAuth,
        require('../../modules/rooms/routes/adminRooms'));
    server = await new Promise((resolve) => { const s = app.listen(0, '127.0.0.1', () => resolve(s)); });
    const base = `http://127.0.0.1:${server.address().port}`;

    async function api(url, { method = 'GET', who, body } = {}) {
        const response = await fetch(base + url, {
            method,
            headers: {
                ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
                ...(who ? { Authorization: `Bearer ${tokens[who]}` } : {})
            },
            ...(body !== undefined ? { body: JSON.stringify(body) } : {})
        });
        const text = await response.text();
        let parsed;
        try { parsed = JSON.parse(text); } catch { parsed = text; }
        return { status: response.status, body: parsed };
    }
    const me = (who) => api('/api/rooms/me', { who });
    const meAt = (id, now) => getMe(sql, id, { now });
    const put = (who, body) => api('/api/rooms/me', { method: 'PUT', who, body });
    const postName = (who, body) => api('/api/rooms/me/name', { method: 'POST', who, body });
    const sheetOf = (id) => JSON.parse(row(id).sheet);

    await test('内置角色：GET /me 的 role / preset / 默认名', async () => {
        const res = await me('base');
        assert.equal(res.status, 200);
        assert.equal(res.body.role, builtin);
        assert.equal(res.body.preset, null);
        assert.equal(res.body.default_name, '饭桶');
        assert.equal(res.body.profile.sheet.name, '');
        assert.deepEqual(res.body.profile.sheet.answers, {});
    });

    await test('额外角色有预设：未入住时角色卡就是预设', async () => {
        select('presetOnly', owl);
        const res = await me('presetOnly');
        assert.equal(res.status, 200);
        assert.equal(res.body.role, owl);
        assert.equal(res.body.default_name, '猫头鹰');
        assert.deepEqual(res.body.preset, { name: '猫头鹰', ...owlPreset });
        assert.deepEqual(Object.keys(res.body.preset).sort(), ['answers', 'name', 'quirks', 'sayings', 'tags']);
        assert.deepEqual(res.body.profile.sheet, {
            name: '', tags: owlPreset.tags, untagged: [], answers: owlPreset.answers, quirks: owlPreset.quirks, sayings: []
        });
    });

    await test('额外角色没有预设：用内置角色那份性格', async () => {
        select('fallback', wren);
        const inactive = await meAt('fallback', MIDDAY);
        assert.equal(inactive.role, wren);
        assert.equal(inactive.preset, null);
        assert.equal(inactive.default_name, '鹪鹩');
        assert.deepEqual(inactive.profile.sheet, {
            name: '',
            tags: inactive.suggestions.tags.map(({ tag }) => tag),
            untagged: [],
            answers: {},
            quirks: defaultQuirks('fallback', inactive.suggestions.tags.map(({ tag }) => tag), corpus),
            sayings: []
        });
        select('fallback', builtin);
        const builtinSheet = (await meAt('fallback', MIDDAY)).profile.sheet;
        select('fallback', wren);
        assert.deepEqual((await meAt('fallback', MIDDAY)).profile.sheet, builtinSheet, '无预设、未改过时与内置角色同一份性格');
    });

    await test('起名带预设：提交的答案覆盖同题，其余保留；切回内置没有这次答案', async () => {
        select('naming', owl);
        const res = await postName('naming', { name: '小夜', visibility: 'residents', meets: 1, city: null,
            answers: { [q1.id]: opt1b } });
        assert.equal(res.status, 200);
        assert.deepEqual(res.body.profile.sheet.answers, { ...owlPreset.answers, [q1.id]: opt1b });
        assert.deepEqual(res.body.profile.sheet.tags, owlPreset.tags);
        assert.deepEqual(res.body.profile.sheet.quirks, owlPreset.quirks);
        const saved = stored('naming');
        assert.deepEqual(saved.answers, {}, '顶层不存这次答案');
        assert.deepEqual(saved.roles[owl].answers, { ...owlPreset.answers, [q1.id]: opt1b });

        select('naming', builtin);
        const top = (await meAt('naming', MIDDAY)).profile.sheet;
        assert.deepEqual(top.answers, {}, '内置角色没有这次的答案');
        assert.equal(top.quirks.length, 2);
        assert.equal(top.name, '小夜', '名字所有角色共用');
        select('naming', owl);
        assert.deepEqual((await meAt('naming', MIDDAY)).profile.sheet.answers,
            { ...owlPreset.answers, [q1.id]: opt1b }, '切回额外角色仍是合并后的答案');

        const q3 = corpus.situations.filter(({ quiz }) => quiz != null)[2];
        const opt3 = options(q3)[0].id;
        catalog(pack(owl, '猫头鹰', { tags: [T3], answers: { ...owlPreset.answers, [q3.id]: opt3 }, quirks: [quirks[2]] }),
            wrenPack, ravenPack);
        const frozen = (await meAt('naming', MIDDAY)).profile.sheet;
        assert.deepEqual(frozen.tags, owlPreset.tags, '改过的角色不跟随新预设');
        assert.deepEqual(frozen.answers, { ...owlPreset.answers, [q1.id]: opt1b }, '也不合并新加的题');
        catalog(owlPack, wrenPack, ravenPack);
    });

    await test('只改名字不固定预设；改回预设后继续跟着清单更新', async () => {
        select('tracker', owl);
        const named = await postName('tracker', { name: '阿灯', visibility: 'residents', meets: 1, city: null });
        assert.equal(named.status, 200);
        assert.equal(Object.hasOwn(stored('tracker').roles || {}, owl), false, '起名时性格与预设一样，不算改过');
        assert.deepEqual(named.body.profile.sheet.answers, owlPreset.answers);

        const reordered = {
            name: '阿灯',
            tags: [...owlPreset.tags].reverse(),
            untagged: [],
            answers: Object.fromEntries(Object.entries(owlPreset.answers).reverse()),
            quirks: [...owlPreset.quirks].reverse(),
            sayings: []
        };
        const saved = await put('tracker', { role: owl, sheet: reordered, visibility: 'residents', meets: 1, city: null });
        assert.equal(saved.status, 200);
        assert.equal(Object.hasOwn(stored('tracker').roles || {}, owl), false, '改回预设（顺序不同）等于没改过');

        const changedPreset = { tags: [T3], answers: {}, quirks: [quirks[0]] };
        catalog(pack(owl, '猫头鹰', changedPreset), wrenPack, ravenPack);
        let current = await me('tracker');
        assert.deepEqual(current.body.profile.sheet.tags, [T3]);
        assert.deepEqual(current.body.profile.sheet.quirks, [quirks[0]]);
        assert.equal(current.body.profile.sheet.name, '阿灯', '名字保留');

        const pinned = await put('tracker', { role: owl, sheet: {
            name: '阿灯', tags: [T2], untagged: [], answers: {}, quirks: [quirks[1]], sayings: []
        }, visibility: 'residents', meets: 1, city: null });
        assert.equal(pinned.status, 200);
        assert.ok(stored('tracker').roles[owl], '不同性格写到角色名下');
        catalog(pack(owl, '猫头鹰', { tags: [T1], answers: {}, quirks: [quirks[2]] }), wrenPack, ravenPack);
        current = await me('tracker');
        assert.deepEqual(current.body.profile.sheet.tags, [T2], '改过的角色不再跟随预设');
        assert.deepEqual(current.body.profile.sheet.quirks, [quirks[1]]);

        const back = await put('tracker', { role: owl, sheet: {
            name: '新灯', tags: [T1], untagged: [], answers: {}, quirks: [quirks[2]], sayings: []
        }, visibility: 'residents', meets: 1, city: null });
        assert.equal(back.status, 200);
        assert.equal(Object.hasOwn(stored('tracker').roles || {}, owl), false, '改回当前的预设后继续跟随');
        catalog(pack(owl, '猫头鹰', { tags: [T2], answers: {}, quirks: [quirks[3]] }), wrenPack, ravenPack);
        current = await me('tracker');
        assert.deepEqual(current.body.profile.sheet.tags, [T2]);
        assert.deepEqual(current.body.profile.sheet.quirks, [quirks[3]]);
        assert.equal(current.body.profile.sheet.name, '新灯');
        catalog(owlPack, wrenPack, ravenPack);
    });

    await test('来回切换：各角色自定义口头禅独立，名字和可见范围共用', async () => {
        select('separate', owl);
        await postName('separate', { name: '共用', visibility: 'residents', meets: 1, city: null });
        const owlSheet = { name: '共用', tags: [T1], untagged: [], answers: {}, quirks: [quirks[0]], sayings: ['开饭'] };
        assert.equal((await put('separate', { role: owl, sheet: owlSheet, visibility: 'self', meets: 1, city: null })).status, 200);

        const beforeSwitch = state('separate');
        select('separate', wren);
        assert.deepEqual(state('separate'), beforeSwitch, '切换角色不改角色卡');
        const wrenSheet = { name: '共用', tags: [T2], untagged: [], answers: {}, quirks: quirks.slice(0, 6), sayings: ['好吃'] };
        assert.equal((await put('separate', { role: wren, sheet: wrenSheet, visibility: 'residents', meets: 1, city: null })).status, 200);

        select('separate', builtin);
        const topSheet = { name: '共用', tags: [T3], untagged: [], answers: {}, quirks: [quirks[2]], sayings: ['再来'] };
        assert.equal((await put('separate', { role: builtin, sheet: topSheet, visibility: 'residents', meets: 1, city: null })).status, 200);

        for (const [role, expected] of [[owl, owlSheet], [wren, wrenSheet], [builtin, topSheet]]) {
            select('separate', role);
            const res = await meAt('separate', MIDDAY);
            assert.equal(res.role, role);
            assert.deepEqual(res.profile.sheet.tags, expected.tags, `${role} 的标签`);
            assert.deepEqual(res.profile.sheet.quirks, expected.quirks, `${role} 的小习惯`);
            assert.equal(res.profile.sheet.name, '共用');
            assert.deepEqual(res.profile.sheet.sayings, expected.sayings, `${role} 的口头禅`);
        }
        const saved = stored('separate');
        assert.deepEqual(Object.keys(saved.roles).sort(), [owl, wren].sort());
        assert.deepEqual(saved.tags, [T3]);
        assert.equal(row('separate').visibility, 'residents');

        select('separate', owl);
        const selfOnly = await put('separate', { role: owl, sheet: (await meAt('separate', MIDDAY)).profile.sheet,
            visibility: 'self', meets: 1, city: null });
        assert.equal(selfOnly.body.profile.meets, 0);
        select('separate', wren);
        const sharedSettings = await meAt('separate', MIDDAY);
        assert.deepEqual([sharedSettings.profile.visibility, sharedSettings.profile.meets], ['self', 0], '可见范围所有角色共用');
        select('separate', owl);
        await put('separate', { role: owl, sheet: (await meAt('separate', MIDDAY)).profile.sheet,
            visibility: 'residents', meets: 1, city: null });
    });
    await test('城市和可见范围所有角色共用', async () => {
        for (const city of ['广州', '空城']) {
            const { id: placeId } = sql.prepare(`INSERT INTO Place (name, latitude, longitude, category, description, moderation_status)
                VALUES (?, 23.1, 113.3, '家常菜', '一家普通的店', 'visible') RETURNING id`).get(`${city}小馆`);
            sql.prepare('INSERT INTO PlaceRegion (place_id, province, city, checked_at) VALUES (?, ?, ?, 0)').run(placeId, '广东', city);
        }
        select('settingsShare', owl);
        assert.equal((await postName('settingsShare', {
            name: '城市', visibility: 'self', meets: 1, city: '广州'
        })).body.profile.city, '广州');
        select('settingsShare', wren);
        const wrenView = await meAt('settingsShare', MIDDAY);
        assert.deepEqual([wrenView.profile.city, wrenView.profile.visibility, wrenView.profile.meets], ['广州', 'self', 0]);
        assert.equal((await put('settingsShare', { role: wren, visibility: 'residents', meets: 1, city: '空城',
            sheet: wrenView.profile.sheet })).body.profile.city, '空城');
        select('settingsShare', owl);
        assert.deepEqual([(await meAt('settingsShare', MIDDAY)).profile.city,
            (await meAt('settingsShare', MIDDAY)).profile.visibility], ['空城', 'residents']);
        assert.equal((await put('settingsShare', { role: owl, visibility: 'residents', meets: 1, city: null,
            sheet: (await meAt('settingsShare', MIDDAY)).profile.sheet })).body.profile.city, null);
        select('settingsShare', builtin);
        assert.equal((await meAt('settingsShare', MIDDAY)).profile.city, null);
    });

    await test('role 校验：可选、同值可用、不同 409、非字符串 400，且先于正文校验', async () => {
        select('gate', owl);
        assert.equal((await postName('gate', { name: '闸门', visibility: 'residents', meets: 1, city: null,
            role: owl })).status, 200);
        const current = (await meAt('gate', MIDDAY)).profile.sheet;
        const body = (patch = {}) => ({ sheet: current, visibility: 'residents', meets: 1, city: null, ...patch });
        assert.equal((await put('gate', body())).status, 200, '省略 role 使用服务器当前角色');
        assert.equal((await put('gate', body({ role: owl }))).status, 200, 'role 与当前角色相同');

        const snapshot = state('gate');
        const conflict = await put('gate', body({ role: wren, sheet: { ...current, name: '另一个名字' } }));
        assert.deepEqual([conflict.status, conflict.body.code], [409, 'room_role_changed']);
        assert.deepEqual(state('gate'), snapshot, '409 不写数据');
        assert.equal((await meAt('gate', MIDDAY)).profile.sheet.name, '闸门');

        const calls = [];
        const originalConfig = ai.hasDeepseekConfiguration;
        const originalComplete = ai.completeDeepseekJson;
        ai.hasDeepseekConfiguration = () => true;
        ai.completeDeepseekJson = async (input) => {
            calls.push(input);
            return { flagged: false, confidence: 0 };
        };
        process.env.NAME_MODERATION_ENABLED = 'true';
        try {
            const stale = await put('gate', body({ role: wren, sheet: { ...current, name: '模型名字' } }));
            assert.equal(stale.status, 409);
            assert.equal(calls.length, 0, '角色不符时不调用名字检查模型');
            assert.equal((await postName('gate2', { name: '模型名字', role: wren, visibility: 'residents', meets: 1, city: null })).status, 409);
            assert.equal(calls.length, 0, '起名时角色不符也不调用模型');
            assert.equal((await put('gate', body({ sheet: { ...current, name: '改名' } }))).status, 200);
            assert.equal(calls.length, 1, '名字改了才调用模型');
        } finally {
            process.env.NAME_MODERATION_ENABLED = 'false';
            ai.hasDeepseekConfiguration = originalConfig;
            ai.completeDeepseekJson = originalComplete;
        }

        const guarded = state('gate');
        for (const role of [null, 0, [], {}]) {
            const invalid = await put('gate', body({ role }));
            assert.deepEqual([invalid.status, invalid.body.code], [400, 'room_invalid'], JSON.stringify(role));
        }
        assert.deepEqual(state('gate'), guarded, '非字符串 role 不改数据');
        assert.equal((await put('gate', body({ role: wren, sheet: null }))).status, 409, '先校验 role 再校验正文');
        assert.equal((await postName('gate2', { name: '晚了', role: null, visibility: 'residents', meets: 1, city: null })).status, 400);
        assert.equal((await postName('gate2', { name: '晚了', role: [], visibility: 'residents', meets: 1, city: null })).status, 400);
        assert.equal((await postName('gate2', { name: '！？', visibility: 'residents', meets: 1, city: null })).status, 400);
    });

    await test('名字没改时不和当前角色默认名比较，改了仍然比较', async () => {
        assert.equal((await postName('defaults', { name: '猫头鹰', visibility: 'residents', meets: 1, city: null })).status, 200);
        select('defaults', owl);
        const current = (await meAt('defaults', MIDDAY)).profile.sheet;
        assert.equal(current.name, '猫头鹰');
        assert.equal((await put('defaults', { role: owl, visibility: 'residents', meets: 1, city: null,
            sheet: { ...current, tags: [T1] } })).status, 200, '已保存的名字等于当前角色默认名仍可保存');
        const renamed = await put('defaults', { role: owl, visibility: 'residents', meets: 1, city: null,
            sheet: { ...current, tags: [T1], name: '小灯' } });
        assert.equal(renamed.status, 200);
        const backToDefault = await put('defaults', { role: owl, visibility: 'residents', meets: 1, city: null,
            sheet: { ...current, tags: [T1], name: '猫头鹰' } });
        assert.equal(backToDefault.status, 400);
        assert.ok(backToDefault.body.errors.some((error) => error.includes('默认名')), JSON.stringify(backToDefault.body));
        await put('defaults', { role: owl, visibility: 'residents', meets: 1, city: null,
            sheet: { ...current, tags: [T1], name: '小灯' } });
        select('defaults', builtin);
        assert.equal((await put('defaults', { visibility: 'residents', meets: 1, city: null,
            sheet: { ...current, tags: [T1], name: '小灯' } })).status, 200, '名字没改仍可保存');
    });

    await test('并发重复入住：只成功一次，名字只写一次', async () => {
        select('race', owl);
        const body = { name: '星星', visibility: 'residents', meets: 1, city: null, answers: {} };
        const [first, second] = await Promise.all([postName('race', body), postName('race', body)]);
        assert.deepEqual([first.status, second.status].sort(), [200, 409]);
        const failed = first.status === 409 ? first : second;
        assert.equal(failed.body.code, 'room_already_named');
        assert.equal(sql.prepare('SELECT COUNT(*) AS n FROM RoomProfile WHERE user_id = ?').get('race').n, 1);
        assert.equal(sql.prepare('SELECT COUNT(*) AS n FROM RoomTextQuota WHERE user_id = ?').get('race').n, 0, '入住不扣文本额度');
        assert.equal(stored('race').name, '星星');
        assert.equal((await postName('race', body)).status, 409, '重复提交仍是 409');
    });

    await test('重复保存：内容没变不重复扣文本额度；并发同名只扣一次', async () => {
        select('quota', owl);
        await postName('quota', { name: '额度', visibility: 'residents', meets: 1, city: null });
        const current = (await meAt('quota', MIDDAY)).profile.sheet;
        const body = (patch = {}) => ({ role: owl, visibility: 'residents', meets: 1, city: null,
            sheet: { ...current, ...patch } });
        const same = await put('quota', body());
        assert.equal(same.body.text_saves_left, 10);
        const repeat = await put('quota', body());
        assert.equal(repeat.status, 200);
        assert.equal(repeat.body.text_saves_left, 10, '相同内容不重复扣');
        const day = beijingClock(new Date()).day;
        assert.equal(sql.prepare('SELECT COUNT(*) AS n FROM RoomTextQuota WHERE user_id = ? AND day = ?').get('quota', day).n, 0);

        const renamed = await put('quota', body({ name: '额度A' }));
        assert.equal(renamed.body.text_saves_left, 9);
        assert.equal((await put('quota', body({ name: '额度A' }))).body.text_saves_left, 9, '再次提交同名不扣');
        const [one, two] = await Promise.all([put('quota', body({ name: '额度B' })), put('quota', body({ name: '额度B' }))]);
        assert.deepEqual([one.status, two.status], [200, 200]);
        assert.equal(sql.prepare('SELECT count FROM RoomTextQuota WHERE user_id = ? AND day = ?').get('quota', day).count, 2);
        assert.equal(one.body.text_saves_left, 8);
        assert.equal(two.body.text_saves_left, 8);
        assert.equal(stored('quota').name, '额度B');
    });

    await test('当天已开始的事件不变：切换角色只重排后面，访客看到生效的标签和小习惯', async () => {
        select('sun', owl);
        await nameRoom(sql, 'sun', { name: '日历', visibility: 'residents', meets: 1, city: null, answers: {} },
            { now: at(DAY, '08:00') });
        assert.deepEqual((await saveProfile(sql, 'sun', { role: owl, visibility: 'residents', meets: 1, city: null,
            sheet: { name: '日历', tags: [early], untagged: [], answers: {}, quirks: [quirks[0]], sayings: ['开饭'] } },
            { now: at(DAY, '08:01') })).profile.sheet.tags, [early]);
        const eventKey = (event) => JSON.stringify([event.start_min, event.end_min, event.type, event.action, event.sound, event.detail, event.sid]);
        const first = getDay(sql, { viewerId: ids.dayViewer, ownerId: 'sun', day: DAY, now: MIDDAY });
        assert.deepEqual(first.owner.tags, [early]);
        assert.deepEqual(first.owner.quirks, [{ id: quirks[0], name: corpus.quirks.find((entry) => entry.id === quirks[0]).name }]);
        const started = first.events.filter(({ start_min }) => start_min <= 780).map(eventKey);
        const firstWake = readDay(sql, 'sun', DAY).wake_min;

        select('sun', wren);
        const second = getDay(sql, { viewerId: ids.dayViewer, ownerId: 'sun', day: DAY, now: MIDDAY });
        assert.deepEqual(second.owner.tags, stored('sun').tags, '无自定义的额外角色回落到内置那份');
        assert.deepEqual(second.events.filter(({ start_min }) => start_min <= 780).map(eventKey), started, '已开始的事件不变');
        const secondWake = readDay(sql, 'sun', DAY).wake_min;
        assert.notEqual(secondWake, firstWake, '生效的标签改变了作息，之后重排');
        assert.equal(readDay(sql, 'sun', DAY).sheet_hash,
            hashSheet((await meAt('sun', MIDDAY)).profile.sheet), '快照记录当前生效卡的哈希');

        select('sun', builtin);
        const third = getDay(sql, { viewerId: ids.dayViewer, ownerId: 'sun', day: DAY, now: MIDDAY });
        assert.deepEqual(third.owner.tags, stored('sun').tags);
        assert.deepEqual(third.events.filter(({ start_min }) => start_min <= 780).map(eventKey), started);

        select('sun', owl);
        const fourth = getDay(sql, { viewerId: ids.dayViewer, ownerId: 'sun', day: DAY, now: MIDDAY });
        assert.deepEqual(fourth.owner.tags, [early]);
        assert.deepEqual(fourth.events.filter(({ start_min }) => start_min <= 780).map(eventKey), started);
        assert.equal(readDay(sql, 'sun', DAY).wake_min, firstWake);
    });

    await test('清单中途变化：预设热更新、角色下架与恢复、旧客户端 role 409', async () => {
        select('list', owl);
        await postName('list', { name: '清单', visibility: 'residents', meets: 1, city: null });
        catalog(pack(owl, '猫头鹰', { tags: [T3], answers: {}, quirks: [quirks[0]] }), wrenPack, ravenPack);
        assert.deepEqual((await me('list')).body.profile.sheet.tags, [T3], '预设热更新');

        const snapshot = state('list');
        catalog(wrenPack, ravenPack);
        const delisted = await me('list');
        assert.deepEqual([delisted.body.role, delisted.body.preset, delisted.body.default_name], [builtin, null, '饭桶']);
        assert.deepEqual(state('list'), snapshot, '下架不改角色卡');
        assert.deepEqual(await put('list', { role: owl, visibility: 'residents', meets: 1, city: null,
            sheet: (await meAt('list', MIDDAY)).profile.sheet }), {
            status: 409, body: { error: '角色已经切换，请重新打开编辑页', code: 'room_role_changed' }
        });
        assert.deepEqual(state('list'), snapshot, '旧客户端写入 409 后数据不变');

        catalog(owlPack, wrenPack, ravenPack);
        const restored = await me('list');
        assert.equal(restored.body.role, owl);
        assert.deepEqual(restored.body.profile.sheet.tags, owlPreset.tags);
        assert.equal(restored.body.profile.sheet.name, '清单');

        await put('list', { role: owl, visibility: 'residents', meets: 1, city: null, sheet: {
            name: '清单', tags: [T1], untagged: [], answers: {}, quirks: [quirks[0]], sayings: []
        } });
        catalog(wrenPack, ravenPack);
        assert.equal((await me('list')).body.role, builtin);
        catalog(owlPack, wrenPack, ravenPack);
        const custom = await me('list');
        assert.equal(custom.body.role, owl);
        assert.deepEqual(custom.body.profile.sheet.tags, [T1], '恢复上架后自定义仍在');

        catalog(pack(owl, '猫头鹰', null), wrenPack, ravenPack);
        assert.equal((await me('list')).body.preset, null, 'preset 为 null 当作没有');
        catalog(pack(owl, '猫头鹰', [T1]), wrenPack, ravenPack);
        assert.equal((await me('list')).body.preset, null, 'preset 为数组当作没有');
        catalog(pack(owl, '猫头鹰', 'preset'), wrenPack, ravenPack);
        assert.equal((await me('list')).body.preset, null, 'preset 为字符串当作没有');
        catalog(owlPack, wrenPack, ravenPack);
    });

    await test('预设清洗：无效项忽略、其余照用，接口里的 preset 不带 untagged', async () => {
        const rare = q2.variants.find(({ rare }) => rare)?.id ?? 'no-such-option';
        const valid = { id: q1.id, value: opt1 };
        const malformed = {
            tags: ['不存在', T1, T1, early, night, ...allTags.slice(0, 12)],
            quirks: ['不存在', ...quirks.slice(0, 7)],
            answers: { [valid.id]: valid.value, [q2.id]: rare, unknown: 'nope' }
        };
        catalog(owlPack, wrenPack, pack(raven, '乌鸦', malformed));
        select('raw', raven);
        const res = await me('raw');
        assert.equal(res.status, 200);
        const preset = res.body.preset;
        assert.equal(preset.name, '乌鸦');
        assert.deepEqual(Object.keys(preset).sort(), ['answers', 'name', 'quirks', 'sayings', 'tags']);
        assert.ok(preset.tags.length <= 10);
        assert.equal(new Set(preset.tags).size, preset.tags.length, '去掉重复');
        assert.ok(preset.tags.every((tag) => allTags.includes(tag)), '去掉语料里没有的');
        assert.ok(!(preset.tags.includes(early) && preset.tags.includes(night)), '互斥标签只留先出现的');
        assert.ok(preset.quirks.length <= 6);
        assert.ok(preset.quirks.every((id) => quirks.includes(id)));
        assert.deepEqual(preset.answers, { [q1.id]: opt1 }, '稀有做法和不存在的情境忽略');
        assert.deepEqual(res.body.profile.sheet, {
            name: '', tags: preset.tags, untagged: [], answers: preset.answers, quirks: preset.quirks, sayings: []
        });

        for (const bad of [null, [T1], 'wrong']) {
            catalog(owlPack, wrenPack, pack(raven, '乌鸦', bad));
            const none = await me('raw');
            assert.equal(none.body.preset, null, JSON.stringify(bad));
            assert.deepEqual(none.body.profile.sheet, {
                name: '',
                tags: none.body.suggestions.tags.map(({ tag }) => tag),
                untagged: [],
                answers: {},
                quirks: defaultQuirks('raw', none.body.suggestions.tags.map(({ tag }) => tag), corpus),
                sayings: []
            });
        }
        catalog(owlPack, wrenPack, ravenPack);
    });

    await test('管理员清空文本：权限、任何角色的性格都不丢、访客看到角色默认名', async () => {
        select('texts', owl);
        await postName('texts', { name: '小夜', visibility: 'residents', meets: 1, city: null });
        assert.equal((await put('texts', { role: owl, visibility: 'residents', meets: 1, city: null, sheet: {
            name: '小夜', tags: [T1], untagged: [], answers: {}, quirks: [quirks[0]], sayings: ['开饭', '好饿']
        } })).status, 200);
        select('texts', wren);
        assert.equal((await put('texts', { role: wren, visibility: 'residents', meets: 1, city: null, sheet: {
            name: '小夜', tags: [T2], untagged: [], answers: {}, quirks: [quirks[1]], sayings: ['好吃']
        } })).status, 200);
        select('texts', owl);
        const before = stored('texts');
        assert.equal((await api(`/admin/rooms/texts/clear-texts`, { method: 'POST' })).status, 401);
        assert.equal((await api(`/admin/rooms/texts/clear-texts`, { method: 'POST', who: 'plain' })).status, 403);
        const cleared = await api(`/admin/rooms/texts/clear-texts`, { method: 'POST', who: 'admin' });
        assert.deepEqual([cleared.status, cleared.body], [200, { ok: true }]);
        const after = stored('texts');
        assert.deepEqual(after.roles, Object.fromEntries(Object.entries(before.roles)
            .map(([role, { sayings, ...traits }]) => [role, traits])), '各角色只移除口头禅');
        assert.deepEqual(after.sayings, []);
        assert.equal(after.name, '小夜');
        assert.deepEqual(after.inferred, before.inferred);

        select('texts', wren);
        const wrenView = await meAt('texts', MIDDAY);
        assert.deepEqual([wrenView.role, wrenView.profile.sheet.tags, wrenView.profile.sheet.sayings], [wren, [T2], []]);
        select('texts', owl);
        const owlView = await meAt('texts', MIDDAY);
        assert.deepEqual([owlView.profile.sheet.tags, owlView.profile.sheet.quirks, owlView.profile.sheet.sayings],
            [[T1], [quirks[0]], []]);
        const visit = getDay(sql, { viewerId: ids.dayViewer, ownerId: 'texts', now: Date.now() });
        assert.equal(visit.owner.name, '猫头鹰', '清空后访客看到当前角色默认名');
        assert.equal((await api(`/admin/rooms/plain/clear-texts`, { method: 'POST', who: 'admin' })).status, 404, '未入住');
        assert.ok(sql.prepare("SELECT COUNT(*) AS n FROM AdminAudit WHERE action = 'room-clear-texts' AND target_user_id = 'texts'").get().n >= 1);
    });

    await test('口头禅审核：预设即时公开，自填按角色保留结果，补录接纳新预设', async () => {
        const id = 'saying-moderation';
        addUser(id);
        const withSayings = (sayings) => pack(owl, owlPack.name, { ...owlPreset, sayings });
        const setPresets = (sayings) => catalog(withSayings(sayings), wrenPack, ravenPack);
        const priorDay = '2026-11-19';
        const dayView = (viewerId) => getDay(sql, { viewerId, ownerId: id, day: priorDay, now: MIDDAY });
        const textRows = () => sql.prepare("SELECT value, status FROM RoomText WHERE user_id = ? AND field LIKE 'saying:%' ORDER BY value").all(id);
        const baseline = ['好天气', '走走吧'];
        const calls = [];
        const originalConfig = ai.hasDeepseekConfiguration;
        const originalComplete = ai.completeDeepseekJson;
        ai.hasDeepseekConfiguration = () => true;
        ai.completeDeepseekJson = async ({ user }) => {
            const { text } = JSON.parse(user);
            calls.push(text);
            return { flagged: text === '审核甲', confidence: 1, reason: 'insult' };
        };
        try {
            setPresets(baseline);
            select(id, owl);
            await nameRoom(sql, id, { name: '白露', role: owl }, { now: at('2026-11-18', '08:00') });
            process.env.ROOM_TEXT_CHECK = 'true';
            const fresh = await meAt(id, MIDDAY);
            assert.deepEqual(fresh.profile.sheet.sayings, baseline);
            assert.deepEqual(fresh.texts.sayings, baseline.map((text) => ({ text, status: 'visible', reason: null })));
            assert.deepEqual(textRows(), []);
            assert.deepEqual(calls, []);

            dayView(id);
            const events = JSON.parse(readDay(sql, id, priorDay).events);
            for (const [index, text] of ['好天气', '审核甲', '审核乙'].entries()) {
                Object.assign(events[index], { sound: `「${text}」`, saying: true });
            }
            sql.prepare('UPDATE RoomDay SET events = ? WHERE user_id = ? AND day = ?').run(JSON.stringify(events), id, priorDay);
            const sounds = (viewer) => dayView(viewer).events.filter(({ saying }) => saying).map(({ sound }) => sound);
            assert.ok(sounds('dayViewer').includes('「好天气」'));
            setPresets(['好天气', '出门啦']);
            const updated = (await meAt(id, MIDDAY)).profile.sheet;
            assert.deepEqual(updated.sayings, ['好天气', '出门啦']);
            assert.deepEqual(textRows(), []);

            const topHash = row(id).sheet_hash;
            const answerOnly = { ...updated, answers: { ...updated.answers, [q1.id]: opt1b } };
            saveProfile(sql, id, { role: owl, sheet: answerOnly }, { now: MIDDAY });
            assert.deepEqual(textRows().map(({ status }) => status), ['visible', 'visible']);
            const edited = { ...answerOnly, sayings: ['好天气', '审核甲', '审核乙'] };
            saveProfile(sql, id, { role: owl, sheet: edited }, { now: MIDDAY });
            assert.equal(row(id).sheet_hash, topHash);
            assert.deepEqual(stored(id).sayings, []);
            assert.deepEqual(readTexts(sql, id, edited).sayings.map(({ status }) => status), ['visible', 'checking', 'checking']);
            assert.ok(sounds(id).includes('「审核乙」'));
            assert.ok(!sounds('dayViewer').includes('「审核乙」'));
            // 让另一角色登记这句，验证已经排队的口头禅也直接通过。
            catalog(withSayings(['好天气', '出门啦']), wrenPack, pack(raven, ravenPack.name, { sayings: ['审核乙'] }));
            await enqueueTextChecks(sql, id);
            assert.deepEqual(calls, ['审核甲']);
            assert.ok(!sounds('dayViewer').includes('「审核甲」'));
            assert.ok(sounds('dayViewer').includes('「审核乙」'));

            select(id, builtin);
            assert.ok(sounds('dayViewer').includes('「好天气」'), '切到内置角色仍展示已发生的预设台词');
            const builtinCard = (await meAt(id, MIDDAY)).profile.sheet;
            saveProfile(sql, id, { role: builtin, sheet: { ...builtinCard, sayings: ['内置一条'] } }, { now: MIDDAY });
            await enqueueTextChecks(sql, id);
            select(id, owl);
            assert.deepEqual((await meAt(id, MIDDAY)).profile.sheet, edited);
            assert.equal(textRows().find(({ value }) => value === '审核甲').status, 'self_only');
            assert.deepEqual(calls, ['审核甲', '内置一条']);

            setPresets(['审核甲', '好天气']);
            sql.prepare("DELETE FROM RoomText WHERE user_id = ? AND field = 'saying:好天气'").run(id);
            await resumeTextChecks(sql, MIDDAY);
            assert.deepEqual(calls, ['审核甲', '内置一条']);
            assert.equal(textRows().find(({ value }) => value === '审核甲').status, 'visible');
            setPresets(['出门啦']);
            await resumeTextChecks(sql, MIDDAY);
            assert.ok((await meAt(id, MIDDAY)).texts.sayings.every(({ status }) => status === 'visible'));
            assert.ok(sounds('dayViewer').includes('「好天气」'), '从清单移除后已保存的审核结果仍公开');
            assert.deepEqual(calls, ['审核甲', '内置一条']);
        } finally {
            await enqueueTextChecks(sql, id);
            process.env.ROOM_TEXT_CHECK = 'false';
            ai.hasDeepseekConfiguration = originalConfig;
            ai.completeDeepseekJson = originalComplete;
            catalog(owlPack, wrenPack, ravenPack);
        }
    });

    await test('旧卡、文本额度及清空：角色回退、零额度恢复预设、下架覆盖保留', async () => {
        const id = 'saying-clear';
        addUser(id);
        const presetSayings = ['好天气', '走走吧'];
        const currentPreset = { ...owlPreset, quirks: [], sayings: presetSayings };
        const currentPack = pack(owl, owlPack.name, currentPreset);
        const write = (role, sheet) => saveProfile(sql, id, { role, sheet }, { now: MIDDAY });
        try {
            catalog(currentPack, wrenPack, ravenPack);
            const named = await nameRoom(sql, id, { name: '小望' }, { now: at(DAY, '06:00') });
            const builtinCard = { ...named.profile.sheet, sayings: ['饭点到'] };
            write(builtin, builtinCard);
            select(id, wren);
            assert.deepEqual((await meAt(id, MIDDAY)).profile.sheet, builtinCard);
            const legacy = stored(id);
            const legacyTraits = { tags: [...currentPreset.tags], untagged: [], answers: currentPreset.answers, quirks: [] };
            legacy.roles = { [owl]: legacyTraits, [wren]: legacyTraits, delisted: { ...legacyTraits, sayings: ['旧词'] } };
            sql.prepare('UPDATE RoomProfile SET sheet = ? WHERE user_id = ?').run(JSON.stringify(legacy), id);
            assert.deepEqual((await meAt(id, MIDDAY)).profile.sheet.sayings, builtinCard.sayings);
            select(id, owl);
            const card = (await meAt(id, MIDDAY)).profile.sheet;
            assert.deepEqual(card.sayings, presetSayings);
            write(owl, { ...card, sayings: ['自填'] });
            assert.deepEqual(stored(id).roles.wren, legacyTraits, '保存当前角色不变更另一角色的旧卡');
            assert.deepEqual(stored(id).roles.owl.quirks, [], '只改口头禅时保留预设的空小习惯');
            sql.prepare('UPDATE RoomTextQuota SET count = 10 WHERE user_id = ? AND day = ?').run(id, DAY);
            assert.throws(() => write(owl, { ...card, name: '新望' }), { code: 'room_text_limit' });
            const restored = write(owl, { ...card, sayings: [...presetSayings].reverse() });
            assert.equal(restored.text_saves_left, 0);
            assert.deepEqual(restored.profile.sheet.sayings, presetSayings);
            assert.ok(!Object.hasOwn(stored(id).roles, owl));
            assert.throws(() => write(owl, { ...card, name: '新望' }), { code: 'room_text_limit' });

            sql.prepare('UPDATE RoomTextQuota SET count = 0 WHERE user_id = ? AND day = ?').run(id, DAY);
            write(owl, { ...card, sayings: ['只改这一句'] });
            const read = (now) => getDay(sql, { viewerId: id, ownerId: id, day: DAY, now });
            read(MIDDAY);
            clearTexts(sql, id, MIDDAY + 60_000);
            const cleared = stored(id);
            assert.deepEqual(cleared.sayings, []);
            assert.deepEqual(cleared.roles, { [wren]: legacyTraits, delisted: legacyTraits });
            assert.equal(sql.prepare("SELECT count(*) AS n FROM RoomText WHERE user_id = ? AND field LIKE 'saying:%'").get(id).n, 0);
            const snap = readDay(sql, id, DAY);
            read(MIDDAY + 120_000);
            read(MIDDAY + 180_000);
            assert.deepEqual(readDay(sql, id, DAY), snap);
            catalog(pack(owl, owlPack.name, { ...currentPreset, sayings: ['再见啦'] }), wrenPack, ravenPack);
            assert.deepEqual((await meAt(id, MIDDAY)).profile.sheet.sayings, ['再见啦']);
            select(id, wren);
            assert.deepEqual((await meAt(id, MIDDAY)).profile.sheet.sayings, []);
        } finally {
            catalog(owlPack, wrenPack, ravenPack);
        }
    });

    const failed = results.filter((result) => !result.ok);
    console.log(`Room persona extra: ${results.length - failed.length}/${results.length} cases passed.`);
    if (failed.length) process.exitCode = 1;
}

main().catch((error) => {
    console.error(error);
    process.exitCode = 1;
}).finally(() => {
    server?.close();
    db._raw.close();
    fs.rmSync(temp, { recursive: true, force: true });
});
