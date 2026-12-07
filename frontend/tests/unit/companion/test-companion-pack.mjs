// 角色资源包下载（src/companion/companionPack.js）：后端地址带不带路径前缀都能取到文件，清单引用目录外的文件时拒绝。
import assert from 'node:assert/strict';

globalThis.window = { location: { href: 'https://www.dinnerparty.cc/companion' } };
const { loadCompanionPack } = await import('../../../src/companion/companionPack.js');

const GRANT = '/api/skins/packs/access/grant/';
const references = { Moc: 'fox.moc3', Textures: ['fox.1024/texture_00.png'], Physics: 'fox.physics3.json', Motions: { Idle: [{ File: 'motion/idle.motion3.json' }] } };

/** 假后端：只认 backendUrl 下面的地址，返回请求过的地址 */
function serve(backendUrl, { entry = 'fox.model3.json', refs = references } = {}) {
    const requests = [];
    globalThis.fetch = async (url) => {
        const { href } = new URL(url, window.location.href);
        requests.push(href);
        if (href === `${backendUrl}/api/skins/packs/companion/fox`) return Response.json({ base: GRANT, entry, version: backendUrl + entry, images: [] });
        if (href === `${backendUrl}${GRANT}${entry}`) return Response.json({ Version: 3, FileReferences: refs });
        return href.startsWith(`${backendUrl}${GRANT}`) ? new Response('file') : new Response('', { status: 404 });
    };
    return requests;
}

for (const backendUrl of ['http://127.0.0.1:7000', 'https://www.dinnerparty.cc/backend']) {
    const requests = serve(backendUrl);
    const files = await loadCompanionPack(backendUrl, 'token', 'fox');
    const paths = files.map((file) => file.webkitRelativePath);
    assert.deepEqual(paths.slice(0, 5), ['fox.model3.json', 'fox.moc3', 'fox.1024/texture_00.png', 'fox.physics3.json', 'motion/idle.motion3.json'], backendUrl);
    assert.ok(requests.includes(`${backendUrl}${GRANT}fox.moc3`), '从后端地址下面取文件');

    // 清单放在子目录里，引用上一层仍在包内的文件
    serve(backendUrl, { entry: 'model/fox.model3.json', refs: { Moc: '../fox.moc3', Textures: ['a.png'] } });
    assert.deepEqual((await loadCompanionPack(backendUrl, 'token', 'fox')).slice(0, 3).map((file) => file.webkitRelativePath), ['model/fox.model3.json', 'fox.moc3', 'model/a.png']);

    for (const [index, outside] of ['../other/fox.moc3', '/fox.moc3', 'https://example.com/fox.moc3'].entries()) {
        const asked = serve(backendUrl, { entry: `outside${index}.model3.json`, refs: { ...references, Moc: outside } });
        await assert.rejects(loadCompanionPack(backendUrl, 'token', 'fox'), undefined, `${outside} 在包外`);
        assert.ok(!asked.includes(new URL(outside, `${backendUrl}${GRANT}`).href), '不请求包外的地址');
    }
}

// 存在本机：每个版本只下载一次，断网也能用；没有权益了、文件坏了就丢掉
{
    const disk = new Map();
    const task = (run) => { const request = {}; queueMicrotask(() => { request.result = run(); request.onsuccess?.(); }); return request; };
    globalThis.indexedDB = { open: () => task(() => ({
        objectStoreNames: { contains: () => true },
        transaction: () => {
            const transaction = { objectStore: () => ({
                get: (key) => ({ result: structuredClone(disk.get(key)) }), put: (value, key) => { disk.set(key, structuredClone(value)); return {}; }, delete: (key) => { disk.delete(key); return {}; }
            }) };
            setTimeout(() => transaction.oncomplete());
            return transaction;
        }
    })) };
    const wait = () => new Promise((resolve) => setTimeout(resolve, 10));
    const again = async () => (await import(`../../../src/companion/companionPack.js?launch=${Math.random()}`)).loadCompanionPack;
    const backend = 'https://www.dinnerparty.cc/backend';
    let version = '1';
    let mode = 'ok';
    let requests = [];
    globalThis.fetch = async (url) => {
        const { href } = new URL(url, window.location.href);
        if (href.includes('/companions/')) return new Response('{}'); // 内置动作在安装包里
        requests.push(href);
        if (mode === 'offline') throw new TypeError('Failed to fetch');
        if (href.endsWith('/companion/fox')) return mode === 'lost' ? Response.json({ error: '请先解锁' }, { status: 403 }) : Response.json({ base: GRANT, entry: 'fox.model3.json', version, images: [] });
        if (mode === 'broken') return new Response('', { status: 404 });
        return href.endsWith('fox.model3.json') ? Response.json({ Version: 3, FileReferences: references }) : new Response(`v${version} ${href.split('/').at(-1)}`, { headers: { 'Content-Type': 'application/octet-stream' } });
    };
    const texture = async (files) => files.find((file) => file.name === 'texture_00.png').text();

    const first = await again();
    const [a, b] = await Promise.all([first(backend, 't', 'fox', { version: '1' }), first(backend, 't', 'fox', { version: '1' })]);
    assert.equal(a, b, '同时要同一个包只取一次');
    assert.equal(requests.length, 6);
    await wait();
    requests = [];
    assert.equal(await texture(await (await again())(backend, 't', 'fox', { version: '1' })), 'v1 texture_00.png');
    assert.deepEqual(requests, [], '重新打开 App：版本没变，一个请求都不发');
    await (await again())(backend, 't', 'fox');
    assert.equal(requests.length, 1, '不知道版本时只核对一次授权');

    version = '2';
    mode = 'broken';
    assert.equal(await texture(await (await again())(backend, 't', 'fox', { version: '2' })), 'v1 texture_00.png', '新版本下载失败时先用旧版本');
    mode = 'offline';
    assert.equal(await texture(await (await again())(backend, 't', 'fox')), 'v1 texture_00.png', '断网用本机存着的');
    mode = 'ok';
    assert.equal(await texture(await (await again())(backend, 't', 'fox', { version: '2' })), 'v2 texture_00.png', '换版本后重新下载');
    await wait();
    assert.deepEqual([...disk].map(([key, saved]) => [key, saved.version]), [['companion-pack:fox', '2']], '每个角色只留一个版本');

    mode = 'lost';
    await assert.rejects((await again())(backend, 't', 'fox'));
    await wait();
    assert.equal(disk.size, 0, '没有权益了就删掉');
    delete globalThis.indexedDB;
}

// 角色的全身静态图：站内路径补上接口地址（线上后端在 /backend 下面），没有时为 null
const { fetchCompanionState, redeemResourceCode, saveActiveCompanion } = await import('../../../src/skins/skinApi.js');
const backend = 'https://www.dinnerparty.cc/backend';
const still = '/api/skins/packs/avatar/grant';
const state = (preview) => { globalThis.fetch = async (url) => Response.json(String(url).endsWith('/redeem-resource') ? { type: 'companion', state: { active: 'fox', preview } } : { active: 'fox', preview }); };
for (const [preview, expected] of [[still, backend + still], [null, null], [undefined, null], ['https://example.com/a.png', null]]) {
    state(preview);
    assert.equal((await fetchCompanionState(backend, 'token')).preview, expected);
    assert.equal((await saveActiveCompanion(backend, 'token', 'fox')).preview, expected);
    assert.equal((await redeemResourceCode(backend, 'token', 'code')).state.preview, expected);
}
globalThis.fetch = async () => Response.json({ type: 'skin', state: { active: 'sakura' } });
assert.deepEqual((await redeemResourceCode(backend, 'token', 'code')).state, { active: 'sakura' }, '皮肤码的状态不变');

console.log('companion pack ok');
