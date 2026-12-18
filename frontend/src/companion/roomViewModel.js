// 小伙伴时间线的视图模型（纯函数）：分段、筛选、把一次外出 / 一段剧情归成一组、“现在”一行、日期范围。
// 网页 CompanionRoom 与 iOS 原生小伙伴页（经 buildCompanionViewModel 交给 Swift）共用。
// 输入是 GET /api/rooms/:userId/day 的响应；时刻是当天分钟数，过了零点大于 1440（仍算这一天，排在最后）。
import { COMPANION_NAME_MAX_LENGTH, normalizeName, nameProblemKey } from '../auth/nameRules.js';

export const ROOM_FILTERS = Object.freeze(['all', 'moments', 'meets']);
export const ROOM_SEGMENTS = Object.freeze([
    { id: 'morning', until: 720 },
    { id: 'afternoon', until: 1080 },
    { id: 'evening', until: 1440 },
    { id: 'night', until: Infinity }
]);
const DAY_MS = 86_400_000;
const HISTORY_DAYS = 30;

const pad = (value) => String(value).padStart(2, '0');

/** 当天分钟数 → “HH:MM”（过了零点照常写钟点，深夜段的标题已经说明） */
export function roomClock(minute) {
    const value = ((Math.round(Number(minute) || 0) % 1440) + 1440) % 1440;
    return `${pad(Math.floor(value / 60))}:${pad(value % 60)}`;
}

export function segmentOf(minute) {
    return ROOM_SEGMENTS.find((segment) => minute < segment.until).id;
}

const isMeet = (event) => event.type === 'meet' || event.type === 'bond';

function matches(event, filter) {
    if (filter === 'moments') return !!event.star;
    if (filter === 'meets') return isMeet(event);
    return true;
}

/** 一条事件的两行文字：正文是动作；下面一行是说的话和细节 */
export function roomEventLines(event) {
    return {
        main: event.action || '',
        sub: [event.sound, event.detail].filter((text) => typeof text === 'string' && text.trim()).join(' ')
    };
}

/**
 * 一条事件的头像（按 who 的顺序，最多两只）：[{ id, person }]。
 * 后端给了这一刻的角色（event.roles 与 who 一一对应，roleAvatars 是角色 → 大头照）时用那时的角色，
 * 大头照为 null 是饭桶；旧后端没有这两项时用 people（现在的角色）。不改 people 里的对象。
 */
export function roomEventPeople(event, people, roleAvatars) {
    const roles = Array.isArray(event?.roles) ? event.roles : [];
    const avatars = roleAvatars && typeof roleAvatars === 'object' ? roleAvatars : null;
    return (Array.isArray(event?.who) ? event.who : []).slice(0, 2).map((id, index) => {
        const person = people.get(String(id));
        const role = roles[index];
        if (!avatars || typeof role !== 'string' || !Object.hasOwn(avatars, role)) return { id, person };
        return { id, person: { ...person, avatar: avatars[role] } };
    });
}

/** 睡着那一条不写时长（它跨到第二天早上） */
export function showsDuration(event) {
    return event.anchor !== 'sleep' && event.type !== 'sleep' && Number.isFinite(event.end_min) && event.end_min > event.start_min;
}

function groupKey(event) {
    const group = event.group;
    return group && group.id != null ? `${group.kind}:${group.id}` : null;
}

/**
 * 分段后的行：连续、属于同一组（一次外出、一段剧情）的事件合成一行 { kind: 'group', group, events }，
 * 其余是 { kind: 'event', event }。一组放在它第一条所在的段里，不跨段拆开。
 */
export function buildRoomTimeline(day, { filter = 'all' } = {}) {
    const events = (Array.isArray(day?.events) ? day.events : [])
        .filter((event) => event && Number.isFinite(event.start_min))
        .sort((a, b) => a.start_min - b.start_min)
        .filter((event) => matches(event, ROOM_FILTERS.includes(filter) ? filter : 'all'));
    const rows = [];
    for (const event of events) {
        const key = groupKey(event);
        const last = rows.at(-1);
        if (key && last?.kind === 'group' && last.key === key) last.events.push(event);
        else if (key) rows.push({ kind: 'group', key, group: event.group, events: [event] });
        else rows.push({ kind: 'event', key: `${event.start_min}:${rows.length}`, event });
    }
    // 组标题要店名：组本身没带 place 时取组里第一条带店的事件
    for (const row of rows) {
        if (row.kind === 'group' && !row.group.place) {
            const place = row.events.find((event) => event.place?.name)?.place;
            if (place) row.group = { ...row.group, place };
        }
    }
    const segments = [];
    for (const row of rows) {
        const first = row.kind === 'group' ? row.events[0] : row.event;
        const id = segmentOf(first.start_min);
        if (segments.at(-1)?.id !== id) segments.push({ id, rows: [] });
        segments.at(-1).rows.push(row);
    }
    let empty = null;
    if (!segments.length) {
        if (filter === 'moments') empty = 'noMoments';
        else if (filter === 'meets') empty = 'noMeets';
        // 今天还什么都没发生：起名当天是“刚住下”，其他日子是还没起床
        else if (day?.is_today) empty = day.first_day && day.day !== day.first_day ? 'notUp' : 'fresh';
        else empty = 'nothing';
    }
    return { segments, empty, upcoming: !!day?.is_today && day?.next_at != null };
}

/** 现在在做的事：今天最后一条已经开始的事件 */
export function roomNowEvent(day) {
    if (!day?.is_today) return null;
    const events = (Array.isArray(day.events) ? day.events : []).filter((event) => Number.isFinite(event.start_min));
    return events.reduce((latest, event) => (!latest || event.start_min >= latest.start_min ? event : latest), null);
}

function shiftDay(day, offset) {
    const time = Date.parse(`${day}T00:00:00Z`);
    return Number.isFinite(time) ? new Date(time + offset * DAY_MS).toISOString().slice(0, 10) : null;
}

/** 能不能往前、往后翻：最早到起名那天或 30 天前（取较晚的），最晚到今天 */
export function roomDayNavigation({ day, today, firstDay }) {
    const oldest = [firstDay, shiftDay(today, -HISTORY_DAYS)].filter(Boolean).sort().at(-1);
    const prev = shiftDay(day, -1);
    const next = shiftDay(day, 1);
    return {
        prev: prev && oldest && prev >= oldest ? prev : null,
        next: next && today && next <= today ? next : null,
        isToday: day === today
    };
}

/** 刷新时机：下一条开始时（不早于 30 秒、不晚于 10 分钟后）；nowMinute 是当天分钟数 */
export function roomRefreshDelay(day, nowMinute) {
    if (!day?.is_today) return null;
    const wait = day.next_at == null ? 10 * 60_000 : (day.next_at - nowMinute) * 60_000;
    return Math.min(10 * 60_000, Math.max(30_000, wait));
}

/**
 * 名字的本地检查（后端同样的规则是准的，这里只为及时提示）：返回 { key, values }（companion:naming.errors 的键）或 null。
 * 新起或改过的名字用住民名同一套格式规则（auth/nameRules.js，不能用表情和特殊符号）；
 * previousName 是已保存的名字，没改时只按旧规则检查，以前起的带表情的名字照样能保存；
 * 名字所有角色共用，没改时也不和当前角色的默认名比（给饭桶起名“灵梦”，切到灵梦后还能保存）。
 */
export function roomNameError(value, defaultName, previousName = null) {
    let name = String(value || '').trim();
    const length = Array.from(name).length;
    if (!length) return { key: 'empty', values: {} };
    if (previousName == null || name !== previousName) {
        const checked = normalizeName(name, { maxLength: COMPANION_NAME_MAX_LENGTH });
        if (!checked.ok) {
            const problem = nameProblemKey(checked, COMPANION_NAME_MAX_LENGTH);
            return { key: problem.key === 'tooLong' ? 'long' : problem.key, values: problem.values };
        }
        name = checked.value;
        if (defaultName && name === defaultName) return { key: 'default', values: {} };
    } else {
        if (length > COMPANION_NAME_MAX_LENGTH) return { key: 'long', values: {} };
        // 旧规则：全是标点和数学、货币、修饰符号的不行；表情（So）算正常的字
        if (/^[\p{P}\p{Sm}\p{Sc}\p{Sk}\s]+$/u.test(name)) return { key: 'symbols', values: {} };
    }
    if (/https?:|www\.|\.(com|cn|net|org|cc|top|xyz)\b|\d{6,}|qq|微信|vx|wx|v信/i.test(name)) return { key: 'link', values: {} };
    return null;
}

const sameItems = (a, b) => {
    const left = new Set(a);
    const right = new Set(b);
    return left.size === right.size && [...left].every((item) => right.has(item));
};
// 口头禅去掉首尾空白、空行，和后端保存时一样
const sayingTexts = (list) => list.map((text) => String(text ?? '').trim()).filter(Boolean);

/** 标签、问答、小习惯、口头禅和角色的预设一样（不看先后顺序和重复） */
export function matchesRoomPreset({ tags = [], untagged = [], answers = {}, quirks = [], sayings = [] }, preset) {
    if (!preset || untagged.length) return false;
    const asked = Object.keys(answers);
    return sameItems(tags, preset.tags || []) && sameItems(quirks, preset.quirks || [])
        && sameItems(sayingTexts(sayings), sayingTexts(preset.sayings || []))
        && sameItems(asked, Object.keys(preset.answers || {})) && asked.every((key) => answers[key] === preset.answers[key]);
}

const cityNames = (region) => (Array.isArray(region?.children) ? region.children : []).map((item) => item.name);

/**
 * 所在城市的省、市两栏。regions 是地图筛选那份地区树；角色卡只存城市，省按城市查。
 * 表单的 province 只在选了省、还没选市时有值（missing，这时不能保存）。
 * 城市不在树里（没读到，或已经没有公开的店）时两栏都写它，不会显示成“不设”。
 */
export function roomCityOptions(regions, { province = null, city = null } = {}) {
    const list = Array.isArray(regions) ? regions : [];
    const region = list.find((item) => (city ? cityNames(item).includes(city) : item.name === province));
    const provinces = list.map((item) => item.name);
    if (city && !region) return { province: city, provinces: [city, ...provinces.filter((name) => name !== city)], cities: [city], missing: false };
    return { province: region?.name || '', provinces, cities: cityNames(region), missing: !city && !!region };
}

/** 选了一个省（空 = 不设）：只有一个市（直辖市）时直接选好，否则等住民选市 */
export function pickRoomProvince(regions, name) {
    const cities = cityNames((Array.isArray(regions) ? regions : []).find((item) => item.name === name));
    return cities.length === 1 ? { province: null, city: cities[0] } : { province: cities.length ? name : null, city: null };
}

/** 只要错误键（旧调用方式） */
export function roomNameProblem(value, defaultName, previousName = null) {
    return roomNameError(value, defaultName, previousName)?.key ?? null;
}

/** 熟悉度级别 0–3 → 文案键（生面孔不列出，见“熟悉的小伙伴”） */
export const ROOM_BOND_LEVELS = Object.freeze(['stranger', 'nodding', 'buddy', 'oldFriend']);

export function roomBondKey(level) {
    // 没互动过（null）不显示熟悉程度
    if (level === null || level === undefined || level === '') return null;
    const value = Number(level);
    return Number.isInteger(value) && value >= 0 && value < ROOM_BOND_LEVELS.length ? ROOM_BOND_LEVELS[value] : null;
}

/** 熟悉的小伙伴：点头之交以上、最多 3 只，按级别从高到低 */
export function roomFriends(owner) {
    const list = Array.isArray(owner?.friends) ? owner.friends : [];
    return list.filter((friend) => friend?.user_id != null && Number(friend.level) >= 1 && roomBondKey(friend.level))
        .sort((a, b) => Number(b.level) - Number(a.level))
        .slice(0, 3);
}

/**
 * 名字和口头禅的检查（GET /api/rooms/me 的 texts）：主页名字下方的提示。
 * 只提示没通过的；检查中只在编辑页标出。返回 null 或 { name: bool, sayings: 没通过的句数 }
 */
export function roomTextProblems(texts) {
    const name = texts?.name?.status === 'self_only';
    const sayings = (Array.isArray(texts?.sayings) ? texts.sayings : []).filter((item) => item?.status === 'self_only').length;
    return name || sayings ? { name, sayings } : null;
}

/** 编辑页里一段文字的检查状态：checking | self_only | null（通过或还没保存过） */
export function roomTextStatus(texts, field, value) {
    if (field === 'name') {
        const status = texts?.name?.status;
        return status === 'checking' || status === 'self_only' ? status : null;
    }
    const item = (Array.isArray(texts?.sayings) ? texts.sayings : []).find((saying) => saying?.text === value);
    return item?.status === 'checking' || item?.status === 'self_only' ? item.status : null;
}
