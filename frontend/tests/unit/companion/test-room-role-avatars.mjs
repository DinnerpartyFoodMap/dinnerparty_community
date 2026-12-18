// 小伙伴时间线逐行头像（CMP-C17）补充：取数边界、旧/异常响应、原生快照的分组与回退、
// 以及网页和 iOS 原生在非今天日期换角色后刷新今天。
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fetchRoomDay, refreshRoomToday } from '../../../src/companion/roomApi.js';
import { roomEventPeople } from '../../../src/companion/roomViewModel.js';
import { buildOtherRoomNativeModel, buildRoomNativeModel } from '../../../src/companion/roomNativeModel.js';

const API = 'https://api.test';
const requests = [];
let reply = {};
let status = 200;
globalThis.fetch = async (url, options) => {
    requests.push({ url, options });
    if (reply instanceof Error) throw reply;
    return {
        ok: status >= 200 && status < 300,
        status,
        json: async () => {
            if (reply instanceof Error) throw reply;
            return reply;
        }
    };
};

// ---- fetchRoomDay：站内/站外/null/非法值与 friends、人不改原响应 ----
{
    const payload = {
        named: true,
        owner: {
            user_id: 'u1', avatar: '/api/skins/packs/avatar/o',
            friends: [{ user_id: 'u2', avatar: '/api/skins/packs/avatar/f1' }, { user_id: 'u3', avatar: null }, { user_id: 'u4' }]
        },
        people: [{ user_id: 'u1', avatar: '/api/skins/packs/avatar/p' }, null],
        events: [{ start_min: 480, who: ['u1'], roles: ['stick-figure'] }],
        role_avatars: {
            'stick-figure': null, fox: '/api/skins/packs/avatar/f', owl: 'https://cdn.test/o.png',
            empty: '', relative: 'avatar.png', number: 7, missing: undefined
        }
    };
    reply = payload;
    status = 200;
    requests.length = 0;
    const day = await fetchRoomDay(API, 'tok', 'u 1', '2026-12-18');
    assert.deepEqual(day.role_avatars, {
        'stick-figure': null, fox: `${API}/api/skins/packs/avatar/f`, owl: 'https://cdn.test/o.png',
        empty: null, relative: null, number: null, missing: null
    }, '只有站内路径补接口地址，其他值（含 null）都不补');
    assert.equal(day.owner.avatar, `${API}/api/skins/packs/avatar/o`);
    assert.deepEqual(day.owner.friends.map(({ avatar }) => avatar), [`${API}/api/skins/packs/avatar/f1`, null, null]);
    assert.deepEqual(day.people, [{ user_id: 'u1', avatar: `${API}/api/skins/packs/avatar/p` }, null], 'people 里非对象原样保留');
    assert.equal(requests[0].url, `${API}/api/rooms/u%201/day?date=2026-12-18`);
    assert.equal(requests[0].options.method, 'GET');
    assert.equal(requests[0].options.headers.Authorization, 'Bearer tok');
    assert.equal(payload.role_avatars.fox, '/api/skins/packs/avatar/f', '不修改响应里的原对象');
    assert.equal(payload.owner.avatar, '/api/skins/packs/avatar/o');
    assert.equal(payload.owner.friends[0].avatar, '/api/skins/packs/avatar/f1');

    reply = { named: true, people: [], events: [], role_avatars: {} };
    assert.deepEqual((await fetchRoomDay(API, 'tok', 'u1')).role_avatars, {}, '空表仍是空表');

    reply = { named: true, owner: { user_id: 'u1' }, people: {}, events: [], role_avatars: { fox: '/f' } };
    const noOwnerFriends = await fetchRoomDay(API, 'tok', 'u1');
    assert.deepEqual(noOwnerFriends.owner, { user_id: 'u1', avatar: null }, '没有朋友列表也保留 owner');
    assert.deepEqual(noOwnerFriends.people, [], 'people 形状不对时为空数组');
    assert.deepEqual(noOwnerFriends.role_avatars, { fox: `${API}/f` });

    reply = { named: true, events: [], role_avatars: { fox: '/f' } };
    const noOwner = await fetchRoomDay(API, 'tok', 'u1');
    assert.equal(noOwner.owner, undefined);
    assert.equal(noOwner.role_avatars.fox, `${API}/f`);

    reply = null;
    assert.equal(await fetchRoomDay(API, 'tok', 'u1'), null, '非对象响应原样返回');
    reply = 'oops';
    assert.equal(await fetchRoomDay(API, 'tok', 'u1'), 'oops');
}

// ---- refreshRoomToday：失败或坏响应都不抛，带令牌读今天 ----
{
    requests.length = 0;
    status = 500;
    reply = { error: 'boom' };
    assert.equal(await refreshRoomToday(API, 'tok', 'u 1'), undefined);
    assert.equal(requests.at(-1).url, `${API}/api/rooms/u%201/day`);
    assert.equal(requests.at(-1).options.headers.Authorization, 'Bearer tok');
    assert.equal(requests.at(-1).options.method, 'GET');

    status = 200;
    reply = null;
    assert.equal(await refreshRoomToday(API, 'tok', 'u1'), undefined, '返回不是对象也不抛');
    reply = new Error('offline');
    assert.equal(await refreshRoomToday(API, 'tok', 'u1'), undefined, '网络异常不抛');
    reply = { named: true, events: [], role_avatars: {} };
    assert.equal(await refreshRoomToday(API, 'tok', 'u1'), undefined, '成功也不返回结果');
}

// ---- roomEventPeople：只认自有键、roles 短于/长于 who、数字编号、保留人物字段 ----
{
    const current = 'https://api.test/current.png';
    const reimu = 'https://api.test/reimu.png';
    const people = new Map([
        ['u1', { user_id: 'u1', name: '小满', avatar: current }],
        ['u2', { user_id: 'u2', name: '阿栗', avatar: 'https://api.test/ar.png' }],
        ['7', { user_id: '7', name: '数字', avatar: current }]
    ]);
    const avatars = { 'stick-figure': null, reimu };
    const avatarsOf = (event, table = avatars) => roomEventPeople(event, people, table).map(({ person }) => person?.avatar ?? null);

    const inherited = Object.create({ reimu });
    inherited['stick-figure'] = null;
    assert.deepEqual(avatarsOf({ who: ['u1'], roles: ['reimu'] }, inherited), [current], '原型上的键不算表里有');
    assert.deepEqual(avatarsOf({ who: ['u1'], roles: ['stick-figure'] }, inherited), [null]);

    assert.deepEqual(avatarsOf({ who: ['u1', 'u2'], roles: ['stick-figure'] }), [null, 'https://api.test/ar.png'], 'roles 比 who 短时后面的用 people');
    assert.deepEqual(avatarsOf({ who: ['u1'], roles: ['stick-figure', 'reimu'] }), [null], '多出来的 roles 忽略');
    assert.deepEqual(avatarsOf({ who: ['u1'], roles: 'stick-figure' }), [current], 'roles 不是数组时用 people');
    assert.deepEqual(avatarsOf({ who: ['u1'], roles: ['stick-figure'] }, 'reimu'), [current], 'roleAvatars 不是对象时用 people');
    assert.deepEqual(avatarsOf({ who: [7], roles: ['reimu'] }), [reimu], '数字 who 按字符串查 people');
    assert.deepEqual(roomEventPeople(null, people, avatars), []);
    assert.deepEqual(roomEventPeople({ who: 'u1', roles: ['reimu'] }, people, avatars), []);
    assert.deepEqual(avatarsOf({ who: ['u1'], roles: [undefined] }), [current], '空角色用 people');

    const [{ id, person }] = roomEventPeople({ who: ['u1'], roles: ['reimu'] }, people, avatars);
    assert.equal(id, 'u1');
    assert.deepEqual(person, { user_id: 'u1', name: '小满', avatar: reimu }, '保留人物其他字段，只换 avatar');
    assert.equal(people.get('u1').avatar, current, '不改 people 里的原对象');
}

// ---- 原生快照：同组不同行各按各自角色；对方页旧数据回退 people；头部头像用当前角色 ----
{
    const cur = 'https://api.test/cur.png';
    const reimu = 'https://api.test/reimu.png';
    const fox = 'https://api.test/fox.png';
    const day = {
        day: '2026-12-10', is_today: false, first_day: '2026-11-20', next_at: null,
        owner: { user_id: 'u1', name: '小满', avatar: cur },
        people: [
            { user_id: 'u1', name: '小满', avatar: cur },
            { user_id: 'u2', name: '阿栗', avatar: 'https://api.test/ar-cur.png' }
        ],
        role_avatars: { 'stick-figure': null, reimu, fox },
        events: [
            { start_min: 480, end_min: 490, type: 'home', who: ['u1'], roles: ['stick-figure'], action: '出门前', group: { kind: 'outing', id: 3, place: { id: 9, name: '面馆' } } },
            { start_min: 500, end_min: 510, type: 'home', who: ['u1', 'u2'], roles: ['reimu', 'fox'], action: '一起吃', group: { kind: 'outing', id: 3, place: { id: 9, name: '面馆' } } },
            { start_min: 600, end_min: 610, type: 'home', who: ['u1'], roles: ['missing'], action: '未知角色' },
            { start_min: 620, end_min: 630, type: 'home', who: ['u2'], roles: ['stick-figure'], action: '饭桶' }
        ]
    };
    const model = buildRoomNativeModel({ me: { named: true }, day, today: '2026-12-10' });
    assert.deepEqual(model.rows.map((row) => row.kind), ['segment', 'group', 'event', 'event', 'event', 'event']);
    assert.deepEqual(model.rows.slice(2).map((row) => row.avatars.map(({ image }) => image)), [
        ['companions/dinnerparty-bot/avatar.png'],
        [reimu, fox],
        [cur],
        ['companions/dinnerparty-bot/avatar.png']
    ], '同一组内换角色前的行是饭桶，之后是灵梦；表里没有的角色回退 people；null 用饭桶图');
    assert.deepEqual(model.rows[3].avatars.map(({ name }) => name), ['小满', '阿栗']);

    const other = buildOtherRoomNativeModel({ status: 'ready', day, today: '2026-12-10', filter: 'all' });
    assert.equal(other.avatar, cur, '顶部大头像仍是当前角色');
    assert.deepEqual(other.rows.filter((row) => row.kind === 'event').map((row) => row.avatars.map(({ image }) => image)), [
        ['companions/dinnerparty-bot/avatar.png'],
        [reimu, fox],
        [cur],
        ['companions/dinnerparty-bot/avatar.png']
    ]);

    const legacyDay = { ...day, role_avatars: undefined, events: day.events.map(({ roles, ...event }) => event) };
    const legacy = buildOtherRoomNativeModel({ status: 'ready', day: legacyDay, today: '2026-12-10', filter: 'all' });
    const legacyImages = legacy.rows.filter((row) => row.kind === 'event').flatMap((row) => row.avatars.map(({ image }) => image));
    assert.deepEqual(legacyImages, [cur, cur, 'https://api.test/ar-cur.png', cur, 'https://api.test/ar-cur.png'], '旧后端都按 people');
    assert.equal(day.people[0].avatar, cur, '不修改 day.people');
}

// ---- 网页和 iOS 原生：换角色时看的是选定的某一天（date 有值），会再读一次今天；不和 today 比较（开过零点时 today 是旧的） ----
{
    const companionRoom = readFileSync(new URL('../../../src/companion/CompanionRoom.jsx', import.meta.url), 'utf8');
    assert.match(companionRoom, /if \(me\?\.named && date\) void refreshRoomToday\(backendUrl, token, userId\)/,
        '网页换角色且看的是选定日期时刷新今天');
    assert.match(companionRoom, /useEffect\(\(\) => \{\s*if \(shownRole\.current === role\) return;/, '角色变化时触发');
    const timeline = readFileSync(new URL('../../../src/companion/RoomTimeline.jsx', import.meta.url), 'utf8');
    assert.match(timeline, /roomEventPeople\(event, people, roleAvatars\)/, '网页每行按那一刻的角色取头像');
    assert.match(timeline, /person\?\.avatar \|\| builtInAvatar/, 'null 时用内置饭桶头像');

    const nativeProfile = readFileSync(new URL('../../../src/profile/useNativeProfile.js', import.meta.url), 'utf8');
    assert.match(nativeProfile, /if \(me\?\.named && self && date\) void refreshRoomToday\(backendUrl, latest\.current\.token, self\)/,
        'iOS 原生换角色且看的是选定日期时刷新今天');
}

console.log('Room role avatar tests passed.');
