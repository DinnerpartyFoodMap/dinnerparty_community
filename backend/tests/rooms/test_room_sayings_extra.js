// 小伙伴「口头禅跟着角色走」的补充测试（test_room_persona.js / test_room_persona_extra.js /
// test_room_traits.js / test_room_api.js 没覆盖到的部分）：旧数据回退、任一角色预设即时公开、
// 来回切换保留审核结果、恢复预设的计数、顶层哈希与键顺序不变、启动补录、拼桌降级后的台词去重、
// 一次请求只读一次清单，以及预设清洗和住民共用一套校验。
// 临时 SQLite + 临时 RESOURCE_PACK_DIR，本地 express；不读 .private，不发外部请求（模型全部替换）。
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createHash } = require('node:crypto');
const express = require('express');
const jwt = require('jsonwebtoken');

const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'room-sayings-extra-'));
Object.assign(process.env, {
    DB_FILE: path.join(temp, 'test.sqlite'),
    RESOURCE_PACK_DIR: temp,
    JWT_SECRET: 'room-sayings-extra-secret-0123456789abcdef',
    LOG_TO_FILE: 'false',
    LOG_TO_CONSOLE: 'false',
    ROOMS_AUDIENCE: 'all',
    ROOM_TEXT_CHECK: 'false',
    NAME_MODERATION_ENABLED: 'false'
});
require.cache[require.resolve('../../infrastructure/redis')] = { exports: { isReady: () => false } };

const { db, init } = require('../../infrastructure/database');
const ai = require('../../infrastructure/aiClients');
const { beijingClock, daysBefore } = require('../../infrastructure/beijingClock');
const { setActiveCompanion } = require('../../modules/skins/services/companionState');
const { loadCorpus } = require('../../modules/rooms/services/roomCorpus');
const { getMe, nameRoom, saveProfile, clearTexts } = require('../../modules/rooms/services/roomProfile');
const { getDay, readDay } = require('../../modules/rooms/services/roomDay');
const { syncTexts, enqueueTextChecks, resumeTextChecks } = require('../../modules/rooms/services/roomTextCheck');
const { hashSheet, rolePreset, allPresetSayings, effectivePersona } = require('../../modules/rooms/services/roomPersona');
const { normalizeSayings, normalizeSheet } = require('../../modules/rooms/services/roomTraits');

const sql = db._raw;
const corpus = loadCorpus();
const SECRET = process.env.JWT_SECRET;
const builtin = 'stick-figure';
const owl = 'owl';
const frog = 'frog';
const wren = 'wren';
const raven = 'raven';
const DAY = '2026-11-20';
const MIDDAY = Date.parse(`${DAY}T13:00:00+08:00`);
const at = (day, time) => Date.parse(`${day}T${time}:00+08:00`);

const allTags = corpus.tags.groups.flatMap(({ tags }) => tags);
const exclusive = new Set(corpus.tags.exclusive.flat());
const freeTags = allTags.filter((tag) => !exclusive.has(tag));
const [T1, T2, T3] = freeTags;
const quirks = corpus.quirks.map(({ id }) => id);
const [q1, q2] = corpus.situations.filter(({ quiz }) => quiz != null);
const options = (entry) => entry.variants.filter(({ rare }) => !rare);
const opt1 = options(q1)[0].id;

const tokens = {};
let server;
const results = [];

const pack = (id, name, preset) => ({ id, name, version: '1', entry: `${id}.model3.json`,
    ...(preset !== undefined ? { preset } : {}) });
const owlPreset = { tags: [T1], answers: { [q1.id]: opt1 }, quirks: [quirks[0], quirks[1]], sayings: ['早安', '开饭'] };
const frogPreset = { tags: [T2] };
const ravenPreset = { tags: [T3], answers: {}, quirks: [], sayings: ['乌鸦句'] };
const owlPack = pack('owl', '猫头鹰', owlPreset);
const frogPack = pack('frog', '青蛙', frogPreset);
const wrenPack = pack('wren', '鹪鹩');
const ravenPack = pack('raven', '乌鸦', ravenPreset);

function catalog(...packs) {
    fs.writeFileSync(path.join(temp, 'catalog.json'), JSON.stringify({ companions: packs }));
}

const row = (id) => sql.prepare('SELECT * FROM RoomProfile WHERE user_id = ?').get(id);
const stored = (id) => JSON.parse(row(id).sheet);

function addUser(id, { admin = null, companions = ['owl', 'frog', 'wren', 'raven'] } = {}) {
    tokens[id] = jwt.sign({ id }, SECRET);
    sql.prepare('INSERT INTO User (id, username, password, admin_level) VALUES (?, ?, ?, ?)').run(id, id, 'unused', admin);
    for (const companion of companions) {
        sql.prepare('INSERT INTO UserCompanion (user_id, companion_id, unlocked_time) VALUES (?, ?, ?)')
            .run(id, companion, new Date(MIDDAY).toISOString());
    }
}

const select = (id, active) => setActiveCompanion(id, active, sql);

// 顶层卡的哈希：和 roomPersona.hashSheet 一样按原字段顺序、answers 排序后计算（这里手写一份，
// 用来锁定“算法和结果不变”，不能直接调用被测函数）。
const topOf = ({ name, tags, untagged, answers, quirks, sayings }) => ({ name, tags, untagged, answers, quirks, sayings });
function expectedTopHash(sheet) {
    const top = topOf(sheet);
    const answers = Object.fromEntries(Object.entries(top.answers).sort(([a], [b]) => a.localeCompare(b)));
    return createHash('sha256').update(JSON.stringify({ ...top, answers })).digest('hex');
}

function writeProfile(id, sheet, { enabled = 1, visibility = 'residents', meets = 1, city = null,
    namedDay = daysBefore(DAY, 30), namedAt = at(daysBefore(DAY, 30), '09:00') } = {}) {
    sql.prepare(`INSERT INTO RoomProfile
        (user_id, enabled, visibility, meets, city, sheet, sheet_hash, named_at_ms, named_day, updated_at_ms)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(user_id) DO UPDATE SET enabled = excluded.enabled, visibility = excluded.visibility,
        meets = excluded.meets, city = excluded.city, sheet = excluded.sheet, sheet_hash = excluded.sheet_hash,
        named_at_ms = excluded.named_at_ms, named_day = excluded.named_day, updated_at_ms = excluded.updated_at_ms`)
        .run(id, enabled, visibility, meets, city, JSON.stringify(sheet), expectedTopHash(sheet), namedAt, namedDay, MIDDAY);
}

function save(id, { role, sheet, visibility = 'residents', meets = 1, city = null }, now = MIDDAY) {
    return saveProfile(sql, id, { role, sheet, visibility, meets, city }, { now });
}

function addPlace(name, category = '面食') {
    const { id } = sql.prepare(`INSERT INTO Place (name, latitude, longitude, category, description, moderation_status)
        VALUES (?, 30, 120, ?, '一家普通的店', 'visible') RETURNING id`).get(name, category);
    return id;
}

const sayingEvent = (sound, start, end) => ({ type: 'home', start_min: start, end_min: end, sid: null, vid: null,
    quirk: null, icon: 'book', action: '{a}坐着', sound, detail: null, saying: true, star: null, outing: null,
    place_id: null, meet_id: null });
const meetEvent = (placeId, meetId, start, end) => ({ type: 'meet', start_min: start, end_min: end, sid: null,
    vid: null, quirk: null, icon: 'eat', action: '剧情', sound: null, detail: null, saying: false, star: null,
    outing: null, place_id: placeId, meet_id: meetId });

function insertDay(id, day, events) {
    sql.prepare(`INSERT INTO RoomDay (user_id, day, sheet_hash, city, corpus_version, events, used, wake_min, sleep_min,
        generated_at_ms) VALUES (?, ?, ?, NULL, ?, ?, '[]', 480, 1440, 0)
        ON CONFLICT(user_id, day) DO UPDATE SET sheet_hash = excluded.sheet_hash, events = excluded.events,
        used = excluded.used, wake_min = excluded.wake_min, sleep_min = excluded.sleep_min`)
        .run(id, day, expectedTopHash(stored(id)), corpus.version, JSON.stringify(events));
}

function insertMeet({ day, x, y, script, place, start, end, seed }) {
    return sql.prepare(`INSERT INTO RoomMeet (day, kind, x_user, y_user, script_id, bond_script_id, bond_swap,
        place_id, start_min, end_min, seed, created_at_ms) VALUES (?, 'table', ?, ?, ?, NULL, 0, ?, ?, ?, ?, 0)
        RETURNING id`).get(day, x, y, script, place, start, end, seed).id;
}

const sayingRows = (id) => sql.prepare(`SELECT field, value, status, report FROM RoomText
    WHERE user_id = ? AND substr(field, 1, 7) = 'saying:' ORDER BY value`).all(id);

async function test(name, fn) {
    try {
        await fn();
        results.push({ name, ok: true });
        console.log(`ok ${name}`);
    } catch (error) {
        results.push({ name, ok: false, error });
        console.error(`not ok ${name}\n${error.stack || error}`);
    }
}

async function main() {
    init();
    catalog(owlPack, frogPack, wrenPack, ravenPack);
    for (const id of ['legacy', 'preset-fresh', 'coincide', 'switch-sayings', 'quota-sayings', 'hash-top',
        'backfill', 'solo-sayings', 'solo-partner', 'clear-other', 'api-user', 'viewer']) addUser(id);

    const app = express();
    app.use(express.json());
    app.use('/api/rooms', require('../../modules/rooms/routes/rooms'));
    server = await new Promise((resolve) => { const s = app.listen(0, '127.0.0.1', () => resolve(s)); });
    const base = `http://127.0.0.1:${server.address().port}`;

    async function api(url, who, { method = 'GET', body } = {}) {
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

    // -----------------------------------------------------------------------
    // 旧数据：roles[<id>] 没有 sayings 键，缺的键用基线补齐
    // -----------------------------------------------------------------------
    await test('旧数据：roles 缺 sayings 时用预设或顶层，别的角色项不动', async () => {
        const id = 'legacy';
        const top = { name: '旧名', tags: [T1], untagged: [], answers: {}, quirks: [quirks[0]], sayings: ['顶层句'] };
        const roles = {
            owl: { tags: [T2], untagged: [], answers: {}, quirks: [quirks[1]] },
            wren: { tags: [T3], untagged: [], answers: {}, quirks: [quirks[2]] },
            ghost: { tags: [T1], untagged: [], answers: {}, quirks: [quirks[3]] }
        };
        writeProfile(id, { ...top, roles });

        select(id, owl);
        const owlView = await getMe(sql, id, { now: MIDDAY });
        assert.deepEqual(owlView.profile.sheet, {
            name: '旧名', tags: [T2], untagged: [], answers: {}, quirks: [quirks[1]], sayings: owlPreset.sayings
        }, '缺 sayings 的预设角色用预设口头禅');
        assert.deepEqual(owlView.preset.sayings, owlPreset.sayings);

        select(id, frog);
        const frogView = await getMe(sql, id, { now: MIDDAY });
        assert.deepEqual(frogView.preset.sayings, [], '预设没写 sayings 时为空');
        assert.deepEqual(frogView.profile.sheet.sayings, []);

        select(id, wren);
        const wrenView = await getMe(sql, id, { now: MIDDAY });
        assert.equal(wrenView.preset, null);
        assert.deepEqual(wrenView.profile.sheet.sayings, ['顶层句'], '没有预设的旧角色用顶层口头禅');
        assert.deepEqual(wrenView.profile.sheet.tags, [T3]);

        const before = stored(id);
        save(id, { role: wren, sheet: { ...wrenView.profile.sheet, tags: [T1] } });
        const after = stored(id);
        assert.deepEqual(after.roles.owl, before.roles.owl, '保存当前角色不改别的角色项');
        assert.deepEqual(after.roles.ghost, before.roles.ghost);
        assert.deepEqual(after.sayings, ['顶层句'], '额外角色保存不动顶层口头禅');
        assert.deepEqual(after.roles.wren.tags, [T1]);

        select(id, builtin);
        assert.deepEqual((await getMe(sql, id, { now: MIDDAY })).profile.sheet.sayings, ['顶层句']);

        const ghost = effectivePersona(JSON.parse(row(id).sheet), row(id).sheet_hash, 'ghost', null);
        assert.deepEqual(ghost.sheet.sayings, ['顶层句'], '清单里没有的旧角色也按顶层补齐');
        assert.deepEqual(ghost.sheet.tags, [T1]);
    });

    // -----------------------------------------------------------------------
    // 未改过的预设角色：直接公开、不写 RoomText、不送模型，清单热更新
    // -----------------------------------------------------------------------
    await test('未改过的预设：口头禅即时公开、不写 RoomText、不调用模型，改清单即更新', async () => {
        const id = 'preset-fresh';
        select(id, owl);
        await nameRoom(sql, id, { name: '白露', role: owl, visibility: 'residents', meets: 1, city: null },
            { now: at(daysBefore(DAY, 5), '09:00') });
        assert.equal(Object.hasOwn(stored(id), 'roles'), false, '未改过的预设不写 roles');

        const preset = rolePreset(owl, corpus);
        const view = await getMe(sql, id, { now: MIDDAY });
        assert.deepEqual(view.profile.sheet.sayings, preset.sayings);
        assert.deepEqual(view.preset.sayings, preset.sayings);
        assert.deepEqual(view.texts.sayings, preset.sayings.map((text) => ({ text, status: 'visible', reason: null })));
        assert.deepEqual(Object.keys(view.profile.sheet), ['name', 'tags', 'untagged', 'answers', 'quirks', 'sayings'],
            '生效卡的字段顺序不变');
        assert.equal(sayingRows(id).length, 0, '未改过的预设文字不写 RoomText');

        const calls = [];
        const originalConfig = ai.hasDeepseekConfiguration;
        const originalComplete = ai.completeDeepseekJson;
        ai.hasDeepseekConfiguration = () => true;
        ai.completeDeepseekJson = async ({ user }) => {
            calls.push(JSON.parse(user).text);
            return { flagged: false, confidence: 0 };
        };
        process.env.ROOM_TEXT_CHECK = 'true';
        try {
            const presetView = await getMe(sql, id, { now: MIDDAY });
            assert.deepEqual(presetView.texts.sayings, preset.sayings.map((text) => ({ text, status: 'visible', reason: null })));

            const pastDay = daysBefore(DAY, 1);
            insertDay(id, pastDay, [sayingEvent(`「${preset.sayings[0]}」`, 600, 620)]);
            const visitor = getDay(sql, { viewerId: 'viewer', ownerId: id, day: pastDay, now: at(DAY, '23:59') });
            assert.ok(visitor.events.some(({ sound }) => sound === `「${preset.sayings[0]}」`), '访客在时间线里看到预设口头禅');
            assert.deepEqual(calls, [], '预设文字不送模型');

            catalog(pack('owl', '猫头鹰', { ...owlPreset, sayings: ['出门'] }), frogPack, wrenPack, ravenPack);
            const updated = await getMe(sql, id, { now: MIDDAY });
            assert.deepEqual(updated.profile.sheet.sayings, ['出门'], '改清单后下次读取就是新的');
            assert.deepEqual(updated.texts.sayings, [{ text: '出门', status: 'visible', reason: null }]);
            assert.deepEqual(calls, []);
        } finally {
            process.env.ROOM_TEXT_CHECK = 'false';
            ai.hasDeepseekConfiguration = originalConfig;
            ai.completeDeepseekJson = originalComplete;
            catalog(owlPack, frogPack, wrenPack, ravenPack);
        }
    });

    // -----------------------------------------------------------------------
    // 住民自填的文字等于任一已登记角色的预设（不要求是当前角色）
    // -----------------------------------------------------------------------
    await test('自填文字等于任一角色预设：直接公开，不送模型', async () => {
        const id = 'coincide';
        await nameRoom(sql, id, { name: '巧合', visibility: 'residents', meets: 1, city: null },
            { now: at(daysBefore(DAY, 5), '09:00') });
        const card = (await getMe(sql, id, { now: MIDDAY })).profile.sheet;

        const calls = [];
        const originalConfig = ai.hasDeepseekConfiguration;
        const originalComplete = ai.completeDeepseekJson;
        ai.hasDeepseekConfiguration = () => true;
        ai.completeDeepseekJson = async ({ user }) => {
            calls.push(JSON.parse(user).text);
            return { flagged: false, confidence: 0 };
        };
        process.env.ROOM_TEXT_CHECK = 'true';
        try {
            const saved = save(id, { role: builtin, sheet: { ...card, sayings: ['乌鸦句'] } });
            assert.equal(saved.text_saves_left, 9);
            assert.deepEqual(calls, [], '和另一个角色的预设相同也不送模型');
            assert.deepEqual(sayingRows(id), [{ field: 'saying:乌鸦句', value: '乌鸦句', status: 'visible', report: null }]);
            const view = await getMe(sql, id, { now: MIDDAY });
            assert.deepEqual(view.texts.sayings, [{ text: '乌鸦句', status: 'visible', reason: null }]);

            const pastDay = daysBefore(DAY, 1);
            insertDay(id, pastDay, [sayingEvent('「乌鸦句」', 600, 620)]);
            const visitor = getDay(sql, { viewerId: 'viewer', ownerId: id, day: pastDay, now: at(DAY, '23:59') });
            assert.ok(visitor.events.some(({ sound }) => sound === '「乌鸦句」'), '访客看得到');
        } finally {
            process.env.ROOM_TEXT_CHECK = 'false';
            ai.hasDeepseekConfiguration = originalConfig;
            ai.completeDeepseekJson = originalComplete;
        }
    });

    // -----------------------------------------------------------------------
    // 来回切换角色：各角色口头禅独立，自填的审核结果和已存下的预设文字都保留
    // -----------------------------------------------------------------------
    await test('来回切换：自填审核结果不丢、不重审，访客仍看不到未通过的那句', async () => {
        const id = 'switch-sayings';
        select(id, owl);
        await nameRoom(sql, id, { name: '换角', role: owl, visibility: 'residents', meets: 1, city: null },
            { now: at(daysBefore(DAY, 5), '09:00') });

        const calls = [];
        const originalConfig = ai.hasDeepseekConfiguration;
        const originalComplete = ai.completeDeepseekJson;
        ai.hasDeepseekConfiguration = () => true;
        ai.completeDeepseekJson = async ({ user }) => {
            const { text } = JSON.parse(user);
            calls.push(text);
            return text === '自己句'
                ? { flagged: true, reason: 'insult', confidence: 0.99 }
                : { flagged: false, confidence: 0 };
        };
        process.env.ROOM_TEXT_CHECK = 'true';
        try {
            const owlCard = (await getMe(sql, id, { now: MIDDAY })).profile.sheet;
            save(id, { role: owl, sheet: { ...owlCard, sayings: ['早安', '自己句'] } });
            await enqueueTextChecks(sql, id);
            assert.deepEqual(calls, ['自己句'], '自填的一句送模型');
            assert.deepEqual(sayingRows(id).map(({ value, status }) => [value, status]),
                [['早安', 'visible'], ['自己句', 'self_only']], '一起存下的预设文字直接 visible');

            select(id, builtin);
            const builtinCard = (await getMe(sql, id, { now: MIDDAY })).profile.sheet;
            save(id, { role: builtin, sheet: { ...builtinCard, sayings: ['内置句'] } });
            await enqueueTextChecks(sql, id);
            assert.deepEqual([...calls].sort(), ['内置句', '自己句'].sort());
            assert.deepEqual(stored(id).roles.owl.sayings, ['早安', '自己句'], '切到内置角色后额外角色的口头禅还在');

            select(id, owl);
            const back = await getMe(sql, id, { now: MIDDAY });
            assert.deepEqual(back.profile.sheet.sayings, ['早安', '自己句']);
            assert.deepEqual(back.texts.sayings.map(({ text, status }) => [text, status]),
                [['早安', 'visible'], ['自己句', 'self_only']], '切回来审核结果还在');
            assert.equal(calls.length, 2, '没有重新送审');

            const pastDay = daysBefore(DAY, 1);
            insertDay(id, pastDay, [sayingEvent('「早安」', 600, 620), sayingEvent('「自己句」', 640, 660)]);
            const visitor = getDay(sql, { viewerId: 'viewer', ownerId: id, day: pastDay, now: at(DAY, '23:59') });
            const visitorSounds = new Map(visitor.events.map(({ start_min, sound }) => [start_min, sound]));
            assert.equal(visitorSounds.get(600), '「早安」');
            assert.equal(visitorSounds.get(640), null, '未通过的那句访客看不到');
            const own = getDay(sql, { viewerId: id, ownerId: id, day: pastDay, now: at(DAY, '23:59') });
            const ownSounds = new Map(own.events.map(({ start_min, sound }) => [start_min, sound]));
            assert.equal(ownSounds.get(600), '「早安」');
            assert.equal(ownSounds.get(640), '「自己句」', '主人看得到自己填的');

            select(id, builtin);
            select(id, owl);
            assert.equal(calls.length, 2, '再切一次也不重审');
            assert.deepEqual((await getMe(sql, id, { now: MIDDAY })).texts.sayings.map(({ status }) => status),
                ['visible', 'self_only']);
        } finally {
            process.env.ROOM_TEXT_CHECK = 'false';
            ai.hasDeepseekConfiguration = originalConfig;
            ai.completeDeepseekJson = originalComplete;
        }
    });

    // -----------------------------------------------------------------------
    // 次数：恢复预设免扣、零额度也能恢复；只改名照旧扣
    // -----------------------------------------------------------------------
    await test('次数：恢复预设不扣且零额度可用，只改名照旧扣，同时改名也扣', async () => {
        const id = 'quota-sayings';
        select(id, owl);
        const named = await nameRoom(sql, id, { name: '额度', role: owl, visibility: 'residents', meets: 1, city: null },
            { now: at(daysBefore(DAY, 5), '09:00') });
        let current = named.profile.sheet;
        let saved;
        const put = (patch) => {
            saved = save(id, { role: owl, sheet: { ...current, ...patch } });
            current = saved.profile.sheet;
            return saved;
        };
        assert.equal(named.text_saves_left, 10);

        put({ sayings: [...owlPreset.sayings, '丙句'] });
        assert.equal(saved.text_saves_left, 9);
        assert.ok(Object.hasOwn(stored(id).roles, 'owl'));

        put({ sayings: [...owlPreset.sayings].reverse() });
        assert.equal(saved.text_saves_left, 9, '改回和预设一样（顺序不同）不扣次数');
        assert.equal(Object.hasOwn(stored(id).roles, 'owl'), false, '改回预设后删除角色项');
        assert.deepEqual(saved.profile.sheet.sayings, owlPreset.sayings);

        put({ name: '额度甲' });
        assert.equal(saved.text_saves_left, 8, '口头禅本来就等于预设、只改名字照旧扣');

        put({ sayings: ['丁句'] });
        assert.equal(saved.text_saves_left, 7);

        sql.prepare('UPDATE RoomTextQuota SET count = 10 WHERE user_id = ? AND day = ?')
            .run(id, beijingClock(new Date(MIDDAY)).day);
        assert.throws(() => put({ sayings: ['戊句'] }), { code: 'room_text_limit' });
        assert.deepEqual(current.sayings, ['丁句'], '额度用完时非预设的改动不保存');

        put({ sayings: [...owlPreset.sayings].reverse() });
        assert.equal(saved.text_saves_left, 0, '次数用完也能恢复预设');
        assert.equal(Object.hasOwn(stored(id).roles, 'owl'), false);

        assert.throws(() => put({ name: '额度乙' }), { code: 'room_text_limit' }, '同时改名照旧扣');
        assert.throws(() => put({ name: '额度丙', sayings: [...owlPreset.sayings].reverse() }), { code: 'room_text_limit' });
    });

    // -----------------------------------------------------------------------
    // 顶层哈希和键顺序不变；预设角色保存只把名字写顶层
    // -----------------------------------------------------------------------
    await test('顶层哈希与键顺序不变；预设角色保存只把名字写顶层', async () => {
        const id = 'hash-top';
        const named = await nameRoom(sql, id, { name: '哈希', visibility: 'residents', meets: 1, city: null },
            { now: at(DAY, '06:00') });
        let current = named.profile.sheet;
        let saved = save(id, { role: builtin, sheet: { ...current, tags: [T1], sayings: ['顶层句'] } });
        current = saved.profile.sheet;
        assert.equal(row(id).sheet_hash, expectedTopHash(current), '顶层哈希算法和结果不变');
        assert.deepEqual(Object.keys(stored(id)).slice(0, 6), ['name', 'tags', 'untagged', 'answers', 'quirks', 'sayings']);
        assert.deepEqual(stored(id).sayings, ['顶层句']);

        const sentinel = sayingEvent('「顶层句」', 600, 620);
        insertDay(id, DAY, [sentinel]);
        const sameDay = getDay(sql, { viewerId: id, ownerId: id, day: DAY, now: MIDDAY });
        assert.deepEqual(sameDay.events.map(({ sound }) => sound), ['「顶层句」'], '哈希一致的旧快照不重排');
        assert.deepEqual(JSON.parse(readDay(sql, id, DAY).events), [sentinel]);

        const topHash = row(id).sheet_hash;
        select(id, owl);
        const owlCard = (await getMe(sql, id, { now: MIDDAY })).profile.sheet;
        saved = save(id, { role: owl, sheet: { ...owlCard, tags: [T2], sayings: ['角色句'] } });
        assert.deepEqual(stored(id).sayings, ['顶层句'], '预设角色保存时顶层口头禅不动');
        assert.equal(row(id).sheet_hash, topHash, '没改名时顶层哈希不变');
        assert.deepEqual(stored(id).roles.owl.sayings, ['角色句']);

        save(id, { role: owl, sheet: { ...saved.profile.sheet, name: '新名' } });
        assert.equal(stored(id).name, '新名', '只有名字写顶层');
        assert.deepEqual(stored(id).sayings, ['顶层句']);
        assert.equal(row(id).sheet_hash, expectedTopHash({ ...topOf(stored(id)), name: '新名' }));
        assert.deepEqual(stored(id).roles.owl.sayings, ['角色句']);

        select(id, builtin);
        const top = (await getMe(sql, id, { now: MIDDAY })).profile.sheet;
        assert.equal(top.name, '新名');
        assert.deepEqual(top.sayings, ['顶层句']);
    });

    // -----------------------------------------------------------------------
    // 启动补录：包括 roles 里的口头禅；预设直接 visible 不送模型，旧的不通过改成通过
    // -----------------------------------------------------------------------
    await test('启动补录：roles 里的也补录，预设不送模型，旧的未通过改判可见', async () => {
        const id = 'backfill';
        select(id, owl);
        const top = { name: '补录', tags: [T1], untagged: [], answers: {}, quirks: [quirks[0]], sayings: ['顶层自填'] };
        const roles = { owl: { tags: [T2], untagged: [], answers: {}, quirks: [quirks[1]],
            sayings: ['预设句', '自填句'] } };
        catalog(pack('owl', '猫头鹰', { ...owlPreset, sayings: ['预设句', '旧违规', '排队预设'] }),
            frogPack, wrenPack, ravenPack);
        writeProfile(id, { ...top, roles });
        sql.prepare(`INSERT INTO RoomText (user_id, field, value, status, report, updated_at_ms)
            VALUES (?, 'saying:旧违规', '旧违规', 'self_only', '辱骂', 1)`).run(id);
        sql.prepare(`INSERT INTO RoomText (user_id, field, value, status, report, updated_at_ms)
            VALUES (?, 'saying:排队预设', '排队预设', 'checking', NULL, 2)`).run(id);
        assert.equal(sayingRows(id).length, 2, '补录前只有两条旧记录');

        const calls = [];
        const originalConfig = ai.hasDeepseekConfiguration;
        const originalComplete = ai.completeDeepseekJson;
        ai.hasDeepseekConfiguration = () => true;
        ai.completeDeepseekJson = async ({ user }) => {
            calls.push(JSON.parse(user).text);
            return { flagged: false, confidence: 0 };
        };
        process.env.ROOM_TEXT_CHECK = 'true';
        try {
            await resumeTextChecks(sql, MIDDAY);
            const rows = new Map(sayingRows(id).map((entry) => [entry.value, entry]));
            assert.ok(rows.has('顶层自填') && rows.has('预设句') && rows.has('自填句'), '顶层和 roles 里的都补录');
            for (const [text, status] of [['顶层自填', 'visible'], ['预设句', 'visible'], ['自填句', 'visible'],
                ['旧违规', 'visible'], ['排队预设', 'visible']]) {
                assert.equal(rows.get(text).status, status, text);
            }
            assert.equal(rows.get('旧违规').report, null, '后来成为预设的旧未通过记录清掉原因');
            for (const text of ['顶层自填', '自填句']) assert.ok(calls.includes(text), `${text} 送模型`);
            for (const text of ['预设句', '旧违规', '排队预设']) {
                assert.equal(calls.includes(text), false, `${text} 是预设，不送模型`);
            }
        } finally {
            process.env.ROOM_TEXT_CHECK = 'false';
            ai.hasDeepseekConfiguration = originalConfig;
            ai.completeDeepseekJson = originalComplete;
            catalog(owlPack, frogPack, wrenPack, ravenPack);
        }
    });

    // -----------------------------------------------------------------------
    // 拼桌降级为单人吃饭 / 剧本前的单人段：能说口头禅、不重复当天说过的
    // -----------------------------------------------------------------------
    await test('拼桌取消后展开的单人段：能说口头禅，同一天不重复', async () => {
        const owner = 'solo-sayings';
        const partner = 'solo-partner';
        const place = addPlace('独食小馆', '面食');
        const sheet = { name: '独食', tags: [], untagged: [], answers: {}, quirks: [], sayings: ['开饭', '好吃'] };
        writeProfile(owner, sheet, { namedDay: daysBefore(DAY, 40), namedAt: at(daysBefore(DAY, 40), '09:00') });
        writeProfile(partner, { ...sheet, name: '桌伴', sayings: [] },
            { visibility: 'self', namedDay: daysBefore(DAY, 40) });
        syncTexts(sql, owner, sheet, MIDDAY);

        const textOf = (sounds) => sounds.filter((sound) => sound != null);
        let maxSayings = 0;
        for (let offset = 1; offset <= 29; offset += 1) {
            const day = daysBefore(DAY, offset);
            const meet = insertMeet({ day, x: owner, y: partner, script: 'table.empty-seat', place,
                start: 720, end: 780, seed: `solo-${offset}` });
            insertDay(owner, day, [sayingEvent('「开饭」', 600, 620), meetEvent(place, meet, 720, 780)]);
            const view = getDay(sql, { viewerId: owner, ownerId: owner, day, now: at(DAY, '23:59') });
            assert.ok(view.events.length >= 3, `${day} 拼桌取消后展开成点单和吃饭`);
            assert.equal(view.events.some(({ type }) => type === 'meet'), false, '剧情不返回');
            const sayings = view.events.filter(({ saying }) => saying).map(({ sound }) => sound);
            assert.ok(textOf(sayings).every((sound) => ['「开饭」', '「好吃」'].includes(sound)));
            assert.equal(new Set(sayings).size, sayings.length, `${day} 同一天不重复说同一句`);
            assert.equal(sayings.filter((sound) => sound === '「开饭」').length, 1, '之前说过的也算');
            maxSayings = Math.max(maxSayings, sayings.length);
        }
        assert.ok(maxSayings >= 2, '单人吃饭段能说出口头禅');

        // 剧本写的是饭后：剧本前补的单人段也要参与当天去重
        sql.prepare("UPDATE RoomProfile SET visibility = 'residents' WHERE user_id = ?").run(partner);
        const day = daysBefore(DAY, 11);
        const meet = insertMeet({ day, x: owner, y: partner, script: 'table.last-spoon', place,
            start: 700, end: 860, seed: 'meal-before' });
        insertDay(owner, day, [sayingEvent('「开饭」', 600, 620), meetEvent(place, meet, 700, 860)]);
        const view = getDay(sql, { viewerId: owner, ownerId: owner, day, now: at(DAY, '23:59') });
        assert.ok(view.events.filter(({ type }) => type === 'meet').length >= 2, '剧本照常展开');
        const beforeStory = view.events.find(({ type }) => type === 'outing');
        assert.ok(beforeStory, '剧本前先补单人点单和吃饭');
        assert.equal(beforeStory.start_min, 700);
        assert.ok(view.events.find(({ type }) => type === 'meet').start_min > 700);
        const sayings = view.events.filter(({ saying }) => saying).map(({ sound }) => sound);
        assert.equal(new Set(sayings).size, sayings.length, '补充段不重复当天说过的');
        assert.equal(sayings.filter((sound) => sound === '「开饭」').length, 1);
        assert.ok(textOf(sayings).every((sound) => ['「开饭」', '「好吃」'].includes(sound)));
    });

    // -----------------------------------------------------------------------
    // 管理员清空：非当前角色里只改过口头禅的预设项删除，之后跟着预设更新
    // -----------------------------------------------------------------------
    await test('清空：非当前预设角色的纯口头禅覆盖删除，之后跟着清单更新', async () => {
        const id = 'clear-other';
        const top = { name: '清空', tags: [T1], untagged: [], answers: {}, quirks: [quirks[0]], sayings: ['顶层句'] };
        const roles = {
            owl: { ...owlPreset, sayings: ['自定义句'] },
            wren: { tags: [T1], untagged: [], answers: {}, quirks: [quirks[0]], sayings: ['另一句'] }
        };
        writeProfile(id, { ...top, roles });
        syncTexts(sql, id, { ...top, roles }, MIDDAY);
        assert.equal(sayingRows(id).length, 3);

        clearTexts(sql, id, MIDDAY + 60_000);
        const cleared = stored(id);
        assert.deepEqual(cleared.sayings, []);
        assert.equal(Object.hasOwn(cleared.roles, 'owl'), false, '只改过口头禅的预设角色项删除');
        assert.ok(Object.hasOwn(cleared.roles, 'wren'), '没有预设的角色项保留');
        assert.equal(Object.hasOwn(cleared.roles.wren, 'sayings'), false);
        assert.equal(sayingRows(id).length, 0, 'RoomText 的口头禅记录全部删除');

        select(id, owl);
        assert.deepEqual((await getMe(sql, id, { now: MIDDAY })).profile.sheet.sayings, owlPreset.sayings,
            '有预设的角色回到预设');
        catalog(pack('owl', '猫头鹰', { ...owlPreset, sayings: ['新预设'] }), frogPack, wrenPack, ravenPack);
        try {
            assert.deepEqual((await getMe(sql, id, { now: MIDDAY })).profile.sheet.sayings, ['新预设'],
                '清空后继续跟着预设更新');
        } finally {
            catalog(owlPack, frogPack, wrenPack, ravenPack);
        }
    });

    // -----------------------------------------------------------------------
    // 预设清洗：和住民填的共用一套校验，无效 / 重复 / 超限忽略
    // -----------------------------------------------------------------------
    await test('预设清洗：多包合并、无效重复超限忽略、非数组当空，和住民共用校验', async () => {
        const issues = [];
        const raw = [' 甲 ', '甲', '乙', '一二三四五六七八九', '丙', '丁', '戊', '己', '庚'];
        assert.deepEqual(normalizeSayings(raw, (reason) => issues.push(reason)),
            ['甲', '乙', '丙', '丁', '戊', '己']);
        assert.deepEqual(issues, ['duplicate', 'invalid', 'limit']);
        assert.deepEqual(normalizeSheet({ sayings: raw }, corpus).sheet.sayings, normalizeSayings(raw, () => {}),
            '住民和预设共用 roomTraits 里的同一个校验');
        assert.deepEqual(normalizeSayings(undefined, (reason) => issues.push(reason)), []);
        assert.deepEqual(issues, ['duplicate', 'invalid', 'limit'], '缺省不记问题');
        assert.deepEqual(normalizeSayings('不是数组', (reason) => issues.push(reason)), []);
        assert.equal(issues.at(-1), 'expected_array');
        assert.deepEqual(normalizeSayings(['a「b」', 'a\nb', '   '], () => {}), []);

        catalog(
            pack('owl', '猫头鹰', { ...owlPreset, sayings: ['甲', ' 甲 ', '乙', '丙', '丁', '戊', '己', '庚'] }),
            frogPack,
            wrenPack,
            pack('raven', '乌鸦', { ...ravenPreset, sayings: '不是数组' })
        );
        try {
            const preset = rolePreset('owl', corpus);
            assert.deepEqual(preset.sayings, ['甲', '乙', '丙', '丁', '戊', '己']);
            const all = allPresetSayings();
            assert.deepEqual([...all].sort(), ['甲', '乙', '丙', '丁', '戊', '己'].sort(),
                '所有已登记角色的预设合并，非数组的包当作空');
            assert.equal(all.has('庚'), false, '第 7 句忽略');
        } finally {
            catalog(owlPack, frogPack, wrenPack, ravenPack);
        }
    });

    // -----------------------------------------------------------------------
    // 接口：GET /me 的 preset.sayings / texts.sayings；6 句可存，7 句 400，去重和空白
    // -----------------------------------------------------------------------
    await test('接口：preset 带 sayings，6 句能存、7 句 400、去重和空白', async () => {
        const id = 'api-user';
        select(id, owl);
        await nameRoom(sql, id, { name: '接口', role: owl, visibility: 'residents', meets: 1, city: null },
            { now: at(daysBefore(DAY, 5), '09:00') });
        const me = await api('/api/rooms/me', id);
        assert.equal(me.status, 200);
        assert.deepEqual(me.body.preset.sayings, owlPreset.sayings);
        assert.deepEqual(Object.keys(me.body.profile.sheet), ['name', 'tags', 'untagged', 'answers', 'quirks', 'sayings']);
        assert.deepEqual(me.body.texts.sayings, owlPreset.sayings.map((text) => ({ text, status: 'visible', reason: null })));

        select(id, frog);
        const frogMe = await api('/api/rooms/me', id);
        assert.deepEqual(frogMe.body.preset.sayings, [], '预设缺省 sayings 为空数组');
        select(id, owl);

        const sheet = me.body.profile.sheet;
        const put = (sayings) => api('/api/rooms/me', id, { method: 'PUT',
            body: { role: 'owl', sheet: { ...sheet, sayings }, visibility: 'residents', meets: 1, city: null } });
        const seven = await put(['一', '二', '三', '四', '五', '六', '七']);
        assert.equal(seven.status, 400);
        assert.equal(seven.body.code, 'room_invalid');
        assert.ok(seven.body.errors.some((error) => error.includes('口头禅最多 6 项')), JSON.stringify(seven.body));
        const dedup = await put(['一', ' 一 ', '二', '三', '四', '五', '六']);
        assert.equal(dedup.status, 200);
        assert.deepEqual(dedup.body.profile.sheet.sayings, ['一', '二', '三', '四', '五', '六'],
            '去首尾空白后去重，6 句能保存');
    });

    // -----------------------------------------------------------------------
    // 取所有预设口头禅：一次请求只读一次清单、只加载一次语料
    // -----------------------------------------------------------------------
    await test('取预设口头禅：一次请求只读一次清单、只加载一次语料', async () => {
        const id = 'preset-fresh';
        const owner = id;
        const original = fs.readFileSync;
        const counts = { catalog: 0, corpus: 0 };
        const corpusDir = `${path.sep}rooms${path.sep}corpus${path.sep}`;
        fs.readFileSync = function (file, ...rest) {
            const name = String(file);
            if (name.endsWith(`${path.sep}catalog.json`)) counts.catalog += 1;
            if (name.includes(corpusDir)) counts.corpus += 1;
            return original.call(this, file, ...rest);
        };
        try {
            counts.catalog = 0;
            counts.corpus = 0;
            loadCorpus();
            const perLoad = counts.corpus;
            assert.ok(perLoad > 0);

            const pastDay = daysBefore(DAY, 2);
            insertDay(owner, pastDay, [sayingEvent('「早安」', 600, 620)]);

            counts.catalog = 0;
            counts.corpus = 0;
            await getMe(sql, owner, { now: MIDDAY });
            assert.equal(counts.catalog, 1, 'GET /me 只读一次清单');
            assert.equal(counts.corpus, perLoad, 'GET /me 只加载一次语料');

            counts.catalog = 0;
            counts.corpus = 0;
            getDay(sql, { viewerId: 'viewer', ownerId: owner, day: pastDay, now: at(DAY, '23:59') });
            assert.equal(counts.catalog, 1, '访客读时间线只读一次清单');
            assert.equal(counts.corpus, perLoad, '访客读时间线只加载一次语料');
        } finally {
            fs.readFileSync = original;
        }
    });

    const failed = results.filter((result) => !result.ok);
    console.log(`Room sayings extra: ${results.length - failed.length}/${results.length} cases passed.`);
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
