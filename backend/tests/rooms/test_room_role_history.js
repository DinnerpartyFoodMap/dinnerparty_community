// RM-34：用固定的北京日程和真实的资源包授权检查逐行角色。
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const jwt = require('jsonwebtoken');

const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'room-role-history-'));
Object.assign(process.env, {
    DB_FILE: path.join(temp, 'rooms.sqlite'), RESOURCE_PACK_DIR: path.join(temp, 'packs'),
    LOG_TO_FILE: 'false', LOG_TO_CONSOLE: 'false', ROOMS_AUDIENCE: 'all', ROOM_TEXT_CHECK: 'false'
});
require.cache[require.resolve('../../infrastructure/redis')] = { exports: { isReady: () => false } };

const { db, init } = require('../../infrastructure/database');
const { daysBefore, DAY_MS } = require('../../infrastructure/beijingClock');
const { getDay } = require('../../modules/rooms/services/roomDay');
const { loadCorpus } = require('../../modules/rooms/services/roomCorpus');
const { duration, mealBeat } = require('../../modules/rooms/services/roomScripts');
const { setActiveCompanion } = require('../../modules/skins/services/companionState');

const sql = db._raw;
const corpus = loadCorpus();
const day = '2026-12-10';
const yesterday = daysBefore(day, 1);
const at = (time) => Date.parse(`${day}T${time}:00+08:00`);
const builtin = 'stick-figure';
const fox = { id: 'fox', name: '小狐狸', version: '1', entry: 'fox.model3.json', avatar: 'fox.png' };
const owl = { id: 'owl', name: '猫头鹰', version: '2', entry: 'owl.model3.json', avatar: 'portrait.png' };
const noImage = { id: 'constructor', name: '小熊', version: '3', entry: 'bear.model3.json' };
const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==', 'base64');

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

function resident(id, initial = 'fox', tags = []) {
    sql.prepare("INSERT INTO User (id, username, password) VALUES (?, ?, 'unused')").run(id, id);
    const sheet = { name: '豆丁', tags, untagged: [], answers: {}, quirks: [], sayings: [] };
    sql.prepare(`INSERT INTO RoomProfile (user_id, enabled, named_day, sheet, updated_at_ms)
        VALUES (?, 1, ?, ?, 0)`).run(id, daysBefore(day, 100), JSON.stringify(sheet));
    for (const pack of [fox, owl, noImage]) {
        sql.prepare(`INSERT INTO UserCompanion (user_id, companion_id, unlocked_time)
            VALUES (?, ?, CURRENT_TIMESTAMP)`).run(id, pack.id);
    }
    // 上线前已有选择，无切换记录。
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

function daytime() {
    resident('owner');
    resident('visitor');
    snapshot('owner', day, [599, 600, 601, 720, 721, 910]);
    snapshot('owner', yesterday, [540, 880, 1420]);
    assert.deepEqual(roles(read('owner')), Array(5).fill('fox'));
    setActiveCompanion('owner', 'owl', sql, at('10:00'));
    for (const viewer of ['owner', 'visitor']) {
        const today = read('owner', day, at('15:00'), viewer);
        assert.deepEqual(roles(today), ['fox', 'fox', 'owl', 'owl', 'owl']);
        checkAvatar(today.role_avatars.fox, fox);
        checkAvatar(today.role_avatars.owl, owl);
        assert.deepEqual(today.people.map(({ role }) => role), ['owl']);
        checkAvatar(today.people[0].avatar, owl);
        checkAvatar(today.owner.avatar, owl);
        const past = read('owner', yesterday, at('15:00'), viewer);
        assert.deepEqual(roles(past), ['fox', 'fox', 'fox']);
        checkAvatar(past.role_avatars.fox, fox);
    }
    setActiveCompanion('owner', 'fox', sql, at('12:00'));
    assert.deepEqual(roles(read('owner')), ['fox', 'fox', 'owl', 'owl', 'fox']);

    resident('same');
    snapshot('same', day, [600, 601]);
    snapshot('same', yesterday, [500]);
    setActiveCompanion('same', builtin, sql, at('10:00'));
    setActiveCompanion('same', 'owl', sql, at('10:00'));
    assert.deepEqual(roles(read('same', yesterday)), ['fox']);
    assert.deepEqual(roles(read('same')), ['fox', 'owl']);

    resident('night', 'fox', ['夜猫子']);
    snapshot('night', yesterday, [1450, 1470, 1471, 1530, 1531]);
    setActiveCompanion('night', 'owl', sql, at('00:30'));
    setActiveCompanion('night', builtin, sql, at('01:30'));
    const night = read('night', yesterday, at('02:00'));
    assert.equal(night.is_today, true);
    assert.deepEqual(roles(night), ['fox', 'fox', 'owl', 'owl', builtin]);
    assert.equal(night.role_avatars[builtin], null);
}

function availability() {
    resident('retired');
    snapshot('retired', day, [500, 700, 800]);
    catalog(owl, noImage);
    assert.deepEqual(roles(read('retired')), Array(3).fill(builtin));
    assert.equal(switches('retired').length, 0);
    setActiveCompanion('retired', builtin, sql, at('10:00'));
    assert.equal(switches('retired')[0].from_companion_id, 'fox');
    const hidden = read('retired');
    assert.deepEqual(roles(hidden), ['fox', builtin, builtin]);
    assert.equal(hidden.role_avatars.fox, null);
    catalog(fox, owl, noImage);
    const restored = read('retired');
    assert.deepEqual(roles(restored), ['fox', builtin, builtin]);
    checkAvatar(restored.role_avatars.fox, fox);
    assert.equal(switches('retired').length, 1);
    setActiveCompanion('retired', 'constructor', sql, at('12:00'));
    const special = read('retired');
    assert.deepEqual(roles(special), ['fox', builtin, 'constructor']);
    assert.ok(Object.hasOwn(special.role_avatars, 'constructor'));
    assert.equal(special.role_avatars.constructor, null);
    sql.prepare("UPDATE User SET map_settings = ? WHERE id = 'retired'").run('{"companion_enabled":false}');
    const paused = read('retired');
    assert.equal(paused.paused, true);
    assert.deepEqual(paused.events, []);
    assert.deepEqual(paused.role_avatars, {});
}

function meetings(kind) {
    const a = kind + '-a', b = kind + '-b';
    resident(a);
    resident(b, 'owl');
    const table = kind === 'table';
    const place = table ? sql.prepare(`INSERT INTO Place (name, latitude, longitude, category, moderation_status)
        VALUES ('小馆', 30, 120, '家常菜', 'visible') RETURNING id`).get().id : null;
    const script = corpus.scripts.find((s) => s.kind === kind && (!table || mealBeat(s) === 'before'));
    const bond = corpus.scripts.find((s) => s.kind === 'bond');
    const start = table ? 720 : 1140;
    const end = start + duration({ script_id: script.id, bond_script_id: bond.id, seed: kind }, corpus) + (table ? 30 : 0);
    const { id } = sql.prepare(`INSERT INTO RoomMeet (day, kind, x_user, y_user, script_id, bond_script_id,
        place_id, start_min, end_min, seed, created_at_ms) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0) RETURNING id`)
        .get(day, kind, a, b, script.id, bond.id, place, start, end, kind);
    for (const user of [a, b]) {
        snapshot(user, day, [500, { type: 'meet', start_min: start, end_min: end, meet_id: id, place_id: place }, 1430]);
    }
    assert.deepEqual(roles(read(a, day, at('11:00'))), ['fox']);
    setActiveCompanion(b, builtin, sql, at('23:30'));
    for (const owner of [a, b]) {
        const result = read(owner, day, at('23:59'));
        const story = result.events.filter((e) => e.type === 'meet' || e.type === 'bond');
        assert.ok(story.some((e) => e.type === 'meet'));
        assert.ok(story.some((e) => e.type === 'bond'));
        for (const event of story) {
            assert.deepEqual(event.who, [a, b]);
            assert.deepEqual(event.roles, ['fox', 'owl']);
        }
        if (table) {
            const meals = result.events.filter((e) => e.group?.kind === kind && e.start_min < story[0].start_min);
            assert.equal(meals.length, 2);
            for (const event of meals) {
                assert.deepEqual(event.who, [owner]);
                assert.deepEqual(event.roles, [owner === a ? 'fox' : 'owl']);
            }
        }
        assert.deepEqual(result.events.at(-1).roles, [owner === a ? 'fox' : builtin]);
        assert.equal(result.people.find((p) => p.user_id === b).role, builtin);
        checkAvatar(result.role_avatars.owl, owl);
    }
    sql.prepare('INSERT INTO UserBlock (user_id, blocked_id) VALUES (?, ?)').run(a, b);
    const blocked = read(a, day, at('23:59'));
    assert.deepEqual(Object.keys(blocked.role_avatars), ['fox']);
    assert.equal(blocked.events.length, table ? 4 : 2);
    for (const event of blocked.events) assert.deepEqual(event.who, [a]);
}

function retention() {
    resident('prune', builtin);
    const now = at('15:00');
    setActiveCompanion('prune', 'fox', sql, now - 61 * DAY_MS);
    setActiveCompanion('prune', 'owl', sql, now - 60 * DAY_MS);
    setActiveCompanion('prune', 'fox', sql, now - 10 * DAY_MS);
    const dates = Array.from({ length: 31 }, (_, i) => daysBefore(day, i));
    for (const date of dates) snapshot('prune', date, [590, 630]);
    const history = () => dates.map((date) => roles(read('prune', date, now)));
    const before = history();
    assert.deepEqual(before[0], ['fox', 'fox']);
    assert.deepEqual(before[30], ['owl', 'owl']);
    assert.equal(switches('prune').length, 3);
    setActiveCompanion('prune', builtin, sql, now);
    assert.deepEqual(switches('prune').map((row) => row.switched_at_ms), [now - 60 * DAY_MS, now - 10 * DAY_MS, now]);
    assert.deepEqual(history(), before);

    resident('invalid-time', builtin);
    const start = Date.now();
    setActiveCompanion('invalid-time', 'fox', sql, NaN);
    const time = switches('invalid-time')[0].switched_at_ms;
    assert.ok(time >= start && time <= Date.now());
}

try {
    init();
    for (const pack of [fox, owl, noImage]) writePack(pack);
    catalog(fox, owl, noImage);
    daytime();
    availability();
    meetings('table');
    meetings('remote');
    retention();
    console.log('Room role history passed: timing, rollover, avatars, disclosure, package availability and retention.');
} finally {
    sql.close();
    fs.rmSync(temp, { recursive: true, force: true });
}
