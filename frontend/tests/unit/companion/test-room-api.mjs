// 小伙伴接口的取数：时间线各行那一刻的角色 → 大头照补上接口地址（CMP-C17）；换角色时顺手读一次今天。
import assert from 'node:assert/strict';
import { fetchRoomDay, refreshRoomToday } from '../../../src/companion/roomApi.js';

const API = 'https://api.test';
const requests = [];
let reply = {};
globalThis.fetch = async (url) => {
    requests.push(url);
    if (reply instanceof Error) throw reply;
    return { ok: true, status: 200, json: async () => reply };
};

{
    reply = {
        named: true, day: '2026-12-19', owner: { user_id: 'u1', avatar: '/api/skins/packs/avatar/r' },
        people: [{ user_id: 'u1', avatar: '/api/skins/packs/avatar/r' }],
        events: [{ start_min: 480, who: ['u1'], roles: ['stick-figure'] }],
        role_avatars: { 'stick-figure': null, reimu: '/api/skins/packs/avatar/r', fox: 'https://cdn.test/f.png', bad: 'relative.png', constructor: '/c' }
    };
    const day = await fetchRoomDay(API, 'token', 'u1', '2026-12-18');
    assert.deepEqual(day.role_avatars, {
        'stick-figure': null, reimu: `${API}/api/skins/packs/avatar/r`, fox: 'https://cdn.test/f.png', bad: null, constructor: `${API}/c`
    }, '站内路径补上接口地址，null 仍是 null（饭桶）');
    assert.deepEqual(day.events, reply.events, '事件原样返回');
    assert.equal(requests.at(-1), `${API}/api/rooms/u1/day?date=2026-12-18`);
}

for (const value of [undefined, null, ['x'], 'x']) {
    reply = { named: true, people: [], events: [], ...(value === undefined ? {} : { role_avatars: value }) };
    assert.equal((await fetchRoomDay(API, 'token', 'u1')).role_avatars, undefined, `旧后端或形状不对（${JSON.stringify(value)}）：没有这一项`);
}

{
    reply = { named: true, people: [], events: [] };
    requests.length = 0;
    assert.equal(await refreshRoomToday(API, 'token', 'u 1'), undefined);
    assert.deepEqual(requests, [`${API}/api/rooms/u%201/day`], '不带日期，就是今天');
    reply = new Error('offline');
    assert.equal(await refreshRoomToday(API, 'token', 'u1'), undefined, '失败也不抛');
}

console.log('Room API tests passed.');
