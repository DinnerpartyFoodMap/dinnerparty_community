// 小伙伴时间线视图模型：分段、筛选、分组、“现在”、日期范围、刷新时机（RM 前端部分）。
import assert from 'node:assert/strict';
import {
    roomClock, segmentOf, buildRoomTimeline, roomNowEvent, roomDayNavigation, roomRefreshDelay, roomEventLines, showsDuration, roomNameProblem, roomNameError, matchesRoomPreset,
    roomBondKey, roomFriends, roomTextProblems, roomTextStatus, roomEventPeople
} from '../../../src/companion/roomViewModel.js';

const event = (start, extra = {}) => ({ start_min: start, end_min: start + 10, type: 'home', action: `a${start}`, sound: null, detail: null, star: false, ...extra });

// 钟点与分段
assert.equal(roomClock(65), '01:05');
assert.equal(roomClock(1500), '01:00', '过了零点照常写钟点');
assert.equal(segmentOf(600), 'morning');
assert.equal(segmentOf(720), 'afternoon');
assert.equal(segmentOf(1439), 'evening');
assert.equal(segmentOf(1500), 'night');

// 分组：同一次外出连续的几条合成一组，放在第一条所在的段
{
    const outing = { kind: 'outing', id: 7, place: { id: 1, name: '面馆' } };
    const day = { is_today: true, next_at: 1300, events: [
        event(480), event(700, { group: outing }), event(715, { group: outing }), event(730, { group: outing }),
        event(900), event(1460, { anchor: 'sleep', end_min: 1900 })
    ] };
    const view = buildRoomTimeline(day);
    assert.deepEqual(view.segments.map((s) => s.id), ['morning', 'afternoon', 'night']);
    const group = view.segments[0].rows[1];
    assert.equal(group.kind, 'group');
    assert.equal(group.events.length, 3, '跨 12:00 的外出不拆开');
    assert.equal(view.upcoming, true);
    assert.equal(view.empty, null);
    assert.equal(showsDuration(day.events.at(-1)), false, '睡着那条不写时长');
    assert.equal(showsDuration(day.events[0]), true);
}

// 筛选与空状态
{
    const day = { is_today: false, events: [event(500), event(600, { star: 'rare' }), event(700, { type: 'meet', group: { kind: 'meet', id: 3 } })] };
    assert.equal(buildRoomTimeline(day, { filter: 'moments' }).segments[0].rows.length, 1);
    assert.equal(buildRoomTimeline(day, { filter: 'meets' }).segments[0].rows[0].kind, 'group');
    assert.equal(buildRoomTimeline({ is_today: false, events: [event(500)] }, { filter: 'moments' }).empty, 'noMoments');
    assert.equal(buildRoomTimeline({ is_today: false, events: [event(500)] }, { filter: 'meets' }).empty, 'noMeets');
    assert.equal(buildRoomTimeline({ is_today: true, next_at: 900, events: [] }).empty, 'fresh');
    assert.equal(buildRoomTimeline(day).upcoming, false, '看以前的日子不显示“后面的事还没发生”');
}

// 两行文字
assert.deepEqual(roomEventLines({ action: '饭桶点了单', sound: '「好了」', detail: '菜单没翻开' }), { main: '饭桶点了单', sub: '「好了」 菜单没翻开' });
assert.deepEqual(roomEventLines({ action: '饭桶睡着了', sound: null, detail: '' }), { main: '饭桶睡着了', sub: '' });

// 现在：今天最后一条已经开始的
assert.equal(roomNowEvent({ is_today: true, events: [event(500), event(800), event(600)] }).start_min, 800);
assert.equal(roomNowEvent({ is_today: false, events: [event(500)] }), null);

// 日期范围：起名那天和 30 天前取较晚的
assert.deepEqual(roomDayNavigation({ day: '2026-11-25', today: '2026-11-25', firstDay: '2026-11-24' }), { prev: '2026-11-24', next: null, isToday: true });
assert.equal(roomDayNavigation({ day: '2026-11-24', today: '2026-11-25', firstDay: '2026-11-24' }).prev, null);
assert.equal(roomDayNavigation({ day: '2026-10-26', today: '2026-11-25', firstDay: '2026-01-01' }).prev, null, '最多看 30 天前');
assert.equal(roomDayNavigation({ day: '2026-10-27', today: '2026-11-25', firstDay: '2026-01-01' }).prev, '2026-10-26');
assert.equal(roomDayNavigation({ day: '2026-11-24', today: '2026-11-25', firstDay: '2026-11-01' }).next, '2026-11-25');

// 刷新：下一条开始时，夹在 30 秒到 10 分钟
assert.equal(roomRefreshDelay({ is_today: true, next_at: 601 }, 600), 60_000);
assert.equal(roomRefreshDelay({ is_today: true, next_at: 600 }, 600), 30_000);
assert.equal(roomRefreshDelay({ is_today: true, next_at: 900 }, 600), 600_000);
assert.equal(roomRefreshDelay({ is_today: false }, 600), null);

// 名字
assert.equal(roomNameProblem('  ', '饭桶'), 'empty');
assert.equal(roomNameProblem('一二三四五六七八九十一二三', '饭桶'), 'long');
// 新起或改过的名字用住民名同一套格式规则（auth/nameRules.js）：不能用表情和特殊符号
assert.equal(roomNameProblem('😀🍞', '饭桶'), 'badChar', '新名字不能用表情');
assert.deepEqual(roomNameError('小满♪', '饭桶'), { key: 'badChar', values: { char: '♪', max: 12 } });
assert.equal(roomNameProblem('……！', '饭桶'), 'badChar');
assert.equal(roomNameProblem('---', '饭桶'), 'noLetter');
assert.equal(roomNameProblem('小​满', '饭桶'), 'invisible');
assert.equal(roomNameProblem('Ｒｉｃｅ' + '团'.repeat(8), '饭桶'), null, '全角字母按半角计数');
// 没改的旧名字只按旧规则：以前起的带表情的名字照样能保存
assert.equal(roomNameProblem('😀🍞', '饭桶', '😀🍞'), null, '旧名字里的表情不拦');
assert.equal(roomNameProblem('……！', '饭桶', '……！'), 'symbols');
assert.equal(roomNameProblem(' 饭桶 ', '饭桶'), 'default');
assert.equal(roomNameProblem('灵梦', '灵梦', '灵梦'), null, '名字没改时不和切换后角色的默认名比');
assert.equal(roomNameProblem('灵梦', '灵梦', '小满'), 'default', '改成默认名仍然不行');
assert.equal(roomNameProblem('加我qq', '饭桶'), 'link');
assert.equal(roomNameProblem('小满123456', '饭桶'), 'link');
assert.equal(roomNameProblem('小满', '饭桶'), null);

// 今天还没有事件：起名当天“刚住下”，之后的日子“还没起床”
assert.equal(buildRoomTimeline({ day: '2026-11-25', first_day: '2026-11-25', is_today: true, events: [] }).empty, 'fresh');
assert.equal(buildRoomTimeline({ day: '2026-11-26', first_day: '2026-11-20', is_today: true, events: [] }).empty, 'notUp');
assert.equal(buildRoomTimeline({ day: '2026-11-24', first_day: '2026-11-20', is_today: false, events: [] }).empty, 'nothing');

// 外出组没带店时，组标题取组里第一条带店的事件
{
    const view = buildRoomTimeline({ day: '2026-11-25', events: [
        event(700, { group: { kind: 'outing', id: 1 } }),
        event(710, { group: { kind: 'outing', id: 1 }, place: { id: 9, name: '面馆' } })
    ] });
    assert.deepEqual(view.segments[0].rows[0].group.place, { id: 9, name: '面馆' });
}

// 熟悉的小伙伴：点头之交起、最多 3 只、级别高的在前
assert.equal(roomBondKey(0), 'stranger');
assert.equal(roomBondKey(3), 'oldFriend');
assert.equal(roomBondKey(4), null);
assert.equal(roomBondKey(null), null);
assert.deepEqual(roomFriends({ friends: [
    { user_id: 'a', level: 0 }, { user_id: 'b', level: 1 }, { user_id: 'c', level: 3 }, { user_id: 'd', level: 2 }, { user_id: 'e', level: 1 }
] }).map((friend) => friend.user_id), ['c', 'd', 'b']);
assert.deepEqual(roomFriends(null), []);

// 名字和口头禅的检查：主页只提示没通过的，编辑页标检查中和没通过
assert.equal(roomTextProblems(null), null);
assert.equal(roomTextProblems({ name: { status: 'checking' }, sayings: [{ text: '饿了', status: 'checking' }] }), null);
assert.deepEqual(roomTextProblems({ name: { status: 'self_only' }, sayings: [{ text: '饿了', status: 'self_only' }, { text: '好吃', status: 'visible' }] }),
    { name: true, sayings: 1 });
assert.equal(roomTextStatus({ name: { status: 'checking' } }, 'name'), 'checking');
assert.equal(roomTextStatus({ name: { status: 'visible' } }, 'name'), null);
assert.equal(roomTextStatus({ sayings: [{ text: '饿了', status: 'self_only' }] }, 'saying', '饿了'), 'self_only');
assert.equal(roomTextStatus({ sayings: [{ text: '饿了', status: 'self_only' }] }, 'saying', '好吃'), null);

// 编辑性格：和角色的预设一样时不显示“恢复预设”
{
    const preset = { name: '灵梦', tags: ['随缘', '果断'], answers: { 'outing.pick': 'eyes-shut', 'home.tidy': 'plain' }, quirks: ['tea-sky', 'humming'] };
    const form = { tags: ['果断', '随缘'], untagged: [], answers: { 'home.tidy': 'plain', 'outing.pick': 'eyes-shut' }, quirks: ['humming', 'tea-sky'] };
    assert.equal(matchesRoomPreset(form, preset), true, '先后顺序不同也算一样');
    assert.equal(matchesRoomPreset({ ...form, tags: ['果断'] }, preset), false);
    assert.equal(matchesRoomPreset({ ...form, quirks: ['humming', 'coin-jar'] }, preset), false);
    assert.equal(matchesRoomPreset({ ...form, answers: { ...form.answers, 'home.tidy': 'shelf' } }, preset), false);
    assert.equal(matchesRoomPreset({ ...form, answers: { 'home.tidy': 'plain' } }, preset), false);
    assert.equal(matchesRoomPreset({ ...form, answers: { ...form.answers, 'home.alarm': 'plain' } }, preset), false);
    assert.equal(matchesRoomPreset(form, null), false, '没有预设的角色');
}

// 各行的头像按那一刻的角色（CMP-C17）：roles 与 who 一一对应，role_avatars 里 null 是饭桶；旧后端回到 people
{
    const reimu = 'https://api.test/api/skins/packs/avatar/r';
    const people = new Map([['u1', { user_id: 'u1', name: '小满', avatar: reimu }], ['u2', { user_id: 'u2', name: '阿栗', avatar: null }]]);
    const roleAvatars = { 'stick-figure': null, reimu, constructor: 'https://api.test/c.png' };
    const avatarsOf = (row, avatars = roleAvatars) => roomEventPeople(row, people, avatars).map(({ person }) => person?.avatar ?? null);
    assert.deepEqual(avatarsOf({ who: ['u1'], roles: ['stick-figure'] }), [null], '换角色之前那一行：饭桶，不回到现在的角色');
    assert.deepEqual(avatarsOf({ who: ['u1'], roles: ['reimu'] }), [reimu]);
    assert.deepEqual(avatarsOf({ who: ['u2', 'u1'], roles: ['reimu', 'stick-figure'] }), [reimu, null], '拼桌两只各按自己那时的角色');
    assert.deepEqual(avatarsOf({ who: ['u1'], roles: ['constructor'] }), ['https://api.test/c.png'], '角色编号碰上对象自带的属性名');
    assert.deepEqual(avatarsOf({ who: ['u1'] }), [reimu], '旧后端没有 roles：用 people');
    assert.equal(roomEventPeople({ who: ['u1'], roles: ['stick-figure'] }, people, undefined)[0].person.avatar, reimu, '旧后端没有 role_avatars：用 people');
    assert.deepEqual(avatarsOf({ who: ['u1'], roles: ['stick-figure'] }, null), [reimu]);
    assert.deepEqual(avatarsOf({ who: ['u1'], roles: ['toString'] }), [reimu], '表里没有这个角色：用 people');
    assert.deepEqual(avatarsOf({ who: ['u1'], roles: [7] }), [reimu], '角色不是字符串：用 people');
    assert.deepEqual(roomEventPeople({ who: ['u1', 'u2', 'u3'], roles: ['reimu', 'reimu', 'reimu'] }, people, roleAvatars).map(({ id }) => id), ['u1', 'u2'], '最多两只');
    const [{ person }] = roomEventPeople({ who: ['u9'], roles: ['reimu'] }, people, roleAvatars);
    assert.equal(person.avatar, reimu, '不在 people 里的也能给头像');
    roomEventPeople({ who: ['u1'], roles: ['stick-figure'] }, people, roleAvatars);
    assert.equal(people.get('u1').avatar, reimu, '不改 people 里的对象');
    assert.deepEqual(roomEventPeople({}, people, roleAvatars), []);
}

console.log('Room view model tests passed.');
