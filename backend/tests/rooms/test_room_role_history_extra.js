// RM-34 补充：同毫秒多条切换的取舍、接口层切换与并发/重复提交、当前角色不在返回事件里、
// 其他不可披露情形下不泄露对方角色、people/friends/neighbors/moments 仍用当前角色、
// 60 天清理只清自己且选同一角色不触发写入。
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const express = require('express');
const jwt = require('jsonwebtoken');

const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'room-role-extra-'));
Object.assign(process.env, {
    DB_FILE: path.join(temp, 'rooms.sqlite'), RESOURCE_PACK_DIR: path.join(temp, 'packs'),
    LOG_TO_FILE: 'false', LOG_TO_CONSOLE: 'false', ROOMS_AUDIENCE: 'all', ROOM_TEXT_CHECK: 'false'
});
require.cache[require.resolve('../../infrastructure/redis')] = { exports: { isReady: () => false } };

const { db, init } = require('../../infrastructure/database');
const { beijingClock, daysBefore, DAY_MS } = require('../../infrastructure/beijingClock');
const { getDay, getMoments } = require('../../modules/rooms/services/roomDay');
const { getNeighbors } = require('../../modules/rooms/services/roomNeighbors');
const { loadCorpus } = require('../../modules/rooms/services/roomCorpus');
const { duration, mealBeat } = require('../../modules/rooms/services/roomScripts');
const { setActiveCompanion } = require('../../modules/skins/services/companionState');

const sql = db._raw;
const corpus = loadCorpus();
const day = '2026-12-10';
const at = (time) => Date.parse(`${day}T${time}:00+08:00`);
const builtin = 'stick-figure';
const SECRET = process.env.JWT_SECRET || 'yuyuko_secret_key';
const fox = { id: 'fox', name: '小狐狸', version: '1', entry: 'fox.model3.json', avatar: 'fox.png' };
const owl = { id: 'owl', name: '猫头鹰', version: '2', entry: 'owl.model3.json', avatar: 'portrait.png' };
const bear = { id: 'constructor', name: '小熊', version: '3', entry: 'bear.model3.json' };
const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==', 'base64');
let server;

function writePack(pack) {
    const folder = path.join(process.env.RESOURCE_PACK_DIR, 'companion', pack.id, pack.version);
    fs.mkdirSync(folder, { recursive: true });
    fs.writeFileSync(path.join(folder, pack.entry), '{"Version":3}');
    if (pack.avatar) fs.writeFileSync(path.join(folder, pack.avatar), png);
}

function catalog(...companions) {
    fs.writeFileSync(path.join(process.env.RESOURCE_PACK_DIR, 'catalog.json'), JSON.stringify({ companions }));
}

function checkAvatar(url, pack) {
    const { id, version, file } = jwt.decode(url.split('/').at(-1));
    assert.deepEqual({ id, version, file }, { id: pack.id, version: pack.version, file: pack.avatar });
}

function addUser(id) {
    sql.prepare("INSERT INTO User (id, username, password) VALUES (?, ?, 'unused')").run(id, id);
}

function resident(id, { initial = builtin, tags = [], namedDay = daysBefore(day, 100), unlock = [fox, owl, bear] } = {}) {
    if (!sql.prepare('SELECT 1 FROM User WHERE id = ?').get(id)) addUser(id);
    const sheet = { name: '豆丁', tags, untagged: [], answers: {}, quirks: [], sayings: [] };
    sql.prepare(`INSERT INTO RoomProfile (user_id, enabled, named_day, named_at_ms, sheet, updated_at_ms)
        VALUES (?, 1, ?, 0, ?, 0)`).run(id, namedDay, JSON.stringify(sheet));
    for (const pack of unlock) {
        sql.prepare(`INSERT INTO UserCompanion (user_id, companion_id, unlocked_time)
            VALUES (?, ?, CURRENT_TIMESTAMP)`).run(id, pack.id);
    }
    if (initial !== builtin) sql.prepare('INSERT INTO CompanionSelection VALUES (?, ?)').run(id, initial);
}

function snapshot(id, date, entries) {
    const events = entries.map((start) => typeof start === 'number'
        ? { type: 'home', start_min: start, end_min: start + 1, action: '{a}看书', sid: 'home.read' }
        : start);
    sql.prepare(`INSERT INTO RoomDay (user_id, day, sheet_hash, corpus_version, events, used, wake_min, sleep_min, generated_at_ms)
        VALUES (?, ?, '', ?, ?, '[]', 480, 1600, 0)`).run(id, date, corpus.version, JSON.stringify(events));
}

function read(ownerId, date = day, now = at('15:00'), viewerId = ownerId) {
    const result = getDay(sql, { ownerId, viewerId, day: date, now });
    for (const event of result.events) assert.equal(event.roles.length, event.who.length);
    assert.deepEqual(Object.keys(result.role_avatars).sort(), [...new Set(result.events.flatMap((e) => e.roles))].sort());
    return result;
}

const roles = (result) => result.events.map((event) => event.roles[0]);
const switches = (id) => sql.prepare('SELECT * FROM CompanionSwitch WHERE user_id = ? ORDER BY id').all(id);

function sameMillisecond() {
    resident('tie');
    snapshot('tie', day, [599, 600, 601, 602]);
    const T = at('10:00');
    // 同一毫秒连续换三次：builtin → fox → owl → constructor。
    setActiveCompanion('tie', 'fox', sql, T);
    setActiveCompanion('tie', 'owl', sql, T);
    setActiveCompanion('tie', 'constructor', sql, T);
    const rows = switches('tie');
    assert.equal(rows.length, 3);
    assert.ok(rows.every((row) => row.switched_at_ms === T));
    const result = read('tie');
    // 不早于 T 的事件取最早那条的 from；严格早于 T 的事件取最晚那条的 to（同毫秒取 id 最大）。
    assert.deepEqual(roles(result), [builtin, builtin, 'constructor', 'constructor']);
    assert.equal(result.people[0].role, 'constructor');
    assert.equal(result.role_avatars.constructor, null, '无大头照角色头像为 null');
}

async function httpSelection() {
    const app = express();
    app.use(express.json());
    app.use('/api/skins', require('../../modules/skins/routes/skins'));
    app.use('/api/rooms', require('../../modules/rooms/routes/rooms'));
    server = await new Promise((resolve) => { const s = app.listen(0, '127.0.0.1', () => resolve(s)); });
    const base = `http://127.0.0.1:${server.address().port}`;
    const token = (id) => jwt.sign({ id }, SECRET);
    async function api(url, { method = 'GET', as, body } = {}) {
        const res = await fetch(base + url, {
            method,
            headers: {
                ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
                ...(as ? { Authorization: `Bearer ${token(as)}` } : {})
            },
            ...(body !== undefined ? { body: JSON.stringify(body) } : {})
        });
        const text = await res.text();
        let parsed = null;
        try { parsed = JSON.parse(text); } catch { parsed = text; }
        return { status: res.status, body: parsed };
    }
    const select = (id, companion_id) => api('/api/skins/companions/active', { method: 'PUT', as: id, body: { companion_id } });

    resident('http-a');
    assert.equal((await api('/api/skins/companions/active', { method: 'PUT', body: { companion_id: 'fox' } })).status, 401);
    assert.equal(switches('http-a').length, 0);

    resident('http-locked', { unlock: [] });
    assert.equal((await select('http-locked', 'fox')).status, 403);
    assert.equal(switches('http-locked').length, 0);
    assert.equal(sql.prepare('SELECT COUNT(*) AS n FROM CompanionSelection WHERE user_id = ?').get('http-locked').n, 0);

    const before = Date.now();
    const first = await select('http-a', 'fox');
    const after = Date.now();
    assert.equal(first.status, 200);
    assert.equal(first.body.active, 'fox');
    const rows = switches('http-a');
    assert.equal(rows.length, 1);
    assert.deepEqual({ user_id: rows[0].user_id, from_companion_id: rows[0].from_companion_id, to_companion_id: rows[0].to_companion_id },
        { user_id: 'http-a', from_companion_id: builtin, to_companion_id: 'fox' });
    assert.ok(rows[0].switched_at_ms >= before && rows[0].switched_at_ms <= after);

    assert.equal((await select('http-a', 'fox')).status, 200);
    assert.equal(switches('http-a').length, 1, '重复选同一角色不写记录');
    assert.equal((await select('http-a', 'owl')).status, 200);
    assert.equal((await select('http-a', builtin)).status, 200);
    assert.deepEqual(switches('http-a').map((row) => [row.from_companion_id, row.to_companion_id]),
        [[builtin, 'fox'], ['fox', 'owl'], ['owl', builtin]]);

    // 并发重复提交同一个角色：只写一条。
    resident('http-repeat');
    const repeat = await Promise.all([select('http-repeat', 'fox'), select('http-repeat', 'fox')]);
    assert.ok(repeat.every((res) => res.status === 200));
    assert.equal(switches('http-repeat').length, 1);

    // 并发提交不同角色：串行落库，切换链首尾相接，最终选择等于最后一条的 to。
    resident('http-race');
    const race = await Promise.all([select('http-race', 'fox'), select('http-race', 'owl')]);
    assert.ok(race.every((res) => res.status === 200));
    const raceRows = switches('http-race');
    assert.equal(raceRows.length, 2);
    assert.equal(raceRows[0].from_companion_id, builtin);
    assert.equal(raceRows[1].from_companion_id, raceRows[0].to_companion_id);
    assert.notEqual(raceRows[0].to_companion_id, raceRows[1].to_companion_id);
    const selection = sql.prepare('SELECT companion_id FROM CompanionSelection WHERE user_id = ?').get('http-race').companion_id;
    assert.equal(selection, raceRows[1].to_companion_id);

    // 接口读取当天：事件按那一刻的角色，当前角色不在返回事件里时 role_avatars 不含它。
    const today = beijingClock(new Date()).day;
    resident('http-day', { initial: 'fox', namedDay: daysBefore(today, 20) });
    addUser('http-viewer');
    snapshot('http-day', today, [0]);
    const switched = await select('http-day', 'owl');
    assert.equal(switched.status, 200);
    const res = await api(`/api/rooms/http-day/day?date=${today}`, { as: 'http-viewer' });
    assert.equal(res.status, 200);
    const firstEvent = res.body.events.find((event) => event.start_min === 0);
    assert.ok(firstEvent, '凌晨那条已开始的事件还在');
    assert.deepEqual(firstEvent.roles, ['fox']);
    assert.deepEqual(Object.keys(res.body.role_avatars), ['fox']);
    assert.equal(res.body.owner.role, 'owl');
    assert.equal(res.body.people.find((person) => person.user_id === 'http-day').role, 'owl');

    server.close();
    server = null;
}

function visibilityOfRoleAvatars() {
    // 当前角色在换完之后还没有已开始的事件：role_avatars 不能多出当前角色。
    resident('late', { initial: 'fox' });
    snapshot('late', day, [500, 700]);
    setActiveCompanion('late', 'owl', sql, at('12:00'));
    const late = read('late');
    assert.deepEqual(roles(late), ['fox', 'fox']);
    assert.deepEqual(Object.keys(late.role_avatars), ['fox']);
    checkAvatar(late.role_avatars.fox, fox);
    assert.equal(late.owner.role, 'owl');
    checkAvatar(late.owner.avatar, owl);
    assert.equal(late.people[0].role, 'owl');
    checkAvatar(late.people[0].avatar, owl);

    // 今天一条都还没开始（非暂停）：events: []，role_avatars: {}。
    resident('early', { initial: 'fox' });
    snapshot('early', day, [900]);
    setActiveCompanion('early', 'owl', sql, at('06:00'));
    const early = read('early', day, at('08:00'));
    assert.deepEqual(early.events, []);
    assert.deepEqual(early.role_avatars, {});
    assert.equal(early.paused, false);
    assert.equal(early.owner.role, 'owl');
}

function disclosure() {
    const a = 'hide-a', b = 'hide-b';
    resident(a, { initial: 'fox' });
    resident(b, { initial: 'owl' });
    const place = sql.prepare(`INSERT INTO Place (name, latitude, longitude, category, moderation_status)
        VALUES ('小馆', 30, 120, '家常菜', 'visible') RETURNING id`).get().id;
    const script = corpus.scripts.find((s) => s.kind === 'table' && mealBeat(s) === 'before');
    const bond = corpus.scripts.find((s) => s.kind === 'bond');
    const start = 720;
    const end = start + duration({ script_id: script.id, bond_script_id: bond.id, seed: 'hide' }, corpus) + 30;
    const { id } = sql.prepare(`INSERT INTO RoomMeet (day, kind, x_user, y_user, script_id, bond_script_id,
        place_id, start_min, end_min, seed, created_at_ms) VALUES (?, 'table', ?, ?, ?, ?, ?, ?, ?, ?, 0) RETURNING id`)
        .get(day, a, b, script.id, bond.id, place, start, end, 'hide');
    for (const user of [a, b]) {
        snapshot(user, day, [500, { type: 'meet', start_min: start, end_min: end, meet_id: id, place_id: place }, 1430]);
    }
    setActiveCompanion(b, builtin, sql, at('23:30'));
    const now = at('23:59');
    const baseline = read(a, day, now);
    assert.ok(baseline.events.some((event) => event.type === 'meet'));
    assert.ok(baseline.events.some((event) => event.roles.includes('owl')), '可披露时拼桌里有对方那时的角色');
    assert.deepEqual(Object.keys(baseline.role_avatars).sort(), ['fox', 'owl']);

    const hidden = [
        ['对方屏蔽', () => sql.prepare('INSERT INTO UserBlock (user_id, blocked_id) VALUES (?, ?)').run(b, a),
            () => sql.prepare('DELETE FROM UserBlock WHERE user_id = ? AND blocked_id = ?').run(b, a)],
        ['仅自己可见', () => sql.prepare("UPDATE RoomProfile SET visibility = 'self' WHERE user_id = ?").run(b),
            () => sql.prepare("UPDATE RoomProfile SET visibility = 'residents' WHERE user_id = ?").run(b)],
        ['对方暂停', () => sql.prepare("UPDATE User SET map_settings = ? WHERE id = ?").run(JSON.stringify({ companion_enabled: false }), b),
            () => sql.prepare('UPDATE User SET map_settings = NULL WHERE id = ?').run(b)],
        ['对方封禁', () => sql.prepare("UPDATE User SET is_banned = 1, ban_expires = '2999-01-01T00:00:00.000Z' WHERE id = ?").run(b),
            () => sql.prepare('UPDATE User SET is_banned = 0, ban_expires = NULL WHERE id = ?').run(b)]
    ];
    for (const [label, apply, undo] of hidden) {
        apply();
        assert.throws(() => getDay(sql, { ownerId: b, viewerId: a, day, now }), { code: 'room_not_found' }, label);
        const result = read(a, day, now);
        assert.equal(Object.hasOwn(result.role_avatars, 'owl'), false, `${label}：role_avatars 不能出现对方角色`);
        assert.deepEqual(Object.keys(result.role_avatars), ['fox'], label);
        assert.ok(result.events.every((event) => !event.roles.includes('owl')), label);
        assert.ok(result.events.every((event) => event.who.every((id) => id === a)), label);
        undo();
    }

    // 注销后同样不残留对方角色。
    sql.prepare('DELETE FROM User WHERE id = ?').run(b);
    const deleted = read(a, day, now);
    assert.equal(Object.hasOwn(deleted.role_avatars, 'owl'), false);
    assert.deepEqual(Object.keys(deleted.role_avatars), ['fox']);
}

async function currentRoleViews() {
    // owner.friends 始终是当前角色。
    resident('owner-f', { initial: 'fox' });
    resident('friend-f', { initial: 'fox' });
    snapshot('owner-f', day, [500, 800]);
    setActiveCompanion('friend-f', 'owl', sql, at('10:00'));
    sql.prepare('INSERT INTO RoomBond (user_low, user_high, score, updated_at_ms) VALUES (?, ?, 5, 0)')
        .run(...['owner-f', 'friend-f'].sort());
    const dayResult = read('owner-f');
    assert.deepEqual(dayResult.owner.friends.map((friend) => friend.user_id), ['friend-f']);
    assert.deepEqual(Object.keys(dayResult.owner.friends[0]).sort(), ['avatar', 'level', 'name', 'user_id'], 'owner.friends 字段不变');
    checkAvatar(dayResult.owner.friends[0].avatar, owl);
    assert.deepEqual(roles(dayResult), ['fox', 'fox'], '自己的行仍按自己的历史');

    // 口味像你的小伙伴（neighbors）也是当前角色。
    resident('viewer-n');
    resident('neighbor-f', { initial: 'fox' });
    setActiveCompanion('neighbor-f', 'owl', sql, at('10:00'));
    const vector = Buffer.alloc(1024 * 4);
    vector.writeFloatLE(1, 0);
    for (const id of ['viewer-n', 'neighbor-f']) {
        sql.prepare(`INSERT INTO UserPreference (user_id, vector, model, dimensions, algorithm_version, status,
            source_place_count, vector_place_count, total_weight, updated_at, dirty, input_revision, computed_input_revision)
            VALUES (?, ?, ?, 1024, 2, 'ready', 1, 1, 1, ?, 0, 1, 1)`)
            .run(id, vector, process.env.EMBEDDING_MODEL || 'Qwen/Qwen3-Embedding-4B', Date.now());
        sql.prepare(`INSERT OR IGNORE INTO MapConsent (user_id, feedback, research, discovery, tags, version, updated_at)
            VALUES (?, 1, 1, 1, '[]', 0, ?)`).run(id, new Date().toISOString());
        sql.prepare('UPDATE MapConsent SET discovery = 1 WHERE user_id = ?').run(id);
    }
    const neighbors = await getNeighbors(sql, 'viewer-n');
    const neighbor = neighbors.neighbors.find((person) => person.user_id === 'neighbor-f');
    assert.ok(neighbor, '同好列表包含当前角色好友');
    assert.deepEqual(Object.keys(neighbor).sort(), ['avatar', 'name', 'owner_name', 'user_id'], 'neighbors 字段不变');
    checkAvatar(neighbor.avatar, owl);

    // 名场面接口保持不变：没有 role_avatars，事件也不带 roles，仍按当前角色取数据。
    resident('moment-f', { initial: 'fox' });
    setActiveCompanion('moment-f', 'owl', sql, at('10:00'));
    const template = { type: 'home', start_min: 100, end_min: 110, sid: 'home.read', vid: null, quirk: null, icon: 'book',
        action: '翻书', sound: null, detail: null, saying: false, star: 'rare', outing: null, place_id: null, meet_id: null };
    sql.prepare(`INSERT INTO RoomMoment (user_id, day, t, kind, event, created_at_ms)
        VALUES (?, ?, 100, 'rare', ?, 0)`).run('moment-f', day, JSON.stringify(template));
    const moments = getMoments(sql, { viewerId: 'moment-f', ownerId: 'moment-f', now: at('15:00') });
    assert.deepEqual(Object.keys(moments).sort(), ['moments', 'next_before']);
    assert.equal(moments.moments.length, 1);
    assert.equal(Object.hasOwn(moments, 'role_avatars'), false);
    assert.equal(Object.hasOwn(moments.moments[0].event, 'roles'), false);
}

function retentionIsolation() {
    resident('ret-a');
    resident('ret-b');
    resident('ret-same');
    const now = at('15:00');
    setActiveCompanion('ret-a', 'fox', sql, now - 90 * DAY_MS);
    setActiveCompanion('ret-a', 'owl', sql, now - 70 * DAY_MS);
    setActiveCompanion('ret-b', 'fox', sql, now - 90 * DAY_MS);
    setActiveCompanion('ret-a', builtin, sql, now);
    assert.deepEqual(switches('ret-a').map((row) => [row.from_companion_id, row.to_companion_id]),
        [['owl', builtin]]);
    assert.equal(switches('ret-a')[0].switched_at_ms, now);
    assert.equal(switches('ret-b').length, 1, '只清自己的旧记录，不动别人的');
    assert.equal(switches('ret-b')[0].switched_at_ms, now - 90 * DAY_MS);

    // 选同一个角色不写记录，也不触发清理；之后真正换角色才清理旧记录。
    setActiveCompanion('ret-same', 'fox', sql, now - 90 * DAY_MS);
    assert.equal(switches('ret-same').length, 1);
    setActiveCompanion('ret-same', 'fox', sql, now);
    assert.equal(switches('ret-same').length, 1);
    assert.equal(switches('ret-same')[0].switched_at_ms, now - 90 * DAY_MS);
    setActiveCompanion('ret-same', 'owl', sql, now);
    assert.deepEqual(switches('ret-same').map((row) => [row.from_companion_id, row.to_companion_id]),
        [['fox', 'owl']]);
    assert.equal(switches('ret-same')[0].switched_at_ms, now);
}

async function main() {
    init();
    for (const pack of [fox, owl, bear]) writePack(pack);
    catalog(fox, owl, bear);
    sameMillisecond();
    visibilityOfRoleAvatars();
    disclosure();
    await httpSelection();
    await currentRoleViews();
    retentionIsolation();
    console.log('Room role history extra passed: tie-break, HTTP selection, current-role views, disclosure, retention.');
}

main().catch((error) => {
    console.error(error);
    process.exitCode = 1;
}).finally(() => {
    server?.close();
    sql.close();
    fs.rmSync(temp, { recursive: true, force: true });
});
