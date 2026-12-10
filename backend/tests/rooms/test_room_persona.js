const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const express = require('express');
const jwt = require('jsonwebtoken');

const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'room-persona-'));
Object.assign(process.env, {
    DB_FILE: path.join(temp, 'test.sqlite'), RESOURCE_PACK_DIR: temp,
    LOG_TO_FILE: 'false', LOG_TO_CONSOLE: 'false', ROOMS_AUDIENCE: 'all',
    ROOM_TEXT_CHECK: 'false', ROOM_SCHEDULER: 'true', NAME_MODERATION_ENABLED: 'true'
});
require.cache[require.resolve('../../infrastructure/redis')] = { exports: { isReady: () => false } };
const { db, init } = require('../../infrastructure/database');
const ai = require('../../infrastructure/aiClients');
const logger = require('../../infrastructure/logger');
const { daysBefore } = require('../../infrastructure/beijingClock');
const { setActiveCompanion } = require('../../modules/skins/services/companionState');
const { listPacks } = require('../../modules/skins/services/resourcePacks');
const { loadCorpus } = require('../../modules/rooms/services/roomCorpus');
const { getMe, nameRoom, saveProfile, clearTexts } = require('../../modules/rooms/services/roomProfile');
const { getDay, readDay } = require('../../modules/rooms/services/roomDay');
const { pairRooms } = require('../../modules/rooms/services/roomPairing');
const { hashSheet, rolePreset } = require('../../modules/rooms/services/roomPersona');

const scriptPicks = [];
const scripts = require('../../modules/rooms/services/roomScripts');
const pickScript = scripts.pickScript;
scripts.pickScript = (input) => {
    scriptPicks.push([input.a, input.b]);
    return pickScript(input);
};
const { runSchedule } = require('../../modules/rooms/services/roomScheduler');

const sql = db._raw;
const corpus = loadCorpus();
const at = (day, time) => Date.parse(`${day}T${time}:00+08:00`);
const day = '2026-11-20';
const midday = at(day, '13:00');
const builtin = 'stick-figure';
const role = 'owl';
const bare = 'constructor';
const quirks = corpus.quirks.map(({ id }) => id);
const [q1, q2] = corpus.situations.filter(({ quiz }) => quiz != null);
const options1 = q1.variants.filter(({ rare }) => !rare).map(({ id }) => id);
const preset = { tags: ['夜猫子', '爱看书'], answers: { [q1.id]: options1[0],
    [q2.id]: q2.variants.find(({ rare }) => !rare).id }, quirks: quirks.slice(0, 2), sayings: [] };
const row = (id) => sql.prepare('SELECT * FROM RoomProfile WHERE user_id = ?').get(id);
const stored = (id) => JSON.parse(row(id).sheet);
const me = (id, now = midday) => getMe(sql, id, { now });
const read = (id, now = midday, viewerId = id) => getDay(sql, { viewerId, ownerId: id, day, now });
const select = (id, active) => setActiveCompanion(id, active, sql);
const save = (id, sheet, active, now = midday) => saveProfile(sql, id, { role: active, sheet }, { now });
const pack = (id, name, preset) => ({ id, name, preset, version: '1', entry: `${id}.model3.json` });
const owlPack = pack(role, '猫头鹰', preset);
const barePack = pack(bare, '纸风车');
let server;

function catalog(...companions) {
    fs.writeFileSync(path.join(temp, 'catalog.json'), JSON.stringify({ companions }));
}

function addUser(id) {
    sql.prepare('INSERT INTO User (id, username, password) VALUES (?, ?, ?)').run(id, id, 'unused');
    for (const companion of [role, bare]) {
        sql.prepare('INSERT INTO UserCompanion (user_id, companion_id, unlocked_time) VALUES (?, ?, CURRENT_TIMESTAMP)')
            .run(id, companion);
    }
}

async function main() {
    init();
    catalog(owlPack, barePack);
    for (const id of ['existing', 'viewer', 'new', 'race']) addUser(id);
    ai.hasDeepseekConfiguration = () => false;
    const before = await nameRoom(sql, 'existing', { name: owlPack.name }, { now: at('2026-11-18', '08:00') });
    await nameRoom(sql, 'viewer', { name: '芝麻' }, { now: at('2026-11-18', '08:00') });
    const beforeSheet = before.profile.sheet;
    const initial = await me('existing');
    assert.deepEqual([initial.role, initial.preset, initial.profile.sheet], [builtin, null, beforeSheet]);
    const beforeDay = read('existing');
    const beforeSnapshot = readDay(sql, 'existing', day);
    assert.equal(beforeSnapshot.sheet_hash, row('existing').sheet_hash);
    read('existing', midday + 1000);
    assert.deepEqual(readDay(sql, 'existing', day), beforeSnapshot);

    const beforeSwitch = row('existing');
    select('existing', role);
    assert.deepEqual(row('existing'), beforeSwitch);
    const switched = await me('existing');
    assert.equal(switched.role, role);
    assert.deepEqual(switched.preset, { name: owlPack.name, ...preset });
    assert.deepEqual(switched.profile.sheet, { ...beforeSheet, ...preset });
    const visitor = read('existing', midday, 'viewer');
    assert.deepEqual(visitor.owner.tags, preset.tags);
    assert.deepEqual(visitor.owner.quirks.map(({ id }) => id), preset.quirks);
    assert.deepEqual(visitor.events, beforeDay.events);
    const switchedSnapshot = readDay(sql, 'existing', day);
    assert.equal(switchedSnapshot.sheet_hash, hashSheet(switched.profile.sheet));
    assert.notEqual(switchedSnapshot.events, beforeSnapshot.events, '尚未开始的日程按当前角色重排');
    select('existing', builtin);
    assert.deepEqual((await me('existing')).profile.sheet, beforeSheet);

    select('existing', role);
    const changed = { ...switched.profile.sheet, tags: ['早起'], quirks: quirks.slice(0, 6) };
    assert.deepEqual(save('existing', changed, role, midday + 60_000).profile.sheet, changed,
        '已存名字等于当前角色默认名时仍可改性格');
    assert.equal(row('existing').sheet_hash, beforeSwitch.sheet_hash);
    assert.equal(readDay(sql, 'existing', day).sheet_hash, hashSheet(changed), '保存立即重排已有快照');
    assert.throws(() => save('existing', { ...changed, quirks: quirks.slice(0, 7) }, role), { code: 'room_invalid' });
    select('existing', builtin);
    const changedTop = { ...beforeSheet, tags: ['宅'], sayings: ['开饭'] };
    save('existing', changedTop, builtin);
    select('existing', role);
    assert.deepEqual((await me('existing')).profile.sheet, changed);

    save('existing', { ...(await me('existing')).profile.sheet, name: '月饼' });
    assert.throws(() => save('existing', { ...changed, name: owlPack.name }, role), { code: 'room_invalid' });
    const reordered = { ...changed, ...preset, name: '月饼',
        tags: [...preset.tags].reverse(), quirks: [...preset.quirks].reverse(),
        answers: Object.fromEntries(Object.entries(preset.answers).reverse()) };
    save('existing', reordered, role);
    assert.equal(Object.hasOwn(stored('existing').roles, role), false);
    save('existing', { ...(await me('existing')).profile.sheet, name: '小饼' }, role);
    assert.equal(Object.hasOwn(stored('existing').roles, role), false);

    const emptyPreset = { tags: ['爱睡觉'], answers: {}, quirks: [], sayings: [] };
    catalog(pack(role, owlPack.name, emptyPreset), barePack);
    const empty = (await me('existing')).profile.sheet;
    assert.deepEqual(empty, { ...changedTop, ...emptyPreset, name: '小饼' }, '预设热更新');
    assert.deepEqual(save('existing', empty, role).profile.sheet.quirks, [], '等于预设时保留空小习惯');
    const override = save('existing', { ...empty, tags: ['果断'] }, role).profile.sheet;
    assert.equal(override.quirks.length, 2);
    catalog(barePack);
    assert.equal((await me('existing')).role, builtin);
    assert.deepEqual((await me('existing')).profile.sheet.tags, changedTop.tags);
    catalog(owlPack, barePack);
    assert.deepEqual((await me('existing')).profile.sheet, override);

    const { sayings: _sayings, ...traitsBefore } = stored('existing').roles[role];
    const expectedClearedRoles = { [role]: traitsBefore };
    const inferenceBefore = stored('existing').inferred;
    clearTexts(sql, 'existing', midday + 120_000);
    const cleared = stored('existing');
    const { roles, inferred, ...clearedTop } = cleared;
    assert.deepEqual(roles, expectedClearedRoles);
    assert.deepEqual(inferred, inferenceBefore);
    assert.equal(row('existing').sheet_hash, hashSheet(clearedTop));
    const clearSnapshot = readDay(sql, 'existing', day);
    assert.equal(clearSnapshot.sheet_hash, hashSheet({ ...override, sayings: [] }));
    read('existing', midday + 180_000);
    read('existing', midday + 240_000);
    assert.deepEqual(readDay(sql, 'existing', day), clearSnapshot);
    const tomorrow = daysBefore(day, -1);
    await me('existing', at(tomorrow, '03:00'));
    assert.equal(stored('existing').inferred.day, tomorrow);
    assert.deepEqual(stored('existing').roles, expectedClearedRoles);

    select('existing', bare);
    const fallback = (await me('existing')).profile.sheet;
    assert.deepEqual(fallback, clearedTop, '原型上的属性不能当作覆盖');
    const bareSheet = { ...fallback, tags: ['随缘'] };
    save('existing', bareSheet, bare);
    assert.deepEqual(stored('existing').roles[bare].tags, bareSheet.tags);
    select('existing', builtin);
    assert.deepEqual((await me('existing')).profile.sheet, clearedTop);
    select('existing', bare);
    assert.deepEqual((await me('existing')).profile.sheet, bareSheet);

    select('new', role);
    const suggested = await me('new');
    assert.equal(suggested.named, false);
    assert.deepEqual(suggested.profile.sheet, { name: '', ...preset, untagged: [], sayings: [] });
    const named = await nameRoom(sql, 'new', { name: '山雀', role, answers: { [q1.id]: options1[1] } }, { now: midday });
    assert.deepEqual(named.profile.sheet.answers, { ...preset.answers, [q1.id]: options1[1] });
    select('new', builtin);
    const namedTop = (await me('new')).profile.sheet;
    assert.deepEqual(namedTop.answers, {});
    assert.equal(namedTop.quirks.length, 2);
    assert.deepEqual(namedTop.tags, suggested.suggestions.tags.map(({ tag }) => tag));

    const scheduleDay = Array.from({ length: 15 }, (_, i) => daysBefore(day, -i - 1))
        .find((date) => pairRooms({ day: date, rooms: ['existing', 'viewer'].map((userId) => ({ userId })) }).length);
    sql.prepare('UPDATE RoomProfile SET last_opened_at_ms = ? WHERE user_id IN (?, ?)').run(at(scheduleDay, '03:00'), 'existing', 'viewer');
    assert.ok(await runSchedule(sql, { day: scheduleDay, now: at(scheduleDay, '04:31') }));
    assert.ok(scriptPicks.some((tags) => tags.some((side) => side.includes('随缘'))));
    assert.equal(readDay(sql, 'existing', scheduleDay).sheet_hash, hashSheet(bareSheet));

    const warnings = [];
    logger.warn = (_message, { event, issues }) => { if (event === 'room.preset.invalid') warnings.push(issues); };
    const rare = corpus.situations.filter(({ quiz }) => quiz != null)[2];
    const rareId = 'test-rare-option';
    const presetCorpus = { ...corpus, situations: corpus.situations.map((entry) => entry === rare
        ? { ...entry, variants: [...entry.variants, { id: rareId, rare: true }] } : entry) };
    const ordinaryTags = corpus.tags.groups.flatMap((group) => group.tags).filter((tag) =>
        !corpus.tags.exclusive.some((pair) => pair.includes(tag)));
    const sayings = ['一', '二', '三', '四', '五', '六'];
    const malformed = { tags: ['不存在', '早起', '夜猫子', '早起', ...ordinaryTags],
        sayings: [' 「不对」 ', '有\n换行', 1, '一二三四五六七八九', ' 一 ', '一', ...sayings.slice(1), '七'],
        quirks: ['不存在', quirks[0], ...quirks], answers: { ...preset.answers, unknown: 'nope', [rare.id]: rareId } };
    catalog(pack(role, owlPack.name, malformed), barePack);
    assert.deepEqual(listPacks('companion')[0].preset, malformed);
    const sanitized = rolePreset(role, presetCorpus);
    assert.deepEqual(sanitized.tags, ['早起', ...ordinaryTags.slice(0, 9)]);
    assert.deepEqual(sanitized.quirks, quirks.slice(0, 6));
    assert.deepEqual(sanitized.answers, preset.answers);
    assert.deepEqual(sanitized.sayings, sayings);
    assert.deepEqual(rolePreset(role, presetCorpus), sanitized);
    assert.equal(warnings.length, 1);
    assert.deepEqual(warnings[0].filter(([key]) => key === 'sayings').map(([, reason]) => reason),
        ['invalid', 'invalid', 'invalid', 'invalid', 'duplicate', 'limit']);
    catalog(pack(role, owlPack.name, { ...preset, sayings: '不是数组' }), barePack);
    assert.deepEqual(rolePreset(role, corpus).sayings, []);
    for (const bad of [null, [], 'wrong']) {
        catalog(pack(role, owlPack.name, bad), barePack);
        assert.equal(rolePreset(role, corpus), null);
        assert.equal(Object.hasOwn(listPacks('companion')[0], 'preset'), false);
    }
    catalog(owlPack, barePack);

    const app = express();
    app.use('/api/rooms', require('../../modules/rooms/routes/rooms'));
    server = await new Promise((resolve) => { const s = app.listen(0, '127.0.0.1', () => resolve(s)); });
    const url = `http://127.0.0.1:${server.address().port}/api/rooms/me`;
    async function write(method, id, body) {
        const response = await fetch(method === 'POST' ? `${url}/name` : url, {
            method, headers: { Authorization: `Bearer ${jwt.sign({ id }, process.env.JWT_SECRET || 'yuyuko_secret_key')}`,
                'Content-Type': 'application/json' }, body: JSON.stringify(body)
        });
        return { status: response.status, ...await response.json() };
    }
    const conflict = { status: 409, error: '角色已经切换，请重新打开编辑页', code: 'room_role_changed' };
    let calls = 0;
    ai.hasDeepseekConfiguration = () => true;
    ai.completeDeepseekJson = async () => {
        calls += 1;
        select(calls === 1 ? 'race' : 'existing', builtin);
        return { flagged: false, confidence: 1 };
    };
    const unchanged = row('existing');
    const rename = { ...bareSheet, name: '毛豆' };
    assert.deepEqual(await write('POST', 'race', { name: '星尘', role }), conflict);
    assert.deepEqual(await write('PUT', 'existing', { sheet: rename, role }), conflict);
    assert.equal((await write('POST', 'race', { name: '星尘', role: null })).code, 'room_invalid');
    assert.equal((await write('PUT', 'existing', { sheet: rename, role: 0 })).code, 'room_invalid');
    assert.equal(calls, 0);
    select('race', role);
    assert.deepEqual(await write('POST', 'race', { name: '星尘', role }), conflict);
    assert.deepEqual(await write('PUT', 'existing', { sheet: rename, role: bare }), conflict);
    assert.equal(calls, 2);
    assert.equal(row('race'), undefined);
    assert.deepEqual(row('existing'), unchanged);
    console.log('Room persona tests passed.');
}

main().catch((error) => {
    console.error(error);
    process.exitCode = 1;
}).finally(() => {
    server?.close();
    db._raw.close();
    fs.rmSync(temp, { recursive: true, force: true });
});
