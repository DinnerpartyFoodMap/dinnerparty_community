// 小伙伴的一天（后端 modules/rooms，/api/rooms）。失败时抛出带后端报错文字的 Error；
// 功能没开放（ROOMS_AUDIENCE）时接口 404，调用方据此只显示原来的小伙伴页。
import { t } from '../i18n/index.js';

async function request(backendUrl, token, path, { method = 'GET', body, signal } = {}) {
    const res = await fetch(`${backendUrl}${path}`, {
        method,
        signal,
        headers: { Authorization: `Bearer ${token}`, ...(body ? { 'Content-Type': 'application/json' } : {}) },
        ...(body ? { body: JSON.stringify(body) } : {})
    });
    const data = await res.json().catch(() => null);
    if (!res.ok) {
        const error = new Error((data && data.error) || t('companion:room.requestFailed', { status: res.status }));
        error.status = res.status;
        error.code = data && data.code;
        error.errors = data && Array.isArray(data.errors) ? data.errors : null;
        throw error;
    }
    return data;
}

/** 角色卡、建议标签、标签表、小习惯表、20 道题、默认名、今天还能改几次名字和口头禅 */
export function fetchRoomMe(backendUrl, token, options) {
    return request(backendUrl, token, '/api/rooms/me', options);
}

/** 起名（入住）：{ name, visibility, meets, city, answers } */
export function nameRoom(backendUrl, token, body) {
    return request(backendUrl, token, '/api/rooms/me/name', { method: 'POST', body });
}

/** 保存：{ sheet, visibility, meets, city } */
export function saveRoom(backendUrl, token, body) {
    return request(backendUrl, token, '/api/rooms/me', { method: 'PUT', body });
}

/** 大头照：后端给的是站内路径（/api/skins/packs/avatar/<grant>），补上接口地址；内置角色为 null，前端用饭桶的图 */
export function roomAvatarUrl(backendUrl, avatar) {
    if (typeof avatar !== 'string' || !avatar) return null;
    if (/^https?:\/\//.test(avatar)) return avatar;
    return avatar.startsWith('/') ? `${backendUrl}${avatar}` : null;
}

const withAvatar = (backendUrl, person) => (person && typeof person === 'object'
    ? { ...person, avatar: roomAvatarUrl(backendUrl, person.avatar) }
    : person);

/** 时间线各行那一刻的角色 → 大头照（null 是饭桶，保留）；旧后端没有这一项时为 undefined */
const withRoleAvatars = (backendUrl, map) => (map && typeof map === 'object' && !Array.isArray(map)
    ? Object.fromEntries(Object.entries(map).map(([role, avatar]) => [role, roomAvatarUrl(backendUrl, avatar)]))
    : undefined);

export async function fetchRoomDay(backendUrl, token, userId, date, options) {
    const query = date ? `?date=${encodeURIComponent(date)}` : '';
    const day = await request(backendUrl, token, `/api/rooms/${encodeURIComponent(userId)}/day${query}`, options);
    if (!day || typeof day !== 'object') return day;
    const owner = day.owner ? withAvatar(backendUrl, day.owner) : day.owner;
    if (owner && Array.isArray(owner.friends)) owner.friends = owner.friends.map((friend) => withAvatar(backendUrl, friend));
    return {
        ...day,
        owner,
        people: Array.isArray(day.people) ? day.people.map((person) => withAvatar(backendUrl, person)) : [],
        role_avatars: withRoleAvatars(backendUrl, day.role_avatars)
    };
}

/**
 * 换角色时正在看别的日子：也读一次今天（不带日期就是今天，夜猫子没睡时是昨天），
 * 让今天从现在起按新角色的性格重排，文字和头像从同一刻开始变。结果不用，失败也不管。
 */
export function refreshRoomToday(backendUrl, token, userId) {
    return fetchRoomDay(backendUrl, token, userId).then(() => undefined, () => undefined);
}

/** 口味像你的小伙伴：最多 5 只 [{ user_id, name, avatar, owner_name }] */
export async function fetchRoomNeighbors(backendUrl, token, options) {
    const data = await request(backendUrl, token, '/api/rooms/me/neighbors', options);
    const list = Array.isArray(data) ? data : (Array.isArray(data?.neighbors) ? data.neighbors : []);
    return list.slice(0, 5).map((person) => withAvatar(backendUrl, person));
}

export function fetchRoomMoments(backendUrl, token, userId, before, options) {
    const query = before ? `?before=${encodeURIComponent(before)}` : '';
    return request(backendUrl, token, `/api/rooms/${encodeURIComponent(userId)}/moments${query}`, options);
}
